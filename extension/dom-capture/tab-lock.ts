// One operation holds a tab at a time. Agent operations never overlap: the
// second one fails before dispatch. A background monitor capture waits for
// whatever holds the tab instead of losing its screenshot, and an agent
// operation waits for a capture in progress instead of failing at once. Every
// wait ends at its caller's deadline, after which the waiter fails.

export type TabHolder = 'agent' | 'monitor';

/** A conflicting operation held the tab; nothing was dispatched. */
export class TabBusy extends Error {}

export interface TabLocks {
  /**
   * Holds `tab` for `holder`, waiting until `untilMs` (a `Date.now()` time)
   * where the rules allow. Resolves to the function that releases the hold.
   */
  readonly acquire: (
    tab: number,
    holder: TabHolder,
    untilMs: number,
    signal?: AbortSignal,
    yieldToAgent?: () => void,
  ) => Promise<() => void>;
}

interface Hold {
  readonly holder: TabHolder;
  readonly yieldToAgent: (() => void) | undefined;
  readonly released: Promise<undefined>;
}

async function releasedBy(
  released: Promise<undefined>,
  untilMs: number,
  signal: AbortSignal | undefined,
  yieldToAgent: (() => void) | undefined,
): Promise<boolean> {
  const expired = Promise.withResolvers<false>();
  const abort = (): void => {
    expired.reject(signal?.reason);
  };
  const timer = setTimeout(
    () => {
      expired.resolve(false);
    },
    Math.max(0, untilMs - Date.now()),
  );
  // Reserve 400 ms (two typical lease releases) of an agent's wait for monitor lease cleanup.
  const yieldTimer =
    yieldToAgent &&
    setTimeout(yieldToAgent, Math.max(0, untilMs - Date.now() - 400));
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([released.then(() => true), expired.promise]);
  } finally {
    clearTimeout(timer);
    clearTimeout(yieldTimer);
    signal?.removeEventListener('abort', abort);
  }
}

export function createTabLocks(): TabLocks {
  const holds = new Map<number, Hold>();
  return {
    async acquire(tab, holder, untilMs, signal, yieldToAgent) {
      // Without a hold this runs to completion synchronously, so two calls in
      // the same turn cannot both take the tab.
      signal?.throwIfAborted();
      for (
        let hold = holds.get(tab);
        hold !== undefined;
        hold = holds.get(tab)
      ) {
        if (holder === 'agent' && hold.holder === 'agent')
          throw new TabBusy('An operation is already in progress on this tab.');
        if (
          !(await releasedBy(
            hold.released,
            untilMs,
            signal,
            holder === 'agent' ? hold.yieldToAgent : undefined,
          ))
        )
          throw new TabBusy(
            'Another operation held this tab past the deadline.',
          );
        signal?.throwIfAborted();
      }
      const released = Promise.withResolvers<undefined>();
      const taken: Hold = { holder, yieldToAgent, released: released.promise };
      holds.set(tab, taken);
      return () => {
        if (holds.get(tab) === taken) holds.delete(tab);
        released.resolve(undefined);
      };
    },
  };
}
