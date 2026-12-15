// Builds the SVG image markup of a page snapshot: the snapshot's HTML made
// well-formed XML and rewritten so an SVG image renders it as the live page
// did. `renderer.ts` rasterizes exactly this markup and reads back whether it
// drew; the action-accuracy eval hit-tests the same markup. Uses DOMParser and
// XMLSerializer, no extension APIs; the text rewrites are pure.
import {
  attributeOf,
  createDocumentElement,
  ofDocument,
  ofElement,
  ofNode,
  queryAll,
} from './element-members.ts';
import {
  type RenderRequest,
  type SnapshotNames,
  type SnapshotRoot,
  snapshotNames,
} from './messages.ts';

const XML_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*(?::[A-Za-z_][A-Za-z0-9_.-]*)?$/u;
const UNPREFIXED_XML_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/u;

// HTML parses element names an XML document rejects (csi:vars); such an
// element is renamed to one that keeps its descendants and attributes.
export function isXmlElementName(localName: string): boolean {
  return UNPREFIXED_XML_NAME.test(localName);
}

export function xmlElementName(
  localName: string,
  names: SnapshotNames,
): string {
  return names.renamed(localName.replace(/[^A-Za-z0-9_.-]/gu, '-'));
}

// Attributes an XML image keeps: well-formed names whose prefix, if any, is
// bound to a namespace, and no namespace declarations. Lazy loading never
// completes in an image, and `sizes` only chooses among srcset candidates,
// which the rasterizer empties.
export function keepsAttribute(
  name: string,
  namespaceURI: string | null,
): boolean {
  return (
    XML_NAME.test(name) &&
    (namespaceURI !== null || !name.includes(':')) &&
    !/^on/iu.test(name) &&
    !name.startsWith('xmlns') &&
    name !== 'loading' &&
    name !== 'sizes'
  );
}

function isXmlCharacter(code: number): boolean {
  if (code < 0x20) return code === 0x09 || code === 0x0a || code === 0x0d;
  return code !== 0xfffe && code !== 0xffff;
}

// Removes the characters XML 1.0 forbids, including unpaired surrogates, which
// HTML text and attribute values may contain.
export function stripInvalidXmlCharacters(text: string): string {
  let kept = '';
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    const isHigh = code >= 0xd800 && code <= 0xdbff;
    const next = text.charCodeAt(index + 1);
    if (isHigh && next >= 0xdc00 && next <= 0xdfff) {
      index += 1;
      continue;
    }
    const isLow = code >= 0xdc00 && code <= 0xdfff;
    if (isXmlCharacter(code) && !isHigh && !isLow) continue;
    kept += text.slice(start, index);
    start = index + 1;
  }
  return start === 0 ? text : kept + text.slice(start);
}

// Selectors an image answers differently from the live page: custom elements
// are never defined there, so the snapshot marks the ones undefined live;
// nothing has focus there, so the snapshot marks the live focus states; the
// root is the <svg>, so `:root` rules reach the snapshot's <html> through an
// attribute, which has the same specificity; links are inert, so :link and
// :any-link match [href]. The attributes are this snapshot's own names: a page
// rule reaches one only through the pseudo-class it stands for.
export function rewriteSelectors(css: string, names: SnapshotNames): string {
  return css
    .replace(/:not\(\s*:defined\s*\)/gu, `[${names.undefined}]`)
    .replace(/:defined(?![\w-])/gu, `:not([${names.undefined}])`)
    .replace(/:focus-visible(?![\w-])/gu, `[${names.focusVisible}]`)
    .replace(/:focus-within(?![\w-])/gu, `[${names.focusWithin}]`)
    .replace(/:focus(?![\w-])/gu, `[${names.focus}]`)
    .replace(/:placeholder-shown(?![\w-])/gu, `[${names.placeholderShown}]`)
    .replace(/:valid(?![\w-])/gu, `[${names.valid}]`)
    .replace(/:invalid(?![\w-])/gu, `[${names.invalid}]`)
    .replace(/:root(?![\w-])/gu, `[${names.root}]`)
    .replace(/:any-link(?![\w-])/gu, '[href]')
    .replace(/:link(?![\w-])/gu, '[href]');
}

const MEDIA_FEATURE =
  /\(\s*(hover|any-hover|pointer|any-pointer|scripting|color|monochrome|color-gamut)\s*(?::\s*([a-z0-9-]+)\s*)?\)/giu;

// SVG images answer hover, pointer, scripting and color media features as a
// bare device would; each feature the live page answered becomes a condition
// that is always true or always false. A (color: N) bit depth is left alone.
export function rewriteMediaFeatures(
  text: string,
  media: Readonly<Record<string, boolean>>,
): string {
  return text.replace(
    MEDIA_FEATURE,
    (match: string, feature: string, value: string | undefined) => {
      if (value !== undefined && feature.toLowerCase() === 'color')
        return match;
      const key = (
        value === undefined ? feature : `${feature}:${value}`
      ).toLowerCase();
      if (!Object.hasOwn(media, key)) return match;
      return media[key] === true ? '(min-width: 0px)' : '(max-width: 0.001px)';
    },
  );
}

export function rewriteStyleSheet(
  css: string,
  media: Readonly<Record<string, boolean>>,
  names: SnapshotNames,
): string {
  const rewritten = rewriteSelectors(css, names);
  return /@media|@import|@custom-media/iu.test(rewritten)
    ? rewriteMediaFeatures(rewritten, media)
    : rewritten;
}

// The first-declared cascade layer: its !important declarations outrank every
// unlayered !important rule of the page, whatever its specificity. An image
// document's first style pass sees a different viewport, so transitions would
// start from that state, and animations restart from their first frame; values
// the live page shows through an animation are already pinned inline by the
// snapshot. Scrollbars are never drawn; the snapshot turns each live gutter
// into padding. The browser's own focus ring is a user-agent `:focus-visible`
// rule, which no rewrite reaches; as a normal declaration of the first layer it
// yields to every page rule, as the user-agent rule does. Links in an image are
// inert, so the user-agent link color and underline (an :any-link rule of the
// HTML style sheet, which applies only to HTML elements: an SVG <a> keeps its
// color) are restored the same way, for an unvisited link; -webkit-link is the
// document's link color, which a legacy <body link> sets. The layer's name is
// the snapshot's own, so no page sheet can add rules to it or reorder it.
export function overrideStyles(names: SnapshotNames): string {
  return (
    '@namespace html url(http://www.w3.org/1999/xhtml);' +
    `@layer ${names.layer}{` +
    '*,*::before,*::after,*::marker,*::placeholder,*::backdrop{transition:none !important;animation:none !important}' +
    '*{scrollbar-width:none !important;scroll-snap-type:none !important;scroll-padding:0 !important;scroll-behavior:auto !important}' +
    '*,*::before,*::after{scroll-initial-target:none !important;scroll-snap-align:none !important}' +
    `[${names.intrinsicWidth}]{contain-intrinsic-width:attr(${names.intrinsicWidth} px) !important}` +
    `[${names.intrinsicHeight}]{contain-intrinsic-height:attr(${names.intrinsicHeight} px) !important}` +
    `[${names.focusVisible}]{outline:auto 1px -webkit-focus-ring-color}` +
    ':where(html|a[href]){color:-webkit-link;text-decoration:underline}}'
  );
}

// An XML image cannot be in quirks mode; Chrome's quirks style sheet is added
// for a quirks document (its layout quirks cannot be).
const QUIRKS_STYLES =
  'img[align="left" i]{margin-right:3px}img[align="right" i]{margin-left:3px}' +
  'table{white-space:normal;line-height:normal;font-weight:normal;font-size:medium;font-variant:normal;font-style:normal;text-align:start}' +
  'input:not([type=image i]),textarea{box-sizing:border-box}form{margin-block-end:1em}';

function escapeAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

// Wraps the serialized <html> in the image's <svg> and <foreignObject>. They
// are ancestors the live page does not have, so they carry the document's
// language and direction for :lang()/:dir() and [lang]/[dir] selectors, and
// pin every style that could otherwise change the page's geometry: the image
// is the window's inner size, the document lays out in the layout viewport at
// its live offset, and `rem` resolves against the live root font size.
export function svgMarkup(
  xhtml: string,
  scope: { readonly lang: string; readonly dir: string },
  root: SnapshotRoot,
): string {
  const lang = escapeAttribute(scope.lang);
  const attributes =
    (lang === '' ? '' : ` lang="${lang}" xml:lang="${lang}"`) +
    (scope.dir === '' ? '' : ` dir="${escapeAttribute(scope.dir)}"`);
  const width = String(root.innerWidth);
  const height = String(root.innerHeight);
  const svgStyle =
    `font-size:${root.rootFontSize};width:${width}px !important;height:${height}px !important;` +
    'display:block !important;position:static !important;margin:0 !important;padding:0 !important;' +
    'transform:none !important;opacity:1 !important;visibility:visible !important;overflow:hidden !important;' +
    'filter:none !important;clip-path:none !important;fill:initial !important;pointer-events:auto !important';
  const objectStyle =
    // foreignObject compensates this zoom in its SVG transform: text uses the
    // source's physical font metrics while geometry stays in CSS pixels.
    `zoom:${String(root.pixelRatio)} !important;` +
    'display:inline !important;visibility:visible !important;opacity:1 !important;' +
    'transform:none !important;overflow:hidden !important';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg"${attributes} style="${escapeAttribute(svgStyle)}" width="${width}" height="${height}">` +
    `<foreignObject${attributes} x="${String(root.offsetX)}" y="0" width="${String(root.layoutWidth)}" height="${String(root.layoutHeight)}" style="${objectStyle}">` +
    `${xhtml}</foreignObject></svg>`
  );
}

const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';
const TRANSPARENT_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
// Frame owner attributes an <img> must not keep: its source is the frame's
// image, and its size comes from the owner's inline computed style.
const DROPPED_FRAME_ATTRIBUTES = new Set(['src', 'srcdoc', 'width', 'height']);

function sanitizeAttributes(element: Element): void {
  for (const attribute of Array.from(ofElement(element, 'attributes'))) {
    if (!keepsAttribute(attribute.name, attribute.namespaceURI)) {
      Element.prototype.removeAttributeNode.call(element, attribute);
      continue;
    }
    if (attribute.name === 'srcset') {
      attribute.value = '';
      continue;
    }
    const value = stripInvalidXmlCharacters(attribute.value);
    if (value !== attribute.value) attribute.value = value;
  }
}

// The twin of an element whose name XML rejects, in the same namespace: an
// SVG or MathML element stays one its namespace does not know, as it is live.
function renamed(
  doc: Document,
  element: Element,
  names: SnapshotNames,
): Element {
  const twin = Document.prototype.createElementNS.call(
    doc,
    ofElement(element, 'namespaceURI'),
    xmlElementName(ofElement(element, 'localName'), names),
  );
  for (const attribute of Array.from(ofElement(element, 'attributes')))
    if (keepsAttribute(attribute.name, attribute.namespaceURI))
      Element.prototype.setAttributeNS.call(
        twin,
        attribute.namespaceURI,
        attribute.name,
        attribute.value,
      );
  const firstChild = (): ChildNode | null => ofNode(element, 'firstChild');
  for (let child = firstChild(); child; child = firstChild())
    Element.prototype.append.call(twin, child);
  return twin;
}

const DROPPED_RASTER_ELEMENTS: ReadonlySet<string> = new Set([
  'base',
  'embed',
  'object',
  'script',
  'template',
]);

// Makes the parsed snapshot serializable as well-formed XML. A snapshot's
// <form> exposes its named controls as properties, as the live one does, so
// members are read through their interface prototypes (element-members.ts).
function sanitize(doc: Document, names: SnapshotNames): void {
  for (const element of Array.from(queryAll(doc, '*'))) {
    if (isXmlElementName(ofElement(element, 'localName'))) continue;
    Element.prototype.replaceWith.call(element, renamed(doc, element, names));
  }
  for (const element of Array.from(queryAll(doc, '*'))) {
    if (!ofNode(element, 'isConnected')) continue;
    const name = ofElement(element, 'localName').toLowerCase();
    const parent = ofNode(element, 'parentElement');
    const parentName =
      parent === null ? '' : ofElement(parent, 'localName').toLowerCase();
    if (
      DROPPED_RASTER_ELEMENTS.has(name) ||
      parentName === 'style' ||
      (name === 'source' && parentName === 'picture')
    ) {
      Element.prototype.remove.call(element);
      continue;
    }
    sanitizeAttributes(element);
  }
  const walker = Document.prototype.createTreeWalker.call(
    doc,
    doc,
    NodeFilter.SHOW_TEXT | NodeFilter.SHOW_COMMENT,
  );
  const comments: Comment[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node instanceof Comment) comments.push(node);
    else if (node instanceof Text) {
      const data = stripInvalidXmlCharacters(node.data);
      if (data !== node.data) node.data = data;
    }
  }
  for (const comment of comments) comment.remove();
}

function prependStyle(doc: Document, css: string): void {
  const style = createDocumentElement(doc, 'style');
  style.textContent = css;
  ofDocument(doc, 'head').prepend(style);
}

// Marker rules join the existing override sheet. An extra body child would
// change structural selectors such as body > main:last-child.
function scrollMarkerRules(doc: Document, names: SnapshotNames): string {
  let rules = '';
  let index = 0;
  for (const element of queryAll(doc, `[${names.scrollTarget}]`)) {
    const value: unknown = JSON.parse(
      attributeOf(element, names.scrollTarget) ?? 'null',
    );
    if (
      typeof value !== 'object' ||
      value === null ||
      !('pseudo' in value) ||
      (value.pseudo !== '::before' && value.pseudo !== '::after') ||
      !('position' in value) ||
      (value.position !== 'absolute' && value.position !== 'relative') ||
      !('x' in value) ||
      typeof value.x !== 'number' ||
      !Number.isFinite(value.x) ||
      !('y' in value) ||
      typeof value.y !== 'number' ||
      !Number.isFinite(value.y)
    )
      throw new Error('Invalid snapshot scroll target');
    const key = String(index++);
    Element.prototype.setAttribute.call(element, names.scrollTarget, key);
    rules += `[${names.scrollTarget}="${key}"]{scroll-snap-type:both mandatory !important;scroll-padding:0 !important;scroll-behavior:auto !important;}`;
    rules += `[${names.scrollTarget}="${key}"]${value.pseudo}{all:initial !important;content:"" !important;position:${value.position} !important;display:block !important;float:left !important;width:1px !important;height:1px !important;margin:0 -1px -1px 0 !important;left:${String(value.x)}px !important;top:${String(value.y)}px !important;opacity:0 !important;pointer-events:none !important;scroll-initial-target:nearest !important;scroll-snap-align:center !important;}`;
  }
  return `@layer ${names.layer}{${rules}}`;
}

function rewriteDocument(
  doc: Document,
  root: SnapshotRoot,
  names: SnapshotNames,
): void {
  const html = ofDocument(doc, 'documentElement');
  Element.prototype.setAttribute.call(html, names.root, '');
  // Line breaking and hyphenation follow the language; XML reads xml:lang.
  for (const element of [html, ...queryAll(doc, '[lang]')]) {
    const lang = attributeOf(element, 'lang');
    if (lang !== null && lang !== '')
      Element.prototype.setAttributeNS.call(
        element,
        XML_NAMESPACE,
        'xml:lang',
        lang,
      );
  }
  for (const style of queryAll(doc, 'style')) {
    const css = ofNode(style, 'textContent') ?? '';
    const rewritten = rewriteStyleSheet(css, root.media, names);
    if (rewritten !== css)
      Reflect.set(Node.prototype, 'textContent', rewritten, style);
    const media = attributeOf(style, 'media');
    if (media !== null)
      Element.prototype.setAttribute.call(
        style,
        'media',
        rewriteMediaFeatures(media, root.media),
      );
  }
  if (root.quirks) prependStyle(doc, QUIRKS_STYLES);
  prependStyle(doc, overrideStyles(names) + scrollMarkerRules(doc, names));
}

// An SVG image creates no embedded documents, and an <iframe> without one gets
// no box at all, so every frame owner (the snapshot writes each as an empty
// <iframe>) becomes an <img>, keeping its attributes and live computed style so
// layout is unchanged. A pictured owner shows its frame's own rasterized image;
// any other stays a transparent box of its live size: one not pictured (out of
// view) still takes its space, and one whose image is unavailable stays
// transparent under the overlay that labels it.
function replaceFrames(
  doc: Document,
  frames: RenderRequest['frames'],
  names: SnapshotNames,
): void {
  const images = new Map(frames.map((frame) => [frame.elementId, frame.png]));
  for (const owner of Array.from(queryAll(doc, 'iframe'))) {
    const elementId = attributeOf(owner, names.frame);
    const png = elementId === null ? undefined : images.get(Number(elementId));
    const image = createDocumentElement(doc, 'img');
    for (const attribute of Array.from(ofElement(owner, 'attributes')))
      if (!DROPPED_FRAME_ATTRIBUTES.has(attribute.name))
        image.setAttributeNS(
          attribute.namespaceURI,
          attribute.name,
          attribute.value,
        );
    image.setAttribute(
      'src',
      png === undefined ? TRANSPARENT_PIXEL : `data:image/png;base64,${png}`,
    );
    Element.prototype.replaceWith.call(owner, image);
  }
}

export function buildSnapshotSvg(
  request: Pick<RenderRequest, 'snapshot' | 'frames'>,
): string {
  const { root } = request.snapshot;
  const names = snapshotNames(request.snapshot.token);
  const doc = new DOMParser().parseFromString(
    request.snapshot.html,
    'text/html',
  );
  sanitize(doc, names);
  rewriteDocument(doc, root, names);
  replaceFrames(doc, request.frames, names);
  const html = ofDocument(doc, 'documentElement');
  // HTML parsing folds elements after `</body>` back into `<body>`; restore
  // the inert overlay host placeholder as a direct sibling of `<body>` before
  // XML serialization so `html > body:last-child` matches live geometry.
  for (const placeholder of Array.from(
    queryAll(doc, `[${names.overlayPlaceholder}]`),
  )) {
    Element.prototype.removeAttribute.call(
      placeholder,
      names.overlayPlaceholder,
    );
    Element.prototype.append.call(html, placeholder);
  }
  const xhtml = new XMLSerializer().serializeToString(html);
  return svgMarkup(
    xhtml,
    {
      lang: attributeOf(html, 'lang') ?? '',
      dir: attributeOf(html, 'dir') ?? '',
    },
    root,
  );
}

const ALPHA_MASK =
  new Uint32Array(new Uint8Array([0, 0, 0, 0xff]).buffer)[0] ?? 0xff000000;

/**
 * Whether RGBA pixel data (as ImageData holds it) has any pixel with nonzero
 * alpha: drawn on a transparent canvas, the snapshot image drew something.
 */
export function paintedAnyPixel(data: Uint8ClampedArray): boolean {
  if (data.byteOffset % 4 === 0 && data.byteLength % 4 === 0) {
    const words = new Uint32Array(
      data.buffer,
      data.byteOffset,
      data.byteLength >>> 2,
    );
    const mask = ALPHA_MASK;
    let index = 0;
    while (index < words.length) {
      const word = words[index];
      if (word !== undefined && (word & mask) !== 0) return true;
      index += 1;
    }
    return false;
  }
  for (let alpha = 3; alpha < data.length; alpha += 4)
    if (data[alpha] !== 0) return true;
  return false;
}
