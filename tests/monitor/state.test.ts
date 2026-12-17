import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { it, type TestContext } from 'node:test';
import {
  createMonitorClient,
  type MonitorClient,
} from '../../extension/agents/client.ts';
import {
  browserAvailability,
  connectionPill,
  createMonitorStore,
} from '../../extension/agents/state.ts';
import type {
  BrowserRenameResult,
  BrowserRemoveResult,
  MonitorBrowser,
  MonitorChat,
  MonitorChatDetail,
  MonitorSnapshot,
} from '../../src/monitor/index.ts';

const task = 'a'.repeat(32);
const other = 'b'.repeat(32);
const linked = 'c'.repeat(32);
const accountGeneration = '5acd0eb4-f393-45c4-891c-afc8da10c126';

function unexpectedNotification(): never {
  throw new Error('This request must not emit connection notifications.');
}

function chat(id: string, hidden = false): MonitorChat {
  return {
    id,
    task: 'Browser task',
    report: null,
    agent: null,
    host: null,
    chat_url: null,
    firstAt: 1,
    lastAt: 2,
    hidden,
    pinned: false,
    createdRevision: 0,
    activity: null,
    latestImage: null,
    issue: null,
  };
}

function snapshot(
  revision: number,
  chats: MonitorChat[] = [],
  before: string | null = null,
): MonitorSnapshot {
  return {
    generation: accountGeneration,
    tasksEpoch: revision,
    chats,
    before,
    browsers: [],
    usage: { chats: chats.length, images: 0, bytes: 0 },
  };
}

function location(context: TestContext, query = ''): void {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { href: `https://monitor.test/monitor/${query}` },
  });
  context.after(() => {
    if (prior === undefined) Reflect.deleteProperty(globalThis, 'location');
    else Object.defineProperty(globalThis, 'location', prior);
  });
}

function fixture(context: TestContext, query = '') {
  location(context, query);
  const older = Promise.withResolvers<MonitorSnapshot>();
  const detail = Promise.withResolvers<MonitorChatDetail>();
  const revalidated = Promise.withResolvers<MonitorChatDetail>();
  let detailRequests = 0;
  const visibility = Promise.withResolvers<undefined>();
  const pin = Promise.withResolvers<undefined>();
  const control = Promise.withResolvers<MonitorSnapshot>();
  const rename = Promise.withResolvers<BrowserRenameResult>();
  const remove = Promise.withResolvers<BrowserRemoveResult>();
  const browser = Promise.withResolvers<MonitorBrowser | undefined>();
  const deletion = Promise.withResolvers<MonitorSnapshot>();
  const accountDeletion = Promise.withResolvers<undefined>();
  const calls: string[] = [];
  const client: MonitorClient = {
    connect() {
      calls.push('connect');
    },
    chat: () => {
      calls.push('chat');
      return ++detailRequests === 1 ? detail.promise : revalidated.promise;
    },
    calls: () => Promise.resolve({ calls: [], before: null }),
    history: () => Promise.resolve({ entries: [], before: null }),
    older: () => older.promise,
    browserFiles: () => Promise.resolve(null),
    visibility: () => visibility.promise,
    linkChat: () => Promise.resolve(),
    pin: () => pin.promise,
    changeActivityControl: () => control.promise,
    renameBrowser: () => rename.promise,
    removeBrowser: () => remove.promise,
    readBrowser: () => browser.promise,
    editPageExclusions: () => Promise.reject(new Error('Unexpected edit.')),
    readUsageAnalytics: () => Promise.reject(new Error('Unexpected read.')),
    saveUsageAnalytics: () => Promise.reject(new Error('Unexpected save.')),
    readConnectedApps: () => Promise.resolve({ apps: [] }),
    revokeConnectedApp: () =>
      Promise.reject(new Error('Unexpected revocation.')),
    deleteChat: () => deletion.promise,
    deleteBrowserData: () => accountDeletion.promise,
    refresh() {
      calls.push('refresh');
    },
    dispose() {
      calls.push('dispose');
    },
  };
  const connected: Parameters<typeof createMonitorClient>[0][] = [];
  const store = createMonitorStore((callbacks) => {
    connected.push(callbacks);
    return client;
  });
  context.after(store.dispose);
  const callbacks = connected[0];
  assert.ok(callbacks);
  callbacks.status('online', 'Monitor connected');
  return {
    store,
    callbacks,
    older,
    detail,
    revalidated,
    visibility,
    pin,
    control,
    rename,
    remove,
    browser,
    deletion,
    accountDeletion,
    calls,
  };
}

void it('keeps the same task working after a delayed Stop response', async (context) => {
  const f = fixture(context);
  const initial: MonitorChat = {
    ...chat(task),
    control: { state: 'working', revision: 0 },
  };
  const stopped: MonitorChat = {
    ...initial,
    report: { state: 'stopped' },
    control: { state: 'stopped', revision: 0 },
  };
  f.callbacks.snapshot(snapshot(1, [initial]));
  const stop = f.store.changeActivityControl({
    chat: task,
    createdRevision: initial.createdRevision,
    action: 'stop',
  });
  f.callbacks.snapshot(snapshot(2, [stopped]));
  assert.deepEqual(f.store.get().chats.get(task), stopped);
  const continued: MonitorChat = {
    ...initial,
    lastAt: stopped.lastAt + 1,
    report: { state: 'working' },
  };
  f.callbacks.snapshot(snapshot(3, [continued]));
  f.control.resolve(snapshot(2, [stopped]));
  await stop;
  assert.deepEqual([...f.store.get().chats.values()], [continued]);
  assert.ok(f.calls.includes('refresh'));
});

void it('keeps newer browser naming and presence when an older save response arrives', async (context) => {
  const f = fixture(context);
  const before: MonitorBrowser = {
    id: crypto.randomUUID(),
    online: true,
    lastSeen: 1,
    version: '0.83.0',
    naming: { nickname: null, platform: 'mac', revision: crypto.randomUUID() },
    access: { state: 'authorized', revision: crypto.randomUUID() },
  };
  assert.ok(before.naming);
  f.callbacks.snapshot({ ...snapshot(1), browsers: [before] });
  const save = f.store.renameBrowser({
    browser: before.id,
    revision: before.naming.revision,
    nickname: 'Work Chrome',
  });
  const current: MonitorBrowser = {
    ...before,
    lastSeen: 2,
    online: false,
    naming: {
      ...before.naming,
      nickname: 'Research Chrome',
      revision: crypto.randomUUID(),
    },
  };
  f.callbacks.snapshot({ ...snapshot(1), browsers: [current] });
  f.rename.resolve({
    status: 'saved',
    browser: {
      ...before,
      naming: {
        ...before.naming,
        nickname: 'Work Chrome',
        revision: crypto.randomUUID(),
      },
    },
  });
  await save;
  assert.deepEqual(f.store.get().snapshot?.browsers, [current]);
  assert.ok(f.calls.includes('refresh'));
});

void it('keeps the affected browser’s history label and the other browser online after removal', async (context) => {
  const f = fixture(context);
  const revision = crypto.randomUUID();
  const laptop: MonitorBrowser = {
    id: crypto.randomUUID(),
    online: false,
    lastSeen: 1,
    version: '0.83.0',
    naming: { nickname: 'Work laptop', platform: 'mac', revision },
    access: { state: 'authorized', revision },
  };
  const desktop: MonitorBrowser = {
    ...laptop,
    id: crypto.randomUUID(),
    online: true,
  };
  f.callbacks.snapshot({ ...snapshot(1), browsers: [laptop, desktop] });
  const removing = f.store.removeBrowser({ browser: laptop.id, revision });
  f.remove.resolve({ status: 'removed' });
  assert.deepEqual(await removing, { status: 'removed' });
  assert.deepEqual(f.store.get().snapshot?.browsers, [
    { ...laptop, access: { state: 'removed', revision } },
    desktop,
  ]);
});

void it('preserves a new browser grant when a removal acknowledgement arrives late', async (context) => {
  const f = fixture(context);
  const revision = crypto.randomUUID();
  const initial: MonitorBrowser = {
    id: crypto.randomUUID(),
    version: '0.83.0',
    online: true,
    lastSeen: 1,
    naming: { nickname: null, platform: 'mac', revision },
    access: { state: 'authorized', revision },
  };
  f.callbacks.snapshot({ ...snapshot(1), browsers: [initial] });
  const removing = f.store.removeBrowser({ browser: initial.id, revision });
  const next: MonitorBrowser = {
    ...initial,
    access: { state: 'authorized', revision: crypto.randomUUID() },
  };
  f.callbacks.snapshot({ ...snapshot(1), browsers: [next] });
  f.remove.resolve({ status: 'removed' });
  assert.deepEqual(await removing, { status: 'removed' });
  assert.deepEqual(f.store.get().snapshot?.browsers, [next]);
});

void it('preserves the confirmed removal reason across an intervening rename', async (context) => {
  const f = fixture(context);
  const revision = crypto.randomUUID();
  const initial: MonitorBrowser = {
    id: crypto.randomUUID(),
    version: '0.83.0',
    online: true,
    lastSeen: 1,
    naming: { nickname: null, platform: 'mac', revision },
    access: { state: 'authorized', revision },
  };
  f.callbacks.snapshot({ ...snapshot(1), browsers: [initial] });
  const checking = f.store.checkBrowserRemoved({
    browser: initial.id,
    revision,
  });
  const renamed: MonitorBrowser = {
    ...initial,
    naming: {
      ...initial.naming,
      nickname: 'Work laptop',
      revision: crypto.randomUUID(),
    },
  };
  f.callbacks.snapshot({ ...snapshot(1), browsers: [renamed] });
  const removed: MonitorBrowser = {
    ...initial,
    online: false,
    access: {
      state: 'removed',
      revision: crypto.randomUUID(),
      removalReason: 'uninstall-reported',
    },
  };
  f.browser.resolve(removed);
  assert.equal(await checking, true);
  assert.deepEqual(f.store.get().snapshot?.browsers, [
    { ...removed, naming: renamed.naming },
  ]);
});

void it('forgets an absent browser row without claiming a known removal', async (context) => {
  const f = fixture(context);
  const revision = crypto.randomUUID();
  const browser: MonitorBrowser = {
    id: crypto.randomUUID(),
    online: false,
    lastSeen: 1,
    version: '0.83.0',
    naming: { nickname: null, platform: 'mac', revision },
    access: { state: 'authorized', revision },
  };
  const other = { ...browser, id: crypto.randomUUID() };
  f.callbacks.snapshot({ ...snapshot(1), browsers: [browser, other] });
  const checking = f.store.checkBrowserRemoved({
    browser: browser.id,
    revision,
  });
  f.browser.resolve(undefined);
  assert.equal(await checking, true);
  assert.deepEqual(f.store.get().snapshot?.browsers, [other]);
});

void it('target deletion fences stale pages, details, snapshots and mutations without clearing unrelated images', async (context) => {
  const f = fixture(context, `#chat=${linked}`);
  f.callbacks.snapshot(snapshot(1, [chat(task)], 'older'));
  f.store.loadOlder();
  const pinning = f.store.pin(task, true);
  const deleting = f.store.deleteChat(task, 0);
  f.deletion.resolve({ ...snapshot(1, [chat(other)]), tasksEpoch: 2 });
  await deleting;
  f.detail.resolve({ chat: chat(linked), tasksEpoch: 1 });
  f.older.resolve(snapshot(1, [chat(task)]));
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  f.pin.resolve(undefined);
  await pinning;
  await setImmediate();
  assert.deepEqual([...f.store.get().chats.keys()], [other]);
  assert.deepEqual(f.store.get().linked, { state: 'loading', id: linked });
  assert.equal(f.store.get().loadingOlder, false);
  f.revalidated.resolve({
    chat: chat(linked, true),

    tasksEpoch: 2,
  });
  await setImmediate();
  assert.equal(f.store.get().linked?.state, 'ready');
  assert.equal(f.store.get().chats.get(linked)?.hidden, true);
  assert.equal(f.store.get().snapshot?.tasksEpoch, 2);
});

void it('viewing an archived deep link preserves archive state and only explicit unarchive changes it', async (context) => {
  const f = fixture(context, `#chat=${linked}`);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  f.detail.resolve({
    chat: chat(linked, true),

    tasksEpoch: 1,
  });
  await setImmediate();
  assert.equal(f.store.get().linked?.id, linked);
  assert.equal(f.store.get().chats.get(linked)?.hidden, true);
  const unarchiving = f.store.archive(linked, false);
  f.visibility.resolve(undefined);
  await unarchiving;
  assert.equal(f.store.get().chats.get(linked)?.hidden, false);
});

void it('pin, archive and delete failures retain the last canonical task', async (context) => {
  const f = fixture(context);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  const pinning = f.store.pin(task, true);
  f.pin.reject(new Error('Pin failed'));
  await assert.rejects(pinning, /Pin failed/);
  const archiving = f.store.archive(task, true);
  f.visibility.reject(new Error('Archive failed'));
  await assert.rejects(archiving, /Archive failed/);
  const deleting = f.store.deleteChat(task, 0);
  f.deletion.reject(new Error('Delete failed'));
  await assert.rejects(deleting, /Delete failed/);
  assert.equal(f.store.get().chats.get(task)?.pinned, false);
  assert.equal(f.store.get().chats.get(task)?.hidden, false);
  assert.equal(f.store.get().chats.size, 1);
});

void it('a new metadata revision evicts task links loaded from an older page', async (context) => {
  const f = fixture(context);
  const older = { ...chat(linked), chat_url: 'https://example.test/chat' };
  f.callbacks.snapshot(snapshot(1, [chat(task)], 'older'));
  f.store.loadOlder();
  f.older.resolve(snapshot(1, [older]));
  await setImmediate();
  assert.equal(f.store.get().chats.get(linked)?.chat_url, older.chat_url);
  f.callbacks.snapshot(snapshot(2, [chat(task)], 'older'));
  assert.equal(f.store.get().chats.has(linked), false);
});

void it('a metadata revision refreshes a surviving already-open older deep link', async (context) => {
  const f = fixture(context, `#chat=${linked}`);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  f.detail.resolve({ chat: chat(linked), tasksEpoch: 1 });
  await setImmediate();
  assert.equal(f.store.get().linked?.state, 'ready');
  f.callbacks.snapshot({ ...snapshot(1, [chat(task)]), tasksEpoch: 2 });
  assert.deepEqual(f.store.get().linked, { state: 'loading', id: linked });
  f.revalidated.resolve({
    chat: { ...chat(linked), pinned: true },

    tasksEpoch: 2,
  });
  await setImmediate();
  assert.equal(f.store.get().linked?.state, 'ready');
  assert.equal(f.store.get().chats.get(linked)?.pinned, true);
});

void it('deleting the URL-selected task does not reload its erased detail', async (context) => {
  const f = fixture(context, `#chat=${task}`);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  const deleting = f.store.deleteChat(task, 0);
  f.deletion.resolve({ ...snapshot(1, [chat(other)]), tasksEpoch: 2 });
  await deleting;
  assert.equal(f.store.get().linked, null);
  assert.equal(f.calls.includes('chat'), false);
  assert.equal(f.store.get().chats.has(task), false);
});

void it('a pending deep link cannot override newer URL navigation', async (context) => {
  const f = fixture(context, `#chat=${linked}`);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { href: 'https://monitor.test/monitor/' },
  });
  f.detail.resolve({ chat: chat(linked), tasksEpoch: 1 });
  await setImmediate();
  assert.equal(f.store.get().linked, null);
  assert.equal(f.store.get().chats.has(linked), false);
});

void it('history Forward revalidates an older task evicted by an unrelated metadata edit on the grid', async (context) => {
  const f = fixture(context, `#chat=${linked}`);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  f.detail.resolve({ chat: chat(linked), tasksEpoch: 1 });
  await setImmediate();
  assert.equal(f.store.get().chats.has(linked), true);
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { href: 'https://monitor.test/monitor/' },
  });
  await f.store.openLinked();
  f.callbacks.snapshot({ ...snapshot(1, [chat(task)]), tasksEpoch: 2 });
  assert.equal(f.store.get().chats.has(linked), false);
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { href: `https://monitor.test/monitor/#chat=${linked}` },
  });
  const reopening = f.store.openLinked();
  assert.deepEqual(f.store.get().linked, { state: 'loading', id: linked });
  f.revalidated.resolve({
    chat: chat(linked, true),

    tasksEpoch: 2,
  });
  await reopening;
  assert.equal(f.store.get().linked?.state, 'ready');
  assert.equal(f.store.get().chats.get(linked)?.hidden, true);
});

void it('Back cancels the pending linked selection immediately while retaining ordinary cards', async (context) => {
  const f = fixture(context, `#chat=${linked}`);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { href: 'https://monitor.test/monitor/' },
  });
  await f.store.openLinked();
  assert.equal(f.store.get().linked, null);
  f.detail.resolve({ chat: chat(linked), tasksEpoch: 1 });
  await setImmediate();
  assert.equal(f.store.get().linked, null);
  assert.deepEqual([...f.store.get().chats.keys()], [task]);
});

void it('successful metadata edits still refresh after a newer task revision fences their local update', async (context) => {
  const f = fixture(context);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  const pinning = f.store.pin(task, true);
  const archiving = f.store.archive(task, true);
  const linking = f.store.linkChat(task, 'https://example.test/chat');
  f.callbacks.snapshot({ ...snapshot(1, [chat(task)]), tasksEpoch: 2 });
  const before = f.calls.filter((call) => call === 'refresh').length;
  f.pin.resolve(undefined);
  f.visibility.resolve(undefined);
  await Promise.all([pinning, archiving, linking]);
  assert.equal(f.calls.filter((call) => call === 'refresh').length, before + 3);
  assert.equal(f.store.get().chats.get(task)?.pinned, false);
  assert.equal(f.store.get().chats.get(task)?.hidden, false);
  assert.equal(f.store.get().chats.get(task)?.chat_url, null);
});

void it('reconnect resumes a pending older URL selection even when metadata revisions are unchanged', async (context) => {
  const f = fixture(context, `#chat=${linked}`);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  f.callbacks.status('reconnecting', 'Disconnected');
  assert.equal(f.store.get().connection, 'reconnecting');
  assert.equal(f.store.get().online, false);
  assert.deepEqual(f.store.get().linked, { state: 'waiting', id: linked });
  f.detail.resolve({ chat: chat(linked), tasksEpoch: 1 });
  await setImmediate();
  assert.equal(f.store.get().chats.has(linked), false);
  f.callbacks.status('online', 'Connected');
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  assert.deepEqual(f.store.get().linked, { state: 'loading', id: linked });
  f.revalidated.resolve({ chat: chat(linked), tasksEpoch: 1 });
  await setImmediate();
  assert.equal(f.store.get().linked?.state, 'ready');
});

void it('offline URL navigation waits explicitly and can be canceled without a detail request', async (context) => {
  const f = fixture(context);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  f.callbacks.status('reconnecting', 'Disconnected');
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { href: `https://monitor.test/monitor/#chat=${linked}` },
  });
  await f.store.openLinked();
  assert.deepEqual(f.store.get().linked, { state: 'waiting', id: linked });
  assert.equal(f.calls.includes('chat'), false);
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { href: 'https://monitor.test/monitor/' },
  });
  await f.store.openLinked();
  assert.equal(f.store.get().linked, null);
});

void it('a detail ahead of the snapshot preserves its URL selection until the fresh snapshot revalidates it', async (context) => {
  const f = fixture(context, `#chat=${linked}`);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  f.detail.resolve({ chat: chat(linked), tasksEpoch: 2 });
  await setImmediate();
  assert.deepEqual(f.store.get().linked, { state: 'unavailable', id: linked });
  assert.match(f.store.get().error ?? '', /activity changed/);
  f.callbacks.snapshot({ ...snapshot(1, [chat(task)]), tasksEpoch: 2 });
  f.revalidated.resolve({ chat: chat(linked), tasksEpoch: 2 });
  await setImmediate();
  assert.equal(f.store.get().linked?.state, 'ready');
  assert.equal(f.store.get().error, null);
});

void it('task detail 404 is an explicit plain-language absence and the URL can be retried', async (context) => {
  context.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(
      new Response('Chat not found in this account.', { status: 404 }),
    ),
  );
  const client = createMonitorClient({
    snapshot: unexpectedNotification,
    status: unexpectedNotification,
    error: unexpectedNotification,
    ended: unexpectedNotification,
  });
  context.after(client.dispose);
  await assert.rejects(client.chat(linked), {
    message:
      'This activity is no longer in the monitor. It may have been deleted.',
  });
  const f = fixture(context, `#chat=${linked}`);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  f.detail.reject(
    new Error(
      'This activity is no longer in the monitor. It may have been deleted.',
    ),
  );
  await setImmediate();
  assert.deepEqual(f.store.get().linked, { state: 'unavailable', id: linked });
});

void it('a selected older activity stays mounted while a metadata edit revalidates it', async (context) => {
  const f = fixture(context, `#chat=${linked}`);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  const original = chat(linked, true);
  f.detail.resolve({ chat: original, tasksEpoch: 1 });
  await setImmediate();
  f.callbacks.snapshot({ ...snapshot(1, [chat(task)]), tasksEpoch: 2 });
  assert.equal(f.store.get().chats.get(linked), original);
  assert.deepEqual(f.store.get().linked, { state: 'loading', id: linked });
  const updated = { ...original, hidden: false, pinned: true };
  f.revalidated.resolve({ chat: updated, tasksEpoch: 2 });
  await setImmediate();
  assert.equal(f.store.get().chats.get(linked), updated);
  assert.equal(f.store.get().linked?.state, 'ready');
  assert.equal(f.store.get().chats.get(linked)?.createdRevision, 0);
});

void it('leaving an older activity during revalidation discards its unvalidated cached metadata', async (context) => {
  const f = fixture(context, `#chat=${linked}`);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  f.detail.resolve({ chat: chat(linked), tasksEpoch: 1 });
  await setImmediate();
  f.callbacks.snapshot({ ...snapshot(1, [chat(task)]), tasksEpoch: 2 });
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { href: 'https://monitor.test/monitor/' },
  });
  await f.store.openLinked();
  assert.equal(f.store.get().chats.has(linked), false);
  f.revalidated.resolve({ chat: chat(linked), tasksEpoch: 2 });
  await setImmediate();
  assert.equal(f.store.get().chats.has(linked), false);
  assert.equal(f.store.get().linked, null);
});

void it('a deleted older selection becomes unavailable after revalidation instead of retaining its old card', async (context) => {
  const f = fixture(context, `#chat=${linked}`);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  f.detail.resolve({ chat: chat(linked), tasksEpoch: 1 });
  await setImmediate();
  f.callbacks.snapshot({ ...snapshot(1, [chat(task)]), tasksEpoch: 2 });
  f.revalidated.reject(new Error('This activity is no longer in the monitor.'));
  await setImmediate();
  assert.equal(f.store.get().chats.has(linked), false);
  assert.equal(f.store.get().linked?.state, 'unavailable');
});

void it('a newer canonical snapshot remains usable when an older detail request fails', async (context) => {
  const f = fixture(context, `#chat=${linked}`);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  const current = { ...chat(linked), lastAt: 10 };
  f.callbacks.snapshot(snapshot(1, [chat(task), current]));
  f.detail.reject(new Error('An older detail request failed'));
  await setImmediate();
  assert.equal(f.store.get().chats.get(linked), current);
  assert.equal(f.store.get().linked?.state, 'ready');
  assert.match(
    f.store.get().error ?? '',
    /Showing the latest monitor snapshot/,
  );
});

void it('a retained older view survives a detail one revision ahead until its canonical snapshot arrives', async (context) => {
  const f = fixture(context, `#chat=${linked}`);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  const original = chat(linked);
  f.detail.resolve({ chat: original, tasksEpoch: 1 });
  await setImmediate();
  f.callbacks.snapshot({ ...snapshot(1, [chat(task)]), tasksEpoch: 2 });
  const newest = { ...original, pinned: true };
  f.revalidated.resolve({ chat: newest, tasksEpoch: 3 });
  await setImmediate();
  assert.equal(f.store.get().chats.get(linked), original);
  assert.equal(f.store.get().linked?.state, 'unavailable');
  f.callbacks.snapshot({ ...snapshot(1, [chat(task)]), tasksEpoch: 3 });
  assert.equal(f.store.get().chats.get(linked), original);
  await setImmediate();
  assert.equal(f.store.get().chats.get(linked), newest);
  assert.equal(f.store.get().linked?.state, 'ready');
});

for (const outcome of ['fulfilled', 'rejected'] as const) {
  void it(`discards an unvalidated older card when its ${outcome} detail lands after URL change but before the navigation update`, async (context) => {
    const f = fixture(context, `#chat=${linked}`);
    f.callbacks.snapshot(snapshot(1, [chat(task)]));
    f.detail.resolve({ chat: chat(linked), tasksEpoch: 1 });
    await setImmediate();
    f.callbacks.snapshot({ ...snapshot(1, [chat(task)]), tasksEpoch: 2 });
    assert.equal(f.store.get().chats.has(linked), true);
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { href: 'https://monitor.test/monitor/' },
    });
    if (outcome === 'fulfilled')
      f.revalidated.resolve({
        chat: chat(linked),

        tasksEpoch: 2,
      });
    else f.revalidated.reject(new Error('Activity was deleted'));
    await setImmediate();
    assert.equal(f.store.get().chats.has(linked), false);
    assert.equal(f.store.get().linked, null);
    await f.store.openLinked();
    assert.equal(f.store.get().chats.has(linked), false);
    assert.equal(f.store.get().error, null);
  });
}

void it('browser data deletion empties the page and stops every later request', async (context) => {
  const f = fixture(context);
  f.callbacks.snapshot(snapshot(1, [chat(task)], 'older'));
  const deleting = f.store.deleteBrowserData();
  assert.equal(f.store.get().ended, null);
  f.accountDeletion.resolve(undefined);
  await deleting;
  const state = f.store.get();
  assert.equal(state.ended, 'deleted');
  assert.equal(state.online, false);
  assert.equal(state.snapshot, undefined);
  assert.equal(state.chats.size, 0);
  assert.equal(state.older, null);
  assert.ok(f.calls.includes('dispose'));
  // A late snapshot or status must not show the erased account again.
  f.callbacks.snapshot(snapshot(2, [chat(other)]));
  f.callbacks.status('online', 'Monitor connected');
  assert.equal(f.store.get().ended, 'deleted');
  assert.equal(f.store.get().chats.size, 0);
  await assert.rejects(f.store.deleteBrowserData(), /Reconnect/u);
});

void it('a failed browser data deletion keeps the page connected and its tasks loaded', async (context) => {
  const f = fixture(context);
  f.callbacks.snapshot(snapshot(1, [chat(task)]));
  const deleting = f.store.deleteBrowserData();
  f.accountDeletion.reject(new Error('offline'));
  await assert.rejects(deleting, /offline/u);
  assert.equal(f.store.get().ended, null);
  assert.equal(f.store.get().chats.size, 1);
  assert.equal(f.calls.includes('dispose'), false);
});

void it('browser data deletion fences pending details, pagination and metadata mutations', async (context) => {
  const f = fixture(context, `#chat=${linked}`);
  f.callbacks.snapshot(snapshot(1, [chat(task)], 'older'));
  f.store.loadOlder();
  const archiving = f.store.archive(task, true);
  const pinning = f.store.pin(task, true);
  const deleting = f.store.deleteBrowserData();
  f.accountDeletion.resolve(undefined);
  await deleting;
  f.detail.resolve({ chat: chat(linked), tasksEpoch: 1 });
  f.older.resolve(snapshot(1, [chat(other)], 'more'));
  f.visibility.resolve(undefined);
  f.pin.resolve(undefined);
  await Promise.all([archiving, pinning]);
  await setImmediate();
  assert.equal(f.store.get().ended, 'deleted');
  assert.equal(f.store.get().chats.size, 0);
  assert.equal(f.store.get().linked, null);
  assert.equal(f.store.get().older, null);
  assert.equal(f.store.get().error, null);
});

void it('browser data deletion from another viewer clears local state and rejects later snapshots', (context) => {
  const f = fixture(context);
  f.callbacks.snapshot(snapshot(9, [chat(task)], 'older'));
  f.callbacks.ended('deleted');
  f.callbacks.snapshot(snapshot(0, [chat(other)]));
  f.callbacks.status('online', 'Monitor connected');
  assert.equal(f.store.get().ended, 'deleted');
  assert.equal(f.store.get().online, false);
  assert.equal(f.store.get().chats.size, 0);
  assert.equal(f.store.get().snapshot, undefined);
  assert.equal(f.store.get().older, null);
  assert.ok(f.calls.includes('dispose'));
});

void it('an expired viewer clears account data without reporting its deletion', (context) => {
  const f = fixture(context);
  f.callbacks.snapshot(snapshot(9, [chat(task)], 'older'));
  f.callbacks.ended('expired');
  f.callbacks.snapshot(snapshot(0, [chat(other)]));
  const state = f.store.get();
  assert.equal(state.ended, 'expired');
  assert.equal(state.status, 'This monitor session ended.');
  assert.equal(state.online, false);
  assert.equal(state.snapshot, undefined);
  assert.equal(state.chats.size, 0);
  assert.ok(f.calls.includes('dispose'));
});

void it('the connection pill counts authorized browsers in plain words', () => {
  function browser(
    online: boolean,
    access: MonitorBrowser['access']['state'] = 'authorized',
  ): MonitorBrowser {
    const revision = crypto.randomUUID();
    return {
      id: crypto.randomUUID(),
      version: '0.83.0',
      online,
      lastSeen: 1,
      naming: { nickname: null, platform: null, revision },
      access: { state: access, revision },
    };
  }
  function pill(
    connection: Parameters<typeof connectionPill>[0]['connection'],
    browsers?: MonitorBrowser[],
    snapshotFresh = browsers !== undefined,
  ): [string, string] {
    const { tone, text } = connectionPill({
      connection,
      snapshot:
        browsers === undefined ? undefined : { ...snapshot(1), browsers },
      snapshotFresh,
    });
    return [tone, text];
  }
  assert.deepEqual(pill('connecting'), ['neutral', 'Connecting…']);
  assert.deepEqual(pill('online'), ['neutral', 'Connecting…']);
  assert.deepEqual(pill('online', [browser(false)], false), [
    'neutral',
    'Connecting…',
  ]);
  assert.deepEqual(pill('online', [browser(true)]), [
    'on',
    '1 of 1 browser online',
  ]);
  assert.deepEqual(pill('online', [browser(true), browser(false)]), [
    'on',
    '1 of 2 browsers online',
  ]);
  assert.deepEqual(pill('online', [browser(true), browser(true, 'removed')]), [
    'on',
    '1 of 1 browser online',
  ]);
  assert.deepEqual(pill('online', [browser(false)]), [
    'off',
    'No browsers online',
  ]);
  assert.deepEqual(pill('online', []), ['off', 'No browsers online']);
  assert.deepEqual(pill('reconnecting', [browser(true)]), [
    'warning',
    'Reconnecting…',
  ]);
  assert.deepEqual(pill('lost', [browser(true)]), [
    'danger',
    'Connection lost',
  ]);
  assert.deepEqual(
    browserAvailability({
      connection: 'connecting',
      snapshot: undefined,
      snapshotFresh: false,
    }),
    { kind: 'unknown' },
  );
  assert.deepEqual(
    browserAvailability({
      connection: 'reconnecting',
      snapshot: { ...snapshot(1), browsers: [] },
      snapshotFresh: false,
    }),
    { kind: 'unknown' },
  );
  assert.deepEqual(
    browserAvailability({
      connection: 'lost',
      snapshot: { ...snapshot(1), browsers: [browser(false)] },
      snapshotFresh: false,
    }),
    { kind: 'unknown' },
  );
  assert.deepEqual(
    browserAvailability({
      connection: 'online',
      snapshot: { ...snapshot(1), browsers: [] },
      snapshotFresh: false,
    }),
    { kind: 'unknown' },
  );
  assert.deepEqual(
    browserAvailability({
      connection: 'online',
      snapshot: { ...snapshot(1), browsers: [] },
      snapshotFresh: true,
    }),
    { kind: 'none' },
  );
  assert.deepEqual(
    browserAvailability({
      connection: 'online',
      snapshot: { ...snapshot(1), browsers: [browser(true, 'removed')] },
      snapshotFresh: true,
    }),
    { kind: 'none' },
  );
  assert.deepEqual(
    browserAvailability({
      connection: 'online',
      snapshot: { ...snapshot(1), browsers: [browser(false)] },
      snapshotFresh: true,
    }),
    { kind: 'offline', total: 1 },
  );
  assert.deepEqual(
    browserAvailability({
      connection: 'online',
      snapshot: {
        ...snapshot(1),
        browsers: [browser(true), browser(false), browser(true, 'removed')],
      },
      snapshotFresh: true,
    }),
    { kind: 'online', online: 1, total: 2 },
  );
});

void it('keeps browser availability unknown after reconnect until a fresh snapshot arrives while retaining cached tasks', (context) => {
  const f = fixture(context);
  const revision = crypto.randomUUID();
  const offlineBrowser: MonitorBrowser = {
    id: crypto.randomUUID(),
    version: '0.83.0',
    online: false,
    lastSeen: 1,
    naming: { nickname: null, platform: null, revision },
    access: { state: 'authorized', revision },
  };
  assert.equal(f.store.get().snapshotFresh, false);
  f.callbacks.snapshot({ ...snapshot(1, [chat(task)]), browsers: [] });
  assert.equal(f.store.get().snapshotFresh, true);
  assert.deepEqual(browserAvailability(f.store.get()), { kind: 'none' });

  // Disconnect keeps cached tasks but marks browser presence stale.
  f.callbacks.status('reconnecting', 'Disconnected');
  assert.equal(f.store.get().snapshotFresh, false);
  assert.equal(f.store.get().chats.has(task), true);
  assert.deepEqual(browserAvailability(f.store.get()), { kind: 'unknown' });

  // Reconnecting to online before the fresh snapshot lands stays unknown.
  f.callbacks.status('online', 'Monitor connected');
  assert.equal(f.store.get().snapshotFresh, false);
  assert.equal(f.store.get().chats.has(task), true);
  assert.deepEqual(browserAvailability(f.store.get()), { kind: 'unknown' });
  assert.equal(connectionPill(f.store.get()).tone, 'neutral');

  // Fresh post-reconnect snapshot restores live browser availability.
  f.callbacks.snapshot({
    ...snapshot(1, [chat(task)]),
    browsers: [{ ...offlineBrowser, online: true }],
  });
  assert.equal(f.store.get().snapshotFresh, true);
  assert.deepEqual(browserAvailability(f.store.get()), {
    kind: 'online',
    online: 1,
    total: 1,
  });
  assert.equal(connectionPill(f.store.get()).tone, 'on');
});
