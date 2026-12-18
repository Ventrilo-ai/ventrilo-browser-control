import { type McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  activityKey,
  assertSafeWebhookUrl,
  mcpEventName,
  mcpEventSubscriptionIdSchema,
  type McpEventPollResult,
  type McpEventSubscribeResult,
} from '../monitor/index.ts';

export interface McpEventsBackend {
  readonly subscribe: (input: {
    readonly id: string;
    readonly name: typeof mcpEventName;
    readonly activity_key: string | null;
    readonly owner_app?: string | undefined;
    readonly url: string;
    readonly secret: string;
    readonly ttl_ms?: number | undefined;
  }) => Promise<McpEventSubscribeResult>;
  readonly unsubscribe: (
    id: string,
    ownerApp?: string,
  ) => Promise<Record<string, never>>;
  readonly poll: (input: {
    readonly name: typeof mcpEventName;
    readonly activity_key: string | null;
    readonly owner_app?: string | undefined;
    readonly cursor: string | null;
  }) => Promise<McpEventPollResult>;
}

const eventArgumentsSchema = z
  .strictObject({
    activity_id: z.uuid().optional(),
  })
  .optional();

const listParamsSchema = z.object({}).optional();

const subscribeParamsSchema = z.object({
  name: z.literal(mcpEventName),
  arguments: eventArgumentsSchema,
  delivery: z.object({
    mode: z.literal('webhook'),
    url: z.url().max(2048),
    secret: z.string().min(8).max(256),
    ttlMs: z
      .int()
      .positive()
      .max(7 * 24 * 60 * 60 * 1000)
      .optional(),
  }),
});

const unsubscribeParamsSchema = z
  .object({
    id: mcpEventSubscriptionIdSchema.optional(),
    subscriptionId: mcpEventSubscriptionIdSchema.optional(),
  })
  .refine(
    ({ id, subscriptionId }) =>
      id !== undefined || subscriptionId !== undefined,
    'Provide id or subscriptionId.',
  );

const pollParamsSchema = z.object({
  name: z.literal(mcpEventName),
  arguments: eventArgumentsSchema,
  cursor: z
    .string()
    .regex(/^\d{1,16}$/u)
    .nullable()
    .optional(),
});

const directiveEventDescriptor = {
  name: mcpEventName,
  description:
    'Emitted when the user sends a voice or text steering instruction from Ventrilo Monitor. Includes the user instruction, target agent metadata, and the full active agent roster so the main thread can decide which sub-agents to redirect, fan out changes to, or stop.',
  modes: ['webhook', 'poll'] as const,
  inputSchema: {
    type: 'object',
    properties: {
      activity_id: {
        type: 'string',
        format: 'uuid',
        description:
          'Optional root activity_id to receive directives only for that task family. Omit to receive directives for all active tasks in this account.',
      },
    },
    additionalProperties: false,
  },
  payloadSchema: {
    type: 'object',
    properties: {
      directive_id: { type: 'string', format: 'uuid' },
      target_thread: { type: 'string' },
      target_role: { type: 'string', enum: ['main', 'subagent'] },
      target_index: { type: 'integer', minimum: 0 },
      target_task: { type: 'string' },
      root_thread: { type: 'string' },
      instruction: { type: 'string' },
      source: { type: 'string', const: 'user_via_monitor' },
      roster: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            index: { type: 'integer', minimum: 0 },
            thread: { type: 'string' },
            role: { type: 'string', enum: ['main', 'subagent'] },
            task: { type: 'string' },
            status: {
              type: 'string',
              enum: ['working', 'needs_help', 'done', 'stopped'],
            },
          },
          required: ['index', 'thread', 'role', 'task', 'status'],
        },
      },
    },
    required: [
      'directive_id',
      'target_thread',
      'target_role',
      'target_index',
      'target_task',
      'root_thread',
      'instruction',
      'source',
      'roster',
    ],
  },
};

function validateWebhookSecret(secret: string): string {
  if (!secret.startsWith('whsec_'))
    throw new Error('Webhook delivery.secret must start with whsec_.');
  let decoded: string;
  try {
    decoded = atob(secret.slice('whsec_'.length));
  } catch (cause) {
    throw new Error('Webhook delivery.secret must be valid base64.', { cause });
  }
  if (decoded.length < 24 || decoded.length > 64)
    throw new Error('Webhook delivery.secret must decode to 24–64 bytes.');
  return secret;
}

async function deterministicSubscriptionId(
  account: string,
  ownerApp: string,
  url: string,
  name: string,
  activityKeyValue: string | null,
): Promise<string> {
  const canonical = JSON.stringify({
    account,
    ownerApp,
    url,
    name,
    activity: activityKeyValue,
  });
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical)),
  );
  const hex = [...digest.slice(0, 12)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  return `sub_${hex}`;
}

export function registerMcpEvents(
  server: McpServer,
  account: string,
  backend: McpEventsBackend,
  options?: {
    readonly ownOrigin?: string | undefined;
    readonly ownerApp?: string | undefined;
  },
): void {
  const ownerApp = options?.ownerApp ?? '';
  const ownOrigin = options?.ownOrigin;

  server.server.registerCapabilities({
    extensions: {
      'io.modelcontextprotocol/events': {},
    },
  });

  server.server.setRequestHandler(
    'events/list',
    { params: listParamsSchema },
    () =>
      Promise.resolve({
        events: [directiveEventDescriptor],
      }),
  );

  server.server.setRequestHandler(
    'events/subscribe',
    { params: subscribeParamsSchema },
    async (params) => {
      const url = assertSafeWebhookUrl(params.delivery.url, ownOrigin);
      const secret = validateWebhookSecret(params.delivery.secret);
      const scopedActivity =
        params.arguments?.activity_id === undefined
          ? null
          : await activityKey(
              account,
              params.arguments.activity_id.toLowerCase(),
            );
      const id = await deterministicSubscriptionId(
        account,
        ownerApp,
        url,
        params.name,
        scopedActivity,
      );
      return await backend.subscribe({
        id,
        name: params.name,
        activity_key: scopedActivity,
        owner_app: ownerApp,
        url,
        secret,
        ...(params.delivery.ttlMs === undefined
          ? {}
          : { ttl_ms: params.delivery.ttlMs }),
      });
    },
  );

  server.server.setRequestHandler(
    'events/unsubscribe',
    { params: unsubscribeParamsSchema },
    async (params) => {
      const id = params.subscriptionId ?? params.id;
      if (id !== undefined) await backend.unsubscribe(id, ownerApp);
      return {};
    },
  );

  server.server.setRequestHandler(
    'events/poll',
    { params: pollParamsSchema },
    async (params) => {
      const scopedActivity =
        params.arguments?.activity_id === undefined
          ? null
          : await activityKey(
              account,
              params.arguments.activity_id.toLowerCase(),
            );
      return await backend.poll({
        name: params.name,
        activity_key: scopedActivity,
        owner_app: ownerApp,
        cursor: params.cursor ?? null,
      });
    },
  );
}
