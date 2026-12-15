// Owns every screenshot URL the monitor retains. Images in use are
// reference counted; at most `retainedIdle` unused images stay cached for
// scrubbing. Blob URLs are revoked and data URLs released when evicted; bulk
// deletion and page teardown release all.
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  MonitorImageUnavailable,
  monitorImageOwnerProblem,
  type MonitorBrowser,
  type MonitorImageOwnerProblem,
  type MonitorImageProblem,
} from '../../src/monitor/index.ts';
import { browserDisplayName } from './browser-names.ts';
import { historyImageUrl } from './client.ts';

/** Last browser presence reported by the monitor. */
export const ScreenshotBrowsers = createContext<
  readonly MonitorBrowser[] | null
>(null);

export type ImageState =
  | { readonly state: 'loading' }
  | { readonly state: 'ready'; readonly id: string; readonly url: string }
  | {
      readonly state: 'unavailable';
      readonly reason: MonitorImageProblem['imageError'];
    }
  | { readonly state: 'failed'; readonly cause: unknown };

interface OnlineSighting {
  readonly revision: string;
  readonly at: number;
}

interface Slot {
  state: ImageState;
  refs: number;
  selectedRefs: number;
  used: number;
  lastOnline: OnlineSighting | null;
  readonly controller: AbortController;
  readonly request: {
    readonly signal: AbortSignal;
    priority: 'normal' | 'selected';
  };
}

const retainedIdle = 48;
const loading: ImageState = { state: 'loading' };
const slots = new Map<string, Slot>();
const listeners = new Set<() => void>();
let generation = 0;
let version = 0;
let clock = 0;

function notify(): void {
  version++;
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function revoke(slot: Slot): void {
  slot.controller.abort();
  if (slot.state.state === 'ready') URL.revokeObjectURL(slot.state.url);
}
function trim(): void {
  const idle = [...slots.entries()]
    .filter(([, slot]) => slot.refs === 0)
    .sort(([, a], [, b]) => a.used - b.used);
  for (const [id, slot] of idle.slice(
    0,
    Math.max(0, idle.length - retainedIdle),
  )) {
    revoke(slot);
    slots.delete(id);
  }
}
function requestImage(
  id: string,
  slot: Slot,
  lastOnline: OnlineSighting | null,
): void {
  slot.state = loading;
  slot.lastOnline = lastOnline;
  const owner = generation;
  void historyImageUrl(id, slot.request).then(
    (url) => {
      if (owner !== generation || slots.get(id) !== slot) {
        URL.revokeObjectURL(url);
        return;
      }
      slot.state = { state: 'ready', id, url };
      trim();
      notify();
    },
    (cause: unknown) => {
      if (owner !== generation || slots.get(id) !== slot) return;
      slot.state =
        cause instanceof MonitorImageUnavailable
          ? { state: 'unavailable', reason: cause.imageError }
          : { state: 'failed', cause };
      notify();
    },
  );
}

function load(id: string, lastOnline: OnlineSighting | null): Slot {
  const existing = slots.get(id);
  if (existing !== undefined) {
    existing.used = ++clock;
    return existing;
  }
  const controller = new AbortController();
  const slot: Slot = {
    state: loading,
    refs: 0,
    selectedRefs: 0,
    used: ++clock,
    lastOnline,
    controller,
    request: { signal: controller.signal, priority: 'normal' },
  };
  slots.set(id, slot);
  requestImage(id, slot, lastOnline);
  return slot;
}

function cacheable(image: ImageState): boolean {
  return image.state === 'ready' || image.state === 'unavailable';
}

function syncPriority(slot: Slot): void {
  slot.request.priority = slot.selectedRefs > 0 ? 'selected' : 'normal';
}

function retain(
  id: string,
  priority: 'normal' | 'selected',
  lastOnline: OnlineSighting | null,
): Slot {
  const slot = load(id, lastOnline);
  slot.refs++;
  if (priority === 'selected') slot.selectedRefs++;
  syncPriority(slot);
  return slot;
}

function release(
  id: string,
  slot: Slot,
  priority: 'normal' | 'selected',
): void {
  slot.refs = Math.max(0, slot.refs - 1);
  if (priority === 'selected')
    slot.selectedRefs = Math.max(0, slot.selectedRefs - 1);
  syncPriority(slot);
  // Abandoned loads stop. Keep typed results under the same cache limit as
  // images, including when a presence update arrives after a relay result.
  if (slot.refs === 0 && !cacheable(slot.state) && slots.get(id) === slot) {
    slot.controller.abort();
    slots.delete(id);
  }
  trim();
}

/** Revokes every cached image; used when screenshot history is cleared. */
export function resetImages(): void {
  generation++;
  for (const slot of slots.values()) revoke(slot);
  slots.clear();
  notify();
}

/** A broken image only retires the URL that actually failed to render. */
export function markImageFailed(id: string, url: string): void {
  const slot = slots.get(id);
  if (slot?.state.state !== 'ready' || slot.state.url !== url) return;
  revoke(slot);
  slot.state = {
    state: 'failed',
    cause: new Error('The browser could not display the screenshot.'),
  };
  notify();
}

/** Plain-language explanation and corrective action for an unavailable screenshot. */
export function screenshotFailureMessage(
  image: ImageState | null,
  browser: string | undefined,
  browsers: readonly MonitorBrowser[] | null,
): string | null {
  if (image?.state === 'failed') return 'Couldn’t load this screenshot.';
  if (image?.state !== 'unavailable') return null;
  const browserName =
    browser !== undefined && browsers?.some(({ id }) => id === browser)
      ? browserDisplayName(browser, browsers)
      : undefined;
  const name = browserName ?? 'The browser that saved this screenshot';
  switch (image.reason) {
    case 'offline':
      return `${name} is offline. Check again when it comes online.`;
    case 'removed':
      return `${name} was disconnected from Ventrilo. Click the Ventrilo toolbar icon in that Chrome profile to reconnect.`;
    case 'uninstall-reported':
      return browserName === undefined
        ? 'Chrome reported that the extension was uninstalled from the browser that saved this screenshot.'
        : `Chrome reported that the extension was uninstalled from ${browserName}.`;
    case 'sign-in-required':
      return `${name} needs to sign in again. Click the Ventrilo toolbar icon in that Chrome profile to connect.`;
    case 'owner-unknown':
      return 'Ventrilo couldn’t identify the browser that saved this screenshot.';
    case 'missing':
      return 'This screenshot is no longer on the browser that saved it.';
    case 'receipt-unavailable':
      return 'This screenshot is unavailable in task history.';
  }
}

/** Owner state explains availability until the viewer has stronger evidence. */
export function screenshotAvailability(
  image: ImageState | null,
  ownerProblem: MonitorImageOwnerProblem | null,
  grantChanged = false,
): ImageState | null {
  if (image === null || image.state === 'ready' || ownerProblem === null)
    return image;
  if (
    image.state === 'unavailable' &&
    (image.reason === 'receipt-unavailable' ||
      (image.reason === 'missing' &&
        ownerProblem !== 'removed' &&
        ownerProblem !== 'uninstall-reported') ||
      (ownerProblem === 'offline' && !grantChanged))
  )
    return image;
  return { state: 'unavailable', reason: ownerProblem };
}

/** Holds the image for `id` while mounted. `null` holds nothing. */
export function useImage(
  id: string | null,
  priority: 'normal' | 'selected' = 'normal',
  browser?: string,
): ImageState | null {
  const browsers = useContext(ScreenshotBrowsers);
  const { ownerProblem, sighting, savedBy } = ownerContextFor(
    browser,
    browsers,
  );
  const blocked = ownerProblem !== null;
  const revision = sighting?.revision;
  const seen = sighting?.at;
  const latestOnline = useRef<OnlineSighting | null>(null);
  const readImage = (): ImageState | null =>
    id === null ? null : (slots.get(id)?.state ?? loading);
  const owner = useSyncExternalStore(
    subscribe,
    imageCacheGeneration,
    imageCacheGeneration,
  );
  const image = useSyncExternalStore(subscribe, readImage, readImage);
  useEffect(() => {
    const currentSighting =
      revision === undefined || seen === undefined
        ? null
        : { revision, at: seen };
    latestOnline.current = currentSighting;
    if (id === null) return;
    const slot = slots.get(id);
    if (slot !== undefined)
      maybeRetryUnavailableSlot(id, slot, currentSighting);
  }, [id, image, revision, seen]);
  useEffect(() => {
    if (id === null) return undefined;
    const cached = slots.get(id)?.state;
    if (blocked && (cached === undefined || !cacheable(cached)))
      return undefined;
    const slot = retain(id, priority, latestOnline.current);
    return () => {
      release(id, slot, priority);
    };
  }, [id, owner, priority, blocked]);
  const grantChanged = id !== null && hasGrantChanged(slots.get(id), savedBy);
  return screenshotAvailability(image, ownerProblem, grantChanged);
}

/** Current cache generation; increments whenever `resetImages()` clears storage. */
export function imageCacheGeneration(): number {
  return generation;
}

/** Monotonic version incremented whenever any shared screenshot slot updates. */
export function imageCacheVersion(): number {
  return version;
}

/** Subscribes to shared screenshot cache updates (load completion, reset, failure). */
export function subscribeImages(listener: () => void): () => void {
  return subscribe(listener);
}

function ownerContextFor(
  browser: string | undefined,
  browsers: readonly MonitorBrowser[] | null,
): {
  readonly ownerProblem: MonitorImageOwnerProblem | null;
  readonly sighting: OnlineSighting | null;
  readonly savedBy: MonitorBrowser | undefined;
} {
  if (browser === undefined || browsers === null) {
    return { ownerProblem: null, sighting: null, savedBy: undefined };
  }
  const savedBy = browsers.find((entry) => entry.id === browser);
  const ownerProblem = monitorImageOwnerProblem(savedBy);
  const sighting =
    ownerProblem === null && savedBy !== undefined
      ? { revision: savedBy.access.revision, at: savedBy.lastSeen }
      : null;
  return { ownerProblem, sighting, savedBy };
}

function hasGrantChanged(
  slot: Slot | undefined,
  savedBy: MonitorBrowser | undefined,
): boolean {
  const previousGrant = slot?.lastOnline?.revision;
  return (
    previousGrant !== undefined &&
    savedBy !== undefined &&
    savedBy.access.revision !== previousGrant
  );
}

function shouldRetryUnavailableSlot(
  slot: Slot,
  sighting: OnlineSighting | null,
): boolean {
  if (sighting === null) return false;
  return (
    slot.state.state === 'unavailable' &&
    slot.state.reason !== 'missing' &&
    slot.state.reason !== 'receipt-unavailable' &&
    (sighting.revision !== slot.lastOnline?.revision ||
      sighting.at > slot.lastOnline.at)
  );
}

/** Reads the current shared image availability for `id` without acquiring a lease. */
export function readCachedImage(
  id: string,
  browser?: string,
  browsers: readonly MonitorBrowser[] | null = null,
): ImageState {
  const { ownerProblem, sighting, savedBy } = ownerContextFor(
    browser,
    browsers,
  );
  const slot = slots.get(id);
  const raw = slot?.state ?? loading;
  // A fresher online sighting invalidates cached transient unavailability
  // (such as `offline`) until a lease re-fetches the screenshot.
  if (slot !== undefined && shouldRetryUnavailableSlot(slot, sighting)) {
    return loading;
  }
  return (
    screenshotAvailability(raw, ownerProblem, hasGrantChanged(slot, savedBy)) ??
    loading
  );
}

export interface ImageLease {
  readonly read: () => ImageState;
  readonly syncPresence: (browsers: readonly MonitorBrowser[] | null) => void;
  readonly setPriority: (priority: 'normal' | 'selected') => void;
  readonly release: () => void;
}

function maybeRetryUnavailableSlot(
  id: string,
  slot: Slot,
  sighting: OnlineSighting | null,
): void {
  // A new grant or a quick reconnect can arrive before an offline snapshot.
  if (shouldRetryUnavailableSlot(slot, sighting)) {
    requestImage(id, slot, sighting);
    notify();
  }
}

/**
 * Acquires a reference-counted lease on `id` in the shared screenshot cache.
 * Respects `resetImages()`, owner availability, and reconnect retries without
 * aborting healthy in-flight transfers when browser presence polls refresh.
 */
export function acquireImageLease(
  id: string,
  initialPriority: 'normal' | 'selected',
  browser?: string,
  initialBrowsers: readonly MonitorBrowser[] | null = null,
): ImageLease {
  let currentBrowsers = initialBrowsers;
  let currentPriority = initialPriority;
  let released = false;
  let leasedSlot: Slot | null = null;
  let leasedGeneration = generation;

  function ensureLease(): void {
    if (released) return;
    const { ownerProblem, sighting } = ownerContextFor(
      browser,
      currentBrowsers,
    );
    if (leasedSlot !== null && leasedGeneration !== generation) {
      leasedSlot = null;
    }
    const existing = slots.get(id);
    if (leasedSlot !== null && existing === leasedSlot) {
      maybeRetryUnavailableSlot(id, leasedSlot, sighting);
      return;
    }
    const blocked = ownerProblem !== null;
    if (blocked && (existing === undefined || !cacheable(existing.state)))
      return;
    const slot = retain(id, currentPriority, sighting);
    leasedSlot = slot;
    leasedGeneration = generation;
    maybeRetryUnavailableSlot(id, slot, sighting);
  }

  ensureLease();

  return {
    read: () => readCachedImage(id, browser, currentBrowsers),
    syncPresence: (browsers) => {
      currentBrowsers = browsers;
      ensureLease();
    },
    setPriority: (next) => {
      if (released || next === currentPriority) return;
      if (leasedSlot !== null && leasedGeneration === generation) {
        if (next === 'selected') leasedSlot.selectedRefs++;
        else leasedSlot.selectedRefs = Math.max(0, leasedSlot.selectedRefs - 1);
        syncPriority(leasedSlot);
      }
      currentPriority = next;
    },
    release: () => {
      if (released) return;
      released = true;
      if (leasedSlot !== null && leasedGeneration === generation) {
        release(id, leasedSlot, currentPriority);
      }
      leasedSlot = null;
    },
  };
}

/**
 * Holds a shared cache lease on `id` until its load settles (`ready`,
 * `unavailable`, or `failed`), runs `use` while the lease keeps any blob URL
 * alive, and releases the lease in `finally`. Rejects explicitly if
 * `resetImages()` clears the cache while waiting.
 */
export async function withLeasedImage<T>(
  id: string,
  browser: string | undefined,
  browsers: readonly MonitorBrowser[] | null,
  signal: AbortSignal | undefined,
  use: (state: ImageState) => Promise<T>,
): Promise<T> {
  if (signal?.aborted === true) {
    throw new Error('Screenshot load was cancelled.');
  }
  const startGeneration = generation;
  const lease = acquireImageLease(id, 'selected', browser, browsers);
  try {
    const settled = await new Promise<ImageState>((resolve, reject) => {
      const check = (): void => {
        if (signal?.aborted === true) {
          cleanup();
          reject(new Error('Screenshot load was cancelled.'));
          return;
        }
        if (generation !== startGeneration) {
          cleanup();
          reject(new Error('Screenshot cache was cleared.'));
          return;
        }
        const current = lease.read();
        if (current.state !== 'loading') {
          cleanup();
          resolve(current);
        }
      };
      const unsubscribe = subscribe(check);
      const cleanup = (): void => {
        unsubscribe();
        signal?.removeEventListener('abort', check);
      };
      signal?.addEventListener('abort', check, { once: true });
      check();
    });
    if (generation !== startGeneration) {
      throw new Error('Screenshot cache was cleared.');
    }
    return await use(settled);
  } finally {
    lease.release();
  }
}

/** Hold the last ready image while its replacement loads, within this history. */
export function useLatestImage(
  id: string | null,
  browser?: string,
): ImageState | null {
  const owner = useSyncExternalStore(
    subscribe,
    imageCacheGeneration,
    imageCacheGeneration,
  );
  const target = useImage(id, 'normal', browser);
  const [held, setHeld] = useState<{
    readonly id: string;
    readonly owner: number;
  } | null>(null);
  // Hold even when it is also the target, so changing targets cannot release
  // the displayed URL before this second reference has been acquired.
  const previous = useImage(
    id !== null && held?.owner === owner ? held.id : null,
  );
  const targetState = target?.state;
  useEffect(() => {
    if (id !== null && targetState === 'ready') setHeld({ id, owner });
    else if (targetState !== 'loading') setHeld(null);
  }, [id, owner, targetState]);
  return target?.state === 'loading' && previous?.state === 'ready'
    ? previous
    : target;
}
