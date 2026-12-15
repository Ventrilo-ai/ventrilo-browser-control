import assert from 'node:assert/strict';
import { it } from 'node:test';

import type {
  BrowserRequest,
  BrowserResponse,
} from '../../src/browser-bridge/index.ts';
import { createSocketMessageRouter } from '../../extension/socket-messages.ts';

const browser = '11111111-1111-4111-8111-111111111111';
const token = '22222222-2222-4222-8222-222222222222';
const generation = '33333333-3333-4333-8333-333333333333';
const reqA = '44444444-4444-4444-8444-444444444444';
const reqB = '55555555-5555-4555-8555-555555555555';
const context = { thread: 'a'.repeat(32) };

function createHarness(options?: {
  ready?: boolean;
  hasAccountSession?: boolean;
  sendResponse?: (response: BrowserResponse) => void;
  dispatch?: (command: BrowserRequest) => Promise<void>;
}) {
  let ready = options?.ready ?? false;
  let hasAccountSession = options?.hasAccountSession ?? false;
  const confirmed: unknown[] = [];
  const exclusions: unknown[] = [];
  const readies: unknown[] = [];
  const invalid: string[] = [];
  const sendFailures: {
    readonly requestId: string;
    readonly operation: string;
    readonly cause: unknown;
  }[] = [];
  const unsupportedLogs: {
    readonly requestId: string;
    readonly operation: string;
    readonly issues: readonly {
      readonly code: string;
      readonly path: readonly PropertyKey[];
      readonly keys?: readonly string[];
    }[];
  }[] = [];
  const responses: BrowserResponse[] = [];
  const dispatched: BrowserRequest[] = [];

  const router = createSocketMessageRouter({
    browserIdentity: browser,
    isReady: () => ready,
    hasAccountSession: () => hasAccountSession,
    onConfirmed: (value) => {
      confirmed.push(value);
      ready = true;
      hasAccountSession = true;
    },
    onExclusions: (value) => {
      exclusions.push(value);
    },
    onReady: (value) => {
      readies.push(value);
    },
    onInvalid: (reason) => {
      invalid.push(reason);
    },
    onSendFailure: (requestId, operation, cause) => {
      sendFailures.push({ requestId, operation, cause });
    },
    onUnsupportedLog: (entry) => {
      unsupportedLogs.push(entry);
    },
    sendResponse: (response) => {
      if (options?.sendResponse) {
        options.sendResponse(response);
        return;
      }
      responses.push(response);
    },
    dispatch: (command) => {
      dispatched.push(command);
      return options?.dispatch ? options.dispatch(command) : Promise.resolve();
    },
  });

  return {
    router,
    confirmed,
    exclusions,
    readies,
    invalid,
    sendFailures,
    unsupportedLogs,
    responses,
    dispatched,
  };
}

void it('routes valid control frames strictly and fails closed on malformed controls and pre-handshake commands', () => {
  const h = createHarness();

  // Pre-handshake command (even unsupported) fails closed instead of answering not-attempted.
  h.router.handleFrame(
    JSON.stringify({ type: 'future_command', id: reqA, browser, context }),
  );
  assert.equal(h.invalid.length, 1);
  assert.equal(h.responses.length, 0);

  // Valid connector_ready and connector_accepted reach their handlers.
  h.router.handleFrame(
    JSON.stringify({
      type: 'connector_ready',
      token,
      account: 'account-a',
      generation,
    }),
  );
  assert.equal(h.readies.length, 1);
  h.router.handleFrame(
    JSON.stringify({
      type: 'connector_accepted',
      token,
      generation,
      policy: { revision: 1, exclusions: { domains: [], pages: [] } },
    }),
  );
  assert.equal(h.confirmed.length, 1);

  // Valid page_exclusions reaches its handler after session setup.
  h.router.handleFrame(
    JSON.stringify({
      type: 'page_exclusions',
      policy: { revision: 2, exclusions: { domains: [], pages: [] } },
    }),
  );
  assert.equal(h.exclusions.length, 1);

  // Malformed control frame carrying valid command routing fields still fails closed.
  h.router.handleFrame(
    JSON.stringify({
      type: 'page_exclusions',
      id: reqA,
      browser,
      policy: 'invalid',
    }),
  );
  assert.equal(h.invalid.length, 2);
  assert.equal(h.responses.length, 0);

  // Valid unsupported command after handshake sends not-attempted without closing.
  h.router.handleFrame(
    JSON.stringify({ type: 'future_command', id: reqB, browser, context }),
  );
  assert.equal(h.invalid.length, 2);
  assert.equal(h.responses.length, 1);
  const firstResponse = h.responses[0];
  assert.ok(firstResponse !== undefined);
  assert.equal(firstResponse.ok, false);
  assert.equal(firstResponse.id, reqB);
});

void it('rejects duplicate in-flight request IDs, allows reuse after settlement, and isolates replaced sockets', async () => {
  const deferred = Promise.withResolvers<undefined>();
  let hold = true;
  const h1 = createHarness({
    ready: true,
    hasAccountSession: true,
    dispatch: async () => {
      if (hold) await deferred.promise;
    },
  });

  // Put reqA in flight.
  h1.router.handleFrame(
    JSON.stringify({ type: 'see_page', id: reqA, browser, context, tab: 1 }),
  );
  assert.equal(h1.dispatched.length, 1);

  // Duplicate supported and duplicate unsupported frames with reqA both fail closed without dispatching.
  h1.router.handleFrame(
    JSON.stringify({ type: 'see_page', id: reqA, browser, context, tab: 1 }),
  );
  h1.router.handleFrame(
    JSON.stringify({ type: 'future_command', id: reqA, browser, context }),
  );
  assert.equal(h1.invalid.length, 2);
  assert.equal(h1.dispatched.length, 1);
  assert.equal(h1.responses.length, 0);

  // Settling reqA releases the ID for reuse.
  hold = false;
  deferred.resolve(undefined);
  await new Promise((resolve) => setImmediate(resolve));
  h1.router.handleFrame(
    JSON.stringify({ type: 'see_page', id: reqA, browser, context, tab: 1 }),
  );
  assert.equal(h1.dispatched.length, 2);
  assert.equal(h1.invalid.length, 2);

  // Replacing a socket isolates late completions from affecting the replacement.
  const stale = Promise.withResolvers<undefined>();
  const oldSocket = createHarness({
    ready: true,
    hasAccountSession: true,
    dispatch: async () => {
      await stale.promise;
    },
  });
  const replacement = createHarness({
    ready: true,
    hasAccountSession: true,
    dispatch: () => new Promise<void>(() => undefined),
  });
  oldSocket.router.handleFrame(
    JSON.stringify({ type: 'see_page', id: reqB, browser, context, tab: 1 }),
  );
  oldSocket.router.reset();
  replacement.router.handleFrame(
    JSON.stringify({ type: 'see_page', id: reqB, browser, context, tab: 1 }),
  );
  stale.reject(new Error('old socket aborted'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(oldSocket.sendFailures.length, 0);
  // Replacement still tracks reqB as in-flight.
  replacement.router.handleFrame(
    JSON.stringify({ type: 'see_page', id: reqB, browser, context, tab: 1 }),
  );
  assert.equal(replacement.invalid.length, 1);
});

void it('caps unsupported-command diagnostic fields, omits raw values, and reports send failures', () => {
  const longType = 'future_' + 'x'.repeat(100);
  const h = createHarness({
    ready: true,
    hasAccountSession: true,
  });

  h.router.handleFrame(
    JSON.stringify({
      type: longType,
      id: reqA,
      browser,
      context,
      secret_field: 'TOP-SECRET-VALUE',
    }),
  );
  assert.equal(h.unsupportedLogs.length, 1);
  assert.equal(h.unsupportedLogs[0]?.operation.length, 64);
  assert.equal(
    JSON.stringify(h.unsupportedLogs[0]).includes('TOP-SECRET-VALUE'),
    false,
  );

  // Generate >16 validation issues via a click_points payload with 8 invalid points (24 issues).
  const manyBadPoints = Array.from({ length: 8 }, (_, i) => ({
    x: `bad-secret-${String(i)}`,
    y: 'also-secret',
    extra: 'secret-extra',
  }));
  h.router.handleFrame(
    JSON.stringify({
      type: 'click_points',
      id: reqB,
      browser,
      context,
      view: '66666666-6666-4666-8666-666666666666',
      points: manyBadPoints,
    }),
  );
  assert.equal(h.unsupportedLogs.length, 2);
  const secondLog = h.unsupportedLogs[1];
  assert.ok(secondLog !== undefined);
  assert.equal(secondLog.issues.length, 16);
  assert.equal(JSON.stringify(secondLog).includes('bad-secret'), false);
  for (const issue of secondLog.issues) {
    assert.deepEqual(
      Object.keys(issue).sort(),
      issue.keys === undefined ? ['code', 'path'] : ['code', 'keys', 'path'],
    );
  }

  // Response-writer failure triggers onSendFailure rather than onInvalid.
  const failing = createHarness({
    ready: true,
    hasAccountSession: true,
    sendResponse: () => {
      throw new Error('socket closed while writing');
    },
  });
  failing.router.handleFrame(
    JSON.stringify({ type: 'future_command', id: reqA, browser, context }),
  );
  assert.equal(failing.invalid.length, 0);
  assert.equal(failing.sendFailures.length, 1);
  const firstFailure = failing.sendFailures[0];
  assert.ok(firstFailure !== undefined);
  assert.equal(firstFailure.requestId, reqA);
  assert.equal(firstFailure.operation, 'future_command');
});
