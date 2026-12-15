// Reads of a page element's or HTMLDocument's members through their interface
// prototypes.
//
// A <form> exposes its listed controls and images as properties named by their
// `name` and `id`, and an HTMLDocument exposes named elements (`document.body`,
// `document.querySelectorAll`) via [LegacyOverrideBuiltIns]; both replace
// built-in members on the instance: with <input name="matches"> inside,
// `form.matches` is that input, and with <img name="body">, `document.body` is.
// A prototype's accessor or method applied to the node reads the real member
// whatever the page names its elements. Any element or document Capture meets
// goes through these readers, or, for a method without one, through
// `Element.prototype.method.call(element, ...)` / `Document.prototype.method.call(doc, ...)`.
// The serialized page functions (page.ts, text.ts) cannot import values and
// nest readers of the same names. The `capture/page-element-members` lint rule
// reports a direct read across `extension/dom-capture/**/*.ts`.

/** A member of T that is a value, which a prototype accessor reads. */
export type ValueKey<T> = {
  [K in keyof T]-?: T[K] extends (...args: never[]) => unknown ? never : K;
}[keyof T];

export function ofNode<K extends ValueKey<Node>>(node: Node, key: K): Node[K] {
  return Reflect.get(Node.prototype, key, node);
}

export function ofElement<K extends ValueKey<Element>>(
  element: Element,
  key: K,
): Element[K] {
  return Reflect.get(Element.prototype, key, element);
}

export function ofHTMLElement<K extends ValueKey<HTMLElement>>(
  element: HTMLElement,
  key: K,
): HTMLElement[K] {
  return Reflect.get(HTMLElement.prototype, key, element);
}

export function ofDocument<K extends ValueKey<Document>>(
  doc: Document,
  key: K,
): Document[K] {
  return Reflect.get(Document.prototype, key, doc);
}

export function attributeOf(element: Element, name: string): string | null {
  return Element.prototype.getAttribute.call(element, name);
}

export function hasAttribute(element: Element, name: string): boolean {
  return Element.prototype.hasAttribute.call(element, name);
}

export function matchesSelector(element: Element, selectors: string): boolean {
  return Element.prototype.matches.call(element, selectors);
}

export function boundsOf(element: Element): DOMRect {
  return Element.prototype.getBoundingClientRect.call(element);
}

function isShadowRoot(root: Document | ShadowRoot): root is ShadowRoot {
  return typeof ShadowRoot === 'function' && root instanceof ShadowRoot;
}

export function queryAll(
  root: Document | ShadowRoot,
  selectors: string,
): NodeListOf<Element> {
  return isShadowRoot(root)
    ? Reflect.apply<ShadowRoot, [string], NodeListOf<Element>>(
        Reflect.get(ShadowRoot.prototype, 'querySelectorAll'),
        root,
        [selectors],
      )
    : Reflect.apply<Document, [string], NodeListOf<Element>>(
        Reflect.get(Document.prototype, 'querySelectorAll'),
        root,
        [selectors],
      );
}

export function createDocumentElement<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tagName: K,
): HTMLElementTagNameMap[K];
export function createDocumentElement(doc: Document, tagName: string): Element;
export function createDocumentElement(doc: Document, tagName: string): Element {
  return Reflect.apply(Reflect.get(Document.prototype, 'createElement'), doc, [
    tagName,
  ]);
}
