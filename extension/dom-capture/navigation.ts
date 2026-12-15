import {
  BrowserOperationError,
  browserFailure,
  type BrowserFailure,
  type NavigateTabInput,
  type NavigateTabResult,
} from '../../src/browser-bridge/index.ts';
import {
  excludedPage,
  excludedPageMessage,
  tabExcluded,
} from '../page-privacy.ts';

const navigationBudgetMs = 4_500;
const tabStatusProbeMs = 250;

export interface NavigateLinkOptions {
  readonly includeDetails?: boolean;
}

interface CommittedTransition {
  readonly documentId: string;
  readonly url: string;
}

function confirmedLanding(
  tab: number,
  target: URL,
  committed: CommittedTransition,
  frame: chrome.webNavigation.GetFrameResultDetails,
  includeDetails: boolean,
): NavigateTabResult | null {
  if (
    frame.documentId !== committed.documentId ||
    frame.documentLifecycle !== 'active' ||
    frame.errorOccurred ||
    frame.url !== committed.url
  )
    return null;
  if (frame.url === target.href)
    return {
      tab,
      status: 'observed',
      url: target.origin + target.pathname,
    };
  const frameUrl = URL.parse(frame.url);
  if (
    frameUrl !== null &&
    (frameUrl.protocol === 'http:' || frameUrl.protocol === 'https:')
  )
    return includeDetails
      ? {
          tab,
          status: 'redirected',
          url: frameUrl.origin + frameUrl.pathname,
        }
      : { tab, status: 'requested' };
  return null;
}

async function probeTabStatus(
  tabId: number,
): Promise<chrome.tabs.Tab | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(() => chrome.tabs.get(tabId))
        .catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          resolve(undefined);
        }, tabStatusProbeMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function requestedOutcome(
  tabId: number,
  committed: CommittedTransition | null,
  frame: chrome.webNavigation.GetFrameResultDetails | null | undefined,
  until: number,
): Promise<Extract<NavigateTabResult, { status: 'requested' }>> {
  if (committed === null) {
    const tab = await probeTabStatus(tabId);
    if (
      tab?.status === 'loading' ||
      (tab?.pendingUrl !== undefined && tab.pendingUrl !== '')
    )
      return {
        tab: tabId,
        status: 'requested',
        loading_state: 'loading',
        reason:
          'Chrome accepted the navigation, and the tab is still loading after the 4.5s observation window.',
      };
    if (tab?.status === 'complete')
      return {
        tab: tabId,
        status: 'requested',
        loading_state: 'complete',
        reason:
          'Chrome reports the tab is currently complete, but no transition to the destination was observed (the navigation may have downloaded, returned no content, or been canceled).',
      };
    return {
      tab: tabId,
      status: 'requested',
      loading_state: 'unknown',
      reason:
        'Chrome accepted the navigation, and the landing could not be confirmed within the 4.5s observation window.',
    };
  }
  if (Date.now() >= until) {
    const tab = await probeTabStatus(tabId);
    if (
      tab?.status === 'loading' ||
      (tab?.pendingUrl !== undefined && tab.pendingUrl !== '')
    )
      return {
        tab: tabId,
        status: 'requested',
        loading_state: 'loading',
        reason:
          'The navigation committed, and Chrome reports the tab is still loading after the 4.5s observation window.',
      };
    if (tab?.status === 'complete')
      return {
        tab: tabId,
        status: 'requested',
        loading_state: 'complete',
        reason:
          'The navigation committed, and confirmation timed out after Chrome reported the tab complete.',
      };
    return {
      tab: tabId,
      status: 'requested',
      loading_state: 'unknown',
      reason:
        'The navigation committed, and frame confirmation timed out after the 4.5s observation window.',
    };
  }
  if (frame === null || frame === undefined)
    return {
      tab: tabId,
      status: 'requested',
      loading_state: 'unknown',
      reason: 'The top frame was unavailable after the navigation committed.',
    };
  if (frame.errorOccurred)
    return {
      tab: tabId,
      status: 'requested',
      loading_state: 'error',
      reason: 'The top frame reported a navigation or load error.',
    };
  if (frame.documentId !== committed.documentId || frame.url !== committed.url)
    return {
      tab: tabId,
      status: 'requested',
      loading_state: 'superseded',
      reason:
        'A subsequent navigation superseded the observed commit before confirmation.',
    };
  if (frame.documentLifecycle !== 'active')
    return {
      tab: tabId,
      status: 'requested',
      loading_state: 'loading',
      reason: 'The committed document is not yet active.',
    };
  return {
    tab: tabId,
    status: 'requested',
    loading_state: 'unknown',
    reason:
      'Navigation was requested, and the landing state could not be confirmed.',
  };
}

/** Called while Capture holds the target tab. Chrome changes only its URL. */
export async function navigateLink(
  input: NavigateTabInput,
  invalidateView: () => void,
  signal?: AbortSignal,
  options?: NavigateLinkOptions,
): Promise<NavigateTabResult> {
  const includeDetails = options?.includeDetails ?? true;
  let status: NonNullable<BrowserFailure['action']>['status'] = 'not-attempted';
  const url = URL.parse(input.url);
  const transition = Promise.withResolvers<CommittedTransition>();
  let sameDocumentFragment = false;
  let priorDocumentId: string | undefined;
  function onNavigation(
    event: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
  ): void {
    if (
      event.tabId !== input.tab ||
      event.frameId !== 0 ||
      event.documentLifecycle !== 'active'
    )
      return;
    if (
      !sameDocumentFragment &&
      priorDocumentId !== undefined &&
      event.documentId === priorDocumentId
    )
      return;
    transition.resolve({ documentId: event.documentId, url: event.url });
  }
  function onFragment(
    event: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
  ): void {
    if (
      event.tabId === input.tab &&
      event.frameId === 0 &&
      event.documentLifecycle === 'active' &&
      event.url === url?.href
    )
      transition.resolve({ documentId: event.documentId, url: event.url });
  }
  function stopWatching(): void {
    chrome.webNavigation.onCommitted.removeListener(onNavigation);
    chrome.webNavigation.onReferenceFragmentUpdated.removeListener(onFragment);
  }
  // This bounds both observational Chrome API calls and the event listeners,
  // independently of whether the non-cancellable native update has settled.
  const expired = Promise.withResolvers<null>();
  const until = Date.now() + navigationBudgetMs;
  const timer = setTimeout(() => {
    stopWatching();
    expired.resolve(null);
  }, navigationBudgetMs);
  try {
    signal?.throwIfAborted();
    const source = await Promise.race([
      chrome.tabs.get(input.tab),
      expired.promise,
    ]);
    if (source === null || Date.now() >= until)
      throw new Error('The tab check expired before navigation.');
    if (
      url === null ||
      !['http:', 'https:'].includes(url.protocol) ||
      source.incognito ||
      source.url === undefined ||
      !/^https?:\/\//u.test(source.url)
    )
      throw new Error('Navigation requires an ordinary HTTP(S) tab and URL.');
    signal?.throwIfAborted();
    if (tabExcluded(source) || excludedPage(url.href))
      throw new BrowserOperationError(
        excludedPageMessage,
        browserFailure('dispatch', 'page-private', undefined, {
          status: 'not-attempted',
          result: null,
        }),
      );
    const priorFrame = await Promise.race([
      chrome.webNavigation.getFrame({ tabId: input.tab, frameId: 0 }),
      expired.promise,
    ]).catch(() => null);
    if (Date.now() >= until)
      throw new Error('The tab check expired before navigation.');
    signal?.throwIfAborted();
    if (
      tabExcluded(source) ||
      excludedPage(url.href) ||
      (priorFrame != null && excludedPage(priorFrame.url))
    )
      throw new BrowserOperationError(
        excludedPageMessage,
        browserFailure('dispatch', 'page-private', undefined, {
          status: 'not-attempted',
          result: null,
        }),
      );
    const currentHref = priorFrame?.url ?? source.url;
    const sourceUrl = URL.parse(currentHref);
    sameDocumentFragment =
      sourceUrl !== null &&
      url.href.includes('#') &&
      url.href !== sourceUrl.href &&
      sourceUrl.origin === url.origin &&
      sourceUrl.pathname === url.pathname &&
      sourceUrl.search === url.search;
    priorDocumentId =
      priorFrame?.url === source.url ? priorFrame.documentId : undefined;
    chrome.webNavigation.onCommitted.addListener(onNavigation);
    if (sameDocumentFragment)
      chrome.webNavigation.onReferenceFragmentUpdated.addListener(onFragment);
    invalidateView();
    status = 'unknown';
    // Retain the tab lock until Chrome acknowledges the mutation, even if the
    // bridge stops waiting or the observation window expires first.
    await chrome.tabs.update(input.tab, { url: url.href });
    status = 'succeeded';
    const committed = await Promise.race([transition.promise, expired.promise]);
    if (committed === null || Date.now() >= until) {
      if (!includeDetails) return { tab: input.tab, status: 'requested' };
      return await requestedOutcome(input.tab, committed, undefined, until);
    }
    if (excludedPage(committed.url))
      throw new BrowserOperationError(
        excludedPageMessage,
        browserFailure('observation', 'page-private', undefined, {
          status: 'succeeded',
          result: null,
        }),
      );
    const frame = await Promise.race([
      chrome.webNavigation.getFrame({ tabId: input.tab, frameId: 0 }),
      expired.promise,
    ]);
    if (frame != null && Date.now() < until) {
      if (excludedPage(frame.url))
        throw new BrowserOperationError(
          excludedPageMessage,
          browserFailure('observation', 'page-private', undefined, {
            status: 'succeeded',
            result: null,
          }),
        );
      const confirmed = confirmedLanding(
        input.tab,
        url,
        committed,
        frame,
        includeDetails,
      );
      if (confirmed !== null) return confirmed;
    }
    if (!includeDetails) return { tab: input.tab, status: 'requested' };
    return await requestedOutcome(input.tab, committed, frame, until);
  } catch (cause) {
    if (cause instanceof BrowserOperationError) throw cause;
    let message = cause instanceof Error ? cause.message : String(cause);
    if (status === 'unknown')
      message =
        'Chrome did not confirm the navigation request. Inspect the tab before another navigation.';
    if (status === 'succeeded')
      message =
        'Navigation was requested, but its destination could not be checked.';
    throw new BrowserOperationError(
      message,
      browserFailure('dispatch', 'tab-navigation-failed', cause, {
        status,
        result: null,
      }),
      { cause },
    );
  } finally {
    clearTimeout(timer);
    stopWatching();
  }
}
