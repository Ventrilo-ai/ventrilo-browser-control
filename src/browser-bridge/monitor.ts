import type {
  DurableObjectNamespace,
  Response as WorkersResponse,
} from '@cloudflare/workers-types/index.ts';
import { z } from 'zod';
import { analyticsOptOut } from '../analytics/index.ts';
import {
  appConnectionsQuery,
  chatKeySchema,
  activityControlLevel,
  activityControlPath,
  activityControlQuery,
  pageStatusQuery,
  focusTargetQuery,
  focusTargetVersion,
  steeringQuery,
  steeringVersion,
  visibilitySchema,
  chatLinkSchema,
  pinSchema,
  deleteChatSchema,
  browserDataDeletePath,
  browserEnrollmentStatusPath,
  browserRemovePath,
  browserMetadataQuery,
  browserMetadataVersion,
  browserRenamePath,
  extensionOriginSchema,
  pageExclusionsPath,
  monitorActivityInteractionPath,
  usageAnalyticsPath,
  monitorRequestGenerationQuery,
  monitorStaleViewerSchema,
  PublicMonitorError,
  type CompletedTaskUsage,
  type HistoryEntry,
  type McpEventOccurrence,
  type McpEventSubscriptionRecord,
  type MonitorAction,
  type MonitorBrowser,
  type MonitorChat,
  type MonitorSnapshot,
} from '../monitor/index.ts';
import type { MonitorStore } from '../monitor/store.ts';
import {
  browserProtocol,
  clearBrowserFilesPath,
  forgottenFilesPath,
  stopTaskPath,
} from './contracts.ts';
import {
  sessionBindingSchema,
  sessionHeaders,
  sessionRequired,
  type AccountSession,
} from './session.ts';

// An older bridge cannot accidentally handle a session-bound HTTP operation
// on its account-only route during a Worker code update.
export const hostedMonitorPrefix = '/browser-session';

const producerPaths = new Set([
  '/monitor/capture',
  forgottenFilesPath,
  clearBrowserFilesPath,
  stopTaskPath,
]);
export function isMonitorProducerPath(path: string): boolean {
  return producerPaths.has(path);
}
export const browserSettingsBytes = 4096;
export function monitorRequestBodyLimit(path: string): number {
  if (
    path === '/monitor/chat-link-interaction' ||
    path === monitorActivityInteractionPath ||
    path === usageAnalyticsPath
  )
    return 128;
  if (path === '/monitor/capture') return 64 * 1024;
  if (
    path === browserRenamePath ||
    path === browserRemovePath ||
    path === clearBrowserFilesPath ||
    path === stopTaskPath
  )
    return browserSettingsBytes;
  return 2 * 1024 * 1024;
}
const embeddedMonitorReadPaths = new Set([
  '/monitor/state',
  '/monitor/chat',
  '/monitor/history',
  usageAnalyticsPath,
]);
const embeddedMonitorWritePaths = new Set([
  activityControlPath,
  '/monitor/visibility',
  '/monitor/chat-link',
  '/monitor/chat-link-interaction',
  monitorActivityInteractionPath,
  '/monitor/pin',
  browserRenamePath,
  usageAnalyticsPath,
  '/monitor/delete',
]);
const mutationPaths = new Set([
  ...embeddedMonitorWritePaths,
  browserRemovePath,
  browserDataDeletePath,
  pageExclusionsPath,
]);
/** Explicit fail-closed allowlist of Monitor DO routes permitted outside hosted Monitor. */
export function isEmbeddedMonitorRoute(method: string, path: string): boolean {
  if (method === 'GET')
    return (
      embeddedMonitorReadPaths.has(path) || path.startsWith('/monitor/images/')
    );
  if (method === 'POST') return embeddedMonitorWritePaths.has(path);
  return false;
}
export const monitorHeaders = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
export async function readMonitorBody(
  request: Request,
  limit: number,
): Promise<unknown> {
  if (request.body === null)
    throw new PublicMonitorError('A JSON body is required.');
  if (
    request.headers.get('Content-Type')?.split(';')[0]?.trim() !==
    'application/json'
  )
    throw new PublicMonitorError('Content-Type must be application/json.');
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let body = '';
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit)
        throw new PublicMonitorError(
          'The monitor request exceeds its byte budget.',
        );
      body += decoder.decode(next.value, { stream: true });
    }
    body += decoder.decode();
    return JSON.parse(body);
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}
export async function routeMonitorRequest(
  request: Request,
  session: AccountSession,
  namespace: DurableObjectNamespace,
  extensionOrigin: string,
  monitorOrigin: string,
): Promise<Response | WorkersResponse> {
  const url = new URL(request.url);
  const path = url.pathname;
  const live = path === '/monitor/live';
  const producer = isMonitorProducerPath(path);
  const mutation =
    mutationPaths.has(path) &&
    !(
      (path === pageExclusionsPath || path === usageAnalyticsPath) &&
      request.method === 'GET'
    );
  const expectedOrigin = producer ? extensionOrigin : monitorOrigin;
  if (
    (producer && !extensionOriginSchema.safeParse(extensionOrigin).success) ||
    ((producer || mutation || live) &&
      request.headers.get('Origin') !== expectedOrigin)
  )
    return new Response('This monitor operation requires its owning origin.', {
      status: 403,
      headers: monitorHeaders,
    });
  if (request.headers.get('Sec-Fetch-Site') === 'cross-site' && !producer)
    return new Response('Cross-site monitor access is not allowed.', {
      status: 403,
      headers: monitorHeaders,
    });
  if ((producer || mutation) !== (request.method === 'POST'))
    return new Response('Unsupported monitor method.', {
      status: 405,
      headers: monitorHeaders,
    });
  if (!producer && !mutation && request.method !== 'GET')
    return new Response('GET required.', {
      status: 405,
      headers: monitorHeaders,
    });
  if (
    mutation &&
    !z.uuid().safeParse(url.searchParams.get(monitorRequestGenerationQuery))
      .success
  )
    return monitorError(
      new PublicMonitorError('A current monitor generation is required.'),
      400,
    );
  const { account } = session;
  const headers: Record<string, string> = { 'X-Ventrilo-Owner': account };
  if ((!producer || path === stopTaskPath) && analyticsOptOut(request.headers))
    headers['DNT'] = '1';
  if (!producer) {
    const binding = sessionBindingSchema.safeParse({
      id: session.id,
      expiresAt: session.expiresAt,
      ...(session.keyFingerprint === undefined
        ? {}
        : { keyFingerprint: session.keyFingerprint }),
    });
    if (!binding.success) return sessionRequired();
    Object.assign(headers, sessionHeaders({ account, ...binding.data }));
  }
  if (!producer && !live) url.pathname = hostedMonitorPrefix + path;
  if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket')
    headers['Upgrade'] = 'websocket';
  const token = request.headers.get('X-Ventrilo-Connection');
  if (producer && token !== null) headers['X-Ventrilo-Connection'] = token;
  if (producer) headers['X-Ventrilo-Producer'] = 'browser';
  if (request.method === 'GET')
    return namespace.getByName(account).fetch(url.toString(), {
      headers,
      signal: request.signal,
    });
  try {
    const body = await readMonitorBody(request, monitorRequestBodyLimit(path));
    headers['Content-Type'] = 'application/json';
    return await namespace.getByName(account).fetch(url.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  } catch (cause) {
    return monitorError(cause, 400);
  }
}

/**
 * Translate boundary errors fail-closed: only explicit `PublicMonitorError`
 * messages, `ZodError`, and `SyntaxError` are reflected to HTTP clients.
 * All other Error instances log their cause and return `fallback`.
 */
export function sanitizePublicErrorMessage(
  cause: unknown,
  fallback: string,
): string {
  if (cause instanceof PublicMonitorError) return cause.message.slice(0, 500);
  if (cause instanceof z.ZodError) {
    console.warn('Request schema validation failed.', {
      issues: cause.issues.length,
    });
    return 'Invalid request parameters.';
  }
  if (cause instanceof SyntaxError) {
    console.warn('Malformed JSON request body rejected.');
    return 'Invalid JSON request body.';
  }
  console.error('Internal error sanitized from monitor response.', { cause });
  return fallback;
}

export function monitorError(cause: unknown, status = 409): Response {
  return Response.json(
    {
      error: sanitizePublicErrorMessage(cause, 'Monitor operation failed.'),
    },
    { status, headers: monitorHeaders },
  );
}

export function monitorStaleResponse(): Response {
  return Response.json(monitorStaleViewerSchema.parse({ stale: true }), {
    status: 410,
    headers: monitorHeaders,
  });
}

/** The file records a monitor deletion takes with it. */
export interface MonitorFiles {
  forgetScope(chat: string): void;
}

function legacyBrowser(browser: MonitorBrowser): MonitorBrowser {
  const { nickname, platform, revision: nameRevision } = browser.naming;
  const { state, revision } = browser.access;
  return {
    ...browser,
    naming: { nickname, platform, revision: nameRevision },
    access: { state, revision },
  };
}

function projectAction(
  action: MonitorAction | null,
  level: number,
): MonitorAction | null {
  if (level >= 9 || action?.failedFrom === undefined) return action;
  const { view, points } = action;
  return { view, points };
}

/**
 * Viewers validate entries strictly: before activity version 9 without
 * `failedFrom`, before 6 without the attached file, and before 5 without step
 * captions either.
 */
function projectEntry(entry: HistoryEntry, level: number): object {
  const action = projectAction(entry.action, level);
  const projected = action === entry.action ? entry : { ...entry, action };
  if (level >= 6) return projected;
  const omitted =
    level >= 5
      ? ['attached_file']
      : ['attached_file', 'caption_title', 'caption'];
  return Object.fromEntries(
    Object.entries(projected).filter(([key]) => !omitted.includes(key)),
  );
}

function projectChat(
  chat: MonitorChat,
  level: number,
  includeFocusTarget: boolean,
  includeSteering: boolean,
): object {
  // Preserve historical notes in storage, but only project requests for help.
  const report =
    (chat.report?.state === 'done' || chat.report?.state === 'stopped') &&
    'note' in chat.report
      ? { state: chat.report.state }
      : chat.report;
  if (level >= 10 && includeFocusTarget && includeSteering)
    return report === chat.report ? chat : { ...chat, report };
  const chat_url =
    level < 7 && chat.chat_url?.startsWith('claude:') ? null : chat.chat_url;
  const latestImage =
    chat.latestImage === null ? null : projectEntry(chat.latestImage, level);
  const activityAction =
    chat.activity === null ? null : projectAction(chat.activity.action, level);
  const activity =
    chat.activity === null || activityAction === chat.activity.action
      ? chat.activity
      : { ...chat.activity, action: activityAction };
  const legacy: Record<string, unknown> = {
    ...chat,
    report,
    chat_url,
    latestImage,
    activity,
  };
  if (!includeFocusTarget) delete legacy['focusTarget'];
  if (!includeSteering) {
    delete legacy['directive'];
    delete legacy['mcpEventsSubscribed'];
  }
  if (level < 8) delete legacy['host'];
  if (level >= 4) return legacy;
  if (level >= 2)
    return chat.control?.state === 'stopped'
      ? { ...legacy, control: { ...chat.control, state: 'halted' } }
      : legacy;
  delete legacy['control'];
  if (chat.report?.state === 'stopped') legacy['report'] = null;
  return legacy;
}

function snapshotResponse(
  snapshot: MonitorSnapshot,
  includeBrowserMetadata: boolean,
  activityLevel: number,
  includeFocusTarget: boolean,
  includeSteering: boolean,
  generation: string | undefined,
): Response {
  const { eventSubscribers, ...rest } = snapshot;
  return Response.json(
    {
      ...rest,
      ...(includeSteering && eventSubscribers !== undefined
        ? { eventSubscribers }
        : {}),
      ...(generation === undefined ? {} : { generation }),
      browsers: includeBrowserMetadata
        ? snapshot.browsers
        : snapshot.browsers.map(legacyBrowser),
      chats: snapshot.chats.map((chat) =>
        projectChat(chat, activityLevel, includeFocusTarget, includeSteering),
      ),
    },
    { headers: monitorHeaders },
  );
}

export async function monitorResponse(
  request: Request,
  store: MonitorStore,
  online: readonly string[],
  image: (id: string) => Promise<Response>,
  files: MonitorFiles,
  invalidated = (): Response | null => null,
  onTasksCompleted?: (tasks: readonly CompletedTaskUsage[]) => void,
  appConnectionsRevision?: () => string | null,
  onDirectiveEmitted?: (
    emitted: {
      readonly occurrence: McpEventOccurrence;
      readonly subscriptions: readonly McpEventSubscriptionRecord[];
    } | null,
  ) => void,
): Promise<Response> {
  const url = new URL(request.url);
  // Already-open Monitor versions validate their browser shape strictly.
  const browserVersion = url.searchParams.get(browserMetadataQuery);
  const includeBrowserMetadata =
    browserVersion === '1' || browserVersion === browserMetadataVersion;
  const requiredProtocol =
    browserVersion === browserMetadataVersion ? browserProtocol : undefined;
  const activityLevel = activityControlLevel(
    url.searchParams.get(activityControlQuery),
  );
  const includeFocusTarget =
    url.searchParams.get(focusTargetQuery) === focusTargetVersion;
  const includeSteering =
    url.searchParams.get(steeringQuery) === steeringVersion;
  const generation = activityLevel >= 3 ? store.generation() : undefined;
  try {
    if (request.method === 'GET') {
      const before = z
        .string()
        .max(256)
        .optional()
        .parse(url.searchParams.get('before') ?? undefined);
      const browser = z
        .uuid()
        .optional()
        .parse(url.searchParams.get('browser') ?? undefined);
      if (url.pathname === browserEnrollmentStatusPath) {
        const sessionId = request.headers.get('X-Ventrilo-Session');
        const permitted =
          browser !== undefined &&
          sessionId !== null &&
          store.browserGrantRevision(browser, sessionId) !== undefined;
        return new Response(null, {
          status: permitted ? 204 : 404,
          headers: monitorHeaders,
        });
      }
      if (
        url.pathname === '/monitor/history' &&
        url.searchParams.get('calls') === '1'
      ) {
        const chat = chatKeySchema.parse(url.searchParams.get('chat'));
        return Response.json(store.calls(chat, before, browser), {
          headers: monitorHeaders,
        });
      }
      if (url.pathname === '/monitor/state')
        return snapshotResponse(
          {
            ...store.snapshot(online, before, browser, requiredProtocol),
            ...(url.searchParams.get(appConnectionsQuery) === '1' &&
            appConnectionsRevision
              ? { appConnectionsRevision: appConnectionsRevision() }
              : {}),
          },
          includeBrowserMetadata,
          activityLevel,
          includeFocusTarget,
          includeSteering,
          generation,
        );
      if (url.pathname === '/monitor/chat')
        return chatResponse(
          store,
          url,
          browser,
          activityLevel,
          includeFocusTarget,
          includeSteering,
        );
      if (url.pathname === '/monitor/history') {
        const chat = chatKeySchema.parse(url.searchParams.get('chat'));
        const page = store.history(
          chat,
          before,
          browser,
          url.searchParams.get(pageStatusQuery) === '1',
        );
        return Response.json(
          {
            ...page,
            entries: page.entries.map((entry) =>
              projectEntry(entry, activityLevel),
            ),
          },
          { headers: monitorHeaders },
        );
      }
      if (url.pathname.startsWith('/monitor/images/'))
        return await checkedImage(
          image(z.uuid().parse(url.pathname.slice('/monitor/images/'.length))),
          invalidated,
        );
    }
    if (request.method === 'POST') {
      const value = await readMonitorBody(
        request,
        url.pathname === browserRenamePath ||
          url.pathname === activityControlPath
          ? browserSettingsBytes
          : 2 * 1024 * 1024,
      );
      const failure = invalidated();
      if (failure !== null) return failure;

      if (url.pathname === activityControlPath) {
        const result = store.changeActivityControlWithEvents(value);
        onTasksCompleted?.(result.completed);
        onDirectiveEmitted?.(result.emitted);
        return snapshotResponse(
          store.snapshot(online, undefined, undefined, requiredProtocol),
          includeBrowserMetadata,
          activityLevel,
          includeFocusTarget,
          includeSteering,
          generation,
        );
      }
      if (url.pathname === browserRenamePath) {
        const result = store.renameBrowser(value);
        return Response.json(
          result.status === 'missing'
            ? result
            : {
                ...result,
                browser: {
                  ...(includeBrowserMetadata
                    ? result.browser
                    : legacyBrowser(result.browser)),
                  online: online.includes(result.browser.id),
                },
              },
          { headers: monitorHeaders },
        );
      }
      if (url.pathname === '/monitor/delete') {
        const { chat, createdRevision } = deleteChatSchema.parse(value);
        const failed = store.deleteChat(chat, createdRevision, () => {
          files.forgetScope(chat);
        });
        onTasksCompleted?.(failed === null ? [] : [failed]);
        return snapshotResponse(
          store.snapshot(online, undefined, undefined, requiredProtocol),
          includeBrowserMetadata,
          activityLevel,
          includeFocusTarget,
          includeSteering,
          generation,
        );
      } else if (url.pathname === '/monitor/pin') {
        store.pin(pinSchema.parse(value));
      } else if (url.pathname === '/monitor/chat-link') {
        store.linkChat(chatLinkSchema.parse(value));
      } else if (url.pathname === '/monitor/visibility') {
        const visibility = visibilitySchema.parse(value);
        store.visibility(visibility.chat, visibility.hidden);
      } else
        return new Response('Not found.', {
          status: 404,
          headers: monitorHeaders,
        });
      return Response.json({ accepted: true }, { headers: monitorHeaders });
    }
    return new Response('Not found.', { status: 404, headers: monitorHeaders });
  } catch (cause) {
    return monitorError(cause);
  }
}

async function checkedImage(
  pending: Promise<Response>,
  invalidated: () => Response | null,
): Promise<Response> {
  const response = await pending;
  const failure = invalidated();
  if (failure === null) return response;
  await response.body?.cancel();
  return failure;
}

function chatResponse(
  store: MonitorStore,
  url: URL,
  browser: string | undefined,
  activityLevel: number,
  includeFocusTarget: boolean,
  includeSteering: boolean,
): Response {
  const chat = store.getChat(
    chatKeySchema.parse(url.searchParams.get('chat')),
    browser,
  );
  if (chat === null)
    return new Response('Chat not found in this account.', {
      status: 404,
      headers: monitorHeaders,
    });
  return Response.json(
    {
      chat: projectChat(
        chat,
        activityLevel,
        includeFocusTarget,
        includeSteering,
      ),
      tasksEpoch: store.tasksEpoch(),
    },
    { headers: monitorHeaders },
  );
}
