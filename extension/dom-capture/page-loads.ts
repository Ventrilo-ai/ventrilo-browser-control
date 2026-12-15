// Loads that must start in the page's own JavaScript world. Chrome checks a
// load against the Content Security Policy of the world that starts it, and an
// extension's isolated world bypasses the page's: a style an isolated read is
// first to resolve loads its images unchecked, and so does an image
// whose source the isolated world sets. `installPageLoads` runs in the page's
// MAIN world from `bootstrap.ts`, at document_start before any page script,
// and answers four events the isolated world dispatches on the window. Two
// resolve style and layout in the page's world: one queues the read as a
// microtask, which runs with no script on the stack; one reads at once, for
// where Capture cannot wait. One moves the inert source attributes of a
// detached element onto their real names, so the page's world starts its
// load; one focuses an element, because Chrome restyles inside `focus()` for
// whichever world called it. Dispatch is synchronous, so all but the queued
// read are done when dispatchEvent returns. The page's world passes nothing
// back but that it answered a focus: the isolated world reads the outcome from
// the DOM itself, and a load the policy refuses is reported to
// `load-recorder.ts` like any other.
//
// Only the queued read has every refusal reported. Chrome 157 and later sends
// no `securitypolicyviolation` event, report or DevTools issue for a refusal
// whose innermost script frame is an extension's file, in any world, and these
// listeners are one. The load is refused all the same. A call Chrome makes
// with no script running is reported in every version.

// Part of each event's name: a document whose listeners another build
// installed answers only events whose meaning it shares.
const PROTOCOL = '1';

/** Attributes that choose an image's source and how it is requested. */
export const PROBE_IMAGE_ATTRIBUTES = [
  'crossorigin',
  'referrerpolicy',
  'sizes',
  'srcset',
  'src',
] as const;
/** Attributes that choose a <picture> source. */
export const PROBE_SOURCE_ATTRIBUTES = [
  'media',
  'type',
  'width',
  'height',
  'sizes',
  'srcset',
] as const;
// Every attribute the page's world moves, in the order it sets them: what
// chooses a source and how it is requested, then `srcset`, then `src`.
const LAST_SET: readonly string[] = ['srcset', 'src'];
const STARTED_ATTRIBUTES: readonly string[] = Array.from(
  new Set<string>([...PROBE_SOURCE_ATTRIBUTES, ...PROBE_IMAGE_ATTRIBUTES]),
).sort((first, second) => LAST_SET.indexOf(first) - LAST_SET.indexOf(second));

/**
 * The name under which a detached element holds attribute `name`, loading
 * nothing, until the page's world starts it.
 */
export function inertAttribute(name: string): string {
  return `data-ventrilo-probe-${name}`;
}

/** Whether a detached element holds any attribute under its inert name. */
export function holdsInertAttributes(element: Element): boolean {
  return STARTED_ATTRIBUTES.some((name) =>
    Element.prototype.hasAttribute.call(element, inertAttribute(name)),
  );
}

/** The names of the page-world events of one extension namespace. */
export interface PageEventNames {
  /**
   * Queues a read that resolves the document's style and layout as a microtask
   * of the page's world, ahead of any the dispatcher queues afterwards.
   */
  readonly settle: string;
  /** Resolves the document's style and layout before dispatch returns. */
  readonly style: string;
  /** Starts the element its `relatedTarget` names from its inert attributes. */
  readonly start: string;
  /**
   * Focuses the element its `relatedTarget` names, without scrolling, and
   * cancels the event to say the page's world did.
   */
  readonly focus: string;
}

export function pageEventNames(namespace: string): PageEventNames {
  const name = (action: string): string =>
    `ventrilo-page-${action}-${PROTOCOL}${namespace}`;
  return {
    settle: name('settle'),
    style: name('style'),
    start: name('start'),
    focus: name('focus'),
  };
}

/**
 * Answers this extension's page-world events in the window's MAIN world, for
 * the extension namespace `namespace` (see contentRuntimeNamespace). Natives
 * are read now, before any page script runs, so a page cannot replace what
 * the listeners call, and the listeners use no iterator, which a page could.
 * The queued read is bound now too: binding reads the function's own name and
 * length, where a page could later put accessors of its own. Without the
 * natives nothing is installed, and the isolated world sees nothing started.
 * The listeners sit on the window's capture phase, ahead of every listener a
 * page can add, and stop each event there: no page listener
 * for these events runs during Capture's dispatch, to change the page between
 * this listener and Capture's reads or to learn of them. Focusing runs the
 * page's own focus and blur handlers, as focusing from any world does. A page
 * that dispatches these events itself can only have its own elements started
 * or focused, or its layout resolved, which it can do anyway.
 */
export function installPageLoads(namespace: string): void {
  const apply = Reflect.apply;
  const method = (owner: object, name: string): unknown =>
    Object.getOwnPropertyDescriptor(owner, name)?.value;
  const getter = (owner: object, name: string): unknown => {
    const descriptor: unknown = Object.getOwnPropertyDescriptor(owner, name);
    return typeof descriptor === 'object' && descriptor !== null
      ? Reflect.get(descriptor, 'get')
      : undefined;
  };
  const listen = method(EventTarget.prototype, 'addEventListener');
  const stop = method(Event.prototype, 'stopImmediatePropagation');
  const answer = method(Event.prototype, 'preventDefault');
  // HTML and SVG elements each have a focus method of their own.
  const focuses = [
    method(HTMLElement.prototype, 'focus'),
    method(SVGElement.prototype, 'focus'),
  ];
  // Reading the window's scroll position resolves the document's style and
  // layout, and needs no element, which a document may not have yet.
  const scroll = getter(window, 'scrollX');
  const bind = method(Function.prototype, 'bind');
  const queue = method(window, 'queueMicrotask');
  const getAttribute = method(Element.prototype, 'getAttribute');
  const removeAttribute = method(Element.prototype, 'removeAttribute');
  const setAttribute = method(Element.prototype, 'setAttribute');
  const related = getter(MouseEvent.prototype, 'relatedTarget');
  if (
    typeof listen !== 'function' ||
    typeof stop !== 'function' ||
    typeof answer !== 'function' ||
    typeof scroll !== 'function' ||
    typeof bind !== 'function' ||
    typeof queue !== 'function' ||
    typeof getAttribute !== 'function' ||
    typeof removeAttribute !== 'function' ||
    typeof setAttribute !== 'function' ||
    typeof related !== 'function'
  )
    return;
  const page = window;
  // Without a prototype: the native reads the members of its options from
  // the object, and an ordinary one inherits whatever accessors a page puts
  // on Object.prototype, which would learn of each focus or stop it.
  const focusOptions = { __proto__: null, preventScroll: true };
  // Run as a microtask of its own, the bound native resolves style with no
  // script frame on the stack.
  const queuedRead: unknown = apply(bind, scroll, [page]);
  const names = pageEventNames(namespace);
  apply(listen, page, [
    names.focus,
    (event: Event) => {
      try {
        apply(stop, event, []);
        apply(answer, event, []);
        const element: unknown = apply(related, event, []);
        let index = 0;
        while (index < focuses.length) {
          const focus = focuses[index];
          index += 1;
          if (typeof focus !== 'function') continue;
          try {
            apply(focus, element, [focusOptions]);
            return;
          } catch {
            // Not this kind of element; the next kind's method is tried.
          }
        }
      } catch {
        // A page's own dispatch naming no element: nothing is focused.
      }
    },
    true,
  ]);
  apply(listen, page, [
    names.settle,
    (event: Event) => {
      try {
        apply(stop, event, []);
        apply(queue, page, [queuedRead]);
      } catch {
        // Kept from the page's error handlers, as any failure here.
      }
    },
    true,
  ]);
  apply(listen, page, [
    names.style,
    (event: Event) => {
      try {
        apply(stop, event, []);
        apply(scroll, page, []);
      } catch {
        // Kept from the page's error handlers, as any failure here.
      }
    },
    true,
  ]);
  apply(listen, page, [
    names.start,
    (event: Event) => {
      try {
        apply(stop, event, []);
        const element: unknown = apply(related, event, []);
        // Indexed: for-of would call the array iterator, which a page can
        // replace.
        let index = 0;
        while (index < STARTED_ATTRIBUTES.length) {
          const name = STARTED_ATTRIBUTES[index];
          index += 1;
          if (name === undefined) continue;
          const value: unknown = apply(getAttribute, element, [
            inertAttribute(name),
          ]);
          if (typeof value !== 'string') continue;
          // Set first: an inert name still present means not started.
          apply(setAttribute, element, [name, value]);
          apply(removeAttribute, element, [inertAttribute(name)]);
        }
      } catch {
        // Not a mouse event naming an element (a page's own dispatch): there
        // is nothing to start, and the isolated world sees nothing started.
      }
    },
    true,
  ]);
}

/** The page's world, as the isolated world asks it to start loads. */
export interface PageWorld {
  /**
   * Resolves the document's style and layout in the page's world with no
   * script running; the caller awaits the result once, and reads before its
   * next wait. The loads they start are bound by the page's policy, each
   * refusal is reported, and the isolated reads that follow find nothing left
   * to resolve. Page microtasks queued earlier run first, and none between
   * the page's read and the caller's. A document whose page-world listeners
   * are missing (it started before this extension, or called
   * `document.open()`) resolves nothing.
   */
  readonly settleStyle: () => Promise<void>;
  /**
   * The same resolution made before it returns, for a read that cannot wait:
   * between the events of one input, and around the snapshot's own passing
   * changes to the page. The loads are bound by the page's policy, but Chrome
   * 157 and later reports none of the refusals (see above).
   */
  readonly resolveStyle: () => void;
  /**
   * Has the page's world move the element's inert attributes onto their real
   * names, and whether it did: false when its listeners are missing. Only an
   * element that `holdsInertAttributes` has anything to start.
   */
  readonly start: (element: Element) => boolean;
}

// Through the prototype: an element with id="dispatchEvent" takes that name
// on the window ahead of the method.
function dispatch(target: Window, event: Event): boolean {
  return EventTarget.prototype.dispatchEvent.call(target, event);
}

/** The page's world of `target`, for the extension namespace `namespace`. */
export function pageWorld(target: Window, namespace: string): PageWorld {
  const names = pageEventNames(namespace);
  return {
    // Not an async function: the caller's one await must queue its
    // continuation directly behind the page's read. A second step would let a
    // page microtask that an earlier one queued run between them.
    settleStyle: () => {
      dispatch(target, new Event(names.settle));
      return Promise.resolve();
    },
    resolveStyle: () => {
      dispatch(target, new Event(names.style));
    },
    start: (element) => {
      if (!holdsInertAttributes(element)) return false;
      dispatch(target, new MouseEvent(names.start, { relatedTarget: element }));
      return !holdsInertAttributes(element);
    },
  };
}
