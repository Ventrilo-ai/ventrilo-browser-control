import assert from 'node:assert/strict';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext, type Context } from 'node:vm';

import { buildSync } from 'esbuild';

import { fakeDomGlobals } from './page-functions.ts';

import {
  pageResultSchema,
  parsePageResult,
  runtimeRetirementSchema,
  schedulerResultSchema,
  type SchedulerCommand,
} from '../../extension/dom-capture/messages.ts';
import { runPageScheduler } from '../../extension/dom-capture/scheduler.ts';
import { pageTextSchema } from '../../src/browser-bridge/index.ts';

const schedulerBuild = 'a'.repeat(64);
const captureBuild = 'b'.repeat(64);
const lifecycle = buildSync({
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
assert.ok(lifecycle);

function hiddenPage(): Context {
  const page = createContext({
    ...fakeDomGlobals,
    performance: { now: () => 0 },
  });
  runInContext(
    `
    const window = globalThis;
    window.top = window;
    const nativeFrames = new Map();
    let nextFrame = 0;
    window.requestAnimationFrame = (callback) => {
      nativeFrames.set(++nextFrame, callback);
      return nextFrame;
    };
    window.cancelAnimationFrame = (id) => nativeFrames.delete(id);
    window.queueMicrotask = (callback) => void Promise.resolve().then(callback);
    window.getComputedStyle = () => ({});
    window.ResizeObserver = class {};
    window.IntersectionObserver = class {};
    window.IntersectionObserverEntry = class {};
    const Element = class {};
    const document = {
      hidden: true,
      addEventListener() {},
      removeEventListener() {},
      getAnimations: () => [],
    };
    const scheduler = { yield: () => Promise.resolve() };
    `,
    page,
  );
  return page;
}

async function schedule(
  page: Context,
  type: SchedulerCommand['type'],
  build = schedulerBuild,
) {
  const result: unknown = await runInContext(
    `(${runPageScheduler.toString()})(${JSON.stringify({ type })}, ${JSON.stringify(build)}, '')`,
    page,
  );
  return schedulerResultSchema.parse(result);
}

void it('preserves queued callbacks and cached page hooks across capture helper handoff', async () => {
  const page = hiddenPage();
  assert.equal((await schedule(page, 'install')).ok, true);
  runInContext(
    `
    const cachedRequest = window.requestAnimationFrame;
    let delivered = 0;
    cachedRequest(() => delivered++);
    window.ventriloPopupRelay = {
      build: ${JSON.stringify(schedulerBuild)},
      finish() { delete window.ventriloPopupRelay; },
    };
    `,
    page,
  );

  const result: unknown = runInContext(
    `${lifecycle.text}\nlifecycle.retireMainRuntime(${JSON.stringify(captureBuild)}, '', Date.now() + 1000)`,
    page,
  );
  const report = runtimeRetirementSchema.parse(result);
  assert.equal(report.refreshRequired, false, report.reasons.join(' '));
  assert.equal(
    runInContext('Object.hasOwn(window, "ventriloPopupRelay")', page),
    false,
  );
  assert.equal(
    runInContext('window.requestAnimationFrame === cachedRequest', page),
    true,
  );

  const advance = await schedule(page, 'advance');
  assert.ok(advance.ok, advance.ok ? undefined : advance.error);
  assert.equal(advance.advancedCallbacks, 1);
  assert.equal(runInContext('delivered', page), 1);
  assert.equal(runInContext('nativeFrames.size', page), 0);
});

void it('has style resolved with no script running before each stage reads', async () => {
  const page = hiddenPage();
  // Reading the window's scroll position resolves style; the runtime queues
  // that read as a microtask of its own. A stage's own reads of the page are
  // stood in for by the document's animations, which the effects stage asks
  // for.
  runInContext(
    `
    const order = [];
    Object.defineProperty(window, 'scrollX', {
      get() { order.push('resolved'); return 0; },
      configurable: true,
    });
    document.getAnimations = () => { order.push('read'); return []; };
    `,
    page,
  );
  assert.equal((await schedule(page, 'install')).ok, true);
  runInContext(
    "window.requestAnimationFrame(() => order.push('page callback'));",
    page,
  );
  assert.equal((await schedule(page, 'advance')).ok, true);
  const order: unknown = runInContext('order.slice()', page);
  assert.ok(Array.isArray(order));
  const callback = order.indexOf('page callback');
  const read = order.indexOf('read');
  assert.ok(callback !== -1 && read > callback, order.join(', '));
  // Between the page's callback and the read that follows it.
  assert.ok(order.slice(callback, read).includes('resolved'), order.join(', '));
  // One before each of the four stages, and one before the images are read.
  assert.equal(order.filter((step) => step === 'resolved').length, 5);
});

void it('reads every animation before it finishes any', async () => {
  const page = hiddenPage();
  // Reading an animation's state resolves style, as finishing one changes it.
  runInContext(
    `
    const order = [];
    globalThis.KeyframeEffect = class {
      getComputedTiming() {
        order.push('read');
        return { endTime: 1000, iterations: 1 };
      }
    };
    document.timeline = {};
    const animation = () => ({
      get playState() { order.push('read'); return 'running'; },
      playbackRate: 1,
      timeline: document.timeline,
      effect: new KeyframeEffect(),
      finish() { order.push('finish'); },
    });
    const animations = [animation(), animation()];
    document.getAnimations = () => animations;
    `,
    page,
  );
  assert.equal((await schedule(page, 'install')).ok, true);
  const advance = await schedule(page, 'advance');
  assert.ok(advance.ok, advance.ok ? undefined : advance.error);
  assert.equal(advance.completedEffects, 2);
  const order: unknown = runInContext('order.slice()', page);
  assert.ok(Array.isArray(order));
  assert.equal(order.filter((step) => step === 'finish').length, 2);
  assert.ok(
    order.lastIndexOf('read') < order.indexOf('finish'),
    order.join(', '),
  );
});

void it('refuses a different scheduler build without displacing the running hooks', async () => {
  const page = hiddenPage();
  assert.equal((await schedule(page, 'install')).ok, true);
  runInContext('const cachedRequest = window.requestAnimationFrame;', page);

  const different = await schedule(page, 'install', captureBuild);
  assert.ok(!different.ok);
  assert.match(different.error, /another build/i);
  assert.equal(
    runInContext('window.requestAnimationFrame === cachedRequest', page),
    true,
  );
  assert.equal((await schedule(page, 'advance')).ok, true);
});

void it('retires stale isolated runtime ventriloPage and ventriloPageBuild handles', () => {
  const page = hiddenPage();
  runInContext(
    `
    window.ventriloPageBuild = ${JSON.stringify(schedulerBuild)};
    window.ventriloPage = Object.assign(() => undefined, {
      build: ${JSON.stringify(schedulerBuild)},
      disposeCount: 0,
      dispose() {
        this.disposeCount++;
        delete window.ventriloPage;
      },
    });
    `,
    page,
  );

  const retired = runtimeRetirementSchema.parse(
    runInContext(
      `${lifecycle.text}\nlifecycle.retireIsolatedRuntime(${JSON.stringify(captureBuild)}, Date.now() + 1000)`,
      page,
    ),
  );
  assert.equal(retired.refreshRequired, false, retired.reasons.join(' '));
  assert.equal(retired.retired, 1);
  assert.equal(
    runInContext('Object.hasOwn(window, "ventriloPageBuild")', page),
    false,
  );
  assert.equal(
    runInContext('Object.hasOwn(window, "ventriloPage")', page),
    false,
  );

  // An isolated runtime whose controller cannot finish requires a page refresh.
  runInContext(
    `
    window.ventriloPageBuild = ${JSON.stringify(schedulerBuild)};
    window.ventriloPage = Object.assign(() => undefined, {
      build: ${JSON.stringify(schedulerBuild)},
      dispose() {
        throw new Error('stuck');
      },
    });
    `,
    page,
  );
  const stuck = runtimeRetirementSchema.parse(
    runInContext(
      `${lifecycle.text}\nlifecycle.retireIsolatedRuntime(${JSON.stringify(captureBuild)}, Date.now() + 1000)`,
      page,
    ),
  );
  assert.equal(stuck.refreshRequired, true);
  assert.match(stuck.reasons[0] ?? '', /stuck/u);
});

const pageEntryBundle = buildSync({
  entryPoints: [
    fileURLToPath(
      new URL('../../extension/dom-capture/page-entry.ts', import.meta.url),
    ),
  ],
  bundle: true,
  write: false,
  format: 'iife',
  define: {
    VENTRILO_CONTENT_BUILD: JSON.stringify(captureBuild),
    VENTRILO_SCHEDULER_BUILD: JSON.stringify(schedulerBuild),
    VENTRILO_RUNTIME_NAMESPACE: JSON.stringify(''),
  },
}).outputFiles[0];
assert.ok(pageEntryBundle);

void it('runs extract-text and resolve-observed-link through page-entry and refuses commands after dispose', async () => {
  const baseURI = 'https://example.test/start';
  const protectedUrl = `${baseURI}?token=secret-token-123`;
  class MockText {
    readonly data: string;
    constructor(data: string) {
      this.data = data;
    }
  }
  class MockElement {
    readonly #localName: string;
    readonly #childNodes: readonly (MockElement | MockText)[];
    readonly #attributes: ReadonlySet<string>;
    constructor(
      localName: string,
      childNodes: readonly (MockElement | MockText)[] = [],
      attributes: ReadonlySet<string> = new Set(),
    ) {
      this.#localName = localName;
      this.#childNodes = childNodes;
      this.#attributes = attributes;
    }
    get localName(): string {
      return this.#localName;
    }
    get childNodes(): readonly (MockElement | MockText)[] {
      return this.#childNodes;
    }
    getAttribute(): null {
      return null;
    }
    hasAttribute(name: string): boolean {
      return this.#attributes.has(name);
    }
    matches(): boolean {
      return false;
    }
  }
  class MockAnchor extends MockElement {
    readonly isConnected = true;
    readonly ownerDocument: object;
    readonly href: string;
    constructor(href: string, label: string, ownerDocument: object) {
      super('a', [new MockText(label)], new Set(['href']));
      this.href = href;
      this.ownerDocument = ownerDocument;
    }
  }

  const document: {
    baseURI: string;
    title: string;
    querySelector: () => MockElement;
  } = {
    baseURI,
    title: 'Sample',
    querySelector: () => body,
  };
  const body = new MockElement('body', [
    new MockElement('h1', [new MockText('Overview')]),
    new MockAnchor(protectedUrl, 'Reset link', document),
  ]);

  const context = createContext({
    Document: fakeDomGlobals.Document,
    document,
    location: { href: baseURI },
    window: {},
    EventTarget: { prototype: { dispatchEvent: () => true } },
    Event,
    Date,
    Node: MockElement,
    Element: MockElement,
    Text: MockText,
    HTMLElement: MockElement,
    HTMLTextAreaElement: class extends MockElement {},
    HTMLAnchorElement: MockAnchor,
    HTMLSlotElement: class extends MockElement {},
    HTMLDetailsElement: class extends MockElement {},
    chrome: { dom: { openOrClosedShadowRoot: () => null } },
    getComputedStyle: () => ({}),
    performance,
    crypto,
    URL,
    URLSearchParams,
  });
  runInContext('const window = globalThis;', context);
  runInContext(pageEntryBundle.text, context);

  assert.equal(runInContext('window.ventriloPageBuild', context), captureBuild);
  const extracted = parsePageResult(
    structuredClone(
      await runInContext(
        "window.ventriloPage({ type: 'extract-text' })",
        context,
      ),
    ),
    (page) => pageTextSchema.parse(page),
  );
  assert.equal(extracted.type, 'text-extracted');
  assert.match(extracted.page.text, /# Overview/u);
  const linkRef =
    /Reset link \[protected link to example\.test; link_ref: ([\w-]+)\]/u.exec(
      extracted.page.text,
    )?.[1];
  assert.ok(linkRef);

  const resolved = pageResultSchema.parse(
    structuredClone(
      await runInContext(
        `window.ventriloPage(${JSON.stringify({ type: 'resolve-observed-link', ref: linkRef })})`,
        context,
      ),
    ),
  );
  assert.equal(resolved.type, 'observed-link');
  assert.equal(resolved.href, protectedUrl);

  const missingLink = pageResultSchema.parse(
    structuredClone(
      await runInContext(
        `window.ventriloPage(${JSON.stringify({ type: 'resolve-observed-link', ref: 'missing-ref' })})`,
        context,
      ),
    ),
  );
  assert.equal(missingLink.type, 'observed-link');
  assert.equal(missingLink.href, null);

  runInContext('window.ventriloPage.dispose()', context);
  const retired = pageResultSchema.parse(
    structuredClone(
      await runInContext(
        "window.ventriloPage({ type: 'extract-text' })",
        context,
      ),
    ),
  );
  assert.equal(retired.type, 'error');
  assert.equal(retired.rejection, 'content-refresh-required');
});
