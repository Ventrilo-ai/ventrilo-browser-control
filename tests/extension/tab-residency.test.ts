import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';

import { isEligibleControlledTab } from '../../extension/browser-installation.ts';
import {
  createTabResidency,
  MAX_HELD_TABS,
  TAB_RESIDENCY_IDLE_MS,
} from '../../extension/tab-residency.ts';

interface MockTab {
  id: number;
  url?: string;
  pendingUrl?: string;
  incognito: boolean;
  autoDiscardable: boolean;
  discarded?: boolean;
  frozen?: boolean;
}

const THREAD_A = '11111111111111111111111111111111';
const THREAD_B = '22222222222222222222222222222222';

function createEvent<Args extends readonly unknown[]>() {
  const listeners = new Set<(...args: Args) => void>();
  return {
    event: {
      addListener: (fn: (...args: Args) => void) => {
        listeners.add(fn);
      },
      removeListener: (fn: (...args: Args) => void) => {
        listeners.delete(fn);
      },
    },
    fire: (...args: Args) => {
      for (const listener of listeners) listener(...args);
    },
  };
}

function createChromeHarness(t: TestContext) {
  t.mock.method(console, 'warn', () => undefined);
  const previousChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  const disposables: (() => void)[] = [];
  t.after(() => {
    for (const dispose of disposables) dispose();
    if (previousChrome === undefined)
      Reflect.deleteProperty(globalThis, 'chrome');
    else Object.defineProperty(globalThis, 'chrome', previousChrome);
  });

  const tabs = new Map<number, MockTab>();
  const storage = new Map<string, unknown>();
  const updates: { tab: number; autoDiscardable: boolean | undefined }[] = [];
  const alarmCreated: { name: string; when?: number }[] = [];
  const alarmCleared: string[] = [];
  const alarms = createEvent<[alarm: { name: string }]>();
  const removed = createEvent<[tabId: number]>();
  const updated =
    createEvent<
      [tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab?: MockTab]
    >();
  let failStorageSet = false;
  let failDisableTab: number | null = null;
  let failRestoreTab: number | null = null;
  let failAllRestores = false;
  let onBeforeUpdate: ((tabId: number) => void) | null = null;
  let onBeforeQuery: (() => void) | null = null;

  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: {
      storage: {
        session: {
          get: (key: string) =>
            Promise.resolve(
              storage.has(key)
                ? { [key]: structuredClone(storage.get(key)) }
                : {},
            ),
          set: (entries: Record<string, unknown>) => {
            if (failStorageSet)
              return Promise.reject(
                new Error('Session storage quota exceeded.'),
              );
            for (const [key, value] of Object.entries(entries))
              storage.set(key, structuredClone(value));
            return Promise.resolve();
          },
          remove: (key: string) => {
            storage.delete(key);
            return Promise.resolve();
          },
        },
      },
      alarms: {
        create: (name: string, info: { when?: number }) => {
          alarmCreated.push({ name, ...info });
          return Promise.resolve();
        },
        clear: (name: string) => {
          alarmCleared.push(name);
          return Promise.resolve(true);
        },
        onAlarm: alarms.event,
      },
      tabs: {
        get: (tabId: number) => {
          const tab = tabs.get(tabId);
          return tab === undefined
            ? Promise.reject(new Error(`No tab with id: ${String(tabId)}`))
            : Promise.resolve({ ...tab });
        },
        query: () => {
          onBeforeQuery?.();
          return Promise.resolve(
            Array.from(tabs.values(), (tab) => ({ ...tab })),
          );
        },
        update: (tabId: number, props: { autoDiscardable?: boolean }) => {
          onBeforeUpdate?.(tabId);
          const tab = tabs.get(tabId);
          if (tab === undefined)
            return Promise.reject(
              new Error(`No tab with id: ${String(tabId)}`),
            );
          if (props.autoDiscardable === false && failDisableTab === tabId)
            return Promise.reject(new Error('Tab cannot be updated.'));
          if (
            props.autoDiscardable === true &&
            (failAllRestores || failRestoreTab === tabId)
          )
            return Promise.reject(
              new Error(
                'Tabs cannot be edited right now (user may be dragging a tab).',
              ),
            );
          updates.push({ tab: tabId, autoDiscardable: props.autoDiscardable });
          if (props.autoDiscardable !== undefined) {
            tab.autoDiscardable = props.autoDiscardable;
            updated.fire(tabId, { autoDiscardable: props.autoDiscardable });
          }
          return Promise.resolve({ ...tab });
        },
        onRemoved: removed.event,
        onUpdated: updated.event,
      },
    },
  });

  return {
    tabs,
    storage,
    updates,
    alarmCreated,
    alarmCleared,
    addTab: (
      id: number,
      url: string,
      extra?: Partial<Omit<MockTab, 'id' | 'url'>>,
    ): MockTab => {
      const tab: MockTab = {
        id,
        url,
        incognito: false,
        autoDiscardable: true,
        ...extra,
      };
      tabs.set(id, tab);
      return tab;
    },
    getTab: (id: number): MockTab => {
      const tab = tabs.get(id);
      assert.ok(tab !== undefined, `Expected mock tab ${String(id)}`);
      return tab;
    },
    setFailStorageSet: (value: boolean) => {
      failStorageSet = value;
    },
    setFailDisableTab: (tabId: number | null) => {
      failDisableTab = tabId;
    },
    setFailRestoreTab: (tabId: number | null) => {
      failRestoreTab = tabId;
    },
    setFailAllRestores: (value: boolean) => {
      failAllRestores = value;
    },
    setOnBeforeUpdate: (fn: ((tabId: number) => void) | null) => {
      onBeforeUpdate = fn;
    },
    setOnBeforeQuery: (fn: (() => void) | null) => {
      onBeforeQuery = fn;
    },
    fireAlarm: (name: string) => {
      alarms.fire({ name });
    },
    fireRemoved: (tabId: number) => {
      tabs.delete(tabId);
      removed.fire(tabId);
    },
    fireUpdated: updated.fire,
    onCleanup: (fn: () => void) => {
      disposables.push(fn);
    },
  };
}

function startResidency(
  fx: ReturnType<typeof createChromeHarness>,
  options: {
    readonly now: () => number;
    readonly isExcluded?: (url: string) => boolean;
    readonly isPrivate?: (tab: number) => Promise<boolean>;
  },
) {
  const isExcluded = options.isExcluded ?? (() => false);
  const residency = createTabResidency({
    isTabEligible: (tab) => isEligibleControlledTab(tab, isExcluded),
    isPrivate: options.isPrivate ?? (() => Promise.resolve(false)),
    now: options.now,
  });
  const stop = residency.initialize();
  fx.onCleanup(stop);
  return { residency, stop };
}

// Deterministic queue-drain barrier: releasing an unheld tab ID runs behind
// any queued listener callbacks without touching held entries or Chrome tabs.
function flushQueue(residency: ReturnType<typeof createTabResidency>) {
  return residency.releaseTab(-1);
}

void it('holds eligible active tabs, skips discarded/frozen/opt-out tabs, deduplicates alarms, refreshes via opt-out tabs, and restores on idle expiry', async (t) => {
  const fx = createChromeHarness(t);
  let clock = 10_000;
  fx.addTab(1, 'https://example.test/bookmarks');
  fx.addTab(2, 'https://example.test/post-1');
  fx.addTab(3, 'https://example.test/user-pinned', { autoDiscardable: false });
  fx.addTab(4, 'chrome://settings/');
  fx.addTab(5, 'https://example.test/sleeping', { frozen: true });
  fx.addTab(6, 'https://example.test/discarded', { discarded: true });
  fx.addTab(7, 'https://example.test/other-thread');

  const { residency } = startResidency(fx, { now: () => clock });

  await residency.hold(THREAD_A, 1);
  await residency.hold(THREAD_A, 4);
  await residency.hold(THREAD_A, 5);
  await residency.hold(THREAD_A, 6);

  // Only tab 1 was flipped; non-HTTP, frozen, and discarded tabs were untouched.
  assert.deepEqual(fx.updates, [{ tab: 1, autoDiscardable: false }]);
  assert.equal(fx.tabs.get(1)?.autoDiscardable, false);
  assert.equal(fx.tabs.get(4)?.autoDiscardable, true);
  assert.equal(fx.tabs.get(5)?.autoDiscardable, true);
  assert.equal(fx.tabs.get(6)?.autoDiscardable, true);
  const alarm = fx.alarmCreated.at(-1);
  assert.ok(alarm !== undefined);
  assert.equal(alarm.when, clock + TAB_RESIDENCY_IDLE_MS);
  const alarmsAfterTab1 = fx.alarmCreated.length;

  // Holding tab 7 on THREAD_B at a later timestamp does not recreate the alarm (earliestExpiry unchanged).
  clock += 60_000;
  await residency.hold(THREAD_B, 7);
  assert.equal(fx.alarmCreated.length, alarmsAfterTab1);

  // Holding a pre-existing opt-out tab (tab 3) on THREAD_A at a later time still refreshes tab 1 without flipping tab 3.
  clock += 3 * 60_000;
  await residency.hold(THREAD_A, 3);
  assert.equal(fx.tabs.get(3)?.autoDiscardable, false);
  assert.equal(fx.alarmCreated.length, alarmsAfterTab1 + 1);
  // Earliest expiry is now THREAD_B's tab 7 (10_000 + 60_000 + 5m), not tab 1.
  assert.equal(fx.alarmCreated.at(-1)?.when, 70_000 + TAB_RESIDENCY_IDLE_MS);

  // Hold tab 2 on THREAD_A and verify tab 7 expires at 6m while tabs 1 & 2 remain held.
  await residency.hold(THREAD_A, 2);
  clock += 2 * 60_000; // now = 370_000 (tab 7 is 5m old -> expires; tab 1 & 2 are 2m old)
  const alarmsBeforeFire = fx.alarmCreated.length;
  fx.fireAlarm(alarm.name);
  await flushQueue(residency);
  assert.equal(fx.tabs.get(7)?.autoDiscardable, true);
  assert.equal(fx.tabs.get(1)?.autoDiscardable, false);
  assert.equal(fx.tabs.get(2)?.autoDiscardable, false);
  // Rescheduled alarm for tabs 1 & 2 after the one-shot alarm fired.
  assert.equal(fx.alarmCreated.length, alarmsBeforeFire + 1);

  // Advance past 5 minutes of THREAD_A inactivity -> both restore and alarm clears once.
  clock += 3 * 60_000;
  const clearsBeforeExpiry = fx.alarmCleared.length;
  fx.fireAlarm(alarm.name);
  await flushQueue(residency);
  assert.equal(fx.tabs.get(1)?.autoDiscardable, true);
  assert.equal(fx.tabs.get(2)?.autoDiscardable, true);
  assert.equal(fx.tabs.get(3)?.autoDiscardable, false);
  assert.equal(fx.storage.size, 0);
  assert.equal(fx.alarmCleared.length, clearsBeforeExpiry + 1);
  // Subsequent releaseAll when already empty does not redundantly clear the alarm.
  await residency.releaseAll();
  assert.equal(fx.alarmCleared.length, clearsBeforeExpiry + 1);
});

void it('hydrates across MV3 restarts tolerantly, enforces exclusions/privacy, and restores on Stop, disconnect, and navigation', async (t) => {
  const fx = createChromeHarness(t);
  let clock = 50_000;
  let excludedHost = '';
  const privateTabs = new Set<number>();
  let failPrivateFor: number | null = null;
  const isExcluded = (url: string) =>
    excludedHost !== '' && url.includes(excludedHost);
  const isPrivate = (tab: number) =>
    failPrivateFor === tab
      ? Promise.reject(new Error('Privacy state unavailable'))
      : Promise.resolve(privateTabs.has(tab));

  for (const id of [10, 11, 12, 13, 14, 15, 16, 17]) {
    fx.addTab(id, `https://site-${String(id)}.test/page`);
  }

  const { residency: first, stop: stopFirst } = startResidency(fx, {
    isExcluded,
    isPrivate,
    now: () => clock,
  });
  await first.hold(THREAD_A, 10);
  await first.hold(THREAD_B, 11);
  clock += 2 * 60_000;
  for (const id of [12, 13, 14, 15, 16, 17]) await first.hold(THREAD_B, id);
  stopFirst();

  // Inject one corrupt entry and an additive field into session storage to verify per-entry tolerance.
  const sessionKey = Array.from(fx.storage.keys())[0];
  assert.ok(sessionKey !== undefined);
  const existing = fx.storage.get(sessionKey);
  assert.ok(Array.isArray(existing));
  fx.storage.set(sessionKey, [
    { tab: 'bad-entry' },
    ...existing.map((entry: unknown) =>
      typeof entry === 'object' && entry !== null
        ? { ...entry, futureField: 'ignored' }
        : entry,
    ),
  ]);

  // Simulate MV3 worker restart 4 minutes later (tab 10 is 6m old -> expired; 11..17 live).
  clock += 4 * 60_000;
  const { residency: restarted } = startResidency(fx, {
    isExcluded,
    isPrivate,
    now: () => clock,
  });
  await flushQueue(restarted);

  assert.equal(fx.tabs.get(10)?.autoDiscardable, true);
  assert.equal(fx.tabs.get(11)?.autoDiscardable, false);

  // Recheck releases excluded tabs, private tabs, fail-closed isPrivate errors, and forgets closed tabs without tabs.update.
  excludedHost = 'site-11.test';
  privateTabs.add(15);
  failPrivateFor = 16;
  fx.tabs.delete(17); // closed while SW was inactive
  const updatesBeforeRecheck = fx.updates.length;
  await restarted.recheck();
  assert.equal(fx.tabs.get(11)?.autoDiscardable, true);
  assert.equal(fx.tabs.get(15)?.autoDiscardable, true);
  assert.equal(fx.tabs.get(16)?.autoDiscardable, true);
  assert.equal(fx.tabs.get(12)?.autoDiscardable, false);
  // Closed tab 17 must not have triggered a tabs.update restore.
  assert.equal(
    fx.updates.slice(updatesBeforeRecheck).some((u) => u.tab === 17),
    false,
  );
  failPrivateFor = null;

  // hold() refuses new private tabs and releases an already-held tab that turned private.
  fx.addTab(18, 'https://site-18.test/private');
  privateTabs.add(18);
  await restarted.hold(THREAD_B, 18);
  assert.equal(fx.tabs.get(18)?.autoDiscardable, true);
  privateTabs.add(12);
  await restarted.hold(THREAD_B, 12);
  assert.equal(fx.tabs.get(12)?.autoDiscardable, true);
  privateTabs.delete(12);

  // Committed and pending navigations to excluded URLs release held tabs immediately.
  const tab13 = fx.getTab(13);
  tab13.url = 'https://site-11.test/private';
  fx.fireUpdated(13, { url: tab13.url });
  const tab14 = fx.getTab(14);
  tab14.pendingUrl = 'https://site-11.test/pending';
  fx.fireUpdated(14, { status: 'loading' }, { ...tab14 });
  await flushQueue(restarted);
  assert.equal(fx.tabs.get(13)?.autoDiscardable, true);
  assert.equal(fx.tabs.get(14)?.autoDiscardable, true);

  // Stop (releaseThreads) and disconnect (releaseAll) restore held tabs.
  excludedHost = '';
  await restarted.hold(THREAD_A, 10);
  await restarted.hold(THREAD_B, 12);
  await restarted.releaseThreads([THREAD_B]);
  assert.equal(fx.tabs.get(12)?.autoDiscardable, true);
  assert.equal(fx.tabs.get(10)?.autoDiscardable, false);
  await restarted.releaseAll();
  assert.equal(fx.tabs.get(10)?.autoDiscardable, true);
  assert.equal(fx.storage.size, 0);
});

void it('handles async onUpdated races, mid-hold redirects, cross-thread stops, and re-flip persist rollbacks', async (t) => {
  const fx = createChromeHarness(t);
  let clock = 100_000;
  const { residency } = startResidency(fx, {
    isExcluded: (url) => url.includes('blocked.test'),
    now: () => clock,
  });

  // 1. Stale async onUpdated({ autoDiscardable: true }) while Chrome still has false does NOT drop hold.
  fx.addTab(20, 'https://example.test/override');
  await residency.hold(THREAD_A, 20);
  fx.fireUpdated(20, { autoDiscardable: true }); // live tab20.autoDiscardable is still false
  await flushQueue(residency);
  assert.equal(fx.tabs.get(20)?.autoDiscardable, false);
  // Real external override (Chrome live state is true) drops ownership without fighting it.
  fx.getTab(20).autoDiscardable = true;
  fx.fireUpdated(20, { autoDiscardable: true });
  const updatesBeforeRelease = fx.updates.length;
  await residency.releaseAll();
  assert.equal(fx.updates.length, updatesBeforeRelease);

  // 2. Redirect to excluded URL arriving mid-hold (during tabs.update) is NOT dropped.
  fx.addTab(21, 'https://example.test/redirect');
  fx.setOnBeforeUpdate((tabId) => {
    if (tabId !== 21) return;
    fx.setOnBeforeUpdate(null);
    const t21 = fx.getTab(21);
    t21.url = 'https://blocked.test/secret';
    fx.fireUpdated(21, { url: t21.url }, { ...t21 });
  });
  await residency.hold(THREAD_A, 21);
  await flushQueue(residency);
  assert.equal(fx.tabs.get(21)?.autoDiscardable, true);

  // 3. Cross-thread hold whose stillActive turns false after isEligibleTab does NOT release Thread A's hold.
  fx.addTab(22, 'https://example.test/shared');
  fx.addTab(25, 'https://example.test/sibling');
  await residency.hold(THREAD_A, 22);
  await residency.hold(THREAD_A, 25);
  let threadBChecks = 0;
  await residency.hold(THREAD_B, 22, () => {
    threadBChecks += 1;
    return threadBChecks < 3;
  });
  assert.equal(fx.tabs.get(22)?.autoDiscardable, false);

  // 4. refreshHeldTab: if browser resets autoDiscardable: true and persist() fails after re-flip,
  // rolls Chrome back to true, removes tab 22 from held, and preserves sibling tab 25's prior timestamp.
  fx.getTab(22).autoDiscardable = true;
  clock += 3 * 60_000;
  fx.setFailStorageSet(true);
  await residency.hold(THREAD_A, 22);
  fx.setFailStorageSet(false);
  assert.equal(fx.tabs.get(22)?.autoDiscardable, true);
  // Tab 25 kept its original clock (100_000), so advancing 2m more (total 5m) expires tab 25.
  clock += 2 * 60_000;
  const alarm = fx.alarmCreated.at(-1);
  assert.ok(alarm !== undefined);
  fx.fireAlarm(alarm.name);
  await flushQueue(residency);
  assert.equal(fx.tabs.get(25)?.autoDiscardable, true);

  // 5. refreshHeldTab: failed disableAutoDiscard removes stale tab from storage too.
  fx.addTab(26, 'https://example.test/reflip-fail');
  await residency.hold(THREAD_A, 26);
  fx.getTab(26).autoDiscardable = true;
  fx.setFailDisableTab(26);
  await residency.hold(THREAD_A, 26);
  fx.setFailDisableTab(null);
  assert.equal(fx.storage.size, 0);

  // 6. stillActive turning false during disableAutoDiscard rolls back the new hold.
  fx.addTab(27, 'https://example.test/mid-update-stop');
  let active27 = true;
  fx.setOnBeforeUpdate((tabId) => {
    if (tabId === 27) active27 = false;
  });
  await residency.hold(THREAD_A, 27, () => active27);
  fx.setOnBeforeUpdate(null);
  assert.equal(fx.tabs.get(27)?.autoDiscardable, true);

  // 7. Closing a held tab forgets it without attempting tabs.update.
  fx.addTab(23, 'https://example.test/closing');
  await residency.hold(THREAD_A, 23);
  const updatesBeforeClose = fx.updates.length;
  fx.fireRemoved(23);
  await residency.releaseAll();
  assert.equal(fx.updates.length, updatesBeforeClose);
});

void it('prunes closed tabs before live eviction, preserves min-updatedAt across rollbacks and post-eviction stops, and tolerates non-array storage', async (t) => {
  const fx = createChromeHarness(t);
  let clock = 200_000;
  const { residency } = startResidency(fx, { now: () => clock });

  for (let i = 0; i < MAX_HELD_TABS; i += 1) {
    clock += 10;
    const id = 100 + i;
    fx.addTab(id, `https://example.test/tab-${String(id)}`);
    await residency.hold(i === 0 ? THREAD_B : THREAD_A, id);
  }
  const sessionKey = Array.from(fx.storage.keys())[0];
  assert.ok(sessionKey !== undefined);

  // 1. Closed tab (missed by onRemoved) is pruned before evicting oldest open tab 100.
  fx.tabs.delete(101);
  const prunedOverflow = 100 + MAX_HELD_TABS;
  fx.addTab(prunedOverflow, 'https://example.test/pruned-overflow');
  clock += 10;
  await residency.hold(THREAD_A, prunedOverflow);
  assert.equal(fx.tabs.get(100)?.autoDiscardable, false);
  assert.equal(fx.tabs.get(prunedOverflow)?.autoDiscardable, false);

  // 2. stillActive turning false during pruneClosedTabs restores nothing and leaves tab 100 intact.
  const overflowTab = prunedOverflow + 1;
  fx.addTab(overflowTab, 'https://example.test/over');
  let activeDuringEvict = true;
  fx.setOnBeforeQuery(() => {
    activeDuringEvict = false;
  });
  await residency.hold(THREAD_A, overflowTab, () => activeDuringEvict);
  fx.setOnBeforeQuery(null);
  assert.equal(fx.tabs.get(100)?.autoDiscardable, false);
  assert.equal(fx.tabs.get(overflowTab)?.autoDiscardable, true);

  // 3. Window-wide tab-drag lock during eviction aborts overflowTab without touching it and schedules retry on tab 100.
  fx.setFailAllRestores(true);
  clock += 10;
  await residency.hold(THREAD_A, overflowTab);
  assert.equal(fx.tabs.get(100)?.autoDiscardable, false);
  assert.equal(fx.tabs.get(overflowTab)?.autoDiscardable, true);
  const storedAfterDrag = fx.storage.get(sessionKey);
  assert.ok(Array.isArray(storedAfterDrag));
  assert.equal(storedAfterDrag.length, MAX_HELD_TABS);
  assert.equal(
    storedAfterDrag.some(
      (entry: unknown) =>
        typeof entry === 'object' &&
        entry !== null &&
        Reflect.get(entry, 'tab') === 100 &&
        Reflect.get(entry, 'retries') === 1,
    ),
    true,
  );
  fx.setFailAllRestores(false);

  // 4. Succeeding hold evicts true minimum-deadline tab 100 (not tab 102) before admitting overflowTab.
  clock += 10;
  await residency.hold(THREAD_A, overflowTab);
  assert.equal(fx.tabs.get(100)?.autoDiscardable, true);
  assert.equal(fx.tabs.get(102)?.autoDiscardable, false);
  assert.equal(fx.tabs.get(overflowTab)?.autoDiscardable, false);

  // 5. Window-wide drag lock combined with storage failure still aborts eviction before flipping overflowTab2.
  const overflowTab2 = overflowTab + 1;
  fx.addTab(overflowTab2, 'https://example.test/over-2');
  fx.setFailStorageSet(true);
  fx.setFailAllRestores(true);
  clock += 10;
  await residency.hold(THREAD_A, overflowTab2);
  // Eviction failed first under window-wide drag lock, so overflowTab2 was never flipped.
  assert.equal(fx.tabs.get(overflowTab2)?.autoDiscardable, true);
  fx.setFailAllRestores(false);
  fx.setFailStorageSet(false);

  // 6. Non-array garbage in session storage does NOT lock out new holds or alarm cleanup.
  fx.storage.set(sessionKey, 'not-an-array');
  fx.addTab(300, 'https://example.test/fresh');
  const { residency: fresh } = startResidency(fx, { now: () => clock });
  await fresh.hold(THREAD_A, 300);
  assert.equal(fx.tabs.get(300)?.autoDiscardable, false);
  await fresh.releaseAll();
  assert.equal(fx.tabs.get(300)?.autoDiscardable, true);
});

void it('retains cleanup ownership across transient restore failures, resists same-thread renewal, backs off, and caps retries', async (t) => {
  const fx = createChromeHarness(t);
  let clock = 300_000;
  fx.addTab(400, 'https://example.test/dragging');
  fx.addTab(401, 'https://example.test/closing');
  fx.addTab(402, 'https://example.test/sibling');
  fx.addTab(403, 'https://example.test/already-restored');
  const { residency } = startResidency(fx, { now: () => clock });

  await residency.hold(THREAD_A, 400);
  await residency.hold(THREAD_A, 401);
  await residency.hold(THREAD_A, 402);
  await residency.hold(THREAD_A, 403);
  const sessionKey = Array.from(fx.storage.keys())[0];
  assert.ok(sessionKey !== undefined);
  const alarm = fx.alarmCreated.at(-1);
  assert.ok(alarm !== undefined);

  // Tab 401 is closed, tab 403 is already autoDiscardable: true despite update error -> both dropped.
  // Tab 400 fails tabs.update transiently while open & false -> retained with 5s retry backoff.
  fx.tabs.delete(401);
  fx.getTab(403).autoDiscardable = true;
  fx.setFailRestoreTab(403);
  await residency.releaseTab(403);
  fx.setFailRestoreTab(400);
  await residency.releaseTab(401);
  await residency.releaseTab(400);

  const persisted = fx.storage.get(sessionKey);
  assert.ok(Array.isArray(persisted));
  const persistedTabs = persisted.map((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return null;
    const tab: unknown = Reflect.get(entry, 'tab');
    return typeof tab === 'number' ? tab : null;
  });
  assert.deepEqual(persistedTabs, [400, 402]);
  assert.equal(fx.alarmCreated.at(-1)?.when, clock + 5_000);

  // Sibling THREAD_A activity on tab 402 MUST NOT cancel or postpone tab 400's pending retry.
  clock += 2_000;
  await residency.hold(THREAD_A, 402);
  assert.equal(fx.alarmCreated.at(-1)?.when, 305_000);

  // Once drag ends and retryAt (305_000) arrives, alarm restores tab 400 while tab 402 stays held.
  fx.setFailRestoreTab(null);
  clock = 305_000;
  fx.fireAlarm(alarm.name);
  await flushQueue(residency);
  assert.equal(fx.tabs.get(400)?.autoDiscardable, true);
  assert.equal(fx.tabs.get(402)?.autoDiscardable, false);

  // Persistent restore failure backs off through 6 attempts and stops instead of looping forever.
  fx.setFailRestoreTab(402);
  await residency.releaseTab(402); // attempt 1 -> +5s
  for (const delay of [5_000, 15_000, 30_000, 60_000, 120_000, 300_000]) {
    clock += delay;
    fx.fireAlarm(alarm.name);
    await flushQueue(residency);
  }
  fx.setFailRestoreTab(null);
  assert.equal(fx.storage.size, 0);

  // Rollback restore failure when persist() fails on a new hold retains tab 404 in memory + schedules retry.
  fx.addTab(404, 'https://example.test/persist-and-drag');
  fx.setFailStorageSet(true);
  fx.setFailRestoreTab(404);
  await residency.hold(THREAD_A, 404);
  assert.equal(fx.tabs.get(404)?.autoDiscardable, false);
  assert.equal(fx.alarmCreated.at(-1)?.when, clock + 5_000);
  fx.setFailStorageSet(false);
  fx.setFailRestoreTab(null);
  clock += 5_000;
  fx.fireAlarm(alarm.name);
  await flushQueue(residency);
  assert.equal(fx.tabs.get(404)?.autoDiscardable, true);
  assert.equal(fx.storage.size, 0);
});
