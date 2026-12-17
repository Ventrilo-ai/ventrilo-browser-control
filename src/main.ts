import monitorHtml from '../dist/monitor/index.html.txt';
import monitorJs from '../dist/monitor/page.js.txt';
import monitorCss from '../dist/monitor/page.css.txt';
import monitorIcon from '../plugins/ventrilo/assets/icon.svg';
import monitorAppHtml from '../dist/monitor/app.html.txt';
import browserUninstallScript from '../dist/setup/browser-uninstall.js.txt';
import localCliScript from '../dist/setup/local-cli.js.txt';
import { WorkerEntrypoint } from 'cloudflare:workers';
import type {
  DurableObjectNamespace,
  ScheduledController,
  Response as WorkersResponse,
} from '@cloudflare/workers-types/index.ts';

import {
  bindBrowserSession,
  browserUninstallPage,
  browserUninstallPageHeaders,
  createSignIn,
  escapeHtml,
  extensionIdentityMeta,
  extensionInstallSchema,
  extensionStoreMeta,
  handleAccountDeletionRequest,
  localCliPage,
  localCliPageHeaders,
  localCliPath,
  localLoopbackOrigin,
  monitorProfileHead,
  resolveAuthConfig,
  signInPath,
  type BrowserSession,
  type ConnectedAppOperations,
  type SignInEnvironment,
  setupAccountStamp,
} from './sign-in/index.ts';
import {
  browserSocketPath,
  browserListPath,
  type ThreadContext,
} from './browser-bridge/index.ts';
import {
  checkBridgeHealth,
  claimMonitorInvitation,
  seeBrowserPage,
  reloadBrowserTab,
  closeBrowserTabs,
  findBrowserText,
  clickBrowser,
  listBrowserTabs,
  listBrowsers,
  trackSession,
  setupUsage,
  recordAccountUsage,
  routeBrowserConnection,
  routeBrowserUninstall,
  enrollBrowser,
  authorizeBrowserSession,
  authorizeMonitorTranscribe,
  retireBrowserSession,
  readAppGrantStates,
  recordAppGrantExchange,
  hasConnectedAppGrant,
  appOnboardingReceipt,
  readRevokedApps,
  allowAppGrant,
  revokeAppGrant,
  isMonitorProducerPath,
  routeMonitorRequest,
  requestMonitorApp,
  requestMcpEvents,
  accountIsDeleted,
  accountCleanupCheckpoint,
  eraseAccountData,
  deletedBrowserAccounts,
  readMonitorBody,
  scrollBrowser,
  seekBrowserVideo,
  inspectBrowserVideo,
  sampleBrowserVideo,
  openBrowserLink,
  navigateBrowserTab,
  writeBrowser,
  writeBrowserFields,
  clickBrowserPoints,
  clickBrowserSequence,
  pressBrowserKey,
  runBrowserSteps,
  uploadBrowserFile,
  prepareBrowserFileUpload,
  resolveBridgeRoutingKeyring,
  takeBrowserFileUpload,
  settleBrowserFileUpload,
  routeFileUpload,
  type BridgeRoutingKeyring,
} from './browser-bridge/server.ts';
import { analyticsOptOut, type AppUsageIdentity } from './analytics/index.ts';
import { handleMcpRequest, type BrowserOperations } from './mcp/index.ts';
import { FeedbackInbox, feedbackInboxName } from './feedback/inbox.ts';
import {
  type AgentHost,
  type ActivityControl,
  browserSetupMonitorPath,
  browserSetupMonitorUrl,
  browserUninstallPath,
  monitorAccountStampQuery,
  monitorTranscribePath,
  monitorTranscribeResultSchema,
  parseExtensionOriginId,
} from './monitor/index.ts';

// Shared development runs the same bridge code under a separate class name.
export {
  AccountBridge,
  AccountBridge as DevelopmentAccountBridge,
} from './browser-bridge/server.ts';
export { FeedbackInbox };

const assetBodies: Readonly<Record<string, string | ArrayBuffer>> = {
  'index.html': monitorHtml,
  'page.js': monitorJs,
  'page.css': monitorCss,
  'icon.svg': monitorIcon,
};

const assetTypes: Readonly<Record<string, string>> = {
  'index.html': 'text/html; charset=utf-8',
  'page.css': 'text/css; charset=utf-8',
  'page.js': 'text/javascript; charset=utf-8',
  'icon.svg': 'image/svg+xml',
};

const hstsHeaderValue = 'max-age=31536000';

interface WorkersAiBinding {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

interface WorkerEnvironment extends SignInEnvironment {
  readonly OAUTH_KV: SignInEnvironment['OAUTH_KV'] & {
    get(keys: string[]): Promise<Map<string, string | null>>;
  };
  /** Optional Cloudflare Workers AI binding for Monitor voice transcription. */
  readonly AI?: WorkersAiBinding;
  /** This Worker's own public origin, such as `https://mcp.ventrilo.ai`. */
  readonly MCP_ORIGIN: string;
  readonly POSTHOG_PROJECT_TOKEN?: unknown;
  readonly OPENAI_APPS_CHALLENGE?: unknown;
  /** Matching portal account-deletion page, such as `https://chat.ventrilo.ai/delete-account`. */
  readonly ACCOUNT_DELETION_URL?: string;
  readonly FILE_TRANSFER_DIAGNOSTICS?: unknown;
  readonly BRIDGE_ROUTING_SECRET?: unknown;
  readonly BRIDGE_ROUTING_SECRET_PREVIOUS?: unknown;
  /** Explicit dev-only opt-in (set only by `pnpm dev`) permitting loopback HTTP against a remote HTTPS `MCP_ORIGIN`. */
  readonly DEV_ALLOW_LOOPBACK_HOST?: unknown;
  readonly CHAT_ATTACHMENT_ALLOWED_HOSTS?: unknown;
  readonly BROWSER_BRIDGES: DurableObjectNamespace;
  readonly FEEDBACK_INBOX?: DurableObjectNamespace<FeedbackInbox>;
}

// A malformed `MCP_ORIGIN` fails the request before any routing.
// Plain HTTP is permitted strictly for the canonical local loopback origin.
function configuredOrigin(env: WorkerEnvironment): URL {
  const origin = new URL(env.MCP_ORIGIN);
  if (
    origin.origin === env.MCP_ORIGIN &&
    (origin.protocol === 'https:' || origin.origin === localLoopbackOrigin)
  )
    return origin;
  throw new Error(
    `MCP_ORIGIN must be an exact https origin or ${localLoopbackOrigin}.`,
  );
}

function matchesRequestHost(rawHost: string | null, expected: URL): boolean {
  if (rawHost === null) return false;
  const host = rawHost.toLowerCase();
  if (host === expected.host) return true;
  // RFC 9110 permits clients/proxies to send explicit `:443` on HTTPS requests.
  return (
    expected.protocol === 'https:' &&
    expected.port === '' &&
    host === `${expected.hostname}:443`
  );
}

function isLoopbackDevRequest(request: Request, url: URL): boolean {
  if (
    url.protocol !== 'http:' ||
    (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost')
  )
    return false;
  return matchesRequestHost(request.headers.get('Host'), url);
}

function requestHostAllowed(
  request: Request,
  url: URL,
  origin: URL,
  allowLoopbackDev: boolean,
): boolean {
  if (url.origin === origin.origin)
    return matchesRequestHost(request.headers.get('Host'), origin);
  return allowLoopbackDev && isLoopbackDevRequest(request, url);
}

function withTransportSecurity(
  response: Response,
  url: URL,
  origin: URL,
): Response {
  if (
    origin.protocol !== 'https:' ||
    url.protocol !== 'https:' ||
    response.status === 101
  )
    return response;
  const headers = new Headers(response.headers);
  if (!headers.has('Strict-Transport-Security'))
    headers.set('Strict-Transport-Security', hstsHeaderValue);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function usageAnalyticsEnabled(env: WorkerEnvironment): boolean {
  return (
    typeof env.POSTHOG_PROJECT_TOKEN === 'string' &&
    env.POSTHOG_PROJECT_TOKEN.trim() !== ''
  );
}

function usageAnalyticsMeta(env: WorkerEnvironment): string {
  return usageAnalyticsEnabled(env)
    ? ''
    : '<meta name="ventrilo-usage-analytics" content="disabled">';
}

async function healthResponse(
  env: WorkerEnvironment,
  origin: URL,
  routingKeys: BridgeRoutingKeyring | null,
): Promise<Response> {
  const auth = resolveAuthConfig(env);
  const routingSecretOk = routingKeys !== null;
  let kvOk: boolean;
  try {
    await env.OAUTH_KV.list({ prefix: 'ventrilo-health:', limit: 1 });
    kvOk = true;
  } catch {
    kvOk = false;
  }
  const bridgeOk = await checkBridgeHealth(env.BROWSER_BRIDGES);
  const extensionId = parseExtensionOriginId(env.EXTENSION_ORIGIN);
  const extensionOk = extensionId !== null;
  const authOk = auth.mode !== 'invalid';
  const ok = authOk && routingSecretOk && kvOk && bridgeOk && extensionOk;
  return Response.json(
    {
      status: ok ? 'ok' : 'degraded',
      authMode: auth.mode,
      origin: origin.origin,
      analytics: usageAnalyticsEnabled(env) ? 'enabled' : 'disabled',
      checks: {
        authConfig: authOk ? { ok: true } : { ok: false, detail: auth.reason },
        bridgeRoutingSecret: { ok: routingSecretOk },
        oauthKv: { ok: kvOk },
        accountBridge: { ok: bridgeOk },
        extensionOrigin: {
          ok: extensionOk,
          extensionId,
        },
      },
    },
    {
      status: ok ? 200 : 503,
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}

function configuredAccountDeletionUrl(env: WorkerEnvironment): URL | undefined {
  const value = env.ACCOUNT_DELETION_URL;
  if (value === undefined) return undefined;
  try {
    const target = new URL(value);
    if (
      target.protocol === 'https:' &&
      target.username === '' &&
      target.password === '' &&
      `${target.origin}${target.pathname}` === value
    )
      return target;
  } catch {
    // Isolate a misconfigured link so hosted Monitor and /mcp stay available.
  }
  console.error('ACCOUNT_DELETION_URL is invalid and was omitted.');
  return undefined;
}

function accountDeletionMeta(env: WorkerEnvironment): string {
  const target = configuredAccountDeletionUrl(env);
  return target === undefined
    ? ''
    : `<meta name="ventrilo-account-deletion" content="${escapeHtml(target.href)}">`;
}

function sttMeta(env: WorkerEnvironment): string {
  return env.AI === undefined
    ? ''
    : '<meta name="ventrilo-stt" content="workers-ai">';
}

const maxTranscribeBytes = 4 * 1024 * 1024;

const allowedTranscribeMimeTypes = new Set([
  'audio/webm',
  'audio/mp4',
  'audio/ogg',
  'audio/wav',
  'audio/mpeg',
  'audio/x-m4a',
]);

function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const chunkSize = 0x4000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    parts.push(String.fromCharCode(...chunk));
  }
  return btoa(parts.join(''));
}

async function readBoundedBytes(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array | 'too_large'> {
  const reader = request.body?.getReader();
  if (reader === undefined) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return 'too_large';
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function transcribeMonitorAudio(
  request: Request,
  env: WorkerEnvironment,
  origin: URL,
  monitorSession: Parameters<typeof authorizeMonitorTranscribe>[1],
): Promise<Response> {
  const headers = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (request.method !== 'POST')
    return new Response('POST required.', { status: 405, headers });
  if (
    request.headers.get('Origin') !== origin.origin ||
    request.headers.get('Sec-Fetch-Site') === 'cross-site'
  )
    return new Response('Origin not allowed.', { status: 403, headers });
  if (env.AI === undefined)
    return Response.json(
      { error: 'Cloudflare Workers AI transcription is not enabled.' },
      { status: 501, headers },
    );
  const mimeType =
    request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() ??
    '';
  if (!allowedTranscribeMimeTypes.has(mimeType))
    return Response.json(
      { error: 'Unsupported audio media type.' },
      { status: 415, headers },
    );
  const rawLength = request.headers.get('Content-Length');
  if (rawLength !== null) {
    const declaredLength = Number(rawLength);
    if (!Number.isFinite(declaredLength) || declaredLength < 0)
      return Response.json(
        { error: 'Invalid Content-Length.' },
        { status: 400, headers },
      );
    if (declaredLength > maxTranscribeBytes)
      return Response.json(
        { error: 'Audio clip exceeds the 4 MiB limit.' },
        { status: 413, headers },
      );
  }
  const auth = await authorizeMonitorTranscribe(
    env.BROWSER_BRIDGES,
    monitorSession,
  );
  if (auth === 'unauthorized')
    return new Response('Sign in to Ventrilo first.', { status: 401, headers });
  if (auth === 'rate_limited')
    return Response.json(
      {
        error: 'Too many transcription requests. Wait a moment and try again.',
      },
      { status: 429, headers },
    );
  const bytes = await readBoundedBytes(request, maxTranscribeBytes);
  if (bytes === 'too_large')
    return Response.json(
      { error: 'Audio clip exceeds the 4 MiB limit.' },
      { status: 413, headers },
    );
  if (bytes.byteLength === 0)
    return Response.json(
      { error: 'Audio clip is empty.' },
      { status: 400, headers },
    );
  try {
    const base64Audio = bytesToBase64(bytes);
    const raw = await env.AI.run('@cf/openai/whisper-large-v3-turbo', {
      audio: base64Audio,
      task: 'transcribe',
      vad_filter: true,
    });
    const text =
      typeof raw === 'object' &&
      raw !== null &&
      'text' in raw &&
      typeof raw.text === 'string'
        ? raw.text.trim()
        : '';
    return Response.json(
      monitorTranscribeResultSchema.parse({
        text: text.slice(0, 2000),
        provider: 'cloudflare-whisper',
      }),
      { headers },
    );
  } catch (cause) {
    console.error(new Error('Monitor audio transcription failed.', { cause }));
    return Response.json(
      { error: 'Transcription failed. Try speaking again or typing.' },
      { status: 502, headers },
    );
  }
}

function hostedMonitorHtml(
  env: WorkerEnvironment,
  email: string | null,
): string {
  return monitorHtml.replace(
    '</head>',
    () => `<link rel="icon" href="/monitor/icon.svg" type="image/svg+xml">
${monitorProfileHead(email)}${extensionIdentityMeta(env.EXTENSION_ORIGIN)}${extensionStoreMeta(env.EXTENSION_INSTALL)}${accountDeletionMeta(env)}${usageAnalyticsMeta(env)}${sttMeta(env)}\n</head>`,
  );
}

function browserOperations(
  env: WorkerEnvironment,
  userId: string,
  context: ThreadContext,
): BrowserOperations {
  const namespace = env.BROWSER_BRIDGES;
  let invitation:
    | { readonly offered: boolean; readonly control: ActivityControl | null }
    | undefined;
  const onInvitation = (claim: {
    readonly offered: boolean;
    readonly control: ActivityControl | null;
  }): void => {
    invitation = claim;
  };
  return {
    claimMonitorInvitation: () =>
      invitation !== undefined
        ? Promise.resolve(invitation)
        : claimMonitorInvitation(namespace, userId, context.thread),
    closeTabs: (input) =>
      closeBrowserTabs(namespace, userId, { ...input, context }, onInvitation),
    seePage: (input) =>
      seeBrowserPage(namespace, userId, { ...input, context }, onInvitation),
    reloadTab: (input) =>
      reloadBrowserTab(namespace, userId, { ...input, context }, onInvitation),
    findText: (input) =>
      findBrowserText(namespace, userId, { ...input, context }, onInvitation),
    click: (input) =>
      clickBrowser(namespace, userId, { ...input, context }, onInvitation),
    scroll: (input) =>
      scrollBrowser(namespace, userId, { ...input, context }, onInvitation),
    seekVideo: (input) =>
      seekBrowserVideo(namespace, userId, { ...input, context }, onInvitation),
    inspectVideo: (input) =>
      inspectBrowserVideo(
        namespace,
        userId,
        { ...input, context },
        onInvitation,
      ),
    sampleVideo: (input) =>
      sampleBrowserVideo(
        namespace,
        userId,
        { ...input, context },
        onInvitation,
      ),
    openLink: (input) =>
      openBrowserLink(namespace, userId, { ...input, context }, onInvitation),
    navigateTab: (input) =>
      navigateBrowserTab(
        namespace,
        userId,
        { ...input, context },
        onInvitation,
      ),
    write: (input) =>
      writeBrowser(namespace, userId, { ...input, context }, onInvitation),
    writeFields: (input) =>
      writeBrowserFields(
        namespace,
        userId,
        { ...input, context },
        onInvitation,
      ),
    clickPoints: (input) =>
      clickBrowserPoints(
        namespace,
        userId,
        { ...input, context },
        onInvitation,
      ),
    clickSequence: (input) =>
      clickBrowserSequence(
        namespace,
        userId,
        { ...input, context },
        onInvitation,
      ),
    pressKey: (input) =>
      pressBrowserKey(namespace, userId, { ...input, context }, onInvitation),
    runSteps: (input) =>
      runBrowserSteps(namespace, userId, { ...input, context }, onInvitation),
    uploadFile: (input) =>
      uploadBrowserFile(namespace, userId, { ...input, context }, onInvitation),
    prepareFileUpload: async (file) => {
      const { upload_path, ...prepared } = await prepareBrowserFileUpload(
        namespace,
        userId,
        context,
        file,
        resolveBridgeRoutingKeyring(env),
      );
      return {
        ...prepared,
        upload_url: new URL(upload_path, configuredOrigin(env)).href,
      };
    },
    takeUploadedFile: (file_ref) =>
      takeBrowserFileUpload(namespace, userId, context, file_ref),
    settleUploadedFile: (file_ref, sent) =>
      settleBrowserFileUpload(namespace, userId, context, file_ref, sent),
  };
}

async function authorizeHostedMonitorOpen(
  ctx: ExecutionContext,
  env: WorkerEnvironment,
  session: BrowserSession,
  request: Request,
): Promise<Response | null> {
  const binding = await bindBrowserSession(env.OAUTH_KV, session);
  const optOut = analyticsOptOut(request.headers);
  try {
    if (
      binding === null ||
      !(await authorizeBrowserSession(env.BROWSER_BRIDGES, binding, optOut))
    )
      return new Response('Sign in to Ventrilo first.', { status: 401 });
  } catch (cause) {
    console.error(
      new Error('Monitor session authorization failed.', { cause }),
    );
    return new Response('Please try again.', { status: 503 });
  }
  if (optOut) return null;
  const { account } = binding;
  recordAccountUsage(ctx, env.BROWSER_BRIDGES, account, request, [
    {
      event: 'monitor_opened',
      surface: 'web',
      entry: 'link',
      display_mode: 'web',
    },
  ]);
  return null;
}

// Browser routes, with the Ventrilo session or `null`.
async function appResponse(
  request: Request,
  env: WorkerEnvironment,
  session: BrowserSession | null,
  ctx: ExecutionContext,
): Promise<Response | WorkersResponse> {
  const url = new URL(request.url);
  const path = url.pathname;
  const origin = configuredOrigin(env);
  if (session === null) {
    if (
      request.method === 'GET' &&
      ['/', '/monitor', '/monitor/'].includes(path)
    )
      return Response.redirect(
        new URL(signInPath(`${path}${url.search}`), origin).href,
        302,
      );
    if (
      (path === browserSocketPath || path === '/monitor/live') &&
      request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
    )
      console.warn('WebSocket upgrade denied by authentication.', {
        role: path === browserSocketPath ? 'browser' : 'viewer',
        status: 401,
      });
    return new Response('Sign in to Ventrilo first.', { status: 401 });
  }
  const { account } = session;
  if (path === browserSocketPath || path === browserListPath) {
    const binding = await bindBrowserSession(env.OAUTH_KV, session);
    if (binding === null)
      return new Response('Sign in to Ventrilo first.', { status: 401 });
    return routeBrowserConnection(
      request,
      binding,
      env.BROWSER_BRIDGES,
      env.EXTENSION_ORIGIN,
    );
  }
  if (path === '/monitor' || (path === '/' && request.method === 'GET')) {
    const target = new URL('/monitor/', origin);
    target.search = url.search;
    return Response.redirect(target.href, 307);
  }
  if (path.startsWith('/monitor/')) {
    const asset =
      path === '/monitor/' ? 'index.html' : path.slice('/monitor/'.length);
    if (Object.hasOwn(assetBodies, asset)) {
      if (request.method !== 'GET')
        return new Response('GET required.', { status: 405 });
      const accountStamp = new URL(request.url).searchParams.get(
        monitorAccountStampQuery,
      );
      if (
        asset === 'index.html' &&
        accountStamp !== null &&
        accountStamp !== (await setupAccountStamp(account))
      )
        return new Response(
          'Sign in to the Ventrilo account you used to start setup, then reopen the setup link.',
          { status: 409 },
        );
      const openFailure =
        asset === 'index.html'
          ? await authorizeHostedMonitorOpen(ctx, env, session, request)
          : null;
      if (openFailure !== null) return openFailure;
      const body =
        asset === 'index.html'
          ? hostedMonitorHtml(env, session.email)
          : assetBodies[asset];
      return new Response(body, {
        headers: {
          'Content-Type': assetTypes[asset] ?? 'application/octet-stream',
          'Cache-Control':
            asset === 'index.html'
              ? 'private, no-store, no-transform'
              : 'private, no-store',
          'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' blob: data:; connect-src 'self' ${origin.protocol === 'http:' ? 'ws' : 'wss'}://${origin.host}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
          'X-Content-Type-Options': 'nosniff',
          // A same-origin form POST needs its Origin for the sign-out check.
          'Referrer-Policy': 'same-origin',
          'Cross-Origin-Resource-Policy': 'same-origin',
        },
      });
    }
    if (path === monitorTranscribePath) {
      const boundSession = await bindBrowserSession(env.OAUTH_KV, session);
      if (boundSession === null)
        return new Response('Sign in to Ventrilo first.', { status: 401 });
      return transcribeMonitorAudio(request, env, origin, boundSession);
    }
    const monitorSession = isMonitorProducerPath(path)
      ? session
      : await bindBrowserSession(env.OAUTH_KV, session);
    if (monitorSession === null)
      return new Response('Sign in to Ventrilo first.', { status: 401 });
    return routeMonitorRequest(
      request,
      monitorSession,
      env.BROWSER_BRIDGES,
      env.EXTENSION_ORIGIN,
      origin.origin,
    );
  }
  return new Response('Not found.', { status: 404 });
}

// `/mcp` for an AI app whose access token belongs to `account`.
async function mcpResponse(
  request: Request,
  env: WorkerEnvironment,
  account: string,
  connectedApps: ConnectedAppOperations,
  ctx: ExecutionContext,
  host: AgentHost | null,
  app?: AppUsageIdentity,
  appDomain: string | null = null,
): Promise<Response | WorkersResponse> {
  const origin = configuredOrigin(env);
  const webMonitorUrl = new URL(browserSetupMonitorPath, origin).href;
  const accountStamp = await setupAccountStamp(account);
  const browserSetupUrl = browserSetupMonitorUrl(origin, accountStamp);
  const optOut = analyticsOptOut(request.headers);
  const feedback = env.FEEDBACK_INBOX;
  return handleMcpRequest(
    request,
    origin.hostname,
    account,
    {
      browsers: () => listBrowsers(env.BROWSER_BRIDGES, account),
      tabs: (input) => listBrowserTabs(env.BROWSER_BRIDGES, account, input),
    },
    (thread) =>
      Promise.resolve(
        browserOperations(env, account, {
          ...thread,
          app: optOut ? undefined : app,
        }),
      ),
    webMonitorUrl,
    (input, includeActivityUsage) =>
      trackSession(
        env.BROWSER_BRIDGES,
        account,
        input,
        optOut,
        includeActivityUsage,
        app,
      ),
    feedback === undefined
      ? undefined
      : (kind, text) =>
          feedback.getByName(feedbackInboxName).submit(account, kind, text),
    {
      browserSetupUrl: browserSetupUrl.href,
      html: monitorAppHtml.replace(
        '</head>',
        () => `<meta name="ventrilo-monitor" content="${webMonitorUrl}" />
${extensionStoreMeta(env.EXTENSION_INSTALL)}${accountDeletionMeta(env)}${usageAnalyticsMeta(env)}
</head>`,
      ),
      read: (read, signal) =>
        read.kind === 'connected-apps'
          ? connectedApps.read()
          : requestMonitorApp(
              env.BROWSER_BRIDGES,
              account,
              { read },
              signal,
              optOut,
            ),
      update: (update) =>
        requestMonitorApp(
          env.BROWSER_BRIDGES,
          account,
          { update },
          undefined,
          optOut,
        ),
    },
    env.FILE_TRANSFER_DIAGNOSTICS === true,
    (events) => {
      if (!optOut)
        recordAccountUsage(
          ctx,
          env.BROWSER_BRIDGES,
          account,
          request,
          app === undefined
            ? events
            : events.map((event) =>
                event.event === 'mcp_tool_called' ||
                event.event === 'mcp_client_connected' ||
                event.event === 'browser_task_started'
                  ? { ...event, app }
                  : event,
              ),
        );
    },
    host,
    {
      appDomain,
      attachmentAllowedHosts: env.CHAT_ATTACHMENT_ALLOWED_HOSTS,
      ownerApp: app?.app_connection_key,
      events: {
        subscribe: (input) =>
          requestMcpEvents(
            env.BROWSER_BRIDGES,
            account,
            {
              kind: 'subscribe',
              ...input,
            },
            origin.origin,
          ),
        unsubscribe: (id, ownerApp) =>
          requestMcpEvents(
            env.BROWSER_BRIDGES,
            account,
            {
              kind: 'unsubscribe',
              id,
              owner_app: ownerApp,
            },
            origin.origin,
          ),
        poll: (input) =>
          requestMcpEvents(
            env.BROWSER_BRIDGES,
            account,
            {
              kind: 'poll',
              ...input,
            },
            origin.origin,
          ),
      },
    },
  );
}

const signIn = createSignIn<WorkerEnvironment>({
  accountIsDeleted: (env, account) =>
    accountIsDeleted(env.BROWSER_BRIDGES, account),
  setupUsage: (env, account, optOut) =>
    setupUsage(env.BROWSER_BRIDGES, account, optOut),
  recordUsage: (ctx, env, account, request, events) => {
    recordAccountUsage(ctx, env.BROWSER_BRIDGES, account, request, events);
  },
  mcp: mcpResponse,
  app: appResponse,
  retireBrowserSession: (env, session) =>
    retireBrowserSession(env.BROWSER_BRIDGES, session),
  authorizeBrowserSession: (env, session, optOut) =>
    authorizeBrowserSession(env.BROWSER_BRIDGES, session, optOut),
  enrollBrowser: (env, session, browser, authTime, optOut) =>
    enrollBrowser(env.BROWSER_BRIDGES, session, browser, authTime, optOut),
  readRevokedApps: (env, account) =>
    readRevokedApps(env.BROWSER_BRIDGES, account),
  readAppGrantStates: (env, account, ids) =>
    readAppGrantStates(env.BROWSER_BRIDGES, account, ids),
  recordAppGrantExchange: (env, account, id, onboarding, onConnected, optOut) =>
    recordAppGrantExchange(
      env.BROWSER_BRIDGES,
      account,
      id,
      onboarding,
      onConnected,
      optOut,
    ),
  hasConnectedAppGrant: (env, account, check) =>
    hasConnectedAppGrant(env.BROWSER_BRIDGES, account, check),
  appOnboardingReceipt: (env, account, session, attempt, kind) =>
    appOnboardingReceipt(env.BROWSER_BRIDGES, account, session, attempt, kind),
  allowAppGrant: (env, account, id, recordUse, optOut) =>
    allowAppGrant(env.BROWSER_BRIDGES, account, id, recordUse, optOut),
  revokeAppGrant: (env, actor, id, app, onRevoked, optOut) =>
    revokeAppGrant(env.BROWSER_BRIDGES, actor, id, app, onRevoked, optOut),
});

/** Service-binding-only entrypoint. Public HTTP uses the default fetch export. */
export class AccountDeletion extends WorkerEntrypoint<WorkerEnvironment> {
  override fetch(request: Request): Promise<Response> {
    const auth = resolveAuthConfig(this.env);
    if (auth.mode !== 'firebase')
      return Promise.resolve(
        new Response('Account deletion requires Firebase authentication.', {
          status: 503,
          headers: {
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        }),
      );
    return handleAccountDeletionRequest(
      request,
      auth.projectId,
      (incoming) => readMonitorBody(incoming, 4096),
      async (userID) => {
        await eraseAccountData(this.env.BROWSER_BRIDGES, userID);
        await this.env.FEEDBACK_INBOX?.getByName(feedbackInboxName).erase(
          userID,
        );
        await signIn.eraseAccountCredentials(
          this.env,
          configuredOrigin(this.env),
          userID,
          {
            checkpoint: accountCleanupCheckpoint(
              this.env.BROWSER_BRIDGES,
              userID,
            ),
            readRecords: (keys) => this.env.OAUTH_KV.get([...keys]),
          },
        );
      },
    );
  }
}

function dispatchRequest(
  request: Request,
  env: WorkerEnvironment,
  ctx: ExecutionContext,
  origin: URL,
  url: URL,
  routingKeys: BridgeRoutingKeyring | null,
): Response | Promise<Response> {
  if (url.pathname === '/health' && request.method === 'GET')
    return healthResponse(env, origin, routingKeys);
  // Keep public canonical-origin assets and edge bridge routes bound to MCP_ORIGIN
  // even when local `pnpm dev` enables the loopback dev carve-out.
  if (url.origin === origin.origin) {
    const challenge = env.OPENAI_APPS_CHALLENGE;
    if (
      url.pathname === '/.well-known/openai-apps-challenge' &&
      request.method === 'GET' &&
      typeof challenge === 'string' &&
      challenge !== ''
    )
      return new Response(challenge, {
        headers: {
          'Content-Type': 'text/plain',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    // The product icon is public so directories and hosts can show it
    // without signing in; otherwise they fall back to ventrilo.ai's favicon.
    if (
      (url.pathname === '/favicon.svg' || url.pathname === '/favicon.ico') &&
      request.method === 'GET'
    )
      return new Response(monitorIcon, {
        headers: {
          'Content-Type': 'image/svg+xml',
          'Cache-Control': 'public, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    if (url.pathname.startsWith('/file-uploads/'))
      return routeFileUpload(request, env.BROWSER_BRIDGES, routingKeys);
    if (url.pathname === '/browser/deleted-accounts')
      return deletedBrowserAccounts(
        request,
        env.BROWSER_BRIDGES,
        env.EXTENSION_ORIGIN,
        routingKeys,
      );
    if (
      url.pathname === `${browserUninstallPath}/page.js` &&
      request.method === 'GET'
    )
      return new Response(browserUninstallScript, {
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    if (url.pathname === browserUninstallPath) {
      if (request.method === 'GET')
        return new Response(
          browserUninstallPage(
            extensionInstallSchema.parse(env.EXTENSION_INSTALL),
          ),
          {
            headers: browserUninstallPageHeaders,
          },
        );
      return routeBrowserUninstall(
        request,
        origin.origin,
        env.BROWSER_BRIDGES,
        routingKeys,
      );
    }
    if (url.pathname === `${localCliPath}/page.js`) {
      return getOnlyResponse(
        request.method,
        () =>
          new Response(localCliScript, {
            headers: {
              'Content-Type': 'text/javascript; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            },
          }),
      );
    }
    if (url.pathname === localCliPath) {
      return getOnlyResponse(
        request.method,
        () =>
          new Response(
            localCliPage(
              extensionInstallSchema.parse(env.EXTENSION_INSTALL),
              extensionIdentityMeta(env.EXTENSION_ORIGIN),
            ),
            {
              headers: localCliPageHeaders,
            },
          ),
      );
    }
  }
  return signIn(request, env, ctx, origin);
}

export default {
  scheduled(
    _event: ScheduledController,
    env: WorkerEnvironment,
  ): Promise<void> | undefined {
    return env.FEEDBACK_INBOX?.getByName(feedbackInboxName).prune();
  },
  fetch(
    request: Request,
    env: WorkerEnvironment,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const origin = configuredOrigin(env);
    const url = new URL(request.url);
    const allowLoopbackDev =
      env.DEV_ALLOW_LOOPBACK_HOST === true ||
      env.DEV_ALLOW_LOOPBACK_HOST === '1';
    if (!requestHostAllowed(request, url, origin, allowLoopbackDev))
      return Promise.resolve(
        new Response('Host not allowed.', {
          status: 403,
          headers: {
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        }),
      );
    const routingKeys = resolveBridgeRoutingKeyring(env);
    return Promise.resolve(
      dispatchRequest(request, env, ctx, origin, url, routingKeys),
    ).then((response) => withTransportSecurity(response, url, origin));
  },
};

function getOnlyResponse(
  method: string,
  buildResponse: () => Response,
): Promise<Response> {
  if (method !== 'GET')
    return Promise.resolve(
      new Response('GET required.', {
        status: 405,
        headers: {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      }),
    );
  return Promise.resolve(buildResponse());
}
