// Acquires Timelapse Studio screenshots through Monitor's shared image cache
// (`images.ts`), keeping URL leases, invalidation (`resetImages`), and owner
// availability in one owner while Studio bounds only its decoded working set
// and downscaled filmstrip thumbnails.
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type {
  HistoryEntry,
  MonitorBrowser,
} from '../../../src/monitor/index.ts';
import {
  acquireImageLease,
  imageCacheGeneration,
  imageCacheVersion,
  markImageFailed,
  readCachedImage,
  ScreenshotBrowsers,
  screenshotFailureMessage,
  subscribeImages,
  withLeasedImage,
  type ImageLease,
  type ImageState,
} from '../images.ts';
import type { LoadedFrameVisual } from './canvas.ts';

export interface UnavailableStepsSummary {
  readonly unavailableIds: readonly string[];
  readonly message: string | null;
}

export interface TimelapseVisualStore {
  readonly visuals: ReadonlyMap<string, LoadedFrameVisual>;
  readonly thumbnails: ReadonlyMap<string, string>;
  readonly pendingActiveCount: number;
  readonly unavailable: UnavailableStepsSummary;
  readonly cacheGeneration: number;
  readonly resolveExportVisual: (
    entry: HistoryEntry,
    signal?: AbortSignal,
  ) => Promise<LoadedFrameVisual>;
}

const maxDecodedWindow = 10;
const thumbWidth = 144;
const thumbHeight = 90;
const decodeFailureVisual: LoadedFrameVisual = {
  kind: 'unavailable',
  reason: 'Could not decode screenshot PNG.',
};

interface DecodedImage {
  readonly image: HTMLImageElement;
  readonly width: number;
  readonly height: number;
}

async function decodeImage(url: string): Promise<DecodedImage> {
  return await new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      resolve({
        image: img,
        width: img.naturalWidth,
        height: img.naturalHeight,
      });
    };
    img.onerror = () => {
      reject(new Error('Could not decode screenshot PNG.'));
    };
    img.src = url;
  });
}

function makeThumbnailDataUrl(
  image: HTMLImageElement,
  width: number,
  height: number,
): string | null {
  if (width <= 0 || height <= 0) return null;
  const canvas = document.createElement('canvas');
  canvas.width = thumbWidth;
  canvas.height = thumbHeight;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return null;
  const srcAspect = width / height;
  const dstAspect = thumbWidth / thumbHeight;
  let sx = 0;
  let sy = 0;
  let sw = width;
  let sh = height;
  if (srcAspect > dstAspect) {
    sw = height * dstAspect;
    sx = (width - sw) * 0.5;
  } else {
    sh = width / dstAspect;
    sy = (height - sh) * 0.5;
  }
  ctx.drawImage(image, sx, sy, sw, sh, 0, 0, thumbWidth, thumbHeight);
  try {
    return canvas.toDataURL('image/jpeg', 0.72);
  } catch {
    return null;
  }
}

function toUnavailableVisual(
  state: ImageState,
  browser: string | undefined,
  browsers: readonly MonitorBrowser[] | null,
): LoadedFrameVisual {
  const reason =
    screenshotFailureMessage(state, browser, browsers) ??
    'Screenshot unavailable.';
  return { kind: 'unavailable', reason };
}

/**
 * Classifies included timelapse steps whose screenshots are currently known
 * to be unavailable from Monitor's shared image cache and browser presence,
 * returning Monitor's exact corrective action for the first unavailable step.
 */
export function summarizeUnavailableSteps(
  includedEntries: readonly Pick<HistoryEntry, 'id' | 'browser'>[],
  browsers: readonly MonitorBrowser[] | null,
): UnavailableStepsSummary {
  const unavailableIds: string[] = [];
  let message: string | null = null;
  for (const entry of includedEntries) {
    const cached = readCachedImage(entry.id, entry.browser, browsers);
    if (cached.state === 'unavailable' || cached.state === 'failed') {
      unavailableIds.push(entry.id);
      message ??=
        screenshotFailureMessage(cached, entry.browser, browsers) ??
        'Screenshot unavailable.';
    }
  }
  return { unavailableIds, message };
}

/**
 * Picks a bounded neighborhood of step IDs around the active preview step,
 * always reserving a slot for `previousEntryId` so camera transitions match
 * export even when many intermediate steps were trimmed.
 */
export function previewWindowEntries(
  entries: readonly HistoryEntry[],
  activeEntryId: string | null,
  previousEntryId: string | null,
): readonly HistoryEntry[] {
  if (entries.length === 0) return [];
  const activeIdx =
    activeEntryId === null
      ? 0
      : Math.max(
          0,
          entries.findIndex((entry) => entry.id === activeEntryId),
        );
  const picked: HistoryEntry[] = [];
  const seen = new Set<string>();
  const addEntry = (entry: HistoryEntry | undefined): void => {
    if (entry === undefined || seen.has(entry.id)) return;
    seen.add(entry.id);
    picked.push(entry);
  };
  addEntry(entries[activeIdx]);
  if (previousEntryId !== null) {
    addEntry(entries.find((entry) => entry.id === previousEntryId));
  }
  for (let delta = 1; picked.length < maxDecodedWindow; delta++) {
    const before = activeIdx - delta;
    const after = activeIdx + delta;
    if (before < 0 && after >= entries.length) break;
    addEntry(entries[after]);
    if (picked.length < maxDecodedWindow) addEntry(entries[before]);
  }
  return picked;
}

/**
 * Manages a bounded decoded screenshot working set for live preview, compact
 * JPEG thumbnails for the filmstrip, and settled on-demand decoding for export,
 * all backed by Monitor's shared `images.ts` cache.
 */
export function useTimelapseVisuals(
  entries: readonly HistoryEntry[],
  includedEntries: readonly HistoryEntry[],
  activeEntryId: string | null,
  previousEntryId: string | null,
): TimelapseVisualStore {
  const browsers = useContext(ScreenshotBrowsers);
  const browsersRef = useRef(browsers);
  browsersRef.current = browsers;

  const generation = useSyncExternalStore(
    subscribeImages,
    imageCacheGeneration,
    imageCacheGeneration,
  );
  const cacheVersion = useSyncExternalStore(
    subscribeImages,
    imageCacheVersion,
    imageCacheVersion,
  );

  const [decodedReady, setDecodedReady] = useState<
    ReadonlyMap<
      string,
      { readonly url: string; readonly decoded: DecodedImage }
    >
  >(() => new Map());
  const [thumbnails, setThumbnails] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );

  const unmountedRef = useRef(false);
  const leasesRef = useRef(new Map<string, ImageLease>());
  const decodedRef = useRef(
    new Map<string, { readonly url: string; readonly decoded: DecodedImage }>(),
  );
  const decodingUrlRef = useRef(new Map<string, string>());
  const thumbsRef = useRef(new Map<string, string>());
  const entriesRef = useRef(entries);
  entriesRef.current = entries;

  // Clear Studio's decoded cache and thumbnails whenever `resetImages()` runs.
  useEffect(() => {
    for (const lease of leasesRef.current.values()) lease.release();
    leasesRef.current.clear();
    decodedRef.current.clear();
    decodingUrlRef.current.clear();
    thumbsRef.current.clear();
    setDecodedReady(new Map());
    setThumbnails(new Map());
  }, [generation]);

  // Release every lease on unmount.
  useEffect(() => {
    unmountedRef.current = false;
    const leases = leasesRef.current;
    return () => {
      unmountedRef.current = true;
      for (const lease of leases.values()) lease.release();
      leases.clear();
    };
  }, []);

  // Build the playback decode window from included (non-trimmed) steps so
  // skipping a long run of steps still prefetches the next retained frame.
  const windowEntries = useMemo(
    () => previewWindowEntries(includedEntries, activeEntryId, previousEntryId),
    [includedEntries, activeEntryId, previousEntryId],
  );
  const windowSignature = windowEntries.map((entry) => entry.id).join(',');
  const reelSignature = entries.map((entry) => entry.id).join(',');

  // Prune aged-out entries from thumbnails when the live reel drops old steps.
  useEffect(() => {
    const valid = new Set(entriesRef.current.map((entry) => entry.id));
    let changed = false;
    for (const id of thumbsRef.current.keys()) {
      if (!valid.has(id)) {
        thumbsRef.current.delete(id);
        changed = true;
      }
    }
    if (changed) setThumbnails(new Map(thumbsRef.current));
  }, [reelSignature]);

  // Sync browser presence into existing leases without aborting healthy loads.
  useEffect(() => {
    for (const lease of leasesRef.current.values()) {
      lease.syncPresence(browsers);
    }
  }, [browsers]);

  useEffect(() => {
    const currentGen = generation;
    const targetIds = new Set(windowEntries.map((entry) => entry.id));

    let pruned = false;
    for (const [id, lease] of leasesRef.current.entries()) {
      if (!targetIds.has(id)) {
        lease.release();
        leasesRef.current.delete(id);
        if (decodedRef.current.delete(id)) pruned = true;
        decodingUrlRef.current.delete(id);
      }
    }
    if (pruned) setDecodedReady(new Map(decodedRef.current));

    for (const entry of windowEntries) {
      const priority = entry.id === activeEntryId ? 'selected' : 'normal';
      const existing = leasesRef.current.get(entry.id);
      if (existing !== undefined) {
        existing.setPriority(priority);
      } else {
        leasesRef.current.set(
          entry.id,
          acquireImageLease(
            entry.id,
            priority,
            entry.browser,
            browsersRef.current,
          ),
        );
      }
    }

    function acceptDecodeResult(id: string, url: string): boolean {
      if (unmountedRef.current || currentGen !== imageCacheGeneration())
        return false;
      const activeLease = leasesRef.current.get(id);
      if (activeLease === undefined) return false;
      const latest = activeLease.read();
      return latest.state === 'ready' && latest.url === url;
    }

    async function decodeEntry(id: string, url: string): Promise<void> {
      let decoded: DecodedImage | null;
      try {
        decoded = await decodeImage(url);
      } catch {
        decoded = null;
      }
      if (decodingUrlRef.current.get(id) === url) {
        decodingUrlRef.current.delete(id);
      }
      if (!acceptDecodeResult(id, url)) return;
      if (decoded === null) {
        decodedRef.current.delete(id);
        setDecodedReady(new Map(decodedRef.current));
        markImageFailed(id, url);
        return;
      }
      decodedRef.current.set(id, { url, decoded });
      setDecodedReady(new Map(decodedRef.current));
      if (!thumbsRef.current.has(id)) {
        const thumb = makeThumbnailDataUrl(
          decoded.image,
          decoded.width,
          decoded.height,
        );
        if (thumb !== null) {
          thumbsRef.current.set(id, thumb);
          setThumbnails(new Map(thumbsRef.current));
        }
      }
    }

    function startReadyDecodes(): void {
      if (unmountedRef.current || currentGen !== imageCacheGeneration()) return;
      for (const [id, lease] of leasesRef.current.entries()) {
        const state = lease.read();
        if (state.state !== 'ready') continue;
        if (
          decodedRef.current.get(id)?.url === state.url ||
          decodingUrlRef.current.get(id) === state.url
        ) {
          continue;
        }
        decodingUrlRef.current.set(id, state.url);
        void decodeEntry(id, state.url);
      }
    }

    startReadyDecodes();
    return subscribeImages(startReadyDecodes);
  }, [windowSignature, activeEntryId, generation]);

  const resolveExportVisual = useCallback(
    async (
      entry: HistoryEntry,
      signal?: AbortSignal,
    ): Promise<LoadedFrameVisual> => {
      const cached = decodedRef.current.get(entry.id);
      const shared = readCachedImage(
        entry.id,
        entry.browser,
        browsersRef.current,
      );
      if (
        cached !== undefined &&
        shared.state === 'ready' &&
        shared.url === cached.url
      ) {
        return { kind: 'ready', ...cached.decoded };
      }
      return await withLeasedImage(
        entry.id,
        entry.browser,
        browsersRef.current,
        signal,
        async (state) => {
          if (state.state !== 'ready')
            return toUnavailableVisual(
              state,
              entry.browser,
              browsersRef.current,
            );
          try {
            return { kind: 'ready', ...(await decodeImage(state.url)) };
          } catch {
            markImageFailed(entry.id, state.url);
            return decodeFailureVisual;
          }
        },
      );
    },
    [],
  );

  // Derive preview availability from the shared `images.ts` cache + decoded
  // bitmaps so presence transitions (offline -> online or sign-in-required)
  // update immediately without maintaining a second availability verdict.
  const visuals = useMemo(() => {
    const map = new Map<string, LoadedFrameVisual>();
    for (const entry of windowEntries) {
      const shared = readCachedImage(entry.id, entry.browser, browsers);
      if (shared.state === 'ready') {
        const ready = decodedReady.get(entry.id);
        map.set(
          entry.id,
          ready?.url === shared.url
            ? { kind: 'ready', ...ready.decoded }
            : { kind: 'loading' },
        );
      } else if (shared.state === 'loading') {
        map.set(entry.id, { kind: 'loading' });
      } else {
        map.set(entry.id, toUnavailableVisual(shared, entry.browser, browsers));
      }
    }
    return map;
  }, [windowEntries, decodedReady, browsers, cacheVersion]);

  let pendingActiveCount = 0;
  for (const entry of windowEntries) {
    const visual = visuals.get(entry.id);
    if (visual === undefined || visual.kind === 'loading') pendingActiveCount++;
  }
  const unavailable = useMemo(
    () => summarizeUnavailableSteps(includedEntries, browsers),
    [includedEntries, browsers, cacheVersion],
  );

  return {
    visuals,
    thumbnails,
    pendingActiveCount,
    unavailable,
    cacheGeneration: generation,
    resolveExportVisual,
  };
}
