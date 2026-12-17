import {
  activityUsageKeySchema,
  appUsageHeader,
  readAppUsage,
  analyticsOptOut,
  chatLinkInteraction,
  monitorActivityInteraction,
  usageClient,
  type UsageCloseReason,
  type AppUsageIdentity,
} from '../analytics/index.ts';
import {
  AccountUsage,
  activityUsageKeyHeader,
  readUsageBatch,
  respondUsageAnalytics,
} from './usage.ts';
import type { ActivityTrackingResult } from './contracts.ts';
export { setupUsage, recordAccountUsage } from './usage.ts';
import { deliverEventWebhooks, verifyEventWebhook } from './event-webhooks.ts';
import {
  FileRelay,
  assertFileReceipt,
  monitorImageProblemResponse,
} from './file-relay.ts';
import {
  PendingFileUploads,
  fileUploadLengthHeader,
  fileUploadPath,
  fileUploadReceivePath,
  fileUploadRequestSchema,
  type FileUploadRequest,
  fileUploadTokenHeader,
  fileUploadTokenSchema,
  preparedFileUploadSchema,
} from './file-uploads.ts';
import {
  LocalFileStore,
  localFileReceiptSchema,
  type LocalFileReceipt,
} from '../stored-files/index.ts';
import type {
  DurableObjectNamespace,
  DurableObjectState,
  Response as WorkersResponse,
  WebSocket as WorkersWebSocket,
} from '@cloudflare/workers-types/index.ts';
import { z } from 'zod';
import {
  type CompletedTaskUsage,
  type TrackingRequest,
  trackingRequestSchema,
  trackingResultSchema,
  mcpEventRequestSchema,
  mcpEventSubscribeResultSchema,
  mcpEventPollResultSchema,
  type McpEventPollResult,
  type McpEventRequest,
  type McpEventSubscribeResult,
  activityControlSchema,
  type ActivityControl,
  chatKeySchema,
  extensionOriginSchema,
  captureReasonQuery,
  captureReasonSchema,
  captureUploadSchema,
  responseStatusSchema,
  connectorReadySchema,
  retentionMs,
  browserDataDeletePath,
  pageExclusionsPath,
  pageExclusionPolicySchema,
  monitorActivityInteractionPath,
  monitorTranscribeAuthorizePath,
  usageAnalyticsPath,
  type PageExclusionPolicy,
  type MonitorBrowser,
  type MonitorObservation,
  browserRemovePath,
  browserRemovedCloseCode,
  browserPlatformSchema,
  browserProfileEmailSchema,
  browserProtocolMismatchSchema,
  browserDataDeletedSchema,
  monitorAcknowledgementSchema,
  accountDeletedCloseCode,
  monitorLiveGenerationQuery,
  monitorLiveExistingGeneration,
  monitorRequestGenerationQuery,
  monitorLiveReadySchema,
  monitorStaleViewerCloseCode,
  monitorStaleViewerSchema,
  MonitorImageUnavailable,
  PublicMonitorError,
  monitorImageOwnerProblem,
} from '../monitor/index.ts';
import { MonitorStore, type RequestEffect } from '../monitor/store.ts';
import {
  actionFailedFrom,
  inputAttempted,
  picturedAction,
  requestOutcome,
  requestTab,
  requestView,
  suppliedTab,
  suppliedView,
  tabConfirmed,
  attachedFile,
} from './action.ts';
import {
  appGrantPath,
  clearAppGrantStates,
  respondAppGrant,
  appConnectionsRevisionKey,
} from './app-grants.ts';
import {
  browserSettingsBytes,
  hostedMonitorPrefix,
  isEmbeddedMonitorRoute,
  isMonitorProducerPath,
  monitorRequestBodyLimit,
  monitorResponse,
  monitorStaleResponse,
  monitorError,
  monitorHeaders,
  readMonitorBody,
  sanitizePublicErrorMessage,
} from './monitor.ts';
export {
  allowAppGrant,
  readAppGrantStates,
  recordAppGrantExchange,
  hasConnectedAppGrant,
  appOnboardingReceipt,
  readRevokedApps,
  revokeAppGrant,
} from './app-grants.ts';
export { isMonitorProducerPath, routeMonitorRequest } from './monitor.ts';
export { readMonitorBody } from './monitor.ts';
export { requestMonitorApp } from './monitor-app.ts';
export {
  resolveBridgeRoutingKeyring,
  type BridgeRoutingKeyring,
} from './routing-token.ts';
import {
  InFlightMemoryBudget,
  MemoryBudgetExhaustedError,
  memoryBudgetExhaustedMessage,
  type MemoryLease,
} from './memory-budget.ts';
import {
  resolveBridgeRoutingKeyring,
  signBridgeRoutingToken,
  verifyBridgeRoutingToken,
  type BridgeRoutingKeyring,
} from './routing-token.ts';
import { activeAccessKeyFingerprint } from '../sign-in/access-key.ts';
import {
  readSessionBinding,
  sessionBindingSchema,
  sessionHeaders,
  sessionStatusPath,
  sessionRequired,
  type SessionBinding,
} from './session.ts';

import {
  BrowserOperationError,
  browserFailure,
  browserFailureSchema,
  browserResponseChunkSchema,
  browserResponseChunkCharacters,
  browserRequestSchema,
  browserResponseSchema,
  browserSocketPath,
  browserCapabilitiesQuery,
  openLinkWithoutTabCapability,
  navigateTabDetailsCapability,
  tabStatesCapability,
  semanticActionsCapability,
  pageStatusCapability,
  videoToolsCapability,
  browserListPath,
  browserUninstallQuery,
  bridgeRoutingTokenMaxLength,
  deletedAccountsBatchLimit,
  tabsSchema,
  browsersSchema,
  browserDiscoverySchema,
  browserProtocolRejectionSchema,
  browserTargetSchema,
  type BrowserTarget,
  type BrowserCommandTarget,
  type ThreadContext,
  type Browsers,
  type BrowserDiscovery,
  pageViewSchema,
  pageTextSchema,
  seePageResultSchema,
  actionPageResultSchema,
  type ActionPageResult,
  keepaliveIntervalMs,
  keepaliveRequest,
  keepaliveResponse,
  keepaliveTimeoutMs,
  type BrowserRequest,
  type BrowserResponse,
  type BrowserFailure,
  type Tabs,
  type SeePageInput,
  type SeePageResult,
  type ReloadTabInput,
  closeTabsResultSchema,
  type CloseTabsInput,
  type CloseTabsResult,
  findTextResultSchema,
  type FindTextInput,
  type FindTextResult,
  type ClickInput,
  type ScrollInput,
  seekVideoResultSchema,
  type SeekVideoInput,
  type SeekVideoResult,
  inspectVideoResultSchema,
  type InspectVideoInput,
  type InspectVideoResult,
  sampleVideoResultSchema,
  type SampleVideoInput,
  type SampleVideoResult,
  type OpenLinkInput,
  navigateTabResultSchema,
  type NavigateTabInput,
  type NavigateTabResult,
  type WriteInput,
  writeFieldsResultSchema,
  type WriteFieldsInput,
  type WriteFieldsResult,
  clickPointsResultSchema,
  type ClickPointsInput,
  type ClickSequenceInput,
  type ClickPointsResult,
  browserProtocol,
  type PressKeyInput,
  runStepsResultSchema,
  type RunStepsInput,
  type RunStepsResult,
  type PreparedUploadFileInput,
  uploadFileInputSchema,
  type UploadFileInput,
  type PageView,
  clearBrowserFilesPath,
  forgottenFilesPath,
  stopTaskPath,
  stopTaskRequestSchema,
  stopTaskResponseSchema,
  fileInventorySchema,
  forgottenFilesSchema,
  connectorAcceptedSchema,
  connectorConfirmedSchema,
  connectorExclusionsSchema,
} from './index.ts';

function browserDiscoveryName(
  id: string,
  naming: MonitorBrowser['naming'] | undefined,
): string {
  const nickname = naming?.nickname ?? null;
  // The rename form can save its prefilled automatic profile name as a nickname.
  return nickname === null || nickname === naming?.defaultName
    ? `Chrome · ${id.slice(0, 8)}`
    : nickname;
}

const viewerSchema = z.strictObject({
  role: z.literal('viewer'),
  ownerId: z.string().min(1),
  // Viewers accepted by earlier Workers must reload to bind to a session.
  session: sessionBindingSchema.optional(),
});
const retiredSchema = z.strictObject({ role: z.literal('retired') });
export interface BrowserConnectorSession extends SessionBinding {
  readonly account: string;
}
const connectionSchema = z
  .strictObject({
    role: z.literal('browser'),
    // An earlier development build stored this field on the socket itself.
    reconnectAttempt: z.int().min(0).max(100).nullable().optional(),
    token: z.uuid(),
    ownerId: z.string().min(1),
    startedAt: z.int().nonnegative(),
    browser: browserTargetSchema.shape.browser,
    extension_version: browsersSchema.element.shape.extension_version,
    platform: browserPlatformSchema.optional(),
    generation: z.uuid(),
    accepted: z.boolean(),
    protocol: z.literal(browserProtocol),
    // Earlier Workers did not include a grant revision on live attachments.
    session: sessionBindingSchema.optional(),
    grantRevision: z.uuid().optional(),
    wantsUninstallKey: z.literal(true).optional(),
  })
  .overwrite((attachment) => {
    delete attachment.reconnectAttempt;
    return attachment;
  });
type BrowserConnection = z.infer<typeof connectionSchema>;
const socketAttachmentSchema = z.discriminatedUnion('role', [
  connectionSchema,
  viewerSchema,
  retiredSchema,
]);
const revokeBrowserSessionPath = '/browser/revoke-session';
const accountErasePath = '/account/erase';
const accountDeletionStatusPath = '/account/deletion-status';
const bridgeHealthPath = '/__health';
const accountDeletionKey = 'account-deletion';
const accountCleanupPath = '/account/cleanup-progress';
const accountCleanupKey = 'credential-cleanup-progress';
const cleanupCheckpointSchema = z.strictObject({
  revision: z.int().nonnegative(),
  position: z.json(),
});
const enrollBrowserPath = '/browser/enroll';
const enrollmentOptOutHeader = 'X-Ventrilo-Enrollment-Opt-Out';
const uninstallReportPath = '/browser/uninstall-report';
const migratedBrowserGrantsKey = 'browser-grants-migrated';
const browserGrantsResetAtKey = 'browser-grants-reset-at';
const browserProtocolOfferSchema = browserProtocolMismatchSchema.pick({
  reportedProtocol: true,
  extensionVersion: true,
});
const responseCharactersLimit = 32 * 1024 * 1024;
const activityRevisionHeader = 'X-Ventrilo-Control-Revision';
const inlineInvitationHeader = 'X-Ventrilo-Inline-Invitation';
const pageStatusHeader = 'X-Ventrilo-Page-Status';
const invitationOfferedHeader = 'X-Ventrilo-Invitation-Offered';
const activityControlHeader = 'X-Ventrilo-Activity-Control';

export interface MonitorInvitationClaim {
  readonly offered: boolean;
  readonly control: ActivityControl | null;
}

export type OnMonitorInvitation = (claim: MonitorInvitationClaim) => void;

function asciiHeaderJson(value: unknown): string {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/gu, (segment) => {
    let escaped = '';
    for (let index = 0; index < segment.length; index++) {
      escaped +=
        '\\u' + segment.charCodeAt(index).toString(16).padStart(4, '0');
    }
    return escaped;
  });
}

function parseInvitationHeaders(
  headers: WorkersResponse['headers'],
): MonitorInvitationClaim | null {
  const offeredRaw = headers.get(invitationOfferedHeader);
  const controlRaw = headers.get(activityControlHeader);
  if (offeredRaw === null || controlRaw === null) return null;
  const control = activityControlSchema
    .nullable()
    .safeParse(JSON.parse(controlRaw));
  if (!control.success) return null;
  return { offered: offeredRaw === '1', control: control.data };
}
function browserConnectRequired(): Response {
  return new Response(
    'Open Ventrilo Connect in this browser to authorize it.',
    {
      status: 403,
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}

function browserUpgradeResult(
  response: Response,
  browser: string | null,
  outcome:
    | 'accepted'
    | 'connect-required'
    | 'identity-required'
    | 'already-connected'
    | 'unsupported-protocol'
    | 'connection-limit'
    | 'routing-secret-missing',
): Response {
  const details = {
    browser: browser?.slice(0, 8) ?? null,
    status: response.status,
    outcome,
  };
  if (response.status === 101)
    console.info('Browser WebSocket upgrade.', details);
  else console.warn('Browser WebSocket upgrade.', details);
  return response;
}

function observeModeMismatch(
  response: BrowserResponse,
  request: BrowserRequest,
): boolean {
  if (!response.ok) return false;
  const expectedText = 'observe' in request && request.observe === 'text';
  if (
    response.type === 'click' ||
    response.type === 'write' ||
    response.type === 'press_key'
  )
    return (response.page.mode === 'text') !== expectedText;
  if (
    response.type === 'write_fields' ||
    response.type === 'click_sequence' ||
    response.type === 'run_steps'
  ) {
    if (response.result.page === null) return false;
    if (!expectedText) return response.result.page.mode === 'text';
    return (
      response.result.state === 'complete' &&
      response.result.page.mode !== 'text'
    );
  }
  return false;
}

function parseCapabilityTags(raw: string | null): string[] {
  if (raw === null) return [];
  const tags = new Set<string>();
  for (const token of raw.split(',')) {
    const capability = token.trim();
    if (
      capability === openLinkWithoutTabCapability ||
      capability === navigateTabDetailsCapability ||
      capability === tabStatesCapability ||
      capability === semanticActionsCapability ||
      capability === pageStatusCapability ||
      capability === videoToolsCapability
    )
      tags.add('cap:' + capability);
  }
  return [...tags];
}

function usesSemanticAction(request: BrowserRequest): boolean {
  switch (request.type) {
    case 'click':
    case 'write':
      return (
        request.tab !== undefined ||
        request.label !== undefined ||
        request.observe === 'text'
      );
    case 'write_fields':
      return (
        request.tab !== undefined ||
        request.observe === 'text' ||
        request.fields.some((field) => field.label !== undefined)
      );
    case 'click_sequence':
    case 'press_key':
      return request.observe === 'text';
    case 'run_steps':
      return (
        request.tab !== undefined ||
        request.observe === 'text' ||
        request.steps.some(
          (step) => step.action === 'read_text' || 'label' in step,
        )
      );
    case 'tabs':
    case 'see_page':
    case 'reload_tab':
    case 'close_tabs':
    case 'find_text':
    case 'scroll':
    case 'seek_video':
    case 'inspect_video':
    case 'sample_video':
    case 'open_link':
    case 'navigate_tab':
    case 'click_points':
    case 'upload_file':
    case 'read_file':
      return false;
  }
}

function withoutLegacyObserve<T extends BrowserRequest>(request: T): T {
  if (!('observe' in request) || request.observe === undefined) return request;
  const copy: T = { ...request };
  Reflect.deleteProperty(copy, 'observe');
  return copy;
}

// A close reason is supplied by the peer. Log only recognized categories.
const closeReasons = new Map<string, UsageCloseReason>([
  ['CloudFlare WebSocket proxy restarting', 'proxy-restart-reported'],
  ['Connection timed out.', 'client-handshake-timeout'],
  ['Cloudflare heartbeat timed out.', 'client-heartbeat-timeout'],
  ['Browser heartbeat expired.', 'server-heartbeat-expired'],
  ['Browser registration timed out.', 'server-handshake-timeout'],
  ['Account data reset; explicit reconnect required.', 'account-reset'],
  ['Invalid browser response.', 'invalid-browser-response'],
  ['Browser data deleted.', 'account-deleted'],
  ['Browser removed.', 'browser-removed'],
  ['Browser session ended.', 'session-ended'],
]);

export async function routeBrowserConnection(
  request: Request,
  session: BrowserConnectorSession,
  namespace: DurableObjectNamespace,
  extensionOrigin: string,
): Promise<Response | WorkersResponse> {
  const url = new URL(request.url);
  const path = url.pathname;
  const origin = extensionOriginSchema.parse(extensionOrigin);
  if (path !== browserSocketPath && path !== browserListPath)
    return new Response('Not found.', { status: 404 });
  // Chrome omits Origin on the extension's cross-origin GET. The profile's
  // status POST lets us require the exact origin.
  const checkingGrant =
    path === browserListPath && url.searchParams.has('browser');
  const method = checkingGrant ? 'POST' : 'GET';
  if (request.method !== method)
    return new Response(`This browser route requires ${method}.`, {
      status: 405,
    });
  const requestOrigin = request.headers.get('Origin');
  if (
    requestOrigin !== origin &&
    (path === browserSocketPath || checkingGrant || requestOrigin !== null)
  )
    return new Response('Only the configured extension may connect.', {
      status: 403,
    });
  const headers = sessionHeaders(session);
  if (analyticsOptOut(request.headers)) headers['DNT'] = '1';
  const bridge = namespace.getByName(session.account);
  if (path === browserSocketPath) {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket')
      return new Response('A WebSocket upgrade is required.', { status: 426 });
    return bridge.fetch(request.url, {
      headers: { ...headers, Upgrade: 'websocket' },
    });
  }
  let body: string | undefined;
  if (checkingGrant && request.headers.has('Content-Type')) {
    try {
      body = JSON.stringify(
        await readMonitorBody(request, browserSettingsBytes),
      );
      headers['Content-Type'] = 'application/json';
    } catch (cause) {
      return monitorError(cause, 400);
    }
  }
  const response = await bridge.fetch(request.url, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  });
  const listHeaders = {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  };
  if (!response.ok) {
    const contentType = response.headers.get('Content-Type');
    return new Response(await response.text(), {
      status: response.status,
      headers: {
        ...listHeaders,
        ...(contentType === null ? {} : { 'Content-Type': contentType }),
      },
    });
  }
  return Response.json(browsersSchema.parse(await response.json()), {
    headers: listHeaders,
  });
}

export async function authorizeBrowserSession(
  namespace: DurableObjectNamespace,
  session: BrowserConnectorSession,
  optOut = false,
): Promise<boolean> {
  const response = await namespace
    .getByName(session.account)
    .fetch(`https://browser${sessionStatusPath}`, {
      method: optOut ? 'POST' : 'GET',
      headers: sessionHeaders(session),
    });
  if (response.status === 401 || response.status === 410) return false;
  if (response.status !== 204)
    throw new Error('The browser session could not be checked.');
  return true;
}

export async function authorizeMonitorTranscribe(
  namespace: DurableObjectNamespace,
  session: BrowserConnectorSession,
): Promise<'ok' | 'unauthorized' | 'rate_limited'> {
  const response = await namespace
    .getByName(session.account)
    .fetch(`https://browser${monitorTranscribeAuthorizePath}`, {
      method: 'POST',
      headers: sessionHeaders(session),
    });
  if (response.status === 204) return 'ok';
  if (response.status === 429) return 'rate_limited';
  if (response.status === 401 || response.status === 410) return 'unauthorized';
  throw new Error('The transcription request could not be authorized.');
}

export async function retireBrowserSession(
  namespace: DurableObjectNamespace,
  session: BrowserConnectorSession,
): Promise<void> {
  const response = await namespace
    .getByName(session.account)
    .fetch(`https://browser${revokeBrowserSessionPath}`, {
      method: 'POST',
      headers: sessionHeaders(session),
    });
  if (!response.ok && response.status !== 410)
    throw new Error('The browser session could not be retired.');
}

/** Each cleanup attempt owns one revision; a completed attempt invalidates lagging writers. */
export function accountCleanupCheckpoint(
  namespace: DurableObjectNamespace,
  account: string,
): {
  read(): Promise<unknown>;
  write(position: unknown): Promise<void>;
  clear(): Promise<void>;
} {
  const bridge = namespace.getByName(account);
  const headers = {
    'X-Ventrilo-Owner': account,
    'Content-Type': 'application/json',
  };
  let revision: number | undefined;
  async function write(position: unknown): Promise<void> {
    if (revision === undefined)
      throw new Error('Read the credential checkpoint before changing it.');
    const response = await bridge.fetch(
      `https://browser${accountCleanupPath}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ revision, position }),
      },
    );
    if (response.status === 409)
      throw new Error(
        'Another attempt advanced the account credential checkpoint.',
      );
    if (!response.ok)
      throw new Error('Account credential checkpoint was not saved.');
    revision = cleanupCheckpointSchema.parse(await response.json()).revision;
  }
  return {
    async read() {
      const response = await bridge.fetch(
        `https://browser${accountCleanupPath}`,
        { headers },
      );
      if (!response.ok)
        throw new Error('Account credential checkpoint is unavailable.');
      const checkpoint = cleanupCheckpointSchema.parse(await response.json());
      revision = checkpoint.revision;
      return checkpoint.position;
    },
    write,
    clear: () => write(null),
  };
}

/** Lightweight read-only DO SQLite health probe; creates no account state. */
export async function checkBridgeHealth(
  namespace: DurableObjectNamespace,
): Promise<boolean> {
  try {
    const response = await namespace
      .getByName('system:health')
      .fetch(`https://browser${bridgeHealthPath}`);
    return response.status === 204;
  } catch {
    return false;
  }
}

/** AccountBridge is the strongly consistent fence for every credential type. */
export async function accountIsDeleted(
  namespace: DurableObjectNamespace,
  account: string,
): Promise<boolean> {
  const response = await namespace
    .getByName(account)
    .fetch(`https://browser${accountDeletionStatusPath}`);
  if (!response.ok) throw new Error('Account deletion status is unavailable.');
  return z
    .strictObject({ deleting: z.boolean(), deleted: z.boolean() })
    .parse(await response.json()).deleting;
}

/** Called only through the private account-deletion service entrypoint. */
export async function eraseAccountData(
  namespace: DurableObjectNamespace,
  account: string,
): Promise<void> {
  const response = await namespace
    .getByName(account)
    .fetch(`https://browser${accountErasePath}`, {
      method: 'POST',
      headers: { 'X-Ventrilo-Owner': account },
    });
  if (!response.ok)
    throw new Error('Account browser data deletion did not complete.');
}

const deletedBrowserAccountsRequestSchema = z.object({
  accounts: z
    .array(z.string().max(bridgeRoutingTokenMaxLength))
    .max(deletedAccountsBatchLimit),
});

/**
 * Isolate-local fixed-window per-client rate guard for unauthenticated
 * `/browser/deleted-accounts` probes. Does not coordinate across Worker
 * isolates; use Cloudflare WAF / Rate Limiting rules for global enforcement.
 */
export interface IsolateRateLimiter {
  allow(key: string, now?: number): boolean;
  reset(): void;
}

export function createIsolateRateLimiter(options?: {
  readonly windowMs?: number;
  readonly limit?: number;
  readonly maxEntries?: number;
}): IsolateRateLimiter {
  const windowMs = options?.windowMs ?? 60_000;
  const limit = options?.limit ?? 60;
  const maxEntries = options?.maxEntries ?? 1_024;
  const rates = new Map<string, { count: number; resetAt: number }>();

  function prune(now: number): void {
    if (rates.size < maxEntries) return;
    for (const [candidate, state] of rates) {
      if (state.resetAt <= now) rates.delete(candidate);
    }
    if (rates.size < maxEntries) return;
    const oldest = rates.keys().next().value;
    if (oldest !== undefined) rates.delete(oldest);
  }

  return {
    allow(key: string, now = Date.now()): boolean {
      const entry = rates.get(key);
      if (entry === undefined || entry.resetAt <= now) {
        // Delete before setting so Map insertion order refreshes on expired-key reset.
        rates.delete(key);
        prune(now);
        rates.set(key, { count: 1, resetAt: now + windowMs });
        return true;
      }
      if (entry.count >= limit) return false;
      entry.count += 1;
      return true;
    },
    reset(): void {
      rates.clear();
    },
  };
}

const defaultDeletedAccountsLimiter = createIsolateRateLimiter();

/** Erasure-only reconciliation remains available after browser sessions end. */
export async function deletedBrowserAccounts(
  request: Request,
  namespace: DurableObjectNamespace,
  extensionOrigin: string,
  routingKeys: BridgeRoutingKeyring | null,
  rateLimiter: IsolateRateLimiter = defaultDeletedAccountsLimiter,
): Promise<Response> {
  if (
    !extensionOriginSchema.safeParse(extensionOrigin).success ||
    request.headers.get('Origin') !== extensionOrigin
  )
    return new Response(null, { status: 403 });
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const cors = {
    'Access-Control-Allow-Origin': extensionOrigin,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Origin',
  };
  const ip = request.headers.get('CF-Connecting-IP')?.trim();
  const rateKey = ip !== undefined && ip.length > 0 ? ip : 'global';
  if (!rateLimiter.allow(rateKey, Date.now()))
    return new Response('Too many deletion reconciliation requests.', {
      status: 429,
      headers: { ...cors, 'Retry-After': '60' },
    });
  if (routingKeys === null)
    return new Response('Bridge routing is unavailable.', {
      status: 503,
      headers: cors,
    });
  let body: unknown;
  try {
    body = await readMonitorBody(request, 4_096);
  } catch {
    return new Response('Invalid deleted-accounts request.', {
      status: 400,
      headers: cors,
    });
  }
  const parsed = deletedBrowserAccountsRequestSchema.safeParse(body);
  if (!parsed.success)
    return new Response('Invalid deleted-accounts request.', {
      status: 400,
      headers: cors,
    });
  const { accounts } = parsed.data;
  const deleted: string[] = [];
  const unavailable: string[] = [];
  for (const account of new Set(accounts)) {
    const bridgeId = await verifyBridgeRoutingToken(
      account,
      routingKeys,
      'deleted-accounts',
    );
    if (bridgeId === null) {
      unavailable.push(account);
      continue;
    }
    try {
      const response = await namespace
        .get(namespace.idFromString(bridgeId))
        .fetch(`https://browser${accountDeletionStatusPath}`);
      if (!response.ok)
        throw new Error('Browser account deletion status is unavailable.');
      const status = z
        .strictObject({ deleting: z.boolean(), deleted: z.boolean() })
        .parse(await response.json());
      if (status.deleted) deleted.push(account);
    } catch (cause) {
      console.warn(
        new Error('One browser account deletion check failed.', { cause }),
      );
      unavailable.push(account);
    }
  }
  return Response.json({ deleted, unavailable }, { headers: cors });
}

/** Called only by the hosted Connect flow after verifying fresh sign-in. */
export async function enrollBrowser(
  namespace: DurableObjectNamespace,
  session: BrowserConnectorSession,
  browser: string,
  authTime: number,
  optOut: boolean,
): Promise<boolean> {
  const response = await namespace
    .getByName(session.account)
    .fetch(`https://browser${enrollBrowserPath}`, {
      method: 'POST',
      headers: {
        ...sessionHeaders(session),
        'Content-Type': 'application/json',
        // The sign-in request already persisted its decision. Carry its intent
        // for this event even if another request has changed the preference.
        ...(optOut ? { [enrollmentOptOutHeader]: '1' } : {}),
      },
      body: JSON.stringify({ browser, authTime }),
    });
  if (response.status === 409) return false;
  if (!response.ok) throw new Error('Browser enrollment could not be saved.');
  return true;
}

const uninstallKeySchema = z.strictObject({ key: z.uuid() });
// Accept tolerant shapes and unknown token versions at the edge so rotated or
// newer-version tokens fall through to verifyBridgeRoutingToken -> 410.
const browserUninstallReportSchema = z.object({
  key: z.uuid(),
  bridge: z.string().min(1).max(bridgeRoutingTokenMaxLength),
});

/** A former extension profile may report only the removal its grant allowed. */
export async function routeBrowserUninstall(
  request: Request,
  origin: string,
  namespace: DurableObjectNamespace,
  routingKeys: BridgeRoutingKeyring | null,
): Promise<Response> {
  if (request.method !== 'POST')
    return new Response(null, { status: 405, headers: monitorHeaders });
  if (request.headers.get('Origin') !== origin)
    return new Response(null, { status: 403, headers: monitorHeaders });
  if (routingKeys === null)
    return new Response(null, { status: 503, headers: monitorHeaders });
  let value: unknown;
  try {
    value = await readMonitorBody(request, 512);
  } catch {
    return new Response(null, { status: 400, headers: monitorHeaders });
  }
  const report = browserUninstallReportSchema.safeParse(value);
  if (!report.success)
    return new Response(null, { status: 400, headers: monitorHeaders });
  const bridgeId = await verifyBridgeRoutingToken(
    report.data.bridge,
    routingKeys,
    'browser-uninstall',
  );
  if (bridgeId === null)
    return new Response(null, { status: 410, headers: monitorHeaders });
  let bridge: ReturnType<DurableObjectNamespace['idFromString']>;
  try {
    bridge = namespace.idFromString(bridgeId);
  } catch {
    return new Response(null, { status: 410, headers: monitorHeaders });
  }
  const response = await namespace
    .get(bridge)
    .fetch(`https://browser${uninstallReportPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(analyticsOptOut(request.headers) ? { DNT: '1' } : {}),
      },
      body: JSON.stringify({ key: report.data.key }),
    });
  return new Response(null, {
    status: response.status,
    headers: monitorHeaders,
  });
}

export async function claimMonitorInvitation(
  namespace: DurableObjectNamespace,
  userId: string,
  thread: string,
): Promise<{ offered: boolean; control: ActivityControl | null }> {
  const result = namespace
    .getByName(userId)
    .fetch('https://browser/invitation', {
      method: 'POST',
      headers: {
        'X-Ventrilo-Owner': userId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ chat: chatKeySchema.parse(thread) }),
    })
    .then(async (response) => {
      if (!response.ok)
        throw new Error('The monitor invitation could not be recorded.');
      const value: unknown = await response.json();
      return z
        .strictObject({
          offered: z.boolean(),
          control: activityControlSchema.nullable(),
        })
        .parse(value);
    });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      result,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(
            new Error(
              'Monitor invitation receipt timed out; its offer may still be recorded.',
            ),
          );
        }, 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

export async function listBrowsers(
  namespace: DurableObjectNamespace,
  userId: string,
): Promise<BrowserDiscovery> {
  const response = await namespace
    .getByName(userId)
    .fetch('https://browser/browsers', {
      headers: { 'X-Ventrilo-Owner': userId },
    });
  if (!response.ok) {
    const value: unknown = await response.json();
    const failure = z
      .object({ error: z.string(), failure: browserFailureSchema })
      .parse(value);
    throw new BrowserOperationError(failure.error, failure.failure);
  }
  return browserDiscoverySchema.parse(await response.json());
}

const appOwnerHeader = 'X-Ventrilo-App-Owner';
const originHeader = 'X-Ventrilo-Origin';
const transcribeRateLimitCount = 20;
const transcribeRateLimitWindowMs = 60_000;

export async function requestMcpEvents(
  namespace: DurableObjectNamespace,
  userId: string,
  input: Extract<McpEventRequest, { kind: 'subscribe' }>,
  ownOrigin?: string,
): Promise<McpEventSubscribeResult>;
export async function requestMcpEvents(
  namespace: DurableObjectNamespace,
  userId: string,
  input: Extract<McpEventRequest, { kind: 'unsubscribe' }>,
  ownOrigin?: string,
): Promise<Record<string, never>>;
export async function requestMcpEvents(
  namespace: DurableObjectNamespace,
  userId: string,
  input: Extract<McpEventRequest, { kind: 'poll' }>,
  ownOrigin?: string,
): Promise<McpEventPollResult>;
export async function requestMcpEvents(
  namespace: DurableObjectNamespace,
  userId: string,
  input: McpEventRequest,
  ownOrigin?: string,
): Promise<
  McpEventSubscribeResult | McpEventPollResult | Record<string, never>
> {
  const response = await namespace
    .getByName(userId)
    .fetch('https://browser/mcp-events', {
      method: 'POST',
      headers: {
        'X-Ventrilo-Owner': userId,
        'Content-Type': 'application/json',
        ...(ownOrigin === undefined ? {} : { [originHeader]: ownOrigin }),
      },
      body: JSON.stringify(mcpEventRequestSchema.parse(input)),
    });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(
      detail.trim() === '' ? 'MCP events request failed.' : detail,
    );
  }
  const value: unknown = await response.json();
  if (input.kind === 'subscribe')
    return mcpEventSubscribeResultSchema.parse(value);
  if (input.kind === 'poll') return mcpEventPollResultSchema.parse(value);
  return z.strictObject({}).parse(value);
}

/** Account-owned correlation RPC; timeout never retries or authorizes work. */
export async function trackSession(
  namespace: DurableObjectNamespace,
  userId: string,
  input: TrackingRequest,
  optOut = false,
  includeActivityUsage = false,
  app?: AppUsageIdentity,
): Promise<ActivityTrackingResult> {
  const result = namespace
    .getByName(userId)
    .fetch('https://browser/tracking', {
      method: 'POST',
      headers: {
        'X-Ventrilo-Owner': userId,
        'Content-Type': 'application/json',
        ...(optOut ? { DNT: '1' } : {}),
        ...(includeActivityUsage && !optOut
          ? { [activityUsageKeyHeader]: '1' }
          : {}),
        ...(app !== undefined
          ? { [appOwnerHeader]: app.app_connection_key }
          : {}),
        ...(app !== undefined && !optOut
          ? { [appUsageHeader]: encodeURIComponent(JSON.stringify(app)) }
          : {}),
      },
      body: JSON.stringify(trackingRequestSchema.parse(input)),
    })
    .then(async (response) => {
      if (!response.ok) throw new Error('Session tracking is unavailable.');
      const result = trackingResultSchema.parse(await response.json());
      const key = activityUsageKeySchema.safeParse(
        response.headers.get(activityUsageKeyHeader),
      );
      return result.state === 'linked' && key.success
        ? { ...result, activity_key: key.data }
        : result;
    });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      result,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(
            new Error(
              'Session tracking timed out. The request may still settle.',
            ),
          );
        }, 5000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

export async function listBrowserTabs(
  namespace: DurableObjectNamespace,
  userId: string,
  input: BrowserTarget,
): Promise<Tabs> {
  return tabsSchema.parse(
    await requestBrowser(namespace, userId, {
      ...input,
      type: 'tabs',
      id: crypto.randomUUID(),
      // The extension protocol requires a thread field. Discovery has no task.
      context: { thread: '0'.repeat(32) },
    }),
  );
}
export async function seeBrowserPage(
  namespace: DurableObjectNamespace,
  userId: string,
  input: SeePageInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<SeePageResult> {
  return seePageResultSchema.parse(
    await requestBrowser(
      namespace,
      userId,
      {
        ...input,
        type: 'see_page',
        id: crypto.randomUUID(),
      },
      onInvitation,
    ),
  );
}
export async function clickBrowser(
  namespace: DurableObjectNamespace,
  userId: string,
  input: ClickInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<ActionPageResult> {
  return actionPageResultSchema.parse(
    await requestBrowser(
      namespace,
      userId,
      {
        ...input,
        type: 'click',
        id: crypto.randomUUID(),
      },
      onInvitation,
    ),
  );
}
export async function reloadBrowserTab(
  namespace: DurableObjectNamespace,
  userId: string,
  input: ReloadTabInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<PageView> {
  return pageViewSchema.parse(
    await requestBrowser(
      namespace,
      userId,
      {
        ...input,
        type: 'reload_tab',
        id: crypto.randomUUID(),
      },
      onInvitation,
    ),
  );
}
export async function findBrowserText(
  namespace: DurableObjectNamespace,
  userId: string,
  input: FindTextInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<FindTextResult> {
  return findTextResultSchema.parse(
    await requestBrowser(
      namespace,
      userId,
      {
        ...input,
        type: 'find_text',
        id: crypto.randomUUID(),
      },
      onInvitation,
    ),
  );
}
export async function scrollBrowser(
  namespace: DurableObjectNamespace,
  userId: string,
  input: ScrollInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<PageView> {
  return pageViewSchema.parse(
    await requestBrowser(
      namespace,
      userId,
      {
        ...input,
        type: 'scroll',
        id: crypto.randomUUID(),
      },
      onInvitation,
    ),
  );
}
export async function seekBrowserVideo(
  namespace: DurableObjectNamespace,
  userId: string,
  input: SeekVideoInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<SeekVideoResult> {
  return seekVideoResultSchema.parse(
    await requestBrowser(
      namespace,
      userId,
      {
        ...input,
        type: 'seek_video',
        id: crypto.randomUUID(),
      },
      onInvitation,
    ),
  );
}
export async function inspectBrowserVideo(
  namespace: DurableObjectNamespace,
  userId: string,
  input: InspectVideoInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<InspectVideoResult> {
  return inspectVideoResultSchema.parse(
    await requestBrowser(
      namespace,
      userId,
      {
        ...input,
        type: 'inspect_video',
        id: crypto.randomUUID(),
      },
      onInvitation,
    ),
  );
}
export async function sampleBrowserVideo(
  namespace: DurableObjectNamespace,
  userId: string,
  input: SampleVideoInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<SampleVideoResult> {
  return sampleVideoResultSchema.parse(
    await requestBrowser(
      namespace,
      userId,
      {
        ...input,
        type: 'sample_video',
        id: crypto.randomUUID(),
      },
      onInvitation,
    ),
  );
}
export async function openBrowserLink(
  namespace: DurableObjectNamespace,
  userId: string,
  input: OpenLinkInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<number> {
  return z
    .int()
    .nonnegative()
    .parse(
      await requestBrowser(
        namespace,
        userId,
        {
          ...input,
          type: 'open_link',
          id: crypto.randomUUID(),
        },
        onInvitation,
      ),
    );
}
export async function navigateBrowserTab(
  namespace: DurableObjectNamespace,
  userId: string,
  input: NavigateTabInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<NavigateTabResult> {
  return navigateTabResultSchema.parse(
    await requestBrowser(
      namespace,
      userId,
      {
        ...input,
        type: 'navigate_tab',
        id: crypto.randomUUID(),
      },
      onInvitation,
    ),
  );
}
export async function closeBrowserTabs(
  namespace: DurableObjectNamespace,
  userId: string,
  input: CloseTabsInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<CloseTabsResult> {
  return closeTabsResultSchema.parse(
    await requestBrowser(
      namespace,
      userId,
      {
        ...input,
        type: 'close_tabs',
        id: crypto.randomUUID(),
      },
      onInvitation,
    ),
  );
}
export async function writeBrowser(
  namespace: DurableObjectNamespace,
  userId: string,
  input: WriteInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<ActionPageResult> {
  return actionPageResultSchema.parse(
    await requestBrowser(
      namespace,
      userId,
      {
        ...input,
        type: 'write',
        id: crypto.randomUUID(),
      },
      onInvitation,
    ),
  );
}
export async function uploadBrowserFile(
  namespace: DurableObjectNamespace,
  userId: string,
  input: PreparedUploadFileInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<PageView> {
  return pageViewSchema.parse(
    await requestBrowser(
      namespace,
      userId,
      {
        ...input,
        type: 'upload_file',
        id: crypto.randomUUID(),
      },
      onInvitation,
    ),
  );
}

async function requestFileUpload(
  namespace: DurableObjectNamespace,
  userId: string,
  control_revision: number | undefined,
  input: FileUploadRequest,
): Promise<unknown> {
  const response = await namespace
    .getByName(userId)
    .fetch(`https://browser${fileUploadPath}`, {
      method: 'POST',
      headers: {
        'X-Ventrilo-Owner': userId,
        'Content-Type': 'application/json',
        ...(control_revision === undefined
          ? {}
          : { [activityRevisionHeader]: String(control_revision) }),
      },
      body: JSON.stringify(input),
    });
  const body: unknown = await response.json();
  if (response.ok) return body;
  const error = z
    .object({ error: z.string(), failure: browserFailureSchema })
    .parse(body);
  throw new BrowserOperationError(error.error, error.failure, { cause: body });
}

/** Reserve a one-time upload for a file whose size and checksum are known. */
export async function prepareBrowserFileUpload(
  namespace: DurableObjectNamespace,
  userId: string,
  context: ThreadContext,
  file: Extract<FileUploadRequest, { kind: 'prepare' }>['file'],
  routingKeys: BridgeRoutingKeyring | null,
): Promise<{
  readonly file_ref: string;
  readonly upload_path: string;
  readonly expires_at: number;
}> {
  if (routingKeys === null)
    throw new Error('Bridge routing secret is not configured.');
  const { bridge, token, ...prepared } = preparedFileUploadSchema
    .extend({ bridge: z.string().regex(/^[a-f0-9]{64}$/u) })
    .parse(
      await requestFileUpload(namespace, userId, context.control_revision, {
        kind: 'prepare',
        thread: context.thread,
        file,
      }),
    );
  const signedBridge = await signBridgeRoutingToken(
    bridge,
    routingKeys,
    'file-upload',
  );
  return {
    ...prepared,
    upload_path: `${fileUploadPath}/${signedBridge}/${token}`,
  };
}

/** Lend the uploaded bytes to the one attachment that names them. */
export async function takeBrowserFileUpload(
  namespace: DurableObjectNamespace,
  userId: string,
  context: ThreadContext,
  file_ref: string,
): Promise<UploadFileInput['file']> {
  return uploadFileInputSchema.shape.file.parse(
    await requestFileUpload(namespace, userId, context.control_revision, {
      kind: 'take',
      thread: context.thread,
      file_ref,
    }),
  );
}

/**
 * Record whether the attachment that took a prepared file may have sent input.
 * Unsent bytes stay available to the same task until their deadline.
 */
export async function settleBrowserFileUpload(
  namespace: DurableObjectNamespace,
  userId: string,
  context: ThreadContext,
  file_ref: string,
  sent: boolean,
): Promise<void> {
  z.strictObject({ settled: z.literal(true) }).parse(
    await requestFileUpload(namespace, userId, undefined, {
      kind: 'settle',
      thread: context.thread,
      file_ref,
      sent,
    }),
  );
}

/**
 * Public upload ingress. The link is the only credential: it routes to one
 * account object without naming the account, and that object keeps nothing
 * except the exact bytes a signed-in agent already declared.
 */
export async function routeFileUpload(
  request: Request,
  namespace: DurableObjectNamespace,
  routingKeys: BridgeRoutingKeyring | null,
): Promise<Response> {
  const headers = { 'Cache-Control': 'no-store' };
  const match = /^\/file-uploads\/([^/]+)\/([^/]+)$/u.exec(
    new URL(request.url).pathname,
  );
  const token = fileUploadTokenSchema.safeParse(match?.[2]);
  if (match?.[1] === undefined || !token.success)
    return new Response('Not found.', { status: 404, headers });
  if (routingKeys === null)
    return new Response('File uploads are unavailable.', {
      status: 503,
      headers,
    });
  const bridgeId = await verifyBridgeRoutingToken(
    match[1],
    routingKeys,
    'file-upload',
  );
  if (bridgeId === null)
    return new Response('Not found.', { status: 404, headers });
  if (request.method !== 'POST' && request.method !== 'PUT')
    return new Response('POST or PUT the file bytes.', {
      status: 405,
      headers: { ...headers, Allow: 'POST, PUT' },
    });
  // Browsers attach Origin to cross-site writes; shells and sandboxes do not.
  if (request.headers.has('Origin'))
    return new Response('Upload from a shell or code sandbox.', {
      status: 403,
      headers,
    });
  let bridge: ReturnType<DurableObjectNamespace['idFromString']>;
  try {
    bridge = namespace.idFromString(bridgeId);
  } catch {
    return new Response('Not found.', { status: 404, headers });
  }
  const length = request.headers.get('Content-Length');
  const upload = {
    headers: {
      [fileUploadTokenHeader]: token.data,
      ...(length === null ? {} : { [fileUploadLengthHeader]: length }),
    },
  };
  const stub = namespace.get(bridge);
  const receive = `https://browser${fileUploadReceivePath}`;
  // Refuse from the link and length while the body is unread: forwarding a
  // body that then goes unread drops the sender's connection instead.
  const admission = await stub.fetch(receive, upload);
  const response =
    admission.status === 204
      ? await stub.fetch(receive, {
          ...upload,
          method: 'POST',
          body: request.body,
        })
      : admission;
  return new Response(await response.text(), {
    status: response.status,
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}

export async function writeBrowserFields(
  namespace: DurableObjectNamespace,
  userId: string,
  input: WriteFieldsInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<WriteFieldsResult> {
  return writeFieldsResultSchema.parse(
    await requestBrowser(
      namespace,
      userId,
      {
        ...input,
        type: 'write_fields',
        id: crypto.randomUUID(),
      },
      onInvitation,
    ),
  );
}

export async function clickBrowserPoints(
  namespace: DurableObjectNamespace,
  userId: string,
  input: ClickPointsInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<ClickPointsResult> {
  return clickPointsResultSchema.parse(
    await requestBrowser(
      namespace,
      userId,
      {
        ...input,
        type: 'click_points',
        id: crypto.randomUUID(),
      },
      onInvitation,
    ),
  );
}

export async function clickBrowserSequence(
  namespace: DurableObjectNamespace,
  userId: string,
  input: ClickSequenceInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<ClickPointsResult> {
  return clickPointsResultSchema.parse(
    await requestBrowser(
      namespace,
      userId,
      {
        ...input,
        type: 'click_sequence',
        id: crypto.randomUUID(),
      },
      onInvitation,
    ),
  );
}

export async function pressBrowserKey(
  namespace: DurableObjectNamespace,
  userId: string,
  input: PressKeyInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<ActionPageResult> {
  return actionPageResultSchema.parse(
    await requestBrowser(
      namespace,
      userId,
      {
        ...input,
        type: 'press_key',
        id: crypto.randomUUID(),
      },
      onInvitation,
    ),
  );
}

export async function runBrowserSteps(
  namespace: DurableObjectNamespace,
  userId: string,
  input: RunStepsInput & BrowserCommandTarget,
  onInvitation?: OnMonitorInvitation,
): Promise<RunStepsResult> {
  return runStepsResultSchema.parse(
    await requestBrowser(
      namespace,
      userId,
      {
        ...input,
        type: 'run_steps',
        id: crypto.randomUUID(),
      },
      onInvitation,
    ),
  );
}

function commandError(
  request: BrowserRequest,
  detail: string,
  failure: BrowserFailure,
  cause: unknown,
): BrowserOperationError {
  let guidance = '';
  if (
    request.type === 'tabs' ||
    (request.type === 'see_page' && request.mode === 'text')
  ) {
    if (failure.action?.status !== 'not-attempted')
      guidance =
        request.type === 'tabs'
          ? ' No tab list was delivered. This request sends no page input.'
          : ' No text result was delivered. This read sends no page input. A new read observes the current page in the selected tab.';
    failure = { ...failure, action: { status: 'not-attempted', result: null } };
  } else if (
    failure.action?.status === 'unknown' &&
    (failure.stage === 'transport' || failure.stage === 'deadline')
  ) {
    guidance =
      ' The command may have run. Inspect the outcome and do not replay uncertain input.';
  }
  return new BrowserOperationError(
    `${request.type}: ${detail}${guidance}`,
    failure,
    {
      cause,
    },
  );
}

async function requestBrowser(
  namespace: DurableObjectNamespace,
  userId: string,
  request: Exclude<BrowserRequest, { type: 'read_file' }> & {
    readonly context: ThreadContext;
  },
  onInvitation?: OnMonitorInvitation,
): Promise<unknown> {
  const startedAt = performance.now();
  let response: WorkersResponse;
  let body: unknown;
  try {
    const { control_revision, app, ...context } = request.context;
    const normalized =
      'observe' in request && request.observe === 'image'
        ? withoutLegacyObserve(request)
        : request;
    response = await namespace
      .getByName(userId)
      .fetch('https://browser/command', {
        method: 'POST',
        headers: {
          'X-Ventrilo-Owner': userId,
          [pageStatusHeader]: '1',
          ...(onInvitation === undefined
            ? {}
            : { [inlineInvitationHeader]: '1' }),
          ...(control_revision === undefined
            ? {}
            : { [activityRevisionHeader]: String(control_revision) }),
          ...(app === undefined
            ? {}
            : { [appUsageHeader]: encodeURIComponent(JSON.stringify(app)) }),
        },
        body: JSON.stringify({ ...normalized, context }),
      });
    body = await response.json();
  } catch (cause) {
    throw commandError(
      request,
      'Browser transport failed.',
      browserFailure('transport', 'browser-transport-failed', cause, {
        status: 'unknown',
        result: null,
      }),
      cause,
    );
  }
  try {
    const invitation = parseInvitationHeaders(response.headers);
    if (invitation !== null) onInvitation?.(invitation);
  } catch (cause) {
    console.warn(
      new Error('Monitor invitation response headers could not be parsed.', {
        cause,
      }),
    );
  }
  if (!response.ok) {
    const error = z
      .object({ error: z.string(), failure: browserFailureSchema })
      .parse(body);
    throw commandError(request, error.error, error.failure, body);
  }
  return readBrowserResult(request, body, performance.now() - startedAt);
}

/**
 * Separates a command's captions, which the Monitor saves, from the context the
 * extension receives. Captions never reach the extension, so its protocol is
 * unchanged.
 */
export function splitCaptions(
  context: Exclude<BrowserRequest, { type: 'read_file' }>['context'],
): {
  readonly captions: {
    readonly caption_title: string | undefined;
    readonly caption: string | undefined;
  };
  readonly context: Omit<typeof context, 'caption_title' | 'caption'>;
} {
  const { caption_title, caption, ...rest } = context;
  return { captions: { caption_title, caption }, context: rest };
}

/** Preserve metadata results; only page-bearing results receive bridge timing. */
export function readBrowserResult(
  request: BrowserRequest,
  body: unknown,
  bridgeMs: number,
): unknown {
  switch (request.type) {
    case 'tabs':
    case 'open_link':
    case 'navigate_tab':
    case 'close_tabs':
    case 'read_file':
    case 'inspect_video':
    case 'sample_video':
      // Each public operation validates its own metadata result contract.
      return body;
    case 'find_text': {
      const result = findTextResultSchema.parse(body);
      return { ...result, page: timedPage(result.page, bridgeMs) };
    }
    case 'seek_video': {
      const result = seekVideoResultSchema.parse(body);
      return { ...result, page: timedPage(result.page, bridgeMs) };
    }
    case 'write_fields': {
      const result = writeFieldsResultSchema.parse(body);
      return {
        ...result,
        page: result.page === null ? null : timedPage(result.page, bridgeMs),
      };
    }
    case 'click_points':
    case 'click_sequence': {
      const result = clickPointsResultSchema.parse(body);
      return {
        ...result,
        page: result.page === null ? null : timedPage(result.page, bridgeMs),
      };
    }
    case 'see_page':
      if (request.mode === 'text') return pageTextSchema.parse(body);
      return timedPage(pageViewSchema.parse(body), bridgeMs);
    case 'run_steps': {
      const result = runStepsResultSchema.parse(body);
      return {
        ...result,
        page: result.page === null ? null : timedPage(result.page, bridgeMs),
      };
    }
    case 'click':
    case 'write':
    case 'press_key':
      return timedPage(actionPageResultSchema.parse(body), bridgeMs);
    case 'reload_tab':
    case 'scroll':
    case 'upload_file':
      return timedPage(pageViewSchema.parse(body), bridgeMs);
  }
}

function timedPage(page: ActionPageResult, bridgeMs: number): ActionPageResult {
  if (page.mode === 'text' || page.timings === undefined) return page;
  return { ...page, timings: { ...page.timings, bridgeMs } };
}

interface PendingRequest {
  readonly request: BrowserRequest;
  readonly tracked: boolean;
  readonly inlineInvitation: boolean;
  readonly socket: WorkersWebSocket;
  pageExclusionsChanged: boolean;
  readonly timeout: ReturnType<typeof setTimeout>;
  finish: ((response: Response) => void) | null;
  readonly chunks: string[];
  nextChunkIndex: number;
  chunkCount: number | null;
  characters: number;
  readonly memoryLease: MemoryLease;
}
export class AccountBridge {
  readonly #state: DurableObjectState;
  readonly #pending = new Map<string, PendingRequest>();
  #files: LocalFileStore | undefined;
  readonly #memoryBudget = new InFlightMemoryBudget();
  readonly #fileRelay: FileRelay;
  readonly #fileUploads: PendingFileUploads;
  #monitor: MonitorStore | undefined;
  readonly #usage: AccountUsage;
  readonly #activeKeyFingerprint: string | null | undefined;
  readonly #routingKeys: BridgeRoutingKeyring | null;
  #revocationsTableReady: boolean | undefined;
  #transcribeWindow: number[] = [];
  constructor(
    state: DurableObjectState,
    env: {
      readonly POSTHOG_PROJECT_TOKEN?: string;
      readonly AUTH_MODE?: unknown;
      readonly SELF_HOST_ACCESS_KEY?: unknown;
      readonly BRIDGE_ROUTING_SECRET?: unknown;
      readonly BRIDGE_ROUTING_SECRET_PREVIOUS?: unknown;
    } = {},
  ) {
    this.#activeKeyFingerprint = activeAccessKeyFingerprint(env);
    this.#routingKeys = resolveBridgeRoutingKeyring(env);
    this.#usage = new AccountUsage(
      state,
      env.POSTHOG_PROJECT_TOKEN,
      this.#activeKeyFingerprint ?? undefined,
    );
    this.#state = state;
    this.#fileUploads = new PendingFileUploads(this.#memoryBudget);
    this.#fileRelay = new FileRelay(async (file) => {
      const owner = this.#state.storage.kv.get<string>('owner');
      if (owner === undefined)
        throw new Error('The account owner is unavailable.');
      const response = await this.#request(
        {
          type: 'read_file',
          id: crypto.randomUUID(),
          browser: file.browser,
          file_id: file.file_id,
        },
        owner,
      );
      if (!response.ok) {
        const value: unknown = await response.json();
        const rejection = z
          .object({ failure: browserFailureSchema })
          .safeParse(value);
        if (rejection.success) {
          const { code, stage } = rejection.data.failure;
          if (stage === 'dispatch' && code === 'local-file-missing')
            throw new MonitorImageUnavailable('missing');
          if (stage === 'transport' && code === 'account-deleted')
            throw new MonitorImageUnavailable('receipt-unavailable');
          if (stage === 'transport' && code === 'memory-budget-exhausted')
            throw new MemoryBudgetExhaustedError();
          if (stage === 'transport' && code === 'browser-disconnected') {
            const browser = this.#monitor?.getBrowser(file.browser);
            throw new MonitorImageUnavailable(
              monitorImageOwnerProblem(
                browser == null ? undefined : { ...browser, online: false },
              ) ?? 'offline',
            );
          }
        }
        throw new Error(
          'The owning extension could not provide its local file.',
        );
      }
      return response.json();
    }, this.#memoryBudget);
    const owner = state.storage.kv.get<string>('owner');
    if (owner !== undefined) this.#monitor = new MonitorStore(state, owner);
    this.#migrateLegacyBrowserGrants();
    state.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(keepaliveRequest, keepaliveResponse),
    );
    this.#retireEndedViewers();
    this.#browserSockets();
  }

  #hasRevocationsTable(): boolean {
    if (this.#revocationsTableReady === undefined) {
      this.#revocationsTableReady =
        this.#state.storage.sql
          .exec(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'browser_session_revocations'",
          )
          .toArray().length > 0;
    }
    return this.#revocationsTableReady;
  }

  async #handleMcpEvents(
    request: Request,
    store: MonitorStore,
  ): Promise<Response> {
    let input: McpEventRequest;
    try {
      input = mcpEventRequestSchema.parse(
        await readMonitorBody(request, 16384),
      );
    } catch {
      return new Response('Invalid MCP events request.', { status: 400 });
    }
    const ownOrigin = request.headers.get(originHeader) ?? undefined;
    if (input.kind === 'subscribe') {
      try {
        await verifyEventWebhook(input.url, input.secret, input.id, ownOrigin);
      } catch (cause) {
        console.error(
          new Error('MCP Event webhook verification failed.', { cause }),
        );
        return new Response('Webhook verification failed.', { status: 400 });
      }
      if (
        this.#monitor !== store ||
        this.#state.storage.kv.get(accountDeletionKey) !== undefined
      )
        return new Response('Account monitor state changed.', { status: 409 });
      return this.#runMcpEventStore(() => {
        const subscribed = store.subscribeEvent(input);
        this.#changed();
        return Response.json(subscribed);
      });
    }
    if (input.kind === 'unsubscribe') {
      store.unsubscribeEvent(input.id, input.owner_app);
      this.#changed();
      return Response.json({});
    }
    return this.#runMcpEventStore(() => Response.json(store.pollEvents(input)));
  }

  #runMcpEventStore(run: () => Response): Response {
    try {
      return run();
    } catch (cause) {
      if (cause instanceof PublicMonitorError)
        return new Response(
          sanitizePublicErrorMessage(
            cause.message,
            'MCP events request failed.',
          ),
          { status: 400 },
        );
      throw cause;
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const hostedMonitor = url.pathname.startsWith(
      hostedMonitorPrefix + '/monitor/',
    );
    if (hostedMonitor)
      url.pathname = url.pathname.slice(hostedMonitorPrefix.length);
    const response = await this.#respond(
      hostedMonitor ? new Request(url, request) : request,
      url,
      hostedMonitor,
    );
    if (
      url.pathname === appGrantPath ||
      url.pathname === sessionStatusPath ||
      url.pathname === monitorTranscribeAuthorizePath ||
      url.pathname === bridgeHealthPath ||
      url.pathname === accountDeletionStatusPath ||
      url.pathname === fileUploadReceivePath ||
      (response.status >= 400 && this.#monitor === undefined)
    )
      return response;
    try {
      await this.#scheduleAlarm();
    } catch (cause) {
      // The request's own result stands; the next request schedules again.
      console.error(
        new Error('Account maintenance was not scheduled.', { cause }),
      );
    }
    return response;
  }

  /** Retires expired connectors and applies the monitor's age policy. */
  async alarm(): Promise<void> {
    const store = this.#monitor;
    const now = Date.now();
    this.#retireEndedViewers();
    const connected = [...this.#connectedSockets().keys()];
    const hasRevocations = this.#hasRevocationsTable();
    if (hasRevocations || store !== undefined) {
      this.#state.storage.transactionSync(() => {
        if (hasRevocations)
          this.#state.storage.sql.exec(
            'DELETE FROM browser_session_revocations WHERE expires_at <= ?',
            now,
          );
        if (store !== undefined) {
          store.expire(now - retentionMs, connected, now);
          const files = this.#fileStore();
          files.expire(now - retentionMs);
          files.pruneToCap();
        }
      });
    }
    // Extensions are not told: each applies the same age rule to its files.
    this.#changed();
    await this.#scheduleAlarm();
  }

  async #scheduleAlarm(sessionExpiry?: number): Promise<void> {
    const scheduled = await this.#state.storage.getAlarm();
    if (scheduled !== null) {
      if (sessionExpiry !== undefined && sessionExpiry < scheduled)
        await this.#state.storage.setAlarm(sessionExpiry);
      return;
    }
    const store = this.#monitor;
    const due =
      store === undefined
        ? []
        : [store.oldest(), this.#fileStore().oldest()]
            .filter((at) => at !== null)
            .map((at) => Math.max(at + retentionMs, Date.now() + 60_000));
    if (sessionExpiry !== undefined) due.push(sessionExpiry);
    if (this.#hasRevocationsTable()) {
      const { expires_at: revocationExpiry } = z
        .object({ expires_at: z.int().nullable() })
        .parse(
          this.#state.storage.sql
            .exec(
              'SELECT MIN(expires_at) AS expires_at FROM browser_session_revocations',
            )
            .one(),
        );
      if (revocationExpiry !== null) due.push(revocationExpiry);
    }
    for (const socket of this.#browserSockets()) {
      const { session } = connectionSchema.parse(
        socket.deserializeAttachment(),
      );
      if (session !== undefined) due.push(session.expiresAt);
    }
    for (const {
      viewer: { session },
    } of this.#openViewerSockets()) {
      if (session !== undefined) due.push(session.expiresAt);
    }
    if (due.length === 0) return;
    await this.#state.storage.setAlarm(Math.min(...due));
  }

  async #scheduleSocketExpiry(
    session: SessionBinding,
  ): Promise<Response | null> {
    try {
      await this.#scheduleAlarm(session.expiresAt);
      return null;
    } catch (cause) {
      console.error(
        new Error('Connection session expiry was not scheduled.', { cause }),
      );
      return new Response('Connection is temporarily unavailable.', {
        status: 503,
      });
    }
  }

  #sessionIsCurrent(
    session: SessionBinding | undefined,
  ): session is SessionBinding {
    if (
      this.#state.storage.kv.get(accountDeletionKey) !== undefined ||
      session === undefined ||
      session.expiresAt <= Date.now()
    )
      return false;
    if (this.#activeKeyFingerprint !== undefined) {
      if (
        this.#activeKeyFingerprint === null ||
        session.keyFingerprint !== this.#activeKeyFingerprint
      )
        return false;
    } else if (session.keyFingerprint !== undefined) {
      return false;
    }
    if (!this.#hasRevocationsTable()) return true;
    return (
      this.#state.storage.sql
        .exec(
          'SELECT 1 FROM browser_session_revocations WHERE id = ?',
          session.id,
        )
        .toArray().length === 0
    );
  }

  #migrateLegacyBrowserGrants(): void {
    const store = this.#monitor;
    if (
      store === undefined ||
      this.#state.storage.kv.get(migratedBrowserGrantsKey) === true
    )
      return;
    const generation = store.generation();
    for (const socket of this.#state.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const parsed = connectionSchema.safeParse(socket.deserializeAttachment());
      if (!parsed.success) continue;
      const connection = parsed.data;
      if (
        connection.grantRevision !== undefined ||
        !connection.accepted ||
        connection.generation !== generation ||
        !this.#sessionIsCurrent(connection.session)
      )
        continue;
      store.migrateBrowserGrant(connection.browser, connection.session);
      const grantRevision = store.browserGrantRevision(
        connection.browser,
        connection.session.id,
      );
      if (grantRevision !== undefined)
        socket.serializeAttachment({ ...connection, grantRevision });
    }
    this.#state.storage.kv.put(migratedBrowserGrantsKey, true);
  }

  #browserConnectionIsCurrent(connection: BrowserConnection): boolean {
    const store = this.#monitor;
    return (
      connection.generation === store?.generation() &&
      connection.grantRevision !== undefined &&
      this.#sessionIsCurrent(connection.session) &&
      store.browserGrantRevision(connection.browser, connection.session.id) ===
        connection.grantRevision
    );
  }

  /**
   * Erase Monitor data and end the account's connections. Pending
   * commands settle as unknown first: their browser input is not recalled.
   */
  #deleteBrowserData(): void {
    const sockets = this.#state.getWebSockets();
    for (const socket of sockets)
      this.#finishConnection(
        socket,
        'Browser data was deleted before the browser responded.',
        'account-deleted',
      );
    for (const socket of sockets) {
      // A retired socket's late close event must not record a browser again.
      socket.serializeAttachment({ role: 'retired' });
    }
    try {
      this.#state.storage.transactionSync(() => {
        this.#monitor?.clear();
        this.#usage.clearBrowserHistory();
        LocalFileStore.clear(this.#state.storage);
        this.#state.storage.kv.put(browserGrantsResetAtKey, Date.now());
        this.#state.storage.kv.delete('owner');
      });
    } catch (cause) {
      for (const socket of sockets)
        socket.close(1011, 'Browser data deletion did not complete.');
      throw new Error('Browser data deletion did not complete.', { cause });
    }
    this.#monitor = undefined;
    this.#files = undefined;
    this.#fileUploads.clear();
    for (const socket of sockets)
      socket.close(accountDeletedCloseCode, 'Browser data deleted.');
  }

  #browserRemovalCommitted(): void {
    this.#browserSockets();
    this.#changed();
  }

  async #reportBrowserUninstall(request: Request): Promise<Response> {
    if (request.method !== 'POST')
      return new Response(null, { status: 405, headers: monitorHeaders });
    const store = this.#monitor;
    if (store === undefined)
      return new Response(null, { status: 410, headers: monitorHeaders });
    const { key } = uninstallKeySchema.parse(
      await readMonitorBody(request, 512),
    );
    if (this.#monitor !== store)
      return new Response(null, { status: 410, headers: monitorHeaders });
    const browser = store.reportBrowserUninstall(key);
    if (browser === null)
      return new Response(null, { status: 410, headers: monitorHeaders });
    const owner = this.#state.storage.kv.get<string>('owner');
    if (owner !== undefined && !analyticsOptOut(request.headers))
      this.#usage.captureInstallation(
        owner,
        browser,
        'browser_installation_uninstalled',
      );
    this.#browserRemovalCommitted();
    return new Response(null, { status: 204, headers: monitorHeaders });
  }

  async #respond(
    request: Request,
    url: URL,
    hostedHttpMonitor: boolean,
  ): Promise<Response> {
    const path = url.pathname;
    if (path === bridgeHealthPath && request.method === 'GET') {
      this.#state.storage.sql.exec('SELECT 1').toArray();
      return new Response(null, { status: 204 });
    }
    const deletion = this.#state.storage.kv.get<{ erased: boolean }>(
      accountDeletionKey,
    );
    if (path === accountCleanupPath) {
      z.string().min(1).parse(request.headers.get('X-Ventrilo-Owner'));
      if (request.method === 'GET')
        return Response.json(
          this.#state.storage.kv.get(accountCleanupKey) ?? {
            revision: 0,
            position: null,
          },
        );
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      const input = cleanupCheckpointSchema.parse(
        await readMonitorBody(request, 4096),
      );
      const current = cleanupCheckpointSchema.parse(
        this.#state.storage.kv.get(accountCleanupKey) ?? {
          revision: 0,
          position: null,
        },
      );
      if (input.revision !== current.revision)
        return new Response('Credential cleanup checkpoint changed.', {
          status: 409,
        });
      const next = {
        revision: z
          .int()
          .nonnegative()
          .parse(current.revision + 1),
        position: input.position,
      };
      this.#state.storage.kv.put(accountCleanupKey, next);
      return Response.json(next);
    }
    if (path === accountDeletionStatusPath && request.method === 'GET')
      return Response.json({
        deleting: deletion !== undefined,
        deleted: deletion?.erased === true,
      });
    if (path === accountErasePath && request.method === 'POST') {
      z.string().min(1).parse(request.headers.get('X-Ventrilo-Owner'));
      if (deletion?.erased === true) return Response.json({ deleted: true });
      this.#state.storage.transactionSync(() => {
        this.#state.storage.kv.put(accountDeletionKey, { erased: false });
        this.#usage.erasePreference();
      });
      await this.#usage.drain();
      if (
        this.#state.storage.kv.get<{ erased: boolean }>(accountDeletionKey)
          ?.erased === true
      )
        return Response.json({ deleted: true });
      this.#deleteBrowserData();
      const hasRevocations = this.#hasRevocationsTable();
      this.#state.storage.transactionSync(() => {
        clearAppGrantStates(this.#state.storage.kv);
        this.#state.storage.sql.exec(
          'DROP TABLE IF EXISTS account_page_exclusions',
        );
        if (hasRevocations)
          this.#state.storage.sql.exec(
            'DELETE FROM browser_session_revocations',
          );
        this.#state.storage.kv.put(accountDeletionKey, { erased: true });
      });
      return Response.json({ deleted: true });
    }
    // Before the deletion answer: an anonymous link holder learns nothing
    // about the account, and a deleted account has no pending uploads.
    if (path === fileUploadReceivePath) {
      const token = request.headers.get(fileUploadTokenHeader);
      const length = request.headers.get(fileUploadLengthHeader);
      return request.method === 'POST'
        ? this.#fileUploads.receive(token, request.body, length)
        : this.#fileUploads.check(token, length);
    }
    if (deletion !== undefined)
      return this.#error(
        'This Ventrilo account has been deleted.',
        410,
        'transport',
        'account-deleted',
        'not-attempted',
      );
    if (path === uninstallReportPath)
      return this.#reportBrowserUninstall(request);
    const ownerId = z
      .string()
      .min(1)
      .parse(request.headers.get('X-Ventrilo-Owner'));
    const liveViewer = path === '/monitor/live' && request.method === 'GET';
    if (
      liveViewer &&
      request.headers.get('Upgrade')?.toLowerCase() !== 'websocket'
    )
      return new Response('WebSocket required.', {
        status: 426,
        headers: monitorHeaders,
      });
    let expectedGeneration: string | null = null;
    if (liveViewer)
      expectedGeneration = url.searchParams.get(monitorLiveGenerationQuery);
    else if (path.startsWith('/monitor/'))
      expectedGeneration = url.searchParams.get(monitorRequestGenerationQuery);
    const priorOwner = this.#state.storage.kv.get<string>('owner');
    if (priorOwner !== undefined && priorOwner !== ownerId)
      return this.#error(
        'Bridge owner mismatch.',
        403,
        'transport',
        'owner-mismatch',
        'not-attempted',
      );
    const monitorViewerRoute =
      path.startsWith('/monitor/') &&
      !liveViewer &&
      !isMonitorProducerPath(path);
    if (
      monitorViewerRoute &&
      !hostedHttpMonitor &&
      !isEmbeddedMonitorRoute(request.method, path)
    )
      return monitorError(
        new PublicMonitorError(
          'This security setting requires hosted Monitor in your browser.',
        ),
        403,
      );
    if (
      monitorViewerRoute &&
      request.method === 'POST' &&
      expectedGeneration === null
    )
      return monitorError(
        new PublicMonitorError('A current monitor generation is required.'),
        400,
      );

    if (path === sessionStatusPath) {
      if (request.method !== 'GET' && request.method !== 'POST')
        return new Response(null, { status: 405 });
      if (!this.#sessionIsCurrent(readSessionBinding(request.headers)))
        return sessionRequired();
      if (request.method === 'POST') this.#usage.setEnabled(false);
      return new Response(null, { status: 204 });
    }
    if (path === monitorTranscribeAuthorizePath) {
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      if (!this.#sessionIsCurrent(readSessionBinding(request.headers)))
        return sessionRequired();
      const now = Date.now();
      this.#transcribeWindow = this.#transcribeWindow.filter(
        (at) => now - at < transcribeRateLimitWindowMs,
      );
      if (this.#transcribeWindow.length >= transcribeRateLimitCount)
        return new Response('Too many transcription requests.', {
          status: 429,
        });
      this.#transcribeWindow.push(now);
      return new Response(null, { status: 204 });
    }

    if (path === '/usage' && request.method === 'POST') {
      // Authenticated ingress routes already persist opt-out synchronously.
      // Drop opted-out completions here without overwriting a later opt-in.
      if (analyticsOptOut(request.headers))
        return new Response(null, { status: 204 });
      const key = activityUsageKeySchema.safeParse(
        request.headers.get(activityUsageKeyHeader),
      );
      const app = readAppUsage(request.headers.get(appUsageHeader));
      const events = readUsageBatch(await readMonitorBody(request, 4096)).map(
        (event) => {
          if (event.event === 'mcp_tool_called')
            return { ...event, activity_key: key.data ?? null, app };
          if (
            app !== undefined &&
            ((event.event === 'mcp_auth_completed' &&
              event.surface === 'oauth') ||
              event.event === 'mcp_client_connected' ||
              event.event === 'browser_task_started')
          )
            return { ...event, app };
          return event;
        },
      );
      if (
        events.length > 0 &&
        this.#state.storage.kv.get(accountDeletionKey) === undefined
      )
        this.#usage.capture(ownerId, events);
      return new Response(null, { status: 204 });
    }
    if (path === '/usage-setup' && request.method === 'POST') {
      this.#usage.acceptTerms(analyticsOptOut(request.headers));
      return new Response(null, { status: 204 });
    }
    if (path === appGrantPath) {
      const response = await respondAppGrant(
        request,
        this.#state.storage.kv,
        (session) => this.#sessionIsCurrent(session),
        () => this.#state.storage.kv.get(accountDeletionKey) !== undefined,
        () => {
          this.#state.storage.kv.put(
            appConnectionsRevisionKey,
            crypto.randomUUID(),
          );
          this.#changed();
        },
      );
      // A valid MCP notification may never produce an analytics event.
      // Honor its privacy signal during the existing authorization round trip.
      if (
        response.ok &&
        analyticsOptOut(request.headers) &&
        this.#state.storage.kv.get(accountDeletionKey) === undefined
      )
        this.#usage.setEnabled(false);
      return response;
    }

    const enrolling = path === enrollBrowserPath && request.method === 'POST';
    const browserSessionRoute =
      path === browserSocketPath || path === browserListPath || enrolling;
    const revoking =
      path === revokeBrowserSessionPath && request.method === 'POST';
    // Legacy Workers also bind live upgrades and hosted analytics writes.
    const hostedMonitor =
      hostedHttpMonitor ||
      liveViewer ||
      (path === usageAnalyticsPath &&
        request.method === 'POST' &&
        request.headers.has('X-Ventrilo-Session'));
    const session =
      browserSessionRoute || revoking || hostedMonitor
        ? readSessionBinding(request.headers)
        : undefined;
    if (revoking) {
      if (session === undefined) return sessionRequired();
      let grantExpired = false;
      if (session.expiresAt > Date.now()) {
        grantExpired = this.#state.storage.transactionSync(() => {
          if (this.#revocationsTableReady !== true)
            this.#state.storage.sql
              .exec(`CREATE TABLE IF NOT EXISTS browser_session_revocations (
              id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL
            )`);
          this.#state.storage.sql.exec(
            `INSERT INTO browser_session_revocations (id, expires_at) VALUES (?, ?)
            ON CONFLICT(id) DO UPDATE SET expires_at = MAX(expires_at, excluded.expires_at)`,
            session.id,
            session.expiresAt,
          );
          return this.#monitor?.expireBrowserGrantSession(session.id) === true;
        });
        this.#revocationsTableReady = true;
      }
      this.#retireEndedViewers();
      if (grantExpired) this.#changed();
      this.#browserSockets();
      return new Response(null, { status: 204 });
    }
    if (
      (browserSessionRoute || hostedMonitor) &&
      !this.#sessionIsCurrent(session)
    )
      return sessionRequired();

    const optOut = analyticsOptOut(request.headers);
    if (
      optOut &&
      (browserSessionRoute ||
        (path.startsWith('/monitor/') && !isMonitorProducerPath(path)))
    )
      this.#usage.setEnabled(false);

    // A viewer may have missed the deletion close while disconnected. Check
    // before an automatic retry can initialize replacement account data.
    if (liveViewer && expectedGeneration === monitorLiveExistingGeneration) {
      if (priorOwner === undefined || this.#monitor === undefined)
        return monitorError(
          new PublicMonitorError('Monitor is not ready.'),
          503,
        );
    } else if (expectedGeneration !== null) {
      if (!z.uuid().safeParse(expectedGeneration).success)
        return monitorError(
          new PublicMonitorError('Invalid monitor generation.'),
          400,
        );
      if (
        priorOwner === undefined ||
        this.#monitor?.generation() !== expectedGeneration
      ) {
        if (liveViewer) return this.#openViewer({ role: 'retired' });
        return monitorStaleResponse();
      }
    }

    if (isMonitorProducerPath(path)) {
      // An expired producer cannot initialize a new account after deletion.
      const store = this.#monitor;
      if (store === undefined)
        return monitorError(
          new PublicMonitorError('This browser connection has ended.'),
          403,
        );
      return this.#produce(request, store, ownerId);
    }

    if (priorOwner === undefined) this.#state.storage.kv.put('owner', ownerId);
    this.#monitor ??= new MonitorStore(this.#state, ownerId);
    const store = this.#monitor;
    const monitorSessionIsCurrent = (): boolean =>
      !hostedMonitor || this.#sessionIsCurrent(session);
    const monitorInvalidated = (): Response | null => {
      if (!monitorSessionIsCurrent()) return sessionRequired();
      return this.#monitor === store ? null : monitorStaleResponse();
    };
    if (path === usageAnalyticsPath)
      return respondUsageAnalytics(request, {
        usage: this.#usage,
        generation: store.generation(),
        expectedGeneration,
        optOut,
        isCurrent: () => this.#monitor === store,
        isSessionCurrent: monitorSessionIsCurrent,
      });
    if (
      path === '/monitor/chat-link-interaction' &&
      request.method === 'POST'
    ) {
      const input = chatLinkInteraction.safeParse(
        await readMonitorBody(request, 128),
      );
      if (!input.success)
        return monitorError(
          new PublicMonitorError('Unknown chat link interaction.'),
          400,
        );
      const failure = monitorInvalidated();
      if (failure !== null) return failure;
      if (!optOut)
        this.#usage.capture(ownerId, [
          { event: 'monitor_chat_link_interaction', action: input.data.action },
        ]);
      return Response.json({ ok: true }, { headers: monitorHeaders });
    }
    if (path === monitorActivityInteractionPath && request.method === 'POST') {
      const input = monitorActivityInteraction.safeParse(
        await readMonitorBody(request, monitorRequestBodyLimit(path)),
      );
      if (!input.success)
        return monitorError(
          new PublicMonitorError('Unknown activity interaction.'),
          400,
        );
      const failure = monitorInvalidated();
      if (failure !== null) return failure;
      if (!optOut)
        this.#usage.capture(ownerId, [
          { event: 'monitor_activity_interaction', action: input.data.action },
        ]);
      return Response.json({ ok: true }, { headers: monitorHeaders });
    }
    if (enrolling && session !== undefined) {
      try {
        const { browser, authTime } = z
          .strictObject({
            browser: browserTargetSchema.shape.browser,
            authTime: z.int().positive(),
          })
          .parse(await readMonitorBody(request, browserSettingsBytes));
        if (!this.#sessionIsCurrent(session)) return sessionRequired();
        if (this.#monitor !== store) return monitorStaleResponse();
        const resetAt = this.#state.storage.kv.get<number>(
          browserGrantsResetAtKey,
        );
        const enrollment =
          resetAt !== undefined && authTime <= Math.floor(resetAt / 1000)
            ? 'stale'
            : store.authorizeBrowser(browser, session, authTime);
        if (enrollment === 'stale')
          return monitorError(
            new PublicMonitorError('Sign in again to connect this browser.'),
          );
        if (
          enrollment === 'enrolled' &&
          !optOut &&
          request.headers.get(enrollmentOptOutHeader) !== '1'
        )
          this.#usage.captureInstallation(
            ownerId,
            browser,
            'browser_installation_enrolled',
          );
        this.#browserSockets();
        this.#changed();
        return new Response(null, { status: 204, headers: monitorHeaders });
      } catch (cause) {
        return monitorError(cause, 400);
      }
    }
    if (liveViewer && session !== undefined)
      return this.#openLiveViewer(store, ownerId, session);
    if (path === browserDataDeletePath && request.method === 'POST') {
      try {
        z.strictObject({}).parse(await readMonitorBody(request, 4096));
        const failure = monitorInvalidated();
        if (failure !== null) return failure;
        this.#deleteBrowserData();
        return Response.json(
          browserDataDeletedSchema.parse({ deleted: true }),
          {
            headers: monitorHeaders,
          },
        );
      } catch (cause) {
        return monitorError(cause);
      }
    }
    if (path === pageExclusionsPath)
      return this.#pageExclusions(
        request,
        store,
        expectedGeneration,
        monitorInvalidated,
      );
    if (path === browserRemovePath && request.method === 'POST') {
      try {
        const value = await readMonitorBody(request, browserSettingsBytes);
        const failure = monitorInvalidated();
        if (failure !== null) return failure;
        const result = store.removeBrowser(value);
        if (result.status === 'removed') this.#browserRemovalCommitted();
        return Response.json(result, { headers: monitorHeaders });
      } catch (cause) {
        return monitorError(cause);
      }
    }
    if (path.startsWith('/monitor/')) {
      const files = this.#fileStore();
      const response = await monitorResponse(
        request,
        store,
        [...this.#connectedSockets().keys()],
        (id) => this.#serveImage(id, request.signal),
        files,
        monitorInvalidated,
        (tasks) => {
          if (!optOut) this.#recordCompletedTasks(ownerId, tasks);
        },
        () =>
          this.#state.storage.kv.get<string>(appConnectionsRevisionKey) ?? null,
        (emitted) => {
          if (emitted !== null && emitted.subscriptions.length > 0)
            this.#state.waitUntil(
              deliverEventWebhooks(
                emitted.occurrence,
                emitted.subscriptions,
                request.headers.get('Origin') ?? undefined,
              ),
            );
        },
      );
      if (request.method === 'POST' && this.#monitor === store) this.#changed();
      return response;
    }
    if (path === browserListPath)
      return this.#browserStatus(request, url, store, session);
    if (
      path === browserSocketPath &&
      request.method === 'GET' &&
      session !== undefined
    ) {
      const query = url.searchParams;
      const identity = browsersSchema.element.safeParse({
        browser: query.get('browser'),
        extension_version: query.get('extension_version'),
      });
      const protocol = query.get('protocol');
      if (protocol !== browserProtocol) {
        const reported =
          browserProtocolMismatchSchema.shape.reportedProtocol.safeParse(
            protocol,
          );
        let browser: string | null = null;
        if (
          reported.success &&
          identity.success &&
          store.browserGrantRevision(identity.data.browser, session.id) !==
            undefined
        ) {
          browser = identity.data.browser;
          this.#recordBrowserProtocolAttempt(
            store,
            browser,
            reported.data,
            identity.data.extension_version,
          );
        }
        return browserUpgradeResult(
          this.#error(
            'Reload the matching Ventrilo extension to connect to this server.',
            409,
            'transport',
            'unsupported-browser-protocol',
            'not-attempted',
          ),
          browser,
          'unsupported-protocol',
        );
      }
      if (!identity.success)
        return browserUpgradeResult(
          this.#error(
            'Update the extension: this connection requires a valid profile-local browser identity.',
            400,
            'transport',
            'browser-identity-required',
            'not-attempted',
          ),
          null,
          'identity-required',
        );
      const browser = identity.data.browser;
      if (store.browserGrantRevision(browser, session.id) === undefined)
        return browserUpgradeResult(
          browserConnectRequired(),
          browser,
          'connect-required',
        );
      if (this.#routingKeys === null)
        return browserUpgradeResult(
          new Response('Bridge routing secret is not configured.', {
            status: 503,
          }),
          browser,
          'routing-secret-missing',
        );
      const bridgeId = this.#state.id.toString();
      const wantsUninstallKey = query.get(browserUninstallQuery) === '1';
      const capabilityTags = parseCapabilityTags(
        query.get(browserCapabilitiesQuery),
      );
      // Extensions before store 1.0.5 disconnect on unknown connector_ready
      // fields. video-tools is the capability that release added.
      const routingTokens = capabilityTags.includes(
        'cap:' + videoToolsCapability,
      )
        ? {
            routingToken: await signBridgeRoutingToken(
              bridgeId,
              this.#routingKeys,
              'deleted-accounts',
            ),
            ...(wantsUninstallKey
              ? {
                  uninstallRoutingToken: await signBridgeRoutingToken(
                    bridgeId,
                    this.#routingKeys,
                    'browser-uninstall',
                  ),
                }
              : {}),
          }
        : {};
      const failure = await this.#scheduleSocketExpiry(session);
      if (failure !== null) return failure;
      // Scheduling can yield to sign-out or a Monitor reset. Accept only after
      // checking the current state, in the same turn as WebSocket registration.
      if (!this.#sessionIsCurrent(session)) return sessionRequired();
      if (this.#monitor !== store) return monitorStaleResponse();
      const grantRevision = store.browserGrantRevision(browser, session.id);
      if (grantRevision === undefined)
        return browserUpgradeResult(
          browserConnectRequired(),
          browser,
          'connect-required',
        );
      if (
        this.#browserSockets().some(
          (socket) =>
            connectionSchema.parse(socket.deserializeAttachment()).browser ===
            browser,
        )
      )
        return browserUpgradeResult(
          this.#error(
            'This browser installation is already connected. Other browser IDs may connect independently.',
            409,
            'transport',
            'already-connected',
            'not-attempted',
          ),
          browser,
          'already-connected',
        );
      const platform = browserPlatformSchema.safeParse(
        query.get('platform'),
      ).data;
      if (this.#browserSockets().length >= 128)
        return browserUpgradeResult(
          monitorError(
            new PublicMonitorError(
              'The account has reached its 128-browser budget.',
            ),
          ),
          browser,
          'connection-limit',
        );
      const pair = new WebSocketPair();
      const token = crypto.randomUUID();
      const attempt = query.get('reconnect_attempt');
      const reconnectAttempt =
        attempt !== null && /^\d{1,2}$/u.test(attempt) ? Number(attempt) : null;
      // Keep analytics metadata and capabilities outside the attachment read by earlier Workers.
      this.#state.acceptWebSocket(pair[1], [
        ...(reconnectAttempt === null
          ? []
          : ['retry:' + String(reconnectAttempt)]),
        ...capabilityTags,
      ]);
      pair[1].serializeAttachment(
        connectionSchema.parse({
          ...identity.data,
          role: 'browser',
          token,
          ownerId,
          startedAt: Date.now(),
          generation: store.generation(),
          accepted: false,
          protocol: browserProtocol,
          session,
          grantRevision,
          ...(wantsUninstallKey ? { wantsUninstallKey: true } : {}),
          ...(platform === undefined ? {} : { platform }),
        }),
      );
      pair[1].send(
        JSON.stringify(
          connectorReadySchema.parse({
            type: 'connector_ready',
            token,
            account: bridgeId,
            generation: store.generation(),
            ...routingTokens,
          }),
        ),
      );
      if (!optOut)
        this.#usage.capture(ownerId, [
          {
            event: 'extension_connected',
            extension_version: identity.data.extension_version,
            reconnect_attempt: reconnectAttempt,
          },
        ]);
      this.#changed();
      return browserUpgradeResult(
        new Response(null, { status: 101, webSocket: pair[0] }),
        browser,
        'accepted',
      );
    }
    if (path === '/invitation' && request.method === 'POST') {
      const value: unknown = await request.json();
      const input = z.strictObject({ chat: chatKeySchema }).parse(value);
      const control = store.findActivityControl(input.chat);
      return Response.json({
        offered:
          control?.state !== 'stopped' && store.claimInvitation(input.chat),
        control,
      });
    }
    if (path === '/mcp-events' && request.method === 'POST')
      return this.#handleMcpEvents(request, store);
    if (path === '/tracking' && request.method === 'POST') {
      if (optOut) this.#usage.setEnabled(false);
      const input = trackingRequestSchema.parse(
        await readMonitorBody(request, 16384),
      );
      const epoch = store.tasksEpoch();
      const rawAppOwner = request.headers.get(appOwnerHeader);
      const appOwner =
        rawAppOwner !== null && rawAppOwner.length <= 128
          ? rawAppOwner
          : undefined;
      const { analyticsRoot, ...binding } = store.track(
        input,
        (completed) => {
          if (!optOut) this.#recordCompletedTasks(ownerId, [completed]);
        },
        input.kind === 'resolve' &&
          request.headers.get(activityUsageKeyHeader) === '1' &&
          !optOut &&
          this.#usage.enabled(),
        !optOut && this.#usage.enabled()
          ? readAppUsage(request.headers.get(appUsageHeader))
          : undefined,
        appOwner,
      );
      const result = trackingResultSchema.parse(binding);
      if (
        store.tasksEpoch() !== epoch ||
        (result.state === 'linked' &&
          (input.kind === 'begin_file' || input.kind === 'finish_file'))
      )
        this.#changed();
      const response = Response.json(result);
      if (analyticsRoot === undefined) return response;
      try {
        const key = await this.#usage.activityKey(
          ownerId,
          store.generation(),
          analyticsRoot,
        );
        if (
          key !== undefined &&
          this.#monitor === store &&
          this.#usage.enabled()
        )
          response.headers.set(activityUsageKeyHeader, key);
      } catch (cause) {
        console.warn(
          new Error('Activity analytics key could not be derived.', { cause }),
        );
      }
      return response;
    }
    if (path === fileUploadPath && request.method === 'POST') {
      const input = fileUploadRequestSchema.parse(
        await readMonitorBody(request, 4096),
      );
      const revision = request.headers.get(activityRevisionHeader);
      // Settling only records how admitted work ended, so a Stop that arrived
      // meanwhile does not keep a reference locked.
      const rejection =
        input.kind === 'settle'
          ? undefined
          : store.activityWorkRejection(
              input.thread,
              revision === null
                ? undefined
                : z
                    .int()
                    .nonnegative()
                    .parse(Number(z.string().regex(/^\d+$/u).parse(revision))),
            );
      if (rejection !== undefined)
        return this.#error(
          rejection.message,
          409,
          'transport',
          rejection.code ?? 'command-admission-failed',
          'not-attempted',
        );
      const result = this.#fileUploads.request(input);
      if (!result.ok)
        return this.#error(
          result.message,
          result.code === 'memory-budget-exhausted' ? 503 : 409,
          'transport',
          result.code,
          'not-attempted',
        );
      return Response.json(
        input.kind === 'prepare'
          ? { ...result.value, bridge: this.#state.id.toString() }
          : result.value,
      );
    }
    if (path === '/browsers' && request.method === 'GET')
      return Response.json(this.#browserDiscovery(store));
    if (path !== '/command' || request.method !== 'POST')
      return new Response('Not found.', { status: 404 });
    try {
      const revision = request.headers.get(activityRevisionHeader);
      const command = browserRequestSchema.parse(await request.json());
      if (this.#monitor !== store)
        throw new PublicMonitorError(
          'The account changed before the command was admitted.',
        );
      return await this.#request(command, ownerId, {
        controlRevision:
          revision === null
            ? undefined
            : z
                .int()
                .nonnegative()
                .parse(Number(z.string().regex(/^\d+$/u).parse(revision))),
        app: this.#usage.enabled()
          ? readAppUsage(request.headers.get(appUsageHeader))
          : undefined,
        inlineInvitation: request.headers.get(inlineInvitationHeader) === '1',
        pageStatus: request.headers.get(pageStatusHeader) === '1',
      });
    } catch (cause) {
      return this.#error(
        sanitizePublicErrorMessage(cause, 'Command admission failed.'),
        409,
        'transport',
        'command-admission-failed',
        'not-attempted',
      );
    }
  }

  async #browserStatus(
    request: Request,
    url: URL,
    store: MonitorStore,
    session: SessionBinding | undefined,
  ): Promise<Response> {
    const browser = url.searchParams.get('browser');
    if (request.method !== (browser === null ? 'GET' : 'POST'))
      return new Response('Unsupported browser status method.', {
        status: 405,
      });
    if (browser === null) return Response.json(this.#browserCatalog());
    if (
      session === undefined ||
      !browserTargetSchema.shape.browser.safeParse(browser).success
    )
      return browserConnectRequired();
    const grant = store.browserGrantRevision(browser, session.id);
    if (grant === undefined) return browserConnectRequired();
    const protocol = url.searchParams.get('protocol');
    if (protocol !== null) {
      const attempt = browserProtocolOfferSchema.safeParse({
        reportedProtocol: protocol,
        extensionVersion: url.searchParams.get('extension_version'),
      });
      if (!attempt.success)
        return monitorError(
          new PublicMonitorError(
            'Invalid browser protocol or extension version.',
          ),
          400,
        );
      if (protocol !== browserProtocol) {
        this.#recordBrowserProtocolAttempt(
          store,
          browser,
          attempt.data.reportedProtocol,
          attempt.data.extensionVersion,
        );
        return Response.json(
          browserProtocolRejectionSchema.parse({
            status: 'unsupported-browser-protocol',
            requiredProtocol: browserProtocol,
          }),
          { status: 409 },
        );
      }
    }
    if (!request.headers.has('Content-Type'))
      return Response.json(this.#browserCatalog());

    let email: string;
    try {
      ({ email } = z
        .strictObject({ email: browserProfileEmailSchema })
        .parse(await readMonitorBody(request, browserSettingsBytes)));
    } catch (cause) {
      return monitorError(cause, 400);
    }
    if (!this.#sessionIsCurrent(session)) return sessionRequired();
    if (this.#monitor !== store) return monitorStaleResponse();
    if (store.browserGrantRevision(browser, session.id) !== grant)
      return browserConnectRequired();
    try {
      if (store.assignBrowserDefaultName(browser, email)) this.#changed();
    } catch (cause) {
      console.warn(
        new Error('Could not save the automatic browser name.', { cause }),
      );
    }
    return Response.json(this.#browserCatalog());
  }

  #recordBrowserProtocolAttempt(
    store: MonitorStore,
    browser: string,
    reportedProtocol: string,
    extensionVersion: string,
  ): void {
    store.recordBrowserProtocolAttempt(browser, {
      reportedProtocol,
      extensionVersion,
    });
    this.#changed();
  }

  async #pageExclusions(
    request: Request,
    store: MonitorStore,
    expectedGeneration: string | null,
    invalidated: () => Response | null,
  ): Promise<Response> {
    if (request.method === 'GET')
      return Response.json(
        { policy: store.pageExclusionPolicy(), generation: store.generation() },
        { headers: monitorHeaders },
      );
    if (request.method !== 'POST')
      return new Response('Method not allowed.', {
        status: 405,
        headers: monitorHeaders,
      });
    if (expectedGeneration === null)
      return monitorError(
        new PublicMonitorError('A current monitor generation is required.'),
        400,
      );
    try {
      const edit = pageExclusionPolicySchema.parse(
        await readMonitorBody(request, 2 * 1024 * 1024),
      );
      const failure = invalidated();
      if (failure !== null) return failure;
      const policy = store.savePageExclusionPolicy(edit);
      if (policy === null)
        return monitorError(
          new PublicMonitorError(
            'Exclusions changed in another window. Reopen Settings to load the current rules.',
          ),
        );
      if (policy.revision !== edit.revision)
        this.#publishPageExclusions(policy);
      return Response.json(
        { policy, generation: expectedGeneration },
        { headers: monitorHeaders },
      );
    } catch (cause) {
      return monitorError(cause);
    }
  }

  #publishPageExclusions(policy: PageExclusionPolicy): void {
    for (const pending of this.#pending.values()) {
      if (pending.request.type === 'read_file') continue;
      pending.pageExclusionsChanged = true;
      pending.chunks.length = 0;
      pending.memoryLease.release();
    }
    const update = JSON.stringify(
      connectorExclusionsSchema.parse({ type: 'page_exclusions', policy }),
    );
    for (const socket of this.#connectedSockets().values()) {
      try {
        socket.send(update);
      } catch (cause) {
        console.warn(
          new Error('Could not send updated page exclusions.', { cause }),
        );
        socket.close(1011, 'Page exclusion update unavailable.');
      }
    }
  }

  async #openLiveViewer(
    store: MonitorStore,
    ownerId: string,
    session: SessionBinding,
  ): Promise<Response> {
    const failure = await this.#scheduleSocketExpiry(session);
    if (failure !== null) return failure;
    if (!this.#sessionIsCurrent(session)) return sessionRequired();
    if (this.#monitor !== store) return this.#openViewer({ role: 'retired' });
    this.#retireEndedViewers();
    return this.#openViewer({
      role: 'viewer',
      ownerId,
      session,
      generation: store.generation(),
    });
  }

  #openViewer(
    viewer:
      | { readonly role: 'retired' }
      | {
          readonly role: 'viewer';
          readonly ownerId: string;
          readonly session: SessionBinding;
          readonly generation: string;
        },
  ): Response {
    if (viewer.role === 'viewer' && this.#openViewerSockets().length >= 32)
      return monitorError(
        new PublicMonitorError('The account has reached its 32-viewer budget.'),
      );
    const pair = new WebSocketPair();
    const socket = pair[1];
    if (viewer.role === 'retired') {
      this.#state.acceptWebSocket(socket);
      socket.serializeAttachment(viewer);
      socket.send(
        JSON.stringify(monitorStaleViewerSchema.parse({ stale: true })),
      );
      socket.close(monitorStaleViewerCloseCode, 'This monitor session ended.');
    } else {
      this.#state.acceptWebSocket(socket, ['viewer']);
      const { generation, ...attachment } = viewer;
      socket.serializeAttachment(attachment);
      socket.send(
        JSON.stringify(
          monitorLiveReadySchema.parse({
            type: 'ready',
            generation,
          }),
        ),
      );
    }
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
      headers: monitorHeaders,
    });
  }

  #store(): MonitorStore {
    if (this.#monitor === undefined)
      throw new Error('The account monitor has not initialized.');
    return this.#monitor;
  }

  #openViewerSockets(): {
    readonly socket: WorkersWebSocket;
    readonly viewer: z.infer<typeof viewerSchema>;
  }[] {
    return this.#state.getWebSockets('viewer').flatMap((socket) => {
      if (socket.readyState !== WebSocket.OPEN) return [];
      const attachment = viewerSchema.safeParse(socket.deserializeAttachment());
      return attachment.success ? [{ socket, viewer: attachment.data }] : [];
    });
  }

  #retireEndedViewers(): void {
    for (const { socket, viewer } of this.#openViewerSockets()) {
      if (this.#sessionIsCurrent(viewer.session)) continue;
      socket.serializeAttachment({ role: 'retired' });
      socket.close(monitorStaleViewerCloseCode, 'This monitor session ended.');
    }
  }

  #changed(): void {
    for (const { socket, viewer } of this.#openViewerSockets()) {
      if (!this.#sessionIsCurrent(viewer.session)) continue;
      try {
        socket.send(JSON.stringify({ type: 'changed' }));
      } catch (cause) {
        console.error(
          new Error('Monitor viewer notification failed.', { cause }),
        );
        socket.close(1011, 'Monitor update unavailable.');
      }
    }
  }
  #offline(socket: WorkersWebSocket): void {
    const connection = connectionSchema.safeParse(
      socket.deserializeAttachment(),
    );
    if (
      !connection.success ||
      !connection.data.accepted ||
      this.#monitor === undefined ||
      !this.#browserConnectionIsCurrent(connection.data)
    )
      return;
    const replacement = this.#connectedSockets().get(connection.data.browser);
    if (replacement !== undefined && replacement !== socket) return;
    this.#monitor.browser(
      connection.data.browser,
      connection.data.extension_version,
      false,
    );
    this.#changed();
  }
  async #produce(
    request: Request,
    store: MonitorStore,
    ownerId: string,
  ): Promise<Response> {
    try {
      if (
        request.method !== 'POST' ||
        request.headers.get('X-Ventrilo-Producer') !== 'browser'
      )
        return monitorError(
          new PublicMonitorError('Browser producer required.'),
          403,
        );
      const token = z
        .uuid()
        .parse(request.headers.get('X-Ventrilo-Connection'));
      const actor = [...this.#connectedSockets().values()].find(
        (socket) =>
          connectionSchema.parse(socket.deserializeAttachment()).token ===
          token,
      );
      if (actor === undefined)
        return monitorError(
          new PublicMonitorError('This browser connection has ended.'),
          403,
        );
      const connection = connectionSchema.parse(actor.deserializeAttachment());
      const url = new URL(request.url);
      const path = url.pathname;
      const value = await readMonitorBody(
        request,
        monitorRequestBodyLimit(path),
      );
      if (
        this.#monitor !== store ||
        this.#connectedSockets().get(connection.browser) !== actor
      )
        return monitorError(
          new PublicMonitorError('This browser connection changed.'),
          403,
        );
      if (path === stopTaskPath) {
        const optOut = analyticsOptOut(request.headers);
        if (optOut) this.#usage.setEnabled(false);
        const { thread } = stopTaskRequestSchema.parse(value);
        const stopped = store.stopActivityForThread(thread);
        if (stopped === null)
          return monitorError(
            new PublicMonitorError('This task was not found.'),
            404,
          );
        if (!optOut) this.#recordCompletedTasks(ownerId, stopped.completed);
        this.#changed();
        return Response.json(
          stopTaskResponseSchema.parse({
            accepted: true,
            threads: stopped.threads,
          }),
          { headers: monitorHeaders },
        );
      }
      if (path === clearBrowserFilesPath) {
        z.strictObject({}).parse(value);
        const files = this.#fileStore();
        store.clearBrowserFileReceipts(connection.browser, () => {
          files.forgetBrowser(connection.browser);
        });
        this.#changed();
        return Response.json(
          monitorAcknowledgementSchema.parse({ accepted: true }),
          { headers: monitorHeaders },
        );
      }
      if (store.getBrowser(connection.browser)?.online !== true)
        store.browser(connection.browser, connection.extension_version, true);

      if (path === forgottenFilesPath) {
        // Read-only: the extension deletes exactly the files named here.
        const inventory = fileInventorySchema.parse(value);
        return Response.json(
          forgottenFilesSchema.parse({
            forgotten: inventory.file_ids.filter(
              (id) => this.#findFile(id)?.browser !== connection.browser,
            ),
          }),
          { headers: monitorHeaders },
        );
      }
      const input = captureUploadSchema.parse(value);
      const currentPolicy =
        input.policy_revision === store.pageExclusionPolicy().revision;
      const observation: MonitorObservation = currentPolicy
        ? input.observation
        : {
            state: 'unavailable',
            title: '',
            url: '',
            reason: 'Page exclusions changed during this capture.',
          };
      if (observation.state === 'image') {
        const status = url.searchParams.get('response_status');
        if (status !== null)
          observation.response_status = responseStatusSchema.parse(
            Number(
              z
                .string()
                .regex(/^\d{3}$/u)
                .parse(status),
            ),
          );
        this.#checkFileReceipt(observation.file);
      }
      // Only known producer codes belong in retained call history. Keep raw
      // browser diagnostics out of the log, including those from older clients.
      const reason = captureReasonSchema.safeParse(
        url.searchParams.get(captureReasonQuery),
      );
      store.capture(
        connection.browser,
        input.request,
        observation,
        !currentPolicy && input.observation.state === 'image'
          ? 'privacy'
          : (reason.data ?? null),
      );

      this.#changed();
      return Response.json({ accepted: true }, { headers: monitorHeaders });
    } catch (cause) {
      this.#changed();
      return monitorError(cause);
    }
  }

  #error(
    message: string,
    status: number,
    stage: 'dispatch' | 'transport' | 'deadline' | 'observation',
    code: string,
    actionStatus: NonNullable<BrowserFailure['action']>['status'],
  ): Response {
    return Response.json(
      {
        error: message,
        failure: browserFailure(stage, code, null, {
          status: actionStatus,
          result: null,
        }),
      },
      { status },
    );
  }

  #browserCatalog(): Browsers {
    return browsersSchema.parse(
      [...this.#connectedSockets().values()].map((socket) => {
        const connection = connectionSchema.parse(
          socket.deserializeAttachment(),
        );
        return {
          browser: connection.browser,
          extension_version: connection.extension_version,
        };
      }),
    );
  }

  #browserDiscovery(store: MonitorStore): BrowserDiscovery {
    const browsers = this.#browserCatalog().map((entry) => ({
      ...entry,
      name: browserDiscoveryName(
        entry.browser,
        store.getBrowser(entry.browser)?.naming,
      ),
    }));
    const records = store.browsersWithProtocolAttempts(
      new Set(browsers.map(({ browser }) => browser)),
      browserProtocol,
    );
    return browserDiscoverySchema.parse({
      browsers,
      browser_updates: records.flatMap(({ id, naming, protocolMismatch }) =>
        protocolMismatch === undefined
          ? []
          : [
              {
                browser: id,
                name: browserDiscoveryName(id, naming),
                ...protocolMismatch,
              },
            ],
      ),
    });
  }

  async #request(
    request: BrowserRequest,
    ownerId: string,
    {
      controlRevision,
      app,
      inlineInvitation = false,
      pageStatus = false,
    }: {
      readonly controlRevision?: number | undefined;
      readonly app?: AppUsageIdentity | undefined;
      readonly inlineInvitation?: boolean;
      readonly pageStatus?: boolean;
    } = {},
  ): Promise<Response> {
    const tracked = request.type !== 'read_file' && request.type !== 'tabs';
    if (tracked) {
      const failure = this.#store().activityWorkRejection(
        request.context.thread,
        controlRevision,
      );
      if (failure !== undefined) {
        this.#changed();
        return this.#error(
          failure.message,
          409,
          'transport',
          failure.code ?? 'command-admission-failed',
          'not-attempted',
        );
      }
    }
    // Socket selection checks the session. This turn does not yield before send.
    const socket = this.#connectedSockets().get(request.browser);
    const withInvitation = (response: Response): Response =>
      inlineInvitation &&
      request.type !== 'read_file' &&
      request.type !== 'tabs'
        ? this.#withInvitationHeaders(response, request.context.thread)
        : response;
    if (this.#pending.size >= 8)
      return withInvitation(
        this.#error(
          'The browser bridge has reached its eight-command budget. Wait for an outstanding command to finish.',
          409,
          'transport',
          'command-budget-exhausted',
          'not-attempted',
        ),
      );
    const memoryLease =
      this.#memoryBudget.availableBytes() === 0
        ? null
        : this.#memoryBudget.reserve(0);
    if (memoryLease === null)
      return withInvitation(
        this.#error(
          memoryBudgetExhaustedMessage,
          503,
          'transport',
          'memory-budget-exhausted',
          'not-attempted',
        ),
      );
    if (socket === undefined)
      return withInvitation(
        this.#error(
          `Browser ${request.browser} is not connected. Use browsers() to choose a current installation; commands are never redirected.`,
          503,
          'transport',
          'browser-disconnected',
          'not-attempted',
        ),
      );
    const connection = connectionSchema.parse(socket.deserializeAttachment());
    if (connection.ownerId !== ownerId)
      return withInvitation(
        this.#error(
          'Connection owner mismatch.',
          403,
          'transport',
          'connection-owner-mismatch',
          'not-attempted',
        ),
      );
    if (this.#pending.has(request.id))
      return withInvitation(
        this.#error(
          'This command is already pending.',
          409,
          'transport',
          'duplicate-command',
          'not-attempted',
        ),
      );
    const capabilities = this.#socketCapabilities(socket);
    if (
      request.type === 'open_link' &&
      request.tab === undefined &&
      !capabilities.has(openLinkWithoutTabCapability)
    )
      return this.#error(
        'The connected browser extension requires a tab ID for open_link. Pass an opener tab ID or update and reload the extension.',
        409,
        'dispatch',
        'unsupported-browser-capability',
        'not-attempted',
      );

    if (
      (request.type === 'seek_video' ||
        request.type === 'inspect_video' ||
        request.type === 'sample_video') &&
      !capabilities.has(videoToolsCapability)
    )
      return withInvitation(
        this.#error(
          'The connected browser extension does not support video commands yet. Update and reload the extension.',
          409,
          'dispatch',
          'unsupported-browser-capability',
          'not-attempted',
        ),
      );

    if (
      usesSemanticAction(request) &&
      !capabilities.has(semanticActionsCapability)
    )
      return withInvitation(
        this.#error(
          'The connected browser extension does not support semantic label targeting, tab-direct actions, read_text steps, or text-mode observation yet. Update and reload the extension or pass a pictured view with x/y coordinates.',
          409,
          'dispatch',
          'unsupported-browser-capability',
          'not-attempted',
        ),
      );

    let wireRequest = request;
    if (request.type === 'tabs') {
      const tabsBase = {
        type: request.type,
        id: request.id,
        browser: request.browser,
        context: request.context,
      };
      wireRequest = capabilities.has(tabStatesCapability)
        ? { ...tabsBase, details: true }
        : tabsBase;
    } else if (tracked) {
      const { captions, context } = splitCaptions(request.context);
      // A new bridge can serve older callers with strict response parsers.
      // Only the private command header and browser capability can opt in.
      if (pageStatus && capabilities.has(pageStatusCapability))
        context.page_status = true;
      else delete context.page_status;
      const view = requestView(request);
      const tab =
        requestTab(request) ??
        (view === null
          ? null
          : this.#store().tabForView(request.browser, view));
      const sequence = this.#store().seen(
        { thread: context.thread, ...captions },
        request.type,
        request.browser,
        request.id,
        picturedAction(request),
        controlRevision,
        attachedFile(request),
        tab,
        app,
      );
      if (request.type === 'navigate_tab') {
        const navigateBase = {
          type: request.type,
          id: request.id,
          browser: request.browser,
          tab: request.tab,
          url: request.url,
          context: { ...context, checkpoint: sequence },
        };
        wireRequest = capabilities.has(navigateTabDetailsCapability)
          ? { ...navigateBase, details: true }
          : navigateBase;
      } else {
        const baseRequest = capabilities.has(semanticActionsCapability)
          ? request
          : withoutLegacyObserve(request);
        wireRequest = {
          ...baseRequest,
          context: { ...context, checkpoint: sequence },
        };
      }
      this.#changed();
    }
    let timeoutMs = 60_000;
    if (request.type === 'read_file') timeoutMs = 20_000;
    if (['tabs', 'open_link', 'close_tabs'].includes(request.type))
      timeoutMs = 10_000;

    return new Promise<Response>((finish) => {
      const timeout = setTimeout(() => {
        this.#expire(request.id);
      }, timeoutMs);
      this.#pending.set(request.id, {
        request: wireRequest,
        tracked,
        inlineInvitation,
        socket,
        finish,
        timeout,
        chunks: [],
        nextChunkIndex: 0,
        pageExclusionsChanged: false,
        chunkCount: null,
        characters: 0,
        memoryLease,
      });
      try {
        socket.send(JSON.stringify(wireRequest));
      } catch (cause) {
        console.error(
          new Error('Browser command WebSocket send failed.', { cause }),
        );
        this.#finish(
          request.id,
          this.#error(
            'Could not send browser request.',
            503,
            'transport',
            'command-send-failed',
            'unknown',
          ),
          'unknown',
        );
        socket.close(4000, 'Browser command send failed.');
      }
    });
  }

  #expire(id: string): void {
    const pending = this.#pending.get(id);
    if (pending === undefined || pending.finish === null) return;
    this.#settleIncompletePending(
      id,
      pending,
      this.#error(
        'The browser command deadline expired.',
        504,
        'deadline',
        'command-deadline-exceeded',
        'unknown',
      ),
    );
  }

  #settleIncompletePending(
    id: string,
    pending: PendingRequest,
    response: Response,
  ): void {
    pending.chunks.length = 0;
    pending.memoryLease.release();
    if (pending.nextChunkIndex === pending.chunkCount) {
      this.#finish(id, response, 'unknown');
      return;
    }
    const finish = pending.finish;
    clearTimeout(pending.timeout);
    pending.finish = null;
    if (pending.tracked) this.#store().finish(id, 'unknown');
    if (pending.request.type !== 'tabs') this.#changed();
    // Keep this response slot until the exact browser finishes; never replay input.
    finish?.(
      pending.inlineInvitation &&
        pending.tracked &&
        pending.request.type !== 'read_file' &&
        pending.request.type !== 'tabs'
        ? this.#withInvitationHeaders(response, pending.request.context.thread)
        : response,
    );
  }

  webSocketMessage(
    socket: WorkersWebSocket,
    message: string | ArrayBuffer,
  ): void {
    try {
      const connection = socketAttachmentSchema.parse(
        socket.deserializeAttachment(),
      );
      if (connection.role === 'retired') return;
      if (connection.role === 'viewer')
        throw new Error('Monitor viewers cannot publish browser messages.');
      if (!this.#browserConnectionIsCurrent(connection)) {
        if (socket.readyState === WebSocket.OPEN)
          this.#retireBrowserSocket(socket, connection);
        return;
      }
      if (typeof message !== 'string')
        throw new Error('Browser responses must be JSON text chunks.');
      const value: unknown = JSON.parse(message);
      if (!connection.accepted) {
        const accepted = connectorAcceptedSchema.parse(value);
        if (
          accepted.token !== connection.token ||
          accepted.generation !== connection.generation
        )
          throw new Error(
            'The browser accepted a different account connection.',
          );
        // Capability negotiation is only needed during admission. Keep the
        // accepted socket attachment readable by the previous Worker.
        const { wantsUninstallKey, ...admitted } = connection;
        socket.serializeAttachment({ ...admitted, accepted: true });
        this.#store().browser(
          connection.browser,
          connection.extension_version,
          true,
          connection.platform,
        );
        let uninstallKey: string | undefined;
        try {
          uninstallKey =
            wantsUninstallKey === true && connection.grantRevision !== undefined
              ? this.#store().issueBrowserUninstallKey(
                  connection.browser,
                  connection.grantRevision,
                )
              : undefined;
        } catch (cause) {
          console.warn(
            new Error('Could not set up browser uninstall reporting.', {
              cause,
            }),
          );
        }
        socket.send(
          JSON.stringify(
            connectorConfirmedSchema.parse({
              ...accepted,
              policy: this.#store().pageExclusionPolicy(),
              ...(uninstallKey === undefined ? {} : { uninstallKey }),
            }),
          ),
        );
        this.#state.waitUntil(
          this.#scheduleAlarm().catch((cause: unknown) => {
            console.error(
              new Error(
                'Retention was not scheduled after browser registration.',
                { cause },
              ),
            );
          }),
        );
        this.#changed();
        return;
      }
      const chunk = browserResponseChunkSchema.parse(value);
      const pending = this.#pending.get(chunk.id);
      if (pending?.socket !== socket)
        throw new Error(
          'Browser response does not match the outstanding command.',
        );
      if (
        chunk.count >
          Math.ceil(responseCharactersLimit / browserResponseChunkCharacters) ||
        chunk.data.length > browserResponseChunkCharacters ||
        chunk.index !== pending.nextChunkIndex ||
        chunk.index >= chunk.count ||
        (pending.chunkCount !== null && chunk.count !== pending.chunkCount)
      )
        throw new Error(
          'Browser response chunks are missing, reordered, duplicated or inconsistent.',
        );
      if (pending.characters + chunk.data.length > responseCharactersLimit)
        throw new Error('Browser response exceeds the 32-MiB character limit.');
      pending.nextChunkIndex += 1;
      pending.chunkCount = chunk.count;
      pending.characters += chunk.data.length;
      if (pending.finish !== null && !pending.pageExclusionsChanged) {
        if (!pending.memoryLease.grow(chunk.data.length)) {
          this.#settleIncompletePending(
            chunk.id,
            pending,
            this.#error(
              memoryBudgetExhaustedMessage,
              503,
              'transport',
              'memory-budget-exhausted',
              'unknown',
            ),
          );
          return;
        }
        pending.chunks.push(chunk.data);
      }
      if (pending.nextChunkIndex !== pending.chunkCount) return;
      if (pending.finish === null) {
        pending.memoryLease.release();
        this.#pending.delete(chunk.id);
        return;
      }
      if (pending.pageExclusionsChanged) {
        this.#finish(
          chunk.id,
          this.#error(
            'Page exclusions changed during this operation.',
            409,
            'observation',
            'page-exclusions-changed',
            'unknown',
          ),
          'unknown',
        );
        return;
      }
      const response = browserResponseSchema.parse(
        JSON.parse(pending.chunks.join('')),
      );
      if (
        response.id !== pending.request.id ||
        (response.ok && response.type !== pending.request.type) ||
        (response.ok &&
          response.type === 'see_page' &&
          pending.request.type === 'see_page' &&
          (response.page.mode === 'text') !==
            (pending.request.mode === 'text')) ||
        observeModeMismatch(response, pending.request) ||
        (response.ok &&
          response.type === 'write_fields' &&
          pending.request.type === 'write_fields' &&
          response.result.fields.length !== pending.request.fields.length) ||
        (response.ok &&
          response.type === 'click_points' &&
          pending.request.type === 'click_points' &&
          response.result.points.length !== pending.request.points.length) ||
        (response.ok &&
          response.type === 'click_sequence' &&
          pending.request.type === 'click_sequence' &&
          response.result.points.length !== pending.request.targets.length) ||
        (response.ok &&
          response.type === 'run_steps' &&
          pending.request.type === 'run_steps' &&
          response.result.steps.length !== pending.request.steps.length)
      )
        throw new Error('Browser response does not match its command.');
      if (
        response.ok &&
        response.type === 'navigate_tab' &&
        pending.request.type === 'navigate_tab'
      ) {
        const target = new URL(pending.request.url);
        // navigateTabResultSchema validates redirected URLs as sanitized HTTP(S) origin + pathname.
        if (
          response.result.tab !== pending.request.tab ||
          (response.result.status === 'observed' &&
            response.result.url !== target.origin + target.pathname)
        )
          throw new Error(
            'Navigation receipt does not match the requested tab or destination.',
          );
      }
      pending.chunks.length = 0;
      const failedFrom = actionFailedFrom(pending.request, response);
      this.#finish(
        chunk.id,
        response.ok
          ? Response.json(this.#result(response))
          : Response.json(
              { error: response.error, failure: response.failure },
              { status: 502 },
            ),
        requestOutcome(response),
        {
          view: suppliedView(response),
          attempted: inputAttempted(response),
          keepTab: tabConfirmed(response),
          tab: suppliedTab(response),
          ...(failedFrom === undefined ? {} : { failedFrom }),
        },
      );
    } catch (cause) {
      console.warn(new Error('Invalid browser response.', { cause }));
      this.#finishConnection(socket, 'Invalid browser response.');
      socket.close(1008, 'Invalid browser response.');
    }
  }

  #fileStore(): LocalFileStore {
    this.#files ??= new LocalFileStore(this.#state.storage);
    return this.#files;
  }
  #findFile(id: string): LocalFileReceipt | null {
    const file = this.#fileStore().find(id);
    if (file !== null) return file;
    return this.#findImageFile(id);
  }
  #findImageFile(id: string): LocalFileReceipt | null {
    const image = this.#store().image(id);
    if (image?.file_name === null || image?.sha256 === null || image === null)
      return null;
    return localFileReceiptSchema.parse({
      file_id: image.id,
      browser: image.browser,
      file_name: image.file_name,
      mime_type: 'image/png',
      size_bytes: image.bytes,
      sha256: image.sha256,
    });
  }
  #checkFileReceipt(file: LocalFileReceipt): void {
    const existing = this.#findFile(file.file_id);
    if (existing !== null) assertFileReceipt(file, existing);
  }
  #serveImage(id: string, signal: AbortSignal): Promise<Response> {
    const store = this.#store();
    const file = this.#findImageFile(z.uuid().parse(id));
    if (file === null)
      return Promise.resolve(
        monitorImageProblemResponse('receipt-unavailable'),
      );
    return this.#fileRelay.serve(file, signal, () => {
      if (this.#monitor !== store || this.#findImageFile(file.file_id) === null)
        return 'receipt-unavailable';
      const browser = store.getBrowser(file.browser);
      // Access can change while a transfer waits or its bytes are verified.
      // Transport availability is checked when the bridge dispatches the pull.
      return monitorImageOwnerProblem(
        browser === null ? undefined : { ...browser, online: true },
      );
    });
  }
  #result(response: Extract<BrowserResponse, { ok: true }>): unknown {
    if ('result' in response) return response.result;
    if (response.type === 'tabs') return response.tabs;
    if (response.type === 'open_link') return response.tab;
    return response.page;
  }

  webSocketClose(
    socket: WorkersWebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ): void {
    this.#logSocketEnd(socket, {
      event: 'close',
      code,
      reason: reason === '' ? null : (closeReasons.get(reason) ?? 'other'),
      wasClean,
    });
    this.#offline(socket);
    this.#finishConnection(
      socket,
      `Browser disconnected (${String(code)}: ${reason}) before responding.`,
      'browser-disconnected',
    );
    // Hibernatable sockets can still be waiting for our reply to the close.
    if (socket.readyState === WebSocket.CLOSING && code !== 1006) {
      if (code === 1005) socket.close();
      else socket.close(code, reason);
    }
  }

  webSocketError(socket: WorkersWebSocket, cause: unknown): void {
    this.#logSocketEnd(socket, { event: 'socket-error' });
    this.#offline(socket);
    console.warn(new Error('Browser WebSocket failed.', { cause }));
    this.#finishConnection(
      socket,
      'Browser WebSocket failed.',
      'browser-disconnected',
    );
    socket.close(4000, 'Browser WebSocket failed.');
  }

  #socketCapabilities(socket: WorkersWebSocket): ReadonlySet<string> {
    const capabilities = new Set<string>();
    for (const tag of this.#state.getTags(socket)) {
      if (tag.startsWith('cap:')) capabilities.add(tag.slice('cap:'.length));
    }
    return capabilities;
  }

  #socketRetryAttempt(socket: WorkersWebSocket): number | null {
    const tag = this.#state
      .getTags(socket)
      .find((tag) => /^retry:\d{1,2}$/u.test(tag));
    return tag === undefined ? null : Number(tag.slice('retry:'.length));
  }

  #logSocketEnd(
    socket: WorkersWebSocket,
    end:
      | {
          readonly event: 'close';
          readonly code: number;
          readonly reason: UsageCloseReason | null;
          readonly wasClean: boolean;
        }
      | { readonly event: 'socket-error' | 'heartbeat-expired' },
  ): void {
    const parsed = socketAttachmentSchema.safeParse(
      socket.deserializeAttachment(),
    );
    if (!parsed.success || parsed.data.role === 'retired') return;
    const attachment = parsed.data;
    if (attachment.role === 'browser' && end.event === 'close')
      this.#usage.capture(attachment.ownerId, [
        {
          event: 'extension_disconnected',
          extension_version: attachment.extension_version,
          close_reason: end.reason,
          close_code: end.code,
          reconnect_attempt: this.#socketRetryAttempt(socket),
        },
      ]);
    if (
      attachment.role === 'viewer' &&
      end.event === 'close' &&
      end.code === 1000 &&
      end.wasClean
    )
      return;
    const heartbeat = this.#state.getWebSocketAutoResponseTimestamp(socket);
    const details = {
      ...end,
      role: attachment.role,
      browser:
        attachment.role === 'browser' ? attachment.browser.slice(0, 8) : null,
      registered: attachment.role === 'browser' ? attachment.accepted : null,
      lastHeartbeatAgeMs:
        heartbeat === null ? null : Date.now() - heartbeat.getTime(),
    };
    if (end.event === 'close' && end.code === 1000 && end.wasClean)
      console.info('WebSocket connection ended.', details);
    else console.warn('WebSocket connection ended.', details);
  }

  #withInvitationHeaders(response: Response, thread: string): Response {
    if (this.#monitor === undefined) return response;
    try {
      const control = this.#monitor.findActivityControl(thread);
      const offered =
        control?.state !== 'stopped' && this.#monitor.claimInvitation(thread);
      const headers = new Headers(response.headers);
      headers.set(invitationOfferedHeader, offered ? '1' : '0');
      headers.set(activityControlHeader, asciiHeaderJson(control));
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    } catch (cause) {
      console.warn('Failed to attach Monitor invitation headers.', cause);
      return response;
    }
  }

  #finish(
    id: string,
    response: Response,
    status: 'completed' | 'failed' | 'unknown',
    effect?: RequestEffect,
  ): void {
    const pending = this.#pending.get(id);
    if (pending === undefined)
      throw new Error('No browser command is pending.');
    clearTimeout(pending.timeout);
    pending.memoryLease.release();
    this.#pending.delete(id);

    if (pending.tracked) this.#store().finish(id, status, effect);
    if (pending.request.type !== 'tabs') this.#changed();

    pending.finish?.(
      pending.inlineInvitation &&
        pending.tracked &&
        pending.request.type !== 'read_file' &&
        pending.request.type !== 'tabs'
        ? this.#withInvitationHeaders(response, pending.request.context.thread)
        : response,
    );
  }

  #browserSockets(): WorkersWebSocket[] {
    const browsers: WorkersWebSocket[] = [];
    for (const socket of this.#state.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const parsed = socketAttachmentSchema.safeParse(
        socket.deserializeAttachment(),
      );
      if (!parsed.success) {
        this.#finishConnection(
          socket,
          'Browser identity is unavailable; update and reconnect this extension.',
        );
        socket.close(4001, 'Browser protocol mismatch.');
        continue;
      }
      const connection = parsed.data;
      if (connection.role !== 'browser') continue;
      if (!this.#browserConnectionIsCurrent(connection)) {
        this.#retireBrowserSocket(socket, connection);
        continue;
      }
      if (!connection.accepted && Date.now() - connection.startedAt > 30_000) {
        socket.close(4000, 'Browser registration timed out.');
        continue;
      }
      const heartbeat = this.#state.getWebSocketAutoResponseTimestamp(socket);
      const lastActivity =
        heartbeat === null ? connection.startedAt : heartbeat.getTime();
      if (
        Date.now() - lastActivity >
        keepaliveIntervalMs + keepaliveTimeoutMs
      ) {
        this.#logSocketEnd(socket, { event: 'heartbeat-expired' });
        this.#finishConnection(
          socket,
          'Browser heartbeat expired.',
          'browser-disconnected',
        );
        socket.close(4000, 'Browser heartbeat expired.');
        continue;
      }
      browsers.push(socket);
    }
    return browsers;
  }

  #retireBrowserSocket(
    socket: WorkersWebSocket,
    connection: BrowserConnection,
  ): void {
    const store = this.#monitor;
    const browser =
      store?.generation() === connection.generation
        ? store.getBrowser(connection.browser)
        : null;
    const removed = browser?.access.state === 'removed';
    const message = removed ? 'Browser removed.' : 'Browser session ended.';
    this.#usage.capture(connection.ownerId, [
      {
        event: 'extension_disconnected',
        extension_version: connection.extension_version,
        reconnect_attempt: this.#socketRetryAttempt(socket),
        close_code: removed ? browserRemovedCloseCode : 4000,
        close_reason: removed ? 'browser-removed' : 'session-ended',
      },
    ]);
    socket.serializeAttachment({ role: 'retired' });
    socket.close(removed ? browserRemovedCloseCode : 4000, message);
    this.#finishConnection(socket, message, 'browser-disconnected');
    if (connection.accepted && browser !== null && !removed) {
      store?.browser(connection.browser, connection.extension_version, false);
      this.#changed();
    }
  }

  #connectedSockets(): Map<string, WorkersWebSocket> {
    const connected = new Map<string, WorkersWebSocket>();
    for (const socket of this.#browserSockets()) {
      const connection = connectionSchema.parse(socket.deserializeAttachment());
      if (!connection.accepted) continue;
      if (connected.has(connection.browser))
        throw new Error(
          'Duplicate live connections for one browser installation.',
        );
      connected.set(connection.browser, socket);
    }
    return connected;
  }

  #recordCompletedTasks(
    account: string,
    tasks: readonly CompletedTaskUsage[],
  ): void {
    if (
      tasks.length === 0 ||
      this.#state.storage.kv.get(accountDeletionKey) !== undefined
    )
      return;
    this.#usage.capture(
      account,
      tasks.map((task) => ({
        event: 'browser_task_completed',
        client: usageClient(task.client),
        outcome: task.outcome,
        duration_ms: task.durationMs,
        ...(task.app === undefined ? {} : { app: task.app }),
      })),
    );
  }

  #finishConnection(
    socket: WorkersWebSocket,
    error: string,
    reason:
      | 'account-deleted'
      | 'browser-disconnected'
      | 'connection-interrupted' = 'connection-interrupted',
  ): void {
    for (const [id, pending] of this.#pending) {
      if (pending.socket !== socket) continue;
      // Reads can resume when their owner returns. An interrupted browser
      // action still has an unknown outcome.
      const code =
        pending.tracked && reason === 'browser-disconnected'
          ? 'connection-interrupted'
          : reason;
      this.#finish(
        id,
        this.#error(error, 503, 'transport', code, 'unknown'),
        'unknown',
      );
    }
  }
}
