import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import type { OAuthProviderOptions } from '@cloudflare/workers-oauth-provider';
import { buildSync } from 'esbuild';

import { z } from 'zod';

import type {
  AppUsageIdentity,
  UsageEvent,
} from '../../src/analytics/index.ts';
import type {
  SignInEnvironment,
  SignInHandlers,
} from '../../src/sign-in/index.ts';
import {
  createSession,
  readSession,
  termsKey,
  termsVersion,
  acceptTerms,
  type SessionWriteOptions,
  type ShippedTermsVersion,
} from '../../src/sign-in/session.ts';
import {
  appConnectionPath,
  appConnectionStatusPath,
  browserConnectPath,
  connectedAppsPath,
  connectedAppsSchema,
  monitorAccountStampQuery,
  revokeConnectedAppPath,
  type AgentHost,
} from '../../src/monitor/index.ts';
import { setupAccountStamp } from '../../src/sign-in/setup-account.ts';
import {
  consentPageHeaders,
  createSignIn,
  getOAuthApi,
  OAuthProvider,
} from './load-sign-in.ts';
import { testCertificate, testIdToken } from './test-certificate.ts';
const origin = new URL('https://mcp.example.com');
const extensionOrigin = `chrome-extension://${'a'.repeat(32)}`;
const projectId = 'fixture-project';
const redirectUri = 'https://client.example.com/oauth/callback';
const displayedAccount = 'firebase-user-a';
const otherAccount = 'firebase-user-b';
const displayedEmail = 'shown@example.com';
const verifier = 'v'.repeat(43);
const clientState = 'client-state';
const registrationSchema = z.object({ client_id: z.string().min(1) });
const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
});

function cookiePair(header: string): string {
  const pair = header.split(';')[0];
  assert.ok(pair);
  return pair;
}

interface ConsentForm {
  readonly handle: string;
  readonly cookie: string;
}

async function fixture(
  retireBrowserSession: SignInHandlers<SignInEnvironment>['retireBrowserSession'] = () =>
    assert.fail('Unexpected browser session retirement.'),
  enrollBrowser: SignInHandlers<SignInEnvironment>['enrollBrowser'] = () =>
    assert.fail('Unexpected browser enrollment.'),
  envOverrides: Partial<SignInEnvironment> = {},
) {
  const values = new Map<string, string>();
  const deleted = new Set<string>();
  let deletionChecks = 0;
  const metadata = new Map<string, unknown>();
  const checkpoints = new Map<string, unknown>();
  let failTokenCleanup = false;
  let holdWrite: ((key: string) => Promise<void>) | undefined;
  let holdApproval: Promise<void> | undefined;
  let approvalEntered: (() => void) | undefined;
  let staleSessionStorage = false;
  const retiredSessions = new Set<string>();
  const revokedGrants = new Map<string, Set<string>>();
  const exchangedGrants = new Map<string, Set<string>>();
  const recentExchanges = new Map<string, Set<string>>();
  const usedGrants = new Map<string, number>();
  const suppressed = new Set<string>();
  const setupUsageCalls: { account: string; doNotTrack: boolean }[] = [];
  const recordedUsage: { account: string; events: readonly UsageEvent[] }[] =
    [];
  const mcpHosts: (AgentHost | null)[] = [];
  const mcpApps: (AppUsageIdentity | undefined)[] = [];
  const mcpAppDomains: (string | null | undefined)[] = [];
  const appSessions: {
    readonly path: string;
    readonly account: string | null;
    readonly termsVersion: string | undefined;
  }[] = [];
  let failSetupUsage = false;
  let failSessionAuth = false;
  let failConnectedAppCheck = false;
  let deleteAtExchangeRecord = false;
  let staleEmptyGrantList = false;
  let connectedAppCheckCalls = 0;
  let exchangeRecordCalls = 0;
  let grantListCalls = 0;
  let staleOAuthStorage = false;
  let kvReads = 0;
  function get(key: string): Promise<string | null>;
  function get(key: string, options: { type: 'json' }): Promise<unknown>;
  function get(key: string, options?: { type: 'json' }): Promise<unknown> {
    kvReads += 1;
    const value = values.get(key) ?? null;
    return Promise.resolve(
      options?.type === 'json' && value !== null ? JSON.parse(value) : value,
    );
  }
  const store = {
    get,
    async put(key: string, value: string, options?: SessionWriteOptions) {
      await holdWrite?.(key);
      values.set(key, value);
      if (options?.metadata !== undefined) metadata.set(key, options.metadata);
    },
    delete(key: string) {
      if (failTokenCleanup && key.startsWith('token:'))
        return Promise.reject(new Error('Token cleanup is unavailable.'));
      if (staleOAuthStorage && /^(grant|token):/u.test(key))
        return Promise.resolve();
      if (staleSessionStorage && key.startsWith('ventrilo-session:'))
        return Promise.resolve();
      values.delete(key);
      metadata.delete(key);
      return Promise.resolve();
    },
    list({ prefix }: { prefix: string }) {
      if (prefix.startsWith('grant:')) {
        grantListCalls += 1;
        if (staleEmptyGrantList)
          return Promise.resolve({ keys: [], list_complete: true });
      }
      const keys = [...values.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((name) => ({
          name,
          ...(metadata.has(name) ? { metadata: metadata.get(name) } : {}),
        }));
      return Promise.resolve({ keys, list_complete: true });
    },
  };
  const env: SignInEnvironment = {
    OAUTH_KV: store,
    FIREBASE_PROJECT_ID: projectId,
    FIREBASE_API_KEY: 'fixture-key',
    FIREBASE_AUTH_DOMAIN: 'auth.example.com',
    EXTENSION_INSTALL: { unpacked: 'dist/extension-fixture' },
    EXTENSION_ORIGIN: extensionOrigin,
    ...envOverrides,
  };
  const onboardingReceipts = new Set<string>();
  const handler = createSignIn({
    setupUsage: (_env, account, doNotTrack) => {
      if (failSetupUsage) return Promise.reject(new Error('Usage unavailable'));
      setupUsageCalls.push({ account, doNotTrack });
      return Promise.resolve();
    },
    recordUsage: (_ctx, _env, account, _request, events) => {
      recordedUsage.push({ account, events });
    },
    accountIsDeleted: (_env, account) => {
      deletionChecks += 1;
      return Promise.resolve(deleted.has(account));
    },
    mcp: async (
      request,
      _env,
      account,
      connectedApps,
      _ctx,
      host,
      app,
      appDomain,
    ) => {
      mcpHosts.push(host);
      mcpApps.push(app);
      mcpAppDomains.push(appDomain);
      if (request.headers.get('X-Fixture-Read') === 'connected-apps')
        return Response.json(await connectedApps.read());
      return new Response(account);
    },
    app: (request, _env, session) => {
      appSessions.push({
        path: new URL(request.url).pathname,
        account: session?.account ?? null,
        termsVersion: session?.termsVersion,
      });
      return new Response(null, { status: 404 });
    },
    retireBrowserSession: async (env, session) => {
      await retireBrowserSession(env, session);
      retiredSessions.add(session.id);
    },
    authorizeBrowserSession: async (_env, session, optOut) => {
      approvalEntered?.();
      await holdApproval;
      if (failSessionAuth) throw new Error('Session bridge unavailable');
      if (deleted.has(session.account) || retiredSessions.has(session.id))
        return false;
      if (optOut) {
        if (failSetupUsage) throw new Error('Usage unavailable');
        setupUsageCalls.push({ account: session.account, doNotTrack: true });
      }
      return true;
    },
    enrollBrowser,
    readRevokedApps: () => Promise.resolve([]),
    readAppGrantStates: (_env, account, ids) =>
      Promise.resolve(
        ids.map((id) => ({
          id,
          revoked: revokedGrants.get(account)?.has(id) ?? false,
          lastUsedAt: usedGrants.get(id) ?? null,
        })),
      ),
    recordAppGrantExchange: (_env, account, id, onboarding, onConnected) => {
      exchangeRecordCalls += 1;
      if (deleteAtExchangeRecord) {
        deleted.add(account);
        return Promise.resolve('deleted');
      }
      if (revokedGrants.get(account)?.has(id) === true)
        return Promise.resolve('recorded');
      const exchanged = exchangedGrants.get(account) ?? new Set<string>();
      if (!exchanged.has(id)) onConnected?.();
      exchanged.add(id);
      exchangedGrants.set(account, exchanged);
      const recent = recentExchanges.get(account) ?? new Set<string>();
      const hasPrior = [...recent].some(
        (grantId) =>
          grantId !== id && revokedGrants.get(account)?.has(grantId) !== true,
      );
      recent.add(id);
      recentExchanges.set(account, recent);
      if (onboarding !== undefined && !hasPrior) {
        onboardingReceipts.add(
          `${account}:${onboarding.session}:${onboarding.attempt}`,
        );
      }
      return Promise.resolve('recorded');
    },
    hasConnectedAppGrant: (_env, account, check) => {
      connectedAppCheckCalls += 1;
      if (failConnectedAppCheck)
        return Promise.reject(new Error('Connected app check unavailable'));
      const revoked = revokedGrants.get(account);
      if (check.includeRecent) {
        const recent = recentExchanges.get(account);
        if (recent && [...recent].some((id) => revoked?.has(id) !== true))
          return Promise.resolve(true);
      }
      const exchanged = exchangedGrants.get(account);
      if (
        check.trackedIds.some(
          (id) =>
            revoked?.has(id) !== true &&
            (usedGrants.has(id) || exchanged?.has(id) === true),
        )
      )
        return Promise.resolve(true);
      return Promise.resolve(
        check.legacyIds.some((id) => revoked?.has(id) !== true),
      );
    },
    allowAppGrant: (_env, account, id, recordUse, doNotTrack) => {
      const allowed = revokedGrants.get(account)?.has(id) !== true;
      if (allowed && doNotTrack) suppressed.add(account);
      if (allowed && recordUse) usedGrants.set(id, Date.now());
      return Promise.resolve(allowed);
    },
    appOnboardingReceipt: (_env, account, session, attempt, kind) => {
      const key = `${account}:${session}:${attempt}`;
      if (kind === 'record-onboarding') onboardingReceipts.add(key);
      return Promise.resolve(onboardingReceipts.has(key));
    },
    revokeAppGrant: (_env, actor, id, _app, onRevoked) => {
      const { account } = actor;
      const revoked = revokedGrants.get(account) ?? new Set<string>();
      if (!revoked.has(id)) onRevoked?.();
      revoked.add(id);
      revokedGrants.set(account, revoked);
      recentExchanges.get(account)?.delete(id);
      return Promise.resolve(true);
    },
  });
  async function fetch(
    path: string,
    init?: RequestInit,
    serve: (
      request: Request,
      env: SignInEnvironment,
      ctx: ExecutionContext,
      origin: URL,
    ) => Promise<Response> = handler,
  ): Promise<Response> {
    const work: Promise<unknown>[] = [];
    const context: ExecutionContext = {
      waitUntil: (promise: Promise<unknown>) => {
        work.push(promise);
      },
      passThroughOnException: () => assert.fail('unexpected passthrough'),
      exports: {},
      props: undefined,
      get tracing(): never {
        return assert.fail('unexpected tracing');
      },
      abort: () => assert.fail('unexpected abort'),
      mapVirtualHost: () => assert.fail('unexpected mapVirtualHost'),
    };
    const response = await serve(
      new Request(new URL(path, origin), init),
      env,
      context,
      origin,
    );
    await Promise.all(work);
    return response;
  }
  async function registerClient(
    name: string,
    clientRedirectUri = redirectUri,
  ): Promise<string> {
    const registration = await fetch('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: name,
        redirect_uris: [clientRedirectUri],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(registration.status, 201);
    return registrationSchema.parse(await registration.json()).client_id;
  }
  const clientId = await registerClient('Test OAuth Client');
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    state: clientState,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  });

  // The previous Worker issued these credentials without a grant ID in props.
  const legacyOptions: OAuthProviderOptions<SignInEnvironment> = {
    apiRoute: '/mcp',
    apiHandler: {
      fetch: () => assert.fail('Legacy fixture only issues tokens.'),
    },
    defaultHandler: { fetch: () => assert.fail('Unexpected legacy request.') },
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/oauth/token',
    resourceMetadata: {
      resource: `${origin.origin}/mcp`,
      authorization_servers: [origin.origin],
    },
  };
  const legacyProvider = new OAuthProvider<SignInEnvironment>(legacyOptions);
  function exchangeCodeResponse(
    code: string,
    client = clientId,
    legacy = false,
    clientRedirectUri = redirectUri,
  ) {
    return fetch(
      '/oauth/token',
      {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: client,
          redirect_uri: clientRedirectUri,
          code_verifier: verifier,
        }),
      },
      legacy
        ? (request, env, ctx) => legacyProvider.fetch(request, env, ctx)
        : handler,
    );
  }
  async function exchangeCode(
    code: string,
    client = clientId,
    legacy = false,
    clientRedirectUri = redirectUri,
  ) {
    const response = await exchangeCodeResponse(
      code,
      client,
      legacy,
      clientRedirectUri,
    );
    assert.equal(response.status, 200);
    return tokenSchema.parse(await response.json());
  }
  return {
    clientId,
    registerClient,
    renameClient(id: string, name: string) {
      const key = `client:${id}`;
      const client: unknown = JSON.parse(values.get(key) ?? 'null');
      const parsed = z.looseObject({ clientName: z.string() }).parse(client);
      values.set(key, JSON.stringify({ ...parsed, clientName: name }));
    },
    setClientRedirectUris(id: string, redirectUris: readonly string[]) {
      const key = `client:${id}`;
      const client: unknown = JSON.parse(values.get(key) ?? 'null');
      const parsed = z
        .looseObject({ redirectUris: z.array(z.string()) })
        .parse(client);
      values.set(key, JSON.stringify({ ...parsed, redirectUris }));
    },
    async legacyPendingConsent(
      client: string,
      clientRedirectUri: string,
      account = displayedAccount,
    ): Promise<ConsentForm> {
      const oauth = getOAuthApi(legacyOptions, env);
      const consent = await oauth.beginConsent({
        responseType: 'code',
        clientId: client,
        redirectUri: clientRedirectUri,
        scope: [],
        state: clientState,
        codeChallenge: createHash('sha256')
          .update(verifier)
          .digest('base64url'),
        codeChallengeMethod: 'S256',
      });
      const accountKey = `ventrilo-consent-account:${createHash('sha256')
        .update(consent.handle)
        .digest('hex')}`;
      values.set(accountKey, account);
      const cookie = consent.headers.getSetCookie()[0];
      assert.ok(cookie);
      return { handle: consent.handle, cookie: cookiePair(cookie) };
    },
    overrideConsentApp(value: string) {
      const key = [...values.keys()].find((key) =>
        /^ventrilo-consent-account:[0-9a-f]{64}:app$/u.test(key),
      );
      assert.ok(key);
      values.set(key, value);
    },
    async legacyConsent(account = displayedAccount, app?: unknown) {
      const oauth = getOAuthApi(legacyOptions, env);
      const request = await oauth.parseAuthRequest(
        new Request(new URL(`/authorize?${query}`, origin)),
      );
      const { redirectTo } = await oauth.completeAuthorization({
        request,
        userId: account,
        metadata: {
          name: 'Legacy Client',
          redirectHost: 'client.example.com',
          publisherHost: null,
          exchangeTracked: true,
        },
        scope: [],
        props: { account, client: 'other', app },
      });
      const code = new URL(redirectTo).searchParams.get('code');
      assert.ok(code);
      return code;
    },
    exchangeCode,
    exchangeCodeResponse,
    refresh(client: string, token: string) {
      return fetch('/oauth/token', {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: token,
          client_id: client,
        }),
      });
    },
    retainStaleSessions() {
      staleSessionStorage = true;
    },
    pauseApproval() {
      const entered = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      approvalEntered = () => {
        entered.resolve(undefined);
      };
      holdApproval = release.promise;
      return {
        entered: entered.promise,
        release: () => {
          release.resolve(undefined);
        },
      };
    },
    retainStaleOAuthRows(retain: boolean) {
      staleOAuthStorage = retain;
    },
    authorizePath: `/authorize?${query.toString()}`,
    deletionChecks: () => deletionChecks,
    kvReads: () => kvReads,
    markDeleted(account: string) {
      deleted.add(account);
    },
    pauseWrite(prefix: string) {
      const entered = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      holdWrite = (key) => {
        if (!key.startsWith(prefix)) return Promise.resolve();
        entered.resolve(undefined);
        return release.promise;
      };
      return {
        entered: entered.promise,
        release() {
          release.resolve(undefined);
        },
      };
    },
    hasRecord(prefix: string) {
      return [...values.keys()].some((key) => key.startsWith(prefix));
    },
    recordOwners(prefix: string) {
      return [...values.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((key) => metadata.get(key));
    },
    failTokenCleanup(value: boolean) {
      failTokenCleanup = value;
    },
    eraseCredentials(account: string) {
      return handler.eraseAccountCredentials(env, origin, account, {
        checkpoint: {
          read: () => Promise.resolve(checkpoints.get(account) ?? null),
          write(position) {
            checkpoints.set(account, position);
            return Promise.resolve();
          },
          clear() {
            checkpoints.set(account, null);
            return Promise.resolve();
          },
        },
        readRecords: (keys) =>
          Promise.resolve(
            new Map(keys.map((key) => [key, values.get(key) ?? null])),
          ),
      });
    },
    async session(
      account: string,
      email = displayedEmail,
      accepted: boolean | ShippedTermsVersion = true,
      authTime?: number,
    ): Promise<string> {
      let acceptedVersion: ShippedTermsVersion | undefined;
      if (accepted === true) acceptedVersion = termsVersion;
      else if (typeof accepted === 'string') acceptedVersion = accepted;
      if (acceptedVersion === termsVersion)
        await acceptTerms(store, account, () =>
          Promise.resolve(deleted.has(account)),
        );
      else if (acceptedVersion !== undefined)
        await store.put(
          termsKey(account, acceptedVersion),
          new Date().toISOString(),
          { metadata: { account } },
        );
      return cookiePair(
        (
          await createSession(store, {
            account,
            email,
            termsVersion: acceptedVersion,
            authTime,
          })
        ).cookie,
      );
    },
    fetch,
    suppressed,
    setupUsageCalls,
    recordedUsage,
    mcpHosts,
    mcpApps,
    mcpAppDomains,
    appSessions,
    setFailSetupUsage(value: boolean) {
      failSetupUsage = value;
    },
    setFailSessionAuth(value: boolean) {
      failSessionAuth = value;
    },
    setFailConnectedAppCheck(value: boolean) {
      failConnectedAppCheck = value;
    },
    setDeleteAtExchangeRecord(value: boolean) {
      deleteAtExchangeRecord = value;
    },
    setStaleEmptyGrantList(value: boolean) {
      staleEmptyGrantList = value;
    },
    clearRecentExchanges() {
      recentExchanges.clear();
    },
    connectedAppCheckCalls: () => connectedAppCheckCalls,
    exchangeRecordCalls: () => exchangeRecordCalls,
    grantListCalls: () => grantListCalls,
    readSession(cookie: string) {
      return readSession(
        store,
        new Request(origin, { headers: { Cookie: cookie } }),
      );
    },
    hasSession(id: string) {
      return values.has(`ventrilo-session:${id}`);
    },
    signOut(session: string) {
      return fetch('/signout', {
        method: 'POST',
        headers: { Origin: origin.origin, Cookie: session },
      });
    },
    async form(
      session: string,
      client = clientId,
      clientRedirectUri = redirectUri,
    ): Promise<ConsentForm> {
      const parameters = new URLSearchParams(query);
      parameters.set('client_id', client);
      parameters.set('redirect_uri', clientRedirectUri);
      const response = await fetch(`/authorize?${parameters.toString()}`, {
        headers: { Cookie: session },
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('Referrer-Policy'), 'same-origin');
      const html = await response.text();
      assert.match(html, /shown@example\.com/u);
      assert.match(html, /manage your Ventrilo Monitor settings/u);
      assert.doesNotMatch(html, /type="checkbox"/u);
      const handle = /name="handle" value="([^"]+)"/u.exec(html)?.[1];
      const cookie = response.headers.getSetCookie()[0];
      assert.ok(handle && cookie);
      return { handle, cookie: cookiePair(cookie) };
    },
    submit(
      form: ConsentForm,
      session: string,
      decision: 'approve' | 'deny',
      requestOrigin: string | null = origin.origin,
      doNotTrack = false,
    ) {
      return fetch('/authorize', {
        method: 'POST',
        headers: {
          Cookie: `${session}; ${form.cookie}`,
          ...(requestOrigin === null ? {} : { Origin: requestOrigin }),
          ...(doNotTrack ? { DNT: '1' } : {}),
        },
        body: new URLSearchParams({ handle: form.handle, decision }),
      });
    },
    removePendingBinding() {
      const keys = [...values.keys()].filter((key) =>
        /^ventrilo-consent-account:[0-9a-f]{64}$/u.test(key),
      );
      assert.equal(keys.length, 1);
      const [key] = keys;
      assert.ok(key);
      return store.delete(key);
    },
    async assertNoGrant(account: string) {
      assert.ok(env.OAUTH_PROVIDER);
      assert.deepEqual(
        (await env.OAUTH_PROVIDER.listUserGrants(account)).items,
        [],
      );
    },
    async tokenAccount(code: string): Promise<string> {
      const { access_token: accessToken } = await exchangeCode(code);
      const mcp = await fetch('/mcp', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      assert.equal(mcp.status, 200);
      return mcp.text();
    },
  };
}

void it('refuses stale KV sessions before OAuth grant issuance and hosted Connected Apps access', async () => {
  const app = await fixture(() => Promise.resolve());
  const retired = await app.session(displayedAccount);
  const current = await app.session(displayedAccount);
  const form = await app.form(retired);
  app.retainStaleSessions();
  assert.equal((await app.signOut(retired)).status, 303);
  assert.ok(await app.readSession(retired));
  const response = await app.submit(form, retired, 'approve');
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('Location'), null);
  await app.assertNoGrant(displayedAccount);
  assert.equal(
    (await app.fetch(connectedAppsPath, { headers: { Cookie: retired } }))
      .status,
    401,
  );
  assert.equal(
    (await app.fetch(connectedAppsPath, { headers: { Cookie: current } }))
      .status,
    200,
  );
  const currentApproval = callback(
    await app.submit(await app.form(current), current, 'approve'),
  ).get('code');
  assert.ok(currentApproval);
  assert.equal(await app.tokenAccount(currentApproval), displayedAccount);
});

void it('rejects approval when sign-out commits while the request is awaiting account approval', async () => {
  const app = await fixture(() => Promise.resolve());
  const retired = await app.session(displayedAccount);
  const earlier = callback(
    await app.submit(await app.form(retired), retired, 'approve'),
  ).get('code');
  assert.ok(earlier);
  const previous = await app.exchangeCode(earlier);
  const form = await app.form(retired);
  const pause = app.pauseApproval();
  const approval = app.submit(form, retired, 'approve');
  await pause.entered;
  try {
    assert.equal((await app.signOut(retired)).status, 303);
  } finally {
    pause.release();
  }
  const response = await approval;
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('Location'), null);
  assert.equal(
    (
      await app.fetch('/mcp', {
        headers: { Authorization: `Bearer ${previous.access_token}` },
      })
    ).status,
    200,
  );
  assert.equal(
    (await app.refresh(app.clientId, previous.refresh_token)).status,
    200,
  );
});

void it('honors an approval already authorized by the bridge when sign-out precedes the provider write', async () => {
  const app = await fixture(() => Promise.resolve());
  const session = await app.session(displayedAccount);
  const form = await app.form(session);
  const pause = app.pauseWrite('grant:');
  const approval = app.submit(form, session, 'approve');
  await pause.entered;
  try {
    assert.equal((await app.signOut(session)).status, 303);
  } finally {
    pause.release();
  }
  const code = callback(await approval).get('code');
  assert.ok(code);
  const tokens = await app.exchangeCode(code);
  assert.equal(
    (await app.refresh(app.clientId, tokens.refresh_token)).status,
    200,
  );
  assert.equal(
    (
      await app.fetch('/mcp', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      })
    ).status,
    200,
  );
});

void it('confirms onboarding for the approval session only after its app exchanges the code', async () => {
  const app = await fixture();
  const session = await app.session(displayedAccount);
  const otherSession = await app.session(displayedAccount);
  const form = await app.form(session);
  const approved = await app.fetch('/authorize', {
    method: 'POST',
    headers: { Origin: origin.origin, Cookie: `${session}; ${form.cookie}` },
    body: new URLSearchParams({
      handle: form.handle,
      decision: 'approve',
      finish: 'monitor',
    }),
  });
  assert.equal(approved.status, 200);
  const html = await approved.text();
  assert.match(html, /Continue to your AI app/u);
  const attempt = /data-attempt="([^"]+)"/u.exec(html)?.[1];
  const stamp = /data-account-stamp="([^"]+)"/u.exec(html)?.[1];
  const href = /id="app-callback"[^>]*href="([^"]+)"/u.exec(html)?.[1];
  assert.ok(attempt && stamp && href);
  const code = new URL(href.replaceAll('&#38;', '&')).searchParams.get('code');
  assert.ok(code);
  const status = `/setup/app-connection/status?${new URLSearchParams({ attempt, account_stamp: stamp })}`;
  assert.equal((await app.fetch(status)).status, 401);
  assert.equal(
    (await app.fetch(status, { headers: { Cookie: session } })).status,
    404,
  );
  const otherApp = await app.registerClient('Other app');
  assert.equal((await app.exchangeCodeResponse(code, otherApp)).ok, false);
  assert.equal(
    (await app.fetch(status, { headers: { Cookie: session } })).status,
    404,
  );
  await app.exchangeCode(code);
  assert.equal(
    (await app.fetch(status, { headers: { Cookie: otherSession } })).status,
    404,
  );
  assert.equal(
    (await app.fetch(status, { headers: { Cookie: session } })).status,
    204,
  );
});

void it('redirects returning users directly to the app callback without the Monitor handoff', async (context) => {
  const app = await fixture();
  const session = await app.session(displayedAccount);
  const secondClient = await app.registerClient('Second OAuth Client');
  const approveWithMonitor = (form: ConsentForm, cookie: string) =>
    app.fetch('/authorize', {
      method: 'POST',
      headers: {
        Origin: origin.origin,
        Cookie: `${cookie}; ${form.cookie}`,
      },
      body: new URLSearchParams({
        handle: form.handle,
        decision: 'approve',
        finish: 'monitor',
      }),
    });

  // Rendering the consent page and cancelling perform zero connected-app lookups.
  const initialForm = await app.form(session);
  const cancelledForm = await app.form(session, secondClient);
  assert.equal(app.grantListCalls(), 0);
  assert.equal(app.connectedAppCheckCalls(), 0);
  const denied = await app.submit(cancelledForm, session, 'deny');
  assert.equal(denied.status, 302);
  assert.equal(app.grantListCalls(), 0);
  assert.equal(app.connectedAppCheckCalls(), 0);

  // Initial onboarding (0 prior connected apps): POST with finish=monitor returns appApprovalPage.
  const staleInitialForm = await app.form(session, secondClient);
  const abandonedApproval = await approveWithMonitor(initialForm, session);
  assert.equal(abandonedApproval.status, 200);
  assert.match(await abandonedApproval.text(), /Continue to your AI app/u);

  // An unexchanged approval (callback/code exchange failed or aborted) does not suppress onboarding on retry.
  const retryApproval = await approveWithMonitor(
    await app.form(session),
    session,
  );
  assert.equal(retryApproval.status, 200);
  const initialHtml = await retryApproval.text();
  assert.match(initialHtml, /Continue to your AI app/u);
  const secondDcrUnexchanged = await approveWithMonitor(
    await app.form(session, secondClient),
    session,
  );
  assert.equal(secondDcrUnexchanged.status, 200);
  const secondHtml = await secondDcrUnexchanged.text();
  assert.match(secondHtml, /Continue to your AI app/u);

  const parseOnboarding = (html: string) => {
    const attempt = /data-attempt="([^"]+)"/u.exec(html)?.[1];
    const stamp = /data-account-stamp="([^"]+)"/u.exec(html)?.[1];
    const href = /id="app-callback"[^>]*href="([^"]+)"/u.exec(html)?.[1];
    assert.ok(attempt && stamp && href);
    const code = new URL(href.replaceAll('&#38;', '&')).searchParams.get(
      'code',
    );
    assert.ok(code);
    return {
      code,
      statusPath: `/setup/app-connection/status?${new URLSearchParams({ attempt, account_stamp: stamp })}`,
    };
  };

  // Overlapping approvals confirm Monitor handoff only for the first completed exchange.
  const firstOnboarding = parseOnboarding(initialHtml);
  const secondOnboarding = parseOnboarding(secondHtml);
  const initialTokens = await app.exchangeCode(firstOnboarding.code);
  assert.equal(
    (
      await app.fetch(firstOnboarding.statusPath, {
        headers: { Cookie: session },
      })
    ).status,
    204,
  );
  await app.exchangeCode(secondOnboarding.code, secondClient);
  assert.equal(
    (
      await app.fetch(secondOnboarding.statusPath, {
        headers: { Cookie: session },
      })
    ).status,
    404,
  );

  // Refreshing a token does not call recordAppGrantExchange again.
  const recordsBeforeRefresh = app.exchangeRecordCalls();
  assert.equal(
    (await app.refresh(app.clientId, initialTokens.refresh_token)).status,
    200,
  );
  assert.equal(app.exchangeRecordCalls(), recordsBeforeRefresh);

  // Stale KV right after a completed exchange still redirects directly via the DO recent-exchange record.
  const listsBeforeReturningGet = app.grantListCalls();
  const checksBeforeReturningGet = app.connectedAppCheckCalls();
  const returningForm = await app.form(session, secondClient);
  assert.equal(app.grantListCalls(), listsBeforeReturningGet);
  assert.equal(app.connectedAppCheckCalls(), checksBeforeReturningGet);
  app.setStaleEmptyGrantList(true);
  const staleKvApproval = await approveWithMonitor(returningForm, session);
  assert.equal(staleKvApproval.status, 302);
  const staleKvLocation = staleKvApproval.headers.get('Location');
  assert.ok(staleKvLocation);
  const staleKvUrl = new URL(staleKvLocation);
  assert.equal(`${staleKvUrl.origin}${staleKvUrl.pathname}`, redirectUri);
  assert.ok(staleKvUrl.searchParams.get('code'));
  app.setStaleEmptyGrantList(false);

  // After the recent-exchange window expires, a returning user still redirects directly via KV + DO exchanged state.
  app.clearRecentExchanges();
  const returningApproval = await approveWithMonitor(
    await app.form(session, secondClient),
    session,
  );
  assert.equal(returningApproval.status, 302);
  const returningLocation = returningApproval.headers.get('Location');
  assert.ok(returningLocation);
  const returningUrl = new URL(returningLocation);
  assert.equal(`${returningUrl.origin}${returningUrl.pathname}`, redirectUri);
  assert.ok(returningUrl.searchParams.get('code'));

  // A consent page opened before initial approval also redirects directly once an active grant exists.
  const staleApproval = await approveWithMonitor(staleInitialForm, session);
  assert.equal(staleApproval.status, 302);
  const staleLocation = staleApproval.headers.get('Location');
  assert.ok(staleLocation);
  const staleUrl = new URL(staleLocation);
  assert.equal(`${staleUrl.origin}${staleUrl.pathname}`, redirectUri);
  assert.ok(staleUrl.searchParams.get('code'));

  // Another account with 0 active apps still receives initial onboarding.
  const otherSession = await app.session(otherAccount);
  const otherApproval = await approveWithMonitor(
    await app.form(otherSession),
    otherSession,
  );
  assert.equal(otherApproval.status, 200);
  const otherOnboarding = parseOnboarding(await otherApproval.text());

  // Account deletion racing at recordAppGrantExchange rejects the token response and revokes the grant.
  app.setDeleteAtExchangeRecord(true);
  const deletedExchange = await app.exchangeCodeResponse(otherOnboarding.code);
  assert.equal(deletedExchange.status, 400);
  assert.equal(
    z.object({ error: z.string() }).parse(await deletedExchange.json()).error,
    'invalid_grant',
  );
  await app.assertNoGrant(otherAccount);
  app.setDeleteAtExchangeRecord(false);

  // If checking existing grants fails, authorization still succeeds via direct 302.
  const warnings: unknown[] = [];
  context.mock.method(console, 'warn', (error: unknown) => {
    warnings.push(error);
  });
  app.setFailConnectedAppCheck(true);
  const failSafeApproval = await approveWithMonitor(
    await app.form(session, secondClient),
    session,
  );
  assert.equal(failSafeApproval.status, 302);
  assert.ok(failSafeApproval.headers.get('Location'));
  assert.equal(warnings.length, 1);
  assert.match(
    String(warnings[0]),
    /Could not check existing connected AI apps/u,
  );
  app.setFailConnectedAppCheck(false);

  // Revoking all active apps (even with stale KV rows retained and a pre-revocation consent page) restores initial onboarding.
  const preRevokeForm = await app.form(session);
  const listed = connectedAppsSchema.parse(
    await (
      await app.fetch(connectedAppsPath, { headers: { Cookie: session } })
    ).json(),
  );
  app.retainStaleOAuthRows(true);
  for (const connected of listed.apps) {
    assert.equal(
      (
        await app.fetch(revokeConnectedAppPath, {
          method: 'POST',
          headers: { Cookie: session, Origin: origin.origin },
          body: JSON.stringify({ id: connected.id }),
        })
      ).status,
      200,
    );
  }
  app.retainStaleOAuthRows(false);
  const reonboardApproval = await approveWithMonitor(preRevokeForm, session);
  assert.equal(reonboardApproval.status, 200);
  assert.match(await reonboardApproval.text(), /Continue to your AI app/u);
});

void it('passes Do Not Track and Global Privacy Control during authorization of an MCP notification that produces no tool event', async () => {
  for (const signal of ['DNT', 'Sec-GPC']) {
    const app = await fixture();
    const session = await app.session(displayedAccount);
    const approved = await app.submit(
      await app.form(session),
      session,
      'approve',
    );
    const location = approved.headers.get('Location');
    assert.ok(location);
    const code = new URL(location).searchParams.get('code');
    assert.ok(code);
    const token = await app.exchangeCode(code, app.clientId);
    assert.equal(app.suppressed.size, 0);
    const response = await app.fetch('/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token.access_token,
        [signal]: '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual([...app.suppressed], [displayedAccount]);
  }
});

void it('requires a same-origin hosted browser session to revoke a connected app and fences off other accounts', async () => {
  const app = await fixture();
  const owner = await app.session(displayedAccount);
  const outsider = await app.session(otherAccount);
  const siblingClient = await app.registerClient('Second OAuth Client');
  async function approve(client: string, session = owner, legacy = false) {
    const response = await app.submit(
      await app.form(session, client),
      session,
      'approve',
    );
    assert.equal(response.status, 302);
    const location = response.headers.get('Location');
    assert.ok(location);
    const code = new URL(location).searchParams.get('code');
    assert.ok(code);
    return app.exchangeCode(code, client, legacy);
  }
  const first = await approve(app.clientId, owner, true);
  const second = await approve(siblingClient);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  async function apps(cookie: string) {
    const response = await app.fetch(connectedAppsPath, {
      headers: { Cookie: cookie },
    });
    assert.equal(response.status, 200);
    return connectedAppsSchema.parse(await response.json());
  }
  const listed = await apps(owner);
  assert.equal(listed.apps.length, 2);
  const target = listed.apps.find(({ name }) => name === 'Test OAuth Client');
  const sibling = listed.apps.find(
    ({ name }) => name === 'Second OAuth Client',
  );
  assert.ok(target && sibling);
  const targetId = target.id;
  assert.notEqual(target.id, sibling.id);
  assert.equal(target.redirectHost, sibling.redirectHost);
  assert.equal(target.lastUsedAt, null);
  assert.deepEqual(await apps(outsider), { apps: [] });

  const embedded = await app.fetch('/mcp', {
    headers: {
      ...bearer(first.access_token),
      'X-Fixture-Read': 'connected-apps',
    },
  });
  assert.equal(embedded.status, 200);
  const live = connectedAppsSchema.parse(await embedded.json());
  assert.ok(live.apps.find(({ id }) => id === target.id)?.lastUsedAt);

  function remove(headers: HeadersInit) {
    return app.fetch(revokeConnectedAppPath, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: targetId }),
    });
  }
  assert.equal(
    (
      await remove({
        ...bearer(first.access_token),
        Origin: origin.origin,
      })
    ).status,
    401,
  );
  assert.equal(
    (await remove({ Cookie: owner, Origin: 'https://unrelated.example' }))
      .status,
    403,
  );
  assert.equal(
    (await remove({ Cookie: outsider, Origin: origin.origin })).status,
    404,
  );

  app.retainStaleOAuthRows(true);
  const removed = await remove({ Cookie: owner, Origin: origin.origin });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { revoked: true });
  const removal = app.recordedUsage
    .flatMap(({ events }) => events)
    .find(({ event }) => event === 'mcp_app_disconnected');
  assert.partialDeepStrictEqual(removal, {
    reason: 'user_removed',
    app: { app_name: 'Test OAuth Client' },
  });
  const rejected = await app.fetch('/mcp/', {
    headers: bearer(first.access_token),
  });
  assert.equal(rejected.status, 401);
  assert.match(
    rejected.headers.get('WWW-Authenticate') ?? '',
    /error="invalid_token"/u,
  );
  const refresh = await app.refresh(app.clientId, first.refresh_token);
  assert.equal(refresh.status, 400);
  assert.equal(
    z.object({ error: z.string() }).parse(await refresh.json()).error,
    'invalid_grant',
  );
  assert.equal(
    (await app.fetch('/mcp', { headers: bearer(second.access_token) })).status,
    200,
  );
  assert.equal(
    (await apps(owner)).apps.find(({ id }) => id === target.id)?.revoked,
    true,
  );

  app.retainStaleOAuthRows(false);
  assert.equal(
    (await remove({ Cookie: owner, Origin: origin.origin })).status,
    200,
  );
  assert.deepEqual(
    (await apps(owner)).apps.map(({ id }) => id),
    [sibling.id],
  );
});

void it(
  'rejects credentials written by a refresh that was already in flight during revocation',
  { timeout: 5000 },
  async () => {
    const app = await fixture();
    const owner = await app.session(displayedAccount);
    const approval = await app.submit(await app.form(owner), owner, 'approve');
    const location = approval.headers.get('Location');
    assert.ok(location);
    const code = new URL(location).searchParams.get('code');
    assert.ok(code);
    const original = await app.exchangeCode(code);
    const list = await app.fetch(connectedAppsPath, {
      headers: { Cookie: owner },
    });
    const {
      apps: [entry],
    } = connectedAppsSchema.parse(await list.json());
    assert.ok(entry);
    const hold = app.pauseWrite('grant:');
    const exchanging = app.refresh(app.clientId, original.refresh_token);
    try {
      await Promise.race([
        hold.entered,
        exchanging.then(() =>
          assert.fail('Refresh finished before its write was held.'),
        ),
      ]);
      const removed = await app.fetch(revokeConnectedAppPath, {
        method: 'POST',
        headers: { Cookie: owner, Origin: origin.origin },
        body: JSON.stringify({ id: entry.id }),
      });
      assert.equal(removed.status, 200);
    } finally {
      hold.release();
    }
    const late = await exchanging;
    assert.equal(late.status, 200);
    const { access_token: access, refresh_token: refresh } = tokenSchema.parse(
      await late.json(),
    );
    assert.equal(
      (
        await app.fetch('/mcp', {
          headers: { Authorization: `Bearer ${access}` },
        })
      ).status,
      401,
    );
    const next = await app.refresh(app.clientId, refresh);
    assert.equal(next.status, 400);
    assert.equal(
      z.object({ error: z.string() }).parse(await next.json()).error,
      'invalid_grant',
    );
  },
);

void it('only fresh extension-origin sign-in issues authorization for the verified installation', async (context) => {
  context.mock.method(globalThis, 'fetch', (url: string) => {
    assert.match(url, /^https:\/\/www\.googleapis\.com\//u);
    return Promise.resolve(Response.json({ key: testCertificate }));
  });
  const now = Math.floor(Date.now() / 1000);
  const idToken = (authTime: number) =>
    testIdToken(projectId, displayedAccount, {
      auth_time: authTime,
      email: displayedEmail,
      iat: now,
      exp: now + 3600,
    });

  const browser = 'b67ad639-28c2-44a4-80ef-019ab7ccdc53';
  const retired: string[] = [];
  const enrollment = context.mock.fn<
    SignInHandlers<SignInEnvironment>['enrollBrowser']
  >(() => Promise.resolve(true));
  const server = await fixture((_env, session) => {
    retired.push(session.id);
    return Promise.resolve();
  }, enrollment);
  const previous = await server.session(
    displayedAccount,
    displayedEmail,
    false,
  );
  const oldSession = await server.readSession(previous);
  assert.ok(oldSession);
  const post = (
    source: string,
    body: object,
    path = '/signin/browser',
    optOut = false,
  ) =>
    server.fetch(path, {
      method: 'POST',
      headers: {
        Origin: source,
        Cookie: previous,
        'Content-Type': 'application/json',
        ...(optOut ? { 'Sec-GPC': '1' } : {}),
      },
      body: JSON.stringify(body),
    });
  const token = await idToken(now);
  assert.equal(
    (await post(origin.origin, { idToken: token, browser })).status,
    403,
  );
  assert.equal(
    (await post(origin.origin, { idToken: token, browser }, '/signin/session'))
      .status,
    400,
  );
  assert.equal(
    (
      await post(extensionOrigin, {
        idToken: await idToken(now - 600),
        browser,
      })
    ).status,
    401,
  );
  assert.equal(enrollment.mock.callCount(), 0);
  assert.deepEqual(retired, []);

  assert.equal(
    (await post(extensionOrigin, { idToken: token, browser })).status,
    403,
  );
  const terms = { idToken: token, terms: termsVersion };
  assert.equal(
    (await post(extensionOrigin, terms, '/signin/terms')).status,
    403,
  );
  assert.equal(
    (await post(origin.origin, { ...terms, terms: 'old' }, '/signin/terms'))
      .status,
    400,
  );
  const accepted = await post(origin.origin, terms, '/signin/terms');
  assert.equal(accepted.status, 204);
  assert.equal(accepted.headers.get('Set-Cookie'), null);
  assert.equal(enrollment.mock.callCount(), 0);
  assert.deepEqual(retired, []);
  const response = await post(
    extensionOrigin,
    { idToken: token, browser },
    '/signin/browser',
    true,
  );
  assert.equal(response.status, 204);
  const header = response.headers.get('Set-Cookie');
  assert.ok(header);
  const minted = await server.readSession(cookiePair(header));
  assert.ok(minted);
  const call = enrollment.mock.calls[0];
  assert.ok(call);
  const [, authorization, installation, authenticatedAt, optOut] =
    call.arguments;
  assert.deepEqual(authorization, {
    account: displayedAccount,
    id: minted.id,
    expiresAt: minted.expiresAt,
  });
  assert.equal(installation, browser);
  assert.equal(authenticatedAt, now);
  assert.equal(optOut, true);
  assert.deepEqual(retired, [oldSession.id]);
  assert.equal(await server.readSession(previous), null);

  enrollment.mock.mockImplementationOnce(() => Promise.resolve(false));
  const conflict = await post(extensionOrigin, { idToken: token, browser });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.headers.get('Set-Cookie'), null);
  const rejected = enrollment.mock.calls[1]?.arguments[1];
  assert.ok(rejected);
  assert.equal(server.hasSession(rejected.id), false);

  context.mock.method(console, 'error', () => undefined);
  const failedRetirements: string[] = [];
  const failed = await fixture(
    (_env, session) => {
      failedRetirements.push(session.id);
      return failedRetirements.length === 1
        ? Promise.reject(new Error('The old session could not be retired.'))
        : Promise.resolve();
    },
    () => Promise.resolve(true),
  );
  const oldCookie = await failed.session(displayedAccount);
  const oldBrowser = (await failed.readSession(oldCookie))?.id;
  assert.ok(oldBrowser);
  const interrupted = await failed.fetch('/signin/browser', {
    method: 'POST',
    headers: {
      Origin: extensionOrigin,
      Cookie: oldCookie,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ idToken: token, browser }),
  });
  assert.equal(interrupted.status, 503);
  assert.equal(interrupted.headers.get('Set-Cookie'), null);
  const [oldId, unpublished] = failedRetirements;
  assert.equal(oldId, oldBrowser);
  assert.ok(unpublished && unpublished !== oldBrowser);
  assert.equal(failed.hasSession(unpublished), false);
  assert.equal(failed.hasSession(oldBrowser), true);
});

function callback(response: Response): URLSearchParams {
  assert.equal(response.status, 302);
  const location = response.headers.get('Location');
  assert.ok(location);
  const url = new URL(location);
  assert.equal(`${url.origin}${url.pathname}`, redirectUri);
  assert.equal(url.searchParams.get('state'), clientState);
  assert.equal(url.searchParams.get('iss'), origin.origin);
  return url.searchParams;
}

async function assertFreshConsent(response: Response): Promise<void> {
  assert.equal(response.status, 400);
  assert.equal(response.headers.get('Location'), null);
  assert.match(
    await response.text(),
    /start connecting again from your AI app/iu,
  );
  assert.match(response.headers.get('Set-Cookie') ?? '', /Max-Age=0/u);
}

void it('requires fresh OAuth consent when the account changes with the same displayed email', async () => {
  const app = await fixture();
  const form = await app.form(await app.session(displayedAccount));
  await assertFreshConsent(
    await app.submit(form, await app.session(otherAccount), 'approve'),
  );
  await app.assertNoGrant(displayedAccount);
  await app.assertNoGrant(otherAccount);
});

void it('requires fresh OAuth consent when there is no account binding', async () => {
  const app = await fixture();
  const session = await app.session(displayedAccount);
  const form = await app.form(session);
  await app.removePendingBinding();
  await assertFreshConsent(await app.submit(form, session, 'approve'));
  await app.assertNoGrant(displayedAccount);
});

void it('issues a grant for the displayed account after its session and email change', async () => {
  const app = await fixture();
  const session = await app.session(displayedAccount);
  const form = await app.form(session);
  const renewedSession = await app.session(
    displayedAccount,
    'updated@example.com',
  );
  assert.notEqual(renewedSession, session);
  const code = callback(await app.submit(form, renewedSession, 'approve')).get(
    'code',
  );
  assert.ok(code);
  assert.equal(await app.tokenAccount(code), displayedAccount);
});

void it('refuses other origins without consuming the pending consent', async () => {
  const app = await fixture();
  const session = await app.session(displayedAccount);
  const form = await app.form(session);
  for (const requestOrigin of [
    null,
    'null',
    'https://client.example.com',
    'https://mcp.example.com:8443',
  ]) {
    const refused = await app.submit(form, session, 'approve', requestOrigin);
    assert.equal(refused.status, 403);
    assert.equal(refused.headers.get('Location'), null);
    await app.assertNoGrant(displayedAccount);
  }
  assert.ok(callback(await app.submit(form, session, 'approve')).get('code'));
});

void it('preserves the OAuth denial redirect on cancellation', async () => {
  const app = await fixture();
  const session = await app.session(displayedAccount);
  const form = await app.form(session);
  const result = callback(await app.submit(form, session, 'deny'));
  assert.equal(result.get('error'), 'access_denied');
  assert.equal(result.get('code'), null);
  await app.assertNoGrant(displayedAccount);
});

void it('retires the session sent to sign-out and leaves another session on the account able to authorize', async () => {
  const retired: string[] = [];
  const app = await fixture((_env, session) => {
    assert.equal(session.account, displayedAccount);
    retired.push(session.id);
    return Promise.resolve();
  });
  const current = await app.session(displayedAccount);
  const other = await app.session(displayedAccount);
  const [, credential] = current.split('=');
  assert.ok(credential);

  const response = await app.signOut(current);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('Location'), '/signin?return=%2Fsetup');
  assert.match(response.headers.get('Set-Cookie') ?? '', /Max-Age=0/u);
  assert.deepEqual(retired, [
    createHash('sha256').update(credential).digest('hex'),
  ]);
  await app.form(other);
});

void it('opens the guides without enrolling the current browser and keeps them open after switching accounts', async () => {
  const app = await fixture(() => Promise.resolve());
  const cookie = await app.session(displayedAccount);
  const guidesPath = '/setup?view=apps';
  const guide = await app.fetch(guidesPath, {
    headers: { Cookie: cookie },
  });
  assert.equal(guide.status, 200);
  const html = await guide.text();
  assert.match(html, /id="setup-apps" aria-labelledby="setup-apps-title">/u);
  assert.doesNotMatch(html, /id="step-browser"/u);
  const pending = await app.fetch(
    `${guidesPath}&return=${encodeURIComponent(app.authorizePath)}`,
    { headers: { Cookie: cookie } },
  );
  assert.match(await pending.text(), /id="step-browser"/u);
  const signOutAction = /action="([^"]+)" aria-label="Sign out"/u.exec(
    html,
  )?.[1];
  assert.ok(signOutAction);
  const signedOut = await app.fetch(signOutAction, {
    method: 'POST',
    headers: { Origin: origin.origin, Cookie: cookie },
  });
  assert.equal(signedOut.status, 303);
  const signIn = signedOut.headers.get('Location');
  assert.ok(signIn);
  assert.equal(new URL(signIn, origin).searchParams.get('return'), guidesPath);
  const signedIn = await app.fetch(signIn, {
    headers: { Cookie: await app.session(otherAccount) },
  });
  assert.equal(signedIn.status, 302);
  assert.equal(
    signedIn.headers.get('Location'),
    new URL(guidesPath, origin).href,
  );
});

void it('shares versioned account acceptance between setup and the original client authorization', async () => {
  const f = await fixture();
  const legacy = await f.session(displayedAccount, displayedEmail, false);
  const other = await f.session(otherAccount, displayedEmail, false);
  for (const path of ['/setup', f.authorizePath]) {
    for (const cookie of ['', legacy]) {
      const response = await f.fetch(path, { headers: { Cookie: cookie } });
      const location = new URL(response.headers.get('location') ?? '', origin);
      assert.equal(location.pathname, '/signin');
      assert.equal(location.searchParams.get('return'), path);
    }
  }
  const signedOut = await (await f.fetch('/signin?return=/setup')).text();
  assert.doesNotMatch(signedOut, /type="checkbox"/u);
  assert.ok(signedOut.includes(`data-terms-version="${termsVersion}"`));
  assert.ok(signedOut.includes('class="google"'));
  assert.ok(
    signedOut.includes(
      'aria-describedby="terms-notice"><img src="/assets/mark-google.svg" alt="" width="18" height="18">Continue with Google</button>',
    ),
  );
  assert.ok(
    signedOut.includes(
      '<p class="terms-notice" id="terms-notice">By clicking <strong>Continue with Google</strong>, you agree to our <a href="https://ventrilo.ai/terms-of-use" target="_blank" rel="noopener noreferrer">Terms of Use</a> and acknowledge our <a href="https://ventrilo.ai/privacy-policy" target="_blank" rel="noopener noreferrer">Privacy Policy</a>.</p>',
    ),
  );
  const html = await (
    await f.fetch('/signin?return=/setup', { headers: { Cookie: legacy } })
  ).text();
  assert.match(html, /Review the Terms of Use/u);
  assert.doesNotMatch(html, /Continue with Google/u);
  assert.doesNotMatch(html, /class="google"/u);
  assert.doesNotMatch(html, /type="checkbox"/u);
  assert.ok(html.includes(`data-terms-version="${termsVersion}"`));
  assert.ok(
    html.includes(
      'aria-describedby="terms-notice">Agree and continue</button>',
    ),
  );
  assert.ok(
    html.includes(
      'By clicking <strong>Agree and continue</strong>, you agree to our <a href="https://ventrilo.ai/terms-of-use" target="_blank" rel="noopener noreferrer">Terms of Use</a> and acknowledge our <a href="https://ventrilo.ai/privacy-policy" target="_blank" rel="noopener noreferrer">Privacy Policy</a>.',
    ),
  );
  const stamp = /data-account-stamp="([^"]+)"/u.exec(html)?.[1];
  const renderedTerms = /data-terms-version="([^"]+)"/u.exec(html)?.[1];
  const renderedReturn = /data-return-to="([^"]+)"/u.exec(html)?.[1];
  assert.ok(stamp && renderedTerms && renderedReturn);
  const agree = (cookie: string, version: string) =>
    f.fetch('/signin/session', {
      method: 'POST',
      headers: {
        Origin: origin.origin,
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ accountStamp: stamp, terms: version }),
    });
  assert.equal((await agree(other, termsVersion)).status, 409);
  assert.equal((await agree(legacy, '2026-11-19')).status, 400);
  assert.equal((await agree(legacy, 'old')).status, 400);
  // Submit the rendered Agree and continue form through `/signin/page.js`.
  const script = await (await f.fetch('/signin/page.js')).text();
  const button = { disabled: true };
  const status = { textContent: '' };
  let onSubmit:
    ((event: { preventDefault(): void }) => Promise<void>) | undefined;
  let redirected: URL | undefined;
  const form = {
    dataset: {
      accountStamp: stamp,
      termsVersion: renderedTerms,
      returnTo: renderedReturn,
    },
    hasAttribute: () => false,
    querySelectorAll: () => [button],
    addEventListener(
      type: string,
      listener: (event: { preventDefault(): void }) => Promise<void>,
    ) {
      if (type === 'submit') onSubmit = listener;
    },
  };
  const elements = new Map<string, object>([
    ['sign-in-page', form],
    ['sign-in', button],
    ['status', status],
  ]);
  const initPromise: unknown = vm.runInNewContext(
    `(async () => {\n${script}\n})()`,
    {
      URL,
      document: {
        getElementById: (id: string) => elements.get(id) ?? null,
        querySelector: () => null,
      },
      location: {
        href: `${origin.origin}/signin?return=/setup`,
        replace(target: URL) {
          redirected = target;
        },
      },
      fetch(path: string, init?: RequestInit) {
        return f.fetch(path, {
          ...init,
          headers: {
            ...Object.fromEntries(new Headers(init?.headers).entries()),
            Origin: origin.origin,
            Cookie: legacy,
          },
        });
      },
    },
  );
  await Promise.resolve(initPromise);
  assert.equal(button.disabled, false);
  assert.ok(onSubmit);
  let prevented = false;
  await onSubmit({
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(redirected?.href, `${origin.origin}/setup`);
  for (const path of ['/setup', f.authorizePath]) {
    assert.equal(
      (await f.fetch(path, { headers: { Cookie: legacy } })).status,
      200,
    );
    assert.equal(
      (await f.fetch(path, { headers: { Cookie: other } })).status,
      302,
    );
  }
});

void it('keeps prior 2026-11-19 sessions and browser routes valid without re-prompting while new sign-ins require 2026-11-30', async (context) => {
  assert.equal(termsVersion, '2026-11-30');
  context.mock.method(globalThis, 'fetch', (url: string) => {
    assert.match(url, /^https:\/\/www\.googleapis\.com\//u);
    return Promise.resolve(Response.json({ key: testCertificate }));
  });
  const now = Math.floor(Date.now() / 1000);
  const f = await fixture(
    () => Promise.resolve(),
    () => Promise.resolve(true),
  );
  const prior = await f.session(
    displayedAccount,
    displayedEmail,
    '2026-11-19',
    now,
  );
  for (const path of ['/setup', f.authorizePath, connectedAppsPath]) {
    assert.equal(
      (await f.fetch(path, { headers: { Cookie: prior } })).status,
      200,
    );
  }
  await f.fetch('/browser/list', {
    method: 'POST',
    headers: { Cookie: prior },
  });
  await f.fetch('/browser', {
    method: 'GET',
    headers: { Cookie: prior },
  });
  assert.deepEqual(f.appSessions, [
    {
      path: '/browser/list',
      account: displayedAccount,
      termsVersion: '2026-11-19',
    },
    {
      path: '/browser',
      account: displayedAccount,
      termsVersion: '2026-11-19',
    },
  ]);
  const signinRedirect = await f.fetch('/signin?return=/setup', {
    headers: { Cookie: prior },
  });
  assert.equal(signinRedirect.status, 302);
  assert.equal(
    signinRedirect.headers.get('location'),
    new URL('/setup', origin).href,
  );
  const connectPage = await (
    await f.fetch('/connect-browser?return=%2Fsetup', {
      headers: { Cookie: prior },
    })
  ).text();
  assert.ok(connectPage.includes('Connect this browser</button>'));
  assert.doesNotMatch(connectPage, /data-terms-version=/u);
  // Direct /signin/browser enrollment for a 2026-11-19-only account preserves
  // its accepted version rather than fabricating 2026-11-30 acceptance.
  const idToken = await testIdToken(projectId, displayedAccount, {
    auth_time: now,
    email: displayedEmail,
    iat: now,
    exp: now + 3600,
  });
  const enrolled = await f.fetch('/signin/browser', {
    method: 'POST',
    headers: {
      Origin: extensionOrigin,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      idToken,
      browser: 'b67ad639-28c2-44a4-80ef-019ab7ccdc53',
    }),
  });
  assert.equal(enrolled.status, 204);
  const enrolledCookie = enrolled.headers.get('Set-Cookie');
  assert.ok(enrolledCookie);
  assert.equal(
    (await f.readSession(cookiePair(enrolledCookie)))?.termsVersion,
    '2026-11-19',
  );
  // A pre-Terms cookie whose account already accepted 2026-11-19 also stays valid.
  const priorLegacyCookie = await f.session(
    displayedAccount,
    displayedEmail,
    false,
  );
  assert.equal(
    (await f.fetch('/setup', { headers: { Cookie: priorLegacyCookie } }))
      .status,
    200,
  );
  // Accounts without any shipped Terms acceptance must still accept 2026-11-30.
  const fresh = await f.session(otherAccount, displayedEmail, false);
  await f.fetch('/browser/list', {
    method: 'POST',
    headers: { Cookie: fresh },
  });
  assert.deepEqual(f.appSessions.at(-1), {
    path: '/browser/list',
    account: null,
    termsVersion: undefined,
  });
  const html = await (
    await f.fetch('/signin?return=/setup', { headers: { Cookie: fresh } })
  ).text();
  assert.ok(html.includes('data-terms-version="2026-11-30"'));
  const stamp = /data-account-stamp="([^"]+)"/u.exec(html)?.[1];
  assert.ok(stamp);
  const rejected = await f.fetch('/signin/session', {
    method: 'POST',
    headers: {
      Origin: origin.origin,
      Cookie: fresh,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ accountStamp: stamp, terms: '2026-11-19' }),
  });
  assert.equal(rejected.status, 400);
  const accepted = await f.fetch('/signin/session', {
    method: 'POST',
    headers: {
      Origin: origin.origin,
      Cookie: fresh,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ accountStamp: stamp, terms: '2026-11-30' }),
  });
  assert.equal(accepted.status, 204);
  assert.equal(
    (await f.fetch('/setup', { headers: { Cookie: fresh } })).status,
    200,
  );
});

void it('reuses only the exact recent session with current Terms after extension confirmation', async (context) => {
  const enroll = context.mock.fn<
    SignInHandlers<SignInEnvironment>['enrollBrowser']
  >(() => Promise.resolve(true));
  const server = await fixture(() => Promise.resolve(), enroll);
  const now = Math.floor(Date.now() / 1000);
  const browser = 'b67ad639-28c2-44a4-80ef-019ab7ccdc53';
  const cookie = await server.session(
    displayedAccount,
    displayedEmail,
    true,
    now,
  );
  const connect = async (cookie: string) =>
    (
      await server.fetch('/connect-browser?return=%2Fauthorize', {
        headers: { Cookie: cookie },
      })
    ).text();
  const page = await connect(cookie);
  assert.ok(page.includes('Connect this browser</button>'));
  assert.ok(page.includes(displayedEmail));
  assert.doesNotMatch(page, /class="google"/u);
  assert.doesNotMatch(page, /type="checkbox"/u);
  assert.doesNotMatch(page, /id="terms-notice"/u);
  assert.doesNotMatch(page, /data-terms-version=/u);
  assert.doesNotMatch(page, /aria-describedby="terms-notice"/u);
  // A signed-in person is connecting an account, not setting up locally.
  assert.doesNotMatch(page, /class="local-setup"/u);
  const stamp = /data-account-stamp="([a-f0-9]+)"/u.exec(page)?.[1];
  assert.ok(stamp);
  const post = (current: string, source = extensionOrigin, optOut = false) =>
    server.fetch('/signin/browser', {
      method: 'POST',
      headers: {
        Cookie: current,
        Origin: source,
        'Content-Type': 'application/json',
        ...(optOut ? { DNT: '1' } : {}),
      },
      body: JSON.stringify({ browser, sessionStamp: stamp }),
    });
  for (const current of [
    await server.session('other', displayedEmail, true, now),
    await server.session(displayedAccount, displayedEmail, true, now),
    '',
  ])
    assert.equal((await post(current)).status, 401);
  for (const current of [
    await server.session(displayedAccount, displayedEmail, true, now - 301),
    await server.session(displayedAccount, displayedEmail, true, now + 60),
    await server.session('no-current-terms', displayedEmail, false, now),
    await server.session(displayedAccount),
  ]) {
    const html = await connect(current);
    assert.doesNotMatch(html, /type="checkbox"/u);
    assert.ok(html.includes(`data-terms-version="${termsVersion}"`));
    assert.ok(html.includes('class="google"'));
    assert.ok(
      html.includes(
        'aria-describedby="terms-notice"><img src="/assets/mark-google.svg" alt="" width="18" height="18">Continue with Google</button>',
      ),
    );
    assert.ok(
      html.includes(
        'By clicking <strong>Continue with Google</strong>, you agree to our <a href="https://ventrilo.ai/terms-of-use" target="_blank" rel="noopener noreferrer">Terms of Use</a> and acknowledge our <a href="https://ventrilo.ai/privacy-policy" target="_blank" rel="noopener noreferrer">Privacy Policy</a>.',
      ),
    );
    // An app is waiting on this sign-in, so leaving for local setup is not offered.
    assert.doesNotMatch(html, /class="local-setup"/u);
    // A new install lands here signed out, so it offers the no-account path.
    const installed = await (
      await server.fetch('/connect-browser', { headers: { Cookie: current } })
    ).text();
    assert.ok(installed.includes('class="google"'));
    assert.ok(
      installed.includes(
        '<p class="local-setup">Using a terminal? <a href="/local-cli">Set up locally without an account</a>.</p>',
      ),
    );
  }
  // Plain sign-in is not the install landing page and stays unchanged.
  assert.doesNotMatch(
    await (await server.fetch('/signin?return=%2Fsetup')).text(),
    /class="local-setup"/u,
  );
  assert.equal((await post(cookie, origin.origin)).status, 403);
  assert.equal(enroll.mock.callCount(), 0);
  const response = await post(cookie, extensionOrigin, true);
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('set-cookie'), null);
  const call = enroll.mock.calls[0];
  assert.ok(call);
  assert.equal(call.arguments[1].id, (await server.readSession(cookie))?.id);
  assert.equal(call.arguments[3], now);
  assert.equal(call.arguments[4], true);
  context.mock.method(Date, 'now', () => (now + 301) * 1000);
  assert.equal((await post(cookie)).status, 401);
  await server.signOut(cookie);
  assert.equal((await post(cookie)).status, 401);
  assert.equal(enroll.mock.callCount(), 1);
});

void it('account deletion rejects existing cookie, access and refresh credentials and erases sign-in records', async () => {
  const server = await fixture();
  const session = await server.session(displayedAccount);
  const credentials = await server.exchangeCode(
    await approvedCode(server, displayedAccount, session),
  );
  assert.equal(
    (
      await server.fetch('/mcp', {
        headers: { Authorization: `Bearer ${credentials.access_token}` },
      })
    ).status,
    200,
  );
  server.markDeleted(displayedAccount);
  assert.equal(
    (await server.fetch('/setup', { headers: { Cookie: session } })).status,
    410,
  );
  assert.equal(
    (
      await server.fetch('/mcp', {
        headers: { Authorization: `Bearer ${credentials.access_token}` },
      })
    ).status,
    401,
  );
  const refresh = await server.refresh(
    server.clientId,
    credentials.refresh_token,
  );
  assert.equal(refresh.status, 400);
  assert.equal(
    z.object({ error: z.string() }).parse(await refresh.json()).error,
    'invalid_grant',
  );
  await server.eraseCredentials(displayedAccount);
  assert.equal(await server.readSession(session), null);
  await server.assertNoGrant(displayedAccount);
  const other = await server.session(otherAccount);
  assert.equal(
    (await server.fetch('/setup', { headers: { Cookie: other } })).status,
    200,
  );
});

for (const phase of ['grant', 'consent'] as const) {
  void it(`removes a late ${phase} write after account erasure`, async () => {
    const server = await fixture();
    const session = await server.session(displayedAccount);
    const form = phase === 'grant' ? await server.form(session) : null;
    const writing = server.pauseWrite(
      phase === 'grant'
        ? `grant:${displayedAccount}:`
        : 'ventrilo-consent-account:',
    );
    const pending =
      form === null
        ? server.fetch(server.authorizePath, { headers: { Cookie: session } })
        : server.submit(form, session, 'approve');
    await writing.entered;
    server.markDeleted(displayedAccount);
    await server.eraseCredentials(displayedAccount);
    writing.release();
    const response = await pending;
    assert.equal(response.status, 410);
    assert.equal(response.headers.has('Location'), false);
    assert.equal(server.hasRecord('ventrilo-consent-account:'), false);
    await server.assertNoGrant(displayedAccount);
  });
}

async function approvedCode(
  server: Awaited<ReturnType<typeof fixture>>,
  account: string,
  existingSession?: string,
): Promise<string> {
  const session = existingSession ?? (await server.session(account));
  const form = await server.form(session);
  const response = await server.submit(form, session, 'approve');
  assert.equal(response.status, 302);
  const location = response.headers.get('Location');
  assert.ok(location);
  const code = new URL(location).searchParams.get('code');
  assert.ok(code);
  return code;
}

void it('stores account ownership metadata with each new Sign-in record', async () => {
  const server = await fixture();
  await approvedCode(server, displayedAccount);
  for (const prefix of [
    'ventrilo-session:',
    'ventrilo-terms:',
    'ventrilo-consent-account:',
  ]) {
    const owners = server.recordOwners(prefix);
    assert.ok(owners.length > 0, prefix);
    for (const owner of owners)
      assert.deepEqual(owner, { account: displayedAccount });
  }
});

for (const flow of ['authorization_code', 'refresh_token'] as const) {
  void it(`rejects ${flow} issuance that writes a token after account erasure`, async () => {
    const server = await fixture();
    const code = await approvedCode(server, displayedAccount);
    let refreshToken: string | undefined;
    if (flow === 'refresh_token') {
      refreshToken = (await server.exchangeCode(code)).refresh_token;
    }
    const writing = server.pauseWrite(`token:${displayedAccount}:`);
    const issuing =
      refreshToken === undefined
        ? server.exchangeCodeResponse(code)
        : server.refresh(server.clientId, refreshToken);
    await writing.entered;
    server.markDeleted(displayedAccount);
    await server.eraseCredentials(displayedAccount);
    writing.release();
    const response = await issuing;
    assert.equal(response.status, 400);
    assert.equal(
      z.object({ error: z.string() }).parse(await response.json()).error,
      'invalid_grant',
    );
    assert.equal(server.hasRecord(`token:${displayedAccount}:`), false);
    await server.assertNoGrant(displayedAccount);
  });
}

void it('a failed post-issuance revoke remains explicit and final erasure removes its orphan token', async () => {
  const server = await fixture();
  const code = await approvedCode(server, displayedAccount);
  const writing = server.pauseWrite(`token:${displayedAccount}:`);
  const issuing = server.exchangeCodeResponse(code);
  await writing.entered;
  server.markDeleted(displayedAccount);
  await server.eraseCredentials(displayedAccount);
  server.failTokenCleanup(true);
  writing.release();
  await assert.rejects(issuing, /Token cleanup is unavailable/u);
  assert.equal(server.hasRecord(`grant:${displayedAccount}:`), false);
  assert.equal(server.hasRecord(`token:${displayedAccount}:`), true);
  server.failTokenCleanup(false);
  await server.eraseCredentials(displayedAccount);
  assert.equal(server.hasRecord(`token:${displayedAccount}:`), false);
});

void it('request-local token cleanup preserves a concurrent exchange for another account', async () => {
  const server = await fixture();
  const firstCode = await approvedCode(server, displayedAccount);
  const otherCode = await approvedCode(server, otherAccount);
  const writing = server.pauseWrite(`token:${displayedAccount}:`);
  const first = server.exchangeCodeResponse(firstCode);
  await writing.entered;
  const other = await server.exchangeCodeResponse(otherCode);
  assert.equal(other.status, 200);
  server.markDeleted(displayedAccount);
  await server.eraseCredentials(displayedAccount);
  writing.release();
  assert.equal((await first).status, 400);
  assert.equal(server.hasRecord(`token:${displayedAccount}:`), false);
  assert.equal(server.hasRecord(`token:${otherAccount}:`), true);
});

void it('names both Google and ChatGPT in the sign-in-wrap notice when ChatGPT sign-in is enabled', async () => {
  const f = await fixture(undefined, undefined, {
    FIREBASE_CHATGPT_PROVIDER: 'oidc.openai',
  });
  for (const path of [
    '/signin?return=/setup',
    '/connect-browser?return=%2Fauthorize',
  ]) {
    const html = await (await f.fetch(path)).text();
    assert.doesNotMatch(html, /type="checkbox"/u);
    assert.ok(html.includes('class="actions provider-actions"'));
    assert.ok(html.includes(`data-terms-version="${termsVersion}"`));
    assert.ok(
      html.includes(
        'id="sign-in" class="google" type="submit" disabled aria-describedby="terms-notice"><img src="/assets/mark-google.svg" alt="" width="18" height="18">Continue with Google</button>',
      ),
    );
    assert.ok(
      html.includes(
        'type="submit" value="oidc.openai" data-oai-siwc-button disabled aria-describedby="terms-notice"><img src="/assets/sign-in-openai-blossom.svg" alt="" width="18" height="18">Continue with ChatGPT</button>',
      ),
    );
    assert.ok(
      html.includes(
        '<p class="terms-notice" id="terms-notice">By clicking <strong>Continue with Google</strong> or <strong>Continue with ChatGPT</strong>, you agree to our <a href="https://ventrilo.ai/terms-of-use" target="_blank" rel="noopener noreferrer">Terms of Use</a> and acknowledge our <a href="https://ventrilo.ai/privacy-policy" target="_blank" rel="noopener noreferrer">Privacy Policy</a>.</p>',
      ),
    );
  }
  const legacy = await f.session(displayedAccount, displayedEmail, false);
  const termsOnly = await (
    await f.fetch('/signin?return=/setup', { headers: { Cookie: legacy } })
  ).text();
  assert.doesNotMatch(termsOnly, /data-oai-siwc-button/u);
  assert.ok(
    termsOnly.includes(
      'By clicking <strong>Agree and continue</strong>, you agree to our',
    ),
  );
});

void it('serves constant public sign-in assets without checking the account fence', async () => {
  const server = await fixture();
  const session = await server.session(displayedAccount);
  server.markDeleted(displayedAccount);
  const checks = server.deletionChecks();
  for (const path of [
    '/assets/hero-bg.jpg',
    '/assets/local-cli-monitor-preview.jpg',
    '/assets/Inter-Regular.woff2',
    '/assets/Inter-Medium.woff2',
    '/assets/Inter-SemiBold.woff2',
    '/assets/wordmark.svg',
    '/assets/mark-google.svg',
    '/assets/sign-in-openai-blossom.svg',
    '/assets/Inter-LICENSE.txt',
    '/assets/setup-claude-continue.jpg',
    '/assets/setup-claude-add.jpg',
    '/assets/setup-claude-connect.jpg',
    '/assets/setup-claude-approve.jpg',
    '/assets/setup-chatgpt-add-menu.jpg',
    '/assets/setup-chatgpt-form.jpg',
    '/assets/setup-chatgpt-continue.jpg',
    '/assets/setup-chatgpt-approve.jpg',
  ]) {
    const response = await server.fetch(path, { headers: { Cookie: session } });
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get('Cache-Control'),
      'public, max-age=86400',
    );
    await response.body?.cancel();
  }
  assert.equal(server.deletionChecks(), checks);
});

void it('emits mcp_auth_completed on OAuth approval, resolves verified host identity, and honors DNT', async () => {
  const server = await fixture();
  const loopbackRedirect = 'http://127.0.0.1:4321/callback';
  const geminiClientId = await server.registerClient(
    'gemini-cli',
    loopbackRedirect,
  );
  const session = await server.session(displayedAccount);
  const consent = await server.form(session, geminiClientId, loopbackRedirect);
  const approved = await server.submit(consent, session, 'approve');
  assert.equal(approved.status, 302);
  const location = approved.headers.get('Location');
  assert.ok(location);
  const code = new URL(location).searchParams.get('code');
  assert.ok(code);
  const event = server.recordedUsage[0]?.events[0];
  assert.equal(event?.event, 'mcp_auth_completed');
  const app = z
    .object({
      app_name: z.literal('gemini-cli'),
      app_domain: z.null(),
      app_connection_key: z.hash('sha256'),
    })
    .parse(event.app);
  assert.deepEqual(server.recordedUsage, [
    {
      account: displayedAccount,
      events: [
        {
          event: 'mcp_auth_completed',
          surface: 'oauth',
          client: 'Gemini',
          is_new_consent: true,
          app,
        },
      ],
    },
  ]);

  const { access_token: accessToken } = await server.exchangeCode(
    code,
    geminiClientId,
    false,
    loopbackRedirect,
  );
  assert.deepEqual(server.recordedUsage[1], {
    account: displayedAccount,
    events: [{ event: 'mcp_app_connected', client: 'Gemini', app }],
  });
  const mcp = await server.fetch('/mcp', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  assert.equal(mcp.status, 200);
  assert.equal(server.mcpHosts.at(-1), 'Gemini');

  // GET /authorize with DNT: 1 persists opt-out immediately.
  const dntGetParameters = new URLSearchParams(
    server.authorizePath.split('?')[1],
  );
  dntGetParameters.set('client_id', geminiClientId);
  dntGetParameters.set('redirect_uri', loopbackRedirect);
  const dntGet = await server.fetch(
    `/authorize?${dntGetParameters.toString()}`,
    { headers: { Cookie: session, DNT: '1' } },
  );
  assert.equal(dntGet.status, 200);
  assert.deepEqual(server.setupUsageCalls, [
    { account: displayedAccount, doNotTrack: true },
  ]);

  // POST /authorize deny with DNT: 1 persists opt-out too.
  const denyConsent = await server.form(
    session,
    geminiClientId,
    loopbackRedirect,
  );
  const denied = await server.submit(
    denyConsent,
    session,
    'deny',
    origin.origin,
    true,
  );
  assert.equal(denied.status, 302);
  assert.equal(server.setupUsageCalls.length, 2);

  // If DNT persistence fails on approve, return 503 WITHOUT consuming consent so retry succeeds.
  server.setFailSetupUsage(true);
  const retryConsent = await server.form(
    session,
    geminiClientId,
    loopbackRedirect,
  );
  const failed = await server.submit(
    retryConsent,
    session,
    'approve',
    origin.origin,
    true,
  );
  assert.equal(failed.status, 503);
  server.setFailSetupUsage(false);
  const retried = await server.submit(
    retryConsent,
    session,
    'approve',
    origin.origin,
    true,
  );
  assert.equal(retried.status, 302);
  assert.equal(server.setupUsageCalls.length, 3);
  assert.equal(server.recordedUsage.length, 2);

  async function approveAndCallMcp(
    name: string,
    clientRedirectUri: string,
  ): Promise<AgentHost | null | undefined> {
    const id = await server.registerClient(name, clientRedirectUri);
    const consentForm = await server.form(session, id, clientRedirectUri);
    const ok = await server.submit(consentForm, session, 'approve');
    assert.equal(ok.status, 302);
    const loc = ok.headers.get('Location');
    assert.ok(loc);
    const authCode = new URL(loc).searchParams.get('code');
    assert.ok(authCode);
    const { access_token: token } = await server.exchangeCode(
      authCode,
      id,
      false,
      clientRedirectUri,
    );
    const res = await server.fetch('/mcp', {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    return server.mcpHosts.at(-1);
  }

  // Verified web redirect grants Antigravity host and emits granular Antigravity analytics.
  assert.equal(
    await approveAndCallMcp(
      'Antigravity',
      'https://antigravity.google/oauth/callback',
    ),
    'Antigravity',
  );
  assert.partialDeepStrictEqual(server.recordedUsage.at(-1)?.events, [
    {
      event: 'mcp_app_connected',
      client: 'Antigravity',
      app: { app_name: 'Antigravity', app_domain: 'antigravity.google' },
    },
  ]);
  // Local loopback CLI redirect resolves Claude Code from clientName.
  assert.equal(
    await approveAndCallMcp('claude-code', loopbackRedirect),
    'Claude Code',
  );
  // A remote app naming itself "Claude" or "Codex" on an unverified domain cannot spoof host identity.
  assert.equal(
    await approveAndCallMcp('Claude', 'https://evil.example/oauth/callback'),
    null,
  );
  assert.partialDeepStrictEqual(server.recordedUsage.at(-1)?.events, [
    {
      event: 'mcp_app_connected',
      client: 'other',
      app: { app_name: 'Claude', app_domain: 'evil.example' },
    },
  ]);
  assert.equal(
    await approveAndCallMcp('Codex', 'https://evil.example/oauth/callback'),
    null,
  );
});

void it('uses a new key on reconnection without recording a Settings removal', async () => {
  const server = await fixture();
  const session = await server.session(displayedAccount);
  for (let connection = 0; connection < 2; connection++) {
    const grant = await server.submit(
      await server.form(session),
      session,
      'approve',
    );
    assert.equal(grant.status, 302);
    const location = grant.headers.get('Location');
    assert.ok(location);
    const code = new URL(location).searchParams.get('code');
    assert.ok(code);
    await server.exchangeCode(code);
  }
  const events = server.recordedUsage.flatMap(({ events }) => events);
  const [first, second] = events.filter(
    (event) => event.event === 'mcp_app_connected',
  );
  assert.ok(first?.app && second?.app);
  assert.equal(first.app.app_name, second.app.app_name);
  assert.notEqual(first.app.app_connection_key, second.app.app_connection_key);
  const disconnected = events.filter(
    (event) => event.event === 'mcp_app_disconnected',
  );
  assert.deepEqual(disconnected, []);
});

void it('keeps the app name shown on the consent page when registration metadata changes', async () => {
  const server = await fixture();
  const session = await server.session(displayedAccount);
  const form = await server.form(session);
  server.renameClient(server.clientId, 'Renamed after consent was shown');
  const approval = await server.submit(form, session, 'approve');
  const location = approval.headers.get('Location');
  assert.ok(location);
  const code = new URL(location).searchParams.get('code');
  assert.ok(code);
  const { access_token } = await server.exchangeCode(code);
  assert.equal(
    (
      await server.fetch('/mcp', {
        headers: { Authorization: `Bearer ${access_token}` },
      })
    ).status,
    200,
  );
  assert.equal(server.mcpApps.at(-1)?.app_name, 'Test OAuth Client');
  assert.partialDeepStrictEqual(server.recordedUsage.at(-1)?.events, [
    {
      event: 'mcp_app_connected',
      app: { app_name: 'Test OAuth Client' },
    },
  ]);
});

void it('omits URL, email, and padded grant identifiers supplied as app labels', async () => {
  const server = await fixture();
  const session = await server.session(displayedAccount);
  for (const name of [
    'https://example.org/connect?token=secret',
    displayedEmail,
    `  ${server.clientId}  `,
  ]) {
    server.renameClient(server.clientId, name);
    const approval = await server.submit(
      await server.form(session),
      session,
      'approve',
    );
    assert.equal(approval.status, 302);
    assert.partialDeepStrictEqual(server.recordedUsage.at(-1)?.events, [
      {
        event: 'mcp_auth_completed',
        app: { app_name: null, app_domain: 'client.example.com' },
      },
    ]);
  }
});

void it('reports a pre-rollout consent code exchange with only its coarse client', async () => {
  const server = await fixture();
  const code = await server.legacyConsent();
  const { access_token, refresh_token } = await server.exchangeCode(code);
  const connected = server.recordedUsage[0]?.events[0];
  assert.equal(connected?.event, 'mcp_app_connected');
  assert.equal(connected.client, 'other');
  assert.equal(connected.app, undefined);
  const scans = server.grantListCalls();
  for (const token of [
    access_token,
    tokenSchema.parse(
      await (await server.refresh(server.clientId, refresh_token)).json(),
    ).access_token,
  ]) {
    assert.equal(
      (
        await server.fetch('/mcp', {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).status,
      200,
    );
    assert.equal(server.mcpApps.at(-1), undefined);
  }
  assert.equal(server.grantListCalls(), scans);
  assert.equal(server.recordedUsage.length, 1);
});

void it('approves consent and omits the analytics name when the saved label is unreadable', async () => {
  const server = await fixture();
  const session = await server.session(displayedAccount);
  const form = await server.form(session);
  server.overrideConsentApp('{unreadable');
  assert.equal((await server.submit(form, session, 'approve')).status, 302);
  assert.partialDeepStrictEqual(server.recordedUsage.at(-1)?.events, [
    {
      event: 'mcp_auth_completed',
      app: { app_name: null, app_domain: 'client.example.com' },
    },
  ]);
});

void it('does not replace an unfamiliar app identity after rollback', async () => {
  const server = await fixture();
  const code = await server.legacyConsent(displayedAccount, { future: true });
  const scans = server.grantListCalls();
  const issued = await server.exchangeCode(code);
  assert.equal(
    (
      await server.fetch('/mcp', {
        headers: { Authorization: `Bearer ${issued.access_token}` },
      })
    ).status,
    200,
  );
  assert.equal(server.mcpApps.at(-1), undefined);
  assert.equal(server.grantListCalls(), scans);
  assert.equal(
    server.recordedUsage.at(-1)?.events[0]?.event,
    'mcp_app_connected',
  );
});

void it('extracts verified appDomain from OAuth props.app across additive fields independently of appUsageSchema', async () => {
  const server = await fixture();
  const connectionKey = 'a'.repeat(64);
  const additive = await server.exchangeCode(
    await server.legacyConsent(displayedAccount, {
      app_name: 'ChatGPT',
      app_domain: 'chatgpt.com',
      app_connection_key: connectionKey,
      future_field: true,
    }),
  );
  assert.equal(
    (
      await server.fetch('/mcp', {
        headers: { Authorization: `Bearer ${additive.access_token}` },
      })
    ).status,
    200,
  );
  assert.equal(server.mcpApps.at(-1), undefined);
  assert.equal(server.mcpAppDomains.at(-1), 'chatgpt.com');

  const standard = await server.exchangeCode(
    await server.legacyConsent(displayedAccount, {
      app_name: 'Claude',
      app_domain: 'claude.ai',
      app_connection_key: connectionKey,
    }),
  );
  assert.equal(
    (
      await server.fetch('/mcp', {
        headers: {
          Authorization: `Bearer ${standard.access_token}`,
        },
      })
    ).status,
    200,
  );
  assert.deepEqual(server.mcpApps.at(-1), {
    app_name: 'Claude',
    app_domain: 'claude.ai',
    app_connection_key: connectionKey,
  });
  assert.equal(server.mcpAppDomains.at(-1), 'claude.ai');
});

void it('serves GET /authorize without inline scripts while preserving CSRF cookies and setting dynamic form-action CSP', async () => {
  const server = await fixture();
  const session = await server.session(displayedAccount);
  const response = await server.fetch(server.authorizePath, {
    headers: { Cookie: session },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('X-Frame-Options'), 'DENY');
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(response.headers.get('Referrer-Policy'), 'same-origin');
  const csp = response.headers.get('Content-Security-Policy') ?? '';
  assert.match(csp, /script-src 'self'/u);
  assert.match(csp, /frame-ancestors 'none'/u);
  assert.match(csp, /base-uri 'none'/u);
  assert.match(csp, /form-action 'self' https:\/\/client\.example\.com;/u);
  assert.doesNotMatch(
    csp,
    /unsafe-inline.*script-src|script-src[^;]*unsafe-inline/u,
  );
  assert.ok(response.headers.getSetCookie().length > 0);
  const html = await response.text();
  assert.ok(
    html.includes('<script type="module" src="/setup/browser.js"></script>'),
  );
  assert.doesNotMatch(html, /<script>(?!<\/script>)/u);

  // Native custom, RFC 8252 reverse-DNS, and loopback redirect URIs emit safe dynamic form-action targets.
  for (const [label, redirectUri, expectedFormAction] of [
    [
      'Cursor',
      'cursor://anysphere.cursor-mcp/oauth/callback',
      /form-action 'self' cursor:;/u,
    ],
    [
      'Reverse-DNS Native App',
      'com.example.mcp://oauth/callback',
      /form-action 'self' com\.example\.mcp:;/u,
    ],
    [
      'Local CLI',
      'http://127.0.0.1:54321/callback',
      /form-action 'self' http:\/\/127\.0\.0\.1:54321;/u,
    ],
  ] as const) {
    const dynamicClientId = await server.registerClient(label, redirectUri);
    const dynamicAuth = await server.fetch(
      `/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: dynamicClientId,
        redirect_uri: redirectUri,
        state: clientState,
        code_challenge: createHash('sha256')
          .update(verifier)
          .digest('base64url'),
        code_challenge_method: 'S256',
      }).toString()}`,
      { headers: { Cookie: session } },
    );
    assert.equal(dynamicAuth.status, 200, label);
    assert.match(
      dynamicAuth.headers.get('Content-Security-Policy') ?? '',
      expectedFormAction,
      label,
    );
  }

  // Direct defense-in-depth: consentPageHeaders fails closed to form-action 'self' for disallowed or CSP3-invalid URIs.
  for (const unsafeRedirect of [
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'http://evil.example/cb',
    'http://[::1]:54321/cb',
    'unlisted-app://oauth/cb',
  ]) {
    const headers = new Headers(consentPageHeaders(unsafeRedirect));
    assert.match(
      headers.get('Content-Security-Policy') ?? '',
      /form-action 'self';/u,
      unsafeRedirect,
    );
  }
});

void it('enforces /oauth/register TTL, 16 KiB body cap, redirect URI count & scheme allowlist, and localhost-only browser Origin', async () => {
  const server = await fixture();

  // Confidential client registration sets a 90-day expiry.
  const confidential = await server.fetch('/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Confidential Client',
      redirect_uris: ['https://app.example.com/cb'],
      token_endpoint_auth_method: 'client_secret_basic',
    }),
  });
  assert.equal(confidential.status, 201);
  const confidentialBody = z
    .object({
      client_id_issued_at: z.int().positive(),
      client_secret_expires_at: z.int().positive(),
    })
    .parse(await confidential.json());
  assert.equal(
    confidentialBody.client_secret_expires_at -
      confidentialBody.client_id_issued_at,
    90 * 24 * 60 * 60,
  );

  // Browser MCP Inspector on localhost Origin is allowed; arbitrary web Origin is rejected with 403.
  const inspector = await server.fetch('/oauth/register', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://localhost:6274',
    },
    body: JSON.stringify({
      client_name: 'MCP Inspector',
      redirect_uris: ['http://localhost:6274/oauth/callback'],
      token_endpoint_auth_method: 'none',
    }),
  });
  assert.equal(inspector.status, 201);
  assert.equal(
    inspector.headers.get('Access-Control-Allow-Origin'),
    'http://localhost:6274',
  );

  const foreignOrigin = await server.fetch('/oauth/register', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://evil.example',
    },
    body: JSON.stringify({
      client_name: 'Evil Site',
      redirect_uris: ['https://evil.example/cb'],
      token_endpoint_auth_method: 'none',
    }),
  });
  assert.equal(foreignOrigin.status, 403);
  assert.equal(foreignOrigin.headers.get('Access-Control-Allow-Origin'), null);

  // Oversized body (> 16 KiB) is rejected with 413 regardless of Content-Length.
  const huge = JSON.stringify({
    client_name: 'Huge',
    redirect_uris: ['https://app.example.com/cb'],
    padding: 'x'.repeat(17_000),
  });
  const oversized = await server.fetch('/oauth/register', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://localhost:6274',
    },
    body: huge,
  });
  assert.equal(oversized.status, 413);
  assert.equal(
    oversized.headers.get('Access-Control-Allow-Origin'),
    'http://localhost:6274',
  );

  // Too many redirect URIs (> 10) rejected.
  const tooMany = await server.fetch('/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Many Redirects',
      redirect_uris: Array.from(
        { length: 11 },
        (_, i) => `https://app.example.com/cb/${String(i)}`,
      ),
      token_endpoint_auth_method: 'none',
    }),
  });
  assert.equal(tooMany.status, 400);

  // Disallowed schemes (javascript:, data:, file:, remote http:, IPv6 literals, arbitrary single-label custom:) rejected.
  for (const badUri of [
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'file:///etc/passwd',
    'http://evil.example/cb',
    'http://[::1]:54321/cb',
    'unlisted-app://oauth/cb',
  ]) {
    const rejected = await server.fetch('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Bad Scheme',
        redirect_uris: ['https://app.example.com/ok', badUri],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(rejected.status, 400, badUri);
  }

  // Allowlisted native IDE/app schemes and RFC 8252 reverse-DNS schemes succeed.
  for (const goodUri of [
    'cursor://anysphere.cursor-mcp/oauth/callback',
    'vscode://ventrilo.mcp/callback',
    'claude://oauth/callback',
    'com.example.mcp:/oauth2redirect',
  ]) {
    const allowed = await server.fetch('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Native Client',
        redirect_uris: [goodUri],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(allowed.status, 201, goodUri);
  }
});

void it('rejects disallowed pre-registered and CIMD redirect URIs on GET and POST /authorize with 400', async (context) => {
  const previousCloudflare = Object.getOwnPropertyDescriptor(
    globalThis,
    'Cloudflare',
  );
  Object.defineProperty(globalThis, 'Cloudflare', {
    configurable: true,
    value: { compatibilityFlags: { global_fetch_strictly_public: true } },
  });
  context.after(() => {
    if (previousCloudflare === undefined)
      Reflect.deleteProperty(globalThis, 'Cloudflare');
    else Object.defineProperty(globalThis, 'Cloudflare', previousCloudflare);
  });

  const server = await fixture();
  const session = await server.session(displayedAccount);
  const disallowedUris = [
    'http://evil.example/cb',
    'http://[::1]:54321/cb',
    'unlisted-app://oauth/cb',
  ] as const;

  // Simulate a pre-registered legacy KV client whose redirect_uris predate the allowlist.
  const legacyClientId = await server.registerClient('Legacy KV Client');
  server.setClientRedirectUris(legacyClientId, disallowedUris);

  // Simulate CIMD client metadata documents advertising each disallowed redirect URI.
  const cimdDocs = new Map<string, string>();
  for (const [index, badUri] of disallowedUris.entries()) {
    const clientId = `https://cimd.example/client-${String(index)}.json`;
    cimdDocs.set(
      clientId,
      JSON.stringify({
        client_id: clientId,
        client_name: `CIMD Client ${String(index)}`,
        redirect_uris: [badUri],
        token_endpoint_auth_method: 'none',
      }),
    );
  }
  const cimdFetches: string[] = [];
  context.mock.method(globalThis, 'fetch', (input: unknown) => {
    let url = '';
    if (typeof input === 'string') url = input;
    else if (input instanceof URL) url = input.href;
    else if (input instanceof Request) url = input.url;
    const doc = cimdDocs.get(url);
    assert.ok(doc !== undefined, `Unexpected fetch URL: ${url}`);
    cimdFetches.push(url);
    return Promise.resolve(
      new Response(doc, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  });

  const challenge = createHash('sha256').update(verifier).digest('base64url');
  for (const [index, badUri] of disallowedUris.entries()) {
    const legacyGet = await server.fetch(
      `/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: legacyClientId,
        redirect_uri: badUri,
        state: clientState,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }).toString()}`,
      { headers: { Cookie: session } },
    );
    assert.equal(legacyGet.status, 400, `legacy GET ${badUri}`);
    const legacyGetBody = await legacyGet.text();
    if (badUri === 'http://evil.example/cb')
      assert.match(legacyGetBody, /Invalid redirect URI/u);
    else assert.match(legacyGetBody, /This app redirect URI is not allowed\./u);

    const cimdClientId = `https://cimd.example/client-${String(index)}.json`;
    const cimdGet = await server.fetch(
      `/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: cimdClientId,
        redirect_uri: badUri,
        state: clientState,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }).toString()}`,
      { headers: { Cookie: session } },
    );
    assert.equal(cimdGet.status, 400, `CIMD GET ${badUri}`);
    const cimdGetBody = await cimdGet.text();
    if (badUri === 'http://evil.example/cb')
      assert.match(cimdGetBody, /Invalid redirect URI/u);
    else assert.match(cimdGetBody, /This app redirect URI is not allowed\./u);

    // A pending consent created prior to rollout is also rejected at POST /authorize without minting a grant.
    const pending = await server.legacyPendingConsent(
      legacyClientId,
      badUri,
      displayedAccount,
    );
    const postApprove = await server.submit(pending, session, 'approve');
    assert.equal(postApprove.status, 400, `POST ${badUri}`);
    assert.match(
      await postApprove.text(),
      /This app redirect URI is not allowed\./u,
    );
  }
  assert.deepEqual(cimdFetches, [...cimdDocs.keys()]);
  await server.assertNoGrant(displayedAccount);
});

function assertSameOriginApiHeaders(response: Response, context: string): void {
  assert.equal(
    response.headers.get('Cross-Origin-Resource-Policy'),
    'same-origin',
    context,
  );
  assert.equal(response.headers.get('Vary'), 'Sec-Fetch-Site', context);
  assert.equal(
    response.headers.get('X-Content-Type-Options'),
    'nosniff',
    context,
  );
  assert.equal(response.headers.get('Cache-Control'), 'no-store', context);
}

function sameOriginApiRoutes(appConnQuery: string) {
  return [
    [connectedAppsPath, 'GET'],
    [revokeConnectedAppPath, 'POST'],
    [`${appConnectionStatusPath}${appConnQuery}`, 'GET'],
  ] as const;
}

void it('enforces authorizeBrowserSession on setup, app-connection, signin, and connect-browser and returns 503 on DO failures', async (context) => {
  context.mock.method(console, 'error', () => undefined);
  const server = await fixture(() => Promise.resolve());
  server.retainStaleSessions();
  const now = Math.floor(Date.now() / 1000);
  const session = await server.session(
    displayedAccount,
    displayedEmail,
    true,
    now,
  );
  const preTerms = await server.session(
    otherAccount,
    displayedEmail,
    false,
    now,
  );
  const stamp = await setupAccountStamp(displayedAccount);
  const attempt = crypto.randomUUID();
  const appConnQuery = `?attempt=${attempt}&${monitorAccountStampQuery}=${stamp}`;

  // Retire both sessions while KV retains stale rows.
  for (const cookie of [session, preTerms]) {
    const signOut = await server.fetch('/signout', {
      method: 'POST',
      headers: { Origin: origin.origin, Cookie: cookie },
    });
    assert.equal(signOut.status, 303);
  }

  // Retired accepted session is rejected on /setup, /setup/app-connection*, /signin, /connect-browser.
  const setupRes = await server.fetch('/setup', {
    headers: { Cookie: session },
  });
  assert.equal(setupRes.status, 302);
  assert.equal(
    new URL(setupRes.headers.get('Location') ?? '', origin).pathname,
    '/signin',
  );
  assert.equal(
    (
      await server.fetch(`${appConnectionPath}${appConnQuery}`, {
        headers: { Cookie: session },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await server.fetch(`${appConnectionStatusPath}${appConnQuery}`, {
        headers: { Cookie: session },
      })
    ).status,
    401,
  );
  // Retired session on GET /signin renders the fresh sign-in form instead of redirecting in a loop.
  const signinRetired = await server.fetch('/signin?return=/setup', {
    headers: { Cookie: session },
  });
  assert.equal(signinRetired.status, 200);
  assert.match(await signinRetired.text(), /Continue with Google/u);
  // Retired pre-Terms session on GET /signin does not render an accountStamp.
  const signinPreTerms = await server.fetch('/signin?return=/setup', {
    headers: { Cookie: preTerms },
  });
  assert.equal(signinPreTerms.status, 200);
  assert.match(await signinPreTerms.text(), /data-account-stamp=""/u);
  // Retired recent session on GET /connect-browser does not reuse recent sessionStamp.
  const connectRetired = await server.fetch(browserConnectPath, {
    headers: { Cookie: session },
  });
  assert.equal(connectRetired.status, 200);
  assert.match(await connectRetired.text(), /data-account-stamp=""/u);

  // Deleted account on GET /connect-browser does not reuse recent sessionStamp.
  const liveSession = await server.session(
    displayedAccount,
    displayedEmail,
    true,
    now,
  );
  server.markDeleted(displayedAccount);
  const connectDeleted = await server.fetch(browserConnectPath, {
    headers: { Cookie: liveSession },
  });
  assert.equal(connectDeleted.status, 200);
  assert.match(await connectDeleted.text(), /data-account-stamp=""/u);

  // DO errors return clean 503 across all guarded routes.
  const active = await server.session(otherAccount, displayedEmail, true, now);
  const stale = await server.session(
    otherAccount,
    displayedEmail,
    true,
    now - 600,
  );
  const otherStamp = await setupAccountStamp(otherAccount);
  const otherConnQuery = `?attempt=${attempt}&${monitorAccountStampQuery}=${otherStamp}`;
  server.setFailSessionAuth(true);
  for (const path of [
    '/setup',
    `${appConnectionPath}${otherConnQuery}`,
    `${appConnectionStatusPath}${otherConnQuery}`,
    '/signin?return=/setup',
    browserConnectPath,
  ]) {
    const failed = await server.fetch(path, { headers: { Cookie: active } });
    assert.equal(failed.status, 503, path);
    assert.equal(failed.headers.get('X-Content-Type-Options'), 'nosniff', path);
    if (path.startsWith(appConnectionStatusPath))
      assertSameOriginApiHeaders(failed, path);
  }
  // Non-recent sessions on GET /connect-browser skip DO authorization and render fresh sign-in.
  const staleConnect = await server.fetch(browserConnectPath, {
    headers: { Cookie: stale },
  });
  assert.equal(staleConnect.status, 200);
  assert.match(await staleConnect.text(), /data-account-stamp=""/u);
});

void it('sets nosniff across sign-in assets and enforces CORP and Sec-Fetch-Site on same-origin status and connected-apps APIs', async () => {
  const server = await fixture();
  const session = await server.session(displayedAccount);
  const stamp = await setupAccountStamp(displayedAccount);
  const attempt = crypto.randomUUID();
  const appConnQuery = `?attempt=${attempt}&${monitorAccountStampQuery}=${stamp}`;

  for (const path of [
    '/signin',
    '/signin/page.js',
    '/setup',
    '/setup/browser.js',
    '/setup/page.js',
  ]) {
    const res = await server.fetch(path, { headers: { Cookie: session } });
    assert.ok(res.status === 200 || res.status === 302, path);
    if (res.status === 200)
      assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff', path);
  }

  // Same-origin API routes carry CORP: same-origin, nosniff, no-store, and Vary: Sec-Fetch-Site.
  const appsOk = await server.fetch(connectedAppsPath, {
    headers: { Cookie: session, 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(appsOk.status, 200);
  assertSameOriginApiHeaders(appsOk, connectedAppsPath);

  const statusPath = `${appConnectionStatusPath}${appConnQuery}`;
  const statusOk = await server.fetch(statusPath, {
    headers: { Cookie: session, 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(statusOk.status, 404);
  assertSameOriginApiHeaders(statusOk, statusPath);

  // Cross-site requests are blocked with 403 on connected-apps and app-connection status APIs.
  for (const [path, method] of sameOriginApiRoutes(appConnQuery)) {
    const blocked = await server.fetch(path, {
      method,
      headers: { Cookie: session, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(blocked.status, 403, path);
    assertSameOriginApiHeaders(blocked, path);
  }

  // Top-level HTML /setup/app-connection is NOT blocked on Sec-Fetch-Site: cross-site.
  const htmlNav = await server.fetch(`${appConnectionPath}${appConnQuery}`, {
    headers: { Cookie: session, 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(htmlNav.status, 200);
  assert.equal(htmlNav.headers.get('X-Content-Type-Options'), 'nosniff');
});

void it('rejects cross-site sameOriginApi requests before session and deletion lookups while keeping CORP and Vary on same-origin 410 responses', async () => {
  const server = await fixture();
  const session = await server.session(displayedAccount);
  const stamp = await setupAccountStamp(displayedAccount);
  const attempt = crypto.randomUUID();
  const appConnQuery = `?attempt=${attempt}&${monitorAccountStampQuery}=${stamp}`;
  server.markDeleted(displayedAccount);

  const checksBefore = server.deletionChecks();
  const kvReadsBefore = server.kvReads();
  const apiRoutes = sameOriginApiRoutes(appConnQuery);

  for (const [path, method] of apiRoutes) {
    const blocked = await server.fetch(path, {
      method,
      headers: { Cookie: session, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(blocked.status, 403, path);
    assertSameOriginApiHeaders(blocked, path);
  }
  assert.equal(server.deletionChecks(), checksBefore);
  assert.equal(server.kvReads(), kvReadsBefore);

  for (const [path, method] of apiRoutes) {
    const gone = await server.fetch(path, {
      method,
      headers: { Cookie: session, 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(gone.status, 410, path);
    assertSameOriginApiHeaders(gone, path);
  }

  // HTML /setup/app-connection remains unwrapped and surfaces 410 for deleted accounts.
  const htmlGone = await server.fetch(`${appConnectionPath}${appConnQuery}`, {
    headers: { Cookie: session, 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(htmlGone.status, 410);
});

void it('allows first OAuth consent submit when an earlier rolling-deploy listener sets dataset.submitting and prevents a second submit', () => {
  const compiled = buildSync({
    entryPoints: [
      fileURLToPath(
        new URL('../../src/sign-in/browser-page.ts', import.meta.url),
      ),
    ],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2024',
  }).outputFiles[0];
  assert.ok(compiled);

  interface SubmitEventStub {
    readonly submitter: unknown;
    defaultPrevented: boolean;
    preventDefault(): void;
  }
  type SubmitListener = (event: SubmitEventStub) => void;

  const runScenario = (withLegacyInlineListener: boolean) => {
    class FakeHTMLAnchorElement {
      readonly href = '';
    }
    class FakeHTMLButtonElement {
      readonly value: string;
      disabled = false;
      hidden = false;
      textContent: string;
      form: FakeHTMLFormElement | null = null;
      constructor(value: string, label: string) {
        this.value = value;
        this.textContent = label;
      }
    }
    class FakeHTMLFormElement {
      readonly dataset: Record<string, string> = {};
      readonly buttons: FakeHTMLButtonElement[];
      readonly listeners: SubmitListener[] = [];
      constructor(buttons: FakeHTMLButtonElement[]) {
        this.buttons = buttons;
        for (const button of buttons) button.form = this;
      }
      addEventListener(type: string, listener: SubmitListener): void {
        if (type === 'submit') this.listeners.push(listener);
      }
      querySelectorAll(selector: string): FakeHTMLButtonElement[] {
        return selector === 'button' ? this.buttons : [];
      }
    }

    const approve = new FakeHTMLButtonElement('approve', 'Connect');
    const cancel = new FakeHTMLButtonElement('deny', 'Cancel');
    const form = new FakeHTMLFormElement([approve, cancel]);
    if (withLegacyInlineListener) {
      // Simulates the pre-upgrade inline submitOnce listener running first on the same submit event.
      form.addEventListener('submit', () => {
        form.dataset['submitting'] = 'true';
      });
    }

    const zeroTimers: (() => void)[] = [];
    const elements = new Map<string, object>([
      ['oauth-consent', form],
      ['connect', approve],
    ]);

    vm.runInNewContext(compiled.text, {
      URL,
      URLSearchParams,
      Date,
      console,
      HTMLFormElement: FakeHTMLFormElement,
      HTMLButtonElement: FakeHTMLButtonElement,
      HTMLAnchorElement: FakeHTMLAnchorElement,
      setTimeout: (fn: () => void, delay?: number) => {
        if (delay === undefined || delay === 0) zeroTimers.push(fn);
        return zeroTimers.length;
      },
      clearTimeout: () => undefined,
      location: {
        origin: origin.origin,
        pathname: '/authorize',
        search: '?client_id=test',
        hash: '#review',
        replace: () => undefined,
        reload: () => undefined,
      },
      document: {
        getElementById: (id: string) => elements.get(id) ?? null,
        querySelector: () => null,
      },
    });

    const dispatchSubmit = (submitter: FakeHTMLButtonElement) => {
      const event: SubmitEventStub = {
        submitter,
        defaultPrevented: false,
        preventDefault() {
          event.defaultPrevented = true;
        },
      };
      for (const listener of form.listeners) listener(event);
      return event;
    };

    const first = dispatchSubmit(approve);
    assert.equal(first.defaultPrevented, false);
    assert.equal(form.dataset['submitting'], 'true');
    for (const timer of zeroTimers.splice(0)) timer();
    assert.equal(approve.disabled, true);
    assert.equal(cancel.disabled, true);
    assert.equal(approve.textContent, 'Connecting…');

    const second = dispatchSubmit(approve);
    assert.equal(second.defaultPrevented, true);
  };

  runScenario(true);
  runScenario(false);
});
