import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  documentSnapshotSchema,
  snapshotNames,
  type SnapshotRoot,
} from '../../extension/dom-capture/messages.ts';
import {
  buildSnapshotSvg,
  isXmlElementName,
  keepsAttribute,
  overrideStyles,
  paintedAnyPixel,
  rewriteMediaFeatures,
  rewriteSelectors,
  rewriteStyleSheet,
  stripInvalidXmlCharacters,
  svgMarkup,
  xmlElementName,
} from '../../extension/dom-capture/raster.ts';
import { fakeDocumentGlobal, withGlobals } from './page-functions.ts';

const root: SnapshotRoot = {
  layoutWidth: 1265,
  layoutHeight: 900,
  innerWidth: 1280,
  innerHeight: 900,
  pixelRatio: 1,
  offsetX: 15,
  rootFontSize: '18px',
  canvasColor: 'rgb(255, 255, 255)',
  media: {},
  quirks: false,
};

const token = '0123456789abcdef';
const names = snapshotNames(token);

void describe('selector rewrites', () => {
  void it('maps :defined to the snapshot undefined marker', () => {
    assert.equal(
      rewriteSelectors(
        'x-a:not( :defined ){display:none}x-b:defined{color:red}',
        names,
      ),
      `x-a[${names.undefined}]{display:none}x-b:not([${names.undefined}]){color:red}`,
    );
  });

  void it('maps the focus pseudo-classes to the snapshot focus markers', () => {
    assert.equal(
      rewriteSelectors(
        'input:focus,a:focus-visible{outline:0}.f:focus-within>b:not(:focus){color:red}:is(:focus){x:y}',
        names,
      ),
      `input[${names.focus}],a[${names.focusVisible}]{outline:0}` +
        `.f[${names.focusWithin}]>b:not([${names.focus}]){color:red}` +
        `:is([${names.focus}]){x:y}`,
    );
  });

  void it('maps :root to the root attribute and links to [href]', () => {
    assert.equal(
      rewriteSelectors(':root{--a:1}a:link,a:any-link{color:blue}', names),
      `[${names.root}]{--a:1}a[href],a[href]{color:blue}`,
    );
  });

  void it('uses the live form states instead of states derived from masked values', () => {
    assert.equal(
      rewriteSelectors(
        'form:invalid input:valid:not(:placeholder-shown){color:red}',
        names,
      ),
      `form[${names.invalid}] input[${names.valid}]:not([${names.placeholderShown}]){color:red}`,
    );
  });

  void it('leaves longer identifiers alone', () => {
    const css =
      ':root-ish{}:link-like{}:defined-x{}:any-linked{}:focus-ring{}:focus-visible-x{}';
    assert.equal(rewriteSelectors(css, names), css);
  });
});

void describe('media feature rewrites', () => {
  const media = { hover: true, 'pointer:fine': false, 'color-gamut:p3': true };

  void it('turns answered features into constant conditions', () => {
    assert.equal(
      rewriteMediaFeatures(
        '@media (hover) and ( pointer : fine ), (COLOR-GAMUT: p3)',
        media,
      ),
      '@media (min-width: 0px) and (max-width: 0.001px), (min-width: 0px)',
    );
  });

  void it('keeps unanswered features, color bit depths and other features', () => {
    const query =
      '(any-hover: hover), (color: 8), (min-color: 4), (width: 1px)';
    assert.equal(
      rewriteMediaFeatures(query, { 'any-hover:hover': true, 'color:8': true }),
      '(min-width: 0px), (color: 8), (min-color: 4), (width: 1px)',
    );
  });

  void it('rewrites a style sheet only where it has conditional rules', () => {
    assert.equal(
      rewriteStyleSheet('.a:hover{}(hover){}', media, names),
      '.a:hover{}(hover){}',
    );
    assert.equal(
      rewriteStyleSheet(':root{}@media (hover){a{}}', media, names),
      `[${names.root}]{}@media (min-width: 0px){a{}}`,
    );
  });
});

void describe('XML sanitizing', () => {
  void it('strips characters XML forbids and keeps valid ones', () => {
    assert.equal(
      stripInvalidXmlCharacters('a\u0000b\u0008\tc\nd\re\u000Bf￾g￿'),
      'ab\tc\nd\refg',
    );
  });

  void it('strips unpaired surrogates but keeps pairs and neighbours', () => {
    assert.equal(stripInvalidXmlCharacters('x😀y'), 'x😀y');
    assert.equal(stripInvalidXmlCharacters('x\uD83Dy'), 'xy');
    assert.equal(stripInvalidXmlCharacters('x\uDE00y'), 'xy');
    assert.equal(stripInvalidXmlCharacters('\uDE00\uD83D'), '');
  });

  void it('returns valid text unchanged', () => {
    const text = 'plain text — ünïcode 😀';
    assert.equal(stripInvalidXmlCharacters(text), text);
  });

  void it('accepts XML element names and renames others', () => {
    assert.equal(isXmlElementName('my-element'), true);
    assert.equal(isXmlElementName('csi:vars'), false);
    assert.equal(isXmlElementName('x-ünï'), false);
    assert.equal(
      xmlElementName('csi:vars', names),
      `ventrilo-${token}-renamed-csi-vars`,
    );
    assert.equal(isXmlElementName(xmlElementName('x-ünï', names)), true);
  });

  void it('keeps well-formed attributes and drops the rest', () => {
    assert.equal(keepsAttribute('data-x', null), true);
    assert.equal(
      keepsAttribute('xlink:href', 'http://www.w3.org/1999/xlink'),
      true,
    );
    assert.equal(keepsAttribute('v-on:click', null), false);
    assert.equal(keepsAttribute('@click', null), false);
    assert.equal(keepsAttribute('[x]', null), false);
    assert.equal(keepsAttribute('xmlns', null), false);
    assert.equal(keepsAttribute('xmlns:svg', null), false);
    assert.equal(keepsAttribute('loading', null), false);
    assert.equal(keepsAttribute('sizes', null), false);
    assert.equal(keepsAttribute('onclick', null), false);
    assert.equal(keepsAttribute('ONLOAD', null), false);
    assert.equal(keepsAttribute('onError', null), false);
    assert.equal(keepsAttribute('onbegin', null), false);
    assert.equal(keepsAttribute('opacity', null), true);
    assert.equal(keepsAttribute('data-onclick', null), true);
  });

  void it('strips dangerous elements across namespaces, on* attributes, and element children inside <style> via buildSnapshotSvg', async () => {
    const svgOutput = await runSanitizedSnapshotSvg();
    assert.doesNotMatch(
      svgOutput,
      /<(?:base|script|object|embed|width|height)\b/iu,
    );
    assert.doesNotMatch(svgOutput, /\b(?:onclick|onsubmit)=/iu);
    assert.match(svgOutput, /<form id="login"><\/form>/u);
    assert.match(svgOutput, /<style>a\{color:red\}b\{color:blue\}<\/style>/u);
  });
});

interface FakeAttr {
  readonly name: string;
  readonly namespaceURI: string | null;
  value: string;
}

function setFakeConnected(node: FakeRasterNode, connected: boolean): void {
  node.connected = connected;
  if (node instanceof FakeRasterElement) {
    for (const child of node.children) setFakeConnected(child, connected);
  }
}

class FakeRasterNode {
  parent: FakeRasterElement | null = null;
  connected = true;
  readonly children: FakeRasterNode[] = [];

  get parentElement(): FakeRasterElement | null {
    return this.parent;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get firstChild(): FakeRasterNode | null {
    return this.children[0] ?? null;
  }
}

class FakeRasterText extends FakeRasterNode {
  data: string;

  constructor(data: string) {
    super();
    this.data = data;
  }
}

class FakeRasterComment extends FakeRasterNode {
  remove(): void {
    if (this.parent !== null) this.parent.removeChildNode(this);
  }
}

class FakeRasterElement extends FakeRasterNode {
  readonly #localName: string;
  readonly #namespaceURI: string | null;
  readonly #attributes: FakeAttr[] = [];

  constructor(
    localName: string,
    namespaceURI: string | null = 'http://www.w3.org/1999/xhtml',
    attrs: readonly FakeAttr[] = [],
  ) {
    super();
    this.#localName = localName;
    this.#namespaceURI = namespaceURI;
    for (const attr of attrs) this.#attributes.push({ ...attr });
  }

  get localName(): string {
    return this.#localName;
  }

  get namespaceURI(): string | null {
    return this.#namespaceURI;
  }

  get attributes(): readonly FakeAttr[] {
    return this.#attributes;
  }

  get textContent(): string {
    let out = '';
    for (const child of this.children) {
      if (child instanceof FakeRasterText) out += child.data;
      else if (child instanceof FakeRasterElement) out += child.textContent;
    }
    return out;
  }

  set textContent(next: string) {
    for (const child of this.children) {
      child.parent = null;
      setFakeConnected(child, false);
    }
    this.children.length = 0;
    this.append(new FakeRasterText(next));
  }

  #attachChild(node: FakeRasterNode): void {
    if (node.parent !== null) node.parent.removeChildNode(node);
    node.parent = this;
    setFakeConnected(node, this.connected);
  }

  append(...nodes: FakeRasterNode[]): void {
    for (const node of nodes) {
      this.#attachChild(node);
      this.children.push(node);
    }
  }

  prepend(...nodes: FakeRasterNode[]): void {
    for (const node of [...nodes].reverse()) {
      this.#attachChild(node);
      this.children.unshift(node);
    }
  }

  removeChildNode(node: FakeRasterNode): void {
    const idx = this.children.indexOf(node);
    if (idx >= 0) this.children.splice(idx, 1);
    node.parent = null;
    setFakeConnected(node, false);
  }

  remove(): void {
    if (this.parent !== null) this.parent.removeChildNode(this);
    else setFakeConnected(this, false);
  }

  replaceWith(replacement: FakeRasterNode): void {
    if (this.parent === null) return;
    const idx = this.parent.children.indexOf(this);
    if (idx < 0) return;
    replacement.parent = this.parent;
    setFakeConnected(replacement, this.parent.connected);
    this.parent.children[idx] = replacement;
    this.parent = null;
    setFakeConnected(this, false);
  }

  getAttribute(name: string): string | null {
    for (const attr of this.#attributes)
      if (attr.name === name) return attr.value;
    return null;
  }

  setAttribute(name: string, value: string): void {
    this.setAttributeNS(null, name, value);
  }

  setAttributeNS(
    namespaceURI: string | null,
    name: string,
    value: string,
  ): void {
    for (const attr of this.#attributes) {
      if (attr.name === name && attr.namespaceURI === namespaceURI) {
        attr.value = value;
        return;
      }
    }
    this.#attributes.push({ name, namespaceURI, value });
  }

  removeAttribute(name: string): void {
    const idx = this.#attributes.findIndex((a) => a.name === name);
    if (idx >= 0) this.#attributes.splice(idx, 1);
  }

  readInternalTag(): string {
    return this.#localName;
  }

  readInternalAttributes(): readonly FakeAttr[] {
    return this.#attributes;
  }

  removeAttributeNode(attr: FakeAttr): void {
    const idx = this.#attributes.indexOf(attr);
    if (idx >= 0) this.#attributes.splice(idx, 1);
  }
}

function collectFakeElements(
  node: FakeRasterElement,
  out: FakeRasterElement[],
): void {
  out.push(node);
  for (const child of node.children) {
    if (child instanceof FakeRasterElement) collectFakeElements(child, out);
  }
}

function collectFakeTextAndComments(
  node: FakeRasterNode,
  out: FakeRasterNode[],
): void {
  if (node instanceof FakeRasterText || node instanceof FakeRasterComment)
    out.push(node);
  if (node instanceof FakeRasterElement) {
    for (const child of node.children) collectFakeTextAndComments(child, out);
  }
}

function serializeFakeNode(node: FakeRasterNode): string {
  if (node instanceof FakeRasterText) return node.data;
  if (node instanceof FakeRasterComment) return '<!--comment-->';
  if (!(node instanceof FakeRasterElement)) return '';
  let attrs = '';
  for (const attr of node.readInternalAttributes()) {
    attrs += ` ${attr.name}="${attr.value}"`;
  }
  const tag = node.readInternalTag();
  let inner = '';
  for (const child of node.children) inner += serializeFakeNode(child);
  return `<${tag}${attrs}>${inner}</${tag}>`;
}

function queryFakeElements(
  html: FakeRasterElement,
  selector: string,
): FakeRasterElement[] {
  const all: FakeRasterElement[] = [];
  collectFakeElements(html, all);
  if (selector === '*') return all;
  if (selector === 'style' || selector === 'iframe')
    return all.filter((el) => el.localName.toLowerCase() === selector);
  if (selector.startsWith('[') && selector.endsWith(']')) {
    const attr = selector.slice(1, -1);
    return all.filter((el) => el.getAttribute(attr) !== null);
  }
  return [];
}

async function runSanitizedSnapshotSvg(): Promise<string> {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MATH_NS = 'http://www.w3.org/1998/Math/MathML';
  const html = new FakeRasterElement('html');
  const head = new FakeRasterElement('head');
  const body = new FakeRasterElement('body');
  html.append(head, body);
  head.append(
    new FakeRasterElement('base', 'http://www.w3.org/1999/xhtml', [
      { name: 'href', namespaceURI: null, value: 'https://evil.example/' },
    ]),
    new FakeRasterElement('script'),
  );
  const svg = new FakeRasterElement('svg', SVG_NS);
  const svgScript = new FakeRasterElement('SCRIPT', SVG_NS);
  const svgStyle = new FakeRasterElement('style', SVG_NS);
  const injectedWidth = new FakeRasterElement('width', SVG_NS, [
    { name: 'onclick', namespaceURI: null, value: 'alert(1)' },
  ]);
  injectedWidth.append(new FakeRasterElement('span', SVG_NS));
  svgStyle.append(
    new FakeRasterText('a{color:red}'),
    injectedWidth,
    new FakeRasterText('b{color:blue}'),
  );
  svg.append(svgScript, svgStyle);

  const math = new FakeRasterElement('math', MATH_NS);
  const mathObject = new FakeRasterElement('object', MATH_NS);
  const mathStyle = new FakeRasterElement('STYLE', MATH_NS);
  mathStyle.append(new FakeRasterElement('height', MATH_NS));
  math.append(mathObject, mathStyle);

  // Clobbered form element shadowing DOM properties still gets sanitized via prototypes.
  const form = new FakeRasterElement('form', 'http://www.w3.org/1999/xhtml', [
    { name: 'id', namespaceURI: null, value: 'login' },
    { name: 'ONSUBMIT', namespaceURI: null, value: 'steal()' },
    { name: 'onclick', namespaceURI: null, value: 'boom()' },
  ]);
  Object.defineProperty(form, 'localName', { value: 'shadowed' });
  Object.defineProperty(form, 'attributes', { value: [] });
  form.append(new FakeRasterElement('embed'));
  body.append(svg, math, form);

  const fakeDoc = {
    documentElement: html,
    head,
    createElement: (tag: string) => new FakeRasterElement(tag),
    createElementNS: (ns: string | null, tag: string) =>
      new FakeRasterElement(tag, ns),
    querySelectorAll: (selector: string) => queryFakeElements(html, selector),
    createTreeWalker: () => {
      const nodes: FakeRasterNode[] = [];
      collectFakeTextAndComments(html, nodes);
      let idx = 0;
      return {
        nextNode: () => (idx < nodes.length ? (nodes[idx++] ?? null) : null),
      };
    },
  };

  return await withGlobals(
    {
      Document: fakeDocumentGlobal,
      Node: FakeRasterNode,
      Element: FakeRasterElement,
      Text: FakeRasterText,
      Comment: FakeRasterComment,
      NodeFilter: { SHOW_TEXT: 4, SHOW_COMMENT: 128 },
      DOMParser: class {
        parseFromString() {
          return fakeDoc;
        }
      },
      XMLSerializer: class {
        serializeToString(node: FakeRasterNode) {
          return serializeFakeNode(node);
        }
      },
    },
    () =>
      buildSnapshotSvg({
        snapshot: {
          html: '<!doctype html><html></html>',
          token,
          root,
          missing: [],
        },
        frames: [],
      }),
  );
}

void describe('SVG wrapper', () => {
  void it('pins geometry and carries escaped language and direction', () => {
    const svg = svgMarkup(
      '<html xmlns="http://www.w3.org/1999/xhtml"></html>',
      { lang: 'en"&<>', dir: 'rtl' },
      root,
    );
    assert.match(
      svg,
      /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" lang="en&quot;&amp;&lt;&gt;" xml:lang="en&quot;&amp;&lt;&gt;" dir="rtl" style="font-size:18px;width:1280px !important;height:900px !important;/u,
    );
    assert.match(
      svg,
      /pointer-events:auto !important" width="1280" height="900">/u,
    );
    assert.match(
      svg,
      /<foreignObject lang="en&quot;&amp;&lt;&gt;" xml:lang="en&quot;&amp;&lt;&gt;" dir="rtl" x="15" y="0" width="1265" height="900" style="[^"]*overflow:hidden !important">/u,
    );
    assert.ok(
      svg.endsWith(
        '<html xmlns="http://www.w3.org/1999/xhtml"></html></foreignObject></svg>',
      ),
    );
  });

  void it('omits empty language and direction', () => {
    const svg = svgMarkup('<html/>', { lang: '', dir: '' }, root);
    assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" style='));
    assert.ok(svg.includes('<foreignObject x="15"'));
  });

  void it('preserves the source pixel scale without changing CSS geometry', () => {
    for (const pixelRatio of [0.8, 1, 1.25, 2, 3]) {
      const svg = svgMarkup(
        '<html/>',
        { lang: '', dir: '' },
        {
          ...root,
          pixelRatio,
        },
      );
      assert.ok(svg.includes(`zoom:${String(pixelRatio)} !important;`));
      assert.ok(svg.includes('width="1280" height="900"'));
      assert.ok(
        svg.includes('<foreignObject x="15" y="0" width="1265" height="900"'),
      );
    }
  });

  void it('requires a finite positive source pixel ratio at snapshot ingress', () => {
    const snapshot = (pixelRatio: unknown) => ({
      html: '<!doctype html><html></html>',
      token,
      root: { ...root, pixelRatio },
      missing: [],
    });
    for (const pixelRatio of [0, -1, Number.NaN, Infinity, undefined])
      assert.equal(
        documentSnapshotSchema.safeParse(snapshot(pixelRatio)).success,
        false,
      );
    assert.equal(
      documentSnapshotSchema.safeParse(snapshot(1.25)).success,
      true,
    );
  });

  void it('escapes the root font size in the style attribute', () => {
    const svg = svgMarkup(
      '<html/>',
      { lang: '', dir: '' },
      { ...root, rootFontSize: 'medium"&<>' },
    );
    assert.ok(svg.includes('style="font-size:medium&quot;&amp;&lt;&gt;;'));
  });
});

void describe('override styles', () => {
  void it('are one cascade layer', () => {
    const styles = overrideStyles(names);
    assert.ok(
      styles.startsWith(
        `@namespace html url(http://www.w3.org/1999/xhtml);@layer ${names.layer}{`,
      ),
    );
    assert.ok(styles.endsWith('}}'));
    assert.ok(styles.includes('scrollbar-width:none !important'));
  });

  void it('draw the focus ring for the element focus-visible live', () => {
    assert.ok(
      overrideStyles(names).includes(
        `[${names.focusVisible}]{outline:auto 1px -webkit-focus-ring-color}`,
      ),
    );
  });

  void it('restore the default link style for HTML links only', () => {
    // Inert links in an image match no user-agent :any-link rule; any page
    // rule for links, layered or not, must still win, and an SVG <a>, which
    // the user-agent rule never styles, keeps its color.
    assert.ok(
      overrideStyles(names).includes(
        ':where(html|a[href]){color:-webkit-link;text-decoration:underline}',
      ),
    );
  });
});

void describe('paintedAnyPixel', () => {
  void it('is false only when every pixel is fully transparent', () => {
    const pixels = new Uint8ClampedArray(4 * 64);
    assert.equal(paintedAnyPixel(pixels), false);
    // Color without alpha is still transparent.
    pixels.fill(255, 0, 3);
    assert.equal(paintedAnyPixel(pixels), false);
    pixels[4 * 63 + 3] = 1;
    assert.equal(paintedAnyPixel(pixels), true);
  });

  void it('detects opaque pixels at start, middle, and end of 4-byte-aligned buffers', () => {
    for (const pixelIndex of [0, 17, 63]) {
      const pixels = new Uint8ClampedArray(4 * 64);
      pixels[pixelIndex * 4 + 3] = 255;
      assert.equal(paintedAnyPixel(pixels), true);
    }
  });

  void it('falls back cleanly for non-4-byte-aligned buffer slices', () => {
    const backing = new ArrayBuffer(4 * 16 + 4);
    const slice = new Uint8ClampedArray(backing, 2, 4 * 16);
    assert.equal(slice.byteOffset % 4, 2);
    assert.equal(paintedAnyPixel(slice), false);
    slice[0] = 255;
    slice[1] = 255;
    slice[2] = 255;
    assert.equal(paintedAnyPixel(slice), false);
    slice[3] = 1;
    assert.equal(paintedAnyPixel(slice), true);
    slice[3] = 0;
    slice[slice.length - 1] = 1;
    assert.equal(paintedAnyPixel(slice), true);
  });
});
