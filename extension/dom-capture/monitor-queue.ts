// Only ready tabs take a slot. Hand it directly to the oldest live waiter,
// whichever capture finishes first. Waiting spends the caller's own budget.
export function monitorQueue(limit: number, expired: () => Error) {
  let active = 0;
  const waiting = new Set<() => void>();

  return async function run<T>(
    untilMs: number,
    signal: AbortSignal | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (active < limit) {
      active++;
    } else {
      const slot = Promise.withResolvers<undefined>();
      const grant = (): void => {
        slot.resolve(undefined);
      };
      const cancel = (reason: unknown): void => {
        if (waiting.delete(grant)) slot.reject(reason);
      };
      const abort = (): void => {
        cancel(signal?.reason);
      };
      waiting.add(grant);
      const timer = setTimeout(
        () => {
          cancel(expired());
        },
        Math.max(0, untilMs - Date.now()),
      );
      signal?.addEventListener('abort', abort, { once: true });
      try {
        await slot.promise;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      }
    }
    try {
      signal?.throwIfAborted();
      if (Date.now() >= untilMs) throw expired();
      return await work();
    } finally {
      const next = waiting.values().next();
      if (next.done) active--;
      else {
        waiting.delete(next.value);
        next.value();
      }
    }
  };
}
