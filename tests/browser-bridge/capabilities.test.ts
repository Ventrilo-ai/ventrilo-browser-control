import assert from 'node:assert/strict';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { it, type TestContext } from 'node:test';
import type {
  DurableObjectNamespace,
  DurableObjectState,
  WebSocket as WorkersWebSocket,
} from '@cloudflare/workers-types/index.ts';
import { z } from 'zod';
import {
  browserCapabilitiesQuery,
  editorEventsCapability,
  browserFailureSchema,
  browserProtocol,
  browserResponseSchema,
  browserSocketPath,
  browserUninstallQuery,
  connectorAcceptedSchema,
  connectorConfirmedSchema,
  connectorExclusionsSchema,
  navigateTabDetailsCapability,
  navigateTabResultSchema,
  openLinkWithoutTabCapability,
  pageStatusCapability,
  pointerDragCapability,
  pageViewSchema,
  semanticActionsCapability,
  tabStatesCapability,
  tabsSchema,
  videoToolsCapability,
  unsupportedBrowserCommandResponse,
} from '../../src/browser-bridge/index.ts';
import {
  AccountBridge,
  claimMonitorInvitation,
  enrollBrowser,
  routeBrowserConnection,
  seeBrowserPage,
  setupUsage,
} from '../../src/browser-bridge/server.ts';
import { verifyBridgeRoutingToken } from '../../src/browser-bridge/routing-token.ts';
import { sessionHeaders } from '../../src/browser-bridge/session.ts';
import {
  browserPlatformSchema,
  connectorReadySchema,
  monitorChatSchema,
  trackingResultSchema,
} from '../../src/monitor/index.ts';

import { testRoutingKeys, testRoutingSecret } from './routing-token-fixture.ts';

const account = 'account-a';
const bridgeDoId = 'a'.repeat(64);
const extensionOrigin = `chrome-extension://${'a'.repeat(32)}`;
const thread = '1234567890abcdef1234567890abcdef';

const rollbackConnectionSchema = z.strictObject({
  role: z.literal('browser'),
  reconnectAttempt: z.int().min(0).max(100).nullable().optional(),
  token: z.uuid(),
  ownerId: z.string().min(1),
  startedAt: z.int().nonnegative(),
  browser: z.uuid(),
  extension_version: z.string().min(1),
  platform: browserPlatformSchema.optional(),
  generation: z.uuid(),
  accepted: z.boolean(),
  protocol: z.literal(browserProtocol),
  session: z
    .strictObject({
      id: z.string(),
      expiresAt: z.int(),
    })
    .optional(),
  grantRevision: z.uuid().optional(),
  wantsUninstallKey: z.literal(true).optional(),
});

// Pinned copies of the strict handshake readers shipped through extension 1.0.4.
// An unknown field here makes those extensions disconnect without retrying.
const shippedReadySchema = z.strictObject({
  type: z.literal('connector_ready'),
  token: z.uuid(),
  account: z.string().min(1).max(128),
  generation: z.uuid(),
});
const shippedConfirmedSchema = z.strictObject({
  type: z.literal('connector_accepted'),
  token: z.uuid(),
  generation: z.uuid(),
  policy: z.strictObject({
    revision: z.int().nonnegative(),
    exclusions: z.strictObject({
      domains: z.array(z.string()),
      pages: z.array(z.string()),
    }),
  }),
  uninstallKey: z.uuid().optional(),
});

class FakeWorkersWebSocket implements WorkersWebSocket {
  readyState: number = WebSocket.OPEN;
  url: string | null = null;
  protocol: string | null = null;
  extensions: string | null = null;
  binaryType: 'blob' | 'arraybuffer' = 'arraybuffer';
  bufferedAmount = 0;
  onopen: WorkersWebSocket['onopen'] = null;
  onmessage: WorkersWebSocket['onmessage'] = null;
  onclose: WorkersWebSocket['onclose'] = null;
  onerror: WorkersWebSocket['onerror'] = null;
  readonly sent: string[] = [];
  readonly closed: {
    code?: number | undefined;
    reason?: string | undefined;
  }[] = [];
  #attachment: unknown = null;
  #sendWaiters: ((value: undefined) => void)[] = [];

  addEventListener: WorkersWebSocket['addEventListener'] = unavailable;
  removeEventListener: WorkersWebSocket['removeEventListener'] = unavailable;
  dispatchEvent: WorkersWebSocket['dispatchEvent'] = unavailable;

  accept(): void {
    return undefined;
  }

  send(message: ArrayBuffer | ArrayBufferView | string): void {
    if (typeof message !== 'string')
      throw new Error('Unexpected binary socket message.');
    this.sent.push(message);
    for (const notify of this.#sendWaiters.splice(0)) notify(undefined);
  }

  async waitForSent(count: number): Promise<void> {
    while (this.sent.length < count) {
      const next = Promise.withResolvers<undefined>();
      this.#sendWaiters.push(next.resolve);
      await next.promise;
    }
  }

  close(code?: number, reason?: string): void {
    this.readyState = WebSocket.CLOSED;
    this.closed.push({ code, reason });
  }

  serializeAttachment(attachment: unknown): void {
    this.#attachment = structuredClone(attachment);
  }

  deserializeAttachment(): unknown {
    return structuredClone(this.#attachment);
  }
}

function unavailable(): never {
  return assert.fail('Unexpected Durable Object operation.');
}

function createFixture(
  t: TestContext,
  env?: ConstructorParameters<typeof AccountBridge>[1],
) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const database = new DatabaseSync(':memory:');
  const values = new Map<string, unknown>();
  const background: Promise<unknown>[] = [];
  const sockets = new Map<FakeWorkersWebSocket, string[]>();
  let alarm: number | null = null;

  const OriginalResponse = globalThis.Response;
  const previousResponse = Object.getOwnPropertyDescriptor(
    globalThis,
    'Response',
  );
  const previousPair = Object.getOwnPropertyDescriptor(
    globalThis,
    'WebSocketPair',
  );
  const previousAutoResponse = Object.getOwnPropertyDescriptor(
    globalThis,
    'WebSocketRequestResponsePair',
  );

  // Node's Response constructor rejects status 101; subclass it for DO upgrade tests.
  class UpgradeResponse extends OriginalResponse {
    constructor(
      body?: BodyInit | null,
      init?: ResponseInit & { readonly webSocket?: unknown },
    ) {
      if (init?.status === 101 && 'webSocket' in init) {
        super(body, { status: 200 });
        Object.defineProperty(this, 'status', { value: 101 });
        Object.defineProperty(this, 'ok', { value: false });
        Object.defineProperty(this, 'webSocket', { value: init.webSocket });
        return;
      }
      super(body, init);
    }
  }

  Object.defineProperty(globalThis, 'Response', {
    configurable: true,
    value: UpgradeResponse,
  });
  Object.defineProperty(globalThis, 'WebSocketPair', {
    configurable: true,
    value: class {
      readonly 0 = new FakeWorkersWebSocket();
      readonly 1 = new FakeWorkersWebSocket();
    },
  });
  if (!Object.hasOwn(globalThis, 'WebSocketRequestResponsePair')) {
    Object.defineProperty(globalThis, 'WebSocketRequestResponsePair', {
      configurable: true,
      value: class {
        readonly request = '';
        readonly response = '';
      },
    });
  }

  t.after(async () => {
    await Promise.all(background);
    database.close();
    if (previousResponse === undefined)
      Reflect.deleteProperty(globalThis, 'Response');
    else Object.defineProperty(globalThis, 'Response', previousResponse);
    if (previousPair === undefined)
      Reflect.deleteProperty(globalThis, 'WebSocketPair');
    else Object.defineProperty(globalThis, 'WebSocketPair', previousPair);
    if (previousAutoResponse === undefined)
      Reflect.deleteProperty(globalThis, 'WebSocketRequestResponsePair');
    else
      Object.defineProperty(
        globalThis,
        'WebSocketRequestResponsePair',
        previousAutoResponse,
      );
  });

  const id = { toString: () => bridgeDoId, equals: () => true };
  const state: DurableObjectState = {
    exports: {},
    props: undefined,
    id,
    storage: {
      sql: {
        exec: unavailable,
        databaseSize: 0,
        get Cursor(): never {
          return unavailable();
        },
        get Statement(): never {
          return unavailable();
        },
      },
      kv: {
        get: unavailable,
        list: unavailable,
        put: (key, value) => {
          values.set(key, value);
        },
        delete: (key) => values.delete(key),
      },
      getAlarm: () => Promise.resolve(alarm),
      setAlarm: (at) => {
        alarm = Number(at);
        return Promise.resolve();
      },
      transactionSync(closure) {
        database.exec('SAVEPOINT fixture');
        try {
          const result = closure();
          database.exec('RELEASE fixture');
          return result;
        } catch (cause) {
          database.exec('ROLLBACK TO fixture');
          database.exec('RELEASE fixture');
          throw cause;
        }
      },
      get: unavailable,
      list: unavailable,
      put: unavailable,
      delete: unavailable,
      deleteAll: unavailable,
      transaction: unavailable,
      deleteAlarm: unavailable,
      sync: unavailable,
      getCurrentBookmark: unavailable,
      getBookmarkForTime: unavailable,
      onNextSessionRestoreBookmark: unavailable,
    },
    waitUntil: (task) => {
      background.push(task);
    },
    facets: {
      get: unavailable,
      abort: unavailable,
      delete: unavailable,
      clone: unavailable,
    },
    blockConcurrencyWhile: unavailable,
    acceptWebSocket(ws, tags) {
      if (!(ws instanceof FakeWorkersWebSocket))
        throw new Error('Expected FakeWorkersWebSocket.');
      sockets.set(ws, [...(tags ?? [])]);
    },
    getWebSockets(tag) {
      const entries = [...sockets.entries()];
      if (tag === undefined) return entries.map(([ws]) => ws);
      return entries.filter(([, tags]) => tags.includes(tag)).map(([ws]) => ws);
    },
    setWebSocketAutoResponse: () => undefined,
    getWebSocketAutoResponse: unavailable,
    getWebSocketAutoResponseTimestamp: () => null,
    setHibernatableWebSocketEventTimeout: unavailable,
    getHibernatableWebSocketEventTimeout: unavailable,
    getTags(ws) {
      if (!(ws instanceof FakeWorkersWebSocket)) return [];
      return sockets.get(ws) ?? [];
    },
    abort: unavailable,
  };

  t.mock.method(state.storage.kv, 'get', (key: string) => values.get(key));
  t.mock.method(
    state.storage.sql,
    'exec',
    (query: string, ...args: SQLInputValue[]) => {
      const rows = database.prepare(query).all(...args);
      return {
        one() {
          assert.equal(rows.length, 1);
          return rows[0];
        },
        toArray: () => rows,
      };
    },
  );

  const bridge = new AccountBridge(state, {
    BRIDGE_ROUTING_SECRET: testRoutingSecret,
    ...env,
  });
  const namespace: DurableObjectNamespace = {
    idFromName: unavailable,
    newUniqueId: unavailable,
    idFromString: unavailable,
    jurisdiction: unavailable,
    get: unavailable,
    getByName(owner) {
      assert.equal(owner, account);
      const stub = { id, connect: unavailable, fetch: unavailable };
      t.mock.method(stub, 'fetch', (url: string, init: RequestInit) =>
        bridge.fetch(new Request(url, init)),
      );
      return stub;
    },
  };

  const session = {
    account,
    id: 'a'.repeat(64),
    expiresAt: Date.now() + 60_000,
  };

  async function startActivity(): Promise<string> {
    const response = await bridge.fetch(
      new Request('https://browser/tracking', {
        method: 'POST',
        headers: {
          ...sessionHeaders(session),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          kind: 'connect',
          activity: thread,
          task: 'Verify browser capabilities',
          agent: 'Codex',
          chat_url: null,
          native: null,
        }),
      }),
    );
    assert.equal(response.status, 200);
    const tracked = trackingResultSchema.parse(await response.json());
    assert.equal(tracked.state, 'linked');
    return tracked.thread;
  }

  async function connectBrowser(
    browserId: string,
    capabilities?: string,
    reconnectAttempt?: number,
    wantsUninstallKey = false,
  ): Promise<{
    socket: FakeWorkersWebSocket;
    handshake: unknown[];
    tags: string[];
    token: string;
    initialAttachment: unknown;
    acceptedAttachment: unknown;
  }> {
    await enrollBrowser(
      namespace,
      session,
      browserId,
      Math.floor(Date.now() / 1000),
      true,
    );
    const params = new URLSearchParams({
      browser: browserId,
      extension_version: '1.0.0',
      protocol: browserProtocol,
    });
    if (capabilities !== undefined)
      params.set(browserCapabilitiesQuery, capabilities);
    if (reconnectAttempt !== undefined)
      params.set('reconnect_attempt', String(reconnectAttempt));
    if (wantsUninstallKey) params.set(browserUninstallQuery, '1');

    const upgrade = await routeBrowserConnection(
      new Request(
        `https://mcp.example.test${browserSocketPath}?${params.toString()}`,
        { headers: { Origin: extensionOrigin, Upgrade: 'websocket' } },
      ),
      session,
      namespace,
      extensionOrigin,
    );
    assert.equal(upgrade.status, 101);
    const matched = [...sockets.entries()].find(([ws]) => {
      const parsed = rollbackConnectionSchema.safeParse(
        ws.deserializeAttachment(),
      );
      return parsed.success && parsed.data.browser === browserId;
    });
    assert.ok(matched !== undefined);
    const [socket, tags] = matched;
    const initialAttachment = socket.deserializeAttachment();
    const ready = connectorReadySchema.parse(
      JSON.parse(socket.sent.at(0) ?? ''),
    );
    assert.equal(ready.account, bridgeDoId);
    if (ready.routingToken !== undefined) {
      assert.equal(
        await verifyBridgeRoutingToken(
          ready.routingToken,
          testRoutingKeys,
          'deleted-accounts',
        ),
        bridgeDoId,
      );
      assert.equal(
        await verifyBridgeRoutingToken(
          ready.routingToken,
          testRoutingKeys,
          'file-upload',
        ),
        null,
      );
    }
    if (ready.uninstallRoutingToken !== undefined) {
      assert.equal(
        await verifyBridgeRoutingToken(
          ready.uninstallRoutingToken,
          testRoutingKeys,
          'browser-uninstall',
        ),
        bridgeDoId,
      );
      assert.equal(
        await verifyBridgeRoutingToken(
          ready.uninstallRoutingToken,
          testRoutingKeys,
          'deleted-accounts',
        ),
        null,
      );
    }
    bridge.webSocketMessage(
      socket,
      JSON.stringify(
        connectorAcceptedSchema.parse({
          type: 'connector_accepted',
          token: ready.token,
          generation: ready.generation,
        }),
      ),
    );
    const acceptedAttachment = socket.deserializeAttachment();
    const handshake = socket.sent
      .splice(0)
      .map((frame): unknown => JSON.parse(frame));
    return {
      socket,
      handshake,
      tags,
      token: ready.token,
      initialAttachment,
      acceptedAttachment,
    };
  }

  function injectLegacyHibernatedSocket(
    browserId: string,
    generation: string,
    grantRevision: string,
  ): FakeWorkersWebSocket {
    for (const [existing] of sockets) {
      const parsed = rollbackConnectionSchema.safeParse(
        existing.deserializeAttachment(),
      );
      if (parsed.success && parsed.data.browser === browserId)
        sockets.delete(existing);
    }
    const ws = new FakeWorkersWebSocket();
    ws.serializeAttachment(
      rollbackConnectionSchema.parse({
        role: 'browser',
        token: crypto.randomUUID(),
        ownerId: account,
        startedAt: Date.now(),
        browser: browserId,
        extension_version: '0.9.0',
        generation,
        accepted: true,
        protocol: browserProtocol,
        session: { id: session.id, expiresAt: session.expiresAt },
        grantRevision,
      }),
    );
    sockets.set(ws, ['retry:1']);
    return ws;
  }

  function sendCommand(
    command: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    return bridge.fetch(
      new Request('https://browser/command', {
        method: 'POST',
        headers: {
          ...sessionHeaders(session),
          'Content-Type': 'application/json',
          ...extraHeaders,
        },
        body: JSON.stringify(command),
      }),
    );
  }

  function uploadCapture(token: string, query: string, body: unknown) {
    return bridge.fetch(
      new Request('https://browser/monitor/capture' + query, {
        method: 'POST',
        headers: {
          ...sessionHeaders(session),
          'X-Ventrilo-Producer': 'browser',
          'X-Ventrilo-Connection': token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
    );
  }

  function respondChunked(
    socket: FakeWorkersWebSocket,
    payload: unknown,
  ): void {
    const parsed = browserResponseSchema.parse(payload);
    bridge.webSocketMessage(
      socket,
      JSON.stringify({
        type: 'response_chunk',
        id: parsed.id,
        index: 0,
        count: 1,
        data: JSON.stringify(parsed),
      }),
    );
  }

  return {
    bridge,
    namespace,
    session,
    sockets,
    startActivity,
    connectBrowser,
    injectLegacyHibernatedSocket,
    sendCommand,
    uploadCapture,
    respondChunked,
  };
}

void it('parses capability query params into DO tags without changing rollback-compatible socket attachments', async (t) => {
  const fx = createFixture(t);
  await setupUsage(fx.namespace, account, false);

  const capableBrowser = '00000000-0000-4000-8000-000000000001';
  const legacyBrowser = '00000000-0000-4000-8000-000000000002';

  const capable = await fx.connectBrowser(
    capableBrowser,
    `${openLinkWithoutTabCapability}, future-capability, ${navigateTabDetailsCapability}, ${tabStatesCapability}, ${semanticActionsCapability}, ${openLinkWithoutTabCapability}`,
    2,
  );
  assert.deepEqual(capable.tags, [
    'retry:2',
    `cap:${openLinkWithoutTabCapability}`,
    `cap:${navigateTabDetailsCapability}`,
    `cap:${tabStatesCapability}`,
    `cap:${semanticActionsCapability}`,
  ]);

  const legacy = await fx.connectBrowser(legacyBrowser);
  assert.deepEqual(legacy.tags, []);

  const parsedCapableInitial = rollbackConnectionSchema.parse(
    capable.initialAttachment,
  );
  const parsedCapableAccepted = rollbackConnectionSchema.parse(
    capable.acceptedAttachment,
  );
  const parsedLegacyAccepted = rollbackConnectionSchema.parse(
    legacy.acceptedAttachment,
  );
  assert.equal(parsedCapableInitial.accepted, false);
  assert.equal(parsedCapableAccepted.accepted, true);
  assert.deepEqual(
    Object.keys(parsedCapableAccepted).sort(),
    Object.keys(parsedLegacyAccepted).sort(),
  );
});

void it('only requests document status when both the Worker and browser support it', async (t) => {
  const fx = createFixture(t);
  await setupUsage(fx.namespace, account, false);
  const thread = await fx.startActivity();
  const legacyPage = pageViewSchema.omit({ response_status: true });
  for (const capability of [pageStatusCapability, undefined]) {
    const browser = crypto.randomUUID();
    const { socket } = await fx.connectBrowser(browser, capability);
    const input = { browser, context: { thread }, tab: 5 };
    // Alternate caller versions on the same socket. The header applies only to
    // its own command. A context field cannot opt an older Worker in.
    for (const caller of ['current', 'legacy', 'unknown-version']) {
      const count = socket.sent.length;
      const pending =
        caller === 'current'
          ? seeBrowserPage(fx.namespace, account, input)
          : fx
              .sendCommand(
                {
                  ...input,
                  type: 'see_page',
                  id: crypto.randomUUID(),
                  context:
                    caller === 'legacy'
                      ? { thread }
                      : { thread, page_status: true },
                },
                caller === 'legacy' ? {} : { 'X-Ventrilo-Page-Status': '2' },
              )
              .then(async (response) =>
                legacyPage.parse(await response.json()),
              );
      await socket.waitForSent(count + 1);
      const { id, context } = z
        .object({
          id: z.uuid(),
          context: z.strictObject({
            thread: z.literal(thread),
            checkpoint: z.int(),
            page_status: z.literal(true).optional(),
          }),
        })
        .parse(JSON.parse(socket.sent[count] ?? ''));
      fx.respondChunked(socket, {
        id,
        ok: true,
        type: 'see_page',
        page: {
          mode: 'image',
          view: crypto.randomUUID(),
          url: 'https://example.test/',
          title: 'Example',
          settling: 'settled',
          png: 'iVBORw0KGgo=',
          ...(context.page_status ? { response_status: 429 } : {}),
        },
      });
      const result = await pending;
      const enabled = capability !== undefined && caller === 'current';
      assert.equal(context.page_status, enabled ? true : undefined);
      assert.equal(
        'response_status' in result ? result.response_status : undefined,
        enabled ? 429 : undefined,
      );
    }
  }
});

void it('routes editor events only to a supporting extension and preserves legacy keys', async (t) => {
  const fx = createFixture(t);
  await setupUsage(fx.namespace, account, false);
  const thread = await fx.startActivity();
  const browser = crypto.randomUUID();
  const legacy = crypto.randomUUID();
  const { socket } = await fx.connectBrowser(browser, editorEventsCapability);
  const old = await fx.connectBrowser(legacy);
  const view = crypto.randomUUID();
  const point = { type: 'press_key', context: { thread }, view, x: 12, y: 23 };
  for (const key of [
    { shortcut: 't' },
    { shortcut: 'b', meta: true, focused_editor: true },
    { paste: 'Hello' },
  ]) {
    const rejected = await fx.sendCommand({
      ...point,
      key,
      browser: legacy,
      id: crypto.randomUUID(),
    });
    assert.equal(rejected.status, 409);
    const { failure } = z
      .object({ failure: browserFailureSchema })
      .parse(await rejected.json());
    assert.equal(failure.code, 'unsupported-browser-capability');
    assert.equal(failure.action?.status, 'not-attempted');
  }
  assert.equal(old.socket.sent.length, 0);
  for (const key of ['Enter', { shortcut: 'c' }, { paste: 'Hello' }]) {
    const id = crypto.randomUUID();
    const current = typeof key === 'string' ? old.socket : socket;
    const count = current.sent.length;
    const pending = fx.sendCommand({
      ...point,
      key,
      browser: current === socket ? browser : legacy,
      id,
    });
    await current.waitForSent(count + 1);
    const sent = z
      .object({ key: z.unknown() })
      .parse(JSON.parse(current.sent[count] ?? ''));
    assert.deepEqual(sent.key, key);
    fx.respondChunked(current, {
      id,
      ok: true,
      type: 'press_key',
      page: {
        view,
        url: 'https://example.test/',
        title: 'Example',
        settling: 'settled',
        png: 'iVBORw0KGgo=',
      },
    });
    assert.equal((await pending).status, 200);
  }
});

void it('guards tab-less open_link behind open-link-without-tab before MonitorStore.seen without closing legacy sockets', async (t) => {
  const fx = createFixture(t);
  await setupUsage(fx.namespace, account, false);
  const activeThread = await fx.startActivity();

  const capableBrowser = '00000000-0000-4000-8000-000000000001';
  const legacyBrowser = '00000000-0000-4000-8000-000000000002';
  const capable = await fx.connectBrowser(
    capableBrowser,
    openLinkWithoutTabCapability,
  );
  const legacy = await fx.connectBrowser(legacyBrowser);

  // Absent capability: rejected with 409 unsupported-browser-capability (not-attempted)
  // before MonitorStore.seen and without sending on or closing the WebSocket.
  const rejectedId = crypto.randomUUID();
  const rejectedResponse = await fx.sendCommand({
    type: 'open_link',
    id: rejectedId,
    browser: legacyBrowser,
    context: { thread: activeThread },
    url: 'https://example.test/tabless',
  });
  assert.equal(rejectedResponse.status, 409);
  const rejectedBody = z
    .strictObject({ error: z.string(), failure: browserFailureSchema })
    .parse(await rejectedResponse.json());
  assert.equal(rejectedBody.failure.stage, 'dispatch');
  assert.equal(rejectedBody.failure.code, 'unsupported-browser-capability');
  assert.equal(rejectedBody.failure.action?.status, 'not-attempted');
  assert.equal(legacy.socket.sent.length, 0);
  assert.equal(legacy.socket.readyState, WebSocket.OPEN);
  assert.equal(legacy.socket.closed.length, 0);

  const historyBefore = await fx.bridge.fetch(
    new Request(`https://browser/monitor/history?chat=${activeThread}`, {
      headers: sessionHeaders(fx.session),
    }),
  );
  assert.equal(historyBefore.status, 200);
  const historyBody = z
    .object({ entries: z.array(z.unknown()) })
    .parse(await historyBefore.json());
  assert.equal(historyBody.entries.length, 0);

  const stateBefore = await fx.bridge.fetch(
    new Request('https://browser/monitor/state', {
      headers: sessionHeaders(fx.session),
    }),
  );
  assert.equal(stateBefore.status, 200);
  const stateBody = z
    .object({ chats: z.array(monitorChatSchema) })
    .parse(await stateBefore.json());
  const chat = stateBody.chats.find((item) => item.id === activeThread);
  assert.ok(chat !== undefined);
  assert.equal(chat.activity, null);
  assert.equal(chat.latestImage, null);

  // open_link WITH tab on the same legacy socket still succeeds.
  const withTabId = crypto.randomUUID();
  const withTabPending = fx.sendCommand({
    type: 'open_link',
    id: withTabId,
    browser: legacyBrowser,
    context: { thread: activeThread },
    tab: 5,
    url: 'https://example.test/with-tab',
  });
  await legacy.socket.waitForSent(1);
  assert.equal(legacy.socket.sent.length, 1);
  const sentWithTab = z
    .object({ type: z.literal('open_link'), tab: z.number(), url: z.string() })
    .parse(JSON.parse(legacy.socket.sent[0] ?? ''));
  assert.equal(sentWithTab.tab, 5);
  fx.respondChunked(legacy.socket, {
    id: withTabId,
    ok: true,
    type: 'open_link',
    tab: 18,
  });
  const withTabResponse = await withTabPending;
  assert.equal(withTabResponse.status, 200);
  assert.equal(await withTabResponse.json(), 18);

  // Present capability: tab-less open_link is forwarded and completes.
  const tablessId = crypto.randomUUID();
  const tablessPending = fx.sendCommand({
    type: 'open_link',
    id: tablessId,
    browser: capableBrowser,
    context: { thread: activeThread },
    url: 'https://example.test/tabless',
  });
  await capable.socket.waitForSent(1);
  assert.equal(capable.socket.sent.length, 1);
  const sentTabless = z
    .strictObject({
      type: z.literal('open_link'),
      id: z.uuid(),
      browser: z.uuid(),
      url: z.string(),
      context: z.object({ thread: z.string(), checkpoint: z.int() }),
    })
    .parse(JSON.parse(capable.socket.sent[0] ?? ''));
  assert.equal(sentTabless.url, 'https://example.test/tabless');
  fx.respondChunked(capable.socket, {
    id: tablessId,
    ok: true,
    type: 'open_link',
    tab: 29,
  });
  const tablessResponse = await tablessPending;
  assert.equal(tablessResponse.status, 200);
  assert.equal(await tablessResponse.json(), 29);
});

void it('gates navigate_tab details: true on navigate-tab-details and accepts redirected receipts', async (t) => {
  const fx = createFixture(t);
  await setupUsage(fx.namespace, account, false);
  const activeThread = await fx.startActivity();

  const capableBrowser = '00000000-0000-4000-8000-000000000001';
  const hibernatedBrowser = '00000000-0000-4000-8000-000000000003';
  const capable = await fx.connectBrowser(
    capableBrowser,
    navigateTabDetailsCapability,
  );

  // Capable socket: outgoing navigate_tab includes details: true, and accepts redirected.
  const capableCmdId = crypto.randomUUID();
  const capablePending = fx.sendCommand({
    type: 'navigate_tab',
    id: capableCmdId,
    browser: capableBrowser,
    context: { thread: activeThread },
    tab: 7,
    url: 'https://example.test/start?q=1',
  });
  await capable.socket.waitForSent(1);
  assert.equal(capable.socket.sent.length, 1);
  const sentCapable = z
    .strictObject({
      type: z.literal('navigate_tab'),
      id: z.uuid(),
      browser: z.uuid(),
      tab: z.int(),
      url: z.string(),
      details: z.literal(true),
      context: z.object({ thread: z.string(), checkpoint: z.int() }),
    })
    .parse(JSON.parse(capable.socket.sent[0] ?? ''));
  assert.equal(sentCapable.details, true);

  fx.respondChunked(capable.socket, {
    id: capableCmdId,
    ok: true,
    type: 'navigate_tab',
    result: {
      tab: 7,
      status: 'redirected',
      url: 'https://example.test/landing',
    },
  });
  const capableResponse = await capablePending;
  assert.equal(capableResponse.status, 200);
  assert.deepEqual(
    navigateTabResultSchema.parse(await capableResponse.json()),
    {
      tab: 7,
      status: 'redirected',
      url: 'https://example.test/landing',
    },
  );

  // Legacy / hibernated socket without cap:navigate-tab-details omits details and accepts legacy requested.
  const hibernatedSetup = await fx.connectBrowser(hibernatedBrowser);
  const { generation, grantRevision } = rollbackConnectionSchema.parse(
    hibernatedSetup.acceptedAttachment,
  );
  assert.ok(grantRevision !== undefined);

  const hibernatedSocket = fx.injectLegacyHibernatedSocket(
    hibernatedBrowser,
    generation,
    grantRevision,
  );
  const legacyCmdId = crypto.randomUUID();
  const legacyPending = fx.sendCommand({
    type: 'navigate_tab',
    id: legacyCmdId,
    browser: hibernatedBrowser,
    context: { thread: activeThread },
    tab: 9,
    url: 'https://example.test/legacy',
  });
  await hibernatedSocket.waitForSent(1);
  assert.equal(hibernatedSocket.sent.length, 1);
  const sentLegacy: unknown = JSON.parse(hibernatedSocket.sent[0] ?? '');
  assert.equal(
    typeof sentLegacy === 'object' &&
      sentLegacy !== null &&
      'details' in sentLegacy,
    false,
  );
  fx.respondChunked(hibernatedSocket, {
    id: legacyCmdId,
    ok: true,
    type: 'navigate_tab',
    result: { tab: 9, status: 'requested' },
  });
  const legacyResponse = await legacyPending;
  assert.equal(legacyResponse.status, 200);
  assert.deepEqual(navigateTabResultSchema.parse(await legacyResponse.json()), {
    tab: 9,
    status: 'requested',
  });
});

void it('gates tabs details: true on tab-states and accepts optional frozen or discarded states', async (t) => {
  const fx = createFixture(t);
  await setupUsage(fx.namespace, account, false);

  const capableBrowser = '00000000-0000-4000-8000-000000000001';
  const hibernatedBrowser = '00000000-0000-4000-8000-000000000003';
  const capable = await fx.connectBrowser(capableBrowser, tabStatesCapability);

  // Capable socket: outgoing tabs includes details: true, and response carries optional states.
  const capableCmdId = crypto.randomUUID();
  const capablePending = fx.sendCommand({
    type: 'tabs',
    id: capableCmdId,
    browser: capableBrowser,
    context: { thread: '0'.repeat(32) },
  });
  await capable.socket.waitForSent(1);
  const sentCapable = z
    .strictObject({
      type: z.literal('tabs'),
      id: z.uuid(),
      browser: z.uuid(),
      details: z.literal(true),
      context: z.strictObject({ thread: z.string() }),
    })
    .parse(JSON.parse(capable.socket.sent[0] ?? ''));
  assert.equal(sentCapable.details, true);

  fx.respondChunked(capable.socket, {
    id: capableCmdId,
    ok: true,
    type: 'tabs',
    tabs: [
      { tab: 1, title: 'Active', url: 'https://example.test/active' },
      {
        tab: 2,
        title: 'History / X',
        url: 'https://x.com/i/bookmarks',
        state: 'frozen',
      },
      {
        tab: 3,
        title: 'Old Tab',
        url: 'https://example.test/old',
        state: 'discarded',
      },
      {
        tab: 4,
        title: 'Future Tab',
        url: 'https://example.test/future',
        state: 'archived',
        pinned: true,
      },
    ],
  });
  const capableResponse = await capablePending;
  assert.equal(capableResponse.status, 200);
  assert.equal(capable.socket.closed.length, 0);
  assert.deepEqual(await capableResponse.json(), [
    { tab: 1, title: 'Active', url: 'https://example.test/active' },
    {
      tab: 2,
      title: 'History / X',
      url: 'https://x.com/i/bookmarks',
      state: 'frozen',
    },
    {
      tab: 3,
      title: 'Old Tab',
      url: 'https://example.test/old',
      state: 'discarded',
    },
    { tab: 4, title: 'Future Tab', url: 'https://example.test/future' },
  ]);

  // Legacy / hibernated socket without cap:tab-states omits details and accepts legacy tabs.
  const hibernatedSetup = await fx.connectBrowser(hibernatedBrowser);
  const { generation, grantRevision } = rollbackConnectionSchema.parse(
    hibernatedSetup.acceptedAttachment,
  );
  assert.ok(grantRevision !== undefined);
  const hibernatedSocket = fx.injectLegacyHibernatedSocket(
    hibernatedBrowser,
    generation,
    grantRevision,
  );
  const legacyCmdId = crypto.randomUUID();
  const legacyPending = fx.sendCommand({
    type: 'tabs',
    id: legacyCmdId,
    browser: hibernatedBrowser,
    context: { thread: '0'.repeat(32) },
  });
  await hibernatedSocket.waitForSent(1);
  const sentLegacy: unknown = JSON.parse(hibernatedSocket.sent[0] ?? '');
  assert.equal(
    typeof sentLegacy === 'object' &&
      sentLegacy !== null &&
      'details' in sentLegacy,
    false,
  );
  fx.respondChunked(hibernatedSocket, {
    id: legacyCmdId,
    ok: true,
    type: 'tabs',
    tabs: [{ tab: 5, title: 'Legacy', url: 'https://example.test/legacy' }],
  });
  const legacyResponse = await legacyPending;
  assert.equal(legacyResponse.status, 200);
  assert.deepEqual(tabsSchema.parse(await legacyResponse.json()), [
    { tab: 5, title: 'Legacy', url: 'https://example.test/legacy' },
  ]);
});

void it('retains only recognized screenshot issue codes when a capture is unavailable', async (t) => {
  const fx = createFixture(t);
  await setupUsage(fx.namespace, account, false);
  const thread = await fx.startActivity();
  const browser = crypto.randomUUID();
  const connected = await fx.connectBrowser(browser);
  const unavailable = {
    state: 'unavailable',
    title: '',
    url: '',
    reason: 'Private browser diagnostic',
  };
  const image = {
    state: 'image',
    title: 'Withheld',
    url: 'https://example.test',
    file: {
      file_id: crypto.randomUUID(),
      browser,
      file_name: 'page.png',
      mime_type: 'image/png',
      size_bytes: 128,
      sha256: 'a'.repeat(64),
    },
  };
  for (const [index, { query, revision, observation }] of [
    { query: '', revision: 0, observation: unavailable },
    { query: '?capture_reason=other', revision: 0, observation: unavailable },
    { query: '?capture_reason=queue', revision: 1, observation: unavailable },
    { query: '?capture_reason=queue', revision: 1, observation: image },
  ].entries()) {
    const id = crypto.randomUUID();
    const pending = fx.sendCommand({
      type: 'see_page',
      id,
      browser,
      context: { thread },
      tab: 5,
    });
    await connected.socket.waitForSent(index + 1);
    fx.respondChunked(connected.socket, {
      id,
      ok: true,
      type: 'see_page',
      page: {
        view: crypto.randomUUID(),
        url: 'https://example.test',
        title: 'Test',
        settling: 'settled',
        png: 'iVBORw0KGgo=',
      },
    });
    assert.equal((await pending).status, 200);
    const upload = await fx.uploadCapture(connected.token, query, {
      request: id,
      policy_revision: revision,
      observation,
    });
    assert.equal(upload.status, 200);
  }
  const response = await fx.bridge.fetch(
    new Request(`https://browser/monitor/history?chat=${thread}&calls=1`, {
      headers: sessionHeaders(fx.session),
    }),
  );
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.doesNotMatch(body, /Private browser diagnostic/u);
  const { calls } = z
    .object({
      calls: z.array(
        z.object({
          capture: z.literal('unavailable'),
          reason: z.string().nullable(),
        }),
      ),
    })
    .parse(JSON.parse(body));
  assert.deepEqual(
    calls.map((call) => call.reason),
    ['privacy', 'queue', null, null],
  );
  const history = await fx.bridge.fetch(
    new Request(`https://browser/monitor/history?chat=${thread}`, {
      headers: sessionHeaders(fx.session),
    }),
  );
  assert.deepEqual(await history.json(), { entries: [], before: null });
});

void it('settles unsupported-browser-command replies with 502 not-attempted while isolating concurrent requests and preserving Monitor state', async (t) => {
  const fx = createFixture(t);
  await setupUsage(fx.namespace, account, false);
  const activeThread = await fx.startActivity();

  const browser = '00000000-0000-4000-8000-000000000010';
  const connected = await fx.connectBrowser(browser);
  const seededView = '00000000-0000-4000-8000-000000000011';

  // Seed a real observation so latestImage and the view exist before the unsupported reply.
  const seedId = crypto.randomUUID();
  const seedPending = fx.sendCommand({
    type: 'see_page',
    id: seedId,
    browser,
    context: { thread: activeThread },
    tab: 5,
  });
  await connected.socket.waitForSent(1);
  fx.respondChunked(connected.socket, {
    id: seedId,
    ok: true,
    type: 'see_page',
    page: {
      view: seededView,
      url: 'https://example.test/seeded',
      title: 'Seeded',
      settling: 'settled',
      png: 'iVBORw0KGgo=',
    },
  });
  const seedResponse = await seedPending;
  assert.equal(seedResponse.status, 200);

  const uploadRes = await fx.uploadCapture(
    connected.token,
    '?response_status=404',
    {
      request: seedId,
      policy_revision: 0,
      observation: {
        state: 'image',
        title: 'Seeded',
        url: 'https://example.test/seeded',
        file: {
          file_id: crypto.randomUUID(),
          browser,
          file_name: 'seeded.png',
          mime_type: 'image/png',
          size_bytes: 128,
          sha256: 'a'.repeat(64),
        },
      },
    },
  );
  assert.equal(uploadRes.status, 200);
  const history = await fx.bridge.fetch(
    new Request(
      `https://browser/monitor/history?chat=${activeThread}&page_status=1`,
      {
        headers: sessionHeaders(fx.session),
      },
    ),
  );
  z.object({
    entries: z.tuple([z.object({ response_status: z.literal(404) })]),
  }).parse(await history.json());

  const readChat = async () => {
    const stateResponse = await fx.bridge.fetch(
      new Request('https://browser/monitor/state?focus_target=1', {
        headers: sessionHeaders(fx.session),
      }),
    );
    assert.equal(stateResponse.status, 200);
    const state = z
      .object({
        chats: z.array(
          z.object({
            id: z.string(),
            focusTarget: z
              .object({ browser: z.string(), tab: z.number() })
              .nullable(),
            latestImage: z
              .object({
                id: z.string(),
                operation: z.string(),
                view: z.string().nullable(),
                title: z.string(),
                url: z.string(),
              })
              .nullable(),
          }),
        ),
      })
      .parse(await stateResponse.json());
    const chat = state.chats.find((item) => item.id === activeThread);
    assert.ok(chat !== undefined);
    return chat;
  };
  const beforeChat = await readChat();
  assert.ok(beforeChat.latestImage !== null);
  assert.deepEqual(beforeChat.focusTarget, { browser, tab: 5 });

  // Put both an unsupported command (targeting seededView) and an independent concurrent command in flight.
  const unsupportedId = crypto.randomUUID();
  const unsupportedPending = fx.sendCommand({
    type: 'click',
    id: unsupportedId,
    browser,
    context: { thread: activeThread },
    view: seededView,
    x: 10,
    y: 20,
  });
  const concurrentId = crypto.randomUUID();
  const concurrentPending = fx.sendCommand({
    type: 'open_link',
    id: concurrentId,
    browser,
    context: { thread: activeThread },
    tab: 5,
    url: 'https://example.test/concurrent-with-unsupported',
  });
  await connected.socket.waitForSent(3);

  fx.respondChunked(
    connected.socket,
    unsupportedBrowserCommandResponse(unsupportedId),
  );
  const unsupportedResponse = await unsupportedPending;
  assert.equal(unsupportedResponse.status, 502);
  const body = z
    .strictObject({ error: z.string(), failure: browserFailureSchema })
    .parse(await unsupportedResponse.json());
  assert.equal(body.failure.stage, 'dispatch');
  assert.equal(body.failure.code, 'unsupported-browser-command');
  assert.equal(body.failure.action?.status, 'not-attempted');
  assert.equal(connected.socket.readyState, WebSocket.OPEN);
  assert.equal(connected.socket.closed.length, 0);

  // Monitor retains the prior observation image and focus target without clearing them.
  const afterUnsupported = await readChat();
  assert.deepEqual(afterUnsupported.latestImage, beforeChat.latestImage);
  assert.deepEqual(afterUnsupported.focusTarget, { browser, tab: 5 });

  // The already-pending sibling request on the same socket still settles cleanly.
  fx.respondChunked(connected.socket, {
    id: concurrentId,
    ok: true,
    type: 'open_link',
    tab: 42,
  });
  const concurrentResponse = await concurrentPending;
  assert.equal(concurrentResponse.status, 200);
  assert.equal(await concurrentResponse.json(), 42);
});

void it('guards semantic label, tab-direct, read_text, and observe=text requests behind semantic-actions while stripping observe=image for legacy extensions', async (t) => {
  const fx = createFixture(t);
  await setupUsage(fx.namespace, account, false);
  const activeThread = await fx.startActivity();

  const capableBrowser = '00000000-0000-4000-8000-000000000001';
  const legacyBrowser = '00000000-0000-4000-8000-000000000002';
  const capable = await fx.connectBrowser(
    capableBrowser,
    semanticActionsCapability,
  );
  const legacy = await fx.connectBrowser(legacyBrowser);
  const viewId = '11111111-1111-4111-8111-111111111111';

  const legacyRejectedCommands: Record<string, unknown>[] = [
    {
      type: 'click',
      id: crypto.randomUUID(),
      browser: legacyBrowser,
      context: { thread: activeThread },
      tab: 7,
      label: 'More information...',
    },
    {
      type: 'click',
      id: crypto.randomUUID(),
      browser: legacyBrowser,
      context: { thread: activeThread },
      view: viewId,
      label: 'More information...',
    },
    {
      type: 'write',
      id: crypto.randomUUID(),
      browser: legacyBrowser,
      context: { thread: activeThread },
      tab: 7,
      label: 'Search',
      text: 'hello',
    },
    {
      type: 'write',
      id: crypto.randomUUID(),
      browser: legacyBrowser,
      context: { thread: activeThread },
      view: viewId,
      label: 'Search',
      text: 'hello',
    },
    {
      type: 'write_fields',
      id: crypto.randomUUID(),
      browser: legacyBrowser,
      context: { thread: activeThread },
      tab: 7,
      fields: [{ label: 'Email', text: 'a@example.test' }],
    },
    {
      type: 'write_fields',
      id: crypto.randomUUID(),
      browser: legacyBrowser,
      context: { thread: activeThread },
      view: viewId,
      fields: [{ label: 'Email', text: 'a@example.test' }],
    },
    {
      type: 'write_fields',
      id: crypto.randomUUID(),
      browser: legacyBrowser,
      context: { thread: activeThread },
      view: viewId,
      fields: [{ x: 10, y: 20, text: 'hello' }],
      observe: 'text',
    },
    {
      type: 'click_sequence',
      id: crypto.randomUUID(),
      browser: legacyBrowser,
      context: { thread: activeThread },
      view: viewId,
      targets: [{ x: 10, y: 20 }, { label: 'Confirm' }],
      observe: 'text',
    },
    {
      type: 'press_key',
      id: crypto.randomUUID(),
      browser: legacyBrowser,
      context: { thread: activeThread },
      view: viewId,
      x: 10,
      y: 20,
      key: 'Enter',
      observe: 'text',
    },
    {
      type: 'run_steps',
      id: crypto.randomUUID(),
      browser: legacyBrowser,
      context: { thread: activeThread },
      tab: 7,
      steps: [{ action: 'click', label: 'Go' }],
    },
    {
      type: 'run_steps',
      id: crypto.randomUUID(),
      browser: legacyBrowser,
      context: { thread: activeThread },
      view: viewId,
      steps: [{ action: 'click', label: 'Go' }],
    },
    {
      type: 'run_steps',
      id: crypto.randomUUID(),
      browser: legacyBrowser,
      context: { thread: activeThread },
      view: viewId,
      steps: [{ action: 'click', x: 10, y: 20 }],
      observe: 'text',
    },
    {
      type: 'run_steps',
      id: crypto.randomUUID(),
      browser: legacyBrowser,
      context: { thread: activeThread },
      view: viewId,
      steps: [{ action: 'click', x: 10, y: 20 }, { action: 'read_text' }],
    },
  ];

  for (const command of legacyRejectedCommands) {
    const response = await fx.sendCommand(command);
    assert.equal(response.status, 409);
    const body = z
      .strictObject({ error: z.string(), failure: browserFailureSchema })
      .parse(await response.json());
    assert.equal(body.failure.stage, 'dispatch');
    assert.equal(body.failure.code, 'unsupported-browser-capability');
    assert.equal(body.failure.action?.status, 'not-attempted');
  }
  assert.equal(legacy.socket.sent.length, 0);
  assert.equal(legacy.socket.readyState, WebSocket.OPEN);

  const legacyPage = {
    view: viewId,
    url: 'https://example.test/',
    title: 'Example',
    settling: 'settled' as const,
    png: 'iVBORw0KGgo=',
  };
  const legacyClickId = crypto.randomUUID();
  const legacyPending = fx.sendCommand({
    type: 'click',
    id: legacyClickId,
    browser: legacyBrowser,
    context: { thread: activeThread },
    view: viewId,
    x: 12,
    y: 24,
    observe: 'image',
  });
  await legacy.socket.waitForSent(1);
  const sentLegacy: unknown = JSON.parse(legacy.socket.sent[0] ?? '');
  assert.equal(
    typeof sentLegacy === 'object' &&
      sentLegacy !== null &&
      'observe' in sentLegacy,
    false,
  );
  fx.respondChunked(legacy.socket, {
    id: legacyClickId,
    ok: true,
    type: 'click',
    page: legacyPage,
  });
  const legacyOk = await legacyPending;
  assert.equal(legacyOk.status, 200);

  const legacySequenceId = crypto.randomUUID();
  const legacySequencePending = fx.sendCommand({
    type: 'click_sequence',
    id: legacySequenceId,
    browser: legacyBrowser,
    context: { thread: activeThread },
    view: viewId,
    targets: [{ x: 10, y: 20 }, { label: 'Confirm' }],
  });
  await legacy.socket.waitForSent(2);
  const sentSequence: unknown = JSON.parse(legacy.socket.sent[1] ?? '');
  assert.equal(
    typeof sentSequence === 'object' &&
      sentSequence !== null &&
      'observe' in sentSequence,
    false,
  );
  fx.respondChunked(legacy.socket, {
    id: legacySequenceId,
    ok: true,
    type: 'click_sequence',
    result: {
      state: 'complete',
      page: legacyPage,
      points: [
        { index: 0, input: 'sent' },
        { index: 1, input: 'sent' },
      ],
    },
  });
  const legacySequenceOk = await legacySequencePending;
  assert.equal(legacySequenceOk.status, 200);

  const capableWriteId = crypto.randomUUID();
  const capablePending = fx.sendCommand({
    type: 'write',
    id: capableWriteId,
    browser: capableBrowser,
    context: { thread: activeThread },
    tab: 7,
    label: 'Search',
    text: 'Tiger Nixon',
    observe: 'text',
  });
  await capable.socket.waitForSent(1);
  const sentCapable = z
    .strictObject({
      type: z.literal('write'),
      id: z.uuid(),
      browser: z.uuid(),
      tab: z.int(),
      label: z.literal('Search'),
      text: z.literal('Tiger Nixon'),
      observe: z.literal('text'),
      context: z.object({ thread: z.string(), checkpoint: z.int() }),
    })
    .parse(JSON.parse(capable.socket.sent[0] ?? ''));
  assert.equal(sentCapable.observe, 'text');
  fx.respondChunked(capable.socket, {
    id: capableWriteId,
    ok: true,
    type: 'write',
    page: {
      mode: 'text',
      url: 'https://example.test/',
      title: 'Example',
      text: 'Tiger Nixon row',
      scope: 'loaded_top_document',
      limited_by: 'none',
      omitted_subtrees: {
        hidden: 0,
        chrome: 0,
        embedded_documents: 0,
        graphics: 0,
      },
    },
  });
  const capableOk = await capablePending;
  assert.equal(capableOk.status, 200);

  // Stopped click_sequence in text mode may return an image observation with partial receipts.
  const stoppedSequenceId = crypto.randomUUID();
  const stoppedSequencePending = fx.sendCommand({
    type: 'click_sequence',
    id: stoppedSequenceId,
    browser: capableBrowser,
    context: { thread: activeThread },
    view: viewId,
    targets: [{ x: 10, y: 20 }, { label: 'Missing' }],
    observe: 'text',
  });
  await capable.socket.waitForSent(2);
  fx.respondChunked(capable.socket, {
    id: stoppedSequenceId,
    ok: true,
    type: 'click_sequence',
    result: {
      state: 'stopped',
      page: legacyPage,
      points: [
        { index: 0, input: 'sent' },
        { index: 1, input: 'not_sent' },
      ],
      point: 1,
      error: 'No control matched Missing.',
      failure: {
        stage: 'dispatch',
        code: 'click-sequence-stopped',
        action: { status: 'succeeded', result: null },
      },
    },
  });
  const stoppedSequenceRes = await stoppedSequencePending;
  assert.equal(stoppedSequenceRes.status, 200);
  const stoppedSequenceBody = z
    .object({ state: z.literal('stopped'), points: z.array(z.unknown()) })
    .parse(await stoppedSequenceRes.json());
  assert.equal(stoppedSequenceBody.points.length, 2);
  assert.equal(capable.socket.readyState, WebSocket.OPEN);

  // Without X-Ventrilo-Inline-Invitation: 1 (older Worker skew), /command leaves invitation unclaimed for /invitation.
  assert.equal(capableOk.headers.get('X-Ventrilo-Invitation-Offered'), null);
  assert.equal(
    stoppedSequenceRes.headers.get('X-Ventrilo-Invitation-Offered'),
    null,
  );
  const claimed = await claimMonitorInvitation(
    fx.namespace,
    account,
    activeThread,
  );
  assert.equal(claimed.offered, true);

  // An image-mode request (without observe) must reject a spurious text-mode action response.
  const badObserveCmdId = crypto.randomUUID();
  const badObservePending = fx.sendCommand({
    type: 'click',
    id: badObserveCmdId,
    browser: capableBrowser,
    context: { thread: activeThread },
    view: viewId,
    x: 10,
    y: 20,
  });
  await capable.socket.waitForSent(3);
  fx.respondChunked(capable.socket, {
    id: badObserveCmdId,
    ok: true,
    type: 'click',
    page: {
      mode: 'text',
      url: 'https://example.test/',
      title: 'Example',
      text: 'Unexpected text',
      scope: 'loaded_top_document',
      limited_by: 'none',
      omitted_subtrees: {
        hidden: 0,
        chrome: 0,
        embedded_documents: 0,
        graphics: 0,
      },
    },
  });
  const badObserveRes = await badObservePending;
  assert.equal(badObserveRes.status, 503);
});

void it('leaves monitor invitation unclaimed when a non-inline request expires via #expire', async (t) => {
  const fx = createFixture(t);
  await setupUsage(fx.namespace, account, false);

  const activeThread = await fx.startActivity();
  const browserId = '00000000-0000-4000-8000-000000000005';
  const connected = await fx.connectBrowser(
    browserId,
    openLinkWithoutTabCapability,
  );

  t.mock.timers.reset();
  t.mock.timers.enable({
    apis: ['setTimeout', 'Date'],
    now: 1_800_000_000_000,
  });
  const expiredPending = fx.sendCommand({
    type: 'open_link',
    id: crypto.randomUUID(),
    browser: browserId,
    context: { thread: activeThread },
    url: 'https://example.test/',
  });
  await connected.socket.waitForSent(1);
  t.mock.timers.tick(15_000);

  const expiredRes = await expiredPending;
  assert.equal(expiredRes.status, 504);
  assert.equal(expiredRes.headers.get('X-Ventrilo-Invitation-Offered'), null);
  const claimed = await claimMonitorInvitation(
    fx.namespace,
    account,
    activeThread,
  );
  assert.equal(claimed.offered, true);
});

void it('rejects all observeModeMismatch directions with 503 and closes the socket', async (t) => {
  const fx = createFixture(t);
  await setupUsage(fx.namespace, account, false);
  const activeThread = await fx.startActivity();
  const viewId = '11111111-1111-4111-8111-111111111111';
  const imagePage = {
    view: viewId,
    url: 'https://example.test/',
    title: 'Example',
    settling: 'settled' as const,
    png: 'iVBORw0KGgo=',
  };
  const textPage = {
    mode: 'text' as const,
    url: 'https://example.test/',
    title: 'Example',
    text: 'Unexpected text',
    scope: 'loaded_top_document' as const,
    limited_by: 'none' as const,
    omitted_subtrees: {
      hidden: 0,
      chrome: 0,
      embedded_documents: 0,
      graphics: 0,
    },
  };

  // 1. Single action requesting observe: 'text' receives image.
  const b1 = '00000000-0000-4000-8000-000000000011';
  const c1 = await fx.connectBrowser(b1, semanticActionsCapability);
  const id1 = crypto.randomUUID();
  const p1 = fx.sendCommand({
    type: 'write',
    id: id1,
    browser: b1,
    context: { thread: activeThread },
    tab: 7,
    label: 'Search',
    text: 'hi',
    observe: 'text',
  });
  await c1.socket.waitForSent(1);
  fx.respondChunked(c1.socket, {
    id: id1,
    ok: true,
    type: 'write',
    page: imagePage,
  });
  assert.equal((await p1).status, 503);
  assert.equal(c1.socket.readyState, WebSocket.CLOSED);

  // 2. Complete batch requesting observe: 'text' receives image.
  const b2 = '00000000-0000-4000-8000-000000000012';
  const c2 = await fx.connectBrowser(b2, semanticActionsCapability);
  const id2 = crypto.randomUUID();
  const p2 = fx.sendCommand({
    type: 'run_steps',
    id: id2,
    browser: b2,
    context: { thread: activeThread },
    tab: 7,
    steps: [{ action: 'click', label: 'Apply' }],
    observe: 'text',
  });
  await c2.socket.waitForSent(1);
  fx.respondChunked(c2.socket, {
    id: id2,
    ok: true,
    type: 'run_steps',
    result: {
      state: 'complete',
      steps: [{ index: 0, input: 'sent' }],
      page: imagePage,
    },
  });
  assert.equal((await p2).status, 503);
  assert.equal(c2.socket.readyState, WebSocket.CLOSED);

  // 3. Image-mode batch (without observe) receives text.
  const b3 = '00000000-0000-4000-8000-000000000013';
  const c3 = await fx.connectBrowser(b3, semanticActionsCapability);
  const id3 = crypto.randomUUID();
  const p3 = fx.sendCommand({
    type: 'click_sequence',
    id: id3,
    browser: b3,
    context: { thread: activeThread },
    view: viewId,
    targets: [{ x: 10, y: 20 }],
  });
  await c3.socket.waitForSent(1);
  fx.respondChunked(c3.socket, {
    id: id3,
    ok: true,
    type: 'click_sequence',
    result: {
      state: 'complete',
      points: [{ index: 0, input: 'sent' }],
      page: textPage,
    },
  });
  assert.equal((await p3).status, 503);
  assert.equal(c3.socket.readyState, WebSocket.CLOSED);
});

void it('claims inline monitor invitation once on completed and expired commands with X-Ventrilo-Inline-Invitation', async (t) => {
  const fx = createFixture(t);
  await setupUsage(fx.namespace, account, false);

  const threadA = await fx.startActivity();
  const browserId = '00000000-0000-4000-8000-000000000021';
  const conn = await fx.connectBrowser(browserId, openLinkWithoutTabCapability);
  const inlineHeaders = { 'X-Ventrilo-Inline-Invitation': '1' };

  const cmd1 = crypto.randomUUID();
  const res1Pending = fx.sendCommand(
    {
      type: 'open_link',
      id: cmd1,
      browser: browserId,
      context: { thread: threadA },
      url: 'https://example.test/',
    },
    inlineHeaders,
  );
  await conn.socket.waitForSent(1);
  fx.respondChunked(conn.socket, {
    id: cmd1,
    ok: true,
    type: 'open_link',
    tab: 9,
  });
  const res1 = await res1Pending;
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get('X-Ventrilo-Invitation-Offered'), '1');
  assert.ok(res1.headers.get('X-Ventrilo-Activity-Control') !== null);

  // Already claimed: subsequent inline command offers 0.
  const cmd2 = crypto.randomUUID();
  const res2Pending = fx.sendCommand(
    {
      type: 'open_link',
      id: cmd2,
      browser: browserId,
      context: { thread: threadA },
      url: 'https://example.test/next',
    },
    inlineHeaders,
  );
  await conn.socket.waitForSent(2);
  fx.respondChunked(conn.socket, {
    id: cmd2,
    ok: true,
    type: 'open_link',
    tab: 10,
  });
  const res2 = await res2Pending;
  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get('X-Ventrilo-Invitation-Offered'), '0');
  assert.equal(
    (await claimMonitorInvitation(fx.namespace, account, threadA)).offered,
    false,
  );

  // Fresh activity timeout (#expire) with X-Ventrilo-Inline-Invitation claims inline on 504.
  const threadB = 'abcdef1234567890abcdef1234567890';
  const startB = await fx.bridge.fetch(
    new Request('https://browser/tracking', {
      method: 'POST',
      headers: {
        ...sessionHeaders(fx.session),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'connect',
        activity: threadB,
        task: 'Verify inline expire',
        agent: 'Codex',
        chat_url: null,
        native: null,
      }),
    }),
  );
  assert.equal(startB.status, 200);
  const trackedB = trackingResultSchema.parse(await startB.json());
  assert.equal(trackedB.state, 'linked');
  t.mock.timers.reset();
  t.mock.timers.enable({
    apis: ['setTimeout', 'Date'],
    now: 1_800_000_000_000,
  });
  const expiredPending = fx.sendCommand(
    {
      type: 'open_link',
      id: crypto.randomUUID(),
      browser: browserId,
      context: { thread: trackedB.thread },
      url: 'https://example.test/timeout',
    },
    inlineHeaders,
  );
  await conn.socket.waitForSent(3);
  t.mock.timers.tick(15_000);
  const expiredRes = await expiredPending;
  assert.equal(expiredRes.status, 504);
  assert.equal(expiredRes.headers.get('X-Ventrilo-Invitation-Offered'), '1');
  assert.equal(
    (await claimMonitorInvitation(fx.namespace, account, trackedB.thread))
      .offered,
    false,
  );
});

void it('POST /usage preserves recognized events in mixed batches and ignores unknown-only batches', async (t) => {
  const capturedBatches: unknown[][] = [];
  t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => {
    const body = z.string().parse(init.body);
    const { batch } = z
      .object({ batch: z.array(z.unknown()) })
      .parse(JSON.parse(body));
    capturedBatches.push(batch);
    return Promise.resolve(new Response(null, { status: 200 }));
  });
  const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnings.push(args);
  });
  const fx = createFixture(t, { POSTHOG_PROJECT_TOKEN: 'phc_test_token' });
  // Enable analytics for the account
  const setupRes = await fx.bridge.fetch(
    new Request('https://browser/usage-setup', {
      method: 'POST',
      headers: { 'X-Ventrilo-Owner': account },
    }),
  );
  assert.equal(setupRes.status, 204);

  const appHeader = encodeURIComponent(
    JSON.stringify({
      app_name: 'Claude',
      app_domain: 'claude.ai',
      app_connection_key: 'b'.repeat(64),
    }),
  );
  const mixedRes = await fx.bridge.fetch(
    new Request('https://browser/usage', {
      method: 'POST',
      headers: {
        'X-Ventrilo-Owner': account,
        'Content-Type': 'application/json',
        'X-Ventrilo-Usage-App': appHeader,
      },
      body: JSON.stringify([
        {
          event: 'mcp_client_connected',
          client: 'Claude',
          client_version: '1.0',
        },
        {
          event: 'mcp_tool_called',
          tool: 'future_unreleased_tool',
          client: 'Claude',
          outcome: 'ok',
          duration_ms: 15,
          activity_key: null,
        },
      ]),
    }),
  );
  assert.equal(mixedRes.status, 204);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(capturedBatches.length, 1);
  const firstBatch = capturedBatches[0];
  assert.ok(firstBatch !== undefined);
  assert.equal(firstBatch.length, 1);
  const delivered = z
    .object({
      event: z.literal('mcp_client_connected'),
      properties: z.object({
        app_name: z.literal('Claude'),
        app_domain: z.literal('claude.ai'),
        app_connection_key: z.literal('b'.repeat(64)),
      }),
    })
    .parse(firstBatch[0]);
  assert.equal(delivered.properties.app_name, 'Claude');

  const unknownOnlyRes = await fx.bridge.fetch(
    new Request('https://browser/usage', {
      method: 'POST',
      headers: {
        'X-Ventrilo-Owner': account,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        {
          event: 'mcp_tool_called',
          tool: 'another_future_tool',
          client: 'Claude',
          outcome: 'ok',
          duration_ms: 5,
          activity_key: null,
        },
      ]),
    }),
  );
  assert.equal(unknownOnlyRes.status, 204);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(capturedBatches.length, 1);
  assert.equal(warnings.length, 2);
});

void it('gates seek_video, inspect_video, and sample_video behind video-tools so extensions without them never disconnect', async (t) => {
  const fx = createFixture(t);
  const activeThread = await fx.startActivity();
  const legacyBrowser = '00000000-0000-4000-8000-000000000099';
  // Even an extension advertising semantic-actions (e.g. v1.0.5) lacks video-tools.
  const legacy = await fx.connectBrowser(
    legacyBrowser,
    semanticActionsCapability,
  );
  const view = crypto.randomUUID();

  for (const request of [
    {
      type: 'seek_video' as const,
      id: crypto.randomUUID(),
      browser: legacyBrowser,
      context: { thread: activeThread },
      view,
      x: 50,
      y: 50,
      seconds: 10,
    },
    {
      type: 'inspect_video' as const,
      id: crypto.randomUUID(),
      browser: legacyBrowser,
      context: { thread: activeThread },
      view,
      x: 50,
      y: 50,
    },
    {
      type: 'sample_video' as const,
      id: crypto.randomUUID(),
      browser: legacyBrowser,
      context: { thread: activeThread },
      view,
      x: 50,
      y: 50,
      count: 2,
    },
  ]) {
    const response = await fx.sendCommand(request);
    assert.equal(response.status, 409);
    const body = z
      .strictObject({ error: z.string(), failure: browserFailureSchema })
      .parse(await response.json());
    assert.equal(body.failure.stage, 'dispatch');
    assert.equal(body.failure.code, 'unsupported-browser-capability');
    assert.equal(body.failure.action?.status, 'not-attempted');
  }
  assert.equal(legacy.socket.sent.length, 0);
  assert.equal(legacy.socket.readyState, WebSocket.OPEN);
  assert.equal(legacy.socket.closed.length, 0);

  // An extension advertising video-tools receives the dispatched command.
  const videoBrowser = '00000000-0000-4000-8000-00000000009a';
  const capable = await fx.connectBrowser(videoBrowser, videoToolsCapability);
  const id = crypto.randomUUID();
  const dispatched = fx.sendCommand({
    type: 'inspect_video',
    id,
    browser: videoBrowser,
    context: { thread: activeThread },
    view,
    x: 50,
    y: 50,
  });
  await capable.socket.waitForSent(1);
  assert.equal(capable.socket.sent.length, 1);
  fx.respondChunked(capable.socket, {
    id,
    ok: false,
    error: 'The pictured point is not on a video.',
    failure: {
      stage: 'dispatch',
      code: 'target-invalid',
      action: { status: 'not-attempted', result: null },
    },
  });
  const reply = await dispatched;
  assert.equal(reply.status, 502);
});

function sendResponseChunks(
  bridge: AccountBridge,
  socket: FakeWorkersWebSocket,
  id: string,
  sentCount: number,
  totalCount: number,
  data: string,
): void {
  for (let i = 0; i < sentCount; i += 1) {
    bridge.webSocketMessage(
      socket,
      JSON.stringify({
        type: 'response_chunk',
        id,
        index: i,
        count: totalCount,
        data,
      }),
    );
  }
}

void it('enforces a shared 64 MiB in-flight memory budget across concurrent WS response chunks without closing the socket', async (t) => {
  const fx = createFixture(t);
  const activeThread = await fx.startActivity();
  const browserA = '00000000-0000-4000-8000-0000000000b1';
  const browserB = '00000000-0000-4000-8000-0000000000b2';
  const connA = await fx.connectBrowser(browserA);
  const connB = await fx.connectBrowser(browserB);

  // Reserve 20 MiB via two 10 MiB prepared file uploads.
  const tenMiBFile = {
    file_name: 'big.bin',
    mime_type: 'application/octet-stream',
    size_bytes: 10 * 1024 * 1024,
    sha256: 'a'.repeat(64),
  };
  const preparedRefs: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    const prep = await fx.bridge.fetch(
      new Request('https://browser/file-uploads', {
        method: 'POST',
        headers: {
          'X-Ventrilo-Owner': account,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          kind: 'prepare',
          thread: activeThread,
          file: tenMiBFile,
        }),
      }),
    );
    assert.equal(prep.status, 200);
    preparedRefs.push(
      z.object({ file_ref: z.uuid() }).parse(await prep.json()).file_ref,
    );
  }

  // Remaining shared budget is 46,137,344 bytes (64 MiB - 20 MiB).
  // Feed valid 24,000-char chunks: cmdA buffers 30,000,000 bytes (1,250 chunks),
  // leaving 16,137,344 bytes. cmdB buffers 672 * 24,000 = 16,128,000 bytes, and
  // its 673rd chunk overflows 64 MiB cleanly with 503 memory-budget-exhausted!
  const idA = crypto.randomUUID();
  const idB = crypto.randomUUID();
  const pendingA = fx.sendCommand({
    type: 'tabs',
    id: idA,
    browser: browserA,
    context: { thread: activeThread },
  });
  const pendingB = fx.sendCommand({
    type: 'tabs',
    id: idB,
    browser: browserB,
    context: { thread: activeThread },
  });
  await connA.socket.waitForSent(1);
  await connB.socket.waitForSent(1);

  const chunkText = 'x'.repeat(24_000);
  sendResponseChunks(fx.bridge, connA.socket, idA, 1_250, 1_251, chunkText);
  sendResponseChunks(fx.bridge, connB.socket, idB, 673, 674, chunkText);
  const replyB = await pendingB;
  assert.equal(replyB.status, 503);
  const bodyB = z
    .strictObject({ error: z.string(), failure: browserFailureSchema })
    .parse(await replyB.json());
  assert.equal(bodyB.failure.code, 'memory-budget-exhausted');
  // Socket B stays open and drains its final chunk cleanly without crashing.
  assert.equal(connB.socket.readyState, WebSocket.OPEN);
  assert.equal(connB.socket.closed.length, 0);
  fx.bridge.webSocketMessage(
    connB.socket,
    JSON.stringify({
      type: 'response_chunk',
      id: idB,
      index: 673,
      count: 674,
      data: 'tail',
    }),
  );

  // Disconnecting connA releases cmdA's 30 MB cleanly.
  fx.bridge.webSocketClose(connA.socket, 1001, 'done', true);
  const replyA = await pendingA;
  assert.equal(replyA.status, 503);

  // After cmdA and cmdB both released their chunk memory, a fresh command on connB succeeds!
  const idC = crypto.randomUUID();
  const pendingC = fx.sendCommand({
    type: 'tabs',
    id: idC,
    browser: browserB,
    context: { thread: activeThread },
  });
  await connB.socket.waitForSent(2);
  fx.respondChunked(connB.socket, {
    id: idC,
    ok: true,
    type: 'tabs',
    tabs: [],
  });
  const replyC = await pendingC;
  assert.equal(replyC.status, 200);

  // Clean up both prepared upload reservations so their expiry timers do not outlive the test.
  for (const file_ref of preparedRefs) {
    const settled = await fx.bridge.fetch(
      new Request('https://browser/file-uploads', {
        method: 'POST',
        headers: {
          'X-Ventrilo-Owner': account,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          kind: 'settle',
          thread: activeThread,
          file_ref,
          sent: true,
        }),
      }),
    );
    assert.equal(settled.status, 200);
  }
});

void it('cleans up final-chunk memory-budget overflow, maps /file-uploads prepare exhaustion to 503, and translates read_file exhaustion to 503 + Retry-After', async (t) => {
  const fx = createFixture(t);
  const activeThread = await fx.startActivity();
  const browserA = '00000000-0000-4000-8000-0000000000b3';
  const browserB = '00000000-0000-4000-8000-0000000000b4';
  const browserC = '00000000-0000-4000-8000-0000000000b5';
  const connA = await fx.connectBrowser(browserA);
  const connB = await fx.connectBrowser(browserB);
  const connC = await fx.connectBrowser(browserC);

  // Record a small monitor image receipt owned by browserB so FileRelay can reserve its 1,000-byte lease before read_file overflows.
  const seeId = crypto.randomUUID();
  const imageId = crypto.randomUUID();
  const pendingSee = fx.sendCommand({
    type: 'see_page',
    id: seeId,
    browser: browserB,
    context: { thread: activeThread },
    tab: 1,
  });
  await connB.socket.waitForSent(1);
  const uploadedCapture = await fx.bridge.fetch(
    new Request('https://browser/monitor/capture', {
      method: 'POST',
      headers: {
        'X-Ventrilo-Owner': account,
        'X-Ventrilo-Producer': 'browser',
        'X-Ventrilo-Connection': connB.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        request: seeId,
        policy_revision: 0,
        observation: {
          state: 'image',
          title: 'Budget test',
          url: 'https://example.com/page',
          file: {
            file_id: imageId,
            browser: browserB,
            file_name: 'shot.png',
            mime_type: 'image/png',
            size_bytes: 1_000,
            sha256: 'b'.repeat(64),
          },
        },
      }),
    }),
  );
  assert.equal(uploadedCapture.status, 200);
  fx.respondChunked(connB.socket, {
    id: seeId,
    ok: false,
    error: 'Settled after recording image receipt.',
    failure: {
      stage: 'dispatch',
      code: 'target-invalid',
      action: { status: 'not-attempted', result: null },
    },
  });
  assert.equal((await pendingSee).status, 502);
  connB.socket.sent.length = 0;

  // Buffer 60,000,000 bytes across cmdA and cmdC (leaving 7,108,864 bytes of the 64 MiB DO budget).
  const idA = crypto.randomUUID();
  const idC = crypto.randomUUID();
  const pendingA = fx.sendCommand({
    type: 'tabs',
    id: idA,
    browser: browserA,
    context: { thread: activeThread },
  });
  const pendingC = fx.sendCommand({
    type: 'tabs',
    id: idC,
    browser: browserC,
    context: { thread: activeThread },
  });
  await connA.socket.waitForSent(1);
  await connC.socket.waitForSent(1);
  const chunkText = 'x'.repeat(24_000);
  sendResponseChunks(fx.bridge, connA.socket, idA, 1_250, 1_251, chunkText);
  sendResponseChunks(fx.bridge, connC.socket, idC, 1_250, 1_251, chunkText);

  // /file-uploads prepare passes its 20 MiB per-upload cap (0 pending) but overflows the 64 MiB DO budget -> HTTP 503.
  const uploadExhausted = await fx.bridge.fetch(
    new Request('https://browser/file-uploads', {
      method: 'POST',
      headers: {
        'X-Ventrilo-Owner': account,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'prepare',
        thread: activeThread,
        file: {
          file_name: 'ten-mib.bin',
          mime_type: 'application/octet-stream',
          size_bytes: 10 * 1024 * 1024,
          sha256: 'a'.repeat(64),
        },
      }),
    }),
  );
  assert.equal(uploadExhausted.status, 503);
  const uploadBody = z
    .strictObject({ error: z.string(), failure: browserFailureSchema })
    .parse(await uploadExhausted.json());
  assert.equal(uploadBody.failure.stage, 'transport');
  assert.equal(uploadBody.failure.code, 'memory-budget-exhausted');
  assert.equal(uploadBody.failure.action?.status, 'not-attempted');

  // Final-chunk overflow (nextChunkIndex === chunkCount) runs #finish and removes the command from #pending immediately.
  const idFinal = crypto.randomUUID();
  const pendingFinal = fx.sendCommand({
    type: 'tabs',
    id: idFinal,
    browser: browserB,
    context: { thread: activeThread },
  });
  await connB.socket.waitForSent(1);
  // 296 * 24,000 = 7,104,000 <= 7,108,864; the 297th (final) chunk overflows and must delete idFinal from #pending.
  sendResponseChunks(fx.bridge, connB.socket, idFinal, 297, 297, chunkText);
  const replyFinal = await pendingFinal;
  assert.equal(replyFinal.status, 503);
  const finalBody = z
    .strictObject({ error: z.string(), failure: browserFailureSchema })
    .parse(await replyFinal.json());
  assert.equal(finalBody.failure.code, 'memory-budget-exhausted');
  assert.equal(connB.socket.readyState, WebSocket.OPEN);
  assert.equal(connB.socket.closed.length, 0);

  // Reusing the exact same command ID succeeds (would return 409 duplicate-command if #pending leaked).
  const reused = fx.sendCommand({
    type: 'tabs',
    id: idFinal,
    browser: browserB,
    context: { thread: activeThread },
  });
  await connB.socket.waitForSent(2);
  fx.respondChunked(connB.socket, {
    id: idFinal,
    ok: true,
    type: 'tabs',
    tabs: [],
  });
  assert.equal((await reused).status, 200);

  // Fill 7,104,000 more bytes on cmdC2 (leaving 4,864 bytes) so FileRelay reserves 1,000 bytes, dispatches read_file,
  // and its 24,000-byte response chunk hits memory-budget-exhausted -> AccountBridge.#fileRelay -> HTTP 503 + Retry-After: 5.
  const idC2 = crypto.randomUUID();
  const pendingC2 = fx.sendCommand({
    type: 'tabs',
    id: idC2,
    browser: browserC,
    context: { thread: activeThread },
  });
  await connC.socket.waitForSent(2);
  sendResponseChunks(fx.bridge, connC.socket, idC2, 296, 297, chunkText);

  const imageFetch = fx.bridge.fetch(
    new Request(`https://browser/monitor/images/${imageId}`, {
      headers: sessionHeaders(fx.session),
    }),
  );
  await connB.socket.waitForSent(3);
  const readFileCommand = z
    .object({
      type: z.literal('read_file'),
      id: z.uuid(),
      browser: z.literal(browserB),
      file_id: z.literal(imageId),
    })
    .parse(JSON.parse(connB.socket.sent[2] ?? '{}'));
  fx.bridge.webSocketMessage(
    connB.socket,
    JSON.stringify({
      type: 'response_chunk',
      id: readFileCommand.id,
      index: 0,
      count: 1,
      data: chunkText,
    }),
  );
  const imageResponse = await imageFetch;
  assert.equal(imageResponse.status, 503);
  assert.equal(imageResponse.headers.get('Retry-After'), '5');
  assert.equal(connB.socket.readyState, WebSocket.OPEN);

  // Close holding sockets so no pending command timers outlive the test.
  fx.bridge.webSocketClose(connA.socket, 1001, 'done', true);
  fx.bridge.webSocketClose(connC.socket, 1001, 'done', true);
  assert.equal((await pendingA).status, 503);
  assert.equal((await pendingC).status, 503);
  assert.equal((await pendingC2).status, 503);
});

void it('keeps extensions through 1.0.4 connected by sending routing tokens only to 1.0.5 and later', async (t) => {
  const fx = createFixture(t);
  const [olderReady, olderConfirmed] = (
    await fx.connectBrowser(
      '00000000-0000-4000-8000-0000000000d1',
      undefined,
      undefined,
      true,
    )
  ).handshake;
  shippedReadySchema.parse(olderReady);
  shippedConfirmedSchema.parse(olderConfirmed);

  const [currentReady] = (
    await fx.connectBrowser(
      '00000000-0000-4000-8000-0000000000d2',
      videoToolsCapability,
      undefined,
      true,
    )
  ).handshake;
  const { routingToken, uninstallRoutingToken } =
    connectorReadySchema.parse(currentReady);
  assert.ok(routingToken !== undefined);
  assert.ok(uninstallRoutingToken !== undefined);
  // The shipped reader must still reject the current frame, or this test no
  // longer covers the disconnect it guards against.
  assert.equal(shippedReadySchema.safeParse(currentReady).success, false);
});

void it('issues purpose-separated uninstallRoutingToken, tolerates additive handshake fields, and logs routing-secret-missing on 503', async (t) => {
  const fx = createFixture(t);
  const browserId = '00000000-0000-4000-8000-0000000000c1';
  await enrollBrowser(
    fx.namespace,
    fx.session,
    browserId,
    Math.floor(Date.now() / 1000),
    true,
  );
  const params = new URLSearchParams({
    browser: browserId,
    extension_version: '1.0.0',
    protocol: browserProtocol,
    [browserUninstallQuery]: '1',
    [browserCapabilitiesQuery]: videoToolsCapability,
  });
  const upgrade = await routeBrowserConnection(
    new Request(
      `https://mcp.example.test${browserSocketPath}?${params.toString()}`,
      { headers: { Origin: extensionOrigin, Upgrade: 'websocket' } },
    ),
    fx.session,
    fx.namespace,
    extensionOrigin,
  );
  assert.equal(upgrade.status, 101);
  const socket = [...fx.sockets.keys()][0];
  assert.ok(socket !== undefined);
  const readyPayload = z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(socket.sent.at(0) ?? '{}'));
  const ready = connectorReadySchema.parse({
    ...readyPayload,
    futureReadyField: 'ignored',
  });
  assert.equal(ready.account, bridgeDoId);
  assert.ok(ready.routingToken !== undefined);
  assert.ok(ready.uninstallRoutingToken !== undefined);
  assert.notEqual(ready.routingToken, ready.uninstallRoutingToken);
  assert.equal(
    await verifyBridgeRoutingToken(
      ready.routingToken,
      testRoutingKeys,
      'deleted-accounts',
    ),
    bridgeDoId,
  );
  assert.equal(
    await verifyBridgeRoutingToken(
      ready.uninstallRoutingToken,
      testRoutingKeys,
      'browser-uninstall',
    ),
    bridgeDoId,
  );
  assert.equal(
    await verifyBridgeRoutingToken(
      ready.uninstallRoutingToken,
      testRoutingKeys,
      'deleted-accounts',
    ),
    null,
  );
  assert.equal(
    connectorConfirmedSchema.safeParse({
      type: 'connector_accepted',
      token: ready.token,
      generation: ready.generation,
      policy: { revision: 0, exclusions: { domains: [], pages: [] } },
      futureField: 123,
    }).success,
    true,
  );
  assert.equal(
    connectorExclusionsSchema.safeParse({
      type: 'page_exclusions',
      policy: { revision: 0, exclusions: { domains: [], pages: [] } },
      futureField: 123,
    }).success,
    true,
  );
});

void it('returns 503 with routing-secret-missing log outcome when bridge routing secret is absent', async (t) => {
  const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnings.push(args);
  });
  const browserId = '00000000-0000-4000-8000-0000000000c2';
  const missingSecretFx = createFixture(t, { BRIDGE_ROUTING_SECRET: '' });
  await enrollBrowser(
    missingSecretFx.namespace,
    missingSecretFx.session,
    browserId,
    Math.floor(Date.now() / 1000),
    true,
  );
  const params = new URLSearchParams({
    browser: browserId,
    extension_version: '1.0.0',
    protocol: browserProtocol,
    [browserUninstallQuery]: '1',
  });
  const failedUpgrade = await routeBrowserConnection(
    new Request(
      `https://mcp.example.test${browserSocketPath}?${params.toString()}`,
      { headers: { Origin: extensionOrigin, Upgrade: 'websocket' } },
    ),
    missingSecretFx.session,
    missingSecretFx.namespace,
    extensionOrigin,
  );
  assert.equal(failedUpgrade.status, 503);
  assert.ok(
    warnings.some(
      ([, details]) =>
        z
          .object({ outcome: z.literal('routing-secret-missing') })
          .safeParse(details).success,
    ),
  );
});

void it('gates drag before dispatch and keeps legacy connections usable', async (t) => {
  const fx = createFixture(t);
  const thread = await fx.startActivity();
  const legacyBrowser = crypto.randomUUID();
  const legacy = await fx.connectBrowser(legacyBrowser, videoToolsCapability);
  const input = {
    type: 'drag' as const,
    context: { thread },
    view: crypto.randomUUID(),
    x: 4,
    y: 8,
    to_x: 60,
    to_y: 24,
  };
  const denied = await fx.sendCommand({
    ...input,
    id: crypto.randomUUID(),
    browser: legacyBrowser,
  });
  assert.equal(denied.status, 409);
  const { failure } = z
    .object({ failure: browserFailureSchema })
    .parse(await denied.json());
  assert.equal(failure.code, 'unsupported-browser-capability');
  assert.equal(failure.action?.status, 'not-attempted');
  assert.equal(legacy.socket.sent.length, 0);
  assert.equal(legacy.socket.readyState, WebSocket.OPEN);
  const tabsId = crypto.randomUUID();
  const tabs = fx.sendCommand({
    id: tabsId,
    type: 'tabs',
    browser: legacyBrowser,
    context: { thread },
  });
  await legacy.socket.waitForSent(1);
  fx.respondChunked(legacy.socket, {
    id: tabsId,
    ok: true,
    type: 'tabs',
    tabs: [],
  });
  assert.equal((await tabs).status, 200);
  const browser = crypto.randomUUID();
  const modern = await fx.connectBrowser(browser, pointerDragCapability);
  const id = crypto.randomUUID();
  const response = fx.sendCommand({ ...input, id, browser });
  await modern.socket.waitForSent(1);
  fx.respondChunked(modern.socket, {
    id,
    ok: true,
    type: 'drag',
    page: {
      view: crypto.randomUUID(),
      url: 'https://example.test/',
      title: 'Example',
      settling: 'settled',
      png: 'iVBORw0KGgo=',
    },
  });
  assert.equal((await response).status, 200);
  assert.equal(modern.socket.sent.length, 1);
});
