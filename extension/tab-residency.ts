// Keeps active task tabs non-discardable (`autoDiscardable: false`) while a
// task is working, then restores `autoDiscardable: true` only on tabs this
// extension flipped. Persists the session ledger in `chrome.storage.session`
// and schedules idle restoration with `chrome.alarms` so cleanup survives MV3
// service-worker restarts without leaking across browser sessions.

import { z } from 'zod';
import { chatKeySchema } from '../src/monitor/index.ts';

/** Matches Monitor's Live -> Idle threshold (5 minutes without activity). */
export const TAB_RESIDENCY_IDLE_MS = 5 * 60_000;
export const MAX_HELD_TABS = 128;

const alarmName = 'ventrilo-tab-residency';
const sessionKey = 'ventrilo-tab-residency-v1';
const RESTORE_RETRY_DELAYS_MS = [
  5_000, 15_000, 30_000, 60_000, 120_000, 300_000,
] as const;

// Tolerate additive fields on future revisions so cleanup records survive
// rolling updates without stranding held tabs or pending alarms.
const heldTabRecordSchema = z.object({
  tab: z.int().nonnegative(),
  thread: chatKeySchema,
  updatedAt: z.number(),
  retryAt: z.number().optional(),
  retries: z.int().positive().max(RESTORE_RETRY_DELAYS_MS.length).optional(),
});
const heldTabsSchema = z.array(heldTabRecordSchema).max(MAX_HELD_TABS);

interface HeldTab {
  readonly thread: string;
  readonly updatedAt: number;
  readonly retryAt?: number;
  readonly retries?: number;
}

export interface TabResidencyDependencies {
  readonly isTabEligible: (
    tab: Pick<chrome.tabs.Tab, 'incognito' | 'url' | 'pendingUrl'>,
  ) => boolean;
  readonly isPrivate: (tab: number) => Promise<boolean>;
  readonly now?: () => number;
}

export interface TabResidency {
  /** Register synchronous MV3 listeners and restore expired session entries; returns a teardown callback. */
  readonly initialize: () => () => void;
  /** Disable automatic discarding on an eligible tab while `thread` is active. */
  readonly hold: (
    thread: string,
    tab: number,
    stillActive?: () => boolean,
  ) => Promise<void>;
  /** Restore `autoDiscardable: true` on one held tab. */
  readonly releaseTab: (tab: number) => Promise<void>;
  /** Restore `autoDiscardable: true` on every tab held by any of `threads`. */
  readonly releaseThreads: (threads: readonly string[]) => Promise<void>;
  /** Restore `autoDiscardable: true` on every held tab (e.g. on disconnect). */
  readonly releaseAll: () => Promise<void>;
  /** Re-verify held tabs after an exclusion policy change. */
  readonly recheck: () => Promise<void>;
}

function warnFailure(message: string, cause: unknown): void {
  console.warn(new Error(message, { cause }));
}

function entryDeadline(entry: HeldTab): number {
  return entry.retryAt ?? entry.updatedAt + TAB_RESIDENCY_IDLE_MS;
}

export function createTabResidency(
  dependencies: TabResidencyDependencies,
): TabResidency {
  const now = dependencies.now ?? Date.now;
  const held = new Map<number, HeldTab>();
  let queue: Promise<void> = Promise.resolve();
  let hydrated = false;
  let listenersRegistered = false;
  let holdingTab: number | null = null;
  // null = unknown (first sync must reconcile Chrome), 0 = cleared, >0 = scheduled `when`.
  let scheduledAlarmWhen: number | null = null;

  function withLedger(
    operation: () => Promise<void>,
    activeTab: number | null = null,
  ): Promise<void> {
    const task = queue.then(async () => {
      holdingTab = activeTab;
      try {
        if (!(await ensureHydrated())) return;
        await operation();
      } finally {
        holdingTab = null;
      }
    });
    queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async function ensureHydrated(): Promise<boolean> {
    if (hydrated) return true;
    try {
      const stored: unknown = (await chrome.storage.session.get(sessionKey))[
        sessionKey
      ];
      hydrated = true;
      if (stored === undefined) return true;
      if (!Array.isArray(stored)) {
        console.warn(
          'Tab residency session state was not an array; ignoring stored entries.',
        );
        return true;
      }
      let skipped = 0;
      for (const raw of stored) {
        if (held.size >= MAX_HELD_TABS) break;
        const parsed = heldTabRecordSchema.safeParse(raw);
        if (!parsed.success) {
          skipped += 1;
          continue;
        }
        const entry = parsed.data;
        if (!held.has(entry.tab))
          held.set(entry.tab, {
            thread: entry.thread,
            updatedAt: entry.updatedAt,
            ...(entry.retryAt === undefined ? {} : { retryAt: entry.retryAt }),
            ...(entry.retries === undefined ? {} : { retries: entry.retries }),
          });
      }
      if (skipped > 0)
        console.warn(
          `Skipped ${String(skipped)} unreadable tab residency session record(s).`,
        );
      return true;
    } catch (cause) {
      warnFailure('Could not read tab residency session state.', cause);
      return false;
    }
  }

  async function persist(): Promise<boolean> {
    const records = Array.from(held.entries(), ([tab, entry]) => ({
      tab,
      thread: entry.thread,
      updatedAt: entry.updatedAt,
      ...(entry.retryAt === undefined ? {} : { retryAt: entry.retryAt }),
      ...(entry.retries === undefined ? {} : { retries: entry.retries }),
    }));
    try {
      if (records.length === 0) await chrome.storage.session.remove(sessionKey);
      else
        await chrome.storage.session.set({
          [sessionKey]: heldTabsSchema.parse(records),
        });
      return true;
    } catch (cause) {
      warnFailure('Could not persist tab residency session state.', cause);
      return false;
    }
  }

  async function syncAlarm(): Promise<void> {
    try {
      if (held.size === 0) {
        if (scheduledAlarmWhen === 0) return;
        await chrome.alarms.clear(alarmName);
        scheduledAlarmWhen = 0;
        return;
      }
      let earliestExpiry = Number.POSITIVE_INFINITY;
      for (const entry of held.values()) {
        const expiry = entryDeadline(entry);
        if (expiry < earliestExpiry) earliestExpiry = expiry;
      }
      const when = Math.max(now() + 1_000, earliestExpiry);
      if (scheduledAlarmWhen === when) return;
      await chrome.alarms.create(alarmName, { when });
      scheduledAlarmWhen = when;
    } catch (cause) {
      warnFailure('Could not update the tab residency alarm.', cause);
    }
  }

  async function persistAndSync(): Promise<void> {
    await persist();
    await syncAlarm();
  }

  function scheduleRestoreRetry(tab: number, thread: string): void {
    const existing = held.get(tab);
    const nextRetries = (existing?.retries ?? 0) + 1;
    if (nextRetries > RESTORE_RETRY_DELAYS_MS.length) {
      held.delete(tab);
      console.warn(
        `Dropping tab residency cleanup for tab ${String(tab)} after ${String(RESTORE_RETRY_DELAYS_MS.length)} failed restore attempts.`,
      );
      return;
    }
    const delayMs = RESTORE_RETRY_DELAYS_MS[nextRetries - 1] ?? 300_000;
    held.set(tab, {
      thread: existing?.thread ?? thread,
      updatedAt: existing?.updatedAt ?? now(),
      retryAt: now() + delayMs,
      retries: nextRetries,
    });
  }

  async function restoreAutoDiscardable(tab: number): Promise<boolean> {
    try {
      await chrome.tabs.update(tab, { autoDiscardable: true });
      return true;
    } catch (cause) {
      // Only drop cleanup ownership when Chrome confirms the tab is closed or already restorable.
      const current = await chrome.tabs.get(tab).catch(() => null);
      if (current === null || current.autoDiscardable) return true;
      warnFailure('Could not restore auto-discard on a released tab.', cause);
      return false;
    }
  }

  async function releaseTabs(tabs: readonly number[]): Promise<void> {
    const targets = tabs.filter((tab) => held.has(tab));
    if (targets.length === 0) return;
    const results = await Promise.all(
      targets.map(async (tab) => ({
        tab,
        restored: await restoreAutoDiscardable(tab),
      })),
    );
    for (const { tab, restored } of results) {
      const existing = held.get(tab);
      if (existing === undefined) continue;
      if (restored) held.delete(tab);
      else scheduleRestoreRetry(tab, existing.thread);
    }
    await persistAndSync();
  }

  async function disableAutoDiscard(tabId: number): Promise<boolean> {
    try {
      await chrome.tabs.update(tabId, { autoDiscardable: false });
      return true;
    } catch (cause) {
      warnFailure('Could not disable auto-discard on an active tab.', cause);
      return false;
    }
  }

  async function isEligibleTab(tabId: number): Promise<chrome.tabs.Tab | null> {
    let tab: chrome.tabs.Tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      return null;
    }
    if (!dependencies.isTabEligible(tab)) return null;
    try {
      if (await dependencies.isPrivate(tabId)) return null;
    } catch {
      return null;
    }
    return tab;
  }

  async function pruneClosedTabs(): Promise<boolean> {
    let pruned = false;
    try {
      const openTabs = await chrome.tabs.query({});
      const openIds = new Set(
        openTabs.flatMap((open) => (open.id === undefined ? [] : [open.id])),
      );
      for (const tab of Array.from(held.keys())) {
        if (!openIds.has(tab)) {
          held.delete(tab);
          pruned = true;
        }
      }
    } catch {
      // Fall through to oldest-entry eviction if enumeration fails.
    }
    return pruned;
  }

  function findOldestEntry(): {
    readonly tab: number;
    readonly entry: HeldTab;
  } | null {
    let oldestTab: number | null = null;
    let oldestEntry: HeldTab | null = null;
    for (const [tab, entry] of held) {
      if (
        oldestEntry === null ||
        entryDeadline(entry) < entryDeadline(oldestEntry)
      ) {
        oldestTab = tab;
        oldestEntry = entry;
      }
    }
    if (oldestTab === null || oldestEntry === null) return null;
    return { tab: oldestTab, entry: oldestEntry };
  }

  // Free a slot before flipping a new tab so held tabs never exceed MAX_HELD_TABS
  // even if a window-wide tab-drag lock rejects rollback restores.
  async function ensureCapacityBeforeHold(
    stillActive?: () => boolean,
  ): Promise<{ readonly ready: boolean; readonly mutated: boolean }> {
    if (held.size < MAX_HELD_TABS) return { ready: true, mutated: false };
    const pruned = await pruneClosedTabs();
    if (stillActive !== undefined && !stillActive()) {
      if (pruned) await persistAndSync();
      return { ready: false, mutated: false };
    }
    if (held.size < MAX_HELD_TABS) return { ready: true, mutated: pruned };
    const oldest = findOldestEntry();
    if (oldest === null) return { ready: true, mutated: pruned };
    if (!(await restoreAutoDiscardable(oldest.tab))) {
      scheduleRestoreRetry(oldest.tab, oldest.entry.thread);
      await persistAndSync();
      return { ready: false, mutated: false };
    }
    held.delete(oldest.tab);
    if (stillActive !== undefined && !stillActive()) {
      await persistAndSync();
      return { ready: false, mutated: false };
    }
    return { ready: true, mutated: true };
  }

  function refreshThreadEntries(thread: string, timestamp: number): boolean {
    let changed = false;
    for (const [tab, entry] of Array.from(held.entries())) {
      if (entry.thread !== thread || entry.retryAt !== undefined) continue;
      held.set(tab, { thread, updatedAt: timestamp });
      changed = true;
    }
    return changed;
  }

  function restoreSnapshot(snapshot: ReadonlyMap<number, HeldTab>): void {
    held.clear();
    for (const [key, value] of snapshot) held.set(key, value);
  }

  async function refreshHeldTab(
    thread: string,
    tabId: number,
    tab: chrome.tabs.Tab,
    timestamp: number,
    stillActive?: () => boolean,
  ): Promise<void> {
    const needsFlip = tab.autoDiscardable;
    if (needsFlip && !(await disableAutoDiscard(tabId))) {
      held.delete(tabId);
      await persistAndSync();
      return;
    }
    if (stillActive !== undefined && !stillActive()) {
      if (needsFlip) await releaseTabs([tabId]);
      return;
    }
    const snapshot = needsFlip ? new Map(held) : null;
    refreshThreadEntries(thread, timestamp);
    held.set(tabId, { thread, updatedAt: timestamp });
    if (!(await persist()) && snapshot !== null) {
      restoreSnapshot(snapshot);
      if (await restoreAutoDiscardable(tabId)) held.delete(tabId);
      else scheduleRestoreRetry(tabId, thread);
    }
    await syncAlarm();
  }

  async function hold(
    thread: string,
    tabId: number,
    stillActive?: () => boolean,
  ): Promise<void> {
    if (!Number.isSafeInteger(tabId) || tabId < 0) return;
    if (!chatKeySchema.safeParse(thread).success) return;
    if (stillActive !== undefined && !stillActive()) return;
    await withLedger(async () => {
      if (stillActive !== undefined && !stillActive()) return;
      const tab = await isEligibleTab(tabId);
      if (tab === null) {
        if (held.has(tabId)) await releaseTabs([tabId]);
        return;
      }
      if (stillActive !== undefined && !stillActive()) return;
      const timestamp = now();
      if (held.has(tabId)) {
        await refreshHeldTab(thread, tabId, tab, timestamp, stillActive);
        return;
      }
      // Do not acquire a new hold on a discarded or frozen tab (e.g. a failed see_page).
      if (tab.discarded || tab.frozen) return;
      // Preserve user or external opt-outs; only flip tabs that are auto-discardable.
      if (!tab.autoDiscardable) {
        if (refreshThreadEntries(thread, timestamp)) await persistAndSync();
        return;
      }
      const capacity = await ensureCapacityBeforeHold(stillActive);
      if (!capacity.ready) return;
      if (!(await disableAutoDiscard(tabId))) {
        if (capacity.mutated) await persistAndSync();
        return;
      }
      if (stillActive !== undefined && !stillActive()) {
        const restored = await restoreAutoDiscardable(tabId);
        if (!restored) scheduleRestoreRetry(tabId, thread);
        if (!restored || capacity.mutated) await persistAndSync();
        return;
      }
      const snapshot = new Map(held);
      refreshThreadEntries(thread, timestamp);
      held.set(tabId, { thread, updatedAt: timestamp });
      if (!(await persist())) {
        restoreSnapshot(snapshot);
        if (!(await restoreAutoDiscardable(tabId)))
          scheduleRestoreRetry(tabId, thread);
      }
      await syncAlarm();
    }, tabId);
  }

  function releaseTab(tabId: number): Promise<void> {
    return withLedger(() => releaseTabs([tabId]));
  }

  async function releaseThreads(threads: readonly string[]): Promise<void> {
    if (threads.length === 0) return;
    const targets = new Set(threads);
    await withLedger(async () => {
      const matched: number[] = [];
      for (const [tab, entry] of held) {
        if (targets.has(entry.thread)) matched.push(tab);
      }
      await releaseTabs(matched);
    });
  }

  function releaseAll(): Promise<void> {
    return withLedger(() => releaseTabs(Array.from(held.keys())));
  }

  function recheck(): Promise<void> {
    return withLedger(async () => {
      const toForget: number[] = [];
      const toRelease: number[] = [];
      for (const [tabId, entry] of Array.from(held.entries())) {
        if (entry.retryAt !== undefined) continue;
        let tab: chrome.tabs.Tab;
        try {
          tab = await chrome.tabs.get(tabId);
        } catch {
          toForget.push(tabId);
          continue;
        }
        const privateTab = await dependencies
          .isPrivate(tabId)
          .catch(() => true);
        if (!dependencies.isTabEligible(tab) || privateTab)
          toRelease.push(tabId);
      }
      let changed = false;
      for (const tabId of toForget) {
        if (held.delete(tabId)) changed = true;
      }
      if (toRelease.length > 0) await releaseTabs(toRelease);
      else if (changed) await persistAndSync();
    });
  }

  function expire(): Promise<void> {
    return withLedger(async () => {
      const current = now();
      const expired: number[] = [];
      for (const [tab, entry] of held) {
        if (current >= entryDeadline(entry)) expired.push(tab);
      }
      if (expired.length > 0) await releaseTabs(expired);
      else await syncAlarm();
    });
  }

  function forget(tabId: number): Promise<void> {
    return withLedger(async () => {
      if (!held.delete(tabId)) return;
      await persistAndSync();
    });
  }

  function reconcileAutoDiscardableOverride(tabId: number): Promise<void> {
    return withLedger(async () => {
      if (!held.has(tabId)) return;
      const current = await chrome.tabs.get(tabId).catch(() => null);
      if (current !== null && !current.autoDiscardable) return;
      held.delete(tabId);
      await persistAndSync();
    });
  }

  const onAlarm = (alarm: chrome.alarms.Alarm): void => {
    if (alarm.name !== alarmName) return;
    scheduledAlarmWhen = null;
    void expire();
  };

  const onTabRemoved = (tabId: number): void => {
    if (hydrated && !held.has(tabId) && tabId !== holdingTab) return;
    void forget(tabId);
  };

  const onTabUpdated = (
    tabId: number,
    changeInfo: chrome.tabs.OnUpdatedInfo,
    tab?: chrome.tabs.Tab,
  ): void => {
    if (hydrated && !held.has(tabId) && tabId !== holdingTab) return;
    if (changeInfo.autoDiscardable === true) {
      void reconcileAutoDiscardableOverride(tabId);
      return;
    }
    if (
      changeInfo.url !== undefined ||
      (tab?.pendingUrl !== undefined && tab.pendingUrl !== '')
    ) {
      const candidate = tab ?? { incognito: false, url: changeInfo.url };
      if (!dependencies.isTabEligible(candidate)) void releaseTab(tabId);
    }
  };

  function dispose(): void {
    if (!listenersRegistered) return;
    listenersRegistered = false;
    chrome.alarms.onAlarm.removeListener(onAlarm);
    chrome.tabs.onRemoved.removeListener(onTabRemoved);
    chrome.tabs.onUpdated.removeListener(onTabUpdated);
  }

  function initialize(): () => void {
    if (!listenersRegistered) {
      listenersRegistered = true;
      chrome.alarms.onAlarm.addListener(onAlarm);
      chrome.tabs.onRemoved.addListener(onTabRemoved);
      chrome.tabs.onUpdated.addListener(onTabUpdated);
      void expire();
    }
    return dispose;
  }

  return {
    initialize,
    hold,
    releaseTab,
    releaseThreads,
    releaseAll,
    recheck,
  };
}
