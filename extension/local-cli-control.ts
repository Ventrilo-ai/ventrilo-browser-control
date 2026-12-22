/**
 * Local CLI opt-in permission lifecycle, session stop latch, tab-scoped Mode 1a
 * live-overlay tracking, and `/local-cli` external/internal message handling.
 */
import { z } from 'zod';

import {
  localCliInternalMessageSchema,
  localCliPath,
  type LocalCliActionOutcome,
  type LocalCliPageRequest,
  type LocalCliStatus,
} from '../src/sign-in/local-cli-contracts.ts';
import { currentLocalCliDocument } from './browser-installation.ts';
import type { NativeBridgeController } from './native-bridge.ts';
import { setNativeExclusionsActive } from './page-privacy.ts';

export const nativeWatchdogAlarm = 'ventrilo-native-bridge-watchdog';
// Reserved 32-hex thread ID for Mode 1a local CLI sessions; survives MV3 worker restarts.
export const nativeOverlayThread = '00000000000000000000000000000001';
export const nativeStoppedKey = 'ventrilo-native-stopped-v1';
export const nativeOverlayTabsKey = 'ventrilo-native-overlay-tabs-v1';
export const cloudOverlayTabsKey = 'ventrilo-cloud-overlay-tabs-v1';
export const nativeConnectReloadKey = 'ventrilo-native-connect-reload-v1';

const overlayTabsBudget = 256;
const nativeConnectReloadCooldownMs = 30_000;
const nativeConnectReloadDelayMs = 75;

const nativeStoppedSchema = z.union([
  z.boolean(),
  z.object({ stopped: z.boolean() }),
]);

const nativeConnectReloadSchema = z.object({
  at: z.number().int().nonnegative(),
  reopenExtensionPage: z.boolean().optional(),
});

function storageLocalArea(): chrome.storage.StorageArea | undefined {
  const storage: unknown = chrome.storage;
  if (typeof storage !== 'object' || storage === null) return undefined;
  const local: unknown = Reflect.get(storage, 'local');
  if (typeof local !== 'object' || local === null) return undefined;
  if (
    typeof Reflect.get(local, 'get') !== 'function' ||
    typeof Reflect.get(local, 'set') !== 'function' ||
    typeof Reflect.get(local, 'remove') !== 'function'
  ) {
    return undefined;
  }
  return chrome.storage.local;
}

const sessionTabSetSchema = z.object({
  tabs: z.array(z.unknown()),
});

/** Restart-safe tab-ID set backed by `chrome.storage.session` with tolerant parsing. */
export interface SessionTabSet {
  readonly add: (tab: number) => void;
  readonly delete: (tab: number) => void;
  readonly clear: () => Promise<void>;
  readonly drain: () => Promise<readonly number[]>;
}

/**
 * Persist controlled-tab ownership across MV3 service-worker restarts in
 * `chrome.storage.session` (cleared automatically by Chrome on browser restart
 * or extension reload so recycled tab IDs are never carried across sessions).
 */
export function createSessionTabSet(storageKey: string): SessionTabSet {
  const tabs = new Set<number>();
  let hydrated = false;
  let work: Promise<void> = Promise.resolve();

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = work.then(operation, operation);
    work = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function readStoredTabs(): Promise<readonly number[]> {
    try {
      const raw: unknown = (await chrome.storage.session.get(storageKey))[
        storageKey
      ];
      if (raw === undefined) return [];
      const parsed = sessionTabSetSchema.safeParse(raw);
      if (!parsed.success) {
        console.warn(
          `Session tab set "${storageKey}" could not be parsed; ignoring.`,
        );
        return [];
      }
      const valid: number[] = [];
      for (const item of parsed.data.tabs) {
        if (typeof item === 'number' && Number.isInteger(item) && item >= 0) {
          valid.push(item);
        }
      }
      return valid.slice(-overlayTabsBudget);
    } catch (cause: unknown) {
      console.warn(
        new Error(`Could not read session tab set "${storageKey}".`, { cause }),
      );
      return [];
    }
  }

  async function ensureHydrated(): Promise<void> {
    if (hydrated) return;
    const stored = await readStoredTabs();
    hydrated = true;
    for (const tab of stored) {
      tabs.add(tab);
    }
  }

  async function persistCurrent(): Promise<void> {
    while (tabs.size > overlayTabsBudget) {
      const oldest = tabs.values().next().value;
      if (oldest === undefined) break;
      tabs.delete(oldest);
    }
    if (tabs.size === 0) {
      await chrome.storage.session.remove(storageKey);
      return;
    }
    await chrome.storage.session.set({ [storageKey]: { tabs: [...tabs] } });
  }

  return {
    add(tab: number): void {
      if (!Number.isInteger(tab) || tab < 0) return;
      void enqueue(async () => {
        await ensureHydrated();
        tabs.delete(tab);
        tabs.add(tab);
        await persistCurrent();
      }).catch((cause: unknown) => {
        console.warn(
          new Error(`Could not persist session tab set "${storageKey}".`, {
            cause,
          }),
        );
      });
    },
    delete(tab: number): void {
      void enqueue(async () => {
        await ensureHydrated();
        if (!tabs.delete(tab)) return;
        await persistCurrent();
      }).catch((cause: unknown) => {
        console.warn(
          new Error(`Could not update session tab set "${storageKey}".`, {
            cause,
          }),
        );
      });
    },
    clear(): Promise<void> {
      return enqueue(async () => {
        tabs.clear();
        await chrome.storage.session.remove(storageKey);
        hydrated = true;
      });
    },
    drain(): Promise<readonly number[]> {
      return enqueue(async () => {
        await ensureHydrated();
        const snapshot = [...tabs];
        tabs.clear();
        await chrome.storage.session
          .remove(storageKey)
          .catch((cause: unknown) => {
            console.warn(
              new Error(`Could not clear session tab set "${storageKey}".`, {
                cause,
              }),
            );
          });
        return snapshot;
      });
    },
  };
}

/** Actionable error message when Mode 1a commands arrive while stopped from Chrome. */
export function formatLocalCliStoppedError(
  serverOrigin: string,
  extensionLocalCliUrl = chrome.runtime.getURL('local-cli.html'),
): string {
  const resumeHint =
    serverOrigin === 'http://127.0.0.1:47821'
      ? `Open ${extensionLocalCliUrl} in Chrome to resume.`
      : `Open ${serverOrigin}${localCliPath} (or ${extensionLocalCliUrl} if offline) in Chrome to resume.`;
  return `Local CLI control was stopped from Chrome. ${resumeHint}`;
}

/** True when `nativeMessaging` is declared as an optional (non-required) permission. */
export function isNativeMessagingOptional(): boolean {
  const manifest = chrome.runtime.getManifest();
  const required = manifest.permissions?.includes('nativeMessaging') === true;
  const optional =
    manifest.optional_permissions?.includes('nativeMessaging') === true;
  return !required && optional;
}

export type LocalCliMessageSender = Pick<
  chrome.runtime.MessageSender,
  'id' | 'origin' | 'url' | 'frameId' | 'documentId' | 'documentLifecycle'
> & {
  readonly tab?: Pick<chrome.tabs.Tab, 'id' | 'incognito' | 'windowId'>;
};

export interface LocalCliControllerDependencies {
  readonly serverOrigin: string;
  readonly bridge: () => NativeBridgeController;
  readonly ensureOfflineExclusionsLoaded: () => Promise<void>;
  readonly clearLiveTabOverlay: (tab: number) => Promise<void>;
  readonly focusTab: (tab: chrome.tabs.Tab) => Promise<void>;
  readonly verifyExternalDocument?: (
    sender: LocalCliMessageSender,
    origin: string,
  ) => Promise<boolean>;
  readonly isConnectNativeAvailable?: () => boolean;
  readonly reloadExtension?: () => void;
  readonly now?: () => number;
  readonly reloadDelayMs?: number;
}

export interface LocalCliController {
  readonly readStatus: () => Promise<LocalCliStatus>;
  readonly syncPermission: () => Promise<void>;
  readonly isStopped: () => Promise<boolean>;
  readonly admitAction: (portSignal: AbortSignal) => Promise<AbortSignal>;
  readonly stopFromBrowser: () => Promise<{
    readonly status: 'stopped';
    readonly threads: readonly string[];
  }>;
  readonly trackTab: (tab: number) => void;
  readonly forgetTab: (tab: number) => void;
  readonly clearNativeOverlays: () => Promise<void>;
  readonly activeAbortSignal: () => AbortSignal;
  readonly handleExternalRequest: (
    request: LocalCliPageRequest,
    sender: LocalCliMessageSender,
  ) => Promise<LocalCliStatus | LocalCliActionOutcome>;
  readonly handleInternalMessage: (
    message: unknown,
    sender: LocalCliMessageSender,
  ) => Promise<LocalCliStatus> | null;
}

export function createLocalCliController(
  deps: LocalCliControllerDependencies,
): LocalCliController {
  let sessionAbort = new AbortController();
  let stopRevision = 0;
  let stopStateWork: Promise<void> = Promise.resolve();
  const controlledTabs = createSessionTabSet(nativeOverlayTabsKey);
  let syncWork: Promise<void> = Promise.resolve();
  let reloadScheduled = false;
  const verifyExternalDocument =
    deps.verifyExternalDocument ?? currentLocalCliDocument;
  const isConnectNativeAvailable =
    deps.isConnectNativeAvailable ??
    (() => typeof chrome.runtime.connectNative === 'function');
  const reloadExtension =
    deps.reloadExtension ??
    (() => {
      chrome.runtime.reload();
    });
  const now = deps.now ?? (() => Date.now());
  const reloadDelayMs = deps.reloadDelayMs ?? nativeConnectReloadDelayMs;

  function enqueueStopState(operation: () => Promise<void>): Promise<void> {
    const next = stopStateWork.then(operation, operation);
    stopStateWork = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function isAborted(signal: AbortSignal): boolean {
    return signal.aborted;
  }

  function hasPermission(): Promise<boolean> {
    return chrome.permissions.contains({ permissions: ['nativeMessaging'] });
  }

  async function isStopped(): Promise<boolean> {
    if (isAborted(sessionAbort.signal)) return true;
    const stored: unknown = (
      await chrome.storage.session.get(nativeStoppedKey)
    )[nativeStoppedKey];
    if (isAborted(sessionAbort.signal)) return true;
    if (stored === undefined) return false;
    const parsed = nativeStoppedSchema.safeParse(stored);
    if (!parsed.success) {
      console.warn(
        'Local CLI stop state in session storage could not be parsed; failing closed as stopped.',
      );
      return true;
    }
    return typeof parsed.data === 'boolean' ? parsed.data : parsed.data.stopped;
  }

  function setStopped(stopped: boolean): Promise<void> {
    const revisionAtCall = stopRevision;
    return enqueueStopState(async () => {
      if (stopped) {
        await chrome.storage.session.set({ [nativeStoppedKey]: true });
        return;
      }
      if (stopRevision !== revisionAtCall) return;
      await chrome.storage.session.remove(nativeStoppedKey);
      if (stopRevision === revisionAtCall && sessionAbort.signal.aborted) {
        sessionAbort = new AbortController();
      }
    });
  }

  async function admitAction(portSignal: AbortSignal): Promise<AbortSignal> {
    // Capture the session abort signal before any async admission work so a
    // concurrent in-tab Stop rejects this admission even if a pending storage
    // read returns the pre-Stop value or a later Resume replaces sessionAbort.
    const sessionSignal = sessionAbort.signal;
    if (isAborted(sessionSignal)) {
      throw new Error(formatLocalCliStoppedError(deps.serverOrigin));
    }
    portSignal.throwIfAborted();
    await deps.ensureOfflineExclusionsLoaded();
    if (
      isAborted(sessionSignal) ||
      (await isStopped()) ||
      isAborted(sessionSignal)
    ) {
      throw new Error(formatLocalCliStoppedError(deps.serverOrigin));
    }
    const signal = AbortSignal.any([portSignal, sessionSignal]);
    signal.throwIfAborted();
    return signal;
  }

  async function clearNativeOverlays(): Promise<void> {
    const tabs = await controlledTabs.drain();
    if (tabs.length === 0) return;
    await Promise.allSettled(tabs.map((tab) => deps.clearLiveTabOverlay(tab)));
  }

  async function openFallbackPage(
    windowId?: number,
    hash = '#enable',
  ): Promise<void> {
    const targetUrl = chrome.runtime.getURL('local-cli.html');
    const existingTabs = await chrome.tabs.query({ url: `${targetUrl}*` });
    const existing = existingTabs.find((tab) => !tab.incognito);
    if (existing !== undefined) {
      await deps.focusTab(existing);
      return;
    }
    await chrome.tabs.create({
      url: `${targetUrl}${hash}`,
      active: true,
      ...(windowId === undefined ? {} : { windowId }),
    });
  }

  async function readStatus(): Promise<LocalCliStatus> {
    const [granted, stopped] = await Promise.all([
      hasPermission(),
      isStopped(),
    ]);
    return {
      installed: true,
      granted,
      optional: isNativeMessagingOptional(),
      connected: granted && deps.bridge().isConnected(),
      stopped: granted && (stopped || sessionAbort.signal.aborted),
      extensionVersion: chrome.runtime.getManifest().version,
    };
  }

  async function readConnectReloadState(): Promise<{
    readonly at: number;
    readonly reopenExtensionPage: boolean;
  } | null> {
    const local = storageLocalArea();
    if (local === undefined) return null;
    try {
      const raw: unknown = (await local.get(nativeConnectReloadKey))[
        nativeConnectReloadKey
      ];
      if (raw === undefined) return null;
      const parsed = nativeConnectReloadSchema.safeParse(raw);
      if (!parsed.success) return null;
      return {
        at: parsed.data.at,
        reopenExtensionPage: parsed.data.reopenExtensionPage === true,
      };
    } catch {
      return null;
    }
  }

  async function clearConnectReloadState(): Promise<void> {
    const local = storageLocalArea();
    if (local === undefined) return;
    await local.remove(nativeConnectReloadKey).catch(() => undefined);
  }

  async function findHostedLocalCliTab(): Promise<chrome.tabs.Tab | undefined> {
    const hostedUrl = `${deps.serverOrigin}${localCliPath}`;
    try {
      const tabs = await chrome.tabs.query({ url: `${hostedUrl}*` });
      return tabs.find(
        (tab) =>
          !tab.incognito &&
          typeof tab.url === 'string' &&
          tab.url.startsWith(hostedUrl),
      );
    } catch {
      return undefined;
    }
  }

  async function recoverMissingConnectNative(): Promise<void> {
    if (reloadScheduled) return;
    const previous = await readConnectReloadState();
    const currentTime = now();
    if (
      previous !== null &&
      currentTime - previous.at < nativeConnectReloadCooldownMs
    ) {
      console.warn(
        'chrome.runtime.connectNative remained unavailable after extension reload; skipping repeat reload.',
      );
      return;
    }
    reloadScheduled = true;
    const hostedTab = await findHostedLocalCliTab();
    const local = storageLocalArea();
    if (local !== undefined) {
      await local
        .set({
          [nativeConnectReloadKey]: {
            at: currentTime,
            reopenExtensionPage: hostedTab === undefined,
          },
        })
        .catch(() => undefined);
    }
    if (hostedTab !== undefined) {
      await deps.focusTab(hostedTab).catch(() => undefined);
    }
    if (reloadDelayMs <= 0) {
      reloadExtension();
      return;
    }
    setTimeout(() => {
      reloadExtension();
    }, reloadDelayMs);
  }

  async function teardownDisabled(): Promise<void> {
    deps.bridge().stop();
    setNativeExclusionsActive(false);
    await clearConnectReloadState();
    await setStopped(false).catch(() => undefined);
    await chrome.alarms.clear(nativeWatchdogAlarm).catch(() => undefined);
    await clearNativeOverlays();
  }

  async function runSyncPermission(): Promise<void> {
    const bridge = deps.bridge();
    if (!(await hasPermission())) {
      await teardownDisabled();
      return;
    }
    await deps.ensureOfflineExclusionsLoaded().catch((cause: unknown) => {
      console.warn(
        new Error('Offline page exclusions could not be loaded.', { cause }),
      );
    });
    if (!(await hasPermission())) {
      await teardownDisabled();
      return;
    }
    // Chrome MV3 does not bind chrome.runtime.connectNative onto an already-running
    // service worker when optional nativeMessaging permission is granted at runtime.
    // Reload the extension once (guarded by chrome.storage.local cooldown) so the
    // restarted worker binds connectNative and connects automatically.
    if (!isConnectNativeAvailable()) {
      setNativeExclusionsActive(false);
      await recoverMissingConnectNative();
      return;
    }
    const previousReload = await readConnectReloadState();
    if (previousReload !== null) {
      await clearConnectReloadState();
    }
    // Start/reconnect the bridge and mirror its connected state into offline
    // exclusions before awaiting chrome.alarms.get() so cold-start in-tab Stop
    // clicks do not race alarm IPC and sync connect failures do not stick active.
    if (!bridge.isEnabled()) bridge.start();
    else bridge.reconnect();
    setNativeExclusionsActive(bridge.isConnected());
    if (
      previousReload !== null &&
      previousReload.reopenExtensionPage &&
      now() - previousReload.at < nativeConnectReloadCooldownMs
    ) {
      void openFallbackPage(undefined, '').catch(() => undefined);
    }

    if ((await chrome.alarms.get(nativeWatchdogAlarm)) === undefined) {
      if (!(await hasPermission())) {
        await teardownDisabled();
        return;
      }
      await chrome.alarms.create(nativeWatchdogAlarm, {
        periodInMinutes: 0.5,
        persistAcrossSessions: false,
      });
    }
    if (!(await hasPermission())) {
      await teardownDisabled();
    }
  }

  function syncPermission(): Promise<void> {
    const next = syncWork.then(runSyncPermission, runSyncPermission);
    syncWork = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function stopFromBrowser(): Promise<{
    readonly status: 'stopped';
    readonly threads: readonly string[];
  }> {
    stopRevision += 1;
    sessionAbort.abort(new Error('Local CLI control was stopped from Chrome.'));
    await setStopped(true);
    await controlledTabs.clear().catch(() => undefined);
    return { status: 'stopped', threads: [nativeOverlayThread] };
  }

  async function handleExternalRequest(
    request: LocalCliPageRequest,
    sender: LocalCliMessageSender,
  ): Promise<LocalCliStatus | LocalCliActionOutcome> {
    if (request.type === 'local-cli-status') return readStatus();
    if (!(await verifyExternalDocument(sender, deps.serverOrigin))) {
      return {
        status: 'failed',
        error: 'The Local CLI page changed before the request could finish.',
      };
    }
    switch (request.type) {
      case 'local-cli-resume': {
        if (!(await hasPermission())) {
          return {
            status: 'failed',
            error: 'Local CLI permission is not enabled.',
          };
        }
        await setStopped(false);
        await syncPermission();
        return { status: 'enabled', connected: deps.bridge().isConnected() };
      }
      case 'local-cli-disable': {
        if (!isNativeMessagingOptional()) return { status: 'required' };
        const removed = await chrome.permissions.remove({
          permissions: ['nativeMessaging'],
        });
        await syncPermission();
        return removed
          ? { status: 'disabled' }
          : {
              status: 'failed',
              error: 'Chrome did not remove the permission.',
            };
      }
      case 'local-cli-enable': {
        if (await hasPermission()) {
          await setStopped(false);
          await syncPermission();
          return { status: 'enabled', connected: deps.bridge().isConnected() };
        }
        // Only chrome.permissions.request() falls back to the extension page when
        // Chrome blocks external-message prompts; post-grant errors surface explicitly.
        let granted: boolean;
        try {
          granted = await chrome.permissions.request({
            permissions: ['nativeMessaging'],
          });
        } catch {
          await openFallbackPage(sender.tab?.windowId);
          return { status: 'opened-extension-page' };
        }
        if (!granted) return { status: 'denied' };
        await setStopped(false);
        await syncPermission();
        return { status: 'enabled', connected: deps.bridge().isConnected() };
      }
    }
  }

  function handleInternalMessage(
    message: unknown,
    sender: LocalCliMessageSender,
  ): Promise<LocalCliStatus> | null {
    if (
      sender.id !== chrome.runtime.id ||
      !sender.url?.startsWith(chrome.runtime.getURL('local-cli.html'))
    ) {
      return null;
    }
    const parsed = localCliInternalMessageSchema.safeParse(message);
    if (!parsed.success) return null;
    if (parsed.data.type === 'local-cli-internal-status') {
      return readStatus();
    }
    const { resume } = parsed.data;
    return (async () => {
      if (resume) await setStopped(false);
      await syncPermission();
      return readStatus();
    })();
  }

  return {
    readStatus,
    syncPermission,
    isStopped,
    admitAction,
    stopFromBrowser,
    trackTab: (tab: number) => {
      controlledTabs.add(tab);
    },
    forgetTab: (tab: number) => {
      controlledTabs.delete(tab);
    },
    clearNativeOverlays,
    activeAbortSignal: () => sessionAbort.signal,
    handleExternalRequest,
    handleInternalMessage,
  };
}

export { localCliPath };
