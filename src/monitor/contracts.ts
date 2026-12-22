import { z } from 'zod';
import {
  agentHost,
  agentHostSchema,
  appUsageSchema,
  oauthAgentHost,
  refineAgentHost,
  type AgentHost,
  type AppUsageIdentity,
  type VerifiedMonitorAppsHost,
} from '../analytics/index.ts';
import {
  localFileReceiptSchema,
  minLocalStorageLimitBytes,
} from '../stored-files/contracts.ts';
export {
  agentHost,
  agentHostSchema,
  appUsageSchema,
  minLocalStorageLimitBytes,
  oauthAgentHost,
  refineAgentHost,
  type AgentHost,
  type AppUsageIdentity,
  type VerifiedMonitorAppsHost,
};
export const monitorPath = '/monitor';
export const chatKeySchema = z.string().regex(/^[a-f0-9]{32}$/u);
// Model-declared display metadata, never authenticated host identity.
export const agentIdentitySchema = z.string().trim().min(1).max(80);
export type AgentIdentity = z.infer<typeof agentIdentitySchema>;
const monitorHostSchema = z
  .union([
    agentHostSchema,
    z
      .string()
      .min(1)
      .max(32)
      .transform(() => null),
  ])
  .nullable()
  .optional();
const claudeDesktopSession = /^local_[A-Za-z0-9-]{1,64}$/u;

function isClaudeDesktopChatUrl(url: URL): boolean {
  if (
    url.protocol !== 'claude:' ||
    url.hostname !== 'code' ||
    url.pathname !== '/continue' ||
    url.port !== '' ||
    url.hash !== ''
  )
    return false;
  const params = [...url.searchParams.entries()];
  if (params.length !== 1) return false;
  const [entry] = params;
  const session = entry?.[0] === 'session' ? entry[1] : null;
  return (
    session !== null &&
    claudeDesktopSession.test(session) &&
    url.search === `?session=${session}`
  );
}
const extensionOriginPattern = /^chrome-extension:\/\/([a-p]{32})$/u;
export const extensionOriginSchema = z.string().regex(extensionOriginPattern);
export function parseExtensionOriginId(extensionOrigin: string): string | null {
  return extensionOriginPattern.exec(extensionOrigin)?.[1] ?? null;
}

const explicitChatUrlScheme = /^(?:https|codex|claude):\/\//iu;
const chatUrlError =
  'Provide an HTTPS chat URL, codex://threads/<thread-id>, or claude://code/continue?session=local_<id>, without credentials.';

function parseCanonicalChatUrl(value: string): string | null {
  if (!explicitChatUrlScheme.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '') return null;
  const allowed =
    url.protocol === 'https:' ||
    isClaudeDesktopChatUrl(url) ||
    (url.protocol === 'codex:' &&
      url.hostname === 'threads' &&
      url.port === '' &&
      url.search === '' &&
      url.hash === '' &&
      z.uuid().safeParse(url.pathname.slice(1)).success);
  if (!allowed) return null;
  // Re-check serialized length: percent-encoding can expand past 2,048 chars.
  return url.href.length <= 2048 ? url.href : null;
}

/** A return destination only; never fetched by the server or used as identity. */
export const chatUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .transform((value, ctx) => {
    const canonical = parseCanonicalChatUrl(value);
    if (canonical === null) {
      ctx.addIssue({ code: 'custom', message: chatUrlError });
      return z.NEVER;
    }
    return canonical;
  });

function parseStoredChatUrl(stored: string | null): string | null {
  if (stored === null) return null;
  const direct = chatUrlSchema.safeParse(stored);
  if (direct.success) return direct.data;
  try {
    const canonical = chatUrlSchema.safeParse(new URL(stored).href);
    return canonical.success ? canonical.data : null;
  } catch {
    return null;
  }
}

/** Tolerant reader for stored or rolled-back chat URLs; always yields canonical chatUrlSchema output or null. */
export const storedChatUrlSchema = z
  .string()
  .nullable()
  .transform(parseStoredChatUrl);

/** Restrict automatic destinations already validated by chatUrlSchema. */
export function automaticChatUrl(value: string | null): string | null {
  if (value === null) return null;
  const url = new URL(value);
  if (url.protocol === 'codex:' || isClaudeDesktopChatUrl(url)) return value;
  if (
    url.origin === 'https://chatgpt.com' ||
    url.origin === 'https://claude.ai'
  )
    return value;
  return null;
}

export const activityTaskSchema = z.string().trim().min(1).max(1200);
export const activityNoteSchema = z.string().trim().min(1).max(500);
export const activityStatusSchema = z.enum([
  'working',
  'done',
  'needs_help',
  'stopped',
]);
export const activityReportSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('working') }),
  z.strictObject({
    state: z.literal('needs_help'),
    note: activityNoteSchema,
  }),
  z.strictObject({
    state: z.enum(['done', 'stopped']),
    note: activityNoteSchema.optional(),
  }),
]);
/** A model's report about its task and any action needed from the user. */
export type ActivityReport = z.infer<typeof activityReportSchema>;
// Imported tasks can contain both their former 160-character title and 1,200-character description.
const savedTaskSchema = z.string().min(1).max(1361);
const timestamp = z.int().nonnegative();
export const activityControlPath = '/monitor/activity-control';
export const activityControlQuery = 'activity_control';
// 5 adds step captions to history entries, 6 adds the attached file,
// 7 adds claude://code/continue desktop deep links in chat_url,
// 8 adds server-resolved host identity on chats,
// 9 adds failedFrom on recorded actions when a request stops early or fails, and
// 10 adds optional note on done activity reports.
// Already-open viewers validate entries strictly and receive them without the
// fields or URL schemes their version predates.
const latestActivityControlLevel = 10;
export const activityControlVersion = String(latestActivityControlLevel);
// Additive hosted-Monitor opt-in for per-stream focusTarget. Kept separate from
// activity_control so an open candidate Monitor stays compatible if the Worker
// rolls back to a build whose activity_control ceiling is 8.
export const focusTargetQuery = 'focus_target';
export const focusTargetVersion = '1';
// Additive hosted-Monitor opt-in for per-stream steering directives and
// eventSubscribers. Kept separate from activity_control so an open candidate
// Monitor stays compatible if the Worker rolls back to a build at level 10.
export const steeringQuery = 'steering';
export const steeringVersion = '1';
export function activityControlLevel(version: string | null): number {
  if (version === null || !/^[1-9]\d*$/u.test(version)) return 0;
  const level = Number(version);
  return level <= latestActivityControlLevel ? level : 0;
}
export function activityControlVersions(min: number): [string, ...string[]] {
  const versions: string[] = [];
  for (let v = Math.max(1, min); v <= latestActivityControlLevel; v++)
    versions.push(String(v));
  const [first, ...rest] = versions;
  if (first === undefined)
    throw new Error(`Invalid activity control min version: ${String(min)}`);
  return [first, ...rest];
}
export const activityDirectiveInstructionSchema = z
  .string()
  .trim()
  .min(1)
  .max(600);
export const activityDirectiveReplySchema = z.string().trim().min(1).max(300);
export const activityDirectiveSchema = z.strictObject({
  id: z.uuid(),
  instruction: activityDirectiveInstructionSchema,
  state: z.enum(['pending', 'delivered', 'acknowledged']),
  updatedAt: timestamp,
  reply: activityDirectiveReplySchema.optional(),
});
export type ActivityDirective = z.infer<typeof activityDirectiveSchema>;
export const activityControlSchema = z.strictObject({
  revision: timestamp,
  state: z.enum(['working', 'stopped']),
  can_stop: z.literal(true).optional(),
  stop_id: z.uuid().optional(),
});
export type ActivityControl = z.infer<typeof activityControlSchema>;

/** Clients that natively support MCP Events live steering from Monitor. */
export function hostSupportsMcpEvents(
  host: AgentHost | null | undefined,
  agent?: string | null,
): boolean {
  if (host === 'ChatGPT') return true;
  if (host !== null && host !== undefined) return false;
  return typeof agent === 'string' && agent.toLowerCase().includes('chatgpt');
}

export function formatUnsupportedSteeringMessage(clientName: string): string {
  return `${clientName} doesn’t yet support messaging from our Monitor. Once they do, we’ll add this in! In the meantime, use ChatGPT to message from here.`;
}
export const activityStopScopeSchema = z.enum(['family', 'agent']);
export type ActivityStopScope = z.infer<typeof activityStopScopeSchema>;
export const activityControlMutationSchema = z.discriminatedUnion('action', [
  z.strictObject({
    chat: chatKeySchema,
    createdRevision: timestamp,
    action: z.literal('stop'),
    scope: activityStopScopeSchema.optional(),
  }),
  z.strictObject({
    chat: chatKeySchema,
    createdRevision: timestamp,
    action: z.literal('steer'),
    instruction: activityDirectiveInstructionSchema,
  }),
]);
export type ActivityControlMutation = z.infer<
  typeof activityControlMutationSchema
>;
// The top document's navigation response. Zero is an unavailable status.
export const responseStatusSchema = z.int().min(100).max(599);
export const pageStatusQuery = 'page_status';
const monitorImageObservationSchema = z.strictObject({
  response_status: responseStatusSchema.optional(),
  state: z.literal('image'),
  title: z.string().max(4096),
  url: z.string().max(8192),
  file: localFileReceiptSchema.extend({
    mime_type: z.literal('image/png'),
    size_bytes: z
      .int()
      .positive()
      .max(3 * 1024 * 1024),
  }),
});
export type MonitorImageObservation = z.infer<
  typeof monitorImageObservationSchema
>;

const imageOwnerProblems = [
  'offline',
  'removed',
  'uninstall-reported',
  'sign-in-required',
  'owner-unknown',
] as const;
export type MonitorImageOwnerProblem = (typeof imageOwnerProblems)[number];
export const monitorImageProblemSchema = z.object({
  imageError: z.enum(['missing', 'receipt-unavailable', ...imageOwnerProblems]),
});
export type MonitorImageProblem = z.infer<typeof monitorImageProblemSchema>;
export const monitorImageProblemStatus = {
  missing: 404,
  'receipt-unavailable': 404,
  offline: 503,
  removed: 403,
  'uninstall-reported': 403,
  'sign-in-required': 409,
  'owner-unknown': 503,
} as const satisfies Record<MonitorImageProblem['imageError'], number>;

const monitorImageProblemMessages: Record<
  MonitorImageProblem['imageError'],
  string
> = {
  missing: 'The screenshot is missing from the browser that saved it.',
  'receipt-unavailable': 'This screenshot is unavailable in task history.',
  offline: 'The browser that saved the screenshot is offline.',
  removed:
    'The browser that saved the screenshot was disconnected from Ventrilo.',
  'uninstall-reported':
    'The browser reported that the extension was uninstalled.',
  'sign-in-required': 'The browser that saved the screenshot needs to sign in.',
  'owner-unknown': 'The browser that saved the screenshot is no longer listed.',
};

export class MonitorImageUnavailable extends Error {
  readonly imageError: MonitorImageProblem['imageError'];

  constructor(imageError: MonitorImageProblem['imageError']) {
    super(monitorImageProblemMessages[imageError]);
    this.imageError = imageError;
  }
}

/**
 * Deliberate client-facing error message for Monitor/Bridge HTTP responses.
 * Unclassified Error instances fail closed to a generic fallback at the boundary.
 */
export class PublicMonitorError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PublicMonitorError';
  }
}

/** A status alone cannot tell whether the owning browser checked its files. */
export function readMonitorImageProblem(
  status: number,
  detail: string,
): MonitorImageProblem | null {
  if (!Object.values(monitorImageProblemStatus).some((code) => code === status))
    return null;
  let value: unknown;
  try {
    value = JSON.parse(detail);
  } catch {
    return null;
  }
  const parsed = monitorImageProblemSchema.safeParse(value);
  return parsed.success &&
    monitorImageProblemStatus[parsed.data.imageError] === status
    ? parsed.data
    : null;
}

export const monitorObservationSchema = z.discriminatedUnion('state', [
  monitorImageObservationSchema,
  z.strictObject({
    state: z.literal('unavailable'),
    title: z.string().max(4096),
    url: z.string().max(8192),
    reason: z.string().min(1).max(512),
  }),
]);
export type MonitorObservation = z.infer<typeof monitorObservationSchema>;
/**
 * How long a recorded step, its screenshot index, a file record or an idle
 * browser installation is kept. Product behavior, stated in the privacy policy.
 */
export const retentionMs = 30 * 24 * 60 * 60 * 1000;

/** Erases everything the account holds; answered once, then nothing remains. */
export const browserDataDeletePath = '/monitor/delete-data';
/** Confirms successful browser-data erasure to connected browsers and viewers. */
export const accountDeletedCloseCode = 4003;
export const browserRemovedCloseCode = 4005;
export const browserDataDeletedSchema = z.object({
  deleted: z.literal(true),
});
export const monitorLiveGenerationQuery = 'generation';
// A retry before the first ready frame may join, but never create, an account
// store.
export const monitorLiveExistingGeneration = 'existing';
export const monitorRequestGenerationQuery = 'viewer_generation';
export const monitorLiveReadySchema = z.object({
  type: z.literal('ready'),
  generation: z.uuid(),
});
export const monitorStaleViewerCloseCode = 4004;
export const monitorStaleViewerSchema = z.object({
  stale: z.literal(true),
});

export class MonitorStaleViewerError extends Error {
  constructor(
    message = 'This monitor session ended. Reload the page to continue.',
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** Detect an HTTP 410 stale-viewer response without scraping error text. */
export function readMonitorStaleViewer(
  status: number,
  detail: string,
): boolean {
  if (status !== 410) return false;
  let value: unknown;
  try {
    value = JSON.parse(detail);
  } catch {
    return false;
  }
  return monitorStaleViewerSchema.safeParse(value).success;
}

export const monitorAcknowledgementSchema = z.object({
  accepted: z.literal(true),
});

// Additive query metadata leaves the strict upload body readable on rollback.
export const captureReasonQuery = 'capture_reason';
export const captureReasonSchema = z.enum([
  'queue',
  'privacy',
  'target',
  'no-page',
  'capture',
  'storage',
  'stopped',
]);
export type CaptureReason = z.infer<typeof captureReasonSchema>;
export const captureUploadSchema = z.strictObject({
  request: z.uuid(),
  policy_revision: z.int().nonnegative(),
  observation: monitorObservationSchema,
});
// A delayed upload can reach a rolled-back bridge with a strict body parser.
export function captureUpload(
  origin: string,
  input: z.infer<typeof captureUploadSchema>,
  reason?: CaptureReason,
): { url: URL; body: string } {
  const url = new URL('/monitor/capture', origin);
  const { observation } = input;
  if (observation.state === 'unavailable' && reason !== undefined)
    url.searchParams.set(captureReasonQuery, reason);
  if (
    observation.state !== 'image' ||
    observation.response_status === undefined
  )
    return { url, body: JSON.stringify(input) };
  const { response_status, ...image } = observation;
  url.searchParams.set('response_status', String(response_status));
  return { url, body: JSON.stringify({ ...input, observation: image }) };
}
/** Where a request acted: pictured coordinates in the view it consumed. */
export const monitorActionSchema = z.strictObject({
  view: z.uuid(),
  points: z
    .array(
      z.strictObject({
        x: z.number().nonnegative(),
        y: z.number().nonnegative(),
      }),
    )
    .min(1)
    .max(8),
  /**
   * First pictured point index whose input failed or did not complete. Equals
   * `points.length` when every pictured input was sent and a later non-pictured
   * step or post-action capture failed.
   */
  failedFrom: z.int().nonnegative().max(8).optional(),
});
export type MonitorAction = z.infer<typeof monitorActionSchema>;
/** The agent's optional words for one tab call, shown with its screenshots. */
export const stepCaptionSchema = z.strictObject({
  caption_title: z.string().trim().min(1).max(40).optional(),
  caption: z.string().trim().min(1).max(200).optional(),
});
/** The file an attachment step put into a page, as the agent supplied it. */
export const monitorAttachedFileSchema = z.strictObject({
  file_name: z.string().min(1).max(255),
  size_bytes: localFileReceiptSchema.shape.size_bytes,
  sha256: localFileReceiptSchema.shape.sha256,
});
export type MonitorAttachedFile = z.infer<typeof monitorAttachedFileSchema>;
export const historyEntrySchema = z.strictObject({
  id: z.uuid(),
  thread: chatKeySchema,
  browser: z.uuid(),
  operation: z.string().min(1).max(128),
  // The agent's optional words for the call that led to this image.
  caption_title: stepCaptionSchema.shape.caption_title.unwrap().nullable(),
  caption: stepCaptionSchema.shape.caption.unwrap().nullable(),
  // The file an attachment step used; null for every other step.
  attached_file: monitorAttachedFileSchema.nullable(),
  // How the request that led to this image ended, and where it acted.
  status: z.enum(['running', 'completed', 'failed', 'unknown']),
  action: monitorActionSchema.nullable(),
  // The action view this image supplied; null for a monitor-only capture.
  view: z.uuid().nullable(),
  observedAt: timestamp,
  response_status: responseStatusSchema.optional(),
  title: z.string().max(4096),
  url: z.string().max(8192),
  file_name: localFileReceiptSchema.shape.file_name.nullable(),
  sha256: localFileReceiptSchema.shape.sha256.nullable(),
  bytes: z
    .int()
    .positive()
    .max(3 * 1024 * 1024),
});
export type HistoryEntry = z.infer<typeof historyEntrySchema>;
export const historyPageSchema = z.strictObject({
  entries: z.array(historyEntrySchema).max(60),
  before: z.string().max(256).nullable(),
});
export type HistoryPage = z.infer<typeof historyPageSchema>;
// Unlike screenshot history, a call page belongs to exactly one selected agent.
export const callEntrySchema = z.object({
  id: z.uuid(),
  operation: historyEntrySchema.shape.operation,
  caption_title: historyEntrySchema.shape.caption_title,
  caption: historyEntrySchema.shape.caption,
  status: historyEntrySchema.shape.status,
  admittedAt: timestamp,
  capture: z.enum(['pending', 'writing', 'published', 'unavailable', 'failed']),
  // Future producers may add categories while this reader is still open.
  reason: captureReasonSchema.nullable().catch(null),
  receivedAt: timestamp.nullable(),
});
export type CallEntry = z.infer<typeof callEntrySchema>;
export const callPageSchema = z.object({
  calls: z.array(callEntrySchema).max(60),
  before: historyPageSchema.shape.before,
});
export type CallPage = z.infer<typeof callPageSchema>;
export const monitorChatSchema = z.strictObject({
  id: chatKeySchema,
  task: savedTaskSchema,
  report: activityReportSchema.nullable(),
  control: activityControlSchema.optional(),
  directive: activityDirectiveSchema.optional(),
  mcpEventsSubscribed: z.boolean().optional(),
  agent: agentIdentitySchema.nullable(),
  host: monitorHostSchema,
  chat_url: storedChatUrlSchema,
  firstAt: timestamp,
  lastAt: timestamp,
  hidden: z.boolean(),
  pinned: z.boolean(),
  // Snapshot revision at insertion; stable across edits, distinct after deletion.
  createdRevision: timestamp,
  worker: z
    .strictObject({
      parent: chatKeySchema,
      root: chatKeySchema,
      parentAvailable: z.boolean(),
      rootAvailable: z.boolean(),
    })
    .optional(),
  runningRequests: timestamp.optional(),
  workerCount: timestamp.optional(),
  // The stream whose request supplied `activity`; a root's may be a worker's.
  activityThread: chatKeySchema.optional(),
  activity: z
    .strictObject({
      browser: z.uuid().nullable(),
      operation: z.string().max(128),
      state: z.enum(['running', 'completed', 'failed', 'unknown']),
      // Where this request acts, known from the moment it starts.
      action: monitorActionSchema.nullable(),
      at: timestamp,
    })
    .nullable(),
  // Latest validated Chrome browser and tab this exact stream controlled.
  focusTarget: z
    .strictObject({
      browser: z.uuid(),
      tab: z.int().nonnegative(),
    })
    .nullable()
    .optional(),
  latestImage: historyEntrySchema.nullable(),
  issue: z
    .strictObject({
      kind: z.enum(['capture', 'storage']),
      message: z.string().min(1).max(2000),
    })
    .nullable(),
});
export type MonitorChat = z.infer<typeof monitorChatSchema>;
export const monitorChatDetailSchema = z.strictObject({
  chat: monitorChatSchema,
  tasksEpoch: timestamp,
});
export type MonitorChatDetail = z.infer<typeof monitorChatDetailSchema>;
export const browserPlatformSchema = z.enum(['mac', 'win', 'linux', 'cros']);
export type BrowserPlatform = z.infer<typeof browserPlatformSchema>;
export const browserProfileEmailSchema = z.email().max(254).toLowerCase();
export const browserDefaultNameSchema = z.string().min(1).max(267);
export const browserNicknameLimit = 48;
export const browserNicknameSchema = z
  .string()
  .trim()
  .min(1)
  .max(browserNicknameLimit)
  .refine(
    (value) => !/[\p{Cc}\p{Bidi_Control}]/u.test(value),
    'Use a name without control characters.',
  );
const browserNamingSchema = z.strictObject({
  nickname: browserNicknameSchema.nullable(),
  defaultName: browserDefaultNameSchema.optional(),
  platform: browserPlatformSchema.nullable(),
  revision: z.uuid(),
});
export const identifyBrowserRequestSchema = z.strictObject({
  type: z.literal('identify-browser'),
});
const browserFilesRequest = z.strictObject({
  type: z.literal('browser-files'),
  generation: z.uuid(),
});
const browserFilesRequestSchema = z.discriminatedUnion('action', [
  browserFilesRequest.extend({ action: z.enum(['read', 'clear']) }),
  browserFilesRequest.extend({
    action: z.literal('set-limit'),
    limit_bytes: z.int().min(minLocalStorageLimitBytes),
  }),
]);
const browserFileUsageSchema = z.object({
  file_count: z.int().nonnegative(),
  size_bytes: z.int().nonnegative(),
  // Older installed extensions only report this account's file usage.
  limit_bytes: z.int().positive().optional(),
});
export type BrowserFileUsage = z.infer<typeof browserFileUsageSchema>;
export const browserFilesResultSchema = z.discriminatedUnion('status', [
  browserFileUsageSchema.extend({
    status: z.literal('ready'),
  }),
  z.object({ status: z.literal('insufficient-space') }),
  z.object({ status: z.literal('unavailable') }),
  z.object({ status: z.literal('failed') }),
]);
export type BrowserFilesResult = z.infer<typeof browserFilesResultSchema>;
export const focusTabTargetSchema = z.strictObject({
  browser: z.uuid(),
  generation: z.uuid(),
  thread: chatKeySchema,
  tab: z.int().nonnegative(),
});
export type FocusTabTarget = z.infer<typeof focusTabTargetSchema>;
export const focusTabResultSchema = z.strictObject({
  status: z.enum(['focused', 'missing', 'unavailable', 'failed']),
});
export type FocusTabResult = z.infer<typeof focusTabResultSchema>;
export const monitorCapabilitiesResultSchema = z.strictObject({
  browser: z.uuid(),
  focusTab: z.boolean(),
});
export type MonitorCapabilitiesResult = z.infer<
  typeof monitorCapabilitiesResultSchema
>;
export const browserPageRequestSchema = z.discriminatedUnion('type', [
  identifyBrowserRequestSchema,
  z.strictObject({ type: z.literal('monitor-capabilities') }),
  z.strictObject({
    type: z.literal('reconnect-browser'),
    action: z.enum(['check', 'start']),
  }),
  browserFilesRequestSchema,
  focusTabTargetSchema.extend({
    type: z.literal('focus-tab'),
  }),
  z.strictObject({ type: z.literal('extension-installed') }),
  z.strictObject({
    type: z.literal('watch-app-connection'),
    attempt: z.uuid(),
    accountStamp: z.hash('sha256'),
  }),
  z.strictObject({ type: z.literal('open-monitor') }),
  z.strictObject({
    type: z.literal('read-legacy-exclusions'),
    generation: z.uuid(),
  }),
  z.strictObject({
    type: z.literal('finish-legacy-exclusions'),
    generation: z.uuid(),
  }),
  z.strictObject({
    type: z.literal('connect-browser'),
    idToken: z.string().min(1).max(8192),
  }),
  z.strictObject({
    type: z.literal('connect-browser-session'),
    sessionStamp: z.hash('sha256'),
  }),
]);
export const browserConnectPath = '/connect-browser';
export const browserSetupMonitorPath = '/monitor/';
export const monitorAccountStampQuery = 'account_stamp';

export function browserSetupMonitorUrl(
  origin: string | URL,
  accountStamp: string,
): URL {
  const url = new URL(browserSetupMonitorPath, origin);
  url.searchParams.set(monitorAccountStampQuery, accountStamp);
  return url;
}

export const appConnectionPath = '/setup/app-connection';
export const appConnectionStatusPath = '/setup/app-connection/status';
export const appSetupGuidesPath = '/setup?view=apps';
export const browserEnrollmentPath = '/signin/browser';
export const browserEnrollmentStatusPath = '/monitor/browser-enrollment';
export const browserConnectResultSchema = z.strictObject({
  status: z.enum(['authorized', 'consent-required', 'failed', 'conflict']),
});
export type BrowserPageRequest = z.infer<typeof browserPageRequestSchema>;
export const extensionInstalledResultSchema = z.strictObject({
  installed: z.literal(true),
});
export const identifyBrowserResultSchema = z.strictObject({
  browser: z.uuid(),
});
export const browserProtocolMismatchSchema = z.strictObject({
  reportedProtocol: z.string().regex(/^[1-9][0-9]{0,7}$/u),
  requiredProtocol: z.string().regex(/^[1-9][0-9]{0,7}$/u),
  extensionVersion: z
    .string()
    .max(32)
    .regex(/^\d+\.\d+\.\d+(?:\.\d+)?$/u),
  attemptedAt: timestamp,
});
export const monitorBrowserSchema = z.strictObject({
  id: z.uuid(),
  version: z.string().max(32),
  online: z.boolean(),
  lastSeen: timestamp,
  protocolMismatch: browserProtocolMismatchSchema.optional(),
  naming: browserNamingSchema,
  access: z.strictObject({
    state: z.enum(['authorized', 'sign-in-required', 'removed']),
    revision: z.uuid(),
    removalReason: z.literal('uninstall-reported').optional(),
  }),
});
export type MonitorBrowser = z.infer<typeof monitorBrowserSchema>;

export function monitorImageOwnerProblem(
  browser: Pick<MonitorBrowser, 'access' | 'online'> | undefined,
): MonitorImageOwnerProblem | null {
  if (browser === undefined) return 'owner-unknown';
  if (browser.access.state === 'removed')
    return browser.access.removalReason ?? 'removed';
  if (browser.access.state === 'sign-in-required') return 'sign-in-required';
  return browser.online ? null : 'offline';
}

export const browserRenamePath = '/monitor/browser-name';
export const browserRenameSchema = z.strictObject({
  browser: z.uuid(),
  nickname: browserNamingSchema.shape.nickname,
  revision: browserNamingSchema.shape.revision,
});
export type BrowserRename = z.infer<typeof browserRenameSchema>;
export const browserRenameResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('saved'), browser: monitorBrowserSchema }),
  z.strictObject({
    status: z.literal('conflict'),
    browser: monitorBrowserSchema,
  }),
  z.strictObject({ status: z.literal('missing') }),
]);
export type BrowserRenameResult = z.infer<typeof browserRenameResultSchema>;
export const browserRemovePath = '/monitor/browser-remove';
export const browserMetadataQuery = 'browser_metadata';
export const browserMetadataVersion = '2';
export const browserUninstallPath = '/monitor/browser-uninstall';
export const browserRemoveSchema = z.strictObject({
  browser: z.uuid(),
  revision: z.uuid(),
});
export type BrowserRemove = z.infer<typeof browserRemoveSchema>;
export const browserRemoveResultSchema = z.strictObject({
  status: z.enum(['removed', 'conflict', 'missing']),
});
export type BrowserRemoveResult = z.infer<typeof browserRemoveResultSchema>;
export const monitorUsageSchema = z.strictObject({
  images: z.int().nonnegative(),
  bytes: z.int().nonnegative(),
  chats: z.int().nonnegative(),
});
export const monitorSnapshotSchema = z.strictObject({
  appConnectionsRevision: z.uuid().nullable().optional(),
  generation: z.uuid().optional(),
  tasksEpoch: timestamp,
  chats: z.array(monitorChatSchema).max(200),
  before: z.string().max(256).nullable(),
  browsers: z.array(monitorBrowserSchema).max(128),
  usage: monitorUsageSchema,
  eventSubscribers: timestamp.optional(),
});
export type MonitorSnapshot = z.infer<typeof monitorSnapshotSchema>;
export const monitorTranscribePath = '/monitor/transcribe';
export const monitorTranscribeAuthorizePath = '/monitor/transcribe-authorize';
export const monitorTranscribeResultSchema = z.strictObject({
  text: z.string().max(2000),
  provider: z.enum(['cloudflare-whisper']),
});
export type MonitorTranscribeResult = z.infer<
  typeof monitorTranscribeResultSchema
>;

function isBlockedIpv4(
  octets: readonly [number, number, number, number],
): boolean {
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function parseIpv4Quad(
  host: string,
): readonly [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    nums.push(value);
  }
  const [a, b, c, d] = nums;
  if (a === undefined || b === undefined || c === undefined || d === undefined)
    return null;
  return [a, b, c, d];
}

function expandIpv6Hextets(raw: string): readonly number[] | null {
  let address = raw;
  const lastColon = address.lastIndexOf(':');
  if (lastColon !== -1 && address.slice(lastColon + 1).includes('.')) {
    const quad = parseIpv4Quad(address.slice(lastColon + 1));
    if (quad === null) return null;
    const hi = ((quad[0] << 8) | quad[1]).toString(16);
    const lo = ((quad[2] << 8) | quad[3]).toString(16);
    address = `${address.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (side === '') return [];
    const groups = side.split(':');
    const out: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/iu.test(group)) return null;
      out.push(Number.parseInt(group, 16));
    }
    return out;
  };
  const left = parseSide(halves[0] ?? '');
  const right = halves.length === 2 ? parseSide(halves[1] ?? '') : [];
  if (left === null || right === null) return null;
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6(raw: string): boolean {
  const hextets = expandIpv6Hextets(raw);
  if (hextets?.length !== 8) return true;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets;
  if (
    h0 === undefined ||
    h1 === undefined ||
    h2 === undefined ||
    h3 === undefined ||
    h4 === undefined ||
    h5 === undefined ||
    h6 === undefined ||
    h7 === undefined
  )
    return true;
  // Unspecified ::, loopback ::1, IPv4-compatible ::a.b.c.d, IPv4-mapped ::ffff:a.b.c.d
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0) {
    if (h5 === 0) return true;
    if (h5 === 0xffff) {
      return isBlockedIpv4([h6 >> 8, h6 & 0xff, h7 >> 8, h7 & 0xff]);
    }
  }
  // NAT64 well-known prefix 64:ff9b::/96 or 64:ff9b:1::/48
  if (h0 === 0x0064 && h1 === 0xff9b) return true;
  // Discard-only 100::/64
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
  // Teredo 2001:0000::/32, Documentation 2001:db8::/32, 6to4 2002::/16
  if (h0 === 0x2001 && (h1 === 0 || h1 === 0x0db8)) return true;
  if (h0 === 0x2002) return true;
  // Unique local fc00::/7, link-local fe80::/10, site-local fec0::/10, multicast ff00::/8
  if ((h0 & 0xfe00) === 0xfc00) return true;
  if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true;
  if ((h0 & 0xff00) === 0xff00) return true;
  return false;
}

const blockedWebhookSuffixes = [
  '.localhost',
  '.local',
  '.internal',
  '.arpa',
  '.lan',
  '.localdomain',
];

/**
 * Validates that an MCP Event webhook callback URL targets a public HTTPS
 * endpoint on port 443 without credentials, private/reserved IPs, or self-origin.
 */
export function assertSafeWebhookUrl(
  rawUrl: string,
  ownOrigin?: string,
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (cause) {
    throw new Error('Webhook delivery.url must be a valid https: URL.', {
      cause,
    });
  }
  if (parsed.protocol !== 'https:')
    throw new Error('Webhook delivery.url must use https:.');
  if (parsed.username !== '' || parsed.password !== '')
    throw new Error('Webhook delivery.url must not contain credentials.');
  if (parsed.port !== '')
    throw new Error('Webhook delivery.url must use the standard HTTPS port.');
  const host = parsed.hostname.toLowerCase().replace(/\.+$/u, '');
  if (host === '') throw new Error('Webhook delivery.url must have a host.');
  if (ownOrigin !== undefined) {
    const ownHost = new URL(ownOrigin).hostname
      .toLowerCase()
      .replace(/\.+$/u, '');
    if (host === ownHost)
      throw new Error('Webhook delivery.url cannot target this server.');
  }
  if (host.startsWith('[') && host.endsWith(']')) {
    if (isBlockedIpv6(host.slice(1, -1)))
      throw new Error('Webhook delivery.url cannot target a private address.');
    return parsed.href;
  }
  const ipv4 = parseIpv4Quad(host);
  if (ipv4 !== null) {
    if (isBlockedIpv4(ipv4))
      throw new Error('Webhook delivery.url cannot target a private address.');
    return parsed.href;
  }
  if (
    host === 'localhost' ||
    !host.includes('.') ||
    blockedWebhookSuffixes.some((suffix) => host.endsWith(suffix))
  ) {
    throw new Error('Webhook delivery.url must target a public hostname.');
  }
  return parsed.href;
}

export const mcpEventName = 'ventrilo.monitor.directive';
export const mcpEventSubscriptionIdSchema = z
  .string()
  .regex(/^sub_[A-Za-z0-9_-]{4,64}$/u);
const safeWebhookUrlSchema = z
  .url()
  .max(2048)
  .refine((value) => {
    try {
      assertSafeWebhookUrl(value);
      return true;
    } catch {
      return false;
    }
  }, 'Webhook URL must target a public https: endpoint.');
export const mcpEventOwnerAppSchema = z.string().max(128);
export const mcpEventRosterMemberSchema = z.strictObject({
  index: z.int().nonnegative(),
  label: z.string().min(1).max(32).optional(),
  thread: chatKeySchema,
  role: z.enum(['main', 'subagent']),
  task: z.string().max(1361),
  status: z.enum(['working', 'needs_help', 'done', 'stopped']),
});
export type McpEventRosterMember = z.infer<typeof mcpEventRosterMemberSchema>;
export const mcpEventDirectiveDataSchema = z.strictObject({
  directive_id: z.uuid(),
  target_thread: chatKeySchema,
  target_role: z.enum(['main', 'subagent']),
  target_index: z.int().nonnegative(),
  target_task: z.string().max(1361),
  root_thread: chatKeySchema,
  instruction: activityDirectiveInstructionSchema,
  source: z.literal('user_via_monitor'),
  roster: z.array(mcpEventRosterMemberSchema).max(64),
});
export type McpEventDirectiveData = z.infer<typeof mcpEventDirectiveDataSchema>;
export const mcpEventOccurrenceSchema = z.strictObject({
  eventId: z.string().min(1).max(128),
  name: z.literal(mcpEventName),
  timestamp: z.string().min(1).max(64),
  data: mcpEventDirectiveDataSchema,
  cursor: z.string().min(1).max(64),
});
export type McpEventOccurrence = z.infer<typeof mcpEventOccurrenceSchema>;
export const mcpEventSubscriptionRecordSchema = z.strictObject({
  id: mcpEventSubscriptionIdSchema,
  event_name: z.literal(mcpEventName),
  activity_key: chatKeySchema.nullable(),
  owner_app: mcpEventOwnerAppSchema,
  url: safeWebhookUrlSchema,
  secret: z.string().min(8).max(256),
  refresh_before: timestamp,
});
export type McpEventSubscriptionRecord = z.infer<
  typeof mcpEventSubscriptionRecordSchema
>;
export const mcpEventRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('subscribe'),
    id: mcpEventSubscriptionIdSchema,
    name: z.literal(mcpEventName),
    activity_key: chatKeySchema.nullable(),
    owner_app: mcpEventOwnerAppSchema.optional(),
    url: safeWebhookUrlSchema,
    secret: z.string().min(8).max(256),
    ttl_ms: z
      .int()
      .positive()
      .max(7 * 24 * 60 * 60 * 1000)
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('unsubscribe'),
    id: mcpEventSubscriptionIdSchema,
    owner_app: mcpEventOwnerAppSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('poll'),
    name: z.literal(mcpEventName),
    activity_key: chatKeySchema.nullable(),
    owner_app: mcpEventOwnerAppSchema.optional(),
    cursor: z
      .string()
      .regex(/^\d{1,16}$/u)
      .nullable(),
  }),
]);
export type McpEventRequest = z.infer<typeof mcpEventRequestSchema>;
export const mcpEventSubscribeResultSchema = z.strictObject({
  id: z.string().min(1).max(128),
  subscriptionId: z.string().min(1).max(128),
  refreshBefore: z.string().min(1).max(64),
  cursor: z.string().max(64).nullable(),
  truncated: z.boolean(),
});
export type McpEventSubscribeResult = z.infer<
  typeof mcpEventSubscribeResultSchema
>;
export const mcpEventPollResultSchema = z.strictObject({
  events: z.array(mcpEventOccurrenceSchema).max(50),
  nextCursor: z.string().max(64).nullable(),
  truncated: z.boolean(),
});
export type McpEventPollResult = z.infer<typeof mcpEventPollResultSchema>;
export const forwardDirectiveSchema = z.strictObject({
  thread: chatKeySchema,
  instruction: activityDirectiveInstructionSchema,
});
export type ForwardDirective = z.infer<typeof forwardDirectiveSchema>;
export const visibilitySchema = z.strictObject({
  chat: chatKeySchema,
  hidden: z.boolean(),
});
export const pinSchema = z.strictObject({
  chat: chatKeySchema,
  pinned: z.boolean(),
});
export const deleteChatSchema = z.strictObject({
  chat: chatKeySchema,
  createdRevision: timestamp,
});
export const browserSeenSchema = z.strictObject({
  thread: chatKeySchema,
  ...stepCaptionSchema.shape,
});
export type BrowserSeen = z.infer<typeof browserSeenSchema>;
export const chatLinkSchema = z.strictObject({
  chat: chatKeySchema,
  chat_url: chatUrlSchema.nullable(),
});

// Tolerate additive handshake fields from newer Workers without triggering 4008 disconnects.
export const connectorReadySchema = z.object({
  type: z.literal('connector_ready'),
  token: z.uuid(),
  account: z.string().min(1).max(128),
  generation: z.uuid(),
  routingToken: z.string().min(1).max(256).optional(),
  uninstallRoutingToken: z.string().min(1).max(256).optional(),
});
export type ConnectorReady = z.infer<typeof connectorReadySchema>;

const trackingIdentity = {
  native: z
    .string()
    .regex(/^(codex|chatgpt):[a-f0-9]{32}$/u)
    .nullable(),
};
/** Correlation only. Native keys are already account/source scoped by MCP. */
export const trackingRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('begin_file'),
    session_id: z.uuid(),
    activity: chatKeySchema.nullable(),
    request: z.uuid(),
    // Persisted operation names are independent of the public MCP catalog.
    operation: z.enum(['receive_file', 'receive_file_bytes']),
    control_revision: timestamp.optional(),
  }),
  z.strictObject({
    kind: z.literal('finish_file'),
    session_id: z.uuid(),
    thread: chatKeySchema,
    request: z.uuid(),
    status: z.enum(['completed', 'failed', 'unknown']),
  }),
  z
    .strictObject({
      kind: z.literal('update'),
      session_id: z.uuid(),
      activity: chatKeySchema,
      task: activityTaskSchema.optional(),
      report: activityReportSchema.optional(),
      chat_url: chatUrlSchema.optional(),
      stop_id: z.uuid().optional(),
      directive_id: z.uuid().optional(),
      directive_reply: activityDirectiveReplySchema.optional(),
      forward_directives: z
        .array(forwardDirectiveSchema)
        .min(1)
        .max(16)
        .optional(),
      usage_client: agentHostSchema.optional(),
    })
    .refine(
      ({ task, report, chat_url, directive_id, forward_directives }) =>
        task !== undefined ||
        report !== undefined ||
        chat_url !== undefined ||
        directive_id !== undefined ||
        forward_directives !== undefined,
      'Provide a task, report, chat_url, directive_id, or forward_directives to update.',
    )
    .refine(
      ({
        task,
        report,
        chat_url,
        stop_id,
        directive_id,
        directive_reply,
        forward_directives,
      }) =>
        report?.state === 'stopped'
          ? stop_id !== undefined &&
            task === undefined &&
            chat_url === undefined &&
            directive_id === undefined &&
            directive_reply === undefined &&
            forward_directives === undefined
          : stop_id === undefined,
      'A Stop acknowledgment requires the exact stop_id and cannot edit the task or chat_url.',
    )
    .refine(
      ({ directive_id, directive_reply }) =>
        directive_reply === undefined || directive_id !== undefined,
      'A directive_reply requires directive_id.',
    ),
  z.strictObject({
    kind: z.literal('connect'),
    activity: chatKeySchema,
    parent_activity: chatKeySchema.optional(),
    task: activityTaskSchema,
    agent: agentIdentitySchema,
    chat_url: chatUrlSchema.nullable(),
    usage_client: agentHostSchema.optional(),
    ...trackingIdentity,
  }),
  z.strictObject({
    kind: z.literal('resolve'),
    activity: chatKeySchema.nullable(),
    delegated_activity: chatKeySchema.optional(),
    ...trackingIdentity,
  }),
  z.strictObject({
    kind: z.literal('recover'),
    activity: chatKeySchema,
    activity_id: z.uuid(),
    ...trackingIdentity,
  }),
]);
export type TrackingRequest = z.infer<typeof trackingRequestSchema>;
export interface CompletedTaskUsage {
  readonly client: string | null;
  readonly outcome: 'completed' | 'halted' | 'stopped' | 'failed';
  readonly durationMs: number;
  readonly app?: AppUsageIdentity;
}
export const trackingResultSchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('linked'),
    native: z
      .string()
      .regex(/^(codex|chatgpt):[a-f0-9]{32}$/u)
      .nullable(),
    thread: chatKeySchema,
    session_id: z.uuid(),
    parent_thread: chatKeySchema.optional(),
    root_thread: chatKeySchema.optional(),
    root_available: z.boolean().optional(),
    delegated_progress: z
      .strictObject({
        status: activityStatusSchema,
        retained_requests: timestamp,
        latest_request: z
          .strictObject({
            operation: historyEntrySchema.shape.operation,
            status: historyEntrySchema.shape.status,
            at: timestamp,
          })
          .nullable(),
      })
      .optional(),
    task: savedTaskSchema.optional(),
    report: activityReportSchema.nullable().optional(),
    control: activityControlSchema.optional(),
    activity_id: z.uuid().optional(),
    agent_index: z.int().nonnegative().optional(),
    agent_label: z.string().min(1).max(32).optional(),
    roster: z.array(mcpEventRosterMemberSchema).max(64).optional(),
  }),
  z.strictObject({
    state: z.literal('rejected'),
    code: z
      .enum([
        'activity-ambiguous',
        'activity-unavailable',
        'tracking-unavailable',
        'activity-stopped',
        'activity-control-changed',
      ])
      .optional(),
    message: z.string(),
    control: activityControlSchema.optional(),
  }),
]);
export type TrackingResult = z.infer<typeof trackingResultSchema>;
export const trackingRecovery =
  'Use the exact activity_id from this chat for your task or worker.';
