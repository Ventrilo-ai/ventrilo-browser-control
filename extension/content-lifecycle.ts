import { retirePageRuntimes } from './dom-capture/index.ts';

const sweepBudgetMs = 20_000;
const tabBudgetMs = 2000;
const maxTabs = 128;

async function withinBudget<T>(
  work: Promise<T>,
  durationMs: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(message));
        }, durationMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function sweep(): Promise<void> {
  const deadline = performance.now() + sweepBudgetMs;
  const snapshot = await withinBudget(
    chrome.tabs.query({}),
    sweepBudgetMs,
    'Tab enumeration exceeded the page-runtime update deadline.',
  );
  const tabs = snapshot
    .filter(
      (tab) =>
        !tab.incognito &&
        !tab.discarded &&
        /^https?:\/\//u.test(tab.url ?? tab.pendingUrl ?? ''),
    )
    .slice(0, maxTabs);
  for (const tab of tabs) {
    if (tab.id === undefined) continue;
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      console.warn('The page-runtime update sweep reached its deadline.');
      return;
    }
    const budget = Math.min(tabBudgetMs, remaining);
    try {
      const result = await withinBudget(
        retirePageRuntimes(tab.id, Date.now() + budget),
        budget,
        'Page-runtime update exceeded its acknowledgement deadline.',
      );
      if (result.refreshRequired)
        console.warn(
          'This tab still needs a refresh before Ventrilo can use it.',
          {
            tab: tab.id,
            reason: result.reasons.join(' ').slice(0, 2000),
          },
        );
    } catch (cause) {
      console.warn('Could not update the page runtime in this tab.', {
        tab: tab.id,
        cause,
      });
    }
  }
}

// New documents bootstrap normally. Capture can update a missed document when used.
export function initializeContentLifecycle(): void {
  let sweeping = false;
  chrome.runtime.onInstalled.addListener(({ reason }) => {
    if (sweeping || (reason !== 'install' && reason !== 'update')) return;
    sweeping = true;
    void sweep()
      .catch((cause: unknown) => {
        console.error(
          new Error('Could not enumerate tabs for page-runtime update.', {
            cause,
          }),
        );
      })
      .finally(() => {
        sweeping = false;
      });
  });
}
