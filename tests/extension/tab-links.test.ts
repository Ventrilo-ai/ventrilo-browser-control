import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';

import { BrowserOperationError } from '../../src/browser-bridge/index.ts';
import { closeTabs, openLink } from '../../extension/tab-links.ts';
import {
  clearAccountPageExclusions,
  excludedPage,
  finishLegacyPageExclusions,
  loadLegacyPageExclusions,
  protectHostedAccountControls,
  readLegacyPageExclusions,
  tabExcluded,
  tabPrivacyReason,
  useAccountPageExclusions,
} from '../../extension/page-privacy.ts';

function holdPrivacyCheck(context: TestContext, tabToHold = 1) {
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<Record<string, unknown>>();
  const create = context.mock.fn(() => Promise.resolve({ id: 2 }));
  const remove = context.mock.fn(() => Promise.resolve());
  const tabs: {
    id: number;
    incognito: boolean;
    windowId: number;
    url: string;
    pendingUrl?: string;
  }[] = [
    { id: 1, incognito: false, windowId: 1, url: 'https://source.example/' },
    { id: 2, incognito: false, windowId: 1, url: 'https://ordinary.example/' },
  ];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  context.after(() => {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'chrome');
    else Object.defineProperty(globalThis, 'chrome', previous);
  });
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: {
      tabs: {
        get: (tab: number) =>
          Promise.resolve(tabs.find(({ id }) => id === tab)),
        query: () => Promise.resolve(tabs),
        create,
        remove,
      },
      storage: {
        local: { get: () => Promise.resolve({}) },
        session: {
          get(key: string) {
            if (!key.endsWith(`:${String(tabToHold)}`))
              return Promise.resolve({});
            entered.resolve(undefined);
            return release.promise;
          },
        },
      },
    },
  });
  return {
    entered: entered.promise,
    release: () => {
      release.resolve({});
    },
    create,
    remove,
    tabs,
  };
}

void it('does not open a tab after the browser is removed during validation', async (context) => {
  const fixture = holdPrivacyCheck(context);
  const removal = new AbortController();
  const opened = openLink(
    { tab: 1, url: 'https://destination.example/' },
    () => undefined,
    removal.signal,
  );
  await fixture.entered;
  removal.abort(new Error('Browser removed.'));
  fixture.release();
  await assert.rejects(opened, /Browser removed/u);
  assert.equal(fixture.create.mock.callCount(), 0);
});

void it('does not close validated tabs after the browser is removed', async (context) => {
  const fixture = holdPrivacyCheck(context);
  const removal = new AbortController();
  const closed = closeTabs({ tabs: [1] }, removal.signal);
  await fixture.entered;
  removal.abort(new Error('Browser removed.'));
  fixture.release();
  await assert.rejects(closed, /Browser removed/u);
  assert.equal(fixture.remove.mock.callCount(), 0);
});

void it('keeps the configured Worker origin out of browser actions', async (context) => {
  const fixture = holdPrivacyCheck(context);
  protectHostedAccountControls('https://settings.example');
  const blocked = openLink({
    tab: 1,
    url: 'https://settings.example/authorize?state=fixture',
  });
  await fixture.entered;
  fixture.release();
  await assert.rejects(
    blocked,
    /unavailable under Ventrilo’s page exclusions/u,
  );
  assert.equal(fixture.create.mock.callCount(), 0);

  for (const url of [
    'https://settings.example/',
    'https://settings.example/setup',
    'https://settings.example./connect-browser',
    'https://settings.example:443/monitor/',
    'http://settings.example/setup',
    'http://settings.example:80/setup',
    'http://settings.example./setup',
  ]) {
    await assert.rejects(
      openLink({ tab: 1, url }),
      /unavailable under Ventrilo’s page exclusions/u,
      url,
    );
  }
  assert.equal(excludedPage('view-source:http://settings.example/setup'), true);
  assert.equal(
    excludedPage('filesystem:https://settings.example/temporary/doc'),
    true,
  );
  assert.equal(
    excludedPage(
      'view-source:view-source:view-source:view-source:view-source:https://settings.example/setup',
    ),
    true,
  );
  assert.equal(
    excludedPage(
      'view-source:view-source:view-source:view-source:view-source:https://ordinary.example/five',
    ),
    true,
  );
  assert.equal(excludedPage('view-source:not-a-url'), false);
  assert.equal(fixture.create.mock.callCount(), 0);
  for (const url of [
    'https://ordinary.example/authorize',
    'https://settings.example:8443/setup',
    'http://settings.example:8080/setup',
    'http://settings.example:443/setup',
  ]) {
    assert.equal(await openLink({ tab: 1, url }), 2, url);
  }
});

void it('scopes Worker origin http downgrade to default port and loopback aliases to exact port', (context) => {
  context.after(() => {
    protectHostedAccountControls('https://settings.example');
  });

  // Explicit-port HTTPS origin does not reserve http: downgrade or default port.
  protectHostedAccountControls('https://settings.example:8443');
  assert.equal(excludedPage('https://settings.example:8443/monitor'), true);
  assert.equal(excludedPage('https://settings.example.:8443/monitor'), true);
  assert.equal(excludedPage('http://settings.example:8443/monitor'), false);
  assert.equal(excludedPage('http://settings.example/monitor'), false);
  assert.equal(excludedPage('https://settings.example/monitor'), false);

  // Loopback origin reserves all loopback aliases strictly on the exact port.
  protectHostedAccountControls('http://127.0.0.1:47821');
  for (const reserved of [
    'http://127.0.0.1:47821/monitor',
    'http://127.0.0.2:47821/setup',
    'http://localhost:47821/monitor',
    'http://localhost.:47821/monitor',
    'http://sub.localhost:47821/monitor',
    'http://[::1]:47821/monitor',
    'http://[::ffff:127.0.0.1]:47821/monitor',
    'http://[::ffff:7f00:1]:47821/monitor',
    'http://0.0.0.0:47821/monitor',
    'http://[::]:47821/monitor',
    'view-source:http://localhost:47821/monitor',
  ])
    assert.equal(excludedPage(reserved), true, reserved);

  for (const allowed of [
    'http://127.0.0.1:3000/',
    'http://localhost:5173/',
    'http://[::1]:8080/',
    'http://localhost/',
    'http://127.example.com:47821/',
    'https://localhost:47821/',
  ])
    assert.equal(excludedPage(allowed), false, allowed);
});

void it('checks tab.pendingUrl in tabExcluded, tabPrivacyReason, openLink, and closeTabs', async (context) => {
  const fixture = holdPrivacyCheck(context);
  context.after(clearAccountPageExclusions);
  useAccountPageExclusions('fixture-account', crypto.randomUUID(), {
    revision: 1,
    exclusions: { domains: ['bank.example'], pages: [] },
  });

  assert.equal(
    tabExcluded({
      url: 'https://source.example/',
      pendingUrl: 'https://bank.example/login',
    }),
    true,
  );
  assert.equal(
    tabExcluded({
      url: 'https://source.example/',
      pendingUrl: 'view-source:https://bank.example/login',
    }),
    true,
  );
  assert.equal(
    tabExcluded({
      url: 'https://source.example/',
      pendingUrl:
        'view-source:view-source:view-source:view-source:view-source:https://ordinary.example/five',
    }),
    true,
  );
  assert.equal(
    tabExcluded({
      url: 'https://source.example/',
      pendingUrl: 'https://ordinary.example/',
    }),
    false,
  );

  const first = fixture.tabs[0];
  assert.ok(first);
  first.pendingUrl = 'https://bank.example/transfer';

  const reasonPromise = tabPrivacyReason(1);
  await fixture.entered;
  fixture.release();
  assert.match((await reasonPromise) ?? '', /page exclusions/u);

  const closed = await closeTabs(
    { tabs: [1, 2] },
    new AbortController().signal,
  );
  assert.deepEqual(
    closed.results.map(({ tab, status }) => ({ tab, status })),
    [
      { tab: 1, status: 'not_sent' },
      { tab: 2, status: 'closed' },
    ],
  );
  assert.deepEqual(
    fixture.remove.mock.calls.map(({ arguments: args }) => args),
    [[[2]]],
  );

  await assert.rejects(
    openLink({ tab: 1, url: 'https://destination.example/' }),
    /page exclusions/u,
  );
  assert.equal(fixture.create.mock.callCount(), 0);
});

void it('keeps an ordinary sibling eligible when a new exclusion arrives during bulk close preflight', async (context) => {
  const fixture = holdPrivacyCheck(context);
  context.after(clearAccountPageExclusions);
  const closed = closeTabs({ tabs: [1, 2] }, new AbortController().signal);
  await fixture.entered;
  useAccountPageExclusions('fixture-account', crypto.randomUUID(), {
    revision: 1,
    exclusions: { domains: ['source.example'], pages: [] },
  });
  fixture.release();
  const { results } = await closed;
  assert.deepEqual(
    results.map(({ tab, status }) => ({ tab, status })),
    [
      { tab: 1, status: 'not_sent' },
      { tab: 2, status: 'closed' },
    ],
  );
  assert.deepEqual(
    fixture.remove.mock.calls.map(({ arguments: args }) => args),
    [[[2]]],
  );
});

void it('reads current native tab URLs after waiting for the whole batch preflight', async (context) => {
  const fixture = holdPrivacyCheck(context, 2);
  context.after(clearAccountPageExclusions);
  useAccountPageExclusions('fixture-account', crypto.randomUUID(), {
    revision: 1,
    exclusions: { domains: ['excluded.example'], pages: [] },
  });
  const closed = closeTabs({ tabs: [1, 2] }, new AbortController().signal);
  await fixture.entered;
  const first = fixture.tabs[0];
  assert.ok(first);
  first.url = 'https://excluded.example/';
  fixture.release();
  assert.equal((await closed).results[0]?.status, 'not_sent');
  assert.deepEqual(
    fixture.remove.mock.calls.map(({ arguments: args }) => args),
    [[[2]]],
  );
});

void it('opens a url without tab in explicit windowId or last-focused non-incognito normal window', async (context) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  context.after(() => {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'chrome');
    else Object.defineProperty(globalThis, 'chrome', previous);
  });

  const createdCalls: unknown[] = [];
  let nextTab = 50;
  let allWindows: { id?: number; incognito: boolean; type: string }[] = [
    { id: 1, incognito: true, type: 'normal' },
    { id: 2, incognito: false, type: 'normal' },
    { id: 3, incognito: false, type: 'normal' },
  ];
  let lastFocused: { id?: number; incognito: boolean; type: string } = {
    id: 3,
    incognito: false,
    type: 'normal',
  };

  const getAll = context.mock.fn(() => Promise.resolve(allWindows));
  const getLastFocused = context.mock.fn(() => Promise.resolve(lastFocused));

  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: {
      tabs: {
        create(options: unknown) {
          createdCalls.push(options);
          return Promise.resolve({ id: nextTab++ });
        },
      },
      windows: {
        getAll,
        getLastFocused,
      },
    },
  });

  // 1. Explicit windowId bypasses windows enumeration and has no openerTabId.
  const createdTabs: number[] = [];
  const firstTab = await openLink(
    { url: 'https://example.test/explicit', windowId: 77 },
    (tab) => {
      createdTabs.push(tab);
    },
  );
  assert.equal(firstTab, 50);
  assert.deepEqual(createdTabs, [50]);
  assert.equal(getAll.mock.callCount(), 0);
  assert.deepEqual(createdCalls.at(-1), {
    url: 'https://example.test/explicit',
    active: false,
    windowId: 77,
  });

  // 2. Without windowId, picks last-focused non-incognito normal window (3).
  const secondTab = await openLink({ url: 'https://example.test/focused' });
  assert.equal(secondTab, 51);
  assert.deepEqual(createdCalls.at(-1), {
    url: 'https://example.test/focused',
    active: false,
    windowId: 3,
  });

  // 3. When last-focused is a brand-new regular window absent from getAll, still selects it.
  lastFocused = { id: 99, incognito: false, type: 'normal' };
  const focusedBrandNewTab = await openLink({
    url: 'https://example.test/brand-new-window',
  });
  assert.equal(focusedBrandNewTab, 52);
  assert.deepEqual(createdCalls.at(-1), {
    url: 'https://example.test/brand-new-window',
    active: false,
    windowId: 99,
  });

  // 4. When last-focused is incognito, falls back to first non-incognito normal window (2).
  lastFocused = { id: 1, incognito: true, type: 'normal' };
  const thirdTab = await openLink({ url: 'https://example.test/fallback' });
  assert.equal(thirdTab, 53);
  assert.deepEqual(createdCalls.at(-1), {
    url: 'https://example.test/fallback',
    active: false,
    windowId: 2,
  });

  // 5. When only incognito or no regular windows exist, throws no-browser-window (not-attempted).
  for (const windowsList of [
    [],
    [{ id: 1, incognito: true, type: 'normal' }],
  ]) {
    allWindows = windowsList;
    await assert.rejects(
      openLink({ url: 'https://example.test/no-window' }),
      (cause: unknown) =>
        cause instanceof BrowserOperationError &&
        cause.failure.code === 'no-browser-window' &&
        cause.failure.action?.status === 'not-attempted',
    );
  }
  assert.equal(createdCalls.length, 4);
});

void it('rechecks page exclusions after window lookup when a policy update arrives mid-flight', async (context) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  context.after(() => {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'chrome');
    else Object.defineProperty(globalThis, 'chrome', previous);
  });
  context.after(clearAccountPageExclusions);

  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<{
    id: number;
    incognito: boolean;
    type: string;
  }>();
  const create = context.mock.fn(() => Promise.resolve({ id: 99 }));
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: {
      tabs: { create },
      windows: {
        getLastFocused: () => {
          entered.resolve(undefined);
          return release.promise;
        },
        getAll: () => Promise.resolve([]),
      },
    },
  });

  const pending = openLink({ url: 'https://late-excluded.example/page' });
  await entered.promise;
  useAccountPageExclusions('fixture-account', crypto.randomUUID(), {
    revision: 1,
    exclusions: { domains: ['late-excluded.example'], pages: [] },
  });
  release.resolve({ id: 5, incognito: false, type: 'normal' });

  await assert.rejects(
    pending,
    (cause: unknown) =>
      cause instanceof BrowserOperationError &&
      cause.failure.code === 'page-private' &&
      cause.failure.action?.status === 'not-attempted',
  );
  assert.equal(create.mock.callCount(), 0);
});

void it('enforces page exclusions on openLink without tab before checking Chrome windows', async (context) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  context.after(() => {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'chrome');
    else Object.defineProperty(globalThis, 'chrome', previous);
  });
  context.after(clearAccountPageExclusions);

  const create = context.mock.fn(() => Promise.resolve({ id: 99 }));
  const getAll = context.mock.fn(() =>
    Promise.resolve([{ id: 2, incognito: false, type: 'normal' }]),
  );
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: {
      tabs: { create },
      windows: { getAll, getLastFocused: getAll },
    },
  });

  useAccountPageExclusions('fixture-account', crypto.randomUUID(), {
    revision: 1,
    exclusions: { domains: ['private.example'], pages: [] },
  });

  await assert.rejects(
    openLink({ url: 'https://private.example/account' }),
    (cause: unknown) =>
      cause instanceof BrowserOperationError &&
      cause.failure.code === 'page-private' &&
      cause.failure.action?.status === 'not-attempted',
  );
  assert.equal(create.mock.callCount(), 0);
  assert.equal(getAll.mock.callCount(), 0);
});

void it('loads legacy chrome.storage.local dot-malformed exclusions without throwing and finishes import after pruning', async (context) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  context.after(() => {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'chrome');
    else Object.defineProperty(globalThis, 'chrome', previous);
  });
  context.after(clearAccountPageExclusions);

  const localStore = new Map<string, unknown>([
    [
      'ventrilo-page-exclusions',
      {
        domains: ['.legacy.example', '.', 'bank.example'],
        pages: ['https://.legacy.example/a', 'https://vault.example/secret/'],
      },
    ],
    ['ventrilo-page-exclusions-legacy-owner', 'acct-1'],
  ]);
  const removed: string[] = [];
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: {
      storage: {
        local: {
          get: (keys: readonly string[]) =>
            Promise.resolve(
              Object.fromEntries(
                keys
                  .filter((key) => localStore.has(key))
                  .map((key) => [key, localStore.get(key)]),
              ),
            ),
          set: (entries: Readonly<Record<string, unknown>>) => {
            for (const [k, v] of Object.entries(entries)) localStore.set(k, v);
            return Promise.resolve();
          },
          remove: (keys: readonly string[]) => {
            for (const key of keys) {
              localStore.delete(key);
              removed.push(key);
            }
            return Promise.resolve();
          },
        },
      },
    },
  });

  await loadLegacyPageExclusions(() => Promise.resolve('acct-1'));
  const generation = crypto.randomUUID();
  useAccountPageExclusions('acct-1', generation, {
    revision: 1,
    exclusions: { domains: [], pages: [] },
  });
  assert.deepEqual(readLegacyPageExclusions(generation), {
    domains: ['.legacy.example', '.', 'bank.example'],
    pages: ['https://.legacy.example/a', 'https://vault.example/secret'],
  });
  // Before valid rules are imported, finishLegacyPageExclusions stays false.
  assert.equal(await finishLegacyPageExclusions(generation), false);

  // Once valid rules are saved to the account (with malformed legacy dots pruned),
  // finishLegacyPageExclusions clears chrome.storage.local and returns true.
  useAccountPageExclusions('acct-1', generation, {
    revision: 2,
    exclusions: {
      domains: ['bank.example'],
      pages: ['https://vault.example/secret'],
    },
  });
  assert.equal(await finishLegacyPageExclusions(generation), true);
  assert.deepEqual(removed, [
    'ventrilo-page-exclusions',
    'ventrilo-page-exclusions-legacy-owner',
  ]);
  assert.equal(readLegacyPageExclusions(generation), null);
});
