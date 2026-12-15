// Top-document isolated-world controller for the live Ventrilo tab indicator
// and persistent cursor. Bundled as an IIFE (`dom-capture/live-overlay-page.js`)
// so it can directly reuse the shared pointer artwork and motion parameters.

import {
  placePointer,
  pointerArt,
  pointerMotion,
  type Point,
} from '../agent-pointer.ts';
import { contentRuntimeBuild } from './build.ts';
import {
  createDocumentElement,
  ofDocument,
  ofElement,
  ofHTMLElement,
  ofNode,
} from './element-members.ts';
import type {
  LiveOverlayApplyOutcome,
  LiveOverlayCommand,
  LiveOverlayController,
  LiveOverlayStopRequest,
} from './messages.ts';

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const SVG_NS = 'http://www.w3.org/2000/svg';
const DEFAULT_LABEL = 'Working';
const STOP_FAILURE_NOTICE = "Couldn't stop — check Monitor";
const STOP_UNAVAILABLE_NOTICE = 'Stop unavailable here — use Monitor';
const FAILURE_NOTICE_MIN_MS = 10_000;
const MIN_IDLE_MS = 1;
const MAX_IDLE_MS = 10 * 60_000;
const LIVE_POINTER_BUDGET_MS = 1_200;
const APPEAR_DURATION_MS = 220;
const APPEAR_EASING = 'cubic-bezier(0.45, 0, 0.2, 1)';

const OVERLAY_CSS = `
:host {
  all: initial;
  position: fixed;
  inset: 0;
  display: block;
  contain: layout style;
  overflow: visible;
  pointer-events: none !important;
  z-index: 2147483647;
}
@media print {
  :host, .frame, .pill, .cursor-layer {
    display: none !important;
  }
}
.frame {
  position: fixed;
  inset: 0;
  pointer-events: none !important;
  box-shadow:
    inset 0 0 0 2px rgba(124, 58, 237, 0.45),
    inset 0 0 18px rgba(124, 58, 237, 0.12);
}
.pill {
  position: fixed;
  top: 10px;
  left: 0;
  right: 0;
  margin-inline: auto;
  width: fit-content;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  max-width: min(400px, calc(100vw - 24px));
  padding: 4px 6px 4px 10px;
  border-radius: 999px;
  border: 1px solid rgba(124, 58, 237, 0.28);
  background: rgba(24, 24, 27, 0.94);
  color: #fafafa;
  font: 500 12px/1.25 -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
  letter-spacing: -0.01em;
  box-shadow:
    0 4px 14px rgba(15, 23, 42, 0.2),
    0 0 0 1px rgba(255, 255, 255, 0.08) inset;
  white-space: nowrap;
  user-select: none;
  pointer-events: none !important;
}
.dot {
  width: 7px;
  height: 7px;
  flex: none;
  border-radius: 999px;
  background: #a78bfa;
  box-shadow: 0 0 0 2px rgba(139, 92, 246, 0.3);
}
.label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.stop-btn {
  all: unset;
  box-sizing: border-box;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-block-size: 24px;
  min-inline-size: 24px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid rgba(248, 113, 113, 0.42);
  background: rgba(220, 38, 38, 0.26);
  color: #fef2f2;
  font: 600 11px/1 -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
  letter-spacing: 0.01em;
  cursor: pointer;
  white-space: nowrap;
  user-select: none;
  pointer-events: auto;
}
.stop-btn[hidden] {
  display: none !important;
}
.sr-status {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.stop-btn:hover:not([aria-disabled='true']) {
  background: rgba(220, 38, 38, 0.44);
  border-color: rgba(252, 165, 165, 0.65);
}
.stop-btn:active:not([aria-disabled='true']) {
  background: rgba(220, 38, 38, 0.58);
  border-color: rgba(254, 202, 202, 0.8);
}
.stop-btn:focus-visible {
  outline: 2px solid #fca5a5;
  outline-offset: 2px;
}
.stop-btn[aria-disabled='true'] {
  opacity: 0.6;
  cursor: wait;
}
@media (prefers-reduced-motion: no-preference) {
  .dot {
    animation: ventrilo-live-dot 2s ease-in-out infinite;
  }
  .stop-btn {
    transition: opacity 120ms ease-out;
  }
}
@media (forced-colors: active) {
  .stop-btn:focus-visible {
    outline: 2px solid Highlight;
  }
}
@keyframes ventrilo-live-dot {
  0%, 100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.45;
    transform: scale(0.84);
  }
}
.cursor-layer {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
  pointer-events: none !important;
}
.pointer {
  will-change: transform;
}
.pointer-body {
  transform-box: fill-box;
  transform-origin: 0 0;
}
.pointer-badge {
  fill: #fff;
  stroke: #e4e4e7;
  filter: drop-shadow(0 1px 1.5px #0003);
}
.pointer-logo {
  fill: #18181b;
}
.pointer-arrow {
  filter: drop-shadow(0 0 3px #7c3aedb3) drop-shadow(0 0 9px #8b5cf673);
}
.pointer-arrow path {
  stroke-linejoin: round;
}
.pointer-arrow-outline {
  fill: #fff;
  stroke: #fff;
  stroke-width: 5px;
}
.pointer-arrow-fill {
  fill: #111;
  stroke: #111;
  stroke-width: 2px;
}
`;

export interface ViewportSize {
  readonly width: number;
  readonly height: number;
}

/**
 * Default resting spot for the live cursor when Ventrilo takes control of a tab
 * before any coordinate action (for example `see_page`), keeping the arrow and
 * logo badge cleanly inside the upper-right area below the top-center pill.
 * A never-shown background tab can report a 0×0 viewport before first layout.
 */
export function defaultCursorPoint(viewport: ViewportSize): Point {
  const width =
    Number.isFinite(viewport.width) && viewport.width > 0
      ? viewport.width
      : 1280;
  const height =
    Number.isFinite(viewport.height) && viewport.height > 0
      ? viewport.height
      : 720;
  const maxX = Math.max(32, width - 48);
  const maxY = Math.max(64, height - 48);
  const x = Math.round(Math.min(Math.max(width * 0.78, 32), maxX));
  const y = Math.round(Math.min(Math.max(height * 0.2, 64), maxY));
  return { x, y };
}

/** Clamp a live viewport coordinate within the current viewport bounds. */
export function clampCursorPoint(point: Point, viewport: ViewportSize): Point {
  const maxX =
    Number.isFinite(viewport.width) && viewport.width > 0
      ? viewport.width
      : point.x;
  const maxY =
    Number.isFinite(viewport.height) && viewport.height > 0
      ? viewport.height
      : point.y;
  const x = Number.isFinite(point.x) ? Math.min(Math.max(point.x, 0), maxX) : 0;
  const y = Number.isFinite(point.y) ? Math.min(Math.max(point.y, 0), maxY) : 0;
  return { x, y };
}

interface MountedOverlay {
  readonly host: HTMLElement;
  readonly shadow: ShadowRoot;
  readonly frame: HTMLDivElement;
  readonly pill: HTMLDivElement;
  readonly labelText: HTMLSpanElement;
  readonly statusLive: HTMLSpanElement;
  readonly stopButton: HTMLButtonElement;
  readonly svg: SVGSVGElement;
  readonly outer: SVGGElement;
  readonly body: SVGGElement;
}

const STOPPED_BUTTON_EVENTS = [
  'pointerdown',
  'pointerup',
  'pointermove',
  'pointerover',
  'pointerout',
  'pointercancel',
  'gotpointercapture',
  'lostpointercapture',
  'mousedown',
  'mouseup',
  'mouseover',
  'mousemove',
  'mouseout',
  'click',
  'dblclick',
  'auxclick',
  'touchstart',
  'touchmove',
  'touchend',
  'touchcancel',
  'contextmenu',
  'wheel',
  'keydown',
  'keypress',
  'keyup',
  'focusin',
  'focusout',
] as const;

let sharedSheet: CSSStyleSheet | undefined;

function overlayStyleSheet(): CSSStyleSheet {
  if (sharedSheet === undefined) {
    sharedSheet = new CSSStyleSheet();
    sharedSheet.replaceSync(OVERLAY_CSS);
  }
  return sharedSheet;
}

function setHostStyles(host: HTMLElement): void {
  const style = ofHTMLElement(host, 'style');
  style.setProperty('all', 'initial', 'important');
  style.setProperty('position', 'fixed', 'important');
  style.setProperty('inset', '0', 'important');
  style.setProperty('display', 'block', 'important');
  style.setProperty('contain', 'layout style', 'important');
  style.setProperty('overflow', 'visible', 'important');
  style.setProperty('pointer-events', 'none', 'important');
  style.setProperty('z-index', '2147483647', 'important');
}

function svgElement<K extends keyof SVGElementTagNameMap>(
  doc: Document,
  tag: K,
  attributes: Readonly<Record<string, string>>,
): SVGElementTagNameMap[K] {
  const node = Reflect.apply<
    Document,
    [typeof SVG_NS, K],
    SVGElementTagNameMap[K]
  >(Reflect.get(Document.prototype, 'createElementNS'), doc, [SVG_NS, tag]);
  for (const [name, value] of Object.entries(attributes))
    node.setAttribute(name, value);
  return node;
}

function buildOverlay(doc: Document): MountedOverlay {
  // Native built-in <div> cannot be upgraded or claimed by page customElements.
  // Keep the host non-inert and out of aria-hidden so the Stop button inside
  // the closed shadow root stays clickable and reachable via keyboard and
  // assistive technologies while decorative layers stay aria-hidden.
  const host = createDocumentElement(doc, 'div');
  setHostStyles(host);
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.adoptedStyleSheets = [overlayStyleSheet()];

  const frame = createDocumentElement(doc, 'div');
  frame.className = 'frame';
  frame.setAttribute('aria-hidden', 'true');

  const pill = createDocumentElement(doc, 'div');
  pill.className = 'pill';
  const dot = createDocumentElement(doc, 'span');
  dot.className = 'dot';
  dot.setAttribute('aria-hidden', 'true');
  const labelText = createDocumentElement(doc, 'span');
  labelText.className = 'label';
  labelText.textContent = `Ventrilo · ${DEFAULT_LABEL}`;
  const statusLive = createDocumentElement(doc, 'span');
  statusLive.className = 'sr-status';
  statusLive.setAttribute('role', 'status');
  statusLive.setAttribute('aria-live', 'polite');
  const stopButton = createDocumentElement(doc, 'button');
  stopButton.type = 'button';
  stopButton.className = 'stop-btn';
  stopButton.textContent = 'Stop';
  stopButton.setAttribute('aria-label', 'Stop Ventrilo task');
  pill.append(dot, labelText, stopButton, statusLive);

  const svg = svgElement(doc, 'svg', {
    class: 'cursor-layer',
    width: '100%',
    height: '100%',
    'aria-hidden': 'true',
  });
  const outer = svgElement(doc, 'g', { class: 'pointer' });
  const body = svgElement(doc, 'g', { class: 'pointer-body' });
  const badge = svgElement(doc, 'circle', {
    class: 'pointer-badge',
    cx: String(pointerArt.badge.x),
    cy: String(pointerArt.badge.y),
    r: String(pointerArt.badge.radius),
  });
  const logo = svgElement(doc, 'path', {
    class: 'pointer-logo',
    d: pointerArt.logoPath,
    transform: pointerArt.logoTransform,
  });
  const arrow = svgElement(doc, 'g', {
    class: 'pointer-arrow',
    transform: pointerArt.arrowTransform,
  });
  const arrowOutline = svgElement(doc, 'path', {
    class: 'pointer-arrow-outline',
    d: pointerArt.arrowPath,
  });
  const arrowFill = svgElement(doc, 'path', {
    class: 'pointer-arrow-fill',
    d: pointerArt.arrowPath,
  });
  arrow.append(arrowOutline, arrowFill);
  body.append(badge, logo, arrow);
  outer.append(body);
  svg.append(outer);

  // Mount the pill after the full-viewport cursor SVG so the overlay's own
  // pointer layer never paints above or occludes the Stop button.
  shadow.append(frame, svg, pill);
  Element.prototype.append.call(ofDocument(doc, 'documentElement'), host);
  return {
    host,
    shadow,
    frame,
    pill,
    labelText,
    statusLive,
    stopButton,
    svg,
    outer,
    body,
  };
}

function sendStopMessage(request: LiveOverlayStopRequest): Promise<unknown> {
  return chrome.runtime.sendMessage<LiveOverlayStopRequest, unknown>(request);
}

function clampIdleMs(idleMs: number): number {
  if (!Number.isFinite(idleMs)) return 5 * 60_000;
  return Math.min(Math.max(Math.round(idleMs), MIN_IDLE_MS), MAX_IDLE_MS);
}

/**
 * Create a live overlay controller bound to `win` and `doc`. Exported so unit
 * tests can exercise placement, reduced motion, resize, idle expiry, Stop and
 * teardown.
 */
export function createLiveOverlayController(
  win: Window,
  doc: Document,
  expectedBuild: string,
): LiveOverlayController {
  let mounted: MountedOverlay | null = null;
  let currentPoint: Point | null = null;
  let currentLabel = DEFAULT_LABEL;
  let currentToken: string | null = null;
  let statusNotice: string | null = null;
  let stopPending = false;
  let stopExpired = false;
  let stopUnavailable = false;
  let idleDeadlineAt = Date.now() + 5 * 60_000;
  let animations: Animation[] = [];
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingCommand: LiveOverlayCommand | null = null;
  let waitingForReady = false;
  let listening = false;
  let disposed = false;

  const cancelAnimations = (): void => {
    for (const animation of animations) animation.cancel();
    animations = [];
  };

  const prefersReducedMotion = (): boolean =>
    win.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const clearIdleTimer = (): void => {
    if (idleTimer !== undefined) {
      win.clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const armIdleTimer = (delayMs: number): void => {
    clearIdleTimer();
    if (!stopPending) idleTimer = win.setTimeout(dispose, clampIdleMs(delayMs));
  };

  const syncIdleTimer = (idleMs: number): void => {
    const clamped = clampIdleMs(idleMs);
    idleDeadlineAt = Date.now() + clamped;
    armIdleTimer(clamped);
  };

  const syncUi = (overlay: MountedOverlay): void => {
    overlay.labelText.textContent =
      statusNotice ?? `Ventrilo · ${currentLabel}`;
    overlay.statusLive.textContent = statusNotice ?? '';
    overlay.stopButton.hidden = stopExpired || stopUnavailable;
    overlay.stopButton.textContent = stopPending ? 'Stopping…' : 'Stop';
    overlay.stopButton.setAttribute(
      'aria-label',
      stopPending ? 'Stopping Ventrilo task' : 'Stop Ventrilo task',
    );
    if (stopPending || stopExpired || stopUnavailable) {
      if (stopPending) overlay.stopButton.setAttribute('aria-busy', 'true');
      else overlay.stopButton.removeAttribute('aria-busy');
      overlay.stopButton.setAttribute('aria-disabled', 'true');
    } else {
      overlay.stopButton.removeAttribute('aria-busy');
      overlay.stopButton.removeAttribute('aria-disabled');
    }
  };

  const stopPagePropagation = (event: Event): void => {
    event.stopPropagation();
  };

  const onStopClick = (event: Event): void => {
    event.stopPropagation();
    if (
      !event.isTrusted ||
      disposed ||
      stopPending ||
      stopExpired ||
      stopUnavailable ||
      mounted === null ||
      currentToken === null
    )
      return;
    const tokenAtSend = currentToken;
    stopPending = true;
    statusNotice = null;
    clearIdleTimer();
    syncUi(mounted);
    const request: LiveOverlayStopRequest = {
      type: 'ventrilo-live-overlay-stop',
      token: tokenAtSend,
    };
    const failStop = (unavailable = false): void => {
      if (disposed || mounted === null || currentToken !== tokenAtSend) return;
      stopPending = false;
      if (unavailable) stopUnavailable = true;
      statusNotice = unavailable
        ? STOP_UNAVAILABLE_NOTICE
        : STOP_FAILURE_NOTICE;
      const remaining = idleDeadlineAt - Date.now();
      if (remaining <= 0) {
        stopExpired = true;
        armIdleTimer(FAILURE_NOTICE_MIN_MS);
      } else {
        armIdleTimer(remaining);
      }
      syncUi(mounted);
    };
    let sending: Promise<unknown>;
    try {
      sending = Promise.resolve(sendStopMessage(request));
    } catch {
      failStop();
      return;
    }
    void sending
      .then((reply: unknown) => {
        if (disposed || mounted === null || currentToken !== tokenAtSend)
          return;
        if (
          typeof reply === 'object' &&
          reply !== null &&
          Reflect.get(reply, 'ok') === true
        ) {
          dispose();
          return;
        }
        const unavailable =
          typeof reply === 'object' &&
          reply !== null &&
          Reflect.get(reply, 'unavailable') === true;
        failStop(unavailable);
      })
      .catch(() => {
        failStop();
      });
  };

  const onPageHide = (event: PageTransitionEvent): void => {
    if (event.isTrusted) dispose();
  };

  const onResize = (): void => {
    if (mounted === null || currentPoint === null) return;
    const viewport: ViewportSize = {
      width: win.innerWidth,
      height: win.innerHeight,
    };
    const clamped = clampCursorPoint(currentPoint, viewport);
    if (clamped.x === currentPoint.x && clamped.y === currentPoint.y) return;
    cancelAnimations();
    currentPoint = clamped;
    mounted.outer.style.transform = placePointer(currentPoint, 1);
  };

  const onReady = (): void => {
    waitingForReady = false;
    EventTarget.prototype.removeEventListener.call(
      doc,
      'DOMContentLoaded',
      onReady,
    );
    if (disposed || pendingCommand === null) return;
    const command = pendingCommand;
    pendingCommand = null;
    renderCommand(command);
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    stopPending = false;
    statusNotice = null;
    pendingCommand = null;
    const previous = mounted;
    try {
      if (previous !== null) {
        for (const type of STOPPED_BUTTON_EVENTS)
          previous.stopButton.removeEventListener(type, stopPagePropagation);
        previous.stopButton.removeEventListener('click', onStopClick);
        // Detach host before clearing `mounted` so a failed remove() never leaves
        // an unrecognized node in the DOM that capture could observe.
        Element.prototype.remove.call(previous.host);
      }
      mounted = null;
      currentPoint = null;
      if (waitingForReady) {
        waitingForReady = false;
        EventTarget.prototype.removeEventListener.call(
          doc,
          'DOMContentLoaded',
          onReady,
        );
      }
      if (idleTimer !== undefined) {
        win.clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      if (listening) {
        listening = false;
        win.removeEventListener('pagehide', onPageHide, true);
        win.removeEventListener('resize', onResize);
      }
      cancelAnimations();
    } finally {
      if (
        mounted === null &&
        Object.hasOwn(win, 'ventriloLiveOverlay') &&
        win.ventriloLiveOverlay === controller
      ) {
        delete win.ventriloLiveOverlay;
        delete win.ventriloLiveOverlayBuild;
      }
    }
  };

  const ensureMounted = (): MountedOverlay => {
    if (mounted === null) {
      const overlay = buildOverlay(doc);
      for (const type of STOPPED_BUTTON_EVENTS)
        overlay.stopButton.addEventListener(type, stopPagePropagation);
      overlay.stopButton.addEventListener('click', onStopClick);
      mounted = overlay;
      if (!listening) {
        listening = true;
        win.addEventListener('pagehide', onPageHide, true);
        win.addEventListener('resize', onResize, { passive: true });
      }
      return mounted;
    }
    if (!ofNode(mounted.host, 'isConnected'))
      Element.prototype.append.call(
        ofDocument(doc, 'documentElement'),
        mounted.host,
      );
    return mounted;
  };

  const updateCursor = (
    overlay: MountedOverlay,
    points: readonly Point[] | undefined,
  ): void => {
    const viewport: ViewportSize = {
      width: win.innerWidth,
      height: win.innerHeight,
    };
    const reduced = prefersReducedMotion();
    if (points !== undefined && points.length > 0) {
      cancelAnimations();
      const clamped = points.map((point) => clampCursorPoint(point, viewport));
      const [first, ...rest] = clamped;
      if (first === undefined) return;
      const target = clamped.at(-1) ?? first;
      overlay.outer.style.transform = placePointer(target, 1);
      if (!reduced) {
        const motion = pointerMotion(
          currentPoint,
          [first, ...rest],
          1,
          LIVE_POINTER_BUDGET_MS,
        );
        animations = [
          overlay.outer.animate(motion.travel, motion.totalMs),
          overlay.body.animate(motion.press, motion.totalMs),
        ];
      }
      currentPoint = target;
      return;
    }
    if (currentPoint === null) {
      cancelAnimations();
      const resting = defaultCursorPoint(viewport);
      overlay.outer.style.transform = placePointer(resting, 1);
      if (!reduced) {
        animations = [
          overlay.outer.animate(
            [
              { transform: placePointer(resting, 0.72), opacity: 0 },
              { transform: placePointer(resting, 1), opacity: 1 },
            ],
            { duration: APPEAR_DURATION_MS, easing: APPEAR_EASING },
          ),
        ];
      }
      currentPoint = resting;
      return;
    }
    const clamped = clampCursorPoint(currentPoint, viewport);
    if (clamped.x !== currentPoint.x || clamped.y !== currentPoint.y) {
      cancelAnimations();
      currentPoint = clamped;
    }
    overlay.outer.style.transform = placePointer(currentPoint, 1);
  };

  const renderCommand = (command: LiveOverlayCommand): void => {
    const overlay = ensureMounted();
    syncUi(overlay);
    updateCursor(overlay, command.points);
  };

  const apply = (
    command: LiveOverlayCommand,
    build: string,
  ): LiveOverlayApplyOutcome => {
    if (disposed || build !== expectedBuild) return 'stale';
    const docEl = ofDocument(doc, 'documentElement');
    if (ofElement(docEl, 'namespaceURI') !== HTML_NS) return 'unsupported';
    if (command.token !== undefined && command.token !== '') {
      if (currentToken !== null && command.token !== currentToken) {
        stopPending = false;
        stopExpired = false;
        stopUnavailable = false;
        statusNotice = null;
      }
      currentToken = command.token;
    }
    const trimmed = command.label?.trim();
    if (trimmed !== undefined && trimmed !== '') {
      currentLabel = trimmed;
      if (!stopPending) {
        stopExpired = false;
        if (!stopUnavailable) statusNotice = null;
      }
    }
    syncIdleTimer(command.idleMs);
    // Wait until DOMContentLoaded when injected during HTML parsing so the host
    // never interleaves with parsing or pre-DOMContentLoaded setup.
    if (mounted === null && ofDocument(doc, 'readyState') === 'loading') {
      pendingCommand = command;
      if (!waitingForReady) {
        waitingForReady = true;
        EventTarget.prototype.addEventListener.call(
          doc,
          'DOMContentLoaded',
          onReady,
        );
      }
      if (!listening) {
        listening = true;
        win.addEventListener('pagehide', onPageHide, true);
        win.addEventListener('resize', onResize, { passive: true });
      }
      return 'applied';
    }
    pendingCommand = null;
    renderCommand(command);
    return 'applied';
  };

  const owns = (node: Node): boolean =>
    mounted !== null && mounted.host === node;

  const findShadowRange = (selection: Selection): StaticRange | undefined => {
    if (mounted === null) return undefined;
    const ranges = selection.getComposedRanges({
      shadowRoots: [mounted.shadow],
    });
    return ranges.find(
      (range) =>
        Node.prototype.getRootNode.call(range.startContainer) ===
          mounted?.shadow ||
        Node.prototype.getRootNode.call(range.endContainer) === mounted?.shadow,
    );
  };

  const containsSelection = (selection: Selection): boolean =>
    findShadowRange(selection) !== undefined;

  const setHiddenForFind = (hidden: boolean): void => {
    if (mounted === null) return;
    ofHTMLElement(mounted.host, 'style').setProperty(
      'display',
      hidden ? 'none' : 'block',
      'important',
    );
  };

  const controller: LiveOverlayController = {
    apply,
    owns,
    containsSelection,
    setHiddenForFind,
    dispose,
  };
  return controller;
}

if (
  Object.hasOwn(globalThis, 'window') &&
  Object.hasOwn(globalThis, 'document')
) {
  if (Object.hasOwn(window, 'ventriloLiveOverlay')) {
    try {
      window.ventriloLiveOverlay?.dispose();
    } catch {
      // Ignore teardown errors from an earlier build before replacing it.
    }
  }
  window.ventriloLiveOverlayBuild = contentRuntimeBuild;
  window.ventriloLiveOverlay = createLiveOverlayController(
    window,
    document,
    contentRuntimeBuild,
  );
}
