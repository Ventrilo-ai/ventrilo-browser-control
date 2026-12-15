import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { DurableObjectNamespace } from '@cloudflare/workers-types/index.ts';
import { z } from 'zod';
import {
  accountCleanupCheckpoint,
  checkBridgeHealth,
  createIsolateRateLimiter,
  deletedBrowserAccounts,
  retireBrowserSession,
} from '../../src/browser-bridge/server.ts';
import {
  resolveBridgeRoutingKeyring,
  signBridgeRoutingToken,
  verifyBridgeRoutingToken,
} from '../../src/browser-bridge/routing-token.ts';
import { generateAccessKey } from '../../src/sign-in/access-key.ts';
import {
  tamperRoutingToken,
  testRotatedRoutingKeys,
  testRoutingKeys,
} from './routing-token-fixture.ts';

function unused(): never {
  throw new Error('Unexpected bridge operation.');
}

function fixture() {
  const stubs = new Map<
    string,
    ReturnType<DurableObjectNamespace['getByName']>
  >();
  function stub(name: string) {
    let value = stubs.get(name);
    if (value === undefined) {
      value = {
        id: { toString: () => name, equals: () => false },
        connect: unused,
        fetch: unused,
      };
      stubs.set(name, value);
    }
    return value;
  }
  const namespace: DurableObjectNamespace = {
    newUniqueId: unused,
    idFromName: unused,
    idFromString(id) {
      if (id === 'c'.repeat(64)) throw new Error('Foreign namespace ID.');
      return { toString: () => id, equals: () => false };
    },
    get: (id) => stub(id.toString()),
    getByName: stub,
    jurisdiction: unused,
  };
  return { namespace, stub };
}

void it('retains per-attempt checkpoint revisions so a lagging cleanup cannot resurrect cleared progress', async (context) => {
  const f = fixture();
  let current: { revision: number; position: unknown } = {
    revision: 0,
    position: null,
  };
  context.mock.method(
    f.stub('account-a'),
    'fetch',
    (url: unknown, options: unknown) => {
      assert.equal(url, 'https://browser/account/cleanup-progress');
      const request = z
        .object({
          method: z.string().optional(),
          body: z.string().optional(),
          headers: z.record(z.string(), z.string()),
        })
        .parse(options);
      assert.equal(request.headers['X-Ventrilo-Owner'], 'account-a');
      if (request.method === 'POST') {
        const submitted = z
          .object({ revision: z.number(), position: z.unknown() })
          .parse(JSON.parse(request.body ?? 'null'));
        if (submitted.revision !== current.revision)
          return Promise.resolve(new Response(null, { status: 409 }));
        current = {
          revision: current.revision + 1,
          position: submitted.position,
        };
      }
      return Promise.resolve(Response.json(current));
    },
  );
  const a = accountCleanupCheckpoint(f.namespace, 'account-a');
  const b = accountCleanupCheckpoint(f.namespace, 'account-a');
  assert.equal(await a.read(), null);
  assert.equal(await b.read(), null);
  await a.write({ phase: 'sessions', lastName: 'completed-key' });
  await assert.rejects(
    b.write({ phase: 'tokens' }),
    /Another attempt advanced/u,
  );
  assert.deepEqual(await b.read(), {
    phase: 'sessions',
    lastName: 'completed-key',
  });
  await b.clear();
  await assert.rejects(
    a.write({ phase: 'sessions', lastName: 'old-key' }),
    /Another attempt advanced/u,
  );
  assert.deepEqual(current, { revision: 2, position: null });
  const unread = accountCleanupCheckpoint(f.namespace, 'account-a');
  await assert.rejects(unread.clear(), /Read the credential checkpoint/u);
});

void it('treats a deleted account session as already retired and preserves other retirement failures', async (context) => {
  const f = fixture();
  let status = 410;
  context.mock.method(f.stub('account-a'), 'fetch', () =>
    Promise.resolve(new Response(null, { status })),
  );
  const session = {
    account: 'account-a',
    id: 'a'.repeat(64),
    expiresAt: Date.now() + 60_000,
  };
  await retireBrowserSession(f.namespace, session);
  status = 503;
  await assert.rejects(
    retireBrowserSession(f.namespace, session),
    /could not be retired/u,
  );
});

void it('checks each purpose-verified HMAC account once, rejects cross-purpose/raw/tampered tokens before idFromString, and verifies previous-secret tokens during rotation', async (context) => {
  const f = fixture();
  const limiter = createIsolateRateLimiter();
  const idFromStringCalls: string[] = [];
  const origIdFromString = f.namespace.idFromString.bind(f.namespace);
  context.mock.method(f.namespace, 'idFromString', (id: string) => {
    idFromStringCalls.push(id);
    return origIdFromString(id);
  });
  const erasedId = 'a'.repeat(64);
  const failedId = 'b'.repeat(64);
  const foreignId = 'c'.repeat(64);
  const activeId = 'd'.repeat(64);
  const erased = await signBridgeRoutingToken(
    erasedId,
    testRoutingKeys,
    'deleted-accounts',
  );
  const failed = await signBridgeRoutingToken(
    failedId,
    testRoutingKeys,
    'deleted-accounts',
  );
  const foreign = await signBridgeRoutingToken(
    foreignId,
    testRoutingKeys,
    'deleted-accounts',
  );
  const active = await signBridgeRoutingToken(
    activeId,
    testRoutingKeys,
    'deleted-accounts',
  );
  const fileUploadToken = await signBridgeRoutingToken(
    erasedId,
    testRoutingKeys,
    'file-upload',
  );
  const uninstallToken = await signBridgeRoutingToken(
    erasedId,
    testRoutingKeys,
    'browser-uninstall',
  );
  const rawUnsigned = 'e'.repeat(64);
  const tampered = tamperRoutingToken(erased);
  context.mock.method(console, 'warn', () => undefined);
  const erasedRead = context.mock.method(f.stub(erasedId), 'fetch', () =>
    Promise.resolve(Response.json({ deleting: true, deleted: true })),
  );
  context.mock.method(f.stub(failedId), 'fetch', () =>
    Promise.resolve(new Response(null, { status: 503 })),
  );
  context.mock.method(f.stub(activeId), 'fetch', () =>
    Promise.resolve(Response.json({ deleting: false, deleted: false })),
  );
  const origin = `chrome-extension://${'a'.repeat(32)}`;
  const response = await deletedBrowserAccounts(
    new Request('https://mcp.example/browser/deleted-accounts', {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        accounts: [
          erased,
          erased,
          'invalid',
          rawUnsigned,
          tampered,
          fileUploadToken,
          uninstallToken,
          foreign,
          failed,
          active,
        ],
      }),
    }),
    f.namespace,
    origin,
    testRotatedRoutingKeys,
    limiter,
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.deepEqual(await response.json(), {
    deleted: [erased],
    unavailable: [
      'invalid',
      rawUnsigned,
      tampered,
      fileUploadToken,
      uninstallToken,
      foreign,
      failed,
    ],
  });
  assert.equal(erasedRead.mock.callCount(), 1);
  // Raw 64-hex, tampered, and wrong-purpose tokens never reach namespace.idFromString().
  assert.deepEqual(idFromStringCalls, [
    erasedId,
    foreignId,
    failedId,
    activeId,
  ]);
});

void it('supports access-key rotation via BRIDGE_ROUTING_SECRET_PREVIOUS and fails closed on malformed secrets', async () => {
  const oldKey = generateAccessKey();
  const newKey = generateAccessKey();
  const oldKeyring = resolveBridgeRoutingKeyring({
    AUTH_MODE: 'access-key',
    SELF_HOST_ACCESS_KEY: oldKey,
  });
  const rotatedKeyring = resolveBridgeRoutingKeyring({
    AUTH_MODE: 'access-key',
    SELF_HOST_ACCESS_KEY: newKey,
    BRIDGE_ROUTING_SECRET_PREVIOUS: oldKey,
  });
  assert.ok(oldKeyring !== null && rotatedKeyring !== null);
  const bridgeId = 'a'.repeat(64);
  const oldToken = await signBridgeRoutingToken(
    bridgeId,
    oldKeyring,
    'deleted-accounts',
  );
  assert.equal(
    await verifyBridgeRoutingToken(
      oldToken,
      rotatedKeyring,
      'deleted-accounts',
    ),
    bridgeId,
  );
  assert.equal(
    await verifyBridgeRoutingToken(oldToken, rotatedKeyring, 'file-upload'),
    null,
  );
  assert.equal(
    await verifyBridgeRoutingToken(
      `v2.${bridgeId}.${'A'.repeat(43)}`,
      rotatedKeyring,
      'deleted-accounts',
    ),
    null,
  );
  assert.equal(
    resolveBridgeRoutingKeyring({
      AUTH_MODE: 'access-key',
      SELF_HOST_ACCESS_KEY: newKey,
      BRIDGE_ROUTING_SECRET_PREVIOUS: 'short',
    }),
    null,
  );
  // Explicit BRIDGE_ROUTING_SECRET in access-key mode must fail closed when malformed instead of falling back.
  for (const malformed of ['short', '   ', 12345]) {
    assert.equal(
      resolveBridgeRoutingKeyring({
        AUTH_MODE: 'access-key',
        SELF_HOST_ACCESS_KEY: newKey,
        BRIDGE_ROUTING_SECRET: malformed,
      }),
      null,
    );
  }

  // Firebase mode resolves explicit primary and optional previous secrets and fails closed when absent or malformed.
  const firebasePrimary = 'firebase-primary-routing-secret-32b';
  const firebasePrevious = 'firebase-previous-routing-secret-32b';
  const firebaseKeyring = resolveBridgeRoutingKeyring({
    BRIDGE_ROUTING_SECRET: `  ${firebasePrimary}  `,
    BRIDGE_ROUTING_SECRET_PREVIOUS: `  ${firebasePrevious}  `,
  });
  assert.deepEqual(firebaseKeyring, {
    primary: firebasePrimary,
    previous: [firebasePrevious],
  });
  const previousOnlyKeyring = resolveBridgeRoutingKeyring({
    BRIDGE_ROUTING_SECRET: firebasePrevious,
  });
  assert.ok(previousOnlyKeyring !== null);
  const firebasePrevToken = await signBridgeRoutingToken(
    bridgeId,
    previousOnlyKeyring,
    'file-upload',
  );
  assert.equal(
    await verifyBridgeRoutingToken(
      firebasePrevToken,
      firebaseKeyring,
      'file-upload',
    ),
    bridgeId,
  );
  assert.deepEqual(
    resolveBridgeRoutingKeyring({
      BRIDGE_ROUTING_SECRET: firebasePrimary,
      BRIDGE_ROUTING_SECRET_PREVIOUS: firebasePrimary,
    }),
    { primary: firebasePrimary, previous: [] },
  );
  assert.equal(resolveBridgeRoutingKeyring({}), null);
  assert.equal(
    resolveBridgeRoutingKeyring({
      BRIDGE_ROUTING_SECRET: firebasePrimary,
      BRIDGE_ROUTING_SECRET_PREVIOUS: 'too-short',
    }),
    null,
  );
});

void it('enforces 16-account batch cap, missing routing secret 503, CORS 400, and isolate rate limiting with Map insertion-order refresh', async () => {
  const f = fixture();
  const limiter = createIsolateRateLimiter({ limit: 3, windowMs: 60_000 });
  const validOrigin = `chrome-extension://${'a'.repeat(32)}`;
  const tooMany = Array.from(
    { length: 17 },
    (_, i) => `v1.${i.toString(16).padStart(64, '0')}.${'A'.repeat(43)}`,
  );
  for (const body of [
    '{not-json',
    JSON.stringify({ wrong: [] }),
    JSON.stringify({ accounts: tooMany }),
  ]) {
    const response = await deletedBrowserAccounts(
      new Request('https://mcp.example/browser/deleted-accounts', {
        method: 'POST',
        headers: {
          Origin: validOrigin,
          'Content-Type': 'application/json',
        },
        body,
      }),
      f.namespace,
      validOrigin,
      testRoutingKeys,
      createIsolateRateLimiter(),
    );
    assert.equal(response.status, 400);
    assert.equal(
      response.headers.get('Access-Control-Allow-Origin'),
      validOrigin,
    );
    assert.equal(response.headers.get('Vary'), 'Origin');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  }
  const missingSecret = await deletedBrowserAccounts(
    new Request('https://mcp.example/browser/deleted-accounts', {
      method: 'POST',
      headers: {
        Origin: validOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ accounts: [] }),
    }),
    f.namespace,
    validOrigin,
    null,
    createIsolateRateLimiter(),
  );
  assert.equal(missingSecret.status, 503);
  const badOrigin = 'https://evil.example';
  const rejected = await deletedBrowserAccounts(
    new Request('https://mcp.example/browser/deleted-accounts', {
      method: 'POST',
      headers: { Origin: badOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accounts: [] }),
    }),
    f.namespace,
    badOrigin,
    testRoutingKeys,
    createIsolateRateLimiter(),
  );
  assert.equal(rejected.status, 403);

  // Per-client rate limiting triggers 429 once the window limit is reached.
  for (let i = 0; i < 3; i += 1) {
    const ok = await deletedBrowserAccounts(
      new Request('https://mcp.example/browser/deleted-accounts', {
        method: 'POST',
        headers: {
          Origin: validOrigin,
          'Content-Type': 'application/json',
          'CF-Connecting-IP': 'client-a',
        },
        body: JSON.stringify({ accounts: [] }),
      }),
      f.namespace,
      validOrigin,
      testRoutingKeys,
      limiter,
    );
    assert.equal(ok.status, 200);
  }
  const limited = await deletedBrowserAccounts(
    new Request('https://mcp.example/browser/deleted-accounts', {
      method: 'POST',
      headers: {
        Origin: validOrigin,
        'Content-Type': 'application/json',
        'CF-Connecting-IP': 'client-a',
      },
      body: JSON.stringify({ accounts: [] }),
    }),
    f.namespace,
    validOrigin,
    testRoutingKeys,
    limiter,
  );
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '60');

  // Resetting an expired key refreshes its Map insertion order so it is not evicted ahead of older active keys.
  const bounded = createIsolateRateLimiter({
    windowMs: 1_000,
    limit: 1,
    maxEntries: 2,
  });
  assert.equal(bounded.allow('ip-a', 0), true);
  assert.equal(bounded.allow('ip-b', 500), true);
  // At t=1200, ip-a is expired and resets; ip-b (resetAt=1500) is now the oldest entry.
  assert.equal(bounded.allow('ip-a', 1_200), true);
  // Adding ip-c at t=1300 must evict ip-b (oldest), keeping freshly reset ip-a enforced.
  assert.equal(bounded.allow('ip-c', 1_300), true);
  assert.equal(bounded.allow('ip-a', 1_350), false);
});

void it('probes bridge health using the reserved system:health DO name', async (context) => {
  const f = fixture();
  const probe = context.mock.method(
    f.stub('system:health'),
    'fetch',
    (url: unknown) => {
      assert.equal(url, 'https://browser/__health');
      return Promise.resolve(new Response(null, { status: 204 }));
    },
  );
  assert.equal(await checkBridgeHealth(f.namespace), true);
  assert.equal(probe.mock.callCount(), 1);
});
