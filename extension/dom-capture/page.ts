import type {
  MeasuredDocument,
  PageElement,
  PageRect,
  MeasuredPage,
  PageCommand,
  PageResult,
  CaptureItem,
  WriteActivation,
  ClickTransition,
} from './messages.ts';
import type { PageKey, PressKeyInput } from '../../src/browser-bridge/index.ts';
import type { ValueKey } from './element-members.ts';
import type {
  fieldSelectors,
  isCssMaskedEditable as IsCssMaskedEditable,
} from './fields.ts';
import type { VideoCoverMode, VideoPageHost, VideoSupport } from './video.ts';

interface ElementReference {
  readonly node: Element;
  readonly fingerprint: string;
  readonly descriptor: PageElement;
  readonly legacyLabel?: string;
}

interface CapturedLayer {
  readonly nodeId: number;
  readonly rects: readonly PageRect[];
  readonly state: string;
  readonly paint: string;
}

interface LivePointLayer {
  readonly node: Element;
  readonly style: CSSStyleDeclaration;
  readonly rects: readonly PageRect[];
}

interface ValidatedPointLayers {
  readonly capturedPaints: ReadonlyMap<number, string>;
  readonly live: readonly LivePointLayer[];
}

interface NumberWriteSelection {
  readonly text: string;
  readonly range: StaticRange;
}

interface NumberWrite {
  readonly badInput: boolean;
  changed: boolean;
  selection: NumberWriteSelection | null;
  readonly release: () => void;
}

interface PreparedWrite {
  readonly hit: Element;
  readonly editor: HTMLElement;
  readonly root: Node;
  readonly contents: string;
  readonly associatedControl: ElementReference | null;
  readonly activation: WriteActivation | null;
  readonly number: NumberWrite | null;
}

// The snapshot reads this capture only through MeasuredDocument.
interface DocumentCapture extends MeasuredDocument {
  readonly untilMs: number;
  readonly release: () => void;
  released: boolean;
  readonly nodes: Map<number, ElementReference>;
  readonly layers: readonly CapturedLayer[];
  readonly width: number;
  readonly height: number;
  readonly signature: string;
  readonly unavailable: readonly Extract<
    CaptureItem,
    { type: 'unavailable' }
  >[];
  batchRetention: {
    readonly untilMs: number;
    readonly timeout: ReturnType<typeof setTimeout>;
  } | null;
  preparedWrite: PreparedWrite | null;
  readonly focusedEditor: {
    readonly node: Element;
    readonly state: string;
  } | null;
}

interface CaptureObservation {
  readonly id: string;
  readonly untilMs: number;
  readonly interrupted: Promise<undefined>;
  readonly dispose: (reason: 'ended' | 'page-hidden' | 'expired') => void;
  lifecycle: 'active' | 'ended' | 'page-hidden' | 'expired';
  timeout: ReturnType<typeof setTimeout> | undefined;
  watchdog: ReturnType<typeof setTimeout> | undefined;
  signature: string;
  captureStarted: boolean;
  frameBinding: FrameBinding | null;
}
interface MonitorCaptureLease {
  readonly id: string;
  readonly dispose: (restore: boolean) => void;
}

interface FrameBinding {
  readonly owners: ReadonlyMap<HTMLIFrameElement, Window>;
  readonly references: ReadonlyMap<number, HTMLIFrameElement | null>;
  readonly shadows: readonly ShadowRoot[];
  readonly identities: Map<HTMLIFrameElement, string>;
  readonly unavailable: Map<HTMLIFrameElement, string>;
  readonly ready: Promise<undefined>;
  readonly stopListening: () => void;
}

type NativeFindMatch =
  | { readonly kind: 'range'; readonly range: Range; readonly text: string }
  | {
      readonly kind: 'control';
      readonly element: HTMLInputElement | HTMLTextAreaElement;
      readonly value: string;
      readonly start: number;
      readonly end: number;
    };
interface FindSession {
  readonly id: string;
  readonly publicationId: string;
  readonly untilMs: number;
  readonly binding: FrameBinding;
  readonly interrupted: Promise<undefined>;
  readonly dispose: () => void;
  result: {
    readonly found: boolean;
    readonly match: NativeFindMatch | null;
    readonly revealError: string | null;
    readonly coverageError: string | null;
  } | null;
}

// The browser supplies MessageEvent.source; Chrome supplies frame/document identity
// for this injection. Injected in ISOLATED world so child page scripts cannot
// hook crypto.randomUUID() or Window.prototype.postMessage.
export function publishChildIdentity(captureId: string | null): {
  nonce: string | null;
  pdf?: boolean;
} {
  if (
    captureId === null &&
    window.parent === window &&
    typeof document !== 'undefined'
  )
    return {
      nonce: null,
      pdf:
        Reflect.get(Document.prototype, 'contentType', document) ===
        'application/pdf',
    };
  if (captureId === null || window.parent === window) return { nonce: null };
  let nonce: string;
  if (typeof crypto.randomUUID === 'function') {
    nonce = crypto.randomUUID();
  } else {
    // Opaque <iframe sandbox=""> and non-localhost http:// frames are not
    // secure contexts, so crypto.randomUUID is absent while getRandomValues works.
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    nonce = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  const extensionId =
    typeof chrome !== 'undefined' && typeof chrome.runtime.id === 'string'
      ? chrome.runtime.id
      : '';
  window.parent.postMessage(
    {
      type: 'ventrilo-frame-identity',
      captureId,
      nonce,
      ...(extensionId === '' ? {} : { extensionId }),
    },
    '*',
  );
  return { nonce };
}

interface SourceNode {
  readonly node: Element;
  readonly style: CSSStyleDeclaration;
  readonly clip: PageRect | null;
  readonly kind: PageElement['kind'] | null;
  readonly textNodes: Text[];
}

interface UploadTarget {
  readonly input: HTMLInputElement;
  readonly connected: boolean;
}

interface PreparedUpload {
  readonly id: string;
  readonly hit: Element;
  readonly hitFingerprint: string;
  readonly input: HTMLInputElement;
  readonly inputFingerprint: string;
  readonly activated: boolean;
  readonly validate: () => void;
  readonly release: () => void;
}

declare global {
  interface Window {
    ventriloFindSession?: FindSession;
    ventriloMeasuredPage?: DocumentCapture;
    ventriloNodeIdentity?: {
      readonly nonce: string;
      nodes: WeakMap<Node, number>;
      next: number;
    };
    ventriloCaptureObservation?: CaptureObservation;
    ventriloPreparedUpload?: PreparedUpload;
    ventriloMonitorCaptureLease?: MonitorCaptureLease;
    ventriloCaptureBuild?: unknown;
  }
}

// Window properties inspectDocument keeps its capture state in.
type CaptureStateKey =
  | 'ventriloFindSession'
  | 'ventriloMeasuredPage'
  | 'ventriloNodeIdentity'
  | 'ventriloCaptureObservation'
  | 'ventriloPreparedUpload'
  | 'ventriloMonitorCaptureLease'
  | 'ventriloCaptureBuild';

// Bundled by `page-entry.ts` (type-only imports keep `index.ts` able to import
// `publishChildIdentity` without pulling page runtime code into the service worker).
export async function inspectDocument(
  command: Exclude<
    PageCommand,
    { readonly type: 'extract-text' | 'resolve-observed-link' }
  >,
  build: string,
  fields: typeof fieldSelectors,
  pageEvents: {
    readonly settle: string;
    readonly style: string;
    readonly focus: string;
  },
  video: VideoSupport,
  isCssMaskedEditable: typeof IsCssMaskedEditable,
  pageId: () => string,
): Promise<PageResult> {
  class StaleSourceReferenceError extends Error {}
  class UnsupportedEditingSurfaceError extends Error {}
  class SensitiveFieldError extends Error {}
  class UnsupportedUploadSurfaceError extends Error {}
  class UnavailableRegionError extends Error {}
  class VideoLoadingError extends Error {}
  class CaptureRefreshRequiredError extends Error {}
  const inputState = { invoked: false };

  // A style an isolated-world read is first to resolve loads its images
  // outside the page's policy, so the page's world resolves first (see
  // page-loads.ts). Where the command can wait, the page's world resolves with
  // no script running, which has every refusal reported: when each command
  // starts and after each wait it makes.
  // Not an async function: the caller's one await must queue its continuation
  // directly behind the page's read, or a page microtask an earlier one queued
  // would run between them.
  function settleStyle(): Promise<void> {
    dispatch(window, new Event(pageEvents.settle));
    return Promise.resolve();
  }

  // Between the events of one input a wait would let the page's microtasks
  // run where a synchronous dispatch runs none, so there the page's world
  // resolves at once, before each read that follows a change Capture made.
  // Chrome 157 and later reports no refusal this causes. What the last event
  // of an input changed is left for the next command to settle.
  function resolveStyle(): void {
    dispatch(window, new Event(pageEvents.style));
  }

  // Focusing runs the page's handlers and then restyles before it returns, for
  // whichever world called it, so the page's world focuses and cancels the
  // event to say it did. A document without its listeners (one that started
  // before this build) is focused from here, as before. The related target
  // reaches the page's world as it is, also from inside a shadow tree: Chrome
  // 155 to 158 does not retarget it for an event dispatched on a window.
  function focusElement(element: HTMLElement | SVGElement): void {
    const answered = !dispatch(
      window,
      new MouseEvent(pageEvents.focus, {
        cancelable: true,
        relatedTarget: element,
      }),
    );
    if (!answered) focusOn(element);
    resolveStyle();
  }

  // Capture state this isolated world keeps on window. Only an own property
  // counts: a named element (<div id="ventriloMeasuredPage">, <img
  // name="ventriloCaptureBuild">) makes the same name resolve on window.
  function owned<K extends CaptureStateKey>(key: K): Window[K] | undefined {
    return Object.hasOwn(window, key) ? window[key] : undefined;
  }

  function requireCaptureBuild(): void {
    if (!/^[a-f0-9]{64}$/u.test(build))
      throw new Error('The capture helper build identity is invalid.');
    const claimed = owned('ventriloCaptureBuild');
    if (claimed !== undefined && claimed !== build)
      throw new CaptureRefreshRequiredError(
        'The document has capture helpers from another build. Refresh its content helpers before using it.',
      );
    if (
      claimed === undefined &&
      (owned('ventriloMeasuredPage') !== undefined ||
        owned('ventriloCaptureObservation') !== undefined ||
        owned('ventriloFindSession') !== undefined ||
        owned('ventriloPreparedUpload') !== undefined ||
        owned('ventriloMonitorCaptureLease') !== undefined)
    )
      throw new CaptureRefreshRequiredError(
        'The page has capture state with no build owner. Reload this page.',
      );
    window.ventriloCaptureBuild = build;
  }
  function requireCurrentCaptureBuild(): void {
    if (owned('ventriloCaptureBuild') !== build)
      throw new CaptureRefreshRequiredError(
        'The capture helper was retired while this operation was running. Refresh its content helpers before another operation.',
      );
  }

  function discardCapture(): void {
    owned('ventriloMeasuredPage')?.release();
  }
  function beginMonitorCapture(id: string, untilMs: number): void {
    const remaining = untilMs - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 15000)
      throw new Error(
        'The monitor capture lease has no valid remaining budget.',
      );
    if (
      owned('ventriloMonitorCaptureLease') !== undefined ||
      owned('ventriloCaptureObservation') !== undefined
    )
      throw new Error('A document observation is already in progress.');
    const captured = owned('ventriloMeasuredPage');
    const identity = owned('ventriloNodeIdentity');
    const onPageHide = (event: PageTransitionEvent): void => {
      if (event.isTrusted) lease.dispose(false);
    };
    const lease: MonitorCaptureLease = {
      id,
      dispose: (restore) => {
        if (owned('ventriloMonitorCaptureLease') !== lease) return;
        window.clearTimeout(timeout);
        window.removeEventListener('pagehide', onPageHide, true);
        owned('ventriloCaptureObservation')?.dispose('ended');
        discardCapture();
        delete window.ventriloMonitorCaptureLease;
        delete window.ventriloNodeIdentity;
        if (!restore) {
          captured?.release();
          return;
        }
        if (
          captured !== undefined &&
          !captured.released &&
          Date.now() < captured.untilMs
        ) {
          window.ventriloMeasuredPage = captured;
          if (identity !== undefined) window.ventriloNodeIdentity = identity;
        } else captured?.release();
      },
    };
    window.ventriloMonitorCaptureLease = lease;
    delete window.ventriloMeasuredPage;
    delete window.ventriloNodeIdentity;
    window.addEventListener('pagehide', onPageHide, true);
    const timeout = window.setTimeout(() => {
      lease.dispose(true);
    }, remaining);
  }

  function retainCapture(
    source: Omit<
      DocumentCapture,
      'release' | 'batchRetention' | 'untilMs' | 'released'
    >,
  ): DocumentCapture {
    const onPageHide = (event: PageTransitionEvent): void => {
      if (!event.isTrusted) return;
      const current = owned('ventriloMeasuredPage') === captured;
      captured.release();
      if (current) delete window.ventriloNodeIdentity;
    };
    const captured: DocumentCapture = {
      ...source,
      untilMs: Date.now() + 120_000,
      released: false,
      batchRetention: null,
      release: () => {
        if (captured.released) return;
        captured.released = true;
        window.clearTimeout(expiry);
        window.removeEventListener('pagehide', onPageHide, true);
        if (captured.batchRetention !== null)
          window.clearTimeout(captured.batchRetention.timeout);
        captured.batchRetention = null;
        captured.preparedWrite?.number?.release();
        captured.preparedWrite = null;
        captured.nodes.clear();
        if (owned('ventriloMeasuredPage') === captured) {
          delete window.ventriloMeasuredPage;
        }
      },
    };
    const expiry = window.setTimeout(() => {
      captured.release();
    }, 120_000);
    window.addEventListener('pagehide', onPageHide, true);
    return captured;
  }

  function identify(element: Node): number {
    let state = owned('ventriloNodeIdentity');
    if (state === undefined) {
      state = { nonce: pageId(), nodes: new WeakMap(), next: 1 };
      window.ventriloNodeIdentity = state;
    }
    let id = state.nodes.get(element);
    if (id === undefined) {
      if (
        !Number.isSafeInteger(state.next) ||
        state.next >= Number.MAX_SAFE_INTEGER
      )
        throw new Error('The document identity budget is exhausted.');
      id = state.next++;
      state.nodes.set(element, id);
    }
    return id;
  }

  // A <form>'s named controls replace its own members: form.matches is its
  // <input name="matches">. Any element met here can be a form, so its members
  // are read through their interface prototypes. These are element-members.ts's
  // readers, nested because a serialized function cannot import them.
  function ofNode<K extends ValueKey<Node>>(node: Node, key: K): Node[K] {
    return Reflect.get(Node.prototype, key, node);
  }
  function ofElement<K extends ValueKey<Element>>(
    element: Element,
    key: K,
  ): Element[K] {
    return Reflect.get(Element.prototype, key, element);
  }
  function ofHTMLElement<K extends ValueKey<HTMLElement>>(
    element: HTMLElement,
    key: K,
  ): HTMLElement[K] {
    return Reflect.get(HTMLElement.prototype, key, element);
  }
  function ofDocument<K extends ValueKey<Document>>(
    doc: Document,
    key: K,
  ): Document[K] {
    return Reflect.get(Document.prototype, key, doc);
  }
  function isShadowRoot(root: Document | ShadowRoot): root is ShadowRoot {
    return typeof ShadowRoot === 'function' && root instanceof ShadowRoot;
  }
  function queryRootAll(
    root: Document | ShadowRoot,
    selectors: string,
  ): NodeListOf<Element> {
    return isShadowRoot(root)
      ? Reflect.apply<ShadowRoot, [string], NodeListOf<Element>>(
          Reflect.get(ShadowRoot.prototype, 'querySelectorAll'),
          root,
          [selectors],
        )
      : Reflect.apply<Document, [string], NodeListOf<Element>>(
          Reflect.get(Document.prototype, 'querySelectorAll'),
          root,
          [selectors],
        );
  }
  function rootActiveElement(root: Document | ShadowRoot): Element | null {
    return isShadowRoot(root)
      ? Reflect.get(ShadowRoot.prototype, 'activeElement', root)
      : Reflect.get(Document.prototype, 'activeElement', root);
  }
  function rootElementById(
    root: Document | ShadowRoot,
    id: string,
  ): HTMLElement | null {
    return isShadowRoot(root)
      ? ShadowRoot.prototype.getElementById.call(root, id)
      : Document.prototype.getElementById.call(root, id);
  }
  function rootElementFromPoint(
    root: Document,
    x: number,
    y: number,
  ): Element | null {
    return Document.prototype.elementFromPoint.call(root, x, y);
  }
  function rootElementsFromPoint(
    root: Document | ShadowRoot,
    x: number,
    y: number,
  ): Element[] {
    return isShadowRoot(root)
      ? ShadowRoot.prototype.elementsFromPoint.call(root, x, y)
      : Document.prototype.elementsFromPoint.call(root, x, y);
  }
  function createDocTreeWalker(
    doc: Document,
    root: Node,
    whatToShow?: number,
    filter?: NodeFilter | null,
  ): TreeWalker {
    return Document.prototype.createTreeWalker.call(
      doc,
      root,
      whatToShow,
      filter,
    );
  }
  function createDocRange(doc: Document): Range {
    return Document.prototype.createRange.call(doc);
  }
  function docGetSelection(doc: Document): Selection | null {
    return Document.prototype.getSelection.call(doc);
  }
  function docExecCommand(
    doc: Document,
    commandId: string,
    showUI?: boolean,
    value?: string,
  ): boolean {
    return Document.prototype.execCommand.call(doc, commandId, showUI, value);
  }
  function docCaretPositionFromPoint(
    doc: Document,
    x: number,
    y: number,
  ): CaretPosition | null {
    return Document.prototype.caretPositionFromPoint.call(doc, x, y);
  }
  function rootOf(node: Node): Node {
    return Node.prototype.getRootNode.call(node);
  }
  function attributeOf(element: Element, name: string): string | null {
    return Element.prototype.getAttribute.call(element, name);
  }
  function hasAttribute(element: Element, name: string): boolean {
    return Element.prototype.hasAttribute.call(element, name);
  }
  function isLiveOverlayHost(element: Element): boolean {
    const overlay = Object.hasOwn(window, 'ventriloLiveOverlay')
      ? window.ventriloLiveOverlay
      : undefined;
    return typeof overlay?.owns === 'function' && overlay.owns(element);
  }
  function matchesSelector(element: Element, selectors: string): boolean {
    return Element.prototype.matches.call(element, selectors);
  }
  function dispatch(target: EventTarget, event: Event): boolean {
    return EventTarget.prototype.dispatchEvent.call(target, event);
  }
  // Focus without scrolling. An SVG element is never a form.
  function focusOn(element: HTMLElement | SVGElement): void {
    if (element instanceof HTMLElement)
      HTMLElement.prototype.focus.call(element, { preventScroll: true });
    else element.focus({ preventScroll: true });
  }

  const started = performance.now();
  // Before the first read: in a frame, the viewport's size is read from the
  // parent document's layout too.
  await settleStyle();
  const viewport: PageRect = {
    x: 0,
    y: 0,
    width: innerWidth,
    height: innerHeight,
  };
  let styles = new WeakMap<Element, CSSStyleDeclaration>();
  let bounds = new WeakMap<Element, DOMRect>();
  let boxes = new WeakMap<Element, DOMRect[]>();
  let closedSlotOwners = new WeakMap<
    HTMLElement,
    ReadonlyMap<Node, HTMLSlotElement> | null
  >();
  let viewportOverflowElement: Element | null | undefined;

  function resetMeasurements(): void {
    styles = new WeakMap();
    bounds = new WeakMap();
    boxes = new WeakMap();
    closedSlotOwners = new WeakMap();
    viewportOverflowElement = undefined;
  }

  function styleOf(element: Element): CSSStyleDeclaration {
    let style = styles.get(element);
    if (style === undefined) {
      style = getComputedStyle(element);
      styles.set(element, style);
    }
    return style;
  }

  function boundsOf(element: Element): DOMRect {
    let rect = bounds.get(element);
    if (rect === undefined) {
      rect = Element.prototype.getBoundingClientRect.call(element);
      bounds.set(element, rect);
    }
    return rect;
  }

  function boxesOf(element: Element): readonly DOMRect[] {
    let rects = boxes.get(element);
    if (rects === undefined) {
      rects = Array.from(Element.prototype.getClientRects.call(element));
      boxes.set(element, rects);
    }
    return rects;
  }

  function intersect(a: PageRect, b: PageRect): PageRect | null {
    const x = Math.max(a.x, b.x);
    const y = Math.max(a.y, b.y);
    const width = Math.min(a.x + a.width, b.x + b.width) - x;
    const height = Math.min(a.y + a.height, b.y + b.height) - y;
    return width > 0 && height > 0 ? { x, y, width, height } : null;
  }

  function readSlotOwners(
    root: ShadowRoot,
  ): ReadonlyMap<Node, HTMLSlotElement> {
    const owners = new Map<Node, HTMLSlotElement>();
    const walker = createDocTreeWalker(document, root, NodeFilter.SHOW_ELEMENT);
    let visited = 0;
    for (
      let node = walker.nextNode();
      node !== null;
      node = walker.nextNode()
    ) {
      withinBudget();
      if (++visited > 20000)
        throw new Error('Composed slot ownership exceeds 20,000 entries.');
      if (!(node instanceof HTMLSlotElement)) continue;
      for (const assigned of node.assignedNodes()) {
        withinBudget();
        if (++visited > 20000)
          throw new Error('Composed slot ownership exceeds 20,000 entries.');
        owners.set(assigned, node);
      }
    }
    return owners;
  }

  function closedSlotFor(
    node: Element | Text,
    parent: HTMLElement,
  ): HTMLSlotElement | null {
    let owners = closedSlotOwners.get(parent);
    if (owners === undefined) {
      const root =
        ofElement(parent, 'shadowRoot') === null
          ? chrome.dom.openOrClosedShadowRoot(parent)
          : null;
      owners = root === null ? null : readSlotOwners(root);
      closedSlotOwners.set(parent, owners);
    }
    return owners?.get(node) ?? null;
  }

  function parentOf(element: Element | Text): Element | null {
    const slot =
      element instanceof Element
        ? ofElement(element, 'assignedSlot')
        : element.assignedSlot;
    if (slot !== null) return slot;
    const parent = ofNode(element, 'parentElement');
    if (parent !== null)
      return parent instanceof HTMLElement
        ? (closedSlotFor(element, parent) ?? parent)
        : parent;
    const root = rootOf(element);
    return root instanceof ShadowRoot ? root.host : null;
  }

  function clipFor(
    element: Element,
    applyOverflow = clipOverflow,
    outerClip = viewport,
  ): PageRect | null {
    let clip: PageRect | null = outerClip;
    if (isTopLayer(element)) return clip;
    let fixed = styleOf(element).position === 'fixed';
    for (
      let parent = parentOf(element);
      parent !== null;
      parent = parentOf(parent)
    ) {
      const style = styleOf(parent);
      if (style.display === 'contents') continue;
      if (
        style.display === 'none' ||
        style.opacity === '0' ||
        style.contentVisibility === 'hidden'
      ) {
        return null;
      }
      if (fixed && establishesFixedContainer(parent, style)) fixed = false;
      if (!fixed) {
        const next = applyOverflow(parent, clip);
        clip = next;
        if (clip === null) return null;
      }
      if (isTopLayer(parent)) break;
      if (style.position === 'fixed') fixed = true;
    }
    return clip;
  }

  function isTopLayer(element: Element): boolean {
    return matchesSelector(element, ':modal, :popover-open, :fullscreen');
  }

  function establishesFixedContainer(
    element: Element,
    style: CSSStyleDeclaration,
  ): boolean {
    return (
      style.transform !== 'none' ||
      style.translate !== 'none' ||
      style.rotate !== 'none' ||
      style.scale !== 'none' ||
      style.perspective !== 'none' ||
      (element !== ofDocument(document, 'documentElement') &&
        (style.filter !== 'none' || style.backdropFilter !== 'none')) ||
      /layout|paint|strict|content/u.test(style.contain) ||
      /transform|translate|rotate|scale|perspective|filter|contain/u.test(
        style.willChange,
      ) ||
      style.contentVisibility === 'auto'
    );
  }

  function clipsOverflow(mode: string): boolean {
    return ['auto', 'scroll', 'hidden', 'clip'].includes(mode);
  }

  function clipOverflow(
    element: Element,
    clip: PageRect,
    overflowBounds: (owner: Element) => PageRect = boundsOf,
  ): PageRect | null {
    const style = styleOf(element);
    const x = clipsOverflow(style.overflowX);
    const y = clipsOverflow(style.overflowY);
    if (!x && !y) return clip;
    // Propagated overflow clips the viewport, already applied by clipFor.
    // Its source element has used overflow: visible, even after scrolling.
    if (element === viewportOverflowOwner()) return clip;
    const box = overflowBounds(element);
    return intersect(clip, {
      x: x ? box.x : clip.x,
      y: y ? box.y : clip.y,
      width: x ? box.width : clip.width,
      height: y ? box.height : clip.height,
    });
  }

  function hitAtPoint(x: number, y: number): Element | null {
    let hit = rootElementFromPoint(document, x, y);
    if (hit !== null && isLiveOverlayHost(hit))
      hit =
        rootElementsFromPoint(document, x, y).find(
          (candidate) => !isLiveOverlayHost(candidate),
        ) ?? null;
    while (hit instanceof HTMLElement) {
      const shadow = chrome.dom.openOrClosedShadowRoot(hit);
      if (shadow === null) break;
      let inner = shadow.elementFromPoint(x, y);
      if (inner !== null && isLiveOverlayHost(inner))
        inner =
          shadow
            .elementsFromPoint(x, y)
            .find((candidate) => !isLiveOverlayHost(candidate)) ?? null;
      if (inner === null || inner === hit) break;
      hit = inner;
    }
    return hit;
  }

  function caretAtPoint(x: number, y: number): CaretPosition | null {
    const overlay = Object.hasOwn(window, 'ventriloLiveOverlay')
      ? window.ventriloLiveOverlay
      : undefined;
    if (
      typeof overlay?.owns !== 'function' ||
      typeof overlay.setHiddenForFind !== 'function'
    )
      return docCaretPositionFromPoint(document, x, y);
    const top = rootElementFromPoint(document, x, y);
    if (top === null || !overlay.owns(top))
      return docCaretPositionFromPoint(document, x, y);
    overlay.setHiddenForFind(true);
    try {
      return docCaretPositionFromPoint(document, x, y);
    } finally {
      overlay.setHiddenForFind(false);
    }
  }

  function interactionTarget(x: number, y: number): Element {
    if (x >= innerWidth || y >= innerHeight)
      throw new Error('The point is outside this frame viewport.');
    const hit = hitAtPoint(x, y);
    if (hit === null) throw new Error('No DOM element at the point.');
    if (matchesSelector(hit, 'frame,object,embed'))
      throw new Error('This embedded surface is unsupported.');
    return hit;
  }

  function containsPoint(rect: PageRect, x: number, y: number): boolean {
    return (
      x >= rect.x &&
      x < rect.x + rect.width &&
      y >= rect.y &&
      y < rect.y + rect.height
    );
  }

  function layerState(element: Element): string {
    const ancestors: (string | number | boolean)[][] = [];
    for (
      let node: Element | null = element;
      node !== null;
      node = parentOf(node)
    ) {
      withinBudget();
      const style = styleOf(node);
      ancestors.push([
        identify(node),
        style.display,
        style.visibility,
        style.opacity,
        style.pointerEvents,
        style.position,
        style.zIndex,
        style.transform,
        style.translate,
        style.rotate,
        style.scale,
        style.perspective,
        style.transformOrigin,
        style.clipPath,
        style.getPropertyValue('clip'),
        style.maskImage,
        style.maskPosition,
        style.maskSize,
        style.maskRepeat,
        style.borderRadius,
        style.overflowX,
        style.overflowY,
        style.isolation,
        style.contain,
        style.contentVisibility,
        style.filter,
        style.backdropFilter,
        style.willChange,
        isTopLayer(node),
      ]);
    }
    return JSON.stringify(ancestors);
  }

  function paintSignature(style: CSSStyleDeclaration): string {
    return `${style.backgroundColor}\0${style.backgroundImage}\0${style.content}`;
  }

  function replacedContentImageUrl(style: CSSStyleDeclaration): string | null {
    const match = /^url\(["']?([^"')]+)["']?\)(?:\s*\/.*)?$/u.exec(
      style.content.trim(),
    );
    return match?.[1] ?? null;
  }

  function hasReplacedContentImage(
    style: CSSStyleDeclaration,
    protocols: readonly string[],
    failClosedOnInvalidUrl: boolean,
  ): boolean {
    const imageUrl = replacedContentImageUrl(style);
    if (imageUrl === null) return false;
    try {
      return protocols.includes(
        new URL(imageUrl, ofNode(document, 'baseURI')).protocol,
      );
    } catch (cause) {
      if (failClosedOnInvalidUrl) return true;
      throw cause;
    }
  }

  function layerAt(
    node: Element,
    clip: PageRect,
    style: CSSStyleDeclaration = styleOf(node),
  ): CapturedLayer {
    return {
      nodeId: identify(node),
      rects: measuredRects(node, clip),
      state: layerState(node),
      paint: paintSignature(style),
    };
  }

  function layerSignature(layers: readonly CapturedLayer[]): string {
    return JSON.stringify(
      layers.map(({ nodeId, rects, state }) => ({ nodeId, rects, state })),
    );
  }

  function livePointLayers(
    x: number,
    y: number,
    includes = (rect: PageRect) => containsPoint(rect, x, y),
  ): {
    readonly layers: readonly CapturedLayer[];
    readonly live: readonly LivePointLayer[];
  } {
    resetMeasurements();
    const layers: CapturedLayer[] = [];
    const live: LivePointLayer[] = [];
    for (const { node, clip, style } of sourceNodes(true)) {
      if (
        clip === null ||
        style.visibility !== 'visible' ||
        style.opacity === '0'
      )
        continue;
      const rects = measuredRects(node, clip);
      if (!rects.some(includes)) continue;
      layers.push({
        nodeId: identify(node),
        rects,
        state: layerState(node),
        paint: paintSignature(style),
      });
      live.push({ node, style, rects });
    }
    return { layers, live };
  }

  function livePointSignature(x: number, y: number): string {
    return layerSignature(livePointLayers(x, y).layers);
  }

  function validatePointLayers(
    capture: DocumentCapture,
    x: number,
    y: number,
    path?: readonly { readonly x: number; readonly y: number }[],
  ): ValidatedPointLayers {
    if (capture.width !== innerWidth || capture.height !== innerHeight)
      throw new StaleSourceReferenceError(
        'The pictured viewport changed. See the page again.',
      );
    // Preserve the captured overlapping layer order, not just membership of the
    // current live hit. Removing a popup must never expose an accepted target.
    // A drag checks the union of layers at its samples in one traversal.
    // Equal ordered identities and full boxes also preserve each sample's stack.
    function includes(rect: PageRect): boolean {
      return (
        containsPoint(rect, x, y) ||
        path?.some((point) => containsPoint(rect, point.x, point.y)) === true
      );
    }
    const capturedAtPoint = capture.layers.filter((layer) =>
      layer.rects.some(includes),
    );
    const { layers: liveLayers, live } = livePointLayers(x, y, includes);
    if (layerSignature(capturedAtPoint) !== layerSignature(liveLayers))
      throw new StaleSourceReferenceError(
        'The pictured layers at this point changed. See the page again.',
      );
    const capturedPaints = new Map<number, string>();
    for (const layer of capturedAtPoint)
      capturedPaints.set(layer.nodeId, layer.paint);
    return { capturedPaints, live };
  }

  function hitBelongsTo(element: Element, x: number, y: number): boolean {
    const hit = hitAtPoint(x, y);
    if (hit === null) return false;
    return containsHit(element, hit);
  }

  function containsHit(element: Element, hit: Element): boolean {
    for (
      let current: Element | null = hit;
      current !== null;
      current = parentOf(current)
    ) {
      if (current === element) return true;
    }
    return false;
  }

  function exposed(element: Element, rect: PageRect): boolean {
    return samplePoints(rect).some(([x, y]) => hitBelongsTo(element, x, y));
  }

  // Points every 8px across the rect, in three rows inset 2px, all hit the
  // element: for paint that must not cover anything drawn over it, down to a
  // small control such as a clear button.
  function fullyExposed(element: Element, rect: PageRect): boolean {
    const insetX = Math.min(2, rect.width / 4);
    const insetY = Math.min(2, rect.height / 4);
    const ys = [
      rect.y + insetY,
      rect.y + rect.height / 2,
      rect.y + rect.height - insetY,
    ];
    const last = rect.x + rect.width - insetX;
    for (let x = rect.x + insetX; ; x = Math.min(x + 8, last)) {
      if (!ys.every((y) => hitBelongsTo(element, x, y))) return false;
      if (x >= last) return true;
    }
  }

  function samplePoints(
    rect: PageRect,
  ): readonly (readonly [number, number])[] {
    const insetX = Math.min(2, rect.width / 4);
    const insetY = Math.min(2, rect.height / 4);
    return [
      [rect.x + rect.width / 2, rect.y + rect.height / 2],
      [rect.x + insetX, rect.y + insetY],
      [rect.x + rect.width - insetX, rect.y + rect.height - insetY],
    ];
  }

  function paintChildren(element: Element): {
    children: Node[];
    textNodes: Text[];
  } {
    const shadow =
      element instanceof HTMLElement
        ? chrome.dom.openOrClosedShadowRoot(element)
        : null;
    const assigned =
      element instanceof HTMLSlotElement ? element.assignedNodes() : [];
    const children =
      assigned.length > 0
        ? assigned
        : Array.from(ofNode(shadow ?? element, 'childNodes'));
    const textNodes = children.filter(
      (child): child is Text =>
        child instanceof Text && child.data.trim() !== '',
    );
    return { children, textNodes };
  }

  function textClipFor(
    element: Element,
    clip: PageRect,
    applyOverflow = clipOverflow,
  ): PageRect | null {
    return styleOf(element).display === 'contents'
      ? clip
      : applyOverflow(element, clip);
  }

  function textFontSize(style: CSSStyleDeclaration): number | null {
    if (
      /material.*(?:icons|symbols)|google symbols|font.?awesome|slack.*icons/iu.test(
        style.fontFamily,
      )
    )
      return null;
    const fontSize = Number.parseFloat(style.fontSize);
    return fontSize > 0 ? fontSize : null;
  }

  function measuredRects(element: Element, clip: PageRect): PageRect[] {
    const result: PageRect[] = [];
    for (const box of boxesOf(element)) {
      const rect = intersect(box, clip);
      if (rect !== null) result.push(rect);
    }
    if (textFontSize(styleOf(element)) === null) return result;
    const textClip = textClipFor(element, clip);
    if (textClip === null) return result;
    for (const child of paintChildren(element).textNodes) {
      withinBudget();
      const range = createDocRange(document);
      range.selectNodeContents(child);
      for (const box of range.getClientRects()) {
        withinBudget();
        const rect = intersect(box, textClip);
        if (rect !== null) result.push(rect);
      }
    }
    return result;
  }

  function valueOf(element: Element): string | null {
    if (isNativeFileInput(element))
      return Array.from(element.files ?? [], (file) => file.name).join(', ');
    if (
      element instanceof HTMLInputElement &&
      ['checkbox', 'radio'].includes(element.type)
    )
      return null;
    if (element instanceof HTMLInputElement && element.type === 'password')
      return '•'.repeat(element.value.length);
    if (
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement
    )
      return element.value;
    if (element instanceof HTMLSelectElement)
      return Array.from(element.selectedOptions, (option) => option.text).join(
        ', ',
      );
    return null;
  }

  function legacyLabelOf(element: Element): string {
    const label =
      attributeOf(element, 'aria-label') ?? attributeOf(element, 'title');
    if (label !== null && label.trim() !== '') return label.trim();
    if (
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement
    ) {
      const labels = Array.from(element.labels ?? [], (entry) =>
        labelText(entry),
      )
        .filter((entry) => entry !== '')
        .join(' ');
      if (labels !== '') return labels;
    }
    if (element instanceof HTMLImageElement) return element.alt;
    if (fieldAncestor(element, fields.omitValueFromLabel)) return '';
    const value = valueOf(element);
    if (value !== null && value !== '') return value.replace(/\s+/gu, ' ');
    return labelText(element);
  }

  function fullLabelOf(element: Element): string {
    const ariaLabel = attributeOf(element, 'aria-label');
    if (ariaLabel !== null && ariaLabel.trim() !== '') return ariaLabel.trim();
    const labelledBy = attributeOf(element, 'aria-labelledby');
    if (labelledBy !== null && labelledBy.trim() !== '') {
      const root = rootOf(element);
      const lookup =
        root instanceof Document || root instanceof ShadowRoot
          ? root
          : document;
      const parts: string[] = [];
      for (const id of labelledBy.trim().split(/\s+/u)) {
        const target = rootElementById(lookup, id);
        if (target === null) continue;
        const text = labelText(target);
        if (text !== '') parts.push(text);
      }
      if (parts.length > 0) return parts.join(' ');
    }
    const title = attributeOf(element, 'title');
    if (title !== null && title.trim() !== '') return title.trim();
    if (
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement
    ) {
      const labels = Array.from(element.labels ?? [], (entry) =>
        labelText(entry),
      )
        .filter((entry) => entry !== '')
        .join(' ');
      if (labels !== '') return labels;
    }
    if (
      (element instanceof HTMLInputElement &&
        !['hidden', 'button', 'submit', 'reset', 'image'].includes(
          element.type,
        )) ||
      element instanceof HTMLTextAreaElement
    ) {
      const placeholder = attributeOf(element, 'placeholder');
      if (placeholder !== null && placeholder.trim() !== '')
        return placeholder.trim();
    }
    if (element instanceof HTMLImageElement) return element.alt;
    if (fieldAncestor(element, fields.omitValueFromLabel)) return '';
    const value = valueOf(element);
    if (value !== null && value !== '') return value.replace(/\s+/gu, ' ');
    return labelText(element);
  }

  function labelText(element: Element): string {
    if (fieldAncestor(element, fields.omitValueFromLabel)) return '';
    const walker = createDocTreeWalker(
      document,
      element,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          withinBudget();
          if (!(node instanceof Element)) return NodeFilter.FILTER_ACCEPT;
          if (isLiveOverlayHost(node)) return NodeFilter.FILTER_REJECT;
          return matchesSelector(node, fields.omitValueFromLabel)
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_SKIP;
        },
      },
    );
    let label = '';
    for (
      let node = walker.nextNode();
      node !== null;
      node = walker.nextNode()
    ) {
      if (!(node instanceof Text)) continue;
      const owner = parentOf(node);
      if (owner !== null && !fieldAncestor(owner, fields.omitValueFromLabel))
        label += node.data;
    }
    return label.replace(/\s+/gu, ' ').trim();
  }

  function labelOf(element: Element): string {
    return fullLabelOf(element).slice(0, 160);
  }

  function optionDisabled(option: HTMLOptionElement): boolean {
    return (
      option.disabled ||
      (option.parentElement instanceof HTMLOptGroupElement &&
        option.parentElement.disabled)
    );
  }

  function fingerprint(element: Element): string {
    return JSON.stringify([
      Array.from(ofElement(element, 'attributes'))
        .filter((attribute) => !['style', 'class'].includes(attribute.name))
        .map((attribute) => [attribute.name, attribute.value]),
      Array.from(ofNode(element, 'childNodes'))
        .filter((child): child is Text => child instanceof Text)
        .map((child) => child.data),
      valueOf(element),
      checkedOf(element),
      isNativeFileInput(element)
        ? Array.from(element.files ?? [], (file) => [
            file.name,
            file.size,
            file.type,
            file.lastModified,
          ])
        : null,
      element instanceof HTMLInputElement
        ? [element.checked, element.indeterminate]
        : null,
      element instanceof HTMLSelectElement
        ? Array.from(element.options, (option) => [
            option.value,
            option.label,
            optionDisabled(option),
            option.selected,
          ])
        : null,
    ]);
  }

  function describe(
    element: Element,
    id: number,
    kind: PageElement['kind'],
    rects: PageRect[],
  ): PageElement {
    return {
      id,
      kind,
      label:
        kind === 'text' &&
        !Array.from(ofNode(element, 'childNodes')).some(
          (child) => child instanceof Text && child.data.trim() !== '',
        )
          ? (
              attributeOf(element, 'aria-label') ??
              attributeOf(element, 'title') ??
              ''
            ).slice(0, 160)
          : labelOf(element),
      rects,
    };
  }

  function checkedOf(element: Element): boolean | 'mixed' | null {
    if (element instanceof HTMLLabelElement && element.control !== null)
      return checkedOf(element.control);
    if (
      element instanceof HTMLInputElement &&
      ['checkbox', 'radio'].includes(element.type)
    )
      return element.indeterminate ? 'mixed' : element.checked;
    const checked = attributeOf(element, 'aria-checked');
    if (checked === 'mixed') return 'mixed';
    return checked === null ? null : checked === 'true';
  }

  function isUnsupportedEmbeddedOwner(element: Element): boolean {
    if (ofElement(element, 'namespaceURI') !== 'http://www.w3.org/1999/xhtml')
      return false;
    const tag = ofElement(element, 'localName');
    return tag === 'object' || tag === 'embed' || tag === 'frame';
  }

  function replacedKind(element: Element): 'frame' | 'image' | 'media' | null {
    if (
      element instanceof HTMLIFrameElement ||
      isUnsupportedEmbeddedOwner(element)
    )
      return 'frame';
    if (element instanceof HTMLImageElement || element instanceof SVGSVGElement)
      return 'image';
    if (['canvas', 'video', 'audio'].includes(ofElement(element, 'localName')))
      return 'media';
    return null;
  }

  function elementKind(
    element: Element,
    style: CSSStyleDeclaration,
  ): PageElement['kind'] | null {
    return (
      replacedKind(element) ?? (isControl(element, style) ? 'control' : null)
    );
  }

  // A media or image node can also be a control, regardless of how we draw it.
  function isControl(element: Element, style: CSSStyleDeclaration): boolean {
    const parent = parentOf(element);
    const tabindex = attributeOf(element, 'tabindex');
    return (
      matchesSelector(
        element,
        'button,input,select,textarea,a[href],summary,[onclick],[contenteditable]:not([contenteditable="false"])',
      ) ||
      [
        'button',
        'link',
        'textbox',
        'checkbox',
        'radio',
        'tab',
        'option',
        'menuitem',
        'switch',
        'combobox',
        'slider',
      ].includes(attributeOf(element, 'role') ?? '') ||
      (tabindex !== null && Number(tabindex) >= 0) ||
      (style.cursor === 'pointer' &&
        parent !== null &&
        styleOf(parent).cursor !== 'pointer')
    );
  }

  function withinBudget(): void {
    if (performance.now() - started > 8000)
      throw new Error(
        'DOM measurement exceeded its 8-second collection deadline.',
      );
  }

  function* sourceNodes(visibleOnly = false): Generator<SourceNode> {
    // The walk is parent-first. Reuse the composed parent's clip during this
    // synchronous pass only. Fixed and top-layer boxes have different ancestry.
    const clips = new WeakMap<Element, PageRect | null>();
    const visited = new Set<Node>();
    const pending: Node[] = [
      ...queryRootAll(document, ':modal, :popover-open, :fullscreen'),
      ofDocument(document, 'documentElement'),
    ];
    function enqueue(children: Node[]): void {
      for (let index = children.length - 1; index >= 0; index--) {
        const child = children[index];
        if (child instanceof Element) pending.push(child);
      }
    }
    while (pending.length > 0) {
      withinBudget();
      const node = pending.pop();
      if (!(node instanceof Element) || visited.has(node)) continue;
      visited.add(node);
      if (isLiveOverlayHost(node)) continue;
      if (
        [
          'head',
          'script',
          'style',
          'link',
          'meta',
          'base',
          'noscript',
          'template',
        ].includes(ofElement(node, 'localName'))
      )
        continue;
      const style = styleOf(node);
      if (style.display === 'none' || style.contentVisibility === 'hidden')
        continue;
      if (style.opacity === '0' && style.display !== 'contents') {
        yield {
          node,
          style,
          clip: isNativeFileInput(node) ? clipFor(node) : null,
          kind: isNativeFileInput(node) ? 'control' : null,
          textNodes: [],
        };
        continue;
      }
      const { children, textNodes } = paintChildren(node);
      // Descendants can escape an offscreen ancestor. Keep walking them,
      // and check direct text overflow separately before skipping its owner.
      if (
        visibleOnly &&
        intersect(boundsOf(node), viewport) === null &&
        !textNodes.some((child) => {
          const range = createDocRange(document);
          range.selectNodeContents(child);
          return intersect(range.getBoundingClientRect(), viewport) !== null;
        })
      ) {
        if (replacedKind(node) === null && valueOf(node) === null)
          enqueue(children);
        continue;
      }
      const parent = parentOf(node);
      const inherited = parent === null ? undefined : clips.get(parent);
      let clip: PageRect | null;
      if (
        parent === null ||
        inherited === undefined ||
        style.position === 'fixed' ||
        isTopLayer(node)
      )
        clip = clipFor(node);
      else if (inherited === null || styleOf(parent).display === 'contents')
        clip = inherited;
      else clip = clipOverflow(parent, inherited);
      clips.set(node, clip);
      const kind = elementKind(node, style);
      yield { node, style, clip, kind, textNodes };
      if (
        kind === 'frame' ||
        kind === 'image' ||
        kind === 'media' ||
        valueOf(node) !== null
      )
        continue;
      enqueue(children);
    }
  }

  function sampleView(
    sources: Iterable<SourceNode> = sourceNodes(true),
  ): string {
    const parts: unknown[] = [
      innerWidth,
      innerHeight,
      scrollX,
      scrollY,
      ofDocument(document, 'fonts').status,
      ofDocument(document, 'readyState'),
    ];
    for (const { node, style, clip, textNodes } of sources) {
      if (clip === null || style.visibility !== 'visible') continue;
      const rects = measuredRects(node, clip);
      if (rects.length === 0) continue;
      parts.push(identify(node), ofElement(node, 'localName'), rects.length);
      for (const rect of rects)
        parts.push(rect.x, rect.y, rect.width, rect.height);
      parts.push(textNodes.length);
      for (const text of textNodes) parts.push(text.data);
      let media: unknown = null;
      if (node instanceof HTMLImageElement) {
        media = [
          node.currentSrc,
          node.complete,
          node.naturalWidth,
          node.naturalHeight,
        ];
      } else if (node instanceof HTMLCanvasElement) {
        media = [node.width, node.height];
      } else if (node instanceof SVGSVGElement) {
        media = node.outerHTML;
      }
      parts.push(
        valueOf(node),
        checkedOf(node),
        attributeOf(node, 'aria-label'),
        attributeOf(node, 'aria-busy'),
        ofElement(node, 'scrollLeft'),
        ofElement(node, 'scrollTop'),
        style.opacity,
        style.transform,
        style.color,
        style.backgroundColor,
        style.borderRadius,
        style.appearance,
        style.fontFamily,
        style.fontSize,
        style.fontWeight,
        media,
      );
    }
    return JSON.stringify(parts);
  }

  function currentObservation(captureId: string): CaptureObservation {
    requireCurrentCaptureBuild();
    const observation = owned('ventriloCaptureObservation');
    if (observation?.id !== captureId)
      throw new Error(
        'The capture observation is missing or belongs to another capture.',
      );
    if (Date.now() >= observation.untilMs) {
      observation.dispose('expired');
      throw new Error('The capture observation expired.');
    }
    return observation;
  }

  function snapshotFrameOwners(): {
    owners: ReadonlyMap<HTMLIFrameElement, Window>;
    shadows: readonly ShadowRoot[];
    unsupportedOwners: number;
  } {
    const pending: (Document | ShadowRoot)[] = [document];
    const owners = new Map<HTMLIFrameElement, Window>();
    const shadows: ShadowRoot[] = [];
    let unsupportedOwners = 0;
    let visited = 0;
    while (pending.length > 0) {
      const root = pending.pop();
      if (root === undefined) throw new Error('Frame discovery lost its root.');
      for (const element of queryRootAll(root, '*')) {
        withinBudget();
        if (isLiveOverlayHost(element)) continue;
        if (++visited > 20000)
          throw new Error('Frame ownership exceeds 20,000 source nodes.');
        if (
          element instanceof HTMLIFrameElement &&
          element.contentWindow !== null
        )
          owners.set(element, element.contentWindow);
        else if (isUnsupportedEmbeddedOwner(element)) unsupportedOwners += 1;
        const shadow =
          element instanceof HTMLElement
            ? chrome.dom.openOrClosedShadowRoot(element)
            : null;
        if (shadow !== null) {
          pending.push(shadow);
          shadows.push(shadow);
        }
      }
    }
    return { owners, shadows, unsupportedOwners };
  }

  function bindFrameOwners(
    captureId: string,
    selected: ReadonlyMap<number, HTMLIFrameElement | null> | null,
  ): FrameBinding {
    const snapshot = snapshotFrameOwners();
    const references =
      selected ??
      new Map(
        [...snapshot.owners.keys()].map((owner, index) => [index + 1, owner]),
      );
    const ready = Promise.withResolvers<undefined>();
    const seenNonces = new Map<string, HTMLIFrameElement | 'poisoned'>();
    let unsubscribeBridge: (() => void) | null = null;
    const binding: FrameBinding = {
      owners: snapshot.owners,
      shadows: snapshot.shadows,
      references,
      identities: new Map(),
      unavailable: new Map(),
      ready: ready.promise,
      stopListening: () => {
        unsubscribeBridge?.();
        unsubscribeBridge = null;
        EventTarget.prototype.removeEventListener.call(
          window,
          'message',
          onMessage,
          true,
        );
      },
    };
    const ownExtensionId =
      typeof chrome !== 'undefined' && typeof chrome.runtime.id === 'string'
        ? chrome.runtime.id
        : '';
    const handledEvents = new WeakSet<Event>();
    function invalidateOwner(owner: HTMLIFrameElement, reason: string): void {
      const previousNonce = binding.identities.get(owner);
      if (previousNonce !== undefined)
        seenNonces.set(previousNonce, 'poisoned');
      binding.identities.delete(owner);
      if (!binding.unavailable.has(owner))
        binding.unavailable.set(owner, reason);
    }
    function recordIdentity(source: unknown, nonce: string): void {
      const owner = [...binding.owners].find(
        ([, child]) => child === source,
      )?.[0];
      const prior = seenNonces.get(nonce);
      const duplicateReason = 'Frame identity publication was duplicated.';
      if (owner === undefined) {
        // Poison any nonce arriving from an unowned source (<object>/<embed>/
        // <frame>/unrelated frame) so it can never be replayed onto an iframe.
        seenNonces.set(nonce, 'poisoned');
        if (prior !== undefined && prior !== 'poisoned') {
          invalidateOwner(prior, duplicateReason);
          complete();
        }
        return;
      }
      if (
        prior !== undefined ||
        binding.identities.has(owner) ||
        binding.unavailable.has(owner)
      ) {
        seenNonces.set(nonce, 'poisoned');
        invalidateOwner(owner, duplicateReason);
        if (prior !== undefined && prior !== 'poisoned')
          invalidateOwner(prior, duplicateReason);
      } else {
        seenNonces.set(nonce, owner);
        binding.identities.set(owner, nonce);
      }
      complete();
    }
    function onMessage(event: Event): void {
      if (handledEvents.has(event)) return;
      const data: unknown = Reflect.get(event, 'data');
      if (
        !event.isTrusted ||
        typeof data !== 'object' ||
        data === null ||
        !('type' in data) ||
        data.type !== 'ventrilo-frame-identity'
      )
        return;
      const messageExtensionId =
        'extensionId' in data && typeof data.extensionId === 'string'
          ? data.extensionId
          : null;
      if (
        ownExtensionId !== '' &&
        messageExtensionId !== null &&
        messageExtensionId !== ownExtensionId
      )
        return;
      event.stopImmediatePropagation();
      handledEvents.add(event);
      if (ownExtensionId !== '' && messageExtensionId !== ownExtensionId)
        return;
      if (
        !('captureId' in data) ||
        data.captureId !== captureId ||
        !('nonce' in data) ||
        typeof data.nonce !== 'string' ||
        !/^[0-9a-f-]{36}$/u.test(data.nonce)
      )
        return;
      recordIdentity(Reflect.get(event, 'source'), data.nonce);
    }
    function complete(): void {
      if (
        [...references.values()].every(
          (owner) =>
            owner === null ||
            !owner.isConnected ||
            binding.identities.has(owner) ||
            binding.unavailable.has(owner),
        )
      )
        ready.resolve(undefined);
    }
    for (const owner of references.values()) {
      if (
        owner === null ||
        !owner.isConnected ||
        owner.hasAttribute('srcdoc') ||
        owner.src === ''
      )
        continue;
      let source: URL;
      try {
        source = new URL(owner.src);
      } catch (cause) {
        binding.unavailable.set(
          owner,
          `The frame source URL is invalid: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
        continue;
      }
      if (
        source.protocol === 'chrome-extension:' &&
        source.hostname !== chrome.runtime.id
      )
        binding.unavailable.set(
          owner,
          `Chrome protects extension ${source.hostname} from script injection.`,
        );
    }
    const bridge = Object.hasOwn(window, 'ventriloFrameIdentityBridge')
      ? window.ventriloFrameIdentityBridge
      : undefined;
    if (typeof bridge?.subscribe === 'function') {
      unsubscribeBridge = bridge.subscribe((message) => {
        if (message.event !== undefined) {
          if (handledEvents.has(message.event)) return;
          handledEvents.add(message.event);
        }
        if (
          message.captureId === captureId &&
          /^[0-9a-f-]{36}$/u.test(message.nonce)
        )
          recordIdentity(message.source, message.nonce);
      });
    }
    // Keep a fallback capture listener for pre-update or document.open() tabs
    // whose document_start interceptor listener is absent or was cleared.
    EventTarget.prototype.addEventListener.call(
      window,
      'message',
      onMessage,
      true,
    );
    complete();
    return binding;
  }

  function bindFrames(captureId: string): void {
    const observation = currentObservation(captureId);
    if (observation.frameBinding !== null)
      throw new Error('Frame identities are already being observed.');
    const captured = owned('ventriloMeasuredPage');
    if (captured?.id !== captureId)
      throw new Error('Frame binding requires the same retained capture.');
    const references = new Map<number, HTMLIFrameElement | null>();
    for (const id of captured.frames) {
      const owner = captured.nodes.get(id)?.node;
      references.set(id, owner instanceof HTMLIFrameElement ? owner : null);
    }
    observation.frameBinding = bindFrameOwners(captureId, references);
  }

  function describeFrameOwners(
    binding: FrameBinding,
  ): Extract<PageResult, { type: 'observation-ended' }>['frameOwners'] {
    const owners: Extract<
      PageResult,
      { type: 'observation-ended' }
    >['frameOwners'] = [];
    for (const [id, owner] of binding.references) {
      let reason = 'The frame owner changed during observation.';
      if (
        owner !== null &&
        owner.isConnected &&
        owner.contentWindow === binding.owners.get(owner)
      ) {
        const unavailable = binding.unavailable.get(owner);
        const nonce = binding.identities.get(owner);
        if (unavailable === undefined && nonce !== undefined) {
          owners.push({ status: 'available', elementId: id, nonce });
          continue;
        }
        reason =
          unavailable ?? 'Frame identity was not received within one second.';
      }
      owners.push({ status: 'unavailable', elementId: id, reason });
    }
    return owners;
  }

  function currentFind(findId: string): FindSession {
    requireCurrentCaptureBuild();
    const session = owned('ventriloFindSession');
    if (session?.id !== findId || Date.now() >= session.untilMs)
      throw new StaleSourceReferenceError(
        'The find session expired or its document changed.',
      );
    return session;
  }

  function beginFind(findId: string, untilMs: number): void {
    if (owned('ventriloFindSession') !== undefined)
      throw new Error('A find session is already in progress.');
    if (
      !Number.isFinite(untilMs) ||
      untilMs <= Date.now() ||
      untilMs > Date.now() + 15000
    )
      throw new Error(
        'Find requires a current, non-renewable 15-second budget.',
      );
    const publicationId = pageId();
    const binding = bindFrameOwners(publicationId, null);
    const interrupted = Promise.withResolvers<undefined>();
    const onPageHide = (event: PageTransitionEvent): void => {
      if (event.isTrusted) session.dispose();
    };
    const timer = window.setTimeout(
      () => {
        session.dispose();
      },
      Math.max(1, untilMs - Date.now()),
    );
    const session: FindSession = {
      id: findId,
      publicationId,
      untilMs,
      binding,
      interrupted: interrupted.promise,
      result: null,
      dispose: () => {
        window.clearTimeout(timer);
        window.removeEventListener('pagehide', onPageHide, true);
        binding.stopListening();
        if (owned('ventriloFindSession') === session)
          delete window.ventriloFindSession;
        interrupted.resolve(undefined);
      },
    };
    window.ventriloFindSession = session;
    window.addEventListener('pagehide', onPageHide, true);
  }

  function findRange(session: FindSession, selection: Selection): Range | null {
    const ranges = selection.getComposedRanges({
      shadowRoots: [...session.binding.shadows],
    });
    const selected = ranges[0];
    if (
      ranges.length !== 1 ||
      selected === undefined ||
      rootOf(selected.startContainer) !== rootOf(selected.endContainer)
    )
      return null;
    const range = createDocRange(document);
    range.setStart(selected.startContainer, selected.startOffset);
    range.setEnd(selected.endContainer, selected.endOffset);
    return range;
  }

  function findOwnerVisible(owner: Element): boolean {
    let boxed = owner;
    while (styleOf(boxed).display === 'contents') {
      const parent = parentOf(boxed);
      if (parent === null) return false;
      boxed = parent;
    }
    return (
      styleOf(owner).visibility === 'visible' &&
      styleOf(boxed).contentVisibility !== 'hidden' &&
      Element.prototype.checkVisibility.call(boxed, {
        contentVisibilityAuto: true,
        visibilityProperty: true,
        opacityProperty: true,
      })
    );
  }

  interface FindRangeFragment {
    readonly owner: Element;
    readonly range: Range;
    readonly rects: DOMRect[];
  }

  function findRangeFragments(range: Range): FindRangeFragment[] | null {
    const fragments: FindRangeFragment[] = [];
    const walker = createDocTreeWalker(
      document,
      range.commonAncestorContainer,
      NodeFilter.SHOW_ALL,
    );
    let visited = 0;
    let rectCount = 0;
    for (
      let node: Node | null = walker.currentNode;
      node !== null;
      node = walker.nextNode()
    ) {
      withinBudget();
      if (++visited > 20000) return null;
      if (!(node instanceof Text) || !range.intersectsNode(node)) continue;
      const owner = parentOf(node);
      if (owner === null) return null;
      const fragment = createDocRange(document);
      fragment.selectNodeContents(node);
      if (node === range.startContainer)
        fragment.setStart(node, range.startOffset);
      if (node === range.endContainer) fragment.setEnd(node, range.endOffset);
      if (fragment.collapsed) continue;
      const rects = [...fragment.getClientRects()];
      rectCount += rects.length;
      if (rectCount > 64) return null;
      fragments.push({ owner, range: fragment, rects });
    }
    return fragments;
  }

  function sameFindRange(left: Range | null, right: Range): boolean {
    return (
      left !== null &&
      left.startContainer === right.startContainer &&
      left.startOffset === right.startOffset &&
      left.endContainer === right.endContainer &&
      left.endOffset === right.endOffset
    );
  }

  function sameFindMatch(
    left: NativeFindMatch,
    right: NativeFindMatch,
  ): boolean {
    if (left.kind === 'range')
      return right.kind === 'range' && sameFindRange(left.range, right.range);
    return (
      right.kind === 'control' &&
      left.element === right.element &&
      left.start === right.start &&
      left.end === right.end
    );
  }

  function inspectFind(
    session: FindSession,
  ): Extract<PageResult, { type: 'find-match' }> {
    if (currentFind(session.id) !== session)
      throw new StaleSourceReferenceError('The find session owner changed.');
    const result = session.result;
    if (result === null)
      throw new Error('The native matcher has not run in this document.');
    const unavailable: Extract<PageResult, { type: 'find-match' }> = {
      type: 'find-match',
      found: result.found,
      boundsKnown: false,
      visible: false,
      inView: false,
      rects: [],
      revealError: result.revealError,
      coverageError: result.coverageError,
    };
    const match = result.match;
    if (match === null) return unavailable;
    const selection = getSelection();
    if (selection === null) return unavailable;
    let fragments: { owner: Element; rects: DOMRect[] }[] | null;
    if (match.kind === 'control') {
      const element = match.element;
      if (
        !element.isConnected ||
        !hasEditorFocus(element) ||
        element.value !== match.value ||
        element.selectionStart !== match.start ||
        element.selectionEnd !== match.end ||
        selection.toString() !== match.value.slice(match.start, match.end)
      )
        return unavailable;
      fragments = [
        { owner: element, rects: [element.getBoundingClientRect()] },
      ];
    } else {
      const range = match.range;
      const current = findRange(session, selection);
      if (
        !ofNode(range.startContainer, 'isConnected') ||
        !ofNode(range.endContainer, 'isConnected') ||
        range.toString() !== match.text ||
        !sameFindRange(current, range)
      )
        return unavailable;
      fragments = findRangeFragments(range);
    }
    if (fragments === null) return unavailable;
    if (
      fragments.some(
        ({ owner }) =>
          fieldAncestor(owner, fields.sensitive) || isInsideLiveOverlay(owner),
      )
    )
      return { ...unavailable, found: false };
    const rects = fragments.flatMap((fragment) => fragment.rects);
    const positive = rects.filter((rect) => rect.width > 0 && rect.height > 0);
    if (
      positive.length === 0 ||
      rects.some(
        (rect) =>
          ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite),
      )
    )
      return unavailable;
    let visible = false;
    let unknownGeometry = false;
    const clipped: PageRect[] = [];
    for (const fragment of fragments) {
      const { owner } = fragment;
      if (
        !fragment.rects.some((rect) => rect.width > 0 && rect.height > 0) ||
        !findOwnerVisible(owner)
      )
        continue;
      visible = true;
      if (match.kind === 'range' && !hasKnownFindGeometry(owner)) {
        unknownGeometry = true;
        continue;
      }
      const ancestorClip =
        match.kind === 'range' ? findClipFor(owner) : clipFor(owner);
      const clip =
        ancestorClip !== null && match.kind === 'range'
          ? textClipFor(owner, ancestorClip, clipFindOverflow)
          : ancestorClip;
      if (clip === null) continue;
      for (const rect of fragment.rects) {
        const exposed = intersect(rect, clip);
        if (exposed !== null) clipped.push(exposed);
      }
    }
    if (clipped.length === 0 && unknownGeometry)
      return { ...unavailable, visible };
    return {
      ...unavailable,
      boundsKnown: true,
      visible,
      inView: visible && clipped.length > 0,
      rects: clipped,
    };
  }

  function isInsideLiveOverlay(node: Node): boolean {
    let current: Node = node;
    for (;;) {
      if (current instanceof Element && isLiveOverlayHost(current)) return true;
      const root = rootOf(current);
      if (!(root instanceof ShadowRoot)) return false;
      current = root.host;
    }
  }

  function isLiveOverlaySelection(selection: Selection): boolean {
    const overlay = Object.hasOwn(window, 'ventriloLiveOverlay')
      ? window.ventriloLiveOverlay
      : undefined;
    return (
      typeof overlay?.containsSelection === 'function' &&
      overlay.containsSelection(selection)
    );
  }

  function setLiveOverlayHiddenForFind(hidden: boolean): void {
    const overlay = Object.hasOwn(window, 'ventriloLiveOverlay')
      ? window.ventriloLiveOverlay
      : undefined;
    if (typeof overlay?.setHiddenForFind === 'function')
      overlay.setHiddenForFind(hidden);
  }

  function nativeFindMatch(session: FindSession): NativeFindMatch | null {
    const selection = getSelection();
    if (selection === null || isLiveOverlaySelection(selection)) return null;
    const range = findRange(session, selection);
    let active = ofDocument(document, 'activeElement');
    if (active !== null && isLiveOverlayHost(active)) active = null;
    while (active instanceof HTMLElement) {
      const next = chrome.dom.openOrClosedShadowRoot(active)?.activeElement;
      if (next === null || next === undefined) break;
      active = next;
    }
    if (
      (active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement) &&
      active.selectionStart !== null &&
      active.selectionEnd !== null &&
      active.selectionEnd > active.selectionStart &&
      (range === null || range.toString() === '') &&
      selection.toString() ===
        active.value.slice(active.selectionStart, active.selectionEnd)
    )
      return {
        kind: 'control',
        element: active,
        value: active.value,
        start: active.selectionStart,
        end: active.selectionEnd,
      };
    if (range !== null && !range.collapsed && range.toString() !== '')
      return { kind: 'range', range, text: range.toString() };
    return null;
  }

  function findCheckpoint(
    session: FindSession,
  ): (keepMatch: boolean, matchOwners?: readonly Element[]) => void {
    const initialFocus = focusedElement();
    const selection = getSelection();
    const anchor = selection?.anchorNode ?? null;
    const focus = selection?.focusNode ?? null;
    const anchorOffset = selection?.anchorOffset ?? 0;
    const focusOffset = selection?.focusOffset ?? 0;
    const fieldSelection =
      initialFocus !== null && isTextControl(initialFocus)
        ? {
            element: initialFocus,
            start: initialFocus.selectionStart,
            end: initialFocus.selectionEnd,
            direction: initialFocus.selectionDirection,
          }
        : null;
    const positions: { node: Element; left: number; top: number }[] = [];
    for (const root of [document, ...session.binding.shadows]) {
      for (const node of queryRootAll(root, '*')) {
        withinBudget();
        if (isLiveOverlayHost(node)) continue;
        const scrollLeft = ofElement(node, 'scrollLeft');
        const scrollTop = ofElement(node, 'scrollTop');
        if (
          node !== ofDocument(document, 'scrollingElement') &&
          scrollLeft === 0 &&
          scrollTop === 0 &&
          ofElement(node, 'scrollWidth') <= ofElement(node, 'clientWidth') &&
          ofElement(node, 'scrollHeight') <= ofElement(node, 'clientHeight')
        )
          continue;
        if (positions.length >= 1024)
          throw new Error('Native Find exceeds the scroll restoration budget.');
        positions.push({ node, left: scrollLeft, top: scrollTop });
      }
    }
    return (keepMatch, matchOwners = []) => {
      if (!keepMatch) {
        const active = focusedElement();
        const focusChanged = active !== initialFocus;
        if (
          focusChanged &&
          (initialFocus instanceof HTMLElement ||
            initialFocus instanceof SVGElement) &&
          initialFocus !== ofDocument(document, 'body') &&
          ofNode(initialFocus, 'isConnected')
        )
          focusElement(initialFocus);
        else if (focusChanged && active instanceof HTMLElement) {
          HTMLElement.prototype.blur.call(active);
          resolveStyle();
        } else if (focusChanged && active instanceof SVGElement) {
          active.blur();
          resolveStyle();
        }
        if (
          anchor !== null &&
          focus !== null &&
          ofNode(anchor, 'isConnected') &&
          ofNode(focus, 'isConnected')
        )
          selection?.setBaseAndExtent(anchor, anchorOffset, focus, focusOffset);
        else selection?.removeAllRanges();
        if (
          fieldSelection?.element.isConnected &&
          fieldSelection.start !== null &&
          fieldSelection.end !== null
        )
          fieldSelection.element.setSelectionRange(
            fieldSelection.start,
            fieldSelection.end,
            fieldSelection.direction ?? undefined,
          );
      }
      const matchAncestors = new Set<Element>();
      for (const owner of matchOwners)
        for (const node of findScrollPath(owner)) {
          if (matchAncestors.has(node)) break;
          matchAncestors.add(node);
        }
      for (const { node, left, top } of positions)
        if (
          ofNode(node, 'isConnected') &&
          (ofElement(node, 'scrollLeft') !== left ||
            ofElement(node, 'scrollTop') !== top ||
            // A native smooth reveal may still be pending at the old offset.
            (matchAncestors.has(node) &&
              styleOf(
                node === ofDocument(document, 'scrollingElement')
                  ? ofDocument(document, 'documentElement')
                  : node,
              ).scrollBehavior === 'smooth'))
        )
          Element.prototype.scrollTo.call<Element, [ScrollToOptions], unknown>(
            node,
            { left, top, behavior: 'instant' },
          );
    };
  }

  function hasFindBox(element: Element, style = styleOf(element)): boolean {
    // Non-replaced inline elements do not have client overflow boxes.
    return (
      style.display !== 'contents' &&
      (style.display !== 'inline' ||
        ofElement(element, 'clientWidth') > 0 ||
        ofElement(element, 'clientHeight') > 0)
    );
  }

  function* findScrollPath(owner: Element): Generator<Element> {
    let fixed = false;
    for (
      let node: Element | null = owner;
      node !== null;
      node = parentOf(node)
    ) {
      withinBudget();
      const style = styleOf(node);
      if (!hasFindBox(node, style)) continue;
      if (fixed && establishesFixedContainer(node, style)) fixed = false;
      if (!fixed) yield node;
      if (isTopLayer(node)) return;
      if (style.position === 'fixed') fixed = true;
    }
  }

  function changesScrollAxes(style: CSSStyleDeclaration): boolean {
    if (
      (style.rotate !== 'none' && style.rotate !== '0deg') ||
      (style.scale !== 'none' && style.scale !== '1') ||
      style.perspective !== 'none'
    )
      return true;
    if (style.transform === 'none') return false;
    const matrix = new DOMMatrixReadOnly(style.transform);
    return !(
      matrix.isIdentity ||
      (matrix.is2D &&
        matrix.a === 1 &&
        matrix.b === 0 &&
        matrix.c === 0 &&
        matrix.d === 1)
    );
  }

  function hasKnownFindGeometry(owner: Element): boolean {
    const viewportOwner = viewportOverflowOwner();
    let clippingBox = false;
    for (const node of findScrollPath(owner)) {
      const style = styleOf(node);
      if (
        node !== viewportOwner &&
        node !== ofDocument(document, 'scrollingElement')
      )
        clippingBox ||=
          clipsOverflow(style.overflowX) || clipsOverflow(style.overflowY);
      // Range rectangles already include the text's own transform. A
      // transform only prevents us from measuring an affected overflow box.
      if (clippingBox && changesScrollAxes(style)) return false;
    }
    return true;
  }

  function clientBox(
    element: Element,
    zoom = ofElement(element, 'currentCSSZoom'),
  ): PageRect {
    const root = element === ofDocument(document, 'scrollingElement');
    const bounds = Element.prototype.getBoundingClientRect.call(element);
    return {
      x: root ? 0 : bounds.x + ofElement(element, 'clientLeft') * zoom,
      y: root ? 0 : bounds.y + ofElement(element, 'clientTop') * zoom,
      width: ofElement(element, 'clientWidth') * zoom,
      height: ofElement(element, 'clientHeight') * zoom,
    };
  }

  function clipFindOverflow(element: Element, clip: PageRect): PageRect | null {
    return hasFindBox(element) ? clipOverflow(element, clip, clientBox) : clip;
  }

  function findClipFor(element: Element): PageRect | null {
    const root = ofDocument(document, 'scrollingElement');
    return clipFor(
      element,
      clipFindOverflow,
      root === null ? viewport : clientBox(root, 1),
    );
  }

  function nearestScrollDelta(start: number, end: number): number {
    if (start > 0 && end > 0) return Math.min(start, end);
    if (start < 0 && end < 0) return Math.max(start, end);
    return 0;
  }

  function revealFindRange(session: FindSession, range: Range): void {
    const fragment = findRangeFragments(range)?.find(
      ({ owner, rects }) =>
        findOwnerVisible(owner) &&
        hasKnownFindGeometry(owner) &&
        rects.some(({ width, height }) => width > 0 && height > 0),
    );
    if (fragment === undefined) return;
    const root = ofDocument(document, 'scrollingElement');
    for (const scroller of findScrollPath(fragment.owner)) {
      withinBudget();
      const { x, y } = scrollAxes(scroller, 'programmatic');
      if (!x && !y) continue;
      // Re-measure the same text fragment after each inner scroll.
      const rect = [...fragment.range.getClientRects()].find(
        ({ width, height }) => width > 0 && height > 0,
      );
      if (rect === undefined) return;
      const zoom =
        scroller === root ? 1 : ofElement(scroller, 'currentCSSZoom');
      const clip = findClipFor(scroller);
      if (clip === null) continue;
      const box = intersect(clip, clientBox(scroller, zoom));
      if (box === null) continue;
      const deltaX = x
        ? nearestScrollDelta(
            rect.left - box.x,
            rect.right - box.x - box.width,
          ) / zoom
        : 0;
      const deltaY = y
        ? nearestScrollDelta(
            rect.top - box.y,
            rect.bottom - box.y - box.height,
          ) / zoom
        : 0;
      if (deltaX === 0 && deltaY === 0) continue;
      if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY))
        throw new Error('Text reveal exceeded finite scroll geometry.');
      currentFind(session.id);
      Element.prototype.scrollBy.call<Element, [ScrollToOptions], unknown>(
        scroller,
        { left: deltaX, top: deltaY, behavior: 'instant' },
      );
    }
  }

  async function revealFindOwner(
    session: FindSession,
    owner: Element,
  ): Promise<void> {
    const scroll: unknown = Reflect.get(Element.prototype, 'scrollIntoView');
    if (typeof scroll !== 'function')
      throw new Error('Native text reveal is unavailable.');
    const completion: unknown = Reflect.apply(scroll, owner, [
      { behavior: 'instant', block: 'nearest', inline: 'nearest' },
    ]);
    if (completion instanceof Promise)
      await Promise.race([completion, session.interrupted]);
    currentFind(session.id);
  }

  async function revealFindMatch(
    session: FindSession,
    match: NativeFindMatch,
  ): Promise<void> {
    const observed = inspectFind(session);
    if (!observed.visible) return;
    if (match.kind === 'control') {
      await revealFindOwner(session, match.element);
      return;
    }
    if (observed.inView && window.parent === window) return;
    const origin = match.range.startContainer;
    let owner =
      origin instanceof Element ? origin : ofNode(origin, 'parentElement');
    if (owner === null && origin instanceof Text) owner = parentOf(origin);
    if (owner === null) return;
    const clip = observed.boundsKnown ? findClipFor(owner) : null;
    // Keep native owner reveal for frames and when exact range geometry is unavailable.
    if (
      window.parent !== window ||
      clip === null ||
      intersect(boundsOf(owner), clip) === null
    ) {
      await revealFindOwner(session, owner);
      await settleStyle();
      resetMeasurements();
      const revealed = inspectFind(session);
      if (!revealed.boundsKnown || !revealed.visible || revealed.inView) return;
    }
    revealFindRange(session, match.range);
  }

  async function findTextInDocument(
    findId: string,
    query: string,
  ): Promise<Extract<PageResult, { type: 'find-match' }>> {
    const session = currentFind(findId);
    requireObservableDocument();
    if (query.length === 0 || query.length > 1000)
      throw new Error('Find text must contain 1–1000 UTF-16 units.');
    const nativeFind: unknown = Reflect.get(window, 'find');
    if (typeof nativeFind !== 'function')
      throw new Error('Native window.find is unavailable.');
    const restore = findCheckpoint(session);
    inputState.invoked = true;
    discardCapture();
    let firstPrivate: NativeFindMatch | null = null;
    let observableMatch: NativeFindMatch | null = null;
    let coverageError: string | null = null;
    setLiveOverlayHiddenForFind(true);
    try {
      for (let attempt = 0; attempt < 128; attempt++) {
        withinBudget();
        currentFind(findId);
        const found: unknown = Reflect.apply(nativeFind, window, [
          query,
          false,
          false,
          true,
          false,
          false,
          false,
        ]);
        if (typeof found !== 'boolean')
          throw new Error('Native window.find did not return a boolean.');
        if (!found) {
          coverageError = null;
          break;
        }
        const match = nativeFindMatch(session);
        if (match === null) {
          coverageError =
            'The native search could not verify part of the document.';
          break;
        }
        const owners =
          match.kind === 'control'
            ? [match.element]
            : findRangeFragments(match.range)?.map(({ owner }) => owner);
        if (owners === undefined || owners.length === 0) {
          coverageError =
            'The native search could not verify part of the document.';
          break;
        }
        if (!owners.some((owner) => fieldAncestor(owner, fields.sensitive))) {
          observableMatch = match;
          coverageError = null;
          break;
        }
        // Keep the search cursor, but undo this private match's reveal before
        // the next native find can scroll to an observable match.
        restore(true, owners);
        if (firstPrivate !== null && sameFindMatch(firstPrivate, match)) {
          coverageError = null;
          break;
        }
        firstPrivate ??= match;
        coverageError =
          'The native search reached its per-document match limit.';
      }
    } finally {
      setLiveOverlayHiddenForFind(false);
      if (observableMatch === null) restore(false);
    }
    // Keep the text window stable while scrolling. Only a new Find moves it.
    if (observableMatch?.kind === 'range')
      window.ventriloTextAnchor = {
        node: new WeakRef(observableMatch.range.startContainer),
        offset: observableMatch.range.startOffset,
      };
    else delete window.ventriloTextAnchor;
    session.result = {
      found: observableMatch !== null,
      match: observableMatch,
      revealError: null,
      coverageError,
    };
    if (observableMatch !== null) {
      try {
        await revealFindMatch(session, observableMatch);
      } catch (cause) {
        session.result = {
          ...session.result,
          revealError: cause instanceof Error ? cause.message : String(cause),
        };
      }
    }
    await settleStyle();
    resetMeasurements();
    return inspectFind(session);
  }

  function beginObservation(captureId: string, untilMs: number): void {
    const remaining = untilMs - Date.now();
    if (!Number.isFinite(untilMs) || remaining <= 0 || remaining > 15_000)
      throw new Error('The capture observation has no valid remaining budget.');
    if (owned('ventriloCaptureObservation') !== undefined)
      throw new Error('A capture observation is already in progress.');
    discardCapture();
    const interrupted = Promise.withResolvers<undefined>();
    const onPageHide = (event: PageTransitionEvent): void => {
      if (event.isTrusted) observation.dispose('page-hidden');
    };
    const observation: CaptureObservation = {
      id: captureId,
      untilMs,
      interrupted: interrupted.promise,
      lifecycle: 'active',
      timeout: undefined,
      watchdog: undefined,
      dispose: (reason) => {
        if (observation.lifecycle !== 'active') return;
        observation.lifecycle = reason;
        window.clearTimeout(observation.timeout);
        window.clearTimeout(observation.watchdog);
        window.removeEventListener('pagehide', onPageHide, true);
        observation.frameBinding?.stopListening();
        if (owned('ventriloCaptureObservation') === observation) {
          delete window.ventriloCaptureObservation;
          if (reason !== 'ended') {
            // A BFCache document retains its globals. Its old view must not
            // become usable again when the document is restored.
            discardCapture();
            delete window.ventriloNodeIdentity;
          }
        }
        interrupted.resolve(undefined);
      },
      signature: '',
      captureStarted: false,
      frameBinding: null,
    };
    window.ventriloCaptureObservation = observation;
    try {
      window.addEventListener('pagehide', onPageHide, true);
      observation.watchdog = window.setTimeout(() => {
        observation.dispose('expired');
      }, remaining);
      observation.signature = sampleView();
    } catch (cause) {
      observation.dispose('ended');
      throw cause;
    }
  }

  function sampleObservation(captureId: string): boolean {
    const observation = currentObservation(captureId);
    const signature = sampleView();
    const changed = signature !== observation.signature;
    observation.signature = signature;
    return changed;
  }

  async function endObservation(
    captureId: string,
  ): Promise<Extract<PageResult, { type: 'observation-ended' }>> {
    const observation = currentObservation(captureId);
    try {
      if (observation.frameBinding !== null) {
        await Promise.race([
          observation.frameBinding.ready,
          observation.interrupted,
          new Promise<void>((resolve) => {
            observation.timeout = window.setTimeout(resolve, 1000);
          }),
        ]);
      }
      currentObservation(captureId);
      if (observation.lifecycle !== 'active')
        throw new Error('The capture observation was interrupted or expired.');
      if (!observation.captureStarted)
        return {
          type: 'observation-ended',
          frameOwners: [],
        };
      const captured = owned('ventriloMeasuredPage');
      if (captured?.id !== captureId)
        throw new Error('Frame owners require the same retained capture.');
      return {
        type: 'observation-ended',
        frameOwners:
          observation.frameBinding === null
            ? []
            : describeFrameOwners(observation.frameBinding),
      };
    } finally {
      observation.dispose('ended');
    }
  }

  function collect(
    captureId: string,
    settling: MeasuredPage['settling'],
  ): MeasuredPage {
    requireObservableDocument();
    if (
      innerWidth <= 0 ||
      innerHeight <= 0 ||
      innerWidth > 16384 ||
      innerHeight > 16384 ||
      innerWidth * innerHeight > 16_777_216
    )
      throw new Error(
        'The viewport exceeds the 16-megapixel rendering budget.',
      );
    discardCapture();
    const visible = Array.from(sourceNodes(true));
    const before = sampleView(visible);
    const capturedAt = new Date().toISOString();
    const nodes = new Map<number, ElementReference>();
    const layers: CapturedLayer[] = [];
    const items: CaptureItem[] = [];
    const elements: PageElement[] = [];
    function register(
      element: Element,
      kind: PageElement['kind'],
      clip: PageRect,
    ): PageElement | null {
      const rects = measuredRects(element, clip);
      if (rects.length === 0) return null;
      if (nodes.size >= 20000)
        throw new Error(
          'The page exceeds the 20,000 visible-node capture budget.',
        );
      const descriptor = describe(element, elements.length + 1, kind, rects);
      const needsLegacyLabel =
        kind === 'control' &&
        (attributeOf(element, 'aria-labelledby') !== null ||
          attributeOf(element, 'placeholder') !== null ||
          (attributeOf(element, 'aria-label') !== null &&
            attributeOf(element, 'title') !== null));

      elements.push(descriptor);
      nodes.set(descriptor.id, {
        node: element,
        fingerprint: fingerprint(element),
        descriptor,
        ...(needsLegacyLabel
          ? { legacyLabel: legacyLabelOf(element).slice(0, 160) }
          : {}),
      });
      return descriptor;
    }

    function represent(
      node: Element,
      style: CSSStyleDeclaration,
      clip: PageRect,
      kind: PageElement['kind'] | null,
    ): void {
      const descriptor = register(node, kind ?? 'text', clip);
      if (descriptor === null) return;
      layers.push(layerAt(node, clip, style));
      // An element whose `content` is an image pictures that image instead of
      // its own contents: neither a child document nor SVG children show.
      if (hasReplacedContentImage(style, ['http:', 'https:', 'data:'], false))
        return;
      if (node instanceof HTMLIFrameElement) {
        let frame: Extract<PageResult, { type: 'frame' }>;
        try {
          frame = frameGeometry(node);
        } catch (cause) {
          // The parent can still bound this frame even when routing its
          // transformed content is unsupported. Never alter the source DOM.
          const box = boundsOf(node);
          items.push({
            type: 'unavailable',
            elementId: descriptor.id,
            rect: { x: box.x, y: box.y, width: box.width, height: box.height },
            clip,
            reason: cause instanceof Error ? cause.message : String(cause),
          });
          return;
        }
        items.push({
          type: 'frame',
          elementId: descriptor.id,
          rect: frame.rect,
          clip: frame.clip,
          width: frame.width,
          height: frame.height,
        });
        return;
      }
      if (isUnsupportedEmbeddedOwner(node)) {
        const box = boundsOf(node);
        items.push({
          type: 'unavailable',
          elementId: descriptor.id,
          rect:
            box.width > 0 && box.height > 0
              ? { x: box.x, y: box.y, width: box.width, height: box.height }
              : clip,
          clip,
          reason: `Embedded <${ofElement(node, 'localName')}> content is unavailable for capture.`,
        });
        return;
      }
      if (!(node instanceof SVGSVGElement)) return;
      // Source traversal stops at the SVG root, but native hit testing can
      // target any of its children.
      for (const child of node.querySelectorAll('*')) {
        withinBudget();
        const childStyle = styleOf(child);
        if (
          childStyle.display === 'none' ||
          childStyle.visibility !== 'visible' ||
          childStyle.opacity === '0'
        )
          continue;
        const childClip = clipFor(child);
        if (childClip !== null)
          register(child, elementKind(child, childStyle) ?? 'text', childClip);
      }
    }

    for (const { node, style, clip, kind } of visible) {
      if (
        isNativeFileInput(node) &&
        clip !== null &&
        style.visibility === 'visible' &&
        style.opacity !== '0'
      )
        paintFileLabel(node, clip);
      if (style.opacity === '0' && style.display !== 'contents') {
        if (
          isNativeFileInput(node) &&
          clip !== null &&
          style.visibility === 'visible'
        )
          register(node, 'control', clip);
        continue;
      }
      if (clip !== null && style.visibility === 'visible') {
        represent(node, style, clip, kind);
        currentObservation(captureId);
      }
    }
    paintCaret();
    withinBudget();
    resetMeasurements();
    if (sampleView() !== before) settling = 'changing';
    currentObservation(captureId);
    const active = focusedElement();
    const focusedEditor =
      active !== null &&
      isTextControl(active) &&
      [...nodes.values()].some((reference) => reference.node === active)
        ? { node: active, state: activationState(active) }
        : null;
    window.ventriloMeasuredPage = retainCapture({
      focusedEditor,
      id: captureId,
      preparedWrite: null,
      nodes,
      layers,
      width: viewport.width,
      height: viewport.height,
      signature: before,
      unavailable: items.filter((item) => item.type === 'unavailable'),
      frames: items
        .filter((item) => item.type === 'frame')
        .map((item) => item.elementId),
    });
    return {
      captureId,
      url: location.href,
      selfLinked:
        location.search !== '' &&
        Array.from(nodes.values()).some(
          ({ node }) =>
            node instanceof HTMLAnchorElement &&
            node.hasAttribute('href') &&
            node.href === location.href,
        ),
      title: ofDocument(document, 'title'),
      capturedAt,
      settling,
      width: innerWidth,
      height: innerHeight,
      elements,
      items,
    };
    // The snapshot's copy of a file input has no files, so it draws no label;
    // the live label (the file's name, or how many files) is drawn after the
    // button, inside the content box.
    function paintFileLabel(input: HTMLInputElement, clip: PageRect): void {
      const count = input.files?.length ?? 0;
      const first = input.files?.[0];
      if (count === 0 || first === undefined || first.name === '') return;
      const style = styleOf(input);
      const button = getComputedStyle(input, '::file-selector-button');
      // Computed lengths are unzoomed; the box is zoomed. A transformed input
      // (its box no longer its zoomed layout size) is left unlabeled rather
      // than labeled in the wrong place. offsetWidth is rounded, so its error
      // grows with the zoom.
      const zoom = input.currentCSSZoom;
      const box = input.getBoundingClientRect();
      const tolerance = 1 + zoom;
      if (
        Math.abs(box.width - input.offsetWidth * zoom) > tolerance ||
        Math.abs(box.height - input.offsetHeight * zoom) > tolerance
      )
        return;
      const length = (value: string): number =>
        (Number.parseFloat(value) || 0) * zoom;
      const buttonExtent =
        button.display === 'none'
          ? 0
          : length(button.width) +
            (button.boxSizing === 'border-box'
              ? 0
              : length(button.paddingLeft) +
                length(button.paddingRight) +
                length(button.borderLeftWidth) +
                length(button.borderRightWidth)) +
            length(button.marginLeft) +
            length(button.marginRight);
      const left =
        box.left + length(style.borderLeftWidth) + length(style.paddingLeft);
      const right =
        box.right - length(style.borderRightWidth) - length(style.paddingRight);
      const top =
        box.top + length(style.borderTopWidth) + length(style.paddingTop);
      const bottom =
        box.bottom -
        length(style.borderBottomWidth) -
        length(style.paddingBottom);
      const direction = style.direction === 'rtl' ? 'rtl' : 'ltr';
      const width = right - left - buttonExtent;
      // The font shorthand is empty when a longhand it cannot express is set
      // (font-feature-settings, say), so the canvas font is built from the
      // longhands a canvas font takes.
      const font = `${style.fontStyle} ${style.fontWeight} ${String(length(style.fontSize))}px ${style.fontFamily}`;
      if (width <= 0 || bottom <= top || style.fontFamily === '') return;
      // The label is laid out in its whole rect and clipped when painted, so
      // a partly clipped input keeps its text in place. Paint goes over the
      // finished image, so it is drawn only where nothing covers the label.
      const rect = {
        x: direction === 'rtl' ? left : left + buttonExtent,
        y: top,
        width,
        height: bottom - top,
      };
      const visible = intersect(rect, clip);
      if (visible === null || !fullyExposed(input, visible)) return;
      items.push({
        type: 'file-label',
        rect,
        clip: visible,
        text: (count === 1 ? first.name : `${String(count)} files`).slice(
          0,
          1000,
        ),
        font: font.slice(0, 500),
        color: style.webkitTextFillColor.slice(0, 100),
        direction,
      });
    }

    function paintCaret(): void {
      const active = ofDocument(document, 'activeElement');
      const selection = docGetSelection(document);
      if (
        !(active instanceof HTMLElement) ||
        !ofHTMLElement(active, 'isContentEditable') ||
        fieldAncestor(active, fields.sensitive) ||
        rootOf(active) !== document ||
        selection?.rangeCount !== 1 ||
        !selection.isCollapsed
      )
        return;
      const range = selection.getRangeAt(0);
      if (
        !range.collapsed ||
        !Node.prototype.contains.call(active, range.startContainer)
      )
        return;
      const owner =
        range.startContainer instanceof Element
          ? range.startContainer
          : ofNode(range.startContainer, 'parentElement');
      if (owner === null || rootOf(owner) !== document) return;
      const ancestorClip = clipFor(owner);
      const clip =
        ancestorClip === null ? null : clipOverflow(owner, ancestorClip);
      const ownerStyle = styleOf(owner);
      if (
        clip === null ||
        ownerStyle.visibility !== 'visible' ||
        (ownerStyle.opacity === '0' && ownerStyle.display !== 'contents')
      )
        return;
      for (const nativeRect of Array.from(range.getClientRects()).slice(
        0,
        128,
      )) {
        if (nativeRect.height <= 0) continue;
        const rect = intersect(
          {
            x: nativeRect.x - 1,
            y: nativeRect.y,
            width: 2,
            height: nativeRect.height,
          },
          clip,
        );
        if (rect === null || !exposed(owner, rect)) continue;
        items.push({ type: 'caret', rect, clip });
      }
    }
  }

  function requireBatchLifetime(capture: DocumentCapture): void {
    requireCurrentCaptureBuild();
    if (capture.released || Date.now() >= capture.untilMs) {
      capture.release();
      throw new StaleSourceReferenceError('The retained capture expired.');
    }
    if (
      capture.batchRetention !== null &&
      Date.now() >= capture.batchRetention.untilMs
    ) {
      capture.release();
      throw new StaleSourceReferenceError('The batch capture expired.');
    }
  }

  function retainBatchCapture(captureId: string, untilMs: number): void {
    const capture = owned('ventriloMeasuredPage');
    const now = Date.now();
    if (
      capture?.id !== captureId ||
      !Number.isSafeInteger(untilMs) ||
      untilMs <= now ||
      untilMs - now > 15000
    )
      throw new StaleSourceReferenceError('The batch binding is unavailable.');
    if (capture.batchRetention === null) {
      capture.batchRetention = {
        untilMs,
        timeout: window.setTimeout(() => {
          capture.release();
        }, untilMs - now),
      };
    } else if (capture.batchRetention.untilMs !== untilMs) {
      throw new StaleSourceReferenceError('The batch deadline changed.');
    }
  }

  function consumeInputCapture(captureId: string, retain = false): void {
    if (!retain) {
      discardCapture();
      return;
    }
    const capture = owned('ventriloMeasuredPage');
    if (capture?.id !== captureId || capture.batchRetention === null)
      throw new StaleSourceReferenceError('The batch capture changed.');
    requireBatchLifetime(capture);
    capture.preparedWrite = null;
  }

  function sourceReference(
    captureId: string,
    elementId: number,
  ): ElementReference {
    const capture = owned('ventriloMeasuredPage');
    if (capture?.id !== captureId)
      throw new StaleSourceReferenceError(
        'Stale capture: capture this document again.',
      );
    requireBatchLifetime(capture);
    const reference = capture.nodes.get(elementId);
    if (reference === undefined)
      throw new Error('The element ID is not part of this capture.');
    if (!ofNode(reference.node, 'isConnected'))
      throw new StaleSourceReferenceError(
        'The pictured source node was removed. See the page again.',
      );
    if (fingerprint(reference.node) !== reference.fingerprint)
      throw new StaleSourceReferenceError(
        'The pictured source attributes, text or value changed. See the page again.',
      );
    return reference;
  }

  function visibleReferenceRects(element: Element): PageRect[] {
    const style = styleOf(element);
    const clip = clipFor(element);
    if (
      clip === null ||
      style.display === 'none' ||
      style.visibility !== 'visible' ||
      (style.opacity === '0' && !isNativeFileInput(element))
    )
      throw new Error('The source element is no longer visible.');
    return measuredRects(element, clip);
  }

  function pointReferenceWithLayers(command: {
    readonly captureId: string;
    readonly elementId: number;
    readonly x: number;
    readonly y: number;
    readonly path?: readonly { readonly x: number; readonly y: number }[];
    readonly control?: {
      readonly elementId: number;
      readonly label: string;
      readonly strict?: boolean;
    };
  }): {
    readonly capture: DocumentCapture;
    readonly reference: ElementReference;
    readonly validated: ValidatedPointLayers;
  } {
    const capture = owned('ventriloMeasuredPage');
    if (capture?.id !== command.captureId)
      throw new StaleSourceReferenceError(
        'This view is stale. See the page again.',
      );
    const validated = validatePointLayers(
      capture,
      command.x,
      command.y,
      command.path,
    );
    for (const region of capture.unavailable)
      if (
        containsPoint(region.rect, command.x, command.y) &&
        containsPoint(region.clip, command.x, command.y)
      )
        throw new UnavailableRegionError(region.reason);
    const reference = sourceReference(command.captureId, command.elementId);
    const hit = interactionTarget(command.x, command.y);
    if (hit !== reference.node)
      throw new StaleSourceReferenceError(
        'The pictured point no longer hits the same element. See the page again.',
      );
    const inRect = (rect: PageRect): boolean =>
      command.x >= rect.x &&
      command.x < rect.x + rect.width &&
      command.y >= rect.y &&
      command.y < rect.y + rect.height;
    if (!reference.descriptor.rects.some(inRect))
      throw new StaleSourceReferenceError(
        'The selected point is outside the captured element bounds. See the page again.',
      );
    if (!visibleReferenceRects(hit).some(inRect))
      throw new StaleSourceReferenceError(
        'The selected point is outside the current element bounds. See the page again.',
      );
    requireEnabled(hit);
    if (command.control !== undefined)
      requireControl(
        sourceReference(command.captureId, command.control.elementId),
        command.control.label,
        hit,
        command.x,
        command.y,
        command.control.strict === true,
      );
    return { capture, reference, validated };
  }

  function pointReference(command: {
    readonly captureId: string;
    readonly elementId: number;
    readonly x: number;
    readonly y: number;
    readonly control?: {
      readonly elementId: number;
      readonly label: string;
      readonly strict?: boolean;
    };
  }): ElementReference {
    return pointReferenceWithLayers(command).reference;
  }

  function controlName(label: string): string {
    return label.replace(/\s+/gu, ' ').trim();
  }

  function normalizedControlName(label: string): string {
    return controlName(label)
      .replace(/[:*\s]+$/gu, '')
      .trim()
      .toLowerCase();
  }

  function matchesControlLabel(
    candidate: string,
    requested: string,
    allowNormalized: boolean,
  ): boolean {
    const exact = controlName(candidate) === controlName(requested);
    if (exact || !allowNormalized) return exact;
    const normalized = normalizedControlName(requested);
    return normalized !== '' && normalizedControlName(candidate) === normalized;
  }

  function controlOwnsHit(control: Element, hit: Element): boolean {
    for (let node: Element | null = hit; node !== null; node = parentOf(node)) {
      if (node === control) return true;
      if (elementKind(node, styleOf(node)) === 'control') return false;
    }
    return false;
  }

  function requireControl(
    reference: ElementReference,
    label: string,
    hit: Element,
    x: number,
    y: number,
    strict = false,
  ): void {
    const node = reference.node;
    if (
      reference.descriptor.kind !== 'control' ||
      node === ofDocument(document, 'body') ||
      node === ofDocument(document, 'documentElement') ||
      !ofNode(node, 'isConnected') ||
      styleOf(node).opacity === '0' ||
      ofNode(node, 'ownerDocument') !== document ||
      fingerprint(node) !== reference.fingerprint ||
      !matchesControlLabel(
        strict ? legacyLabelOf(node).slice(0, 160) : labelOf(node),
        label,
        !strict,
      ) ||
      !controlOwnsHit(node, hit) ||
      !reference.descriptor.rects.some((rect) => containsPoint(rect, x, y)) ||
      !visibleReferenceRects(node).some((rect) => containsPoint(rect, x, y))
    )
      throw new StaleSourceReferenceError(
        'The named control no longer owns the selected visible hit.',
      );
    requireEnabled(node);
  }

  function resolveControl(
    command: Extract<PageCommand, { type: 'resolve-control' }>,
  ): Extract<PageResult, { type: 'resolved-control' }> {
    const capture = owned('ventriloMeasuredPage');
    if (capture?.id !== command.captureId)
      throw new StaleSourceReferenceError('The control view is stale.');
    const editableOnly = command.kind === 'editable';
    const strict = command.strict === true;
    const candidates = [...capture.nodes.values()].filter(
      (reference) =>
        reference.descriptor.kind === 'control' &&
        reference.node !== ofDocument(document, 'body') &&
        reference.node !== ofDocument(document, 'documentElement') &&
        (!editableOnly || writeHost(reference.node) !== null),
    );
    const exactMatches = candidates.filter((reference) =>
      matchesControlLabel(
        strict
          ? (reference.legacyLabel ?? reference.descriptor.label)
          : reference.descriptor.label,
        command.label,
        false,
      ),
    );
    const matches =
      strict || exactMatches.length > 0
        ? exactMatches
        : candidates.filter((reference) =>
            matchesControlLabel(
              reference.descriptor.label,
              command.label,
              true,
            ),
          );
    // Uniqueness is conservative over captured controls, before point sampling.
    // An occluded center must never silently disambiguate duplicate names.
    if (matches.length !== 1) {
      let message = 'The captured control name is ambiguous.';
      if (matches.length === 0) {
        message = editableOnly
          ? 'No captured visible editable control has that semantic name.'
          : 'No captured visible control has that semantic name.';
      }
      throw new Error(message);
    }
    const reference = matches[0];
    if (reference === undefined)
      throw new Error('The named control is unavailable.');
    sourceReference(command.captureId, reference.descriptor.id);
    for (const rect of reference.descriptor.rects) {
      withinBudget();
      const x = rect.x + rect.width / 2;
      const y = rect.y + rect.height / 2;
      const hit = hitAtPoint(x, y);
      if (hit === null || !controlOwnsHit(reference.node, hit)) continue;
      requireControl(reference, command.label, hit, x, y, strict);
      const target = targetAtPoint({
        type: 'target',
        captureId: command.captureId,
        x,
        y,
      });
      if (target.frame)
        throw new Error('Named frame controls are unsupported.');
      return {
        type: 'resolved-control',
        controlId: reference.descriptor.id,
        elementId: target.elementId,
        x,
        y,
      };
    }
    throw new Error('The named control has no supported visible owned hit.');
  }

  async function resolveLiveControl(
    command: Extract<PageCommand, { type: 'resolve-live-control' }>,
  ): Promise<Extract<PageResult, { type: 'resolved-live-control' }>> {
    beginObservation(command.captureId, command.untilMs);
    let page: MeasuredPage;
    try {
      await settleStyle();
      page = collect(command.captureId, 'settled');
    } finally {
      await endObservation(command.captureId).catch(() => undefined);
    }
    try {
      const resolved = resolveControl({
        type: 'resolve-control',
        captureId: command.captureId,
        label: command.label,
        ...(command.kind === undefined ? {} : { kind: command.kind }),
      });
      return {
        type: 'resolved-live-control',
        captureId: command.captureId,
        width: page.width,
        height: page.height,
        controlId: resolved.controlId,
        elementId: resolved.elementId,
        x: resolved.x,
        y: resolved.y,
      };
    } catch (cause) {
      discardCapture();
      throw cause;
    }
  }

  function targetAtPoint(
    command: Extract<PageCommand, { type: 'target' }>,
  ): Extract<PageResult, { type: 'target' }> {
    const capture = owned('ventriloMeasuredPage');
    if (capture?.id !== command.captureId)
      throw new StaleSourceReferenceError(
        'This view is stale. See the page again.',
      );
    const hit = interactionTarget(command.x, command.y);
    if (command.videoTarget === true && !(hit instanceof HTMLIFrameElement)) {
      if (capture.width !== innerWidth || capture.height !== innerHeight)
        throw new StaleSourceReferenceError(
          'The pictured viewport changed. See the page again.',
        );
      if (isVideoElement(hit)) {
        const direct = [...capture.nodes.values()].find(
          (candidate) => candidate.node === hit,
        );
        if (direct === undefined)
          throw new StaleSourceReferenceError(
            'The pictured video changed. See the page again.',
          );
        assertVideoContainsPoint(direct, command.x, command.y);
        return {
          type: 'target',
          elementId: direct.descriptor.id,
          frame: false,
        };
      }
      const { reference } = findCapturedVideoAtPoint(
        capture,
        command.x,
        command.y,
      );
      return {
        type: 'target',
        elementId: reference.descriptor.id,
        frame: false,
      };
    }
    const reference = [...capture.nodes.values()].find(
      (candidate) => candidate.node === hit,
    );
    if (reference === undefined)
      throw new StaleSourceReferenceError(
        'The pictured point has no current captured element. See the page again.',
      );
    pointReference({ ...command, elementId: reference.descriptor.id });
    return {
      type: 'target',
      elementId: reference.descriptor.id,
      frame: hit instanceof HTMLIFrameElement,
    };
  }

  function pixels(value: string): number | null {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?px$/iu.test(value))
      return null;
    const number = Number(value.slice(0, -2));
    return Number.isFinite(number) ? number : null;
  }

  function frameGeometry(
    element: Element,
  ): Extract<PageResult, { type: 'frame' }> {
    if (
      !(element instanceof HTMLIFrameElement) ||
      element.ownerDocument !== document ||
      !element.isConnected
    )
      throw new Error(
        'Frame routing requires a connected iframe in this document.',
      );
    for (
      let ancestor: Element | null = element;
      ancestor !== null;
      ancestor = parentOf(ancestor)
    ) {
      const style = styleOf(ancestor);
      if (
        style.perspective !== 'none' ||
        !['none', '0deg'].includes(style.rotate)
      )
        throw new Error(
          'Frame routing does not support perspective or rotated ancestors.',
        );
      if (style.transform !== 'none') {
        const matrix = new DOMMatrixReadOnly(style.transform);
        if (
          !matrix.is2D ||
          matrix.b !== 0 ||
          matrix.c !== 0 ||
          matrix.a <= 0 ||
          matrix.d <= 0
        )
          throw new Error(
            'Frame routing requires positive axis-aligned transforms.',
          );
      }
      if (style.scale !== 'none') {
        const scales = style.scale.split(/\s+/u).map(Number);
        if (
          scales.length > 2 ||
          scales.some((scale) => !Number.isFinite(scale) || scale <= 0)
        )
          throw new Error(
            'Frame routing requires positive two-dimensional scale.',
          );
      }
      if (style.clipPath !== 'none' || style.maskImage !== 'none')
        throw new Error(
          'Frame routing does not support masked or nonrectangular clipping.',
        );
    }
    const style = styleOf(element);
    function length(property: string): number {
      const result = pixels(style.getPropertyValue(property));
      if (result === null)
        throw new Error(`A frame has unresolved ${property}.`);
      return result;
    }
    const left = length('border-left-width') + length('padding-left');
    const right = length('border-right-width') + length('padding-right');
    const top = length('border-top-width') + length('padding-top');
    const bottom = length('border-bottom-width') + length('padding-bottom');
    const width =
      length('width') - (style.boxSizing === 'border-box' ? left + right : 0);
    const height =
      length('height') - (style.boxSizing === 'border-box' ? top + bottom : 0);
    if (width <= 0 || height <= 0)
      throw new Error('The frame has no content viewport.');
    const box = boundsOf(element);
    const scaleX = box.width / (width + left + right);
    const scaleY = box.height / (height + top + bottom);
    const rect = {
      x: box.x + left * scaleX,
      y: box.y + top * scaleY,
      width: width * scaleX,
      height: height * scaleY,
    };
    const ancestorClip = clipFor(element);
    const clip = ancestorClip === null ? null : intersect(rect, ancestorClip);
    if (
      clip === null ||
      !Number.isFinite(scaleX) ||
      !Number.isFinite(scaleY) ||
      scaleX <= 0 ||
      scaleY <= 0
    )
      throw new Error('The frame has no visible supported content box.');
    return { type: 'frame', rect, clip, width, height };
  }

  function clickPoint(
    command: Extract<PageCommand, { type: 'click' }>,
  ): Extract<PageResult, { type: 'clicked' }> {
    const startedAt = performance.now();
    let validationMs = 0;
    let eventsMs = 0;
    const { reference, validated } = pointReferenceWithLayers(command);
    const hit = reference.node;
    const initialFocus = focusedElement();
    const priorFrame =
      initialFocus instanceof HTMLIFrameElement && command.popupEvents !== null
        ? initialFocus.contentDocument
        : null;
    const priorActive =
      priorFrame === null ? null : ofDocument(priorFrame, 'activeElement');
    const activating =
      priorFrame !== null &&
      priorActive !== null &&
      priorActive === ofDocument(priorFrame, 'body') &&
      !matchesSelector(priorActive, '[contenteditable],[role="textbox"]');
    let transition: ClickTransition | null =
      command.popupEvents !== null && writeHost(hit) === null
        ? {
            hitIdentity: identify(hit),
            hitFingerprint: activationState(hit),
            focusIdentity:
              initialFocus === null ? null : identify(initialFocus),
            untilMs: Date.now() + 120000,
            x: command.x,
            y: command.y,
          }
        : null;
    // Retained focus alone cannot link an unrelated frame to a canvas.
    // A click that activates a textbox from a blank body can establish that link.
    const canvas =
      transition !== null &&
      priorFrame !== null &&
      initialFocus instanceof HTMLIFrameElement
        ? editorCanvas(hit, validated.live, activating ? null : initialFocus)
        : undefined;
    const intendedControl =
      command.control === undefined
        ? undefined
        : sourceReference(command.captureId, command.control.elementId);
    if (hit instanceof HTMLIFrameElement)
      throw new Error('The frame must be routed before clicking.');
    if (hit instanceof HTMLSelectElement || hit instanceof HTMLOptionElement)
      throw new Error(
        'Native select menus require browser input that this click path does not support.',
      );
    const { x, y } = command;
    const signature = livePointSignature(x, y);
    const width = innerWidth;
    const height = innerHeight;
    validationMs += performance.now() - startedAt;
    function requireClickTarget(): void {
      // The handlers of the event before this ran since the last read.
      resolveStyle();
      const started = performance.now();
      try {
        if (
          !ofNode(hit, 'isConnected') ||
          ofNode(hit, 'ownerDocument') !== document ||
          width !== innerWidth ||
          height !== innerHeight ||
          signature !== livePointSignature(x, y) ||
          interactionTarget(x, y) !== hit
        )
          throw new StaleSourceReferenceError(
            'The pictured click target changed during input. Remaining events were not sent.',
          );
        requireEnabled(hit);
        if (intendedControl !== undefined && command.control !== undefined)
          requireControl(
            intendedControl,
            command.control.label,
            hit,
            x,
            y,
            command.control.strict === true,
          );
      } finally {
        validationMs += performance.now() - started;
      }
    }
    function dispatchClickEvent(target: EventTarget, event: Event): boolean {
      const started = performance.now();
      try {
        return dispatch(target, event);
      } finally {
        eventsMs += performance.now() - started;
      }
    }
    const eventInit = {
      view: window,
      clientX: x,
      clientY: y,
      button: 0,
      detail: 1,
      bubbles: true,
      cancelable: true,
      composed: true,
    };
    const pointerInit = {
      ...eventInit,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    };
    function placeCaret(): void {
      // The press's handlers ran since the last read.
      resolveStyle();
      const editor = editableHost(hit);
      if (editor === null) return;
      requireEnabled(editor);
      focusElement(editor);
      if (!hasEditorFocus(editor) || !ofNode(hit, 'isConnected'))
        throw new Error('The clicked editor did not retain focus after press.');
      const caret = caretAtPoint(x, y);
      if (caret === null) return;
      if (
        isTextControl(editor) &&
        !editor.readOnly &&
        editor.selectionStart !== null
      ) {
        if (caret.offsetNode === editor && caret.offset <= editor.value.length)
          editor.setSelectionRange(caret.offset, caret.offset);
      } else {
        const node = caret.offsetNode;
        const parent = ofNode(node, 'parentElement');
        if (
          node instanceof Text &&
          parent instanceof HTMLElement &&
          ofHTMLElement(parent, 'isContentEditable') &&
          editableHost(parent) === editor &&
          caret.offset <= node.length
        ) {
          const selection = docGetSelection(document);
          if (selection === null)
            throw new Error('The clicked document has no native selection.');
          selection.setBaseAndExtent(node, caret.offset, node, caret.offset);
        }
      }
    }
    if (command.popupEvents !== null) {
      dispatchClickEvent(document, new Event(command.popupEvents.enter));
    }
    function sendPress(): boolean {
      requireClickTarget();
      inputState.invoked = true;
      consumeInputCapture(command.captureId, command.retainCapture);
      const mouseEvents = dispatchClickEvent(
        hit,
        new PointerEvent('pointerdown', {
          ...pointerInit,
          buttons: 1,
          pressure: 0.5,
        }),
      );
      let mouseDownAllowed = false;
      if (mouseEvents) {
        requireClickTarget();
        mouseDownAllowed = dispatchClickEvent(
          hit,
          new MouseEvent('mousedown', { ...eventInit, buttons: 1 }),
        );
      }
      if (mouseDownAllowed) {
        const caretStarted = performance.now();
        try {
          placeCaret();
        } finally {
          eventsMs += performance.now() - caretStarted;
        }
      }
      return mouseEvents;
    }
    function sendRelease(mouseEvents: boolean): void {
      requireClickTarget();
      dispatchClickEvent(
        hit,
        new PointerEvent('pointerup', { ...pointerInit, buttons: 0 }),
      );
      if (mouseEvents) {
        requireClickTarget();
        dispatchClickEvent(
          hit,
          new MouseEvent('mouseup', { ...eventInit, buttons: 0 }),
        );
      }
      requireClickTarget();
      dispatchClickEvent(
        hit,
        new PointerEvent('click', { ...pointerInit, buttons: 0 }),
      );
    }
    try {
      const mouseEvents = withFieldFocus(hit, sendPress);
      withFieldFocus(hit, () => {
        sendRelease(mouseEvents);
      });
    } finally {
      if (command.popupEvents !== null) {
        dispatchClickEvent(document, new Event(command.popupEvents.leave));
      }
    }
    if (
      transition !== null &&
      canvas !== undefined &&
      priorFrame !== null &&
      initialFocus instanceof HTMLIFrameElement &&
      focusedElement() === initialFocus &&
      initialFocus.contentDocument === priorFrame
    ) {
      const proxy = editingProxy(initialFocus);
      if (
        proxy !== null &&
        (activating
          ? priorActive !== proxy.editor
          : priorActive === proxy.editor)
      )
        transition = {
          ...transition,
          proxy: {
            canvas,
            editor: identify(proxy.editor),
            document: identify(priorFrame),
            activated: activating,
          },
        };
    }
    return {
      type: 'clicked',
      transition,
      timings: {
        totalMs: performance.now() - startedAt,
        validationMs,
        eventsMs,
      },
    };
  }

  function isTextControl(
    element: Element,
  ): element is HTMLInputElement | HTMLTextAreaElement {
    return (
      element instanceof HTMLTextAreaElement ||
      (element instanceof HTMLInputElement &&
        [
          'text',
          'search',
          'url',
          'email',
          'tel',
          'password',
          'number',
        ].includes(element.type))
    );
  }

  function isNativeFileInput(element: Element): element is HTMLInputElement {
    return element instanceof HTMLInputElement && element.type === 'file';
  }

  function fileInputFor(hit: Element): HTMLInputElement | null {
    if (isNativeFileInput(hit)) return hit;
    for (let node: Element | null = hit; node !== null; node = parentOf(node)) {
      if (node instanceof HTMLLabelElement) {
        const control = node.control;
        return control !== null && isNativeFileInput(control) ? control : null;
      }
    }
    return null;
  }

  function activateUpload(
    command: Extract<PageCommand, { type: 'prepare-upload' }>,
    hit: Element,
  ): UploadTarget {
    const activation: {
      ready: number;
      target: UploadTarget | null;
      ambiguous: boolean;
      cause: unknown;
    } = { ready: 0, target: null, ambiguous: false, cause: undefined };
    function onInput(event: Event): void {
      const origin = event.composedPath()[0];
      const relay = event instanceof TouchEvent ? event : null;
      const connected = relay === null;
      const input =
        relay === null ? origin : relay.changedTouches.item(0)?.target;
      if (
        !(input instanceof Element) ||
        !isNativeFileInput(input) ||
        ofNode(input, 'ownerDocument') !== document ||
        ofNode(input, 'isConnected') !== connected ||
        (relay !== null &&
          (origin !== hit || relay.changedTouches.length !== 1))
      ) {
        activation.cause = new Error(
          'Picker activation did not identify a native file input.',
        );
        return;
      }
      if (activation.target === null) activation.target = { input, connected };
      else if (activation.target.input !== input) activation.ambiguous = true;
      else if (activation.target.connected !== connected)
        activation.cause = new StaleSourceReferenceError(
          'The activated file input changed its connection to the document.',
        );
    }
    function onReady(event: Event): void {
      activation.ready += 1;
      try {
        if (activation.ready !== 1 || event.composedPath()[0] !== hit)
          throw new Error(
            'Upload activation did not retain its pictured target.',
          );
        EventTarget.prototype.addEventListener.call(
          document,
          command.events.input,
          onInput,
          true,
        );
        clickPoint({ ...command, type: 'click', popupEvents: null });
      } catch (cause) {
        activation.cause = cause;
      } finally {
        EventTarget.prototype.removeEventListener.call(
          document,
          command.events.input,
          onInput,
          true,
        );
      }
    }
    EventTarget.prototype.addEventListener.call(
      document,
      command.events.ready,
      onReady,
      true,
    );
    try {
      dispatch(
        hit,
        new Event(command.events.activate, { bubbles: true, composed: true }),
      );
      resolveStyle();
    } finally {
      EventTarget.prototype.removeEventListener.call(
        document,
        command.events.ready,
        onReady,
        true,
      );
    }
    if (activation.cause !== undefined)
      throw activation.cause instanceof Error
        ? activation.cause
        : new Error('Upload control activation failed.', {
            cause: activation.cause,
          });
    if (activation.ready !== 1)
      throw new Error('The file-picker activation scope did not become ready.');
    if (activation.ambiguous || activation.target === null)
      throw new UnsupportedUploadSurfaceError(
        activation.ambiguous
          ? 'The pictured control activated multiple different file inputs. No file was attached; the control was clicked.'
          : 'The pictured control did not synchronously activate a native file input. No file was attached; the control was clicked.',
      );
    return activation.target;
  }

  function prepareUpload(
    command: Extract<PageCommand, { type: 'prepare-upload' }>,
  ): Extract<PageResult, { type: 'upload-prepared' }> {
    if (owned('ventriloPreparedUpload') !== undefined)
      throw new Error(
        'A file attachment is already prepared in this document.',
      );
    const hit = pointReference(command).node;
    const signature = livePointSignature(command.x, command.y);
    const width = innerWidth,
      height = innerHeight;
    const direct = fileInputFor(hit);
    const { input, connected } =
      direct === null
        ? activateUpload(command, hit)
        : { input: direct, connected: true };
    function requireTarget(): void {
      if (
        ofNode(input, 'isConnected') !== connected ||
        ofNode(input, 'ownerDocument') !== document ||
        !isNativeFileInput(input) ||
        !ofNode(hit, 'isConnected') ||
        ofNode(hit, 'ownerDocument') !== document ||
        width !== innerWidth ||
        height !== innerHeight ||
        interactionTarget(command.x, command.y) !== hit ||
        (direct !== null && fileInputFor(hit) !== input) ||
        signature !== livePointSignature(command.x, command.y)
      )
        throw new StaleSourceReferenceError(
          'The pictured upload target changed during attachment. Remaining input was not sent.',
        );
      requireEnabled(input);
      requireEnabled(hit);
    }
    requireTarget();
    const onPageHide = (event: PageTransitionEvent): void => {
      if (event.isTrusted) preparation.release();
    };
    const preparation: PreparedUpload = {
      id: command.id,
      hit,
      hitFingerprint: fingerprint(hit),
      input,
      inputFingerprint: fingerprint(input),
      activated: direct === null,
      validate: requireTarget,
      release: () => {
        clearTimeout(timer);
        window.removeEventListener('pagehide', onPageHide, true);
        if (owned('ventriloPreparedUpload') === preparation)
          delete window.ventriloPreparedUpload;
      },
    };
    const timer = setTimeout(() => {
      preparation.release();
    }, 15000);
    window.ventriloPreparedUpload = preparation;
    window.addEventListener('pagehide', onPageHide, true);
    return { type: 'upload-prepared', activated: preparation.activated };
  }

  function releaseUpload(
    id: string,
  ): Extract<PageResult, { type: 'upload-released' }> {
    const preparation = owned('ventriloPreparedUpload');
    if (preparation !== undefined && preparation.id !== id)
      throw new Error('The prepared upload belongs to another operation.');
    preparation?.release();
    return { type: 'upload-released' };
  }

  function uploadFile(
    command: Extract<PageCommand, { type: 'upload-file' }>,
  ): Extract<PageResult, { type: 'file-attached' }> {
    const preparation = owned('ventriloPreparedUpload');
    if (preparation?.id !== command.id)
      throw new StaleSourceReferenceError(
        'The prepared file input is no longer available.',
      );
    inputState.invoked = preparation.activated;
    const { input, validate: validateTarget } = preparation;
    function requireOwner(): void {
      requireCurrentCaptureBuild();
      if (owned('ventriloPreparedUpload') !== preparation)
        throw new StaleSourceReferenceError(
          'The prepared upload owner changed before attachment completed.',
        );
    }
    function requireTarget(): void {
      requireOwner();
      validateTarget();
    }
    requireTarget();
    if (
      fingerprint(preparation.hit) !== preparation.hitFingerprint ||
      fingerprint(input) !== preparation.inputFingerprint
    )
      throw new StaleSourceReferenceError(
        'The prepared upload control or file input changed before attachment.',
      );
    const bytes = Uint8Array.fromBase64(command.file.content_base64, {
      alphabet: 'base64',
      lastChunkHandling: 'strict',
    });
    if (
      bytes.byteLength !== command.size_bytes ||
      bytes.toBase64() !== command.file.content_base64
    )
      throw new Error('File bytes changed before native file construction.');
    const file = new File([bytes], command.file.file_name, {
      type: command.file.mime_type ?? '',
    });
    if (file.name !== command.file.file_name)
      throw new Error('The supplied filename is not a native filename.');
    const transfer = new DataTransfer();
    transfer.items.add(file);
    requireTarget();
    inputState.invoked = true;
    discardCapture();
    input.files = transfer.files;
    // A selection changes the field's validity, which rules can match.
    resolveStyle();
    function requireSelection(): void {
      requireOwner();
      const selected = input.files;
      const first = selected?.item(0);
      if (selected?.length !== 1 || first !== file)
        throw new Error(
          'The native file input did not retain the supplied file selection.',
        );
    }
    requireSelection();
    requireTarget();
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    resolveStyle();
    requireSelection();
    requireTarget();
    input.dispatchEvent(new Event('change', { bubbles: true }));
    requireSelection();
    return {
      type: 'file-attached',
      file: {
        file_name: file.name,
        size_bytes: file.size,
        sha256: command.sha256,
      },
    };
  }

  function isEnabled(element: Element): boolean {
    for (
      let current: Element | null = element;
      current !== null;
      current = parentOf(current)
    ) {
      if (
        matchesSelector(current, ':disabled,[inert]') ||
        attributeOf(current, 'aria-disabled') === 'true'
      )
        return false;
    }
    return true;
  }

  function requireEnabled(element: Element): void {
    if (!isEnabled(element))
      throw new Error('The target is disabled or inert.');
  }

  function editableHost(hit: Element): HTMLElement | null {
    if (isTextControl(hit)) return hit;
    let node: Element | null = hit;
    while (node !== null && !(node instanceof HTMLElement))
      node = ofNode(node, 'parentElement');
    if (
      !(node instanceof HTMLElement) ||
      !ofHTMLElement(node, 'isContentEditable')
    )
      return null;
    // Editing inheritance follows the DOM tree, not slot or shadow ownership.
    // Never climb out of a noneditable island to choose a different editor.
    let editor = node;
    for (;;) {
      const parent = ofNode(editor, 'parentElement');
      if (
        !(parent instanceof HTMLElement) ||
        !ofHTMLElement(parent, 'isContentEditable')
      )
        return editor;
      editor = parent;
    }
  }

  function hasEditorFocus(editor: HTMLElement): boolean {
    let node: Element = editor;
    for (;;) {
      const root = rootOf(node);
      if (!(root instanceof Document || root instanceof ShadowRoot))
        return false;
      if (rootActiveElement(root) !== node) return false;
      if (root instanceof Document) return root === document;
      node = root.host;
    }
  }

  function focusedElement(): Element | null {
    let active = ofDocument(document, 'activeElement');
    if (active !== null && isLiveOverlayHost(active)) active = null;
    while (active instanceof HTMLElement) {
      const inner = chrome.dom.openOrClosedShadowRoot(active)?.activeElement;
      if (inner === null || inner === undefined) break;
      active = inner;
    }
    return active;
  }

  // A background document can change activeElement without firing any focus
  // events. Observe one synchronous input, never an open-ended editing session.
  // Only announce entry to the bound field and exit from its actual predecessor.
  // An application redirect does not authorize input to another field.
  function withFieldFocus<T>(target: Element, action: () => T): T {
    function background(): boolean {
      return (
        ofDocument(document, 'hidden') &&
        !Document.prototype.hasFocus.call(document)
      );
    }
    if (!background() || !isTextControl(target)) return action();
    const previous = focusedElement();
    const observed = new Set<string>();
    const listeners = new AbortController();
    function observe(
      field: HTMLInputElement | HTMLTextAreaElement,
      events: readonly string[],
    ): void {
      function record(event: Event): void {
        if (event.target === field) observed.add(event.type);
      }
      for (const type of events)
        field.addEventListener(type, record, {
          capture: true,
          signal: listeners.signal,
        });
    }
    const origin = rootOf(target);
    const priorRoot = previous === null ? null : rootOf(previous);
    try {
      if (previous !== null && isTextControl(previous))
        observe(previous, ['blur', 'focusout']);
      if (previous !== target) observe(target, ['focus', 'focusin']);
      const result = action();
      const next = focusedElement();
      if (previous === next || (previous !== target && next !== target))
        return result;
      resolveStyle();
      function notify(
        field: Element,
        type: string,
        other: Element | null,
      ): void {
        if (
          observed.has(type) ||
          !background() ||
          focusedElement() !== next ||
          !ofNode(field, 'isConnected') ||
          ofNode(field, 'ownerDocument') !== document ||
          rootOf(target) !== origin ||
          (field === previous && rootOf(field) !== priorRoot) ||
          !isTextControl(field) ||
          field.readOnly ||
          attributeOf(field, 'aria-readonly') === 'true' ||
          !isEnabled(field) ||
          fieldAncestor(field, fields.sensitive) ||
          ofDocument(document, 'designMode') === 'on'
        )
          return;
        const relatedTarget =
          other !== null &&
          other !== ofDocument(document, 'body') &&
          ofNode(other, 'isConnected') &&
          ofNode(other, 'ownerDocument') === document
            ? other
            : null;
        dispatch(
          field,
          new FocusEvent(type, {
            bubbles: type === 'focusin' || type === 'focusout',
            composed: true,
            view: window,
            relatedTarget,
          }),
        );
        resolveStyle();
      }
      if (previous !== null && isTextControl(previous)) {
        notify(previous, 'blur', next);
        notify(previous, 'focusout', next);
      }
      if (next === target) {
        notify(target, 'focus', previous);
        notify(target, 'focusin', previous);
      }
      return result;
    } finally {
      listeners.abort();
    }
  }

  function completeClick(
    captureId: string,
    transition: ClickTransition,
  ): WriteActivation | null {
    const capture = owned('ventriloMeasuredPage');
    if (capture?.id !== captureId)
      throw new StaleSourceReferenceError(
        'The completed click lost its captured document.',
      );
    if (Date.now() >= transition.untilMs || capture.focusedEditor === null)
      return null;
    const { node: editor, state } = capture.focusedEditor;
    let hitReference: ElementReference | null = null;
    let editorReference: ElementReference | null = null;
    for (const reference of capture.nodes.values()) {
      withinBudget();
      if (identify(reference.node) === transition.hitIdentity)
        hitReference = reference;
      if (reference.node === editor) editorReference = reference;
    }
    if (hitReference === null || editorReference === null) return null;
    const hit = hitReference.node;
    const { x, y } = transition;
    if (
      identify(editor) === transition.focusIdentity ||
      !isTextControl(editor) ||
      editor.readOnly ||
      (editor instanceof HTMLInputElement && editor.validity.badInput) ||
      !isEnabled(editor) ||
      !hasEditorFocus(editor) ||
      !ofNode(hit, 'isConnected') ||
      writeHost(hit) !== null ||
      !activationContainsPoint(hit, x, y) ||
      !activationContainsPoint(editor, x, y) ||
      interactionTarget(x, y) !== hit ||
      !hitReference.descriptor.rects.some((rect) =>
        containsPoint(rect, x, y),
      ) ||
      !editorReference.descriptor.rects.some((rect) =>
        containsPoint(rect, x, y),
      ) ||
      JSON.stringify(visibleReferenceRects(hit)) !==
        JSON.stringify(hitReference.descriptor.rects) ||
      JSON.stringify(visibleReferenceRects(editor)) !==
        JSON.stringify(editorReference.descriptor.rects) ||
      fingerprint(hit) !== hitReference.fingerprint ||
      fingerprint(editor) !== editorReference.fingerprint ||
      activationState(hit) !== transition.hitFingerprint ||
      activationState(editor) !== state
    )
      return null;
    return {
      hitIdentity: transition.hitIdentity,
      hitFingerprint: transition.hitFingerprint,
      editorIdentity: identify(editor),
      editorFingerprint: state,
      untilMs: transition.untilMs,
    };
  }

  function activationState(node: Element): string {
    const roots: number[] = [];
    let root = rootOf(node);
    while (root instanceof ShadowRoot) {
      withinBudget();
      roots.push(identify(root.host));
      root = rootOf(root.host);
    }
    if (root !== document)
      throw new StaleSourceReferenceError(
        'The activated target left its document.',
      );
    const nonce = owned('ventriloNodeIdentity')?.nonce;
    if (nonce === undefined)
      throw new CaptureRefreshRequiredError(
        'The editing identity namespace changed.',
      );
    return JSON.stringify([
      nonce,
      fingerprint(node),
      isTextControl(node) ? node.value : null,
      roots,
      visibleReferenceRects(node),
    ]);
  }

  function activationContainsPoint(
    node: Element,
    x: number,
    y: number,
  ): boolean {
    const style = styleOf(node);
    const clip = clipFor(node);
    return (
      clip !== null &&
      style.display !== 'none' &&
      style.visibility === 'visible' &&
      style.contentVisibility !== 'hidden' &&
      style.opacity !== '0' &&
      measuredRects(node, clip).some((rect) => containsPoint(rect, x, y))
    );
  }

  function activatedWriteHost(
    command: {
      readonly captureId: string;
      readonly x: number;
      readonly y: number;
    },
    hit: Element,
    activation: WriteActivation,
  ): HTMLInputElement | HTMLTextAreaElement {
    const capture = owned('ventriloMeasuredPage');
    if (capture?.id !== command.captureId || Date.now() >= activation.untilMs)
      throw new StaleSourceReferenceError('The editing activation expired.');
    let reference: ElementReference | null = null;
    for (const candidate of capture.nodes.values()) {
      withinBudget();
      if (identify(candidate.node) !== activation.editorIdentity) continue;
      reference = sourceReference(command.captureId, candidate.descriptor.id);
      break;
    }
    if (reference === null)
      throw new StaleSourceReferenceError(
        'The activated editor is not captured.',
      );
    const editor = reference.node;
    if (
      identify(hit) !== activation.hitIdentity ||
      activationState(hit) !== activation.hitFingerprint ||
      !isTextControl(editor) ||
      editor.readOnly ||
      (editor instanceof HTMLInputElement && editor.validity.badInput) ||
      activationState(editor) !== activation.editorFingerprint ||
      !hasEditorFocus(editor) ||
      !reference.descriptor.rects.some((rect) =>
        containsPoint(rect, command.x, command.y),
      ) ||
      !visibleReferenceRects(editor).some((rect) =>
        containsPoint(rect, command.x, command.y),
      )
    )
      throw new StaleSourceReferenceError(
        'The clicked control or its activated editor changed. See the page again.',
      );
    return editor;
  }

  function editorContents(editor: HTMLElement): string {
    return isTextControl(editor)
      ? editor.value
      : ofElement(editor, 'textContent');
  }

  function writeHost(hit: Element): HTMLElement | null {
    const editor = editableHost(hit);
    if (editor !== null) return editor;
    for (
      let node: Element | null = hit;
      node !== null;
      node = ofNode(node, 'parentElement')
    ) {
      withinBudget();
      if (node instanceof HTMLLabelElement) {
        const control = node.control;
        return control !== null && isTextControl(control) ? control : null;
      }
      if (elementKind(node, styleOf(node)) === 'control') return null;
    }
    return null;
  }

  function fieldAncestor(element: Element, selector: string): boolean {
    const checkCssMask = selector === fields.sensitive;
    for (
      let node: Element | null = element;
      node !== null;
      node = parentOf(node)
    ) {
      withinBudget();
      if (matchesSelector(node, selector)) return true;
      if (checkCssMask && isCssMaskedEditable(node)) return true;
    }
    return false;
  }

  function hasSensitiveEditableDescendant(
    root: Element,
    realm = globalThis,
  ): boolean {
    const stack: Node[] = Array.from(ofNode(root, 'childNodes'));
    while (stack.length > 0) {
      withinBudget();
      const node = stack.pop();
      if (!(node instanceof realm.Element)) continue;
      // Inherited editability has no attribute. Check it in the editor's realm.
      if (
        matchesSelector(node, fields.sensitive) ||
        isCssMaskedEditable(node, undefined, realm.HTMLElement)
      )
        return true;
      for (const child of ofNode(node, 'childNodes')) stack.push(child);
    }
    return false;
  }

  function requireOrdinaryInput(target: Element): void {
    requireObservableDocument();
    if (
      fieldAncestor(target, fields.sensitive) ||
      (!isTextControl(target) &&
        target instanceof HTMLElement &&
        ofHTMLElement(target, 'isContentEditable') &&
        hasSensitiveEditableDescendant(target))
    )
      throw new SensitiveFieldError(
        'This field requires sensitive entry. Ask the user to complete it directly in Chrome, then see the page again.',
      );
  }

  function requireObservableDocument(): void {
    if (ofDocument(document, 'designMode') === 'on')
      throw new UnsupportedEditingSurfaceError(
        'The document is in Chrome editing mode and cannot be safely observed.',
      );
  }

  function writeTarget(
    command: Extract<
      PageCommand,
      { type: 'prepare-write' | 'validate-write' | 'validate-native-write' }
    >,
  ): HTMLElement {
    const hit = pointReference(command).node;
    // Batches bind direct native fields before any field receives input.
    let editor =
      command.type === 'validate-native-write'
        ? editableHost(hit)
        : writeHost(hit);
    if (
      editor === null &&
      command.type !== 'validate-native-write' &&
      identify(hit) === command.activation?.hitIdentity
    )
      editor = activatedWriteHost(command, hit, command.activation);
    if (editor === null)
      throw new UnsupportedEditingSurfaceError(
        `The pictured ${ofElement(hit, 'localName')} is not inside an editable text surface or a native text field's label.`,
      );
    requireOrdinaryInput(hit);
    requireOrdinaryInput(editor);
    requireEnabled(editor);
    if (
      (isTextControl(editor) && editor.readOnly) ||
      attributeOf(editor, 'aria-readonly') === 'true'
    )
      throw new Error('The pictured field is read-only.');
    return editor;
  }

  function beginNumberWrite(editor: HTMLElement): NumberWrite | null {
    if (!(editor instanceof HTMLInputElement) || editor.type !== 'number')
      return null;
    const state: NumberWrite = {
      badInput: editor.validity.badInput,
      changed: false,
      selection: null,
      release: () => {
        editor.removeEventListener('input', onInput, true);
      },
    };
    function onInput(): void {
      state.changed = true;
    }
    // Invalid numeric edits can change visible text without changing value.
    editor.addEventListener('input', onInput, true);
    return state;
  }

  function numberWriteMatches(
    editor: HTMLElement,
    state: NumberWrite,
  ): boolean {
    return (
      editor instanceof HTMLInputElement &&
      editor.type === 'number' &&
      editor.validity.badInput === state.badInput &&
      !state.changed
    );
  }

  function prepareWrite(
    command: Extract<PageCommand, { type: 'prepare-write' }>,
  ): Extract<PageResult, { type: 'write-prepared' }> {
    const editor = writeTarget(command);
    const capture = owned('ventriloMeasuredPage');
    if (capture?.id !== command.captureId)
      throw new StaleSourceReferenceError('The pictured document changed.');
    const hit = sourceReference(command.captureId, command.elementId).node;
    let associatedControl: ElementReference | null = null;
    if (editableHost(hit) !== editor) {
      for (const reference of capture.nodes.values()) {
        if (reference.node !== editor) continue;
        associatedControl = reference;
        break;
      }
      if (associatedControl === null)
        throw new StaleSourceReferenceError(
          'The associated native text field was not captured in this view.',
        );
    }
    // Bind the source before focus or selection can trigger application
    // changes.
    capture.preparedWrite?.number?.release();
    const prepared: PreparedWrite = {
      hit,
      editor,
      root: rootOf(editor),
      contents: editorContents(editor),
      associatedControl,
      activation:
        writeHost(hit) === editor ? null : (command.activation ?? null),
      number: beginNumberWrite(editor),
    };
    capture.preparedWrite = prepared;
    requirePreparedEditor(command);
    requireBatchLifetime(capture);
    inputState.invoked = true;
    withFieldFocus(editor, () => {
      focusElement(editor);
    });
    requirePreparedEditor(command);
    if (!hasEditorFocus(editor))
      throw new Error('The editor lost focus before selection.');
    const selection = selectForWrite(editor);
    if (prepared.number !== null) prepared.number.selection = selection;
    requirePreparedEditor(command);
    return { type: 'write-prepared' };
  }

  function selectForWrite(editor: HTMLElement): NumberWriteSelection | null {
    if (isTextControl(editor)) editor.select();
    else {
      const selection = docGetSelection(document);
      if (selection === null)
        throw new Error('The editor document has no native selection.');
      const range = createDocRange(document);
      range.selectNodeContents(editor);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    const numeric =
      editor instanceof HTMLInputElement && editor.type === 'number';
    const numberSelection = numeric ? readNumberSelection(editor) : null;
    if (
      !hasEditorFocus(editor) ||
      !ofNode(editor, 'isConnected') ||
      (numeric
        ? numberSelection === null
        : !writeSelectionMatches(editor, null, true))
    )
      throw new Error(
        'The editor did not retain focus and selection of its full contents.',
      );
    return numberSelection;
  }

  function readNumberSelection(
    editor: HTMLElement,
  ): NumberWriteSelection | null {
    const shadowRoots: ShadowRoot[] = [];
    for (
      let root = rootOf(editor);
      root instanceof ShadowRoot;
      root = rootOf(root.host)
    )
      shadowRoots.push(root);
    const selection = docGetSelection(document);
    const ranges = selection?.getComposedRanges({ shadowRoots });
    const range = ranges?.[0];
    if (selection === null || ranges?.length !== 1 || range === undefined)
      return null;
    // Chrome projects the native number editor's selection around its input.
    const parent = ofNode(editor, 'parentNode');
    if (
      range.startContainer !== parent ||
      range.endContainer !== parent ||
      ofNode(range.startContainer, 'childNodes').item(range.startOffset) !==
        editor ||
      range.endOffset !== range.startOffset + 1
    )
      return null;
    return { text: selection.toString(), range };
  }

  function writeSelectionMatches(
    editor: HTMLElement,
    numberSelection: NumberWriteSelection | null,
    pasting: boolean,
  ): boolean {
    if (editor instanceof HTMLInputElement && editor.type === 'number') {
      const current = readNumberSelection(editor);
      return (
        numberSelection !== null &&
        current !== null &&
        current.text === numberSelection.text &&
        current.range.startContainer === numberSelection.range.startContainer &&
        // The validated projection's end is fixed by its start.
        current.range.startOffset === numberSelection.range.startOffset
      );
    }
    // Email supports select(), but exposes no selection offsets.
    if (editor instanceof HTMLInputElement && editor.type === 'email')
      return editor.selectionStart === null && editor.selectionEnd === null;
    if (isTextControl(editor))
      return (
        editor.selectionStart === 0 &&
        editor.selectionEnd === editor.value.length
      );
    const shadowRoots: ShadowRoot[] = [];
    for (
      let root = rootOf(editor);
      root instanceof ShadowRoot;
      root = rootOf(root.host)
    )
      shadowRoots.push(root);
    const ranges = docGetSelection(document)?.getComposedRanges({
      shadowRoots,
    });
    const range = ranges?.[0];
    if (ranges?.length !== 1 || range === undefined) return false;
    const { startContainer, startOffset, endContainer, endOffset } = range;
    // Native deletion at a caret acts on the structure around it, so clearing
    // needs a selection unless the editor holds no nodes at all.
    if (
      !pasting &&
      startContainer === endContainer &&
      startOffset === endOffset &&
      ofNode(editor, 'childNodes').length > 0
    )
      return false;
    // An editor that owns its selection restates a full one through descendant
    // boundary points. It stays full while no node lies outside either end.
    return (
      selectionStartsEditor(editor, startContainer, startOffset) &&
      selectionEndsEditor(editor, endContainer, endOffset)
    );
  }

  // A boundary may sit only in ordinary editable content: not in a nested
  // editing host or noneditable island, and not in a shadow host, whose own
  // children are not what it renders.
  function editableContainer(node: Node): boolean {
    return (
      !(node instanceof Element) ||
      (node instanceof HTMLElement &&
        !hasAttribute(node, 'contenteditable') &&
        chrome.dom.openOrClosedShadowRoot(node) === null)
    );
  }

  // An image with no source and no alternative text represents nothing. One
  // that also takes up no area is padding an editor adds around its content.
  function paddingImage(node: Node | null): node is HTMLImageElement {
    return (
      node instanceof HTMLImageElement &&
      !node.hasAttribute('src') &&
      !node.hasAttribute('srcset') &&
      node.alt === '' &&
      (node.offsetWidth === 0 || node.offsetHeight === 0)
    );
  }

  function selectionStartsEditor(
    editor: HTMLElement,
    container: Node,
    offset: number,
  ): boolean {
    if (offset !== 0) return false;
    for (
      let node: Node | null = container;
      node !== null;
      node = ofNode(node, 'parentNode')
    ) {
      if (node === editor) return true;
      if (!editableContainer(node) || ofNode(node, 'previousSibling') !== null)
        return false;
    }
    return false;
  }

  function selectionEndsEditor(
    editor: HTMLElement,
    container: Node,
    offset: number,
  ): boolean {
    if (container instanceof CharacterData && offset !== container.length)
      return false;
    let following: Node | null =
      ofNode(container, 'childNodes')[offset] ?? null;
    // Editors pad the end of a line: padding images, then a line break that is
    // its parent's last child and so begins no other line. The last caret
    // position in that parent is before them.
    while (paddingImage(following)) following = following.nextSibling;
    if (following instanceof HTMLBRElement && following.nextSibling === null)
      following = null;
    for (
      let node: Node | null = container;
      node !== null;
      node = ofNode(node, 'parentNode')
    ) {
      if (following !== null) return false;
      if (node === editor) return true;
      if (!editableContainer(node)) return false;
      following = ofNode(node, 'nextSibling');
    }
    return false;
  }

  function requirePreparedEditor(
    command: Extract<PageCommand, { type: 'prepare-write' | 'write' }>,
  ): PreparedWrite {
    const capture = owned('ventriloMeasuredPage');
    const prepared = capture?.preparedWrite;
    if (
      capture?.id !== command.captureId ||
      prepared?.hit !== capture.nodes.get(command.elementId)?.node
    )
      throw new StaleSourceReferenceError(
        'The prepared editor changed before writing.',
      );
    if (prepared === null || prepared === undefined)
      throw new StaleSourceReferenceError('The editor was not prepared.');
    requireBatchLifetime(capture);
    resetMeasurements();
    const editor = prepared.editor;
    const host =
      prepared.activation === null
        ? writeHost(prepared.hit)
        : activatedWriteHost(command, prepared.hit, prepared.activation);
    if (
      !ofNode(editor, 'isConnected') ||
      ofNode(editor, 'ownerDocument') !== document ||
      rootOf(editor) !== prepared.root ||
      !ofNode(prepared.hit, 'isConnected') ||
      host !== editor ||
      interactionTarget(command.x, command.y) !== prepared.hit ||
      editorContents(editor) !== prepared.contents
    )
      throw new StaleSourceReferenceError(
        'The bound editor, its contents or its pictured target changed before paste.',
      );
    if (
      prepared.number !== null &&
      !numberWriteMatches(editor, prepared.number)
    )
      throw new StaleSourceReferenceError(
        'The bound numeric field or its contents changed before paste.',
      );
    if (prepared.associatedControl !== null) {
      const reference = sourceReference(
        command.captureId,
        prepared.associatedControl.descriptor.id,
      );
      let sourceVisible = false;
      for (const source of sourceNodes()) {
        if (source.node !== editor) continue;
        sourceVisible =
          source.clip !== null &&
          source.style.visibility === 'visible' &&
          source.style.opacity !== '0';
        break;
      }
      if (!sourceVisible)
        throw new StaleSourceReferenceError(
          'The associated native text field is no longer paint-visible.',
        );
      const rects = visibleReferenceRects(editor);
      if (
        reference.node !== editor ||
        JSON.stringify(rects) !== JSON.stringify(reference.descriptor.rects)
      )
        throw new StaleSourceReferenceError(
          'The associated native text field changed geometry before paste.',
        );
      for (const region of capture.unavailable) {
        const unavailable = intersect(region.rect, region.clip);
        if (
          unavailable !== null &&
          rects.some((rect) => intersect(rect, unavailable) !== null)
        )
          throw new UnavailableRegionError(region.reason);
      }
    }
    requireEnabled(editor);
    requireEnabled(prepared.hit);
    requireOrdinaryInput(prepared.hit);
    requireOrdinaryInput(editor);
    if (
      (isTextControl(editor) && editor.readOnly) ||
      attributeOf(editor, 'aria-readonly') === 'true'
    )
      throw new Error('The editor became read-only.');
    validatePointLayers(capture, command.x, command.y);
    return prepared;
  }

  function write(
    command: Extract<PageCommand, { type: 'write' }>,
  ): Extract<PageResult, { type: 'written' }> {
    const prepared = requirePreparedEditor(command);
    const { editor, number } = prepared;
    const pasting = command.text.length > 0;
    if (!hasEditorFocus(editor))
      throw new Error('The editor lost focus before paste.');
    if (!writeSelectionMatches(editor, number?.selection ?? null, pasting))
      throw new Error('The editor selection changed before paste.');
    if (number !== null) {
      // Numeric selection offsets (and invalid visible text) are hidden by
      // Chrome. Reselect synchronously at dispatch, with no intervening await.
      selectForWrite(editor);
      requirePreparedEditor(command);
      if (!writeSelectionMatches(editor, number.selection, pasting))
        throw new Error('The numeric selection changed before paste.');
    }
    inputState.invoked = true;
    function replaceSelection(): void {
      consumeInputCapture(command.captureId, command.retainCapture);
      if (pasting) {
        // The text travels on the event, never on the system clipboard. An
        // untrusted paste has no default action: an editor that handles paste
        // takes the text from the event and cancels it. Otherwise the text is
        // inserted natively over the same selection. The event starts at the
        // editing host, so a listener on an element inside it does not run.
        const data = new DataTransfer();
        data.setData('text/plain', command.text);
        const handled = !dispatch(
          editor,
          new ClipboardEvent('paste', {
            clipboardData: data,
            bubbles: true,
            cancelable: true,
            composed: true,
          }),
        );
        if (!handled) {
          // The paste's handlers ran: the page's world resolves what they
          // changed before the reads and the editing command that follow.
          resolveStyle();
          insertNatively(editor, number, command.text);
        }
      } else {
        docExecCommand(document, 'delete');
        if (
          !ofNode(editor, 'isConnected') ||
          editorContents(editor) !== '' ||
          (editor instanceof HTMLInputElement &&
            editor.type === 'number' &&
            editor.validity.badInput)
        )
          throw new Error(
            'Native deletion did not leave the bound editor empty.',
          );
      }
    }
    try {
      withFieldFocus(editor, replaceSelection);
      return { type: 'written' };
    } finally {
      number?.release();
    }
  }

  // Stands in for the default action of a paste the editor left to the
  // browser. It types the text, so a contenteditable editor receives line
  // breaks as its own paragraph breaks.
  function insertNatively(
    editor: HTMLElement,
    number: NumberWrite | null,
    text: string,
  ): void {
    if (
      !hasEditorFocus(editor) ||
      !writeSelectionMatches(editor, number?.selection ?? null, true)
    )
      throw new Error(
        'The editor changed its focus or selection while handling paste. Nothing was inserted natively.',
      );
    // Chrome inserts each line as its own editing command over the whole
    // field, so the time grows with the square of the line count: about half a
    // second at this limit and eight seconds at four times it. It treats a
    // carriage return, alone or before a line feed, as one line break.
    const limit = 1_000;
    const lineBreaks = text.split(/\r\n?|\n/u).length - 1;
    if (lineBreaks > limit)
      throw new Error(
        `This editor leaves paste to the browser, where native insertion takes at most ${String(limit)} line breaks. The text has ${String(lineBreaks)}. Nothing was inserted natively.`,
      );
    if (!docExecCommand(document, 'insertText', false, text))
      throw new Error('Chrome rejected native text insertion.');
  }

  function renderedBody(): HTMLBodyElement | null {
    for (const child of ofElement(
      ofDocument(document, 'documentElement'),
      'children',
    )) {
      if (child instanceof HTMLBodyElement && styleOf(child).display !== 'none')
        return child;
    }
    return null;
  }

  function viewportOverflowOwner(): Element | null {
    if (viewportOverflowElement !== undefined) return viewportOverflowElement;
    const root = ofDocument(document, 'documentElement');
    const rootStyle = styleOf(root);
    if (rootStyle.display === 'none') {
      viewportOverflowElement = null;
      return null;
    }
    const body = renderedBody();
    if (
      root instanceof HTMLHtmlElement &&
      body !== null &&
      rootStyle.overflowX === 'visible' &&
      rootStyle.overflowY === 'visible' &&
      rootStyle.contain === 'none'
    ) {
      const bodyStyle = styleOf(body);
      if (bodyStyle.contain === 'none') {
        viewportOverflowElement = body;
        return body;
      }
    }
    viewportOverflowElement = root;
    return root;
  }

  function scrollAxes(
    element: Element,
    mode: 'user' | 'programmatic' = 'user',
  ): { x: boolean; y: boolean } {
    const root = ofDocument(document, 'scrollingElement');
    const owner = viewportOverflowOwner();
    if (owner === null || (element === owner && element !== root))
      return { x: false, y: false };
    const style = styleOf(element === root ? owner : element);
    const modes = ['auto', 'scroll'];
    if (element === root) modes.push('visible');
    if (mode === 'programmatic') modes.push('hidden');
    return {
      x:
        modes.includes(style.overflowX) &&
        ofElement(element, 'scrollWidth') > ofElement(element, 'clientWidth'),
      y:
        modes.includes(style.overflowY) &&
        ofElement(element, 'scrollHeight') > ofElement(element, 'clientHeight'),
    };
  }

  function findScrollContainer(
    hit: Element,
    deltaX: number,
    deltaY: number,
  ):
    | { kind: 'available'; element: Element }
    | { kind: 'unavailable'; reason: string } {
    const overflowOwner = viewportOverflowOwner();
    if (overflowOwner === null)
      return {
        kind: 'unavailable',
        reason: 'The document has no viewport overflow owner.',
      };
    for (
      let element: Element | null = hit;
      element !== null;
      element = parentOf(element)
    ) {
      if (
        element === overflowOwner &&
        element !== ofDocument(document, 'scrollingElement')
      )
        continue;
      if (hasAttribute(element, 'inert'))
        return { kind: 'unavailable', reason: 'The scroll target is inert.' };
      const { x: scrollsX, y: scrollsY } = scrollAxes(element);
      if (!(deltaX !== 0 && scrollsX) && !(deltaY !== 0 && scrollsY)) continue;
      if ((deltaX !== 0 && !scrollsX) || (deltaY !== 0 && !scrollsY))
        return {
          kind: 'unavailable',
          reason:
            'The innermost scroll container cannot scroll every requested axis. Scroll one axis at a time.',
        };
      return { kind: 'available', element };
    }
    return {
      kind: 'unavailable',
      reason:
        'No user-scrollable container at the point for the requested axes.',
    };
  }

  // The application can move the source under the pointer, or move it away
  // and handle the gesture on the document. Never force events back to the
  // source or give a newly arrived overlay the remainder of a gesture.
  async function dragPoint(
    command: Extract<PageCommand, { type: 'drag' }>,
  ): Promise<Extract<PageResult, { type: 'dragged' }>> {
    const { x, y, toX, toY } = command;
    const steps = Math.ceil(Math.max(Math.abs(toX - x), Math.abs(toY - y)) / 4);
    if (steps === 0 || steps > 4096 || window !== window.top)
      throw new Error('Drag requires two distinct points in the top page.');
    const samples = Array.from({ length: steps + 1 }, (_, index) => ({
      x: index === steps ? toX : x + ((toX - x) * index) / steps,
      y: index === steps ? toY : y + ((toY - y) * index) / steps,
    }));
    const { capture, reference, validated } = pointReferenceWithLayers({
      ...command,
      path: samples,
    });
    const source = reference.node;
    const end = targetAtPoint({
      type: 'target',
      captureId: command.captureId,
      x: toX,
      y: toY,
    });
    if (end.frame || source instanceof HTMLIFrameElement)
      throw new Error('A drag cannot enter a frame.');

    // Prebind each hit before pressing. Include the existing layer behind
    // the source so moving it away may reveal the pictured surface.
    const pictured = new Map(
      Array.from(capture.nodes.values(), (item) => [
        item.node,
        item.descriptor.rects,
      ]),
    );
    function picturedAt(node: Element, px: number, py: number): boolean {
      return (
        pictured.get(node)?.some((rect) => containsPoint(rect, px, py)) === true
      );
    }
    // Hit testing can round to a neighbouring subpixel. Only accept that
    // interior hit when the exact captured node's clipped box is unchanged.
    function unchangedBox(
      hit: Element,
      px: number,
      py: number,
      acceptEdge = false,
    ): boolean {
      const rects = pictured.get(hit);
      if (rects === undefined) return false;
      const current = visibleReferenceRects(hit);
      return rects.some(
        (rect) =>
          (acceptEdge
            ? px > rect.x - 1 &&
              px < rect.x + rect.width + 1 &&
              py > rect.y - 1 &&
              py < rect.y + rect.height + 1
            : containsPoint(rect, px, py)) &&
          current.some(
            (box) =>
              box.x === rect.x &&
              box.y === rect.y &&
              box.width === rect.width &&
              box.height === rect.height,
          ),
      );
    }
    // On press an editor may enable pointer events on the handle's
    // containing surface. Bind those exact non-interactive ancestors now.
    const surfaces = new Set<Element>();
    function passive(node: Element): boolean {
      return (
        !isTopLayer(node) &&
        !matchesSelector(
          node,
          'html,body,dialog,[role="dialog"],[role="alertdialog"]',
        ) &&
        elementKind(node, styleOf(node)) === null
      );
    }
    for (let node = parentOf(source); node !== null; node = parentOf(node)) {
      if (pictured.has(node) && passiveBacking(node)) surfaces.add(node);
    }
    // A span inside a button would still bubble the release to the button.
    function passiveBacking(hit: Element): boolean {
      if (!passive(hit)) return false;
      for (let node = parentOf(hit); node !== null; node = parentOf(node)) {
        withinBudget();
        if (isControl(node, styleOf(node))) return false;
      }
      return true;
    }
    // A held input can also enable a tracking layer over an existing
    // surface. Bind both nodes before input, while that layer is transparent
    // to hit testing. A newly created layer can never receive this gesture.
    const focus = focusedElement();
    const layers = new Map<Element, readonly Element[]>();
    const bases = new Set<Element>();
    // The passive parent may itself ignore pointer events. Bind the first
    // underlying hit in its branch, including every intervening wrapper.
    const originalStack = composedElementsFromPoint(x, y);
    function backingBranch(parent: Element): Element[] | undefined {
      for (const base of originalStack) {
        if (base === source) continue;
        const branch: Element[] = [];
        for (
          let node: Element | null = base;
          node !== null;
          node = parentOf(node)
        ) {
          withinBudget();
          if (!passive(node) || !picturedAt(node, x, y)) break;
          branch.push(node);
          if (node === parent) return branch;
        }
      }
      return undefined;
    }
    for (const { node, style } of validated.live) {
      if (
        style.pointerEvents !== 'none' ||
        !picturedAt(node, x, y) ||
        !passiveBacking(node)
      )
        continue;
      const parent = parentOf(node);
      if (parent === null) continue;
      const branch = backingBranch(parent);
      if (branch?.[0] === undefined) continue;
      layers.set(node, branch);
      bases.add(branch[0]);
    }
    const path = samples.map(({ x: px, y: py }, index) => {
      withinBudget();
      const hit = interactionTarget(px, py);
      requireEnabled(hit);
      if (
        hit instanceof HTMLIFrameElement ||
        (!picturedAt(hit, px, py) &&
          (index === 0 || index === steps || !unchangedBox(hit, px, py, true)))
      )
        throw new StaleSourceReferenceError(
          'The drag path is no longer pictured. See the page again.',
        );
      const stack =
        hit === source || layers.size > 0
          ? composedElementsFromPoint(px, py)
          : [];
      const below =
        hit === source ? stack.find((node) => node !== source) : undefined;
      const under =
        below !== undefined &&
        passiveBacking(below) &&
        picturedAt(below, px, py)
          ? below
          : undefined;
      const covered = stack.filter(
        (node) => bases.has(node) && picturedAt(node, px, py),
      );
      return { x: px, y: py, hit, under, covered };
    });
    const url = location.href;
    const lifecycle = new AbortController();
    const hidden = (): void => {
      lifecycle.abort();
    };
    window.addEventListener('pagehide', hidden, {
      once: true,
      signal: lifecycle.signal,
    });
    let pressed = false;
    let mouse = false;
    let previous = { x, y };
    const pointer = { pointerType: 'mouse', pointerId: 1, isPrimary: true };
    const init = {
      view: window,
      bubbles: true,
      composed: true,
      cancelable: true,
    };
    function sourceOwned(): boolean {
      return (
        ofNode(source, 'isConnected') &&
        ofNode(source, 'ownerDocument') === document
      );
    }
    function trackingSurface(hit: Element, px: number, py: number): boolean {
      if (!surfaces.has(hit)) return false;
      resetMeasurements();
      return (
        isComposedAncestor(hit, source) &&
        passiveBacking(hit) &&
        picturedAt(hit, px, py) &&
        visibleReferenceRects(hit).some((rect) => containsPoint(rect, px, py))
      );
    }
    function trackingLayer(
      hit: Element,
      point: (typeof path)[number],
    ): boolean {
      const branch = layers.get(hit);
      if (
        branch?.[0] === undefined ||
        !point.covered.includes(branch[0]) ||
        focusedElement() !== focus
      )
        return false;
      resetMeasurements();
      const [top, below] = composedElementsFromPoint(point.x, point.y);
      return (
        top === hit &&
        below === branch[0] &&
        parentOf(hit) === branch.at(-1) &&
        styleOf(hit).pointerEvents === 'auto' &&
        passiveBacking(hit) &&
        unchangedBox(hit, point.x, point.y) &&
        branch.every(
          (node, index) =>
            passive(node) &&
            unchangedBox(node, point.x, point.y) &&
            (index === branch.length - 1 ||
              parentOf(node) === branch[index + 1]),
        )
      );
    }
    function revealed(hit: Element, point: (typeof path)[number]): boolean {
      if (hit !== point.under)
        return (
          trackingSurface(hit, point.x, point.y) || trackingLayer(hit, point)
        );
      resetMeasurements();
      return passiveBacking(hit) && unchangedBox(hit, point.x, point.y);
    }
    function recipient(point: (typeof path)[number], down = false): Element {
      requireCurrentCaptureBuild();
      resolveStyle();
      if (
        Date.now() >= command.untilMs ||
        lifecycle.signal.aborted ||
        url !== location.href ||
        capture.width !== innerWidth ||
        capture.height !== innerHeight ||
        !sourceOwned()
      )
        throw new Error('The drag timed out or lost its source or document.');
      const hit = interactionTarget(point.x, point.y);
      if (down && hit !== source)
        throw new StaleSourceReferenceError(
          'The drag source changed during the press.',
        );
      if (
        hit instanceof HTMLIFrameElement ||
        (hit !== source && hit !== point.hit && !revealed(hit, point))
      )
        throw new Error(
          'The drag path changed during input. Inspect the page before continuing. For small objects, select first and use a visible move handle.',
        );
      requireEnabled(hit);
      return hit;
    }
    try {
      consumeInputCapture(command.captureId);
      for (const point of path) {
        const down = !pressed;
        const target = recipient(point, down);
        const event = {
          ...init,
          clientX: point.x,
          clientY: point.y,
          movementX: point.x - previous.x,
          movementY: point.y - previous.y,
          detail: down ? 1 : 0,
          buttons: 1,
        };
        previous = point;
        inputState.invoked = true;
        pressed = true;
        const allowed = dispatch(
          target,
          new PointerEvent(down ? 'pointerdown' : 'pointermove', {
            ...event,
            ...pointer,
            button: down ? 0 : -1,
            pressure: 0.5,
          }),
        );
        if (down ? allowed : mouse) {
          const current = recipient(point, down);
          mouse = true;
          dispatch(
            current,
            new MouseEvent(down ? 'mousedown' : 'mousemove', event),
          );
        }
        await scheduler.yield();
      }
      const last = path.at(-1);
      if (last === undefined) throw new Error('Missing drag destination.');
      const event = {
        ...init,
        clientX: toX,
        clientY: toY,
        detail: 1,
        buttons: 0,
      };
      dispatch(
        recipient(last),
        new PointerEvent('pointerup', { ...event, ...pointer, pressure: 0 }),
      );
      pressed = false;
      if (mouse) {
        dispatch(recipient(last), new MouseEvent('mouseup', event));
        mouse = false;
      }
      return { type: 'dragged' };
    } finally {
      lifecycle.abort();
      const event = {
        ...init,
        clientX: previous.x,
        clientY: previous.y,
        buttons: 0,
      };
      if (pressed)
        dispatch(
          sourceOwned() ? source : document,
          new PointerEvent('pointercancel', {
            ...event,
            ...pointer,
            cancelable: false,
          }),
        );
      // Mouse tracking has no cancel event. Release on the document at the
      // last dispatched position without targeting a replacement element.
      if (mouse) dispatch(document, new MouseEvent('mouseup', event));
    }
  }

  function scrollPoint(
    command: Extract<PageCommand, { type: 'scroll' }>,
  ): Extract<PageResult, { type: 'scrolled' }> {
    const hit = pointReference(command).node;
    if (hit instanceof HTMLIFrameElement)
      throw new Error('The frame must be routed before scrolling.');
    const target = findScrollContainer(hit, command.deltaX, command.deltaY);
    if (target.kind === 'unavailable') throw new Error(target.reason);
    const element = target.element;
    const width = ofElement(element, 'clientWidth');
    const height = ofElement(element, 'clientHeight');
    if (width <= 0 || height <= 0)
      throw new Error('The selected scroll container has no viewport.');
    const deltaX = command.deltaX * width;
    const deltaY = command.deltaY * height;
    if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY))
      throw new Error('Scroll distance exceeds finite CSS pixels.');
    const before = {
      x: ofElement(element, 'scrollLeft'),
      y: ofElement(element, 'scrollTop'),
    };
    inputState.invoked = true;
    discardCapture();
    Element.prototype.scrollBy.call<Element, [ScrollToOptions], unknown>(
      element,
      {
        left: deltaX,
        top: deltaY,
        behavior: 'instant',
      },
    );
    if (
      ofDocument(document, 'hidden') &&
      (ofElement(element, 'scrollLeft') !== before.x ||
        ofElement(element, 'scrollTop') !== before.y)
    ) {
      const target =
        element === ofDocument(document, 'scrollingElement')
          ? document
          : element;
      dispatch(target, new Event('scroll', { bubbles: target === document }));
    }
    return { type: 'scrolled' };
  }

  function isVideoElement(node: Element): node is HTMLVideoElement {
    return (
      ofElement(node, 'namespaceURI') === 'http://www.w3.org/1999/xhtml' &&
      ofElement(node, 'localName') === 'video'
    );
  }

  function composedElementsFromPoint(x: number, y: number): Element[] {
    const stack: Element[] = [];
    const seen = new Set<Element>();
    const visitingShadows = new Set<ShadowRoot>();
    const visitRoot = (root: Document | ShadowRoot): void => {
      for (const candidate of rootElementsFromPoint(root, x, y)) {
        if (isLiveOverlayHost(candidate) || seen.has(candidate)) continue;
        const shadow =
          candidate instanceof HTMLElement
            ? chrome.dom.openOrClosedShadowRoot(candidate)
            : null;
        if (shadow !== null && !visitingShadows.has(shadow)) {
          visitingShadows.add(shadow);
          visitRoot(shadow);
          // Chromium's ShadowRoot.elementsFromPoint() includes the host itself
          // at its paint-order position; emit it here only if omitted.
          if (!seen.has(candidate)) {
            seen.add(candidate);
            stack.push(candidate);
          }
          continue;
        }
        seen.add(candidate);
        stack.push(candidate);
      }
    };
    visitRoot(document);
    return stack;
  }

  function isComposedAncestor(ancestor: Element, descendant: Element): boolean {
    for (
      let node: Element | null = parentOf(descendant);
      node !== null;
      node = parentOf(node)
    )
      if (node === ancestor) return true;
    return false;
  }

  function parseCssAlpha(raw: string, isPercent: boolean): number {
    const value = Number(raw);
    if (!Number.isFinite(value)) return 1;
    return isPercent ? value / 100 : value;
  }

  function hasOpaqueBackgroundColor(color: string): boolean {
    if (color === '' || color === 'transparent') return false;
    const rgba =
      /^rgba\(\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*\)$/iu.exec(
        color,
      );
    if (rgba !== null) return parseCssAlpha(rgba[1] ?? '1', false) >= 1;
    const slashAlpha =
      /\/\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%?)\s*\)$/iu.exec(color);
    if (slashAlpha !== null)
      return parseCssAlpha(slashAlpha[1] ?? '1', slashAlpha[2] === '%') >= 1;
    return true;
  }

  function hasOpaqueBackgroundImage(image: string): boolean {
    if (image === '' || image === 'none') return false;
    if (/\b(?:url|image-set)\(/iu.test(image)) return true;
    if (!/(?:repeating-)?(?:linear|radial|conic)-gradient\(/iu.test(image))
      return true;
    // Allow only gradients whose color stops are all translucent (< 1 alpha).
    // Any opaque stop (e.g. `black 60%, transparent 60%`) or unrecognized color
    // is treated conservatively as opaque.
    let translucentStops = 0;
    let remaining = image.replace(
      /rgba\(\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*\)/giu,
      (_match, alpha: string) => {
        if (parseCssAlpha(alpha, false) >= 1) return ' opaque-stop ';
        translucentStops += 1;
        return ' ';
      },
    );
    remaining = remaining.replace(
      /\b(?:rgb|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\([^()]*\/\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%?)\s*\)/giu,
      (_match, alpha: string, percent: string) => {
        if (parseCssAlpha(alpha, percent === '%') >= 1) return ' opaque-stop ';
        translucentStops += 1;
        return ' ';
      },
    );
    if (/\b(?:rgb|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\(/iu.test(remaining))
      return true;
    for (const hex of remaining.matchAll(/#([0-9a-f]{3,8})\b/giu)) {
      const digits = hex[1] ?? '';
      if (digits.length === 4 && Number.parseInt(digits.slice(3), 16) < 0xf) {
        translucentStops += 1;
        continue;
      }
      if (digits.length === 8 && Number.parseInt(digits.slice(6), 16) < 0xff) {
        translucentStops += 1;
        continue;
      }
      return true;
    }
    remaining = remaining.replace(/#[0-9a-f]{3,8}\b/giu, ' ');
    remaining = remaining.replace(/\btransparent\b/giu, () => {
      translucentStops += 1;
      return ' ';
    });
    if (translucentStops === 0) return true;
    const gradientKeywords = new Set([
      'linear-gradient',
      'radial-gradient',
      'conic-gradient',
      'repeating-linear-gradient',
      'repeating-radial-gradient',
      'repeating-conic-gradient',
      'to',
      'top',
      'bottom',
      'left',
      'right',
      'center',
      'at',
      'from',
      'in',
      'shorter',
      'longer',
      'increasing',
      'decreasing',
      'hue',
      'srgb',
      'srgb-linear',
      'lab',
      'oklab',
      'lch',
      'oklch',
      'hsl',
      'hwb',
      'xyz',
      'xyz-d50',
      'xyz-d65',
      'circle',
      'ellipse',
      'closest-side',
      'closest-corner',
      'farthest-side',
      'farthest-corner',
      'calc',
    ]);
    for (const token of remaining.matchAll(/[a-z][a-z-]*/giu)) {
      const word = token[0].toLowerCase();
      if (
        !gradientKeywords.has(word) &&
        !/^(?:px|em|rem|vh|vw|vmin|vmax|ch|ex|cm|mm|in|pt|pc|deg|rad|grad|turn|fr)$/u.test(
          word,
        )
      )
        return true;
    }
    return false;
  }

  function hasTranslucentGroupOpacity(
    node: Element,
    style: CSSStyleDeclaration,
    target: Element,
  ): boolean {
    const own = Number(style.opacity);
    if (!Number.isFinite(own) || own < 1) return true;
    for (
      let ancestor = parentOf(node);
      ancestor !== null && !isComposedAncestor(ancestor, target);
      ancestor = parentOf(ancestor)
    ) {
      const ancestorStyle = styleOf(ancestor);
      if (ancestorStyle.display === 'contents') continue;
      const opacity = Number(ancestorStyle.opacity);
      if (!Number.isFinite(opacity) || opacity < 1) return true;
    }
    return false;
  }

  function isOpaqueCover(
    node: Element,
    style: CSSStyleDeclaration,
    target: Element,
  ): boolean {
    if (style.visibility !== 'visible') return false;
    if (hasTranslucentGroupOpacity(node, style, target)) return false;
    if (isTopLayer(node)) return true;
    if (
      hasReplacedContentImage(
        style,
        ['http:', 'https:', 'data:', 'blob:'],
        true,
      )
    )
      return true;
    if (matchesSelector(node, 'img,canvas,iframe,object,embed,svg,video'))
      return true;
    return (
      hasOpaqueBackgroundColor(style.backgroundColor) ||
      hasOpaqueBackgroundImage(style.backgroundImage)
    );
  }

  function composedChain(node: Element): Element[] {
    const chain: Element[] = [];
    for (
      let current: Element | null = node;
      current !== null;
      current = parentOf(current)
    )
      chain.push(current);
    chain.reverse();
    return chain;
  }

  function topLayerRoot(chain: readonly Element[]): Element | null {
    let root: Element | null = null;
    for (const element of chain) if (isTopLayer(element)) root = element;
    return root;
  }

  function numericZIndex(style: CSSStyleDeclaration): number | null {
    const raw = style.zIndex;
    if (raw === '' || raw === 'auto') return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  }

  function createsStackingContext(
    node: Element,
    style: CSSStyleDeclaration,
    parentStyle: CSSStyleDeclaration | null,
  ): boolean {
    if (parentStyle === null) return true;
    const position = style.position || 'static';
    if (position === 'fixed' || position === 'sticky') return true;
    const z = numericZIndex(style);
    if (z !== null) {
      if (position !== 'static') return true;
      const parentDisplay = parentStyle.display || '';
      if (parentDisplay.includes('flex') || parentDisplay.includes('grid'))
        return true;
    }
    const opacity = Number(style.opacity);
    if (Number.isFinite(opacity) && opacity < 1) return true;
    if (style.isolation === 'isolate') return true;
    const nonEmptyNone = (value: string): boolean =>
      value !== '' && value !== 'none';
    if (
      nonEmptyNone(style.transform) ||
      nonEmptyNone(style.translate) ||
      nonEmptyNone(style.rotate) ||
      nonEmptyNone(style.scale) ||
      nonEmptyNone(style.perspective) ||
      nonEmptyNone(style.filter) ||
      nonEmptyNone(style.backdropFilter) ||
      nonEmptyNone(style.clipPath) ||
      nonEmptyNone(style.maskImage)
    )
      return true;
    if (style.mixBlendMode !== '' && style.mixBlendMode !== 'normal')
      return true;
    const contain = style.contain || '';
    if (/\b(?:layout|paint|strict|content)\b/u.test(contain)) return true;
    const willChange = style.willChange || '';
    if (
      /\b(?:opacity|transform|translate|rotate|scale|perspective|filter|backdrop-filter|clip-path|mask|mask-image|isolation|mix-blend-mode|z-index|position)\b/u.test(
        willChange,
      )
    )
      return true;
    const containerType = style.getPropertyValue('container-type');
    if (/\b(?:size|inline-size)\b/u.test(containerType)) return true;
    return isTopLayer(node);
  }

  function stackingContextRank(style: CSSStyleDeclaration): {
    readonly bucket: number;
    readonly z: number;
  } {
    const z = numericZIndex(style);
    if (z !== null && z < 0) return { bucket: 1, z };
    if (z !== null && z > 0) return { bucket: 4, z };
    return { bucket: 3, z: 0 };
  }

  function composedTreeOrder(first: Element, second: Element): number {
    if (first === second) return 0;
    const aChain = composedChain(first);
    const bChain = composedChain(second);
    let shared = 0;
    while (
      shared < aChain.length &&
      shared < bChain.length &&
      aChain[shared] === bChain[shared]
    )
      shared += 1;
    if (shared === aChain.length) return -1;
    if (shared === bChain.length) return 1;
    const a = aChain[shared];
    const b = bChain[shared];
    if (a === undefined || b === undefined) return 0;
    if (rootOf(a) === rootOf(b)) {
      const pos = Node.prototype.compareDocumentPosition.call(a, b);
      if ((pos & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) return -1;
      if ((pos & Node.DOCUMENT_POSITION_PRECEDING) !== 0) return 1;
    }
    return 0;
  }

  function positionedBelow(
    chain: readonly Element[],
    ancestor: Element | undefined,
    preferDeepest: boolean,
  ): Element | null {
    const start = ancestor === undefined ? 0 : chain.indexOf(ancestor) + 1;
    if (start <= 0 && ancestor !== undefined) return null;
    let found: Element | null = null;
    for (let i = start; i < chain.length; i += 1) {
      const element = chain[i];
      if (element === undefined) continue;
      if ((styleOf(element).position || 'static') !== 'static') {
        if (!preferDeepest) return element;
        found = element;
      }
    }
    return found;
  }

  // Returns true when `second` paints in front of `first` under CSS stacking
  // context and composed tree rules (including across shadow boundaries).
  // Distinct top-layer elements cannot be ordered from DOM position alone, so
  // they fail closed as potentially covering.
  function paintsAfter(first: Element, second: Element): boolean {
    if (first === second) return false;
    const firstChain = composedChain(first);
    const secondChain = composedChain(second);
    const firstTop = topLayerRoot(firstChain);
    const secondTop = topLayerRoot(secondChain);
    if (firstTop !== secondTop) {
      if (firstTop === null) return true;
      if (secondTop === null) return false;
      return true;
    }
    const buildContexts = (chain: readonly Element[]): Element[] => {
      const contexts: Element[] = [];
      let parentStyle: CSSStyleDeclaration | null = null;
      for (const element of chain) {
        const style = styleOf(element);
        if (createsStackingContext(element, style, parentStyle))
          contexts.push(element);
        parentStyle = style;
      }
      return contexts;
    };
    const firstContexts = buildContexts(firstChain);
    const secondContexts = buildContexts(secondChain);
    let shared = 0;
    while (
      shared < firstContexts.length &&
      shared < secondContexts.length &&
      firstContexts[shared] === secondContexts[shared]
    )
      shared += 1;
    const common = shared > 0 ? firstContexts[shared - 1] : undefined;
    const firstSub = firstContexts[shared];
    const secondSub = secondContexts[shared];

    if (firstSub !== undefined || secondSub !== undefined) {
      const rankSide = (
        node: Element,
        chain: readonly Element[],
        sub: Element | undefined,
      ): {
        readonly node: Element;
        readonly bucket: number;
        readonly z: number;
      } => {
        if (sub !== undefined)
          return { node: sub, ...stackingContextRank(styleOf(sub)) };
        if (node === common) return { node, bucket: 0, z: 0 };
        const positioned = positionedBelow(chain, common, true);
        if (positioned !== null) return { node: positioned, bucket: 3, z: 0 };
        return { node, bucket: 2, z: 0 };
      };
      const a = rankSide(first, firstChain, firstSub);
      const b = rankSide(second, secondChain, secondSub);
      if (a.bucket !== b.bucket) return b.bucket > a.bucket;
      if (a.z !== b.z) return b.z > a.z;
      return composedTreeOrder(a.node, b.node) < 0;
    }

    // Neither node enters a distinct sub-stacking-context below `common`.
    let lcaIndex = 0;
    while (
      lcaIndex < firstChain.length &&
      lcaIndex < secondChain.length &&
      firstChain[lcaIndex] === secondChain[lcaIndex]
    )
      lcaIndex += 1;
    const lca = lcaIndex > 0 ? firstChain[lcaIndex - 1] : undefined;
    if (first === lca) return true;
    if (second === lca) return false;
    const aPos = positionedBelow(firstChain, lca, false);
    const bPos = positionedBelow(secondChain, lca, false);
    const aBucket = aPos === null ? 2 : 3;
    const bBucket = bPos === null ? 2 : 3;
    if (aBucket !== bBucket) return bBucket > aBucket;
    return composedTreeOrder(aPos ?? first, bPos ?? second) < 0;
  }

  function checkCapturedLayerPaint(
    capturedPaints: ReadonlyMap<number, string>,
    node: Element,
    style: CSSStyleDeclaration,
  ): void {
    const capturedPaint = capturedPaints.get(identify(node));
    if (capturedPaint !== undefined && capturedPaint !== paintSignature(style))
      throw new StaleSourceReferenceError(
        'The pictured layers at this point changed. See the page again.',
      );
  }

  function findLiveOpaqueCoverError(
    live: readonly LivePointLayer[],
    target: Element,
    x: number,
    y: number,
    onLayer?: (node: Element, style: CSSStyleDeclaration) => void,
  ): string | null {
    const hitStack = composedElementsFromPoint(x, y);
    const targetInHitStack = hitStack.includes(target);
    for (const layer of hitStack) {
      if (layer === target) break;
      if (isComposedAncestor(layer, target) && !paintsAfter(target, layer))
        continue;
      if (!targetInHitStack && !paintsAfter(target, layer)) continue;
      const layerStyle = styleOf(layer);
      onLayer?.(layer, layerStyle);
      if (isOpaqueCover(layer, layerStyle, target))
        return 'The pictured video is covered by another element.';
    }
    for (const { node, style } of live) {
      if (node === target || style.pointerEvents !== 'none') continue;
      if (!paintsAfter(target, node)) continue;
      onLayer?.(node, style);
      if (!isOpaqueCover(node, style, target)) continue;
      const clipPath = style.clipPath.trim();
      if (clipPath !== '' && clipPath !== 'none')
        return 'Cannot confirm whether the pictured video is covered by a clipped element.';
      return 'The pictured video is covered by another element.';
    }
    return null;
  }

  function assertNotOpaqueCovered(
    validated: ValidatedPointLayers,
    target: Element,
    x: number,
    y: number,
  ): void {
    const error = findLiveOpaqueCoverError(
      validated.live,
      target,
      x,
      y,
      (node, style) => {
        checkCapturedLayerPaint(validated.capturedPaints, node, style);
      },
    );
    if (error !== null) throw new Error(error);
  }

  function assertVideoUnchanged(
    node: Element,
    expectedFingerprint: string,
  ): void {
    if (
      !ofNode(node, 'isConnected') ||
      ofNode(node, 'ownerDocument') !== document ||
      fingerprint(node) !== expectedFingerprint
    )
      throw new StaleSourceReferenceError(
        'The pictured video changed. See the page again.',
      );
  }

  function assertVideoContainsPoint(
    reference: ElementReference,
    x: number,
    y: number,
  ): void {
    assertVideoUnchanged(reference.node, reference.fingerprint);
    if (!reference.descriptor.rects.some((rect) => containsPoint(rect, x, y)))
      throw new StaleSourceReferenceError(
        'The pictured video moved. See the page again.',
      );
    if (
      !visibleReferenceRects(reference.node).some((rect) =>
        containsPoint(rect, x, y),
      )
    )
      throw new StaleSourceReferenceError(
        'The pictured video moved. See the page again.',
      );
  }

  function findCapturedVideoAtPoint(
    capture: DocumentCapture,
    x: number,
    y: number,
  ): {
    readonly reference: ElementReference;
    readonly video: HTMLVideoElement;
  } {
    const candidates: {
      readonly reference: ElementReference;
      readonly video: HTMLVideoElement;
    }[] = [];
    for (const reference of capture.nodes.values()) {
      if (!isVideoElement(reference.node)) continue;
      if (!reference.descriptor.rects.some((rect) => containsPoint(rect, x, y)))
        continue;
      assertVideoUnchanged(reference.node, reference.fingerprint);
      if (
        !visibleReferenceRects(reference.node).some((rect) =>
          containsPoint(rect, x, y),
        )
      )
        continue;
      candidates.push({ reference, video: reference.node });
    }
    const [selected, second] = candidates;
    if (selected === undefined)
      throw new Error('The pictured point is not on a video.');
    if (second !== undefined)
      throw new Error(
        'Multiple overlapping videos are pictured at this point.',
      );
    return selected;
  }

  function resolveVideoTarget(
    command: {
      readonly captureId: string;
      readonly elementId: number;
      readonly x: number;
      readonly y: number;
    },
    coverMode: VideoCoverMode,
  ): {
    readonly video: HTMLVideoElement;
    readonly fingerprint: string;
    readonly covered: boolean;
  } {
    const capture = owned('ventriloMeasuredPage');
    if (capture?.id !== command.captureId)
      throw new StaleSourceReferenceError(
        'This view is stale. See the page again.',
      );
    requireBatchLifetime(capture);
    if (capture.width !== innerWidth || capture.height !== innerHeight)
      throw new StaleSourceReferenceError(
        'The pictured viewport changed. See the page again.',
      );
    for (const region of capture.unavailable)
      if (
        containsPoint(region.rect, command.x, command.y) &&
        containsPoint(region.clip, command.x, command.y)
      )
        throw new UnavailableRegionError(region.reason);
    const reference = capture.nodes.get(command.elementId);
    if (reference === undefined || !isVideoElement(reference.node))
      throw new Error('The pictured point is not on a video.');
    assertVideoContainsPoint(reference, command.x, command.y);
    const video = reference.node;
    if (coverMode === 'reject-strict') {
      const validated = validatePointLayers(capture, command.x, command.y);
      const hit = interactionTarget(command.x, command.y);
      if (hit !== video) {
        const hitRef = [...capture.nodes.values()].find(
          (candidate) => candidate.node === hit,
        );
        if (
          hitRef === undefined ||
          !ofNode(hit, 'isConnected') ||
          fingerprint(hit) !== hitRef.fingerprint
        )
          throw new StaleSourceReferenceError(
            'The pictured point no longer hits the same element. See the page again.',
          );
      }
      requireEnabled(hit);
      assertNotOpaqueCovered(validated, video, command.x, command.y);
      return { video, fingerprint: reference.fingerprint, covered: false };
    }
    const { live } = livePointLayers(command.x, command.y);
    const coverError = findLiveOpaqueCoverError(
      live,
      video,
      command.x,
      command.y,
    );
    if (coverMode === 'reject-live' && coverError !== null)
      throw new Error(coverError);
    return {
      video,
      fingerprint: reference.fingerprint,
      covered: coverError !== null,
    };
  }

  function revalidateLiveVideo(
    video: HTMLVideoElement,
    admittedSrc: string,
    admittedFingerprint: string,
    x: number,
    y: number,
  ): string | null {
    if (
      !ofNode(video, 'isConnected') ||
      ofNode(video, 'ownerDocument') !== document ||
      video.currentSrc !== admittedSrc ||
      fingerprint(video) !== admittedFingerprint
    )
      return 'The pictured video changed while sampling.';
    // Call `livePointLayers` first so cached layout measurements are reset
    // before checking live bounds.
    const currentLive = livePointLayers(x, y).live;
    if (!visibleReferenceRects(video).some((rect) => containsPoint(rect, x, y)))
      return 'The pictured video moved while sampling.';
    return findLiveOpaqueCoverError(currentLive, video, x, y);
  }

  function isVideoConnected(video: HTMLVideoElement): boolean {
    return (
      ofNode(video, 'isConnected') &&
      ofNode(video, 'ownerDocument') === document
    );
  }

  function isVideoUnchanged(
    video: HTMLVideoElement,
    expectedFingerprint: string,
  ): boolean {
    return (
      isVideoConnected(video) && fingerprint(video) === expectedFingerprint
    );
  }

  const videoHost: VideoPageHost = {
    resolveVideoTarget,
    revalidateLiveVideo,
    isVideoConnected,
    isVideoUnchanged,
    markInputInvoked: () => {
      inputState.invoked = true;
    },
    discardCapture,
    videoLoadingError: (message) => new VideoLoadingError(message),
  };

  // The element a key goes to: the pictured editor, else the nearest ancestor
  // that takes focus, else the pictured element itself, whose events still
  // bubble to document-level handlers.
  function keyOwner(hit: Element): Element {
    const editor = editableHost(hit);
    if (editor !== null) return editor;
    for (let node: Element | null = hit; node !== null; node = parentOf(node)) {
      if (!(node instanceof HTMLElement || node instanceof SVGElement))
        continue;
      const tabIndex =
        node instanceof HTMLElement
          ? ofHTMLElement(node, 'tabIndex')
          : node.tabIndex;
      if (tabIndex >= 0 || hasAttribute(node, 'tabindex')) return node;
    }
    return hit;
  }

  // HTML's "field that blocks implicit submission": the input types in which
  // Enter submits the form.
  function blocksImplicitSubmission(
    control: Element,
  ): control is HTMLInputElement {
    return (
      control instanceof HTMLInputElement &&
      [
        'text',
        'search',
        'url',
        'tel',
        'email',
        'password',
        'date',
        'month',
        'week',
        'time',
        'datetime-local',
        'number',
      ].includes(control.type)
    );
  }

  // HTML implicit submission: Enter in a single-line field activates the form's
  // default button, the first submit button in tree order, and does nothing
  // when that button is disabled. A form without one is submitted only when at
  // most one of its fields blocks implicit submission.
  function submitImplicitly(field: HTMLInputElement): void {
    const form = field.form;
    if (form === null) return;
    const root = rootOf(form);
    if (!(root instanceof Document || root instanceof ShadowRoot)) return;
    let blocking = 0;
    // form.elements omits image buttons, which are submit buttons, so the
    // form's controls are read from its tree in order by their form owner.
    for (const control of queryRootAll(root, 'button, input')) {
      if (
        !(
          control instanceof HTMLButtonElement ||
          control instanceof HTMLInputElement
        ) ||
        control.form !== form
      )
        continue;
      if (control.type === 'submit' || control.type === 'image') {
        if (isEnabled(control)) control.click();
        return;
      }
      if (blocksImplicitSubmission(control)) blocking += 1;
    }
    if (blocking <= 1) HTMLFormElement.prototype.requestSubmit.call(form);
  }

  // An untrusted key event has no default action, so the ones this runtime can
  // reproduce are performed here, after an uncancelled keydown.
  function keyDefault(recipient: Element, key: PageKey): void {
    const editor = editableHost(recipient);
    const editable =
      editor !== null && !(isTextControl(editor) && editor.readOnly);
    if (key === 'Backspace' || key === 'Delete') {
      if (
        editable &&
        !docExecCommand(
          document,
          key === 'Backspace' ? 'delete' : 'forwardDelete',
        )
      )
        throw new Error(
          `${key} was sent, but the editor did not perform its deletion.`,
        );
      return;
    }
    if (key !== 'Enter') return;
    if (recipient instanceof HTMLInputElement) {
      if (['submit', 'image', 'reset', 'button'].includes(recipient.type))
        recipient.click();
      else if (blocksImplicitSubmission(recipient)) submitImplicitly(recipient);
      return;
    }
    if (editor !== null) {
      const inserted =
        !editable ||
        (editor instanceof HTMLTextAreaElement
          ? docExecCommand(document, 'insertText', false, '\n')
          : docExecCommand(document, 'insertParagraph'));
      if (!inserted)
        throw new Error(
          'Enter was sent, but the editor did not insert its line break.',
        );
      return;
    }
    if (
      recipient instanceof HTMLButtonElement ||
      (recipient instanceof HTMLAnchorElement && recipient.href !== '') ||
      (recipient instanceof HTMLElement &&
        ofElement(recipient, 'localName') === 'summary')
    )
      HTMLElement.prototype.click.call(recipient);
  }

  // Only the already focused, accessible initial blank document can act
  // as a proxy. A navigated frame must use normal pictured frame routing.
  function editingProxy(frame: HTMLIFrameElement) {
    const doc = frame.contentDocument;
    if (
      doc === null ||
      !ofNode(frame, 'isConnected') ||
      ofNode(frame, 'ownerDocument') !== document ||
      ofDocument(doc, 'URL') !== 'about:blank' ||
      ofDocument(doc, 'designMode') === 'on'
    )
      return null;
    const realm = ofDocument(doc, 'defaultView');
    const editor = ofDocument(doc, 'activeElement');
    if (
      realm === null ||
      !(editor instanceof realm.HTMLElement) ||
      ofNode(editor, 'ownerDocument') !== doc ||
      !ofNode(editor, 'isConnected') ||
      !ofHTMLElement(editor, 'isContentEditable') ||
      attributeOf(editor, 'role') !== 'textbox'
    )
      return null;
    return { editor, realm, frame, doc };
  }

  function editorCanvas(
    hit: Element,
    live: readonly LivePointLayer[],
    retainedFrame: HTMLIFrameElement | null,
  ): number | undefined {
    for (let node: Element | null = hit; node !== null; node = parentOf(node)) {
      withinBudget();
      if (
        isControl(node, styleOf(node)) ||
        matchesSelector(node, '[contenteditable],[aria-modal="true"]')
      )
        return undefined;
    }
    const canvases = live.filter(
      (layer) => layer.node instanceof HTMLCanvasElement,
    );
    const [canvas] = canvases;
    if (canvas === undefined || canvases.length !== 1) return undefined;
    const container = ofNode(canvas.node, 'parentElement');
    if (
      container === null ||
      container === ofDocument(document, 'body') ||
      container === ofDocument(document, 'documentElement') ||
      !Node.prototype.contains.call(container, hit) ||
      (retainedFrame !== null &&
        !Node.prototype.contains.call(container, retainedFrame))
    )
      return undefined;
    return identify(canvas.node);
  }

  function editorTarget(
    hit: Element,
    x: number,
    y: number,
    binding: ClickTransition | undefined,
    live: readonly LivePointLayer[],
  ) {
    const active = focusedElement();
    if (active instanceof HTMLIFrameElement) {
      const proxy = editingProxy(active);
      if (
        binding?.proxy !== undefined &&
        proxy !== null &&
        Date.now() < binding.untilMs &&
        x === binding.x &&
        y === binding.y &&
        identify(hit) === binding.hitIdentity &&
        activationState(hit) === binding.hitFingerprint &&
        identify(active) === binding.focusIdentity &&
        identify(proxy.editor) === binding.proxy.editor &&
        identify(proxy.doc) === binding.proxy.document &&
        editorCanvas(hit, live, binding.proxy.activated ? null : active) ===
          binding.proxy.canvas
      ) {
        requireEnabled(active);
        requireOrdinaryInput(active);
        const { editor } = proxy;
        if (
          hasSensitiveEditableDescendant(editor, proxy.realm) ||
          isCssMaskedEditable(editor, undefined, proxy.realm.HTMLElement)
        )
          throw new SensitiveFieldError(
            'This editor requires manual entry in Chrome.',
          );
        return proxy;
      }
    } else if (
      active !== null &&
      active === editableHost(hit) &&
      !isTextControl(active)
    ) {
      return { editor: active, realm: window, frame: null, doc: document };
    }
    throw new StaleSourceReferenceError(
      'No matching focused editor. Click its visible text and use the same point on the new view.',
    );
  }

  function editorEvent(
    command: Extract<PageCommand, { type: 'press-key' }>,
    key: Exclude<PressKeyInput['key'], string>,
  ): Extract<PageResult, { type: 'key-pressed' }> {
    const { captureId, x, y, editorClick } = command;
    const { reference, validated } = pointReferenceWithLayers(command);
    const hit = reference.node;
    if (hit instanceof HTMLIFrameElement)
      throw new Error('The frame must be routed before a key press.');
    requireOrdinaryInput(hit);
    const { editor, realm, frame, doc } =
      'paste' in key || key.focused_editor === true
        ? editorTarget(hit, x, y, editorClick, validated.live)
        : { editor: keyOwner(hit), realm: window, frame: null, doc: document };
    if (
      editor instanceof HTMLSelectElement ||
      editor instanceof HTMLIFrameElement
    )
      throw new Error('This control does not support page shortcuts.');
    requireOrdinaryInput(editor);
    requireEnabled(editor);
    const options = { bubbles: true, composed: true, cancelable: true };
    if ('paste' in key) {
      const data = new realm.DataTransfer();
      data.setData('text/plain', key.paste);
      const event = new realm.ClipboardEvent('paste', {
        ...options,
        clipboardData: data,
      });
      inputState.invoked = true;
      consumeInputCapture(captureId);
      // An application may handle paste without cancelling it. Never insert
      // again based on dispatchEvent's return value.
      dispatch(editor, event);
    } else {
      const upper = key.shortcut.toUpperCase();
      const code = upper.charCodeAt(0);
      const init = {
        ...options,
        view: realm,
        key: key.shift === true ? upper : key.shortcut,
        code: (code < 65 ? 'Digit' : 'Key') + upper,
        keyCode: code,
        which: code,
        metaKey: key.meta === true,
        ctrlKey: key.ctrl === true,
        shiftKey: key.shift === true,
        altKey: key.alt === true,
      };
      inputState.invoked = true;
      consumeInputCapture(captureId);
      const up = new realm.KeyboardEvent('keyup', init);
      withFieldFocus(editor, () =>
        dispatch(editor, new realm.KeyboardEvent('keydown', init)),
      );
      resolveStyle();
      if (
        !ofNode(editor, 'isConnected') ||
        ofNode(editor, 'ownerDocument') !== doc ||
        (key.focused_editor === true &&
          (frame === null
            ? focusedElement() !== editor || editableHost(editor) !== editor
            : focusedElement() !== frame ||
              frame.contentDocument !== doc ||
              editingProxy(frame)?.editor !== editor))
      )
        throw new StaleSourceReferenceError(
          'The shortcut target changed after keydown. Keyup was not sent.',
        );
      withFieldFocus(editor, () => dispatch(editor, up));
    }
    return { type: 'key-pressed' };
  }

  function pressKey(
    command: Extract<PageCommand, { type: 'press-key' }>,
  ): Extract<PageResult, { type: 'key-pressed' }> {
    if (typeof command.key !== 'string')
      return editorEvent(command, command.key);
    let hit: Element;
    if (command.follow === true) {
      const capture = owned('ventriloMeasuredPage');
      if (capture?.id !== command.captureId)
        throw new StaleSourceReferenceError(
          'This view is stale. See the page again.',
        );
      requireBatchLifetime(capture);
      const previous = capture.nodes.get(command.elementId)?.node;
      if (
        previous === undefined ||
        !ofNode(previous, 'isConnected') ||
        ofNode(previous, 'ownerDocument') !== document
      )
        throw new StaleSourceReferenceError(
          "The previous step's target left the page. The key was not sent.",
        );
      hit = previous;
    } else hit = pointReference(command).node;
    if (hit instanceof HTMLIFrameElement)
      throw new Error('The frame must be routed before a key press.');
    let recipient = keyOwner(hit);
    // A batch click outside an editor may have moved focus. To a light-tree
    // ancestor or descendant of the element under the click, the key follows
    // it: that element was pictured. Anywhere else, as to a menu or dialog the
    // click opened, is a control this view never pictured: the key is not sent
    // to it, and not sent to the clicked element either, which would take that
    // focus back. A sibling inside one component, or an input inside a shadow
    // root, is refused the same way; nothing here defines a wider "control".
    // Focus the click left where it was says nothing.
    const focused = focusedElement();
    if (
      command.afterClick !== undefined &&
      focused !== null &&
      focused !== ofDocument(document, 'body') &&
      identify(focused) !== command.afterClick.focusBefore
    ) {
      if (
        !Node.prototype.contains.call(hit, focused) &&
        !Node.prototype.contains.call(focused, hit)
      )
        throw new StaleSourceReferenceError(
          'The click moved focus to a control this view did not picture. The key was not sent; see the page again.',
        );
      recipient = focused;
    }
    if (recipient instanceof HTMLIFrameElement)
      throw new Error('Focus is inside a frame this key cannot follow.');
    if (recipient instanceof HTMLSelectElement)
      throw new Error(
        'Native select menus require browser input that this key path does not support.',
      );
    // Adoption into another document preserves isConnected. No later part
    // of a key may follow the recipient there, even its release.
    function requireKeyDocument(): void {
      if (ofNode(recipient, 'ownerDocument') !== document)
        throw new StaleSourceReferenceError(
          'The key target changed documents. Remaining events were not sent.',
        );
    }
    requireKeyDocument();
    requireOrdinaryInput(hit);
    requireOrdinaryInput(recipient);
    requireEnabled(recipient);
    // These keys edit at the caret, which only a click or write has placed.
    const editor = editableHost(recipient);
    if (editor !== null && editor !== recipient) requireOrdinaryInput(editor);
    if (
      editor !== null &&
      focused !== recipient &&
      (command.key === 'Backspace' ||
        command.key === 'Delete' ||
        (command.key === 'Enter' && !(editor instanceof HTMLInputElement)))
    )
      throw new Error(
        'This editor does not own focus, so the key has no caret to act at. Click or write it first.',
      );
    const codes: Record<PageKey, number> = {
      Enter: 13,
      Escape: 27,
      Backspace: 8,
      Delete: 46,
      ArrowUp: 38,
      ArrowDown: 40,
      ArrowLeft: 37,
      ArrowRight: 39,
      Home: 36,
      End: 35,
      PageUp: 33,
      PageDown: 34,
    };
    // Chrome honours the legacy keyCode and which members of the dictionary;
    // pages still read them. Each of these keys has the same key and code.
    const init = {
      key: command.key,
      code: command.key,
      keyCode: codes[command.key],
      which: codes[command.key],
      view: window,
      bubbles: true,
      cancelable: true,
      composed: true,
    };
    inputState.invoked = true;
    consumeInputCapture(command.captureId, command.retainCapture);
    if (
      (recipient instanceof HTMLElement || recipient instanceof SVGElement) &&
      focusedElement() !== recipient
    ) {
      // Focus handlers run before the key. One that covers, moves or replaces
      // what is at the point leaves a target the view never pictured.
      const { x, y } = command;
      const layers = livePointSignature(x, y);
      const under = hitAtPoint(x, y);
      const toFocus = recipient;
      withFieldFocus(toFocus, () => {
        focusElement(toFocus);
      });
      requireKeyDocument();
      if (isTextControl(recipient) && focusedElement() !== recipient)
        throw new StaleSourceReferenceError(
          'The field did not take focus. The key was not sent.',
        );
      if (
        !ofNode(recipient, 'isConnected') ||
        hitAtPoint(x, y) !== under ||
        livePointSignature(x, y) !== layers
      )
        throw new StaleSourceReferenceError(
          'Focusing the key target changed the page at its point. The key was not sent; see the page again.',
        );
    }
    requireEnabled(recipient);
    requireOrdinaryInput(recipient);
    const liveEditor = editableHost(recipient);
    if (liveEditor !== null && liveEditor !== recipient)
      requireOrdinaryInput(liveEditor);
    const ownsFocus = focusedElement() === recipient;
    function sendKey(event: KeyboardEvent): boolean {
      requireKeyDocument();
      return withFieldFocus(recipient, () => dispatch(recipient, event));
    }
    let allowed = sendKey(new KeyboardEvent('keydown', init));
    // Only a key that produces a character has a keypress: Enter, here.
    if (
      allowed &&
      command.key === 'Enter' &&
      ofNode(recipient, 'isConnected') &&
      (!ownsFocus || focusedElement() === recipient)
    )
      allowed = sendKey(
        new KeyboardEvent('keypress', { ...init, charCode: 13 }),
      );
    resolveStyle();
    requireKeyDocument();
    // A handler that moved focus or removed the control took the key over.
    if (
      allowed &&
      ownsFocus &&
      ofNode(recipient, 'isConnected') &&
      focusedElement() === recipient
    )
      withFieldFocus(recipient, () => {
        keyDefault(recipient, init.key);
      });
    if (ofNode(recipient, 'isConnected'))
      sendKey(new KeyboardEvent('keyup', init));
    return { type: 'key-pressed' };
  }

  try {
    requireCaptureBuild();
    switch (command.type) {
      case 'begin-find':
        beginFind(command.findId, command.untilMs);
        return {
          type: 'find-begun',
          frameCount: currentFind(command.findId).binding.references.size,
          publicationId: currentFind(command.findId).publicationId,
        };
      case 'inspect-find-scope': {
        const session = currentFind(command.findId);
        const current = snapshotFrameOwners();
        const unaccountedOwners =
          current.unsupportedOwners +
          [...current.owners].filter(
            ([owner, child]) => session.binding.owners.get(owner) !== child,
          ).length;
        return { type: 'find-scope', unaccountedOwners };
      }
      case 'find-children': {
        const session = currentFind(command.findId);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            session.binding.ready,
            session.interrupted,
            new Promise<void>((resolve) => {
              timer = window.setTimeout(
                resolve,
                Math.min(1000, Math.max(1, session.untilMs - Date.now())),
              );
            }),
          ]);
          currentFind(command.findId);
          return {
            type: 'find-children',
            frameOwners: describeFrameOwners(session.binding),
          };
        } finally {
          window.clearTimeout(timer);
          session.binding.stopListening();
        }
      }
      case 'validate-find-child': {
        const session = currentFind(command.findId);
        const owner = session.binding.references.get(command.elementId);
        if (
          owner === undefined ||
          owner === null ||
          !owner.isConnected ||
          owner.contentWindow !== session.binding.owners.get(owner) ||
          session.binding.unavailable.has(owner) ||
          session.binding.identities.get(owner) !== command.nonce
        )
          throw new StaleSourceReferenceError(
            'The find ancestor no longer owns the bound child.',
          );
        return { type: 'validated' };
      }
      case 'find-text':
        return await findTextInDocument(command.findId, command.query);
      case 'inspect-find-match':
        return inspectFind(currentFind(command.findId));
      case 'release-find': {
        const session = owned('ventriloFindSession');
        if (session !== undefined && session.id !== command.findId)
          throw new Error('The find cleanup owner changed.');
        session?.dispose();
        return { type: 'find-released' };
      }
      case 'begin-observation':
        beginObservation(command.captureId, command.untilMs);
        return {
          type: 'observed',
          changed: null,
        };
      case 'begin-monitor-capture':
        beginMonitorCapture(command.leaseId, command.untilMs);
        return { type: 'monitor-capture-begun' };
      case 'end-monitor-capture': {
        const lease = owned('ventriloMonitorCaptureLease');
        if (lease?.id !== command.leaseId)
          throw new Error('The monitor capture lease expired or changed.');
        lease.dispose(true);
        return { type: 'monitor-capture-ended' };
      }
      case 'sample-observation':
        return {
          type: 'observed',
          changed: sampleObservation(command.captureId),
        };
      case 'bind-frames':
        bindFrames(command.captureId);
        return { type: 'frames-bound' };
      case 'end-observation':
        return await endObservation(command.captureId);
      case 'capture': {
        const observation = currentObservation(command.captureId);
        observation.captureStarted = true;
        return {
          type: 'captured',
          page: collect(command.captureId, command.settling),
        };
      }
      case 'capture-status': {
        const capture = owned('ventriloMeasuredPage');
        if (capture?.id !== command.captureId)
          throw new StaleSourceReferenceError(
            'The captured document changed during rendering.',
          );
        requireBatchLifetime(capture);
        return {
          type: 'capture-status',
          settling: sampleView() === capture.signature ? 'settled' : 'changing',
        };
      }
      case 'release-capture': {
        const capture = owned('ventriloMeasuredPage');
        if (capture !== undefined && capture.id !== command.captureId)
          throw new StaleSourceReferenceError(
            'The retained batch capture changed before cleanup.',
          );
        capture?.release();
        return { type: 'capture-released' };
      }
      case 'target':
        return targetAtPoint(command);
      case 'resolve-control':
        return resolveControl(command);
      case 'resolve-live-control':
        return await resolveLiveControl(command);
      case 'frame':
        return frameGeometry(
          sourceReference(command.captureId, command.elementId).node,
        );
      case 'validate': {
        const { reference, validated } = pointReferenceWithLayers(command);
        if (command.rejectOpaqueCover === true)
          assertNotOpaqueCovered(
            validated,
            reference.node,
            command.x,
            command.y,
          );
        if (command.retainUntilMs !== undefined)
          retainBatchCapture(command.captureId, command.retainUntilMs);
        return { type: 'validated' };
      }
      case 'validate-focused-frame': {
        const frame = pointReference(command).node;
        if (!(frame instanceof HTMLIFrameElement) || !hasEditorFocus(frame))
          throw new StaleSourceReferenceError(
            'The pictured frame no longer owns focus for writing.',
          );
        return { type: 'validated' };
      }
      case 'click':
        return clickPoint(command);
      case 'complete-click':
        return {
          type: 'click-completed',
          activation: completeClick(command.captureId, command.transition),
        };
      case 'drag':
        return await dragPoint(command);
      case 'scroll':
        return scrollPoint(command);
      case 'seek-video':
        return await video.seekVideo(videoHost, command);
      case 'inspect-video':
        return await video.inspectVideo(videoHost, command);
      case 'sample-video':
        return await video.sampleVideo(videoHost, command);
      case 'press-key':
        return pressKey(command);
      case 'prepare-write':
        return prepareWrite(command);
      case 'validate-write':
        writeTarget(command);
        return { type: 'validated' };
      case 'validate-native-write': {
        const editor = writeTarget(command);
        if (!isTextControl(editor))
          throw new UnsupportedEditingSurfaceError(
            'Field batches require native selectable text fields.',
          );
        retainBatchCapture(command.captureId, command.untilMs);
        return { type: 'native-write-validated' };
      }
      case 'write':
        return write(command);
      case 'prepare-upload':
        return prepareUpload(command);
      case 'release-upload':
        return releaseUpload(command.id);
      case 'upload-file':
        return uploadFile(command);
    }
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    let rejection: string | null = null;
    if (!inputState.invoked) {
      rejection = 'input-not-dispatched';
      if (cause instanceof UnsupportedEditingSurfaceError)
        rejection = 'unsupported-editing-surface';
      if (cause instanceof SensitiveFieldError)
        rejection = 'sensitive-entry-required';
      if (cause instanceof UnsupportedUploadSurfaceError)
        rejection = 'unsupported-upload-surface';
      if (cause instanceof StaleSourceReferenceError) rejection = 'stale-view';
      if (cause instanceof CaptureRefreshRequiredError)
        rejection = 'content-refresh-required';
      if (cause instanceof UnavailableRegionError)
        rejection = 'unavailable-region';
      if (cause instanceof VideoLoadingError) rejection = 'video-loading';
    }
    return {
      type: 'error',
      error: detail,
      rejection,
      ...(cause instanceof SensitiveFieldError ? { privateEntry: true } : {}),
    };
  }
}
