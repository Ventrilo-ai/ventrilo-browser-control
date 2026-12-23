/**
 * Server-hosted product FAQ and focused reference guides for `get_ventrilo_help`.
 * Content stays host-neutral in shared summaries and orders host-specific notes
 * at call time from the caller's resolved client without branching tool schemas.
 */
import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { titled } from './tool-label.ts';

type ChatLinkSection = 'claude' | 'chatgpt' | 'codex' | 'other';

const chatLinkSections: readonly (readonly [ChatLinkSection, string])[] = [
  [
    'claude',
    [
      '### Claude',
      '- On `claude.ai`, if your environment exposes the current `https://claude.ai/chat/...` URL, pass it as `chat_url` on `connect` so Monitor’s **Open chat** button returns to this chat.',
      '- In the Claude desktop app’s Code tab (`CLAUDE_CODE_ENTRYPOINT=claude-desktop`), when `CLAUDE_CODE_HOST_SESSION_ID` is set (and you are not a delegated child session inheriting a parent’s ID), pass `chat_url: "claude://code/continue?session=<CLAUDE_CODE_HOST_SESSION_ID>"`.',
      '- Terminal-only Claude Code sessions without a web or desktop session link should omit `chat_url` rather than guessing.',
    ].join('\n'),
  ],
  [
    'chatgpt',
    [
      '### ChatGPT',
      '- If your environment exposes the current `https://chatgpt.com/...` conversation URL, pass it as `chat_url` on `connect`.',
      '- If no URL is exposed, omit `chat_url`.',
    ].join('\n'),
  ],
  [
    'codex',
    [
      '### Local Codex',
      '- Only when the host establishes a local Codex thread, read `CODEX_THREAD_ID` from the executor environment and pass `chat_url: "codex://threads/<thread UUID>"`.',
      '- Omit the link for cloud tasks, unknown environments, or delegated workers that merely inherited a parent’s `CODEX_THREAD_ID`.',
    ].join('\n'),
  ],
  [
    'other',
    [
      '### Other hosts',
      '- Automatic chat bookmarks currently accept `https://claude.ai/...`, `https://chatgpt.com/...`, `claude://code/continue?session=local_...`, and validated `codex://threads/<uuid>` destinations.',
      '- Omit `chat_url` when your host does not expose one of those URLs.',
    ].join('\n'),
  ],
];

function preferredChatSection(client: string | undefined): ChatLinkSection {
  const lower = client?.trim().toLowerCase() ?? '';
  if (lower.includes('codex')) return 'codex';
  if (lower.includes('chatgpt')) return 'chatgpt';
  if (lower.includes('claude')) return 'claude';
  if (lower.includes('gemini') || lower.includes('antigravity')) return 'other';
  return 'claude';
}

function chatLinkingGuide(client: string | undefined): string {
  const lead = preferredChatSection(client);
  const ordered = [
    ...chatLinkSections.filter(([key]) => key === lead),
    ...chatLinkSections.filter(([key]) => key !== lead),
  ].map(([, body]) => body);
  return [
    '# Linking Monitor back to a chat',
    'Always pass `chat_url` on `connect` whenever your host exposes it: it powers Monitor’s **Open chat** button so the user can jump straight back to this conversation (especially after a `needs_help` pause or while reviewing finished tasks) without hunting for it. It never gates browser execution — omit it when unavailable and never invent a URL.',
    ...ordered,
    'If you connected without `chat_url` and later find the URL, call `update_activity({ activity_id, chat_url })` to attach it to the same task instead of calling `connect` again. The user can also attach or edit the bookmark from Monitor with **Link chat**.',
  ].join('\n\n');
}

interface HelpTopicDefinition {
  readonly summary: string;
  readonly guide: string | ((client: string | undefined) => string);
}

export const localReconnectHint =
  'After restarting a local server with paired Chrome, keep the client open and retry browsers({}) for up to 30 seconds. If still offline, ask the user to choose Reconnect in Monitor in that profile.';

const helpTopics = {
  file_uploading: {
    summary:
      'How to attach local or sandbox files to website file inputs safely.',
    guide: [
      '# Attaching files to webpages',
      'Use `attach_file_to_page` with the pictured file control from a current image view (up to 10 MiB). Never print or transcribe raw file bytes through the model.',
      '## From a shell or code sandbox (`prepare_file_upload`)',
      '1. Measure the exact file size and lowercase SHA-256 (for example `wc -c` and `shasum -a 256`).',
      '2. Call `prepare_file_upload` with `{ activity_id, file_name, size_bytes, sha256 }` (and optional `mime_type`).',
      '3. Upload the file bytes in one HTTP request to the returned `upload_url`, for example: `curl -sS --fail-with-body --data-binary @FILE UPLOAD_URL`.',
      '4. Pass `file: { file_ref }` to `attach_file_to_page`.',
      'The one-time link accepts only the declared bytes and expires at `expires_at` (5 minutes). A `file_ref` serves one attachment that may have reached the page; after an attach error reporting `input: "not_sent"`, retry the same `file_ref` until `expires_at` only if the reference itself is still available (not after `file-upload-unavailable`).',
      '## From a local executor that passes original bytes directly',
      'Pass `file: { file_name, content_base64 }` directly to `attach_file_to_page` without transcribing bytes through model text.',
      'The website may begin uploading immediately after attachment; inspect the returned image before taking the next step.',
      'Do not attach a file to initiate, prepare, or submit a financial transaction (such as a transfer, payroll, or bill-pay batch); refuse and hand off to Chrome instead.',
    ].join('\n\n'),
  },
  coordinates: {
    summary:
      'Image views, coordinate scaling, text mode vs image mode, and batch input tools.',
    guide: [
      '# Reading pages and targeting coordinates',
      '- Use `see_page(mode="text")` for prose, lists, and links (covers filtered, loaded top-document content; `limited_by` reports whether an extraction budget was hit). Pass optional `max_chars` and `offset` in text mode for a bounded slice with `window` metadata and an initial heading `outline` (each call re-extracts the live page and replaces earlier `link_ref` references, so offsets apply to that read); omit both for the full extracted text up to 120,000 characters. For inventories, compare distinct observed items with a page-provided total when their scopes match. For protected links whose URL is withheld, pass `link_ref` to `open_link` with the same opener `tab`; when passing `url`, `tab` is optional.',
      '- `navigate_tab` waits up to 4.5s and returns `navigation` (`observed`, `redirected`, or `requested` with `loading_state` and `reason` when available); inspect the tab with `see_page` after redirects or unconfirmed landings.',
      '- A completed call can show an error page. Check `response_status` when present (404 missing, 429 rate limited) and inspect the content. If you see a bot check, name it in the next caption or request help. Never infer one from HTTP status alone.',
      '- Tab IDs and views belong to the selected browser installation. Independent reads on different tabs may overlap when your host and task permit it; keep work on one tab sequential.',
      '- Use `see_page` (default `image` mode) for visual layout and before any coordinate input. Coordinates are pixels in the returned `image_width` x `image_height` frame; scale coordinates if your copy was resized.',
      '- For structured pages, `click`, `write`, `write_fields`, and `run_steps` also accept semantic `label` targets (pass `tab` or `view`, never both) and `observe="text"` to verify DOM text in the same call while Monitor still captures screenshots asynchronously.',
      '- `write` replaces native text/number fields and `contenteditable` editors. After clicking a control overlay that focuses a native field underneath, one `write` can target that overlay in the fresh returned view.',
      '- `run_steps` runs 1–8 click/write/key/read_text steps in one call (`read_text` captures intermediate DOM text into that step’s receipt; `key` follows a prior click/write step). Only batch deterministic steps whose targets are already known on the current page — use individual `observe="text"` calls when later targets depend on how the page responds.',
      '- `click_sequence` clicks 1–8 controls using fresh intermediate views (first target may be coordinates; subsequent targets use exact accessibility/semantic names in the top document).',
      '- For `click_points` and coordinate batches in `write_fields`, use one current view. In `write_fields` and `run_steps`, put coordinates before labels or `read_text`. Label fields resolve in order. After a partial batch, check which inputs were sent and inspect the page before continuing with unmet steps. Text mode omits field values. Use a fresh image to check visible values.',
      '- `drag` moves the pointer from `x,y` to `to_x,to_y` in a current image view. Start on an object to move it or on a visible handle to resize it. Use a straight path in the top document clear of frames. Check the returned image for the actual result. Page-dispatched events cannot guarantee native dragging, pointer capture, or application acceptance.',
      '- `seek_video` sets a pictured video’s time in seconds (including in background task tabs) and returns a fresh screenshot with numeric `video.duration` and `video.current_time`.',
      '- `inspect_video` reads a pictured video’s duration, buffered/seekable ranges, chapters, and WebVTT caption/thumbnail tracks without mutating playback or invalidating the current view.',
      '- `sample_video` captures 1–16 timestamped frames from a pictured video into one cropped contact-sheet PNG (using decoded frames by default, or `source="thumbnails"` for instant WebVTT `#xywh` sprite overviews).',
    ].join('\n\n'),
  },
  delegation: {
    summary:
      'Grouping delegated subagents under one Monitor task with parent_activity_id.',
    guide: [
      '# Delegated browser workers',
      'Ask every worker to label each tab call with caption_title and caption. Name the source and purpose so someone following parallel investigations can tell them apart.',
      '1. The originating agent registers the user’s task once with `connect` and keeps its `activity_id`.',
      '2. Before delegating browser work, each immediate parent gives every direct child: that parent’s own returned `activity_id` as `parent_activity_id`, plus the child’s scoped task.',
      '3. Each worker calls `connect` with `parent_activity_id`, its own `agent` label, and its scoped `task`. It uses its own returned `activity_id` for all browser and file calls (never the parent’s handle).',
      '4. Nested workers pass their immediate worker parent’s `activity_id`, not the root’s.',
      '5. If a worker’s `connect` outcome is uncertain, check the candidate handle with `get_activity({ activity_id })` before registering again.',
      '6. To check progress from your original conversation, save the worker’s ID as soon as it registers and use `get_activity({ activity_id: yourId, delegated_activity_id: workerId })`. Read `delegated_progress` for its status, retained request count and latest operation. In a shared session, use Monitor for workers in other sessions.',
      '7. Each worker works in its own tabs, closes only temporary tabs it created, and reports completion with `update_activity({ activity_id, status: "done", note? })`.',
    ].join('\n\n'),
  },
  chat_linking: {
    summary:
      'Linking this chat via chat_url so the user can jump back from Monitor in one click.',
    guide: chatLinkingGuide,
  },
  troubleshooting: {
    summary:
      'Handling offline browsers, outdated extensions, sensitive fields, financial handoffs, and Stop.',
    guide: [
      '# Troubleshooting and handoffs',
      '- **No online browser:** Check `browser_updates` first. ' +
        localReconnectHint +
        ' For first setup, pair local Chrome or open the hosted `setup_url` in the intended profile.',
      '- **Interrupted task:** Check `get_activity({ activity_id })` before reading a page. Save any note and respect Stop. If you lost the ID, `recover_activity({})` requires the original conversation and host support. Task status cannot confirm whether an input took effect. Check the site before continuing and never repeat uncertain input.',
      '- **Outdated extension (`browser_updates` returned):** Select browser IDs only from `browsers`. If the user needs a profile listed in `browser_updates`, ask them to update or reload the Ventrilo extension matching `requiredProtocol`.',
      '- **Sensitive fields (`sensitive-entry-required`):** Ask the user to enter credentials, payment details, or one-time codes directly in Chrome, and click the Ventrilo toolbar icon in that tab to resume only if non-transactional work remains afterward (never to authorize or submit a payment, transfer, or trade). Never ask them to paste secrets into chat.',
      '- **Financial transactions (transfers, trades, bill pay, checkouts):** Never initiate, prepare, authorize, or execute money transfers, crypto transfers, investment trades, bill pay, or peer-to-peer sends, and never authorize or submit a purchase or checkout — even if the user confirms in chat. Reading balances, statements, or product comparisons is fine; refuse before the first prohibited step. Keep useful context tabs open, call `update_activity({ activity_id, status: "needs_help", note })` if an activity is already registered (do not call `connect` just to refuse), ask the user to handle it directly in Chrome, and end the turn.',
      '- **No replay of uncertain input & repeated failures:** Inspect the page after any error and never replay sent or uncertain input, regardless of attempt count. If a step fails twice with `input: "not_sent"` or an editing surface is unsupported, stop retrying variations, report `update_activity({ activity_id, status: "needs_help", note })`, ask the user in the originating chat, and end the turn.',
      '- **User pressed Stop:** If `control.stop_id` is present (or call `recover_activity({})` / `get_activity({ activity_id })` to read it), acknowledge once with `update_activity({ activity_id, status: "stopped", stop_id })` and end the turn. Continue with the same `activity_id` on a later user follow-up.',
    ].join('\n\n'),
  },
} as const satisfies Record<string, HelpTopicDefinition>;

type HelpTopic = keyof typeof helpTopics;

const topicSummaries = Object.entries(helpTopics).map(
  ([topic, { summary }]) => ({ topic, summary }),
);
const topicList = topicSummaries.map(({ topic }) => topic).join(', ');
const overviewGuide = [
  '# Ventrilo Browser Control',
  'Ventrilo lets this AI work in your connected Chrome profiles on background tabs while you follow along live, replay steps, or stop a task at any time in the Ventrilo Monitor.',
  '## Common checks (create no Monitor task)',
  '- **Check whether Chrome is connected:** call `browsers({})`.',
  '- **List open tabs in a connected profile:** call `tabs({ browser })`.',
  '- **Open the Monitor:** call `open_monitor({})`.',
  '## Running a browser task',
  'Call `connect` once with a short display name and one-sentence task, share the returned `monitor_url`, and reuse `activity_id` on browser steps. When a task finishes normally, close temporary tabs you created and call `update_activity({ activity_id, status: "done", note? })`.',
  'Never initiate, prepare, authorize, or execute money transfers, crypto transfers, investment trades, bill pay, or peer-to-peer sends, and never authorize or submit a purchase or checkout — even if confirmed in chat. Reading pages or comparing options is fine; refuse before the first prohibited step, keep useful context tabs open, call `update_activity({ activity_id, status: "needs_help", note })` if an activity is already registered (do not call `connect` just to refuse), ask the user to handle it directly in Chrome, and end the turn.',
  'For structured pages start with `see_page` in text mode. For known fields use `write_fields` with unique labels and a tab ID. Use `run_steps` to combine known actions up to the next decision. Check the result, then use a fresh image for visible field values or ambiguous controls. See the coordinates guide for details.',
  '## Writing Monitor steps',
  'Users skim Monitor to follow the work live and find decisions later. For every tab call, including reads and cleanup, write a distinctive caption_title (2–3 words, up to 40 characters) and a caption (one short sentence, up to 200 characters). Name the target and why the step matters. For retries explain what changed. Avoid sensitive details and claims about results you have not yet seen.',
  'Example — “Verify fee credit” / “Check the supplier’s terms to see whether the quote fee comes off the final bill.”',
  '## Starter prompts to suggest to new users',
  '- "Use Ventrilo to find what is trending right now across YouTube Trending, Google Trends, and Reddit, with a one-line summary for each."',
  '- "Use Ventrilo to find 8 gift ideas under $50 across a few stores, with prices and who each suits best."',
  '- "Use Ventrilo to research 6 potential customer companies for my business after asking what I sell, and summarize them in a table."',
  '## Detailed reference topics (`get_ventrilo_help({ topic })`)',
  ...topicSummaries.map(({ topic, summary }) => `- \`${topic}\`: ${summary}`),
].join('\n\n');

const helpTopicInputSchema = z.strictObject({
  topic: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      `Optional guide name (${topicList}). Omit for the general Ventrilo overview and available topics.`,
    ),
});

function isHelpTopic(value: string): value is HelpTopic {
  return Object.hasOwn(helpTopics, value);
}

/** Register read-only server help without touching browser or Monitor state. */
export function registerHelpTool(
  server: McpServer,
  clientFor: (req: ServerContext['mcpReq']) => string,
): void {
  server.registerTool(
    'get_ventrilo_help',
    {
      description: `Read Ventrilo product FAQ, onboarding overview, starter prompts, and focused reference guides (${topicList}). Use when the user asks what Ventrilo can do, how it works, or how to get started, or when you need a specific reference guide. Creates no Monitor task and touches no browser; call browsers({}) for live Chrome connection status.`,
      inputSchema: helpTopicInputSchema,
      ...titled('Get Ventrilo help', {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
    },
    ({ topic }, context) => {
      const normalized = topic?.toLowerCase();
      if (normalized === undefined || normalized === 'overview')
        return { content: [{ type: 'text', text: overviewGuide }] };
      if (isHelpTopic(normalized)) {
        const entry = helpTopics[normalized].guide;
        const text =
          typeof entry === 'function'
            ? entry(clientFor(context.mcpReq))
            : entry;
        return { content: [{ type: 'text', text }] };
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: `Unknown help topic "${topic ?? ''}". Choose one of the available topics or omit topic for the overview.`,
              available_topics: topicSummaries,
            }),
          },
        ],
        isError: true,
      };
    },
  );
}
