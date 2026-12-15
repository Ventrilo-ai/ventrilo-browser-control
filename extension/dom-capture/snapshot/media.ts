// Live state a script-free document loses: canvas pixels, the current video
// frame, the values animations show, and the sources a hidden tab's lazy
// images would load. Read before the walk, so the markup describes the same
// instant.

import {
  createDocumentElement,
  ofDocument,
  ofElement,
  ofNode,
  queryAll,
} from '../element-members.ts';
import {
  PROBE_IMAGE_ATTRIBUTES,
  PROBE_SOURCE_ATTRIBUTES,
  holdsInertAttributes,
  inertAttribute,
  type PageWorld,
} from '../page-loads.ts';
import { contentBox, inViewport, shadowRootOf } from './layout.ts';
import { HTML_NS, exactPixels, isLiveOverlayHost } from './markup.ts';
import {
  MAX_LAZY_IMAGE_PROBES,
  RESOURCE_WORKERS,
  type Size,
} from './resource-rules.ts';
import { blobDataURL } from './resources.ts';

// A hidden tab runs no animation frames; the canvas read waits at most this
// long for one.
const CANVAS_FRAME_WAIT_MS = 250;
// Video frames wider than this are scaled down.
const VIDEO_FRAME_WIDTH = 1920;
// Allow sub-millisecond media timestamp rounding when validating a seek.
const VIDEO_SEEK_TOLERANCE_SECONDS = 0.001;
// Retain a bounded set of paused decoders across this document's captures.
const MAX_VIDEO_DECODERS = 48;
const VIDEO_DECODER_IDLE_MS = 120_000;

interface VideoDecoder {
  readonly source: string;
  readonly video: HTMLVideoElement;
  readonly abort: AbortController;
  readonly invalidate: () => void;
  busy: boolean;
  expires: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

const videoDecoders = new Map<HTMLVideoElement, VideoDecoder>();
let videoGeneration = 0;

/** Release media resources on pagehide, idle expiry, or bundle retirement. */
export function disposeVideoFrames(): void {
  videoGeneration++;
  for (const [sourceVideo, decoder] of videoDecoders)
    discardVideoDecoder(sourceVideo, decoder);
}

function discardVideoDecoder(
  sourceVideo: HTMLVideoElement,
  decoder: VideoDecoder,
): void {
  if (videoDecoders.get(sourceVideo) !== decoder) return;
  videoDecoders.delete(sourceVideo);
  clearTimeout(decoder.idleTimer);
  sourceVideo.removeEventListener('emptied', decoder.invalidate);
  decoder.video.removeEventListener('error', decoder.invalidate);
  decoder.abort.abort();
  decoder.video.removeAttribute('src');
  decoder.video.load();
}

function acquireVideoDecoder(
  doc: Document,
  sourceVideo: HTMLVideoElement,
  source: string,
): VideoDecoder | null {
  const previous = videoDecoders.get(sourceVideo);
  if (previous?.busy) return null;
  if (previous) {
    if (previous.source === source && previous.expires > Date.now()) {
      clearTimeout(previous.idleTimer);
      previous.busy = true;
      // The insertion order is the decoder's last-use order.
      videoDecoders.delete(sourceVideo);
      videoDecoders.set(sourceVideo, previous);
      return previous;
    }
    discardVideoDecoder(sourceVideo, previous);
  }
  if (videoDecoders.size >= MAX_VIDEO_DECODERS) {
    for (const [video, decoder] of videoDecoders) {
      if (decoder.busy) continue;
      discardVideoDecoder(video, decoder);
      break;
    }
    if (videoDecoders.size >= MAX_VIDEO_DECODERS) return null;
  }
  const video = createDocumentElement(doc, 'video');
  video.crossOrigin = 'anonymous';
  video.muted = true;
  video.preload = 'metadata';
  const decoder: VideoDecoder = {
    source,
    video,
    abort: new AbortController(),
    invalidate: () => {
      discardVideoDecoder(sourceVideo, decoder);
    },
    busy: true,
    expires: 0,
    idleTimer: undefined,
  };
  videoDecoders.set(sourceVideo, decoder);
  sourceVideo.addEventListener('emptied', decoder.invalidate);
  video.addEventListener('error', decoder.invalidate);
  return decoder;
}

/** Every HTML element of this name in the document and its shadow trees. */
function collectElements(
  root: Document | ShadowRoot,
  localName: string,
  found: Element[] = [],
): Element[] {
  for (const element of Array.from(queryAll(root, '*'))) {
    if (isLiveOverlayHost(element)) continue;
    if (
      ofElement(element, 'namespaceURI') === HTML_NS &&
      ofElement(element, 'localName') === localName
    )
      found.push(element);
    const shadow = shadowRootOf(element);
    if (shadow !== null) collectElements(shadow, localName, found);
  }
  return found;
}

type CanvasRead =
  | { readonly kind: 'empty' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'pixels'; readonly url: string };

/**
 * A WebGL canvas without preserveDrawingBuffer keeps its pixels only until the
 * frame is presented. A page that draws every frame registers its callback
 * before this one, so inside this callback the frame it drew is still readable.
 */
export async function readCanvases(
  doc: Document,
): Promise<Map<HTMLCanvasElement, CanvasRead>> {
  const canvases = collectElements(doc, 'canvas').filter(
    (element) => element instanceof HTMLCanvasElement,
  );
  if (canvases.length === 0) return new Map();
  return await new Promise((resolve) => {
    let done = false;
    const read = (): void => {
      if (done) return;
      done = true;
      resolve(
        new Map(canvases.map((canvas) => [canvas, canvasPixels(canvas)])),
      );
    };
    const timeout = setTimeout(read, CANVAS_FRAME_WAIT_MS);
    requestAnimationFrame(() => {
      clearTimeout(timeout);
      read();
    });
  });
}

function canvasPixels(canvas: HTMLCanvasElement): CanvasRead {
  if (canvas.width === 0 || canvas.height === 0) return { kind: 'empty' };
  try {
    const url = canvas.toDataURL('image/png');
    return url === 'data:,' ? { kind: 'unreadable' } : { kind: 'pixels', url };
  } catch {
    // A canvas that drew a cross-origin image without CORS cannot be read.
    return { kind: 'unreadable' };
  }
}

export interface VideoFrames {
  // Each readable video's current frame, as a WebP data: URL.
  readonly frames: Map<HTMLVideoElement, string>;
  // Videos holding a frame that could not be read (cross-origin without CORS,
  // or a hidden player's that no decoder served), or was not read by the
  // deadline. `blank` marks a hidden player that has decoded none: live, it
  // paints nothing.
  readonly unreadable: {
    video: HTMLVideoElement;
    deadline: boolean;
    blank: boolean;
  }[];
  // Videos of a hidden document with no data and no poster to draw: loading,
  // or natively lazy with the load not started.
  readonly notLoaded: HTMLVideoElement[];
}

function hasData(video: HTMLVideoElement): boolean {
  return (
    video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
    video.videoWidth > 0
  );
}

// Loading a file or script-fed source with no data yet, or waiting to. A
// MediaStream's load is not held: without a frame it is as empty once shown.
function awaitsData(video: HTMLVideoElement): boolean {
  return (
    video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA &&
    !(video.srcObject instanceof MediaStream) &&
    (video.networkState === HTMLMediaElement.NETWORK_LOADING ||
      lazilyDeferred(video))
  );
}

// A natively lazy video (`loading="lazy"`) loads once it nears the viewport,
// which a hidden document never works out: Chrome has not selected its source
// yet. One that would then fetch nothing (`preload="none"` and no autoplay)
// shows nothing once shown either.
function lazilyDeferred(video: HTMLVideoElement): boolean {
  return (
    video.getAttribute('loading')?.toLowerCase() === 'lazy' &&
    video.networkState === HTMLMediaElement.NETWORK_IDLE &&
    video.currentSrc === '' &&
    (video.autoplay || video.preload !== 'none')
  );
}

// Whether the player has decoded a frame of its current source. A hidden
// document's file-source player can hold data without one, and then draws
// nothing; a decoded frame counts even when every pixel of it is transparent.
function hasDecodedFrame(video: HTMLVideoElement): boolean {
  return video.getVideoPlaybackQuality().totalVideoFrames > 0;
}

// Whether the live player paints a frame. A visible document's loaded player
// is taken to.
function paintsFrame(video: HTMLVideoElement, hidden: boolean): boolean {
  return hasData(video) && (!hidden || hasDecodedFrame(video));
}

// The attribute decides: an empty one reflects as the document's URL and draws
// nothing.
function hasPoster(video: HTMLVideoElement): boolean {
  return (video.getAttribute('poster') ?? '').trim() !== '';
}

/**
 * Each video's current frame, which becomes its poster: without script a
 * video shows only its poster, and many pages (Notion's hero) set none. A
 * video with no current data shows its own poster, as live. Cross-origin
 * sources loaded without CORS are decoded by a detached CORS-enabled video at
 * the observed time; the live player's pixels cannot be read in that case.
 *
 * A hidden document's player can have no frame to draw where the shown tab
 * draws one. In a tab that was never shown, Chrome holds file and script-fed
 * loads until the tab is shown, a detached decoder's too, unless the frame has
 * played media (see `background-media.ts`). And a file source that did load
 * had no decoded frame, where a script-fed one did. Such a video's frame is
 * decoded by the detached video when its source is an HTTP(S) URL and its
 * document's loads are not held. Otherwise it is reported rather than left as
 * an unmarked empty box: as unreadable when the player holds data, and as not
 * loaded when it does not, which includes a natively lazy video whose load a
 * hidden document never starts. A poster is the page's own stand-in and is
 * kept. Any other video that is not loading (`networkState` idle or empty)
 * shows nothing once shown either, and is neither decoded nor listed.
 */
export async function readVideoFrames(
  doc: Document,
  deadline: number,
): Promise<VideoFrames> {
  const result: VideoFrames = {
    frames: new Map(),
    unreadable: [],
    notLoaded: [],
  };
  const generation = videoGeneration;
  const hidden = ofDocument(doc, 'hidden');
  // Whether this hidden document's media loads proceed: it played a stream.
  const loads = Object.hasOwn(window, 'ventriloMediaPlayed');
  // Reserve the other half for the document's image, font and sheet resources.
  const until = Math.floor((Date.now() + deadline) / 2);
  const videos = collectElements(doc, 'video').filter(
    (element): element is HTMLVideoElement =>
      element instanceof HTMLVideoElement && inViewport(element),
  );
  const visible = new Set(videos);
  // A hidden document's decoder also serves a player that has no frame.
  for (const [video, decoder] of videoDecoders)
    if (
      !visible.has(video) ||
      video.currentSrc !== decoder.source ||
      (!hidden &&
        (video.crossOrigin !== null ||
          video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA))
    )
      discardVideoDecoder(video, decoder);
  const docBaseURI = ofNode(doc, 'baseURI');
  const docOrigin = ofDocument(doc, 'defaultView')?.origin;
  const reads = videos
    .filter(
      (video) =>
        hasData(video) || (hidden && awaitsData(video) && !hasPoster(video)),
    )
    .map((video) => {
      const source = video.currentSrc;
      const url = source === '' ? null : new URL(source, docBaseURI);
      const remote =
        url !== null && (url.protocol === 'https:' || url.protocol === 'http:');
      const needsCors =
        video.crossOrigin === null && remote && url.origin !== docOrigin;
      // Whether the frame is read from the live player, without a decoder.
      const direct = !needsCors && paintsFrame(video, hidden);
      return {
        video,
        source,
        time: video.currentTime,
        needsCors,
        remote,
        direct,
      };
    });
  // Read available pixels before a stalled decoder can consume the budget.
  reads.sort((first, second) => Number(second.direct) - Number(first.direct));
  let next = 0;
  async function readNext(): Promise<void> {
    for (let read = reads[next++]; read; read = reads[next++]) {
      const { video, source, time, needsCors, remote } = read;
      const loaded = hasData(video);
      if (!loaded && !(hidden && awaitsData(video))) continue;
      const late = Date.now() >= until || generation !== videoGeneration;
      const painted = paintsFrame(video, hidden);
      // The live player has a frame to read, or to have decoded for it.
      if (painted || (loaded && needsCors)) {
        if (late) {
          result.unreadable.push({
            video,
            deadline: Date.now() >= until,
            blank: !painted,
          });
          continue;
        }
        const frame = needsCors
          ? await decodedVideoFrame(doc, video, source, time, until)
          : await videoFrame(video);
        if (frame === null || video.currentSrc !== source)
          result.unreadable.push({
            video,
            deadline: Date.now() >= until,
            blank: !painted,
          });
        else result.frames.set(video, frame);
        continue;
      }
      // A hidden player with no frame keeps its poster. Otherwise the decoder
      // serves it where it can. Where it cannot, a player holding data has a
      // frame that went unread and one without data is listed as not loaded.
      if (hasPoster(video)) continue;
      const frame =
        !late && remote && (loaded || loads)
          ? await decodedVideoFrame(doc, video, source, time, until)
          : null;
      if (frame !== null && video.currentSrc === source)
        result.frames.set(video, frame);
      else if (loaded)
        result.unreadable.push({
          video,
          deadline: Date.now() >= until,
          blank: true,
        });
      else result.notLoaded.push(video);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(RESOURCE_WORKERS, reads.length) }, readNext),
  );
  return result;
}

async function decodedVideoFrame(
  doc: Document,
  sourceVideo: HTMLVideoElement,
  source: string,
  time: number,
  deadline: number,
): Promise<string | null> {
  const decoder = acquireVideoDecoder(doc, sourceVideo, source);
  if (decoder === null) return null;
  const probe = decoder.video;
  let retained = false;
  // A live player still without metadata has no size to compare.
  const matches = (): boolean =>
    Date.now() < deadline &&
    videoDecoders.get(sourceVideo) === decoder &&
    sourceVideo.currentSrc === source &&
    (sourceVideo.videoWidth === 0 ||
      (sourceVideo.videoWidth === probe.videoWidth &&
        sourceVideo.videoHeight === probe.videoHeight)) &&
    Math.abs(probe.currentTime - time) <= VIDEO_SEEK_TOLERANCE_SECONDS &&
    probe.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
  try {
    if (!probe.getAttribute('src')) {
      const loaded = waitForVideo(
        probe,
        'loadeddata',
        deadline,
        decoder.abort.signal,
      );
      probe.src = source;
      if (!(await loaded)) return null;
    }
    // Metadata readiness can precede drawable pixels, even at time zero.
    // Seek on every read to decode the requested frame after load or idle.
    const sought = waitForVideo(
      probe,
      'seeked',
      deadline,
      decoder.abort.signal,
    );
    probe.currentTime = time;
    if (!(await sought)) return null;
    if (!matches()) return null;
    const frame = await videoFrame(probe);
    retained = frame !== null && matches();
    return retained ? frame : null;
  } finally {
    if (retained) {
      decoder.busy = false;
      decoder.expires = Date.now() + VIDEO_DECODER_IDLE_MS;
      decoder.idleTimer = setTimeout(decoder.invalidate, VIDEO_DECODER_IDLE_MS);
    } else discardVideoDecoder(sourceVideo, decoder);
  }
}

function waitForVideo(
  video: HTMLVideoElement,
  event: 'loadeddata' | 'seeked',
  deadline: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const finish = (loaded: boolean): void => {
      clearTimeout(timer);
      video.removeEventListener(event, onReady);
      video.removeEventListener('error', onError);
      signal.removeEventListener('abort', onError);
      resolve(loaded);
    };
    const onReady = (): void => {
      finish(true);
    };
    const onError = (): void => {
      finish(false);
    };
    const timer = setTimeout(
      () => {
        finish(false);
      },
      Math.max(0, deadline - Date.now()),
    );
    video.addEventListener(event, onReady, { once: true });
    video.addEventListener('error', onError, { once: true });
    signal.addEventListener('abort', onError, { once: true });
  });
}

async function videoFrame(video: HTMLVideoElement): Promise<string | null> {
  const scale = Math.min(1, VIDEO_FRAME_WIDTH / video.videoWidth);
  const canvas = new OffscreenCanvas(
    Math.max(1, Math.round(video.videoWidth * scale)),
    Math.max(1, Math.round(video.videoHeight * scale)),
  );
  const context = canvas.getContext('2d');
  if (context === null) return null;
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  let blob: Blob;
  try {
    blob = await canvas.convertToBlob({ quality: 0.85, type: 'image/webp' });
  } catch {
    // A frame from another origin without CORS taints the canvas.
    return null;
  }
  return await blobDataURL(blob);
}

/** The source a lazy image would load, and its natural size once loaded. */
export interface LazyImageSource {
  readonly url: string;
  // The probe failed: the source is reported missing, never read, as for an
  // image that failed live.
  readonly failed: boolean;
  readonly natural: Size | null;
  // The image's source attributes when probed (see sourceSignature); a
  // different signature at the walk means the page changed the source since.
  readonly signature: string;
}

/**
 * The attributes that choose an image's source: its own and those of the
 * <picture> sources before it.
 */
export function sourceSignature(image: HTMLImageElement): string {
  const parts = PROBE_IMAGE_ATTRIBUTES.map((name) => image.getAttribute(name));
  for (const source of pictureSources(image))
    for (const name of PROBE_SOURCE_ATTRIBUTES)
      parts.push(source.getAttribute(name));
  return JSON.stringify(parts);
}

// The <source> elements before the image in its <picture>, which take part in
// its source choice.
function pictureSources(image: HTMLImageElement): HTMLSourceElement[] {
  const parent = image.parentElement;
  if (!(parent instanceof HTMLPictureElement)) return [];
  const sources: HTMLSourceElement[] = [];
  for (const child of Array.from(parent.children)) {
    if (child === image) break;
    if (child instanceof HTMLSourceElement) sources.push(child);
  }
  return sources;
}

/**
 * The source Chrome chooses for each lazy image in view of a hidden document
 * that has not loaded it. A tab that was never shown does no rendering, so
 * Chrome never reaches a native lazy image there, while the image already
 * holds its live box. Each such image gets a detached probe with only its
 * source attributes (and those of its <picture>'s sources), loaded eagerly
 * and started by `page`, the page's own world, so the document's policy binds
 * its request as it binds the page's; a document whose page world does not
 * start it gets no probe. Chrome reports the chosen source as `currentSrc`
 * only once it has image data or failed, so probes are read after their load
 * event, waiting at most half of what remains before `deadline`. A probe that
 * failed or has not loaded by then names no source. At most
 * MAX_LAZY_IMAGE_PROBES images are probed, RESOURCE_WORKERS at a time. The
 * live page is not changed. An image that failed live is complete and is not
 * probed.
 */
export async function lazyImageSources(
  doc: Document,
  deadline: number,
  page: PageWorld,
): Promise<Map<HTMLImageElement, LazyImageSource>> {
  const sources = new Map<HTMLImageElement, LazyImageSource>();
  if (!ofDocument(doc, 'hidden')) return sources;
  const images = collectElements(doc, 'img')
    .filter(
      (element): element is HTMLImageElement =>
        element instanceof HTMLImageElement &&
        element.loading === 'lazy' &&
        !element.complete &&
        inViewport(element),
    )
    .slice(0, MAX_LAZY_IMAGE_PROBES);
  const now = Date.now();
  const until = now + Math.max(0, deadline - now) / 2;
  // Probes download what the page itself loads once shown, as many at a time
  // as the snapshot's resource fetches; none starts after `until`.
  let next = 0;
  async function probeNext(): Promise<void> {
    for (
      let image = images[next++];
      image !== undefined && Date.now() < until;
      image = images[next++]
    ) {
      // Page code ran during the last probe's wait.
      await page.settleStyle();
      const signature = sourceSignature(image);
      const probe = sourceProbe(doc, image, page);
      if (probe === null) continue;
      // A probe that failed (refused by the page's policy, blocked by CORS or
      // CORP, or missing) names its source as failed: it is reported like an
      // image that failed live, not read through a fetch that page rules
      // would not have allowed. One that has not loaded by `until` names
      // nothing.
      const outcome = await settled(probe, until);
      const url = probe.currentSrc;
      if (outcome !== 'timeout' && url !== '')
        sources.set(image, {
          url,
          failed: outcome === 'error',
          natural:
            probe.naturalWidth > 0 && probe.naturalHeight > 0
              ? { width: probe.naturalWidth, height: probe.naturalHeight }
              : null,
          signature,
        });
      stopProbe(probe);
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(RESOURCE_WORKERS, images.length) },
      probeNext,
    ),
  );
  return sources;
}

/**
 * A detached copy of the image's source choice, loading, or null when the
 * page's world did not start it. Never a clone: inline handler attributes
 * would run page code when the probe loads. The copy holds its attributes
 * under inert names, so the isolated world starts no load, and the page's
 * world starts each <source> and then the image.
 */
function sourceProbe(
  doc: Document,
  image: HTMLImageElement,
  page: PageWorld,
): HTMLImageElement | null {
  const width = contentBox(image).width;
  const probe = createDocumentElement(doc, 'img');
  probe.loading = 'eager';
  const elements: Element[] = [];
  if (image.parentElement instanceof HTMLPictureElement) {
    const picture = createDocumentElement(doc, 'picture');
    for (const source of pictureSources(image)) {
      const copy = copySourceAttributes(
        createDocumentElement(doc, 'source'),
        source,
        PROBE_SOURCE_ATTRIBUTES,
        width,
      );
      picture.append(copy);
      elements.push(copy);
    }
    picture.append(probe);
  }
  elements.push(
    copySourceAttributes(probe, image, PROBE_IMAGE_ATTRIBUTES, width),
  );
  // A copy holding no source attribute has nothing to start; one with no
  // source anywhere chooses nothing.
  const starting = elements.filter(holdsInertAttributes);
  if (starting.length === 0) return null;
  if (starting.every((element) => page.start(element))) return probe;
  // A source started alone would still have the image choose and load it.
  stopProbe(probe);
  return null;
}

function copySourceAttributes<T extends HTMLImageElement | HTMLSourceElement>(
  target: T,
  from: HTMLImageElement | HTMLSourceElement,
  names: readonly string[],
  width: number,
): T {
  for (const name of names) {
    const value = from.getAttribute(name);
    if (value !== null)
      target.setAttribute(
        inertAttribute(name),
        name === 'sizes' ? sizesWithoutAuto(value, width) : value,
      );
  }
  return target;
}

/**
 * `sizes` with a leading `auto` entry replaced by the image's laid-out width
 * in CSS pixels. `auto` stands for that width only on a lazy image with
 * layout; a detached probe would read it as 100vw.
 */
export function sizesWithoutAuto(sizes: string, width: number): string {
  const comma = sizes.indexOf(',');
  const first = comma === -1 ? sizes : sizes.slice(0, comma);
  if (first.trim().toLowerCase() !== 'auto') return sizes;
  return `${exactPixels(width)}px${comma === -1 ? '' : sizes.slice(comma)}`;
}

// Whether a probe loaded, failed, or had not settled by `until`. A hidden tab
// runs no animation frames and delays timers to whole seconds, so the probe's
// own events end the wait and the timer only bounds it.
async function settled(
  probe: HTMLImageElement,
  until: number,
): Promise<'load' | 'error' | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await new Promise<'load' | 'error' | 'timeout'>((resolve) => {
    timer = setTimeout(
      () => {
        resolve('timeout');
      },
      Math.max(0, until - Date.now()),
    );
    probe.addEventListener(
      'load',
      () => {
        resolve('load');
      },
      { once: true },
    );
    probe.addEventListener(
      'error',
      () => {
        resolve('error');
      },
      { once: true },
    );
  });
  clearTimeout(timer);
  return outcome;
}

// Ends a probe's request: no source of its <picture> or its own remains.
function stopProbe(probe: HTMLImageElement): void {
  const picture = probe.parentElement;
  if (picture instanceof HTMLPictureElement)
    for (const source of Array.from(picture.children))
      if (source instanceof HTMLSourceElement) source.removeAttribute('srcset');
  probe.removeAttribute('srcset');
  probe.removeAttribute('src');
  probe.remove();
}

const KEYFRAME_FIELDS: ReadonlySet<string> = new Set([
  'composite',
  'computedOffset',
  'easing',
  'offset',
]);

// Whether an animation's current values are pinned. An image plays no
// animation, so each running, paused or held-at-end animation keeps the frame
// the live page shows now (Stripe's logo marquee would otherwise restart, and a
// half-finished entrance would jump to its end while input still meets the
// live, mid-animation layout).
function isPinned(animation: Animation, timing: ComputedEffectTiming): boolean {
  if (animation.playState === 'running' || animation.playState === 'paused')
    return true;
  return (
    animation.playState === 'finished' &&
    (timing.fill === 'forwards' || timing.fill === 'both')
  );
}

/**
 * Animated properties pinned at the values the snapshot is taken with, as
 * !important declarations (CSS url()s still to be rewritten), which outrank
 * animations in the cascade.
 */
export function pinnedAnimationStyles(doc: Document): Map<Element, string> {
  const pinned = new Map<Element, string>();
  for (const animation of Document.prototype.getAnimations.call(doc)) {
    const effect = animation.effect;
    if (!(effect instanceof KeyframeEffect)) continue;
    const target = effect.target;
    if (target === null || effect.pseudoElement !== null) continue;
    if (isLiveOverlayHost(target)) continue;
    const root = Node.prototype.getRootNode.call(target);
    if (root instanceof ShadowRoot && isLiveOverlayHost(root.host)) continue;
    if (!isPinned(animation, effect.getComputedTiming())) continue;
    const declarations = keyframeDeclarations(
      effect.getKeyframes(),
      getComputedStyle(target),
      pinned.get(target) ?? '',
    );
    pinned.set(target, declarations);
  }
  return pinned;
}

function keyframeDeclarations(
  frames: ComputedKeyframe[],
  computed: CSSStyleDeclaration,
  existing: string,
): string {
  let declarations = existing;
  for (const frame of frames)
    for (const field of Object.keys(frame)) {
      if (KEYFRAME_FIELDS.has(field)) continue;
      const property = field.startsWith('--')
        ? field
        : field.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);
      const value = computed.getPropertyValue(property);
      if (value && !`;${declarations}`.includes(`;${property}:`))
        declarations += `${property}:${value}!important;`;
    }
  return declarations;
}
