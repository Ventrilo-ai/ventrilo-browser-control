import {
  agentHost,
  analyticsOptOut,
  appUsageSchema,
  disclosedAppUsage,
  oauthAgentHost,
  type AppUsageIdentity,
  type AgentHost,
  type UsageClient,
  type UsageEvent,
} from '../analytics/index.ts';
import {
  AuthorizationError,
  CimdFetchError,
  GrantType,
  OAuthError,
  OAuthProvider,
  getOAuthApi,
  type OAuthProviderOptions,
  type OAuthHelpers,
} from '@cloudflare/workers-oauth-provider';
import { z } from 'zod';

import setupBrowserScript from '../../dist/setup/browser.js.txt';
import {
  appConnectionPath,
  appConnectionStatusPath,
  appSetupGuidesPath,
  browserConnectPath,
  browserEnrollmentPath,
  browserEnrollmentStatusPath,
  browserSetupMonitorUrl,
  monitorAccountStampQuery,
  appConnectionsQuery,
  connectedAppsPath,
  type ConnectedApp,
  extensionOriginSchema,
  revokeConnectedAppPath,
  revokeConnectedAppSchema,
} from '../monitor/index.ts';
import {
  findAccountAppGrant,
  connectedAppMetadata,
  hasActiveConnectedApp,
  readConnectedApps,
  type AppGrantState,
  type ConnectedAppCheck,
} from './connected-apps.ts';
import artActivityDark from './assets/art-activity-dark.jpg';
import artActivityLight from './assets/art-activity-light.jpg';
import artPageDark from './assets/art-page-dark.jpg';
import artPageLight from './assets/art-page-light.jpg';
import artPanelDark from './assets/art-panel-dark.jpg';
import artPanelLight from './assets/art-panel-light.jpg';
import artTaskDark from './assets/art-task-dark.jpg';
import artTaskLight from './assets/art-task-light.jpg';
import iconCopy from './assets/icon-copy.svg';
import iconSignOut from './assets/icon-sign-out.svg';
import interMedium from './assets/Inter-Medium.woff2';
import interRegular from './assets/Inter-Regular.woff2';
import interSemiBold from './assets/Inter-SemiBold.woff2';
import localCliMonitorPreview from './assets/local-cli-monitor-preview.jpg';
import guideChatgptAdd from './assets/guide-chatgpt-add.jpg';
import guideChatgptContinue from './assets/guide-chatgpt-continue.jpg';
import guideChatgptForm from './assets/guide-chatgpt-form.jpg';
import guideChatgptOpen from './assets/guide-chatgpt-open.jpg';
import guideClaudeAdd from './assets/guide-claude-add.jpg';
import guideClaudeConnect from './assets/guide-claude-connect.jpg';
import guideClaudeContinue from './assets/guide-claude-continue.jpg';
import interLicense from './assets/Inter-LICENSE.txt';
import markClaude from './assets/mark-claude.svg';
import markGoogle from './assets/mark-google.svg';
import markVentrilo from './assets/mark-ventrilo.svg';
import signInBlossom from './assets/sign-in-openai-blossom.svg';
import wordmark from './assets/wordmark.svg';
import {
  accessKeyFingerprint,
  computeLoopbackServerProof,
  generateAccessKey,
  localLoopbackOrigin,
  loopbackVerifyServerPath,
  parseAccessKey,
  resolveAuthConfig,
  selfHostOwnerAccount,
  verifyAccessKey,
  type AuthConfig,
} from './access-key.ts';
import {
  accessKeySignInPage,
  accessKeySignInPageHeaders,
  accessKeySignInPath,
  accessKeySignInScript,
  authMisconfiguredResponse,
  consumeLoopbackPairingCode,
  loopbackPairPath,
  loopbackVerifyServerRequestSchema,
  mintLoopbackPairingCode,
} from './access-key-auth.ts';
import { createFirebaseVerifier } from './firebase.ts';
import {
  eraseAccountCredentials,
  type CredentialCleanupCheckpoint,
} from './account-deletion.ts';
import {
  createTokenIssuance,
  revokeAccountGrants,
  unscopedTokenIssuance,
} from './token-issuance.ts';
export { handleAccountDeletionRequest } from './account-deletion.ts';
export { setupAccountStamp } from './setup-account.ts';
import { appAuthorizePath, signInReturn } from './return-to.ts';
import {
  appApprovalPage,
  appConnectionPage,
  consentPage,
  consentPageHeaders,
  extensionIdentityMeta,
  isAllowedOAuthRedirectUri,
  isLoopbackHostname,
  noticePage,
  noticePageHeaders,
  setupPage,
  setupPageHeaders,
  signInPage,
  signInPageHeaders,
  signInScript,
  type FirebaseWebConfig,
} from './pages.ts';
import {
  AccountDeletedError,
  acceptTerms,
  acceptedTermsVersion,
  hasAcceptedTerms,
  acceptedSession,
  bindBrowserSession,
  termsVersion,
  createSession,
  discardSession,
  endSession,
  readSession,
  requestSessionId,
  sessionSeconds,
  writeAccountRecord,
  type AccountSessionEntry,
  type BrowserSession,
  type BrowserSessionBinding,
  type SessionStore,
} from './session.ts';
import {
  isSetupAccountCurrent,
  setupAccountMeta,
  setupAccountStamp,
} from './setup-account.ts';
import { extensionInstallSchema, setupLinks, setupScript } from './setup.ts';

export { localCliPath } from './local-cli-contracts.ts';
export {
  monitorProfileHead,
  browserUninstallPage,
  browserUninstallPageHeaders,
  escapeHtml,
  extensionIdentityMeta,
  extensionStoreMeta,
  localCliPage,
  localCliPageHeaders,
} from './pages.ts';
export { extensionInstallSchema } from './setup.ts';
export { bindBrowserSession, type BrowserSession } from './session.ts';
export {
  accessKeyFingerprint,
  generateAccessKey,
  localLoopbackOrigin,
  parseAccessKey,
  resolveAuthConfig,
  selfHostOwnerAccount,
  verifyAccessKey,
  type AuthConfig,
};
export { accessKeySignInPath, loopbackPairPath, loopbackVerifyServerPath };

async function setupBrowserMeta(
  extensionOrigin: string,
  account: string,
): Promise<string> {
  const extension = extensionIdentityMeta(extensionOrigin);
  if (extension === '') return '';
  return `${extension}<meta name="${setupAccountMeta}" content="${await setupAccountStamp(account)}">`;
}

/**
 * Ventrilo sign-in for this Worker. People sign in with their Ventrilo
 * (Firebase) account; the Firebase user ID is the account that keys browser
 * routing. AI apps get this Worker's own OAuth tokens for `/mcp`; browsers
 * (the extension, monitor tab and downloads) get a Worker session cookie.
 */

export interface SignInEnvironment {
  /** OAuth grants, tokens and browser sessions. */
  readonly OAUTH_KV: SessionStore;
  /** Authentication mode (`'firebase'` default, or `'access-key'` for self-host/local). */
  readonly AUTH_MODE?: unknown;
  /** Canonical 256-bit `vnt_sk_...` secret when `AUTH_MODE === 'access-key'`. */
  readonly SELF_HOST_ACCESS_KEY?: unknown;
  /** The Ventrilo Firebase project people sign in to, and its web config. */
  readonly FIREBASE_PROJECT_ID?: string | undefined;
  readonly FIREBASE_API_KEY?: string | undefined;
  readonly FIREBASE_AUTH_DOMAIN?: string | undefined;
  readonly FIREBASE_CHATGPT_PROVIDER?: string | undefined;
  /** How the setup page offers the extension; see `extensionInstallSchema`. */
  readonly EXTENSION_INSTALL: unknown;
  /** The extension build that can identify this Chrome profile. */
  readonly EXTENSION_ORIGIN: string;
  /** Set by the OAuth provider before it calls the default handler. */
  OAUTH_PROVIDER?: OAuthHelpers;
}

type Reply = ReturnType<NonNullable<ExportedHandler['fetch']>>;

interface AppGrantActor {
  readonly account: string;
  readonly session: Omit<BrowserSessionBinding, 'account'>;
}

export interface ConnectedAppOperations {
  readonly read: () => ReturnType<typeof readConnectedApps>;
}

export interface SignInHandlers<Env extends SignInEnvironment> {
  readonly accountIsDeleted: (env: Env, account: string) => Promise<boolean>;
  /** `/mcp` with a verified access token for `account`. */
  readonly mcp: (
    request: Request,
    env: Env,
    account: string,
    connectedApps: ConnectedAppOperations,
    ctx: ExecutionContext,
    host: AgentHost | null,
    app?: AppUsageIdentity,
    appDomain?: string | null,
  ) => Reply;
  /** Every other route, with an authenticated browser session or `null`. */
  readonly app: (
    request: Request,
    env: Env,
    session: BrowserSession | null,
    ctx: ExecutionContext,
  ) => Reply;
  readonly setupUsage: (
    env: Env,
    account: string,
    optOut: boolean,
  ) => Promise<void>;
  readonly recordUsage?: (
    ctx: ExecutionContext,
    env: Env,
    account: string,
    request: Request,
    events: readonly UsageEvent[],
  ) => void;
  /** Stop the session's connector before clearing or replacing the cookie. */
  readonly retireBrowserSession: (
    env: Env,
    session: BrowserSessionBinding,
  ) => Promise<void>;
  readonly authorizeBrowserSession: (
    env: Env,
    session: BrowserSessionBinding,
    optOut?: boolean,
  ) => Promise<boolean>;
  /** Enroll this physical installation for the newly verified profile session. */
  readonly enrollBrowser: (
    env: Env,
    session: BrowserSessionBinding,
    browser: string,
    authTime: number,
    optOut: boolean,
  ) => Promise<boolean>;
  readonly readRevokedApps: (
    env: Env,
    account: string,
  ) => Promise<readonly ConnectedApp[]>;
  readonly readAppGrantStates: (
    env: Env,
    account: string,
    ids: readonly string[],
  ) => Promise<readonly AppGrantState[]>;
  readonly readExchangedAppGrants?: (
    env: Env,
    account: string,
    ids: readonly string[],
  ) => Promise<ReadonlySet<string>>;
  readonly recordAppGrantExchange: (
    env: Env,
    account: string,
    id: string,
    onboarding?: AppOnboarding,
    onConnected?: () => void,
    optOut?: boolean,
  ) => Promise<'recorded' | 'deleted'>;
  readonly hasConnectedAppGrant: (
    env: Env,
    account: string,
    check: ConnectedAppCheck,
  ) => Promise<boolean>;
  readonly allowAppGrant: (
    env: Env,
    account: string,
    id: string,
    recordUse: boolean,
    optOut?: boolean,
  ) => Promise<boolean>;
  readonly appOnboardingReceipt: (
    env: Env,
    account: string,
    session: string,
    attempt: string,
    kind: 'check-onboarding' | 'record-onboarding',
  ) => Promise<boolean>;
  readonly revokeAppGrant: (
    env: Env,
    actor: AppGrantActor,
    id: string,
    app: ConnectedApp | undefined,
    onRevoked?: () => void,
    optOut?: boolean,
  ) => Promise<boolean>;
}

const appOnboardingSchema = z.strictObject({
  attempt: z.uuid(),
  session: z.hash('sha256'),
});
type AppOnboarding = z.infer<typeof appOnboardingSchema>;
const propsSchema = z.object({
  // Tolerate legacy client fields and unknown future host names across rollbacks.
  client: z.unknown().optional(),
  usageClient: z.unknown().optional(),
  host: z.unknown().optional(),
  account: z.string().min(1),
  grantId: revokeConnectedAppSchema.shape.id.optional(),
  onboarding: appOnboardingSchema.optional(),
  app: z.unknown().optional(),
  keyFingerprint: z
    .string()
    .regex(/^[0-9a-f]{64}$/u)
    .optional(),
});

const savedAppUsage = z.object({ app: appUsageSchema.optional() });

const appDomainPropsSchema = z.object({
  app_domain: z.string().nullable().optional(),
});

function tokenHost(props: z.infer<typeof propsSchema>): AgentHost | null {
  return agentHost(
    props.host !== undefined ? props.host : (props.usageClient ?? props.client),
  );
}

function tokenAppDomain(app: unknown): string | null {
  const domain = appDomainPropsSchema.safeParse(app).data?.app_domain;
  return typeof domain === 'string' ? domain : null;
}

interface CodeExchange {
  readonly onboarding: AppOnboarding | undefined;
  readonly app: AppUsageIdentity | undefined;
  readonly client: UsageClient;
}

function newAppConnectionKey(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
    'hex',
  );
}

function legacyPropsClient(host: AgentHost | null): {
  readonly client: 'Claude' | 'ChatGPT' | 'Codex' | 'other';
  readonly usageClient?: 'Gemini';
} {
  if (host === 'Claude' || host === 'Claude Code') return { client: 'Claude' };
  if (host === 'ChatGPT' || host === 'Codex') return { client: host };
  if (host === 'Gemini' || host === 'Antigravity')
    return { client: 'other', usageClient: 'Gemini' };
  return { client: 'other' };
}
const verifiedAuthSchema = z.object({ token: z.string().min(1) });
// The whole JSON body, including extra fields; the token itself is capped below.
const sessionRequestMaxBytes = 16 * 1024;
const tokenSchema = z.strictObject({
  idToken: z.string().min(1).max(8192),
});
const termsChoice = {
  terms: z.literal(termsVersion),
};
const termsTokenSchema = tokenSchema.extend(termsChoice);
const sessionRequestSchema = z.union([
  termsTokenSchema,
  z.strictObject({ accountStamp: z.string(), ...termsChoice }),
]);
const browserSessionRequestSchema = z.union([
  tokenSchema.extend({ browser: z.uuid() }),
  z.strictObject({ sessionStamp: z.hash('sha256'), browser: z.uuid() }),
]);
const browserSignInSeconds = 5 * 60;

function recentAuthentication(
  authTime: number | undefined,
): authTime is number {
  const now = Math.floor(Date.now() / 1000);
  return (
    authTime !== undefined &&
    authTime <= now &&
    now - authTime <= browserSignInSeconds
  );
}

const verifyFirebaseIdToken = createFirebaseVerifier({
  fetch: (url, init) => fetch(url, init),
  now: () => Date.now(),
});

const assets: Readonly<
  Record<string, { readonly body: ArrayBuffer | string; readonly type: string }>
> = {
  '/assets/local-cli-monitor-preview.jpg': {
    body: localCliMonitorPreview,
    type: 'image/jpeg',
  },
  '/assets/art-activity-dark.jpg': {
    body: artActivityDark,
    type: 'image/jpeg',
  },
  '/assets/art-activity-light.jpg': {
    body: artActivityLight,
    type: 'image/jpeg',
  },
  '/assets/art-page-dark.jpg': { body: artPageDark, type: 'image/jpeg' },
  '/assets/art-page-light.jpg': { body: artPageLight, type: 'image/jpeg' },
  '/assets/art-panel-dark.jpg': { body: artPanelDark, type: 'image/jpeg' },
  '/assets/art-panel-light.jpg': { body: artPanelLight, type: 'image/jpeg' },
  '/assets/art-task-dark.jpg': { body: artTaskDark, type: 'image/jpeg' },
  '/assets/art-task-light.jpg': { body: artTaskLight, type: 'image/jpeg' },
  '/assets/icon-copy.svg': { body: iconCopy, type: 'image/svg+xml' },
  '/assets/icon-sign-out.svg': { body: iconSignOut, type: 'image/svg+xml' },
  '/assets/Inter-LICENSE.txt': {
    body: interLicense,
    type: 'text/plain; charset=utf-8',
  },
  '/assets/Inter-Regular.woff2': { body: interRegular, type: 'font/woff2' },
  '/assets/Inter-Medium.woff2': { body: interMedium, type: 'font/woff2' },
  '/assets/Inter-SemiBold.woff2': { body: interSemiBold, type: 'font/woff2' },
  '/assets/wordmark.svg': { body: wordmark, type: 'image/svg+xml' },
  // Gradient G from the light web pill in https://developers.google.com/static/identity/images/signin-assets.zip.
  // The sign-in Blossom is the black SVG from https://cdn.openai.com/brand/openai-logos.zip.
  '/assets/sign-in-openai-blossom.svg': {
    body: signInBlossom,
    type: 'image/svg+xml',
  },
  '/assets/mark-claude.svg': { body: markClaude, type: 'image/svg+xml' },
  '/assets/mark-google.svg': { body: markGoogle, type: 'image/svg+xml' },
  '/assets/mark-ventrilo.svg': { body: markVentrilo, type: 'image/svg+xml' },
  '/assets/guide-claude-continue.jpg': {
    body: guideClaudeContinue,
    type: 'image/jpeg',
  },
  '/assets/guide-claude-add.jpg': { body: guideClaudeAdd, type: 'image/jpeg' },
  '/assets/guide-claude-connect.jpg': {
    body: guideClaudeConnect,
    type: 'image/jpeg',
  },
  '/assets/guide-chatgpt-open.jpg': {
    body: guideChatgptOpen,
    type: 'image/jpeg',
  },
  '/assets/guide-chatgpt-add.jpg': {
    body: guideChatgptAdd,
    type: 'image/jpeg',
  },
  '/assets/guide-chatgpt-form.jpg': {
    body: guideChatgptForm,
    type: 'image/jpeg',
  },
  '/assets/guide-chatgpt-continue.jpg': {
    body: guideChatgptContinue,
    type: 'image/jpeg',
  },
};

/** Where a browser without a session goes to sign in, then returns. */
export function signInPath(returnTo: string): string {
  return `/signin?${new URLSearchParams({ return: returnTo }).toString()}`;
}

const accessKeyRequestSchema = z.union([
  z.strictObject({ accessKey: z.string().min(1).max(256) }),
  z.strictObject({ pairingCode: z.string().min(1).max(256) }),
]);

function firebaseConfigFromAuth(
  auth: Extract<AuthConfig, { readonly mode: 'firebase' }>,
): FirebaseWebConfig {
  return {
    apiKey: auth.apiKey,
    authDomain: auth.authDomain,
    projectId: auth.projectId,
    chatgptProvider: auth.chatgptProvider,
  };
}

function keyFingerprintForAuth(
  auth: Exclude<AuthConfig, { readonly mode: 'invalid' }>,
): string | undefined {
  return auth.mode === 'access-key' ? auth.keyFingerprint : undefined;
}

function tokenMatchesAuth(
  auth: Exclude<AuthConfig, { readonly mode: 'invalid' }>,
  tokenKeyFingerprint: string | undefined,
): boolean {
  if (auth.mode === 'access-key')
    return tokenKeyFingerprint === auth.keyFingerprint;
  return tokenKeyFingerprint === undefined;
}

function helpers(env: SignInEnvironment): OAuthHelpers {
  if (env.OAUTH_PROVIDER === undefined)
    throw new Error('OAuth helpers are unavailable outside the provider.');
  return env.OAUTH_PROVIDER;
}

// Match the provider's consent lifetime and keep the secret handle out of KV.
const consentAccountSeconds = 10 * 60;
const clientRegistrationTtlSeconds = 90 * 24 * 60 * 60;
const registrationMaxBytes = 16 * 1024;
const maxRegistrationRedirectUris = 10;
const maxRegistrationClientNameLength = 256;
const maxRegistrationContacts = 10;

function isAllowedRegistrationOrigin(
  requestOrigin: string | null,
  serverOrigin: string,
): boolean {
  if (requestOrigin === null) return true;
  if (requestOrigin === serverOrigin) return true;
  const parsed = URL.parse(requestOrigin);
  if (parsed?.origin !== requestOrigin) return false;
  return (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    isLoopbackHostname(parsed.hostname)
  );
}

async function readBoundedBytes(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | 'oversized'> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return 'oversized';
      }
      chunks.push(next.value);
    }
    const merged = new Uint8Array(new ArrayBuffer(total));
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  } finally {
    reader.releaseLock();
  }
}

function registrationErrorResponse(
  status: number,
  error: string,
  description: string,
  requestOrigin: string | null,
): Response {
  const headers: Record<string, string> = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Origin',
  };
  if (requestOrigin !== null && status !== 403)
    headers['Access-Control-Allow-Origin'] = requestOrigin;
  return Response.json(
    { error, error_description: description },
    { status, headers },
  );
}

async function guardClientRegistration(
  request: Request,
  serverOrigin: string,
): Promise<
  | { readonly ok: true; readonly request: Request }
  | { readonly ok: false; readonly response: Response }
> {
  const requestOrigin = request.headers.get('Origin');
  if (!isAllowedRegistrationOrigin(requestOrigin, serverOrigin)) {
    return {
      ok: false,
      response: registrationErrorResponse(
        403,
        'access_denied',
        'Origin is not allowed for dynamic client registration.',
        requestOrigin,
      ),
    };
  }
  if (request.method !== 'POST') return { ok: true, request };
  const payloadTooLarge = (): {
    readonly ok: false;
    readonly response: Response;
  } => ({
    ok: false,
    response: registrationErrorResponse(
      413,
      'invalid_request',
      'Client registration payload exceeds 16 KiB.',
      requestOrigin,
    ),
  });
  const declaredLength = request.headers.get('Content-Length');
  if (
    declaredLength !== null &&
    /^\d+$/u.test(declaredLength) &&
    Number(declaredLength) > registrationMaxBytes
  )
    return payloadTooLarge();
  if (request.body === null) return { ok: true, request };
  const bounded = await readBoundedBytes(request.body, registrationMaxBytes);
  if (bounded === 'oversized') return payloadTooLarge();
  return {
    ok: true,
    request: new Request(request.url, {
      method: request.method,
      headers: request.headers,
      body: bounded,
    }),
  };
}

const consentAppSchema = z.object({
  clientName: z.string(),
  redirectHost: z.string(),
  clientDomain: z.string().optional(),
});

function readDisplayedApp(value: string | null) {
  if (value === null) return undefined;
  try {
    return consentAppSchema.safeParse(JSON.parse(value)).data;
  } catch {
    return undefined;
  }
}

async function consentAccountKey(handle: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(handle),
  );
  return `ventrilo-consent-account:${Buffer.from(digest).toString('hex')}`;
}

const sameOriginApiPaths: ReadonlySet<string> = new Set([
  appConnectionStatusPath,
  connectedAppsPath,
  revokeConnectedAppPath,
]);

const deletedAllowedPaths: ReadonlySet<string> = new Set([
  '/signin',
  '/signin/page.js',
  '/signin/session',
  '/signin/terms',
  accessKeySignInPath,
  loopbackPairPath,
  '/signout',
  browserConnectPath,
  browserEnrollmentPath,
]);

const sameOriginApiHeaders = {
  'Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  Vary: 'Sec-Fetch-Site',
};

const message = (body: string, status: number): Response =>
  new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });

async function sameOriginApi(
  request: Request,
  run: () => Promise<Response>,
): Promise<Response> {
  const response =
    request.headers.get('Sec-Fetch-Site') === 'cross-site'
      ? message('Cross-site requests are not allowed.', 403)
      : await run();
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(sameOriginApiHeaders))
    headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

type AuthorizedSessionResult =
  | {
      readonly state: 'authorized';
      readonly session: BrowserSession & BrowserSessionBinding;
    }
  | { readonly state: 'unauthorized' }
  | { readonly state: 'unavailable'; readonly response: Response };

async function authorizeCurrentSession<Env extends SignInEnvironment>(
  env: Env,
  session: BrowserSession | null,
  optOut: boolean,
  authorizeBrowserSession: SignInHandlers<Env>['authorizeBrowserSession'],
  context: string,
): Promise<AuthorizedSessionResult> {
  if (session === null) return { state: 'unauthorized' };
  const binding = await bindBrowserSession(env.OAUTH_KV, session);
  if (binding === null) return { state: 'unauthorized' };
  try {
    return (await authorizeBrowserSession(env, binding, optOut))
      ? { state: 'authorized', session: binding }
      : { state: 'unauthorized' };
  } catch (cause) {
    console.error(new Error(context, { cause }));
    return {
      state: 'unavailable',
      response: message('Please try again.', 503),
    };
  }
}

type JsonBody =
  | { readonly kind: 'parsed'; readonly value: unknown }
  | { readonly kind: 'invalid' | 'oversized' };

async function readJsonBody(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<JsonBody> {
  try {
    const bytes = await readBoundedBytes(body, maxBytes);
    if (bytes === 'oversized') return { kind: 'oversized' };
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return { kind: 'parsed', value };
  } catch {
    return { kind: 'invalid' };
  }
}

async function discardUnpublishedSession<Env extends SignInEnvironment>(
  env: Env,
  session: BrowserSessionBinding,
  retire: SignInHandlers<Env>['retireBrowserSession'] | undefined,
  accountIsDeleted: SignInHandlers<Env>['accountIsDeleted'],
  restore?: AccountSessionEntry,
): Promise<void> {
  try {
    await retire?.(env, session);
  } catch (cause) {
    console.warn(
      new Error('An unpublished browser connector could not be retired.', {
        cause,
      }),
    );
  }
  try {
    await discardSession(
      env.OAUTH_KV,
      session.id,
      session.account,
      () => accountIsDeleted(env, session.account),
      restore,
    );
  } catch (cause) {
    console.warn(
      new Error('An unpublished browser session could not be cleared.', {
        cause,
      }),
    );
  }
}

async function handleAccessKeySignIn<Env extends SignInEnvironment>(
  request: Request,
  env: Env,
  origin: string,
  auth: Exclude<AuthConfig, { readonly mode: 'invalid' }>,
  handlers: SignInHandlers<Env>,
): Promise<Response> {
  if (auth.mode !== 'access-key') return message('Not found.', 404);
  if (request.method !== 'POST') return message('POST required.', 405);
  if (request.headers.get('Origin') !== origin)
    return message('Sign in from the Ventrilo sign-in page.', 403);
  if (request.body === null) return message('An access key is required.', 400);
  const input = await readJsonBody(request.body, sessionRequestMaxBytes);
  if (input.kind === 'oversized')
    return message('Sign-in request is too large.', 413);
  if (input.kind !== 'parsed')
    return message('The sign-in request is invalid.', 400);
  const body = accessKeyRequestSchema.safeParse(input.value);
  if (!body.success) return message('The sign-in request is invalid.', 400);
  let authorized: boolean;
  if ('accessKey' in body.data) {
    authorized = verifyAccessKey(body.data.accessKey, auth.accessKey);
  } else if (origin === localLoopbackOrigin) {
    authorized = await consumeLoopbackPairingCode(
      env.OAUTH_KV,
      body.data.pairingCode,
      auth.keyFingerprint,
    );
  } else {
    return message('Not found.', 404);
  }
  if (!authorized)
    return message('That access key or pairing code is not valid.', 401);
  if (await handlers.accountIsDeleted(env, selfHostOwnerAccount))
    return message('This Ventrilo account has been deleted.', 410);
  let unpublishedSession: BrowserSessionBinding | undefined;
  let replacedSession: AccountSessionEntry | undefined;
  try {
    const replacingSessionId = await requestSessionId(request);
    const { cookie, session, replaced } = await createSession(
      env.OAUTH_KV,
      {
        account: selfHostOwnerAccount,
        email: null,
        authTime: Math.floor(Date.now() / 1000),
        keyFingerprint: auth.keyFingerprint,
      },
      {
        retireEvicted: (evicted) => handlers.retireBrowserSession(env, evicted),
        isDeleted: () => handlers.accountIsDeleted(env, selfHostOwnerAccount),
        replacingSessionId,
      },
    );
    unpublishedSession = session;
    replacedSession = replaced;
    await endSession(
      env.OAUTH_KV,
      request,
      async (prior) => {
        await handlers.retireBrowserSession(env, prior);
        if (prior.id === replacedSession?.id) replacedSession = undefined;
      },
      {
        isDeleted: (account) => handlers.accountIsDeleted(env, account),
        ...(replacingSessionId === null
          ? {}
          : {
              skipIndexRemoval: {
                account: selfHostOwnerAccount,
                id: replacingSessionId,
              },
            }),
      },
    );
    replacedSession = undefined;
    const sessionStamp = await setupAccountStamp(session.id);
    unpublishedSession = undefined;
    return Response.json(
      { sessionStamp },
      {
        status: 200,
        headers: {
          'Set-Cookie': cookie,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      },
    );
  } catch (cause) {
    if (cause instanceof AccountDeletedError)
      return message(cause.message, 410);
    console.error(new Error('Access-key sign-in did not finish.', { cause }));
    return message('Please try again.', 503);
  } finally {
    if (unpublishedSession !== undefined)
      await discardUnpublishedSession(
        env,
        unpublishedSession,
        undefined,
        handlers.accountIsDeleted,
        replacedSession,
      );
  }
}

async function handleLoopbackPair(
  request: Request,
  env: SignInEnvironment,
  origin: string,
  auth: Exclude<AuthConfig, { readonly mode: 'invalid' }>,
): Promise<Response> {
  if (auth.mode !== 'access-key' || origin !== localLoopbackOrigin)
    return message('Not found.', 404);
  if (request.method !== 'POST') return message('POST required.', 405);
  const authorization = request.headers.get('Authorization') ?? '';
  const bearer = /^Bearer\s+(\S+)$/u.exec(authorization)?.[1];
  if (bearer === undefined || !verifyAccessKey(bearer, auth.accessKey))
    return message('A valid access key is required.', 401);
  const { code, expiresAt } = await mintLoopbackPairingCode(
    env.OAUTH_KV,
    auth.keyFingerprint,
  );
  return Response.json(
    {
      code,
      expiresAt,
      url: `${origin}/signin#${new URLSearchParams({ code }).toString()}`,
    },
    {
      status: 200,
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}

async function handleLoopbackVerifyServer(
  request: Request,
  origin: string,
  auth: Exclude<AuthConfig, { readonly mode: 'invalid' }>,
): Promise<Response> {
  if (auth.mode !== 'access-key' || origin !== localLoopbackOrigin)
    return message('Not found.', 404);
  if (request.method !== 'POST') return message('POST required.', 405);
  const requestOrigin = request.headers.get('Origin');
  if (requestOrigin !== null && requestOrigin !== origin)
    return message('Forbidden origin.', 403);
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (fetchSite !== null && fetchSite !== 'same-origin' && fetchSite !== 'none')
    return message('Forbidden cross-site request.', 403);
  if (request.body === null) return message('A nonce is required.', 400);
  const input = await readJsonBody(request.body, 1024);
  if (input.kind === 'oversized')
    return message('Server verification request is too large.', 413);
  if (input.kind !== 'parsed')
    return message('The server verification request is invalid.', 400);
  const body = loopbackVerifyServerRequestSchema.safeParse(input.value);
  if (!body.success)
    return message('The server verification request is invalid.', 400);
  const proof = computeLoopbackServerProof(
    auth.accessKey,
    body.data.nonce,
    origin,
  );
  return Response.json(
    { v: 1, proof },
    {
      status: 200,
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}

async function startSession<Env extends SignInEnvironment>(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  origin: string,
  auth: Exclude<AuthConfig, { readonly mode: 'invalid' }>,
  handlers: SignInHandlers<Env>,
  mode: 'signin' | 'terms' | 'enroll',
): Promise<Response> {
  if (mode !== 'enroll' && auth.mode !== 'firebase')
    return message('Not found.', 404);
  const enroll = mode === 'enroll';
  const optOut = analyticsOptOut(request.headers);
  if (request.method !== 'POST') return message('POST required.', 405);
  const expectedOrigin = enroll ? env.EXTENSION_ORIGIN : origin;
  if (
    (enroll && !extensionOriginSchema.safeParse(expectedOrigin).success) ||
    request.headers.get('Origin') !== expectedOrigin
  )
    return message(
      enroll
        ? 'Connect from the Ventrilo extension.'
        : 'Sign in from the Ventrilo sign-in page.',
      403,
    );
  if (request.body === null) return message('An ID token is required.', 400);
  const input = await readJsonBody(request.body, sessionRequestMaxBytes);
  if (input.kind === 'oversized')
    return message('Sign-in request is too large.', 413);
  if (input.kind !== 'parsed')
    return message('The sign-in request is invalid.', 400);
  const schema = {
    enroll: browserSessionRequestSchema,
    terms: termsTokenSchema,
    signin: sessionRequestSchema,
  }[mode];
  const body = schema.safeParse(input.value);
  if (!body.success) return message('The sign-in request is invalid.', 400);
  if ('sessionStamp' in body.data) {
    const session = await acceptedSession(
      env.OAUTH_KV,
      request,
      keyFingerprintForAuth(auth),
    );
    if (session && (await handlers.accountIsDeleted(env, session.account)))
      return message('This Ventrilo account has been deleted.', 410);
    if (
      !session?.expiresAt ||
      !recentAuthentication(session.authTime) ||
      body.data.sessionStamp !== (await setupAccountStamp(session.id))
    )
      return message(
        'Confirm your current sign-in to connect this browser.',
        401,
      );
    if (optOut) {
      const failed = await persistAnalyticsOptOut(
        env,
        session.account,
        handlers,
      );
      if (failed !== null) return failed;
    }
    const enrolled = await handlers.enrollBrowser(
      env,
      {
        account: session.account,
        id: session.id,
        expiresAt: session.expiresAt,
        ...(session.keyFingerprint === undefined
          ? {}
          : { keyFingerprint: session.keyFingerprint }),
      },
      body.data.browser,
      session.authTime,
      optOut,
    );
    if (!enrolled)
      return message('Sign in again to connect this browser.', 409);
    if (!optOut)
      handlers.recordUsage?.(ctx, env, session.account, request, [
        {
          event: 'mcp_auth_completed',
          surface: 'extension',
          client: null,
          is_new_consent: false,
        },
      ]);
    return new Response(null, { status: 204 });
  }
  if (auth.mode !== 'firebase') return message('Not found.', 404);
  if ('accountStamp' in body.data) {
    const session = await readSession(env.OAUTH_KV, request);
    if (session && (await handlers.accountIsDeleted(env, session.account)))
      return message('This Ventrilo account has been deleted.', 410);
    if (
      !session ||
      body.data.accountStamp !== (await setupAccountStamp(session.account))
    )
      return message(
        'Your account changed. Reload this page to continue.',
        409,
      );
    const authorized = await authorizeCurrentSession(
      env,
      session,
      optOut,
      handlers.authorizeBrowserSession,
      'Sign-in session authorization failed.',
    );
    if (authorized.state === 'unavailable') return authorized.response;
    if (authorized.state !== 'authorized')
      return message(
        'Your account changed. Reload this page to continue.',
        409,
      );
    const hadTerms = await hasAcceptedTerms(env.OAUTH_KV, session.account);
    await acceptTerms(env.OAUTH_KV, session.account, () =>
      handlers.accountIsDeleted(env, session.account),
    );
    await handlers.setupUsage(env, session.account, optOut);
    if (!optOut)
      handlers.recordUsage?.(ctx, env, session.account, request, [
        {
          event: 'mcp_auth_completed',
          surface: 'setup',
          client: null,
          is_new_consent: !hadTerms,
        },
      ]);
    return new Response(null, { status: 204 });
  }
  const identity = await verifyFirebaseIdToken(
    body.data.idToken,
    auth.projectId,
  );
  if (identity === null)
    return message('That sign-in could not be verified. Try again.', 401);
  if (await handlers.accountIsDeleted(env, identity.account))
    return message('This Ventrilo account has been deleted.', 410);
  const browser = 'browser' in body.data ? body.data.browser : undefined;
  const authTime = identity.authTime;
  if (
    enroll &&
    (typeof browser !== 'string' || !recentAuthentication(authTime))
  )
    return message('Sign in again to connect this browser.', 401);

  let unpublishedSession: BrowserSessionBinding | undefined;
  let replacedSession: AccountSessionEntry | undefined;
  let enrollmentMayHaveCommitted = false;
  try {
    // Prepare the replacement before ending the current session.
    const acceptedTerms = await acceptedTermsVersion(
      env.OAUTH_KV,
      identity.account,
    );
    const hadTerms = acceptedTerms !== null;
    const sessionTerms = enroll ? acceptedTerms : termsVersion;
    if (sessionTerms === null)
      return message('Agree to the Terms before connecting this browser.', 403);
    if (!enroll) {
      await acceptTerms(env.OAUTH_KV, identity.account, () =>
        handlers.accountIsDeleted(env, identity.account),
      );
      await handlers.setupUsage(env, identity.account, optOut);
    } else if (optOut) {
      await handlers.setupUsage(env, identity.account, true);
    }
    if (mode === 'terms') {
      if (!optOut)
        handlers.recordUsage?.(ctx, env, identity.account, request, [
          {
            event: 'mcp_auth_completed',
            surface: 'setup',
            client: null,
            is_new_consent: !hadTerms,
          },
        ]);
      return new Response(null, { status: 204 });
    }
    const replacingSessionId = await requestSessionId(request);
    const { cookie, session, replaced } = await createSession(
      env.OAUTH_KV,
      {
        ...identity,
        termsVersion: sessionTerms,
      },
      {
        retireEvicted: (evicted) => handlers.retireBrowserSession(env, evicted),
        isDeleted: () => handlers.accountIsDeleted(env, identity.account),
        replacingSessionId,
      },
    );
    unpublishedSession = session;
    replacedSession = replaced;
    if (typeof browser === 'string' && authTime !== undefined) {
      enrollmentMayHaveCommitted = true;
      const enrolled = await handlers.enrollBrowser(
        env,
        session,
        browser,
        authTime,
        optOut,
      );
      if (!enrolled) {
        enrollmentMayHaveCommitted = false;
        return message(
          'This browser connection changed. Start Connect again.',
          409,
        );
      }
    }
    await endSession(
      env.OAUTH_KV,
      request,
      async (prior) => {
        await handlers.retireBrowserSession(env, prior);
        if (prior.id === replacedSession?.id) replacedSession = undefined;
      },
      {
        isDeleted: (account) => handlers.accountIsDeleted(env, account),
        ...(replacingSessionId === null
          ? {}
          : {
              skipIndexRemoval: {
                account: identity.account,
                id: replacingSessionId,
              },
            }),
      },
    );
    replacedSession = undefined;
    if (await handlers.accountIsDeleted(env, identity.account))
      return message('This Ventrilo account has been deleted.', 410);
    unpublishedSession = undefined;
    if (!optOut)
      handlers.recordUsage?.(ctx, env, identity.account, request, [
        {
          event: 'mcp_auth_completed',
          surface: enroll ? 'extension' : 'setup',
          client: null,
          is_new_consent: enroll ? false : !hadTerms,
        },
      ]);
    return new Response(null, {
      status: 204,
      headers: { 'Set-Cookie': cookie, 'Cache-Control': 'no-store' },
    });
  } catch (cause) {
    if (cause instanceof AccountDeletedError)
      return message(cause.message, 410);
    console.error(new Error('Browser sign-in did not finish.', { cause }));
    return message('Please try again.', 503);
  } finally {
    if (unpublishedSession !== undefined)
      await discardUnpublishedSession(
        env,
        unpublishedSession,
        enrollmentMayHaveCommitted ? handlers.retireBrowserSession : undefined,
        handlers.accountIsDeleted,
        replacedSession,
      );
  }
}

async function signOut<Env extends SignInEnvironment>(
  request: Request,
  env: Env,
  origin: string,
  retireBrowserSession: SignInHandlers<Env>['retireBrowserSession'],
  accountIsDeleted: SignInHandlers<Env>['accountIsDeleted'],
): Promise<Response> {
  if (request.method !== 'POST' || request.headers.get('Origin') !== origin)
    return message('Sign out from the Ventrilo page.', 403);
  const returnTo =
    new URL(request.url).searchParams.get('return') === appSetupGuidesPath
      ? appSetupGuidesPath
      : '/setup';
  try {
    const cookie = await endSession(
      env.OAUTH_KV,
      request,
      (session) => retireBrowserSession(env, session),
      { isDeleted: (account) => accountIsDeleted(env, account) },
    );
    return new Response(null, {
      status: 303,
      headers: {
        Location: signInPath(returnTo),
        'Set-Cookie': cookie,
        'Cache-Control': 'no-store',
      },
    });
  } catch (cause) {
    console.error(new Error('Browser sign-out did not finish.', { cause }));
    return message('Sign-out did not finish. Try again.', 503);
  }
}

async function persistAnalyticsOptOut<Env extends SignInEnvironment>(
  env: Env,
  account: string,
  handlers: SignInHandlers<Env>,
): Promise<Response | null> {
  try {
    await handlers.setupUsage(env, account, true);
    return null;
  } catch (cause) {
    console.error(new Error('Could not persist analytics opt-out.', { cause }));
    return message('Please try again.', 503);
  }
}

async function authorizeConsentSession<Env extends SignInEnvironment>(
  env: Env,
  session: BrowserSessionBinding,
  optOut: boolean,
  authorizeSession: SignInHandlers<Env>['authorizeBrowserSession'],
): Promise<Response | null> {
  try {
    return (await authorizeSession(env, session, optOut))
      ? null
      : message('Your sign-in expired. Connect the app again.', 401);
  } catch (cause) {
    console.error(
      new Error('AI app consent session authorization failed.', { cause }),
    );
    return message('Please try again.', 503);
  }
}

// The OAuth authorization endpoint: sign in, then ask before connecting the app.
async function authorize<Env extends SignInEnvironment>(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  origin: string,
  auth: Exclude<AuthConfig, { readonly mode: 'invalid' }>,
  handlers: SignInHandlers<Env>,
): Promise<Response> {
  const oauth = helpers(env);
  const current = await acceptedSession(
    env.OAUTH_KV,
    request,
    keyFingerprintForAuth(auth),
  );
  const session =
    current === null ? null : await bindBrowserSession(env.OAUTH_KV, current);
  const optOut = analyticsOptOut(request.headers);
  try {
    if (request.method === 'POST') {
      if (session === null)
        return message('Your sign-in expired. Connect the app again.', 401);
      if (request.headers.get('Origin') !== origin)
        return message(
          'Respond to the request from the Ventrilo Connect page.',
          403,
        );
      const form = await request.formData();
      const handle = form.get('handle');
      if (typeof handle !== 'string')
        return message('This page is out of date. Connect the app again.', 400);
      const approve = form.get('decision') === 'approve';
      const sessionFailure =
        optOut || !approve
          ? await authorizeConsentSession(
              env,
              session,
              optOut,
              handlers.authorizeBrowserSession,
            )
          : null;
      if (sessionFailure !== null) return sessionFailure;
      if (!approve) {
        const denied = await oauth.denyConsent(request, handle);
        denied.headers.set('Location', denied.redirectTo);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approved = await oauth.approveConsent(request, handle, {
        scope: [],
      });
      const accountKey = await consentAccountKey(handle);
      const account = await env.OAUTH_KV.get(accountKey);
      if (account !== session.account) {
        new Headers(noticePageHeaders).forEach((value, name) => {
          approved.headers.set(name, value);
        });
        return new Response(
          noticePage(
            'This Connect page is out of date',
            'Start connecting again from your AI app to confirm your current Ventrilo account.',
          ),
          { status: 400, headers: approved.headers },
        );
      }
      const displayed = readDisplayedApp(
        await env.OAUTH_KV.get(`${accountKey}:app`),
      );
      const details =
        displayed ?? (await oauth.describeConsent(approved.request));
      const host = oauthAgentHost(
        details.clientName,
        details.redirectHost,
        details.clientDomain,
      );
      const app = disclosedAppUsage(
        displayed === undefined ? null : displayed.clientName,
        details.redirectHost,
        newAppConnectionKey(),
        [approved.request.clientId, session.account],
      );
      const onboarding =
        form.get('finish') === 'monitor'
          ? {
              attempt: crypto.randomUUID(),
              session: session.id,
            }
          : undefined;
      // Rollback-safe: older Workers validate `props.client` / `props.usageClient`
      // against coarse enums and ignore `props.host`. Storing explicit `null`
      // distinguishes new grants without a host from pre-upgrade grants (`undefined`).
      const props = {
        account: session.account,
        ...legacyPropsClient(host),
        host,
        // Token props carry app identity to MCP without another grant lookup.
        app,
        ...(auth.mode === 'access-key'
          ? { keyFingerprint: auth.keyFingerprint }
          : {}),
      };
      // This account-bridge decision orders approval and retirement. Only an
      // approved request can reach provider code minting or grant replacement.
      const approvalFailure = await authorizeConsentSession(
        env,
        session,
        false,
        handlers.authorizeBrowserSession,
      );
      if (approvalFailure !== null) return approvalFailure;
      if (!isAllowedOAuthRedirectUri(approved.request.redirectUri))
        return message('This app redirect URI is not allowed.', 400);
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: session.account,
        metadata: {
          ...connectedAppMetadata(
            details.clientName,
            details.redirectHost,
            details.clientDomain,
          ),
          // Settings can read the same identity when it removes this grant.
          app,
        },
        scope: [],
        props: {
          ...props,
          ...(onboarding === undefined ? {} : { onboarding }),
        },
      });
      if (await handlers.accountIsDeleted(env, session.account)) {
        await revokeAccountGrants(
          oauth,
          session.account,
          performance.now() + 25_000,
        );
        throw new AccountDeletedError();
      }
      if (!optOut)
        handlers.recordUsage?.(ctx, env, session.account, request, [
          {
            event: 'mcp_auth_completed',
            surface: 'oauth',
            client: host ?? 'other',
            is_new_consent: true,
            app,
          },
        ]);
      if (onboarding !== undefined) {
        new Headers(setupPageHeaders).forEach((value, name) => {
          approved.headers.set(name, value);
        });
        approved.headers.set('Referrer-Policy', 'no-referrer');
        return new Response(
          appApprovalPage(
            redirectTo,
            {
              attempt: onboarding.attempt,
              accountStamp: await setupAccountStamp(session.account),
            },
            extensionIdentityMeta(env.EXTENSION_ORIGIN),
          ),
          {
            headers: approved.headers,
          },
        );
      }
      approved.headers.set('Location', redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }
    const authRequest = await oauth.parseAuthRequest(request);
    if (!isAllowedOAuthRedirectUri(authRequest.redirectUri))
      return message('This app redirect URI is not allowed.', 400);
    if (session === null) {
      const url = new URL(request.url);
      return Response.redirect(
        new URL(signInPath(`${url.pathname}${url.search}`), origin).href,
        302,
      );
    }
    const sessionFailure = await authorizeConsentSession(
      env,
      session,
      optOut,
      handlers.authorizeBrowserSession,
    );
    if (sessionFailure !== null) return sessionFailure;
    const details = await oauth.describeConsent(authRequest);
    const consent = await oauth.beginConsent(authRequest);
    const accountKey = await consentAccountKey(consent.handle);
    // Keep the original account value readable by a rollback Worker.
    const isDeleted = () => handlers.accountIsDeleted(env, session.account);
    const expiry = { expirationTtl: consentAccountSeconds };
    await Promise.all([
      writeAccountRecord(
        env.OAUTH_KV,
        session.account,
        accountKey,
        session.account,
        isDeleted,
        expiry,
      ),
      writeAccountRecord(
        env.OAUTH_KV,
        session.account,
        `${accountKey}:app`,
        JSON.stringify(consentAppSchema.parse(details)),
        isDeleted,
        expiry,
      ),
    ]);
    new Headers(consentPageHeaders(details.redirectUri)).forEach(
      (value, name) => {
        consent.headers.set(name, value);
      },
    );
    return new Response(
      consentPage(
        details,
        consent.handle,
        session.email,
        extensionInstallSchema.parse(env.EXTENSION_INSTALL),
        extensionIdentityMeta(env.EXTENSION_ORIGIN),
      ),
      {
        headers: consent.headers,
      },
    );
  } catch (error) {
    if (error instanceof AccountDeletedError)
      return message(error.message, 410);
    if (error instanceof AuthorizationError && error.redirectTo !== undefined)
      return Response.redirect(error.redirectTo, 302);
    // The consent page's single-use, ten-minute approval is gone: submitted
    // twice, left open too long, or restored from history.
    if (error instanceof AuthorizationError && request.method === 'POST')
      return new Response(
        noticePage(
          'This Connect page expired',
          'It was open too long or already used. Check your AI app before starting again.',
        ),
        { status: 400, headers: noticePageHeaders },
      );
    if (error instanceof AuthorizationError)
      return message(error.description, 400);
    if (error instanceof CimdFetchError)
      return message('This app could not be verified.', 400);
    throw error;
  }
}

// After sign-in, connect this Chrome profile if it still needs authorization.
async function setup<Env extends SignInEnvironment>(
  request: Request,
  env: Env,
  origin: string,
  auth: Exclude<AuthConfig, { readonly mode: 'invalid' }>,
  handlers: SignInHandlers<Env>,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/setup/browser.js' || url.pathname === '/setup/page.js')
    return new Response(
      url.pathname === '/setup/browser.js' ? setupBrowserScript : setupScript,
      {
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      },
    );
  const current = await acceptedSession(
    env.OAUTH_KV,
    request,
    keyFingerprintForAuth(auth),
  );
  const authorized = await authorizeCurrentSession(
    env,
    current,
    analyticsOptOut(request.headers),
    handlers.authorizeBrowserSession,
    'Setup session authorization failed.',
  );
  if (authorized.state === 'unavailable') return authorized.response;
  if (authorized.state !== 'authorized')
    return Response.redirect(
      new URL(signInPath(`${url.pathname}${url.search}`), origin).href,
      302,
    );
  const { session } = authorized;
  const browser =
    url.pathname + url.search === appSetupGuidesPath
      ? undefined
      : {
          install: extensionInstallSchema.parse(env.EXTENSION_INSTALL),
          meta: await setupBrowserMeta(env.EXTENSION_ORIGIN, session.account),
        };
  return new Response(
    setupPage(
      setupLinks(origin),
      session.email,
      browser,
      origin === localLoopbackOrigin,
    ),
    {
      headers: setupPageHeaders,
    },
  );
}

async function appConnection<Env extends SignInEnvironment>(
  request: Request,
  env: Env,
  origin: string,
  auth: Exclude<AuthConfig, { readonly mode: 'invalid' }>,
  handlers: SignInHandlers<Env>,
): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== 'GET') return message('GET required.', 405);
  const current = await acceptedSession(
    env.OAUTH_KV,
    request,
    keyFingerprintForAuth(auth),
  );
  const authorized = await authorizeCurrentSession(
    env,
    current,
    analyticsOptOut(request.headers),
    handlers.authorizeBrowserSession,
    'App connection session authorization failed.',
  );
  if (authorized.state === 'unavailable') return authorized.response;
  if (authorized.state !== 'authorized')
    return message('Sign in to check the AI app connection.', 401);
  const { session } = authorized;
  const attempt = z.uuid().safeParse(url.searchParams.get('attempt'));
  if (!attempt.success)
    return message('The AI app connection is missing.', 400);
  const accountStamp = await setupAccountStamp(session.account);
  if (url.searchParams.get(monitorAccountStampQuery) !== accountStamp)
    return message(
      'Sign in to the Ventrilo account connected to this AI app.',
      409,
    );
  if (url.pathname === appConnectionPath) {
    return new Response(
      appConnectionPage(
        browserSetupMonitorUrl(origin, accountStamp).href,
        extensionIdentityMeta(env.EXTENSION_ORIGIN),
      ),
      {
        headers: setupPageHeaders,
      },
    );
  }
  const complete = await handlers.appOnboardingReceipt(
    env,
    session.account,
    session.id,
    attempt.data,
    'check-onboarding',
  );
  return new Response(null, { status: complete ? 204 : 404 });
}

type ConnectedAppRemoval =
  | { readonly revoked: true }
  | { readonly status: 401 | 404 | 503; readonly detail: string };

async function removeConnectedApp<Env extends SignInEnvironment>(
  env: Env,
  handlers: SignInHandlers<Env>,
  actor: AppGrantActor,
  id: string,
  request: Request,
  ctx: ExecutionContext,
): Promise<ConnectedAppRemoval> {
  const oauth = helpers(env);
  const grant = await findAccountAppGrant(oauth, actor.account, id);
  if (grant === undefined)
    return { status: 404, detail: 'This connected app could not be found.' };
  const { app, metadata, needsExchangeProof } = grant;
  const optOut = analyticsOptOut(request.headers);
  const connected =
    !optOut &&
    (!needsExchangeProof ||
      (await handlers
        .hasConnectedAppGrant(env, actor.account, {
          includeRecent: false,
          trackedIds: [id],
          legacyIds: [],
        })
        .catch((cause: unknown) => {
          console.warn(
            new Error(
              'App exchange state could not be checked for analytics.',
              { cause },
            ),
          );
          return false;
        })));
  const record = connected
    ? () => {
        handlers.recordUsage?.(ctx, env, actor.account, request, [
          {
            event: 'mcp_app_disconnected',
            reason: 'user_removed',
            client:
              oauthAgentHost(
                app.name ?? '',
                app.redirectHost ?? '',
                app.publisherHost ?? undefined,
              ) ?? 'other',
            app: savedAppUsage.safeParse(metadata).data?.app,
          },
        ]);
      }
    : undefined;
  if (!(await handlers.revokeAppGrant(env, actor, id, app, record, optOut)))
    return { status: 401, detail: 'This Monitor authorization has ended.' };
  try {
    await oauth.revokeGrant(id, actor.account);
  } catch (cause) {
    console.error(new Error('Revoked AI app token cleanup failed.', { cause }));
    return {
      status: 503,
      detail:
        'Access is blocked. Token cleanup did not finish. Refresh Settings to try again.',
    };
  }
  return { revoked: true };
}

async function connectedAppsResponse<Env extends SignInEnvironment>(
  request: Request,
  env: Env,
  origin: string,
  auth: Exclude<AuthConfig, { readonly mode: 'invalid' }>,
  handlers: SignInHandlers<Env>,
  ctx: ExecutionContext,
): Promise<Response> {
  const revoke = new URL(request.url).pathname === revokeConnectedAppPath;
  if (request.method !== (revoke ? 'POST' : 'GET'))
    return message('Method not allowed.', 405);
  if (revoke && request.headers.get('Origin') !== origin)
    return message('Remove access from the Ventrilo Monitor.', 403);
  const current = await acceptedSession(
    env.OAUTH_KV,
    request,
    keyFingerprintForAuth(auth),
  );
  const session =
    current === null ? null : await bindBrowserSession(env.OAUTH_KV, current);
  if (session === null) return message('Sign in to Ventrilo first.', 401);
  const { account, id: sessionId, expiresAt, keyFingerprint } = session;
  try {
    if (!(await handlers.authorizeBrowserSession(env, session)))
      return message('This Monitor authorization has ended.', 401);
    if (!revoke) {
      const setup =
        new URL(request.url).searchParams.get(appConnectionsQuery) === '1';
      const readExchanged = handlers.readExchangedAppGrants;
      const apps = setup
        ? {
            apps: [],
            connected: await hasActiveConnectedApp(
              helpers(env),
              account,
              (check) => handlers.hasConnectedAppGrant(env, account, check),
            ),
          }
        : await readConnectedApps(
            helpers(env),
            account,
            (ids) => handlers.readAppGrantStates(env, account, ids),
            await handlers.readRevokedApps(env, account),
            readExchanged === undefined
              ? undefined
              : (ids) => readExchanged(env, account, ids),
          );
      if (!(await handlers.authorizeBrowserSession(env, session)))
        return message('This Monitor authorization has ended.', 401);
      return Response.json(apps);
    }
    if (request.body === null) return message('Choose a connected app.', 400);
    const input = await readJsonBody(request.body, 1024);
    if (input.kind === 'oversized')
      return message('The removal request is too large.', 413);
    const app = revokeConnectedAppSchema.safeParse(
      input.kind === 'parsed' ? input.value : null,
    );
    if (!app.success) return message('Choose a connected app.', 400);
    const result = await removeConnectedApp(
      env,
      handlers,
      {
        account,
        session: {
          id: sessionId,
          expiresAt,
          ...(keyFingerprint === undefined ? {} : { keyFingerprint }),
        },
      },
      app.data.id,
      request,
      ctx,
    );
    return 'status' in result
      ? message(result.detail, result.status)
      : Response.json(result);
  } catch (cause) {
    console.error(new Error('Connected AI apps request failed.', { cause }));
    return message('Connected AI apps are temporarily unavailable.', 503);
  }
}

async function mcpGrantId(
  env: SignInEnvironment,
  ctx: ExecutionContext,
  props: z.infer<typeof propsSchema>,
): Promise<string | null> {
  if (props.grantId !== undefined) return props.grantId;
  // Access tokens already issued before the exchange callback stamped the ID
  // stay usable for their original lifetime. Resolve them through the provider.
  const auth = verifiedAuthSchema.safeParse('auth' in ctx ? ctx.auth : null);
  if (!auth.success) return null;
  const token = await helpers(env).unwrapToken(auth.data.token);
  if (token?.userId !== props.account) return null;
  return revokeConnectedAppSchema.shape.id.parse(token.grantId);
}

/** The Worker's fetch handler: OAuth endpoints, sign-in pages, then `handlers`. */
export function createSignIn<Env extends SignInEnvironment>(
  handlers: SignInHandlers<Env>,
): ((
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  origin: URL,
) => Promise<Response>) & {
  eraseAccountCredentials(
    env: Env,
    origin: URL,
    account: string,
    cleanup: {
      readonly checkpoint: CredentialCleanupCheckpoint;
      readonly readRecords: (
        keys: readonly string[],
      ) => Promise<ReadonlyMap<string, string | null>>;
    },
  ): Promise<void>;
} {
  let provider: {
    readonly origin: string;
    readonly value: OAuthProvider<Env>;
  } | null = null;

  function options(
    origin: string,
    captureIssuance: (
      account: string,
      grant: string,
      exchange?: CodeExchange,
    ) => void,
  ): OAuthProviderOptions<Env> {
    return {
      apiRoute: '/mcp',
      apiHandler: {
        fetch: async (request, env, ctx) => {
          const auth = resolveAuthConfig(env);
          if (auth.mode === 'invalid') return message(auth.reason, 503);
          const props = propsSchema.parse(ctx.props);
          if (!tokenMatchesAuth(auth, props.keyFingerprint))
            return new Response(null, {
              status: 401,
              headers: {
                'Cache-Control': 'no-store',
                'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
              },
            });
          if (await handlers.accountIsDeleted(env, props.account))
            return message('This Ventrilo account has been deleted.', 401);
          const { account } = props;
          const id = await mcpGrantId(env, ctx, props);
          const optOut = analyticsOptOut(request.headers);
          if (
            id === null ||
            !(await handlers.allowAppGrant(env, account, id, true, optOut))
          )
            return new Response(null, {
              status: 401,
              headers: {
                'Cache-Control': 'no-store',
                'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
              },
            });
          return handlers.mcp(
            request,
            env,
            account,
            {
              read: async () =>
                readConnectedApps(
                  helpers(env),
                  account,
                  (ids) => handlers.readAppGrantStates(env, account, ids),
                  await handlers.readRevokedApps(env, account),
                ),
            },
            ctx,
            tokenHost(props),
            appUsageSchema.safeParse(props.app).data,
            tokenAppDomain(props.app),
          );
        },
      },
      defaultHandler: {
        fetch: async (request, env, ctx) => {
          const url = new URL(request.url);
          const asset = assets[url.pathname];
          if (asset !== undefined)
            return new Response(asset.body, {
              headers: {
                'Content-Type': asset.type,
                'Cache-Control': 'public, max-age=86400',
                'X-Content-Type-Options': 'nosniff',
              },
            });
          const loadActiveAccount = async (
            allowDeleted: boolean,
          ): Promise<
            | { readonly state: 'error'; readonly response: Response }
            | {
                readonly state: 'ready';
                readonly auth: Exclude<
                  AuthConfig,
                  { readonly mode: 'invalid' }
                >;
                readonly keyFingerprint: string | undefined;
                readonly current: BrowserSession | null;
                readonly deleted: boolean;
              }
          > => {
            const auth = resolveAuthConfig(env);
            if (auth.mode === 'invalid')
              return {
                state: 'error',
                response: authMisconfiguredResponse(auth.reason),
              };
            const keyFingerprint = keyFingerprintForAuth(auth);
            const current = await readSession(
              env.OAUTH_KV,
              request,
              keyFingerprint,
            );
            const deleted =
              current !== null &&
              (await handlers.accountIsDeleted(env, current.account));
            if (deleted && !allowDeleted)
              return {
                state: 'error',
                response: message(
                  'This Ventrilo account has been deleted.',
                  410,
                ),
              };
            return { state: 'ready', auth, keyFingerprint, current, deleted };
          };
          if (sameOriginApiPaths.has(url.pathname))
            return sameOriginApi(request, async () => {
              const gate = await loadActiveAccount(false);
              if (gate.state === 'error') return gate.response;
              return url.pathname === appConnectionStatusPath
                ? appConnection(request, env, origin, gate.auth, handlers)
                : connectedAppsResponse(
                    request,
                    env,
                    origin,
                    gate.auth,
                    handlers,
                    ctx,
                  );
            });
          const gate = await loadActiveAccount(
            deletedAllowedPaths.has(url.pathname),
          );
          if (gate.state === 'error') return gate.response;
          const { auth, keyFingerprint, current, deleted } = gate;
          switch (url.pathname) {
            case '/signin': {
              const authorized = await authorizeCurrentSession(
                env,
                deleted ? null : current,
                analyticsOptOut(request.headers),
                handlers.authorizeBrowserSession,
                'Sign-in page session authorization failed.',
              );
              if (authorized.state === 'unavailable')
                return authorized.response;
              const session =
                authorized.state === 'authorized' ? authorized.session : null;
              const pairing =
                auth.mode === 'access-key' &&
                origin === localLoopbackOrigin &&
                url.search === '?pair=1';
              const returnTo = signInReturn(
                pairing ? '/setup' : url.searchParams.get('return'),
                origin,
              );
              if (
                session !== null &&
                (await acceptedSession(env.OAUTH_KV, request, keyFingerprint))
              ) {
                if (!pairing) return Response.redirect(returnTo, 302);
                // A stale session needs the page to redeem #code. A fresh
                // session can continue without carrying the fragment forward.
                if (recentAuthentication(session.authTime))
                  return Response.redirect(`${returnTo}#`, 302);
              }
              if (auth.mode === 'access-key')
                return new Response(
                  accessKeySignInPage({
                    returnTo,
                    loopback: origin === localLoopbackOrigin,
                  }),
                  { headers: accessKeySignInPageHeaders },
                );
              const firebase = firebaseConfigFromAuth(auth);
              return new Response(
                signInPage(
                  firebase,
                  returnTo,
                  session && {
                    email: session.email,
                    stamp: await setupAccountStamp(session.account),
                  },
                ),
                { headers: signInPageHeaders(firebase) },
              );
            }
            case '/signin/page.js':
              return new Response(
                auth.mode === 'access-key'
                  ? accessKeySignInScript
                  : signInScript,
                {
                  headers: {
                    'Content-Type': 'text/javascript; charset=utf-8',
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options': 'nosniff',
                  },
                },
              );
            case '/signin/session':
              return startSession(
                request,
                env,
                ctx,
                origin,
                auth,
                handlers,
                'signin',
              );
            case '/signin/terms':
              return startSession(
                request,
                env,
                ctx,
                origin,
                auth,
                handlers,
                'terms',
              );
            case accessKeySignInPath:
              return handleAccessKeySignIn(
                request,
                env,
                origin,
                auth,
                handlers,
              );
            case loopbackPairPath:
              return handleLoopbackPair(request, env, origin, auth);
            case loopbackVerifyServerPath:
              return handleLoopbackVerifyServer(request, origin, auth);
            case browserConnectPath: {
              const candidate =
                deleted || url.searchParams.has('reauth')
                  ? null
                  : await acceptedSession(
                      env.OAUTH_KV,
                      request,
                      keyFingerprint,
                    );
              const eligible =
                candidate?.expiresAt !== undefined &&
                recentAuthentication(candidate.authTime)
                  ? candidate
                  : null;
              const authorized = await authorizeCurrentSession(
                env,
                eligible,
                analyticsOptOut(request.headers),
                handlers.authorizeBrowserSession,
                'Browser connect session authorization failed.',
              );
              if (authorized.state === 'unavailable')
                return authorized.response;
              const recent =
                authorized.state === 'authorized'
                  ? {
                      email: authorized.session.email,
                      stamp: await setupAccountStamp(authorized.session.id),
                    }
                  : null;
              const browser = {
                install: extensionInstallSchema.parse(env.EXTENSION_INSTALL),
                meta: extensionIdentityMeta(env.EXTENSION_ORIGIN),
              };
              const returnTo = signInReturn(
                url.searchParams.get('return') ?? '/setup',
                origin,
              );
              if (auth.mode === 'access-key')
                return new Response(
                  accessKeySignInPage({
                    returnTo,
                    loopback: origin === localLoopbackOrigin,
                    sessionStamp: recent?.stamp,
                    browser,
                  }),
                  { headers: accessKeySignInPageHeaders },
                );
              const firebase = firebaseConfigFromAuth(auth);
              return new Response(
                signInPage(firebase, returnTo, recent, browser),
                { headers: signInPageHeaders(firebase) },
              );
            }
            case browserEnrollmentPath:
              return startSession(
                request,
                env,
                ctx,
                origin,
                auth,
                handlers,
                'enroll',
              );
            case appAuthorizePath:
              return authorize(request, env, ctx, origin, auth, handlers);
            case '/setup':
            case '/setup/browser.js':
            case '/setup/page.js':
              return setup(request, env, origin, auth, handlers);
            case appConnectionPath:
              return appConnection(request, env, origin, auth, handlers);
            case '/signout':
              return signOut(
                request,
                env,
                origin,
                handlers.retireBrowserSession,
                handlers.accountIsDeleted,
              );
            default: {
              const session = await acceptedSession(
                env.OAUTH_KV,
                request,
                keyFingerprint,
              );
              if (
                url.pathname === browserEnrollmentStatusPath &&
                request.method === 'GET' &&
                session !== null &&
                !(await isSetupAccountCurrent(request, session.account))
              )
                return message(
                  'Reload setup for your current Ventrilo account.',
                  410,
                );
              return handlers.app(request, env, session, ctx);
            }
          }
        },
      },
      authorizeEndpoint: appAuthorizePath,
      tokenEndpoint: '/oauth/token',
      tokenExchangeCallback: async ({
        userId,
        grantId,
        grantType,
        env,
        props,
      }) => {
        const auth = resolveAuthConfig(env);
        if (auth.mode === 'invalid')
          throw new OAuthError('temporarily_unavailable', {
            description: auth.reason,
          });
        const { onboarding, ...accessToken } = propsSchema.parse(props);
        if (!tokenMatchesAuth(auth, accessToken.keyFingerprint))
          throw new OAuthError('invalid_grant', {
            description:
              'This authorization is no longer valid. Sign in again to reconnect.',
          });
        const codeExchange = grantType === GrantType.AUTHORIZATION_CODE;
        captureIssuance(
          userId,
          grantId,
          codeExchange
            ? {
                onboarding,
                app: appUsageSchema.safeParse(accessToken.app).data,
                client: tokenHost(accessToken) ?? 'other',
              }
            : undefined,
        );
        if (await handlers.accountIsDeleted(env, userId))
          throw new OAuthError('invalid_grant', {
            description: 'This Ventrilo account has been deleted.',
          });
        if (!(await handlers.allowAppGrant(env, userId, grantId, false)))
          throw new OAuthError('invalid_grant', {
            description: 'This app authorization has been revoked.',
          });
        return { accessTokenProps: { ...accessToken, grantId } };
      },
      clientRegistrationEndpoint: '/oauth/register',
      clientRegistrationTTL: clientRegistrationTtlSeconds,
      allowPrivateUseRedirectUris: true,
      clientRegistrationCallback: ({ clientMetadata }) => {
        const redirectUris = clientMetadata['redirect_uris'];
        if (
          !Array.isArray(redirectUris) ||
          redirectUris.length === 0 ||
          redirectUris.length > maxRegistrationRedirectUris
        ) {
          return {
            code: 'invalid_client_metadata',
            description: `redirect_uris must contain between 1 and ${String(maxRegistrationRedirectUris)} URIs.`,
            status: 400,
          };
        }
        for (const uri of redirectUris) {
          if (typeof uri !== 'string' || !isAllowedOAuthRedirectUri(uri)) {
            return {
              code: 'invalid_redirect_uri',
              description:
                'Redirect URI must use https, loopback http, or an allowed native app scheme.',
              status: 400,
            };
          }
        }
        const clientName = clientMetadata['client_name'];
        if (
          typeof clientName === 'string' &&
          clientName.length > maxRegistrationClientNameLength
        ) {
          return {
            code: 'invalid_client_metadata',
            description: `client_name must be at most ${String(maxRegistrationClientNameLength)} characters.`,
            status: 400,
          };
        }
        const contacts = clientMetadata['contacts'];
        if (
          Array.isArray(contacts) &&
          contacts.length > maxRegistrationContacts
        ) {
          return {
            code: 'invalid_client_metadata',
            description: `contacts must contain at most ${String(maxRegistrationContacts)} entries.`,
            status: 400,
          };
        }
        return undefined;
      },
      clientIdMetadataDocumentEnabled: origin !== localLoopbackOrigin,
      // AI apps stay connected while they are used at least once a month.
      refreshTokenIdleTTL: sessionSeconds,
      resourceMetadata: {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        resource_name: 'Ventrilo',
      },
    };
  }

  const fetch = async (
    request: Request,
    env: Env,
    ctx: ExecutionContext,
    origin: URL,
  ): Promise<Response> => {
    const requestPathname = new URL(request.url).pathname;
    if (requestPathname === '/oauth/register') {
      const guarded = await guardClientRegistration(request, origin.origin);
      if (!guarded.ok) return guarded.response;
      request = guarded.request;
    }
    if (request.method === 'POST' && requestPathname === '/oauth/token') {
      const oauth = getOAuthApi(
        options(origin.origin, unscopedTokenIssuance),
        env,
      );
      const issuance = createTokenIssuance(
        (account) => handlers.accountIsDeleted(env, account),
        oauth,
      );
      let exchanged:
        (CodeExchange & { account: string; grant: string }) | undefined;
      const tokenProvider = new OAuthProvider(
        options(origin.origin, (account, grant, exchange) => {
          issuance.capture(account, grant);
          if (exchange !== undefined)
            exchanged = { account, grant, ...exchange };
        }),
      );
      type TokenResult =
        | { readonly state: 'response'; readonly response: Response }
        | { readonly state: 'failure'; readonly cause: unknown };
      const result = await tokenProvider.fetch(request, env, ctx).then(
        (response): TokenResult => ({ state: 'response', response }),
        (cause: unknown): TokenResult => ({ state: 'failure', cause }),
      );
      let deleted: boolean;
      try {
        deleted = await issuance.finish();
      } catch (cause) {
        if (result.state === 'response') await result.response.body?.cancel();
        if (result.state === 'failure')
          throw new AggregateError(
            [result.cause, cause],
            'Token issuance and its cleanup failed.',
            { cause },
          );
        throw cause;
      }
      if (result.state === 'failure') throw result.cause;
      if (deleted) {
        await result.response.body?.cancel();
        return Response.json(
          {
            error: 'invalid_grant',
            error_description: 'This Ventrilo account has been deleted.',
          },
          {
            status: 400,
            headers: {
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            },
          },
        );
      }
      if (result.response.ok && exchanged !== undefined) {
        const {
          account,
          grant,
          app,
          client,
          onboarding: exchangeOnboarding,
        } = exchanged;
        const optOut = analyticsOptOut(request.headers);
        const connected = optOut
          ? undefined
          : () => {
              handlers.recordUsage?.(ctx, env, account, request, [
                { event: 'mcp_app_connected', client, app },
              ]);
            };
        let exchangeState: 'recorded' | 'deleted' | 'failed';
        try {
          exchangeState = await handlers.recordAppGrantExchange(
            env,
            account,
            grant,
            exchangeOnboarding,
            connected,
            optOut,
          );
        } catch (cause: unknown) {
          exchangeState = 'failed';
          const log =
            exchangeOnboarding === undefined ? console.warn : console.error;
          const detail =
            exchangeOnboarding === undefined
              ? 'Could not record AI app connection exchange.'
              : 'Could not confirm AI app onboarding.';
          log(new Error(detail, { cause }));
        }
        if (exchangeState === 'deleted') {
          await result.response.body?.cancel();
          await oauth.revokeGrant(grant, account);
          return Response.json(
            {
              error: 'invalid_grant',
              error_description: 'This Ventrilo account has been deleted.',
            },
            {
              status: 400,
              headers: {
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
              },
            },
          );
        }
      }
      return result.response;
    }
    if (provider?.origin !== origin.origin)
      provider = {
        origin: origin.origin,
        value: new OAuthProvider(options(origin.origin, unscopedTokenIssuance)),
      };
    try {
      return await provider.value.fetch(request, env, ctx);
    } catch (cause) {
      if (cause instanceof AccountDeletedError)
        return message(cause.message, 410);
      throw cause;
    }
  };
  return Object.assign(fetch, {
    eraseAccountCredentials: (
      env: Env,
      origin: URL,
      account: string,
      cleanup: {
        readonly checkpoint: CredentialCleanupCheckpoint;
        readonly readRecords: (
          keys: readonly string[],
        ) => Promise<ReadonlyMap<string, string | null>>;
      },
    ) =>
      eraseAccountCredentials(
        env.OAUTH_KV,
        getOAuthApi(options(origin.origin, unscopedTokenIssuance), env),
        account,
        cleanup.checkpoint,
        cleanup.readRecords,
      ),
  });
}
