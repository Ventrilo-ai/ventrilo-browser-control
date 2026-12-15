// Page-side video operations (`seek_video`, `inspect_video`, `sample_video`),
// detached media decoding, external subtitle discovery/loading, and
// contact-sheet rendering. Closure-owned DOM capture state stays in `page.ts`
// and is passed in via `VideoPageHost`.

import {
  VIDEO_MAX_CHAPTERS,
  VIDEO_MAX_CHAPTER_TEXT_CHARS,
  VIDEO_MAX_CUE_TEXT_CHARS,
  VIDEO_MAX_RANGES,
  VIDEO_MAX_SAMPLE_COUNT,
  VIDEO_MAX_TRACKS,
  type InspectVideoResult,
  type SampleVideoResult,
  type SampledVideoFrame,
  type VideoCue,
  type VideoTimeRange,
  type VideoTrackSummary,
} from '../../src/browser-bridge/index.ts';
import {
  connectPolicyState,
  documentLoads,
  observedSubtitleResources,
  recordedURL,
} from './document-loads.ts';
import {
  attributeOf,
  createDocumentElement,
  ofDocument,
  ofElement,
  ofNode,
  queryAll,
} from './element-members.ts';
import type { PageCommand, PageResult } from './messages.ts';
import {
  isCrossOriginPrivateBlocked,
  isSameTupleOrigin,
  readCapped,
  withPublicAddressSpace,
} from './snapshot/resource-rules.ts';
import { createUrlExclusionChecker } from './url-exclusions.ts';
import {
  classifySubtitleResource,
  dedupeSortedCues,
  inferTrackMetaFromUrl,
  isHlsMasterPlaylist,
  isMostlyThumbnailVtt,
  parseHlsMasterSubtitleTracks,
  parseHlsMediaPlaylist,
  parseSubtitlePayload,
  parseThumbnailCue,
  parseVttTimestampMap,
  pickThumbnailCue,
  selectHlsSubtitleSegments,
  type HlsMediaSegment,
  type HlsSubtitleTrack,
  type ObservedSubtitleResource,
  type ParsedThumbnailCue,
  type RawTimedCue,
} from './video-subtitles.ts';

export type TrackLoadStatus = 'loaded' | 'empty' | 'error' | 'timeout';

export type VideoCoverMode = 'reject-strict' | 'reject-live' | 'report';

export interface ResolvedVideoTarget {
  readonly video: HTMLVideoElement;
  readonly fingerprint: string;
  readonly covered: boolean;
}

export interface VideoPageHost {
  readonly resolveVideoTarget: (
    command: {
      readonly captureId: string;
      readonly elementId: number;
      readonly x: number;
      readonly y: number;
    },
    coverMode: VideoCoverMode,
  ) => ResolvedVideoTarget;
  readonly revalidateLiveVideo: (
    video: HTMLVideoElement,
    admittedSrc: string,
    admittedFingerprint: string,
    x: number,
    y: number,
  ) => string | null;
  readonly isVideoConnected: (video: HTMLVideoElement) => boolean;
  readonly isVideoUnchanged: (
    video: HTMLVideoElement,
    expectedFingerprint: string,
  ) => boolean;
  readonly markInputInvoked: () => void;
  readonly discardCapture: () => void;
  readonly videoLoadingError: (message: string) => Error;
  readonly observedSubtitleResources?: () => readonly ObservedSubtitleResource[];
}

export interface VideoSupport {
  readonly seekVideo: (
    host: VideoPageHost,
    command: Extract<PageCommand, { type: 'seek-video' }>,
  ) => Promise<Extract<PageResult, { type: 'sought-video' }>>;
  readonly inspectVideo: (
    host: VideoPageHost,
    command: Extract<PageCommand, { type: 'inspect-video' }>,
  ) => Promise<Extract<PageResult, { type: 'inspected-video' }>>;
  readonly sampleVideo: (
    host: VideoPageHost,
    command: Extract<PageCommand, { type: 'sample-video' }>,
  ) => Promise<Extract<PageResult, { type: 'sampled-video' }>>;
}

export type FetchSubtitleTextResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly contentType: string;
      readonly finalUrl?: string;
    }
  | {
      readonly ok: false;
      readonly status: 'error' | 'timeout';
    };

export type FetchSubtitleText = (
  url: string,
  untilMs: number,
) => Promise<FetchSubtitleTextResult>;

export interface ExternalSubtitleTrack {
  readonly url: string;
  readonly format: 'vtt' | 'srt' | 'ttml' | 'hls-media';
  readonly label: string;
  readonly language: string;
  readonly isDefault: boolean;
  readonly isForced: boolean;
  readonly cachedSegments?: readonly HlsMediaSegment[];
  readonly hasSkippedSegments?: boolean;
}

export interface NativeTrackMatchCandidate {
  readonly index: number;
  readonly kind: string;
  readonly label: string;
  readonly language: string;
  readonly hasTrackElement: boolean;
  readonly cueCount: number | null;
}

const MAX_MANIFEST_PROBES = 6;
const MAX_DIRECT_SUBTITLE_PROBES = 6;
const MAX_HLS_SEGMENTS_PER_CALL = 24;
const HLS_FETCH_CONCURRENCY = 3;
const SUBTITLE_SEGMENT_EXTENSION = /\.(?:vtt|webvtt|srt|ttml|dfxp|xml)$/iu;

const MAX_SPRITE_BYTES = 8 * 1024 * 1024;
const MAX_SPRITE_PIXELS = 32_000_000;
const MAX_SUBTITLE_BYTES = 2 * 1024 * 1024;
const MAX_CONTACT_SHEET_PIXELS = 1_400_000;
const MAX_CONTACT_SHEET_BASE64_CHARS = 4_000_000;
const MAX_CONFIRMED_THUMBNAIL_VTTS = 64;

const confirmedThumbnailVttsByDoc = new WeakMap<Document, Set<string>>();

function getConfirmedThumbnailVtts(): Set<string> {
  let set = confirmedThumbnailVttsByDoc.get(document);
  if (set === undefined) {
    set = new Set();
    confirmedThumbnailVttsByDoc.set(document, set);
  }
  return set;
}

function rememberThumbnailVtt(url: string): void {
  const set = getConfirmedThumbnailVtts();
  if (set.size < MAX_CONFIRMED_THUMBNAIL_VTTS) set.add(url);
}

function isSchemeAllowedForDocument(parsed: URL): boolean {
  if (parsed.protocol === 'https:') return true;
  if (parsed.protocol !== 'http:') return false;
  const locationProtocol = window.location.protocol;
  const originProtocol = URL.parse(window.origin)?.protocol;
  if (locationProtocol === 'https:' || originProtocol === 'https:')
    return false;
  if (locationProtocol !== 'http:' && originProtocol !== 'http:') return false;
  const baseUrl = URL.parse(ofNode(document, 'baseURI'));
  return baseUrl?.protocol === 'http:';
}

function isUrlDisallowedByPolicy(url: string): boolean {
  const record = documentLoads(window);
  const state = connectPolicyState(record, url);
  if (state === 'refused') return true;
  // A tab kept open across an extension update has a pre-update load record
  // that did not capture `connect-src` refusals; fail closed rather than
  // reading URLs the page's policy may have refused.
  if (record !== undefined && state === 'untracked') return true;
  return false;
}

function validatedFinalResponseUrl(
  requested: URL,
  responseUrl: string | undefined,
): string | null {
  if (responseUrl === undefined || responseUrl === '') return requested.href;
  const finalParsed = URL.parse(responseUrl);
  if (finalParsed === null || !isSchemeAllowedForDocument(finalParsed))
    return null;
  if (requested.protocol === 'https:' && finalParsed.protocol !== 'https:')
    return null;
  if (isCrossOriginPrivateBlocked(finalParsed, window.origin)) return null;
  if (isUrlDisallowedByPolicy(finalParsed.href)) return null;
  return finalParsed.href;
}

// Checks whether `target` is the sole `<video>` in the document (including open
// shadow roots and detecting when `target` lives inside a closed shadow root
// alongside another video). Fails closed if the shadow-root traversal cap is
// exceeded.
function hasSingleVideoInDocument(target: HTMLVideoElement): boolean {
  const maxRoots = 256;
  const state = { videoCount: 0, visitedRoots: 0, sawTarget: false };
  const visitRoot = (root: Document | ShadowRoot): boolean => {
    state.visitedRoots += 1;
    if (state.visitedRoots > maxRoots) return false;
    for (const el of queryAll(root, 'video')) {
      state.videoCount += 1;
      if (el === target) state.sawTarget = true;
      if (state.videoCount > 1) return false;
    }
    for (const el of queryAll(root, '*')) {
      const shadow = ofElement(el, 'shadowRoot');
      if (
        typeof ShadowRoot === 'function' &&
        shadow instanceof ShadowRoot &&
        !visitRoot(shadow)
      )
        return false;
    }
    return true;
  };
  if (!visitRoot(document)) return false;
  return state.sawTarget || state.videoCount === 0;
}

interface DisplayTimedCue extends RawTimedCue {
  readonly clipped: boolean;
}

interface ContactSheet {
  readonly canvas: OffscreenCanvas;
  readonly ctx: OffscreenCanvasRenderingContext2D;
  readonly width: number;
  readonly height: number;
  readonly cols: number;
  readonly rows: number;
  readonly pad: number;
  readonly headerH: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
}

interface SheetCell {
  readonly x: number;
  readonly y: number;
}

interface ExternalTrackBinding {
  readonly external: ExternalSubtitleTrack;
  readonly nativeIndex: number | null;
  dropped: boolean;
  status: TrackLoadStatus | undefined;
  cueCount: number | null;
}

function finiteNonNegative(value: number): number | null {
  return Number.isFinite(value) ? Math.max(0, value) : null;
}

function isTimeoutOrAbortError(cause: unknown): boolean {
  return (
    cause instanceof Error &&
    (cause.name === 'TimeoutError' || cause.name === 'AbortError')
  );
}

function isSameAdmittedVideo(
  host: VideoPageHost,
  video: HTMLVideoElement,
  admittedFingerprint: string,
  admittedSrc: string,
): boolean {
  return (
    host.isVideoUnchanged(video, admittedFingerprint) &&
    video.currentSrc === admittedSrc
  );
}

function trackElementMap(
  video: HTMLVideoElement,
): ReadonlyMap<TextTrack, HTMLTrackElement> {
  const map = new Map<TextTrack, HTMLTrackElement>();
  for (const el of video.querySelectorAll('track')) map.set(el.track, el);
  return map;
}

function trackOutOfRangeError(track: number, count: number): Error {
  return new Error(
    `Requested track index ${String(track)} is out of range (video has ${String(count)} text tracks).`,
  );
}

function isVideoLoading(video: HTMLVideoElement): boolean {
  if (video.networkState === HTMLMediaElement.NETWORK_LOADING) return true;
  return (
    attributeOf(video, 'loading')?.toLowerCase() === 'lazy' &&
    video.networkState === HTMLMediaElement.NETWORK_IDLE &&
    video.currentSrc === '' &&
    (video.autoplay || video.preload !== 'none')
  );
}

async function waitForVideoSeek(
  target: HTMLVideoElement,
  seconds: number,
  untilMs: number,
  beforeAssign?: () => void,
): Promise<void> {
  const remainingMs = untilMs - Date.now();
  if (remainingMs <= 0)
    throw new Error('The video seek budget expired before seeking.');

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      target.removeEventListener('seeked', onSeeked);
      target.removeEventListener('error', onFailed);
      target.removeEventListener('emptied', onFailed);
      target.removeEventListener('abort', onFailed);
    };
    const onSeeked = (): void => {
      // Ignore a stale `seeked` queued by an earlier page seek while our own
      // seek is still in progress.
      if (settled || target.seeking) return;
      settled = true;
      cleanup();
      if (Date.now() > untilMs) {
        reject(
          new Error(
            'The video seek finished after the operation budget expired.',
          ),
        );
        return;
      }
      resolve();
    };
    const onFailed = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('The video failed or reset while seeking.'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new Error('The video seek did not finish within the operation budget.'),
      );
    }, remainingMs);
    target.addEventListener('seeked', onSeeked);
    target.addEventListener('error', onFailed, { once: true });
    target.addEventListener('emptied', onFailed, { once: true });
    target.addEventListener('abort', onFailed, { once: true });
    beforeAssign?.();
    try {
      target.currentTime = seconds;
    } catch (cause) {
      settled = true;
      cleanup();
      reject(
        cause instanceof Error
          ? cause
          : new Error('The video time could not be set.', { cause }),
      );
      return;
    }
    if (
      !target.seeking &&
      target.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
    )
      onSeeked();
  });
}

function requireVideoDuration(
  target: HTMLVideoElement,
  loadingSource: HTMLVideoElement,
  verb: 'seek' | 'sample',
  videoLoadingError: (message: string) => Error,
): number {
  if (target.readyState < HTMLMediaElement.HAVE_METADATA) {
    if (isVideoLoading(loadingSource))
      throw videoLoadingError(
        `The video is still loading and has no data to ${verb} yet.`,
      );
    throw new Error(`The video has no loaded media data to ${verb}.`);
  }
  const duration = target.duration;
  if (Number.isNaN(duration)) {
    if (isVideoLoading(loadingSource))
      throw videoLoadingError(
        'The video is still loading and has no duration yet.',
      );
    throw new Error(`The video has no loaded media data to ${verb}.`);
  }
  if (verb === 'seek') {
    if (!Number.isFinite(duration))
      throw new Error(
        'This video has an unbounded or live duration and cannot be seeked by time.',
      );
  } else if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(
      'This video has an unbounded or zero duration and cannot be sampled by time.',
    );
  }
  return duration;
}

function requireVideoSeekable(
  target: HTMLVideoElement,
  loadingSource: HTMLVideoElement,
  videoLoadingError: (message: string) => Error,
): void {
  if (target.seekable.length > 0) return;
  if (isVideoLoading(loadingSource))
    throw videoLoadingError(
      'The video is still loading and has no seekable data yet.',
    );
  throw new Error('The video has no seekable media data.');
}

function classifyVideoSource(
  video: HTMLVideoElement,
): 'none' | 'blob' | 'same-origin' | 'cross-origin' | 'other' {
  const src = video.currentSrc;
  if (src === '') return 'none';
  const parsed = URL.parse(src, ofNode(document, 'baseURI'));
  if (parsed === null) return 'other';
  if (parsed.protocol === 'blob:') return 'blob';
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return isSameTupleOrigin(parsed, window.origin)
      ? 'same-origin'
      : 'cross-origin';
  }
  return 'other';
}

function capText(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  return raw.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/u, '');
}

function cleanCueText(raw: string): string {
  return raw
    .replace(/<[^>]{1,120}>/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function formatTimestamp(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const totalTenths = Math.round(clamped * 10);
  const tenths = totalTenths % 10;
  const totalSeconds = Math.floor(totalTenths / 10);
  const secs = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const mins = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  const secStr = `${String(secs).padStart(2, '0')}.${String(tenths)}`;
  if (hours > 0)
    return `${String(hours)}:${String(mins).padStart(2, '0')}:${secStr}`;
  return `${String(mins)}:${secStr}`;
}

function readRawTrackCues(track: TextTrack): readonly RawTimedCue[] {
  const cueList = track.cues;
  if (cueList === null) return [];
  const out: RawTimedCue[] = [];
  for (const cue of Array.from(cueList)) {
    const rawText: unknown = Reflect.get(cue, 'text');
    if (typeof rawText !== 'string') continue;
    if (!Number.isFinite(cue.startTime) || !Number.isFinite(cue.endTime))
      continue;
    const start = Math.max(0, cue.startTime);
    const end = Math.max(start, cue.endTime);
    out.push({ start, end, text: rawText });
  }
  return out;
}

function formatDisplayCues(
  raw: readonly RawTimedCue[],
  maxTextChars: number,
): readonly DisplayTimedCue[] {
  const out: DisplayTimedCue[] = [];
  for (const cue of raw) {
    const normalized = cleanCueText(cue.text);
    const clipped = normalized.length > maxTextChars;
    const cleaned = capText(normalized, maxTextChars);
    if (cleaned === '') continue;
    const prev = out[out.length - 1];
    if (
      prev?.start === cue.start &&
      prev.end === cue.end &&
      prev.text === cleaned
    )
      continue;
    out.push({ start: cue.start, end: cue.end, text: cleaned, clipped });
  }
  return out;
}

async function extractTrackCues(
  track: TextTrack,
  trackElement: HTMLTrackElement | undefined,
  untilMs: number,
): Promise<{
  readonly cues: readonly RawTimedCue[];
  readonly status: TrackLoadStatus;
}> {
  const originalMode = track.mode;
  if (originalMode === 'disabled' && Date.now() >= untilMs) {
    return { cues: [], status: 'timeout' };
  }
  let timedOut = false;
  try {
    if (originalMode === 'disabled') {
      track.mode = 'hidden';
    }
    const waitMs = Math.min(2_500, Math.max(0, untilMs - Date.now()));
    const hasPendingLoad =
      trackElement !== undefined
        ? trackElement.readyState !== HTMLTrackElement.LOADED &&
          trackElement.readyState !== HTMLTrackElement.ERROR
        : originalMode === 'disabled';
    const needsWait =
      (track.cues === null || track.cues.length === 0) && hasPendingLoad;
    if (needsWait && waitMs > 0) {
      timedOut = await new Promise<boolean>((resolve) => {
        let done = false;
        const finish = (isTimeout: boolean): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          clearInterval(poll);
          trackElement?.removeEventListener('load', onSettled);
          trackElement?.removeEventListener('error', onSettled);
          resolve(isTimeout);
        };
        const onSettled = (): void => {
          finish(false);
        };
        const timer = setTimeout(() => {
          finish(true);
        }, waitMs);
        const poll = setInterval(() => {
          if (
            (track.cues !== null && track.cues.length > 0) ||
            (trackElement !== undefined &&
              (trackElement.readyState === HTMLTrackElement.LOADED ||
                trackElement.readyState === HTMLTrackElement.ERROR))
          )
            finish(false);
        }, 50);
        trackElement?.addEventListener('load', onSettled, { once: true });
        trackElement?.addEventListener('error', onSettled, { once: true });
      });
    } else if (needsWait) {
      timedOut = true;
    }
    const cues = readRawTrackCues(track);
    if (trackElement?.readyState === HTMLTrackElement.ERROR) {
      return { cues, status: 'error' };
    }
    if (cues.length > 0) {
      return { cues, status: 'loaded' };
    }
    if (timedOut) {
      return { cues, status: 'timeout' };
    }
    return { cues, status: 'empty' };
  } finally {
    if (originalMode === 'disabled' && track.mode === 'hidden') {
      try {
        track.mode = originalMode;
      } catch {
        // Ignore track mode restoration failure if the element detached.
      }
    }
  }
}

function readTimeRanges(ranges: TimeRanges): VideoTimeRange[] {
  const out: VideoTimeRange[] = [];
  const count = Math.min(ranges.length, VIDEO_MAX_RANGES);
  for (let i = 0; i < count; i++) {
    const s = ranges.start(i);
    const e = ranges.end(i);
    if (Number.isFinite(s) && Number.isFinite(e))
      out.push({ start: Math.max(0, s), end: Math.max(0, e) });
  }
  return out;
}

async function extractThumbnailCues(
  video: HTMLVideoElement,
  untilMs: number,
): Promise<{
  readonly cues: readonly ParsedThumbnailCue[];
  readonly statusByIndex: ReadonlyMap<number, TrackLoadStatus>;
  readonly countByIndex: ReadonlyMap<number, number>;
  readonly lastFailure: TrackLoadStatus | null;
}> {
  const elementByTrack = trackElementMap(video);
  const statusByIndex = new Map<number, TrackLoadStatus>();
  const countByIndex = new Map<number, number>();
  let lastFailure: TrackLoadStatus | null = null;
  const count = Math.min(video.textTracks.length, VIDEO_MAX_TRACKS);
  for (let i = 0; i < count; i++) {
    const track = video.textTracks[i];
    if (track?.kind !== 'metadata') continue;
    const trackEl = elementByTrack.get(track);
    const extracted = await extractTrackCues(track, trackEl, untilMs);
    statusByIndex.set(i, extracted.status);
    if (extracted.cues.length > 0) countByIndex.set(i, extracted.cues.length);
    if (extracted.status === 'error' || extracted.status === 'timeout') {
      lastFailure = extracted.status;
    }
    if (extracted.cues.length === 0) continue;
    const baseUrl =
      trackEl !== undefined && trackEl.src !== ''
        ? trackEl.src
        : ofNode(document, 'baseURI');
    const parsed: ParsedThumbnailCue[] = [];
    for (const cue of extracted.cues) {
      const item = parseThumbnailCue(cue, baseUrl);
      if (item !== null) parsed.push(item);
    }
    if (parsed.length > 0) {
      return {
        cues: parsed,
        statusByIndex,
        countByIndex,
        lastFailure: null,
      };
    }
  }
  return { cues: [], statusByIndex, countByIndex, lastFailure };
}

function computeSampleTimes(
  command: Pick<
    Extract<PageCommand, { type: 'sample-video' }>,
    'timestamps' | 'start' | 'end' | 'count'
  >,
  duration: number,
): number[] {
  if (command.timestamps !== undefined) {
    if (
      command.timestamps.length < 1 ||
      command.timestamps.length > VIDEO_MAX_SAMPLE_COUNT
    )
      throw new Error(
        `timestamps must contain between 1 and ${String(VIDEO_MAX_SAMPLE_COUNT)} entries.`,
      );
    for (const t of command.timestamps) {
      if (!Number.isFinite(t) || t < 0 || t > duration)
        throw new Error(
          `Requested timestamp (${String(t)}s) is outside the video duration (${String(duration)}s).`,
        );
    }
    return [...command.timestamps];
  }
  const count = command.count ?? 6;
  if (!Number.isInteger(count) || count < 1 || count > VIDEO_MAX_SAMPLE_COUNT)
    throw new Error(
      `count must be an integer between 1 and ${String(VIDEO_MAX_SAMPLE_COUNT)}.`,
    );
  if (command.start === undefined && command.end === undefined) {
    return count === 1
      ? [duration / 2]
      : Array.from({ length: count }, (_, i) => ((i + 0.5) / count) * duration);
  }
  const start = command.start ?? 0;
  const end = command.end ?? duration;
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    end > duration ||
    start > end
  )
    throw new Error(
      `Requested range [${String(start)}s, ${String(end)}s] is invalid for video duration (${String(duration)}s).`,
    );
  return count === 1
    ? [start]
    : Array.from(
        { length: count },
        (_, i) => start + (i / (count - 1)) * (end - start),
      );
}

function createContactSheet(
  count: number,
  srcW: number,
  srcH: number,
  maxWidth: number,
): ContactSheet {
  const pad = 6;
  const headerH = 24;
  let cols = 4;
  if (count === 1) cols = 1;
  else if (count <= 4) cols = 2;
  else if (count <= 9) cols = 3;
  while (cols > 1 && Math.floor((maxWidth - pad * (cols + 1)) / cols) < 120) {
    cols -= 1;
  }
  const rows = Math.ceil(count / cols);
  let tileWidth = Math.max(
    40,
    Math.floor((maxWidth - pad * (cols + 1)) / cols),
  );
  const aspect = Math.min(4, Math.max(0.25, srcH / Math.max(1, srcW)));
  let tileHeight = Math.max(40, Math.round(tileWidth * aspect));
  const sheetWidth = (tw: number): number => pad + cols * (tw + pad);
  const sheetHeight = (th: number): number => pad + rows * (headerH + th + pad);
  let width = sheetWidth(tileWidth);
  let height = sheetHeight(tileHeight);
  if (width * height > MAX_CONTACT_SHEET_PIXELS) {
    const scale = Math.sqrt(MAX_CONTACT_SHEET_PIXELS / (width * height));
    tileWidth = Math.max(40, Math.floor(tileWidth * scale));
    tileHeight = Math.max(40, Math.floor(tileHeight * scale));
    width = sheetWidth(tileWidth);
    height = sheetHeight(tileHeight);
    while (
      width * height > MAX_CONTACT_SHEET_PIXELS &&
      (tileWidth > 40 || tileHeight > 40)
    ) {
      if (tileHeight >= tileWidth && tileHeight > 40) tileHeight -= 1;
      else if (tileWidth > 40) tileWidth -= 1;
      else tileHeight -= 1;
      width = sheetWidth(tileWidth);
      height = sheetHeight(tileHeight);
    }
  }
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (ctx === null)
    throw new Error('Could not initialize OffscreenCanvas for video sampling.');
  ctx.fillStyle = '#0b0f19';
  ctx.fillRect(0, 0, width, height);
  ctx.font = '600 13px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textBaseline = 'middle';
  return {
    canvas,
    ctx,
    width,
    height,
    cols,
    rows,
    pad,
    headerH,
    tileWidth,
    tileHeight,
  };
}

function beginSheetCell(sheet: ContactSheet, index: number): SheetCell {
  const col = index % sheet.cols;
  const row = Math.floor(index / sheet.cols);
  const x = sheet.pad + col * (sheet.tileWidth + sheet.pad);
  const y = sheet.pad + row * (sheet.headerH + sheet.tileHeight + sheet.pad);
  sheet.ctx.fillStyle = '#111827';
  sheet.ctx.fillRect(x, y, sheet.tileWidth, sheet.headerH);
  return { x, y };
}

function paintTileLabel(
  sheet: ContactSheet,
  cell: SheetCell,
  index: number,
  actualTime: number,
): void {
  sheet.ctx.fillStyle = '#f8fafc';
  sheet.ctx.fillText(
    `#${String(index + 1)}  ${formatTimestamp(actualTime)}`,
    cell.x + 8,
    cell.y + sheet.headerH / 2,
  );
}

function failedTileFrame(
  sheet: ContactSheet,
  cell: SheetCell,
  index: number,
  requestedTime: number,
  tag: string,
  error: string,
): SampledVideoFrame {
  sheet.ctx.fillStyle = '#fca5a5';
  sheet.ctx.fillText(
    `#${String(index + 1)}  ${formatTimestamp(requestedTime)}  (${tag})`,
    cell.x + 8,
    cell.y + sheet.headerH / 2,
  );
  sheet.ctx.fillStyle = '#2a1215';
  sheet.ctx.fillRect(
    cell.x,
    cell.y + sheet.headerH,
    sheet.tileWidth,
    sheet.tileHeight,
  );
  return {
    index,
    requested_time: requestedTime,
    actual_time: null,
    status: 'failed',
    error: capText(error, 512),
  };
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    chunks.push(
      String.fromCharCode(...bytes.subarray(offset, offset + 0x8000)),
    );
  }
  return btoa(chunks.join(''));
}

async function encodeContactSheet(
  canvas: OffscreenCanvas,
  untilMs: number,
): Promise<string> {
  if (Date.now() >= untilMs)
    throw new Error(
      'The video sampling budget expired before encoding the contact sheet.',
    );
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  const png = await blobToBase64(blob);
  if (png.length > MAX_CONTACT_SHEET_BASE64_CHARS)
    throw new Error(
      'Sampled contact sheet exceeded the maximum image size; reduce count or max_width.',
    );
  return png;
}

async function readResponseBytesBounded(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | 'too-large'> {
  if (response.body !== null && typeof response.body.getReader === 'function') {
    return await readCapped(response.body, maxBytes);
  }
  const buffer = await response.arrayBuffer();
  return buffer.byteLength > maxBytes ? 'too-large' : new Uint8Array(buffer);
}

async function fetchSpriteBitmap(
  url: string,
  timeoutMs: number,
  isExcluded: (url: string) => Promise<boolean>,
): Promise<
  | { readonly ok: true; readonly bitmap: ImageBitmap }
  | { readonly ok: false; readonly error: string }
> {
  const parsed = URL.parse(url);
  if (parsed === null || !isSchemeAllowedForDocument(parsed)) {
    return {
      ok: false,
      error: 'Thumbnail sprite URL violates scheme policy.',
    };
  }
  if (isCrossOriginPrivateBlocked(parsed, window.origin)) {
    return {
      ok: false,
      error: 'Thumbnail sprite URL targets a private network address.',
    };
  }
  if (isUrlDisallowedByPolicy(parsed.href)) {
    return {
      ok: false,
      error: 'Thumbnail sprite image was refused by page policy.',
    };
  }
  const deadline = Date.now() + Math.max(1, timeoutMs);
  if (await isExcluded(parsed.href)) {
    return {
      ok: false,
      error: 'Thumbnail sprite image is excluded by page exclusions.',
    };
  }
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    return { ok: false, error: 'Thumbnail sprite fetch timed out.' };
  }
  const init = withPublicAddressSpace(
    {
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: AbortSignal.timeout(Math.max(1, remainingMs)),
    },
    parsed,
    window.origin,
  );
  try {
    const response = await fetch(parsed.href, init);
    if (!response.ok) {
      await response.body?.cancel();
      return {
        ok: false,
        error: `Thumbnail sprite HTTP ${String(response.status)}.`,
      };
    }
    const finalUrl = validatedFinalResponseUrl(parsed, response.url);
    if (
      finalUrl === null ||
      (finalUrl !== parsed.href && (await isExcluded(finalUrl)))
    ) {
      await response.body?.cancel();
      return {
        ok: false,
        error: 'Thumbnail sprite redirect violated scheme or page policy.',
      };
    }
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_SPRITE_BYTES) {
      await response.body?.cancel();
      return {
        ok: false,
        error: 'Thumbnail sprite image exceeds 8 MiB limit.',
      };
    }
    const bytes = await readResponseBytesBounded(response, MAX_SPRITE_BYTES);
    if (bytes === 'too-large') {
      return {
        ok: false,
        error: 'Thumbnail sprite image exceeds 8 MiB limit.',
      };
    }
    const blob = new Blob([bytes], {
      type: response.headers.get('content-type') ?? '',
    });
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(blob);
    } catch {
      return {
        ok: false,
        error: 'Thumbnail sprite image could not be decoded.',
      };
    }
    if (bitmap.width * bitmap.height > MAX_SPRITE_PIXELS) {
      bitmap.close();
      return {
        ok: false,
        error: 'Thumbnail sprite image exceeds maximum pixel dimensions.',
      };
    }
    return { ok: true, bitmap };
  } catch (cause) {
    if (isTimeoutOrAbortError(cause)) {
      return { ok: false, error: 'Thumbnail sprite fetch timed out.' };
    }
    return {
      ok: false,
      error: 'Thumbnail sprite image could not be loaded with CORS.',
    };
  }
}

function drawThumbnailTile(
  sheet: ContactSheet,
  bmp: ImageBitmap,
  index: number,
  reqTime: number,
  cue: ParsedThumbnailCue,
): SampledVideoFrame {
  const cell = beginSheetCell(sheet, index);
  if (
    cue.hasRect &&
    (cue.sx + cue.sw > bmp.width || cue.sy + cue.sh > bmp.height)
  ) {
    return failedTileFrame(
      sheet,
      cell,
      index,
      reqTime,
      'bad crop',
      'Thumbnail crop exceeds sprite image dimensions.',
    );
  }
  if (cue.hasRect) {
    sheet.ctx.drawImage(
      bmp,
      cue.sx,
      cue.sy,
      cue.sw,
      cue.sh,
      cell.x,
      cell.y + sheet.headerH,
      sheet.tileWidth,
      sheet.tileHeight,
    );
  } else {
    sheet.ctx.drawImage(
      bmp,
      cell.x,
      cell.y + sheet.headerH,
      sheet.tileWidth,
      sheet.tileHeight,
    );
  }
  paintTileLabel(sheet, cell, index, cue.start);
  return {
    index,
    requested_time: reqTime,
    actual_time: cue.start,
    status: 'ok',
  };
}

function drawThumbnailSpriteTiles(
  sheet: ContactSheet,
  bmp: ImageBitmap,
  indices: readonly number[],
  requestedTimes: readonly number[],
  matched: readonly (ParsedThumbnailCue | null)[],
  frameByIndex: (SampledVideoFrame | undefined)[],
): number {
  let okCount = 0;
  for (const i of indices) {
    const reqTime = requestedTimes[i];
    const cue = matched[i] ?? null;
    if (reqTime === undefined || cue === null) continue;
    const frame = drawThumbnailTile(sheet, bmp, i, reqTime, cue);
    frameByIndex[i] = frame;
    if (frame.status === 'ok') okCount += 1;
  }
  return okCount;
}

async function sampleThumbnailSheet(
  host: VideoPageHost,
  video: HTMLVideoElement,
  admittedFingerprint: string,
  command: Extract<PageCommand, { type: 'sample-video' }>,
): Promise<Extract<PageResult, { type: 'sampled-video' }>> {
  const admittedSrc = video.currentSrc;
  const originalTime = finiteNonNegative(video.currentTime) ?? 0;
  const encodeReserveMs = 800;
  const workUntilMs = command.untilMs - encodeReserveMs;
  const extracted = await extractThumbnailCues(video, workUntilMs);
  if (extracted.cues.length === 0) {
    if (extracted.lastFailure === 'error')
      throw new Error('The video thumbnail track failed to load.');
    if (extracted.lastFailure === 'timeout')
      throw new Error(
        'The video thumbnail track did not finish loading within the budget.',
      );
    throw new Error(
      'This video has no WebVTT thumbnail sprite track to sample.',
    );
  }
  const thumbCues = extracted.cues;
  const maxCueEnd = thumbCues.reduce((max, cue) => Math.max(max, cue.end), 0);
  const duration =
    Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : maxCueEnd;
  if (!Number.isFinite(duration) || duration <= 0)
    throw new Error('Could not determine video duration for thumbnail cues.');
  const requestedTimes = computeSampleTimes(command, duration);
  const matched = requestedTimes.map((t) => pickThumbnailCue(thumbCues, t));

  // Group tiles by sprite URL and stream one decoded ImageBitmap at a time so
  // peak decoded pixel memory stays bounded to a single sprite.
  const tilesByUrl = new Map<string, number[]>();
  for (let i = 0; i < matched.length; i++) {
    const cue = matched[i];
    if (cue === null || cue === undefined) continue;
    const list = tilesByUrl.get(cue.imageUrl);
    if (list === undefined) tilesByUrl.set(cue.imageUrl, [i]);
    else list.push(i);
  }

  let sheet: ContactSheet | null = null;
  let srcW = Math.max(160, Math.trunc(video.videoWidth));
  let srcH = Math.max(90, Math.trunc(video.videoHeight));
  const frameByIndex: (SampledVideoFrame | undefined)[] = Array.from(
    { length: requestedTimes.length },
    () => undefined,
  );
  const fetchErrors = new Map<string, string>();
  let succeededCount = 0;

  const isExcluded = createUrlExclusionChecker(command.urlCheckNonce);

  for (const [url, indices] of tilesByUrl) {
    const remainingMs = workUntilMs - Date.now();
    if (remainingMs <= 0) {
      fetchErrors.set(url, 'Sampling budget expired.');
      continue;
    }
    const fetched = await fetchSpriteBitmap(
      url,
      Math.min(4_000, remainingMs),
      isExcluded,
    );
    if (!fetched.ok) {
      fetchErrors.set(url, fetched.error);
      continue;
    }
    const bmp = fetched.bitmap;
    try {
      if (sheet === null) {
        const firstIdx = indices[0];
        const firstCue =
          firstIdx === undefined ? null : (matched[firstIdx] ?? null);
        srcW = firstCue?.hasRect === true ? firstCue.sw : bmp.width;
        srcH = firstCue?.hasRect === true ? firstCue.sh : bmp.height;
        sheet = createContactSheet(
          requestedTimes.length,
          srcW,
          srcH,
          command.maxWidth,
        );
      }
      succeededCount += drawThumbnailSpriteTiles(
        sheet,
        bmp,
        indices,
        requestedTimes,
        matched,
        frameByIndex,
      );
    } finally {
      bmp.close();
    }
  }

  if (sheet === null) {
    const firstReason =
      fetchErrors.values().next().value ??
      'No thumbnail cues cover the requested timestamps.';
    throw new Error(firstReason);
  }

  const frames: SampledVideoFrame[] = [];
  for (let i = 0; i < requestedTimes.length; i++) {
    const existing = frameByIndex[i];
    if (existing !== undefined) {
      frames.push(existing);
      continue;
    }
    const reqTime = requestedTimes[i];
    if (reqTime === undefined) continue;
    const cue = matched[i] ?? null;
    const cell = beginSheetCell(sheet, i);
    if (cue === null) {
      frames.push(
        failedTileFrame(
          sheet,
          cell,
          i,
          reqTime,
          'no cue',
          'No thumbnail cue covers this timestamp.',
        ),
      );
      continue;
    }
    const reason =
      fetchErrors.get(cue.imageUrl) ?? 'Thumbnail sprite unavailable.';
    const tag = reason.includes('budget') ? 'budget' : 'unavailable';
    frames.push(failedTileFrame(sheet, cell, i, reqTime, tag, reason));
  }

  if (succeededCount === 0) {
    const firstError =
      frames.find((f) => f.error !== undefined)?.error ??
      'No thumbnail frames could be sampled.';
    throw new Error(firstError);
  }
  if (!isSameAdmittedVideo(host, video, admittedFingerprint, admittedSrc)) {
    throw new Error('The pictured video changed while sampling thumbnails.');
  }
  const png = await encodeContactSheet(sheet.canvas, command.untilMs);
  if (!isSameAdmittedVideo(host, video, admittedFingerprint, admittedSrc)) {
    throw new Error('The pictured video changed while sampling thumbnails.');
  }
  const liveTime = finiteNonNegative(video.currentTime);
  const result: SampleVideoResult = {
    png,
    width: sheet.width,
    height: sheet.height,
    cols: sheet.cols,
    rows: sheet.rows,
    tile_width: sheet.tileWidth,
    tile_height: sheet.tileHeight,
    duration,
    original_time: originalTime,
    restored_time: liveTime,
    video_width: Math.max(1, srcW),
    video_height: Math.max(1, srcH),
    capture_method: 'vtt-thumbnails',
    input: 'not_sent',
    frames,
  };
  return {
    type: 'sampled-video',
    result,
    viewInvalidated: false,
  };
}

function appendMasterTracks(
  hlsTracks: readonly HlsSubtitleTrack[],
  discovered: ExternalSubtitleTrack[],
  seenTrackUrls: Set<string>,
): void {
  for (const t of hlsTracks) {
    if (seenTrackUrls.has(t.url) || discovered.length >= VIDEO_MAX_TRACKS)
      continue;
    seenTrackUrls.add(t.url);
    discovered.push({
      url: t.url,
      format: 'hls-media',
      label: t.label,
      language: t.language,
      isDefault: t.isDefault,
      isForced: t.isForced,
    });
  }
}

function hasSubtitleSegments(segments: readonly HlsMediaSegment[]): boolean {
  return segments.some((seg) => {
    const parsed = URL.parse(seg.url);
    return parsed !== null && SUBTITLE_SEGMENT_EXTENSION.test(parsed.pathname);
  });
}

function appendSegmentCues(
  parsed: readonly RawTimedCue[],
  collected: RawTimedCue[],
  start: number | undefined,
  end: number | undefined,
): { readonly cues: number; readonly chars: number } {
  let cues = 0;
  let chars = 0;
  for (const cue of parsed) {
    collected.push(cue);
    if (
      (start === undefined || cue.end >= start) &&
      (end === undefined || cue.start <= end)
    ) {
      cues += 1;
      chars += cue.text.length;
    }
  }
  return { cues, chars };
}

function primaryLanguage(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '') return '';
  const dash = trimmed.indexOf('-');
  return dash === -1 ? trimmed : trimmed.slice(0, dash);
}

/**
 * Matches a discovered external subtitle track to an existing empty JS-added
 * native `TextTrack` (`hasTrackElement === false`), avoiding duplicate track
 * listings when a player like hls.js registers an unloaded subtitle track.
 */
export function matchExternalToNativeTrack(
  external: ExternalSubtitleTrack,
  nativeTracks: readonly NativeTrackMatchCandidate[],
  claimedIndices: ReadonlySet<number>,
  totalExternalCount: number,
): number | null {
  const candidates = nativeTracks.filter(
    (entry) =>
      !claimedIndices.has(entry.index) &&
      !entry.hasTrackElement &&
      (entry.kind === 'subtitles' || entry.kind === 'captions') &&
      (entry.cueCount === null || entry.cueCount === 0),
  );
  if (candidates.length === 0) return null;

  const extLang = external.language.trim().toLowerCase();
  const extPrimary = primaryLanguage(external.language);
  const extLabel = external.label.trim().toLowerCase();

  if (extLang !== '') {
    const exactLang = candidates.find(
      (c) => c.language.trim().toLowerCase() === extLang,
    );
    if (exactLang !== undefined) return exactLang.index;
  }
  if (extLabel !== '') {
    const exactLabel = candidates.find(
      (c) => c.label.trim().toLowerCase() === extLabel,
    );
    if (exactLabel !== undefined) return exactLabel.index;
  }
  if (extPrimary !== '') {
    const primaryMatch = candidates.find(
      (c) => primaryLanguage(c.language) === extPrimary,
    );
    if (primaryMatch !== undefined) return primaryMatch.index;
  }
  if (candidates.length === 1 && totalExternalCount === 1) {
    return candidates[0]?.index ?? null;
  }
  return null;
}

/**
 * Probes observed HLS manifests and direct subtitle URLs (excluding native
 * `<track>` URLs) to build a bounded list of discovered subtitle tracks.
 */
export async function discoverExternalSubtitleTracks(options: {
  readonly resources: readonly ObservedSubtitleResource[];
  readonly excludeUrls: ReadonlySet<string>;
  readonly fetchText: FetchSubtitleText;
  readonly untilMs: number;
}): Promise<readonly ExternalSubtitleTrack[]> {
  const hlsCandidates: ObservedSubtitleResource[] = [];
  const directCandidates: {
    readonly url: string;
    readonly format: 'vtt' | 'srt' | 'ttml';
  }[] = [];
  const seenResourceUrls = new Set<string>();

  for (const res of options.resources) {
    if (options.excludeUrls.has(res.url) || seenResourceUrls.has(res.url))
      continue;
    const kind = classifySubtitleResource(res.url, res.contentType);
    if (kind === null) continue;
    seenResourceUrls.add(res.url);
    if (kind === 'hls') {
      if (hlsCandidates.length < MAX_MANIFEST_PROBES) hlsCandidates.push(res);
    } else if (directCandidates.length < MAX_DIRECT_SUBTITLE_PROBES) {
      directCandidates.push({ url: res.url, format: kind });
    }
  }

  const discovered: ExternalSubtitleTrack[] = [];
  const seenTrackUrls = new Set<string>();
  let foundMasterSubtitles = false;

  for (const candidate of hlsCandidates) {
    if (Date.now() >= options.untilMs || discovered.length >= VIDEO_MAX_TRACKS)
      break;
    if (foundMasterSubtitles) break;
    const fetched = await options.fetchText(candidate.url, options.untilMs);
    if (!fetched.ok) continue;

    const effectiveBaseUrl = fetched.finalUrl ?? candidate.url;
    if (isHlsMasterPlaylist(fetched.text)) {
      const hlsTracks = parseHlsMasterSubtitleTracks(
        fetched.text,
        effectiveBaseUrl,
      );
      if (hlsTracks.length > 0) {
        foundMasterSubtitles = true;
        appendMasterTracks(hlsTracks, discovered, seenTrackUrls);
      }
      continue;
    }

    const media = parseHlsMediaPlaylist(fetched.text, effectiveBaseUrl);
    if (
      !media.encrypted &&
      media.segments.length > 0 &&
      hasSubtitleSegments(media.segments) &&
      !seenTrackUrls.has(candidate.url)
    ) {
      seenTrackUrls.add(candidate.url);
      const inferred = inferTrackMetaFromUrl(candidate.url);
      discovered.push({
        url: candidate.url,
        format: 'hls-media',
        label: inferred.label,
        language: inferred.language,
        isDefault: false,
        isForced: false,
        cachedSegments: media.segments,
        ...(media.hasSkippedSegments === true
          ? { hasSkippedSegments: true }
          : {}),
      });
    }
  }

  const hasHlsSubtitles = discovered.some((t) => t.format === 'hls-media');
  const knownSegmentUrls = new Set<string>();
  for (const t of discovered) {
    for (const seg of t.cachedSegments ?? []) knownSegmentUrls.add(seg.url);
  }

  for (const direct of directCandidates) {
    if (
      seenTrackUrls.has(direct.url) ||
      knownSegmentUrls.has(direct.url) ||
      discovered.length >= VIDEO_MAX_TRACKS
    )
      continue;
    const inferred = inferTrackMetaFromUrl(direct.url);
    if (
      hasHlsSubtitles &&
      /^(?:(?:seg(?:ment)?|chunk|part|sub(?:title)?)[-_]?)?\d+\.(?:vtt|webvtt)$/iu.test(
        inferred.label,
      )
    )
      continue;
    seenTrackUrls.add(direct.url);
    discovered.push({
      url: direct.url,
      format: direct.format,
      label: inferred.label,
      language: inferred.language,
      isDefault: false,
      isForced: false,
    });
  }

  return discovered;
}

export interface ExternalTrackLoadResult {
  readonly cues: readonly RawTimedCue[];
  readonly status: TrackLoadStatus;
  readonly truncated: boolean;
  readonly thumbnailOnly: boolean;
}

function emptyExternalTrackResult(
  status: TrackLoadStatus,
  truncated = false,
  thumbnailOnly = false,
): ExternalTrackLoadResult {
  return { cues: [], status, truncated, thumbnailOnly };
}

/**
 * Loads timed cues for a single discovered external subtitle track (direct
 * WebVTT/SRT/TTML or HLS subtitle media playlist), respecting time windows,
 * segment budgets, and early-stop cue/character budgets.
 */
export async function loadExternalSubtitleTrack(options: {
  readonly track: ExternalSubtitleTrack;
  readonly fetchText: FetchSubtitleText;
  readonly start: number | undefined;
  readonly end: number | undefined;
  readonly maxCues: number;
  readonly maxChars: number;
  readonly untilMs: number;
}): Promise<ExternalTrackLoadResult> {
  const { track } = options;

  if (track.format !== 'hls-media') {
    if (Date.now() >= options.untilMs) {
      return emptyExternalTrackResult('timeout');
    }
    const fetched = await options.fetchText(track.url, options.untilMs);
    if (!fetched.ok) {
      return emptyExternalTrackResult(fetched.status);
    }
    const parsed = parseSubtitlePayload(
      fetched.text,
      track.format,
      fetched.contentType,
    );
    if (
      track.format === 'vtt' &&
      isMostlyThumbnailVtt(parsed, fetched.finalUrl ?? track.url)
    ) {
      return emptyExternalTrackResult('empty', false, true);
    }
    const cues = dedupeSortedCues(parsed);
    return {
      cues,
      status: cues.length > 0 ? 'loaded' : 'empty',
      truncated: false,
      thumbnailOnly: false,
    };
  }

  let segments = track.cachedSegments;
  let hasSkippedSegments = track.hasSkippedSegments === true;
  if (segments === undefined) {
    if (Date.now() >= options.untilMs) {
      return emptyExternalTrackResult('timeout');
    }
    const playlist = await options.fetchText(track.url, options.untilMs);
    if (!playlist.ok) {
      return emptyExternalTrackResult(playlist.status);
    }
    const parsedPlaylist = parseHlsMediaPlaylist(
      playlist.text,
      playlist.finalUrl ?? track.url,
    );
    if (parsedPlaylist.encrypted) {
      return emptyExternalTrackResult('error');
    }
    segments = parsedPlaylist.segments;
    hasSkippedSegments = parsedPlaylist.hasSkippedSegments === true;
  }

  if (segments.length === 0) {
    return emptyExternalTrackResult('empty', hasSkippedSegments);
  }

  const selection = selectHlsSubtitleSegments(
    segments,
    options.start,
    options.end,
    MAX_HLS_SEGMENTS_PER_CALL,
  );
  let truncated = selection.truncated || hasSkippedSegments;
  const collected: RawTimedCue[] = [];
  let inWindowCues = 0;
  let inWindowChars = 0;
  let lastFailure: 'error' | 'timeout' | null = null;
  let succeededSegments = 0;
  let basePtsOffset: number | null = null;

  for (let i = 0; i < selection.selected.length; i += HLS_FETCH_CONCURRENCY) {
    if (Date.now() >= options.untilMs) {
      truncated = true;
      lastFailure = 'timeout';
      break;
    }
    const batch = selection.selected.slice(i, i + HLS_FETCH_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (seg) => ({
        seg,
        fetched: await options.fetchText(seg.url, options.untilMs),
      })),
    );
    for (const { seg, fetched } of results) {
      if (!fetched.ok) {
        lastFailure = fetched.status;
        truncated = true;
        continue;
      }
      succeededSegments += 1;
      const hint = classifySubtitleResource(seg.url, fetched.contentType);
      const segFormat = hint === 'hls' ? null : hint;
      const rawMapOffset = parseVttTimestampMap(fetched.text);
      let segmentShift = 0;
      if (rawMapOffset !== null) {
        basePtsOffset ??= rawMapOffset;
        segmentShift = rawMapOffset - basePtsOffset;
      }
      const parsed = parseSubtitlePayload(
        fetched.text,
        segFormat,
        fetched.contentType,
        segmentShift,
      );
      const tally = appendSegmentCues(
        parsed,
        collected,
        options.start,
        options.end,
      );
      inWindowCues += tally.cues;
      inWindowChars += tally.chars;
    }
    const hasMoreBatches =
      i + HLS_FETCH_CONCURRENCY < selection.selected.length;
    if (
      hasMoreBatches &&
      (inWindowCues > options.maxCues || inWindowChars > options.maxChars)
    ) {
      truncated = true;
      break;
    }
  }

  const cues = dedupeSortedCues(collected);
  if (cues.length === 0 && succeededSegments === 0 && lastFailure !== null) {
    return emptyExternalTrackResult(lastFailure, truncated);
  }
  return {
    cues,
    status: cues.length > 0 ? 'loaded' : 'empty',
    truncated,
    thumbnailOnly: false,
  };
}

async function fetchSubtitleText(
  url: string,
  untilMs: number,
  isExcluded: (url: string) => Promise<boolean>,
): Promise<FetchSubtitleTextResult> {
  const parsed = URL.parse(url);
  if (parsed === null || !isSchemeAllowedForDocument(parsed))
    return { ok: false, status: 'error' };
  if (isCrossOriginPrivateBlocked(parsed, window.origin))
    return { ok: false, status: 'error' };
  if (isUrlDisallowedByPolicy(parsed.href))
    return { ok: false, status: 'error' };
  if (await isExcluded(parsed.href)) return { ok: false, status: 'error' };
  const remainingMs = untilMs - Date.now();
  if (remainingMs <= 0) return { ok: false, status: 'timeout' };
  const isSameOrigin = isSameTupleOrigin(parsed, window.origin);
  const init = withPublicAddressSpace(
    {
      mode: isSameOrigin ? 'same-origin' : 'cors',
      credentials: isSameOrigin ? 'same-origin' : 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: AbortSignal.timeout(Math.max(1, remainingMs)),
    },
    parsed,
    window.origin,
  );
  try {
    const response = await fetch(parsed.href, init);
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, status: 'error' };
    }
    const finalUrl = validatedFinalResponseUrl(parsed, response.url);
    if (
      finalUrl === null ||
      (finalUrl !== parsed.href && (await isExcluded(finalUrl)))
    ) {
      await response.body?.cancel();
      return { ok: false, status: 'error' };
    }
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_SUBTITLE_BYTES) {
      await response.body?.cancel();
      return { ok: false, status: 'error' };
    }
    const contentType = response.headers.get('content-type') ?? '';
    const bytes = await readResponseBytesBounded(response, MAX_SUBTITLE_BYTES);
    if (bytes === 'too-large') return { ok: false, status: 'error' };
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    return { ok: true, text, contentType, finalUrl };
  } catch (cause) {
    return {
      ok: false,
      status: isTimeoutOrAbortError(cause) ? 'timeout' : 'error',
    };
  }
}

function readObservedSubtitleResources(
  host: VideoPageHost,
): readonly ObservedSubtitleResource[] {
  if (host.observedSubtitleResources !== undefined)
    return host.observedSubtitleResources();
  const fallback =
    typeof performance !== 'undefined' &&
    typeof performance.getEntriesByType === 'function'
      ? performance.getEntriesByType('resource')
      : undefined;
  return observedSubtitleResources(documentLoads(window), fallback);
}

function collectNativeTrackUrls(
  targetVideo: HTMLVideoElement,
): ReadonlySet<string> {
  const urls = new Set<string>();
  const addElements = (elements: Iterable<Element>): void => {
    for (const el of elements) {
      const src: unknown = Reflect.get(el, 'src');
      if (typeof src !== 'string' || src === '') continue;
      const resolved = URL.parse(src, ofNode(document, 'baseURI'));
      if (resolved === null) continue;
      const normalized = recordedURL(resolved.href);
      if (normalized !== null) urls.add(normalized);
    }
  };
  addElements(targetVideo.querySelectorAll('track'));
  addElements(queryAll(document, 'track'));
  return urls;
}

async function resolveExternalSubtitles(options: {
  readonly host: VideoPageHost;
  readonly video: HTMLVideoElement;
  readonly command: Extract<PageCommand, { type: 'inspect-video' }>;
  readonly trackEntries: readonly {
    readonly index: number;
    readonly track: TextTrack;
    readonly element: HTMLTrackElement | undefined;
  }[];
  readonly cueCountByIndex: ReadonlyMap<number, number | null>;
  readonly selectedNativeIndex: number | undefined;
}): Promise<{
  readonly bindings: readonly ExternalTrackBinding[];
  readonly selectedBinding: ExternalTrackBinding | null;
  readonly cues: readonly DisplayTimedCue[];
  readonly truncated: boolean;
}> {
  const { host, video, command, trackEntries, cueCountByIndex } = options;
  const externalUntilMs = Math.min(command.untilMs, Date.now() + 4_000);
  const isExcluded = createUrlExclusionChecker(command.urlCheckNonce);
  const fetchText: FetchSubtitleText = (url, untilMs) =>
    fetchSubtitleText(url, untilMs, isExcluded);
  const nativeTrackUrls = collectNativeTrackUrls(video);
  const confirmedThumbs = getConfirmedThumbnailVtts();
  const excludeUrls = new Set(nativeTrackUrls);
  for (const url of confirmedThumbs) excludeUrls.add(url);
  const observedResources = readObservedSubtitleResources(host);
  let confirmedExcludedCount = 0;
  for (const resource of observedResources) {
    if (
      !nativeTrackUrls.has(resource.url) &&
      confirmedThumbs.has(resource.url)
    ) {
      confirmedExcludedCount += 1;
    }
  }
  const discovered = await discoverExternalSubtitleTracks({
    resources: observedResources,
    excludeUrls,
    fetchText,
    untilMs: externalUntilMs,
  });

  const bindings: ExternalTrackBinding[] = [];
  const claimedNative = new Set<number>();
  const nativeCandidates = trackEntries.map((entry) => ({
    index: entry.index,
    kind: entry.track.kind,
    label: entry.track.label,
    language: entry.track.language,
    hasTrackElement: entry.element !== undefined,
    cueCount: cueCountByIndex.get(entry.index) ?? null,
  }));
  const stableExternalCount = discovered.length + confirmedExcludedCount;
  let appendedCount = 0;
  for (const ext of discovered) {
    const matchedIndex = matchExternalToNativeTrack(
      ext,
      nativeCandidates,
      claimedNative,
      stableExternalCount,
    );
    if (
      matchedIndex === null &&
      trackEntries.length + appendedCount >= VIDEO_MAX_TRACKS
    ) {
      continue;
    }
    if (matchedIndex !== null) claimedNative.add(matchedIndex);
    else appendedCount += 1;
    bindings.push({
      external: ext,
      nativeIndex: matchedIndex,
      dropped: false,
      status: undefined,
      cueCount: null,
    });
  }

  const loadTrack = (
    track: ExternalSubtitleTrack,
  ): Promise<ExternalTrackLoadResult> =>
    loadExternalSubtitleTrack({
      track,
      fetchText,
      start: command.start,
      end: command.end,
      maxCues: command.maxCues,
      maxChars: command.maxChars,
      untilMs: externalUntilMs,
    });

  const appendedBindings = bindings.filter((b) => b.nativeIndex === null);
  const totalAvailableTracks = trackEntries.length + appendedBindings.length;

  if (command.track !== undefined) {
    if (command.track >= totalAvailableTracks) {
      throw trackOutOfRangeError(command.track, totalAvailableTracks);
    }
    const targetBinding =
      command.track < trackEntries.length
        ? bindings.find((b) => b.nativeIndex === command.track)
        : appendedBindings[command.track - trackEntries.length];
    if (targetBinding === undefined) {
      return { bindings, selectedBinding: null, cues: [], truncated: false };
    }
    const loaded = await loadTrack(targetBinding.external);
    targetBinding.status = loaded.status;
    const cues = loaded.thumbnailOnly
      ? []
      : formatDisplayCues(loaded.cues, VIDEO_MAX_CUE_TEXT_CHARS);
    targetBinding.cueCount = cues.length;
    return {
      bindings,
      selectedBinding: targetBinding,
      cues,
      truncated: loaded.truncated,
    };
  }

  // Rank discovered tracks by page-selected native match, default attribute,
  // non-forced status, and discovery order (no language-specific bias).
  const scoredBindings = bindings
    .map((binding, order) => {
      let score = 0;
      if (
        options.selectedNativeIndex !== undefined &&
        binding.nativeIndex === options.selectedNativeIndex
      )
        score += 12;
      if (binding.external.isDefault) score += 5;
      if (binding.external.format === 'hls-media') score += 4;
      if (!binding.external.isForced) score += 2;
      return { binding, score, order };
    })
    .toSorted((a, b) => b.score - a.score || a.order - b.order);

  let attempts = 0;
  for (const { binding } of scoredBindings) {
    if (attempts >= 3 || Date.now() >= externalUntilMs) break;
    attempts += 1;
    const loaded = await loadTrack(binding.external);
    if (loaded.thumbnailOnly) {
      rememberThumbnailVtt(binding.external.url);
      if (binding.nativeIndex === null) binding.dropped = true;
      continue;
    }
    binding.status = loaded.status;
    const cues = formatDisplayCues(loaded.cues, VIDEO_MAX_CUE_TEXT_CHARS);
    binding.cueCount = cues.length;
    return {
      bindings,
      selectedBinding: binding,
      cues,
      truncated: loaded.truncated,
    };
  }

  return { bindings, selectedBinding: null, cues: [], truncated: false };
}

export async function runSeekVideo(
  host: VideoPageHost,
  command: Extract<PageCommand, { type: 'seek-video' }>,
): Promise<Extract<PageResult, { type: 'sought-video' }>> {
  const { video } = host.resolveVideoTarget(command, 'reject-strict');
  const duration = requireVideoDuration(
    video,
    video,
    'seek',
    host.videoLoadingError,
  );
  if (
    !Number.isFinite(command.seconds) ||
    command.seconds < 0 ||
    command.seconds > duration
  )
    throw new Error(
      `The requested time (${String(command.seconds)}s) is outside the video duration (${String(duration)}s).`,
    );
  requireVideoSeekable(video, video, host.videoLoadingError);
  await waitForVideoSeek(video, command.seconds, command.untilMs, () => {
    host.markInputInvoked();
    host.discardCapture();
  });
  if (!host.isVideoConnected(video))
    throw new Error('The video was removed while seeking.');
  const finalDuration = video.duration;
  const finalTime = video.currentTime;
  if (!Number.isFinite(finalDuration) || !Number.isFinite(finalTime))
    throw new Error(
      'The video reported no finite duration or time after seeking.',
    );
  return {
    type: 'sought-video',
    currentTime: Math.max(0, finalTime),
    duration: Math.max(0, finalDuration),
  };
}

export async function runInspectVideo(
  host: VideoPageHost,
  command: Extract<PageCommand, { type: 'inspect-video' }>,
): Promise<Extract<PageResult, { type: 'inspected-video' }>> {
  const {
    video,
    fingerprint: admittedFingerprint,
    covered,
  } = host.resolveVideoTarget(command, 'report');
  const admittedSrc = video.currentSrc;
  const buffered = readTimeRanges(video.buffered);
  const seekable = readTimeRanges(video.seekable);
  const elementByTrack = trackElementMap(video);

  const trackCount = Math.min(video.textTracks.length, VIDEO_MAX_TRACKS);
  const trackEntries: {
    readonly index: number;
    readonly track: TextTrack;
    readonly element: HTMLTrackElement | undefined;
    readonly originalMode: TextTrackMode;
  }[] = [];
  for (let i = 0; i < trackCount; i++) {
    const track = video.textTracks[i];
    if (track === undefined) continue;
    trackEntries.push({
      index: i,
      track,
      element: elementByTrack.get(track),
      originalMode: track.mode,
    });
  }
  if (command.track !== undefined && command.track < 0)
    throw trackOutOfRangeError(command.track, trackEntries.length);

  let selectedEntry =
    command.track !== undefined ? trackEntries[command.track] : undefined;
  if (command.track === undefined) {
    const scored = trackEntries
      .filter(
        (entry) =>
          entry.track.kind === 'subtitles' ||
          entry.track.kind === 'captions' ||
          entry.track.kind === 'descriptions',
      )
      .map((entry) => {
        let score = 0;
        if (entry.track.kind === 'subtitles' || entry.track.kind === 'captions')
          score += 10;
        if (entry.track.cues !== null && entry.track.cues.length > 0)
          score += 8;
        if (entry.element?.default === true) score += 5;
        if (entry.originalMode === 'showing') score += 4;
        return { entry, score };
      })
      .toSorted((a, b) => b.score - a.score || a.entry.index - b.entry.index);
    selectedEntry = scored[0]?.entry;
  }

  const cueCountByIndex = new Map<number, number | null>();
  const statusByIndex = new Map<number, TrackLoadStatus>();
  for (const entry of trackEntries) {
    cueCountByIndex.set(
      entry.index,
      entry.track.cues === null ? null : entry.track.cues.length,
    );
  }

  let formattedCues: readonly DisplayTimedCue[] = [];
  if (selectedEntry !== undefined) {
    const extracted = await extractTrackCues(
      selectedEntry.track,
      selectedEntry.element,
      command.untilMs,
    );
    statusByIndex.set(selectedEntry.index, extracted.status);
    formattedCues = formatDisplayCues(extracted.cues, VIDEO_MAX_CUE_TEXT_CHARS);
    cueCountByIndex.set(selectedEntry.index, formattedCues.length);
  }

  let externalBindings: readonly ExternalTrackBinding[] = [];
  let selectedExternalBinding: ExternalTrackBinding | null = null;
  let externalTruncated = false;

  const singleVideoDocument = hasSingleVideoInDocument(video);
  const shouldDiscoverExternal =
    singleVideoDocument &&
    ((command.track !== undefined && command.track >= trackEntries.length) ||
      (command.track !== undefined &&
        selectedEntry !== undefined &&
        selectedEntry.element === undefined &&
        formattedCues.length === 0) ||
      (command.track === undefined && formattedCues.length === 0));

  if (shouldDiscoverExternal) {
    const external = await resolveExternalSubtitles({
      host,
      video,
      command,
      trackEntries,
      cueCountByIndex,
      selectedNativeIndex: selectedEntry?.index,
    });
    externalBindings = external.bindings;
    selectedExternalBinding = external.selectedBinding;
    if (external.selectedBinding !== null) {
      formattedCues = external.cues;
      externalTruncated = external.truncated;
    }
  } else if (
    command.track !== undefined &&
    command.track >= trackEntries.length
  ) {
    throw trackOutOfRangeError(command.track, trackEntries.length);
  }

  const chapterEntry = trackEntries.find(
    (entry) => entry.track.kind === 'chapters',
  );
  const chapters: VideoCue[] = [];
  if (chapterEntry !== undefined) {
    let chapterSource: readonly RawTimedCue[];
    if (chapterEntry === selectedEntry && selectedExternalBinding === null) {
      chapterSource = formattedCues;
    } else {
      const extracted = await extractTrackCues(
        chapterEntry.track,
        chapterEntry.element,
        command.untilMs,
      );
      statusByIndex.set(chapterEntry.index, extracted.status);
      chapterSource = formatDisplayCues(
        extracted.cues,
        VIDEO_MAX_CHAPTER_TEXT_CHARS,
      );
    }
    cueCountByIndex.set(chapterEntry.index, chapterSource.length);
    let chapterChars = 0;
    for (const ch of chapterSource.slice(0, VIDEO_MAX_CHAPTERS)) {
      const text = capText(ch.text, VIDEO_MAX_CHAPTER_TEXT_CHARS);
      if (chapterChars + text.length > 8_000) break;
      chapters.push({ start: ch.start, end: ch.end, text });
      chapterChars += text.length;
    }
  }

  const filteredCues = formattedCues.filter((cue) => {
    if (command.start !== undefined && cue.end < command.start) return false;
    if (command.end !== undefined && cue.start > command.end) return false;
    return true;
  });
  const boundedCues: VideoCue[] = [];
  let charCount = 0;
  let truncated = externalTruncated;
  for (const cue of filteredCues) {
    if (boundedCues.length >= command.maxCues) {
      truncated = true;
      break;
    }
    const remainingChars = command.maxChars - charCount;
    if (cue.text.length > remainingChars) {
      if (boundedCues.length === 0 && remainingChars > 0) {
        boundedCues.push({
          start: cue.start,
          end: cue.end,
          text: capText(cue.text, remainingChars),
        });
      }
      truncated = true;
      break;
    }
    boundedCues.push({
      start: cue.start,
      end: cue.end,
      text: cue.text,
    });
    if (cue.clipped) truncated = true;
    charCount += cue.text.length;
  }

  const thumbResult = await extractThumbnailCues(video, command.untilMs);
  for (const [idx, status] of thumbResult.statusByIndex) {
    if (!statusByIndex.has(idx)) statusByIndex.set(idx, status);
  }
  for (const [idx, count] of thumbResult.countByIndex) {
    cueCountByIndex.set(idx, count);
  }

  const hydratedByNativeIndex = new Map<number, ExternalTrackBinding>();
  for (const binding of externalBindings) {
    if (binding.nativeIndex !== null && !binding.dropped) {
      hydratedByNativeIndex.set(binding.nativeIndex, binding);
    }
  }

  const tracks: VideoTrackSummary[] = trackEntries.map((entry) => {
    const hydrated = hydratedByNativeIndex.get(entry.index);
    const status = hydrated?.status ?? statusByIndex.get(entry.index);
    const cueCount =
      hydrated?.cueCount ?? cueCountByIndex.get(entry.index) ?? null;
    return {
      index: entry.index,
      kind: capText(entry.track.kind, 64),
      label: capText(entry.track.label, 256),
      language: capText(entry.track.language, 256),
      mode: entry.originalMode,
      cue_count: cueCount,
      has_track_element: entry.element !== undefined,
      ...(status === undefined ? {} : { status }),
    };
  });

  let selectedTrackIndex: number | null =
    selectedExternalBinding?.nativeIndex ?? selectedEntry?.index ?? null;

  for (const binding of externalBindings) {
    if (binding.nativeIndex !== null || binding.dropped) continue;
    const index = tracks.length;
    if (binding === selectedExternalBinding) selectedTrackIndex = index;
    tracks.push({
      index,
      kind: 'subtitles',
      label: capText(binding.external.label, 256),
      language: capText(binding.external.language, 256),
      mode: 'disabled',
      cue_count: binding.cueCount,
      has_track_element: false,
      ...(binding.status === undefined ? {} : { status: binding.status }),
    });
  }

  if (!isSameAdmittedVideo(host, video, admittedFingerprint, admittedSrc)) {
    throw new Error('The pictured video changed while inspecting it.');
  }

  const rawDuration = video.duration;
  const rawCurrentTime = video.currentTime;
  const result: InspectVideoResult = {
    covered,
    current_time: finiteNonNegative(rawCurrentTime),
    duration: finiteNonNegative(rawDuration),
    live: rawDuration === Infinity,
    paused: video.paused,
    ended: video.ended,
    muted: video.muted,
    ready_state: video.readyState,
    network_state: video.networkState,
    loading: isVideoLoading(video),
    video_width: Math.max(0, Math.trunc(video.videoWidth)),
    video_height: Math.max(0, Math.trunc(video.videoHeight)),
    cross_origin:
      video.crossOrigin === null ? null : capText(video.crossOrigin, 64),
    source_kind: classifyVideoSource(video),
    buffered,
    seekable,
    tracks,
    selected_track: selectedTrackIndex,
    thumbnail_cues: thumbResult.cues.length,
    total_cues: filteredCues.length,
    truncated,
    cues: boundedCues,
    chapters,
  };
  return { type: 'inspected-video', result };
}

async function seekElementOnce(
  target: HTMLVideoElement,
  seconds: number,
  untilMs: number,
  beforeAssign?: () => void,
): Promise<number> {
  await waitForVideoSeek(target, seconds, untilMs, beforeAssign);
  const actual = target.currentTime;
  if (!Number.isFinite(actual))
    throw new Error('The video reported no finite time after seeking.');
  return Math.max(0, actual);
}

async function createDetachedVideoDecoder(
  source: string,
  crossOriginMode: string | null,
  untilMs: number,
): Promise<HTMLVideoElement> {
  const probe = createDocumentElement(document, 'video');
  if (crossOriginMode !== null) probe.crossOrigin = crossOriginMode;
  probe.muted = true;
  probe.preload = 'auto';
  const remainingMs = untilMs - Date.now();
  if (remainingMs <= 0)
    throw new Error('Budget expired before initializing video decoder.');
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        probe.removeEventListener('loadeddata', onReady);
        probe.removeEventListener('error', onError);
      };
      const onReady = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onError = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new Error(
            crossOriginMode !== null
              ? 'Cross-origin video did not allow CORS frame decoding.'
              : 'Detached video decoder failed to load media.',
          ),
        );
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('Detached video decoder timed out loading media.'));
      }, remainingMs);
      probe.addEventListener('loadeddata', onReady, { once: true });
      probe.addEventListener('error', onError, { once: true });
      probe.src = source;
    });
    return probe;
  } catch (cause) {
    probe.removeAttribute('src');
    probe.load();
    throw cause;
  }
}

function isSecurityError(cause: unknown): boolean {
  return cause instanceof Error && cause.name === 'SecurityError';
}

function isLiveVideoTainted(video: HTMLVideoElement): boolean {
  if (
    video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
    Math.trunc(video.videoWidth) <= 0 ||
    Math.trunc(video.videoHeight) <= 0
  )
    return false;
  const probeCanvas = new OffscreenCanvas(2, 2);
  const probeCtx = probeCanvas.getContext('2d', {
    willReadFrequently: true,
  });
  if (probeCtx === null) return false;
  try {
    probeCtx.drawImage(video, 0, 0, 2, 2);
    probeCtx.getImageData(0, 0, 1, 1);
    return false;
  } catch (cause) {
    if (isSecurityError(cause)) return true;
    throw cause;
  }
}

export async function runSampleVideo(
  host: VideoPageHost,
  command: Extract<PageCommand, { type: 'sample-video' }>,
): Promise<Extract<PageResult, { type: 'sampled-video' }>> {
  const { video, fingerprint: admittedFingerprint } = host.resolveVideoTarget(
    command,
    command.source === 'thumbnails' ? 'report' : 'reject-live',
  );
  if (command.source === 'thumbnails') {
    return await sampleThumbnailSheet(
      host,
      video,
      admittedFingerprint,
      command,
    );
  }

  const sampleStartedAt = Date.now();
  const wasPlaying = !video.paused;
  const admittedSrc = video.currentSrc;
  const originalTime = finiteNonNegative(video.currentTime) ?? 0;
  const sourceKind = classifyVideoSource(video);
  const remoteHttp =
    sourceKind === 'same-origin' || sourceKind === 'cross-origin';
  const needsCors = sourceKind === 'cross-origin' && video.crossOrigin === null;
  const hiddenUnloadedHttp =
    ofDocument(document, 'hidden') &&
    remoteHttp &&
    admittedSrc !== '' &&
    video.preload !== 'none' &&
    (video.readyState < HTMLMediaElement.HAVE_METADATA ||
      video.getVideoPlaybackQuality().totalVideoFrames === 0);

  const encodeReserveMs = 800;
  const decoderUntilMs = Math.min(
    command.untilMs - encodeReserveMs,
    Date.now() + 6_000,
  );
  let captureMethod: 'live' | 'cors-decoder' | 'hidden-decoder' = 'live';
  let activeVideo: HTMLVideoElement = video;
  let detachedProbe: HTMLVideoElement | null = null;
  if (needsCors || hiddenUnloadedHttp) {
    const probeCrossOrigin = needsCors ? 'anonymous' : video.crossOrigin;
    detachedProbe = await createDetachedVideoDecoder(
      admittedSrc,
      probeCrossOrigin,
      decoderUntilMs,
    );
    activeVideo = detachedProbe;
    captureMethod = needsCors ? 'cors-decoder' : 'hidden-decoder';
  }

  try {
    // Pre-seek canvas taint probe (e.g., same-origin URL redirecting to a cross-origin CDN)
    // so we never seek the live video before discovering pixels cannot be read.
    if (activeVideo === video && isLiveVideoTainted(video)) {
      if (!remoteHttp || admittedSrc === '') {
        throw new Error(
          'Video pixels are cross-origin tainted and cannot be sampled.',
        );
      }
      detachedProbe = await createDetachedVideoDecoder(
        admittedSrc,
        'anonymous',
        Math.min(command.untilMs - encodeReserveMs, Date.now() + 6_000),
      );
      activeVideo = detachedProbe;
      captureMethod = 'cors-decoder';
    }

    if (
      activeVideo !== video &&
      video.readyState >= HTMLMediaElement.HAVE_METADATA
    ) {
      const liveW = Math.trunc(video.videoWidth);
      const liveH = Math.trunc(video.videoHeight);
      const probeW = Math.trunc(activeVideo.videoWidth);
      const probeH = Math.trunc(activeVideo.videoHeight);
      if (liveW > 0 && liveH > 0 && (probeW !== liveW || probeH !== liveH)) {
        throw new Error(
          'Detached video decoder returned different dimensions than the pictured video.',
        );
      }
      const liveFinite = Number.isFinite(video.duration) && video.duration > 0;
      const probeFinite =
        Number.isFinite(activeVideo.duration) && activeVideo.duration > 0;
      if (
        (video.duration === Number.POSITIVE_INFINITY && probeFinite) ||
        (liveFinite &&
          probeFinite &&
          Math.abs(activeVideo.duration - video.duration) > 1.5)
      ) {
        throw new Error(
          'Detached video decoder returned a different duration than the pictured video.',
        );
      }
    }

    const duration = requireVideoDuration(
      activeVideo,
      video,
      'sample',
      host.videoLoadingError,
    );
    requireVideoSeekable(activeVideo, video, host.videoLoadingError);
    const videoWidth = Math.trunc(activeVideo.videoWidth);
    const videoHeight = Math.trunc(activeVideo.videoHeight);
    if (videoWidth <= 0 || videoHeight <= 0)
      throw new Error('The video has no decoded dimensions to sample.');

    const requestedTimes = computeSampleTimes(command, duration);
    const sheet = createContactSheet(
      requestedTimes.length,
      videoWidth,
      videoHeight,
      command.maxWidth,
    );
    const tile = new OffscreenCanvas(sheet.tileWidth, sheet.tileHeight);
    const tileCtx = tile.getContext('2d', { willReadFrequently: true });
    if (tileCtx === null)
      throw new Error(
        'Could not initialize OffscreenCanvas for video sampling.',
      );

    const restoreReserveMs =
      activeVideo === video && command.restoreTime ? 1_500 : 0;
    const tileLoopUntilMs =
      command.untilMs - encodeReserveMs - restoreReserveMs;

    const frames: SampledVideoFrame[] = [];
    let succeededCount = 0;
    const sampleState: {
      liveTargetError: string | null;
      taintError: string | null;
      liveInputSent: boolean;
    } = { liveTargetError: null, taintError: null, liveInputSent: false };

    const captureSingleTile = async (
      index: number,
      reqTime: number,
      cell: SheetCell,
      verifyTaint: boolean,
    ): Promise<SampledVideoFrame> => {
      if (activeVideo === video) {
        const invalid = host.revalidateLiveVideo(
          video,
          admittedSrc,
          admittedFingerprint,
          command.x,
          command.y,
        );
        if (invalid !== null) {
          sampleState.liveTargetError = invalid;
          throw new Error(invalid);
        }
      }
      const frameUntilMs = Math.min(tileLoopUntilMs, Date.now() + 4_000);
      const actualTime = await seekElementOnce(
        activeVideo,
        reqTime,
        frameUntilMs,
        activeVideo === video
          ? () => {
              sampleState.liveInputSent = true;
              host.markInputInvoked();
            }
          : undefined,
      );
      if (
        activeVideo === video &&
        (!host.isVideoConnected(video) || video.currentSrc !== admittedSrc)
      ) {
        sampleState.liveTargetError =
          'The pictured video changed while sampling.';
        throw new Error(sampleState.liveTargetError);
      }
      if (activeVideo.readyState < HTMLMediaElement.HAVE_CURRENT_DATA)
        throw new Error('No decoded frame available after seeking.');

      tileCtx.clearRect(0, 0, sheet.tileWidth, sheet.tileHeight);
      tileCtx.drawImage(activeVideo, 0, 0, sheet.tileWidth, sheet.tileHeight);
      if (verifyTaint) tileCtx.getImageData(0, 0, 1, 1);

      sheet.ctx.drawImage(tile, cell.x, cell.y + sheet.headerH);
      paintTileLabel(sheet, cell, index, actualTime);
      return {
        index,
        requested_time: reqTime,
        actual_time: actualTime,
        status: 'ok',
      };
    };

    for (let i = 0; i < requestedTimes.length; i++) {
      const reqTime = requestedTimes[i];
      if (reqTime === undefined) continue;
      const cell = beginSheetCell(sheet, i);

      const stopReason = sampleState.liveTargetError ?? sampleState.taintError;
      if (stopReason !== null) {
        frames.push(
          failedTileFrame(sheet, cell, i, reqTime, 'stopped', stopReason),
        );
        continue;
      }

      if (Date.now() >= tileLoopUntilMs) {
        frames.push(
          failedTileFrame(
            sheet,
            cell,
            i,
            reqTime,
            'budget',
            'Sampling budget expired.',
          ),
        );
        continue;
      }

      try {
        frames.push(
          await captureSingleTile(i, reqTime, cell, succeededCount === 0),
        );
        succeededCount++;
      } catch (cause) {
        const taintReason = isSecurityError(cause)
          ? 'Video pixels are cross-origin tainted and cannot be sampled.'
          : null;
        sampleState.taintError = taintReason ?? sampleState.taintError;
        const message = cause instanceof Error ? cause.message : String(cause);
        frames.push(
          failedTileFrame(
            sheet,
            cell,
            i,
            reqTime,
            'failed',
            sampleState.taintError ?? message,
          ),
        );
      }
    }

    const restoreLivePlayback = async (): Promise<{
      readonly restoredTime: number | null;
      readonly restoreError?: string;
    }> => {
      if (!command.restoreTime) {
        host.discardCapture();
        return { restoredTime: null };
      }
      if (!isSameAdmittedVideo(host, video, admittedFingerprint, admittedSrc)) {
        host.discardCapture();
        return {
          restoredTime: null,
          restoreError:
            'The video changed or detached before playback time could be restored.',
        };
      }
      const playbackRate =
        Number.isFinite(video.playbackRate) && video.playbackRate > 0
          ? video.playbackRate
          : 1;
      const restoreTarget = wasPlaying
        ? Math.min(
            duration,
            originalTime +
              ((Date.now() - sampleStartedAt) / 1000) * playbackRate,
          )
        : originalTime;
      try {
        const restored = await seekElementOnce(
          video,
          restoreTarget,
          command.untilMs - encodeReserveMs,
        );
        const tolerance = wasPlaying ? Math.max(1.5, 2 * playbackRate) : 1.0;
        if (Math.abs(restored - restoreTarget) > tolerance) {
          host.discardCapture();
          return {
            restoredTime: restored,
            restoreError: `Could not restore playback time: landed at ${restored.toFixed(1)}s instead of ${restoreTarget.toFixed(1)}s.`,
          };
        }
        return { restoredTime: restored };
      } catch (cause) {
        host.discardCapture();
        return {
          restoredTime: null,
          restoreError: capText(
            cause instanceof Error
              ? `Could not restore playback time: ${cause.message}`
              : 'Could not restore playback time.',
            512,
          ),
        };
      }
    };

    let restoredTime: number | null = null;
    let restoreError: string | undefined;
    if (activeVideo === video && sampleState.liveInputSent) {
      const restored = await restoreLivePlayback();
      restoredTime = restored.restoredTime;
      restoreError = restored.restoreError;
    } else if (activeVideo !== video) {
      restoredTime = finiteNonNegative(video.currentTime);
    }

    if (succeededCount === 0) {
      const firstError =
        frames.find((f) => f.error !== undefined)?.error ??
        'No video frames could be sampled.';
      throw new Error(
        restoreError === undefined
          ? firstError
          : `${firstError} ${restoreError}`,
      );
    }

    const png = await encodeContactSheet(sheet.canvas, command.untilMs);
    if (
      sampleState.liveTargetError === null &&
      restoreError === undefined &&
      !isSameAdmittedVideo(host, video, admittedFingerprint, admittedSrc)
    ) {
      if (sampleState.liveInputSent) host.discardCapture();
      throw new Error('The pictured video changed while sampling.');
    }
    const viewInvalidated =
      activeVideo === video &&
      sampleState.liveInputSent &&
      (!command.restoreTime ||
        restoredTime === null ||
        restoreError !== undefined);
    const result: SampleVideoResult = {
      png,
      width: sheet.width,
      height: sheet.height,
      cols: sheet.cols,
      rows: sheet.rows,
      tile_width: sheet.tileWidth,
      tile_height: sheet.tileHeight,
      duration,
      original_time: originalTime,
      restored_time: restoredTime,
      ...(restoreError === undefined ? {} : { restore_error: restoreError }),
      video_width: videoWidth,
      video_height: videoHeight,
      capture_method: captureMethod,
      input: sampleState.liveInputSent ? 'sent' : 'not_sent',
      frames,
    };
    return {
      type: 'sampled-video',
      result,
      viewInvalidated,
    };
  } finally {
    if (detachedProbe !== null) {
      detachedProbe.removeAttribute('src');
      detachedProbe.load();
    }
  }
}

export const videoSupport: VideoSupport = {
  seekVideo: runSeekVideo,
  inspectVideo: runInspectVideo,
  sampleVideo: runSampleVideo,
};
