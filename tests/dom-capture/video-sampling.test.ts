import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';

import {
  noteConnectRefusal,
  noteRefusal,
  type DocumentLoads,
} from '../../extension/dom-capture/document-loads.ts';
import { pageResultSchema } from '../../extension/dom-capture/messages.ts';
import {
  runInspectVideo,
  runSampleVideo,
  type VideoPageHost,
} from '../../extension/dom-capture/video.ts';
import {
  browserRequestSchema,
  browserResponseSchema,
  inspectVideoInputSchema,
  sampleVideoInputSchema,
  type InspectVideoResult,
  type SampleVideoResult,
} from '../../src/browser-bridge/index.ts';
import { readBrowserResult } from '../../src/browser-bridge/server.ts';
import {
  compilePageFunctions,
  directMembers,
  withGlobals,
} from './page-functions.ts';

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface Style {
  display: string;
  visibility: string;
  opacity: string;
  backgroundColor: string;
  backgroundImage: string;
  content: string;
  pointerEvents: string;
  position: string;
  zIndex: string;
  isolation: string;
  transform: string;
  translate: string;
  rotate: string;
  scale: string;
  perspective: string;
  filter: string;
  backdropFilter: string;
  clipPath: string;
  maskImage: string;
  mixBlendMode: string;
  contain: string;
  willChange: string;
  getPropertyValue: (name: string) => string;
}

interface FakeCue {
  readonly startTime: number;
  readonly endTime: number;
  readonly text: string;
}

class FakeTrack {
  kind: string;
  label: string;
  language: string;
  #mode: 'disabled' | 'hidden' | 'showing';
  readonly modeHistory: string[] = [];
  loadedCues: readonly FakeCue[];
  onEnable: ((track: FakeTrack) => void) | undefined;

  constructor(options: {
    readonly kind: string;
    readonly label: string;
    readonly language: string;
    readonly mode: 'disabled' | 'hidden' | 'showing';
    readonly cues: readonly FakeCue[];
    readonly onEnable?: (track: FakeTrack) => void;
  }) {
    this.kind = options.kind;
    this.label = options.label;
    this.language = options.language;
    this.#mode = options.mode;
    this.loadedCues = options.cues;
    this.onEnable = options.onEnable;
  }

  get mode(): 'disabled' | 'hidden' | 'showing' {
    return this.#mode;
  }

  set mode(next: 'disabled' | 'hidden' | 'showing') {
    this.#mode = next;
    this.modeHistory.push(next);
    if (next === 'hidden' && this.onEnable !== undefined) {
      this.onEnable(this);
    }
  }

  get cues(): readonly FakeCue[] | null {
    return this.#mode === 'disabled' ? null : this.loadedCues;
  }
}

class FakeTrackElement {
  static readonly NONE = 0;
  static readonly LOADING = 1;
  static readonly LOADED = 2;
  static readonly ERROR = 3;

  readonly track: FakeTrack;
  src: string;
  default: boolean;
  readyState: number;
  readonly listeners = new Map<string, Set<() => void>>();

  constructor(
    track: FakeTrack,
    options?: {
      readonly src?: string;
      readonly isDefault?: boolean;
      readonly readyState?: number;
    },
  ) {
    this.track = track;
    this.src = options?.src ?? '';
    this.default = options?.isDefault ?? false;
    this.readyState = options?.readyState ?? FakeTrackElement.LOADED;
  }

  addEventListener(type: string, fn: () => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  emit(type: string): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }
}

class FakeBaseNode {
  #baseURI = 'https://example.test/';

  get baseURI(): string {
    return this.#baseURI;
  }

  set baseURI(next: string) {
    this.#baseURI = next;
  }
}

class FakeShadowRoot {
  readonly #query: (selector: string) => readonly unknown[];

  constructor(query: (selector: string) => readonly unknown[]) {
    this.#query = query;
  }

  querySelectorAll(selector: string): readonly unknown[] {
    return this.#query(selector);
  }
}

class FakeNode extends FakeBaseNode {
  static readonly DOCUMENT_POSITION_PRECEDING = 2;
  static readonly DOCUMENT_POSITION_FOLLOWING = 4;
  isConnected = true;
  ownerDocument: FakeDocument;
  parent: FakeNode | null = null;
  shadow: { elementsFromPoint: () => FakeNode[] } | null = null;
  #shadowRoot: FakeShadowRoot | null = null;
  rootNode: object | null = null;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  localName = 'div';
  tagSelector = 'div';
  topLayer = false;
  rects: readonly Rect[] = [{ x: 0, y: 0, width: 320, height: 240 }];
  style: Style = {
    display: 'block',
    visibility: 'visible',
    opacity: '1',
    backgroundColor: 'rgba(0, 0, 0, 0)',
    backgroundImage: 'none',
    content: 'normal',
    pointerEvents: 'auto',
    position: 'static',
    zIndex: 'auto',
    isolation: 'auto',
    transform: 'none',
    translate: 'none',
    rotate: 'none',
    scale: 'none',
    perspective: 'none',
    filter: 'none',
    backdropFilter: 'none',
    clipPath: 'none',
    maskImage: 'none',
    mixBlendMode: 'normal',
    contain: 'none',
    willChange: 'auto',
    getPropertyValue: () => '',
  };
  treeOrder = 0;
  readonly attrs = new Map<string, string>();
  constructor(ownerDocument: FakeDocument) {
    super();
    this.ownerDocument = ownerDocument;
  }
  get shadowRoot(): FakeShadowRoot | null {
    return this.#shadowRoot;
  }
  set shadowRoot(next: FakeShadowRoot | null) {
    this.#shadowRoot = next;
  }
  getRootNode(): object {
    return this.rootNode ?? this.ownerDocument;
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  compareDocumentPosition(other: FakeNode): number {
    if (this.treeOrder < other.treeOrder)
      return FakeNode.DOCUMENT_POSITION_FOLLOWING;
    if (this.treeOrder > other.treeOrder)
      return FakeNode.DOCUMENT_POSITION_PRECEDING;
    return 0;
  }
}

function fakeRanges(ranges: readonly [number, number][]) {
  return {
    length: ranges.length,
    start: (index: number) => ranges[index]?.[0] ?? 0,
    end: (index: number) => ranges[index]?.[1] ?? 0,
  };
}

class FakeVideo extends FakeNode {
  static readonly HAVE_NOTHING = 0;
  static readonly HAVE_METADATA = 1;
  static readonly HAVE_CURRENT_DATA = 2;
  static readonly HAVE_FUTURE_DATA = 3;
  static readonly HAVE_ENOUGH_DATA = 4;
  static readonly NETWORK_EMPTY = 0;
  static readonly NETWORK_IDLE = 1;
  static readonly NETWORK_LOADING = 2;
  static readonly NETWORK_NO_SOURCE = 3;

  readyState = FakeVideo.HAVE_ENOUGH_DATA;
  networkState = FakeVideo.NETWORK_IDLE;
  duration = 60;
  paused = true;
  playbackRate = 1;
  ended = false;
  muted = false;
  autoplay = false;
  preload = 'auto';
  videoWidth = 1280;
  videoHeight = 720;
  crossOrigin: string | null = null;
  currentSrc = 'https://example.test/video.mp4';
  seeking = false;
  bufferedRanges: readonly [number, number][] = [[0, 60]];
  seekableRanges: readonly [number, number][] = [[0, 60]];
  totalVideoFrames = 30;
  trackElements: FakeTrackElement[] = [];
  extraTracks: FakeTrack[] = [];
  #currentTime = 5;
  #src = '';
  loadedCount = 0;
  onAssignTime?: (video: FakeVideo, next: number) => void;
  onSetSrc?: (video: FakeVideo, next: string) => void;
  readonly listeners = new Map<string, Set<() => void>>();

  constructor(ownerDocument: FakeDocument) {
    super(ownerDocument);
    this.localName = 'video';
    this.tagSelector = 'video';
  }

  get src(): string {
    return this.#src;
  }

  set src(next: string) {
    this.#src = next;
    this.currentSrc = next;
    this.onSetSrc?.(this, next);
  }

  override removeAttribute(name: string): void {
    super.removeAttribute(name);
    if (name === 'src') {
      this.#src = '';
      this.currentSrc = '';
    }
  }

  load(): void {
    this.loadedCount += 1;
  }

  get buffered() {
    return fakeRanges(this.bufferedRanges);
  }

  get seekable() {
    return fakeRanges(this.seekableRanges);
  }

  get textTracks(): readonly FakeTrack[] {
    return [...this.trackElements.map((el) => el.track), ...this.extraTracks];
  }

  querySelectorAll(selector: string): readonly FakeTrackElement[] {
    return selector === 'track' ? this.trackElements : [];
  }

  getVideoPlaybackQuality(): { readonly totalVideoFrames: number } {
    return { totalVideoFrames: this.totalVideoFrames };
  }

  get currentTime(): number {
    return this.#currentTime;
  }

  set currentTime(next: number) {
    this.#currentTime = next;
    if (this.onAssignTime !== undefined) {
      this.onAssignTime(this, next);
      return;
    }
    this.seeking = true;
    queueMicrotask(() => {
      this.seeking = false;
      this.emit('seeked');
    });
  }

  setTimeWithoutNotify(next: number): void {
    this.#currentTime = next;
  }

  addEventListener(type: string, handler: () => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(handler);
  }

  removeEventListener(type: string, handler: () => void): void {
    this.listeners.get(type)?.delete(handler);
  }

  emit(type: string): void {
    for (const handler of [...(this.listeners.get(type) ?? [])]) handler();
  }

  listenerCount(): number {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }
}

class FakeDocument extends FakeBaseNode {
  #hidden = false;
  elements: FakeNode[] = [];
  videos: FakeVideo[] | undefined;
  allElements: readonly FakeNode[] | undefined;
  trackSrcs: readonly string[] = [];
  readonly createdVideos: FakeVideo[] = [];
  onCreateVideo?: (video: FakeVideo) => void;

  get hidden(): boolean {
    return this.#hidden;
  }

  set hidden(value: boolean) {
    this.#hidden = value;
  }

  elementsFromPoint(): FakeNode[] {
    return this.elements;
  }

  querySelectorAll(selector: string): readonly unknown[] {
    if (selector === 'track') return this.trackSrcs.map((src) => ({ src }));
    if (selector === 'video') {
      return (
        this.videos ??
        this.elements.filter((el): el is FakeVideo => el instanceof FakeVideo)
      );
    }
    if (selector === '*') return this.allElements ?? [];
    return [];
  }

  createElement(tag: string): FakeVideo {
    if (tag !== 'video') throw new Error(`Unexpected createElement(${tag})`);
    const video = new FakeVideo(this);
    this.createdVideos.push(video);
    this.onCreateVideo?.(video);
    return video;
  }
}

class FakeCanvasContext {
  fillStyle = '';
  font = '';
  textBaseline = '';

  fillRect(): void {
    return undefined;
  }

  clearRect(): void {
    return undefined;
  }

  drawImage(): void {
    return undefined;
  }

  fillText(): void {
    return undefined;
  }

  getImageData(): { readonly data: Uint8ClampedArray } {
    return { data: new Uint8ClampedArray([10, 20, 30, 255]) };
  }
}

class FakeOffscreenCanvas {
  readonly width: number;
  readonly height: number;
  readonly ctx = new FakeCanvasContext();

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }

  getContext(): FakeCanvasContext {
    return this.ctx;
  }

  convertToBlob(): Promise<Blob> {
    return Promise.resolve(new Blob([new Uint8Array([137, 80, 78, 71])]));
  }
}

class VideoLoadingError extends Error {}
class StaleSourceReferenceError extends Error {}
class UnavailableRegionError extends Error {}

const videoPageSource = compilePageFunctions([
  'replacedContentImageUrl',
  'hasReplacedContentImage',
  'isVideoElement',
  'composedElementsFromPoint',
  'isComposedAncestor',
  'parseCssAlpha',
  'hasOpaqueBackgroundColor',
  'hasOpaqueBackgroundImage',
  'hasTranslucentGroupOpacity',
  'isOpaqueCover',
  'composedChain',
  'topLayerRoot',
  'numericZIndex',
  'createsStackingContext',
  'stackingContextRank',
  'composedTreeOrder',
  'positionedBelow',
  'paintsAfter',
  'assertVideoUnchanged',
  'assertVideoContainsPoint',
  'findCapturedVideoAtPoint',
  'findLiveOpaqueCoverError',
  'resolveVideoTarget',
  'revalidateLiveVideo',
  'isVideoConnected',
  'isVideoUnchanged',
  'targetAtPoint',
]);

interface Harness {
  readonly inspect: (command?: {
    readonly track?: number;
    readonly start?: number;
    readonly end?: number;
    readonly maxCues?: number;
    readonly maxChars?: number;
    readonly untilMs?: number;
  }) => Promise<InspectVideoResult>;
  readonly sample: (command?: {
    readonly timestamps?: readonly number[];
    readonly start?: number;
    readonly end?: number;
    readonly count?: number;
    readonly maxWidth?: number;
    readonly restoreTime?: boolean;
    readonly source?: 'frames' | 'thumbnails';
    readonly untilMs?: number;
  }) => Promise<SampleVideoResult>;
  readonly target: (command?: {
    readonly videoTarget?: true;
    readonly x?: number;
    readonly y?: number;
  }) => Record<string, unknown>;
  readonly inputState: { invoked: boolean };
  readonly fetchedUrls: readonly {
    readonly url: string;
    readonly init: unknown;
  }[];
  readonly closedBitmaps: () => number;
  readonly peakOpenBitmaps: () => number;
  readonly wasDiscarded: () => boolean;
  readonly lastViewInvalidated: () => boolean | undefined;
}

interface VideoPageApi {
  readonly resolveVideoTarget: VideoPageHost['resolveVideoTarget'];
  readonly revalidateLiveVideo: VideoPageHost['revalidateLiveVideo'];
  readonly isVideoConnected: VideoPageHost['isVideoConnected'];
  readonly isVideoUnchanged: VideoPageHost['isVideoUnchanged'];
  readonly target: Harness['target'];
}

function isVideoPageApi(value: unknown): value is VideoPageApi {
  return (
    typeof value === 'object' &&
    value !== null &&
    'resolveVideoTarget' in value &&
    'revalidateLiveVideo' in value &&
    'isVideoConnected' in value &&
    'isVideoUnchanged' in value &&
    'target' in value &&
    typeof value.resolveVideoTarget === 'function' &&
    typeof value.revalidateLiveVideo === 'function' &&
    typeof value.isVideoConnected === 'function' &&
    typeof value.isVideoUnchanged === 'function' &&
    typeof value.target === 'function'
  );
}

class FakeIFrame extends FakeNode {
  constructor(ownerDocument: FakeDocument) {
    super(ownerDocument);
    this.localName = 'iframe';
    this.tagSelector = 'iframe';
  }
}

function createHarness(options: {
  readonly video: FakeVideo;
  readonly doc: FakeDocument;
  readonly nodes: readonly FakeNode[];
  readonly origin?: string;
  readonly locationProtocol?: string;
  readonly fetchOk?: boolean;
  readonly fetchStatus?: number;
  readonly fetchBytes?: number;
  readonly bitmapSize?: { readonly width: number; readonly height: number };
  readonly decodeFails?: boolean;
  readonly pngBytes?: number;
  readonly now?: () => number;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly interactionHit?: FakeNode;
  readonly fingerprintOverride?: (node: FakeNode) => string | undefined;
  readonly taintVideo?: (video: FakeVideo) => boolean;
  readonly observedResources?: readonly {
    readonly name: string;
    readonly contentType?: string;
  }[];
  readonly fetchTextResponses?: Readonly<
    Record<
      string,
      {
        readonly ok?: boolean;
        readonly status?: number;
        readonly contentType?: string;
        readonly body: string;
        readonly url?: string;
      }
    >
  >;
  readonly fetchFinalUrls?: Readonly<Record<string, string>>;
  readonly onFetch?: (url: string) => void;
  readonly onConvertToBlob?: () => void;
  readonly documentLoads?: DocumentLoads;
  readonly captureIdOverride?: string;
  readonly batchLifetimeError?: Error;
  readonly documentTrackSrcs?: readonly string[];
  readonly isUrlExcluded?: (url: string) => Promise<boolean>;
  readonly sendMessage?: (message: unknown) => Promise<unknown>;
}): Harness {
  const inputState = { invoked: false };
  const fetchedUrls: { readonly url: string; readonly init: unknown }[] = [];
  let closedBitmaps = 0;
  let openBitmaps = 0;
  let peakOpenBitmaps = 0;
  let discarded = false;
  let lastViewInvalidated: boolean | undefined;

  class ConfigurableOffscreenCanvas extends FakeOffscreenCanvas {
    override getContext(): FakeCanvasContext {
      let lastDrawn: unknown = null;
      const base = super.getContext();
      const origGetImageData =
        FakeCanvasContext.prototype.getImageData.bind(base);
      return Object.assign(base, {
        drawImage: (...args: unknown[]) => {
          lastDrawn = args[0] ?? null;
        },
        getImageData: () => {
          if (
            lastDrawn instanceof FakeVideo &&
            options.taintVideo?.(lastDrawn) === true
          ) {
            const err = new Error('Tainted canvases may not be exported.');
            err.name = 'SecurityError';
            throw err;
          }
          return origGetImageData();
        },
      });
    }
    override convertToBlob(): Promise<Blob> {
      options.onConvertToBlob?.();
      if (options.pngBytes !== undefined) {
        return Promise.resolve(new Blob([new Uint8Array(options.pngBytes)]));
      }
      return super.convertToBlob();
    }
  }

  const captureNodes = new Map(
    options.nodes.map((node, index) => [
      index + 1,
      {
        node,
        fingerprint: `fp-${String(index + 1)}`,
        descriptor: {
          id: index + 1,
          kind: node.localName === 'video' ? 'media' : 'control',
          label: '',
          rects: node.rects,
        },
      },
    ]),
  );
  const videoElementId =
    options.nodes.findIndex((node) => node === options.video) + 1;
  assert.ok(videoElementId >= 1);

  const capture = {
    id: options.captureIdOverride ?? 'view-1',
    width: 1280,
    height: 720,
    nodes: captureNodes,
    unavailable: [],
  };

  const liveLayersAt = (x: number, y: number) =>
    options.nodes
      .filter((node) =>
        node.rects.some(
          (r) =>
            x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height,
        ),
      )
      .map((node) => ({ node, style: node.style, rects: node.rects }));

  const fingerprintOf = (node: FakeNode): string => {
    const overridden = options.fingerprintOverride?.(node);
    if (overridden !== undefined) return overridden;
    for (const ref of captureNodes.values())
      if (ref.node === node) return ref.fingerprint;
    return 'unknown';
  };

  const sandboxResult: unknown = runInNewContext(
    `${videoPageSource}
    ({
      resolveVideoTarget,
      revalidateLiveVideo,
      isVideoConnected,
      isVideoUnchanged,
      target: (opts = {}) => targetAtPoint({
        type: 'target',
        captureId: 'view-1',
        x: opts.x ?? 50,
        y: opts.y ?? 50,
        ...(opts.videoTarget === true ? { videoTarget: true } : {}),
      }),
    })`,
    {
      ...directMembers,
      URL,
      Math,
      Number,
      String,
      Error,
      Set,
      Map,
      Array,
      Reflect,
      innerWidth: options.viewport?.width ?? 1280,
      innerHeight: options.viewport?.height ?? 720,
      Node: FakeNode,
      HTMLElement: FakeNode,
      HTMLIFrameElement: FakeIFrame,
      HTMLVideoElement: FakeVideo,
      HTMLMediaElement: FakeVideo,
      VideoLoadingError,
      StaleSourceReferenceError,
      UnavailableRegionError,
      document: options.doc,
      chrome: {
        dom: {
          openOrClosedShadowRoot: (node: FakeNode) => node.shadow,
        },
      },
      owned: () => capture,
      requireBatchLifetime: () => {
        if (options.batchLifetimeError !== undefined)
          throw options.batchLifetimeError;
      },
      requireEnabled: () => undefined,
      pointReference: () => undefined,
      validatePointLayers: () => ({
        capturedPaints: new Map(),
        live: liveLayersAt(50, 50),
      }),
      assertNotOpaqueCovered: () => undefined,
      interactionTarget: () =>
        options.interactionHit ?? options.doc.elements[0] ?? null,
      livePointLayers: (x: number, y: number) => ({
        live: liveLayersAt(x, y),
      }),
      isLiveOverlayHost: () => false,
      parentOf: (node: FakeNode) => node.parent,
      styleOf: (node: FakeNode) => node.style,
      isTopLayer: (node: FakeNode) => node.topLayer,
      matchesSelector: (node: FakeNode, selector: string) =>
        selector.split(',').includes(node.tagSelector),
      fingerprint: fingerprintOf,
      containsPoint: (rect: Rect, x: number, y: number) =>
        x >= rect.x &&
        x < rect.x + rect.width &&
        y >= rect.y &&
        y < rect.y + rect.height,
      visibleReferenceRects: (node: FakeNode) => node.rects,
    },
  );
  if (!isVideoPageApi(sandboxResult))
    throw new Error('Expected video page API.');

  options.doc.trackSrcs = options.documentTrackSrcs ?? [];
  const dateObj = options.now === undefined ? Date : { now: options.now };
  const fakeFetch = (url: string, init: unknown) => {
    fetchedUrls.push({ url, init });
    options.onFetch?.(url);
    const textMock = options.fetchTextResponses?.[url];
    if (textMock !== undefined) {
      const encoded = new TextEncoder().encode(textMock.body);
      return Promise.resolve({
        ok: textMock.ok ?? true,
        status: textMock.status ?? (textMock.ok === false ? 404 : 200),
        url: textMock.url ?? options.fetchFinalUrls?.[url] ?? url,
        headers: {
          get: (name: string) => {
            const lower = name.toLowerCase();
            if (lower === 'content-length') return String(encoded.byteLength);
            if (lower === 'content-type')
              return textMock.contentType ?? 'text/plain';
            return null;
          },
        },
        body: null,
        arrayBuffer: () =>
          Promise.resolve(
            encoded.buffer.slice(
              encoded.byteOffset,
              encoded.byteOffset + encoded.byteLength,
            ),
          ),
      });
    }
    const bytes = options.fetchBytes ?? 3;
    return Promise.resolve({
      ok: options.fetchOk ?? true,
      status: options.fetchStatus ?? (options.fetchOk === false ? 404 : 200),
      url: options.fetchFinalUrls?.[url] ?? url,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-length' ? String(bytes) : null,
      },
      body: null,
      arrayBuffer: () =>
        Promise.resolve(new Uint8Array(Math.min(bytes, 16)).buffer),
      blob: () =>
        Promise.resolve(new Blob([new Uint8Array(Math.min(bytes, 16))])),
    });
  };
  const fakeCreateImageBitmap = () => {
    if (options.decodeFails === true) {
      return Promise.reject(new Error('Invalid image bytes'));
    }
    openBitmaps += 1;
    if (openBitmaps > peakOpenBitmaps) peakOpenBitmaps = openBitmaps;
    return Promise.resolve({
      width: options.bitmapSize?.width ?? 320,
      height: options.bitmapSize?.height ?? 180,
      close: () => {
        openBitmaps -= 1;
        closedBitmaps += 1;
      },
    });
  };
  const testUrlCheckNonce = '00000000-0000-4000-8000-000000000001';
  const checkExcluded = options.isUrlExcluded ?? (() => Promise.resolve(false));
  const fakeChrome = {
    runtime: {
      sendMessage: async (message: unknown) => {
        if (options.sendMessage !== undefined)
          return await options.sendMessage(message);
        if (
          typeof message === 'object' &&
          message !== null &&
          Reflect.get(message, 'type') === 'capture-url-exclusion-check' &&
          Reflect.get(message, 'nonce') === testUrlCheckNonce
        ) {
          const url: unknown = Reflect.get(message, 'url');
          if (typeof url === 'string') {
            return { ok: true, excluded: await checkExcluded(url) };
          }
        }
        return { ok: false, error: 'unexpected message' };
      },
    },
  };
  const host: VideoPageHost = {
    resolveVideoTarget: sandboxResult.resolveVideoTarget,
    revalidateLiveVideo: sandboxResult.revalidateLiveVideo,
    isVideoConnected: sandboxResult.isVideoConnected,
    isVideoUnchanged: sandboxResult.isVideoUnchanged,
    markInputInvoked: () => {
      inputState.invoked = true;
    },
    discardCapture: () => {
      discarded = true;
    },
    videoLoadingError: (message) => new VideoLoadingError(message),
  };
  const origin = options.origin ?? 'https://example.test';
  const defaultLocationProtocol =
    URL.parse(origin)?.protocol ??
    URL.parse(options.doc.baseURI)?.protocol ??
    'https:';
  const winObj: Record<string, unknown> = {
    origin,
    location: {
      protocol: options.locationProtocol ?? defaultLocationProtocol,
    },
  };
  if (options.documentLoads !== undefined) {
    winObj['ventriloDocumentLoads'] = options.documentLoads;
  }
  const envGlobals = {
    Document: FakeDocument,
    ShadowRoot: FakeShadowRoot,
    Node: FakeBaseNode,
    Element: FakeNode,
    HTMLMediaElement: FakeVideo,
    HTMLTrackElement: FakeTrackElement,
    OffscreenCanvas: ConfigurableOffscreenCanvas,
    chrome: fakeChrome,
    document: options.doc,
    window: winObj,
    performance: {
      getEntriesByType: (type: string) =>
        type === 'resource' ? (options.observedResources ?? []) : [],
    },
    fetch: fakeFetch,
    createImageBitmap: fakeCreateImageBitmap,
    ...(options.now === undefined ? {} : { Date: dateObj }),
  };

  return {
    inspect: async (opts = {}) =>
      await withGlobals(envGlobals, async () => {
        const raw = await runInspectVideo(host, {
          type: 'inspect-video',
          captureId: 'view-1',
          elementId: videoElementId,
          x: 50,
          y: 50,
          ...(opts.track === undefined ? {} : { track: opts.track }),
          ...(opts.start === undefined ? {} : { start: opts.start }),
          ...(opts.end === undefined ? {} : { end: opts.end }),
          maxCues: opts.maxCues ?? 120,
          maxChars: opts.maxChars ?? 12000,
          untilMs: opts.untilMs ?? dateObj.now() + 5000,
          urlCheckNonce: testUrlCheckNonce,
        });
        const cloned = structuredClone(raw);
        pageResultSchema.parse(cloned);
        return cloned.result;
      }),
    sample: async (opts = {}) =>
      await withGlobals(envGlobals, async () => {
        const raw = await runSampleVideo(host, {
          type: 'sample-video',
          captureId: 'view-1',
          elementId: videoElementId,
          x: 50,
          y: 50,
          ...(opts.timestamps === undefined
            ? {}
            : { timestamps: opts.timestamps }),
          ...(opts.start === undefined ? {} : { start: opts.start }),
          ...(opts.end === undefined ? {} : { end: opts.end }),
          ...(opts.count === undefined ? {} : { count: opts.count }),
          maxWidth: opts.maxWidth ?? 960,
          restoreTime: opts.restoreTime ?? true,
          source: opts.source ?? 'frames',
          untilMs: opts.untilMs ?? dateObj.now() + 5000,
          urlCheckNonce: testUrlCheckNonce,
        });
        const cloned = structuredClone(raw);
        pageResultSchema.parse(cloned);
        lastViewInvalidated = cloned.viewInvalidated;
        return cloned.result;
      }),
    target: (opts) => {
      const cloned = structuredClone(sandboxResult.target(opts));
      pageResultSchema.parse(cloned);
      return cloned;
    },
    inputState,
    fetchedUrls,
    closedBitmaps: () => closedBitmaps,
    peakOpenBitmaps: () => peakOpenBitmaps,
    wasDiscarded: () => discarded,
    lastViewInvalidated: () => lastViewInvalidated,
  };
}

function createVideoScene(): {
  readonly doc: FakeDocument;
  readonly video: FakeVideo;
} {
  const doc = new FakeDocument();
  const video = new FakeVideo(doc);
  doc.elements = [video];
  return { doc, video };
}

function attachPoster(doc: FakeDocument, video: FakeVideo): FakeNode {
  video.treeOrder = 1;
  const poster = new FakeNode(doc);
  poster.tagSelector = 'img';
  poster.treeOrder = 2;
  doc.elements = [poster, video];
  return poster;
}

function attachThumbnailTrack(
  video: FakeVideo,
  cues: readonly FakeCue[],
  options?: {
    readonly mode?: 'disabled' | 'hidden' | 'showing';
    readonly src?: string;
    readonly label?: string;
  },
): FakeTrack {
  const track = new FakeTrack({
    kind: 'metadata',
    label: options?.label ?? 'thumbs',
    language: '',
    mode: options?.mode ?? 'hidden',
    cues,
  });
  video.trackElements = [
    new FakeTrackElement(
      track,
      options?.src === undefined ? undefined : { src: options.src },
    ),
  ];
  return track;
}

function finishSeekAsync(
  target: FakeVideo,
  event: 'seeked' | 'error' = 'seeked',
  beforeEmit?: () => void,
): void {
  target.seeking = true;
  queueMicrotask(() => {
    target.seeking = false;
    beforeEmit?.();
    target.emit(event);
  });
}

function initProp(init: unknown, key: string): unknown {
  return typeof init === 'object' && init !== null
    ? Reflect.get(init, key)
    : undefined;
}

const INSPECT_VIDEO_RESULT_FIXTURE = {
  covered: false,
  current_time: 10,
  duration: 60,
  live: false,
  paused: true,
  ended: false,
  muted: false,
  ready_state: 4,
  network_state: 1,
  loading: false,
  video_width: 1280,
  video_height: 720,
  cross_origin: null,
  source_kind: 'same-origin',
  buffered: [{ start: 0, end: 60 }],
  seekable: [{ start: 0, end: 60 }],
  tracks: [],
  selected_track: null,
  thumbnail_cues: 0,
  total_cues: 0,
  truncated: false,
  cues: [],
  chapters: [],
} as const;

const SAMPLE_VIDEO_RESULT_FIXTURE = {
  png: 'iVBORw0KGgo=',
  width: 640,
  height: 220,
  cols: 2,
  rows: 1,
  tile_width: 311,
  tile_height: 175,
  duration: 60,
  original_time: 5,
  restored_time: 5,
  video_width: 1280,
  video_height: 720,
  capture_method: 'live',
  input: 'sent',
  frames: [{ index: 0, requested_time: 15, actual_time: 15, status: 'ok' }],
} as const;

function attachReadyProbe(
  doc: FakeDocument,
  options: {
    readonly duration: number;
    readonly videoWidth?: number;
    readonly videoHeight?: number;
    readonly onSetSrc?: (target: FakeVideo) => void;
  },
): void {
  doc.onCreateVideo = (probe) => {
    probe.onSetSrc = (target) => {
      options.onSetSrc?.(target);
      target.readyState = FakeVideo.HAVE_ENOUGH_DATA;
      target.duration = options.duration;
      if (options.videoWidth !== undefined)
        target.videoWidth = options.videoWidth;
      if (options.videoHeight !== undefined)
        target.videoHeight = options.videoHeight;
      queueMicrotask(() => {
        target.emit('loadeddata');
      });
    };
  };
}

void it('inspectVideo reports metadata, covered state, chapters, cleaned/deduped cues, thumbnail count, and restores disabled tracks', async () => {
  const doc = new FakeDocument();
  const video = new FakeVideo(doc);
  video.bufferedRanges = [[0, 20]];
  video.seekableRanges = [[0, 60]];

  const poster = attachPoster(doc, video);

  const enSubTrack = new FakeTrack({
    kind: 'subtitles',
    label: 'English',
    language: 'en',
    mode: 'disabled',
    cues: [
      { startTime: 1, endTime: 3, text: '<b>Hello</b>   world' },
      { startTime: 1, endTime: 3, text: 'Hello world' },
      { startTime: 8, endTime: 10, text: 'Hello world' },
      { startTime: 10, endTime: 14, text: '<c.red>Second line</c>' },
      { startTime: 25, endTime: 30, text: 'Outside window' },
    ],
  });
  const chapterTrack = new FakeTrack({
    kind: 'chapters',
    label: 'Chapters',
    language: 'en',
    mode: 'disabled',
    cues: [
      { startTime: 0, endTime: 20, text: 'Intro' },
      { startTime: 20, endTime: 60, text: 'Demo' },
    ],
  });
  const thumbTrack = new FakeTrack({
    kind: 'metadata',
    label: 'Thumbnails',
    language: '',
    mode: 'disabled',
    cues: [
      { startTime: 0, endTime: 30, text: 'sprite.jpg#xywh=0,0,160,90' },
      { startTime: 30, endTime: 60, text: 'sprite.jpg#xywh=160,0,160,90' },
    ],
  });
  video.trackElements = [
    new FakeTrackElement(enSubTrack, { isDefault: true }),
    new FakeTrackElement(chapterTrack),
    new FakeTrackElement(thumbTrack, {
      src: 'https://cdn.example.test/vtt/thumbs.vtt',
    }),
  ];

  const { inspect, inputState } = createHarness({
    video,
    doc,
    nodes: [video, poster],
  });
  const result = await inspect({ start: 0, end: 15, maxCues: 3 });
  assert.equal(inputState.invoked, false);
  assert.equal(result.covered, true);
  assert.equal(result.duration, 60);
  assert.equal(result.current_time, 5);
  assert.deepEqual(result.buffered, [{ start: 0, end: 20 }]);
  assert.deepEqual(result.seekable, [{ start: 0, end: 60 }]);
  assert.equal(result.selected_track, 0);
  assert.equal(result.thumbnail_cues, 2);
  assert.equal(result.total_cues, 3);
  assert.equal(result.truncated, false);
  // Preserves repeated captions at distinct timestamps while deduplicating identical intervals.
  assert.deepEqual(result.cues, [
    { start: 1, end: 3, text: 'Hello world' },
    { start: 8, end: 10, text: 'Hello world' },
    { start: 10, end: 14, text: 'Second line' },
  ]);
  assert.deepEqual(result.chapters, [
    { start: 0, end: 20, text: 'Intro' },
    { start: 20, end: 60, text: 'Demo' },
  ]);
  // All disabled tracks were restored to disabled after reading.
  assert.equal(enSubTrack.mode, 'disabled');
  assert.deepEqual(enSubTrack.modeHistory, ['hidden', 'disabled']);
  assert.equal(chapterTrack.mode, 'disabled');
  assert.equal(thumbTrack.mode, 'disabled');

  await assert.rejects(inspect({ track: 9 }), /out of range/u);
});

void it('sampleVideo captures live frames, isolates per-tile failures, and restores original time', async () => {
  const { doc, video } = createVideoScene();
  video.duration = 60;
  video.currentTime = 12;
  video.onAssignTime = (target, next) => {
    finishSeekAsync(target, next === 30 ? 'error' : 'seeked');
  };

  const { sample, inputState } = createHarness({
    video,
    doc,
    nodes: [video],
  });
  const result = await sample({
    timestamps: [10, 30, 50],
    restoreTime: true,
  });
  assert.equal(inputState.invoked, true);
  assert.equal(result.capture_method, 'live');
  assert.equal(result.original_time, 12);
  assert.equal(result.restored_time, 12);
  assert.equal(video.currentTime, 12);
  assert.equal(video.listenerCount(), 0);
  assert.deepEqual(result.frames, [
    { index: 0, requested_time: 10, actual_time: 10, status: 'ok' },
    {
      index: 1,
      requested_time: 30,
      actual_time: null,
      status: 'failed',
      error: 'The video failed or reset while seeking.',
    },
    { index: 2, requested_time: 50, actual_time: 50, status: 'ok' },
  ]);

  // Rejects opaque cover when sampling real frames.
  const poster = attachPoster(doc, video);
  const coveredHarness = createHarness({
    video,
    doc,
    nodes: [video, poster],
  });
  await assert.rejects(
    coveredHarness.sample({ timestamps: [10] }),
    /covered by another element/u,
  );
  assert.equal(coveredHarness.inputState.invoked, false);
});

void it('sampleVideo uses hidden-decoder and cors-decoder without mutating the live video and cleans up probe', async () => {
  // Hidden unloaded same-origin HTTP video -> hidden-decoder
  {
    const { doc, video } = createVideoScene();
    doc.hidden = true;
    video.readyState = FakeVideo.HAVE_NOTHING;
    video.totalVideoFrames = 0;
    video.currentTime = 0;
    attachReadyProbe(doc, { duration: 40, videoWidth: 640, videoHeight: 360 });

    const { sample, inputState } = createHarness({
      video,
      doc,
      nodes: [video],
    });
    const result = await sample({ start: 0, end: 40, count: 3 });
    assert.equal(result.capture_method, 'hidden-decoder');
    assert.equal(inputState.invoked, false);
    assert.equal(video.currentTime, 0);
    assert.equal(doc.createdVideos.length, 1);
    const probe = doc.createdVideos[0];
    assert.ok(probe !== undefined);
    assert.equal(probe.src, '');
    assert.equal(probe.loadedCount, 1);
  }

  // Cross-origin video without crossOrigin attribute -> cors-decoder
  {
    const { doc, video } = createVideoScene();
    video.duration = 20;
    video.currentSrc = 'https://cdn.other.test/video.mp4';
    video.crossOrigin = null;
    attachReadyProbe(doc, {
      duration: 20,
      onSetSrc: (target) => {
        assert.equal(target.crossOrigin, 'anonymous');
      },
    });

    const { sample, inputState } = createHarness({
      video,
      doc,
      nodes: [video],
    });
    const result = await sample({ timestamps: [5, 15] });
    assert.equal(result.capture_method, 'cors-decoder');
    assert.equal(inputState.invoked, false);
  }
});

void it('sampleVideo source="thumbnails" composites WebVTT #xywh sprites even on poster-covered videos and closes bitmaps', async () => {
  const doc = new FakeDocument();
  const video = new FakeVideo(doc);
  video.duration = 100;
  const poster = attachPoster(doc, video);
  const thumbTrack = attachThumbnailTrack(
    video,
    [
      { startTime: 0, endTime: 50, text: 'sheet.jpg#xywh=0,0,160,90' },
      { startTime: 50, endTime: 100, text: 'sheet.jpg#xywh=160,0,160,90' },
    ],
    {
      label: 'Thumbnails',
      mode: 'disabled',
      src: 'https://thumbs.example.test/vtt/story.vtt',
    },
  );

  const { sample, inputState, fetchedUrls, closedBitmaps } = createHarness({
    video,
    doc,
    nodes: [video, poster],
  });
  const result = await sample({ source: 'thumbnails', count: 2 });
  assert.equal(inputState.invoked, false);
  assert.equal(result.capture_method, 'vtt-thumbnails');
  assert.equal(fetchedUrls.length, 1);
  assert.equal(
    fetchedUrls[0]?.url,
    'https://thumbs.example.test/vtt/sheet.jpg',
  );
  assert.equal(closedBitmaps(), 1);
  assert.equal(thumbTrack.mode, 'disabled');
  assert.deepEqual(result.frames, [
    { index: 0, requested_time: 25, actual_time: 0, status: 'ok' },
    { index: 1, requested_time: 75, actual_time: 50, status: 'ok' },
  ]);
});

void it('validates inspect_video and sample_video wire schemas, additive replies, and readBrowserResult', () => {
  const view = '11111111-1111-4111-8111-111111111111';
  const id = '33333333-3333-4333-8333-333333333333';
  const browser = '44444444-4444-4444-8444-444444444444';
  const context = { thread: 'a'.repeat(32) };

  assert.equal(
    inspectVideoInputSchema.safeParse({
      view,
      x: 10,
      y: 20,
      start: 20,
      end: 10,
    }).success,
    false,
  );
  assert.equal(
    sampleVideoInputSchema.safeParse({
      view,
      x: 10,
      y: 20,
      timestamps: [1, 2],
      count: 4,
    }).success,
    false,
  );
  assert.equal(
    sampleVideoInputSchema.safeParse({
      view,
      x: 10,
      y: 20,
      start: 30,
      end: 10,
    }).success,
    false,
  );

  const inspectReq = browserRequestSchema.parse({
    type: 'inspect_video',
    id,
    browser,
    context,
    view,
    x: 10,
    y: 20,
  });
  const inspectRes = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'inspect_video',
    result: {
      ...INSPECT_VIDEO_RESULT_FIXTURE,
      buffered: [{ start: 0, end: 60, future_range_flag: true }],
      future_inspect_field: 'ignored',
    },
  });
  assert.ok(inspectRes.ok && inspectRes.type === 'inspect_video');
  const readInspect = readBrowserResult(inspectReq, inspectRes.result, 15);
  assert.deepEqual(readInspect, inspectRes.result);

  const sampleReq = browserRequestSchema.parse({
    type: 'sample_video',
    id,
    browser,
    context,
    view,
    x: 10,
    y: 20,
    count: 2,
  });
  const sampleRes = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'sample_video',
    result: {
      ...SAMPLE_VIDEO_RESULT_FIXTURE,
      frames: [
        {
          index: 0,
          requested_time: 15,
          actual_time: 15,
          status: 'ok',
          future_frame_metric: 123,
        },
      ],
      future_sample_field: true,
    },
  });
  assert.ok(sampleRes.ok && sampleRes.type === 'sample_video');
  const readSample = readBrowserResult(sampleReq, sampleRes.result, 20);
  assert.deepEqual(readSample, sampleRes.result);

  // Forward-compatible enum fallbacks tolerate future extension classifications.
  const futureInspect = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'inspect_video',
    result: { ...INSPECT_VIDEO_RESULT_FIXTURE, source_kind: 'mediastream' },
  });
  assert.ok(futureInspect.ok && futureInspect.type === 'inspect_video');
  assert.equal(futureInspect.result.source_kind, 'other');

  const futureSample = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'sample_video',
    result: {
      ...SAMPLE_VIDEO_RESULT_FIXTURE,
      capture_method: 'webcodecs',
      frames: [
        {
          index: 0,
          requested_time: 15,
          actual_time: 15,
          status: 'skipped',
        },
      ],
    },
  });
  assert.ok(futureSample.ok && futureSample.type === 'sample_video');
  assert.equal(futureSample.result.capture_method, 'other');
  assert.equal(futureSample.result.frames[0]?.status, 'other');

  const futureTrackStatus = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'inspect_video',
    result: {
      ...INSPECT_VIDEO_RESULT_FIXTURE,
      tracks: [
        {
          index: 0,
          kind: 'subtitles',
          label: 'Blocked',
          language: 'en',
          mode: 'disabled',
          cue_count: 0,
          has_track_element: false,
          status: 'blocked',
        },
        {
          index: 1,
          kind: 'subtitles',
          label: 'Omitted status',
          language: 'fr',
          mode: 'disabled',
          cue_count: null,
          has_track_element: true,
        },
      ],
    },
  });
  assert.ok(futureTrackStatus.ok && futureTrackStatus.type === 'inspect_video');
  assert.equal(futureTrackStatus.result.tracks[0]?.status, 'other');
  assert.equal(futureTrackStatus.result.tracks[1]?.status, undefined);
});

void it('enforces contact-sheet max_width and 1.4 MP pixel cap across wide and tall layouts', async () => {
  // 16 tiles with max_width=320 must not exceed 320px wide.
  {
    const { doc, video } = createVideoScene();
    video.duration = 160;
    const { sample } = createHarness({ video, doc, nodes: [video] });
    const result = await sample({ count: 16, maxWidth: 320 });
    assert.ok(typeof result.width === 'number' && result.width <= 320);
  }
  // Tall portrait video (aspect 4:1) at max_width=1920 stays within 1.4 MP pixel cap.
  {
    const { doc, video } = createVideoScene();
    video.videoWidth = 360;
    video.videoHeight = 1440;
    video.duration = 60;
    const { sample } = createHarness({ video, doc, nodes: [video] });
    const result = await sample({ count: 1, maxWidth: 1920 });
    assert.ok(
      typeof result.width === 'number' &&
        typeof result.height === 'number' &&
        result.width <= 1920 &&
        result.width * result.height <= 1_400_000,
    );
  }
});

void it('pre-probes tainted live video before mutating currentTime and switches to cors-decoder', async () => {
  const { doc, video } = createVideoScene();
  video.currentSrc = 'https://example.test/redirect-to-cdn.mp4';
  video.currentTime = 7;
  attachReadyProbe(doc, {
    duration: 60,
    onSetSrc: (target) => {
      assert.equal(target.crossOrigin, 'anonymous');
    },
  });

  const { sample, inputState } = createHarness({
    video,
    doc,
    nodes: [video],
    taintVideo: (drawn) => drawn === video,
  });
  const result = await sample({ timestamps: [10, 20] });
  assert.equal(result.capture_method, 'cors-decoder');
  assert.equal(inputState.invoked, false);
  assert.equal(video.currentTime, 7);
});

void it('revalidates live video source mid-sampling, skips restore on replacement media, and discards view', async () => {
  const { doc, video } = createVideoScene();
  video.currentTime = 4;
  let seeks = 0;
  video.onAssignTime = (target) => {
    seeks += 1;
    finishSeekAsync(target, 'seeked', () => {
      if (seeks === 2) {
        target.currentSrc = 'https://example.test/next-playlist-item.mp4';
      }
    });
  };

  const { sample, wasDiscarded } = createHarness({
    video,
    doc,
    nodes: [video],
  });
  const result = await sample({ timestamps: [10, 20, 30], restoreTime: true });
  assert.equal(seeks, 2);
  assert.equal(result.restored_time, null);
  assert.match(String(result.restore_error), /changed or detached/u);
  assert.equal(wasDiscarded(), true);
  assert.deepEqual(result.frames, [
    { index: 0, requested_time: 10, actual_time: 10, status: 'ok' },
    {
      index: 1,
      requested_time: 20,
      actual_time: null,
      status: 'failed',
      error: 'The pictured video changed while sampling.',
    },
    {
      index: 2,
      requested_time: 30,
      actual_time: null,
      status: 'failed',
      error: 'The pictured video changed while sampling.',
    },
  ]);
});

void it('preserves crossOrigin in hidden-decoder when a hidden cross-origin video has zero presented frames', async () => {
  const { doc, video } = createVideoScene();
  doc.hidden = true;
  video.readyState = FakeVideo.HAVE_NOTHING;
  video.totalVideoFrames = 0;
  video.crossOrigin = 'use-credentials';
  video.currentSrc = 'https://cdn.other.test/live.mp4';
  let seenCrossOrigin: string | null = null;
  attachReadyProbe(doc, {
    duration: 60,
    onSetSrc: (target) => {
      seenCrossOrigin = target.crossOrigin;
    },
  });

  const { sample, inputState } = createHarness({
    video,
    doc,
    nodes: [video],
  });
  const result = await sample({ timestamps: [5, 15] });
  assert.equal(result.capture_method, 'hidden-decoder');
  assert.equal(seenCrossOrigin, 'use-credentials');
  assert.equal(inputState.invoked, false);
});

void it('handles thumbnail half-open boundaries, gaps, out-of-bounds crops, referrerPolicy, and sprite limits', async () => {
  const { doc, video } = createVideoScene();
  video.duration = 100;
  attachThumbnailTrack(
    video,
    [
      { startTime: 0, endTime: 20, text: 'sheet.jpg#xywh=0,0,160,90' },
      // Gap between 20 (exclusive) and 40!
      { startTime: 40, endTime: 60, text: 'sheet.jpg#xywh=160,0,160,90' },
      // Adjacent boundary at 60 picks [60, 100]; inclusive end at 100 picks [60, 100].
      { startTime: 60, endTime: 100, text: 'sheet.jpg#xywh=0,90,160,90' },
    ],
    {
      label: 'Thumbnails',
      mode: 'disabled',
      src: 'https://thumbs.example.test/vtt/story.vtt',
    },
  );

  const { sample, fetchedUrls } = createHarness({
    video,
    doc,
    nodes: [video],
    bitmapSize: { width: 320, height: 180 },
  });
  const result = await sample({
    source: 'thumbnails',
    timestamps: [0, 20, 40, 60, 100],
  });
  assert.equal(initProp(fetchedUrls[0]?.init, 'referrerPolicy'), 'no-referrer');
  assert.deepEqual(result.frames, [
    { index: 0, requested_time: 0, actual_time: 0, status: 'ok' },
    {
      index: 1,
      requested_time: 20,
      actual_time: null,
      status: 'failed',
      error: 'No thumbnail cue covers this timestamp.',
    },
    { index: 2, requested_time: 40, actual_time: 40, status: 'ok' },
    { index: 3, requested_time: 60, actual_time: 60, status: 'ok' },
    { index: 4, requested_time: 100, actual_time: 60, status: 'ok' },
  ]);

  // Out-of-bounds crop is isolated to that tile.
  attachThumbnailTrack(
    video,
    [
      { startTime: 0, endTime: 50, text: 'sheet.jpg#xywh=0,0,160,90' },
      { startTime: 50, endTime: 100, text: 'sheet.jpg#xywh=300,0,160,90' },
    ],
    {
      label: 'Thumbnails',
      mode: 'disabled',
      src: 'https://thumbs.example.test/vtt/crop.vtt',
    },
  );
  const badCrop = await createHarness({
    video,
    doc,
    nodes: [video],
    bitmapSize: { width: 320, height: 180 },
  }).sample({ source: 'thumbnails', timestamps: [10, 70] });
  assert.deepEqual(badCrop.frames, [
    { index: 0, requested_time: 10, actual_time: 0, status: 'ok' },
    {
      index: 1,
      requested_time: 70,
      actual_time: null,
      status: 'failed',
      error: 'Thumbnail crop exceeds sprite image dimensions.',
    },
  ]);

  // Sprite HTTP 404, 8 MiB byte cap, decode error, and >32 MP bitmap cap (closing bitmap).
  for (const [opts, pattern] of [
    [{ fetchOk: false, fetchStatus: 404 }, /HTTP 404/u],
    [{ fetchBytes: 9 * 1024 * 1024 }, /exceeds 8 MiB limit/u],
    [{ decodeFails: true }, /could not be decoded/u],
  ] as const) {
    await assert.rejects(
      createHarness({ video, doc, nodes: [video], ...opts }).sample({
        source: 'thumbnails',
        timestamps: [5],
      }),
      pattern,
    );
  }
  const hugeBitmap = createHarness({
    video,
    doc,
    nodes: [video],
    bitmapSize: { width: 8000, height: 5000 },
  });
  await assert.rejects(
    hugeBitmap.sample({ source: 'thumbnails', timestamps: [5] }),
    /maximum pixel dimensions/u,
  );
  assert.equal(hugeBitmap.closedBitmaps(), 1);
});

void it('enforces max_chars on the first cue, reports track error status, and skips track flips when budget is expired', async () => {
  const trackStatuses = (result: InspectVideoResult): (string | undefined)[] =>
    result.tracks.map((track) => track.status);
  const { doc, video } = createVideoScene();
  const longTrack = new FakeTrack({
    kind: 'subtitles',
    label: 'English',
    language: 'en',
    mode: 'disabled',
    cues: [{ startTime: 0, endTime: 5, text: 'A'.repeat(400) }],
  });
  const brokenTrack = new FakeTrack({
    kind: 'chapters',
    label: 'Chapters',
    language: 'en',
    mode: 'disabled',
    cues: [],
  });
  video.trackElements = [
    new FakeTrackElement(longTrack, { isDefault: true }),
    new FakeTrackElement(brokenTrack, { readyState: FakeTrackElement.ERROR }),
  ];

  const { inspect } = createHarness({ video, doc, nodes: [video] });
  const result = await inspect({ maxChars: 200 });
  assert.equal(result.truncated, true);
  assert.deepEqual(result.cues, [{ start: 0, end: 5, text: 'A'.repeat(200) }]);
  assert.deepEqual(trackStatuses(result), ['loaded', 'error']);

  // Expired budget must not flip disabled tracks.
  const untouchedTrack = new FakeTrack({
    kind: 'subtitles',
    label: 'French',
    language: 'fr',
    mode: 'disabled',
    cues: [{ startTime: 0, endTime: 2, text: 'Bonjour' }],
  });
  video.trackElements = [new FakeTrackElement(untouchedTrack)];
  const expired = await inspect({ untilMs: Date.now() - 10 });
  assert.deepEqual(untouchedTrack.modeHistory, []);
  assert.deepEqual(trackStatuses(expired), ['timeout']);
});

void it('targetAtPoint with videoTarget resolves direct video hits, overlays, overlaps, stale states, and iframe bypass', () => {
  // Direct hit on front video succeeds even when a second video overlaps behind it.
  {
    const doc = new FakeDocument();
    const back = new FakeVideo(doc);
    const front = new FakeVideo(doc);
    doc.elements = [front, back];
    const { target } = createHarness({
      video: front,
      doc,
      nodes: [back, front],
      interactionHit: front,
    });
    assert.deepEqual(target({ videoTarget: true }), {
      type: 'target',
      elementId: 2,
      frame: false,
    });
  }

  // Overlay hit over a single video resolves that video; over two overlapping videos rejects.
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    const overlay = new FakeNode(doc);
    doc.elements = [overlay, video];
    const single = createHarness({
      video,
      doc,
      nodes: [video, overlay],
      interactionHit: overlay,
    });
    assert.deepEqual(single.target({ videoTarget: true }), {
      type: 'target',
      elementId: 1,
      frame: false,
    });

    const second = new FakeVideo(doc);
    const ambiguous = createHarness({
      video,
      doc,
      nodes: [video, second, overlay],
      interactionHit: overlay,
    });
    assert.throws(
      () => ambiguous.target({ videoTarget: true }),
      /Multiple overlapping videos/u,
    );
  }

  // Viewport resize and changed fingerprint reject as stale; iframe hit bypasses videoTarget.
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    doc.elements = [video];
    const resized = createHarness({
      video,
      doc,
      nodes: [video],
      viewport: { width: 800, height: 600 },
      interactionHit: video,
    });
    assert.throws(
      () => resized.target({ videoTarget: true }),
      StaleSourceReferenceError,
    );

    const staleFp = createHarness({
      video,
      doc,
      nodes: [video],
      interactionHit: video,
      fingerprintOverride: () => 'changed',
    });
    assert.throws(
      () => staleFp.target({ videoTarget: true }),
      StaleSourceReferenceError,
    );

    const frame = new FakeIFrame(doc);
    const iframeHarness = createHarness({
      video,
      doc,
      nodes: [video, frame],
      interactionHit: frame,
    });
    assert.deepEqual(iframeHarness.target({ videoTarget: true }), {
      type: 'target',
      elementId: 2,
      frame: true,
    });
  }
});

void it('handles live restoreTime=false, restore failure, mid-sampling spinner overlay, elapsed playing restore, and encode caps', async () => {
  // restoreTime: false skips restore seek, returns restoredTime: null, discards capture.
  {
    const { doc, video } = createVideoScene();
    video.currentTime = 4;
    const { sample, wasDiscarded } = createHarness({
      video,
      doc,
      nodes: [video],
    });
    const res = await sample({ timestamps: [12], restoreTime: false });
    assert.equal(res.restored_time, null);
    assert.equal(res.restore_error, undefined);
    assert.equal(video.currentTime, 12);
    assert.equal(wasDiscarded(), true);
  }

  // Restore seek failure still returns sampled contact sheet, sets restoreError, and discards capture.
  {
    const { doc, video } = createVideoScene();
    video.currentTime = 5;
    let seeks = 0;
    video.onAssignTime = (target) => {
      seeks += 1;
      finishSeekAsync(target, seeks === 2 ? 'error' : 'seeked');
    };
    const { sample, wasDiscarded } = createHarness({
      video,
      doc,
      nodes: [video],
    });
    const res = await sample({ timestamps: [20], restoreTime: true });
    assert.equal(res.restored_time, null);
    assert.match(String(res.restore_error), /Could not restore/u);
    assert.equal(wasDiscarded(), true);
  }

  // A temporary opaque spinner appearing after tile 0 stops remaining tiles yet STILL restores playback.
  {
    const { doc, video } = createVideoScene();
    video.treeOrder = 1;
    video.currentTime = 6;
    const spinner = new FakeNode(doc);
    spinner.tagSelector = 'img';
    spinner.treeOrder = 2;
    let seeks = 0;
    video.onAssignTime = (target) => {
      seeks += 1;
      finishSeekAsync(target, 'seeked', () => {
        if (seeks === 1) {
          doc.elements = [spinner, video];
        }
      });
    };
    const { sample, wasDiscarded } = createHarness({
      video,
      doc,
      nodes: [video, spinner],
    });
    const res = await sample({ timestamps: [10, 20], restoreTime: true });
    assert.equal(res.restored_time, 6);
    assert.equal(res.restore_error, undefined);
    assert.equal(wasDiscarded(), false);
  }

  // Expired budget before tile 0 issues 0 seeks, keeps inputState.invoked=false, and does not restore.
  {
    const { doc, video } = createVideoScene();
    video.currentTime = 8;
    let assigned = 0;
    video.onAssignTime = () => {
      assigned += 1;
    };
    const { sample, inputState, wasDiscarded } = createHarness({
      video,
      doc,
      nodes: [video],
      now: () => 10_000,
    });
    await assert.rejects(
      sample({ timestamps: [15], untilMs: 10_500 }),
      /Sampling budget expired/u,
    );
    assert.equal(assigned, 0);
    assert.equal(inputState.invoked, false);
    assert.equal(wasDiscarded(), false);
  }

  // Playing live blob: video restores to originalTime + elapsed time via controlled clock.
  {
    let clock = 1_000;
    const { doc, video } = createVideoScene();
    video.paused = false;
    video.currentSrc = 'blob:https://example.test/abc';
    video.currentTime = 10;
    video.onAssignTime = (target) => {
      clock += 2_000;
      finishSeekAsync(target);
    };
    const { sample } = createHarness({
      video,
      doc,
      nodes: [video],
      now: () => clock,
    });
    const res = await sample({
      timestamps: [30],
      restoreTime: true,
      untilMs: 20_000,
    });
    assert.equal(res.capture_method, 'live');
    assert.equal(res.restored_time, 12);
  }

  // encodeContactSheet rejects oversized PNG (> 4,000,000 base64 chars).
  {
    const { doc, video } = createVideoScene();
    const { sample } = createHarness({
      video,
      doc,
      nodes: [video],
      pngBytes: 3_000_003,
    });
    await assert.rejects(
      sample({ timestamps: [10] }),
      /exceeded the maximum image size/u,
    );
  }
});

void it('inspectVideo awaits async LOADING track elements and cleans up listeners', async () => {
  const { doc, video } = createVideoScene();
  const asyncTrack = new FakeTrack({
    kind: 'subtitles',
    label: 'Async EN',
    language: 'en',
    mode: 'disabled',
    cues: [],
  });
  const trackEl = new FakeTrackElement(asyncTrack, {
    isDefault: true,
    readyState: FakeTrackElement.LOADING,
  });
  asyncTrack.onEnable = (track) => {
    queueMicrotask(() => {
      track.loadedCues = [{ startTime: 2, endTime: 4, text: 'Loaded async' }];
      trackEl.readyState = FakeTrackElement.LOADED;
      trackEl.emit('load');
    });
  };
  video.trackElements = [trackEl];

  const { inspect } = createHarness({ video, doc, nodes: [video] });
  const result = await inspect();
  assert.deepEqual(result.cues, [{ start: 2, end: 4, text: 'Loaded async' }]);
  assert.equal(asyncTrack.mode, 'disabled');
  assert.equal(trackEl.listeners.get('load')?.size ?? 0, 0);
});

void it('covers final hardening regressions: moved direct video, playbackRate restore, all-failed restore error, enabled empty track, per-cue clip flag, and tolerant socket size caps', async () => {
  // Direct video hit that moved into (50,50) after see_page rejects as stale.
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.rects = [{ x: 400, y: 400, width: 320, height: 240 }];
    doc.elements = [video];
    const harness = createHarness({
      video,
      doc,
      nodes: [video],
      interactionHit: video,
    });
    // Move video into (50,50) after capture snapshot was recorded at (400,400).
    video.rects = [{ x: 0, y: 0, width: 320, height: 240 }];
    assert.throws(
      () => harness.target({ videoTarget: true }),
      StaleSourceReferenceError,
    );
  }

  // Playing video at 2x playbackRate compensates elapsed time using playbackRate.
  {
    let clock = 1_000;
    const { doc, video } = createVideoScene();
    video.paused = false;
    video.playbackRate = 2;
    video.currentSrc = 'blob:https://example.test/fast';
    video.currentTime = 10;
    video.onAssignTime = (target) => {
      clock += 2_000;
      finishSeekAsync(target);
    };
    const { sample } = createHarness({
      video,
      doc,
      nodes: [video],
      now: () => clock,
    });
    const res = await sample({
      timestamps: [30],
      restoreTime: true,
      untilMs: 20_000,
    });
    assert.equal(res.restored_time, 14);
  }

  // When all tiles fail after a live seek AND restore also fails, restoreError is preserved in the thrown error.
  {
    const { doc, video } = createVideoScene();
    video.currentTime = 5;
    video.onAssignTime = (target, next) => {
      if (next === 5) {
        throw new Error('Restore refused');
      }
      target.seeking = true;
      queueMicrotask(() => {
        target.readyState = FakeVideo.HAVE_METADATA;
        target.seeking = false;
        target.emit('seeked');
      });
    };
    const { sample, wasDiscarded } = createHarness({
      video,
      doc,
      nodes: [video],
    });
    await assert.rejects(
      sample({ timestamps: [20], restoreTime: true }),
      /No decoded frame available after seeking.*Could not restore playback time: Restore refused/u,
    );
    assert.equal(wasDiscarded(), true);
  }

  // Enabled empty addTextTrack() (no <track> element) returns 'empty' immediately without waiting,
  // and a >2000-char cue with maxChars=3000 sets truncated: true.
  {
    const { doc, video } = createVideoScene();
    const emptyShowing = new FakeTrack({
      kind: 'subtitles',
      label: 'Programmatic',
      language: 'en',
      mode: 'showing',
      cues: [],
    });
    video.extraTracks = [emptyShowing];
    const fakeNow = 10_000;
    const emptyRes = await createHarness({
      video,
      doc,
      nodes: [video],
      now: () => fakeNow,
    }).inspect({ untilMs: fakeNow + 5_000 });
    assert.equal(fakeNow, 10_000);
    assert.equal(emptyRes.tracks[0]?.status, 'empty');

    const longCueTrack = new FakeTrack({
      kind: 'subtitles',
      label: 'Long',
      language: 'en',
      mode: 'showing',
      cues: [{ startTime: 0, endTime: 5, text: 'X'.repeat(2_500) }],
    });
    video.extraTracks = [longCueTrack];
    const clippedRes = await createHarness({
      video,
      doc,
      nodes: [video],
    }).inspect({ maxChars: 3_000 });
    assert.equal(clippedRes.truncated, true);
    assert.deepEqual(clippedRes.cues, [
      { start: 0, end: 5, text: 'X'.repeat(2_000) },
    ]);
  }

  // Worker socket schema accepts mixed-version PNG (>4M chars) and cue (>2000 chars) replies without closing the socket.
  const id = '33333333-3333-4333-8333-333333333333';
  const bigSample = browserResponseSchema.safeParse({
    id,
    ok: true,
    type: 'sample_video',
    result: {
      ...SAMPLE_VIDEO_RESULT_FIXTURE,
      png: 'A'.repeat(4_000_004),
    },
  });
  assert.equal(bigSample.success, true);
});

void it('inspectVideo discovers non-<track> HLS and TTML subtitles, hydrates empty JS tracks, and excludes thumbnails and foreign <track> URLs', async () => {
  // 1. Hydrate an empty JS-added native track from an HLS master playlist + select second language
  const doc = new FakeDocument();
  const video = new FakeVideo(doc);
  video.duration = 120;
  video.currentSrc = 'blob:https://example.test/123';
  video.extraTracks = [
    new FakeTrack({
      kind: 'subtitles',
      label: 'English',
      language: 'en',
      mode: 'showing',
      cues: [],
    }),
  ];
  doc.elements = [video];

  const hlsResponses = {
    'https://stream.cdn.test/master.m3u8': {
      contentType: 'application/vnd.apple.mpegurl',
      body: `#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="sub-en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="French",LANGUAGE="fr",DEFAULT=NO,URI="sub-fr.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1000000
video.m3u8`,
    },
    'https://stream.cdn.test/sub-en.m3u8': {
      contentType: 'application/vnd.apple.mpegurl',
      body: '#EXTM3U\n#EXTINF:30,\n0.vtt\n#EXTINF:30,\n1.vtt\n#EXT-X-ENDLIST',
    },
    'https://stream.cdn.test/0.vtt': {
      contentType: 'text/vtt',
      body: 'WEBVTT\n\n00:00:05.000 --> 00:00:09.000\nHello from HLS\n',
    },
    'https://stream.cdn.test/1.vtt': {
      contentType: 'text/vtt',
      body: 'WEBVTT\n\n00:00:35.000 --> 00:00:40.000\nSecond segment\n',
    },
    'https://stream.cdn.test/sub-fr.m3u8': {
      contentType: 'application/vnd.apple.mpegurl',
      body: '#EXTM3U\n#EXTINF:30,\nfr-0.vtt\n#EXT-X-ENDLIST',
    },
    'https://stream.cdn.test/fr-0.vtt': {
      contentType: 'text/vtt',
      body: 'WEBVTT\n\n00:00:05.000 --> 00:00:09.000\nBonjour HLS\n',
    },
    'https://cdn.test/storyboard.vtt': {
      contentType: 'text/vtt',
      body: 'WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nsprite.jpg#xywh=0,0,160,90\n',
    },
    'https://example.test/other-video.vtt': {
      contentType: 'text/vtt',
      body: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nWrong video\n',
    },
  };

  const harness = createHarness({
    video,
    doc,
    nodes: [video],
    observedResources: [
      {
        name: 'https://stream.cdn.test/master.m3u8',
        contentType: 'application/vnd.apple.mpegurl',
      },
      // Should be excluded because it belongs to a <track> element in the document
      {
        name: 'https://example.test/other-video.vtt',
        contentType: 'text/vtt',
      },
    ],
    documentTrackSrcs: ['https://example.test/other-video.vtt'],
    fetchTextResponses: hlsResponses,
  });

  const enRes = await harness.inspect();
  assert.equal(enRes.selected_track, 0);
  assert.deepEqual(enRes.cues, [
    { start: 5, end: 9, text: 'Hello from HLS' },
    { start: 35, end: 40, text: 'Second segment' },
  ]);
  // Native track 0 was hydrated in place, French appended as track 1; other-video.vtt excluded
  assert.equal(enRes.tracks.length, 2);
  assert.equal(enRes.tracks[0]?.status, 'loaded');
  assert.equal(enRes.tracks[1]?.language, 'fr');
  // Cross-origin HLS fetch used credentials: 'omit'
  assert.equal(
    harness.fetchedUrls.every(
      (f) => initProp(f.init, 'credentials') === 'omit',
    ),
    true,
  );

  // Explicit track=1 selects the appended French HLS subtitle track
  const frRes = await harness.inspect({ track: 1 });
  assert.equal(frRes.selected_track, 1);
  assert.deepEqual(frRes.cues, [{ start: 5, end: 9, text: 'Bonjour HLS' }]);

  // 2. Storyboard VTT fetched via fetch() is probed first, detected as thumbnailOnly,
  // dropped from tracks, and inspectVideo falls through to the direct TTML track.
  const doc2 = new FakeDocument();
  const video2 = new FakeVideo(doc2);
  video2.duration = 60;
  doc2.elements = [video2];
  const ttmlHarness = createHarness({
    video: video2,
    doc: doc2,
    nodes: [video2],
    observedResources: [
      { name: 'https://cdn.test/storyboard.vtt', contentType: 'text/vtt' },
      {
        name: 'https://example.test/captions.ttml',
        contentType: 'application/ttml+xml',
      },
    ],
    fetchTextResponses: {
      'https://cdn.test/storyboard.vtt':
        hlsResponses['https://cdn.test/storyboard.vtt'],
      'https://example.test/captions.ttml': {
        contentType: 'application/ttml+xml',
        body: '<tt><body><div><p begin="2s" end="5s">TTML caption</p></div></body></tt>',
      },
    },
  });
  const ttmlRes = await ttmlHarness.inspect();
  assert.deepEqual(ttmlRes.cues, [{ start: 2, end: 5, text: 'TTML caption' }]);
  const ttmlTracks = Array.isArray(ttmlRes.tracks) ? ttmlRes.tracks : [];
  // Storyboard VTT was dropped cleanly so only the real TTML subtitle track remains
  assert.equal(ttmlTracks.length, 1);
  assert.equal(ttmlRes.selected_track, 0);

  // Follow-up explicit track: 0 resolves the same TTML track (storyboard stays excluded)
  const explicitTtml = await ttmlHarness.inspect({ track: 0 });
  assert.equal(explicitTtml.selected_track, 0);
  assert.deepEqual(explicitTtml.cues, [
    { start: 2, end: 5, text: 'TTML caption' },
  ]);
});

void it('reports restore_error and viewInvalidated when live restore is clamped, disabled, or fails, and keeps viewInvalidated false on clean restore, decoders, thumbnails, and pre-tile budget expiry', async () => {
  // Clamped restore -> viewInvalidated: true
  {
    const { doc, video } = createVideoScene();
    video.duration = 60;
    video.currentTime = 5;
    let calls = 0;
    video.onAssignTime = (target, next) => {
      calls += 1;
      target.setTimeWithoutNotify(calls === 2 ? 25 : next);
      finishSeekAsync(target);
    };
    const harness = createHarness({ video, doc, nodes: [video] });
    const res = await harness.sample({ timestamps: [30], restoreTime: true });
    assert.equal(res.restored_time, 25);
    assert.match(res.restore_error ?? '', /landed at 25\.0s/u);
    assert.equal(harness.wasDiscarded(), true);
    assert.equal(harness.lastViewInvalidated(), true);
  }
  // Clean restore -> viewInvalidated: false
  {
    const { doc, video } = createVideoScene();
    video.duration = 60;
    video.currentTime = 5;
    const harness = createHarness({ video, doc, nodes: [video] });
    const res = await harness.sample({ timestamps: [30], restoreTime: true });
    assert.equal(res.restore_error, undefined);
    assert.equal(harness.lastViewInvalidated(), false);
  }
  // restoreTime: false -> viewInvalidated: true
  {
    const { doc, video } = createVideoScene();
    video.duration = 60;
    const harness = createHarness({ video, doc, nodes: [video] });
    await harness.sample({ timestamps: [30], restoreTime: false });
    assert.equal(harness.lastViewInvalidated(), true);
  }
  // Detached CORS decoder -> viewInvalidated: false
  {
    const { doc, video } = createVideoScene();
    video.duration = 20;
    video.currentSrc = 'https://cdn.other.test/cors.mp4';
    video.crossOrigin = null;
    attachReadyProbe(doc, { duration: 20 });
    const harness = createHarness({ video, doc, nodes: [video] });
    const res = await harness.sample({ timestamps: [5], restoreTime: false });
    assert.equal(res.capture_method, 'cors-decoder');
    assert.equal(harness.lastViewInvalidated(), false);
  }
  // Thumbnails -> viewInvalidated: false and peakOpenBitmaps: 1
  {
    const { doc, video } = createVideoScene();
    video.duration = 20;
    attachThumbnailTrack(video, [
      {
        startTime: 0,
        endTime: 10,
        text: 'https://cdn.test/sprite-1.jpg#xywh=0,0,160,90',
      },
      {
        startTime: 10,
        endTime: 20,
        text: 'https://cdn.test/sprite-2.jpg#xywh=0,0,160,90',
      },
    ]);
    const harness = createHarness({ video, doc, nodes: [video] });
    const res = await harness.sample({
      source: 'thumbnails',
      timestamps: [5, 15],
    });
    assert.equal(res.frames.filter((f) => f.status === 'ok').length, 2);
    assert.equal(harness.closedBitmaps(), 2);
    assert.equal(harness.peakOpenBitmaps(), 1);
    assert.equal(harness.lastViewInvalidated(), false);
  }
});

void it('rejects detached CORS decoder with mismatched duration, dimensions, or finite duration for a live stream without touching the live video', async () => {
  for (const testCase of [
    {
      duration: 120,
      src: 'https://cdn.other.test/full.mp4',
      probe: { duration: 15 },
      expected: /different duration/u,
    },
    {
      duration: 60,
      videoWidth: 1280,
      videoHeight: 720,
      src: 'https://cdn.other.test/full.mp4',
      probe: { duration: 60, videoWidth: 640, videoHeight: 360 },
      expected: /different dimensions/u,
    },
    {
      duration: Number.POSITIVE_INFINITY,
      src: 'https://cdn.other.test/live.mp4',
      probe: { duration: 15 },
      expected: /different duration/u,
    },
  ]) {
    const { doc, video } = createVideoScene();
    video.duration = testCase.duration;
    if (testCase.videoWidth !== undefined)
      video.videoWidth = testCase.videoWidth;
    if (testCase.videoHeight !== undefined)
      video.videoHeight = testCase.videoHeight;
    video.currentSrc = testCase.src;
    video.crossOrigin = null;
    attachReadyProbe(doc, testCase.probe);
    const harness = createHarness({ video, doc, nodes: [video] });
    await assert.rejects(
      harness.sample({ timestamps: [5] }),
      testCase.expected,
    );
    assert.equal(harness.inputState.invoked, false);
  }
});

void it('enforces CSP connect-src refusals, legacy pre-update fail-closed, initial HTTPS scheme checks, redirect: error, and final-URL checks for subtitles and sprites', async () => {
  const makeLoads = (ready: boolean): DocumentLoads => ({
    requested: new Set(),
    requestedCharacters: 0,
    requestedFull: false,
    refused: null,
    observer: new PerformanceObserver(() => undefined),
    ...(ready ? { connectRefused: null, connectRefusedReady: true } : {}),
  });

  // 1. connect-src refused subtitle is never fetched; valid subtitle still loads with redirect: 'error'
  {
    const { doc, video } = createVideoScene();
    const loads = makeLoads(true);
    noteConnectRefusal(loads, 'https://cdn.test/refused.vtt');
    const harness = createHarness({
      video,
      doc,
      nodes: [video],
      documentLoads: loads,
      observedResources: [
        { name: 'https://cdn.test/refused.vtt', contentType: 'text/vtt' },
        { name: 'https://cdn.test/ok.vtt', contentType: 'text/vtt' },
      ],
      fetchTextResponses: {
        'https://cdn.test/refused.vtt': {
          contentType: 'text/vtt',
          body: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nSecret\n',
        },
        'https://cdn.test/ok.vtt': {
          contentType: 'text/vtt',
          body: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nAllowed\n',
        },
      },
    });
    const res = await harness.inspect();
    assert.deepEqual(res.cues, [{ start: 1, end: 2, text: 'Allowed' }]);
    assert.deepEqual(
      harness.fetchedUrls.map((f) => f.url),
      ['https://cdn.test/ok.vtt'],
    );
    assert.equal(initProp(harness.fetchedUrls[0]?.init, 'redirect'), 'error');
  }

  // 2. connect-src refused sprite fails with "refused by page policy" and is not fetched, while other sprites render
  {
    const { doc, video } = createVideoScene();
    video.duration = 20;
    const loads = makeLoads(true);
    noteConnectRefusal(loads, 'https://cdn.test/refused-sprite.jpg');
    attachThumbnailTrack(video, [
      {
        startTime: 0,
        endTime: 10,
        text: 'https://cdn.test/refused-sprite.jpg#xywh=0,0,160,90',
      },
      {
        startTime: 10,
        endTime: 20,
        text: 'https://cdn.test/good-sprite.jpg#xywh=0,0,160,90',
      },
    ]);
    const harness = createHarness({
      video,
      doc,
      nodes: [video],
      documentLoads: loads,
    });
    const res = await harness.sample({
      source: 'thumbnails',
      timestamps: [5, 15],
    });
    const [frame0, frame1] = res.frames;
    assert.ok(frame0 !== undefined && frame1 !== undefined);
    assert.equal(frame0.status, 'failed');
    assert.match(frame0.error ?? '', /refused by page policy/u);
    assert.equal(frame1.status, 'ok');
    assert.deepEqual(
      harness.fetchedUrls.map((f) => f.url),
      ['https://cdn.test/good-sprite.jpg'],
    );
    assert.equal(initProp(harness.fetchedUrls[0]?.init, 'redirect'), 'error');
  }

  // 3. Pre-update DocumentLoads (missing connectRefusedReady) fails closed for isolated-world sprite fetches
  {
    const { doc, video } = createVideoScene();
    video.duration = 20;
    attachThumbnailTrack(video, [
      {
        startTime: 0,
        endTime: 10,
        text: 'https://cdn.test/sprite.jpg#xywh=0,0,160,90',
      },
    ]);
    const harness = createHarness({
      video,
      doc,
      nodes: [video],
      documentLoads: makeLoads(false),
    });
    await assert.rejects(
      harness.sample({ source: 'thumbnails', timestamps: [5] }),
      /refused by page policy/u,
    );
    assert.equal(harness.fetchedUrls.length, 0);
  }

  // 4. Initial http:// URL on https:// document is rejected before fetch for subtitles
  {
    const { doc, video } = createVideoScene();
    doc.baseURI = 'https://example.test/watch';
    const harness = createHarness({
      video,
      doc,
      nodes: [video],
      observedResources: [
        { name: 'http://cdn.test/insecure.vtt', contentType: 'text/vtt' },
      ],
      fetchTextResponses: {
        'http://cdn.test/insecure.vtt': {
          contentType: 'text/vtt',
          body: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nInsecure\n',
        },
      },
    });
    const res = await harness.inspect();
    assert.deepEqual(res.cues, []);
    assert.equal(harness.fetchedUrls.length, 0);
  }

  // 5. Defense-in-depth response.url checks reject HTTPS->HTTP downgrade and redirect to refused URL
  {
    const { doc, video } = createVideoScene();
    const loads = makeLoads(true);
    noteRefusal(loads, 'https://blocked.test/secret.vtt');
    const harness = createHarness({
      video,
      doc,
      nodes: [video],
      documentLoads: loads,
      observedResources: [
        { name: 'https://cdn.test/downgrade.vtt', contentType: 'text/vtt' },
        { name: 'https://cdn.test/to-refused.vtt', contentType: 'text/vtt' },
      ],
      fetchTextResponses: {
        'https://cdn.test/downgrade.vtt': {
          contentType: 'text/vtt',
          url: 'http://cdn.test/downgrade.vtt',
          body: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nDowngraded\n',
        },
        'https://cdn.test/to-refused.vtt': {
          contentType: 'text/vtt',
          url: 'https://blocked.test/secret.vtt',
          body: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nBlocked\n',
        },
      },
    });
    const res0 = await harness.inspect();
    assert.deepEqual(res0.cues, []);
    assert.equal(res0.tracks[0]?.status, 'error');
    const res1 = await harness.inspect({ track: 1 });
    assert.deepEqual(res1.cues, []);
    assert.equal(res1.tracks[1]?.status, 'error');
  }
  {
    const { doc, video } = createVideoScene();
    video.duration = 20;
    attachThumbnailTrack(video, [
      {
        startTime: 0,
        endTime: 10,
        text: 'https://cdn.test/sprite-down.jpg#xywh=0,0,160,90',
      },
    ]);
    const harness = createHarness({
      video,
      doc,
      nodes: [video],
      fetchFinalUrls: {
        'https://cdn.test/sprite-down.jpg': 'http://cdn.test/sprite-down.jpg',
      },
    });
    await assert.rejects(
      harness.sample({ source: 'thumbnails', timestamps: [5] }),
      /redirect violated/u,
    );
  }
});

void it('defeats document.baseURI clobbering and blocks http: downgrade via <base> or srcdoc while preserving https: and genuine http: documents', async () => {
  const vttResponse = (text: string) => ({
    contentType: 'text/vtt',
    body: `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n${text}\n`,
  });

  // 1. Clobbered document.baseURI (<img name="baseURI">) still resolves relative video src
  // via Node.prototype.baseURI and blocks http:// subtitle fetches on HTTPS documents.
  {
    const { doc, video } = createVideoScene();
    doc.baseURI = 'https://example.test/watch';
    video.currentSrc = '/media/clip.mp4';
    Object.defineProperty(doc, 'baseURI', {
      value: { tagName: 'IMG' },
      configurable: true,
    });
    const harness = createHarness({
      video,
      doc,
      nodes: [video],
      observedResources: [
        { name: 'http://127.0.0.1/secret.vtt', contentType: 'text/vtt' },
      ],
      fetchTextResponses: {
        'http://127.0.0.1/secret.vtt': vttResponse('Leaked'),
      },
    });
    const res = await harness.inspect();
    assert.equal(res.source_kind, 'same-origin');
    assert.deepEqual(res.cues, []);
    assert.equal(harness.fetchedUrls.length, 0);
  }

  // 2. HTTPS document, HTTPS about:srcdoc, sandboxed opaque about:srcdoc with
  // <base href="http://127.0.0.1/">, and http: origin/location with https: baseURI
  // all block http:// while still allowing https://.
  const blockedContexts = [
    {
      origin: 'https://example.test',
      locationProtocol: 'https:',
      baseURI: 'http://127.0.0.1/',
      httpUrl: 'http://127.0.0.1/local.vtt',
      httpsUrl: 'https://cdn.example.org/allowed.vtt',
      allowedText: 'Allowed',
    },
    {
      origin: 'https://example.test',
      locationProtocol: 'about:',
      baseURI: 'http://127.0.0.1/',
      httpUrl: 'http://127.0.0.1/local.vtt',
      httpsUrl: 'https://cdn.example.org/allowed.vtt',
      allowedText: 'Allowed',
    },
    {
      origin: 'null',
      locationProtocol: 'about:',
      baseURI: 'http://127.0.0.1/',
      httpUrl: 'http://127.0.0.1/local.vtt',
      httpsUrl: 'https://cdn.example.org/allowed.vtt',
      allowedText: 'Allowed',
    },
    {
      origin: 'http://local.test',
      locationProtocol: 'http:',
      baseURI: 'https://secure.test/',
      httpUrl: 'http://local.test/blocked.vtt',
      httpsUrl: 'https://secure.test/allowed.vtt',
      allowedText: 'Allowed HTTPS',
    },
  ] as const;
  for (const ctx of blockedContexts) {
    const { doc, video } = createVideoScene();
    doc.baseURI = ctx.baseURI;
    const harness = createHarness({
      video,
      doc,
      nodes: [video],
      origin: ctx.origin,
      locationProtocol: ctx.locationProtocol,
      observedResources: [
        { name: ctx.httpUrl, contentType: 'text/vtt' },
        { name: ctx.httpsUrl, contentType: 'text/vtt' },
      ],
      fetchTextResponses: {
        [ctx.httpUrl]: vttResponse('Blocked'),
        [ctx.httpsUrl]: vttResponse(ctx.allowedText),
      },
    });
    const res0 = await harness.inspect();
    assert.equal(
      harness.fetchedUrls.length,
      0,
      `http track must not fetch: context=${JSON.stringify(ctx)}`,
    );
    assert.deepEqual(res0.cues, []);
    const res1 = await harness.inspect({ track: 1 });
    assert.deepEqual(
      harness.fetchedUrls.map((f) => f.url),
      [ctx.httpsUrl],
      `https track must still fetch: context=${JSON.stringify(ctx)}`,
    );
    assert.equal(res1.cues[0]?.text, ctx.allowedText);
  }

  // 3. Genuine http:// documents (including with clobbered own document.baseURI)
  // and http://-inherited about:srcdoc keep http:// working via Node.prototype.baseURI.
  const allowedHttpContexts = [
    {
      locationProtocol: 'http:',
      clobberBaseURI: false,
      httpUrl: 'http://local.test/subs.vtt',
      cueText: 'Local HTTP',
    },
    {
      locationProtocol: 'about:',
      clobberBaseURI: false,
      httpUrl: 'http://local.test/subs.vtt',
      cueText: 'Local HTTP',
    },
    {
      locationProtocol: 'http:',
      clobberBaseURI: true,
      httpUrl: 'http://local.test/clobbered-http.vtt',
      cueText: 'Clobbered HTTP',
    },
  ] as const;
  for (const ctx of allowedHttpContexts) {
    const { doc, video } = createVideoScene();
    doc.baseURI = 'http://local.test/watch';
    if (ctx.clobberBaseURI) {
      Object.defineProperty(doc, 'baseURI', {
        value: { tagName: 'IMG' },
        configurable: true,
      });
    }
    const harness = createHarness({
      video,
      doc,
      nodes: [video],
      origin: 'http://local.test',
      locationProtocol: ctx.locationProtocol,
      observedResources: [{ name: ctx.httpUrl, contentType: 'text/vtt' }],
      fetchTextResponses: {
        [ctx.httpUrl]: vttResponse(ctx.cueText),
      },
    });
    const res = await harness.inspect();
    assert.equal(res.cues[0]?.text, ctx.cueText);
    assert.deepEqual(
      harness.fetchedUrls.map((f) => f.url),
      [ctx.httpUrl],
    );
  }
});

void it('skips document-wide subtitle discovery for multi-video documents (including shadow-DOM videos) and keeps track indices stable after storyboard caching', async () => {
  // Light-DOM and open shadow-DOM multi-video documents both suppress document-wide discovery
  for (const mode of ['light-dom', 'shadow-dom'] as const) {
    const doc = new FakeDocument();
    const v1 = new FakeVideo(doc);
    const v2 = new FakeVideo(doc);
    doc.elements = [v1];
    if (mode === 'light-dom') {
      doc.videos = [v1, v2];
    } else {
      doc.videos = [v1];
      const hostNode = new FakeNode(doc);
      hostNode.shadowRoot = new FakeShadowRoot((selector) =>
        selector === 'video' ? [v2] : [],
      );
      doc.allElements = [hostNode];
    }
    const vttUrl = `https://example.test/${mode}.vtt`;
    const harness = createHarness({
      video: v1,
      doc,
      nodes: [v1],
      observedResources: [{ name: vttUrl, contentType: 'text/vtt' }],
      fetchTextResponses: {
        [vttUrl]: {
          contentType: 'text/vtt',
          body: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nOther video\n',
        },
      },
    });
    const res = await harness.inspect();
    assert.deepEqual(res.cues, []);
    assert.equal(harness.fetchedUrls.length, 0);
  }

  // Stable track index with 1 empty native track + [storyboard, captions] across repeated inspect calls
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.duration = 60;
    video.extraTracks = [
      new FakeTrack({
        kind: 'subtitles',
        label: 'Empty native',
        language: 'en',
        mode: 'showing',
        cues: [],
      }),
    ];
    doc.elements = [video];
    const harness = createHarness({
      video,
      doc,
      nodes: [video],
      observedResources: [
        { name: 'https://cdn.test/storyboard.vtt', contentType: 'text/vtt' },
        { name: 'https://cdn.test/captions.vtt', contentType: 'text/vtt' },
      ],
      fetchTextResponses: {
        'https://cdn.test/storyboard.vtt': {
          contentType: 'text/vtt',
          body: 'WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nsprite.jpg#xywh=0,0,160,90\n',
        },
        'https://cdn.test/captions.vtt': {
          contentType: 'text/vtt',
          body: 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nCaption text\n',
        },
      },
    });
    const first = await harness.inspect();
    assert.equal(first.selected_track, 1);
    assert.deepEqual(first.cues, [{ start: 1, end: 3, text: 'Caption text' }]);
    const second = await harness.inspect({ track: 1 });
    assert.equal(second.selected_track, 1);
    assert.deepEqual(second.cues, [{ start: 1, end: 3, text: 'Caption text' }]);
  }
});

void it('rejects mid-inspect, mid-thumbnail, and mid-frame-encode target/src changes and stale views', async () => {
  // Mid-inspect currentSrc change
  {
    const { doc, video } = createVideoScene();
    const harness = createHarness({
      video,
      doc,
      nodes: [video],
      observedResources: [
        { name: 'https://cdn.test/sub.vtt', contentType: 'text/vtt' },
      ],
      fetchTextResponses: {
        'https://cdn.test/sub.vtt': {
          contentType: 'text/vtt',
          body: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n',
        },
      },
      onFetch: () => {
        video.currentSrc = 'https://example.test/switched.mp4';
      },
    });
    await assert.rejects(harness.inspect(), /changed while inspecting/u);
  }

  // Mid-frame-encode currentSrc change
  {
    const { doc, video } = createVideoScene();
    video.duration = 60;
    const harness = createHarness({
      video,
      doc,
      nodes: [video],
      onConvertToBlob: () => {
        video.currentSrc = 'https://example.test/switched-during-encode.mp4';
      },
    });
    await assert.rejects(
      harness.sample({ timestamps: [10] }),
      /changed while sampling/u,
    );
    assert.equal(harness.wasDiscarded(), true);
  }

  // Mid-thumbnail-encode currentSrc change
  {
    const { doc, video } = createVideoScene();
    video.duration = 20;
    attachThumbnailTrack(video, [
      {
        startTime: 0,
        endTime: 10,
        text: 'https://cdn.test/sprite.jpg#xywh=0,0,160,90',
      },
    ]);
    const harness = createHarness({
      video,
      doc,
      nodes: [video],
      onConvertToBlob: () => {
        video.currentSrc = 'https://example.test/switched-thumbs.mp4';
      },
    });
    await assert.rejects(
      harness.sample({ source: 'thumbnails', timestamps: [5] }),
      /changed while sampling thumbnails/u,
    );
  }

  // Stale captureId and batch lifetime rejection for inspect and sample
  {
    const { doc, video } = createVideoScene();
    const staleId = createHarness({
      video,
      doc,
      nodes: [video],
      captureIdOverride: 'other-id',
    });
    await assert.rejects(staleId.inspect(), StaleSourceReferenceError);
    await assert.rejects(
      staleId.sample({ timestamps: [5] }),
      StaleSourceReferenceError,
    );
    assert.equal(staleId.inputState.invoked, false);
  }

  // Wire contract rejects missing required frame status while mapping unknown status strings to 'other'
  {
    const baseSample = {
      id: '33333333-3333-4333-8333-333333333333',
      ok: true,
      type: 'sample_video',
      result: {
        ...SAMPLE_VIDEO_RESULT_FIXTURE,
        frames: [{ index: 0, requested_time: 15, actual_time: null }],
      },
    };
    assert.equal(browserResponseSchema.safeParse(baseSample).success, false);
    const futureStatus = browserResponseSchema.parse({
      ...baseSample,
      result: {
        ...baseSample.result,
        frames: [
          {
            index: 0,
            requested_time: 15,
            actual_time: null,
            status: 'future-status',
          },
        ],
      },
    });
    assert.ok(futureStatus.ok && futureStatus.type === 'sample_video');
    assert.equal(futureStatus.result.frames[0]?.status, 'other');
  }
});

function fetchInitOption(
  harness: ReturnType<typeof createHarness>,
  key: string,
  index = 0,
): unknown {
  return Reflect.get(harness.fetchedUrls[index]?.init ?? {}, key);
}

function createSecuritySubtitleHarness(options: {
  readonly origin?: string;
  readonly currentSrc?: string;
  readonly isUrlExcluded?: (url: string) => Promise<boolean>;
  readonly sendMessage?: () => Promise<unknown>;
  readonly observedUrls: readonly string[];
  readonly vttBody: string;
  readonly textUrls?: readonly string[];
  readonly fetchFinalUrls?: Readonly<Record<string, string>>;
}): ReturnType<typeof createHarness> {
  const { doc, video } = createVideoScene();
  doc.baseURI = 'https://news.example.org/watch';
  if (options.currentSrc !== undefined) video.currentSrc = options.currentSrc;
  const fetchTextResponses: Record<
    string,
    { readonly contentType: string; readonly body: string }
  > = {};
  for (const url of options.textUrls ?? options.observedUrls)
    fetchTextResponses[url] = {
      contentType: 'text/vtt',
      body: options.vttBody,
    };
  return createHarness({
    video,
    doc,
    nodes: [video],
    origin: options.origin ?? 'https://news.example.org',
    locationProtocol: 'https:',
    ...(options.isUrlExcluded !== undefined
      ? { isUrlExcluded: options.isUrlExcluded }
      : {}),
    ...(options.sendMessage !== undefined
      ? { sendMessage: options.sendMessage }
      : {}),
    ...(options.fetchFinalUrls !== undefined
      ? { fetchFinalUrls: options.fetchFinalUrls }
      : {}),
    observedResources: options.observedUrls.map((name) => ({
      name,
      contentType: 'text/vtt',
    })),
    fetchTextResponses,
  });
}

function createSecuritySpriteHarness(options: {
  readonly origin?: string;
  readonly isUrlExcluded?: (url: string) => Promise<boolean>;
  readonly sendMessage?: () => Promise<unknown>;
  readonly fetchFinalUrls?: Readonly<Record<string, string>>;
  readonly spriteUrls: readonly string[];
}): ReturnType<typeof createHarness> {
  const { doc, video } = createVideoScene();
  doc.baseURI = 'https://news.example.org/watch';
  attachThumbnailTrack(
    video,
    options.spriteUrls.map((url, index) => ({
      startTime: index * 10,
      endTime: (index + 1) * 10,
      text: `${url}#xywh=0,0,160,90`,
    })),
    {
      label: 'Thumbnails',
      mode: 'disabled',
      src: 'https://cdn.example.org/thumbs.vtt',
    },
  );
  return createHarness({
    video,
    doc,
    nodes: [video],
    origin: options.origin ?? 'https://news.example.org',
    locationProtocol: 'https:',
    ...(options.isUrlExcluded !== undefined
      ? { isUrlExcluded: options.isUrlExcluded }
      : {}),
    ...(options.sendMessage !== undefined
      ? { sendMessage: options.sendMessage }
      : {}),
    ...(options.fetchFinalUrls !== undefined
      ? { fetchFinalUrls: options.fetchFinalUrls }
      : {}),
  });
}

void it('blocks cross-origin private-network and Blocked Sites URLs for video subtitles and thumbnail sprites while setting targetAddressSpace: public on cross-origin public fetches', async () => {
  const vttBody = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nPublic cue\n';
  const excludeBank = (url: string) =>
    Promise.resolve(new URL(url).hostname === 'bank.example.org');

  // 1. Public document blocks cross-origin private-network and Blocked Sites subtitle URLs,
  // and sends targetAddressSpace: 'public' + credentials: 'omit' to cross-origin public CDNs.
  {
    const harness = createSecuritySubtitleHarness({
      isUrlExcluded: excludeBank,
      observedUrls: [
        'https://127.0.0.1/secret.vtt',
        'https://169.254.169.254/latest/meta-data.vtt',
        'https://[::1]/local.vtt',
        'https://intranet/internal.vtt',
        'https://bank.example.org/private.vtt',
        'https://cdn.example.org/public.vtt',
      ],
      textUrls: ['https://cdn.example.org/public.vtt'],
      vttBody,
    });
    for (let track = 0; track < 5; track += 1) {
      const blocked = await harness.inspect({ track });
      assert.deepEqual(blocked.cues, []);
    }
    assert.equal(harness.fetchedUrls.length, 0);
    const inspected = await harness.inspect({ track: 5 });
    assert.deepEqual(
      harness.fetchedUrls.map((f) => f.url),
      ['https://cdn.example.org/public.vtt'],
    );
    assert.equal(fetchInitOption(harness, 'targetAddressSpace'), 'public');
    assert.equal(fetchInitOption(harness, 'credentials'), 'omit');
    assert.equal(inspected.cues[0]?.text, 'Public cue');
  }

  // 2. Thumbnail sprites block private-network and Blocked Sites URLs before fetch,
  // and set targetAddressSpace: 'public' on cross-origin public sprites.
  {
    const harness = createSecuritySpriteHarness({
      isUrlExcluded: excludeBank,
      spriteUrls: [
        'https://127.0.0.1/sprite.jpg',
        'https://bank.example.org/sprite.jpg',
        'https://cdn.example.org/sprite.jpg',
      ],
    });
    const sampled = await harness.sample({
      source: 'thumbnails',
      timestamps: [5, 15, 25],
    });
    assert.deepEqual(
      harness.fetchedUrls.map((f) => f.url),
      ['https://cdn.example.org/sprite.jpg'],
    );
    assert.equal(fetchInitOption(harness, 'targetAddressSpace'), 'public');
    assert.equal(sampled.frames[0]?.status, 'failed');
    assert.equal(sampled.frames[1]?.status, 'failed');
    assert.equal(sampled.frames[2]?.status, 'ok');
  }
});

void it('resists clobbered document.querySelectorAll and <form><fieldset name="shadowRoot"> when checking single-video documents', async () => {
  const { doc, video } = createVideoScene();
  doc.baseURI = 'https://news.example.org/watch';
  // Simulate <form><fieldset name="shadowRoot"><video></video></fieldset></form>
  // where own property `shadowRoot` returns a queryable non-ShadowRoot element
  // containing the same video (previously caused double-counting).
  const clobberedForm = new FakeNode(doc);
  Object.defineProperty(clobberedForm, 'shadowRoot', {
    value: {
      querySelectorAll: (selector: string) =>
        selector === 'video' ? [video] : [],
    },
    configurable: true,
  });
  doc.videos = [video];
  doc.allElements = [clobberedForm];
  // Simulate <form name="querySelectorAll"> clobbering document.querySelectorAll.
  Object.defineProperty(doc, 'querySelectorAll', {
    value: { tagName: 'FORM', clobbered: true },
    configurable: true,
  });

  const vttUrl = 'https://cdn.example.org/clobber-safe.vtt';
  const harness = createHarness({
    video,
    doc,
    nodes: [video],
    origin: 'https://news.example.org',
    locationProtocol: 'https:',
    observedResources: [{ name: vttUrl, contentType: 'text/vtt' }],
    fetchTextResponses: {
      [vttUrl]: {
        contentType: 'text/vtt',
        body: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nClobber-safe cue\n',
      },
    },
  });
  const inspected = await harness.inspect();
  assert.equal(inspected.cues[0]?.text, 'Clobber-safe cue');
});

void it('rejects redirected Blocked Site or private-IP video subtitles and sprites, fails closed on exclusion IPC errors, and separates opaque null from same-origin fetches', async () => {
  const vttBody = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nLoaded cue\n';
  const excludeBank = (url: string) =>
    Promise.resolve(new URL(url).hostname === 'bank.example.org');

  // 1. Subtitles redirecting to a Blocked Site or private IP are rejected after fetch.
  {
    const harness = createSecuritySubtitleHarness({
      isUrlExcluded: excludeBank,
      observedUrls: [
        'https://cdn.example.org/redir-blocked.vtt',
        'https://cdn.example.org/redir-private.vtt',
      ],
      fetchFinalUrls: {
        'https://cdn.example.org/redir-blocked.vtt':
          'https://bank.example.org/secret.vtt',
        'https://cdn.example.org/redir-private.vtt':
          'https://127.0.0.1/secret.vtt',
      },
      vttBody,
    });
    assert.deepEqual((await harness.inspect({ track: 0 })).cues, []);
    assert.deepEqual((await harness.inspect({ track: 1 })).cues, []);
    assert.deepEqual(
      harness.fetchedUrls.map((f) => f.url),
      [
        'https://cdn.example.org/redir-blocked.vtt',
        'https://cdn.example.org/redir-private.vtt',
      ],
    );
  }

  // 2. Thumbnail sprites redirecting to a Blocked Site or private IP fail after fetch.
  {
    const harness = createSecuritySpriteHarness({
      isUrlExcluded: excludeBank,
      spriteUrls: [
        'https://cdn.example.org/redir-blocked.jpg',
        'https://cdn.example.org/redir-private.jpg',
        'https://cdn.example.org/ok-sprite.jpg',
      ],
      fetchFinalUrls: {
        'https://cdn.example.org/redir-blocked.jpg':
          'https://bank.example.org/secret.jpg',
        'https://cdn.example.org/redir-private.jpg':
          'https://127.0.0.1/secret.jpg',
      },
    });
    const sampled = await harness.sample({
      source: 'thumbnails',
      timestamps: [5, 15, 25],
    });
    assert.equal(sampled.frames[0]?.status, 'failed');
    assert.equal(sampled.frames[1]?.status, 'failed');
    assert.equal(sampled.frames[2]?.status, 'ok');
    assert.deepEqual(
      harness.fetchedUrls.map((f) => f.url),
      [
        'https://cdn.example.org/redir-blocked.jpg',
        'https://cdn.example.org/redir-private.jpg',
        'https://cdn.example.org/ok-sprite.jpg',
      ],
    );
    await assert.rejects(
      () => harness.sample({ source: 'thumbnails', timestamps: [5] }),
      /redirect violated scheme or page policy/u,
    );
  }

  // 3. Fail-closed chrome.runtime.sendMessage IPC (rejection and { ok: false })
  // blocks both subtitle and thumbnail sprite fetches before calling fetch().
  const ipcFailures: readonly (() => Promise<unknown>)[] = [
    () => Promise.reject(new Error('channel closed')),
    () => Promise.resolve({ ok: false, error: 'no grant' }),
  ];
  for (const sendMessage of ipcFailures) {
    const subHarness = createSecuritySubtitleHarness({
      sendMessage,
      observedUrls: ['https://cdn.example.org/public.vtt'],
      vttBody,
    });
    assert.deepEqual((await subHarness.inspect({ track: 0 })).cues, []);
    assert.equal(subHarness.fetchedUrls.length, 0);

    const spriteHarness = createSecuritySpriteHarness({
      sendMessage,
      spriteUrls: ['https://cdn.example.org/public-sprite.jpg'],
    });
    await assert.rejects(
      () => spriteHarness.sample({ source: 'thumbnails', timestamps: [5] }),
      /excluded by page exclusions/u,
    );
    assert.equal(spriteHarness.fetchedUrls.length, 0);
  }

  // 4. Opaque 'null' origin fails closed as public cross-origin (blocks private
  // URLs, classifies video as cross-origin, and pins public fetches to
  // credentials: 'omit' + targetAddressSpace: 'public').
  {
    const subHarness = createSecuritySubtitleHarness({
      origin: 'null',
      currentSrc: 'https://news.example.org/clip.mp4',
      observedUrls: [
        'https://127.0.0.1/private.vtt',
        'https://news.example.org/sub.vtt',
      ],
      textUrls: ['https://news.example.org/sub.vtt'],
      vttBody,
    });
    const blockedSub = await subHarness.inspect({ track: 0 });
    assert.equal(blockedSub.source_kind, 'cross-origin');
    assert.deepEqual(blockedSub.cues, []);
    assert.equal(subHarness.fetchedUrls.length, 0);

    const publicSub = await subHarness.inspect({ track: 1 });
    assert.equal(publicSub.cues[0]?.text, 'Loaded cue');
    assert.equal(subHarness.fetchedUrls.length, 1);
    assert.equal(fetchInitOption(subHarness, 'mode'), 'cors');
    assert.equal(fetchInitOption(subHarness, 'credentials'), 'omit');
    assert.equal(fetchInitOption(subHarness, 'targetAddressSpace'), 'public');

    const spriteHarness = createSecuritySpriteHarness({
      origin: 'null',
      spriteUrls: [
        'https://127.0.0.1/private-sprite.jpg',
        'https://news.example.org/public-sprite.jpg',
      ],
    });
    const sampled = await spriteHarness.sample({
      source: 'thumbnails',
      timestamps: [5, 15],
    });
    assert.equal(sampled.frames[0]?.status, 'failed');
    assert.equal(sampled.frames[1]?.status, 'ok');
    assert.equal(spriteHarness.fetchedUrls.length, 1);
    assert.equal(
      spriteHarness.fetchedUrls[0]?.url,
      'https://news.example.org/public-sprite.jpg',
    );
    assert.equal(fetchInitOption(spriteHarness, 'credentials'), 'omit');
    assert.equal(
      fetchInitOption(spriteHarness, 'targetAddressSpace'),
      'public',
    );
  }

  // 5. Same-origin public subtitle fetch keeps mode/credentials: 'same-origin'
  // without targetAddressSpace and classifies same-origin video as same-origin.
  {
    const harness = createSecuritySubtitleHarness({
      currentSrc: 'https://news.example.org/clip.mp4',
      observedUrls: ['https://news.example.org/same-origin.vtt'],
      vttBody,
    });
    const inspected = await harness.inspect({ track: 0 });
    assert.equal(inspected.source_kind, 'same-origin');
    assert.equal(inspected.cues[0]?.text, 'Loaded cue');
    assert.equal(harness.fetchedUrls.length, 1);
    assert.equal(fetchInitOption(harness, 'mode'), 'same-origin');
    assert.equal(fetchInitOption(harness, 'credentials'), 'same-origin');
    assert.equal(fetchInitOption(harness, 'targetAddressSpace'), undefined);
  }
});
