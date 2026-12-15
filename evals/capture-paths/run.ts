// Capture-paths eval: drives Capture's tool functions on foreground and
// background tabs at one device pixel ratio, against a local fixture and live
// sites, and compares every returned image with Chrome's own screenshot of the
// same tab.
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import sharp from 'sharp';

import { compare, type Rect } from '../fidelity/compare.ts';
import { launchChrome } from './chrome.ts';
import {
  pathsResults,
  type Inspection,
  type PathsInputs,
  type PathsOperation,
  type PathsResult,
} from './contract.ts';
import { serveFixture, type Fixture } from './fixture.ts';

// Pages the 200-site fidelity eval measured within 1% at the top in under
// 5 s: news, shops, docs, papers and app sites, several with lazy images.
const defaultSites = [
  'https://news.ycombinator.com/',
  'https://www.target.com/',
  'https://arxiv.org/html/1706.03762v7',
  'https://danluu.com/web-bloat/',
  'https://www.mit.edu/',
  'https://www.postgresql.org/docs/current/tutorial-select.html',
  'https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html',
  'https://www.vox.com/',
  'https://edition.cnn.com/',
  'https://openstax.org/books/calculus-volume-1/pages/1-introduction',
  'https://www.ted.com/talks',
  'https://arstechnica.com/',
  'https://www.berkeley.edu/',
  'https://www.ikea.com/us/en/',
  'https://pmc.ncbi.nlm.nih.gov/articles/PMC7095418/',
  'https://github.com/microsoft/playwright',
  'https://docs.stripe.com/payments',
  'https://fastapi.tiangolo.com/',
  'https://www.anthropic.com/',
  'https://finance.yahoo.com/',
  'https://www.hubspot.com/',
  'https://www.patagonia.com/home/',
  'https://css-tricks.com/',
  'https://www.lefigaro.fr/',
];

const { values } = parseArgs({
  options: {
    chrome: { type: 'string' },
    extension: {
      type: 'string',
      default: 'dist/evals/capture-paths-extension',
    },
    out: { type: 'string' },
    dpr: { type: 'string', default: '1' },
    sites: { type: 'string', default: defaultSites.join(',') },
    cases: {
      type: 'string',
      default:
        'see,see-throwing,see-shadowed,act-shadowed,see-policy,click-policy,turning-policy,layout-incomplete,layout-forged,monitor,find,scroll,seek-video,inspect-video,sample-video,write,sequence,upload,upload-covered,upload-clipped,upload-zoomed',
    },
    headed: { type: 'boolean', default: false },
    'window-height': { type: 'string', default: '900' },
    font: { type: 'string' },
  },
});
const chromePath = values.chrome ?? process.env['VENTRILO_EVAL_CHROME'];
if (chromePath === undefined)
  throw new Error(
    'Pass --chrome or VENTRILO_EVAL_CHROME: a Chrome 155+ executable that loads unpacked extensions.',
  );
const dpr = Number(values.dpr);
const out = join(
  resolve(
    values.out ??
      join(
        'output',
        'capture-paths',
        new Date().toISOString().replaceAll(':', '-'),
      ),
  ),
  `dpr${String(dpr)}`,
);
await mkdir(out, { recursive: true });

// Started before Chrome, so a fixture that cannot start leaves no browser.
const fixture = await serveFixture(values.font);
const chrome = await launchChrome({
  chrome: chromePath,
  extension: resolve(values.extension),
  dpr,
  headed: values.headed,
  windowHeight: Number(values['window-height']),
});
async function call<K extends PathsOperation>(
  operation: K,
  ...input: PathsInputs[K]
): Promise<PathsResult<K>> {
  return pathsResults[operation].parse(
    await chrome.evaluate(
      `globalThis.ventriloPaths.${operation}(...${JSON.stringify(input)})`,
    ),
  );
}
/**
 * Both images cropped to their shared top-left area. A tab that was never
 * shown can have a different viewport height from the one it gets when shown.
 */
async function common(a: Buffer, b: Buffer): Promise<[Buffer, Buffer, string]> {
  const left = await sharp(a).metadata();
  const right = await sharp(b).metadata();
  const width = Math.min(left.width, right.width);
  const height = Math.min(left.height, right.height);
  if (left.width === right.width && left.height === right.height)
    return [a, b, ''];
  const crop = (png: Buffer) =>
    sharp(png).extract({ left: 0, top: 0, width, height }).png().toBuffer();
  return [
    await crop(a),
    await crop(b),
    ` size live=${String(left.width)}x${String(left.height)} ventrilo=${String(right.width)}x${String(right.height)}`,
  ];
}
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const fixtureSelectors = [
  '#top',
  '#title',
  '#link',
  '#native',
  '#scripted',
  '#static',
  '#animated',
  '#webgl',
  '#imageset',
  '#injected',
  '#refusedlazy',
  '#late',
  '#name',
  '#city',
  '#file',
  '#open',
  '#status',
  '#far',
  '#farimg',
  '#farscripted',
  '#cover',
  '#shadowtext',
  '#oddsvg',
  '#shadowfield',
  '#shadowsend',
  '#video-wrap',
  '#video',
];

/** Chrome's screenshot of the tab, made active first, at CSS pixels. */
async function shot(tab: number, height?: number): Promise<Buffer> {
  await call('activate', tab);
  if (height !== undefined) await call('fitHeight', tab, height);
  await sleep(1_500);
  const device = Buffer.from(await call('screenshot', tab), 'base64');
  if (dpr === 1) return device;
  const size = await sharp(device).metadata();
  return sharp(device)
    .resize(Math.round(size.width / dpr), Math.round(size.height / dpr), {
      kernel: 'cubic',
    })
    .png()
    .toBuffer();
}

interface Pixels {
  readonly data: Buffer;
  readonly info: { readonly width: number; readonly height: number };
}

async function pixels(png: Buffer): Promise<Pixels> {
  return sharp(png)
    .flatten({ background: '#ffffff' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
}

/** The share of a rect's pixels whose largest channel differs by over 48. */
function differingShare(a: Pixels, b: Pixels, rect: Rect): number | null {
  const left = Math.max(0, Math.floor(rect.x));
  const right = Math.min(a.info.width, Math.ceil(rect.x + rect.width));
  const top = Math.max(0, Math.floor(rect.y));
  const bottom = Math.min(a.info.height, Math.ceil(rect.y + rect.height));
  if (right <= left || bottom <= top) return null;
  let differing = 0;
  for (let y = top; y < bottom; y++)
    for (let x = left; x < right; x++) {
      const i = (y * a.info.width + x) * 3;
      const channel = (offset: number): number =>
        Math.abs((a.data[i + offset] ?? 0) - (b.data[i + offset] ?? 0));
      if (channel(0) > 48 || channel(1) > 48 || channel(2) > 48) differing++;
    }
  return (
    Math.round((differing / ((right - left) * (bottom - top))) * 1000) / 1000
  );
}

async function regionShares(
  live: Buffer,
  candidate: Buffer,
  rects: Readonly<Record<string, Rect>>,
): Promise<Record<string, number>> {
  const a = await pixels(live);
  const b = await pixels(candidate);
  const shares: Record<string, number> = {};
  for (const [name, rect] of Object.entries(rects)) {
    const share = differingShare(a, b, rect);
    if (share !== null) shares[name] = share;
  }
  return shares;
}

function center(
  inspection: Inspection,
  selector: string,
): { x: number; y: number } {
  const rect = inspection.rects[selector];
  if (rect === undefined) throw new Error(`No box for ${selector}.`);
  return {
    x: Math.round(rect.x + rect.width / 2),
    y: Math.round(rect.y + rect.height / 2),
  };
}

/** A point on the file input's button, in the part inside the viewport. */
function buttonPoint(
  inspection: Inspection,
  selector: string,
): { x: number; y: number } {
  const rect = inspection.rects[selector];
  if (rect === undefined) throw new Error(`No box for ${selector}.`);
  const top = Math.max(rect.y, 0);
  return {
    x: Math.round(rect.x + 20),
    y: Math.round((top + rect.y + rect.height) / 2),
  };
}

interface CaseResult {
  readonly case: string;
  readonly background: boolean;
  readonly hiddenAtCapture: boolean;
  readonly loadedAtCapture: Record<string, boolean>;
  /** In-view images with decoded pixels right after the capture, before the tab is shown. */
  readonly loadedAfterCapture: Record<string, boolean>;
  readonly ok: boolean;
  readonly detail: string;
  readonly ms: number;
  readonly strict: number | null;
  readonly regions: Record<string, number>;
}

async function runCase(
  { origin, thirdParty }: Fixture,
  name: string,
  background: boolean,
): Promise<CaseResult> {
  // upload-covered, upload-clipped and upload-zoomed are the upload case on a
  // fixture with a panel over the file label, the file input half scrolled
  // away, or the input zoomed (with a name too long for its label).
  // see-throwing is the see case on a fixture whose callbacks throw, and
  // see-shadowed on one with a form whose controls shadow its members and an
  // SVG child whose name XML rejects. act-shadowed writes, presses Enter and
  // clicks inside that form.
  const variant = /^upload-(covered|clipped|zoomed)$/u.exec(name)?.[1];
  const parameters: Record<string, string> = {
    covered: '&cover',
    clipped: '&clip',
    zoomed: '&zoom',
  };
  const url = `${origin}/?case=${name}&background=${String(background)}${variant === undefined ? '' : (parameters[variant] ?? '')}${name === 'see-throwing' ? '&throw' : ''}${name.endsWith('-shadowed') ? '&shadow' : ''}${name === 'layout-incomplete' ? '&gutter' : ''}${name === 'layout-forged' ? '&gutter&forge' : ''}${name === 'seek-video' ? '&video' : ''}${name === 'inspect-video' || name === 'sample-video' ? '&video&tracks' : ''}${name.endsWith('-policy') ? `&policy=${encodeURIComponent(thirdParty.origin)}` : ''}${name === 'turning-policy' ? '&turning' : ''}`;
  const thirdPartyRequests = thirdParty.requests().length;
  const tab = await call('open', url, !background);
  await sleep(1_500);
  const before = await call('inspect', tab, fixtureSelectors);
  if (name === 'see-policy') await call('notify', tab, 'fixture-late');
  const started = performance.now();
  let image: string;
  let ok = true;
  let detail = '';
  try {
    switch (name) {
      case 'see':
      case 'see-shadowed': {
        const result = await call('seePage', { tab });
        if (result.mode !== 'image') throw new Error('Text result.');
        image = result.png;
        break;
      }
      case 'see-policy': {
        // The page's policy allows only its own images, and an injected
        // background names another origin. Neither the page nor Capture may
        // request it.
        const result = await call('seePage', { tab });
        if (result.mode !== 'image') throw new Error('Text result.');
        image = result.png;
        // Nothing reached the refused origin, and the two loads that only
        // Capture's reads start in a hidden tab were refused, not skipped:
        // the late background, and the lazy image's narrow candidate while
        // the live image, still not complete, was left to the probe.
        const requests = thirdParty.requests().slice(thirdPartyRequests);
        const told = await call('inspect', tab, []);
        const lazyComplete = told.complete['refusedlazy'] ?? null;
        detail = `third_party_requests=${JSON.stringify(requests)} refused=${JSON.stringify(told.refused)} lazy_complete=${String(lazyComplete)}`;
        ok =
          requests.length === 0 &&
          told.refused.includes('/late.png') &&
          told.refused.includes('/lazy-narrow.png') &&
          (!before.hidden || lazyComplete === false);
        break;
      }
      case 'turning-policy': {
        // A refused background changes address every millisecond, so each
        // snapshot's own page-world read is the first to have the current one
        // refused. Chrome tells the record of a refusal in a later task; the
        // snapshot must not read its resources before that.
        let result = await call('seePage', { tab });
        for (let capture = 1; capture < 5; capture += 1)
          result = await call('seePage', { tab });
        if (result.mode !== 'image') throw new Error('Text result.');
        image = result.png;
        const requests = thirdParty.requests().slice(thirdPartyRequests);
        detail = `third_party_requests=${JSON.stringify(requests)}`;
        ok = requests.length === 0;
        break;
      }
      case 'click-policy': {
        // Clicking into a field focuses it. Chrome restyles inside focus()
        // for whichever world called it, so rules that match only the focused
        // field must be refused then, not loaded.
        const view = await call('seePage', { tab });
        if (view.mode !== 'image') throw new Error('Text result.');
        const result = await call('clickSequence', {
          view: view.view,
          targets: [center(before, '#city')],
        });
        if (result.page === null)
          throw new Error(
            `Stopped without a page: ${result.state === 'stopped' ? result.error : ''}`,
          );
        image = result.page.png;
        const requests = thirdParty.requests().slice(thirdPartyRequests);
        const told = await call('inspect', tab, []);
        detail = `state=${result.state} third_party_requests=${JSON.stringify(requests)} refused=${JSON.stringify(told.refused)}`;
        // A hidden tab's page has no focus, so no rule matches :focus there
        // and nothing is refused until the tab is shown.
        ok =
          result.state === 'complete' &&
          requests.length === 0 &&
          (before.hidden ||
            (told.refused.includes('/focused.png') &&
              told.refused.includes('/value-prefix.png')));
        break;
      }
      case 'see-throwing': {
        // The page's own callbacks throw. A hidden capture reports them and
        // goes on, as the browser does in a visible tab.
        const result = await call('seePage', { tab });
        if (result.mode !== 'image') throw new Error('Text result.');
        image = result.png;
        detail = `script_errors=${JSON.stringify(result.script_errors ?? null)}`;
        if (before.hidden && (result.script_errors ?? 0) < 1) ok = false;
        break;
      }
      case 'layout-forged': {
        // The page rewrote the runtime to add its own reasons; only Capture's
        // own phrases may reach the result.
        const view = await call('seePage', { tab });
        if (view.mode !== 'image') throw new Error('Text result.');
        image = view.png;
        const reasons = view.background_layout_incomplete ?? [];
        // The forged advance() records each call in the status text.
        const after = await call('inspect', tab, []);
        ok =
          after.status?.startsWith('Forged ') === true &&
          JSON.stringify(reasons) ===
            JSON.stringify(
              before.hidden ? ['scrollbar-dependent box geometry'] : [],
            );
        detail = `layoutIncomplete=${JSON.stringify(reasons)} status=${String(after.status)}`;
        break;
      }
      case 'layout-incomplete': {
        // A hidden tab reports layout it cannot measure in the result and
        // still accepts input at the top of the viewport.
        const view = await call('seePage', { tab });
        if (view.mode !== 'image') throw new Error('Text result.');
        const reasons = view.background_layout_incomplete ?? [];
        const result = await call('clickSequence', {
          view: view.view,
          targets: [center(before, '#top')],
        });
        if (result.page === null)
          throw new Error(
            `Stopped without a page: ${result.state === 'stopped' ? result.error : ''}`,
          );
        // The page after the click, as the shown tab's screenshot is.
        image = result.page.png;
        const after = await call('inspect', tab, []);
        ok =
          result.state === 'complete' &&
          after.status === 'Top clicked' &&
          (before.hidden
            ? reasons.includes('scrollbar-dependent box geometry')
            : reasons.length === 0);
        detail = `layoutIncomplete=${JSON.stringify(reasons)} state=${result.state} status=${String(after.status)}${result.state === 'stopped' ? ` error=${result.error}` : ''}`;
        break;
      }
      case 'act-shadowed': {
        const view = await call('seePage', { tab });
        if (view.mode !== 'image') throw new Error('Text result.');
        const field = center(before, '#shadowfield');
        const written = await call('writeFields', {
          view: view.view,
          fields: [{ ...field, text: 'Ada' }],
        });
        if (written.page === null)
          throw new Error(
            `Stopped without a page: ${written.state === 'stopped' ? written.error : ''}`,
          );
        // Enter in the form's one text field submits the form.
        const keyed = await call('pressKey', {
          view: written.page.view,
          ...field,
          key: 'Enter',
        });
        const clicked = await call('clickSequence', {
          view: keyed.view,
          targets: [center(before, '#shadowsend')],
        });
        if (clicked.page === null)
          throw new Error(
            `Stopped without a page: ${clicked.state === 'stopped' ? clicked.error : ''}`,
          );
        image = clicked.page.png;
        const after = await call('inspect', tab, []);
        ok =
          written.state === 'complete' &&
          clicked.state === 'complete' &&
          after.status === 'Submitted Ada, clicked';
        detail = `write=${written.state} click=${clicked.state} status=${String(after.status)}`;
        break;
      }
      case 'monitor':
        image = (await call('monitor', tab)).png;
        break;
      case 'scroll': {
        // Capture's scroll, repeated until the far script-lazy image is
        // wholly in the viewport.
        const view = await call('seePage', { tab });
        if (view.mode !== 'image') throw new Error('Text result.');
        let page = { view: view.view, png: view.png };
        let scrolls = 0;
        let inView = false;
        while (!inView && scrolls < 8) {
          page = await call('scroll', {
            view: page.view,
            x: 640,
            y: 300,
            direction: 'down',
          });
          scrolls++;
          const { height } = await sharp(
            Buffer.from(page.png, 'base64'),
          ).metadata();
          const box = (await call('inspect', tab, ['#farscripted'])).rects[
            '#farscripted'
          ];
          inView =
            box !== undefined && box.y >= 0 && box.y + box.height <= height;
        }
        image = page.png;
        const after = await call('inspect', tab, []);
        ok = inView && after.loaded['farscripted'] === true;
        detail = `scrolls=${String(scrolls)} inView=${String(inView)} scrollY=${String(after.scrollY)}`;
        break;
      }
      case 'seek-video': {
        const view = await call('seePage', { tab });
        if (view.mode !== 'image') throw new Error('Text result.');
        const sought = await call('seekVideo', {
          view: view.view,
          ...center(before, '#video-wrap'),
          seconds: 2.2,
        });
        image = sought.page.png;
        ok =
          sought.video.duration >= 2.8 &&
          sought.video.duration <= 3.2 &&
          Math.abs(sought.video.current_time - 2.2) <= 0.1;
        detail = `time=${sought.video.current_time.toFixed(2)}/${sought.video.duration.toFixed(2)}`;
        break;
      }
      case 'inspect-video': {
        const view = await call('seePage', { tab });
        if (view.mode !== 'image') throw new Error('Text result.');
        const inspected = await call('inspectVideo', {
          view: view.view,
          ...center(before, '#video-wrap'),
        });
        image = view.png;
        ok =
          inspected.duration !== null &&
          inspected.duration >= 2.8 &&
          inspected.cues.length >= 3 &&
          inspected.chapters.length >= 3;
        detail = `cues=${String(inspected.cues.length)} chapters=${String(inspected.chapters.length)} tracks=${String(inspected.tracks.length)}`;
        break;
      }
      case 'sample-video': {
        const view = await call('seePage', { tab });
        if (view.mode !== 'image') throw new Error('Text result.');
        const sampled = await call('sampleVideo', {
          view: view.view,
          ...center(before, '#video-wrap'),
          timestamps: [0.3, 1.4, 2.5],
          max_width: 640,
        });
        image = sampled.png;
        ok =
          sampled.width <= 640 &&
          sampled.frames.length === 3 &&
          sampled.frames.every((frame) => frame.status === 'ok');
        detail = `method=${sampled.capture_method} size=${String(sampled.width)}x${String(sampled.height)} ok=${String(sampled.frames.filter((frame) => frame.status === 'ok').length)}/3`;
        break;
      }
      case 'find': {
        const result = await call('findText', {
          tab,
          query: 'Zebra quartz marker',
        });
        image = result.page.png;
        const after = await call('inspect', tab, []);
        ok =
          result.find.found &&
          result.find.visibility === 'in_view' &&
          after.scrollY > 1_000;
        detail = `found=${String(result.find.found)} visibility=${String(result.find.visibility)} scrollY=${String(after.scrollY)}`;
        break;
      }
      case 'write': {
        const view = await call('seePage', { tab });
        if (view.mode !== 'image') throw new Error('Text result.');
        const result = await call('writeFields', {
          view: view.view,
          fields: [
            { ...center(before, '#name'), text: 'Ada Lovelace' },
            { ...center(before, '#city'), text: 'Paris' },
          ],
        });
        if (result.page === null)
          throw new Error(
            `Stopped without a page: ${result.state === 'stopped' ? result.error : ''}`,
          );
        image = result.page.png;
        const after = await call('inspect', tab, []);
        ok =
          result.state === 'complete' &&
          after.values[0] === 'Ada Lovelace' &&
          after.values[1] === 'Paris';
        detail = `state=${result.state} values=${JSON.stringify(after.values)}${result.state === 'stopped' ? ` error=${result.error}` : ''}`;
        break;
      }
      case 'sequence': {
        const view = await call('seePage', { tab });
        if (view.mode !== 'image') throw new Error('Text result.');
        const result = await call('clickSequence', {
          view: view.view,
          targets: [center(before, '#open'), { label: 'Archive item' }],
        });
        if (result.page === null)
          throw new Error(
            `Stopped without a page: ${result.state === 'stopped' ? result.error : ''}`,
          );
        image = result.page.png;
        const after = await call('inspect', tab, []);
        ok = result.state === 'complete' && after.status === 'Archived';
        detail = `state=${result.state} status=${String(after.status)}${result.state === 'stopped' ? ` error=${result.error}` : ''}`;
        break;
      }
      case 'upload':
      case 'upload-covered':
      case 'upload-clipped':
      case 'upload-zoomed': {
        const view = await call('seePage', { tab });
        if (view.mode !== 'image') throw new Error('Text result.');
        const bytes = Buffer.from('hello capture paths\n');
        const fileName =
          variant === 'zoomed'
            ? 'quarterly_financial_report_2026_final_version.txt'
            : 'note.txt';
        const result = await call('uploadFile', {
          view: view.view,
          ...(variant === undefined
            ? center(before, '#file')
            : buttonPoint(before, '#file')),
          file: {
            file_name: fileName,
            mime_type: 'text/plain',
            content_base64: bytes.toString('base64'),
          },
          sha256: createHash('sha256').update(bytes).digest('hex'),
          size_bytes: bytes.length,
        });
        image = result.png;
        const after = await call('inspect', tab, []);
        ok = after.status === `File ${fileName} ${String(bytes.length)}`;
        detail = `status=${String(after.status)}`;
        break;
      }
      default:
        throw new Error(`Unknown case ${name}.`);
    }
  } catch (cause) {
    const ms = performance.now() - started;
    await call('close', tab);
    return {
      case: name,
      background,
      hiddenAtCapture: before.hidden,
      loadedAtCapture: before.loaded,
      loadedAfterCapture: {},
      ok: false,
      detail:
        cause instanceof Error ? cause.message.slice(0, 400) : String(cause),
      ms,
      strict: null,
      regions: {},
    };
  }
  const ms = performance.now() - started;
  const captured = await call('inspect', tab, []);
  const { height } = await sharp(Buffer.from(image, 'base64')).metadata();
  const shown = await shot(tab, height);
  const after = await call('inspect', tab, fixtureSelectors);
  const [live, candidate, size] = await common(
    shown,
    Buffer.from(image, 'base64'),
  );
  detail += size;
  let strict: number | null = null;
  let regions: Record<string, number> = {};
  try {
    const difference = await compare(live, candidate, after.masks);
    strict = difference.strict;
    regions = await regionShares(live, candidate, after.rects);
    // The image shows the form's contents and the SVG as the live tab does.
    if (name === 'see-shadowed')
      ok = ['#shadowtext', '#oddsvg'].every(
        (selector) => (regions[selector] ?? 1) < 0.02,
      );
    const stem = `${name}-${background ? 'bg' : 'fg'}`;
    await writeFile(join(out, `${stem}-live.png`), live);
    await writeFile(join(out, `${stem}-ventrilo.png`), candidate);
    await writeFile(join(out, `${stem}-diff.png`), difference.diffPng);
  } catch (cause) {
    ok = false;
    detail += ` compare: ${cause instanceof Error ? cause.message : String(cause)}`;
  }
  await call('close', tab);
  return {
    case: name,
    background,
    hiddenAtCapture: before.hidden,
    loadedAtCapture: before.loaded,
    loadedAfterCapture: captured.loaded,
    ok,
    detail,
    ms,
    strict,
    regions,
  };
}

/**
 * The strict share after a 1px Gaussian blur of both images. At a device pixel
 * ratio above 1 the reference is Chrome's screenshot scaled down to CSS
 * pixels, whose text and edges blend differently from an image drawn at CSS
 * pixels; the blur leaves those resampling differences below the threshold
 * and keeps missing or misplaced content.
 */
async function blurredStrict(
  live: Buffer,
  candidate: Buffer,
  masks: readonly Rect[],
): Promise<number> {
  const blur = (png: Buffer) => sharp(png).blur(1).png().toBuffer();
  return (await compare(await blur(live), await blur(candidate), masks)).strict;
}

interface SiteResult {
  readonly url: string;
  readonly status: 'measured' | 'error';
  readonly foreground?: number;
  readonly hidden?: number;
  readonly visibleAfter?: number;
  readonly hiddenBlurred?: number;
  readonly visibleAfterBlurred?: number;
  readonly foregroundMs?: number;
  readonly hiddenMs?: number;
  readonly wasHidden?: boolean;
  readonly unloadedAtCapture?: number;
  /** The hidden capture's background layout notice, if any. */
  readonly layoutIncomplete?: readonly string[];
  readonly size?: string;
  readonly error?: string;
}

async function runSite(url: string): Promise<SiteResult> {
  const stem = new URL(url).hostname;
  const opened: number[] = [];
  try {
    const front = await call('open', url, true);
    opened.push(front);
    await sleep(4_000);
    const frontLive = await shot(front);
    const frontView = await call('inspect', front, []);
    let started = performance.now();
    const frontSee = await call('seePage', { tab: front });
    const foregroundMs = performance.now() - started;
    if (frontSee.mode !== 'image') throw new Error('Text result.');
    const foreground = (
      await compare(
        frontLive,
        Buffer.from(frontSee.png, 'base64'),
        frontView.masks,
      )
    ).strict;
    await call('close', front);
    opened.pop();

    const back = await call('open', url, false);
    opened.push(back);
    await sleep(4_000);
    const backView = await call('inspect', back, []);
    started = performance.now();
    const hiddenSee = await call('seePage', { tab: back });
    const hiddenMs = performance.now() - started;
    if (hiddenSee.mode !== 'image') throw new Error('Text result.');
    const { height } = await sharp(
      Buffer.from(hiddenSee.png, 'base64'),
    ).metadata();
    const backLive = await shot(back, height);
    const shownView = await call('inspect', back, []);
    const visibleSee = await call('seePage', { tab: back });
    if (visibleSee.mode !== 'image') throw new Error('Text result.');
    const [liveH, hiddenPng, size] = await common(
      backLive,
      Buffer.from(hiddenSee.png, 'base64'),
    );
    const hiddenDiff = await compare(liveH, hiddenPng, shownView.masks);
    const [liveV, visiblePng] = await common(
      backLive,
      Buffer.from(visibleSee.png, 'base64'),
    );
    const visibleAfter = (await compare(liveV, visiblePng, shownView.masks))
      .strict;
    const hiddenBlurred = await blurredStrict(
      liveH,
      hiddenPng,
      shownView.masks,
    );
    const visibleAfterBlurred = await blurredStrict(
      liveV,
      visiblePng,
      shownView.masks,
    );
    await writeFile(
      join(out, `site-${stem}-hidden.png`),
      Buffer.from(hiddenSee.png, 'base64'),
    );
    await writeFile(
      join(out, `site-${stem}-visible.png`),
      Buffer.from(visibleSee.png, 'base64'),
    );
    await writeFile(join(out, `site-${stem}-live.png`), backLive);
    await writeFile(
      join(out, `site-${stem}-hidden-diff.png`),
      hiddenDiff.diffPng,
    );
    await call('close', back);
    return {
      url,
      status: 'measured',
      foreground,
      hidden: hiddenDiff.strict,
      visibleAfter,
      hiddenBlurred,
      visibleAfterBlurred,
      foregroundMs,
      hiddenMs,
      wasHidden: backView.hidden,
      unloadedAtCapture: Object.values(backView.loaded).filter(
        (loaded) => !loaded,
      ).length,
      ...(hiddenSee.background_layout_incomplete === undefined
        ? {}
        : { layoutIncomplete: hiddenSee.background_layout_incomplete }),
      size,
    };
  } catch (cause) {
    for (const tab of opened) await call('close', tab).catch(() => undefined);
    return {
      url,
      status: 'error',
      error:
        cause instanceof Error ? cause.message.slice(0, 300) : String(cause),
    };
  }
}

const windowHeight = Number(values['window-height']);
const cases: CaseResult[] = [];
for (const name of values.cases.split(',').filter(Boolean))
  for (const background of [false, true]) {
    const result = await runCase(fixture, name, background);
    await call('resetWindows', windowHeight);
    cases.push(result);
    console.log(
      `dpr${String(dpr)} ${name.padEnd(8)} ${background ? 'bg' : 'fg'} hidden=${String(result.hiddenAtCapture)} ok=${String(result.ok)} strict=${result.strict?.toFixed(4) ?? '-'} ms=${result.ms.toFixed(0)} loaded=${JSON.stringify(result.loadedAtCapture)} loadedAfter=${JSON.stringify(result.loadedAfterCapture)} ${result.detail}`,
    );
    const bad = Object.entries(result.regions).filter(
      ([, share]) => share > 0.02,
    );
    if (bad.length > 0)
      console.log(
        `    regions over 2%: ${JSON.stringify(Object.fromEntries(bad))}`,
      );
  }
await fixture.close();

const sites: SiteResult[] = [];
for (const url of values.sites.split(',').filter(Boolean)) {
  const result = await runSite(url);
  await call('resetWindows', windowHeight);
  sites.push(result);
  console.log(
    `dpr${String(dpr)} site ${url} ${result.status} fg=${result.foreground?.toFixed(4) ?? '-'} hidden=${result.hidden?.toFixed(4) ?? '-'} visibleAfter=${result.visibleAfter?.toFixed(4) ?? '-'} blurred=${result.hiddenBlurred?.toFixed(4) ?? '-'}/${result.visibleAfterBlurred?.toFixed(4) ?? '-'} wasHidden=${String(result.wasHidden)} unloaded=${String(result.unloadedAtCapture)} fgMs=${result.foregroundMs?.toFixed(0) ?? '-'} hiddenMs=${result.hiddenMs?.toFixed(0) ?? '-'}${result.layoutIncomplete === undefined ? '' : ` layoutIncomplete=${JSON.stringify(result.layoutIncomplete)}`}${result.size ?? ''} ${result.error ?? ''}`,
  );
  await writeFile(
    join(out, 'results.json'),
    JSON.stringify({ dpr, cases, sites }, null, 2),
  );
}
await writeFile(
  join(out, 'results.json'),
  JSON.stringify({ dpr, cases, sites }, null, 2),
);
await chrome.close();
