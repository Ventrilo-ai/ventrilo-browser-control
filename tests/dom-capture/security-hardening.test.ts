import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createContext, runInContext } from 'node:vm';

import {
  fieldSelectors,
  isCssMaskedEditable,
  isSensitiveField,
} from '../../extension/dom-capture/fields.ts';
import {
  compilePageFunctions,
  directMembers,
  withGlobals,
} from './page-functions.ts';

void it('publishChildIdentity tags postMessage with chrome.runtime.id and falls back to crypto.getRandomValues when randomUUID is absent', () => {
  const publishSource = compilePageFunctions(['publishChildIdentity']);
  const posted: { message: unknown; targetOrigin: string }[] = [];
  const parentWin = {
    postMessage: (message: unknown, targetOrigin: string) => {
      posted.push({ message, targetOrigin });
    },
  };

  // 1. Secure context uses crypto.randomUUID().
  const secureCtx = createContext({
    exports: {},
    window: { parent: parentWin },
    chrome: { runtime: { id: 'ext-own' } },
    crypto,
  });
  runInContext(publishSource, secureCtx);
  const pubResult: unknown = runInContext(
    "exports.publishChildIdentity('cap-1')",
    secureCtx,
  );
  assert.ok(typeof pubResult === 'object' && pubResult !== null);
  const nonce: unknown = Reflect.get(pubResult, 'nonce');
  assert.equal(typeof nonce, 'string');
  assert.equal(posted.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(posted[0])), {
    message: {
      type: 'ventrilo-frame-identity',
      captureId: 'cap-1',
      nonce,
      extensionId: 'ext-own',
    },
    targetOrigin: '*',
  });

  // 2. Opaque <iframe sandbox=""> / http:// frames lack crypto.randomUUID();
  // fallback formats an RFC 4122 UUIDv4 via crypto.getRandomValues().
  const insecureCtx = createContext({
    exports: {},
    window: { parent: parentWin },
    chrome: { runtime: { id: 'ext-own' } },
    crypto: {
      getRandomValues: (bytes: Uint8Array<ArrayBuffer>) =>
        crypto.getRandomValues(bytes),
    },
  });
  runInContext(publishSource, insecureCtx);
  const fallbackResult: unknown = runInContext(
    "exports.publishChildIdentity('cap-opaque')",
    insecureCtx,
  );
  assert.ok(typeof fallbackResult === 'object' && fallbackResult !== null);
  const fallbackNonce: unknown = Reflect.get(fallbackResult, 'nonce');
  assert.equal(typeof fallbackNonce, 'string');
  assert.match(
    String(fallbackNonce),
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  assert.equal(posted.length, 2);
});

void it('bindFrameOwners uses EventTarget.prototype listeners, stops propagation, deduplicates bridge/fallback, and never re-admits invalidated owners', () => {
  const source = compilePageFunctions([
    'isUnsupportedEmbeddedOwner',
    'replacedKind',
    'elementKind',
    'isControl',
    'snapshotFrameOwners',
    'bindFrameOwners',
  ]);

  class FakeElement {
    readonly namespaceURI = 'http://www.w3.org/1999/xhtml';
    readonly localName: string;
    isConnected = true;
    src = '';
    constructor(localName: string) {
      this.localName = localName;
    }
    hasAttribute(): boolean {
      return false;
    }
    getAttribute(): string | null {
      return null;
    }
    matches(): boolean {
      return false;
    }
  }
  class FakeHTMLElement extends FakeElement {}
  class FakeIFrame extends FakeHTMLElement {
    readonly contentWindow: object;
    constructor(contentWindow: object) {
      super('iframe');
      this.contentWindow = contentWindow;
    }
  }
  class FakeImage extends FakeHTMLElement {}
  class FakeSvg extends FakeElement {}

  const iframe1Win = { id: 'iframe-1' };
  const iframe2Win = { id: 'iframe-2' };
  const objectWin = { id: 'object-1' };
  const iframe1 = new FakeIFrame(iframe1Win);
  const iframe2 = new FakeIFrame(iframe2Win);
  const objectEl = new FakeHTMLElement('object');
  const embedEl = new FakeHTMLElement('embed');
  const frameEl = new FakeHTMLElement('frame');

  const bridgeSubscribers = new Set<
    (msg: {
      captureId: string;
      nonce: string;
      source: unknown;
      event?: unknown;
    }) => void
  >();
  const winListeners: ((event: unknown) => void)[] = [];
  const fakeWindow = {
    ventriloFrameIdentityBridge: {
      subscribe: (
        handler: (msg: {
          captureId: string;
          nonce: string;
          source: unknown;
          event?: unknown;
        }) => void,
      ) => {
        bridgeSubscribers.add(handler);
        return () => {
          bridgeSubscribers.delete(handler);
        };
      },
    },
    // Clobbered by <div id="addEventListener"> / <div id="removeEventListener">.
    addEventListener: { tagName: 'DIV', clobbered: true },
    removeEventListener: { tagName: 'DIV', clobbered: true },
  };
  const FakeEventTarget = {
    prototype: {
      addEventListener(
        this: unknown,
        type: string,
        fn: (event: unknown) => void,
        capture?: boolean,
      ): void {
        if (this === fakeWindow && type === 'message' && capture === true)
          winListeners.push(fn);
      },
      removeEventListener(
        this: unknown,
        type: string,
        fn: (event: unknown) => void,
        capture?: boolean,
      ): void {
        if (this === fakeWindow && type === 'message' && capture === true) {
          const idx = winListeners.indexOf(fn);
          if (idx >= 0) winListeners.splice(idx, 1);
        }
      },
    },
  };
  const fakeDocument = {
    querySelectorAll: () => [iframe1, iframe2, objectEl, embedEl, frameEl],
  };

  const ctx = createContext({
    ...directMembers,
    exports: {},
    withinBudget: () => undefined,
    isLiveOverlayHost: () => false,
    parentOf: () => null,
    styleOf: () => ({ cursor: 'auto' }),
    document: fakeDocument,
    window: fakeWindow,
    EventTarget: FakeEventTarget,
    chrome: {
      runtime: { id: 'ext-own' },
      dom: { openOrClosedShadowRoot: () => null },
    },
    HTMLElement: FakeHTMLElement,
    HTMLIFrameElement: FakeIFrame,
    HTMLImageElement: FakeImage,
    SVGSVGElement: FakeSvg,
    URL,
    iframe1,
    iframe2,
    objectEl,
    embedEl,
    frameEl,
    iframe1Win,
    iframe2Win,
    objectWin,
    bridgeSubscribers,
    winListeners,
  });

  runInContext(source, ctx);

  assert.equal(runInContext('isUnsupportedEmbeddedOwner(objectEl)', ctx), true);
  assert.equal(runInContext('isUnsupportedEmbeddedOwner(embedEl)', ctx), true);
  assert.equal(runInContext('isUnsupportedEmbeddedOwner(frameEl)', ctx), true);
  assert.equal(runInContext('isUnsupportedEmbeddedOwner(iframe1)', ctx), false);
  assert.equal(
    runInContext('elementKind(objectEl, { cursor: "auto" })', ctx),
    'frame',
  );
  assert.equal(
    runInContext('elementKind(embedEl, { cursor: "auto" })', ctx),
    'frame',
  );
  assert.equal(
    runInContext('elementKind(frameEl, { cursor: "auto" })', ctx),
    'frame',
  );
  const evalJson = (code: string): unknown =>
    JSON.parse(JSON.stringify(runInContext(code, ctx)));

  assert.deepEqual(
    evalJson(
      '(() => { const s = snapshotFrameOwners(); return { owners: s.owners.size, unsupported: s.unsupportedOwners }; })()',
    ),
    { owners: 2, unsupported: 3 },
  );

  // Poisoned unowned nonces, duplicated nonces, and 3rd fresh nonce on an
  // already-invalidated owner (must never re-enter binding.identities).
  assert.deepEqual(
    evalJson(`(() => {
        const poisoned = '11111111-1111-4111-8111-111111111111';
        const duplicated = '22222222-2222-4222-8222-222222222222';
        const freshAfterInvalidation = '44444444-4444-4444-8444-444444444444';
        const binding = bindFrameOwners('cap-2', null);
        for (const sub of bridgeSubscribers) {
          sub({ captureId: 'cap-2', nonce: poisoned, source: objectWin });
          sub({ captureId: 'cap-2', nonce: poisoned, source: iframe1Win });
          sub({ captureId: 'cap-2', nonce: duplicated, source: iframe2Win });
        }
        const boundBeforeDup = binding.identities.get(iframe2);
        for (const sub of bridgeSubscribers) {
          sub({ captureId: 'cap-2', nonce: duplicated, source: objectWin });
          sub({ captureId: 'cap-2', nonce: freshAfterInvalidation, source: iframe2Win });
        }
        const result = {
          iframe1Bound: binding.identities.has(iframe1),
          iframe1Reason: binding.unavailable.get(iframe1),
          boundBeforeDup,
          iframe2BoundAfterDupAndFresh: binding.identities.has(iframe2),
          iframe2Reason: binding.unavailable.get(iframe2),
        };
        binding.stopListening();
        return result;
      })()`),
    {
      iframe1Bound: false,
      iframe1Reason: 'Frame identity publication was duplicated.',
      boundBeforeDup: '22222222-2222-4222-8222-222222222222',
      iframe2BoundAfterDupAndFresh: false,
      iframe2Reason: 'Frame identity publication was duplicated.',
    },
  );

  // Fallback listener stops propagation on own messages, leaves foreign
  // extensions untouched, and deduplicates against bridge delivery for the same event.
  assert.deepEqual(
    evalJson(`(() => {
        const binding = bindFrameOwners('cap-3', null);
        const valid = '33333333-3333-4333-8333-333333333333';
        const valid2 = '55555555-5555-4555-8555-555555555555';
        const listener = winListeners.at(-1);
        let foreignStopped = false;
        listener({
          isTrusted: true,
          source: iframe1Win,
          data: { type: 'ventrilo-frame-identity', captureId: 'cap-3', nonce: valid, extensionId: 'ext-other' },
          stopImmediatePropagation: () => { foreignStopped = true; },
        });
        const afterForeign = binding.identities.has(iframe1);
        let missingExtStopped = false;
        listener({
          isTrusted: true,
          source: iframe1Win,
          data: { type: 'ventrilo-frame-identity', captureId: 'cap-3', nonce: valid },
          stopImmediatePropagation: () => { missingExtStopped = true; },
        });
        const afterMissingExt = binding.identities.has(iframe1);
        const unavailableAfterMissingExt = binding.unavailable.has(iframe1);
        let ownStopped = false;
        const ownEvent = {
          isTrusted: true,
          source: iframe1Win,
          data: { type: 'ventrilo-frame-identity', captureId: 'cap-3', nonce: valid, extensionId: 'ext-own' },
          stopImmediatePropagation: () => { ownStopped = true; },
        };
        listener(ownEvent);
        const afterOwn = binding.identities.get(iframe1);
        // Same event delivered via both bridge and fallback must NOT poison iframe2.
        const sharedEvent = {
          isTrusted: true,
          source: iframe2Win,
          data: { type: 'ventrilo-frame-identity', captureId: 'cap-3', nonce: valid2, extensionId: 'ext-own' },
          stopImmediatePropagation: () => undefined,
        };
        for (const sub of bridgeSubscribers) {
          sub({ captureId: 'cap-3', nonce: valid2, source: iframe2Win, event: sharedEvent });
        }
        listener(sharedEvent);
        const afterShared = binding.identities.get(iframe2);
        binding.stopListening();
        return {
          foreignStopped,
          afterForeign,
          missingExtStopped,
          afterMissingExt,
          unavailableAfterMissingExt,
          ownStopped,
          afterOwn,
          afterShared,
          remainingSubscribers: bridgeSubscribers.size,
          remainingWinListeners: winListeners.length,
        };
      })()`),
    {
      foreignStopped: false,
      afterForeign: false,
      missingExtStopped: true,
      afterMissingExt: false,
      unavailableAfterMissingExt: false,
      ownStopped: true,
      afterOwn: '33333333-3333-4333-8333-333333333333',
      afterShared: '55555555-5555-4555-8555-555555555555',
      remainingSubscribers: 0,
      remainingWinListeners: 0,
    },
  );

  // invalidateOwner must preserve an existing unavailable reason (e.g. a
  // cross-extension iframe) rather than overwriting it on duplicate nonce.
  assert.deepEqual(
    evalJson(`(() => {
        iframe1.src = 'chrome-extension://ext-other/page.html';
        try {
          const binding = bindFrameOwners('cap-4', null);
          const initialReason = binding.unavailable.get(iframe1);
          const reused = '66666666-6666-4666-8666-666666666666';
          for (const sub of bridgeSubscribers) {
            sub({ captureId: 'cap-4', nonce: reused, source: iframe1Win });
            sub({ captureId: 'cap-4', nonce: reused, source: iframe2Win });
          }
          const result = {
            initialReason,
            iframe1Bound: binding.identities.has(iframe1),
            iframe1ReasonAfterDup: binding.unavailable.get(iframe1),
            iframe2Bound: binding.identities.has(iframe2),
            iframe2ReasonAfterDup: binding.unavailable.get(iframe2),
          };
          binding.stopListening();
          return result;
        } finally {
          iframe1.src = '';
        }
      })()`),
    {
      initialReason:
        'Chrome protects extension ext-other from script injection.',
      iframe1Bound: false,
      iframe1ReasonAfterDup:
        'Chrome protects extension ext-other from script injection.',
      iframe2Bound: false,
      iframe2ReasonAfterDup: 'Frame identity publication was duplicated.',
    },
  );
});

void it('masks editable fields with -webkit-text-security without querying computed style on read-only elements', async () => {
  let computedStyleCalls = 0;

  class FakeElement {
    readonly #localName: string;
    readonly attrs: Readonly<Record<string, string>>;
    readonly security: string;
    constructor(
      localName: string,
      attrs: Readonly<Record<string, string>>,
      security: string,
    ) {
      this.#localName = localName;
      this.attrs = attrs;
      this.security = security;
    }
    get localName(): string {
      return this.#localName;
    }
    getAttribute(name: string): string | null {
      return Object.hasOwn(this.attrs, name)
        ? (this.attrs[name] ?? null)
        : null;
    }
    matches(): boolean {
      return false;
    }
  }
  class FakeHTMLElement extends FakeElement {
    readonly #isContentEditable: boolean;
    constructor(
      localName: string,
      attrs: Readonly<Record<string, string>>,
      security: string,
      isContentEditable = false,
    ) {
      super(localName, attrs, security);
      this.#isContentEditable = isContentEditable;
    }
    get isContentEditable(): boolean {
      return this.#isContentEditable;
    }
  }

  const readOnlySpan = new FakeHTMLElement('span', {}, 'disc', false);
  const buttonInput = new FakeHTMLElement(
    'input',
    { type: 'button' },
    'disc',
    false,
  );
  const maskedInput = new FakeHTMLElement('input', { type: 'text' }, 'disc');
  const maskedTextarea = new FakeHTMLElement('textarea', {}, 'circle');
  const maskedEditable = new FakeHTMLElement('div', {}, 'square', true);
  const unmaskedInput = new FakeHTMLElement('input', { type: 'text' }, 'none');
  const defaultInput = new FakeHTMLElement('input', {}, '');

  await withGlobals(
    {
      Element: FakeElement,
      HTMLElement: FakeHTMLElement,
      getComputedStyle: (el: FakeElement) => {
        computedStyleCalls += 1;
        return {
          getPropertyValue: (name: string) =>
            name === '-webkit-text-security' ? el.security : '',
        };
      },
    },
    () => {
      // Read-only span and non-text button input NEVER trigger getComputedStyle.
      assert.equal(
        Reflect.apply(isCssMaskedEditable, null, [readOnlySpan]),
        false,
      );
      assert.equal(
        Reflect.apply(isSensitiveField, null, [readOnlySpan]),
        false,
      );
      assert.equal(
        Reflect.apply(isCssMaskedEditable, null, [buttonInput]),
        false,
      );
      assert.equal(computedStyleCalls, 0);

      // Editable text input, textarea, and contenteditable with disc/circle/square ARE masked.
      assert.equal(Reflect.apply(isSensitiveField, null, [maskedInput]), true);
      assert.equal(
        Reflect.apply(isSensitiveField, null, [maskedTextarea]),
        true,
      );
      assert.equal(
        Reflect.apply(isSensitiveField, null, [maskedEditable]),
        true,
      );
      assert.equal(
        Reflect.apply(isSensitiveField, null, [unmaskedInput]),
        false,
      );
      assert.equal(
        Reflect.apply(isSensitiveField, null, [defaultInput]),
        false,
      );
      assert.equal(computedStyleCalls, 5);
    },
  );
});

class SensitiveFieldError extends Error {}
class UnsupportedEditingSurfaceError extends Error {}
class StaleSourceReferenceError extends Error {}

class FakeSensitiveElement {
  get ownerDocument(): object {
    return sensitiveDocument;
  }
  readonly #localName: string;
  readonly #attrs: Readonly<Record<string, string>>;
  #isContentEditable: boolean;
  #parentElement: FakeSensitiveElement | null = null;
  readonly #childNodes: FakeSensitiveElement[] = [];
  security: string;
  tabIndex: number;
  identity: number;
  isConnected = true;
  readOnly = false;
  href = '';
  disabled = false;
  form = null;
  onFocus: (() => void) | undefined;
  onDispatch:
    | ((event: { readonly type: string; readonly key: string }) => void)
    | undefined;

  constructor(
    localName: string,
    options: {
      readonly isContentEditable?: boolean;
      readonly attrs?: Readonly<Record<string, string>>;
      readonly security?: string;
      readonly tabIndex?: number;
      readonly identity?: number;
    } = {},
  ) {
    this.#localName = localName;
    this.#isContentEditable = options.isContentEditable ?? false;
    this.#attrs = options.attrs ?? {};
    this.security = options.security ?? 'none';
    this.tabIndex = options.tabIndex ?? -1;
    this.identity = options.identity ?? 0;
  }
  get localName(): string {
    return this.#localName;
  }
  get type(): string {
    return this.#attrs['type'] ?? '';
  }
  get isContentEditable(): boolean {
    return this.#isContentEditable;
  }
  set isContentEditable(value: boolean) {
    this.#isContentEditable = value;
  }
  get parentElement(): FakeSensitiveElement | null {
    return this.#parentElement;
  }
  get childNodes(): readonly FakeSensitiveElement[] {
    return this.#childNodes;
  }
  append(...children: FakeSensitiveElement[]): this {
    for (const child of children) {
      child.#parentElement = this;
      this.#childNodes.push(child);
    }
    return this;
  }
  contains(other: FakeSensitiveElement): boolean {
    for (
      let cur: FakeSensitiveElement | null = other;
      cur !== null;
      cur = cur.#parentElement
    ) {
      if (cur === this) return true;
    }
    return false;
  }
  getAttribute(name: string): string | null {
    return Object.hasOwn(this.#attrs, name)
      ? (this.#attrs[name] ?? null)
      : null;
  }
  hasAttribute(name: string): boolean {
    return Object.hasOwn(this.#attrs, name);
  }
  matches(selector: string): boolean {
    const type = (this.#attrs['type'] ?? '').toLowerCase();
    if (
      this.#localName === 'input' &&
      type === 'password' &&
      selector.includes('input[type="password" i]')
    )
      return true;
    const autocomplete = (this.#attrs['autocomplete'] ?? '').toLowerCase();
    return (
      autocomplete !== '' &&
      selector.includes(`[autocomplete~="${autocomplete}" i]`)
    );
  }
  getRootNode(): object {
    return this;
  }
  focus(): void {
    this.onFocus?.();
  }
  dispatchEvent(event: {
    readonly type: string;
    readonly key: string;
    readonly defaultPrevented?: boolean;
  }): boolean {
    this.onDispatch?.(event);
    return event.defaultPrevented !== true;
  }
}

const sensitiveDocument = {
  body: new FakeSensitiveElement('body'),
  designMode: 'off',
  execCommand: () => true,
};

function sensitiveComputedStyle(el: FakeSensitiveElement): {
  readonly getPropertyValue: (name: string) => string;
} {
  return {
    getPropertyValue: (name: string) =>
      name === '-webkit-text-security' ? el.security : '',
  };
}

class FakeKeyEvent {
  defaultPrevented = false;
  readonly type: string;
  readonly key: string;
  readonly keyCode: number;
  constructor(type: string, init: { key: string; keyCode: number }) {
    this.type = type;
    this.key = init.key;
    this.keyCode = init.keyCode;
  }
}

class FakeFocusEvent {
  readonly relatedTarget: FakeSensitiveElement;
  readonly cancelable: boolean;
  constructor(
    _type: string,
    init: { relatedTarget: FakeSensitiveElement; cancelable?: boolean },
  ) {
    this.relatedTarget = init.relatedTarget;
    this.cancelable = init.cancelable === true;
  }
}

class FakeInputElement extends FakeSensitiveElement {}
class FakeTextareaElement extends FakeSensitiveElement {}
class FakeButtonElement extends FakeSensitiveElement {}
class FakeAnchorElement extends FakeSensitiveElement {}
class FakeSelectElement extends FakeSensitiveElement {}
class FakeIFrameElement extends FakeSensitiveElement {}
class FakeSvgElement extends FakeSensitiveElement {}
class FakeFormElement {
  readonly kind = 'form';
}
class FakeDocument {
  readonly kind = 'document';
}
class FakeShadowRoot {
  readonly kind = 'shadow-root';
}

interface PressKeyHarness {
  readonly press: (command: {
    readonly key: string;
    readonly afterClick?: { readonly focusBefore: number | null };
  }) => unknown;
  readonly inputState: { invoked: boolean };
  readonly events: readonly string[];
  setFocused: (el: FakeSensitiveElement | null) => void;
  setHit: (el: FakeSensitiveElement) => void;
}

const pressKeySecuritySource = compilePageFunctions([
  'editableHost',
  'fieldAncestor',
  'hasSensitiveEditableDescendant',
  'requireOrdinaryInput',
  'requireObservableDocument',
  'focusElement',
  'withFieldFocus',
  'keyOwner',
  'submitImplicitly',
  'blocksImplicitSubmission',
  'keyDefault',
  'pressKey',
]);

function createPressKeySecurityHarness(
  initialHit: FakeSensitiveElement,
): PressKeyHarness {
  let currentHit = initialHit;
  let focused: FakeSensitiveElement | null = null;
  const inputState = { invoked: false };
  const events: string[] = [];

  const attachDispatch = (node: FakeSensitiveElement): void => {
    const existing = node.onDispatch;
    node.onDispatch = (event) => {
      events.push(`${event.type}:${event.key}`);
      existing?.(event);
    };
  };

  const ctx = createContext({
    ...directMembers,
    exports: {},
    Node: FakeSensitiveElement,
    Element: FakeSensitiveElement,
    HTMLElement: FakeSensitiveElement,
    SVGElement: FakeSvgElement,
    HTMLFormElement: FakeFormElement,
    HTMLInputElement: FakeInputElement,
    HTMLTextAreaElement: FakeTextareaElement,
    HTMLButtonElement: FakeButtonElement,
    HTMLAnchorElement: FakeAnchorElement,
    HTMLSelectElement: FakeSelectElement,
    HTMLIFrameElement: FakeIFrameElement,
    Document: FakeDocument,
    ShadowRoot: FakeShadowRoot,
    KeyboardEvent: FakeKeyEvent,
    MouseEvent: FakeFocusEvent,
    SensitiveFieldError,
    UnsupportedEditingSurfaceError,
    StaleSourceReferenceError,
    fields: fieldSelectors,
    isCssMaskedEditable,
    withinBudget: () => undefined,
    pageEvents: { style: 'style', focus: 'focus' },
    window: {
      dispatchEvent: () => true,
    },
    document: sensitiveDocument,
    inputState,
    owned: () => undefined,
    requireBatchLifetime: () => undefined,
    pointReference: () => ({ node: currentHit }),
    consumeInputCapture: () => undefined,
    focusedElement: () => focused,
    resolveStyle: () => undefined,
    hitAtPoint: () => currentHit,
    livePointSignature: () => 'stable',
    parentOf: (node: FakeSensitiveElement) => node.parentElement,
    identify: (node: FakeSensitiveElement) => node.identity,
    isTextControl: (node: FakeSensitiveElement) =>
      node instanceof FakeTextareaElement ||
      (node instanceof FakeInputElement &&
        ['text', 'search', 'password'].includes(node.type)),
    isEnabled: (node: FakeSensitiveElement) => !node.disabled,
    requireEnabled: (node: FakeSensitiveElement) => {
      if (node.disabled) throw new Error('The target is disabled or inert.');
    },
    focusOn: (element: FakeSensitiveElement) => {
      focused = element;
      element.focus();
    },
    dispatch: (
      target: { dispatchEvent: (event: unknown) => unknown },
      event: unknown,
    ) => {
      if (
        target instanceof FakeSensitiveElement &&
        target.onDispatch === undefined
      )
        attachDispatch(target);
      return target.dispatchEvent(event);
    },
  });
  runInContext(pressKeySecuritySource, ctx);
  const runner: unknown = runInContext(
    "(command => pressKey({ type: 'press-key', captureId: 'view', elementId: 1, x: 5, y: 5, ...command }))",
    ctx,
  );
  if (typeof runner !== 'function')
    throw new Error('Expected pressKey runner function.');

  return {
    press: (command): unknown => {
      const result: unknown = Reflect.apply(runner, null, [command]);
      return result;
    },
    inputState,
    events,
    setFocused: (el) => {
      focused = el;
    },
    setHit: (el) => {
      currentHit = el;
    },
  };
}

void it('writeTarget and requireOrdinaryInput reject contenteditable hosts containing a CSS-masked or password-matching sensitive descendant', async () => {
  const source = compilePageFunctions([
    'fieldAncestor',
    'hasSensitiveEditableDescendant',
    'requireOrdinaryInput',
    'requireObservableDocument',
    'writeTarget',
  ]);

  const outerHost = new FakeSensitiveElement('div', {
    isContentEditable: true,
    attrs: { contenteditable: 'true' },
  });
  const unmaskedChild = new FakeSensitiveElement('span', {
    isContentEditable: true,
  });
  const maskedChild = new FakeSensitiveElement('span', {
    isContentEditable: true,
    security: 'disc',
  });
  outerHost.append(unmaskedChild, maskedChild);

  const passwordDescendantHost = new FakeSensitiveElement('div', {
    isContentEditable: true,
    attrs: { contenteditable: 'true' },
  });
  const passwordInput = new FakeSensitiveElement('input', {
    isContentEditable: false,
    attrs: { type: 'password' },
    security: 'none',
  });
  passwordDescendantHost.append(passwordInput);

  const nonEditableBadgeHost = new FakeSensitiveElement('div', {
    isContentEditable: true,
    attrs: { contenteditable: 'true' },
  });
  const nonEditableBadge = new FakeSensitiveElement('span', {
    isContentEditable: false,
    attrs: { contenteditable: 'false' },
    security: 'disc',
  });
  nonEditableBadgeHost.append(nonEditableBadge);

  await withGlobals(
    {
      Element: FakeSensitiveElement,
      HTMLElement: FakeSensitiveElement,
      getComputedStyle: sensitiveComputedStyle,
    },
    () => {
      let currentHit: FakeSensitiveElement = outerHost;
      const hostFor = (hit: FakeSensitiveElement): FakeSensitiveElement => {
        if (hit === nonEditableBadgeHost) return nonEditableBadgeHost;
        if (hit === passwordDescendantHost) return passwordDescendantHost;
        return outerHost;
      };
      const ctx = createContext({
        ...directMembers,
        exports: {},
        Element: FakeSensitiveElement,
        HTMLElement: FakeSensitiveElement,
        SensitiveFieldError,
        UnsupportedEditingSurfaceError,
        fields: fieldSelectors,
        document: { designMode: 'off' },
        withinBudget: () => undefined,
        parentOf: (el: FakeSensitiveElement) => el.parentElement,
        isTextControl: () => false,
        editableHost: hostFor,
        writeHost: hostFor,
        pointReference: () => ({ node: currentHit }),
        identify: () => 1,
        requireEnabled: () => undefined,
        isCssMaskedEditable,
      });
      runInContext(source, ctx);

      const runPrepareWrite = (): unknown =>
        runInContext("writeTarget({ type: 'prepare-write' })", ctx);

      // Hitting the masked <span> inside an unmasked contenteditable host throws SensitiveFieldError.
      currentHit = maskedChild;
      assert.throws(runPrepareWrite, SensitiveFieldError);

      // Hitting the outer unmasked contenteditable host (or unmasked sibling) ALSO throws SensitiveFieldError
      // because write would select/overwrite the masked editable descendant.
      currentHit = outerHost;
      assert.throws(runPrepareWrite, SensitiveFieldError);
      currentHit = unmaskedChild;
      assert.throws(runPrepareWrite, SensitiveFieldError);

      // An unmasked <input type="password"> inside contenteditable triggers the
      // matchesSelector(node, fields.sensitive) branch in hasSensitiveEditableDescendant.
      currentHit = passwordDescendantHost;
      assert.throws(runPrepareWrite, SensitiveFieldError);

      // A contenteditable="false" read-only badge inside contenteditable is NOT an editable secret.
      currentHit = nonEditableBadgeHost;
      assert.equal(runPrepareWrite(), nonEditableBadgeHost);
    },
  );
});

function runPressKeySensitiveGuards(): void {
  const makeEditableHost = (identity = 0, tabIndex = 0): FakeSensitiveElement =>
    new FakeSensitiveElement('div', {
      isContentEditable: true,
      attrs: { contenteditable: 'true' },
      tabIndex,
      identity,
    });
  const assertPressRejected = (
    harness: PressKeyHarness,
    command: Parameters<PressKeyHarness['press']>[0],
    expectedInvoked: boolean,
  ): void => {
    assert.throws(() => harness.press(command), SensitiveFieldError);
    assert.equal(harness.inputState.invoked, expectedInvoked);
    assert.deepEqual(harness.events, []);
  };

  // 1. contenteditable host containing a CSS-masked editable <span> is rejected before any input.
  {
    const host = makeEditableHost();
    host.append(
      new FakeSensitiveElement('span', {
        isContentEditable: true,
        security: 'disc',
      }),
    );
    assertPressRejected(
      createPressKeySecurityHarness(host),
      { key: 'ArrowDown' },
      false,
    );
  }

  // 2. contenteditable host containing an unmasked <input type="password"> exercises
  // matchesSelector(node, fields.sensitive) in hasSensitiveEditableDescendant.
  {
    const host = makeEditableHost();
    host.append(
      new FakeInputElement('input', {
        attrs: { type: 'password' },
        security: 'none',
      }),
    );
    assertPressRejected(
      createPressKeySecurityHarness(host),
      { key: 'ArrowDown' },
      false,
    );
  }

  // 3. hit guard: sensitive hit inside a non-sensitive focusable wrapper where
  // keyOwner resolves recipient = wrapper (clean) still rejects on hit.
  {
    const wrapper = new FakeSensitiveElement('div', { tabIndex: 0 });
    const otpHit = new FakeSensitiveElement('span', {
      attrs: { autocomplete: 'one-time-code' },
    });
    wrapper.append(otpHit);
    assertPressRejected(
      createPressKeySecurityHarness(otpHit),
      { key: 'ArrowDown' },
      false,
    );
  }

  // 4. pre-focus editor guard: when afterClick moves recipient to a clean
  // child inside a contenteditable host whose sibling is CSS-masked,
  // editableHost(recipient) !== recipient catches the enclosing sensitive editor.
  {
    const outerEditor = makeEditableHost(1, -1);
    const cleanChild = new FakeSensitiveElement('span', {
      isContentEditable: true,
      tabIndex: 0,
      identity: 2,
    });
    const maskedSibling = new FakeSensitiveElement('span', {
      isContentEditable: true,
      security: 'disc',
      identity: 3,
    });
    outerEditor.append(cleanChild, maskedSibling);
    const harness = createPressKeySecurityHarness(cleanChild);
    harness.setFocused(cleanChild);
    assertPressRejected(
      harness,
      { key: 'ArrowDown', afterClick: { focusBefore: 99 } },
      false,
    );
  }

  // 5. post-focus recipient guard: focus handler inserts a masked editable child
  // directly into recipient before keydown dispatches.
  {
    const editor = makeEditableHost();
    editor.onFocus = () => {
      editor.append(
        new FakeSensitiveElement('span', {
          isContentEditable: true,
          security: 'disc',
        }),
      );
    };
    assertPressRejected(
      createPressKeySecurityHarness(editor),
      { key: 'ArrowDown' },
      true,
    );
  }

  // 6. post-focus liveEditor guard: focus handler promotes an enclosing ancestor
  // into an editableHost (liveEditor !== recipient) and inserts a masked editable
  // sibling before keydown dispatches.
  {
    const outerContainer = new FakeSensitiveElement('div', {
      isContentEditable: false,
    });
    const focusableChild = new FakeSensitiveElement('span', {
      isContentEditable: false,
      tabIndex: 0,
    });
    outerContainer.append(focusableChild);
    focusableChild.onFocus = () => {
      outerContainer.isContentEditable = true;
      focusableChild.isContentEditable = true;
      outerContainer.append(
        new FakeSensitiveElement('span', {
          isContentEditable: true,
          security: 'disc',
        }),
      );
    };
    assertPressRejected(
      createPressKeySecurityHarness(focusableChild),
      { key: 'ArrowDown' },
      true,
    );
  }

  // 7. Positive control: a clean contenteditable host dispatches key events normally.
  {
    const cleanHost = makeEditableHost();
    cleanHost.append(
      new FakeSensitiveElement('span', { isContentEditable: true }),
    );
    const harness = createPressKeySecurityHarness(cleanHost);
    const result = harness.press({ key: 'ArrowDown' });
    assert.ok(typeof result === 'object' && result !== null);
    assert.equal(Reflect.get(result, 'type'), 'key-pressed');
    assert.deepEqual(harness.events, ['keydown:ArrowDown', 'keyup:ArrowDown']);
  }
}

void it('pressKey enforces real sensitive-field guards on hit, recipient, editableHost, and post-focus liveEditor mutations', async () => {
  await withGlobals(
    {
      Element: FakeSensitiveElement,
      HTMLElement: FakeSensitiveElement,
      HTMLInputElement: FakeInputElement,
      getComputedStyle: sensitiveComputedStyle,
    },
    runPressKeySensitiveGuards,
  );
});
