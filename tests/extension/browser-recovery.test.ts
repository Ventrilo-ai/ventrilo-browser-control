import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  canReconnectBrowser,
  healthyConnection,
  matchesLocalServer,
  recordConnectionEvent,
  reserveConnection,
  retryAfter,
  retryLimit,
  watchClosingSocket,
  type BrowserRecovery,
} from '../../extension/browser-recovery.ts';

function storage(initial?: unknown, enabledAccount = true) {
  let state = initial;
  return {
    read: () => Promise.resolve(structuredClone(state)),
    write(value: BrowserRecovery) {
      state = structuredClone(value);
      return Promise.resolve();
    },
    hasEnabledAccount: () => Promise.resolve(enabledAccount),
  };
}

void it('requires explicit enrollment before starting an unconnected browser', async () => {
  const persisted = storage(undefined, false);
  assert.deepEqual(await reserveConnection(persisted, 'background', 500), {
    state: 'stopped',
    reason: 'connect-required',
  });
  assert.equal(await persisted.read(), undefined);
  assert.deepEqual(await reserveConnection(persisted, 'toolbar', 501), {
    state: 'stopped',
    reason: 'connect-required',
  });
  assert.deepEqual(await reserveConnection(persisted, 'enrolled', 502), {
    state: 'attempt',
    attempts: 0,
  });
});

void it('offers direct reconnect only for a recoverable pairing without reserving a retry', async () => {
  const removed = { state: 'stopped', reason: 'browser-removed' };
  const exhausted = { state: 'stopped', reason: 'exhausted' };
  assert.equal(await canReconnectBrowser(storage(undefined, false)), false);
  assert.equal(await canReconnectBrowser(storage(removed)), false);
  const paired = storage(exhausted);
  assert.equal(await canReconnectBrowser(paired), true);
  assert.deepEqual(await paired.read(), exhausted);
});

void it('reserves a retry before dispatch and honors its deadline on the next wake', async () => {
  const persisted = storage();
  assert.deepEqual(await reserveConnection(persisted, 'background', 500), {
    state: 'attempt',
    attempts: 0,
  });
  assert.deepEqual(await reserveConnection(persisted, 'background', 1_499), {
    state: 'enabled',
    attempts: 0,
    retryAt: 1_500,
  });
  // No close ran. The storage reservation still bounds the next attempt.
  assert.deepEqual(await reserveConnection(persisted, 'background', 1_500), {
    state: 'attempt',
    attempts: 1,
  });
  assert.deepEqual(await persisted.read(), {
    state: 'enabled',
    attempts: 1,
    retryAt: 6_500,
  });
});

void it('distinguishes the local build from unrelated or degraded health responses', () => {
  const health = {
    status: 'ok',
    authMode: 'access-key',
    origin: 'http://127.0.0.1:47821',
    checks: { extensionOrigin: { extensionId: 'local' } },
  };
  assert.ok(matchesLocalServer(health, 'local'));
  assert.equal(matchesLocalServer(health, 'another'), false);
  for (const invalid of [
    null,
    {},
    { ...health, status: 'degraded' },
    { ...health, authMode: 'firebase' },
    { ...health, origin: 'https://example.org' },
  ])
    assert.equal(matchesLocalServer(invalid, 'local'), false);
});

void it('reserves once per local launch even across a stored delay or exhaustion', async () => {
  const launch = '1700000000000';
  for (const saved of [
    { state: 'enabled', attempts: 5, retryAt: 180_000 },
    { state: 'stopped', reason: 'exhausted' },
  ] satisfies BrowserRecovery[]) {
    const persisted = storage(saved);
    let committed: string | undefined;
    let listening = false;
    const local = {
      ...persisted,
      async write(value: BrowserRecovery, stamp?: string) {
        await persisted.write(value);
        committed = stamp;
      },
      probeLocalServer(): Promise<'offline' | 'same' | { started: string }> {
        if (!listening) return Promise.resolve('offline');
        return Promise.resolve(
          committed === launch ? 'same' : { started: launch },
        );
      },
    };
    assert.deepEqual(await reserveConnection(local, 'background', 100), {
      state: 'waiting-for-server',
    });
    assert.deepEqual(await persisted.read(), saved);
    listening = true;
    await assert.rejects(
      reserveConnection(
        { ...local, write: () => Promise.reject(new Error('interrupted')) },
        'background',
        150,
      ),
      /interrupted/u,
    );
    assert.equal(committed, undefined);
    assert.deepEqual(await reserveConnection(local, 'background', 200), {
      state: 'attempt',
      attempts: 0,
    });
    assert.equal(committed, launch);
    assert.deepEqual(await reserveConnection(local, 'background', 201), {
      state: 'enabled',
      attempts: 0,
      retryAt: 1200,
    });
    await persisted.write(saved);
    assert.deepEqual(await reserveConnection(local, 'background', 202), saved);
  }
});

void it('never uses a local server restart to override consent or a protocol rejection', async () => {
  const probeLocalServer = (): never => assert.fail('must not probe');
  for (const reason of [
    'manual',
    'sign-in-required',
    'connect-required',
    'account-deleted',
    'browser-removed',
  ]) {
    const saved = { state: 'stopped', reason };
    assert.deepEqual(
      await reserveConnection(
        { ...storage(saved), probeLocalServer },
        'background',
        100,
      ),
      saved,
    );
  }
  const update = { state: 'update-required', requiredProtocol: '5' };
  assert.deepEqual(
    await reserveConnection(
      { ...storage(update), probeLocalServer },
      'background',
      100,
    ),
    update,
  );
  const exhausted = { state: 'stopped', reason: 'exhausted' };
  assert.deepEqual(
    await reserveConnection(
      { ...storage(exhausted, false), probeLocalServer },
      'background',
      100,
    ),
    exhausted,
  );
  assert.deepEqual(
    await reserveConnection(
      { ...storage(undefined, false), probeLocalServer },
      'background',
      100,
    ),
    { state: 'stopped', reason: 'connect-required' },
  );
});

void it('keeps the three fast retries and caps the jittered outage backoff', () => {
  for (const [attempts, delay] of [1_000, 5_000, 25_000].entries())
    assert.deepEqual(retryAfter(attempts, 100), {
      state: 'enabled',
      attempts,
      retryAt: 100 + delay,
    });
  for (const [offset, delay] of [60_000, 120_000, 240_000].entries()) {
    const retry = retryAfter(3 + offset, 100);
    if (retry.state !== 'enabled') assert.fail('retry was not scheduled');
    assert.ok(retry.retryAt >= 100 + delay * 0.8);
    assert.ok(retry.retryAt <= 100 + delay * 1.2);
  }
  assert.deepEqual(retryAfter(retryLimit, 100), {
    state: 'stopped',
    reason: 'exhausted',
  });
});

void it('exhausts a reserved final attempt if the worker disappears and restarts with a fresh budget after stability', async () => {
  const persisted = storage({
    state: 'enabled',
    attempts: retryLimit - 1,
    retryAt: 900,
  });
  assert.deepEqual(await reserveConnection(persisted, 'background', 900), {
    state: 'attempt',
    attempts: retryLimit,
  });
  assert.deepEqual(await reserveConnection(persisted, 'background', 2_000), {
    state: 'stopped',
    reason: 'exhausted',
  });
  await persisted.write(healthyConnection);
  assert.deepEqual(await reserveConnection(persisted, 'background', 3_000), {
    state: 'attempt',
    attempts: 1,
  });
});

void it('explicit recovery lifts a manual, exhausted or data-deletion stop', async () => {
  for (const reason of ['manual', 'exhausted', 'account-deleted'] as const) {
    const stopped = { state: 'stopped', reason };
    const persisted = storage(stopped);
    assert.deepEqual(
      await reserveConnection(persisted, 'background', 5_000),
      stopped,
    );
    assert.deepEqual(
      await reserveConnection(persisted, 'background', 5_001),
      stopped,
    );
    assert.deepEqual(await persisted.read(), stopped);
    assert.deepEqual(
      await reserveConnection(storage(stopped), 'monitor', 5_002),
      { state: 'attempt', attempts: 0 },
    );
    assert.deepEqual(await reserveConnection(persisted, 'toolbar', 5_002), {
      state: 'attempt',
      attempts: 0,
    });
  }
});

void it('preserves persisted removal and sign-in stops until enrollment completes', async () => {
  for (const reason of [
    'sign-in-required',
    'connect-required',
    'browser-removed',
  ] as const) {
    const stopped = { state: 'stopped', reason };
    const persisted = storage(stopped);
    assert.deepEqual(
      await reserveConnection(persisted, 'background', 2_000),
      stopped,
    );
    assert.deepEqual(
      await reserveConnection(persisted, 'toolbar', 3_000),
      stopped,
    );
    assert.deepEqual(
      await reserveConnection(persisted, 'monitor', 3_000),
      stopped,
    );
    assert.deepEqual(await persisted.read(), stopped);
    assert.deepEqual(await reserveConnection(persisted, 'enrolled', 4_000), {
      state: 'attempt',
      attempts: 0,
    });
    assert.deepEqual(await reserveConnection(persisted, 'background', 4_500), {
      state: 'enabled',
      attempts: 0,
      retryAt: 5_000,
    });
  }
});

void it('pauses background recovery for a rejected protocol and allows an explicit recheck', async () => {
  const stopped = { state: 'update-required', requiredProtocol: '5' };
  const persisted = storage(stopped);
  assert.deepEqual(
    await reserveConnection(persisted, 'background', 1_000),
    stopped,
  );
  assert.deepEqual(await persisted.read(), stopped);
  assert.deepEqual(await reserveConnection(persisted, 'toolbar', 2_000), {
    state: 'attempt',
    attempts: 0,
  });
  assert.deepEqual(
    await reserveConnection(storage(stopped, false), 'toolbar', 3_000),
    { state: 'attempt', attempts: 0 },
  );
});

void it('requires a durable attempt reservation before allowing a socket', async () => {
  const persisted = storage();
  await assert.rejects(
    reserveConnection(
      {
        ...persisted,
        write: () => Promise.reject(new Error('Storage interrupted.')),
      },
      'background',
      1_000,
    ),
    /Storage interrupted/u,
  );
  assert.equal(await persisted.read(), undefined);
});

void it('retires a closing socket once when the native close event never arrives', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const socket: { readyState: WebSocket['readyState'] } = {
    readyState: WebSocket.OPEN,
  };
  const missingClose = context.mock.fn();
  const watch = watchClosingSocket(socket, 10_000, missingClose);
  watch.observe();
  context.mock.timers.tick(10_000);
  assert.equal(missingClose.mock.callCount(), 0);

  socket.readyState = WebSocket.CLOSING;
  watch.observe();
  context.mock.timers.tick(5_000);
  watch.observe();
  context.mock.timers.tick(5_000);
  assert.equal(missingClose.mock.callCount(), 1);
  watch.observe();
  context.mock.timers.tick(10_000);
  assert.equal(missingClose.mock.callCount(), 1);
});

void it('cancels the close deadline when the native event arrives', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const missingClose = context.mock.fn();
  const watch = watchClosingSocket(
    { readyState: WebSocket.CLOSED },
    10_000,
    missingClose,
  );
  watch.observe();
  watch.cancel();
  context.mock.timers.tick(10_000);
  assert.equal(missingClose.mock.callCount(), 0);
});

void it(
  'retains only recent, redacted transitions in the browser session',
  { timeout: 1_000 },
  async (context) => {
    const historyKey = 'ventrilo-browser-connection-history';
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
    context.after(() => {
      if (previous === undefined) Reflect.deleteProperty(globalThis, 'chrome');
      else Object.defineProperty(globalThis, 'chrome', previous);
    });
    context.mock.method(console, 'warn', () => undefined);
    const finished = Promise.withResolvers<undefined>();
    let stored: unknown;
    let writes = 0;
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      value: {
        storage: {
          session: {
            get() {
              return Promise.resolve({ [historyKey]: stored });
            },
            set(value: Record<string, unknown>) {
              stored = value[historyKey];
              if (++writes === 17) finished.resolve(undefined);
              return Promise.resolve();
            },
          },
        },
      },
    });
    const browser = '17897b01-1e72-409f-8832-c070e3d0139a';
    recordConnectionEvent(browser, 0, 'accepted');
    for (let count = 0; count < 15; count++)
      recordConnectionEvent(browser, 0, 'attempt');
    recordConnectionEvent(browser, 1, 'close', {
      code: 1006,
      localReason: undefined,
      peerReason: 'untrusted credential or page payload',
      lastPongAgeMs: 200,
    });
    await finished.promise;
    assert.ok(Array.isArray(stored));
    assert.equal(stored.length, 16);
    const history = JSON.stringify(stored);
    assert.doesNotMatch(history, /credential|payload|accepted|1e72/u);
    assert.match(history, /"reason":"Unrecognized peer reason\."/u);
    assert.match(history, /"browser":"17897b01"/u);
    assert.match(history, /"lastPongAgeMs":200/u);
  },
);
