import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  eraseAccountData,
  eraseDeletedAccounts,
  hasEnabledAccount,
  resumeAccountCleanup,
  type AccountDataStorage,
  type AccountStates,
} from '../../extension/account-data.ts';
import {
  clearUninstallUrlForRemovedAccount,
  controlledTabsKey,
  currentAuthorizeDocument,
  currentConnectDocument,
  currentLocalCliDocument,
  currentMonitorDocument,
  executeFocusTab,
  focusTabTimeoutMs,
  hasControlledTab,
  installLanding,
  isEligibleControlledTab,
  readBrowserPageRequest,
  readChromeProfileEmail,
  readLocalCliPageRequest,
  recordControlledTab,
  syncBrowserUninstallUrl,
  type FocusableChromeTab,
  type FocusableChromeWindow,
  type FocusTabDependencies,
} from '../../extension/browser-installation.ts';

const origin = 'https://mcp-fixture.example';
const sender = {
  origin,
  url: `${origin}/monitor/#browser=other`,
  frameId: 0,
  documentLifecycle: 'active',
  tab: { id: 1, incognito: false },
} satisfies Parameters<typeof readBrowserPageRequest>[1];
const requests = [
  { type: 'identify-browser' },
  { type: 'extension-installed' },
];

function installChrome(context: TestContext, value: unknown): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  context.after(() => {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'chrome');
    else Object.defineProperty(globalThis, 'chrome', previous);
  });
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value });
}

void test('browser reconnect is scoped to the active hosted Monitor', () => {
  const page = { ...sender, documentId: 'monitor-document' };
  for (const action of ['check', 'start']) {
    const request = { type: 'reconnect-browser', action };
    assert.deepEqual(readBrowserPageRequest(request, page, origin), request);
    assert.equal(readBrowserPageRequest(request, sender, origin), null);
    assert.equal(
      readBrowserPageRequest(
        request,
        { ...page, url: origin + '/connect-browser' },
        origin,
      ),
      null,
    );
    assert.equal(
      readBrowserPageRequest(request, { ...page, frameId: 1 }, origin),
      null,
    );
  }
});

void test('local file management requires the actual active hosted Monitor document', async (context) => {
  const request = {
    type: 'browser-files',
    action: 'clear',
    generation: '58468bb5-12f4-4215-bd95-1dd34a984709',
  };
  const page = { ...sender, documentId: 'monitor-document' };
  assert.deepEqual(readBrowserPageRequest(request, page, origin), request);
  assert.equal(readBrowserPageRequest(request, sender, origin), null);
  assert.equal(
    readBrowserPageRequest(
      request,
      { ...page, url: `${origin}/setup` },
      origin,
    ),
    null,
  );
  assert.equal(
    readBrowserPageRequest({ ...request, browser: 'other' }, page, origin),
    null,
  );
  const limitChange = {
    ...request,
    action: 'set-limit',
    limit_bytes: 15_000_000_000,
  };
  assert.deepEqual(
    readBrowserPageRequest(limitChange, page, origin),
    limitChange,
  );
  assert.deepEqual(
    readBrowserPageRequest(
      { ...limitChange, limit_bytes: 50_000_000 },
      page,
      origin,
    ),
    { ...limitChange, limit_bytes: 50_000_000 },
  );
  for (const limit_bytes of [
    0,
    -1,
    1,
    49_999_999,
    1.2,
    Number.MAX_SAFE_INTEGER + 1,
  ])
    assert.equal(
      readBrowserPageRequest({ ...limitChange, limit_bytes }, page, origin),
      null,
    );
  assert.equal(readBrowserPageRequest(limitChange, sender, origin), null);
  let frame = { ...page };
  installChrome(context, {
    webNavigation: { getFrame: () => Promise.resolve(frame) },
  });
  assert.equal(await currentMonitorDocument(page, origin), true);
  frame = { ...frame, documentId: 'replacement' };
  assert.equal(await currentMonitorDocument(page, origin), false);
});

void test('reads the primary Chrome email without requiring Sync and tolerates an unavailable API', async (context) => {
  const warning = context.mock.method(console, 'warn', () => undefined);
  let email = 'Me@Example.test';
  const api = {
    getProfileUserInfo(options: unknown) {
      assert.deepEqual(options, { accountStatus: 'ANY' });
      return Promise.resolve({ email, id: 'unused' });
    },
  };
  installChrome(context, { identity: api });
  assert.equal(await readChromeProfileEmail(), 'me@example.test');
  email = '';
  assert.equal(await readChromeProfileEmail(), undefined);
  assert.equal(warning.mock.callCount(), 0);
  Reflect.deleteProperty(api, 'getProfileUserInfo');
  assert.equal(await readChromeProfileEmail(), undefined);
  assert.equal(warning.mock.callCount(), 1);
});

for (const request of requests) {
  void test(`${request.type} admits only active top-level pages on the configured origin`, () => {
    for (const url of [
      sender.url,
      `${origin}/monitor`,
      `${origin}/setup`,
      `${origin}/connect-browser?return=/setup`,
    ])
      assert.deepEqual(
        readBrowserPageRequest(request, { ...sender, url }, origin),
        request,
      );

    const otherOrigin = 'https://mcp-other.example';
    const rejected = [
      { ...sender, origin: otherOrigin },
      { ...sender, origin: 'null' },
      { ...sender, url: `${origin}.attacker.example/setup` },
      { ...sender, url: `${otherOrigin}/monitor/` },
      { ...sender, url: `${origin}/monitor/state` },
      { ...sender, url: `${origin}/setup/status` },
      { ...sender, url: `${origin}/setup/app-connection` },
      { ...sender, url: `${origin}/unknown-page` },
      { ...sender, url: `${origin}/authorizer` },
      { ...sender, url: `${otherOrigin}/setup` },
      { ...sender, url: `${origin}/authorize`, frameId: 1 },
      { ...sender, frameId: 1 },
      { ...sender, documentLifecycle: 'prerender' },
      { ...sender, tab: { id: 1, incognito: true } },
      { ...sender, tab: { incognito: false } },
      { ...sender, id: 'another-extension' },
    ] satisfies readonly Parameters<typeof readBrowserPageRequest>[1][];
    for (const foreignSender of rejected)
      assert.equal(
        readBrowserPageRequest(request, foreignSender, origin),
        null,
      );

    for (const malformed of [null, {}, { ...request, browser: 'other' }])
      assert.equal(readBrowserPageRequest(malformed, sender, origin), null);
  });
}

void test('only the authorization page can start waiting for an AI app', async (context) => {
  const page = {
    ...sender,
    url: `${origin}/authorize?state=fixture`,
    documentId: 'approval',
  };
  const presence = { type: 'extension-installed' };
  assert.deepEqual(readBrowserPageRequest(presence, page, origin), presence);
  const watch = {
    type: 'watch-app-connection',
    attempt: '58468bb5-12f4-4215-bd95-1d34a9847709',
    accountStamp: 'a'.repeat(64),
  };
  const reveal = { type: 'open-monitor' };
  const waiting = { ...page, url: `${origin}/setup/app-connection` };
  assert.deepEqual(readBrowserPageRequest(watch, page, origin), watch);
  assert.deepEqual(readBrowserPageRequest(reveal, waiting, origin), reveal);
  assert.equal(readBrowserPageRequest(watch, waiting, origin), null);
  assert.equal(readBrowserPageRequest(reveal, page, origin), null);
  assert.equal(readBrowserPageRequest(reveal, sender, origin), null);
  // Missing documentId is rejected for both watch-app-connection and open-monitor.
  assert.equal(
    readBrowserPageRequest(watch, { ...sender, url: page.url }, origin),
    null,
  );
  assert.equal(
    readBrowserPageRequest(reveal, { ...sender, url: waiting.url }, origin),
    null,
  );
  for (const request of [
    { type: 'identify-browser' },
    { type: 'connect-browser', idToken: 'fixture-token' },
    { type: 'connect-browser-session', sessionStamp: 'a'.repeat(64) },
    { type: 'read-legacy-exclusions' },
  ])
    assert.equal(readBrowserPageRequest(request, page, origin), null);

  let frame = {
    documentId: page.documentId,
    url: page.url,
    documentLifecycle: 'active',
  };
  installChrome(context, {
    webNavigation: { getFrame: () => Promise.resolve(frame) },
  });
  assert.equal(await currentAuthorizeDocument(page, origin), true);
  frame = { ...frame, documentId: 'other-approval' };
  assert.equal(await currentAuthorizeDocument(page, origin), false);
  frame = {
    ...frame,
    documentId: page.documentId,
    documentLifecycle: 'cached',
  };
  assert.equal(await currentAuthorizeDocument(page, origin), false);
  frame = { ...frame, documentLifecycle: 'active', url: `${origin}/monitor/` };
  assert.equal(await currentAuthorizeDocument(page, origin), false);
});

void test('legacy page exclusion messages require an active Monitor documentId', () => {
  const page = { ...sender, documentId: 'monitor-document' };
  const generation = '58468bb5-12f4-4215-bd95-1dd34a984709';
  for (const request of [
    { type: 'read-legacy-exclusions', generation },
    { type: 'finish-legacy-exclusions', generation },
  ]) {
    assert.deepEqual(readBrowserPageRequest(request, page, origin), request);
    assert.deepEqual(
      readBrowserPageRequest(
        request,
        { ...page, url: `${origin}/monitor` },
        origin,
      ),
      request,
    );
    assert.equal(readBrowserPageRequest(request, sender, origin), null);
    assert.equal(
      readBrowserPageRequest(
        request,
        { ...page, url: `${origin}/setup` },
        origin,
      ),
      null,
    );
    assert.equal(
      readBrowserPageRequest(request, { ...page, frameId: 1 }, origin),
      null,
    );
  }
});

void test('only the hosted Connect page can request enrollment and the extension chooses its own installation', () => {
  const request = { type: 'connect-browser', idToken: 'fixture-token' };
  const connectSender = {
    ...sender,
    url: `${origin}/connect-browser`,
    documentId: 'connect-document',
  };
  assert.deepEqual(
    readBrowserPageRequest(request, connectSender, origin),
    request,
  );
  assert.equal(readBrowserPageRequest(request, sender, origin), null);
  assert.equal(
    readBrowserPageRequest(
      request,
      { ...sender, url: connectSender.url },
      origin,
    ),
    null,
  );
  assert.equal(
    readBrowserPageRequest(request, { ...connectSender, frameId: 1 }, origin),
    null,
  );
  assert.equal(
    readBrowserPageRequest(
      { ...request, browser: 'other' },
      connectSender,
      origin,
    ),
    null,
  );
});

void test('enrollment rechecks the same active Connect document immediately before dispatch', async (context) => {
  const page = {
    ...sender,
    url: `${origin}/connect-browser`,
    documentId: 'connect-document',
  };
  let frame = {
    documentId: page.documentId,
    url: page.url,
    documentLifecycle: 'active',
  };
  installChrome(context, {
    webNavigation: { getFrame: () => Promise.resolve(frame) },
  });
  assert.equal(await currentConnectDocument(page, origin), true);
  frame = { ...frame, documentId: 'new-connect-document' };
  assert.equal(await currentConnectDocument(page, origin), false);
  frame = {
    ...frame,
    documentId: page.documentId,
    documentLifecycle: 'cached',
  };
  assert.equal(await currentConnectDocument(page, origin), false);
  frame = { ...frame, documentLifecycle: 'active', url: `${origin}/setup` };
  assert.equal(await currentConnectDocument(page, origin), false);
});

void test('monitor-capabilities and focus-tab require the active top-level hosted Monitor document and valid fields', () => {
  const page = { ...sender, documentId: 'monitor-document' };
  assert.deepEqual(
    readBrowserPageRequest({ type: 'monitor-capabilities' }, page, origin),
    { type: 'monitor-capabilities' },
  );
  assert.equal(
    readBrowserPageRequest({ type: 'monitor-capabilities' }, sender, origin),
    null,
  );
  assert.equal(
    readBrowserPageRequest(
      { type: 'monitor-capabilities' },
      { ...page, url: `${origin}/setup` },
      origin,
    ),
    null,
  );

  const baseTarget = {
    browser: '00000000-0000-4000-8000-000000000001',
    generation: '58468bb5-12f4-4215-bd95-1dd34a984709',
    thread: 'a'.repeat(32),
  };
  for (const tab of [0, 42]) {
    const request = { type: 'focus-tab', ...baseTarget, tab };
    assert.deepEqual(readBrowserPageRequest(request, page, origin), request);
    assert.deepEqual(
      readBrowserPageRequest(
        request,
        { ...page, url: `${origin}/monitor` },
        origin,
      ),
      request,
    );
  }
  const valid = { type: 'focus-tab', ...baseTarget, tab: 7 };
  // Missing documentId, non-Monitor pages, subframes, incognito, and foreign origins are rejected.
  for (const rejected of [
    sender,
    { ...page, url: `${origin}/setup` },
    { ...page, url: `${origin}/authorize?state=fixture` },
    { ...page, url: `${origin}/connect-browser` },
    { ...page, url: `${origin}/setup/app-connection` },
    { ...page, frameId: 1 },
    { ...page, documentLifecycle: 'prerender' },
    { ...page, tab: { id: 1, incognito: true } },
    { ...page, origin: 'https://other.example' },
    { ...page, id: 'another-extension' },
  ] satisfies readonly Parameters<typeof readBrowserPageRequest>[1][])
    assert.equal(readBrowserPageRequest(valid, rejected, origin), null);

  for (const malformed of [
    { type: 'focus-tab' },
    { type: 'focus-tab', tab: 7 },
    { type: 'focus-tab', ...baseTarget, tab: -1 },
    { type: 'focus-tab', ...baseTarget, tab: 1.5 },
    { type: 'focus-tab', ...baseTarget, tab: '7' },
    { type: 'focus-tab', ...baseTarget, browser: 'other', tab: 7 },
    { type: 'focus-tab', ...baseTarget, generation: 'bad', tab: 7 },
    { type: 'focus-tab', ...baseTarget, thread: 'short', tab: 7 },
    { type: 'focus-tab', ...baseTarget, tab: 7, extra: true },
  ])
    assert.equal(readBrowserPageRequest(malformed, page, origin), null);
});

void test('isEligibleControlledTab rejects incognito, non-HTTP(S), and excluded committed or pending URLs', () => {
  const excluded = (url: string): boolean => url.includes('bank.example');
  assert.equal(
    isEligibleControlledTab(
      { incognito: false, url: 'https://shop.example/cart' },
      excluded,
    ),
    true,
  );
  assert.equal(
    isEligibleControlledTab(
      {
        incognito: false,
        url: '',
        pendingUrl: 'https://shop.example/checkout',
      },
      excluded,
    ),
    true,
  );
  for (const ineligible of [
    { incognito: true, url: 'https://shop.example/cart' },
    { incognito: false, url: 'https://bank.example/account' },
    {
      incognito: false,
      url: 'https://shop.example/cart',
      pendingUrl: 'https://bank.example/pay',
    },
    { incognito: false, url: 'chrome://settings' },
    { incognito: false, url: 'about:blank' },
    { incognito: false, url: '' },
    { incognito: false },
  ])
    assert.equal(isEligibleControlledTab(ineligible, excluded), false);
});

void test('session controlled-tab ledger scopes focus targets to chrome.storage.session, skips no-op tail writes, prunes closed tabs before live eviction, and refuses corrupt records', async (context) => {
  const session = new Map<string, unknown>();
  let setCalls = 0;
  let openTabs: { readonly id: number }[] = [];
  const warning = context.mock.method(console, 'warn', () => undefined);
  installChrome(context, {
    storage: {
      session: {
        get: (key: string) =>
          Promise.resolve(session.has(key) ? { [key]: session.get(key) } : {}),
        set: (values: Record<string, unknown>) => {
          setCalls += 1;
          for (const [key, value] of Object.entries(values))
            session.set(key, value);
          return Promise.resolve();
        },
        remove: (key: string) => {
          session.delete(key);
          return Promise.resolve();
        },
      },
    },
    tabs: {
      query: () => Promise.resolve(openTabs),
    },
  });

  const genA = '00000000-0000-4000-8000-000000000010';
  const genB = '00000000-0000-4000-8000-000000000020';
  const threadA = 'a'.repeat(32);
  const threadB = 'b'.repeat(32);

  assert.equal(await hasControlledTab(genA, threadA, 42), false);
  await recordControlledTab(genA, threadA, 42);
  assert.equal(setCalls, 1);
  // Consecutive actions on the same tab skip redundant session storage writes.
  await recordControlledTab(genA, threadA, 42);
  assert.equal(setCalls, 1);
  assert.equal(await hasControlledTab(genA, threadA, 42), true);
  assert.equal(await hasControlledTab(genB, threadA, 42), false);
  assert.equal(await hasControlledTab(genA, threadB, 42), false);
  assert.equal(await hasControlledTab(genA, threadA, 43), false);

  // Chrome restart or extension reload clears chrome.storage.session, invalidating previous tab IDs.
  session.clear();
  assert.equal(await hasControlledTab(genA, threadA, 42), false);

  // Corrupt storage fails closed without overwriting existing data.
  const corrupt = [{ bad: true }];
  session.set(controlledTabsKey, corrupt);
  assert.equal(await hasControlledTab(genA, threadA, 42), false);
  await assert.rejects(recordControlledTab(genA, threadA, 42), /unreadable/u);
  assert.equal(session.get(controlledTabsKey), corrupt);
  assert.equal(warning.mock.callCount(), 2);

  // Hitting the 256-entry budget prunes closed tabs first so open tabs survive.
  session.clear();
  openTabs = [{ id: 1 }];
  for (let tab = 1; tab <= 256; tab += 1)
    await recordControlledTab(genA, threadA, tab);
  // Tab 1 is still open while tabs 2..256 are closed; adding tab 257 keeps tab 1 and drops closed entries.
  await recordControlledTab(genA, threadA, 257);
  assert.equal(await hasControlledTab(genA, threadA, 1), true);
  assert.equal(await hasControlledTab(genA, threadA, 2), false);
  assert.equal(await hasControlledTab(genA, threadA, 257), true);
});

void test('executeFocusTab enforces connection, document, session ledger, deadline, attempt, incognito, window-move, and minimized restoration', async (context) => {
  const request = {
    type: 'focus-tab' as const,
    browser: '00000000-0000-4000-8000-000000000001',
    generation: '00000000-0000-4000-8000-000000000002',
    thread: 'a'.repeat(32),
    tab: 42,
  };
  const baseTab = (
    overrides: Partial<FocusableChromeTab> = {},
  ): FocusableChromeTab => ({
    id: 42,
    windowId: 10,
    incognito: false,
    url: 'https://shop.example/cart',
    ...overrides,
  });
  const baseWindow = (
    overrides: Partial<FocusableChromeWindow> = {},
  ): FocusableChromeWindow => ({
    state: 'normal',
    ...overrides,
  });
  const excluded = (url: string): boolean => url.includes('bank.example');

  function makeDeps(
    overrides: Partial<FocusTabDependencies> = {},
  ): FocusTabDependencies {
    return {
      isConnectionCurrent: () => true,
      isMonitorDocument: () => Promise.resolve(true),
      isCurrentAttempt: () => true,
      hasControlledTab: () => Promise.resolve(true),
      isTabEligible: (tab) => isEligibleControlledTab(tab, excluded),
      getTab: () => Promise.resolve(baseTab()),
      activateTab: () => Promise.resolve(baseTab()),
      getWindow: () => Promise.resolve(baseWindow()),
      focusWindow: () => Promise.resolve(),
      now: () => 1_000,
      ...overrides,
    };
  }

  // Happy path restores a minimized window using the activated tab's windowId.
  const focusedWindows: { windowId: number; restore: boolean }[] = [];
  assert.deepEqual(
    await executeFocusTab(
      request,
      makeDeps({
        getTab: () => Promise.resolve(baseTab({ windowId: 10 })),
        // User dragged the tab to window 20 before activation.
        activateTab: () => Promise.resolve(baseTab({ windowId: 20 })),
        getWindow: () => Promise.resolve(baseWindow({ state: 'minimized' })),
        focusWindow: (windowId, restore) => {
          focusedWindows.push({ windowId, restore });
          return Promise.resolve();
        },
        // Post-focus confirmation sees window 20.
        ...((): Partial<FocusTabDependencies> => {
          let calls = 0;
          return {
            getTab: () => {
              calls += 1;
              return Promise.resolve(
                baseTab({ windowId: calls === 1 ? 10 : 20 }),
              );
            },
          };
        })(),
      }),
    ),
    { status: 'focused' },
  );
  assert.deepEqual(focusedWindows, [{ windowId: 20, restore: true }]);

  // Tab moved to another window before focusWindow returns failed without raising the old window.
  let moveChecks = 0;
  let raisedWrongWindow = false;
  assert.deepEqual(
    await executeFocusTab(
      request,
      makeDeps({
        getTab: () => {
          moveChecks += 1;
          return Promise.resolve(
            baseTab({ windowId: moveChecks === 1 ? 10 : 30 }),
          );
        },
        activateTab: () => Promise.resolve(baseTab({ windowId: 10 })),
        focusWindow: () => {
          raisedWrongWindow = true;
          return Promise.resolve();
        },
      }),
    ),
    { status: 'failed' },
  );
  assert.equal(raisedWrongWindow, false);

  // Tab moved again after focusWindow still returns failed.
  let postMoveChecks = 0;
  assert.deepEqual(
    await executeFocusTab(
      request,
      makeDeps({
        getTab: () => {
          postMoveChecks += 1;
          return Promise.resolve(
            baseTab({ windowId: postMoveChecks <= 2 ? 10 : 30 }),
          );
        },
        activateTab: () => Promise.resolve(baseTab({ windowId: 10 })),
      }),
    ),
    { status: 'failed' },
  );

  // Live tab navigated to an excluded or non-HTTP(S) URL returns unavailable without activating it.
  for (const ineligibleTab of [
    baseTab({ url: 'https://bank.example/account' }),
    baseTab({ pendingUrl: 'https://bank.example/transfer' }),
    baseTab({ url: 'chrome://settings' }),
  ]) {
    let activatedExcluded = false;
    assert.deepEqual(
      await executeFocusTab(
        request,
        makeDeps({
          getTab: () => Promise.resolve(ineligibleTab),
          activateTab: () => {
            activatedExcluded = true;
            return Promise.resolve(ineligibleTab);
          },
        }),
      ),
      { status: 'unavailable' },
    );
    assert.equal(activatedExcluded, false);
  }

  // Navigating to an excluded URL or leaving the Monitor document before focusWindow aborts without raising the window.
  let navBeforeFocus = 0;
  let focusedAfterExclusion = false;
  assert.deepEqual(
    await executeFocusTab(
      request,
      makeDeps({
        getTab: () => {
          navBeforeFocus += 1;
          return Promise.resolve(
            navBeforeFocus === 1
              ? baseTab()
              : baseTab({ url: 'https://bank.example/account' }),
          );
        },
        focusWindow: () => {
          focusedAfterExclusion = true;
          return Promise.resolve();
        },
      }),
    ),
    { status: 'unavailable' },
  );
  assert.equal(focusedAfterExclusion, false);

  let monitorChecks = 0;
  let focusedAfterMonitorLeft = false;
  assert.deepEqual(
    await executeFocusTab(
      request,
      makeDeps({
        isMonitorDocument: () => {
          monitorChecks += 1;
          return Promise.resolve(monitorChecks < 3);
        },
        focusWindow: () => {
          focusedAfterMonitorLeft = true;
          return Promise.resolve();
        },
      }),
    ),
    { status: 'failed' },
  );
  assert.equal(focusedAfterMonitorLeft, false);

  // Ledger miss returns unavailable without querying Chrome tabs or activating anything.
  let touchedChrome = false;
  assert.deepEqual(
    await executeFocusTab(
      request,
      makeDeps({
        hasControlledTab: () => Promise.resolve(false),
        getTab: () => {
          touchedChrome = true;
          return Promise.resolve(baseTab());
        },
      }),
    ),
    { status: 'unavailable' },
  );
  assert.equal(touchedChrome, false);

  // Closed tab in current session returns missing.
  assert.deepEqual(
    await executeFocusTab(
      request,
      makeDeps({
        getTab: () => Promise.reject(new Error('No tab with id: 42')),
      }),
    ),
    { status: 'missing' },
  );

  // Incognito tab returns unavailable (never falsely claims the tab is closed).
  assert.deepEqual(
    await executeFocusTab(
      request,
      makeDeps({
        getTab: () => Promise.resolve(baseTab({ incognito: true })),
      }),
    ),
    { status: 'unavailable' },
  );

  // Connection revoked after the second isMonitorDocument await prevents activation.
  let docChecks = 0;
  let connected = true;
  let activated = false;
  assert.deepEqual(
    await executeFocusTab(
      request,
      makeDeps({
        isConnectionCurrent: () => connected,
        isMonitorDocument: () => {
          docChecks += 1;
          if (docChecks === 2) connected = false;
          return Promise.resolve(true);
        },
        activateTab: () => {
          activated = true;
          return Promise.resolve(baseTab());
        },
      }),
    ),
    { status: 'failed' },
  );
  assert.equal(activated, false);

  // Expired 5-second deadline before dispatch aborts without activating the tab.
  let clock = 1_000;
  let activatedAfterDeadline = false;
  assert.deepEqual(
    await executeFocusTab(
      request,
      makeDeps({
        now: () => clock,
        hasControlledTab: () => {
          clock += focusTabTimeoutMs + 1;
          return Promise.resolve(true);
        },
        activateTab: () => {
          activatedAfterDeadline = true;
          return Promise.resolve(baseTab());
        },
      }),
    ),
    { status: 'failed' },
  );
  assert.equal(activatedAfterDeadline, false);

  // Superseded attempt aborts without activating the tab.
  let current = true;
  let activatedAfterSupersede = false;
  assert.deepEqual(
    await executeFocusTab(
      request,
      makeDeps({
        isCurrentAttempt: () => current,
        hasControlledTab: () => {
          current = false;
          return Promise.resolve(true);
        },
        activateTab: () => {
          activatedAfterSupersede = true;
          return Promise.resolve(baseTab());
        },
      }),
    ),
    { status: 'failed' },
  );
  assert.equal(activatedAfterSupersede, false);

  // Unexpected Chrome error logs warning and returns failed when tab still exists.
  const warn = context.mock.method(console, 'warn', () => undefined);
  assert.deepEqual(
    await executeFocusTab(
      request,
      makeDeps({
        focusWindow: () => Promise.reject(new Error('Window unavailable')),
      }),
    ),
    { status: 'failed' },
  );
  assert.equal(warn.mock.callCount(), 1);
});

void test('syncBrowserUninstallUrl sets the account fragment when issued and clears stale uninstall URLs when omitted', async (context) => {
  const warn = context.mock.method(console, 'warn', () => undefined);
  const calls: string[] = [];
  let failNext = false;
  installChrome(context, {
    runtime: {
      setUninstallURL(url: string) {
        calls.push(url);
        return failNext
          ? Promise.reject(new Error('Chrome rejected uninstall URL.'))
          : Promise.resolve();
      },
    },
  });

  const tokenA = `v1.${'a'.repeat(64)}.${'A'.repeat(43)}`;
  const tokenB = `v1.${'b'.repeat(64)}.${'B'.repeat(43)}`;
  syncBrowserUninstallUrl(origin, tokenA, 'key-a');
  assert.deepEqual(calls, [
    `${origin}/monitor/browser-uninstall#${tokenA}~key-a`,
  ]);

  // Switching to Account B against a Worker that omits uninstallKey clears Account A's URL.
  syncBrowserUninstallUrl(origin, tokenB, undefined);
  assert.deepEqual(calls, [
    `${origin}/monitor/browser-uninstall#${tokenA}~key-a`,
    '',
  ]);

  // Omitting uninstallRoutingToken also clears any prior uninstall URL.
  syncBrowserUninstallUrl(origin, undefined, 'key-b');
  assert.deepEqual(calls, [
    `${origin}/monitor/browser-uninstall#${tokenA}~key-a`,
    '',
    '',
  ]);

  // Rejected setUninstallURL calls log a warning without throwing.
  failNext = true;
  syncBrowserUninstallUrl(origin, tokenB, undefined);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(warn.mock.callCount(), 1);
});

void test('clearUninstallUrlForRemovedAccount clears on active or offline sole-account erasure while preserving another enabled or connected account', async (context) => {
  const calls: string[] = [];
  installChrome(context, {
    runtime: {
      setUninstallURL(url: string) {
        calls.push(url);
        return Promise.resolve();
      },
    },
  });

  const accountA = 'a'.repeat(64);
  const accountB = 'b'.repeat(64);
  const generation = '58468bb5-12f4-4215-bd95-1dd34a984709';

  function createStorage(
    initial: AccountStates,
    getConnectedAccount: () => string | undefined,
  ): AccountDataStorage {
    let state: AccountStates = structuredClone(initial);
    const storage: AccountDataStorage = {
      read: () => Promise.resolve(structuredClone(state)),
      write(next) {
        state = structuredClone(next);
        return Promise.resolve();
      },
      async removeFiles(account) {
        await clearUninstallUrlForRemovedAccount(
          account,
          getConnectedAccount,
          () => hasEnabledAccount(storage),
        );
      },
    };
    return storage;
  }

  // 1. Offline / post-SW-restart deletion of the sole enabled account clears the stale uninstall URL.
  const offlineSole = createStorage(
    { [accountA]: { state: 'enabled', generation } },
    () => undefined,
  );
  await eraseDeletedAccounts(offlineSole, [accountA]);
  assert.deepEqual(calls, ['']);

  // 2. Resuming an interrupted deletion on SW boot with no other enabled account also clears it.
  calls.length = 0;
  const interrupted = createStorage(
    { [accountA]: { state: 'deleting' } },
    () => undefined,
  );
  await resumeAccountCleanup(interrupted);
  assert.deepEqual(calls, ['']);

  // 3. Offline deletion of Account A while Account B remains enabled preserves Account B's uninstall URL.
  calls.length = 0;
  const offlineWithSibling = createStorage(
    {
      [accountA]: { state: 'enabled', generation },
      [accountB]: { state: 'enabled', generation },
    },
    () => undefined,
  );
  await eraseDeletedAccounts(offlineWithSibling, [accountA]);
  assert.deepEqual(calls, []);

  // 4. Connected to Account B while stale Account A is erased preserves Account B's uninstall URL.
  calls.length = 0;
  const connectedOther = createStorage(
    { [accountA]: { state: 'enabled', generation } },
    () => accountB,
  );
  await eraseAccountData(connectedOther, accountA);
  assert.deepEqual(calls, []);

  // 5. Connected to Account A when Account A is erased clears the uninstall URL even if Account B is enabled.
  calls.length = 0;
  const connectedSame = createStorage(
    {
      [accountA]: { state: 'enabled', generation },
      [accountB]: { state: 'enabled', generation },
    },
    () => accountA,
  );
  await eraseAccountData(connectedSame, accountA);
  assert.deepEqual(calls, ['']);

  // 6. If Account B connects while hasEnabledAccount is in flight, the new connection's URL is not cleared.
  calls.length = 0;
  let liveAccount: string | undefined;
  await clearUninstallUrlForRemovedAccount(
    accountA,
    () => liveAccount,
    () => {
      liveAccount = accountB;
      return Promise.resolve(false);
    },
  );
  assert.deepEqual(calls, []);
});

void test('/local-cli external messages are strictly scoped to the active top-level /local-cli page', async (context) => {
  const localCliPage = {
    ...sender,
    url: `${origin}/local-cli`,
    documentId: 'local-cli-doc',
  };

  // Status works with or without documentId on active top-level /local-cli.
  assert.deepEqual(
    readLocalCliPageRequest(
      { type: 'local-cli-status' },
      { ...sender, url: `${origin}/local-cli` },
      origin,
    ),
    { type: 'local-cli-status' },
  );

  // Mutating requests require documentId.
  for (const type of [
    'local-cli-enable',
    'local-cli-disable',
    'local-cli-resume',
  ] as const) {
    assert.deepEqual(readLocalCliPageRequest({ type }, localCliPage, origin), {
      type,
    });
    assert.equal(
      readLocalCliPageRequest(
        { type },
        { ...sender, url: `${origin}/local-cli` },
        origin,
      ),
      null,
    );
  }
  assert.equal(
    readLocalCliPageRequest(
      { type: 'local-cli-open-page' },
      localCliPage,
      origin,
    ),
    null,
  );

  // Rejects other paths, foreign origins, iframes, incognito, prerender, and extra fields.
  const badSenders = [
    { ...localCliPage, url: `${origin}/setup` },
    { ...localCliPage, url: `${origin}/monitor/` },
    {
      ...localCliPage,
      origin: 'https://evil.example',
      url: 'https://evil.example/local-cli',
    },
    { ...localCliPage, frameId: 1 },
    { ...localCliPage, documentLifecycle: 'prerender' },
    { ...localCliPage, tab: { id: 1, incognito: true } },
    { ...localCliPage, id: 'other-extension' },
  ] satisfies readonly Parameters<typeof readLocalCliPageRequest>[1][];
  for (const badSender of badSenders) {
    assert.equal(
      readLocalCliPageRequest({ type: 'local-cli-status' }, badSender, origin),
      null,
    );
    assert.equal(
      readLocalCliPageRequest({ type: 'local-cli-enable' }, badSender, origin),
      null,
    );
  }
  // Tolerates additive fields for forward compatibility while stripping unknown keys.
  assert.deepEqual(
    readLocalCliPageRequest(
      { type: 'local-cli-enable', clientVersion: '2.0.0', extra: true },
      localCliPage,
      origin,
    ),
    { type: 'local-cli-enable' },
  );
  assert.deepEqual(
    readLocalCliPageRequest(
      { type: 'local-cli-status', source: 'hosted' },
      localCliPage,
      origin,
    ),
    { type: 'local-cli-status' },
  );

  let frame = {
    documentId: localCliPage.documentId,
    url: localCliPage.url,
    documentLifecycle: 'active',
  };
  installChrome(context, {
    webNavigation: { getFrame: () => Promise.resolve(frame) },
  });
  assert.equal(await currentLocalCliDocument(localCliPage, origin), true);
  frame = { ...frame, url: `${origin}/setup` };
  assert.equal(await currentLocalCliDocument(localCliPage, origin), false);
  frame = { ...frame, url: localCliPage.url, documentId: 'changed-doc' };
  assert.equal(await currentLocalCliDocument(localCliPage, origin), false);
});

void test('a new install returns to the hosted page it came from', () => {
  const connect = `${origin}/connect-browser`;
  const tab = (id: number, url: string, incognito = false) => ({
    id,
    windowId: id + 100,
    incognito,
    url,
  });
  const returnTo = (id: number, url: string | null) => ({
    kind: 'return',
    tab: id,
    window: id + 100,
    url,
  });

  // With no hosted page open, Connect opens in a new tab.
  assert.deepEqual(installLanding([], origin), { kind: 'open', url: connect });
  assert.deepEqual(
    installLanding(
      [
        tab(1, 'https://other.example/local-cli'),
        tab(2, `${origin}/local-cli`, true),
        tab(3, `${origin}/monitor/`),
        { id: 4, windowId: 104, incognito: false, url: undefined },
      ],
      origin,
    ),
    { kind: 'open', url: connect },
  );

  // A no-account setup page is reloaded in place instead of opening sign-in.
  assert.deepEqual(
    installLanding([tab(1, `${origin}/local-cli`)], origin),
    returnTo(1, null),
  );
  assert.deepEqual(
    installLanding(
      [
        {
          id: undefined,
          windowId: 100,
          incognito: false,
          url: `${origin}/local-cli`,
        },
        tab(2, `${origin}/local-cli#enable`),
      ],
      origin,
    ),
    returnTo(2, null),
  );

  // An account connection in progress keeps its place ahead of local setup.
  const localCli = tab(9, `${origin}/local-cli`);
  assert.deepEqual(
    installLanding([localCli, tab(1, `${connect}?return=%2Fsetup`)], origin),
    returnTo(1, null),
  );
  assert.deepEqual(
    installLanding([localCli, tab(2, `${origin}/setup`)], origin),
    returnTo(2, connect),
  );
  assert.deepEqual(
    installLanding(
      [localCli, tab(3, `${origin}/authorize?client_id=app`)],
      origin,
    ),
    returnTo(3, `${connect}?return=%2Fauthorize%3Fclient_id%3Dapp`),
  );
  // A sign-in redirect stands for the authorization it returns to.
  assert.deepEqual(
    installLanding(
      [
        tab(
          4,
          `${origin}/signin?return=${encodeURIComponent('/authorize?client_id=app')}`,
        ),
      ],
      origin,
    ),
    returnTo(4, `${connect}?return=%2Fauthorize%3Fclient_id%3Dapp`),
  );
  assert.deepEqual(
    installLanding(
      [localCli, tab(7, `${origin}/signin?return=%2Fsetup`)],
      origin,
    ),
    returnTo(7, connect),
  );
  // An account tab Chrome cannot address still opens Connect, keeping its return.
  assert.deepEqual(
    installLanding(
      [
        localCli,
        {
          id: undefined,
          windowId: 100,
          incognito: false,
          url: `${origin}/authorize?client_id=app`,
        },
      ],
      origin,
    ),
    {
      kind: 'open',
      url: `${connect}?return=%2Fauthorize%3Fclient_id%3Dapp`,
    },
  );
  // Connect wins over a setup tab, and a tab Chrome cannot address opens a new one.
  assert.deepEqual(
    installLanding([tab(5, `${origin}/setup`), tab(6, connect)], origin),
    returnTo(6, null),
  );
  assert.deepEqual(
    installLanding(
      [
        {
          id: undefined,
          windowId: 100,
          incognito: false,
          url: `${origin}/setup`,
        },
      ],
      origin,
    ),
    { kind: 'open', url: connect },
  );
});
