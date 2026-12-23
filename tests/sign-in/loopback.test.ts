import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { it, type TestContext } from 'node:test';
import vm from 'node:vm';

import type { DurableObjectNamespace } from '@cloudflare/workers-types/index.ts';
import { z } from 'zod';

import {
  accessKeyFingerprint,
  generateAccessKey,
  localLoopbackOrigin,
  resolveAuthConfig,
  selfHostOwnerAccount,
  verifyLoopbackServerProof,
} from '../../src/sign-in/access-key.ts';
import type {
  SignInEnvironment,
  SignInHandlers,
} from '../../src/sign-in/index.ts';
import {
  localCliInternalMessageSchema,
  parseLocalCliActionOutcome,
  type LocalCliActionOutcome,
  type LocalCliStatus,
} from '../../src/sign-in/local-cli-contracts.ts';
import {
  createHostedAutoEnable,
  hostedAutoEnableStorageKey,
} from '../../src/sign-in/local-cli-page.ts';
import {
  mountLocalCliControls,
  wireCopyCommands,
} from '../../src/sign-in/local-cli-ui.ts';
import {
  accountSessionsKey,
  createSession,
  maxSessionsPerAccount,
  readSession,
} from '../../src/sign-in/session.ts';
import {
  accessKeySignInPath,
  consumeLoopbackPairingCode,
  createSignIn,
  localCliPath,
  loopbackPairPath,
  loopbackVerifyServerPath,
  mintLoopbackPairingCode,
} from './load-sign-in.ts';

const loopbackUrl = new URL(localLoopbackOrigin);
const extensionOrigin = `chrome-extension://${'c'.repeat(32)}`;
const pairResponseSchema = z.object({
  code: z.string().min(32),
  expiresAt: z.int().positive(),
  url: z.url(),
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

function createMemoryKv(): SignInEnvironment['OAUTH_KV'] & {
  get(keys: string[]): Promise<Map<string, string | null>>;
} {
  const values = new Map<string, string>();
  function get(key: string): Promise<string | null>;
  function get(keys: string[]): Promise<Map<string, string | null>>;
  function get(
    input: string | string[],
  ): Promise<string | null | Map<string, string | null>> {
    if (Array.isArray(input)) {
      return Promise.resolve(
        new Map(input.map((key) => [key, values.get(key) ?? null])),
      );
    }
    return Promise.resolve(values.get(input) ?? null);
  }
  return {
    get,
    put(key: string, value: string): Promise<void> {
      values.set(key, value);
      return Promise.resolve();
    },
    delete(key: string): Promise<void> {
      values.delete(key);
      return Promise.resolve();
    },
    list(): Promise<{
      readonly keys: readonly { readonly name: string }[];
      readonly list_complete: boolean;
    }> {
      return Promise.resolve({ keys: [], list_complete: true });
    },
  };
}

function createStubNamespace(
  t: TestContext,
  seenFingerprints?: string[],
): DurableObjectNamespace {
  const id = { toString: () => 'owner', equals: () => true };
  return {
    idFromName: unavailable,
    newUniqueId: unavailable,
    idFromString: unavailable,
    jurisdiction: unavailable,
    get: unavailable,
    getByName() {
      const stub = { id, connect: unavailable, fetch: unavailable };
      t.mock.method(
        stub,
        'fetch',
        (input: RequestInfo | URL, init?: RequestInit) => {
          let rawUrl: string;
          if (typeof input === 'string') rawUrl = input;
          else if (input instanceof URL) rawUrl = input.href;
          else rawUrl = input.url;
          const headers = new Headers(
            input instanceof Request ? input.headers : init?.headers,
          );
          const fp = headers.get('X-Ventrilo-Key-Fingerprint');
          if (fp !== null && seenFingerprints !== undefined)
            seenFingerprints.push(fp);
          const url = new URL(rawUrl);
          if (url.pathname === '/account/deletion-status')
            return Promise.resolve(
              Response.json({ deleting: false, deleted: false }),
            );
          if (url.pathname.endsWith('/monitor/page-exclusions'))
            return Promise.resolve(
              Response.json({
                revision: 0,
                rules: [],
              }),
            );
          return Promise.resolve(new Response(null, { status: 204 }));
        },
      );
      return stub;
    },
  };
}

async function loadMainModule() {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'cloudflare:workers')
        return {
          shortCircuit: true,
          url: 'data:text/javascript,export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class DurableObject {}',
        };
      if (
        specifier.endsWith('.txt') ||
        specifier.endsWith('.jpg') ||
        specifier.endsWith('.woff2') ||
        specifier.endsWith('.svg')
      )
        return {
          shortCircuit: true,
          url: 'data:text/javascript,export default "<html><head></head><body></body></html>"',
        };
      return nextResolve(specifier, context);
    },
  });
  try {
    const mod = await import('../../src/main.ts');
    return { worker: mod.default, AccountDeletion: mod.AccountDeletion };
  } finally {
    hooks.deregister();
  }
}

function createLoopbackSignInFixture(key: string) {
  const kv = createMemoryKv();
  const env: SignInEnvironment = {
    OAUTH_KV: kv,
    AUTH_MODE: 'access-key',
    SELF_HOST_ACCESS_KEY: key,
    EXTENSION_INSTALL: { unpacked: '~/.ventrilo/extension' },
    EXTENSION_ORIGIN: extensionOrigin,
  };
  const handlers: SignInHandlers<SignInEnvironment> = {
    accountIsDeleted: () => Promise.resolve(false),
    mcp: () => Promise.resolve(new Response('ok')),
    app: () => Promise.resolve(new Response('ok')),
    setupUsage: () => Promise.resolve(),
    retireBrowserSession: () => Promise.resolve(),
    authorizeBrowserSession: () => Promise.resolve(true),
    enrollBrowser: () => Promise.resolve(true),
    readRevokedApps: () => Promise.resolve([]),
    readAppGrantStates: () => Promise.resolve([]),
    recordAppGrantExchange: () => Promise.resolve('recorded'),
    hasConnectedAppGrant: () => Promise.resolve(false),
    allowAppGrant: () => Promise.resolve(true),
    appOnboardingReceipt: () => Promise.resolve(false),
    revokeAppGrant: () => Promise.resolve(true),
  };
  const signIn = createSignIn(handlers);
  const ctx = createExecutionContext();
  return {
    env,
    call: (request: Request, targetOrigin: URL = loopbackUrl) =>
      signIn(request, env, ctx, targetOrigin),
  };
}

void it('enforces single-use atomic consumption, 60-second expiry, and key-rotation invalidation on pairing codes', async () => {
  const key = generateAccessKey();
  const fp = accessKeyFingerprint(key);
  const { call } = createLoopbackSignInFixture(key);

  // Missing or wrong bearer fails.
  const unauth = await call(
    new Request(`${localLoopbackOrigin}${loopbackPairPath}`, {
      method: 'POST',
    }),
  );
  assert.equal(unauth.status, 401);

  const minted = await call(
    new Request(`${localLoopbackOrigin}${loopbackPairPath}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
    }),
  );
  assert.equal(minted.status, 200);
  assert.equal(minted.headers.get('X-Content-Type-Options'), 'nosniff');
  const pair = pairResponseSchema.parse(await minted.json());
  assert.ok(pair.url.startsWith(`${localLoopbackOrigin}/signin#code=`));

  // Two concurrent POSTs with the exact same pairing code succeed at most once.
  const [first, second] = await Promise.all([
    call(
      new Request(`${localLoopbackOrigin}${accessKeySignInPath}`, {
        method: 'POST',
        headers: {
          Origin: localLoopbackOrigin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ pairingCode: pair.code }),
      }),
    ),
    call(
      new Request(`${localLoopbackOrigin}${accessKeySignInPath}`, {
        method: 'POST',
        headers: {
          Origin: localLoopbackOrigin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ pairingCode: pair.code }),
      }),
    ),
  ]);
  const statuses = [first.status, second.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 401]);

  // Direct unit check for expiry (61s) and fingerprint mismatch after rotation.
  const store = createMemoryKv();
  const issuedAt = Date.UTC(2026, 10, 1, 12, 0, 0);
  const expired = await mintLoopbackPairingCode(store, fp, issuedAt);
  assert.equal(
    await consumeLoopbackPairingCode(
      store,
      expired.code,
      fp,
      issuedAt + 61_000,
    ),
    false,
  );

  const rotated = await mintLoopbackPairingCode(store, fp, issuedAt);
  assert.equal(
    await consumeLoopbackPairingCode(
      store,
      rotated.code,
      accessKeyFingerprint(generateAccessKey()),
      issuedAt + 1_000,
    ),
    false,
  );

  // 1,030 invalid pairing probes must not evict a legitimately claimed code from
  // the in-isolate single-use claim table even if KV delete propagation lags.
  const staleKv = createMemoryKv();
  staleKv.delete = () => Promise.resolve();
  const valid = await mintLoopbackPairingCode(staleKv, fp, issuedAt);
  assert.equal(
    await consumeLoopbackPairingCode(staleKv, valid.code, fp, issuedAt + 500),
    true,
  );
  await Promise.all(
    Array.from({ length: 1_030 }, (_, index) =>
      consumeLoopbackPairingCode(
        staleKv,
        `invalid-probe-${String(index).padStart(20, '0')}`,
        fp,
        issuedAt + 600,
      ),
    ),
  );
  assert.equal(
    await consumeLoopbackPairingCode(staleKv, valid.code, fp, issuedAt + 700),
    false,
  );
});

void it('lets a pairing link refresh a signed-in session too old to enroll Chrome', async () => {
  const key = generateAccessKey();
  const { call, env } = createLoopbackSignInFixture(key);
  const keyFingerprint = accessKeyFingerprint(key);
  const { cookie } = await createSession(env.OAUTH_KV, {
    account: selfHostOwnerAccount,
    email: null,
    keyFingerprint,
    authTime: Math.floor(Date.now() / 1000) - 301,
  });
  const headers = { Cookie: cookie.split(';')[0] ?? '' };
  const get = (path: string) =>
    call(new Request(localLoopbackOrigin + path, { headers }));
  assert.match(
    await (await get('/connect-browser')).text(),
    /name="accessKey"/u,
  );
  assert.equal((await get('/signin')).status, 302);

  // The browser keeps #code out of the HTTP request. Only a successful
  // redemption can make the current sign-in fresh enough to enroll.
  const page = await get('/signin?pair=1');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /data-loopback/u);
  assert.match(html, /Pair Chrome on this computer<\/h1>/u);
  assert.match(html, /Pair Chrome on this computer<\/button>/u);
  assert.ok(html.includes(`data-return-to="${localLoopbackOrigin}/setup"`));
  assert.doesNotMatch(html, /data-browser-connect/u);
  const { code } = await mintLoopbackPairingCode(env.OAUTH_KV, keyFingerprint);
  const redeemed = await call(
    new Request(localLoopbackOrigin + accessKeySignInPath, {
      method: 'POST',
      headers: {
        ...headers,
        Origin: localLoopbackOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ pairingCode: code }),
    }),
  );
  assert.equal(redeemed.status, 200);
  const fresh = redeemed.headers.get('Set-Cookie')?.split(';')[0];
  assert.ok(fresh);
  headers.Cookie = fresh;
  const connect = await (await get('/connect-browser')).text();
  assert.match(connect, /data-session-stamp="[a-f0-9]{64}"/u);
  assert.match(connect, /Connect this browser<\/button>/u);
  const paired = await get('/signin?pair=1');
  assert.equal(paired.status, 302);
  assert.equal(paired.headers.get('Location'), `${localLoopbackOrigin}/setup#`);
});

void it('reads #code= with ?code= fallback and strips the pairing code from browser history', async () => {
  const key = generateAccessKey();
  const { call } = createLoopbackSignInFixture(key);
  const scriptResponse = await call(
    new Request(`${localLoopbackOrigin}/signin/page.js`),
  );
  assert.equal(scriptResponse.status, 200);
  assert.equal(scriptResponse.headers.get('X-Content-Type-Options'), 'nosniff');
  const script = await scriptResponse.text();

  for (const [href, expectedCode, expectedHistory] of [
    [
      `${localLoopbackOrigin}/signin?pair=1#code=pair-code`,
      'pair-code',
      `${localLoopbackOrigin}/signin?pair=1`,
    ],
    [
      `${localLoopbackOrigin}/signin?return=%2Fmonitor%2F#code=frag-code-123&keep=1`,
      'frag-code-123',
      `${localLoopbackOrigin}/signin?return=%2Fmonitor%2F#keep=1`,
    ],
    [
      `${localLoopbackOrigin}/signin?code=query-code-456&return=%2Fsetup`,
      'query-code-456',
      `${localLoopbackOrigin}/signin?return=%2Fsetup`,
    ],
  ] as const) {
    const replaced: string[] = [];
    const posted: unknown[] = [];
    let redirected = '';
    const form = {
      dataset: { returnTo: `${localLoopbackOrigin}/setup`, sessionStamp: '' },
      hasAttribute: (name: string) => name === 'data-loopback',
      querySelectorAll: () => [{ disabled: true }],
      addEventListener: () => undefined,
    };
    const elements = new Map<string, object>([
      ['sign-in-page', form],
      ['status', { textContent: '' }],
      ['access-key', { value: '' }],
    ]);
    const run: unknown = vm.runInNewContext(`(async () => {\n${script}\n})()`, {
      URL,
      URLSearchParams,
      document: {
        getElementById: (id: string) => elements.get(id) ?? null,
        querySelector: () => null,
      },
      location: {
        href,
        replace(next: URL) {
          redirected = next.href;
        },
      },
      history: {
        replaceState(_s: unknown, _t: string, nextUrl: string) {
          replaced.push(nextUrl);
        },
      },
      fetch(_path: string, init?: RequestInit) {
        assert.equal(typeof init?.body, 'string');
        posted.push(
          JSON.parse(typeof init?.body === 'string' ? init.body : 'null'),
        );
        return Promise.resolve(Response.json({ sessionStamp: 'a'.repeat(64) }));
      },
    });
    await Promise.resolve(run);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(replaced, [expectedHistory]);
    assert.deepEqual(posted, [{ pairingCode: expectedCode }]);
    assert.equal(redirected, `${localLoopbackOrigin}/setup`);
  }
});

void it('disables clientIdMetadataDocumentEnabled on loopback and never fetches remote client metadata', async () => {
  const key = generateAccessKey();
  const { call } = createLoopbackSignInFixture(key);

  const loopbackMeta = await call(
    new Request(
      `${localLoopbackOrigin}/.well-known/oauth-authorization-server`,
    ),
    loopbackUrl,
  );
  assert.equal(loopbackMeta.status, 200);
  const loopbackJson = z
    .object({
      client_id_metadata_document_supported: z.boolean().optional(),
    })
    .parse(await loopbackMeta.json());
  assert.notEqual(loopbackJson.client_id_metadata_document_supported, true);

  const originalFetch = globalThis.fetch;
  let outboundCalls = 0;
  globalThis.fetch = () => {
    outboundCalls += 1;
    return Promise.reject(new Error('Unexpected outbound fetch on loopback'));
  };
  try {
    const cimdAttempt = await call(
      new Request(
        `${localLoopbackOrigin}/authorize?${new URLSearchParams({
          response_type: 'code',
          client_id: 'https://attacker.example/client.json',
          redirect_uri: 'https://attacker.example/cb',
          code_challenge: 'a'.repeat(43),
          code_challenge_method: 'S256',
        }).toString()}`,
      ),
      loopbackUrl,
    );
    assert.equal(cimdAttempt.status, 400);
    assert.equal(outboundCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

void it('enforces loopback Host allowlist, rejects [::1] and non-canonical http, and serves openai-apps-challenge on any configured origin', async (t) => {
  const { worker } = await loadMainModule();
  const key = generateAccessKey();
  const kv = createMemoryKv();
  const ctx = createExecutionContext();
  const baseEnv = {
    OAUTH_KV: kv,
    AUTH_MODE: 'access-key',
    SELF_HOST_ACCESS_KEY: key,
    MCP_ORIGIN: localLoopbackOrigin,
    EXTENSION_INSTALL: { unpacked: '~/.ventrilo/extension' },
    EXTENSION_ORIGIN: extensionOrigin,
    BROWSER_BRIDGES: createStubNamespace(t),
  };

  // Foreign Host rejected with 403 on normal route and WS upgrade.
  for (const foreignHost of [
    'evil.example:47821',
    'localhost:47821',
    '[::1]:47821',
    '127.0.0.1:47822',
  ]) {
    const blocked = await worker.fetch(
      new Request(`${localLoopbackOrigin}/signin`, {
        headers: { Host: foreignHost },
      }),
      baseEnv,
      ctx,
    );
    assert.equal(blocked.status, 403, `Expected 403 for Host ${foreignHost}`);
  }
  const blockedWs = await worker.fetch(
    new Request(`${localLoopbackOrigin}/browser/ws`, {
      headers: { Host: 'evil.example:47821', Upgrade: 'websocket' },
    }),
    baseEnv,
    ctx,
  );
  assert.equal(blockedWs.status, 403);

  // Valid Host passes on loopback.
  const allowed = await worker.fetch(
    new Request(`${localLoopbackOrigin}/signin`, {
      headers: { Host: '127.0.0.1:47821' },
    }),
    baseEnv,
    ctx,
  );
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('X-Content-Type-Options'), 'nosniff');
  const html = await allowed.text();
  assert.ok(
    html.includes('npx -y @ventrilo-ai/browser-control pair --no-open'),
  );

  // Loopback HTTP responses must not emit HSTS.
  assert.equal(allowed.headers.get('Strict-Transport-Security'), null);

  // Reject [::1], localhost, non-canonical port, and other http origins in MCP_ORIGIN.
  for (const badOrigin of [
    'http://[::1]:47821',
    'http://localhost:47821',
    'http://127.0.0.1:47822',
    'http://mcp.example.com',
  ]) {
    assert.throws(
      worker.fetch.bind(
        worker,
        new Request(`${badOrigin}/signin`, {
          headers: { Host: new URL(badOrigin).host },
        }),
        { ...baseEnv, MCP_ORIGIN: badOrigin },
        ctx,
      ),
      /MCP_ORIGIN/u,
    );
  }

  // OpenAI apps challenge is driven by OPENAI_APPS_CHALLENGE on any configured origin,
  // emits non-preload HSTS on https:, and rejects non-canonical workers.dev or mismatched Host.
  const customHttpsEnv = {
    ...baseEnv,
    MCP_ORIGIN: 'https://mcp.custom.example',
    OPENAI_APPS_CHALLENGE: 'challenge-token-123',
  };
  const challenge = await worker.fetch(
    new Request(
      'https://mcp.custom.example/.well-known/openai-apps-challenge',
      {
        headers: { Host: 'mcp.custom.example' },
      },
    ),
    customHttpsEnv,
    ctx,
  );
  assert.equal(challenge.status, 200);
  assert.equal(await challenge.text(), 'challenge-token-123');
  assert.equal(
    challenge.headers.get('Strict-Transport-Security'),
    'max-age=31536000',
  );

  // RFC 9110 default `:443` port on HTTPS Host header (any case) is normalized and accepted.
  const challengeWithDefaultPort = await worker.fetch(
    new Request(
      'https://mcp.custom.example/.well-known/openai-apps-challenge',
      {
        headers: { Host: 'MCP.CUSTOM.EXAMPLE:443' },
      },
    ),
    customHttpsEnv,
    ctx,
  );
  assert.equal(challengeWithDefaultPort.status, 200);

  // Reject foreign Host, omitted Host, non-default HTTPS port, and unopted loopback HTTP against HTTPS MCP_ORIGIN.
  for (const [badUrl, badHeaders] of [
    ['https://mcp.custom.example/signin', {}],
    ['https://mcp.custom.example/signin', { Host: 'mcp.custom.example:8443' }],
    [
      'https://ventrilo.demo.workers.dev/signin',
      { Host: 'ventrilo.demo.workers.dev' },
    ],
    [
      'https://ventrilo.demo.workers.dev/health',
      { Host: 'ventrilo.demo.workers.dev' },
    ],
    [
      'https://mcp.custom.example/signin',
      { Host: 'ventrilo.demo.workers.dev' },
    ],
    ['http://127.0.0.1:8787/signin', { Host: '127.0.0.1:8787' }],
    ['http://127.0.0.1:8787/health', { Host: '127.0.0.1:8787' }],
    ['http://localhost:8787/signin', { Host: 'localhost:8787' }],
    ['http://127.0.0.1:8787/signin', { Host: 'evil.example' }],
  ] as const) {
    const blockedHttps = await worker.fetch(
      new Request(badUrl, { headers: badHeaders }),
      customHttpsEnv,
      ctx,
    );
    assert.equal(blockedHttps.status, 403, badUrl);
    assert.equal(blockedHttps.headers.get('X-Content-Type-Options'), 'nosniff');
  }

  // Only when DEV_ALLOW_LOOPBACK_HOST is explicitly set (by `pnpm dev`) may matching-Host loopback HTTP run against a remote HTTPS MCP_ORIGIN.
  const localDevEnv = { ...customHttpsEnv, DEV_ALLOW_LOOPBACK_HOST: '1' };
  const localDevSignIn = await worker.fetch(
    new Request('http://127.0.0.1:8787/signin', {
      headers: { Host: '127.0.0.1:8787' },
    }),
    localDevEnv,
    ctx,
  );
  assert.equal(localDevSignIn.status, 200);
  assert.equal(localDevSignIn.headers.get('Strict-Transport-Security'), null);

  // Even with DEV_ALLOW_LOOPBACK_HOST, missing or mismatched Host is rejected.
  for (const badHeaders of [{}, { Host: 'localhost:8787' }] as const) {
    const blockedDev = await worker.fetch(
      new Request('http://127.0.0.1:8787/signin', { headers: badHeaders }),
      localDevEnv,
      ctx,
    );
    assert.equal(blockedDev.status, 403);
  }

  // Loopback Monitor HTML emits ws:// CSP, disables usage analytics when POSTHOG_PROJECT_TOKEN is absent,
  // and HTML-escapes ACCOUNT_DELETION_URL in its meta tag.
  const login = await worker.fetch(
    new Request(`${localLoopbackOrigin}${accessKeySignInPath}`, {
      method: 'POST',
      headers: {
        Host: '127.0.0.1:47821',
        Origin: localLoopbackOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ accessKey: key }),
    }),
    baseEnv,
    ctx,
  );
  assert.equal(login.status, 200);
  assert.equal(login.headers.get('X-Content-Type-Options'), 'nosniff');
  const cookie = login.headers.get('Set-Cookie')?.split(';')[0];
  assert.ok(cookie);
  const monitor = await worker.fetch(
    new Request(`${localLoopbackOrigin}/monitor/`, {
      headers: { Host: '127.0.0.1:47821', Cookie: cookie },
    }),
    {
      ...baseEnv,
      ACCOUNT_DELETION_URL: "https://chat.ventrilo.ai/delete'&x",
    },
    ctx,
  );
  assert.equal(monitor.status, 200);
  const monitorCsp = monitor.headers.get('Content-Security-Policy') ?? '';
  assert.match(monitorCsp, /connect-src 'self' ws:\/\/127\.0\.0\.1:47821;/u);
  const monitorBody = await monitor.text();
  assert.match(
    monitorBody,
    /<meta name="ventrilo-usage-analytics" content="disabled">/u,
  );
  assert.ok(
    monitorBody.includes(
      '<meta name="ventrilo-account-deletion" content="https://chat.ventrilo.ai/delete&#39;&#38;x">',
    ),
  );

  // /health reports ok with zero secrets leaked, and 503 when auth is misconfigured.
  const healthOk = await worker.fetch(
    new Request(`${localLoopbackOrigin}/health`, {
      headers: { Host: '127.0.0.1:47821' },
    }),
    baseEnv,
    ctx,
  );
  assert.equal(healthOk.status, 200);
  const healthJson = z
    .object({
      status: z.literal('ok'),
      authMode: z.literal('access-key'),
      analytics: z.literal('disabled'),
      checks: z.object({
        authConfig: z.object({ ok: z.literal(true) }),
        bridgeRoutingSecret: z.object({ ok: z.literal(true) }),
        oauthKv: z.object({ ok: z.literal(true) }),
        accountBridge: z.object({ ok: z.literal(true) }),
        extensionOrigin: z.object({ ok: z.literal(true) }),
      }),
    })
    .parse(await healthOk.json());
  assert.equal(healthJson.status, 'ok');

  // Firebase mode /health degrades to 503 when BRIDGE_ROUTING_SECRET is missing and passes when set.
  const firebaseBaseEnv = {
    ...customHttpsEnv,
    AUTH_MODE: 'firebase',
    SELF_HOST_ACCESS_KEY: undefined,
    FIREBASE_PROJECT_ID: 'proj',
    FIREBASE_API_KEY: 'key',
    FIREBASE_AUTH_DOMAIN: 'auth.example.com',
  };
  const firebaseNoSecret = await worker.fetch(
    new Request('https://mcp.custom.example/health', {
      headers: { Host: 'mcp.custom.example' },
    }),
    firebaseBaseEnv,
    ctx,
  );
  assert.equal(firebaseNoSecret.status, 503);
  const firebaseWithSecret = await worker.fetch(
    new Request('https://mcp.custom.example/health', {
      headers: { Host: 'mcp.custom.example' },
    }),
    {
      ...firebaseBaseEnv,
      BRIDGE_ROUTING_SECRET: 's'.repeat(40),
    },
    ctx,
  );
  assert.equal(firebaseWithSecret.status, 200);

  // Monitor HTTP routes forward X-Ventrilo-Key-Fingerprint so AccountBridge accepts access-key sessions.
  const seenHeaders: string[] = [];
  const exclusions = await worker.fetch(
    new Request(`${localLoopbackOrigin}/monitor/page-exclusions`, {
      headers: { Host: '127.0.0.1:47821', Cookie: cookie },
    }),
    {
      ...baseEnv,
      BROWSER_BRIDGES: createStubNamespace(t, seenHeaders),
    },
    ctx,
  );
  assert.equal(exclusions.status, 200);
  assert.deepEqual(seenHeaders, [accessKeyFingerprint(key)]);

  // /health reports ok on local dev 127.0.0.1 when DEV_ALLOW_LOOPBACK_HOST is enabled and Host matches.
  const localDevHealth = await worker.fetch(
    new Request('http://127.0.0.1:8787/health', {
      headers: { Host: '127.0.0.1:8787' },
    }),
    localDevEnv,
    ctx,
  );
  assert.equal(localDevHealth.status, 200);

  const healthDegraded = await worker.fetch(
    new Request(`${localLoopbackOrigin}/health`, {
      headers: { Host: '127.0.0.1:47821' },
    }),
    { ...baseEnv, SELF_HOST_ACCESS_KEY: 'weak' },
    ctx,
  );
  assert.equal(healthDegraded.status, 503);
});

void it('AccountDeletion enforces Firebase auth mode and erases FeedbackInbox before KV credential cleanup', async (t) => {
  const { AccountDeletion } = await loadMainModule();
  const ctx = createExecutionContext();
  const order: string[] = [];
  const kvFailing = createMemoryKv();
  kvFailing.list = () => {
    order.push('kv.list');
    return Promise.reject(new Error('KV unavailable'));
  };
  const bridgeId = { toString: () => 'account-a', equals: () => false };
  const bridges: DurableObjectNamespace = {
    idFromName: unavailable,
    newUniqueId: unavailable,
    idFromString: unavailable,
    jurisdiction: unavailable,
    get: unavailable,
    getByName() {
      const stub = { id: bridgeId, connect: unavailable, fetch: unavailable };
      t.mock.method(stub, 'fetch', (input: string) => {
        order.push(`bridge:${new URL(input).pathname}`);
        if (input.endsWith('/account/erase'))
          return Promise.resolve(Response.json({ deleted: true }));
        return Promise.resolve(Response.json({ revision: 0, position: null }));
      });
      return stub;
    },
  };
  type DeletionEnv = ConstructorParameters<typeof AccountDeletion>[1];
  const feedback: NonNullable<DeletionEnv['FEEDBACK_INBOX']> = {
    idFromName: unavailable,
    newUniqueId: unavailable,
    idFromString: unavailable,
    jurisdiction: unavailable,
    get: unavailable,
    getByName: unavailable,
  };
  t.mock.method(feedback, 'getByName', () => ({
    erase(userID: string) {
      order.push(`feedback.erase:${userID}`);
      return Promise.resolve();
    },
  }));
  const baseEnv: DeletionEnv = {
    AUTH_MODE: 'firebase',
    FIREBASE_PROJECT_ID: 'demo-project',
    FIREBASE_API_KEY: 'fixture-key',
    FIREBASE_AUTH_DOMAIN: 'auth.example.com',
    MCP_ORIGIN: 'https://mcp.example.com',
    EXTENSION_INSTALL: { unpacked: 'dist/extension' },
    EXTENSION_ORIGIN: extensionOrigin,
    OAUTH_KV: kvFailing,
    BROWSER_BRIDGES: bridges,
    FEEDBACK_INBOX: feedback,
  };

  // Rejects access-key mode with 503 even when FIREBASE_PROJECT_ID is also present.
  const accessKeyDeletion = new AccountDeletion(ctx, {
    ...baseEnv,
    AUTH_MODE: 'access-key',
    FIREBASE_PROJECT_ID: 'leftover-project',
  });
  const rejected = await accessKeyDeletion.fetch(
    new Request('https://account-deletion/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userID: 'account-a',
        firebaseProjectId: 'leftover-project',
      }),
    }),
  );
  assert.equal(rejected.status, 503);

  // Erases FeedbackInbox immediately after eraseAccountData even if KV credential cleanup fails.
  const firebaseDeletion = new AccountDeletion(ctx, baseEnv);
  await assert.rejects(
    firebaseDeletion.fetch(
      new Request('https://account-deletion/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userID: 'account-a',
          firebaseProjectId: 'demo-project',
        }),
      }),
    ),
    /KV unavailable/u,
  );
  assert.equal(order[0], 'bridge:/account/erase');
  assert.equal(order[1], 'feedback.erase:account-a');
});

void it('rejects malformed FIREBASE_AUTH_DOMAIN values that could inject CSP directives', () => {
  for (const badDomain of [
    "auth.example.com; script-src 'unsafe-inline'",
    'auth.example.com evil.example',
    'https://auth.example.com',
    'auth.example.com/path',
    'auth.example.com:443',
    'localhost',
    '-bad.example.com',
    ' auth.example.com ',
    '\u212A.example.com',
    '\u017F.example.com',
  ]) {
    const config = resolveAuthConfig({
      AUTH_MODE: 'firebase',
      FIREBASE_PROJECT_ID: 'proj',
      FIREBASE_API_KEY: 'key',
      FIREBASE_AUTH_DOMAIN: badDomain,
    });
    assert.equal(config.mode, 'invalid', badDomain);
  }
  for (const goodDomain of [
    'demo-app.firebaseapp.com',
    'Demo-App.FirebaseApp.COM',
  ]) {
    const ok = resolveAuthConfig({
      AUTH_MODE: 'firebase',
      FIREBASE_PROJECT_ID: 'proj',
      FIREBASE_API_KEY: 'key',
      FIREBASE_AUTH_DOMAIN: goodDomain,
    });
    assert.equal(ok.mode, 'firebase', goodDomain);
  }
});

void it('serves HMAC-SHA256 loopback server verification at POST /signin/verify-server and rejects cross-site or non-loopback requests', async () => {
  const key = generateAccessKey();
  const { call } = createLoopbackSignInFixture(key);
  const nonce = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';

  const ok = await call(
    new Request(`${localLoopbackOrigin}${loopbackVerifyServerPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce }),
    }),
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Cache-Control'), 'no-store');
  assert.equal(ok.headers.get('X-Content-Type-Options'), 'nosniff');
  const body = z
    .object({ v: z.literal(1), proof: z.string().regex(/^[0-9a-f]{64}$/u) })
    .parse(await ok.json());
  assert.equal(
    verifyLoopbackServerProof(key, nonce, body.proof, localLoopbackOrigin),
    true,
  );
  assert.equal(
    verifyLoopbackServerProof(
      generateAccessKey(),
      nonce,
      body.proof,
      localLoopbackOrigin,
    ),
    false,
  );

  // Rejects non-loopback origin (404), GET (405), foreign Origin (403), cross-site Sec-Fetch-Site (403), and bad nonce (400).
  const nonLoopback = await call(
    new Request(`https://self-host.example${loopbackVerifyServerPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce }),
    }),
    new URL('https://self-host.example'),
  );
  assert.equal(nonLoopback.status, 404);

  const wrongMethod = await call(
    new Request(`${localLoopbackOrigin}${loopbackVerifyServerPath}`, {
      method: 'GET',
    }),
  );
  assert.equal(wrongMethod.status, 405);

  const foreignOrigin = await call(
    new Request(`${localLoopbackOrigin}${loopbackVerifyServerPath}`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ nonce }),
    }),
  );
  assert.equal(foreignOrigin.status, 403);

  const crossSite = await call(
    new Request(`${localLoopbackOrigin}${loopbackVerifyServerPath}`, {
      method: 'POST',
      headers: {
        'Sec-Fetch-Site': 'cross-site',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ nonce }),
    }),
  );
  assert.equal(crossSite.status, 403);

  const badNonce = await call(
    new Request(`${localLoopbackOrigin}${loopbackVerifyServerPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: 'too-short' }),
    }),
  );
  assert.equal(badNonce.status, 400);
});

void it('serves the no-login /local-cli enablement page and script without cookies or sign-in', async (t) => {
  const { worker } = await loadMainModule();
  type WorkerEnv = Parameters<typeof worker.fetch>[1];
  const env: WorkerEnv = {
    OAUTH_KV: createMemoryKv(),
    BROWSER_BRIDGES: createStubNamespace(t),
    AUTH_MODE: 'firebase',
    FIREBASE_PROJECT_ID: 'demo',
    FIREBASE_API_KEY: 'key',
    FIREBASE_AUTH_DOMAIN: 'demo.firebaseapp.com',
    EXTENSION_INSTALL: {
      store: 'https://chromewebstore.google.com/detail/ventrilo/fixture',
    },
    EXTENSION_ORIGIN: extensionOrigin,
    MCP_ORIGIN: 'https://mcp.ventrilo.ai',
  };
  const ctx = createExecutionContext();

  const hostHeaders = { Host: 'mcp.ventrilo.ai' };
  const missingHostRejected = await worker.fetch(
    new Request(`https://mcp.ventrilo.ai${localCliPath}`),
    env,
    ctx,
  );
  assert.equal(missingHostRejected.status, 403);

  const htmlRes = await worker.fetch(
    new Request(`https://mcp.ventrilo.ai${localCliPath}`, {
      headers: hostHeaders,
    }),
    env,
    ctx,
  );
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers.get('X-Frame-Options'), 'DENY');
  assert.equal(htmlRes.headers.get('Cache-Control'), 'no-store');
  assert.equal(
    htmlRes.headers.get('Strict-Transport-Security'),
    'max-age=31536000',
  );
  assert.match(
    htmlRes.headers.get('Content-Security-Policy') ?? '',
    /frame-ancestors 'none'/u,
  );
  const html = await htmlRes.text();
  assert.match(html, /Local CLI access/u);
  assert.match(html, /No debugger notice/u);
  assert.match(html, /Use Stop in a tab/u);
  assert.doesNotMatch(html, /Replay steps with Monitor/u);
  assert.match(html, /\/assets\/local-cli-monitor-preview\.jpg/u);
  assert.match(html, /\/assets\/art-page-light\.jpg/u);
  assert.doesNotMatch(html, /\/assets\/hero-bg\.jpg/u);
  assert.doesNotMatch(html, /Continue with Google|Continue with ChatGPT/u);
  assert.match(
    html,
    new RegExp(
      `<meta name="ventrilo-extension-id" content="${'c'.repeat(32)}">`,
      'u',
    ),
  );
  assert.match(html, /src="\/local-cli\/page\.js"/u);
  assert.match(
    html,
    /<p id="local-cli-error" class="cli-error" role="alert"><\/p>/u,
  );
  // Live regions must sit outside #local-cli-controls so they remain mounted when controls are hidden.
  assert.match(
    html,
    /<\/div>\s*<\/div>\s*<p id="local-cli-feedback" class="cli-feedback" role="status"><\/p>\s*<p id="local-cli-error" class="cli-error" role="alert"><\/p>/u,
  );

  // Verify extension fallback page & CSS keep live regions outside #local-cli-controls,
  // apply Forced Colors transparent borders, and use 100dvh.
  const [extHtml, sharedCss, extCss] = await Promise.all([
    readFile('extension/local-cli.html', 'utf8'),
    readFile('ui/local-cli.css', 'utf8'),
    readFile('extension/local-cli.css', 'utf8'),
  ]);
  for (const markup of [html, extHtml]) {
    assert.match(markup, /id="local-cli-next" hidden/u);
    assert.match(markup, /id="local-cli-check-profile"/u);
    assert.match(markup, /id="local-cli-next-title"/u);
    assert.match(markup, /<code id="local-cli-command"><\/code>/u);
    assert.match(markup, /command="--copy"\s+commandfor="local-cli-command"/u);
  }
  assert.match(
    extHtml,
    /<\/div>\s*<\/div>\s*<p id="local-cli-feedback" class="cli-feedback" role="status"><\/p>\s*<p id="local-cli-error" class="cli-error" role="alert"><\/p>/u,
  );
  assert.doesNotMatch(sharedCss, /\.cli-error:empty\s*\{[^}]*display:\s*none/u);
  assert.match(
    sharedCss,
    /\.cli-badge\s*\{[^}]*border:\s*1px solid transparent/u,
  );
  assert.match(
    sharedCss,
    /\.copy-tip\s*\{[^}]*border:\s*1px solid transparent/u,
  );
  assert.match(
    sharedCss,
    /\.cli-error\s*\{[^}]*border:\s*1px solid transparent/u,
  );
  assert.match(extCss, /min-height:\s*100dvh/u);

  // Unpacked extension install branch renders escaped directory path instead of store link.
  const unpackedEnv: WorkerEnv = {
    ...env,
    EXTENSION_INSTALL: { unpacked: '/tmp/dev<ext>&"path"' },
  };
  const unpackedRes = await worker.fetch(
    new Request(`https://mcp.ventrilo.ai${localCliPath}`, {
      headers: hostHeaders,
    }),
    unpackedEnv,
    ctx,
  );
  assert.equal(unpackedRes.status, 200);
  const unpackedHtml = await unpackedRes.text();
  assert.match(
    unpackedHtml,
    /Load the unpacked extension from <code>\/tmp\/dev&#60;ext&#62;&#38;&#34;path&#34;<\/code>/u,
  );
  assert.doesNotMatch(unpackedHtml, /<ext>/u);
  assert.doesNotMatch(unpackedHtml, /Add to Chrome/u);

  const scriptRes = await worker.fetch(
    new Request(`https://mcp.ventrilo.ai${localCliPath}/page.js`, {
      headers: hostHeaders,
    }),
    env,
    ctx,
  );
  assert.equal(scriptRes.status, 200);
  assert.match(
    scriptRes.headers.get('Content-Type') ?? '',
    /text\/javascript/u,
  );

  const postHtmlRejected = await worker.fetch(
    new Request(`https://mcp.ventrilo.ai${localCliPath}`, {
      method: 'POST',
      headers: hostHeaders,
    }),
    env,
    ctx,
  );
  assert.equal(postHtmlRejected.status, 405);

  const postScriptRejected = await worker.fetch(
    new Request(`https://mcp.ventrilo.ai${localCliPath}/page.js`, {
      method: 'POST',
      headers: hostHeaders,
    }),
    env,
    ctx,
  );
  assert.equal(postScriptRejected.status, 405);
});

class MockDomElement {
  hidden = false;
  textContent = '';
  innerText = '';
  nextElementSibling: MockDomElement | null = null;
  parentElement: MockDomElement | null = null;
  readonly dataset: Record<string, string> = {};
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, ((event?: unknown) => void)[]>();

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  getBoundingClientRect(): {
    readonly top: number;
    readonly left: number;
    readonly width: number;
    readonly height: number;
  } {
    return { top: 0, left: 0, width: 0, height: 0 };
  }

  closest(selector: string): MockDomButtonElement | null {
    if (selector !== 'button[command="--copy"]') return null;
    if (
      this instanceof MockDomButtonElement &&
      this.getAttribute('command') === '--copy'
    ) {
      return this;
    }
    let node: MockDomElement | null = this.parentElement;
    while (node !== null) {
      if (
        node instanceof MockDomButtonElement &&
        node.getAttribute('command') === '--copy'
      ) {
        return node;
      }
      node = node.parentElement;
    }
    return null;
  }

  addEventListener(type: string, handler: (event?: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  dispatch(type: string, event?: unknown): void {
    for (const handler of this.listeners.get(type) ?? []) handler(event);
  }
}

class MockDomHTMLElement extends MockDomElement {}

class MockDomButtonElement extends MockDomHTMLElement {
  disabled = false;
}

interface InstalledLocalCliDom {
  readonly elements: Map<string, MockDomElement>;
  readonly docListeners: Map<
    string,
    {
      readonly handler: (event?: unknown) => void;
      readonly capture: boolean;
    }[]
  >;
  readonly winListeners: Map<string, ((event?: unknown) => void)[]>;
  readonly flushFrames: () => void;
  readonly clipboardWrites: string[];
  readonly setClipboardError: (error: Error | null) => void;
}

function installLocalCliDom(
  t: TestContext,
  options: {
    readonly hosted?: boolean;
    readonly hasCommandEvent?: boolean;
  } = {},
): InstalledLocalCliDom {
  const hosted = options.hosted ?? true;
  const hasCommandEvent = options.hasCommandEvent ?? true;

  const controls = new MockDomHTMLElement();
  controls.hidden = hosted;
  const install = new MockDomHTMLElement();
  install.hidden = true;
  const badge = new MockDomHTMLElement();
  badge.textContent = hosted ? 'Disabled' : 'Checking';
  const summary = new MockDomHTMLElement();
  summary.textContent = hosted ? '' : 'Checking Chrome permission state…';

  const elements = new Map<string, MockDomElement>([
    ['local-cli-controls', controls],
    ['local-cli-badge', badge],
    ['local-cli-summary', summary],
    ['local-cli-next', new MockDomHTMLElement()],
    ['local-cli-next-title', new MockDomHTMLElement()],
    ['local-cli-check-profile', new MockDomHTMLElement()],
    ['local-cli-command', new MockDomHTMLElement()],
    ['local-cli-enable', new MockDomButtonElement()],
    ['local-cli-resume', new MockDomButtonElement()],
    ['local-cli-disable', new MockDomButtonElement()],
    ['local-cli-feedback', new MockDomHTMLElement()],
    ['local-cli-error', new MockDomHTMLElement()],
  ]);
  if (hosted) {
    elements.set('local-cli-checking', new MockDomHTMLElement());
    elements.set('local-cli-install', install);
  }

  const docListeners = new Map<
    string,
    { readonly handler: (event?: unknown) => void; readonly capture: boolean }[]
  >();
  const winListeners = new Map<string, ((event?: unknown) => void)[]>();
  const rafQueue: (() => void)[] = [];
  const clipboardWrites: string[] = [];
  let clipboardError: Error | null = null;

  const mockDoc = {
    visibilityState: 'visible',
    getElementById: (id: string) => elements.get(id) ?? null,
    addEventListener(
      type: string,
      handler: (event?: unknown) => void,
      capture = false,
    ) {
      const list = docListeners.get(type) ?? [];
      list.push({ handler, capture });
      docListeners.set(type, list);
    },
  };
  const mockWin = {
    ...(hasCommandEvent ? { CommandEvent: () => undefined } : {}),
    setTimeout: (fn: () => void, ms: number) => globalThis.setTimeout(fn, ms),
    addEventListener(type: string, handler: (event?: unknown) => void) {
      const list = winListeners.get(type) ?? [];
      list.push(handler);
      winListeners.set(type, list);
    },
  };
  const mockNavigator = {
    clipboard: {
      writeText: (text: string) => {
        if (clipboardError !== null) return Promise.reject(clipboardError);
        clipboardWrites.push(text);
        return Promise.resolve();
      },
    },
  };
  const mockRaf = (cb: () => void): number => {
    rafQueue.push(cb);
    return rafQueue.length;
  };

  const prevDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of [
    ['document', mockDoc],
    ['window', mockWin],
    ['navigator', mockNavigator],
    ['requestAnimationFrame', mockRaf],
    ['Element', MockDomElement],
    ['HTMLElement', MockDomHTMLElement],
    ['HTMLButtonElement', MockDomButtonElement],
  ] as const) {
    prevDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  t.after(() => {
    for (const [key, desc] of prevDescriptors) {
      if (desc === undefined) Reflect.deleteProperty(globalThis, key);
      else Object.defineProperty(globalThis, key, desc);
    }
  });

  return {
    elements,
    docListeners,
    winListeners,
    flushFrames: () => {
      while (rafQueue.length > 0) rafQueue.shift()?.();
    },
    clipboardWrites,
    setClipboardError: (error) => {
      clipboardError = error;
    },
  };
}

async function flushUiMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

const fixtureLocalCliCopy = {
  disabledSummary: 'Off',
  stoppedSummary: 'Stopped',
  connectedSummary: 'Connected',
  waitingSummary: 'Waiting',
  enabledWithoutHostAnnouncement: 'Enabled',
  missingResponseError: 'No extension reply.',
};

void it('preserves /local-cli action errors across refresh, handles initial load rejections, busy guards, stopped/required states, and repeat-error dedup', async (t) => {
  // 1. Contract parsing: additive internal fields and unrecognized non-undefined outcomes.
  assert.deepEqual(
    localCliInternalMessageSchema.parse({
      type: 'local-cli-internal-sync',
      resume: true,
      clientVersion: '2.0',
    }),
    { type: 'local-cli-internal-sync', resume: true },
  );
  assert.equal(parseLocalCliActionOutcome(undefined), null);
  assert.deepEqual(parseLocalCliActionOutcome({ status: 'requires-restart' }), {
    status: 'failed',
    error:
      'The Ventrilo Chrome extension returned an unrecognized response. Refresh this page and try again.',
  });
  assert.deepEqual(
    parseLocalCliActionOutcome({
      status: 'policy-blocked',
      error: 'Blocked by enterprise policy.',
    }),
    { status: 'failed', error: 'Blocked by enterprise policy.' },
  );

  // 2. Hosted page initial loadStatus() rejection hides #local-cli-checking and surfaces error while #local-cli-controls stays hidden.
  const hostedRejectDom = installLocalCliDom(t, { hosted: true });
  mountLocalCliControls({
    loadStatus: () => Promise.reject(new Error('Extension bridge offline.')),
    onEnable: () => Promise.resolve(null),
    onResume: () => Promise.resolve(null),
    onDisable: () => Promise.resolve(null),
    copy: fixtureLocalCliCopy,
  });
  await flushUiMicrotasks();
  assert.equal(
    hostedRejectDom.elements.get('local-cli-checking')?.hidden,
    true,
  );
  assert.equal(
    hostedRejectDom.elements.get('local-cli-controls')?.hidden,
    true,
  );
  assert.equal(
    hostedRejectDom.elements.get('local-cli-error')?.textContent,
    'Extension bridge offline.',
  );

  // 3. Extension fallback page initial loadStatus() rejection clears "Checking" badge/summary and surfaces error.
  const extRejectDom = installLocalCliDom(t, { hosted: false });
  mountLocalCliControls({
    loadStatus: () => Promise.reject(new Error('Runtime unavailable.')),
    onEnable: () => Promise.resolve(null),
    onResume: () => Promise.resolve(null),
    onDisable: () => Promise.resolve(null),
    copy: fixtureLocalCliCopy,
  });
  await flushUiMicrotasks();
  assert.equal(
    extRejectDom.elements.get('local-cli-badge')?.textContent,
    'Unavailable',
  );
  assert.equal(
    extRejectDom.elements.get('local-cli-badge')?.dataset['tone'],
    'warn',
  );
  assert.equal(
    extRejectDom.elements.get('local-cli-summary')?.textContent,
    'Could not check Chrome permission state.',
  );
  assert.equal(
    extRejectDom.elements.get('local-cli-error')?.textContent,
    'Runtime unavailable.',
  );

  // 4. Full hosted lifecycle: real hidden=true start, action errors, null-status fallback,
  //    busy double-click guard, action rejection catch, stopped/required states, repeat dedup, and out-of-order refresh.
  const dom = installLocalCliDom(t, { hosted: true });
  const baseStatus: LocalCliStatus = {
    installed: true,
    granted: false,
    optional: true,
    connected: false,
    stopped: false,
    extensionVersion: '1.0.5',
  };
  const loadQueue: (() => Promise<LocalCliStatus | null>)[] = [];
  let enableCalls = 0;
  let onEnableImpl: () => Promise<LocalCliActionOutcome | null> = () =>
    Promise.resolve({
      status: 'failed',
      error: 'Chrome refused the permission prompt.',
    });
  let onDisableImpl: () => Promise<LocalCliActionOutcome | null> = () =>
    Promise.resolve({ status: 'required' });

  mountLocalCliControls({
    loadStatus: () => {
      const next = loadQueue.shift();
      return next !== undefined ? next() : Promise.resolve(baseStatus);
    },
    onEnable: () => {
      enableCalls += 1;
      return onEnableImpl();
    },
    onResume: () => Promise.resolve({ status: 'enabled', connected: true }),
    onDisable: () => onDisableImpl(),
    copy: fixtureLocalCliCopy,
  });
  await flushUiMicrotasks();

  const controls = dom.elements.get('local-cli-controls');
  const install = dom.elements.get('local-cli-install');
  const enableButton = dom.elements.get('local-cli-enable');
  const resumeButton = dom.elements.get('local-cli-resume');
  const disableButton = dom.elements.get('local-cli-disable');
  const feedback = dom.elements.get('local-cli-feedback');
  const errorBox = dom.elements.get('local-cli-error');
  const badge = dom.elements.get('local-cli-badge');
  const summary = dom.elements.get('local-cli-summary');
  assert.ok(
    controls &&
      install &&
      enableButton instanceof MockDomButtonElement &&
      resumeButton instanceof MockDomButtonElement &&
      disableButton instanceof MockDomButtonElement &&
      feedback &&
      errorBox &&
      badge &&
      summary,
  );
  assert.equal(controls.hidden, false);

  const nextStep = dom.elements.get('local-cli-next');
  const command = dom.elements.get('local-cli-command');
  const checkProfile = dom.elements.get('local-cli-check-profile');
  assert.ok(nextStep && command && checkProfile);
  assert.equal(nextStep.hidden, true);

  // Action failure error persists after refreshStatus() AND repeats append \u00A0 for VoiceOver.
  enableButton.dispatch('click');
  await flushUiMicrotasks();
  assert.equal(errorBox.textContent, 'Chrome refused the permission prompt.');
  assert.equal(errorBox.hidden, false);

  enableButton.dispatch('click');
  await flushUiMicrotasks();
  assert.equal(
    errorBox.textContent,
    'Chrome refused the permission prompt.\u00A0',
  );

  // Null outcome + follow-up loadStatus() -> null hides controls, shows install, and preserves visible error.
  onEnableImpl = () => Promise.resolve(null);
  loadQueue.push(() => Promise.resolve(null));
  enableButton.dispatch('click');
  await flushUiMicrotasks();
  assert.equal(controls.hidden, true);
  assert.equal(install.hidden, false);
  assert.equal(errorBox.textContent, 'No extension reply.');
  assert.equal(errorBox.hidden, false);

  // Restore connected controls and test busy double-click guard.
  for (const entry of dom.winListeners.get('focus') ?? []) entry();
  await flushUiMicrotasks();
  assert.equal(controls.hidden, false);

  const pendingEnable = Promise.withResolvers<LocalCliActionOutcome | null>();
  enableCalls = 0;
  onEnableImpl = () => pendingEnable.promise;
  enableButton.dispatch('click');
  assert.equal(enableButton.disabled, true);
  enableButton.dispatch('click');
  assert.equal(enableCalls, 1);
  pendingEnable.resolve({ status: 'denied' });
  await flushUiMicrotasks();
  assert.equal(enableButton.disabled, false);
  assert.match(feedback.textContent, /dismissed/u);

  // Rejected action() surfaces Error and non-Error messages and clears busy.
  onDisableImpl = () => Promise.reject(new Error('Permission API crashed.'));
  disableButton.dispatch('click');
  await flushUiMicrotasks();
  assert.equal(disableButton.disabled, false);
  assert.equal(errorBox.textContent, 'Permission API crashed.');

  onDisableImpl = () => Promise.reject(new TypeError('Non-standard failure.'));
  disableButton.dispatch('click');
  await flushUiMicrotasks();
  assert.equal(errorBox.textContent, 'Non-standard failure.');

  // Stopped state exposes Resume + Disable and hides Enable.
  loadQueue.push(() =>
    Promise.resolve({
      ...baseStatus,
      granted: true,
      optional: true,
      connected: true,
      stopped: true,
    }),
  );
  for (const entry of dom.winListeners.get('focus') ?? []) entry();
  await flushUiMicrotasks();
  assert.equal(badge.textContent, 'Stopped in Chrome');
  assert.match(feedback.textContent, /currently stopped/u);
  assert.equal(badge.dataset['tone'], 'warn');
  assert.equal(enableButton.hidden, true);
  assert.equal(resumeButton.hidden, false);
  assert.equal(disableButton.hidden, false);
  assert.equal(nextStep.hidden, true);

  // Required (built-in non-optional) state hides Enable, Resume, and Disable and appends built-in note.
  loadQueue.push(() =>
    Promise.resolve({
      ...baseStatus,
      granted: true,
      optional: false,
      connected: false,
      stopped: false,
    }),
  );
  for (const entry of dom.winListeners.get('focus') ?? []) entry();
  await flushUiMicrotasks();
  assert.equal(badge.textContent, 'Enabled (waiting for local host)');
  assert.match(summary.textContent, /Built-in permission/u);
  assert.equal(nextStep.hidden, false);
  assert.equal(checkProfile.hidden, true);
  assert.equal(
    command.textContent,
    'npx -y @ventrilo-ai/browser-control init --no-open',
  );
  assert.equal(enableButton.hidden, true);
  assert.equal(resumeButton.hidden, true);
  assert.equal(disableButton.hidden, true);

  onDisableImpl = () => Promise.resolve({ status: 'required' });
  disableButton.dispatch('click');
  await flushUiMicrotasks();
  assert.match(feedback.textContent, /cannot be disabled here/u);

  // Concurrent visibilitychange + focus refreshes discard stale out-of-order replies.
  const slowFirst = Promise.withResolvers<LocalCliStatus | null>();
  const fastSecond = Promise.withResolvers<LocalCliStatus | null>();
  loadQueue.push(
    () => slowFirst.promise,
    () => fastSecond.promise,
  );
  for (const entry of dom.docListeners.get('visibilitychange') ?? []) {
    entry.handler();
  }
  for (const entry of dom.winListeners.get('focus') ?? []) entry();
  fastSecond.resolve({
    ...baseStatus,
    granted: true,
    connected: true,
  });
  await flushUiMicrotasks();
  assert.equal(badge.textContent, 'Enabled & connected');
  slowFirst.resolve(baseStatus);
  await flushUiMicrotasks();
  assert.equal(badge.textContent, 'Enabled & connected');

  assert.equal(nextStep.hidden, false);
  assert.equal(checkProfile.hidden, false);
  assert.equal(command.textContent, 'npx -y @ventrilo-ai/browser-control tabs');
  assert.equal(disableButton.hidden, false);

  // Rejected loadStatus() inside focus listener keeps current status visible and surfaces error.
  loadQueue.push(() => Promise.reject(new Error('Extension worker crashed.')));
  for (const entry of dom.winListeners.get('focus') ?? []) entry();
  await flushUiMicrotasks();
  assert.equal(badge.textContent, 'Enabled & connected');
  assert.equal(errorBox.textContent, 'Extension worker crashed.');
});

void it('auto-polls Local CLI status across extension reload without flashing install and stops once connected or capped', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dom = installLocalCliDom(t, { hosted: true });
  const disabledStatus: LocalCliStatus = {
    installed: true,
    granted: false,
    optional: true,
    connected: false,
    stopped: false,
    extensionVersion: '1.0.6',
  };
  let loadCalls = 0;
  const readLoadCalls = (): number => loadCalls;
  const loadQueue: (() => Promise<LocalCliStatus | null>)[] = [
    () => Promise.resolve(disabledStatus),
  ];

  mountLocalCliControls({
    loadStatus: () => {
      loadCalls += 1;
      const next = loadQueue.shift();
      return next !== undefined ? next() : Promise.resolve(disabledStatus);
    },
    onEnable: () => Promise.resolve({ status: 'opened-extension-page' }),
    onResume: () => Promise.resolve({ status: 'enabled', connected: true }),
    onDisable: () => Promise.resolve({ status: 'disabled' }),
    copy: fixtureLocalCliCopy,
    pollIntervalMs: 1_000,
    maxPollAttempts: 4,
  });
  await flushUiMicrotasks();

  const controls = dom.elements.get('local-cli-controls');
  const install = dom.elements.get('local-cli-install');
  const enableButton = dom.elements.get('local-cli-enable');
  const badge = dom.elements.get('local-cli-badge');
  const feedback = dom.elements.get('local-cli-feedback');
  const errorBox = dom.elements.get('local-cli-error');
  assert.ok(
    controls &&
      install &&
      enableButton instanceof MockDomButtonElement &&
      badge &&
      feedback &&
      errorBox,
  );
  assert.equal(badge.textContent, 'Disabled');

  // 1. Enable opens extension confirmation tab; immediate post-action status is still disabled.
  loadQueue.push(() => Promise.resolve(disabledStatus));
  enableButton.dispatch('click');
  await flushUiMicrotasks();
  assert.equal(loadCalls, 2);

  // 2. Poll #1 sees transient null during chrome.runtime.reload(): keeps controls visible (no install flash).
  loadQueue.push(() => Promise.resolve(null));
  t.mock.timers.tick(1_000);
  await flushUiMicrotasks();
  assert.equal(loadCalls, 3);
  assert.equal(controls.hidden, false);
  assert.equal(install.hidden, true);

  // 3. Poll #2 sees transient worker error, then Poll #3 sees granted+connected -> flips badge & stops polling.
  loadQueue.push(() => Promise.reject(new Error('Extension reloading.')));
  t.mock.timers.tick(1_000);
  await flushUiMicrotasks();
  assert.equal(loadCalls, 4);
  assert.equal(errorBox.textContent, 'Extension reloading.');

  loadQueue.push(() =>
    Promise.resolve({
      ...disabledStatus,
      granted: true,
      connected: true,
    }),
  );
  t.mock.timers.tick(1_000);
  await flushUiMicrotasks();
  assert.equal(loadCalls, 5);
  assert.equal(badge.textContent, 'Enabled & connected');
  assert.equal(errorBox.textContent, '');
  assert.equal(feedback.textContent, 'Local CLI enabled and connected.');

  // No further polling once connected.
  t.mock.timers.tick(5_000);
  await flushUiMicrotasks();
  assert.equal(loadCalls, 5);

  // 4. Waiting state stops polling cleanly at maxPollAttempts and cancels on pagehide.
  const waitingStatus: LocalCliStatus = {
    ...disabledStatus,
    granted: true,
    connected: false,
  };
  loadQueue.push(
    () => Promise.resolve(waitingStatus),
    () => Promise.resolve(waitingStatus),
    () => Promise.resolve(waitingStatus),
    () => Promise.resolve(waitingStatus),
    () => Promise.resolve(waitingStatus),
  );
  for (const entry of dom.winListeners.get('focus') ?? []) entry();
  await flushUiMicrotasks();
  const beforeCapCalls = readLoadCalls();
  for (let i = 0; i < 6; i += 1) {
    t.mock.timers.tick(1_000);
    await flushUiMicrotasks();
  }
  assert.equal(readLoadCalls(), beforeCapCalls + 4);

  // Resetting via focus then firing pagehide cancels pending poll immediately.
  loadQueue.push(() => Promise.resolve(waitingStatus));
  for (const entry of dom.winListeners.get('focus') ?? []) entry();
  await flushUiMicrotasks();
  const beforeHideCalls = readLoadCalls();
  for (const entry of dom.winListeners.get('pagehide') ?? []) entry();
  t.mock.timers.tick(5_000);
  await flushUiMicrotasks();
  assert.equal(readLoadCalls(), beforeHideCalls);
});

void it('wires Invoker Commands capture listener and click fallback for copy buttons with clipboard error handling and VoiceOver dedup', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  // 1. Native CommandEvent path: capture-phase 'command' listener, repeat \u00A0 dedup, timeout cleanup, and clipboard failure.
  const nativeDom = installLocalCliDom(t, { hasCommandEvent: true });
  const copyButton = new MockDomButtonElement();
  const copyTip = new MockDomHTMLElement();
  const codeTarget = new MockDomHTMLElement();
  codeTarget.innerText = '  npx -y @ventrilo-ai/browser-control tabs  ';
  copyButton.setAttribute('command', '--copy');
  copyButton.setAttribute('commandfor', 'local-cli-command');
  copyButton.nextElementSibling = copyTip;
  nativeDom.elements.set('local-cli-command', codeTarget);

  wireCopyCommands();
  const commandListeners = nativeDom.docListeners.get('command') ?? [];
  assert.equal(commandListeners.length, 1);
  const commandListener = commandListeners[0];
  assert.ok(commandListener);
  assert.equal(commandListener.capture, true);
  assert.equal(nativeDom.docListeners.get('click'), undefined);

  // First copy succeeds.
  commandListener.handler({
    command: '--copy',
    source: copyButton,
    target: codeTarget,
  });
  await flushUiMicrotasks();
  nativeDom.flushFrames();
  assert.deepEqual(nativeDom.clipboardWrites, [
    'npx -y @ventrilo-ai/browser-control tabs',
  ]);
  assert.equal(copyButton.hasAttribute('data-copied'), true);
  assert.equal(copyButton.hasAttribute('data-failed'), false);
  assert.equal(copyTip.textContent, 'Copied');

  // Repeat copy appends \u00A0 for VoiceOver and resets the 2000ms timer.
  t.mock.timers.tick(1_500);
  commandListener.handler({
    command: '--copy',
    source: copyButton,
    target: codeTarget,
  });
  await flushUiMicrotasks();
  nativeDom.flushFrames();
  assert.equal(copyTip.textContent, 'Copied\u00A0');
  t.mock.timers.tick(1_000);
  assert.equal(copyButton.hasAttribute('data-copied'), true);
  t.mock.timers.tick(1_000);
  assert.equal(copyButton.hasAttribute('data-copied'), false);
  assert.equal(copyTip.textContent, '');

  // Clipboard error sets data-failed and announces "Copy failed" (plus \u00A0 on repeat).
  nativeDom.setClipboardError(new Error('Permission denied'));
  commandListener.handler({
    command: '--copy',
    source: copyButton,
    target: codeTarget,
  });
  await flushUiMicrotasks();
  nativeDom.flushFrames();
  assert.equal(copyButton.hasAttribute('data-failed'), true);
  assert.equal(copyTip.textContent, 'Copy failed');

  commandListener.handler({
    command: '--copy',
    source: copyButton,
    target: codeTarget,
  });
  await flushUiMicrotasks();
  nativeDom.flushFrames();
  assert.equal(copyTip.textContent, 'Copy failed\u00A0');

  // 2. Fallback path when CommandEvent is unavailable: single click listener resolves commandfor via closest().
  const fallbackDom = installLocalCliDom(t, { hasCommandEvent: false });
  const fbButton = new MockDomButtonElement();
  const fbLabel = new MockDomHTMLElement();
  const fbTip = new MockDomHTMLElement();
  const fbCode = new MockDomHTMLElement();
  fbCode.innerText = 'npx -y @ventrilo-ai/browser-control init --no-open';
  fbButton.setAttribute('command', '--copy');
  fbButton.setAttribute('commandfor', 'local-cli-command');
  fbButton.nextElementSibling = fbTip;
  fbLabel.parentElement = fbButton;
  fallbackDom.elements.set('local-cli-command', fbCode);

  wireCopyCommands();
  assert.equal(fallbackDom.docListeners.get('command'), undefined);
  const clickListeners = fallbackDom.docListeners.get('click') ?? [];
  assert.equal(clickListeners.length, 1);
  const clickListener = clickListeners[0];
  assert.ok(clickListener);

  clickListener.handler({ target: fbLabel });
  await flushUiMicrotasks();
  fallbackDom.flushFrames();
  assert.deepEqual(fallbackDom.clipboardWrites, [
    'npx -y @ventrilo-ai/browser-control init --no-open',
  ]);
  assert.equal(fbButton.hasAttribute('data-copied'), true);
  assert.equal(fbTip.textContent, 'Copied');
});

void it('auto-opens the extension confirmation tab once per hosted /local-cli session and suppresses after grant, disable, or hidden tab', async (t) => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
  const disabledOptional: LocalCliStatus = {
    installed: true,
    granted: false,
    optional: true,
    connected: false,
    stopped: false,
    extensionVersion: '1.0.7',
  };

  // 1. Starts uninstalled (null) -> post-install focus loads disabled optional -> triggers enable once.
  const dom = installLocalCliDom(t, { hosted: true });
  const loadQueue: (() => Promise<LocalCliStatus | null>)[] = [
    () => Promise.resolve(null),
    () => Promise.resolve(disabledOptional),
    () => Promise.resolve(disabledOptional),
  ];
  let enableCalls = 0;
  const autoEnable = createHostedAutoEnable({ storage, isVisible: () => true });
  mountLocalCliControls({
    loadStatus: () => {
      const next = loadQueue.shift();
      return next !== undefined ? next() : Promise.resolve(disabledOptional);
    },
    onEnable: () => {
      enableCalls += 1;
      autoEnable.suppress();
      return Promise.resolve({ status: 'opened-extension-page' });
    },
    onResume: () => Promise.resolve({ status: 'enabled', connected: true }),
    onDisable: () => {
      autoEnable.suppress();
      return Promise.resolve({ status: 'disabled' });
    },
    onStatus: (status, { triggerEnable }) => {
      autoEnable.maybeEnable(status, triggerEnable);
    },
    copy: fixtureLocalCliCopy,
    maxPollAttempts: 0,
  });
  await flushUiMicrotasks();
  assert.equal(enableCalls, 0);
  assert.equal(store.get(hostedAutoEnableStorageKey), undefined);

  // Returning focus after install detects disabled optional status and auto-triggers enable once.
  for (const entry of dom.winListeners.get('focus') ?? []) entry();
  await flushUiMicrotasks();
  assert.equal(enableCalls, 1);
  assert.equal(store.get(hostedAutoEnableStorageKey), '1');

  // A subsequent focus refresh or fresh mount in the same sessionStorage tab does not auto-open again.
  for (const entry of dom.winListeners.get('focus') ?? []) entry();
  await flushUiMicrotasks();
  assert.equal(enableCalls, 1);

  const reloaded = createHostedAutoEnable({ storage, isVisible: () => true });
  let reloadedTriggers = 0;
  assert.equal(
    reloaded.maybeEnable(disabledOptional, () => {
      reloadedTriggers += 1;
    }),
    false,
  );
  assert.equal(reloadedTriggers, 0);

  // 2. Hidden tabs wait until visible, built-in non-optional extensions never auto-open,
  //    and already-granted or explicitly disabled sessions suppress future auto-open.
  const freshStore = new Map<string, string>();
  const freshStorage = {
    getItem: (key: string) => freshStore.get(key) ?? null,
    setItem: (key: string, value: string) => {
      freshStore.set(key, value);
    },
  };
  let visible = false;
  const gated = createHostedAutoEnable({
    storage: freshStorage,
    isVisible: () => visible,
  });
  let gatedCalls = 0;
  assert.equal(
    gated.maybeEnable({ ...disabledOptional, optional: false }, () => {
      gatedCalls += 1;
    }),
    false,
  );
  assert.equal(
    gated.maybeEnable(disabledOptional, () => {
      gatedCalls += 1;
    }),
    false,
  );
  assert.equal(gatedCalls, 0);
  visible = true;
  assert.equal(
    gated.maybeEnable(
      { ...disabledOptional, granted: true, connected: true },
      () => {
        gatedCalls += 1;
      },
    ),
    false,
  );
  // Once granted was observed, later disabling does not auto-reopen.
  assert.equal(
    gated.maybeEnable(disabledOptional, () => {
      gatedCalls += 1;
    }),
    false,
  );
  assert.equal(gatedCalls, 0);
  assert.equal(freshStore.get(hostedAutoEnableStorageKey), '1');
});

void it('consolidates same-account replacement in handleAccessKeySignIn into one KV index write and restores prior session on retirement failure', async (t) => {
  let clock = Date.UTC(2026, 10, 17, 14, 0, 0);
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(console, 'error', () => undefined);
  const key = generateAccessKey();
  const fp = accessKeyFingerprint(key);
  const baseKv = createMemoryKv();
  const indexWrites = new Map<string, number>();
  const recordWrite = (kvKey: string) => {
    if (kvKey.startsWith('ventrilo-account-sessions:'))
      indexWrites.set(kvKey, (indexWrites.get(kvKey) ?? 0) + 1);
  };
  const kv: SignInEnvironment['OAUTH_KV'] = {
    get: (kvKey) => baseKv.get(kvKey),
    put: (kvKey, value, options) => {
      recordWrite(kvKey);
      return baseKv.put(kvKey, value, options);
    },
    delete: (kvKey) => {
      recordWrite(kvKey);
      return baseKv.delete(kvKey);
    },
    list: (options) => baseKv.list(options),
  };
  const retired: string[] = [];
  let failRetire = false;
  const env: SignInEnvironment = {
    OAUTH_KV: kv,
    AUTH_MODE: 'access-key',
    SELF_HOST_ACCESS_KEY: key,
    EXTENSION_INSTALL: { unpacked: '~/.ventrilo/extension' },
    EXTENSION_ORIGIN: extensionOrigin,
  };
  const signIn = createSignIn({
    accountIsDeleted: () => Promise.resolve(false),
    mcp: () => Promise.resolve(new Response('ok')),
    app: () => Promise.resolve(new Response('ok')),
    setupUsage: () => Promise.resolve(),
    retireBrowserSession: (_env, session) => {
      if (failRetire) return Promise.reject(new Error('DO unavailable'));
      retired.push(session.id);
      return Promise.resolve();
    },
    authorizeBrowserSession: () => Promise.resolve(true),
    enrollBrowser: () => Promise.resolve(true),
    readRevokedApps: () => Promise.resolve([]),
    readAppGrantStates: () => Promise.resolve([]),
    recordAppGrantExchange: () => Promise.resolve('recorded'),
    hasConnectedAppGrant: () => Promise.resolve(false),
    allowAppGrant: () => Promise.resolve(true),
    appOnboardingReceipt: () => Promise.resolve(false),
    revokeAppGrant: () => Promise.resolve(true),
  });
  const ctx = createExecutionContext();
  const indexedIds = async (): Promise<string[]> => {
    const raw = await kv.get(accountSessionsKey(selfHostOwnerAccount));
    if (raw === null) return [];
    return z
      .array(z.object({ id: z.string() }))
      .parse(JSON.parse(raw))
      .map((entry) => entry.id);
  };

  // Seed 20 sessions for the self-host owner account.
  const cookies: string[] = [];
  const ids: string[] = [];
  for (let index = 0; index < maxSessionsPerAccount; index += 1) {
    clock += 1_000;
    const created = await createSession(kv, {
      account: selfHostOwnerAccount,
      email: null,
      keyFingerprint: fp,
    });
    cookies.push(created.cookie.split(';')[0] ?? '');
    ids.push(created.session.id);
  }
  const replacedId = ids[0];
  assert.ok(replacedId !== undefined);
  indexWrites.clear();

  clock += 1_000;
  const relogin = await signIn(
    new Request(`${localLoopbackOrigin}${accessKeySignInPath}`, {
      method: 'POST',
      headers: {
        Origin: localLoopbackOrigin,
        Cookie: cookies[0] ?? '',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ accessKey: key }),
    }),
    env,
    ctx,
    loopbackUrl,
  );
  assert.equal(relogin.status, 200);
  const newCookie = relogin.headers.get('Set-Cookie')?.split(';')[0];
  assert.ok(newCookie);
  const newSession = await readSession(
    kv,
    new Request(localLoopbackOrigin, { headers: { Cookie: newCookie } }),
    fp,
  );
  assert.ok(newSession);
  assert.equal(indexWrites.get(accountSessionsKey(selfHostOwnerAccount)), 1);
  assert.deepEqual(retired, [replacedId]);
  assert.equal(await kv.get(`ventrilo-session:${replacedId}`), null);
  const idsAfter = await indexedIds();
  assert.equal(idsAfter.length, maxSessionsPerAccount);
  assert.equal(idsAfter.includes(replacedId), false);
  assert.equal(idsAfter.includes(newSession.id), true);
  for (const survivor of ids.slice(1))
    assert.equal(idsAfter.includes(survivor), true);

  // If retiring the prior session fails, the prior session stays in KV and the index
  // without leaking the unpublished replacement session.
  failRetire = true;
  clock += 1_000;
  const failedRelogin = await signIn(
    new Request(`${localLoopbackOrigin}${accessKeySignInPath}`, {
      method: 'POST',
      headers: {
        Origin: localLoopbackOrigin,
        Cookie: newCookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ accessKey: key }),
    }),
    env,
    ctx,
    loopbackUrl,
  );
  failRetire = false;
  assert.equal(failedRelogin.status, 503);
  assert.notEqual(await kv.get(`ventrilo-session:${newSession.id}`), null);
  const afterFailure = await indexedIds();
  assert.equal(afterFailure.length, maxSessionsPerAccount);
  assert.equal(afterFailure.includes(newSession.id), true);
});
