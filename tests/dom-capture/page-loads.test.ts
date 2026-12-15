import assert from 'node:assert/strict';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';

import { buildSync } from 'esbuild';

const compiled = buildSync({
  entryPoints: [
    fileURLToPath(
      new URL('../../extension/dom-capture/page-loads.ts', import.meta.url),
    ),
  ],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'pageLoads',
}).outputFiles[0];
assert.ok(compiled);
const compiledSource = compiled.text;

// A page and its isolated world share one window and one document, as the
// MAIN and ISOLATED worlds share the DOM: the isolated side dispatches, the
// page side's listeners answer synchronously.
class FakeElement {
  readonly attributes = new Map<string, string>();
  readonly order: string[] = [];
  focused: unknown[] = [];
  // An SVG element: the HTML focus method refuses it.
  svg = false;
  focus(options: object): void {
    if (this.svg) throw new TypeError('Illegal invocation');
    // The native reads each member of its options, own or inherited.
    Reflect.get(options, 'focusVisible');
    this.focused.push(options);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    this.order.push(name);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
}

function world(withListeners: boolean) {
  // Reading the window's scroll position resolves layout: each read is kept,
  // in order with whatever else a test notes.
  const order: string[] = [];
  class FakeMouseEvent extends Event {
    readonly #related: unknown;
    constructor(
      type: string,
      init: { relatedTarget?: unknown; cancelable?: boolean } = {},
    ) {
      super(type, { cancelable: init.cancelable === true });
      this.#related = init.relatedTarget ?? null;
    }
    get relatedTarget(): unknown {
      return this.#related;
    }
  }
  // queueMicrotask and scrollX are the window's own, as in a page.
  const window = Object.defineProperties(new EventTarget(), {
    queueMicrotask: {
      value: queueMicrotask,
      writable: true,
      configurable: true,
    },
    scrollX: {
      get: () => {
        order.push('read');
        return 0;
      },
      configurable: true,
    },
  });
  const context = createContext({
    window,
    order,
    Element: FakeElement,
    HTMLElement: FakeElement,
    SVGElement: class {
      focus(this: FakeElement, options: unknown): void {
        if (!this.svg) throw new TypeError('Illegal invocation');
        this.focused.push(['svg', options]);
      }
    },
    MouseEvent: FakeMouseEvent,
    EventTarget,
    Event,
    Reflect,
    Object,
  });
  runInContext(compiledSource, context);
  if (withListeners)
    runInContext("pageLoads.installPageLoads(':test')", context);
  return {
    reads: (): number => order.filter((step) => step === 'read').length,
    order,
    window,
    context,
    run: (code: string): unknown => runInContext(code, context),
  };
}

void it('resolves style in the page world when the isolated world asks', () => {
  const page = world(true);
  page.run("pageLoads.pageWorld(window, ':test').resolveStyle()");
  assert.equal(page.reads(), 1);
  // Another extension's namespace, or another protocol, is not answered.
  page.run("pageLoads.pageWorld(window, ':other').resolveStyle()");
  page.window.dispatchEvent(new Event('ventrilo-page-style-0:test'));
  assert.equal(page.reads(), 1);
  assert.equal(
    page.run("pageLoads.pageEventNames(':test').style"),
    'ventrilo-page-style-1:test',
  );
});

void it('settles style in the page world before the isolated world goes on', async () => {
  const page = world(true);
  const settled = page.run(
    "pageLoads.pageWorld(window, ':test').settleStyle()",
  );
  // Nothing is read during the dispatch, while the caller's script runs: the
  // read is queued, ahead of the caller's continuation.
  assert.equal(page.reads(), 0);
  await settled;
  assert.equal(page.reads(), 1);
  // Another namespace is not answered, and nothing is read at once either.
  await page.run("pageLoads.pageWorld(window, ':other').settleStyle()");
  assert.equal(page.reads(), 1);
  // A document without the listeners settles with nothing resolved.
  const bare = world(false);
  await bare.run("pageLoads.pageWorld(window, ':test').settleStyle()");
  assert.equal(bare.reads(), 0);
});

void it('lets no page microtask between the page read and the caller', async () => {
  const page = world(true);
  // A page handler's promise chain, two steps deep, is in flight when Capture
  // asks; the caller awaits in the realm the page's world answers in.
  await page.run(`(async () => {
    Promise.resolve().then(() => {
      order.push('page-1');
      Promise.resolve().then(() => order.push('page-2'));
    });
    await pageLoads.pageWorld(window, ':test').settleStyle();
    order.push('caller');
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(page.order, ['page-1', 'read', 'caller', 'page-2']);
});

void it('focuses an element in the page world and says it did', () => {
  const dispatch =
    "window.dispatchEvent(new MouseEvent(pageLoads.pageEventNames(':test').focus, { cancelable: true, relatedTarget: field }))";
  const page = world(true);
  const field = new FakeElement();
  page.context['field'] = field;
  // The dispatch is canceled: the isolated world need not focus it itself.
  assert.equal(page.run(dispatch), false);
  assert.equal(JSON.stringify(field.focused), '[{"preventScroll":true}]');
  // An SVG element is focused by its own kind's method, once.
  const shape = new FakeElement();
  shape.svg = true;
  page.context['field'] = shape;
  assert.equal(page.run(dispatch), false);
  assert.equal(
    JSON.stringify(shape.focused),
    '[["svg",{"preventScroll":true}]]',
  );
  page.context['field'] = field;
  // Unanswered without the listeners, so the caller knows to focus.
  const bare = world(false);
  bare.context['field'] = field;
  assert.equal(bare.run(dispatch), true);
  assert.equal(field.focused.length, 1);
});

void it('starts a probe from its inert attributes in source-choosing order', () => {
  const page = world(true);
  const probe = new FakeElement();
  page.context['probe'] = probe;
  for (const name of ['src', 'srcset', 'sizes', 'crossorigin', 'onerror'])
    probe.setAttribute(`data-ventrilo-probe-${name}`, `${name}-value`);
  probe.order.length = 0;
  assert.equal(
    page.run("pageLoads.pageWorld(window, ':test').start(probe)"),
    true,
  );
  // What chooses the source is set before srcset, and srcset before src;
  // only attributes that choose a source are moved.
  assert.deepEqual(probe.order.slice(-2), ['srcset', 'src']);
  assert.deepEqual([...probe.order].sort(), [
    'crossorigin',
    'sizes',
    'src',
    'srcset',
  ]);
  assert.equal(probe.getAttribute('src'), 'src-value');
  assert.equal(probe.getAttribute('data-ventrilo-probe-src'), null);
  assert.equal(probe.getAttribute('onerror'), null);
  assert.equal(
    probe.getAttribute('data-ventrilo-probe-onerror'),
    'onerror-value',
  );
});

void it('starts every attribute a probe or its sources copy', () => {
  const page = world(true);
  const names = page.run(
    '[...pageLoads.PROBE_IMAGE_ATTRIBUTES, ...pageLoads.PROBE_SOURCE_ATTRIBUTES]',
  );
  assert.ok(Array.isArray(names));
  for (const name of names) {
    assert.equal(typeof name, 'string');
    const element = new FakeElement();
    element.attributes.set(`data-ventrilo-probe-${String(name)}`, 'value');
    page.context['probe'] = element;
    assert.equal(
      page.run("pageLoads.pageWorld(window, ':test').start(probe)"),
      true,
      String(name),
    );
    assert.equal(element.attributes.get(String(name)), 'value');
  }
});

void it('stops each event before any later listener runs', async () => {
  const page = world(true);
  // A page listener added after the page-world listeners, as any page's is.
  const seen: string[] = [];
  for (const type of [
    'ventrilo-page-settle-1:test',
    'ventrilo-page-style-1:test',
    'ventrilo-page-start-1:test',
    'ventrilo-page-focus-1:test',
  ])
    page.window.addEventListener(type, () => seen.push(type), true);
  const probe = new FakeElement();
  probe.attributes.set('data-ventrilo-probe-src', 'x.png');
  page.context['probe'] = probe;
  page.run("pageLoads.pageWorld(window, ':test').resolveStyle()");
  page.run("pageLoads.pageWorld(window, ':test').start(probe)");
  page.run(
    "window.dispatchEvent(new MouseEvent('ventrilo-page-focus-1:test', { cancelable: true, relatedTarget: probe }))",
  );
  await page.run("pageLoads.pageWorld(window, ':test').settleStyle()");
  assert.deepEqual(seen, []);
  assert.equal(page.reads(), 2);
  assert.equal(probe.attributes.get('src'), 'x.png');
});

void it('tells an element with something to start from one with nothing', () => {
  const page = world(true);
  const empty = new FakeElement();
  // A copied attribute that chooses no source is not held inert.
  empty.attributes.set('data-ventrilo-probe-onload', 'run()');
  page.context['probe'] = empty;
  assert.equal(page.run('pageLoads.holdsInertAttributes(probe)'), false);
  const held = new FakeElement();
  held.attributes.set('data-ventrilo-probe-srcset', 'x.png 1x');
  page.context['probe'] = held;
  assert.equal(page.run('pageLoads.holdsInertAttributes(probe)'), true);
});

void it('uses the natives it read before page script ran', async (t) => {
  const page = world(true);
  // The test realm's Event is the context's; put its method back afterwards.
  const stop = Object.getOwnPropertyDescriptor(
    Event.prototype,
    'stopImmediatePropagation',
  );
  t.after(() => {
    if (stop !== undefined)
      Object.defineProperty(Event.prototype, 'stopImmediatePropagation', stop);
  });
  // A page replaces the methods, and the array iterator, afterwards, and puts
  // accessors of its own where binding the read would look.
  page.run(`
    const read = Object.getOwnPropertyDescriptor(window, 'scrollX').get;
    for (const key of ['name', 'length'])
      Object.defineProperty(read, key, { get() { throw new Error('page'); } });
    Object.defineProperty(window, 'scrollX', { get() { throw new Error('page'); } });
    Element.prototype.setAttribute = () => { throw new Error('page'); };
    Event.prototype.stopImmediatePropagation = () => undefined;
    Array.prototype[Symbol.iterator] = function* () { yield 'onload'; };
    Function.prototype.bind = () => { throw new Error('page'); };
    window.queueMicrotask = () => { throw new Error('page'); };
    Object.defineProperty(Object.prototype, 'focusVisible', { get() { throw new Error('page'); } });
  `);
  page.run("pageLoads.pageWorld(window, ':test').resolveStyle()");
  assert.equal(page.reads(), 1);
  await page.run("pageLoads.pageWorld(window, ':test').settleStyle()");
  assert.equal(page.reads(), 2);
  const probe = new FakeElement();
  probe.attributes.set('data-ventrilo-probe-src', 'x.png');
  probe.attributes.set('data-ventrilo-probe-onload', 'run()');
  page.context['probe'] = probe;
  page.run(
    "window.dispatchEvent(new MouseEvent('ventrilo-page-start-1:test', { relatedTarget: probe }))",
  );
  assert.equal(probe.attributes.get('src'), 'x.png');
  assert.equal(probe.attributes.get('onload'), undefined);
  // The focus options inherit nothing a page put on Object.prototype.
  const field = new FakeElement();
  page.context['field'] = field;
  assert.equal(
    page.run(
      "window.dispatchEvent(new MouseEvent('ventrilo-page-focus-1:test', { cancelable: true, relatedTarget: field }))",
    ),
    false,
  );
  assert.equal(field.focused.length, 1);
});

void it('starts nothing without page-world listeners, and says so', () => {
  const page = world(false);
  const probe = new FakeElement();
  probe.attributes.set('data-ventrilo-probe-src', 'x.png');
  page.context['probe'] = probe;
  page.run("pageLoads.pageWorld(window, ':test').resolveStyle()");
  assert.equal(page.reads(), 0);
  assert.equal(
    page.run("pageLoads.pageWorld(window, ':test').start(probe)"),
    false,
  );
  assert.equal(probe.attributes.get('src'), undefined);
});

// Node reports a listener that throws as an uncaught exception, which fails
// the test run; these dispatches must not throw out of the listener.
void it('ignores a page dispatch that names no element', () => {
  const page = world(true);
  page.window.dispatchEvent(new Event('ventrilo-page-start-1:test'));
  page.run(
    "window.dispatchEvent(new MouseEvent('ventrilo-page-start-1:test', { relatedTarget: {} }))",
  );
});
