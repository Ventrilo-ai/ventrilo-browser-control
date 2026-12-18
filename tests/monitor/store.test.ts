import assert from 'node:assert/strict';
import { z } from 'zod';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';
import type { SqlStorageValue } from '@cloudflare/workers-types/index.ts';
import { focusTargetSql, MonitorStore } from '../../src/monitor/store.ts';
import {
  LocalFileStore,
  type LocalFileStorage,
  type LocalFileReceipt,
} from '../../src/stored-files/index.ts';
import {
  monitorResponse,
  monitorStaleResponse,
} from '../../src/browser-bridge/monitor.ts';
import { browserProtocol } from '../../src/browser-bridge/index.ts';
import {
  activityControlLevel,
  activityControlQuery,
  activityControlVersion,
  focusTargetQuery,
  focusTargetVersion,
  callPageSchema,
  historyEntrySchema,
  historyPageSchema,
  activityControlSchema,
  activityReportSchema,
  captureUpload,
  monitorObservationSchema,
  monitorBrowserSchema,
  monitorSnapshotSchema,
  monitorChatSchema,
  monitorChatDetailSchema,
  chatLinkSchema,
  chatUrlSchema,
  trackingRequestSchema,
  retentionMs,
  browserRenamePath,
  browserMetadataQuery,
  browserMetadataVersion,
  browserEnrollmentStatusPath,
  browserRenameResultSchema,
  type CompletedTaskUsage,
  trackingResultSchema,
  type TrackingRequest,
  type MonitorChat,
  type MonitorImageObservation,
} from '../../src/monitor/index.ts';

const browserA = '58468bb5-12f4-4215-bd95-1dd34a984709';
const browserB = '81cbe6d3-73cb-4936-808f-256c175ce437';
const task = 'a'.repeat(32);
const otherTask = 'b'.repeat(32);
const workingReport = { state: 'working' } as const;
const legacyMonitorBrowserSchema = monitorBrowserSchema
  .omit({ protocolMismatch: true })
  .extend({
    naming: monitorBrowserSchema.shape.naming.omit({ defaultName: true }),
    access: monitorBrowserSchema.shape.access.omit({ removalReason: true }),
  });
const registrationDetails = {
  agent: 'Codex',
  task: 'Registered',
  chat_url: null,
};

// Fixture rows that need a known thread ID use a saved native binding.
function connectFixture(
  database: DatabaseSync,
  store: MonitorStore,
  input: Pick<
    Extract<TrackingRequest, { kind: 'connect' }>,
    'agent' | 'task' | 'chat_url'
  > & { readonly thread: string },
): void {
  const { thread, ...details } = input;
  const native = 'codex:' + thread;
  database
    .prepare(
      'INSERT OR IGNORE INTO cloud_monitor_v1_sessions (session_id, thread, native, created_at) VALUES (?, ?, ?, ?)',
    )
    .run(crypto.randomUUID(), thread, native, Date.now());
  const result = store.track({
    ...details,
    kind: 'connect',
    activity: workerActivity(),
    native,
  });
  assert.equal(result.state, 'linked');
  assert.equal(result.thread, thread);
}

function creationRevision(store: MonitorStore, thread: string): number {
  const chat = store.getChat(thread);
  assert.ok(chat);
  return chat.createdRevision;
}

function seedLegacyFile(
  database: DatabaseSync,
  file: LocalFileReceipt,
  scope: string,
): void {
  database
    .prepare(
      'INSERT INTO local_file_v1_receipts(file_id, browser, receipt_json, registered_at, scope) VALUES (?, ?, ?, ?, ?)',
    )
    .run(file.file_id, file.browser, JSON.stringify(file), Date.now(), scope);
}

void it('rejects a mutation whose monitor was replaced while its body was arriving', async (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const { thread } = registeredWorker(store, task);
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  const request = new Request('https://monitor.example/monitor/visibility', {
    ...{ duplex: 'half' },
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: stream.readable,
  });
  let current = true;
  const response = monitorResponse(
    request,
    store,
    [],
    () => Promise.reject(new Error('Visibility changes do not read images.')),
    {
      forgetScope: () => assert.fail('Visibility changes do not delete files.'),
    },
    () => (current ? null : monitorStaleResponse()),
  );
  current = false;
  await writer.write(
    new TextEncoder().encode(JSON.stringify({ chat: thread, hidden: true })),
  );
  await writer.close();
  const stale = await response;
  assert.equal(stale.status, 410);
  assert.deepEqual(await stale.json(), { stale: true });
  assert.equal(store.getChat(thread)?.hidden, false);
});

void it('discards an image if session authorization ends while its bytes are pending', async (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const image = Promise.withResolvers<Response>();
  const request = new Request(
    'https://monitor.example/monitor/images/' + crypto.randomUUID(),
  );
  let invalidated: Response | null = null;
  let cancelled = false;
  const pending = monitorResponse(
    request,
    store,
    [],
    () => image.promise,
    noFiles,
    () => invalidated,
  );
  invalidated = new Response(null, { status: 401 });
  image.resolve(
    new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
    ),
  );
  assert.equal((await pending).status, 401);
  assert.equal(cancelled, true);
});

void it('deletes the selected task and its receipts across browsers in one transaction', async (context) => {
  const { database, store, storage } = fixture();
  context.after(() => {
    database.close();
  });
  const root = registeredWorker(store, task).thread;
  const worker = registeredWorker(store, otherTask, {
    parent_activity: task,
  }).thread;
  const files = new LocalFileStore(storage);
  const rootFile = observation(browserB).file;
  const workerFile = observation(browserA).file;
  const workerFileElsewhere = observation(browserB).file;
  seedLegacyFile(database, rootFile, root);
  seedLegacyFile(database, workerFile, worker);
  seedLegacyFile(database, workerFileElsewhere, worker);
  const image = () =>
    Promise.reject(new Error('Task deletion must not read bytes.'));
  const revision = creationRevision(store, worker);
  const deleteRequest = (createdRevision: number) =>
    new Request('https://monitor.example/monitor/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat: worker, createdRevision }),
    });
  const stale = await monitorResponse(
    deleteRequest(revision + 1),
    store,
    [],
    image,
    files,
  );
  assert.equal(stale.status, 409);
  const failure = await monitorResponse(
    deleteRequest(revision),
    store,
    [],
    image,
    {
      forgetScope(chat) {
        files.forgetScope(chat);
        throw new Error('File deletion interrupted.');
      },
    },
  );
  assert.equal(failure.status, 409);
  assert.ok(store.getChat(worker));
  assert.deepEqual(files.find(workerFile.file_id), workerFile);
  assert.deepEqual(
    files.find(workerFileElsewhere.file_id),
    workerFileElsewhere,
  );
  const deleted = await monitorResponse(
    deleteRequest(revision),
    store,
    [],
    image,
    files,
  );
  assert.equal(deleted.status, 200);
  assert.equal(store.getChat(worker), null);
  assert.equal(files.find(workerFile.file_id), null);
  assert.equal(files.find(workerFileElsewhere.file_id), null);
  assert.ok(store.getChat(root));
  assert.deepEqual(files.find(rootFile.file_id), rootFile);
});

void it('clears one browser’s receipts while retaining the task and its history', (context) => {
  const { database, store, storage } = fixture();
  context.after(() => {
    database.close();
  });
  const files = new LocalFileStore(storage);
  const recordedA = observation(browserA);
  const recordedB = observation(browserB);
  const fileA = observation(browserA).file;
  const fileB = observation(browserB).file;
  seedLegacyFile(database, fileA, task);
  seedLegacyFile(database, fileB, task);
  for (const image of [recordedA, recordedB]) {
    const request = crypto.randomUUID();
    store.seen({ thread: task }, 'see_page', image.file.browser, request);
    store.capture(image.file.browser, request, image);
  }
  const pendingA = crypto.randomUUID();
  const pendingB = crypto.randomUUID();
  store.seen({ thread: task }, 'see_page', browserA, pendingA);
  store.seen({ thread: task }, 'see_page', browserB, pendingB);
  const imageA = store.image(recordedA.file.file_id);
  const imageB = store.image(recordedB.file.file_id);
  assert.ok(imageA);
  assert.ok(imageB);

  function interruptedClear(): void {
    files.forgetBrowser(browserA);
    throw new Error('Clear interrupted.');
  }
  assert.throws(() => {
    store.clearBrowserFileReceipts(browserA, interruptedClear);
  }, /Clear interrupted/);
  assert.deepEqual(store.image(recordedA.file.file_id), imageA);
  assert.deepEqual(files.find(fileA.file_id), fileA);

  store.clearBrowserFileReceipts(browserA, () => {
    files.forgetBrowser(browserA);
  });
  assert.ok(store.getChat(task));
  const fenced = store.calls(task).calls.find((call) => call.id === pendingA);
  assert.equal(fenced?.capture, 'unavailable');
  assert.equal(fenced.reason, null);
  const cleared = { ...imageA, file_name: null, sha256: null };
  assert.deepEqual(store.history(task).entries, [imageB, cleared]);
  assert.equal(files.find(fileA.file_id), null);
  assert.deepEqual(files.find(fileB.file_id), fileB);

  assert.throws(() => {
    store.capture(browserA, pendingA, observation(browserA));
  }, /already finalized/);
  store.capture(browserB, pendingB, observation(browserB));
  const fresh = crypto.randomUUID();
  store.seen({ thread: task }, 'see_page', browserA, fresh);
  const newImage = observation(browserA);
  store.capture(browserA, fresh, newImage);
  assert.equal(
    store.image(newImage.file.file_id)?.file_name,
    newImage.file.file_name,
  );
});

function observation(
  browser: string,
  file = crypto.randomUUID(),
): MonitorImageObservation {
  return {
    state: 'image',
    title: 'Saved page',
    url: 'https://example.test/saved',
    file: {
      file_id: file,
      browser,
      file_name: `${file}.png`,
      mime_type: 'image/png',
      size_bytes: 68,
      sha256: 'a'.repeat(64),
    },
  };
}

function fixture(
  legacyTables = false,
  owner = 'account-a',
): {
  readonly database: DatabaseSync;
  readonly store: MonitorStore;
  readonly storage: LocalFileStorage;
  readonly reopen: (account?: string) => MonitorStore;
} {
  const database = new DatabaseSync(':memory:');
  if (legacyTables) {
    database.exec(`CREATE TABLE cloud_monitor_v1_images (
    id TEXT PRIMARY KEY, chat TEXT NOT NULL, browser TEXT NOT NULL,
    operation TEXT NOT NULL, observed_at INTEGER NOT NULL, title TEXT NOT NULL,
    url TEXT NOT NULL, bytes INTEGER NOT NULL, object_key TEXT NOT NULL UNIQUE,
    seq INTEGER NOT NULL UNIQUE
  )`);
    database.exec(`CREATE TABLE cloud_monitor_v1_browsers (
      id TEXT PRIMARY KEY, version TEXT NOT NULL, online INTEGER NOT NULL,
      last_seen INTEGER NOT NULL, connector_json TEXT, connector_revision INTEGER NOT NULL DEFAULT 0, connector_current INTEGER NOT NULL DEFAULT 0
    )`);
    database
      .prepare(
        `INSERT INTO cloud_monitor_v1_browsers
        (id, version, online, last_seen, connector_json, connector_current)
        VALUES (?, 'old-build', 1, 2, ?, 1)`,
      )
      .run(browserA, '{invalid connector json');
  }
  let transaction = 0;
  const storage = {
    sql: {
      exec(query: string, ...bindings: SqlStorageValue[]) {
        const parameters = bindings.map((value) =>
          value instanceof ArrayBuffer ? new Uint8Array(value) : value,
        );
        const rows = database.prepare(query).all(...parameters);
        return { toArray: () => rows };
      },
    },
    transactionSync<T>(closure: () => T): T {
      const savepoint = `test_transaction_${String(++transaction)}`;
      database.exec(`SAVEPOINT ${savepoint}`);
      try {
        const result = closure();
        database.exec(`RELEASE ${savepoint}`);
        return result;
      } catch (cause) {
        database.exec(`ROLLBACK TO ${savepoint}`);
        database.exec(`RELEASE ${savepoint}`);
        throw cause;
      }
    },
  };
  const reopen = (account = owner): MonitorStore =>
    new MonitorStore({ storage }, account);
  return { database, store: reopen(), storage, reopen };
}

function untouched(): never {
  throw new Error('This request must not forget file records.');
}
// For requests that delete nothing: any use of the file records fails the test.
const noFiles = { forgetScope: untouched };

void it('migrates old screenshot metadata without reading retired runtime, connector, or object data', (context) => {
  const { database, store, reopen } = fixture(true);
  context.after(() => {
    database.close();
  });
  database
    .prepare(
      `INSERT INTO cloud_monitor_v1_chats
    (id, native_thread, label, first_at, last_at, runtime_json, controller, runtime_active, issue, issue_kind)
    VALUES (?, ?, ?, 1, 2, ?, ?, 1, ?, 'control')`,
    )
    .run(
      task,
      'retired-native-id',
      'Historical task',
      '{invalid runtime json',
      browserA,
      'Retired control failure',
    );
  const image = crypto.randomUUID();
  database
    .prepare(
      `INSERT INTO cloud_monitor_v1_images
    (id, chat, browser, operation, observed_at, title, url, bytes, object_key, seq)
    VALUES (?, ?, ?, 'see_page', 2, 'Historical page', 'https://example.test/past', 68, 'retired-object', 1)`,
    )
    .run(image, task, browserA);
  database
    .prepare(
      'UPDATE cloud_monitor_v1_chats SET latest_image = ?, latest_seq = 1 WHERE id = ?',
    )
    .run(image, task);

  const restored = reopen();
  const snapshot = restored.snapshot([browserA], undefined, browserA);
  assert.equal(snapshot.chats.length, 1);
  const historical = snapshot.chats[0];
  assert.ok(historical);
  assert.equal(historical.task, 'Historical task');
  assert.equal(historical.issue, null);
  assert.equal(historical.latestImage?.id, image);
  assert.equal(restored.image(image)?.file_name, null);
  assert.equal(restored.image(image)?.sha256, null);
  assert.deepEqual(
    restored
      .history(task, undefined, browserA)
      .entries.map((entry) => entry.id),
    [image],
  );
  assert.equal('runtime' in historical, false);
  assert.equal('nativeThread' in historical, false);
  const browser = store.getBrowser(browserA);
  assert.ok(browser);
  assert.deepEqual(snapshot.browsers, [browser]);
  assert.deepEqual(browser, {
    id: browserA,
    version: 'old-build',
    online: true,
    lastSeen: 2,
    naming: {
      nickname: null,
      platform: null,
      revision: browser.naming.revision,
    },
    access: { state: 'sign-in-required', revision: browser.id },
  });
  assert.equal(store.getChat(task, browserB), null);
  assert.throws(() => reopen('another-account'), /ownership mismatch/u);
});

void it('retains a rejected protocol attempt until the browser registers successfully', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  context.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const session = { id: 'a'.repeat(64), expiresAt: 80_000 };
  assert.equal(store.authorizeBrowser(browserA, session, 10), 'enrolled');
  store.recordBrowserProtocolAttempt(browserA, {
    reportedProtocol: '3',
    extensionVersion: '0.85.0',
  });

  const current = reopen();
  const offline = (requiredProtocol: string) =>
    current.snapshot([], undefined, undefined, requiredProtocol).browsers[0]
      ?.protocolMismatch;
  assert.deepEqual(offline('4'), {
    reportedProtocol: '3',
    requiredProtocol: '4',
    extensionVersion: '0.85.0',
    attemptedAt: 20_000,
  });
  assert.equal(offline('3'), undefined);
  assert.equal(
    current.snapshot([browserA], undefined, undefined, '4').browsers[0]
      ?.protocolMismatch,
    undefined,
  );

  current.browser(browserA, '0.85.0', true);
  current.browser(browserA, '0.85.0', false);
  assert.equal(offline('4'), undefined);

  current.recordBrowserProtocolAttempt(browserA, {
    reportedProtocol: '3',
    extensionVersion: '0.85.0',
  });
  // A worker rolled back to the previous build still writes presence. Its
  // statement does not know about the protocol attempt field.
  const legacyPresence = database.prepare(
    'UPDATE cloud_monitor_v1_browsers SET online = ?, last_seen = ? WHERE id = ?',
  );
  legacyPresence.run(0, 21_000, browserA);
  assert.equal(offline('4')?.reportedProtocol, '3');
  legacyPresence.run(1, 22_000, browserA);
  legacyPresence.run(0, 23_000, browserA);
  assert.equal(offline('4'), undefined);
});

void it('does not carry a rejected protocol attempt into a new browser grant', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  context.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  assert.equal(
    store.authorizeBrowser(
      browserA,
      { id: 'a'.repeat(64), expiresAt: 80_000 },
      10,
    ),
    'enrolled',
  );
  store.recordBrowserProtocolAttempt(browserA, {
    reportedProtocol: '3',
    extensionVersion: '0.85.0',
  });
  const status = () =>
    store.snapshot([], undefined, undefined, '4').browsers[0];
  const rejected = status();
  assert.ok(rejected?.protocolMismatch);
  assert.deepEqual(
    store.removeBrowser({
      browser: browserA,
      revision: rejected.access.revision,
    }),
    { status: 'removed' },
  );
  assert.equal(
    store.authorizeBrowser(
      browserA,
      { id: 'b'.repeat(64), expiresAt: 80_000 },
      30,
    ),
    'reauthorized',
  );
  assert.equal(status()?.access.state, 'authorized');
  assert.equal(status()?.protocolMismatch, undefined);
});

void it('keeps browser removal durable and scoped to one authorization across reconnect and refresh', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  context.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const both = { id: '1'.repeat(64), expiresAt: 100_000 };
  const replacement = { id: '2'.repeat(64), expiresAt: retentionMs + 21_000 };
  store.browser(browserA, '0.83.0', false, 'mac');
  const legacy = store.getBrowser(browserA);
  assert.ok(legacy);
  assert.equal(legacy.access.state, 'sign-in-required');
  assert.equal(store.browserGrantRevision(browserA, both.id), undefined);
  assert.ok(store.migrateBrowserGrant(browserA, both));
  assert.equal(store.authorizeBrowser(browserB, both, 19), 'enrolled');
  const authorized = store.getBrowser(browserA);
  assert.ok(authorized);
  const edit = { browser: browserA, revision: authorized.access.revision };
  assert.equal(store.browserGrantRevision(browserA, both.id), edit.revision);
  assert.equal(store.browserGrantRevision(browserA, replacement.id), undefined);
  assert.deepEqual(store.removeBrowser(edit), { status: 'removed' });
  const restored = reopen();
  assert.equal(restored.getBrowser(browserA)?.access.state, 'removed');
  assert.equal(restored.getBrowser(browserA)?.lastSeen, legacy.lastSeen);
  assert.equal(restored.browserGrantRevision(browserA, both.id), undefined);
  assert.ok(restored.browserGrantRevision(browserB, both.id));
  assert.equal(restored.migrateBrowserGrant(browserA, both), undefined);
  for (const authTime of [19, 20])
    assert.equal(
      restored.authorizeBrowser(browserA, replacement, authTime),
      'stale',
    );
  context.mock.timers.tick(1_000);
  assert.equal(
    restored.authorizeBrowser(browserA, replacement, 21),
    'reauthorized',
  );
  assert.equal(restored.authorizeBrowser(browserA, both, 21), 'stale');
  assert.deepEqual(restored.removeBrowser(edit), { status: 'conflict' });
  assert.equal(restored.browserGrantRevision(browserA, both.id), undefined);
  assert.ok(restored.browserGrantRevision(browserA, replacement.id));
  assert.ok(restored.browserGrantRevision(browserB, both.id));
  assert.equal(restored.getBrowser(browserA)?.lastSeen, Date.now());
  assert.equal(restored.getBrowser(browserA)?.naming.platform, 'mac');
  context.mock.timers.tick(retentionMs - 500);
  restored.expire(Date.now() - retentionMs, [], Date.now());
  assert.equal(restored.getBrowser(browserA)?.access.state, 'authorized');
  assert.ok(restored.browserGrantRevision(browserA, replacement.id));
  context.mock.timers.tick(501);
  assert.equal(restored.getBrowser(browserA)?.access.state, 'sign-in-required');
  assert.equal(
    restored.browserGrantRevision(browserA, replacement.id),
    undefined,
  );
});

void it('records a reported extension removal for its exact grant after sign-out and restart', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  context.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  const session = { id: '1'.repeat(64), expiresAt: 100_000 };
  const otherSession = { ...session, id: '2'.repeat(64) };
  assert.equal(store.authorizeBrowser(browserA, session, 10), 'enrolled');
  assert.equal(store.authorizeBrowser(browserB, otherSession, 10), 'enrolled');
  store.seen({ thread: task }, 'tabs', browserA);
  const previous = store.browserGrantRevision(browserA, session.id);
  const independent = store.browserGrantRevision(browserB, otherSession.id);
  assert.ok(previous);
  assert.ok(independent);
  assert.equal(store.issueBrowserUninstallKey(browserB, previous), undefined);
  const key = store.issueBrowserUninstallKey(browserA, previous);
  assert.ok(key);
  const restored = reopen();
  assert.equal(restored.issueBrowserUninstallKey(browserA, previous), key);
  assert.equal(restored.expireBrowserGrantSession(session.id), true);
  assert.equal(restored.browserGrantRevision(browserA, session.id), undefined);
  assert.equal(restored.reportBrowserUninstall(key), browserA);
  assert.equal(restored.reportBrowserUninstall(key), null);
  assert.equal(
    reopen().getBrowser(browserA)?.access.removalReason,
    'uninstall-reported',
  );
  assert.equal(restored.getBrowser(browserA)?.access.state, 'removed');
  assert.equal(restored.getBrowser(browserA)?.online, false);
  assert.ok(restored.getChat(task));
  assert.equal(
    restored.browserGrantRevision(browserB, otherSession.id),
    independent,
  );
});

void it('ignores an uninstall report after re-enrollment or account reset', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  context.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  const session = { id: '1'.repeat(64), expiresAt: 100_000 };
  assert.equal(store.authorizeBrowser(browserA, session, 10), 'enrolled');
  const previous = store.browserGrantRevision(browserA, session.id);
  assert.ok(previous);
  const oldKey = store.issueBrowserUninstallKey(browserA, previous);
  assert.ok(oldKey);
  assert.equal(store.authorizeBrowser(browserA, session, 11), 'reauthorized');
  const current = store.browserGrantRevision(browserA, session.id);
  assert.ok(current);
  const currentKey = store.issueBrowserUninstallKey(browserA, current);
  assert.ok(currentKey);
  assert.notEqual(currentKey, oldKey);
  assert.equal(store.reportBrowserUninstall(oldKey), null);
  assert.equal(store.getBrowser(browserA)?.access.state, 'authorized');
  const generation = store.generation();
  store.clear();
  const recreated = reopen();
  assert.notEqual(recreated.generation(), generation);
  assert.equal(recreated.authorizeBrowser(browserA, session, 12), 'enrolled');
  assert.equal(recreated.reportBrowserUninstall(currentKey), null);
  assert.equal(recreated.getBrowser(browserA)?.access.state, 'authorized');
});

void it('exposes browser protocol status only to compatible snapshot readers', async (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  context.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  const session = { id: '1'.repeat(64), expiresAt: Date.now() + 10_000 };
  assert.equal(store.authorizeBrowser(browserA, session, 1), 'enrolled');
  assert.equal(store.authorizeBrowser(browserB, session, 1), 'enrolled');
  const report = {
    reportedProtocol: String(Number(browserProtocol) - 1),
    extensionVersion: '0.85.0',
  };
  store.recordBrowserProtocolAttempt(browserB, report);
  assert.equal(
    store.assignBrowserDefaultName(browserA, 'me@example.test'),
    true,
  );
  const revision = store.browserGrantRevision(browserA, session.id);
  assert.ok(revision);
  const key = store.issueBrowserUninstallKey(browserA, revision);
  assert.ok(key);
  assert.equal(store.reportBrowserUninstall(key), browserA);
  const legacySnapshot = monitorSnapshotSchema.extend({
    browsers: z.array(legacyMonitorBrowserSchema),
  });
  const files = { forgetScope: () => undefined };
  const image = () => Promise.reject(new Error('No image requested.'));
  for (const [chat, version] of [
    [task, null],
    [otherTask, '1'],
    ['c'.repeat(32), browserMetadataVersion],
  ] as const) {
    store.seen({ thread: chat }, 'tabs', browserA);
    const state = new URL('https://monitor.example/monitor/state');
    const deletion = new URL('https://monitor.example/monitor/delete');
    if (version !== null) {
      state.searchParams.set(browserMetadataQuery, version);
      deletion.searchParams.set(browserMetadataQuery, version);
    }
    const refresh = new Request(state);
    const remove = new Request(deletion, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat,
        createdRevision: creationRevision(store, chat),
      }),
    });
    for (const request of [refresh, remove]) {
      const response = await monitorResponse(request, store, [], image, files);
      assert.equal(response.status, 200);
      const value: unknown = await response.json();
      if (version === null) legacySnapshot.parse(value);
      const { browsers } = monitorSnapshotSchema.parse(value);
      const browser = browsers.find(({ id }) => id === browserA);
      assert.equal(browser?.access.state, 'removed');
      assert.equal(
        browser.naming.defaultName,
        version === null ? undefined : 'me@example.test',
      );
      assert.equal(
        browser.access.removalReason,
        version === null ? undefined : 'uninstall-reported',
      );
      const incompatible = browsers.find(({ id }) => id === browserB);
      assert.equal(incompatible?.online, false);
      assert.deepEqual(
        incompatible.protocolMismatch,
        version === browserMetadataVersion
          ? {
              ...report,
              requiredProtocol: browserProtocol,
              attemptedAt: Date.now(),
            }
          : undefined,
      );
    }
    assert.equal(store.getChat(chat), null);
  }
});

void it('renames only known browsers and preserves offline edits, resets, and newer saves across reconnect', (context) => {
  const { database, store, reopen } = fixture();
  const foreign = fixture(false, 'account-b');
  context.after(() => {
    database.close();
    foreign.database.close();
  });
  store.browser(browserA, '0.83.0', false, 'mac');
  foreign.store.browser(browserA, '0.83.0', true, 'mac');
  const initial = store.getBrowser(browserA);
  assert.ok(initial);
  const rename = {
    browser: browserA,
    nickname: ' Work Chrome ',
    revision: initial.naming.revision,
  };
  for (const nickname of ['   ', 'x'.repeat(49), 'Work\u202e Chrome'])
    assert.throws(() => store.renameBrowser({ ...rename, nickname }));
  assert.deepEqual(store.renameBrowser({ ...rename, browser: browserB }), {
    status: 'missing',
  });
  assert.equal(store.getBrowser(browserB), null);
  const saved = store.renameBrowser(rename);
  assert.equal(saved.status, 'saved');
  assert.ok(saved.browser.naming);
  assert.equal(saved.browser.naming.nickname, 'Work Chrome');
  assert.equal(saved.browser.lastSeen, initial.lastSeen);
  assert.equal(saved.browser.online, false);
  assert.notEqual(saved.browser.naming.revision, initial.naming.revision);
  assert.deepEqual(store.renameBrowser({ ...rename, nickname: 'Old write' }), {
    status: 'conflict',
    browser: saved.browser,
  });
  assert.equal(foreign.store.getBrowser(browserA)?.naming.nickname, null);

  const restored = reopen();
  restored.browser(browserA, '0.82.0', true);
  const reconnected = restored.getBrowser(browserA);
  assert.ok(reconnected);
  assert.deepEqual(reconnected.naming, saved.browser.naming);
  const reset = restored.renameBrowser({
    browser: browserA,
    nickname: null,
    revision: reconnected.naming.revision,
  });
  assert.equal(reset.status, 'saved');
  restored.browser(browserA, '0.83.0', true, 'mac');
  assert.equal(restored.getBrowser(browserA)?.naming.nickname, null);
  assert.equal(restored.renameBrowser(rename).status, 'conflict');
});

void it('rejects an edit when the browser record expires and the same UUID later returns', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  store.browser(browserA, '0.83.0', false);
  const initial = store.getBrowser(browserA);
  assert.ok(initial);
  const edit = {
    browser: browserA,
    nickname: 'Old edit',
    revision: initial.naming.revision,
  };
  store.expire(initial.lastSeen + 1, [], initial.lastSeen + retentionMs + 1);
  assert.deepEqual(store.renameBrowser(edit), { status: 'missing' });
  store.browser(browserA, '0.83.0', true);
  assert.equal(store.renameBrowser(edit).status, 'conflict');
  assert.equal(store.getBrowser(browserA)?.naming.nickname, null);
});

void it('assigns stable account-scoped Chrome names independently of nicknames and presence', (context) => {
  const { database, store, reopen } = fixture();
  const foreign = fixture(false, 'account-b');
  context.after(() => {
    database.close();
    foreign.database.close();
  });
  const third = crypto.randomUUID();
  const otherIdentity = crypto.randomUUID();
  for (const id of [browserA, browserB, third, otherIdentity])
    store.browser(id, '', false);
  const browser = store.getBrowser(browserA);
  assert.ok(browser);
  const renamed = store.renameBrowser({
    browser: browserA,
    nickname: 'Work laptop',
    revision: browser.naming.revision,
  });
  assert.equal(renamed.status, 'saved');

  assert.equal(
    store.assignBrowserDefaultName(browserA, 'Me@Example.test'),
    true,
  );
  assert.equal(
    store.assignBrowserDefaultName(browserB, 'me@example.test'),
    true,
  );
  assert.equal(store.assignBrowserDefaultName(third, 'me@example.test'), true);
  assert.equal(
    store.assignBrowserDefaultName(otherIdentity, 'other@example.test'),
    true,
  );
  assert.equal(
    store.assignBrowserDefaultName(crypto.randomUUID(), 'me@example.test'),
    false,
  );
  foreign.store.browser(browserA, '', false);
  foreign.store.assignBrowserDefaultName(browserA, 'me@example.test');

  const restored = reopen();
  restored.browser(browserA, '0.84.0', true, 'mac');
  assert.equal(
    restored.assignBrowserDefaultName(browserA, 'changed@example.test'),
    false,
  );
  const current = restored.getBrowser(browserA);
  assert.ok(current);
  assert.equal(current.naming.nickname, 'Work laptop');
  assert.equal(current.naming.defaultName, 'me@example.test');
  assert.equal(
    restored.getBrowser(browserB)?.naming.defaultName,
    'me@example.test - Device 2',
  );
  assert.equal(
    restored.getBrowser(third)?.naming.defaultName,
    'me@example.test - Device 3',
  );
  assert.equal(
    restored.getBrowser(otherIdentity)?.naming.defaultName,
    'other@example.test',
  );
  assert.equal(
    foreign.store.getBrowser(browserA)?.naming.defaultName,
    'me@example.test',
  );

  const reset = browserRenameResultSchema.parse(
    restored.renameBrowser({
      browser: browserA,
      nickname: null,
      revision: current.naming.revision,
    }),
  );
  assert.equal(reset.status, 'saved');
  assert.equal(reset.browser.naming.nickname, null);
  assert.equal(reset.browser.naming.defaultName, 'me@example.test');
});

void it('setup recognizes only an active grant for this session, even with the socket offline', async (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const session = { id: 'a'.repeat(64), expiresAt: Date.now() + 60_000 };
  const read = async (id: string) =>
    (
      await monitorResponse(
        new Request(
          `https://browser${browserEnrollmentStatusPath}?browser=${browserA}`,
          { headers: { 'X-Ventrilo-Session': id } },
        ),
        store,
        [],
        () => assert.fail('unexpected image'),
        noFiles,
      )
    ).status;
  assert.equal(await read(session.id), 404);
  assert.equal(
    store.authorizeBrowser(browserA, session, Math.floor(Date.now() / 1000)),
    'enrolled',
  );
  assert.equal(await read(session.id), 204);
  assert.equal(await read('b'.repeat(64)), 404);
  store.expireBrowserGrantSession(session.id);
  assert.equal(await read(session.id), 404);
});

void it('preserves browser rename acknowledgements for both viewer shapes and fences account replacement', async (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const image = () =>
    Promise.reject(new Error('Browser naming must not fetch an image.'));
  store.browser(browserA, '0.83.0', true, 'win');
  assert.equal(
    store.assignBrowserDefaultName(browserA, 'me@example.test'),
    true,
  );
  const original = store.getBrowser(browserA);
  assert.ok(original);
  async function snapshot() {
    const url = new URL(
      `https://monitor.example/monitor/state?${browserMetadataQuery}=1`,
    );
    const response = await monitorResponse(
      new Request(url),
      store,
      [],
      image,
      noFiles,
    );
    assert.equal(response.status, 200);
    return monitorSnapshotSchema.parse(await response.json());
  }
  assert.deepEqual((await snapshot()).browsers, [
    { ...original, online: false },
  ]);

  const edit = {
    browser: browserA,
    nickname: 'Field Chrome',
    revision: original.naming.revision,
  };
  const renameRequest = (optedIn = false) => {
    const url = new URL(`https://monitor.example${browserRenamePath}`);
    if (optedIn) url.searchParams.set(browserMetadataQuery, '1');
    return new Request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(edit),
    });
  };
  const stale = await monitorResponse(
    renameRequest(),
    store,
    [],
    image,
    noFiles,
    monitorStaleResponse,
  );
  assert.equal(stale.status, 410);
  assert.equal(store.getBrowser(browserA)?.naming.nickname, null);
  const response = await monitorResponse(
    renameRequest(),
    store,
    [],
    image,
    noFiles,
  );
  assert.equal(response.status, 200);
  const renamed = browserRenameResultSchema.parse(await response.json());
  assert.equal(renamed.status, 'saved');
  assert.equal(renamed.browser.online, false);
  legacyMonitorBrowserSchema.parse(renamed.browser);
  assert.equal(renamed.browser.naming.nickname, edit.nickname);
  const conflictResponse = await monitorResponse(
    renameRequest(true),
    store,
    [],
    image,
    noFiles,
  );
  assert.equal(conflictResponse.status, 200);
  const conflict = browserRenameResultSchema.parse(
    await conflictResponse.json(),
  );
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.browser.naming.defaultName, 'me@example.test');
  assert.equal((await snapshot()).browsers[0]?.naming.nickname, edit.nickname);
});

void it('records requests once without changing the saved task or reported state', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  connectFixture(database, store, {
    thread: task,
    task: 'Plan a trip',
    agent: 'Codex',
    chat_url: null,
  });
  assert.equal(store.getChat(task)?.activity, null);
  const request = crypto.randomUUID();
  store.seen({ thread: task }, 'tabs', browserA, request);
  assert.equal(store.getChat(task)?.task, 'Plan a trip');
  assert.deepEqual(store.getChat(task)?.report, workingReport);
  assert.equal(store.getChat(task)?.activity?.state, 'running');
  assert.throws(
    () => store.seen({ thread: task }, 'tabs', browserA, request),
    /already admitted/u,
  );
  store.finish(request, 'completed');
  assert.equal(store.getChat(task)?.activity?.state, 'completed');
  assert.deepEqual(store.getChat(task)?.report, workingReport);
});

void it('keeps unavailable capture metadata outside the legacy upload body', () => {
  const input = {
    request: crypto.randomUUID(),
    policy_revision: 0,
    observation: {
      state: 'unavailable',
      title: '',
      url: '',
      reason: 'Queue full',
    },
  } as const;
  const { url, body } = captureUpload(
    'https://monitor.example',
    input,
    'queue',
  );
  assert.equal(url.searchParams.get('capture_reason'), 'queue');
  assert.deepEqual(JSON.parse(body), input);
});

void it('upgrades retained requests and refreshes call and capture status independently', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const first = crypto.randomUUID();
  store.seen({ thread: task }, 'click', browserA, first);
  store.finish(first, 'failed');
  database.exec(
    'ALTER TABLE cloud_monitor_v1_requests DROP COLUMN capture_reason',
  );
  const upgraded = reopen();
  const old = upgraded.calls(task).calls[0];
  assert.equal(old?.id, first);
  assert.equal(old.reason, null);
  const id = crypto.randomUUID();
  upgraded.seen({ thread: task }, 'see_page', browserA, id);
  function current() {
    const call = upgraded.calls(task).calls[0];
    assert.equal(call?.id, id);
    return [call.status, call.capture];
  }
  assert.deepEqual(current(), ['running', 'pending']);
  upgraded.finish(id, 'completed');
  assert.deepEqual(current(), ['completed', 'pending']);
  upgraded.capture(browserA, id, observation(browserA));
  assert.deepEqual(current(), ['completed', 'published']);
  upgraded.capture(
    browserA,
    first,
    { state: 'unavailable', title: '', url: '', reason: 'No page' },
    'no-page',
  );
  assert.equal(reopen().calls(task).calls[1]?.reason, 'no-page');
});

void it('keeps capture gaps with their calls and orders by admission even when receipts arrive late', async (context) => {
  const { database, store, reopen } = fixture(true);
  context.after(() => {
    database.close();
  });
  const first = crypto.randomUUID();
  const gap = crypto.randomUUID();
  const latest = crypto.randomUUID();
  const frame = observation(browserA);
  const lastFrame = observation(browserB);
  store.seen({ thread: task }, 'see_page', browserA, first);
  store.seen(
    {
      thread: task,
      caption_title: 'Check price',
      caption: 'Verify the final cost before comparing offers.',
    },
    'click',
    browserA,
    gap,
  );
  store.seen({ thread: task }, 'open_link', browserB, latest);
  store.capture(
    browserA,
    gap,
    {
      state: 'unavailable',
      title: 'private',
      url: 'https://example.test',
      reason: 'Diagnostic with private details',
    },
    'queue',
  );
  store.capture(browserB, latest, lastFrame);
  store.capture(browserA, first, frame);
  for (const id of [first, gap, latest]) store.finish(id, 'completed');
  assert.equal(store.getChat(task)?.issue, null);
  const restored = reopen();
  const response = await monitorResponse(
    new Request(`https://monitor.example/monitor/history?chat=${task}&calls=1`),
    restored,
    [],
    () => Promise.reject(new Error('Call log must not request an image.')),
    { forgetScope: () => undefined },
  );
  assert.equal(response.status, 200);
  const page = callPageSchema.parse(await response.json());
  assert.deepEqual(
    page.calls.map((c) => [c.id, c.status, c.capture, c.reason]),
    [
      [latest, 'completed', 'published', null],
      [gap, 'completed', 'unavailable', 'queue'],
      [first, 'completed', 'published', null],
    ],
  );
  assert.deepEqual(
    callPageSchema.parse({
      ...page,
      future: true,
      calls: page.calls.map((call) => ({ ...call, future: 1 })),
    }),
    page,
  );
  assert.equal(page.calls[1]?.caption_title, 'Check price');
  assert.equal(page.calls[1].receivedAt, null);
  assert.equal(
    page.calls[2]?.receivedAt,
    restored.image(frame.file.file_id)?.observedAt,
  );
  assert.deepEqual(
    restored.calls(task, undefined, browserA).calls.map((c) => c.id),
    [gap, first],
  );
  database
    .prepare(
      "UPDATE cloud_monitor_v1_requests SET capture_reason = 'future' WHERE id = ?",
    )
    .run(gap);
  assert.deepEqual(
    restored.calls(task).calls.map((c) => [c.id, c.reason]),
    [
      [latest, null],
      [gap, null],
      [first, null],
    ],
  );
  assert.equal(restored.history(task).entries.length, 2);
  restored.deleteChat(task, creationRevision(restored, task));
  assert.deepEqual(restored.calls(task), { calls: [], before: null });
});

void it('paginates the selected agent including failed calls with no capture report', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const ids = Array.from({ length: 61 }, () => crypto.randomUUID());
  for (const id of ids) {
    store.seen({ thread: task }, 'open_link', browserA, id);
    store.finish(id, 'failed');
  }
  const first = store.calls(task);
  assert.equal(first.calls.length, 60);
  assert.ok(first.before);
  assert.equal(first.calls[0]?.status, 'failed');
  assert.equal(first.calls[0].capture, 'pending');
  assert.equal(first.calls[0].reason, null);
  const last = store.calls(task, first.before);
  assert.equal(last.before, null);
  assert.deepEqual(
    [...first.calls, ...last.calls].map((c) => c.id),
    ids.reverse(),
  );
  assert.throws(() => store.calls(task, '{}'));
});

void it('binds file receipts to the admitted producer browser and returns metadata only', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const requestA = crypto.randomUUID();
  const requestB = crypto.randomUUID();
  const imageA = observation(browserA);
  const imageB = observation(browserB);
  store.seen({ thread: task }, 'see_page', browserA, requestA);
  store.seen({ thread: task }, 'click', browserB, requestB);
  assert.throws(() => {
    store.capture(browserB, requestA, imageB);
  }, /admitted browser request/u);
  assert.throws(() => {
    store.capture(browserA, requestA, imageB);
  }, /another browser/u);
  assert.equal(store.snapshot([]).usage.images, 0);
  store.capture(browserA, requestA, imageA);
  store.capture(browserB, requestB, imageB);
  const fileA = imageA.file;
  assert.equal(store.image(requestA), null);
  const receipt = store.image(fileA.file_id);
  assert.ok(receipt);
  assert.equal(receipt.browser, browserA);
  assert.equal(receipt.file_name, fileA.file_name);
  assert.equal(receipt.sha256, fileA.sha256);
  assert.equal(receipt.bytes, fileA.size_bytes);
  assert.equal('png' in receipt, false);
  assert.equal('content_base64' in receipt, false);
  assert.equal(store.getChat(task, browserA)?.latestImage?.id, fileA.file_id);
  assert.deepEqual(
    store.history(task, undefined, browserA).entries.map((entry) => entry.id),
    [fileA.file_id],
  );
  assert.deepEqual(
    store.history(task, undefined, browserB).entries.map((entry) => entry.id),
    [imageB.file.file_id],
  );
  const foreign = fixture(false, 'account-b');
  context.after(() => {
    foreign.database.close();
  });
  assert.equal(foreign.store.image(fileA.file_id), null);
  assert.equal(store.image(crypto.randomUUID()), null);
});

void it('accepts an identical receipt once and rejects changed metadata or byte-bearing observations', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const request = crypto.randomUUID();
  const image = observation(browserA);
  store.seen({ thread: task }, 'see_page', browserA, request);
  store.capture(browserA, request, image);
  store.capture(browserA, request, image);
  assert.equal(store.snapshot([]).usage.images, 1);
  assert.throws(() => {
    store.capture(browserA, request, {
      ...image,
      file: { ...image.file, sha256: 'b'.repeat(64) },
    });
  }, /differs/u);
  assert.equal(
    monitorObservationSchema.safeParse({ ...image, png: 'not accepted' })
      .success,
    false,
  );
  assert.equal(
    monitorObservationSchema.safeParse({
      ...image,
      file: { ...image.file, mime_type: 'text/plain' },
    }).success,
    false,
  );
  assert.equal(
    monitorObservationSchema.safeParse({
      ...image,
      file: { ...image.file, size_bytes: 3 * 1024 * 1024 + 1 },
    }).success,
    false,
  );
});

void it('keeps the newest capture metadata when older observations arrive later', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const older = crypto.randomUUID();
  const newer = crypto.randomUUID();
  const image = observation(browserA);
  store.seen({ thread: task }, 'see_page', browserA, older);
  store.seen({ thread: task }, 'click', browserA, newer);
  store.capture(browserA, newer, image);
  store.capture(browserA, older, {
    state: 'unavailable',
    title: '',
    url: '',
    reason: 'Older capture unavailable',
  });
  assert.equal(store.getChat(task)?.latestImage?.id, image.file.file_id);
  assert.equal(store.getChat(task)?.issue, null);
});

void it('returns where each request acted, how it ended and the view it supplied', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const viewA = crypto.randomUUID();
  const viewB = crypto.randomUUID();
  const seen = crypto.randomUUID();
  const click = crypto.randomUUID();
  const points = [{ x: 10, y: 20 }];
  store.seen({ thread: task }, 'see_page', browserA, seen);
  store.capture(browserA, seen, observation(browserA));
  store.finish(seen, 'completed', {
    view: viewA,
    attempted: true,
  });
  store.seen({ thread: task }, 'click', browserA, click, {
    view: viewA,
    points,
  });
  // The request in flight is on the chat before any step records it.
  const running = store.getChat(task);
  assert.deepEqual(running?.activity?.action, { view: viewA, points });
  assert.equal(running.activity.state, 'running');
  assert.equal(running.latestImage?.view, viewA);
  assert.equal(running.latestImage.action, null);
  store.capture(browserA, click, observation(browserA));
  store.finish(click, 'failed', {
    view: viewB,
    attempted: true,
  });
  const [latest, first] = store.history(task).entries;
  assert.deepEqual(
    [first?.status, first?.view, first?.action],
    ['completed', viewA, null],
  );
  assert.deepEqual(
    [latest?.status, latest?.view, latest?.action],
    ['failed', viewB, { view: viewA, points }],
  );
  // A request known to have attempted no input did not act: it keeps no
  // action, while one whose outcome is unknown does.
  const refused = crypto.randomUUID();
  const uncertain = crypto.randomUUID();
  store.seen({ thread: task }, 'click', browserA, refused, {
    view: viewB,
    points,
  });
  store.finish(refused, 'failed', {
    view: null,
    attempted: false,
  });
  assert.equal(store.getChat(task)?.activity?.action, null);
  store.seen({ thread: task }, 'click', browserA, uncertain, {
    view: viewB,
    points,
  });
  store.finish(uncertain, 'unknown');
  assert.deepEqual(store.getChat(task)?.activity?.action, {
    view: viewB,
    points,
  });
});

void it('requires a valid agent declaration at registration and keeps it across calls and reopens', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const registration = {
    thread: task,
    task: 'Plan a trip',
    agent: 'Gemini',
    chat_url: null,
  };
  assert.throws(() => {
    connectFixture(database, store, { ...registration, agent: '' });
  });
  assert.equal(store.getChat(task), null);
  connectFixture(database, store, registration);
  store.seen({ thread: task }, 'tabs', browserA);
  connectFixture(database, store, { ...registration, thread: otherTask });
  assert.equal(store.getChat(task)?.agent, 'Gemini');
  assert.equal(
    store.snapshot([]).chats.length,
    2,
    'a shared agent identifier must not merge task histories',
  );
  const restored = reopen();
  assert.equal(restored.getChat(task)?.agent, 'Gemini');
  assert.equal(restored.claimInvitation(task), true);
  assert.equal(restored.claimInvitation(task), false);
});

void it('returns the full current monitor contract on state and detail reads without feature flags', async (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const { thread } = registeredWorker(store, task);
  const worker = registeredWorker(store, otherTask, { parent_activity: task });
  store.browser(browserA, '0.83.0', false, 'mac');
  store.pin({ chat: thread, pinned: true });
  const request = (path: string) =>
    monitorResponse(
      new Request(`https://mcp.ventrilo.ai/monitor/${path}`),
      store,
      [],
      () => Promise.reject(new Error('No image requested.')),
      noFiles,
    );
  const snapshot = monitorSnapshotSchema.parse(
    await (await request('state')).json(),
  );
  assert.equal(snapshot.tasksEpoch, store.tasksEpoch());
  assert.equal(snapshot.chats[0]?.pinned, true);
  assert.equal(snapshot.browsers[0]?.naming.platform, 'mac');
  const detail = monitorChatDetailSchema.parse(
    await (await request(`chat?chat=${worker.thread}`)).json(),
  );
  assert.equal(detail.tasksEpoch, snapshot.tasksEpoch);
  assert.equal(detail.chat.worker?.parent, thread);
  assert.equal(detail.chat.task, otherTask);
  assert.deepEqual(detail.chat.report, workingReport);
  assert.equal(detail.chat.agent, 'Codex');
  assert.equal(detail.chat.chat_url, 'https://claude.ai/chat/' + otherTask);
});

void it('keeps state, detail and deletion replies readable by a legacy viewer when an agent stopped', async (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const { thread, session_id } = registeredWorker(store, task);
  changeTask(store, thread, 'stop');
  const result = store.track({
    kind: 'update',
    session_id,
    activity: task,
    report: { state: 'stopped' },
    stop_id: controlOf(store, thread).stop_id,
  });
  assert.equal(result.state, 'linked');

  const preHostChat = monitorChatSchema.omit({ host: true });
  const legacyChat = preHostChat.omit({ control: true }).extend({
    report: activityReportSchema
      .refine((report) => report.state !== 'stopped')
      .nullable(),
  });
  const legacySnapshot = monitorSnapshotSchema
    .omit({ generation: true })
    .extend({
      chats: z.array(legacyChat),
    });
  const legacyDetail = monitorChatDetailSchema.extend({ chat: legacyChat });
  const historicalControl = activityControlSchema.extend({
    state: z.enum(['working', 'halted']),
  });
  const historicalChat = preHostChat.extend({
    control: historicalControl.optional(),
  });
  const historicalSnapshot = monitorSnapshotSchema.extend({
    chats: z.array(historicalChat),
  });
  const historicalDetail = monitorChatDetailSchema.extend({
    chat: historicalChat,
  });
  const preHostSnapshot = monitorSnapshotSchema.extend({
    chats: z.array(preHostChat),
  });
  const preHostDetail = monitorChatDetailSchema.extend({
    chat: preHostChat,
  });
  const legacy = {
    state: undefined,
    detail: legacyDetail,
    snapshot: legacySnapshot,
  };
  const historical = {
    state: 'halted',
    detail: historicalDetail,
    snapshot: historicalSnapshot,
  };
  const preHost = {
    state: 'stopped',
    detail: preHostDetail,
    snapshot: preHostSnapshot,
  };
  const projections = {
    '1': legacy,
    '2': historical,
    '3': historical,
    '4': preHost,
    '5': preHost,
    '6': preHost,
  };
  for (const version of [null, '1', '2', '3', '4', '5', '6'] as const) {
    const projection = version === null ? legacy : projections[version];
    const disposable = registeredWorker(store, workerActivity());
    async function read(path: string, init?: RequestInit): Promise<unknown> {
      const url = new URL(`https://monitor.example/monitor/${path}`);
      // A viewer that already knows browser metadata still needs to opt in to activity controls.
      url.searchParams.set(browserMetadataQuery, '1');
      if (version !== null) url.searchParams.set(activityControlQuery, version);
      const response = await monitorResponse(
        new Request(url, init),
        store,
        [],
        () => Promise.reject(new Error('No image requested.')),
        {
          forgetScope: (chat) => {
            assert.equal(chat, disposable.thread);
          },
        },
      );
      assert.equal(response.status, 200);
      return response.json();
    }
    function checkChat(
      chat:
        | z.infer<typeof historicalChat>
        | z.infer<typeof preHostChat>
        | MonitorChat
        | undefined,
    ): void {
      assert.equal(chat?.id, thread);
      assert.equal(chat.control?.state, projection.state);
      assert.equal(chat.control?.stop_id, undefined);
      assert.deepEqual(
        chat.report,
        projection.state === undefined ? null : { state: 'stopped' },
      );
    }
    const detail = await read(`chat?chat=${thread}`);
    const state = await read('state');
    const deletion = await read('delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat: disposable.thread,
        createdRevision: creationRevision(store, disposable.thread),
      }),
    });
    checkChat(projection.detail.parse(detail).chat);
    for (const snapshot of [state, deletion]) {
      const parsed = projection.snapshot.parse(snapshot);
      assert.equal(
        'generation' in parsed ? parsed.generation : undefined,
        version === '3' || version === '4' || version === '5' || version === '6'
          ? store.generation()
          : undefined,
      );
      checkChat(parsed.chats.find((chat) => chat.id === thread));
    }
  }
});

void it('connect persists agent and destination; a missing or deleted registration cannot admit browser work', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  assert.equal(store.activityWorkRejection(task)?.code, 'activity-unavailable');
  store.seen({ thread: task }, 'browsers', null);
  assert.equal(store.activityWorkRejection(task)?.code, 'activity-unavailable');
  const chat_url = 'https://claude.ai/code/session_example';
  connectFixture(database, store, {
    thread: task,
    agent: 'Claude',
    task: 'Research flights',
    chat_url,
  });
  assert.equal(store.activityWorkRejection(task), undefined);
  const restored = reopen();
  assert.equal(restored.activityWorkRejection(task), undefined);
  restored.seen({ thread: task }, 'tabs', browserA);
  assert.equal(restored.getChat(task)?.chat_url, chat_url);
  assert.equal(restored.getChat(task)?.chat_url, chat_url);
  const foreign = fixture(false, 'account-b');
  context.after(() => {
    foreign.database.close();
  });
  assert.equal(
    foreign.store.activityWorkRejection(task)?.code,
    'activity-unavailable',
  );
  restored.deleteChat(task, creationRevision(restored, task));
  assert.equal(
    restored.activityWorkRejection(task)?.code,
    'activity-unavailable',
  );
});

void it('hides unsupported saved automatic links and lets a supported link replace one', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const unsupported = 'https://chatgpt.com.example.test/c/chat';
  const registration = {
    thread: task,
    agent: 'ChatGPT',
    task: 'Plan a trip',
    chat_url: unsupported,
  };
  connectFixture(database, store, registration);
  assert.equal(store.getChat(task)?.chat_url, null);

  // Simulate an automatic link stored by a Worker predating the allowlist.
  database
    .prepare('UPDATE cloud_monitor_v1_chats SET chat_url = ? WHERE id = ?')
    .run(unsupported, task);
  database.exec('DROP TABLE cloud_monitor_v1_task_projection');
  const cachedEpoch = store.snapshot([]).tasksEpoch;
  const restored = reopen();
  assert.equal(restored.getChat(task)?.chat_url, null);
  assert.equal(restored.snapshot([]).chats[0]?.chat_url, null);
  assert.equal(restored.snapshot([]).tasksEpoch, cachedEpoch + 1);
  assert.equal(reopen().snapshot([]).tasksEpoch, cachedEpoch + 1);
  connectFixture(database, restored, { ...registration, chat_url: null });
  assert.equal(restored.getChat(task)?.chat_url, null);
  // Hiding an existing bookmark does not erase it during registration.
  assert.equal(
    database
      .prepare('SELECT chat_url FROM cloud_monitor_v1_chats WHERE id = ?')
      .get(task)?.['chat_url'],
    unsupported,
  );

  const supported = 'https://chatgpt.com/c/private-chat';
  connectFixture(database, restored, { ...registration, chat_url: supported });
  assert.equal(restored.getChat(task)?.chat_url, supported);
  connectFixture(database, restored, registration);
  assert.equal(restored.getChat(task)?.chat_url, supported);
});

void it('manual chat links are account-local, editable, and removable', async (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  connectFixture(database, store, {
    thread: task,
    agent: 'ChatGPT',
    task: 'Plan a trip',
    chat_url: null,
  });
  const destination = 'https://example.test/chat/private-chat';
  const response = await monitorResponse(
    new Request('https://mcp.ventrilo.ai/monitor/chat-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat: task, chat_url: destination }),
    }),
    store,
    [],
    () => Promise.reject(new Error('No image requested.')),
    noFiles,
  );
  assert.equal(response.status, 200);
  assert.equal(store.getChat(task)?.chat_url, destination);
  assert.throws(() => {
    store.linkChat({ chat: otherTask, chat_url: destination });
  }, /not found/u);
  const state = await monitorResponse(
    new Request('https://mcp.ventrilo.ai/monitor/state'),
    store,
    [],
    () => Promise.reject(new Error('No image requested.')),
    noFiles,
  );
  const linked = monitorSnapshotSchema.parse(await state.json());
  const chat = linked.chats[0];
  assert.ok(chat);
  assert.equal(chat.agent, 'ChatGPT');
  assert.equal(chat.chat_url, destination);
  connectFixture(database, store, {
    thread: task,
    agent: 'ChatGPT',
    task: 'Plan a trip',
    chat_url: 'https://chatgpt.com/c/private-chat',
  });
  assert.equal(store.getChat(task)?.chat_url, destination);
  store.linkChat({
    chat: task,
    chat_url: 'codex://threads/58468bb5-12f4-4215-bd95-1dd34a984709',
  });
  assert.ok(store.getChat(task)?.chat_url?.startsWith('codex:'));
  store.linkChat({ chat: task, chat_url: null });
  assert.equal(store.getChat(task)?.chat_url, null);
});

void it('chat destinations reject executable schemes, credential URLs and invalid Codex thread links', () => {
  for (const url of [
    'javascript:alert(1)',
    'data:text/html,hello',
    'http://chatgpt.com/c/chat',
    'https://user:secret@chatgpt.com/c/chat',
    'codex://threads/new',
    'codex://threads/58468bb5-12f4-4215-bd95-1dd34a984709?prompt=hello',
    'codex://other/58468bb5-12f4-4215-bd95-1dd34a984709',
  ])
    assert.equal(chatUrlSchema.safeParse(url).success, false, url);
});

void it('persists pin state across reopen, archiving, observations', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  store.seen({ thread: task }, 'browsers', null);
  store.seen({ thread: otherTask }, 'browsers', null);
  assert.equal(store.getChat(task)?.pinned, false);
  store.pin({ chat: task, pinned: true });
  store.visibility(task, true);
  store.seen({ thread: task }, 'tabs', browserA);
  const recovered = reopen();
  assert.equal(recovered.getChat(task)?.pinned, true);
  assert.equal(recovered.getChat(task)?.hidden, true);
  assert.equal(recovered.getChat(otherTask)?.pinned, false);
  recovered.pin({ chat: task, pinned: false });
  assert.equal(reopen().getChat(task)?.pinned, false);
  assert.throws(() => {
    recovered.pin({ chat: 'c'.repeat(32), pinned: true });
  }, /not found/u);
  assert.throws(() => {
    recovered.pin({ chat: task, pinned: 'yes' });
  });
  assert.equal(recovered.getChat(task)?.pinned, false);
});

void it('deletes only selected activity metadata and fences erased requests without invalidating other captures', (context) => {
  const { database, store, storage, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  store.browser(browserA, '0.81.0', true);
  const request = crypto.randomUUID();
  const pending = crypto.randomUUID();
  const unrelated = crypto.randomUUID();
  connectFixture(database, store, {
    thread: task,
    agent: 'Codex',
    task: 'Disposable task',
    chat_url: 'https://example.test/chat',
  });
  store.seen({ thread: task }, 'click', browserA, request, {
    view: crypto.randomUUID(),
    points: [{ x: 1, y: 2 }],
  });
  store.seen({ thread: task }, 'see_page', browserA, pending);
  store.seen({ thread: otherTask }, 'see_page', browserA, unrelated);
  const image = observation(browserA);
  store.capture(browserA, request, image);
  assert.equal(store.claimInvitation(task), true);
  store.pin({ chat: task, pinned: true });
  store.visibility(task, true);
  const files = new LocalFileStore(storage);
  seedLegacyFile(database, image.file, task);
  const foreign = fixture(false, 'account-b');
  context.after(() => {
    foreign.database.close();
  });
  foreign.store.seen({ thread: task }, 'browsers', null);
  const foreignBefore = foreign.store.snapshot([]);
  const unrelatedBefore = store.getChat(otherTask);
  const browserBefore = store.getBrowser(browserA);

  const tasksEpoch = store.tasksEpoch();
  store.deleteChat(task, creationRevision(store, task));
  assert.equal(store.tasksEpoch(), tasksEpoch + 1);
  assert.equal(store.getChat(task), null);
  assert.deepEqual(store.history(task).entries, []);
  assert.equal(store.image(image.file.file_id), null);
  assert.deepEqual(store.getChat(otherTask), unrelatedBefore);
  assert.deepEqual(store.getBrowser(browserA), browserBefore);
  assert.deepEqual(files.find(image.file.file_id), image.file);
  assert.deepEqual(foreign.store.snapshot([]), foreignBefore);
  const recovered = reopen();
  assert.equal(recovered.tasksEpoch(), tasksEpoch + 1);
  for (const id of [request, pending]) {
    assert.doesNotThrow(() => {
      recovered.finish(id, 'completed', {
        view: crypto.randomUUID(),
        attempted: true,
      });
    });
    assert.throws(() => {
      recovered.capture(browserA, id, observation(browserA));
    }, /admitted browser request/u);
    assert.throws(
      () => recovered.seen({ thread: task }, 'click', browserA, id),
      /already admitted/u,
    );
  }
  assert.equal(recovered.getChat(task), null);
  assert.throws(() => {
    recovered.finish(crypto.randomUUID(), 'completed');
  }, /not admitted/u);
  assert.throws(() => {
    recovered.deleteChat(task, 0);
  }, /not found/u);
  assert.equal(recovered.tasksEpoch(), tasksEpoch + 1);
  for (const table of ['requests', 'actions', 'images', 'invitations']) {
    const query =
      table === 'actions'
        ? 'SELECT * FROM cloud_monitor_v1_actions'
        : `SELECT * FROM cloud_monitor_v1_${table} WHERE chat = ?`;
    const rows =
      table === 'actions'
        ? database.prepare(query).all()
        : database.prepare(query).all(task);
    assert.deepEqual(rows, []);
  }
  recovered.capture(browserA, unrelated, observation(browserA));
  assert.equal(recovered.getChat(otherTask)?.latestImage?.thread, otherTask);
  recovered.finish(unrelated, 'completed');
  assert.equal(recovered.getChat(otherTask)?.activity?.state, 'completed');
  assert.equal(
    recovered.activityWorkRejection(task)?.code,
    'activity-unavailable',
  );
  connectFixture(database, recovered, {
    thread: task,
    agent: 'Codex',
    task: 'New activity',
    chat_url: null,
  });
  assert.equal(recovered.getChat(task)?.task, 'New activity');
  assert.equal(recovered.getChat(task)?.pinned, false);
  assert.equal(recovered.getChat(task)?.hidden, false);
  recovered.finish(pending, 'completed');
  assert.equal(recovered.getChat(task)?.latestImage, null);
});

void it('card actions return full deletion snapshots and require the task creation revision', async (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  connectFixture(database, store, {
    thread: task,
    task: 'Disposable',
    agent: 'Codex',
    chat_url: null,
  });
  const image = () => Promise.reject(new Error('No image requested.'));
  const forgotten: string[] = [];
  const request = (path: string, body?: unknown) =>
    monitorResponse(
      new Request(`https://mcp.ventrilo.ai/monitor/${path}`, {
        ...(body === undefined
          ? {}
          : {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            }),
      }),
      store,
      [],
      image,
      { forgetScope: (chat) => forgotten.push(chat) },
    );
  const beforePin = store.tasksEpoch();
  const pinned = await request('pin', { chat: task, pinned: true });
  assert.deepEqual(await pinned.json(), { accepted: true });
  const current = monitorSnapshotSchema.parse(
    await (await request('state')).json(),
  );
  assert.equal(current.tasksEpoch, beforePin + 1);
  assert.equal(current.chats[0]?.pinned, true);
  const invalid = await request('delete', { chat: task, browser: browserA });
  assert.equal(invalid.status, 409);
  assert.equal(store.getChat(task)?.pinned, true);
  const removed = monitorSnapshotSchema.parse(
    await (
      await request('delete', {
        chat: task,
        createdRevision: creationRevision(store, task),
      })
    ).json(),
  );
  assert.equal(removed.tasksEpoch, beforePin + 2);
  assert.deepEqual(removed.chats, []);
});

void it('loads older pinned activities on the first page and paginates the complete account without duplicates', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const ids: string[] = [];
  for (let index = 1; index <= 405; index++) {
    const id = index.toString(16).padStart(32, '0');
    ids.push(id);
    store.seen({ thread: id }, 'browsers', null);
    database
      .prepare('UPDATE cloud_monitor_v1_chats SET last_at = ? WHERE id = ?')
      .run(index, id);
  }
  const oldest = ids[0];
  const second = ids[1];
  assert.ok(oldest !== undefined && second !== undefined);
  store.pin({ chat: oldest, pinned: true });
  store.pin({ chat: second, pinned: true });
  const recovered = reopen();
  let page = recovered.snapshot([]);
  assert.deepEqual(
    page.chats.slice(0, 2).map((chat) => chat.id),
    [second, oldest],
  );
  const all = page.chats.map((chat) => chat.id);
  for (let pages = 0; page.before !== null && pages < 3; pages++) {
    page = recovered.snapshot([], page.before);
    all.push(...page.chats.map((chat) => chat.id));
  }
  assert.equal(page.before, null);
  assert.equal(all.length, 405);
  assert.equal(new Set(all).size, 405);
  assert.deepEqual(new Set(all), new Set(ids));
});

void it('adds pin metadata to a persisted pre-pin activity without resetting shipped metadata', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  connectFixture(database, store, {
    thread: task,
    agent: 'Claude',
    task: 'Pre-pin task',
    chat_url: 'https://claude.ai/chat/example',
  });
  store.visibility(task, true);
  // Recreate the shipped pre-pin table shape around a persisted activity.
  database.exec('DROP INDEX cloud_monitor_v1_chat_pin_order');
  database.exec('ALTER TABLE cloud_monitor_v1_chats DROP COLUMN pinned');
  database.exec(
    'ALTER TABLE cloud_monitor_v1_chats DROP COLUMN created_revision',
  );
  const recovered = reopen();
  const chat = recovered.getChat(task);
  assert.ok(chat !== null);
  assert.equal(chat.pinned, false);
  assert.equal(chat.createdRevision, 0);
  assert.equal(chat.hidden, true);
  assert.equal(chat.agent, 'Claude');
  assert.equal(chat.task, 'Pre-pin task');
  assert.equal(chat.chat_url, 'https://claude.ai/chat/example');
  recovered.pin({ chat: task, pinned: true });
  assert.equal(reopen().getChat(task)?.pinned, true);
  assert.equal(reopen().getChat(task)?.createdRevision, 0);
});

void it('saves a step caption on its request and reports it on its image', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const uncaptioned = crypto.randomUUID();
  const before = observation(browserA);
  store.seen({ thread: task }, 'see_page', browserA, uncaptioned);
  store.capture(browserA, uncaptioned, before);
  // Recreate the shipped pre-caption request table around a saved image.
  database.exec('ALTER TABLE cloud_monitor_v1_requests DROP COLUMN caption');
  database.exec(
    'ALTER TABLE cloud_monitor_v1_requests DROP COLUMN caption_title',
  );
  const recovered = reopen();
  assert.partialDeepStrictEqual(recovered.image(before.file.file_id), {
    caption_title: null,
    caption: null,
    attached_file: null,
  });
  const captioned = crypto.randomUUID();
  const after = observation(browserA);
  recovered.seen(
    {
      thread: task,
      caption_title: '  Sorted results ',
      caption: 'Sorting homes by nightly price, highest first.',
    },
    'click',
    browserA,
    captioned,
  );
  recovered.capture(browserA, captioned, after);
  const caption = {
    caption_title: 'Sorted results',
    caption: 'Sorting homes by nightly price, highest first.',
  };
  assert.partialDeepStrictEqual(recovered.image(after.file.file_id), caption);
  assert.partialDeepStrictEqual(recovered.getChat(task)?.latestImage, caption);
  assert.deepEqual(
    recovered.history(task).entries.map(({ caption_title, caption }) => ({
      caption_title,
      caption,
    })),
    [caption, { caption_title: null, caption: null }],
  );
  for (const words of [
    { caption_title: ' ' },
    { caption_title: 'x'.repeat(41) },
    { caption: 'x'.repeat(201) },
  ])
    assert.throws(() =>
      recovered.seen({ thread: task, ...words }, 'click', browserA),
    );
});

void it('saves the file an attachment step used and reports it on its image', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const before = observation(browserA);
  const plain = crypto.randomUUID();
  store.seen({ thread: task }, 'see_page', browserA, plain);
  store.capture(browserA, plain, before);
  // Recreate the shipped request table, which had no attached file.
  database.exec(
    'ALTER TABLE cloud_monitor_v1_requests DROP COLUMN attached_file',
  );
  const recovered = reopen();
  assert.equal(recovered.image(before.file.file_id)?.attached_file, null);
  const attached = {
    file_name: 'report.pdf',
    size_bytes: 52,
    sha256: 'b'.repeat(64),
  };
  const attach = crypto.randomUUID();
  const after = observation(browserA);
  recovered.seen(
    { thread: task },
    'upload_file',
    browserA,
    attach,
    null,
    undefined,
    attached,
  );
  recovered.capture(browserA, attach, after);
  assert.deepEqual(
    recovered.image(after.file.file_id)?.attached_file,
    attached,
  );
  assert.deepEqual(
    recovered.getChat(task)?.latestImage?.attached_file,
    attached,
  );
  assert.deepEqual(
    recovered.history(task).entries.map((entry) => entry.attached_file),
    [attached, null],
  );
  assert.throws(() =>
    recovered.seen(
      { thread: task },
      'upload_file',
      browserA,
      crypto.randomUUID(),
      null,
      undefined,
      { ...attached, sha256: 'not a checksum' },
    ),
  );
});

void it('sends step captions only to viewers that know them', async (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const request = crypto.randomUUID();
  const attached = {
    file_name: 'report.pdf',
    size_bytes: 52,
    sha256: 'a'.repeat(64),
  };
  store.seen(
    { thread: task, caption_title: 'Sorted results', caption: 'Sorting.' },
    'upload_file',
    browserA,
    request,
    null,
    undefined,
    attached,
  );
  store.capture(browserA, request, observation(browserA));
  async function read(path: string, version: string | null): Promise<unknown> {
    const url = new URL(`https://monitor.example/monitor/${path}`);
    if (version !== null) url.searchParams.set(activityControlQuery, version);
    const response = await monitorResponse(
      new Request(url),
      store,
      [],
      () => Promise.reject(new Error('No image requested.')),
      { forgetScope: () => undefined },
    );
    assert.equal(response.status, 200);
    return response.json();
  }
  // Already-open viewers validate history entries strictly.
  const preCaption = historyEntrySchema.omit({
    caption_title: true,
    caption: true,
    attached_file: true,
  });
  const preAttachment = historyEntrySchema.omit({ attached_file: true });
  for (const [version, entry] of [
    [null, preCaption],
    ['2', preCaption],
    ['3', preCaption],
    ['4', preCaption],
    ['5', preAttachment],
    ['6', historyEntrySchema],
  ] as const) {
    const state = z
      .object({
        chats: z.array(z.object({ latestImage: entry.strict() })),
      })
      .parse(await read('state', version));
    assert.equal(state.chats.length, 1);
    const history = z
      .strictObject({ entries: z.array(entry.strict()) })
      .loose()
      .parse(await read(`history?chat=${task}`, version));
    assert.equal(history.entries.length, 1);
    const detail = z
      .object({ chat: z.object({ latestImage: entry.strict() }) })
      .parse(await read(`chat?chat=${task}`, version));
    assert.equal(detail.chat.latestImage.operation, 'upload_file');
  }
  const current = historyPageSchema.parse(
    await read(`history?chat=${task}`, activityControlVersion),
  );
  assert.partialDeepStrictEqual(current.entries[0], {
    caption_title: 'Sorted results',
    caption: 'Sorting.',
    attached_file: attached,
  });
  const detail = monitorChatDetailSchema.parse(
    await read(`chat?chat=${task}`, activityControlVersion),
  );
  assert.equal(detail.chat.latestImage?.caption_title, 'Sorted results');
});

void it('invalidates cached task pages for user metadata edits without changing capture history', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  connectFixture(database, store, {
    thread: task,
    task: 'Disposable task',
    agent: 'Codex',
    chat_url: null,
  });
  const request = crypto.randomUUID();
  store.seen({ thread: task }, 'see_page', browserA, request);
  let revision = store.tasksEpoch();
  const edits = [
    () => {
      store.pin({ chat: task, pinned: true });
    },
    () => {
      store.pin({ chat: task, pinned: false });
    },
    () => {
      store.visibility(task, true);
    },
    () => {
      store.visibility(task, false);
    },
    () => {
      store.visibility(task, true);
    },
    () => {
      store.visibility(task, false);
    },
    () => {
      store.linkChat({ chat: task, chat_url: 'https://example.test/chat' });
    },
    () => {
      store.linkChat({ chat: task, chat_url: null });
    },
  ];
  for (const edit of edits) {
    edit();
    assert.equal(store.tasksEpoch(), ++revision);
  }
  assert.equal(reopen().tasksEpoch(), revision);
  const missing = 'd'.repeat(32);
  const invalidEdits = [
    () => {
      store.pin({ chat: missing, pinned: true });
    },
    () => {
      store.pin({ chat: task, pinned: 'yes' });
    },
    () => {
      store.visibility(missing, true);
    },
    () => {
      store.visibility('invalid', true);
    },
    () => {
      store.linkChat({ chat: missing, chat_url: null });
    },
    () => {
      store.linkChat({ chat: task, chat_url: 'javascript:alert(1)' });
    },
  ];
  for (const edit of invalidEdits) {
    assert.throws(edit);
    assert.equal(store.tasksEpoch(), revision);
  }
  assert.equal(store.getChat(task)?.pinned, false);
  assert.equal(store.getChat(task)?.hidden, false);
  store.capture(browserA, request, observation(browserA));
  store.finish(request, 'completed');
  assert.equal(store.getChat(task)?.activity?.state, 'completed');
  assert.equal(store.getChat(task)?.latestImage?.thread, task);
  assert.equal(store.tasksEpoch(), revision);

  database.exec(
    `CREATE TRIGGER refuse_task_revision BEFORE UPDATE ON cloud_monitor_v1_tasks_epoch BEGIN SELECT RAISE(ABORT, 'fixture revision failure'); END`,
  );
  assert.throws(() => {
    store.pin({ chat: task, pinned: true });
  }, /fixture revision failure/u);
  assert.equal(
    store.getChat(task)?.pinned,
    false,
    'a failed revision update must roll back its task edit',
  );
  assert.equal(store.tasksEpoch(), revision);
});

void it('stamps activity creation with a stable revision and distinguishes same-millisecond delete and reconnect', (context) => {
  context.mock.method(Date, 'now', () => 1000);
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const connection = {
    thread: task,
    agent: 'Codex',
    task: 'Disposable task',
    chat_url: null,
  };
  connectFixture(database, store, connection);
  const original = store.getChat(task);
  assert.ok(original !== null);
  assert.equal(original.createdRevision, 0);
  const metadataEdits = [
    () => {
      store.pin({ chat: task, pinned: true });
    },
    () => {
      store.visibility(task, true);
    },
    () => {
      store.visibility(task, false);
    },
    () => {
      store.linkChat({ chat: task, chat_url: 'https://example.test/chat' });
    },
    () => {
      connectFixture(database, store, {
        ...connection,
        task: 'Updated task',
      });
    },
    () => {
      store.seen({ thread: task }, 'tabs', browserA);
    },
  ];
  for (const edit of metadataEdits) {
    edit();
    assert.equal(
      store.getChat(task)?.createdRevision,
      original.createdRevision,
    );
  }
  assert.equal(
    reopen().getChat(task)?.createdRevision,
    original.createdRevision,
  );
  store.deleteChat(task, creationRevision(store, task));
  const nextRevision = store.tasksEpoch();
  connectFixture(database, store, connection);
  const recreated = store.getChat(task);
  assert.ok(recreated !== null);
  assert.equal(
    recreated.firstAt,
    original.firstAt,
    'wall time cannot identify record replacement',
  );
  assert.equal(recreated.createdRevision, nextRevision);
  assert.ok(recreated.createdRevision > original.createdRevision);
  assert.equal(reopen().getChat(task)?.createdRevision, nextRevision);
  store.deleteChat(task, creationRevision(store, task));
  connectFixture(database, store, connection);
  assert.ok(
    (store.getChat(task)?.createdRevision ?? -1) > recreated.createdRevision,
  );
});

void it('exact activity handles survive reopen without native identity and are account-local', (context) => {
  const { database, store, reopen } = fixture();
  const foreign = fixture(false, 'account-b');
  context.after(() => {
    database.close();
    foreign.database.close();
  });
  const first = store.track({
    kind: 'connect',
    ...registrationDetails,
    activity: task,
    native: null,
  });
  assert.equal(first.state, 'linked');
  const lookup = { kind: 'resolve', activity: task, native: null };
  assert.deepEqual(reopen().track(lookup), first);
  for (const missing of [
    store.track({ ...lookup, activity: otherTask }),
    foreign.store.track(lookup),
  ]) {
    assert.equal(missing.state, 'rejected');
    assert.equal(missing.code, 'activity-unavailable');
    assert.match(missing.message, /exact activity_id/u);
  }
});

void it('native conversations separate and conflict rejection cannot rebind an activity', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const first = store.track({
    kind: 'connect',
    ...registrationDetails,
    activity: task,
    native,
  });
  assert.equal(first.state, 'linked');
  assert.deepEqual(
    store.track({
      kind: 'connect',
      ...registrationDetails,
      activity: otherTask,
      native,
    }),
    first,
  );
  const second = store.track({
    kind: 'connect',
    ...registrationDetails,
    activity: 'c'.repeat(32),
    native: 'codex:' + otherTask,
  });
  assert.equal(second.state, 'linked');
  assert.notDeepEqual(second, first);
  assert.equal(
    store.track({
      kind: 'resolve',
      activity: task,
      native: 'codex:' + otherTask,
    }).state,
    'rejected',
  );
  const missing = store.track({
    kind: 'resolve',
    activity: 'f'.repeat(32),
    native: 'codex:' + otherTask,
  });
  assert.equal(missing.state, 'rejected');
  assert.equal(missing.code, 'activity-unavailable');
  assert.deepEqual(
    store.track({ kind: 'resolve', activity: task, native }),
    first,
  );
  store.expire(Date.now() + 1, [], Date.now());
  assert.equal(
    store.track({
      kind: 'resolve',
      activity: task,
      native,
    }).state,
    'rejected',
  );
});
void it('deleting a tracked session invalidates its activities and manually removed links stay removed', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const registration = {
    kind: 'connect',
    activity: task,
    native,
    agent: 'Codex',
    task: 'Task',
    chat_url: 'codex://threads/58468bb5-12f4-4215-bd95-1dd34a984709',
  };
  const result = store.track(registration);
  assert.equal(result.state, 'linked');
  assert.equal(store.getChat(result.thread)?.chat_url, registration.chat_url);
  store.linkChat({ chat: result.thread, chat_url: null });
  assert.equal(
    store.track({
      ...registration,
      activity: workerActivity(),
    }).state,
    'linked',
  );
  assert.equal(store.getChat(result.thread)?.chat_url, null);
  store.deleteChat(result.thread, creationRevision(store, result.thread));
  const deleted = store.track({
    kind: 'resolve',
    activity: task,
    native,
  });
  assert.equal(deleted.state, 'rejected');
  assert.equal(deleted.code, 'activity-unavailable');
  const fresh = store.track({ ...registration, activity: otherTask });
  assert.equal(fresh.state, 'linked');
  assert.notEqual(fresh.thread, result.thread);
});

void it('registers a worker and its metadata atomically without admitting a fake step', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const root = registeredWorker(store, task, { native });
  const worker = {
    kind: 'connect',
    activity: otherTask,
    parent_activity: task,
    native,
    agent: 'Codex',
    task: 'Compare trains',
    chat_url: null,
  };
  const lookup = {
    kind: 'resolve',
    activity: worker.activity,
    native,
  };
  const snapshot = store.snapshot([]);
  database.exec(`CREATE TRIGGER abort_worker_registration
    BEFORE UPDATE OF agent_name ON cloud_monitor_v1_chats
    BEGIN SELECT RAISE(ABORT, 'Registration write failed'); END`);
  assert.throws(() => store.track(worker), /Registration write failed/u);
  assert.equal(store.track(lookup).state, 'rejected');
  assert.deepEqual(store.snapshot([]), snapshot);
  assert.equal(
    database
      .prepare('SELECT count(*) AS workers FROM cloud_monitor_v1_workers')
      .get()?.['workers'],
    0,
  );
  database.exec('DROP TRIGGER abort_worker_registration');

  const registered = store.track(worker);
  assert.equal(registered.state, 'linked');
  assert.equal(registered.task, worker.task);
  assert.deepEqual(registered.report, workingReport);
  assert.deepEqual(store.track(lookup), registered);
  assert.equal(store.getChat(registered.thread)?.activity, null);
  assert.equal(store.getChat(registered.thread)?.worker?.parent, root.thread);
});

void it('migrates old task text while leaving the model’s previous state explicitly unknown', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const activity = registeredWorker(store, task, { task: 'A'.repeat(160) });
  database.exec(
    `DROP TRIGGER IF EXISTS cloud_monitor_v1_clear_done_note;
    ALTER TABLE cloud_monitor_v1_chats DROP COLUMN activity_report;
    ALTER TABLE cloud_monitor_v1_chats DROP COLUMN recovery_activity_id`,
  );
  const description = 'B'.repeat(1200);
  database
    .prepare(
      'UPDATE cloud_monitor_v1_chats SET label = ?, description = ? WHERE id = ?',
    )
    .run('A'.repeat(160), description, activity.thread);
  const migrated = reopen();
  const expected = { task: `${'A'.repeat(160)}\n${description}`, report: null };
  assert.deepEqual(
    migrated.track({
      kind: 'resolve',
      activity: task,
      native: null,
    }),
    { ...activity, ...expected },
  );
  const chat = monitorSnapshotSchema.parse(migrated.snapshot([])).chats[0];
  assert.ok(chat);
  assert.equal(chat.task, expected.task);
  assert.equal(chat.report, null);
  assert.deepEqual(reopen().getChat(activity.thread), chat);
  assert.deepEqual(
    {
      ...database
        .prepare(
          'SELECT label, description FROM cloud_monitor_v1_chats WHERE id = ?',
        )
        .get(activity.thread),
    },
    { label: 'A'.repeat(160), description },
  );
});

void it('reads edits made by an older Worker after a new-format task write', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const label = '🚝'.repeat(80);
  const sentence = label + ' Compare reserved and flexible fares.';
  const binding = registeredWorker(store, task, { task: sentence });
  assert.equal(binding.task, sentence);
  assert.equal(
    database
      .prepare('SELECT label FROM cloud_monitor_v1_chats WHERE id = ?')
      .get(binding.thread)?.['label'],
    label,
  );

  database
    .prepare(
      'UPDATE cloud_monitor_v1_chats SET label = ?, description = ? WHERE id = ?',
    )
    .run('Compare flights', 'Use refundable tickets.', binding.thread);
  const migrated = reopen();
  const expected = 'Compare flights\nUse refundable tickets.';
  assert.equal(migrated.getChat(binding.thread)?.task, expected);
  assert.deepEqual(
    migrated.track({
      kind: 'resolve',
      activity: task,
      native: null,
    }),
    { ...binding, task: expected },
  );
});

void it('refreshes the reused stream on connect and starts working when the task changes', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const root = registeredWorker(store, task, {
    native,
    task: 'Compare trains.',
  });
  const repeat = registeredWorker(store, otherTask, {
    native,
    task: 'Compare trains.',
  });
  assert.deepEqual(repeat.report, workingReport);

  const cutoff = Date.now() - retentionMs;
  database
    .prepare('UPDATE cloud_monitor_v1_chats SET last_at = ? WHERE id = ?')
    .run(cutoff - 1, root.thread);
  const nextActivity = workerActivity();
  const next = registeredWorker(store, nextActivity, {
    native,
    task: 'Compare hotels.',
  });
  assert.equal(next.thread, root.thread);
  assert.deepEqual(next.report, workingReport);
  store.expire(cutoff, [], Date.now());
  const chat = store.getChat(root.thread);
  assert.ok(chat);
  assert.equal(chat.task, 'Compare hotels.');
  assert.ok(chat.lastAt > cutoff);
  assert.equal(chat.activity, null);
  assert.deepEqual(
    store.track({
      kind: 'resolve',
      activity: nextActivity,
      native,
    }),
    next,
  );
});

void it('patches task and reported state independently, without changing observations, history or bookmarks', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const binding = registeredWorker(store, task, {
    native: 'codex:' + task,
    task: 'Find apartments for a May move.',
  });
  store.pin({ chat: binding.thread, pinned: true });
  store.linkChat({
    chat: binding.thread,
    chat_url: 'https://example.com/original-chat',
  });
  const request = crypto.randomUUID();
  store.seen({ thread: binding.thread }, 'see_page', browserA, request);
  store.capture(browserA, request, observation(browserA));
  store.finish(request, 'completed');

  const before = store.getChat(binding.thread);
  assert.ok(before);
  const epoch = store.tasksEpoch();
  const update = {
    kind: 'update',
    session_id: binding.session_id,
    activity: task,
  };
  const revisedTask =
    'Compare insured movers for May within the original budget.';
  assert.deepEqual(store.track({ ...update, task: revisedTask }), {
    ...binding,
    task: revisedTask,
    report: workingReport,
  });
  const help = {
    state: 'needs_help',
    note: 'Sign in to the mover’s portal.',
  } as const;
  const stopped = { revision: before.createdRevision, state: 'stopped' };
  const terminal = {
    ...binding,
    task: revisedTask,
    report: help,
    control: stopped,
  };
  assert.deepEqual(store.track({ ...update, report: help }), terminal);
  assert.deepEqual(reopen().getChat(binding.thread), {
    ...before,
    task: revisedTask,
    report: help,
    control: stopped,
  });
  assert.equal(store.tasksEpoch(), epoch + 2);
  assert.deepEqual(store.track({ ...update, report: help }), terminal);
  assert.equal(store.tasksEpoch(), epoch + 2, 'duplicate reports are no-ops');
  assert.throws(() => store.track(update));
  assert.throws(() => store.track({ ...update, task: '   ' }));
  assert.throws(() =>
    store.track({ ...update, report: { state: 'needs_help' } }),
  );
  assert.throws(() =>
    store.track({ ...update, report: { state: 'paused', note: 'Friday' } }),
  );
  assert.equal(store.activityWorkRejection(binding.thread), undefined);
  assert.deepEqual(store.track({ ...update, report: workingReport }), {
    ...binding,
    task: revisedTask,
  });
  assert.deepEqual(store.getChat(binding.thread)?.activity, before.activity);
  store.deleteChat(binding.thread, creationRevision(store, binding.thread));
  assert.equal(store.track({ ...update, report: help }).state, 'rejected');
  assert.equal(store.getChat(binding.thread), null);
});

void it('expires steps, screenshot records, tasks and idle browsers by their own age and keeps everything newer', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const thirdTask = 'c'.repeat(32);
  const step = (
    chat: string,
    file: ReturnType<typeof crypto.randomUUID> | null,
    browser = browserA,
  ): string => {
    const id = crypto.randomUUID();
    store.seen({ thread: chat }, 'see_page', browser, id);
    if (file !== null) store.capture(browser, id, observation(browser, file));
    store.finish(id, 'completed');
    return id;
  };
  const age = (request: string, at: number): void => {
    database
      .prepare('UPDATE cloud_monitor_v1_requests SET at = ? WHERE id = ?')
      .run(at, request);
    database
      .prepare(
        `UPDATE cloud_monitor_v1_images SET observed_at = ? WHERE seq =
        (SELECT seq FROM cloud_monitor_v1_requests WHERE id = ?)`,
      )
      .run(at, request);
  };
  const now = Date.now();
  const cutoff = now - retentionMs;
  const [oldImage, newImage, staleImage, lastOldImage] = [
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
  ];
  // One task with an old and a new step; one task last used before the cutoff;
  // one recent task whose only screenshot is old.
  age(step(task, oldImage), cutoff - 1);
  step(task, newImage);
  age(step(otherTask, staleImage), cutoff - 1);
  database
    .prepare('UPDATE cloud_monitor_v1_chats SET last_at = ? WHERE id = ?')
    .run(cutoff - 1, otherTask);
  // A registered task last used before the cutoff, with its session ticket.
  const activity = 'd'.repeat(32);
  const session = store.track({
    kind: 'connect',
    native: null,
    activity,
    agent: 'Codex',
    task: 'Old registered task',
    chat_url: null,
  });
  assert.equal(session.state, 'linked');
  database
    .prepare('UPDATE cloud_monitor_v1_chats SET last_at = ? WHERE id = ?')
    .run(cutoff - 1, session.thread);
  age(step(thirdTask, lastOldImage), cutoff - 1);
  step(thirdTask, null);
  store.browser(browserA, '0.82.0', false);
  store.browser(browserB, '0.82.0', true);
  database.prepare('UPDATE cloud_monitor_v1_browsers SET last_seen = 1').run();

  assert.equal(store.oldest(), 1);
  const tasksEpoch = store.tasksEpoch();
  store.expire(cutoff, [browserB], now);

  assert.equal(store.getChat(otherTask), null);
  // An expired task's ticket no longer resolves: the agent must connect again.
  assert.equal(store.getChat(session.thread), null);
  assert.equal(
    store.track({
      kind: 'resolve',
      native: null,
      activity,
    }).state,
    'rejected',
  );
  assert.equal(store.image(staleImage), null);
  assert.equal(store.image(oldImage), null);
  assert.deepEqual(
    store.history(task).entries.map((entry) => entry.id),
    [newImage],
  );
  assert.equal(store.getChat(task)?.latestImage?.id, newImage);
  // A recent task survives the loss of its only screenshot.
  assert.equal(store.getChat(thirdTask)?.latestImage, null);
  assert.equal(store.getChat(thirdTask)?.activity?.state, 'completed');
  // A connected installation counts as seen now; an idle one is forgotten.
  assert.equal(store.getBrowser(browserA), null);
  assert.equal(store.getBrowser(browserB)?.lastSeen, now);
  assert.equal(store.tasksEpoch(), tasksEpoch + 1);
  for (const [table, column] of [
    ['requests', 'at'],
    ['images', 'observed_at'],
  ])
    assert.equal(
      z
        .object({ count: z.int() })
        .parse(
          database
            .prepare(
              `SELECT COUNT(*) AS count FROM cloud_monitor_v1_${String(table)} WHERE ${String(column)} < ?`,
            )
            .get(cutoff),
        ).count,
      0,
    );
  // No action row outlives its step.
  assert.equal(
    z.object({ count: z.int() }).parse(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM cloud_monitor_v1_actions WHERE request NOT IN
            (SELECT id FROM cloud_monitor_v1_requests)`,
        )
        .get(),
    ).count,
    0,
  );
  const oldest = store.oldest();
  assert.ok(oldest !== null && oldest >= cutoff);

  // Nothing further is due: a second pass changes nothing.
  store.expire(cutoff, [browserB], now);
  assert.equal(store.tasksEpoch(), tasksEpoch + 1);
  assert.equal(store.getChat(task)?.latestImage?.id, newImage);

  // Once everything is past the period, nothing is kept and no alarm is due.
  store.expire(Date.now() + 1, [], Date.now());
  assert.equal(store.snapshot([]).chats.length, 0);
  assert.equal(store.snapshot([]).browsers.length, 0);
  assert.equal(store.oldest(), null);
});

void it('deleting a task forgets the files saved in it and no others', async (context) => {
  const { database, store, storage } = fixture();
  context.after(() => {
    database.close();
  });
  const files = new LocalFileStore(storage);
  const mine = observation(browserA).file;
  const theirs = observation(browserA).file;
  seedLegacyFile(database, mine, task);
  seedLegacyFile(database, theirs, otherTask);
  connectFixture(database, store, {
    thread: task,
    agent: 'Codex',
    task: 'Plan a trip',
    chat_url: null,
  });
  const response = await monitorResponse(
    new Request('https://mcp.ventrilo.ai/monitor/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat: task,
        createdRevision: creationRevision(store, task),
      }),
    }),
    store,
    [],
    () => Promise.reject(new Error('No image requested.')),
    files,
  );
  assert.equal(response.status, 200);
  assert.equal(store.getChat(task), null);
  assert.equal(files.find(mine.file_id), null);
  assert.deepEqual(files.find(theirs.file_id), theirs);
});

void it('counts an older grant toward retention only after its browser is gone', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  context.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  store.authorizeBrowser(
    browserA,
    { id: 'a'.repeat(64), expiresAt: 80_000 },
    10,
  );
  context.mock.timers.tick(500);
  store.browser(browserA, '1.0.6', false);
  store.browser(browserB, '1.0.6', false);
  assert.equal(store.oldest(), 10_500);
  database
    .prepare('DELETE FROM cloud_monitor_v1_browsers WHERE id = ?')
    .run(browserA);
  assert.equal(store.oldest(), 10_000);
  store.expire(10_001, [], Date.now());
  assert.equal(store.oldest(), 10_500);
});

void it('expires a session ticket that never got a task, and only once it is old enough', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const resolves = (activity: string): boolean =>
    database
      .prepare('SELECT 1 FROM cloud_monitor_v1_activities WHERE activity = ?')
      .get(activity) !== undefined;
  // An older two-step registration wrote the mapping without creating the task row.
  const abandoned = 'e'.repeat(32);
  const session = crypto.randomUUID();
  database
    .prepare(
      'INSERT INTO cloud_monitor_v1_sessions (session_id, thread, native, created_at) VALUES (?, ?, NULL, ?)',
    )
    .run(session, task, Date.now());
  database
    .prepare(
      'INSERT INTO cloud_monitor_v1_activities (activity, session_id, thread) VALUES (?, ?, ?)',
    )
    .run(abandoned, session, task);
  const now = Date.now();
  const cutoff = now - retentionMs;
  const made = store.oldest();
  assert.ok(made !== null && made >= cutoff);
  store.expire(cutoff, [], now);
  assert.equal(resolves(abandoned), true);

  database.prepare('UPDATE cloud_monitor_v1_sessions SET created_at = 1').run();
  assert.equal(store.oldest(), 1);
  store.expire(cutoff, [], now);
  assert.equal(resolves(abandoned), false);
  assert.equal(
    database.prepare('SELECT 1 FROM cloud_monitor_v1_sessions').get(),
    undefined,
  );
  assert.equal(store.oldest(), null);
});

void it('a step stops being admitted when its task is deleted or expires', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const id = crypto.randomUUID();
  store.seen({ thread: task }, 'see_page', browserA, id);
  assert.equal(store.admitted(id), true);
  assert.equal(store.admitted(crypto.randomUUID()), false);
  store.deleteChat(task, creationRevision(store, task));
  assert.equal(store.admitted(id), false);
  const next = crypto.randomUUID();
  store.seen({ thread: task }, 'see_page', browserA, next);
  store.expire(Date.now() + 1, [], Date.now());
  assert.equal(store.admitted(next), false);
});

void it('recreates monitor and file metadata with a new generation after scoped account erasure', (context) => {
  const { database, store, storage, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const generation = store.generation();
  assert.equal(z.uuid().parse(generation), generation);
  assert.equal(reopen().generation(), generation);
  store.seen({ thread: task }, 'tabs', browserA);
  store.deleteChat(task, creationRevision(store, task));
  assert.equal(reopen().generation(), generation);

  store.browser(browserA, '0.81.0', true);
  store.seen({ thread: task }, 'tabs', browserA);
  const file = observation(browserA).file;
  const files = new LocalFileStore(storage);
  seedLegacyFile(database, file, task);
  assert.deepEqual(files.find(file.file_id), file);
  database.exec('CREATE TABLE cloud_monitor_v1_commands (id TEXT PRIMARY KEY)');
  database.exec('CREATE TABLE local_file_v1_grants (id TEXT PRIMARY KEY)');
  database.exec(
    'CREATE TABLE browser_session_revocations (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)',
  );
  database.exec(
    "INSERT INTO browser_session_revocations VALUES ('session-a', 9999)",
  );

  storage.transactionSync(() => {
    store.clear();
    LocalFileStore.clear(storage);
  });
  const recreated = reopen();
  assert.notEqual(recreated.generation(), generation);
  assert.deepEqual(recreated.snapshot([]).chats, []);
  assert.deepEqual(recreated.snapshot([]).browsers, []);
  assert.equal(new LocalFileStore(storage).find(file.file_id), null);
  assert.equal(
    database
      .prepare(
        "SELECT name FROM sqlite_master WHERE name IN ('cloud_monitor_v1_commands', 'local_file_v1_grants')",
      )
      .get(),
    undefined,
  );
  assert.deepEqual(
    database
      .prepare('SELECT id, expires_at FROM browser_session_revocations')
      .all()
      .map((row) => ({ ...row })),
    [{ id: 'session-a', expires_at: 9999 }],
  );
});

void it('refuses a developer account schema requiring an explicit prelaunch reset', (context) => {
  const { database, storage } = fixture();
  context.after(() => {
    database.close();
  });
  database.exec('DROP TABLE cloud_monitor_v1_meta');
  database.exec(
    'CREATE TABLE cloud_monitor_v1_meta (singleton INTEGER PRIMARY KEY, account TEXT NOT NULL, epoch INTEGER NOT NULL)',
  );
  database.exec("INSERT INTO cloud_monitor_v1_meta VALUES (1, 'account-a', 0)");
  assert.throws(
    () => new MonitorStore({ storage }, 'account-a'),
    /Reset the developer account store/u,
  );
  assert.equal(
    database.prepare('SELECT account FROM cloud_monitor_v1_meta').get()?.[
      'account'
    ],
    'account-a',
  );
});

function registeredWorker(
  store: MonitorStore,
  activity: string,
  options: {
    native?: string | null;
    parent_activity?: string;
    task?: string;
  } = {},
) {
  const binding = store.track({
    kind: 'connect',
    activity,
    native: options.native ?? null,
    agent: 'Codex',
    task: options.task ?? activity,
    chat_url: 'https://claude.ai/chat/' + activity,
    ...(options.parent_activity === undefined
      ? {}
      : { parent_activity: options.parent_activity }),
  });
  assert.equal(binding.state, 'linked');
  return binding;
}

function workerActivity(): string {
  return crypto.randomUUID().replaceAll('-', '');
}

void it('reports the recorded OAuth app when Monitor stops an activity', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const app = {
    app_name: 'Research Client',
    app_domain: 'example.org',
    app_connection_key: 'a'.repeat(64),
  };
  const binding = store.track(
    {
      kind: 'connect',
      activity: task,
      native: null,
      ...registrationDetails,
      usage_client: 'Claude',
    },
    undefined,
    false,
    app,
  );
  assert.equal(binding.state, 'linked');
  const resumed = reopen();
  const [completed] = resumed.changeActivityControl({
    chat: binding.thread,
    createdRevision: creationRevision(resumed, binding.thread),
    action: 'stop',
  });
  assert.ok(completed);
  assert.equal(completed.outcome, 'stopped');
  assert.equal(completed.client, 'Claude');
  assert.deepEqual(completed.app, app);
});

void it('attributes browser usage to the same root incarnation across nested workers and stops', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const root = registeredWorker(store, task, { native });
  const child = workerActivity();
  registeredWorker(store, child, { native, parent_activity: task });
  const grandchild = workerActivity();
  registeredWorker(store, grandchild, { native, parent_activity: child });
  registeredWorker(store, otherTask);

  function analyticsRoot(activity: string, monitor = store) {
    const binding = monitor.track(
      { kind: 'resolve', activity, native: null },
      undefined,
      true,
    );
    assert.equal(binding.state, 'linked');
    return binding.analyticsRoot;
  }
  const first = analyticsRoot(task);
  assert.ok(first);
  assert.deepEqual(analyticsRoot(child), first);
  assert.deepEqual(analyticsRoot(grandchild), first);
  assert.deepEqual(analyticsRoot(task, reopen()), first);
  assert.notDeepEqual(analyticsRoot(otherTask), first);
  changeTask(store, root.thread, 'stop');
  assert.deepEqual(analyticsRoot(child), first);

  store.deleteChat(root.thread, creationRevision(store, root.thread));
  assert.equal(analyticsRoot(grandchild), undefined);
  const replacement = workerActivity();
  registeredWorker(store, replacement, { native });
  const newRoot = analyticsRoot(replacement);
  assert.ok(newRoot);
  assert.equal(newRoot.thread, first.thread);
  assert.notEqual(newRoot.revision, first.revision);
  assert.equal(analyticsRoot(grandchild), undefined);

  const generation = store.generation();
  store.clear();
  const reset = reopen();
  registeredWorker(reset, replacement, { native });
  assert.notEqual(reset.generation(), generation);
  assert.ok(analyticsRoot(replacement, reset));
});

function controlOf(store: MonitorStore, thread: string) {
  const control = store.findActivityControl(thread);
  assert.ok(control);
  return control;
}

function changeTask(store: MonitorStore, thread: string, action: 'stop') {
  const input = {
    chat: thread,
    createdRevision: creationRevision(store, thread),
    action,
  };
  store.changeActivityControl(input);
  return input;
}

void it('halts new file admission immediately and preserves an admitted file receipt', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const { thread, session_id } = registeredWorker(store, task);
  const file = {
    kind: 'begin_file',
    session_id,
    activity: task,
    operation: 'receive_file_bytes',
    request: crypto.randomUUID(),
    control_revision: controlOf(store, thread).revision,
  } as const;
  assert.equal(store.track(file).state, 'linked');
  changeTask(store, thread, 'stop');
  const stop = controlOf(store, thread);
  assert.equal(stop.state, 'stopped');
  assert.ok(stop.stop_id);
  const next = { ...file, request: crypto.randomUUID() };
  const blocked = store.track(next);
  assert.equal(blocked.state, 'rejected');
  assert.equal(blocked.code, 'activity-stopped');
  assert.deepEqual(blocked.control, stop);
  assert.equal(store.admitted(next.request), false);
  assert.equal(store.getChat(thread)?.activity?.state, 'running');

  const finished = store.track({
    kind: 'finish_file',
    thread,
    session_id,
    request: file.request,
    status: 'completed',
  });
  assert.equal(finished.state, 'linked');
  assert.deepEqual(finished.control, stop);
  assert.equal(store.getChat(thread)?.activity?.state, 'completed');
});

void it('delivers one family Stop and clears it independently for each active member', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const root = registeredWorker(store, task, { native });
  const worker = registeredWorker(store, otherTask, { parent_activity: task });
  const outsider = registeredWorker(store, workerActivity());
  const stop = changeTask(store, worker.thread, 'stop');
  const id = controlOf(reopen(), root.thread).stop_id;
  assert.ok(id);
  assert.equal(controlOf(store, worker.thread).stop_id, id);
  assert.equal(store.getChat(root.thread)?.control?.stop_id, undefined);
  assert.equal(store.activityWorkRejection(outsider.thread), undefined);
  const epoch = store.tasksEpoch();
  store.changeActivityControl(stop);
  assert.equal(store.tasksEpoch(), epoch);
  const acknowledgment = {
    kind: 'update',
    activity: otherTask,
    session_id: worker.session_id,
    report: { state: 'stopped', note: 'Saved the draft.' },
    stop_id: id,
  };
  const wrong = store.track({
    ...acknowledgment,
    stop_id: crypto.randomUUID(),
  });
  assert.equal(wrong.state, 'rejected');
  assert.equal(wrong.code, 'activity-control-changed');
  assert.equal(controlOf(store, root.thread).stop_id, id);

  const result = store.track(acknowledgment);
  assert.equal(result.state, 'linked');
  assert.deepEqual(result.report, acknowledgment.report);
  assert.deepEqual(store.getChat(root.thread)?.report, { state: 'stopped' });
  assert.equal(result.control?.stop_id, undefined);
  assert.equal(store.tasksEpoch(), epoch + 1);
  assert.deepEqual(store.track(acknowledgment), result);
  assert.equal(store.tasksEpoch(), epoch + 1);
  assert.equal(store.activityWorkRejection(worker.thread), undefined);
  assert.partialDeepStrictEqual(store.activityWorkRejection(root.thread), {
    code: 'activity-stopped',
    control: { stop_id: id },
  });
  for (const parent_activity of [task, otherTask]) {
    assert.deepEqual(
      store.track({
        kind: 'connect',
        activity: workerActivity(),
        parent_activity,
        native,
        ...registrationDetails,
      }),
      {
        state: 'rejected',
        code: 'activity-stopped',
        message: 'The user stopped this task.',
      },
    );
  }
  assert.equal(
    store.track({
      ...acknowledgment,
      activity: task,
      session_id: root.session_id,
    }).state,
    'linked',
  );
  for (const { thread } of [root, worker]) {
    assert.equal(controlOf(reopen(), thread).state, 'stopped');
    assert.equal(controlOf(store, thread).stop_id, undefined);
    assert.equal(store.activityWorkRejection(thread), undefined);
  }
  const lateWorker = store.track({
    kind: 'connect',
    activity: workerActivity(),
    parent_activity: task,
    native: null,
    ...registrationDetails,
  });
  assert.equal(lateWorker.state, 'linked');
});

void it('applies a late Stop to working descendants while preserving an earlier completion', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const { thread, session_id } = registeredWorker(store, task, {
    native: 'codex:' + task,
  });
  const worker = registeredWorker(store, otherTask, { parent_activity: task });
  const helpWorkerActivity = workerActivity();
  const completedChild = registeredWorker(store, helpWorkerActivity, {
    parent_activity: task,
  });
  const help = { state: 'needs_help', note: 'Sign in to the portal.' };
  const childUpdate = {
    kind: 'update',
    activity: helpWorkerActivity,
    session_id: completedChild.session_id,
    report: help,
  };
  const reported = store.track(childUpdate);
  assert.equal(reported.state, 'linked');
  const stop = {
    chat: thread,
    createdRevision: creationRevision(store, thread),
    action: 'stop',
  };
  const done = store.track({
    kind: 'update',
    activity: task,
    session_id,
    report: { state: 'done' },
  });
  assert.equal(done.state, 'linked');
  assert.equal(done.control?.state, 'stopped');
  assert.equal(store.activityWorkRejection(worker.thread), undefined);
  assert.equal(store.getChat(thread)?.control?.can_stop, true);
  assert.equal(
    store.track({
      kind: 'connect',
      activity: workerActivity(),
      parent_activity: otherTask,
      native: null,
      ...registrationDetails,
    }).state,
    'linked',
  );
  store.changeActivityControl(stop);
  assert.deepEqual(store.getChat(thread)?.report, { state: 'done' });
  const stopId = controlOf(store, worker.thread).stop_id;
  assert.ok(stopId);
  assert.equal(controlOf(store, thread).stop_id, undefined);
  assert.equal(store.getChat(thread)?.control?.can_stop, undefined);
  assert.equal(store.activityWorkRejection(thread), undefined);
  const blocked = store.activityWorkRejection(worker.thread);
  assert.equal(blocked?.code, 'activity-stopped');
  assert.ok(blocked.control?.stop_id);
  assert.deepEqual(store.getChat(completedChild.thread)?.report, help);
  assert.equal(controlOf(store, completedChild.thread).stop_id, undefined);
  const epoch = store.tasksEpoch();
  assert.equal(store.track(childUpdate).state, 'linked');
  assert.equal(store.tasksEpoch(), epoch);
  assert.equal(
    store.track({
      kind: 'update',
      activity: otherTask,
      session_id: worker.session_id,
      report: { state: 'stopped' },
      stop_id: stopId,
    }).state,
    'linked',
  );
  assert.deepEqual(store.getChat(thread)?.report, { state: 'done' });
  assert.equal(store.activityWorkRejection(thread), undefined);
  assert.equal(store.track(childUpdate).state, 'linked');
});
// The Monitor derives a task's status from its report alone, so control and
// report must agree for every member through Stop, acknowledgment and continuation.
function assertReportMatchesControl(store: MonitorStore, thread: string) {
  const control = controlOf(store, thread);
  const chat = store.getChat(thread);
  assert.ok(chat);
  const report = chat.report;
  if (control.stop_id !== undefined) assert.equal(report?.state, 'stopped');
  assert.equal(
    control.state === 'working',
    report === null || report.state === 'working',
  );
  assert.equal(chat.control?.state, control.state);
}

void it('stores a stopped report for every pending Stop and keeps control working only for working reports', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const root = registeredWorker(store, task, { native: 'codex:' + task });
  const working = registeredWorker(store, otherTask, { parent_activity: task });
  const unknownActivity = workerActivity();
  const unknown = registeredWorker(store, unknownActivity, {
    parent_activity: task,
  });
  const helpActivity = workerActivity();
  const help = registeredWorker(store, helpActivity, { parent_activity: task });
  const doneActivity = workerActivity();
  const done = registeredWorker(store, doneActivity, { parent_activity: task });
  database
    .prepare(
      'UPDATE cloud_monitor_v1_chats SET activity_report = NULL WHERE id = ?',
    )
    .run(unknown.thread);
  for (const [activity, binding, report] of [
    [helpActivity, help, { state: 'needs_help', note: 'Sign in.' }],
    [doneActivity, done, { state: 'done' }],
  ] as const)
    assert.equal(
      store.track({
        kind: 'update',
        activity,
        session_id: binding.session_id,
        report,
      }).state,
      'linked',
    );
  const family = [root, working, unknown, help, done].map(
    ({ thread }) => thread,
  );
  const check = (current: MonitorStore) => {
    for (const thread of family) assertReportMatchesControl(current, thread);
  };
  check(store);
  assert.equal(store.getChat(unknown.thread)?.report, null);

  const stop = changeTask(store, root.thread, 'stop');
  check(store);
  check(reopen());
  const stopId = controlOf(store, working.thread).stop_id;
  assert.ok(stopId);
  for (const { thread } of [root, working, unknown])
    assert.equal(controlOf(store, thread).stop_id, stopId);
  for (const { thread } of [help, done])
    assert.equal(controlOf(store, thread).stop_id, undefined);

  const revision = controlOf(store, working.thread).revision;
  assert.equal(
    store.track({
      kind: 'update',
      activity: otherTask,
      session_id: working.session_id,
      report: { state: 'needs_help', note: 'Choose a seat.' },
    }).state,
    'rejected',
  );
  assert.throws(() =>
    store.seen(
      { thread: working.thread },
      'tabs',
      browserA,
      crypto.randomUUID(),
      null,
      revision,
    ),
  );
  store.changeActivityControl(stop);
  check(store);
  assert.equal(controlOf(store, working.thread).stop_id, stopId);

  assert.equal(
    store.track({
      kind: 'update',
      activity: task,
      session_id: root.session_id,
      report: { state: 'stopped' },
      stop_id: stopId,
    }).state,
    'linked',
  );
  const late = registeredWorker(store, workerActivity(), {
    parent_activity: task,
  });
  family.push(late.thread);
  check(store);
  store.changeActivityControl(stop);
  check(store);
  check(reopen());
  const replacementId = controlOf(store, unknown.thread).stop_id;
  assert.ok(replacementId);
  assert.notEqual(replacementId, stopId);
  assert.equal(controlOf(store, late.thread).stop_id, replacementId);
  assert.equal(controlOf(store, working.thread).stop_id, replacementId);
  assert.deepEqual(store.getChat(unknown.thread)?.report, { state: 'stopped' });

  assert.equal(
    store.track({
      kind: 'update',
      activity: otherTask,
      session_id: working.session_id,
      report: { state: 'stopped', note: 'Saved the draft.' },
      stop_id: replacementId,
    }).state,
    'linked',
  );
  check(store);
  assert.deepEqual(store.getChat(working.thread)?.report, {
    state: 'stopped',
    note: 'Saved the draft.',
  });

  const request = crypto.randomUUID();
  store.seen(
    { thread: working.thread },
    'tabs',
    browserA,
    request,
    null,
    controlOf(store, working.thread).revision,
  );
  store.finish(request, 'completed');
  check(store);
  check(reopen());
  assert.equal(controlOf(store, working.thread).state, 'working');
});

void it('continues the same activity and history after acknowledgment and uses a new ID for the next abort', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const root = registeredWorker(store, task, { native });
  const worker = registeredWorker(store, otherTask, {
    native,
    parent_activity: task,
  });
  const historyRequest = crypto.randomUUID();
  store.seen({ thread: root.thread }, 'tabs', browserA, historyRequest);
  store.finish(historyRequest, 'completed');
  const history = store.history(root.thread);
  const originalControl = controlOf(store, root.thread);
  const firstStop = changeTask(store, root.thread, 'stop');
  const before = controlOf(store, root.thread);
  assert.ok(before.stop_id);
  assert.ok(before.revision > originalControl.revision);
  const resolve = { kind: 'resolve', activity: task, native } as const;
  assert.equal(store.track(resolve).control?.stop_id, before.stop_id);
  assert.equal(
    store.activityWorkRejection(root.thread)?.code,
    'activity-stopped',
  );

  const ack = {
    kind: 'update',
    activity: task,
    session_id: root.session_id,
    report: { state: 'stopped' },
    stop_id: before.stop_id,
  };
  assert.equal(store.track(ack).state, 'linked');
  assert.equal(store.track(resolve).control?.state, 'stopped');
  assert.equal(store.track(resolve).control?.stop_id, undefined);
  const waitingWorker = store.track({
    kind: 'resolve',
    activity: otherTask,
    native,
  });
  assert.equal(waitingWorker.state, 'linked');
  assert.ok(waitingWorker.control);
  assert.partialDeepStrictEqual(
    store.activityWorkRejection(worker.thread, waitingWorker.control.revision),
    { code: 'activity-stopped', control: { stop_id: before.stop_id } },
  );
  assert.equal(
    store.activityWorkRejection(root.thread, originalControl.revision)?.code,
    'activity-stopped',
  );
  assert.throws(() => {
    store.changeActivityControl({ ...firstStop, action: 'start' });
  });

  const continued = reopen();
  const file = {
    kind: 'begin_file',
    session_id: root.session_id,
    activity: task,
    operation: 'receive_file_bytes',
    request: crypto.randomUUID(),
    control_revision: before.revision,
  };
  assert.partialDeepStrictEqual(continued.track(file), {
    state: 'linked',
    thread: root.thread,
    session_id: root.session_id,
    native,
    control: {
      revision: before.revision,
      state: 'working',
    },
  });
  const same = continued.track(resolve);
  assert.equal(same.state, 'linked');
  assert.equal(same.thread, root.thread);
  assert.equal(same.session_id, root.session_id);
  assert.equal(
    store.getChat(root.thread)?.createdRevision,
    firstStop.createdRevision,
  );
  assert.equal(controlOf(continued, worker.thread).state, 'stopped');
  assert.deepEqual(continued.history(root.thread), history);

  changeTask(continued, root.thread, 'stop');
  const secondStop = controlOf(continued, root.thread).stop_id;
  assert.ok(secondStop);
  assert.notEqual(secondStop, before.stop_id);
  assert.partialDeepStrictEqual(continued.track(ack), {
    state: 'rejected',
    code: 'activity-control-changed',
  });
  assert.equal(controlOf(continued, worker.thread).stop_id, secondStop);
});

void it('keeps Stop on orphaned workers and leaves a recreated root open', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const root = registeredWorker(store, task, { native });
  const worker = registeredWorker(store, otherTask, {
    native,
    parent_activity: task,
  });
  changeTask(store, root.thread, 'stop');
  store.deleteChat(root.thread, creationRevision(store, root.thread));
  const replacement = registeredWorker(store, workerActivity(), { native });
  assert.equal(replacement.thread, root.thread);
  assert.equal(controlOf(reopen(), worker.thread).state, 'stopped');
  assert.equal(controlOf(store, replacement.thread).state, 'working');
  assert.equal(
    store.activityWorkRejection(replacement.thread, root.control?.revision)
      ?.code,
    'activity-control-changed',
  );
});

void it('migrates legacy holds, agent pause notes, and acknowledged stops to recoverable Stopped', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const held = registeredWorker(store, task, { native });
  const reported = registeredWorker(store, otherTask);
  const stopped = registeredWorker(store, workerActivity());
  const acknowledged = registeredWorker(store, workerActivity());
  const heldRevision = creationRevision(store, held.thread);
  const acknowledgedRevision = creationRevision(store, acknowledged.thread);
  database.exec(`ALTER TABLE cloud_monitor_v1_chats ADD COLUMN activity_observation TEXT;
    ALTER TABLE cloud_monitor_v1_chats DROP COLUMN activity_stop_id;
    ALTER TABLE cloud_monitor_v1_task_stops DROP COLUMN revision;
    CREATE TABLE cloud_monitor_v1_activity_gates
    (root TEXT NOT NULL, root_revision INTEGER NOT NULL, revision INTEGER NOT NULL,
    previous_revision INTEGER NOT NULL, paused INTEGER NOT NULL, resume_deadline INTEGER,
    PRIMARY KEY (root, root_revision));
    DELETE FROM cloud_monitor_v1_task_projection WHERE version >= 2;`);
  database
    .prepare(
      'INSERT INTO cloud_monitor_v1_activity_gates VALUES (?, ?, 2, 1, 1, NULL)',
    )
    .run(held.thread, heldRevision);
  database
    .prepare(
      'UPDATE cloud_monitor_v1_sessions SET retired_native = native, native = NULL WHERE thread = ?',
    )
    .run(held.thread);
  database
    .prepare('INSERT INTO cloud_monitor_v1_task_stops VALUES (?, ?, ?, ?, ?)')
    .run(
      acknowledged.thread,
      acknowledgedRevision,
      crypto.randomUUID(),
      acknowledged.thread,
      'Saved the current work.',
    );
  database
    .prepare(
      'UPDATE cloud_monitor_v1_chats SET activity_report = ? WHERE id = ?',
    )
    .run(
      JSON.stringify({ state: 'paused', note: 'Waiting for the schedule.' }),
      reported.thread,
    );
  database
    .prepare(
      `UPDATE cloud_monitor_v1_chats
    SET activity_report = NULL, activity_observation = ? WHERE id = ?`,
    )
    .run(
      JSON.stringify({
        last_contact_at: 1,
        confirmed_revision: null,
        stopped: true,
        wait: null,
      }),
      stopped.thread,
    );
  const migrated = reopen();
  assert.equal(migrated.getChat(held.thread)?.control?.state, 'stopped');
  assert.deepEqual(migrated.getChat(held.thread)?.report, { state: 'stopped' });
  assert.equal(migrated.findActivityControl(held.thread)?.stop_id, undefined);
  assert.partialDeepStrictEqual(
    migrated.track({ kind: 'resolve', native, activity: null }),
    {
      state: 'linked',
      thread: held.thread,
    },
  );
  assert.deepEqual(migrated.getChat(stopped.thread)?.report, {
    state: 'stopped',
  });
  assert.equal(migrated.activityWorkRejection(stopped.thread), undefined);
  assert.deepEqual(migrated.getChat(reported.thread)?.report, {
    state: 'stopped',
    note: 'Waiting for the schedule.',
  });
  assert.equal(migrated.getChat(reported.thread)?.control?.state, 'stopped');
  assert.equal(migrated.activityWorkRejection(reported.thread), undefined);
  assert.deepEqual(migrated.getChat(acknowledged.thread)?.report, {
    state: 'stopped',
    note: 'Saved the current work.',
  });
  assert.equal(migrated.activityWorkRejection(acknowledged.thread), undefined);
});

void it('migrates legacy activity aliases to their canonical thread without creating worker rows', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const root = registeredWorker(store, task, {
    native: 'codex:' + task,
    task: 'Root',
  });
  database.exec(
    'DROP TABLE cloud_monitor_v1_activities; CREATE TABLE cloud_monitor_v1_activities(activity TEXT PRIMARY KEY, session_id TEXT NOT NULL)',
  );
  database
    .prepare('INSERT INTO cloud_monitor_v1_activities VALUES (?, ?)')
    .run(task, root.session_id);
  const migrated = reopen();
  assert.deepEqual(
    migrated.track({
      kind: 'resolve',
      activity: task,
      native: 'codex:' + task,
    }),
    { ...root, task: 'Root', report: workingReport },
  );
  assert.equal(migrated.getChat(root.thread)?.worker, undefined);
  assert.equal(migrated.snapshot([]).usage.chats, 1);
});

void it('recovers a saved task and its history after reopen without registering it again', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const taskText = 'Find train routes within the budget.';
  const binding = registeredWorker(store, task, { native, task: taskText });
  const request = crypto.randomUUID();
  store.seen({ thread: binding.thread }, 'see_page', browserA, request);
  store.capture(browserA, request, observation(browserA));
  store.finish(request, 'completed');
  const report = { state: 'needs_help', note: 'Confirm the departure city.' };
  assert.equal(
    store.track({
      kind: 'update',
      session_id: binding.session_id,
      activity: task,
      report,
    }).state,
    'linked',
  );
  const resumed = reopen();
  const before = resumed.snapshot([]);
  const history = resumed.history(binding.thread);
  assert.equal(history.entries.length, 1);
  const recovered = {
    kind: 'recover',
    activity: otherTask,
    activity_id: crypto.randomUUID(),
    native,
  } as const;
  const result = {
    ...binding,
    task: taskText,
    report,
    control: {
      revision: creationRevision(store, binding.thread),
      state: 'stopped',
    },
  };
  const expectedRecovery = { ...result, activity_id: recovered.activity_id };
  assert.deepEqual(resumed.track(recovered), expectedRecovery);
  const freshCandidate = {
    ...recovered,
    activity: workerActivity(),
    activity_id: crypto.randomUUID(),
  };
  assert.deepEqual(reopen().track(freshCandidate), expectedRecovery);
  const lookup = { kind: 'resolve', native: null };
  assert.deepEqual(
    resumed.track({ ...lookup, activity: recovered.activity }),
    result,
  );
  assert.equal(
    resumed.track({ ...lookup, activity: freshCandidate.activity }).state,
    'rejected',
  );
  assert.deepEqual(resumed.snapshot([]), before);
  assert.deepEqual(resumed.history(binding.thread), history);
  assert.equal(
    resumed.track({
      ...recovered,
      activity: workerActivity(),
      native: 'codex:' + otherTask,
    }).state,
    'rejected',
  );
});

void it('requires an exact handle even when a shared worker is the only survivor', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const root = registeredWorker(store, task, { native });
  const taskText = 'Compare the two surviving train routes.';
  const worker = registeredWorker(store, otherTask, {
    native,
    parent_activity: task,
    task: taskText,
  });
  const recovery = {
    kind: 'recover',
    activity: workerActivity(),
    activity_id: crypto.randomUUID(),
    native,
  } as const;
  const failure = store.track(recovery);
  assert.equal(failure.state, 'rejected');
  assert.equal(failure.code, 'activity-ambiguous');
  const lookup = {
    kind: 'resolve',
    native: recovery.native,
  };
  assert.equal(
    store.track({ ...lookup, activity: recovery.activity }).state,
    'rejected',
  );
  store.deleteChat(root.thread, creationRevision(store, root.thread));
  const now = Date.now();
  const cutoff = now - retentionMs;
  database
    .prepare(
      'UPDATE cloud_monitor_v1_sessions SET created_at = ? WHERE session_id = ?',
    )
    .run(cutoff - 1, root.session_id);
  assert.ok((store.oldest() ?? 0) >= cutoff);
  store.expire(cutoff, [], now);
  const recovered = store.track(recovery);
  assert.equal(recovered.state, 'rejected');
  assert.equal(recovered.code, 'activity-ambiguous');
  assert.equal(store.track({ ...lookup, activity: null }).state, 'rejected');
  const exact = store.track({ ...lookup, activity: otherTask });
  assert.equal(exact.state, 'linked');
  assert.equal(exact.thread, worker.thread);
  assert.equal(exact.task, taskText);
  assert.equal(exact.root_available, false);
  // An older Worker could add routes while this persisted flag stayed at its default.
  database
    .prepare(
      'UPDATE cloud_monitor_v1_sessions SET shared = 0 WHERE session_id = ?',
    )
    .run(root.session_id);
  const legacy = store.track(recovery);
  assert.equal(legacy.state, 'rejected');
  assert.equal(legacy.code, 'activity-ambiguous');
});

void it('keeps an unfinished legacy worker explicit during shared-session recovery', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const root = registeredWorker(store, task, { native });
  const worker = workerActivity();
  const revision = creationRevision(store, root.thread);
  database
    .prepare('INSERT INTO cloud_monitor_v1_workers VALUES (?, ?, ?, ?, ?, 1)')
    .run(worker, root.thread, root.thread, revision, revision);
  database
    .prepare(
      'INSERT INTO cloud_monitor_v1_activities (activity, session_id, thread) VALUES (?, ?, ?)',
    )
    .run(otherTask, root.session_id, worker);
  database.exec('ALTER TABLE cloud_monitor_v1_sessions DROP COLUMN shared');
  const migrated = reopen();

  const recovery = {
    kind: 'recover',
    activity: workerActivity(),
    activity_id: crypto.randomUUID(),
    native,
  };
  const failure = migrated.track(recovery);
  assert.equal(failure.state, 'rejected');
  assert.equal(failure.code, 'activity-ambiguous');
  assert.deepEqual(
    migrated.track({
      kind: 'resolve',
      activity: task,
      native: null,
    }),
    root,
  );
  assert.equal(migrated.getChat(worker), null);
  database
    .prepare('DELETE FROM cloud_monitor_v1_activities WHERE activity = ?')
    .run(otherTask);
  database
    .prepare('DELETE FROM cloud_monitor_v1_workers WHERE thread = ?')
    .run(worker);
  assert.deepEqual(reopen().track(recovery), failure);
});

void it('drops expired worker mappings but requires the surviving root handle in a shared session', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const root = registeredWorker(store, task, { native });
  const worker = registeredWorker(store, otherTask, {
    native,
    parent_activity: task,
  });
  const now = Date.now();
  const cutoff = now - retentionMs;
  database
    .prepare('UPDATE cloud_monitor_v1_chats SET last_at = ? WHERE id = ?')
    .run(cutoff - 1, worker.thread);
  store.expire(cutoff, [], now);
  assert.equal(store.getChat(worker.thread), null);
  assert.equal(
    store.track({
      kind: 'resolve',
      activity: otherTask,
      native,
    }).state,
    'rejected',
  );
  const resumed = reopen();
  const recovered = resumed.track({
    kind: 'recover',
    activity: workerActivity(),
    activity_id: crypto.randomUUID(),
    native,
  });
  assert.equal(recovered.state, 'rejected');
  assert.equal(recovered.code, 'activity-ambiguous');
  assert.deepEqual(
    resumed.track({
      kind: 'resolve',
      activity: task,
      native,
    }),
    root,
  );
});

void it('reads only the requested descendant’s retained progress without changing admission', (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const { store, database } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const childNative = 'chatgpt:' + otherTask;
  const root = registeredWorker(store, task, { native });
  const child = registeredWorker(store, otherTask, {
    native: childNative,
    parent_activity: task,
  });
  const grand = workerActivity();
  const leaf = registeredWorker(store, grand, { parent_activity: otherTask });
  const sibling = workerActivity();
  registeredWorker(store, sibling, { parent_activity: task });
  const unrelated = workerActivity();
  registeredWorker(store, unrelated);
  const lookup = (
    delegated_activity: string,
    activity: string | null = task,
    caller: string | null = native,
  ) =>
    trackingResultSchema.parse(
      store.track({
        kind: 'resolve',
        activity,
        native: caller,
        delegated_activity,
      }),
    );
  const ownChild = workerActivity();
  registeredWorker(store, ownChild, { parent_activity: unrelated });
  const anonymous = lookup(ownChild, unrelated, native);
  assert.equal(anonymous.state, 'rejected');
  assert.match(anonymous.message, /Check the worker in Monitor/u);
  const empty = lookup(otherTask);
  assert.equal(empty.state, 'linked');
  assert.equal(empty.thread, root.thread);
  assert.equal(empty.session_id, root.session_id);
  assert.deepEqual(empty.delegated_progress, {
    status: 'working',
    retained_requests: 0,
    latest_request: null,
  });
  store.seen({ thread: leaf.thread }, 'open_link', browserA);
  context.mock.timers.setTime(19_000);
  const request = crypto.randomUUID();
  store.seen(
    { thread: leaf.thread, caption: 'Private search details' },
    'see_page',
    browserA,
    request,
  );
  store.finish(request, 'failed');
  store.track({
    kind: 'update',
    session_id: leaf.session_id,
    activity: grand,
    report: { state: 'needs_help', note: 'A private note' },
  });
  store.seen({ thread: child.thread }, 'click', browserB);
  const before = store.tasksEpoch();
  for (const value of [lookup(grand), lookup(grand, otherTask, childNative)]) {
    assert.equal(value.state, 'linked');
    const summary = value.delegated_progress;
    assert.deepEqual(summary, {
      status: 'needs_help',
      retained_requests: 2,
      latest_request: {
        operation: 'see_page',
        status: 'failed',
        at: 19_000,
      },
    });
  }
  for (const value of [
    lookup(task),
    lookup(unrelated),
    lookup(workerActivity()),
    lookup(sibling, otherTask, childNative),
    lookup(task, otherTask, childNative),
    lookup(otherTask, null),
    lookup(otherTask, task, null),
    lookup(otherTask, task, childNative),
    lookup(ownChild, unrelated, null),
    store.track({ kind: 'resolve', activity: otherTask, native }),
    store.track({
      kind: 'update',
      session_id: root.session_id,
      activity: otherTask,
      report: { state: 'done' },
    }),
  ])
    assert.equal(value.state, 'rejected');
  assert.equal(store.tasksEpoch(), before);
  assert.ok(store.stopActivityForThread(root.thread));
  const stopped = lookup(otherTask);
  assert.equal(stopped.state, 'linked');
  assert.equal(stopped.delegated_progress?.status, 'stopped');
  assert.equal(
    Object.hasOwn(stopped.delegated_progress ?? {}, 'stop_id'),
    false,
  );
});

void it('reads exact descendants in a shared session without inferring the caller', (context) => {
  const { store, database } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const root = registeredWorker(store, task, { native });
  const child = registeredWorker(store, otherTask, {
    native,
    parent_activity: task,
  });
  const leaf = workerActivity();
  registeredWorker(store, leaf, { native, parent_activity: otherTask });
  const sibling = workerActivity();
  const peer = registeredWorker(store, sibling, {
    native,
    parent_activity: task,
  });
  const remote = workerActivity();
  registeredWorker(store, remote, {
    native: 'chatgpt:' + task,
    parent_activity: task,
  });
  const lookup = (
    activity: string | null,
    delegated_activity: string,
    caller: string | null = native,
  ) =>
    store.track({
      kind: 'resolve',
      activity,
      native: caller,
      delegated_activity,
    });
  store.seen({ thread: child.thread }, 'see_page', browserA);
  store.seen({ thread: peer.thread }, 'click', browserB);
  const result = lookup(task, otherTask);
  assert.equal(result.state, 'linked');
  assert.equal(result.thread, root.thread);
  assert.deepEqual(result.delegated_progress, {
    status: 'working',
    retained_requests: 1,
    latest_request: {
      operation: 'see_page',
      status: 'completed',
      at: store.getChat(child.thread)?.lastAt,
    },
  });
  assert.equal(lookup(task, leaf).state, 'linked');
  assert.equal(lookup(otherTask, leaf).state, 'linked');
  for (const denied of [
    lookup(null, otherTask),
    lookup(task, otherTask, null),
    lookup(task, otherTask, 'chatgpt:' + task),
    lookup(task, task),
    lookup(otherTask, task),
    lookup(otherTask, sibling),
    lookup(task, remote),
  ])
    assert.equal(denied.state, 'rejected');
  const revision = creationRevision(store, root.thread);
  const setRoot = database.prepare(
    'UPDATE cloud_monitor_v1_chats SET created_revision = ? WHERE id = ?',
  );
  setRoot.run(revision + 1, root.thread);
  assert.equal(lookup(otherTask, leaf).state, 'rejected');
  setRoot.run(revision, root.thread);
  store.deleteChat(child.thread, creationRevision(store, child.thread));
  assert.equal(lookup(task, leaf).state, 'rejected');
});

void it('rejects cross-session reads from shared origins and broken delegation chains', (context) => {
  const { store, database } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const root = registeredWorker(store, task, { native });
  const child = registeredWorker(store, otherTask, { parent_activity: task });
  const grand = workerActivity();
  registeredWorker(store, grand, { parent_activity: otherTask });
  const lookup = (delegated_activity: string) =>
    store.track({
      kind: 'resolve',
      native,
      activity: task,
      delegated_activity,
    });
  assert.equal(lookup(grand).state, 'linked');
  database
    .prepare(
      'UPDATE cloud_monitor_v1_chats SET created_revision = created_revision + 1 WHERE id = ?',
    )
    .run(child.thread);
  assert.equal(lookup(grand).state, 'rejected');
  store.deleteChat(child.thread, creationRevision(store, child.thread));
  assert.equal(lookup(grand).state, 'rejected');
  const other = workerActivity();
  registeredWorker(store, other, { parent_activity: task });
  registeredWorker(store, workerActivity(), { native, parent_activity: task });
  const denied = lookup(other);
  assert.equal(denied.state, 'rejected');
  assert.match(denied.message, /Check the worker in Monitor/u);
  // An older writer can leave the shared flag unset despite multiple routes.
  database
    .prepare(
      'UPDATE cloud_monitor_v1_sessions SET shared = 0 WHERE session_id = ?',
    )
    .run(root.session_id);
  assert.deepEqual(lookup(other), denied);
  assert.equal(
    store.track({ kind: 'resolve', activity: task, native }).state,
    'linked',
  );
  assert.ok(store.getChat(root.thread));
});

void it('separates same-native and distinct-native workers while preserving root metadata and native conflicts', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const root = registeredWorker(store, task, {
    native: 'codex:' + task,
    task: 'Plan the trip',
  });
  const before = store.getChat(root.thread);
  const child = registeredWorker(store, otherTask, {
    native: 'codex:' + task,
    parent_activity: task,
    task: 'Compare trains',
  });
  const distinctActivity = workerActivity();
  const distinct = registeredWorker(store, distinctActivity, {
    native: 'chatgpt:' + otherTask,
    parent_activity: task,
    task: 'Compare hotels',
  });
  assert.equal(child.session_id, root.session_id);
  assert.notEqual(child.thread, root.thread);
  assert.notEqual(distinct.session_id, root.session_id);
  assert.equal(distinct.parent_thread, root.thread);
  assert.equal(distinct.root_thread, root.thread);
  assert.equal(
    store.snapshot([]).usage.chats,
    3,
    'a distinct native child has no extra empty canonical chat',
  );
  assert.equal(store.getChat(root.thread)?.task, before?.task);
  assert.deepEqual(store.getChat(root.thread)?.report, before?.report);
  assert.equal(store.getChat(root.thread)?.chat_url, before?.chat_url);
  const result = store.track({
    kind: 'update',
    session_id: child.session_id,
    activity: otherTask,
    task: 'Train shortlist',
    report: { state: 'needs_help', note: 'Provide the updated schedules.' },
  });
  assert.equal(result.state, 'linked');
  assert.equal(store.getChat(child.thread)?.task, 'Train shortlist');
  assert.equal(store.getChat(root.thread)?.task, 'Plan the trip');
  assert.equal(
    store.track({
      kind: 'resolve',
      activity: otherTask,
      native: 'codex:' + otherTask,
    }).state,
    'rejected',
  );
  const alias = registeredWorker(store, workerActivity(), {
    native: 'chatgpt:' + otherTask,
    task: 'Hotel update',
  });
  assert.equal(alias.thread, distinct.thread);
  assert.equal(
    alias.parent_thread,
    root.thread,
    'a reconnect without a parent does not erase an explicit relationship',
  );
  const route = store.track({
    kind: 'resolve',
    activity: otherTask,
    native: 'codex:' + task,
  });
  assert.equal(route.state, 'linked');
  assert.equal(route.thread, child.thread);
  assert.equal(route.task, 'Train shortlist');
});

void it('root activity retains surviving concurrent work and aggregates images without changing their worker ownership', async (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const root = registeredWorker(store, task, { native });
  const a = registeredWorker(store, otherTask, {
    native,
    parent_activity: task,
  });
  const b = registeredWorker(store, workerActivity(), {
    native,
    parent_activity: task,
  });
  const requestA = crypto.randomUUID();
  const requestB = crypto.randomUUID();
  const frameA = observation(browserA);
  const frameB = observation(browserB);
  store.seen({ thread: a.thread }, 'see_page', browserA, requestA);
  store.seen({ thread: b.thread }, 'click', browserB, requestB);
  assert.equal(store.getChat(root.thread)?.runningRequests, 2);
  assert.equal(store.getChat(root.thread)?.activity?.operation, 'click');
  assert.equal(store.getChat(root.thread)?.activityThread, b.thread);
  assert.equal(store.getChat(a.thread)?.activityThread, a.thread);
  const state = await monitorResponse(
    new Request('https://mcp.ventrilo.ai/monitor/state'),
    store,
    [],
    () => Promise.reject(new Error('No image requested.')),
    noFiles,
  );
  const rootCard = monitorSnapshotSchema
    .parse(await state.json())
    .chats.find((chat) => chat.id === root.thread);
  assert.equal(rootCard?.activityThread, b.thread);
  store.finish(requestB, 'completed');
  assert.equal(store.getChat(root.thread)?.runningRequests, 1);
  assert.equal(store.getChat(root.thread)?.activity?.operation, 'see_page');
  assert.equal(store.getChat(root.thread)?.activity?.state, 'running');
  assert.equal(store.getChat(root.thread)?.activityThread, a.thread);
  store.capture(browserB, requestB, frameB);
  store.capture(browserA, requestA, frameA);
  store.finish(requestA, 'completed');
  assert.equal(store.getChat(root.thread)?.runningRequests, 0);
  assert.equal(store.getChat(root.thread)?.workerCount, 2);
  assert.deepEqual(
    store.history(root.thread).entries.map((entry) => entry.thread),
    [b.thread, a.thread],
  );
  assert.deepEqual(
    store.history(a.thread).entries.map((entry) => entry.id),
    [frameA.file.file_id],
  );
  assert.equal(
    store.calls(root.thread).calls.some((call) => call.id === requestA),
    false,
  );
  assert.deepEqual(
    store.calls(a.thread).calls.map((call) => call.id),
    [requestA],
  );
  assert.equal(store.image(frameB.file.file_id)?.thread, b.thread);
  assert.equal(
    store.getChat(root.thread, browserB)?.latestImage?.thread,
    b.thread,
  );
  assert.equal(store.snapshot([]).usage.images, 2);
});

void it('deleting a worker preserves siblings and orphaned grandchildren but recreated roots never inherit old descendants', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const root = registeredWorker(store, task, { native });
  const child = registeredWorker(store, otherTask, {
    native,
    parent_activity: task,
  });
  const grandActivity = workerActivity();
  const grand = registeredWorker(store, grandActivity, {
    native,
    parent_activity: otherTask,
  });
  const siblingActivity = workerActivity();
  const sibling = registeredWorker(store, siblingActivity, {
    native,
    parent_activity: task,
  });
  const request = crypto.randomUUID();
  const frame = observation(browserA);
  store.seen({ thread: grand.thread }, 'see_page', browserA, request);
  store.capture(browserA, request, frame);
  store.deleteChat(child.thread, creationRevision(store, child.thread));
  assert.equal(
    store.track({
      kind: 'resolve',
      activity: otherTask,
      native,
    }).state,
    'rejected',
  );
  assert.equal(
    store.track({
      kind: 'resolve',
      activity: siblingActivity,
      native,
    }).state,
    'linked',
  );
  assert.deepEqual(store.getChat(grand.thread)?.worker, {
    parent: child.thread,
    root: root.thread,
    parentAvailable: false,
    rootAvailable: true,
  });
  assert.equal(store.getChat(root.thread)?.workerCount, 2);
  assert.deepEqual(
    store.history(root.thread).entries.map((entry) => entry.id),
    [frame.file.file_id],
  );
  store.deleteChat(root.thread, creationRevision(store, root.thread));
  assert.equal(
    store.track({
      kind: 'resolve',
      activity: siblingActivity,
      native,
    }).state,
    'linked',
  );
  const routed = store.track({
    kind: 'resolve',
    activity: grandActivity,
    native,
  });
  assert.equal(routed.state, 'linked');
  assert.equal(routed.root_available, false);
  assert.equal(
    store.track({
      kind: 'connect',
      ...registrationDetails,
      activity: workerActivity(),
      native,
      parent_activity: grandActivity,
    }).state,
    'rejected',
  );
  const replacement = registeredWorker(store, workerActivity(), {
    native,
    task: 'New root registration',
  });
  assert.equal(replacement.thread, root.thread);
  assert.equal(store.getChat(grand.thread)?.worker?.rootAvailable, false);
  assert.deepEqual(store.history(replacement.thread).entries, []);
  assert.equal(store.getChat(replacement.thread)?.workerCount, undefined);
  const lateRequest = crypto.randomUUID();
  const lateFrame = observation(browserB);
  store.seen({ thread: sibling.thread }, 'see_page', browserB, lateRequest);
  store.capture(browserB, lateRequest, lateFrame);
  assert.equal(store.image(lateFrame.file.file_id)?.thread, sibling.thread);
  assert.deepEqual(
    store.history(replacement.thread).entries,
    [],
    'late old-root descendants never attach to a recreated root',
  );
  store.finish(request, 'completed');
  assert.equal(store.getChat(grand.thread)?.activity?.state, 'completed');
  assert.equal(store.getChat(sibling.thread)?.worker?.rootAvailable, false);
});

void it('rejects a worker whose parent disappeared without creating a task or admission', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const root = registeredWorker(store, task);
  store.deleteChat(root.thread, creationRevision(store, root.thread));

  const native = 'codex:' + otherTask;
  const rejected = store.track({
    kind: 'connect',
    ...registrationDetails,
    activity: otherTask,
    parent_activity: task,
    native,
  });
  assert.equal(rejected.state, 'rejected');
  assert.match(rejected.message, /parent activity is not available/u);
  assert.equal(
    store.track({
      kind: 'resolve',
      activity: otherTask,
      native,
    }).state,
    'rejected',
  );
  assert.equal(store.snapshot([]).usage.chats, 0);
  assert.equal(
    database.prepare('SELECT 1 FROM cloud_monitor_v1_sessions').get(),
    undefined,
  );
  assert.equal(
    database.prepare('SELECT 1 FROM cloud_monitor_v1_workers').get(),
    undefined,
  );
});

void it('file work requires an unambiguous worker admission and late completion cannot recreate deleted or erased streams', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const root = registeredWorker(store, task, { native });
  const a = registeredWorker(store, otherTask, {
    parent_activity: task,
    native,
  });
  const siblingActivity = workerActivity();
  const b = registeredWorker(store, siblingActivity, {
    parent_activity: task,
    native,
  });
  const request = crypto.randomUUID();
  const common = {
    session_id: root.session_id,
    operation: 'receive_file_bytes' as const,
    request,
  };
  assert.equal(
    store.track({ kind: 'begin_file', ...common, activity: null }).state,
    'rejected',
  );
  assert.equal(
    store.track({ kind: 'begin_file', ...common, activity: workerActivity() })
      .state,
    'rejected',
  );
  const started = store.track({
    kind: 'begin_file',
    ...common,
    activity: otherTask,
  });
  assert.equal(started.state, 'linked');
  assert.equal(started.thread, a.thread);
  assert.equal(store.getChat(root.thread)?.runningRequests, 1);
  assert.equal(store.getChat(a.thread)?.activity?.state, 'running');
  assert.equal(
    store.track({
      kind: 'finish_file',
      session_id: root.session_id,
      thread: b.thread,
      request,
      status: 'completed',
    }).state,
    'rejected',
  );
  store.deleteChat(a.thread, creationRevision(store, a.thread));
  assert.equal(
    store.track({
      kind: 'finish_file',
      session_id: root.session_id,
      thread: a.thread,
      request,
      status: 'completed',
    }).state,
    'rejected',
  );
  assert.equal(store.getChat(a.thread), null);
  const successfulRequest = crypto.randomUUID();
  const successful = store.track({
    kind: 'begin_file',
    session_id: root.session_id,
    activity: siblingActivity,
    request: successfulRequest,
    operation: 'receive_file',
  });
  assert.equal(successful.state, 'linked');
  const completed = store.track({
    kind: 'finish_file',
    session_id: root.session_id,
    thread: b.thread,
    request: successfulRequest,
    status: 'completed',
  });
  assert.equal(completed.state, 'linked');
  assert.equal(store.getChat(b.thread)?.activity?.state, 'completed');
  assert.equal(store.getChat(root.thread)?.runningRequests, 0);
  const nextRequest = crypto.randomUUID();
  const next = store.track({
    kind: 'begin_file',
    session_id: root.session_id,
    activity: siblingActivity,
    request: nextRequest,
    operation: 'receive_file',
  });
  assert.equal(next.state, 'linked');
  // Delete all browser data erases the account store; the next store is new.
  for (const table of z
    .array(z.object({ name: z.string().regex(/^cloud_monitor_v1_[a-z_]+$/u) }))
    .parse(
      database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'cloud_monitor_v1_%'",
        )
        .all(),
    ))
    database.exec(`DROP TABLE ${table.name}`);
  const erased = reopen();
  assert.equal(
    erased.track({
      kind: 'finish_file',
      session_id: root.session_id,
      thread: b.thread,
      request: nextRequest,
      status: 'completed',
    }).state,
    'rejected',
  );
  assert.equal(erased.getChat(b.thread), null);
  assert.equal(
    erased.track({
      kind: 'resolve',
      activity: siblingActivity,
      native: null,
    }).state,
    'rejected',
  );
});

void it('worker trees enforce finite stream and depth budgets before registering another relation', (context) => {
  const wide = fixture();
  const deep = fixture();
  context.after(() => {
    wide.database.close();
    deep.database.close();
  });
  const root = registeredWorker(wide.store, task, { native: 'codex:' + task });
  for (let index = 0; index < 255; index++)
    registeredWorker(wide.store, workerActivity(), {
      parent_activity: task,
      native: root.native,
    });
  assert.equal(wide.store.getChat(root.thread)?.workerCount, 255);
  assert.throws(
    () =>
      registeredWorker(wide.store, workerActivity(), {
        parent_activity: task,
        native: root.native,
      }),
    /stream budget/u,
  );
  assert.equal(wide.store.snapshot([]).usage.chats, 256);
  const base = registeredWorker(deep.store, task, { native: 'codex:' + task });
  let parent = task;
  for (let depth = 1; depth <= 16; depth++) {
    const activity = workerActivity();
    registeredWorker(deep.store, activity, {
      parent_activity: parent,
      native: base.native,
    });
    parent = activity;
  }
  assert.throws(
    () =>
      registeredWorker(deep.store, workerActivity(), {
        parent_activity: parent,
        native: base.native,
      }),
    /depth or stream budget/u,
  );
  assert.equal(deep.store.getChat(base.thread)?.workerCount, 16);
});

void it('keeps account exclusions across reopen and history reset and rejects stale writes', (context) => {
  const account = fixture();
  const other = fixture();
  context.after(() => {
    account.database.close();
    other.database.close();
  });
  const original = account.store.pageExclusionPolicy();
  const saved = account.store.savePageExclusionPolicy({
    revision: original.revision,
    exclusions: { domains: ['private.example'], pages: [] },
  });
  assert.ok(saved);
  assert.deepEqual(account.store.savePageExclusionPolicy(saved), saved);
  assert.equal(account.store.savePageExclusionPolicy(original), null);
  assert.deepEqual(account.reopen().pageExclusionPolicy(), saved);
  account.store.clear();
  assert.deepEqual(account.reopen().pageExclusionPolicy(), saved);
  assert.deepEqual(other.store.pageExclusionPolicy(), original);

  // Legacy dot-malformed rows persisted by earlier builds remain readable and
  // can be cleaned/replaced through savePageExclusionPolicy without throwing.
  account.database
    .prepare('INSERT OR REPLACE INTO account_page_exclusions VALUES (1, ?, ?)')
    .run(
      5,
      JSON.stringify({
        domains: ['.legacy.example', '.', 'a..b.example', 'good.example'],
        pages: ['https://.legacy.example/a', 'https://good.example/b'],
        futureField: 'ignored-for-forward-compat',
      }),
    );
  const loadedLegacy = account.reopen().pageExclusionPolicy();
  assert.deepEqual(loadedLegacy, {
    revision: 5,
    exclusions: {
      domains: ['.legacy.example', '.', 'a..b.example', 'good.example'],
      pages: ['https://.legacy.example/a', 'https://good.example/b'],
    },
  });
  const cleaned = account.store.savePageExclusionPolicy({
    revision: loadedLegacy.revision,
    exclusions: {
      domains: ['good.example'],
      pages: ['https://good.example/b'],
    },
  });
  assert.deepEqual(cleaned, {
    revision: 6,
    exclusions: {
      domains: ['good.example'],
      pages: ['https://good.example/b'],
    },
  });
});

void it('reports task completion once per run across update_activity, Monitor Stop, and active deletion', async (context) => {
  const start = new Date('2026-11-29T12:00:00Z').getTime();
  context.mock.timers.enable({ apis: ['Date'], now: start });
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const completed: CompletedTaskUsage[] = [];
  const record = (item: CompletedTaskUsage) => {
    completed.push(item);
  };
  const files = {
    forgetScope() {
      return undefined;
    },
    clearAll() {
      return undefined;
    },
  };
  const postMonitor = (path: string, body: unknown) =>
    monitorResponse(
      new Request(`https://browser${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      store,
      [],
      () => Promise.resolve(new Response(null, { status: 404 })),
      files,
      () => null,
      (tasks) => {
        completed.push(...tasks);
      },
    );

  // 1. done -> completed once (idempotent retry does not double-emit)
  const firstActivity = workerActivity();
  const first = store.track(
    {
      kind: 'connect',
      activity: firstActivity,
      native: null,
      agent: 'Gemini',
      task: 'Check pricing',
      chat_url: null,
      usage_client: 'Gemini',
    },
    record,
  );
  assert.equal(first.state, 'linked');
  context.mock.timers.tick(1200);
  const doneUpdate = {
    kind: 'update',
    session_id: first.session_id,
    activity: firstActivity,
    report: { state: 'done' },
  } as const;
  assert.equal(store.track(doneUpdate, record).state, 'linked');
  assert.equal(store.track(doneUpdate, record).state, 'linked');
  assert.deepEqual(completed, [
    { client: 'Gemini', outcome: 'completed', durationMs: 1200 },
  ]);

  // 2. Follow-up admitted work resets run_started_at; needs_help -> halted
  context.mock.timers.tick(5000);
  store.seen(
    { thread: first.thread },
    'see_page',
    browserA,
    crypto.randomUUID(),
    null,
    first.control?.revision ?? 0,
  );
  context.mock.timers.tick(800);
  assert.equal(
    store.track(
      {
        kind: 'update',
        session_id: first.session_id,
        activity: firstActivity,
        report: { state: 'needs_help', note: 'Sign in' },
      },
      record,
    ).state,
    'linked',
  );
  assert.deepEqual(completed.at(-1), {
    client: 'Gemini',
    outcome: 'halted',
    durationMs: 800,
  });

  // Deleting an already-terminal task does not emit failed.
  const countBeforeTerminalDelete = completed.length;
  assert.equal(
    (
      await postMonitor('/monitor/delete', {
        chat: first.thread,
        createdRevision: creationRevision(store, first.thread),
      })
    ).status,
    200,
  );
  assert.equal(completed.length, countBeforeTerminalDelete);

  // 3. Monitor Stop emits stopped for working root + working worker (not done worker),
  // and acknowledging Stop does not double-emit.
  const rootActivity = workerActivity();
  const root = store.track({
    kind: 'connect',
    activity: rootActivity,
    native: 'codex:' + rootActivity,
    agent: 'Codex',
    task: 'Root task',
    chat_url: null,
    usage_client: 'Codex',
  });
  assert.equal(root.state, 'linked');
  const workingWorkerActivity = workerActivity();
  const workingWorker = store.track({
    kind: 'connect',
    activity: workingWorkerActivity,
    native: 'codex:' + rootActivity,
    parent_activity: rootActivity,
    agent: 'Codex',
    task: 'Working sub-agent',
    chat_url: null,
    usage_client: 'Codex',
  });
  assert.equal(workingWorker.state, 'linked');
  const doneWorkerActivity = workerActivity();
  const doneWorker = store.track({
    kind: 'connect',
    activity: doneWorkerActivity,
    native: 'codex:' + rootActivity,
    parent_activity: rootActivity,
    agent: 'Codex',
    task: 'Finished sub-agent',
    chat_url: null,
    usage_client: 'Codex',
  });
  assert.equal(doneWorker.state, 'linked');
  context.mock.timers.tick(300);
  store.track(
    {
      kind: 'update',
      session_id: doneWorker.session_id,
      activity: doneWorkerActivity,
      report: { state: 'done' },
    },
    record,
  );
  context.mock.timers.tick(700);
  const countBeforeStop = completed.length;
  assert.equal(
    (
      await postMonitor('/monitor/activity-control', {
        chat: root.thread,
        createdRevision: creationRevision(store, root.thread),
        action: 'stop',
      })
    ).status,
    200,
  );
  assert.deepEqual(completed.slice(countBeforeStop), [
    { client: 'Codex', outcome: 'stopped', durationMs: 1000 },
    { client: 'Codex', outcome: 'stopped', durationMs: 1000 },
  ]);
  const stopId = store.findActivityControl(root.thread)?.stop_id;
  assert.ok(stopId);
  const countBeforeAck = completed.length;
  assert.equal(
    store.track(
      {
        kind: 'update',
        session_id: root.session_id,
        activity: rootActivity,
        report: { state: 'stopped' },
        stop_id: stopId,
      },
      record,
    ).state,
    'linked',
  );
  assert.equal(completed.length, countBeforeAck);

  // 4. Deleting a working task emits failed.
  const activeActivity = workerActivity();
  const active = store.track({
    kind: 'connect',
    activity: activeActivity,
    native: null,
    agent: 'Claude',
    task: 'Abandoned task',
    chat_url: null,
    usage_client: 'Claude',
  });
  assert.equal(active.state, 'linked');
  context.mock.timers.tick(450);
  assert.equal(
    (
      await postMonitor('/monitor/delete', {
        chat: active.thread,
        createdRevision: creationRevision(store, active.thread),
      })
    ).status,
    200,
  );
  assert.deepEqual(completed.at(-1), {
    client: 'Claude',
    outcome: 'failed',
    durationMs: 450,
  });

  // 5. A legacy working row without run_started_at omits completion rather than reporting card age.
  const legacyActivity = workerActivity();
  const legacy = store.track({
    kind: 'connect',
    activity: legacyActivity,
    native: null,
    agent: 'Claude',
    task: 'Legacy run',
    chat_url: null,
    usage_client: 'Claude',
  });
  assert.equal(legacy.state, 'linked');
  database
    .prepare(
      'UPDATE cloud_monitor_v1_chats SET run_started_at = NULL WHERE id = ?',
    )
    .run(legacy.thread);
  context.mock.timers.tick(5000);
  const countBeforeLegacyDone = completed.length;
  assert.equal(
    store.track(
      {
        kind: 'update',
        session_id: legacy.session_id,
        activity: legacyActivity,
        report: { state: 'done' },
      },
      record,
    ).state,
    'linked',
  );
  assert.equal(completed.length, countBeforeLegacyDone);
});

void it('persists granular server host in usage_client, prevents downgrades, and gates Monitor host projection by activity_control level', async (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const completed: CompletedTaskUsage[] = [];
  const record = (usage: CompletedTaskUsage): void => {
    completed.push(usage);
  };

  // Granular host ('Claude Code') is stored directly in usage_client.
  const claudeCodeActivity = workerActivity();
  const claudeCode = store.track({
    kind: 'connect',
    activity: claudeCodeActivity,
    native: null,
    agent: 'Reviewer',
    task: 'Audit settings',
    chat_url: null,
    usage_client: 'Claude Code',
  });
  assert.equal(claudeCode.state, 'linked');
  assert.equal(store.getChat(claudeCode.thread)?.host, 'Claude Code');

  // Coarser fallback on update never downgrades an already-recorded granular host.
  assert.equal(
    store.track(
      {
        kind: 'update',
        session_id: claudeCode.session_id,
        activity: claudeCodeActivity,
        report: { state: 'done' },
        usage_client: 'Claude',
      },
      record,
    ).state,
    'linked',
  );
  assert.equal(store.getChat(claudeCode.thread)?.host, 'Claude Code');
  assert.equal(completed.at(-1)?.client, 'Claude Code');

  // Re-registering the same native conversation via connect never downgrades a specific host.
  const nativeThread = 'codex:' + workerActivity();
  const agFirst = store.track({
    kind: 'connect',
    activity: workerActivity(),
    native: nativeThread,
    agent: 'Scout',
    task: 'Check pricing',
    chat_url: null,
    usage_client: 'Antigravity',
  });
  assert.equal(agFirst.state, 'linked');
  assert.equal(store.getChat(agFirst.thread)?.host, 'Antigravity');
  const agReconnect = store.track({
    kind: 'connect',
    activity: workerActivity(),
    native: nativeThread,
    agent: 'Scout',
    task: 'Check pricing again',
    chat_url: null,
    usage_client: 'Gemini',
  });
  assert.equal(agReconnect.state, 'linked');
  assert.equal(agReconnect.thread, agFirst.thread);
  assert.equal(store.getChat(agFirst.thread)?.host, 'Antigravity');

  // Same-family refinement on a no-op update upgrades usage_client and bumps tasksEpoch.
  const refinedActivity = workerActivity();
  const refined = store.track({
    kind: 'connect',
    activity: refinedActivity,
    native: null,
    agent: 'Antigravity',
    task: 'Legacy Antigravity task',
    chat_url: null,
    usage_client: 'Gemini',
  });
  assert.equal(refined.state, 'linked');
  assert.equal(store.getChat(refined.thread)?.host, 'Gemini');
  const epochBefore = store.tasksEpoch();
  assert.equal(
    store.track({
      kind: 'update',
      session_id: refined.session_id,
      activity: refinedActivity,
      report: { state: 'working' },
      usage_client: 'Antigravity',
    }).state,
    'linked',
  );
  assert.equal(store.getChat(refined.thread)?.host, 'Antigravity');
  assert.ok(store.tasksEpoch() > epochBefore);

  // Legacy 'other' in usage_client can be upgraded when a real host arrives,
  // while an unrecognized future host string renders as null and survives updates.
  const legacyOtherActivity = workerActivity();
  const legacyOther = store.track({
    kind: 'connect',
    activity: legacyOtherActivity,
    native: null,
    agent: 'Helper',
    task: 'Legacy other row',
    chat_url: null,
  });
  assert.equal(legacyOther.state, 'linked');
  database
    .prepare('UPDATE cloud_monitor_v1_chats SET usage_client = ? WHERE id = ?')
    .run('other', legacyOther.thread);
  assert.equal(store.getChat(legacyOther.thread)?.host, null);
  assert.equal(
    store.track({
      kind: 'update',
      session_id: legacyOther.session_id,
      activity: legacyOtherActivity,
      report: { state: 'working' },
      usage_client: 'Claude Code',
    }).state,
    'linked',
  );
  assert.equal(store.getChat(legacyOther.thread)?.host, 'Claude Code');

  const futureActivity = workerActivity();
  const future = store.track({
    kind: 'connect',
    activity: futureActivity,
    native: null,
    agent: 'Cursor',
    task: 'Future host task',
    chat_url: null,
  });
  assert.equal(future.state, 'linked');
  database
    .prepare('UPDATE cloud_monitor_v1_chats SET usage_client = ? WHERE id = ?')
    .run('FutureClient', future.thread);
  assert.equal(store.getChat(future.thread)?.host, null);
  assert.equal(
    store.track({
      kind: 'update',
      session_id: future.session_id,
      activity: futureActivity,
      task: 'Renamed future host task',
      usage_client: 'Claude Code',
    }).state,
    'linked',
  );
  const preservedHost = z
    .object({ usage_client: z.string().nullable() })
    .parse(
      database
        .prepare('SELECT usage_client FROM cloud_monitor_v1_chats WHERE id = ?')
        .get(future.thread),
    );
  assert.equal(preservedHost.usage_client, 'FutureClient');

  // Version 8 includes host on state/detail replies; versions 7 and 6 omit it on both endpoints.
  const readMonitor = async (
    path: string,
    version: string,
  ): Promise<unknown> => {
    const url = new URL(`https://monitor.example/monitor/${path}`);
    url.searchParams.set(activityControlQuery, version);
    const response = await monitorResponse(
      new Request(url),
      store,
      [],
      () => Promise.reject(new Error('No image requested.')),
      noFiles,
    );
    assert.equal(response.status, 200);
    return response.json();
  };
  const v8 = monitorSnapshotSchema.parse(
    await readMonitor('state', activityControlVersion),
  );
  assert.equal(
    v8.chats.find((chat) => chat.id === claudeCode.thread)?.host,
    'Claude Code',
  );
  assert.equal(
    v8.chats.find((chat) => chat.id === refined.thread)?.host,
    'Antigravity',
  );
  const v8Detail = monitorChatDetailSchema.parse(
    await readMonitor(`chat?chat=${claudeCode.thread}`, activityControlVersion),
  );
  assert.equal(v8Detail.chat.host, 'Claude Code');

  for (const legacyVersion of ['7', '6']) {
    const legacyState = z
      .object({ chats: z.array(z.record(z.string(), z.unknown())) })
      .parse(await readMonitor('state', legacyVersion));
    assert.equal(
      legacyState.chats.every((chat) => !('host' in chat)),
      true,
      legacyVersion,
    );
    const legacyDetail = z
      .object({ chat: z.record(z.string(), z.unknown()) })
      .parse(
        await readMonitor(`chat?chat=${claudeCode.thread}`, legacyVersion),
      );
    assert.equal('host' in legacyDetail.chat, false, legacyVersion);
  }

  // Forward compatibility: an already-open v8 viewer maps future unknown host names to null.
  const futureHostChat = monitorChatSchema.parse({
    ...v8Detail.chat,
    host: 'FutureClient',
  });
  assert.equal(futureHostChat.host, null);

  assert.equal(activityControlLevel(null), 0);
  assert.equal(activityControlLevel('0'), 0);
  assert.equal(activityControlLevel('08'), 0);
  assert.equal(activityControlLevel('9'), 9);
  assert.equal(activityControlLevel('10'), 10);
  assert.equal(activityControlLevel('11'), 0);
  assert.equal(activityControlLevel('abc'), 0);
  assert.equal(activityControlLevel('1'), 1);
  assert.equal(activityControlLevel('7'), 7);
  assert.equal(activityControlLevel('8'), 8);
});

void it('persists Claude Desktop chat_url links and hides them from pre-v7 Monitor viewers', async (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const desktopLink =
    'claude://code/continue?session=local_54029d1e-fad3-4e0b-8fee-5e577f1f793e';
  const webLink = 'https://claude.ai/chat/12345';
  const desktop = store.track({
    kind: 'connect',
    activity: workerActivity(),
    native: null,
    agent: 'Claude Code',
    task: 'Desktop session task',
    chat_url: desktopLink,
  });
  assert.equal(desktop.state, 'linked');
  const web = store.track({
    kind: 'connect',
    activity: workerActivity(),
    native: null,
    agent: 'Claude',
    task: 'Web session task',
    chat_url: webLink,
  });
  assert.equal(web.state, 'linked');

  const read = async (path: string, version: string): Promise<unknown> => {
    const url = new URL(`https://monitor.example/monitor/${path}`);
    url.searchParams.set(activityControlQuery, version);
    const response = await monitorResponse(
      new Request(url),
      store,
      [],
      () => Promise.reject(new Error('No image requested.')),
      noFiles,
    );
    assert.equal(response.status, 200);
    return response.json();
  };

  for (const supportedVersion of ['7', activityControlVersion]) {
    const state = monitorSnapshotSchema.parse(
      await read('state', supportedVersion),
    );
    assert.equal(
      state.chats.find((chat) => chat.id === desktop.thread)?.chat_url,
      desktopLink,
      supportedVersion,
    );
    const detail = monitorChatDetailSchema.parse(
      await read(`chat?chat=${desktop.thread}`, supportedVersion),
    );
    assert.equal(detail.chat.chat_url, desktopLink, supportedVersion);
  }

  const v6 = monitorSnapshotSchema.parse(await read('state', '6'));
  assert.equal(
    v6.chats.find((chat) => chat.id === desktop.thread)?.chat_url,
    null,
  );
  assert.equal(
    v6.chats.find((chat) => chat.id === web.thread)?.chat_url,
    webLink,
  );
  const v6Detail = monitorChatDetailSchema.parse(
    await read(`chat?chat=${desktop.thread}`, '6'),
  );
  assert.equal(v6Detail.chat.chat_url, null);
});

void it('update_activity fills a blank unedited chat_url, bumps tasksEpoch, and preserves existing or manually edited links', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const desktopLink =
    'claude://code/continue?session=local_54029d1e-fad3-4e0b-8fee-5e577f1f793e';
  const secondLink =
    'claude://code/continue?session=local_99999999-fad3-4e0b-8fee-5e577f1f793e';
  const activityId = workerActivity();
  const connected = store.track({
    kind: 'connect',
    activity: activityId,
    native: null,
    agent: 'Claude Code',
    task: 'Attach chat link after connect',
    chat_url: null,
  });
  assert.equal(connected.state, 'linked');
  assert.equal(store.getChat(connected.thread)?.chat_url, null);

  // 1. Filling a blank unedited bookmark updates chat_url and bumps tasksEpoch.
  const epochBeforeAttach = store.tasksEpoch();
  const attached = store.track({
    kind: 'update',
    session_id: connected.session_id,
    activity: activityId,
    chat_url: desktopLink,
  });
  assert.equal(attached.state, 'linked');
  assert.equal(store.getChat(connected.thread)?.chat_url, desktopLink);
  assert.equal(store.tasksEpoch(), epochBeforeAttach + 1);

  // 2. A later automatic chat_url does not overwrite an existing valid automatic link.
  const epochBeforeRepeat = store.tasksEpoch();
  const repeated = store.track({
    kind: 'update',
    session_id: connected.session_id,
    activity: activityId,
    chat_url: secondLink,
  });
  assert.equal(repeated.state, 'linked');
  assert.equal(store.getChat(connected.thread)?.chat_url, desktopLink);
  assert.equal(store.tasksEpoch(), epochBeforeRepeat);

  // 3. Manual removal (chat_link_edited = 1) is preserved against subsequent update_activity chat_url.
  store.linkChat({ chat: connected.thread, chat_url: null });
  assert.equal(store.getChat(connected.thread)?.chat_url, null);
  const epochAfterRemoval = store.tasksEpoch();
  const afterRemoval = store.track({
    kind: 'update',
    session_id: connected.session_id,
    activity: activityId,
    chat_url: secondLink,
  });
  assert.equal(afterRemoval.state, 'linked');
  assert.equal(store.getChat(connected.thread)?.chat_url, null);
  assert.equal(store.tasksEpoch(), epochAfterRemoval);
});

void it('stops a task family by thread with the same Stop transition as Monitor and excludes a recreated root', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const native = 'codex:' + task;
  const root = registeredWorker(store, task, { native });
  const worker = registeredWorker(store, otherTask, { parent_activity: task });
  const outsider = registeredWorker(store, workerActivity());

  // Missing thread returns null without mutating tasksEpoch.
  const epochBeforeMissing = store.tasksEpoch();
  assert.equal(store.stopActivityForThread('f'.repeat(32)), null);
  assert.equal(store.tasksEpoch(), epochBeforeMissing);

  // Stopping via a worker thread stops the entire family identically to Monitor's Stop task.
  const first = store.stopActivityForThread(worker.thread);
  assert.ok(first !== null);
  assert.deepEqual(
    [...first.threads].sort(),
    [root.thread, worker.thread].sort(),
  );
  assert.equal(first.completed.length, 2);
  const stopId = controlOf(reopen(), root.thread).stop_id;
  assert.ok(stopId);
  assert.equal(controlOf(store, worker.thread).stop_id, stopId);
  assert.equal(
    store.activityWorkRejection(root.thread)?.code,
    'activity-stopped',
  );
  assert.equal(
    store.activityWorkRejection(worker.thread)?.code,
    'activity-stopped',
  );
  assert.equal(store.activityWorkRejection(outsider.thread), undefined);

  // Repeating Stop for an already-stopped family is idempotent and returns the same family threads.
  const epochAfterStop = store.tasksEpoch();
  const repeated = store.stopActivityForThread(root.thread);
  assert.ok(repeated !== null);
  assert.deepEqual(repeated.completed, []);
  assert.deepEqual(
    [...repeated.threads].sort(),
    [root.thread, worker.thread].sort(),
  );
  assert.equal(store.tasksEpoch(), epochAfterStop);

  // Deleting the root and recreating a chat at the same ID leaves the orphaned worker's
  // Stop scoped to surviving old-family workers only, never the recreated root.
  store.deleteChat(root.thread, creationRevision(store, root.thread));
  connectFixture(database, store, {
    ...registrationDetails,
    thread: root.thread,
  });
  const orphanStop = store.stopActivityForThread(worker.thread);
  assert.ok(orphanStop !== null);
  assert.deepEqual(orphanStop.threads, [worker.thread]);
  assert.equal(store.activityWorkRejection(root.thread), undefined);
});

void it('stops a still-working root when Stop is triggered from a finished worker thread', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const root = registeredWorker(store, task);
  const worker = registeredWorker(store, otherTask, { parent_activity: task });
  const done = store.track({
    kind: 'update',
    activity: otherTask,
    session_id: worker.session_id,
    report: { state: 'done' },
  });
  assert.equal(done.state, 'linked');
  assert.equal(controlOf(store, worker.thread).state, 'stopped');
  assert.equal(controlOf(store, root.thread).state, 'working');

  const stopped = store.stopActivityForThread(worker.thread);
  assert.ok(stopped !== null);
  assert.equal(stopped.completed.length, 1);
  assert.deepEqual(
    [...stopped.threads].sort(),
    [root.thread, worker.thread].sort(),
  );
  assert.ok(controlOf(reopen(), root.thread).stop_id);
  assert.equal(
    store.activityWorkRejection(root.thread)?.code,
    'activity-stopped',
  );
});

void it('Monitor changeActivityControl stops a still-working root when invoked on a finished worker or after root resumes', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const root = registeredWorker(store, task);
  const worker = registeredWorker(store, otherTask, { parent_activity: task });
  const done = store.track({
    kind: 'update',
    activity: otherTask,
    session_id: worker.session_id,
    report: { state: 'done' },
  });
  assert.equal(done.state, 'linked');

  // Calling Monitor's Stop path on the finished worker still stops the working root.
  const firstCompleted = store.changeActivityControl({
    chat: worker.thread,
    createdRevision: creationRevision(store, worker.thread),
    action: 'stop',
  });
  assert.equal(firstCompleted.length, 1);
  const firstStopId = controlOf(reopen(), root.thread).stop_id;
  assert.ok(firstStopId);
  assert.equal(
    store.activityWorkRejection(root.thread)?.code,
    'activity-stopped',
  );

  // After root acknowledges Stop and later resumes working, Monitor's Stop path issues a new stop_id.
  assert.equal(
    store.track({
      kind: 'update',
      activity: task,
      session_id: root.session_id,
      stop_id: firstStopId,
      report: { state: 'stopped' },
    }).state,
    'linked',
  );
  assert.equal(
    store.track({
      kind: 'update',
      activity: task,
      session_id: root.session_id,
      report: { state: 'working' },
    }).state,
    'linked',
  );
  const secondCompleted = store.changeActivityControl({
    chat: worker.thread,
    createdRevision: creationRevision(store, worker.thread),
    action: 'stop',
  });
  assert.equal(secondCompleted.length, 1);
  const secondStopId = controlOf(reopen(), root.thread).stop_id;
  assert.ok(secondStopId && secondStopId !== firstStopId);
});

void it('keeps response status with the captured image and only shares it with opted-in viewers', async (context) => {
  const { database, store, reopen } = fixture(true);
  context.after(() => {
    database.close();
  });
  connectFixture(database, store, {
    thread: task,
    agent: 'Claude',
    task: 'Check the listing',
    chat_url: null,
  });
  const request = crypto.randomUUID();
  store.seen({ thread: task }, 'see_page', browserA, request);
  const original = observation(browserA);
  const image = { ...original, response_status: 404 };
  const receipt = { request, policy_revision: 0, observation: original };
  for (const observation of [original, image]) {
    const { url, body } = captureUpload('https://monitor.example', {
      ...receipt,
      observation,
    });
    assert.equal(
      url.searchParams.get('response_status'),
      observation === original ? null : '404',
    );
    assert.deepEqual(JSON.parse(body), receipt);
  }
  for (const response_status of [0, 99, 404.5, 600, '404'])
    assert.equal(
      monitorObservationSchema.safeParse({ ...image, response_status }).success,
      false,
    );
  store.capture(browserA, request, image);
  store.capture(browserA, request, image);
  assert.throws(() => {
    store.capture(browserA, request, { ...image, response_status: 200 });
  }, /receipt differs/u);
  store.finish(request, 'completed');
  const resumed = reopen();
  const read = async (optIn: string) => {
    const response = await monitorResponse(
      new Request(
        `https://monitor.example/monitor/history?chat=${task}&activity_control=${activityControlVersion}${optIn}`,
      ),
      resumed,
      [],
      () => Promise.reject(new Error('No image requested.')),
      noFiles,
    );
    assert.equal(response.status, 200);
    return historyPageSchema.parse(await response.json()).entries[0];
  };
  const legacy = await read('');
  assert.ok(legacy);
  assert.equal('response_status' in legacy, false);
  assert.equal(legacy.status, 'completed');
  assert.deepEqual(await read('&page_status=1'), {
    ...legacy,
    response_status: 404,
  });
  assert.deepEqual(await read('&page_status=2'), legacy);
  assert.deepEqual(resumed.getChat(task)?.latestImage, legacy);
});

void it('persists action failedFrom, migrates older action tables, and omits failedFrom for pre-v9 viewers', async (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  connectFixture(database, store, {
    thread: task,
    agent: 'Claude',
    task: 'Form fill with partial stop',
    chat_url: null,
  });
  const viewA = crypto.randomUUID();
  const viewB = crypto.randomUUID();
  const reqId = crypto.randomUUID();
  store.seen({ thread: task }, 'write_fields', browserA, reqId, {
    view: viewA,
    points: [
      { x: 10, y: 20 },
      { x: 30, y: 40 },
      { x: 50, y: 60 },
    ],
  });
  store.capture(browserA, reqId, observation(browserA));
  store.finish(reqId, 'failed', {
    view: viewB,
    attempted: true,
    failedFrom: 2,
  });

  const history = store.history(task);
  assert.equal(history.entries[0]?.action?.failedFrom, 2);
  assert.equal(store.getChat(task)?.activity?.action?.failedFrom, 2);
  assert.equal(store.getChat(task)?.latestImage?.action?.failedFrom, 2);

  const read = async (path: string, version: string): Promise<unknown> => {
    const url = new URL(`https://monitor.example/monitor/${path}`);
    url.searchParams.set(activityControlQuery, version);
    const response = await monitorResponse(
      new Request(url),
      store,
      [],
      () => Promise.reject(new Error('No image requested.')),
      noFiles,
    );
    assert.equal(response.status, 200);
    return response.json();
  };

  // v9 receives failedFrom on history, state, and chat detail.
  const v9History = historyPageSchema.parse(
    await read(`history?chat=${task}`, activityControlVersion),
  );
  assert.equal(v9History.entries[0]?.action?.failedFrom, 2);
  const v9State = monitorSnapshotSchema.parse(
    await read('state', activityControlVersion),
  );
  const v9StateChat = v9State.chats.find((chat) => chat.id === task);
  assert.ok(v9StateChat !== undefined);
  assert.equal(v9StateChat.activity?.action?.failedFrom, 2);
  assert.equal(v9StateChat.latestImage?.action?.failedFrom, 2);
  const v9Chat = monitorChatDetailSchema.parse(
    await read(`chat?chat=${task}`, activityControlVersion),
  );
  assert.equal(v9Chat.chat.activity?.action?.failedFrom, 2);
  assert.equal(v9Chat.chat.latestImage?.action?.failedFrom, 2);

  // Pre-v9 viewers validate action strictly without failedFrom.
  const legacyChatProjection = z.object({
    id: z.string(),
    activity: z
      .object({ action: z.record(z.string(), z.unknown()).nullable() })
      .nullable(),
    latestImage: z
      .object({ action: z.record(z.string(), z.unknown()).nullable() })
      .nullable(),
  });
  for (const legacyVersion of ['8', '7']) {
    const legacyHistory = z
      .object({
        entries: z.array(
          z.object({
            action: z.record(z.string(), z.unknown()).nullable(),
          }),
        ),
      })
      .parse(await read(`history?chat=${task}`, legacyVersion));
    assert.equal(
      'failedFrom' in (legacyHistory.entries[0]?.action ?? {}),
      false,
      legacyVersion,
    );
    const legacyState = z
      .object({ chats: z.array(legacyChatProjection) })
      .parse(await read('state', legacyVersion));
    const legacyStateChat = legacyState.chats.find((chat) => chat.id === task);
    assert.ok(legacyStateChat !== undefined, legacyVersion);
    assert.equal(
      'failedFrom' in (legacyStateChat.activity?.action ?? {}),
      false,
      legacyVersion,
    );
    assert.equal(
      'failedFrom' in (legacyStateChat.latestImage?.action ?? {}),
      false,
      legacyVersion,
    );
    const legacyDetail = z
      .object({ chat: legacyChatProjection })
      .parse(await read(`chat?chat=${task}`, legacyVersion));
    assert.equal(
      'failedFrom' in (legacyDetail.chat.activity?.action ?? {}),
      false,
      legacyVersion,
    );
    assert.equal(
      'failedFrom' in (legacyDetail.chat.latestImage?.action ?? {}),
      false,
      legacyVersion,
    );
  }

  // Rollback compatibility: a pre-v9 Worker reading or writing the migrated
  // table ignores nullable `failed_from`, and v9 reads back rows written
  // during rollback without `failedFrom`.
  const rollbackRead = z
    .object({ view: z.string(), points: z.string() })
    .parse(
      database
        .prepare(
          'SELECT view, points FROM cloud_monitor_v1_actions WHERE request = ?',
        )
        .get(reqId),
    );
  assert.equal(rollbackRead.view, viewA);
  const rollbackReqId = crypto.randomUUID();
  const rollbackView = crypto.randomUUID();
  store.seen({ thread: task }, 'click', browserA, rollbackReqId);
  database
    .prepare(
      'INSERT INTO cloud_monitor_v1_actions (request, view, points) VALUES (?, ?, ?)',
    )
    .run(rollbackReqId, rollbackView, JSON.stringify([{ x: 5, y: 6 }]));
  store.capture(browserA, rollbackReqId, observation(browserA));
  store.finish(rollbackReqId, 'failed', { view: null, attempted: true });
  const rollbackEntry = store.history(task).entries[0];
  assert.deepEqual(rollbackEntry?.action, {
    view: rollbackView,
    points: [{ x: 5, y: 6 }],
  });

  // Migrating an older actions table without `failed_from` preserves existing rows.
  database.exec('DROP TABLE cloud_monitor_v1_actions');
  database.exec(`CREATE TABLE cloud_monitor_v1_actions (
    request TEXT PRIMARY KEY, view TEXT, points TEXT, result_view TEXT
  )`);
  database
    .prepare(
      'INSERT INTO cloud_monitor_v1_actions (request, view, points, result_view) VALUES (?, ?, ?, ?)',
    )
    .run(reqId, viewA, JSON.stringify([{ x: 10, y: 20 }]), viewB);
  const migrated = reopen();
  const legacyRow = migrated
    .history(task)
    .entries.find((entry) => entry.view === viewB);
  assert.deepEqual(legacyRow?.action, {
    view: viewA,
    points: [{ x: 10, y: 20 }],
  });
});

void it('persists per-stream focusTarget across running and attempted steps, resolves prior views, clears unconfirmed and reply-less rejections, isolates workers, migrates older request tables, and gates focusTarget on focus_target=1', async (context) => {
  const { database, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  // Simulate an older database whose requests table predates the tab column and focus-target index.
  database.exec(`
    DROP INDEX cloud_monitor_v1_request_focus_target;
    ALTER TABLE cloud_monitor_v1_requests DROP COLUMN tab;
  `);
  const legacyRequest = crypto.randomUUID();
  database
    .prepare(
      `INSERT INTO cloud_monitor_v1_chats (id, label, first_at, last_at, created_revision)
      VALUES (?, 'Legacy task', 1, 1, 0)`,
    )
    .run(task);
  database
    .prepare(
      `INSERT INTO cloud_monitor_v1_requests (id, chat, browser, operation, at, status, capture_state)
      VALUES (?, ?, ?, 'see_page', 1, 'completed', 'pending')`,
    )
    .run(legacyRequest, task, browserA);
  const migrated = reopen();
  migrated.capture(browserA, legacyRequest, observation(browserA));
  assert.equal(migrated.getChat(task)?.focusTarget, null);

  // Direct tab-targeted command exposes focusTarget while running and retains it once completed.
  const seeRequest = crypto.randomUUID();
  const viewId = crypto.randomUUID();
  migrated.seen(
    { thread: task },
    'see_page',
    browserA,
    seeRequest,
    null,
    undefined,
    null,
    42,
  );
  assert.deepEqual(migrated.getChat(task)?.focusTarget, {
    browser: browserA,
    tab: 42,
  });
  migrated.finish(seeRequest, 'completed', { view: viewId, attempted: true });
  migrated.capture(browserA, seeRequest, observation(browserA));
  assert.deepEqual(migrated.getChat(task)?.focusTarget, {
    browser: browserA,
    tab: 42,
  });
  assert.equal(migrated.tabForView(browserA, viewId), 42);
  assert.equal(migrated.tabForView(browserB, viewId), null);
  assert.equal(migrated.tabForView(browserA, crypto.randomUUID()), null);

  // Moving to another tab updates focusTarget while running and keeps it after an attempted failure.
  const attemptedFailure = crypto.randomUUID();
  migrated.seen(
    { thread: task },
    'see_page',
    browserA,
    attemptedFailure,
    null,
    undefined,
    null,
    88,
  );
  assert.deepEqual(migrated.getChat(task)?.focusTarget, {
    browser: browserA,
    tab: 88,
  });
  migrated.finish(attemptedFailure, 'failed', { view: null, attempted: true });
  assert.deepEqual(migrated.getChat(task)?.focusTarget, {
    browser: browserA,
    tab: 88,
  });

  // A dispatch failure without a confirmed tab (e.g. missing/closed tab with action: null) clears its tab and restores the prior target.
  const missingTabRequest = crypto.randomUUID();
  migrated.seen(
    { thread: task },
    'see_page',
    browserA,
    missingTabRequest,
    null,
    undefined,
    null,
    777,
  );
  migrated.finish(missingTabRequest, 'failed', {
    view: null,
    attempted: true,
    keepTab: false,
  });
  assert.deepEqual(migrated.getChat(task)?.focusTarget, {
    browser: browserA,
    tab: 88,
  });

  // A rejected unattempted command (e.g. excluded page) also clears its tab and restores the prior target.
  const rejectedRequest = crypto.randomUUID();
  migrated.seen(
    { thread: task },
    'see_page',
    browserA,
    rejectedRequest,
    null,
    undefined,
    null,
    778,
  );
  migrated.finish(rejectedRequest, 'failed', { view: null, attempted: false });
  assert.deepEqual(migrated.getChat(task)?.focusTarget, {
    browser: browserA,
    tab: 88,
  });

  // View-targeted action inherits tab via tabForView.
  const clickRequest = crypto.randomUUID();
  const resolvedTab = migrated.tabForView(browserA, viewId);
  assert.equal(resolvedTab, 42);
  migrated.seen(
    { thread: task },
    'click',
    browserA,
    clickRequest,
    { view: viewId, points: [{ x: 10, y: 20 }] },
    undefined,
    null,
    resolvedTab,
  );
  migrated.finish(clickRequest, 'completed', {
    view: crypto.randomUUID(),
    attempted: true,
  });
  migrated.capture(browserA, clickRequest, observation(browserA));
  assert.deepEqual(migrated.getChat(task)?.focusTarget, {
    browser: browserA,
    tab: 42,
  });

  // open_link learns its target tab on completion without needing a screenshot.
  const openRequest = crypto.randomUUID();
  migrated.seen(
    { thread: task },
    'open_link',
    browserA,
    openRequest,
    null,
    undefined,
    null,
    null,
  );
  migrated.finish(openRequest, 'completed', {
    view: null,
    attempted: true,
    tab: 99,
  });
  assert.deepEqual(migrated.getChat(task)?.focusTarget, {
    browser: browserA,
    tab: 99,
  });

  // A sub-agent's activity never overwrites the main agent's exact stream focusTarget.
  const rootActivity = workerActivity();
  const root = registeredWorker(migrated, rootActivity, {
    task: 'Coordinate sub agent',
  });
  const worker = registeredWorker(migrated, workerActivity(), {
    parent_activity: rootActivity,
    task: 'Inspect worker tab',
  });
  const rootOpen = crypto.randomUUID();
  migrated.seen(
    { thread: root.thread },
    'open_link',
    browserA,
    rootOpen,
    null,
    undefined,
    null,
    null,
  );
  migrated.finish(rootOpen, 'completed', {
    view: null,
    attempted: true,
    tab: 101,
  });
  const workerSee = crypto.randomUUID();
  migrated.seen(
    { thread: worker.thread },
    'see_page',
    browserB,
    workerSee,
    null,
    undefined,
    null,
    202,
  );
  // While the worker runs (taking over root.activityThread), root still points at its own tab 101.
  assert.equal(migrated.getChat(root.thread)?.activityThread, worker.thread);
  assert.deepEqual(migrated.getChat(root.thread)?.focusTarget, {
    browser: browserA,
    tab: 101,
  });
  migrated.finish(workerSee, 'completed', { view: null, attempted: true });
  assert.deepEqual(migrated.getChat(root.thread)?.focusTarget, {
    browser: browserA,
    tab: 101,
  });
  assert.deepEqual(migrated.getChat(worker.thread)?.focusTarget, {
    browser: browserB,
    tab: 202,
  });

  // Partial covering index avoids scanning legacy/null-tab history for both unscoped and browser-scoped focusTarget lookups.
  for (const [scoped, params] of [
    [false, [task]],
    [true, [task, browserA]],
  ] as const) {
    const plan = database
      .prepare(`EXPLAIN QUERY PLAN ${focusTargetSql(scoped)}`)
      .all(...params)
      .map((row) => z.object({ detail: z.string() }).parse(row).detail)
      .join(' ');
    assert.match(plan, /COVERING INDEX cloud_monitor_v1_request_focus_target/u);
  }
  const tabForViewPlan = database
    .prepare(
      `EXPLAIN QUERY PLAN
      SELECT request.tab
      FROM cloud_monitor_v1_actions AS action
      JOIN cloud_monitor_v1_requests AS request ON request.id = action.request
      WHERE action.result_view = ? AND request.browser = ?
      LIMIT 1`,
    )
    .all(viewId, browserA)
    .map((row) => z.object({ detail: z.string() }).parse(row).detail)
    .join(' ');
  assert.match(tabForViewPlan, /INDEX cloud_monitor_v1_action_result_view/u);

  // A reply-less settlement (timeout/disconnect calling finish without an effect) clears the provisional tab and restores the prior target.
  const timedOutRequest = crypto.randomUUID();
  migrated.seen(
    { thread: task },
    'see_page',
    browserA,
    timedOutRequest,
    null,
    undefined,
    null,
    779,
  );
  assert.deepEqual(migrated.getChat(task)?.focusTarget, {
    browser: browserA,
    tab: 779,
  });
  migrated.finish(timedOutRequest, 'unknown');
  assert.deepEqual(migrated.getChat(task)?.focusTarget, {
    browser: browserA,
    tab: 99,
  });

  // Startup recovery of an interrupted running request also clears its provisional tab and restores the prior target.
  const interruptedRequest = crypto.randomUUID();
  migrated.seen(
    { thread: task },
    'see_page',
    browserA,
    interruptedRequest,
    null,
    undefined,
    null,
    780,
  );
  assert.deepEqual(migrated.getChat(task)?.focusTarget, {
    browser: browserA,
    tab: 780,
  });
  assert.deepEqual(reopen().getChat(task)?.focusTarget, {
    browser: browserA,
    tab: 99,
  });

  // Rollback compatibility: an older Worker without tab awareness can still
  // insert into cloud_monitor_v1_requests (leaving tab NULL) and read rows
  // written during rollout without error; reopening preserves the last known tab.
  const rolledBackRequest = crypto.randomUUID();
  database
    .prepare(
      `INSERT INTO cloud_monitor_v1_requests
      (id, chat, browser, operation, at, status, capture_state, caption_title, caption, attached_file)
      VALUES (?, ?, ?, 'see_page', 9999, 'completed', 'pending', NULL, NULL, NULL)`,
    )
    .run(rolledBackRequest, task, browserA);
  const rolledBackRow = database
    .prepare(
      'SELECT id, chat, browser, operation, status FROM cloud_monitor_v1_requests WHERE id = ?',
    )
    .get(openRequest);
  assert.ok(rolledBackRow !== undefined);
  assert.deepEqual(reopen().getChat(task)?.focusTarget, {
    browser: browserA,
    tab: 99,
  });

  // Additive opt-in gating: focus_target=1 includes focusTarget; viewers without focus_target=1 omit it.
  const readMonitor = async (
    path: string,
    version: string,
    includeFocusTarget: boolean,
  ): Promise<unknown> => {
    const url = new URL(`https://monitor.example/monitor/${path}`);
    url.searchParams.set(activityControlQuery, version);
    if (includeFocusTarget)
      url.searchParams.set(focusTargetQuery, focusTargetVersion);
    const response = await monitorResponse(
      new Request(url),
      migrated,
      [],
      () => Promise.reject(new Error('No image requested.')),
      noFiles,
    );
    assert.equal(response.status, 200);
    return response.json();
  };

  for (const version of [activityControlVersion, '8']) {
    const optedInState = monitorSnapshotSchema.parse(
      await readMonitor('state', version, true),
    );
    const optedInChat = optedInState.chats.find((chat) => chat.id === task);
    assert.ok(optedInChat !== undefined, version);
    assert.deepEqual(
      optedInChat.focusTarget,
      { browser: browserA, tab: 99 },
      version,
    );
    const optedInDetail = monitorChatDetailSchema.parse(
      await readMonitor(`chat?chat=${task}`, version, true),
    );
    assert.deepEqual(
      optedInDetail.chat.focusTarget,
      { browser: browserA, tab: 99 },
      version,
    );
  }

  for (const legacyVersion of [activityControlVersion, '8', '7', '6']) {
    const legacyState = z
      .object({
        chats: z.array(z.record(z.string(), z.unknown())),
      })
      .parse(await readMonitor('state', legacyVersion, false));
    assert.equal(
      legacyState.chats.every((chat) => !('focusTarget' in chat)),
      true,
      legacyVersion,
    );
    const legacyDetail = z
      .object({
        chat: z.record(z.string(), z.unknown()),
      })
      .parse(await readMonitor(`chat?chat=${task}`, legacyVersion, false));
    assert.equal('focusTarget' in legacyDetail.chat, false, legacyVersion);
  }
});

void it('does not attribute a reused activity to the app from a prior run', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const app = {
    app_name: 'Research Client',
    app_domain: 'example.org',
    app_connection_key: 'a'.repeat(64),
  };
  const native = 'codex:' + task;
  const binding = store.track(
    {
      kind: 'connect',
      activity: task,
      native,
      ...registrationDetails,
    },
    undefined,
    false,
    app,
  );
  assert.equal(binding.state, 'linked');
  const next = registeredWorker(store, otherTask, {
    native,
    task: 'A different task',
  });
  assert.equal(next.thread, binding.thread);
  const [completion] = store.changeActivityControl({
    chat: next.thread,
    createdRevision: creationRevision(store, next.thread),
    action: 'stop',
  });
  assert.equal(completion?.outcome, 'stopped');
  assert.equal(completion.app, undefined);
});

void it('ignores a stale or future app snapshot left by a different Worker', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const first = registeredWorker(store, task);
  const second = registeredWorker(store, otherTask);
  const sql = database.prepare(`UPDATE cloud_monitor_v1_chats
    SET usage_app = ?, run_started_at = 10 WHERE id = ?`);
  const app = {
    app_name: 'Research Client',
    app_domain: 'example.org',
    app_connection_key: 'a'.repeat(64),
  };
  sql.run(JSON.stringify({ app, runStartedAt: 9 }), first.thread);
  sql.run(
    JSON.stringify({ app: { ...app, future_key: 1 }, runStartedAt: 10 }),
    second.thread,
  );
  const renewed = reopen();
  for (const binding of [first, second]) {
    const [completed] = renewed.changeActivityControl({
      chat: binding.thread,
      createdRevision: creationRevision(renewed, binding.thread),
      action: 'stop',
    });
    assert.equal(completed?.outcome, 'stopped');
    assert.equal(completed.app, undefined);
  }
});

void it('keeps stored notes intact but sends only help requests to every Monitor version', async (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const doneActivity = workerActivity();
  const doneTask = registeredWorker(store, doneActivity);
  const doneNote = 'Compared three routes and picked the nonstop option.';
  const updatedDone = store.track({
    kind: 'update',
    session_id: doneTask.session_id,
    activity: doneActivity,
    report: { state: 'done', note: doneNote },
  });
  assert.equal(updatedDone.state, 'linked');
  assert.deepEqual(updatedDone.report, { state: 'done', note: doneNote });

  const stoppedActivity = workerActivity();
  const stoppedTask = registeredWorker(store, stoppedActivity);
  const [stoppedPending] = store.changeActivityControl({
    chat: stoppedTask.thread,
    createdRevision: creationRevision(store, stoppedTask.thread),
    action: 'stop',
  });
  assert.equal(stoppedPending?.outcome, 'stopped');
  const stopId = controlOf(store, stoppedTask.thread).stop_id;
  assert.ok(stopId);
  const stoppedNote = 'Stopped before checkout.';
  assert.equal(
    store.track({
      kind: 'update',
      session_id: stoppedTask.session_id,
      activity: stoppedActivity,
      stop_id: stopId,
      report: { state: 'stopped', note: stoppedNote },
    }).state,
    'linked',
  );

  const helpActivity = workerActivity();
  const helpTask = registeredWorker(store, helpActivity);
  const helpNote = 'Sign in to continue.';
  assert.equal(
    store.track({
      kind: 'update',
      session_id: helpTask.session_id,
      activity: helpActivity,
      report: { state: 'needs_help', note: helpNote },
    }).state,
    'linked',
  );

  const reopened = reopen();
  assert.deepEqual(reopened.getChat(doneTask.thread)?.report, {
    state: 'done',
    note: doneNote,
  });
  const storedDoneRow = z
    .object({ activity_report: z.string(), done_note: z.string().nullable() })
    .parse(
      database
        .prepare(
          'SELECT activity_report, done_note FROM cloud_monitor_v1_chats WHERE id = ?',
        )
        .get(doneTask.thread),
    );
  const originMainDoneReportSchema = z.strictObject({
    state: z.enum(['working', 'done']),
  });
  assert.deepEqual(
    originMainDoneReportSchema.parse(JSON.parse(storedDoneRow.activity_report)),
    { state: 'done' },
  );
  assert.equal(storedDoneRow.done_note, doneNote);

  const read = async (path: string, version?: string): Promise<unknown> => {
    const url = new URL(`https://monitor.example/monitor/${path}`);
    if (version !== undefined)
      url.searchParams.set(activityControlQuery, version);
    const response = await monitorResponse(
      new Request(url),
      reopened,
      [],
      () => Promise.reject(new Error('No image requested.')),
      noFiles,
    );
    assert.equal(response.status, 200);
    return response.json();
  };

  for (const query of ['', `${focusTargetQuery}=${focusTargetVersion}`]) {
    const state = monitorSnapshotSchema.parse(
      await read(`state?${query}`, activityControlVersion),
    );
    assert.deepEqual(
      state.chats.find((chat) => chat.id === doneTask.thread)?.report,
      { state: 'done' },
    );
    assert.deepEqual(
      state.chats.find((chat) => chat.id === stoppedTask.thread)?.report,
      { state: 'stopped' },
    );
    assert.deepEqual(
      state.chats.find((chat) => chat.id === helpTask.thread)?.report,
      { state: 'needs_help', note: helpNote },
    );
    const detail = monitorChatDetailSchema.parse(
      await read(
        `chat?chat=${doneTask.thread}&${query}`,
        activityControlVersion,
      ),
    );
    assert.deepEqual(detail.chat.report, { state: 'done' });
  }

  const legacyStateSchema = z.object({
    chats: z.array(z.object({ id: z.string(), report: z.unknown() })),
  });
  const legacyDetailSchema = z.object({
    chat: z.object({ id: z.string(), report: z.unknown() }),
  });

  for (const legacyVersion of ['9', '8', '2', '1', undefined]) {
    const state = legacyStateSchema.parse(await read('state', legacyVersion));
    assert.deepEqual(
      state.chats.find((chat) => chat.id === doneTask.thread)?.report,
      { state: 'done' },
      String(legacyVersion),
    );
    assert.deepEqual(
      state.chats.find((chat) => chat.id === stoppedTask.thread)?.report,
      legacyVersion === '1' || legacyVersion === undefined
        ? null
        : { state: 'stopped' },
      String(legacyVersion),
    );
    assert.deepEqual(
      state.chats.find((chat) => chat.id === helpTask.thread)?.report,
      { state: 'needs_help', note: helpNote },
      String(legacyVersion),
    );
    const detail = legacyDetailSchema.parse(
      await read(`chat?chat=${doneTask.thread}`, legacyVersion),
    );
    assert.deepEqual(
      detail.chat.report,
      { state: 'done' },
      String(legacyVersion),
    );
  }

  // Transitioning back to working (via seen() reactivation or update_activity) and then
  // done without a note clears done_note so the earlier note cannot leak back.
  reopened.seen(
    { thread: doneTask.thread },
    'see_page',
    browserA,
    crypto.randomUUID(),
    null,
    controlOf(reopened, doneTask.thread).revision,
  );
  assert.deepEqual(reopened.getChat(doneTask.thread)?.report, {
    state: 'working',
  });
  const rowAfterSeen = z
    .object({ activity_report: z.string(), done_note: z.string().nullable() })
    .parse(
      database
        .prepare(
          'SELECT activity_report, done_note FROM cloud_monitor_v1_chats WHERE id = ?',
        )
        .get(doneTask.thread),
    );
  assert.equal(rowAfterSeen.done_note, null);

  const doneAgain = reopened.track({
    kind: 'update',
    session_id: doneTask.session_id,
    activity: doneActivity,
    report: { state: 'done' },
  });
  assert.equal(doneAgain.state, 'linked');
  assert.deepEqual(doneAgain.report, { state: 'done' });
  assert.deepEqual(reopened.getChat(doneTask.thread)?.report, {
    state: 'done',
  });

  // Same guarantee when transitioning via update_activity(working) after a noted done.
  assert.equal(
    reopened.track({
      kind: 'update',
      session_id: doneTask.session_id,
      activity: doneActivity,
      report: { state: 'done', note: 'Second done note.' },
    }).state,
    'linked',
  );
  assert.equal(
    reopened.track({
      kind: 'update',
      session_id: doneTask.session_id,
      activity: doneActivity,
      report: { state: 'working' },
    }).state,
    'linked',
  );
  const doneWithoutNote = reopened.track({
    kind: 'update',
    session_id: doneTask.session_id,
    activity: doneActivity,
    report: { state: 'done' },
  });
  assert.equal(doneWithoutNote.state, 'linked');
  assert.deepEqual(doneWithoutNote.report, { state: 'done' });
  const clearedRow = z
    .object({ activity_report: z.string(), done_note: z.string().nullable() })
    .parse(
      database
        .prepare(
          'SELECT activity_report, done_note FROM cloud_monitor_v1_chats WHERE id = ?',
        )
        .get(doneTask.thread),
    );
  assert.equal(clearedRow.done_note, null);
  assert.deepEqual(reopen().getChat(doneTask.thread)?.report, {
    state: 'done',
  });

  // Rollback compatibility: an older Worker that only updates activity_report
  // without touching done_note triggers cloud_monitor_v1_clear_done_note on leaving done.
  assert.equal(
    reopened.track({
      kind: 'update',
      session_id: doneTask.session_id,
      activity: doneActivity,
      report: { state: 'done', note: 'Pre-rollback done note.' },
    }).state,
    'linked',
  );
  database
    .prepare(
      `UPDATE cloud_monitor_v1_chats SET activity_report = '{"state":"working"}' WHERE id = ?`,
    )
    .run(doneTask.thread);
  database
    .prepare(
      `UPDATE cloud_monitor_v1_chats SET activity_report = '{"state":"done"}' WHERE id = ?`,
    )
    .run(doneTask.thread);
  const rollbackRow = z
    .object({ activity_report: z.string(), done_note: z.string().nullable() })
    .parse(
      database
        .prepare(
          'SELECT activity_report, done_note FROM cloud_monitor_v1_chats WHERE id = ?',
        )
        .get(doneTask.thread),
    );
  assert.equal(rollbackRow.done_note, null);
  assert.deepEqual(reopen().getChat(doneTask.thread)?.report, {
    state: 'done',
  });
});

void it('timestamps, backfills, schedules, and prunes deleted_requests tombstones across upgrades and rollbacks', (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const firstRequest = crypto.randomUUID();
  store.seen({ thread: task }, 'see_page', null, firstRequest);
  const revision = creationRevision(store, task);
  const deletedAt = Date.now();
  store.deleteChat(task, revision);

  // Tombstone timestamp is recorded and surfaced through oldest() so alarms prune it.
  assert.equal(store.oldest(), deletedAt);
  assert.throws(() => {
    store.seen({ thread: task }, 'see_page', null, firstRequest);
  }, /already admitted/u);

  const deletedAtOf = (id: string) =>
    z
      .object({ deleted_at: z.int().nullable() })
      .parse(
        database
          .prepare(
            'SELECT deleted_at FROM cloud_monitor_v1_deleted_requests WHERE id = ?',
          )
          .get(id),
      ).deleted_at;

  // Recreate the shipped pre-upgrade tombstone schema around an existing tombstone.
  database.exec('DROP INDEX cloud_monitor_v1_deleted_request_time');
  database.exec(
    'ALTER TABLE cloud_monitor_v1_deleted_requests DROP COLUMN deleted_at',
  );
  context.mock.timers.tick(2_000);
  const migratedAt = Date.now();
  const migrated = reopen();
  assert.equal(deletedAtOf(firstRequest), migratedAt);
  assert.equal(migrated.oldest(), migratedAt);
  assert.equal(
    database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'cloud_monitor_v1_deleted_request_time'",
      )
      .all().length,
    1,
  );

  // Simulates a rollback Worker inserting a tombstone row without deleted_at.
  const rollbackRequest = crypto.randomUUID();
  database
    .prepare('INSERT INTO cloud_monitor_v1_deleted_requests (id) VALUES (?)')
    .run(rollbackRequest);
  context.mock.timers.tick(5_000);
  const backfilledAt = Date.now();
  const upgraded = reopen();
  assert.equal(deletedAtOf(firstRequest), migratedAt);
  assert.equal(deletedAtOf(rollbackRequest), backfilledAt);

  // Pruning with cutoff between migratedAt and backfilledAt removes only the older tombstone.
  upgraded.expire(migratedAt + 1_000, [], backfilledAt + 1_000);
  assert.equal(upgraded.oldest(), backfilledAt);
  assert.deepEqual(
    database
      .prepare('SELECT id FROM cloud_monitor_v1_deleted_requests')
      .all()
      .map((row) => z.object({ id: z.string() }).parse(row).id),
    [rollbackRequest],
  );
  // Pruning past backfilledAt clears the table and lets oldest() return null.
  upgraded.expire(backfilledAt + 1, [], backfilledAt + 2);
  assert.equal(upgraded.oldest(), null);
});

void it('canonicalizes chatUrlSchema writes while reading pre-upgrade legacy SQLite chat_url rows tolerantly', (context) => {
  const { database, store, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  connectFixture(database, store, {
    thread: task,
    agent: 'Claude',
    task: 'Check links',
    chat_url: null,
  });

  // Scheme-relative and overlong-after-encoding URLs are rejected at ingress.
  for (const invalid of [
    'https:chatgpt.com/c/123',
    'https:/chatgpt.com/c/123',
    'codex:threads/58468bb5-12f4-4215-bd95-1dd34a984709',
    `https://example.com/${'é'.repeat(400)}`,
  ]) {
    assert.throws(() => {
      store.linkChat({ chat: task, chat_url: invalid });
    });
  }

  // Valid URLs are canonicalized to url.href before storage.
  store.linkChat({
    chat: task,
    chat_url: 'HTTPS://Example.COM/chat/my topic',
  });
  assert.equal(
    store.getChat(task)?.chat_url,
    'https://example.com/chat/my%20topic',
  );

  // Legacy scheme-relative row stored before upgrade is canonicalized on read.
  database
    .prepare(
      'UPDATE cloud_monitor_v1_chats SET chat_url = ?, chat_link_edited = 1 WHERE id = ?',
    )
    .run('https:chatgpt.com/c/legacy-123', task);
  const restored = reopen();
  assert.equal(
    restored.getChat(task)?.chat_url,
    'https://chatgpt.com/c/legacy-123',
  );
  assert.equal(
    restored.snapshot([]).chats[0]?.chat_url,
    'https://chatgpt.com/c/legacy-123',
  );

  // Unparseable or overlong-after-encoding legacy row degrades to null instead of throwing.
  for (const corrupt of [
    'not a valid url',
    `https://example.com/${'é'.repeat(400)}`,
  ]) {
    database
      .prepare('UPDATE cloud_monitor_v1_chats SET chat_url = ? WHERE id = ?')
      .run(corrupt, task);
    assert.equal(restored.getChat(task)?.chat_url, null);
    assert.equal(restored.snapshot([]).chats[0]?.chat_url, null);
  }
});

void it('tolerates rolled-back legacy chat_url values in monitorSnapshotSchema while write ingress rejects them', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  connectFixture(database, store, {
    thread: task,
    agent: 'Claude',
    task: 'Verify rollback tolerance',
    chat_url: null,
  });
  const baseSnapshot = store.snapshot([]);
  const [baseChat] = baseSnapshot.chats;
  assert.ok(baseChat);

  const parseWithChatUrl = (rawChatUrl: string | null) =>
    monitorSnapshotSchema.parse({
      ...baseSnapshot,
      chats: [{ ...baseChat, chat_url: rawChatUrl }],
    }).chats[0]?.chat_url;

  assert.equal(
    parseWithChatUrl('https:chatgpt.com/c/123'),
    'https://chatgpt.com/c/123',
  );
  assert.equal(
    parseWithChatUrl(`https://example.com/${'é'.repeat(400)}`),
    null,
  );
  assert.equal(parseWithChatUrl('javascript:alert(1)'), null);
  assert.equal(parseWithChatUrl(null), null);

  // Strict write ingress still rejects legacy scheme-relative URLs.
  assert.equal(
    chatUrlSchema.safeParse('https:chatgpt.com/c/123').success,
    false,
  );
  assert.equal(
    chatLinkSchema.safeParse({
      chat: task,
      chat_url: 'https:chatgpt.com/c/123',
    }).success,
    false,
  );
  assert.equal(
    trackingRequestSchema.safeParse({
      kind: 'connect',
      activity: task,
      task: 'Verify rollback tolerance',
      agent: 'Claude',
      chat_url: 'https:chatgpt.com/c/123',
      native: null,
    }).success,
    false,
  );
  assert.equal(
    trackingRequestSchema.safeParse({
      kind: 'update',
      session_id: browserA,
      activity: task,
      chat_url: 'https:chatgpt.com/c/123',
    }).success,
    false,
  );
});

void it('FIFO-evicts oldest completed tasks beyond 5,000 while keeping active running tasks', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  database.exec('BEGIN');
  // Seed 4,999 completed tasks plus 1 older active running task (total = 5,000).
  database.exec(`WITH RECURSIVE rows(n) AS (
    VALUES(1) UNION ALL SELECT n + 1 FROM rows WHERE n < 5000
  )
  INSERT INTO cloud_monitor_v1_chats (id, label, first_at, last_at, created_revision, activity_report)
  SELECT printf('%032x', n), 'Task', 1000 + n, 1000 + n, 1, '{"state":"done"}' FROM rows`);
  const runningChat = '0'.repeat(31) + '1';
  const oldestCompleted = '0'.repeat(31) + '2';
  const secondCompleted = '0'.repeat(31) + '3';
  database
    .prepare(
      `UPDATE cloud_monitor_v1_chats SET activity_report = '{"state":"working"}' WHERE id = ?`,
    )
    .run(runningChat);
  database
    .prepare(
      `INSERT INTO cloud_monitor_v1_requests (id, chat, browser, operation, at, status, capture_state)
       VALUES (?, ?, ?, 'see_page', 1001, 'running', 'pending')`,
    )
    .run(crypto.randomUUID(), runningChat, browserA);
  database.exec('COMMIT');

  // Adding a 5,001st task evicts the oldest completed task (id 2), keeping the older running task (id 1).
  const freshTask = 'f'.repeat(32);
  store.seen({ thread: freshTask }, 'see_page', browserA, crypto.randomUUID());
  const chatCount = database
    .prepare('SELECT COUNT(*) AS count FROM cloud_monitor_v1_chats')
    .get();
  assert.equal(chatCount?.['count'], 5_000);
  assert.notEqual(store.getChat(runningChat), null);
  assert.equal(store.getChat(oldestCompleted), null);
  assert.notEqual(store.getChat(secondCompleted), null);
  assert.notEqual(store.getChat(freshTask), null);
});

void it('FIFO-evicts oldest completed requests, actions, images, and orphaned latest_image beyond 20,000 while keeping running requests', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const otherTask = 'e'.repeat(32);
  const req1 = '00000000-0000-4000-8000-000000000001';
  const req2 = '00000000-0000-4000-8000-000000000002';
  const req3 = '00000000-0000-4000-8000-000000000003';
  const req4 = '00000000-0000-4000-8000-000000000004';
  const image1 = '10000000-0000-4000-8000-000000000001';
  const image2 = '10000000-0000-4000-8000-000000000002';
  const image3 = '10000000-0000-4000-8000-000000000003';
  const image4 = '10000000-0000-4000-8000-000000000004';
  database.exec('BEGIN');
  database
    .prepare(
      `INSERT INTO cloud_monitor_v1_chats (id, label, first_at, last_at, created_revision, latest_image, latest_seq)
       VALUES (?, 'Task with evicted latest', 1000, 1000, 1, ?, 2),
              (?, 'Task with surviving latest', 1000, 1000, 1, ?, 4)`,
    )
    .run(task, image2, otherTask, image4);
  database.exec(`WITH RECURSIVE rows(n) AS (
    VALUES(1) UNION ALL SELECT n + 1 FROM rows WHERE n < 20000
  )
  INSERT INTO cloud_monitor_v1_requests (id, chat, browser, operation, at, status, capture_state)
  SELECT printf('00000000-0000-4000-8000-%012d', n),
         CASE WHEN n IN (3, 4) THEN '${otherTask}' ELSE '${task}' END,
         '${browserA}', 'see_page', 1000 + n,
         CASE WHEN n = 1 THEN 'running' ELSE 'completed' END, 'published'
  FROM rows`);
  const insertImage = database.prepare(
    `INSERT INTO cloud_monitor_v1_images
     (id, chat, browser, operation, observed_at, title, url, bytes, object_key, seq, file_name, sha256)
     VALUES (?, ?, ?, 'see_page', ?, 'Title', 'https://example.com', 128, ?, ?, 'shot.png', ?)`,
  );
  insertImage.run(
    image1,
    task,
    browserA,
    1001,
    `ext:${image1}`,
    1,
    'a'.repeat(64),
  );
  insertImage.run(
    image2,
    task,
    browserA,
    1002,
    `ext:${image2}`,
    2,
    'b'.repeat(64),
  );
  insertImage.run(
    image3,
    otherTask,
    browserA,
    1003,
    `ext:${image3}`,
    3,
    'c'.repeat(64),
  );
  insertImage.run(
    image4,
    otherTask,
    browserA,
    1004,
    `ext:${image4}`,
    4,
    'd'.repeat(64),
  );
  const insertAction = database.prepare(
    `INSERT INTO cloud_monitor_v1_actions (request, view, points, result_view)
     VALUES (?, ?, '[{"x":1,"y":2}]', NULL)`,
  );
  for (const requestId of [req1, req2, req3, req4])
    insertAction.run(requestId, crypto.randomUUID());
  database.exec('COMMIT');

  // Adding two new requests evicts req2 (task) and req3 (otherTask), leaving req1 (running) and req4 intact.
  const newestA = crypto.randomUUID();
  const newestB = crypto.randomUUID();
  store.seen({ thread: task }, 'see_page', browserA, newestA);
  store.seen({ thread: task }, 'see_page', browserA, newestB);
  const reqCount = database
    .prepare('SELECT COUNT(*) AS count FROM cloud_monitor_v1_requests')
    .get();
  assert.equal(reqCount?.['count'], 20_000);
  assert.equal(store.admitted(req1), true);
  assert.equal(store.admitted(req2), false);
  assert.equal(store.admitted(req3), false);
  assert.equal(store.admitted(req4), true);
  assert.equal(store.admitted(newestA), true);
  assert.equal(store.admitted(newestB), true);

  // Evicted requests' actions and images are deleted while surviving rows remain intact.
  const remainingActions = database
    .prepare('SELECT request FROM cloud_monitor_v1_actions ORDER BY request')
    .all()
    .map((row) => row['request']);
  assert.deepEqual(remainingActions, [req1, req4]);
  const remainingImages = database
    .prepare('SELECT id FROM cloud_monitor_v1_images ORDER BY id')
    .all()
    .map((row) => row['id']);
  assert.deepEqual(remainingImages, [image1, image4]);

  // task.latest_image (pointed to evicted image2) was nulled; otherTask.latest_image (surviving image4) was preserved.
  const taskLatest = database
    .prepare('SELECT latest_image FROM cloud_monitor_v1_chats WHERE id = ?')
    .get(task);
  assert.equal(taskLatest?.['latest_image'], null);
  const otherLatest = database
    .prepare('SELECT latest_image FROM cloud_monitor_v1_chats WHERE id = ?')
    .get(otherTask);
  assert.equal(otherLatest?.['latest_image'], image4);
});

void it('FIFO-prunes cloud_monitor_v1_deleted_requests past 20,000 rows via deleteChat', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const oldestId = '00000000-0000-4000-8000-000000000001';
  const secondOldestId = '00000000-0000-4000-8000-000000000002';
  const thirdOldestId = '00000000-0000-4000-8000-000000000003';
  const freshReqA = crypto.randomUUID();
  const freshReqB = crypto.randomUUID();
  const freshReqC = crypto.randomUUID();
  database.exec('BEGIN');
  // Seed 19,999 deleted-request tombstones (rows 1 & 2 share deleted_at=1001 to exercise tie-breaking by id ASC).
  database.exec(`WITH RECURSIVE rows(n) AS (
    VALUES(1) UNION ALL SELECT n + 1 FROM rows WHERE n < 19999
  )
  INSERT INTO cloud_monitor_v1_deleted_requests (id, deleted_at)
  SELECT printf('00000000-0000-4000-8000-%012d', n),
         CASE WHEN n <= 2 THEN 1001 ELSE 1000 + n END
  FROM rows`);
  database
    .prepare(
      `INSERT INTO cloud_monitor_v1_chats (id, label, first_at, last_at, created_revision)
       VALUES (?, 'Task to delete', 2000, 2000, 1)`,
    )
    .run(task);
  const insertRequest = database.prepare(
    `INSERT INTO cloud_monitor_v1_requests (id, chat, browser, operation, at, status, capture_state)
     VALUES (?, ?, ?, 'see_page', 2001, 'completed', 'pending')`,
  );
  for (const requestId of [freshReqA, freshReqB, freshReqC])
    insertRequest.run(requestId, task, browserA);
  database.exec('COMMIT');

  // Deleting the chat inserts 3 tombstones (total 20,002), pruning the 2 oldest back down to 20,000.
  store.deleteChat(task, 1);
  const deletedCount = database
    .prepare('SELECT COUNT(*) AS count FROM cloud_monitor_v1_deleted_requests')
    .get();
  assert.equal(deletedCount?.['count'], 20_000);
  const exists = (id: string): boolean =>
    database
      .prepare('SELECT 1 FROM cloud_monitor_v1_deleted_requests WHERE id = ?')
      .get(id) !== undefined;
  assert.equal(exists(oldestId), false);
  assert.equal(exists(secondOldestId), false);
  assert.equal(exists(thirdOldestId), true);
  assert.equal(exists(freshReqA), true);
  assert.equal(exists(freshReqB), true);
  assert.equal(exists(freshReqC), true);
});

void it('preserves an active session when #connect triggers 5,000-chat eviction of its only prior thread and protects depth-2 worker ancestors', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const rootChat = '0'.repeat(31) + '1';
  const depth1Worker = '0'.repeat(31) + '2';
  const depth2Worker = '0'.repeat(31) + '3';
  const priorSessionThread = '0'.repeat(31) + '4';
  const parentSessionId = crypto.randomUUID();
  const parentActivityId = '3'.repeat(32);
  const sharedSessionId = crypto.randomUUID();
  const sharedNative = 'codex:' + '4'.repeat(32);
  const priorActivityId = '1'.repeat(32);

  database.exec('BEGIN');
  // Seed 5,000 completed chats with ascending last_at; chats 1..4 are the oldest.
  database.exec(`WITH RECURSIVE rows(n) AS (
    VALUES(1) UNION ALL SELECT n + 1 FROM rows WHERE n < 5000
  )
  INSERT INTO cloud_monitor_v1_chats (id, label, agent_name, first_at, last_at, created_revision, activity_report)
  SELECT printf('%032x', n), 'Task', 'codex', 1000 + n, 1000 + n, 1, '{"state":"done"}' FROM rows`);
  // Build depth-2 worker chain: rootChat (1) -> depth1Worker (2) -> depth2Worker (3), with a running request on depth2Worker.
  database
    .prepare(
      `INSERT INTO cloud_monitor_v1_workers (thread, parent, root, parent_revision, root_revision, depth)
       VALUES (?, ?, ?, 1, 1, 1), (?, ?, ?, 1, 1, 2)`,
    )
    .run(
      depth1Worker,
      rootChat,
      rootChat,
      depth2Worker,
      depth1Worker,
      rootChat,
    );
  database
    .prepare(
      `INSERT INTO cloud_monitor_v1_sessions (session_id, thread, native, shared, created_at)
       VALUES (?, ?, NULL, 0, 1003)`,
    )
    .run(parentSessionId, depth2Worker);
  database
    .prepare(
      `INSERT INTO cloud_monitor_v1_activities (activity, session_id, thread)
       VALUES (?, ?, ?)`,
    )
    .run(parentActivityId, parentSessionId, depth2Worker);
  database
    .prepare(
      `INSERT INTO cloud_monitor_v1_requests (id, chat, browser, operation, at, status, capture_state)
       VALUES (?, ?, ?, 'see_page', 1003, 'running', 'pending')`,
    )
    .run(crypto.randomUUID(), depth2Worker, browserA);
  // Seed a session whose ONLY existing activity points to priorSessionThread (id 4, oldest evictable chat).
  database
    .prepare(
      `INSERT INTO cloud_monitor_v1_sessions (session_id, thread, native, shared, created_at)
       VALUES (?, ?, ?, 0, 1004)`,
    )
    .run(sharedSessionId, priorSessionThread, sharedNative);
  database
    .prepare(
      `INSERT INTO cloud_monitor_v1_activities (activity, session_id, thread)
       VALUES (?, ?, ?)`,
    )
    .run(priorActivityId, sharedSessionId, priorSessionThread);
  database.exec('COMMIT');

  // Register a new subagent activity on the existing native session whose parent is depth2Worker.
  // Creating this 5,001st chat evicts priorSessionThread (id 4) while keeping sharedSessionId AND root/depth1/depth2 ancestors intact.
  const childActivityId = '2'.repeat(32);
  const linked = store.track({
    kind: 'connect',
    activity: childActivityId,
    parent_activity: parentActivityId,
    native: sharedNative,
    agent: 'codex',
    task: 'Fresh child task',
    chat_url: null,
  });
  assert.equal(linked.state, 'linked');
  assert.notEqual(linked.thread, priorSessionThread);
  // priorSessionThread (id 4) was evicted; root (1), intermediate ancestor depth1Worker (2), and running depth2Worker (3) all survived!
  assert.equal(store.getChat(priorSessionThread), null);
  assert.notEqual(store.getChat(rootChat), null);
  assert.notEqual(store.getChat(depth1Worker), null);
  assert.notEqual(store.getChat(depth2Worker), null);
  // The active session and its new activity survived eviction of priorSessionThread.
  const remainingSession = database
    .prepare(
      'SELECT session_id FROM cloud_monitor_v1_sessions WHERE session_id = ?',
    )
    .get(sharedSessionId);
  assert.equal(remainingSession?.['session_id'], sharedSessionId);
  const remainingActivity = database
    .prepare(
      'SELECT activity, thread FROM cloud_monitor_v1_activities WHERE activity = ?',
    )
    .get(childActivityId);
  assert.ok(remainingActivity !== undefined);
  assert.equal(remainingActivity['activity'], childActivityId);
  assert.equal(remainingActivity['thread'], linked.thread);
});
