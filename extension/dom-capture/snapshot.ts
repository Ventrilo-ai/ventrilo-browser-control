// The document snapshot's page side, injected as a bundled file into a
// document's ISOLATED world right after Capture measured it. It writes the
// live document as a self-contained, script-free HTML snapshot that an SVG
// foreignObject image renders like the live viewport, for `renderer.ts` to
// rasterize.

import { contentRuntimeBuild, contentRuntimeNamespace } from './build.ts';
import {
  MAX_MISSING_URL_LENGTH,
  MAX_SNAPSHOT_HTML_LENGTH,
  MAX_SNAPSHOT_MISSING,
  documentSnapshotSchema,
  type MeasuredDocument,
  type SnapshotCommand,
  type SnapshotMissing,
  type SnapshotResult,
  type SnapshotRoot,
} from './messages.ts';
import {
  focusStates,
  inViewport,
  measureSticky,
  rootFacts,
  rootSizeIsMedium,
  viewportUses,
  type ViewportUses,
} from './snapshot/layout.ts';
import {
  TRANSPARENT_GIF,
  placeholderImage,
  randomToken,
  unavailableImage,
  type CanvasPaint,
} from './snapshot/markup.ts';
import {
  type LazyImageSource,
  disposeVideoFrames,
  lazyImageSources,
  pinnedAnimationStyles,
  readCanvases,
  readVideoFrames,
} from './snapshot/media.ts';
import {
  documentLoads,
  listsRequests,
  loadState,
  refusalsDelivered,
} from './document-loads.ts';
import { ofDocument } from './element-members.ts';
import { pageWorld, type PageWorld } from './page-loads.ts';
import {
  MAX_IMAGE_SOURCE_BYTES,
  MAX_RESOURCE_BYTES,
  RESOURCE_BUDGET,
  RESOURCE_WORKERS,
  inlineCharge,
  plainMimeType,
  worthCompacting,
} from './snapshot/resource-rules.ts';
import { createUrlExclusionChecker } from './url-exclusions.ts';
import {
  blobBase64,
  compactImage,
  fetchResource,
  fetchStylesheetText,
  redrawAtShownSize,
  type FetchContext,
  type SheetText,
} from './snapshot/resources.ts';
import {
  createSnapshotWriter,
  planSnapshotElements,
  type SnapshotResource,
  type SnapshotWriter,
} from './snapshot/serialize.ts';

// Time kept back from the command's deadline for encoding, substitution and
// validation after the last resource fetch.
const FINISH_RESERVE_MS = 500;
// Rounds of fetched sheets: a fetched sheet's own @imports add sheets.
const SHEET_ROUNDS = 4;

window.ventriloSnapshotBuild = contentRuntimeBuild;
window.ventriloSnapshot = Object.assign(snapshotDocument, {
  dispose: disposeSnapshot,
});
window.addEventListener('pagehide', disposeVideoFrames);
let disposed = false;

function snapshotDisposed(): boolean {
  return disposed;
}

function disposeSnapshot(): void {
  disposed = true;
  window.removeEventListener('pagehide', disposeVideoFrames);
  disposeVideoFrames();
}

/** The current document's snapshot for the capture `command` names. */
async function snapshotDocument(
  command: SnapshotCommand,
  build: string,
): Promise<SnapshotResult> {
  if (snapshotDisposed())
    return failure('The document snapshot helper has retired.');
  if (build !== contentRuntimeBuild)
    return failure(
      'The document snapshot helper is from another build. Refresh its content helpers before using it.',
    );
  const capture = measuredDocument();
  if (capture === undefined || capture.released)
    return failure('The document has no current measured capture to snapshot.');
  if (capture.id !== command.captureId)
    return failure('The document was measured for another capture.');
  if (Date.now() >= command.untilMs)
    return failure('The document snapshot started after its deadline.');
  try {
    const result = await takeSnapshot(command, capture);
    return snapshotDisposed()
      ? failure('The document snapshot helper retired during capture.')
      : result;
  } catch (cause) {
    // Reported to the worker, which cannot receive an Error from the page.
    const reason = cause instanceof Error ? cause.message : String(cause);
    return failure(`The document snapshot failed: ${reason}`);
  }
}

// The document's current capture, which `page.ts` leaves in this isolated
// world. Only an own property counts: a named element can make the same name
// resolve on window.
function measuredDocument(): MeasuredDocument | undefined {
  return Object.hasOwn(window, 'ventriloMeasuredPage')
    ? window.ventriloMeasuredPage
    : undefined;
}

function failure(error: string): SnapshotResult {
  return { ok: false, error };
}

interface Snapshotting {
  readonly page: PageWorld;
  // Whether the document's record lists a request for this absolute URL, and
  // whether it lists every request, so that absence says there was none.
  readonly requested: (url: string) => boolean;
  readonly listsRequests: () => boolean;
  readonly uses: ViewportUses;
  readonly missing: SnapshotMissing[];
  readonly context: FetchContext;
}

async function takeSnapshot(
  command: SnapshotCommand,
  capture: MeasuredDocument,
): Promise<SnapshotResult> {
  const doc = document;
  const annotations = new Map<Element, number>();
  for (const [elementId, reference] of capture.nodes)
    annotations.set(reference.node, elementId);
  const frames = new Map<Element, number>();
  for (const elementId of capture.frames) {
    const owner = capture.nodes.get(elementId);
    if (owner !== undefined) frames.set(owner.node, elementId);
  }
  // A style the isolated world is first to resolve loads its images outside
  // the page's policy, so the page's world resolves first: here, after each
  // wait below and around the walk's own changes to the page.
  const page = pageWorld(window, contentRuntimeNamespace);
  await page.settleStyle();
  // The record is read at each question: it grows while resources load.
  const state: Snapshotting = {
    page,
    requested: (url) => loadState(documentLoads(window), url) === 'requested',
    listsRequests: () => listsRequests(documentLoads(window)),
    uses: viewportUses(doc),
    missing: [],
    context: {
      deadline: command.untilMs - FINISH_RESERVE_MS,
      nonce: command.nonce,
      refused: (url) => loadState(documentLoads(window), url) === 'refused',
      excluded: createUrlExclusionChecker(command.nonce),
      documentOrigin: window.origin,
    },
  };
  // Canvas pixels, video frames and lazy image sources are read before the
  // walk; lazy image probes load while the others are read.
  const lazyImages = lazyImageSources(doc, state.context.deadline, page);
  const canvases = new Map<HTMLCanvasElement, CanvasPaint>();
  const read = await readCanvases(doc);
  await page.settleStyle();
  const docURL = ofDocument(doc, 'URL');
  for (const [canvas, result] of read) {
    if (result.kind === 'pixels') {
      canvases.set(canvas, result);
      continue;
    }
    if (result.kind === 'empty') {
      canvases.set(canvas, { kind: 'fallback', url: null });
      continue;
    }
    const visible = inViewport(canvas);
    state.missing.push({
      reason: 'unreadable-canvas',
      url: missingURL(docURL),
      visible,
    });
    const box = canvas.getBoundingClientRect();
    // A translucent backing stays visible through a clip or transform, even
    // when the label and the entire outline of the canvas are clipped away.
    canvases.set(canvas, {
      kind: 'fallback',
      url: visible
        ? unavailableImage(box, box, 'Canvas not readable', 'translucent')
        : null,
    });
  }
  const video = await readVideoFrames(doc, state.context.deadline);
  await page.settleStyle();
  for (const { video: element, deadline, blank } of video.unreadable) {
    state.missing.push({
      // The contract has no reason for a frame that cannot be read; it is
      // reported like an unreadable canvas.
      reason: deadline ? 'deadline-exceeded' : 'unreadable-canvas',
      url: missingURL(element.currentSrc || docURL),
      visible: inViewport(element),
    });
    // A player that paints nothing live gets a see-through stand-in, so what
    // the page paints behind it stays.
    const box = element.getBoundingClientRect();
    video.frames.set(
      element,
      unavailableImage(
        box,
        box,
        'Video frame unavailable',
        blank ? 'clear' : 'opaque',
      ),
    );
  }
  // A hidden document's video with no data and nothing to show is marked in
  // its place. Live, it paints nothing, so the mark is see-through and what
  // the page paints behind it stays.
  for (const element of video.notLoaded) {
    state.missing.push({
      reason: 'video-not-loaded',
      url: missingURL(element.currentSrc || docURL),
      visible: true,
    });
    const box = element.getBoundingClientRect();
    video.frames.set(
      element,
      unavailableImage(box, box, 'Video not loaded', 'clear'),
    );
  }
  const lazy = await lazyImages;
  await page.settleStyle();
  const walked = walkDocument(doc, state, {
    canvases,
    videoFrames: video.frames,
    lazyImages: lazy,
    frames,
    annotations,
  });
  // Not fetched again; the live page may still paint a previous image there.
  for (const url of walked.writer.undecodedImages)
    state.missing.push({
      reason: 'fetch-failed',
      url: missingURL(url),
      visible: true,
    });
  // The settles above may have had a load refused in this very task, which
  // the record learns of only in a later one; no resource is read before.
  await refusalsDelivered();
  // Inlined sheet text and resources share one budget of markup characters.
  const budget = { remaining: RESOURCE_BUDGET };
  let html = await placeSheets(walked.html, walked.writer, state, budget);
  html = await inlineResources(html, walked.writer, state, budget);
  if (html.length > MAX_SNAPSHOT_HTML_LENGTH)
    return failure(
      `The document snapshot is ${String(html.length)} characters, over the ${String(MAX_SNAPSHOT_HTML_LENGTH)}-character limit.`,
    );
  const parsed = documentSnapshotSchema.safeParse({
    html,
    token: walked.token,
    root: walked.root,
    missing: orderedMissing(state.missing),
  });
  if (!parsed.success)
    return failure(`The document snapshot is invalid: ${parsed.error.message}`);
  return { ok: true, snapshot: parsed.data };
}

function walkDocument(
  doc: Document,
  state: Snapshotting,
  media: {
    readonly canvases: ReadonlyMap<HTMLCanvasElement, CanvasPaint>;
    readonly videoFrames: ReadonlyMap<HTMLVideoElement, string>;
    readonly lazyImages: ReadonlyMap<HTMLImageElement, LazyImageSource>;
    readonly frames: ReadonlyMap<Element, number>;
    readonly annotations: ReadonlyMap<Element, number>;
  },
): {
  html: string;
  token: string;
  root: SnapshotRoot;
  writer: SnapshotWriter;
} {
  // The walk is synchronous, so every pinned animation value and layout read
  // describes the same instant without pausing anything. Its caller has just
  // had the page's world resolve style.
  const { canvases, ...writerMedia } = media;
  const pinned = pinnedAnimationStyles(doc);
  let elements = planSnapshotElements(doc, canvases);
  const sticky = measureSticky(doc, pinned, elements, state.page.resolveStyle);
  // Measuring sticky offsets writes inline styles and can synchronously run
  // page callbacks. The writer must plan the tree after those callbacks.
  if (sticky.size > 0) {
    elements.clear();
    elements = planSnapshotElements(doc, canvases);
  }
  const mediumRoot = rootSizeIsMedium(doc, state.page.resolveStyle);
  const token = randomToken();
  const writer = createSnapshotWriter({
    doc,
    elements,
    token,
    uses: state.uses,
    requested: state.requested,
    listsRequests: state.listsRequests,
    refused: state.context.refused,
    sticky,
    pinned,
    focus: focusStates(doc),
    mediumRoot,
    ...writerMedia,
  });
  let html: string;
  try {
    html = writer.writeDocument();
  } finally {
    elements.clear();
  }
  return { html, token, root: rootFacts(doc, mediumRoot), writer };
}

/** `work` on each item, at most `limit` at once; results in item order. */
async function eachBounded<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < items.length; index = next++) {
      const item = items[index];
      if (item !== undefined) results[index] = await work(item);
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}

/**
 * Sheets the CSSOM refuses (cross-origin) or whose CSSOM lost declarations,
 * fetched and placed where their tokens stand, their text charged to the
 * resource budget. A fetched sheet's own @imports add sheets, so this runs in
 * rounds; a sheet not placed by then is missing.
 */
async function placeSheets(
  walked: string,
  writer: SnapshotWriter,
  state: Snapshotting,
  budget: { remaining: number },
): Promise<string> {
  let html = walked;
  const texts: SheetText[] = [];
  for (
    let round = 0;
    round < SHEET_ROUNDS && texts.length < writer.pendingSheets.length;
    round += 1
  ) {
    const batch = writer.pendingSheets.slice(texts.length);
    texts.push(
      ...(await eachBounded(batch, RESOURCE_WORKERS, (sheet) =>
        fetchStylesheetText(sheet.href, state.context),
      )),
    );
    html = html.replace(writer.sheetPattern, (_match, index: string) => {
      const sheet = writer.pendingSheets[Number(index)];
      const text = texts[Number(index)];
      if (sheet === undefined || text === undefined) return '';
      const placed =
        typeof text === 'object' && text !== null
          ? writer.placeSheet(sheet, text.text)
          : null;
      if (placed !== null && placed.length <= budget.remaining) {
        budget.remaining -= placed.length;
        return placed;
      }
      let reason: SnapshotMissing['reason'] = 'stylesheet-unavailable';
      if (placed !== null) reason = 'budget-exceeded';
      else if (text === 'deadline') reason = 'deadline-exceeded';
      state.missing.push({
        reason,
        url: missingURL(sheet.href),
        visible: null,
      });
      return '';
    });
  }
  return html.replace(writer.sheetPattern, (_match, index: string) => {
    const sheet = writer.pendingSheets[Number(index)];
    if (sheet !== undefined)
      state.missing.push({
        reason: 'stylesheet-unavailable',
        url: missingURL(sheet.href),
        visible: null,
      });
    return '';
  });
}

interface ResourceOutcome {
  readonly dataURL: string | null;
  readonly missing: SnapshotMissing | null;
}

/**
 * Every resource token replaced by its data: URL. A resource that is not
 * inlined is reported missing and replaced by an empty image of its natural
 * size, or a transparent pixel.
 */
async function inlineResources(
  html: string,
  writer: SnapshotWriter,
  state: Snapshotting,
  budget: { remaining: number },
): Promise<string> {
  // Each use inlines its own copy, so a resource is charged once per use.
  const uses = new Map<number, number>();
  for (const match of html.matchAll(writer.resourcePattern)) {
    const index = Number(match[1]);
    uses.set(index, (uses.get(index) ?? 0) + 1);
  }
  const order = Array.from(uses.keys()).filter(
    (index) => writer.resources[index] !== undefined,
  );
  const stored = await eachBounded(order, RESOURCE_WORKERS, (index) => {
    const resource = writer.resources[index];
    return resource === undefined
      ? Promise.resolve(null)
      : storeResource(resource, uses.get(index) ?? 1, writer, state, budget);
  });
  const outcomes = new Map<number, ResourceOutcome>();
  order.forEach((index, position) => {
    const outcome = stored[position];
    if (outcome != null) outcomes.set(index, outcome);
  });
  reportResources(outcomes, writer, state);
  return html.replace(writer.resourcePattern, (_match, index: string) => {
    const outcome = outcomes.get(Number(index));
    if (outcome?.dataURL != null) return outcome.dataURL;
    const resource = writer.resources[Number(index)];
    const natural = resource?.natural ?? null;
    if (
      outcome?.missing?.visible === true &&
      resource?.image === true &&
      resource.display !== null
    ) {
      const ratio = window.devicePixelRatio || 1;
      const shown = {
        width: resource.display.width / ratio,
        height: resource.display.height / ratio,
      };
      return unavailableImage(
        natural ?? shown,
        shown,
        'Image not loaded',
        'opaque',
      );
    }
    return natural === null
      ? TRANSPARENT_GIF
      : placeholderImage(natural.width, natural.height);
  });
}

/**
 * Missing resources in the snapshot's list. A failed font source matters only
 * when no other source of its family was saved (css-tricks.com declares the
 * same family twice; one URL fails, the other draws).
 */
function reportResources(
  outcomes: ReadonlyMap<number, ResourceOutcome>,
  writer: SnapshotWriter,
  state: Snapshotting,
): void {
  const saved = new Set<string>();
  for (const [index, outcome] of outcomes) {
    const family = familyOf(writer, index);
    if (outcome.dataURL !== null && family !== undefined) saved.add(family);
  }
  for (const [index, outcome] of outcomes) {
    if (outcome.missing === null) continue;
    const family = familyOf(writer, index);
    state.missing.push(
      family !== undefined && saved.has(family)
        ? { ...outcome.missing, visible: false }
        : outcome.missing,
    );
  }
}

function familyOf(writer: SnapshotWriter, index: number): string | undefined {
  const url = writer.resources[index]?.url;
  return url === undefined ? undefined : writer.fontFamilies.get(url);
}

async function storeResource(
  resource: SnapshotResource,
  uses: number,
  writer: SnapshotWriter,
  state: Snapshotting,
  budget: { remaining: number },
): Promise<ResourceOutcome> {
  const visible = resourceVisible(resource, writer, state.uses);
  const missing = (reason: SnapshotMissing['reason']): ResourceOutcome => ({
    dataURL: null,
    missing: { reason, url: missingURL(resource.url), visible },
  });
  const fetched = await fetchResource(
    resource.url,
    state.context,
    resource.image ? MAX_IMAGE_SOURCE_BYTES : MAX_RESOURCE_BYTES,
  );
  if (fetched === null) return missing('fetch-failed');
  if (fetched === 'deadline') return missing('deadline-exceeded');
  if (fetched === 'too-large') return missing('too-large');
  // Redrawing, compacting and encoding take time too; past the deadline the
  // resource is missing rather than the snapshot late.
  const { deadline } = state.context;
  if (Date.now() >= deadline) return missing('deadline-exceeded');
  const shown = resource.fixedSize ? null : resource.display;
  if (fetched.size > MAX_RESOURCE_BYTES) {
    // Only an <img> source gets here (the fetch limit keeps others out): it is
    // drawn once at its shown size.
    let redrawn: Blob | null;
    try {
      redrawn = resource.image ? await redrawAtShownSize(fetched, shown) : null;
    } catch {
      // Drawing or encoding it failed; it stays too large to include.
      return missing('too-large');
    }
    if (redrawn === null || redrawn.size > MAX_RESOURCE_BYTES)
      return missing('too-large');
    return await inline(redrawn, uses, { budget, deadline }, missing);
  }
  let blob: Blob;
  try {
    blob = worthCompacting(resource.natural, shown)
      ? await compactImage(fetched, shown)
      : fetched;
    // An image left as fetched that would not fit what remains of the budget
    // is compacted after all, rather than dropped.
    if (
      blob === fetched &&
      inlineCharge(blob.size, uses) > budget.remaining &&
      blob.type.startsWith('image/') &&
      Date.now() < deadline
    )
      blob = await compactImage(fetched, shown);
  } catch {
    // Re-encoding these bytes failed; the rest of the page is still inlined.
    return missing('fetch-failed');
  }
  return await inline(blob, uses, { budget, deadline }, missing);
}

/**
 * The blob as a data: URL charged to the budget, or its missing entry; past
 * the deadline it is not encoded.
 */
async function inline(
  blob: Blob,
  uses: number,
  limits: { readonly budget: { remaining: number }; readonly deadline: number },
  missing: (reason: SnapshotMissing['reason']) => ResourceOutcome,
): Promise<ResourceOutcome> {
  const { budget } = limits;
  if (Date.now() >= limits.deadline) return missing('deadline-exceeded');
  const charge = inlineCharge(blob.size, uses);
  if (charge > budget.remaining) return missing('budget-exceeded');
  budget.remaining -= charge;
  try {
    return {
      dataURL: `data:${plainMimeType(blob.type)};base64,${await blobBase64(blob)}`,
      missing: null,
    };
  } catch {
    budget.remaining += charge;
    return missing('fetch-failed');
  }
}

/**
 * Whether the viewport shows what the resource is for, or null when that is
 * unknown: an <img> in view; a font face whose family text in view asks for
 * and the live page drew with (a face that failed live, or is still loading,
 * shows fallback text there too); a CSS resource of an element in view.
 */
function resourceVisible(
  resource: SnapshotResource,
  writer: SnapshotWriter,
  uses: ViewportUses,
): boolean | null {
  if (resource.image) return true;
  const family = writer.fontFamilies.get(resource.url);
  if (family !== undefined)
    return uses.families.has(family) && writer.loadedFamilies.has(family);
  if (uses.urls.has(resource.url)) return true;
  return resource.url.startsWith('data:') ? false : null;
}

function missingURL(url: string): string {
  return url.startsWith('data:')
    ? 'data:'
    : url.slice(0, MAX_MISSING_URL_LENGTH);
}

// Visible entries first, then unknown, then hidden, within the list's bound.
function orderedMissing(
  missing: readonly SnapshotMissing[],
): SnapshotMissing[] {
  const rank = (entry: SnapshotMissing): number => {
    if (entry.visible === true) return 0;
    return entry.visible === null ? 1 : 2;
  };
  return [...missing]
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, MAX_SNAPSHOT_MISSING);
}
