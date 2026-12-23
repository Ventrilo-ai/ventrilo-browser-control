import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  type McpServer,
  type CallToolResult,
} from '@modelcontextprotocol/server';
import {
  EXTENSION_ID,
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
  RESOURCE_URI_META_KEY,
} from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { activityIdSchema, trackingError, withActivity } from './activity.ts';
import { titled } from './tool-label.ts';
import {
  agentHost,
  monitorReadSchema,
  monitorStaleViewerSchema,
  monitorUpdateSchema,
  MonitorStaleViewerError,
  refineAgentHost,
  type AgentHost,
  type MonitorRead,
  type MonitorUpdate,
  type TrackingResult,
  type VerifiedMonitorAppsHost,
} from '../monitor/index.ts';

// Ventrilo logo mark.
const monitorIcons = (['light', 'dark'] as const).map((theme) => ({
  src:
    'data:image/svg+xml;base64,' +
    btoa(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="${theme === 'light' ? '#202123' : '#ffffff'}"><path d="M 11.739 8.725 L 11.739 23.245 L 3 14.504 L 3 -0.015 L 11.739 8.725 Z M 29.221 8.725 L 20.48 -0.015 L 20.48 14.504 L 11.739 23.245 L 20.48 31.985 L 29.221 23.245 L 29.221 8.725 Z"/></svg>`,
    ),
  mimeType: 'image/svg+xml',
  sizes: ['any'],
  theme,
}));

// App-only Monitor traffic includes a state read every two seconds while visible.
export const monitorAppTools = z.enum([
  'monitor_panel',
  'monitor_read',
  'monitor_update',
]);

export const clientInfoSchema = z.object({
  name: z.string(),
  version: z.unknown().optional(),
});

/** Refine a baseline OAuth host with a reported MCP `clientInfo` payload. */
export function resolveClientInfoHost(
  value: unknown,
  fallback: AgentHost | null,
): AgentHost | null {
  const info = clientInfoSchema.safeParse(value).data;
  return refineAgentHost(
    fallback,
    info === undefined ? null : agentHost(info.name),
  );
}

const capabilitiesEnvelopeSchema = z.object({
  extensions: z.record(z.string(), z.unknown()).optional(),
});
const rpcMessageSchema = z.object({
  method: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
});
const uiExtensionSchema = z.object({
  mimeTypes: z.array(z.unknown()).optional(),
});

function isMcpAppMimeType(value: string): boolean {
  const parts = value.split(';');
  const essence = parts[0]?.trim().toLowerCase();
  if (essence !== 'text/html') return false;
  for (const part of parts.slice(1)) {
    const equals = part.indexOf('=');
    if (equals === -1) continue;
    const name = part.slice(0, equals).trim().toLowerCase();
    if (name !== 'profile') continue;
    const rawValue = part.slice(equals + 1).trim();
    const unquoted =
      rawValue.startsWith('"') && rawValue.endsWith('"') && rawValue.length >= 2
        ? rawValue.slice(1, -1)
        : rawValue;
    return unquoted.toLowerCase() === 'mcp-app';
  }
  return false;
}

function hasMcpAppsUiCapability(capabilities: unknown): boolean {
  const parsed = capabilitiesEnvelopeSchema.safeParse(capabilities);
  if (!parsed.success) return false;
  const uiExtension = uiExtensionSchema.safeParse(
    parsed.data.extensions?.[EXTENSION_ID],
  );
  if (!uiExtension.success || uiExtension.data.mimeTypes === undefined)
    return false;
  return uiExtension.data.mimeTypes.some(
    (entry) => typeof entry === 'string' && isMcpAppMimeType(entry),
  );
}

function allowsMonitorAppMessage(
  oauthHost: VerifiedMonitorAppsHost,
  era: 'legacy' | 'modern',
  message: unknown,
): boolean {
  const parsed = rpcMessageSchema.safeParse(message);
  if (!parsed.success) return false;
  const { method, params } = parsed.data;
  const meta = z
    .record(z.string(), z.unknown())
    .safeParse(params?.['_meta']).data;
  const candidates: unknown[] = [meta?.[CLIENT_INFO_META_KEY]];
  if (method === 'initialize') candidates.push(params?.['clientInfo']);
  for (const candidate of candidates) {
    if (resolveClientInfoHost(candidate, oauthHost) !== oauthHost) return false;
  }
  const declaredCapabilities = meta?.[CLIENT_CAPABILITIES_META_KEY];
  if (era === 'modern' || declaredCapabilities !== undefined)
    return hasMcpAppsUiCapability(declaredCapabilities);
  return true;
}

/**
 * Admit the embedded Monitor tools and `ui://` resource only for verified
 * MCP-Apps hosts, denying CLI refinements (Codex/Claude Code) and requiring
 * `io.modelcontextprotocol/ui` on modern (`2026-07-28`) requests.
 */
export function allowsMonitorAppRequest(input: {
  readonly oauthHost: VerifiedMonitorAppsHost;
  readonly era: 'legacy' | 'modern';
  readonly body: unknown;
}): boolean {
  const messages = Array.isArray(input.body) ? input.body : [input.body];
  if (messages.length === 0) return false;
  return messages.every((message) =>
    allowsMonitorAppMessage(input.oauthHost, input.era, message),
  );
}

export interface MonitorApp {
  readonly html: string;
  /** Account-bound web destination for the packaged Run setup action. */
  readonly browserSetupUrl?: string;
  readonly read: (input: MonitorRead, signal: AbortSignal) => Promise<unknown>;
  readonly update: (input: MonitorUpdate) => Promise<unknown>;
}

async function result(
  operation: () => Promise<unknown>,
  signal?: AbortSignal,
): Promise<CallToolResult> {
  try {
    return { content: [], _meta: { monitor: await operation() } };
  } catch (cause) {
    if (cause instanceof MonitorStaleViewerError)
      return {
        isError: true,
        content: [{ type: 'text', text: cause.message.slice(0, 2000) }],
        _meta: { monitor: monitorStaleViewerSchema.parse({ stale: true }) },
      };
    if (!signal?.aborted)
      console.error('The monitor app request failed.', {
        name: cause instanceof Error ? cause.name : 'UnknownError',
        reason:
          cause instanceof Error ? cause.message : 'Unknown monitor failure.',
      });
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text:
            cause instanceof Error
              ? cause.message.slice(0, 2000)
              : 'The monitor request failed.',
        },
      ],
    };
  }
}

const monitorResourceUri = 'ui://ventrilo/monitor-v29.html';

function registerResource(server: McpServer, monitor: MonitorApp): void {
  registerAppResource(
    server,
    'ventrilo-monitor',
    monitorResourceUri,
    {
      title: 'Ventrilo monitor',
      description: 'Browser tasks, screenshots and timelines.',
    },
    () => ({
      contents: [
        {
          uri: monitorResourceUri,
          mimeType: RESOURCE_MIME_TYPE,
          text: monitor.html,
          _meta: {
            ui: {
              csp: { connectDomains: [], resourceDomains: [] },
              prefersBorder: false,
            },
            'openai/ui': {
              preferredDisplayMode: 'fullscreen',
              availableDisplayModes: ['inline', 'fullscreen'],
            },
            'openai/widgetDescription':
              'Your Ventrilo browser tasks, screenshots and timelines.',
          },
        },
      ],
    }),
  );
}

/** Build the hosted Monitor destination from the configured URL and saved binding. */
export function monitorLink(
  url: string,
  binding?: Extract<TrackingResult, { state: 'linked' }>,
): { readonly url: string; readonly chat: string | null } {
  const chat =
    binding?.root_available === false
      ? binding.thread
      : (binding?.root_thread ?? binding?.thread ?? null);
  const target = new URL(url);
  if (chat !== null) target.hash = new URLSearchParams({ chat }).toString();
  return { url: target.href, chat };
}

export function registerMonitorTool(
  server: McpServer,
  url: string,
  resolveTask: (activity: string, metadata: unknown) => Promise<TrackingResult>,
  monitor?: MonitorApp,
  browserSetupUrl?: string,
): void {
  if (monitor !== undefined) registerResource(server, monitor);
  const entries = [{ name: 'open_monitor', title: 'Ventrilo', type: 'global' }];
  if (monitor !== undefined)
    entries.push({
      name: monitorAppTools.enum.monitor_panel,
      title: 'Ventrilo activity',
      type: 'thread',
    });
  for (const entry of entries) {
    // The ext-apps 2.0.4 helper's config type omits the standard icons field.
    server.registerTool(
      entry.name,
      {
        icons: monitorIcons,
        description:
          'Open the Ventrilo browser monitor. Pass the activity_id from connect to focus this task and keep its monitor attached to this chat. Omit it to open all tasks. Requires a connected Ventrilo account.',
        inputSchema: z.strictObject({
          activity_id: activityIdSchema.optional(),
          ...(entry.type === 'global'
            ? {
                open_in_browser: z
                  .literal(true)
                  .optional()
                  .describe(
                    'During plugin setup, ask the host to open Monitor in the browser.',
                  ),
              }
            : {}),
        }),
        ...titled(entry.title, {
          readOnlyHint: true,
          destructiveHint: false,
          // The global entrypoint can ask the host to open a browser tab.
          idempotentHint: entry.type === 'thread',
          openWorldHint: false,
        }),
        _meta:
          monitor === undefined
            ? {}
            : {
                [RESOURCE_URI_META_KEY]: monitorResourceUri,
                ui: {
                  resourceUri: monitorResourceUri,
                  visibility:
                    entry.type === 'global' ? ['model', 'app'] : ['app'],
                },
                'openai/ui': { entrypoints: [{ type: entry.type }] },
              },
      },
      async (input, context) => {
        const activityId = input.activity_id;
        if (input.open_in_browser === true) {
          const setupUrl = browserSetupUrl ?? monitor?.browserSetupUrl;
          if (activityId !== undefined || setupUrl === undefined)
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text:
                    activityId === undefined
                      ? 'Browser setup is unavailable in this connection.'
                      : 'Open the browser for setup without an activity_id.',
                },
              ],
            };
          return {
            content: [
              { type: 'text', text: `[Open Ventrilo Monitor](${setupUrl})` },
            ],
            _meta: { openBrowserMonitor: setupUrl },
          };
        }
        const binding =
          activityId === undefined
            ? null
            : await resolveTask(activityId, context.mcpReq._meta);
        if (binding?.state === 'rejected') return trackingError(binding);
        if (binding?.root_available === false)
          return withActivity(
            {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    error: 'This worker’s owning root monitor is unavailable.',
                  }),
                },
              ],
            },
            binding,
            activityId,
            { mode: 'full' },
          );
        const target = monitorLink(url, binding ?? undefined);
        const message = `Open your browser monitor: [${target.chat === null ? 'Watch all agents live' : 'Watch this task'}](${target.url})`;
        const meta =
          target.chat === null ? {} : { monitorTask: { chat: target.chat } };
        if (binding === null)
          return {
            content: [{ type: 'text', text: message }],
            _meta: meta,
          };
        return withActivity(
          {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ monitor_url: target.url, message }),
              },
            ],
            _meta: meta,
          },
          binding,
          activityId,
          { mode: 'full' },
        );
      },
    );
  }
  if (monitor === undefined) return;
  registerAppTool(
    server,
    monitorAppTools.enum.monitor_read,
    {
      description: 'Read account-scoped monitor data for the Ventrilo UI.',
      inputSchema: z.object({ request: monitorReadSchema }),
      ...titled('Read monitor', {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    (input, context) =>
      result(
        () => monitor.read(input.request, context.mcpReq.signal),
        context.mcpReq.signal,
      ),
  );
  registerAppTool(
    server,
    monitorAppTools.enum.monitor_update,
    {
      description:
        'Apply a user-requested everyday monitor action (stop or steer task, pin, archive, chat link, browser rename, usage analytics, or delete task). Account security settings (blocked sites, disconnecting browsers, revoking connected apps, and deleting all Ventrilo data) require hosted Monitor in your browser.',
      inputSchema: z.object({ request: monitorUpdateSchema }),
      ...titled('Update monitor', {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    (input) => result(() => monitor.update(input.request)),
  );
}
