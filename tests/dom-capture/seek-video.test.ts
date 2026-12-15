import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';

import {
  browserRequestSchema,
  browserResponseSchema,
  responseImage,
  seekVideoInputSchema,
  tabConfirmed,
} from '../../src/browser-bridge/index.ts';
import { readBrowserResult } from '../../src/browser-bridge/server.ts';
import {
  inputAttempted,
  picturedAction,
  requestTab,
  requestView,
  suppliedView,
} from '../../src/browser-bridge/action.ts';
import {
  runSeekVideo,
  type VideoPageHost,
} from '../../extension/dom-capture/video.ts';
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

class FakeNode {
  static readonly DOCUMENT_POSITION_PRECEDING = 2;
  static readonly DOCUMENT_POSITION_FOLLOWING = 4;
  isConnected = true;
  ownerDocument: FakeDocument;
  parent: FakeNode | null = null;
  shadow: FakeShadow | null = null;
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
    this.ownerDocument = ownerDocument;
  }
  getRootNode(): object {
    return this.rootNode ?? this.ownerDocument;
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  compareDocumentPosition(other: FakeNode): number {
    if (this.treeOrder < other.treeOrder)
      return FakeNode.DOCUMENT_POSITION_FOLLOWING;
    if (this.treeOrder > other.treeOrder)
      return FakeNode.DOCUMENT_POSITION_PRECEDING;
    return 0;
  }
}

class FakeShadow {
  elements: FakeNode[] = [];
  elementsFromPoint(): FakeNode[] {
    return this.elements;
  }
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
  duration = 30;
  paused = true;
  autoplay = false;
  preload = 'auto';
  currentSrc = 'https://example.test/video.mp4';
  seeking = false;
  seekableRanges: readonly [number, number][] = [[0, 30]];
  #currentTime = 0;
  onAssignTime?: (video: FakeVideo, next: number) => void;
  readonly listeners = new Map<string, Set<() => void>>();

  constructor(ownerDocument: FakeDocument) {
    super(ownerDocument);
    this.localName = 'video';
    this.tagSelector = 'video';
  }
  get seekable() {
    const ranges = this.seekableRanges;
    return {
      length: ranges.length,
      start: (index: number) => ranges[index]?.[0] ?? 0,
      end: (index: number) => ranges[index]?.[1] ?? 0,
    };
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
    const set = this.listeners.get(type);
    if (set === undefined) return;
    for (const handler of [...set]) handler();
  }
  listenerCount(): number {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }
}

class FakeDocument {
  baseURI = 'https://example.test/';
  elements: FakeNode[] = [];
  elementsFromPoint(): FakeNode[] {
    return this.elements;
  }
}

class VideoLoadingError extends Error {}
class StaleSourceReferenceError extends Error {}
class UnavailableRegionError extends Error {}

const seekPageSource = compilePageFunctions([
  'paintSignature',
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
  'checkCapturedLayerPaint',
  'findLiveOpaqueCoverError',
  'assertNotOpaqueCovered',
  'assertVideoUnchanged',
  'assertVideoContainsPoint',
  'findCapturedVideoAtPoint',
  'targetAtPoint',
  'resolveVideoTarget',
]);

type SeekFn = (command: {
  readonly seconds: number;
  readonly untilMs?: number;
}) => Promise<{
  readonly type: 'sought-video';
  readonly currentTime: number;
  readonly duration: number;
}>;

interface SeekPageHostApi {
  readonly targetAtPoint: (command: {
    readonly type: 'target';
    readonly captureId: string;
    readonly x: number;
    readonly y: number;
    readonly videoTarget?: true;
  }) => { readonly elementId: number };
  readonly resolveVideoTarget: VideoPageHost['resolveVideoTarget'];
}

function isSeekPageHostApi(value: unknown): value is SeekPageHostApi {
  return (
    typeof value === 'object' &&
    value !== null &&
    'targetAtPoint' in value &&
    'resolveVideoTarget' in value &&
    typeof value.targetAtPoint === 'function' &&
    typeof value.resolveVideoTarget === 'function'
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
  readonly hit: FakeNode;
  readonly doc: FakeDocument;
  readonly nodes: readonly FakeNode[];
  readonly unavailable?: boolean;
  readonly layerPaints?: ReadonlyMap<number, string>;
  readonly fingerprintOverride?: (node: FakeNode) => string | undefined;
  readonly captureIdOverride?: string;
  readonly viewportOverride?: {
    readonly width: number;
    readonly height: number;
  };
  readonly batchLifetimeError?: Error;
  readonly now?: () => number;
  readonly timers?: {
    readonly setTimeout: (fn: () => void, ms: number) => number;
    readonly clearTimeout: (id: number) => void;
  };
  readonly hideVideoConstructor?: boolean;
}) {
  const inputState = { invoked: false };
  let discarded = false;
  const nodeIds = new Map(
    options.nodes.map((node, index) => [node, index + 1]),
  );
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
  const defaultLayerPaints = new Map(
    options.nodes.map((node, index) => [
      index + 1,
      `${node.style.backgroundColor}\0${node.style.backgroundImage}\0${node.style.content}`,
    ]),
  );
  const capture = {
    id: options.captureIdOverride ?? 'view-1',
    width: 1280,
    height: 900,
    nodes: captureNodes,
    unavailable: options.unavailable
      ? [
          {
            rect: { x: 0, y: 0, width: 1280, height: 900 },
            clip: { x: 0, y: 0, width: 1280, height: 900 },
            reason: 'Unavailable region.',
          },
        ]
      : [],
  };
  const validated = {
    capturedPaints: options.layerPaints ?? defaultLayerPaints,
    live: options.nodes
      .filter((node) =>
        node.rects.some(
          (r) =>
            50 >= r.x && 50 < r.x + r.width && 50 >= r.y && 50 < r.y + r.height,
        ),
      )
      .map((node) => ({ node, style: node.style, rects: node.rects })),
  };
  const dateObj = options.now === undefined ? Date : { now: options.now };
  function ForeignRealmVideo(): void {
    return undefined;
  }
  const pageApi: unknown = runInNewContext(
    `${seekPageSource}
    ({ targetAtPoint, resolveVideoTarget })`,
    {
      ...directMembers,
      URL,
      Date: dateObj,
      Math,
      Number,
      String,
      Error,
      Promise,
      Set,
      Map,
      innerWidth: options.viewportOverride?.width ?? 1280,
      innerHeight: options.viewportOverride?.height ?? 900,
      Node: FakeNode,
      HTMLElement: FakeNode,
      HTMLIFrameElement: FakeIFrame,
      HTMLVideoElement: options.hideVideoConstructor
        ? ForeignRealmVideo
        : FakeVideo,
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
      requireEnabled: (node: FakeNode) => {
        if (
          node.attrs.get('disabled') !== undefined ||
          node.attrs.get('aria-disabled') === 'true'
        )
          throw new Error('The pictured element is disabled.');
      },
      identify: (node: FakeNode) => nodeIds.get(node) ?? 0,
      interactionTarget: () => options.hit,
      validatePointLayers: () => validated,
      livePointLayers: () => ({ layers: [], live: validated.live }),
      boundsOf: (node: FakeNode) =>
        node.rects[0] ?? { x: 0, y: 0, width: 0, height: 0 },
      isLiveOverlayHost: () => false,
      parentOf: (node: FakeNode) => node.parent,
      styleOf: (node: FakeNode) => node.style,
      isTopLayer: (node: FakeNode) => node.topLayer,
      matchesSelector: (node: FakeNode, selector: string) =>
        selector.split(',').includes(node.tagSelector),
      fingerprint: (node: FakeNode) => {
        const overridden = options.fingerprintOverride?.(node);
        if (overridden !== undefined) return overridden;
        for (const ref of captureNodes.values())
          if (ref.node === node) return ref.fingerprint;
        return 'unknown';
      },
      containsPoint: (rect: Rect, x: number, y: number) =>
        x >= rect.x &&
        x < rect.x + rect.width &&
        y >= rect.y &&
        y < rect.y + rect.height,
      visibleReferenceRects: (node: FakeNode) => node.rects,
      measuredRects: (node: FakeNode) => node.rects,
      resetMeasurements: () => undefined,
      sourceNodes: () =>
        options.nodes.map((node) => ({
          node,
          clip: { x: 0, y: 0, width: 1280, height: 900 },
          style: node.style,
        })),
    },
  );
  if (!isSeekPageHostApi(pageApi))
    throw new Error('Expected seek page host API.');
  const host: VideoPageHost = {
    resolveVideoTarget: (cmd, mode) => pageApi.resolveVideoTarget(cmd, mode),
    revalidateLiveVideo: () => null,
    isVideoConnected: (video) =>
      video.isConnected &&
      Object.is(Reflect.get(video, 'ownerDocument'), options.doc),
    isVideoUnchanged: (video, expectedFingerprint) =>
      video.isConnected &&
      Object.is(Reflect.get(video, 'ownerDocument'), options.doc) &&
      (video instanceof FakeNode
        ? (options.fingerprintOverride?.(video) ?? expectedFingerprint)
        : expectedFingerprint) === expectedFingerprint,
    markInputInvoked: () => {
      inputState.invoked = true;
    },
    discardCapture: () => {
      discarded = true;
    },
    videoLoadingError: (message) => new VideoLoadingError(message),
  };
  const seek: SeekFn = async (command) =>
    await withGlobals(
      {
        Element: FakeNode,
        HTMLMediaElement: FakeVideo,
        document: options.doc,
        ...(options.now === undefined ? {} : { Date: dateObj }),
        ...(options.timers === undefined
          ? {}
          : {
              setTimeout: options.timers.setTimeout,
              clearTimeout: options.timers.clearTimeout,
            }),
      },
      async () => {
        const elementId = options.unavailable
          ? 1
          : pageApi.targetAtPoint({
              type: 'target',
              captureId: 'view-1',
              x: 50,
              y: 50,
              videoTarget: true,
            }).elementId;
        return await runSeekVideo(host, {
          type: 'seek-video',
          captureId: 'view-1',
          elementId,
          x: 50,
          y: 50,
          seconds: command.seconds,
          untilMs: command.untilMs ?? dateObj.now() + 2000,
        });
      },
    );
  return {
    seek,
    inputState,
    wasDiscarded: () => discarded,
  };
}

void it('seeks a direct pictured video, leaves playback untouched, and cleans up listeners', async () => {
  const doc = new FakeDocument();
  const video = new FakeVideo(doc);
  video.paused = false;
  video.duration = 42.5;
  doc.elements = [video];
  const { seek, inputState, wasDiscarded } = createHarness({
    hit: video,
    doc,
    nodes: [video],
  });

  const result = await seek({ seconds: 12.25 });
  assert.deepEqual(
    { ...result },
    {
      type: 'sought-video',
      currentTime: 12.25,
      duration: 42.5,
    },
  );
  assert.equal(video.paused, false);
  assert.equal(inputState.invoked, true);
  assert.equal(wasDiscarded(), true);
  assert.equal(video.listenerCount(), 0);
});

void it('pierces transparent play/pause overlays and translucent gradient scrims', async () => {
  const doc = new FakeDocument();
  const container = new FakeNode(doc);
  container.style.backgroundColor = 'rgb(0, 0, 0)';
  const video = new FakeVideo(doc);
  video.parent = container;
  video.treeOrder = 1;
  const scrim = new FakeNode(doc);
  scrim.parent = container;
  scrim.treeOrder = 2;
  scrim.style.backgroundImage =
    'linear-gradient(transparent, rgba(0, 0, 0, 0.35))';
  const hitbox = new FakeNode(doc);
  hitbox.parent = container;
  hitbox.treeOrder = 3;
  doc.elements = [hitbox, scrim, video, container];

  const { seek } = createHarness({
    hit: hitbox,
    doc,
    nodes: [container, video, scrim, hitbox],
  });
  const result = await seek({ seconds: 7.5 });
  assert.equal(result.currentTime, 7.5);
  assert.equal(result.duration, 30);
});

void it('honors ancestor group opacity for sibling covers while ignoring display: contents and shared ancestors', async () => {
  // Sibling wrapper with opacity: 0 makes its child <img> translucent/invisible
  {
    const doc = new FakeDocument();
    const container = new FakeNode(doc);
    const video = new FakeVideo(doc);
    video.parent = container;
    video.treeOrder = 1;
    const posterWrap = new FakeNode(doc);
    posterWrap.parent = container;
    posterWrap.style.opacity = '0';
    posterWrap.treeOrder = 2;
    const posterImg = new FakeNode(doc);
    posterImg.parent = posterWrap;
    posterImg.tagSelector = 'img';
    posterImg.treeOrder = 3;
    doc.elements = [posterImg, posterWrap, video, container];
    const { seek } = createHarness({
      hit: posterImg,
      doc,
      nodes: [container, video, posterWrap, posterImg],
    });
    const result = await seek({ seconds: 8 });
    assert.equal(result.currentTime, 8);
  }

  // display: contents does not establish an opacity group -> child <img> remains opaque
  {
    const doc = new FakeDocument();
    const container = new FakeNode(doc);
    const video = new FakeVideo(doc);
    video.parent = container;
    video.treeOrder = 1;
    const contentsWrap = new FakeNode(doc);
    contentsWrap.parent = container;
    contentsWrap.style.display = 'contents';
    contentsWrap.style.opacity = '0';
    contentsWrap.treeOrder = 2;
    const posterImg = new FakeNode(doc);
    posterImg.parent = contentsWrap;
    posterImg.tagSelector = 'img';
    posterImg.treeOrder = 3;
    doc.elements = [posterImg, contentsWrap, video, container];
    const { seek, inputState } = createHarness({
      hit: posterImg,
      doc,
      nodes: [container, video, contentsWrap, posterImg],
    });
    await assert.rejects(seek({ seconds: 8 }), /covered by another element/u);
    assert.equal(inputState.invoked, false);
  }

  // Shared ancestor opacity does not make an opaque cover translucent relative to the video
  {
    const doc = new FakeDocument();
    const fadedCard = new FakeNode(doc);
    fadedCard.style.opacity = '0.8';
    const video = new FakeVideo(doc);
    video.parent = fadedCard;
    video.treeOrder = 1;
    const thumb = new FakeNode(doc);
    thumb.parent = fadedCard;
    thumb.tagSelector = 'img';
    thumb.treeOrder = 2;
    doc.elements = [thumb, video, fadedCard];
    const { seek, inputState } = createHarness({
      hit: thumb,
      doc,
      nodes: [fadedCard, video, thumb],
    });
    await assert.rejects(seek({ seconds: 8 }), /covered by another element/u);
    assert.equal(inputState.invoked, false);
  }
});

void it('rejects opaque covers (thumbnails, dialogs, opaque backgrounds) before seeking', async () => {
  for (const makeCover of [
    (doc: FakeDocument) => {
      const thumb = new FakeNode(doc);
      thumb.tagSelector = 'img';
      return thumb;
    },
    (doc: FakeDocument) => {
      const bgThumb = new FakeNode(doc);
      bgThumb.style.backgroundImage = 'url("https://i.ytimg.com/thumb.jpg")';
      return bgThumb;
    },
    (doc: FakeDocument) => {
      const modal = new FakeNode(doc);
      modal.topLayer = true;
      return modal;
    },
    (doc: FakeDocument) => {
      const card = new FakeNode(doc);
      card.style.backgroundColor = 'rgb(255, 255, 255)';
      return card;
    },
    (doc: FakeDocument) => {
      const pointerNoneImg = new FakeNode(doc);
      pointerNoneImg.tagSelector = 'img';
      pointerNoneImg.style.pointerEvents = 'none';
      return pointerNoneImg;
    },
  ]) {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.treeOrder = 1;
    const overlay = new FakeNode(doc);
    overlay.treeOrder = 2;
    const cover = makeCover(doc);
    cover.treeOrder = 3;
    doc.elements =
      cover.style.pointerEvents === 'none'
        ? [overlay, video]
        : [cover, overlay, video];

    const { seek, inputState } = createHarness({
      hit: cover.style.pointerEvents === 'none' ? overlay : cover,
      doc,
      nodes: [video, overlay, cover],
    });
    await assert.rejects(seek({ seconds: 5 }), /covered by another element/u);
    assert.equal(inputState.invoked, false);
    assert.equal(video.currentTime, 0);
  }
});

void it('fails explicitly without mutating for non-video, unavailable region, loading, no data, unbounded duration, and out-of-range time', async () => {
  // Non-video
  {
    const doc = new FakeDocument();
    const div = new FakeNode(doc);
    doc.elements = [div];
    const { seek, inputState } = createHarness({
      hit: div,
      doc,
      nodes: [div],
    });
    await assert.rejects(seek({ seconds: 1 }), /not on a video/u);
    assert.equal(inputState.invoked, false);
  }

  // Unavailable region
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    doc.elements = [video];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [video],
      unavailable: true,
    });
    await assert.rejects(seek({ seconds: 1 }), UnavailableRegionError);
    assert.equal(inputState.invoked, false);
  }

  // Still loading -> VideoLoadingError (distinct from unsupported)
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.readyState = FakeVideo.HAVE_NOTHING;
    video.networkState = FakeVideo.NETWORK_LOADING;
    video.duration = Number.NaN;
    doc.elements = [video];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [video],
    });
    await assert.rejects(seek({ seconds: 1 }), (error: unknown) => {
      assert.ok(error instanceof VideoLoadingError);
      assert.match(error.message, /still loading/u);
      return true;
    });
    assert.equal(inputState.invoked, false);
  }

  // No data (not loading)
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.readyState = FakeVideo.HAVE_NOTHING;
    video.networkState = FakeVideo.NETWORK_NO_SOURCE;
    video.duration = Number.NaN;
    doc.elements = [video];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [video],
    });
    await assert.rejects(seek({ seconds: 1 }), /no loaded media data/u);
    assert.equal(inputState.invoked, false);
  }

  // Unbounded/live duration
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.duration = Number.POSITIVE_INFINITY;
    doc.elements = [video];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [video],
    });
    await assert.rejects(seek({ seconds: 1 }), /unbounded or live duration/u);
    assert.equal(inputState.invoked, false);
  }

  // Out-of-range time
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.duration = 15;
    doc.elements = [video];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [video],
    });
    await assert.rejects(seek({ seconds: 16 }), /outside the video duration/u);
    assert.equal(inputState.invoked, false);
  }

  // Empty seekable ranges even when readyState is HAVE_ENOUGH_DATA (e.g. server without byte-range support)
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.readyState = FakeVideo.HAVE_ENOUGH_DATA;
    video.networkState = FakeVideo.NETWORK_IDLE;
    video.seekableRanges = [];
    doc.elements = [video];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [video],
    });
    await assert.rejects(seek({ seconds: 5 }), /no seekable media data/u);
    assert.equal(inputState.invoked, false);
  }

  // Empty seekable ranges while still loading -> VideoLoadingError
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.readyState = FakeVideo.HAVE_ENOUGH_DATA;
    video.networkState = FakeVideo.NETWORK_LOADING;
    video.seekableRanges = [];
    doc.elements = [video];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [video],
    });
    await assert.rejects(seek({ seconds: 5 }), (error: unknown) => {
      assert.ok(error instanceof VideoLoadingError);
      assert.match(error.message, /no seekable data yet/u);
      return true;
    });
    assert.equal(inputState.invoked, false);
  }
});

void it('succeeds on same-time no-op seek and reports actual clamped/reset current_time', async () => {
  // Same-time seek where Chrome keeps video.seeking === false and skips seeked
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.onAssignTime = (target) => {
      target.seeking = false;
    };
    doc.elements = [video];
    const { seek } = createHarness({ hit: video, doc, nodes: [video] });
    const result = await seek({ seconds: 0 });
    assert.deepEqual(
      { ...result },
      {
        type: 'sought-video',
        currentTime: 0,
        duration: 30,
      },
    );
    assert.equal(video.listenerCount(), 0);
  }

  // Page/player clamps or resets currentTime on seeked -> reports actual currentTime
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.onAssignTime = (target) => {
      target.seeking = true;
      queueMicrotask(() => {
        target.seeking = false;
        target.onAssignTime = () => undefined;
        target.currentTime = 10.5;
        target.emit('seeked');
      });
    };
    doc.elements = [video];
    const { seek } = createHarness({ hit: video, doc, nodes: [video] });
    const result = await seek({ seconds: 12 });
    assert.deepEqual(
      { ...result },
      {
        type: 'sought-video',
        currentTime: 10.5,
        duration: 30,
      },
    );
  }
});

void it('uses controlled clocks for pre-expired and in-flight seek deadlines and cleans up listeners', async () => {
  // Already-expired budget fails before assigning currentTime
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    doc.elements = [video];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [video],
      now: () => 5_000,
    });
    await assert.rejects(
      seek({ seconds: 5, untilMs: 5_000 }),
      /budget expired before seeking/u,
    );
    assert.equal(inputState.invoked, false);
    assert.equal(video.currentTime, 0);
    assert.equal(video.listenerCount(), 0);
  }

  // In-flight seek timeout clears listeners and timer deterministically
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.onAssignTime = (target) => {
      target.seeking = true;
    };
    doc.elements = [video];
    const activeTimers = new Map<number, () => void>();
    let nextId = 1;
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [video],
      now: () => 1_000,
      timers: {
        setTimeout: (fn) => {
          const id = nextId++;
          activeTimers.set(id, fn);
          return id;
        },
        clearTimeout: (id) => {
          activeTimers.delete(id);
        },
      },
    });
    const pending = seek({ seconds: 5, untilMs: 1_500 });
    await Promise.resolve();
    assert.equal(activeTimers.size, 1);
    const fire = [...activeTimers.values()][0];
    assert.ok(fire !== undefined);
    fire();
    await assert.rejects(
      pending,
      /did not finish within the operation budget/u,
    );
    assert.equal(inputState.invoked, true);
    assert.equal(video.listenerCount(), 0);
    assert.equal(activeTimers.size, 0);
  }
});

void it('validates seek_video wire schemas, additive socket replies, bridge timing, and action metadata', () => {
  const view = '11111111-1111-4111-8111-111111111111';
  const nextView = '22222222-2222-4222-8222-222222222222';
  const id = '33333333-3333-4333-8333-333333333333';
  const browser = '44444444-4444-4444-8444-444444444444';
  const context = { thread: 'a'.repeat(32) };

  assert.equal(
    seekVideoInputSchema.safeParse({ view, x: 10, y: 20, seconds: 5.5 })
      .success,
    true,
  );
  for (const seconds of [-1, Number.NaN, Number.POSITIVE_INFINITY])
    assert.equal(
      seekVideoInputSchema.safeParse({ view, x: 10, y: 20, seconds }).success,
      false,
    );

  const request = browserRequestSchema.parse({
    type: 'seek_video',
    id,
    browser,
    context,
    view,
    x: 10,
    y: 20,
    seconds: 5.5,
  });
  assert.deepEqual(picturedAction(request), {
    view,
    points: [{ x: 10, y: 20 }],
  });
  assert.equal(requestTab(request), null);
  assert.equal(requestView(request), view);

  const page = {
    mode: 'image' as const,
    view: nextView,
    url: 'https://example.test/video',
    title: 'Video',
    settling: 'settled' as const,
    png: 'AAAA',
    timings: { captureMs: 10, measureMs: 4, renderMs: 6, documents: 1 },
  };
  // Pass raw reply with additive extension metadata directly to socket decoder
  const response = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'seek_video',
    result: {
      page,
      video: { current_time: 5.5, duration: 30, future_metric: true },
      future_extension_field: 'ignored',
    },
  });
  assert.equal(responseImage(response)?.view, nextView);
  assert.equal(suppliedView(response), nextView);
  assert.equal(inputAttempted(response), true);
  assert.equal(tabConfirmed(response), true);
  assert.equal(response.ok && response.type === 'seek_video', true);
  if (response.ok && response.type === 'seek_video') {
    const read = readBrowserResult(request, response.result, 42);
    assert.deepEqual(read, {
      page: { ...page, timings: { ...page.timings, bridgeMs: 42 } },
      video: { current_time: 5.5, duration: 30 },
    });
  }
});

void it('checks opaque pointer-events: none covers even when hit directly on the video', async () => {
  const doc = new FakeDocument();
  const video = new FakeVideo(doc);
  video.treeOrder = 1;
  const poster = new FakeNode(doc);
  poster.tagSelector = 'img';
  poster.style.pointerEvents = 'none';
  poster.treeOrder = 2;
  doc.elements = [video];

  const { seek, inputState } = createHarness({
    hit: video,
    doc,
    nodes: [video, poster],
  });
  await assert.rejects(seek({ seconds: 5 }), /covered by another element/u);
  assert.equal(inputState.invoked, false);
  assert.equal(video.currentTime, 0);
});

void it('preserves Chromium shadow-root hit ordering for opaque hosts and interleaved outer covers', async () => {
  // Opaque shadow host over outer video (Chromium lists host before outer video)
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.treeOrder = 1;
    const host = new FakeNode(doc);
    host.style.backgroundColor = 'rgb(20, 20, 20)';
    host.treeOrder = 2;
    const shadow = new FakeShadow();
    host.shadow = shadow;
    const innerControl = new FakeNode(doc);
    innerControl.parent = host;
    innerControl.rootNode = shadow;
    shadow.elements = [innerControl, host, video];
    doc.elements = [host, video];

    const { seek, inputState } = createHarness({
      hit: innerControl,
      doc,
      nodes: [video, host, innerControl],
    });
    await assert.rejects(seek({ seconds: 5 }), /covered by another element/u);
    assert.equal(inputState.invoked, false);
  }

  // Interleaved outer sticky banner (z=5) between shadow controls (z=10) and shadow video (z=0)
  {
    const doc = new FakeDocument();
    const host = new FakeNode(doc);
    host.treeOrder = 1;
    const shadow = new FakeShadow();
    host.shadow = shadow;
    const video = new FakeVideo(doc);
    video.parent = host;
    video.rootNode = shadow;
    video.treeOrder = 1;
    const controls = new FakeNode(doc);
    controls.parent = host;
    controls.rootNode = shadow;
    controls.treeOrder = 2;
    const banner = new FakeNode(doc);
    banner.style.backgroundColor = 'rgb(255, 255, 255)';
    banner.style.position = 'fixed';
    banner.style.zIndex = '5';
    banner.treeOrder = 2;
    shadow.elements = [controls, banner, video, host];
    doc.elements = [host, banner];

    const { seek, inputState } = createHarness({
      hit: controls,
      doc,
      nodes: [host, video, controls, banner],
    });
    await assert.rejects(seek({ seconds: 5 }), /covered by another element/u);
    assert.equal(inputState.invoked, false);
  }
});

void it('orders pointer-events: none covers by CSS stacking contexts, positioned z-index: auto ancestors, and shadow hosts', async () => {
  // Cover earlier in DOM with positive z-index paints in front -> rejected
  {
    const doc = new FakeDocument();
    const cover = new FakeNode(doc);
    cover.tagSelector = 'img';
    cover.style.pointerEvents = 'none';
    cover.style.position = 'relative';
    cover.style.zIndex = '10';
    cover.treeOrder = 1;
    const video = new FakeVideo(doc);
    video.treeOrder = 2;
    doc.elements = [video];

    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [cover, video],
    });
    await assert.rejects(seek({ seconds: 5 }), /covered by another element/u);
    assert.equal(inputState.invoked, false);
  }

  // Ambient backdrop later in DOM with negative z-index paints behind -> allowed
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.treeOrder = 1;
    const backdrop = new FakeNode(doc);
    backdrop.style.pointerEvents = 'none';
    backdrop.style.position = 'relative';
    backdrop.style.zIndex = '-1';
    backdrop.style.backgroundColor = 'rgb(0, 0, 0)';
    backdrop.treeOrder = 2;
    doc.elements = [video];

    const { seek } = createHarness({
      hit: video,
      doc,
      nodes: [video, backdrop],
    });
    const result = await seek({ seconds: 6 });
    assert.equal(result.currentTime, 6);
  }

  // Positioned z-index: auto container paints its static video above an earlier absolute backdrop
  {
    const doc = new FakeDocument();
    const bg = new FakeNode(doc);
    bg.style.position = 'absolute';
    bg.style.pointerEvents = 'none';
    bg.style.backgroundImage = 'url("https://example.test/bg.jpg")';
    bg.treeOrder = 1;
    const relWrap = new FakeNode(doc);
    relWrap.style.position = 'relative';
    relWrap.treeOrder = 2;
    const video = new FakeVideo(doc);
    video.parent = relWrap;
    video.treeOrder = 3;
    doc.elements = [video, relWrap];

    const { seek } = createHarness({
      hit: video,
      doc,
      nodes: [bg, relWrap, video],
    });
    const result = await seek({ seconds: 6 });
    assert.equal(result.currentTime, 6);
  }

  // Static opaque img inside earlier absolute container paints above static in-flow video -> rejected
  {
    const doc = new FakeDocument();
    const body = new FakeNode(doc);
    body.treeOrder = 0;
    const absWrap = new FakeNode(doc);
    absWrap.parent = body;
    absWrap.style.position = 'absolute';
    absWrap.style.pointerEvents = 'none';
    absWrap.treeOrder = 1;
    const img = new FakeNode(doc);
    img.parent = absWrap;
    img.tagSelector = 'img';
    img.style.pointerEvents = 'none';
    img.treeOrder = 2;
    const video = new FakeVideo(doc);
    video.parent = body;
    video.treeOrder = 3;
    doc.elements = [video, body];

    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [body, absWrap, img, video],
    });
    await assert.rejects(seek({ seconds: 6 }), /covered by another element/u);
    assert.equal(inputState.invoked, false);
  }

  // Separate shadow hosts with opposing host and child z-indexes
  for (const coverInFront of [false, true]) {
    const doc = new FakeDocument();
    const videoHost = new FakeNode(doc);
    videoHost.style.position = 'relative';
    videoHost.style.zIndex = coverInFront ? '1' : '10';
    videoHost.treeOrder = 1;
    const videoShadow = new FakeShadow();
    videoHost.shadow = videoShadow;
    const video = new FakeVideo(doc);
    video.parent = videoHost;
    video.rootNode = videoShadow;
    video.style.position = 'relative';
    video.style.zIndex = coverInFront ? '99' : '1';
    videoShadow.elements = [video, videoHost];

    const coverHost = new FakeNode(doc);
    coverHost.style.position = 'relative';
    coverHost.style.zIndex = coverInFront ? '10' : '1';
    coverHost.style.pointerEvents = 'none';
    coverHost.treeOrder = 2;
    const coverShadow = new FakeShadow();
    coverHost.shadow = coverShadow;
    const cover = new FakeNode(doc);
    cover.parent = coverHost;
    cover.rootNode = coverShadow;
    cover.tagSelector = 'img';
    cover.style.pointerEvents = 'none';
    cover.style.position = 'relative';
    cover.style.zIndex = coverInFront ? '1' : '99';

    doc.elements = [videoHost];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [videoHost, video, coverHost, cover],
    });
    if (coverInFront) {
      await assert.rejects(seek({ seconds: 5 }), /covered by another element/u);
      assert.equal(inputState.invoked, false);
    } else {
      const result = await seek({ seconds: 5 });
      assert.equal(result.currentTime, 5);
    }
  }

  // pointer-events: none video does not treat a rear poster in the hit stack as a cover
  {
    const doc = new FakeDocument();
    const rearPoster = new FakeNode(doc);
    rearPoster.tagSelector = 'img';
    rearPoster.treeOrder = 1;
    const video = new FakeVideo(doc);
    video.style.pointerEvents = 'none';
    video.treeOrder = 2;
    const overlay = new FakeNode(doc);
    overlay.treeOrder = 3;
    doc.elements = [overlay, rearPoster];

    const { seek } = createHarness({
      hit: overlay,
      doc,
      nodes: [rearPoster, video, overlay],
    });
    const result = await seek({ seconds: 7 });
    assert.equal(result.currentTime, 7);
  }
});

void it('rejects overlapping videos (ambiguous hit or front pointer-events: none video) without mutating either', async () => {
  // Two captured videos under transparent overlay -> ambiguous
  {
    const doc = new FakeDocument();
    const first = new FakeVideo(doc);
    first.treeOrder = 1;
    const second = new FakeVideo(doc);
    second.treeOrder = 2;
    const overlay = new FakeNode(doc);
    overlay.treeOrder = 3;
    doc.elements = [overlay, second, first];
    const { seek, inputState } = createHarness({
      hit: overlay,
      doc,
      nodes: [first, second, overlay],
    });
    await assert.rejects(seek({ seconds: 5 }), /Multiple overlapping videos/u);
    assert.equal(inputState.invoked, false);
    assert.equal(first.currentTime, 0);
    assert.equal(second.currentTime, 0);
  }

  // Front pointer-events: none video covering directly hit rear video -> covered
  {
    const doc = new FakeDocument();
    const rear = new FakeVideo(doc);
    rear.treeOrder = 1;
    const front = new FakeVideo(doc);
    front.style.pointerEvents = 'none';
    front.treeOrder = 2;
    doc.elements = [rear];
    const { seek, inputState } = createHarness({
      hit: rear,
      doc,
      nodes: [rear, front],
    });
    await assert.rejects(seek({ seconds: 5 }), /covered by another element/u);
    assert.equal(inputState.invoked, false);
    assert.equal(rear.currentTime, 0);
    assert.equal(front.currentTime, 0);
  }
});

void it('rejects partial-opaque gradients, allows scientific-notation alpha, and rejects stale paint/video mutations', async () => {
  // Partial-opaque gradient (black 60%, transparent 60%) -> rejected
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.treeOrder = 1;
    const overlay = new FakeNode(doc);
    overlay.style.backgroundImage =
      'linear-gradient(to right, black 60%, transparent 60%)';
    overlay.treeOrder = 2;
    doc.elements = [overlay, video];
    const { seek, inputState } = createHarness({
      hit: overlay,
      doc,
      nodes: [video, overlay],
    });
    await assert.rejects(seek({ seconds: 5 }), /covered by another element/u);
    assert.equal(inputState.invoked, false);
  }

  // Scientific-notation translucent alpha -> allowed
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.treeOrder = 1;
    const overlay = new FakeNode(doc);
    overlay.style.backgroundColor = 'rgba(0, 0, 0, 1e-2)';
    overlay.treeOrder = 2;
    doc.elements = [overlay, video];
    const { seek } = createHarness({
      hit: overlay,
      doc,
      nodes: [video, overlay],
    });
    const result = await seek({ seconds: 4 });
    assert.equal(result.currentTime, 4);
  }

  // Captured opaque scrim turned transparent after capture -> StaleSourceReferenceError
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.treeOrder = 1;
    const scrim = new FakeNode(doc);
    scrim.style.backgroundColor = 'rgba(0, 0, 0, 0)';
    scrim.treeOrder = 2;
    doc.elements = [scrim, video];
    const { seek, inputState } = createHarness({
      hit: scrim,
      doc,
      nodes: [video, scrim],
      layerPaints: new Map([
        [1, 'rgba(0, 0, 0, 0)\0none\0normal'],
        [2, 'rgb(0, 0, 0)\0none\0normal'],
      ]),
    });
    await assert.rejects(seek({ seconds: 4 }), StaleSourceReferenceError);
    assert.equal(inputState.invoked, false);
  }

  // Stale captured video fingerprint -> StaleSourceReferenceError (not silent drop)
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.treeOrder = 1;
    const overlay = new FakeNode(doc);
    overlay.treeOrder = 2;
    doc.elements = [overlay, video];
    const { seek, inputState } = createHarness({
      hit: overlay,
      doc,
      nodes: [video, overlay],
      fingerprintOverride: (node) =>
        node === video ? 'mutated-fp' : undefined,
    });
    await assert.rejects(seek({ seconds: 4 }), StaleSourceReferenceError);
    assert.equal(inputState.invoked, false);
  }
});

void it('cleans up listeners and timers promptly on media error/emptied/abort events and throwing setters', async () => {
  for (const eventName of ['error', 'emptied', 'abort'] as const) {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.onAssignTime = (target) => {
      target.seeking = true;
      queueMicrotask(() => {
        target.emit(eventName);
      });
    };
    doc.elements = [video];
    const activeTimers = new Set<number>();
    let nextId = 1;
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [video],
      now: () => 1_000,
      timers: {
        setTimeout: () => {
          const id = nextId++;
          activeTimers.add(id);
          return id;
        },
        clearTimeout: (id) => {
          activeTimers.delete(id);
        },
      },
    });
    await assert.rejects(
      seek({ seconds: 5, untilMs: 6_000 }),
      /failed or reset while seeking/u,
    );
    assert.equal(inputState.invoked, true);
    assert.equal(video.listenerCount(), 0);
    assert.equal(activeTimers.size, 0);
  }

  // Throwing currentTime setter cleans up immediately
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.onAssignTime = () => {
      throw new Error('Cannot set time.');
    };
    doc.elements = [video];
    const activeTimers = new Set<number>();
    let nextId = 1;
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [video],
      now: () => 1_000,
      timers: {
        setTimeout: () => {
          const id = nextId++;
          activeTimers.add(id);
          return id;
        },
        clearTimeout: (id) => {
          activeTimers.delete(id);
        },
      },
    });
    await assert.rejects(
      seek({ seconds: 5, untilMs: 6_000 }),
      /Cannot set time\./u,
    );
    assert.equal(inputState.invoked, true);
    assert.equal(video.listenerCount(), 0);
    assert.equal(activeTimers.size, 0);
  }
});

void it('fails explicitly if the video leaves the document or reports non-finite values on completion', async () => {
  // Removed while awaiting seeked
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.onAssignTime = (target) => {
      target.seeking = true;
      queueMicrotask(() => {
        target.isConnected = false;
        target.seeking = false;
        target.emit('seeked');
      });
    };
    doc.elements = [video];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [video],
    });
    await assert.rejects(seek({ seconds: 5 }), /removed while seeking/u);
    assert.equal(inputState.invoked, true);
  }

  // Adopted by another document while awaiting seeked
  {
    const doc = new FakeDocument();
    const otherDoc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.onAssignTime = (target) => {
      target.seeking = true;
      queueMicrotask(() => {
        target.ownerDocument = otherDoc;
        target.seeking = false;
        target.emit('seeked');
      });
    };
    doc.elements = [video];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [video],
    });
    await assert.rejects(seek({ seconds: 5 }), /removed while seeking/u);
    assert.equal(inputState.invoked, true);
  }

  // Non-finite duration after seeked
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.onAssignTime = (target) => {
      target.seeking = true;
      queueMicrotask(() => {
        target.duration = Number.NaN;
        target.seeking = false;
        target.emit('seeked');
      });
    };
    doc.elements = [video];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [video],
    });
    await assert.rejects(
      seek({ seconds: 5 }),
      /no finite duration or time after seeking/u,
    );
    assert.equal(inputState.invoked, true);
  }
});

void it('identifies cross-realm HTML videos by name/namespace and rejects foreign-namespace video elements', async () => {
  // Cross-realm HTML video (fails instanceof HTMLVideoElement) succeeds
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    doc.elements = [video];
    const { seek } = createHarness({
      hit: video,
      doc,
      nodes: [video],
      hideVideoConstructor: true,
    });
    const result = await seek({ seconds: 9 });
    assert.equal(result.currentTime, 9);
  }

  // Foreign-namespace <video> (e.g. SVG) is rejected as not on a video
  {
    const doc = new FakeDocument();
    const foreignVideo = new FakeVideo(doc);
    foreignVideo.namespaceURI = 'http://www.w3.org/2000/svg';
    doc.elements = [foreignVideo];
    const { seek, inputState } = createHarness({
      hit: foreignVideo,
      doc,
      nodes: [foreignVideo],
    });
    await assert.rejects(seek({ seconds: 9 }), /not on a video/u);
    assert.equal(inputState.invoked, false);
  }
});

void it('classifies deferred loading="lazy" videos as VideoLoadingError while rejecting preload="none" as no-data', async () => {
  // Deferred loading="lazy" with preload="metadata" -> VideoLoadingError
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.attrs.set('loading', 'lazy');
    video.readyState = FakeVideo.HAVE_NOTHING;
    video.networkState = FakeVideo.NETWORK_IDLE;
    video.currentSrc = '';
    video.preload = 'metadata';
    video.duration = Number.NaN;
    doc.elements = [video];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [video],
    });
    await assert.rejects(seek({ seconds: 2 }), (error: unknown) => {
      assert.ok(error instanceof VideoLoadingError);
      return true;
    });
    assert.equal(inputState.invoked, false);
  }

  // loading="lazy" with preload="none" and autoplay=false -> generic no-data Error
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.attrs.set('loading', 'lazy');
    video.readyState = FakeVideo.HAVE_NOTHING;
    video.networkState = FakeVideo.NETWORK_IDLE;
    video.currentSrc = '';
    video.preload = 'none';
    video.autoplay = false;
    video.duration = Number.NaN;
    doc.elements = [video];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [video],
    });
    await assert.rejects(seek({ seconds: 2 }), (error: unknown) => {
      assert.ok(!(error instanceof VideoLoadingError));
      assert.match(String(error), /no loaded media data/u);
      return true;
    });
    assert.equal(inputState.invoked, false);
  }
});

void it('ignores a stale queued seeked event until our seek completes at an explicit checkpoint', async () => {
  const doc = new FakeDocument();
  const video = new FakeVideo(doc);
  let settledEarly = false;
  const gate = Promise.withResolvers<undefined>();
  video.onAssignTime = (target) => {
    target.seeking = true;
    // Interim time differs from the final completed time; stale seeked fires while seeking is true
    target.onAssignTime = () => undefined;
    target.currentTime = 3;
    target.emit('seeked');
    void gate.promise.then(() => {
      target.currentTime = 11.5;
      target.seeking = false;
      target.emit('seeked');
    });
  };
  doc.elements = [video];
  const { seek } = createHarness({ hit: video, doc, nodes: [video] });
  const pending = seek({ seconds: 11 }).then((res) => {
    settledEarly = true;
    return res;
  });
  await Promise.resolve();
  await Promise.resolve();
  // Must still be waiting after the stale seeked event
  assert.equal(settledEarly, false);
  gate.resolve(undefined);
  const result = await pending;
  assert.equal(result.currentTime, 11.5);
  assert.equal(video.listenerCount(), 0);
});

void it('rejects a pointer-events:none cover with higher z-index inside a positioned z-index:auto wrapper', async () => {
  const doc = new FakeDocument();
  const stage = new FakeNode(doc);
  stage.treeOrder = 1;
  const videoLayer = new FakeNode(doc);
  videoLayer.parent = stage;
  videoLayer.treeOrder = 2;
  videoLayer.style.position = 'relative';
  videoLayer.style.zIndex = '1';
  const video = new FakeVideo(doc);
  video.parent = videoLayer;
  video.treeOrder = 3;

  const overlay = new FakeNode(doc);
  overlay.parent = stage;
  overlay.treeOrder = 4;
  overlay.style.position = 'absolute';
  overlay.style.zIndex = 'auto';
  const poster = new FakeNode(doc);
  poster.parent = overlay;
  poster.treeOrder = 5;
  poster.style.position = 'absolute';
  poster.style.zIndex = '2';
  poster.style.pointerEvents = 'none';
  poster.style.backgroundColor = 'rgb(0, 0, 0)';

  doc.elements = [video, videoLayer, stage];
  const { seek, inputState } = createHarness({
    hit: video,
    doc,
    nodes: [stage, videoLayer, video, overlay, poster],
  });
  await assert.rejects(seek({ seconds: 5 }), /covered by another element/u);
  assert.equal(inputState.invoked, false);
});

void it('rejects a pointer-events:none child inside a top-layer ancestor and an opaque non-stacking ancestor over z-index:-1 video', async () => {
  // Case 1: pointer-events:none child inside an open top-layer dialog over a positive z-index video.
  {
    const doc = new FakeDocument();
    const root = new FakeNode(doc);
    root.treeOrder = 1;
    const video = new FakeVideo(doc);
    video.parent = root;
    video.treeOrder = 2;
    video.style.position = 'relative';
    video.style.zIndex = '999';
    const dialog = new FakeNode(doc);
    dialog.parent = root;
    dialog.treeOrder = 3;
    dialog.topLayer = true;
    const dialogBackdrop = new FakeNode(doc);
    dialogBackdrop.parent = dialog;
    dialogBackdrop.treeOrder = 4;
    dialogBackdrop.style.pointerEvents = 'none';
    dialogBackdrop.style.backgroundColor = 'rgb(20, 20, 20)';
    doc.elements = [video, root];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [root, video, dialog, dialogBackdrop],
    });
    await assert.rejects(seek({ seconds: 4 }), /covered by another element/u);
    assert.equal(inputState.invoked, false);
  }

  // Case 2: opaque non-stacking-context ancestor sitting over a z-index:-1 video.
  {
    const doc = new FakeDocument();
    const root = new FakeNode(doc);
    root.treeOrder = 1;
    const wrapper = new FakeNode(doc);
    wrapper.parent = root;
    wrapper.treeOrder = 2;
    wrapper.style.backgroundColor = 'rgb(0, 0, 0)';
    const video = new FakeVideo(doc);
    video.parent = wrapper;
    video.treeOrder = 3;
    video.style.position = 'relative';
    video.style.zIndex = '-1';
    doc.elements = [wrapper, video, root];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [root, wrapper, video],
    });
    await assert.rejects(seek({ seconds: 4 }), /covered by another element/u);
    assert.equal(inputState.invoked, false);
  }
});

void it('fails closed on clipped pointer-events:none opaque covers and recognizes CSS content:url() replaced images', async () => {
  // Any non-none clip-path on an opaque pointer-events:none cover above the video fails explicitly.
  for (const clipPath of [
    'circle(10px at 10px 10px)',
    'circle(20px at 50px 50px)',
    'url(#custom-mask)',
  ]) {
    const doc = new FakeDocument();
    const root = new FakeNode(doc);
    root.treeOrder = 1;
    const video = new FakeVideo(doc);
    video.parent = root;
    video.treeOrder = 2;
    const badge = new FakeNode(doc);
    badge.parent = root;
    badge.treeOrder = 3;
    badge.style.pointerEvents = 'none';
    badge.style.backgroundColor = 'rgb(255, 0, 0)';
    badge.style.clipPath = clipPath;
    doc.elements = [video, root];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [root, video, badge],
    });
    await assert.rejects(seek({ seconds: 8 }), /clipped element/u);
    assert.equal(inputState.invoked, false);
  }

  // CSS content: url(...) replaced images (bare, with alt text, or blob:) are opaque covers.
  for (const content of [
    'url("https://example.test/poster.png")',
    'url("https://example.test/poster.png") / "Poster"',
    'url("blob:https://example.test/1234")',
  ]) {
    const doc = new FakeDocument();
    const root = new FakeNode(doc);
    root.treeOrder = 1;
    const video = new FakeVideo(doc);
    video.parent = root;
    video.treeOrder = 2;
    const replaced = new FakeNode(doc);
    replaced.parent = root;
    replaced.treeOrder = 3;
    replaced.style.pointerEvents = 'none';
    replaced.style.content = content;
    doc.elements = [video, root];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [root, video, replaced],
    });
    await assert.rejects(seek({ seconds: 8 }), /covered by another element/u);
    assert.equal(inputState.invoked, false);
  }
});

void it('rejects a seek completion that arrives after untilMs and preserves non-Error setter causes', async () => {
  // Late seeked event past untilMs must reject even if setTimeout has not fired yet.
  {
    let now = 1_000;
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.onAssignTime = (target) => {
      target.seeking = true;
      queueMicrotask(() => {
        now = 2_500;
        target.seeking = false;
        target.emit('seeked');
      });
    };
    doc.elements = [video];
    const { seek } = createHarness({
      hit: video,
      doc,
      nodes: [video],
      now: () => now,
      timers: {
        setTimeout: () => 1,
        clearTimeout: () => undefined,
      },
    });
    await assert.rejects(
      seek({ seconds: 5, untilMs: 2_000 }),
      /finished after the operation budget expired/u,
    );
    assert.equal(video.listenerCount(), 0);
  }

  // Non-Error throw from currentTime setter preserves its cause.
  {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    video.onAssignTime = () => {
      runInNewContext('throw "raw-media-error"');
    };
    doc.elements = [video];
    const { seek } = createHarness({ hit: video, doc, nodes: [video] });
    await assert.rejects(seek({ seconds: 5 }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.cause, 'raw-media-error');
      return true;
    });
    assert.equal(video.listenerCount(), 0);
  }
});

void it('ranks deepest positioned sibling after transformed/z-index:0 video and fails closed on distinct top-layer overlap', async () => {
  // Positioned player > transformed video wrapper + later absolute pointer-events:none poster.
  {
    const doc = new FakeDocument();
    const root = new FakeNode(doc);
    root.treeOrder = 1;
    const player = new FakeNode(doc);
    player.parent = root;
    player.treeOrder = 2;
    player.style.position = 'relative';
    const videoWrap = new FakeNode(doc);
    videoWrap.parent = player;
    videoWrap.treeOrder = 3;
    videoWrap.style.transform = 'translateZ(0px)';
    const video = new FakeVideo(doc);
    video.parent = videoWrap;
    video.treeOrder = 4;
    const poster = new FakeNode(doc);
    poster.parent = player;
    poster.treeOrder = 5;
    poster.style.position = 'absolute';
    poster.style.pointerEvents = 'none';
    poster.style.backgroundColor = 'rgb(0, 0, 0)';
    doc.elements = [video, videoWrap, player, root];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [root, player, videoWrap, video, poster],
    });
    await assert.rejects(seek({ seconds: 5 }), /covered by another element/u);
    assert.equal(inputState.invoked, false);
  }

  // Positioned z-index:auto wrapper > z-index:0 video + later positioned z-index:auto cover.
  {
    const doc = new FakeDocument();
    const root = new FakeNode(doc);
    root.treeOrder = 1;
    const wrapper = new FakeNode(doc);
    wrapper.parent = root;
    wrapper.treeOrder = 2;
    wrapper.style.position = 'relative';
    const video = new FakeVideo(doc);
    video.parent = wrapper;
    video.treeOrder = 3;
    video.style.position = 'relative';
    video.style.zIndex = '0';
    const cover = new FakeNode(doc);
    cover.parent = wrapper;
    cover.treeOrder = 4;
    cover.style.position = 'absolute';
    cover.style.pointerEvents = 'none';
    cover.style.backgroundColor = 'rgb(0, 0, 0)';
    doc.elements = [video, wrapper, root];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [root, wrapper, video, cover],
    });
    await assert.rejects(seek({ seconds: 5 }), /covered by another element/u);
    assert.equal(inputState.invoked, false);
  }

  // Distinct top-layer popovers shown in reverse DOM order fail closed.
  {
    const doc = new FakeDocument();
    const root = new FakeNode(doc);
    root.treeOrder = 1;
    const earlierPopover = new FakeNode(doc);
    earlierPopover.parent = root;
    earlierPopover.treeOrder = 2;
    earlierPopover.topLayer = true;
    const cover = new FakeNode(doc);
    cover.parent = earlierPopover;
    cover.treeOrder = 3;
    cover.style.pointerEvents = 'none';
    cover.style.backgroundColor = 'rgb(0, 0, 0)';
    const laterPopover = new FakeNode(doc);
    laterPopover.parent = root;
    laterPopover.treeOrder = 4;
    laterPopover.topLayer = true;
    const video = new FakeVideo(doc);
    video.parent = laterPopover;
    video.treeOrder = 5;
    doc.elements = [video, laterPopover, root];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [root, earlierPopover, cover, laterPopover, video],
    });
    await assert.rejects(seek({ seconds: 5 }), /covered by another element/u);
    assert.equal(inputState.invoked, false);
  }
});

void it('runs real layerAt/validatePointLayers once per seek, catches same-geometry paint changes, and rejects covered iframe owners', () => {
  const realValidationSource = compilePageFunctions([
    'paintSignature',
    'replacedContentImageUrl',
    'hasReplacedContentImage',
    'layerAt',
    'layerSignature',
    'livePointLayers',
    'validatePointLayers',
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
    'checkCapturedLayerPaint',
    'findLiveOpaqueCoverError',
    'assertNotOpaqueCovered',
  ]);
  const doc = new FakeDocument();
  const root = new FakeNode(doc);
  root.treeOrder = 1;
  const iframe = new FakeNode(doc);
  iframe.parent = root;
  iframe.treeOrder = 2;
  iframe.localName = 'iframe';
  iframe.tagSelector = 'iframe';
  const scrim = new FakeNode(doc);
  scrim.parent = root;
  scrim.treeOrder = 3;
  scrim.style.pointerEvents = 'none';
  scrim.style.backgroundColor = 'rgba(0, 0, 0, 0)';
  doc.elements = [iframe, root];

  const nodes = [root, iframe, scrim];
  const nodeIds = new Map(nodes.map((node, index) => [node, index + 1]));
  let sourceScans = 0;

  const runner: unknown = runInNewContext(
    `${realValidationSource}
    ({
      captureLayers: () => nodes.map((node) => layerAt(node, clip, node.style)),
      validateAndCheck: (capture, target) => {
        const validated = validatePointLayers(capture, 50, 50);
        assertNotOpaqueCovered(validated, target, 50, 50);
      },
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
      JSON,
      innerWidth: 1280,
      innerHeight: 900,
      Node: FakeNode,
      HTMLElement: FakeNode,
      StaleSourceReferenceError,
      document: doc,
      nodes,
      clip: { x: 0, y: 0, width: 1280, height: 900 },
      chrome: {
        dom: {
          openOrClosedShadowRoot: (node: FakeNode) => node.shadow,
        },
      },
      identify: (node: FakeNode) => nodeIds.get(node) ?? 0,
      layerState: () => 'state',
      measuredRects: (node: FakeNode) => node.rects,
      containsPoint: (rect: Rect, x: number, y: number) =>
        x >= rect.x &&
        x < rect.x + rect.width &&
        y >= rect.y &&
        y < rect.y + rect.height,
      resetMeasurements: () => undefined,
      sourceNodes: () => {
        sourceScans += 1;
        return nodes.map((node) => ({
          node,
          clip: { x: 0, y: 0, width: 1280, height: 900 },
          style: node.style,
        }));
      },
      isLiveOverlayHost: () => false,
      parentOf: (node: FakeNode) => node.parent,
      styleOf: (node: FakeNode) => node.style,
      isTopLayer: (node: FakeNode) => node.topLayer,
      matchesSelector: (node: FakeNode, selector: string) =>
        selector.split(',').includes(node.tagSelector),
    },
  );
  function isValidationApi(value: unknown): value is {
    readonly captureLayers: () => unknown[];
    readonly validateAndCheck: (capture: unknown, target: FakeNode) => void;
  } {
    return (
      typeof value === 'object' &&
      value !== null &&
      'captureLayers' in value &&
      typeof value.captureLayers === 'function' &&
      'validateAndCheck' in value &&
      typeof value.validateAndCheck === 'function'
    );
  }
  assert.ok(isValidationApi(runner));
  const api = runner;
  // 1. Clean transparent scrim passes in a single sourceNodes() scan.
  const captured = {
    width: 1280,
    height: 900,
    layers: api.captureLayers(),
  };
  api.validateAndCheck(captured, iframe);
  assert.equal(sourceScans, 1);

  // 2. Same-geometry paint mutation on scrim is rejected as stale via CapturedLayer.paint.
  scrim.style.backgroundColor = 'rgb(0, 0, 0)';
  assert.throws(() => {
    api.validateAndCheck(captured, iframe);
  }, StaleSourceReferenceError);
  assert.equal(sourceScans, 2);

  // 3. Unchanged opaque cover over an iframe owner is rejected by assertNotOpaqueCovered.
  const opaqueCaptured = {
    width: 1280,
    height: 900,
    layers: api.captureLayers(),
  };
  assert.throws(() => {
    api.validateAndCheck(opaqueCaptured, iframe);
  }, /covered by another element/u);
  assert.equal(sourceScans, 3);
});

void it('rejects seeking through a disabled transparent overlay element', async () => {
  const doc = new FakeDocument();
  const video = new FakeVideo(doc);
  video.treeOrder = 1;
  const disabledButton = new FakeNode(doc);
  disabledButton.treeOrder = 2;
  disabledButton.attrs.set('disabled', '');
  doc.elements = [disabledButton, video];
  const { seek, inputState } = createHarness({
    hit: disabledButton,
    doc,
    nodes: [video, disabledButton],
  });
  await assert.rejects(seek({ seconds: 5 }), /disabled/u);
  assert.equal(inputState.invoked, false);
});

void it('rejects direct video hits with aria-disabled="true" before seeking', async () => {
  const doc = new FakeDocument();
  const video = new FakeVideo(doc);
  video.treeOrder = 1;
  video.attrs.set('aria-disabled', 'true');
  doc.elements = [video];
  const { seek, inputState } = createHarness({
    hit: video,
    doc,
    nodes: [video],
  });
  await assert.rejects(seek({ seconds: 5 }), /disabled/u);
  assert.equal(inputState.invoked, false);
  assert.equal(video.currentTime, 0);
});

void it('rejects stale captureId, viewport change, and expired batch lifetime before seeking', async () => {
  for (const overrides of [
    { captureIdOverride: 'other-capture-id' },
    { viewportOverride: { width: 1024, height: 900 } },
    {
      batchLifetimeError: new StaleSourceReferenceError(
        'The batch capture expired.',
      ),
    },
  ]) {
    const doc = new FakeDocument();
    const video = new FakeVideo(doc);
    doc.elements = [video];
    const { seek, inputState } = createHarness({
      hit: video,
      doc,
      nodes: [video],
      ...overrides,
    });
    await assert.rejects(seek({ seconds: 5 }), StaleSourceReferenceError);
    assert.equal(inputState.invoked, false);
    assert.equal(video.currentTime, 0);
  }
});
