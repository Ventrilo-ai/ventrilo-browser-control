import {
  BrowserOperationError,
  browserFailure,
  withoutObservation,
  type DeviceStorageFailureCode,
  browserProtocol,
  browserProtocolRejectionSchema,
  serializeBrowserResponse,
  browserResponseSchema,
  responseImage,
  responseHasObservation,
  tabConfirmed,
  browserResponseChunkCharacters,
  browserResponseChunkSchema,
  type BrowserRequest,
  browserListPath,
  browserSocketPath,
  browserCapabilitiesQuery,
  openLinkWithoutTabCapability,
  navigateTabDetailsCapability,
  tabStatesCapability,
  editorEventsCapability,
  semanticActionsCapability,
  pageStatusCapability,
  pointerDragCapability,
  videoToolsCapability,
  browserUninstallQuery,
  tabsSchema,
  type Tabs,
  keepaliveIntervalMs,
  keepaliveRequest,
  keepaliveResponse,
  keepaliveTimeoutMs,
  type BrowserResponse,
  clearBrowserFilesPath,
  forgottenFilesPath,
  stopTaskPath,
  stopTaskRequestSchema,
  stopTaskResponseSchema,
  fileInventoryLimit,
  fileInventorySchema,
  forgottenFilesSchema,
  connectorAcceptedSchema,
  type connectorConfirmedSchema,
} from '../src/browser-bridge/index.ts';
import {
  accountDeletedCloseCode,
  appConnectionPath,
  browserConnectPath,
  browserConnectResultSchema,
  browserEnrollmentPath,
  browserPlatformSchema,
  browserRemovedCloseCode,
  type CaptureReason,
  focusTabResultSchema,
  captureUpload,
  monitorAcknowledgementSchema,
  monitorAccountStampQuery,
  monitorCapabilitiesResultSchema,
  type BrowserPageRequest,
  type BrowserFilesResult,
  type BrowserPlatform,
  type ConnectorReady,
  type FocusTabResult,
  type MonitorObservation,
} from '../src/monitor/index.ts';
import { describeActivity } from './agent-activity.ts';
import { createSocketMessageRouter } from './socket-messages.ts';
import {
  agentCreatedTab,
  initializeAgentTabGroups,
  preferredAgentWindow,
} from './agent-tab-groups.ts';

import {
  seePage,
  openObservedLink,
  navigateTab,
  reloadTab,
  findText,
  click,
  drag,
  scroll,
  seekVideo,
  inspectVideo,
  sampleVideo,
  write,
  writeFields,
  clickPoints,
  clickSequence,
  pressKey,
  runSteps,
  uploadFile,
  resolveMonitorTab,
  captureMonitorObservation,
  initializeBackgroundMedia,
  initializeLiveTabOverlay,
  initializeSnapshotResources,
  loadMediaWhileHidden,
  watchOpenedTabOverlay,
  clearLiveTabOverlay,
  clearAllLiveTabOverlays,
  recheckLiveTabOverlays,
  forgetLiveTabOverlay,
  type LiveOverlayAdmission,
  type StopTaskResult,
} from './dom-capture/index.ts';
import { openLink, closeTabs } from './tab-links.ts';
import { describeListedTab } from './tab-listing.ts';
import { createTabResidency } from './tab-residency.ts';
import {
  cloudOverlayTabsKey,
  createLocalCliController,
  createSessionTabSet,
  nativeOverlayThread,
  nativeWatchdogAlarm,
} from './local-cli-control.ts';
import { startNativeBridge, type NativeAction } from './native-bridge.ts';
import {
  beginObservationCheck,
  beginObservationPrivacyCheck,
  clearCachedPageExclusions,
  clearPrivateEntry,
  excludedPage,
  isPrivateEntry,
  clearAccountPageExclusions,
  currentExclusionPolicy,
  finishLegacyPageExclusions,
  loadCachedPageExclusions,
  loadLegacyPageExclusions,
  protectHostedAccountControls,
  readLegacyPageExclusions,
  setNativeExclusionsActive,
  syncAccountPageExclusions,
  resumePrivateEntry,
  tabExcluded,
  tabPrivacyReason,
  type ObservationPrivacyTarget,
} from './page-privacy.ts';
import { createMonitorCaptures } from './monitor-captures.ts';
import { initializeContentLifecycle } from './content-lifecycle.ts';
import {
  decodeCanonicalBase64,
  storeLocalFile,
  readLocalFile,
  listLocalFiles,
  deleteLocalFiles,
  summarizeLocalFiles,
  setLocalStorageLimit,
  clearLocalFiles,
  LocalFileMissingError,
  LocalStorageFullError,
  type StoreLocalFileInput,
} from './files/index.ts';
import { sweepLocalFiles, type RetainedFiles } from './file-retention.ts';
import { serverOrigin } from './server-origin.ts';
import {
  checkDeletedAccounts,
  eraseAccountData,
  eraseDeletedAccounts,
  hasEnabledAccount,
  prepareAccountConnection,
  resumeAccountCleanup,
  soleKnownAccount,
  type AccountDataStorage,
} from './account-data.ts';
import {
  browserWatchdogAlarm,
  matchesLocalServer,
  healthyConnection,
  recordConnectionEvent,
  canReconnectBrowser,
  reserveConnection,
  requiresBrowserConnect,
  retryAfter,
  retryLimit,
  watchClosingSocket,
  type BrowserRecovery,
  type ConnectionTrigger,
  type StoppedRecovery,
} from './browser-recovery.ts';
import {
  browserIdentityKey,
  clearBrowserUninstallUrl,
  clearUninstallUrlForRemovedAccount,
  readChromeProfileEmail,
  currentAppConnectionDocument,
  currentAuthorizeDocument,
  currentConnectDocument,
  currentMonitorDocument,
  executeFocusTab,
  hasControlledTab,
  installLanding,
  isEligibleControlledTab,
  readBrowserPageRequest,
  readLocalCliPageRequest,
  recordControlledTab,
  isMonitorUrl,
  storedBrowserIdentity,
  syncBrowserUninstallUrl,
} from './browser-installation.ts';
import { createToolbarStatus, type ToolbarIcons } from './toolbar-status.ts';

declare const VENTRILO_TOOLBAR_ICONS: ToolbarIcons;

protectHostedAccountControls(serverOrigin);
const updateToolbar = createToolbarStatus(
  chrome.action,
  VENTRILO_TOOLBAR_ICONS,
);

const recoveryKey = 'ventrilo-browser-recovery';
const localServerKey = 'ventrilo-local-server-started-at';
const wakeKey = 'ventrilo-local-server-wake-until';
const loopback = serverOrigin === 'http://127.0.0.1:47821';
let browserIdentity: string | undefined;
let browserIdentityLoading: Promise<string> | undefined;
let connection: WebSocket | undefined;
let enrollmentRevision = 0;
let pendingEnrollment = false;
let enrolling = false;
let observeSocketClose: (() => void) | undefined;
let connectionWork = Promise.resolve();
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let producerToken: string | undefined;
// The account the live connection belongs to, as files stored under it record.
let accountOwner: string | undefined;
let accountGeneration: string | undefined;
let clearingFileOwner: string | undefined;
let fileWriteRevision = 0;
let focusRequestSequence = 0;
let pendingCaptureCharacters = 0;
let readingFile = false;
type ToolRequest = Exclude<BrowserRequest, { type: 'read_file' }>;
type UnavailableCapture = Extract<
  MonitorObservation,
  { state: 'unavailable' }
> & {
  readonly issue: CaptureReason;
};
type LocalObservation =
  | {
      readonly state: 'image';
      readonly response_status?: number | undefined;
      readonly title: string;
      readonly url: string;
      readonly png: string;
    }
  | UnavailableCapture;
type PersistedObservation =
  | UnavailableCapture
  | Extract<MonitorObservation, { state: 'image' }>
  | {
      readonly state: 'storage-error';
      readonly code: DeviceStorageFailureCode;
      readonly title: string;
      readonly url: string;
      readonly reason: string;
    };
const threadStopRevisions = new Map<string, number>();
const MAX_STOPPED_THREAD_REVISIONS = 256;

function recordStoppedThreads(threads: readonly string[]): void {
  for (const thread of threads) {
    const next = (threadStopRevisions.get(thread) ?? 0) + 1;
    threadStopRevisions.delete(thread);
    if (threadStopRevisions.size >= MAX_STOPPED_THREAD_REVISIONS) {
      const oldest = threadStopRevisions.keys().next();
      if (!oldest.done) threadStopRevisions.delete(oldest.value);
    }
    threadStopRevisions.set(thread, next);
  }
}

const tabResidency = createTabResidency({
  isTabEligible: (tab) => isEligibleControlledTab(tab, excludedPage),
  isPrivate: isPrivateEntry,
});

async function listVisibleTabs(options: {
  readonly includeState: boolean;
  readonly signal: AbortSignal;
  readonly strictIds?: boolean;
}): Promise<Tabs> {
  options.signal.throwIfAborted();
  const tabs = (await chrome.tabs.query({})).filter(
    (tab) =>
      !tab.incognito &&
      !tabExcluded(tab) &&
      (options.strictIds === true || tab.id !== undefined),
  );
  options.signal.throwIfAborted();
  const listed = await Promise.all(
    tabs.map(async (tab) => {
      if (tab.id === undefined)
        throw new Error('A listed tab has no identity.');
      if (await isPrivateEntry(tab.id))
        return {
          tab: tab.id,
          title: 'Private Chrome handoff',
          url: '',
        };
      return describeListedTab(tab.id, tab, {
        includeState: options.includeState,
      });
    }),
  );
  options.signal.throwIfAborted();
  return tabsSchema.parse(listed);
}

async function stopTaskFromBrowser(thread: string): Promise<StopTaskResult> {
  if (thread === nativeOverlayThread) return localCli.stopFromBrowser();
  const token = producerToken;
  if (token === undefined || !hasConfirmedConnection())
    throw new Error('Ventrilo is not connected.');
  const response = await fetch(`${serverOrigin}${stopTaskPath}`, {
    method: 'POST',
    credentials: 'include',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      'X-Ventrilo-Connection': token,
    },
    body: JSON.stringify(stopTaskRequestSchema.parse({ thread })),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 405) return { status: 'unavailable' };
  if (!response.ok)
    throw new Error(
      `The account did not confirm stopping this task (HTTP ${String(response.status)}).`,
    );
  const answer: unknown = await response.json();
  const { threads } = stopTaskResponseSchema.parse(answer);
  if (token === producerToken) {
    recordStoppedThreads(threads);
    void tabResidency.releaseThreads(threads);
  }
  return { status: 'stopped', threads };
}

const cloudOverlayTabs = createSessionTabSet(cloudOverlayTabsKey);

function invalidateProducer(): void {
  producerToken = undefined;
  accountOwner = undefined;
  accountGeneration = undefined;
  threadStopRevisions.clear();
  clearAccountPageExclusions();
  if (nativeBridgeConnected) {
    void cloudOverlayTabs
      .drain()
      .then((tabs) =>
        Promise.allSettled(tabs.map((tab) => clearLiveTabOverlay(tab))),
      )
      .catch((cause: unknown) => {
        console.warn(
          new Error('Could not clear cloud live tab overlays.', { cause }),
        );
      });
  } else {
    void cloudOverlayTabs.clear().catch(() => undefined);
    void clearAllLiveTabOverlays();
  }
  void tabResidency.releaseAll();
}
const localFiles: RetainedFiles = {
  list: listLocalFiles,
  remove: deleteLocalFiles,
};
const fileSweepAlarm = 'ventrilo-file-retention';
const accountsKey = 'ventrilo-account-connections';
// Stores still committing; account deletion waits for them before it clears.
const storing = new Set<Promise<unknown>>();
/**
 * Store a file for the live account connection. Once that connection has
 * ended nothing is stored: its record could not be published, and after an
 * account deletion it must not exist.
 */
function storeForAccount(
  file: Omit<StoreLocalFileInput, 'owner'>,
  job: MonitorJob,
): ReturnType<typeof storeLocalFile> {
  if (job.token !== producerToken || accountOwner === undefined)
    return Promise.reject(
      new Error('The account connection ended before this file was stored.'),
    );
  if (accountOwner === clearingFileOwner)
    return Promise.reject(
      new Error('Files on this browser are being cleared.'),
    );
  if (job.fileWriteRevision !== fileWriteRevision)
    return Promise.reject(
      new Error('Local file clearing interrupted this screenshot.'),
    );
  const stored = storeLocalFile({ ...file, owner: accountOwner });
  const settle = (): void => {
    storing.delete(stored);
  };
  storing.add(stored);
  stored.then(settle, settle);
  return stored;
}
async function askForgotten(
  token: string,
  fileIds: readonly string[],
): Promise<readonly string[]> {
  // A pass outlives its connection: after an account deletion a question
  // reaching the account would begin a new record.
  if (token !== producerToken)
    throw new Error('The account connection ended during the retention pass.');
  const response = await fetch(`${serverOrigin}${forgottenFilesPath}`, {
    method: 'POST',
    credentials: 'include',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      'X-Ventrilo-Connection': token,
    },
    body: JSON.stringify(fileInventorySchema.parse({ file_ids: fileIds })),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok)
    throw new Error(
      `The account did not answer which files it still records (HTTP ${String(response.status)}).`,
    );
  const answer: unknown = await response.json();
  return forgottenFilesSchema.parse(answer).forgotten;
}
// One retention pass at a time; each starts from the files then present.
let fileRetention: Promise<void> = Promise.resolve();
function sweepFiles(): void {
  // Sign-in and connection recovery may stay paused after an account is deleted.
  void updateAccount(() => resumeAccountCleanup(accountStorage));
  void checkDeletedAccounts(accountStorage, async (accounts) => {
    const response = await fetch(`${serverOrigin}/browser/deleted-accounts`, {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      priority: 'low',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accounts }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok)
      throw new Error(
        `Account deletion could not be checked (HTTP ${String(response.status)}).`,
      );
    const answer: unknown = await response.json();
    return answer;
  }).then(
    (result) => {
      if (result.unavailable.length > 0)
        console.error(
          `Account deletion status is unavailable for ${String(result.unavailable.length)} saved account(s); the next sweep will retry.`,
        );
      if (result.deleted.length > 0)
        void updateAccount(() =>
          eraseDeletedAccounts(accountStorage, result.deleted),
        );
    },
    (cause: unknown) => {
      console.error(
        new Error(
          'Account deletion check did not finish; the next sweep will retry.',
          {
            cause,
          },
        ),
      );
    },
  );
  fileRetention = fileRetention
    .then(() => {
      const token = producerToken;
      const owner = accountOwner;
      return sweepLocalFiles(
        localFiles,
        Date.now(),
        token === undefined || owner === undefined
          ? null
          : {
              owner,
              limit: fileInventoryLimit,
              forgotten: (fileIds) => askForgotten(token, fileIds),
            },
      );
    })
    .catch((cause: unknown) => {
      console.error(
        new Error(
          'Local file retention did not finish; remaining files stay until the next pass.',
          { cause },
        ),
      );
    });
}
const accountStorage: AccountDataStorage = {
  async read() {
    return (await chrome.storage.local.get(accountsKey))[accountsKey];
  },
  async write(accounts) {
    await chrome.storage.local.set({ [accountsKey]: accounts });
  },
  async removeFiles(account) {
    const isActive = accountOwner === account;
    if (isActive) {
      invalidateProducer();
      connection?.close(accountDeletedCloseCode, 'Browser data deleted.');
    }
    await clearUninstallUrlForRemovedAccount(
      account,
      () => (isActive ? account : accountOwner),
      () => hasEnabledAccount(accountStorage),
    );
    await Promise.allSettled([...storing]);
    await clearLocalFiles(account);
    await clearCachedPageExclusions(account);
  },
};
function reportAccountCleanup(cause: unknown): void {
  console.error(new Error('Local account cleanup did not finish.', { cause }));
  showStatus(
    'Ventrilo Browser: local cleanup could not finish. Click the toolbar icon to retry.',
  );
}
// All durable account transitions share this queue; a failed operation remains
// recorded as deleting and must finish before the next connection is accepted.
let accountWork = resumeAccountCleanup(accountStorage);
void accountWork.catch(reportAccountCleanup);
function updateAccount(work: () => Promise<void>): Promise<void> {
  const next = accountWork.catch(() => undefined).then(work);
  accountWork = next;
  void next.catch(reportAccountCleanup);
  return next;
}
function eraseDisconnectedAccount(account: string): Promise<void> {
  return updateAccount(() => eraseAccountData(accountStorage, account));
}
type MonitorTarget =
  | { readonly tab: number }
  | { readonly reason: string; readonly issue: 'no-page' | 'target' };
interface MonitorJob {
  readonly pageStatus: boolean;
  readonly id: string;
  readonly token: string;
  readonly browser: string;
  readonly fileWriteRevision: number;
  readonly signal: AbortSignal;
}
const monitorCaptureLimit = 24;
const monitorCaptures = createMonitorCaptures(monitorCaptureLimit);
// close_tabs first waits this long for screenshots still pending on the tabs
// it closes. Bridge allows the whole close ten seconds.
const closeCaptureWaitMs = 5_000;

function monitorTarget(request: ToolRequest): MonitorTarget | null {
  if (request.type === 'close_tabs')
    return {
      issue: 'no-page',
      reason:
        'The close-tabs request has no single current page image. Inspect remaining tabs before another close.',
    };
  if (request.type === 'open_link')
    return request.tab === undefined
      ? {
          issue: 'target',
          reason:
            'No opened tab could be confirmed for this open_link request; inspect Chrome before retrying.',
        }
      : { tab: request.tab };
  const tab = 'tab' in request ? request.tab : undefined;
  const view = 'view' in request ? request.view : undefined;
  if (tab === undefined && view === undefined) return null;
  try {
    return {
      tab: resolveMonitorTab({
        ...(tab === undefined ? {} : { tab }),
        ...(view === undefined ? {} : { view }),
      }),
    };
  } catch (cause) {
    return {
      issue: 'target',
      reason:
        `The original monitor target is unavailable: ${errorMessage(cause)}`.slice(
          0,
          512,
        ),
    };
  }
}
function decodedBlob(content: string, mime: string): Blob {
  if (content.length > Math.ceil((16 * 1024 * 1024) / 3) * 4)
    throw new Error('The local file exceeds its 16-MiB byte budget.');
  return new Blob([decodeCanonicalBase64(content)], { type: mime });
}

function storageFullObservation(
  observation: LocalObservation,
  cause: LocalStorageFullError,
): PersistedObservation {
  return {
    state: 'storage-error',
    code: 'device-storage-full',
    title: observation.title,
    url: observation.url,
    reason:
      cause.source === 'limit'
        ? 'Ventrilo is out of storage space on this device. Delete older Monitor tasks and let local cleanup run, or increase the storage limit in Settings.'
        : 'This device is out of disk space. Delete older Monitor tasks and let local cleanup run, or free up disk space on this device.',
  };
}

/** A skipped or failed Monitor write still has to respect the available capacity. */
async function unretainedObservation(
  observation: Extract<LocalObservation, { state: 'image' }>,
  job: MonitorJob,
  reason: string,
): Promise<PersistedObservation> {
  const owner = accountOwner;
  const failedCheck: PersistedObservation = {
    state: 'storage-error',
    code: 'device-storage-check-failed',
    title: observation.title,
    url: observation.url,
    reason:
      'Ventrilo could not verify available storage on this device. Check the extension connection and try a fresh screenshot.',
  };
  if (owner === undefined || job.token !== producerToken) return failedCheck;
  const { png } = observation;
  const padding = png.endsWith('==') ? 2 : Number(png.endsWith('='));
  const size = Math.floor((png.length * 3) / 4) - padding;
  try {
    const usage = await summarizeLocalFiles(owner);
    if (size > usage.limit_bytes - usage.size_bytes)
      return storageFullObservation(
        observation,
        new LocalStorageFullError('limit'),
      );
    if (size > (await availableDeviceStorage()))
      return storageFullObservation(
        observation,
        new LocalStorageFullError('disk'),
      );
  } catch (cause) {
    if (cause instanceof LocalStorageFullError)
      return storageFullObservation(observation, cause);
    console.error(
      new Error('Could not check storage for an unretained screenshot.', {
        cause,
      }),
    );
    return failedCheck;
  }
  return {
    state: 'unavailable',
    issue: 'storage',
    title: observation.title,
    url: observation.url,
    reason,
  };
}

async function persistObservation(
  observation: LocalObservation,
  job: MonitorJob,
): Promise<PersistedObservation> {
  if (observation.state === 'unavailable') return observation;
  if (job.signal.aborted)
    return {
      state: 'unavailable',
      title: '',
      url: '',
      issue: 'stopped',
      reason: 'The task stopped before the screenshot could be saved.',
    };
  const characters = observation.png.length;
  let retentionIssue: string | null = null;
  if (pendingCaptureCharacters + characters > 16 * 1024 * 1024)
    retentionIssue =
      'Local screenshot persistence exceeded its 16-MiB pending-character budget.';
  if (characters > 4 * 1024 * 1024)
    retentionIssue = 'The screenshot exceeds the Monitor’s 3-MiB image limit.';
  if (retentionIssue !== null)
    return unretainedObservation(observation, job, retentionIssue);
  pendingCaptureCharacters += characters;
  let failure: string;
  try {
    const blob = decodedBlob(observation.png, 'image/png');
    if (blob.size === 0 || blob.size > 3 * 1024 * 1024)
      throw new Error('The local screenshot exceeds its 3-MiB PNG budget.');
    const signature = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
    if (
      ![137, 80, 78, 71, 13, 10, 26, 10].every(
        (value, index) => signature[index] === value,
      )
    )
      throw new Error('The local screenshot has no valid PNG signature.');
    const file = await storeForAccount(
      {
        browser: job.browser,
        blob,
        file_name: `screenshot-${crypto.randomUUID()}.png`,
        mime_type: 'image/png',
      },
      job,
    );
    return {
      state: 'image',
      title: observation.title,
      url: observation.url,
      ...(job.pageStatus
        ? { response_status: observation.response_status }
        : {}),
      file: { ...file, mime_type: 'image/png' },
    };
  } catch (cause) {
    if (cause instanceof LocalStorageFullError)
      return storageFullObservation(observation, cause);
    console.error(new Error('Local screenshot persistence failed.', { cause }));
    failure =
      `Local screenshot persistence failed: ${errorMessage(cause)}`.slice(
        0,
        512,
      );
  } finally {
    pendingCaptureCharacters -= characters;
  }
  return unretainedObservation(observation, job, failure);
}
async function recordMonitor(
  job: MonitorJob,
  capture: PersistedObservation,
  revision = currentExclusionPolicy()?.revision ?? 0,
): Promise<void> {
  if (job.signal.aborted) return;
  const observation: MonitorObservation =
    capture.state !== 'image'
      ? {
          state: 'unavailable',
          title: capture.title,
          url: capture.url,
          reason: capture.reason,
        }
      : capture;
  // The connection that asked has ended. Its account may have been deleted,
  // and a request reaching it now would begin a new record.
  if (job.token !== producerToken) return;
  try {
    let reason: CaptureReason | undefined;
    if (capture.state === 'storage-error') reason = 'storage';
    if (capture.state === 'unavailable') reason = capture.issue;
    const { url, body } = captureUpload(
      serverOrigin,
      {
        request: job.id,
        policy_revision: revision,
        observation,
      },
      reason,
    );
    const response = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'X-Ventrilo-Connection': job.token,
      },
      body,
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok)
      throw new Error(
        `Cloud screenshot metadata recording failed (HTTP ${String(response.status)}): ${(await response.text()).slice(0, 1000)}`,
      );
    const acknowledgement: unknown = await response.json();
    monitorAcknowledgementSchema.parse(acknowledgement);
  } catch (cause) {
    console.error(
      new Error(
        'Cloud screenshot metadata recording failed; the unrecorded local file is removed by a later retention pass, and no input was replayed.',
        { cause },
      ),
    );
  }
}
function unavailableMonitor(
  issue: CaptureReason,
  job: MonitorJob,
  reason: string,
): Promise<void> {
  return recordMonitor(job, {
    issue,
    state: 'unavailable',
    title: '',
    url: '',
    reason: reason.slice(0, 512),
  });
}
// Resolves once the tab is captured. Recording continues on its own so a slow
// upload never delays the tab's next capture or a close waiting for captures.
async function processMonitor(job: MonitorJob, tab: number): Promise<void> {
  if (job.signal.aborted) return;
  let observation: LocalObservation;
  const revision = currentExclusionPolicy()?.revision ?? 0;
  const checkPrivacy = beginObservationCheck();
  try {
    const page = await captureMonitorObservation(tab, job.signal);
    const privacy = await checkPrivacy(tab);
    if (privacy !== null) {
      await unavailableMonitor(privacy.issue, job, privacy.reason);
      return;
    }
    observation = {
      state: 'image',
      response_status: page.response_status,
      title: page.title.slice(0, 4096),
      url: page.url.slice(0, 8192),
      png: page.png,
    };
  } catch (cause) {
    observation = {
      state: 'unavailable',
      title: '',
      url: '',
      issue:
        cause instanceof BrowserOperationError &&
        cause.failure.code === 'page-private'
          ? 'privacy'
          : 'capture',
      reason: `Monitor capture unavailable: ${errorMessage(cause)}`.slice(
        0,
        512,
      ),
    };
  }
  void persistObservation(observation, job)
    .then((stored) => recordMonitor(job, stored, revision))
    .catch((cause: unknown) => {
      console.error(new Error('Monitor recording failed.', { cause }));
    });
}
async function observeAfterResponse(
  local: MonitorJob,
  target: MonitorTarget | null,
  response: BrowserResponse,
): Promise<void> {
  let resolved = target;
  if (response.ok && response.type === 'open_link')
    resolved = { tab: response.tab };
  if (resolved === null) return;
  if ('tab' in resolved) {
    const privacy = await beginObservationCheck()(resolved.tab);
    if (privacy !== null) {
      await unavailableMonitor(privacy.issue, local, privacy.reason);
      return;
    }
  }
  if ('reason' in resolved) {
    await unavailableMonitor(resolved.issue, local, resolved.reason);
    return;
  }
  const tab = resolved.tab;
  if (local.signal.aborted) return;
  if (!monitorCaptures.admit(tab, () => processMonitor(local, tab)))
    await unavailableMonitor(
      'queue',
      local,
      `The monitor observation queue reached its ${String(monitorCaptureLimit)}-call limit.`,
    );
}

function hasOpenConnection(): boolean {
  return connection?.readyState === WebSocket.OPEN;
}

function hasConfirmedConnection(): boolean {
  return producerToken !== undefined && hasOpenConnection();
}

let nativeBridgeConnected = false;

function showStatus(title: string): void {
  const cloudConnected = hasConfirmedConnection();
  const connected = cloudConnected || nativeBridgeConnected;
  const effectiveTitle =
    !cloudConnected && nativeBridgeConnected
      ? 'Ventrilo Browser: connected via local Native Messaging.'
      : title;
  void updateToolbar(connected, effectiveTitle).catch((cause: unknown) => {
    console.error(
      new Error('Could not update the browser toolbar.', { cause }),
    );
  });
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

async function recordEligibleControlledTab(
  generation: string,
  thread: string,
  tab: number,
  allowPaused: boolean,
): Promise<boolean> {
  if (!allowPaused && (await isPrivateEntry(tab))) return false;
  let source: chrome.tabs.Tab;
  try {
    source = await chrome.tabs.get(tab);
  } catch {
    return false;
  }
  if (!isEligibleControlledTab(source, excludedPage)) return false;
  await recordControlledTab(generation, thread, tab);
  return true;
}

async function respondToRequest(
  socket: WebSocket,
  request: ToolRequest,
  signal: AbortSignal,
): Promise<void> {
  const startedAt = performance.now();
  const token = producerToken;
  const generation = accountGeneration;
  if (token === undefined || connection !== socket)
    throw new Error('The authenticated monitor producer has not initialized.');
  const job: MonitorJob = {
    pageStatus: request.context.page_status === true,
    id: request.id,
    token,
    browser: request.browser,
    fileWriteRevision,
    signal,
  };
  const policyRevision = currentExclusionPolicy()?.revision ?? 0;
  const checkObservationPrivacy = beginObservationCheck();
  const observationTarget = monitorTarget(request);
  const threadStopAtStart =
    threadStopRevisions.get(request.context.thread) ?? 0;
  const preRecord: { pending: Promise<boolean> | null } = { pending: null };
  const overlaySessionActive = (): boolean =>
    !signal.aborted &&
    connection === socket &&
    producerToken === token &&
    (threadStopRevisions.get(request.context.thread) ?? 0) ===
      threadStopAtStart;
  const holdTab = (tab: number): void => {
    if (overlaySessionActive())
      void tabResidency.hold(request.context.thread, tab, overlaySessionActive);
  };
  const holdOnAdmit =
    request.type !== 'navigate_tab' && request.type !== 'reload_tab';
  const admitTab =
    request.type !== 'navigate_tab' || !excludedPage(request.url)
      ? (tab: number): void => {
          localCli.forgetTab(tab);
          cloudOverlayTabs.add(tab);
          if (holdOnAdmit) holdTab(tab);
          if (generation !== undefined)
            preRecord.pending = recordEligibleControlledTab(
              generation,
              request.context.thread,
              tab,
              false,
            ).catch((cause: unknown) => {
              console.warn(
                new Error('Could not record the active controlled tab.', {
                  cause,
                }),
              );
              return false;
            });
        }
      : undefined;
  const created =
    request.type === 'tabs'
      ? undefined
      : agentCreatedTab(request.context.thread, request.context.label);
  const overlay: LiveOverlayAdmission = {
    thread: request.context.thread,
    label: describeActivity(request.type),
    stillActive: overlaySessionActive,
  };
  const openTab = (input: Parameters<typeof openLink>[0]) =>
    openLink(
      input,
      (tab) => {
        created?.(tab);
        loadMediaWhileHidden(tab);
        holdTab(tab);
        if (overlaySessionActive()) {
          localCli.forgetTab(tab);
          cloudOverlayTabs.add(tab);
          void watchOpenedTabOverlay(
            tab,
            describeActivity('open_link'),
            request.context.thread,
          );
        }
      },
      signal,
    );
  let response: BrowserResponse;
  try {
    signal.throwIfAborted();
    if (request.type === 'tabs') {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        tabs: await listVisibleTabs({
          includeState: request.details === true,
          signal,
          strictIds: true,
        }),
      };
    } else if (request.type === 'close_tabs') {
      for (const tab of request.tabs) {
        cloudOverlayTabs.delete(tab);
        localCli.forgetTab(tab);
        void clearLiveTabOverlay(tab);
      }
      await monitorCaptures.settle(request.tabs, closeCaptureWaitMs);
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        result: await closeTabs(request, signal),
      };
    } else if (request.type === 'open_link') {
      const { tab, url, link_ref: linkRef } = request;
      let opened: number;
      if (linkRef !== undefined && tab !== undefined) {
        opened = await openObservedLink(tab, linkRef, openTab, signal);
        holdTab(tab);
      } else if (linkRef !== undefined)
        throw new Error('An opener tab ID is required with link_ref.');
      else if (url === undefined)
        throw new Error(
          'A destination or protected link reference is required.',
        );
      else if (tab === undefined)
        opened = await openTab({
          url,
          windowId: await preferredAgentWindow(request.context.thread),
        });
      else opened = await openTab({ tab, url });
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        tab: opened,
      };
    } else if (request.type === 'navigate_tab') {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        result: await navigateTab(request, signal, admitTab, overlay, {
          includeDetails: request.details === true,
        }),
      };
      holdTab(request.tab);
    } else if (request.type === 'see_page') {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        page: await seePage(
          {
            tab: request.tab,
            ...(request.mode === undefined ? {} : { mode: request.mode }),
          },
          signal,
          admitTab,
          overlay,
        ),
      };
    } else if (request.type === 'find_text') {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        result: await findText(
          { tab: request.tab, query: request.query },
          signal,
          admitTab,
          overlay,
        ),
      };
    } else if (request.type === 'reload_tab') {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        page: await reloadTab({ tab: request.tab }, signal, admitTab, overlay),
      };
      holdTab(request.tab);
    } else if (request.type === 'click') {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        page: await click(
          {
            ...(request.view === undefined ? {} : { view: request.view }),
            ...(request.tab === undefined ? {} : { tab: request.tab }),
            ...(request.x === undefined ? {} : { x: request.x }),
            ...(request.y === undefined ? {} : { y: request.y }),
            ...(request.label === undefined ? {} : { label: request.label }),
            ...(request.observe === undefined
              ? {}
              : { observe: request.observe }),
          },
          openTab,
          signal,
          admitTab,
          overlay,
        ),
      };
    } else if (request.type === 'drag') {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        page: await drag(request, signal, admitTab, overlay),
      };
    } else if (request.type === 'scroll') {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        page: await scroll(
          {
            view: request.view,
            x: request.x,
            y: request.y,
            direction: request.direction,
          },
          signal,
          admitTab,
          overlay,
        ),
      };
    } else if (request.type === 'seek_video') {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        result: await seekVideo(
          {
            view: request.view,
            x: request.x,
            y: request.y,
            seconds: request.seconds,
          },
          signal,
          admitTab,
          overlay,
        ),
      };
    } else if (request.type === 'inspect_video') {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        result: await inspectVideo(
          {
            view: request.view,
            x: request.x,
            y: request.y,
            ...(request.track === undefined ? {} : { track: request.track }),
            ...(request.start === undefined ? {} : { start: request.start }),
            ...(request.end === undefined ? {} : { end: request.end }),
            ...(request.max_cues === undefined
              ? {}
              : { max_cues: request.max_cues }),
            ...(request.max_chars === undefined
              ? {}
              : { max_chars: request.max_chars }),
          },
          signal,
          admitTab,
          overlay,
        ),
      };
    } else if (request.type === 'sample_video') {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        result: await sampleVideo(
          {
            view: request.view,
            x: request.x,
            y: request.y,
            ...(request.source === undefined ? {} : { source: request.source }),
            ...(request.timestamps === undefined
              ? {}
              : { timestamps: request.timestamps }),
            ...(request.start === undefined ? {} : { start: request.start }),
            ...(request.end === undefined ? {} : { end: request.end }),
            ...(request.count === undefined ? {} : { count: request.count }),
            ...(request.max_width === undefined
              ? {}
              : { max_width: request.max_width }),
            ...(request.restore_time === undefined
              ? {}
              : { restore_time: request.restore_time }),
          },
          signal,
          admitTab,
          overlay,
        ),
      };
    } else if (request.type === 'write_fields') {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        result: await writeFields(
          {
            ...(request.view === undefined ? {} : { view: request.view }),
            ...(request.tab === undefined ? {} : { tab: request.tab }),
            fields: request.fields,
            ...(request.observe === undefined
              ? {}
              : { observe: request.observe }),
          },
          signal,
          admitTab,
          overlay,
        ),
      };
    } else if (request.type === 'click_points') {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        result: await clickPoints(
          {
            view: request.view,
            points: request.points,
          },
          openTab,
          signal,
          admitTab,
          overlay,
        ),
      };
    } else if (request.type === 'click_sequence') {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        result: await clickSequence(
          {
            view: request.view,
            targets: request.targets,
            ...(request.observe === undefined
              ? {}
              : { observe: request.observe }),
          },
          openTab,
          signal,
          admitTab,
          overlay,
        ),
      };
    } else if (request.type === 'run_steps') {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        result: await runSteps(
          {
            ...(request.view === undefined ? {} : { view: request.view }),
            ...(request.tab === undefined ? {} : { tab: request.tab }),
            steps: request.steps,
            ...(request.observe === undefined
              ? {}
              : { observe: request.observe }),
          },
          openTab,
          signal,
          admitTab,
          overlay,
        ),
      };
    } else if (request.type === 'press_key') {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        page: await pressKey(
          {
            view: request.view,
            x: request.x,
            y: request.y,
            key: request.key,
            ...(request.observe === undefined
              ? {}
              : { observe: request.observe }),
          },
          signal,
          admitTab,
          overlay,
        ),
      };
    } else if (request.type === 'upload_file') {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        page: await uploadFile(
          {
            view: request.view,
            x: request.x,
            y: request.y,
            file: request.file,
            sha256: request.sha256,
            size_bytes: request.size_bytes,
          },
          signal,
          admitTab,
          overlay,
        ),
      };
    } else {
      response = {
        id: request.id,
        ok: true,
        type: request.type,
        page: await write(
          {
            ...(request.view === undefined ? {} : { view: request.view }),
            ...(request.tab === undefined ? {} : { tab: request.tab }),
            ...(request.x === undefined ? {} : { x: request.x }),
            ...(request.y === undefined ? {} : { y: request.y }),
            ...(request.label === undefined ? {} : { label: request.label }),
            text: request.text,
            ...(request.observe === undefined
              ? {}
              : { observe: request.observe }),
          },
          signal,
          admitTab,
          overlay,
        ),
      };
    }
  } catch (cause) {
    if (signal.aborted) return;
    const error = new Error(
      `Could not execute ${request.type}: ${errorMessage(cause)}`,
      {
        cause,
      },
    );
    response = {
      id: request.id,
      ok: false,
      error: error.message,
      failure:
        cause instanceof BrowserOperationError
          ? cause.failure
          : browserFailure('dispatch', 'browser-command-failed', cause),
    };
  }
  let observationPrivacyTarget: ObservationPrivacyTarget = 'policy-only';
  if (observationTarget !== null) {
    observationPrivacyTarget =
      'tab' in observationTarget ? observationTarget.tab : 'unresolved';
  }
  if (response.ok && responseHasObservation(response)) {
    const unavailable = await checkObservationPrivacy(observationPrivacyTarget);
    if (unavailable !== null)
      response = withoutObservation(
        response,
        'page-private',
        unavailable.reason,
      );
  }
  let observation: PersistedObservation | null = null;
  const image = responseImage(response);
  if (image !== null && response.ok) {
    const owner = accountOwner;
    observation = await persistObservation(
      {
        state: 'image',
        response_status: image.response_status,
        title: image.title.slice(0, 4096),
        url: image.url.slice(0, 8192),
        png: image.png,
      },
      job,
    );
    const unavailable = await checkObservationPrivacy(observationPrivacyTarget);
    if (unavailable !== null) {
      response = withoutObservation(
        response,
        'page-private',
        unavailable.reason,
      );
      if (observation.state === 'image' && owner !== undefined)
        await deleteLocalFiles(
          [observation.file.file_id],
          undefined,
          owner,
        ).catch((cause: unknown) => {
          console.error(
            new Error('Could not remove the withheld local screenshot.', {
              cause,
            }),
          );
        });
      observation = {
        state: 'unavailable',
        title: '',
        url: '',
        ...unavailable,
      };
    } else if (observation.state === 'storage-error') {
      response = withoutObservation(
        response,
        observation.code,
        `Show this message to the user. ${observation.reason}`,
      );
    }
  }
  if (signal.aborted) return;
  let failureCode: string | null = null;
  if (!response.ok) failureCode = response.failure.code;
  else if (
    'result' in response &&
    'state' in response.result &&
    response.result.state === 'stopped'
  )
    failureCode = response.result.failure.code;
  if (
    failureCode !== null &&
    observationTarget !== null &&
    'tab' in observationTarget
  ) {
    const failedTab = observationTarget.tab;
    if (
      failureCode === 'page-private' ||
      failureCode === 'sensitive-entry-required'
    )
      void tabResidency.releaseTab(failedTab);
    else
      void tabPrivacyReason(failedTab)
        .then((reason) => {
          if (reason !== null) void tabResidency.releaseTab(failedTab);
        })
        .catch(() => {
          void tabResidency.releaseTab(failedTab);
        });
  }
  if (socket.readyState !== WebSocket.OPEN)
    throw new Error('The browser disconnected before sending its response.');
  sendBrowserResponse(
    socket,
    response,
    performance.now() - startedAt,
    job.pageStatus,
  );
  if (generation !== undefined)
    void (async () => {
      if (response.ok && response.type === 'open_link') {
        await recordEligibleControlledTab(
          generation,
          request.context.thread,
          response.tab,
          false,
        );
      } else if (
        request.type !== 'tabs' &&
        request.type !== 'open_link' &&
        request.type !== 'close_tabs' &&
        observationTarget !== null &&
        'tab' in observationTarget &&
        tabConfirmed(response) &&
        !(preRecord.pending !== null && (await preRecord.pending))
      ) {
        await recordEligibleControlledTab(
          generation,
          request.context.thread,
          observationTarget.tab,
          true,
        );
      }
    })().catch((cause: unknown) => {
      console.warn(
        new Error('Could not record the controlled tab for this session.', {
          cause,
        }),
      );
    });
  void (
    observation === null
      ? observeAfterResponse(job, observationTarget, response)
      : recordMonitor(job, observation, policyRevision)
  ).catch((cause: unknown) => {
    console.error(
      new Error('Monitor observation failed after browser delivery.', {
        cause,
      }),
    );
  });
}
async function respondFileRequest(
  socket: WebSocket,
  request: Extract<BrowserRequest, { type: 'read_file' }>,
  signal: AbortSignal,
): Promise<void> {
  let response: BrowserResponse;
  try {
    if (connection !== socket || producerToken === undefined)
      throw new Error('The authenticated file connection has ended.');
    if (readingFile)
      throw new Error('This extension already has a file read in progress.');
    readingFile = true;
    try {
      if (accountOwner === undefined)
        throw new Error(
          'Files are unavailable before the account connection is accepted.',
        );
      response = {
        id: request.id,
        ok: true,
        type: 'read_file',
        result: await readLocalFile({
          owner: accountOwner,
          browser: request.browser,
          file_id: request.file_id,
        }),
      };
    } finally {
      readingFile = false;
    }
  } catch (cause) {
    response = {
      id: request.id,
      ok: false,
      error: errorMessage(cause),
      failure: browserFailure(
        'dispatch',
        cause instanceof LocalFileMissingError
          ? 'local-file-missing'
          : 'local-file-unavailable',
        cause,
        { status: 'not-attempted', result: null },
      ),
    };
  }
  if (signal.aborted) return;
  if (connection !== socket || socket.readyState !== WebSocket.OPEN)
    throw new Error(
      'The browser disconnected before returning its local file.',
    );
  sendBrowserResponse(socket, response);
}
function sendBrowserResponse(
  socket: WebSocket,
  response: BrowserResponse,
  extensionMs?: number,
  pageStatus = false,
): void {
  const wire = browserResponseSchema.parse(response);
  const image = responseImage(wire);
  if (image?.timings !== undefined && extensionMs !== undefined)
    image.timings.extensionMs = extensionMs;
  const serialized = serializeBrowserResponse(wire, pageStatus);
  const count = Math.ceil(serialized.length / browserResponseChunkCharacters);
  for (let index = 0; index < count; index += 1) {
    socket.send(
      JSON.stringify(
        browserResponseChunkSchema.parse({
          type: 'response_chunk',
          id: response.id,
          index,
          count,
          data: serialized.slice(
            index * browserResponseChunkCharacters,
            (index + 1) * browserResponseChunkCharacters,
          ),
        }),
      ),
    );
  }
}
function connectSocket(
  explicit: boolean,
  attempts: number,
  platform: BrowserPlatform | undefined,
): void {
  const revision = enrollmentRevision;
  if (browserIdentity === undefined)
    throw new Error('A browser installation identity is required to connect.');
  const identity = browserIdentity;
  const query = new URLSearchParams({
    browser: identity,
    protocol: browserProtocol,
    extension_version: chrome.runtime.getManifest().version,
    [browserUninstallQuery]: '1',
    [browserCapabilitiesQuery]: [
      openLinkWithoutTabCapability,
      navigateTabDetailsCapability,
      tabStatesCapability,
      editorEventsCapability,
      semanticActionsCapability,
      pageStatusCapability,
      pointerDragCapability,
      videoToolsCapability,
    ].join(','),
    reconnect_attempt: String(attempts),
  });
  if (platform !== undefined) query.set('platform', platform);
  const socket = new WebSocket(
    `${serverOrigin.replace(/^http/u, 'ws')}${browserSocketPath}?${query.toString()}`,
  );
  const pendingWork = new AbortController();
  connection = socket;
  invalidateProducer();
  showStatus('Ventrilo Browser: connecting.');
  const timeout = setTimeout(() => {
    closeSocket(4000, 'Connection timed out.');
  }, 10_000);
  let keepalive: ReturnType<typeof setInterval> | undefined;
  let pongTimeout: ReturnType<typeof setTimeout> | undefined;
  let confirmedAt: number | undefined;
  let lastPongAt: number | undefined;
  let recovered = false;
  let stopped: StoppedRecovery['reason'] | undefined;
  let localReason: string | undefined;
  let socketAccount: string | undefined;
  let awaitingAcceptance: ConnectorReady | undefined;
  const closing = watchClosingSocket(socket, keepaliveTimeoutMs, () => {
    localReason ??= 'The WebSocket close event did not arrive.';
    finishSocket(1006, '');
  });
  let closingStatusShown = false;
  function observeClosing(): void {
    if (connection !== socket) return;
    if (socket.readyState >= WebSocket.CLOSING && !closingStatusShown) {
      closingStatusShown = true;
      showStatus('Ventrilo Browser: closing the connection.');
    }
    closing.observe();
  }
  observeSocketClose = observeClosing;

  function closeSocket(code: number, reason: string): void {
    if (connection !== socket) return;
    if (socket.readyState < WebSocket.CLOSING) {
      localReason = reason;
      socket.close(code, reason);
    }
    observeClosing();
  }
  function ping(): void {
    if (socket.readyState !== WebSocket.OPEN) {
      observeClosing();
      return;
    }
    socket.send(keepaliveRequest);
    pongTimeout = setTimeout(() => {
      closeSocket(4000, 'Cloudflare heartbeat timed out.');
    }, keepaliveTimeoutMs);
  }

  function acceptHandshake(ready: ConnectorReady): void {
    if (awaitingAcceptance !== undefined || producerToken !== undefined)
      throw new Error('The connector sent more than one account handshake.');
    awaitingAcceptance = ready;
    socketAccount = ready.account;
    void updateAccount(async () => {
      await resumeAccountCleanup(accountStorage);
      await ensureOfflineExclusionsLoaded();
      const accepted = await prepareAccountConnection(
        accountStorage,
        ready,
        explicit,
      );
      if (connection !== socket || socket.readyState !== WebSocket.OPEN) return;
      if (!accepted) {
        stopped = 'account-deleted';
        clearBrowserUninstallUrl();
        closeSocket(1000, 'Account data reset; explicit reconnect required.');
        return;
      }
      socket.send(
        JSON.stringify(
          connectorAcceptedSchema.parse({
            type: 'connector_accepted',
            token: ready.token,
            generation: ready.generation,
          }),
        ),
      );
    }).catch(() => {
      stopped = 'manual';
      closeSocket(4008, 'Account cleanup failed.');
    });
  }
  function confirmHandshake(
    confirmation: ReturnType<typeof connectorConfirmedSchema.parse>,
  ): void {
    if (
      confirmation.token !== awaitingAcceptance?.token ||
      confirmation.generation !== awaitingAcceptance.generation
    )
      throw new Error('The connector confirmed a different account handshake.');
    accountGeneration = awaitingAcceptance.generation;
    accountOwner = awaitingAcceptance.account;
    syncAccountPageExclusions(
      accountOwner,
      accountGeneration,
      confirmation.policy,
    );
    producerToken = awaitingAcceptance.token;
    syncBrowserUninstallUrl(
      serverOrigin,
      awaitingAcceptance.uninstallRoutingToken,
      confirmation.uninstallKey,
    );
    awaitingAcceptance = undefined;
    clearTimeout(timeout);
    confirmedAt = performance.now();
    recordConnectionEvent(identity, attempts, 'accepted');
    showStatus(`Ventrilo Browser: connected (${identity.slice(0, 8)}).`);
    sweepFiles();
  }

  function failInvalidRequest(reason: string): void {
    stopped = 'manual';
    console.error('Invalid cloud request.', {
      extensionVersion: chrome.runtime.getManifest().version,
      reason,
    });
    closeSocket(4008, 'Invalid cloud request.');
  }
  function failResponseSend(
    requestId: string,
    operation: string,
    cause: unknown,
  ): void {
    if (pendingWork.signal.aborted) return;
    stopped = 'manual';
    console.error('Could not send the browser response.', {
      extensionVersion: chrome.runtime.getManifest().version,
      requestId,
      operation,
      reason: errorMessage(cause),
    });
    closeSocket(4000, 'Could not send the browser response.');
  }
  const messageRouter = createSocketMessageRouter({
    browserIdentity: identity,
    isReady: () => producerToken !== undefined,
    hasAccountSession: () =>
      accountGeneration !== undefined && accountOwner !== undefined,
    onConfirmed: confirmHandshake,
    onExclusions: (update) => {
      if (accountGeneration === undefined || accountOwner === undefined) return;
      syncAccountPageExclusions(accountOwner, accountGeneration, update.policy);
      void recheckLiveTabOverlays();
      void tabResidency.recheck();
    },
    onReady: acceptHandshake,
    onInvalid: failInvalidRequest,
    onSendFailure: failResponseSend,
    onUnsupportedLog: (entry) => {
      console.warn('Unsupported cloud request.', {
        extensionVersion: chrome.runtime.getManifest().version,
        ...entry,
      });
    },
    sendResponse: (response) => {
      sendBrowserResponse(socket, response);
    },
    dispatch: (command) =>
      command.type === 'read_file'
        ? respondFileRequest(socket, command, pendingWork.signal)
        : respondToRequest(socket, command, pendingWork.signal),
  });
  socket.addEventListener('open', () => {
    if (connection !== socket) return;
    ping();
    keepalive = setInterval(ping, keepaliveIntervalMs);
    showStatus('Ventrilo Browser: checking saved data before connecting.');
  });
  socket.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (connection !== socket || socket.readyState !== WebSocket.OPEN) return;
    if (event.data === keepaliveResponse) {
      clearTimeout(pongTimeout);
      lastPongAt = performance.now();
      if (
        !recovered &&
        confirmedAt !== undefined &&
        lastPongAt - confirmedAt >= 60_000
      ) {
        recovered = true;
        void updateConnection(async () => {
          if (revision === enrollmentRevision)
            await recoveryStorage.write(healthyConnection);
        });
      }
      return;
    }
    messageRouter.handleFrame(event.data);
  });
  function finishSocket(code: number, reason: string): void {
    // Cancel this socket's queued work even if another socket has replaced it.
    messageRouter.reset();
    pendingWork.abort(new Error('The browser connection ended.'));
    if (connection !== socket) return;
    connection = undefined;
    observeSocketClose = undefined;
    closing.cancel();
    clearTimeout(timeout);
    clearInterval(keepalive);
    clearTimeout(pongTimeout);
    invalidateProducer();
    const deletedAccount =
      code === accountDeletedCloseCode ? socketAccount : undefined;
    if (code === accountDeletedCloseCode) stopped = 'account-deleted';
    if (code === browserRemovedCloseCode) stopped = 'browser-removed';
    if (code === accountDeletedCloseCode || code === browserRemovedCloseCode)
      clearBrowserUninstallUrl();
    const closeReason = reason === '' ? (localReason ?? '') : reason;
    const detail = `Ventrilo Browser: disconnected (${String(code)}: ${closeReason}).`;
    if (![1001, 1005, 1006, 1011, 1012, 1013, 1014, 4000].includes(code))
      stopped ??= 'manual';
    const retry =
      stopped === undefined
        ? retryAfter(recovered ? 0 : attempts, Date.now())
        : ({ state: 'stopped', reason: stopped } as const);
    showStatus(detail);
    recordConnectionEvent(identity, attempts, 'close', {
      code,
      localReason,
      peerReason: reason,
      lastPongAgeMs:
        lastPongAt === undefined
          ? null
          : Math.round(performance.now() - lastPongAt),
    });
    void updateConnection(async () => {
      // A durable stop can prevent the handshake that would detect deletion.
      // Complete local erasure first, leaving any interruption resumable.
      if (deletedAccount !== undefined)
        await eraseDisconnectedAccount(deletedAccount);
      if (revision !== enrollmentRevision) {
        if (pendingEnrollment) void startConnection('enrolled');
        return;
      }
      await recoveryStorage.write(retry);
      if (loopback && confirmedAt !== undefined && stopped === undefined)
        await chrome.storage.session.remove(wakeKey);
      await waitForRecovery(retry, detail);
    });
  }
  socket.addEventListener('close', (event) => {
    finishSocket(event.code, event.reason);
  });
}

async function readBrowserIdentity(): Promise<string> {
  const stored = await storedBrowserIdentity();
  const identity = stored ?? crypto.randomUUID();
  if (stored === undefined)
    await chrome.storage.local.set({ [browserIdentityKey]: identity });
  browserIdentity = identity;
  return identity;
}
function loadBrowserIdentity(): Promise<string> {
  browserIdentityLoading ??= readBrowserIdentity();
  return browserIdentityLoading;
}
async function ensureConnectionWatchdog(): Promise<void> {
  if ((await chrome.alarms.get(browserWatchdogAlarm)) !== undefined) return;
  await chrome.alarms.create(browserWatchdogAlarm, {
    periodInMinutes: 0.5,
    persistAcrossSessions: false,
  });
}

async function localServerHealth(): Promise<Response | undefined> {
  try {
    return await fetch(`${serverOrigin}/health`, {
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(1_000),
    });
  } catch {
    return undefined;
  }
}

async function probeLocalServer(): Promise<
  'offline' | 'same' | { started: string }
> {
  const response = await localServerHealth();
  if (
    !response?.ok ||
    !matchesLocalServer(
      await response.json().catch(() => null),
      chrome.runtime.id,
    )
  )
    return 'offline';
  // This public hint only schedules a background attempt. The session, grant
  // and socket handshake still have to pass their normal checks.
  const started = response.headers.get('X-Ventrilo-Started-At');
  if (started === null || !/^\d{13}$/u.test(started)) return 'same';
  if (
    (await chrome.storage.local.get(localServerKey))[localServerKey] === started
  )
    return 'same';
  return { started };
}

const recoveryStorage = {
  ...(loopback ? { probeLocalServer } : {}),
  async read(): Promise<unknown> {
    const updateRequired = (await chrome.storage.session.get(recoveryKey))[
      recoveryKey
    ];
    if (updateRequired !== undefined) return updateRequired;
    return (await chrome.storage.local.get(recoveryKey))[recoveryKey];
  },
  async write(recovery: BrowserRecovery, localStart?: string): Promise<void> {
    if (recovery.state === 'update-required') {
      // Chrome clears this stop on reload or update. Keep the usual boot state
      // readable by a matching build installed over this one.
      await chrome.storage.session.set({ [recoveryKey]: recovery });
      await chrome.storage.local.set({ [recoveryKey]: healthyConnection });
      return;
    }
    if (recovery.state === 'enabled') await ensureConnectionWatchdog();
    await chrome.storage.session.remove(recoveryKey);
    await chrome.storage.local.set({
      [recoveryKey]: recovery,
      ...(localStart === undefined ? {} : { [localServerKey]: localStart }),
    });
  },
  hasEnabledAccount: () => hasEnabledAccount(accountStorage),
};

function updateConnection<T>(work: () => Promise<T>): Promise<T> {
  const result = connectionWork.then(work);
  connectionWork = result.then(
    () => undefined,
    (cause: unknown) => {
      console.error(new Error('Browser connection update failed.', { cause }));
      const message = errorMessage(cause);
      const title = hasConfirmedConnection()
        ? `Ventrilo Browser: connected. ${message}`
        : `Ventrilo Browser: ${message} Click the Ventrilo toolbar icon to reconnect.`;
      showStatus(title);
    },
  );
  return result;
}

// Cover a client launching just after Chrome starts or the last client quits.
// Once this short burst ends, only the existing alarm checks for a new server.
async function scheduleRecovery(remaining: number): Promise<void> {
  await ensureConnectionWatchdog();
  if (loopback) {
    const saved: unknown = (await chrome.storage.session.get(wakeKey))[wakeKey];
    const until = typeof saved === 'number' ? saved : Date.now() + 10_000;
    if (saved !== until) await chrome.storage.session.set({ [wakeKey]: until });
    // An early check can detect a new launch. The same launch still has to
    // wait for its stored retry deadline before opening a socket.
    if (Date.now() < until) remaining = Math.min(remaining, 1_000);
  }
  if (remaining < 30_000)
    reconnectTimer = setTimeout(startConnection, remaining);
}

async function waitForRecovery(
  recovery: BrowserRecovery | { state: 'waiting-for-server' },
  detail = 'Ventrilo Browser: disconnected.',
): Promise<void> {
  clearTimeout(reconnectTimer);
  if (recovery.state === 'waiting-for-server') {
    showStatus('Ventrilo Browser: waiting for the local server.');
    return scheduleRecovery(30_000);
  }
  if (recovery.state === 'update-required') {
    showStatus(
      `Ventrilo Browser: reload the extension build for browser protocol ${recovery.requiredProtocol} to connect.`,
    );
    await chrome.alarms.clear(browserWatchdogAlarm);
    return;
  }
  if (recovery.state === 'stopped') {
    const message = {
      manual: detail,
      'sign-in-required': 'Ventrilo Browser: not signed in.',
      'connect-required': 'Ventrilo Browser: Connect this browser to continue.',
      'browser-removed': 'Ventrilo Browser: this browser was disconnected.',
      'account-deleted':
        'Ventrilo Browser: your data was deleted and this browser is disconnected.',
      exhausted: `${detail} Automatic reconnect attempts were exhausted.`,
    }[recovery.reason];
    showStatus(
      `${message} Click the Ventrilo toolbar icon to ${requiresBrowserConnect(recovery.reason) ? 'sign in and connect' : 'reconnect'}.`,
    );
    if (
      loopback &&
      recovery.reason === 'exhausted' &&
      (await recoveryStorage.hasEnabledAccount())
    )
      return scheduleRecovery(30_000);
    await chrome.alarms.clear(browserWatchdogAlarm);
    return;
  }
  const remaining = Math.max(0, recovery.retryAt - Date.now());
  showStatus(
    `${detail} Next reconnect attempt (${String(recovery.attempts + 1)}/${String(retryLimit)}) due in ${String(Math.ceil(remaining / 1_000))}s.`,
  );
  await scheduleRecovery(remaining);
}

async function openConnect(): Promise<void> {
  await chrome.tabs.create({
    url: `${serverOrigin}${browserConnectPath}`,
    active: true,
  });
}

type ConnectionPrompt = 'connect-required' | 'update-required' | 'failed';
function startConnection(
  trigger: ConnectionTrigger = 'background',
): Promise<ConnectionPrompt | undefined> {
  if (trigger !== 'enrolled' && (connection !== undefined || pendingEnrollment))
    return Promise.resolve(undefined);
  return updateConnection(async (): Promise<ConnectionPrompt | undefined> => {
    if (trigger === 'enrolled') {
      if (!pendingEnrollment) return;
      if (connection !== undefined) {
        if (connection.readyState < WebSocket.CLOSING)
          connection.close(1000, 'Browser connection updated.');
        observeSocketClose?.();
        return;
      }
      pendingEnrollment = false;
    } else if (connection !== undefined || pendingEnrollment) return;
    const revision = enrollmentRevision;
    await accountWork;
    clearTimeout(reconnectTimer);
    const attempt = await reserveConnection(
      recoveryStorage,
      trigger,
      Date.now(),
    );
    if (revision !== enrollmentRevision) return;
    if (attempt.state !== 'attempt') {
      await waitForRecovery(attempt);
      if (
        attempt.state === 'stopped' &&
        requiresBrowserConnect(attempt.reason)
      ) {
        if (trigger === 'toolbar') await openConnect();
        return 'connect-required';
      }
      return attempt.state === 'update-required'
        ? 'update-required'
        : undefined;
    }
    const { attempts } = attempt;
    const identity = await loadBrowserIdentity();
    let stopped: Exclude<BrowserRecovery, { state: 'enabled' }> | undefined;
    try {
      // The Worker uses the Ventrilo session for this Chrome profile.
      const status = new URL(browserListPath, serverOrigin);
      status.searchParams.set('browser', identity);
      status.searchParams.set('protocol', browserProtocol);
      status.searchParams.set(
        'extension_version',
        chrome.runtime.getManifest().version,
      );
      const email =
        loopback && trigger === 'background'
          ? undefined
          : await readChromeProfileEmail();
      if (revision !== enrollmentRevision) return;
      const session = await fetch(status.href, {
        method: 'POST',
        credentials: 'include',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
        ...(email === undefined
          ? {}
          : {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ email }),
            }),
      });
      if (revision !== enrollmentRevision) return;
      if (session.status === 401 || session.status === 403) {
        clearBrowserUninstallUrl();
        stopped = {
          state: 'stopped',
          reason:
            session.status === 401 ? 'sign-in-required' : 'connect-required',
        };
      } else if (!session.ok) {
        const rejection =
          session.status === 409
            ? browserProtocolRejectionSchema.safeParse(await session.json())
            : undefined;
        if (rejection?.success !== true)
          throw new Error(
            `Ventrilo sign-in could not be checked (HTTP ${String(session.status)}).`,
          );
        stopped = {
          state: 'update-required',
          requiredProtocol: rejection.data.requiredProtocol,
        };
      } else {
        recordConnectionEvent(identity, attempts, 'attempt');
        const platform = await chrome.runtime.getPlatformInfo().then(
          ({ os }) => browserPlatformSchema.safeParse(os).data,
          () => undefined,
        );
        if (revision !== enrollmentRevision) return;
        connectSocket(trigger !== 'background', attempts, platform);
      }
    } catch (cause) {
      if (revision !== enrollmentRevision) return;
      connection = undefined;
      recordConnectionEvent(identity, attempts, 'failed');
      console.warn(
        new Error('Could not open a browser connection.', { cause }),
      );
      const retry = retryAfter(attempts, Date.now());
      await recoveryStorage.write(retry);
      await waitForRecovery(retry);
      if (trigger === 'monitor') return 'failed';
    }
    if (stopped !== undefined) {
      if (revision !== enrollmentRevision) return;
      await recoveryStorage.write(stopped);
      await waitForRecovery(stopped);
      if (stopped.state === 'stopped') {
        if (trigger === 'toolbar') await openConnect();
        return 'connect-required';
      }
      if (trigger === 'monitor') return 'update-required';
    }
    if (trigger === 'toolbar') await openMonitor();
    return undefined;
  });
}

chrome.runtime.onStartup.addListener(() => {
  void startConnection();
});

async function focusChromeTab(target: chrome.tabs.Tab): Promise<void> {
  if (target.id === undefined) throw new Error('The tab has no identity.');
  const activated = await chrome.tabs.update(target.id, { active: true });
  const windowId = activated?.windowId ?? target.windowId;
  const window = await chrome.windows.get(windowId);
  await chrome.windows.update(
    windowId,
    window.state === 'minimized'
      ? { focused: true, state: 'normal' }
      : { focused: true },
  );
}

function focusBrowserTab(
  request: Extract<BrowserPageRequest, { type: 'focus-tab' }>,
  sender: chrome.runtime.MessageSender,
): Promise<FocusTabResult> {
  const token = producerToken;
  const attempt = ++focusRequestSequence;
  return executeFocusTab(request, {
    isConnectionCurrent: () =>
      token !== undefined &&
      token === producerToken &&
      request.browser === browserIdentity &&
      request.generation === accountGeneration &&
      hasConfirmedConnection(),
    isMonitorDocument: () => currentMonitorDocument(sender, serverOrigin),
    isCurrentAttempt: () => attempt === focusRequestSequence,
    hasControlledTab,
    isTabEligible: (tab) => isEligibleControlledTab(tab, excludedPage),
    getTab: (tabId) => chrome.tabs.get(tabId),
    activateTab: (tabId) => chrome.tabs.update(tabId, { active: true }),
    getWindow: (windowId) => chrome.windows.get(windowId),
    focusWindow: (windowId, restore) =>
      chrome.windows.update(
        windowId,
        restore ? { focused: true, state: 'normal' } : { focused: true },
      ),
  });
}

async function openMonitor(): Promise<void> {
  const tabs = await chrome.tabs.query({});
  const existing = tabs.find(
    (tab) => isMonitorUrl(tab.url, serverOrigin) && !tab.incognito,
  );
  if (existing === undefined) {
    await chrome.tabs.create({ url: `${serverOrigin}/monitor/`, active: true });
    return;
  }
  await focusChromeTab(existing);
}

async function watchAppConnection(
  request: Extract<BrowserPageRequest, { type: 'watch-app-connection' }>,
  sender: chrome.runtime.MessageSender,
): Promise<void> {
  if (!(await currentAuthorizeDocument(sender, serverOrigin)))
    throw new Error('The authorization page has changed.');
  const approvalWindow = sender.tab?.windowId;
  const waiting = new URL(appConnectionPath, serverOrigin);
  waiting.searchParams.set('attempt', request.attempt);
  waiting.searchParams.set(monitorAccountStampQuery, request.accountStamp);
  const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
  const normal = windows.filter(({ incognito }) => !incognito);
  // Many OAuth clients close their popup as soon as they receive the callback.
  const first = normal[0];
  if (first === undefined) {
    await chrome.windows.create({ url: waiting.href, focused: false });
    return;
  }
  const preferred =
    normal.find(({ id }) => id === approvalWindow) ??
    (await chrome.windows.getLastFocused({ windowTypes: ['normal'] }));
  const windowId = (preferred.incognito ? first : preferred).id;
  if (windowId === undefined) {
    await chrome.windows.create({ url: waiting.href, focused: false });
    return;
  }
  await chrome.tabs.create({ url: waiting.href, active: false, windowId });
}

async function enrollBrowser(
  request: Extract<
    BrowserPageRequest,
    { type: 'connect-browser' | 'connect-browser-session' }
  >,
  sender: chrome.runtime.MessageSender,
) {
  if (enrolling)
    return browserConnectResultSchema.parse({ status: 'conflict' });
  enrolling = true;
  try {
    await accountWork;
    const browser = await loadBrowserIdentity();
    if (!(await currentConnectDocument(sender, serverOrigin)))
      return browserConnectResultSchema.parse({ status: 'failed' });
    const response = await fetch(`${serverOrigin}${browserEnrollmentPath}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        request.type === 'connect-browser'
          ? { idToken: request.idToken, browser }
          : { sessionStamp: request.sessionStamp, browser },
      ),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 401)
      return browserConnectResultSchema.parse({ status: 'consent-required' });
    if (response.status === 409)
      return browserConnectResultSchema.parse({ status: 'conflict' });
    if (response.status !== 204)
      return browserConnectResultSchema.parse({ status: 'failed' });
    // Older connection checks and close events cannot consume or override the new grant.
    enrollmentRevision += 1;
    pendingEnrollment = true;
    try {
      await updateConnection(() => recoveryStorage.write(healthyConnection));
    } catch (cause) {
      pendingEnrollment = false;
      throw cause;
    }
    void startConnection('enrolled');
    return browserConnectResultSchema.parse({ status: 'authorized' });
  } finally {
    enrolling = false;
  }
}

async function availableDeviceStorage(): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // For an unlimitedStorage origin Chrome reports disk availability in the
    // profile's volume as the difference between estimated quota and usage.
    const { quota, usage } = await Promise.race([
      navigator.storage.estimate(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Free disk space could not be checked in time.'));
        }, 2_000);
      }),
    ]);
    if (
      quota === undefined ||
      usage === undefined ||
      !Number.isSafeInteger(quota) ||
      !Number.isSafeInteger(usage) ||
      quota < 0 ||
      usage < 0
    )
      throw new Error('Chrome could not report free disk space.');
    return Math.max(0, quota - usage);
  } finally {
    clearTimeout(timer);
  }
}

async function manageBrowserFiles(
  request: Extract<BrowserPageRequest, { type: 'browser-files' }>,
  sender: chrome.runtime.MessageSender,
): Promise<BrowserFilesResult> {
  const token = producerToken;
  const owner = accountOwner;
  if (
    token === undefined ||
    owner === undefined ||
    request.generation !== accountGeneration ||
    !hasConfirmedConnection() ||
    !(await currentMonitorDocument(sender, serverOrigin)) ||
    token !== producerToken
  )
    return { status: 'unavailable' };
  if (request.action !== 'clear') {
    if (request.action === 'set-limit') {
      const available = await availableDeviceStorage();
      if (
        !(await currentMonitorDocument(sender, serverOrigin)) ||
        token !== producerToken ||
        !hasConfirmedConnection()
      )
        return { status: 'unavailable' };
      if (request.limit_bytes > available)
        return { status: 'insufficient-space' };
    }
    const usage =
      request.action === 'set-limit'
        ? await setLocalStorageLimit(owner, request.limit_bytes)
        : await summarizeLocalFiles(owner);
    return token === producerToken
      ? { status: 'ready', ...usage }
      : { status: 'unavailable' };
  }
  if (clearingFileOwner !== undefined)
    throw new Error('Files on this browser are already being cleared.');
  // Fence new saves and wait for existing IndexedDB writes. The Worker
  // retires pending receipts before the same profile drops its bytes.
  clearingFileOwner = owner;
  try {
    await Promise.allSettled([...storing]);
    if (
      !(await currentMonitorDocument(sender, serverOrigin)) ||
      token !== producerToken ||
      !hasConfirmedConnection()
    )
      return { status: 'unavailable' };
    const response = await fetch(`${serverOrigin}${clearBrowserFilesPath}`, {
      method: 'POST',
      credentials: 'include',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'X-Ventrilo-Connection': token,
      },
      body: '{}',
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok)
      throw new Error(
        `The account did not confirm removal of this browser’s file records (HTTP ${String(response.status)}).`,
      );
    const acknowledgement: unknown = await response.json();
    monitorAcknowledgementSchema.parse(acknowledgement);
    await clearLocalFiles(owner);
    const usage = await summarizeLocalFiles(owner);
    return token === producerToken
      ? { status: 'ready', ...usage }
      : { status: 'unavailable' };
  } finally {
    // Queued captures from before or during the clear cannot start saving later.
    if (accountOwner === owner) fileWriteRevision++;
    clearingFileOwner = undefined;
  }
}

async function readLegacyExclusionsForMonitor(
  generation: string,
  sender: chrome.runtime.MessageSender,
): Promise<ReturnType<typeof readLegacyPageExclusions>> {
  if (!(await currentMonitorDocument(sender, serverOrigin))) return null;
  return readLegacyPageExclusions(generation);
}

async function finishLegacyExclusionsForMonitor(
  generation: string,
  sender: chrome.runtime.MessageSender,
): Promise<boolean> {
  if (!(await currentMonitorDocument(sender, serverOrigin))) return false;
  let finished = false;
  await updateAccount(async () => {
    const current = await currentMonitorDocument(sender, serverOrigin).catch(
      () => false,
    );
    if (!current) return;
    finished = await finishLegacyPageExclusions(generation);
  });
  return finished;
}

chrome.runtime.onMessageExternal.addListener(
  (message: unknown, sender, sendResponse): boolean => {
    const request = readBrowserPageRequest(message, sender, serverOrigin);
    if (request === null) {
      const localCliReq = readLocalCliPageRequest(
        message,
        sender,
        serverOrigin,
      );
      if (localCliReq === null) return false;
      void localCli
        .handleExternalRequest(localCliReq, sender)
        .then(sendResponse, (cause: unknown) => {
          console.warn(new Error('Local CLI page request failed.', { cause }));
          sendResponse({
            status: 'failed',
            error: errorMessage(cause),
          });
        });
      return true;
    }
    switch (request.type) {
      // Presence reveals no account data and needs neither consent nor a socket.
      case 'extension-installed':
        sendResponse({ installed: true });
        return false;
      case 'reconnect-browser':
        void (async () => {
          if (request.action === 'check')
            return canReconnectBrowser(recoveryStorage);
          if (!(await currentMonitorDocument(sender, serverOrigin)))
            return 'failed';
          await updateAccount(() => resumeAccountCleanup(accountStorage));
          return (await startConnection('monitor')) ?? 'requested';
        })().then(sendResponse, () => {
          sendResponse('failed');
        });
        return true;
      case 'browser-files':
        void manageBrowserFiles(request, sender)
          .then(sendResponse)
          .catch((cause: unknown) => {
            console.error(
              new Error('Could not manage files on this browser.', { cause }),
            );
            sendResponse({ status: 'failed' });
          });
        return true;
      case 'read-legacy-exclusions':
        void readLegacyExclusionsForMonitor(request.generation, sender)
          .then(sendResponse)
          .catch((cause: unknown) => {
            console.warn(
              new Error('Could not read legacy page exclusions.', { cause }),
            );
            sendResponse(null);
          });
        return true;
      case 'finish-legacy-exclusions':
        void finishLegacyExclusionsForMonitor(request.generation, sender)
          .then(sendResponse)
          .catch((cause: unknown) => {
            console.warn(
              new Error('Could not finish legacy page exclusions.', { cause }),
            );
            sendResponse(false);
          });
        return true;
      case 'connect-browser':
      case 'connect-browser-session':
        void enrollBrowser(request, sender)
          .then(sendResponse)
          .catch((cause: unknown) => {
            console.warn(
              new Error('Browser Connect did not finish.', { cause }),
            );
            sendResponse(
              browserConnectResultSchema.parse({ status: 'failed' }),
            );
          });
        return true;
      case 'watch-app-connection':
        void watchAppConnection(request, sender)
          .then(() => {
            sendResponse({ started: true });
          })
          .catch((cause: unknown) => {
            console.error(
              new Error('Could not wait for the AI app connection.', { cause }),
            );
            sendResponse();
          });
        return true;
      case 'monitor-capabilities':
        void (async () => {
          if (
            !hasOpenConnection() ||
            !(await currentMonitorDocument(sender, serverOrigin)) ||
            !hasOpenConnection()
          ) {
            sendResponse();
            return;
          }
          const browser = await storedBrowserIdentity();
          sendResponse(
            browser === undefined
              ? undefined
              : monitorCapabilitiesResultSchema.parse({
                  browser,
                  focusTab: true,
                }),
          );
        })().catch((cause: unknown) => {
          console.warn(
            new Error('Could not report local Monitor capabilities.', {
              cause,
            }),
          );
          sendResponse();
        });
        return true;
      case 'focus-tab':
        void focusBrowserTab(request, sender)
          .then((result) => {
            sendResponse(focusTabResultSchema.parse(result));
          })
          .catch((cause: unknown) => {
            console.error(
              new Error('Could not focus the requested tab.', { cause }),
            );
            sendResponse(focusTabResultSchema.parse({ status: 'failed' }));
          });
        return true;
      case 'open-monitor':
        void currentAppConnectionDocument(sender, serverOrigin)
          .then(async (current) => {
            if (!current || sender.tab === undefined)
              throw new Error('The app connection page has changed.');
            await focusChromeTab(sender.tab);
            sendResponse({ opened: true });
          })
          .catch((cause: unknown) => {
            console.error(
              new Error('Could not finish opening Monitor.', { cause }),
            );
            sendResponse();
          });
        return true;
      case 'identify-browser':
        void (async () => {
          const browser =
            connection?.readyState === WebSocket.OPEN ||
            (sender.url && new URL(sender.url).pathname === '/setup')
              ? await storedBrowserIdentity()
              : undefined;
          sendResponse(browser === undefined ? undefined : { browser });
        })().catch((cause: unknown) => {
          console.warn(
            new Error('Could not confirm the browser identity.', { cause }),
          );
          sendResponse();
        });
        return true;
    }
  },
);

// Return to the hosted page the install came from, or open Connect.
async function openSetup(): Promise<void> {
  const landing = installLanding(
    await chrome.tabs.query({ url: `${serverOrigin}/*` }),
    serverOrigin,
  );
  if (landing.kind === 'open') {
    await chrome.tabs.create({ url: landing.url, active: true });
    return;
  }
  await chrome.tabs.update(landing.tab, {
    active: true,
    ...(landing.url === null ? {} : { url: landing.url }),
  });
  if (landing.url === null) await chrome.tabs.reload(landing.tab);
  await chrome.windows.update(landing.window, { focused: true });
}
chrome.action.onClicked.addListener((tab) => {
  void updateAccount(() => resumeAccountCleanup(accountStorage))
    .then(async () => {
      if (tab.id !== undefined && (await resumePrivateEntry(tab.id))) return;
      if (connection === undefined) void startConnection('toolbar');
      else await openMonitor();
    })
    .catch((cause: unknown) => {
      console.error(
        new Error('The toolbar action could not open its page.', { cause }),
      );
      showStatus(
        `Ventrilo Browser: the page could not be opened. ${errorMessage(cause)}`,
      );
    });
});
chrome.tabs.onRemoved.addListener((tab) => {
  cloudOverlayTabs.delete(tab);
  localCli.forgetTab(tab);
  forgetLiveTabOverlay(tab);
  void clearPrivateEntry(tab).catch(() => {
    console.warn('Chrome could not clear a closed tab’s private-entry marker.');
  });
});
async function shouldOpenLoopbackSetupOnInstall(): Promise<boolean> {
  if (!loopback) return true;
  const response = await localServerHealth();
  return response?.ok === true || response?.status === 503;
}

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason !== 'install') return;
  void shouldOpenLoopbackSetupOnInstall()
    .then((shouldOpen) => (shouldOpen ? openSetup() : undefined))
    .catch((cause: unknown) => {
      console.error(new Error('Could not open Ventrilo setup.', { cause }));
    });
});
let offlineExclusionsHydration: Promise<void> | undefined;

function ensureOfflineExclusionsLoaded(): Promise<void> {
  if (offlineExclusionsHydration !== undefined)
    return offlineExclusionsHydration;
  const work = (async () => {
    await Promise.all([
      loadLegacyPageExclusions(() => soleKnownAccount(accountStorage)),
      loadCachedPageExclusions(),
    ]);
  })();
  offlineExclusionsHydration = work.catch((cause: unknown) => {
    offlineExclusionsHydration = undefined;
    throw cause;
  });
  return offlineExclusionsHydration;
}

async function executeNativeAction(
  action: NativeAction,
  portSignal: AbortSignal,
): Promise<unknown> {
  if (action.type === 'status') {
    const sessionSignal = localCli.activeAbortSignal();
    await ensureOfflineExclusionsLoaded();
    const stopped =
      sessionSignal.aborted ||
      (await localCli.isStopped()) ||
      sessionSignal.aborted;
    return {
      extensionId: chrome.runtime.id,
      extensionVersion: chrome.runtime.getManifest().version,
      cloudConnected: connection?.readyState === WebSocket.OPEN,
      stopped,
    };
  }
  const signal = await localCli.admitAction(portSignal);
  const overlay: LiveOverlayAdmission = {
    thread: nativeOverlayThread,
    label: describeActivity(action.type),
    stillActive: () => !signal.aborted && nativeBridgeConnected,
  };
  const admitNativeTab = (tab: number): void => {
    cloudOverlayTabs.delete(tab);
    localCli.trackTab(tab);
  };
  const openTab = (target: Parameters<typeof openLink>[0]) =>
    openLink(
      target,
      (tab) => {
        loadMediaWhileHidden(tab);
        if (overlay.stillActive?.() !== false) {
          admitNativeTab(tab);
          void watchOpenedTabOverlay(
            tab,
            describeActivity('open_link'),
            nativeOverlayThread,
          );
        }
      },
      signal,
    );
  switch (action.type) {
    case 'tabs':
      return { tabs: await listVisibleTabs({ includeState: true, signal }) };
    case 'see_page':
      return seePage(
        {
          tab: action.tab,
          ...(action.mode === undefined ? {} : { mode: action.mode }),
        },
        signal,
        admitNativeTab,
        overlay,
      );
    case 'reload_tab':
      return reloadTab({ tab: action.tab }, signal, admitNativeTab, overlay);
    case 'close_tabs':
      for (const tab of action.tabs) {
        cloudOverlayTabs.delete(tab);
        localCli.forgetTab(tab);
        void clearLiveTabOverlay(tab);
      }
      return closeTabs({ tabs: action.tabs }, signal);
    case 'find_text':
      return findText(
        { tab: action.tab, query: action.query },
        signal,
        admitNativeTab,
        overlay,
      );
    case 'click':
      return click(
        { view: action.view, x: action.x, y: action.y },
        openTab,
        signal,
        admitNativeTab,
        overlay,
      );
    case 'scroll':
      return scroll(
        {
          view: action.view,
          x: action.x,
          y: action.y,
          direction: action.direction,
        },
        signal,
        admitNativeTab,
        overlay,
      );
    case 'open_link': {
      const { tab, url, link_ref: linkRef } = action;
      if (linkRef !== undefined && tab !== undefined)
        return { tab: await openObservedLink(tab, linkRef, openTab, signal) };
      if (linkRef !== undefined)
        throw new Error('An opener tab ID is required with link_ref.');
      if (url === undefined)
        throw new Error(
          'A destination or protected link reference is required.',
        );
      return {
        tab: await openTab(tab === undefined ? { url } : { tab, url }),
      };
    }
    case 'navigate_tab':
      return navigateTab(
        { tab: action.tab, url: action.url },
        signal,
        excludedPage(action.url) ? undefined : admitNativeTab,
        overlay,
      );
    case 'write':
      return write(
        { view: action.view, x: action.x, y: action.y, text: action.text },
        signal,
        admitNativeTab,
        overlay,
      );
    case 'write_fields':
      return writeFields(
        { view: action.view, fields: action.fields },
        signal,
        admitNativeTab,
        overlay,
      );
    case 'click_points':
      return clickPoints(
        { view: action.view, points: action.points },
        openTab,
        signal,
        admitNativeTab,
        overlay,
      );
    case 'click_sequence':
      return clickSequence(
        { view: action.view, targets: action.targets },
        openTab,
        signal,
        admitNativeTab,
        overlay,
      );
    case 'press_key':
      return pressKey(
        { view: action.view, x: action.x, y: action.y, key: action.key },
        signal,
        admitNativeTab,
        overlay,
      );
    case 'run_steps':
      return runSteps(
        { view: action.view, steps: action.steps },
        openTab,
        signal,
        admitNativeTab,
        overlay,
      );
  }
}

const nativeBridge = startNativeBridge({
  autoStart: false,
  execute: executeNativeAction,
  resolveTab: resolveMonitorTab,
  beginObservationCheck: beginObservationPrivacyCheck,
  onConnectedChange: (connected) => {
    nativeBridgeConnected = connected;
    setNativeExclusionsActive(connected);
    if (!connected) {
      void localCli.clearNativeOverlays().catch((cause: unknown) => {
        console.warn(
          new Error('Could not clear Local CLI live tab overlays.', { cause }),
        );
      });
    }
    if (!hasConfirmedConnection()) {
      showStatus(
        connected
          ? 'Ventrilo Browser: connected via local Native Messaging.'
          : 'Connect this browser to continue. Click the Ventrilo toolbar icon to sign in and connect.',
      );
    }
  },
});

const localCli = createLocalCliController({
  serverOrigin,
  bridge: () => nativeBridge,
  ensureOfflineExclusionsLoaded,
  clearLiveTabOverlay,
  focusTab: focusChromeTab,
});

function syncLocalCliPermissionInBackground(): void {
  void localCli.syncPermission().catch((cause: unknown) => {
    console.warn(
      new Error('Could not sync Local CLI permission state.', { cause }),
    );
  });
}

chrome.runtime.onMessage.addListener(
  (message: unknown, sender, sendResponse): boolean => {
    const response = localCli.handleInternalMessage(message, sender);
    if (response === null) return false;
    void response.then(sendResponse, () => {
      sendResponse(null);
    });
    return true;
  },
);

chrome.permissions.onAdded.addListener((added) => {
  if (added.permissions?.includes('nativeMessaging') === true) {
    syncLocalCliPermissionInBackground();
  }
});
chrome.permissions.onRemoved.addListener((removed) => {
  if (removed.permissions?.includes('nativeMessaging') === true) {
    syncLocalCliPermissionInBackground();
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === fileSweepAlarm) sweepFiles();
  if (alarm.name === nativeWatchdogAlarm) syncLocalCliPermissionInBackground();
  if (alarm.name === browserWatchdogAlarm) {
    observeSocketClose?.();
    void startConnection();
  }
});
void chrome.alarms
  .get(fileSweepAlarm)
  .then(async (alarm) => {
    if (alarm === undefined)
      await chrome.alarms.create(fileSweepAlarm, { periodInMinutes: 15 });
  })
  .catch((cause: unknown) => {
    console.error(
      new Error('The local file retention schedule was not set.', { cause }),
    );
  });
sweepFiles();
initializeContentLifecycle();
initializeAgentTabGroups();
tabResidency.initialize();
void initializeSnapshotResources(loopback ? serverOrigin : undefined);
initializeBackgroundMedia();
initializeLiveTabOverlay({ onStopTask: stopTaskFromBrowser });
void ensureOfflineExclusionsLoaded().catch((cause: unknown) => {
  console.warn(
    new Error('Offline page exclusions could not be loaded.', { cause }),
  );
});
void localCli.syncPermission().catch((cause: unknown) => {
  console.warn(
    new Error('Could not check Local CLI permission state.', { cause }),
  );
});
showStatus('Ventrilo Browser: checking connection.');
void startConnection();
