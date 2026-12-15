// The host bridge is the only surface-specific client. The page, store,
// components, wire parsers and image cache are shared with the web monitor.
import { App, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import {
  MonitorImageUnavailable,
  MonitorStaleViewerError,
  chatUrlSchema,
  monitorImageProblemSchema,
  monitorReadSchema,
  monitorRequestGenerationQuery,
  monitorStaleViewerSchema,
  monitorUpdateSchema,
  chatKeySchema,
} from '../../src/monitor/index.ts';
import { parseHttpsUrl, requestedChat, withChat } from './navigation.ts';
import {
  readAccountDeletionUrl,
  readExtensionStoreUrl,
  readUsageAnalyticsDisabled,
  readWebMonitorUrl,
  type MonitorSurface,
} from './surface.ts';
import { applyTheme } from './theme.ts';

let app: App | undefined;
let connection: Promise<void> | undefined;
let disposed = false;
let hostClosing = false;
let ready = false;
let disconnected: (() => void) | undefined;
let reportError: (cause: unknown) => void = console.error;
// Stay compact until the host confirms fullscreen, including before handshake.
let surface: MonitorSurface = { kind: 'chatgpt', inlineTask: null };
let taskChat: string | undefined;
let stopSizing: (() => void) | undefined;
const listeners = new Set<() => void>();

export function getSurface(): MonitorSurface {
  return surface;
}
export function subscribeSurface(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function isAllowedExternalUrl(raw: string): boolean {
  return parseHttpsUrl(raw) !== null || chatUrlSchema.safeParse(raw).success;
}

function updateSurface(): void {
  const capabilities = app?.getHostCapabilities();
  const context = app?.getHostContext();
  const expanded = context?.displayMode === 'fullscreen';
  const wasExpanded = surface.inlineTask === undefined;
  const connected =
    ready && !disposed && !hostClosing && capabilities !== undefined;
  const webMonitorUrl = expanded ? readWebMonitorUrl() : undefined;
  const accountDeletionUrl = connected ? readAccountDeletionUrl() : undefined;
  const extensionStoreUrl = connected ? readExtensionStoreUrl() : undefined;
  const usageAnalyticsDisabled = readUsageAnalyticsDisabled();
  surface = {
    kind: 'chatgpt',
    ...(expanded ? {} : { inlineTask: taskChat ?? null }),
    ...(webMonitorUrl === undefined ? {} : { webMonitorUrl }),
    ...(accountDeletionUrl === undefined ? {} : { accountDeletionUrl }),
    ...(extensionStoreUrl === undefined ? {} : { extensionStoreUrl }),
    ...(usageAnalyticsDisabled ? { usageAnalyticsDisabled: true } : {}),
    ...(expanded &&
    connected &&
    taskChat !== undefined &&
    context.availableDisplayModes?.includes('inline')
      ? { taskChat: { chat: taskChat, open: returnToChat } }
      : {}),
    ...(connected && capabilities.downloadFile !== undefined
      ? { downloadFile: downloadViaHost }
      : {}),
  };
  if (connected && !expanded && app !== undefined) {
    stopSizing ??= app.setupSizeChangedNotifications();
  } else {
    stopSizing?.();
    stopSizing = undefined;
  }
  if (wasExpanded && !expanded) selectTask(taskChat ?? null);
  for (const listener of listeners) listener();
}

function selectTask(chat: string | null): void {
  if (requestedChat() === chat) return;
  history.replaceState(null, '', withChat(chat));
  window.dispatchEvent(new PopStateEvent('popstate'));
}

function pinInlineTask(): void {
  if (surface.inlineTask === undefined) return;
  if (requestedChat() !== surface.inlineTask)
    history.replaceState(null, '', withChat(surface.inlineTask));
}

function requireApp(): App {
  if (disposed || hostClosing) throw new Error('This monitor view has closed.');
  if (app === undefined) throw new Error('The monitor host is not connected.');
  return app;
}

async function returnToChat(): Promise<void> {
  const result = await requireApp().requestDisplayMode(
    { mode: 'inline' },
    { timeout: 10_000, maxTotalTimeout: 10_000 },
  );
  if (result.mode !== 'inline')
    throw new Error('The host could not return this monitor to its chat.');
}

function styleHost(): void {
  const context = requireApp().getHostContext();
  const root = document.documentElement;
  applyTheme(context?.theme);
  if (context?.styles?.variables !== undefined)
    applyHostStyleVariables(context.styles.variables);
  const insets = context?.safeAreaInsets;
  for (const edge of ['top', 'right', 'bottom', 'left'] as const)
    root.style.setProperty(
      `--host-safe-${edge}`,
      `${String(insets?.[edge] ?? 0)}px`,
    );
  updateSurface();
}
function openLink(event: MouseEvent): void {
  const anchor =
    event.target instanceof Element ? event.target.closest('a') : null;
  if (
    anchor?.target !== '_blank' ||
    !anchor.hasAttribute('href') ||
    event.defaultPrevented
  )
    return;
  event.preventDefault();
  if (!isAllowedExternalUrl(anchor.href)) {
    reportError(new Error('This link destination is not allowed.'));
    return;
  }
  void openExternal(anchor.href).catch(reportError);
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

const downloadFileTimeoutMs = 120_000;

async function downloadViaHost(
  blob: Blob,
  filename: string,
): Promise<'started' | 'denied'> {
  const base64 = await blobToBase64(blob);
  try {
    const result = await requireApp().downloadFile(
      {
        contents: [
          {
            type: 'resource',
            resource: {
              uri: `file:///${encodeURIComponent(filename)}`,
              mimeType: blob.type || 'application/octet-stream',
              blob: base64,
            },
          },
        ],
      },
      {
        timeout: downloadFileTimeoutMs,
        maxTotalTimeout: downloadFileTimeoutMs,
      },
    );
    return result.isError === true ? 'denied' : 'started';
  } catch (cause: unknown) {
    if (cause instanceof Error && /timed out/iu.test(cause.message)) {
      throw new Error(
        'The host did not confirm the download in time. Check whether a download confirmation dialog is still open.',
        { cause },
      );
    }
    throw cause;
  }
}

async function openExternal(url: string): Promise<void> {
  if (!isAllowedExternalUrl(url))
    throw new Error('This link destination is not allowed.');
  const result = await requireApp().openLink({ url });
  if (result.isError) throw new Error('The host could not open this link.');
}

export async function connectMonitorApp(
  onTeardown: () => void,
  onDisconnect: () => void,
  onError: (cause: unknown) => void,
): Promise<void> {
  if (disposed || hostClosing) throw new Error('This monitor view has closed.');
  reportError = onError;
  disconnected = onDisconnect;
  if (connection !== undefined) return connection;
  const current = new App(
    { name: 'Ventrilo monitor', version: '0.1.0' },
    { availableDisplayModes: ['inline', 'fullscreen'] },
    { strict: true, autoResize: false },
  );
  app = current;
  window.addEventListener('popstate', pinInlineTask);
  updateSurface();
  current.addEventListener('hostcontextchanged', () => {
    if (app !== current) return;
    styleHost();
  });
  let openedBrowserMonitor = false;
  current.addEventListener('toolresult', (result) => {
    if (app !== current) return;
    if (result.isError) return;
    try {
      // This notification is the host's originating tool result. App RPC tool
      // responses resolve callServerTool directly and do not arrive here.
      const metadata = result._meta?.['monitorTask'];
      const selected =
        metadata === undefined
          ? undefined
          : z.object({ chat: chatKeySchema }).parse(metadata).chat;
      taskChat = selected;
      updateSurface();
      selectTask(selected ?? null);
      const browserLink = result._meta?.['openBrowserMonitor'];
      if (typeof browserLink === 'string' && !openedBrowserMonitor) {
        const monitor = parseHttpsUrl(readWebMonitorUrl() ?? '');
        const target = parseHttpsUrl(browserLink);
        if (
          monitor === null ||
          target?.origin !== monitor.origin ||
          target.pathname !== monitor.pathname
        )
          throw new Error('The setup link does not match the web Monitor.');
        openedBrowserMonitor = true;
        void openExternal(target.href).catch(reportError);
      }
    } catch (cause) {
      reportError(
        new Error('The monitor could not read this tool result.', { cause }),
      );
    }
  });
  current.onteardown = () => {
    hostClosing = true;
    updateSurface();
    onTeardown();
    return {};
  };
  current.onclose = () => {
    if (app !== current) return;
    connection = undefined;
    app = undefined;
    ready = false;
    updateSurface();
    if (!disposed && !hostClosing) disconnected?.();
  };
  connection = current
    .connect(undefined, { timeout: 10_000, maxTotalTimeout: 10_000 })
    .then(() => {
      requireApp();
      ready = true;
      styleHost();
      document.addEventListener('click', openLink);
    });
  try {
    await connection;
  } catch (cause) {
    connection = undefined;
    app = undefined;
    ready = false;
    updateSurface();
    await current.close();
    throw new Error('The monitor host could not connect.', { cause });
  }
}
async function call(
  name: string,
  request: object,
  signal?: AbortSignal,
): Promise<unknown> {
  const current = requireApp();
  if (connection === undefined)
    throw new Error('The monitor host is not connected.');
  await connection;
  if (requireApp() !== current)
    throw new Error('The monitor connection changed before dispatch.');
  const result = await current.callServerTool(
    { name, arguments: { request } },
    {
      timeout: 80_000,
      maxTotalTimeout: 80_000,
      resetTimeoutOnProgress: false,
      ...(signal === undefined ? {} : { signal }),
    },
  );
  if (requireApp() !== current)
    throw new Error(
      'The monitor connection changed. Refresh before repeating an action.',
    );
  if (monitorStaleViewerSchema.safeParse(result._meta?.['monitor']).success)
    throw new MonitorStaleViewerError();
  if (result.isError) {
    const message = result.content
      .filter((item) => item.type === 'text')
      .map((item) => item.text)
      .join(' ');
    throw new Error(message || 'The monitor request was rejected.');
  }
  return z.object({ monitor: z.unknown() }).parse(result._meta).monitor;
}
export async function appJson(path: string, body?: unknown): Promise<unknown> {
  const url = new URL(path, 'https://monitor');
  const kind = url.pathname.slice('/monitor/'.length);
  const query = Object.fromEntries(url.searchParams);
  if (body !== undefined)
    return call(
      'monitor_update',
      monitorUpdateSchema.parse({
        ...z.record(z.string(), z.unknown()).parse(body),
        ...query,
        kind,
      }),
    );
  return call('monitor_read', monitorReadSchema.parse({ ...query, kind }));
}
export async function appImageUrl(
  id: string,
  signal: AbortSignal,
  viewerGeneration?: string,
): Promise<string> {
  const result = await call(
    'monitor_read',
    monitorReadSchema.parse({
      kind: 'image',
      id,
      ...(viewerGeneration === undefined
        ? {}
        : { [monitorRequestGenerationQuery]: viewerGeneration }),
    }),
    signal,
  );
  const problem = monitorImageProblemSchema.safeParse(result);
  if (problem.success)
    throw new MonitorImageUnavailable(problem.data.imageError);
  const { png } = z
    .object({
      png: z
        .string()
        .min(1)
        .max(4 * 1024 * 1024)
        .regex(/^[A-Za-z0-9+/]+={0,2}$/u),
    })
    .parse(result);
  // The host's image CSP allows data: but excludes blob:. Keep the bounded PNG
  // in its received representation instead of allocating an object URL.
  return `data:image/png;base64,${png}`;
}
export function disposeMonitorApp(): void {
  disposed = true;
  updateSurface();
  document.removeEventListener('click', openLink);
  window.removeEventListener('popstate', pinInlineTask);
  if (hostClosing || app === undefined) return;
  void app.close().catch((cause: unknown) => {
    console.error(new Error('The monitor host could not close.', { cause }));
  });
}
