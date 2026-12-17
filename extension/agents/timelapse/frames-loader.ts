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
import {
  sampleGridFrameState,
  type TimelapseAgent,
  type TimelapseLayoutMode,
  type TimelapseTimeline,
} from './model.ts';

export interface TimelapseGridVisualOptions {
  readonly layoutMode: TimelapseLayoutMode;
  readonly timeline: TimelapseTimeline;
  readonly elapsedSec: number;
  readonly agents: readonly TimelapseAgent[];
}

export interface UnavailableStepsSummary {
  readonly unavailableIds: readonly string[];
  readonly message: string | null;
}

export interface TimelapseVisualStore {
  readonly visuals: ReadonlyMap<string, LoadedFrameVisual>;
  readonly thumbnails: ReadonlyMap<string, string>;
  readonly pendingActiveCount: number;
  readonly gridWarmupReady: boolean;
  readonly unavailable: UnavailableStepsSummary;
  readonly cacheGeneration: number;
  readonly resolveExportVisual: (
    entry: HistoryEntry,
    signal?: AbortSignal,
  ) => Promise<LoadedFrameVisual>;
}

const maxDecodedWindow = 10;
const maxGridPreviewCache = 120;
const gridPreviewMaxWidth = 640;
const gridKeyframesPerAgent = 8;
const thumbWidth = 144;
const thumbHeight = 90;
const decodeFailureVisual: LoadedFrameVisual = {
  kind: 'unavailable',
  reason: 'Could not decode screenshot PNG.',
};

interface DecodedImage {
  readonly image: CanvasImageSource;
  readonly width: number;
  readonly height: number;
}

function makeGridPreviewImage(decoded: DecodedImage): DecodedImage {
  if (
    decoded.width <= 0 ||
    decoded.height <= 0 ||
    decoded.width <= gridPreviewMaxWidth
  ) {
    return decoded;
  }
  const targetW = gridPreviewMaxWidth;
  const targetH = Math.max(
    1,
    Math.round((decoded.height * targetW) / decoded.width),
  );
  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return decoded;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(decoded.image, 0, 0, targetW, targetH);
  return { image: canvas, width: targetW, height: targetH };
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
  image: CanvasImageSource,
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
 * always reserving `previousEntryId` (for single-agent camera transitions) and
 * every currently visible `requiredEntryIds` tile (for multi-agent grid walls).
 */
export function previewWindowEntries(
  entries: readonly HistoryEntry[],
  activeEntryId: string | null,
  previousEntryId: string | null,
  requiredEntryIds: readonly string[] = [],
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
  if (requiredEntryIds.length > 0) {
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    for (const id of requiredEntryIds) addEntry(byId.get(id));
  }
  const windowLimit =
    requiredEntryIds.length > 0
      ? Math.max(maxDecodedWindow, picked.length + 6)
      : maxDecodedWindow;
  for (let delta = 1; picked.length < windowLimit; delta++) {
    const before = activeIdx - delta;
    const after = activeIdx + delta;
    if (before < 0 && after >= entries.length) break;
    addEntry(entries[after]);
    if (picked.length < windowLimit) addEntry(entries[before]);
  }
  return picked;
}

function sampleAgentKeyframes(
  timeline: TimelapseTimeline,
): ReadonlyMap<string, readonly string[]> {
  const byAgent = new Map<string, string[]>();
  for (const segment of timeline.stepSegments) {
    const agentId = segment.step.entry.thread;
    let list = byAgent.get(agentId);
    if (list === undefined) {
      list = [];
      byAgent.set(agentId, list);
    }
    list.push(segment.step.entry.id);
  }
  const sampled = new Map<string, readonly string[]>();
  for (const [agentId, ids] of byAgent.entries()) {
    if (ids.length <= gridKeyframesPerAgent) {
      sampled.set(agentId, ids);
      continue;
    }
    const picked: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < gridKeyframesPerAgent; i++) {
      const idx = Math.min(
        ids.length - 1,
        Math.round((i * (ids.length - 1)) / (gridKeyframesPerAgent - 1)),
      );
      const id = ids[idx];
      if (id !== undefined && !seen.has(id)) {
        seen.add(id);
        picked.push(id);
      }
    }
    sampled.set(agentId, picked);
  }
  return sampled;
}

function isSettledNonLoading(
  entry: HistoryEntry | undefined,
  browsers: readonly MonitorBrowser[] | null,
): boolean {
  if (entry === undefined) return true;
  const shared = readCachedImage(entry.id, entry.browser, browsers);
  return shared.state === 'unavailable' || shared.state === 'failed';
}

interface GridPlan {
  readonly requiredIds: readonly string[];
  readonly warmupReady: boolean;
}

function planGridRequiredIds(params: {
  readonly grid: TimelapseGridVisualOptions | undefined;
  readonly entryById: ReadonlyMap<string, HistoryEntry>;
  readonly browsers: readonly MonitorBrowser[] | null;
  readonly gridCache: ReadonlyMap<string, unknown>;
  readonly decodedReady: ReadonlyMap<string, unknown>;
  readonly inFlightByAgent: Map<string, string>;
  readonly lastReadyByAgent: Map<string, string>;
}): GridPlan {
  const {
    grid,
    entryById,
    browsers,
    gridCache,
    decodedReady,
    inFlightByAgent,
    lastReadyByAgent,
  } = params;
  if (grid?.layoutMode !== 'grid' || grid.agents.length <= 1) {
    return { requiredIds: [], warmupReady: true };
  }
  const isReady = (id: string): boolean =>
    gridCache.has(id) || decodedReady.has(id);

  const tiles = sampleGridFrameState(
    grid.timeline,
    grid.elapsedSec,
    grid.agents,
  );
  const keyframesByAgent = sampleAgentKeyframes(grid.timeline);
  const required: string[] = [];
  let warmupReady = true;

  for (const tile of tiles) {
    const agentId = tile.agent.id;
    const keyframes = keyframesByAgent.get(agentId) ?? [];
    const firstId = keyframes[0];
    if (
      firstId !== undefined &&
      !lastReadyByAgent.has(agentId) &&
      !isReady(firstId) &&
      !isSettledNonLoading(entryById.get(firstId), browsers)
    ) {
      warmupReady = false;
    }

    // Never abort an agent's in-flight fetch mid-air during rapid playback.
    const inFlightId = inFlightByAgent.get(agentId);
    if (inFlightId !== undefined) {
      if (isReady(inFlightId)) {
        lastReadyByAgent.set(agentId, inFlightId);
        inFlightByAgent.delete(agentId);
      } else if (isSettledNonLoading(entryById.get(inFlightId), browsers)) {
        inFlightByAgent.delete(agentId);
      } else {
        required.push(inFlightId);
        continue;
      }
    }

    const desiredId = tile.step !== null ? tile.step.entry.id : firstId;
    if (desiredId !== undefined && !isReady(desiredId)) {
      if (!isSettledNonLoading(entryById.get(desiredId), browsers)) {
        inFlightByAgent.set(agentId, desiredId);
        required.push(desiredId);
        continue;
      }
    } else if (desiredId !== undefined) {
      lastReadyByAgent.set(agentId, desiredId);
    }

    // Current frame is cached: gently pre-warm the next uncached keyframe for
    // this agent so scrubbing & looping animate every screen at 60fps.
    const nextKeyframe = keyframes.find(
      (id) => !isReady(id) && !isSettledNonLoading(entryById.get(id), browsers),
    );
    if (nextKeyframe !== undefined) {
      inFlightByAgent.set(agentId, nextKeyframe);
      required.push(nextKeyframe);
    }
  }

  return { requiredIds: required, warmupReady };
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
  grid?: TimelapseGridVisualOptions,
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

  const lastReadyByAgentRef = useRef(new Map<string, string>());
  const inFlightByAgentRef = useRef(new Map<string, string>());
  const gridCacheRef = useRef(
    new Map<string, { readonly url: string; readonly decoded: DecodedImage }>(),
  );
  const [gridCacheVersion, setGridCacheVersion] = useState(0);
  const isGridMode = grid?.layoutMode === 'grid' && grid.agents.length > 1;
  const isGridModeRef = useRef(isGridMode);
  isGridModeRef.current = isGridMode;

  // Clear Studio's decoded cache and thumbnails whenever `resetImages()` runs.
  useEffect(() => {
    for (const lease of leasesRef.current.values()) lease.release();
    leasesRef.current.clear();
    decodedRef.current.clear();
    decodingUrlRef.current.clear();
    thumbsRef.current.clear();
    lastReadyByAgentRef.current.clear();
    inFlightByAgentRef.current.clear();
    gridCacheRef.current.clear();
    setDecodedReady(new Map());
    setThumbnails(new Map());
    setGridCacheVersion((v) => v + 1);
  }, [generation]);

  // Release every lease on unmount.
  useEffect(() => {
    unmountedRef.current = false;
    const leases = leasesRef.current;
    const gridCache = gridCacheRef.current;
    return () => {
      unmountedRef.current = true;
      for (const lease of leases.values()) lease.release();
      leases.clear();
      gridCache.clear();
    };
  }, []);

  const entryById = useMemo(
    () => new Map(includedEntries.map((entry) => [entry.id, entry])),
    [includedEntries],
  );

  // Build the playback decode window: in grid mode, pin each agent's in-flight
  // download until it finishes (zero mid-air aborts) and pre-warm evenly-spaced
  // keyframes into the compact tile cache; in single mode, slide around active.
  const gridPlan = planGridRequiredIds({
    grid,
    entryById,
    browsers,
    gridCache: gridCacheRef.current,
    decodedReady,
    inFlightByAgent: inFlightByAgentRef.current,
    lastReadyByAgent: lastReadyByAgentRef.current,
  });
  const requiredSignature = gridPlan.requiredIds.join('\0');

  const windowEntries = useMemo(() => {
    const required =
      requiredSignature === '' ? [] : requiredSignature.split('\0');
    if (isGridMode) {
      const picked: HistoryEntry[] = [];
      const seen = new Set<string>();
      for (const id of required) {
        if (seen.has(id)) continue;
        const entry = entryById.get(id);
        if (entry !== undefined) {
          seen.add(id);
          picked.push(entry);
        }
      }
      return picked;
    }
    return previewWindowEntries(
      includedEntries,
      activeEntryId,
      previousEntryId,
      required,
    );
  }, [
    isGridMode,
    entryById,
    includedEntries,
    activeEntryId,
    previousEntryId,
    requiredSignature,
  ]);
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

    const priorityIds = new Set(
      requiredSignature === '' ? [] : requiredSignature.split('\0'),
    );
    if (activeEntryId !== null) priorityIds.add(activeEntryId);

    for (const entry of windowEntries) {
      const priority = priorityIds.has(entry.id) ? 'selected' : 'normal';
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
      if (isGridModeRef.current) {
        const compact = makeGridPreviewImage(decoded);
        const cache = gridCacheRef.current;
        cache.delete(id);
        cache.set(id, { url, decoded: compact });
        while (cache.size > maxGridPreviewCache) {
          const oldest = cache.keys().next().value;
          if (oldest === undefined) break;
          cache.delete(oldest);
        }
        setGridCacheVersion((v) => v + 1);
      }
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
  }, [windowSignature, activeEntryId, requiredSignature, generation]);

  const resolveExportVisual = useCallback(
    async (
      entry: HistoryEntry,
      signal?: AbortSignal,
    ): Promise<LoadedFrameVisual> => {
      if (isGridModeRef.current) {
        const gridCached = gridCacheRef.current.get(entry.id);
        if (gridCached !== undefined) {
          return { kind: 'ready', ...gridCached.decoded };
        }
      }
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

  // Derive preview availability from the compact grid tile cache + shared
  // `images.ts` cache + full-res decoded bitmaps so every cached grid tile
  // stays ready across scrubbing/looping while presence transitions remain live.
  const visuals = useMemo(() => {
    const map = new Map<string, LoadedFrameVisual>();
    if (isGridMode) {
      for (const [id, cached] of gridCacheRef.current.entries()) {
        map.set(id, { kind: 'ready', ...cached.decoded });
      }
    }
    for (const entry of windowEntries) {
      const shared = readCachedImage(entry.id, entry.browser, browsers);
      if (shared.state === 'ready') {
        const ready = decodedReady.get(entry.id);
        if (ready?.url === shared.url) {
          map.set(entry.id, { kind: 'ready', ...ready.decoded });
        } else if (!map.has(entry.id)) {
          map.set(entry.id, { kind: 'loading' });
        }
      } else if (shared.state === 'loading') {
        if (!map.has(entry.id)) map.set(entry.id, { kind: 'loading' });
      } else {
        map.set(entry.id, toUnavailableVisual(shared, entry.browser, browsers));
      }
    }
    return map;
  }, [
    isGridMode,
    gridCacheVersion,
    windowEntries,
    decodedReady,
    browsers,
    cacheVersion,
  ]);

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
    gridWarmupReady: gridPlan.warmupReady,
    unavailable,
    cacheGeneration: generation,
    resolveExportVisual,
  };
}
