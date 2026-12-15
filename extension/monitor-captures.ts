// Schedules the background monitor screenshots taken for requests whose result
// carries no page image. Every admitted capture runs; a later request never
// cancels an earlier one. Captures of one tab run in admission order, and
// different tabs capture independently.

export interface MonitorCaptures {
  /** Admits a capture of `tab`; false when `limit` captures are already pending. */
  readonly admit: (tab: number, capture: () => Promise<void>) => boolean;
  /**
   * Resolves once every capture admitted for `tabs` has finished, or after
   * `waitMs`, whichever comes first.
   */
  readonly settle: (tabs: readonly number[], waitMs: number) => Promise<void>;
}

export function createMonitorCaptures(limit: number): MonitorCaptures {
  const tails = new Map<number, Promise<void>>();
  let pending = 0;
  return {
    admit(tab, capture) {
      if (pending >= limit) return false;
      pending++;
      const tail = (tails.get(tab) ?? Promise.resolve())
        .then(capture)
        .catch((cause: unknown) => {
          console.error(
            new Error('A monitor capture failed outside its recorder.', {
              cause,
            }),
          );
        })
        .finally(() => {
          pending--;
          if (tails.get(tab) === tail) tails.delete(tab);
        });
      tails.set(tab, tail);
      return true;
    },
    settle(tabs, waitMs) {
      const waiting = tabs
        .map((tab) => tails.get(tab))
        .filter((tail) => tail !== undefined);
      if (waiting.length === 0) return Promise.resolve();
      const settled = Promise.withResolvers<undefined>();
      const timer = setTimeout(() => {
        settled.resolve(undefined);
      }, waitMs);
      void Promise.all(waiting).then(() => {
        clearTimeout(timer);
        settled.resolve(undefined);
      });
      return settled.promise;
    },
  };
}
