// Service-worker orchestration for the subtle live indicator and persistent
// Ventrilo cursor on controlled tabs. Every overlay operation is isolated so
// injection or cleanup failures never delay or fail a browser tool command.

import type { Point } from '../agent-pointer.ts';
import {
  currentExclusionPolicy,
  excludedPage,
  isPrivateEntry,
  tabExcluded,
} from '../page-privacy.ts';
import { contentRuntimeBuild } from './build.ts';
import {
  liveOverlayStopRequestSchema,
  liveOverlayStopResponseSchema,
  type LiveOverlayCommand,
  type LiveOverlayStopResponse,
} from './messages.ts';

/** Matches Monitor's Live -> Idle threshold (5 minutes without activity). */
export const LIVE_OVERLAY_IDLE_MS = 5 * 60_000;

const OVERLAY_SESSION_KEY = 'ventrilo-live-overlay-tabs-v1';
const OVERLAY_DEFERRED_CLEARS_KEY = 'ventrilo-live-overlay-deferred-clears-v1';
const OVERLAY_COMMAND_TIMEOUT_MS = 2_000;
const MAX_TRACKED_TABS = 128;
const MAX_DEFERRED_CLEARS = MAX_TRACKED_TABS * 2;
const DEFAULT_LABEL = 'Working';
const THREAD_PATTERN = /^[a-f0-9]{32}$/u;

interface TrackedTab {
  readonly label: string;
  readonly thread: string;
  readonly token: string;
  readonly updatedAt: number;
}

interface PendingOpenedTab {
  readonly label: string;
  readonly thread: string;
  readonly token: string;
  readonly updatedAt: number;
  readonly epoch: number;
}

type ProbeOutcome = 'applied' | 'unsupported' | 'missing';
type UpdateOutcome = 'applied' | 'unsupported' | 'ineligible';

const tracked = new Map<number, TrackedTab>();
const pendingOpened = new Map<number, PendingOpenedTab>();
const deferredClears = new Set<number>();
const pendingStopTabs = new Set<number>();
const queues = new Map<number, Promise<void>>();
const forgottenBeforeHydration = new Set<number>();
let sessionEpoch = 0;
let hydration: Promise<void> | null = null;
let hydrated = false;
let dirtyBeforeHydration = false;
let listenersRegistered = false;
let resumeListenersAttached = false;
export type StopTaskResult =
  | { readonly status: 'stopped'; readonly threads: readonly string[] }
  | { readonly status: 'unavailable' };

let onStopTaskHandler:
  ((thread: string) => Promise<StopTaskResult>) | undefined;

const onDeferredTabUpdated = (
  tabId: number,
  changeInfo: { readonly frozen?: boolean },
): void => {
  if (changeInfo.frozen === false) flushDeferredClear(tabId);
};

const onDeferredTabActivated = ({
  tabId,
}: {
  readonly tabId: number;
}): void => {
  flushDeferredClear(tabId);
};

function syncResumeListeners(): void {
  if (deferredClears.size > 0 && !resumeListenersAttached) {
    resumeListenersAttached = true;
    chrome.tabs.onUpdated.addListener(onDeferredTabUpdated);
    chrome.tabs.onActivated.addListener(onDeferredTabActivated);
  } else if (deferredClears.size === 0 && resumeListenersAttached) {
    resumeListenersAttached = false;
    chrome.tabs.onUpdated.removeListener(onDeferredTabUpdated);
    chrome.tabs.onActivated.removeListener(onDeferredTabActivated);
  }
}

function persistState(): void {
  if (!hydrated) {
    dirtyBeforeHydration = true;
    return;
  }
  const now = Date.now();
  const entries: {
    readonly tab: number;
    readonly label: string;
    readonly thread: string;
    readonly token: string;
    readonly updatedAt: number;
  }[] = [];
  for (const [tab, state] of tracked) {
    if (now - state.updatedAt >= LIVE_OVERLAY_IDLE_MS) {
      tracked.delete(tab);
      continue;
    }
    entries.push({
      tab,
      label: state.label,
      thread: state.thread,
      token: state.token,
      updatedAt: state.updatedAt,
    });
  }
  const clears = Array.from(deferredClears);
  const write =
    entries.length === 0 && clears.length === 0
      ? chrome.storage.session.remove([
          OVERLAY_SESSION_KEY,
          OVERLAY_DEFERRED_CLEARS_KEY,
        ])
      : chrome.storage.session.set({
          [OVERLAY_SESSION_KEY]: entries,
          [OVERLAY_DEFERRED_CLEARS_KEY]: clears,
        });
  void write.catch((cause: unknown) => {
    console.warn('Could not persist controlled-tab overlay state.', cause);
  });
}

function hasOverlayBudget(tabId: number): boolean {
  return (
    tracked.has(tabId) ||
    deferredClears.has(tabId) ||
    tracked.size + deferredClears.size < MAX_DEFERRED_CLEARS
  );
}

function addDeferredClear(tab: number): boolean {
  if (deferredClears.has(tab)) return false;
  if (deferredClears.size >= MAX_DEFERRED_CLEARS) return false;
  deferredClears.add(tab);
  return true;
}

function clearDeferredTab(tab: number): void {
  if (!deferredClears.delete(tab)) return;
  syncResumeListeners();
  persistState();
}

function httpUrl(value: string | undefined): value is string {
  if (value === undefined || value === '') return false;
  const parsed = URL.parse(value);
  return (
    parsed !== null &&
    (parsed.protocol === 'http:' || parsed.protocol === 'https:')
  );
}

function withinTimeout<T>(work: Promise<T>, durationMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error('The live tab overlay update timed out.'));
      }, durationMs);
    }),
  ]).finally(() => {
    clearTimeout(timer);
  });
}

function resolveTabToken(tab: number, thread: string): string {
  const existing = tracked.get(tab);
  if (existing?.thread === thread) return existing.token;
  const pending = pendingOpened.get(tab);
  if (pending?.thread === thread) return pending.token;
  return crypto.randomUUID();
}

function hydrateEntries(raw: unknown): void {
  if (!Array.isArray(raw)) return;
  const now = Date.now();
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue;
    const tab: unknown = Reflect.get(entry, 'tab');
    const label: unknown = Reflect.get(entry, 'label');
    const thread: unknown = Reflect.get(entry, 'thread');
    const token: unknown = Reflect.get(entry, 'token');
    const updatedAt: unknown = Reflect.get(entry, 'updatedAt');
    if (
      typeof tab !== 'number' ||
      !Number.isInteger(tab) ||
      tab < 0 ||
      typeof thread !== 'string' ||
      !THREAD_PATTERN.test(thread) ||
      typeof token !== 'string' ||
      token.length === 0 ||
      token.length > 128 ||
      typeof updatedAt !== 'number' ||
      now - updatedAt >= LIVE_OVERLAY_IDLE_MS
    )
      continue;
    if (
      forgottenBeforeHydration.has(tab) ||
      tracked.has(tab) ||
      tracked.size >= MAX_TRACKED_TABS
    )
      continue;
    const resolvedLabel =
      typeof label === 'string' && label.trim() !== ''
        ? label.trim()
        : DEFAULT_LABEL;
    tracked.set(tab, { label: resolvedLabel, thread, token, updatedAt });
  }
}

function hydrateDeferredClears(
  raw: unknown,
  activeBeforeHydration: ReadonlySet<number>,
): void {
  if (!Array.isArray(raw)) return;
  let droppedStaleTracked = false;
  for (const entry of raw) {
    if (
      typeof entry !== 'number' ||
      !Number.isInteger(entry) ||
      entry < 0 ||
      forgottenBeforeHydration.has(entry) ||
      activeBeforeHydration.has(entry) ||
      deferredClears.size >= MAX_DEFERRED_CLEARS
    )
      continue;
    // Pending teardown takes precedence over a stale tracked entry from storage.
    if (tracked.delete(entry)) droppedStaleTracked = true;
    deferredClears.add(entry);
  }
  if (droppedStaleTracked) dirtyBeforeHydration = true;
  syncResumeListeners();
  for (const tab of Array.from(deferredClears)) flushDeferredClear(tab);
}

async function loadJournal(): Promise<void> {
  try {
    const stored = await chrome.storage.session.get([
      OVERLAY_SESSION_KEY,
      OVERLAY_DEFERRED_CLEARS_KEY,
    ]);
    const activeBeforeHydration = new Set(tracked.keys());
    hydrateEntries(stored[OVERLAY_SESSION_KEY]);
    hydrateDeferredClears(
      stored[OVERLAY_DEFERRED_CLEARS_KEY],
      activeBeforeHydration,
    );
  } catch (cause) {
    console.warn('Could not read controlled-tab overlay state.', cause);
  }
  hydrated = true;
  forgottenBeforeHydration.clear();
  if (dirtyBeforeHydration) {
    dirtyBeforeHydration = false;
    persistState();
  }
}

function ensureHydrated(): Promise<void> {
  if (hydrated) return Promise.resolve();
  hydration ??= loadJournal();
  return hydration;
}

function recordTracked(
  tab: number,
  label: string,
  thread: string,
  token: string,
  updatedAt = Date.now(),
): void {
  deferredClears.delete(tab);
  tracked.delete(tab);
  let evicted: number | undefined;
  if (tracked.size >= MAX_TRACKED_TABS) {
    const oldest = tracked.keys().next();
    if (!oldest.done) {
      evicted = oldest.value;
      tracked.delete(evicted);
      addDeferredClear(evicted);
    }
  }
  tracked.set(tab, { label, thread, token, updatedAt });
  syncResumeListeners();
  persistState();
  if (evicted !== undefined) {
    const evictedTab = evicted;
    void enqueue(evictedTab, async () => {
      if (tracked.has(evictedTab)) return;
      await sendClear(evictedTab);
    });
  }
}

function recordPendingOpened(
  tab: number,
  label: string,
  thread: string,
  token: string,
  epoch: number,
): void {
  pendingOpened.delete(tab);
  if (pendingOpened.size >= MAX_TRACKED_TABS) {
    const oldest = pendingOpened.keys().next();
    if (!oldest.done) pendingOpened.delete(oldest.value);
  }
  pendingOpened.set(tab, {
    label,
    thread,
    token,
    updatedAt: Date.now(),
    epoch,
  });
}

function recordDeferredClear(tab: number): void {
  if (!addDeferredClear(tab)) return;
  syncResumeListeners();
  persistState();
}

function dropTrackedForClear(tab: number): void {
  tracked.delete(tab);
  addDeferredClear(tab);
  syncResumeListeners();
  persistState();
}

function enqueue(tab: number, work: () => Promise<void>): Promise<void> {
  const previous = queues.get(tab) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(work)
    .catch((cause: unknown) => {
      console.warn('Could not update the live tab overlay.', { tab, cause });
    });
  queues.set(tab, next);
  void next.finally(() => {
    if (queues.get(tab) === next) queues.delete(tab);
  });
  return next;
}

// Serialized into the top document's ISOLATED world. Must stay self-contained.
function applyInstalledOverlay(
  command: LiveOverlayCommand,
  build: string,
): ProbeOutcome {
  if (
    !Object.hasOwn(window, 'ventriloLiveOverlayBuild') ||
    window.ventriloLiveOverlayBuild !== build
  )
    return 'missing';
  const controller = Object.hasOwn(window, 'ventriloLiveOverlay')
    ? window.ventriloLiveOverlay
    : undefined;
  if (typeof controller?.apply !== 'function') return 'missing';
  const outcome = controller.apply(command, build);
  return outcome === 'stale' ? 'missing' : outcome;
}

// Serialized into the top document's ISOLATED world to tear down an already
// installed overlay without injecting the overlay bundle.
function clearInstalledOverlay(): void {
  const controller = Object.hasOwn(window, 'ventriloLiveOverlay')
    ? window.ventriloLiveOverlay
    : undefined;
  if (typeof controller?.dispose === 'function') controller.dispose();
}

async function eligibleDocument(tabId: number): Promise<string | null> {
  if (currentExclusionPolicy() === null) return null;
  const tab = await chrome.tabs.get(tabId);
  if (tab.incognito || tab.discarded || tab.frozen) return null;
  if (!httpUrl(tab.url) || tabExcluded(tab)) return null;
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
  if (
    frame?.documentLifecycle !== 'active' ||
    !httpUrl(frame.url) ||
    excludedPage(frame.url)
  )
    return null;
  return frame.documentId;
}

async function sendUpdate(
  tabId: number,
  command: LiveOverlayCommand,
  onDispatch: () => void,
  expectedDocumentId?: string,
): Promise<UpdateOutcome> {
  if (!hasOverlayBudget(tabId)) return 'ineligible';
  const documentId = await eligibleDocument(tabId);
  if (documentId === null) return 'ineligible';
  if (expectedDocumentId !== undefined && documentId !== expectedDocumentId)
    return 'ineligible';
  // Mark the tab tracked before dispatching executeScript so even a timed-out
  // injection that Chrome finishes later stays covered by teardown sweeps.
  onDispatch();
  const target = { tabId, documentIds: [documentId] };
  const applied = await withinTimeout(
    chrome.scripting.executeScript({
      injectImmediately: true,
      target,
      func: applyInstalledOverlay,
      args: [command, contentRuntimeBuild],
    }),
    OVERLAY_COMMAND_TIMEOUT_MS,
  );
  if (applied[0]?.documentId !== documentId) return 'ineligible';
  if (applied[0].result === 'applied') return 'applied';
  if (applied[0].result === 'unsupported') return 'unsupported';
  if ((await eligibleDocument(tabId)) !== documentId) return 'ineligible';
  await withinTimeout(
    chrome.scripting.executeScript({
      injectImmediately: true,
      target,
      files: ['dom-capture/live-overlay-page.js'],
    }),
    OVERLAY_COMMAND_TIMEOUT_MS,
  );
  const installed = await withinTimeout(
    chrome.scripting.executeScript({
      injectImmediately: true,
      target,
      func: applyInstalledOverlay,
      args: [command, contentRuntimeBuild],
    }),
    OVERLAY_COMMAND_TIMEOUT_MS,
  );
  if (installed[0]?.documentId !== documentId) return 'ineligible';
  if (installed[0].result === 'applied') return 'applied';
  if (installed[0].result === 'unsupported') return 'unsupported';
  return 'ineligible';
}

async function sendClear(tabId: number): Promise<void> {
  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    clearDeferredTab(tabId);
    return;
  }
  if (tab.incognito || tab.discarded || !httpUrl(tab.url)) {
    clearDeferredTab(tabId);
    return;
  }
  if (tab.frozen) {
    // A frozen tab cannot execute scripts yet; finish teardown when it resumes.
    recordDeferredClear(tabId);
    return;
  }
  // Retain pending teardown in session storage until Chrome confirms removal
  // so a mid-flight freeze or MV3 service-worker restart still clears the pill.
  recordDeferredClear(tabId);
  try {
    await withinTimeout(
      chrome.scripting.executeScript({
        injectImmediately: true,
        target: { tabId, frameIds: [0] },
        func: clearInstalledOverlay,
      }),
      OVERLAY_COMMAND_TIMEOUT_MS,
    );
  } catch (cause) {
    try {
      const latest = await chrome.tabs.get(tabId);
      if (latest.incognito || latest.discarded || !httpUrl(latest.url))
        clearDeferredTab(tabId);
    } catch {
      clearDeferredTab(tabId);
    }
    throw cause;
  }
  clearDeferredTab(tabId);
}

/**
 * After an overlay update finishes or times out, verify neither a disconnect
 * nor an exclusion-policy update invalidated it while in flight.
 */
async function finalizeAuthorizedUpdate(
  tabId: number,
  epoch: number,
  policyRevision: number | undefined,
  label: string,
  thread: string,
  token: string,
  outcome: UpdateOutcome | 'failed',
  updatedAt?: number,
): Promise<void> {
  const currentRevision = currentExclusionPolicy()?.revision;
  const stillAuthorized =
    epoch === sessionEpoch &&
    currentRevision !== undefined &&
    (currentRevision === policyRevision ||
      (await eligibleDocument(tabId)) !== null);
  if (!stillAuthorized) {
    // Preserve a pill with an in-flight Stop across disconnect so it can surface
    // failure or dispose on confirmation; still clear immediately on exclusion.
    const disconnected =
      epoch !== sessionEpoch || currentRevision === undefined;
    const shouldClear = !disconnected || !pendingStopTabs.has(tabId);
    if (shouldClear) {
      dropTrackedForClear(tabId);
      await sendClear(tabId);
    } else if (tracked.delete(tabId)) {
      persistState();
    }
    return;
  }
  if (outcome === 'unsupported') {
    if (tracked.delete(tabId)) persistState();
    return;
  }
  if (outcome === 'applied') {
    if (await isPrivateEntry(tabId)) {
      dropTrackedForClear(tabId);
      await sendClear(tabId);
      return;
    }
    recordTracked(tabId, label, thread, token, updatedAt);
  }
}

async function runAuthorizedUpdate(input: {
  readonly tabId: number;
  readonly epoch: number;
  readonly policyRevision: number;
  readonly label: string;
  readonly thread: string;
  readonly token: string;
  readonly command: LiveOverlayCommand;
  readonly expectedDocumentId?: string;
  readonly updatedAt?: number;
}): Promise<UpdateOutcome> {
  const dispatch = { started: false };
  try {
    const outcome = await sendUpdate(
      input.tabId,
      input.command,
      () => {
        dispatch.started = true;
        recordTracked(
          input.tabId,
          input.label,
          input.thread,
          input.token,
          input.updatedAt,
        );
      },
      input.expectedDocumentId,
    );
    if (dispatch.started)
      await finalizeAuthorizedUpdate(
        input.tabId,
        input.epoch,
        input.policyRevision,
        input.label,
        input.thread,
        input.token,
        outcome,
        input.updatedAt,
      );
    return outcome;
  } catch (cause) {
    if (dispatch.started)
      await finalizeAuthorizedUpdate(
        input.tabId,
        input.epoch,
        input.policyRevision,
        input.label,
        input.thread,
        input.token,
        'failed',
        input.updatedAt,
      );
    throw cause;
  }
}

function restoreAfterNavigation(
  tabId: number,
  documentId: string,
  url: string,
): void {
  if (
    hydrated &&
    !tracked.has(tabId) &&
    !pendingOpened.has(tabId) &&
    !queues.has(tabId)
  )
    return;
  const epoch = sessionEpoch;
  void enqueue(tabId, async () => {
    await ensureHydrated();
    if (epoch !== sessionEpoch) return;
    const pending = pendingOpened.get(tabId);
    const existing = tracked.get(tabId);
    const state = existing ?? (pending?.epoch === epoch ? pending : undefined);
    if (state === undefined) return;
    const remainingMs = LIVE_OVERLAY_IDLE_MS - (Date.now() - state.updatedAt);
    const policy = currentExclusionPolicy();
    if (
      remainingMs <= 0 ||
      policy === null ||
      !httpUrl(url) ||
      excludedPage(url) ||
      (await isPrivateEntry(tabId))
    ) {
      pendingOpened.delete(tabId);
      if (tracked.delete(tabId)) persistState();
      return;
    }
    const outcome = await runAuthorizedUpdate({
      tabId,
      epoch,
      policyRevision: policy.revision,
      label: state.label,
      thread: state.thread,
      token: state.token,
      command: { label: state.label, token: state.token, idleMs: remainingMs },
      expectedDocumentId: documentId,
      updatedAt: state.updatedAt,
    });
    // Preserve pendingOpened when a newer commit superseded this documentId so
    // the queued commit for the final destination still mounts the overlay.
    if (outcome === 'applied' || outcome === 'unsupported')
      pendingOpened.delete(tabId);
  });
}

function recheckSameDocumentNavigation(tabId: number, url: string): void {
  if (hydrated && !tracked.has(tabId) && !queues.has(tabId)) return;
  void enqueue(tabId, async () => {
    await ensureHydrated();
    const state = tracked.get(tabId);
    if (state === undefined) return;
    const expired = Date.now() - state.updatedAt >= LIVE_OVERLAY_IDLE_MS;
    if (
      expired ||
      currentExclusionPolicy() === null ||
      !httpUrl(url) ||
      excludedPage(url)
    ) {
      dropTrackedForClear(tabId);
      await sendClear(tabId);
    }
  });
}

function flushDeferredClear(tabId: number): void {
  if (!deferredClears.has(tabId)) return;
  void enqueue(tabId, async () => {
    if (!deferredClears.has(tabId) || tracked.has(tabId)) return;
    await sendClear(tabId);
  });
}

export interface LiveOverlayUpdate {
  readonly tab: number;
  readonly label?: string;
  readonly thread: string;
  readonly points?: readonly Point[];
}

export interface LiveOverlayOptions {
  readonly onStopTask?: (thread: string) => Promise<StopTaskResult>;
}

export type LiveOverlayStopSender = Pick<
  chrome.runtime.MessageSender,
  'id' | 'frameId' | 'documentId' | 'documentLifecycle'
> & {
  readonly tab?: Pick<chrome.tabs.Tab, 'id' | 'incognito'> | undefined;
};

/** Clear the live overlay on every controlled or in-flight tab belonging to any thread in `threads`. */
export async function clearLiveTabOverlaysForThreads(
  threads: ReadonlySet<string>,
): Promise<void> {
  if (threads.size === 0) return;
  await ensureHydrated();
  for (const [tab, pending] of pendingOpened)
    if (threads.has(pending.thread)) pendingOpened.delete(tab);
  const candidates = new Set<number>();
  for (const [tab, state] of tracked)
    if (threads.has(state.thread)) candidates.add(tab);
  for (const tab of queues.keys()) candidates.add(tab);
  await Promise.all(
    Array.from(candidates, (tab) =>
      enqueue(tab, async () => {
        await ensureHydrated();
        const current = tracked.get(tab);
        if (current === undefined || !threads.has(current.thread)) return;
        dropTrackedForClear(tab);
        await sendClear(tab);
      }),
    ),
  );
}

async function applyOverlayStopMessage(
  tabId: number,
  documentId: string,
  token: string,
): Promise<LiveOverlayStopResponse> {
  await ensureHydrated();
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
  if (
    frame?.documentId !== documentId ||
    frame.documentLifecycle !== 'active' ||
    !httpUrl(frame.url)
  )
    return {
      ok: false,
      error: 'The page changed before the task could be stopped.',
    };
  if (currentExclusionPolicy() === null || excludedPage(frame.url))
    return { ok: false, error: 'Ventrilo is not controlling this page.' };
  const state = tracked.get(tabId);
  if (
    state === undefined ||
    Date.now() - state.updatedAt >= LIVE_OVERLAY_IDLE_MS
  )
    return {
      ok: false,
      error: 'This tab is not currently controlled by Ventrilo.',
    };
  if (state.token !== token)
    return {
      ok: false,
      error: 'A different task is now active on this tab.',
    };
  const stopTask = onStopTaskHandler;
  if (stopTask === undefined)
    return { ok: false, error: 'Stop control is unavailable.' };
  pendingStopTabs.add(tabId);
  let outcome: StopTaskResult;
  try {
    outcome = await stopTask(state.thread);
  } finally {
    pendingStopTabs.delete(tabId);
  }
  if (outcome.status === 'unavailable')
    return {
      ok: false,
      error: 'Stop is unavailable on this server version. Use Monitor.',
      unavailable: true,
    };
  await clearLiveTabOverlaysForThreads(
    new Set<string>([state.thread, ...outcome.threads]),
  );
  return { ok: true };
}

/**
 * Validate and apply a Stop request sent from the in-tab overlay pill.
 * Returns `false` for unrelated runtime messages so other listeners run.
 */
export function handleLiveOverlayStopMessage(
  value: unknown,
  sender: LiveOverlayStopSender,
  respond: (response: LiveOverlayStopResponse) => void,
): boolean {
  const parsed = liveOverlayStopRequestSchema.safeParse(value);
  if (!parsed.success) return false;
  const tabId = sender.tab?.id;
  const documentId = sender.documentId;
  if (
    sender.id !== chrome.runtime.id ||
    sender.frameId !== 0 ||
    sender.documentLifecycle !== 'active' ||
    tabId === undefined ||
    sender.tab?.incognito !== false ||
    documentId === undefined ||
    documentId === ''
  ) {
    respond(
      liveOverlayStopResponseSchema.parse({
        ok: false,
        error: 'Stop control requires an active controlled tab.',
      }),
    );
    return false;
  }
  void applyOverlayStopMessage(tabId, documentId, parsed.data.token)
    .catch((cause: unknown) => ({
      ok: false as const,
      error:
        cause instanceof Error && cause.message.trim() !== ''
          ? cause.message
          : 'Could not stop the task.',
    }))
    .then((response) => {
      respond(liveOverlayStopResponseSchema.parse(response));
    });
  return true;
}

/**
 * Hydrate tracked controlled tabs and register top-document navigation,
 * same-document history, frozen-tab resume, and in-tab Stop listeners
 * synchronously at service-worker startup.
 */
export function initializeLiveTabOverlay(options?: LiveOverlayOptions): void {
  onStopTaskHandler = options?.onStopTask;
  void ensureHydrated();
  if (listenersRegistered) return;
  listenersRegistered = true;
  chrome.runtime.onMessage.addListener(handleLiveOverlayStopMessage);
  chrome.webNavigation.onCommitted.addListener((event) => {
    if (
      event.tabId < 0 ||
      event.frameId !== 0 ||
      event.documentLifecycle !== 'active'
    )
      return;
    restoreAfterNavigation(event.tabId, event.documentId, event.url);
  });
  const onSameDocument = (
    event: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
  ): void => {
    if (
      event.tabId < 0 ||
      event.frameId !== 0 ||
      event.documentLifecycle !== 'active'
    )
      return;
    recheckSameDocumentNavigation(event.tabId, event.url);
  };
  chrome.webNavigation.onHistoryStateUpdated.addListener(onSameDocument);
  chrome.webNavigation.onReferenceFragmentUpdated.addListener(onSameDocument);
}

/** Show or update the live indicator and cursor on a controlled tab. */
export function showLiveTabOverlay(update: LiveOverlayUpdate): Promise<void> {
  if (!THREAD_PATTERN.test(update.thread)) return Promise.resolve();
  const epoch = sessionEpoch;
  return enqueue(update.tab, async () => {
    await ensureHydrated();
    const policy = currentExclusionPolicy();
    if (epoch !== sessionEpoch || policy === null) return;
    if (await isPrivateEntry(update.tab)) return;
    const previous = tracked.get(update.tab);
    const trimmed = update.label?.trim();
    const label =
      trimmed !== undefined && trimmed !== ''
        ? trimmed
        : (previous?.label ?? DEFAULT_LABEL);
    const token = resolveTabToken(update.tab, update.thread);
    const command: LiveOverlayCommand = {
      idleMs: LIVE_OVERLAY_IDLE_MS,
      label,
      token,
      ...(update.points === undefined ? {} : { points: update.points }),
    };
    const outcome = await runAuthorizedUpdate({
      tabId: update.tab,
      epoch,
      policyRevision: policy.revision,
      label,
      thread: update.thread,
      token,
      command,
    });
    if (outcome === 'applied' || outcome === 'unsupported')
      pendingOpened.delete(update.tab);
  });
}

/**
 * Start watching a newly opened Ventrilo tab so its indicator and cursor appear
 * immediately if already committed or as soon as its eligible document commits.
 */
export function watchOpenedTabOverlay(
  tab: number,
  label: string,
  thread: string,
): Promise<void> {
  if (!THREAD_PATTERN.test(thread)) return Promise.resolve();
  const epoch = sessionEpoch;
  const resolvedLabel = label.trim() === '' ? DEFAULT_LABEL : label.trim();
  const token = resolveTabToken(tab, thread);
  recordPendingOpened(tab, resolvedLabel, thread, token, epoch);
  return enqueue(tab, async () => {
    await ensureHydrated();
    const policy = currentExclusionPolicy();
    if (
      epoch !== sessionEpoch ||
      policy === null ||
      (await isPrivateEntry(tab))
    ) {
      pendingOpened.delete(tab);
      return;
    }
    const outcome = await runAuthorizedUpdate({
      tabId: tab,
      epoch,
      policyRevision: policy.revision,
      label: resolvedLabel,
      thread,
      token,
      command: {
        label: resolvedLabel,
        token,
        idleMs: LIVE_OVERLAY_IDLE_MS,
      },
    });
    if (outcome === 'applied' || outcome === 'unsupported')
      pendingOpened.delete(tab);
  });
}

/**
 * Move the live cursor on an already-tracked controlled tab, bound to the exact
 * top-level `documentId` whose pictured coordinates supplied `points` and, when
 * provided, the owning `expectedThread`.
 */
export function moveLiveTabCursor(
  tab: number,
  documentId: string,
  points: readonly Point[],
  expectedThread?: string,
): Promise<void> {
  if (points.length === 0) return Promise.resolve();
  const epoch = sessionEpoch;
  return enqueue(tab, async () => {
    await ensureHydrated();
    const policy = currentExclusionPolicy();
    if (epoch !== sessionEpoch || policy === null) return;
    if (await isPrivateEntry(tab)) return;
    const existing = tracked.get(tab);
    if (existing === undefined) return;
    if (expectedThread !== undefined && existing.thread !== expectedThread)
      return;
    await runAuthorizedUpdate({
      tabId: tab,
      epoch,
      policyRevision: policy.revision,
      label: existing.label,
      thread: existing.thread,
      token: existing.token,
      command: { points, token: existing.token, idleMs: LIVE_OVERLAY_IDLE_MS },
      expectedDocumentId: documentId,
    });
  });
}

/** Explicitly clear the live overlay from one tab. */
export function clearLiveTabOverlay(tab: number): Promise<void> {
  pendingOpened.delete(tab);
  return enqueue(tab, async () => {
    await ensureHydrated();
    if (!tracked.has(tab)) return;
    dropTrackedForClear(tab);
    await sendClear(tab);
  });
}

/** Clear the live overlay from every controlled or in-flight tab (for example on disconnect). */
export async function clearAllLiveTabOverlays(): Promise<void> {
  sessionEpoch++;
  pendingOpened.clear();
  await ensureHydrated();
  const tabs = new Set<number>([...tracked.keys(), ...queues.keys()]);
  await Promise.all(
    Array.from(tabs, (tab) =>
      enqueue(tab, async () => {
        await ensureHydrated();
        if (!tracked.has(tab)) return;
        // Keep a pill with an in-flight Stop mounted so it can surface failure
        // or dispose itself once its Stop request settles.
        if (pendingStopTabs.has(tab)) {
          tracked.delete(tab);
          persistState();
          return;
        }
        dropTrackedForClear(tab);
        await sendClear(tab);
      }),
    ),
  );
}

/** Clear the live overlay from any controlled or in-flight tab that is no longer eligible. */
export async function recheckLiveTabOverlays(): Promise<void> {
  await ensureHydrated();
  const tabs = new Set<number>([...tracked.keys(), ...queues.keys()]);
  await Promise.all(
    Array.from(tabs, (tab) =>
      enqueue(tab, async () => {
        await ensureHydrated();
        if (!tracked.has(tab)) return;
        try {
          if ((await eligibleDocument(tab)) !== null) return;
        } catch {
          // Tab closed or became unreachable; clear tracking below.
        }
        dropTrackedForClear(tab);
        await sendClear(tab);
      }),
    ),
  );
}

/** Drop tracking for a tab Chrome already closed without injecting anything. */
export function forgetLiveTabOverlay(tab: number): void {
  pendingOpened.delete(tab);
  const removedDeferred = deferredClears.delete(tab);
  if (removedDeferred) syncResumeListeners();
  if (!hydrated) forgottenBeforeHydration.add(tab);
  const removedTracked = tracked.delete(tab);
  if (!removedTracked && !removedDeferred) {
    if (!hydrated) dirtyBeforeHydration = true;
    return;
  }
  persistState();
}
