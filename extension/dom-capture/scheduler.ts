import type { SchedulerCommand, SchedulerState } from './messages.ts';

interface ResidentScheduler {
  readonly version: 9;
  readonly build: string;
  readonly retired: boolean;
  /**
   * The ResizeObserver this runtime installed. A runtime of another Ventrilo
   * extension installed later finds it underneath itself (see `stacked`).
   */
  readonly resizeObserver: unknown;
  readonly advance: () => unknown;
  readonly dispose: () => void;
}

/** A rectangle by its edges, in CSS pixels of one document's viewport. */
export interface Edges {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}
/** One side of a root or scroll margin. */
export interface MarginLength {
  readonly value: number;
  readonly percent: boolean;
}
/** Top, right, bottom and left, as the CSS margin shorthand orders them. */
export type Margin = readonly [
  MarginLength,
  MarginLength,
  MarginLength,
  MarginLength,
];
/** An ancestor's clip, on each axis its overflow clips. */
export interface Clip {
  readonly edges: Edges;
  readonly x: boolean;
  readonly y: boolean;
}
/** What decides whether an intersection observer notifies again. */
export interface IntersectionState {
  readonly index: number;
  readonly intersecting: boolean;
  /** Intersection Observer v2 visibility; background computation reports false. */
  readonly visible: boolean;
}
export interface Intersection extends IntersectionState {
  readonly rect: Edges;
  readonly ratio: number;
}
/** The pure parts of the intersection observer's update steps. */
export interface IntersectionRules {
  /** One to four px or % lengths, or null for any other text. */
  readonly parseMargin: (text: string) => Margin | null;
  /**
   * Grows edges by the sum of margins whose percentages all refer to the
   * original edges' size.
   */
  readonly expand: (edges: Edges, margins: readonly Margin[]) => Edges;
  /**
   * The target clipped by each ancestor clip in order, then by the root's
   * clip. A null root means the target cannot intersect: it is not rendered
   * or not in the root's containing block chain. As in Chrome, a target is
   * intersecting only at or above the first threshold.
   */
  readonly intersect: (
    target: Edges,
    clips: readonly Clip[],
    root: Edges | null,
    thresholds: readonly number[],
  ) => Intersection;
  /** The index of the first threshold above the ratio, or their count. */
  readonly thresholdIndex: (
    thresholds: readonly number[],
    ratio: number,
  ) => number;
  /** The notification state of an entry the browser computed. */
  readonly stateOf: (
    thresholds: readonly number[],
    intersecting: boolean,
    ratio: number,
    visible: boolean,
  ) => IntersectionState;
  /** Whether a new state is delivered; null is a target never computed. */
  readonly changed: (
    previous: IntersectionState | null,
    next: IntersectionState,
  ) => boolean;
}

// Serialized into MAIN. All runtime dependencies must stay inside this function.
export async function runPageScheduler(
  command: SchedulerCommand,
  build: string,
  namespace: string,
): Promise<unknown> {
  // Each extension's own page slot; see contentRuntimeNamespace.
  const slot = `ventriloAnimationScheduler${namespace}`;
  // Pure rules with no page, extension or closure state, so
  // tests/dom-capture/intersection.test.ts can run this function's own source.
  function intersectionRules(): IntersectionRules {
    const marginLength = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|%)$/iu;
    function parseMargin(text: string): Margin | null {
      const parts = text.trim().split(/\s+/u);
      if (parts.length > 4) return null;
      const lengths: MarginLength[] = [];
      for (const part of parts) {
        const match = marginLength.exec(part);
        const value = Number(match?.[1]);
        if (match === null || !Number.isFinite(value)) return null;
        lengths.push({ value, percent: match[2] === '%' });
      }
      const [top, right = top, bottom = top, left = right] = lengths;
      if (
        top === undefined ||
        right === undefined ||
        bottom === undefined ||
        left === undefined
      )
        return null;
      return [top, right, bottom, left];
    }
    function resolve(length: MarginLength, basis: number): number {
      return length.percent ? (length.value * basis) / 100 : length.value;
    }
    function expand(edges: Edges, margins: readonly Margin[]): Edges {
      const width = edges.right - edges.left;
      const height = edges.bottom - edges.top;
      let { left, top, right, bottom } = edges;
      for (const [above, after, below, before] of margins) {
        left -= resolve(before, width);
        top -= resolve(above, height);
        right += resolve(after, width);
        bottom += resolve(below, height);
      }
      return { left, top, right, bottom };
    }
    // Edge-inclusive, so touching edges and zero-area rectangles intersect.
    function clip(rect: Edges, by: Clip): Edges | null {
      const left = by.x ? Math.max(rect.left, by.edges.left) : rect.left;
      const right = by.x ? Math.min(rect.right, by.edges.right) : rect.right;
      const top = by.y ? Math.max(rect.top, by.edges.top) : rect.top;
      const bottom = by.y
        ? Math.min(rect.bottom, by.edges.bottom)
        : rect.bottom;
      return right < left || bottom < top ? null : { left, top, right, bottom };
    }
    function area(edges: Edges): number {
      return (edges.right - edges.left) * (edges.bottom - edges.top);
    }
    function thresholdIndex(
      thresholds: readonly number[],
      ratio: number,
    ): number {
      const index = thresholds.findIndex((threshold) => threshold > ratio);
      return index === -1 ? thresholds.length : index;
    }
    function intersect(
      target: Edges,
      clips: readonly Clip[],
      root: Edges | null,
      thresholds: readonly number[],
    ): Intersection {
      const outside: Intersection = {
        intersecting: false,
        rect: { left: 0, top: 0, right: 0, bottom: 0 },
        ratio: 0,
        index: 0,
        visible: false,
      };
      if (root === null) return outside;
      let rect: Edges | null = target;
      for (const by of [...clips, { edges: root, x: true, y: true }]) {
        rect = clip(rect, by);
        if (rect === null) return outside;
      }
      const targetArea = area(target);
      // A zero-area target that touches the root counts as wholly visible.
      const ratio = targetArea > 0 ? Math.min(1, area(rect) / targetArea) : 1;
      const index = thresholdIndex(thresholds, ratio);
      return { intersecting: index > 0, rect, ratio, index, visible: false };
    }
    function stateOf(
      thresholds: readonly number[],
      intersecting: boolean,
      ratio: number,
      visible: boolean,
    ): IntersectionState {
      return {
        index: intersecting ? thresholdIndex(thresholds, ratio) : 0,
        intersecting,
        visible,
      };
    }
    function changed(
      previous: IntersectionState | null,
      next: IntersectionState,
    ): boolean {
      return (
        previous?.index !== next.index ||
        previous.intersecting !== next.intersecting ||
        previous.visible !== next.visible
      );
    }
    return {
      parseMargin,
      expand,
      intersect,
      thresholdIndex,
      stateOf,
      changed,
    };
  }
  function isController(value: unknown): value is ResidentScheduler {
    return (
      typeof value === 'object' &&
      value !== null &&
      'version' in value &&
      value.version === 9 &&
      'build' in value &&
      typeof value.build === 'string' &&
      'retired' in value &&
      typeof value.retired === 'boolean' &&
      'resizeObserver' in value &&
      'advance' in value &&
      typeof value.advance === 'function' &&
      'dispose' in value &&
      typeof value.dispose === 'function'
    );
  }

  function install(): ResidentScheduler {
    type NativeName =
      | 'requestAnimationFrame'
      | 'cancelAnimationFrame'
      | 'ResizeObserver'
      | 'IntersectionObserver';
    const nativeNames: readonly NativeName[] = [
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'ResizeObserver',
      'IntersectionObserver',
    ];
    const originalDescriptors: Record<
      NativeName,
      PropertyDescriptor | undefined
    > = {
      requestAnimationFrame: Object.getOwnPropertyDescriptor(
        window,
        'requestAnimationFrame',
      ),
      cancelAnimationFrame: Object.getOwnPropertyDescriptor(
        window,
        'cancelAnimationFrame',
      ),
      ResizeObserver: Object.getOwnPropertyDescriptor(window, 'ResizeObserver'),
      IntersectionObserver: Object.getOwnPropertyDescriptor(
        window,
        'IntersectionObserver',
      ),
    };
    const installedDescriptors: Record<
      NativeName,
      PropertyDescriptor | undefined
    > = {
      requestAnimationFrame: undefined,
      cancelAnimationFrame: undefined,
      ResizeObserver: undefined,
      IntersectionObserver: undefined,
    };
    const originalRequest = window.requestAnimationFrame.bind(window);
    const originalCancel = window.cancelAnimationFrame.bind(window);
    // Reading the window's scroll position resolves style and layout. Queued
    // as a microtask it runs with no script on the stack, so Chrome reports a
    // load the page's policy then refuses: from Chrome 157 it reports none
    // that a read under this file's own frames causes, and the snapshot would
    // go on to read that address (see page-loads.ts). Each read below that
    // follows page callbacks waits for one first.
    const scrollPosition = Object.getOwnPropertyDescriptor(
      window,
      'scrollX',
    )?.get?.bind(window);
    const queueTask = window.queueMicrotask.bind(window);
    function settleStyle(): Promise<void> {
      if (scrollPosition !== undefined) queueTask(scrollPosition);
      return Promise.resolve();
    }
    const NativeResizeObserver = window.ResizeObserver;
    // Another Ventrilo extension's runtime is already underneath this one, so
    // its hidden-document resize deliveries reach this runtime as native
    // batches. They prompt a fresh measurement instead (see deliverNative).
    const stacked = Object.getOwnPropertyNames(window).some((name) => {
      if (
        name === slot ||
        !/^ventriloAnimationScheduler(?::[a-p]{32})?$/u.test(name)
      )
        return false;
      const other: unknown = Object.getOwnPropertyDescriptor(
        window,
        name,
      )?.value;
      return (
        typeof other === 'object' &&
        other !== null &&
        'resizeObserver' in other &&
        other.resizeObserver === NativeResizeObserver
      );
    });
    const NativeIntersectionObserver = window.IntersectionObserver;
    const NativeRect = window.DOMRectReadOnly;
    // Read before page code at document_start. A runtime installed later on a
    // page that removed reportError still counts errors without reporting them.
    const reportPageError =
      typeof window.reportError === 'function'
        ? window.reportError.bind(window)
        : null;
    const intersectionEntryPrototype: object =
      window.IntersectionObserverEntry.prototype;
    const topLevel = window === window.top;
    const rules = intersectionRules();
    const getStyle = window.getComputedStyle.bind(window);
    const ofNode = <K extends keyof Node>(node: Node, key: K): Node[K] =>
      Reflect.get(Node.prototype, key, node);
    const ofElement = <K extends keyof Element>(
      element: Element,
      key: K,
    ): Element[K] => Reflect.get(Element.prototype, key, element);
    const ofDocument = <K extends keyof Document>(
      doc: Document,
      key: K,
    ): Document[K] => Reflect.get(Document.prototype, key, doc);
    const isDocumentHidden = (): boolean => ofDocument(document, 'hidden');
    const elementBounds = (element: Element): DOMRect =>
      Element.prototype.getBoundingClientRect.call(element);
    const elementClientRects = (element: Element): DOMRectList =>
      Element.prototype.getClientRects.call(element);
    const elementQueryImages = (
      element: Element,
    ): NodeListOf<HTMLImageElement> =>
      Reflect.apply<Element, [string], NodeListOf<HTMLImageElement>>(
        Reflect.get(Element.prototype, 'querySelectorAll'),
        element,
        ['img'],
      );
    const elementBrand: unknown = Object.getOwnPropertyDescriptor(
      Element.prototype,
      'hasAttribute',
    )?.value;
    const pending = new Map<number, FrameRequestCallback>();
    const registry: WeakRef<PageResizeObserver>[] = [];
    let hidden = isDocumentHidden();
    let advancing = false;
    let resizeCursor = 0;
    let phaseCursor = 0;
    let exhausted: string | null = null;
    let retired = false;
    let disposalFailure: AggregateError | undefined;

    interface Observation {
      /** The target, held weakly as a native observer holds it. */
      readonly reference: WeakRef<Element>;
      readonly box: ResizeObserverBoxOptions;
      last: string | null;
      /**
       * Suppress the next native delivery if its size matches `last`, set only
       * after background synthesis or a native-observer handoff renewal.
       */
      dedupe: boolean;
      issue: string | null;
    }
    interface ObserverRecord {
      readonly callback: ResizeObserverCallback;
      /** Each observed target's state; replaced when tracking is cleared. */
      observations: WeakMap<Element, Observation>;
      /** The observed targets in observation order, held weakly. */
      readonly references: Set<WeakRef<Element>>;
      native: ResizeObserver;
      generation: number;
      registered: boolean;
      /**
       * Whether background synthesis or a dropped hidden batch left the native
       * observer out of sync with what the page received, requiring renewal on
       * visibility handoff.
       */
      needsRefresh: boolean;
    }
    interface Delivery {
      readonly observer: PageResizeObserver;
      readonly entries: {
        readonly entry: ResizeObserverEntry;
        readonly observation: Observation;
        readonly key: string;
      }[];
    }
    let queuedResizes: readonly Delivery[] = [];
    const records = new WeakMap<PageResizeObserver, ObserverRecord>();
    // A native observer holds its targets weakly, so the wrapper does too: a
    // target the page drops is collected and leaves its observer's targets.
    const collectedResizeTargets = new FinalizationRegistry<{
      readonly references: Set<WeakRef<Element>>;
      readonly reference: WeakRef<Element>;
    }>((held) => {
      held.references.delete(held.reference);
    });
    class UnsupportedResizeError extends Error {}

    function liveObservers(): PageResizeObserver[] {
      const live: PageResizeObserver[] = [];
      for (let index = registry.length - 1; index >= 0; index--) {
        const observer = registry[index]?.deref();
        if (observer === undefined) {
          registry.splice(index, 1);
          continue;
        }
        const record = recordFor(observer);
        if (record.references.size === 0) {
          record.registered = false;
          registry.splice(index, 1);
        } else live.push(observer);
      }
      return live.reverse();
    }
    function recordFor(observer: PageResizeObserver): ObserverRecord {
      const record = records.get(observer);
      if (record === undefined)
        throw new TypeError('Invalid ResizeObserver receiver.');
      return record;
    }
    /** The record's live targets; references to collected ones are dropped. */
    function resizeTargets(
      record: ObserverRecord,
    ): { readonly target: Element; readonly observation: Observation }[] {
      const targets: {
        readonly target: Element;
        readonly observation: Observation;
      }[] = [];
      for (const reference of record.references) {
        const target = reference.deref();
        const observation =
          target === undefined ? undefined : record.observations.get(target);
        if (target === undefined || observation === undefined)
          record.references.delete(reference);
        else targets.push({ target, observation });
      }
      return targets;
    }
    function trackResizeTarget(
      record: ObserverRecord,
      target: Element,
      box: ResizeObserverBoxOptions,
    ): void {
      const existing = record.observations.get(target);
      const reference = existing?.reference ?? new WeakRef(target);
      record.observations.set(target, {
        reference,
        box,
        last: null,
        dedupe: false,
        issue: null,
      });
      if (existing !== undefined) return;
      record.references.add(reference);
      collectedResizeTargets.register(
        target,
        { references: record.references, reference },
        reference,
      );
    }
    function untrackResizeTarget(
      record: ObserverRecord,
      target: Element,
    ): boolean {
      const observation = record.observations.get(target);
      if (observation === undefined) return false;
      record.observations.delete(target);
      record.references.delete(observation.reference);
      collectedResizeTargets.unregister(observation.reference);
      return true;
    }
    function untrackResizeTargets(record: ObserverRecord): void {
      for (const reference of record.references)
        collectedResizeTargets.unregister(reference);
      record.references.clear();
      record.observations = new WeakMap();
    }
    function isElement(value: unknown): value is Element {
      if (typeof elementBrand !== 'function')
        throw new Error('Native element validation is unavailable.');
      // Native brand validation also accepts elements from another same-origin realm.
      Reflect.apply(elementBrand, value, ['']);
      return true;
    }
    function isElementQuietly(value: unknown): value is Element {
      try {
        return isElement(value);
      } catch {
        return false;
      }
    }
    function isCallback(value: unknown): value is ResizeObserverCallback {
      return typeof value === 'function';
    }
    function observedBox(options: unknown): ResizeObserverBoxOptions {
      if (options === undefined || options === null) return 'content-box';
      if (typeof options !== 'object' && typeof options !== 'function')
        throw new TypeError('ResizeObserver options must be a dictionary.');
      const raw: unknown = Reflect.get(options, 'box');
      if (raw === undefined) return 'content-box';
      if (typeof raw === 'symbol')
        throw new TypeError('A resize box cannot be a symbol.');
      const box: unknown = Reflect.apply(String, undefined, [raw]);
      if (
        box !== 'content-box' &&
        box !== 'border-box' &&
        box !== 'device-pixel-content-box'
      )
        throw new TypeError('Invalid ResizeObserver box option.');
      return box;
    }
    function sizeKey(
      entry: ResizeObserverEntry,
      box: ResizeObserverBoxOptions,
    ): string {
      let sizes = entry.contentBoxSize;
      if (box === 'border-box') sizes = entry.borderBoxSize;
      if (box === 'device-pixel-content-box')
        sizes = entry.devicePixelContentBoxSize;
      const size = sizes[0];
      if (size === undefined)
        throw new Error('A resize entry has no observed box.');
      return `${String(size.inlineSize)},${String(size.blockSize)}`;
    }
    function releaseResizes(): Error[] {
      const failures: Error[] = [];
      for (const observer of liveObservers()) {
        try {
          if (recordFor(observer).needsRefresh) refreshNative(observer);
        } catch (cause) {
          failures.push(
            new Error('Could not renew page runtime resize observer.', {
              cause,
            }),
          );
        }
        try {
          clearResizeTracking(observer);
        } catch (cause) {
          failures.push(
            new Error('Could not clear page runtime resize tracking.', {
              cause,
            }),
          );
        }
      }
      registry.length = 0;
      return failures;
    }
    function exhaust(reason: string): void {
      if (exhausted !== null) return;
      exhausted = reason;
      queuedResizes = [];
      for (const failure of [...releaseResizes(), ...releaseIntersections()])
        reportPageError?.(failure);
    }
    function refreshNative(observer: PageResizeObserver): void {
      const record = recordFor(observer);
      record.native.disconnect();
      record.generation++;
      record.needsRefresh = false;
      const generation = record.generation;
      record.native = new NativeResizeObserver((entries) => {
        deliverNative(observer, entries, generation);
      });
      for (const { target, observation } of resizeTargets(record)) {
        observation.dedupe = observation.last !== null;
        record.native.observe(target, { box: observation.box });
      }
    }
    function synchronizeVisibility(): void {
      if (retired) return;
      const current = isDocumentHidden();
      if (current === hidden) return;
      hidden = current;
      queuedResizes = [];
      quietIntersections = 0;
      awaitedImages.clear();
      if (hidden) return;
      // Renew only observers whose native state diverged while hidden.
      if (exhausted === null) {
        for (const observer of liveObservers()) {
          if (recordFor(observer).needsRefresh) refreshNative(observer);
        }
      }
      for (const observer of liveIntersectionObservers())
        handOffIntersections(observer);
    }
    // A hidden batch from the runtime underneath is a prompt, not a
    // measurement: that runtime may be retired or exhausted and forwarding
    // stale native batches, or may deliver a batch it queued before this
    // runtime's own newer delivery. Re-measure the batch's targets now and drop
    // this runtime's queued entries for them, so sizes never go backwards.
    function deliverStacked(
      observer: PageResizeObserver,
      record: ObserverRecord,
      entries: readonly ResizeObserverEntry[],
    ): void {
      synchronizeVisibility();
      const targets = new Set(entries.map((entry) => entry.target));
      queuedResizes = queuedResizes
        .map((delivery) =>
          delivery.observer === observer
            ? {
                observer,
                entries: delivery.entries.filter(
                  (item) => !targets.has(item.entry.target),
                ),
              }
            : delivery,
        )
        .filter((delivery) => delivery.entries.length > 0);
      const current: ResizeObserverEntry[] = [];
      for (const target of targets) {
        const observation = record.observations.get(target);
        if (observation === undefined) continue;
        const fresh = changedEntry(target, observation);
        if (fresh === null) continue;
        observation.last = fresh.key;
        observation.dedupe = true;
        current.push(fresh.entry);
      }
      if (current.length > 0) record.callback.call(observer, current, observer);
    }
    function deliverNative(
      observer: PageResizeObserver,
      entries: ResizeObserverEntry[],
      generation: number,
    ): void {
      const record = recordFor(observer);
      if (generation !== record.generation) return;
      if (retired) {
        record.callback.call(observer, entries, observer);
        return;
      }
      if (exhausted !== null) {
        record.callback.call(observer, entries, observer);
        return;
      }
      if (isDocumentHidden()) {
        record.needsRefresh = true;
        if (stacked) deliverStacked(observer, record, entries);
        return;
      }
      if (hidden) {
        synchronizeVisibility();
        if (generation !== record.generation) return;
      }
      const changed: ResizeObserverEntry[] = [];
      for (const entry of entries) {
        const observation = record.observations.get(entry.target);
        if (observation === undefined) {
          changed.push(entry);
          continue;
        }
        observation.issue = null;
        const key = sizeKey(entry, observation.box);
        const shouldDedupe = observation.dedupe;
        observation.dedupe = false;
        if (shouldDedupe && key === observation.last) continue;
        observation.last = key;
        changed.push(entry);
      }
      if (changed.length > 0) record.callback.call(observer, changed, observer);
    }
    class PageResizeObserver implements ResizeObserver {
      constructor(callback: unknown) {
        if (!isCallback(callback))
          throw new TypeError('Resize callbacks must be callable.');
        records.set(this, {
          callback,
          observations: new WeakMap(),
          references: new Set(),
          native: new NativeResizeObserver((entries) => {
            deliverNative(this, entries, 0);
          }),
          generation: 0,
          registered: false,
          needsRefresh: false,
        });
      }
      observe(target: unknown, options?: unknown): void {
        const record = recordFor(this);
        if (retired || exhausted !== null) {
          clearResizeTracking(this);
          Reflect.apply(record.native.observe.bind(record.native), undefined, [
            target,
            options,
          ]);
          return;
        }
        if (!isElement(target))
          throw new TypeError('A resize target must be an Element.');
        const box = observedBox(options);
        if (hidden && !isDocumentHidden()) synchronizeVisibility();
        if (record.observations.get(target)?.box === box) {
          record.native.observe(target, { box });
          return;
        }
        // Check budgets before the native call: exhaustion can renew a diverged
        // native observer, which would drop a target observed before renewal.
        // Collected targets leave through finalization; at the limit they are
        // pruned first, so only live targets count against it.
        const count = (prune: boolean) =>
          liveObservers().reduce(
            (total, observer) =>
              total +
              (prune
                ? resizeTargets(recordFor(observer)).length
                : recordFor(observer).references.size),
            0,
          );
        if (
          !record.observations.has(target) &&
          count(false) >= 4096 &&
          count(true) >= 4096
        ) {
          exhaust('Page runtime exceeded 4096 observed resize targets.');
          record.native.observe(target, { box });
          return;
        }
        if (!record.registered && liveObservers().length >= 256) {
          // An observer whose targets were all collected leaves the registry
          // once they are pruned, as the target limit prunes them.
          for (const observer of liveObservers())
            resizeTargets(recordFor(observer));
          if (liveObservers().length >= 256) {
            exhaust('Page runtime exceeded 256 active resize observers.');
            record.native.observe(target, { box });
            return;
          }
        }
        record.native.observe(target, { box });
        cancelQueued(this);
        trackResizeTarget(record, target, box);
        if (!record.registered) {
          registry.push(new WeakRef(this));
          record.registered = true;
        }
      }
      unobserve(target: unknown): void {
        const record = recordFor(this);
        if (retired || exhausted !== null) {
          clearResizeTracking(this);
          Reflect.apply(
            record.native.unobserve.bind(record.native),
            undefined,
            [target],
          );
          return;
        }
        if (!isElement(target))
          throw new TypeError('A resize target must be an Element.');
        if (hidden && !isDocumentHidden()) synchronizeVisibility();
        record.native.unobserve(target);
        if (!untrackResizeTarget(record, target)) return;
        cancelQueued(this);
      }
      disconnect(): void {
        const record = recordFor(this);
        record.native.disconnect();
        record.needsRefresh = false;
        if (retired || exhausted !== null) {
          clearResizeTracking(this);
          return;
        }
        untrackResizeTargets(record);
        cancelQueued(this);
      }
    }

    function pixels(value: string): number {
      if (!/^\d+(?:\.\d+)?px$/u.test(value))
        throw new UnsupportedResizeError('unresolved layout dimensions');
      return Number.parseFloat(value);
    }
    function entryFor(
      target: Element,
      rect: DOMRectReadOnly,
      borderWidth: number,
      borderHeight: number,
    ): ResizeObserverEntry {
      const entry = {
        target,
        contentRect: rect,
        contentBoxSize: Object.freeze([
          Object.freeze({ inlineSize: rect.width, blockSize: rect.height }),
        ]),
        borderBoxSize: Object.freeze([
          Object.freeze({ inlineSize: borderWidth, blockSize: borderHeight }),
        ]),
        get devicePixelContentBoxSize(): readonly ResizeObserverSize[] {
          throw new Error(
            'Background resize delivery cannot provide native device-pixel box sizes.',
          );
        },
      };
      Object.setPrototypeOf(entry, ResizeObserverEntry.prototype);
      return Object.freeze(entry);
    }
    function parentOf(target: Element): Element | null {
      const slot = ofElement(target, 'assignedSlot');
      if (slot !== null) return slot;
      const parent = ofNode(target, 'parentElement');
      if (parent !== null) return parent;
      const root = Node.prototype.getRootNode.call(target);
      return root instanceof ShadowRoot ? root.host : null;
    }
    function measuredResize(
      target: Element,
      box: ResizeObserverBoxOptions,
    ): ResizeObserverEntry {
      if (
        !(target instanceof HTMLElement) ||
        ofNode(target, 'ownerDocument') !== document
      )
        throw new UnsupportedResizeError('non-HTML or foreign-document layout');
      if (box === 'device-pixel-content-box')
        throw new UnsupportedResizeError('device-pixel layout observations');
      const style = getStyle(target);
      const rects = elementClientRects(target);
      const replaced =
        target instanceof HTMLImageElement ||
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target instanceof HTMLVideoElement ||
        target instanceof HTMLCanvasElement ||
        target instanceof HTMLIFrameElement ||
        (target instanceof HTMLAudioElement && target.controls) ||
        target instanceof HTMLEmbedElement;
      if (rects.length === 0)
        return entryFor(target, new DOMRectReadOnly(0, 0, 0, 0), 0, 0);
      if (style.display === 'inline' && target instanceof HTMLObjectElement)
        throw new UnsupportedResizeError('inline embedded-content layout');
      if (style.display === 'inline' && !replaced)
        return entryFor(target, new DOMRectReadOnly(0, 0, 0, 0), 0, 0);
      if (rects.length !== 1)
        throw new UnsupportedResizeError('fragmented layout');
      if (style.writingMode !== 'horizontal-tb')
        throw new UnsupportedResizeError('vertical writing modes');
      if (style.boxSizing !== 'content-box' && style.boxSizing !== 'border-box')
        throw new UnsupportedResizeError('unsupported box sizing');
      if (style.scrollbarGutter !== 'auto')
        throw new UnsupportedResizeError('reserved scrollbar gutters');
      if (
        style.scrollbarWidth !== 'none' &&
        (/^(?:scroll|auto)$/u.test(style.overflowY) ||
          /^(?:scroll|auto)$/u.test(style.overflowX))
      )
        throw new UnsupportedResizeError('scrollbar-dependent box geometry');
      let ancestor: Element | null = target;
      while (ancestor !== null) {
        const ancestorStyle = getStyle(ancestor);
        if (
          (ancestorStyle.columnCount !== 'auto' &&
            ancestorStyle.columnCount !== '1') ||
          ancestorStyle.columnWidth !== 'auto'
        )
          throw new UnsupportedResizeError('multi-column layout');
        ancestor = parentOf(ancestor);
      }
      const left = pixels(style.paddingLeft),
        top = pixels(style.paddingTop);
      const horizontal =
        left +
        pixels(style.paddingRight) +
        pixels(style.borderLeftWidth) +
        pixels(style.borderRightWidth);
      const vertical =
        top +
        pixels(style.paddingBottom) +
        pixels(style.borderTopWidth) +
        pixels(style.borderBottomWidth);
      let width = pixels(style.width),
        height = pixels(style.height);
      if (style.boxSizing === 'border-box') {
        width = Math.max(0, width - horizontal);
        height = Math.max(0, height - vertical);
      }
      return entryFor(
        target,
        new DOMRectReadOnly(left, top, width, height),
        width + horizontal,
        height + vertical,
      );
    }
    // Intersection notifications. While the document is visible, a native
    // observer computes and delivers them; while it is hidden, advance()
    // computes the same update steps from layout. Both paths pass one
    // per-target notification state, so neither repeats nor contradicts what
    // the page already received.
    interface Sighting {
      /** The target, held weakly as a native observer holds it. */
      readonly reference: WeakRef<Element>;
      /** The latest state queued or delivered: the update steps' previous state. */
      last: IntersectionState | null;
      /** The latest state the page received. */
      seen: IntersectionState | null;
      /**
       * Suppress the next native delivery if its state matches `last`, set only
       * after background synthesis or a native-observer handoff renewal.
       */
      dedupe: boolean;
      /** When advance() last computed this target, for the observer's delay. */
      updated: number;
    }
    interface QueuedIntersection {
      readonly entry: IntersectionObserverEntry;
      readonly sighting: Sighting;
      readonly state: IntersectionState;
    }
    interface IntersectionRecord {
      readonly callback: IntersectionObserverCallback;
      /** Normalized construction options, except the root the native observer holds. */
      readonly options: {
        readonly rootMargin: string;
        readonly scrollMargin: string;
        readonly threshold: readonly number[];
        readonly delay: unknown;
        readonly trackVisibility: unknown;
      };
      readonly margin: Margin | null;
      readonly scrollMargin: Margin | null;
      readonly delay: number;
      /** Each observed target's state; replaced when tracking is cleared. */
      sightings: WeakMap<Element, Sighting>;
      /** The observed targets in observation order, held weakly. */
      readonly references: Set<WeakRef<Element>>;
      native: IntersectionObserver;
      generation: number;
      registered: boolean;
      queue: QueuedIntersection[];
      /** The page received entries its native observer did not compute. */
      synthesized: boolean;
    }
    interface LayoutFacts {
      readonly position: string;
      /** Establishes a containing block for fixed-position descendants. */
      readonly containsFixed: boolean;
      /** The padding box on each axis its overflow or paint containment clips. */
      readonly clip: Clip | null;
      readonly scrolls: boolean;
    }
    let intersectionRegistry: WeakRef<PageIntersectionObserver>[] = [];
    const intersectionRecords = new WeakMap<
      PageIntersectionObserver,
      IntersectionRecord
    >();
    // An upper bound: a collected target is counted until its finalization or
    // the next pruning pass. Every decrement removes a reference, so none repeats.
    let intersectionTargets = 0;
    // A native observer holds its targets weakly, so the wrapper does too: a
    // target the page drops is collected and leaves the count.
    const collectedIntersectionTargets = new FinalizationRegistry<{
      readonly references: Set<WeakRef<Element>>;
      readonly reference: WeakRef<Element>;
    }>((held) => {
      if (held.references.delete(held.reference)) intersectionTargets--;
    });
    let intersectionCursor = 0;
    // Consecutive computed targets without a change; a full quiet pass ends pending work.
    let quietIntersections = 0;

    function liveIntersectionObservers(): PageIntersectionObserver[] {
      const live: PageIntersectionObserver[] = [];
      const kept: WeakRef<PageIntersectionObserver>[] = [];
      for (const reference of intersectionRegistry) {
        const observer = reference.deref();
        if (observer === undefined) continue;
        const record = intersectionRecordFor(observer);
        if (record.references.size === 0) {
          record.registered = false;
          continue;
        }
        kept.push(reference);
        live.push(observer);
      }
      intersectionRegistry = kept;
      return live;
    }
    function intersectionRecordFor(
      observer: PageIntersectionObserver,
    ): IntersectionRecord {
      const record = intersectionRecords.get(observer);
      if (record === undefined)
        throw new TypeError('Invalid IntersectionObserver receiver.');
      return record;
    }
    /** The record's live targets; references to collected ones are dropped. */
    function observedTargets(record: IntersectionRecord): Element[] {
      const targets: Element[] = [];
      for (const reference of record.references) {
        const target = reference.deref();
        if (target !== undefined) targets.push(target);
        else if (record.references.delete(reference)) intersectionTargets--;
      }
      return targets;
    }
    function trackIntersectionTarget(
      record: IntersectionRecord,
      target: Element,
    ): void {
      const reference = new WeakRef(target);
      record.sightings.set(target, {
        reference,
        last: null,
        seen: null,
        dedupe: false,
        updated: -Infinity,
      });
      record.references.add(reference);
      collectedIntersectionTargets.register(
        target,
        { references: record.references, reference },
        reference,
      );
      intersectionTargets++;
    }
    function isIntersectionCallback(
      value: unknown,
    ): value is IntersectionObserverCallback {
      return typeof value === 'function';
    }
    function isDocument(node: Element | Document): node is Document {
      return ofNode(node, 'nodeType') === Node.DOCUMENT_NODE;
    }
    function nativeIntersections(
      observer: PageIntersectionObserver,
      options: unknown,
      generation: number,
    ): IntersectionObserver {
      // The native constructor validates and normalizes the page's options.
      const native: unknown = Reflect.construct(NativeIntersectionObserver, [
        (entries: IntersectionObserverEntry[]) => {
          deliverNativeIntersections(observer, entries, generation);
        },
        options,
      ]);
      if (!(native instanceof NativeIntersectionObserver))
        throw new TypeError(
          'The native IntersectionObserver did not construct.',
        );
      return native;
    }
    // A fresh native observer has no previous state, so it computes every
    // target again; acceptNative() passes only what the page has not seen.
    function renewIntersections(observer: PageIntersectionObserver): void {
      const record = intersectionRecordFor(observer);
      const root = record.native.root;
      record.native.disconnect();
      record.generation++;
      record.native = nativeIntersections(
        observer,
        { ...record.options, threshold: [...record.options.threshold], root },
        record.generation,
      );
      record.synthesized = false;
      for (const target of observedTargets(record)) {
        const sighting = record.sightings.get(target);
        if (sighting !== undefined) sighting.dedupe = sighting.last !== null;
        record.native.observe(target);
      }
    }
    function handOffIntersections(observer: PageIntersectionObserver): void {
      const record = intersectionRecordFor(observer);
      // Undelivered background entries are dropped; the page keeps what it received.
      for (const item of record.queue) item.sighting.last = item.sighting.seen;
      record.queue = [];
      if (record.synthesized) renewIntersections(observer);
    }
    function clearIntersectionTracking(
      observer: PageIntersectionObserver,
    ): void {
      const record = intersectionRecordFor(observer);
      untrackIntersectionTargets(record);
      record.registered = false;
    }
    function untrackIntersectionTargets(record: IntersectionRecord): void {
      intersectionTargets -= record.references.size;
      for (const reference of record.references)
        collectedIntersectionTargets.unregister(reference);
      // Cleared in place, so a pending finalization finds nothing to count.
      record.references.clear();
      record.sightings = new WeakMap();
      record.queue = [];
    }
    // Retirement and exhaustion leave each native observer serving the page
    // unfiltered. One that the page outran in the background starts afresh,
    // so a stale native state cannot hide the next real change.
    function releaseIntersections(): Error[] {
      const failures: Error[] = [];
      for (const observer of liveIntersectionObservers()) {
        try {
          if (intersectionRecordFor(observer).synthesized)
            renewIntersections(observer);
        } catch (cause) {
          failures.push(
            new Error('Could not renew page runtime intersection observer.', {
              cause,
            }),
          );
        }
        try {
          clearIntersectionTracking(observer);
        } catch (cause) {
          failures.push(
            new Error('Could not clear page runtime intersection tracking.', {
              cause,
            }),
          );
        }
      }
      intersectionRegistry = [];
      intersectionTargets = 0;
      return failures;
    }
    function acceptNative(
      record: IntersectionRecord,
      entries: readonly IntersectionObserverEntry[],
    ): IntersectionObserverEntry[] {
      const accepted: IntersectionObserverEntry[] = [];
      for (const entry of entries) {
        const sighting = record.sightings.get(entry.target);
        if (sighting === undefined) {
          accepted.push(entry);
          continue;
        }
        const state = rules.stateOf(
          record.options.threshold,
          entry.isIntersecting,
          entry.intersectionRatio,
          Reflect.get(entry, 'isVisible') === true,
        );
        const shouldDedupe = sighting.dedupe;
        sighting.dedupe = false;
        if (shouldDedupe && !rules.changed(sighting.last, state)) continue;
        sighting.last = state;
        sighting.seen = state;
        if (record.queue.length > 0)
          record.queue = record.queue.filter(
            (item) => item.sighting !== sighting,
          );
        accepted.push(entry);
      }
      return accepted;
    }
    function deliverNativeIntersections(
      observer: PageIntersectionObserver,
      entries: IntersectionObserverEntry[],
      generation: number,
    ): void {
      const record = intersectionRecordFor(observer);
      if (generation !== record.generation) return;
      if (retired || exhausted !== null) {
        record.callback.call(observer, entries, observer);
        return;
      }
      // A batch that precedes the visibility event may come from a native
      // observer the hand-off replaces.
      if (!isDocumentHidden()) synchronizeVisibility();
      if (generation !== record.generation) return;
      const accepted = acceptNative(record, entries);
      if (accepted.length > 0)
        record.callback.call(observer, accepted, observer);
    }
    class PageIntersectionObserver implements IntersectionObserver {
      constructor(callback: unknown, options?: unknown) {
        if (!isIntersectionCallback(callback))
          throw new TypeError('Intersection callbacks must be callable.');
        const native = nativeIntersections(this, options, 0);
        const delay: unknown = Reflect.get(native, 'delay');
        intersectionRecords.set(this, {
          callback,
          options: {
            rootMargin: native.rootMargin,
            scrollMargin: native.scrollMargin,
            threshold: [...native.thresholds],
            delay,
            trackVisibility: Reflect.get(native, 'trackVisibility'),
          },
          margin: rules.parseMargin(native.rootMargin),
          scrollMargin: rules.parseMargin(native.scrollMargin),
          delay: typeof delay === 'number' ? delay : 0,
          sightings: new WeakMap(),
          references: new Set(),
          native,
          generation: 0,
          registered: false,
          queue: [],
          synthesized: false,
        });
      }
      get root(): Element | Document | null {
        return intersectionRecordFor(this).native.root;
      }
      get rootMargin(): string {
        return intersectionRecordFor(this).native.rootMargin;
      }
      get scrollMargin(): string {
        return intersectionRecordFor(this).native.scrollMargin;
      }
      get thresholds(): readonly number[] {
        return intersectionRecordFor(this).native.thresholds;
      }
      get delay(): unknown {
        const delay: unknown = Reflect.get(
          intersectionRecordFor(this).native,
          'delay',
        );
        return delay;
      }
      get trackVisibility(): unknown {
        const tracked: unknown = Reflect.get(
          intersectionRecordFor(this).native,
          'trackVisibility',
        );
        return tracked;
      }
      observe(target: unknown): void {
        const record = intersectionRecordFor(this);
        // The budget is checked first: exhaustion can renew the native
        // observer, which would drop a target observed before it.
        // The native call reports a target that is not an element.
        if (
          intersectionTargets >= 16384 &&
          !retired &&
          exhausted === null &&
          isElementQuietly(target) &&
          !record.sightings.has(target)
        ) {
          for (const observer of liveIntersectionObservers())
            observedTargets(intersectionRecordFor(observer));
          if (intersectionTargets >= 16384)
            exhaust(
              'Page runtime exceeded 16384 observed intersection targets.',
            );
        }
        Reflect.apply(record.native.observe.bind(record.native), undefined, [
          target,
        ]);
        if (retired || exhausted !== null) {
          clearIntersectionTracking(this);
          return;
        }
        if (!isElement(target))
          throw new TypeError('An intersection target must be an Element.');
        if (record.sightings.has(target)) return;
        trackIntersectionTarget(record, target);
        quietIntersections = 0;
        if (!record.registered) {
          intersectionRegistry.push(new WeakRef(this));
          record.registered = true;
        }
      }
      unobserve(target: unknown): void {
        const record = intersectionRecordFor(this);
        Reflect.apply(record.native.unobserve.bind(record.native), undefined, [
          target,
        ]);
        if (retired || exhausted !== null) {
          clearIntersectionTracking(this);
          return;
        }
        if (!isElement(target))
          throw new TypeError('An intersection target must be an Element.');
        const sighting = record.sightings.get(target);
        if (sighting === undefined) return;
        record.sightings.delete(target);
        if (record.references.delete(sighting.reference)) intersectionTargets--;
        collectedIntersectionTargets.unregister(sighting.reference);
        record.queue = record.queue.filter(
          (item) => item.sighting !== sighting,
        );
      }
      disconnect(): void {
        const record = intersectionRecordFor(this);
        record.native.disconnect();
        if (retired || exhausted !== null) {
          clearIntersectionTracking(this);
          return;
        }
        // As for resize observers, the registration stays: the registry drops
        // an observer with no targets when it is next read, so a page that
        // disconnects and observes again keeps one registration.
        untrackIntersectionTargets(record);
      }
      takeRecords(): IntersectionObserverEntry[] {
        const record = intersectionRecordFor(this);
        const native = record.native.takeRecords();
        if (retired || exhausted !== null) return native;
        const queued = record.queue;
        record.queue = [];
        for (const item of queued) {
          item.sighting.seen = item.state;
          item.sighting.dedupe = true;
        }
        if (queued.length > 0) record.synthesized = true;
        return [
          ...queued.map((item) => item.entry),
          ...acceptNative(record, native),
        ];
      }
    }

    function edgesOf(rect: DOMRectReadOnly): Edges {
      return {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
      };
    }
    function rectOf(edges: Edges): DOMRectReadOnly {
      return new NativeRect(
        edges.left,
        edges.top,
        edges.right - edges.left,
        edges.bottom - edges.top,
      );
    }
    function layoutFacts(
      element: Element,
      cache: Map<Element, LayoutFacts>,
    ): LayoutFacts {
      const cached = cache.get(element);
      if (cached !== undefined) return cached;
      const style = getStyle(element);
      const paintContained =
        /\b(?:paint|strict|content)\b/u.test(style.contain) ||
        style.contentVisibility === 'auto' ||
        style.contentVisibility === 'hidden';
      const containsFixed =
        paintContained ||
        /\blayout\b/u.test(style.contain) ||
        style.containerType !== 'normal' ||
        style.transform !== 'none' ||
        style.translate !== 'none' ||
        style.rotate !== 'none' ||
        style.scale !== 'none' ||
        style.perspective !== 'none' ||
        style.filter !== 'none' ||
        style.backdropFilter !== 'none' ||
        /\b(?:transform|translate|rotate|scale|perspective|filter)\b/u.test(
          style.willChange,
        );
      // Overflow does not apply to inline boxes, and display: contents has no box.
      const boxed = style.display !== 'inline' && style.display !== 'contents';
      const x = boxed && (paintContained || style.overflowX !== 'visible');
      const y = boxed && (paintContained || style.overflowY !== 'visible');
      let clip: Clip | null = null;
      if (x || y) {
        const box = elementBounds(element);
        const left = box.left + ofElement(element, 'clientLeft');
        const top = box.top + ofElement(element, 'clientTop');
        clip = {
          edges: {
            left,
            top,
            right: left + ofElement(element, 'clientWidth'),
            bottom: top + ofElement(element, 'clientHeight'),
          },
          x,
          y,
        };
      }
      const facts: LayoutFacts = {
        position: style.position,
        containsFixed,
        clip,
        scrolls:
          boxed &&
          (/^(?:hidden|scroll|auto)$/u.test(style.overflowX) ||
            /^(?:hidden|scroll|auto)$/u.test(style.overflowY)),
      };
      cache.set(element, facts);
      return facts;
    }
    function containsPosition(
      container: LayoutFacts,
      position: string,
    ): boolean {
      if (position === 'fixed') return container.containsFixed;
      if (position === 'absolute')
        return container.containsFixed || container.position !== 'static';
      return true;
    }
    /**
     * The clips of the target's containing block chain up to the root element,
     * or to the viewport when the root is null. Null when the root element is
     * not in that chain, so the target cannot intersect it.
     */
    function clipChain(
      target: Element,
      root: Element | null,
      scrollMargin: Margin,
      cache: Map<Element, LayoutFacts>,
    ): Clip[] | null {
      const targetDoc = ofElement(target, 'ownerDocument');
      const documentElement = ofDocument(targetDoc, 'documentElement');
      const body = ofDocument(targetDoc, 'body');
      const clips: Clip[] = [];
      let current = target;
      for (;;) {
        const position = layoutFacts(current, cache).position;
        let container = parentOf(current);
        while (
          container !== null &&
          container !== documentElement &&
          !containsPosition(layoutFacts(container, cache), position)
        ) {
          // The root is skipped as no containing block of this box.
          if (container === root) return null;
          container = parentOf(container);
        }
        if (container === null || container === documentElement)
          return root === null || root === documentElement ? clips : null;
        if (container === root) return clips;
        const { clip, scrolls } = layoutFacts(container, cache);
        // The root element's overflow, or the body's when the root element's
        // is visible, belongs to the viewport.
        const viewportOwned =
          root === null &&
          container === body &&
          layoutFacts(documentElement, cache).clip === null;
        if (clip !== null && !viewportOwned)
          clips.push(
            scrolls
              ? { ...clip, edges: rules.expand(clip.edges, [scrollMargin]) }
              : clip,
          );
        current = container;
      }
    }
    function viewportEdges(owner: Document): Edges {
      const scroller =
        ofDocument(owner, 'scrollingElement') ??
        ofDocument(owner, 'documentElement');
      return {
        left: 0,
        top: 0,
        right: ofElement(scroller, 'clientWidth'),
        bottom: ofElement(scroller, 'clientHeight'),
      };
    }
    function intersectionEntry(
      time: number,
      rootBounds: Edges,
      target: Element,
      targetEdges: Edges,
      result: Intersection,
    ): IntersectionObserverEntry {
      const entry = {
        time,
        rootBounds: rectOf(rootBounds),
        boundingClientRect: rectOf(targetEdges),
        intersectionRect: rectOf(result.rect),
        isIntersecting: result.intersecting,
        isVisible: false,
        intersectionRatio: result.ratio,
        target,
      };
      Object.setPrototypeOf(entry, intersectionEntryPrototype);
      // Read-only and hidden from enumeration like the native accessors, while
      // the page may still add its own properties, as it can to native entries.
      for (const key of Object.keys(entry))
        Object.defineProperty(entry, key, {
          writable: false,
          enumerable: false,
          configurable: false,
        });
      return entry;
    }
    /**
     * One target's intersection by the update steps, or null where this
     * document cannot compute it: the implicit root of a child document (its
     * viewport is the top-level one) or a target in another document.
     */
    function measureIntersection(
      record: IntersectionRecord,
      target: Element,
      time: number,
      cache: Map<Element, LayoutFacts>,
    ): QueuedIntersection | null {
      const sighting = record.sightings.get(target);
      if (
        sighting === undefined ||
        record.margin === null ||
        record.scrollMargin === null
      )
        return null;
      const root = record.native.root;
      let rootDocument: Document;
      let rootEdges: Edges;
      let rootElement: Element | null = null;
      // A viewport always scrolls.
      let rootScrolls = true;
      if (root === null) {
        if (!topLevel) return null;
        rootDocument = document;
        rootEdges = viewportEdges(document);
      } else if (isDocument(root)) {
        rootDocument = root;
        rootEdges = viewportEdges(root);
      } else {
        const facts = layoutFacts(root, cache);
        rootDocument = ofElement(root, 'ownerDocument');
        rootElement = root;
        rootEdges = facts.clip?.edges ?? edgesOf(elementBounds(root));
        rootScrolls = facts.scrolls;
      }
      if (ofElement(target, 'ownerDocument') !== rootDocument) return null;
      const rootBounds = rules.expand(rootEdges, [record.margin]);
      // Chrome grows a scrolling root by both margins, though rootBounds
      // reports only the root margin.
      const rootClip = rootScrolls
        ? rules.expand(rootEdges, [record.margin, record.scrollMargin])
        : rootBounds;
      const targetEdges = edgesOf(elementBounds(target));
      const rendered =
        ofNode(target, 'isConnected') &&
        (rootElement === null || ofNode(rootElement, 'isConnected')) &&
        elementClientRects(target).length > 0;
      const clips = rendered
        ? clipChain(target, rootElement, record.scrollMargin, cache)
        : null;
      const result = rules.intersect(
        targetEdges,
        clips ?? [],
        clips === null ? null : rootClip,
        record.options.threshold,
      );
      return {
        entry: intersectionEntry(time, rootBounds, target, targetEdges, result),
        sighting,
        state: {
          index: result.index,
          intersecting: result.intersecting,
          visible: result.visible,
        },
      };
    }
    function gatherIntersections(budget: AdvanceBudget): boolean {
      const observations = liveIntersectionObservers().flatMap((observer) =>
        observedTargets(intersectionRecordFor(observer)).map((target) => ({
          observer,
          target,
        })),
      );
      const time = performance.now();
      const cache = new Map<Element, LayoutFacts>();
      let computed = 0;
      // All selected computations precede application callbacks in this round.
      while (
        computed < observations.length &&
        budget.intersections < 256 &&
        withinBudget(budget)
      ) {
        const current =
          observations[(intersectionCursor + computed) % observations.length];
        if (current === undefined)
          throw new Error('An intersection observation lost its owner.');
        computed++;
        budget.intersections++;
        requireCapacity();
        const record = intersectionRecordFor(current.observer);
        const sighting = record.sightings.get(current.target);
        if (sighting === undefined || time - sighting.updated < record.delay)
          continue;
        const measured = measureIntersection(
          record,
          current.target,
          time,
          cache,
        );
        sighting.updated = time;
        if (
          measured === null ||
          !rules.changed(sighting.last, measured.state)
        ) {
          quietIntersections++;
          continue;
        }
        quietIntersections = 0;
        sighting.last = measured.state;
        record.queue.push(measured);
      }
      if (observations.length > 0)
        intersectionCursor =
          (intersectionCursor + computed) % observations.length;
      return quietIntersections < observations.length;
    }
    // Images a background delivery may have started loading, each with the
    // time until which settling waits for it. A lazy loader usually swaps the
    // source inside the callback; without this wait a still page settles
    // before a response slower than its quiet period arrives.
    const awaitedImages = new Map<HTMLImageElement, number>();
    function awaitImages(entries: readonly IntersectionObserverEntry[]): void {
      const until = performance.now() + 1500;
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const { target } = entry;
        const images =
          target instanceof HTMLImageElement
            ? [target]
            : Array.from(elementQueryImages(target)).slice(0, 8);
        for (const image of images) {
          if (awaitedImages.size >= 64) return;
          if (!awaitedImages.has(image)) awaitedImages.set(image, until);
        }
      }
    }
    function loadingImages(): boolean {
      const now = performance.now();
      let loading = false;
      for (const [image, until] of awaitedImages) {
        if (now >= until || !image.isConnected) {
          awaitedImages.delete(image);
          continue;
        }
        // A natively lazy image does not load in a hidden document.
        if (image.complete || image.loading === 'lazy') continue;
        const box = image.getBoundingClientRect();
        loading ||=
          box.width > 0 &&
          box.height > 0 &&
          box.bottom >= 0 &&
          box.right >= 0 &&
          box.top <= innerHeight &&
          box.left <= innerWidth;
      }
      return loading;
    }
    function queuedIntersections(): boolean {
      return liveIntersectionObservers().some(
        (observer) => intersectionRecordFor(observer).queue.length > 0,
      );
    }
    function broadcastIntersections(budget: AdvanceBudget): number {
      let delivered = 0;
      for (const observer of liveIntersectionObservers()) {
        if (!withinBudget(budget)) break;
        const record = intersectionRecordFor(observer);
        if (record.queue.length === 0) continue;
        // Consume before invoking application code; a thrown callback is never replayed.
        const batch = record.queue;
        record.queue = [];
        for (const item of batch) {
          item.sighting.seen = item.state;
          item.sighting.dedupe = true;
        }
        record.synthesized = true;
        budget.callbacks++;
        delivered += batch.length;
        requireCapacity();
        const entries = batch.map((item) => item.entry);
        runCallback(budget, () => {
          record.callback.call(observer, entries, observer);
        });
        awaitImages(entries);
      }
      return delivered;
    }
    async function advanceIntersections(budget: AdvanceBudget): Promise<{
      delivered: number;
      pending: boolean;
    }> {
      if (!isDocumentHidden()) return { delivered: 0, pending: false };
      let pending = false;
      if (!queuedIntersections()) pending = gatherIntersections(budget);
      const delivered = broadcastIntersections(budget);
      // The callbacks ran since the last read.
      await settleStyle();
      requireCapacity();
      return {
        delivered,
        pending: pending || queuedIntersections() || loadingImages(),
      };
    }
    // As the browser does for its own deliveries, an application callback's
    // exception is reported to the page (when it has reportError) and the
    // remaining callbacks still run.
    function runCallback(budget: AdvanceBudget, invoke: () => void): void {
      try {
        invoke();
      } catch (cause) {
        budget.errors++;
        reportPageError?.(cause);
      }
    }
    function request(callback: FrameRequestCallback): number {
      if (retired) return originalRequest(callback);
      if (typeof callback !== 'function')
        throw new TypeError('Animation callbacks must be callable.');
      const handle = originalRequest((timestamp) => {
        pending.delete(handle);
        callback(timestamp);
      });
      if (pending.size >= 4096)
        exhaust('Page runtime exceeded 4096 pending animation callbacks.');
      else pending.set(handle, callback);
      return handle;
    }
    function cancel(handle: number): void {
      if (retired) {
        originalCancel(handle);
        return;
      }
      const id = handle >>> 0;
      originalCancel(id);
      pending.delete(id);
    }
    interface AdvanceBudget {
      readonly started: number;
      callbacks: number;
      /** Application callbacks that threw in this advancement. */
      errors: number;
      measurements: number;
      intersections: number;
    }
    function withinBudget(budget: AdvanceBudget): boolean {
      return (
        !retired &&
        exhausted === null &&
        isDocumentHidden() &&
        budget.callbacks < 256 &&
        performance.now() - budget.started < 32
      );
    }
    function requireCapacity(): void {
      if (retired)
        throw new Error(
          'Page runtime advancement was cancelled because the runtime is retired. Reload this document.',
        );
      if (exhausted !== null) throw new Error(exhausted);
    }
    function changedEntry(
      target: Element,
      observation: Observation,
    ): Delivery['entries'][number] | null {
      try {
        const entry = measuredResize(target, observation.box);
        observation.issue = null;
        const key = sizeKey(entry, observation.box);
        return key === observation.last ? null : { entry, observation, key };
      } catch (cause) {
        if (!(cause instanceof UnsupportedResizeError)) throw cause;
        observation.issue = cause.message;
        return null;
      }
    }
    function gatherResizes(budget: AdvanceBudget): {
      deliveries: readonly Delivery[];
      pending: boolean;
    } {
      const observations = liveObservers().flatMap((observer) =>
        resizeTargets(recordFor(observer)).map(({ target, observation }) => ({
          observer,
          target,
          observation,
        })),
      );
      const deliveries = new Map<PageResizeObserver, Delivery>();
      let measured = 0;
      // All selected measurements precede application callbacks in this round.
      while (
        measured < observations.length &&
        budget.measurements < 256 &&
        withinBudget(budget)
      ) {
        const current =
          observations[(resizeCursor + measured) % observations.length];
        if (current === undefined)
          throw new Error('A resize observation lost its owner.');
        measured++;
        budget.measurements++;
        requireCapacity();
        const changed = changedEntry(current.target, current.observation);
        if (changed === null) continue;
        let delivery = deliveries.get(current.observer);
        if (delivery === undefined) {
          delivery = { observer: current.observer, entries: [] };
          deliveries.set(current.observer, delivery);
        }
        delivery.entries.push(changed);
      }
      if (observations.length > 0)
        resizeCursor = (resizeCursor + measured) % observations.length;
      return {
        deliveries: [...deliveries.values()],
        pending: isDocumentHidden() && measured < observations.length,
      };
    }
    function cancelQueued(observer: PageResizeObserver): void {
      queuedResizes = queuedResizes.filter(
        (delivery) => delivery.observer !== observer,
      );
    }
    function clearResizeTracking(observer: PageResizeObserver): void {
      const record = recordFor(observer);
      untrackResizeTargets(record);
      record.registered = false;
      cancelQueued(observer);
    }
    function broadcastResizes(budget: AdvanceBudget): number {
      let delivered = 0;
      while (queuedResizes.length > 0 && withinBudget(budget)) {
        const delivery = queuedResizes[0];
        if (delivery === undefined)
          throw new Error('A pending resize batch lost its owner.');
        // Consume before invoking application code; a thrown callback is never replayed.
        queuedResizes = queuedResizes.slice(1);
        const record = recordFor(delivery.observer);
        const current = delivery.entries.filter(
          ({ entry, observation, key }) =>
            record.observations.get(entry.target) === observation &&
            observation.last !== key,
        );
        if (current.length === 0) continue;
        for (const item of current) {
          item.observation.last = item.key;
          item.observation.dedupe = true;
        }
        record.needsRefresh = true;
        budget.callbacks++;
        delivered += current.length;
        requireCapacity();
        runCallback(budget, () => {
          record.callback.call(
            delivery.observer,
            current.map((item) => item.entry),
            delivery.observer,
          );
        });
      }
      return delivered;
    }
    async function advanceFrames(budget: AdvanceBudget): Promise<number> {
      let advanced = 0;
      for (
        let batch = 0;
        batch < 2 && pending.size > 0 && withinBudget(budget);
        batch++
      ) {
        const timestamp = performance.now();
        for (const handle of Array.from(pending.keys())) {
          if (!withinBudget(budget)) break;
          const callback = pending.get(handle);
          if (callback === undefined) continue;
          requireCapacity();
          pending.delete(handle);
          originalCancel(handle);
          budget.callbacks++;
          runCallback(budget, () => {
            callback(timestamp);
          });
          advanced++;
          await scheduler.yield();
          requireCapacity();
        }
      }
      return advanced;
    }
    function finishEffects(budget: AdvanceBudget): {
      completed: number;
      pending: boolean;
    } {
      // Every animation is read before any is finished: reading the next
      // one's state would resolve the style that finishing the last changed,
      // under this file's own frame (see settleStyle).
      const finishing: Animation[] = [];
      let pending = false;
      const timeline = ofDocument(document, 'timeline');
      for (const animation of Document.prototype.getAnimations.call(document)) {
        if (!withinBudget(budget)) {
          pending = isDocumentHidden();
          break;
        }
        if (
          animation.playState !== 'running' ||
          animation.playbackRate === 0 ||
          animation.timeline !== timeline ||
          !(animation.effect instanceof KeyframeEffect)
        )
          continue;
        const { endTime, iterations } = animation.effect.getComputedTiming();
        if (iterations === Infinity || endTime === Infinity) continue;
        if (
          typeof endTime !== 'number' ||
          !Number.isFinite(endTime) ||
          endTime < 0
        )
          throw new Error(
            'Document-timeline effects require finite numeric end times.',
          );
        budget.callbacks++;
        requireCapacity();
        finishing.push(animation);
      }
      for (const animation of finishing) animation.finish();
      return { completed: finishing.length, pending };
    }
    function resizeIssues(): string[] {
      const reasons = new Set<string>();
      if (!isDocumentHidden()) return [];
      for (const observer of liveObservers())
        for (const { observation } of resizeTargets(recordFor(observer)))
          if (observation.issue !== null) reasons.add(observation.issue);
      // Every distinct reason the measurement gives (ten phrases).
      return [...reasons].slice(0, 10);
    }
    function advanceResizes(budget: AdvanceBudget): {
      delivered: number;
      pending: boolean;
    } {
      if (!isDocumentHidden()) return { delivered: 0, pending: false };
      let pending = false;
      if (queuedResizes.length === 0) {
        const gathered = gatherResizes(budget);
        queuedResizes = gathered.deliveries;
        pending = gathered.pending;
      }
      const delivered = broadcastResizes(budget);
      return { delivered, pending: pending || queuedResizes.length > 0 };
    }
    async function advance(): Promise<SchedulerState> {
      requireCapacity();
      if (advancing)
        throw new Error('Page runtime advancement is already in progress.');
      advancing = true;
      const budget: AdvanceBudget = {
        started: performance.now(),
        callbacks: 0,
        errors: 0,
        measurements: 0,
        intersections: 0,
      };
      let advancedCallbacks = 0;
      let completedEffects = 0;
      let deliveredResizes = 0;
      let deliveredIntersections = 0;
      let runtimePending = false;
      try {
        synchronizeVisibility();
        // Rotate stage priority so a slow measurement/application callback cannot starve other work.
        for (let offset = 0; offset < 4; offset++) {
          // The stage before ran page callbacks, and each stage reads style
          // or layout (a measurement, the document's animations).
          await settleStyle();
          requireCapacity();
          const phase = (phaseCursor + offset) % 4;
          if (phase === 0) {
            const result = advanceResizes(budget);
            deliveredResizes += result.delivered;
            runtimePending ||= result.pending;
          } else if (phase === 1)
            advancedCallbacks += await advanceFrames(budget);
          else if (phase === 2) {
            const result = finishEffects(budget);
            completedEffects += result.completed;
            runtimePending ||= result.pending;
          } else {
            const result = await advanceIntersections(budget);
            deliveredIntersections += result.delivered;
            runtimePending ||= result.pending;
          }
        }
        if (completedEffects > 0) {
          await scheduler.yield();
          requireCapacity();
        }
        const issues = resizeIssues();
        requireCapacity();
        return {
          advancedCallbacks,
          pendingCallbacks: pending.size,
          completedEffects,
          deliveredResizes,
          deliveredIntersections,
          runtimePending: runtimePending || issues.length > 0,
          resizeIssues: issues,
          callbackErrors: budget.errors,
        };
      } catch (cause) {
        throw new Error(
          `Page runtime advancement failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        );
      } finally {
        phaseCursor = (phaseCursor + 1) % 4;
        advancing = false;
      }
    }
    function restoreNative(name: NativeName): void {
      const installed = installedDescriptors[name];
      const current = Object.getOwnPropertyDescriptor(window, name);
      if (
        installed === undefined ||
        current === undefined ||
        current.value !== installed.value ||
        current.get !== installed.get ||
        current.set !== installed.set ||
        current.configurable !== installed.configurable ||
        current.enumerable !== installed.enumerable ||
        current.writable !== installed.writable
      )
        throw new Error(
          `The page replaced ${name}; its replacement was preserved.`,
        );
      const original = originalDescriptors[name];
      if (original !== undefined) Object.defineProperty(window, name, original);
      else if (!Reflect.deleteProperty(window, name))
        throw new Error(`The page's ${name} wrapper could not be removed.`);
    }
    function onVisibilityChange(event: Event): void {
      if (event.isTrusted) synchronizeVisibility();
    }
    const addListener = EventTarget.prototype.addEventListener.bind(document);
    const removeListener =
      EventTarget.prototype.removeEventListener.bind(document);
    function dispose(): void {
      if (retired) {
        if (disposalFailure !== undefined) throw disposalFailure;
        return;
      }
      disposalFailure = new AggregateError(
        [],
        'Page runtime retirement cleanup has not completed. Reload this document.',
      );
      retired = true;
      const failures: Error[] = [];
      try {
        pending.clear();
      } catch (cause) {
        failures.push(
          new Error('Could not clear page runtime animation tracking.', {
            cause,
          }),
        );
      }
      queuedResizes = [];
      try {
        failures.push(...releaseResizes());
      } catch (cause) {
        failures.push(
          new Error('Could not clear page runtime resize tracking.', {
            cause,
          }),
        );
      }
      awaitedImages.clear();
      try {
        failures.push(...releaseIntersections());
      } catch (cause) {
        failures.push(
          new Error('Could not release page runtime intersection tracking.', {
            cause,
          }),
        );
      }
      try {
        removeListener('visibilitychange', onVisibilityChange);
      } catch (cause) {
        failures.push(
          new Error('Could not remove the page runtime visibility listener.', {
            cause,
          }),
        );
      }
      for (const name of nativeNames) {
        try {
          restoreNative(name);
        } catch (cause) {
          failures.push(
            new Error(
              `Could not restore ${name}: ${cause instanceof Error ? cause.message : String(cause)}`,
              { cause },
            ),
          );
        }
      }
      try {
        const marker: unknown = Object.getOwnPropertyDescriptor(
          window,
          slot,
        )?.value;
        if (marker !== controller)
          throw new Error(
            'The page replaced the retired runtime marker; its replacement was preserved.',
          );
      } catch (cause) {
        failures.push(
          new Error(
            `Could not confirm the retired runtime marker: ${cause instanceof Error ? cause.message : String(cause)}`,
            { cause },
          ),
        );
      }
      if (failures.length > 0) {
        disposalFailure = new AggregateError(
          failures,
          `Page runtime retired with cleanup failures: ${failures.map((failure) => failure.message).join('; ')}`,
        );
        throw disposalFailure;
      }
      disposalFailure = undefined;
    }
    // WebIDL interface prototype operations and attributes are enumerable,
    // unlike ES6 class bodies. Patchers such as Angular's Zone.js enumerate
    // `for (prop in new Observer(() => {}))` to forward methods and getters
    // onto their wrapper prototype; non-enumerable members are silently lost.
    function alignWebIdlClass(
      ctor: { readonly prototype: object },
      name: string,
      methodLengths?: Readonly<Record<string, number>>,
    ): void {
      Object.defineProperties(ctor, {
        name: {
          value: name,
          writable: false,
          enumerable: false,
          configurable: true,
        },
        length: {
          value: 1,
          writable: false,
          enumerable: false,
          configurable: true,
        },
      });
      for (const key of Object.getOwnPropertyNames(ctor.prototype)) {
        if (key === 'constructor') continue;
        const descriptor = Object.getOwnPropertyDescriptor(ctor.prototype, key);
        if (descriptor === undefined) continue;
        const methodLength = methodLengths?.[key];
        if (
          methodLength !== undefined &&
          typeof descriptor.value === 'function'
        )
          Object.defineProperty(descriptor.value, 'length', {
            value: methodLength,
            writable: false,
            enumerable: false,
            configurable: true,
          });
        Object.defineProperty(ctor.prototype, key, {
          ...descriptor,
          enumerable: true,
        });
      }
      Object.defineProperty(ctor.prototype, Symbol.toStringTag, {
        value: name,
        writable: false,
        enumerable: false,
        configurable: true,
      });
    }
    alignWebIdlClass(PageResizeObserver, 'ResizeObserver', { observe: 1 });
    alignWebIdlClass(PageIntersectionObserver, 'IntersectionObserver');
    Object.defineProperty(request, 'name', {
      value: 'requestAnimationFrame',
      writable: false,
      enumerable: false,
      configurable: true,
    });
    Object.defineProperty(cancel, 'name', {
      value: 'cancelAnimationFrame',
      writable: false,
      enumerable: false,
      configurable: true,
    });
    const controller: ResidentScheduler = {
      version: 9,
      build,
      get retired() {
        return retired;
      },
      resizeObserver: PageResizeObserver,
      advance,
      dispose,
    };
    for (const name of [...nativeNames, slot]) {
      const descriptor = Object.getOwnPropertyDescriptor(window, name);
      if (descriptor !== undefined && descriptor.configurable !== true)
        throw new Error(`The page's ${name} property cannot be replaced.`);
    }
    if (!Object.isExtensible(window))
      throw new Error('The page global cannot host a page runtime.');
    Object.defineProperties(window, {
      requestAnimationFrame: {
        value: request,
        configurable: true,
        writable: true,
        enumerable: true,
      },
      cancelAnimationFrame: {
        value: cancel,
        configurable: true,
        writable: true,
        enumerable: true,
      },
      ResizeObserver: {
        value: PageResizeObserver,
        configurable: true,
        writable: true,
      },
      IntersectionObserver: {
        value: PageIntersectionObserver,
        configurable: true,
        writable: true,
      },
      [slot]: {
        value: controller,
        configurable: true,
      },
    });
    for (const name of nativeNames)
      installedDescriptors[name] = Object.getOwnPropertyDescriptor(
        window,
        name,
      );
    addListener('visibilitychange', onVisibilityChange);
    return controller;
  }
  try {
    if (!/^(?::[a-p]{32})?$/u.test(namespace))
      throw new Error('The page runtime namespace is invalid.');
    const existing: unknown = Reflect.get(window, slot);
    if (existing !== undefined && !isController(existing))
      throw new Error(
        'The page has an incompatible page runtime. Reload this document.',
      );
    if (existing !== undefined && existing.build !== build)
      throw new Error(
        'The page runtime belongs to another build. Reload this document.',
      );
    if (existing?.retired === true)
      throw new Error('The page runtime is retired. Reload this document.');
    const controller = existing ?? install();
    const state: unknown =
      command.type === 'advance'
        ? await controller.advance()
        : {
            advancedCallbacks: 0,
            pendingCallbacks: 0,
            completedEffects: 0,
            deliveredResizes: 0,
            deliveredIntersections: 0,
            runtimePending: false,
            resizeIssues: [],
            callbackErrors: 0,
          };
    if (typeof state !== 'object' || state === null)
      throw new Error('Invalid page runtime state.');
    return { ok: true, ...state };
  } catch (cause) {
    return {
      ok: false,
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}
