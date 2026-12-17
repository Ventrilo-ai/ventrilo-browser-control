import { z } from 'zod';
import {
  emptyPageExclusions,
  matchesPageExclusions,
  pageExclusionDomainSchema,
  pageExclusionPageSchema,
  pruneInvalidPageExclusions,
  storedPageExclusionsSchema,
  unwrapExclusionUrl,
  type PageExclusionPolicy,
  type PageExclusions,
} from '../src/monitor/index.ts';

const exclusionsKey = 'ventrilo-page-exclusions';
const legacyOwnerKey = 'ventrilo-page-exclusions-legacy-owner';
const cachedExclusionsKey = 'ventrilo-cached-page-exclusions-v1';

const cachedOwnerSchema = z.object({
  account: z.string().min(1).max(128).nullable().optional(),
});

const cachedExclusionsSchema = z.object({
  exclusions: z.object({
    domains: z.array(z.unknown()).optional(),
    pages: z.array(z.unknown()).optional(),
  }),
  revision: z.int().nonnegative().optional(),
  account: z.string().min(1).max(128).nullable().optional(),
});

let accountControlsOrigin: URL | undefined;
let legacy: {
  readonly rules: PageExclusions;
  readonly owner: string | null;
} | null = null;
let cached: {
  readonly account: string | null;
  readonly revision: number;
  readonly exclusions: PageExclusions;
} | null = null;
let cachedExclusionsWork: Promise<void> = Promise.resolve();
let nativeSessionActive = false;
let nativePolicyRevision = 0;
let nativeSessionPolicy: PageExclusionPolicy | null = null;
let connection: {
  readonly account: string;
  readonly generation: string;
  readonly policy: PageExclusionPolicy;
} | null = null;

function queueCachedExclusions<T>(operation: () => Promise<T>): Promise<T> {
  const result = cachedExclusionsWork.then(operation, operation);
  cachedExclusionsWork = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function parseTolerantCachedExclusions(raw: {
  readonly domains?: readonly unknown[] | undefined;
  readonly pages?: readonly unknown[] | undefined;
}): { readonly exclusions: PageExclusions; readonly dropped: number } {
  const domains = new Set<string>();
  const pages = new Set<string>();
  let dropped = 0;
  for (const item of raw.domains ?? []) {
    const parsed = pageExclusionDomainSchema.safeParse(item);
    if (parsed.success) domains.add(parsed.data);
    else dropped += 1;
  }
  for (const item of raw.pages ?? []) {
    const parsed = pageExclusionPageSchema.safeParse(item);
    if (parsed.success) pages.add(parsed.data);
    else dropped += 1;
  }
  return {
    exclusions: { domains: [...domains], pages: [...pages] },
    dropped,
  };
}

function mergeExclusions(
  left: PageExclusions | null,
  right: PageExclusions | null,
): PageExclusions {
  if (left === null && right === null) return emptyPageExclusions;
  if (left === null) return right ?? emptyPageExclusions;
  if (right === null) return left;
  return {
    domains: [...new Set([...left.domains, ...right.domains])],
    pages: [...new Set([...left.pages, ...right.pages])],
  };
}

function refreshNativeSessionPolicy(): void {
  if (!nativeSessionActive) {
    nativeSessionPolicy = null;
    return;
  }
  nativePolicyRevision += 1;
  nativeSessionPolicy = {
    revision: nativePolicyRevision,
    exclusions: mergeExclusions(
      cached?.exclusions ?? null,
      legacy?.rules ?? null,
    ),
  };
}

/** Bind the Worker origin whose account controls require a human browser session. */
export function protectHostedAccountControls(origin: string): void {
  accountControlsOrigin = new URL(origin);
}

export async function loadLegacyPageExclusions(
  soleKnownAccount: () => Promise<string | null>,
): Promise<void> {
  const stored = await chrome.storage.local.get([
    exclusionsKey,
    legacyOwnerKey,
  ]);
  const rules: unknown = stored[exclusionsKey];
  if (rules === undefined) {
    legacy = null;
    refreshNativeSessionPolicy();
    return;
  }
  const parsed = storedPageExclusionsSchema.parse(rules);
  const priorOwner: unknown = stored[legacyOwnerKey];
  let owner: string | null;
  if (priorOwner !== undefined) {
    owner = z.string().min(1).max(128).nullable().parse(priorOwner);
  } else {
    owner = await soleKnownAccount();
    await chrome.storage.local.set({ [legacyOwnerKey]: owner });
  }
  legacy = { rules: parsed, owner };
  refreshNativeSessionPolicy();
}

/** Persist the latest account-wide page exclusions locally so offline Mode 1a enforces them. */
export function cacheAccountPageExclusions(
  account: string,
  policy: PageExclusionPolicy,
): Promise<void> {
  return queueCachedExclusions(async () => {
    const next = {
      account,
      revision: policy.revision,
      exclusions: policy.exclusions,
    };
    await chrome.storage.local.set({ [cachedExclusionsKey]: next });
    cached = next;
    refreshNativeSessionPolicy();
  });
}

/** Hydrate locally cached account page exclusions for offline Mode 1a enforcement. */
export function loadCachedPageExclusions(): Promise<void> {
  return queueCachedExclusions(async () => {
    const stored = await chrome.storage.local.get(cachedExclusionsKey);
    const raw: unknown = stored[cachedExclusionsKey];
    if (raw === undefined) {
      cached = null;
      refreshNativeSessionPolicy();
      return;
    }
    const parsed = cachedExclusionsSchema.safeParse(raw);
    if (!parsed.success) {
      console.warn('Cached page exclusions could not be parsed; ignoring.');
      cached = null;
      refreshNativeSessionPolicy();
      return;
    }
    const { exclusions, dropped } = parseTolerantCachedExclusions(
      parsed.data.exclusions,
    );
    if (dropped > 0) {
      console.warn(
        `Ignored ${String(dropped)} unrecognized cached page exclusion rule(s).`,
      );
    }
    cached = {
      account: parsed.data.account ?? null,
      revision: parsed.data.revision ?? 0,
      exclusions,
    };
    refreshNativeSessionPolicy();
  });
}

/** Remove locally cached page exclusions (e.g., on account erasure). */
export function clearCachedPageExclusions(account?: string): Promise<void> {
  return queueCachedExclusions(async () => {
    if (account !== undefined) {
      let storedOwner: string | null;
      if (cached !== null) {
        storedOwner = cached.account;
      } else {
        const raw: unknown = (
          await chrome.storage.local.get(cachedExclusionsKey)
        )[cachedExclusionsKey];
        if (raw === undefined) return;
        const parsedOwner = cachedOwnerSchema.safeParse(raw);
        storedOwner = parsedOwner.success
          ? (parsedOwner.data.account ?? null)
          : null;
      }
      if (storedOwner !== null && storedOwner !== account) return;
    }
    await chrome.storage.local.remove(cachedExclusionsKey);
    cached = null;
    refreshNativeSessionPolicy();
  });
}

/**
 * Enable or disable the offline exclusion policy used while the Mode 1a Native
 * Messaging bridge is connected without a live cloud WebSocket.
 */
export function setNativeExclusionsActive(active: boolean): void {
  if (nativeSessionActive === active) return;
  nativeSessionActive = active;
  refreshNativeSessionPolicy();
}

export function useAccountPageExclusions(
  account: string,
  generation: string,
  policy: PageExclusionPolicy,
): void {
  connection = { account, generation, policy };
}

/** Apply live account exclusions in memory and persist the offline cache copy. */
export function syncAccountPageExclusions(
  account: string,
  generation: string,
  policy: PageExclusionPolicy,
): void {
  useAccountPageExclusions(account, generation, policy);
  void cacheAccountPageExclusions(account, policy).catch((cause: unknown) => {
    console.warn(
      new Error('Could not cache account page exclusions locally.', { cause }),
    );
  });
}

export function clearAccountPageExclusions(): void {
  connection = null;
}

/** Identity changes when a new authenticated policy can invalidate a pending observation. */
export function currentExclusionPolicy(): PageExclusionPolicy | null {
  return connection?.policy ?? nativeSessionPolicy;
}

/** Legacy rules are only disclosed to a hosted viewer of this browser's connected account. */
export function readLegacyPageExclusions(
  generation: string,
): PageExclusions | null {
  if (
    connection?.generation !== generation ||
    legacy === null ||
    (legacy.owner !== null && legacy.owner !== connection.account)
  )
    return null;
  return legacy.rules;
}

/** Leave the local guard in place until the active connection has the saved rules. */
export async function finishLegacyPageExclusions(
  generation: string,
): Promise<boolean> {
  const rules = readLegacyPageExclusions(generation);
  const active = connection;
  if (rules === null || active === null || legacy === null) return false;
  const enrolled = legacy;
  const { exclusions } = active.policy;
  const validLegacy = pruneInvalidPageExclusions(rules);
  if (
    !validLegacy.domains.every((item) => exclusions.domains.includes(item)) ||
    !validLegacy.pages.every((item) => exclusions.pages.includes(item))
  )
    return false;
  await chrome.storage.local.remove([exclusionsKey, legacyOwnerKey]);
  if (legacy === enrolled) {
    legacy = null;
    refreshNativeSessionPolicy();
  }
  return true;
}

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/([^.])\.$/u, '$1');
}

function isLoopbackHost(host: string): boolean {
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^127(?:\.\d{1,3}){3}$/u.test(host) ||
    host === '[::1]' ||
    host === '0.0.0.0' ||
    host === '[::]' ||
    /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/u.test(host) ||
    host === '[::ffff:0:0]'
  );
}

function isReservedAccountControlsOrigin(origin: URL, reserved: URL): boolean {
  const originHost = normalizeHost(origin.hostname);
  const reservedHost = normalizeHost(reserved.hostname);
  const hostMatches =
    originHost === reservedHost ||
    (isLoopbackHost(reservedHost) && isLoopbackHost(originHost));
  if (!hostMatches || origin.port !== reserved.port) return false;
  if (origin.protocol === reserved.protocol) return true;
  // Reserve pre-redirect http: on default port only for default-port https: Worker origins.
  return (
    reserved.protocol === 'https:' &&
    reserved.port === '' &&
    origin.protocol === 'http:' &&
    origin.port === ''
  );
}

export function excludedPage(value: string): boolean {
  const parsed = URL.parse(value);
  if (parsed === null) return false;
  const unwrapped = unwrapExclusionUrl(parsed);
  switch (unwrapped.kind) {
    case 'malformed':
      return false;
    case 'depth-exceeded':
      return true;
    case 'resolved': {
      const { url } = unwrapped;
      // Use the effective origin for blob documents as well as ordinary pages.
      const origin = URL.parse(url.origin);
      if (
        origin !== null &&
        accountControlsOrigin !== undefined &&
        isReservedAccountControlsOrigin(origin, accountControlsOrigin)
      )
        return true;
      const activeExclusions =
        currentExclusionPolicy()?.exclusions ?? emptyPageExclusions;
      return (
        matchesPageExclusions(url, activeExclusions) ||
        (legacy !== null && matchesPageExclusions(url, legacy.rules))
      );
    }
  }
}

/** Whether a tab's committed or pending navigation address is excluded. */
export function tabExcluded(
  tab: Pick<chrome.tabs.Tab, 'url' | 'pendingUrl'>,
): boolean {
  return (
    (tab.url !== undefined && tab.url !== '' && excludedPage(tab.url)) ||
    (tab.pendingUrl !== undefined &&
      tab.pendingUrl !== '' &&
      excludedPage(tab.pendingUrl))
  );
}

export const privateEntryMessage =
  'Sensitive entry is paused. Finish it directly in Chrome, then click the Ventrilo toolbar button in this tab to resume.';
export const excludedPageMessage =
  'This page is unavailable under Ventrilo’s page exclusions.';
export const tabObservationUnavailableMessage =
  'Chrome could not confirm this tab is available for observation.';
export const exclusionsChangedMessage =
  'Page exclusions changed during this capture.';

export type ObservationPrivacyTarget = number | 'policy-only' | 'unresolved';

export async function tabPrivacyReason(tab: number): Promise<string | null> {
  if (await isPrivateEntry(tab)) return privateEntryMessage;
  const source = await chrome.tabs.get(tab);
  return tabExcluded(source) ? excludedPageMessage : null;
}

/**
 * Snapshot the active exclusion policy before an observation starts and return
 * a post-capture check that fails closed on privacy or policy changes.
 */
export function beginObservationCheck(): (
  target: ObservationPrivacyTarget,
) => Promise<{ issue: 'target' | 'privacy'; reason: string } | null> {
  const policy = currentExclusionPolicy();
  return async (target) => {
    const unavailable = {
      issue: 'target',
      reason: tabObservationUnavailableMessage,
    } as const;
    if (target === 'unresolved') return unavailable;
    if (typeof target === 'number') {
      try {
        const reason = await tabPrivacyReason(target);
        if (reason !== null) return { issue: 'privacy', reason };
      } catch (cause) {
        console.error(new Error(tabObservationUnavailableMessage, { cause }));
        return unavailable;
      }
    }
    return policy !== currentExclusionPolicy()
      ? { issue: 'privacy', reason: exclusionsChangedMessage }
      : null;
  };
}

export function beginObservationPrivacyCheck(): (
  target: ObservationPrivacyTarget,
) => Promise<string | null> {
  const check = beginObservationCheck();
  return async (target) => (await check(target))?.reason ?? null;
}

function handoffKey(tab: number): string {
  return `ventrilo-private-entry:${String(tab)}`;
}

export async function isPrivateEntry(tab: number): Promise<boolean> {
  const key = handoffKey(tab);
  const stored: unknown = (await chrome.storage.session.get(key))[key];
  if (stored !== undefined && stored !== true)
    throw new Error('Chrome could not read the private entry state.');
  return stored === true;
}

export async function pausePrivateEntry(tab: number): Promise<void> {
  await chrome.storage.session.set({ [handoffKey(tab)]: true });
  try {
    await chrome.action.setBadgeText({ tabId: tab, text: 'PAUS' });
  } catch {
    console.warn(
      'Chrome could not update the private-entry toolbar indicator.',
    );
  }
}

export function clearPrivateEntry(tab: number): Promise<void> {
  return chrome.storage.session.remove(handoffKey(tab));
}

export async function resumePrivateEntry(tab: number): Promise<boolean> {
  if (!(await isPrivateEntry(tab))) return false;
  await clearPrivateEntry(tab);
  await chrome.action.setBadgeText({ tabId: tab });
  return true;
}
