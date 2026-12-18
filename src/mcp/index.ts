import { UsageMcpServer, requestHost } from './usage.ts';
import {
  verifiedMonitorAppsHost,
  type RecordUsage,
} from '../analytics/index.ts';
import {
  activityTaskSchema,
  activityNoteSchema,
  activityReportSchema,
  activityStatusSchema,
  activityDirectiveReplySchema,
  forwardDirectiveSchema,
  activityKey,
  type AgentHost,
  browserConnectPath,
  trackingRecovery,
  type TrackingRequest,
  type TrackingResult,
  agentIdentitySchema,
  stepCaptionSchema,
} from '../monitor/index.ts';
import {
  isMcpDiscoveryBody,
  registerMcpEvents,
  withEventsCapabilityResponse,
  type McpEventsBackend,
} from './events.ts';
export type { McpEventsBackend } from './events.ts';
import {
  allowsMonitorAppRequest,
  monitorLink,
  registerMonitorTool,
  type MonitorApp,
} from './monitor.ts';
export type { MonitorApp } from './monitor.ts';
import {
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  type McpServer,
  type CallToolResult,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { createMcpHandler } from 'agents/mcp/server';
import { z } from 'zod';
import {
  FileTransferError,
  attachedFileSchema,
  chatAttachmentInputSchema,
  checksumChatAttachment,
  checksumFileBytes,
  fileBytesInputSchema,
  fileReferenceInputSchema,
  fileUploadDeclarationSchema,
  parseChatAttachmentAllowedHosts,
} from '../files/index.ts';
import {
  BrowserOperationError,
  browserTargetSchema,
  seePageInputSchema,
  reloadTabInputSchema,
  closeTabsInputSchema,
  findTextInputSchema,
  findSummarySchema,
  pageViewSchema,
  readOnlyPdfView,
  clickInputSchema,
  scrollInputSchema,
  seekVideoInputSchema,
  inspectVideoInputSchema,
  sampleVideoInputSchema,
  openLinkInputSchema,
  navigateTabInputSchema,
  writeInputSchema,
  writeFieldsInputSchema,
  clickPointsInputSchema,
  clickSequenceInputSchema,
  pressKeyInputSchema,
  runStepsInputSchema,
  uploadFileInputSchema,
  type ActionPageResult,
  type PageView,
  type BrowserDiscovery,
  type ThreadContext,
  type ActivityTrackingResult,
} from '../browser-bridge/index.ts';
import type {
  BrowserDiscoveryOperations,
  BrowserOperations,
} from './browser-operations.ts';
import {
  activityIdSchema,
  activityReminder,
  activityUpdateReminder,
  activityWorkReminder,
  connectReminder,
  controlChanged,
  directivePausedWork,
  stoppedWork,
  trackingError,
  withActivity,
  type ActivityBinding,
} from './activity.ts';
import { pngSize } from './page-image.ts';
import { seePageTextWindowFields, windowPageText } from './text-window.ts';
import {
  nativeConversation,
  nativeConversationKey,
  nativeSessionKey,
  type TrackSession,
} from './session.ts';
import {
  chatUrlInputSchema,
  missingChatUrlHint,
  resolveChatUrl,
} from './chat-origin.ts';
import { registerHelpTool } from './help.ts';
import { feedbackInputSchema, type SubmitFeedback } from '../feedback/index.ts';
import { titled } from './tool-label.ts';
export type {
  BrowserDiscoveryOperations,
  BrowserOperations,
} from './browser-operations.ts';

const taskInput = activityTaskSchema.describe(
  'One short sentence about what the user wants to accomplish and the constraints that distinguish the task. Example: Compare direct flights to Lisbon in May under $700.',
);
const financialTransactionGuard =
  'No financial transactions or checkouts (see instructions).';
const coveredVideoGuidance =
  'If inspect_video reports covered: true, source="thumbnails" still works when thumbnail cues are available. Before seeking or sampling live frames, open the same video in its dedicated viewer or dismiss the overlay, then inspect again and confirm covered: false.';
const feedbackErrors = {
  'rate-limited': 'Feedback rate limit reached. Try again in a minute.',
  'feedback-full': 'The feedback inbox is full. Try again later.',
  'account-deleted': 'This Ventrilo account has been deleted.',
};
// Shared by every MCP tool that acts on a tab, including reads and cleanup.
const tabInput = {
  ...browserTargetSchema.shape,
  caption_title: stepCaptionSchema.shape.caption_title.describe(
    'Use 2–3 distinctive words so users can find this step in Monitor.',
  ),
  caption: stepCaptionSchema.shape.caption.describe(
    'In one short sentence, name the target and explain what you’re checking or doing and why it helps the user’s goal. For a retry, say what changed. Omit private details.',
  ),
  activity_id: activityIdSchema,
};

// Publish both fields as required. Stateless calls do not identify the
// catalog the host cached. Keep accepting omissions from older catalogs
// while validating every supplied value with the same bounds.
function tabTool<T extends z.ZodObject>(schema: T) {
  const catalog = schema.required({ caption_title: true, caption: true });
  return {
    '~standard': {
      ...schema['~standard'],
      jsonSchema: catalog['~standard'].jsonSchema,
    },
  };
}

/**
 * Record how an attachment by reference ended. A failure leaves the reference
 * locked until its deadline, the same as a spent one, so it does not change
 * the attachment's own result.
 */
async function settleUpload(
  scoped: BrowserOperations,
  file_ref: string,
  sent: boolean,
): Promise<void> {
  try {
    await scoped.settleUploadedFile(file_ref, sent);
  } catch (cause) {
    console.error(
      new Error('A prepared upload could not be settled.', { cause }),
    );
  }
}

function jsonResult(value: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
  };
}
function pageResult(
  page: PageView,
  browser: string,
  extra: Record<string, unknown> = {},
): CallToolResult {
  const { png, timings, view, ...metadata } = page;
  const size = pngSize(png);
  return {
    ...(timings === undefined
      ? {}
      : { _meta: { 'ventrilo.ai/timing': timings } }),
    content: [
      {
        type: 'image',
        mimeType: 'image/png',
        data: png,
        // Codex resizes a tool image to its default detail's budget unless the
        // block asks for the original. Pictured coordinates are this image's
        // own pixels, so a resized copy would move every target.
        _meta: { 'codex/imageDetail': 'original' },
      },
      {
        type: 'text',
        text: JSON.stringify({
          ...metadata,
          ...(size === null
            ? {}
            : { image_width: size.width, image_height: size.height }),
          browser,
          ...extra,
          ...(view === readOnlyPdfView
            ? {
                coverage_reminder:
                  'Read-only PDF rendered from a separate request. No action view.',
              }
            : { view, coverage_reminder: 'Current viewport.' }),
        }),
      },
    ],
  };
}
function actionResult(
  page: ActionPageResult,
  browser: string,
  extra?: Record<string, unknown>,
): CallToolResult {
  if (page.mode === 'image') return pageResult(page, browser, extra);
  const { text, ...metadata } = page;
  return jsonResult({
    browser,
    ...metadata,
    ...extra,
    coverage_reminder: 'Filtered text from the loaded top document.',
    text,
  });
}
async function resolveTracking(
  track: TrackSession,
  account: string,
  activity: string | null,
  metadata: unknown,
  host?: AgentHost | null,
  options?: {
    readonly includeActivityUsage?: boolean;
    readonly delegatedActivity?: string | undefined;
  },
): Promise<ActivityTrackingResult> {
  try {
    const delegated = options?.delegatedActivity;
    let nativeKey = await nativeSessionKey(
      account,
      metadata,
      activity === null || delegated !== undefined ? host : undefined,
    );
    // A bare threadId can only match an existing Codex binding. The store
    // requires the exact live native key before returning any progress.
    if (delegated !== undefined && nativeKey === null)
      nativeKey = await nativeSessionKey(account, metadata, 'Codex');
    const binding = await track(
      {
        kind: 'resolve',
        ...(delegated === undefined
          ? {}
          : {
              delegated_activity: await activityKey(account, delegated),
            }),
        activity:
          activity === null ? null : await activityKey(account, activity),
        native: nativeKey,
      },
      options?.includeActivityUsage ?? false,
    );
    if (binding.state === 'rejected') return binding;
    const native = await nativeSessionKey(
      account,
      metadata,
      binding.native === null
        ? undefined
        : (trackingHost(binding.native) ?? host),
    );
    if (native !== null && native !== binding.native)
      return {
        state: 'rejected',
        message:
          'The activity_id belongs to a different conversation. ' +
          trackingRecovery,
      };
    return binding;
  } catch (cause) {
    const error = new Error(
      'Task tracking could not be validated. Keep the current activity_id while checking the failure.',
      { cause },
    );
    return {
      state: 'rejected',
      code: 'tracking-unavailable',
      message: error.message,
    };
  }
}
function trackingHost(native: string | null): 'Codex' | undefined {
  return native?.startsWith('codex:') ? 'Codex' : undefined;
}
async function recoverTracking(
  track: TrackSession,
  account: string,
  metadata: unknown,
  host?: AgentHost | null,
): Promise<TrackingResult> {
  try {
    const native = await nativeSessionKey(account, metadata, host);
    if (native === null)
      return {
        state: 'rejected',
        code: 'activity-unavailable',
        message:
          'The host did not supply conversation identity. Use the saved activity_id if available, or register a new task with connect.',
      };
    const activity_id = crypto.randomUUID();
    return await track({
      kind: 'recover',
      activity: await activityKey(account, activity_id),
      activity_id,
      native,
    });
  } catch (cause) {
    const error = new Error(
      'Activity recovery could not be confirmed. Keep any saved activity_id and retry recover_activity.',
      { cause },
    );
    return {
      state: 'rejected',
      code: 'tracking-unavailable',
      message: error.message,
    };
  }
}
function createServer(
  account: string,
  discovery: BrowserDiscoveryOperations,
  operations: (context: ThreadContext) => Promise<BrowserOperations>,
  monitorUrl: string,
  track: TrackSession,
  submitFeedback: SubmitFeedback | undefined,
  monitor: MonitorApp | undefined,
  fileTransferDiagnostics: boolean,
  record?: RecordUsage,
  fallbackHost: AgentHost | null = null,
  attachmentAllowedHosts: readonly string[] = [],
  browserSetupUrl?: string,
  eventsBackend?: McpEventsBackend,
  ownerApp?: string,
): McpServer {
  function browserCatalog({
    browsers,
    browser_updates,
  }: BrowserDiscovery): Record<string, unknown> {
    if (browser_updates.length > 0)
      return {
        browsers,
        browser_updates,
        next_step:
          'If you need a profile in browser_updates, ask the user to load a Ventrilo extension build matching requiredProtocol in that Chrome profile. If the extension is older, update it or reload the matching unpacked build. Select browser IDs only from browsers.',
      };
    if (browsers.length > 0) return { browsers };
    return {
      browsers,
      setup_url: new URL(browserConnectPath, monitorUrl).href,
      next_step:
        'No browser is online. The user can click the Ventrilo toolbar icon or open setup_url in the Chrome profile they want to use.',
    };
  }
  async function discoveryResult(
    read: () => Promise<Record<string, unknown>>,
  ): Promise<CallToolResult> {
    try {
      return jsonResult(await read());
    } catch (cause) {
      if (!(cause instanceof BrowserOperationError)) {
        const error = new Error('Browser discovery failed unexpectedly.', {
          cause,
        });
        console.error(error);
        return {
          ...jsonResult({ error: error.message, input: 'not_sent' }),
          isError: true,
        };
      }
      return {
        ...jsonResult({
          error: cause.message,
          code: cause.failure.code,
          input: 'not_sent',
        }),
        isError: true,
      };
    }
  }
  async function browserResult<
    T extends {
      activity_id: string;
      browser?: string | undefined;
      caption_title?: string | undefined;
      caption?: string | undefined;
    },
  >(
    args: T,
    context: ServerContext,
    perform: (
      scoped: BrowserOperations,
      input: Omit<T, 'activity_id' | 'caption_title' | 'caption'>,
    ) => Promise<CallToolResult>,
    options?: { readonly readOnly?: boolean },
  ): Promise<CallToolResult> {
    const { activity_id, caption_title, caption, ...input } = args;
    const metadata = context.mcpReq._meta;
    const host = requestHost(context.mcpReq, fallbackHost);
    const browser = args.browser ?? null;
    const startedAt = performance.now();
    let result: CallToolResult;
    let scoped: BrowserOperations | undefined;
    const binding = await resolveTracking(
      track,
      account,
      activity_id,
      metadata,
      host,
      { includeActivityUsage: server.record !== undefined },
    );
    if (binding.state === 'rejected') return trackingError(binding);
    server.setActivityKey(context.mcpReq.id, binding.activity_key);
    if (binding.control?.stop_id !== undefined)
      return stoppedWork(binding, activity_id);
    const preDirective =
      binding.control?.directive?.state === 'pending'
        ? binding.control.directive
        : undefined;
    if (preDirective !== undefined && options?.readOnly !== true) {
      try {
        await track({
          kind: 'deliver_directive',
          session_id: binding.session_id,
          thread: binding.thread,
          directive_id: preDirective.id,
        });
      } catch (cause) {
        console.error(
          new Error('Directive delivery receipt could not be recorded.', {
            cause,
          }),
        );
      }
      return directivePausedWork(binding, activity_id, preDirective);
    }

    try {
      const label = binding.task
        ?.split(/[\r\n\u2028\u2029]/u, 1)[0]
        ?.slice(0, 160)
        .replace(/[\uD800-\uDBFF]$/u, '')
        .trimEnd();
      scoped = await operations({
        thread: binding.thread,
        ...(label === undefined || label === '' ? {} : { label }),
        ...(caption_title === undefined ? {} : { caption_title }),
        ...(caption === undefined ? {} : { caption }),
        ...(binding.control === undefined
          ? {}
          : { control_revision: binding.control.revision }),
      });
      result = await perform(scoped, input);
    } catch (cause) {
      if (cause instanceof BrowserOperationError) {
        const status = cause.failure.action?.status;
        const { code } = cause.failure;
        if (
          status === 'not-attempted' &&
          (code === 'activity-stopped' || code === 'activity-control-changed')
        ) {
          const latest = await resolveTracking(
            track,
            account,
            activity_id,
            metadata,
            host,
          );
          const stopStatusUnavailable =
            latest.state === 'rejected' && code === 'activity-stopped';
          return trackingError(
            {
              code,
              message: cause.message,
              activity_id,
              ...(stopStatusUnavailable ? { stopStatusUnavailable } : {}),
              ...(stopStatusUnavailable && binding.control !== undefined
                ? { control: { ...binding.control, state: 'stopped' } }
                : {}),
            },
            latest.state === 'rejected' ? binding : latest,
          );
        }
        let input: 'not_sent' | 'sent' | 'unknown' = 'unknown';
        if (status === 'not-attempted') input = 'not_sent';
        if (status === 'succeeded') input = 'sent';
        const actionResult = cause.failure.action?.result;
        const find = findSummarySchema.safeParse(actionResult?.['find']);
        const openedTabs = pageViewSchema.shape.openedTabs.safeParse(
          actionResult?.['openedTabs'],
        );
        const attached = attachedFileSchema.safeParse(
          actionResult?.['attached_file'],
        );
        result = {
          ...jsonResult({
            ...(browser === null ? {} : { browser }),
            error: cause.message,
            code,
            input,
            ...(find.success ? { find: find.data } : {}),
            ...(openedTabs.success && openedTabs.data !== undefined
              ? { openedTabs: openedTabs.data }
              : {}),
            ...(attached.success ? { attached_file: attached.data } : {}),
          }),
          isError: true,
        };
      } else {
        const error = new Error('The browser operation failed unexpectedly.', {
          cause,
        });
        console.error(error);
        result = {
          ...jsonResult({
            error: error.message,
            ...(browser === null ? {} : { browser }),
            input:
              scoped === undefined || browser === null ? 'not_sent' : 'unknown',
          }),
          isError: true,
        };
      }
    }
    let control = binding.control;
    let reminder: string | undefined;
    let invitationUrl: string | undefined;
    let monitorInvitation: string | undefined;
    let monitorInvitationIssue: string | undefined;
    if (scoped !== undefined) {
      try {
        const latest = await scoped.claimMonitorInvitation();
        control = latest.control ?? control;
        reminder = activityWorkReminder(binding.control, control);
        if (
          latest.offered &&
          control?.state !== 'stopped' &&
          reminder === undefined
        ) {
          invitationUrl = monitorLink(monitorUrl, binding).url;
          monitorInvitation = `If you have yet to share the Monitor link, include [Watch this task](${invitationUrl}) in your next user-facing update.`;
        }
      } catch (cause) {
        console.error(
          new Error('The one-time monitor invitation could not be offered.', {
            cause,
          }),
        );
        monitorInvitationIssue =
          'The monitor invitation could not be offered. The browser operation result above is preserved.';
      }
    }
    let effectiveBinding: ActivityBinding = { ...binding, control };
    const deliveredDirective =
      control?.directive?.state === 'pending'
        ? control.directive
        : preDirective;
    if (deliveredDirective !== undefined) {
      try {
        const delivered = await track({
          kind: 'deliver_directive',
          session_id: binding.session_id,
          thread: binding.thread,
          directive_id: deliveredDirective.id,
        });
        if (delivered.state === 'linked') {
          effectiveBinding = {
            ...effectiveBinding,
            ...(delivered.agent_index === undefined
              ? {}
              : { agent_index: delivered.agent_index }),
            ...(delivered.agent_label === undefined
              ? {}
              : { agent_label: delivered.agent_label }),
            ...(delivered.roster === undefined
              ? {}
              : { roster: delivered.roster }),
          };
        }
      } catch (cause) {
        console.error(
          new Error('Directive delivery receipt could not be recorded.', {
            cause,
          }),
        );
      }
    }
    const mode =
      control?.stop_id !== undefined ||
      deliveredDirective !== undefined ||
      controlChanged(binding.control, control)
        ? 'full'
        : 'lean';
    return withActivity(
      {
        ...result,
        _meta: {
          ...result._meta,
          'ventrilo.ai/mcpHandlerMs': performance.now() - startedAt,
        },
      },
      effectiveBinding,
      activity_id,
      {
        mode,
        reminder,
        directive: deliveredDirective,
        monitor_url: invitationUrl,
        monitor_invitation: monitorInvitation,
        monitor_invitation_issue: monitorInvitationIssue,
      },
    );
  }

  function activityReceipt(
    activity_id: string,
    binding: ActivityBinding,
    reminder?: string,
  ): CallToolResult {
    return withActivity(
      binding.delegated_progress === undefined
        ? { content: [] }
        : jsonResult({ delegated_progress: binding.delegated_progress }),
      { ...binding, monitor_url: monitorLink(monitorUrl, binding).url },
      activity_id,
      { mode: 'full', reminder },
    );
  }

  const server = new UsageMcpServer(
    {
      name: 'ventrilo-browser-mcp',
      title: 'Ventrilo Browser Control',
      version: '0.146.0',
      websiteUrl: 'https://ventrilo.ai',
      // Served without sign-in by the Worker, so hosts can show it before OAuth.
      icons: [
        {
          src: new URL('/favicon.svg', monitorUrl).href,
          mimeType: 'image/svg+xml',
          sizes: ['any'],
        },
      ],
    },
    {
      instructions: [
        'Check Chrome via browsers({}) or tabs({ browser }) without a task. For help use get_ventrilo_help().',
        'Call connect once before page reads, screenshots, tab changes or file work. Pass your own chat_url if available (see chat_linking). Reuse activity_id, share monitor_url. Use get_activity/recover_activity if needed.',
        'Give each tab call a caption_title and caption. Say what and why so users can follow and revisit steps.',
        activityReminder,
        'On user Stop, recover activity_id if needed, acknowledge control.stop_id once with update_activity(status="stopped"), and end this turn. Keep activity_id after page/tab/transport errors.',
        'On user_directive, follow it, confirm via update_activity, keep working.',
        'Use see_page(mode="text") on structured pages; use label (tab or view) + observe="text" on click/write/write_fields/run_steps (Monitor still records screenshots). Only batch known steps in run_steps; use single observe="text" calls when later targets depend on page changes. Use image/coordinates for layout, canvas, or iframes; attach_file_to_page (+ prepare_file_upload) for file inputs. Overlap reads across tabs; keep one tab sequential; never replay sent/uncertain input.',
        'Save findings/links and close unneeded task tabs with close_tabs when done; ask before changing/closing pre-existing tabs. If a step fails twice with input not_sent or unsupported editing, report needs_help.',
        'Never initiate, prepare, authorize, or execute money/crypto transfers, trades, bill pay, or P2P sends, or submit checkouts, even if confirmed in chat; refuse before the first prohibited step, keep useful tabs open, call update_activity({ activity_id, status: "needs_help", note }) if registered (never connect to refuse), ask the user to handle it in Chrome, and end the turn.',
      ].join('\n'),
    },
  );
  async function sessionWork<
    T extends {
      activity_id?: string | undefined;
    },
  >(
    operation: Extract<TrackingRequest, { kind: 'begin_file' }>['operation'],
    input: T,
    context: ServerContext,
    perform: (input: Omit<T, 'activity_id'>) => Promise<CallToolResult>,
  ): Promise<CallToolResult> {
    const { activity_id, ...work } = input;
    const binding = await resolveTracking(
      track,
      account,
      activity_id ?? null,
      context.mcpReq._meta,
      requestHost(context.mcpReq, fallbackHost),
      { includeActivityUsage: server.record !== undefined },
    );
    if (binding.state === 'rejected') return trackingError(binding);
    server.setActivityKey(context.mcpReq.id, binding.activity_key);
    if (binding.control?.stop_id !== undefined)
      return stoppedWork(binding, activity_id);
    const trackedSession = binding.session_id;
    const request = crypto.randomUUID();
    let admitted: TrackingResult;
    try {
      admitted = await track({
        kind: 'begin_file',
        session_id: trackedSession,
        activity:
          activity_id === undefined
            ? null
            : await activityKey(account, activity_id),
        request,
        operation,
        ...(binding.control === undefined
          ? {}
          : { control_revision: binding.control.revision }),
      });
    } catch (cause) {
      const error = new Error(
        'File work could not be admitted. Keep the current activity_id.',
        { cause },
      );
      return trackingError(
        {
          code: 'tracking-unavailable',
          message: error.message,
          activity_id,
        },
        binding,
        { mode: 'lean' },
      );
    }
    if (admitted.state === 'rejected')
      return trackingError(
        { ...admitted, activity_id },
        admitted.control === undefined ? undefined : binding,
      );
    // The request ID and its exact stream fence completion; deletion erases it.
    const admittedThread = admitted.thread;
    async function record(
      status: 'completed' | 'failed' | 'unknown',
    ): Promise<
      | { state: 'recorded'; binding: ActivityBinding }
      | { state: 'unavailable'; message: string }
    > {
      try {
        const recorded = await track({
          kind: 'finish_file',
          session_id: trackedSession,
          thread: admittedThread,
          request,
          status,
        });
        return recorded.state === 'linked'
          ? { state: 'recorded', binding: recorded }
          : {
              state: 'unavailable',
              message:
                'The operation result is preserved, but its monitor record is unavailable.',
            };
      } catch (cause) {
        const error = new Error(
          'The operation result is preserved, but its monitor record could not be saved.',
          { cause },
        );
        return { state: 'unavailable', message: error.message };
      }
    }
    let result: CallToolResult;
    let status: 'completed' | 'failed' | 'unknown' = 'unknown';
    try {
      result = await perform(work);
      status = result.isError === true ? 'failed' : 'completed';
    } catch (cause) {
      const error = new Error(
        'The file receipt operation failed unexpectedly.',
        { cause },
      );
      console.error(error);
      result = { ...jsonResult({ error: error.message }), isError: true };
    }
    const receipt = await record(status);
    const latest = receipt.state === 'recorded' ? receipt.binding : admitted;
    const mode =
      latest.control?.stop_id !== undefined ||
      controlChanged(binding.control, latest.control)
        ? 'full'
        : 'lean';
    return withActivity(result, latest, activity_id, {
      mode,
      reminder: activityWorkReminder(admitted.control, latest.control),
      ...(receipt.state === 'unavailable'
        ? { monitor_issue: receipt.message }
        : {}),
    });
  }

  server.record = record;
  server.fallbackHost = fallbackHost;
  server.hasMonitorApp = monitor !== undefined;
  registerMonitorTool(
    server,
    monitorUrl,
    (activity, metadata) =>
      resolveTracking(
        track,
        account,
        activity,
        metadata,
        requestHost({ _meta: metadata }, fallbackHost),
      ),
    monitor,
    browserSetupUrl,
  );
  server.registerTool(
    'connect',
    {
      description:
        'Register a browser task with one task sentence and an optional display name; include chat_url whenever available so the user can jump back to this chat from Monitor. Returns the saved task, activity_id and monitor_url. Call browsers separately for connected profiles. For delegated work, supply the immediate parent_activity_id.',
      inputSchema: z.strictObject({
        agent: agentIdentitySchema
          .optional()
          .describe(
            'Optional short human-readable display name for this agent or worker (for example, your role or persona in multi-agent work). Omit to use the host app name.',
          ),
        task: taskInput,
        chat_url: chatUrlInputSchema,
        parent_activity_id: activityIdSchema
          .optional()
          .describe(
            'The immediate parent task’s activity_id. Omit for a top-level task.',
          ),
      }),
      ...titled('Start a browser task', {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      }),
    },
    async (args, context) => {
      const activity_id = crypto.randomUUID();
      let sent = false;
      let binding: TrackingResult;
      let chatLink: ReturnType<typeof resolveChatUrl>;
      const host = requestHost(context.mcpReq, fallbackHost);
      const agent = args.agent ?? host ?? 'Unidentified';
      try {
        const native = nativeConversation(context.mcpReq._meta, host);
        chatLink = resolveChatUrl(args.chat_url, native);
        const registration: TrackingRequest = {
          kind: 'connect',
          activity: await activityKey(account, activity_id),
          native: await nativeConversationKey(account, native),
          agent,
          task: args.task,
          chat_url: chatLink.url,
          ...(host === null ? {} : { usage_client: host }),
          ...(args.parent_activity_id === undefined
            ? {}
            : {
                parent_activity: await activityKey(
                  account,
                  args.parent_activity_id,
                ),
              }),
        };
        sent = true;
        binding = await track(registration);
      } catch (cause) {
        const error = new Error(
          sent
            ? 'Registration was not confirmed. Pass the returned activity_id to get_activity to check whether this task was saved before retrying.'
            : 'Registration tracking could not be validated.',
          { cause },
        );
        return trackingError({
          code: 'tracking-unavailable',
          message:
            sent && args.parent_activity_id !== undefined
              ? error.message +
                ' Check only that exact child ID. If get_activity reports activity-unavailable for it, verify your immediate parent_activity_id before registering again.'
              : error.message,
          activity_id: sent ? activity_id : undefined,
        });
      }
      if (binding.state === 'rejected') return trackingError(binding);
      record?.([
        {
          event: 'browser_task_started',
          client: host ?? 'other',
          has_parent: args.parent_activity_id !== undefined,
        },
      ]);
      return activityReceipt(
        activity_id,
        {
          ...binding,
          chat_link_note:
            chatLink.note ??
            (args.chat_url === undefined
              ? missingChatUrlHint(host, args.parent_activity_id !== undefined)
              : undefined),
        },
        connectReminder,
      );
    },
  );
  server.registerTool(
    'update_activity',
    {
      description:
        'Report a change to the task, its status, or its originating chat_url, or acknowledge a live user_directive. Use needs_help when the user must act, done when the task is complete, or stopped to acknowledge the user’s Stop, then end this turn. When acknowledging a user_directive, sub-agents confirm their own directive_id with a short first-person directive_reply (for example, "Changing directions to …"), and main agents can forward targeted directives using forward_directives with exact thread IDs from user_directive.roster, then keep working. On a later request in the same chat, admitted work marks the same activity working. Routine browser steps require no update.',
      inputSchema: z
        .strictObject({
          activity_id: activityIdSchema,
          task: taskInput.optional(),
          status: activityStatusSchema.optional(),
          chat_url: chatUrlInputSchema,
          stop_id: z
            .uuid()
            .optional()
            .describe(
              'With stopped, copy control.stop_id exactly from the activity snapshot.',
            ),
          directive_id: z
            .uuid()
            .optional()
            .describe(
              'Acknowledge a live user_directive or ventrilo.monitor.directive event by copying its directive_id.',
            ),
          directive_reply: activityDirectiveReplySchema
            .optional()
            .describe(
              'With directive_id, a short first-person confirmation of the new direction you are taking, such as "Changing directions to …" (shown with a green check on Monitor).',
            ),
          forward_directives: z
            .array(forwardDirectiveSchema)
            .min(1)
            .max(16)
            .optional()
            .describe(
              'Optional fan-out from a main agent: send targeted steering instructions to specific sub-agents using their exact thread IDs from user_directive.roster (or the ventrilo.monitor.directive event roster).',
            ),
          note: activityNoteSchema
            .optional()
            .describe(
              'With needs_help, say what the user needs to do. With done or stopped, optionally leave a short summary or note.',
            ),
        })
        .refine(
          ({ task, status, chat_url, directive_id, forward_directives }) =>
            task !== undefined ||
            status !== undefined ||
            chat_url !== undefined ||
            directive_id !== undefined ||
            forward_directives !== undefined,
          {
            error:
              'Supply a changed task, status, chat_url, directive_id, or forward_directives.',
          },
        )
        .refine(
          ({
            status,
            stop_id,
            task,
            chat_url,
            directive_id,
            directive_reply,
            forward_directives,
          }) =>
            status === 'stopped'
              ? stop_id !== undefined &&
                task === undefined &&
                chat_url === undefined &&
                directive_id === undefined &&
                directive_reply === undefined &&
                forward_directives === undefined
              : stop_id === undefined,
          {
            error:
              'A Stop acknowledgment requires stop_id and cannot edit the task or chat_url.',
            path: ['stop_id'],
          },
        )
        .refine(
          ({ directive_id, directive_reply }) =>
            directive_reply === undefined || directive_id !== undefined,
          {
            error: 'directive_reply requires directive_id.',
            path: ['directive_reply'],
          },
        )
        .refine(
          ({ status, note }) =>
            status === 'needs_help'
              ? note !== undefined
              : status === 'done' || status === 'stopped' || note === undefined,
          {
            error:
              'Supply a note with needs_help. Only done and stopped also accept a note.',
            path: ['note'],
          },
        ),
      ...titled('Update task status', {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
    },
    async (args, context) => {
      const host = requestHost(context.mcpReq, fallbackHost);
      const binding = await resolveTracking(
        track,
        account,
        args.activity_id,
        context.mcpReq._meta,
        host,
      );
      if (binding.state === 'rejected') return trackingError(binding);
      const report =
        args.status === undefined
          ? undefined
          : activityReportSchema.parse({
              state: args.status,
              ...(args.note === undefined ? {} : { note: args.note }),
            });
      let updated: TrackingResult;
      let chatLink: ReturnType<typeof resolveChatUrl> = { url: null };
      if (args.chat_url !== undefined) {
        try {
          const native = nativeConversation(
            context.mcpReq._meta,
            binding.native?.startsWith('codex:') || host === 'Codex'
              ? 'Codex'
              : undefined,
          );
          chatLink = resolveChatUrl(args.chat_url, native);
        } catch (cause) {
          const error = new Error('Task tracking could not be validated.', {
            cause,
          });
          return trackingError({
            code: 'tracking-unavailable',
            message: error.message,
            activity_id: args.activity_id,
          });
        }
      }
      if (
        args.task === undefined &&
        report === undefined &&
        chatLink.url === null &&
        args.directive_id === undefined &&
        args.forward_directives === undefined
      )
        return withActivity(
          { content: [] },
          { ...binding, chat_link_note: chatLink.note },
          args.activity_id,
          { mode: 'full' },
        );
      try {
        updated = await track({
          kind: 'update',
          session_id: binding.session_id,
          activity: await activityKey(account, args.activity_id),
          ...(host === null ? {} : { usage_client: host }),
          ...(args.task === undefined ? {} : { task: args.task }),
          ...(report === undefined ? {} : { report }),
          ...(chatLink.url === null ? {} : { chat_url: chatLink.url }),
          ...(args.stop_id === undefined ? {} : { stop_id: args.stop_id }),
          ...(args.directive_id === undefined
            ? {}
            : { directive_id: args.directive_id }),
          ...(args.directive_reply === undefined
            ? {}
            : { directive_reply: args.directive_reply }),
          ...(args.forward_directives === undefined
            ? {}
            : { forward_directives: args.forward_directives }),
        });
      } catch (cause) {
        const error = new Error(
          'The monitor task update was not confirmed; it may still settle. Check the monitor before retrying.',
          { cause },
        );
        return withActivity(
          { ...jsonResult({ error: error.message }), isError: true },
          binding,
          args.activity_id,
          { mode: 'full' },
        );
      }
      if (updated.state === 'rejected')
        return trackingError(
          { ...updated, activity_id: args.activity_id },
          updated.control === undefined ? undefined : binding,
          { mode: 'full' },
        );
      return withActivity(
        { content: [] },
        { ...updated, chat_link_note: chatLink.note },
        args.activity_id,
        { mode: 'full', reminder: activityUpdateReminder(args.status) },
      );
    },
  );
  server.registerTool(
    'get_activity',
    {
      description:
        'Read your saved task, status, pending Stop and Monitor URL by exact activity_id, even offline. For read-only worker progress, pass your own activity_id and set delegated_activity_id to the worker’s activity_id. In a shared session both IDs must belong to that session.',
      inputSchema: z.strictObject({
        activity_id: activityIdSchema,
        delegated_activity_id: activityIdSchema
          .optional()
          .describe(
            'Optional activity_id of a delegated descendant. Returns only its status, retained request count and latest operation.',
          ),
      }),
      ...titled('Look up a task', {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
    },
    async ({ activity_id, delegated_activity_id }, context) => {
      const binding = await resolveTracking(
        track,
        account,
        activity_id,
        context.mcpReq._meta,
        requestHost(context.mcpReq, fallbackHost),
        { delegatedActivity: delegated_activity_id },
      );
      if (binding.state === 'rejected') return trackingError(binding);
      if (
        delegated_activity_id !== undefined &&
        binding.delegated_progress === undefined
      )
        return trackingError({
          code: 'tracking-unavailable',
          message:
            'Delegated progress is unavailable. Check the worker in Monitor.',
        });
      return activityReceipt(activity_id, binding);
    },
  );
  server.registerTool(
    'recover_activity',
    {
      description:
        'Recover a lost activity_id for an existing task in the originating chat. The host conversation must identify a single registered activity. Returns the saved task, status, any pending Stop, and Monitor URL.',
      inputSchema: z.strictObject({}),
      ...titled('Recover a lost task', {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
    },
    async (_args, context) => {
      const binding = await recoverTracking(
        track,
        account,
        context.mcpReq._meta,
        requestHost(context.mcpReq, fallbackHost),
      );
      if (binding.state === 'rejected') return trackingError(binding);
      if (binding.activity_id === undefined)
        return trackingError({
          code: 'tracking-unavailable',
          message:
            'Activity recovery did not return a handle. Retry recover_activity.',
        });
      return activityReceipt(binding.activity_id, binding);
    },
  );
  server.registerTool(
    'browsers',
    {
      description:
        'List connected Chrome profile names and IDs for the authenticated account. Reports incompatible extensions and setup guidance. Use this for a connection check, before or during a task.',
      inputSchema: z.strictObject({}),
      ...titled('List connected browsers', {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
    },
    () =>
      discoveryResult(async () => browserCatalog(await discovery.browsers())),
  );
  server.registerTool(
    'tabs',
    {
      description:
        'List tab IDs, titles, short URLs, and optional frozen/discarded state in the selected browser. Tab IDs and views belong to that browser installation. Use this for a visibility check or to select a tab before reading its page.',
      inputSchema: browserTargetSchema,
      ...titled('List open tabs', {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
    },
    ({ browser }) =>
      discoveryResult(async () => ({
        browser,
        tabs: await discovery.tabs({ browser }),
      })),
  );
  registerHelpTool(server, (req) => requestHost(req, fallbackHost) ?? 'other');
  if (submitFeedback !== undefined)
    for (const [kind, label] of [
      ['bug_report', 'bug report'],
      ['feature_request', 'feature request'],
    ] as const) {
      server.registerTool(
        `submit_${kind}`,
        {
          description: `Send a ${label} about Ventrilo to the Ventrilo team on behalf of the signed-in user. Always show the user the text and ask for explicit permission before calling this tool. Wait for approval of the text you will send. Accepted feedback is kept for 30 days and pruned daily. Available before browser connection or Monitor activity registration.`,
          inputSchema: feedbackInputSchema,
          ...titled(`Submit a ${label}`, {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true,
          }),
        },
        async ({ text }) => {
          try {
            const result = await submitFeedback(kind, text);
            if (result.status === 'submitted') return jsonResult(result);
            return {
              ...jsonResult({
                code: result.status,
                error: feedbackErrors[result.status],
              }),
              isError: true,
            };
          } catch (cause) {
            // RPC errors may include private submission details.
            console.error('Feedback inbox did not confirm submission.', {
              error_type:
                cause instanceof Error ? cause.constructor.name : typeof cause,
            });
            return {
              ...jsonResult({
                code: 'feedback-unconfirmed',
                error:
                  'Feedback submission could not be confirmed. Avoid submitting the same text again automatically.',
              }),
              isError: true,
            };
          }
        },
      );
    }
  server.registerTool(
    'see_page',
    {
      description:
        'Observe a tab. Default mode="image" returns a fresh screenshot and action view; mode="text" returns filtered loaded top-document prose/links (supports max_chars & offset windowing with heading outline; omits native field values, sensitive editors, and child frames). Re-extracts live page each call and refreshes link_ref tokens. Records activity in Monitor.',
      inputSchema: tabTool(
        seePageInputSchema
          .extend(seePageTextWindowFields)
          .extend(tabInput)
          .refine(
            ({ mode, max_chars, offset }) =>
              mode === 'text' ||
              (max_chars === undefined && offset === undefined),
            {
              error: 'max_chars and offset require mode="text".',
              path: ['mode'],
            },
          ),
      ),
      ...titled('Read a page', {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      }),
    },
    (args, context) =>
      browserResult(
        args,
        context,
        async (scoped, input) => {
          const { max_chars, offset, ...pageInput } = input;
          const page = await scoped.seePage(pageInput);
          if (page.mode === 'image')
            return pageResult(page, input.browser, { tab: input.tab });
          const { text, ...metadata } = page;
          if (max_chars === undefined && offset === undefined)
            return jsonResult({
              browser: input.browser,
              tab: input.tab,
              ...metadata,
              coverage_reminder: 'Filtered text from the loaded top document.',
              text,
            });
          const windowed = windowPageText(text, { max_chars, offset });
          return jsonResult({
            browser: input.browser,
            tab: input.tab,
            ...metadata,
            coverage_reminder: 'Filtered text from the loaded top document.',
            window: windowed.window,
            text: windowed.text,
          });
        },
        { readOnly: true },
      ),
  );
  server.registerTool(
    'reload_tab',
    {
      description:
        'Reload an existing HTTP(S) tab (including discarded or frozen/sleeping tabs) and return a fresh synthetic image and action view. Unsaved changes, scroll position, and in-memory page state may be lost.',
      inputSchema: tabTool(reloadTabInputSchema.extend(tabInput)),
      ...titled('Reload a tab', {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      }),
    },
    (args, context) =>
      browserResult(args, context, async (scoped, input) =>
        pageResult(await scoped.reloadTab(input), input.browser),
      ),
  );
  server.registerTool(
    'find_text',
    {
      description:
        'Find the next case-insensitive text match across top document and reachable iframes, reveal it, and return a fresh image. Changes native selection without activating the tab; inspect the image and do not replay uncertain calls.',
      inputSchema: tabTool(findTextInputSchema.extend(tabInput)),
      ...titled('Find text on a page', {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      }),
    },
    (args, context) =>
      browserResult(
        args,
        context,
        async (scoped, input) => {
          const result = await scoped.findText(input);
          return pageResult(result.page, input.browser, { find: result.find });
        },
        { readOnly: true },
      ),
  );
  server.registerTool(
    'click',
    {
      description:
        'Click pictured coordinates ({ view, x, y }) or a unique labeled control ({ tab|view, label }) in the top document, then observe (observe="image" default or "text"). Retains focus association for a subsequent write when clicking an overlay over a native field. ' +
        financialTransactionGuard,
      inputSchema: tabTool(clickInputSchema.safeExtend(tabInput)),
      ...titled('Click on a page', {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      }),
    },
    (args, context) =>
      browserResult(args, context, async (scoped, input) =>
        actionResult(await scoped.click(input), input.browser),
      ),
  );
  server.registerTool(
    'scroll',
    {
      description:
        'Scroll under the pictured coordinates in the given direction and see the updated page.',
      inputSchema: tabTool(scrollInputSchema.extend(tabInput)),
      ...titled('Scroll a page', {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      }),
    },
    (args, context) =>
      browserResult(args, context, async (scoped, input) =>
        pageResult(await scoped.scroll(input), input.browser),
      ),
  );
  server.registerTool(
    'seek_video',
    {
      description: `Set the current time (in seconds) of the video pictured at the given coordinates and see the updated page. Pierces transparent player overlays to target one pictured video without touching playback state or site controls. Returns a fresh image plus numeric video.duration and resulting video.current_time in seconds. Fails explicitly without changing the page when the point is not on a video, is covered by an opaque element or unavailable region, the video is still loading or has no seekable data, the video duration is unbounded, or seconds is outside the duration. ${coveredVideoGuidance}`,
      inputSchema: tabTool(seekVideoInputSchema.extend(tabInput)),
      ...titled('Seek a video', {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      }),
    },
    (args, context) =>
      browserResult(args, context, async (scoped, input) => {
        const result = await scoped.seekVideo(input);
        return pageResult(result.page, input.browser, { video: result.video });
      }),
  );
  server.registerTool(
    'inspect_video',
    {
      description: `Read metadata, buffered/seekable ranges, chapters, and subtitle/caption or thumbnail tracks (from HTML5 <track> elements as well as page-fetched WebVTT, SRT, TTML, or HLS subtitle playlists) from the video pictured at the given coordinates without changing playback state or invalidating the current view. Works even when a poster covers the video. ${coveredVideoGuidance}`,
      inputSchema: tabTool(inspectVideoInputSchema.safeExtend(tabInput)),
      ...titled('Inspect a video', {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      }),
    },
    (args, context) =>
      browserResult(
        args,
        context,
        async (scoped, input) =>
          jsonResult({
            browser: input.browser,
            video: await scoped.inspectVideo(input),
          }),
        { readOnly: true },
      ),
  );
  server.registerTool(
    'sample_video',
    {
      description: `Capture 1–16 timestamped frames from the video pictured at the given coordinates into one cropped contact-sheet PNG (keeps the current view valid unless live sampling leaves playback time unrestored). Pass timestamps OR optional start/end/count (omit start/end for an even overview across the full duration). Set source="thumbnails" to composite instantly from a standard WebVTT #xywh thumbnail track when inspect_video reports thumbnail_cues > 0; otherwise source="frames" (default) decodes real video frames and restores the prior time. ${coveredVideoGuidance}`,
      inputSchema: tabTool(sampleVideoInputSchema.safeExtend(tabInput)),
      ...titled('Sample video frames', {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      }),
    },
    (args, context) =>
      browserResult(
        args,
        context,
        async (scoped, input) => {
          const result = await scoped.sampleVideo(input);
          const { png, ...metadata } = result;
          return {
            content: [
              {
                type: 'image',
                mimeType: 'image/png',
                data: png,
                annotations: { audience: ['assistant'] },
              },
              {
                type: 'text',
                text: JSON.stringify({
                  browser: input.browser,
                  sample: metadata,
                }),
              },
            ],
          };
        },
        { readOnly: true },
      ),
  );
  server.registerTool(
    'open_link',
    {
      description:
        'Open an HTTP(S) url or link_ref (with opener tab from latest text read) in a new background tab. Close task-created tabs when finished. ' +
        financialTransactionGuard,
      inputSchema: tabTool(openLinkInputSchema.safeExtend(tabInput)),
      ...titled('Open a link in a new tab', {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      }),
    },
    (args, context) =>
      browserResult(args, context, async (scoped, input) =>
        jsonResult({
          browser: input.browser,
          tab: await scoped.openLink(input),
        }),
      ),
  );
  server.registerTool(
    'navigate_tab',
    {
      description:
        'Load an HTTP(S) URL in an existing tab (ask user before replacing pre-existing tabs). Returns observed/redirected/requested status; inspect with see_page and never blindly replay. ' +
        financialTransactionGuard,
      inputSchema: tabTool(navigateTabInputSchema.extend(tabInput)),
      ...titled('Go to a URL in a tab', {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      }),
    },
    (args, context) =>
      browserResult(args, context, async (scoped, input) =>
        jsonResult({
          browser: input.browser,
          navigation: await scoped.navigateTab(input),
        }),
      ),
  );
  server.registerTool(
    'close_tabs',
    {
      description:
        'Close 1–100 unique HTTP(S) tab IDs in bulk (ask user before closing pre-existing tabs). Returns per-tab closed/not_sent/unknown status; inspect tabs before retrying any unknown outcome.',
      inputSchema: tabTool(closeTabsInputSchema.extend(tabInput)),
      ...titled('Close tabs', {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      }),
    },
    (args, context) =>
      browserResult(args, context, async (scoped, input) => {
        const result = await scoped.closeTabs(input);
        let isError = false;
        for (const { status } of result.results)
          if (status !== 'closed') isError = true;
        return {
          ...jsonResult({ browser: input.browser, ...result }),
          isError,
        };
      }),
  );
  server.registerTool(
    'write',
    {
      description:
        'Replace an editable field (native text/number or contenteditable, including shadow DOM) by coordinates ({ view, x, y }) or unique label/placeholder ({ tab|view, label }) and observe (observe="image" default or "text"). Never uses system clipboard; inspect for acceptance and do not replay uncertain input. ' +
        financialTransactionGuard,
      inputSchema: tabTool(writeInputSchema.safeExtend(tabInput)),
      ...titled('Fill in a field', {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      }),
    },
    (args, context) =>
      browserResult(args, context, async (scoped, input) =>
        actionResult(await scoped.write(input), input.browser),
      ),
  );
  server.registerTool(
    'write_fields',
    {
      description:
        'Replace 1–8 native text/number fields ({ view, fields } or { tab, fields } with x/y or label targets), then observe once (observe="image" default or "text"). Coordinate batches bind upfront; label batches resolve sequentially. Inspect final result and do not replay partial input. ' +
        financialTransactionGuard,
      inputSchema: tabTool(writeFieldsInputSchema.safeExtend(tabInput)),
      ...titled('Fill in several fields', {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      }),
    },
    (args, context) =>
      browserResult(args, context, async (scoped, input) => {
        const result = await scoped.writeFields(input);
        const { page, ...metadata } = result;
        let response: CallToolResult;
        if (page === null)
          response = jsonResult({
            browser: input.browser,
            write_fields: metadata,
          });
        else
          response = actionResult(page, input.browser, {
            write_fields: metadata,
          });
        return result.state === 'stopped'
          ? { ...response, isError: true }
          : response;
      }),
  );
  server.registerTool(
    'click_points',
    {
      description:
        'Click 1–8 targets pictured in one view in order, then observe once. Stops without retry if any target/overlay changes; inspect the final image and do not replay partial input. ' +
        financialTransactionGuard,
      inputSchema: tabTool(clickPointsInputSchema.extend(tabInput)),
      ...titled('Click several points', {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      }),
    },
    (args, context) =>
      browserResult(args, context, async (scoped, input) => {
        const result = await scoped.clickPoints(input);
        const { page, ...metadata } = result;
        const response =
          page === null
            ? jsonResult({ browser: input.browser, click_points: metadata })
            : actionResult(page, input.browser, { click_points: metadata });
        return result.state === 'stopped'
          ? { ...response, isError: true }
          : response;
      }),
  );
  server.registerTool(
    'click_sequence',
    {
      description:
        'Click 1–8 targets sequentially with a fresh view per step (first target may use coordinates; subsequent targets use exact unique top-document semantic control labels). Stops on ambiguity or change without retry. ' +
        financialTransactionGuard,
      inputSchema: tabTool(clickSequenceInputSchema.extend(tabInput)),
      ...titled('Click controls in sequence', {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      }),
    },
    (args, context) =>
      browserResult(args, context, async (scoped, input) => {
        const result = await scoped.clickSequence(input);
        const { page, ...metadata } = result;
        const response =
          page === null
            ? jsonResult({ browser: input.browser, click_sequence: metadata })
            : actionResult(page, input.browser, { click_sequence: metadata });
        return result.state === 'stopped'
          ? { ...response, isError: true }
          : response;
      }),
  );
  server.registerTool(
    'press_key',
    {
      description:
        'Send one key (Enter, Escape, Backspace, Delete, Arrow*, Home, End, PageUp/Down) to the pictured control and observe (observe="image" default or "text"). Performs Enter/Backspace/Delete natively; other keys dispatch untrusted events only. Use write for text. ' +
        financialTransactionGuard,
      inputSchema: tabTool(pressKeyInputSchema.extend(tabInput)),
      ...titled('Press a key', {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      }),
    },
    (args, context) =>
      browserResult(args, context, async (scoped, input) =>
        actionResult(await scoped.pressKey(input), input.browser),
      ),
  );
  server.registerTool(
    'run_steps',
    {
      description:
        'Run 1–8 ordered steps ({action:"click"|"write"|"key"|"read_text"}) on a view or tab, then observe once (observe="image" default or "text"). Only batch known non-branching targets; key follows click/write. Inspect final result and never replay partial input. ' +
        financialTransactionGuard,
      inputSchema: tabTool(runStepsInputSchema.safeExtend(tabInput)),
      ...titled('Run several page steps', {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      }),
    },
    (args, context) =>
      browserResult(args, context, async (scoped, input) => {
        const result = await scoped.runSteps(input);
        const { page, ...metadata } = result;
        const response =
          page === null
            ? jsonResult({ browser: input.browser, run_steps: metadata })
            : actionResult(page, input.browser, { run_steps: metadata });
        return result.state === 'stopped'
          ? { ...response, isError: true }
          : response;
      }),
  );
  server.registerTool(
    'prepare_file_upload',
    {
      description:
        'Reserve a 5-minute one-time upload_url and file_ref for a local/sandbox file (exact size_bytes + lowercase sha256) so raw bytes never pass through the model. See get_ventrilo_help({ topic: "file_uploading" }).',
      inputSchema: fileUploadDeclarationSchema.extend({
        activity_id: activityIdSchema,
      }),
      ...titled('Prepare a file to attach', {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      }),
    },
    (args, context) =>
      browserResult(args, context, async (scoped, file) => {
        const { expires_at, ...prepared } =
          await scoped.prepareFileUpload(file);
        return jsonResult({
          ...prepared,
          expires_at: new Date(expires_at).toISOString(),
        });
      }),
  );
  server.registerTool(
    'attach_file_to_page',
    {
      description:
        'Attach one file (up to 10 MiB, via { file_ref } or { file_name, content_base64 }) to a pictured file input control and return a fresh image. Never transcribe file bytes through the model. ' +
        financialTransactionGuard,
      inputSchema: tabTool(
        uploadFileInputSchema.extend(tabInput).extend({
          file: z.union([fileBytesInputSchema, fileReferenceInputSchema]),
        }),
      ),
      ...titled('Attach a file to a webpage', {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      }),
    },
    (args, context) =>
      browserResult(args, context, async (scoped, input) => {
        try {
          if (!('file_ref' in input.file)) {
            const receipt = await checksumFileBytes(input.file);
            return pageResult(
              await scoped.uploadFile({
                ...input,
                file: input.file,
                sha256: receipt.sha256,
                size_bytes: receipt.size_bytes,
              }),
              input.browser,
            );
          }
          const { file_ref } = input.file;
          const file = await scoped.takeUploadedFile(file_ref);
          // Unless the browser establishes that no input reached the page, the
          // bytes are spent: replaying them could attach the file twice.
          let sent = false;
          try {
            const receipt = await checksumFileBytes(file);
            sent = true;
            const page = await scoped.uploadFile({
              ...input,
              file,
              sha256: receipt.sha256,
              size_bytes: receipt.size_bytes,
            });
            await settleUpload(scoped, file_ref, true);
            return pageResult(page, input.browser);
          } catch (cause) {
            await settleUpload(
              scoped,
              file_ref,
              sent &&
                !(
                  cause instanceof BrowserOperationError &&
                  cause.failure.action?.status === 'not-attempted'
                ),
            );
            throw cause;
          }
        } catch (cause) {
          if (!(cause instanceof FileTransferError)) throw cause;
          return {
            ...jsonResult({
              error: cause.message,
              code: cause.code,
              browser: input.browser,
              input: 'not_sent',
            }),
            isError: true,
          };
        }
      }),
  );
  if (fileTransferDiagnostics) {
    server.registerTool(
      'checksum_chat_attachment',
      {
        description:
          'Developer diagnostic for a ChatGPT attachment transfer. Pass the attachment reference supplied by ChatGPT and the current activity_id. Use a test file with a known checksum. The Worker fetches up to 10 MiB within 15 seconds and returns metadata, byte count, and SHA-256.',
        inputSchema: z.strictObject({
          file: chatAttachmentInputSchema.describe(
            'File reference supplied by ChatGPT for a user attachment.',
          ),
          activity_id: activityIdSchema.optional(),
        }),
        _meta: { 'openai/fileParams': ['file'] },
        ...titled('Get a ChatGPT attachment checksum', {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        }),
      },
      (input, context) =>
        sessionWork('receive_file', input, context, async (input) => {
          try {
            return jsonResult({
              ...(await checksumChatAttachment(input.file, {
                allowedHosts: attachmentAllowedHosts,
              })),
            });
          } catch (cause) {
            if (!(cause instanceof FileTransferError)) throw cause;
            return {
              ...jsonResult({ error: cause.message, code: cause.code }),
              isError: true,
            };
          }
        }),
    );
    server.registerTool(
      'checksum_local_file',
      {
        description:
          'Developer diagnostic for local executor-to-Worker file transfer. Pass the current activity_id and a test file whose checksum you know. Have the executor encode and pass the original bytes directly as base64, up to 10 MiB. The Worker returns metadata, byte count, and SHA-256.',
        inputSchema: fileBytesInputSchema.extend({
          activity_id: activityIdSchema.optional(),
        }),
        ...titled('Get a local file checksum', {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        }),
      },
      (input, context) =>
        sessionWork('receive_file_bytes', input, context, async (input) => {
          try {
            return jsonResult({ ...(await checksumFileBytes(input)) });
          } catch (cause) {
            if (!(cause instanceof FileTransferError)) throw cause;
            return {
              ...jsonResult({ error: cause.message, code: cause.code }),
              isError: true,
            };
          }
        }),
    );
  }
  if (eventsBackend !== undefined)
    registerMcpEvents(server, account, eventsBackend, {
      ownOrigin: new URL(monitorUrl).origin,
      ownerApp,
    });
  return server;
}

export interface McpRequestOptions {
  /** Verified OAuth redirect/app domain from the access token grant, if any. */
  readonly appDomain?: string | null;
  /** Optional comma-separated attachment CDN host allowlist override. */
  readonly attachmentAllowedHosts?: unknown;
  /** Optional MCP Events (io.modelcontextprotocol/events) backend. */
  readonly events?: McpEventsBackend;
  /** Authenticated OAuth app connection key isolating events per connected app. */
  readonly ownerApp?: string | undefined;
}

async function readMcpRequestBody(
  request: Request,
): Promise<
  { readonly ok: true; readonly value: unknown } | { readonly ok: false }
> {
  if (request.method.toUpperCase() !== 'POST' || request.body === null)
    return { ok: false };
  const mediaType = request.headers
    .get('Content-Type')
    ?.split(';')[0]
    ?.trim()
    .toLowerCase();
  if (mediaType !== 'application/json') return { ok: false };
  if (
    Number(request.headers.get('content-length')) >
    DEFAULT_MAX_REQUEST_BODY_SIZE
  )
    return { ok: false };
  const clonedBody = request.clone().body;
  if (clonedBody === null) return { ok: false };
  const reader = clonedBody.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let body = '';
  let completed = false;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        completed = true;
        break;
      }
      size += next.value.byteLength;
      if (size > DEFAULT_MAX_REQUEST_BODY_SIZE) return { ok: false };
      body += decoder.decode(next.value, { stream: true });
    }
    body += decoder.decode();
    const value: unknown = JSON.parse(body);
    return { ok: true, value };
  } catch {
    return { ok: false };
  } finally {
    reader.releaseLock();
    // Do not await cancel() on one tee branch of request.clone(): per WHATWG
    // Streams, its promise stays pending until the original request body is
    // also consumed or canceled, which deadlocks before SDK dispatch.
    if (!completed) void clonedBody.cancel().catch(() => undefined);
  }
}

export async function handleMcpRequest(
  request: Request,
  hostname: string,
  account: string,
  discovery: BrowserDiscoveryOperations,
  operations: (context: ThreadContext) => Promise<BrowserOperations>,
  monitorUrl: string,
  track: TrackSession,
  submitFeedback: SubmitFeedback | undefined,
  monitor?: MonitorApp,
  fileTransferDiagnostics = false,
  record?: RecordUsage,
  fallbackHost: AgentHost | null = null,
  options?: McpRequestOptions,
): Promise<Response> {
  const allowedHostname = z.hostname().parse(hostname);
  const enableFileTransferDiagnostics =
    fileTransferDiagnostics &&
    /^mcp-[a-z][a-z0-9]{1,19}\.ventrilo\.ai$/u.test(allowedHostname);
  const attachmentAllowedHosts = enableFileTransferDiagnostics
    ? parseChatAttachmentAllowedHosts(options?.attachmentAllowedHosts)
    : [];
  const verifiedAppsHost =
    monitor === undefined
      ? null
      : verifiedMonitorAppsHost(fallbackHost, options?.appDomain);
  const peekedBody =
    verifiedAppsHost === null && options?.events === undefined
      ? ({ ok: false } as const)
      : await readMcpRequestBody(request);
  const route = new URL(request.url).pathname === '/mcp/' ? '/mcp/' : '/mcp';
  const response = await createMcpHandler(
    (ctx) => {
      const activeMonitor =
        verifiedAppsHost !== null &&
        peekedBody.ok &&
        allowsMonitorAppRequest({
          oauthHost: verifiedAppsHost,
          era: ctx.era,
          body: peekedBody.value,
        })
          ? monitor
          : undefined;
      return createServer(
        account,
        discovery,
        operations,
        monitorUrl,
        track,
        submitFeedback,
        activeMonitor,
        enableFileTransferDiagnostics,
        record,
        fallbackHost,
        attachmentAllowedHosts,
        monitor?.browserSetupUrl,
        options?.events,
        options?.ownerApp,
      );
    },
    {
      route,
      corsOptions: false,
      allowedHostnames: [allowedHostname],
      allowedOriginHostnames: [allowedHostname],
      legacy: 'stateless',
    },
  ).fetch(
    request,
    peekedBody.ok ? { parsedBody: peekedBody.value } : undefined,
  );
  if (
    options?.events !== undefined &&
    peekedBody.ok &&
    isMcpDiscoveryBody(peekedBody.value)
  ) {
    return await withEventsCapabilityResponse(response);
  }
  return response;
}
