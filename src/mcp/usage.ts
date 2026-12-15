import {
  CLIENT_INFO_META_KEY,
  McpServer,
  type Transport,
  type JSONRPCMessage,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  clientInfoSchema,
  monitorAppTools,
  resolveClientInfoHost,
} from './monitor.ts';
import {
  toolOutcome,
  usageTool,
  usageVersion,
  type AgentHost,
  type RecordUsage,
  type UsageClient,
  type UsageEvent,
} from '../analytics/index.ts';

const clientInfoMetaSchema = z.object({
  [CLIENT_INFO_META_KEY]: z.unknown().optional(),
});
function clientInfo(
  value: unknown,
  fallback: AgentHost | null,
): { client: UsageClient; client_version: string | null } {
  const info = clientInfoSchema.safeParse(value).data;
  return {
    client: resolveClientInfoHost(value, fallback) ?? 'other',
    client_version: usageVersion.safeParse(info?.version).data ?? null,
  };
}
export function requestHost(
  mcpReq: { readonly envelope?: unknown; readonly _meta?: unknown },
  fallback: AgentHost | null = null,
): AgentHost | null {
  const fromEnvelope = clientInfoMetaSchema.safeParse(mcpReq.envelope).data?.[
    CLIENT_INFO_META_KEY
  ];
  const fromMeta = clientInfoMetaSchema.safeParse(mcpReq._meta).data?.[
    CLIENT_INFO_META_KEY
  ];
  return resolveClientInfoHost(fromEnvelope ?? fromMeta, fallback);
}

const errorReceipt = z.object({
  type: z.literal('text'),
  text: z.string().max(4096),
});
const errorCode = z.object({ code: toolOutcome.exclude(['ok']) });
function outcome(message: JSONRPCMessage): z.infer<typeof toolOutcome> {
  if ('error' in message)
    return message.error.code === -32602 ? 'invalid-params' : 'rpc-error';
  if (!('result' in message) || message.result['isError'] !== true) return 'ok';
  // Error receipts may also contain page text and images. Only inspect bounded text
  // receipts and copy an exact, recognized code. Never serialize the tool result.
  const content = message.result['content'];
  if (!Array.isArray(content)) return 'tool-error';
  for (const item of content.slice(0, 3)) {
    const text = errorReceipt.safeParse(item).data?.text;
    if (!text?.startsWith('{')) continue;
    try {
      const parsed = errorCode.safeParse(JSON.parse(text));
      if (parsed.success) return parsed.data.code;
    } catch {
      /* A tool can also return human-readable text. */
    }
  }
  return 'tool-error';
}

// Both stateless MCP protocol eras use the SDK transport for dispatch. Observe
// terminal RPC replies before serialization, including validation failures.
interface Pending {
  info: ReturnType<typeof clientInfo>;
  tool: z.infer<typeof usageTool> | null;
  start: number;
  activityKey: string | null;
}
export class UsageMcpServer extends McpServer {
  record: RecordUsage | undefined;
  fallbackHost: AgentHost | null = null;
  hasMonitorApp = false;
  readonly #pending = new Map<string | number, Pending>();

  setActivityKey(
    requestId: string | number,
    activityKey: string | undefined,
  ): void {
    const call = this.#pending.get(requestId);
    if (call !== undefined) call.activityKey = activityKey ?? null;
  }

  override async connect(transport: Transport): Promise<void> {
    await super.connect(transport);
    const record = this.record;
    if (!record) return;
    const receive = transport.onmessage;
    const send = transport.send.bind(transport);
    transport.onmessage = (message, extra) => {
      if (
        'method' in message &&
        'id' in message &&
        !(
          this.hasMonitorApp &&
          message.method === 'tools/call' &&
          monitorAppTools.safeParse(message.params?.['name']).success
        )
      ) {
        const params = message.params;
        const meta = clientInfoMetaSchema.safeParse(params?._meta).data;
        this.#pending.set(message.id, {
          start: performance.now(),
          activityKey: null,
          info: clientInfo(
            message.method === 'initialize'
              ? params?.['clientInfo']
              : meta?.[CLIENT_INFO_META_KEY],
            this.fallbackHost,
          ),
          tool:
            message.method === 'tools/call'
              ? (usageTool.safeParse(params?.['name']).data ?? 'unknown')
              : null,
        });
      }
      receive?.(message, extra);
    };
    transport.send = async (message, options) => {
      await send(message, options);
      if (!('id' in message) || 'method' in message || message.id == null)
        return;
      const call = this.#pending.get(message.id);
      if (!call) return;
      this.#pending.delete(message.id);
      const events: UsageEvent[] = [];
      const status = outcome(message);
      if (status === 'ok')
        events.push({ event: 'mcp_client_connected', ...call.info });
      if (call.tool !== null) {
        events.push({
          event: 'mcp_tool_called',
          tool: call.tool,
          client: call.info.client,
          outcome: call.tool === 'unknown' ? 'unknown-tool' : status,
          duration_ms: Math.max(0, Math.round(performance.now() - call.start)),
          activity_key: call.activityKey,
        });
        if (call.tool === 'open_monitor' && status === 'ok')
          events.push({
            event: 'monitor_opened',
            surface: call.info.client,
            entry: 'unknown',
            display_mode: 'unknown',
          });
      }
      if (events.length) record(events);
    };
  }
}
