// Chrome provides one offscreen document per extension, which renders every
// capture. Callers that share a pooled offscreen renderer can pass
// `concurrency > 1` to overlap work inside the open document; callers that omit
// `concurrency` (or pass 1) keep strictly exclusive access.
const maxReservations = 8;
let reservations = 0;
let unavailable: Error | undefined;
// The document stays open between operations: opening one costs more than most
// operations take in it. It is closed after an operation that failed or
// overran, which may have left work running in it; once no operation has used
// it for `idleMs`; and after `maxUses` operations, because the memory of the
// process behind it grows with each one.
const idleMs = 10_000;
const maxUses = 64;
// Chrome answers a close within milliseconds; a caller stops waiting for one
// after this long.
const closeMs = 2_000;
let uses = 0;
let documentGeneration = 0;
let active = 0;
let activeExclusive = false;
let pendingRecycle = false;
let idle: ReturnType<typeof setTimeout> | undefined;
// A close Chrome has not answered yet. Until it does, whether a document is
// open is unknown, so nothing opens or uses one.
let closing: Promise<void> | undefined;

interface OpenAttempt {
  readonly lookup: Promise<boolean>;
  readonly promise: Promise<undefined>;
  waiters: number;
  abandoned: boolean;
  creating: boolean;
}
let currentOpen: OpenAttempt | undefined;

interface Waiter {
  readonly concurrency: number;
  readonly ready: PromiseWithResolvers<undefined>;
  granted: boolean;
  cancelled: boolean;
}
const queue: Waiter[] = [];

export class OffscreenIntegrityError extends Error {}
/**
 * The operation held the document past its limit. The document was closed,
 * which ends what the operation left running in it.
 */
export class OffscreenExpiredError extends Error {}

export interface OffscreenBudget {
  /** `Date.now()` milliseconds by which the operation ends, waiting included. */
  readonly untilMs: number;
  /** The longest the operation may hold the open document, in milliseconds. */
  readonly holdMs: number;
  /**
   * Maximum operations that may share the open offscreen document concurrently.
   * Defaults to 1 (exclusive access).
   */
  readonly concurrency?: number;
  /**
   * Extra grace milliseconds past `holdMs` before the service worker closes the
   * entire offscreen document. Pooled callers use this so an in-document slot
   * timeout can isolate and recycle one iframe without closing sibling renders.
   */
  readonly backstopGraceMs?: number;
  /** Cancels a reservation only before the operation starts. */
  readonly waitSignal?: AbortSignal | undefined;
}

// A service worker that stops leaves its document open. The next worker closes
// it as it starts, and the first operation queues behind that.
let draining: Promise<void> | undefined;

function startUnusedClose(): void {
  const step = closeDocument()
    .catch(() => undefined)
    .finally(() => {
      if (draining === step) draining = undefined;
      dispatchQueue();
    });
  draining = step;
}

startUnusedClose();

function requireAvailable(): void {
  if (unavailable !== undefined) throw unavailable;
}

function normalizeConcurrency(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 1;
  return Math.max(1, Math.floor(value));
}

// Chrome knows whether the document exists: it outlives the worker that opened
// it, and can be closed without this worker.
async function documentOpen(): Promise<boolean> {
  const open = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
  });
  return open.length > 0;
}

// Work that loses the race keeps running; its later rejection has no other
// listener.
async function settledBy<T>(
  work: Promise<T>,
  untilMs: number,
  late: () => Error,
  signal?: AbortSignal,
): Promise<T> {
  void work.catch(() => undefined);
  signal?.throwIfAborted();
  const expired = Promise.withResolvers<never>();
  const abort = (): void => {
    expired.reject(signal?.reason);
  };
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(
    () => {
      expired.reject(late());
    },
    Math.max(0, untilMs - Date.now()),
  );
  try {
    return await Promise.race([work, expired.promise]);
  } finally {
    signal?.removeEventListener('abort', abort);
    clearTimeout(timer);
  }
}

// Chrome refuses to close when no document is open, which is the state
// wanted. A close it refuses while a document is open leaves that document's
// state unknown, and further offscreen work is refused. The caller stops
// waiting after `closeMs`; the close stays pending until Chrome answers it.
async function closeDocument(): Promise<void> {
  closing ??= chrome.offscreen
    .closeDocument()
    .catch(async (cause: unknown) => {
      if (!(await documentOpen())) return;
      unavailable = new OffscreenIntegrityError(
        'Offscreen document cleanup failed; restart the extension before further offscreen work.',
        { cause },
      );
      throw unavailable;
    })
    .finally(() => {
      closing = undefined;
    });
  await settledBy(
    closing,
    Date.now() + closeMs,
    () =>
      new OffscreenIntegrityError(
        'Chrome did not answer the offscreen document’s close.',
      ),
  );
}

function closeWhenIdle(): void {
  clearTimeout(idle);
  if (active > 0 || queue.length > 0 || draining !== undefined) return;
  idle = setTimeout(() => {
    idle = undefined;
    if (active > 0 || queue.length > 0 || draining !== undefined) return;
    startUnusedClose();
  }, idleMs);
}

function canStart(concurrency: number): boolean {
  if (draining !== undefined || pendingRecycle) return false;
  if (concurrency === 1) return active === 0;
  return !activeExclusive && active < concurrency;
}

function dispatchQueue(): void {
  while (queue.length > 0) {
    const head = queue[0];
    if (head === undefined) return;
    if (head.cancelled) {
      queue.shift();
      continue;
    }
    if (!canStart(head.concurrency)) return;
    queue.shift();
    head.granted = true;
    active += 1;
    if (head.concurrency === 1) activeExclusive = true;
    clearTimeout(idle);
    idle = undefined;
    head.ready.resolve(undefined);
  }
}

function releaseActive(concurrency: number): void {
  active -= 1;
  if (concurrency === 1) activeExclusive = false;
}

async function closeForDrain(): Promise<void> {
  documentGeneration += 1;
  pendingRecycle = false;
  currentOpen = undefined;
  const done = Promise.withResolvers<undefined>();
  const previous = draining;
  const marker = done.promise.then(() => undefined);
  draining = marker;
  try {
    if (previous !== undefined) await previous.catch(() => undefined);
    await closeDocument();
  } finally {
    done.resolve(undefined);
    if (draining === marker) draining = undefined;
  }
}

async function acquireSlot(
  concurrency: number,
  untilMs: number,
  waitedOut: () => Error,
  waitSignal?: AbortSignal,
): Promise<void> {
  waitSignal?.throwIfAborted();
  if (queue.length === 0 && canStart(concurrency)) {
    active += 1;
    if (concurrency === 1) activeExclusive = true;
    clearTimeout(idle);
    idle = undefined;
    return;
  }
  const waiter: Waiter = {
    concurrency,
    ready: Promise.withResolvers<undefined>(),
    granted: false,
    cancelled: false,
  };
  queue.push(waiter);
  try {
    await settledBy(waiter.ready.promise, untilMs, waitedOut, waitSignal);
    waitSignal?.throwIfAborted();
  } catch (cause) {
    waiter.cancelled = true;
    const index = queue.indexOf(waiter);
    if (index >= 0) queue.splice(index, 1);
    if (waiter.granted) {
      releaseActive(concurrency);
      if (active === 0 && queue.length === 0 && draining === undefined)
        closeWhenIdle();
    }
    dispatchQueue();
    throw cause;
  }
}

/**
 * Runs `operation` with the offscreen document, after earlier incompatible
 * operations. Chrome allows one document, so every operation names the same
 * one. Operations with `concurrency > 1` may share the open document up to that
 * limit; exclusive operations (`concurrency === 1`, the default) wait for the
 * document to be idle. The operation receives the `Date.now()` milliseconds at
 * which its hold ends.
 */
export async function withOffscreenDocument<T>(
  options: chrome.offscreen.CreateParameters,
  budget: OffscreenBudget,
  operation: (untilMs: number) => Promise<T>,
): Promise<T> {
  requireAvailable();
  if (reservations >= maxReservations)
    throw new OffscreenIntegrityError(
      'The offscreen document queue reached its eight-operation budget.',
    );
  reservations += 1;
  const concurrency = normalizeConcurrency(budget.concurrency);
  const waitedOut = (): Error =>
    new OffscreenIntegrityError(
      'Waiting for the offscreen document exceeded the operation’s deadline.',
    );
  let slotAcquired = false;
  try {
    await acquireSlot(
      concurrency,
      budget.untilMs,
      waitedOut,
      budget.waitSignal,
    );
    slotAcquired = true;
    budget.waitSignal?.throwIfAborted();
    if (Date.now() >= budget.untilMs) throw waitedOut();
    requireAvailable();
    clearTimeout(idle);
    idle = undefined;
    await openDocument(options, budget);
    budget.waitSignal?.throwIfAborted();
    const generation = documentGeneration;
    slotAcquired = false;
    return await useDocument(
      generation,
      concurrency,
      Math.min(budget.untilMs, Date.now() + budget.holdMs),
      Math.max(0, budget.backstopGraceMs ?? 0),
      operation,
    );
  } catch (cause) {
    if (slotAcquired) {
      releaseActive(concurrency);
      // A document that may still be open is closed once idle.
      if (active === 0 && queue.length === 0 && draining === undefined)
        closeWhenIdle();
      dispatchQueue();
    }
    throw cause;
  } finally {
    reservations -= 1;
  }
}

function startOpenAttempt(
  options: chrome.offscreen.CreateParameters,
): OpenAttempt {
  const settled = Promise.withResolvers<undefined>();
  const lookup = documentOpen().catch((cause: unknown) => {
    throw new OffscreenIntegrityError(
      'Chrome did not report whether an offscreen document is open.',
      { cause },
    );
  });
  void lookup.catch(() => undefined);
  const handle: OpenAttempt = {
    lookup,
    promise: settled.promise,
    waiters: 0,
    abandoned: false,
    creating: false,
  };
  void (async (): Promise<void> => {
    try {
      const open = await lookup;
      if (handle.abandoned) {
        settled.resolve(undefined);
        return;
      }
      if (!open) {
        handle.creating = true;
        await chrome.offscreen
          .createDocument(options)
          .catch((cause: unknown) => {
            if (handle.abandoned) throw cause;
            unavailable = new OffscreenIntegrityError(
              'Offscreen document creation failed; restart the extension before further offscreen work.',
              { cause },
            );
            throw unavailable;
          });
        uses = 0;
      }
      settled.resolve(undefined);
    } catch (cause) {
      settled.reject(cause);
    } finally {
      if (currentOpen === handle) currentOpen = undefined;
    }
  })();
  void settled.promise.catch(() => undefined);
  return handle;
}

// Opening the document is the queue's work, not the operation's: it is bounded
// by the operation's deadline and does not count against its hold. Concurrent
// callers share one in-flight open attempt.
async function openDocument(
  options: chrome.offscreen.CreateParameters,
  { untilMs, waitSignal }: OffscreenBudget,
): Promise<void> {
  if (closing !== undefined) {
    await settledBy(
      closing.catch(() => undefined),
      untilMs,
      () =>
        new OffscreenIntegrityError(
          'Chrome has not answered an earlier close of the offscreen document.',
        ),
    );
    requireAvailable();
  }
  const late = new OffscreenIntegrityError(
    'The offscreen document did not open before the operation’s deadline.',
  );
  // Only the read-only lookup can be abandoned via waitSignal. A creation or
  // close must settle under this reservation before the next owner uses Chrome.
  waitSignal?.throwIfAborted();
  currentOpen ??= startOpenAttempt(options);
  const attempt = currentOpen;
  attempt.waiters += 1;
  let released = false;
  try {
    const open = await settledBy(
      attempt.lookup,
      untilMs,
      () => late,
      waitSignal,
    );
    if (!open) {
      if (!attempt.creating) waitSignal?.throwIfAborted();
      await settledBy(attempt.promise, untilMs, () => late);
    }
    waitSignal?.throwIfAborted();
    if (Date.now() >= untilMs) throw late;
  } catch (cause) {
    attempt.waiters -= 1;
    released = true;
    // Closing ends a creation that has not finished loading when no sibling
    // still awaits it. A document that opened too late to be used is closed as
    // well.
    const abandonLookup = waitSignal?.aborted === true && !attempt.creating;
    if (attempt.waiters === 0 && (cause === late || abandonLookup)) {
      attempt.abandoned = true;
      if (currentOpen === attempt) currentOpen = undefined;
      if (cause === late) await closeDocument().catch(() => undefined);
    }
    throw cause;
  } finally {
    if (!released) attempt.waiters -= 1;
  }
}

async function useDocument<T>(
  generation: number,
  concurrency: number,
  holdUntilMs: number,
  backstopGraceMs: number,
  operation: (untilMs: number) => Promise<T>,
): Promise<T> {
  const outcome = await settledBy(
    Promise.resolve().then(() => operation(holdUntilMs)),
    holdUntilMs + backstopGraceMs,
    () =>
      new OffscreenExpiredError(
        'The offscreen operation exceeded its time limit and its document was closed.',
      ),
  ).then(
    (value) => ({ ok: true, value }) as const,
    (cause: unknown) => ({ ok: false, cause }) as const,
  );
  releaseActive(concurrency);
  const sameGeneration = generation === documentGeneration;
  if (sameGeneration) uses += 1;
  if (outcome.ok) {
    if (sameGeneration && (uses >= maxUses || pendingRecycle)) {
      pendingRecycle = true;
      // The result stands even when the document it came from cannot be
      // replaced: that close is tried again when the document is next idle.
      if (active === 0) await closeForDrain().catch(closeWhenIdle);
    } else if (active === 0 && queue.length === 0 && draining === undefined) {
      closeWhenIdle();
    }
    dispatchQueue();
    return outcome.value;
  }
  if (sameGeneration) {
    if (outcome.cause instanceof OffscreenExpiredError || active === 0) {
      try {
        await closeForDrain();
      } catch (cleanup) {
        dispatchQueue();
        throw new OffscreenIntegrityError(
          'The offscreen operation and its cleanup failed.',
          { cause: new AggregateError([outcome.cause, cleanup]) },
        );
      }
    } else {
      pendingRecycle = true;
    }
  }
  dispatchQueue();
  throw outcome.cause;
}
