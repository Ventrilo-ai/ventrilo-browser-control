// Markup rules for the document snapshot: escaping, the elements and
// attributes it drops, the tokens it substitutes, the prelude it starts with,
// and the trees the HTML parser would rebuild differently.

import { hasAttribute, ofElement, ofNode } from '../element-members.ts';
import { SNAPSHOT_TOKEN } from '../messages.ts';
import { absoluteURL } from './css.ts';

export const HTML_NS = 'http://www.w3.org/1999/xhtml';

/**
 * Ventrilo's own controlled-tab indicator host, identified strictly by
 * isolated-world controller ownership so page DOM attributes cannot spoof it.
 */
export function isLiveOverlayHost(element: Element): boolean {
  const overlay = Object.hasOwn(globalThis, 'ventriloLiveOverlay')
    ? window.ventriloLiveOverlay
    : undefined;
  return typeof overlay?.owns === 'function' && overlay.owns(element);
}

/** Metadata omitted at writing time, after synchronous measurement callbacks. */
export function dropsMetadata(element: Element): boolean {
  return (
    ofElement(element, 'localName').toLowerCase() === 'meta' &&
    (hasAttribute(element, 'http-equiv') || hasAttribute(element, 'charset'))
  );
}

export interface SnapshotOrdinaryElementPlan {
  readonly kind: 'element';
  // Written under a stand-in name, because reparsing its own would move it.
  readonly renamed: boolean;
  readonly style: 'authored' | 'computed';
  readonly children: readonly Node[];
}

export type CanvasPaint =
  | { readonly kind: 'pixels'; readonly url: string }
  | { readonly kind: 'fallback'; readonly url: string | null };

/** The writer's selected children and style source for one serialized owner. */
export type SnapshotElementPlan =
  | SnapshotOrdinaryElementPlan
  | {
      readonly kind: 'slot';
      readonly slot: HTMLSlotElement;
      readonly children: readonly Node[];
    }
  | {
      readonly kind: 'canvas';
      readonly canvas: HTMLCanvasElement;
      readonly pixels: string | null;
      readonly style: SnapshotOrdinaryElementPlan['style'];
      readonly children: readonly [];
    }
  | {
      readonly kind: 'frame';
      readonly children: readonly [];
    };

export const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
]);

// Active, inert or plugin content that a script-free snapshot cannot use. A
// document without scripts would render <noscript> fallbacks such as "enable
// JavaScript" banners the user never saw, so those are dropped too. Embedded
// documents (<embed>, <object>) are written as frame boxes instead.
export const DROPPED_ELEMENTS: ReadonlySet<string> = new Set([
  'applet',
  'base',
  'noscript',
  'portal',
  'script',
  'template',
]);

export const FRAME_ELEMENTS: ReadonlySet<string> = new Set([
  'iframe',
  'frame',
  'embed',
  'object',
]);

const DROPPED_ATTRIBUTES: ReadonlySet<string> = new Set([
  'autofocus',
  'autoplay',
  'crossorigin',
  'decoding',
  'fetchpriority',
  'integrity',
  'loading',
  'nonce',
  'ping',
  'sizes',
  'srcset',
]);

/**
 * Whether the serializer drops a page attribute (by its lowercased name):
 * event handlers and attributes that load or configure loading.
 */
export function droppedAttribute(name: string): boolean {
  return name.startsWith('on') || DROPPED_ATTRIBUTES.has(name);
}

/**
 * A link's href as an absolute URL, or null to drop it: links stay links to the
 * live web, while javascript: and every other scheme go.
 */
export function linkHref(value: string, base: string): string | null {
  const url = absoluteURL(value, base);
  if (url === null || !['http:', 'https:', 'mailto:'].includes(url.protocol))
    return null;
  return url.href;
}

/** A fresh random token, so page text cannot imitate the snapshot's tokens. */
export function randomToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

export interface SnapshotTokens {
  readonly resource: (index: number) => string;
  readonly sheet: (index: number) => string;
  // Global patterns whose first group is the resource or sheet index.
  readonly resourcePattern: RegExp;
  readonly sheetPattern: RegExp;
}

/**
 * Placeholders written into the markup for resources and sheets fetched after
 * the walk. Page text is escaped and the token is random per snapshot, so only
 * the writer's own placeholders match the patterns.
 */
export function snapshotTokens(token: string): SnapshotTokens {
  if (!SNAPSHOT_TOKEN.test(token))
    throw new Error('A snapshot token must be 16 hexadecimal characters.');
  const resourcePrefix = `ventrilo-res-${token}-`;
  const sheetPrefix = `ventrilo-sheet-${token}-`;
  return {
    resource: (index) => `${resourcePrefix}${String(index)}`,
    sheet: (index) => `${sheetPrefix}${String(index)}`,
    resourcePattern: new RegExp(`${resourcePrefix}(\\d+)`, 'gu'),
    sheetPattern: new RegExp(`${sheetPrefix}(\\d+)`, 'gu'),
  };
}

// Elements the HTML parser keeps in <head>. Anything else placed there by
// script never renders, but on reparse it opens <body> early and lays out.
export const HEAD_ELEMENTS: ReadonlySet<string> = new Set([
  'base',
  'link',
  'meta',
  'noscript',
  'script',
  'style',
  'template',
  'title',
]);

// Network loads are refused outright; only inlined data: resources render.
const SNAPSHOT_POLICY = [
  "default-src 'none'",
  'img-src data:',
  'media-src data:',
  'font-src data:',
  "style-src 'unsafe-inline'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

export const HEAD_PRELUDE =
  '<meta charset="utf-8">' +
  `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(SNAPSHOT_POLICY)}">` +
  // Where scripting is off a browser shows every video's controls, so a video
  // would look like a stopped player over its frame.
  '<style>video::-webkit-media-controls{display:none!important}</style>';

// What a missing non-image resource becomes.
export const TRANSPARENT_GIF =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

export function escapeText(text: string): string {
  return text
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;');
}

export function escapeAttribute(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/"/gu, '&quot;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;');
}

/** CSS pixels kept to three decimals, as written into markup. */
export function exactPixels(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

/**
 * An empty image of the given intrinsic size, for an image the snapshot does
 * not hold: layout around it is unchanged and nothing is drawn.
 */
export function placeholderImage(width: number, height: number): string {
  return `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='${exactPixels(width)}' height='${exactPixels(height)}'/%3E`;
}

/**
 * A labeled stand-in drawn in an element's box. `opaque` replaces visible paint
 * the snapshot could not include (an image that failed to load or an unreadable
 * video frame). `clear` adds an outline and label chip. `translucent` also
 * tints the interior so clipping can't remove the entire mark.
 * Either keeps the intrinsic size, so layout is unchanged, and is drawn in the
 * element's own place in paint order, so content above it stays visible. The
 * label is laid out for the shown box, which the snapshot pins.
 */
export function unavailableImage(
  intrinsic: { readonly width: number; readonly height: number },
  shown: { readonly width: number; readonly height: number },
  label: string,
  backing: 'opaque' | 'clear' | 'translucent',
): string {
  const width = Math.max(1, shown.width);
  const height = Math.max(1, shown.height);
  const labeled = width >= 40 && height >= 16;
  const tint =
    backing === 'translucent'
      ? '<rect width="100%" height="100%" fill="#fff4cc" fill-opacity="0.16"/>'
      : '';
  // The chip's width is estimated from the label's length at this font size.
  const chip =
    labeled && backing !== 'opaque'
      ? `<rect x="1" y="1" width="${exactPixels(Math.min(width - 2, label.length * 7 + 12))}" height="${exactPixels(Math.min(22, height - 2))}" fill="#fff4cc"/>`
      : '';
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${exactPixels(intrinsic.width)}" height="${exactPixels(intrinsic.height)}" viewBox="0 0 ${exactPixels(width)} ${exactPixels(height)}" preserveAspectRatio="none">` +
    tint +
    `<rect x="0.5" y="0.5" width="${exactPixels(width - 1)}" height="${exactPixels(height - 1)}" fill="${backing === 'opaque' ? '#fff4cc' : 'none'}" stroke="#b08900" stroke-dasharray="4 3"/>` +
    chip +
    (labeled
      ? `<text x="6" y="${exactPixels(Math.min(18, height - 4))}" font-family="system-ui,sans-serif" font-size="12" fill="#5c4700">${escapeText(label)}</text>`
      : '') +
    `</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/** Attribute markup without its `style` attribute. */
export function withoutStyle(attributes: string): string {
  return attributes.replace(/ style="[^"]*"/u, '');
}

/**
 * The doctype as markup. The identifiers are page-controlled strings the DOM
 * does not check: a quote or > in one would end the doctype early and put
 * markup ahead of the policy <meta>, so one that could is left out.
 */
export function doctypeMarkup(
  name: string,
  publicId: string,
  systemId: string,
): string {
  const safe = (id: string): string => (/["<>]/u.test(id) ? '' : id);
  const safePublic = safe(publicId);
  const safeSystem = safe(systemId);
  let output = `<!DOCTYPE ${name}`;
  if (safePublic) {
    output += ` PUBLIC "${safePublic}"`;
    if (safeSystem) output += ` "${safeSystem}"`;
  } else if (safeSystem) output += ` SYSTEM "${safeSystem}"`;
  return `${output}>`;
}

/**
 * Whether a doctype puts the document in almost-standards ("limited quirks")
 * mode, where a line holding only images has no strut. An XML image is always
 * full standards.
 */
export function limitedQuirksDoctype(
  compatMode: string,
  publicId: string,
  systemId: string,
): boolean {
  if (compatMode !== 'CSS1Compat') return false;
  if (
    /^-\/\/W3C\/\/DTD XHTML 1\.0 (?:Transitional|Frameset)\/\//iu.test(publicId)
  )
    return true;
  return (
    /^-\/\/W3C\/\/DTD HTML 4\.01 (?:Transitional|Frameset)\/\//iu.test(
      publicId,
    ) && systemId !== ''
  );
}

// Scripts can build trees the HTML parser cannot rebuild from markup: it
// closes an open <p> before a block, an open <button>, <a>, list item or
// heading before another, and ignores a nested <form>. The element whose tag
// the parser would act on is written under a neutral custom tag instead, with
// its computed style and role, so it stays in place and keeps its look. The
// rules follow the HTML Standard's tree-construction steps for these tags.
const DEFAULT_SCOPE: ReadonlySet<string> = new Set([
  'applet',
  'caption',
  'html',
  'marquee',
  'object',
  'table',
  'td',
  'template',
  'th',
]);
const BUTTON_SCOPE: ReadonlySet<string> = new Set([...DEFAULT_SCOPE, 'button']);
export const HEADINGS: ReadonlySet<string> = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
]);
const P_CLOSERS =
  'address, article, aside, blockquote, center, details, dialog, dir, div, dl, dd, ' +
  'dt, fieldset, figcaption, figure, footer, form, h1, h2, h3, h4, h5, h6, header, ' +
  'hgroup, hr, li, listing, main, menu, nav, ol, p, plaintext, pre, search, section, ' +
  'summary, table, ul, xmp';
// The standard's "special" elements, less address, div and p: a list item
// start tag stops looking for an open list item to close at any of these.
const LIST_ITEM_STOPS: ReadonlySet<string> = new Set(
  (
    'applet area article aside base basefont bgsound blockquote body br button ' +
    'caption center col colgroup dd details dir dl dt embed fieldset figcaption ' +
    'figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr ' +
    'html iframe img input li link listing main marquee menu meta nav noembed ' +
    'noframes noscript object ol p param plaintext pre script search section ' +
    'select source style summary table tbody td template textarea tfoot th thead ' +
    'title tr track ul wbr xmp'
  ).split(' '),
);
export const RENAMED_ROLES: Readonly<Record<string, string>> = {
  a: 'link',
  button: 'button',
  dd: 'definition',
  dt: 'term',
  form: 'form',
  li: 'listitem',
  p: 'paragraph',
};

function ancestorInScope(
  element: Element,
  names: ReadonlySet<string>,
  boundaries: ReadonlySet<string>,
): Element | null {
  for (
    let node = ofNode(element, 'parentElement');
    node;
    node = ofNode(node, 'parentElement')
  ) {
    if (ofElement(node, 'namespaceURI') !== HTML_NS) return null;
    if (names.has(ofElement(node, 'localName'))) return node;
    if (boundaries.has(ofElement(node, 'localName'))) return null;
  }
  return null;
}

function closesOpenListItem(element: Element): boolean {
  const targets =
    ofElement(element, 'localName') === 'li' ? ['li'] : ['dd', 'dt'];
  for (
    let node = ofNode(element, 'parentElement');
    node;
    node = ofNode(node, 'parentElement')
  ) {
    if (ofElement(node, 'namespaceURI') !== HTML_NS) return false;
    if (targets.includes(ofElement(node, 'localName'))) return true;
    if (LIST_ITEM_STOPS.has(ofElement(node, 'localName'))) return false;
  }
  return false;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const SVG_HTML_INTEGRATION_POINTS: ReadonlySet<string> = new Set([
  'desc',
  'foreignObject',
  'title',
]);

// Whether the HTML parser treats this element as inside SVG foreign content
// rather than HTML insertion mode (where <title>/<style> become RCDATA/RAWTEXT).
// Stops at HTML integration points (<desc>, <foreignObject>, <title>) because
// the HTML parser re-enters HTML mode inside them.
function isForeignSvgContent(element: Element): boolean {
  let node = ofNode(element, 'parentElement');
  while (node !== null) {
    if (ofElement(node, 'namespaceURI') !== SVG_NS) return false;
    const tag = ofElement(node, 'localName');
    if (SVG_HTML_INTEGRATION_POINTS.has(tag)) return false;
    if (tag === 'svg') return true;
    node = ofNode(node, 'parentElement');
  }
  return false;
}

// Obsolete RAWTEXT/PLAINTEXT elements whose reparsing either swallows the rest
// of the document (<plaintext>) or allows a nested closing tag to break out of
// rawtext mode (<xmp>, <noembed>, <noframes>). Neither SVG nor MathML defines
// them, so renaming case-insensitively in any namespace neutralizes breakout.
const REPARSE_RAWTEXT_ELEMENTS: ReadonlySet<string> = new Set([
  'noembed',
  'noframes',
  'plaintext',
  'xmp',
]);

/** Whether reparsing this element's markup would move it or break out of rawtext/RCDATA. */
export function breaksOnReparse(element: Element): boolean {
  const name = ofElement(element, 'localName');
  const lower = name.toLowerCase();
  if (REPARSE_RAWTEXT_ELEMENTS.has(lower)) return true;
  const ns = ofElement(element, 'namespaceURI');
  const isHTML = ns === HTML_NS;
  if (lower === 'textarea') return !isHTML || name !== 'textarea';
  if (lower === 'style' || lower === 'title')
    return (
      !(isHTML && name === lower) &&
      !(ns === SVG_NS && name === lower && isForeignSvgContent(element))
    );
  if (!isHTML) return false;
  switch (name) {
    case 'a':
    case 'button':
    case 'form':
      return ancestorInScope(element, new Set([name]), DEFAULT_SCOPE) !== null;
    case 'li':
    case 'dd':
    case 'dt':
      return closesOpenListItem(element);
    case 'p':
      // The <p> is renamed rather than its block descendants, so one change
      // keeps the whole paragraph together.
      return (
        element instanceof HTMLParagraphElement &&
        Array.from(element.querySelectorAll(P_CLOSERS)).some(
          (descendant) =>
            ancestorInScope(descendant, new Set(['p']), BUTTON_SCOPE) ===
            element,
        )
      );
    default: {
      const parent = ofNode(element, 'parentElement');
      return (
        HEADINGS.has(name) &&
        parent !== null &&
        ofElement(parent, 'namespaceURI') === HTML_NS &&
        HEADINGS.has(ofElement(parent, 'localName'))
      );
    }
  }
}
