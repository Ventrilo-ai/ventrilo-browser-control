import type { PageText } from '../../src/browser-bridge/index.ts';
import type { ValueKey } from './element-members.ts';
import type { isCssMaskedEditable as IsCssMaskedEditable } from './fields.ts';

interface ObservedLink {
  readonly anchor: HTMLAnchorElement;
  readonly href: string;
}

declare global {
  interface Window {
    ventriloObservedLinks?: {
      readonly source: string;
      readonly expires: number;
      readonly links: Map<string, ObservedLink>;
    };
  }
}

// Chrome serializes this resolver into the current top document's isolated world.
export function resolveObservedLink(ref: string): string | null {
  const observation = Object.hasOwn(window, 'ventriloObservedLinks')
    ? window.ventriloObservedLinks
    : undefined;
  if (
    observation?.source !== location.href ||
    observation.expires <= Date.now()
  )
    return null;
  const link = observation.links.get(ref);
  if (
    link === undefined ||
    !link.anchor.isConnected ||
    link.anchor.ownerDocument !== document ||
    !link.anchor.hasAttribute('href') ||
    link.anchor.href !== link.href
  )
    return null;
  return link.href;
}

// Bundled by `page-entry.ts`; type-only imports keep it free of value imports.
export async function extractDocumentText(
  sensitiveFields: string,
  settleEvent: string,
  isCssMaskedEditable: typeof IsCssMaskedEditable,
  pageId: () => string,
): Promise<PageText | 'editing-mode'> {
  delete window.ventriloObservedLinks;
  // The page's world resolves style before the text is read, so the loads a
  // style starts are bound by the page's policy (see page-loads.ts). It
  // queued its read ahead of this continuation.
  EventTarget.prototype.dispatchEvent.call(window, new Event(settleEvent));
  await Promise.resolve();
  if (Reflect.get(Document.prototype, 'designMode', document) === 'on')
    return 'editing-mode';
  const root = Reflect.apply<Document, [string], Element | null>(
    Reflect.get(Document.prototype, 'querySelector'),
    document,
    ['body'],
  );
  if (root === null) throw new Error('The document has no body to extract.');
  const started = performance.now();
  const omitted = { hidden: 0, chrome: 0, embedded_documents: 0, graphics: 0 };
  const state: { limitedBy: PageText['limited_by'] } = { limitedBy: 'none' };
  const seen = new Set<Node>();
  const styles = new WeakMap<Element, CSSStyleDeclaration>();
  const markerCache = new Map<string, number>();
  const blocks: Block[] = [];
  const parts: { readonly text: string; readonly pre: boolean }[] = [];
  const candidates = new Map<string, ObservedLink>();
  const fixedBarMaxHeight = 140;
  const fixedBarMinWidth = 320;
  const blockDisplays = new Set([
    'block',
    'flow-root',
    'flex',
    'grid',
    'table',
    'table-row-group',
    'table-header-group',
    'table-footer-group',
    'table-caption',
    'table-row',
    'table-cell',
    'list-item',
  ]);
  const consentTokens = new Set([
    'cookie',
    'cookies',
    'consent',
    'gdpr',
    'ccpa',
  ]);
  const privacyOverlayTokens = new Set([
    'banner',
    'bar',
    'choices',
    'dialog',
    'modal',
    'notice',
    'overlay',
    'popup',
    'preferences',
    'prompt',
  ]);
  const noisePattern =
    /(?:^|[\s_-])(?:nav(?:igation)?|menu|sidebar|breadcrumb|pagination|toolbar|toc|social|share|ads?|advert(?:isement|ising)?|sponsor(?:ed)?|promo(?:tion)?|cookie)(?:$|[\s_-])/iu;
  const credentialParameters = new Set([
    'access_token',
    'api_key',
    'apikey',
    'auth_token',
    'client_secret',
    'id_token',
    'jwt',
    'refresh_token',
    'session_token',
    'sig',
    'signature',
    'token',
    'x_amz_security_token',
    'x_amz_signature',
    'x_goog_signature',
  ]);
  let collectedCharacters = 0;
  let characters = 0;
  const foundAnchor = Object.hasOwn(window, 'ventriloTextAnchor')
    ? window.ventriloTextAnchor
    : undefined;
  const foundNode = foundAnchor?.node.deref();
  let foundBlock: Block | undefined;
  let visiblePart = -1;
  let matchOffset = 0;
  const windowLimit = 120_000;
  const collectionLimit = 1_000_000;

  interface Block {
    readonly parent: Block | null;
    readonly children: Block[];
    readonly tag: string;
    readonly display: string;
    readonly visibility: string;
    readonly text: string;
    readonly link: Link | null;
    readonly anchorLabel: string;
    readonly linked: boolean;
    readonly content: boolean;
    readonly contentRoot: boolean;
    readonly inHeading: boolean;
    readonly inCell: boolean;
    readonly inDialog: boolean;
    readonly inTablist: boolean;
    readonly searchLandmark: boolean;
    readonly fixed: boolean;
    readonly dialog: boolean;
    readonly rect: DOMRect | null;
    readonly pre: boolean;
    readonly preserveWhitespace: boolean;
    readonly consentMarker: boolean;
    readonly noiseMarker: boolean;
    readonly omission: 'graphics' | 'embedded_documents' | null;
    readonly fieldLabel: string | null;
    complete: boolean;
    chars: number;
    linkedChars: number;
    elements: number;
    links: number;
    buttons: number;
    hasContentRoot: boolean;
    hasDialog: boolean;
    hasTablist: boolean;
    hasHeading: boolean;
    hasBlockChild: boolean;
    hasOmittedIcon: boolean;
    hasOmittedAltOnly: boolean;
    tableHeader: boolean;
    dataTable: boolean;
    structure: boolean;
    prose: number;
    records: number;
    contentChildren: number;
    densitySum: number;
    maxChildSignal: number;
    inDataTable: boolean;
    consentExcluded: boolean;
    excluded: boolean;
    fallbackLabel: string | null;
    selectedChars: number;
  }
  type Link =
    | { readonly kind: 'ordinary'; readonly href: string }
    | {
        readonly kind: 'protected';
        readonly anchor: HTMLAnchorElement;
        readonly url: URL;
        readonly credentialValues: readonly string[];
      };
  interface Collection {
    readonly parent: Block | null;
    readonly nodes: Iterator<Node>;
  }
  type Emission =
    | {
        readonly kind: 'block';
        readonly block: Block;
        readonly table: boolean;
      }
    | { readonly kind: 'suffix'; readonly text: string; readonly pre: boolean };

  function limit(reason: PageText['limited_by']): void {
    if (state.limitedBy === 'none') state.limitedBy = reason;
  }
  function withinDeadline(): boolean {
    if (performance.now() - started < 2000) return true;
    limit('time');
    return false;
  }
  function styleOf(element: Element): CSSStyleDeclaration {
    const known = styles.get(element);
    if (known !== undefined) return known;
    const style = getComputedStyle(element);
    styles.set(element, style);
    return style;
  }
  function rectOf(element: Element): DOMRect | null {
    if (typeof Element.prototype.getBoundingClientRect !== 'function')
      return null;
    return Element.prototype.getBoundingClientRect.call(element);
  }
  // A <form>'s named controls replace its own members: form.localName is its
  // <input name="localName">. Any element read here can be a form, so its
  // members are read through their interface prototypes. These are
  // element-members.ts's readers, nested because a serialized function cannot
  // import them.
  function ofNode<K extends ValueKey<Node>>(node: Node, key: K): Node[K] {
    return Reflect.get(Node.prototype, key, node);
  }
  function ofElement<K extends ValueKey<Element>>(
    element: Element,
    key: K,
  ): Element[K] {
    return Reflect.get(Element.prototype, key, element);
  }
  function matchesSelector(element: Element, selectors: string): boolean {
    return Element.prototype.matches.call(element, selectors);
  }
  function matchesPseudo(element: Element, selector: string): boolean {
    try {
      return Element.prototype.matches.call(element, selector);
    } catch {
      return false;
    }
  }
  function attributeOf(element: Element, name: string): string | null {
    return Element.prototype.getAttribute.call(element, name);
  }
  function hasAttribute(element: Element | null, name: string): boolean {
    return (
      element !== null && Element.prototype.hasAttribute.call(element, name)
    );
  }
  function roleOf(element: Element): string {
    return (
      attributeOf(element, 'role')?.trim().toLowerCase().split(/\s+/u)[0] ?? ''
    );
  }
  function isHiddenElement(
    element: Element,
    tag: string,
    style: CSSStyleDeclaration,
  ): boolean {
    if (
      style.display === 'none' ||
      style.contentVisibility === 'hidden' ||
      style.opacity === '0'
    )
      return true;
    if (
      element === root ||
      style.display === 'contents' ||
      tag === 'option' ||
      tag === 'optgroup'
    )
      return false;
    return (
      typeof Element.prototype.checkVisibility === 'function' &&
      !Element.prototype.checkVisibility.call(element, {
        opacityProperty: true,
      })
    );
  }
  function isSensitiveElement(
    element: Element,
    style?: CSSStyleDeclaration | null,
  ): boolean {
    return (
      matchesSelector(element, sensitiveFields) ||
      isCssMaskedEditable(element, style ?? undefined)
    );
  }
  const nonLabelValueSelector =
    'input:not([type="button" i], [type="submit" i], [type="reset" i], [type="image" i], [type="hidden" i]), textarea, select, [contenteditable=""], [contenteditable="true" i], [contenteditable="plaintext-only" i], [role~="textbox" i], [role~="searchbox" i]';
  function rootOf(node: Node): Node {
    return Node.prototype.getRootNode.call(node);
  }
  function parentOf(node: Node): Element | null {
    return ofNode(node, 'parentElement');
  }
  function labelText(element: Element): string {
    if (
      isSensitiveElement(element) ||
      matchesSelector(element, nonLabelValueSelector)
    )
      return '';
    const walker = Document.prototype.createTreeWalker.call(
      document,
      element,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (!(node instanceof Element)) return NodeFilter.FILTER_ACCEPT;
          if (ownsOverlay?.(node) === true) return NodeFilter.FILTER_REJECT;
          return isSensitiveElement(node) ||
            matchesSelector(node, nonLabelValueSelector)
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_SKIP;
        },
      },
    );
    let label = '';
    for (
      let node = walker.nextNode();
      node !== null;
      node = walker.nextNode()
    ) {
      if (!(node instanceof Text)) continue;
      const owner = parentOf(node);
      if (
        !(owner instanceof Element) ||
        (!isSensitiveElement(owner) &&
          !matchesSelector(owner, nonLabelValueSelector))
      )
        label += node.data;
    }
    return label.replace(/\s+/gu, ' ').trim();
  }
  function elementLabelsText(element: Element): string {
    const rawLabels: unknown = Reflect.get(element, 'labels');
    if (typeof rawLabels !== 'object' || rawLabels === null) return '';
    const length: unknown = Reflect.get(rawLabels, 'length');
    if (typeof length !== 'number' || length <= 0) return '';
    const parts: string[] = [];
    for (let index = 0; index < length; index += 1) {
      const entry: unknown = Reflect.get(rawLabels, index);
      if (!(entry instanceof Element)) continue;
      const part = labelText(entry);
      if (part !== '') parts.push(part);
    }
    return parts.join(' ');
  }
  function formFieldLabel(element: Element): string | null {
    const aria = attributeOf(element, 'aria-label');
    if (aria !== null && aria.trim() !== '') return aria.trim().slice(0, 160);
    const labelledBy = attributeOf(element, 'aria-labelledby');
    if (labelledBy !== null && labelledBy.trim() !== '') {
      const docCtor: unknown = Reflect.get(globalThis, 'Document');
      const shadowCtor: unknown = Reflect.get(globalThis, 'ShadowRoot');
      const root = rootOf(element);
      const getById = (id: string): unknown => {
        if (typeof shadowCtor === 'function' && root instanceof shadowCtor) {
          const shadowProto: unknown = Reflect.get(shadowCtor, 'prototype');
          const fn: unknown =
            typeof shadowProto === 'object' && shadowProto !== null
              ? Reflect.get(shadowProto, 'getElementById')
              : undefined;
          if (typeof fn === 'function') return Reflect.apply(fn, root, [id]);
        }
        if (typeof docCtor === 'function' && root instanceof docCtor) {
          return Document.prototype.getElementById.call(root, id);
        }
        return Document.prototype.getElementById.call(document, id);
      };
      const parts: string[] = [];
      for (const id of labelledBy.trim().split(/\s+/u)) {
        const target = getById(id);
        if (!(target instanceof Element)) continue;
        const part = labelText(target);
        if (part !== '') parts.push(part);
      }
      if (parts.length > 0) return parts.join(' ').slice(0, 160);
    }
    const title = attributeOf(element, 'title');
    if (title !== null && title.trim() !== '')
      return title.trim().slice(0, 160);
    const tag = ofElement(element, 'localName');
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const labels = elementLabelsText(element);
      if (labels !== '') return labels.slice(0, 160);
    }
    if (
      (tag === 'input' &&
        !['hidden', 'button', 'submit', 'reset', 'image'].includes(
          (attributeOf(element, 'type') ?? 'text').toLowerCase(),
        )) ||
      tag === 'textarea'
    ) {
      const placeholder = attributeOf(element, 'placeholder');
      if (placeholder !== null && placeholder.trim() !== '')
        return placeholder.trim().slice(0, 160);
    }
    return null;
  }
  function isChrome(element: Element, content: boolean): boolean {
    const role = roleOf(element);
    const tag = ofElement(element, 'localName');
    if (tag === 'nav' || role === 'navigation') return true;
    if (
      tag === 'header' ||
      tag === 'footer' ||
      role === 'banner' ||
      role === 'contentinfo'
    )
      return !content;
    return false;
  }
  function tokenMask(token: string): number {
    let mask = 0;
    if (consentTokens.has(token)) mask |= 1;
    if (token === 'privacy') mask |= 2;
    if (privacyOverlayTokens.has(token)) mask |= 4;
    return mask;
  }
  function camelConsentMask(word: string): number {
    const lower = word.toLowerCase();
    let mask = tokenMask(lower);
    let start = 0;
    for (let index = 1; index < word.length; index++) {
      const prev = word.charCodeAt(index - 1);
      const cur = word.charCodeAt(index);
      const next = index + 1 < word.length ? word.charCodeAt(index + 1) : 0;
      const prevLowerOrDigit =
        (prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57);
      const curUpper = cur >= 65 && cur <= 90;
      const prevUpper = prev >= 65 && prev <= 90;
      const nextLower = next >= 97 && next <= 122;
      if (
        (prevLowerOrDigit && curUpper) ||
        (prevUpper && curUpper && nextLower)
      ) {
        mask |= tokenMask(lower.slice(start, index));
        start = index;
      }
    }
    if (start > 0) mask |= tokenMask(lower.slice(start));
    return mask;
  }
  function attrMask(raw: string | null): number {
    if (raw === null || raw === '') return 0;
    const bounded = raw.length > 2048 ? raw.slice(0, 2048) : raw;
    const cached = markerCache.get(bounded);
    if (cached !== undefined) return cached;
    let mask = noisePattern.test(bounded) ? 8 : 0;
    let start = -1;
    for (let index = 0; index <= bounded.length; index++) {
      const code = index < bounded.length ? bounded.charCodeAt(index) : 0;
      const alnum =
        (code >= 48 && code <= 57) ||
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122);
      if (alnum && start < 0) {
        start = index;
      } else if (!alnum && start >= 0) {
        mask |= camelConsentMask(bounded.slice(start, index));
        start = -1;
      }
    }
    if (markerCache.size < 4096) markerCache.set(bounded, mask);
    return mask;
  }
  function readMarkers(
    element: Element,
    includeAriaLabel: boolean,
  ): { readonly consent: boolean; readonly noise: boolean } {
    const idMask = attrMask(attributeOf(element, 'id'));
    const classMask = attrMask(attributeOf(element, 'class'));
    const noise = ((idMask | classMask) & 8) !== 0;
    let consentBits = (idMask | classMask) & 7;
    consentBits |= attrMask(attributeOf(element, 'data-testid')) & 7;
    consentBits |= attrMask(attributeOf(element, 'data-test-id')) & 7;
    if (includeAriaLabel)
      consentBits |= attrMask(attributeOf(element, 'aria-label')) & 7;
    const consent = (consentBits & 1) !== 0 || (consentBits & 6) === 6;
    return { consent, noise };
  }
  function boundedTextPrefix(rootNode: Element): string {
    let out = '';
    let visited = 0;
    const pending: Node[] = [rootNode];
    for (
      let current = pending.pop();
      current !== undefined;
      current = pending.pop()
    ) {
      if (visited >= 64 || out.length >= 1000 || !withinDeadline()) break;
      visited++;
      if (current instanceof Text) {
        out += current.data.slice(0, 1000 - out.length);
        continue;
      }
      if (!(current instanceof Element)) continue;
      const list = ofNode(current, 'childNodes');
      const count = Math.min(list.length, 64 - visited);
      for (let index = count - 1; index >= 0; index--) {
        const item = list[index];
        if (item !== undefined) pending.push(item);
      }
    }
    return out.trim();
  }
  function svgTitleText(element: Element): string {
    let checked = 0;
    for (const child of ofNode(element, 'childNodes')) {
      if (checked >= 64 || !withinDeadline()) return '';
      checked++;
      if (child instanceof Element && ofElement(child, 'localName') === 'title')
        return boundedTextPrefix(child);
    }
    return '';
  }
  function isSmallIcon(rect: DOMRect | null): boolean {
    return (
      rect !== null &&
      rect.width > 0 &&
      rect.height > 0 &&
      rect.width <= 32 &&
      rect.height <= 32
    );
  }
  function graphicLabel(
    element: Element,
    tag: string,
    rect: DOMRect | null,
  ): {
    readonly keep: boolean;
    readonly text: string;
    readonly unlabeledIcon: boolean;
    readonly altEmpty: boolean;
  } {
    if (tag !== 'img' && tag !== 'svg')
      return { keep: true, text: '', unlabeledIcon: false, altEmpty: false };
    const alt = attributeOf(element, 'alt');
    const trimmedAlt = alt?.trim() ?? '';
    if (trimmedAlt !== '')
      return {
        keep: true,
        text: trimmedAlt.slice(0, 1000),
        unlabeledIcon: false,
        altEmpty: false,
      };
    const aria = attributeOf(element, 'aria-label')?.trim() ?? '';
    if (aria !== '')
      return {
        keep: true,
        text: aria.slice(0, 1000),
        unlabeledIcon: false,
        altEmpty: false,
      };
    const titleAttr = attributeOf(element, 'title')?.trim() ?? '';
    if (titleAttr !== '')
      return {
        keep: true,
        text: titleAttr.slice(0, 1000),
        unlabeledIcon: false,
        altEmpty: false,
      };
    if ((attributeOf(element, 'aria-labelledby')?.trim() ?? '') !== '')
      return { keep: true, text: '', unlabeledIcon: false, altEmpty: false };
    if (tag === 'svg') {
      const titleText = svgTitleText(element);
      if (titleText !== '')
        return {
          keep: true,
          text: titleText.slice(0, 1000),
          unlabeledIcon: false,
          altEmpty: false,
        };
      if (isSmallIcon(rect))
        return { keep: false, text: '', unlabeledIcon: true, altEmpty: false };
      return { keep: true, text: '', unlabeledIcon: false, altEmpty: false };
    }
    if (alt === '')
      return { keep: false, text: '', unlabeledIcon: false, altEmpty: true };
    if (isSmallIcon(rect))
      return { keep: false, text: '', unlabeledIcon: true, altEmpty: false };
    return { keep: true, text: '', unlabeledIcon: false, altEmpty: false };
  }
  function* children(element: Element): Generator<Node> {
    if (element instanceof HTMLTextAreaElement || isSensitiveElement(element))
      return;
    if (element instanceof HTMLSlotElement) {
      const assigned = element.assignedNodes();
      if (assigned.length > 0) {
        yield* assigned;
        return;
      }
    }
    const shadow =
      element instanceof HTMLElement
        ? chrome.dom.openOrClosedShadowRoot(element)
        : null;
    for (const child of ofNode(shadow ?? element, 'childNodes')) {
      if (!withinDeadline()) return;
      if (
        element instanceof HTMLDetailsElement &&
        !element.open &&
        (!(child instanceof Element) ||
          ofElement(child, 'localName') !== 'summary')
      ) {
        omitted.hidden++;
        continue;
      }
      yield child;
    }
  }
  function linkCredentialValues(url: URL, inspectNested: boolean): string[] {
    const entries: [string, string][] = [...url.searchParams];
    const fragment = url.hash.slice(1);
    for (const segment of fragment.split('#')) {
      if (segment === '') continue;
      entries.push(...new URLSearchParams(segment));
      const routeQuery = segment.indexOf('?');
      if (routeQuery >= 0) {
        entries.push(
          ...new URLSearchParams(
            segment.slice(routeQuery + 1).replace(/^\?+/u, ''),
          ),
        );
      }
    }
    const values: string[] = [];
    for (const [key, value] of entries) {
      if (value === '') continue;
      const normalized = key.toLowerCase().replaceAll('-', '_');
      if (
        credentialParameters.has(normalized) ||
        normalized.endsWith('_token') ||
        normalized === 'solution' ||
        normalized.endsWith('_solution')
      )
        values.push(value);
      if (inspectNested && /[?#]/u.test(value)) {
        const nested = URL.parse(value, url);
        if (nested !== null && ['http:', 'https:'].includes(nested.protocol))
          values.push(...linkCredentialValues(nested, false));
      }
    }
    return values;
  }

  function destination(element: Element): Link | null {
    if (
      !(element instanceof HTMLAnchorElement) ||
      !element.hasAttribute('href')
    )
      return null;
    const url = URL.parse(element.href, ofNode(document, 'baseURI'));
    if (
      url === null ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.username !== '' ||
      url.password !== ''
    )
      return null;
    const credentialValues = linkCredentialValues(url, true);
    if (credentialValues.length === 0)
      return url.href.length <= 2048
        ? { kind: 'ordinary', href: url.href }
        : null;
    return { kind: 'protected', anchor: element, url, credentialValues };
  }
  const overlay = Object.hasOwn(window, 'ventriloLiveOverlay')
    ? window.ventriloLiveOverlay
    : undefined;
  const ownsOverlay =
    typeof overlay?.owns === 'function'
      ? (candidate: Element): boolean => overlay.owns(candidate)
      : null;
  function collect(node: Node, parent: Block | null): Block | null {
    if (seen.has(node)) return null;
    seen.add(node);
    if (!(node instanceof Element) && !(node instanceof Text)) return null;
    const element = node instanceof Element ? node : null;
    if (element !== null && ownsOverlay?.(element) === true) return null;
    const tag = element === null ? '' : ofElement(element, 'localName');
    if (['head', 'script', 'style', 'template', 'noscript'].includes(tag))
      return null;
    const style = element === null ? null : styleOf(element);
    if (
      element !== null &&
      style !== null &&
      isHiddenElement(element, tag, style)
    ) {
      omitted.hidden++;
      return null;
    }
    const role = element === null ? '' : roleOf(element);
    const contentRoot =
      ['main', 'article'].includes(tag) || ['main', 'article'].includes(role);
    const content = contentRoot || (parent?.content ?? false);
    if (element !== null && isChrome(element, content)) {
      omitted.chrome++;
      return null;
    }
    const visibility = style?.visibility ?? parent?.visibility ?? 'visible';
    if (node instanceof Text && ['hidden', 'collapse'].includes(visibility))
      return null;
    const display = style?.display ?? '';
    const fixed = style?.position === 'fixed';
    const embedded = ['iframe', 'frame', 'object', 'embed'].includes(tag);
    const graphic = ['img', 'svg', 'canvas', 'video', 'audio'].includes(tag);
    const rect =
      element !== null && (graphic || fixed) ? rectOf(element) : null;
    let text = '';
    let clipped = false;
    if (node instanceof Text) {
      const available = collectionLimit - collectedCharacters;
      const start =
        node === foundNode && node.data.length > windowLimit
          ? Math.max(0, (foundAnchor?.offset ?? 0) - 2000)
          : 0;
      if (node === foundNode) matchOffset = (foundAnchor?.offset ?? 0) - start;
      text = node.data.slice(
        start,
        start + Math.min(windowLimit + 1, available),
      );
      collectedCharacters += text.length;
      clipped = node.data.length > text.length;
      if (clipped) limit('characters');
    }
    if (graphic && element !== null) {
      const label = graphicLabel(element, tag, rect);
      if (!label.keep) {
        if (label.unlabeledIcon) omitted.graphics++;
        if (parent !== null && label.unlabeledIcon)
          parent.hasOmittedIcon = true;
        else if (parent !== null && label.altEmpty)
          parent.hasOmittedAltOnly = true;
        return null;
      }
      text = label.text;
    }
    let fieldLabel: string | null = null;
    if (
      element !== null &&
      !isSensitiveElement(element, style) &&
      ((tag === 'input' &&
        !['hidden', 'button', 'submit', 'reset', 'image'].includes(
          (attributeOf(element, 'type') ?? 'text').toLowerCase(),
        )) ||
        tag === 'textarea' ||
        tag === 'select')
    )
      fieldLabel = formFieldLabel(element);
    const link = element === null ? null : destination(element);
    const ariaLink =
      link !== null && element !== null
        ? (attributeOf(element, 'aria-label')?.trim() ?? '')
        : '';
    const titleLink =
      ariaLink === '' && link !== null && element !== null
        ? (attributeOf(element, 'title')?.trim() ?? '')
        : '';
    const anchorLabel = ariaLink !== '' ? ariaLink : titleLink;
    const linked =
      (parent?.linked ?? false) ||
      (tag === 'a' && hasAttribute(element, 'href'));
    const dialog =
      element !== null &&
      (tag === 'dialog' ||
        role === 'dialog' ||
        role === 'alertdialog' ||
        attributeOf(element, 'aria-modal') === 'true' ||
        matchesPseudo(element, ':modal') ||
        matchesPseudo(element, ':popover-open'));
    const inDialog = dialog || (parent?.inDialog ?? false);
    const inTablist = role === 'tablist' || (parent?.inTablist ?? false);
    const searchLandmark =
      tag === 'search' ||
      role === 'search' ||
      tag === 'aside' ||
      role === 'complementary';
    const includeAria = !content && (dialog || fixed);
    const markers =
      element === null
        ? { consent: false, noise: false }
        : readMarkers(element, includeAria);
    const consentMarker = !content && element !== root && markers.consent;
    const pre = tag === 'pre' || (parent?.pre ?? false);
    const whiteSpace = style?.whiteSpace ?? '';
    const preserveWhitespace =
      element === null
        ? (parent?.preserveWhitespace ?? false)
        : whiteSpace === 'pre' ||
          whiteSpace === 'pre-wrap' ||
          whiteSpace === 'break-spaces';
    const headingTag = /^h[1-6]$/u.test(tag);
    const inHeading = headingTag || (parent?.inHeading ?? false);
    const inCell = tag === 'td' || tag === 'th' || (parent?.inCell ?? false);
    const inputType =
      element !== null && tag === 'input'
        ? (attributeOf(element, 'type')?.trim().toLowerCase() ?? '')
        : '';
    const isButton =
      tag === 'button' ||
      role === 'button' ||
      inputType === 'submit' ||
      inputType === 'button' ||
      inputType === 'reset';
    const chars = text.replace(/\s+/gu, ' ').trim().length;
    const block: Block = {
      parent,
      children: [],
      tag,
      display,
      visibility,
      text,
      link,
      anchorLabel,
      linked,
      content,
      contentRoot,
      inHeading,
      inCell,
      inDialog,
      inTablist,
      searchLandmark,
      fixed,
      dialog,
      rect,
      pre,
      preserveWhitespace,
      consentMarker,
      noiseMarker: markers.noise,
      omission: null,
      fieldLabel,
      complete: !clipped && (element === null || embedded || graphic),
      chars,
      linkedChars: linked ? chars : 0,
      elements: element === null ? 0 : 1,
      links: tag === 'a' && hasAttribute(element, 'href') ? 1 : 0,
      buttons: isButton ? 1 : 0,
      hasContentRoot: contentRoot,
      hasDialog: dialog,
      hasTablist: role === 'tablist',
      hasHeading: headingTag || role === 'heading',
      hasBlockChild: false,
      hasOmittedIcon: false,
      hasOmittedAltOnly: false,
      tableHeader: ['th', 'thead', 'caption'].includes(tag),
      dataTable: role === 'table' || role === 'grid',
      structure: false,
      prose: 0,
      records: 0,
      contentChildren: 0,
      densitySum: 0,
      maxChildSignal: 0,
      inDataTable: false,
      consentExcluded: false,
      excluded: false,
      fallbackLabel: null,
      // An explicit omitted-content label is still a meaningful anchor label.
      selectedChars:
        graphic || embedded || fieldLabel !== null ? Math.max(1, chars) : chars,
    };
    if (node === foundNode) {
      foundBlock = block;
      // Protected links emit their label as one part, skipping child text.
      for (let ancestor = parent; ancestor; ancestor = ancestor.parent) {
        if (ancestor.link?.kind === 'protected') foundBlock = ancestor;
      }
    }
    if (embedded) return { ...block, omission: 'embedded_documents' };
    if (graphic) return { ...block, omission: 'graphics' };
    return block;
  }

  const collection: Collection[] = [{ parent: null, nodes: [root].values() }];
  while (collection.length > 0) {
    // Reserve the second half of the same deadline for analysis and emission.
    if (performance.now() - started >= 1000) {
      limit('time');
      break;
    }
    if (seen.size >= 50_000) {
      limit('nodes');
      break;
    }
    if (collectedCharacters >= collectionLimit) {
      limit('characters');
      break;
    }
    const current = collection.at(-1);
    if (current === undefined) break;
    const next = current.nodes.next();
    if (next.done) {
      if (current.parent !== null) current.parent.complete = true;
      collection.pop();
      continue;
    }
    const block = collect(next.value, current.parent);
    if (block === null) continue;
    blocks.push(block);
    current.parent?.children.push(block);
    if (next.value instanceof Element && block.omission === null)
      collection.push({ parent: block, nodes: children(next.value) });
  }

  function density(block: Block): number {
    return block.chars / Math.max(1, block.elements);
  }
  function signal(block: Block): number {
    return density(block) + block.densitySum / (block.children.length + 1);
  }
  function record(block: Block): boolean {
    return (
      ['li', 'tr', 'article', 'div', 'section'].includes(block.tag) &&
      block.chars >= 40 &&
      block.chars - block.linkedChars >= 8 &&
      block.links > 0
    );
  }
  function contentEvidence(block: Block): boolean {
    return (
      block.structure ||
      block.prose > 0 ||
      block.records >= 3 ||
      block.contentRoot
    );
  }
  function analyze(block: Block): void {
    const repeated = new Map<string, number>();
    for (const child of block.children) {
      block.complete &&= child.complete;
      block.chars += child.chars;
      block.linkedChars += child.linkedChars;
      block.elements += child.elements;
      block.links += child.links;
      block.buttons += child.buttons;
      block.hasContentRoot ||= child.hasContentRoot;
      block.hasDialog ||= child.hasDialog;
      block.hasTablist ||= child.hasTablist;
      block.hasHeading ||= child.hasHeading;
      if (child.tag !== '' && blockDisplays.has(child.display))
        block.hasBlockChild = true;
      block.hasOmittedIcon ||= child.hasOmittedIcon;
      block.hasOmittedAltOnly ||= child.hasOmittedAltOnly;
      block.structure ||= child.structure;
      block.prose += child.prose;
      if (child.tag !== 'table') block.tableHeader ||= child.tableHeader;
      if (child.tag === '') continue;
      block.densitySum += density(child);
      block.maxChildSignal = Math.max(block.maxChildSignal, signal(child));
      if (contentEvidence(child)) block.contentChildren++;
      if (record(child))
        repeated.set(child.tag, (repeated.get(child.tag) ?? 0) + 1);
    }
    block.records = Math.max(0, ...repeated.values());
    block.dataTable ||= block.tag === 'table' && block.tableHeader;
    block.structure ||=
      block.dataTable ||
      (['pre', 'blockquote'].includes(block.tag) && block.chars > 0);
    if (
      block.tag === 'p' &&
      block.chars >= 80 &&
      block.chars - block.linkedChars >= 40
    )
      block.prose++;
  }
  for (let index = blocks.length - 1; index >= 0; index--) {
    if (!withinDeadline()) break;
    const block = blocks[index];
    if (block !== undefined) analyze(block);
  }
  function isFixedEdgeBar(block: Block, ratio: number): boolean {
    if (
      block.content ||
      !block.fixed ||
      block.inDialog ||
      block.hasDialog ||
      block.inTablist ||
      block.hasTablist ||
      block.hasHeading ||
      block.prose > 0
    )
      return false;
    const rect = block.rect;
    if (
      rect === null ||
      rect.height <= 0 ||
      rect.height > fixedBarMaxHeight ||
      rect.width < fixedBarMinWidth
    )
      return false;
    return block.links >= 3 && ratio >= 0.5 && block.chars / block.links <= 45;
  }
  function isConsentOverlay(block: Block): boolean {
    if (
      block.content ||
      (!block.fixed && !block.dialog) ||
      !blockDisplays.has(block.display) ||
      block.prose > 6 ||
      block.chars > 3000 ||
      block.links + block.buttons < 1
    )
      return false;
    if (block.consentMarker) return true;
    const parent = block.parent;
    if (parent === null) return false;
    return (
      parent.parent !== null &&
      !parent.hasContentRoot &&
      parent.consentMarker &&
      parent.chars <= 3000
    );
  }
  function isNoise(block: Block, table: boolean): boolean {
    if (!block.complete || block.parent === null || block.hasContentRoot)
      return false;
    // Preserve a results list even in a chrome-marked container. Only
    // headings and links retained by the visibility pass count here.
    if (
      block.hasHeading &&
      block.links > 0 &&
      !block.consentMarker &&
      (block.searchLandmark || block.noiseMarker) &&
      block.parent.prose === block.prose
    )
      return false;
    if (!block.content && block.searchLandmark) return true;
    if (
      table ||
      block.pre ||
      block.chars === 0 ||
      block.structure ||
      block.records >= 3
    )
      return false;
    const ratio = block.linkedChars / block.chars;
    if (isFixedEdgeBar(block, ratio)) return true;
    if (
      !blockDisplays.has(block.display) ||
      block.prose > 0 ||
      !block.noiseMarker
    )
      return false;
    if (record(block) && block.parent.records >= 3) return false;
    const compactLinks =
      block.links >= 3 && ratio >= 0.65 && block.chars / block.links <= 45;
    const weaker = signal(block) < block.parent.maxChildSignal * 0.5;
    // Density cannot distinguish a short link collection from navigation.
    // Require the markup noise signal as well, preserving nearby short context.
    if (!compactLinks && block.chars < 160 && block.parent.contentChildren > 0)
      return false;
    return compactLinks || ratio >= 0.5 || block.chars < 160 || weaker;
  }
  for (const block of blocks) {
    if (!withinDeadline()) break;
    block.inDataTable =
      block.parent !== null &&
      (block.parent.inDataTable || block.parent.dataTable);
    const parentExcluded = block.parent?.excluded ?? false;
    const consent =
      !parentExcluded &&
      !block.inDataTable &&
      block.complete &&
      block.parent !== null &&
      !block.pre &&
      block.chars > 0 &&
      !block.hasContentRoot &&
      !block.structure &&
      block.records < 3 &&
      isConsentOverlay(block);
    block.consentExcluded = consent;
    block.excluded =
      parentExcluded || consent || isNoise(block, block.inDataTable);
    if (block.excluded && !parentExcluded) omitted.chrome++;
  }
  for (let index = blocks.length - 1; index >= 0; index--) {
    if (!withinDeadline()) break;
    const block = blocks[index];
    if (block === undefined || block.parent === null || block.excluded)
      continue;
    if (!block.pre && block.link !== null && block.selectedChars === 0) {
      if (block.link.kind === 'protected') {
        block.selectedChars = 1;
      } else if (block.anchorLabel !== '') {
        block.fallbackLabel = block.anchorLabel.slice(0, 1000);
        block.selectedChars = 1;
      } else if (block.hasOmittedIcon || block.hasOmittedAltOnly) {
        block.fallbackLabel = '[Graphic or media omitted]';
        block.selectedChars = 1;
      }
    }
    block.parent.selectedChars += block.selectedChars;
  }
  function append(text: string, pre = false): boolean {
    const available = (foundBlock ? collectionLimit : windowLimit) - characters;
    parts.push({ text: text.slice(0, available), pre });
    characters += Math.min(text.length, available);
    if (text.length <= available) return true;
    limit('characters');
    return false;
  }
  function protectedLabel(
    block: Block,
    credentialValues: readonly string[],
  ): string {
    let label = '';
    const pending = [block];
    for (let part = pending.pop(); part !== undefined; part = pending.pop()) {
      if (!withinDeadline() || !part.complete) return 'Protected link';
      if (part.excluded) continue;
      if (part.tag === 'br') label += ' ';
      label += part.text;
      if (label.length > 240) return 'Protected link';
      for (let index = part.children.length - 1; index >= 0; index--) {
        const child = part.children[index];
        if (child !== undefined) pending.push(child);
      }
    }
    label = label.replace(/\s+/gu, ' ').trim();
    return label === '' ||
      /https?:\/\//iu.test(label) ||
      credentialValues.some(
        (value) =>
          label.includes(value) ||
          label.includes(encodeURIComponent(value)) ||
          label.includes(
            new URLSearchParams([['', value]]).toString().slice(1),
          ),
      )
      ? 'Protected link'
      : label;
  }
  function preFence(block: Block): string {
    let maxBacktickLine = 0;
    let maxTildeLine = 0;
    let atLineStart = true;
    let leadingSpaces = 0;
    let fenceChar = 0;
    let run = 0;
    let trailingSpace = false;
    let lineValid = true;
    const finishLine = (): void => {
      if (lineValid && run >= 3) {
        if (fenceChar === 96 && run > maxBacktickLine) maxBacktickLine = run;
        if (fenceChar === 126 && run > maxTildeLine) maxTildeLine = run;
      }
      atLineStart = true;
      leadingSpaces = 0;
      fenceChar = 0;
      run = 0;
      trailingSpace = false;
      lineValid = true;
    };
    const feedChar = (code: number): void => {
      if (code === 10) {
        finishLine();
        return;
      }
      if (code === 13 || !lineValid) return;
      if (atLineStart && code === 32 && leadingSpaces < 3) {
        leadingSpaces++;
        return;
      }
      atLineStart = false;
      if (
        !trailingSpace &&
        (code === 96 || code === 126) &&
        (fenceChar === 0 || fenceChar === code)
      ) {
        fenceChar = code;
        run++;
        return;
      }
      if (run > 0 && (code === 32 || code === 9)) {
        trailingSpace = true;
        return;
      }
      lineValid = false;
    };
    const pending = [block];
    for (let part = pending.pop(); part !== undefined; part = pending.pop()) {
      if (!withinDeadline()) break;
      if (part.excluded) continue;
      if (part.tag === 'br') finishLine();
      else if (part.tag === '') {
        for (let index = 0; index < part.text.length; index++)
          feedChar(part.text.charCodeAt(index));
      }
      for (let index = part.children.length - 1; index >= 0; index--) {
        const child = part.children[index];
        if (child !== undefined) pending.push(child);
      }
    }
    finishLine();
    if (maxBacktickLine < 16)
      return '`'.repeat(Math.max(3, maxBacktickLine + 1));
    if (maxTildeLine < 16) return '~'.repeat(Math.max(3, maxTildeLine + 1));
    return (maxBacktickLine <= maxTildeLine ? '`' : '~').repeat(
      Math.min(64, Math.max(3, Math.min(maxBacktickLine, maxTildeLine) + 1)),
    );
  }
  function singleHeadingChild(block: Block): string | undefined {
    let found: string | undefined;
    for (const child of block.children) {
      if (child.excluded) continue;
      if (child.tag === '' && child.chars === 0) continue;
      if (found !== undefined) return undefined;
      const level = /^h([1-6])$/u.exec(child.tag)?.[1];
      if (level === undefined || child.selectedChars === 0) return undefined;
      found = level;
    }
    return found;
  }
  function blockAffixes(
    block: Block,
    table: boolean,
    heading: string | undefined,
  ): { readonly before: string; readonly after: string } {
    if (block.tag === 'pre') {
      const fence = preFence(block);
      return { before: `\n\n${fence}\n`, after: `\n${fence}\n\n` };
    }
    if (block.parent?.pre === true) return { before: '', after: '' };
    if (heading !== undefined && !block.linked)
      return { before: `\n\n${'#'.repeat(Number(heading))} `, after: '\n\n' };
    if (block.tag === 'li') return { before: '\n- ', after: '\n' };
    if (block.tag === 'td' || block.tag === 'th')
      return { before: '', after: table ? ' | ' : ' ' };
    if (block.tag === 'tr') return { before: '\n', after: '\n' };
    if (block.tag === 'figure' || block.tag === 'figcaption')
      return { before: '\n\n', after: '\n\n' };
    if (
      block.inHeading ||
      block.parent?.linked === true ||
      (table && block.inCell)
    ) {
      if (!blockDisplays.has(block.display)) return { before: '', after: '' };
      if (block.parent?.tag === 'a') {
        const siblings = block.parent.children;
        return {
          before: siblings[0] === block ? '' : ' ',
          after: siblings.at(-1) === block ? '' : ' ',
        };
      }
      return { before: ' ', after: ' ' };
    }
    if (
      ['block', 'flow-root', 'flex', 'grid', 'table', 'list-item'].includes(
        block.display,
      )
    )
      return { before: '\n\n', after: '\n\n' };
    return { before: '', after: '' };
  }
  function emit(block: Block, table: boolean, pending: Emission[]): boolean {
    if (block.consentExcluded)
      return append('\n\n[Consent overlay omitted]\n\n');
    if (block.excluded) return true;
    if (block === foundBlock) visiblePart = parts.length;
    if (block.omission === 'embedded_documents') {
      omitted.embedded_documents++;
      return append('\n\n[Embedded document omitted]\n\n');
    }
    const singleLine =
      block.linked || block.inHeading || (table && block.inCell);
    if (block.omission === 'graphics') {
      omitted.graphics++;
      const label =
        block.text === ''
          ? '[Graphic or media omitted]'
          : `[Image alt: ${block.text}]`;
      const edge = singleLine ? '' : '\n';
      return append(`${edge}${label}${edge}`);
    }
    if (block.fieldLabel !== null) {
      return append(` [Field: ${block.fieldLabel}] `, block.pre);
    }
    if (block.tag === '') {
      const preserve =
        block.preserveWhitespace &&
        (block.chars > 0 || block.parent?.hasBlockChild !== true);
      function formatText(value: string): string {
        if (block.pre) return value;
        if (!preserve) return value.replace(/\s+/gu, ' ');
        return singleLine ? value.replace(/\r?\n[ \t]*/gu, ' ') : value;
      }
      if (block === foundBlock)
        matchOffset = formatText(block.text.slice(0, matchOffset)).length;
      return append(formatText(block.text), block.pre || preserve);
    }
    if (block.tag === 'br')
      return append(!block.pre && singleLine ? ' ' : '\n', block.pre);
    const heading = /^h([1-6])$/u.exec(block.tag)?.[1];
    if (
      (block.tag === 'li' || heading !== undefined) &&
      block.selectedChars === 0
    )
      return true;
    const link = block.link;
    if (link?.kind === 'protected') {
      const { before, after } = blockAffixes(block, table, heading);
      let follow = 'use image mode';
      if (link.url.href.length <= 12_000) {
        const ref = pageId();
        candidates.set(ref, { anchor: link.anchor, href: link.url.href });
        follow = `link_ref: ${ref}`;
      }
      return append(
        `${before}${protectedLabel(block, link.credentialValues)} [protected link to ${link.url.hostname}; ${follow}]${after}`,
        block.pre,
      );
    }
    if (!block.pre && link !== null && block.fallbackLabel !== null) {
      const { before, after } = blockAffixes(block, table, heading);
      if (
        block.fallbackLabel === '[Graphic or media omitted]' &&
        !block.hasOmittedIcon &&
        block.hasOmittedAltOnly
      )
        omitted.graphics++;
      return append(
        `${before}[${block.fallbackLabel}](${link.href})${after}`,
        false,
      );
    }
    const linked = !block.pre && link !== null && block.selectedChars > 0;
    const wrappedHeading = linked ? singleHeadingChild(block) : undefined;
    const { before, after } =
      wrappedHeading !== undefined
        ? {
            before: `\n\n${'#'.repeat(Number(wrappedHeading))} `,
            after: '\n\n',
          }
        : blockAffixes(block, table, heading);
    if (!append(before + (linked ? '[' : ''), block.pre)) return false;
    pending.push({
      kind: 'suffix',
      text: (linked ? `](${link.href})` : '') + after,
      pre: block.pre,
    });
    const childTable = table || block.dataTable;
    for (let index = block.children.length - 1; index >= 0; index--) {
      const child = block.children[index];
      if (child !== undefined)
        pending.push({ kind: 'block', block: child, table: childTable });
    }
    return true;
  }
  const first = blocks[0];
  const emission: Emission[] =
    first === undefined ? [] : [{ kind: 'block', block: first, table: false }];
  while (emission.length > 0 && withinDeadline()) {
    const work = emission.pop();
    if (work === undefined) break;
    const emitted =
      work.kind === 'suffix'
        ? append(work.text, work.pre)
        : emit(work.block, work.table, emission);
    if (!emitted) break;
  }
  function normalize(text: string): string {
    return text
      .replace(/[\t ]+/gu, ' ')
      .replace(/(^|\n)- \n+(?![-#`])/gu, '$1- ')
      .replace(/ *\n */gu, '\n')
      .replace(/\n{3,}/gu, '\n\n');
  }
  let text = '';
  let ordinary = '';
  let anchor = 0;
  let partIndex = 0;
  for (const part of parts) {
    if (partIndex++ === visiblePart) {
      const prefix =
        foundBlock?.tag === '' ? part.text.slice(0, matchOffset) : '';
      anchor =
        text.length +
        (part.pre
          ? normalize(ordinary).length + prefix.length
          : normalize(ordinary + prefix).length);
    }
    if (!part.pre) {
      ordinary += part.text;
      continue;
    }
    text += normalize(ordinary) + part.text;
    ordinary = '';
  }
  text = (text + normalize(ordinary)).trim();
  if (text.length > windowLimit) {
    limit('characters');
    const start = Math.min(
      Math.max(0, anchor - 2_000),
      text.length - windowLimit,
    );
    const end = start + windowLimit;
    const next = text.indexOf('\n', start);
    const previous = text.lastIndexOf('\n', end);
    const left =
      start > 0 && next >= start && next - start < 1000 ? next + 1 : start;
    const right = end < text.length && end - previous < 1000 ? previous : end;
    // Reopen a clipped pre block so the outline ignores code headings.
    let fence = '';
    for (const match of text.slice(0, left).matchAll(/^(\x60{3,}|~{3,})$/gmu)) {
      if (!fence) fence = match[0];
      else if (match[0].startsWith(fence)) fence = '';
    }
    const opener = fence ? fence + '\n' : '';
    text = (
      opener +
      text.slice(Math.max(left, right - windowLimit + opener.length), right)
    ).toWellFormed();
  }
  const url = new URL(location.href);
  const observedLinks = new Map<string, ObservedLink>();
  text = text.replace(
    /link_ref: ([a-f0-9-]{36})/gu,
    (label: string, ref: string) => {
      const candidate = candidates.get(ref);
      if (candidate === undefined) return label;
      if (observedLinks.size >= 128) return 'use image mode';
      observedLinks.set(ref, candidate);
      return label;
    },
  );
  if (observedLinks.size > 0)
    window.ventriloObservedLinks = {
      source: url.href,
      expires: Date.now() + 120_000,
      links: observedLinks,
    };
  return {
    mode: 'text',
    url: url.href,
    title: Reflect.get(Document.prototype, 'title', document),
    text,
    scope: 'loaded_top_document',
    limited_by: state.limitedBy,
    omitted_subtrees: omitted,
  };
}
