import {
  activityControlPath,
  activityControlQuery,
  activityControlVersion,
  pageStatusQuery,
  focusTargetQuery,
  focusTargetVersion,
  steeringQuery,
  steeringVersion,
  monitorAcknowledgementSchema,
  browserDataDeletePath,
  browserDataDeletedSchema,
  browserRenamePath,
  pageExclusionsPath,
  monitorActivityInteractionPath,
  usageAnalyticsPath,
  usageAnalyticsSettingsSchema,
  type UsageAnalyticsEdit,
  type UsageAnalyticsSettings,
  pageExclusionSettingsSchema,
  type PageExclusionSettings,
  appConnectionsQuery,
  connectedAppsPath,
  connectedAppsSchema,
  revokeConnectedAppPath,
  browserRenameResultSchema,
  browserRemovePath,
  browserMetadataQuery,
  browserMetadataVersion,
  browserRemoveResultSchema,
  accountDeletedCloseCode,
  monitorLiveGenerationQuery,
  monitorLiveExistingGeneration,
  monitorRequestGenerationQuery,
  monitorLiveReadySchema,
  monitorStaleViewerCloseCode,
  monitorStaleViewerSchema,
  MonitorImageUnavailable,
  MonitorStaleViewerError,
  readMonitorImageProblem,
  readMonitorStaleViewer,
  callPageSchema,
  type CallPage,
  historyPageSchema,
  monitorSnapshotSchema,
  monitorChatDetailSchema,
  type BrowserRename,
  type BrowserRenameResult,
  type BrowserRemove,
  type BrowserRemoveResult,
  type MonitorBrowser,
  type MonitorChatDetail,
  type HistoryPage,
  type MonitorSnapshot,
  type MonitorUpdate,
  type ActivityControlMutation,
} from '../../src/monitor/index.ts';
import {
  manageBrowserFiles,
  type BrowserFilesAction,
} from '../../src/sign-in/browser-identity.ts';
import { z } from 'zod';
import { monitorHost as host } from './host.ts';

// Only a new page can resume requests after its account data becomes stale.
const deletingMessage = 'Your data is being deleted; nothing else is sent.';
const expiredMessage =
  'This monitor session ended. Reload the page to continue.';
let halted: string | undefined;
let monitorViewer:
  { readonly generation: string; readonly expire: () => void } | undefined;
let activeExpire: (() => void) | undefined;
const unanswered = new Set<Promise<unknown>>();

/** Every monitor request this page makes, web or embedded, goes through here. */
function track<T>(path: string, start: () => Promise<T>): Promise<T> {
  if (
    halted !== undefined &&
    (halted !== deletingMessage || !path.startsWith(browserDataDeletePath))
  )
    return Promise.reject(new Error(halted));
  const sent = start();
  unanswered.add(sent);
  const answered = (): void => {
    unanswered.delete(sent);
  };
  void sent.then(answered, answered);
  return sent;
}
function send(input: string, init: RequestInit): Promise<Response> {
  const viewer = monitorViewer;
  let url = input;
  if (viewer !== undefined) {
    const guarded = new URL(input, location.href);
    guarded.searchParams.set(monitorRequestGenerationQuery, viewer.generation);
    url = guarded.href;
  }
  return track(input, async () => {
    const response = await fetch(url, init);
    if (
      viewer !== undefined &&
      response.status === 410 &&
      readMonitorStaleViewer(response.status, await response.clone().text())
    ) {
      if (viewer === monitorViewer) viewer.expire();
      throw new Error(expiredMessage);
    }
    return response;
  });
}

function expireIfStale(
  cause: unknown,
  viewer: typeof monitorViewer,
  expire: typeof activeExpire,
  hadGeneration: boolean,
): unknown {
  if (cause instanceof MonitorStaleViewerError) {
    if (viewer !== undefined) {
      if (viewer === monitorViewer) {
        viewer.expire();
        return new Error(expiredMessage, { cause });
      }
      return cause;
    }
    if (hadGeneration && expire !== undefined && expire === activeExpire) {
      expire();
      return new Error(expiredMessage, { cause });
    }
  }
  return cause;
}

/** Raised when a peer Worker or cached catalog lacks a newer Monitor route. */
export class MonitorCapabilityUnavailable extends Error {}

async function json(path: string, body?: unknown): Promise<unknown> {
  const app = host;
  if (app !== undefined) {
    const viewer = monitorViewer;
    const expire = activeExpire;
    const url = new URL(path, 'https://monitor');
    if (
      viewer !== undefined &&
      !(body === undefined && url.pathname === connectedAppsPath) &&
      !url.searchParams.has(monitorRequestGenerationQuery)
    )
      url.searchParams.set(monitorRequestGenerationQuery, viewer.generation);
    const hadGeneration = url.searchParams.has(monitorRequestGenerationQuery);
    if (body !== undefined && !hadGeneration)
      throw new Error(
        'Connect and load the monitor before applying this change.',
      );
    const guarded = `${url.pathname}${url.search}`;
    try {
      return await track(path, () => app.appJson(guarded, body));
    } catch (cause) {
      throw expireIfStale(cause, viewer, expire, hadGeneration);
    }
  }
  const response = await send(path, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(body === undefined ? 10_000 : 75_000),
    ...(body === undefined
      ? {}
      : {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
  });
  if (!response.ok) {
    if (response.status === 404 && path.startsWith('/monitor/chat?'))
      throw new Error(
        'This activity is no longer in the monitor. It may have been deleted.',
      );
    if (
      (response.status === 404 || response.status === 405) &&
      path.startsWith(usageAnalyticsPath)
    )
      throw new MonitorCapabilityUnavailable(
        'Usage analytics settings aren’t available on this version.',
      );
    const detail = (await response.text()).slice(0, 2000);
    throw new Error(
      `Monitor request failed (HTTP ${String(response.status)}). ${detail}`,
    );
  }
  const value: unknown = await response.json();
  return value;
}

export function recordChatLinkAction(
  action: Extract<MonitorUpdate, { kind: 'chat-link-interaction' }>['action'],
): void {
  if (monitorViewer === undefined) return;
  void json('/monitor/chat-link-interaction', { action }).catch(() => {
    console.warn('Monitor chat link analytics delivery failed.');
  });
}

export function recordActivityInteraction(
  action: Extract<MonitorUpdate, { kind: 'activity-interaction' }>['action'],
  generation: string,
): void {
  const query = new URLSearchParams({
    [monitorRequestGenerationQuery]: generation,
  });
  void json(`${monitorActivityInteractionPath}?${query.toString()}`, {
    action,
  }).catch(() => {
    console.warn('Monitor activity analytics delivery failed.');
  });
}

function snapshotQuery(): URLSearchParams {
  const query = new URLSearchParams({
    [browserMetadataQuery]: browserMetadataVersion,
    [activityControlQuery]: activityControlVersion,
  });
  if (host === undefined) {
    query.set(focusTargetQuery, focusTargetVersion);
    query.set(steeringQuery, steeringVersion);
  }
  return query;
}

async function readSnapshot(before?: string): Promise<MonitorSnapshot> {
  const query = snapshotQuery();
  if (host === undefined && before === undefined)
    query.set(appConnectionsQuery, '1');
  if (before !== undefined) query.set('before', before);
  return monitorSnapshotSchema.parse(
    await json(`/monitor/state?${query.toString()}`),
  );
}

// One page may show 200 cards, with additional timeline prefetches. Keep their
// metadata here until the account relay can serve the next complete image.
const imageWaitingLimit = 256;
const imageWaitMs = 75_000;
const imageTransferMs = 75_000;
export interface ImageRequest {
  readonly signal?: AbortSignal;
  readonly priority?: 'normal' | 'selected';
}

interface ImageWaiter {
  readonly request: ImageRequest;
  readonly ready: () => void;
  readonly cancel: (cause: Error) => void;
}
const imageWaiting = new Set<ImageWaiter>();
let imageActive = false;

async function acquireImage(request: ImageRequest): Promise<void> {
  if (halted !== undefined) throw new Error(halted);
  request.signal?.throwIfAborted();
  if (!imageActive) {
    imageActive = true;
    return;
  }
  if (imageWaiting.size >= imageWaitingLimit)
    throw new Error('The monitor screenshot queue is full.');
  await new Promise<void>((resolve, reject) => {
    function cleanup(): void {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', abort);
      imageWaiting.delete(waiter);
    }
    const waiter: ImageWaiter = {
      request,
      ready: () => {
        cleanup();
        resolve();
      },
      cancel: (cause) => {
        cleanup();
        reject(cause);
      },
    };
    function abort(): void {
      const cause: unknown = request.signal?.reason;
      waiter.cancel(
        cause instanceof Error
          ? cause
          : new Error('Screenshot request was cancelled.', { cause }),
      );
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Screenshot queue wait exceeded 75 seconds.'));
    }, imageWaitMs);
    imageWaiting.add(waiter);
    request.signal?.addEventListener('abort', abort, { once: true });
  });
}

function releaseImage(): void {
  // A selected timeline frame goes ahead of ordinary grid/hover work.
  const next =
    [...imageWaiting].find(
      (waiter) => waiter.request.priority === 'selected',
    ) ?? imageWaiting.values().next().value;
  if (next === undefined) imageActive = false;
  else next.ready();
}

/** Stop sending, and give up the screenshots still waiting their turn. */
function halt(message: string): void {
  halted = message;
  const cause = new Error(message);
  for (const waiter of imageWaiting) waiter.cancel(cause);
  imageWaiting.clear();
}

async function imageBlob(id: string, signal: AbortSignal): Promise<Blob> {
  const response = await send(`/monitor/images/${encodeURIComponent(id)}`, {
    credentials: 'same-origin',
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    const detail = (await response.text()).trim().slice(0, 512);
    const problem = readMonitorImageProblem(response.status, detail);
    if (problem !== null) throw new MonitorImageUnavailable(problem.imageError);
    throw new Error(
      `Screenshot unavailable (HTTP ${String(response.status)}).${detail === '' ? '' : ` ${detail}`}`,
    );
  }
  const blob = await response.blob();
  if (
    blob.type !== 'image/png' ||
    blob.size === 0 ||
    blob.size > 3 * 1024 * 1024
  )
    throw new Error('The monitor returned an invalid screenshot.');
  return blob;
}

export async function historyImageUrl(
  id: string,
  request: ImageRequest = {},
): Promise<string> {
  await acquireImage(request);
  const controller = new AbortController();
  const cancel = (): void => {
    controller.abort(request.signal?.reason);
  };
  request.signal?.addEventListener('abort', cancel, { once: true });
  if (request.signal?.aborted) cancel();
  const timer = setTimeout(() => {
    controller.abort(new Error('Screenshot retrieval exceeded 75 seconds.'));
  }, imageTransferMs);
  let rejectAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = () => {
      const cause: unknown = controller.signal.reason;
      reject(
        cause instanceof Error
          ? cause
          : new Error('Screenshot request was cancelled.', { cause }),
      );
    };
    controller.signal.addEventListener('abort', rejectAbort, { once: true });
  });
  const viewer = monitorViewer;
  try {
    controller.signal.throwIfAborted();
    const app = host;
    const image = await Promise.race([
      app === undefined
        ? imageBlob(id, controller.signal)
        : track(`/monitor/images/${id}`, () =>
            app.appImageUrl(id, controller.signal, viewer?.generation),
          ),
      aborted,
    ]);
    controller.signal.throwIfAborted();
    return typeof image === 'string' ? image : URL.createObjectURL(image);
  } catch (cause) {
    throw expireIfStale(cause, viewer, undefined, viewer !== undefined);
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener('abort', cancel);
    if (rejectAbort !== undefined)
      controller.signal.removeEventListener('abort', rejectAbort);
    controller.abort();
    releaseImage();
  }
}
export interface MonitorClient {
  readonly connect: () => void;
  readonly calls: (chat: string, before?: string) => Promise<CallPage>;
  readonly history: (chat: string, before?: string) => Promise<HistoryPage>;
  readonly chat: (id: string) => Promise<MonitorChatDetail>;
  readonly refresh: () => void;
  readonly older: (before: string) => Promise<MonitorSnapshot>;
  readonly browserFiles: (
    action: BrowserFilesAction,
  ) => ReturnType<typeof manageBrowserFiles>;
  readonly visibility: (chat: string, hidden: boolean) => Promise<void>;
  readonly linkChat: (chat: string, url: string | null) => Promise<void>;
  readonly pin: (chat: string, pinned: boolean) => Promise<void>;
  readonly changeActivityControl: (
    edit: ActivityControlMutation,
  ) => Promise<MonitorSnapshot>;
  readonly renameBrowser: (edit: BrowserRename) => Promise<BrowserRenameResult>;
  readonly removeBrowser: (edit: BrowserRemove) => Promise<BrowserRemoveResult>;
  readonly readBrowser: (id: string) => Promise<MonitorBrowser | undefined>;
  readonly editPageExclusions: (
    edit?: PageExclusionSettings,
  ) => Promise<PageExclusionSettings>;
  readonly readUsageAnalytics: () => Promise<UsageAnalyticsSettings>;
  readonly saveUsageAnalytics: (
    edit: UsageAnalyticsEdit,
  ) => Promise<UsageAnalyticsSettings>;
  readonly readConnectedApps: (
    setup?: boolean,
  ) => Promise<z.infer<typeof connectedAppsSchema>>;
  readonly revokeConnectedApp: (id: string) => Promise<void>;
  readonly deleteChat: (
    chat: string,
    createdRevision: number,
  ) => Promise<MonitorSnapshot>;
  readonly deleteBrowserData: () => Promise<void>;
  readonly dispose: () => void;
}
export type MonitorEndReason = 'deleted' | 'expired';
/**
 * The page's link to the account monitor. `reconnecting` retries on its own;
 * `lost` waits for an explicit `connect()`.
 */
export type MonitorConnection =
  'connecting' | 'online' | 'reconnecting' | 'lost';
const viewerRetryDelaysMs = [1_000, 5_000, 25_000, 60_000];
const viewerHeartbeatIntervalMs = 20_000;
const viewerHeartbeatTimeoutMs = 10_000;
const viewerHealthyMs = 60_000;

export function createMonitorClient(callbacks: {
  snapshot: (snapshot: MonitorSnapshot) => void;
  status: (connection: MonitorConnection, message: string) => void;
  error: (cause: unknown) => void;
  ended: (reason: MonitorEndReason) => void;
}): MonitorClient {
  halted = undefined;
  monitorViewer = undefined;
  let socket: WebSocket | undefined;
  let disposed = false;
  let ready = false;
  // A page that was online once only ever reconnects.
  let wasOnline = false;
  let polling: ReturnType<typeof setInterval> | undefined;
  let ended: MonitorEndReason | undefined;
  let generation = 0;
  let connectionId = 0;
  let refreshing = false;
  let refreshAgain = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let socketTimer: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryAttempts = 0;
  let webReadyAt = 0;
  const lifecycle = new AbortController();

  function connectionIsReady(owner: number): boolean {
    return !disposed && halted === undefined && ready && owner === connectionId;
  }

  async function readConnectedAppsRequest(setup = false): Promise<unknown> {
    const owner = connectionId;
    if (host !== undefined && !connectionIsReady(owner))
      throw new Error('Reconnect the monitor to manage AI app access.');
    const result = await json(
      setup && host === undefined
        ? `${connectedAppsPath}?${appConnectionsQuery}=1`
        : connectedAppsPath,
    );
    if (host !== undefined && !connectionIsReady(owner))
      throw new Error(
        'The monitor connection changed. Reopen Settings to check AI app access.',
      );
    return result;
  }

  function clearRetry(): void {
    clearTimeout(retry);
    retry = undefined;
  }
  function closeSocket(): void {
    clearTimeout(socketTimer);
    const prior = socket;
    socket = undefined;
    prior?.close();
  }
  function endViewer(reason: MonitorEndReason): void {
    if (disposed || ended !== undefined) return;
    ended = reason;
    ready = false;
    generation++;
    halt(reason === 'expired' ? expiredMessage : deletingMessage);
    clearInterval(polling);
    clearRetry();
    closeSocket();
    callbacks.ended(reason);
  }
  const expireCurrent = (): void => {
    endViewer('expired');
  };
  activeExpire = expireCurrent;
  function acceptViewerGeneration(accountGeneration: string): boolean {
    monitorViewer ??= {
      generation: accountGeneration,
      expire: expireCurrent,
    };
    return monitorViewer.generation === accountGeneration;
  }
  async function refresh(): Promise<void> {
    if (disposed || halted || !ready || document.hidden) return;
    if (refreshing) {
      refreshAgain = true;
      return;
    }
    const revision = generation;
    refreshing = true;
    try {
      const snapshot = await readSnapshot();
      if (revision !== generation) return;
      if (
        snapshot.generation !== undefined &&
        !acceptViewerGeneration(snapshot.generation)
      ) {
        endViewer('expired');
        return;
      }
      callbacks.snapshot(snapshot);
    } catch (cause) {
      if (revision === generation) {
        callbacks.error(cause);
        if (host !== undefined) {
          ready = false;
          clearInterval(polling);
          callbacks.status(
            'lost',
            'Monitor updates stopped. Reconnect to continue.',
          );
        }
      }
    } finally {
      refreshing = false;
      if (refreshAgain) {
        refreshAgain = false;
        schedule();
      }
    }
  }
  function schedule(): void {
    if (timer !== undefined || disposed || halted) return;
    timer = setTimeout(() => {
      timer = undefined;
      void refresh();
    }, 150);
  }
  function scheduleRetry(): void {
    const delay = viewerRetryDelaysMs[retryAttempts];
    if (
      disposed ||
      halted ||
      document.hidden ||
      socket !== undefined ||
      delay === undefined ||
      retry !== undefined
    )
      return;
    retry = setTimeout(
      () => {
        retry = undefined;
        if (disposed || halted || document.hidden) return;
        retryAttempts++;
        attemptConnection();
      },
      delay * (1 + Math.random() * 0.25),
    );
  }
  function viewerDisconnected(message: string, recoverable: boolean): void {
    ready = false;
    generation++;
    closeSocket();
    if (!recoverable) retryAttempts = viewerRetryDelaysMs.length;
    if (retryAttempts < viewerRetryDelaysMs.length)
      callbacks.status(
        'reconnecting',
        `${message} Reconnecting automatically…`,
      );
    else callbacks.status('lost', `${message} Reconnect to continue.`);
    scheduleRetry();
  }
  function ping(): void {
    if (disposed || halted || document.hidden || !ready || socket === undefined)
      return;
    clearTimeout(socketTimer);
    if (socket.readyState !== WebSocket.OPEN) {
      viewerDisconnected('The monitor connection closed.', true);
      return;
    }
    try {
      // The account bridge's auto-response pair also covers monitor viewers.
      socket.send('ping');
    } catch (cause) {
      console.warn(
        new Error('Could not check the monitor connection.', { cause }),
      );
      viewerDisconnected('The monitor connection failed.', true);
      return;
    }
    socketTimer = setTimeout(() => {
      viewerDisconnected('The monitor stopped responding.', true);
    }, viewerHeartbeatTimeoutMs);
  }
  function visibilityChanged(): void {
    if (document.hidden || halted) {
      if (ready) clearTimeout(socketTimer);
      clearRetry();
      return;
    }
    if (ready) {
      ping();
      schedule();
      return;
    }
    scheduleRetry();
  }
  function connect(): void {
    if (disposed || halted) return;
    generation++;
    ready = false;
    const owner = ++connectionId;
    clearInterval(polling);
    clearRetry();
    closeSocket();
    callbacks.status(
      wasOnline || retryAttempts > 0 ? 'reconnecting' : 'connecting',
      'Connecting to your monitor…',
    );
    if (host !== undefined) {
      const disconnected = (): void => {
        if (disposed || owner !== connectionId) return;
        ready = false;
        generation++;
        clearInterval(polling);
        callbacks.status(
          'lost',
          'Monitor disconnected. Reconnect to continue.',
        );
      };
      void host
        .connectMonitorApp(
          () => {
            window.dispatchEvent(new Event('pagehide'));
          },
          disconnected,
          callbacks.error,
        )
        .then(() => {
          if (disposed || owner !== connectionId) return;
          ready = true;
          wasOnline = true;
          callbacks.status('online', 'Monitor connected');
          void refresh();
          polling = setInterval(() => {
            if (!document.hidden) schedule();
          }, 2_000);
        })
        .catch((cause: unknown) => {
          if (disposed || owner !== connectionId) return;
          callbacks.error(cause);
          disconnected();
        });
      return;
    }
    if (owner === 1)
      document.addEventListener('visibilitychange', visibilityChanged, {
        signal: lifecycle.signal,
      });
    const url = new URL('/monitor/live', location.origin);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    if (monitorViewer !== undefined)
      url.searchParams.set(
        monitorLiveGenerationQuery,
        monitorViewer.generation,
      );
    else if (retryAttempts > 0)
      url.searchParams.set(
        monitorLiveGenerationQuery,
        monitorLiveExistingGeneration,
      );
    const next = new WebSocket(url);
    socket = next;
    socketTimer = setTimeout(() => {
      if (socket !== next) return;
      viewerDisconnected('The monitor couldn’t connect.', true);
    }, 10_000);
    next.addEventListener('message', (event: MessageEvent<unknown>) => {
      if (socket !== next || halted) return;
      if (ready && event.data === 'pong') {
        clearTimeout(socketTimer);
        if (performance.now() - webReadyAt >= viewerHealthyMs)
          retryAttempts = 0;
        if (!document.hidden)
          socketTimer = setTimeout(ping, viewerHeartbeatIntervalMs);
        return;
      }
      try {
        if (typeof event.data !== 'string')
          throw new Error('Invalid monitor change notification.');
        const value: unknown = JSON.parse(event.data);
        if (!ready) {
          if (monitorStaleViewerSchema.safeParse(value).success) {
            endViewer('expired');
            return;
          }
          const greeting = monitorLiveReadySchema.parse(value);
          if (!acceptViewerGeneration(greeting.generation))
            throw new Error(
              'The monitor returned a different account data generation.',
            );
          clearTimeout(socketTimer);
          ready = true;
          wasOnline = true;
          webReadyAt = performance.now();
          callbacks.status('online', 'Monitor connected');
          ping();
          void refresh();
          return;
        }
        if (
          typeof value !== 'object' ||
          value === null ||
          !('type' in value) ||
          value.type !== 'changed' ||
          Object.keys(value).length !== 1
        )
          throw new Error('Invalid monitor change notification.');
        if (!document.hidden) schedule();
      } catch (cause) {
        callbacks.error(cause);
        viewerDisconnected('The monitor sent an invalid update.', false);
      }
    });
    next.addEventListener('close', (event) => {
      if (socket !== next) return;
      if (event.code === accountDeletedCloseCode) {
        endViewer('deleted');
        return;
      }
      if (event.code === monitorStaleViewerCloseCode) {
        endViewer('expired');
        return;
      }
      viewerDisconnected(
        monitorViewer === undefined
          ? 'The monitor couldn’t connect.'
          : 'Monitor disconnected. Showing last received state.',
        [1000, 1001, 1005, 1006, 1011, 1012, 1013, 1014, 4000].includes(
          event.code,
        ),
      );
    });
  }
  function attemptConnection(): void {
    try {
      connect();
    } catch (cause) {
      callbacks.error(cause);
      viewerDisconnected('The monitor connection failed.', false);
    }
  }
  function resumeAfterFailedDeletion(): void {
    if (ended !== undefined || disposed) return;
    halted = undefined;
    visibilityChanged();
    schedule();
  }
  async function accountSetting<
    T extends { readonly generation: string },
  >(options: {
    readonly path: string;
    readonly schema: z.ZodType<T>;
    readonly edit?: { readonly generation: string; readonly body: unknown };
    readonly messages: {
      readonly reconnect: string;
      readonly reload: string;
      readonly changed: string;
    };
  }): Promise<T> {
    const { path, schema, edit, messages } = options;
    const owner = connectionId;
    if (!connectionIsReady(owner)) throw new Error(messages.reconnect);
    const viewer = monitorViewer;
    if (
      edit !== undefined &&
      viewer !== undefined &&
      edit.generation !== viewer.generation
    )
      throw new Error(messages.reload);
    const target =
      edit === undefined
        ? path
        : `${path}?${new URLSearchParams({
            [monitorRequestGenerationQuery]: edit.generation,
          }).toString()}`;
    const result = schema.parse(await json(target, edit?.body));
    if (
      viewer === undefined
        ? !connectionIsReady(owner)
        : disposed || halted !== undefined || viewer !== monitorViewer
    )
      throw new Error(messages.changed);
    if (!acceptViewerGeneration(result.generation)) {
      endViewer('expired');
      throw new Error(expiredMessage);
    }
    return result;
  }
  return {
    connect() {
      retryAttempts = 0;
      attemptConnection();
    },
    async history(chat, before) {
      const query = new URLSearchParams({
        chat,
        [pageStatusQuery]: '1',
        [activityControlQuery]: activityControlVersion,
      });
      if (before !== undefined) query.set('before', before);
      return historyPageSchema.parse(
        await json(`/monitor/history?${query.toString()}`),
      );
    },
    async calls(chat, before) {
      const query = new URLSearchParams({ chat, calls: '1' });
      if (before !== undefined) query.set('before', before);
      return callPageSchema.parse(
        await json(`/monitor/history?${query.toString()}`),
      );
    },
    refresh: schedule,
    async chat(id) {
      const query = new URLSearchParams({
        chat: id,
        [activityControlQuery]: activityControlVersion,
      });
      if (host === undefined) {
        query.set(focusTargetQuery, focusTargetVersion);
        query.set(steeringQuery, steeringVersion);
      }
      return monitorChatDetailSchema.parse(
        await json(`/monitor/chat?${query.toString()}`),
      );
    },
    older: readSnapshot,
    async browserFiles(action) {
      const viewer = monitorViewer;
      const owner = connectionId;
      if (
        host !== undefined ||
        viewer === undefined ||
        !connectionIsReady(owner)
      )
        return null;
      const result = await track('browser files', () =>
        manageBrowserFiles(viewer.generation, action),
      );
      if (viewer !== monitorViewer || !connectionIsReady(owner))
        throw new Error(
          'The monitor connection changed. Reopen Settings to check this browser.',
        );
      return result;
    },
    async visibility(chat, hidden) {
      monitorAcknowledgementSchema.parse(
        await json('/monitor/visibility', { chat, hidden }),
      );
      generation++;
    },
    async linkChat(chat, chat_url) {
      monitorAcknowledgementSchema.parse(
        await json('/monitor/chat-link', { chat, chat_url }),
      );
      generation++;
    },
    async changeActivityControl(edit) {
      const viewerGeneration = monitorViewer?.generation;
      if (!connectionIsReady(connectionId) || viewerGeneration === undefined)
        throw new Error(
          'Connect and load the monitor before changing this task.',
        );
      const revision = generation;
      const query = snapshotQuery();
      query.set(monitorRequestGenerationQuery, viewerGeneration);
      const snapshot = monitorSnapshotSchema.parse(
        await json(`${activityControlPath}?${query.toString()}`, edit),
      );
      if (disposed || revision !== generation)
        throw new Error(
          'The monitor connection changed. Check the current task state.',
        );
      generation++;
      return snapshot;
    },
    async deleteBrowserData() {
      if (host !== undefined)
        throw new Error(
          'Deleting Ventrilo data requires hosted Monitor in your browser.',
        );
      if (disposed || halted !== undefined)
        throw new Error(halted ?? 'The monitor is closed.');
      halt(deletingMessage);
      clearRetry();
      if (ready) clearTimeout(socketTimer);
      clearTimeout(timer);
      timer = undefined;
      try {
        // Everything already sent must be answered before the deletion is.
        await Promise.allSettled([...unanswered]);
        browserDataDeletedSchema.parse(await json(browserDataDeletePath, {}));
        ended = 'deleted';
      } catch (cause) {
        resumeAfterFailedDeletion();
        throw cause;
      }
    },
    async pin(chat, pinned) {
      monitorAcknowledgementSchema.parse(
        await json('/monitor/pin', { chat, pinned }),
      );
      generation++;
    },
    async renameBrowser(edit) {
      if (!ready || monitorViewer === undefined)
        throw new Error('Reconnect the monitor to save a browser name.');
      const revision = generation;
      const result = browserRenameResultSchema.parse(
        await json(`${browserRenamePath}?${browserMetadataQuery}=1`, edit),
      );
      if (disposed || revision !== generation)
        throw new Error(
          'The monitor connection changed while saving the browser name.',
        );
      generation++;
      return result;
    },
    async readBrowser(id) {
      if (!ready || monitorViewer === undefined)
        throw new Error('Reconnect the monitor to check the browser.');
      const revision = generation;
      const snapshot = await readSnapshot();
      if (disposed || revision !== generation)
        throw new Error(
          'The monitor connection changed while checking the browser.',
        );
      return snapshot.browsers.find((browser) => browser.id === id);
    },
    editPageExclusions(edit) {
      if (host !== undefined)
        return Promise.reject(
          new Error(
            'Managing blocked sites requires hosted Monitor in your browser.',
          ),
        );
      return accountSetting({
        path: pageExclusionsPath,
        schema: pageExclusionSettingsSchema,
        ...(edit === undefined
          ? {}
          : { edit: { generation: edit.generation, body: edit.policy } }),
        messages: {
          reconnect: 'Reconnect the monitor to manage page exclusions.',
          reload: 'Reopen Settings to load the current page exclusions.',
          changed:
            'The monitor connection changed. Reopen Settings to check page exclusions.',
        },
      });
    },
    readUsageAnalytics() {
      return accountSetting({
        path: usageAnalyticsPath,
        schema: usageAnalyticsSettingsSchema,
        messages: {
          reconnect: 'Reconnect the monitor to manage usage analytics.',
          reload: 'Reload Settings to check your usage analytics choice.',
          changed:
            'The monitor connection changed. Check your usage analytics choice.',
        },
      });
    },
    saveUsageAnalytics(edit) {
      return accountSetting({
        path: usageAnalyticsPath,
        schema: usageAnalyticsSettingsSchema,
        edit: { generation: edit.generation, body: { enabled: edit.enabled } },
        messages: {
          reconnect: 'Reconnect the monitor to manage usage analytics.',
          reload: 'Reload Settings to check your usage analytics choice.',
          changed:
            'The monitor connection changed. Check your usage analytics choice.',
        },
      });
    },
    async readConnectedApps(setup) {
      return connectedAppsSchema.parse(await readConnectedAppsRequest(setup));
    },
    async revokeConnectedApp(id) {
      if (host !== undefined)
        throw new Error(
          'Revoking AI app access requires hosted Monitor in your browser.',
        );
      z.object({ revoked: z.literal(true) }).parse(
        await json(revokeConnectedAppPath, { id }),
      );
    },
    async removeBrowser(edit) {
      if (host !== undefined)
        throw new Error(
          'Disconnecting a browser requires hosted Monitor in your browser.',
        );
      if (!ready || monitorViewer === undefined)
        throw new Error('Reconnect the monitor to remove a browser.');
      const revision = generation;
      const result = browserRemoveResultSchema.parse(
        await json(browserRemovePath, edit),
      );
      if (disposed || revision !== generation)
        throw new Error(
          'The monitor connection changed while removing the browser.',
        );
      // An earlier snapshot may still show the removed browser.
      generation++;
      return result;
    },
    async deleteChat(chat, createdRevision) {
      const revision = generation;
      const query = snapshotQuery();
      const snapshot = monitorSnapshotSchema.parse(
        await json(`/monitor/delete?${query.toString()}`, {
          chat,
          createdRevision,
        }),
      );
      if (disposed || revision !== generation)
        throw new Error(
          'The monitor changed during deletion. Deletion may have completed; refresh to inspect it.',
        );
      generation++;
      return snapshot;
    },
    dispose() {
      disposed = true;
      if (activeExpire === expireCurrent) activeExpire = undefined;
      connectionId++;
      ready = false;
      clearInterval(polling);
      host?.disposeMonitorApp();
      generation++;
      clearRetry();
      clearTimeout(timer);
      lifecycle.abort();
      closeSocket();
    },
  };
}
