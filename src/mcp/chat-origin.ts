import { z } from 'zod';
import { automaticChatUrl, chatUrlSchema } from '../monitor/index.ts';
import type { nativeConversation } from './session.ts';

// Generous ingress cap so empty or overlong bookmark values fail softly with a
// `chat_link_note` instead of blocking task registration.
export const chatUrlInputSchema = z
  .string()
  .max(8192)
  .optional()
  .describe(
    'Include whenever your environment exposes this chat’s URL (https://claude.ai/chat/..., https://chatgpt.com/c/..., claude://code/continue?session=<CLAUDE_CODE_HOST_SESSION_ID>, or codex://threads/<CODEX_THREAD_ID>) so the user can jump straight back to this chat from Monitor in one click instead of hunting for it later. Omit if unavailable; never guess.',
  );

const claudeChatPath = /^\/chat\/[^/]+/u;
const chatgptChatPath = /^\/(?:c|g\/[^/]+\/c)\/[^/]+/u;
const unusableNote =
  'The supplied chat_url could not be used to link this chat.';

function normalizeChatUrl(
  rawUrl: string,
  native: ReturnType<typeof nativeConversation>,
): string | null {
  const trimmed = rawUrl.trim();
  // Reject scheme-relative forms like `https:chatgpt.com/c/123` whose meaning
  // changes inside an HTTPS Monitor anchor.
  if (
    !trimmed.startsWith('https://') &&
    !trimmed.startsWith('codex://') &&
    !trimmed.startsWith('claude://')
  )
    return null;
  const parsed = chatUrlSchema.safeParse(trimmed);
  if (!parsed.success) return null;
  const allowed = automaticChatUrl(parsed.data);
  if (allowed === null) return null;
  const url = new URL(allowed);
  if (url.protocol === 'codex:') {
    const id = url.pathname.slice(1).toLowerCase();
    return native?.source === 'codex' && native.id !== id
      ? null
      : `codex://threads/${id}`;
  }
  if (url.protocol === 'claude:') return url.href;
  const validPath =
    (url.origin === 'https://claude.ai' && claudeChatPath.test(url.pathname)) ||
    (url.origin === 'https://chatgpt.com' &&
      chatgptChatPath.test(url.pathname));
  return validPath ? url.href : null;
}

/** A bookmark candidate. Host correlation still owns task admission. */
export function resolveChatUrl(
  rawUrl: string | undefined,
  native: ReturnType<typeof nativeConversation>,
): { readonly url: string | null; readonly note?: string } {
  if (rawUrl === undefined) return { url: null };
  const url = normalizeChatUrl(rawUrl, native);
  return url === null ? { url: null, note: unusableNote } : { url };
}

/**
 * Targeted follow-up hint when a root task connects without `chat_url` from a
 * host whose return link lives in a local shell env var (`Claude Code`, `Codex`).
 * Omitted for delegated child workers (which inherit parent env vars) and hosts
 * without a shell-readable return link.
 */
export function missingChatUrlHint(
  host: string | null | undefined,
  isChild: boolean,
): string | undefined {
  if (isChild) return undefined;
  if (host === 'Claude Code')
    return 'No chat_url was supplied. If you are in Claude Desktop’s Code tab (CLAUDE_CODE_ENTRYPOINT=claude-desktop) and CLAUDE_CODE_HOST_SESSION_ID is set in your shell, read it and call update_activity({ activity_id, chat_url: "claude://code/continue?session=<CLAUDE_CODE_HOST_SESSION_ID>" }) so the user can jump back to this chat from Monitor. Skip if unset.';
  if (host === 'Codex')
    return 'No chat_url was supplied. If you are in a local Codex chat and CODEX_THREAD_ID is set in your shell, read it and call update_activity({ activity_id, chat_url: "codex://threads/<CODEX_THREAD_ID>" }) so the user can jump back to this chat from Monitor. Skip for cloud tasks or if unset.';
  return undefined;
}
