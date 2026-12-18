import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/server';
import {
  trackingRecovery,
  type ActivityControl,
  type ActivityDirective,
  type ActivityReport,
  type TrackingResult,
} from '../monitor/index.ts';

export const activityIdSchema = z
  .uuid({ error: trackingRecovery })
  .transform((value) => value.toLowerCase())
  .describe('Task activity_id from connect.');

export type ActivityBinding = Extract<TrackingResult, { state: 'linked' }> & {
  readonly monitor_url?: string | undefined;
  readonly chat_link_note?: string | undefined;
};
type ActivityRejection = Extract<TrackingResult, { state: 'rejected' }>;

export const activityReminder =
  'Call update_activity when the task changes, you need the user’s help, or you finish. Continue the same activity when the user follows up in the originating chat.';

export const connectReminder =
  'Keep this activity_id for later calls and share monitor_url with the user. If you delegate browser work to subagents, give each child this activity_id as parent_activity_id so each worker calls connect and uses its own returned activity_id. ' +
  'For users following or revisiting the work, you and each worker must give every tab call a caption_title and a caption explaining what you are checking and why. ' +
  activityReminder;

const stoppedReminder = 'The user stopped this task. End this turn now.';

function pendingStopReminder(
  control: ActivityControl | undefined,
  activityId: string | undefined,
): string | undefined {
  if (control?.stop_id === undefined) return undefined;
  if (activityId === undefined)
    return 'The user stopped this task. Call recover_activity({}) in the originating chat to recover the exact activity_id. If recovery returns a pending control.stop_id, acknowledge it with update_activity using that activity_id, status="stopped", and control.stop_id as stop_id. Then end this turn.';
  return 'The user stopped this task. Acknowledge Stop with update_activity using the exact activity_id, status="stopped", and control.stop_id as stop_id. End this turn after acknowledging.';
}

function pendingDirectiveReminder(
  directive: ActivityDirective | undefined,
  binding: ActivityBinding,
): string | undefined {
  if (directive === undefined) return undefined;
  const isSubagent =
    binding.parent_thread !== undefined ||
    (binding.agent_index !== undefined && binding.agent_index > 0);
  if (isSubagent)
    return 'The user sent live steering guidance from Ventrilo Monitor in user_directive. Follow user_directive.instruction immediately, acknowledge your directive_id once with update_activity({ activity_id, directive_id: user_directive.directive_id, directive_reply, task? }) using a short first-person directive_reply (for example, "Changing directions to …"), and continue working (do not end your turn unless the instruction asks you to stop).';
  const hasRoster = binding.roster !== undefined && binding.roster.length > 1;
  if (hasRoster)
    return 'The user sent live steering guidance from Ventrilo Monitor in user_directive. Follow user_directive.instruction immediately, acknowledge it once with update_activity({ activity_id, directive_id: user_directive.directive_id, directive_reply, task?, forward_directives? }), and continue working (do not end your turn unless the instruction asks you to stop). To redirect specific sub-agents, pass forward_directives: [{ thread, instruction }] using the exact thread IDs from user_directive.roster.';
  return 'The user sent live steering guidance from Ventrilo Monitor in user_directive. Follow user_directive.instruction immediately, acknowledge it once with update_activity({ activity_id, directive_id: user_directive.directive_id, directive_reply, task?, forward_directives? }) using a short first-person directive_reply (for example, "Changing directions to …"), and continue working (do not end your turn unless the instruction asks you to stop). If you are a main agent redirecting specific sub-agents, pass forward_directives: [{ thread, instruction }] using the exact thread IDs from user_directive.roster.';
}

export function activityUpdateReminder(
  status: ActivityReport['state'] | undefined,
): string | undefined {
  if (status === 'needs_help')
    return 'If the action in the note is still needed, ask the user in the originating chat. End this turn.';
  if (status === 'done')
    return 'Share the final result if you just finished. End this turn.';
  if (status === 'stopped') return stoppedReminder;
  return undefined;
}

export function activityWorkReminder(
  before: ActivityControl | undefined,
  after: ActivityControl | undefined,
): string | undefined {
  if (
    before !== undefined &&
    after !== undefined &&
    before.revision !== after.revision
  )
    return 'The task changed while this call was in progress. End this turn now.';
  return undefined;
}

export type EnvelopeMode = 'full' | 'lean';

export interface ActivityEnvelopeOptions {
  readonly mode: EnvelopeMode;
  readonly reminder?: string | undefined;
  readonly directive?: ActivityDirective | undefined;
  readonly monitor_url?: string | undefined;
  readonly monitor_invitation?: string | undefined;
  readonly monitor_invitation_issue?: string | undefined;
  readonly monitor_issue?: string | undefined;
}

const jsonObjectSchema = z.record(z.string(), z.unknown());

function parseJsonObject(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new Error('Activity-scoped tool payload must be valid JSON.', {
      cause,
    });
  }
  const validated = jsonObjectSchema.safeParse(parsed);
  if (!validated.success)
    throw new Error('Activity-scoped tool payload must be a JSON object.');
  return validated.data;
}

function mergeEnvelope(
  envelope: Record<string, unknown>,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  for (const key of Object.keys(payload)) {
    if (Object.hasOwn(envelope, key))
      throw new Error(
        `Activity-scoped tool payload collided with activity envelope key: ${key}`,
      );
  }
  return { ...envelope, ...payload };
}

export function controlChanged(
  before: ActivityControl | undefined,
  after: ActivityControl | undefined,
): boolean {
  if (before === undefined && after === undefined) return false;
  if (before === undefined || after === undefined) return true;
  return (
    before.revision !== after.revision ||
    before.state !== after.state ||
    before.stop_id !== after.stop_id ||
    before.directive?.id !== after.directive?.id ||
    before.directive?.state !== after.directive?.state
  );
}

/** Merge the activity envelope with one text JSON payload or [image, JSON]. */
export function withActivity(
  result: CallToolResult,
  binding: ActivityBinding,
  activityId: string | undefined,
  options: ActivityEnvelopeOptions,
): CallToolResult {
  const { control, report } = binding;
  const activeDirective =
    options.directive ??
    (control?.directive?.state === 'pending' ? control.directive : undefined);
  let status = report?.state ?? null;
  if (control?.stop_id !== undefined) status = 'stopped';
  else if (control?.state === 'working') status = 'working';
  else if (
    control?.state === 'stopped' &&
    (status === null || status === 'working')
  )
    status = 'stopped';
  const monitorUrl = options.monitor_url ?? binding.monitor_url;
  const note =
    report?.state === status && 'note' in report ? report.note : undefined;
  const reminder =
    pendingStopReminder(control, activityId) ??
    pendingDirectiveReminder(activeDirective, binding) ??
    options.reminder ??
    activityReminder;
  const userDirectiveBlock =
    activeDirective === undefined
      ? {}
      : {
          user_directive: {
            directive_id: activeDirective.id,
            source: 'user_via_monitor' as const,
            instruction: activeDirective.instruction,
            ...(binding.roster === undefined ? {} : { roster: binding.roster }),
          },
        };
  const envelope: Record<string, unknown> =
    options.mode === 'full'
      ? {
          ...(activityId === undefined ? {} : { activity_id: activityId }),
          ...(binding.agent_index === undefined
            ? {}
            : { agent_index: binding.agent_index }),
          ...(binding.agent_label === undefined
            ? {}
            : { agent_label: binding.agent_label }),
          ...(monitorUrl === undefined ? {} : { monitor_url: monitorUrl }),
          ...(binding.chat_link_note === undefined
            ? {}
            : { chat_link_note: binding.chat_link_note }),
          ...(binding.task === undefined ? {} : { task: binding.task }),
          status,
          ...(note === undefined ? {} : { note }),
          ...(control === undefined ? {} : { control }),
          ...userDirectiveBlock,
          reminder,
          ...(options.monitor_invitation === undefined
            ? {}
            : { monitor_invitation: options.monitor_invitation }),
          ...(options.monitor_invitation_issue === undefined
            ? {}
            : { monitor_invitation_issue: options.monitor_invitation_issue }),
          ...(options.monitor_issue === undefined
            ? {}
            : { monitor_issue: options.monitor_issue }),
        }
      : {
          ...(activityId === undefined ? {} : { activity_id: activityId }),
          ...(options.monitor_url === undefined
            ? {}
            : { monitor_url: options.monitor_url }),
          ...(options.monitor_invitation === undefined
            ? {}
            : { monitor_invitation: options.monitor_invitation }),
          ...(options.monitor_invitation_issue === undefined
            ? {}
            : { monitor_invitation_issue: options.monitor_invitation_issue }),
          ...(options.monitor_issue === undefined
            ? {}
            : { monitor_issue: options.monitor_issue }),
          ...userDirectiveBlock,
          status,
        };
  if (result.content.length === 0)
    return {
      ...result,
      content: [{ type: 'text', text: JSON.stringify(envelope) }],
    };
  if (result.content.length === 1) {
    const [block] = result.content;
    if (block?.type !== 'text')
      throw new Error(
        'Activity-scoped single-block result must contain one JSON text block.',
      );
    const payload = parseJsonObject(block.text);
    return {
      ...result,
      content: [
        {
          type: 'text',
          text: JSON.stringify(mergeEnvelope(envelope, payload)),
        },
      ],
    };
  }
  if (result.content.length === 2) {
    const [imageBlock, textBlock] = result.content;
    if (imageBlock?.type !== 'image' || textBlock?.type !== 'text')
      throw new Error(
        'Activity-scoped image result must contain [image, JSON text].',
      );
    const metadata = parseJsonObject(textBlock.text);
    return {
      ...result,
      content: [
        imageBlock,
        {
          type: 'text',
          text: JSON.stringify(mergeEnvelope(envelope, metadata)),
        },
      ],
    };
  }
  throw new Error('Activity-scoped result exceeded expected content blocks.');
}

export function stoppedWork(
  binding: ActivityBinding,
  activityId: string | undefined,
): CallToolResult {
  return trackingError(
    {
      code: 'activity-stopped',
      message: 'The user stopped this task.',
      activity_id: activityId,
    },
    binding,
  );
}

export function directivePausedWork(
  binding: ActivityBinding,
  activityId: string | undefined,
  directive: ActivityDirective,
): CallToolResult {
  return withActivity(
    {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error:
              'Paused before browser input because the user sent new steering guidance from Ventrilo Monitor.',
            code: 'activity-directive-pending',
            input: 'not_sent',
          }),
        },
      ],
      isError: true,
    },
    binding,
    activityId,
    { mode: 'full', directive },
  );
}

export function trackingError(
  failure: Pick<ActivityRejection, 'message' | 'code' | 'control'> & {
    readonly activity_id?: string | undefined;
    readonly stopStatusUnavailable?: true;
  },
  binding?: ActivityBinding,
  options?: Partial<Pick<ActivityEnvelopeOptions, 'mode'>>,
): CallToolResult {
  let reminder =
    failure.code === 'activity-stopped' ? stoppedReminder : undefined;
  if (failure.stopStatusUnavailable)
    reminder =
      'The user stopped this task. Call get_activity({ activity_id }) with the exact activity_id to check for a pending Stop. If it returns control.stop_id, acknowledge it with update_activity using that activity_id, status="stopped", and control.stop_id as stop_id. Then end this turn.';
  const errorPayload = {
    error: failure.message,
    code: failure.code ?? 'invalid-tracking-id',
    input: 'not_sent' as const,
  };
  if (binding === undefined)
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ...errorPayload,
            activity_id: failure.activity_id,
            control: failure.control,
            reminder:
              pendingStopReminder(failure.control, failure.activity_id) ??
              reminder,
          }),
        },
      ],
      isError: true,
    };
  const effectiveBinding: ActivityBinding = {
    ...binding,
    control: failure.control ?? binding.control,
  };
  const mode: EnvelopeMode =
    options?.mode ??
    (failure.code === 'activity-stopped' ||
    failure.code === 'activity-control-changed' ||
    failure.stopStatusUnavailable ||
    effectiveBinding.control?.stop_id !== undefined
      ? 'full'
      : 'lean');
  return withActivity(
    {
      content: [{ type: 'text', text: JSON.stringify(errorPayload) }],
      isError: true,
    },
    effectiveBinding,
    failure.activity_id,
    { mode, reminder },
  );
}
