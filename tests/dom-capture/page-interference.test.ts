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
        this._callback(entries, this);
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
        this._callback(entries, this);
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
    function setHidden(nextHidden) {
      document.hidden = nextHidden;
      for (const fn of listeners.get('visibilitychange') ?? []) {
        fn({ isTrusted: true });
      }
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
      ro.observe(elStay);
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

  void it('renews stacked upper ResizeObserver on visibility handoff even when hidden batch cannot be synthesized', async () => {
    const page = createInstrumentedPage({ hidden: false });
    wireHiddenLayoutSupport(page);
    const upperNamespace = `:${'b'.repeat(32)}`;
    await runScheduler(page, 'install', '');
    await runScheduler(page, 'install', upperNamespace);

    const result: unknown = structuredClone(
      runInContext(
        `(() => {
        const el = new HTMLElement(100, 50);
        const received = [];
        const ro = new window.ResizeObserver((entries) => {
          for (const e of entries) {
            received.push([
              e.devicePixelContentBoxSize[0].inlineSize,
              e.devicePixelContentBoxSize[0].blockSize,
            ]);
          }
        });
        // device-pixel-content-box is rejected by measuredResize() with UnsupportedResizeError.
        ro.observe(el, { box: 'device-pixel-content-box' });
        const initialNativeRo = nativeStats.resizeInstances.at(-1);
        initialNativeRo._emit([makeResizeEntry(el, 100, 50)]);

        // Retire the lower runtime so it forwards native batches while hidden,
        // exercising the upper runtime's deliverStacked() path where changedEntry() returns null.
        try {
          window.ventriloAnimationScheduler.dispose();
        } catch {
          // Upper runtime sits on top of window.ResizeObserver, so lower restore throws as expected.
        }
        setHidden(true);
        initialNativeRo._emit([makeResizeEntry(el, 240, 90)]);
        const receivedWhileHidden = received.length;

        // Returning to visible must renew the upper runtime's native observer so 240x90 is not lost.
        setHidden(false);
        const renewedNativeRo = nativeStats.resizeInstances.at(-1);
        renewedNativeRo._emit([makeResizeEntry(el, 240, 90)]);

        return {
          receivedWhileHidden,
          renewed: renewedNativeRo !== initialNativeRo,
          received,
        };
        })()`,
        page,
      ),
    );

    assert.deepEqual(result, {
      receivedWhileHidden: 1,
      renewed: true,
      received: [
        [100, 50],
        [240, 90],
      ],
    });
  });

  void it('renews diverged ResizeObservers on runtime disposal so return-to-initial sizes are not lost', async () => {
    const page = createInstrumentedPage({ hidden: false });
    wireHiddenLayoutSupport(page);
    await runScheduler(page, 'install');

    runInContext(
      `
      const el = new HTMLElement(100, 50);
      const seen = [];
      const ro = new window.ResizeObserver((entries) => {
        for (const e of entries) {
          seen.push([e.contentBoxSize[0].inlineSize, e.contentBoxSize[0].blockSize]);
        }
      });
      ro.observe(el);
      const initialNativeRo = nativeStats.resizeInstances.at(-1);
      initialNativeRo._emit([makeResizeEntry(el, 100, 50)]);

      setHidden(true);
      el._width = 200;
      el._height = 80;
      globalThis._disposeCheck = { el, seen, initialNativeRo };
      `,
      page,
    );

    await runScheduler(page, 'advance');

    const result: unknown = structuredClone(
      runInContext(
        `(() => {
        const { el, seen, initialNativeRo } = globalThis._disposeCheck;
        window.ventriloAnimationScheduler.dispose();
        const renewedNativeRo = nativeStats.resizeInstances.at(-1);
        renewedNativeRo._emit([makeResizeEntry(el, 100, 50)]);
        return {
          renewed: renewedNativeRo !== initialNativeRo,
          seen,
        };
        })()`,
        page,
      ),
    );

    assert.deepEqual(result, {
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
