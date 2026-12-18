import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { z } from 'zod';

import {
  cloudOverlayTabsKey,
  createLocalCliController,
  createSessionTabSet,
  formatLocalCliStoppedError,
  nativeConnectReloadKey,
  nativeOverlayTabsKey,
  nativeOverlayThread,
  nativeStoppedKey,
  nativeWatchdogAlarm,
} from '../../extension/local-cli-control.ts';
import {
  startNativeBridge,
  type NativeAction,
  type NativeBridgeDependencies,
  type NativeChunkMessage,
} from '../../extension/native-bridge.ts';
import {
  beginObservationCheck,
  beginObservationPrivacyCheck,
  cacheAccountPageExclusions,
  clearAccountPageExclusions,
  clearCachedPageExclusions,
  currentExclusionPolicy,
  excludedPage,
  excludedPageMessage,
  exclusionsChangedMessage,
  loadCachedPageExclusions,
  privateEntryMessage,
  setNativeExclusionsActive,
  tabObservationUnavailableMessage,
  useAccountPageExclusions,
} from '../../extension/page-privacy.ts';

interface MockPort {
  readonly posted: unknown[];
  readonly disconnectCalls: () => number;
  readonly sendMessage: (raw: unknown) => void;
  readonly disconnect: (lastError?: { readonly message: string }) => void;
  readonly port: {
    readonly postMessage: (message: unknown) => void;
    readonly disconnect: () => void;
    readonly onMessage: {
      readonly addListener: (listener: (message: unknown) => void) => void;
    };
    readonly onDisconnect: {
      readonly addListener: (listener: () => void) => void;
    };
  };
}

function createMockPort(options?: {
  readonly onPostMessage?: (message: unknown, mock: MockPort) => void;
  readonly onPortDisconnect?: (mock: MockPort) => void;
}): MockPort {
  const posted: unknown[] = [];
  const messageListeners = new Set<(message: unknown) => void>();
  const disconnectListeners = new Set<() => void>();
  let currentLastError: { readonly message: string } | undefined;
  let disconnectCount = 0;

  const mock: MockPort = {
    posted,
    disconnectCalls: () => disconnectCount,
    sendMessage(raw) {
      for (const listener of messageListeners) listener(raw);
    },
    disconnect(lastError) {
      currentLastError = lastError;
      try {
        Reflect.set(chrome.runtime, 'lastError', currentLastError);
        for (const listener of disconnectListeners) listener();
      } finally {
        Reflect.set(chrome.runtime, 'lastError', undefined);
      }
    },
    port: {
      postMessage(message) {
        posted.push(message);
        options?.onPostMessage?.(message, mock);
      },
      disconnect() {
        disconnectCount += 1;
        options?.onPortDisconnect?.(mock);
      },
      onMessage: {
        addListener(listener) {
          messageListeners.add(listener);
        },
      },
      onDisconnect: {
        addListener(listener) {
          disconnectListeners.add(listener);
        },
      },
    },
  };
  return mock;
}

function createMemoryStorageArea(): {
  readonly store: Map<string, unknown>;
  readonly get: (
    keys: string | readonly string[],
  ) => Promise<Record<string, unknown>>;
  readonly set: (entries: Record<string, unknown>) => Promise<void>;
  readonly remove: (keys: string | readonly string[]) => Promise<void>;
} {
  const store = new Map<string, unknown>();
  return {
    store,
    get: (keys) => {
      const list = typeof keys === 'string' ? [keys] : keys;
      const out: Record<string, unknown> = {};
      for (const key of list) {
        if (store.has(key)) out[key] = store.get(key);
      }
      return Promise.resolve(out);
    },
    set: (entries) => {
      for (const [key, value] of Object.entries(entries)) {
        store.set(key, value);
      }
      return Promise.resolve();
    },
    remove: (keys) => {
      const list = typeof keys === 'string' ? [keys] : keys;
      for (const key of list) store.delete(key);
      return Promise.resolve();
    },
  };
}

function installNativeChrome(
  context: TestContext,
  nextPort: () => MockPort,
  extras?: {
    readonly manifest?: Record<string, unknown>;
    readonly tabs?: {
      readonly get?: (tab: number) => Promise<unknown>;
      readonly query?: () => Promise<unknown[]>;
      readonly create?: (opts: { readonly url?: string }) => Promise<unknown>;
    };
    readonly permissions?: Record<string, unknown>;
    readonly alarms?: Record<string, unknown>;
    readonly storage?: {
      readonly local?: ReturnType<typeof createMemoryStorageArea>;
      readonly session?: {
        readonly get: (key: string) => Promise<Record<string, unknown>>;
        readonly set?: (entries: Record<string, unknown>) => Promise<void>;
        readonly remove?: (keys: string | readonly string[]) => Promise<void>;
      };
    };
  },
): { readonly ports: MockPort[] } {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  context.after(() => {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'chrome');
    else Object.defineProperty(globalThis, 'chrome', previous);
  });
  const ports: MockPort[] = [];
  const manifest = extras?.manifest ?? { version: '1.0.5' };
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: {
      runtime: {
        id: 'fixture-extension-id',
        lastError: undefined,
        getManifest: () => manifest,
        getURL: (rel: string) =>
          `chrome-extension://fixture-extension-id/${rel}`,
        connectNative: () => {
          const mock = nextPort();
          ports.push(mock);
          return mock.port;
        },
      },
      ...(extras?.tabs === undefined ? {} : { tabs: extras.tabs }),
      ...(extras?.permissions === undefined
        ? {}
        : { permissions: extras.permissions }),
      ...(extras?.alarms === undefined ? {} : { alarms: extras.alarms }),
      ...(extras?.storage === undefined ? {} : { storage: extras.storage }),
    },
  });
  return { ports };
}

const envelopeSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), result: z.unknown() }),
  z.strictObject({ ok: z.literal(false), error: z.string() }),
]);

function readEnvelope(
  posted: readonly unknown[],
  id: string,
): z.infer<typeof envelopeSchema> {
  const chunks = posted.filter(
    (item): item is NativeChunkMessage =>
      typeof item === 'object' &&
      item !== null &&
      'kind' in item &&
      item.kind === 'chunk' &&
      'id' in item &&
      item.id === id,
  );
  assert.ok(chunks.length > 0, `expected response chunks for ${id}`);
  const serialized = chunks
    .toSorted((left, right) => left.index - right.index)
    .map((chunk) => chunk.data)
    .join('');
  return envelopeSchema.parse(JSON.parse(serialized));
}

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

void it('aborts the per-port AbortController on disconnect and creates a fresh signal on reconnect', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { ports } = installNativeChrome(context, () => createMockPort());

  const signals: AbortSignal[] = [];
  const pending = Promise.withResolvers<unknown>();
  const connectedChanges: boolean[] = [];

  const bridge = startNativeBridge({
    execute: (action, signal) => {
      signals.push(signal);
      if (action.type === 'see_page') return pending.promise;
      return Promise.resolve({ ok: true });
    },
    resolveTab: ({ tab }) => tab ?? 1,
    beginObservationCheck: () => () => Promise.resolve(null),
    onConnectedChange: (connected) => {
      connectedChanges.push(connected);
    },
  });

  assert.equal(bridge.isConnected(), true);
  assert.deepEqual(connectedChanges, [true]);
  const firstPort = ports[0];
  assert.ok(firstPort);

  firstPort.sendMessage({
    kind: 'request',
    id: 'req-1',
    action: { type: 'see_page', tab: 7 },
  });
  await flushMicrotasks();
  const firstSignal = signals[0];
  assert.ok(firstSignal);
  assert.equal(firstSignal.aborted, false);

  // Disconnecting the port aborts in-flight execution and marks disconnected.
  firstPort.disconnect();
  assert.equal(firstSignal.aborted, true);
  assert.equal(bridge.isConnected(), false);
  assert.deepEqual(connectedChanges, [true, false]);

  // Late completion from the disconnected port must not post any chunks.
  pending.resolve({ title: 'leaked' });
  await flushMicrotasks();
  assert.equal(firstPort.posted.length, 1); // hello only

  // Reconnecting creates a fresh unaborted AbortController.
  bridge.reconnect();
  assert.equal(bridge.isConnected(), true);
  const secondPort = ports[1];
  assert.ok(secondPort);
  secondPort.sendMessage({
    kind: 'request',
    id: 'req-2',
    action: { type: 'status' },
  });
  await flushMicrotasks();
  const secondSignal = signals[1];
  assert.ok(secondSignal);
  assert.equal(secondSignal.aborted, false);
  assert.deepEqual(readEnvelope(secondPort.posted, 'req-2'), {
    ok: true,
    result: { ok: true },
  });

  // A late disconnect on the superseded port must not affect the active port.
  firstPort.disconnect();
  assert.equal(bridge.isConnected(), true);
  assert.equal(secondSignal.aborted, false);
});

void it('aborts the per-port AbortController and disconnects the failed port when hello throws', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let attempt = 0;
  const { ports } = installNativeChrome(context, () => {
    attempt += 1;
    const currentAttempt = attempt;
    return createMockPort({
      onPostMessage: (message, mock) => {
        if (
          currentAttempt <= 2 &&
          typeof message === 'object' &&
          message !== null &&
          'kind' in message &&
          message.kind === 'hello'
        ) {
          if (currentAttempt === 1) {
            // Simulate an incoming request arriving before hello throws.
            mock.sendMessage({
              kind: 'request',
              id: 'req-hello',
              action: { type: 'see_page', tab: 3 },
            });
          }
          throw new Error('Native host exited.');
        }
      },
      onPortDisconnect: (mock) => {
        // First failed port fires onDisconnect synchronously; second throws on disconnect.
        if (currentAttempt === 1) mock.disconnect();
        if (currentAttempt === 2) throw new Error('Port already closed.');
      },
    });
  });

  const captured: AbortSignal[] = [];
  const pending = Promise.withResolvers<unknown>();
  const bridge = startNativeBridge({
    execute: (_action, signal) => {
      captured.push(signal);
      return pending.promise;
    },
    resolveTab: ({ tab }) => tab ?? 1,
    beginObservationCheck: () => () => Promise.resolve(null),
  });

  assert.equal(bridge.isConnected(), false);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]?.aborted, true);
  assert.equal(ports.length, 1);
  const firstPort = ports[0];
  assert.ok(firstPort);
  assert.equal(firstPort.disconnectCalls(), 1);

  // Late resolution does not post to the failed port.
  pending.resolve({ title: 'should-not-send' });
  await flushMicrotasks();
  assert.equal(firstPort.posted.length, 1);

  // A second hello failure whose port.disconnect() throws still cleans up and stays disconnected.
  bridge.reconnect();
  assert.equal(bridge.isConnected(), false);
  assert.equal(ports.length, 2);
  const secondPort = ports[1];
  assert.ok(secondPort);
  assert.equal(secondPort.disconnectCalls(), 1);

  // Subsequent reconnect succeeds cleanly with a new unaborted port.
  bridge.reconnect();
  assert.equal(bridge.isConnected(), true);
  assert.equal(ports.length, 3);
  const thirdPort = ports[2];
  assert.ok(thirdPort);
  assert.equal(thirdPort.disconnectCalls(), 0);
});

void it('rechecks tab privacy and exclusion policy post-capture for tab-addressed, view-addressed, and tabs actions', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  context.after(clearAccountPageExclusions);

  const viewId = '58468bb5-12f4-4215-bd95-1dd34a984709';
  const generation = crypto.randomUUID();
  useAccountPageExclusions('fixture-account', generation, {
    revision: 1,
    exclusions: { domains: ['bank.example'], pages: [] },
  });

  const tabUrls = new Map<number, string>([
    [11, 'https://ordinary.example/page'],
    [42, 'https://ordinary.example/app'],
  ]);
  const pausedTabs = new Set<number>();
  let tabLookupError: Error | null = null;
  let viewResolvedTab: number | null = 42;
  const checkedTabs: number[] = [];

  const { ports } = installNativeChrome(context, () => createMockPort(), {
    tabs: {
      get: (tab) => {
        checkedTabs.push(tab);
        if (tabLookupError !== null) return Promise.reject(tabLookupError);
        const url = tabUrls.get(tab);
        if (url === undefined)
          return Promise.reject(new Error(`No tab with id: ${String(tab)}`));
        return Promise.resolve({ id: tab, url });
      },
    },
    storage: {
      session: {
        get: (key) => {
          const tab = Number(key.split(':').at(-1));
          return Promise.resolve(pausedTabs.has(tab) ? { [key]: true } : {});
        },
      },
    },
  });

  let beginCalls = 0;
  let duringExecute: (() => void) | undefined;
  const dependencies: NativeBridgeDependencies = {
    execute: (action: NativeAction) => {
      duringExecute?.();
      return Promise.resolve({ action: action.type, secret: 'captured-data' });
    },
    resolveTab: ({ tab, view }) => {
      if (tab !== undefined) return tab;
      if (view === viewId && viewResolvedTab !== null) return viewResolvedTab;
      throw new Error('This view is stale. See the page again.');
    },
    beginObservationCheck: () => {
      beginCalls += 1;
      return beginObservationPrivacyCheck();
    },
  };

  startNativeBridge(dependencies);
  const port = ports[0];
  assert.ok(port);
  const activePort: MockPort = port;

  async function sendRequest(
    id: string,
    action: NativeAction,
  ): Promise<z.infer<typeof envelopeSchema>> {
    activePort.sendMessage({ kind: 'request', id, action });
    await flushMicrotasks();
    return readEnvelope(activePort.posted, id);
  }

  // 1. Tab-addressed action withheld when tab becomes excluded mid-capture.
  duringExecute = () => {
    tabUrls.set(11, 'https://bank.example/account');
  };
  assert.deepEqual(
    await sendRequest('tab-privacy', { type: 'see_page', tab: 11 }),
    { ok: false, error: excludedPageMessage },
  );
  assert.deepEqual(checkedTabs, [11]);

  // 2. View-addressed action resolves tab BEFORE execute (survives view retirement)
  // and withholds result when tab becomes paused during execution.
  duringExecute = () => {
    viewResolvedTab = null; // view retired during action
    pausedTabs.add(42);
  };
  assert.deepEqual(
    await sendRequest('view-privacy', {
      type: 'click',
      view: viewId,
      x: 10,
      y: 20,
    }),
    { ok: false, error: privateEntryMessage },
  );

  assert.deepEqual(await beginObservationCheck()(42), {
    issue: 'privacy',
    reason: privateEntryMessage,
  });
  const checkPolicy = beginObservationCheck();
  // 3. View-addressed action withheld when exclusion policy updates mid-capture.
  pausedTabs.delete(42);
  viewResolvedTab = 42;
  duringExecute = () => {
    useAccountPageExclusions('fixture-account', generation, {
      revision: 2,
      exclusions: { domains: ['bank.example'], pages: [] },
    });
  };
  assert.deepEqual(
    await sendRequest('view-policy', {
      type: 'write',
      view: viewId,
      x: 10,
      y: 20,
      text: 'hello',
    }),
    { ok: false, error: exclusionsChangedMessage },
  );
  assert.deepEqual(checkedTabs, [11, 42]);

  assert.deepEqual(await checkPolicy('policy-only'), {
    issue: 'privacy',
    reason: exclusionsChangedMessage,
  });
  // 4. Tab-addressed action fails closed when tab lookup rejects.
  duringExecute = () => {
    tabLookupError = new Error('No tab with id: 15');
  };
  assert.deepEqual(
    await sendRequest('tab-check-error', {
      type: 'find_text',
      tab: 15,
      query: 'secret',
    }),
    { ok: false, error: tabObservationUnavailableMessage },
  );

  assert.deepEqual(await beginObservationCheck()(15), {
    issue: 'target',
    reason: tabObservationUnavailableMessage,
  });

  // 5. Unresolved view fails closed if execute unexpectedly returns a result.
  tabLookupError = null;
  viewResolvedTab = null;
  duringExecute = undefined;
  assert.deepEqual(
    await sendRequest('view-unresolved', {
      type: 'scroll',
      view: viewId,
      x: 1,
      y: 1,
      direction: 'down',
    }),
    { ok: false, error: tabObservationUnavailableMessage },
  );

  // 6. Tab-addressed and view-addressed actions succeed when tab and policy remain clean.
  viewResolvedTab = 42;
  assert.deepEqual(
    await sendRequest('view-ok', { type: 'click', view: viewId, x: 5, y: 5 }),
    { ok: true, result: { action: 'click', secret: 'captured-data' } },
  );

  // 7. tabs action succeeds when policy is unchanged (recording a policy-only check without querying tabs)
  // and is withheld if policy changes mid-listing.
  const beginsBeforeTabs = beginCalls;
  const checksBeforeTabs = checkedTabs.length;
  assert.deepEqual(await sendRequest('tabs-ok', { type: 'tabs' }), {
    ok: true,
    result: { action: 'tabs', secret: 'captured-data' },
  });
  assert.equal(beginCalls, beginsBeforeTabs + 1);
  assert.equal(checkedTabs.length, checksBeforeTabs);

  duringExecute = () => {
    useAccountPageExclusions('fixture-account', generation, {
      revision: 3,
      exclusions: { domains: ['bank.example'], pages: [] },
    });
  };
  assert.deepEqual(await sendRequest('tabs-policy', { type: 'tabs' }), {
    ok: false,
    error: exclusionsChangedMessage,
  });

  // 8. Non-observation status/open_link/close_tabs succeed without starting an observation check.
  const beginsBefore = beginCalls;
  const checksBefore = checkedTabs.length;
  duringExecute = undefined;
  const nonObservationActions: readonly NativeAction[] = [
    { type: 'status' },
    { type: 'open_link', url: 'https://ordinary.example/new' },
    { type: 'close_tabs', tabs: [42] },
  ];
  for (const action of nonObservationActions) {
    assert.deepEqual(await sendRequest(`non-obs-${action.type}`, action), {
      ok: true,
      result: { action: action.type, secret: 'captured-data' },
    });
  }
  assert.equal(beginCalls, beginsBefore);
  assert.equal(checkedTabs.length, checksBefore);
});

void it('does not connect or schedule timers while autoStart is false and tears down cleanly on stop()', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { ports } = installNativeChrome(context, () => createMockPort());

  const signals: AbortSignal[] = [];
  const pending = Promise.withResolvers<unknown>();
  const connectedChanges: boolean[] = [];

  const bridge = startNativeBridge({
    autoStart: false,
    execute: (_action, signal) => {
      signals.push(signal);
      return pending.promise;
    },
    resolveTab: ({ tab }) => tab ?? 1,
    beginObservationCheck: () => () => Promise.resolve(null),
    onConnectedChange: (connected) => {
      connectedChanges.push(connected);
    },
  });

  // Disabled bridge never connects or reacts to reconnect() or timer ticks.
  assert.equal(bridge.isEnabled(), false);
  assert.equal(bridge.isConnected(), false);
  assert.equal(ports.length, 0);
  bridge.reconnect();
  context.mock.timers.tick(60_000);
  assert.equal(ports.length, 0);

  // Opting in starts the connection.
  bridge.start();
  assert.equal(bridge.isEnabled(), true);
  assert.equal(bridge.isConnected(), true);
  assert.equal(ports.length, 1);
  assert.deepEqual(connectedChanges, [true]);

  const activePort = ports[0];
  assert.ok(activePort);
  activePort.sendMessage({
    kind: 'request',
    id: 'req-stop',
    action: { type: 'see_page', tab: 5 },
  });
  await flushMicrotasks();
  const activeSignal = signals[0];
  assert.ok(activeSignal);
  assert.equal(activeSignal.aborted, false);

  // stop() aborts in-flight work, disconnects port, and suppresses reconnect timers.
  bridge.stop();
  assert.equal(bridge.isEnabled(), false);
  assert.equal(bridge.isConnected(), false);
  assert.equal(activeSignal.aborted, true);
  assert.equal(activePort.disconnectCalls(), 1);
  assert.deepEqual(connectedChanges, [true, false]);

  bridge.reconnect();
  context.mock.timers.tick(60_000);
  assert.equal(ports.length, 1);
});

void it('enforces locally cached account page exclusions offline and exposes a native exclusion policy for Live Overlay', async (context) => {
  const localArea = createMemoryStorageArea();
  installNativeChrome(context, () => createMockPort(), {
    storage: { local: localArea },
  });
  context.after(async () => {
    setNativeExclusionsActive(false);
    clearAccountPageExclusions();
    try {
      await clearCachedPageExclusions();
    } catch {
      // Ignore mock cleanup errors.
    }
  });

  // Cloud session caches account exclusions locally.
  const policy = {
    revision: 4,
    exclusions: {
      domains: ['private-bank.example'],
      pages: ['https://portal.example/secrets'],
    },
  };
  useAccountPageExclusions('acct-1', crypto.randomUUID(), policy);
  await cacheAccountPageExclusions('acct-1', policy);

  // Cloud disconnects; without native session active, currentExclusionPolicy() is null
  // and cached rules do not leak into non-native disconnected checks.
  clearAccountPageExclusions();
  assert.equal(currentExclusionPolicy(), null);
  await loadCachedPageExclusions();
  assert.equal(excludedPage('https://private-bank.example/dashboard'), false);

  // Activating native exclusions exposes a non-null policy for Live Overlay & privacy checks.
  setNativeExclusionsActive(true);
  const nativePolicy = currentExclusionPolicy();
  assert.ok(nativePolicy !== null);
  assert.deepEqual(nativePolicy.exclusions.domains, ['private-bank.example']);
  assert.deepEqual(nativePolicy.exclusions.pages, [
    'https://portal.example/secrets',
  ]);
  assert.equal(excludedPage('https://private-bank.example/dashboard'), true);
  assert.equal(excludedPage('https://portal.example/secrets'), true);
  assert.equal(excludedPage('https://ordinary.example/page'), false);

  // Erasing a different account preserves acct-1's cache; erasing acct-1 clears it.
  await clearCachedPageExclusions('acct-2');
  assert.equal(excludedPage('https://private-bank.example/dashboard'), true);
  await clearCachedPageExclusions('acct-1');
  assert.equal(excludedPage('https://private-bank.example/dashboard'), false);

  // Deactivating native exclusions returns currentExclusionPolicy() to null.
  setNativeExclusionsActive(false);
  assert.equal(currentExclusionPolicy(), null);
});

void it('scopes Local CLI fallback page strictly to chrome.permissions.request failures, clears only Mode 1a overlays, and handles local Stop', async (context) => {
  const sessionArea = createMemoryStorageArea();
  let granted = false;
  let requestBehavior: 'throw' | 'grant' = 'throw';
  let alarmCreateError: Error | null = null;
  const createdTabs: string[] = [];
  const clearedOverlays: number[] = [];
  const activeAlarms = new Set<string>();

  installNativeChrome(context, () => createMockPort(), {
    manifest: {
      version: '1.0.5',
      permissions: ['tabs'],
      optional_permissions: ['nativeMessaging'],
    },
    storage: { session: sessionArea },
    permissions: {
      contains: () => Promise.resolve(granted),
      request: () => {
        if (requestBehavior === 'throw') {
          return Promise.reject(new Error('Must be called in user gesture.'));
        }
        granted = true;
        return Promise.resolve(true);
      },
      remove: () => {
        granted = false;
        return Promise.resolve(true);
      },
    },
    alarms: {
      get: (name: string) =>
        Promise.resolve(activeAlarms.has(name) ? { name } : undefined),
      create: (name: string) => {
        if (alarmCreateError !== null) return Promise.reject(alarmCreateError);
        activeAlarms.add(name);
        return Promise.resolve();
      },
      clear: (name: string) => {
        activeAlarms.delete(name);
        return Promise.resolve(true);
      },
    },
    tabs: {
      query: () => Promise.resolve([]),
      create: (opts: { readonly url?: string }) => {
        if (opts.url !== undefined) createdTabs.push(opts.url);
        return Promise.resolve({ id: 99 });
      },
    },
  });

  const bridge = startNativeBridge({
    autoStart: false,
    execute: () => Promise.resolve({ ok: true }),
    resolveTab: ({ tab }) => tab ?? 1,
    beginObservationCheck: () => () => Promise.resolve(null),
  });

  const controller = createLocalCliController({
    serverOrigin: 'https://mcp.ventrilo.ai',
    bridge: () => bridge,
    ensureOfflineExclusionsLoaded: () => Promise.resolve(),
    clearLiveTabOverlay: (tab) => {
      clearedOverlays.push(tab);
      return Promise.resolve();
    },
    focusTab: () => Promise.resolve(),
    verifyExternalDocument: () => Promise.resolve(true),
  });

  const externalSender = {
    tab: { id: 1, windowId: 7, incognito: false },
    documentId: 'doc-1',
  };

  // 1. chrome.permissions.request() failure opens bundled local-cli.html#enable.
  const fallback = await controller.handleExternalRequest(
    { type: 'local-cli-enable' },
    externalSender,
  );
  assert.deepEqual(fallback, { status: 'opened-extension-page' });
  assert.deepEqual(createdTabs, [
    'chrome-extension://fixture-extension-id/local-cli.html#enable',
  ]);

  // 2. Post-grant failure in syncPermission surfaces explicitly (NOT misclassified as opened-extension-page).
  requestBehavior = 'grant';
  alarmCreateError = new Error('alarm quota');
  await assert.rejects(
    controller.handleExternalRequest(
      { type: 'local-cli-enable' },
      externalSender,
    ),
    /alarm quota/u,
  );
  assert.equal(createdTabs.length, 1);

  // 3. Clean sync succeeds, creates nativeWatchdogAlarm, and starts bridge.
  alarmCreateError = null;
  await controller.syncPermission();
  assert.equal(activeAlarms.has(nativeWatchdogAlarm), true);
  assert.equal(bridge.isEnabled(), true);

  // 4. Local Stop aborts active signal, latches stopped state, and returns nativeOverlayThread.
  const abortBeforeStop = controller.activeAbortSignal();
  assert.equal(abortBeforeStop.aborted, false);
  const stopResult = await controller.stopFromBrowser();
  assert.deepEqual(stopResult, {
    status: 'stopped',
    threads: [nativeOverlayThread],
  });
  assert.equal(abortBeforeStop.aborted, true);
  assert.equal(await controller.isStopped(), true);

  // 5. Tracked Mode 1a tabs are cleared individually on disable without wiping untracked or handed-off Cloud tabs.
  controller.trackTab(11);
  controller.trackTab(22);
  controller.trackTab(33);
  controller.forgetTab(33);
  const disabled = await controller.handleExternalRequest(
    { type: 'local-cli-disable' },
    externalSender,
  );
  assert.deepEqual(disabled, { status: 'disabled' });
  assert.deepEqual(clearedOverlays, [11, 22]);
  assert.equal(bridge.isEnabled(), false);
  assert.equal(activeAlarms.has(nativeWatchdogAlarm), false);
});

void it('hydrates persisted Mode 1a and Cloud overlay tabs after MV3 SW restart, reads stop state tolerantly, and formats build-aware resume URLs', async (context) => {
  const sessionArea = createMemoryStorageArea();
  const clearedNative: number[] = [];
  let granted = true;

  installNativeChrome(context, () => createMockPort(), {
    manifest: {
      version: '1.0.5',
      permissions: ['tabs'],
      optional_permissions: ['nativeMessaging'],
    },
    storage: { session: sessionArea },
    permissions: {
      contains: () => Promise.resolve(granted),
      remove: () => {
        granted = false;
        return Promise.resolve(true);
      },
    },
    alarms: {
      get: () => Promise.resolve(undefined),
      create: () => Promise.resolve(),
      clear: () => Promise.resolve(true),
    },
  });

  const makeBridge = () =>
    startNativeBridge({
      autoStart: false,
      execute: () => Promise.resolve({ ok: true }),
      resolveTab: ({ tab }) => tab ?? 1,
      beginObservationCheck: () => () => Promise.resolve(null),
    });

  // Instance 1 (before SW restart): tracks Mode 1a tabs and Cloud overlay tabs.
  const controller1 = createLocalCliController({
    serverOrigin: 'https://mcp.ventrilo.ai',
    bridge: makeBridge,
    ensureOfflineExclusionsLoaded: () => Promise.resolve(),
    clearLiveTabOverlay: (tab) => {
      clearedNative.push(tab);
      return Promise.resolve();
    },
    focusTab: () => Promise.resolve(),
    verifyExternalDocument: () => Promise.resolve(true),
  });
  const cloudTabs1 = createSessionTabSet(cloudOverlayTabsKey);
  controller1.trackTab(101);
  controller1.trackTab(102);
  controller1.forgetTab(102);
  cloudTabs1.add(102);
  cloudTabs1.add(202);
  await flushMicrotasks();

  // Simulate additive fields & unknown element shape written by a future build.
  sessionArea.store.set(cloudOverlayTabsKey, {
    v: 2,
    tabs: [102, 'future-entry', -1, 202],
  });

  // Instance 2 (after MV3 SW restart — empty in-memory sets, same chrome.storage.session).
  const controller2 = createLocalCliController({
    serverOrigin: 'https://mcp.ventrilo.ai',
    bridge: makeBridge,
    ensureOfflineExclusionsLoaded: () => Promise.resolve(),
    clearLiveTabOverlay: (tab) => {
      clearedNative.push(tab);
      return Promise.resolve();
    },
    focusTab: () => Promise.resolve(),
    verifyExternalDocument: () => Promise.resolve(true),
  });
  const cloudTabs2 = createSessionTabSet(cloudOverlayTabsKey);

  // Revoking permission after restart hydrates persisted Mode 1a tabs and clears tab 101 only.
  granted = false;
  await controller2.syncPermission();
  assert.deepEqual(clearedNative, [101]);

  // Cloud overlay teardown after restart hydrates persisted Cloud tabs tolerantly.
  assert.deepEqual(await cloudTabs2.drain(), [102, 202]);
  assert.deepEqual(await cloudTabs2.drain(), []);

  // Tolerant ventrilo-native-stopped-v1 parsing (boolean, future object, fail-closed on corrupt).
  sessionArea.store.delete(nativeStoppedKey);
  assert.equal(await controller2.isStopped(), false);
  sessionArea.store.set(nativeStoppedKey, true);
  assert.equal(await controller2.isStopped(), true);
  sessionArea.store.set(nativeStoppedKey, false);
  assert.equal(await controller2.isStopped(), false);
  sessionArea.store.set(nativeStoppedKey, {
    stopped: true,
    stoppedAt: 1_700_000_000_000,
    tabId: 101,
  });
  assert.equal(await controller2.isStopped(), true);
  sessionArea.store.set(nativeStoppedKey, {
    stopped: false,
    reason: 'resumed',
  });
  assert.equal(await controller2.isStopped(), false);
  for (const corrupt of ['corrupt', null, {}, { stopped: 'yes' }]) {
    sessionArea.store.set(nativeStoppedKey, corrupt);
    assert.equal(await controller2.isStopped(), true);
  }

  // Build-aware stopped error URLs: unpacked local points directly to local-cli.html, hosted includes offline fallback.
  const localMsg = formatLocalCliStoppedError('http://127.0.0.1:47821');
  assert.match(
    localMsg,
    /chrome-extension:\/\/fixture-extension-id\/local-cli\.html/u,
  );
  assert.doesNotMatch(localMsg, /127\.0\.0\.1:47821\/local-cli/u);

  const hostedMsg = formatLocalCliStoppedError('https://mcp.ventrilo.ai');
  assert.match(hostedMsg, /https:\/\/mcp\.ventrilo\.ai\/local-cli/u);
  assert.match(
    hostedMsg,
    /chrome-extension:\/\/fixture-extension-id\/local-cli\.html/u,
  );
});

function createGate(): {
  readonly promise: Promise<void>;
  readonly open: () => void;
} {
  let openGate: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  return {
    promise,
    open: () => {
      openGate?.();
    },
  };
}

async function resetOfflineExclusionState(): Promise<void> {
  setNativeExclusionsActive(false);
  clearAccountPageExclusions();
  try {
    await clearCachedPageExclusions();
  } catch {
    // Ignore mock cleanup errors.
  }
}

void it('serializes concurrent syncPermission calls with post-await rechecks and activates exclusions/bridge before alarms.get', async (context) => {
  const sessionArea = createMemoryStorageArea();
  const localArea = createMemoryStorageArea();
  let granted = true;
  const activeAlarms = new Set<string>();
  const exclusionsGate = createGate();
  let policyActiveBeforeAlarmsGet = false;
  let bridgeEnabledBeforeAlarmsGet = false;

  installNativeChrome(context, () => createMockPort(), {
    manifest: {
      version: '1.0.5',
      permissions: ['tabs'],
      optional_permissions: ['nativeMessaging'],
    },
    storage: { local: localArea, session: sessionArea },
    permissions: {
      contains: () => Promise.resolve(granted),
    },
    alarms: {
      get: (name: string) => {
        policyActiveBeforeAlarmsGet = currentExclusionPolicy() !== null;
        bridgeEnabledBeforeAlarmsGet = bridge.isEnabled();
        return Promise.resolve(activeAlarms.has(name) ? { name } : undefined);
      },
      create: (name: string) => {
        activeAlarms.add(name);
        return Promise.resolve();
      },
      clear: (name: string) => {
        activeAlarms.delete(name);
        return Promise.resolve(true);
      },
    },
  });
  context.after(() => {
    setNativeExclusionsActive(false);
    clearAccountPageExclusions();
  });

  const bridge = startNativeBridge({
    autoStart: false,
    execute: () => Promise.resolve({ ok: true }),
    resolveTab: ({ tab }) => tab ?? 1,
    beginObservationCheck: () => () => Promise.resolve(null),
  });

  let useGate = false;
  const controller = createLocalCliController({
    serverOrigin: 'https://mcp.ventrilo.ai',
    bridge: () => bridge,
    ensureOfflineExclusionsLoaded: () =>
      useGate ? exclusionsGate.promise : Promise.resolve(),
    clearLiveTabOverlay: () => Promise.resolve(),
    focusTab: () => Promise.resolve(),
  });

  // 1. Cold-start sync activates native exclusions and starts bridge BEFORE alarms.get() resolves.
  await controller.syncPermission();
  assert.equal(policyActiveBeforeAlarmsGet, true);
  assert.equal(bridgeEnabledBeforeAlarmsGet, true);
  assert.equal(activeAlarms.has(nativeWatchdogAlarm), true);

  // 2. Concurrent revoke during a paused syncPermission cannot resurrect bridge or watchdog alarm.
  useGate = true;
  const grantSync = controller.syncPermission();
  await flushMicrotasks();
  granted = false;
  const revokeSync = controller.syncPermission();
  exclusionsGate.open();
  await Promise.all([grantSync, revokeSync]);
  assert.equal(bridge.isEnabled(), false);
  assert.equal(activeAlarms.has(nativeWatchdogAlarm), false);
  assert.equal(currentExclusionPolicy(), null);
});

void it('accepts additive fields on native-bridge envelopes/actions and immediately replies with error on unsupported actions', async (context) => {
  const { ports } = installNativeChrome(context, () => createMockPort());

  startNativeBridge({
    execute: (action) => Promise.resolve({ handled: action.type }),
    resolveTab: ({ tab }) => tab ?? 1,
    beginObservationCheck: () => () => Promise.resolve(null),
  });
  const port = ports[0];
  assert.ok(port);

  // Additive fields on ping -> replies pong.
  port.sendMessage({ kind: 'ping', v: 2, ts: 12345 });
  assert.ok(
    port.posted.some(
      (msg) =>
        typeof msg === 'object' &&
        msg !== null &&
        'kind' in msg &&
        msg.kind === 'pong',
    ),
  );

  // Additive fields on request envelope + status/tabs actions succeed.
  port.sendMessage({
    kind: 'request',
    id: 'req-additive-status',
    v: 2,
    action: { type: 'status', includeMetrics: true },
  });
  port.sendMessage({
    kind: 'request',
    id: 'req-additive-tabs',
    v: 2,
    action: { type: 'tabs', filter: 'active' },
  });
  await flushMicrotasks();
  assert.deepEqual(readEnvelope(port.posted, 'req-additive-status'), {
    ok: true,
    result: { handled: 'status' },
  });
  assert.deepEqual(readEnvelope(port.posted, 'req-additive-tabs'), {
    ok: true,
    result: { handled: 'tabs' },
  });

  // Unknown future action or invalid params immediately returns an error envelope (never hangs 45s).
  port.sendMessage({
    kind: 'request',
    id: 'req-future-action',
    action: { type: 'future_tool', payload: 123 },
  });
  const unsupported = readEnvelope(port.posted, 'req-future-action');
  assert.equal(unsupported.ok, false);
  assert.match(unsupported.error, /Unsupported or invalid Local CLI action/u);
});

void it('parses cached offline exclusions tolerantly per-element, preserves other accounts on cold-start clear, and serializes async writes', async (context) => {
  const localArea = createMemoryStorageArea();
  installNativeChrome(context, () => createMockPort(), {
    storage: { local: localArea },
  });
  context.after(resetOfflineExclusionState);

  // 1. Tolerant per-element parsing: additive fields, >128 domains, and mixed valid/unknown entries.
  const manyDomains = Array.from(
    { length: 140 },
    (_, i) => `blocked-${String(i)}.example`,
  );
  localArea.store.set('ventrilo-cached-page-exclusions-v1', {
    account: 'acct-A',
    revision: 7,
    futureTopLevel: true,
    exclusions: {
      domains: ['bank.example', { regex: '.*' }, 42, ...manyDomains],
      pages: [
        'https://portal.example/secret',
        'ftp://unsupported.example/file',
        { pattern: '/admin/*' },
      ],
      patterns: ['https://*.future.example/*'],
    },
  });
  await loadCachedPageExclusions();
  setNativeExclusionsActive(true);
  assert.equal(excludedPage('https://bank.example/account'), true);
  assert.equal(excludedPage('https://blocked-139.example/login'), true);
  assert.equal(excludedPage('https://portal.example/secret'), true);
  assert.equal(excludedPage('https://ordinary.example/home'), false);

  // 2. Cold-start clearCachedPageExclusions('acct-B') before hydration preserves acct-A's stored exclusions.
  // Clear in-memory cache via undefined-missing load on a detached snapshot, then restore acct-A in storage.
  localArea.store.delete('ventrilo-cached-page-exclusions-v1');
  await loadCachedPageExclusions();
  assert.equal(excludedPage('https://bank.example/account'), false);

  localArea.store.set('ventrilo-cached-page-exclusions-v1', {
    account: 'acct-A',
    revision: 8,
    exclusions: { domains: ['bank.example'], pages: [] },
  });
  // cached is currently null in memory; erasing acct-B must inspect storage and preserve acct-A.
  await clearCachedPageExclusions('acct-B');
  assert.ok(localArea.store.has('ventrilo-cached-page-exclusions-v1'));
  await loadCachedPageExclusions();
  assert.equal(excludedPage('https://bank.example/account'), true);

  // Erasing acct-A clears it even from cold-start (cached === null).
  localArea.store.delete('ventrilo-cached-page-exclusions-v1');
  await loadCachedPageExclusions();
  localArea.store.set('ventrilo-cached-page-exclusions-v1', {
    account: 'acct-A',
    revision: 8,
    exclusions: { domains: ['bank.example'], pages: [] },
  });
  await clearCachedPageExclusions('acct-A');
  assert.equal(
    localArea.store.has('ventrilo-cached-page-exclusions-v1'),
    false,
  );

  // 3. Serialized writes prevent a slow older revision from overwriting a newer revision (without clear) or post-erasure clear.
  const firstWriteGate = createGate();
  const secondRaceGate = createGate();
  let setCalls = 0;
  const originalSet = localArea.set;
  const slowLocalArea = {
    ...localArea,
    set: async (entries: Record<string, unknown>) => {
      setCalls += 1;
      if (setCalls === 1) await firstWriteGate.promise;
      if (setCalls === 3) await secondRaceGate.promise;
      await originalSet(entries);
    },
  };
  installNativeChrome(context, () => createMockPort(), {
    storage: { local: slowLocalArea },
  });

  // 3a. Slow pRev1 vs pRev2 WITHOUT pClear: newer revision (new-bank.example) must win.
  const pRev1 = cacheAccountPageExclusions('acct-A', {
    revision: 1,
    exclusions: { domains: ['old-bank.example'], pages: [] },
  });
  const pRev2 = cacheAccountPageExclusions('acct-A', {
    revision: 2,
    exclusions: { domains: ['new-bank.example'], pages: [] },
  });
  firstWriteGate.open();
  await Promise.all([pRev1, pRev2]);
  assert.equal(excludedPage('https://new-bank.example/'), true);
  assert.equal(excludedPage('https://old-bank.example/'), false);

  // 3b. Slow pRev3 followed by pClear: clear must run after pRev3 and remove storage.
  const pRev3 = cacheAccountPageExclusions('acct-A', {
    revision: 3,
    exclusions: { domains: ['stale-bank.example'], pages: [] },
  });
  const pClear = clearCachedPageExclusions('acct-A');
  secondRaceGate.open();
  await Promise.all([pRev3, pClear]);
  assert.equal(
    localArea.store.has('ventrilo-cached-page-exclusions-v1'),
    false,
  );
  assert.equal(excludedPage('https://stale-bank.example/'), false);
  assert.equal(excludedPage('https://new-bank.example/'), false);

  // 4. Corrupt top-level cache entries (missing exclusions or non-object) fail safely without throwing.
  for (const corrupt of [{ account: 'acct-A' }, 'not-an-object', null, 42]) {
    localArea.store.set('ventrilo-cached-page-exclusions-v1', corrupt);
    await loadCachedPageExclusions();
    assert.equal(excludedPage('https://new-bank.example/'), false);
    assert.deepEqual(currentExclusionPolicy()?.exclusions, {
      domains: [],
      pages: [],
    });
  }
});

void it('keeps nativeSessionActive false on sync connectNative/hello failures, serializes SessionTabSet drain+add & 256-tab eviction, and handles alarm revocation races', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  context.after(resetOfflineExclusionState);

  const sessionArea = createMemoryStorageArea();
  let granted = true;
  let connectBehavior: 'throw-connect' | 'throw-hello' | 'ok' = 'throw-connect';
  let alarmsGetGate: ReturnType<typeof createGate> | null = null;
  let alarmsCreateGate: ReturnType<typeof createGate> | null = null;
  let alarmCreateCalls = 0;
  const activeAlarms = new Set<string>();

  installNativeChrome(
    context,
    () => {
      if (connectBehavior === 'throw-connect') {
        throw new Error('Native host binary missing');
      }
      if (connectBehavior === 'throw-hello') {
        return createMockPort({
          onPostMessage: () => {
            throw new Error('Native hello failed');
          },
        });
      }
      return createMockPort();
    },
    {
      manifest: {
        version: '1.0.5',
        permissions: ['tabs'],
        optional_permissions: ['nativeMessaging'],
      },
      storage: { session: sessionArea },
      permissions: { contains: () => Promise.resolve(granted) },
      alarms: {
        get: async (name: string) => {
          if (alarmsGetGate !== null) await alarmsGetGate.promise;
          return activeAlarms.has(name) ? { name } : undefined;
        },
        create: async (name: string) => {
          alarmCreateCalls += 1;
          activeAlarms.add(name);
          if (alarmsCreateGate !== null) await alarmsCreateGate.promise;
        },
        clear: (name: string) => {
          activeAlarms.delete(name);
          return Promise.resolve(true);
        },
      },
    },
  );

  const bridge = startNativeBridge({
    autoStart: false,
    execute: () => Promise.resolve({ ok: true }),
    resolveTab: ({ tab }) => tab ?? 1,
    beginObservationCheck: () => () => Promise.resolve(null),
  });
  const controller = createLocalCliController({
    serverOrigin: 'https://mcp.ventrilo.ai',
    bridge: () => bridge,
    ensureOfflineExclusionsLoaded: () => Promise.resolve(),
    clearLiveTabOverlay: () => Promise.resolve(),
    focusTab: () => Promise.resolve(),
  });

  // 1a. Defect #1: sync connectNative() throw must NOT leave nativeSessionActive stuck true.
  await controller.syncPermission();
  assert.equal(bridge.isConnected(), false);
  assert.equal(currentExclusionPolicy(), null);

  // 1b. Defect #1: sync hello postMessage() throw on reconnect path also keeps exclusions inactive.
  connectBehavior = 'throw-hello';
  await controller.syncPermission();
  assert.equal(bridge.isConnected(), false);
  assert.equal(currentExclusionPolicy(), null);

  // 2a. Revocation while awaiting alarms.get() tears down before creating watchdog alarm.
  connectBehavior = 'ok';
  activeAlarms.clear();
  alarmCreateCalls = 0;
  alarmsGetGate = createGate();
  const revokeAtGet = controller.syncPermission();
  await flushMicrotasks();
  assert.equal(bridge.isConnected(), true);
  assert.ok(currentExclusionPolicy() !== null);
  granted = false;
  alarmsGetGate.open();
  await revokeAtGet;
  alarmsGetGate = null;
  assert.equal(alarmCreateCalls, 0);
  assert.equal(activeAlarms.has(nativeWatchdogAlarm), false);
  assert.equal(bridge.isEnabled(), false);
  assert.equal(currentExclusionPolicy(), null);

  // 2b. Revocation while awaiting alarms.create() tears down and clears the newly created alarm.
  granted = true;
  alarmsCreateGate = createGate();
  const revokeAtCreate = controller.syncPermission();
  await flushMicrotasks();
  assert.equal(alarmCreateCalls, 1);
  assert.equal(activeAlarms.has(nativeWatchdogAlarm), true);
  granted = false;
  alarmsCreateGate.open();
  await revokeAtCreate;
  alarmsCreateGate = null;
  assert.equal(activeAlarms.has(nativeWatchdogAlarm), false);
  assert.equal(bridge.isEnabled(), false);
  assert.equal(currentExclusionPolicy(), null);

  // 3a. Defect #2: drain() followed synchronously by add(newTab) during pending hydration must NOT wipe newTab.
  const hydrateGate = createGate();
  const gatedSession = {
    ...sessionArea,
    get: async (key: string) => {
      await hydrateGate.promise;
      return sessionArea.get(key);
    },
  };
  installNativeChrome(context, () => createMockPort(), {
    storage: { session: gatedSession },
  });
  sessionArea.store.set(nativeOverlayTabsKey, { tabs: [10, 20] });
  const raceTabSet = createSessionTabSet(nativeOverlayTabsKey);
  const firstDrain = raceTabSet.drain();
  raceTabSet.add(30);
  hydrateGate.open();
  assert.deepEqual(await firstDrain, [10, 20]);
  assert.deepEqual(await raceTabSet.drain(), [30]);

  // 3b. Defect #2: pre-hydration add() at 256-tab budget must evict oldest stored tab (1), NOT newTab (999).
  installNativeChrome(context, () => createMockPort(), {
    storage: { session: sessionArea },
  });
  const stored256 = Array.from({ length: 256 }, (_, index) => index + 1);
  sessionArea.store.set(nativeOverlayTabsKey, { tabs: stored256 });
  const budgetTabSet = createSessionTabSet(nativeOverlayTabsKey);
  budgetTabSet.add(999);
  const drainedBudget = await budgetTabSet.drain();
  assert.equal(drainedBudget.length, 256);
  assert.equal(drainedBudget[0], 2);
  assert.equal(drainedBudget.at(-1), 999);
  assert.equal(drainedBudget.includes(1), false);
});

void it('covers all handleExternalRequest and handleInternalMessage controller branches', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  context.after(resetOfflineExclusionState);

  const sessionArea = createMemoryStorageArea();
  let granted = false;
  let verifyDocOk = true;
  let verifyDocCalls = 0;
  let requestMode: 'deny' | 'throw' | 'grant' = 'deny';
  let removeResult = false;
  let manifestPermissions: string[] = ['tabs'];
  let manifestOptional: string[] = ['nativeMessaging'];
  const focusedTabs: unknown[] = [];
  const createdTabs: string[] = [];
  const queryTabs: { readonly id: number; readonly incognito: boolean }[] = [
    { id: 50, incognito: true },
    { id: 51, incognito: false },
  ];

  installNativeChrome(context, () => createMockPort(), {
    manifest: {
      version: '1.0.5',
      get permissions() {
        return manifestPermissions;
      },
      get optional_permissions() {
        return manifestOptional;
      },
    },
    storage: { session: sessionArea },
    permissions: {
      contains: () => Promise.resolve(granted),
      request: () => {
        if (requestMode === 'throw') {
          return Promise.reject(new Error('Gesture required'));
        }
        if (requestMode === 'deny') return Promise.resolve(false);
        granted = true;
        return Promise.resolve(true);
      },
      remove: () => {
        if (removeResult) granted = false;
        return Promise.resolve(removeResult);
      },
    },
    alarms: {
      get: () => Promise.resolve(undefined),
      create: () => Promise.resolve(),
      clear: () => Promise.resolve(true),
    },
    tabs: {
      query: () => Promise.resolve(queryTabs),
      create: (opts: { readonly url?: string }) => {
        if (opts.url !== undefined) createdTabs.push(opts.url);
        return Promise.resolve({ id: 99 });
      },
    },
  });

  const bridge = startNativeBridge({
    autoStart: false,
    execute: () => Promise.resolve({ ok: true }),
    resolveTab: ({ tab }) => tab ?? 1,
    beginObservationCheck: () => () => Promise.resolve(null),
  });
  const controller = createLocalCliController({
    serverOrigin: 'https://mcp.ventrilo.ai',
    bridge: () => bridge,
    ensureOfflineExclusionsLoaded: () => Promise.resolve(),
    clearLiveTabOverlay: () => Promise.resolve(),
    focusTab: (tab) => {
      focusedTabs.push(tab);
      return Promise.resolve();
    },
    verifyExternalDocument: () => {
      verifyDocCalls += 1;
      return Promise.resolve(verifyDocOk);
    },
  });

  const extSender = {
    tab: { id: 1, windowId: 7, incognito: false },
    documentId: 'doc-1',
  };

  // 1. local-cli-status bypasses verifyExternalDocument and reads status directly.
  assert.deepEqual(
    await controller.handleExternalRequest(
      { type: 'local-cli-status' },
      extSender,
    ),
    {
      installed: true,
      granted: false,
      optional: true,
      connected: false,
      stopped: false,
      extensionVersion: '1.0.5',
    },
  );
  assert.equal(verifyDocCalls, 0);

  // 2. verifyExternalDocument -> false fails closed for mutating external requests.
  verifyDocOk = false;
  assert.deepEqual(
    await controller.handleExternalRequest(
      { type: 'local-cli-enable' },
      extSender,
    ),
    {
      status: 'failed',
      error: 'The Local CLI page changed before the request could finish.',
    },
  );
  verifyDocOk = true;

  // 3. local-cli-resume when ungranted fails explicitly.
  assert.deepEqual(
    await controller.handleExternalRequest(
      { type: 'local-cli-resume' },
      extSender,
    ),
    { status: 'failed', error: 'Local CLI permission is not enabled.' },
  );

  // 4. local-cli-enable when prompt dismissed returns 'denied'.
  requestMode = 'deny';
  assert.deepEqual(
    await controller.handleExternalRequest(
      { type: 'local-cli-enable' },
      extSender,
    ),
    { status: 'denied' },
  );

  // 5. openFallbackPage focuses existing non-incognito tab while skipping incognito tab.
  requestMode = 'throw';
  assert.deepEqual(
    await controller.handleExternalRequest(
      { type: 'local-cli-enable' },
      extSender,
    ),
    { status: 'opened-extension-page' },
  );
  assert.deepEqual(focusedTabs, [{ id: 51, incognito: false }]);
  assert.equal(createdTabs.length, 0);

  // 6. Grant permission, stop from browser, then resume via local-cli-resume.
  requestMode = 'grant';
  assert.deepEqual(
    await controller.handleExternalRequest(
      { type: 'local-cli-enable' },
      extSender,
    ),
    { status: 'enabled', connected: true },
  );
  await controller.stopFromBrowser();
  assert.equal(await controller.isStopped(), true);
  assert.deepEqual(
    await controller.handleExternalRequest(
      { type: 'local-cli-resume' },
      extSender,
    ),
    { status: 'enabled', connected: true },
  );
  assert.equal(await controller.isStopped(), false);

  // 7. local-cli-disable when remove() returns false surfaces explicit failure.
  removeResult = false;
  assert.deepEqual(
    await controller.handleExternalRequest(
      { type: 'local-cli-disable' },
      extSender,
    ),
    { status: 'failed', error: 'Chrome did not remove the permission.' },
  );

  // 8. local-cli-disable when nativeMessaging is required (non-optional) returns 'required'.
  manifestPermissions = ['tabs', 'nativeMessaging'];
  manifestOptional = [];
  assert.deepEqual(
    await controller.handleExternalRequest(
      { type: 'local-cli-disable' },
      extSender,
    ),
    { status: 'required' },
  );
  manifestPermissions = ['tabs'];
  manifestOptional = ['nativeMessaging'];

  // 9. handleInternalMessage rejects foreign sender.id, wrong sender.url, and invalid messages.
  const validInternalSender = {
    id: 'fixture-extension-id',
    url: 'chrome-extension://fixture-extension-id/local-cli.html#enable',
  };
  assert.equal(
    controller.handleInternalMessage(
      { type: 'local-cli-internal-status' },
      { ...validInternalSender, id: 'other-extension-id' },
    ),
    null,
  );
  assert.equal(
    controller.handleInternalMessage(
      { type: 'local-cli-internal-status' },
      {
        id: 'fixture-extension-id',
        url: 'chrome-extension://fixture-extension-id/options.html',
      },
    ),
    null,
  );
  assert.equal(
    controller.handleInternalMessage(
      { type: 'local-cli-internal-status' },
      { id: 'fixture-extension-id' },
    ),
    null,
  );
  assert.equal(
    controller.handleInternalMessage(
      { type: 'unknown-internal' },
      validInternalSender,
    ),
    null,
  );

  // 10. handleInternalMessage serves local-cli-internal-status and local-cli-internal-sync (resume false/true + additive keys).
  await controller.stopFromBrowser();
  const statusReply = controller.handleInternalMessage(
    { type: 'local-cli-internal-status' },
    validInternalSender,
  );
  assert.ok(statusReply !== null);
  assert.deepEqual(await statusReply, {
    installed: true,
    granted: true,
    optional: true,
    connected: true,
    stopped: true,
    extensionVersion: '1.0.5',
  });

  const syncNoResume = controller.handleInternalMessage(
    { type: 'local-cli-internal-sync', resume: false, extraKey: 'ignored' },
    validInternalSender,
  );
  assert.ok(syncNoResume !== null);
  assert.equal((await syncNoResume).stopped, true);

  const syncResume = controller.handleInternalMessage(
    { type: 'local-cli-internal-sync', resume: true, extraKey: 'ignored' },
    validInternalSender,
  );
  assert.ok(syncResume !== null);
  const resumedStatus = await syncResume;
  assert.equal(resumedStatus.stopped, false);
  assert.equal(resumedStatus.connected, true);
});

void it('rejects in-flight native admissions when stopFromBrowser races storage reads, exclusions loading, or resume', async (context) => {
  context.after(resetOfflineExclusionState);

  const sessionArea = createMemoryStorageArea();
  let getGate: ReturnType<typeof createGate> | null = null;
  let setGate: ReturnType<typeof createGate> | null = null;
  let removeGate: ReturnType<typeof createGate> | null = null;
  let exclusionsGate: ReturnType<typeof createGate> | null = null;

  const gatedSession = {
    store: sessionArea.store,
    async get(key: string) {
      // Snapshot pre-Stop storage before pausing so opening getGate after
      // stopFromBrowser() reproduces a stale pre-Stop Chrome storage read.
      const snapshot = await sessionArea.get(key);
      if (key === nativeStoppedKey && getGate !== null) {
        const activeGate = getGate;
        getGate = null;
        await activeGate.promise;
      }
      return snapshot;
    },
    async set(entries: Record<string, unknown>) {
      if (nativeStoppedKey in entries && setGate !== null) {
        const activeGate = setGate;
        setGate = null;
        await activeGate.promise;
      }
      await sessionArea.set(entries);
    },
    async remove(keys: string | readonly string[]) {
      const list = typeof keys === 'string' ? [keys] : keys;
      if (list.includes(nativeStoppedKey) && removeGate !== null) {
        const activeGate = removeGate;
        removeGate = null;
        await activeGate.promise;
      }
      await sessionArea.remove(keys);
    },
  };

  const { ports } = installNativeChrome(context, () => createMockPort(), {
    manifest: {
      version: '1.0.5',
      permissions: ['tabs'],
      optional_permissions: ['nativeMessaging'],
    },
    storage: { session: gatedSession },
    permissions: { contains: () => Promise.resolve(true) },
    alarms: {
      get: () => Promise.resolve({ name: nativeWatchdogAlarm }),
      create: () => Promise.resolve(),
      clear: () => Promise.resolve(true),
    },
  });

  const dispatchedSignals: AbortSignal[] = [];
  const controller = createLocalCliController({
    serverOrigin: 'https://mcp.ventrilo.ai',
    bridge: () => bridge,
    ensureOfflineExclusionsLoaded: async () => {
      if (exclusionsGate !== null) {
        const activeGate = exclusionsGate;
        exclusionsGate = null;
        await activeGate.promise;
      }
    },
    clearLiveTabOverlay: () => Promise.resolve(),
    focusTab: () => Promise.resolve(),
    verifyExternalDocument: () => Promise.resolve(true),
  });
  const bridge = startNativeBridge({
    autoStart: true,
    execute: async (action, portSignal) => {
      const signal = await controller.admitAction(portSignal);
      dispatchedSignals.push(signal);
      return { dispatched: action.type };
    },
    resolveTab: ({ tab }) => tab ?? 1,
    beginObservationCheck: () => () => Promise.resolve(null),
  });

  const viewId = '58468bb5-12f4-4215-bd95-1dd34a984709';
  const port = ports[0];
  assert.ok(port);
  const extSender = {
    tab: { id: 1, windowId: 7, incognito: false },
    documentId: 'doc-1',
  };

  // 1. Stop fires while isStopped() awaits chrome.storage.session.get and storage returns stale pre-Stop value.
  const stopDuringGet = createGate();
  getGate = stopDuringGet;
  port.sendMessage({
    kind: 'request',
    id: 'req-stop-during-get',
    action: { type: 'click', view: viewId, x: 10, y: 20 },
  });
  await flushMicrotasks();
  assert.equal(getGate, null);
  await controller.stopFromBrowser();
  stopDuringGet.open();
  await flushMicrotasks();
  const stopDuringGetReply = readEnvelope(port.posted, 'req-stop-during-get');
  assert.equal(stopDuringGetReply.ok, false);
  assert.match(
    stopDuringGetReply.error,
    /Local CLI control was stopped from Chrome/u,
  );
  assert.equal(dispatchedSignals.length, 0);

  // Resume cleanly before next race case.
  assert.deepEqual(
    await controller.handleExternalRequest(
      { type: 'local-cli-resume' },
      extSender,
    ),
    { status: 'enabled', connected: true },
  );

  // 2. Both Stop AND Resume complete while an earlier request is still awaiting isStopped().
  // The pre-Stop request must still be rejected via its captured pre-await sessionSignal.
  const stopAndResumeDuringGet = createGate();
  getGate = stopAndResumeDuringGet;
  port.sendMessage({
    kind: 'request',
    id: 'req-stop-resume-during-get',
    action: { type: 'click', view: viewId, x: 30, y: 40 },
  });
  await flushMicrotasks();
  assert.equal(getGate, null);
  await controller.stopFromBrowser();
  assert.deepEqual(
    await controller.handleExternalRequest(
      { type: 'local-cli-resume' },
      extSender,
    ),
    { status: 'enabled', connected: true },
  );
  stopAndResumeDuringGet.open();
  await flushMicrotasks();
  const stopAndResumeReply = readEnvelope(
    port.posted,
    'req-stop-resume-during-get',
  );
  assert.equal(stopAndResumeReply.ok, false);
  assert.match(
    stopAndResumeReply.error,
    /Local CLI control was stopped from Chrome/u,
  );
  assert.equal(dispatchedSignals.length, 0);

  // 3. A post-Resume action is admitted with the fresh session signal, and a subsequent Stop aborts it.
  port.sendMessage({
    kind: 'request',
    id: 'req-after-resume',
    action: { type: 'tabs' },
  });
  await flushMicrotasks();
  assert.deepEqual(readEnvelope(port.posted, 'req-after-resume'), {
    ok: true,
    result: { dispatched: 'tabs' },
  });
  assert.equal(dispatchedSignals.length, 1);
  const admittedSignal = dispatchedSignals[0];
  assert.ok(admittedSignal);
  assert.equal(admittedSignal.aborted, false);

  // 4. An action arriving while stopFromBrowser() is still awaiting chrome.storage.session.set is rejected immediately.
  const pendingSetGate = createGate();
  setGate = pendingSetGate;
  const stopPromise = controller.stopFromBrowser();
  assert.equal(admittedSignal.aborted, true);
  port.sendMessage({
    kind: 'request',
    id: 'req-during-stop-set',
    action: { type: 'tabs' },
  });
  await flushMicrotasks();
  assert.equal(setGate, null);
  const duringStopSetReply = readEnvelope(port.posted, 'req-during-stop-set');
  assert.equal(duringStopSetReply.ok, false);
  assert.match(
    duringStopSetReply.error,
    /Local CLI control was stopped from Chrome/u,
  );
  assert.equal(dispatchedSignals.length, 1);
  pendingSetGate.open();
  await stopPromise;

  // 5. Stop fires while admitAction awaits ensureOfflineExclusionsLoaded() before isStopped().
  assert.deepEqual(
    await controller.handleExternalRequest(
      { type: 'local-cli-resume' },
      extSender,
    ),
    { status: 'enabled', connected: true },
  );
  const stopDuringExclusions = createGate();
  exclusionsGate = stopDuringExclusions;
  port.sendMessage({
    kind: 'request',
    id: 'req-stop-during-exclusions',
    action: { type: 'tabs' },
  });
  await flushMicrotasks();
  assert.equal(exclusionsGate, null);
  await controller.stopFromBrowser();
  stopDuringExclusions.open();
  await flushMicrotasks();
  const stopDuringExclusionsReply = readEnvelope(
    port.posted,
    'req-stop-during-exclusions',
  );
  assert.equal(stopDuringExclusionsReply.ok, false);
  assert.match(
    stopDuringExclusionsReply.error,
    /Local CLI control was stopped from Chrome/u,
  );
  assert.equal(dispatchedSignals.length, 1);

  // 6. Stop racing a pending Resume keeps sessionAbort aborted and storage latched as stopped.
  const pendingRemoveGate = createGate();
  removeGate = pendingRemoveGate;
  const resumePromise = controller.handleExternalRequest(
    { type: 'local-cli-resume' },
    extSender,
  );
  await flushMicrotasks();
  assert.equal(removeGate, null);
  const racingStopPromise = controller.stopFromBrowser();
  pendingRemoveGate.open();
  await Promise.all([resumePromise, racingStopPromise]);
  assert.equal(controller.activeAbortSignal().aborted, true);
  assert.equal(await controller.isStopped(), true);
  assert.equal(sessionArea.store.get(nativeStoppedKey), true);
});

void it('reloads once with a chrome.storage.local cooldown when connectNative is unbound after optional nativeMessaging grant', async (context) => {
  const localArea = createMemoryStorageArea();
  const sessionArea = createMemoryStorageArea();
  let granted = true;
  let clock = 100_000;
  let connectNativeAvailable = false;
  let reloadCount = 0;
  const focusedTabIds: number[] = [];
  const createdTabs: string[] = [];
  let queriedTabs: {
    readonly id: number;
    readonly url: string;
    readonly incognito: boolean;
  }[] = [
    {
      id: 42,
      url: 'https://mcp.ventrilo.ai/local-cli',
      incognito: false,
    },
  ];

  installNativeChrome(context, () => createMockPort(), {
    manifest: {
      version: '1.0.6',
      permissions: ['tabs'],
      optional_permissions: ['nativeMessaging'],
    },
    storage: { local: localArea, session: sessionArea },
    permissions: {
      contains: () => Promise.resolve(granted),
      remove: () => {
        granted = false;
        return Promise.resolve(true);
      },
    },
    alarms: {
      get: () => Promise.resolve(undefined),
      create: () => Promise.resolve(),
      clear: () => Promise.resolve(true),
    },
    tabs: {
      query: () => Promise.resolve(queriedTabs),
      create: (opts: { readonly url?: string }) => {
        if (opts.url !== undefined) createdTabs.push(opts.url);
        return Promise.resolve({ id: 99 });
      },
    },
  });

  const makeBridge = () =>
    startNativeBridge({
      autoStart: false,
      execute: () => Promise.resolve({ ok: true }),
      resolveTab: ({ tab }) => tab ?? 1,
      beginObservationCheck: () => () => Promise.resolve(null),
    });

  const makeController = (bridge: ReturnType<typeof makeBridge>) =>
    createLocalCliController({
      serverOrigin: 'https://mcp.ventrilo.ai',
      bridge: () => bridge,
      ensureOfflineExclusionsLoaded: () => Promise.resolve(),
      clearLiveTabOverlay: () => Promise.resolve(),
      focusTab: (tab) => {
        if (tab.id !== undefined) focusedTabIds.push(tab.id);
        return Promise.resolve();
      },
      verifyExternalDocument: () => Promise.resolve(true),
      isConnectNativeAvailable: () => connectNativeAvailable,
      reloadExtension: () => {
        reloadCount += 1;
      },
      now: () => clock,
      reloadDelayMs: 0,
    });

  // 1. Hosted /local-cli tab open: focuses hosted tab, persists cooldown with reopenExtensionPage:false, reloads once.
  const preReloadBridge = makeBridge();
  const preReloadController = makeController(preReloadBridge);
  await preReloadController.syncPermission();
  assert.equal(reloadCount, 1);
  assert.equal(preReloadBridge.isEnabled(), false);
  assert.deepEqual(focusedTabIds, [42]);
  assert.deepEqual(localArea.store.get(nativeConnectReloadKey), {
    at: 100_000,
    reopenExtensionPage: false,
  });

  // 2. If connectNative is STILL unavailable in a restarted worker within 30s, cooldown prevents a reload loop.
  clock += 5_000;
  const loopGuardController = makeController(makeBridge());
  await loopGuardController.syncPermission();
  assert.equal(reloadCount, 1);

  // 3. After reload with connectNative bound: clears marker, starts bridge, does not reopen local-cli.html.
  connectNativeAvailable = true;
  const postReloadBridge = makeBridge();
  const postReloadController = makeController(postReloadBridge);
  await postReloadController.syncPermission();
  assert.equal(postReloadBridge.isEnabled(), true);
  assert.equal(postReloadBridge.isConnected(), true);
  assert.equal(localArea.store.has(nativeConnectReloadKey), false);
  assert.deepEqual(createdTabs, []);

  // 4. With NO hosted /local-cli tab open before reload, post-reload startup reopens local-cli.html cleanly.
  clock += 60_000;
  connectNativeAvailable = false;
  queriedTabs = [];
  const standalonePre = makeController(makeBridge());
  await standalonePre.syncPermission();
  assert.equal(reloadCount, 2);
  assert.deepEqual(localArea.store.get(nativeConnectReloadKey), {
    at: 165_000,
    reopenExtensionPage: true,
  });

  connectNativeAvailable = true;
  const standalonePostBridge = makeBridge();
  const standalonePost = makeController(standalonePostBridge);
  await standalonePost.syncPermission();
  assert.equal(standalonePostBridge.isConnected(), true);
  assert.equal(localArea.store.has(nativeConnectReloadKey), false);
  assert.deepEqual(createdTabs, [
    'chrome-extension://fixture-extension-id/local-cli.html',
  ]);

  // 5. Disabling Local CLI clears any stored reload marker.
  await localArea.set({
    [nativeConnectReloadKey]: { at: clock, reopenExtensionPage: false },
  });
  await standalonePost.handleExternalRequest(
    { type: 'local-cli-disable' },
    { tab: { id: 1, windowId: 7, incognito: false }, documentId: 'doc-1' },
  );
  assert.equal(localArea.store.has(nativeConnectReloadKey), false);
});
