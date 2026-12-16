// Monitor connection and account-wide observation state. Owns the cloud client,
// the loaded task pages and the visible error.
// React reads it through `subscribe`/`get`; nothing here knows about layout.
import { chatKeySchema } from '../../src/monitor/index.ts';
import type {
  BrowserRemove,
  CallPage,
  HistoryPage,
  MonitorBrowser,
  MonitorChat,
  MonitorSnapshot,
} from '../../src/monitor/index.ts';
import {
  createMonitorClient,
  type MonitorClient,
  type MonitorConnection,
  type MonitorEndReason,
} from './client.ts';
import { requestedChat } from './navigation.ts';

export interface MonitorState {
  readonly connection: MonitorConnection;
  /** `connection === 'online'`: requests can be sent. */
  readonly online: boolean;
  /** A sentence about the connection, for places that explain it in text. */
  readonly status: string;
  readonly snapshot: MonitorSnapshot | undefined;
  /** Whether `snapshot` was confirmed on the current online connection. */
  readonly snapshotFresh: boolean;
  readonly chats: ReadonlyMap<string, MonitorChat>;
  readonly older: string | null;
  readonly loadingOlder: boolean;
  readonly error: string | null;
  /** Ended pages clear visible account data and send no further requests. */
  readonly ended: MonitorEndReason | null;
  /** The URL-selected task is revalidated when account metadata changes. */
  readonly linked: {
    readonly state: 'loading' | 'waiting' | 'unavailable' | 'ready';
    readonly id: string;
  } | null;
}

export interface ConnectionPill {
  readonly tone: 'neutral' | 'on' | 'off' | 'warning' | 'danger';
  readonly text: string;
  /** One plain sentence explaining the pill. */
  readonly detail: string;
}

/** Live browser availability derived from the current Monitor connection and snapshot. */
export type BrowserAvailability =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'none' }
  | { readonly kind: 'offline'; readonly total: number }
  | {
      readonly kind: 'online';
      readonly online: number;
      readonly total: number;
    };

/** Classify whether an authorized Chrome profile is currently reachable. */
export function browserAvailability(
  state: Pick<MonitorState, 'connection' | 'snapshot' | 'snapshotFresh'>,
): BrowserAvailability {
  if (
    state.connection !== 'online' ||
    !state.snapshotFresh ||
    state.snapshot === undefined
  )
    return { kind: 'unknown' };
  const authorized = state.snapshot.browsers.filter(
    (browser) => browser.access.state !== 'removed',
  );
  if (authorized.length === 0) return { kind: 'none' };
  const online = authorized.filter((browser) => browser.online).length;
  if (online === 0) return { kind: 'offline', total: authorized.length };
  return { kind: 'online', online, total: authorized.length };
}

/** One pill for the page's connection and, once online, the account's browsers. */
export function connectionPill(
  state: Pick<MonitorState, 'connection' | 'snapshot' | 'snapshotFresh'>,
): ConnectionPill {
  if (state.connection === 'reconnecting')
    return {
      tone: 'warning',
      text: 'Reconnecting…',
      detail:
        'The connection to Ventrilo dropped. It reconnects on its own; tasks show what was last seen.',
    };
  if (state.connection === 'lost')
    return {
      tone: 'danger',
      text: 'Connection lost',
      detail:
        'This page stopped getting updates from Ventrilo. Reconnect to see the latest.',
    };
  const availability = browserAvailability(state);
  switch (availability.kind) {
    case 'unknown':
      return {
        tone: 'neutral',
        text: 'Connecting…',
        detail: 'Connecting to your Ventrilo account.',
      };
    case 'none':
      return {
        tone: 'off',
        text: 'No browsers online',
        detail: 'No browser is connected to your Ventrilo account yet.',
      };
    case 'offline':
      return {
        tone: 'off',
        text: 'No browsers online',
        detail:
          'None of your browsers with Ventrilo is open and connected right now.',
      };
    case 'online': {
      const { online, total } = availability;
      return {
        tone: 'on',
        text: `${String(online)} of ${String(total)} browser${total === 1 ? '' : 's'} online`,
        detail: `Browsers with Ventrilo open and connected to your account: ${String(online)} of ${String(total)}.`,
      };
    }
  }
}

export interface MonitorStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly get: () => MonitorState;
  readonly reconnect: () => void;
  readonly openLinked: () => Promise<void>;
  readonly archive: (chat: string, archived: boolean) => Promise<void>;
  readonly pin: (chat: string, pinned: boolean) => Promise<void>;
  readonly changeActivityControl: (
    edit: Parameters<MonitorClient['changeActivityControl']>[0],
  ) => Promise<void>;
  readonly renameBrowser: MonitorClient['renameBrowser'];
  readonly removeBrowser: MonitorClient['removeBrowser'];
  readonly checkBrowserRemoved: (edit: BrowserRemove) => Promise<boolean>;
  readonly readBrowser: MonitorClient['readBrowser'];
  readonly editPageExclusions: MonitorClient['editPageExclusions'];
  readonly readUsageAnalytics: MonitorClient['readUsageAnalytics'];
  readonly saveUsageAnalytics: MonitorClient['saveUsageAnalytics'];
  readonly readConnectedApps: MonitorClient['readConnectedApps'];
  readonly revokeConnectedApp: MonitorClient['revokeConnectedApp'];
  readonly deleteChat: (chat: string, createdRevision: number) => Promise<void>;
  readonly browserFiles: MonitorClient['browserFiles'];
  readonly linkChat: (chat: string, url: string | null) => Promise<void>;
  readonly loadOlder: () => void;
  readonly deleteBrowserData: () => Promise<void>;
  readonly calls: (chat: string, before?: string) => Promise<CallPage>;
  readonly history: (chat: string, before?: string) => Promise<HistoryPage>;
  readonly refresh: () => void;
  readonly dismissError: () => void;
  readonly dispose: () => void;
}

export function createMonitorStore(
  createClient: typeof createMonitorClient = createMonitorClient,
): MonitorStore {
  let state: MonitorState = {
    connection: 'connecting',
    online: false,
    status: 'Connecting to your monitor…',
    snapshot: undefined,
    snapshotFresh: false,
    chats: new Map(),
    older: null,
    loadingOlder: false,
    error: null,
    ended: null,
    linked: null,
  };
  let closed = false;
  let scope = 0;
  let taskScope = 0;
  let linkScope = 0;
  const listeners = new Set<() => void>();

  function set(next: Partial<MonitorState>): void {
    if (closed) return;
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  }
  function fail(cause: unknown): void {
    set({
      error:
        cause instanceof Error ? cause.message : 'The monitor request failed.',
    });
  }
  const client = createClient({
    snapshot(value) {
      apply(value, undefined, true);
    },
    status(connection, message) {
      const online = connection === 'online';
      if (!online) {
        scope++;
        taskScope++;
      }
      const linked =
        !online && state.linked?.state === 'loading'
          ? { state: 'waiting' as const, id: state.linked.id }
          : state.linked;
      set({
        connection,
        online,
        status: message,
        loadingOlder: false,
        linked,
        ...(online ? {} : { snapshotFresh: false }),
      });
    },
    error: fail,
    ended: finish,
  });

  function apply(
    value: MonitorSnapshot,
    deleted?: string,
    fresh = false,
  ): boolean {
    if (closed) return false;
    if (
      state.snapshot !== undefined &&
      value.tasksEpoch < state.snapshot.tasksEpoch
    )
      return false;
    const first = state.snapshot === undefined;
    const overlap = value.chats.some((chat) => state.chats.has(chat.id));
    const tasksChanged =
      state.snapshot !== undefined &&
      state.snapshot.tasksEpoch !== value.tasksEpoch;
    if (tasksChanged) {
      scope++;
      taskScope++;
    }
    // An explicit fragment can select a task outside this snapshot.
    const requested = requestedChat();
    const retained =
      tasksChanged &&
      requested !== null &&
      requested !== deleted &&
      !value.chats.some((chat) => chat.id === requested)
        ? state.chats.get(requested)
        : undefined;
    const chats = tasksChanged
      ? new Map<string, MonitorChat>()
      : new Map(state.chats);
    if (retained !== undefined) chats.set(retained.id, retained);
    for (const chat of value.chats) chats.set(chat.id, chat);
    set({
      snapshot: value,
      ...(fresh && state.online ? { snapshotFresh: true } : {}),
      chats,
      older: first || tasksChanged || !overlap ? value.before : state.older,
      ...(tasksChanged ? { loadingOlder: false, error: null } : {}),
      ...(tasksChanged
        ? {
            linked:
              retained === undefined
                ? null
                : { state: 'loading' as const, id: retained.id },
          }
        : {}),
    });
    if (
      requested !== deleted &&
      (first || tasksChanged || state.linked?.state === 'waiting')
    )
      void openLinked();
    return true;
  }

  function withoutUnvalidated(id: string): ReadonlyMap<string, MonitorChat> {
    if (state.snapshot?.chats.some((chat) => chat.id === id))
      return state.chats;
    const chats = new Map(state.chats);
    chats.delete(id);
    return chats;
  }

  async function openLinked(): Promise<void> {
    const selection = ++linkScope;
    const requested = requestedChat();
    const previous = state.linked;
    if (
      previous !== null &&
      previous.state !== 'ready' &&
      previous.id !== requested
    ) {
      set({ chats: withoutUnvalidated(previous.id) });
    }
    if (requested === null) {
      set({ linked: null });
      return;
    }
    const id = chatKeySchema.safeParse(requested);
    if (!id.success) {
      set({ linked: null });
      fail(new Error('This monitor link has an invalid task ID.'));
      return;
    }
    const canonical = state.snapshot?.chats.find((chat) => chat.id === id.data);
    const revalidating =
      state.linked?.id === id.data && state.linked.state !== 'ready';
    if (
      canonical !== undefined ||
      (state.chats.has(id.data) && !revalidating)
    ) {
      set({ linked: { state: 'ready', id: id.data } });
      return;
    }
    if (!state.online) {
      set({ linked: { state: 'waiting', id: id.data } });
      return;
    }
    const revision = scope;
    set({ linked: { state: 'loading', id: id.data } });
    try {
      const detail = await client.chat(id.data);
      if (closed || revision !== scope || selection !== linkScope) return;
      if (requestedChat() !== id.data) {
        set({ chats: withoutUnvalidated(id.data), linked: null });
        return;
      }
      if (detail.tasksEpoch !== state.snapshot?.tasksEpoch) {
        set({ linked: { state: 'unavailable', id: id.data } });
        fail(
          new Error(
            'This activity changed while loading. Reload it to see the latest version.',
          ),
        );
        client.refresh();
        return;
      }
      const chat =
        state.snapshot.chats.find((chat) => chat.id === id.data) ?? detail.chat;
      set({
        chats: new Map(state.chats).set(chat.id, chat),
        linked: { state: 'ready', id: chat.id },
      });
    } catch (cause) {
      if (!closed && revision === scope && selection === linkScope) {
        if (requestedChat() !== id.data) {
          set({ chats: withoutUnvalidated(id.data), linked: null });
          return;
        }
        const canonical = state.snapshot?.chats.find(
          (chat) => chat.id === id.data,
        );
        if (canonical !== undefined) {
          set({ linked: { state: 'ready', id: id.data } });
          fail(
            new Error(
              'The activity detail refresh failed. Showing the latest monitor snapshot.',
              { cause },
            ),
          );
          return;
        }
        const chats = new Map(state.chats);
        chats.delete(id.data);
        set({ chats, linked: { state: 'unavailable', id: id.data } });
        fail(cause);
      }
    }
  }

  async function archive(chat: string, archived: boolean): Promise<void> {
    if (closed || !state.online)
      throw new Error('Reconnect the monitor before archiving a task.');
    const revision = taskScope;
    await client.visibility(chat, archived);
    client.refresh();
    if (taskScope !== revision) return;
    const current = state.chats.get(chat);
    if (current !== undefined)
      set({
        chats: new Map(state.chats).set(chat, { ...current, hidden: archived }),
      });
  }

  async function pin(chat: string, pinned: boolean): Promise<void> {
    if (closed || !state.online)
      throw new Error('Reconnect the monitor before pinning a task.');
    const revision = taskScope;
    await client.pin(chat, pinned);
    client.refresh();
    if (taskScope !== revision) return;
    const current = state.chats.get(chat);
    if (current !== undefined)
      set({ chats: new Map(state.chats).set(chat, { ...current, pinned }) });
  }

  const renameBrowser: MonitorStore['renameBrowser'] = async (edit) => {
    if (closed || !state.online)
      throw new Error('Reconnect the monitor before saving a browser name.');
    try {
      const result = await client.renameBrowser(edit);
      const snapshot = state.snapshot;
      if (snapshot === undefined || result.status === 'missing') return result;
      const naming = result.browser.naming;
      if (result.browser.id !== edit.browser)
        throw new Error(
          'The monitor returned a different browser name record.',
        );
      const current = snapshot.browsers.find(
        (browser) => browser.id === edit.browser,
      );
      if (current?.naming.revision === edit.revision) {
        // The edit response owns its name revision. Presence comes from the
        // latest snapshot, including when the target disconnected mid-save.
        set({
          snapshot: {
            ...snapshot,
            browsers: snapshot.browsers.map((browser) =>
              browser.id === edit.browser ? { ...browser, naming } : browser,
            ),
          },
        });
      }
      return result;
    } finally {
      client.refresh();
    }
  };

  function showBrowserRemoved(
    edit: BrowserRemove,
    access: MonitorBrowser['access'] | null = {
      state: 'removed',
      revision: edit.revision,
    },
  ): void {
    const snapshot = state.snapshot;
    if (snapshot === undefined) return;
    set({
      snapshot: {
        ...snapshot,
        browsers: snapshot.browsers.flatMap((browser) => {
          if (
            browser.id !== edit.browser ||
            browser.access.revision !== edit.revision
          )
            return [browser];
          return access === null ? [] : [{ ...browser, online: false, access }];
        }),
      },
    });
  }

  const removeBrowser: MonitorStore['removeBrowser'] = async (edit) => {
    if (closed || !state.online)
      throw new Error('Reconnect the monitor before removing a browser.');
    try {
      const result = await client.removeBrowser(edit);
      if (result.status === 'removed') showBrowserRemoved(edit);
      return result;
    } finally {
      client.refresh();
    }
  };

  async function checkBrowserRemoved(edit: BrowserRemove): Promise<boolean> {
    const current = await client.readBrowser(edit.browser);
    if (current !== undefined && current.access.state !== 'removed')
      return false;
    showBrowserRemoved(edit, current?.access ?? null);
    return true;
  }

  async function deleteChat(
    chat: string,
    createdRevision: number,
  ): Promise<void> {
    if (closed || !state.online || state.snapshot === undefined)
      throw new Error('Connect and load the monitor before deleting a task.');
    const snapshot = await client.deleteChat(chat, createdRevision);
    if (apply(snapshot, chat)) client.refresh();
    if (!state.chats.has(chat) && state.linked?.id === chat)
      set({ linked: null, error: null });
  }

  async function linkChat(chat: string, url: string | null): Promise<void> {
    if (closed || !state.online)
      throw new Error('Reconnect the monitor before linking a chat.');
    const revision = taskScope;
    await client.linkChat(chat, url);
    client.refresh();
    if (taskScope !== revision) return;
    const current = state.chats.get(chat);
    if (current !== undefined)
      set({
        chats: new Map(state.chats).set(chat, { ...current, chat_url: url }),
      });
  }

  async function changeActivityControl(
    edit: Parameters<MonitorClient['changeActivityControl']>[0],
  ): Promise<void> {
    if (closed || !state.online || state.snapshot === undefined)
      throw new Error(
        'Connect and load the monitor before changing this task.',
      );
    try {
      apply(await client.changeActivityControl(edit));
    } finally {
      client.refresh();
    }
  }

  function loadOlder(): void {
    const cursor = state.older;
    if (cursor === null || state.loadingOlder) return;
    const revision = scope;
    set({ loadingOlder: true });
    void client
      .older(cursor)
      .then((page) => {
        if (closed || scope !== revision) return;
        if (page.tasksEpoch !== state.snapshot?.tasksEpoch) {
          client.refresh();
          return;
        }
        const chats = new Map(state.chats);
        for (const chat of page.chats)
          if (!chats.has(chat.id)) chats.set(chat.id, chat);
        set({ chats, older: page.before });
      })
      .catch((cause: unknown) => {
        if (scope === revision) fail(cause);
      })
      .finally(() => {
        if (scope === revision) set({ loadingOlder: false });
      });
  }

  async function deleteBrowserData(): Promise<void> {
    if (closed || !state.online)
      throw new Error('Reconnect the monitor before deleting your data.');
    await client.deleteBrowserData();
    finish('deleted');
  }

  function finish(reason: MonitorEndReason): void {
    if (closed) return;
    set({
      ended: reason,
      connection: 'lost',
      online: false,
      status: {
        deleted: 'Your browser data was deleted.',
        expired: 'This monitor session ended.',
      }[reason],
      snapshot: undefined,
      snapshotFresh: false,
      chats: new Map(),
      older: null,
      loadingOlder: false,
      error: null,
      linked: null,
    });
    closed = true;
    scope++;
    taskScope++;
    client.dispose();
  }

  client.connect();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get: () => state,
    reconnect: client.connect,
    openLinked,
    archive,
    pin,
    changeActivityControl,
    renameBrowser,
    removeBrowser,
    checkBrowserRemoved,
    readBrowser: client.readBrowser,
    editPageExclusions: client.editPageExclusions,
    readUsageAnalytics: client.readUsageAnalytics,
    saveUsageAnalytics: client.saveUsageAnalytics,
    readConnectedApps: client.readConnectedApps,
    revokeConnectedApp: client.revokeConnectedApp,
    deleteChat,
    browserFiles: client.browserFiles,
    linkChat,
    loadOlder,
    deleteBrowserData,
    history: client.history,
    calls: client.calls,
    refresh: client.refresh,
    dismissError() {
      set({ error: null });
    },
    dispose() {
      closed = true;
      scope++;
      taskScope++;
      listeners.clear();
      client.dispose();
    },
  };
}
