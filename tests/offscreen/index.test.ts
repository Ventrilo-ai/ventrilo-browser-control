import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { buildSync } from 'esbuild';

// The module keeps one queue per service worker lifetime and closes a leftover
// document as it loads, so each test loads its own copy with its own Chrome and
// a clock the test advances.
const compiled = buildSync({
  entryPoints: [
    fileURLToPath(
      new URL('../../extension/offscreen/index.ts', import.meta.url),
    ),
  ],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'offscreen',
}).outputFiles[0];
assert.ok(compiled);
const source = compiled.text;

type Operation = (untilMs: number) => Promise<unknown>;
interface Offscreen {
  withOffscreenDocument: (
    options: { url: string },
    budget: {
      untilMs: number;
      holdMs: number;
      concurrency?: number;
      backstopGraceMs?: number;
    },
    operation: Operation,
  ) => Promise<unknown>;
  OffscreenIntegrityError: new (...args: never[]) => Error;
  OffscreenExpiredError: new (...args: never[]) => Error;
}

function isOffscreen(value: unknown): value is Offscreen {
  return (
    typeof value === 'object' &&
    value !== null &&
    'withOffscreenDocument' in value &&
    typeof value.withOffscreenDocument === 'function' &&
    'OffscreenIntegrityError' in value &&
    typeof value.OffscreenIntegrityError === 'function' &&
    'OffscreenExpiredError' in value &&
    typeof value.OffscreenExpiredError === 'function'
  );
}

const options = { url: 'dom-capture/offscreen.html' };
const second = 1_000;
const idleMs = 10 * second;
const maxUses = 64;

// Chrome's own rules: one offscreen document at a time, and nothing to close
// when none is open. `calls` lists the documents the module created and the
// open ones it asked to close, in order.
function load(
  t: TestContext,
  initial: {
    open?: boolean;
    closeFails?: boolean;
    createFails?: boolean;
    closeAnswers?: boolean;
  } = {},
) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const calls: string[] = [];
  const state = {
    open: initial.open === true,
    closeFails: initial.closeFails === true,
    createFails: initial.createFails === true,
    // How long a creation takes to load; `null` never finishes.
    createMs: 0 as number | null,
    closeAnswers: initial.closeAnswers !== false,
    contexts: 'answers' as 'answers' | 'rejects' | 'stalls',
  };
  // Rejects a creation still loading when its document is closed.
  let abandonCreation: (() => void) | undefined;
  // Closes Chrome has not answered yet.
  const heldCloses: (() => void)[] = [];
  function close(): Promise<void> {
    if (!state.open)
      return Promise.reject(new Error('No current offscreen document.'));
    if (state.closeFails) return Promise.reject(new Error('Close failed.'));
    state.open = false;
    abandonCreation?.();
    abandonCreation = undefined;
    return Promise.resolve();
  }
  /** Chrome answers every close it was holding, as the state now stands. */
  function answerCloses(): void {
    state.closeAnswers = true;
    for (const answer of heldCloses.splice(0)) answer();
  }
  const chrome = {
    runtime: {
      getContexts: () => {
        if (state.contexts === 'rejects')
          return Promise.reject(new Error('Contexts unavailable.'));
        if (state.contexts === 'stalls')
          return new Promise<never>(() => undefined);
        return Promise.resolve(state.open ? [{}] : []);
      },
    },
    offscreen: {
      createDocument: () => {
        calls.push('create');
        if (state.open || state.createFails)
          return Promise.reject(
            new Error('Only a single offscreen document may be created.'),
          );
        state.open = true;
        const { createMs } = state;
        if (createMs === 0) return Promise.resolve();
        return new Promise<void>((resolve, reject) => {
          abandonCreation = () => {
            reject(
              new Error('Offscreen document closed before fully loading.'),
            );
          };
          if (createMs !== null) setTimeout(resolve, createMs);
        });
      },
      closeDocument: () => {
        if (state.open) calls.push('close');
        if (state.closeAnswers) return close();
        return new Promise<void>((resolve, reject) => {
          heldCloses.push(() => {
            close().then(resolve, reject);
          });
        });
      },
    },
  };
  const loaded: unknown = runInNewContext(`${source}\noffscreen`, {
    chrome,
    Error,
    Date,
    setTimeout,
    clearTimeout,
  });
  assert.ok(isOffscreen(loaded));
  return { ...loaded, calls, state, answerCloses };
}

const soon = (): number => Date.now() + 10 * second;
const budget = (): { untilMs: number; holdMs: number } => ({
  untilMs: soon(),
  holdMs: second,
});
const done = (): Promise<string> => Promise.resolve('done');
// Lets queued promise reactions run; the clock does not move.
const turn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });
async function advance(t: TestContext, ms: number): Promise<void> {
  await turn();
  t.mock.timers.tick(ms);
  await turn();
}
function messageOf(value: unknown): unknown {
  return typeof value === 'object' && value !== null && 'message' in value
    ? value.message
    : value;
}
// Expected before the clock moves, so a rejection is never unobserved.
function rejectsWith(
  work: Promise<unknown>,
  type: new (...args: never[]) => Error,
  message: RegExp,
): Promise<void> {
  return assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof type);
    assert.match(error.message, message);
    return true;
  });
}

void it('closes a document left by an earlier worker before the first operation', async (t) => {
  const { withOffscreenDocument, calls } = load(t, { open: true });
  assert.equal(await withOffscreenDocument(options, budget(), done), 'done');
  assert.deepEqual(calls, ['close', 'create']);
});

void it('closes nothing at start when no document is open', async (t) => {
  const { withOffscreenDocument, calls } = load(t);
  await withOffscreenDocument(options, budget(), done);
  assert.deepEqual(calls, ['create']);
});

void it('refuses offscreen work when the leftover document cannot be closed', async (t) => {
  const { withOffscreenDocument, OffscreenIntegrityError, calls } = load(t, {
    open: true,
    closeFails: true,
  });
  await turn();
  await rejectsWith(
    withOffscreenDocument(options, budget(), done),
    OffscreenIntegrityError,
    /cleanup failed/u,
  );
  assert.deepEqual(calls, ['close']);
});

void it('keeps the document for the next operation and closes it when idle', async (t) => {
  const { withOffscreenDocument, calls } = load(t);
  await withOffscreenDocument(options, budget(), done);
  await advance(t, idleMs - 1);
  await withOffscreenDocument(options, budget(), done);
  assert.deepEqual(calls, ['create']);
  // The idle period restarts with each operation.
  await advance(t, idleMs - 1);
  assert.deepEqual(calls, ['create']);
  await advance(t, 1);
  assert.deepEqual(calls, ['create', 'close']);
  await withOffscreenDocument(options, budget(), done);
  assert.deepEqual(calls, ['create', 'close', 'create']);
});

void it('makes an operation wait for a close Chrome has not answered', async (t) => {
  const { withOffscreenDocument, calls, state, answerCloses } = load(t);
  await withOffscreenDocument(options, budget(), done);
  state.closeAnswers = false;
  await advance(t, idleMs);
  assert.deepEqual(calls, ['create', 'close']);
  const ran: string[] = [];
  const next = withOffscreenDocument(options, budget(), () => {
    ran.push('next');
    return done();
  });
  // Past the two seconds the idle close itself waits: the document's state is
  // still unknown, so nothing is created or run.
  await advance(t, 3 * second);
  assert.deepEqual(ran, []);
  assert.deepEqual(calls, ['create', 'close']);
  answerCloses();
  assert.equal(await next, 'done');
  // The old document is gone; the operation ran in a new one.
  assert.deepEqual(calls, ['create', 'close', 'create']);
});

void it('fails an operation whose document is still closing at its deadline', async (t) => {
  const { withOffscreenDocument, OffscreenIntegrityError, calls, state } =
    load(t);
  await withOffscreenDocument(options, budget(), done);
  state.closeAnswers = false;
  await advance(t, idleMs);
  const waiting = withOffscreenDocument(
    options,
    { untilMs: Date.now() + 5 * second, holdMs: second },
    () => assert.fail('The document may still be closing.'),
  );
  const unanswered = rejectsWith(
    waiting,
    OffscreenIntegrityError,
    /has not answered an earlier close/u,
  );
  await advance(t, 2 * second);
  await advance(t, 3 * second);
  await unanswered;
  assert.deepEqual(calls, ['create', 'close']);
});

void it('is not misled by a start-up close Chrome answers late', async (t) => {
  const { withOffscreenDocument, calls, answerCloses } = load(t, {
    closeAnswers: false,
  });
  const first = withOffscreenDocument(options, budget(), done);
  // The start-up step stops waiting; the operation still does not open a
  // document that the late answer could mistake for a leftover.
  await advance(t, 2 * second);
  assert.deepEqual(calls, []);
  answerCloses();
  assert.equal(await first, 'done');
  assert.deepEqual(calls, ['create']);
  assert.equal(await withOffscreenDocument(options, budget(), done), 'done');
});

void it('replaces the document after a fixed number of operations', async (t) => {
  const { withOffscreenDocument, calls } = load(t);
  for (let use = 1; use < maxUses; use++)
    await withOffscreenDocument(options, budget(), done);
  assert.deepEqual(calls, ['create']);
  assert.equal(await withOffscreenDocument(options, budget(), done), 'done');
  assert.deepEqual(calls, ['create', 'close']);
  await withOffscreenDocument(options, budget(), done);
  assert.deepEqual(calls, ['create', 'close', 'create']);
});

void it('closes the document after an operation that fails', async (t) => {
  const { withOffscreenDocument, calls } = load(t);
  await assert.rejects(
    withOffscreenDocument(options, budget(), () =>
      Promise.reject(new Error('The render failed.')),
    ),
    { message: 'The render failed.' },
  );
  assert.deepEqual(calls, ['create', 'close']);
  await advance(t, idleMs);
  assert.deepEqual(calls, ['create', 'close']);
});

void it('closes the document when an operation outlasts its hold, and the next operation proceeds', async (t) => {
  const { withOffscreenDocument, OffscreenExpiredError, calls } = load(t);
  const stuck = Promise.withResolvers<never>();
  const first = withOffscreenDocument(
    options,
    { untilMs: soon(), holdMs: 5 * second },
    () => stuck.promise,
  );
  const next = withOffscreenDocument(options, budget(), () =>
    Promise.resolve('next'),
  );
  const overran = rejectsWith(first, OffscreenExpiredError, /time limit/u);
  await advance(t, 5 * second - 1);
  assert.deepEqual(calls, ['create']);
  await advance(t, 1);
  await overran;
  assert.equal(await next, 'next');
  assert.deepEqual(calls, ['create', 'close', 'create']);
  // Chrome rejects the abandoned request when its document closes; nothing
  // may be left to report that as an unhandled rejection.
  stuck.reject(new Error('The message channel closed.'));
  await turn();
});

void it('ends a hold at the operation deadline when that comes first', async (t) => {
  const { withOffscreenDocument, OffscreenExpiredError, calls } = load(t);
  const held = withOffscreenDocument(
    options,
    { untilMs: Date.now() + second, holdMs: 5 * second },
    () => new Promise<never>(() => undefined),
  );
  const overran = rejectsWith(held, OffscreenExpiredError, /time limit/u);
  await advance(t, second);
  await overran;
  assert.deepEqual(calls, ['create', 'close']);
});

void it('tells the operation when its hold ends', async (t) => {
  const { withOffscreenDocument } = load(t);
  const started = Date.now();
  const limit = (untilMs: number): Promise<number> => Promise.resolve(untilMs);
  assert.equal(
    await withOffscreenDocument(
      options,
      { untilMs: started + 60 * second, holdMs: 5 * second },
      limit,
    ),
    started + 5 * second,
  );
  assert.equal(
    await withOffscreenDocument(
      options,
      { untilMs: started + second, holdMs: 5 * second },
      limit,
    ),
    started + second,
  );
});

void it('does not count opening the document against the hold', async (t) => {
  const { withOffscreenDocument, state } = load(t);
  state.createMs = 3 * second;
  const started = Date.now();
  const held = withOffscreenDocument(
    options,
    { untilMs: started + 60 * second, holdMs: second },
    (untilMs) => Promise.resolve(untilMs),
  );
  await advance(t, 3 * second);
  assert.equal(await held, started + 4 * second);
});

void it('fails an operation whose document does not open by its deadline', async (t) => {
  const { withOffscreenDocument, OffscreenIntegrityError, calls, state } =
    load(t);
  state.createMs = null;
  const stalled = withOffscreenDocument(
    options,
    { untilMs: Date.now() + 15 * second, holdMs: second },
    () => assert.fail('The operation must not run without its document.'),
  );
  // Not the operation's overrun: the document never opened.
  const unopened = rejectsWith(
    stalled,
    OffscreenIntegrityError,
    /did not open/u,
  );
  await advance(t, 15 * second - 1);
  assert.deepEqual(calls, ['create']);
  await advance(t, 1);
  await unopened;
  assert.deepEqual(calls, ['create', 'close']);
  // Chrome rejected the abandoned creation; that is not a refused creation.
  await turn();
  state.createMs = 0;
  assert.equal(await withOffscreenDocument(options, budget(), done), 'done');
});

void it('fails only the waiting operation when its deadline passes in the queue', async (t) => {
  const { withOffscreenDocument, OffscreenIntegrityError, calls } = load(t);
  const holding = Promise.withResolvers<string>();
  const holder = withOffscreenDocument(
    options,
    { untilMs: soon(), holdMs: 10 * second },
    () => holding.promise,
  );
  const waiting = withOffscreenDocument(
    options,
    { untilMs: Date.now() + second, holdMs: second },
    () => assert.fail('An operation past its deadline must not run.'),
  );
  const waitedOut = rejectsWith(
    waiting,
    OffscreenIntegrityError,
    /Waiting for the offscreen document/u,
  );
  await advance(t, second);
  await waitedOut;
  // The holder still has its document.
  assert.deepEqual(calls, ['create']);
  holding.resolve('held');
  assert.equal(await holder, 'held');
  assert.deepEqual(calls, ['create']);
});

void it('keeps offscreen work unavailable after a creation Chrome refuses', async (t) => {
  const { withOffscreenDocument, OffscreenIntegrityError, calls } = load(t, {
    createFails: true,
  });
  for (let attempt = 0; attempt < 2; attempt++)
    await rejectsWith(
      withOffscreenDocument(options, budget(), done),
      OffscreenIntegrityError,
      /creation failed/u,
    );
  assert.deepEqual(calls, ['create']);
});

void it('keeps offscreen work unavailable after a close Chrome refuses', async (t) => {
  const { withOffscreenDocument, OffscreenIntegrityError, calls, state } =
    load(t);
  await withOffscreenDocument(options, budget(), done);
  state.closeFails = true;
  await advance(t, idleMs);
  assert.deepEqual(calls, ['create', 'close']);
  await rejectsWith(
    withOffscreenDocument(options, budget(), done),
    OffscreenIntegrityError,
    /cleanup failed/u,
  );
  assert.deepEqual(calls, ['create', 'close']);
});

void it('reports a failed operation together with the close Chrome refused', async (t) => {
  const { withOffscreenDocument, OffscreenIntegrityError, state } = load(t);
  state.closeFails = true;
  await assert.rejects(
    withOffscreenDocument(options, budget(), () =>
      Promise.reject(new Error('The render failed.')),
    ),
    (error: unknown) => {
      assert.ok(error instanceof OffscreenIntegrityError);
      assert.match(error.message, /operation and its cleanup failed/u);
      // The module's own realm built the aggregate: read it by shape.
      const { cause } = error;
      assert.ok(typeof cause === 'object' && cause !== null);
      assert.ok('errors' in cause && Array.isArray(cause.errors));
      assert.deepEqual(Array.from(cause.errors, messageOf), [
        'The render failed.',
        'Offscreen document cleanup failed; restart the extension before further offscreen work.',
      ]);
      return true;
    },
  );
});

void it('stops waiting for a close Chrome does not answer, without reusing that document', async (t) => {
  const {
    withOffscreenDocument,
    OffscreenIntegrityError,
    calls,
    state,
    answerCloses,
  } = load(t);
  state.closeAnswers = false;
  const failed = withOffscreenDocument(options, budget(), () =>
    Promise.reject(new Error('The render failed.')),
  );
  const reported = rejectsWith(
    failed,
    OffscreenIntegrityError,
    /operation and its cleanup failed/u,
  );
  await advance(t, 2 * second);
  await reported;
  // The failed operation's document may still be working. The next operation
  // waits for the close, and gets a new document once Chrome answers.
  const next = withOffscreenDocument(options, budget(), done);
  await advance(t, second);
  assert.deepEqual(calls, ['create', 'close']);
  answerCloses();
  assert.equal(await next, 'done');
  assert.deepEqual(calls, ['create', 'close', 'create']);
});

void it('keeps a result whose document could not be replaced', async (t) => {
  const { withOffscreenDocument, OffscreenIntegrityError, calls, state } =
    load(t);
  for (let use = 1; use < maxUses; use++)
    await withOffscreenDocument(options, budget(), done);
  state.closeFails = true;
  assert.equal(await withOffscreenDocument(options, budget(), done), 'done');
  assert.deepEqual(calls, ['create', 'close']);
  // Chrome refused the close while the document was open.
  await rejectsWith(
    withOffscreenDocument(options, budget(), done),
    OffscreenIntegrityError,
    /cleanup failed/u,
  );
});

void it('fails one operation when Chrome cannot say whether a document is open', async (t) => {
  const { withOffscreenDocument, OffscreenIntegrityError, calls, state } =
    load(t);
  state.contexts = 'rejects';
  await rejectsWith(
    withOffscreenDocument(options, budget(), done),
    OffscreenIntegrityError,
    /did not report whether an offscreen document is open/u,
  );
  assert.deepEqual(calls, []);
  state.contexts = 'answers';
  assert.equal(await withOffscreenDocument(options, budget(), done), 'done');
  assert.deepEqual(calls, ['create']);
});

void it('closes a kept document when idle after an operation that could not check it', async (t) => {
  const { withOffscreenDocument, OffscreenIntegrityError, calls, state } =
    load(t);
  await withOffscreenDocument(options, budget(), done);
  state.contexts = 'rejects';
  await rejectsWith(
    withOffscreenDocument(options, budget(), done),
    OffscreenIntegrityError,
    /did not report whether an offscreen document is open/u,
  );
  state.contexts = 'answers';
  await advance(t, idleMs);
  assert.deepEqual(calls, ['create', 'close']);
});

void it('stops asking whether a document is open at the operation deadline', async (t) => {
  const { withOffscreenDocument, OffscreenIntegrityError, calls, state } =
    load(t);
  // After the start-up check, which Chrome answered.
  await turn();
  state.contexts = 'stalls';
  const stalled = withOffscreenDocument(
    options,
    { untilMs: Date.now() + 3 * second, holdMs: second },
    () => assert.fail('The operation must not run without its document.'),
  );
  const unopened = rejectsWith(
    stalled,
    OffscreenIntegrityError,
    /did not open/u,
  );
  await advance(t, 3 * second);
  // The close that follows cannot be confirmed either; its wait ends too.
  await advance(t, 2 * second);
  await unopened;
  assert.deepEqual(calls, []);
});

void it('does not start an operation in a document that opened at its deadline', async (t) => {
  const { withOffscreenDocument, OffscreenIntegrityError, calls, state } =
    load(t);
  state.createMs = 3 * second;
  const late = withOffscreenDocument(
    options,
    { untilMs: Date.now() + 3 * second, holdMs: second },
    () => assert.fail('No time is left to hold the document.'),
  );
  const unopened = rejectsWith(late, OffscreenIntegrityError, /did not open/u);
  // The creation settles as the deadline arrives.
  await advance(t, 3 * second);
  await unopened;
  assert.deepEqual(calls, ['create', 'close']);
});

void it('opens a new document when the kept one was closed elsewhere', async (t) => {
  const { withOffscreenDocument, calls, state } = load(t);
  await withOffscreenDocument(options, budget(), done);
  state.open = false;
  assert.equal(await withOffscreenDocument(options, budget(), done), 'done');
  assert.deepEqual(calls, ['create', 'create']);
  // A failed operation finds nothing left to close; that is not a failure.
  await assert.rejects(
    withOffscreenDocument(options, budget(), () => {
      state.open = false;
      return Promise.reject(new Error('The document went away.'));
    }),
    { message: 'The document went away.' },
  );
  assert.equal(await withOffscreenDocument(options, budget(), done), 'done');
  assert.deepEqual(calls, ['create', 'create', 'create']);
});

void it('admits at most eight operations', async (t) => {
  const { withOffscreenDocument, OffscreenIntegrityError } = load(t);
  const holding = Promise.withResolvers<undefined>();
  const hold = (): Promise<undefined> => holding.promise;
  const admitted = Array.from({ length: 8 }, () =>
    withOffscreenDocument(
      options,
      { untilMs: soon(), holdMs: 10 * second },
      hold,
    ),
  );
  await rejectsWith(
    withOffscreenDocument(options, budget(), done),
    OffscreenIntegrityError,
    /eight-operation budget/u,
  );
  holding.resolve(undefined);
  await Promise.all(admitted);
});

void it('runs pooled operations concurrently up to concurrency while opening one document and queueing the rest', async (t) => {
  const { withOffscreenDocument, calls } = load(t);
  const gates = Array.from({ length: 5 }, () =>
    Promise.withResolvers<string>(),
  );
  const started: number[] = [];
  const tasks: Promise<unknown>[] = [];
  for (const [index, gate] of gates.entries()) {
    tasks.push(
      withOffscreenDocument(
        options,
        { untilMs: soon(), holdMs: 5 * second, concurrency: 3 },
        () => {
          started.push(index);
          return gate.promise;
        },
      ),
    );
  }
  await turn();
  // Only one offscreen document is created and exactly 3 operations run at once.
  assert.deepEqual(calls, ['create']);
  assert.deepEqual(started, [0, 1, 2]);

  gates[1]?.resolve('one');
  await turn();
  assert.deepEqual(started, [0, 1, 2, 3]);

  gates[0]?.resolve('zero');
  gates[2]?.resolve('two');
  await turn();
  assert.deepEqual(started, [0, 1, 2, 3, 4]);

  gates[3]?.resolve('three');
  gates[4]?.resolve('four');
  assert.deepEqual(await Promise.all(tasks), [
    'zero',
    'one',
    'two',
    'three',
    'four',
  ]);
  assert.deepEqual(calls, ['create']);
});

void it('keeps exclusive operations serialized around concurrent pooled operations', async (t) => {
  const { withOffscreenDocument } = load(t);
  const gateA = Promise.withResolvers<string>();
  const gateB = Promise.withResolvers<string>();
  const gateExclusive = Promise.withResolvers<string>();
  const started: string[] = [];

  const a = withOffscreenDocument(
    options,
    { untilMs: soon(), holdMs: 5 * second, concurrency: 3 },
    () => {
      started.push('a');
      return gateA.promise;
    },
  );
  const b = withOffscreenDocument(
    options,
    { untilMs: soon(), holdMs: 5 * second, concurrency: 3 },
    () => {
      started.push('b');
      return gateB.promise;
    },
  );
  const exclusive = withOffscreenDocument(
    options,
    { untilMs: soon(), holdMs: 5 * second, concurrency: 1 },
    () => {
      started.push('exclusive');
      return gateExclusive.promise;
    },
  );
  const after = withOffscreenDocument(
    options,
    { untilMs: soon(), holdMs: 5 * second, concurrency: 3 },
    () => {
      started.push('after');
      return Promise.resolve('after');
    },
  );

  await turn();
  assert.deepEqual(started, ['a', 'b']);

  gateA.resolve('a');
  await turn();
  // Exclusive operation waits for all active pooled work to finish.
  assert.deepEqual(started, ['a', 'b']);

  gateB.resolve('b');
  await turn();
  // Exclusive runs alone; pooled work queued behind it waits.
  assert.deepEqual(started, ['a', 'b', 'exclusive']);

  gateExclusive.resolve('exclusive');
  assert.deepEqual(await Promise.all([a, b, exclusive, after]), [
    'a',
    'b',
    'exclusive',
    'after',
  ]);
  assert.deepEqual(started, ['a', 'b', 'exclusive', 'after']);
});

void it('drains active sibling pooled operations before closing on a non-expired failure', async (t) => {
  const { withOffscreenDocument, calls } = load(t);
  const siblingGate = Promise.withResolvers<string>();
  const started: string[] = [];

  const failing = withOffscreenDocument(
    options,
    { untilMs: soon(), holdMs: 5 * second, concurrency: 2 },
    () => {
      started.push('failing');
      return Promise.reject(new Error('renderer-wide'));
    },
  );
  const sibling = withOffscreenDocument(
    options,
    { untilMs: soon(), holdMs: 5 * second, concurrency: 2 },
    () => {
      started.push('sibling');
      return siblingGate.promise;
    },
  );
  const next = withOffscreenDocument(
    options,
    { untilMs: soon(), holdMs: 5 * second, concurrency: 2 },
    () => {
      started.push('next');
      return Promise.resolve('next');
    },
  );

  await assert.rejects(failing, { message: 'renderer-wide' });
  await turn();
  // Sibling is still running in the current document; close waits for it and
  // `next` does not join the draining generation.
  assert.deepEqual(calls, ['create']);
  assert.deepEqual(started, ['failing', 'sibling']);

  siblingGate.resolve('sibling');
  assert.equal(await sibling, 'sibling');
  assert.equal(await next, 'next');
  assert.deepEqual(calls, ['create', 'close', 'create']);
});

void it('honors backstopGraceMs past holdMs before closing the document on hang', async (t) => {
  const { withOffscreenDocument, OffscreenExpiredError, calls } = load(t);
  let reportedUntil = 0;
  const startedAt = Date.now();
  const hung = withOffscreenDocument(
    options,
    {
      untilMs: soon(),
      holdMs: 2 * second,
      concurrency: 2,
      backstopGraceMs: 250,
    },
    (untilMs) => {
      reportedUntil = untilMs;
      return new Promise<never>(() => undefined);
    },
  );
  const expired = rejectsWith(hung, OffscreenExpiredError, /time limit/u);
  await advance(t, 2 * second);
  assert.equal(reportedUntil, startedAt + 2 * second);
  assert.deepEqual(calls, ['create']);
  await advance(t, 249);
  assert.deepEqual(calls, ['create']);
  await advance(t, 1);
  await expired;
  assert.deepEqual(calls, ['create', 'close']);
});
