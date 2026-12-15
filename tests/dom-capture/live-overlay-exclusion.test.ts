import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';

import { buildSync } from 'esbuild';

import { pageTextSchema } from '../../src/browser-bridge/index.ts';
import {
  compilePageFunctions,
  directMembers,
  fakeDocumentGlobal,
} from './page-functions.ts';

const HTML_NS = 'http://www.w3.org/1999/xhtml';

class FakeNode {
  #parentElement: FakeElement | null = null;
  readonly #childNodes: (FakeElement | FakeText)[];
  readonly #baseURI = 'https://example.test/';

  constructor(childNodes: (FakeElement | FakeText)[] = []) {
    this.#childNodes = childNodes;
  }

  get parentElement(): FakeElement | null {
    return this.#parentElement;
  }

  get parentNode(): FakeElement | null {
    return this.#parentElement;
  }

  get childNodes(): readonly (FakeElement | FakeText)[] {
    return this.#childNodes;
  }

  get baseURI(): string {
    return #baseURI in this
      ? this.#baseURI
      : String(Reflect.get(this, 'baseURI'));
  }

  setParent(parent: FakeElement): void {
    this.#parentElement = parent;
  }

  detachChild(child: FakeElement | FakeText): void {
    const idx = this.#childNodes.indexOf(child);
    if (idx >= 0) this.#childNodes.splice(idx, 1);
  }

  pushChild(child: FakeElement | FakeText): void {
    this.#childNodes.push(child);
  }

  unshiftChild(child: FakeElement | FakeText): void {
    this.#childNodes.unshift(child);
  }
}

class FakeText extends FakeNode {
  readonly data: string;
  readonly assignedSlot = null;

  constructor(data: string) {
    super();
    this.data = data;
  }

  get textContent(): string {
    return this.data;
  }
}

class FakeShadowRoot {
  readonly mode = 'closed';
  readonly host: FakeElement;
  readonly childNodes: (FakeElement | FakeText)[];

  constructor(host: FakeElement, childNodes: (FakeElement | FakeText)[]) {
    this.host = host;
    this.childNodes = childNodes;
  }

  querySelectorAll(): FakeElement[] {
    return collectDescendants(this.childNodes);
  }
}

class FakeElement extends FakeNode {
  readonly #localName: string;
  readonly #namespaceURI: string;
  readonly #attributes: Map<string, string>;
  readonly #zero = 0;
  readonly #width = 100;
  readonly #height = 40;
  readonly #none = null;
  #ownerDocument: object | null = null;
  shadow: FakeShadowRoot | null = null;
  focusedMatch = false;

  constructor(
    localName: string,
    childNodes: (FakeElement | FakeText)[] = [],
    attributes: Record<string, string> = {},
    namespaceURI = HTML_NS,
  ) {
    super(childNodes);
    this.#localName = localName;
    this.#namespaceURI = namespaceURI;
    this.#attributes = new Map(Object.entries(attributes));
    for (const child of childNodes) child.setParent(this);
  }

  get ownerDocument(): object | null {
    return this.#ownerDocument;
  }

  setOwnerDocument(doc: object): void {
    this.#ownerDocument = doc;
  }

  get scrollLeft(): number {
    return this.#zero;
  }

  get scrollTop(): number {
    return this.#zero;
  }

  get offsetWidth(): number {
    return this.#width;
  }

  get clientWidth(): number {
    return this.#width;
  }

  get offsetHeight(): number {
    return this.#height;
  }

  get clientHeight(): number {
    return this.#height;
  }

  get localName(): string {
    return this.#localName;
  }

  get namespaceURI(): string {
    return this.#namespaceURI;
  }

  get shadowRoot(): null {
    return this.#none;
  }

  get assignedSlot(): null {
    return this.#none;
  }

  get attributes(): {
    readonly name: string;
    value: string;
    readonly namespaceURI: null;
  }[] {
    return Array.from(this.#attributes.entries(), ([name, value]) => ({
      name,
      value,
      namespaceURI: null,
    }));
  }

  getAttribute(name: string): string | null {
    return this.#attributes.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.#attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.#attributes.delete(name);
  }

  removeAttributeNode(attr: { readonly name: string }): void {
    this.#attributes.delete(attr.name);
  }

  append(...nodes: (FakeElement | FakeText)[]): void {
    for (const node of nodes) {
      node.parentElement?.detachChild(node);
      node.setParent(this);
      this.pushChild(node);
    }
  }

  prepend(...nodes: (FakeElement | FakeText)[]): void {
    for (const node of nodes.toReversed()) {
      node.parentElement?.detachChild(node);
      node.setParent(this);
      this.unshiftChild(node);
    }
  }

  hasAttribute(name: string): boolean {
    return this.#attributes.has(name);
  }

  getAttributeNames(): string[] {
    return Array.from(this.#attributes.keys());
  }

  matches(): boolean {
    return this.focusedMatch;
  }

  getBoundingClientRect(): {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
    x: number;
    y: number;
  } {
    return {
      left: 0,
      top: 0,
      right: 100,
      bottom: 40,
      width: 100,
      height: 40,
      x: 0,
      y: 0,
    };
  }

  getClientRects(): readonly {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
    x: number;
    y: number;
  }[] {
    return [this.getBoundingClientRect()];
  }
}

function collectDescendants(
  nodes: readonly (FakeElement | FakeText)[],
): FakeElement[] {
  const found: FakeElement[] = [];
  for (const node of nodes) {
    if (!(node instanceof FakeElement)) continue;
    found.push(node);
    found.push(...collectDescendants(node.childNodes));
  }
  return found;
}

const serializeBundle = buildSync({
  entryPoints: [
    fileURLToPath(
      new URL(
        '../../extension/dom-capture/snapshot/serialize.ts',
        import.meta.url,
      ),
    ),
  ],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'snapshotSerialize',
}).outputFiles[0];
assert.ok(serializeBundle);
const serializeSource = serializeBundle.text;

const textSource = compilePageFunctions(
  ['extractDocumentText'],
  new URL('../../extension/dom-capture/text.ts', import.meta.url),
);

const pageSource = compilePageFunctions(
  [
    'isUnsupportedEmbeddedOwner',
    'isLiveOverlayHost',
    'isLiveOverlaySelection',
    'setLiveOverlayHiddenForFind',
    'hitAtPoint',
    'caretAtPoint',
    'sourceNodes',
    'snapshotFrameOwners',
    'focusedElement',
    'nativeFindMatch',
    'findTextInDocument',
  ],
  new URL('../../extension/dom-capture/page.ts', import.meta.url),
);

const layoutBundle = buildSync({
  entryPoints: [
    fileURLToPath(
      new URL(
        '../../extension/dom-capture/snapshot/layout.ts',
        import.meta.url,
      ),
    ),
  ],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'snapshotLayout',
}).outputFiles[0];
assert.ok(layoutBundle);
const layoutSource = layoutBundle.text;

void describe('live tab overlay capture exclusion invariant', () => {
  void it('excludes only the controller-owned host from snapshot planning and serialization, never spoofed page elements', () => {
    const overlayHost = new FakeElement('x-overlay-host');
    overlayHost.shadow = new FakeShadowRoot(overlayHost, [
      new FakeElement('div', [new FakeText('Ventrilo · Filling in a form')]),
      new FakeElement('svg', [], {}, 'http://www.w3.org/2000/svg'),
    ]);
    const spoofed = new FakeElement(
      'x-overlay-host',
      [new FakeText('Spoofed page interstitial')],
      { 'data-ventrilo-live-overlay': '' },
    );
    const article = new FakeElement('p', [
      new FakeText('Visible page content'),
    ]);
    const body = new FakeElement('body', [article, spoofed]);
    const html = new FakeElement('html', [body, overlayHost]);
    const doc = {
      documentElement: html,
      scrollingElement: html,
      body,
      doctype: { name: 'html', publicId: '', systemId: '' },
      compatMode: 'CSS1Compat',
      baseURI: 'https://example.test/',
      adoptedStyleSheets: [],
      fonts: new Set(),
      querySelectorAll: () => collectDescendants([html]),
    };
    for (const element of collectDescendants([html]))
      element.setOwnerDocument(doc);
    const style = new Proxy<Record<string, unknown>>(
      {
        display: 'block',
        position: 'static',
        visibility: 'visible',
        opacity: '1',
        overflowX: 'visible',
        overflowY: 'visible',
        scrollbarGutter: 'auto',
        direction: 'ltr',
        borderLeftWidth: '0px',
        borderRightWidth: '0px',
        borderTopWidth: '0px',
        borderBottomWidth: '0px',
        paddingLeft: '0px',
        paddingRight: '0px',
        paddingBottom: '0px',
        content: 'normal',
        transform: 'none',
        translate: 'none',
        rotate: 'none',
        scale: 'none',
        perspective: 'none',
        transformStyle: 'flat',
        offsetPath: 'none',
        filter: 'none',
        backdropFilter: 'none',
        contain: 'none',
        contentVisibility: 'visible',
        willChange: 'auto',
        width: '100px',
        height: '40px',
        boxSizing: 'border-box',
        scrollSnapType: 'none',
        scrollSnapAlign: 'none',
        scrollBehavior: 'auto',
        backgroundColor: 'rgb(255, 255, 255)',
        backgroundImage: 'none',
      },
      {
        get(target, prop) {
          if (prop === 'getPropertyValue') return () => '';
          if (prop === Symbol.iterator)
            return function* (): Generator<string> {
              // Empty computed style iteration for unit test.
            };
          return typeof prop === 'string' ? (target[prop] ?? '') : undefined;
        },
      },
    );
    const win: Record<string, unknown> = {
      innerWidth: 1280,
      innerHeight: 720,
      devicePixelRatio: 1,
      ventriloLiveOverlay: {
        owns: (node: unknown) => node === overlayHost,
      },
    };
    const context = createContext({
      Document: fakeDocumentGlobal,
      window: win,
      ventriloLiveOverlay: win['ventriloLiveOverlay'],
      document: doc,
      Node: FakeNode,
      Element: FakeElement,
      HTMLElement: FakeElement,
      Text: FakeText,
      ShadowRoot: FakeShadowRoot,
      HTMLSlotElement: class extends FakeElement {},
      HTMLCanvasElement: class extends FakeElement {},
      HTMLImageElement: class extends FakeElement {},
      HTMLInputElement: class extends FakeElement {},
      HTMLSelectElement: class extends FakeElement {},
      HTMLFieldSetElement: class extends FakeElement {},
      HTMLButtonElement: class extends FakeElement {},
      HTMLOptionElement: class extends FakeElement {},
      HTMLTextAreaElement: class extends FakeElement {},
      HTMLVideoElement: class extends FakeElement {},
      HTMLAudioElement: class extends FakeElement {},
      HTMLTitleElement: class extends FakeElement {},
      HTMLStyleElement: class extends FakeElement {},
      SVGStyleElement: class extends FakeElement {},
      SVGImageElement: class extends FakeElement {},
      HTMLLinkElement: class extends FakeElement {},
      HTMLParagraphElement: class extends FakeElement {},
      CSSImportRule: function CSSImportRule(): void {
        // Stub CSSOM constructor for VM context.
      },
      CSSFontFaceRule: function CSSFontFaceRule(): void {
        // Stub CSSOM constructor for VM context.
      },
      CSSNamespaceRule: function CSSNamespaceRule(): void {
        // Stub CSSOM constructor for VM context.
      },
      CSSStyleSheet: function CSSStyleSheet(): void {
        // Stub CSSOM constructor for VM context.
      },
      chrome: {
        dom: {
          openOrClosedShadowRoot: (element: FakeElement) => element.shadow,
        },
      },
      getComputedStyle: () => style,
      URL,
      crypto,
    });
    runInContext(serializeSource, context);
    const plannedCount: unknown = runInContext(
      `(() => {
        const elements = snapshotSerialize.planSnapshotElements(document, new Map());
        const writer = snapshotSerialize.createSnapshotWriter({
          doc: document,
          elements,
          token: '0123456789abcdef',
          uses: { urls: new Set(), families: new Set() },
          requested: () => false,
          listsRequests: () => true,
          refused: () => false,
          sticky: new Map(),
          videoFrames: new Map(),
          lazyImages: new Map(),
          pinned: new Map(),
          frames: new Map(),
          focus: new Map(),
          annotations: new Map(),
          mediumRoot: false,
        });
        return {
          hasOverlay: elements.has(document.documentElement.childNodes[1]),
          hasSpoofed: elements.has(document.documentElement.childNodes[0].childNodes[1]),
          html: writer.writeDocument(),
        };
      })()`,
      context,
    );
    assert.ok(typeof plannedCount === 'object' && plannedCount !== null);
    assert.equal(Reflect.get(plannedCount, 'hasOverlay'), false);
    assert.equal(Reflect.get(plannedCount, 'hasSpoofed'), true);
    const htmlOutput = String(Reflect.get(plannedCount, 'html'));
    assert.ok(htmlOutput.includes('Visible page content'));
    assert.ok(htmlOutput.includes('Spoofed page interstitial'));
    assert.equal(htmlOutput.includes('Ventrilo · Filling in a form'), false);
    // An inert tokenized hidden <div> placeholder remains after <body> so
    // `buildSnapshotSvg()` can restore it as a direct sibling of `<body>`.
    assert.ok(
      htmlOutput.includes(
        '</body><div data-ventrilo-0123456789abcdef-overlay-placeholder aria-hidden="true" style="all:initial!important;display:none!important"></div></html>',
      ),
    );
  });

  void it('restores the inert overlay placeholder as a direct sibling of <body> in buildSnapshotSvg', () => {
    const rasterBundle = buildSync({
      entryPoints: [
        fileURLToPath(
          new URL('../../extension/dom-capture/raster.ts', import.meta.url),
        ),
      ],
      bundle: true,
      write: false,
      format: 'iife',
      globalName: 'snapshotRaster',
    }).outputFiles[0];
    assert.ok(rasterBundle);
    const placeholder = new FakeElement('div', [], {
      'data-ventrilo-0123456789abcdef-overlay-placeholder': '',
      'aria-hidden': 'true',
      style: 'all:initial!important;display:none!important',
    });
    const head = new FakeElement('head', []);
    // Simulate HTML5 parsing folding the trailing <div> back inside <body>.
    const body = new FakeElement('body', [
      new FakeElement('button', [new FakeText('Click')]),
      placeholder,
    ]);
    const html = new FakeElement('html', [head, body]);
    const parsedDoc = {
      documentElement: html,
      head,
      body,
      createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
      createElement: (tag: string) => new FakeElement(tag),
      querySelectorAll: (selector: string) => {
        if (selector === '*') return collectDescendants([html]);
        if (selector === '[data-ventrilo-0123456789abcdef-overlay-placeholder]')
          return [placeholder];
        return [];
      },
      querySelector: () => null,
      createTreeWalker: () => ({ nextNode: () => null }),
    };
    class MockDOMParser {
      parseFromString(): unknown {
        return parsedDoc;
      }
    }
    class MockXMLSerializer {
      serializeToString(node: FakeElement): string {
        const parts: string[] = [];
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            const attrNames: string[] = [];
            for (const attr of child.attributes) attrNames.push(attr.name);
            parts.push(`${child.localName}:${attrNames.join(',')}`);
          } else {
            parts.push('text');
          }
        }
        return `<html children="${parts.join('|')}"></html>`;
      }
    }
    function unusedDomConstructor(): void {
      // Unused DOM interface constructor stub for `instanceof` checks in raster.ts.
    }
    const rasterContext = createContext({
      Document: fakeDocumentGlobal,
      exports: {},
      DOMParser: MockDOMParser,
      XMLSerializer: MockXMLSerializer,
      Element: FakeElement,
      HTMLElement: FakeElement,
      HTMLStyleElement: class extends FakeElement {},
      SVGStyleElement: class extends FakeElement {},
      HTMLIFrameElement: class extends FakeElement {},
      Node: FakeNode,
      NodeFilter: { SHOW_TEXT: 4, SHOW_COMMENT: 128 },
      Text: FakeText,
      Comment: unusedDomConstructor,
      CSSStyleSheet: unusedDomConstructor,
      URL,
    });
    runInContext(rasterBundle.text, rasterContext);
    const svg: unknown = runInContext(
      `snapshotRaster.buildSnapshotSvg({
        snapshot: {
          token: '0123456789abcdef',
          html: '<html><head></head><body><button>Click</button></body><div data-ventrilo-0123456789abcdef-overlay-placeholder aria-hidden="true" style="all:initial!important;display:none!important"></div></html>',
          root: {
            width: 800,
            height: 600,
            layoutWidth: 800,
            layoutHeight: 600,
            offsetX: 0,
            pixelRatio: 1,
            scrollX: 0,
            scrollY: 0,
            background: '#ffffff',
            rootFontSize: '16px',
            colorScheme: 'light',
            lang: 'en',
            dir: 'ltr',
          },
          missing: [],
        },
        frames: [],
      })`,
      rasterContext,
    );
    assert.equal(typeof svg, 'string');
    // Placeholder was moved out of <body> to be a direct sibling of <body> on <html>,
    // and its internal token attribute was stripped before XML serialization.
    assert.equal(body.childNodes.includes(placeholder), false);
    assert.equal(html.childNodes.at(-1), placeholder);
    assert.equal(
      placeholder.getAttribute(
        'data-ventrilo-0123456789abcdef-overlay-placeholder',
      ),
      null,
    );
    assert.ok(String(svg).includes('div:aria-hidden,style'));
  });

  void it('excludes only the controller-owned host from text extraction, preserving spoofed page content', async () => {
    const baseURI = 'https://example.test/article';
    const overlayHost = new FakeElement('x-overlay-host');
    overlayHost.shadow = new FakeShadowRoot(overlayHost, [
      new FakeElement('div', [new FakeText('Ventrilo · Looking at the page')]),
    ]);
    const spoofed = new FakeElement(
      'div',
      [new FakeText('Important spoofed banner.')],
      { 'data-ventrilo-live-overlay': '' },
    );
    const body = new FakeElement('body', [
      new FakeElement('p', [new FakeText('Real article text for the reader.')]),
      spoofed,
      overlayHost,
    ]);
    const context = createContext({
      Document: fakeDocumentGlobal,
      exports: {},
      document: {
        baseURI,
        title: 'Article',
        designMode: 'off',
        querySelector: () => body,
      },
      location: { href: baseURI },
      window: {
        ventriloLiveOverlay: {
          owns: (node: unknown) => node === overlayHost,
        },
      },
      EventTarget: {
        prototype: {
          dispatchEvent: () => true,
        },
      },
      Event,
      Date,
      Node: FakeElement,
      Element: FakeElement,
      Text: FakeText,
      HTMLElement: FakeElement,
      HTMLTextAreaElement: class extends FakeElement {},
      HTMLAnchorElement: class extends FakeElement {},
      HTMLSlotElement: class extends FakeElement {},
      HTMLDetailsElement: class extends FakeElement {},
      chrome: {
        dom: {
          openOrClosedShadowRoot: (element: FakeElement) => element.shadow,
        },
      },
      getComputedStyle: () => ({
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        contentVisibility: 'visible',
      }),
      performance,
      crypto,
      URL,
      URLSearchParams,
    });
    runInContext(textSource, context);
    const extracted: unknown = await runInContext(
      "extractDocumentText('input', 'ventrilo-settle', () => false)",
      context,
    );
    const parsed = pageTextSchema.parse(extracted);
    assert.ok(parsed.text.includes('Real article text for the reader.'));
    assert.ok(parsed.text.includes('Important spoofed banner.'));
    assert.equal(parsed.text.includes('Ventrilo'), false);
    assert.deepEqual(parsed.omitted_subtrees, {
      hidden: 0,
      chrome: 0,
      embedded_documents: 0,
      graphics: 0,
    });
  });

  void it('excludes only the controller-owned host from page.ts sourceNodes, frame discovery and hitAtPoint, never spoofed frames or overlays', () => {
    class FakeIFrame extends FakeElement {}
    const overlayHost = new FakeElement('x-overlay-host');
    const internalFrame = new FakeIFrame('iframe');
    overlayHost.shadow = new FakeShadowRoot(overlayHost, [
      new FakeElement('div', [new FakeText('Ventrilo · Clicking')]),
      internalFrame,
    ]);
    const spoofedFrame = new FakeIFrame('iframe', [], {
      'data-ventrilo-live-overlay': '',
    });
    const realButton = new FakeElement('button', [new FakeText('Submit')]);
    const body = new FakeElement('body', [realButton, spoofedFrame]);
    const html = new FakeElement('html', [body, overlayHost]);
    let hitTarget: FakeElement = overlayHost;
    let overlayHidden = false;
    const caretHiddenStates: boolean[] = [];
    const doc = {
      documentElement: html,
      querySelectorAll: (selector: string) =>
        selector === '*' ? collectDescendants([html]) : [],
      elementFromPoint: () => hitTarget,
      elementsFromPoint: () => [hitTarget, realButton, body, html],
      caretPositionFromPoint: () => {
        caretHiddenStates.push(overlayHidden);
        return overlayHidden
          ? { offsetNode: realButton, offset: 3 }
          : { offsetNode: html, offset: 0 };
      },
    };
    const context = createContext({
      Document: fakeDocumentGlobal,
      exports: {},
      window: {
        ventriloLiveOverlay: {
          owns: (node: unknown) => node === overlayHost,
          setHiddenForFind: (hidden: boolean) => {
            overlayHidden = hidden;
          },
        },
      },
      document: doc,
      ...directMembers,
      Element: FakeElement,
      HTMLElement: FakeElement,
      HTMLIFrameElement: FakeIFrame,
      chrome: {
        dom: {
          openOrClosedShadowRoot: (element: FakeElement) => element.shadow,
        },
      },
      withinBudget: () => undefined,
      styleOf: () => ({
        display: 'block',
        contentVisibility: 'visible',
        opacity: '1',
        visibility: 'visible',
      }),
      isNativeFileInput: () => false,
      parentOf: (node: FakeElement) => node.parentElement,
      isTopLayer: () => false,
      clipOverflow: (_node: FakeElement, clip: unknown) => clip,
      clipFor: () => ({ x: 0, y: 0, width: 1280, height: 720 }),
      elementKind: (node: FakeElement) => {
        if (node === realButton) return 'control';
        if (node === spoofedFrame) return 'frame';
        return null;
      },
      paintChildren: (node: FakeElement) => ({
        children: Array.from(node.childNodes),
        textNodes: [],
      }),
      valueOf: () => null,
    });
    runInContext(pageSource, context);
    const realHit: unknown = runInContext(
      `(() => {
        const walked = Array.from(sourceNodes(), (entry) => entry.node);
        const frames = snapshotFrameOwners();
        const hit = hitAtPoint(50, 20);
        const caret = caretAtPoint(50, 20);
        return {
          walkedOverlay: walked.some((node) => isLiveOverlayHost(node)),
          walkedButton: walked.includes(document.documentElement.childNodes[0].childNodes[0]),
          walkedSpoofedFrame: walked.includes(document.documentElement.childNodes[0].childNodes[1]),
          ownerCount: frames.owners.size,
          shadowCount: frames.shadows.length,
          hitLocalName: hit ? hit.localName : null,
          caretOffset: caret ? caret.offset : null,
          caretNodeName: caret ? caret.offsetNode.localName : null,
        };
      })()`,
      context,
    );
    assert.ok(typeof realHit === 'object' && realHit !== null);
    const walkedOverlay: unknown = Reflect.get(realHit, 'walkedOverlay');
    const walkedButton: unknown = Reflect.get(realHit, 'walkedButton');
    const walkedSpoofedFrame: unknown = Reflect.get(
      realHit,
      'walkedSpoofedFrame',
    );
    const ownerCount: unknown = Reflect.get(realHit, 'ownerCount');
    const shadowCount: unknown = Reflect.get(realHit, 'shadowCount');
    const hitLocalName: unknown = Reflect.get(realHit, 'hitLocalName');
    const caretOffset: unknown = Reflect.get(realHit, 'caretOffset');
    const caretNodeName: unknown = Reflect.get(realHit, 'caretNodeName');
    assert.deepEqual(
      {
        walkedOverlay,
        walkedButton,
        walkedSpoofedFrame,
        ownerCount,
        shadowCount,
        hitLocalName,
        caretOffset,
        caretNodeName,
        caretHiddenStates,
        overlayHidden,
      },
      {
        walkedOverlay: false,
        walkedButton: true,
        walkedSpoofedFrame: true,
        ownerCount: 1,
        shadowCount: 0,
        hitLocalName: 'button',
        caretOffset: 3,
        caretNodeName: 'button',
        caretHiddenStates: [true],
        overlayHidden: false,
      },
    );

    // A spoofed iframe carrying data-ventrilo-live-overlay is NOT bypassed by hitAtPoint.
    hitTarget = spoofedFrame;
    const spoofedHit: unknown = runInContext(
      `(() => {
        const hit = hitAtPoint(50, 20);
        return hit ? hit.localName : null;
      })()`,
      context,
    );
    assert.equal(spoofedHit, 'iframe');
  });

  void it('excludes a focused clickable Stop button inside the owned closed shadow root from page and snapshot focus lookup', () => {
    const stopButton = new FakeElement('button', [new FakeText('Stop')]);
    const pill = new FakeElement('div', [
      new FakeText('Ventrilo · Working'),
      stopButton,
    ]);
    const overlayHost = new FakeElement('div');
    const overlayShadow = Object.assign(
      new FakeShadowRoot(overlayHost, [pill]),
      { activeElement: stopButton },
    );
    overlayHost.shadow = overlayShadow;
    const pageButton = new FakeElement('button', [new FakeText('Continue')]);
    const body = new FakeElement('body', [pageButton]);
    const html = new FakeElement('html', [body, overlayHost]);
    const doc = {
      documentElement: html,
      body,
      activeElement: overlayHost,
      elementFromPoint: () => overlayHost,
      elementsFromPoint: () => [overlayHost, pageButton, body, html],
    };

    const pageContext = createContext({
      Document: fakeDocumentGlobal,
      exports: {},
      window: {
        ventriloLiveOverlay: {
          owns: (node: unknown) => node === overlayHost,
        },
      },
      document: doc,
      ...directMembers,
      Element: FakeElement,
      HTMLElement: FakeElement,
      chrome: {
        dom: {
          openOrClosedShadowRoot: (element: FakeElement) => element.shadow,
        },
      },
    });
    runInContext(pageSource, pageContext);
    assert.equal(runInContext('focusedElement()', pageContext), null);
    assert.equal(
      runInContext(
        '(() => { const hit = hitAtPoint(50, 20); return hit ? hit.localName : null; })()',
        pageContext,
      ),
      'button',
    );
    // Focus on a real page element still resolves normally.
    doc.activeElement = pageButton;
    assert.equal(runInContext('focusedElement()', pageContext), pageButton);

    // Snapshot focus collection ignores focus inside the owned overlay shadow tree,
    // while still recording live focus on ordinary page controls.
    stopButton.focusedMatch = true;
    pageButton.focusedMatch = true;
    doc.activeElement = overlayHost;
    const overlayHandle = {
      owns: (node: unknown) => node === overlayHost,
    };
    const layoutContext = createContext({
      Document: fakeDocumentGlobal,
      window: {
        ventriloLiveOverlay: overlayHandle,
      },
      ventriloLiveOverlay: overlayHandle,
      document: doc,
      ...directMembers,
      Node: FakeNode,
      Element: FakeElement,
      HTMLElement: FakeElement,
      ShadowRoot: FakeShadowRoot,
      chrome: {
        dom: {
          openOrClosedShadowRoot: (element: FakeElement) => element.shadow,
        },
      },
    });
    runInContext(layoutSource, layoutContext);
    assert.equal(
      runInContext('snapshotLayout.focusStates(document).size', layoutContext),
      0,
    );
    doc.activeElement = pageButton;
    assert.equal(
      runInContext('snapshotLayout.focusStates(document).size', layoutContext),
      1,
    );
  });

  void it('skips the owned overlay host inside nested page shadow hit-testing and excludes overlay text selections from nativeFindMatch', () => {
    const overlayButton = new FakeElement('button', [new FakeText('Pause')]);
    const overlayHost = new FakeElement('div');
    const overlayShadow = Object.assign(
      new FakeShadowRoot(overlayHost, [overlayButton]),
      {
        elementFromPoint: () => overlayButton,
        elementsFromPoint: () => [overlayButton],
      },
    );
    overlayHost.shadow = overlayShadow;

    const shadowPageButton = new FakeElement('button', [
      new FakeText('Save settings'),
    ]);
    const pageShadowHost = new FakeElement('div');
    const pageShadow = Object.assign(
      new FakeShadowRoot(pageShadowHost, [shadowPageButton]),
      {
        // Chromium's ShadowRoot.elementFromPoint can retarget the overlay pill above the shadow host.
        elementFromPoint: () => overlayHost,
        elementsFromPoint: () => [overlayHost, shadowPageButton],
      },
    );
    pageShadowHost.shadow = pageShadow;

    const body = new FakeElement('body', [pageShadowHost]);
    const html = new FakeElement('html', [body, overlayHost]);
    const doc = {
      documentElement: html,
      body,
      activeElement: body,
      elementFromPoint: () => overlayHost,
      elementsFromPoint: () => [overlayHost, pageShadowHost, body, html],
    };

    const pageContext = createContext({
      Document: fakeDocumentGlobal,
      exports: {},
      window: {
        ventriloLiveOverlay: {
          owns: (node: unknown) => node === overlayHost,
          containsSelection: (selection: unknown) =>
            typeof selection === 'object' &&
            selection !== null &&
            Reflect.get(selection, 'inOverlay') === true,
        },
      },
      document: doc,
      getSelection: () => ({ inOverlay: true }),
      ...directMembers,
      Element: FakeElement,
      HTMLElement: FakeElement,
      chrome: {
        dom: {
          openOrClosedShadowRoot: (element: FakeElement) => element.shadow,
        },
      },
    });
    runInContext(pageSource, pageContext);

    // Hit-testing beneath the clickable button still resolves the shadow-hosted page button,
    // never entering the overlay's own closed shadow root.
    assert.equal(
      runInContext('hitAtPoint(50, 20)', pageContext),
      shadowPageButton,
    );

    // Native find skips selections whose range lives inside the overlay shadow root.
    assert.equal(runInContext('nativeFindMatch({})', pageContext), null);
  });

  void it('synchronously hides the owned overlay host during native window.find and restores it in finally', async () => {
    const events: string[] = [];
    let hidden = false;
    const pageElement = new FakeElement('p', [new FakeText('Stop')]);
    const pageRange = {
      collapsed: false,
      toString: () => 'Stop',
      startContainer: pageElement,
    };
    const session = { id: 'find-1', result: undefined as unknown };
    const ctx = createContext({
      Document: fakeDocumentGlobal,
      exports: {},
      window: {
        ventriloLiveOverlay: {
          owns: () => false,
          containsSelection: () => false,
          setHiddenForFind: (next: boolean) => {
            hidden = next;
            events.push(next ? 'hide' : 'show');
          },
        },
        find: () => {
          events.push(hidden ? 'find-while-hidden' : 'find-while-visible');
          return true;
        },
      },
      document: {
        activeElement: null,
        documentElement: new FakeElement('html'),
        body: new FakeElement('body'),
      },
      getSelection: () => ({ removeAllRanges: () => undefined }),
      findRange: () => pageRange,
      findRangeFragments: () => [{ owner: pageElement, rects: [] }],
      findCheckpoint: () => () => undefined,
      currentFind: () => session,
      requireObservableDocument: () => undefined,
      withinBudget: () => undefined,
      discardCapture: () => undefined,
      resetMeasurements: () => undefined,
      settleStyle: () => Promise.resolve(),
      revealFindMatch: () => Promise.resolve(null),
      inspectFind: () => {
        const resultObj =
          typeof session.result === 'object' && session.result !== null
            ? session.result
            : null;
        const coverage: unknown =
          resultObj === null ? null : Reflect.get(resultObj, 'coverageError');
        return {
          type: 'find-match',
          found: resultObj !== null && Reflect.get(resultObj, 'found') === true,
          boundsKnown: true,
          visible: true,
          inView: true,
          rects: [],
          revealError: null,
          coverageError: typeof coverage === 'string' ? coverage : null,
        };
      },
      fieldAncestor: () => false,
      sameFindMatch: () => false,
      fields: { sensitive: '' },
      inputState: { invoked: false },
      ...directMembers,
      Element: FakeElement,
      HTMLElement: FakeElement,
      HTMLInputElement: function FakeInput(): void {
        // Placeholder constructor for instanceof check.
      },
      HTMLTextAreaElement: function FakeTextarea(): void {
        // Placeholder constructor for instanceof check.
      },
      chrome: { dom: { openOrClosedShadowRoot: () => null } },
    });
    runInContext(pageSource, ctx);
    const result: unknown = await Promise.resolve(
      runInContext("findTextInDocument('find-1', 'Stop')", ctx),
    );
    assert.equal(Reflect.get(Object(result), 'found'), true);
    assert.equal(Reflect.get(Object(result), 'coverageError'), null);
    assert.deepEqual(events, ['hide', 'find-while-hidden', 'show']);
    assert.equal(hidden, false);
  });
});
