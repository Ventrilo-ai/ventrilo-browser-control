import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createContext, runInContext, type Context } from 'node:vm';

import { fakeDomGlobals } from './page-functions.ts';

import { schedulerResultSchema } from '../../extension/dom-capture/messages.ts';
import { runPageScheduler } from '../../extension/dom-capture/scheduler.ts';

const schedulerBuild = 'a'.repeat(64);

interface PageOptions {
  readonly hidden?: boolean;
  readonly sharedBrand?: WeakSet<object>;
}

/**
 * Builds a VM page with realistic native ResizeObserver, IntersectionObserver,
 * and requestAnimationFrame fakes that record native constructor/method calls
 * and allow tests to drive native browser callbacks deterministically.
 */
function createInstrumentedPage(options: PageOptions = {}): Context {
  const hidden = options.hidden ?? false;
  const sharedBrand = options.sharedBrand ?? new WeakSet<object>();
  const page = createContext({
    ...fakeDomGlobals,
    sharedBrand,
    performance: { now: () => 123.5 },
  });
  runInContext(
    `
    const window = globalThis;
    window.top = window;

    const nativeStats = {
      resizeConstructors: 0,
      resizeObserves: 0,
      resizeUnobserves: 0,
      resizeDisconnects: 0,
      resizeInstances: [],
      intersectionConstructors: 0,
      intersectionObserves: 0,
      intersectionUnobserves: 0,
      intersectionDisconnects: 0,
      intersectionInstances: [],
      rafCalls: 0,
      cafCalls: 0,
      rafQueue: new Map(),
      nextRafId: 0,
    };

    const nativeRequestAnimationFrame = function requestAnimationFrame(callback) {
      nativeStats.rafCalls++;
      const id = ++nativeStats.nextRafId;
      nativeStats.rafQueue.set(id, callback);
      return id;
    };
    const nativeCancelAnimationFrame = function cancelAnimationFrame(id) {
      nativeStats.cafCalls++;
      nativeStats.rafQueue.delete(id);
    };
    Object.defineProperties(window, {
      requestAnimationFrame: {
        value: nativeRequestAnimationFrame,
        writable: true,
        enumerable: true,
        configurable: true,
      },
      cancelAnimationFrame: {
        value: nativeCancelAnimationFrame,
        writable: true,
        enumerable: true,
        configurable: true,
      },
    });
    window.queueMicrotask = (callback) => void Promise.resolve().then(callback);
    window.getComputedStyle = () => ({});

    class NativeResizeObserver {
      constructor(callback) {
        if (typeof callback !== 'function')
          throw new TypeError('ResizeObserver callback must be a function.');
        nativeStats.resizeConstructors++;
        this._callback = callback;
        this._targets = new Map();
        this._disconnected = false;
        nativeStats.resizeInstances.push(this);
      }
      observe(target, opts) {
        nativeStats.resizeObserves++;
        this._disconnected = false;
        this._targets.set(target, opts?.box ?? 'content-box');
      }
      unobserve(target) {
        nativeStats.resizeUnobserves++;
        this._targets.delete(target);
      }
      disconnect() {
        nativeStats.resizeDisconnects++;
        this._disconnected = true;
        this._targets.clear();
      }
      _emit(entries) {
        if (this._disconnected) return;
        const active = entries.filter((entry) => this._targets.has(entry.target));
        if (active.length === 0) return;
        this._callback(active, this);
      }
    }

    class NativeIntersectionObserver {
      constructor(callback, opts = {}) {
        if (typeof callback !== 'function')
          throw new TypeError('IntersectionObserver callback must be a function.');
        nativeStats.intersectionConstructors++;
        this._callback = callback;
        this._targets = new Set();
        this._pendingRecords = [];
        this._root = opts?.root ?? null;
        this._rootMargin = opts?.rootMargin ?? '0px 0px 0px 0px';
        this._scrollMargin = opts?.scrollMargin ?? '0px 0px 0px 0px';
        const rawThreshold = opts?.threshold ?? 0;
        this._thresholds = Array.isArray(rawThreshold)
          ? [...rawThreshold].sort((a, b) => a - b)
          : [rawThreshold];
        this._delay = opts?.delay ?? 0;
        this._trackVisibility = opts?.trackVisibility ?? false;
        nativeStats.intersectionInstances.push(this);
      }
      get root() { return this._root; }
      get rootMargin() { return this._rootMargin; }
      get scrollMargin() { return this._scrollMargin; }
      get thresholds() { return this._thresholds; }
      get delay() { return this._delay; }
      get trackVisibility() { return this._trackVisibility; }
      observe(target) {
        if (!sharedBrand.has(target))
          throw new TypeError('Target must be an Element.');
        nativeStats.intersectionObserves++;
        this._targets.add(target);
      }
      unobserve(target) {
        if (!sharedBrand.has(target))
          throw new TypeError('Target must be an Element.');
        nativeStats.intersectionUnobserves++;
        this._targets.delete(target);
      }
      disconnect() {
        nativeStats.intersectionDisconnects++;
        this._targets.clear();
        this._pendingRecords = [];
      }
      takeRecords() {
        const drained = this._pendingRecords;
        this._pendingRecords = [];
        return drained;
      }
      _emit(entries) {
        const active = entries.filter((entry) => this._targets.has(entry.target));
        if (active.length === 0) return;
        this._callback(active, this);
      }
    }

    Object.defineProperties(window, {
      ResizeObserver: {
        value: NativeResizeObserver,
        writable: true,
        enumerable: false,
        configurable: true,
      },
      IntersectionObserver: {
        value: NativeIntersectionObserver,
        writable: true,
        enumerable: false,
        configurable: true,
      },
      IntersectionObserverEntry: {
        value: class NativeIntersectionObserverEntry {},
        writable: true,
        enumerable: false,
        configurable: true,
      },
      ResizeObserverEntry: {
        value: class NativeResizeObserverEntry {},
        writable: true,
        enumerable: false,
        configurable: true,
      },
    });

    class Element {
      constructor() {
        sharedBrand.add(this);
      }
      hasAttribute() {
        if (!sharedBrand.has(this)) throw new TypeError('Illegal invocation');
        return false;
      }
    }
    window.Element = Element;
    const document = {
      hidden: ${JSON.stringify(hidden)},
      addEventListener() {},
      removeEventListener() {},
      getAnimations: () => [],
    };
    window.document = document;
    const scheduler = { yield: () => Promise.resolve() };
    window.scheduler = scheduler;

    function makeResizeEntry(target, inlineSize, blockSize) {
      const box = [{ inlineSize, blockSize }];
      return {
        target,
        contentRect: { width: inlineSize, height: blockSize },
        contentBoxSize: box,
        borderBoxSize: box,
        devicePixelContentBoxSize: box,
      };
    }

    function makeIntersectionEntry(
      target,
      { isIntersecting = true, intersectionRatio = 1, isVisible = false } = {},
    ) {
      return {
        target,
        isIntersecting,
        intersectionRatio,
        isVisible,
        time: 100,
      };
    }

    function flushNativeRaf(timestamp = 16.6) {
      const batch = [...nativeStats.rafQueue.entries()];
      for (const [id, fn] of batch) {
        if (!nativeStats.rafQueue.has(id)) continue;
        nativeStats.rafQueue.delete(id);
        fn(timestamp);
      }
    }
    `,
    page,
  );
  return page;
}

/**
 * Adds visibilitychange dispatch and WebIDL DOM prototype getters so hidden
 * `advance()` can measure ResizeObserver and IntersectionObserver targets.
 */
function wireHiddenLayoutSupport(page: Context): void {
  runInContext(
    `
    const listeners = new Map();
    document.addEventListener = (type, fn) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    };
    document.removeEventListener = (type, fn) => {
      const list = listeners.get(type) ?? [];
      listeners.set(type, list.filter((item) => item !== fn));
    };
    function dispatchVisibilityChange() {
      for (const fn of listeners.get('visibilitychange') ?? []) {
        fn({ isTrusted: true });
      }
    }
    function setHidden(nextHidden) {
      document.hidden = nextHidden;
      dispatchVisibilityChange();
    }

    Object.defineProperties(Element.prototype, {
      getBoundingClientRect: {
        value() {
          const left = this._left ?? 0;
          const top = this._top ?? 0;
          const width = this._width ?? 120;
          const height = this._height ?? 60;
          return {
            left,
            top,
            right: left + width,
            bottom: top + height,
            width,
            height,
          };
        },
        configurable: true,
      },
      getClientRects: {
        value() {
          return [{ width: this._width ?? 120, height: this._height ?? 60 }];
        },
        configurable: true,
      },
      querySelectorAll: {
        value() { return []; },
        configurable: true,
      },
      assignedSlot: { get() { return null; }, configurable: true },
      ownerDocument: { get() { return document; }, configurable: true },
      clientWidth: { get() { return this._clientWidth ?? 120; }, configurable: true },
      clientHeight: { get() { return this._clientHeight ?? 60; }, configurable: true },
      clientLeft: { get() { return 0; }, configurable: true },
      clientTop: { get() { return 0; }, configurable: true },
    });
    class HTMLElement extends Element {
      constructor(width = 120, height = 60, left = 0, top = 0) {
        super();
        this._width = width;
        this._height = height;
        this._left = left;
        this._top = top;
      }
    }
    window.HTMLElement = HTMLElement;
    window.Node = {
      DOCUMENT_NODE: 9,
      prototype: Object.defineProperties(
        {
          getRootNode() { return document; },
        },
        {
          ownerDocument: { get() { return document; }, configurable: true },
          parentElement: { get() { return null; }, configurable: true },
          isConnected: { get() { return true; }, configurable: true },
          nodeType: { get() { return 1; }, configurable: true },
        },
      ),
    };
    window.Document = {
      prototype: Object.defineProperties(
        {
          getAnimations() { return []; },
        },
        {
          hidden: { get() { return document.hidden; }, configurable: true },
          timeline: { get() { return null; }, configurable: true },
          documentElement: { get() { return document.documentElement; }, configurable: true },
          scrollingElement: { get() { return document.scrollingElement; }, configurable: true },
          body: { get() { return document.body; }, configurable: true },
        },
      ),
    };
    window.EventTarget = {
      prototype: {
        addEventListener(type, fn) { document.addEventListener(type, fn); },
        removeEventListener(type, fn) { document.removeEventListener(type, fn); },
      },
    };
    window.HTMLImageElement = class extends HTMLElement {};
    window.HTMLInputElement = class extends HTMLElement {};
    window.HTMLTextAreaElement = class extends HTMLElement {};
    window.HTMLSelectElement = class extends HTMLElement {};
    window.HTMLVideoElement = class extends HTMLElement {};
    window.HTMLCanvasElement = class extends HTMLElement {};
    window.HTMLIFrameElement = class extends HTMLElement {};
    window.HTMLAudioElement = class extends HTMLElement {};
    window.HTMLEmbedElement = class extends HTMLElement {};
    window.HTMLObjectElement = class extends HTMLElement {};
    window.ShadowRoot = class {};
    window.DOMRectReadOnly = class {
      constructor(x, y, width, height) {
        this.x = x; this.y = y; this.width = width; this.height = height;
        this.left = x; this.top = y; this.right = x + width; this.bottom = y + height;
      }
    };
    const docEl = new HTMLElement(800, 600);
    docEl._clientWidth = 800;
    docEl._clientHeight = 600;
    document.documentElement = docEl;
    document.scrollingElement = docEl;
    document.body = docEl;
    window.getComputedStyle = (target) => ({
      display: 'block',
      writingMode: 'horizontal-tb',
      boxSizing: 'content-box',
      scrollbarGutter: 'auto',
      scrollbarWidth: 'none',
      overflowX: 'visible',
      overflowY: 'visible',
      columnCount: 'auto',
      columnWidth: 'auto',
      paddingLeft: '0px',
      paddingTop: '0px',
      paddingRight: '0px',
      paddingBottom: '0px',
      borderLeftWidth: '0px',
      borderTopWidth: '0px',
      borderRightWidth: '0px',
      borderBottomWidth: '0px',
      width: \`\${target._width ?? 120}px\`,
      height: \`\${target._height ?? 60}px\`,
      position: 'static',
      contain: 'none',
      contentVisibility: 'visible',
      containerType: 'normal',
      transform: 'none',
      translate: 'none',
      rotate: 'none',
      scale: 'none',
      perspective: 'none',
      filter: 'none',
      backdropFilter: 'none',
      willChange: 'auto',
    });
    `,
    page,
  );
}

async function runScheduler(
  page: Context,
  type: 'install' | 'advance',
  namespace = '',
  build = schedulerBuild,
) {
  const result: unknown = await runInContext(
    `(${runPageScheduler.toString()})({ type: ${JSON.stringify(type)} }, ${JSON.stringify(build)}, ${JSON.stringify(namespace)})`,
    page,
  );
  const parsed = schedulerResultSchema.parse(result);
  assert.equal(parsed.ok, true, parsed.ok ? undefined : parsed.error);
  return parsed;
}

void describe('page interference: WebIDL interface & global surface parity', () => {
  void it('preserves WebIDL constructor metadata, prototype enumerability, and toStringTag on observers', async () => {
    const page = createInstrumentedPage();
    await runScheduler(page, 'install');

    const inspection: unknown = structuredClone(
      runInContext(
        `
        const describeProto = (ctor) => {
          const members = {};
          for (const key of Object.getOwnPropertyNames(ctor.prototype)) {
            const d = Object.getOwnPropertyDescriptor(ctor.prototype, key);
            members[key] = {
              enumerable: d.enumerable,
              configurable: d.configurable,
              isMethod: typeof d.value === 'function',
              writable: d.writable ?? null,
              hasGetter: typeof d.get === 'function',
            };
          }
          return members;
        };
        const enumerated = (instance) => {
          const keys = [];
          for (const prop in instance) keys.push(prop);
          return keys.sort();
        };
        const io = new window.IntersectionObserver(() => {});
        const ro = new window.ResizeObserver(() => {});
        ({
          ioName: window.IntersectionObserver.name,
          ioLength: window.IntersectionObserver.length,
          ioTag: Object.prototype.toString.call(io),
          ioEnumerated: enumerated(io),
          ioProto: describeProto(window.IntersectionObserver),
          roName: window.ResizeObserver.name,
          roLength: window.ResizeObserver.length,
          roObserveLength: window.ResizeObserver.prototype.observe.length,
          roTag: Object.prototype.toString.call(ro),
          roEnumerated: enumerated(ro),
          roProto: describeProto(window.ResizeObserver),
        });
        `,
        page,
      ),
    );

    const methodDesc = {
      enumerable: true,
      configurable: true,
      isMethod: true,
      writable: true,
      hasGetter: false,
    };
    const getterDesc = {
      enumerable: true,
      configurable: true,
      isMethod: false,
      writable: null,
      hasGetter: true,
    };
    const ctorDesc = { ...methodDesc, enumerable: false };

    assert.deepEqual(inspection, {
      ioName: 'IntersectionObserver',
      ioLength: 1,
      ioTag: '[object IntersectionObserver]',
      ioEnumerated: [
        'delay',
        'disconnect',
        'observe',
        'root',
        'rootMargin',
        'scrollMargin',
        'takeRecords',
        'thresholds',
        'trackVisibility',
        'unobserve',
      ],
      ioProto: {
        constructor: ctorDesc,
        root: getterDesc,
        rootMargin: getterDesc,
        scrollMargin: getterDesc,
        thresholds: getterDesc,
        delay: getterDesc,
        trackVisibility: getterDesc,
        observe: methodDesc,
        unobserve: methodDesc,
        disconnect: methodDesc,
        takeRecords: methodDesc,
      },
      roName: 'ResizeObserver',
      roLength: 1,
      roObserveLength: 1,
      roTag: '[object ResizeObserver]',
      roEnumerated: ['disconnect', 'observe', 'unobserve'],
      roProto: {
        constructor: ctorDesc,
        observe: methodDesc,
        unobserve: methodDesc,
        disconnect: methodDesc,
      },
    });
  });

  void it('preserves WebIDL function metadata and strict-mode receiver on requestAnimationFrame and cancelAnimationFrame', async () => {
    const page = createInstrumentedPage();
    await runScheduler(page, 'install');

    const result: unknown = structuredClone(
      runInContext(
        `
        let strictReceiver = 'unset';
        let receivedTimestamp = null;
        window.requestAnimationFrame(function (ts) {
          'use strict';
          strictReceiver = this === undefined ? 'undefined' : typeof this;
          receivedTimestamp = ts;
        });
        flushNativeRaf(42.25);
        ({
          rafName: window.requestAnimationFrame.name,
          rafLength: window.requestAnimationFrame.length,
          cafName: window.cancelAnimationFrame.name,
          cafLength: window.cancelAnimationFrame.length,
          strictReceiver,
          receivedTimestamp,
        });
        `,
        page,
      ),
    );

    assert.deepEqual(result, {
      rafName: 'requestAnimationFrame',
      rafLength: 1,
      cafName: 'cancelAnimationFrame',
      cafLength: 1,
      strictReceiver: 'undefined',
      receivedTimestamp: 42.25,
    });

    // Also verify strict-mode receiver, error isolation, and no native replay during hidden advance().
    const hiddenPage = createInstrumentedPage({ hidden: true });
    wireHiddenLayoutSupport(hiddenPage);
    await runScheduler(hiddenPage, 'install');
    runInContext(
      `
      globalThis._advRaf = { receivers: [], ran: [] };
      window.requestAnimationFrame(function () {
        'use strict';
        globalThis._advRaf.receivers.push(this === undefined ? 'undefined' : typeof this);
        globalThis._advRaf.ran.push('boom');
        throw new Error('hidden raf failure');
      });
      window.requestAnimationFrame(function () {
        'use strict';
        globalThis._advRaf.receivers.push(this === undefined ? 'undefined' : typeof this);
        globalThis._advRaf.ran.push('ok');
      });
      `,
      hiddenPage,
    );
    const advState = await runScheduler(hiddenPage, 'advance');
    const advResult: unknown = structuredClone(
      runInContext(
        `(() => {
        // Subsequent native flush must not replay callbacks already executed by advance().
        flushNativeRaf(99);
        return globalThis._advRaf;
        })()`,
        hiddenPage,
      ),
    );
    assert.equal(advState.callbackErrors, 1);
    assert.deepEqual(advResult, {
      receivers: ['undefined', 'undefined'],
      ran: ['boom', 'ok'],
    });
  });

  void it('matches native window property enumerability and hides internal scheduler slots from enumeration', async () => {
    const page = createInstrumentedPage();
    const namespace = `:${'a'.repeat(32)}`;
    await runScheduler(page, 'install', '');
    await runScheduler(page, 'install', namespace);

    const result: unknown = structuredClone(
      runInContext(
        `
        const desc = (name) => {
          const d = Object.getOwnPropertyDescriptor(window, name);
          return {
            enumerable: d.enumerable,
            writable: d.writable,
            configurable: d.configurable,
          };
        };
        const forInKeys = [];
        for (const k in window) forInKeys.push(k);
        ({
          raf: desc('requestAnimationFrame'),
          caf: desc('cancelAnimationFrame'),
          ro: desc('ResizeObserver'),
          io: desc('IntersectionObserver'),
          leakedInObjectKeys: Object.keys(window).filter((k) => k.startsWith('ventrilo')),
          leakedInForIn: forInKeys.filter((k) => k.startsWith('ventrilo')),
        });
        `,
        page,
      ),
    );

    assert.deepEqual(result, {
      raf: { enumerable: true, writable: true, configurable: true },
      caf: { enumerable: true, writable: true, configurable: true },
      ro: { enumerable: false, writable: true, configurable: true },
      io: { enumerable: false, writable: true, configurable: true },
      leakedInObjectKeys: [],
      leakedInForIn: [],
    });
  });

  void it('supports ES6 subclassing and enforces new-only construction on wrapped observers', async () => {
    const page = createInstrumentedPage();
    await runScheduler(page, 'install');

    const result: unknown = structuredClone(
      runInContext(
        `
        const ioWithoutNew = (() => {
          try { window.IntersectionObserver(() => {}); return 'ok'; }
          catch (err) { return err.name; }
        })();
        const roWithoutNew = (() => {
          try { window.ResizeObserver(() => {}); return 'ok'; }
          catch (err) { return err.name; }
        })();

        class SubIO extends window.IntersectionObserver {
          constructor(cb, opts) {
            super(cb, opts);
            this.tag = 'sub-io';
          }
        }
        class SubRO extends window.ResizeObserver {
          constructor(cb) {
            super(cb);
            this.tag = 'sub-ro';
          }
        }

        const el = new Element();
        let ioCbObserver = null;
        let roCbObserver = null;
        const subIo = new SubIO((entries, obs) => { ioCbObserver = obs; }, {
          rootMargin: '4px 4px 4px 4px',
        });
        subIo.observe(el);
        nativeStats.intersectionInstances.at(-1)._emit([makeIntersectionEntry(el)]);

        const subRo = new SubRO((entries, obs) => { roCbObserver = obs; });
        subRo.observe(el);
        nativeStats.resizeInstances.at(-1)._emit([makeResizeEntry(el, 100, 50)]);

        ({
          ioWithoutNew,
          roWithoutNew,
          subIoInstanceOfSub: subIo instanceof SubIO,
          subIoInstanceOfBase: subIo instanceof window.IntersectionObserver,
          subIoTag: subIo.tag,
          subIoMargin: subIo.rootMargin,
          subIoCbMatches: ioCbObserver === subIo,
          subRoInstanceOfSub: subRo instanceof SubRO,
          subRoInstanceOfBase: subRo instanceof window.ResizeObserver,
          subRoTag: subRo.tag,
          subRoCbMatches: roCbObserver === subRo,
        });
        `,
        page,
      ),
    );

    assert.deepEqual(result, {
      ioWithoutNew: 'TypeError',
      roWithoutNew: 'TypeError',
      subIoInstanceOfSub: true,
      subIoInstanceOfBase: true,
      subIoTag: 'sub-io',
      subIoMargin: '4px 4px 4px 4px',
      subIoCbMatches: true,
      subRoInstanceOfSub: true,
      subRoInstanceOfBase: true,
      subRoTag: 'sub-ro',
      subRoCbMatches: true,
    });
  });
});

void describe('page interference: framework & library monkey-patching compatibility', () => {
  void it('survives Zone.js patchClass enumeration on IntersectionObserver (default) and ResizeObserver (WebIDL parity)', async () => {
    const page = createInstrumentedPage();
    await runScheduler(page, 'install');

    const result: unknown = structuredClone(
      runInContext(
        `
        // Faithful copy of Angular zone.js patchClass(className) from
        // packages/zone.js/lib/common/utils.ts. Zone.js patches
        // IntersectionObserver via patchClass by default; applying it to
        // ResizeObserver as well exercises its matching WebIDL enumerability.
        const originalInstanceKey = '__zone_symbol__originalInstance';
        let zoneWrappedCalls = 0;
        function wrapWithZone(fn) {
          return function (...args) {
            zoneWrappedCalls++;
            return fn.apply(this, args);
          };
        }
        function zonePatchClass(className) {
          const OriginalClass = window[className];
          window[className] = function (...args) {
            const bound = args.map((arg) =>
              typeof arg === 'function' ? wrapWithZone(arg) : arg,
            );
            this[originalInstanceKey] = new OriginalClass(...bound);
          };
          const instance = new OriginalClass(function () {});
          for (const prop in instance) {
            if (typeof instance[prop] === 'function') {
              window[className].prototype[prop] = function (...args) {
                return this[originalInstanceKey][prop].apply(
                  this[originalInstanceKey],
                  args,
                );
              };
            } else {
              Object.defineProperty(window[className].prototype, prop, {
                get() { return this[originalInstanceKey][prop]; },
                set(fn) {
                  this[originalInstanceKey][prop] =
                    typeof fn === 'function' ? wrapWithZone(fn) : fn;
                },
              });
            }
          }
        }

        zonePatchClass('IntersectionObserver');
        zonePatchClass('ResizeObserver');

        const el = new Element();
        let ioEntriesCount = 0;
        let ioObserverHasDisconnect = false;
        const io = new window.IntersectionObserver((entries, obs) => {
          ioEntriesCount += entries.length;
          ioObserverHasDisconnect = typeof obs.disconnect === 'function';
        }, { rootMargin: '12px 0px 12px 0px' });
        io.observe(el);
        const ioMargin = io.rootMargin;
        const ioThresholds = io.thresholds;
        nativeStats.intersectionInstances.at(-1)._emit([makeIntersectionEntry(el)]);
        const drained = io.takeRecords();
        io.unobserve(el);
        io.disconnect();

        let roEntriesCount = 0;
        let roObserverHasDisconnect = false;
        const ro = new window.ResizeObserver((entries, obs) => {
          roEntriesCount += entries.length;
          roObserverHasDisconnect = typeof obs.disconnect === 'function';
        });
        ro.observe(el);
        nativeStats.resizeInstances.at(-1)._emit([makeResizeEntry(el, 240, 80)]);
        ro.unobserve(el);
        ro.disconnect();

        ({
          zoneWrappedCalls,
          ioEntriesCount,
          ioObserverHasDisconnect,
          ioMargin,
          ioThresholds,
          drainedLength: drained.length,
          roEntriesCount,
          roObserverHasDisconnect,
        });
        `,
        page,
      ),
    );

    assert.deepEqual(result, {
      zoneWrappedCalls: 2,
      ioEntriesCount: 1,
      ioObserverHasDisconnect: true,
      ioMargin: '12px 0px 12px 0px',
      ioThresholds: [0],
      drainedLength: 0,
      roEntriesCount: 1,
      roObserverHasDisconnect: true,
    });
  });

  void it('preserves page-replaced globals (e.g. Sentry, Sinon, Zone.js) across scheduler retirement', async () => {
    const page = createInstrumentedPage();
    await runScheduler(page, 'install');

    const result: unknown = structuredClone(
      runInContext(
        `
        const customIO = function CustomIO() {};
        const customRO = function CustomRO() {};
        const customRAF = () => 999;
        const customCAF = () => {};
        window.IntersectionObserver = customIO;
        window.ResizeObserver = customRO;
        window.requestAnimationFrame = customRAF;
        window.cancelAnimationFrame = customCAF;

        let disposeThrew = false;
        try {
          window.ventriloAnimationScheduler.dispose();
        } catch {
          disposeThrew = true;
        }
        ({
          disposeThrew,
          ioPreserved: window.IntersectionObserver === customIO,
          roPreserved: window.ResizeObserver === customRO,
          rafPreserved: window.requestAnimationFrame === customRAF,
          cafPreserved: window.cancelAnimationFrame === customCAF,
        });
        `,
        page,
      ),
    );

    assert.deepEqual(result, {
      disposeThrew: true,
      ioPreserved: true,
      roPreserved: true,
      rafPreserved: true,
      cafPreserved: true,
    });
  });

  void it('preserves native TypeError validation semantics on invalid arguments and receivers', async () => {
    const page = createInstrumentedPage();
    await runScheduler(page, 'install');

    const result: unknown = structuredClone(
      runInContext(
        `
        const errorName = (fn) => {
          try { fn(); return 'ok'; }
          catch (err) { return err.name; }
        };
        const el = new Element();
        const ro = new window.ResizeObserver(() => {});
        const io = new window.IntersectionObserver(() => {});
        ({
          roBadCallback: errorName(() => new window.ResizeObserver(null)),
          ioBadCallback: errorName(() => new window.IntersectionObserver(123)),
          roBadTarget: errorName(() => ro.observe({})),
          roBadUnobserve: errorName(() => ro.unobserve(null)),
          ioBadTarget: errorName(() => io.observe({})),
          roPrimitiveOptions: errorName(() => ro.observe(el, 'border-box')),
          roInvalidBox: errorName(() => ro.observe(el, { box: 'margin-box' })),
          roSymbolBox: errorName(() => ro.observe(el, { box: Symbol('box') })),
          roNullOptions: errorName(() => ro.observe(el, null)),
          roValidBorderBox: errorName(() => ro.observe(el, { box: 'border-box' })),
          roBadReceiver: errorName(() => window.ResizeObserver.prototype.observe.call({}, el)),
          ioBadReceiver: errorName(() => window.IntersectionObserver.prototype.disconnect.call({})),
          rafBadCallback: errorName(() => window.requestAnimationFrame('not-a-fn')),
          cafUnknownHandle: errorName(() => window.cancelAnimationFrame(-1)),
        });
        `,
        page,
      ),
    );

    assert.deepEqual(result, {
      roBadCallback: 'TypeError',
      ioBadCallback: 'TypeError',
      roBadTarget: 'TypeError',
      roBadUnobserve: 'TypeError',
      ioBadTarget: 'TypeError',
      roPrimitiveOptions: 'TypeError',
      roInvalidBox: 'TypeError',
      roSymbolBox: 'TypeError',
      roNullOptions: 'ok',
      roValidBorderBox: 'ok',
      roBadReceiver: 'TypeError',
      ioBadReceiver: 'TypeError',
      rafBadCallback: 'TypeError',
      cafUnknownHandle: 'ok',
    });
  });
});

void describe('page interference: visible-tab pass-through and handoff fidelity', () => {
  void it('delivers initial ResizeObserver callback for 0x0 / collapsed elements on a visible tab', async () => {
    const page = createInstrumentedPage({ hidden: false });
    await runScheduler(page, 'install');

    const result: unknown = structuredClone(
      runInContext(
        `
        const el = new Element();
        const received = [];
        const ro = new window.ResizeObserver((entries) => {
          for (const entry of entries) {
            received.push([
              entry.contentBoxSize[0].inlineSize,
              entry.contentBoxSize[0].blockSize,
            ]);
          }
        });
        ro.observe(el);
        // Chrome delivers an initial 0x0 entry when observing a display:none or 0x0 element.
        nativeStats.resizeInstances.at(-1)._emit([makeResizeEntry(el, 0, 0)]);

        // Unobserving and re-observing a 0x0 element should also deliver its initial entry.
        ro.unobserve(el);
        ro.observe(el);
        nativeStats.resizeInstances.at(-1)._emit([makeResizeEntry(el, 0, 0)]);
        received;
        `,
        page,
      ),
    );

    assert.deepEqual(result, [
      [0, 0],
      [0, 0],
    ]);

    // Hidden advancement must also deliver one initial 0x0 entry (and not repeat while unchanged).
    const hiddenPage = createInstrumentedPage({ hidden: true });
    wireHiddenLayoutSupport(hiddenPage);
    await runScheduler(hiddenPage, 'install');
    runInContext(
      `
      const zeroEl = new HTMLElement(0, 0);
      globalThis._zeroHidden = [];
      const ro = new window.ResizeObserver((entries) => {
        for (const e of entries) {
          globalThis._zeroHidden.push([
            e.contentBoxSize[0].inlineSize,
            e.contentBoxSize[0].blockSize,
          ]);
        }
      });
      ro.observe(zeroEl);
      `,
      hiddenPage,
    );
    await runScheduler(hiddenPage, 'advance');
    await runScheduler(hiddenPage, 'advance');
    assert.deepEqual(
      structuredClone(runInContext('globalThis._zeroHidden', hiddenPage)),
      [[0, 0]],
    );
  });

  void it('does not recreate or disconnect native ResizeObserver on visible observe and unobserve', async () => {
    const page = createInstrumentedPage({ hidden: false });
    await runScheduler(page, 'install');

    const result: unknown = structuredClone(
      runInContext(
        `
        const ro = new window.ResizeObserver(() => {});
        const elements = Array.from({ length: 50 }, () => new Element());
        for (const el of elements) ro.observe(el);
        for (let i = 0; i < 10; i++) ro.unobserve(elements[i]);
        ({
          constructors: nativeStats.resizeConstructors,
          observes: nativeStats.resizeObserves,
          unobserves: nativeStats.resizeUnobserves,
          disconnects: nativeStats.resizeDisconnects,
        });
        `,
        page,
      ),
    );

    assert.deepEqual(result, {
      constructors: 1,
      observes: 50,
      unobserves: 10,
      disconnects: 0,
    });
  });

  void it('passes visible-tab native ResizeObserver and IntersectionObserver batches through without dropping entries when never background-synthesized', async () => {
    const page = createInstrumentedPage({ hidden: false });
    await runScheduler(page, 'install');

    const result: unknown = structuredClone(
      runInContext(
        `
        const el = new Element();
        const roEvents = [];
        const ro = new window.ResizeObserver(function (entries, observer) {
          roEvents.push({
            count: entries.length,
            thisMatches: this === ro,
            argMatches: observer === ro,
          });
        });
        ro.observe(el);
        nativeStats.resizeInstances.at(-1)._emit([makeResizeEntry(el, 100, 40)]);
        nativeStats.resizeInstances.at(-1)._emit([makeResizeEntry(el, 100, 40)]);

        const ioEvents = [];
        const io = new window.IntersectionObserver(function (entries, observer) {
          ioEvents.push({
            count: entries.length,
            thisMatches: this === io,
            argMatches: observer === io,
          });
        }, { threshold: [0, 0.5, 1] });
        io.observe(el);
        nativeStats.intersectionInstances.at(-1)._emit([
          makeIntersectionEntry(el, { isIntersecting: true, intersectionRatio: 0.6 }),
        ]);
        nativeStats.intersectionInstances.at(-1)._emit([
          makeIntersectionEntry(el, { isIntersecting: true, intersectionRatio: 0.8 }),
        ]);

        ({ roEvents, ioEvents });
        `,
        page,
      ),
    );

    assert.deepEqual(result, {
      roEvents: [
        { count: 1, thisMatches: true, argMatches: true },
        { count: 1, thisMatches: true, argMatches: true },
      ],
      ioEvents: [
        { count: 1, thisMatches: true, argMatches: true },
        { count: 1, thisMatches: true, argMatches: true },
      ],
    });
  });

  void it('renews native observers on visibility handoff when hidden synthesis diverged, and deduplicates unchanged handoff once', async () => {
    const page = createInstrumentedPage({ hidden: false });
    wireHiddenLayoutSupport(page);
    await runScheduler(page, 'install');

    // Scenario A: visible state A -> hidden synthesis state B -> return to A on visibility handoff.
    // Without native renewal, the original native observer would still hold A and stay silent.
    runInContext(
      `
      const elReturn = new HTMLElement(100, 50, 0, 0);
      const elStay = new HTMLElement(120, 60, 0, 0);
      const roSeen = { return: [], stay: [] };
      const ioSeen = { return: [], stay: [] };

      const ro = new window.ResizeObserver((entries) => {
        for (const e of entries) {
          const bucket = e.target === elReturn ? roSeen.return : roSeen.stay;
          bucket.push([e.contentBoxSize[0].inlineSize, e.contentBoxSize[0].blockSize]);
        }
      });
      ro.observe(elReturn);
      ro.observe(elStay, { box: 'border-box' });
      const initialNativeRo = nativeStats.resizeInstances.at(-1);
      initialNativeRo._emit([
        makeResizeEntry(elReturn, 100, 50),
        makeResizeEntry(elStay, 120, 60),
      ]);

      const io = new window.IntersectionObserver((entries) => {
        for (const e of entries) {
          const bucket = e.target === elReturn ? ioSeen.return : ioSeen.stay;
          bucket.push(e.isIntersecting);
        }
      });
      io.observe(elReturn);
      io.observe(elStay);
      const initialNativeIo = nativeStats.intersectionInstances.at(-1);
      initialNativeIo._emit([
        makeIntersectionEntry(elReturn, { isIntersecting: true, intersectionRatio: 1 }),
        makeIntersectionEntry(elStay, { isIntersecting: true, intersectionRatio: 1 }),
      ]);

      // Hide tab and mutate layout: elReturn moves to 200x80 and off-screen; elStay moves to 160x70.
      setHidden(true);
      elReturn._width = 200;
      elReturn._height = 80;
      elReturn._left = 2000;
      elStay._width = 160;
      elStay._height = 70;
      globalThis._handoff = {
        elReturn,
        elStay,
        roSeen,
        ioSeen,
        initialNativeRo,
        initialNativeIo,
      };
      `,
      page,
    );

    await runScheduler(page, 'advance');

    const result: unknown = structuredClone(
      runInContext(
        `(() => {
        const {
          elReturn,
          elStay,
          roSeen,
          ioSeen,
          initialNativeRo,
          initialNativeIo,
        } = globalThis._handoff;

        // Before becoming visible, elReturn moves back to original state A (100x50, in-view)
        // while elStay remains at synthesized state (160x70, in-view).
        elReturn._width = 100;
        elReturn._height = 50;
        elReturn._left = 0;

        setHidden(false);
        const renewedNativeRo = nativeStats.resizeInstances.at(-1);
        const renewedNativeIo = nativeStats.intersectionInstances.at(-1);

        // Renewed native observers measure current geometry for all targets:
        // - elReturn (100x50, true) differs from synthesized (200x80, false) -> delivered!
        // - elStay (160x70, true) matches synthesized -> suppressed once!
        renewedNativeRo._emit([
          makeResizeEntry(elReturn, 100, 50),
          makeResizeEntry(elStay, 160, 70),
        ]);
        renewedNativeIo._emit([
          makeIntersectionEntry(elReturn, { isIntersecting: true, intersectionRatio: 1 }),
          makeIntersectionEntry(elStay, { isIntersecting: true, intersectionRatio: 1 }),
        ]);

        const stayAfterHandoffRo = roSeen.stay.length;
        const stayAfterHandoffIo = ioSeen.stay.length;

        // Next visible native batch passes through unfiltered.
        renewedNativeRo._emit([makeResizeEntry(elStay, 160, 70)]);
        renewedNativeIo._emit([
          makeIntersectionEntry(elStay, { isIntersecting: true, intersectionRatio: 1 }),
        ]);

        return {
          roRenewed: renewedNativeRo !== initialNativeRo,
          ioRenewed: renewedNativeIo !== initialNativeIo,
          roPreservedBox: renewedNativeRo._targets.get(elStay),
          roReturnHistory: roSeen.return,
          ioReturnHistory: ioSeen.return,
          roStayHistory: roSeen.stay,
          ioStayHistory: ioSeen.stay,
          stayAfterHandoffRo,
          stayAfterHandoffIo,
        };
        })()`,
        page,
      ),
    );

    assert.deepEqual(result, {
      roRenewed: true,
      ioRenewed: true,
      roPreservedBox: 'border-box',
      roReturnHistory: [
        [100, 50],
        [200, 80],
        [100, 50],
      ],
      ioReturnHistory: [true, false, true],
      roStayHistory: [
        [120, 60],
        [160, 70],
        [160, 70],
      ],
      ioStayHistory: [true, true],
      stayAfterHandoffRo: 2,
      stayAfterHandoffIo: 1,
    });
  });

  void it('renews stacked upper ResizeObserver on visibility handoff for unsupported targets while reporting fresh live sizes for measurable targets', async () => {
    const page = createInstrumentedPage({ hidden: false });
    wireHiddenLayoutSupport(page);
    const upperNamespace = `:${'b'.repeat(32)}`;
    await runScheduler(page, 'install', '');
    await runScheduler(page, 'install', upperNamespace);

    const result: unknown = structuredClone(
      runInContext(
        `(() => {
        const unsupportedEl = new HTMLElement(100, 50);
        const measurableEl = new HTMLElement(100, 50);
        const receivedUnsupported = [];
        const receivedMeasurable = [];
        const ro = new window.ResizeObserver((entries) => {
          for (const e of entries) {
            if (e.target === unsupportedEl) {
              receivedUnsupported.push([
                e.devicePixelContentBoxSize[0].inlineSize,
                e.devicePixelContentBoxSize[0].blockSize,
              ]);
            } else {
              receivedMeasurable.push([
                e.contentBoxSize[0].inlineSize,
                e.contentBoxSize[0].blockSize,
              ]);
            }
          }
        });
        ro.observe(unsupportedEl, { box: 'device-pixel-content-box' });
        ro.observe(measurableEl);
        const initialNativeRo = nativeStats.resizeInstances.at(-1);
        initialNativeRo._emit([
          makeResizeEntry(unsupportedEl, 100, 50),
          makeResizeEntry(measurableEl, 100, 50),
        ]);

        // Retire the lower runtime so it forwards a hidden batch with stale sizes.
        try {
          window.ventriloAnimationScheduler.dispose();
        } catch {
          // Upper runtime sits on top of window.ResizeObserver, so lower restore throws as expected.
        }
        setHidden(true);
        // Live measurableEl is now 300x110 (different from the stale 180x70 in the lower batch).
        measurableEl._width = 300;
        measurableEl._height = 110;
        initialNativeRo._emit([
          makeResizeEntry(unsupportedEl, 240, 90),
          makeResizeEntry(measurableEl, 180, 70),
        ]);
        const unsupportedWhileHidden = receivedUnsupported.length;
        const measurableWhileHidden = [...receivedMeasurable];

        // Returning to visible must renew the upper runtime's native observer so unsupportedEl's 240x90 is not lost.
        setHidden(false);
        const renewedNativeRo = nativeStats.resizeInstances.at(-1);
        renewedNativeRo._emit([
          makeResizeEntry(unsupportedEl, 240, 90),
          makeResizeEntry(measurableEl, 300, 110),
        ]);

        return {
          unsupportedWhileHidden,
          measurableWhileHidden,
          renewed: renewedNativeRo !== initialNativeRo,
          receivedUnsupported,
          receivedMeasurable,
        };
        })()`,
        page,
      ),
    );

    assert.deepEqual(result, {
      unsupportedWhileHidden: 1,
      measurableWhileHidden: [
        [100, 50],
        [300, 110],
      ],
      renewed: true,
      receivedUnsupported: [
        [100, 50],
        [240, 90],
      ],
      receivedMeasurable: [
        [100, 50],
        [300, 110],
      ],
    });
  });

  void it('preserves the triggering target on 4096-target exhaustion and isolates failed renewals across observers', async () => {
    const page = createInstrumentedPage({ hidden: false });
    wireHiddenLayoutSupport(page);
    await runScheduler(page, 'install');

    runInContext(
      `
      const el1 = new HTMLElement(100, 50);
      const elTrigger = new HTMLElement(150, 75);
      const seen = [];
      const ro = new window.ResizeObserver((entries) => {
        for (const e of entries) {
          seen.push([
            e.target === elTrigger ? 'trigger' : 'existing',
            e.contentBoxSize[0].inlineSize,
          ]);
        }
      });
      ro.observe(el1);
      const filler = new window.ResizeObserver(() => {});
      for (let i = 0; i < 4095; i++) filler.observe(new HTMLElement(10, 10));

      setHidden(true);
      el1._width = 200;
      globalThis._exhaust4096 = { el1, elTrigger, ro, seen };
      `,
      page,
    );

    await runScheduler(page, 'advance');

    const exhaustResult: unknown = structuredClone(
      runInContext(
        `(() => {
        const { el1, elTrigger, ro, seen } = globalThis._exhaust4096;
        // 4,097th target triggers exhaustion while ro has needsRefresh = true.
        ro.observe(elTrigger);
        const renewedRo = nativeStats.resizeInstances.find(
          (inst) => inst._targets.has(elTrigger),
        );
        const hasExisting = renewedRo ? renewedRo._targets.has(el1) : false;
        const hasTrigger = renewedRo ? renewedRo._targets.has(elTrigger) : false;
        if (renewedRo) {
          renewedRo._emit([
            makeResizeEntry(el1, 100, 50),
            makeResizeEntry(elTrigger, 150, 75),
          ]);
        }
        return { hasExisting, hasTrigger, seen };
        })()`,
        page,
      ),
    );

    assert.deepEqual(exhaustResult, {
      hasExisting: true,
      hasTrigger: true,
      seen: [
        ['existing', 200],
        ['existing', 100],
        ['trigger', 150],
      ],
    });

    // Separate page: if one observer throws during exhaustion renewal, healthy
    // ResizeObservers and IntersectionObservers still reconcile cleanly.
    const isoPage = createInstrumentedPage({ hidden: false });
    wireHiddenLayoutSupport(isoPage);
    await runScheduler(isoPage, 'install');

    runInContext(
      `
      const brokenEl = new HTMLElement(100, 50);
      const healthyEl = new HTMLElement(100, 50);
      const ioEl = new HTMLElement(100, 50);
      const roBroken = new window.ResizeObserver(() => {});
      const roHealthy = new window.ResizeObserver(() => {});
      const ioHealthy = new window.IntersectionObserver(() => {});
      roBroken.observe(brokenEl);
      roHealthy.observe(healthyEl);
      ioHealthy.observe(ioEl);

      const initHealthyRo = nativeStats.resizeInstances[1];
      const initHealthyIo = nativeStats.intersectionInstances[0];
      setHidden(true);
      brokenEl._width = 180;
      healthyEl._width = 180;
      globalThis._iso = {
        brokenEl,
        healthyEl,
        ioEl,
        roBroken,
        roHealthy,
        initHealthyRo,
        initHealthyIo,
      };
      `,
      isoPage,
    );
    await runScheduler(isoPage, 'advance');

    const isoResult: unknown = structuredClone(
      runInContext(
        `(() => {
        const { initHealthyRo, initHealthyIo, healthyEl, ioEl } = globalThis._iso;
        // Inject a failure on the first observer's disconnect() during exhaustion renewal.
        nativeStats.resizeInstances[0].disconnect = () => {
          throw new Error('broken observer renewal');
        };
        // Trigger exhaustion via 4096 pending rAF callbacks.
        for (let i = 0; i < 4097; i++) window.requestAnimationFrame(() => {});

        const renewedHealthyRo = nativeStats.resizeInstances.find(
          (inst) => inst !== initHealthyRo && inst._targets.has(healthyEl),
        );
        const renewedHealthyIo = nativeStats.intersectionInstances.find(
          (inst) => inst !== initHealthyIo && inst._targets.has(ioEl),
        );
        return {
          healthyRoRenewed: renewedHealthyRo !== undefined,
          healthyIoRenewed: renewedHealthyIo !== undefined,
        };
        })()`,
        isoPage,
      ),
    );

    assert.deepEqual(isoResult, {
      healthyRoRenewed: true,
      healthyIoRenewed: true,
    });
  });

  void it('handles visibility handoff discovered before visibilitychange fires', async () => {
    const page = createInstrumentedPage({ hidden: false });
    wireHiddenLayoutSupport(page);
    await runScheduler(page, 'install');

    runInContext(
      `
      const elClean = new HTMLElement(100, 50);
      const elDiverged = new HTMLElement(100, 50);
      const elAdded = new HTMLElement(80, 40);
      const cleanSeen = [];
      const divergedSeen = [];

      const roClean = new window.ResizeObserver((entries) => {
        for (const e of entries) cleanSeen.push(e.contentBoxSize[0].inlineSize);
      });
      const cleanNative = nativeStats.resizeInstances.at(-1);
      const roDiverged = new window.ResizeObserver((entries) => {
        for (const e of entries) divergedSeen.push([e.target === elAdded ? 'added' : 'orig', e.contentBoxSize[0].inlineSize]);
      });
      const oldDivergedNative = nativeStats.resizeInstances.at(-1);
      roClean.observe(elClean);
      roDiverged.observe(elDiverged);

      cleanNative._emit([makeResizeEntry(elClean, 100, 50)]);
      oldDivergedNative._emit([makeResizeEntry(elDiverged, 100, 50)]);

      setHidden(true);
      elDiverged._width = 220;
      globalThis._preEvent = {
        elClean,
        elDiverged,
        elAdded,
        roClean,
        roDiverged,
        cleanNative,
        oldDivergedNative,
        cleanSeen,
        divergedSeen,
      };
      `,
      page,
    );
    await runScheduler(page, 'advance');

    const result: unknown = structuredClone(
      runInContext(
        `(() => {
        const {
          elClean,
          elDiverged,
          elAdded,
          roDiverged,
          cleanNative,
          oldDivergedNative,
          cleanSeen,
          divergedSeen,
        } = globalThis._preEvent;

        // Tab becomes visible BEFORE visibilitychange dispatches!
        document.hidden = false;

        // 1. Clean (non-diverged) observer delivers its first visible batch immediately.
        cleanNative._emit([makeResizeEntry(elClean, 130, 50)]);

        // 2. Old generation batch on diverged observer is rejected (renewal ran via synchronizeVisibility).
        oldDivergedNative._emit([makeResizeEntry(elDiverged, 100, 50)]);

        // 3. Subsequent observe()/unobserve() apply to the renewed native observer.
        const renewedDivergedNative = nativeStats.resizeInstances.at(-1);
        roDiverged.observe(elAdded);
        roDiverged.unobserve(elDiverged);
        renewedDivergedNative._emit([
          makeResizeEntry(elDiverged, 100, 50),
          makeResizeEntry(elAdded, 80, 40),
        ]);

        return {
          cleanSeen,
          divergedRenewed: renewedDivergedNative !== oldDivergedNative,
          divergedSeen,
        };
        })()`,
        page,
      ),
    );

    assert.deepEqual(result, {
      cleanSeen: [100, 130],
      divergedRenewed: true,
      divergedSeen: [
        ['orig', 100],
        ['orig', 220],
        ['added', 80],
      ],
    });

    // Separate page: observe()/unobserve() itself discovers visibility before visibilitychange.
    const regPage = createInstrumentedPage({ hidden: true });
    wireHiddenLayoutSupport(regPage);
    await runScheduler(regPage, 'install');
    runInContext(
      `
      const el1 = new HTMLElement(100, 50);
      const el2 = new HTMLElement(90, 40);
      const ro = new window.ResizeObserver(() => {});
      const oldNative = nativeStats.resizeInstances.at(-1);
      ro.observe(el1);
      globalThis._preReg = { el1, el2, ro, oldNative };
      `,
      regPage,
    );
    await runScheduler(regPage, 'advance');
    const regResult: unknown = structuredClone(
      runInContext(
        `(() => {
        const { el1, el2, ro, oldNative } = globalThis._preReg;
        document.hidden = false;
        // Calling observe() before visibilitychange must renew first so el2 lands on the renewed native observer.
        ro.observe(el2);
        const renewedNative = nativeStats.resizeInstances.at(-1);
        ro.unobserve(el1);
        return {
          renewed: renewedNative !== oldNative,
          hasEl1: renewedNative._targets.has(el1),
          hasEl2: renewedNative._targets.has(el2),
        };
        })()`,
        regPage,
      ),
    );
    assert.deepEqual(regResult, {
      renewed: true,
      hasEl1: false,
      hasEl2: true,
    });
  });

  void it('deduplicates hidden IntersectionObserver native deliveries and takeRecords before visible renewal', async () => {
    const page = createInstrumentedPage({ hidden: true });
    wireHiddenLayoutSupport(page);
    await runScheduler(page, 'install');

    runInContext(
      `
      const elA = new HTMLElement(100, 50, 0, 0);
      const elB = new HTMLElement(100, 50, 0, 0);
      const seenA = [];
      let drainedB = null;
      let ioB = null;
      let nativeIoB = null;

      const ioA = new window.IntersectionObserver((entries) => {
        for (const e of entries) seenA.push(e.isIntersecting);
        // gatherIntersections() queues ioB before invoking ioA's callback.
        // Push a matching native pending record onto nativeIoB, then drain via takeRecords():
        // both queued synthetic and matching native records must deduplicate to 1 entry.
        if (drainedB === null && ioB !== null && nativeIoB !== null) {
          nativeIoB._pendingRecords.push(
            makeIntersectionEntry(elB, { isIntersecting: true, intersectionRatio: 1 }),
          );
          drainedB = ioB.takeRecords().map((e) => e.isIntersecting);
        }
      });
      ioA.observe(elA);
      const nativeIoA = nativeStats.intersectionInstances.at(-1);

      ioB = new window.IntersectionObserver(() => {});
      ioB.observe(elB);
      nativeIoB = nativeStats.intersectionInstances.at(-1);
      globalThis._hiddenIo = {
        elA,
        nativeIoA,
        seenA,
        getDrainedB: () => drainedB,
      };
      `,
      page,
    );

    await runScheduler(page, 'advance');

    const result: unknown = structuredClone(
      runInContext(
        `(() => {
        const { elA, nativeIoA, seenA, getDrainedB } = globalThis._hiddenIo;
        // Still hidden: matching native delivery after synthesis must be deduplicated once.
        nativeIoA._emit([makeIntersectionEntry(elA, { isIntersecting: true, intersectionRatio: 1 })]);
        return { seenA, drainedB: getDrainedB() };
        })()`,
        page,
      ),
    );

    assert.deepEqual(result, {
      seenA: [true],
      drainedB: [true],
    });
  });

  void it('clears pending ResizeObserver handoff state on disconnect before hidden reuse', async () => {
    const page = createInstrumentedPage({ hidden: true });
    wireHiddenLayoutSupport(page);
    await runScheduler(page, 'install');

    runInContext(
      `
      const elOld = new HTMLElement(100, 50);
      const elNew = new HTMLElement(140, 70);
      const seen = [];
      const ro = new window.ResizeObserver((entries) => {
        for (const e of entries) {
          seen.push([e.target === elNew ? 'new' : 'old', e.contentBoxSize[0].inlineSize]);
        }
      });
      ro.observe(elOld);
      const originalNative = nativeStats.resizeInstances.at(-1);
      globalThis._disc = { elOld, elNew, ro, originalNative, seen };
      `,
      page,
    );

    await runScheduler(page, 'advance');

    const result: unknown = structuredClone(
      runInContext(
        `(() => {
        const { elOld, elNew, ro, originalNative, seen } = globalThis._disc;
        ro.disconnect();
        ro.observe(elNew);
        setHidden(false);
        const currentNative = nativeStats.resizeInstances.at(-1);
        currentNative._emit([
          makeResizeEntry(elOld, 100, 50),
          makeResizeEntry(elNew, 140, 70),
        ]);
        return {
          keptSameNative: currentNative === originalNative,
          seen,
        };
        })()`,
        page,
      ),
    );

    assert.deepEqual(result, {
      keptSameNative: true,
      seen: [
        ['old', 100],
        ['new', 140],
      ],
    });
  });

  void it('renews diverged ResizeObservers on runtime disposal and continues cleanup if one observer fails', async () => {
    const page = createInstrumentedPage({ hidden: false });
    wireHiddenLayoutSupport(page);
    await runScheduler(page, 'install');

    runInContext(
      `
      const el = new HTMLElement(100, 50);
      const elFail = new HTMLElement(100, 50);
      const seen = [];
      const roFail = new window.ResizeObserver(() => {});
      const ro = new window.ResizeObserver((entries) => {
        for (const e of entries) {
          seen.push([e.contentBoxSize[0].inlineSize, e.contentBoxSize[0].blockSize]);
        }
      });
      roFail.observe(elFail);
      ro.observe(el);
      const initialFailNative = nativeStats.resizeInstances[0];
      const initialNativeRo = nativeStats.resizeInstances[1];
      initialNativeRo._emit([makeResizeEntry(el, 100, 50)]);

      setHidden(true);
      elFail._width = 160;
      el._width = 200;
      el._height = 80;
      globalThis._disposeCheck = { el, seen, initialFailNative, initialNativeRo };
      `,
      page,
    );

    await runScheduler(page, 'advance');

    const result: unknown = structuredClone(
      runInContext(
        `(() => {
        const { el, seen, initialFailNative, initialNativeRo } = globalThis._disposeCheck;
        initialFailNative.disconnect = () => {
          throw new Error('dispose renewal failure');
        };
        let aggregateCauses = [];
        try {
          window.ventriloAnimationScheduler.dispose();
        } catch (err) {
          if (err instanceof AggregateError) {
            aggregateCauses = err.errors.map((item) => item.cause?.message ?? item.message);
          }
        }
        const renewedNativeRo = nativeStats.resizeInstances.find(
          (inst) => inst !== initialNativeRo && inst._targets.has(el),
        );
        if (renewedNativeRo) {
          renewedNativeRo._emit([makeResizeEntry(el, 100, 50)]);
        }
        return {
          aggregateCauses,
          renewed: renewedNativeRo !== undefined,
          seen,
        };
        })()`,
        page,
      ),
    );

    assert.deepEqual(result, {
      aggregateCauses: ['dispose renewal failure'],
      renewed: true,
      seen: [
        [100, 50],
        [200, 80],
        [100, 50],
      ],
    });
  });

  void it('forwards visible-tab IntersectionObserver takeRecords, unobserve, disconnect, and isolates callback exceptions', async () => {
    const page = createInstrumentedPage({ hidden: false });
    await runScheduler(page, 'install');

    const result: unknown = structuredClone(
      runInContext(
        `
        const a = new Element();
        const b = new Element();
        const seen = [];
        let shouldThrow = true;
        const io = new window.IntersectionObserver((entries) => {
          for (const entry of entries) seen.push(entry.target === a ? 'a' : 'b');
          if (shouldThrow) {
            shouldThrow = false;
            throw new Error('page callback failed');
          }
        });
        io.observe(a);
        io.observe(b);

        const nativeIo = nativeStats.intersectionInstances.at(-1);
        nativeIo._pendingRecords.push(
          makeIntersectionEntry(a, { isIntersecting: false, intersectionRatio: 0 }),
        );
        const taken = io.takeRecords();

        let threw = false;
        try {
          nativeIo._emit([makeIntersectionEntry(a, { isIntersecting: true, intersectionRatio: 1 })]);
        } catch {
          threw = true;
        }
        // Observer stays usable after a page callback throws.
        io.unobserve(a);
        nativeIo._emit([makeIntersectionEntry(b, { isIntersecting: true, intersectionRatio: 1 })]);
        const bObservedBeforeDisconnect = nativeIo._targets.has(b);
        io.disconnect();
        const targetsAfterDisconnect = nativeIo._targets.size;

        ({
          takenCount: taken.length,
          threw,
          seen,
          bObservedBeforeDisconnect,
          targetsAfterDisconnect,
        });
        `,
        page,
      ),
    );

    assert.deepEqual(result, {
      takenCount: 1,
      threw: true,
      seen: ['a', 'b'],
      bObservedBeforeDisconnect: true,
      targetsAfterDisconnect: 0,
    });
  });

  void it('preserves visible-tab requestAnimationFrame FIFO ordering, cancellation, and error isolation', async () => {
    const page = createInstrumentedPage({ hidden: false });
    await runScheduler(page, 'install');

    const result: unknown = structuredClone(
      runInContext(
        `
        const ran = [];
        let thirdId = 0;
        window.requestAnimationFrame(() => {
          ran.push('first');
          window.cancelAnimationFrame(thirdId);
        });
        const secondId = window.requestAnimationFrame(() => {
          ran.push('second');
        });
        thirdId = window.requestAnimationFrame(() => {
          ran.push('third');
        });
        window.cancelAnimationFrame(secondId);
        flushNativeRaf(16);

        let threw = false;
        window.requestAnimationFrame(() => {
          ran.push('boom');
          throw new Error('raf error');
        });
        window.requestAnimationFrame(() => {
          ran.push('after-boom');
        });
        try {
          flushNativeRaf(32);
        } catch {
          threw = true;
        }
        flushNativeRaf(48);

        ({ ran, threw });
        `,
        page,
      ),
    );

    assert.deepEqual(result, {
      ran: ['first', 'boom', 'after-boom'],
      threw: true,
    });
  });
});

void describe('page interference: cross-frame isolation', () => {
  void it('accepts a foreign same-origin realm Element and isolates sibling-frame runtimes', async () => {
    // Both realms share one native DOM Element brand set (as same-origin iframes do in Chrome),
    // while each realm has its own distinct Element constructor.
    const sharedBrand = new WeakSet<object>();
    const parent = createInstrumentedPage({ hidden: false, sharedBrand });
    const child = createInstrumentedPage({ hidden: false, sharedBrand });
    await runScheduler(parent, 'install');
    await runScheduler(child, 'install');

    const childElement: unknown = runInContext('new Element()', child);
    Object.assign(parent, { foreignChildElement: childElement });

    const result: unknown = structuredClone(
      runInContext(
        `(() => {
        const isParentInstance = foreignChildElement instanceof Element;
        const ro = new window.ResizeObserver(() => {});
        const io = new window.IntersectionObserver(() => {});
        ro.observe(foreignChildElement);
        io.observe(foreignChildElement);
        ro.unobserve(foreignChildElement);
        io.unobserve(foreignChildElement);
        return {
          isParentInstance,
          parentRoObserves: nativeStats.resizeObserves,
          parentIoObserves: nativeStats.intersectionObserves,
        };
        })()`,
        parent,
      ),
    );

    assert.deepEqual(result, {
      isParentInstance: false,
      parentRoObserves: 1,
      parentIoObserves: 1,
    });
    assert.equal(runInContext('nativeStats.intersectionObserves', child), 0);
  });
});
