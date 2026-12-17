import { z } from 'zod';

/** A positive browser privacy signal opts the authenticated account out. */
export function analyticsOptOut(headers: Headers): boolean {
  return headers.get('DNT') === '1' || headers.get('Sec-GPC') === '1';
}

// Host identity resolved from OAuth consent and MCP clientInfo, normalized by the server.
export const agentHostSchema = z.enum([
  'Claude Code',
  'Claude',
  'ChatGPT',
  'Codex',
  'Antigravity',
  'Gemini',
]);
export type AgentHost = z.infer<typeof agentHostSchema>;
export const usageClientSchema = z.enum([...agentHostSchema.options, 'other']);
export type UsageClient = z.infer<typeof usageClientSchema>;

export function agentHost(name: unknown): AgentHost | null {
  switch (typeof name === 'string' ? name.trim().toLowerCase() : '') {
    case 'claude-code':
    case 'claude code':
      return 'Claude Code';
    case 'claude':
    case 'claude-ai':
    case 'claude desktop':
      return 'Claude';
    case 'chatgpt':
    case 'openai-mcp':
      return 'ChatGPT';
    case 'codex':
    case 'codex-mcp-client':
      return 'Codex';
    case 'antigravity':
    case 'antigravity-client':
    case 'google antigravity':
      return 'Antigravity';
    case 'gemini':
    case 'gemini-cli':
    case 'gemini-cli-mcp-client':
      return 'Gemini';
    default:
      return null;
  }
}

export function usageClient(name: unknown): UsageClient {
  return agentHost(name) ?? 'other';
}

function isLoopbackHost(host: string): boolean {
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]'
  );
}

const verifiedWebOAuthHostDomains = {
  Claude: 'claude.ai',
  ChatGPT: 'chatgpt.com',
  Antigravity: 'antigravity.google',
} as const satisfies Partial<Record<AgentHost, string>>;

export type VerifiedMonitorAppsHost = 'ChatGPT' | 'Claude';

/**
 * Only OAuth-verified ChatGPT (`chatgpt.com`) and Claude (`claude.ai`) grants
 * qualify for embedded MCP Apps UI. Loopback clients cannot match these domains.
 */
export function verifiedMonitorAppsHost(
  host: AgentHost | null,
  appDomain: string | null | undefined,
): VerifiedMonitorAppsHost | null {
  const domain =
    typeof appDomain === 'string' ? appDomain.trim().toLowerCase() : '';
  if (host === 'ChatGPT' && domain === verifiedWebOAuthHostDomains.ChatGPT)
    return 'ChatGPT';
  if (host === 'Claude' && domain === verifiedWebOAuthHostDomains.Claude)
    return 'Claude';
  return null;
}

/**
 * Resolves OAuth consent host identity: web apps require their verified
 * redirect hostname (matching publisherHost when present); local CLI/desktop
 * apps may identify by clientName only on a loopback redirect.
 */
export function oauthAgentHost(
  clientName: unknown,
  redirectHost: unknown,
  publisherHost?: unknown,
): AgentHost | null {
  const redirect =
    typeof redirectHost === 'string' ? redirectHost.trim().toLowerCase() : '';
  const publisher =
    typeof publisherHost === 'string' ? publisherHost.trim().toLowerCase() : '';
  if (publisher === '' || publisher === redirect) {
    switch (redirect) {
      case verifiedWebOAuthHostDomains.Claude:
        return 'Claude';
      case verifiedWebOAuthHostDomains.ChatGPT:
        return 'ChatGPT';
      case verifiedWebOAuthHostDomains.Antigravity:
        return 'Antigravity';
    }
  }
  if (isLoopbackHost(redirect)) return agentHost(clientName);
  return null;
}

/**
 * Combines a baseline host (from OAuth consent or prior storage) with a
 * reported host. Keeps the baseline when the report is absent/unrecognized,
 * allows legitimate same-family refinement (e.g. ChatGPT -> Codex,
 * Claude -> Claude Code, Gemini -> Antigravity), and prevents both
 * cross-provider spoofing and downgrades.
 */
export function refineAgentHost(
  base: AgentHost | null,
  reported: AgentHost | null,
): AgentHost | null {
  if (reported === null) return base;
  if (base === null || base === reported) return reported;
  if (
    (base === 'Claude' && reported === 'Claude Code') ||
    (base === 'ChatGPT' && reported === 'Codex') ||
    (base === 'Gemini' && reported === 'Antigravity')
  )
    return reported;
  return base;
}
export const authSurface = z.enum(['oauth', 'setup', 'extension']);
export type AuthSurface = z.infer<typeof authSurface>;
export const browserTaskOutcome = z.enum([
  'completed',
  'halted',
  'stopped',
  'failed',
]);
export type BrowserTaskOutcome = z.infer<typeof browserTaskOutcome>;
export const usageVersion = z
  .string()
  .max(32)
  .regex(/^\d+(?:\.\d+){0,3}$/u);
export const usageTool = z.enum([
  'connect',
  'get_activity',
  'recover_activity',
  'update_activity',
  'browsers',
  'tabs',
  'get_ventrilo_help',
  'submit_bug_report',
  'submit_feature_request',
  'see_page',
  'reload_tab',
  'find_text',
  'click',
  'scroll',
  'seek_video',
  'inspect_video',
  'sample_video',
  'open_link',
  'navigate_tab',
  'close_tabs',
  'write',
  'write_fields',
  'click_points',
  'click_sequence',
  'press_key',
  'run_steps',
  'prepare_file_upload',
  'attach_file_to_page',
  'open_monitor',
  'checksum_chat_attachment',
  'checksum_local_file',
  'unknown',
]);
export const toolOutcome = z.enum([
  'ok',
  'tool-error',
  'invalid-params',
  'unknown-tool',
  'rpc-error',
  'activity-ambiguous',
  'activity-unavailable',
  'tracking-unavailable',
  'activity-stopped',
  'activity-control-changed',
  'activity-directive-pending',
  'invalid-tracking-id',
  'browser-disconnected',
  'browser-unavailable',
  'browser-transport-failed',
  'command-admission-failed',
  'stale-view',
  'unsupported-browser-protocol',
  'account-deleted',
  'rate-limited',
  'feedback-full',
  'feedback-unconfirmed',
]);
export const closeReason = z.enum([
  'proxy-restart-reported',
  'client-handshake-timeout',
  'client-heartbeat-timeout',
  'server-heartbeat-expired',
  'server-handshake-timeout',
  'account-reset',
  'invalid-browser-response',
  'account-deleted',
  'browser-removed',
  'session-ended',
  'other',
]);
export type UsageCloseReason = z.infer<typeof closeReason>;
const socket = {
  extension_version: usageVersion,
  reconnect_attempt: z.int().min(0).max(100).nullable(),
};
export const chatLinkInteraction = z.strictObject({
  action: z.enum([
    'add_link_clicked',
    'change_link_clicked',
    'link_pasted',
    'open_chat_clicked',
  ]),
});
export const monitorActivityInteraction = z.strictObject({
  action: z.enum(['viewed', 'history_reviewed']),
});
export const activityUsageKeySchema = z.hash('sha256');
// Matches `/[a-z]/iu`, including the two BMP Unicode case-folding equivalents (`\u017F`, `\u212A`).
function isCaseFoldedAsciiLetter(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 0x017f ||
    code === 0x212a
  );
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isSchemeRestChar(code: number): boolean {
  return (
    isCaseFoldedAsciiLetter(code) ||
    isAsciiDigit(code) ||
    code === 43 || // '+'
    code === 45 || // '-'
    code === 46 // '.'
  );
}

function isEmailHostChar(code: number): boolean {
  return (
    isCaseFoldedAsciiLetter(code) ||
    isAsciiDigit(code) ||
    code === 95 || // '_'
    code === 45 || // '-'
    code === 46 // '.'
  );
}

function isEmailLocalChar(code: number): boolean {
  return isEmailHostChar(code) || code === 43; // '+'
}

function hasEmailDomain(value: string, hostStart: number): boolean {
  let hostEnd = hostStart;
  while (hostEnd < value.length && isEmailHostChar(value.charCodeAt(hostEnd)))
    hostEnd += 1;
  for (let dot = hostStart + 1; dot + 2 < hostEnd; dot += 1) {
    if (
      value.charCodeAt(dot) === 46 &&
      isCaseFoldedAsciiLetter(value.charCodeAt(dot + 1)) &&
      isCaseFoldedAsciiLetter(value.charCodeAt(dot + 2))
    )
      return true;
  }
  return false;
}

// Linear O(N) equivalent of /(?:[a-z][a-z0-9+.-]*:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,})/iu.
function hasPrivateAppLabel(value: string): boolean {
  let schemeAt = value.indexOf('://');
  while (schemeAt !== -1) {
    let index = schemeAt - 1;
    let sawLetter = false;
    while (index >= 0 && isSchemeRestChar(value.charCodeAt(index))) {
      if (isCaseFoldedAsciiLetter(value.charCodeAt(index))) sawLetter = true;
      index -= 1;
    }
    if (sawLetter) return true;
    schemeAt = value.indexOf('://', schemeAt + 3);
  }
  let at = value.indexOf('@');
  while (at !== -1) {
    if (
      at > 0 &&
      isEmailLocalChar(value.charCodeAt(at - 1)) &&
      hasEmailDomain(value, at + 1)
    )
      return true;
    at = value.indexOf('@', at + 1);
  }
  return false;
}

export const appUsageSchema = z.strictObject({
  app_name: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[^\p{Cc}]+$/u)
    .refine((name) => name.trim() === name && !hasPrivateAppLabel(name))
    .nullable(),
  app_domain: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[a-z0-9.-]+$/iu)
    .nullable(),
  app_connection_key: z.hash('sha256'),
});
export type AppUsageIdentity = z.infer<typeof appUsageSchema>;
export const appUsageHeader = 'X-Ventrilo-Usage-App';

export function disclosedAppUsage(
  name: string | null,
  domain: string | null,
  connectionKey: string,
  privateIds: readonly string[],
): AppUsageIdentity {
  const label = name?.replace(/\p{Cc}/gu, '').trim() ?? '';
  // Consent's sign-in host can be a loopback IP for locally installed apps.
  const signInDomain =
    domain !== null &&
    /[a-z]/iu.test(domain) &&
    /^[a-z0-9.-]{1,255}$/iu.test(domain)
      ? domain.toLowerCase()
      : null;
  return appUsageSchema.parse({
    app_name:
      label === '' || privateIds.includes(label) || hasPrivateAppLabel(label)
        ? null
        : label.slice(0, 128).trimEnd().toWellFormed(),
    app_domain: signInDomain,
    app_connection_key: connectionKey,
  });
}

export function readAppUsage(
  header: string | null,
): AppUsageIdentity | undefined {
  if (header === null || header.length > 2500) return undefined;
  try {
    return appUsageSchema.safeParse(JSON.parse(decodeURIComponent(header)))
      .data;
  } catch {
    return undefined;
  }
}

export const usageEventSchema = z.discriminatedUnion('event', [
  chatLinkInteraction.extend({
    event: z.literal('monitor_chat_link_interaction'),
  }),
  monitorActivityInteraction.extend({
    event: z.literal('monitor_activity_interaction'),
  }),
  z.strictObject({
    event: z.literal('mcp_client_connected'),
    client: usageClientSchema,
    client_version: usageVersion.nullable(),
    app: appUsageSchema.optional(),
  }),
  z.strictObject({
    event: z.literal('mcp_tool_called'),
    client: usageClientSchema,
    tool: usageTool,
    outcome: toolOutcome,
    duration_ms: z.int().nonnegative(),
    activity_key: activityUsageKeySchema.nullable().optional(),
    app: appUsageSchema.optional(),
  }),
  z.strictObject({
    event: z.literal('browser_task_started'),
    client: usageClientSchema,
    has_parent: z.boolean(),
    app: appUsageSchema.optional(),
  }),
  z.strictObject({
    event: z.literal('browser_task_completed'),
    client: usageClientSchema,
    outcome: browserTaskOutcome,
    duration_ms: z.int().nonnegative(),
    app: appUsageSchema.optional(),
  }),
  z.strictObject({
    event: z.literal('mcp_auth_completed'),
    surface: authSurface,
    client: usageClientSchema.nullable(),
    is_new_consent: z.boolean(),
    app: appUsageSchema.optional(),
  }),
  z.strictObject({
    event: z.literal('mcp_app_connected'),
    client: usageClientSchema,
    app: appUsageSchema.optional(),
  }),
  z.strictObject({
    event: z.literal('mcp_app_disconnected'),
    client: usageClientSchema,
    app: appUsageSchema.optional(),
    reason: z.enum(['user_removed']),
  }),
  z.strictObject({ event: z.literal('extension_connected'), ...socket }),
  z.strictObject({
    event: z.literal('extension_disconnected'),
    ...socket,
    close_reason: closeReason.nullable(),
    close_code: z.int().min(0).max(65535),
  }),
  z.strictObject({
    event: z.literal('monitor_opened'),
    surface: z.enum([...usageClientSchema.options, 'web']),
    entry: z.enum(['link', 'unknown']),
    display_mode: z.enum(['web', 'unknown']),
  }),
]);
export type UsageEvent = z.infer<typeof usageEventSchema>;
export type RecordUsage = (events: readonly UsageEvent[]) => void;

const installationEvent = z.enum([
  'browser_installation_enrolled',
  'browser_installation_uninstalled',
]);
export type InstallationEvent = z.infer<typeof installationEvent>;
const installationUsageSchema = z.strictObject({
  event: installationEvent,
  installation_id: z.hash('sha256'),
  timestamp: z.iso.datetime(),
});
const ingestionEventSchema = z.union([
  usageEventSchema.transform((input) => {
    const { event, ...properties } = input;
    if ('app' in properties) {
      const { app, ...rest } = properties;
      return {
        event,
        properties: {
          ...rest,
          ...app,
          ...(input.event === 'mcp_tool_called'
            ? { activity_key: input.activity_key ?? null }
            : {}),
        },
      };
    }
    return {
      event,
      properties:
        input.event === 'mcp_tool_called'
          ? { ...properties, activity_key: input.activity_key ?? null }
          : properties,
    };
  }),
  installationUsageSchema.transform(({ event, timestamp, ...properties }) => ({
    event,
    timestamp,
    properties,
  })),
]);

// Mirrors `selfHostOwnerAccount` in `src/sign-in/access-key.ts` (analytics
// cannot import sign-in). Only single-owner access-key deployments use it.
const singleOwnerAccount = 'owner';

/**
 * Keep raw Firebase UIDs in Firebase mode for account-wide PostHog GDPR deletion
 * parity, and pseudonymize the static `'owner'` account used in single-owner
 * access-key deployments.
 */
async function analyticsDistinctId(
  account: string,
  salt: string,
): Promise<string> {
  if (account !== singleOwnerAccount) return account;
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`ventrilo:posthog-distinct-id:v1:${salt}`),
  );
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return `self-host:${hex.slice(0, 32)}`;
}

export async function sendUsage(
  key: string,
  account: string,
  events: readonly z.input<typeof ingestionEventSchema>[],
  distinctIdSalt?: string,
): Promise<void> {
  const distinctId = await analyticsDistinctId(account, distinctIdSalt ?? key);
  const response = await fetch('https://us.i.posthog.com/batch/', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify({
      api_key: key,
      batch: events.map((input) => {
        const { properties, ...envelope } = ingestionEventSchema.parse(input);
        return {
          ...envelope,
          properties: {
            ...properties,
            distinct_id: distinctId,
            product: 'ventrilo_mcp',
            $geoip_disable: true,
            $process_person_profile: true,
          },
        };
      }),
    }),
  });
  if (!response.ok)
    throw new Error(
      'PostHog ingestion failed (HTTP ' + String(response.status) + ').',
    );
}
