import assert from 'node:assert/strict';
import { it } from 'node:test';
import { z } from 'zod';
import type { UsageEvent } from '../../src/analytics/index.ts';
import type { SignInEnvironment } from '../../src/sign-in/index.ts';
import {
  accountSessionsKey,
  createSession,
  maxSessionsPerAccount,
  termsVersion,
  readSession,
} from '../../src/sign-in/session.ts';
import { setupAccountStamp } from '../../src/sign-in/setup-account.ts';
import { createSignIn } from './load-sign-in.ts';
import { testCertificate, testIdToken } from './test-certificate.ts';

const origin = new URL('https://mcp.example.com');
const extensionOrigin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const maxBytes = 16 * 1024;
const encoder = new TextEncoder();

function fixture(envOverrides: Partial<SignInEnvironment> = {}) {
  const values = new Map<string, string>();
  const indexWrites = new Map<string, number>();
  const recordIndexWrite = (key: string) => {
    if (key.startsWith('ventrilo-account-sessions:'))
      indexWrites.set(key, (indexWrites.get(key) ?? 0) + 1);
  };
  const store = {
    get: (key: string) => Promise.resolve(values.get(key) ?? null),
    put: (key: string, value: string) => {
      recordIndexWrite(key);
      values.set(key, value);
      return Promise.resolve();
    },
    delete: (key: string) => {
      recordIndexWrite(key);
      values.delete(key);
      return Promise.resolve();
    },
    list: () => Promise.resolve({ keys: [] }),
  };
  const env: SignInEnvironment = {
    OAUTH_KV: store,
    FIREBASE_PROJECT_ID: 'body-test',
    FIREBASE_API_KEY: 'fixture',
    FIREBASE_AUTH_DOMAIN: 'fixture.example.com',
    EXTENSION_INSTALL: { unpacked: 'fixture' },
    EXTENSION_ORIGIN: extensionOrigin,
    ...envOverrides,
  };
  const usage: { account: string; doNotTrack: boolean }[] = [];
  const events: { account: string; events: readonly UsageEvent[] }[] = [];
  let failSetupUsage = false;
  let allowEnroll = false;
  let onRetire: ((session: { readonly id: string }) => Promise<void>) | null =
    null;
  let sessionAuthorization: 'unexpected' | 'allow' | 'deny' | 'error' =
    'unexpected';
  const handler = createSignIn({
    setupUsage: (_env, account, doNotTrack) => {
      if (failSetupUsage) return Promise.reject(new Error('Usage unavailable'));
      usage.push({ account, doNotTrack });
      return Promise.resolve();
    },
    recordUsage: (_ctx, _env, account, _request, batch) => {
      events.push({ account, events: batch });
    },
    accountIsDeleted: () => Promise.resolve(false),
    mcp: () => assert.fail('Unexpected MCP request'),
    app: () => assert.fail('Unexpected app request'),
    retireBrowserSession: (_env, session) =>
      onRetire === null
        ? assert.fail('Unexpected prior browser session')
        : onRetire(session),
    authorizeBrowserSession: () => {
      if (sessionAuthorization === 'allow') return Promise.resolve(true);
      if (sessionAuthorization === 'deny') return Promise.resolve(false);
      if (sessionAuthorization === 'error')
        return Promise.reject(new Error('Bridge unavailable'));
      return assert.fail('Unexpected session check');
    },
    enrollBrowser: () =>
      allowEnroll
        ? Promise.resolve(true)
        : assert.fail('Unexpected browser enrollment'),
    readRevokedApps: () => Promise.resolve([]),
    readAppGrantStates: () => assert.fail('Unexpected grant lookup'),
    recordAppGrantExchange: () => assert.fail('Unexpected exchange record'),
    hasConnectedAppGrant: () => assert.fail('Unexpected connected app check'),
    allowAppGrant: () => assert.fail('Unexpected grant check'),
    appOnboardingReceipt: () => assert.fail('Unexpected app onboarding check'),
    revokeAppGrant: () => assert.fail('Unexpected grant revocation'),
  });
  const context: ExecutionContext = {
    waitUntil: () => undefined,
    passThroughOnException: () => assert.fail('Unexpected passthrough'),
    exports: {},
    props: undefined,
    get tracing(): never {
      return assert.fail('Unexpected tracing');
    },
    abort: () => assert.fail('Unexpected abort'),
    mapVirtualHost: () => assert.fail('Unexpected mapVirtualHost'),
  };
  return {
    store,
    values,
    indexWrites,
    usage,
    events,
    setFailSetupUsage(value: boolean) {
      failSetupUsage = value;
    },
    setAllowEnroll(value: boolean) {
      allowEnroll = value;
    },
    setOnRetire(
      handlerFn: ((session: { readonly id: string }) => Promise<void>) | null,
    ) {
      onRetire = handlerFn;
    },
    setSessionAuthorization(value: 'unexpected' | 'allow' | 'deny' | 'error') {
      sessionAuthorization = value;
    },
    post(
      body: BodyInit | null,
      contentLength?: string,
      route:
        | '/signin/session'
        | '/signin/terms'
        | '/signin/browser' = '/signin/session',
      doNotTrack = false,
      extraHeaders?: Record<string, string>,
    ) {
      const headers = new Headers({
        Origin:
          route === '/signin/browser' ? env.EXTENSION_ORIGIN : origin.origin,
        'Content-Type': 'application/json',
        ...extraHeaders,
      });
      if (doNotTrack) headers.set('DNT', '1');
      if (contentLength !== undefined)
        headers.set('Content-Length', contentLength);
      const init = { method: 'POST', headers, body, duplex: 'half' };
      return handler(
        new Request(new URL(route, origin), init),
        env,
        context,
        origin,
      );
    },
  };
}

function validToken(): Promise<string> {
  return testIdToken('body-test', 'body-test-user', {
    email: 'body-test@example.com',
  });
}

void it('rejects oversized bodies regardless of missing or misleading Content-Length before verification', async (context) => {
  const f = fixture();
  const fetch = context.mock.method(globalThis, 'fetch', () =>
    assert.fail('Oversized input must not fetch certificates'),
  );
  const verify = context.mock.method(crypto.subtle, 'verify', () =>
    assert.fail('Oversized input must not verify tokens'),
  );
  const body = JSON.stringify({ idToken: 'short', junk: 'x'.repeat(maxBytes) });
  for (const length of [
    undefined,
    '1',
    String(encoder.encode(body).byteLength),
  ]) {
    const response = await f.post(body, length);
    assert.equal(response.status, 413);
    assert.equal(response.headers.has('Set-Cookie'), false);
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(verify.mock.callCount(), 0);
  assert.equal(f.values.size, 0);
});

void it('counts UTF-8 bytes rather than characters and prioritizes size over malformed JSON', async () => {
  const f = fixture();
  const body = JSON.stringify({ idToken: 'short', junk: 'é'.repeat(9_000) });
  assert.ok(body.length < maxBytes);
  assert.ok(encoder.encode(body).byteLength > maxBytes);
  assert.equal((await f.post(body)).status, 413);
  assert.equal((await f.post('!'.repeat(maxBytes + 1))).status, 413);
});

void it('applies the same byte limit to explicit browser enrollment', async (context) => {
  const f = fixture();
  const fetch = context.mock.method(globalThis, 'fetch', () =>
    assert.fail('Oversized enrollment must not fetch certificates'),
  );
  const body = JSON.stringify({
    idToken: 'short',
    browser: 'b67ad639-28c2-44a4-80ef-019ab7ccdc53',
  });
  const response = await f.post(
    body.padEnd(maxBytes + 1),
    '1',
    '/signin/browser',
  );
  assert.equal(response.status, 413);
  assert.equal(response.headers.has('Set-Cookie'), false);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(f.values.size, 0);
});

void it('cancels a chunked body at the first overflowing chunk without draining the tail', async () => {
  const f = fixture();
  let reads = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        reads++;
        controller.enqueue(new Uint8Array(1_024));
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  assert.equal((await f.post(stream, '1')).status, 413);
  assert.equal(reads, 17);
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
});

void it('still reports 413 if oversized stream cancellation fails', async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(maxBytes + 1));
    },
    cancel() {
      return Promise.reject(new Error('Cancellation failed'));
    },
  });
  assert.equal((await fixture().post(stream)).status, 413);
  assert.equal(stream.locked, false);
});

void it('preserves invalid JSON, missing body and token-length rejection', async () => {
  const f = fixture();
  for (const body of [
    null,
    '{',
    '{}',
    JSON.stringify({ idToken: 'x'.repeat(8193), terms: termsVersion }),
    JSON.stringify({ idToken: await validToken() }),
    JSON.stringify({ idToken: await validToken(), terms: 'old' }),
  ])
    assert.equal((await f.post(body)).status, 400);
  assert.equal(f.values.size, 0);
});

void it('creates a session for a valid token at the exact byte boundary and rejects one extra byte', async (context) => {
  const f = fixture();
  // OAuth consent tests use the same certificate in the shared verifier cache.
  const fetch = context.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(Response.json({ key: testCertificate })),
  );
  const body = JSON.stringify({
    idToken: await validToken(),
    terms: termsVersion,
  });
  const padded = body + ' '.repeat(maxBytes - encoder.encode(body).byteLength);
  assert.equal(encoder.encode(padded).byteLength, maxBytes);
  const verify = context.mock.method(crypto.subtle, 'verify', () =>
    assert.fail('Even a real token must not be verified in an oversized body'),
  );
  const tooLarge = await f.post(padded + ' ');
  assert.equal(tooLarge.status, 413);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(verify.mock.callCount(), 0);
  assert.equal(f.values.size, 0);
  verify.mock.restore();
  for (const input of [body, padded]) {
    const response = await f.post(input);
    assert.equal(response.status, 204);
    const cookie = response.headers.get('Set-Cookie');
    assert.ok(cookie);
    const session = await readSession(
      f.store,
      new Request(origin, { headers: { Cookie: cookie.split(';')[0] ?? '' } }),
    );
    assert.equal(session?.account, 'body-test-user');
    assert.equal(session.email, 'body-test@example.com');
  }
});

void it('binds the browser Do Not Track signal to the verified account when accepting Terms', async (context) => {
  const f = fixture();
  context.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(Response.json({ key: testCertificate })),
  );
  const idToken = await testIdToken('body-test', 'body-test-user', {
    email: 'body-test@example.com',
    auth_time: Math.floor(Date.now() / 1000),
  });
  const rejected = await f.post(
    JSON.stringify({ idToken }),
    undefined,
    '/signin/session',
    true,
  );
  assert.equal(rejected.status, 400);
  assert.deepEqual(f.usage, []);
  for (const doNotTrack of [false, true]) {
    const response = await f.post(
      JSON.stringify({ idToken, terms: termsVersion }),
      undefined,
      '/signin/session',
      doNotTrack,
    );
    assert.equal(response.status, 204);
  }
  assert.deepEqual(f.usage, [
    { account: 'body-test-user', doNotTrack: false },
    { account: 'body-test-user', doNotTrack: true },
  ]);
  assert.deepEqual(f.events, [
    {
      account: 'body-test-user',
      events: [
        {
          event: 'mcp_auth_completed',
          surface: 'setup',
          client: null,
          is_new_consent: true,
        },
      ],
    },
  ]);
});

void it('emits mcp_auth_completed for setup terms and extension enrollment while honoring DNT', async (context) => {
  const f = fixture();
  f.setAllowEnroll(true);
  context.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(Response.json({ key: testCertificate })),
  );
  const idToken = await testIdToken('body-test', 'body-test-user', {
    email: 'body-test@example.com',
    auth_time: Math.floor(Date.now() / 1000),
  });
  const browser = '58468bb5-12f4-4215-bd95-1dd34a984709';

  assert.equal(
    (
      await f.post(
        JSON.stringify({ idToken, terms: termsVersion }),
        undefined,
        '/signin/terms',
      )
    ).status,
    204,
  );
  assert.equal(
    (
      await f.post(
        JSON.stringify({ idToken, terms: termsVersion }),
        undefined,
        '/signin/session',
      )
    ).status,
    204,
  );
  assert.equal(
    (
      await f.post(
        JSON.stringify({ idToken, browser }),
        undefined,
        '/signin/browser',
      )
    ).status,
    204,
  );
  assert.equal(
    (
      await f.post(
        JSON.stringify({ idToken, browser }),
        undefined,
        '/signin/browser',
        true,
      )
    ).status,
    204,
  );
  assert.deepEqual(
    f.events.flatMap((entry) => entry.events),
    [
      {
        event: 'mcp_auth_completed',
        surface: 'setup',
        client: null,
        is_new_consent: true,
      },
      {
        event: 'mcp_auth_completed',
        surface: 'setup',
        client: null,
        is_new_consent: false,
      },
      {
        event: 'mcp_auth_completed',
        surface: 'extension',
        client: null,
        is_new_consent: false,
      },
    ],
  );
  assert.deepEqual(f.usage.at(-1), {
    account: 'body-test-user',
    doNotTrack: true,
  });

  f.setFailSetupUsage(true);
  assert.equal(
    (
      await f.post(
        JSON.stringify({ idToken, browser }),
        undefined,
        '/signin/browser',
        true,
      )
    ).status,
    503,
  );
});

void it('enforces authorizeBrowserSession on POST /signin/session accountStamp and rejects malformed EXTENSION_ORIGIN', async (context) => {
  context.mock.method(console, 'error', () => undefined);
  const f = fixture();
  const created = await createSession(f.store, {
    account: 'body-test-user',
    email: 'body-test@example.com',
  });
  const cookie = created.cookie.split(';')[0] ?? '';
  const accountStamp = await setupAccountStamp('body-test-user');
  const body = JSON.stringify({ accountStamp, terms: termsVersion });

  f.setSessionAuthorization('deny');
  const retired = await f.post(body, undefined, '/signin/session', false, {
    Cookie: cookie,
  });
  assert.equal(retired.status, 409);
  assert.equal(retired.headers.get('X-Content-Type-Options'), 'nosniff');

  f.setSessionAuthorization('error');
  const unavailable = await f.post(body, undefined, '/signin/session', false, {
    Cookie: cookie,
  });
  assert.equal(unavailable.status, 503);

  f.setSessionAuthorization('allow');
  const accepted = await f.post(body, undefined, '/signin/session', false, {
    Cookie: cookie,
  });
  assert.equal(accepted.status, 204);

  // Malformed EXTENSION_ORIGIN fails closed even when the Origin header matches it.
  const badEnv = fixture({ EXTENSION_ORIGIN: 'https://evil.example' });
  const rejected = await badEnv.post(
    JSON.stringify({ idToken: 'short', browser: crypto.randomUUID() }),
    undefined,
    '/signin/browser',
  );
  assert.equal(rejected.status, 403);
  assert.equal(rejected.headers.get('X-Content-Type-Options'), 'nosniff');
});

void it('consolidates same-account replacement in startSession into one KV index write, updates cross-account indices separately, and preserves prior session on retirement failure', async (context) => {
  let clock = Date.now();
  context.mock.method(Date, 'now', () => clock);
  context.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(Response.json({ key: testCertificate })),
  );
  context.mock.method(console, 'error', () => undefined);
  const f = fixture();
  const retired: string[] = [];
  let failRetire = false;
  f.setOnRetire((session) => {
    if (failRetire) return Promise.reject(new Error('DO unavailable'));
    retired.push(session.id);
    return Promise.resolve();
  });
  const indexedIds = (account: string): string[] => {
    const raw = f.values.get(accountSessionsKey(account));
    if (raw === undefined) return [];
    return z
      .array(z.object({ id: z.string() }))
      .parse(JSON.parse(raw))
      .map((entry) => entry.id);
  };

  // Fill body-test-user to the 20-session cap.
  const seededCookies: string[] = [];
  const seededIds: string[] = [];
  for (let index = 0; index < maxSessionsPerAccount; index += 1) {
    clock += 1_000;
    const created = await createSession(f.store, {
      account: 'body-test-user',
      email: 'body-test@example.com',
    });
    seededCookies.push(created.cookie.split(';')[0] ?? '');
    seededIds.push(created.session.id);
  }
  const replacedId = seededIds[0];
  const oldestSurvivorId = seededIds[1];
  assert.ok(replacedId !== undefined && oldestSurvivorId !== undefined);
  const token = await validToken();
  const body = JSON.stringify({ idToken: token, terms: termsVersion });

  // Same-account re-authentication writes ventrilo-account-sessions:body-test-user once
  // and does not evict any of the other 19 sessions.
  clock += 1_000;
  f.indexWrites.clear();
  const sameAccount = await f.post(body, undefined, '/signin/session', false, {
    Cookie: seededCookies[0] ?? '',
  });
  assert.equal(sameAccount.status, 204);
  const newCookie = sameAccount.headers.get('Set-Cookie')?.split(';')[0];
  assert.ok(newCookie);
  const newSession = await readSession(
    f.store,
    new Request(origin, { headers: { Cookie: newCookie } }),
  );
  assert.ok(newSession);
  assert.equal(f.indexWrites.get(accountSessionsKey('body-test-user')), 1);
  assert.deepEqual(retired, [replacedId]);
  assert.equal(f.values.has(`ventrilo-session:${replacedId}`), false);
  const afterSame = indexedIds('body-test-user');
  assert.equal(afterSame.length, maxSessionsPerAccount);
  assert.equal(afterSame.includes(replacedId), false);
  assert.equal(afterSame.includes(newSession.id), true);
  for (const survivor of seededIds.slice(1))
    assert.equal(afterSame.includes(survivor), true);

  // Cross-account re-authentication writes each account's index key once
  // and still enforces body-test-user's cap (evicting its oldest session).
  clock += 1_000;
  const otherOne = await createSession(f.store, {
    account: 'other-user',
    email: 'other@example.com',
  });
  clock += 1_000;
  const otherTwo = await createSession(f.store, {
    account: 'other-user',
    email: 'other@example.com',
  });
  retired.length = 0;
  f.indexWrites.clear();
  clock += 1_000;
  const crossAccount = await f.post(body, undefined, '/signin/session', false, {
    Cookie: otherOne.cookie.split(';')[0] ?? '',
  });
  assert.equal(crossAccount.status, 204);
  assert.equal(f.indexWrites.get(accountSessionsKey('body-test-user')), 1);
  assert.equal(f.indexWrites.get(accountSessionsKey('other-user')), 1);
  assert.deepEqual(retired, [oldestSurvivorId, otherOne.session.id]);
  assert.equal(f.values.has(`ventrilo-session:${otherOne.session.id}`), false);
  assert.deepEqual(indexedIds('other-user'), [otherTwo.session.id]);

  // If retiring the prior same-account session fails, the prior session stays in KV and the index
  // without leaking the unpublished replacement session.
  const indexBeforeFailure = indexedIds('body-test-user');
  const sessionKeyCountBefore = [...f.values.keys()].filter((key) =>
    key.startsWith('ventrilo-session:'),
  ).length;
  retired.length = 0;
  failRetire = true;
  clock += 1_000;
  const failedReplace = await f.post(
    body,
    undefined,
    '/signin/session',
    false,
    { Cookie: newCookie },
  );
  failRetire = false;
  assert.equal(failedReplace.status, 503);
  assert.equal(f.values.has(`ventrilo-session:${newSession.id}`), true);
  assert.equal(indexedIds('body-test-user').includes(newSession.id), true);
  assert.equal(indexedIds('body-test-user').length, indexBeforeFailure.length);
  assert.equal(
    [...f.values.keys()].filter((key) => key.startsWith('ventrilo-session:'))
      .length,
    sessionKeyCountBefore,
  );
});
