import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  agentCreatedTab,
  initializeAgentTabGroups,
  preferredAgentWindow,
} from '../../extension/agent-tab-groups.ts';

void it('groups task-created tabs with neutral labels and releases only journaled groups on restart', async (t) => {
  const previousChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  t.after(() => {
    if (previousChrome === undefined)
      Reflect.deleteProperty(globalThis, 'chrome');
    else Object.defineProperty(globalThis, 'chrome', previousChrome);
  });
  const restored = Promise.withResolvers<undefined>();
  let updated = Promise.withResolvers<undefined>();
  const ungrouped: number[][] = [];
  const grouped: { tab: number; group: number }[] = [];
  const titles: string[] = [];
  const ledger: unknown[] = [];
  const windows = new Map<number, number>();
  let nextGroup = 40;
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: {
      storage: {
        session: {
          get: () =>
            Promise.resolve({
              'agent-tab-groups-v1': [{ id: 11, window: 1 }],
            }),
          remove: () => {
            restored.resolve(undefined);
            return Promise.resolve();
          },
          set: (value: unknown) => {
            ledger.push(value);
            return Promise.resolve();
          },
        },
      },
      tabs: {
        query: () => Promise.resolve([{ id: 10 }]),
        ungroup: (tabs: number[]) => {
          ungrouped.push(tabs);
          return Promise.resolve();
        },
        get: (tab: number) =>
          Promise.resolve({
            id: tab,
            windowId: tab < 30 ? 1 : 2,
            incognito: false,
          }),
        group: (options: {
          tabIds: number;
          groupId?: number;
          createProperties?: { windowId: number };
        }) => {
          const group = options.groupId ?? nextGroup++;
          if (options.createProperties !== undefined)
            windows.set(group, options.createProperties.windowId);
          grouped.push({ tab: options.tabIds, group });
          return Promise.resolve(group);
        },
      },
      tabGroups: {
        onRemoved: { addListener: () => undefined },
        get: (group: number) =>
          Promise.resolve({ windowId: windows.get(group) }),
        update: (_group: number, value: { title: string }) => {
          titles.push(value.title);
          updated.resolve(undefined);
          return Promise.resolve();
        },
      },
    },
  });
  initializeAgentTabGroups();
  await restored.promise;
  assert.deepEqual(ungrouped, [[10]]);
  assert.equal(grouped.length, 0);

  const firstTask = agentCreatedTab('1234567890abcdef1234567890abcdef');
  firstTask(21);
  await updated.promise;
  assert.deepEqual(grouped, [{ tab: 21, group: 40 }]);
  assert.equal(titles.at(-1), 'Ventrilo · 12345678');

  updated = Promise.withResolvers<undefined>();
  firstTask(22);
  await updated.promise;
  assert.deepEqual(grouped.at(-1), { tab: 22, group: 40 });

  updated = Promise.withResolvers<undefined>();
  const secondTask = agentCreatedTab(
    'fedcba0987654321fedcba0987654321',
    'Research flight options',
  );
  secondTask(31);
  await updated.promise;
  assert.deepEqual(grouped.at(-1), { tab: 31, group: 41 });
  assert.equal(titles.at(-1), 'Research flight options');
  assert.deepEqual(ledger.at(-1), {
    'agent-tab-groups-v1': [
      { id: 40, window: 1 },
      { id: 41, window: 2 },
    ],
  });
  assert.deepEqual(ungrouped, [[10]]);
});

void it('preferredAgentWindow returns the most recent active normal non-incognito group window', async (t) => {
  const previousChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  t.after(() => {
    if (previousChrome === undefined)
      Reflect.deleteProperty(globalThis, 'chrome');
    else Object.defineProperty(globalThis, 'chrome', previousChrome);
  });

  const thread = 'abcdef0123456789abcdef0123456789';
  assert.equal(await preferredAgentWindow(thread), undefined);

  const tabWindows = new Map<number, number>([
    [101, 10],
    [201, 20],
    [301, 30],
  ]);
  const groupWindows = new Map<number, number>();
  const windowStates = new Map<
    number,
    { id: number; incognito: boolean; type: string }
  >([
    [10, { id: 10, incognito: false, type: 'normal' }],
    [20, { id: 20, incognito: false, type: 'normal' }],
    [30, { id: 30, incognito: false, type: 'normal' }],
  ]);
  const missingGroups = new Set<number>();
  let nextGroup = 80;
  let updated = Promise.withResolvers<undefined>();

  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: {
      storage: {
        session: {
          set: () => Promise.resolve(),
        },
      },
      tabs: {
        get: (tab: number) =>
          Promise.resolve({
            id: tab,
            windowId: tabWindows.get(tab) ?? 10,
            incognito: false,
          }),
        group: (options: {
          tabIds: number;
          groupId?: number;
          createProperties?: { windowId: number };
        }) => {
          const group = options.groupId ?? nextGroup++;
          if (options.createProperties !== undefined)
            groupWindows.set(group, options.createProperties.windowId);
          return Promise.resolve(group);
        },
      },
      tabGroups: {
        get: (group: number) => {
          if (missingGroups.has(group))
            return Promise.reject(new Error('No group with id'));
          const windowId = groupWindows.get(group);
          return windowId === undefined
            ? Promise.reject(new Error('Unknown group'))
            : Promise.resolve({ windowId });
        },
        update: () => {
          updated.resolve(undefined);
          return Promise.resolve();
        },
      },
      windows: {
        get: (windowId: number) => {
          const win = windowStates.get(windowId);
          return win === undefined
            ? Promise.reject(new Error('No window with id'))
            : Promise.resolve(win);
        },
      },
    },
  });

  const openInThread = agentCreatedTab(thread);
  for (const tab of [101, 201, 301]) {
    updated = Promise.withResolvers<undefined>();
    openInThread(tab);
    await updated.promise;
  }

  assert.equal(await preferredAgentWindow(thread), 30);

  // Skip closed/missing group 82 (window 30) and incognito window 20 -> falls back to 10.
  missingGroups.add(82);
  windowStates.set(20, { id: 20, incognito: true, type: 'normal' });
  assert.equal(await preferredAgentWindow(thread), 10);

  // Skip non-normal windows -> returns undefined when no eligible window remains.
  windowStates.set(10, { id: 10, incognito: false, type: 'popup' });
  assert.equal(await preferredAgentWindow(thread), undefined);
});
