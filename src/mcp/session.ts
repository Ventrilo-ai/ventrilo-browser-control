import { z } from 'zod';
import {
  activityKey,
  trackingRecovery,
  type AgentHost,
  type TrackingRequest,
} from '../monitor/index.ts';
import type { ActivityTrackingResult } from '../browser-bridge/index.ts';

export type TrackSession = (
  input: TrackingRequest,
  includeActivityUsage?: boolean,
) => Promise<ActivityTrackingResult>;
/** Only demonstrated conversation fields qualify; transport/root/call IDs do not. */
export function nativeConversation(
  value: unknown,
  host?: AgentHost | null,
): { readonly source: 'codex' | 'chatgpt'; readonly id: string } | null {
  const meta = z.record(z.string(), z.unknown()).parse(value ?? {});
  const encoded = meta['x-codex-turn-metadata'];
  const decoded: unknown =
    typeof encoded === 'string' ? JSON.parse(encoded) : encoded;
  const nested = z
    .object({ thread_id: z.uuid().optional() })
    .optional()
    .parse(decoded);
  const isCodex = host === 'Codex' || nested !== undefined;
  const direct = isCodex
    ? z.uuid().optional().parse(meta['threadId'])
    : undefined;
  if (
    direct !== undefined &&
    nested?.thread_id !== undefined &&
    direct.toLowerCase() !== nested.thread_id.toLowerCase()
  )
    throw new Error('Native thread identities disagree. ' + trackingRecovery);
  const codex = direct ?? nested?.thread_id;
  if (codex !== undefined) return { source: 'codex', id: codex.toLowerCase() };
  const chat = z
    .string()
    .min(1)
    .max(1024)
    .refine(
      (value) => value.trim().length > 0,
      'Conversation identity must not be blank.',
    )
    .optional()
    .parse(meta['openai/session']);
  return chat === undefined ? null : { source: 'chatgpt', id: chat };
}
export async function nativeSessionKey(
  account: string,
  metadata: unknown,
  host?: AgentHost | null,
): Promise<string | null> {
  return nativeConversationKey(account, nativeConversation(metadata, host));
}

export async function nativeConversationKey(
  account: string,
  native: ReturnType<typeof nativeConversation>,
): Promise<string | null> {
  return native === null
    ? null
    : native.source +
        ':' +
        (await activityKey(
          account,
          JSON.stringify([native.source, native.id]),
        ));
}
