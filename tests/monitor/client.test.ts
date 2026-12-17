import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { it, type TestContext } from 'node:test';
import {
  createMonitorClient,
  historyImageUrl,
  MonitorCapabilityUnavailable,
  type MonitorConnection,
  type MonitorEndReason,
} from '../../extension/agents/client.ts';
import {
  activityControlVersion,
  MonitorImageUnavailable,
  type MonitorBrowser,
  type MonitorSnapshot,
} from '../../src/monitor/index.ts';

const accountGeneration = '5acd0eb4-f393-45c4-891c-afc8da10c126';

class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  static readonly created: FakeSocket[] = [];
  readyState = 0;
  readonly sent: string[] = [];
  readonly url: URL;
  constructor(url: URL) {
    super();
    this.url = url;
    FakeSocket.created.push(this);
  }
  send(message: string): void {
    assert.equal(this.readyState, FakeSocket.OPEN);
    this.sent.push(message);
  }
  close(): void {
    this.readyState = 3;
  }
  startClosing(): void {
    this.readyState = 2;
  }
  remoteClose(code: number): void {
    this.close();
    this.dispatchEvent(Object.assign(new Event('close'), { code }));
  }
  message(data: string): void {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.dispatchEvent(new Event('open'));
    this.message(
      JSON.stringify({ type: 'ready', generation: accountGeneration }),
    );
  }
}

interface Answer {
  readonly path: string;
  readonly url: URL;
  readonly method: string;
  readonly body: RequestInit['body'];
  readonly respond: (response: Response) => void;
}

/** A monitor page with an open live connection and requests answered by hand. */
function page(context: TestContext) {
  const globals = ['WebSocket', 'location', 'document'] as const;
  const prior = globals.map((name) =>
    Object.getOwnPropertyDescriptor(globalThis, name),
  );
  context.after(() => {
    globals.forEach((name, index) => {
      const descriptor = prior[index];
      if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
      else Object.defineProperty(globalThis, name, descriptor);
    });
  });
  Object.defineProperty(globalThis, 'WebSocket', {
    configurable: true,
    value: FakeSocket,
  });
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: new URL('https://mcp.example/monitor'),
  });
  const document = Object.assign(new EventTarget(), { hidden: false });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: document,
  });
  FakeSocket.created.length = 0;
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const requests: Answer[] = [];
  context.mock.method(
    globalThis,
    'fetch',
    (input: unknown, options?: RequestInit) =>
      new Promise<Response>((respond) => {
        const url = new URL(String(input), 'https://mcp.example');
        requests.push({
          path: url.pathname,
          url,
          method: options?.method ?? 'GET',
          body: options?.body,
          respond,
        });
      }),
  );
  const errors: unknown[] = [];
  const snapshots: MonitorSnapshot[] = [];
  const statuses: string[] = [];
  const connections: MonitorConnection[] = [];
  let ended: MonitorEndReason | undefined;
  const client = createMonitorClient({
    snapshot: (snapshot) => snapshots.push(snapshot),
    status(connection, message) {
      connections.push(connection);
      statuses.push(message);
    },
    error: (cause) => errors.push(cause),
    ended: (reason) => {
      ended = reason;
      client.dispose();
    },
  });
  context.after(async () => {
    client.dispose();
    for (const request of requests) request.respond(unavailable());
    await setImmediate();
    // A page that deleted its browser data stays closed to requests; a new client
    // reopens the module for the tests that follow.
    createMonitorClient({
      snapshot: () => undefined,
      status: () => undefined,
      error: () => undefined,
      ended: () => undefined,
    }).dispose();
  });
  client.connect();
  const socket = FakeSocket.created[0];
  assert.ok(socket);
  return {
    client,
    socket,
    sockets: FakeSocket.created,
    requests,
    snapshots,
    statuses,
    connections,
    ended: () => ended,
    hidden: (hidden: boolean) => {
      document.hidden = hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    },
  };
}

function unavailable(): Response {
  return new Response('unavailable', { status: 503 });
}

void it('loads account exclusions and saves them with the generation and revision they were loaded from', async (context) => {
  const { client, requests, socket } = page(context);
  socket.open();
  const pending = client.editPageExclusions();
  const read = requests[1];
  assert.equal(read?.path, '/monitor/page-exclusions');
  assert.equal(read.method, 'GET');
  read.respond(
    Response.json({
      generation: accountGeneration,
      policy: { revision: 5, exclusions: { domains: [], pages: [] } },
    }),
  );
  const loaded = await pending;
  const edit = {
    ...loaded,
    policy: {
      ...loaded.policy,
      exclusions: { domains: ['private.example'], pages: [] },
    },
  };
  const save = client.editPageExclusions(edit);
  const write = requests[2];
  assert.equal(write?.path, '/monitor/page-exclusions');
  assert.equal(write.method, 'POST');
  assert.equal(
    write.url.searchParams.get('viewer_generation'),
    accountGeneration,
  );
  assert.equal(write.body, JSON.stringify(edit.policy));
  const rename = client.renameBrowser({
    browser: accountGeneration,
    nickname: 'Work Chrome',
    revision: accountGeneration,
  });
  assert.equal(requests[3]?.path, '/monitor/browser-name');
  requests[3].respond(Response.json({ status: 'missing' }));
  await rename;
  const saved = { ...edit, policy: { ...edit.policy, revision: 6 } };
  write.respond(Response.json(saved));
  assert.deepEqual(await save, saved);

  await assert.rejects(
    client.editPageExclusions({ ...edit, generation: crypto.randomUUID() }),
    /Reopen Settings/u,
  );
  assert.equal(requests.length, 4);
});

void it('keeps a confirmed hosted exclusion save across a Monitor reconnect', async (context) => {
  const { client, requests, socket, sockets } = page(context);
  socket.open();
  const edit = {
    generation: accountGeneration,
    policy: {
      revision: 5,
      exclusions: { domains: ['private.example'], pages: [] },
    },
  };
  const saved = { ...edit, policy: { ...edit.policy, revision: 6 } };
  const pending = client.editPageExclusions(edit);
  const write = requests[1];
  assert.equal(write?.path, '/monitor/page-exclusions');
  socket.remoteClose(1006);
  client.connect();
  const replacement = sockets[1];
  assert.ok(replacement);
  replacement.open();
  write.respond(Response.json(saved));
  assert.deepEqual(await pending, saved);
});

void it('loads and saves usage analytics with the current generation and survives hosted reconnect', async (context) => {
  const { client, requests, socket, sockets } = page(context);
  socket.open();
  const readPending = client.readUsageAnalytics();
  const read = requests[1];
  assert.equal(read?.path, '/monitor/usage-analytics');
  assert.equal(read.method, 'GET');
  read.respond(
    Response.json({
      enabled: true,
      generation: accountGeneration,
      privacySignal: false,
    }),
  );
  const loaded = await readPending;
  assert.equal(loaded.enabled, true);

  await assert.rejects(
    client.saveUsageAnalytics({
      enabled: false,
      generation: crypto.randomUUID(),
    }),
    /Reload Settings/u,
  );
  assert.equal(requests.length, 2);

  const saved = {
    enabled: false,
    generation: accountGeneration,
    privacySignal: false,
  };
  const savePending = client.saveUsageAnalytics({
    enabled: false,
    generation: loaded.generation,
  });
  const write = requests[2];
  assert.equal(write?.path, '/monitor/usage-analytics');
  assert.equal(write.method, 'POST');
  assert.equal(
    write.url.searchParams.get('viewer_generation'),
    accountGeneration,
  );
  assert.equal(write.body, JSON.stringify({ enabled: false }));
  socket.remoteClose(1006);
  client.connect();
  const replacement = sockets[1];
  assert.ok(replacement);
  replacement.open();
  write.respond(Response.json(saved));
  assert.deepEqual(await savePending, saved);

  const unsupportedRead = client.readUsageAnalytics();
  const olderWorker = requests.at(-1);
  assert.equal(olderWorker?.path, '/monitor/usage-analytics');
  olderWorker.respond(new Response('Not found.', { status: 404 }));
  await assert.rejects(unsupportedRead, MonitorCapabilityUnavailable);
});

void it('sends Stop with the task creation revision and ignores a snapshot fetched before it committed', async (context) => {
  const { client, requests, snapshots, socket } = page(context);
  const edit = {
    chat: 'a'.repeat(32),
    createdRevision: 3,
    action: 'stop',
  } as const;
  await assert.rejects(
    client.changeActivityControl(edit),
    /Connect and load the monitor/,
  );
  assert.equal(requests.length, 0);

  socket.open();
  const stop = client.changeActivityControl(edit);
  const request = requests[1];
  assert.ok(request);
  assert.equal(request.path, '/monitor/activity-control');
  assert.equal(request.method, 'POST');
  assert.equal(request.url.searchParams.get('browser_metadata'), '2');
  assert.equal(
    request.url.searchParams.get('activity_control'),
    activityControlVersion,
  );
  assert.equal(
    request.url.searchParams.get('viewer_generation'),
    accountGeneration,
  );
  assert.equal(request.body, JSON.stringify(edit));
  request.respond(snapshot(10));
  assert.equal((await stop).tasksEpoch, 10);
  requests[0]?.respond(snapshot(9));
  await setImmediate();
  assert.deepEqual(snapshots, []);
});

void it('an active hosted viewer receives typed image removals without expiring', async (context) => {
  const { client, ended, requests, socket } = page(context);
  socket.open();
  requests[0]?.respond(snapshot(1));
  await setImmediate();
  for (const imageError of ['removed', 'uninstall-reported'] as const) {
    const image = historyImageUrl(imageError);
    await setImmediate();
    const reply = requests.at(-1);
    assert.equal(reply?.path, `/monitor/images/${imageError}`);
    assert.equal(
      reply.url.searchParams.get('viewer_generation'),
      accountGeneration,
    );
    reply.respond(Response.json({ imageError }, { status: 403 }));
    await assert.rejects(
      image,
      (cause) =>
        cause instanceof MonitorImageUnavailable &&
        cause.imageError === imageError,
    );
    assert.equal(ended(), undefined);
  }
  const history = client.history('task');
  const request = requests.at(-1);
  assert.equal(request?.path, '/monitor/history');
  assert.equal(request.url.searchParams.get('page_status'), '1');
  request.respond(Response.json({ entries: [], before: null }));
  assert.deepEqual(await history, { entries: [], before: null });
  const log = client.calls('task', 'cursor');
  const read = requests.at(-1);
  assert.equal(read?.path, '/monitor/history');
  assert.equal(read.url.searchParams.get('calls'), '1');
  assert.equal(read.url.searchParams.get('before'), 'cursor');
  assert.equal(
    read.url.searchParams.get('viewer_generation'),
    accountGeneration,
  );
  read.respond(Response.json({ calls: [], before: null }));
  assert.deepEqual(await log, { calls: [], before: null });
  const legacy = client.calls('task');
  requests.at(-1)?.respond(Response.json({ entries: [], before: null }));
  await assert.rejects(legacy);
});

void it('keeps the hosted snapshot cursor and focus target without requesting delegation text', async (context) => {
  const { client, requests, socket } = page(context);
  socket.open();
  const pageRead = client.older('next-page');
  const browserRead = client.readBrowser(crypto.randomUUID());
  const deletion = client.deleteChat('task', 1);
  assert.deepEqual(
    requests.map(({ method, url }) => [
      method,
      url.pathname,
      url.searchParams.get('browser_metadata'),
      url.searchParams.get('activity_control'),
      url.searchParams.get('focus_target'),
      url.searchParams.get('agent_context'),
    ]),
    [
      ['GET', '/monitor/state', '2', activityControlVersion, '1', null],
      ['GET', '/monitor/state', '2', activityControlVersion, '1', null],
      ['GET', '/monitor/state', '2', activityControlVersion, '1', null],
      ['POST', '/monitor/delete', '2', activityControlVersion, '1', null],
    ],
  );
  assert.equal(requests[1]?.url.searchParams.get('before'), 'next-page');
  requests.slice(0, 3).forEach((request) => {
    request.respond(snapshot(1));
  });
  await Promise.all([pageRead, browserRead]);
  requests[3]?.respond(snapshot(2));
  await deletion;
});

void it('deleting browser data waits for everything already sent, deletes once and sends nothing else', async (context) => {
  const { client, requests, socket } = page(context);
  socket.open();
  const first = historyImageUrl('first');
  const queued = historyImageUrl('queued');
  await setImmediate();
  // One snapshot read and one screenshot are sent; the second screenshot waits.
  assert.deepEqual(
    requests.map(({ path, method }) => [path, method]),
    [
      ['/monitor/state', 'GET'],
      ['/monitor/images/first', 'GET'],
    ],
  );
  const deleted = client.deleteBrowserData();
  await assert.rejects(queued, /being deleted/u);
  await assert.rejects(historyImageUrl('late'), /being deleted/u);
  await assert.rejects(client.history('task'), /being deleted/u);
  await setImmediate();
  // A deletion sent now could be followed by an earlier request's arrival,
  // which would begin a new record for the erased account.
  assert.equal(requests.length, 2);
  requests[0]?.respond(unavailable());
  await setImmediate();
  assert.equal(requests.length, 2);
  requests[1]?.respond(unavailable());
  await assert.rejects(first, /HTTP 503/u);
  await setImmediate();
  assert.deepEqual(
    requests.slice(2).map(({ path, method }) => [path, method]),
    [['/monitor/delete-data', 'POST']],
  );
  const deletion = requests[2];
  assert.ok(deletion);
  assert.equal(
    deletion.url.searchParams.get('viewer_generation'),
    accountGeneration,
  );
  deletion.respond(Response.json({ deleted: true }));
  await deleted;
  socket.message('{"type":"changed"}');
  context.mock.timers.tick(1_000);
  await setImmediate();
  assert.equal(requests.length, 3);
  // The page shows the outcome and ends its client. A continuation that
  // outlived it, such as the next page of a history, is still refused.
  client.dispose();
  await assert.rejects(client.history('task'), /being deleted/u);
  await assert.rejects(historyImageUrl('after'), /being deleted/u);
  assert.equal(requests.length, 3);
});

void it('reads the current browser name after a lost save response even while a pre-save refresh is pending', async (context) => {
  const { client, requests, snapshots, socket } = page(context);
  const id = '62550ce2-e421-49eb-962b-d19346d11d6a';
  const old: MonitorBrowser = {
    id,
    version: '0.83.0',
    online: false,
    lastSeen: 10,
    naming: { nickname: 'Before', platform: null, revision: accountGeneration },
    access: { state: 'authorized', revision: accountGeneration },
  };
  const updated = { ...old, naming: { ...old.naming, nickname: 'After' } };
  socket.open();
  const save = client.renameBrowser({
    browser: id,
    nickname: 'After',
    revision: accountGeneration,
  });
  requests[1]?.respond(new Response('{'));
  await assert.rejects(save, SyntaxError);
  const result = client.readBrowser(id);
  assert.deepEqual(
    requests.map(({ path, method }) => [path, method]),
    [
      ['/monitor/state', 'GET'],
      ['/monitor/browser-name', 'POST'],
      ['/monitor/state', 'GET'],
    ],
  );
  const fresh = requests[2];
  assert.ok(fresh);
  assert.equal(
    fresh.url.searchParams.get('viewer_generation'),
    accountGeneration,
  );
  requests[0]?.respond(snapshot(1, [old]));
  await setImmediate();
  assert.equal(snapshots[0]?.browsers[0]?.naming.nickname, 'Before');
  fresh.respond(snapshot(1, [updated]));
  assert.deepEqual(await result, updated);
});

void it('uses a fresh read instead of replaying an uncertain browser removal', async (context) => {
  const { client, requests, socket } = page(context);
  const id = '62550ce2-e421-49eb-962b-d19346d11d6a';
  const removed: MonitorBrowser = {
    id,
    version: '0.83.0',
    online: false,
    lastSeen: 10,
    naming: {
      nickname: 'Work laptop',
      platform: null,
      revision: accountGeneration,
    },
    access: { state: 'removed', revision: crypto.randomUUID() },
  };
  socket.open();
  const remove = client.removeBrowser({
    browser: id,
    revision: accountGeneration,
  });
  const reply = requests[1];
  assert.ok(reply);
  assert.equal(reply.path, '/monitor/browser-remove');
  assert.equal(reply.method, 'POST');
  assert.equal(
    reply.url.searchParams.get('viewer_generation'),
    accountGeneration,
  );
  reply.respond(unavailable());
  await assert.rejects(remove, /503/u);
  const check = client.readBrowser(id);
  const fresh = requests[2];
  assert.ok(fresh);
  assert.equal(fresh.path, '/monitor/state');
  assert.equal(fresh.method, 'GET');
  fresh.respond(snapshot(1, [removed]));
  assert.deepEqual(await check, removed);
  assert.equal(requests.length, 3);
});

void it('recovery waits for an in-progress deletion and resumes if the server does not confirm it', async (context) => {
  const { client, requests, socket, sockets } = page(context);
  socket.open();
  requests[0]?.respond(snapshot(1));
  await setImmediate();
  const deleted = client.deleteBrowserData();
  await setImmediate();
  assert.deepEqual(
    requests.map(({ path, method }) => [path, method]),
    [
      ['/monitor/state', 'GET'],
      ['/monitor/delete-data', 'POST'],
    ],
  );
  socket.remoteClose(1006);
  context.mock.timers.tick(120_000);
  assert.equal(sockets.length, 1);
  requests[1]?.respond(Response.json({ accepted: true }));
  await assert.rejects(deleted);
  context.mock.timers.tick(1_250);
  const replacement = sockets[1];
  assert.ok(replacement);
  replacement.open();
  assert.deepEqual(
    requests.map(({ path, method }) => [path, method]),
    [
      ['/monitor/state', 'GET'],
      ['/monitor/delete-data', 'POST'],
      ['/monitor/state', 'GET'],
    ],
  );
});

function snapshot(
  tasksEpoch: number,
  browsers: MonitorBrowser[] = [],
): Response {
  return Response.json({
    generation: accountGeneration,
    tasksEpoch,
    chats: [],
    before: null,
    browsers,
    usage: { images: 0, bytes: 0, chats: 0 },
  });
}

void it('retries an initial ready timeout by joining an existing store, then reads its exact generation', (context) => {
  const { requests, socket, sockets, statuses } = page(context);
  assert.equal(socket.url.searchParams.has('generation'), false);
  assert.equal(requests.length, 0);
  context.mock.timers.tick(10_000);
  assert.equal(socket.readyState, 3);
  assert.match(statuses.at(-1) ?? '', /reconnecting automatically/iu);
  context.mock.timers.tick(1_250);
  const replacement = sockets[1];
  assert.ok(replacement);
  assert.equal(replacement.url.searchParams.get('generation'), 'existing');
  assert.equal(requests.length, 0);

  replacement.open();
  assert.equal(statuses.at(-1), 'Monitor connected');
  assert.equal(
    requests[0]?.url.searchParams.get('viewer_generation'),
    accountGeneration,
  );
});

void it('a missed heartbeat rejoins the same viewer generation and refreshes past an old in-flight snapshot', async (context) => {
  const { connections, requests, snapshots, socket, sockets, statuses } =
    page(context);
  assert.equal(socket.url.searchParams.has('generation'), false);
  socket.open();
  assert.deepEqual(socket.sent, ['ping']);
  assert.equal(
    requests[0]?.url.searchParams.get('viewer_generation'),
    accountGeneration,
  );
  socket.message('pong');
  context.mock.timers.tick(20_000);
  assert.deepEqual(socket.sent, ['ping', 'ping']);
  context.mock.timers.tick(10_000);
  assert.equal(socket.readyState, 3);
  assert.match(statuses.at(-1) ?? '', /reconnecting automatically/iu);
  context.mock.timers.tick(1_250);
  const replacement = sockets[1];
  assert.ok(replacement);
  assert.equal(
    replacement.url.searchParams.get('generation'),
    accountGeneration,
  );
  replacement.open();
  // Once online, a page only reconnects; it never reads as a first load again.
  assert.deepEqual(connections, [
    'connecting',
    'online',
    'reconnecting',
    'reconnecting',
    'online',
  ]);
  assert.deepEqual(replacement.sent, ['ping']);
  requests[0].respond(snapshot(1));
  await setImmediate();
  assert.deepEqual(snapshots, []);
  context.mock.timers.tick(150);
  requests[1]?.respond(snapshot(2));
  await setImmediate();
  assert.deepEqual(
    snapshots.map(({ tasksEpoch }) => tasksEpoch),
    [2],
  );
});

void it('background tabs pause heartbeats and do not spend reconnect attempts until visible', (context) => {
  const { client, hidden, socket, sockets } = page(context);
  socket.open();
  hidden(true);
  context.mock.timers.tick(30_000);
  assert.deepEqual(socket.sent, ['ping']);
  hidden(false);
  assert.deepEqual(socket.sent, ['ping', 'ping']);
  hidden(true);
  socket.remoteClose(1006);
  context.mock.timers.tick(120_000);
  assert.equal(sockets.length, 1);
  hidden(false);
  context.mock.timers.tick(1_250);
  const replacement = sockets[1];
  assert.ok(replacement);
  assert.equal(
    replacement.url.searchParams.get('generation'),
    accountGeneration,
  );
  replacement.remoteClose(1006);
  client.dispose();
  context.mock.timers.tick(10_000);
  hidden(true);
  hidden(false);
  assert.equal(sockets.length, 2);
});

void it('returning to a closing socket recovers without waiting for its close event', async (context) => {
  const { hidden, requests, snapshots, socket, sockets, statuses } =
    page(context);
  socket.open();
  socket.message('pong');
  requests[0]?.respond(snapshot(1));
  await setImmediate();
  hidden(true);
  socket.startClosing();
  hidden(false);
  assert.match(statuses.at(-1) ?? '', /reconnecting automatically/iu);
  context.mock.timers.tick(1_250);
  const replacement = sockets[1];
  assert.ok(replacement);
  assert.equal(
    replacement.url.searchParams.get('generation'),
    accountGeneration,
  );
  replacement.open();
  replacement.message('pong');
  socket.remoteClose(1006);
  const refresh = requests[1];
  assert.ok(refresh);
  assert.equal(
    refresh.url.searchParams.get('viewer_generation'),
    accountGeneration,
  );
  refresh.respond(snapshot(2));
  await setImmediate();
  context.mock.timers.tick(6_250);
  assert.equal(sockets.length, 2);
  assert.equal(statuses.at(-1), 'Monitor connected');
  assert.deepEqual(
    snapshots.map(({ tasksEpoch }) => tasksEpoch),
    [1, 2],
  );
});

void it('first-load recovery is bounded and only an explicit reconnect can initialize a new store', (context) => {
  const { client, connections, socket, sockets, statuses } = page(context);
  assert.deepEqual(connections, ['connecting']);
  let current = socket;
  for (const delay of [1_250, 6_250, 31_250, 75_000]) {
    current.remoteClose(1006);
    context.mock.timers.tick(delay);
    const replacement = sockets.at(-1);
    assert.ok(replacement);
    assert.notEqual(replacement, current);
    current = replacement;
    assert.equal(current.url.searchParams.get('generation'), 'existing');
  }
  current.remoteClose(1006);
  context.mock.timers.tick(120_000);
  assert.equal(sockets.length, 5);
  assert.match(statuses.at(-1) ?? '', /reconnect to continue/iu);
  assert.equal(connections.at(-1), 'lost');
  assert.deepEqual(
    new Set(connections.slice(1, -1)),
    new Set(['reconnecting']),
  );
  client.connect();
  assert.equal(connections.at(-1), 'connecting');
  assert.equal(sockets.length, 6);
  assert.equal(sockets[5]?.url.searchParams.has('generation'), false);
});

void it('an online page that exhausts its retries is lost, and Reconnect reads as reconnecting', (context) => {
  const { client, connections, socket, sockets } = page(context);
  socket.open();
  let current = socket;
  for (const delay of [1_250, 6_250, 31_250, 75_000]) {
    current.remoteClose(1006);
    context.mock.timers.tick(delay);
    const replacement = sockets.at(-1);
    assert.ok(replacement);
    assert.notEqual(replacement, current);
    current = replacement;
  }
  current.remoteClose(1006);
  context.mock.timers.tick(120_000);
  assert.equal(sockets.length, 5);
  assert.equal(connections.at(-1), 'lost');
  client.connect();
  assert.equal(connections.at(-1), 'reconnecting');
  assert.equal(sockets.length, 6);
});

void it('a guarded reconnect marks a previous account generation as expired without claiming it was erased', async (context) => {
  const { client, socket, sockets, ended } = page(context);
  socket.open();
  socket.remoteClose(1006);
  context.mock.timers.tick(1_250);
  const replacement = sockets[1];
  assert.ok(replacement);
  assert.equal(
    replacement.url.searchParams.get('generation'),
    accountGeneration,
  );
  replacement.message('{"stale":true}');
  assert.equal(ended(), 'expired');
  client.connect();
  context.mock.timers.tick(120_000);
  assert.equal(sockets.length, 2);
  await assert.rejects(client.history('task'), /session ended/u);
  await assert.rejects(client.deleteBrowserData(), /session ended/u);
});

void it('a stale-viewer close expires the page when no terminal message arrives', (context) => {
  const { client, socket, sockets, ended } = page(context);
  socket.remoteClose(4004);
  assert.equal(ended(), 'expired');
  client.connect();
  context.mock.timers.tick(120_000);
  assert.equal(sockets.length, 1);
});

void it('a stale guarded state response expires the viewer if the close frame has not arrived', async (context) => {
  const { client, requests, snapshots, sockets, socket, ended } = page(context);
  socket.open();
  assert.equal(
    requests[0]?.url.searchParams.get('viewer_generation'),
    accountGeneration,
  );
  requests[0].respond(Response.json({ stale: true }, { status: 410 }));
  await setImmediate();
  assert.equal(ended(), 'expired');
  assert.deepEqual(snapshots, []);
  client.connect();
  context.mock.timers.tick(120_000);
  assert.equal(sockets.length, 1);
});

void it('a stale guarded 410 response with additive fields expires the viewer', async (context) => {
  const { client, requests, sockets, socket, ended } = page(context);
  socket.open();
  requests[0]?.respond(snapshot(1));
  await setImmediate();
  const pending = client.history('task');
  requests[1]?.respond(
    Response.json({ stale: true, extra: 1 }, { status: 410 }),
  );
  await assert.rejects(pending, /session ended/u);
  assert.equal(ended(), 'expired');
  client.connect();
  context.mock.timers.tick(120_000);
  assert.equal(sockets.length, 1);
});

void it('a non-stale HTTP 410 response preserves its body without false expiry', async (context) => {
  const { client, requests, socket, ended } = page(context);
  socket.open();
  requests[0]?.respond(snapshot(1));
  await setImmediate();

  const jsonGone = client.history('task');
  requests[1]?.respond(
    Response.json({ error: 'Account deleted.' }, { status: 410 }),
  );
  await assert.rejects(
    jsonGone,
    /Monitor request failed \(HTTP 410\)\. \{"error":"Account deleted\."\}/u,
  );
  assert.equal(ended(), undefined);

  const textGone = client.history('task');
  requests[2]?.respond(new Response('This resource is gone.', { status: 410 }));
  await assert.rejects(
    textGone,
    /Monitor request failed \(HTTP 410\)\. This resource is gone\./u,
  );
  assert.equal(ended(), undefined);

  const pin = client.pin('task', true);
  requests[3]?.respond(Response.json({ accepted: true }));
  await pin;
  assert.equal(ended(), undefined);
});

void it('deletion from another monitor page halts queued work and closes this page', async (context) => {
  const { client, requests, socket, ended } = page(context);
  socket.open();
  const first = historyImageUrl('first');
  const queued = historyImageUrl('queued');
  await setImmediate();
  socket.remoteClose(4003);
  assert.equal(ended(), 'deleted');
  await assert.rejects(queued, /being deleted/u);
  await assert.rejects(client.history('task'), /being deleted/u);
  await assert.rejects(historyImageUrl('late'), /being deleted/u);
  requests[0]?.respond(unavailable());
  requests[1]?.respond(unavailable());
  await assert.rejects(first, /HTTP 503/u);
  client.connect();
  context.mock.timers.tick(1_000);
  await setImmediate();
  assert.equal(requests.length, 2);
});

void it('a confirmed deletion close keeps the request gate shut when its HTTP answer fails', async (context) => {
  const { client, requests, socket, ended } = page(context);
  const deleting = client.deleteBrowserData();
  await setImmediate();
  assert.equal(requests.length, 1);
  socket.remoteClose(4003);
  assert.equal(ended(), 'deleted');
  requests[0]?.respond(unavailable());
  await assert.rejects(deleting, /HTTP 503/u);
  await assert.rejects(historyImageUrl('late'), /being deleted/u);
  await assert.rejects(client.history('task'), /being deleted/u);
  context.mock.timers.tick(1_000);
  await setImmediate();
  assert.equal(requests.length, 1);
});
