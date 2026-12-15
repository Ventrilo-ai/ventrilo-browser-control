// The document walk: live DOM to script-free markup that an SVG foreignObject
// image renders like the live viewport. Resources and style sheets the page
// cannot read synchronously are written as tokens; the entry fetches them and
// substitutes data: URLs and sheet text.

import {
  attributeOf,
  boundsOf,
  hasAttribute,
  matchesSelector,
  ofDocument,
  ofElement,
  ofHTMLElement,
  ofNode,
} from '../element-members.ts';
import { isSensitiveField } from '../fields.ts';
import { snapshotNames } from '../messages.ts';
import {
  LOST_DECLARATION,
  absoluteURL,
  faceKey,
  familyName,
  importedCSS,
  keptImageSets,
  replaceImports,
  rewriteCSSURLs,
  splitImports,
  styleText,
  usableFontSources,
} from './css.ts';
import {
  type FocusState,
  type StickyOffsets,
  type ScrollMarkers,
  type ViewportUses,
  bodyStyle,
  boxParent,
  contentBox,
  generatesBox,
  imageOnlyLine,
  inViewport,
  isDefined,
  isModal,
  isPopoverOpen,
  isUnreferencedSvgContainerDescendant,
  placement,
  measureCachedScrollMarker,
  px,
  rememberedIntrinsicSize,
  rootStyle,
  emulatedScrollOffset,
  shadowRootOf,
  svgImageOutsideViewport,
} from './layout.ts';
import {
  DROPPED_ELEMENTS,
  FRAME_ELEMENTS,
  HEADINGS,
  HEAD_ELEMENTS,
  HEAD_PRELUDE,
  HTML_NS,
  RENAMED_ROLES,
  VOID_ELEMENTS,
  breaksOnReparse,
  doctypeMarkup,
  dropsMetadata,
  droppedAttribute,
  escapeAttribute,
  escapeText,
  exactPixels,
  isLiveOverlayHost,
  limitedQuirksDoctype,
  linkHref,
  placeholderImage,
  snapshotTokens,
  withoutStyle,
  type CanvasPaint,
  type SnapshotElementPlan,
  type SnapshotOrdinaryElementPlan,
} from './markup.ts';
import { type LazyImageSource, sourceSignature } from './media.ts';
import { inlineDataURL, type Size } from './resource-rules.ts';

// Attributes of an embedded-document owner that would load or configure its
// content; the snapshot writes the owner as an empty box.
const FRAME_CONTENT_ATTRIBUTES: ReadonlySet<string> = new Set([
  'allow',
  'archive',
  'classid',
  'codebase',
  'data',
  'src',
  'srcdoc',
  'type',
]);
// Nested @import rules followed through the CSSOM.
const MAX_IMPORT_DEPTH = 8;
// Media elements whose <source> and <track> children would load media; the
// snapshot keeps neither (an <img> carries the source its <picture> chose).
const MEDIA_PARENTS: ReadonlySet<string> = new Set([
  'audio',
  'picture',
  'video',
]);
const GENERATED_PSEUDO_ELEMENTS = ['::before', '::after'] as const;

export interface SnapshotResource {
  // Absolute URL, without fragment unless it is a data: URL.
  readonly url: string;
  // The largest device-pixel box an <img> shows it in.
  display: Size | null;
  // Some use other than a laid-out <img> (CSS, a poster, a canvas), whose
  // intrinsic size can position it, so it is never resized.
  fixedSize: boolean;
  natural: Size | null;
  // Whether an <img> in the viewport shows it.
  image: boolean;
}

// An <img> in the viewport showing a resource: the device-pixel box it is
// drawn in, and its natural size when known.
interface ImageUse {
  readonly display: Size;
  readonly natural: Size | null;
}

export interface PendingSheet {
  readonly href: string;
  // How an @import applied it; null for a <link>.
  readonly imported: { readonly layer: string | null } | null;
  readonly media: string;
}

interface LoadedFonts {
  // Families with at least one face loaded.
  readonly families: Set<string>;
  // Every face the document knows, and the subset that loaded, by faceKey.
  readonly known: Set<string>;
  readonly loaded: Set<string>;
}

export interface WriterInput {
  readonly doc: Document;
  readonly elements: ReadonlyMap<Element, SnapshotElementPlan>;
  // Random per snapshot, so a page can neither imitate a resource or sheet
  // token nor select or forge the snapshot's own names.
  readonly token: string;
  readonly uses: ViewportUses;
  // Whether the document's record lists a request for this absolute URL,
  // whether it lists every request, so that absence says there was none, and
  // whether it shows the document's policy to have refused the URL.
  readonly requested: (url: string) => boolean;
  readonly listsRequests: () => boolean;
  readonly refused: (url: string) => boolean;
  readonly sticky: StickyOffsets;
  // Readable video frames, as data: URLs.
  readonly videoFrames: ReadonlyMap<HTMLVideoElement, string>;
  // Sources of a hidden document's lazy images in view that Chrome has not
  // loaded (see lazyImageSources).
  readonly lazyImages: ReadonlyMap<HTMLImageElement, LazyImageSource>;
  // Animated values pinned at the snapshot's instant.
  readonly pinned: ReadonlyMap<Element, string>;
  // Pictured frame owners by element ID.
  readonly frames: ReadonlyMap<Element, number>;
  // Live focus states, written as the focus names.
  readonly focus: ReadonlyMap<Element, FocusState>;
  // Captured element IDs, written as the node name.
  readonly annotations: ReadonlyMap<Element, number>;
  readonly mediumRoot: boolean;
}

export interface SnapshotWriter {
  // Resources by token index.
  readonly resources: readonly SnapshotResource[];
  // The family each @font-face source URL belongs to.
  readonly fontFamilies: ReadonlyMap<string, string>;
  // Families with a loaded face in the live document.
  readonly loadedFamilies: ReadonlySet<string>;
  readonly pendingSheets: readonly PendingSheet[];
  // Absolute sources of <img>s in the viewport that the live page had not
  // decoded; the snapshot draws them empty. Filled by writeDocument.
  readonly undecodedImages: ReadonlySet<string>;
  // Global patterns whose first group is the resource or sheet index.
  readonly resourcePattern: RegExp;
  readonly sheetPattern: RegExp;
  readonly writeDocument: () => string;
  // A fetched sheet's markup, in place of its token.
  readonly placeSheet: (sheet: PendingSheet, text: string) => string;
}

export function createSnapshotWriter(input: WriterInput): SnapshotWriter {
  const { doc } = input;
  const markers: ScrollMarkers = {
    cache: new Map(),
    inlineConflicts: new Map(),
    clearanceConflicts: new Map(),
    pinned: input.pinned,
    elements: input.elements,
  };
  const tokens = snapshotTokens(input.token);
  const names = snapshotNames(input.token);
  const resources: SnapshotResource[] = [];
  const resourceIndexes = new Map<string, number>();
  const fontFamilies = new Map<string, string>();
  const pendingSheets: PendingSheet[] = [];
  const undecodedImages = new Set<string>();
  const fonts = loadedFonts(doc);
  // Rules the writer adds after the page's sheets: generated content and
  // chosen-file buttons, each keyed by its attribute's value.
  const generatedRules: string[] = [];
  let hasFieldPlaceholder = false;
  const doctypeNode = ofDocument(doc, 'doctype');
  const limitedQuirks = limitedQuirksDoctype(
    ofDocument(doc, 'compatMode'),
    doctypeNode?.publicId ?? '',
    doctypeNode?.systemId ?? '',
  );

  function resourceKey(url: URL): string {
    // An unescaped # inside a data: URL (SVG markup) is content, not a fragment.
    if (url.protocol !== 'data:') url.hash = '';
    return url.href;
  }

  /**
   * A token for an inlined copy of the resource, a short data: URL as is, or
   * null to drop the reference. `image` describes an <img> in view showing it.
   */
  function resourceReference(
    raw: string,
    base: string,
    image: ImageUse | null,
  ): string | null {
    const url = absoluteURL(raw, base);
    if (url === null) return null;
    const inline = inlineDataURL(url);
    if (inline !== null) return inline;
    if (!['blob:', 'data:', 'http:', 'https:'].includes(url.protocol))
      return null;
    const key = resourceKey(url);
    let index = resourceIndexes.get(key);
    if (index === undefined) {
      index = resources.length;
      resources.push({
        url: key,
        display: null,
        fixedSize: false,
        natural: null,
        image: false,
      });
      resourceIndexes.set(key, index);
    }
    const resource = resources[index];
    if (resource !== undefined) noteUse(resource, image);
    return tokens.resource(index);
  }

  function noteUse(resource: SnapshotResource, image: ImageUse | null): void {
    if (image === null) {
      resource.fixedSize = true;
      return;
    }
    const known = resource.display;
    resource.display = {
      width: Math.max(known?.width ?? 0, image.display.width),
      height: Math.max(known?.height ?? 0, image.display.height),
    };
    resource.natural ??= image.natural;
    resource.image = true;
  }

  /**
   * CSS with each url() pointing at its inlined copy. Outside @font-face, a URL
   * no element in view paints with is not fetched: the image shows only the
   * viewport. Font faces load wherever they are declared.
   */
  function rewriteCSS(authored: string, base: string): string {
    // An image-set() keeps the candidate the page loads.
    const cssText = keptImageSets(
      authored,
      // Only a listed request says what the page chose: a candidate that
      // needs none (data:, blob:) is kept when it is the one Chrome chooses.
      (raw) => {
        const url = absoluteURL(raw, base);
        return url !== null && input.requested(resourceKey(url));
      },
      window.devicePixelRatio > 0 ? window.devicePixelRatio : 1,
    );
    return rewriteCSSURLs(cssText, (raw, _offset, fontFace) => {
      const face = fontFace();
      const url = absoluteURL(raw, base);
      const key = url === null ? '' : resourceKey(url);
      if (face?.family != null && url !== null)
        fontFamilies.set(key, face.family);
      if (
        face === null &&
        !key.startsWith('data:') &&
        !input.uses.urls.has(key)
      )
        return 'data:,';
      return resourceReference(raw, base, null) ?? 'data:,';
    });
  }

  // Standard CSS properties are common to every computed declaration in
  // this document. Only the custom properties vary across shadow trees.
  let standardProperties: string[] | undefined;
  function computedStyleText(
    element: Element,
    pseudoElement: string | null = null,
  ): string {
    const style = getComputedStyle(element, pseudoElement);
    let text = '';
    standardProperties ??= Array.from(style).filter(
      (property) => !property.startsWith('--'),
    );
    for (const property of standardProperties) {
      text += `${property}:${style.getPropertyValue(property)};`;
    }
    return rewriteCSS(text, ofNode(element, 'baseURI'));
  }

  /**
   * The face's text, or "" when it never loaded and so drew nothing. `listed`
   * says whether Chrome lists the requests made for the face's sheet: it lists
   * none for a sheet whose text had to be fetched (one loaded from another
   * origin without CORS). Then, and in a document whose record is absent or
   * full, nothing is known of which source the page loaded.
   */
  function fontFaceText(
    rule: CSSFontFaceRule,
    base: string,
    listed: boolean,
  ): string {
    const style = rule.style;
    const family = style.getPropertyValue('font-family');
    const key = faceKey(
      family,
      style.getPropertyValue('font-style'),
      style.getPropertyValue('font-weight'),
      style.getPropertyValue('unicode-range'),
    );
    // A face whose descriptors serialize differently falls back to its family.
    const loaded = fonts.known.has(key)
      ? fonts.loaded.has(key)
      : fonts.families.has(familyName(family));
    if (!loaded) return '';
    const sources = style.getPropertyValue('src');
    const kept = usableFontSources(
      sources,
      (raw) => {
        if (!listed || !input.listsRequests()) return true;
        const url = absoluteURL(raw, base);
        // A source that needs no request (data:, blob:) is never listed.
        return (
          url !== null &&
          (!/^https?:$/u.test(url.protocol) ||
            input.requested(resourceKey(url)))
        );
      },
      (raw) => {
        const url = absoluteURL(raw, base);
        return url !== null && input.refused(resourceKey(url));
      },
    );
    return kept === sources
      ? rule.cssText
      : rule.cssText.replace(sources, () => kept);
  }

  function sheetToken(sheet: PendingSheet): string {
    pendingSheets.push(sheet);
    return tokens.sheet(pendingSheets.length - 1);
  }

  function ruleText(
    rule: CSSRule,
    base: string,
    listed: boolean,
    depth: number,
  ): string {
    if (rule instanceof CSSImportRule) {
      const importBase = absoluteURL(rule.href, base)?.href ?? base;
      const inner =
        rule.styleSheet !== null && depth < MAX_IMPORT_DEPTH
          ? sheetText(rule.styleSheet, importBase, listed, depth + 1)
          : null;
      // Often a cross-origin @import such as Google Fonts: fetched later.
      if (inner === null)
        return sheetToken({
          href: importBase,
          imported: { layer: rule.layerName },
          media: rule.media.mediaText,
        });
      return importedCSS(inner, rule.media.mediaText, rule.layerName);
    }
    if (rule instanceof CSSFontFaceRule)
      return rewriteCSS(fontFaceText(rule, base, listed), base);
    return rewriteCSS(rule.cssText, base);
  }

  /** The sheet's rules as text, or null when the CSSOM refuses access. */
  function sheetText(
    sheet: CSSStyleSheet,
    base: string,
    listed: boolean,
    depth = 0,
  ): string | null {
    let rules: CSSRule[];
    try {
      rules = Array.from(sheet.cssRules);
    } catch {
      // A cross-origin sheet's rules are unreadable; its text is fetched.
      return null;
    }
    const sheetBase = sheet.href ?? base;
    // @namespace must precede everything but @import; inlined imports become
    // blocks.
    const namespaces = rules.filter((rule) => rule instanceof CSSNamespaceRule);
    const others = rules.filter((rule) => !(rule instanceof CSSNamespaceRule));
    return [...namespaces, ...others]
      .map((rule) => ruleText(rule, sheetBase, listed, depth))
      .filter(Boolean)
      .join('\n');
  }

  /**
   * A sheet's source text, used when its CSSOM lost declarations. Each @import
   * becomes a fetched sheet; left in place it would load nothing.
   */
  function sourceSheetCSS(text: string, base: string): string {
    return rewriteCSS(
      replaceImports(text, base, (statement) =>
        sheetToken({
          href: statement.href,
          imported: { layer: statement.layer },
          media: statement.media,
        }),
      ),
      base,
    );
  }

  /**
   * A fetched sheet's text, parsed into a constructed sheet so it passes the
   * same rule handling as a readable one (unloaded faces dropped, url()s
   * inlined). A constructed sheet ignores @import, so imports become fetched
   * sheets first.
   */
  function fetchedSheetCSS(text: string, href: string): string {
    const { imports, rest } = splitImports(text);
    const importCSS = sourceSheetCSS(imports, href);
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(rest);
    const parsed = sheetText(sheet, href, false);
    // Kept as written when parsing lost declarations, at the cost of keeping
    // every font face the sheet declares.
    return (
      importCSS +
      (parsed !== null && !LOST_DECLARATION.test(parsed)
        ? parsed
        : sourceSheetCSS(rest, href))
    );
  }

  function placeSheet(sheet: PendingSheet, text: string): string {
    const css = fetchedSheetCSS(text, sheet.href);
    if (sheet.imported === null) return styleElement(css, sheet.media);
    // Spliced into the text of the <style> that imports it.
    return styleText(importedCSS(css, sheet.media, sheet.imported.layer));
  }

  function styleElement(css: string, media: string): string {
    const mediaAttribute = media ? ` media="${escapeAttribute(media)}"` : '';
    return `<style${mediaAttribute}>${styleText(css)}</style>`;
  }

  function adoptedStyles(
    sheets: readonly CSSStyleSheet[],
    base: string,
  ): string {
    return sheets
      .map((sheet) => {
        const css = sheetText(sheet, base, true);
        return css === null ? '' : styleElement(css, sheet.media.mediaText);
      })
      .join('');
  }

  function attributeValue(
    element: Element,
    name: string,
    value: string,
  ): string | null {
    const base = ofNode(element, 'baseURI');
    if (name === 'style') return rewriteCSS(value, base);
    if (name === 'action' || name === 'formaction') return null;
    if (name === 'href' || name === 'xlink:href') {
      const tag = ofElement(element, 'localName');
      const isHTML = ofElement(element, 'namespaceURI') === HTML_NS;
      // An href on any HTML element other than <a> or <area> (custom elements
      // on nbcnews.com carry article URLs) loads nothing; it is kept as an
      // absolute URL, not fetched.
      if (tag === 'a' || isHTML) {
        const href = linkHref(value, base);
        // A link to another scheme (javascript:, tel:) is still a link live,
        // styled as one; it stays a link in the image, without its target.
        // about:blank, unlike "#", matches no page rule for placeholder or
        // in-page links, which the live link does not match either.
        const isLink = isHTML && (tag === 'a' || tag === 'area');
        return href ?? (isLink ? 'about:blank' : null);
      }
      // SVG <image href> and similar resources. Same-document references such
      // as <use href="#icon"> stay as written.
      if (value.startsWith('#')) return value;
      if (element instanceof SVGImageElement) {
        if (svgImageOutsideViewport(element, input.uses.svgReferences))
          return boxPlaceholder(element);
      } else if (
        isUnreferencedSvgContainerDescendant(element, input.uses.svgReferences)
      )
        return null;
      return resourceReference(value, base, null);
    }
    // Like an <img>, a poster or image button outside the viewport is not
    // fetched; a poster never sizes the video, whose box is pinned.
    if (name === 'poster')
      return inViewport(element) ? resourceReference(value, base, null) : null;
    if (
      name === 'src' &&
      element instanceof HTMLInputElement &&
      element.type === 'image' &&
      !inViewport(element)
    )
      return placeholderImage(element.width, element.height);
    // Images, media and frames write their own sources. Of the rest only an
    // image button loads its src; on any other element the page loads nothing
    // from it, so neither does the snapshot.
    if (name === 'src')
      return element instanceof HTMLInputElement && element.type === 'image'
        ? resourceReference(value, base, null)
        : value;
    // A background attribute is the CSS background it maps to: fetched only
    // when an element in view paints with it.
    if (name === 'background') {
      const url = absoluteURL(value, base);
      return url !== null && input.uses.urls.has(resourceKey(url))
        ? resourceReference(value, base, null)
        : 'data:,';
    }
    return value;
  }

  // An empty image of the element's drawn size, for an image not fetched.
  function boxPlaceholder(element: Element): string {
    const box = boundsOf(element);
    return placeholderImage(box.width, box.height);
  }

  function serializeAttributes(
    element: Element,
    skip: ReadonlySet<string>,
  ): string {
    let output = '';
    for (const name of Element.prototype.getAttributeNames.call(element)) {
      const lower = name.toLowerCase();
      if (droppedAttribute(lower) || skip.has(lower)) continue;
      const value = attributeValue(
        element,
        lower,
        attributeOf(element, name) ?? '',
      );
      if (value !== null) output += ` ${name}="${escapeAttribute(value)}"`;
    }
    return output;
  }

  /**
   * The generated ::before and ::after boxes of an element written with its
   * computed style, whose rules the image drops (a flattened shadow tree's
   * sheets) or no longer matches (a renamed element): a rule giving each the
   * pseudo-element's live computed style, keyed by the attribute this
   * returns. Content, counters and quotes keep their CSS meaning, and
   * url()s follow the resource rules.
   */
  function generatedContent(element: Element): string {
    const key = String(generatedRules.length);
    let rules = '';
    for (const pseudo of GENERATED_PSEUDO_ELEMENTS) {
      if (!generatesBox(getComputedStyle(element, pseudo))) continue;
      rules += `[${names.generated}="${key}"]${pseudo}{${computedStyleText(element, pseudo)}}`;
    }
    if (rules === '') return '';
    generatedRules.push(rules);
    return ` ${names.generated}="${key}"`;
  }

  /**
   * A file input with chosen files: its copy has none and would show "No file
   * chosen", so its text fill is made transparent (its color, and so any
   * currentColor border, is kept) and the capture draws the live label over it
   * (a file-label capture item). The button, which inherits the fill, keeps
   * its live fill through a rule keyed by the attribute this returns.
   */
  function fileInputState(element: Element): {
    readonly attribute: string;
    readonly style: string;
  } | null {
    if (
      !(element instanceof HTMLInputElement) ||
      element.type !== 'file' ||
      (element.files?.length ?? 0) === 0
    )
      return null;
    const key = String(generatedRules.length);
    const button = getComputedStyle(element, '::file-selector-button');
    generatedRules.push(
      `[${names.file}="${key}"]::file-selector-button{-webkit-text-fill-color:${button.webkitTextFillColor} !important}`,
    );
    return {
      attribute: ` ${names.file}="${key}"`,
      style: '-webkit-text-fill-color:transparent !important;',
    };
  }

  function focusAttributes(element: Element): string {
    const state = input.focus.get(element);
    if (state === undefined) return '';
    return (
      (state.focus ? ` ${names.focus}=""` : '') +
      (state.focusWithin ? ` ${names.focusWithin}=""` : '') +
      (state.focusVisible ? ` ${names.focusVisible}=""` : '')
    );
  }

  function annotation(element: Element): string {
    const elementId = input.annotations.get(element);
    return elementId === undefined
      ? ''
      : ` ${names.node}="${String(elementId)}"`;
  }

  /**
   * An embedded document's owner as an empty box with its live computed
   * style. A pictured one carries its element ID and content-box size, for the
   * rasterizer to draw the frame's own image there.
   */
  function writeFrame(element: Element): string {
    const attributes = withoutStyle(
      serializeAttributes(element, FRAME_CONTENT_ATTRIBUTES),
    );
    let markup = ` style="${escapeAttribute(`${computedStyleText(element)};${placement(element, input.sticky, markers)}`)}"`;
    const elementId = input.frames.get(element);
    if (elementId !== undefined) {
      const style = getComputedStyle(element);
      const width = Math.max(
        0,
        Math.round(
          ofElement(element, 'clientWidth') -
            px(style.paddingLeft) -
            px(style.paddingRight),
        ),
      );
      const height = Math.max(
        0,
        Math.round(
          ofElement(element, 'clientHeight') -
            px(style.paddingTop) -
            px(style.paddingBottom),
        ),
      );
      markup += ` ${names.frame}="${String(elementId)}" ${names.frameBox}="${String(width)},${String(height)}"`;
    }
    return `<iframe${attributes}${markup}${annotation(element)}></iframe>`;
  }

  function writeStyle(element: HTMLStyleElement | SVGStyleElement): string {
    const sheet = element.sheet;
    if (sheet?.disabled) return '';
    const source = element.textContent;
    let css =
      (sheet === null ? null : sheetText(sheet, element.baseURI, true)) ??
      rewriteCSS(source, element.baseURI);
    // A CSS-in-JS sheet has no source text; its rules exist only in the CSSOM.
    if (LOST_DECLARATION.test(css) && source.trim())
      css = sourceSheetCSS(source, element.baseURI);
    return styleElement(css, element.getAttribute('media') ?? '');
  }

  function writeLink(link: HTMLLinkElement): string {
    const rel = link.rel.toLowerCase().split(/\s+/u);
    const sheet = link.sheet;
    if (!rel.includes('stylesheet') || sheet === null || sheet.disabled)
      return '';
    const css = sheetText(sheet, link.href, true);
    if (css !== null && !LOST_DECLARATION.test(css))
      return styleElement(css, link.media);
    // A cross-origin sheet's rules are unreadable, and a sheet whose CSSOM lost
    // declarations needs its source; its text is fetched after the walk.
    return sheetToken({ href: link.href, imported: null, media: link.media });
  }

  /**
   * An <img>'s source and size attributes. Only an image the live page decoded
   * and draws in the viewport is fetched, or, in a hidden document, a lazy one
   * in view Chrome never reached, from the source it would choose; any other
   * keeps its intrinsic size with an empty placeholder, so layout above and
   * around the viewport is unchanged. Any other image the live page did not
   * decode (failed, blocked or still loading) is not fetched again; usually it
   * shows nothing live either, but Chrome can keep painting the previous image
   * after a source change, so one in the viewport is reported in
   * `undecodedImages`.
   */
  function imageAttributes(image: HTMLImageElement): string {
    const box = image.getBoundingClientRect();
    const ratio = window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
    const selected = image.currentSrc || (image.getAttribute('src') ?? '');
    // An image with no box (display: none, a hidden responsive variant: 81 of
    // theverge.com's) draws nothing, wherever its zero rectangle sits.
    const drawn = box.width > 0 && box.height > 0;
    const decoded = image.complete && image.naturalWidth > 0;
    const natural =
      image.naturalWidth > 0 && image.naturalHeight > 0
        ? { width: image.naturalWidth, height: image.naturalHeight }
        : null;
    const inView = drawn && inViewport(image);
    // A probe's source is used only while the image is still undecoded and
    // its source attributes are those the probe copied: the page may have
    // loaded or replaced it since.
    const probed = inView ? input.lazyImages.get(image) : undefined;
    const lazy =
      probed !== undefined &&
      !decoded &&
      probed.signature === sourceSignature(image)
        ? probed
        : undefined;
    const shown = selected !== '' && inView;
    // A failed probe is reported by the source Chrome chose, which an image
    // with only srcset does not expose live; any other undecoded image in view
    // by its source, or else the first candidate its srcset names.
    const named =
      selected || (image.getAttribute('srcset') ?? '').trim().split(/\s+/u)[0];
    if (lazy?.failed === true) undecodedImages.add(lazy.url);
    else if (inView && !decoded && lazy === undefined && named)
      undecodedImages.add(absoluteURL(named, image.baseURI)?.href ?? named);
    const display = {
      width: Math.ceil(box.width * ratio),
      height: Math.ceil(box.height * ratio),
    };
    let reference: string | null = null;
    if (lazy !== undefined && !lazy.failed)
      reference = resourceReference(lazy.url, image.baseURI, {
        display,
        natural: lazy.natural,
      });
    else if (shown && decoded)
      reference = resourceReference(selected, image.baseURI, {
        display,
        natural,
      });
    // Style rules keyed on [srcset] (Le Figaro positions photos with them)
    // still match an empty srcset, which makes the browser use src.
    let attributes = image.hasAttribute('srcset') ? ' srcset=""' : '';
    let source: string;
    if (reference !== null) source = reference;
    else if (selected && natural !== null)
      source = placeholderImage(natural.width, natural.height);
    // Not decoded live (a lazy image never reached, a failed or blocked one):
    // an empty box of its live size, rather than alt text or a broken-image
    // icon.
    else {
      const content = contentBox(image);
      source = placeholderImage(content.width, content.height);
    }
    attributes += ` src="${escapeAttribute(source)}"`;
    // The inlined copy may be a placeholder or a smaller re-encoding, and
    // srcset is dropped, so the box the image was drawn in is pinned exactly.
    // The used width and height follow box-sizing as these attributes do, and,
    // unlike the drawn rectangle, leave out transforms, which apply again.
    if (
      !image.hasAttribute('width') &&
      !image.hasAttribute('height') &&
      drawn
    ) {
      const style = getComputedStyle(image);
      attributes += ` width="${exactPixels(px(style.width))}" height="${exactPixels(px(style.height))}"`;
    }
    return attributes;
  }

  function writeCanvas({
    canvas,
    pixels,
    style: styleSource,
  }: Extract<SnapshotElementPlan, { kind: 'canvas' }>): string {
    // Without script a canvas paints nothing, so its pixels become its
    // background; keeping the element keeps selectors that style it. Where
    // scripting is off a canvas renders as its fallback content, an inline box
    // with no size of its own, so its drawn box is pinned.
    const attributes = serializeAttributes(canvas, new Set(['style']));
    const box = getComputedStyle(canvas);
    const size =
      `display:${box.display === 'inline' ? 'inline-block' : box.display};` +
      `width:${box.width};height:${box.height};box-sizing:${box.boxSizing};`;
    let bitmap = '';
    if (pixels !== null) {
      const reference = resourceReference(pixels, ofNode(doc, 'baseURI'), null);
      if (reference === null) throw new Error('Invalid captured canvas pixels');
      // Canvas pixels paint over the element's CSS background, whose color
      // and image layers can show through transparent parts of the bitmap.
      const background = rewriteCSS(box.background, canvas.baseURI);
      bitmap =
        `background:url("${reference}") 0 0/100% 100% no-repeat content-box, ${background} !important;` +
        `background-blend-mode:normal,${box.backgroundBlendMode} !important;`;
    }
    const original =
      styleSource === 'computed'
        ? computedStyleText(canvas)
        : rewriteCSS(canvas.getAttribute('style') ?? '', canvas.baseURI);
    const style = `${original};${size}${bitmap}${placement(canvas, input.sticky, markers)}`;
    return `<canvas${attributes} style="${escapeAttribute(style)}"${annotation(canvas)}></canvas>`;
  }

  function fixedBoxStyle(element: Element): string {
    const rect = boundsOf(element);
    return (
      `position:fixed;inset:auto;margin:0;left:${String(rect.left)}px;top:${String(rect.top)}px;` +
      // The rect is the border box; without this, padding and border add to it.
      `box-sizing:border-box;width:${String(rect.width)}px;height:${String(rect.height)}px;z-index:2147483646;`
    );
  }

  /**
   * The ::backdrop a top-layer element draws over the page (Nature dims its
   * article behind a cookie dialog), as a fixed element placed just before it;
   * empty when the backdrop draws nothing.
   */
  function backdropElement(element: Element): string {
    const style = getComputedStyle(element, '::backdrop');
    const painted =
      style.backgroundColor !== 'rgba(0, 0, 0, 0)' ||
      style.backgroundImage !== 'none' ||
      style.backdropFilter !== 'none';
    if (!painted || style.display === 'none' || style.opacity === '0')
      return '';
    const declarations =
      'display:block;position:fixed;inset:0;z-index:2147483646;' +
      `background-color:${style.backgroundColor};` +
      `background-image:${style.backgroundImage};` +
      `backdrop-filter:${style.backdropFilter};opacity:${style.opacity};`;
    const css = rewriteCSS(declarations, ofNode(element, 'baseURI'));
    return `<${names.backdrop} aria-hidden="true" style="${escapeAttribute(css)}"></${names.backdrop}>`;
  }

  // Declarations that keep the element's live look and place in the image.
  function pinnedStyle(
    element: Element,
    isHTML: boolean,
    computed: CSSStyleDeclaration,
  ): string {
    let style = '';
    if (element instanceof HTMLVideoElement) {
      // Without its source a video falls back to 300 by 150; its box is
      // pinned as drawn.
      style += `width:${computed.width} !important;height:${computed.height} !important;`;
    }
    style += placement(element, input.sticky, markers, computed);
    if (
      element instanceof HTMLImageElement &&
      limitedQuirks &&
      imageOnlyLine(element)
    ) {
      if (
        computed.display === 'inline' &&
        computed.verticalAlign === 'baseline'
      )
        style += 'vertical-align:top !important;';
    }
    if (element === ofDocument(doc, 'documentElement'))
      style += rewriteCSS(
        rootStyle(doc, input.mediumRoot),
        ofNode(element, 'baseURI'),
      );
    else if (isHTML && element === ofDocument(doc, 'body'))
      style += bodyStyle(doc);
    return style;
  }

  function intrinsicSizeAttributes(
    element: Element,
    computed: CSSStyleDeclaration,
  ): string {
    const size = rememberedIntrinsicSize(element, computed);
    if (size === null) return '';
    return (
      (size.width === undefined
        ? ''
        : ` ${names.intrinsicWidth}="${String(size.width)}"`) +
      (size.height === undefined
        ? ''
        : ` ${names.intrinsicHeight}="${String(size.height)}"`)
    );
  }

  // Attributes an element type carries beyond its own: live form state, the
  // chosen image, a video's current frame. `skip` collects the attributes
  // these replace.
  function stateAttributes(
    element: Element,
    skip: Set<string>,
    sensitive: boolean,
  ): string {
    if (element instanceof HTMLImageElement) {
      skip.add('src');
      return imageAttributes(element);
    }
    if (element instanceof HTMLInputElement) {
      skip.add('value');
      skip.add('checked');
      if (sensitive)
        return element.value === '' && !element.validity.badInput
          ? ''
          : maskedInputValue(element, skip);
      if (element.type === 'checkbox' || element.type === 'radio')
        return element.checked ? ' checked' : '';
      // Chrome exposes the bad-input state but withholds the invalid draft.
      if (element.validity.badInput)
        return fieldPlaceholder(element, skip, 'Invalid input');
      if (
        element.type === 'file' ||
        element.type === 'hidden' ||
        !element.value
      )
        return '';
      return ` value="${escapeAttribute(element.value)}"`;
    }
    if (element instanceof HTMLOptionElement) {
      skip.add('selected');
      return element.selected ? ' selected' : '';
    }
    if (
      element instanceof HTMLVideoElement ||
      element instanceof HTMLAudioElement
    ) {
      skip.add('src');
      return mediaAttributes(element, skip);
    }
    return '';
  }

  function maskedInputValue(
    element: HTMLInputElement,
    skip: Set<string>,
  ): string {
    // A fixed stand-in keeps filled text controls out of :placeholder-shown.
    if (
      ['email', 'password', 'search', 'tel', 'text', 'url'].includes(
        element.type,
      )
    )
      return ' value="Filled"';
    return fieldPlaceholder(element, skip, 'Filled');
  }

  function fieldPlaceholder(
    element: HTMLInputElement,
    skip: Set<string>,
    hint: string,
  ): string {
    skip.add('placeholder');
    hasFieldPlaceholder = true;
    const label = element.placeholder.trim();
    const placeholder = label === '' ? hint : `${label} · ${hint}`;
    return ` ${names.fieldPlaceholder}="" placeholder="${escapeAttribute(placeholder)}"`;
  }

  function formStateAttributes(element: Element): string {
    if (!matchesSelector(element, 'input,textarea,select,button,fieldset,form'))
      return '';
    return (
      (matchesSelector(element, ':placeholder-shown')
        ? ` ${names.placeholderShown}=""`
        : '') +
      (matchesSelector(element, ':valid') ? ` ${names.valid}=""` : '') +
      (matchesSelector(element, ':invalid') ? ` ${names.invalid}=""` : '')
    );
  }

  function mediaAttributes(
    element: HTMLVideoElement | HTMLAudioElement,
    skip: Set<string>,
  ): string {
    if (!(element instanceof HTMLVideoElement)) return '';
    let attributes = '';
    const frame = input.videoFrames.get(element);
    const reference =
      frame === undefined
        ? null
        : resourceReference(frame, ofNode(doc, 'baseURI'), null);
    if (reference !== null) {
      skip.add('poster');
      attributes += ` poster="${escapeAttribute(reference)}"`;
    }
    // Without a source a video falls back to 300 by 150; keep its drawn box.
    const box = element.getBoundingClientRect();
    if (
      !element.hasAttribute('width') &&
      !element.hasAttribute('height') &&
      box.width &&
      box.height
    )
      attributes += ` width="${String(box.width)}" height="${String(box.height)}"`;
    return attributes;
  }

  function innerMarkup(element: Element, sensitive: boolean): string | null {
    if (element instanceof HTMLTextAreaElement) {
      if (sensitive) return element.value === '' ? '' : 'Filled';
      // The HTML parser strips the first newline after the opening tag.
      return `\n${escapeText(element.value)}`;
    }
    if (element instanceof HTMLTitleElement) return escapeText(element.text);
    if (
      element instanceof HTMLVideoElement ||
      element instanceof HTMLAudioElement
    )
      return '';
    return null;
  }

  function writeElement(element: Element): string {
    // Retain the write-time exclusion as a backstop for document metadata.
    if (dropsMetadata(element)) return '';
    // Keep an inert hidden placeholder for Ventrilo's own overlay host so
    // `buildSnapshotSvg()` can restore it as a direct sibling of `<body>` and
    // structural selectors like `html > body:last-child` match live geometry.
    if (isLiveOverlayHost(element))
      return `<div ${names.overlayPlaceholder} aria-hidden="true" style="all:initial!important;display:none!important"></div>`;
    const plan = input.elements.get(element);
    if (plan === undefined) return '';
    if (plan.kind === 'slot') return writeSlot(plan.slot, plan.children);
    if (plan.kind === 'canvas') return writeCanvas(plan);
    if (plan.kind === 'frame') return writeFrame(element);
    const name = ofElement(element, 'localName');
    const lowerName = name.toLowerCase();
    if (
      element instanceof HTMLStyleElement ||
      element instanceof SVGStyleElement
    )
      return writeStyle(element);
    if (lowerName === 'link')
      return element instanceof HTMLLinkElement ? writeLink(element) : '';
    return writeOrdinaryElement(element, plan);
  }

  function writeOrdinaryElement(
    element: Element,
    plan: SnapshotOrdinaryElementPlan,
  ): string {
    const name = ofElement(element, 'localName');
    const isHTML = ofElement(element, 'namespaceURI') === HTML_NS;
    const tag = plan.renamed ? names.renamed(name.toLowerCase()) : name;
    const skip = new Set<string>();
    const liveStyle = getComputedStyle(element);
    const sensitive = isSensitiveField(element, liveStyle);
    if (sensitive) {
      for (const name of ['value', 'aria-valuenow', 'aria-valuetext'])
        skip.add(name);
    }
    const extra = stateAttributes(element, skip, sensitive);
    let attributes =
      serializeAttributes(element, skip) +
      extra +
      scrollMarkerAttributes(element);
    let pinned = '';
    let backdrop = '';
    // Top-layer content loses its layer without script; pin it where drawn.
    if (isHTML && isPopoverOpen(element)) {
      attributes = attributes.replace(/ popover="[^"]*"/u, '');
      pinned += fixedBoxStyle(element);
      backdrop = backdropElement(element);
    } else if (isHTML && name === 'dialog' && isModal(element)) {
      pinned += fixedBoxStyle(element);
      backdrop = backdropElement(element);
    }
    const animated = input.pinned.get(element);
    if (animated !== undefined)
      pinned += rewriteCSS(animated, ofNode(element, 'baseURI'));
    // Without script nothing is defined; custom elements still undefined live
    // are marked so :defined selectors keep their live meaning.
    if (name.includes('-') && !isDefined(element))
      attributes += ` ${names.undefined}=""`;
    // Nothing has focus in an image; the live focus states are marked so focus
    // selectors keep their live meaning.
    attributes += focusAttributes(element);
    attributes += formStateAttributes(element);
    const fileInput = fileInputState(element);
    if (fileInput !== null) {
      attributes += fileInput.attribute;
      pinned += fileInput.style;
    }
    const computed =
      plan.style === 'computed' ? computedStyleText(element) : null;
    pinned += pinnedStyle(element, isHTML, liveStyle);
    attributes += intrinsicSizeAttributes(element, liveStyle);
    const maskContents =
      sensitive &&
      !(element instanceof HTMLInputElement) &&
      !(element instanceof HTMLTextAreaElement);
    if (
      sensitive &&
      ((maskContents && liveStyle.display !== 'inline') ||
        liveStyle.getPropertyValue('field-sizing') === 'content')
    )
      pinned += maskedFieldSize(liveStyle);
    if (computed !== null)
      attributes = `${withoutStyle(attributes)} style="${escapeAttribute(`${computed};${pinned}`)}"`;
    else if (pinned) {
      const own = rewriteCSS(
        attributeOf(element, 'style') ?? '',
        ofNode(element, 'baseURI'),
      );
      attributes = `${withoutStyle(attributes)} style="${escapeAttribute(`${own};${pinned}`)}"`;
    }
    if (tag !== name) {
      if (!hasAttribute(element, 'role'))
        attributes += HEADINGS.has(name)
          ? ` role="heading" aria-level="${name.slice(1)}"`
          : ` role="${RENAMED_ROLES[name] ?? 'generic'}"`;
    }
    if (computed !== null || tag !== name)
      attributes += generatedContent(element);
    attributes += annotation(element);
    if (isHTML && VOID_ELEMENTS.has(name)) return `<${name}${attributes}>`;
    const inner = maskContents
      ? maskedContents(element, plan.children, liveStyle)
      : elementContent(element, sensitive);
    return `${backdrop}<${tag}${attributes}>${inner}</${tag}>`;
  }

  function elementContent(element: Element, sensitive: boolean): string {
    if (shadowRootOf(element) !== null) return serializeChildren(element);
    let inner = innerMarkup(element, sensitive) ?? serializeChildren(element);
    // Adopted sheets cascade after every document sheet.
    if (element === ofDocument(doc, 'body'))
      inner += adoptedStyles(
        ofDocument(doc, 'adoptedStyleSheets'),
        ofNode(doc, 'baseURI'),
      );
    return inner;
  }

  // Masking an editor removes its intrinsic content size. Keep its live used
  // dimensions, without reapplying the transform already in the styles.
  function maskedFieldSize(style: CSSStyleDeclaration): string {
    if (style.display === 'contents') return '';
    return (
      `width:${style.width} !important;height:${style.height} !important;` +
      `box-sizing:${style.boxSizing} !important;flex:none !important;overflow:clip !important;`
    );
  }

  function maskedContents(
    element: Element,
    children: readonly Node[],
    style: CSSStyleDeclaration,
  ): string {
    const filled = children.some((child) =>
      ofNode(child, 'textContent')?.trim(),
    );
    if (
      !(element instanceof HTMLElement) ||
      style.display !== 'inline' ||
      Element.prototype.getClientRects.call(element).length > 1
    )
      return filled ? 'Filled' : '';
    // Keep the outer box inline so its decoration does not expand its line.
    const width = Math.max(
      0,
      ofHTMLElement(element, 'offsetWidth') -
        px(style.paddingLeft) -
        px(style.paddingRight) -
        px(style.borderLeftWidth) -
        px(style.borderRightWidth),
    );
    const hint = filled
      ? `<${names.fieldHint} style="position:absolute;inset-inline-start:0;bottom:-.3em;width:100%;overflow:hidden;white-space:nowrap">Filled</${names.fieldHint}>`
      : '';
    return `<${names.fieldBox} style="display:inline-block;width:${String(width)}px;height:0;vertical-align:baseline;position:relative">${hint}</${names.fieldBox}>`;
  }

  function scrollMarkerAttributes(element: Element): string {
    const marker = measureCachedScrollMarker(element, markers);
    if (marker === null) return '';
    return ` ${names.scrollTarget}="${escapeAttribute(JSON.stringify(marker))}"`;
  }

  function writeSlot(slot: HTMLSlotElement, children: readonly Node[]): string {
    const style = getComputedStyle(slot);
    // A slot styled display:none hides what is assigned to it; one with a box
    // keeps that box as a wrapper.
    if (style.display === 'none') return '';
    const masked = isSensitiveField(slot, style);
    const inner = masked
      ? maskedContents(slot, children, style)
      : serializeChildren(slot);
    if (style.display === 'contents') return inner;
    const pinned =
      masked && style.display !== 'inline' ? maskedFieldSize(style) : '';
    return `<${names.slot}${scrollMarkerAttributes(slot)}${intrinsicSizeAttributes(slot, style)} style="${escapeAttribute(`${computedStyleText(slot)};${placement(slot, input.sticky, markers, style)}${pinned}`)}">${inner}</${names.slot}>`;
  }

  function serializeChildren(parent: Element): string {
    const plan = input.elements.get(parent);
    if (plan === undefined) throw new Error('Missing snapshot element plan');
    let output = '';
    for (const child of plan.children) output += serializeNode(child);
    return output;
  }

  function serializeNode(node: Node): string {
    if (node instanceof Text) {
      const scroll = node.data.trim()
        ? emulatedScrollOffset(boxParent(node), markers)
        : null;
      if (scroll !== null)
        return `<span style="position:relative;top:${String(-scroll.y)}px;left:${String(-scroll.x)}px">${escapeText(node.data)}</span>`;
      return escapeText(node.data);
    }
    return node instanceof Element ? writeElement(node) : '';
  }

  function writeDocument(): string {
    const documentElement = ofDocument(doc, 'documentElement');
    const root = writeElement(documentElement);
    if (hasFieldPlaceholder)
      generatedRules.push(
        `[${names.fieldPlaceholder}]::placeholder{opacity:1 !important;color:currentColor !important;-webkit-text-fill-color:currentColor !important}`,
      );
    // Last in the document, so these rules follow every page sheet; written
    // after </html>, the parser appends them to <body>.
    const generated =
      generatedRules.length === 0
        ? ''
        : styleElement(generatedRules.join('\n'), '');
    const doctype = ofDocument(doc, 'doctype');
    // The policy goes before <html>, where the parser puts it in a <head> of
    // its own making whatever the page placed ahead of its own <head>. An SVG
    // or other XML document is written inside an HTML page.
    if (ofElement(documentElement, 'namespaceURI') !== HTML_NS)
      return `<!DOCTYPE html>${HEAD_PRELUDE}<body>${root}${generated}</body>`;
    // No doctype means quirks mode; keep it so layout matches.
    const doctypeText =
      doctype === null
        ? ''
        : doctypeMarkup(doctype.name, doctype.publicId, doctype.systemId);
    return doctypeText + HEAD_PRELUDE + root + generated;
  }

  return {
    resources,
    fontFamilies,
    loadedFamilies: fonts.families,
    pendingSheets,
    undecodedImages,
    resourcePattern: tokens.resourcePattern,
    sheetPattern: tokens.sheetPattern,
    writeDocument: () => {
      try {
        return writeDocument();
      } finally {
        markers.cache.clear();
        markers.inlineConflicts.clear();
        markers.clearanceConflicts.clear();
      }
    },
    placeSheet,
  };
}

/** Select the same shadow/slot traversal for sticky measurement and writing. */
export function planSnapshotElements(
  doc: Document,
  canvases: ReadonlyMap<HTMLCanvasElement, CanvasPaint>,
): Map<Element, SnapshotElementPlan> {
  const elements = new Map<Element, SnapshotElementPlan>();
  const pending: { element: Element; shadow: boolean; forced: boolean }[] = [
    {
      element: ofDocument(doc, 'documentElement'),
      shadow: false,
      forced: false,
    },
  ];
  while (pending.length > 0) {
    const visit = pending.pop();
    if (visit === undefined) break;
    const { element } = visit;
    const name = ofElement(element, 'localName');
    const lowerName = name.toLowerCase();
    const isHTML = ofElement(element, 'namespaceURI') === HTML_NS;
    // By name in any namespace and case: foreign or uppercase active content
    // can also escape its namespace when the serialized document is parsed again.
    if (DROPPED_ELEMENTS.has(lowerName)) continue;
    if (dropsMetadata(element) || isLiveOverlayHost(element)) continue;
    const parent = ofNode(element, 'parentElement');
    if (
      isHTML &&
      (name === 'source' || name === 'track') &&
      parent !== null &&
      MEDIA_PARENTS.has(ofElement(parent, 'localName'))
    )
      continue;
    if (visit.shadow && (lowerName === 'style' || lowerName === 'link'))
      continue;
    if (FRAME_ELEMENTS.has(lowerName)) {
      if (isHTML && name === lowerName)
        elements.set(element, { kind: 'frame', children: [] });
      continue;
    }
    if (element instanceof HTMLCanvasElement && !isSensitiveField(element)) {
      const paint = canvases.get(element);
      if (paint !== undefined) {
        elements.set(element, {
          kind: 'canvas',
          canvas: element,
          pixels: paint.url,
          // Preserve the fallback box's shadow styles without expanding
          // every readable canvas into a full computed declaration block.
          style:
            paint.kind === 'fallback' && (visit.shadow || visit.forced)
              ? 'computed'
              : 'authored',
          children: [],
        });
        continue;
      }
    }
    let shadow = visit.shadow;
    let forced = false;
    let children: Node[];
    if (
      element instanceof HTMLSlotElement &&
      element.getRootNode() instanceof ShadowRoot
    ) {
      if (getComputedStyle(element).display === 'none') continue;
      // Follow one slot at a time so nested slot owners keep their semantics.
      const assigned = element.assignedNodes();
      children =
        assigned.length > 0 ? assigned : Array.from(element.childNodes);
      if (assigned.length > 0) {
        shadow = false;
        forced = true;
      }
      elements.set(element, { kind: 'slot', slot: element, children });
    } else {
      const root = shadowRootOf(element);
      const terminal =
        root === null &&
        ((isHTML && (VOID_ELEMENTS.has(name) || name === 'title')) ||
          element instanceof HTMLTextAreaElement ||
          element instanceof HTMLVideoElement ||
          element instanceof HTMLAudioElement ||
          element instanceof HTMLStyleElement ||
          element instanceof SVGStyleElement);
      children = terminal
        ? []
        : Array.from(ofNode(root ?? element, 'childNodes'));
      if (root !== null) shadow = true;
      if (!visit.shadow && root === null && name === 'head' && isHTML)
        children = children.filter(keptInHead);
      const renamed = breaksOnReparse(element);
      const computed = visit.shadow || visit.forced || root !== null || renamed;
      elements.set(element, {
        kind: 'element',
        renamed,
        style: computed ? 'computed' : 'authored',
        children,
      });
    }
    for (const child of children)
      if (child instanceof Element)
        pending.push({ element: child, shadow, forced });
  }
  return elements;
}

function keptInHead(node: Node): boolean {
  if (node instanceof Text) return node.data.trim() === '';
  if (node instanceof Element)
    return HEAD_ELEMENTS.has(ofElement(node, 'localName'));
  return true;
}

function loadedFonts(doc: Document): LoadedFonts {
  const fonts: LoadedFonts = {
    families: new Set(),
    known: new Set(),
    loaded: new Set(),
  };
  ofDocument(doc, 'fonts').forEach((face) => {
    const key = faceKey(
      face.family,
      face.style,
      face.weight,
      face.unicodeRange,
    );
    fonts.known.add(key);
    if (face.status === 'loaded') {
      fonts.loaded.add(key);
      fonts.families.add(familyName(face.family));
    }
  });
  return fonts;
}
