import { z } from 'zod';
import {
  localCliPageRequestSchema,
  localCliPath,
  type LocalCliPageRequest,
} from '../src/sign-in/local-cli-contracts.ts';
import {
  appConnectionPath,
  browserProfileEmailSchema,
  browserPageRequestSchema,
  browserConnectPath,
  browserUninstallPath,
  chatKeySchema,
  identifyBrowserResultSchema,
  type BrowserPageRequest,
  type FocusTabResult,
} from '../src/monitor/index.ts';

export const browserIdentityKey = 'ventrilo-browser-id';
export const controlledTabsKey = 'ventrilo-controlled-tabs-v1';
const controlledTabsBudget = 256;
// Kept well below the 5-second page timeout in browser-identity.ts to allow
// for IPC delivery and MV3 service-worker wake-up before the page gives up.
export const focusTabTimeoutMs = 3_500;
const controlledTabSchema = z.strictObject({
  generation: z.uuid(),
  thread: chatKeySchema,
  tab: z.int().nonnegative(),
});
const controlledTabsSchema = z
  .array(controlledTabSchema)
  .max(controlledTabsBudget);
type ControlledTab = z.infer<typeof controlledTabSchema>;
type LoadedControlledTabs =
  | { readonly ok: true; readonly entries: readonly ControlledTab[] }
  | { readonly ok: false };
let controlledTabsWork: Promise<void> = Promise.resolve();

function queueControlledTabs<T>(operation: () => Promise<T>): Promise<T> {
  const result = controlledTabsWork.then(operation, operation);
  controlledTabsWork = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function readControlledTabs(): Promise<LoadedControlledTabs> {
  const stored: unknown = (await chrome.storage.session.get(controlledTabsKey))[
    controlledTabsKey
  ];
  if (stored === undefined) return { ok: true, entries: [] };
  const parsed = controlledTabsSchema.safeParse(stored);
  if (parsed.success) return { ok: true, entries: parsed.data };
  console.warn(
    'Controlled tab session records could not be parsed; refusing to trust or overwrite them.',
  );
  return { ok: false };
}

/**
 * Whether a Chrome tab may be recorded in the controlled-tab session ledger.
 * Rejects incognito, non-HTTP(S), and excluded tabs (checking both committed
 * and pending URLs so newly opened background tabs are eligible while pending
 * navigations to excluded pages are rejected).
 */
export function isEligibleControlledTab(
  tab: Pick<chrome.tabs.Tab, 'incognito' | 'url' | 'pendingUrl'>,
  isExcluded: (url: string) => boolean,
): boolean {
  if (tab.incognito) return false;
  const urls = [tab.url, tab.pendingUrl].filter(
    (value): value is string => value !== undefined && value !== '',
  );
  if (urls.length === 0) return false;
  return urls.every((value) => {
    const parsed = URL.parse(value);
    return (
      parsed !== null &&
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !isExcluded(value)
    );
  });
}

/**
 * Remember a Chrome tab this extension validated or acted on during the current
 * browser session. Stored in `chrome.storage.session` so it survives MV3
 * service-worker restarts and is cleared by Chrome on browser restarts and
 * extension reloads (preventing reused post-restart tab IDs from focusing
 * unrelated pages; cleared/unverified targets report `unavailable`).
 */
export function recordControlledTab(
  generation: string,
  thread: string,
  tab: number,
): Promise<void> {
  const entry = controlledTabSchema.parse({ generation, thread, tab });
  return queueControlledTabs(async () => {
    const loaded = await readControlledTabs();
    if (!loaded.ok)
      throw new Error('Controlled tab session records are unreadable.');
    const last = loaded.entries[loaded.entries.length - 1];
    if (
      last?.generation === entry.generation &&
      last.thread === entry.thread &&
      last.tab === entry.tab
    )
      return;
    const next = loaded.entries.filter(
      (item) =>
        item.generation !== entry.generation ||
        item.thread !== entry.thread ||
        item.tab !== entry.tab,
    );
    next.push(entry);
    let bounded = next;
    if (bounded.length > controlledTabsBudget) {
      const openTabs = await chrome.tabs.query({});
      const openIds = new Set(
        openTabs.flatMap((open) => (open.id === undefined ? [] : [open.id])),
      );
      bounded = bounded.filter(
        (item) => item.tab === entry.tab || openIds.has(item.tab),
      );
      if (bounded.length > controlledTabsBudget)
        bounded = bounded.slice(bounded.length - controlledTabsBudget);
    }
    await chrome.storage.session.set({ [controlledTabsKey]: bounded });
  });
}

/** Whether `(generation, thread, tab)` was operated on in this Chrome session. */
export function hasControlledTab(
  generation: string,
  thread: string,
  tab: number,
): Promise<boolean> {
  const entry = controlledTabSchema.parse({ generation, thread, tab });
  return queueControlledTabs(async () => {
    const loaded = await readControlledTabs();
    if (!loaded.ok) return false;
    return loaded.entries.some(
      (item) =>
        item.generation === entry.generation &&
        item.thread === entry.thread &&
        item.tab === entry.tab,
    );
  });
}

export async function readChromeProfileEmail(): Promise<string | undefined> {
  try {
    const { email } = await chrome.identity.getProfileUserInfo({
      accountStatus: 'ANY',
    });
    return browserProfileEmailSchema.safeParse(email).data;
  } catch (cause) {
    console.warn(
      new Error('Chrome account email could not be read.', { cause }),
    );
    return undefined;
  }
}

/** Read the local installation identity without creating one. */
export async function storedBrowserIdentity(): Promise<string | undefined> {
  const stored: unknown = (await chrome.storage.local.get(browserIdentityKey))[
    browserIdentityKey
  ];
  return stored === undefined
    ? undefined
    : identifyBrowserResultSchema.shape.browser.parse(stored);
}

/** Clear Chrome's extension uninstall URL when the installation is no longer enrolled. */
export function clearBrowserUninstallUrl(): void {
  void chrome.runtime.setUninstallURL('').catch(() => {
    console.warn('Could not clear the Ventrilo extension removal page.');
  });
}

/**
 * Sync Chrome's extension uninstall URL for a confirmed account connection.
 * Clears any earlier account's uninstall URL when the confirmation omits a key
 * or signed uninstall routing token.
 */
export function syncBrowserUninstallUrl(
  origin: string,
  routingToken: string | undefined,
  uninstallKey: string | undefined,
): void {
  if (routingToken === undefined || uninstallKey === undefined) {
    clearBrowserUninstallUrl();
    return;
  }
  const uninstallUrl = new URL(browserUninstallPath, origin);
  // Delimiter '~' is paired with `src/sign-in/browser-uninstall-page.ts`
  // because signed routing tokens contain dots (`v1.<64-hex>.<sig>`).
  uninstallUrl.hash = `${routingToken}~${uninstallKey}`;
  void chrome.runtime.setUninstallURL(uninstallUrl.href).catch(() => {
    console.warn('Could not register the Ventrilo extension removal page.');
  });
}

/**
 * Clear Chrome's uninstall URL when erasing `account` leaves no connected or
 * enabled account that still owns the registered removal page.
 */
export async function clearUninstallUrlForRemovedAccount(
  account: string,
  currentConnectedAccount: () => string | undefined,
  hasEnabledAccount: () => Promise<boolean>,
): Promise<void> {
  const connected = currentConnectedAccount();
  if (connected === account) {
    clearBrowserUninstallUrl();
    return;
  }
  if (connected !== undefined) return;
  if (!(await hasEnabledAccount()) && currentConnectedAccount() === undefined)
    clearBrowserUninstallUrl();
}

function pagePath(value: string | undefined, origin: string): string | null {
  if (value === undefined) return null;
  try {
    const url = new URL(value);
    return url.origin === origin ? url.pathname : null;
  } catch {
    return null;
  }
}

function isMonitorPath(path: string): boolean {
  return path === '/monitor' || path === '/monitor/';
}

export function isMonitorUrl(
  value: string | undefined,
  origin: string,
): boolean {
  const path = pagePath(value, origin);
  return path !== null && isMonitorPath(path);
}

type IdentificationSender = Pick<
  chrome.runtime.MessageSender,
  'id' | 'origin' | 'url' | 'frameId' | 'documentId' | 'documentLifecycle'
> & { readonly tab?: Pick<chrome.tabs.Tab, 'id' | 'incognito'> };

function isAllowedExternalPageSender(
  sender: IdentificationSender,
  origin: string,
): boolean {
  return (
    sender.id === undefined &&
    sender.origin === origin &&
    sender.frameId === 0 &&
    sender.documentLifecycle === 'active' &&
    sender.tab?.id !== undefined &&
    !sender.tab.incognito
  );
}

/** Only the active, matching hosted page can use each extension capability. */
export function readBrowserPageRequest(
  message: unknown,
  sender: IdentificationSender,
  origin: string,
): BrowserPageRequest | null {
  const path = pagePath(sender.url, origin);
  if (path === null || !isAllowedExternalPageSender(sender, origin))
    return null;
  const request = browserPageRequestSchema.safeParse(message);
  if (!request.success) return null;
  switch (request.data.type) {
    case 'extension-installed':
      return isMonitorPath(path) ||
        path === '/setup' ||
        path === '/authorize' ||
        path === browserConnectPath
        ? request.data
        : null;
    case 'identify-browser':
      return isMonitorPath(path) ||
        path === '/setup' ||
        path === browserConnectPath
        ? request.data
        : null;
    case 'watch-app-connection':
      return path === '/authorize' && sender.documentId !== undefined
        ? request.data
        : null;
    case 'open-monitor':
      return path === appConnectionPath && sender.documentId !== undefined
        ? request.data
        : null;
    case 'browser-files':
    case 'focus-tab':
    case 'monitor-capabilities':
    case 'reconnect-browser':
    case 'read-legacy-exclusions':
    case 'finish-legacy-exclusions':
      return isMonitorPath(path) && sender.documentId !== undefined
        ? request.data
        : null;
    case 'connect-browser':
    case 'connect-browser-session':
      return path === browserConnectPath && sender.documentId !== undefined
        ? request.data
        : null;
  }
}

async function currentDocument(
  sender: IdentificationSender,
  matches: (url: string) => boolean,
): Promise<boolean> {
  const tabId = sender.tab?.id;
  if (tabId === undefined || sender.documentId === undefined) return false;
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
  return (
    frame?.documentId === sender.documentId &&
    frame.documentLifecycle === 'active' &&
    matches(frame.url)
  );
}

/** Recheck the Connect document immediately before dispatching enrollment. */
export function currentConnectDocument(
  sender: IdentificationSender,
  origin: string,
): Promise<boolean> {
  return currentDocument(
    sender,
    (url) => pagePath(url, origin) === browserConnectPath,
  );
}

/** Recheck the hosted Monitor document before a local file or exclusion operation. */
export function currentMonitorDocument(
  sender: IdentificationSender,
  origin: string,
): Promise<boolean> {
  return currentDocument(sender, (url) => isMonitorUrl(url, origin));
}

/** Recheck the authorization document before opening the waiting Monitor tab. */
export function currentAuthorizeDocument(
  sender: IdentificationSender,
  origin: string,
): Promise<boolean> {
  return currentDocument(
    sender,
    (url) => pagePath(url, origin) === '/authorize',
  );
}

/** Only the active top-level `/local-cli` page on the configured origin can manage Local CLI opt-in. */
export function readLocalCliPageRequest(
  message: unknown,
  sender: IdentificationSender,
  origin: string,
): LocalCliPageRequest | null {
  if (
    !isAllowedExternalPageSender(sender, origin) ||
    pagePath(sender.url, origin) !== localCliPath
  ) {
    return null;
  }
  const parsed = localCliPageRequestSchema.safeParse(message);
  if (!parsed.success) return null;
  if (
    parsed.data.type !== 'local-cli-status' &&
    sender.documentId === undefined
  )
    return null;
  return parsed.data;
}

/** Recheck the waiting document before bringing its tab forward. */
export function currentAppConnectionDocument(
  sender: IdentificationSender,
  origin: string,
): Promise<boolean> {
  return currentDocument(
    sender,
    (url) => pagePath(url, origin) === appConnectionPath,
  );
}

/** Recheck the `/local-cli` document immediately before mutating Local CLI permission or opening the fallback page. */
export function currentLocalCliDocument(
  sender: IdentificationSender,
  origin: string,
): Promise<boolean> {
  return currentDocument(
    sender,
    (url) => pagePath(url, origin) === localCliPath,
  );
}

/** Narrow Chrome tab fields needed to choose where a new install lands. */
export type InstallLandingTab = Pick<
  chrome.tabs.Tab,
  'id' | 'windowId' | 'incognito' | 'url'
>;

/** Where a new install lands: an open hosted page to return to, or a new Connect tab. */
export type InstallLanding =
  | { readonly kind: 'open'; readonly url: string }
  | {
      readonly kind: 'return';
      readonly tab: number;
      readonly window: number;
      /** The address to load in that tab, or `null` to reload the page it shows. */
      readonly url: string | null;
    };

/**
 * Return a new install to the hosted page the person installed from. An account
 * connection in progress wins; otherwise an open `/local-cli` page keeps a
 * no-account setup away from sign-in. With neither, Connect opens in a new tab.
 */
export function installLanding(
  tabs: readonly InstallLandingTab[],
  origin: string,
): InstallLanding {
  const pages = tabs.flatMap((tab) => {
    if (tab.url === undefined || tab.incognito) return [];
    const url = URL.parse(tab.url);
    if (url?.origin !== origin) return [];
    // A sign-in redirect stands for the page it returns to.
    const path =
      url.pathname === '/signin'
        ? url.searchParams.get('return')
        : url.pathname + url.search;
    return [{ tab, pathname: url.pathname, path }];
  });
  const account =
    pages.find(({ pathname }) => pathname === browserConnectPath) ??
    pages.find(({ path }) => path?.startsWith('/authorize?')) ??
    pages.find(({ path }) => path === '/setup');
  const connect = new URL(browserConnectPath, origin);
  if (account?.path?.startsWith('/authorize?'))
    connect.searchParams.set('return', account.path);
  if (account !== undefined) {
    if (account.tab.id === undefined)
      return { kind: 'open', url: connect.href };
    return {
      kind: 'return',
      tab: account.tab.id,
      window: account.tab.windowId,
      url: account.pathname === browserConnectPath ? null : connect.href,
    };
  }
  const localCli = pages.find(
    ({ tab, pathname }) => pathname === localCliPath && tab.id !== undefined,
  );
  if (localCli?.tab.id !== undefined)
    return {
      kind: 'return',
      tab: localCli.tab.id,
      window: localCli.tab.windowId,
      url: null,
    };
  return { kind: 'open', url: connect.href };
}

/** Narrow Chrome tab fields needed to validate and focus a tab. */
export type FocusableChromeTab = Pick<
  chrome.tabs.Tab,
  'id' | 'windowId' | 'incognito' | 'url' | 'pendingUrl'
>;

/** Narrow Chrome window fields needed to restore and focus a tab's window. */
export type FocusableChromeWindow = Pick<chrome.windows.Window, 'state'>;

/** Runtime capabilities required to validate and dispatch `focus-tab`. */
export interface FocusTabDependencies {
  readonly isConnectionCurrent: () => boolean;
  readonly isMonitorDocument: () => Promise<boolean>;
  readonly isCurrentAttempt: () => boolean;
  readonly hasControlledTab: (
    generation: string,
    thread: string,
    tab: number,
  ) => Promise<boolean>;
  readonly isTabEligible: (tab: FocusableChromeTab) => boolean;
  readonly getTab: (tabId: number) => Promise<FocusableChromeTab>;
  readonly activateTab: (
    tabId: number,
  ) => Promise<FocusableChromeTab | undefined>;
  readonly getWindow: (windowId: number) => Promise<FocusableChromeWindow>;
  readonly focusWindow: (
    windowId: number,
    restore: boolean,
  ) => Promise<unknown>;
  readonly now?: () => number;
}

/**
 * Validate and focus a session-owned Chrome tab with extension-side deadline
 * and attempt fencing. Rechecks the Monitor document, live connection, and
 * current tab eligibility at each native dispatch boundary and confirms the
 * tab stayed eligible and in the focused window.
 */
export async function executeFocusTab(
  request: Extract<BrowserPageRequest, { type: 'focus-tab' }>,
  dependencies: FocusTabDependencies,
): Promise<FocusTabResult> {
  const now = dependencies.now ?? Date.now;
  const deadline = now() + focusTabTimeoutMs;
  const stillLive = (): boolean =>
    dependencies.isConnectionCurrent() &&
    dependencies.isCurrentAttempt() &&
    now() < deadline;
  const eligible = (tab: FocusableChromeTab): boolean =>
    !tab.incognito && dependencies.isTabEligible(tab);

  if (!stillLive()) return { status: 'failed' };
  if (!(await dependencies.isMonitorDocument()) || !stillLive())
    return { status: 'failed' };
  if (
    !(await dependencies.hasControlledTab(
      request.generation,
      request.thread,
      request.tab,
    ))
  )
    return { status: 'unavailable' };
  if (!stillLive()) return { status: 'failed' };

  let target: FocusableChromeTab;
  try {
    target = await dependencies.getTab(request.tab);
  } catch {
    return { status: 'missing' };
  }
  if (target.id === undefined || !eligible(target))
    return { status: 'unavailable' };
  if (!(await dependencies.isMonitorDocument()) || !stillLive())
    return { status: 'failed' };

  try {
    const activated = await dependencies.activateTab(request.tab);
    const windowId = activated?.windowId ?? target.windowId;
    if (!stillLive()) return { status: 'failed' };
    const window = await dependencies.getWindow(windowId);
    const beforeFocus = await dependencies.getTab(request.tab);
    if (!eligible(beforeFocus)) return { status: 'unavailable' };
    if (beforeFocus.windowId !== windowId) return { status: 'failed' };
    if (!(await dependencies.isMonitorDocument()) || !stillLive())
      return { status: 'failed' };
    await dependencies.focusWindow(windowId, window.state === 'minimized');
    const confirmed = await dependencies.getTab(request.tab);
    if (!eligible(confirmed)) return { status: 'unavailable' };
    if (confirmed.windowId !== windowId) return { status: 'failed' };
    return { status: 'focused' };
  } catch (cause) {
    try {
      const current = await dependencies.getTab(request.tab);
      if (!eligible(current)) return { status: 'unavailable' };
    } catch {
      return { status: 'missing' };
    }
    console.warn(new Error('Could not focus the requested tab.', { cause }));
    return { status: 'failed' };
  }
}
