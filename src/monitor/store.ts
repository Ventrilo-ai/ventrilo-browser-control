import {
  emptyPageExclusions,
  storedPageExclusionPolicySchema,
  type PageExclusionPolicy,
} from './page-exclusions.ts';
import type { SqlStorageValue } from '@cloudflare/workers-types/index.ts';
import { z } from 'zod';
import {
  appUsageSchema,
  type AppUsageIdentity,
  trackingRequestSchema,
  trackingRecovery,
  type CompletedTaskUsage,
  type TrackingRequest,
  type TrackingResult,
  activityReportSchema,
  activityControlMutationSchema,
  activityDirectiveSchema,
  type ActivityControl,
  type ActivityDirective,
  type ActivityReport,
  activityNoteSchema,
  callEntrySchema,
  type CaptureReason,
  type CallPage,
  chatKeySchema,
  browserSeenSchema,
  agentHost,
  agentIdentitySchema,
  refineAgentHost,
  type AgentHost,
  chatLinkSchema,
  pinSchema,
  storedChatUrlSchema,
  automaticChatUrl,
  type BrowserSeen,
  historyEntrySchema,
  historyPageSchema,
  monitorActionSchema,
  monitorAttachedFileSchema,
  browserNicknameSchema,
  browserPlatformSchema,
  browserProfileEmailSchema,
  browserProtocolMismatchSchema,
  browserDefaultNameSchema,
  browserRemoveSchema,
  browserRenameSchema,
  monitorChatSchema,
  monitorObservationSchema,
  monitorSnapshotSchema,
  mcpEventName,
  mcpEventDirectiveDataSchema,
  mcpEventOccurrenceSchema,
  mcpEventPollResultSchema,
  mcpEventSubscribeResultSchema,
  mcpEventSubscriptionRecordSchema,
  type McpEventOccurrence,
  type McpEventPollResult,
  type McpEventRosterMember,
  type McpEventSubscribeResult,
  type McpEventSubscriptionRecord,
  PublicMonitorError,
  type HistoryEntry,
  type HistoryPage,
  type MonitorAction,
  type MonitorAttachedFile,
  type MonitorBrowser,
  type BrowserPlatform,
  type BrowserRemoveResult,
  type BrowserRenameResult,
  type MonitorChat,
  type MonitorObservation,
  type MonitorImageObservation,
  type MonitorSnapshot,
} from './contracts.ts';

// Per-account SQLite retention caps; oldest completed rows are FIFO-evicted.
const maxMonitorTasks = 5_000;
const maxMonitorRequests = 20_000;
const maxDeletedRequests = 20_000;

// Parsing drops the row's other columns, so results carry only these.
const sessionRowSchema = z.object({
  session_id: z.uuid(),
  thread: chatKeySchema,
  native: z.string().nullable(),
  retired_native: z.string().nullable(),
  shared: z.union([z.literal(0), z.literal(1)]),
});

type StoreTrackingResult = TrackingResult & {
  readonly analyticsRoot?: {
    readonly thread: string;
    readonly revision: number;
  };
};

const activityRowSchema = z.object({
  activity: chatKeySchema,
  session_id: z.uuid(),
  thread: chatKeySchema,
});
const delegatedUnavailable: TrackingResult = {
  state: 'rejected',
  code: 'activity-unavailable',
  message: 'Delegated progress is unavailable. Check the worker in Monitor.',
};
const maxWorkerDepth = 16;
const workerRowSchema = z.object({
  thread: chatKeySchema,
  parent: chatKeySchema,
  root: chatKeySchema,
  parent_revision: z.int().nonnegative(),
  root_revision: z.int().nonnegative(),
  depth: z.int().min(1).max(maxWorkerDepth),
});
const workerLimit = 256;

interface MonitorSql {
  exec(query: string, ...bindings: SqlStorageValue[]): { toArray(): unknown[] };
}
interface MonitorStorage {
  readonly sql: MonitorSql;
  transactionSync<T>(closure: () => T): T;
}

const browserChatScope = `(controller = ? OR EXISTS (
  SELECT 1 FROM cloud_monitor_v1_requests AS browser_request
  WHERE (browser_request.chat = cloud_monitor_v1_chats.id OR browser_request.chat IN (
    SELECT worker.thread FROM cloud_monitor_v1_workers AS worker
    WHERE worker.root = cloud_monitor_v1_chats.id AND worker.root_revision = cloud_monitor_v1_chats.created_revision
  )) AND browser_request.browser = ?
))`;
// The same projection keeps old Workers compatible and preserves edits they make during rollback.
function legacyLabelSql(source: '?' | 'description'): string {
  // 80 SQLite codepoints fit the former 160 UTF-16 code-unit limit.
  return `CASE substr(${source}, 1, 80)
    WHEN '' THEN 'Browser task' ELSE substr(${source}, 1, 80) END`;
}
const savedTaskExpression = `CASE
  WHEN description IS NULL THEN label
  WHEN label = description OR label = (${legacyLabelSql('description')}) THEN description
  ELSE label || char(10) || description END`;
const sessionWithoutTask = `NOT EXISTS (
  SELECT 1 FROM cloud_monitor_v1_activities AS activity
  JOIN cloud_monitor_v1_chats AS chat ON chat.id = activity.thread
  WHERE activity.session_id = cloud_monitor_v1_sessions.session_id
)`;
const integer = z.int().nonnegative();
interface TaskStopState {
  readonly id: string | null;
  readonly revision: number | null;
  readonly pending_id: string | null;
}
const chatStopRow = z.object({
  family_id: z.uuid().nullable(),
  family_revision: integer.nullable(),
  pending_id: z.uuid().nullable(),
  agent_stop_id: z.uuid().nullable(),
  agent_stop_revision: integer.nullable(),
});
function effectiveStop(
  row: z.infer<typeof chatStopRow> | undefined,
): TaskStopState | undefined {
  if (row === undefined) return undefined;
  const hasFamily = row.family_id !== null || row.family_revision !== null;
  const hasAgent =
    row.agent_stop_id !== null || row.agent_stop_revision !== null;
  if (!hasFamily && !hasAgent && row.pending_id === null) return undefined;
  if (!hasAgent)
    return {
      id: row.family_id,
      revision: row.family_revision,
      pending_id: row.pending_id,
    };
  if (!hasFamily)
    return {
      id: row.agent_stop_id,
      revision: row.agent_stop_revision,
      pending_id: row.pending_id,
    };
  const familyRev = row.family_revision ?? -1;
  const agentRev = row.agent_stop_revision ?? -1;
  const revision = Math.max(familyRev, agentRev);
  return {
    id:
      agentRev >= familyRev
        ? (row.agent_stop_id ?? row.family_id)
        : (row.family_id ?? row.agent_stop_id),
    revision: revision >= 0 ? revision : null,
    pending_id: row.pending_id,
  };
}
// A legacy agent pause reads as a stopped report that keeps the agent's note.
const savedReportSchema = z.union([
  activityReportSchema,
  z
    .strictObject({ state: z.literal('paused'), note: activityNoteSchema })
    .transform(({ note }) => ({ state: 'stopped' as const, note })),
]);
function storedReport(row: {
  readonly activity_report: ActivityReport | null;
  readonly done_note: string | null;
}): ActivityReport | null {
  if (
    row.activity_report?.state === 'done' &&
    row.done_note != null &&
    !('note' in row.activity_report)
  )
    return { state: 'done', note: row.done_note };
  return row.activity_report;
}
interface ActivityControlState {
  readonly root: string;
  readonly rootRevision: number;
  readonly createdRevision: number;
  readonly stop: TaskStopState | undefined;
  readonly report: ActivityReport | null;
  readonly directive: ActivityDirective | undefined;
}
type ActivityRejection = Extract<TrackingResult, { state: 'rejected' }>;
const nullableText = z.string().nullable();
const steerRowFields = {
  steer_id: z.uuid().nullable().optional().default(null),
  steer_text: nullableText.optional().default(null),
  steer_state: z
    .enum(['pending', 'delivered', 'acknowledged'])
    .nullable()
    .optional()
    .default(null),
  steer_at: integer.nullable().optional().default(null),
  steer_reply: nullableText.optional().default(null),
};

function storedDirective(row: {
  readonly steer_id: string | null;
  readonly steer_text: string | null;
  readonly steer_state: 'pending' | 'delivered' | 'acknowledged' | null;
  readonly steer_at: number | null;
  readonly steer_reply: string | null;
}): ActivityDirective | undefined {
  if (
    row.steer_id === null ||
    row.steer_text === null ||
    row.steer_state === null ||
    row.steer_at === null
  )
    return undefined;
  const parsed = activityDirectiveSchema.safeParse({
    id: row.steer_id,
    instruction: row.steer_text,
    state: row.steer_state,
    updatedAt: row.steer_at,
    ...(row.steer_reply === null ? {} : { reply: row.steer_reply }),
  });
  return parsed.success ? parsed.data : undefined;
}
const requestRowSchema = z.object({
  seq: integer,
  id: z.uuid(),
  chat: chatKeySchema,
  browser: z.uuid().nullable(),
  operation: z.string().min(1).max(128),
  at: integer,
  status: z.enum(['running', 'completed', 'failed', 'unknown']),
  capture_state: callEntrySchema.shape.capture,
  tab: integer.nullable(),
});
type StoredRequest = z.infer<typeof requestRowSchema>;
const chatLinkRowSchema = z.object({
  chat_url: storedChatUrlSchema,
  chat_link_edited: z.union([z.literal(0), z.literal(1)]),
});
function mergeAutomaticChatUrl(
  saved: z.infer<typeof chatLinkRowSchema>,
  incoming: string | null,
): string | null {
  return saved.chat_link_edited === 1
    ? saved.chat_url
    : (automaticChatUrl(saved.chat_url) ??
        automaticChatUrl(incoming) ??
        saved.chat_url);
}
const taskUsageRowSchema = z.object({
  agent_name: nullableText,
  activity_report: z
    .string()
    .transform(parseJson)
    .pipe(savedReportSchema)
    .nullable(),
  done_note: nullableText.optional().default(null),
  usage_client: nullableText,
  run_started_at: integer.nullable(),
  // Monitor can finish a run after its originating token is gone.
  usage_app: z
    .string()
    .nullable()
    .transform((stored) => {
      if (stored === null) return undefined;
      try {
        return z
          .object({ app: appUsageSchema, runStartedAt: integer })
          .safeParse(parseJson(stored)).data;
      } catch {
        // A future or unavailable analytics payload does not affect the task.
        return undefined;
      }
    }),
});

/** Preserve unrecognized future host strings across Worker rollbacks; allow upgrading legacy `'other'`. */
function nextStoredHost(
  stored: string | null | undefined,
  incoming: AgentHost | null,
): string | null {
  const current = stored ?? null;
  if (incoming === null) return current;
  if (current !== null && current !== 'other' && agentHost(current) === null)
    return current;
  return refineAgentHost(agentHost(current), incoming);
}

function completedTaskUsage(
  row: z.infer<typeof taskUsageRowSchema>,
  outcome: CompletedTaskUsage['outcome'],
  now: number,
  clientOverride?: string,
): CompletedTaskUsage | null {
  if (
    row.agent_name === null ||
    row.run_started_at === null ||
    (row.activity_report !== null && row.activity_report.state !== 'working')
  )
    return null;
  return {
    client: clientOverride ?? row.usage_client,
    outcome,
    durationMs: Math.max(0, Math.round(now - row.run_started_at)),
    ...(row.usage_app?.runStartedAt === row.run_started_at
      ? { app: row.usage_app.app }
      : {}),
  };
}

const chatRowSchema = chatLinkRowSchema.extend({
  id: chatKeySchema,
  saved_task: monitorChatSchema.shape.task,
  activity_report: z
    .string()
    .transform(parseJson)
    .pipe(savedReportSchema)
    .nullable(),
  done_note: nullableText.optional().default(null),
  agent_name: nullableText,
  usage_client: nullableText,
  first_at: integer,
  last_at: integer,
  hidden: z.union([z.literal(0), z.literal(1)]),
  pinned: z.union([z.literal(0), z.literal(1)]),
  created_revision: integer,
  latest_image: z.uuid().nullable(),
  issue: nullableText,
  issue_kind: z.enum(['capture', 'storage', 'control']).nullable(),
  ...steerRowFields,
});
const savedActivityRowSchema = chatRowSchema.pick({
  saved_task: true,
  activity_report: true,
  done_note: true,
  agent_name: true,
  created_revision: true,
  steer_id: true,
  steer_text: true,
  steer_state: true,
  steer_at: true,
  steer_reply: true,
});
const activityControlRowSchema = savedActivityRowSchema.pick({
  activity_report: true,
  done_note: true,
  created_revision: true,
  steer_id: true,
  steer_text: true,
  steer_state: true,
  steer_at: true,
  steer_reply: true,
});
const browserRowSchema = z.object({
  id: z.uuid(),
  version: z.string().max(32),
  online: z.union([z.literal(0), z.literal(1)]),
  last_seen: integer,
  nickname: browserNicknameSchema.nullable(),
  platform: browserPlatformSchema.nullable(),
  default_name: browserDefaultNameSchema.nullable(),
  name_revision: z.uuid(),
});
const browserProtocolAttemptSchema = browserProtocolMismatchSchema.omit({
  requiredProtocol: true,
});
type BrowserProtocolAttempt = z.infer<typeof browserProtocolAttemptSchema>;

const browserGrantRowSchema = z.object({
  revision: z.uuid(),
  session_id: nullableText,
  expires_at: integer.nullable(),
  auth_after: integer,
  removal_reason: z.literal('uninstall-reported').nullable(),
});
interface BrowserGrantSession {
  readonly id: string;
  readonly expiresAt: number;
}
const nullableFailedFrom = monitorActionSchema.shape.failedFrom
  .unwrap()
  .nullable();
const imageRowSchema = z.object({
  id: z.uuid(),
  chat: chatKeySchema,
  browser: z.uuid(),
  operation: z.string().min(1).max(128),
  caption_title: historyEntrySchema.shape.caption_title,
  caption: historyEntrySchema.shape.caption,
  attached_file: nullableText,
  observed_at: integer,
  response_status: historyEntrySchema.shape.response_status.unwrap().nullable(),
  title: z.string().max(4096),
  url: z.string().max(8192),
  bytes: integer,
  file_name: historyEntrySchema.shape.file_name,
  sha256: historyEntrySchema.shape.sha256,
  seq: integer,
  status: z.enum(['running', 'completed', 'failed', 'unknown']).nullable(),
  action_view: z.uuid().nullable(),
  action_points: nullableText,
  action_failed_from: nullableFailedFrom,
  result_view: z.uuid().nullable(),
});
const actionRowSchema = z.object({
  view: z.uuid().nullable(),
  points: nullableText,
  failed_from: nullableFailedFrom,
});
// An image shares its request's sequence; the request row holds how it ended
// and the action row where it acted and which view its image supplied.
const imageRows = `SELECT image.*, request.status, request.caption_title,
  request.caption, request.attached_file, action.view AS action_view,
  action.points AS action_points, action.failed_from AS action_failed_from,
  action.result_view
  FROM cloud_monitor_v1_images AS image
  LEFT JOIN cloud_monitor_v1_requests AS request ON request.seq = image.seq
  LEFT JOIN cloud_monitor_v1_actions AS action ON action.request = request.id`;
export function focusTargetSql(scopedToBrowser: boolean): string {
  return `SELECT browser, tab FROM cloud_monitor_v1_requests
    WHERE chat = ? AND browser IS NOT NULL AND tab IS NOT NULL${scopedToBrowser ? ' AND browser = ?' : ''}
    ORDER BY seq DESC LIMIT 1`;
}
/** What a finished request left behind, for the tape. */
export interface RequestEffect {
  /** The action view its image result supplied, if any. */
  readonly view: string | null;
  /** False when it is known to have attempted no input. */
  readonly attempted: boolean;
  /** First point index whose input failed or did not complete, if known. */
  readonly failedFrom?: number | undefined;
  /**
   * False when the tab was not confirmed (e.g. missing/closed tab). Defaults to
   * `attempted` when an effect is passed without `keepTab`; omitting the effect
   * altogether defaults `keepTab` to `false`.
   */
  readonly keepTab?: boolean;
  /** The Chrome tab ID the request produced (such as open_link), if any. */
  readonly tab?: number | null;
}
const chatCursorSchema = z.object({
  at: integer,
  id: chatKeySchema,
  pinned: z.boolean(),
});
const historyCursorSchema = z.object({ seq: integer });
function historyCursor(before?: string): { seq: number } | null {
  return before === undefined
    ? null
    : historyCursorSchema.parse(parseJson(z.string().max(256).parse(before)));
}
const countSchema = z.object({ count: integer });

function parseJson(value: string): unknown {
  return JSON.parse(value);
}

function projectActivityControl(state: ActivityControlState): ActivityControl {
  const stopId = state.stop?.pending_id ?? undefined;
  const pendingDirective =
    state.directive?.state === 'pending' ? state.directive : undefined;
  return {
    revision: Math.max(state.createdRevision, state.stop?.revision ?? 0),
    state:
      stopId === undefined &&
      (state.report === null || state.report.state === 'working')
        ? 'working'
        : 'stopped',
    ...(stopId === undefined ? {} : { stop_id: stopId }),
    ...(pendingDirective === undefined ? {} : { directive: pendingDirective }),
  };
}

function imageEntry(row: unknown, pageStatus = false): HistoryEntry {
  const value = imageRowSchema.parse(row);
  return historyEntrySchema.parse({
    id: value.id,
    thread: value.chat,
    browser: value.browser,
    operation: value.operation,
    caption_title: value.caption_title,
    caption: value.caption,
    attached_file:
      value.attached_file === null ? null : parseJson(value.attached_file),
    status: value.status ?? 'unknown',
    action:
      value.action_view === null || value.action_points === null
        ? null
        : {
            view: value.action_view,
            points: parseJson(value.action_points),
            ...(value.action_failed_from === null
              ? {}
              : { failedFrom: value.action_failed_from }),
          },
    view: value.result_view,
    observedAt: value.observed_at,
    ...(pageStatus && value.response_status !== null
      ? { response_status: value.response_status }
      : {}),
    title: value.title,
    url: value.url,
    bytes: value.bytes,
    file_name: value.file_name,
    sha256: value.sha256,
  });
}

/** Account-local metadata. Screenshot bytes stay in the owning extension. */
export class MonitorStore {
  readonly #storage: MonitorStorage;
  readonly #sql: MonitorSql;

  constructor(state: { readonly storage: MonitorStorage }, account: string) {
    this.#storage = state.storage;
    this.#sql = state.storage.sql;
    const owner = z.string().min(1).max(1024).parse(account);
    // Shipped rows stay readable; retired runtime metadata is never decoded.
    state.storage.transactionSync(() => {
      const columns = this.#sql
        .exec('PRAGMA table_info(cloud_monitor_v1_meta)')
        .toArray();
      if (
        columns.length > 0 &&
        (!columns.some(
          (row) =>
            z.object({ name: z.string() }).parse(row).name === 'generation',
        ) ||
          columns.some(
            (row) => z.object({ name: z.string() }).parse(row).name === 'epoch',
          ))
      )
        throw new Error(
          'Developer account data uses a prelaunch schema. Reset the developer account store before loading this build.',
        );
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_meta (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), account TEXT NOT NULL,
        generation TEXT NOT NULL
      )`);
      // Account privacy persists when Monitor history and files are reset.
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS account_page_exclusions (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        revision INTEGER NOT NULL, exclusions TEXT NOT NULL
      )`);
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_chats (
        id TEXT PRIMARY KEY, native_thread TEXT UNIQUE, label TEXT NOT NULL,
        description TEXT, activity_report TEXT, recovery_activity_id TEXT,
        first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, hidden INTEGER NOT NULL DEFAULT 0,
        activity_request TEXT, runtime_json TEXT, controller TEXT, runtime_active INTEGER NOT NULL DEFAULT 0, latest_image TEXT,
        latest_seq INTEGER NOT NULL DEFAULT 0, issue TEXT, issue_kind TEXT,
        issue_seq INTEGER NOT NULL DEFAULT 0
      )`);
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_sessions (
        session_id TEXT PRIMARY KEY, thread TEXT NOT NULL UNIQUE, native TEXT UNIQUE,
        created_at INTEGER NOT NULL, shared INTEGER NOT NULL DEFAULT 0
      )`);
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_activities (
        activity TEXT PRIMARY KEY, session_id TEXT NOT NULL
      )`);
      const activityColumns = this.#sql
        .exec('PRAGMA table_info(cloud_monitor_v1_activities)')
        .toArray();
      if (
        !activityColumns.some(
          (row) => z.object({ name: z.string() }).parse(row).name === 'thread',
        )
      )
        this.#sql.exec(
          'ALTER TABLE cloud_monitor_v1_activities ADD COLUMN thread TEXT',
        );
      this.#sql.exec(`UPDATE cloud_monitor_v1_activities SET thread =
        (SELECT thread FROM cloud_monitor_v1_sessions WHERE session_id = cloud_monitor_v1_activities.session_id)
        WHERE thread IS NULL`);
      this.#sql
        .exec(`CREATE INDEX IF NOT EXISTS cloud_monitor_v1_activity_stream
        ON cloud_monitor_v1_activities(session_id, thread)`);
      const sessionColumns = new Set(
        this.#sql
          .exec('PRAGMA table_info(cloud_monitor_v1_sessions)')
          .toArray()
          .map((row) => z.object({ name: z.string() }).parse(row).name),
      );
      for (const [column, definition] of Object.entries({
        shared: 'INTEGER NOT NULL DEFAULT 0',
        retired_native: 'TEXT',
      }))
        if (!sessionColumns.has(column))
          this.#sql.exec(
            `ALTER TABLE cloud_monitor_v1_sessions ADD COLUMN ${column} ${definition}`,
          );
      this.#sql
        .exec(`UPDATE cloud_monitor_v1_sessions SET shared = 1 WHERE shared = 0 AND EXISTS (
          SELECT 1 FROM cloud_monitor_v1_activities AS activity
          WHERE activity.session_id = cloud_monitor_v1_sessions.session_id
          AND activity.thread <> cloud_monitor_v1_sessions.thread
      )`);
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_workers (
        thread TEXT PRIMARY KEY, parent TEXT NOT NULL, root TEXT NOT NULL,
        parent_revision INTEGER NOT NULL, root_revision INTEGER NOT NULL,
        depth INTEGER NOT NULL
      )`);
      this.#sql.exec(`CREATE INDEX IF NOT EXISTS cloud_monitor_v1_worker_root
        ON cloud_monitor_v1_workers(root, root_revision)`);
      const chatColumns = new Set(
        this.#sql
          .exec('PRAGMA table_info(cloud_monitor_v1_chats)')
          .toArray()
          .map((row) => z.object({ name: z.string() }).parse(row).name),
      );
      for (const [column, definition] of Object.entries({
        agent_name: 'TEXT',
        chat_url: 'TEXT',
        pinned: 'INTEGER NOT NULL DEFAULT 0',
        created_revision: 'INTEGER NOT NULL DEFAULT 0',
        chat_link_edited: 'INTEGER NOT NULL DEFAULT 0',
        description: 'TEXT',
        activity_report: 'TEXT',
        done_note: 'TEXT',
        activity_stop_id: 'TEXT',
        agent_stop_id: 'TEXT',
        agent_stop_revision: 'INTEGER',
        recovery_activity_id: 'TEXT',
        usage_client: 'TEXT',
        usage_app: 'TEXT',
        run_started_at: 'INTEGER',
        steer_id: 'TEXT',
        steer_text: 'TEXT',
        steer_state: 'TEXT',
        steer_at: 'INTEGER',
        steer_reply: 'TEXT',
        owner_app: 'TEXT',
      }))
        if (!chatColumns.has(column))
          this.#sql.exec(
            `ALTER TABLE cloud_monitor_v1_chats ADD COLUMN ${column} ${definition}`,
          );
      // Clear done_note when activity_report leaves 'done', including under a
      // rolled-back Worker that does not know about the done_note column.
      this.#sql
        .exec(`CREATE TRIGGER IF NOT EXISTS cloud_monitor_v1_clear_done_note
        AFTER UPDATE OF activity_report ON cloud_monitor_v1_chats
        WHEN NEW.activity_report IS NOT OLD.activity_report
          AND (NEW.activity_report IS NULL OR json_extract(NEW.activity_report, '$.state') <> 'done')
        BEGIN
          UPDATE cloud_monitor_v1_chats
          SET done_note = NULL
          WHERE id = NEW.id AND done_note IS NOT NULL;
        END`);
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_tasks_epoch (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), epoch INTEGER NOT NULL
      )`);
      this.#sql.exec(
        'INSERT OR IGNORE INTO cloud_monitor_v1_tasks_epoch VALUES (1, 0)',
      );
      this.#sql
        .exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_task_projection (
        version INTEGER PRIMARY KEY
      )`);
      // Cached task pages must reload when automatic chat links become filtered.
      const firstFilteredProjection = this.#one(`INSERT OR IGNORE INTO
        cloud_monitor_v1_task_projection VALUES (1) RETURNING version`);
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_task_stops (
        root TEXT NOT NULL, root_revision INTEGER NOT NULL, id TEXT,
        acknowledged_by TEXT, note TEXT, revision INTEGER,
        PRIMARY KEY (root, root_revision)
      )`);
      this.#sql
        .exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_event_subscriptions (
        id TEXT PRIMARY KEY,
        event_name TEXT NOT NULL,
        activity_key TEXT,
        owner_app TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL,
        secret TEXT NOT NULL,
        refresh_before INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )`);
      const eventSubColumns = new Set(
        this.#sql
          .exec('PRAGMA table_info(cloud_monitor_v1_event_subscriptions)')
          .toArray()
          .map((row) => z.object({ name: z.string() }).parse(row).name),
      );
      if (!eventSubColumns.has('owner_app'))
        this.#sql.exec(
          "ALTER TABLE cloud_monitor_v1_event_subscriptions ADD COLUMN owner_app TEXT NOT NULL DEFAULT ''",
        );
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL,
        event_name TEXT NOT NULL,
        root_thread TEXT NOT NULL,
        target_thread TEXT NOT NULL,
        owner_app TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0,
        timestamp TEXT NOT NULL,
        data TEXT NOT NULL
      )`);
      const eventLogColumns = new Set(
        this.#sql
          .exec('PRAGMA table_info(cloud_monitor_v1_events)')
          .toArray()
          .map((row) => z.object({ name: z.string() }).parse(row).name),
      );
      if (!eventLogColumns.has('owner_app'))
        this.#sql.exec(
          "ALTER TABLE cloud_monitor_v1_events ADD COLUMN owner_app TEXT NOT NULL DEFAULT ''",
        );
      if (!eventLogColumns.has('created_at'))
        this.#sql.exec(
          'ALTER TABLE cloud_monitor_v1_events ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0',
        );
      const stopColumns = this.#sql
        .exec('PRAGMA table_info(cloud_monitor_v1_task_stops)')
        .toArray();
      if (
        !stopColumns.some(
          (column) =>
            z.object({ name: z.string() }).parse(column).name === 'revision',
        )
      )
        this.#sql.exec(
          'ALTER TABLE cloud_monitor_v1_task_stops ADD COLUMN revision INTEGER',
        );
      const firstHaltedProjection = this.#one(`INSERT OR IGNORE INTO
        cloud_monitor_v1_task_projection VALUES (2) RETURNING version`);
      if (firstHaltedProjection !== undefined) {
        const legacyGates = this.#one(`SELECT name FROM sqlite_master
          WHERE type = 'table' AND name = 'cloud_monitor_v1_activity_gates'`);
        if (legacyGates !== undefined)
          this.#sql.exec(`INSERT OR IGNORE INTO cloud_monitor_v1_task_stops
            (root, root_revision)
            SELECT root, root_revision
            FROM cloud_monitor_v1_activity_gates WHERE paused = 1`);
        if (chatColumns.has('activity_observation'))
          this.#sql.exec(`UPDATE cloud_monitor_v1_chats
            SET activity_report = '{"state":"stopped"}'
            WHERE activity_report IS NULL AND json_extract(activity_observation, '$.stopped') = 1`);
      }
      const firstStoppedProjection = this.#one(`INSERT OR IGNORE INTO
        cloud_monitor_v1_task_projection VALUES (3) RETURNING version`);
      if (firstStoppedProjection !== undefined) {
        this.#markStoppedTasks();
        // Restore the original chat link when the old Start action never led
        // to another registration and the association is unambiguous.
        this.#sql.exec(`UPDATE cloud_monitor_v1_sessions AS session
          SET native = retired_native, retired_native = NULL
          WHERE native IS NULL AND retired_native IS NOT NULL AND 1 = (
            SELECT COUNT(*) FROM cloud_monitor_v1_sessions AS candidate
            WHERE candidate.native = session.retired_native
              OR candidate.retired_native = session.retired_native
          )`);
      }
      // Request identities remain fenced after their activity metadata is deleted.
      this.#sql
        .exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_deleted_requests (
        id TEXT PRIMARY KEY, deleted_at INTEGER
      )`);
      const deletedRequestColumns = new Set(
        this.#sql
          .exec('PRAGMA table_info(cloud_monitor_v1_deleted_requests)')
          .toArray()
          .map((row) => z.object({ name: z.string() }).parse(row).name),
      );
      if (!deletedRequestColumns.has('deleted_at'))
        this.#sql.exec(
          'ALTER TABLE cloud_monitor_v1_deleted_requests ADD COLUMN deleted_at INTEGER',
        );
      this.#sql.exec(
        'UPDATE cloud_monitor_v1_deleted_requests SET deleted_at = ? WHERE deleted_at IS NULL',
        Date.now(),
      );
      this.#sql.exec(
        `CREATE INDEX IF NOT EXISTS cloud_monitor_v1_deleted_request_time
        ON cloud_monitor_v1_deleted_requests(deleted_at)`,
      );
      this.#sql.exec(`CREATE INDEX IF NOT EXISTS cloud_monitor_v1_chat_order
        ON cloud_monitor_v1_chats(last_at DESC, id DESC)`);
      this.#sql.exec(`CREATE INDEX IF NOT EXISTS cloud_monitor_v1_chat_pin_order
        ON cloud_monitor_v1_chats(pinned DESC, last_at DESC, id DESC)`);
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_requests (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        chat TEXT NOT NULL, browser TEXT, operation TEXT NOT NULL, at INTEGER NOT NULL,
        status TEXT NOT NULL, capture_state TEXT NOT NULL, caption_title TEXT, caption TEXT,
        attached_file TEXT, tab INTEGER, capture_reason TEXT
      )`);
      // Requests admitted before captions, attached files or tabs existed keep nulls.
      const requestColumns = new Set(
        this.#sql
          .exec('PRAGMA table_info(cloud_monitor_v1_requests)')
          .toArray()
          .map((row) => z.object({ name: z.string() }).parse(row).name),
      );
      for (const [column, definition] of Object.entries({
        caption_title: 'TEXT',
        caption: 'TEXT',
        capture_reason: 'TEXT',
        attached_file: 'TEXT',
        tab: 'INTEGER',
      }))
        if (!requestColumns.has(column))
          this.#sql.exec(
            `ALTER TABLE cloud_monitor_v1_requests ADD COLUMN ${column} ${definition}`,
          );
      this.#sql.exec(
        'CREATE INDEX IF NOT EXISTS cloud_monitor_v1_request_chat ON cloud_monitor_v1_requests(chat, seq)',
      );
      this.#sql.exec(
        'CREATE INDEX IF NOT EXISTS cloud_monitor_v1_request_status ON cloud_monitor_v1_requests(status)',
      );
      this.#sql
        .exec(`CREATE INDEX IF NOT EXISTS cloud_monitor_v1_running_request
        ON cloud_monitor_v1_requests(chat, seq DESC) WHERE status = 'running'`);
      this.#sql
        .exec(`CREATE INDEX IF NOT EXISTS cloud_monitor_v1_request_focus_target
        ON cloud_monitor_v1_requests(chat, seq DESC, browser, tab)
        WHERE tab IS NOT NULL AND browser IS NOT NULL`);
      this.#sql
        .exec(`CREATE INDEX IF NOT EXISTS cloud_monitor_v1_request_browser
        ON cloud_monitor_v1_requests(chat, browser, seq DESC)`);

      this.#sql.exec(
        'CREATE INDEX IF NOT EXISTS cloud_monitor_v1_request_capture ON cloud_monitor_v1_requests(capture_state)',
      );
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_browsers (
        id TEXT PRIMARY KEY, version TEXT NOT NULL, online INTEGER NOT NULL,
        last_seen INTEGER NOT NULL, connector_json TEXT, connector_revision INTEGER NOT NULL DEFAULT 0, connector_current INTEGER NOT NULL DEFAULT 0,
        nickname TEXT, platform TEXT, name_revision TEXT, default_name TEXT, protocol_attempt TEXT
      )`);
      const browserColumns = new Set(
        this.#sql
          .exec('PRAGMA table_info(cloud_monitor_v1_browsers)')
          .toArray()
          .map((row) => z.object({ name: z.string() }).parse(row).name),
      );
      for (const column of [
        'nickname',
        'platform',
        'name_revision',
        'default_name',
        'protocol_attempt',
      ])
        if (!browserColumns.has(column))
          this.#sql.exec(
            `ALTER TABLE cloud_monitor_v1_browsers ADD COLUMN ${column} TEXT`,
          );
      // Clear rejected attempts on registration even if a rolled-back Worker
      // writes the connection without knowing about the protocol column.
      this.#sql
        .exec(`CREATE TRIGGER IF NOT EXISTS cloud_monitor_v1_browser_protocol_registered
        AFTER UPDATE OF online ON cloud_monitor_v1_browsers
        WHEN NEW.online = 1 AND NEW.protocol_attempt IS NOT NULL
        BEGIN
          UPDATE cloud_monitor_v1_browsers SET protocol_attempt = NULL WHERE id = NEW.id;
        END`);
      for (const row of this.#sql
        .exec(
          'SELECT id FROM cloud_monitor_v1_browsers WHERE name_revision IS NULL',
        )
        .toArray())
        this.#sql.exec(
          'UPDATE cloud_monitor_v1_browsers SET name_revision = ? WHERE id = ?',
          crypto.randomUUID(),
          z.object({ id: z.uuid() }).parse(row).id,
        );
      this.#sql
        .exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_browser_grants (
        browser TEXT PRIMARY KEY, revision TEXT NOT NULL,
        session_id TEXT, expires_at INTEGER, auth_after INTEGER NOT NULL,
        changed_at INTEGER NOT NULL, uninstall_key TEXT, removal_reason TEXT,
        CHECK ((session_id IS NULL) = (expires_at IS NULL))
      )`);
      const grantColumns = new Set(
        this.#sql
          .exec('PRAGMA table_info(cloud_monitor_v1_browser_grants)')
          .toArray()
          .map((row) => z.object({ name: z.string() }).parse(row).name),
      );
      for (const column of ['uninstall_key', 'removal_reason'])
        if (!grantColumns.has(column))
          this.#sql.exec(
            `ALTER TABLE cloud_monitor_v1_browser_grants ADD COLUMN ${column} TEXT`,
          );
      // An earlier grant's rejected attempt does not describe a new grant.
      this.#sql
        .exec(`CREATE TRIGGER IF NOT EXISTS cloud_monitor_v1_browser_protocol_grant_changed
        AFTER UPDATE OF revision ON cloud_monitor_v1_browser_grants
        WHEN OLD.revision <> NEW.revision
        BEGIN
          UPDATE cloud_monitor_v1_browsers SET protocol_attempt = NULL
          WHERE id = NEW.browser AND protocol_attempt IS NOT NULL;
        END`);
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_images (
        id TEXT PRIMARY KEY, chat TEXT NOT NULL, browser TEXT NOT NULL,
        operation TEXT NOT NULL, observed_at INTEGER NOT NULL, title TEXT NOT NULL,
        url TEXT NOT NULL, bytes INTEGER NOT NULL, object_key TEXT NOT NULL UNIQUE,
        seq INTEGER NOT NULL UNIQUE, file_name TEXT, sha256 TEXT, response_status INTEGER
      )`);
      const imageColumns = new Set(
        this.#sql
          .exec('PRAGMA table_info(cloud_monitor_v1_images)')
          .toArray()
          .map((row) => z.object({ name: z.string() }).parse(row).name),
      );
      if (!imageColumns.has('response_status'))
        this.#sql.exec(
          'ALTER TABLE cloud_monitor_v1_images ADD COLUMN response_status INTEGER',
        );
      for (const column of ['file_name', 'sha256'])
        if (!imageColumns.has(column))
          this.#sql.exec(
            `ALTER TABLE cloud_monitor_v1_images ADD COLUMN ${column} TEXT`,
          );
      this.#sql.exec(`CREATE INDEX IF NOT EXISTS cloud_monitor_v1_image_order
        ON cloud_monitor_v1_images(chat, seq DESC)`);
      this.#sql.exec(`CREATE INDEX IF NOT EXISTS cloud_monitor_v1_image_browser
        ON cloud_monitor_v1_images(chat, browser, seq DESC)`);

      this.#sql.exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_actions (
        request TEXT PRIMARY KEY, view TEXT, points TEXT, result_view TEXT,
        failed_from INTEGER
      )`);
      const actionColumns = new Set(
        this.#sql
          .exec('PRAGMA table_info(cloud_monitor_v1_actions)')
          .toArray()
          .map((row) => z.object({ name: z.string() }).parse(row).name),
      );
      if (!actionColumns.has('failed_from'))
        this.#sql.exec(
          'ALTER TABLE cloud_monitor_v1_actions ADD COLUMN failed_from INTEGER',
        );
      this.#sql
        .exec(`CREATE INDEX IF NOT EXISTS cloud_monitor_v1_action_result_view
        ON cloud_monitor_v1_actions(result_view)`);
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_invitations (
        chat TEXT PRIMARY KEY, offered_at INTEGER NOT NULL
      )`);
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS cloud_monitor_v1_deletions (
        object_key TEXT PRIMARY KEY, epoch INTEGER NOT NULL, state TEXT NOT NULL
      )`);
      this.#sql.exec(
        `INSERT OR IGNORE INTO cloud_monitor_v1_meta VALUES (1, ?, ?)`,
        owner,
        crypto.randomUUID(),
      );
      const meta = z
        .object({ account: z.string() })
        .parse(
          this.#one(
            'SELECT account FROM cloud_monitor_v1_meta WHERE singleton = 1',
          ),
        );
      if (meta.account !== owner)
        throw new Error('Monitor account ownership mismatch.');
      this.#sql.exec(
        `UPDATE cloud_monitor_v1_requests SET capture_state = 'failed' WHERE capture_state = 'writing'`,
      );
      this.#sql.exec(
        `UPDATE cloud_monitor_v1_requests SET status = 'unknown', tab = NULL WHERE status = 'running'`,
      );
      if (
        columns.length > 0 &&
        (firstFilteredProjection !== undefined ||
          firstHaltedProjection !== undefined ||
          firstStoppedProjection !== undefined)
      )
        this.#tasksChanged();
    });
  }

  #one(query: string, ...bindings: SqlStorageValue[]): unknown {
    return this.#sql.exec(query, ...bindings).toArray()[0];
  }

  /** Erase the monitor schema, including retired tables, in the caller's transaction. */
  clear(): void {
    const tables = z
      .array(
        z.object({ name: z.string().regex(/^cloud_monitor_v1_[a-z0-9_]+$/u) }),
      )
      .parse(
        this.#sql
          .exec(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'cloud_monitor_v1_*'",
          )
          .toArray(),
      );
    for (const { name } of tables) this.#sql.exec(`DROP TABLE ${name}`);
  }

  /** Identifies this data store; erasure and recreation produce a new value. */
  generation(): string {
    return z
      .object({ generation: z.uuid() })
      .parse(
        this.#one(
          'SELECT generation FROM cloud_monitor_v1_meta WHERE singleton = 1',
        ),
      ).generation;
  }

  pageExclusionPolicy(): PageExclusionPolicy {
    const row = this.#one(
      'SELECT revision, exclusions FROM account_page_exclusions WHERE singleton = 1',
    );
    if (row === undefined)
      return { revision: 0, exclusions: emptyPageExclusions };
    const { revision, exclusions } = z
      .object({
        revision: z.int().positive(),
        exclusions: z.string(),
      })
      .parse(row);
    const value: unknown = JSON.parse(exclusions);
    return storedPageExclusionPolicySchema.parse({
      revision,
      exclusions: value,
    });
  }

  savePageExclusionPolicy(
    edit: PageExclusionPolicy,
  ): PageExclusionPolicy | null {
    return this.#storage.transactionSync(() => {
      const current = this.pageExclusionPolicy();
      if (edit.revision !== current.revision) return null;
      const rules = JSON.stringify(edit.exclusions);
      if (rules === JSON.stringify(current.exclusions)) return current;
      const revision = current.revision + 1;
      this.#sql.exec(
        `INSERT INTO account_page_exclusions VALUES (1, ?, ?)
         ON CONFLICT(singleton) DO UPDATE SET revision = excluded.revision, exclusions = excluded.exclusions`,
        revision,
        rules,
      );
      return { revision, exclusions: edit.exclusions };
    });
  }

  tasksEpoch(): number {
    return z
      .object({ epoch: integer })
      .parse(
        this.#one(
          'SELECT epoch FROM cloud_monitor_v1_tasks_epoch WHERE singleton = 1',
        ),
      ).epoch;
  }

  #deletedRequest(id: string): boolean {
    return (
      this.#one(
        'SELECT id FROM cloud_monitor_v1_deleted_requests WHERE id = ?',
        id,
      ) !== undefined
    );
  }

  #request(id: string): StoredRequest | null {
    const row = this.#one(
      'SELECT * FROM cloud_monitor_v1_requests WHERE id = ?',
      id,
    );
    return row === undefined ? null : requestRowSchema.parse(row);
  }

  #action(request: string): MonitorAction | null {
    const row = this.#one(
      'SELECT view, points, failed_from FROM cloud_monitor_v1_actions WHERE request = ?',
      request,
    );
    if (row === undefined) return null;
    const value = actionRowSchema.parse(row);
    if (value.view === null || value.points === null) return null;
    return monitorActionSchema.parse({
      view: value.view,
      points: parseJson(value.points),
      ...(value.failed_from === null ? {} : { failedFrom: value.failed_from }),
    });
  }

  #ensureChat(id: string, at: number, evict = true): boolean {
    const inserted = this.#one(
      `INSERT INTO cloud_monitor_v1_chats (id, label, first_at, last_at, created_revision)
      VALUES (?, 'Browser task', ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id`,
      id,
      at,
      at,
      this.tasksEpoch(),
    );
    const created = inserted !== undefined;
    if (evict && created) this.#evictExcessChats(id);
    return created;
  }

  #deleteChats(
    chatIds: readonly string[],
    options?: {
      readonly recordDeletedRequestsAt?: number;
      readonly onBeforeCommit?: () => void;
    },
  ): unknown[] {
    if (chatIds.length === 0) return [];
    const ids = JSON.stringify(chatIds);
    const inChats = 'SELECT value FROM json_each(?)';
    if (options?.recordDeletedRequestsAt !== undefined) {
      this.#sql.exec(
        `INSERT INTO cloud_monitor_v1_deleted_requests (id, deleted_at)
        SELECT id, ? FROM cloud_monitor_v1_requests WHERE chat IN (${inChats})`,
        options.recordDeletedRequestsAt,
        ids,
      );
      this.#evictExcessDeletedRequests();
    }
    this.#sql.exec(
      `DELETE FROM cloud_monitor_v1_event_subscriptions
      WHERE activity_key IN (${inChats})
         OR activity_key IN (
           SELECT activity FROM cloud_monitor_v1_activities WHERE thread IN (${inChats})
         )`,
      ids,
      ids,
    );
    this.#sql.exec(
      `DELETE FROM cloud_monitor_v1_events
      WHERE root_thread IN (${inChats}) OR target_thread IN (${inChats})`,
      ids,
      ids,
    );
    this.#sql.exec(
      `DELETE FROM cloud_monitor_v1_sessions
      WHERE EXISTS (
        SELECT 1 FROM cloud_monitor_v1_activities AS activity
        WHERE activity.session_id = cloud_monitor_v1_sessions.session_id
          AND activity.thread IN (${inChats})
      ) AND NOT EXISTS (
        SELECT 1 FROM cloud_monitor_v1_activities AS activity
        WHERE activity.session_id = cloud_monitor_v1_sessions.session_id
          AND activity.thread NOT IN (${inChats})
      )`,
      ids,
      ids,
    );
    this.#sql.exec(
      `DELETE FROM cloud_monitor_v1_activities WHERE thread IN (${inChats})
      OR session_id NOT IN (SELECT session_id FROM cloud_monitor_v1_sessions)`,
      ids,
    );
    this.#sql.exec(
      `DELETE FROM cloud_monitor_v1_workers WHERE thread IN (${inChats})`,
      ids,
    );
    this.#sql.exec(
      `DELETE FROM cloud_monitor_v1_invitations WHERE chat IN (${inChats})`,
      ids,
    );
    this.#sql.exec(
      `DELETE FROM cloud_monitor_v1_actions WHERE request IN
      (SELECT id FROM cloud_monitor_v1_requests WHERE chat IN (${inChats}))`,
      ids,
    );
    this.#sql.exec(
      `DELETE FROM cloud_monitor_v1_images WHERE chat IN (${inChats})`,
      ids,
    );
    this.#sql.exec(
      `DELETE FROM cloud_monitor_v1_requests WHERE chat IN (${inChats})`,
      ids,
    );
    const deleted = this.#sql
      .exec(
        `DELETE FROM cloud_monitor_v1_chats WHERE id IN (${inChats})
        RETURNING agent_name, activity_report, usage_client, run_started_at, usage_app`,
        ids,
      )
      .toArray();
    this.#pruneTaskStops();
    options?.onBeforeCommit?.();
    this.#tasksChanged();
    return deleted;
  }

  #excessRows(
    table:
      | 'cloud_monitor_v1_chats'
      | 'cloud_monitor_v1_requests'
      | 'cloud_monitor_v1_deleted_requests',
    cap: number,
  ): number {
    if (this.#one(`SELECT 1 FROM ${table} LIMIT 1 OFFSET ?`, cap) === undefined)
      return 0;
    return Math.max(0, this.#count(table) - cap);
  }

  #evictExcessChats(keepChatId: string): void {
    const excess = this.#excessRows('cloud_monitor_v1_chats', maxMonitorTasks);
    if (excess === 0) return;
    const evicted = this.#sql
      .exec(
        `SELECT chat.id FROM cloud_monitor_v1_chats AS chat
        WHERE chat.id <> ?
          AND NOT EXISTS (
            SELECT 1 FROM cloud_monitor_v1_requests AS r
            WHERE r.chat = chat.id AND r.status = 'running'
          )
          AND NOT EXISTS (
            SELECT 1 FROM cloud_monitor_v1_workers AS w
            JOIN cloud_monitor_v1_requests AS r ON r.chat = w.thread
            WHERE r.status = 'running'
              AND (
                (w.root = chat.id AND w.root_revision = chat.created_revision)
                OR (w.parent = chat.id AND w.parent_revision = chat.created_revision)
              )
          )
          AND NOT EXISTS (
            SELECT 1 FROM cloud_monitor_v1_workers AS self
            JOIN cloud_monitor_v1_workers AS active
              ON active.root = self.root AND active.root_revision = self.root_revision
            JOIN cloud_monitor_v1_requests AS r ON r.chat = active.thread
            WHERE self.thread = chat.id AND r.status = 'running'
          )
          AND NOT EXISTS (
            SELECT 1 FROM cloud_monitor_v1_workers AS w
            WHERE w.thread = ?
              AND (
                (w.root = chat.id AND w.root_revision = chat.created_revision)
                OR (w.parent = chat.id AND w.parent_revision = chat.created_revision)
              )
          )
          AND NOT EXISTS (
            SELECT 1 FROM cloud_monitor_v1_workers AS self
            JOIN cloud_monitor_v1_workers AS keep
              ON keep.root = self.root AND keep.root_revision = self.root_revision
            WHERE self.thread = chat.id AND keep.thread = ?
          )
        ORDER BY
          CASE WHEN chat.activity_report IS NULL OR json_extract(chat.activity_report, '$.state') <> 'working' THEN 0 ELSE 1 END ASC,
          chat.pinned ASC,
          chat.last_at ASC,
          chat.id ASC
        LIMIT ?`,
        keepChatId,
        keepChatId,
        keepChatId,
        excess,
      )
      .toArray()
      .map((row) => z.object({ id: chatKeySchema }).parse(row).id);
    this.#deleteChats(evicted);
  }

  #evictExcessRequests(keepRequestId: string): void {
    const excess = this.#excessRows(
      'cloud_monitor_v1_requests',
      maxMonitorRequests,
    );
    if (excess === 0) return;
    const rows = this.#sql
      .exec(
        `SELECT seq, id, chat FROM cloud_monitor_v1_requests
        WHERE status <> 'running' AND id <> ?
        ORDER BY seq ASC LIMIT ?`,
        keepRequestId,
        excess,
      )
      .toArray()
      .map((row) =>
        z
          .object({ seq: integer, id: z.uuid(), chat: chatKeySchema })
          .parse(row),
      );
    if (rows.length === 0) return;
    const seqs = JSON.stringify(rows.map((row) => row.seq));
    const ids = JSON.stringify(rows.map((row) => row.id));
    const chats = JSON.stringify([...new Set(rows.map((row) => row.chat))]);
    this.#sql.exec(
      'DELETE FROM cloud_monitor_v1_actions WHERE request IN (SELECT value FROM json_each(?))',
      ids,
    );
    this.#sql.exec(
      'DELETE FROM cloud_monitor_v1_images WHERE seq IN (SELECT value FROM json_each(?))',
      seqs,
    );
    this.#sql.exec(
      'DELETE FROM cloud_monitor_v1_requests WHERE seq IN (SELECT value FROM json_each(?))',
      seqs,
    );
    this.#sql.exec(
      `UPDATE cloud_monitor_v1_chats SET latest_image = NULL
      WHERE id IN (SELECT value FROM json_each(?))
        AND latest_image IS NOT NULL
        AND latest_image NOT IN (SELECT id FROM cloud_monitor_v1_images)`,
      chats,
    );
  }

  #evictExcessDeletedRequests(): void {
    const excess = this.#excessRows(
      'cloud_monitor_v1_deleted_requests',
      maxDeletedRequests,
    );
    if (excess === 0) return;
    this.#sql.exec(
      `DELETE FROM cloud_monitor_v1_deleted_requests WHERE id IN (
        SELECT id FROM cloud_monitor_v1_deleted_requests
        ORDER BY deleted_at ASC, id ASC LIMIT ?
      )`,
      excess,
    );
  }

  claimInvitation(chat: string): boolean {
    const id = chatKeySchema.parse(chat);
    return this.#storage.transactionSync(() => {
      if (this.getChat(id) === null) return false;
      if (
        this.#one(
          'SELECT chat FROM cloud_monitor_v1_invitations WHERE chat = ?',
          id,
        ) !== undefined
      )
        return false;
      this.#sql.exec(
        'INSERT INTO cloud_monitor_v1_invitations (chat, offered_at) VALUES (?, ?)',
        id,
        Date.now(),
      );
      return true;
    });
  }

  #session(id: string): z.infer<typeof sessionRowSchema> | undefined {
    const found = this.#one(
      'SELECT * FROM cloud_monitor_v1_sessions WHERE session_id = ?',
      id,
    );
    return found === undefined ? undefined : sessionRowSchema.parse(found);
  }

  #activity(id: string): z.infer<typeof activityRowSchema> | undefined {
    const found = this.#one(
      'SELECT * FROM cloud_monitor_v1_activities WHERE activity = ?',
      id,
    );
    return found === undefined ? undefined : activityRowSchema.parse(found);
  }

  #worker(thread: string): z.infer<typeof workerRowSchema> | undefined {
    const found = this.#one(
      'SELECT * FROM cloud_monitor_v1_workers WHERE thread = ?',
      thread,
    );
    return found === undefined ? undefined : workerRowSchema.parse(found);
  }

  #controlState(
    thread: string,
    chat: z.infer<typeof activityControlRowSchema>,
    worker: z.infer<typeof workerRowSchema> | undefined,
  ): ActivityControlState {
    const root = worker?.root ?? thread;
    const rootRevision = worker?.root_revision ?? chat.created_revision;
    const stop = effectiveStop(
      chatStopRow.optional().parse(
        this.#one(
          `SELECT stop.id AS family_id, stop.revision AS family_revision,
              chat.activity_stop_id AS pending_id,
              chat.agent_stop_id, chat.agent_stop_revision
            FROM cloud_monitor_v1_chats AS chat
            LEFT JOIN cloud_monitor_v1_task_stops AS stop
              ON stop.root = ? AND stop.root_revision = ?
            WHERE chat.id = ?`,
          root,
          rootRevision,
          thread,
        ),
      ),
    );
    return {
      root,
      rootRevision,
      createdRevision: chat.created_revision,
      stop,
      report: storedReport(chat),
      directive: storedDirective(chat),
    };
  }

  #findActivityControlState(thread: string): ActivityControlState | null {
    const row = this.#one(
      `SELECT created_revision, activity_report, done_note,
        steer_id, steer_text, steer_state, steer_at, steer_reply
      FROM cloud_monitor_v1_chats WHERE id = ? AND agent_name IS NOT NULL`,
      chatKeySchema.parse(thread),
    );
    return row === undefined
      ? null
      : this.#controlState(
          thread,
          activityControlRowSchema.parse(row),
          this.#worker(thread),
        );
  }

  findActivityControl(thread: string): ActivityControl | null {
    const state = this.#findActivityControlState(thread);
    return state === null ? null : projectActivityControl(state);
  }

  #hasWorkingRoot(state: ActivityControlState): boolean {
    return (
      this.#one(
        `SELECT 1 FROM cloud_monitor_v1_chats
        WHERE id = ? AND created_revision = ? AND
          (activity_report IS NULL OR json_extract(activity_report, '$.state') = 'working')
        LIMIT 1`,
        state.root,
        state.rootRevision,
      ) !== undefined
    );
  }

  #hasWorkingWorkers(state: ActivityControlState): boolean {
    return (
      this.#one(
        `SELECT 1 FROM cloud_monitor_v1_workers AS worker
      JOIN cloud_monitor_v1_chats AS chat ON chat.id = worker.thread
      WHERE worker.root = ? AND worker.root_revision = ? AND
        (chat.activity_report IS NULL OR json_extract(chat.activity_report, '$.state') = 'working')
      LIMIT 1`,
        state.root,
        state.rootRevision,
      ) !== undefined
    );
  }

  // Each active member acknowledges the same Stop independently. A later
  // Stop replaces pending deliveries for the family.
  #markStoppedTasks(family?: { root: string; rootRevision: number }): void {
    this.#sql.exec(
      `UPDATE cloud_monitor_v1_chats AS chat SET
        activity_stop_id = CASE WHEN stop.acknowledged_by IS NULL THEN stop.id END,
        activity_report =
        CASE WHEN chat.activity_stop_id IS NOT NULL THEN chat.activity_report
          WHEN stop.acknowledged_by = chat.id AND stop.note IS NOT NULL
          THEN json_object('state', 'stopped', 'note', stop.note)
          ELSE '{"state":"stopped"}' END
        FROM cloud_monitor_v1_task_stops AS stop
        WHERE ${family === undefined ? '' : 'stop.root = ? AND stop.root_revision = ? AND'}
          ((chat.id = stop.root AND chat.created_revision = stop.root_revision)
            OR EXISTS (SELECT 1 FROM cloud_monitor_v1_workers AS worker
              WHERE worker.thread = chat.id AND worker.root = stop.root
                AND worker.root_revision = stop.root_revision))
          AND (chat.activity_stop_id IS NOT NULL OR chat.activity_report IS NULL
            OR json_extract(chat.activity_report, '$.state') = 'working')`,
      ...(family === undefined ? [] : [family.root, family.rootRevision]),
    );
  }

  #stopActivity(state: ActivityControlState): readonly CompletedTaskUsage[] {
    const control = projectActivityControl(state);
    if (
      (control.stop_id !== undefined || control.state === 'stopped') &&
      !this.#hasWorkingRoot(state) &&
      !this.#hasWorkingWorkers(state)
    )
      return [];
    // Fence any pre-Stop work even after its activity acknowledges.
    this.#sql.exec(
      `INSERT INTO cloud_monitor_v1_task_stops
      (root, root_revision, id, revision) VALUES (?, ?, ?, ?)
      ON CONFLICT(root, root_revision) DO UPDATE SET
        id = excluded.id, revision = excluded.revision,
        acknowledged_by = NULL, note = NULL`,
      state.root,
      state.rootRevision,
      crypto.randomUUID(),
      this.tasksEpoch() + 1,
    );
    const now = Date.now();
    const stopped = this.#sql
      .exec(
        `SELECT chat.agent_name, chat.activity_report, chat.usage_client, chat.run_started_at, chat.usage_app
        FROM cloud_monitor_v1_chats AS chat
        JOIN cloud_monitor_v1_task_stops AS stop
          ON stop.root = ? AND stop.root_revision = ?
        WHERE ((chat.id = stop.root AND chat.created_revision = stop.root_revision)
            OR EXISTS (SELECT 1 FROM cloud_monitor_v1_workers AS worker
              WHERE worker.thread = chat.id AND worker.root = stop.root
                AND worker.root_revision = stop.root_revision))
          AND chat.activity_stop_id IS NULL
          AND (chat.activity_report IS NULL
            OR json_extract(chat.activity_report, '$.state') = 'working')`,
        state.root,
        state.rootRevision,
      )
      .toArray()
      .map((row) =>
        completedTaskUsage(taskUsageRowSchema.parse(row), 'stopped', now),
      )
      .filter((item): item is CompletedTaskUsage => item !== null);
    this.#markStoppedTasks(state);
    this.#tasksChanged();
    return stopped;
  }

  #stopAgent(
    thread: string,
    state: ActivityControlState,
  ): readonly CompletedTaskUsage[] {
    const control = projectActivityControl(state);
    if (control.stop_id !== undefined || control.state === 'stopped') return [];
    const stopId = crypto.randomUUID();
    const stopRevision = this.tasksEpoch() + 1;
    const now = Date.now();
    const stopped = this.#sql
      .exec(
        `SELECT agent_name, activity_report, usage_client, run_started_at, usage_app
        FROM cloud_monitor_v1_chats
        WHERE id = ? AND created_revision = ?
          AND activity_stop_id IS NULL
          AND (activity_report IS NULL
            OR json_extract(activity_report, '$.state') = 'working')`,
        thread,
        state.createdRevision,
      )
      .toArray()
      .map((row) =>
        completedTaskUsage(taskUsageRowSchema.parse(row), 'stopped', now),
      )
      .filter((item): item is CompletedTaskUsage => item !== null);
    const updated = this.#one(
      `UPDATE cloud_monitor_v1_chats
      SET activity_stop_id = ?,
        agent_stop_id = ?,
        agent_stop_revision = ?,
        activity_report = '{"state":"stopped"}'
      WHERE id = ? AND created_revision = ?
        AND activity_stop_id IS NULL
        AND (activity_report IS NULL
          OR json_extract(activity_report, '$.state') = 'working')
      RETURNING id`,
      stopId,
      stopId,
      stopRevision,
      thread,
      state.createdRevision,
    );
    if (updated === undefined) return [];
    this.#tasksChanged();
    return stopped;
  }

  #agentPosition(
    thread: string,
    worker: z.infer<typeof workerRowSchema> | undefined,
  ): { readonly agent_index: number; readonly agent_label: string } {
    if (worker === undefined) return { agent_index: 0, agent_label: 'Main' };
    const children = this.#streams(worker.root, worker.root_revision).slice(1);
    const offset = children.indexOf(thread);
    const index = offset === -1 ? children.length + 1 : offset + 1;
    return {
      agent_index: index,
      agent_label: `Agent ${String(index)}`,
    };
  }

  #familyRoster(
    root: string,
    rootRevision: number,
  ): readonly McpEventRosterMember[] {
    const members: McpEventRosterMember[] = [];
    const appendMember = (
      thread: string,
      index: number,
      role: 'main' | 'subagent',
    ): void => {
      if (members.length >= 64) return;
      const row = this.#one(
        `SELECT ${savedTaskExpression} AS saved_task, activity_report, done_note
        FROM cloud_monitor_v1_chats WHERE id = ?`,
        thread,
      );
      if (row === undefined) return;
      const parsed = savedActivityRowSchema
        .pick({ saved_task: true, activity_report: true, done_note: true })
        .parse(row);
      const report = storedReport(parsed);
      members.push({
        index,
        label: index === 0 ? 'Main' : `Agent ${String(index)}`,
        thread,
        role,
        task: parsed.saved_task,
        status: report?.state ?? 'working',
      });
    };
    if (this.#sameCreation(root, rootRevision)) appendMember(root, 0, 'main');
    let subIndex = 0;
    for (const child of this.#streams(root, rootRevision).slice(1)) {
      subIndex += 1;
      appendMember(child, subIndex, 'subagent');
      if (members.length >= 64) break;
    }
    return members;
  }

  #activeSubscriptionsFor(
    rootThread: string,
    ownerApp: string,
    now: number,
  ): readonly McpEventSubscriptionRecord[] {
    this.#sql.exec(
      'DELETE FROM cloud_monitor_v1_event_subscriptions WHERE refresh_before <= ?',
      now,
    );
    const activityKeys = new Set(
      this.#sql
        .exec(
          'SELECT activity FROM cloud_monitor_v1_activities WHERE thread = ?',
          rootThread,
        )
        .toArray()
        .map(
          (row) => z.object({ activity: chatKeySchema }).parse(row).activity,
        ),
    );
    return this.#sql
      .exec(
        `SELECT id, event_name, activity_key, owner_app, url, secret, refresh_before
        FROM cloud_monitor_v1_event_subscriptions
        WHERE event_name = ? AND owner_app = ? AND refresh_before > ?
        LIMIT 16`,
        mcpEventName,
        ownerApp,
        now,
      )
      .toArray()
      .map((row) => mcpEventSubscriptionRecordSchema.parse(row))
      .filter(
        (sub) =>
          sub.activity_key === null ||
          sub.activity_key === rootThread ||
          activityKeys.has(sub.activity_key),
      );
  }

  activeEventSubscriptionCount(now = Date.now()): number {
    return countSchema.parse(
      this.#one(
        'SELECT COUNT(*) AS count FROM cloud_monitor_v1_event_subscriptions WHERE refresh_before > ?',
        now,
      ),
    ).count;
  }

  subscribeEvent(input: {
    readonly id: string;
    readonly name: typeof mcpEventName;
    readonly activity_key: string | null;
    readonly owner_app?: string | undefined;
    readonly url: string;
    readonly secret: string;
    readonly ttl_ms?: number | undefined;
  }): McpEventSubscribeResult {
    const now = Date.now();
    const ownerApp = input.owner_app ?? '';
    const ttlMs = Math.min(
      Math.max(input.ttl_ms ?? 24 * 60 * 60 * 1000, 5 * 60 * 1000),
      7 * 24 * 60 * 60 * 1000,
    );
    const refreshBefore = now + ttlMs;
    return this.#storage.transactionSync(() => {
      this.#sql.exec(
        'DELETE FROM cloud_monitor_v1_event_subscriptions WHERE refresh_before <= ?',
        now,
      );
      const existing = this.#one(
        'SELECT owner_app FROM cloud_monitor_v1_event_subscriptions WHERE id = ?',
        input.id,
      );
      if (existing !== undefined) {
        const existingOwner = z
          .object({ owner_app: z.string() })
          .parse(existing).owner_app;
        if (existingOwner !== ownerApp)
          throw new PublicMonitorError(
            'Event subscription belongs to another app.',
          );
      } else {
        const totalCount = countSchema.parse(
          this.#one(
            'SELECT COUNT(*) AS count FROM cloud_monitor_v1_event_subscriptions',
          ),
        ).count;
        if (totalCount >= 16)
          throw new PublicMonitorError(
            'Account event subscription limit reached (max 16).',
          );
        const appCount = countSchema.parse(
          this.#one(
            'SELECT COUNT(*) AS count FROM cloud_monitor_v1_event_subscriptions WHERE owner_app = ?',
            ownerApp,
          ),
        ).count;
        if (appCount >= 4)
          throw new PublicMonitorError(
            'App event subscription limit reached (max 4).',
          );
      }
      this.#sql.exec(
        `INSERT INTO cloud_monitor_v1_event_subscriptions
        (id, event_name, activity_key, owner_app, url, secret, refresh_before, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          activity_key = excluded.activity_key,
          url = excluded.url,
          secret = excluded.secret,
          refresh_before = excluded.refresh_before
        WHERE cloud_monitor_v1_event_subscriptions.owner_app = excluded.owner_app`,
        input.id,
        input.name,
        input.activity_key,
        ownerApp,
        input.url,
        input.secret,
        refreshBefore,
        now,
      );
      const latest = this.#one(
        'SELECT MAX(seq) AS seq FROM cloud_monitor_v1_events WHERE owner_app = ?',
        ownerApp,
      );
      const maxSeq = z.object({ seq: integer.nullable() }).parse(latest).seq;
      this.#tasksChanged();
      return mcpEventSubscribeResultSchema.parse({
        id: input.id,
        subscriptionId: input.id,
        refreshBefore: new Date(refreshBefore).toISOString(),
        cursor: maxSeq === null ? null : String(maxSeq),
        truncated: false,
      });
    });
  }

  unsubscribeEvent(id: string, ownerApp = ''): void {
    this.#storage.transactionSync(() => {
      const removed = this.#one(
        'DELETE FROM cloud_monitor_v1_event_subscriptions WHERE id = ? AND owner_app = ? RETURNING id',
        id,
        ownerApp,
      );
      if (removed !== undefined) this.#tasksChanged();
    });
  }

  pollEvents(input: {
    readonly name: typeof mcpEventName;
    readonly activity_key: string | null;
    readonly owner_app?: string | undefined;
    readonly cursor: string | null;
  }): McpEventPollResult {
    const ownerApp = input.owner_app ?? '';
    return this.#storage.transactionSync(() => {
      const latestRow = this.#one(
        'SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM cloud_monitor_v1_events WHERE event_name = ? AND owner_app = ?',
        input.name,
        ownerApp,
      );
      const bounds = z
        .object({
          min_seq: integer.nullable(),
          max_seq: integer.nullable(),
        })
        .parse(latestRow);
      if (input.cursor === null) {
        return mcpEventPollResultSchema.parse({
          events: [],
          nextCursor: bounds.max_seq === null ? null : String(bounds.max_seq),
          truncated: false,
        });
      }
      if (!/^\d{1,16}$/u.test(input.cursor))
        throw new PublicMonitorError('Invalid event cursor.');
      const afterSeq = Number(input.cursor);
      if (!Number.isSafeInteger(afterSeq))
        throw new PublicMonitorError('Invalid event cursor.');
      const truncated =
        bounds.min_seq !== null && afterSeq + 1 < bounds.min_seq;
      let rootFilter: string | null = null;
      if (input.activity_key !== null) {
        const mapped = this.#one(
          'SELECT thread FROM cloud_monitor_v1_activities WHERE activity = ? LIMIT 1',
          input.activity_key,
        );
        const mappedThread =
          mapped === undefined
            ? input.activity_key
            : z.object({ thread: chatKeySchema }).parse(mapped).thread;
        const worker = this.#worker(mappedThread);
        rootFilter = worker?.root ?? mappedThread;
      }
      const rows = this.#sql
        .exec(
          `SELECT seq, event_id, event_name, timestamp, data
          FROM cloud_monitor_v1_events
          WHERE event_name = ? AND owner_app = ? AND seq > ?${rootFilter === null ? '' : ' AND root_thread = ?'}
          ORDER BY seq ASC LIMIT 50`,
          input.name,
          ownerApp,
          afterSeq,
          ...(rootFilter === null ? [] : [rootFilter]),
        )
        .toArray();
      const events = rows.map((row) => {
        const parsed = z
          .object({
            seq: integer,
            event_id: z.string(),
            event_name: z.literal(mcpEventName),
            timestamp: z.string(),
            data: z.string(),
          })
          .parse(row);
        return mcpEventOccurrenceSchema.parse({
          eventId: parsed.event_id,
          name: parsed.event_name,
          timestamp: parsed.timestamp,
          data: mcpEventDirectiveDataSchema.parse(parseJson(parsed.data)),
          cursor: String(parsed.seq),
        });
      });
      const lastCursor =
        events.at(-1)?.cursor ??
        (bounds.max_seq === null ? input.cursor : String(bounds.max_seq));
      return mcpEventPollResultSchema.parse({
        events,
        nextCursor: lastCursor,
        truncated,
      });
    });
  }

  changeActivityControlWithEvents(value: unknown): {
    readonly completed: readonly CompletedTaskUsage[];
    readonly emitted: {
      readonly occurrence: McpEventOccurrence;
      readonly subscriptions: readonly McpEventSubscriptionRecord[];
    } | null;
  } {
    const input = activityControlMutationSchema.parse(value);
    return this.#storage.transactionSync(() => {
      const state = this.#findActivityControlState(input.chat);
      if (state?.createdRevision !== input.createdRevision)
        throw new PublicMonitorError(
          'This task changed since it was loaded. Refresh first.',
        );
      if (input.action === 'steer') {
        const control = projectActivityControl(state);
        if (control.state !== 'working')
          throw new PublicMonitorError(
            'Only active tasks can receive steering directions.',
          );
        const directiveId = crypto.randomUUID();
        const now = Date.now();
        this.#sql.exec(
          `UPDATE cloud_monitor_v1_chats
          SET steer_id = ?, steer_text = ?, steer_state = 'pending',
            steer_at = ?, steer_reply = NULL
          WHERE id = ?`,
          directiveId,
          input.instruction,
          now,
          input.chat,
        );
        const ownerRow = this.#one(
          'SELECT owner_app FROM cloud_monitor_v1_chats WHERE id = ?',
          state.root,
        );
        const ownerApp =
          ownerRow === undefined
            ? ''
            : (z.object({ owner_app: nullableText }).parse(ownerRow)
                .owner_app ?? '');
        const roster = this.#familyRoster(state.root, state.rootRevision);
        const target = roster.find((member) => member.thread === input.chat);
        const targetIndex =
          target?.index ??
          this.#agentPosition(input.chat, this.#worker(input.chat)).agent_index;
        const data = mcpEventDirectiveDataSchema.parse({
          directive_id: directiveId,
          target_thread: input.chat,
          target_role:
            target?.role ?? (input.chat === state.root ? 'main' : 'subagent'),
          target_index: targetIndex,
          target_task: target?.task ?? input.instruction,
          root_thread: state.root,
          instruction: input.instruction,
          source: 'user_via_monitor',
          roster,
        });
        const eventId = `evt_${crypto.randomUUID()}`;
        const timestampIso = new Date(now).toISOString();
        const inserted = this.#one(
          `INSERT INTO cloud_monitor_v1_events
          (event_id, event_name, root_thread, target_thread, owner_app, created_at, timestamp, data)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
          eventId,
          mcpEventName,
          state.root,
          input.chat,
          ownerApp,
          now,
          timestampIso,
          JSON.stringify(data),
        );
        const seq = z.object({ seq: integer }).parse(inserted).seq;
        // Retain only the newest 200 events per account.
        this.#sql.exec(
          'DELETE FROM cloud_monitor_v1_events WHERE seq <= ?',
          seq - 200,
        );
        const occurrence = mcpEventOccurrenceSchema.parse({
          eventId,
          name: mcpEventName,
          timestamp: timestampIso,
          data,
          cursor: String(seq),
        });
        const subscriptions = this.#activeSubscriptionsFor(
          state.root,
          ownerApp,
          now,
        );
        this.#tasksChanged();
        return {
          completed: [],
          emitted: { occurrence, subscriptions },
        };
      }
      return {
        completed:
          input.scope === 'agent'
            ? this.#stopAgent(input.chat, state)
            : this.#stopActivity(state),
        emitted: null,
      };
    });
  }

  changeActivityControl(value: unknown): readonly CompletedTaskUsage[] {
    return this.changeActivityControlWithEvents(value).completed;
  }

  markDirectiveDelivered(thread: string, directiveId: string): boolean {
    const key = chatKeySchema.parse(thread);
    const id = z.uuid().parse(directiveId);
    return this.#storage.transactionSync(() => {
      const updated = this.#one(
        `UPDATE cloud_monitor_v1_chats
        SET steer_state = 'delivered', steer_at = ?
        WHERE id = ? AND steer_id = ? AND steer_state = 'pending'
        RETURNING id`,
        Date.now(),
        key,
        id,
      );
      if (updated === undefined) return false;
      this.#tasksChanged();
      return true;
    });
  }

  /**
   * Stop the live task family owning `thread` from a connected browser tab,
   * using the same Stop transition as Monitor's Stop task action.
   */
  stopActivityForThread(thread: string): {
    readonly completed: readonly CompletedTaskUsage[];
    readonly threads: readonly string[];
  } | null {
    const key = chatKeySchema.parse(thread);
    return this.#storage.transactionSync(() => {
      const state = this.#findActivityControlState(key);
      if (state === null) return null;
      const completed = this.#stopActivity(state);
      const children = this.#streams(state.root, state.rootRevision).slice(1);
      const threads = this.#sameCreation(state.root, state.rootRevision)
        ? [state.root, ...children]
        : children;
      return { completed, threads };
    });
  }

  activityWorkRejection(
    thread: string,
    revision?: number,
  ): ActivityRejection | undefined {
    const state = this.#findActivityControlState(thread);
    if (state === null)
      return {
        state: 'rejected',
        code: 'activity-unavailable',
        message: trackingRecovery,
      };
    const control = projectActivityControl(state);
    if (control.stop_id !== undefined) return this.#stoppedWork(control);
    if (revision === undefined || revision === control.revision)
      return undefined;
    if (revision >= state.createdRevision && revision < control.revision)
      return this.#stoppedWork(control);
    return {
      state: 'rejected',
      code: 'activity-control-changed',
      message:
        'The task changed before this call was dispatched. Check the activity_id.',
      control,
    };
  }

  #stoppedWork(control?: ActivityControl): ActivityRejection {
    return {
      state: 'rejected',
      code: 'activity-stopped',
      message: 'The user stopped this task.',
      ...(control === undefined ? {} : { control }),
    };
  }

  #binding(
    session: z.infer<typeof sessionRowSchema>,
    thread: string,
    includeAnalyticsRoot = false,
  ): Extract<StoreTrackingResult, { state: 'linked' }> {
    const worker = this.#worker(thread);
    const rootAvailable =
      worker === undefined ||
      this.#sameCreation(worker.root, worker.root_revision);
    const row = this.#one(
      `SELECT ${savedTaskExpression} AS saved_task, activity_report, done_note,
      agent_name, created_revision,
      steer_id, steer_text, steer_state, steer_at, steer_reply
      FROM cloud_monitor_v1_chats WHERE id = ?`,
      thread,
    );
    const chat = savedActivityRowSchema.optional().parse(row);
    const details = (() => {
      if (chat?.agent_name == null) return {};
      const state = this.#controlState(thread, chat, worker);
      const identity = this.#agentPosition(thread, worker);
      const includeRoster =
        worker === undefined &&
        (state.directive?.state === 'pending' ||
          state.directive?.state === 'delivered');
      return {
        task: chat.saved_task,
        report: state.report,
        control: projectActivityControl(state),
        ...identity,
        ...(includeRoster
          ? { roster: this.#familyRoster(state.root, state.rootRevision) }
          : {}),
        ...(!includeAnalyticsRoot || !rootAvailable
          ? {}
          : {
              analyticsRoot: {
                thread: state.root,
                revision: state.rootRevision,
              },
            }),
      };
    })();
    return {
      state: 'linked',
      native: session.native ?? session.retired_native,
      session_id: session.session_id,
      thread,
      ...(worker === undefined
        ? {}
        : {
            parent_thread: worker.parent,
            root_thread: worker.root,
            root_available: rootAvailable,
          }),
      ...details,
    };
  }

  #routedThread(
    session: z.infer<typeof sessionRowSchema>,
    activity: string,
  ): string | undefined {
    const routed = this.#activity(activity);
    return routed?.session_id === session.session_id
      ? routed.thread
      : undefined;
  }

  #sessionThreads(
    session: z.infer<typeof sessionRowSchema>,
  ): readonly string[] {
    // Also check the mappings for sessions last written by an older Worker.
    return this.#sql
      .exec(
        'SELECT DISTINCT thread FROM cloud_monitor_v1_activities WHERE session_id = ? LIMIT 2',
        session.session_id,
      )
      .toArray()
      .map((row) => z.object({ thread: chatKeySchema }).parse(row).thread);
  }

  #ambiguousActivity(): TrackingResult {
    return {
      state: 'rejected',
      code: 'activity-ambiguous',
      message:
        'This session has tracked more than one activity stream. Supply the exact activity_id for your task or worker.',
    };
  }

  // A parent receipt can include progress, never a worker binding. Walk
  // the exact saved edges, including their generations, all the way to the
  // root. Sharing a root or a session alone does not establish descent.
  #delegatedProgress(
    parent: string,
    target: z.infer<typeof activityRowSchema>,
  ): Extract<TrackingResult, { state: 'linked' }>['delegated_progress'] {
    if (target.thread === parent) return;
    const state = this.#findActivityControlState(target.thread);
    if (state === null) return;
    let ancestor = false;
    let current = target.thread;
    for (let depth = 0; current !== state.root; depth++) {
      if (depth >= maxWorkerDepth) return;
      const edge = this.#worker(current);
      if (
        edge === undefined ||
        !this.#sameCreation(edge.parent, edge.parent_revision)
      )
        return;
      current = edge.parent;
      if (current === parent) ancestor = true;
    }
    if (!ancestor || !this.#sameCreation(current, state.rootRevision)) return;
    const latest = this.#one(
      'SELECT * FROM cloud_monitor_v1_requests WHERE chat = ? ORDER BY seq DESC LIMIT 1',
      target.thread,
    );
    const request = requestRowSchema.optional().parse(latest);
    const { count } = countSchema.parse(
      this.#one(
        'SELECT COUNT(*) AS count FROM cloud_monitor_v1_requests WHERE chat = ?',
        target.thread,
      ),
    );
    return {
      status:
        state.stop?.pending_id != null
          ? 'stopped'
          : (state.report?.state ?? 'working'),
      retained_requests: count,
      latest_request:
        request === undefined
          ? null
          : {
              operation: request.operation,
              status: request.status,
              at: request.at,
            },
    };
  }

  #resolveActivity(
    input: Extract<TrackingRequest, { kind: 'resolve' | 'recover' }>,
    session: z.infer<typeof sessionRowSchema> | undefined,
    routedThread: string | undefined,
    includeAnalyticsRoot: boolean,
  ): StoreTrackingResult {
    const unavailable: TrackingResult = {
      state: 'rejected',
      code: 'activity-unavailable',
      message:
        'No registered activity matches this request. ' + trackingRecovery,
    };
    if (session === undefined) return unavailable;
    const exact = input.kind === 'resolve' && input.activity !== null;
    if (!exact && session.shared === 1) return this.#ambiguousActivity();
    const threads = exact ? [routedThread] : this.#sessionThreads(session);
    const [thread] = threads;
    if (
      threads.length > 1 ||
      (!exact && thread !== undefined && thread !== session.thread)
    )
      return this.#ambiguousActivity();
    if (thread === undefined || !this.#registered(thread)) return unavailable;
    const binding = this.#binding(session, thread, includeAnalyticsRoot);
    if (input.kind === 'resolve' && input.delegated_activity !== undefined) {
      if (!exact || input.native === null || session.native !== input.native)
        return delegatedUnavailable;
      const target = this.#activity(input.delegated_activity);
      if (target === undefined) return delegatedUnavailable;
      // Both exact IDs already resolve in the same session. Crossing into
      // another session still requires an unambiguous parent.
      if (
        target.session_id !== session.session_id &&
        (session.shared === 1 ||
          session.thread !== thread ||
          this.#sessionThreads(session).length !== 1)
      )
        return delegatedUnavailable;
      const progress = this.#delegatedProgress(thread, target);
      if (progress === undefined) return delegatedUnavailable;
      return { ...binding, delegated_progress: progress };
    }
    if (input.kind !== 'recover') return binding;
    const { recovery_activity_id } = z
      .object({ recovery_activity_id: z.uuid().nullable() })
      .parse(
        this.#one(
          'SELECT recovery_activity_id FROM cloud_monitor_v1_chats WHERE id = ?',
          thread,
        ),
      );
    if (recovery_activity_id !== null)
      return { ...binding, activity_id: recovery_activity_id };
    if (this.#activity(input.activity) !== undefined) return unavailable;
    this.#sql.exec(
      'INSERT INTO cloud_monitor_v1_activities (activity, session_id, thread) VALUES (?, ?, ?)',
      input.activity,
      session.session_id,
      thread,
    );
    this.#sql.exec(
      'UPDATE cloud_monitor_v1_chats SET recovery_activity_id = ? WHERE id = ?',
      input.activity_id,
      thread,
    );
    return { ...binding, activity_id: input.activity_id };
  }

  /** Resolve account-local activity routing before dispatch. */
  track(
    value: unknown,
    onTaskCompleted?: (completed: CompletedTaskUsage) => void,
    includeAnalyticsRoot = false,
    app?: AppUsageIdentity,
    ownerApp?: string,
  ): StoreTrackingResult {
    const input = trackingRequestSchema.parse(value);
    const completed: CompletedTaskUsage[] = [];
    const result = this.#storage.transactionSync<StoreTrackingResult>(() => {
      if (input.kind === 'deliver_directive') {
        const session = this.#session(input.session_id);
        const mapped = this.#one(
          'SELECT activity FROM cloud_monitor_v1_activities WHERE session_id = ? AND thread = ? LIMIT 1',
          input.session_id,
          input.thread,
        );
        if (
          session === undefined ||
          mapped === undefined ||
          !this.#registered(input.thread)
        )
          return { state: 'rejected', message: trackingRecovery };
        this.markDirectiveDelivered(input.thread, input.directive_id);
        return this.#binding(session, input.thread);
      }
      if (input.kind === 'finish_file') {
        const session = this.#session(input.session_id);
        const request = this.#request(input.request);
        const mapped = this.#one(
          'SELECT activity FROM cloud_monitor_v1_activities WHERE session_id = ? AND thread = ? LIMIT 1',
          input.session_id,
          input.thread,
        );
        if (
          session === undefined ||
          mapped === undefined ||
          request?.chat !== input.thread ||
          !this.#registered(input.thread)
        )
          return { state: 'rejected', message: trackingRecovery };
        if (request.status !== 'running' && request.status !== input.status)
          return { state: 'rejected', message: trackingRecovery };
        this.finish(input.request, input.status);
        return this.#binding(session, input.thread);
      }
      if (input.kind === 'update' || input.kind === 'begin_file') {
        const session = this.#session(input.session_id);
        if (session === undefined)
          return { state: 'rejected', message: trackingRecovery };
        if (input.activity === null && session.shared === 1)
          return this.#ambiguousActivity();
        const threads =
          input.activity === null
            ? this.#sessionThreads(session)
            : [this.#routedThread(session, input.activity)];
        const [thread] = threads;
        if (
          threads.length > 1 ||
          (input.activity === null &&
            thread !== undefined &&
            thread !== session.thread)
        )
          return this.#ambiguousActivity();
        if (thread === undefined || !this.#registered(thread))
          return { state: 'rejected', message: trackingRecovery };
        if (input.kind === 'update')
          return this.#updateActivity(session, thread, input, app, (item) => {
            completed.push(item);
          });
        const rejection = this.activityWorkRejection(
          thread,
          input.control_revision,
        );
        if (rejection !== undefined) return rejection;
        this.seen(
          { thread },
          input.operation,
          null,
          input.request,
          null,
          input.control_revision,
          null,
          null,
          app,
        );
        return this.#binding(session, thread);
      }

      let session: z.infer<typeof sessionRowSchema> | undefined;
      let monitorThread: string | undefined;
      const requestedActivity =
        input.kind === 'resolve' ? input.activity : null;
      if (requestedActivity !== null) {
        const routed = this.#activity(requestedActivity);
        if (routed !== undefined) {
          session = this.#session(routed.session_id);
          monitorThread = routed.thread;
        }
      } else if (input.native !== null) {
        const found = this.#one(
          'SELECT * FROM cloud_monitor_v1_sessions WHERE native = ?',
          input.native,
        );
        if (found !== undefined) session = sessionRowSchema.parse(found);
      }
      if (
        session !== undefined &&
        input.native !== null &&
        (session.native ?? session.retired_native) !== input.native
      ) {
        if (input.kind === 'resolve' && input.delegated_activity !== undefined)
          return delegatedUnavailable;
        return {
          state: 'rejected',
          message:
            'The activity_id belongs to a different conversation. ' +
            trackingRecovery,
        };
      }
      if (input.kind === 'resolve' || input.kind === 'recover')
        return this.#resolveActivity(
          input,
          session,
          monitorThread,
          includeAnalyticsRoot,
        );

      return this.#connect(
        input,
        session,
        app,
        ownerApp ?? app?.app_connection_key,
      );
    });
    for (const item of completed) onTaskCompleted?.(item);
    return result;
  }

  #updateActivity(
    session: z.infer<typeof sessionRowSchema>,
    thread: string,
    input: Extract<TrackingRequest, { kind: 'update' }>,
    app: AppUsageIdentity | undefined,
    onCompleted: (completed: CompletedTaskUsage) => void,
  ): TrackingResult {
    const state = this.#findActivityControlState(thread);
    if (state === null) return { state: 'rejected', message: trackingRecovery };
    const control = projectActivityControl(state);
    if (input.report?.state === 'stopped') {
      if (state.stop === undefined || input.stop_id !== state.stop.id)
        return {
          state: 'rejected',
          code: 'activity-control-changed',
          message:
            'The acknowledgment does not match a user Stop for this task.',
          control,
        };
      const note =
        state.report?.state === 'stopped' && input.report.note !== undefined
          ? JSON.stringify(input.report)
          : null;
      const acknowledged = this.#one(
        `UPDATE cloud_monitor_v1_chats SET activity_stop_id = NULL,
          activity_report = COALESCE(?, activity_report),
          done_note = CASE WHEN ? IS NULL THEN done_note ELSE NULL END
          WHERE id = ? AND activity_stop_id = ? RETURNING id`,
        note,
        note,
        thread,
        input.stop_id,
      );
      if (acknowledged !== undefined) this.#tasksChanged();
      return this.#binding(session, thread);
    }
    if (control.stop_id !== undefined) return this.#stoppedWork(control);

    const priorRow = this.#one(
      'SELECT agent_name, activity_report, done_note, usage_client, run_started_at, usage_app, chat_url, chat_link_edited FROM cloud_monitor_v1_chats WHERE id = ?',
      thread,
    );
    const parsedPrior =
      priorRow === undefined
        ? undefined
        : taskUsageRowSchema.extend(chatLinkRowSchema.shape).parse(priorRow);
    const prior =
      parsedPrior === undefined
        ? undefined
        : {
            ...parsedPrior,
            activity_report: storedReport(parsedPrior),
          };
    const now = Date.now();
    const task = input.task ?? null;
    const hasReport = input.report !== undefined;
    let report: string | null = null;
    if (input.report !== undefined)
      report =
        input.report.state === 'done'
          ? '{"state":"done"}'
          : JSON.stringify(input.report);
    const doneNote =
      input.report?.state === 'done' ? (input.report.note ?? null) : null;
    const rawHost = prior?.usage_client ?? null;
    const savedHost = agentHost(rawHost);
    const nextHost = nextStoredHost(rawHost, input.usage_client ?? null);
    const chatUrl =
      prior === undefined
        ? null
        : mergeAutomaticChatUrl(prior, input.chat_url ?? null);
    const resetStart =
      input.report?.state === 'working' &&
      prior?.activity_report !== null &&
      prior?.activity_report !== undefined &&
      prior.activity_report.state !== 'working'
        ? now
        : null;
    const changed =
      this.#one(
        `UPDATE cloud_monitor_v1_chats
      SET label = COALESCE(${legacyLabelSql('?')}, label),
      description = COALESCE(?, description), activity_report = COALESCE(?, activity_report),
      done_note = CASE WHEN ? THEN ? ELSE done_note END,
      chat_url = ?,
      usage_client = ?,
      run_started_at = COALESCE(?, run_started_at),
      usage_app = CASE WHEN ? IS NULL THEN usage_app ELSE ? END
      WHERE id = ? AND (${savedTaskExpression} IS NOT COALESCE(?, ${savedTaskExpression})
        OR activity_report IS NOT COALESCE(?, activity_report)
        OR (? AND done_note IS NOT ?)
        OR chat_url IS NOT ?)
      RETURNING id`,
        task,
        task,
        task,
        report,
        Number(hasReport),
        doneNote,
        chatUrl,
        nextHost,
        resetStart,
        resetStart,
        resetStart === null || app === undefined
          ? null
          : JSON.stringify({ app, runStartedAt: resetStart }),
        thread,
        task,
        report,
        Number(hasReport),
        doneNote,
        chatUrl,
      ) !== undefined;
    let directiveChanged = false;
    const reportNote =
      input.report !== undefined && 'note' in input.report
        ? input.report.note
        : undefined;
    const rawReply = input.directive_reply ?? reportNote ?? input.task;
    const trimmedReply = rawReply?.trim().slice(0, 300).trim();
    const nextReply =
      trimmedReply === undefined || trimmedReply === '' ? null : trimmedReply;
    if (input.directive_id !== undefined) {
      const acked = this.#one(
        `UPDATE cloud_monitor_v1_chats
        SET steer_state = 'acknowledged',
          steer_reply = COALESCE(?, steer_reply),
          steer_at = ?
        WHERE id = ? AND steer_id = ?
          AND (steer_state IN ('pending', 'delivered')
            OR (? IS NOT NULL AND steer_reply IS NOT ?))
        RETURNING id`,
        nextReply,
        now,
        thread,
        input.directive_id,
        nextReply,
        nextReply,
      );
      if (acked !== undefined) directiveChanged = true;
    } else if (input.task !== undefined) {
      const acked = this.#one(
        `UPDATE cloud_monitor_v1_chats
        SET steer_state = 'acknowledged',
          steer_reply = COALESCE(?, steer_reply),
          steer_at = ?
        WHERE id = ? AND steer_state IN ('pending', 'delivered')
        RETURNING id`,
        nextReply,
        now,
        thread,
      );
      if (acked !== undefined) directiveChanged = true;
    }
    if (input.forward_directives !== undefined) {
      if (thread !== state.root)
        return {
          state: 'rejected',
          message: 'Only the main agent can forward directives to sub-agents.',
        };
      const familyThreads = new Set(
        this.#streams(state.root, state.rootRevision),
      );
      for (const forwarded of input.forward_directives) {
        if (forwarded.thread === thread || !familyThreads.has(forwarded.thread))
          continue;
        const updatedChild = this.#one(
          `UPDATE cloud_monitor_v1_chats
          SET steer_id = ?, steer_text = ?, steer_state = 'pending',
            steer_at = ?, steer_reply = NULL
          WHERE id = ?
            AND activity_stop_id IS NULL
            AND (activity_report IS NULL OR json_extract(activity_report, '$.state') = 'working')
          RETURNING id`,
          crypto.randomUUID(),
          forwarded.instruction,
          now,
          forwarded.thread,
        );
        if (updatedChild !== undefined) directiveChanged = true;
      }
    }
    if (changed || directiveChanged) this.#tasksChanged();
    else if (nextHost !== rawHost) {
      this.#sql.exec(
        'UPDATE cloud_monitor_v1_chats SET usage_client = ? WHERE id = ?',
        nextHost,
        thread,
      );
      if (agentHost(nextHost) !== savedHost) this.#tasksChanged();
    }
    let outcome: CompletedTaskUsage['outcome'] | null = null;
    if (input.report?.state === 'done') outcome = 'completed';
    else if (input.report?.state === 'needs_help') outcome = 'halted';
    if (outcome !== null && prior !== undefined) {
      const completed = completedTaskUsage(
        prior,
        outcome,
        now,
        nextHost ?? undefined,
      );
      if (completed !== null) onCompleted(completed);
    }
    return this.#binding(session, thread);
  }

  #connect(
    input: Extract<TrackingRequest, { kind: 'connect' }>,
    existingSession: z.infer<typeof sessionRowSchema> | undefined,
    app: AppUsageIdentity | undefined,
    ownerApp: string | undefined,
  ): TrackingResult {
    if (this.#activity(input.activity) !== undefined)
      return {
        state: 'rejected',
        message:
          'This activity registration already exists. ' + trackingRecovery,
      };
    const session: z.infer<typeof sessionRowSchema> = existingSession ?? {
      session_id: crypto.randomUUID(),
      thread: crypto.randomUUID().replaceAll('-', ''),
      native: input.native,
      retired_native: null,
      shared: 0,
    };
    let thread = session.thread;
    let worker: z.infer<typeof workerRowSchema> | undefined;
    if (input.parent_activity !== undefined) {
      const parent = this.#activity(input.parent_activity);
      if (parent === undefined || !this.#registered(parent.thread))
        return {
          state: 'rejected',
          message:
            'The parent activity is not available in this account. Verify the current immediate parent_activity_id with your parent before trying to register again.',
        };
      const parentRevision = this.#creationRevision(parent.thread);
      if (parentRevision === null)
        throw new Error('The parent activity disappeared.');
      const parentWorker = this.#worker(parent.thread);
      const depth = (parentWorker?.depth ?? 0) + 1;
      const root = parentWorker?.root ?? parent.thread;
      const rootRevision = parentWorker?.root_revision ?? parentRevision;
      if (!this.#sameCreation(root, rootRevision))
        return {
          state: 'rejected',
          message:
            'The worker root is no longer available. Verify the current immediate parent_activity_id with your parent before trying to register again.',
        };
      const count = countSchema.parse(
        this.#one(
          'SELECT COUNT(*) AS count FROM cloud_monitor_v1_workers WHERE root = ? AND root_revision = ?',
          root,
          rootRevision,
        ),
      ).count;
      const sessionCount = countSchema.parse(
        this.#one(
          'SELECT COUNT(DISTINCT thread) AS count FROM cloud_monitor_v1_activities WHERE session_id = ?',
          session.session_id,
        ),
      ).count;
      if (
        depth > maxWorkerDepth ||
        count >= workerLimit - 1 ||
        sessionCount >= workerLimit
      )
        throw new Error('The worker tree exceeds its depth or stream budget.');
      if (existingSession !== undefined)
        thread = crypto.randomUUID().replaceAll('-', '');
      worker = {
        thread,
        parent: parent.thread,
        root,
        parent_revision: parentRevision,
        root_revision: rootRevision,
        depth,
      };
    }

    if (worker !== undefined && worker.root !== worker.parent) {
      const rootRejection = this.activityWorkRejection(worker.root);
      if (rootRejection?.code === 'activity-stopped')
        return this.#stoppedWork();
      if (rootRejection !== undefined) return rootRejection;
    }
    const previous = this.#findActivityControlState(worker?.parent ?? thread);
    if (previous !== null) {
      const control = projectActivityControl(previous);
      // A new worker cannot receive its parent's acknowledgment token.
      if (control.stop_id !== undefined)
        return this.#stoppedWork(worker === undefined ? control : undefined);
    }

    const at = Date.now();
    if (existingSession === undefined)
      this.#sql.exec(
        'INSERT INTO cloud_monitor_v1_sessions (session_id, thread, native, created_at) VALUES (?, ?, ?, ?)',
        session.session_id,
        session.thread,
        session.native,
        at,
      );
    if (worker !== undefined)
      this.#sql.exec(
        'INSERT INTO cloud_monitor_v1_workers VALUES (?, ?, ?, ?, ?, ?)',
        worker.thread,
        worker.parent,
        worker.root,
        worker.parent_revision,
        worker.root_revision,
        worker.depth,
      );
    if (thread !== session.thread && session.shared === 0)
      this.#sql.exec(
        'UPDATE cloud_monitor_v1_sessions SET shared = 1 WHERE session_id = ?',
        session.session_id,
      );
    const createdChat = this.#ensureChat(thread, at, false);
    const savedLink = chatLinkRowSchema
      .extend({
        usage_client: nullableText,
        agent_name: nullableText,
        saved_task: z.string(),
        run_started_at: integer.nullable(),
      })
      .parse(
        this.#one(
          `SELECT chat_url, chat_link_edited, usage_client, agent_name, run_started_at,
            ${savedTaskExpression} AS saved_task FROM cloud_monitor_v1_chats WHERE id = ?`,
          thread,
        ),
      );
    const chatUrl = mergeAutomaticChatUrl(savedLink, input.chat_url);
    const nextHost = nextStoredHost(
      savedLink.usage_client,
      input.usage_client ?? null,
    );
    const startsRun =
      savedLink.agent_name === null || savedLink.saved_task !== input.task;
    const runStartedAt = startsRun ? at : (savedLink.run_started_at ?? at);
    this.#sql.exec(
      `UPDATE cloud_monitor_v1_chats
      SET label = ${legacyLabelSql('?')}, description = ?, agent_name = ?,
      last_at = MAX(last_at, ?),
      activity_report = CASE WHEN ? THEN ? ELSE activity_report END,
      done_note = CASE WHEN ? THEN NULL ELSE done_note END,
      run_started_at = ?,
      usage_client = ?,
      usage_app = CASE WHEN ? THEN ? ELSE usage_app END,
      owner_app = COALESCE(?, owner_app),
      chat_url = ?
      WHERE id = ?`,
      input.task,
      input.task,
      input.task,
      input.agent,
      at,
      Number(startsRun),
      JSON.stringify({ state: 'working' }),
      Number(startsRun),
      runStartedAt,
      nextHost,
      Number(startsRun || app !== undefined),
      app === undefined ? null : JSON.stringify({ app, runStartedAt }),
      ownerApp ?? null,
      chatUrl,
      thread,
    );
    this.#sql.exec(
      'INSERT INTO cloud_monitor_v1_activities (activity, session_id, thread) VALUES (?, ?, ?)',
      input.activity,
      session.session_id,
      thread,
    );
    // Run chat-cap eviction after inserting the activity so `session.session_id`
    // is anchored to `thread` and cannot be pruned when an older thread on the
    // same session is evicted.
    if (createdChat) this.#evictExcessChats(thread);
    this.#touchRoot(worker ?? this.#worker(thread), at);
    this.#tasksChanged();
    return this.#binding(session, thread);
  }

  #registered(chat: string): boolean {
    const row = this.#one(
      'SELECT agent_name FROM cloud_monitor_v1_chats WHERE id = ?',
      chatKeySchema.parse(chat),
    );
    return (
      row !== undefined &&
      z.object({ agent_name: nullableText }).parse(row).agent_name !== null
    );
  }

  #touchRoot(
    worker: z.infer<typeof workerRowSchema> | undefined,
    at: number,
  ): void {
    if (worker !== undefined)
      this.#sql.exec(
        'UPDATE cloud_monitor_v1_chats SET last_at = MAX(last_at, ?) WHERE id = ? AND created_revision = ?',
        at,
        worker.root,
        worker.root_revision,
      );
  }

  linkChat(value: unknown): void {
    const input = chatLinkSchema.parse(value);
    this.#storage.transactionSync(() => {
      if (this.getChat(input.chat) === null)
        throw new PublicMonitorError('Chat not found in this account.');
      this.#sql.exec(
        'UPDATE cloud_monitor_v1_chats SET chat_url = ?, chat_link_edited = 1 WHERE id = ?',
        input.chat_url,
        input.chat,
      );
      this.#tasksChanged();
    });
  }

  /** The Chrome tab ID recorded for the request that supplied `view` on `browser`. */
  tabForView(browser: string, view: string): number | null {
    const row = this.#one(
      `SELECT request.tab
      FROM cloud_monitor_v1_actions AS action
      JOIN cloud_monitor_v1_requests AS request ON request.id = action.request
      WHERE action.result_view = ? AND request.browser = ?
      LIMIT 1`,
      z.uuid().parse(view),
      z.uuid().parse(browser),
    );
    return row === undefined
      ? null
      : z.object({ tab: integer.nullable() }).parse(row).tab;
  }

  seen(
    context: BrowserSeen,
    operation: string,
    browser: string | null,
    requestId?: string,
    action: MonitorAction | null = null,
    controlRevision?: number,
    attached: MonitorAttachedFile | null = null,
    tab: number | null = null,
    app?: AppUsageIdentity,
  ): number {
    const declared = browserSeenSchema.parse(context);
    const file = monitorAttachedFileSchema.nullable().parse(attached);
    const chat = declared.thread;
    const target = z.uuid().nullable().parse(browser);
    const name = z.string().min(1).max(128).parse(operation);
    const id =
      requestId === undefined ? crypto.randomUUID() : z.uuid().parse(requestId);
    const acted = monitorActionSchema.nullable().parse(action);
    const tabId = integer.nullable().parse(tab);
    return this.#storage.transactionSync(() => {
      const existing = this.#request(id);
      if (existing !== null || this.#deletedRequest(id))
        throw new PublicMonitorError(
          'Request identity was already admitted; browser input cannot be replayed.',
        );
      const at = Date.now();
      if (
        controlRevision !== undefined &&
        this.activityWorkRejection(chat, controlRevision) !== undefined
      )
        throw new PublicMonitorError(
          'The task changed before work was admitted.',
        );
      this.#ensureChat(chat, at);
      if (controlRevision !== undefined) {
        const reactivated = this.#one(
          `UPDATE cloud_monitor_v1_chats
            SET activity_report = '{"state":"working"}', done_note = NULL,
              run_started_at = ?, usage_app = ?
            WHERE id = ? AND activity_report IS NOT NULL
              AND json_extract(activity_report, '$.state') <> 'working'
            RETURNING id`,
          at,
          app === undefined ? null : JSON.stringify({ app, runStartedAt: at }),
          chat,
        );
        if (reactivated !== undefined) this.#tasksChanged();
      }
      this.#sql.exec(
        `INSERT INTO cloud_monitor_v1_requests
        (id, chat, browser, operation, at, status, capture_state, caption_title, caption, attached_file, tab)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
        id,
        chat,
        target,
        name,
        at,
        requestId === undefined ? 'completed' : 'running',
        declared.caption_title ?? null,
        declared.caption ?? null,
        file === null ? null : JSON.stringify(file),
        tabId,
      );
      if (acted !== null)
        this.#sql.exec(
          'INSERT INTO cloud_monitor_v1_actions (request, view, points, failed_from) VALUES (?, ?, ?, ?)',
          id,
          acted.view,
          JSON.stringify(acted.points),
          acted.failedFrom ?? null,
        );
      this.#sql.exec(
        'UPDATE cloud_monitor_v1_chats SET last_at = ? WHERE id = ?',
        at,
        chat,
      );
      this.#touchRoot(this.#worker(chat), at);
      this.#evictExcessRequests(id);
      const admitted = this.#request(id);
      if (admitted === null)
        throw new Error('Request admission was not persisted.');
      return admitted.seq;
    });
  }

  /** Whether the admitted step is still recorded. */
  admitted(requestId: string): boolean {
    return this.#request(z.uuid().parse(requestId)) !== null;
  }

  finish(
    requestId: string,
    status: 'completed' | 'failed' | 'unknown',
    effect: RequestEffect = { view: null, attempted: true, keepTab: false },
  ): void {
    const id = z.uuid().parse(requestId);
    const result = z.enum(['completed', 'failed', 'unknown']).parse(status);
    const supplied = z.uuid().nullable().parse(effect.view);
    const failedFrom = monitorActionSchema.shape.failedFrom.parse(
      effect.failedFrom,
    );
    const producedTab =
      effect.tab === undefined ? null : integer.nullable().parse(effect.tab);
    this.#storage.transactionSync(() => {
      if (this.#request(id) === null) {
        // A task deletion removes its admission while browser work still settles.
        if (this.#deletedRequest(id)) return;
        throw new Error('Request was not admitted.');
      }
      const keepTab = effect.keepTab ?? effect.attempted;
      this.#sql.exec(
        `UPDATE cloud_monitor_v1_requests
        SET status = ?, tab = CASE WHEN ? = 0 THEN NULL ELSE COALESCE(?, tab) END
        WHERE id = ?`,
        result,
        keepTab ? 1 : 0,
        producedTab,
        id,
      );
      // A request that attempted no input did not act: forget where it aimed.
      if (!effect.attempted)
        this.#sql.exec(
          'DELETE FROM cloud_monitor_v1_actions WHERE request = ?',
          id,
        );
      else if (result !== 'completed' && failedFrom !== undefined)
        this.#sql.exec(
          'UPDATE cloud_monitor_v1_actions SET failed_from = ? WHERE request = ?',
          failedFrom,
          id,
        );
      if (supplied !== null)
        this.#sql.exec(
          `INSERT INTO cloud_monitor_v1_actions (request, result_view) VALUES (?, ?)
          ON CONFLICT(request) DO UPDATE SET result_view = excluded.result_view`,
          id,
          supplied,
        );
    });
  }

  browser(
    id: string,
    version: string,
    online: boolean,
    platform?: BrowserPlatform,
  ): void {
    const key = z.uuid().parse(id);
    const build = z.string().max(32).parse(version);
    const active = z.boolean().parse(online);
    this.#storage.transactionSync(() => {
      const browser = this.getBrowser(key);
      if (browser === null && this.#count('cloud_monitor_v1_browsers') >= 128)
        throw new Error(
          'Monitor supports at most 128 browser installations per account.',
        );
      this.#sql.exec(
        `INSERT INTO cloud_monitor_v1_browsers (id, version, online, last_seen, platform, name_revision)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET version = excluded.version,
        online = excluded.online, last_seen = excluded.last_seen,
        platform = COALESCE(excluded.platform, cloud_monitor_v1_browsers.platform)`,
        key,
        build,
        active ? 1 : 0,
        Date.now(),
        platform ?? null,
        browser?.naming.revision ?? crypto.randomUUID(),
      );
    });
  }

  recordBrowserProtocolAttempt(
    browser: string,
    attempt: Omit<BrowserProtocolAttempt, 'attemptedAt'>,
  ): void {
    const value = browserProtocolAttemptSchema.parse({
      ...attempt,
      attemptedAt: Date.now(),
    });
    this.#sql.exec(
      'UPDATE cloud_monitor_v1_browsers SET protocol_attempt = ?, last_seen = ? WHERE id = ?',
      JSON.stringify(value),
      value.attemptedAt,
      z.uuid().parse(browser),
    );
  }

  /** Reserve a stable default for an existing installation on this account. */
  assignBrowserDefaultName(browser: string, email: string): boolean {
    const id = z.uuid().parse(browser);
    const identity = browserProfileEmailSchema.parse(email);
    return this.#storage.transactionSync(() => {
      const current = this.getBrowser(id);
      if (current === null || current.naming.defaultName !== undefined)
        return false;
      const usedNames = new Set(
        this.#sql
          .exec(
            'SELECT default_name FROM cloud_monitor_v1_browsers WHERE default_name IS NOT NULL',
          )
          .toArray()
          .map(
            (row) =>
              z.object({ default_name: browserDefaultNameSchema }).parse(row)
                .default_name,
          ),
      );
      let name = identity;
      for (let device = 2; usedNames.has(name); device++)
        name = `${identity} - Device ${String(device)}`;
      this.#sql.exec(
        'UPDATE cloud_monitor_v1_browsers SET default_name = ? WHERE id = ?',
        name,
        id,
      );
      return true;
    });
  }

  renameBrowser(value: unknown): BrowserRenameResult {
    const input = browserRenameSchema.parse(value);
    return this.#storage.transactionSync(() => {
      const browser = this.getBrowser(input.browser);
      if (browser === null || browser.access.state === 'removed')
        return { status: 'missing' };
      if (browser.naming.revision !== input.revision)
        return { status: 'conflict', browser };
      const revision = crypto.randomUUID();
      this.#sql.exec(
        'UPDATE cloud_monitor_v1_browsers SET nickname = ?, name_revision = ? WHERE id = ? AND name_revision = ?',
        input.nickname,
        revision,
        input.browser,
        input.revision,
      );
      return {
        status: 'saved',
        browser: {
          ...browser,
          naming: { ...browser.naming, nickname: input.nickname, revision },
        },
      };
    });
  }

  #browserGrant(
    browser: string,
  ): z.infer<typeof browserGrantRowSchema> | undefined {
    const row = this.#one(
      'SELECT revision, session_id, expires_at, auth_after, removal_reason FROM cloud_monitor_v1_browser_grants WHERE browser = ?',
      browser,
    );
    return row === undefined ? undefined : browserGrantRowSchema.parse(row);
  }

  #writeBrowserGrant(
    browser: string,
    session: BrowserGrantSession | null,
    authAfter: number,
    removalReason?: 'uninstall-reported',
  ): string {
    const revision = crypto.randomUUID();
    this.#sql.exec(
      `INSERT INTO cloud_monitor_v1_browser_grants
      (browser, revision, session_id, expires_at, auth_after, changed_at, removal_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(browser) DO UPDATE SET revision = excluded.revision,
      session_id = excluded.session_id, expires_at = excluded.expires_at,
      auth_after = excluded.auth_after, changed_at = excluded.changed_at,
      uninstall_key = NULL, removal_reason = excluded.removal_reason`,
      browser,
      revision,
      session?.id ?? null,
      session?.expiresAt ?? null,
      authAfter,
      Date.now(),
      removalReason ?? null,
    );
    return revision;
  }

  /** Only the explicit enrollment route may turn a fresh sign-in into access. */
  authorizeBrowser(
    browser: string,
    session: BrowserGrantSession,
    authTime: number,
  ): 'enrolled' | 'reauthorized' | 'stale' {
    return this.#storage.transactionSync(() => {
      const prior = this.#browserGrant(browser);
      if (prior !== undefined && authTime <= prior.auth_after) return 'stale';
      const existing = this.getBrowser(browser);
      if (existing === null) this.browser(browser, '', false);
      else
        this.#sql.exec(
          'UPDATE cloud_monitor_v1_browsers SET last_seen = ? WHERE id = ?',
          Date.now(),
          browser,
        );
      this.#writeBrowserGrant(browser, session, authTime);
      return prior === undefined && existing === null
        ? 'enrolled'
        : 'reauthorized';
    });
  }

  /** Upgrade a previously admitted socket with its proven session binding. */
  migrateBrowserGrant(
    browser: string,
    session: BrowserGrantSession,
  ): string | undefined {
    return this.#storage.transactionSync(() => {
      if (
        this.getBrowser(browser) === null ||
        this.#browserGrant(browser) !== undefined
      )
        return undefined;
      return this.#writeBrowserGrant(browser, session, 0);
    });
  }

  browserGrantRevision(browser: string, sessionId: string): string | undefined {
    const grant = this.#browserGrant(browser);
    if (
      grant?.session_id !== sessionId ||
      grant.expires_at === null ||
      grant.expires_at <= Date.now()
    )
      return undefined;
    return grant.revision;
  }

  expireBrowserGrantSession(sessionId: string): boolean {
    const now = Date.now();
    return (
      this.#sql
        .exec(
          `UPDATE cloud_monitor_v1_browser_grants SET expires_at = ?
        WHERE session_id = ? AND expires_at > ? RETURNING browser`,
          now,
          sessionId,
          now,
        )
        .toArray().length > 0
    );
  }

  /** Issue one removal-only key for this exact grant, retaining it on reconnect. */
  issueBrowserUninstallKey(
    browser: string,
    revision: string,
  ): string | undefined {
    const row = this.#one(
      `UPDATE cloud_monitor_v1_browser_grants
      SET uninstall_key = COALESCE(uninstall_key, ?)
      WHERE browser = ? AND revision = ? AND expires_at > ?
      RETURNING uninstall_key`,
      crypto.randomUUID(),
      browser,
      revision,
      Date.now(),
    );
    return row === undefined
      ? undefined
      : z.object({ uninstall_key: z.uuid() }).parse(row).uninstall_key;
  }

  reportBrowserUninstall(key: string): string | null {
    const row = this.#one(
      `SELECT browser, revision FROM cloud_monitor_v1_browser_grants
      WHERE uninstall_key = ?`,
      key,
    );
    if (row === undefined) return null;
    const { browser, revision } = browserRemoveSchema.parse(row);
    return this.removeBrowser({ browser, revision }, 'uninstall-reported')
      .status === 'removed'
      ? browser
      : null;
  }

  removeBrowser(
    value: unknown,
    removalReason?: 'uninstall-reported',
  ): BrowserRemoveResult {
    const { browser, revision } = browserRemoveSchema.parse(value);
    return this.#storage.transactionSync(() => {
      const current = this.getBrowser(browser);
      if (current === null || current.access.state === 'removed')
        return { status: 'missing' };
      if (current.access.revision !== revision) return { status: 'conflict' };
      this.#writeBrowserGrant(
        browser,
        null,
        Math.floor(Date.now() / 1_000),
        removalReason,
      );
      this.#sql.exec(
        'UPDATE cloud_monitor_v1_browsers SET online = 0 WHERE id = ?',
        browser,
      );
      return { status: 'removed' };
    });
  }

  /** Clear file availability without removing this browser's recorded activity. */
  clearBrowserFileReceipts(browserId: string, forgetFiles: () => void): void {
    const browser = z.uuid().parse(browserId);
    this.#storage.transactionSync(() => {
      this.#sql.exec(
        `UPDATE cloud_monitor_v1_images SET file_name = NULL, sha256 = NULL
        WHERE browser = ? AND (file_name IS NOT NULL OR sha256 IS NOT NULL)`,
        browser,
      );
      // An observation admitted before the clear cannot bring its file back.
      this.#sql.exec(
        `UPDATE cloud_monitor_v1_requests SET capture_state = 'unavailable'
        WHERE browser = ? AND capture_state = 'pending'`,
        browser,
      );
      forgetFiles();
    });
  }

  capture(
    browserId: string,
    requestId: string,
    observation: MonitorObservation,
    reason: CaptureReason | null = null,
  ): void {
    const browser = z.uuid().parse(browserId);
    const id = z.uuid().parse(requestId);
    const value = monitorObservationSchema.parse(observation);
    if (value.state === 'image' && value.file.browser !== browser)
      throw new PublicMonitorError(
        'Screenshot receipt belongs to another browser.',
      );
    this.#storage.transactionSync(() => {
      const request = this.#request(id);
      if (request?.browser !== browser)
        throw new PublicMonitorError(
          'Capture does not match an admitted browser request.',
        );
      if (
        request.capture_state === 'unavailable' &&
        value.state === 'unavailable'
      )
        return;
      if (request.capture_state === 'published' && value.state === 'image') {
        this.#checkReceipt(request, value);
        return;
      }
      if (request.capture_state !== 'pending')
        throw new PublicMonitorError(
          'Capture was already finalized or has an unknown result.',
        );
      if (value.state === 'unavailable') {
        this.#sql.exec(
          `UPDATE cloud_monitor_v1_requests SET capture_state = 'unavailable', capture_reason = ? WHERE id = ?`,
          reason,
          id,
        );
        this.#issue(request, { kind: 'capture', message: value.reason });
        return;
      }
      const file = value.file;
      this.#sql.exec(
        `INSERT INTO cloud_monitor_v1_images
        (id, chat, browser, operation, observed_at, title, url, bytes, object_key, seq, file_name, sha256, response_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        file.file_id,
        request.chat,
        browser,
        request.operation,
        Date.now(),
        value.title,
        value.url,
        file.size_bytes,
        `extension-file:${file.file_id}`,
        request.seq,
        file.file_name,
        file.sha256,
        value.response_status ?? null,
      );
      this.#sql.exec(
        `UPDATE cloud_monitor_v1_chats SET latest_image = ?, latest_seq = ? WHERE id = ? AND latest_seq < ?`,
        file.file_id,
        request.seq,
        request.chat,
        request.seq,
      );
      this.#issue(request, null);
      this.#sql.exec(
        `UPDATE cloud_monitor_v1_requests SET capture_state = 'published' WHERE id = ?`,
        id,
      );
    });
  }

  #checkReceipt(
    request: StoredRequest,
    observation: MonitorImageObservation,
  ): void {
    const row = this.#one(`${imageRows} WHERE image.seq = ?`, request.seq);
    const stored = imageRowSchema.parse(row);
    const file = observation.file;
    if (
      stored.id !== file.file_id ||
      stored.browser !== file.browser ||
      stored.file_name !== file.file_name ||
      stored.sha256 !== file.sha256 ||
      stored.bytes !== file.size_bytes ||
      stored.response_status !== (observation.response_status ?? null) ||
      stored.title !== observation.title ||
      stored.url !== observation.url
    )
      throw new PublicMonitorError(
        'Capture receipt differs from the already published metadata.',
      );
  }

  #issue(request: StoredRequest, issue: MonitorChat['issue']): void {
    this.#sql.exec(
      `UPDATE cloud_monitor_v1_chats SET issue = ?, issue_kind = ?, issue_seq = ?
      WHERE id = ? AND issue_seq <= ?`,
      issue?.message ?? null,
      issue?.kind ?? null,
      request.seq,
      request.chat,
      request.seq,
    );
  }

  #count(
    table:
      | 'cloud_monitor_v1_browsers'
      | 'cloud_monitor_v1_images'
      | 'cloud_monitor_v1_chats'
      | 'cloud_monitor_v1_requests'
      | 'cloud_monitor_v1_deleted_requests',
  ): number {
    return countSchema.parse(
      this.#one(`SELECT COUNT(*) AS count FROM ${table}`),
    ).count;
  }

  #streams(thread: string, revision: number): string[] {
    const children = this.#sql
      .exec(
        `SELECT worker.thread FROM cloud_monitor_v1_workers AS worker
      JOIN cloud_monitor_v1_chats AS chat ON chat.id = worker.thread
      WHERE worker.root = ? AND worker.root_revision = ?
      ORDER BY chat.first_at ASC, chat.created_revision ASC, chat.id ASC LIMIT ?`,
        thread,
        revision,
        workerLimit,
      )
      .toArray()
      .map((row) => z.object({ thread: chatKeySchema }).parse(row).thread);
    if (children.length >= workerLimit)
      throw new PublicMonitorError(
        'The worker tree exceeds its stream budget.',
      );
    return [thread, ...children];
  }

  #creationRevision(thread: string): number | null {
    const row = this.#one(
      'SELECT created_revision FROM cloud_monitor_v1_chats WHERE id = ?',
      thread,
    );
    return row === undefined
      ? null
      : z.object({ created_revision: integer }).parse(row).created_revision;
  }

  #sameCreation(thread: string, revision: number): boolean {
    return this.#creationRevision(thread) === revision;
  }

  getChat(id: string, browser?: string): MonitorChat | null {
    const key = chatKeySchema.parse(id);
    const row = this.#one(
      `SELECT *, ${savedTaskExpression} AS saved_task FROM cloud_monitor_v1_chats
      WHERE id = ?${browser === undefined ? '' : ` AND ${browserChatScope}`}`,
      key,
      ...(browser === undefined ? [] : [z.uuid().parse(browser), browser]),
    );
    if (row === undefined) return null;
    const value = chatRowSchema.parse(row);
    const family = this.#streams(key, value.created_revision);
    const streams = JSON.stringify(family);
    const parameters = browser === undefined ? [streams] : [streams, browser];
    // Each stream contributes one indexed candidate, independent of old history size.
    const latestRequest = (running: boolean): unknown =>
      this.#one(
        `SELECT request.* FROM json_each(?) AS stream
      JOIN cloud_monitor_v1_requests AS request ON request.seq = (
        SELECT seq FROM cloud_monitor_v1_requests WHERE chat = stream.value
        ${running ? " AND status = 'running'" : ''}${browser === undefined ? '' : ' AND browser = ?'}
        ORDER BY seq DESC LIMIT 1
      ) ORDER BY request.seq DESC LIMIT 1`,
        ...parameters,
      );
    const latest = latestRequest(true) ?? latestRequest(false);
    const request =
      latest === undefined ? null : requestRowSchema.parse(latest);
    const image = this.#one(
      `${imageRows} WHERE image.seq = (
        SELECT latest.seq FROM json_each(?) AS stream
        JOIN cloud_monitor_v1_images AS latest ON latest.seq = (
          SELECT seq FROM cloud_monitor_v1_images WHERE chat = stream.value${browser === undefined ? '' : ' AND browser = ?'}
          ORDER BY seq DESC LIMIT 1
        ) ORDER BY latest.seq DESC LIMIT 1
      )`,
      ...parameters,
    );
    const focusRow = this.#one(
      focusTargetSql(browser !== undefined),
      key,
      ...(browser === undefined ? [] : [browser]),
    );
    const focusTarget =
      focusRow === undefined
        ? null
        : z.object({ browser: z.uuid(), tab: integer }).parse(focusRow);
    const worker = this.#worker(key);
    const workerCount = family.length - 1;
    const running =
      worker === undefined && workerCount === 0
        ? 0
        : countSchema.parse(
            this.#one(
              `SELECT COUNT(*) AS count FROM cloud_monitor_v1_requests
      WHERE chat IN (SELECT value FROM json_each(?)) AND status = 'running'${browser === undefined ? '' : ' AND browser = ?'}`,
              ...parameters,
            ),
          ).count;
    const state =
      value.agent_name === null ? null : this.#controlState(key, value, worker);
    const control = state === null ? undefined : projectActivityControl(state);
    const canStop =
      state !== null &&
      control?.state === 'stopped' &&
      worker === undefined &&
      workerCount > 0 &&
      this.#hasWorkingWorkers(state);
    const directive = storedDirective(value);
    return monitorChatSchema.parse({
      id: value.id,
      task: value.saved_task,
      report: state?.report ?? null,
      ...(control === undefined
        ? {}
        : {
            control: {
              revision: control.revision,
              state: control.state,
              ...(canStop ? { can_stop: true } : {}),
            },
          }),
      ...(directive === undefined ? {} : { directive }),
      agent:
        value.agent_name === null
          ? null
          : agentIdentitySchema.parse(value.agent_name),
      host: agentHost(value.usage_client),
      chat_url:
        value.chat_link_edited === 1
          ? value.chat_url
          : automaticChatUrl(value.chat_url),
      firstAt: value.first_at,
      lastAt: value.last_at,
      hidden: value.hidden === 1,
      pinned: value.pinned === 1,
      createdRevision: value.created_revision,
      ...(worker === undefined
        ? {}
        : {
            worker: {
              parent: worker.parent,
              root: worker.root,
              parentAvailable: this.#sameCreation(
                worker.parent,
                worker.parent_revision,
              ),
              rootAvailable: this.#sameCreation(
                worker.root,
                worker.root_revision,
              ),
            },
          }),
      ...(worker === undefined && workerCount === 0
        ? {}
        : {
            workerCount,
            runningRequests: running,
            ...(request === null ? {} : { activityThread: request.chat }),
          }),
      activity:
        request === null
          ? null
          : {
              browser: request.browser,
              operation: request.operation,
              state: request.status,
              action: this.#action(request.id),
              at: request.at,
            },
      focusTarget,
      latestImage: image === undefined ? null : imageEntry(image),
      issue:
        value.issue === null || value.issue_kind === 'control'
          ? null
          : { kind: value.issue_kind, message: value.issue },
    });
  }

  getBrowser(id: string): MonitorBrowser | null {
    const key = z.uuid().parse(id);
    const row = this.#one(
      'SELECT * FROM cloud_monitor_v1_browsers WHERE id = ?',
      key,
    );
    if (row === undefined) return null;
    const value = browserRowSchema.parse(row);
    const grant = this.#browserGrant(key);
    let access: MonitorBrowser['access']['state'] = 'sign-in-required';
    if (grant?.session_id === null) access = 'removed';
    else if (
      grant !== undefined &&
      grant.expires_at !== null &&
      grant.expires_at > Date.now()
    )
      access = 'authorized';
    return {
      id: value.id,
      version: value.version,
      online: value.online === 1,
      lastSeen: value.last_seen,
      naming: {
        nickname: value.nickname,
        ...(value.default_name === null
          ? {}
          : { defaultName: value.default_name }),
        platform: value.platform,
        revision: value.name_revision,
      },
      access: {
        state: access,
        revision: grant?.revision ?? value.id,
        ...(grant?.removal_reason === null || grant === undefined
          ? {}
          : { removalReason: grant.removal_reason }),
      },
    };
  }

  #browsers(
    online: ReadonlySet<string>,
    browser: string | undefined,
    requiredProtocol: string | undefined,
    attemptsOnly = false,
  ): MonitorBrowser[] {
    const conditions = [];
    if (browser !== undefined) conditions.push('id = ?');
    if (attemptsOnly) conditions.push('protocol_attempt IS NOT NULL');
    const where =
      conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`;
    return this.#sql
      .exec(
        `SELECT id, protocol_attempt FROM cloud_monitor_v1_browsers${where} ORDER BY last_seen DESC, id DESC LIMIT 128`,
        ...(browser === undefined ? [] : [browser]),
      )
      .toArray()
      .map((row) => {
        const { id, protocol_attempt: raw } = z
          .object({ id: z.uuid(), protocol_attempt: nullableText })
          .parse(row);
        const saved = this.getBrowser(id);
        if (saved === null)
          throw new Error('Browser disappeared during snapshot.');
        const result = { ...saved, online: online.has(id) };
        if (
          requiredProtocol === undefined ||
          raw === null ||
          result.online ||
          result.access.state !== 'authorized'
        )
          return result;
        const attempt = browserProtocolAttemptSchema.parse(parseJson(raw));
        return attempt.reportedProtocol === requiredProtocol
          ? result
          : { ...result, protocolMismatch: { ...attempt, requiredProtocol } };
      });
  }

  browsersWithProtocolAttempts(
    online: ReadonlySet<string>,
    requiredProtocol: string,
  ): MonitorBrowser[] {
    return this.#browsers(online, undefined, requiredProtocol, true);
  }

  snapshot(
    onlineIds: readonly string[],
    before?: string,
    browser?: string,
    requiredProtocol?: string,
  ): MonitorSnapshot {
    const online = new Set(z.array(z.uuid()).max(128).parse(onlineIds));
    const cursor =
      before === undefined
        ? null
        : chatCursorSchema.parse(parseJson(z.string().max(256).parse(before)));
    const conditions: string[] = [];
    const parameters: SqlStorageValue[] = [];
    if (browser !== undefined) {
      conditions.push(browserChatScope);
      parameters.push(z.uuid().parse(browser), browser);
    }
    if (cursor !== null) {
      conditions.push(
        '(pinned < ? OR (pinned = ? AND (last_at < ? OR (last_at = ? AND id < ?))))',
      );
      const pinned = cursor.pinned ? 1 : 0;
      parameters.push(pinned, pinned, cursor.at, cursor.at, cursor.id);
    }
    const rows = this.#sql
      .exec(
        `SELECT id, last_at, pinned FROM cloud_monitor_v1_chats${conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`} ORDER BY pinned DESC, last_at DESC, id DESC LIMIT 201`,
        ...parameters,
      )
      .toArray();
    const page = rows.slice(0, 200).map((row) =>
      z
        .object({
          id: chatKeySchema,
          last_at: integer,
          pinned: z.union([z.literal(0), z.literal(1)]),
        })
        .parse(row),
    );
    const chats = page.map((row) => {
      const chat = this.getChat(row.id, browser);
      if (chat === null)
        throw new Error('Activity disappeared during snapshot.');
      return chat;
    });
    const browsers = this.#browsers(online, browser, requiredProtocol);
    const last = page.at(-1);
    const bytes = z
      .object({ bytes: integer })
      .parse(
        this.#one(
          'SELECT COALESCE(SUM(bytes), 0) AS bytes FROM cloud_monitor_v1_images',
        ),
      ).bytes;
    return monitorSnapshotSchema.parse({
      chats,
      browsers,
      tasksEpoch: this.tasksEpoch(),
      before:
        rows.length > 200 && last !== undefined
          ? JSON.stringify({
              at: last.last_at,
              id: last.id,
              pinned: last.pinned === 1,
            })
          : null,
      usage: {
        images: this.#count('cloud_monitor_v1_images'),
        bytes,
        chats: this.#count('cloud_monitor_v1_chats'),
      },
      eventSubscribers: this.activeEventSubscriptionCount(),
    });
  }

  history(
    chat: string,
    before?: string,
    browser?: string,
    pageStatus = false,
  ): HistoryPage {
    const id = chatKeySchema.parse(chat);
    const cursor = historyCursor(before);
    const revision = this.#creationRevision(id);
    const streams = revision === null ? [] : this.#streams(id, revision);
    const parameters: SqlStorageValue[] = [JSON.stringify(streams)];
    if (browser !== undefined) parameters.push(z.uuid().parse(browser));
    if (cursor !== null) parameters.push(cursor.seq);
    const rows = this.#sql
      .exec(
        `${imageRows} WHERE image.seq IN (
          SELECT candidate.seq FROM json_each(?) AS stream
          JOIN cloud_monitor_v1_images AS candidate ON candidate.seq IN (
            SELECT seq FROM cloud_monitor_v1_images WHERE chat = stream.value${browser === undefined ? '' : ' AND browser = ?'}${cursor === null ? '' : ' AND seq < ?'}
            ORDER BY seq DESC LIMIT 61
          )
        ) ORDER BY image.seq DESC LIMIT 61`,
        ...parameters,
      )
      .toArray();
    const page = rows.slice(0, 60).map((row) => imageRowSchema.parse(row));
    const last = page.at(-1);
    return historyPageSchema.parse({
      entries: page.map((row) => imageEntry(row, pageStatus)),
      before:
        rows.length > 60 && last !== undefined
          ? JSON.stringify({ seq: last.seq })
          : null,
    });
  }

  /** Single-agent log, newest admissions first, including calls with no image. */
  calls(chat: string, before?: string, browser?: string): CallPage {
    const id = chatKeySchema.parse(chat);
    const cursor = historyCursor(before);
    const parameters: SqlStorageValue[] = [id];
    if (browser !== undefined) parameters.push(z.uuid().parse(browser));
    if (cursor !== null) parameters.push(cursor.seq);
    if (this.#creationRevision(id) === null) return { calls: [], before: null };
    const rows = this.#sql
      .exec(
        `SELECT request.seq, request.id, request.operation, request.caption_title,
        request.caption, request.status, request.at AS admittedAt,
        request.capture_state AS capture, request.capture_reason AS reason,
        image.observed_at AS receivedAt
      FROM cloud_monitor_v1_requests AS request
      LEFT JOIN cloud_monitor_v1_images AS image ON image.seq = request.seq
      WHERE request.chat = ?${browser === undefined ? '' : ' AND request.browser = ?'}${cursor === null ? '' : ' AND request.seq < ?'}
      ORDER BY request.seq DESC LIMIT 61`,
        ...parameters,
      )
      .toArray();
    return {
      calls: rows.slice(0, 60).map((row) => callEntrySchema.parse(row)),
      before:
        rows.length > 60
          ? JSON.stringify(historyCursorSchema.parse(rows[59]))
          : null,
    };
  }

  image(id: string): HistoryEntry | null {
    const key = z.uuid().parse(id);
    const row = this.#one(`${imageRows} WHERE image.id = ?`, key);
    return row === undefined ? null : imageEntry(row);
  }

  visibility(chat: string, hidden: boolean): void {
    const id = chatKeySchema.parse(chat);
    const archived = z.boolean().parse(hidden);
    this.#storage.transactionSync(() => {
      if (this.getChat(id) === null)
        throw new PublicMonitorError('Chat was not found.');
      this.#sql.exec(
        'UPDATE cloud_monitor_v1_chats SET hidden = ? WHERE id = ?',
        archived ? 1 : 0,
        id,
      );
      this.#tasksChanged();
    });
  }

  pin(value: unknown): void {
    const input = pinSchema.parse(value);
    this.#storage.transactionSync(() => {
      if (this.getChat(input.chat) === null)
        throw new PublicMonitorError('Chat was not found.');
      this.#sql.exec(
        'UPDATE cloud_monitor_v1_chats SET pinned = ? WHERE id = ?',
        input.pinned ? 1 : 0,
        input.chat,
      );
      this.#tasksChanged();
    });
  }

  /** Delete one activity's metadata; browser work is untouched. */
  deleteChat(
    chat: string,
    createdRevision: number,
    forgetFiles?: () => void,
  ): CompletedTaskUsage | null {
    const id = chatKeySchema.parse(chat);
    return this.#storage.transactionSync(() => {
      const revision = this.#creationRevision(id);
      if (revision === null)
        throw new PublicMonitorError('Chat was not found.');
      if (revision !== createdRevision)
        throw new PublicMonitorError(
          'This task changed since it was loaded. Refresh first.',
        );
      const deletedAt = Date.now();
      const [deleted] = this.#deleteChats([id], {
        recordDeletedRequestsAt: deletedAt,
        ...(forgetFiles === undefined ? {} : { onBeforeCommit: forgetFiles }),
      });
      return deleted === undefined
        ? null
        : completedTaskUsage(
            taskUsageRowSchema.parse(deleted),
            'failed',
            deletedAt,
          );
    });
  }

  // User metadata edits invalidate cached task pages without fencing captures.
  #tasksChanged(): void {
    this.#sql.exec(
      'UPDATE cloud_monitor_v1_tasks_epoch SET epoch = epoch + 1 WHERE singleton = 1',
    );
  }

  #pruneTaskStops(): void {
    this.#sql.exec(`DELETE FROM cloud_monitor_v1_task_stops AS gate
      WHERE NOT EXISTS (SELECT 1 FROM cloud_monitor_v1_chats AS chat
        WHERE chat.id = gate.root AND chat.created_revision = gate.root_revision)
      AND NOT EXISTS (SELECT 1 FROM cloud_monitor_v1_workers AS worker
        WHERE worker.root = gate.root AND worker.root_revision = gate.root_revision)`);
  }

  /**
   * Delete every step, screenshot index and task last touched before `before`,
   * browser installations last seen before it, and session tickets made before
   * it that have no task. A connected installation counts as seen now. A
   * step is recorded when its command is admitted and a command lives minutes,
   * so no step expiring here still has a command pending.
   */
  expire(before: number, connected: readonly string[], now: number): void {
    const cutoff = integer.parse(before);
    const at = integer.parse(now);
    const live = z.array(z.uuid()).max(128).parse(connected);
    const stale = 'SELECT id FROM cloud_monitor_v1_chats WHERE last_at < ?';
    const taskless = `SELECT session_id FROM cloud_monitor_v1_sessions WHERE created_at < ?
      AND ${sessionWithoutTask}`;
    this.#storage.transactionSync(() => {
      for (const browser of live)
        this.#sql.exec(
          'UPDATE cloud_monitor_v1_browsers SET last_seen = ? WHERE id = ?',
          at,
          browser,
        );
      const tasks = countSchema.parse(
        this.#one(
          'SELECT COUNT(*) AS count FROM cloud_monitor_v1_chats WHERE last_at < ?',
          cutoff,
        ),
      ).count;
      this.#sql.exec(
        `DELETE FROM cloud_monitor_v1_event_subscriptions
        WHERE refresh_before <= ?
           OR activity_key IN (${stale})
           OR activity_key IN (
             SELECT activity FROM cloud_monitor_v1_activities WHERE thread IN (${stale})
           )`,
        at,
        cutoff,
        cutoff,
      );
      this.#sql.exec(
        `DELETE FROM cloud_monitor_v1_events
        WHERE (created_at > 0 AND created_at < ?)
           OR (created_at = 0 AND timestamp < ?)
           OR root_thread IN (${stale})
           OR target_thread IN (${stale})`,
        cutoff,
        new Date(cutoff).toISOString(),
        cutoff,
        cutoff,
      );
      // A ticket can still own a live worker after its original stream expires.
      this.#sql.exec(
        `DELETE FROM cloud_monitor_v1_sessions
        WHERE EXISTS (
          SELECT 1 FROM cloud_monitor_v1_activities AS activity
          JOIN cloud_monitor_v1_chats AS chat ON chat.id = activity.thread
          WHERE activity.session_id = cloud_monitor_v1_sessions.session_id AND chat.last_at < ?
        ) AND NOT EXISTS (
          SELECT 1 FROM cloud_monitor_v1_activities AS activity
          JOIN cloud_monitor_v1_chats AS chat ON chat.id = activity.thread
          WHERE activity.session_id = cloud_monitor_v1_sessions.session_id AND chat.last_at >= ?
        )`,
        cutoff,
        cutoff,
      );
      this.#sql.exec(
        `DELETE FROM cloud_monitor_v1_activities WHERE thread IN (${stale})
        OR session_id NOT IN (SELECT session_id FROM cloud_monitor_v1_sessions)`,
        cutoff,
      );
      // Worker relations of expired streams go with them; descendants keep
      // their revision-fenced relation, as after a deletion.
      this.#sql.exec(
        `DELETE FROM cloud_monitor_v1_workers WHERE thread IN (${stale})`,
        cutoff,
      );
      this.#sql.exec(
        `DELETE FROM cloud_monitor_v1_invitations WHERE chat IN (${stale})`,
        cutoff,
      );
      this.#sql.exec(
        `DELETE FROM cloud_monitor_v1_actions WHERE request IN
        (SELECT id FROM cloud_monitor_v1_requests WHERE at < ? OR chat IN (${stale}))`,
        cutoff,
        cutoff,
      );
      this.#sql.exec(
        `DELETE FROM cloud_monitor_v1_images WHERE observed_at < ? OR chat IN (${stale})
        OR seq IN (SELECT seq FROM cloud_monitor_v1_requests WHERE at < ?)`,
        cutoff,
        cutoff,
        cutoff,
      );
      this.#sql.exec(
        `DELETE FROM cloud_monitor_v1_requests WHERE at < ? OR chat IN (${stale})`,
        cutoff,
        cutoff,
      );
      this.#sql.exec(
        'DELETE FROM cloud_monitor_v1_chats WHERE last_at < ?',
        cutoff,
      );
      // A ticket registered without ever getting a task, once it is old enough.
      this.#sql.exec(
        `DELETE FROM cloud_monitor_v1_activities WHERE session_id IN (${taskless})`,
        cutoff,
      );
      this.#sql.exec(
        `DELETE FROM cloud_monitor_v1_sessions WHERE session_id IN (${taskless})`,
        cutoff,
      );
      this.#sql.exec(
        `UPDATE cloud_monitor_v1_chats SET latest_image = NULL WHERE latest_image IS NOT NULL
        AND latest_image NOT IN (SELECT id FROM cloud_monitor_v1_images)`,
      );
      this.#sql.exec(
        'DELETE FROM cloud_monitor_v1_browsers WHERE last_seen < ?',
        cutoff,
      );
      this.#sql.exec(
        `DELETE FROM cloud_monitor_v1_browser_grants WHERE changed_at < ?
        AND browser NOT IN (SELECT id FROM cloud_monitor_v1_browsers)`,
        cutoff,
      );
      this.#sql.exec(
        'DELETE FROM cloud_monitor_v1_deleted_requests WHERE deleted_at < ?',
        cutoff,
      );
      if (tasks > 0) {
        this.#pruneTaskStops();
        this.#tasksChanged();
      }
    });
  }

  /** The oldest timestamp `expire` would act on, or null when nothing is kept. */
  oldest(): number | null {
    const time = z.object({ at: integer.nullable() });
    const candidates = [
      'SELECT MIN(at) AS at FROM cloud_monitor_v1_requests',
      'SELECT MIN(observed_at) AS at FROM cloud_monitor_v1_images',
      'SELECT MIN(last_at) AS at FROM cloud_monitor_v1_chats',
      'SELECT MIN(last_seen) AS at FROM cloud_monitor_v1_browsers',
      'SELECT MIN(deleted_at) AS at FROM cloud_monitor_v1_deleted_requests',
      'SELECT MIN(created_at) AS at FROM cloud_monitor_v1_events WHERE created_at > 0',
      'SELECT MIN(created_at) AS at FROM cloud_monitor_v1_event_subscriptions',
      `SELECT MIN(created_at) AS at FROM cloud_monitor_v1_sessions WHERE ${sessionWithoutTask}`,
      `SELECT MIN(changed_at) AS at FROM cloud_monitor_v1_browser_grants
        WHERE browser NOT IN (SELECT id FROM cloud_monitor_v1_browsers)`,
    ];
    let earliest: number | null = null;
    for (const query of candidates) {
      const value = time.parse(this.#one(query)).at;
      if (value !== null && (earliest === null || value < earliest))
        earliest = value;
    }
    return earliest;
  }
}
