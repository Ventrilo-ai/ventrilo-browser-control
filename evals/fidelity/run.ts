// Ventrilo screenshot fidelity eval. For each live site it compares the live
// viewport, as Chrome paints it, with Ventrilo's synthetic see_page image of the
// same tab, at the top of the page and about 1,800px down. See README.md.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import {
  launch,
  scrollTo,
  shoot,
  ventriloSee,
  visit,
  viewport,
  type EvalBrowser,
} from './browser.ts';
import { measureActions, type ActionTally } from './actions.ts';
import { compare, differsNear, type Rect } from './compare.ts';
import { fidelitySites, type FidelitySite } from './sites.ts';

export const scrolledOffset = 1_800;
const siteBudgetMs = 300_000;
const sitesPerBrowser = 20;

export type ViewResult =
  | {
      readonly status: 'measured';
      readonly strict: number;
      readonly shifted: number;
      /** The live page against itself across the capture. */
      readonly liveChange: number;
      readonly settling: 'settled' | 'changing';
      readonly captureMs: number;
      readonly documents: number | null;
      readonly measureMs: number | null;
      readonly renderMs: number | null;
      readonly actions: ActionTally | { readonly error: string };
    }
  | { readonly status: 'capture-failed'; readonly error: string };

export type SiteResult = FidelitySite & {
  readonly index: number;
} & (
    | {
        readonly status: 'measured';
        readonly title: string;
        readonly loaded: boolean;
        readonly top: ViewResult;
        readonly scrolled: ViewResult | null;
      }
    | { readonly status: 'blocked'; readonly reason: string }
    | { readonly status: 'error'; readonly error: string }
  );

function message(cause: unknown): string {
  return cause instanceof Error
    ? (cause.message.split('\n')[0] ?? '')
    : String(cause);
}

/** Captures one view with Ventrilo and scores it against the live page. */
export async function measureView(
  browser: EvalBrowser,
  directory: string,
  name: string,
  masks: readonly Rect[],
): Promise<ViewResult & { readonly live: Buffer }> {
  const live = await shoot(browser.page);
  const captured = await ventriloSee(browser.ventrilo).then(
    (value) => ({ ok: true, value }) as const,
    (cause: unknown) => ({ ok: false, cause }) as const,
  );
  const after = await shoot(browser.page);
  await writeFile(join(directory, `${name}-live.png`), live);
  if (!captured.ok)
    return { status: 'capture-failed', error: message(captured.cause), live };
  const png = Buffer.from(captured.value.png, 'base64');
  await writeFile(join(directory, `${name}-ventrilo.png`), png);
  const score = await compare(live, png, masks);
  await writeFile(join(directory, `${name}-ventrilo-diff.png`), score.diffPng);
  const noise = await compare(live, after, masks);
  const measured = await measureActions(
    browser.page,
    browser.ventrilo,
    browser.hit,
    captured.value.view,
  ).catch((cause: unknown) => ({ error: message(cause) }));
  const actions =
    'error' in measured
      ? measured
      : {
          ...measured,
          mismatchImageDiffers: (
            await differsNear(live, png, masks, measured.mismatchPoints)
          ).filter(Boolean).length,
        };
  return {
    status: 'measured',
    strict: score.strict,
    shifted: score.shifted,
    liveChange: noise.strict,
    settling: captured.value.settling,
    captureMs: Math.round(captured.value.captureMs),
    documents: captured.value.documents,
    measureMs: roundOrNull(captured.value.measureMs),
    renderMs: roundOrNull(captured.value.renderMs),
    actions,
    live,
  };
}

function roundOrNull(value: number | null): number | null {
  return value === null ? null : Math.round(value);
}

function withoutImage(
  view: ViewResult & { readonly live: Buffer },
): ViewResult {
  if (view.status === 'capture-failed')
    return { status: view.status, error: view.error };
  return {
    status: view.status,
    strict: view.strict,
    shifted: view.shifted,
    liveChange: view.liveChange,
    settling: view.settling,
    captureMs: view.captureMs,
    documents: view.documents,
    measureMs: view.measureMs,
    renderMs: view.renderMs,
    actions: view.actions,
  };
}

async function measureSite(
  browser: EvalBrowser,
  site: FidelitySite,
  index: number,
  out: string,
): Promise<SiteResult> {
  const visited = await visit(browser.page, site.url);
  if (visited.status === 'blocked')
    return { ...site, index, status: 'blocked', reason: visited.reason };
  const directory = join(out, 'sites', String(index).padStart(3, '0'));
  await mkdir(directory, { recursive: true });
  const top = await scrollTo(browser.page, 0);
  const topView = await measureView(browser, directory, 'top', top.masks);
  let scrolled: ViewResult | null = null;
  if (top.scrollHeight - viewport.height >= scrolledOffset) {
    const low = await scrollTo(browser.page, scrolledOffset);
    if (low.scrollY >= scrolledOffset - 1)
      scrolled = withoutImage(
        await measureView(browser, directory, 'scrolled', low.masks),
      );
  }
  return {
    ...site,
    index,
    status: 'measured',
    title: visited.title,
    loaded: visited.loaded,
    top: withoutImage(topView),
    scrolled,
  };
}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_, reject) =>
      setTimeout(() => {
        reject(new Error(`Site exceeded ${String(ms / 1000)} s.`));
      }, ms),
    ),
  ]);
}

function quantile(values: readonly number[], q: number): number | null {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  return (
    sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? null
  );
}

/** Counts and distributions over measured views; failures stay separate. */
export function summarizeViews(
  views: readonly ViewResult[],
): Record<string, unknown> {
  const measured = views.filter(
    (view): view is Extract<ViewResult, { status: 'measured' }> =>
      view.status === 'measured',
  );
  const strict = measured.map((view) => view.strict);
  const shifted = measured.map((view) => view.shifted);
  const count = (values: readonly number[], limit: number): number =>
    values.filter((value) => value <= limit).length;
  return {
    attempted: views.length,
    captureFailed: views.length - measured.length,
    measured: measured.length,
    strictWithin1: count(strict, 0.01),
    strictWithin2: count(strict, 0.02),
    strictWithin5: count(strict, 0.05),
    strictMedian: quantile(strict, 0.5),
    strictP90: quantile(strict, 0.9),
    shiftedWithin1: count(shifted, 0.01),
    shiftedWithin2: count(shifted, 0.02),
    shiftedMedian: quantile(shifted, 0.5),
    liveChangeOver1: measured.filter((view) => view.liveChange > 0.01).length,
    changing: measured.filter((view) => view.settling === 'changing').length,
    captureMsMedian: quantile(
      measured.map((view) => view.captureMs),
      0.5,
    ),
    captureMsP90: quantile(
      measured.map((view) => view.captureMs),
      0.9,
    ),
    measureMsMedian: quantile(
      measured.flatMap((view) =>
        view.measureMs === null ? [] : [view.measureMs],
      ),
      0.5,
    ),
    renderMsMedian: quantile(
      measured.flatMap((view) =>
        view.renderMs === null ? [] : [view.renderMs],
      ),
      0.5,
    ),
    actions: summarizeActions(measured.map((view) => view.actions)),
  };
}

/** Point counts summed over views whose action measurement completed. */
function summarizeActions(
  views: readonly (ActionTally | { readonly error: string })[],
): Record<string, unknown> {
  const tallies = views.filter(
    (view): view is ActionTally => !('error' in view),
  );
  const sum = (pick: (tally: ActionTally) => number): number =>
    tallies.reduce((total, tally) => total + pick(tally), 0);
  const resolvedOnShown = sum(
    (tally) =>
      tally.exact +
      tally.targetContainsShown +
      tally.shownContainsTarget +
      tally.mismatch,
  );
  const right = sum(
    (tally) =>
      tally.exact + tally.targetContainsShown + tally.shownContainsTarget,
  );
  const reasons: Record<string, number> = {};
  for (const tally of tallies)
    for (const [reason, count] of Object.entries(tally.refusalReasons))
      reasons[reason] = (reasons[reason] ?? 0) + count;
  return {
    views: tallies.length,
    failed: views.length - tallies.length,
    points: sum((tally) => tally.points),
    exact: sum((tally) => tally.exact),
    targetContainsShown: sum((tally) => tally.targetContainsShown),
    shownContainsTarget: sum((tally) => tally.shownContainsTarget),
    mismatch: sum((tally) => tally.mismatch),
    mismatchImageDiffers: sum((tally) => tally.mismatchImageDiffers ?? 0),
    targetWithoutShown: sum((tally) => tally.targetWithoutShown),
    refusedUnavailable: sum((tally) => tally.refusedUnavailable),
    refusedOther: sum((tally) => tally.refusedOther),
    refusedOnShown: sum((tally) => tally.refusedOnShown),
    rightTargetShare: resolvedOnShown === 0 ? null : right / resolvedOnShown,
    refusalReasons: Object.fromEntries(
      Object.entries(reasons)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12),
    ),
    afterChangeChecked: sum((tally) => tally.afterChange?.checked ?? 0),
    afterChangeRefused: sum((tally) => tally.afterChange?.refused ?? 0),
    afterChangeSameTarget: sum((tally) => tally.afterChange?.sameTarget ?? 0),
    afterChangeDifferentTarget: sum(
      (tally) => tally.afterChange?.differentTarget ?? 0,
    ),
  };
}

export function summarize(
  results: readonly SiteResult[],
): Record<string, unknown> {
  const measured = results.filter(
    (result): result is Extract<SiteResult, { status: 'measured' }> =>
      result.status === 'measured',
  );
  return {
    sites: results.length,
    measured: measured.length,
    blocked: results.filter((result) => result.status === 'blocked').length,
    errors: results.filter((result) => result.status === 'error').length,
    top: summarizeViews(measured.map((result) => result.top)),
    scrolled: summarizeViews(
      measured.flatMap((result) =>
        result.scrolled === null ? [] : [result.scrolled],
      ),
    ),
  };
}

// A site result read back from an earlier run's results.json (--resume).
function isSiteResult(value: unknown): value is SiteResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    'index' in value &&
    typeof value.index === 'number' &&
    'status' in value &&
    (value.status === 'measured' || value.status === 'blocked')
  );
}

/** Measured and blocked sites already in `out`; errored sites run again. */
async function earlierResults(out: string): Promise<SiteResult[]> {
  let text: string;
  try {
    text = await readFile(join(out, 'results.json'), 'utf8');
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')
      return [];
    throw cause;
  }
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed))
    throw new Error('The earlier results.json is not a list of sites.');
  return parsed.filter(isSiteResult);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      chrome: { type: 'string' },
      extension: { type: 'string', default: 'dist/evals/fidelity-extension' },
      out: { type: 'string' },
      workers: { type: 'string', default: '3' },
      only: { type: 'string' },
      limit: { type: 'string' },
      headless: { type: 'boolean', default: false },
      // Keep the sites an interrupted run in --out already measured or found
      // blocked, and run the rest.
      resume: { type: 'boolean', default: false },
    },
  });
  const chrome = values.chrome ?? process.env['VENTRILO_EVAL_CHROME'];
  if (chrome === undefined)
    throw new Error(
      'Pass --chrome or VENTRILO_EVAL_CHROME: a Chrome 155+ executable that loads unpacked extensions.',
    );
  const out = resolve(
    values.out ??
      join('output', 'fidelity', new Date().toISOString().replaceAll(':', '-')),
  );
  await mkdir(out, { recursive: true });
  const results: SiteResult[] = values.resume ? await earlierResults(out) : [];
  const done = new Set(results.map((result) => result.index));
  const queue = fidelitySites
    .map((site, index) => ({ site, index }))
    .filter(
      ({ site }) => values.only === undefined || site.url.includes(values.only),
    )
    .slice(0, values.limit === undefined ? undefined : Number(values.limit))
    .filter(({ index }) => !done.has(index));
  const options = {
    chrome,
    profileRoot: out,
    extensions: [resolve(values.extension)],
    headless: values.headless,
  };

  async function work(): Promise<void> {
    let browser: EvalBrowser | null = null;
    let used = 0;
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      if (browser === null || used >= sitesPerBrowser) {
        await browser?.context.close();
        browser = await launch(options);
        used = 0;
      }
      used++;
      const { site, index } = next;
      const current = browser;
      const result = await within(
        measureSite(current, site, index, out),
        siteBudgetMs,
      ).catch((cause: unknown): SiteResult => {
        browser = null;
        void current.context.close().catch(() => undefined);
        return { ...site, index, status: 'error', error: message(cause) };
      });
      results.push(result);
      let detail: string = result.status;
      if (result.status === 'measured')
        detail =
          result.top.status === 'measured'
            ? `strict ${(result.top.strict * 100).toFixed(2)}% shifted ${(result.top.shifted * 100).toFixed(2)}%`
            : `capture failed: ${result.top.error}`;
      console.log(`${String(index).padStart(3)} ${site.url} ${detail}`);
      await writeFile(
        join(out, 'results.json'),
        JSON.stringify(results, null, 1),
      );
    }
    await browser?.context.close();
  }

  await Promise.all(
    Array.from({ length: Number(values.workers) }, () => work()),
  );
  results.sort((a, b) => a.index - b.index);
  const summary = summarize(results);
  await writeFile(join(out, 'results.json'), JSON.stringify(results, null, 1));
  await writeFile(join(out, 'summary.json'), JSON.stringify(summary, null, 1));
  console.log(JSON.stringify(summary, null, 1));
  console.log(`Results: ${out}`);
}

if (import.meta.main) await main();
