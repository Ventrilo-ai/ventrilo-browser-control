import type { DurableObjectNamespace } from '@cloudflare/workers-types/index.ts';
import {
  browserMetadataQuery,
  agentContextQuery,
  activityControlQuery,
  monitorRequestGenerationQuery,
  MonitorStaleViewerError,
  readMonitorImageProblem,
  readMonitorStaleViewer,
  type MonitorRead,
  type MonitorUpdate,
} from '../monitor/index.ts';

// Reuse the web monitor's DO routes and validations. Composition supplies the
// authenticated account; it never comes from an app argument.
export async function requestMonitorApp(
  namespace: DurableObjectNamespace,
  account: string,
  request: { readonly read: MonitorRead } | { readonly update: MonitorUpdate },
  signal?: AbortSignal,
  optOut = false,
): Promise<unknown> {
  signal?.throwIfAborted();
  const input = 'read' in request ? request.read : request.update;
  const {
    kind,
    browser_metadata,
    agent_context,
    activity_control,
    viewer_generation,
    ...parameters
  } = {
    browser_metadata: undefined,
    agent_context: undefined,
    activity_control: undefined,
    viewer_generation: undefined,
    ...input,
  };
  const url = new URL(`/monitor/${kind}`, 'https://browser');
  if (agent_context !== undefined)
    url.searchParams.set(agentContextQuery, agent_context);
  if (browser_metadata !== undefined)
    url.searchParams.set(browserMetadataQuery, browser_metadata);
  if (activity_control !== undefined)
    url.searchParams.set(activityControlQuery, activity_control);
  if (viewer_generation !== undefined)
    url.searchParams.set(monitorRequestGenerationQuery, viewer_generation);
  const headers = {
    'X-Ventrilo-Owner': account,
    'Content-Type': 'application/json',
    ...(optOut ? { DNT: '1' } : {}),
  };
  const read = 'read' in request;
  if (input.kind === 'image') url.pathname = `/monitor/images/${input.id}`;
  else if (read) {
    for (const [key, value] of Object.entries(parameters))
      if (typeof value === 'string') url.searchParams.set(key, value);
  }
  const controller = new AbortController();
  let cancel: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    cancel = () => {
      controller.abort(signal?.reason);
      const reason: unknown = controller.signal.reason;
      reject(
        reason instanceof Error
          ? reason
          : new Error('The monitor app request was cancelled.', {
              cause: reason,
            }),
      );
    };
    signal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(
      () => {
        const cause = new Error(
          'The monitor app request exceeded its deadline. Its outcome may be unknown; refresh before repeating an action.',
        );
        controller.abort(cause);
        reject(cause);
      },
      read && kind !== 'image' ? 10_000 : 75_000,
    );
  });
  try {
    return await Promise.race([readResult(), deadline]);
  } finally {
    clearTimeout(timer);
    if (cancel !== undefined) signal?.removeEventListener('abort', cancel);
  }
  async function readResult(): Promise<unknown> {
    const response = await namespace.getByName(account).fetch(url.href, {
      method: read ? 'GET' : 'POST',
      headers,
      signal: controller.signal,
      ...(read ? {} : { body: JSON.stringify(parameters) }),
    });
    if (controller.signal.aborted) {
      await response.body?.cancel();
      controller.signal.throwIfAborted();
    }
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 2000);
      if (readMonitorStaleViewer(response.status, detail))
        throw new MonitorStaleViewerError();
      if (kind === 'image') {
        const problem = readMonitorImageProblem(response.status, detail);
        if (problem !== null) return problem;
      }
      throw new Error(
        `Monitor request failed (HTTP ${String(response.status)}). ${detail}`,
      );
    }
    if (kind !== 'image') return response.json();
    const bytes = await response.arrayBuffer();
    controller.signal.throwIfAborted();
    if (
      response.headers.get('Content-Type') !== 'image/png' ||
      bytes.byteLength === 0 ||
      bytes.byteLength > 3 * 1024 * 1024
    )
      throw new Error('The monitor returned an invalid screenshot.');
    return { png: Buffer.from(bytes).toString('base64') };
  }
}
