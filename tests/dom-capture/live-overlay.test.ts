import assert from 'node:assert/strict';
import { it } from 'node:test';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext, runInNewContext } from 'node:vm';

import { buildSync } from 'esbuild';

import { fakeDomGlobals } from './page-functions.ts';

import {
  placePointer,
  pointerArt,
  type Point,
} from '../../extension/agent-pointer.ts';
import type {
  LiveOverlayApplyOutcome,
  LiveOverlayController,
} from '../../extension/dom-capture/messages.ts';

const BUILD_A = 'a'.repeat(64);
const BUILD_B = 'b'.repeat(64);
const THREAD_A = 'a'.repeat(32);
const THREAD_B = 'b'.repeat(32);
const THREAD_C = 'c'.repeat(32);
const LIVE_OVERLAY_IDLE_MS = 5 * 60_000;

const defines = {
  VENTRILO_CONTENT_BUILD: JSON.stringify(BUILD_A),
  VENTRILO_SCHEDULER_BUILD: JSON.stringify(BUILD_B),
  VENTRILO_RUNTIME_NAMESPACE: JSON.stringify(''),
};

const overlayPageBundle = buildSync({
  entryPoints: [
    fileURLToPath(
      new URL(
        '../../extension/dom-capture/live-overlay-page.ts',
        import.meta.url,
      ),
    ),
  ],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'overlayPage',
  define: defines,
}).outputFiles[0];
assert.ok(overlayPageBundle);
const overlayPageSource = overlayPageBundle.text;

const lifecycleBundle = buildSync({
  entryPoints: [
    fileURLToPath(
      new URL('../../extension/dom-capture/lifecycle.ts', import.meta.url),
    ),
  ],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'lifecycle',
}).outputFiles[0];
assert.ok(lifecycleBundle);
const lifecycleSource = lifecycleBundle.text;

const workerBundle = buildSync({
  stdin: {
    contents: `
      export * from './live-overlay.ts';
      export {
        useAccountPageExclusions,
        clearAccountPageExclusions,
        pausePrivateEntry,
        resumePrivateEntry,
        isPrivateEntry,
      } from '../page-privacy.ts';
    `,
    resolveDir: dirname(
      fileURLToPath(
        new URL('../../extension/dom-capture/live-overlay.ts', import.meta.url),
      ),
    ),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'workerOverlay',
  define: defines,
}).outputFiles[0];
assert.ok(workerBundle);
const workerSource = workerBundle.text;

interface RecordedAnimation {
  readonly keyframes: Keyframe[];
  readonly options: number | KeyframeAnimationOptions | undefined;
  cancelled: boolean;
  cancel(): void;
}

class MockStyleDeclaration {
  readonly properties = new Map<string, { value: string; priority: string }>();
  transform = '';

  setProperty(name: string, value: string, priority = ''): void {
    this.properties.set(name, { value, priority });
  }
}

class MockCSSStyleSheet {
  cssText = '';

  replaceSync(text: string): void {
    this.cssText = text;
  }
}

class MockShadowRoot {
  readonly mode: 'open' | 'closed';
  readonly children: MockElement[] = [];
  adoptedStyleSheets: MockCSSStyleSheet[] = [];

  constructor(mode: 'open' | 'closed') {
    this.mode = mode;
  }

  append(...nodes: MockElement[]): void {
    this.children.push(...nodes);
  }
}

interface MockEvent {
  readonly isTrusted: boolean;
  stopped: boolean;
  stopPropagation(): void;
}

function createMockEvent(isTrusted: boolean): MockEvent {
  const event: MockEvent = {
    isTrusted,
    stopped: false,
    stopPropagation() {
      event.stopped = true;
    },
  };
  return event;
}

class MockElement {
  readonly tagName: string;
  readonly namespaceURI: string;
  readonly attributes = new Map<string, string>();
  readonly children: MockElement[] = [];
  readonly style = new MockStyleDeclaration();
  readonly animations: RecordedAnimation[] = [];
  readonly listeners = new Map<string, Set<(event: MockEvent) => void>>();
  className = '';
  textContent = '';
  type = '';
  inert = false;
  hidden = false;
  parent: MockElement | null = null;
  shadow: MockShadowRoot | null = null;

  constructor(tagName: string, namespaceURI = 'http://www.w3.org/1999/xhtml') {
    this.tagName = tagName;
    this.namespaceURI = namespaceURI;
  }

  get isConnected(): boolean {
    return this.parent !== null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, handler: (event: MockEvent) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(handler);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, handler: (event: MockEvent) => void): void {
    this.listeners.get(type)?.delete(handler);
  }

  dispatchMockEvent(type: string, isTrusted = true): MockEvent {
    const event = createMockEvent(isTrusted);
    for (const handler of Array.from(this.listeners.get(type) ?? []))
      handler(event);
    return event;
  }

  attachShadow(init: { mode: 'open' | 'closed' }): MockShadowRoot {
    this.shadow = new MockShadowRoot(init.mode);
    return this.shadow;
  }

  append(...nodes: MockElement[]): void {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }

  remove(): void {
    if (this.parent === null) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = null;
  }

  animate(
    keyframes: Keyframe[],
    options?: number | KeyframeAnimationOptions,
  ): RecordedAnimation {
    const animation: RecordedAnimation = {
      keyframes,
      options,
      cancelled: false,
      cancel() {
        animation.cancelled = true;
      },
    };
    this.animations.push(animation);
    return animation;
  }
}

function findInTree(
  roots: readonly MockElement[],
  predicate: (node: MockElement) => boolean,
): MockElement | undefined {
  for (const node of roots) {
    if (predicate(node)) return node;
    const nested = findInTree(node.children, predicate);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function findByClass(
  roots: readonly MockElement[],
  className: string,
): MockElement | undefined {
  return findInTree(roots, (node) => node.className === className);
}

function findByAttrClass(
  roots: readonly MockElement[],
  className: string,
): MockElement | undefined {
  return findInTree(roots, (node) => node.getAttribute('class') === className);
}

function mountPageBundle(options: {
  readonly reducedMotion: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly namespaceURI?: string;
  readonly readyState?: 'loading' | 'interactive' | 'complete';
  readonly hasBody?: boolean;
  readonly preExistingChildren?: readonly MockElement[];
  readonly sendMessage?: (message: unknown) => Promise<unknown>;
}): {
  readonly controller: LiveOverlayController;
  readonly ownsElement: (node: MockElement) => boolean;
  readonly win: Record<string, unknown>;
  readonly doc: {
    documentElement: MockElement;
    body: MockElement | null;
    readyState: 'loading' | 'interactive' | 'complete';
  };
  readonly html: MockElement;
  readonly timers: Map<number, { fn: () => void; delay: number }>;
  readonly defaultCursorPoint: (viewport: {
    width: number;
    height: number;
  }) => Point;
  readonly clampCursorPoint: (
    point: Point,
    viewport: { width: number; height: number },
  ) => Point;
  readonly firePageHide: (trusted: boolean) => void;
  readonly fireResize: (width: number, height: number) => void;
  readonly fireDomContentLoaded: () => void;
  readonly fireIdleTimer: () => void;
} {
  const html = new MockElement(
    'html',
    options.namespaceURI ?? 'http://www.w3.org/1999/xhtml',
  );
  const body = options.hasBody === false ? null : new MockElement('body');
  if (body !== null) html.append(body);
  if (options.preExistingChildren !== undefined)
    html.append(...options.preExistingChildren);
  const timers = new Map<number, { fn: () => void; delay: number }>();
  let nextTimer = 1;
  const winListeners = new Map<
    string,
    Set<(event: { readonly isTrusted: boolean }) => void>
  >();
  const docListeners = new Map<string, Set<() => void>>();

  const doc = {
    documentElement: html,
    body,
    readyState: options.readyState ?? ('complete' as const),
    createElement: (tag: string) => new MockElement(tag),
    createElementNS: (ns: string, tag: string) => new MockElement(tag, ns),
    addEventListener: (type: string, handler: () => void) => {
      const set = docListeners.get(type) ?? new Set();
      set.add(handler);
      docListeners.set(type, set);
    },
    removeEventListener: (type: string, handler: () => void) => {
      docListeners.get(type)?.delete(handler);
    },
  };

  const win: Record<string, unknown> = {
    innerWidth: options.width ?? 1280,
    innerHeight: options.height ?? 720,
    matchMedia: (query: string) => ({
      matches:
        query === '(prefers-reduced-motion: reduce)' && options.reducedMotion,
    }),
    setTimeout: (fn: () => void, delay: number) => {
      const id = nextTimer++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: (id: number) => {
      timers.delete(id);
    },
    addEventListener: (
      type: string,
      handler: (event: { readonly isTrusted: boolean }) => void,
    ) => {
      const set = winListeners.get(type) ?? new Set();
      set.add(handler);
      winListeners.set(type, set);
    },
    removeEventListener: (
      type: string,
      handler: (event: { readonly isTrusted: boolean }) => void,
    ) => {
      winListeners.get(type)?.delete(handler);
    },
  };

  const context = createContext({
    ...fakeDomGlobals,
    window: win,
    document: doc,
    CSSStyleSheet: MockCSSStyleSheet,
    chrome: {
      runtime: {
        sendMessage:
          options.sendMessage ?? (() => Promise.resolve({ ok: true })),
      },
    },
  });
  runInContext(overlayPageSource, context);
  const installed: unknown = win['ventriloLiveOverlay'];
  if (typeof installed !== 'object' || installed === null)
    throw new Error('Overlay controller was not installed on window.');
  const applyFn: unknown = Reflect.get(installed, 'apply');
  const ownsFn: unknown = Reflect.get(installed, 'owns');
  const disposeFn: unknown = Reflect.get(installed, 'dispose');
  if (
    typeof applyFn !== 'function' ||
    typeof ownsFn !== 'function' ||
    typeof disposeFn !== 'function'
  )
    throw new Error('Overlay controller methods are missing.');
  assert.equal(win['ventriloLiveOverlayBuild'], BUILD_A);

  const exportsObj: unknown = runInContext('overlayPage', context);
  if (typeof exportsObj !== 'object' || exportsObj === null)
    throw new Error('Overlay page exports are unavailable.');
  const defaultFn: unknown = Reflect.get(exportsObj, 'defaultCursorPoint');
  const clampFn: unknown = Reflect.get(exportsObj, 'clampCursorPoint');
  if (typeof defaultFn !== 'function' || typeof clampFn !== 'function')
    throw new Error('Overlay placement helpers are missing.');

  const readPoint = (value: unknown): Point => {
    if (typeof value !== 'object' || value === null)
      throw new Error('Expected a Point object.');
    const x: unknown = Reflect.get(value, 'x');
    const y: unknown = Reflect.get(value, 'y');
    if (typeof x !== 'number' || typeof y !== 'number')
      throw new Error('Expected numeric x and y coordinates.');
    return { x, y };
  };

  const readOutcome = (value: unknown): LiveOverlayApplyOutcome => {
    if (value === 'applied' || value === 'unsupported' || value === 'stale')
      return value;
    throw new Error(`Unexpected apply outcome: ${String(value)}`);
  };

  return {
    controller: {
      apply: (command, build) =>
        readOutcome(Reflect.apply(applyFn, installed, [command, build])),
      owns: (node) => Boolean(Reflect.apply(ownsFn, installed, [node])),
      dispose: () => {
        Reflect.apply(disposeFn, installed, []);
      },
    },
    ownsElement: (node: MockElement) =>
      Boolean(Reflect.apply(ownsFn, installed, [node])),
    win,
    doc,
    html,
    timers,
    defaultCursorPoint: (viewport) =>
      readPoint(Reflect.apply(defaultFn, exportsObj, [viewport])),
    clampCursorPoint: (point, viewport) =>
      readPoint(Reflect.apply(clampFn, exportsObj, [point, viewport])),
    firePageHide: (trusted: boolean) => {
      for (const handler of winListeners.get('pagehide') ?? [])
        handler({ isTrusted: trusted });
    },
    fireResize: (width: number, height: number) => {
      win['innerWidth'] = width;
      win['innerHeight'] = height;
      for (const handler of winListeners.get('resize') ?? [])
        handler({ isTrusted: true });
    },
    fireDomContentLoaded: () => {
      doc.readyState = 'interactive';
      if (doc.body === null) {
        doc.body = new MockElement('body');
        html.append(doc.body);
      }
      for (const handler of Array.from(
        docListeners.get('DOMContentLoaded') ?? [],
      ))
        handler();
    },
    fireIdleTimer: () => {
      const entries = Array.from(timers.entries());
      timers.clear();
      for (const [, entry] of entries) entry.fn();
    },
  };
}

void it('places the default resting cursor cleanly inside desktop, mobile and invalid viewports', () => {
  const env = mountPageBundle({ reducedMotion: false });
  const desktop = env.defaultCursorPoint({ width: 1440, height: 900 });
  assert.ok(desktop.x > 720 && desktop.x <= 1440 - 48);
  assert.ok(desktop.y >= 64 && desktop.y <= 900 - 48);

  const mobile = env.defaultCursorPoint({ width: 375, height: 667 });
  assert.ok(mobile.x >= 32 && mobile.x <= 375 - 48);
  assert.ok(mobile.y >= 64 && mobile.y <= 667 - 48);

  const tiny = env.defaultCursorPoint({ width: 60, height: 80 });
  assert.deepEqual(tiny, { x: 32, y: 64 });

  const fallback = env.defaultCursorPoint({ width: Number.NaN, height: 0 });
  assert.deepEqual(
    fallback,
    env.defaultCursorPoint({ width: 1280, height: 720 }),
  );
});

void it('clamps live viewport coordinates within bounds', () => {
  const env = mountPageBundle({ reducedMotion: false });
  assert.deepEqual(
    env.clampCursorPoint({ x: -20, y: 900 }, { width: 1280, height: 720 }),
    { x: 0, y: 720 },
  );
  assert.deepEqual(
    env.clampCursorPoint({ x: 320, y: 480 }, { width: 1280, height: 720 }),
    { x: 320, y: 480 },
  );
});

void it('mounts closed shadow DOM with shared pointer art, unbranded host identity, live resize clamping and idle expiry', () => {
  const bystander = new MockElement('div');
  bystander.setAttribute('data-ventrilo-live-overlay', '');
  const env = mountPageBundle({
    reducedMotion: false,
    preExistingChildren: [bystander],
  });
  assert.equal(
    env.controller.apply(
      {
        label: 'Looking at the page',
        idleMs: LIVE_OVERLAY_IDLE_MS,
      },
      BUILD_A,
    ),
    'applied',
  );
  // Existing <body> and bystander elements are never deleted by mounting.
  assert.equal(env.html.children.length, 3);
  assert.equal(env.html.children[1], bystander);
  const host = env.html.children[2];
  assert.ok(host !== undefined);
  assert.equal(host.tagName, 'div');
  assert.equal(host.getAttribute('data-ventrilo-live-overlay'), null);
  assert.equal(host.getAttribute('aria-hidden'), null);
  assert.equal(host.inert, false);
  assert.equal(host.shadow?.mode, 'closed');
  assert.equal(env.ownsElement(host), true);
  assert.equal(env.ownsElement(bystander), false);
  assert.deepEqual(host.style.properties.get('pointer-events'), {
    value: 'none',
    priority: 'important',
  });
  assert.deepEqual(host.style.properties.get('z-index'), {
    value: '2147483647',
    priority: 'important',
  });
  assert.deepEqual(host.style.properties.get('contain'), {
    value: 'layout style',
    priority: 'important',
  });
  assert.equal(host.style.properties.has('width'), false);
  assert.equal(host.style.properties.has('height'), false);

  const sheet = host.shadow.adoptedStyleSheets[0];
  assert.ok(sheet !== undefined);
  assert.ok(sheet.cssText.includes('inset 0 0 0 2px rgba(124, 58, 237, 0.45)'));
  assert.match(
    sheet.cssText,
    /\.pill\s*\{[^}]*pointer-events:\s*none\s*!important;/u,
  );
  assert.match(sheet.cssText, /\.stop-btn\s*\{[^}]*pointer-events:\s*auto;/u);
  assert.doesNotMatch(sheet.cssText, /\.stop-btn\s*\{[^}]*transform:/u);
  assert.ok(
    sheet.cssText.includes('@media (prefers-reduced-motion: no-preference)'),
  );
  assert.ok(sheet.cssText.includes('@media print'));
  assert.equal(sheet.cssText.includes('backdrop-filter'), false);
  // Pill mounts after the cursor SVG so the overlay's own cursor layer never occludes Stop.
  assert.equal(host.shadow.children[0]?.className, 'frame');
  assert.equal(host.shadow.children[1]?.getAttribute('class'), 'cursor-layer');
  assert.equal(host.shadow.children[2]?.className, 'pill');

  const frame = findByClass(host.shadow.children, 'frame');
  const pill = findByClass(host.shadow.children, 'pill');
  const dot = findByClass(host.shadow.children, 'dot');
  const stopButton = findByClass(host.shadow.children, 'stop-btn');
  const svg = findByAttrClass(host.shadow.children, 'cursor-layer');
  assert.equal(frame?.getAttribute('aria-hidden'), 'true');
  assert.equal(dot?.getAttribute('aria-hidden'), 'true');
  assert.equal(svg?.getAttribute('aria-hidden'), 'true');
  assert.equal(
    pill?.children[1]?.textContent,
    'Ventrilo · Looking at the page',
  );
  assert.equal(stopButton?.tagName, 'button');
  assert.equal(stopButton.type, 'button');
  assert.equal(stopButton.textContent, 'Stop');
  assert.equal(stopButton.getAttribute('aria-label'), 'Stop Ventrilo task');

  const outer = findByAttrClass(host.shadow.children, 'pointer');
  const body = findByAttrClass(host.shadow.children, 'pointer-body');
  const arrowFill = findByAttrClass(host.shadow.children, 'pointer-arrow-fill');
  const logo = findByAttrClass(host.shadow.children, 'pointer-logo');
  assert.ok(outer !== undefined && body !== undefined);
  assert.equal(arrowFill?.getAttribute('d'), pointerArt.arrowPath);
  assert.equal(logo?.getAttribute('d'), pointerArt.logoPath);

  const resting = env.defaultCursorPoint({ width: 1280, height: 720 });
  assert.equal(outer.style.transform, placePointer(resting, 1));
  assert.equal(outer.animations.length, 1);

  // Coordinate action moves smoothly with travel + press and parks at last point.
  assert.equal(
    env.controller.apply(
      {
        label: 'Filling in a form',
        points: [
          { x: 200, y: 150 },
          { x: 420, y: 310 },
        ],
        idleMs: LIVE_OVERLAY_IDLE_MS,
      },
      BUILD_A,
    ),
    'applied',
  );
  assert.equal(pill.children[1].textContent, 'Ventrilo · Filling in a form');
  assert.equal(outer.style.transform, placePointer({ x: 420, y: 310 }, 1));
  assert.equal(outer.animations.length, 2);
  assert.equal(outer.animations[0]?.cancelled, true);
  const moveAnimation = outer.animations[1];
  assert.ok(moveAnimation !== undefined);
  assert.equal(moveAnimation.cancelled, false);
  assert.equal(body.animations.length, 1);
  assert.equal(
    body.animations[0]?.keyframes.filter(
      (frame) => frame['transform'] === 'scale(0.82)',
    ).length,
    2,
  );

  // Status-only update keeps the cursor parked and lets in-flight glides finish.
  assert.equal(
    env.controller.apply(
      {
        label: 'Looking at the page',
        idleMs: LIVE_OVERLAY_IDLE_MS,
      },
      BUILD_A,
    ),
    'applied',
  );
  assert.equal(outer.style.transform, placePointer({ x: 420, y: 310 }, 1));
  assert.equal(moveAnimation.cancelled, false);

  // Live window resize re-clamps the parked cursor without another apply() call.
  env.fireResize(300, 200);
  assert.equal(outer.style.transform, placePointer({ x: 300, y: 200 }, 1));
  assert.equal(moveAnimation.cancelled, true);

  // Idle timeout removes ONLY our host and leaves bystander untouched.
  const [timer] = Array.from(env.timers.values());
  assert.equal(timer?.delay, LIVE_OVERLAY_IDLE_MS);
  env.fireIdleTimer();
  assert.equal(env.html.children.length, 2);
  assert.equal(env.html.children[1], bystander);
  assert.equal(env.ownsElement(host), false);
  assert.equal(Object.hasOwn(env.win, 'ventriloLiveOverlay'), false);
  assert.equal(Object.hasOwn(env.win, 'ventriloLiveOverlayBuild'), false);
});

void it('defers mounting until DOMContentLoaded whenever injected during document parsing', () => {
  const env = mountPageBundle({
    reducedMotion: false,
    readyState: 'loading',
    hasBody: false,
  });
  assert.equal(
    env.controller.apply(
      { label: 'Navigating the tab', idleMs: LIVE_OVERLAY_IDLE_MS },
      BUILD_A,
    ),
    'applied',
  );
  // Must not append before <head>/<body> while parsing.
  assert.equal(env.html.children.length, 0);
  env.fireDomContentLoaded();
  assert.equal(env.html.children.length, 2);
  assert.equal(env.html.children[0]?.tagName, 'body');
  assert.equal(env.html.children[1]?.tagName, 'div');

  // Even once <body> has started parsing, defer until DOMContentLoaded so the
  // overlay never interleaves with HTML parsing or pre-DOMContentLoaded setup.
  const midParse = mountPageBundle({
    reducedMotion: false,
    readyState: 'loading',
    hasBody: true,
  });
  assert.equal(
    midParse.controller.apply(
      { label: 'Opening a page', idleMs: LIVE_OVERLAY_IDLE_MS },
      BUILD_A,
    ),
    'applied',
  );
  assert.equal(midParse.html.children.length, 1);
  midParse.fireDomContentLoaded();
  assert.equal(midParse.html.children.length, 2);
  assert.equal(midParse.html.children[1]?.tagName, 'div');

  // Disposing before DOMContentLoaded cancels mounting cleanly.
  const cancelled = mountPageBundle({
    reducedMotion: false,
    readyState: 'loading',
    hasBody: false,
  });
  cancelled.controller.apply(
    { label: 'Opening a page', idleMs: LIVE_OVERLAY_IDLE_MS },
    BUILD_A,
  );
  cancelled.controller.dispose();
  cancelled.fireDomContentLoaded();
  assert.equal(cancelled.html.children.length, 1);
  assert.equal(cancelled.html.children[0]?.tagName, 'body');
});

void it('reports unsupported without mounting on non-HTML documents', () => {
  const env = mountPageBundle({
    reducedMotion: false,
    namespaceURI: 'http://www.w3.org/2000/svg',
    hasBody: false,
  });
  assert.equal(
    env.controller.apply(
      { label: 'Looking at the page', idleMs: LIVE_OVERLAY_IDLE_MS },
      BUILD_A,
    ),
    'unsupported',
  );
  assert.equal(env.html.children.length, 0);
});

void it('moves cursor instantaneously without WAAPI animations under prefers-reduced-motion: reduce', () => {
  const env = mountPageBundle({ reducedMotion: true });
  assert.equal(
    env.controller.apply(
      {
        label: 'Clicking',
        points: [{ x: 120, y: 240 }],
        idleMs: 60_000,
      },
      BUILD_A,
    ),
    'applied',
  );
  const host = env.html.children[1];
  assert.ok(host !== undefined && host.shadow !== null);
  const outer = findByAttrClass(host.shadow.children, 'pointer');
  const body = findByAttrClass(host.shadow.children, 'pointer-body');
  assert.equal(outer?.style.transform, placePointer({ x: 120, y: 240 }, 1));
  assert.equal(outer.animations.length, 0);
  assert.equal(body?.animations.length, 0);

  // Untrusted pagehide is ignored; trusted pagehide disposes cleanly.
  env.firePageHide(false);
  assert.equal(env.html.children.length, 2);
  env.firePageHide(true);
  assert.equal(env.html.children.length, 1);
});

for (const mode of ['current', 'retire', 'unowned', 'failure'] as const) {
  void it(`handles ${mode} live overlay state during retireIsolatedRuntime without blocking capture`, () => {
    let disposed = false;
    const page: Record<string, unknown> = {
      ventriloCaptureBuild: BUILD_A,
    };
    if (mode !== 'unowned') {
      page['ventriloLiveOverlayBuild'] = mode === 'current' ? BUILD_A : BUILD_B;
    }
    page['ventriloLiveOverlay'] = {
      apply: () => 'applied',
      owns: () => false,
      dispose: () => {
        disposed = true;
        if (mode === 'failure') throw new Error('Overlay dispose failed');
        Reflect.deleteProperty(page, 'ventriloLiveOverlay');
        Reflect.deleteProperty(page, 'ventriloLiveOverlayBuild');
      },
    };
    const result: unknown = runInNewContext(
      `${lifecycleSource}\nlifecycle.retireIsolatedRuntime(build, Date.now() + 1000)`,
      { window: page, build: BUILD_A, Error },
    );
    assert.ok(typeof result === 'object' && result !== null);
    // Cosmetic overlay teardown issues must never block capture commands with refreshRequired.
    assert.equal(Reflect.get(result, 'refreshRequired'), false);
    assert.equal(disposed, mode !== 'current');
    assert.equal(
      Object.hasOwn(page, 'ventriloLiveOverlay'),
      mode === 'current',
    );
    assert.equal(
      Object.hasOwn(page, 'ventriloLiveOverlayBuild'),
      mode === 'current',
    );
    if (mode === 'retire' || mode === 'unowned')
      assert.equal(Reflect.get(result, 'retired'), 1);
    const reasons: unknown = Reflect.get(result, 'reasons');
    assert.ok(Array.isArray(reasons));
    assert.equal(reasons.length, mode === 'failure' ? 1 : 0);
  });
}

void it('enforces eligibility, navigation/SPA/opened-tab lifecycle, document-bound moves, epoch/policy-fenced races, SW restart and error isolation', async () => {
  const warnings: unknown[] = [];
  const tabs = new Map<
    number,
    {
      url: string;
      pendingUrl?: string;
      documentId: string;
      incognito: boolean;
      unsupported?: boolean;
      discarded?: boolean;
      frozen?: boolean;
    }
  >([
    [
      1,
      {
        url: 'https://allowed.example/app',
        documentId: 'doc-1',
        incognito: false,
      },
    ],
    [
      2,
      {
        url: 'https://excluded.example/secret',
        documentId: 'doc-2',
        incognito: false,
      },
    ],
    [
      3,
      {
        url: 'chrome://settings',
        documentId: 'doc-3',
        incognito: false,
      },
    ],
    [
      4,
      {
        url: 'https://allowed.example/private',
        documentId: 'doc-4',
        incognito: true,
      },
    ],
    [
      5,
      {
        url: 'https://second.example/form',
        documentId: 'doc-5',
        incognito: false,
      },
    ],
    [
      6,
      {
        url: 'https://xml.example/feed.xml',
        documentId: 'doc-6',
        incognito: false,
        unsupported: true,
      },
    ],
    [
      7,
      {
        url: 'about:blank',
        documentId: 'doc-7-blank',
        incognito: false,
      },
    ],
    [
      8,
      {
        url: 'https://allowed.example/leaving',
        pendingUrl: 'https://excluded.example/pending',
        documentId: 'doc-8',
        incognito: false,
      },
    ],
  ]);
  const installedDocs = new Set<string>();
  const scriptCalls: {
    tabId: number;
    documentId: string;
    files?: string[];
    funcName?: string;
    args?: readonly unknown[];
  }[] = [];
  let failExecuteOnTab: number | null = null;
  let deferNextApplyOnTab: number | null = null;
  const deferredApplies: (() => void)[] = [];
  let now = 1_000_000;
  const sessionData = new Map<string, unknown>();
  type NavListener = (event: {
    tabId: number;
    frameId: number;
    documentId: string;
    documentLifecycle: string;
    url: string;
  }) => void;
  const committedListeners: NavListener[] = [];
  const historyListeners: NavListener[] = [];
  const tabUpdatedListeners = new Set<
    (tabId: number, changeInfo: { frozen?: boolean }) => void
  >();
  const tabActivatedListeners = new Set<(info: { tabId: number }) => void>();
  type RuntimeMessageListener = (
    message: unknown,
    sender: unknown,
    sendResponse: (response: unknown) => void,
  ) => boolean;
  const runtimeMessageListeners: RuntimeMessageListener[] = [];
  const badges = new Map<number, string>();
  const pendingReads: (() => void)[] = [];
  let delayFirstGet = false;

  const createWorker = () => {
    const chrome = {
      runtime: {
        id: 'ventrilo-test-ext',
        onMessage: {
          addListener: (listener: RuntimeMessageListener) => {
            runtimeMessageListeners.push(listener);
          },
        },
      },
      action: {
        setBadgeText: ({ tabId, text }: { tabId: number; text?: string }) => {
          badges.set(tabId, text ?? '');
          return Promise.resolve();
        },
      },
      storage: {
        session: {
          get: (keys: string | string[]) => {
            const read = (): Record<string, unknown> => {
              const list = Array.isArray(keys) ? keys : [keys];
              const result: Record<string, unknown> = {};
              for (const key of list)
                if (sessionData.has(key)) result[key] = sessionData.get(key);
              return result;
            };
            if (delayFirstGet) {
              delayFirstGet = false;
              return new Promise<Record<string, unknown>>((resolve) => {
                pendingReads.push(() => {
                  resolve(read());
                });
              });
            }
            return Promise.resolve(read());
          },
          set: (values: Record<string, unknown>) => {
            for (const [key, value] of Object.entries(values))
              sessionData.set(key, value);
            return Promise.resolve();
          },
          remove: (keys: string | readonly string[]) => {
            const list = typeof keys === 'string' ? [keys] : keys;
            for (const key of list) sessionData.delete(key);
            return Promise.resolve();
          },
        },
      },
      tabs: {
        get: (tabId: number) => {
          const tab = tabs.get(tabId);
          if (tab === undefined)
            return Promise.reject(new Error('No tab with id'));
          return Promise.resolve({ id: tabId, ...tab });
        },
        onUpdated: {
          addListener: (
            listener: (tabId: number, changeInfo: { frozen?: boolean }) => void,
          ) => {
            tabUpdatedListeners.add(listener);
          },
          removeListener: (
            listener: (tabId: number, changeInfo: { frozen?: boolean }) => void,
          ) => {
            tabUpdatedListeners.delete(listener);
          },
        },
        onActivated: {
          addListener: (listener: (info: { tabId: number }) => void) => {
            tabActivatedListeners.add(listener);
          },
          removeListener: (listener: (info: { tabId: number }) => void) => {
            tabActivatedListeners.delete(listener);
          },
        },
      },
      webNavigation: {
        getFrame: ({ tabId }: { tabId: number }) => {
          const tab = tabs.get(tabId);
          if (tab === undefined) return Promise.resolve(null);
          return Promise.resolve({
            documentId: tab.documentId,
            documentLifecycle: 'active',
            url: tab.url,
          });
        },
        onCommitted: {
          addListener: (listener: NavListener) => {
            committedListeners.push(listener);
          },
        },
        onHistoryStateUpdated: {
          addListener: (listener: NavListener) => {
            historyListeners.push(listener);
          },
        },
        onReferenceFragmentUpdated: {
          addListener: (listener: NavListener) => {
            historyListeners.push(listener);
          },
        },
      },
      scripting: {
        executeScript: (injection: {
          target: { tabId: number; documentIds?: string[] };
          files?: string[];
          func?: { name: string };
          args?: readonly unknown[];
        }) => {
          const tabId = injection.target.tabId;
          if (failExecuteOnTab === tabId)
            return Promise.reject(new Error('Tab renderer crashed'));
          const tab = tabs.get(tabId);
          const documentId =
            injection.target.documentIds?.[0] ??
            tab?.documentId ??
            `doc-${String(tabId)}`;
          scriptCalls.push({
            tabId,
            documentId,
            ...(injection.files === undefined
              ? {}
              : { files: injection.files }),
            ...(injection.func === undefined
              ? {}
              : { funcName: injection.func.name }),
            ...(injection.args === undefined ? {} : { args: injection.args }),
          });
          if (injection.files !== undefined) {
            installedDocs.add(documentId);
            return Promise.resolve([{ documentId, result: undefined }]);
          }
          if (injection.func?.name === 'applyInstalledOverlay') {
            if (!installedDocs.has(documentId))
              return Promise.resolve([{ documentId, result: 'missing' }]);
            const finish = () => [
              {
                documentId,
                result: tab?.unsupported === true ? 'unsupported' : 'applied',
              },
            ];
            if (deferNextApplyOnTab === tabId) {
              deferNextApplyOnTab = null;
              return new Promise((resolve) => {
                deferredApplies.push(() => {
                  resolve(finish());
                });
              });
            }
            return Promise.resolve(finish());
          }
          if (injection.func?.name === 'clearInstalledOverlay') {
            installedDocs.delete(documentId);
            return Promise.resolve([{ documentId, result: undefined }]);
          }
          return Promise.resolve([{ documentId, result: undefined }]);
        },
      },
    };

    const FakeDate = { now: () => now };
    const context = createContext({
      chrome,
      crypto,
      URL,
      Date: FakeDate,
      setTimeout,
      clearTimeout,
      console: {
        warn: (...args: unknown[]) => {
          warnings.push(args);
        },
      },
    });
    runInContext(workerSource, context);
    return (code: string): Promise<unknown> =>
      Promise.resolve(runInContext(code, context));
  };

  let run = createWorker();
  await run('workerOverlay.initializeLiveTabOverlay()');
  await run(`
    workerOverlay.useAccountPageExclusions('acct-1', 'gen-1', {
      revision: 1,
      exclusions: {
        domains: ['excluded.example'],
        pages: ['https://allowed.example/checkout'],
      },
    });
  `);

  // Never inject on or track excluded, pending-excluded, non-HTTP(S), or incognito tabs.
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 2, label: 'Looking', thread: '${THREAD_A}' })`,
  );
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 3, label: 'Looking', thread: '${THREAD_A}' })`,
  );
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 4, label: 'Looking', thread: '${THREAD_A}' })`,
  );
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 8, label: 'Looking', thread: '${THREAD_A}' })`,
  );
  assert.equal(scriptCalls.length, 0);
  await run('workerOverlay.clearAllLiveTabOverlays()');
  assert.equal(scriptCalls.length, 0);

  // Non-HTML document installs once, reports unsupported, and never re-injects or tracks.
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 6, label: 'Looking', thread: '${THREAD_A}' })`,
  );
  assert.deepEqual(
    scriptCalls.map((call) => call.files?.[0] ?? call.funcName),
    [
      'applyInstalledOverlay',
      'dom-capture/live-overlay-page.js',
      'applyInstalledOverlay',
    ],
  );
  scriptCalls.length = 0;
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 6, label: 'Looking', thread: '${THREAD_A}' })`,
  );
  assert.deepEqual(
    scriptCalls.map((call) => call.files?.[0] ?? call.funcName),
    ['applyInstalledOverlay'],
  );

  // Allowed tab: injects bundle once, then updates in a single call.
  scriptCalls.length = 0;
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 1, label: 'Looking at the page', thread: '${THREAD_A}' })`,
  );
  assert.deepEqual(
    scriptCalls.map((call) => call.files?.[0] ?? call.funcName),
    [
      'applyInstalledOverlay',
      'dom-capture/live-overlay-page.js',
      'applyInstalledOverlay',
    ],
  );

  // Document-bound cursor move applies on matching documentId and discards stale documentId.
  scriptCalls.length = 0;
  await run(
    "workerOverlay.moveLiveTabCursor(1, 'doc-1', [{ x: 100, y: 200 }])",
  );
  assert.deepEqual(
    scriptCalls.map((call) => call.files?.[0] ?? call.funcName),
    ['applyInstalledOverlay'],
  );
  scriptCalls.length = 0;
  await run(
    "workerOverlay.moveLiveTabCursor(1, 'doc-old', [{ x: 10, y: 20 }])",
  );
  assert.equal(scriptCalls.length, 0);

  // Input-triggered same-tab navigation restores the overlay with remaining idle time.
  now += 120_000;
  tabs.set(1, {
    url: 'https://allowed.example/next',
    documentId: 'doc-1-next',
    incognito: false,
  });
  scriptCalls.length = 0;
  const committed = committedListeners.at(-1);
  assert.ok(committed !== undefined);
  committed({
    tabId: 1,
    frameId: 0,
    documentId: 'doc-1-next',
    documentLifecycle: 'active',
    url: 'https://allowed.example/next',
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(
    scriptCalls.map((call) => call.files?.[0] ?? call.funcName),
    [
      'applyInstalledOverlay',
      'dom-capture/live-overlay-page.js',
      'applyInstalledOverlay',
    ],
  );
  const restoredCommand = scriptCalls.at(-1)?.args?.[0];
  assert.ok(typeof restoredCommand === 'object' && restoredCommand !== null);
  assert.equal(Reflect.get(restoredCommand, 'label'), 'Looking at the page');
  assert.equal(
    Reflect.get(restoredCommand, 'idleMs'),
    LIVE_OVERLAY_IDLE_MS - 120_000,
  );

  // SPA history.pushState onto an exact-page exclusion disposes the overlay in the same document.
  tabs.set(1, {
    url: 'https://allowed.example/checkout',
    documentId: 'doc-1-next',
    incognito: false,
  });
  scriptCalls.length = 0;
  const historyListener = historyListeners[0];
  assert.ok(historyListener !== undefined);
  historyListener({
    tabId: 1,
    frameId: 0,
    documentId: 'doc-1-next',
    documentLifecycle: 'active',
    url: 'https://allowed.example/checkout',
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(
    scriptCalls.map((call) => ({ tabId: call.tabId, fn: call.funcName })),
    [{ tabId: 1, fn: 'clearInstalledOverlay' }],
  );
  assert.equal(installedDocs.has('doc-1-next'), false);

  // Newly opened Ventrilo tab survives a superseded redirect commit and mounts on final commit.
  scriptCalls.length = 0;
  await run(
    `workerOverlay.watchOpenedTabOverlay(7, 'Opening a page', '${THREAD_A}')`,
  );
  assert.equal(scriptCalls.length, 0);
  tabs.set(7, {
    url: 'https://allowed.example/final',
    documentId: 'doc-7-final',
    incognito: false,
  });
  // First commit is already superseded by doc-7-final; pendingOpened must survive it.
  committed({
    tabId: 7,
    frameId: 0,
    documentId: 'doc-7-redirect',
    documentLifecycle: 'active',
    url: 'https://allowed.example/redirect',
  });
  committed({
    tabId: 7,
    frameId: 0,
    documentId: 'doc-7-final',
    documentLifecycle: 'active',
    url: 'https://allowed.example/final',
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(
    scriptCalls.map((call) => call.files?.[0] ?? call.funcName),
    [
      'applyInstalledOverlay',
      'dom-capture/live-overlay-page.js',
      'applyInstalledOverlay',
    ],
  );
  // Frozen tab defers clear until unfrozen; resume listeners are attached only while needed.
  assert.equal(tabUpdatedListeners.size, 0);
  tabs.set(7, {
    url: 'https://allowed.example/final',
    documentId: 'doc-7-final',
    incognito: false,
    frozen: true,
  });
  scriptCalls.length = 0;
  await run('workerOverlay.clearLiveTabOverlay(7)');
  assert.equal(scriptCalls.length, 0);
  assert.equal(tabUpdatedListeners.size, 1);
  tabs.set(7, {
    url: 'https://allowed.example/final',
    documentId: 'doc-7-final',
    incognito: false,
    frozen: false,
  });
  for (const onTabUpdated of Array.from(tabUpdatedListeners))
    onTabUpdated(7, { frozen: false });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(
    scriptCalls.map((call) => ({ tabId: call.tabId, fn: call.funcName })),
    [{ tabId: 7, fn: 'clearInstalledOverlay' }],
  );
  assert.equal(tabUpdatedListeners.size, 0);
  assert.equal(tabActivatedListeners.size, 0);

  // Deferred-ack disconnect race: clearAllLiveTabOverlays during in-flight install
  // forces late completion to tear down immediately and never persist as tracked.
  tabs.set(1, {
    url: 'https://allowed.example/race',
    documentId: 'doc-1-race',
    incognito: false,
  });
  installedDocs.delete('doc-1-race');
  deferNextApplyOnTab = 1;
  scriptCalls.length = 0;
  const inFlightInstall = run(
    `workerOverlay.showLiveTabOverlay({ tab: 1, label: 'Clicking', thread: '${THREAD_A}' })`,
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  const disconnectClear = run('workerOverlay.clearAllLiveTabOverlays()');
  const finishInstall = deferredApplies.shift();
  assert.ok(finishInstall !== undefined);
  finishInstall();
  await Promise.all([inFlightInstall, disconnectClear]);
  assert.equal(installedDocs.has('doc-1-race'), false);
  assert.ok(
    scriptCalls.some(
      (call) => call.tabId === 1 && call.funcName === 'clearInstalledOverlay',
    ),
  );
  // Confirm nothing remained tracked after the raced disconnect.
  scriptCalls.length = 0;
  await run('workerOverlay.clearAllLiveTabOverlays()');
  assert.equal(scriptCalls.length, 0);

  // Deferred-ack policy-update race: exclusion added mid-flight clears the late install.
  tabs.set(1, {
    url: 'https://allowed.example/policy-race',
    documentId: 'doc-1-policy-race',
    incognito: false,
  });
  installedDocs.delete('doc-1-policy-race');
  deferNextApplyOnTab = 1;
  scriptCalls.length = 0;
  const inFlightPolicy = run(
    `workerOverlay.showLiveTabOverlay({ tab: 1, label: 'Clicking', thread: '${THREAD_A}' })`,
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  await run(`
    workerOverlay.useAccountPageExclusions('acct-1', 'gen-1', {
      revision: 2,
      exclusions: { domains: ['excluded.example', 'allowed.example'], pages: [] },
    });
  `);
  const recheckPromise = run('workerOverlay.recheckLiveTabOverlays()');
  const finishPolicyInstall = deferredApplies.shift();
  assert.ok(finishPolicyInstall !== undefined);
  finishPolicyInstall();
  await Promise.all([inFlightPolicy, recheckPromise]);
  assert.equal(installedDocs.has('doc-1-policy-race'), false);
  assert.ok(
    scriptCalls.some(
      (call) => call.tabId === 1 && call.funcName === 'clearInstalledOverlay',
    ),
  );

  // MV3 service-worker restart: startup show on tab 5 does not clobber pre-restart tab 1,
  // and clearing tab 1 is not resurrected by a subsequent recheck or clearAll.
  await run(`
    workerOverlay.useAccountPageExclusions('acct-1', 'gen-1', {
      revision: 3,
      exclusions: { domains: [], pages: [] },
    });
  `);
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 1, label: 'Clicking', thread: '${THREAD_A}' })`,
  );
  delayFirstGet = true;
  run = createWorker();
  await run('workerOverlay.initializeLiveTabOverlay()');
  await run(`
    workerOverlay.useAccountPageExclusions('acct-1', 'gen-1', {
      revision: 3,
      exclusions: { domains: [], pages: [] },
    });
  `);
  const showTab5 = run(
    `workerOverlay.showLiveTabOverlay({ tab: 5, label: 'Typing', thread: '${THREAD_A}' })`,
  );
  const clearTab1 = run('workerOverlay.clearLiveTabOverlay(1)');
  const resumeRead = pendingReads.shift();
  assert.ok(resumeRead !== undefined);
  resumeRead();
  scriptCalls.length = 0;
  await Promise.all([showTab5, clearTab1]);
  assert.ok(
    scriptCalls.some(
      (call) => call.tabId === 1 && call.funcName === 'clearInstalledOverlay',
    ),
  );

  // Disconnect clear removes only the remaining controlled tab (tab 5), never resurrected tab 1.
  scriptCalls.length = 0;
  await run('workerOverlay.clearAllLiveTabOverlays()');
  assert.deepEqual(
    scriptCalls.map((call) => ({ tabId: call.tabId, fn: call.funcName })),
    [{ tabId: 5, fn: 'clearInstalledOverlay' }],
  );

  // Overlay injection failure (e.g. renderer timeout/crash) is isolated with
  // console.warn, never throws, and still allows subsequent disconnect cleanup.
  failExecuteOnTab = 5;
  warnings.length = 0;
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 5, label: 'Clicking', thread: '${THREAD_A}' })`,
  );
  assert.equal(warnings.length, 1);
  failExecuteOnTab = null;
  scriptCalls.length = 0;
  await run('workerOverlay.clearAllLiveTabOverlays()');
  assert.deepEqual(
    scriptCalls.map((call) => ({ tabId: call.tabId, fn: call.funcName })),
    [{ tabId: 5, fn: 'clearInstalledOverlay' }],
  );
});

void it('clears the oldest mounted overlay when tracking exceeds 128 tabs', async () => {
  const cleared: number[] = [];
  const tabs = new Map<number, { url: string; documentId: string }>();
  for (let id = 1; id <= 129; id++)
    tabs.set(id, {
      url: `https://tab-${String(id)}.example/`,
      documentId: `doc-${String(id)}`,
    });
  const installedDocs = new Set<string>();
  const chrome = {
    storage: {
      session: {
        get: () => Promise.resolve({}),
        set: () => Promise.resolve(),
        remove: () => Promise.resolve(),
      },
    },
    tabs: {
      get: (tabId: number) => {
        const tab = tabs.get(tabId);
        if (tab === undefined)
          return Promise.reject(new Error('No tab with id'));
        return Promise.resolve({ id: tabId, url: tab.url, incognito: false });
      },
      onUpdated: {
        addListener: () => undefined,
        removeListener: () => undefined,
      },
      onActivated: {
        addListener: () => undefined,
        removeListener: () => undefined,
      },
    },
    webNavigation: {
      getFrame: ({ tabId }: { tabId: number }) => {
        const tab = tabs.get(tabId);
        if (tab === undefined) return Promise.resolve(null);
        return Promise.resolve({
          documentId: tab.documentId,
          documentLifecycle: 'active',
          url: tab.url,
        });
      },
      onCommitted: { addListener: () => undefined },
      onHistoryStateUpdated: { addListener: () => undefined },
      onReferenceFragmentUpdated: { addListener: () => undefined },
    },
    scripting: {
      executeScript: (injection: {
        target: { tabId: number; documentIds?: string[] };
        files?: string[];
        func?: { name: string };
      }) => {
        const tabId = injection.target.tabId;
        const documentId =
          injection.target.documentIds?.[0] ?? `doc-${String(tabId)}`;
        if (injection.files !== undefined) {
          installedDocs.add(documentId);
          return Promise.resolve([{ documentId, result: undefined }]);
        }
        if (injection.func?.name === 'applyInstalledOverlay')
          return Promise.resolve([
            {
              documentId,
              result: installedDocs.has(documentId) ? 'applied' : 'missing',
            },
          ]);
        if (injection.func?.name === 'clearInstalledOverlay') {
          cleared.push(tabId);
          installedDocs.delete(documentId);
        }
        return Promise.resolve([{ documentId, result: undefined }]);
      },
    },
  };
  const context = createContext({
    chrome,
    crypto,
    URL,
    Date,
    setTimeout,
    clearTimeout,
    console: { warn: () => undefined },
  });
  runInContext(workerSource, context);
  const run = (code: string): Promise<unknown> =>
    Promise.resolve(runInContext(code, context));
  await run(`
    workerOverlay.useAccountPageExclusions('acct-1', 'gen-1', {
      revision: 1,
      exclusions: { domains: [], pages: [] },
    });
  `);
  for (let id = 1; id <= 129; id++)
    await run(
      `workerOverlay.showLiveTabOverlay({ tab: ${String(id)}, label: 'Working', thread: '${THREAD_A}' })`,
    );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(cleared, [1]);
});

void it('handles Stop button pending state, idle timer suspension, token takeover isolation, failure recovery, cloud confirmation teardown, trusted-click guard, and bubbling event isolation', async () => {
  const sent: unknown[] = [];
  let responder: ((message: unknown) => Promise<unknown>) | undefined;
  const env = mountPageBundle({
    reducedMotion: false,
    sendMessage: (message) => {
      sent.push(message);
      if (responder !== undefined) return responder(message);
      return Promise.resolve({ ok: true });
    },
  });
  assert.equal(
    env.controller.apply(
      {
        label: 'Filling in a form',
        token: 'tok-task-a',
        idleMs: LIVE_OVERLAY_IDLE_MS,
      },
      BUILD_A,
    ),
    'applied',
  );
  const host = env.html.children[1];
  assert.ok(host !== undefined && host.shadow !== null);
  const pill = findByClass(host.shadow.children, 'pill');
  const label = findByClass(host.shadow.children, 'label');
  const statusLive = findByClass(host.shadow.children, 'sr-status');
  const button = findByClass(host.shadow.children, 'stop-btn');
  assert.ok(pill !== undefined);
  assert.ok(label !== undefined);
  assert.ok(statusLive !== undefined);
  assert.ok(button !== undefined);
  assert.equal(statusLive.getAttribute('role'), 'status');
  assert.equal(statusLive.getAttribute('aria-live'), 'polite');
  assert.equal(env.timers.size, 1);

  // Stop button stops bubbling pointer, mouse, touch, contextmenu, wheel, key and focus events.
  for (const type of [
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
  ] as const) {
    assert.equal(button.dispatchMockEvent(type, true).stopped, true);
  }
  // Untrusted click on Stop button is ignored.
  button.dispatchMockEvent('click', false);
  assert.equal(sent.length, 0);

  // Hold response to verify pending aria-busy / aria-disabled, suspended idle timer, and duplicate-click guard.
  const firstReply = Promise.withResolvers<unknown>();
  responder = () => firstReply.promise;
  const stopClick = button.dispatchMockEvent('click', true);
  assert.equal(stopClick.stopped, true);
  assert.equal(sent.length, 1);
  assert.equal(
    Reflect.get(Object(sent[0]), 'type'),
    'ventrilo-live-overlay-stop',
  );
  assert.equal(Reflect.get(Object(sent[0]), 'token'), 'tok-task-a');
  assert.equal(button.textContent, 'Stopping…');
  assert.equal(button.getAttribute('aria-label'), 'Stopping Ventrilo task');
  assert.equal(button.getAttribute('aria-busy'), 'true');
  assert.equal(button.getAttribute('aria-disabled'), 'true');
  assert.equal(env.timers.size, 0);
  button.dispatchMockEvent('click', true);
  assert.equal(sent.length, 1);

  // Failed cloud Stop never invents success: re-arms idle timer without extending past
  // the activity deadline, surfaces clear error notice and re-enables Stop.
  firstReply.resolve({ ok: false, error: 'Ventrilo is not connected.' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(host.isConnected, true);
  assert.equal(env.timers.size, 1);
  assert.equal(button.textContent, 'Stop');
  assert.equal(button.getAttribute('aria-label'), 'Stop Ventrilo task');
  assert.equal(button.getAttribute('aria-busy'), null);
  assert.equal(button.getAttribute('aria-disabled'), null);
  assert.equal(label.textContent, "Couldn't stop — check Monitor");
  assert.equal(statusLive.textContent, "Couldn't stop — check Monitor");

  // setHiddenForFind toggles host display synchronously without detaching the host.
  const installedOverlay = env.win['ventriloLiveOverlay'];
  assert.ok(typeof installedOverlay === 'object' && installedOverlay !== null);
  const setHiddenForFind: unknown = Reflect.get(
    installedOverlay,
    'setHiddenForFind',
  );
  assert.equal(typeof setHiddenForFind, 'function');
  if (typeof setHiddenForFind === 'function') {
    Reflect.apply(setHiddenForFind, installedOverlay, [true]);
    assert.deepEqual(host.style.properties.get('display'), {
      value: 'none',
      priority: 'important',
    });
    Reflect.apply(setHiddenForFind, installedOverlay, [false]);
    assert.deepEqual(host.style.properties.get('display'), {
      value: 'block',
      priority: 'important',
    });
  }

  // Rejected transport promise also surfaces failure notice and re-enables Stop.
  responder = () => Promise.reject(new Error('Extension context invalidated.'));
  button.dispatchMockEvent('click', true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(host.isConnected, true);
  assert.equal(env.timers.size, 1);
  assert.equal(button.getAttribute('aria-disabled'), null);
  assert.equal(label.textContent, "Couldn't stop — check Monitor");
  assert.equal(statusLive.textContent, "Couldn't stop — check Monitor");

  // A subsequent live update clears the stale failure notice back to the active operation label.
  assert.equal(
    env.controller.apply(
      { label: 'Clicking', token: 'tok-task-a', idleMs: LIVE_OVERLAY_IDLE_MS },
      BUILD_A,
    ),
    'applied',
  );
  assert.equal(label.textContent, 'Ventrilo · Clicking');
  assert.equal(statusLive.textContent, '');

  // Older pre-Stop Workers report unavailable: hide the inline Stop button instead
  // of advertising a broken retry, and keep showing the unavailable notice until a new token takes over.
  responder = () =>
    Promise.resolve({
      ok: false,
      error: 'Stop is unavailable on this server version. Use Monitor.',
      unavailable: true,
    });
  button.dispatchMockEvent('click', true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(host.isConnected, true);
  assert.equal(button.hidden, true);
  assert.equal(button.getAttribute('aria-disabled'), 'true');
  assert.equal(label.textContent, 'Stop unavailable here — use Monitor');
  assert.equal(statusLive.textContent, 'Stop unavailable here — use Monitor');
  // Adopted CSS must explicitly hide `.stop-btn[hidden]` because `.stop-btn` sets `display: inline-flex`.
  assert.ok(
    host.shadow.adoptedStyleSheets.some((sheet) =>
      /\.stop-btn\[hidden\]\s*\{[^}]*display:\s*none\s*!important/u.test(
        sheet.cssText,
      ),
    ),
  );

  // If task B takes over the tab with a new ownership token, Stop re-enables cleanly;
  // also verify task A's late { ok: true } reply must not dispose task B's pill.
  assert.equal(
    env.controller.apply(
      {
        label: 'Looking at the page',
        token: 'tok-task-a-2',
        idleMs: LIVE_OVERLAY_IDLE_MS,
      },
      BUILD_A,
    ),
    'applied',
  );
  assert.equal(button.hidden, false);
  assert.equal(button.getAttribute('aria-disabled'), null);
  assert.equal(label.textContent, 'Ventrilo · Looking at the page');
  const staleStopReply = Promise.withResolvers<unknown>();
  responder = () => staleStopReply.promise;
  button.dispatchMockEvent('click', true);
  assert.equal(button.getAttribute('aria-busy'), 'true');
  assert.equal(
    env.controller.apply(
      {
        label: 'Looking at the page',
        token: 'tok-task-b',
        idleMs: LIVE_OVERLAY_IDLE_MS,
      },
      BUILD_A,
    ),
    'applied',
  );
  assert.equal(label.textContent, 'Ventrilo · Looking at the page');
  assert.equal(button.getAttribute('aria-busy'), null);
  assert.equal(button.textContent, 'Stop');
  staleStopReply.resolve({ ok: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(host.isConnected, true);

  // Confirmed Stop for current token disposes the overlay cleanly.
  responder = () => Promise.resolve({ ok: true });
  button.dispatchMockEvent('click', true);
  assert.equal(Reflect.get(Object(sent.at(-1)), 'token'), 'tok-task-b');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(host.isConnected, false);
  assert.equal(env.html.children.length, 1);
  assert.equal(env.win['ventriloLiveOverlay'], undefined);
  assert.equal(env.timers.size, 0);
});

void it('validates Stop senders and ownership tokens, persists thread and frozen-tab teardown across SW restarts, clears all tabs of the stopped family, and never invents success on cloud error', async () => {
  const tabs = new Map<
    number,
    { url: string; documentId: string; incognito: boolean; frozen?: boolean }
  >([
    [
      1,
      {
        url: 'https://allowed.example/tab-1',
        documentId: 'doc-1',
        incognito: false,
      },
    ],
    [
      2,
      {
        url: 'https://allowed.example/tab-2',
        documentId: 'doc-2',
        incognito: false,
      },
    ],
    [
      3,
      {
        url: 'https://allowed.example/other-task',
        documentId: 'doc-3',
        incognito: false,
      },
    ],
    [
      4,
      {
        url: 'https://uncontrolled.example/home',
        documentId: 'doc-4',
        incognito: false,
      },
    ],
    [
      5,
      {
        url: 'https://allowed.example/worker-tab',
        documentId: 'doc-5',
        incognito: false,
      },
    ],
  ]);
  const sessionData = new Map<string, unknown>();
  const installedDocs = new Set<string>();
  const appliedTokens = new Map<number, string>();
  let appliedPointsCalls = 0;
  const clearedTabs: number[] = [];
  const stopRequests: string[] = [];
  let failClearOnceOnTab: number | null = null;
  type StopResult =
    | { readonly status: 'stopped'; readonly threads: readonly string[] }
    | { readonly status: 'unavailable' };
  let stopImpl: (thread: string) => Promise<StopResult> = (thread) =>
    Promise.resolve({ status: 'stopped', threads: [thread] });
  const now = 2_000_000;
  type RuntimeMessageListener = (
    message: unknown,
    sender: unknown,
    sendResponse: (response: unknown) => void,
  ) => boolean;
  const runtimeListeners: RuntimeMessageListener[] = [];
  const tabUpdatedListeners = new Set<
    (tabId: number, changeInfo: { frozen?: boolean }) => void
  >();

  const createWorker = () => {
    const chrome = {
      runtime: {
        id: 'ext-live-id',
        onMessage: {
          addListener: (listener: RuntimeMessageListener) => {
            runtimeListeners.push(listener);
          },
        },
      },
      storage: {
        session: {
          get: (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            const result: Record<string, unknown> = {};
            for (const key of list)
              if (sessionData.has(key)) result[key] = sessionData.get(key);
            return Promise.resolve(result);
          },
          set: (values: Record<string, unknown>) => {
            for (const [key, value] of Object.entries(values))
              sessionData.set(key, value);
            return Promise.resolve();
          },
          remove: (keys: string | readonly string[]) => {
            const list = typeof keys === 'string' ? [keys] : keys;
            for (const key of list) sessionData.delete(key);
            return Promise.resolve();
          },
        },
      },
      tabs: {
        get: (tabId: number) => {
          const tab = tabs.get(tabId);
          if (tab === undefined) return Promise.reject(new Error('No tab'));
          return Promise.resolve({ id: tabId, ...tab });
        },
        onUpdated: {
          addListener: (
            listener: (tabId: number, changeInfo: { frozen?: boolean }) => void,
          ) => {
            tabUpdatedListeners.add(listener);
          },
          removeListener: (
            listener: (tabId: number, changeInfo: { frozen?: boolean }) => void,
          ) => {
            tabUpdatedListeners.delete(listener);
          },
        },
        onActivated: {
          addListener: () => undefined,
          removeListener: () => undefined,
        },
      },
      webNavigation: {
        getFrame: ({ tabId }: { tabId: number }) => {
          const tab = tabs.get(tabId);
          if (tab === undefined) return Promise.resolve(null);
          return Promise.resolve({
            documentId: tab.documentId,
            documentLifecycle: 'active',
            url: tab.url,
          });
        },
        onCommitted: { addListener: () => undefined },
        onHistoryStateUpdated: { addListener: () => undefined },
        onReferenceFragmentUpdated: { addListener: () => undefined },
      },
      scripting: {
        executeScript: (injection: {
          target: { tabId: number; documentIds?: string[] };
          files?: string[];
          func?: { name: string };
          args?: readonly unknown[];
        }) => {
          const tabId = injection.target.tabId;
          const documentId =
            injection.target.documentIds?.[0] ??
            tabs.get(tabId)?.documentId ??
            `doc-${String(tabId)}`;
          if (injection.files !== undefined) {
            installedDocs.add(documentId);
            return Promise.resolve([{ documentId, result: undefined }]);
          }
          if (injection.func?.name === 'applyInstalledOverlay') {
            if (!installedDocs.has(documentId))
              return Promise.resolve([{ documentId, result: 'missing' }]);
            const cmd = injection.args?.[0];
            if (typeof cmd === 'object' && cmd !== null) {
              const token: unknown = Reflect.get(cmd, 'token');
              if (typeof token === 'string') appliedTokens.set(tabId, token);
              if (Array.isArray(Reflect.get(cmd, 'points')))
                appliedPointsCalls++;
            }
            return Promise.resolve([{ documentId, result: 'applied' }]);
          }
          if (injection.func?.name === 'clearInstalledOverlay') {
            if (failClearOnceOnTab === tabId) {
              failClearOnceOnTab = null;
              return Promise.reject(
                new Error('Tab froze before clear script ran.'),
              );
            }
            installedDocs.delete(documentId);
            clearedTabs.push(tabId);
            return Promise.resolve([{ documentId, result: undefined }]);
          }
          return Promise.resolve([{ documentId, result: undefined }]);
        },
      },
    };
    const context = createContext({
      chrome,
      crypto,
      URL,
      Date: { now: () => now },
      setTimeout,
      clearTimeout,
      onStopTask: (thread: string) => {
        stopRequests.push(thread);
        return stopImpl(thread);
      },
      console: { warn: () => undefined },
    });
    runInContext(workerSource, context);
    return (code: string): Promise<unknown> =>
      Promise.resolve(runInContext(code, context));
  };

  let run = createWorker();
  await run('workerOverlay.initializeLiveTabOverlay({ onStopTask })');
  await run(`
    workerOverlay.useAccountPageExclusions('acct-1', 'gen-1', {
      revision: 1,
      exclusions: { domains: ['excluded.example'], pages: [] },
    });
  `);

  const sendStop = (
    message: unknown,
    sender: Record<string, unknown>,
  ): Promise<{ handled: boolean; response: unknown }> => {
    const listener = runtimeListeners.at(-1);
    assert.ok(listener !== undefined);
    return new Promise((resolve) => {
      const state = { responded: false };
      let handled = false;
      handled = listener(message, sender, (response) => {
        state.responded = true;
        resolve({ handled, response });
      });
      if (!handled && !state.responded)
        resolve({ handled: false, response: null });
    });
  };

  // Unrelated message is ignored without calling respond.
  const unrelated = await sendStop(
    { type: 'snapshot-resource', nonce: 'n' },
    { id: 'ext-live-id', frameId: 0 },
  );
  assert.deepEqual(unrelated, { handled: false, response: null });

  // Invalid senders are rejected before calling cloud Stop.
  for (const badSender of [
    {
      id: 'wrong-ext',
      frameId: 0,
      documentLifecycle: 'active',
      documentId: 'doc-1',
      tab: { id: 1, incognito: false },
    },
    {
      id: 'ext-live-id',
      frameId: 1,
      documentLifecycle: 'active',
      documentId: 'doc-1',
      tab: { id: 1, incognito: false },
    },
    {
      id: 'ext-live-id',
      frameId: 0,
      documentLifecycle: 'prerender',
      documentId: 'doc-1',
      tab: { id: 1, incognito: false },
    },
    {
      id: 'ext-live-id',
      frameId: 0,
      documentLifecycle: 'active',
      documentId: 'doc-1',
      tab: { id: 1, incognito: true },
    },
    {
      id: 'ext-live-id',
      frameId: 0,
      documentLifecycle: 'active',
      documentId: 'stale-doc',
      tab: { id: 1, incognito: false },
    },
    {
      id: 'ext-live-id',
      frameId: 0,
      documentLifecycle: 'active',
      documentId: 'doc-4',
      tab: { id: 4, incognito: false },
    },
  ]) {
    const rejected = await sendStop(
      { type: 'ventrilo-live-overlay-stop', token: 'tok-any' },
      badSender,
    );
    assert.equal(Reflect.get(Object(rejected.response), 'ok'), false);
  }
  assert.deepEqual(stopRequests, []);

  // Track two tabs for THREAD_A, one frozen tab for worker THREAD_B, and one unrelated tab for THREAD_C.
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 1, label: 'Clicking', thread: '${THREAD_A}' })`,
  );
  const tab1Token = appliedTokens.get(1);
  assert.ok(tab1Token !== undefined);
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 2, label: 'Typing', thread: '${THREAD_A}' })`,
  );
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 5, label: 'Reading', thread: '${THREAD_B}' })`,
  );
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 3, label: 'Looking', thread: '${THREAD_C}' })`,
  );

  // Stale ownership token (e.g. from a superseded task's pill) is rejected without stopping current task.
  const wrongToken = await sendStop(
    { type: 'ventrilo-live-overlay-stop', token: 'stale-token' },
    {
      id: 'ext-live-id',
      frameId: 0,
      documentLifecycle: 'active',
      documentId: 'doc-1',
      tab: { id: 1, incognito: false },
    },
  );
  assert.equal(wrongToken.handled, true);
  assert.equal(Reflect.get(Object(wrongToken.response), 'ok'), false);
  assert.deepEqual(stopRequests, []);

  // Cloud failure (including empty error message) never invents success and leaves overlays mounted.
  stopImpl = () => Promise.reject(new Error(''));
  const failed = await sendStop(
    { type: 'ventrilo-live-overlay-stop', token: tab1Token },
    {
      id: 'ext-live-id',
      frameId: 0,
      documentLifecycle: 'active',
      documentId: 'doc-1',
      tab: { id: 1, incognito: false },
    },
  );
  assert.equal(failed.handled, true);
  assert.equal(Reflect.get(Object(failed.response), 'ok'), false);
  assert.equal(
    Reflect.get(Object(failed.response), 'error'),
    'Could not stop the task.',
  );
  assert.deepEqual(stopRequests, [THREAD_A]);
  assert.deepEqual(clearedTabs, []);

  // Older pre-Stop Workers reject POST /monitor/stop-task with HTTP 405; mark inline Stop
  // unavailable without inventing success or dropping tracking on the controlled tab.
  stopRequests.length = 0;
  clearedTabs.length = 0;
  stopImpl = () => Promise.resolve({ status: 'unavailable' });
  const olderWorker = await sendStop(
    { type: 'ventrilo-live-overlay-stop', token: tab1Token },
    {
      id: 'ext-live-id',
      frameId: 0,
      documentLifecycle: 'active',
      documentId: 'doc-1',
      tab: { id: 1, incognito: false },
    },
  );
  assert.equal(olderWorker.handled, true);
  assert.equal(Reflect.get(Object(olderWorker.response), 'ok'), false);
  assert.equal(Reflect.get(Object(olderWorker.response), 'unavailable'), true);
  assert.deepEqual(stopRequests, [THREAD_A]);
  assert.deepEqual(clearedTabs, []);
  assert.equal(installedDocs.has('doc-1'), true);

  // Disconnect during an in-flight Stop keeps the initiating pill mounted so it can
  // surface failure instead of silently vanishing, while clearing other tabs.
  const heldDisconnectStop = Promise.withResolvers<StopResult>();
  stopImpl = () => heldDisconnectStop.promise;
  clearedTabs.splice(0);
  const disconnectRaceStop = sendStop(
    { type: 'ventrilo-live-overlay-stop', token: tab1Token },
    {
      id: 'ext-live-id',
      frameId: 0,
      documentLifecycle: 'active',
      documentId: 'doc-1',
      tab: { id: 1, incognito: false },
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  await run('workerOverlay.clearAllLiveTabOverlays()');
  const clearedDuringDisconnect: readonly number[] = clearedTabs;
  assert.equal(clearedDuringDisconnect.includes(1), false);
  assert.ok(clearedDuringDisconnect.includes(2));
  heldDisconnectStop.reject(new Error('Ventrilo disconnected.'));
  const disconnectRaceReply = await disconnectRaceStop;
  assert.equal(Reflect.get(Object(disconnectRaceReply.response), 'ok'), false);

  // Re-show tabs 1, 2, 3, and 5 so we can verify SW restart + frozen-tab startup flush.
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 1, label: 'Clicking', thread: '${THREAD_A}' })`,
  );
  const freshTab1Token = appliedTokens.get(1);
  assert.ok(freshTab1Token !== undefined);
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 2, label: 'Typing', thread: '${THREAD_A}' })`,
  );
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 5, label: 'Reading', thread: '${THREAD_B}' })`,
  );
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 3, label: 'Looking', thread: '${THREAD_C}' })`,
  );

  // Freeze worker tab 5, then simulate MV3 service-worker restart before Stop.
  tabs.set(5, {
    url: 'https://allowed.example/worker-tab',
    documentId: 'doc-5',
    incognito: false,
    frozen: true,
  });
  tabUpdatedListeners.clear();
  run = createWorker();
  await run('workerOverlay.initializeLiveTabOverlay({ onStopTask })');
  await run(`
    workerOverlay.useAccountPageExclusions('acct-1', 'gen-1', {
      revision: 1,
      exclusions: { domains: ['excluded.example'], pages: [] },
    });
  `);

  // Confirmed cloud Stop clears tabs 1 and 2 immediately and persists deferred clear for frozen tab 5.
  // Also simulate a mid-teardown injection failure on tab 2 (for example a tab freezing
  // between tabs.get and executeScript) to verify pending teardown stays persisted until Chrome confirms removal.
  stopRequests.length = 0;
  clearedTabs.length = 0;
  failClearOnceOnTab = 2;
  stopImpl = () =>
    Promise.resolve({ status: 'stopped', threads: [THREAD_A, THREAD_B] });
  const confirmed = await sendStop(
    { type: 'ventrilo-live-overlay-stop', token: freshTab1Token },
    {
      id: 'ext-live-id',
      frameId: 0,
      documentLifecycle: 'active',
      documentId: 'doc-1',
      tab: { id: 1, incognito: false },
    },
  );
  assert.equal(confirmed.handled, true);
  assert.equal(Reflect.get(Object(confirmed.response), 'ok'), true);
  assert.deepEqual(stopRequests, [THREAD_A]);
  assert.deepEqual(clearedTabs, [1]);
  assert.equal(installedDocs.has('doc-2'), true);
  assert.equal(installedDocs.has('doc-3'), true);

  // After SW restart (and unfreezing tab 5), startup hydration flushes BOTH tab 2's
  // failed teardown and tab 5's frozen teardown without waiting for another event.
  tabs.set(5, {
    url: 'https://allowed.example/worker-tab',
    documentId: 'doc-5',
    incognito: false,
    frozen: false,
  });
  tabUpdatedListeners.clear();
  run = createWorker();
  await run('workerOverlay.initializeLiveTabOverlay({ onStopTask })');
  await new Promise((resolve) => setTimeout(resolve, 10));
  const clearedAfterUnfreeze: readonly number[] = clearedTabs;
  assert.ok(clearedAfterUnfreeze.includes(2));
  assert.ok(clearedAfterUnfreeze.includes(5));
  assert.equal(installedDocs.has('doc-2'), false);
  assert.equal(installedDocs.has('doc-5'), false);
  assert.equal(tabUpdatedListeners.size, 0);

  // Thread-bound moveLiveTabCursor ignores mismatched expectedThread and applies matching thread.
  await run(`
    workerOverlay.useAccountPageExclusions('acct-1', 'gen-1', {
      revision: 1,
      exclusions: { domains: ['excluded.example'], pages: [] },
    });
  `);
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 1, label: 'Clicking', thread: '${THREAD_A}' })`,
  );
  appliedPointsCalls = 0;
  await run(
    `workerOverlay.moveLiveTabCursor(1, 'doc-1', [{ x: 100, y: 120 }], '${THREAD_B}')`,
  );
  assert.equal(appliedPointsCalls, 0);
  await run(
    `workerOverlay.moveLiveTabCursor(1, 'doc-1', [{ x: 100, y: 120 }], '${THREAD_A}')`,
  );
  assert.equal(appliedPointsCalls, 1);

  // If both a tracked record and a deferred clear for the same tab exist in storage
  // after an interrupted restart, pending teardown takes precedence over stale tracking.
  installedDocs.add('doc-4');
  clearedTabs.length = 0;
  sessionData.set('ventrilo-live-overlay-tabs-v1', [
    {
      tab: 4,
      label: 'Clicking',
      thread: THREAD_A,
      token: 'stale-overlap-tok',
      updatedAt: now,
    },
  ]);
  sessionData.set('ventrilo-live-overlay-deferred-clears-v1', [4]);
  run = createWorker();
  await run('workerOverlay.initializeLiveTabOverlay({ onStopTask })');
  await new Promise((resolve) => setTimeout(resolve, 10));
  const clearedOverlap: readonly number[] = clearedTabs;
  assert.ok(clearedOverlap.includes(4));
  assert.equal(installedDocs.has('doc-4'), false);
  assert.equal(sessionData.has('ventrilo-live-overlay-tabs-v1'), false);
  assert.equal(
    sessionData.has('ventrilo-live-overlay-deferred-clears-v1'),
    false,
  );

  // Clearing 128 tracked tabs does not evict an existing frozen tab's pending deferred clear.
  tabs.set(5, {
    url: 'https://allowed.example/worker-tab',
    documentId: 'doc-5',
    incognito: false,
    frozen: true,
  });
  installedDocs.add('doc-5');
  for (let id = 100; id < 228; id++) {
    tabs.set(id, {
      url: `https://allowed.example/bulk-${String(id)}`,
      documentId: `doc-${String(id)}`,
      incognito: false,
    });
    installedDocs.add(`doc-${String(id)}`);
  }
  sessionData.set(
    'ventrilo-live-overlay-tabs-v1',
    Array.from({ length: 128 }, (_, i) => ({
      tab: 100 + i,
      label: 'Working',
      thread: THREAD_A,
      token: `bulk-tok-${String(i)}`,
      updatedAt: now,
    })),
  );
  sessionData.set('ventrilo-live-overlay-deferred-clears-v1', [5]);
  clearedTabs.length = 0;
  run = createWorker();
  await run('workerOverlay.initializeLiveTabOverlay({ onStopTask })');
  await run(`
    workerOverlay.useAccountPageExclusions('acct-1', 'gen-1', {
      revision: 1,
      exclusions: { domains: ['excluded.example'], pages: [] },
    });
  `);
  await run('workerOverlay.clearAllLiveTabOverlays()');
  // Frozen tab 5 must still be pending teardown after bulk clear of 128 tracked tabs.
  const remainingDeferred = sessionData.get(
    'ventrilo-live-overlay-deferred-clears-v1',
  );
  assert.ok(Array.isArray(remainingDeferred) && remainingDeferred.includes(5));
  tabs.set(5, {
    url: 'https://allowed.example/worker-tab',
    documentId: 'doc-5',
    incognito: false,
    frozen: false,
  });
  for (const listener of Array.from(tabUpdatedListeners))
    listener(5, { frozen: false });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const clearedFrozen: readonly number[] = clearedTabs;
  assert.ok(clearedFrozen.includes(5));
  assert.equal(installedDocs.has('doc-5'), false);

  // When deferredClears already holds 129 frozen tabs and 127 tracked tabs fill
  // the 256 combined budget, admitting another tab is skipped without evicting
  // any pending frozen-tab teardown record during a bulk clear.
  const frozenIds = Array.from({ length: 129 }, (_, i) => 500 + i);
  for (const id of frozenIds) {
    tabs.set(id, {
      url: `https://allowed.example/frozen-${String(id)}`,
      documentId: `doc-${String(id)}`,
      incognito: false,
      frozen: true,
    });
    installedDocs.add(`doc-${String(id)}`);
  }
  tabs.set(999, {
    url: 'https://allowed.example/over-budget',
    documentId: 'doc-999',
    incognito: false,
  });
  sessionData.set(
    'ventrilo-live-overlay-tabs-v1',
    Array.from({ length: 127 }, (_, i) => ({
      tab: 100 + i,
      label: 'Working',
      thread: THREAD_A,
      token: `cap-tok-${String(i)}`,
      updatedAt: now,
    })),
  );
  sessionData.set('ventrilo-live-overlay-deferred-clears-v1', frozenIds);
  run = createWorker();
  await run('workerOverlay.initializeLiveTabOverlay({ onStopTask })');
  await run(`
    workerOverlay.useAccountPageExclusions('acct-1', 'gen-1', {
      revision: 1,
      exclusions: { domains: ['excluded.example'], pages: [] },
    });
  `);
  await run(
    `workerOverlay.showLiveTabOverlay({ tab: 999, label: 'Looking', thread: '${THREAD_A}' })`,
  );
  assert.equal(installedDocs.has('doc-999'), false);
  await run('workerOverlay.clearAllLiveTabOverlays()');
  const retainedFrozen = sessionData.get(
    'ventrilo-live-overlay-deferred-clears-v1',
  );
  assert.ok(
    Array.isArray(retainedFrozen) &&
      retainedFrozen.includes(500) &&
      retainedFrozen.includes(628),
  );
});
