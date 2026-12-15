import {
  BrowserOperationError,
  browserFailure,
  type CloseTabsInput,
  type CloseTabsResult,
} from '../src/browser-bridge/index.ts';
import {
  excludedPage,
  excludedPageMessage,
  isPrivateEntry,
  privateEntryMessage,
  tabExcluded,
  tabPrivacyReason,
} from './page-privacy.ts';

interface ResolvedLink {
  readonly tab?: number | undefined;
  readonly url: string;
  readonly windowId?: number | undefined;
}
export type OpenTab = (input: ResolvedLink) => Promise<number>;

function privateLink(message: string): BrowserOperationError {
  return new BrowserOperationError(
    message,
    browserFailure('dispatch', 'page-private', undefined, {
      status: 'not-attempted',
      result: null,
    }),
  );
}

async function resolveTargetWindowId(
  preferredWindowId: number | undefined,
): Promise<number> {
  if (preferredWindowId !== undefined) return preferredWindowId;
  const focused = await chrome.windows
    .getLastFocused({ windowTypes: ['normal'] })
    .catch(() => undefined);
  if (
    focused !== undefined &&
    !focused.incognito &&
    focused.type === 'normal' &&
    focused.id !== undefined
  )
    return focused.id;
  const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
  const regular = windows.filter(
    (win): win is chrome.windows.Window & { readonly id: number } =>
      !win.incognito && win.id !== undefined,
  );
  const firstRegular = regular[0];
  if (firstRegular === undefined)
    throw new BrowserOperationError(
      'No regular (non-incognito) Chrome window is open. Open a regular Chrome window and try again.',
      browserFailure('dispatch', 'no-browser-window', undefined, {
        status: 'not-attempted',
        result: null,
      }),
    );
  return firstRegular.id;
}

export async function openLink(
  input: ResolvedLink,
  onCreated?: (tab: number) => void,
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted();
  if (input.tab === undefined) {
    const url = new URL(input.url);
    if (!['http:', 'https:'].includes(url.protocol))
      throw new Error('Only HTTP(S) links are supported.');
    if (excludedPage(url.href)) throw privateLink(excludedPageMessage);
    signal?.throwIfAborted();
    const targetWindowId = await resolveTargetWindowId(input.windowId);
    signal?.throwIfAborted();
    if (excludedPage(url.href)) throw privateLink(excludedPageMessage);
    const created = await chrome.tabs.create({
      url: url.href,
      active: false,
      windowId: targetWindowId,
    });
    if (created.id === undefined)
      throw new Error('The opened tab has no identity; it may already exist.');
    onCreated?.(created.id);
    return created.id;
  }
  const source = await chrome.tabs.get(input.tab);
  const url = new URL(input.url);
  if (!['http:', 'https:'].includes(url.protocol))
    throw new Error('Only HTTP(S) links are supported.');
  const privacy = await tabPrivacyReason(input.tab);
  if (privacy !== null) throw privateLink(privacy);
  if (excludedPage(url.href)) throw privateLink(excludedPageMessage);
  signal?.throwIfAborted();
  const created = await chrome.tabs.create({
    url: url.href,
    active: false,
    windowId: source.windowId,
    openerTabId: input.tab,
  });
  if (created.id === undefined)
    throw new Error('The opened tab has no identity; it may already exist.');
  onCreated?.(created.id);
  return created.id;
}

export async function closeTabs(
  input: CloseTabsInput,
  signal: AbortSignal,
): Promise<CloseTabsResult> {
  const invalid = new Map<number, string>();
  for (const id of input.tabs) {
    signal.throwIfAborted();
    try {
      if (await isPrivateEntry(id)) invalid.set(id, privateEntryMessage);
    } catch (cause) {
      invalid.set(
        id,
        `No close was sent: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }
  signal.throwIfAborted();
  const validated: number[] = [];
  if (invalid.size < input.tabs.length) {
    // Take one fresh Chrome snapshot after the per-tab pause checks so earlier
    // URLs cannot become stale while a later tab's check is waiting.
    const live = new Map(
      (await chrome.tabs.query({})).map((tab) => [tab.id, tab]),
    );
    for (const id of input.tabs) {
      if (invalid.has(id)) continue;
      const tab = live.get(id);
      if (
        tab === undefined ||
        tab.incognito ||
        tab.url === undefined ||
        !/^https?:\/\//u.test(tab.url)
      ) {
        invalid.set(id, 'Only ordinary HTTP(S) tabs can be closed.');
      } else if (tabExcluded(tab)) {
        invalid.set(id, excludedPageMessage);
      } else {
        validated.push(id);
      }
    }
  }
  signal.throwIfAborted();
  let closeError: string | undefined;
  if (validated.length > 0) {
    try {
      await chrome.tabs.remove(validated);
    } catch (cause) {
      closeError = `Chrome did not confirm bulk closure. Inspect tabs before another close; nothing was replayed. ${cause instanceof Error ? cause.message : String(cause)}`;
    }
  }
  return {
    results: input.tabs.map((tab): CloseTabsResult['results'][number] => {
      const error = invalid.get(tab);
      if (error !== undefined) return { tab, status: 'not_sent', error };
      if (closeError !== undefined)
        return { tab, status: 'unknown', error: closeError };
      return { tab, status: 'closed' };
    }),
  };
}
