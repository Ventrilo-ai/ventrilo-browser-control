import {
  BrowserOperationError,
  browserFailure,
  pageTextSchema,
  pageViewSchema,
  readOnlyPdfView,
  BACKGROUND_LAYOUT_REASONS,
  type BackgroundLayoutReason,
  type ActionPageResult,
  type BrowserFailure,
  type PageText,
  type PageView,
  type PageTimings,
  type ClickInput,
  type ObserveMode,
  type DragInput,
  type ScrollInput,
  type SeekVideoInput,
  type SeekVideoResult,
  type InspectVideoInput,
  type InspectVideoResult,
  type SampleVideoInput,
  type SampleVideoResult,
  VIDEO_DEFAULT_MAX_CUES,
  VIDEO_DEFAULT_MAX_CHARS,
  VIDEO_DEFAULT_MAX_WIDTH,
  type SeePageInput,
  type SeePageResult,
  type NavigateTabInput,
  type NavigateTabResult,
  type ReloadTabInput,
  findTextInputSchema,
  type FindTextInput,
  type FindTextResult,
  type FindSummary,
  type WriteInput,
  type WriteFieldsInput,
  type WriteFieldsResult,
  type ClickPointsInput,
  type ClickPointsResult,
  type ClickSequenceInput,
  type PageKey,
  type PressKeyInput,
  type RunStepsInput,
  type RunStepsResult,
  type PreparedUploadFileInput,
} from '../../src/browser-bridge/index.ts';
import { checksumFileBytes } from '../../src/files/index.ts';
import {
  excludedPage,
  excludedPageMessage,
  pausePrivateEntry,
  privateEntryMessage,
  tabExcluded,
  tabPrivacyReason,
} from '../page-privacy.ts';
import {
  OffscreenExpiredError,
  OffscreenIntegrityError,
  withOffscreenDocument,
} from '../offscreen/index.ts';
import { openLink, type OpenTab } from '../tab-links.ts';
import { navigateLink, type NavigateLinkOptions } from './navigation.ts';
import {
  DEFAULT_RENDER_POOL_SIZE,
  parsePageResult,
  framePublicationSchema,
  popupRelayResultSchema,
  readMainWorldResult,
  renderResponseSchema,
  snapshotResultSchema,
  schedulerResultSchema,
  uploadActivationResultSchema,
  runtimeRetirementSchema,
  type MeasuredPage,
  type PageCommand,
  type PageRect,
  type PageResult,
  type PopupRelayCommand,
  type DocumentSnapshot,
  type RenderRequest,
  type RenderResponse,
  type CaptureItem,
  type SnapshotCommand,
  type SnapshotOverlay,
  type SchedulerCommand,
  type SchedulerState,
  type UploadActivationCommand,
  type WriteActivation,
  type ClickTransition,
} from './messages.ts';
import { publishChildIdentity } from './page.ts';
import {
  grantSnapshotResources,
  grantUrlExclusionChecks,
  initializeSnapshotResources,
} from './resources.ts';
import { runPopupRelay } from './popup.ts';
import { popupLimitRefusal } from './popup-limits.ts';
import { runPageScheduler } from './scheduler.ts';
import { runUploadActivation } from './upload.ts';
import { monitorQueue } from './monitor-queue.ts';
import { createTabLocks, TabBusy } from './tab-lock.ts';
import {
  contentRuntimeBuild,
  contentRuntimeNamespace,
  schedulerBuild,
} from './build.ts';
import { retireMainRuntime, retireIsolatedRuntime } from './lifecycle.ts';
import {
  clearLiveTabOverlay,
  moveLiveTabCursor,
  showLiveTabOverlay,
} from './live-overlay.ts';

export { initializeSnapshotResources };
export {
  initializeBackgroundMedia,
  loadMediaWhileHidden,
} from './background-media.ts';
export {
  initializeLiveTabOverlay,
  showLiveTabOverlay,
  watchOpenedTabOverlay,
  clearLiveTabOverlay,
  clearAllLiveTabOverlays,
  recheckLiveTabOverlays,
  forgetLiveTabOverlay,
  type StopTaskResult,
} from './live-overlay.ts';

export interface LiveOverlayAdmission {
  readonly thread: string;
  readonly label: string;
  readonly stillActive?: () => boolean;
}

export interface RuntimeRetirementReport {
  readonly documents: number;
  readonly retired: number;
  readonly refreshRequired: boolean;
  readonly reasons: readonly string[];
}

export function retirePageRuntimes(
  tab: number,
  untilMs: number,
): Promise<RuntimeRetirementReport> {
  return retireRuntimes(
    { tabId: tab, allFrames: true },
    untilMs,
    () =>
      new Error(
        'Page-runtime retirement exhausted its acknowledgement budget.',
      ),
  );
}

async function retireRuntimes(
  target: chrome.scripting.InjectionTarget,
  untilMs: number,
  expired: () => Error,
): Promise<RuntimeRetirementReport> {
  function checkDeadline(): void {
    if (!Number.isFinite(untilMs) || Date.now() >= untilMs) throw expired();
  }
  checkDeadline();
  const isolated = await chrome.scripting.executeScript({
    injectImmediately: true,
    target,
    func: retireIsolatedRuntime,
    args: [contentRuntimeBuild, untilMs],
  });
  const documents = isolated.map((result) => result.documentId);
  if (documents.length === 0 || new Set(documents).size !== documents.length)
    throw new Error('Page-runtime retirement returned no unique documents.');
  const requested = target.documentIds;
  if (
    requested !== undefined &&
    (documents.length !== requested.length ||
      documents.some((id) => !requested.includes(id)))
  )
    throw new Error('The document changed during the helper handoff.');
  checkDeadline();
  const main = await chrome.scripting.executeScript({
    injectImmediately: true,
    target: { tabId: target.tabId, documentIds: documents },
    world: 'MAIN',
    func: retireMainRuntime,
    args: [contentRuntimeBuild, contentRuntimeNamespace, untilMs],
  });
  if (
    main.length !== documents.length ||
    new Set(main.map((result) => result.documentId)).size !==
      documents.length ||
    main.some((result) => !documents.includes(result.documentId))
  )
    throw new Error(
      'A document changed before page-runtime retirement completed.',
    );
  let retired = 0;
  let refreshRequired = false;
  const reasons: string[] = [];
  for (const result of [...main, ...isolated]) {
    const report = runtimeRetirementSchema.parse(result.result);
    if (report.build !== contentRuntimeBuild)
      throw new Error(
        'A page-runtime retirement acknowledged a different build.',
      );
    retired += report.retired;
    refreshRequired ||= report.refreshRequired;
    for (const reason of report.reasons)
      if (!reasons.includes(reason) && reasons.length < 8) reasons.push(reason);
  }
  checkDeadline();
  if (!refreshRequired && reasons.length > 0)
    console.warn('Could not retire an optional page helper cleanly.', {
      tab: target.tabId,
      reason: reasons.join(' ').slice(0, 2000),
    });
  return { documents: documents.length, retired, refreshRequired, reasons };
}

interface Frame {
  readonly pdf?: boolean;
  readonly frameId: number;
  readonly documentId: string;
}
type FramePaint = Extract<CaptureItem, { type: 'frame' }>;
interface FrameCapture {
  readonly page: MeasuredPage;
  /** Capture's reasons for unmeasured layout, from documents in the image. */
  readonly layoutIncomplete: readonly BackgroundLayoutReason[];
  readonly png: string;
  readonly source: SourceView;
}
type UnavailablePaint = Extract<CaptureItem, { type: 'unavailable' }>;
type ChildView =
  | {
      readonly status: 'captured';
      readonly owner: FramePaint;
      readonly source: SourceView;
    }
  | {
      readonly status: 'unavailable';
      readonly owner: FramePaint | UnavailablePaint;
      readonly reason: string;
    };
interface SourceView {
  readonly frame: Frame;
  readonly captureId: string;
  readonly width: number;
  readonly height: number;
  readonly children: readonly ChildView[];
}
interface CurrentView {
  readonly id: string;
  readonly tab: number;
  readonly createdAt: number;
  readonly source: SourceView;
  readonly editorClick?: {
    readonly documentId: string;
    readonly transition: ClickTransition;
  };
  readonly writeActivation?: {
    readonly documentId: string;
    readonly binding: WriteActivation;
  };
}
interface CaptureBudget {
  monitorWait?: AbortSignal;
  readonly startedAt: number;
  readonly signal: AbortSignal | undefined;
  frames: number;
  pixels: number;
  measureMs: number;
  renderMs: number;
  /** Page callbacks that threw while the runtime ran them in this operation. */
  scriptErrors: number;
}
interface RoutedPoint {
  readonly source: SourceView;
  readonly elementId: number;
  readonly x: number;
  readonly y: number;
  readonly control?: {
    readonly elementId: number;
    readonly label: string;
    readonly strict?: boolean;
  };
  readonly parents: readonly {
    readonly source: SourceView;
    readonly owner: FramePaint;
    readonly x: number;
    readonly y: number;
  }[];
}
const views = new Map<number, CurrentView>();
// The envelope of the operation running on each tab. Page injections made for that
// operation are bounded by its current envelope.
const operating = new Map<number, CaptureBudget>();
const captureBudgetMs = 15_000;
class CaptureIntegrityError extends Error {}
class MonitorWaitError extends CaptureIntegrityError {}
class PopupCleanupError extends AggregateError {}

interface NativeWriteState {
  phase: 'initial' | 'preparing' | 'prepared' | 'written';
}

interface ClickSourceResult {
  readonly urls: readonly string[];
  readonly transition: ClickTransition | null;
  readonly timings: Required<
    Pick<
      PageTimings,
      | 'clickSchedulerMs'
      | 'clickPopupStartMs'
      | 'clickSourceMs'
      | 'clickPopupFinishMs'
      | 'clickPageMs'
      | 'clickPageValidationMs'
      | 'clickPageEventsMs'
    >
  >;
}

interface BoundWriteField {
  readonly point: RoutedPoint;
  readonly viewport: { readonly x: number; readonly y: number };
  readonly text: string;
  readonly receipt: WriteFieldsResult['fields'][number];
}
type PicturedBatchTarget =
  | { readonly kind: 'click'; readonly x: number; readonly y: number }
  | {
      readonly kind: 'write';
      readonly x: number;
      readonly y: number;
      readonly text: string;
    }
  | { readonly kind: 'key'; readonly key: PageKey };
type BoundBatchTarget =
  | ({ readonly kind: 'write' } & BoundWriteField)
  | {
      readonly kind: 'click';
      readonly point: RoutedPoint;
      readonly viewport: { readonly x: number; readonly y: number };
      readonly receipt: WriteFieldsResult['fields'][number];
    }
  | {
      // The point of the step before it, whose target receives the key.
      readonly kind: 'key';
      readonly point: RoutedPoint;
      readonly key: PageKey;
      readonly receipt: WriteFieldsResult['fields'][number];
    };

// Capture, pictured batches, sequences, single actions and find each start a
// fresh envelope here. Callers retain their original start point and reuse the
// same budget for every later capture; no validation or await moves here.
function createCaptureBudget(
  tab: number,
  startedAt = performance.now(),
): CaptureBudget {
  const budget: CaptureBudget = {
    startedAt,
    signal: operating.get(tab)?.signal,
    frames: 0,
    pixels: 0,
    measureMs: 0,
    renderMs: 0,
    scriptErrors: 0,
  };
  if (operating.has(tab)) operating.set(tab, budget);
  return budget;
}

function requireCaptureBudget(budget: Pick<CaptureBudget, 'startedAt'>): void {
  if (performance.now() - budget.startedAt >= captureBudgetMs)
    throw new CaptureIntegrityError('Page operation exceeded 15 seconds.');
}

function failure(
  message: string,
  code: string,
  status: NonNullable<BrowserFailure['action']>['status'],
  cause?: unknown,
): BrowserOperationError {
  return new BrowserOperationError(
    message,
    browserFailure('dispatch', code, cause, { status, result: null }),
    { cause },
  );
}

function requireConnection(signal: AbortSignal | undefined): void {
  if (signal?.aborted)
    throw failure(
      'The browser connection ended before this step could run.',
      'connection-interrupted',
      'not-attempted',
      signal.reason,
    );
}

function requireDispatch(tab: number): void {
  const budget = operating.get(tab);
  budget?.monitorWait?.throwIfAborted();
  requireConnection(budget?.signal);
}

function openCommandLink(
  tab: number,
  url: string,
  opener: OpenTab | undefined,
): Promise<number> {
  const signal = operating.get(tab)?.signal;
  requireConnection(signal);
  const input = { tab, url };
  return opener === undefined
    ? openLink(input, undefined, signal)
    : opener(input);
}
const tabLocks = createTabLocks();
// An agent operation waits at most this long for a monitor capture holding its
// tab, so its whole run stays inside Bridge's command deadline.
const agentWaitMs = 5_000;
// A monitor capture passes its start time and waits for the tab within its own
// envelope. Without it, the caller is an agent operation.
async function exclusively<T>(
  tab: number,
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
  monitor?: { readonly startedAt: number; readonly yieldToAgent: () => void },
  overlay?: LiveOverlayAdmission,
): Promise<T> {
  const release = await tabLocks
    .acquire(
      tab,
      monitor === undefined ? 'agent' : 'monitor',
      monitor === undefined
        ? Date.now() + agentWaitMs
        : Date.now() +
            captureBudgetMs -
            (performance.now() - monitor.startedAt),
      signal,
      monitor?.yieldToAgent,
    )
    .catch((cause: unknown) => {
      requireConnection(signal);
      if (cause instanceof TabBusy)
        throw failure(cause.message, 'tab-busy', 'not-attempted', cause);
      throw cause;
    });
  operating.set(tab, {
    startedAt: performance.now(),
    signal,
    frames: 0,
    pixels: 0,
    measureMs: 0,
    renderMs: 0,
    scriptErrors: 0,
  });
  try {
    requireConnection(signal);
    const privacy = await tabPrivacyReason(tab);
    requireConnection(signal);
    if (privacy !== null) {
      views.delete(tab);
      void clearLiveTabOverlay(tab);
      throw failure(privacy, 'page-private', 'not-attempted');
    }
    admitLiveOverlay(tab, overlay);
    return await operation();
  } finally {
    operating.delete(tab);
    release();
  }
}
function admitLiveOverlay(
  tab: number,
  overlay: LiveOverlayAdmission | undefined,
): void {
  if (overlay !== undefined && (overlay.stillActive?.() ?? true))
    void showLiveTabOverlay({
      tab,
      label: overlay.label,
      thread: overlay.thread,
    });
}
// An injection settles only when every targeted document answers, and a document can
// stay unanswering indefinitely. Every page injection is therefore bounded by the
// operation's envelope; running out of it is the operation's budget exhaustion.
class InjectionBudgetExhausted extends CaptureIntegrityError {}
// A child frame that has not published its identity after this long is treated as
// unanswering, and only that frame's region becomes unavailable.
const frameAnswerMs = 2_000;
class FrameUnanswered extends Error {}
class FrameGone extends Error {}
async function answeredBy<T>(
  work: Promise<T>,
  untilMs: number,
  late: () => Error,
): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => {
      expired.reject(late());
    },
    Math.max(0, untilMs - Date.now()),
  );
  try {
    return await Promise.race([work, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}
function injectionUntil(tab: number): number {
  const budget = operating.get(tab);
  if (budget === undefined)
    throw new Error('A page injection ran outside an operation envelope.');
  return Date.now() + captureBudgetMs - (performance.now() - budget.startedAt);
}
// Cleanup commands still get this long after the envelope expires, so a document that
// cleans up promptly is not reported as failed (measured answers: at most 196 ms).
const cleanupGraceMs = 1_000;
const cleanupCommands = new Set([
  'end-observation',
  'end-monitor-capture',
  'release-upload',
  'release-find',
  'release-capture',
  'finish',
]);
async function inject<T>(
  tab: number,
  injection: () => Promise<T>,
  cleanup = false,
  untilMs?: number,
): Promise<T> {
  if (!cleanup) requireDispatch(tab);
  let deadline = injectionUntil(tab);
  const subBudget = !cleanup && untilMs !== undefined && untilMs < deadline;
  if (cleanup) deadline = Math.max(deadline, Date.now() + cleanupGraceMs);
  else if (untilMs !== undefined) deadline = Math.min(deadline, untilMs);
  return answeredBy(
    injection(),
    deadline,
    () =>
      new InjectionBudgetExhausted(
        subBudget
          ? 'A page document did not answer within the operation sub-budget.'
          : `A page document did not answer within the ${String(captureBudgetMs / 1000)}-second operation budget.`,
      ),
  );
}
function describeUnavailableTab(
  source: chrome.tabs.Tab,
  allowReloadHint = true,
): string {
  const state: { readonly frozen?: boolean } = source;
  const observed = `incognito=${String(source.incognito)}, discarded=${String(source.discarded)}, frozen=${state.frozen === undefined ? 'unavailable' : String(state.frozen)}`;
  if (source.incognito)
    return `See page requires a loaded, unfrozen, non-incognito tab. Observed tab state: ${observed}.`;
  if (source.discarded)
    return allowReloadHint
      ? `This tab was discarded by the browser to save memory and has no loaded page (${observed}). Use reload_tab to reload it (which resets in-memory page state and scroll position), or ask the user to select the tab in the browser.`
      : 'Reload was requested, but the tab remained discarded. Ask the user to select the tab in the browser.';
  return allowReloadHint
    ? `This tab is frozen/asleep in the background (${observed}). Use reload_tab to reload it if losing in-memory page state and scroll position is acceptable, or ask the user to select the tab in the browser to wake it in place.`
    : 'Reload was requested, but the tab remained frozen in the background (for example, inside a collapsed tab group). Ask the user to expand the group or select the tab in the browser.';
}
function assertHttpTabUrl(
  source: chrome.tabs.Tab,
  missingUrlMessage: string,
): void {
  if (source.url === undefined || source.url === '')
    throw new Error(missingUrlMessage);
  const parsed = URL.parse(source.url);
  if (parsed === null || !['http:', 'https:'].includes(parsed.protocol))
    throw new Error('Only HTTP(S) pages are supported.');
  if (tabExcluded(source))
    throw failure(excludedPageMessage, 'page-private', 'not-attempted');
}
interface ReadFrameOptions {
  readonly source?: chrome.tabs.Tab;
  readonly allowReloadHint?: boolean;
}
// One frame's current document. Targeting the frame alone keeps an unrelated
// document that never answers from holding this read.
async function readFrame(
  tab: number,
  frameId: number,
  options?: ReadFrameOptions,
): Promise<Frame> {
  requireDispatch(tab);
  const source = options?.source ?? (await chrome.tabs.get(tab));
  if (source.incognito || source.discarded || source.frozen)
    throw new Error(
      describeUnavailableTab(source, options?.allowReloadHint ?? true),
    );
  assertHttpTabUrl(
    source,
    'The tab has no committed URL available for capture.',
  );
  let results: chrome.scripting.InjectionResult<{
    nonce: string | null;
    pdf?: boolean;
  }>[];
  try {
    results = await inject(tab, () =>
      chrome.scripting.executeScript({
        injectImmediately: true,
        target: { tabId: tab, frameIds: [frameId] },
        world: 'ISOLATED',
        func: publishChildIdentity,
        args: [null],
      }),
    );
  } catch (cause) {
    // Only Chrome's answer that the frame is absent means the pictured frame is gone.
    if (cause instanceof Error && cause.message.startsWith('No frame with id'))
      throw new FrameGone(
        'The pictured frame no longer exists. See the page again.',
        { cause },
      );
    throw cause;
  }
  const result = results[0];
  if (results.length !== 1 || result?.frameId !== frameId)
    throw new FrameGone(
      'The pictured frame no longer exists. See the page again.',
    );
  return {
    frameId: result.frameId,
    documentId: result.documentId,
    ...(result.result?.pdf ? { pdf: true } : {}),
  };
}
async function requireDocumentAccess(
  tab: number,
  documentId: string,
): Promise<void> {
  requireDispatch(tab);
  const frame = await chrome.webNavigation.getFrame({ tabId: tab, documentId });
  if (frame?.documentId !== documentId || frame.documentLifecycle !== 'active')
    throw new Error(
      'Chrome could not confirm the document for page exclusions.',
    );
  if (excludedPage(frame.url))
    throw failure(excludedPageMessage, 'page-private', 'not-attempted');
}
// Every injectable document in the tab, or null when one does not answer within
// frameAnswerMs (the listing is then unconfirmed).
async function listFrames(tab: number): Promise<Frame[] | null> {
  requireDispatch(tab);
  try {
    const results = await answeredBy(
      chrome.scripting.executeScript({
        injectImmediately: true,
        target: { tabId: tab, allFrames: true },
        world: 'ISOLATED',
        func: publishChildIdentity,
        args: [null],
      }),
      Math.min(injectionUntil(tab), Date.now() + frameAnswerMs),
      () => new FrameUnanswered('A document in the tab did not answer.'),
    );
    return results.map((result) => ({
      frameId: result.frameId,
      documentId: result.documentId,
    }));
  } catch (cause) {
    if (cause instanceof FrameUnanswered) return null;
    throw cause;
  }
}
async function documentCurrent(tab: number, frame: Frame): Promise<boolean> {
  try {
    return (
      (await readFrame(tab, frame.frameId)).documentId === frame.documentId
    );
  } catch (cause) {
    if (cause instanceof FrameGone) return false;
    throw cause;
  }
}
async function sourceCommand(
  tab: number,
  source: Pick<Frame, 'documentId'>,
  command: PageCommand,
  options?: {
    readonly immediate?: boolean;
    readonly untilMs?: number;
    readonly monitorLease?: { dispatched: boolean };
  },
): Promise<Exclude<PageResult, { type: 'error' }>> {
  const cleanup = cleanupCommands.has(command.type);
  const immediate = options?.immediate !== false;
  const target = { tabId: tab, documentIds: [source.documentId] };
  async function invokeInstalled(): Promise<unknown> {
    const results = await inject(
      tab,
      () => {
        if (options?.monitorLease) options.monitorLease.dispatched = true;
        return chrome.scripting.executeScript({
          ...(immediate ? { injectImmediately: true } : {}),
          target,
          func: runInstalledPage,
          args: [command, contentRuntimeBuild],
        });
      },
      cleanup,
      options?.untilMs,
    );
    const result = results[0];
    if (results.length !== 1 || result?.documentId !== source.documentId)
      throw new Error('The pictured document did not return one result.');
    return result.result;
  }
  function missingHelper(raw: unknown): boolean {
    return (
      typeof raw === 'object' &&
      raw !== null &&
      Reflect.get(raw, 'type') === 'page-helper-missing'
    );
  }
  async function run(): Promise<PageResult> {
    if (!cleanup) await requireDocumentAccess(tab, source.documentId);
    let raw = await invokeInstalled();
    if (missingHelper(raw)) {
      // A missing helper confirms the probe never ran the command.
      if (options?.monitorLease) options.monitorLease.dispatched = false;
      await inject(
        tab,
        () =>
          chrome.scripting.executeScript({
            ...(immediate ? { injectImmediately: true } : {}),
            target,
            files: ['dom-capture/page-entry.js'],
          }),
        cleanup,
        options?.untilMs,
      );
      raw = await invokeInstalled();
      // An unpacked update can leave Chrome running an older service worker.
      if (missingHelper(raw)) {
        if (options?.monitorLease) options.monitorLease.dispatched = false;
        throw failure(
          'The Ventrilo page helper is unavailable. Reload Ventrilo in chrome://extensions (or turn it off and on), then refresh this tab.',
          'content-refresh-required',
          'not-attempted',
        );
      }
    }
    return parsePageResult(raw, (page) => pageTextSchema.parse(page));
  }
  let outcome = await run();
  // A fresh observation can meet an open document the bounded update sweep
  // missed. Only these entry commands can re-enter after the build guard.
  if (
    outcome.type === 'error' &&
    outcome.rejection === 'content-refresh-required' &&
    (command.type === 'begin-observation' ||
      command.type === 'begin-monitor-capture' ||
      command.type === 'begin-find' ||
      command.type === 'resolve-live-control' ||
      command.type === 'extract-text')
  ) {
    if (options?.monitorLease) options.monitorLease.dispatched = false;
    await requireDocumentAccess(tab, source.documentId);
    requireDispatch(tab);
    const operationUntil = injectionUntil(tab);
    const untilMs = Math.min(operationUntil, Date.now() + frameAnswerMs);
    const expired = () =>
      untilMs === operationUntil || Date.now() >= operationUntil
        ? new InjectionBudgetExhausted(
            'The page operation exceeded its budget during helper handoff.',
          )
        : new FrameUnanswered(
            'The document did not answer the helper handoff.',
          );
    const report = await answeredBy(
      retireRuntimes(target, untilMs, expired),
      untilMs,
      expired,
    );
    if (report.refreshRequired) {
      console.warn('Page helper handoff requires a refresh.', {
        tab,
        reasons: report.reasons,
      });
      throw failure(
        'Refresh this page before using Ventrilo.',
        'content-refresh-required',
        'not-attempted',
      );
    }
    outcome = await run();
  }
  if (outcome.type === 'error' && outcome.privateEntry === true) {
    views.delete(tab);
    void clearLiveTabOverlay(tab);
    await pausePrivateEntry(tab);
    throw failure(
      privateEntryMessage,
      'sensitive-entry-required',
      outcome.rejection === null ? 'unknown' : 'not-attempted',
    );
  }
  if (outcome.type === 'error')
    throw failure(
      outcome.error,
      outcome.rejection ?? 'input-outcome-unknown',
      outcome.rejection === null ? 'unknown' : 'not-attempted',
    );
  return outcome;
}
async function schedule(
  tab: number,
  frame: Frame,
  command: SchedulerCommand,
  options?: { readonly immediate?: boolean },
): Promise<SchedulerState> {
  const target = { tabId: tab, documentIds: [frame.documentId] };
  const immediate = options?.immediate ?? true;
  const invoke = (
    fn: (cmd: SchedulerCommand, build: string, namespace: string) => unknown,
  ) =>
    inject(tab, () =>
      chrome.scripting.executeScript({
        injectImmediately: immediate,
        target,
        world: 'MAIN',
        func: fn,
        args: [command, schedulerBuild, contentRuntimeNamespace],
      }),
    );
  let results = await invoke(runInstalledScheduler);
  let result = results[0];
  if (results.length !== 1 || result?.documentId !== frame.documentId)
    throw new Error('Animation settling lost its document.');
  if (
    typeof result.result === 'object' &&
    result.result !== null &&
    Reflect.get(result.result, 'missing') === true
  ) {
    results = await invoke(runPageScheduler);
    result = results[0];
    if (results.length !== 1 || result?.documentId !== frame.documentId)
      throw new Error('Animation settling lost its document.');
  }
  return readMainWorldResult(
    schedulerResultSchema,
    result.result,
    'The page scheduler failed.',
  );
}
// Serialized into MAIN for fast-path scheduler calls without re-sending `runPageScheduler`.
function runInstalledScheduler(
  command: SchedulerCommand,
  build: string,
  namespace: string,
): unknown {
  const slot = `ventriloAnimationScheduler${namespace}`;
  const controller: unknown = Object.hasOwn(window, slot)
    ? Reflect.get(window, slot)
    : undefined;
  if (
    typeof controller !== 'object' ||
    controller === null ||
    !('version' in controller) ||
    controller.version !== 9 ||
    !('build' in controller) ||
    controller.build !== build ||
    !('retired' in controller) ||
    controller.retired === true ||
    !('advance' in controller) ||
    typeof controller.advance !== 'function'
  )
    return { missing: true };
  if (command.type !== 'advance')
    return {
      ok: true,
      advancedCallbacks: 0,
      pendingCallbacks: 0,
      completedEffects: 0,
      deliveredResizes: 0,
      deliveredIntersections: 0,
      runtimePending: false,
      resizeIssues: [],
      callbackErrors: 0,
    };
  const next: unknown = Reflect.apply(controller.advance, controller, []);
  return Promise.resolve(next).then(
    (state: unknown) =>
      typeof state === 'object' && state !== null
        ? { ok: true, ...state }
        : { ok: false, error: 'Invalid page runtime state.' },
    (cause: unknown) => ({
      ok: false,
      error: cause instanceof Error ? cause.message : String(cause),
    }),
  );
}
// UTF-8 bytes of JSON one render request (the snapshot markup and its child
// frames' images) may take to the offscreen document, under Chrome's 64 MiB
// (67,108,864-byte) extension message limit.
const maxRenderBytes = 60_000_000;
// One document's image holds a renderer slot at most this long. Multiple tabs
// share the offscreen document's iframe pool up to `DEFAULT_RENDER_POOL_SIZE`
// concurrently; if an iframe hangs past `holdMs`, `offscreen.ts` recycles only
// that slot before this service-worker backstop grace closes the whole
// offscreen document.
const renderMaxMs = 5_000;
const renderBackstopGraceMs = 250;
// A child document whose image overran its hold is remembered in service-worker
// memory and retried with a shorter limit so a transient stall recovers if it
// then renders within that limit; a second overrun skips it for a cooldown,
// after which it is retried with that shorter limit again. A successful render
// clears the record, and navigation mints a new documentId.
const slowFrameRenderMaxMs = 1_000;
const slowFrameCooldownMs = 60_000;
const slowFrameRetentionMs = 120_000;
const maxSlowFrames = 64;
const renderOverrunMessage =
  'Rendering this document’s image exceeded its time limit and was stopped.';
const slowFrameSkippedMessage =
  'Rendering this document’s image previously exceeded its time limit.';

type SlowChildFrame =
  | { readonly state: 'retry'; readonly expiresAt: number }
  | {
      readonly state: 'skip';
      readonly retryAt: number;
      readonly expiresAt: number;
    };

const slowChildFrames = new Map<string, SlowChildFrame>();

function slowChildKey(tab: number, documentId: string): string {
  return `${String(tab)}:${documentId}`;
}

function slowChildPolicy(
  tab: number,
  documentId: string,
): 'normal' | 'retry' | 'skip' {
  const now = Date.now();
  const key = slowChildKey(tab, documentId);
  const entry = slowChildFrames.get(key);
  if (entry === undefined) return 'normal';
  if (now >= entry.expiresAt) {
    slowChildFrames.delete(key);
    return 'normal';
  }
  if (entry.state === 'skip' && now < entry.retryAt) return 'skip';
  return 'retry';
}

function recordSlowChildOverrun(
  tab: number,
  documentId: string,
  wasRetry: boolean,
): void {
  const now = Date.now();
  for (const [candidate, entry] of slowChildFrames)
    if (now >= entry.expiresAt) slowChildFrames.delete(candidate);
  const key = slowChildKey(tab, documentId);
  slowChildFrames.delete(key);
  if (slowChildFrames.size >= maxSlowFrames) {
    const oldest = slowChildFrames.keys().next();
    if (!oldest.done) slowChildFrames.delete(oldest.value);
  }
  slowChildFrames.set(
    key,
    wasRetry
      ? {
          state: 'skip',
          retryAt: now + slowFrameCooldownMs,
          expiresAt: now + slowFrameCooldownMs + slowFrameRetentionMs,
        }
      : { state: 'retry', expiresAt: now + slowFrameRetentionMs },
  );
}

async function render(
  request: Omit<RenderRequest, 'target'>,
  signal: AbortSignal | undefined,
  holdMs = renderMaxMs,
  child?: { readonly tab: number; readonly documentId: string },
  waitSignal?: AbortSignal,
): Promise<Extract<RenderResponse, { ok: true }>> {
  const message: RenderRequest = { target: 'page-snapshot', ...request };
  // Check serialized byte size before crossing Chrome messaging: a UTF-16 code
  // unit encodes to at most 3 UTF-8 bytes, so skip TextEncoder when even the
  // 3x upper bound on the full JSON payload stays within maxRenderBytes.
  const serialized = JSON.stringify(message);
  let bytes = serialized.length;
  if (bytes <= maxRenderBytes && serialized.length * 3 > maxRenderBytes)
    bytes = new TextEncoder().encode(serialized).byteLength;
  if (bytes > maxRenderBytes)
    throw new Error(
      `The page image request is at least ${String(bytes)} bytes, over the ${String(maxRenderBytes)}-byte message limit.`,
    );
  waitSignal?.throwIfAborted();
  requireConnection(signal);
  const hold = { full: false };
  const recordOverrun = (): void => {
    if (child !== undefined && hold.full)
      recordSlowChildOverrun(child.tab, child.documentId, holdMs < renderMaxMs);
  };
  type OffscreenRenderOutcome =
    | { readonly kind: 'wait-aborted' }
    | { readonly kind: 'aborted' }
    | { readonly kind: 'response'; readonly response: RenderResponse };
  try {
    const outcome = await withOffscreenDocument<OffscreenRenderOutcome>(
      {
        url: 'dom-capture/offscreen.html',
        reasons: [chrome.offscreen.Reason.BLOBS],
        justification:
          'Render the current page and its visible frames as one image.',
      },
      {
        untilMs: request.deadline,
        holdMs,
        concurrency: DEFAULT_RENDER_POOL_SIZE,
        backstopGraceMs: renderBackstopGraceMs,
        waitSignal,
      },
      async (untilMs) => {
        // Distinguish a document exhausting its own hold from the outer
        // operation deadline cutting that hold short.
        hold.full = untilMs < request.deadline;
        if (waitSignal?.aborted === true) return { kind: 'wait-aborted' };
        if (signal?.aborted === true) return { kind: 'aborted' };
        const value: unknown = await chrome.runtime.sendMessage({
          ...message,
          deadline: untilMs,
        });
        const response = renderResponseSchema.parse(value);
        // Every image of the operation needs the renderer; image and per-slot
        // timeout failures are isolated inside the offscreen iframe pool and
        // returned without tearing down sibling renders.
        if (!response.ok && response.scope === 'renderer')
          throw new CaptureIntegrityError(response.error);
        return { kind: 'response', response };
      },
    );
    if (outcome.kind === 'wait-aborted') {
      waitSignal?.throwIfAborted();
      throw new MonitorWaitError('Monitor draw wait was aborted.');
    }
    if (outcome.kind === 'aborted') {
      requireConnection(signal);
      throw new CaptureIntegrityError('Capture connection closed.');
    }
    const { response } = outcome;
    if (!response.ok) {
      if (response.scope === 'timeout') recordOverrun();
      throw new Error(response.error);
    }
    if (child !== undefined)
      slowChildFrames.delete(slowChildKey(child.tab, child.documentId));
    return response;
  } catch (cause) {
    // Only this document's image is lost: the renderer was closed with it, and
    // the next image gets a new one.
    if (cause instanceof OffscreenExpiredError) {
      recordOverrun();
      throw new Error(renderOverrunMessage, { cause });
    }
    if (cause instanceof OffscreenIntegrityError)
      throw new CaptureIntegrityError(cause.message, { cause });
    throw cause;
  }
}

// A snapshot gets at most this long, reserving up to 3.5 seconds
// of the operation for child frames and rendering.
const snapshotMaxMs = 9_000;
// The snapshot reports within its own deadline; its injection is abandoned
// this long after it.
const snapshotAnswerGraceMs = 1_000;

// Reads the document's script-free SVG snapshot right after its measurement,
// which `ventriloSnapshot` requires to be the document's current capture.
// Resource fallback fetches are granted to this document only while it runs.
async function snapshotDocument(
  tab: number,
  frame: Frame,
  captureId: string,
): Promise<DocumentSnapshot> {
  const operationUntil = injectionUntil(tab);
  const now = Date.now();
  const remaining = Math.max(0, operationUntil - now);
  const reserve = Math.min(3500, remaining / 2);
  const untilMs = Math.min(
    operationUntil,
    now + Math.min(snapshotMaxMs, remaining - reserve),
  );
  // Chrome's record of the document's URL decides whether its own local host
  // may serve its resources; a document Chrome no longer lists gets no such
  // exception.
  requireDispatch(tab);
  const documentURL =
    (
      await chrome.webNavigation.getFrame({
        tabId: tab,
        documentId: frame.documentId,
      })
    )?.url ?? null;
  requireDispatch(tab);
  const grant = grantSnapshotResources(
    tab,
    frame.documentId,
    documentURL,
    untilMs,
    excludedPage,
  );
  try {
    const target = { tabId: tab, documentIds: [frame.documentId] };
    const command: SnapshotCommand = { captureId, untilMs, nonce: grant.nonce };
    // The bundle stays installed in the document's isolated world; run
    // optimistically and inject snapshot.js only when absent or mismatched.
    const runSnapshot = () =>
      answeredBy(
        chrome.scripting.executeScript({
          injectImmediately: true,
          target,
          func: takeSnapshot,
          args: [command, contentRuntimeBuild],
        }),
        Math.min(operationUntil - reserve / 2, untilMs + snapshotAnswerGraceMs),
        () =>
          injectionUntil(tab) <= Date.now()
            ? new InjectionBudgetExhausted(
                `A page document did not answer within the ${String(captureBudgetMs / 1000)}-second operation budget.`,
              )
            : new Error(
                'The document snapshot did not finish by its deadline.',
              ),
      );
    requireDispatch(tab);
    let results = await runSnapshot();
    let result = results[0];
    if (results.length !== 1 || result?.documentId !== frame.documentId)
      throw new Error('The pictured document did not return one snapshot.');
    if (
      typeof result.result === 'object' &&
      result.result !== null &&
      Reflect.get(result.result, 'missing') === true
    ) {
      await inject(tab, () =>
        chrome.scripting.executeScript({
          injectImmediately: true,
          target,
          files: ['dom-capture/snapshot.js'],
        }),
      );
      requireDispatch(tab);
      results = await runSnapshot();
      result = results[0];
      if (results.length !== 1 || result?.documentId !== frame.documentId)
        throw new Error('The pictured document did not return one snapshot.');
    }
    const outcome = snapshotResultSchema.parse(result.result);
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome.snapshot;
  } finally {
    grant.revoke();
  }
}
// Chrome serializes these functions into the page's isolated world, where
// `page-entry.js` defines `ventriloPage` and `snapshot.js` defines
// `ventriloSnapshot`. Only own properties count: a named element can make the
// same names resolve on window.
function runInstalledPage(command: PageCommand, build: string): unknown {
  const buildOwner = Object.hasOwn(window, 'ventriloPageBuild')
    ? window.ventriloPageBuild
    : undefined;
  const run = Object.hasOwn(window, 'ventriloPage')
    ? window.ventriloPage
    : undefined;
  if (buildOwner !== build || typeof run !== 'function')
    return { type: 'page-helper-missing' };
  return run(command);
}
async function takeSnapshot(
  command: SnapshotCommand,
  build: string,
): Promise<unknown> {
  const buildOwner = Object.hasOwn(window, 'ventriloSnapshotBuild')
    ? window.ventriloSnapshotBuild
    : undefined;
  const run = Object.hasOwn(window, 'ventriloSnapshot')
    ? window.ventriloSnapshot
    : undefined;
  if (buildOwner !== build || typeof run !== 'function')
    return { missing: true };
  return await run(command, build);
}

async function measure(
  tab: number,
  frame: Frame,
  captureId: string,
  budget: CaptureBudget,
): Promise<{
  readonly page: MeasuredPage;
  readonly layoutIncomplete: readonly BackgroundLayoutReason[];
}> {
  const started = performance.now();
  let quietSince = started;
  let settling: MeasuredPage['settling'] = 'changing';
  let layoutStatus: readonly string[] = [];
  while (performance.now() - started < 2000) {
    if (performance.now() - budget.startedAt >= 15000)
      throw new CaptureIntegrityError('Page composition exceeded 15 seconds.');
    requireDispatch(tab);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    const advancement = await schedule(tab, frame, { type: 'advance' });
    layoutStatus = advancement.resizeIssues;
    budget.scriptErrors += advancement.callbackErrors;
    const sample = await sourceCommand(tab, frame, {
      type: 'sample-observation',
      captureId,
    });
    if (sample.type !== 'observed' || sample.changed === null)
      throw new Error('Page settling returned no observation.');
    const changing =
      sample.changed ||
      layoutStatus.length > 0 ||
      advancement.advancedCallbacks > 0 ||
      advancement.pendingCallbacks > 0 ||
      advancement.completedEffects > 0 ||
      advancement.deliveredResizes > 0 ||
      advancement.deliveredIntersections > 0 ||
      advancement.runtimePending;
    if (changing) quietSince = performance.now();
    if (performance.now() - quietSince >= 250) {
      settling = 'settled';
      break;
    }
  }
  const outcome = await sourceCommand(tab, frame, {
    type: 'capture',
    captureId,
    settling,
  });
  if (outcome.type !== 'captured')
    throw new Error('The document returned no page image data.');
  // The last advancement's reasons describe the layout this capture shows.
  // The runtime runs in the page, so only Capture's own phrases are kept.
  return {
    page: outcome.page,
    layoutIncomplete: BACKGROUND_LAYOUT_REASONS.filter((reason) =>
      layoutStatus.includes(reason),
    ),
  };
}
// Each child document of the parent publishes a nonce to its owning element. Children
// are listed without injecting anything and asked one by one, so a child that does not
// answer within frameAnswerMs (or cannot be injected) publishes nothing and only its
// owner's region becomes unavailable, through the parent's missing ownership result.
async function publishIdentities(
  tab: number,
  parent: Frame,
  captureId: string,
): Promise<Map<string, Frame | null>> {
  requireDispatch(tab);
  const frames =
    (await chrome.webNavigation.getAllFrames({ tabId: tab })) ?? [];
  requireDispatch(tab);
  const children = frames.filter(
    (frame) =>
      frame.parentDocumentId === parent.documentId && !frame.errorOccurred,
  );
  const published = await Promise.all(
    children.map(async (child) => {
      try {
        const results = await answeredBy(
          chrome.scripting.executeScript({
            injectImmediately: true,
            target: { tabId: tab, documentIds: [child.documentId] },
            world: 'ISOLATED',
            func: publishChildIdentity,
            args: [captureId],
          }),
          Math.min(injectionUntil(tab), Date.now() + frameAnswerMs),
          () =>
            injectionUntil(tab) <= Date.now()
              ? new InjectionBudgetExhausted(
                  `Frame identification exceeded the ${String(captureBudgetMs / 1000)}-second operation budget.`,
                )
              : new FrameUnanswered('A child document did not answer.'),
        );
        return results[0] ?? null;
      } catch (cause) {
        if (cause instanceof InjectionBudgetExhausted) throw cause;
        // An unanswering, protected or departed child publishes no identity.
        return null;
      }
    }),
  );
  const identities = new Map<string, Frame | null>();
  for (const result of published) {
    if (result === null) continue;
    const publication = framePublicationSchema.safeParse(result.result);
    if (!publication.success) continue;
    const data = publication.data;
    if (data.nonce !== null) {
      if (identities.has(data.nonce)) {
        identities.set(data.nonce, null);
        continue;
      }
      identities.set(data.nonce, {
        frameId: result.frameId,
        documentId: result.documentId,
      });
    }
  }
  return identities;
}
async function captureFrame(
  tab: number,
  frame: Frame,
  budget: CaptureBudget,
  depth: number,
  monitor = false,
): Promise<FrameCapture> {
  await requireDocumentAccess(tab, frame.documentId);
  requireDispatch(tab);
  let holdMs = renderMaxMs;
  if (depth > 0) {
    const policy = slowChildPolicy(tab, frame.documentId);
    if (policy === 'skip') throw new Error(slowFrameSkippedMessage);
    if (policy === 'retry') holdMs = slowFrameRenderMaxMs;
  }
  if (!monitor) return composeFrame(tab, frame, budget, depth, false, holdMs);
  const lease = { dispatched: false };
  const leaseId = crypto.randomUUID();
  const measured = await (async () => {
    const begun = await sourceCommand(
      tab,
      frame,
      {
        type: 'begin-monitor-capture',
        leaseId,
        untilMs:
          Date.now() +
          Math.max(0, 15000 - (performance.now() - budget.startedAt)),
      },
      { monitorLease: lease },
    );
    if (begun.type !== 'monitor-capture-begun')
      throw new Error('The document did not preserve its action capture.');
    return composeFrame(tab, frame, budget, depth, true, holdMs);
  })().then(
    (value) => ({ ok: true, value }) as const,
    (cause: unknown) => ({ ok: false, cause }) as const,
  );
  if (!measured.ok && !lease.dispatched) throw measured.cause;
  const ended = await sourceCommand(tab, frame, {
    type: 'end-monitor-capture',
    leaseId,
  }).then(
    (value) => ({ ok: true, value }) as const,
    (cause: unknown) => ({ ok: false, cause }) as const,
  );
  if (!ended.ok) {
    const cause = measured.ok
      ? ended.cause
      : new AggregateError(
          [measured.cause, ended.cause],
          'Monitor capture and cleanup both failed.',
          { cause: measured.cause },
        );
    if (!measured.ok && measured.cause instanceof MonitorWaitError) {
      // Nested leases can expire together. Report the wait and cleanup once.
      const wait = measured.cause;
      throw new MonitorWaitError(
        wait.cause
          ? wait.message
          : wait.message + ' Monitor capture cleanup failed.',
        { cause },
      );
    }
    throw new CaptureIntegrityError('Monitor capture cleanup failed.', {
      cause,
    });
  }
  if (ended.value.type !== 'monitor-capture-ended')
    throw new CaptureIntegrityError(
      'The document did not restore its action capture.',
    );
  if (!measured.ok) throw measured.cause;
  return measured.value;
}
async function composeFrame(
  tab: number,
  frame: Frame,
  budget: CaptureBudget,
  depth: number,
  monitor: boolean,
  holdMs: number,
): Promise<FrameCapture> {
  budget.frames++;
  if (performance.now() - budget.startedAt > 15000)
    throw new CaptureIntegrityError('Page composition exceeded 15 seconds.');
  if (depth > 8 || budget.frames > 32)
    throw new Error('Frame capture exceeded its depth or document budget.');
  const captureId = crypto.randomUUID();
  const begun = await sourceCommand(tab, frame, {
    type: 'begin-observation',
    captureId,
    untilMs:
      Date.now() + captureBudgetMs - (performance.now() - budget.startedAt),
  });
  if (begun.type !== 'observed')
    throw new Error('The document did not begin measurement.');
  const measured = await (async () => {
    const measureStarted = performance.now();
    let page: MeasuredPage;
    let layoutIncomplete: readonly BackgroundLayoutReason[];
    let snapshot: DocumentSnapshot;
    try {
      ({ page, layoutIncomplete } = await measure(
        tab,
        frame,
        captureId,
        budget,
      ));
      snapshot = await snapshotDocument(tab, frame, captureId);
    } finally {
      budget.measureMs += performance.now() - measureStarted;
    }
    budget.pixels += page.width * page.height;
    if (budget.pixels > 33_554_432)
      throw new CaptureIntegrityError(
        'Page composition exceeds 32 megapixels.',
      );
    const paints = page.items.filter(
      (item): item is FramePaint => item.type === 'frame',
    );
    let positions = new Map<string, Frame | null>();
    if (paints.length > 0) {
      const bound = await sourceCommand(tab, frame, {
        type: 'bind-frames',
        captureId,
      });
      if (bound.type !== 'frames-bound')
        throw new Error(
          'The document did not begin frame identity observation.',
        );
      positions = await publishIdentities(tab, frame, captureId);
    }
    return { page, snapshot, positions, paints, layoutIncomplete };
  })().then(
    (value) => ({ ok: true, value }) as const,
    (cause: unknown) => ({ ok: false, cause }) as const,
  );
  // The Monitor lease disposes its observation on release. Finalizing a
  // cancelled measurement here would wait for unpublished frame identities.
  if (budget.monitorWait?.aborted) {
    if (!measured.ok) throw measured.cause;
    budget.monitorWait.throwIfAborted();
  }
  const ended = await sourceCommand(tab, frame, {
    type: 'end-observation',
    captureId,
  }).then(
    (value) => ({ ok: true, value }) as const,
    (cause: unknown) => ({ ok: false, cause }) as const,
  );
  if (!ended.ok) {
    // A departed top document retires its observation on pagehide. An
    // absent cleanup target is recoverable only after confirming displacement.
    if (
      depth === 0 &&
      !(ended.cause instanceof CaptureIntegrityError) &&
      (measured.ok || !(measured.cause instanceof CaptureIntegrityError)) &&
      !(await documentCurrent(tab, frame))
    ) {
      throw new FrameGone('The top document changed during measurement.', {
        cause: ended.cause,
      });
    }
    if (!measured.ok) {
      const cause = new AggregateError(
        [measured.cause, ended.cause],
        `Measurement failed: ${measured.cause instanceof Error ? measured.cause.message : String(measured.cause)} Observation cleanup failed: ${ended.cause instanceof Error ? ended.cause.message : String(ended.cause)}`,
        { cause: measured.cause },
      );
      throw new CaptureIntegrityError(cause.message, { cause });
    }
    throw new CaptureIntegrityError('Observation cleanup failed.', {
      cause: ended.cause,
    });
  }
  if (!measured.ok) throw measured.cause;
  if (ended.value.type !== 'observation-ended')
    throw new CaptureIntegrityError('The document did not finish measurement.');
  const { page, snapshot, positions, paints } = measured.value;
  // Reasons from this document and from child documents still in the image.
  const childReasons = new Map<number, readonly BackgroundLayoutReason[]>();
  // The snapshot lays out at its own inner size; measurement and input use
  // the measured one.
  if (
    snapshot.root.innerWidth !== page.width ||
    snapshot.root.innerHeight !== page.height
  )
    throw new Error('The window resized during capture.');
  let settling = page.settling;
  const ownership = ended.value.frameOwners;
  const children: ChildView[] = page.items
    .filter((item): item is UnavailablePaint => item.type === 'unavailable')
    .map((owner) => ({ status: 'unavailable', owner, reason: owner.reason }));
  const images = new Map<number, string>();
  for (const owner of paints) {
    const identity = ownership.find(
      (candidate) => candidate.elementId === owner.elementId,
    );
    if (identity === undefined)
      throw new CaptureIntegrityError(
        'A painted frame has no ownership result.',
      );
    if (identity.status === 'unavailable') {
      children.push({ status: 'unavailable', owner, reason: identity.reason });
      continue;
    }
    const child = positions.get(identity.nonce);
    if (child === undefined || child === null) {
      children.push({
        status: 'unavailable',
        owner,
        reason: 'The observed frame returned no unique owning document.',
      });
      continue;
    }
    try {
      const captured = await captureFrame(
        tab,
        child,
        budget,
        depth + 1,
        monitor,
      );
      if (
        Math.abs(captured.page.width - owner.width) > 1 ||
        Math.abs(captured.page.height - owner.height) > 1
      )
        throw new Error(
          'The child viewport differs from its observed frame content box.',
        );
      children.push({ status: 'captured', owner, source: captured.source });
      images.set(owner.elementId, captured.png);
      childReasons.set(owner.elementId, captured.layoutIncomplete);
      if (captured.page.settling === 'changing') settling = 'changing';
    } catch (cause) {
      if (cause instanceof CaptureIntegrityError) throw cause;
      children.push({
        status: 'unavailable',
        owner,
        reason: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }
  if (!(await documentCurrent(tab, frame)))
    throw new Error('The document navigated during page composition.');
  for (const [index, child] of children.entries()) {
    if (child.status === 'unavailable') continue;
    try {
      if (!(await documentsCurrent(tab, child.source)))
        throw new Error('A document inside this frame changed during capture.');
      const live = await sourceCommand(tab, frame, {
        type: 'frame',
        captureId,
        elementId: child.owner.elementId,
      });
      if (live.type !== 'frame' || !sameGeometry(child.owner, live))
        throw new Error('The frame moved during page composition.');
    } catch (cause) {
      children[index] = {
        status: 'unavailable',
        owner: child.owner,
        reason: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }
  // Capture-owned paint over the snapshot image, in measured source order:
  // unavailable frames, unavailable regions, the caret and file input labels.
  // Everything else in the image is the browser's own rendering.
  const overlays: SnapshotOverlay[] = [];
  const frames: { elementId: number; png: string }[] = [];
  for (const item of page.items) {
    if (item.type === 'frame') {
      const child = children.find(
        (candidate) =>
          'elementId' in candidate.owner &&
          candidate.owner.elementId === item.elementId,
      );
      if (child?.status === 'unavailable') {
        overlays.push({
          type: 'unavailable',
          elementId: item.elementId,
          rect: item.rect,
          clip: item.clip,
          reason: child.reason,
        });
        continue;
      }
      const png = images.get(item.elementId);
      if (png === undefined)
        throw new Error('A visible frame was not composed.');
      frames.push({ elementId: item.elementId, png });
    } else overlays.push(item);
  }
  // Visible images and canvases the snapshot could not include are labeled
  // in their own place in the image; the element under them is still the
  // captured one, so input there keeps the ordinary guards. A face or sheet
  // that did not load changes how the image looks and can reflow its layout,
  // while input still hits the live layout (a current limit; see
  // ARCHITECTURE.md). All of these are reported to the extension console.
  const approximations = snapshot.missing.filter(
    (missing) => missing.visible !== false,
  );
  if (approximations.length > 0)
    console.warn('Capture drew the page without some of its resources.', [
      ...new Set(approximations.map(({ reason }) => reason)),
    ]);
  if (performance.now() - budget.startedAt > 15000)
    throw new CaptureIntegrityError('Page composition exceeded 15 seconds.');
  const renderStarted = performance.now();
  let png: string;
  try {
    const request: Omit<RenderRequest, 'target'> = {
      deadline: Date.now() + 15000 - (performance.now() - budget.startedAt),
      width: page.width,
      height: page.height,
      snapshot,
      frames,
      overlays,
    };
    if (depth === 0 && !monitor) snapshotObserver?.(request);
    const draw = () =>
      render(
        request,
        budget.signal,
        holdMs,
        depth > 0 ? { tab, documentId: frame.documentId } : undefined,
        budget.monitorWait,
      );
    const rendered = monitor
      ? await renderMonitor(request.deadline, budget.monitorWait, draw)
      : await draw();
    // A completed top draw still needs its status and document checks.
    if (monitor && depth === 0) delete budget.monitorWait;
    // A top image that painted no pixel where the measured document pictures
    // text, images or controls drew nothing: an explicit failure, not a blank
    // view.
    if (
      !rendered.drew &&
      depth === 0 &&
      page.elements.some((element) => element.kind !== 'frame')
    )
      throw new Error(
        'The page image drew nothing although the document pictures content.',
      );
    png = rendered.png;
  } finally {
    budget.renderMs += performance.now() - renderStarted;
  }
  if (performance.now() - budget.startedAt > 15000)
    throw new CaptureIntegrityError('Page composition exceeded 15 seconds.');
  const status = await sourceCommand(tab, frame, {
    type: 'capture-status',
    captureId,
  });
  if (performance.now() - budget.startedAt > 15000)
    throw new CaptureIntegrityError('Page composition exceeded 15 seconds.');
  if (status.type !== 'capture-status')
    throw new Error('The document returned no capture status after rendering.');
  if (status.settling === 'changing') settling = 'changing';
  const reasons = new Set(measured.value.layoutIncomplete);
  for (const child of children)
    if (child.status === 'captured')
      for (const reason of childReasons.get(child.owner.elementId) ?? [])
        reasons.add(reason);
  return {
    page: { ...page, settling },
    layoutIncomplete: BACKGROUND_LAYOUT_REASONS.filter((reason) =>
      reasons.has(reason),
    ),
    png,
    source: {
      frame,
      captureId,
      width: page.width,
      height: page.height,
      children,
    },
  };
}
async function documentsCurrent(
  tab: number,
  source: SourceView,
): Promise<boolean> {
  if (!(await documentCurrent(tab, source.frame))) return false;
  for (const child of source.children)
    if (
      child.status !== 'unavailable' &&
      !(await documentsCurrent(tab, child.source))
    )
      return false;
  return true;
}
function sameRect(a: PageRect, b: PageRect): boolean {
  return (
    a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
  );
}
function sameGeometry(
  a: FramePaint,
  b: Extract<PageResult, { type: 'frame' }>,
): boolean {
  return (
    sameRect(a.rect, b.rect) &&
    sameRect(a.clip, b.clip) &&
    a.width === b.width &&
    a.height === b.height
  );
}
function sourceDocument(
  source: SourceView,
  documentId: string,
): SourceView | undefined {
  if (source.frame.documentId === documentId) return source;
  for (const child of source.children) {
    if (child.status === 'unavailable') continue;
    const found = sourceDocument(child.source, documentId);
    if (found !== undefined) return found;
  }
  return undefined;
}
// Preserve reproducible public search and numeric record destinations only.
function observationUrl(
  raw: string,
  title = '',
  text = '',
  selfLinked = false,
): string {
  const url = new URL(raw);
  const result = new URL(url.origin + url.pathname);
  if (url.searchParams.size !== 1 || url.username || url.password)
    return result.href;
  url.hash = '';
  const normalized = new URL(url);
  normalized.search = url.searchParams.toString();
  const linked = [url.href, normalized.href].some(
    (href) =>
      text.includes('](' + href + ')') || text.includes('](' + href + '#'),
  );
  // A short parameter can still be private. Require an actual self-link
  // or a search phrase already returned in the page title.
  for (const [key, value] of url.searchParams) {
    if (!selfLinked && !linked && !(key !== 'id' && title.includes(value)))
      return result.href;
    if (
      (key === 'id' && /^\d{1,18}$/u.test(value)) ||
      ((key === 'q' || key === 'query') &&
        /^[\p{L}\p{N} ,:_-]{1,160}$/u.test(value) &&
        !/(?:token|secret|password|signature|bearer|apikey)/iu.test(value) &&
        !/[a-z\d_-]{32}/iu.test(value))
    )
      result.searchParams.append(key, value);
  }
  return result.href;
}

async function capture(
  tab: number,
  budget: CaptureBudget = createCaptureBudget(tab),
  writeActivation = views.get(tab)?.writeActivation,
  sampled?: Frame,
): Promise<PageView & { readonly timings: PageTimings }> {
  const captureStarted = performance.now();
  // A sequence reuses one budget; this view reports only its own capture.
  const scriptErrorsBefore = budget.scriptErrors;
  views.delete(tab);
  const frame = sampled ?? (await readFrame(tab, 0));
  requireCaptureBudget(budget);
  if (frame.pdf) {
    const { page } = await readPdfDocument(tab, frame, 'image', null);
    if (page.mode !== 'image') throw new Error('Missing PDF image.');
    return {
      ...page,
      timings: {
        captureMs: performance.now() - captureStarted,
        measureMs: 0,
        renderMs: performance.now() - captureStarted,
        documents: 1,
      },
    };
  }
  const result = await captureFrame(tab, frame, budget, 0);
  const final = await readFrame(tab, 0);
  requireCaptureBudget(budget);
  requireConnection(budget.signal);
  if (final.documentId !== result.source.frame.documentId)
    throw new Error('The top document changed during page composition.');
  const id = crypto.randomUUID();
  const now = Date.now();
  for (const [key, value] of views)
    if (now - value.createdAt > 120000) views.delete(key);
  if (views.size >= 16) {
    const oldest = views.keys().next();
    if (!oldest.done) views.delete(oldest.value);
  }
  views.set(tab, {
    id,
    tab,
    createdAt: now,
    source: result.source,
    ...(writeActivation === undefined ||
    now >= writeActivation.binding.untilMs ||
    sourceDocument(result.source, writeActivation.documentId) === undefined
      ? {}
      : { writeActivation }),
  });
  const page = pageViewSchema.parse({
    view: id,
    response_status: result.page.response_status,
    title: result.page.title,
    settling: result.page.settling,
    url: observationUrl(
      result.page.url,
      result.page.title,
      '',
      result.page.selfLinked,
    ),
    png: result.png,
    ...(budget.scriptErrors === scriptErrorsBefore
      ? {}
      : { script_errors: budget.scriptErrors - scriptErrorsBefore }),
    ...(result.layoutIncomplete.length === 0
      ? {}
      : { background_layout_incomplete: result.layoutIncomplete }),
  });
  return {
    ...page,
    timings: {
      captureMs: performance.now() - captureStarted,
      measureMs: budget.measureMs,
      renderMs: budget.renderMs,
      documents: budget.frames,
    },
  };
}
function currentView(id: string): CurrentView {
  if (id === readOnlyPdfView)
    throw failure(
      'A read-only PDF rendering cannot receive input.',
      'stale-view',
      'not-attempted',
    );
  const view = Array.from(views.values()).find(
    (candidate) => candidate.id === id,
  );
  if (view === undefined || Date.now() - view.createdAt > 120000)
    throw failure(
      'This view is stale. See the page again.',
      'stale-view',
      'not-attempted',
    );
  return view;
}
export function resolveMonitorTab(target: {
  readonly tab?: number;
  readonly view?: string;
}): number {
  if (target.tab !== undefined) return target.tab;
  if (target.view !== undefined) return currentView(target.view).tab;
  throw new Error('A tab or view target is required.');
}
function monitorDocumentReady(source: chrome.tabs.Tab): boolean {
  if (source.incognito || source.discarded || source.frozen)
    throw new Error(
      'Monitor capture requires an unfrozen, loaded, non-incognito tab.',
    );
  if (
    source.status !== 'complete' ||
    (source.pendingUrl !== undefined && source.pendingUrl !== '')
  )
    return false;
  if (source.url === undefined || source.url === '') return false;
  return ['http:', 'https:'].includes(new URL(source.url).protocol);
}
async function waitForTabCondition(
  tab: number,
  budget: Pick<CaptureBudget, 'startedAt'>,
  signal: AbortSignal | undefined,
  options: {
    readonly ready: (source: chrome.tabs.Tab) => boolean;
    readonly closedMessage: string;
    readonly timeoutMessage: string;
  },
): Promise<void> {
  requireConnection(signal);
  requireCaptureBudget(budget);
  const ready = Promise.withResolvers<undefined>();
  let finished = false;
  let checking = false;
  let checkAgain = false;
  function pending(): boolean {
    return !finished;
  }
  function fail(cause: unknown): void {
    if (!pending()) return;
    finished = true;
    ready.reject(cause);
  }
  async function inspect(): Promise<void> {
    if (!pending()) return;
    if (checking) {
      checkAgain = true;
      return;
    }
    checking = true;
    try {
      const source = await chrome.tabs.get(tab);
      if (!pending()) return;
      requireCaptureBudget(budget);
      if (checkAgain) return;
      if (options.ready(source)) {
        finished = true;
        ready.resolve(undefined);
      }
    } catch (cause) {
      fail(cause);
    } finally {
      checking = false;
      if (checkAgain && !finished) {
        checkAgain = false;
        void inspect();
      }
    }
  }
  function onUpdated(id: number): void {
    if (id === tab) void inspect();
  }
  function onRemoved(id: number): void {
    if (id === tab) fail(new Error(options.closedMessage));
  }
  function onAbort(): void {
    fail(signal?.reason);
  }
  const timer = setTimeout(
    () => {
      fail(new CaptureIntegrityError(options.timeoutMessage));
    },
    Math.max(0, captureBudgetMs - (performance.now() - budget.startedAt)),
  );
  try {
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    signal?.addEventListener('abort', onAbort, { once: true });
    void inspect();
    await ready.promise;
  } finally {
    finished = true;
    clearTimeout(timer);
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
    signal?.removeEventListener('abort', onAbort);
  }
}
// Runs before the capture holds the tab, so it reads only its start time and
// never replaces the envelope of an operation holding the tab.
async function waitForMonitorDocument(
  tab: number,
  budget: Pick<CaptureBudget, 'startedAt'>,
  signal: AbortSignal | undefined,
): Promise<void> {
  await waitForTabCondition(tab, budget, signal, {
    ready: monitorDocumentReady,
    closedMessage: 'The tab closed before monitor capture became ready.',
    timeoutMessage:
      'The monitor page did not become ready within its 15-second capture budget.',
  });
}
async function waitForPendingCommit(
  tab: number,
  budget: Pick<CaptureBudget, 'startedAt'>,
  signal: AbortSignal | undefined,
): Promise<void> {
  await waitForTabCondition(tab, budget, signal, {
    ready: (source) =>
      source.pendingUrl === undefined || source.pendingUrl === '',
    closedMessage: 'The tab closed before text observation.',
    timeoutMessage: 'Pending navigation exceeded 15 seconds.',
  });
}
// Overlap measurement on ready tabs. Only one background draw may reserve
// the offscreen document, so agent renders bypass the monitor backlog.
const monitorExpired = (): Error =>
  new MonitorWaitError(
    'Monitor queue wait exceeded the 15-second capture budget.',
  );
const prepareMonitor = monitorQueue(4, monitorExpired);
const renderMonitor = monitorQueue(1, monitorExpired);
// The envelope starts when this capture starts, not when its request ended:
// waiting behind earlier captures of the tab does not spend it. The capture
// starts once the tab has reported its page loaded. It is not rechecked after
// that: tab status is a tab-wide loading signal rather than document identity,
// and it rejected captures of article pages that had already loaded. The image
// must show one top document, which the document identity check establishes.
export async function captureMonitorObservation(
  tab: number,
  signal?: AbortSignal,
): Promise<{
  readonly png: string;
  readonly response_status?: number | undefined;
  readonly title: string;
  readonly url: string;
}> {
  const startedAt = performance.now();
  await waitForMonitorDocument(tab, { startedAt }, signal);
  return prepareMonitor(
    Date.now() + captureBudgetMs - (performance.now() - startedAt),
    signal,
    () => monitorCapture(tab, startedAt, signal),
  );
}
function monitorCapture(
  tab: number,
  startedAt: number,
  signal: AbortSignal | undefined,
): Promise<{
  readonly png: string;
  readonly response_status?: number | undefined;
  readonly title: string;
  readonly url: string;
}> {
  // Yield pending work before the top draw. Active draws and lease
  // cleanup keep the original connection signal and exclusive tab ownership.
  const queued = new AbortController();
  return exclusively(
    tab,
    signal,
    async () => {
      const budget = createCaptureBudget(tab, startedAt);
      budget.monitorWait = signal
        ? AbortSignal.any([signal, queued.signal])
        : queued.signal;
      requireCaptureBudget(budget);
      const top = await readFrame(tab, 0);
      requireCaptureBudget(budget);
      const result = await captureFrame(tab, top, budget, 0, true);
      const current = await readFrame(tab, 0);
      requireCaptureBudget(budget);
      if (current.documentId !== result.source.frame.documentId)
        throw new Error('The top document changed during monitor capture.');
      const url = new URL(result.page.url);
      return {
        png: result.png,
        response_status: result.page.response_status,
        title: result.page.title,
        url: url.origin + url.pathname,
      };
    },
    {
      startedAt,
      yieldToAgent: () => {
        queued.abort(
          new MonitorWaitError(
            'Monitor draw yielded to a waiting agent on this tab.',
          ),
        );
      },
    },
  );
}
// Diagnostics for the action-accuracy eval build; the product never installs
// an observer. With one installed, each top-document render request (whose
// snapshot carries captured element IDs) is passed to it before rendering.
let snapshotObserver:
  ((request: Omit<RenderRequest, 'target'>) => void) | null = null;
export function observeTopSnapshots(
  observer: ((request: Omit<RenderRequest, 'target'>) => void) | null,
): void {
  snapshotObserver = observer;
}
export type ResolvedViewPoint =
  | {
      readonly status: 'target';
      // The captured element the click path would act on, in the top
      // document; for a point inside a composed frame, that frame's owner.
      readonly elementId: number;
      readonly inFrame: boolean;
    }
  | {
      readonly status: 'refused';
      readonly reason: string;
      readonly code: string | null;
    };
/**
 * The target the point actions resolve and validate at a pictured point
 * (`validatedPoint`, as `act` does), but without consuming the view, waiting
 * or sending input.
 */
export async function resolveViewPoint(input: {
  readonly view: string;
  readonly x: number;
  readonly y: number;
}): Promise<ResolvedViewPoint> {
  const view = currentView(input.view);
  return exclusively(view.tab, undefined, async () => {
    try {
      const point = await validatedPoint(view, input.x, input.y, 0);
      const owner = point.parents[0]?.owner.elementId;
      return {
        status: 'target',
        elementId: owner ?? point.elementId,
        inFrame: owner !== undefined,
      };
    } catch (cause) {
      return {
        status: 'refused',
        reason: cause instanceof Error ? cause.message : String(cause),
        code:
          cause instanceof BrowserOperationError ? cause.failure.code : null,
      };
    }
  });
}
async function route(
  view: CurrentView,
  x: number,
  y: number,
  videoTarget = false,
): Promise<RoutedPoint> {
  const parents: {
    source: SourceView;
    owner: FramePaint;
    x: number;
    y: number;
  }[] = [];
  let source = view.source;
  for (let depth = 0; depth <= 8; depth++) {
    if (
      (await readFrame(view.tab, source.frame.frameId)).documentId !==
      source.frame.documentId
    )
      throw new Error('A pictured document changed. See the page again.');
    if (x < 0 || y < 0 || x >= source.width || y >= source.height)
      throw new Error('The point is outside the pictured viewport.');
    const unavailable = source.children.find((child) => {
      const clip = child.owner.clip;
      return (
        child.status === 'unavailable' &&
        x >= clip.x &&
        y >= clip.y &&
        x < clip.x + clip.width &&
        y < clip.y + clip.height &&
        x >= child.owner.rect.x &&
        y >= child.owner.rect.y &&
        x < child.owner.rect.x + child.owner.rect.width &&
        y < child.owner.rect.y + child.owner.rect.height
      );
    });
    if (unavailable?.status === 'unavailable')
      throw failure(
        `This point is in an unavailable region: ${unavailable.reason}`,
        'unavailable-region',
        'not-attempted',
      );
    const target = await sourceCommand(view.tab, source.frame, {
      type: 'target',
      captureId: source.captureId,
      x,
      y,
      ...(videoTarget ? { videoTarget: true as const } : {}),
    });
    if (target.type !== 'target')
      throw new Error('The page did not resolve the pictured point.');
    if (!target.frame)
      return { source, elementId: target.elementId, x, y, parents };
    const child = source.children.find(
      (candidate) =>
        'elementId' in candidate.owner &&
        candidate.owner.elementId === target.elementId,
    );
    if (child === undefined)
      throw new Error('This frame has no composed view. See the page again.');
    if (child.status === 'unavailable')
      throw failure(
        `This frame is unavailable: ${child.reason}`,
        'unavailable-region',
        'not-attempted',
      );
    const current = await sourceCommand(view.tab, source.frame, {
      type: 'frame',
      captureId: source.captureId,
      elementId: target.elementId,
    });
    if (current.type !== 'frame' || !sameGeometry(child.owner, current))
      throw new Error('A pictured frame moved. See the page again.');
    const clip = child.owner.clip;
    if (
      x < clip.x ||
      y < clip.y ||
      x >= clip.x + clip.width ||
      y >= clip.y + clip.height
    )
      throw new Error('The point is outside the visible frame.');
    parents.push({ source, owner: child.owner, x, y });
    x =
      ((x - child.owner.rect.x) * child.source.width) / child.owner.rect.width;
    y =
      ((y - child.owner.rect.y) * child.source.height) /
      child.owner.rect.height;
    source = child.source;
  }
  throw new Error('Frame routing exceeded its depth budget.');
}
/**
 * A pictured point routed to its source target, then validated with its
 * ancestor frame owners against the live page: the point actions' guard, and
 * the eval's. `settleMs` is an elapsed interval between routing and validation
 * the target must stay valid across.
 */
async function validatedPoint(
  view: CurrentView,
  x: number,
  y: number,
  settleMs: number,
): Promise<RoutedPoint> {
  const point = await route(view, x, y);
  if (settleMs > 0)
    await new Promise<void>((resolve) => setTimeout(resolve, settleMs));
  await validateParents(view, point);
  const valid = await sourceCommand(view.tab, point.source.frame, {
    type: 'validate',
    captureId: point.source.captureId,
    elementId: point.elementId,
    x: point.x,
    y: point.y,
  });
  if (valid.type !== 'validated')
    throw new Error('The pictured target did not validate before input.');
  return point;
}
async function validatedVideoPoint(
  view: CurrentView,
  x: number,
  y: number,
  options: {
    readonly settleMs: number;
    readonly rejectOpaqueCover: boolean;
  },
): Promise<RoutedPoint> {
  const point = await route(view, x, y, true);
  if (options.settleMs > 0)
    await new Promise<void>((resolve) => setTimeout(resolve, options.settleMs));
  await validateParents(view, point, false, options.rejectOpaqueCover);
  return point;
}
async function validateParents(
  view: CurrentView,
  point: RoutedPoint,
  requireFocus = false,
  rejectOpaqueCover = false,
): Promise<void> {
  for (const parent of point.parents) {
    const valid = await sourceCommand(
      view.tab,
      parent.source.frame,
      requireFocus
        ? {
            type: 'validate-focused-frame',
            captureId: parent.source.captureId,
            elementId: parent.owner.elementId,
            x: parent.x,
            y: parent.y,
          }
        : {
            type: 'validate',
            captureId: parent.source.captureId,
            elementId: parent.owner.elementId,
            x: parent.x,
            y: parent.y,
            ...(rejectOpaqueCover ? { rejectOpaqueCover: true } : {}),
          },
    );
    if (valid.type !== 'validated')
      throw new Error('A frame owner did not validate.');
    const geometry = await sourceCommand(view.tab, parent.source.frame, {
      type: 'frame',
      captureId: parent.source.captureId,
      elementId: parent.owner.elementId,
    });
    if (geometry.type !== 'frame' || !sameGeometry(parent.owner, geometry))
      throw new Error('A frame owner changed before input.');
  }
}
async function popupRelay(
  tab: number,
  frame: Frame,
  command: PopupRelayCommand,
): Promise<string[]> {
  const results = await inject(
    tab,
    () =>
      chrome.scripting.executeScript({
        injectImmediately: true,
        target: { tabId: tab, documentIds: [frame.documentId] },
        world: 'MAIN',
        func: runPopupRelay,
        args: [command, contentRuntimeBuild, contentRuntimeNamespace],
      }),
    cleanupCommands.has(command.type),
  );
  const result = results[0];
  if (results.length !== 1 || result?.documentId !== frame.documentId)
    throw new Error('Popup relay lost its document.');
  return readMainWorldResult(
    popupRelayResultSchema,
    result.result,
    'The popup relay failed.',
  ).urls;
}
async function clickSource(
  tab: number,
  point: RoutedPoint,
  budget: CaptureBudget,
  retainCapture = false,
): Promise<ClickSourceResult> {
  const schedulerStarted = performance.now();
  await schedule(tab, point.source.frame, { type: 'install' });
  const clickSchedulerMs = performance.now() - schedulerStarted;
  const id = crypto.randomUUID();
  const events = {
    enter: `ventrilo-click-${id}-enter`,
    leave: `ventrilo-click-${id}-leave`,
  };
  const popupStarted = performance.now();
  requireCaptureBudget(budget);
  await popupRelay(tab, point.source.frame, {
    type: 'start',
    id,
    events,
    untilMs:
      Date.now() + captureBudgetMs - (performance.now() - budget.startedAt),
  });
  const clickPopupStartMs = performance.now() - popupStarted;
  const sourceStarted = performance.now();
  const dispatched = await sourceCommand(tab, point.source.frame, {
    type: 'click',
    captureId: point.source.captureId,
    elementId: point.elementId,
    x: point.x,
    y: point.y,
    popupEvents: events,
    retainCapture,
    ...(point.control === undefined ? {} : { control: point.control }),
  }).then(
    (value) => ({ ok: true, value }) as const,
    (cause: unknown) => ({ ok: false, cause }) as const,
  );
  const clickSourceMs = performance.now() - sourceStarted;
  const finishStarted = performance.now();
  const ended = await popupRelay(tab, point.source.frame, {
    type: 'finish',
    id,
  }).then(
    (value) => ({ ok: true, value }) as const,
    (cause: unknown) => ({ ok: false, cause }) as const,
  );
  const clickPopupFinishMs = performance.now() - finishStarted;
  if (!dispatched.ok && !ended.ok)
    throw new PopupCleanupError(
      [dispatched.cause, ended.cause],
      'Click and popup cleanup failed.',
      { cause: dispatched.cause },
    );
  if (!dispatched.ok) throw dispatched.cause;
  if (dispatched.value.type !== 'clicked')
    throw new Error('The click returned no execution result.');
  if (!ended.ok)
    throw failure(
      `The click was dispatched, but popup cleanup failed: ${ended.cause instanceof Error ? ended.cause.message : String(ended.cause)}`,
      'popup-cleanup-failed',
      'succeeded',
      ended.cause,
    );
  return {
    urls: ended.value,
    transition: dispatched.value.transition,
    timings: {
      clickSchedulerMs,
      clickPopupStartMs,
      clickSourceMs,
      clickPopupFinishMs,
      clickPageMs: dispatched.value.timings.totalMs,
      clickPageValidationMs: dispatched.value.timings.validationMs,
      clickPageEventsMs: dispatched.value.timings.eventsMs,
    },
  };
}

async function uploadActivation(
  tab: number,
  frame: Frame,
  command: UploadActivationCommand,
): Promise<void> {
  const results = await inject(
    tab,
    () =>
      chrome.scripting.executeScript({
        injectImmediately: true,
        target: { tabId: tab, documentIds: [frame.documentId] },
        world: 'MAIN',
        func: runUploadActivation,
        args: [command, contentRuntimeBuild, contentRuntimeNamespace],
      }),
    cleanupCommands.has(command.type),
  );
  const result = results[0];
  if (results.length !== 1 || result?.documentId !== frame.documentId)
    throw new Error('Upload activation lost its document.');
  readMainWorldResult(
    uploadActivationResultSchema,
    result.result,
    'File upload activation failed.',
  );
}

async function uploadSource(
  view: CurrentView,
  point: RoutedPoint,
  input: PreparedUploadFileInput,
  budget: CaptureBudget,
): Promise<NonNullable<PageView['attached_file']>> {
  const id = crypto.randomUUID();
  const events = {
    activate: `ventrilo-upload-${id}-activate`,
    ready: `ventrilo-upload-${id}-ready`,
    input: `ventrilo-upload-${id}-input`,
  };
  let status: NonNullable<BrowserFailure['action']>['status'] = 'not-attempted';
  let preparing = false;
  let activated = false;
  let finished = false;
  let attached: PageView['attached_file'];
  const errors: unknown[] = [];
  try {
    await uploadActivation(view.tab, point.source.frame, {
      type: 'start',
      id,
      events,
    });
    requireCaptureBudget(budget);
    preparing = true;
    status = 'unknown';
    const prepared = await sourceCommand(view.tab, point.source.frame, {
      type: 'prepare-upload',
      id,
      events,
      captureId: point.source.captureId,
      elementId: point.elementId,
      x: point.x,
      y: point.y,
    });
    if (prepared.type !== 'upload-prepared')
      throw new Error('The pictured control returned no prepared file input.');
    activated = prepared.activated;
    status = activated ? 'unknown' : 'not-attempted';
    finished = true;
    await uploadActivation(view.tab, point.source.frame, {
      type: 'finish',
      id,
    });
    requireCaptureBudget(budget);
    await validateParents(view, point);
    requireCaptureBudget(budget);
    status = 'unknown';
    const result = await sourceCommand(view.tab, point.source.frame, {
      type: 'upload-file',
      id,
      file: input.file,
      sha256: input.sha256,
      size_bytes: input.size_bytes,
    });
    if (result.type !== 'file-attached')
      throw new Error('The file input returned no attachment receipt.');
    attached = result.file;
    status = 'succeeded';
  } catch (cause) {
    errors.push(cause);
  }
  // Cleanup is attempted once even when an injection loses its response.
  if (!finished) {
    try {
      await uploadActivation(view.tab, point.source.frame, {
        type: 'finish',
        id,
      });
    } catch (cause) {
      errors.push(cause);
    }
  }
  if (preparing) {
    try {
      const released = await sourceCommand(view.tab, point.source.frame, {
        type: 'release-upload',
        id,
      });
      if (released.type !== 'upload-released')
        throw new Error('The prepared file input did not confirm cleanup.');
    } catch (cause) {
      errors.push(cause);
    }
  }
  if (errors.length > 0) {
    const first = errors[0];
    const cause =
      errors.length === 1
        ? first
        : new AggregateError(
            errors,
            errors
              .map((error) =>
                error instanceof Error ? error.message : String(error),
              )
              .join('; '),
            { cause: first },
          );
    let inputStatus =
      first instanceof BrowserOperationError
        ? (first.failure.action?.status ?? status)
        : status;
    if (activated) inputStatus = 'unknown';
    if (status === 'succeeded') inputStatus = status;
    throw failure(
      cause instanceof Error ? cause.message : String(cause),
      first instanceof BrowserOperationError
        ? first.failure.code
        : 'upload-file-failed',
      inputStatus,
      cause,
    );
  }
  if (attached === undefined)
    throw failure(
      'Upload returned no attachment receipt.',
      'upload-file-failed',
      status,
    );
  return attached;
}

// Chrome replaces an unpaired surrogate in an injected argument with U+FFFD,
// which would deliver text other than the text requested. Each write entry
// refuses such text before it takes the view, so the caller can correct the
// text and write to the same view.
function requireDeliverableText(text: string): void {
  if (!text.isWellFormed())
    throw failure(
      'The text contains an unpaired surrogate code unit, which Chrome cannot deliver unchanged. Nothing was written.',
      'page-operation-failed',
      'not-attempted',
    );
}

async function writeSource(
  view: CurrentView,
  point: RoutedPoint,
  text: string,
  state: NativeWriteState,
  retainCapture: boolean,
  budget: CaptureBudget,
): Promise<void> {
  const command = {
    captureId: point.source.captureId,
    elementId: point.elementId,
    x: point.x,
    y: point.y,
  };
  const activation =
    !retainCapture &&
    view.writeActivation !== undefined &&
    Date.now() < view.writeActivation.binding.untilMs &&
    view.writeActivation.documentId === point.source.frame.documentId
      ? { activation: view.writeActivation.binding }
      : {};
  requireCaptureBudget(budget);
  await validateParents(view, point);
  const validated = await sourceCommand(view.tab, point.source.frame, {
    type: 'validate-write',
    ...command,
    ...activation,
  });
  if (validated.type !== 'validated')
    throw new Error('The field did not validate before write preparation.');
  requireCaptureBudget(budget);

  try {
    // The frames can move while the field validates. Check them again before
    // focus and selection reach the editor.
    await validateParents(view, point);
    requireCaptureBudget(budget);
    state.phase = 'preparing';
    const prepared = await sourceCommand(view.tab, point.source.frame, {
      type: 'prepare-write',
      ...command,
      ...activation,
    });
    if (prepared.type !== 'write-prepared')
      throw new Error('The field did not prepare for writing.');
    state.phase = 'prepared';
    // Keep the final ancestor and document checks adjacent to the write
    // request.
    await validateParents(view, point, true);
    requireCaptureBudget(budget);
    // The text reaches only the bound document, as an argument of its
    // injected source.
    const written = await sourceCommand(view.tab, point.source.frame, {
      type: 'write',
      ...command,
      text,
      retainCapture,
    });
    if (written.type !== 'written')
      throw new Error('The field returned no write result.');
    state.phase = 'written';
  } catch (cause) {
    const cancelledPreparation =
      budget.signal?.aborted &&
      (state.phase === 'prepared' || state.phase === 'preparing');
    if (retainCapture || !cancelledPreparation) throw cause;
    try {
      await releaseWriteCapture(view.tab, point.source);
    } catch (cleanup) {
      throw new AggregateError(
        [cause, cleanup],
        `${String(cause)} The prepared capture could not be released.`,
        { cause: cleanup },
      );
    }
    throw cause;
  }
  requireCaptureBudget(budget);
}

function writeInputStatus(
  state: NativeWriteState,
  cause: unknown,
): NonNullable<BrowserFailure['action']>['status'] {
  if (state.phase === 'written') return 'succeeded';
  if (state.phase === 'prepared') return 'unknown';
  if (cause instanceof BrowserOperationError && cause.failure.action !== null)
    return cause.failure.action.status;
  return state.phase === 'initial' ? 'not-attempted' : 'unknown';
}

async function validateBoundPoint(
  view: CurrentView,
  point: RoutedPoint,
  budget: CaptureBudget,
): Promise<void> {
  requireCaptureBudget(budget);
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
  await validateParents(view, point);
  const valid = await sourceCommand(view.tab, point.source.frame, {
    type: 'validate',
    captureId: point.source.captureId,
    elementId: point.elementId,
    x: point.x,
    y: point.y,
    ...(point.control === undefined ? {} : { control: point.control }),
  });
  if (valid.type !== 'validated')
    throw new Error('An original batch target changed before input.');
  requireCaptureBudget(budget);
}

async function writeBoundField(
  view: CurrentView,
  binding: BoundWriteField,
  budget: CaptureBudget,
): Promise<void> {
  await validateBoundPoint(view, binding.point, budget);
  const state: NativeWriteState = { phase: 'initial' };
  try {
    await writeSource(view, binding.point, binding.text, state, true, budget);
    binding.receipt.input = 'sent';
  } catch (cause) {
    const status = writeInputStatus(state, cause);
    binding.receipt.input = 'unknown';
    if (status === 'succeeded') binding.receipt.input = 'sent';
    if (status === 'not-attempted') binding.receipt.input = 'not_sent';
    throw cause;
  }
}

// Opens the background tabs one click relayed. The page controls that list, so
// an excess count is refused whole before any tab opens, and every creation
// first rechecks the operation deadline and its connection.
async function openRelayedPopups(click: {
  readonly tab: number;
  readonly urls: readonly string[];
  readonly budget: CaptureBudget;
  /** Tabs this operation has opened; each new tab is appended as it opens. */
  readonly openedTabs: number[];
  readonly openTab: OpenTab | undefined;
}): Promise<void> {
  const refusal = popupLimitRefusal(click.urls.length, click.openedTabs.length);
  if (refusal !== null)
    throw failure(refusal, 'popup-limit-exceeded', 'succeeded');
  for (const url of click.urls) {
    requireCaptureBudget(click.budget);
    click.openedTabs.push(await openCommandLink(click.tab, url, click.openTab));
  }
}

async function clickBoundPoint(
  view: CurrentView,
  binding: Extract<BoundBatchTarget, { kind: 'click' }>,
  budget: CaptureBudget,
  openedTabs: number[],
  openTab: OpenTab | undefined,
): Promise<BatchKey> {
  await validateBoundPoint(view, binding.point, budget);
  try {
    const clicked = await clickSource(view.tab, binding.point, budget, true);
    binding.receipt.input = 'sent';
    await openRelayedPopups({
      tab: view.tab,
      urls: clicked.urls,
      budget,
      openedTabs,
      openTab,
    });
    requireCaptureBudget(budget);
    return clicked.transition === null
      ? {}
      : { afterClick: { focusBefore: clicked.transition.focusIdentity } };
  } catch (cause) {
    if (binding.receipt.input !== 'sent') {
      const status =
        cause instanceof BrowserOperationError
          ? cause.failure.action?.status
          : undefined;
      binding.receipt.input = 'unknown';
      if (status === 'not-attempted') binding.receipt.input = 'not_sent';
      if (status === 'succeeded') binding.receipt.input = 'sent';
    }
    throw cause;
  }
}

// What a batch key needs from the step before it: after a click outside an
// editor, the focus owner that click started from.
interface BatchKey {
  readonly afterClick?: { readonly focusBefore: number | null };
}

async function pressSource(
  tab: number,
  point: RoutedPoint,
  key: PressKeyInput['key'],
  batch: BatchKey | null,
  editorClick?: ClickTransition,
): Promise<void> {
  const pressed = await sourceCommand(tab, point.source.frame, {
    type: 'press-key',
    ...(editorClick === undefined ? {} : { editorClick }),
    captureId: point.source.captureId,
    elementId: point.elementId,
    x: point.x,
    y: point.y,
    key,
    ...(batch === null ? {} : { retainCapture: true, follow: true }),
    ...(batch?.afterClick === undefined
      ? {}
      : { afterClick: batch.afterClick }),
  });
  if (pressed.type !== 'key-pressed')
    throw new Error('The key press returned no execution result.');
}

async function pressBoundKey(
  view: CurrentView,
  binding: Extract<BoundBatchTarget, { kind: 'key' }>,
  budget: CaptureBudget,
  batch: BatchKey,
): Promise<void> {
  let requested = false;
  try {
    requireCaptureBudget(budget);
    // The preceding step's own input may have changed its target, so only the
    // frame owners above it are held to their pictured state.
    await validateParents(view, binding.point);
    requireCaptureBudget(budget);
    requested = true;
    await pressSource(view.tab, binding.point, binding.key, batch);
    binding.receipt.input = 'sent';
    requireCaptureBudget(budget);
  } catch (cause) {
    if (binding.receipt.input !== 'sent' && requested) {
      const refused =
        cause instanceof BrowserOperationError &&
        cause.failure.action?.status === 'not-attempted';
      binding.receipt.input = refused ? 'not_sent' : 'unknown';
    }
    throw cause;
  }
}

function followingKey(
  previous: BoundBatchTarget | undefined,
  key: PageKey,
  receipt: WriteFieldsResult['fields'][number],
): Extract<BoundBatchTarget, { kind: 'key' }> {
  if (previous === undefined)
    throw new Error('A key step has no preceding target.');
  return { kind: 'key', point: previous.point, key, receipt };
}

async function releaseWriteCapture(
  tab: number,
  source: SourceView,
): Promise<void> {
  const released = await sourceCommand(tab, source.frame, {
    type: 'release-capture',
    captureId: source.captureId,
  });
  if (released.type !== 'capture-released')
    throw new Error('A prepared capture did not confirm release.');
}

async function extractText(
  tab: number,
  budget?: CaptureBudget,
  expectedDocumentId?: string,
  sampled?: Frame,
): Promise<PageText> {
  const started = performance.now();
  const frame = sampled ?? (await readFrame(tab, 0));
  if (
    expectedDocumentId !== undefined &&
    frame.documentId !== expectedDocumentId
  )
    throw new Error(
      'The top document changed before text observation. Remaining steps were not sent.',
    );
  if (frame.pdf) {
    const { page } = await readPdfDocument(tab, frame, 'text', null);
    if (page.mode !== 'text') throw new Error('Missing PDF text.');
    return page;
  }
  const outcome = await sourceCommand(
    tab,
    frame,
    { type: 'extract-text' },
    { immediate: false },
  );
  if (outcome.type === 'text-editing-mode')
    throw new Error(
      'The document is in Chrome editing mode and cannot be safely observed.',
    );
  if (outcome.type !== 'text-extracted')
    throw new Error('Text extraction returned no document text.');
  const current = await readFrame(tab, 0);
  if (current.documentId !== frame.documentId)
    throw new Error('The top document changed during text extraction.');
  if (budget !== undefined) requireCaptureBudget(budget);
  else if (performance.now() - started >= 15_000)
    throw new Error('Text observation exceeded 15 seconds.');
  return {
    ...outcome.page,
    url: observationUrl(
      outcome.page.url,
      outcome.page.title,
      outcome.page.text,
    ),
  };
}

async function delayWithSignal(
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  requireConnection(signal);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new Error('The browser connection closed.'),
      );
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function settleForText(
  tab: number,
  budget: CaptureBudget,
  signal?: AbortSignal,
  expectedDocumentId?: string,
): Promise<void> {
  requireCaptureBudget(budget);
  await delayWithSignal(25, signal);
  await waitForPendingCommit(tab, budget, signal);
  requireCaptureBudget(budget);
  const frame = await readFrame(tab, 0);
  if (
    expectedDocumentId !== undefined &&
    frame.documentId !== expectedDocumentId
  )
    throw new Error(
      'The top document changed before text observation. Remaining steps were not sent.',
    );
  await schedule(tab, frame, { type: 'advance' }, { immediate: false });
  requireCaptureBudget(budget);
}

async function observeActionResult(
  tab: number,
  observe: ObserveMode | undefined,
  budget: CaptureBudget,
  signal?: AbortSignal,
  expectedDocumentId?: string,
): Promise<ActionPageResult> {
  for (let attempt = 0; ; attempt++) {
    let frame: Frame | undefined;
    try {
      frame = await readFrame(tab, 0);
      if (observe === 'text') {
        await settleForText(
          tab,
          budget,
          signal,
          expectedDocumentId ?? frame.documentId,
        );
        return await extractText(tab, budget, expectedDocumentId, frame);
      }
      return await capture(tab, budget, undefined, frame);
    } catch (cause) {
      // Retry only a displaced observation, never input, a fenced batch,
      // or a failure of the renderer or cleanup.
      if (
        attempt !== 0 ||
        expectedDocumentId !== undefined ||
        cause instanceof CaptureIntegrityError ||
        cause instanceof AggregateError ||
        signal?.aborted === true
      )
        throw cause;
      requireCaptureBudget(budget);
      await waitForPendingCommit(tab, budget, signal);
      if (
        frame === undefined
          ? !(cause instanceof FrameGone)
          : await documentCurrent(tab, frame)
      )
        throw cause;
      requireCaptureBudget(budget);
    }
  }
}

async function routeResolvedControl(
  view: CurrentView,
  label: string,
  resolved: {
    readonly controlId: number;
    readonly elementId: number;
    readonly x: number;
    readonly y: number;
  },
  strict = false,
): Promise<{
  readonly point: RoutedPoint;
  readonly viewport: { readonly x: number; readonly y: number };
}> {
  const routed = await route(view, resolved.x, resolved.y);
  if (
    routed.source.frame.documentId !== view.source.frame.documentId ||
    routed.elementId !== resolved.elementId
  )
    throw new Error('The named control lost its top-document hit.');
  return {
    point: {
      ...routed,
      control: {
        elementId: resolved.controlId,
        label,
        ...(strict ? { strict: true } : {}),
      },
    },
    viewport: { x: resolved.x, y: resolved.y },
  };
}

async function resolveNamedTarget(options: {
  readonly view?: CurrentView;
  readonly tab: number;
  readonly label: string;
  readonly kind: 'any' | 'editable';
  readonly budget: CaptureBudget;
  readonly expectedDocumentId?: string;
}): Promise<{
  readonly view: CurrentView;
  readonly point: RoutedPoint;
  readonly viewport: { readonly x: number; readonly y: number };
}> {
  if (options.view !== undefined) {
    const resolved = await sourceCommand(
      options.tab,
      options.view.source.frame,
      {
        type: 'resolve-control',
        captureId: options.view.source.captureId,
        label: options.label,
        kind: options.kind,
      },
    );
    if (resolved.type !== 'resolved-control')
      throw new Error('The named control returned no binding.');
    return {
      view: options.view,
      ...(await routeResolvedControl(options.view, options.label, resolved)),
    };
  }
  const frame = await readFrame(options.tab, 0);
  if (
    options.expectedDocumentId !== undefined &&
    frame.documentId !== options.expectedDocumentId
  )
    throw new Error(
      'The top document changed during the batch. Remaining steps were not sent.',
    );
  requireCaptureBudget(options.budget);
  const captureId = crypto.randomUUID();
  const untilMs =
    Date.now() +
    Math.max(
      1000,
      captureBudgetMs - (performance.now() - options.budget.startedAt),
    );
  const resolved = await sourceCommand(
    options.tab,
    frame,
    {
      type: 'resolve-live-control',
      captureId,
      untilMs,
      label: options.label,
      kind: options.kind,
    },
    { immediate: false },
  );
  if (resolved.type !== 'resolved-live-control')
    throw new Error('The named control returned no live binding.');
  const liveView: CurrentView = {
    id: captureId,
    tab: options.tab,
    createdAt: Date.now(),
    source: {
      frame,
      captureId,
      width: resolved.width,
      height: resolved.height,
      children: [],
    },
  };
  return {
    view: liveView,
    ...(await routeResolvedControl(liveView, options.label, resolved)),
  };
}

async function runPicturedBatch(
  viewId: string,
  targets: readonly PicturedBatchTarget[],
  operation: 'write-fields' | 'click-points' | 'run-steps',
  openTab?: OpenTab,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
  observe?: ObserveMode,
): Promise<WriteFieldsResult> {
  for (const target of targets)
    if (target.kind === 'write') requireDeliverableText(target.text);
  const view = currentView(viewId);
  return exclusively<WriteFieldsResult>(
    view.tab,
    signal,
    async () => {
      onAdmitted?.(view.tab);
      views.delete(view.tab);
      const budget = createCaptureBudget(view.tab);
      const untilMs = Date.now() + 15000;
      const fields: WriteFieldsResult['fields'] = [];
      for (const [index] of targets.entries())
        fields.push({ index, input: 'not_sent' });
      const bindings: BoundBatchTarget[] = [];
      const openedTabs: number[] = [];
      const originals = new Map<string, SourceView>();
      const identities = new Set<string>();
      const failures: unknown[] = [];
      let failedField: number | null = null;
      let failureCode = `${operation}-stopped`;
      let failureStage: BrowserFailure['stage'] = 'dispatch';
      let page: ActionPageResult | null = null;
      try {
        // Resolve every original document/element and required capability without
        // focus or selection. No target is routed again after this preflight.
        for (const [index, field] of targets.entries()) {
          failedField = index;
          requireConnection(signal);
          requireCaptureBudget(budget);
          const receipt = fields[index];
          if (receipt === undefined)
            throw new Error('The batch field receipt is unavailable.');
          if (field.kind === 'key') {
            bindings.push(followingKey(bindings.at(-1), field.key, receipt));
            continue;
          }
          const point = await route(view, field.x, field.y);
          originals.set(point.source.frame.documentId, point.source);
          for (const parent of point.parents)
            originals.set(parent.source.frame.documentId, parent.source);
          await validateParents(view, point);
          const valid = await sourceCommand(view.tab, point.source.frame, {
            ...(field.kind === 'write'
              ? ({ type: 'validate-native-write', untilMs } as const)
              : ({ type: 'validate', retainUntilMs: untilMs } as const)),
            captureId: point.source.captureId,
            elementId: point.elementId,
            x: point.x,
            y: point.y,
          });
          if (
            (field.kind === 'write' &&
              valid.type !== 'native-write-validated') ||
            (field.kind === 'click' && valid.type !== 'validated')
          )
            throw new Error('An original batch target did not validate.');
          const identity = `${point.source.frame.documentId}:${String(point.elementId)}`;
          // Only writes are limited to once per field: a click may precede the
          // write of the field it focuses.
          if (field.kind === 'write' && identities.has(identity))
            throw new Error('A native field is written more than once.');
          if (field.kind === 'write') identities.add(identity);
          bindings.push(
            field.kind === 'write'
              ? {
                  kind: 'write',
                  point,
                  viewport: { x: field.x, y: field.y },
                  text: field.text,
                  receipt,
                }
              : {
                  kind: 'click',
                  point,
                  viewport: { x: field.x, y: field.y },
                  receipt,
                },
          );
        }
        let batchKey: BatchKey = {};
        for (const binding of bindings) {
          failedField = binding.receipt.index;
          requireConnection(signal);
          if (binding.kind === 'key') {
            await pressBoundKey(view, binding, budget, batchKey);
            continue;
          }
          batchKey = {};
          void moveLiveTabCursor(
            view.tab,
            view.source.frame.documentId,
            [binding.viewport],
            overlay?.thread,
          );
          if (binding.kind === 'write')
            await writeBoundField(view, binding, budget);
          else
            batchKey = await clickBoundPoint(
              view,
              binding,
              budget,
              openedTabs,
              openTab,
            );
        }
        failedField = null;
      } catch (cause) {
        failures.push(cause);
        if (
          cause instanceof BrowserOperationError &&
          cause.failure.code === 'sensitive-entry-required'
        )
          failureCode = cause.failure.code;
        if (
          cause instanceof PopupCleanupError ||
          (cause instanceof BrowserOperationError &&
            cause.failure.code === 'popup-cleanup-failed')
        )
          failureCode = `${operation}-cleanup-failed`;
      } finally {
        // Each retained original is released even after preflight, focus or
        // write failure. Never release a different capture.
        for (const source of originals.values()) {
          try {
            await releaseWriteCapture(view.tab, source);
          } catch (cause) {
            failureCode = `${operation}-cleanup-failed`;
            failures.push(cause);
          }
        }
      }
      // Cleanup failure leaves shared prerequisites unestablished. Otherwise,
      // observe once, including after an ordinary partial field failure.
      if (
        failureCode !== `${operation}-cleanup-failed` &&
        failureCode !== 'sensitive-entry-required' &&
        (signal?.aborted !== true || failures.length === 0)
      ) {
        try {
          requireConnection(signal);
          requireCaptureBudget(budget);
          page = await observeActionResult(view.tab, observe, budget, signal);
          if (openedTabs.length !== 0) page = { ...page, openedTabs };
        } catch (cause) {
          failureStage = 'observation';
          failureCode = `${operation}-capture-failed`;
          failures.push(cause);
        }
      }
      if (failures.length === 0 && page !== null)
        return { state: 'complete', fields, page };
      const cause = new AggregateError(failures, `${operation} batch stopped.`);
      let status: NonNullable<BrowserFailure['action']>['status'] =
        'not-attempted';
      if (fields.some((field) => field.input === 'sent')) status = 'succeeded';
      if (fields.some((field) => field.input === 'unknown')) status = 'unknown';
      const opened =
        openedTabs.length === 0
          ? ''
          : ` Opened tabs: ${openedTabs.join(', ')}.`;
      return {
        state: 'stopped',
        page,
        fields,
        field: failedField,
        error:
          failures
            .map((failure) =>
              failure instanceof Error ? failure.message : String(failure),
            )
            .join(' ') + opened,
        failure: browserFailure(failureStage, failureCode, cause, {
          status,
          result: null,
        }),
      };
    },
    undefined,
    overlay,
  );
}

type SequentialStep =
  | {
      readonly kind: 'click';
      readonly x?: number;
      readonly y?: number;
      readonly label?: string;
    }
  | {
      readonly kind: 'write';
      readonly x?: number;
      readonly y?: number;
      readonly label?: string;
      readonly text: string;
    }
  | { readonly kind: 'key'; readonly key: PageKey }
  | { readonly kind: 'read_text' };

async function releaseHeldSources(
  tab: number,
  held: Map<string, SourceView>,
): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const source of held.values()) {
    try {
      await releaseWriteCapture(tab, source);
    } catch (cause) {
      failures.push(cause);
    }
  }
  held.clear();
  return failures;
}

async function runSequentialStepsBatch(options: {
  readonly viewId?: string;
  readonly tab?: number;
  readonly steps: readonly SequentialStep[];
  readonly operation: 'write-fields' | 'run-steps';
  readonly observe?: ObserveMode;
  readonly openTab?: OpenTab;
  readonly signal?: AbortSignal;
  readonly onAdmitted?: (tab: number) => void;
  readonly overlay?: LiveOverlayAdmission;
}): Promise<RunStepsResult> {
  for (const step of options.steps)
    if (step.kind === 'write') requireDeliverableText(step.text);
  const initialView =
    options.viewId === undefined ? undefined : currentView(options.viewId);
  const tab = options.tab ?? initialView?.tab;
  if (tab === undefined)
    throw failure(
      'A tab or view target is required.',
      'invalid-target',
      'not-attempted',
    );
  return exclusively<RunStepsResult>(
    tab,
    options.signal,
    async () => {
      options.onAdmitted?.(tab);
      views.delete(tab);
      const budget = createCaptureBudget(tab);
      const untilMs = Date.now() + 15000;
      const receipts: RunStepsResult['steps'][number][] = options.steps.map(
        (_step, index) => ({ index, input: 'not_sent' }),
      );
      const openedTabs: number[] = [];
      const failures: unknown[] = [];
      const held = new Map<string, SourceView>();
      let failedStep: number | null = null;
      let failureCode = `${options.operation}-stopped`;
      let failureStage: BrowserFailure['stage'] = 'dispatch';
      let page: ActionPageResult | null = null;
      let lastReadText: PageText | null = null;
      let viewStillActive = initialView;
      const initialTop = await readFrame(tab, 0);
      if (
        initialView !== undefined &&
        initialView.source.frame.documentId !== initialTop.documentId
      )
        throw failure(
          'The pictured document changed. See the page again.',
          'stale-view',
          'not-attempted',
        );
      let lastTarget: {
        readonly view: CurrentView;
        readonly point: RoutedPoint;
        readonly batchKey: BatchKey;
      } | null = null;
      const dispatchKey = async (
        key: PageKey,
        receipt: RunStepsResult['steps'][number],
      ): Promise<void> => {
        if (lastTarget === null)
          throw new Error('A key step has no preceding target.');
        await pressBoundKey(
          lastTarget.view,
          { kind: 'key', point: lastTarget.point, key, receipt },
          budget,
          lastTarget.batchKey,
        );
      };
      try {
        for (const [index, step] of options.steps.entries()) {
          failedStep = index;
          requireConnection(options.signal);
          requireCaptureBudget(budget);
          const currentTop = await readFrame(tab, 0);
          if (currentTop.documentId !== initialTop.documentId)
            throw new Error(
              'The top document changed during the batch. Remaining steps were not sent.',
            );
          const receipt = receipts[index];
          if (receipt === undefined)
            throw new Error('The step receipt is unavailable.');
          const cleanupHeld = async (): Promise<void> => {
            const cleanup = await releaseHeldSources(tab, held);
            if (cleanup.length === 0) return;
            failureCode = `${options.operation}-cleanup-failed`;
            throw cleanup[0];
          };
          if (step.kind === 'read_text') {
            lastTarget = null;
            await cleanupHeld();
            viewStillActive = undefined;
            await settleForText(
              tab,
              budget,
              options.signal,
              initialTop.documentId,
            );
            const text = await extractText(tab, budget, initialTop.documentId);
            receipts[index] = { ...receipt, text };
            lastReadText = text;
            continue;
          }
          lastReadText = null;
          if (step.kind === 'key') {
            await dispatchKey(step.key, receipt);
            continue;
          }
          const resolveStepTarget = async (): Promise<{
            stepView: CurrentView;
            point: RoutedPoint;
            viewport: { readonly x: number; readonly y: number };
          }> => {
            if (step.x !== undefined && step.y !== undefined) {
              if (viewStillActive === undefined)
                throw new Error(
                  'Coordinate steps require an active pictured view.',
                );
              return {
                stepView: viewStillActive,
                point: await route(viewStillActive, step.x, step.y),
                viewport: { x: step.x, y: step.y },
              };
            }
            if (step.label !== undefined) {
              viewStillActive = undefined;
              await cleanupHeld();
              const resolved = await resolveNamedTarget({
                tab,
                label: step.label,
                kind: step.kind === 'write' ? 'editable' : 'any',
                budget,
                expectedDocumentId: initialTop.documentId,
              });
              return {
                stepView: resolved.view,
                point: resolved.point,
                viewport: resolved.viewport,
              };
            }
            throw new Error('A step target requires coordinates or a label.');
          };
          const { stepView, point, viewport } = await resolveStepTarget();
          held.set(point.source.frame.documentId, point.source);
          for (const parent of point.parents)
            held.set(parent.source.frame.documentId, parent.source);
          await validateParents(stepView, point);
          const valid = await sourceCommand(tab, point.source.frame, {
            ...(step.kind === 'write'
              ? ({ type: 'validate-native-write', untilMs } as const)
              : ({ type: 'validate', retainUntilMs: untilMs } as const)),
            captureId: point.source.captureId,
            elementId: point.elementId,
            x: point.x,
            y: point.y,
            ...(point.control === undefined ? {} : { control: point.control }),
          });
          if (
            (step.kind === 'write' &&
              valid.type !== 'native-write-validated') ||
            (step.kind === 'click' && valid.type !== 'validated')
          )
            throw new Error('The step target did not validate.');
          void moveLiveTabCursor(
            tab,
            initialTop.documentId,
            [viewport],
            options.overlay?.thread,
          );
          if (step.kind === 'write') {
            await writeBoundField(
              stepView,
              {
                point,
                viewport,
                text: step.text,
                receipt,
              },
              budget,
            );
            lastTarget = { view: stepView, point, batchKey: {} };
          } else {
            const batchKey = await clickBoundPoint(
              stepView,
              { kind: 'click', point, viewport, receipt },
              budget,
              openedTabs,
              options.openTab,
            );
            lastTarget = { view: stepView, point, batchKey };
          }
        }
        failedStep = null;
      } catch (cause) {
        failures.push(cause);
        if (
          cause instanceof BrowserOperationError &&
          cause.failure.code === 'sensitive-entry-required'
        )
          failureCode = cause.failure.code;
        if (
          cause instanceof PopupCleanupError ||
          (cause instanceof BrowserOperationError &&
            cause.failure.code === 'popup-cleanup-failed')
        )
          failureCode = `${options.operation}-cleanup-failed`;
      } finally {
        const cleanup = await releaseHeldSources(tab, held);
        if (cleanup.length !== 0) {
          failureCode = `${options.operation}-cleanup-failed`;
          failures.push(...cleanup);
        }
      }
      if (
        failureCode !== `${options.operation}-cleanup-failed` &&
        failureCode !== 'sensitive-entry-required' &&
        (options.signal?.aborted !== true || failures.length === 0)
      ) {
        try {
          requireConnection(options.signal);
          requireCaptureBudget(budget);
          page =
            options.observe === 'text' && lastReadText !== null
              ? lastReadText
              : await observeActionResult(
                  tab,
                  options.observe,
                  budget,
                  options.signal,
                );
          if (openedTabs.length !== 0) page = { ...page, openedTabs };
        } catch (cause) {
          failureStage = 'observation';
          failureCode = `${options.operation}-capture-failed`;
          failures.push(cause);
        }
      }
      if (failures.length === 0 && page !== null)
        return { state: 'complete', steps: receipts, page };
      const cause = new AggregateError(
        failures,
        `${options.operation} batch stopped.`,
      );
      let status: NonNullable<BrowserFailure['action']>['status'] =
        'not-attempted';
      if (receipts.some((step) => step.input === 'sent')) status = 'succeeded';
      if (receipts.some((step) => step.input === 'unknown')) status = 'unknown';
      const opened =
        openedTabs.length === 0
          ? ''
          : ` Opened tabs: ${openedTabs.join(', ')}.`;
      return {
        state: 'stopped',
        page,
        steps: receipts,
        step: failedStep,
        error:
          failures
            .map((failure) =>
              failure instanceof Error ? failure.message : String(failure),
            )
            .join(' ') + opened,
        failure: browserFailure(failureStage, failureCode, cause, {
          status,
          result: null,
        }),
      };
    },
    undefined,
    options.overlay,
  );
}

export async function writeFields(
  input: WriteFieldsInput,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
): Promise<WriteFieldsResult> {
  if (
    input.view !== undefined &&
    input.fields.every(
      (
        field,
      ): field is {
        readonly x: number;
        readonly y: number;
        readonly text: string;
      } => field.x !== undefined && field.y !== undefined,
    )
  ) {
    return runPicturedBatch(
      input.view,
      input.fields.map((field) => ({ kind: 'write', ...field })),
      'write-fields',
      undefined,
      signal,
      onAdmitted,
      overlay,
      input.observe,
    );
  }
  const result = await runSequentialStepsBatch({
    ...(input.view === undefined ? {} : { viewId: input.view }),
    ...(input.tab === undefined ? {} : { tab: input.tab }),
    steps: input.fields.map((field) => ({
      kind: 'write',
      ...(field.x === undefined ? {} : { x: field.x }),
      ...(field.y === undefined ? {} : { y: field.y }),
      ...(field.label === undefined ? {} : { label: field.label }),
      text: field.text,
    })),
    operation: 'write-fields',
    ...(input.observe === undefined ? {} : { observe: input.observe }),
    ...(signal === undefined ? {} : { signal }),
    ...(onAdmitted === undefined ? {} : { onAdmitted }),
    ...(overlay === undefined ? {} : { overlay }),
  });
  const fields = result.steps.map(({ index, input: status }) => ({
    index,
    input: status,
  }));
  if (result.state === 'complete')
    return { state: 'complete', page: result.page, fields };
  return {
    state: 'stopped',
    page: result.page,
    fields,
    field: result.step,
    error: result.error,
    failure: result.failure,
  };
}

export async function clickPoints(
  input: ClickPointsInput,
  openTab?: OpenTab,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
): Promise<ClickPointsResult> {
  const result = await runPicturedBatch(
    input.view,
    input.points.map((point) => ({ kind: 'click', ...point })),
    'click-points',
    openTab,
    signal,
    onAdmitted,
    overlay,
  );
  if (result.state === 'complete')
    return { state: 'complete', page: result.page, points: result.fields };
  return {
    state: 'stopped',
    page: result.page,
    points: result.fields,
    point: result.field,
    error: result.error,
    failure: result.failure,
  };
}

export async function runSteps(
  input: RunStepsInput,
  openTab?: OpenTab,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
): Promise<RunStepsResult> {
  const isPurePictured =
    input.view !== undefined &&
    input.steps.every(
      (step) => step.action !== 'read_text' && !('label' in step),
    );
  if (isPurePictured && input.view !== undefined) {
    const result = await runPicturedBatch(
      input.view,
      input.steps.map((step): PicturedBatchTarget => {
        if (step.action === 'key') return { kind: 'key', key: step.key };
        if (step.action === 'write' && 'x' in step)
          return { kind: 'write', x: step.x, y: step.y, text: step.text };
        if (step.action === 'click' && 'x' in step)
          return { kind: 'click', x: step.x, y: step.y };
        throw new Error('Unexpected step in pictured batch.');
      }),
      'run-steps',
      openTab,
      signal,
      onAdmitted,
      overlay,
      input.observe,
    );
    if (result.state === 'complete')
      return { state: 'complete', page: result.page, steps: result.fields };
    return {
      state: 'stopped',
      page: result.page,
      steps: result.fields,
      step: result.field,
      error: result.error,
      failure: result.failure,
    };
  }
  return runSequentialStepsBatch({
    ...(input.view === undefined ? {} : { viewId: input.view }),
    ...(input.tab === undefined ? {} : { tab: input.tab }),
    steps: input.steps.map((step): SequentialStep => {
      if (step.action === 'key') return { kind: 'key', key: step.key };
      if (step.action === 'read_text') return { kind: 'read_text' };
      if (step.action === 'write')
        return {
          kind: 'write',
          ...('x' in step ? { x: step.x, y: step.y } : { label: step.label }),
          text: step.text,
        };
      return {
        kind: 'click',
        ...('x' in step ? { x: step.x, y: step.y } : { label: step.label }),
      };
    }),
    operation: 'run-steps',
    ...(input.observe === undefined ? {} : { observe: input.observe }),
    ...(openTab === undefined ? {} : { openTab }),
    ...(signal === undefined ? {} : { signal }),
    ...(onAdmitted === undefined ? {} : { onAdmitted }),
    ...(overlay === undefined ? {} : { overlay }),
  });
}

async function activeDocumentIds(tab: number): Promise<Set<string>> {
  const frames =
    (await chrome.webNavigation.getAllFrames({ tabId: tab })) ?? [];
  return new Set(
    frames
      .filter((frame) => frame.documentLifecycle === 'active')
      .map((frame) => frame.documentId),
  );
}

async function releaseActivePointCaptures(
  tab: number,
  point: RoutedPoint,
): Promise<void> {
  const retained = new Map<string, SourceView>([
    [point.source.frame.documentId, point.source],
    ...point.parents.map(
      (parent) => [parent.source.frame.documentId, parent.source] as const,
    ),
  ]);
  const active = await activeDocumentIds(tab);
  const failures: unknown[] = [];
  for (const source of retained.values()) {
    if (!active.has(source.frame.documentId)) continue;
    try {
      await releaseWriteCapture(tab, source);
    } catch (cause) {
      const stillActive = (await activeDocumentIds(tab)).has(
        source.frame.documentId,
      );
      if (stillActive) failures.push(cause);
    }
  }
  if (failures.length > 0) throw failures[0];
}

async function classifySequenceObservationFailure(
  tab: number,
  initialDocumentId: string,
): Promise<
  'click-sequence-document-changed' | 'click-sequence-capture-failed'
> {
  const currentTop = await readFrame(tab, 0).catch(() => null);
  return currentTop !== null && currentTop.documentId !== initialDocumentId
    ? 'click-sequence-document-changed'
    : 'click-sequence-capture-failed';
}

export async function clickSequence(
  input: ClickSequenceInput,
  openTab?: OpenTab,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
): Promise<ClickPointsResult> {
  const initial = currentView(input.view);
  return exclusively<ClickPointsResult>(
    initial.tab,
    signal,
    async () => {
      onAdmitted?.(initial.tab);
      views.delete(initial.tab);
      const budget = createCaptureBudget(initial.tab);
      const untilMs = Date.now() + 15000;
      const points: ClickPointsResult['points'] = input.targets.map(
        (_, index) => ({
          index,
          input: 'not_sent',
        }),
      );
      const openedTabs: number[] = [];
      const failures: unknown[] = [];
      let view = initial;
      let page: ActionPageResult | null = null;
      let captureMs = 0;
      let failedPoint: number | null = null;
      let code = 'click-sequence-stopped';
      let stage: BrowserFailure['stage'] = 'dispatch';
      for (const [index, target] of input.targets.entries()) {
        failedPoint = index;
        const retained = new Map<string, SourceView>();
        try {
          requireConnection(signal);
          requireCaptureBudget(budget);
          const top = await readFrame(view.tab, 0);
          if (
            top.documentId !== initial.source.frame.documentId ||
            view.source.frame.documentId !== top.documentId
          )
            throw new Error(
              'The sequence top document changed. Remaining clicks were not sent.',
            );
          const { point, viewport } = await sequencePoint(view, target);
          retained.set(point.source.frame.documentId, point.source);
          for (const parent of point.parents)
            retained.set(parent.source.frame.documentId, parent.source);
          await validateParents(view, point);
          const valid = await sourceCommand(view.tab, point.source.frame, {
            type: 'validate',
            retainUntilMs: untilMs,
            captureId: point.source.captureId,
            elementId: point.elementId,
            x: point.x,
            y: point.y,
            ...(point.control === undefined ? {} : { control: point.control }),
          });
          if (valid.type !== 'validated')
            throw new Error('The sequence target did not validate.');
          const receipt = points[index];
          if (receipt === undefined)
            throw new Error('The click receipt is unavailable.');
          void moveLiveTabCursor(
            view.tab,
            view.source.frame.documentId,
            [viewport],
            overlay?.thread,
          );
          await clickBoundPoint(
            view,
            { kind: 'click', point, viewport, receipt },
            budget,
            openedTabs,
            openTab,
          );
        } catch (cause) {
          failures.push(cause);
          if (
            cause instanceof PopupCleanupError ||
            (cause instanceof BrowserOperationError &&
              cause.failure.code === 'popup-cleanup-failed')
          )
            code = 'click-sequence-cleanup-failed';
        } finally {
          const cleanup = await releaseSequenceCaptures(
            view.tab,
            retained.values(),
          );
          if (cleanup.length !== 0) {
            code = 'click-sequence-cleanup-failed';
            failures.push(...cleanup);
          }
        }
        page = null;
        // Each next name binds to a newly captured state. Ordinary local refusals
        // also return a fresh observation; cleanup/global-budget failures cannot.
        if (
          code !== 'click-sequence-cleanup-failed' &&
          (signal?.aborted !== true || failures.length === 0)
        ) {
          try {
            requireConnection(signal);
            requireCaptureBudget(budget);
            const useText =
              index === input.targets.length - 1 &&
              input.observe === 'text' &&
              failures.length === 0;
            const observed = useText
              ? await observeActionResult(
                  view.tab,
                  'text',
                  budget,
                  signal,
                  initial.source.frame.documentId,
                )
              : await observeActionResult(view.tab, 'image', budget, signal);
            page = observed;
            captureMs +=
              observed.mode === 'image'
                ? (observed.timings?.captureMs ?? 0)
                : 0;
            view =
              observed.mode === 'image' && observed.view !== readOnlyPdfView
                ? currentView(observed.view)
                : view;
          } catch (cause) {
            code = await classifySequenceObservationFailure(
              view.tab,
              initial.source.frame.documentId,
            );
            stage =
              code === 'click-sequence-document-changed'
                ? 'dispatch'
                : 'observation';
            failures.push(cause);
          }
        }
        if (
          page !== null &&
          page.mode === 'image' &&
          (page.view === readOnlyPdfView ||
            view.source.frame.documentId !== initial.source.frame.documentId)
        ) {
          code = 'click-sequence-document-changed';
          failures.push(
            new Error(
              'The top document changed after input. Remaining clicks were not sent.',
            ),
          );
        }
        if (failures.length !== 0) break;
        failedPoint = null;
      }
      if (page !== null) {
        if (page.mode === 'image') {
          page = {
            ...page,
            timings: {
              captureMs,
              measureMs: budget.measureMs,
              renderMs: budget.renderMs,
              documents: budget.frames,
            },
            ...(openedTabs.length === 0 ? {} : { openedTabs }),
          };
        } else if (openedTabs.length !== 0) {
          page = { ...page, openedTabs };
        }
      }
      if (failures.length === 0 && page !== null)
        return { state: 'complete', points, page };
      if (page === null) views.delete(initial.tab);
      let status: NonNullable<BrowserFailure['action']>['status'] =
        'not-attempted';
      if (points.some((point) => point.input === 'sent')) status = 'succeeded';
      if (points.some((point) => point.input === 'unknown')) status = 'unknown';
      const cause = new AggregateError(failures, 'Click sequence stopped.');
      return {
        state: 'stopped',
        points,
        page,
        point: failedPoint,
        error:
          failures
            .map((failure) =>
              failure instanceof Error ? failure.message : String(failure),
            )
            .join(' ') +
          (openedTabs.length === 0
            ? ''
            : ` Opened tabs: ${openedTabs.join(', ')}.`),
        failure: browserFailure(stage, code, cause, { status, result: null }),
      };
    },
    undefined,
    overlay,
  );
}

async function sequencePoint(
  view: CurrentView,
  target: ClickSequenceInput['targets'][number],
): Promise<{
  readonly point: RoutedPoint;
  readonly viewport: { readonly x: number; readonly y: number };
}> {
  if (!('label' in target))
    return {
      point: await route(view, target.x, target.y),
      viewport: { x: target.x, y: target.y },
    };
  const resolved = await sourceCommand(view.tab, view.source.frame, {
    type: 'resolve-control',
    captureId: view.source.captureId,
    label: target.label,
    strict: true,
  });
  if (resolved.type !== 'resolved-control')
    throw new Error('The named control returned no binding.');
  return routeResolvedControl(view, target.label, resolved, true);
}

async function releaseSequenceCaptures(
  tab: number,
  sources: Iterable<SourceView>,
): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const source of sources) {
    try {
      await releaseWriteCapture(tab, source);
    } catch (cause) {
      failures.push(cause);
    }
  }
  return failures;
}

async function retainClickFocus(
  view: CurrentView,
  documentId: string,
  transition: ClickTransition,
  budget: CaptureBudget,
): Promise<void> {
  const source = sourceDocument(view.source, documentId);
  if (source === undefined) return;
  if (transition.proxy !== undefined) {
    views.set(view.tab, { ...view, editorClick: { documentId, transition } });
    return;
  }
  requireCaptureBudget(budget);
  const completed = await sourceCommand(view.tab, source.frame, {
    type: 'complete-click',
    captureId: source.captureId,
    transition,
  });
  requireCaptureBudget(budget);
  if (completed.type !== 'click-completed')
    throw new Error('The click returned no focus ownership result.');
  if (completed.activation === null) return;
  views.set(view.tab, {
    ...view,
    writeActivation: { documentId, binding: completed.activation },
  });
}

async function act(
  input:
    | ({ readonly operation: 'click' } & ClickInput)
    | ({ readonly operation: 'drag' } & DragInput)
    | ({ readonly operation: 'scroll' } & ScrollInput)
    | ({ readonly operation: 'write' } & WriteInput)
    | ({ readonly operation: 'press_key' } & PressKeyInput)
    | ({ readonly operation: 'upload_file' } & PreparedUploadFileInput),
  openTab?: OpenTab,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
): Promise<ActionPageResult> {
  const guardStarted = performance.now();
  const initialView =
    input.view === undefined ? undefined : currentView(input.view);
  const tab =
    'tab' in input && input.tab !== undefined ? input.tab : initialView?.tab;
  if (tab === undefined)
    throw failure(
      'A tab or view target is required.',
      'invalid-target',
      'not-attempted',
    );
  const observe = 'observe' in input ? input.observe : undefined;
  return exclusively<ActionPageResult>(
    tab,
    signal,
    async () => {
      onAdmitted?.(tab);
      views.delete(tab);
      let status: NonNullable<BrowserFailure['action']>['status'] =
        'not-attempted';
      let capturing = false;
      const writeState: NativeWriteState = { phase: 'initial' };
      const openedTabs: number[] = [];
      let clickTimings: ClickSourceResult['timings'] | undefined;
      let attachedFile: PageView['attached_file'];
      let clickTransition:
        | { readonly documentId: string; readonly transition: ClickTransition }
        | undefined;
      try {
        const budget = createCaptureBudget(tab);
        let targetView: CurrentView;
        let point: RoutedPoint;
        let cursorViewport: { readonly x: number; readonly y: number };
        if ('label' in input && input.label !== undefined) {
          const resolved = await resolveNamedTarget({
            ...(initialView === undefined ? {} : { view: initialView }),
            tab,
            label: input.label,
            kind: input.operation === 'write' ? 'editable' : 'any',
            budget,
          });
          targetView = resolved.view;
          point = resolved.point;
          cursorViewport = resolved.viewport;
          await validateParents(targetView, point);
          const valid = await sourceCommand(tab, point.source.frame, {
            type: 'validate',
            captureId: point.source.captureId,
            elementId: point.elementId,
            x: point.x,
            y: point.y,
            ...(point.control === undefined ? {} : { control: point.control }),
          });
          if (valid.type !== 'validated')
            throw new Error('The named target did not validate before input.');
        } else {
          if (
            initialView === undefined ||
            !('x' in input) ||
            input.x === undefined ||
            input.y === undefined
          )
            throw new Error('Pictured coordinates require a valid view.');
          targetView = initialView;
          // Route validates against the pictured layers. Require the same point to
          // remain valid across an elapsed interval before any input is attempted.
          point = await validatedPoint(targetView, input.x, input.y, 100);
          cursorViewport = { x: input.x, y: input.y };
        }
        if (input.operation === 'drag') {
          if (
            input.to_x >= targetView.source.width ||
            input.to_y >= targetView.source.height
          )
            throw failure(
              'The drag ends outside the pictured viewport.',
              'invalid-target',
              'not-attempted',
            );
          if (
            point.parents.length !== 0 ||
            targetView.source.children.some(({ owner }) =>
              dragCrossesFrame(input, owner),
            )
          )
            throw failure(
              'Drag requires a clear path in the top document without crossing any frame.',
              'unavailable-region',
              'not-attempted',
            );
        }
        void moveLiveTabCursor(
          tab,
          targetView.source.frame.documentId,
          input.operation === 'drag'
            ? [cursorViewport, { x: input.to_x, y: input.to_y }]
            : [cursorViewport],
          overlay?.thread,
        );
        const guardMs = performance.now() - guardStarted;
        const inputStarted = performance.now();
        if (input.operation === 'click') {
          status = 'unknown';
          const clicked = await clickSource(tab, point, budget);
          if (clicked.transition !== null)
            clickTransition = {
              documentId: point.source.frame.documentId,
              transition: clicked.transition,
            };
          clickTimings = clicked.timings;
          status = 'succeeded';
          await openRelayedPopups({
            tab,
            urls: clicked.urls,
            budget,
            openedTabs,
            openTab,
          });
        } else if (input.operation === 'write') {
          await writeSource(
            targetView,
            point,
            input.text,
            writeState,
            false,
            budget,
          );
          status = 'succeeded';
        } else if (input.operation === 'upload_file') {
          status = 'unknown';
          attachedFile = await uploadSource(targetView, point, input, budget);
          status = 'succeeded';
        } else if (input.operation === 'press_key') {
          status = 'unknown';
          if (
            typeof input.key !== 'string' &&
            ('paste' in input.key || input.key.focused_editor === true) &&
            targetView.editorClick?.documentId === point.source.frame.documentId
          )
            clickTransition = targetView.editorClick;
          await pressSource(
            tab,
            point,
            input.key,
            null,
            clickTransition?.transition,
          );
          status = 'succeeded';
        } else if (input.operation === 'drag') {
          status = 'unknown';
          const dragged = await sourceCommand(tab, point.source.frame, {
            type: 'drag',
            captureId: point.source.captureId,
            elementId: point.elementId,
            x: point.x,
            y: point.y,
            toX: input.to_x,
            toY: input.to_y,
            untilMs: injectionUntil(tab),
          });
          if (dragged.type !== 'dragged')
            throw new Error('The page returned no drag result.');
          status = 'succeeded';
        } else {
          const { direction } = input;
          const deltaX =
            direction === 'left' ? -0.8 : Number(direction === 'right') * 0.8;
          const deltaY =
            direction === 'up' ? -0.8 : Number(direction === 'down') * 0.8;
          status = 'unknown';
          const scrolled = await sourceCommand(tab, point.source.frame, {
            type: 'scroll',
            captureId: point.source.captureId,
            elementId: point.elementId,
            x: point.x,
            y: point.y,
            deltaX,
            deltaY,
          });
          if (scrolled.type !== 'scrolled')
            throw new Error('The page returned no scroll result.');
          status = 'succeeded';
        }
        const inputMs = performance.now() - inputStarted;
        capturing = true;
        if (observe === 'text') await releaseActivePointCaptures(tab, point);
        requireConnection(signal);
        const page = await observeActionResult(tab, observe, budget, signal);
        if (page.mode === 'text')
          return {
            ...page,
            ...(openedTabs.length === 0 ? {} : { openedTabs }),
          };
        if (clickTransition !== undefined && page.view !== readOnlyPdfView)
          await retainClickFocus(
            currentView(page.view),
            clickTransition.documentId,
            clickTransition.transition,
            budget,
          );
        return {
          ...page,
          ...(page.timings === undefined
            ? {}
            : {
                timings: { ...page.timings, guardMs, inputMs, ...clickTimings },
              }),
          ...(openedTabs.length === 0 ? {} : { openedTabs }),
          ...(attachedFile === undefined
            ? {}
            : { attached_file: attachedFile }),
        };
      } catch (cause) {
        const action =
          cause instanceof BrowserOperationError ? cause.failure.action : null;
        let inputStatus = action?.status ?? status;
        if (input.operation === 'write')
          inputStatus = writeInputStatus(writeState, cause);
        if (status === 'succeeded') inputStatus = status;
        const message = cause instanceof Error ? cause.message : String(cause);
        const opened =
          openedTabs.length === 0
            ? ''
            : ` Opened tabs: ${openedTabs.join(', ')}.`;
        let operationCode = 'page-operation-failed';
        if (cause instanceof BrowserOperationError)
          operationCode = cause.failure.code;
        throw failure(
          capturing
            ? `Input was dispatched, but capturing the resulting page failed: ${message}${opened}`
            : `${message}${opened}`,
          capturing ? 'page-capture-failed' : operationCode,
          inputStatus,
          cause,
        );
      }
    },
    undefined,
    overlay,
  );
}
interface FindDocument {
  readonly frame: Frame;
  readonly parents: readonly {
    readonly frame: Frame;
    readonly elementId: number;
    readonly nonce: string;
  }[];
}

export async function findText(
  input: FindTextInput,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
): Promise<FindTextResult> {
  const parsed = findTextInputSchema.parse(input);
  return exclusively(
    parsed.tab,
    signal,
    async () => {
      onAdmitted?.(parsed.tab);
      const findId = crypto.randomUUID();
      const budget = createCaptureBudget(parsed.tab);
      const untilMs = Date.now() + 15000;
      const sessions: FindDocument[] = [];
      const searched = new Set<string>();
      let unavailable = 0;
      let firstUnavailableReason: string | null = null;
      function skipFrame(reason: string, count = 1): void {
        unavailable += count;
        firstUnavailableReason ??= reason.slice(0, 1000);
      }
      const matchState: { document: FindDocument | null } = { document: null };
      const effects: {
        status: NonNullable<BrowserFailure['action']>['status'];
      } = { status: 'not-attempted' };
      let summary: FindSummary = {
        found: false,
        visibility: null,
        searched_documents: 0,
        unavailable_frames: 0,
        first_unavailable_reason: null,
        scope_complete: false,
        reveal_error: null,
      };
      let top: Frame | undefined;
      views.delete(parsed.tab);

      async function validate(document: FindDocument): Promise<void> {
        requireCaptureBudget(budget);
        if (
          top === undefined ||
          !(await documentCurrent(parsed.tab, top)) ||
          !(await documentCurrent(parsed.tab, document.frame))
        )
          throw new Error(
            'The find document changed before the operation completed.',
          );
        requireCaptureBudget(budget);
        for (const parent of document.parents) {
          if (!(await documentCurrent(parsed.tab, parent.frame)))
            throw new Error('A find ancestor document changed.');
          const valid = await sourceCommand(parsed.tab, parent.frame, {
            type: 'validate-find-child',
            findId,
            elementId: parent.elementId,
            nonce: parent.nonce,
          });
          if (valid.type !== 'validated')
            throw new Error('A find ancestor did not validate.');
          requireCaptureBudget(budget);
        }
      }

      async function visit(
        document: FindDocument,
        depth: number,
      ): Promise<boolean> {
        await validate(document);
        // Keep cleanup ownership even if a begin response is lost after installation.
        sessions.push(document);
        let begun: Exclude<PageResult, { type: 'error' }>;
        try {
          begun = await sourceCommand(parsed.tab, document.frame, {
            type: 'begin-find',
            findId,
            untilMs,
          });
          if (begun.type !== 'find-begun')
            throw new Error('The document did not begin native search.');
        } catch (cause) {
          const parent = document.parents.at(-1);
          if (
            parent === undefined ||
            !(cause instanceof BrowserOperationError) ||
            cause.failure.action?.status !== 'not-attempted'
          )
            throw cause;
          requireCaptureBudget(budget);
          try {
            await releaseFindDocument(document);
            if (sessions.at(-1) !== document)
              throw new Error('Find admission cleanup lost its owner.', {
                cause,
              });
            sessions.pop();
            await validate({
              frame: parent.frame,
              parents: document.parents.slice(0, -1),
            });
          } catch (cleanupCause) {
            throw new AggregateError(
              [cause, cleanupCause],
              'A child could not begin search and its cleanup or ancestors failed.',
              { cause: cleanupCause },
            );
          }
          skipFrame(cause.message);
          return false;
        }
        requireCaptureBudget(budget);
        await validate(document);
        effects.status = 'unknown';
        let result: Exclude<PageResult, { type: 'error' }>;
        try {
          result = await sourceCommand(parsed.tab, document.frame, {
            type: 'find-text',
            findId,
            query: parsed.query,
          });
        } catch (cause) {
          if (
            cause instanceof BrowserOperationError &&
            cause.failure.action?.status === 'not-attempted'
          )
            effects.status =
              searched.size === 0 ? 'not-attempted' : 'succeeded';
          throw cause;
        }
        if (result.type !== 'find-match')
          throw new Error('The native matcher returned no search receipt.');
        effects.status = 'succeeded';
        if (result.coverageError === null)
          searched.add(document.frame.documentId);
        else firstUnavailableReason ??= result.coverageError;
        summary = result.found
          ? {
              found: true,
              visibility: 'unavailable',
              searched_documents: searched.size,
              unavailable_frames: unavailable,
              first_unavailable_reason: firstUnavailableReason,
              scope_complete: false,
              reveal_error: result.revealError,
            }
          : {
              found: false,
              visibility: null,
              searched_documents: searched.size,
              unavailable_frames: unavailable,
              first_unavailable_reason: firstUnavailableReason,
              scope_complete: false,
              reveal_error: null,
            };
        requireCaptureBudget(budget);
        if (result.found) {
          matchState.document = document;
          return true;
        }
        if (begun.frameCount === 0) return false;
        const identities = await publishIdentities(
          parsed.tab,
          document.frame,
          begun.publicationId,
        );
        requireCaptureBudget(budget);
        const children = await sourceCommand(parsed.tab, document.frame, {
          type: 'find-children',
          findId,
        });
        if (children.type !== 'find-children')
          throw new Error('The find document returned no frame ownership.');
        for (const owner of children.frameOwners) {
          requireCaptureBudget(budget);
          if (owner.status === 'unavailable') {
            skipFrame(owner.reason);
            continue;
          }
          const frame = identities.get(owner.nonce);
          if (
            frame === undefined ||
            frame === null ||
            depth >= 8 ||
            sessions.length >= 32 ||
            sessions.some(
              (session) => session.frame.documentId === frame.documentId,
            )
          ) {
            skipFrame(
              'A frame has no unique current identity or exceeds the search depth/document budget.',
            );
            continue;
          }
          const child: FindDocument = {
            frame,
            parents: [
              ...document.parents,
              {
                frame: document.frame,
                elementId: owner.elementId,
                nonce: owner.nonce,
              },
            ],
          };
          try {
            await validate(child);
          } catch (cause) {
            // A lost child is local only while all of its original ancestors survive.
            await validate(document);
            if (cause instanceof CaptureIntegrityError) throw cause;
            skipFrame(cause instanceof Error ? cause.message : String(cause));
            continue;
          }
          if (await visit(child, depth + 1)) return true;
        }
        return false;
      }

      async function capturedVisibility(
        document: FindDocument,
        root: SourceView,
      ): Promise<
        Pick<
          Extract<FindSummary, { found: true }>,
          'visibility' | 'reveal_error'
        >
      > {
        await validate(document);
        const inspected = await sourceCommand(parsed.tab, document.frame, {
          type: 'inspect-find-match',
          findId,
        });
        if (inspected.type !== 'find-match' || !inspected.found)
          throw new Error('The native match receipt changed.');
        const detail = { reveal_error: inspected.revealError };
        if (!inspected.boundsKnown)
          return { ...detail, visibility: 'unavailable' };
        if (!inspected.visible) return { ...detail, visibility: 'hidden' };
        if (!inspected.inView) return { ...detail, visibility: 'offscreen' };
        const path = findCapturedPath(root, document.frame.documentId);
        if (path === null) return { ...detail, visibility: 'unavailable' };
        for (const parent of path.parents) {
          requireCaptureBudget(budget);
          const geometry = await sourceCommand(
            parsed.tab,
            parent.source.frame,
            {
              type: 'frame',
              captureId: parent.source.captureId,
              elementId: parent.owner.elementId,
            },
          );
          if (
            geometry.type !== 'frame' ||
            !sameGeometry(parent.owner, geometry)
          )
            throw new Error(
              'A matched ancestor moved during the final observation.',
            );
        }
        return {
          ...detail,
          visibility: projectedFindVisibility(path, inspected.rects),
        };
      }

      const outcome = await (async (): Promise<FindTextResult> => {
        top = await readFrame(parsed.tab, 0);
        if (top.pdf) {
          const result = await readPdfDocument(
            parsed.tab,
            top,
            'image',
            parsed.query,
          );
          if (!result.find) throw new Error('Missing PDF search result.');
          return { page: result.page, find: result.find };
        }
        await visit({ frame: top, parents: [] }, 0);
        const current = await readFrame(parsed.tab, 0);
        if (current.documentId !== top.documentId)
          throw new Error('The top document changed during native search.');
        summary = {
          ...summary,
          searched_documents: searched.size,
          unavailable_frames: unavailable,
          first_unavailable_reason: firstUnavailableReason,
          scope_complete: false,
        };
        if (matchState.document !== null) await validate(matchState.document);
        const page = await capture(parsed.tab, budget);
        const view = views.get(parsed.tab);
        if (
          view?.id !== page.view ||
          view.source.frame.documentId !== top.documentId
        )
          throw new Error(
            'The resulting find view belongs to another document.',
          );
        if (matchState.document !== null) {
          const detail = await capturedVisibility(
            matchState.document,
            view.source,
          );
          summary = {
            found: true,
            ...detail,
            searched_documents: searched.size,
            unavailable_frames: unavailable,
            first_unavailable_reason: firstUnavailableReason,
            scope_complete: false,
          };
        }
        if (!summary.found) {
          for (const document of sessions) {
            await validate(document);
            const scope = await sourceCommand(parsed.tab, document.frame, {
              type: 'inspect-find-scope',
              findId,
            });
            if (scope.type !== 'find-scope')
              throw new Error(
                'The find document returned no final owner census.',
              );
            if (scope.unaccountedOwners > 0)
              skipFrame(
                'A current frame owner was not present in the searched binding.',
                scope.unaccountedOwners,
              );
          }
        }
        requireCaptureBudget(budget);
        const final = await readFrame(parsed.tab, 0);
        requireCaptureBudget(budget);
        if (final.documentId !== top.documentId)
          throw new Error(
            'The top document changed after the find observation.',
          );
        // A complete scope needs every document; an unanswered one leaves it unconfirmed.
        const finalFrames = summary.found ? null : await listFrames(parsed.tab);
        requireCaptureBudget(budget);
        summary = {
          ...summary,
          unavailable_frames: unavailable,
          first_unavailable_reason: firstUnavailableReason,
          scope_complete:
            finalFrames !== null &&
            unavailable === 0 &&
            finalFrames.length === searched.size &&
            finalFrames.every((frame) => searched.has(frame.documentId)),
        };
        return { page, find: summary };
      })().then(
        (value) => ({ ok: true, value }) as const,
        (cause: unknown) => ({ ok: false, cause }) as const,
      );

      async function releaseFindDocument(
        document: FindDocument,
      ): Promise<void> {
        const released = await sourceCommand(parsed.tab, document.frame, {
          type: 'release-find',
          findId,
        });
        if (released.type !== 'find-released')
          throw new Error('The find document did not confirm cleanup.');
      }

      const cleanupErrors: unknown[] = [];
      for (const document of sessions.toReversed()) {
        try {
          await releaseFindDocument(document);
        } catch (cause) {
          cleanupErrors.push(cause);
        }
      }
      if (cleanupErrors.length > 0 || !outcome.ok) {
        views.delete(parsed.tab);
        let cause: unknown;
        let stage: 'dispatch' | 'observation' =
          effects.status === 'not-attempted' ? 'dispatch' : 'observation';
        if (cleanupErrors.length > 0) {
          const causes = outcome.ok
            ? cleanupErrors
            : [...cleanupErrors, outcome.cause];
          cause = new AggregateError(causes, 'Native find cleanup failed.');
          stage = 'observation';
        } else if (!outcome.ok) cause = outcome.cause;
        else cause = new Error('Native find produced no result.');
        throw new BrowserOperationError(
          cause instanceof Error ? cause.message : String(cause),
          browserFailure(
            stage,
            cleanupErrors.length > 0
              ? 'find-cleanup-failed'
              : 'find-text-failed',
            cause,
            { status: effects.status, result: { find: summary } },
          ),
          { cause },
        );
      }
      return outcome.value;
    },
    undefined,
    overlay,
  );
}

interface CapturedFindPath {
  readonly source: SourceView;
  readonly parents: readonly {
    readonly source: SourceView;
    readonly owner: FramePaint;
    readonly child: SourceView;
  }[];
}
function findCapturedPath(
  source: SourceView,
  documentId: string,
  parents: CapturedFindPath['parents'] = [],
): CapturedFindPath | null {
  if (source.frame.documentId === documentId) return { source, parents };
  for (const child of source.children) {
    if (child.status !== 'captured') continue;
    const found = findCapturedPath(child.source, documentId, [
      ...parents,
      { source, owner: child.owner, child: child.source },
    ]);
    if (found !== null) return found;
  }
  return null;
}
function projectedFindVisibility(
  path: CapturedFindPath,
  rects: readonly PageRect[],
): Extract<FindSummary, { found: true }>['visibility'] {
  let fragments = [...rects];
  if (matchTouchesUnavailable(path.source, fragments)) return 'unavailable';
  for (const parent of path.parents.toReversed()) {
    fragments = fragments.flatMap((rect) => {
      const projected = {
        x:
          parent.owner.rect.x +
          (rect.x * parent.owner.rect.width) / parent.child.width,
        y:
          parent.owner.rect.y +
          (rect.y * parent.owner.rect.height) / parent.child.height,
        width: (rect.width * parent.owner.rect.width) / parent.child.width,
        height: (rect.height * parent.owner.rect.height) / parent.child.height,
      };
      const x = Math.max(projected.x, parent.owner.rect.x, parent.owner.clip.x);
      const y = Math.max(projected.y, parent.owner.rect.y, parent.owner.clip.y);
      const right = Math.min(
        projected.x + projected.width,
        parent.owner.rect.x + parent.owner.rect.width,
        parent.owner.clip.x + parent.owner.clip.width,
      );
      const bottom = Math.min(
        projected.y + projected.height,
        parent.owner.rect.y + parent.owner.rect.height,
        parent.owner.clip.y + parent.owner.clip.height,
      );
      return right > x && bottom > y
        ? [{ x, y, width: right - x, height: bottom - y }]
        : [];
    });
    if (fragments.length === 0) return 'offscreen';
    if (matchTouchesUnavailable(parent.source, fragments)) return 'unavailable';
  }
  return fragments.length > 0 ? 'in_view' : 'offscreen';
}
function matchTouchesUnavailable(
  source: SourceView,
  rects: readonly PageRect[],
): boolean {
  for (const child of source.children) {
    if (child.status !== 'unavailable') continue;
    for (const rect of rects)
      if (
        rectanglesOverlap(rect, child.owner.rect) &&
        rectanglesOverlap(rect, child.owner.clip)
      )
        return true;
  }
  return false;
}
// Intersect the two parameter intervals where the segment is inside the
// clipped frame. A thin unavailable region can fall between pointer moves.
function dragCrossesFrame(
  input: DragInput,
  frame: { readonly rect: PageRect; readonly clip: PageRect },
): boolean {
  let from = 0;
  let to = 1;
  function crosses(
    start: number,
    end: number,
    low: number,
    high: number,
  ): boolean {
    if (high <= low) return false;
    if (start === end) return start >= low && start < high;
    const a = (low - start) / (end - start);
    const b = (high - start) / (end - start);
    from = Math.max(from, Math.min(a, b));
    to = Math.min(to, Math.max(a, b));
    return from <= to;
  }
  const { rect, clip } = frame;
  return (
    crosses(
      input.x,
      input.to_x,
      Math.max(rect.x, clip.x),
      Math.min(rect.x + rect.width, clip.x + clip.width),
    ) &&
    crosses(
      input.y,
      input.to_y,
      Math.max(rect.y, clip.y),
      Math.min(rect.y + rect.height, clip.y + clip.height),
    )
  );
}

function rectanglesOverlap(a: PageRect, b: PageRect): boolean {
  return (
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height
  );
}

async function readPdfDocument(
  tab: number,
  frame: Frame,
  mode: 'image' | 'text',
  query: string | null,
) {
  const target = { tabId: tab, documentIds: [frame.documentId] };
  await requireDocumentAccess(tab, frame.documentId);
  await inject(tab, () =>
    chrome.scripting.executeScript({ target, files: ['dom-capture/pdf.js'] }),
  );
  const results = await inject(tab, () =>
    chrome.scripting.executeScript({
      target,
      func: async (
        format: 'image' | 'text',
        search: string | null,
        untilMs: number,
      ) => {
        if (window.ventriloReadPdf === undefined)
          throw new Error('PDF reader unavailable.');
        return await window.ventriloReadPdf(format, search, untilMs);
      },
      args: [mode, query, injectionUntil(tab) - cleanupGraceMs],
    }),
  );
  const result = results[0];
  if (
    results.length !== 1 ||
    result?.documentId !== frame.documentId ||
    !result.result ||
    !(await documentCurrent(tab, frame))
  )
    throw new Error('Could not read the current public PDF.');
  await requireDocumentAccess(tab, frame.documentId);
  const data = result.result;
  const url = observationUrl(data.url);
  views.delete(tab);
  if ('text' in data) {
    return {
      page: pageTextSchema.parse({
        mode: 'text',
        url,
        title: 'Read-only PDF text (separate fetch)',
        text: data.text,
        scope: 'loaded_top_document',
        limited_by: data.complete ? 'none' : 'characters',
        omitted_subtrees: {
          hidden: 0,
          chrome: 0,
          embedded_documents: 0,
          graphics: 0,
        },
      }),
    };
  }
  // A rendered page is read-only. Never bind its pixels to the browser viewer.
  const page = pageViewSchema.parse({
    mode: 'image',
    view: readOnlyPdfView,
    url,
    title:
      'Read-only PDF (separate fetch), page ' +
      String(data.pageNumber) +
      ' of ' +
      String(data.total),
    settling: 'settled',
    png: data.png,
  });
  const coverage = {
    searched_documents: 1,
    unavailable_frames: 0,
    first_unavailable_reason: null,
    scope_complete: !data.found && data.complete,
    reveal_error: null,
  };
  const find: FindSummary = data.found
    ? { ...coverage, found: true, visibility: 'in_view' }
    : { ...coverage, found: false, visibility: null };
  return { page, find };
}

export async function seePage(
  input: SeePageInput,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
): Promise<SeePageResult> {
  return exclusively(
    input.tab,
    signal,
    async () => {
      onAdmitted?.(input.tab);
      try {
        if (input.mode === 'text') return await extractText(input.tab);
        return await capture(input.tab);
      } catch (cause) {
        throw failure(
          cause instanceof Error ? cause.message : String(cause),
          'page-capture-failed',
          'not-attempted',
          cause,
        );
      }
    },
    undefined,
    overlay,
  );
}

export async function openObservedLink(
  tab: number,
  linkRef: string,
  openTab: OpenTab,
  signal?: AbortSignal,
): Promise<number> {
  return exclusively(tab, signal, async () => {
    const frame = await readFrame(tab, 0);
    const outcome = await sourceCommand(
      tab,
      frame,
      {
        type: 'resolve-observed-link',
        ref: linkRef,
      },
      { immediate: false },
    );
    const current = await readFrame(tab, 0);
    if (
      outcome.type !== 'observed-link' ||
      typeof outcome.href !== 'string' ||
      current.documentId !== frame.documentId
    )
      throw failure(
        'This protected link is stale. Read the source tab again.',
        'stale-link',
        'not-attempted',
      );
    requireDispatch(tab);
    try {
      return await openTab({ tab, url: outcome.href });
    } catch (cause) {
      if (
        cause instanceof BrowserOperationError &&
        cause.failure.code === 'page-private'
      )
        throw cause;
      // Chrome error text can contain the address. Dispatch may have happened.
      throw failure(
        'Chrome did not confirm opening the protected link. Inspect tabs before retrying.',
        'open-link-unknown',
        'unknown',
      );
    }
  });
}

export async function click(
  input: ClickInput,
  openTab?: OpenTab,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
): Promise<ActionPageResult> {
  return act(
    { ...input, operation: 'click' },
    openTab,
    signal,
    onAdmitted,
    overlay,
  );
}
export function navigateTab(
  input: NavigateTabInput,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
  options?: NavigateLinkOptions,
): Promise<NavigateTabResult> {
  return exclusively(
    input.tab,
    signal,
    async () => {
      onAdmitted?.(input.tab);
      const navigated = await navigateLink(
        input,
        () => {
          views.delete(input.tab);
        },
        signal,
        options,
      );
      admitLiveOverlay(input.tab, overlay);
      return navigated;
    },
    undefined,
    overlay,
  );
}
interface PreparedReload {
  readonly previousDocumentId: string | null;
  readonly wasUnloaded: boolean;
}
async function prepareTabReload(tab: number): Promise<PreparedReload> {
  requireDispatch(tab);
  const source = await chrome.tabs.get(tab);
  if (source.incognito)
    throw new Error('Reload requires a non-incognito HTTP(S) tab.');
  assertHttpTabUrl(
    source,
    'The tab has no committed URL available for reload.',
  );
  if (!source.discarded && !source.frozen) {
    const previous = await readFrame(tab, 0, { source });
    return {
      previousDocumentId: previous.documentId,
      wasUnloaded: false,
    };
  }
  let previousDocumentId: string | null = null;
  if (!source.discarded) {
    const priorFrame = await answeredBy(
      chrome.webNavigation.getFrame({ tabId: tab, frameId: 0 }),
      Math.min(injectionUntil(tab), Date.now() + frameAnswerMs),
      () => new FrameUnanswered('The frozen top frame did not answer.'),
    ).catch(() => null);
    requireDispatch(tab);
    if (tabExcluded(source))
      throw failure(excludedPageMessage, 'page-private', 'not-attempted');
    if (priorFrame != null) {
      if (excludedPage(priorFrame.url))
        throw failure(excludedPageMessage, 'page-private', 'not-attempted');
      previousDocumentId = priorFrame.documentId;
    }
  }
  return {
    previousDocumentId,
    wasUnloaded: source.discarded || source.status === 'unloaded',
  };
}
export async function reloadTab(
  input: ReloadTabInput,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
): Promise<PageView> {
  return exclusively(
    input.tab,
    signal,
    async () => {
      onAdmitted?.(input.tab);
      let status: NonNullable<BrowserFailure['action']>['status'] =
        'not-attempted';
      let capturing = false;
      try {
        const prepared = await prepareTabReload(input.tab);
        const completed = Promise.withResolvers<undefined>();
        const deadline = Promise.withResolvers<never>();
        let loading = false;
        function onUpdated(
          tab: number,
          change: chrome.tabs.OnUpdatedInfo,
        ): void {
          if (tab !== input.tab) return;
          if (change.status === 'loading') loading = true;
          if ((loading || prepared.wasUnloaded) && change.status === 'complete')
            completed.resolve(undefined);
        }
        function onRemoved(tab: number): void {
          if (tab === input.tab)
            completed.reject(new Error('The tab closed during reload.'));
        }
        function onAbort(): void {
          completed.reject(
            new Error('The browser connection ended during reload.'),
          );
        }
        const timer = setTimeout(() => {
          deadline.reject(
            new Error('The tab did not complete reload within 20 seconds.'),
          );
        }, 20_000);
        try {
          chrome.tabs.onUpdated.addListener(onUpdated);
          chrome.tabs.onRemoved.addListener(onRemoved);
          signal?.addEventListener('abort', onAbort, { once: true });
          requireDispatch(input.tab);
          views.delete(input.tab);
          status = 'unknown';
          await Promise.race([
            Promise.all([
              chrome.tabs.reload(input.tab, { bypassCache: false }).then(() => {
                status = 'succeeded';
              }),
              completed.promise,
            ]),
            deadline.promise,
          ]);
        } finally {
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(onUpdated);
          chrome.tabs.onRemoved.removeListener(onRemoved);
          signal?.removeEventListener('abort', onAbort);
        }
        // The reload wait has its own deadline; reading the new document starts a phase.
        createCaptureBudget(input.tab);
        const current = await readFrame(input.tab, 0, {
          allowReloadHint: false,
        });
        if (
          prepared.previousDocumentId !== null &&
          current.documentId === prepared.previousDocumentId
        )
          throw new Error(
            'Reload was requested, but a new top document was not observed.',
          );
        admitLiveOverlay(input.tab, overlay);
        capturing = true;
        return await capture(input.tab);
      } catch (cause) {
        if (
          cause instanceof BrowserOperationError &&
          cause.failure.code === 'page-private'
        )
          throw failure(cause.message, 'page-private', status, cause);
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw failure(
          capturing
            ? `The tab reloaded, but capturing its resulting page failed: ${detail}`
            : detail,
          capturing ? 'page-capture-failed' : 'tab-reload-failed',
          status,
          cause,
        );
      }
    },
    undefined,
    overlay,
  );
}
export async function drag(
  input: DragInput,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
): Promise<PageView> {
  const page = await act(
    { ...input, operation: 'drag' },
    undefined,
    signal,
    onAdmitted,
    overlay,
  );
  if (page.mode !== 'image')
    throw new Error('Drag expected an image page view.');
  return page;
}
export async function scroll(
  input: ScrollInput,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
): Promise<PageView> {
  const page = await act(
    { ...input, operation: 'scroll' },
    undefined,
    signal,
    onAdmitted,
    overlay,
  );
  if (page.mode !== 'image')
    throw new Error('Scroll expected an image page view.');
  return page;
}
const videoSeekMaxMs = 5_000;
export async function seekVideo(
  input: SeekVideoInput,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
): Promise<SeekVideoResult> {
  const guardStarted = performance.now();
  const view = currentView(input.view);
  return exclusively(
    view.tab,
    signal,
    async () => {
      onAdmitted?.(view.tab);
      views.delete(view.tab);
      let status: NonNullable<BrowserFailure['action']>['status'] =
        'not-attempted';
      let soughtSummary: {
        readonly current_time: number;
        readonly duration: number;
      } | null = null;
      try {
        const budget = createCaptureBudget(view.tab);
        const point = await validatedVideoPoint(view, input.x, input.y, {
          settleMs: 100,
          rejectOpaqueCover: true,
        });
        requireCaptureBudget(budget);
        void moveLiveTabCursor(
          view.tab,
          view.source.frame.documentId,
          [{ x: input.x, y: input.y }],
          overlay?.thread,
        );
        const guardMs = performance.now() - guardStarted;
        const inputStarted = performance.now();
        const untilMs = Math.min(
          injectionUntil(view.tab),
          Date.now() + videoSeekMaxMs,
        );
        status = 'unknown';
        const sought = await sourceCommand(
          view.tab,
          point.source.frame,
          {
            type: 'seek-video',
            captureId: point.source.captureId,
            elementId: point.elementId,
            x: point.x,
            y: point.y,
            seconds: input.seconds,
            untilMs,
          },
          { untilMs: untilMs + cleanupGraceMs },
        );
        if (sought.type !== 'sought-video')
          throw new Error('The page returned no video seek result.');
        soughtSummary = {
          current_time: sought.currentTime,
          duration: sought.duration,
        };
        status = 'succeeded';
        const inputMs = performance.now() - inputStarted;
        requireConnection(signal);
        const page = await capture(view.tab, budget);
        return {
          page: {
            ...page,
            timings: { ...page.timings, guardMs, inputMs },
          },
          video: soughtSummary,
        };
      } catch (cause) {
        const action =
          cause instanceof BrowserOperationError ? cause.failure.action : null;
        let inputStatus = action?.status ?? status;
        if (soughtSummary !== null) inputStatus = 'succeeded';
        const message = cause instanceof Error ? cause.message : String(cause);
        const operationCode =
          cause instanceof BrowserOperationError
            ? cause.failure.code
            : 'page-operation-failed';
        const achieved =
          soughtSummary === null
            ? ''
            : ` (${String(soughtSummary.current_time)}s / ${String(soughtSummary.duration)}s)`;
        throw failure(
          soughtSummary !== null
            ? `Video seek succeeded${achieved}, but capturing the resulting page failed: ${message}`
            : message,
          soughtSummary !== null ? 'page-capture-failed' : operationCode,
          inputStatus,
          cause,
        );
      }
    },
    undefined,
    overlay,
  );
}
const videoInspectMaxMs = 4_000;
const videoSampleMaxMs = 13_000;
async function requireRoutedDocumentAccess(
  tab: number,
  point: RoutedPoint,
  inputStatus: NonNullable<BrowserFailure['action']>['status'],
): Promise<void> {
  const documentIds = [
    ...point.parents.map((parent) => parent.source.frame.documentId),
    point.source.frame.documentId,
  ];
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId: tab });
    if (frames === null)
      throw new Error(
        'Chrome could not confirm the document for page exclusions.',
      );
    const byDocument = new Map(
      frames.map((frame) => [frame.documentId, frame] as const),
    );
    for (const documentId of documentIds) {
      const frame = byDocument.get(documentId);
      if (
        frame?.documentId !== documentId ||
        frame.documentLifecycle !== 'active'
      )
        throw new Error(
          'Chrome could not confirm the document for page exclusions.',
        );
      if (excludedPage(frame.url))
        throw failure(excludedPageMessage, 'page-private', 'not-attempted');
    }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new BrowserOperationError(
      message,
      browserFailure('observation', 'page-private', cause, {
        status: inputStatus,
        result: null,
      }),
      { cause },
    );
  }
}
export async function inspectVideo(
  input: InspectVideoInput,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
): Promise<InspectVideoResult> {
  const view = currentView(input.view);
  return exclusively(
    view.tab,
    signal,
    async () => {
      onAdmitted?.(view.tab);
      const budget = createCaptureBudget(view.tab);
      const point = await validatedVideoPoint(view, input.x, input.y, {
        settleMs: 0,
        rejectOpaqueCover: false,
      });
      requireCaptureBudget(budget);
      const untilMs = Math.min(
        injectionUntil(view.tab),
        Date.now() + videoInspectMaxMs,
      );
      const urlCheckGrant = grantUrlExclusionChecks(
        view.tab,
        point.source.frame.documentId,
        untilMs,
        excludedPage,
      );
      let inspected: Exclude<PageResult, { type: 'error' }>;
      try {
        inspected = await sourceCommand(
          view.tab,
          point.source.frame,
          {
            type: 'inspect-video',
            captureId: point.source.captureId,
            elementId: point.elementId,
            x: point.x,
            y: point.y,
            track: input.track,
            start: input.start,
            end: input.end,
            maxCues: input.max_cues ?? VIDEO_DEFAULT_MAX_CUES,
            maxChars: input.max_chars ?? VIDEO_DEFAULT_MAX_CHARS,
            untilMs,
            urlCheckNonce: urlCheckGrant.nonce,
          },
          { untilMs: untilMs + cleanupGraceMs },
        );
      } finally {
        urlCheckGrant.revoke();
      }
      if (inspected.type !== 'inspected-video')
        throw new Error('The page returned no video inspection result.');
      requireConnection(signal);
      await requireRoutedDocumentAccess(view.tab, point, 'not-attempted');
      return inspected.result;
    },
    undefined,
    overlay,
  );
}
export async function sampleVideo(
  input: SampleVideoInput,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
): Promise<SampleVideoResult> {
  const view = currentView(input.view);
  const source = input.source ?? 'frames';
  const restoreTime = input.restore_time ?? true;
  return exclusively(
    view.tab,
    signal,
    async () => {
      onAdmitted?.(view.tab);
      const budget = createCaptureBudget(view.tab);
      const point = await validatedVideoPoint(view, input.x, input.y, {
        settleMs: 0,
        rejectOpaqueCover: source === 'frames',
      });
      requireCaptureBudget(budget);
      const injectionDeadline = injectionUntil(view.tab);
      const untilMs = Math.min(
        injectionDeadline - cleanupGraceMs,
        Date.now() + videoSampleMaxMs,
      );
      const urlCheckGrant = grantUrlExclusionChecks(
        view.tab,
        point.source.frame.documentId,
        untilMs,
        excludedPage,
      );
      let sampled: Exclude<PageResult, { type: 'error' }>;
      try {
        sampled = await sourceCommand(
          view.tab,
          point.source.frame,
          {
            type: 'sample-video',
            captureId: point.source.captureId,
            elementId: point.elementId,
            x: point.x,
            y: point.y,
            source,
            timestamps: input.timestamps,
            start: input.start,
            end: input.end,
            count: input.count,
            maxWidth: input.max_width ?? VIDEO_DEFAULT_MAX_WIDTH,
            restoreTime,
            untilMs,
            urlCheckNonce: urlCheckGrant.nonce,
          },
          { untilMs: injectionDeadline },
        );
      } catch (cause) {
        if (source === 'frames') {
          const status =
            cause instanceof BrowserOperationError
              ? cause.failure.action?.status
              : undefined;
          if (status !== 'not-attempted') views.delete(view.tab);
        }
        throw cause;
      } finally {
        urlCheckGrant.revoke();
      }
      if (sampled.type !== 'sampled-video') {
        if (source === 'frames') views.delete(view.tab);
        throw new Error('The page returned no video sample result.');
      }
      if (sampled.viewInvalidated) views.delete(view.tab);
      requireConnection(signal);
      let inputStatus: NonNullable<BrowserFailure['action']>['status'] =
        'unknown';
      if (sampled.result.input === 'not_sent') inputStatus = 'not-attempted';
      else if (sampled.result.input === 'sent') inputStatus = 'succeeded';
      try {
        await requireRoutedDocumentAccess(view.tab, point, inputStatus);
      } catch (cause) {
        if (inputStatus !== 'not-attempted') views.delete(view.tab);
        throw cause;
      }
      return sampled.result;
    },
    undefined,
    overlay,
  );
}
export async function write(
  input: WriteInput,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
): Promise<ActionPageResult> {
  requireDeliverableText(input.text);
  return act(
    { ...input, operation: 'write' },
    undefined,
    signal,
    onAdmitted,
    overlay,
  );
}
export async function pressKey(
  input: PressKeyInput,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
): Promise<ActionPageResult> {
  return act(
    { ...input, operation: 'press_key' },
    undefined,
    signal,
    onAdmitted,
    overlay,
  );
}
export async function uploadFile(
  input: PreparedUploadFileInput,
  signal?: AbortSignal,
  onAdmitted?: (tab: number) => void,
  overlay?: LiveOverlayAdmission,
): Promise<PageView> {
  requireConnection(signal);
  try {
    const receipt = await checksumFileBytes(input.file);
    if (
      receipt.sha256 !== input.sha256 ||
      receipt.size_bytes !== input.size_bytes
    )
      throw new Error(
        'The received attachment does not match its source checksum and byte count.',
      );
  } catch (cause) {
    throw failure(
      'File validation failed before browser input.',
      'invalid-file-bytes',
      'not-attempted',
      cause,
    );
  }
  const page = await act(
    { ...input, operation: 'upload_file' },
    undefined,
    signal,
    onAdmitted,
    overlay,
  );
  if (page.mode !== 'image')
    throw new Error('Upload expected an image page view.');
  return page;
}
