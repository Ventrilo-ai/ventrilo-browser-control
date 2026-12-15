// Live layout the snapshot reads so an SVG image of it lays out as the live
// viewport: the scroll position, fixed and sticky placement, scrollbar
// gutters, what the viewport shows, and the root facts the image cannot know.

import {
  attributeOf,
  boundsOf,
  createDocumentElement,
  matchesSelector,
  ofDocument,
  ofElement,
  ofHTMLElement,
  ofNode,
  queryAll,
} from '../element-members.ts';
import type { SnapshotRoot } from '../messages.ts';
import { absoluteURL, familyNames, rewriteCSSURLs } from './css.ts';
import {
  dropsMetadata,
  isLiveOverlayHost,
  type SnapshotElementPlan,
} from './markup.ts';
import { inlineDataURL, type Size } from './resource-rules.ts';

export type StickyOffsets = ReadonlyMap<Element, { dx: number; dy: number }>;

// Properties whose url()s draw something for the element that has them.
const PAINTED_URL_PROPERTIES = [
  'background-image',
  'mask-image',
  '-webkit-mask-image',
  'border-image-source',
  'list-style-image',
  'content',
];
const COMPUTED_URL = /url\(\s*(['"]?)(.*?)\1\s*\)/gu;
const RAW_URL = /url\(\s*(['"]?)(.*?)\1\s*\)/giu;
const HAS_RAW_URL = /url\(/iu;

// Media features an SVG image answers as if on a bare device.
const MEDIA_FEATURES = [
  'hover',
  'hover:hover',
  'hover:none',
  'any-hover',
  'any-hover:hover',
  'any-hover:none',
  'pointer',
  'pointer:fine',
  'pointer:coarse',
  'pointer:none',
  'any-pointer',
  'any-pointer:fine',
  'any-pointer:coarse',
  'any-pointer:none',
  'scripting:enabled',
  'scripting:none',
  'scripting:initial-only',
  'color',
  'monochrome',
  'color-gamut:srgb',
  'color-gamut:p3',
  'color-gamut:rec2020',
];

/** The element's shadow root, open or closed; only HTML elements host one. */
export function shadowRootOf(element: Element): ShadowRoot | null {
  if (!(element instanceof HTMLElement)) return null;
  return (
    ofElement(element, 'shadowRoot') ??
    chrome.dom.openOrClosedShadowRoot(element)
  );
}

export function px(value: string): number {
  const number = parseFloat(value);
  return Number.isFinite(number) ? number : 0;
}

// The element's used content box, before transforms.
export function contentBox(
  element: Element,
  style = getComputedStyle(element),
): Size {
  const borderBox = style.boxSizing === 'border-box';
  const inset = (start: string, end: string): number =>
    borderBox
      ? px(style.getPropertyValue(`padding-${start}`)) +
        px(style.getPropertyValue(`padding-${end}`)) +
        px(style.getPropertyValue(`border-${start}-width`)) +
        px(style.getPropertyValue(`border-${end}-width`))
      : 0;
  return {
    width: Math.max(0, px(style.width) - inset('left', 'right')),
    height: Math.max(0, px(style.height) - inset('top', 'bottom')),
  };
}

function transparent(color: string): boolean {
  return color === 'rgba(0, 0, 0, 0)' || color === 'transparent';
}

type Background = Pick<
  CSSStyleDeclaration,
  'backgroundColor' | 'backgroundImage'
>;

// Live, the body's background stands in for the root's when the root has
// neither a background color nor a background image (CSS Backgrounds 3, "The
// Canvas Background and the HTML <body> Element").
function withoutBackground(root: Background): boolean {
  return transparent(root.backgroundColor) && root.backgroundImage === 'none';
}

/** Whether the element's border box intersects the viewport. */
export function inViewport(element: Element): boolean {
  return boxInView(boundsOf(element), viewportSize());
}

// A border box as getBoundingClientRect reports it.
export interface ViewBox {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

function viewportSize(): { width: number; height: number } {
  return { width: window.innerWidth, height: window.innerHeight };
}

function boxInView(
  box: ViewBox,
  viewport: { readonly width: number; readonly height: number },
): boolean {
  return (
    box.width > 0 &&
    box.height > 0 &&
    box.right > 0 &&
    box.bottom > 0 &&
    box.left < viewport.width &&
    box.top < viewport.height
  );
}

const SVG_NS = 'http://www.w3.org/2000/svg';
// SVG containers whose content paints where something references it (a
// pattern fill, a <use> of a symbol, a mask, clip path, marker or filter
// image), not where it sits; that content has an empty box of its own.
const REFERENCED_CONTAINERS: ReadonlySet<string> = new Set([
  'clipPath',
  'defs',
  'filter',
  'marker',
  'mask',
  'pattern',
  'symbol',
]);

// Non-painted CSS properties that can reference same-document SVG `#id`s.
const SVG_EXTRA_REFERENCE_PROPERTIES = [
  'fill',
  'stroke',
  'filter',
  'clip-path',
  'mask',
  'marker-start',
  'marker-mid',
  'marker-end',
  'backdrop-filter',
];

const ALL_SVG_STYLE_PROPERTIES = [
  ...PAINTED_URL_PROPERTIES,
  ...SVG_EXTRA_REFERENCE_PROPERTIES,
];

const SVG_REFERENCE_ATTRIBUTES = [
  'fill',
  'stroke',
  'filter',
  'clip-path',
  'mask',
  'marker',
  'marker-start',
  'marker-mid',
  'marker-end',
  'style',
];

const EMPTY_SVG_REFERENCES: ReadonlySet<string> = new Set();

export interface SvgAncestor {
  readonly namespaceURI: string | null;
  readonly localName: string;
  readonly id?: string | null;
}

export interface SvgReferenceOptions {
  readonly elementId?: string | null | undefined;
  readonly referencedIds?: ReadonlySet<string> | undefined;
}

function unreferencedSvgContainerStatus(
  ancestors: Iterable<SvgAncestor>,
  elementId: string | null | undefined,
  referencedIds: ReadonlySet<string> | undefined,
): 'referenced' | 'unreferenced' | 'outside-container' {
  const list = Array.from(ancestors);
  let outerContainer = -1;
  for (let index = 0; index < list.length; index += 1) {
    const ancestor = list[index];
    if (
      ancestor?.namespaceURI === SVG_NS &&
      REFERENCED_CONTAINERS.has(ancestor.localName)
    )
      outerContainer = index;
  }
  if (outerContainer === -1) return 'outside-container';
  if (referencedIds === undefined || referencedIds.size === 0)
    return 'unreferenced';
  if (
    elementId !== undefined &&
    elementId !== null &&
    elementId !== '' &&
    referencedIds.has(elementId)
  )
    return 'referenced';
  for (let index = 0; index <= outerContainer; index += 1) {
    const ancestor = list[index];
    // `<defs>` itself is never a renderable target; only its descendants can be referenced.
    if (
      ancestor === undefined ||
      (ancestor.namespaceURI === SVG_NS && ancestor.localName === 'defs')
    )
      continue;
    const id = ancestor.id;
    if (id !== undefined && id !== null && id !== '' && referencedIds.has(id))
      return 'referenced';
  }
  return 'unreferenced';
}

/**
 * Whether an SVG <image> with this box and these ancestors (nearest first) is
 * left unfetched: either a laid-out image whose box misses the viewport, or an
 * image inside a non-rendered SVG container (`<defs>`, `<symbol>`, `<pattern>`,
 * `<mask>`, `<clipPath>`, `<filter>`, `<marker>`) that nothing in its tree
 * references by `#id`.
 */
export function svgImageOutsideView(
  box: ViewBox,
  viewport: { readonly width: number; readonly height: number },
  ancestors: Iterable<SvgAncestor>,
  options?: SvgReferenceOptions,
): boolean {
  const containerStatus = unreferencedSvgContainerStatus(
    ancestors,
    options?.elementId,
    options?.referencedIds,
  );
  if (containerStatus === 'referenced') return false;
  if (containerStatus === 'unreferenced') return true;
  if (box.width <= 0 || box.height <= 0 || boxInView(box, viewport))
    return false;
  return true;
}

function svgAncestorsOf(element: Element, includeSelf = false): SvgAncestor[] {
  const ancestors: SvgAncestor[] = [];
  for (
    let node: Element | null = includeSelf
      ? element
      : ofNode(element, 'parentElement');
    node;
    node = ofNode(node, 'parentElement')
  )
    ancestors.push({
      namespaceURI: ofElement(node, 'namespaceURI'),
      localName: ofElement(node, 'localName'),
      id: attributeOf(node, 'id'),
    });
  return ancestors;
}

/** svgImageOutsideView for a live element. */
export function svgImageOutsideViewport(
  element: Element,
  svgReferences: ReadonlyMap<Node, ReadonlySet<string>>,
): boolean {
  const root = Node.prototype.getRootNode.call(element);
  return svgImageOutsideView(
    boundsOf(element),
    viewportSize(),
    svgAncestorsOf(element),
    {
      elementId: attributeOf(element, 'id'),
      referencedIds: svgReferences.get(root),
    },
  );
}

/**
 * Whether an SVG element is or sits inside a non-rendered SVG container
 * (`<defs>`, `<symbol>`, `<pattern>`, `<mask>`, `<clipPath>`, `<filter>`,
 * `<marker>`) that nothing in its tree references by `#id`.
 */
export function isUnreferencedSvgContainerDescendant(
  element: Element,
  svgReferences: ReadonlyMap<Node, ReadonlySet<string>>,
): boolean {
  const root = Node.prototype.getRootNode.call(element);
  return (
    unreferencedSvgContainerStatus(
      svgAncestorsOf(element, true),
      undefined,
      svgReferences.get(root),
    ) === 'unreferenced'
  );
}

export interface ViewportUses {
  // URLs (absolute, without fragment) that an element in view paints with.
  readonly urls: ReadonlySet<string>;
  // Font families that text in view asks for, lowercased and unquoted.
  readonly families: ReadonlySet<string>;
  // Reachable `#id` targets inside non-rendered SVG containers, per tree root.
  readonly svgReferences: ReadonlyMap<Node, ReadonlySet<string>>;
}

/**
 * Whether a ::before or ::after with this computed style generates a box. One
 * that does not paints nothing, and the page loads none of the images its
 * style names.
 */
export function generatesBox(style: CSSStyleDeclaration): boolean {
  return (
    style.content !== 'none' &&
    style.content !== 'normal' &&
    style.display !== 'none'
  );
}

function addFragmentTarget(
  raw: string,
  docUrls: readonly URL[],
  out: Set<string>,
): void {
  const trimmed = raw.trim();
  if (trimmed === '') return;
  let fragment = '';
  if (trimmed.startsWith('#')) {
    fragment = trimmed.slice(1);
  } else {
    for (const docUrl of docUrls) {
      const parsed = URL.parse(trimmed, docUrl.href);
      if (
        parsed !== null &&
        parsed.hash.length > 1 &&
        parsed.origin === docUrl.origin &&
        parsed.pathname === docUrl.pathname &&
        parsed.search === docUrl.search
      ) {
        fragment = parsed.hash.slice(1);
        break;
      }
    }
  }
  if (fragment === '') return;
  out.add(fragment);
  try {
    out.add(decodeURIComponent(fragment));
  } catch {
    // Keep raw fragment if percent-decoding fails.
  }
}

function collectStyleSvgFragments(
  style: CSSStyleDeclaration,
  docUrls: readonly URL[],
  out: Set<string>,
  properties: readonly string[] = ALL_SVG_STYLE_PROPERTIES,
): void {
  for (const property of properties) {
    const value = style.getPropertyValue(property);
    if (!value.includes('url(')) continue;
    for (const match of value.matchAll(COMPUTED_URL))
      addFragmentTarget(match[2] ?? '', docUrls, out);
  }
}

function collectAttributeSvgFragments(
  element: Element,
  docUrls: readonly URL[],
  out: Set<string>,
): void {
  // Only SVG elements reference SVG containers via `href` / `xlink:href`;
  // HTML `<a href="#id">` and `<area href="#id">` must not seed `<defs>` fetches.
  if (ofElement(element, 'namespaceURI') === SVG_NS) {
    for (const name of ['href', 'xlink:href']) {
      const value = attributeOf(element, name);
      if (value !== null) addFragmentTarget(value, docUrls, out);
    }
  }
  for (const name of SVG_REFERENCE_ATTRIBUTES) {
    const value = attributeOf(element, name);
    if (value === null || !HAS_RAW_URL.test(value)) continue;
    for (const match of value.matchAll(RAW_URL))
      addFragmentTarget(match[2] ?? '', docUrls, out);
  }
}

function resolveReachableSvgIds(
  seeds: ReadonlySet<string>,
  containerById: ReadonlyMap<string, readonly Element[]>,
  docUrls: readonly URL[],
): Set<string> {
  const reachable = new Set<string>();
  const visitedElements = new Set<Element>();
  const queue = [...seeds];
  const scanElement = (el: Element, discovered: Set<string>): void => {
    if (visitedElements.has(el)) return;
    visitedElements.add(el);
    collectAttributeSvgFragments(el, docUrls, discovered);
    collectStyleSvgFragments(getComputedStyle(el), docUrls, discovered);
  };
  while (queue.length > 0) {
    const id = queue.pop();
    if (id === undefined || reachable.has(id)) continue;
    reachable.add(id);
    const targets = containerById.get(id);
    if (targets === undefined) continue;
    const discovered = new Set<string>();
    for (const target of targets) {
      scanElement(target, discovered);
      const descendants = Reflect.apply<Element, [string], NodeListOf<Element>>(
        Reflect.get(Element.prototype, 'querySelectorAll'),
        target,
        ['*'],
      );
      for (const descendant of Array.from(descendants))
        scanElement(descendant, discovered);
    }
    for (const nextId of discovered)
      if (!reachable.has(nextId)) queue.push(nextId);
  }
  return reachable;
}

/** What the elements in the viewport paint with, across shadow trees. */
export function viewportUses(doc: Document): ViewportUses {
  const urls = new Set<string>();
  const families = new Set<string>();
  const svgReferences = new Map<Node, ReadonlySet<string>>();
  const docBaseURI = ofNode(doc, 'baseURI');
  const docUrls: URL[] = [];
  const docBaseUrl = URL.parse(docBaseURI);
  if (docBaseUrl !== null) docUrls.push(docBaseUrl);
  const docLocationUrl = URL.parse(ofDocument(doc, 'URL'));
  if (docLocationUrl !== null && docLocationUrl.href !== docBaseUrl?.href)
    docUrls.push(docLocationUrl);
  const hiddenByDisplay = new WeakMap<Element, boolean>();
  const isHiddenByDisplay = (element: Element): boolean => {
    const cached = hiddenByDisplay.get(element);
    if (cached !== undefined) return cached;
    if (getComputedStyle(element).display === 'none') {
      hiddenByDisplay.set(element, true);
      return true;
    }
    const parent = ofNode(element, 'parentElement');
    let hidden = false;
    if (parent !== null) {
      hidden = isHiddenByDisplay(parent);
    } else {
      const root = Node.prototype.getRootNode.call(element);
      if (typeof ShadowRoot === 'function' && root instanceof ShadowRoot)
        hidden = isHiddenByDisplay(root.host);
    }
    hiddenByDisplay.set(element, hidden);
    return hidden;
  };
  const note = (
    style: CSSStyleDeclaration,
    svgSeeds: Set<string> | null,
  ): void => {
    for (const property of PAINTED_URL_PROPERTIES)
      for (const match of style
        .getPropertyValue(property)
        .matchAll(COMPUTED_URL)) {
        const raw = match[2] ?? '';
        const url = URL.parse(raw, docBaseURI);
        // An unescaped # inside a data: URL (SVG markup) is content.
        if (url !== null && url.protocol !== 'data:') url.hash = '';
        if (url !== null) urls.add(url.href);
        if (svgSeeds !== null) addFragmentTarget(raw, docUrls, svgSeeds);
      }
    if (svgSeeds !== null)
      collectStyleSvgFragments(
        style,
        docUrls,
        svgSeeds,
        SVG_EXTRA_REFERENCE_PROPERTIES,
      );
  };
  const notePseudo = (
    element: Element,
    pseudo: string,
    svgSeeds: Set<string> | null,
  ): void => {
    const style = getComputedStyle(element, pseudo);
    if (generatesBox(style)) note(style, svgSeeds);
  };
  const indexContainerElement = (
    containerById: Map<string, Element[]>,
    element: Element,
  ): void => {
    const id = attributeOf(element, 'id');
    if (id === null || id === '') return;
    const existing = containerById.get(id);
    if (existing === undefined) containerById.set(id, [element]);
    else existing.push(element);
  };
  const walk = (root: Document | ShadowRoot): void => {
    const elements = Array.from(queryAll(root, '*'));
    // Preorder memoization: every parent precedes its children in queryAll('*').
    // Roots without any indexed SVG container targets skip all SVG reference work.
    const inSvgContainer = new Set<Element>();
    const containerById = new Map<string, Element[]>();
    for (const element of elements) {
      if (isLiveOverlayHost(element)) continue;
      const isSvg = ofElement(element, 'namespaceURI') === SVG_NS;
      const tag = isSvg ? ofElement(element, 'localName') : '';
      const isContainer = isSvg && REFERENCED_CONTAINERS.has(tag);
      let inContainer = isContainer;
      if (!inContainer && inSvgContainer.size > 0) {
        const parent = ofNode(element, 'parentElement');
        inContainer = parent !== null && inSvgContainer.has(parent);
      }
      if (!inContainer) continue;
      inSvgContainer.add(element);
      if (isSvg && tag === 'defs') continue;
      indexContainerElement(containerById, element);
    }
    const hasSvgTargets = containerById.size > 0;
    const seedIds = hasSvgTargets ? new Set<string>() : null;
    for (const element of elements) {
      if (isLiveOverlayHost(element)) continue;
      const inContainer = hasSvgTargets && inSvgContainer.has(element);
      const visible = inViewport(element);
      if (visible) {
        const style = getComputedStyle(element);
        const svgTarget = inContainer ? null : seedIds;
        note(style, svgTarget);
        notePseudo(element, '::before', svgTarget);
        notePseudo(element, '::after', svgTarget);
        if (svgTarget !== null)
          collectAttributeSvgFragments(element, docUrls, svgTarget);
        // Only elements that hold text draw with their font.
        if (ownsText(element))
          familyNames(style.fontFamily).forEach((family) =>
            families.add(family),
          );
      } else if (
        seedIds !== null &&
        !inContainer &&
        ofElement(element, 'namespaceURI') === SVG_NS &&
        !isHiddenByDisplay(element)
      ) {
        // Rendered SVG elements with empty boxes (e.g. a horizontal <line>
        // carrying marker-end) still reference containers; display:none does not.
        collectAttributeSvgFragments(element, docUrls, seedIds);
        collectStyleSvgFragments(getComputedStyle(element), docUrls, seedIds);
      }
      const shadow = shadowRootOf(element);
      if (shadow !== null) walk(shadow);
    }
    svgReferences.set(
      root,
      seedIds !== null && seedIds.size > 0
        ? resolveReachableSvgIds(seedIds, containerById, docUrls)
        : EMPTY_SVG_REFERENCES,
    );
  };
  walk(doc);
  return { urls, families, svgReferences };
}

function ownsText(element: Element): boolean {
  return Array.from(ofNode(element, 'childNodes')).some(
    (node) =>
      ofNode(node, 'nodeType') === Node.TEXT_NODE &&
      (ofNode(node, 'textContent') ?? '').trim() !== '',
  );
}

/**
 * How far an element scrolls its children, or null when it does not or when
 * it is the root scroller, whose scroll the root's own shift represents.
 */
function scrollOffset(
  element: Element | null,
): { x: number; y: number } | null {
  if (element === null) return null;
  const doc = ofElement(element, 'ownerDocument');
  const scrollingElement = ofDocument(doc, 'scrollingElement');
  const documentElement = ofDocument(doc, 'documentElement');
  if (element === scrollingElement || element === documentElement) return null;
  const x = ofElement(element, 'scrollLeft');
  const y = ofElement(element, 'scrollTop');
  if (
    element === ofDocument(doc, 'body') &&
    scrollingElement === documentElement &&
    y === 0 &&
    x === 0
  )
    return null;
  return x || y ? { x, y } : null;
}

const scrolls = (value: string): boolean =>
  value === 'auto' || value === 'scroll' || value === 'hidden';

// Whether the element's scroll container is an element (not the root) that is
// scrolled, or the body.
function elementScrolled(element: Element, markers: ScrollMarkers): boolean {
  const doc = ofElement(element, 'ownerDocument');
  const documentElement = ofDocument(doc, 'documentElement');
  const body = ofDocument(doc, 'body');
  for (let node = boxParent(element); node; node = boxParent(node)) {
    if (node === documentElement) return false;
    const style = getComputedStyle(node);
    if (
      !NON_SCROLL_BOXES.has(style.display) &&
      (scrolls(style.overflowX) || scrolls(style.overflowY))
    )
      return (
        measureCachedScrollMarker(node, markers) === null &&
        (ofElement(node, 'scrollTop') !== 0 ||
          ofElement(node, 'scrollLeft') !== 0 ||
          node === body)
      );
  }
  return false;
}

/**
 * Live offsets of sticky elements whose scroll container is an element: the
 * image's emulated element scrolling does not drive sticky positioning, so
 * they are pinned where the live page shows them. Each is measured against
 * its static position by briefly setting `position: static` inline and
 * restoring the style attribute exactly (absent again if it was absent) within
 * the same task. Root-scrolled sticky elements are left to the image's own
 * sticky layout. A page rule can match either style, so `resolveStyle` has
 * the page's world resolve each before it is read.
 */
export function measureSticky(
  doc: Document,
  pinned: ReadonlyMap<Element, string>,
  elements: ReadonlyMap<Element, SnapshotElementPlan>,
  resolveStyle: () => void,
): StickyOffsets {
  const sticky: HTMLElement[] = [];
  const markers: ScrollMarkers = {
    cache: new Map(),
    inlineConflicts: new Map(),
    clearanceConflicts: new Map(),
    pinned,
    elements,
  };
  const walk = (root: Document | ShadowRoot): void => {
    for (const element of Array.from(queryAll(root, '*'))) {
      if (isLiveOverlayHost(element)) continue;
      if (
        element instanceof HTMLElement &&
        getComputedStyle(element).position === 'sticky' &&
        elementScrolled(element, markers)
      )
        sticky.push(element);
      const shadow = shadowRootOf(element);
      if (shadow !== null) walk(shadow);
    }
  };
  walk(doc);
  const offsets = new Map<Element, { dx: number; dy: number }>();
  if (sticky.length === 0) return offsets;
  const live = sticky.map(boundsOf);
  const saved = sticky.map((element) => attributeOf(element, 'style'));
  for (const element of sticky)
    ofHTMLElement(element, 'style').setProperty(
      'position',
      'static',
      'important',
    );
  resolveStyle();
  const still = sticky.map(boundsOf);
  sticky.forEach((element, index) => {
    const attribute = saved[index] ?? null;
    if (attribute === null)
      Element.prototype.removeAttribute.call(element, 'style');
    else Element.prototype.setAttribute.call(element, 'style', attribute);
    const from = still[index];
    const to = live[index];
    if (from !== undefined && to !== undefined)
      offsets.set(element, { dx: to.left - from.left, dy: to.top - from.top });
  });
  resolveStyle();
  return offsets;
}

export interface GutterBox {
  readonly display: string;
  readonly overflowX: string;
  readonly overflowY: string;
  readonly scrollbarGutter: string;
  readonly direction: string;
  readonly offsetWidth: number;
  readonly clientWidth: number;
  readonly offsetHeight: number;
  readonly clientHeight: number;
  readonly borderLeft: number;
  readonly borderRight: number;
  readonly borderTop: number;
  readonly borderBottom: number;
  readonly paddingLeft: string;
  readonly paddingRight: string;
  readonly paddingBottom: string;
}

/**
 * Padding declarations standing in for a scroll container's live scrollbar
 * gutters, since the image draws no scrollbars. Only a scroll container has a
 * gutter: overflow on an inline box (inline <code> on guides.rubyonrails.org)
 * makes none, and its clientWidth of 0 would read as a gutter the width of the
 * whole box. Integer offset and client sizes can differ by a pixel of
 * rounding, so a gutter must exceed 1px.
 */
export function gutterPadding(box: GutterBox): string {
  const overflow = (value: string): boolean =>
    value === 'auto' || value === 'scroll';
  if (/^(?:inline|contents|none)$/u.test(box.display)) return '';
  if (
    !overflow(box.overflowX) &&
    !overflow(box.overflowY) &&
    !box.scrollbarGutter.includes('stable')
  )
    return '';
  const vertical = Math.round(
    box.offsetWidth - box.clientWidth - box.borderLeft - box.borderRight,
  );
  const horizontal = Math.round(
    box.offsetHeight - box.clientHeight - box.borderTop - box.borderBottom,
  );
  let style = '';
  if (vertical > 1) {
    const rtl = box.direction === 'rtl';
    const side = rtl ? 'left' : 'right';
    const padding = rtl ? box.paddingLeft : box.paddingRight;
    style += `padding-${side}:calc(${padding} + ${String(vertical)}px) !important;`;
  }
  if (horizontal > 1)
    style += `padding-bottom:calc(${box.paddingBottom} + ${String(horizontal)}px) !important;`;
  return style;
}

function scrollbarGutterStyle(
  element: Element,
  computed: CSSStyleDeclaration,
): string {
  const doc = ofElement(element, 'ownerDocument');
  if (
    !(element instanceof HTMLElement) ||
    element === ofDocument(doc, 'documentElement') ||
    element === ofDocument(doc, 'scrollingElement')
  )
    return '';
  return gutterPadding({
    display: computed.display,
    overflowX: computed.overflowX,
    overflowY: computed.overflowY,
    scrollbarGutter: computed.scrollbarGutter,
    direction: computed.direction,
    offsetWidth: ofHTMLElement(element, 'offsetWidth'),
    clientWidth: ofElement(element, 'clientWidth'),
    offsetHeight: ofHTMLElement(element, 'offsetHeight'),
    clientHeight: ofElement(element, 'clientHeight'),
    borderLeft: px(computed.borderLeftWidth),
    borderRight: px(computed.borderRightWidth),
    borderTop: px(computed.borderTopWidth),
    borderBottom: px(computed.borderBottomWidth),
    paddingLeft: computed.paddingLeft,
    paddingRight: computed.paddingRight,
    paddingBottom: computed.paddingBottom,
  });
}

function matches(element: Element, selector: string): boolean {
  try {
    return matchesSelector(element, selector);
  } catch {
    // An engine without this pseudo-class has no such state to preserve.
    return false;
  }
}

function isTopLayer(element: Element): boolean {
  return matches(element, ':modal') || matches(element, ':popover-open');
}

export function isPopoverOpen(element: Element): boolean {
  return matches(element, ':popover-open');
}

export function isModal(element: Element): boolean {
  return matches(element, ':modal');
}

export function isDefined(element: Element): boolean {
  return matches(element, ':defined');
}

// The live answers to the focus pseudo-classes for one element.
export interface FocusState {
  readonly focus: boolean;
  readonly focusVisible: boolean;
  readonly focusWithin: boolean;
}

/**
 * The live focus state of the focused element (inside shadow roots too) and of
 * its shadow-including ancestors, the only elements that can match `:focus`,
 * `:focus-visible` or `:focus-within`; an image has no focus. A frame owner is
 * the focused element of its parent when its document has focus.
 */
export function focusStates(doc: Document): ReadonlyMap<Element, FocusState> {
  const states = new Map<Element, FocusState>();
  for (
    let node = focusedElement(doc);
    node !== null;
    node = composedParent(node)
  ) {
    const state = {
      focus: matches(node, ':focus'),
      focusVisible: matches(node, ':focus-visible'),
      focusWithin: matches(node, ':focus-within'),
    };
    if (state.focus || state.focusVisible || state.focusWithin)
      states.set(node, state);
  }
  return states;
}

// The document's focused element, inside the shadow roots that hold it.
function focusedElement(doc: Document): Element | null {
  let focused = ofDocument(doc, 'activeElement');
  if (focused !== null && isLiveOverlayHost(focused)) return null;
  while (focused !== null) {
    const inner = shadowRootOf(focused)?.activeElement ?? null;
    if (inner === null) return focused;
    focused = inner;
  }
  return null;
}

function composedParent(element: Element): Element | null {
  const parent = ofNode(element, 'parentNode');
  return parent instanceof ShadowRoot
    ? parent.host
    : ofNode(element, 'parentElement');
}

// The slot a node is assigned to, in an open or closed shadow root.
function slotOf(node: Element | Text): HTMLSlotElement | null {
  const assigned =
    node instanceof Element
      ? ofElement(node, 'assignedSlot')
      : node.assignedSlot;
  if (assigned !== null) return assigned;
  const host = ofNode(node, 'parentElement');
  const root = host === null ? null : shadowRootOf(host);
  if (root === null || root.mode === 'open') return null;
  for (const slot of Array.from(root.querySelectorAll('slot')))
    if (slot.assignedNodes().includes(node)) return slot;
  return null;
}

// The node's parent in the flat tree, the tree the image lays out.
function flatParent(node: Element | Text): Element | null {
  const slot = slotOf(node);
  if (slot !== null) return slot;
  const parent = ofNode(node, 'parentNode');
  if (parent instanceof ShadowRoot) return parent.host;
  return parent instanceof Element ? parent : null;
}

/**
 * The box a node is laid out in: its flat-tree parent, past `display:
 * contents` ancestors (default slots among them), which have no box.
 */
export function boxParent(node: Element | Text): Element | null {
  let parent = flatParent(node);
  while (parent !== null && getComputedStyle(parent).display === 'contents')
    parent = flatParent(parent);
  return parent;
}

/** Computed values that decide whether a box contains positioned descendants. */
export type ContainingStyle = Pick<
  CSSStyleDeclaration,
  | 'display'
  | 'position'
  | 'transform'
  | 'translate'
  | 'rotate'
  | 'scale'
  | 'perspective'
  | 'transformStyle'
  | 'offsetPath'
  | 'filter'
  | 'backdropFilter'
  | 'contain'
  | 'contentVisibility'
  | 'willChange'
>;

const applied = (value: string): boolean => value !== '' && value !== 'none';

// Non-atomic inline boxes, to which transforms and containment do not apply.
const NON_ATOMIC_INLINE = new Set([
  'inline',
  'inline list-item',
  'ruby',
  'ruby-text',
]);
const NON_SCROLL_BOXES = new Set([
  ...NON_ATOMIC_INLINE,
  'table-row',
  'table-row-group',
  'table-header-group',
  'table-footer-group',
  'table-column',
  'table-column-group',
]);

/**
 * Whether a box is the containing block of its absolutely positioned
 * descendants or, with `fixed`, of its fixed ones, as Chrome lays them out.
 * Transforms and containment do not apply to non-atomic inline boxes; filters
 * and `position` do.
 */
export function containsPositioned(
  style: ContainingStyle,
  fixed: boolean,
): boolean {
  const changes = new Set(
    style.willChange.split(',').map((value) => value.trim()),
  );
  if (!fixed && (style.position !== 'static' || changes.has('position')))
    return true;
  if (
    applied(style.filter) ||
    applied(style.backdropFilter) ||
    changes.has('filter') ||
    changes.has('backdrop-filter')
  )
    return true;
  if (NON_ATOMIC_INLINE.has(style.display)) return false;
  const contain = style.contain.split(' ');
  return (
    applied(style.transform) ||
    applied(style.translate) ||
    applied(style.rotate) ||
    applied(style.scale) ||
    applied(style.perspective) ||
    applied(style.offsetPath) ||
    style.transformStyle === 'preserve-3d' ||
    style.contentVisibility === 'auto' ||
    ['layout', 'paint', 'strict', 'content'].some((value) =>
      contain.includes(value),
    ) ||
    [
      'transform',
      'translate',
      'rotate',
      'scale',
      'perspective',
      'contain',
    ].some((value) => changes.has(value))
  );
}

export interface ScrollMarker {
  readonly pseudo: '::before' | '::after';
  readonly position: 'absolute' | 'relative';
  readonly x: number;
  readonly y: number;
}

// One measurement pass owns this cache; it never survives a live DOM change.
export interface ScrollMarkers {
  readonly cache: Map<Element, ScrollMarker | null>;
  readonly inlineConflicts: Map<Element, boolean>;
  readonly clearanceConflicts: Map<Element, boolean>;
  readonly pinned: ReadonlyMap<Element, string>;
  readonly elements: ReadonlyMap<Element, SnapshotElementPlan>;
}

/** A native snap target, or null when its insertion can change layout. */
export function measureCachedScrollMarker(
  element: Element,
  markers: ScrollMarkers,
): ScrollMarker | null {
  const cached = markers.cache.get(element);
  if (cached !== undefined) return cached;
  const marker = measureScrollMarker(element, markers);
  markers.cache.set(element, marker);
  return marker;
}

// Inline !important declarations outrank the marker sheet. Rewriting them
// would change exact [style] selectors, so these scrollports retain emulation.
function inlineScrollConflict(
  element: Element,
  scroller: boolean,
  markers: ScrollMarkers,
): boolean {
  const plan = markers.elements.get(element);
  if (plan === undefined || plan.kind === 'slot' || plan.kind === 'frame')
    return false;
  const authored = plan.style === 'authored';
  const pinned =
    plan.kind === 'element' ? markers.pinned.get(element) : undefined;
  if (!authored && pinned === undefined) return false;
  if (
    !(element instanceof HTMLElement) &&
    !(element instanceof SVGElement) &&
    !(element instanceof MathMLElement)
  )
    return false;
  // Only an HTML element can be a form, whose controls shadow its members.
  let inline =
    element instanceof HTMLElement
      ? ofHTMLElement(element, 'style')
      : element.style;
  if (pinned !== undefined) {
    const merged = createDocumentElement(
      ofElement(element, 'ownerDocument'),
      'span',
    ).style;
    merged.cssText = `${authored ? inline.cssText : ''};${pinned}`;
    inline = merged;
  }
  if (inline.length === 0) return false;
  for (const property of inline) {
    if (inline.getPropertyPriority(property) !== 'important') continue;
    // Inherited or variable values can resolve differently after the snapshot
    // disables authored snap settings. Only literal compatible values are safe.
    const value = inline.getPropertyValue(property);
    const initial = value === 'initial' || value === 'unset';
    if (property === 'all' && (scroller || !initial)) return true;
    if (
      (property === 'scroll-initial-target' ||
        property === 'scroll-snap-align') &&
      value !== 'none' &&
      !initial
    )
      return true;
    if (!scroller) continue;
    // CSSOM already validated the unit; any literal numeric zero stays zero.
    const zeroLength =
      /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?(?:[a-z]+|%)?$/iu.test(
        value,
      ) && parseFloat(value) === 0;
    if (
      (property === 'scroll-snap-type' && value !== 'both mandatory') ||
      (property === 'scroll-behavior' && value !== 'auto' && !initial) ||
      (property.startsWith('scroll-padding') && !zeroLength)
    )
      return true;
  }
  return false;
}

function renderedChildren(element: Element): Iterable<Node> {
  if (element instanceof HTMLSlotElement) {
    const assigned = element.assignedNodes();
    if (assigned.length > 0) return assigned;
  }
  return ofNode(shadowRootOf(element) ?? element, 'childNodes');
}

function hasClearingPseudo(element: Element): boolean {
  return ['::before', '::after'].some((pseudo) => {
    const style = getComputedStyle(element, pseudo);
    return (
      style.content !== 'none' &&
      style.content !== 'normal' &&
      style.clear !== 'none'
    );
  });
}

// Cache complete subtree answers so nested scrollers do not rescan the same
// descendants. Keep clearance separate: absolute markers do not create floats.
function measureCachedSubtreeConflict(
  element: Element,
  includeClearance: boolean,
  markers: ScrollMarkers,
): boolean {
  const pending = [{ element, expanded: false }];
  while (pending.length > 0) {
    const visit = pending.pop();
    if (visit === undefined) break;
    const node = visit.element;
    if (dropsMetadata(node) || isLiveOverlayHost(node)) {
      markers.inlineConflicts.set(node, false);
      markers.clearanceConflicts.set(node, false);
      continue;
    }
    if (visit.expanded) {
      markers.inlineConflicts.set(node, false);
      if (includeClearance) markers.clearanceConflicts.set(node, false);
      continue;
    }
    let inline = markers.inlineConflicts.get(node);
    let clearance = includeClearance
      ? markers.clearanceConflicts.get(node)
      : false;
    const known = inline !== undefined && clearance !== undefined;
    if (inline !== true && clearance !== true && !known) {
      const computed = getComputedStyle(node);
      if (computed.display === 'none') {
        markers.inlineConflicts.set(node, false);
        markers.clearanceConflicts.set(node, false);
        continue;
      }
      inline ??= inlineScrollConflict(node, false, markers);
      clearance ??= computed.clear !== 'none' || hasClearingPseudo(node);
    }
    if (inline === true) {
      markers.inlineConflicts.set(node, true);
      for (const ancestor of pending.filter((visit) => visit.expanded))
        markers.inlineConflicts.set(ancestor.element, true);
    }
    if (clearance === true) {
      markers.clearanceConflicts.set(node, true);
      for (const ancestor of pending.filter((visit) => visit.expanded))
        markers.clearanceConflicts.set(ancestor.element, true);
    }
    if (inline === true || clearance === true) return true;
    if (known) continue;
    pending.push({ element: node, expanded: true });
    for (const child of renderedChildren(node))
      if (child instanceof Element)
        pending.push({ element: child, expanded: false });
  }
  return false;
}

// Even a zero-margin-box float can clear descendants with a negative margin.
// The scroller's own clear does not clear a float inserted inside it.
function markerChangesLayout(
  element: Element,
  absolute: boolean,
  markers: ScrollMarkers,
): boolean {
  if (inlineScrollConflict(element, true, markers)) return true;
  if (absolute) return measureCachedSubtreeConflict(element, false, markers);
  if (hasClearingPseudo(element)) return true;
  for (const child of Array.from(renderedChildren(element)).reverse())
    if (
      child instanceof Element &&
      measureCachedSubtreeConflict(child, true, markers)
    )
      return true;
  return false;
}

// Existing containing blocks admit absolute targets. Plain block flow admits
// a float without introducing a containing block; other layouts retain shifts.
function measureScrollMarker(
  element: Element,
  markers: ScrollMarkers,
): ScrollMarker | null {
  if (
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLInputElement ||
    element instanceof HTMLSelectElement ||
    element instanceof HTMLFieldSetElement ||
    element instanceof HTMLButtonElement
  )
    return null;
  const scroll = scrollOffset(element);
  if (scroll === null) return null;
  const plan = markers.elements.get(element);
  if (plan === undefined || plan.kind === 'canvas' || plan.kind === 'frame')
    return null;
  // Resource substitution rewrites the style attribute even without placement
  // changes. Reuse the writer's parser so fragment references stay exempt.
  const inlineStyle = attributeOf(element, 'style') ?? '';
  const base = ofNode(element, 'baseURI');
  const resourceStyle = rewriteCSSURLs(inlineStyle, (raw) => {
    const url = absoluteURL(raw, base);
    return url === null ? 'data:,' : (inlineDataURL(url) ?? 'data:,');
  });
  if (
    plan.kind === 'element' &&
    plan.style === 'authored' &&
    resourceStyle !== inlineStyle
  )
    return null;
  const doc = ofElement(element, 'ownerDocument');
  // Match the writer's body normalization, including its background rewrite.
  if (element === ofDocument(doc, 'body') && bodyStyle(doc) !== '') return null;
  const style = getComputedStyle(element);
  // Replacing a scrollbar gutter with padding changes the native snapport.
  if (scrollbarGutterStyle(element, style) !== '') return null;
  const absolute = containsPositioned(style, false);
  // A rewritten style attribute can stop matching an exact-value selector
  // and remove the native scrollport. Keep the existing offsets in that case.
  if (markers.pinned.has(element) || isTopLayer(element)) return null;
  if (
    ((style.position === 'static' || style.position === 'relative') &&
      flowScroll(element, markers) !== null) ||
    ((style.position === 'absolute' || style.position === 'fixed') &&
      containingScroll(element, style.position === 'fixed', markers) !==
        null) ||
    (style.position === 'sticky' && elementScrolled(element, markers)) ||
    (style.position === 'fixed' &&
      (window.scrollX !== 0 || window.scrollY !== 0))
  )
    return null;
  if (
    !absolute &&
    !['block', 'flow-root', 'inline-block'].includes(style.display)
  )
    return null;
  if (
    !absolute &&
    (style.columnCount !== 'auto' ||
      style.columnWidth !== 'auto' ||
      !['normal', 'start'].includes(style.alignContent))
  )
    return null;
  const before = getComputedStyle(element, '::before');
  const beforeFree = before.content === 'none' || before.content === 'normal';
  const after = getComputedStyle(element, '::after');
  const afterFree = after.content === 'none' || after.content === 'normal';
  if (!beforeFree && (!absolute || !afterFree)) return null;
  if (markerChangesLayout(element, absolute, markers)) return null;
  const pseudo = beforeFree ? '::before' : '::after';
  const position = absolute ? 'absolute' : 'relative';
  const originX = absolute
    ? 0
    : px(style.paddingLeft) +
      (['vertical-rl', 'sideways-rl'].includes(style.writingMode)
        ? contentBox(element).width
        : 0);
  const originY = absolute
    ? 0
    : px(style.paddingTop) +
      (style.writingMode === 'sideways-lr' ? contentBox(element).height : 0);
  const x = scroll.x + (ofElement(element, 'clientWidth') - 1) / 2 - originX;
  const y = scroll.y + (ofElement(element, 'clientHeight') - 1) / 2 - originY;
  return {
    pseudo,
    position,
    x,
    y,
  };
}

// Only panels without a layout-preserving native target need compensation.
export function emulatedScrollOffset(
  element: Element | null,
  markers: ScrollMarkers,
): { x: number; y: number } | null {
  if (element !== null && measureCachedScrollMarker(element, markers) !== null)
    return null;
  return scrollOffset(element);
}

// How far the box an in-flow element is laid out in scrolls it.
function flowScroll(
  element: Element,
  markers: ScrollMarkers,
): { x: number; y: number } | null {
  return emulatedScrollOffset(boxParent(element), markers);
}

/**
 * How far the scroller an absolutely or fixed positioned element is laid out
 * in scrolls it, when no shifted box carries it: its containing block is that
 * scroller. Shifting a box moves everything laid out within it. A static box
 * the image shifts is positioned there, a containing block the live page does
 * not have, so an absolutely positioned descendant moves with it. A top-layer
 * element lays out against the viewport.
 */
function containingScroll(
  element: Element,
  fixed: boolean,
  markers: ScrollMarkers,
): { x: number; y: number } | null {
  for (let box = boxParent(element); box !== null; box = boxParent(box)) {
    const style = getComputedStyle(box);
    if (containsPositioned(style, fixed))
      return emulatedScrollOffset(box, markers);
    if (
      !fixed &&
      style.position === 'static' &&
      flowScroll(box, markers) !== null
    )
      return null;
    if (fixed && style.position !== 'static' && isTopLayer(box)) return null;
  }
  return null;
}

/** An inset's used offset, and whether it is specified `auto`. */
export interface Inset {
  readonly used: number;
  readonly auto: boolean;
}
/**
 * A positioned element's insets, its used size, and the axes on which it is
 * placed against an anchor element (which the image places where it is live).
 */
export interface Insets {
  readonly top: Inset;
  readonly right: Inset;
  readonly bottom: Inset;
  readonly left: Inset;
  readonly width: string;
  readonly height: string;
  readonly anchoredX: boolean;
  readonly anchoredY: boolean;
}

/**
 * Declarations that move a positioned element by (-x, -y) through its insets,
 * which leaves its containing block, stacking and transforms as they are. When
 * both insets on an axis are specified, the start one moves with the element
 * and the end one the other way, so the size they set is kept. Otherwise an
 * automatic size is the space left after one inset, which moving it would
 * change, so the size on that axis is pinned and one inset moves: the specified
 * one, or with both `auto` (the element at its static position) the start one.
 * The other is written `auto`: an element written with its computed style
 * carries every inset as a length, which would over-constrain the axis and let
 * Chrome drop the moved one. An axis placed against an anchor follows the
 * anchor and is left alone.
 */
export function shiftedInsets(insets: Insets, x: number, y: number): string {
  const axis = (
    start: 'top' | 'left',
    end: 'bottom' | 'right',
    size: 'height' | 'width',
    delta: number,
    anchored: boolean,
  ): string => {
    if (delta === 0 || anchored) return '';
    const from = insets[start];
    const to = insets[end];
    const moveStart = `${start}:${String(from.used - delta)}px !important;`;
    const moveEnd = `${end}:${String(to.used + delta)}px !important;`;
    if (!from.auto && !to.auto) return moveStart + moveEnd;
    const pinSize = `${size}:${insets[size]} !important;`;
    if (from.auto && !to.auto)
      return `${start}:auto !important;${moveEnd}${pinSize}`;
    return `${moveStart}${end}:auto !important;${pinSize}`;
  };
  return (
    axis('top', 'bottom', 'height', y, insets.anchoredY) +
    axis('left', 'right', 'width', x, insets.anchoredX)
  );
}

// The element's insets: used offsets from its computed style, `auto` and
// anchor() from its computed (typed) values. CSS Anchor Positioning places an
// axis against an anchor exactly when `position-area` is set, an inset's
// computed value contains an anchor() function, or the axis self-alignment is
// `anchor-center`.
function insetsOf(element: Element, computed: CSSStyleDeclaration): Insets {
  const specified = Element.prototype.computedStyleMap.call(element);
  const value = (name: string): string => specified.get(name)?.toString() ?? '';
  const inset = (name: string): Inset => ({
    used: px(computed.getPropertyValue(name)),
    auto: value(name) === 'auto',
  });
  const area = applied(computed.getPropertyValue('position-area'));
  const anchored = (start: string, end: string, self: string): boolean =>
    area ||
    value(start).includes('anchor(') ||
    value(end).includes('anchor(') ||
    computed.getPropertyValue(self) === 'anchor-center';
  return {
    top: inset('top'),
    right: inset('right'),
    bottom: inset('bottom'),
    left: inset('left'),
    width: computed.width,
    height: computed.height,
    anchoredX: anchored('left', 'right', 'justify-self'),
    anchoredY: anchored('top', 'bottom', 'align-self'),
  };
}

/**
 * Inline declarations that place this element where the live page shows it.
 * Where native scrolling cannot preserve layout, content is shifted by the
 * live scroll offset: each box laid out in it, and each positioned
 * element whose containing block it is.
 */
export function placement(
  element: Element,
  sticky: StickyOffsets,
  markers: ScrollMarkers,
  computed = getComputedStyle(element),
): string {
  let position = computed.position;
  const relative = position === 'relative';
  let top = relative && computed.top !== 'auto' ? px(computed.top) : 0;
  let left = relative && computed.left !== 'auto' ? px(computed.left) : 0;
  const stuck = sticky.get(element);
  if (stuck !== undefined) {
    position = 'relative';
    top = stuck.dy;
    left = stuck.dx;
  }
  const scroll =
    (position === 'static' || position === 'relative') &&
    computed.display !== 'contents'
      ? flowScroll(element, markers)
      : null;
  if (scroll !== null) {
    position = 'relative';
    top -= scroll.y;
    left -= scroll.x;
  }
  const positioned =
    (position === 'absolute' || position === 'fixed') && !isTopLayer(element);
  const moved = positioned
    ? containingScroll(element, position === 'fixed', markers)
    : null;
  let style = '';
  // A fixed element with top or left auto sits at its static position, which
  // the scroll shift of <html> would move; its used offsets and size are
  // pinned. Top-layer elements are already pinned at their drawn box.
  if (
    positioned &&
    position === 'fixed' &&
    (window.scrollX !== 0 || window.scrollY !== 0)
  )
    style += `inset:auto !important;top:${String(px(computed.top) - (moved?.y ?? 0))}px !important;left:${String(px(computed.left) - (moved?.x ?? 0))}px !important;width:${computed.width} !important;height:${computed.height} !important;`;
  else if (moved !== null)
    style += shiftedInsets(insetsOf(element, computed), moved.x, moved.y);
  style += scrollbarGutterStyle(element, computed);
  if (stuck !== undefined || (scroll !== null && position === 'relative'))
    style += `position:relative !important;inset:auto !important;top:${String(top)}px !important;left:${String(left)}px !important;`;
  return style;
}

// The image has new elements, so it cannot use the live element's remembered
// size when content-visibility skips its children. Copy the used content box
// as the placeholder, leaving Chrome to decide when to render the children.
export function rememberedIntrinsicSize(
  element: Element,
  style: CSSStyleDeclaration,
): Readonly<Partial<Size>> | null {
  if (
    (style.contentVisibility !== 'auto' &&
      style.contentVisibility !== 'hidden') ||
    style.aspectRatio !== 'auto' ||
    style.position === 'absolute' ||
    style.position === 'fixed'
  )
    return null;
  const width = style.containIntrinsicWidth;
  const height = style.containIntrinsicHeight;
  const rememberWidth = width.startsWith('auto ') && style.width.endsWith('px');
  const rememberHeight =
    height.startsWith('auto ') && style.height.endsWith('px');
  if (!rememberWidth && !rememberHeight) return null;
  // Only content-sized axes can supply an intrinsic size from their used box.
  // A percentage or a width stretched across a block mixes in its parent's
  // size, which the image would apply again.
  const axes = Element.prototype.computedStyleMap.call(element);
  const block = style.writingMode === 'horizontal-tb' ? 'height' : 'width';
  const contentSized = (axis: 'width' | 'height'): boolean => {
    const size = axes.get(axis)?.toString();
    if (size !== 'max-content' && (axis !== block || size !== 'auto'))
      return false;
    const minimum = style.getPropertyValue(`min-${axis}`);
    return (
      (minimum === 'auto' || minimum === '0px') &&
      style.getPropertyValue(`max-${axis}`) === 'none'
    );
  };
  const box = contentBox(element, style);
  let keepWidth =
    rememberWidth &&
    contentSized('width') &&
    width !== `auto ${String(box.width)}px`;
  let keepHeight =
    rememberHeight &&
    contentSized('height') &&
    height !== `auto ${String(box.height)}px`;
  if (!keepWidth && !keepHeight) return null;
  // A resolved border-box size includes classic scrollbar gutters. Placement
  // already replaces those gutters with padding, so retain the authored size.
  if (style.boxSizing === 'border-box' && scrollbarGutterStyle(element, style))
    return null;

  // The immediate layout parent can distribute the deferred box's own size.
  // Outer flex and grid shells distribute the wrapper that contains the box.
  const parent = boxParent(element);
  if (parent !== null) {
    const enclosing = getComputedStyle(parent);
    if (enclosing.display === 'flex' || enclosing.display === 'inline-flex') {
      if (style.flexGrow !== '0' || style.flexShrink !== '0') return null;
      const horizontal = enclosing.writingMode === 'horizontal-tb';
      if (horizontal === enclosing.flexDirection.startsWith('row'))
        keepHeight = false;
      else keepWidth = false;
      if (!keepWidth && !keepHeight) return null;
    } else if (
      !['block', 'flow-root', 'list-item'].includes(enclosing.display) ||
      enclosing.columnCount !== 'auto' ||
      enclosing.columnWidth !== 'auto'
    )
      return null;
  }
  return {
    ...(keepWidth ? { width: box.width } : {}),
    ...(keepHeight ? { height: box.height } : {}),
  };
}

/**
 * Whether the root's computed font size is the initial `medium`. `medium`
 * depends on the root's font family (monospace is smaller) and the user's
 * settings, which no style read reports, so a hidden probe is appended to the
 * root and removed in the same task: a transient DOM mutation that mutation
 * observers can see.
 */
export function rootSizeIsMedium(
  doc: Document,
  resolveStyle: () => void,
): boolean {
  const documentElement = ofDocument(doc, 'documentElement');
  const probe = createDocumentElement(doc, 'div');
  probe.style.cssText = 'position:absolute;visibility:hidden;font-size:medium';
  Node.prototype.appendChild.call(documentElement, probe);
  // Page rules style the probe, and its removal restyles its siblings.
  resolveStyle();
  const medium = getComputedStyle(probe).fontSize;
  probe.remove();
  resolveStyle();
  return getComputedStyle(documentElement).fontSize === medium;
}

/**
 * Declarations for <html>, which in the image is not the root (CSS url()s
 * still to be rewritten). The scroll offset moves it; position: relative also
 * makes it the containing block of absolutely positioned elements (live, the
 * initial containing block), so it is applied only when the page is scrolled.
 * rem resolves against <svg> in the image (set to the root's size), while live
 * the root's own rem resolves against the initial size, so a changed root size
 * is pinned directly; a default one is left alone, which keeps Chrome's
 * keyword-relative monospace sizing intact. Without a formatting context of its
 * own, its children's margins would collapse through it. The body's background
 * propagates to the canvas live, and is copied when the root has none.
 */
export function rootStyle(doc: Document, mediumRoot: boolean): string {
  const html = getComputedStyle(ofDocument(doc, 'documentElement'));
  let style = 'overflow:visible !important;';
  if (!mediumRoot) style += `font-size:${html.fontSize} !important;`;
  if (window.scrollX !== 0 || window.scrollY !== 0)
    style += `position:relative !important;top:${String(-window.scrollY)}px !important;left:${String(-window.scrollX)}px !important;`;
  if (html.display === 'block') style += 'display:flow-root !important;';
  const bodyElement = documentBody(doc);
  if (withoutBackground(html) && bodyElement !== null) {
    const body = getComputedStyle(bodyElement);
    style +=
      `background-color:${body.backgroundColor} !important;` +
      `background-image:${body.backgroundImage} !important;` +
      `background-position:${body.backgroundPosition} !important;` +
      `background-size:${body.backgroundSize} !important;` +
      `background-repeat:${body.backgroundRepeat} !important;` +
      `background-attachment:${body.backgroundAttachment} !important;` +
      `background-origin:${body.backgroundOrigin} !important;` +
      `background-clip:${body.backgroundClip} !important;`;
  }
  return style;
}

/**
 * Declarations for <body>: its background moved to <html> above, and its
 * overflow, which propagates to the viewport when the root's is visible.
 */
export function bodyStyle(doc: Document): string {
  const html = getComputedStyle(ofDocument(doc, 'documentElement'));
  let style = '';
  if (withoutBackground(html)) style += 'background:none !important;';
  if (html.overflowX === 'visible' && html.overflowY === 'visible')
    style += 'overflow:visible !important;';
  return style;
}

// The width the root lays out in: clientWidth, less any scrollbar gutter that
// scrollbar-gutter: stable reserves even when scrollbars are hidden.
function layoutWidth(doc: Document): number {
  const html = ofDocument(doc, 'documentElement');
  const style = getComputedStyle(html);
  const box =
    boundsOf(html).width + px(style.marginLeft) + px(style.marginRight);
  const clientWidth = ofElement(html, 'clientWidth');
  return Math.round(Math.min(clientWidth, box) * 100) / 100 || clientWidth;
}

function layoutLeft(doc: Document): number {
  const html = ofDocument(doc, 'documentElement');
  const style = getComputedStyle(html);
  return Math.max(
    0,
    Math.round(
      (boundsOf(html).left + window.scrollX - px(style.marginLeft)) * 100,
    ) / 100,
  );
}

// The layout viewport's height: the root's client height, or in quirks mode
// the body's, which is where CSSOM reports it there.
function layoutHeight(doc: Document): number {
  const body = documentBody(doc);
  if (ofDocument(doc, 'compatMode') === 'BackCompat' && body !== null)
    return ofElement(body, 'clientHeight');
  return ofElement(ofDocument(doc, 'documentElement'), 'clientHeight');
}

// CSSOM serializes a computed color's alpha only when it is below 1: a legacy
// sRGB color as rgba(), every other color function after a slash (CSS Color 4,
// "Serializing <color> Values").
function opaque(color: string): boolean {
  return !color.startsWith('rgba(') && !color.includes('/');
}

/**
 * The color that goes under a document's image, from the computed styles of its
 * root and of its body (null without one). Live, the color of the root's
 * background, or of the body's where that stands in for it, covers the whole
 * canvas; in the image it covers only the root's box. A top document without
 * one gets white. A child frame shows its parent through its canvas, so only an
 * opaque color goes under its image: a translucent one would be painted twice
 * where the root's box has already painted it.
 */
export function canvasColor(
  root: Background,
  body: Pick<Background, 'backgroundColor'> | null,
  top: boolean,
): string {
  const color =
    body !== null && withoutBackground(root)
      ? body.backgroundColor
      : root.backgroundColor;
  if (transparent(color)) return top ? 'white' : 'transparent';
  return top || opaque(color) ? color : 'transparent';
}

function mediaFeatures(): Record<string, boolean> {
  const features: Record<string, boolean> = {};
  for (const feature of MEDIA_FEATURES)
    features[feature] = window.matchMedia(
      `(${feature.replace(':', ': ')})`,
    ).matches;
  return features;
}

/** Live document facts the image cannot determine on its own. */
export function rootFacts(doc: Document, mediumRoot: boolean): SnapshotRoot {
  const body = documentBody(doc);
  const rootStyleComputed = getComputedStyle(
    ofDocument(doc, 'documentElement'),
  );
  return {
    layoutWidth: layoutWidth(doc),
    layoutHeight: layoutHeight(doc),
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    pixelRatio: window.devicePixelRatio,
    offsetX: layoutLeft(doc),
    rootFontSize: mediumRoot ? 'medium' : rootStyleComputed.fontSize,
    canvasColor: canvasColor(
      rootStyleComputed,
      body === null ? null : getComputedStyle(body),
      window === window.top,
    ),
    media: mediaFeatures(),
    quirks: ofDocument(doc, 'compatMode') === 'BackCompat',
  };
}

/** Whether a line holds only this image, with no text beside it. */
export function imageOnlyLine(image: Element): boolean {
  const parent = ofNode(image, 'parentElement');
  if (parent === null) return false;
  return !Array.from(ofNode(parent, 'childNodes')).some(
    (node) => node instanceof Text && node.data.trim() !== '',
  );
}

// The DOM types `body` as always present; a document can lack one.
function documentBody(doc: Document): HTMLElement | null {
  return ofDocument(doc, 'body');
}
