import assert from 'node:assert/strict';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { it, type TestContext } from 'node:test';
import type {
  DurableObjectNamespace,
  DurableObjectState,
} from '@cloudflare/workers-types/index.ts';
import { z } from 'zod';
import {
  AccountBridge,
  allowAppGrant,
  authorizeBrowserSession,
  requestMonitorApp,
  retireBrowserSession,
  routeMonitorRequest,
  setupUsage,
} from '../../src/browser-bridge/server.ts';
import { hostedMonitorPrefix } from '../../src/browser-bridge/monitor.ts';
import { sessionHeaders } from '../../src/browser-bridge/session.ts';
import {
  pageExclusionSettingsSchema,
  pageExclusionsPath,
  monitorActivityInteractionPath,
  usageAnalyticsSettingsSchema,
} from '../../src/monitor/index.ts';

const origin = 'https://monitor.example';
const extensionOrigin = `chrome-extension://${'a'.repeat(32)}`;
const account = 'account-a';

function unavailable(): never {
  return assert.fail('Unexpected Durable Object operation.');
}

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const database = new DatabaseSync(':memory:');
  const values = new Map<string, unknown>();
  const background: Promise<unknown>[] = [];
  let alarm: number | null = null;
  if (!Object.hasOwn(globalThis, 'WebSocketRequestResponsePair')) {
    Object.defineProperty(globalThis, 'WebSocketRequestResponsePair', {
      configurable: true,
      value: class {
        readonly request = '';
        readonly response = '';
      },
    });
    t.after(() => {
      Reflect.deleteProperty(globalThis, 'WebSocketRequestResponsePair');
    });
  }
  t.after(async () => {
    await Promise.all(background);
    database.close();
  });
  const sqlQueries: string[] = [];
  const kvWrites: string[] = [];
  let alarmReads = 0;
  let alarmSets = 0;
  const id = { toString: () => account, equals: () => true };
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
          kvWrites.push(key);
          values.set(key, value);
        },
        delete: (key) => values.delete(key),
      },
      getAlarm: () => {
        alarmReads += 1;
        return Promise.resolve(alarm);
      },
      setAlarm: (at) => {
        alarmSets += 1;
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
    acceptWebSocket: unavailable,
    getWebSockets: () => [],
    setWebSocketAutoResponse: () => undefined,
    getWebSocketAutoResponse: unavailable,
    getWebSocketAutoResponseTimestamp: unavailable,
    setHibernatableWebSocketEventTimeout: unavailable,
    getHibernatableWebSocketEventTimeout: unavailable,
    getTags: unavailable,
    abort: unavailable,
  };
  t.mock.method(state.storage.kv, 'get', (key: string) => values.get(key));
  t.mock.method(
    state.storage.kv,
    'list',
    (options?: { readonly prefix?: string }) => {
      const prefix = options?.prefix ?? '';
      return [...values.entries()].filter(([key]) => key.startsWith(prefix));
    },
  );
  t.mock.method(
    state.storage.sql,
    'exec',
    (query: string, ...args: SQLInputValue[]) => {
      sqlQueries.push(query);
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
  const bridge = new AccountBridge(state);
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
  return {
    bridge,
    namespace,
    database,
    state,
    sqlQueries,
    kvWrites,
    alarmReads: () => alarmReads,
    alarmSets: () => alarmSets,
  };
}

void it('enforces retirement on hosted history, image and policy requests while keeping other credentials usable', async (t) => {
  const { namespace } = fixture(t);
  await setupUsage(namespace, account, false);
  const expiresAt = Date.now() + 60_000;
  const signingOut = { account, id: 'a'.repeat(64), expiresAt };
  const current = { account, id: 'b'.repeat(64), expiresAt };
  const hosted = (path: string, session = signingOut, init?: RequestInit) =>
    routeMonitorRequest(
      new Request(origin + path, init),
      session,
      namespace,
      extensionOrigin,
      origin,
    );

  const baseline = await hosted(pageExclusionsPath);
  assert.equal(baseline.status, 200);
  const { generation, policy } = pageExclusionSettingsSchema.parse(
    await baseline.json(),
  );
  assert.equal(await authorizeBrowserSession(namespace, signingOut), true);
  await retireBrowserSession(namespace, signingOut);
  assert.equal(
    await authorizeBrowserSession(namespace, signingOut, true),
    false,
  );
  const analytics = async () =>
    usageAnalyticsSettingsSchema.parse(
      await requestMonitorApp(namespace, account, {
        read: { kind: 'usage-analytics' },
      }),
    ).enabled;
  assert.equal(await analytics(), true);
  assert.equal(await authorizeBrowserSession(namespace, current, true), true);
  assert.equal(await analytics(), false);
  assert.equal(await authorizeBrowserSession(namespace, signingOut), false);
  assert.equal(
    await allowAppGrant(namespace, account, 'grant-before-sign-out', false),
    true,
  );
  const updated = usageAnalyticsSettingsSchema.parse(
    await requestMonitorApp(namespace, account, {
      update: {
        kind: 'usage-analytics',
        viewer_generation: generation,
        enabled: true,
      },
    }),
  );
  assert.equal(updated.enabled, true);
  const history = '/monitor/history?chat=' + 'f'.repeat(32);
  const image = '/monitor/images/' + crypto.randomUUID();
  for (const path of [history, image, pageExclusionsPath])
    assert.equal((await hosted(path)).status, 401, path);
  assert.equal((await hosted(history, current)).status, 200);

  const path = pageExclusionsPath + '?viewer_generation=' + generation;
  const edit = {
    revision: policy.revision,
    exclusions: { domains: ['example.test'], pages: [] },
  };
  const save: RequestInit = {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(edit),
  };
  assert.equal((await hosted(path, signingOut, save)).status, 401);
  const unchanged = pageExclusionSettingsSchema.parse(
    await (await hosted(pageExclusionsPath, current)).json(),
  );
  assert.deepEqual(unchanged.policy, policy);
  assert.equal((await hosted(path, current, save)).status, 200);
  const updatedExclusions = pageExclusionSettingsSchema.parse(
    await (await hosted(pageExclusionsPath, current)).json(),
  );
  assert.deepEqual(updatedExclusions.policy.exclusions, edit.exclusions);
});

void it('rechecks the hosted session after the bridge receives an in-flight policy write', async (t) => {
  const { bridge, namespace } = fixture(t);
  const session = {
    account,
    id: 'a'.repeat(64),
    expiresAt: Date.now() + 60_000,
  };
  const current = {
    account,
    id: 'b'.repeat(64),
    expiresAt: Date.now() + 60_000,
  };
  const url = origin + hostedMonitorPrefix + pageExclusionsPath;
  const headers = sessionHeaders(session);
  const prior = await bridge.fetch(new Request(url, { headers }));
  const { generation, policy } = pageExclusionSettingsSchema.parse(
    await prior.json(),
  );
  function begin(path: string) {
    const body = new TransformStream<Uint8Array>();
    const writer = body.writable.getWriter();
    const pending = bridge.fetch(
      new Request(path + '?viewer_generation=' + generation, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        ...{ duplex: 'half' },
        body: body.readable,
      }),
    );
    return async (input: unknown): Promise<Response> => {
      await writer.write(new TextEncoder().encode(JSON.stringify(input)));
      await writer.close();
      return pending;
    };
  }
  const completePolicyWrite = begin(url);
  const completeInteraction = begin(
    origin + hostedMonitorPrefix + monitorActivityInteractionPath,
  );
  await retireBrowserSession(namespace, session);
  const edited = {
    revision: policy.revision,
    exclusions: { domains: ['example.test'], pages: [] },
  };
  assert.equal((await completePolicyWrite(edited)).status, 401);
  assert.equal((await completeInteraction({ action: 'viewed' })).status, 401);
  const retained = pageExclusionSettingsSchema.parse(
    await (
      await bridge.fetch(new Request(url, { headers: sessionHeaders(current) }))
    ).json(),
  );
  assert.deepEqual(retained.policy, policy);
});

void it('enforces browser-session-only hosted Monitor for security-boundary routes and viewer_generation for all Monitor mutations at the DO boundary', async (t) => {
  const { bridge } = fixture(t);
  const ownerHeaders = {
    'X-Ventrilo-Owner': account,
    'Content-Type': 'application/json',
  };
  const stateResponse = await bridge.fetch(
    new Request('https://browser/monitor/state?activity_control=10', {
      headers: ownerHeaders,
    }),
  );
  assert.equal(stateResponse.status, 200);
  const { generation } = z
    .object({ generation: z.uuid() })
    .parse(await stateResponse.json());
  const staleGeneration = crypto.randomUUID();

  // Un-hosted (embedded/MCP) requests to security-boundary or unknown /monitor/* routes fail closed with 403.
  for (const [method, path, body] of [
    ['GET', '/monitor/page-exclusions', undefined],
    [
      'GET',
      `/monitor/browser-enrollment?browser=${crypto.randomUUID()}`,
      undefined,
    ],
    [
      'POST',
      `/monitor/page-exclusions?viewer_generation=${generation}`,
      JSON.stringify({ revision: 0, exclusions: { domains: [], pages: [] } }),
    ],
    [
      'POST',
      `/monitor/delete-data?viewer_generation=${generation}`,
      JSON.stringify({}),
    ],
    [
      'POST',
      `/monitor/browser-remove?viewer_generation=${generation}`,
      JSON.stringify({
        browser: crypto.randomUUID(),
        revision: crypto.randomUUID(),
      }),
    ],
    ['GET', '/monitor/future-security-setting', undefined],
    [
      'POST',
      `/monitor/future-security-setting?viewer_generation=${generation}`,
      JSON.stringify({}),
    ],
  ] as const) {
    const denied = await bridge.fetch(
      new Request(`https://browser${path}`, {
        method,
        headers: ownerHeaders,
        ...(body === undefined ? {} : { body }),
      }),
    );
    assert.equal(denied.status, 403, `${method} ${path}`);
  }

  // DO-direct hosted security-boundary POST routes require viewer_generation (400),
  // and unsupported methods on page-exclusions return 405.
  const hostedHeaders = {
    ...sessionHeaders({
      account,
      id: 'a'.repeat(64),
      expiresAt: Date.now() + 60_000,
    }),
    'Content-Type': 'application/json',
  };
  for (const [path, body] of [
    ['/monitor/delete-data', {}],
    [
      '/monitor/browser-remove',
      { browser: crypto.randomUUID(), revision: crypto.randomUUID() },
    ],
    [
      '/monitor/page-exclusions',
      { revision: 0, exclusions: { domains: [], pages: [] } },
    ],
  ] as const) {
    const missingHostedGen = await bridge.fetch(
      new Request(`https://browser${hostedMonitorPrefix}${path}`, {
        method: 'POST',
        headers: hostedHeaders,
        body: JSON.stringify(body),
      }),
    );
    assert.equal(
      missingHostedGen.status,
      400,
      `hosted missing generation on ${path}`,
    );
  }
  const deleteExclusions = await bridge.fetch(
    new Request(
      `https://browser${hostedMonitorPrefix}${pageExclusionsPath}?viewer_generation=${generation}`,
      { method: 'DELETE', headers: hostedHeaders },
    ),
  );
  assert.equal(deleteExclusions.status, 405);

  // Everyday Monitor POST mutations require viewer_generation and fence stale views.
  for (const [path, body] of [
    ['/monitor/pin', { chat: 'a'.repeat(32), pinned: true }],
    ['/monitor/visibility', { chat: 'a'.repeat(32), hidden: true }],
    ['/monitor/chat-link', { chat: 'a'.repeat(32), chat_url: null }],
    ['/monitor/chat-link-interaction', { action: 'open_chat_clicked' }],
    ['/monitor/delete', { chat: 'a'.repeat(32), createdRevision: 1 }],
    [
      '/monitor/browser-name',
      {
        browser: crypto.randomUUID(),
        revision: crypto.randomUUID(),
        nickname: 'Work',
      },
    ],
  ] as const) {
    const missingGen = await bridge.fetch(
      new Request(`https://browser${path}`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify(body),
      }),
    );
    assert.equal(missingGen.status, 400, `missing generation on ${path}`);

    const staleGen = await bridge.fetch(
      new Request(
        `https://browser${path}?viewer_generation=${staleGeneration}`,
        {
          method: 'POST',
          headers: ownerHeaders,
          body: JSON.stringify(body),
        },
      ),
    );
    assert.equal(staleGen.status, 410, `stale generation on ${path}`);
    assert.deepEqual(await staleGen.json(), { stale: true });
  }

  // Stale reads carrying viewer_generation also fail closed with 410 { stale: true }.
  const staleRead = await bridge.fetch(
    new Request(
      `https://browser/monitor/state?viewer_generation=${staleGeneration}`,
      { headers: ownerHeaders },
    ),
  );
  assert.equal(staleRead.status, 410);
  assert.deepEqual(await staleRead.json(), { stale: true });
});

void it('defers all DO storage writes on uninitialized read-only probes and erases cleanly without a revocations table', async (t) => {
  const { bridge, namespace, sqlQueries, kvWrites, alarmReads, alarmSets } =
    fixture(t);

  // Uninitialized construction writes neither SQLite tables nor KV migration flags.
  assert.equal(sqlQueries.length, 0);
  assert.deepEqual(kvWrites, []);
  assert.equal(alarmReads(), 0);
  assert.equal(alarmSets(), 0);

  // Read-only probes and uninitialized 4xx errors do not write SQLite, KV, or check/schedule alarms.
  assert.equal(
    (await bridge.fetch(new Request('https://browser/__health'))).status,
    204,
  );
  assert.equal(
    (await bridge.fetch(new Request('https://browser/account/deletion-status')))
      .status,
    200,
  );
  assert.equal(
    (await bridge.fetch(new Request('https://browser/file-uploads/receive')))
      .status,
    404,
  );
  assert.equal(
    (
      await bridge.fetch(
        new Request('https://browser/browser/uninstall-report'),
      )
    ).status,
    405,
  );
  assert.equal(
    (
      await bridge.fetch(
        new Request('https://browser/browser/uninstall-report', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: crypto.randomUUID() }),
        }),
      )
    ).status,
    410,
  );
  const session = {
    account,
    id: 'c'.repeat(64),
    expiresAt: Date.now() + 60_000,
  };
  assert.equal(await authorizeBrowserSession(namespace, session), true);
  assert.equal(alarmReads(), 0);
  await bridge.alarm();

  assert.equal(
    sqlQueries.some((q) => /^\s*(?:CREATE|INSERT|UPDATE|DELETE)/iu.test(q)),
    false,
  );
  assert.deepEqual(kvWrites, []);
  assert.equal(alarmSets(), 0);

  // Erasing an uninitialized DO without browser_session_revocations succeeds cleanly.
  const erasedEmpty = await bridge.fetch(
    new Request('https://browser/account/erase', {
      method: 'POST',
      headers: { 'X-Ventrilo-Owner': account },
    }),
  );
  assert.equal(erasedEmpty.status, 200);
});

void it('lazily creates browser_session_revocations on first revocation, schedules pruning, enforces across restarts, and cleans up on alarm and erase', async (t) => {
  const { namespace, database, state, alarmSets } = fixture(t);
  const session = {
    account,
    id: 'c'.repeat(64),
    expiresAt: Date.now() + 60_000,
  };
  await retireBrowserSession(namespace, session);
  assert.equal(alarmSets(), 1);
  assert.equal(await authorizeBrowserSession(namespace, session), false);
  const restarted = new AccountBridge(state);
  assert.equal(
    (
      await restarted.fetch(
        new Request('https://browser/browser/session-status', {
          headers: sessionHeaders(session),
        }),
      )
    ).status,
    401,
  );
  t.mock.timers.tick(60_001);
  await restarted.alarm();
  assert.deepEqual(
    database.prepare('SELECT id FROM browser_session_revocations').all(),
    [],
  );

  // Erasing an account with a populated browser_session_revocations table clears its rows cleanly.
  const nextSession = {
    account,
    id: 'd'.repeat(64),
    expiresAt: Date.now() + 60_000,
  };
  await retireBrowserSession(namespace, nextSession);
  assert.equal(
    database.prepare('SELECT id FROM browser_session_revocations').all().length,
    1,
  );
  const erased = await restarted.fetch(
    new Request('https://browser/account/erase', {
      method: 'POST',
      headers: { 'X-Ventrilo-Owner': account },
    }),
  );
  assert.equal(erased.status, 200);
  assert.deepEqual(
    database.prepare('SELECT id FROM browser_session_revocations').all(),
    [],
  );
});
