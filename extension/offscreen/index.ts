// Chrome provides one offscreen document per extension, which renders every
// capture. Only this resource is serialized; tab operations run separately.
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
let idle: ReturnType<typeof setTimeout> | undefined;
// A close Chrome has not answered yet. Until it does, whether a document is
// open is unknown, so nothing opens or uses one.
let closing: Promise<void> | undefined;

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
  /** Cancels a reservation only before the operation starts. */
  readonly waitSignal?: AbortSignal | undefined;
}

// A service worker that stops leaves its document open. The next worker closes
// it as it starts, and the first operation queues behind that.
let tail: Promise<undefined> = closeUnusedDocument();

function requireAvailable(): void {
  if (unavailable !== undefined) throw unavailable;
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

// Runs in the queue, like an operation, so it never closes a document in use.
// A refused close is reported to the next operation.
async function closeUnusedDocument(): Promise<undefined> {
  await closeDocument().catch(() => undefined);
  return undefined;
}

function closeWhenIdle(): void {
  idle = setTimeout(() => {
    tail = tail.then(closeUnusedDocument);
  }, idleMs);
}

/**
 * Runs `operation` with the offscreen document, after the operations admitted
 * before it. Chrome allows one document, so every operation names the same
 * one. The operation receives the `Date.now()` milliseconds at which its hold
 * ends: the document is closed then, whether or not the operation has settled,
 * and the next operation gets a new one.
 */
export async function withOffscreenDocument<T>(
  options: chrome.offscreen.CreateParameters,
  budget: OffscreenBudget,
  operation: (untilMs: number) => Promise<T>,
): Promise<T> {
  requireAvailable();
  if (reservations >= 8)
    throw new OffscreenIntegrityError(
      'The offscreen document queue reached its eight-operation budget.',
    );
  reservations += 1;
  const previous = tail;
  const released = Promise.withResolvers<undefined>();
  tail = previous.then(() => released.promise);
  const waitedOut = (): Error =>
    new OffscreenIntegrityError(
      'Waiting for the offscreen document exceeded the operation’s deadline.',
    );
  try {
    await settledBy(previous, budget.untilMs, waitedOut, budget.waitSignal);
    budget.waitSignal?.throwIfAborted();
    if (Date.now() >= budget.untilMs) throw waitedOut();
    requireAvailable();
    clearTimeout(idle);
    try {
      await openDocument(options, budget);
      budget.waitSignal?.throwIfAborted();
    } catch (cause) {
      // A document that may still be open is closed once idle.
      closeWhenIdle();
      throw cause;
    }
    return await useDocument(
      Math.min(budget.untilMs, Date.now() + budget.holdMs),
      operation,
    );
  } finally {
    reservations -= 1;
    released.resolve(undefined);
  }
}

// Opening the document is the queue's work, not the operation's: it is bounded
// by the operation's deadline and does not count against its hold.
async function openDocument(
  options: chrome.offscreen.CreateParameters,
  { untilMs, waitSignal }: OffscreenBudget,
): Promise<void> {
  const late = new OffscreenIntegrityError(
    'The offscreen document did not open before the operation’s deadline.',
  );
  const within = <Result>(work: Promise<Result>): Promise<Result> =>
    settledBy(work, untilMs, () => late);
  try {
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
    // Only the read-only lookup can be abandoned. A creation or close must
    // settle under this reservation before the next owner can use Chrome.
    waitSignal?.throwIfAborted();
    const lookup = documentOpen().catch((cause: unknown) => {
      throw new OffscreenIntegrityError(
        'Chrome did not report whether an offscreen document is open.',
        { cause },
      );
    });
    const open = await settledBy(lookup, untilMs, () => late, waitSignal);
    waitSignal?.throwIfAborted();
    if (!open) {
      await within(chrome.offscreen.createDocument(options)).catch(
        (cause: unknown) => {
          if (cause === late) throw late;
          unavailable = new OffscreenIntegrityError(
            'Offscreen document creation failed; restart the extension before further offscreen work.',
            { cause },
          );
          throw unavailable;
        },
      );
      uses = 0;
    }
    if (Date.now() >= untilMs) throw late;
  } catch (cause) {
    // Closing ends a creation that has not finished loading: Chrome rejects
    // it. A document that opened too late to be used is closed as well.
    if (cause === late) await closeDocument().catch(() => undefined);
    throw cause;
  }
}

async function useDocument<T>(
  untilMs: number,
  operation: (untilMs: number) => Promise<T>,
): Promise<T> {
  const outcome = await settledBy(
    Promise.resolve().then(() => operation(untilMs)),
    untilMs,
    () =>
      new OffscreenExpiredError(
        'The offscreen operation exceeded its time limit and its document was closed.',
      ),
  ).then(
    (value) => ({ ok: true, value }) as const,
    (cause: unknown) => ({ ok: false, cause }) as const,
  );
  uses += 1;
  if (outcome.ok) {
    // The result stands even when the document it came from cannot be
    // replaced: that close is tried again when the document is next idle.
    if (uses < maxUses) closeWhenIdle();
    else await closeDocument().catch(closeWhenIdle);
    return outcome.value;
  }
  try {
    await closeDocument();
  } catch (cleanup) {
    throw new OffscreenIntegrityError(
      'The offscreen operation and its cleanup failed.',
      { cause: new AggregateError([outcome.cause, cleanup]) },
    );
  }
  throw outcome.cause;
}
