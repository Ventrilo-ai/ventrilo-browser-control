import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { it, type TestContext } from 'node:test';

import type {
  DurableObjectNamespace,
  DurableObjectState,
  WebSocket as WorkersWebSocket,
} from '@cloudflare/workers-types/index.ts';
import { z } from 'zod';

import {
  accessKeyFingerprint,
  activeAccessKeyFingerprint,
  generateAccessKey,
  parseAccessKey,
  resolveAuthConfig,
  selfHostOwnerAccount,
  verifyAccessKey,
} from '../../src/sign-in/access-key.ts';
import type {
  SignInEnvironment,
  SignInHandlers,
} from '../../src/sign-in/index.ts';
import type { SessionWriteOptions } from '../../src/sign-in/session.ts';
import {
  AccountBridge,
  authorizeBrowserSession,
} from '../../src/browser-bridge/server.ts';
import { sessionHeaders } from '../../src/browser-bridge/session.ts';
import {
  browserConnectPath,
  browserEnrollmentPath,
} from '../../src/monitor/index.ts';
import { prepareSelfHost } from '../../scripts/self-host.ts';
import {
  accessKeySignInPath,
  createSignIn,
  loopbackPairPath,
} from './load-sign-in.ts';

const origin = new URL('https://mcp.selfhost.example');
const extensionOrigin = `chrome-extension://${'b'.repeat(32)}`;
const redirectUri = 'https://client.example.com/oauth/callback';
const verifier = 'v'.repeat(43);

const registrationSchema = z.object({ client_id: z.string().min(1) });
const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
});
const stampResponseSchema = z.object({
  sessionStamp: z.string().regex(/^[0-9a-f]{64}$/u),
});

function unavailable(): never {
  return assert.fail('Unexpected fixture operation.');
}

function createExecutionContext(): ExecutionContext {
  return {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
    exports: {},
    props: undefined,
    get tracing(): never {
      return unavailable();
    },
    abort: () => unavailable(),
    mapVirtualHost: () => unavailable(),
  };
}

function cookiePair(header: string): string {
  const pair = header.split(';')[0];
  assert.ok(pair);
  return pair;
}

function createMemoryKv(): SignInEnvironment['OAUTH_KV'] {
  const values = new Map<string, string>();
  const metadata = new Map<string, unknown>();
  return {
    get(
      key: string,
      options?: 'text' | 'json' | { readonly type?: string },
    ): Promise<string | null> {
      const stored = values.get(key) ?? null;
      if (stored === null) return Promise.resolve(null);
      const wantsJson =
        options === 'json' ||
        (typeof options === 'object' && options.type === 'json');
      return Promise.resolve(wantsJson ? JSON.parse(stored) : stored);
    },
    put(
      key: string,
      value: string,
      options?: SessionWriteOptions,
    ): Promise<void> {
      values.set(key, value);
      if (options?.metadata !== undefined) metadata.set(key, options.metadata);
      return Promise.resolve();
    },
    delete(key: string): Promise<void> {
      values.delete(key);
      metadata.delete(key);
      return Promise.resolve();
    },
    list(options): Promise<{
      readonly keys: readonly {
        readonly name: string;
        readonly metadata?: unknown;
      }[];
      readonly list_complete: boolean;
    }> {
      const keys = [...values.keys()]
        .filter((name) => name.startsWith(options.prefix))
        .slice(0, options.limit)
        .map((name) => ({ name, metadata: metadata.get(name) }));
      return Promise.resolve({ keys, list_complete: true });
    },
  };
}

function createSignInFixture(envOverrides: Partial<SignInEnvironment> = {}) {
  const kv = createMemoryKv();
  const enrolledBrowsers: {
    readonly account: string;
    readonly id: string;
    readonly browser: string;
    readonly keyFingerprint: string | undefined;
  }[] = [];
  const env: SignInEnvironment = {
    OAUTH_KV: kv,
    AUTH_MODE: 'access-key',
    SELF_HOST_ACCESS_KEY: generateAccessKey(),
    EXTENSION_INSTALL: { unpacked: 'dist/self-host/extension' },
    EXTENSION_ORIGIN: extensionOrigin,
    ...envOverrides,
  };
  const handlers: SignInHandlers<SignInEnvironment> = {
    accountIsDeleted: () => Promise.resolve(false),
    mcp: (_req, _env, account) =>
      Promise.resolve(Response.json({ ok: true, account })),
    app: (_req, _env, session) =>
      Promise.resolve(
        Response.json(
          {
            signedIn: session !== null,
            account: session?.account ?? null,
            email: session?.email ?? null,
            termsVersion: session?.termsVersion ?? null,
          },
          { status: session === null ? 401 : 200 },
        ),
      ),
    setupUsage: () => Promise.resolve(),
    retireBrowserSession: () => Promise.resolve(),
    authorizeBrowserSession: () => Promise.resolve(true),
    enrollBrowser: (_env, session, browser) => {
      enrolledBrowsers.push({
        account: session.account,
        id: session.id,
        browser,
        keyFingerprint: session.keyFingerprint,
      });
      return Promise.resolve(true);
    },
    readRevokedApps: () => Promise.resolve([]),
    readAppGrantStates: (_env, _account, ids) =>
      Promise.resolve(
        ids.map((id) => ({ id, revoked: false, lastUsedAt: null })),
      ),
    recordAppGrantExchange: () => Promise.resolve('recorded'),
    hasConnectedAppGrant: () => Promise.resolve(true),
    allowAppGrant: () => Promise.resolve(true),
    appOnboardingReceipt: () => Promise.resolve(false),
    revokeAppGrant: () => Promise.resolve(true),
  };
  const signIn = createSignIn(handlers);
  const ctx = createExecutionContext();
  const call = (
    request: Request,
    currentEnv: SignInEnvironment = env,
    targetOrigin: URL = origin,
  ): Promise<Response> => signIn(request, currentEnv, ctx, targetOrigin);
  return { env, call, enrolledBrowsers };
}

async function completeOAuthFlow(
  call: (req: Request, env?: SignInEnvironment) => Promise<Response>,
  cookie: string,
  env: SignInEnvironment,
): Promise<{
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly clientId: string;
}> {
  const register = await call(
    new Request(`${origin.origin}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Self-Host Test Client',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    }),
    env,
  );
  assert.equal(register.status, 201);
  const { client_id: clientId } = registrationSchema.parse(
    await register.json(),
  );
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const authorizeUrl = `${origin.origin}/authorize?${new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'test-state',
  }).toString()}`;
  const getConsent = await call(
    new Request(authorizeUrl, { headers: { Cookie: cookie } }),
    env,
  );
  assert.equal(getConsent.status, 200);
  const html = await getConsent.text();
  const handle = /name="handle" value="([^"]+)"/u.exec(html)?.[1];
  assert.ok(handle);
  const consentCookies = getConsent.headers.getSetCookie().map(cookiePair);
  const form = new URLSearchParams({ handle, decision: 'approve' });
  const approve = await call(
    new Request(`${origin.origin}/authorize`, {
      method: 'POST',
      headers: {
        Origin: origin.origin,
        Cookie: [cookie, ...consentCookies].join('; '),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    }),
    env,
  );
  assert.equal(approve.status, 302);
  const location = approve.headers.get('Location');
  assert.ok(location);
  const code = new URL(location).searchParams.get('code');
  assert.ok(code);
  const tokenResponse = await call(
    new Request(`${origin.origin}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    }),
    env,
  );
  assert.equal(tokenResponse.status, 200);
  const tokens = tokenSchema.parse(await tokenResponse.json());
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    clientId,
  };
}

function createBridgeState(
  t: TestContext,
  sockets: readonly WorkersWebSocket[],
): DurableObjectState {
  const database = new DatabaseSync(':memory:');
  const values = new Map<string, unknown>();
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
  t.after(() => {
    database.close();
  });
  const id = { toString: () => selfHostOwnerAccount, equals: () => true };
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
        return closure();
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
    waitUntil: () => undefined,
    facets: {
      get: unavailable,
      abort: unavailable,
      delete: unavailable,
      clone: unavailable,
    },
    blockConcurrencyWhile: unavailable,
    acceptWebSocket: unavailable,
    getWebSockets: () => [...sockets],
    setWebSocketAutoResponse: () => undefined,
    getWebSocketAutoResponse: unavailable,
    getWebSocketAutoResponseTimestamp: () => null,
    setHibernatableWebSocketEventTimeout: unavailable,
    getHibernatableWebSocketEventTimeout: unavailable,
    getTags: unavailable,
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
  return state;
}

function createBridgeNamespace(
  t: TestContext,
  bridge: AccountBridge,
): DurableObjectNamespace {
  const id = { toString: () => selfHostOwnerAccount, equals: () => true };
  return {
    idFromName: unavailable,
    newUniqueId: unavailable,
    idFromString: unavailable,
    jurisdiction: unavailable,
    get: unavailable,
    getByName(owner) {
      assert.equal(owner, selfHostOwnerAccount);
      const stub = { id, connect: unavailable, fetch: unavailable };
      t.mock.method(stub, 'fetch', (url: string, init: RequestInit) =>
        bridge.fetch(new Request(url, init)),
      );
      return stub;
    },
  };
}

void it('generates canonical 256-bit keys and rejects weak or tampered values', () => {
  const key = generateAccessKey();
  assert.equal(parseAccessKey(key), key);
  assert.equal(verifyAccessKey(key, key), true);
  assert.equal(verifyAccessKey(`  ${key}\n`, key), true);

  // Reject human passwords, wrong prefix, bad checksum, and non-canonical bits.
  assert.equal(parseAccessKey('correct-horse-battery-staple'), null);
  assert.equal(parseAccessKey(`vnt_pk_${key.slice(7)}`), null);
  const badChecksum = `${key.slice(0, -1)}${key.endsWith('A') ? 'B' : 'A'}`;
  assert.equal(parseAccessKey(badChecksum), null);
  assert.equal(verifyAccessKey(badChecksum, key), false);

  const otherKey = generateAccessKey();
  assert.equal(verifyAccessKey(otherKey, key), false);
  assert.notEqual(accessKeyFingerprint(key), accessKeyFingerprint(otherKey));
  assert.match(accessKeyFingerprint(key), /^[0-9a-f]{64}$/u);

  const invalidMode = resolveAuthConfig({ AUTH_MODE: 'magic' });
  assert.equal(invalidMode.mode, 'invalid');
  const weakKeyConfig = resolveAuthConfig({
    AUTH_MODE: 'access-key',
    SELF_HOST_ACCESS_KEY: 'my-weak-password',
  });
  assert.equal(weakKeyConfig.mode, 'invalid');
  assert.equal(
    activeAccessKeyFingerprint({
      AUTH_MODE: 'access-key',
      SELF_HOST_ACCESS_KEY: 'my-weak-password',
    }),
    null,
  );
  assert.equal(
    activeAccessKeyFingerprint({ AUTH_MODE: 'firebase' }),
    undefined,
  );
});

void it('fails closed with 503 when SELF_HOST_ACCESS_KEY is missing or weak', async () => {
  const { call } = createSignInFixture({
    SELF_HOST_ACCESS_KEY: 'not-a-valid-key',
  });
  const signIn = await call(new Request(`${origin.origin}/signin`));
  assert.equal(signIn.status, 503);
  const body = await signIn.text();
  assert.match(body, /Server setup incomplete/u);
  assert.doesNotMatch(body, /gstatic\.com/u);

  const setup = await call(new Request(`${origin.origin}/setup`));
  assert.equal(setup.status, 503);
});

void it('enforces mode-exclusive routes and renders zero-Firebase sign-in pages', async () => {
  const { env, call } = createSignInFixture();

  const page = await call(new Request(`${origin.origin}/signin`));
  assert.equal(page.status, 200);
  const html = await page.text();
  const csp = page.headers.get('Content-Security-Policy') ?? '';
  assert.doesNotMatch(
    html,
    /gstatic\.com|firebase|terms-of-use|privacy-policy/u,
  );
  assert.doesNotMatch(csp, /gstatic\.com|googleapis\.com|frame-src/u);

  const firebaseSession = await call(
    new Request(`${origin.origin}/signin/session`, {
      method: 'POST',
      headers: { Origin: origin.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: 'fake', terms: '2026-11-30' }),
    }),
  );
  assert.equal(firebaseSession.status, 404);

  const firebaseTerms = await call(
    new Request(`${origin.origin}/signin/terms`, {
      method: 'POST',
      headers: { Origin: origin.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: 'fake', terms: '2026-11-30' }),
    }),
  );
  assert.equal(firebaseTerms.status, 404);

  const firebaseEnroll = await call(
    new Request(`${origin.origin}${browserEnrollmentPath}`, {
      method: 'POST',
      headers: { Origin: extensionOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idToken: 'fake',
        browser: '11111111-1111-4111-8111-111111111111',
      }),
    }),
  );
  assert.equal(firebaseEnroll.status, 404);

  // Loopback pair route is disabled on non-loopback HTTPS origins.
  const pairOnHttps = await call(
    new Request(`${origin.origin}${loopbackPairPath}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${String(env.SELF_HOST_ACCESS_KEY)}`,
      },
    }),
  );
  assert.equal(pairOnHttps.status, 404);

  // Access-key endpoint returns 404 in Firebase mode.
  const firebaseFixture = createSignInFixture({
    AUTH_MODE: 'firebase',
    SELF_HOST_ACCESS_KEY: undefined,
    FIREBASE_PROJECT_ID: 'proj',
    FIREBASE_API_KEY: 'key',
    FIREBASE_AUTH_DOMAIN: 'auth.example.com',
  });
  const accessKeyOnFirebase = await firebaseFixture.call(
    new Request(`${origin.origin}${accessKeySignInPath}`, {
      method: 'POST',
      headers: { Origin: origin.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessKey: generateAccessKey() }),
    }),
  );
  assert.equal(accessKeyOnFirebase.status, 404);
});

void it('authenticates sessions, browser enrollment, OAuth 2.1, and invalidates all on key rotation', async () => {
  const initialKey = generateAccessKey();
  const { env, call, enrolledBrowsers } = createSignInFixture({
    SELF_HOST_ACCESS_KEY: initialKey,
  });

  // Wrong key rejected.
  const badLogin = await call(
    new Request(`${origin.origin}${accessKeySignInPath}`, {
      method: 'POST',
      headers: { Origin: origin.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessKey: generateAccessKey() }),
    }),
  );
  assert.equal(badLogin.status, 401);

  // Valid key creates neutral single-owner session without Ventrilo Terms gate.
  const login = await call(
    new Request(`${origin.origin}${accessKeySignInPath}`, {
      method: 'POST',
      headers: { Origin: origin.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessKey: initialKey }),
    }),
  );
  assert.equal(login.status, 200);
  const setCookie = login.headers.get('Set-Cookie');
  assert.ok(setCookie);
  const cookie = cookiePair(setCookie);
  const { sessionStamp } = stampResponseSchema.parse(await login.json());

  // App route sees owner account, email: null, no termsVersion.
  const appCheck = await call(
    new Request(`${origin.origin}/monitor/`, { headers: { Cookie: cookie } }),
  );
  assert.equal(appCheck.status, 200);
  assert.deepEqual(await appCheck.json(), {
    signedIn: true,
    account: selfHostOwnerAccount,
    email: null,
    termsVersion: null,
  });

  // Connect-browser page works with zero Firebase script.
  const connectPage = await call(
    new Request(`${origin.origin}${browserConnectPath}`, {
      headers: { Cookie: cookie },
    }),
  );
  assert.equal(connectPage.status, 200);
  assert.doesNotMatch(await connectPage.text(), /gstatic\.com|firebase/u);

  // Extension enrolls via sessionStamp.
  const browserId = '22222222-2222-4222-8222-222222222222';
  const enroll = await call(
    new Request(`${origin.origin}${browserEnrollmentPath}`, {
      method: 'POST',
      headers: {
        Origin: extensionOrigin,
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sessionStamp, browser: browserId }),
    }),
  );
  assert.equal(enroll.status, 204);
  assert.equal(enrolledBrowsers.length, 1);
  assert.equal(
    enrolledBrowsers[0]?.keyFingerprint,
    accessKeyFingerprint(initialKey),
  );

  // Full OAuth 2.1 flow + /mcp access.
  const { accessToken, refreshToken, clientId } = await completeOAuthFlow(
    call,
    cookie,
    env,
  );
  const mcpOk = await call(
    new Request(`${origin.origin}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    }),
  );
  assert.equal(mcpOk.status, 200);
  assert.deepEqual(await mcpOk.json(), {
    ok: true,
    account: selfHostOwnerAccount,
  });

  // Rotate SELF_HOST_ACCESS_KEY: prior session, /mcp token, and refresh token all fail immediately.
  const rotatedKey = generateAccessKey();
  const rotatedEnv: SignInEnvironment = {
    ...env,
    SELF_HOST_ACCESS_KEY: rotatedKey,
  };

  const appAfterRotation = await call(
    new Request(`${origin.origin}/monitor/`, { headers: { Cookie: cookie } }),
    rotatedEnv,
  );
  assert.equal(appAfterRotation.status, 401);

  const mcpAfterRotation = await call(
    new Request(`${origin.origin}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    }),
    rotatedEnv,
  );
  assert.equal(mcpAfterRotation.status, 401);

  const refreshAfterRotation = await call(
    new Request(`${origin.origin}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: refreshToken,
      }).toString(),
    }),
    rotatedEnv,
  );
  assert.equal(refreshAfterRotation.status, 400);
});

void it('retires AccountBridge sessions and open viewer sockets on access-key rotation', async (t) => {
  const initialKey = generateAccessKey();
  const rotatedKey = generateAccessKey();
  const initialFp = accessKeyFingerprint(initialKey);
  const rotatedFp = accessKeyFingerprint(rotatedKey);

  const closedSockets: { readonly code: number; readonly reason: string }[] =
    [];
  let viewerAttachment: unknown = {
    role: 'viewer',
    ownerId: selfHostOwnerAccount,
    session: {
      id: 'a'.repeat(64),
      expiresAt: Date.now() + 60_000,
      keyFingerprint: initialFp,
    },
  };
  const fakeViewerSocket: WorkersWebSocket = {
    readyState: WebSocket.OPEN,
    url: null,
    extensions: '',
    protocol: '',
    binaryType: 'arraybuffer',
    bufferedAmount: 0,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    accept: unavailable,
    addEventListener: unavailable,
    removeEventListener: unavailable,
    dispatchEvent: unavailable,
    deserializeAttachment: () => viewerAttachment,
    serializeAttachment: (next: unknown) => {
      viewerAttachment = next;
    },
    close: (code?: number, reason?: string) => {
      closedSockets.push({ code: code ?? 1000, reason: reason ?? '' });
    },
    send: () => undefined,
  };
  const state = createBridgeState(t, [fakeViewerSocket]);

  // Under the initial key, the viewer stays open and initial-fp session authorizes.
  const bridgeInitial = new AccountBridge(state, {
    AUTH_MODE: 'access-key',
    SELF_HOST_ACCESS_KEY: initialKey,
  });
  assert.equal(closedSockets.length, 0);
  const namespaceInitial = createBridgeNamespace(t, bridgeInitial);
  assert.equal(
    await authorizeBrowserSession(namespaceInitial, {
      account: selfHostOwnerAccount,
      id: 'a'.repeat(64),
      expiresAt: Date.now() + 60_000,
      keyFingerprint: initialFp,
    }),
    true,
  );

  // Under the rotated key, AccountBridge immediately retires the old viewer socket
  // and rejects old-fingerprint sessions while accepting new-fingerprint sessions.
  const bridgeRotated = new AccountBridge(state, {
    AUTH_MODE: 'access-key',
    SELF_HOST_ACCESS_KEY: rotatedKey,
  });
  assert.equal(closedSockets.length, 1);
  assert.deepEqual(viewerAttachment, { role: 'retired' });

  const oldStatus = await bridgeRotated.fetch(
    new Request('https://browser/browser/session-status', {
      headers: sessionHeaders({
        account: selfHostOwnerAccount,
        id: 'a'.repeat(64),
        expiresAt: Date.now() + 60_000,
        keyFingerprint: initialFp,
      }),
    }),
  );
  assert.equal(oldStatus.status, 401);

  const newStatus = await bridgeRotated.fetch(
    new Request('https://browser/browser/session-status', {
      headers: sessionHeaders({
        account: selfHostOwnerAccount,
        id: 'b'.repeat(64),
        expiresAt: Date.now() + 60_000,
        keyFingerprint: rotatedFp,
      }),
    }),
  );
  assert.equal(newStatus.status, 204);
});

void it('prepares self-host wrangler.json and preserves/rotates canonical access keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ventrilo-self-host-'));
  try {
    const first = await prepareSelfHost({
      origin: 'https://mcp.selfhost.example',
      outDir: dir,
      skipExtension: true,
    });
    assert.equal(first.rotated, true);
    assert.ok(first.accessKey);
    assert.equal(parseAccessKey(first.accessKey), first.accessKey);
    assert.ok(first.accessKeyPath);
    if (process.platform !== 'win32') {
      const mode = (await stat(first.accessKeyPath)).mode & 0o777;
      assert.equal(mode, 0o600);
    }
    const config = z
      .object({
        name: z.string(),
        vars: z.object({
          AUTH_MODE: z.literal('access-key'),
          MCP_ORIGIN: z.literal('https://mcp.selfhost.example'),
          EXTENSION_ORIGIN: z
            .string()
            .regex(/^chrome-extension:\/\/[a-p]{32}$/u),
        }),
      })
      .parse(JSON.parse(await readFile(first.configPath, 'utf8')));
    assert.equal(config.name, 'ventrilo-browser-control');
    assert.equal(
      config.vars.EXTENSION_ORIGIN,
      `chrome-extension://${first.extensionId}`,
    );

    // Second run preserves existing key.
    const second = await prepareSelfHost({
      origin: 'https://mcp.selfhost.example',
      outDir: dir,
      skipExtension: true,
    });
    assert.equal(second.rotated, false);
    assert.equal(second.accessKey, first.accessKey);

    // Explicit --rotate-key generates a fresh key.
    const third = await prepareSelfHost({
      origin: 'https://mcp.selfhost.example',
      outDir: dir,
      rotateKey: true,
      skipExtension: true,
    });
    assert.equal(third.rotated, true);
    assert.notEqual(third.accessKey, first.accessKey);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
