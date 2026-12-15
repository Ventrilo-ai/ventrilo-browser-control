import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createContext, runInContext } from 'node:vm';

import { pageTextSchema } from '../../src/browser-bridge/index.ts';
import {
  compilePageFunctions,
  directMembers,
  fakeDocumentGlobal,
  fakeDomInterface,
} from './page-functions.ts';

class FakeText {
  data: string;
  nodeType = 3;
  parentElement: FakeElement | null = null;
  childNodes: FakeNode[] = [];
  constructor(data: string) {
    this.data = data;
  }
}

class FakeElement {
  readonly #localName: string;
  tagName: string;
  attributes = new Map<string, string>();
  children: FakeNode[];
  parentElement: FakeElement | null = null;
  ownerDocument: unknown = null;
  isConnected = true;
  id = '';
  nodeType = 1;

  constructor(
    tagName: string,
    attrs: Record<string, string> = {},
    children: FakeNode[] = [],
  ) {
    this.#localName = tagName.toLowerCase();
    this.tagName = tagName.toUpperCase();
    for (const [key, value] of Object.entries(attrs)) {
      this.attributes.set(key, value);
      if (key === 'id') this.id = value;
    }
    this.children = children;
    for (const child of children) {
      if (child instanceof FakeElement) child.parentElement = this;
    }
  }

  get localName(): string {
    return this.#localName;
  }

  get childNodes(): FakeNode[] {
    return this.children;
  }

  get textContent(): string {
    return this.children
      .map((child) =>
        child instanceof FakeText ? child.data : child.textContent,
      )
      .join('');
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  getRootNode(): unknown {
    return this.ownerDocument;
  }

  matches(selector: string): boolean {
    if (selector.includes('password'))
      return this.getAttribute('type') === 'password';
    return (
      selector.includes('select') &&
      (this.#localName === 'input' ||
        this.#localName === 'textarea' ||
        this.#localName === 'select')
    );
  }
}

type FakeNode = FakeElement | FakeText;

class FakeInput extends FakeElement {
  type: string;
  value: string;
  labels: FakeElement[];
  constructor(
    attrs: Record<string, string> = {},
    value = '',
    labels: FakeElement[] = [],
  ) {
    super('input', attrs);
    this.type = attrs['type'] ?? 'text';
    this.value = value;
    this.labels = labels;
  }
}

class FakeTextArea extends FakeElement {
  value: string;
  labels: FakeElement[];
  constructor(
    attrs: Record<string, string> = {},
    value = '',
    labels: FakeElement[] = [],
  ) {
    super('textarea', attrs);
    this.value = value;
    this.labels = labels;
  }
}

class FakeSelect extends FakeElement {
  selectedOptions: { text: string }[];
  labels: FakeElement[];
  constructor(
    attrs: Record<string, string> = {},
    selectedOptions: { text: string }[] = [],
    labels: FakeElement[] = [],
  ) {
    super('select', attrs);
    this.selectedOptions = selectedOptions;
    this.labels = labels;
  }
}

class FakeImage extends FakeElement {
  alt: string;
  constructor(alt: string) {
    super('img', { alt });
    this.alt = alt;
  }
}

class FakeDocument {
  readonly kind = 'document';
}
Object.setPrototypeOf(FakeDocument.prototype, fakeDocumentGlobal.prototype);
class FakeShadowRoot {
  readonly kind = 'shadow';
}
Object.setPrototypeOf(FakeShadowRoot.prototype, fakeDomInterface().prototype);

const fullLabelSource = compilePageFunctions([
  'fullLabelOf',
  'legacyLabelOf',
  'valueOf',
]);

void describe('fullLabelOf', () => {
  const byId = new Map<string, FakeElement>();
  const doc = Object.assign(new FakeDocument(), {
    getElementById: (id: string) => byId.get(id) ?? null,
  });
  let omitValues = false;
  const context = createContext({
    exports: {},
    document: doc,
    Document: FakeDocument,
    ShadowRoot: FakeShadowRoot,
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: FakeTextArea,
    HTMLSelectElement: FakeSelect,
    HTMLImageElement: FakeImage,
    fields: { omitValueFromLabel: 'omit-marker' },
    fieldAncestor: () => omitValues,
    isNativeFileInput: () => false,
    attributeOf: (element: FakeElement, name: string) =>
      element.getAttribute(name),
    rootOf: (element: FakeElement) => element.getRootNode(),
    rootElementById: directMembers.rootElementById,
    labelText: (element: FakeElement) =>
      element.textContent.replace(/\s+/gu, ' ').trim(),
  });
  runInContext(fullLabelSource, context);

  function labelOf(element: FakeElement): string {
    context['element'] = element;
    const value: unknown = runInContext('fullLabelOf(element)', context);
    if (typeof value !== 'string')
      throw new Error('Expected string label from fullLabelOf');
    return value;
  }

  function legacyLabel(element: FakeElement): string {
    context['element'] = element;
    const value: unknown = runInContext('legacyLabelOf(element)', context);
    if (typeof value !== 'string')
      throw new Error('Expected string label from legacyLabelOf');
    return value;
  }

  void it('prefers aria-label, aria-labelledby, title, <label>, and placeholder in order', () => {
    const heading = new FakeElement('span', { id: 'search-lbl' }, [
      new FakeText('Query'),
    ]);
    const suffix = new FakeElement('span', { id: 'search-suffix' }, [
      new FakeText('filter'),
    ]);
    byId.set('search-lbl', heading);
    byId.set('search-suffix', suffix);
    const labelEl = new FakeElement('label', {}, [
      new FakeText('Email address'),
    ]);

    const withAria = new FakeInput(
      {
        'aria-label': ' Search table ',
        'aria-labelledby': 'search-lbl search-suffix',
        title: 'Title text',
        placeholder: 'Placeholder text',
      },
      'typed value',
      [labelEl],
    );
    assert.equal(labelOf(withAria), 'Search table');

    const withLabelledBy = new FakeInput({
      'aria-labelledby': 'search-lbl search-suffix',
      title: 'Title text',
    });
    withLabelledBy.ownerDocument = doc;
    assert.equal(labelOf(withLabelledBy), 'Query filter');

    const withTitle = new FakeInput({
      title: 'Sort ascending',
      placeholder: 'Ignored',
    });
    assert.equal(labelOf(withTitle), 'Sort ascending');

    const withLabel = new FakeInput({ placeholder: 'name@example.test' }, '', [
      labelEl,
    ]);
    assert.equal(labelOf(withLabel), 'Email address');

    const withPlaceholder = new FakeInput({ placeholder: 'Search rows...' });
    assert.equal(labelOf(withPlaceholder), 'Search rows...');

    const hiddenWithPlaceholder = new FakeInput({
      type: 'hidden',
      placeholder: 'Secret',
    });
    assert.equal(labelOf(hiddenWithPlaceholder), '');
  });

  void it('omits mutable values and masks sensitive inputs from labels', () => {
    omitValues = true;
    const textInput = new FakeInput({}, 'user-typed-secret');
    assert.equal(labelOf(textInput), '');

    const withPlaceholder = new FakeInput(
      { placeholder: 'Search entries' },
      'Tiger',
    );
    assert.equal(labelOf(withPlaceholder), 'Search entries');

    omitValues = false;
    const password = new FakeInput({ type: 'password' }, 'pw');
    assert.equal(labelOf(password), '••');
  });

  void it('legacyLabelOf resolves element.labels on form controls while keeping placeholder excluded', () => {
    const checkboxLabel = new FakeElement('label', { for: 'accept-box' }, [
      new FakeText('Accept terms'),
    ]);
    const checkbox = new FakeInput({ id: 'accept-box', type: 'checkbox' }, '', [
      checkboxLabel,
    ]);
    assert.equal(legacyLabel(checkbox), 'Accept terms');

    const placeholderOnly = new FakeInput({ placeholder: 'Search rows...' });
    assert.equal(legacyLabel(placeholderOnly), '');
  });

  void it('covers shadow aria-labelledby, textarea, select, image alt, submit button value, and legacy fallbacks', () => {
    const shadowHeading = new FakeElement('span', { id: 'shadow-lbl' }, [
      new FakeText('Shadow filter'),
    ]);
    const shadowRoot = Object.assign(new FakeShadowRoot(), {
      getElementById: (id: string) =>
        id === 'shadow-lbl' ? shadowHeading : null,
    });
    const shadowInput = new FakeInput({
      'aria-labelledby': 'missing-id shadow-lbl',
    });
    shadowInput.ownerDocument = shadowRoot;
    assert.equal(labelOf(shadowInput), 'Shadow filter');

    const areaLabel = new FakeElement('label', {}, [new FakeText('Bio')]);
    const area = new FakeTextArea({ placeholder: 'Write bio' }, 'hi', [
      areaLabel,
    ]);
    assert.equal(labelOf(area), 'Bio');
    assert.equal(labelOf(new FakeTextArea({ placeholder: 'Notes' })), 'Notes');

    const selectLabel = new FakeElement('label', {}, [new FakeText('Region')]);
    const selectWithOpt = new FakeSelect({}, [{ text: 'West' }], [selectLabel]);
    assert.equal(labelOf(selectWithOpt), 'Region');
    assert.equal(labelOf(new FakeSelect({}, [{ text: 'East' }])), 'East');

    const img = new FakeImage('Company logo');
    assert.equal(labelOf(img), 'Company logo');
    assert.equal(legacyLabel(img), 'Company logo');

    const submit = new FakeInput(
      { type: 'submit', placeholder: 'Ignored' },
      'Save changes',
    );
    assert.equal(labelOf(submit), 'Save changes');
    assert.equal(legacyLabel(submit), 'Save changes');

    const titled = new FakeElement('button', { title: 'Refresh' }, [
      new FakeText('Reload'),
    ]);
    assert.equal(legacyLabel(titled), 'Refresh');

    const textButton = new FakeElement('button', {}, [new FakeText('Run now')]);
    assert.equal(legacyLabel(textButton), 'Run now');
  });
});

const resolveSource = compilePageFunctions([
  'controlName',
  'normalizedControlName',
  'matchesControlLabel',
  'controlOwnsHit',
  'requireControl',
  'resolveControl',
  'resolveLiveControl',
]);

function expectControlThrows(
  resolve: (command: Record<string, unknown>) => unknown,
  command: Record<string, unknown>,
  pattern: RegExp,
): void {
  assert.throws(() => resolve(command), pattern);
}

async function expectLiveRejects(
  resolve: (command: Record<string, unknown>) => Promise<unknown>,
  command: Record<string, unknown>,
  pattern: RegExp,
): Promise<void> {
  await assert.rejects(() => resolve(command), pattern);
}

void describe('resolveControl and resolveLiveControl', () => {
  interface RefEntry {
    descriptor: {
      id: number;
      kind: 'control' | 'text';
      label: string;
      rects: { x: number; y: number; width: number; height: number }[];
    };
    node: FakeElement;
    fingerprint: string;
    legacyLabel?: string;
  }

  function setup(entries: RefEntry[], editableNodes: Set<FakeElement>) {
    const doc: { body: FakeElement; documentElement: FakeElement } = {
      body: new FakeElement('body'),
      documentElement: new FakeElement('html'),
    };
    for (const entry of entries) entry.node.ownerDocument = doc;
    const refs = new Map<number, RefEntry>(
      entries.map((entry) => [entry.descriptor.id, entry]),
    );
    let capture: {
      id: string;
      width: number;
      height: number;
      nodes: Map<number, RefEntry>;
    } | null = {
      id: 'cap-1',
      width: 800,
      height: 600,
      nodes: refs,
    };
    let discarded = 0;
    let settled = 0;
    let hitTarget: FakeElement | null = null;
    class StaleSourceReferenceError extends Error {}

    const context = createContext({
      exports: {},
      ofDocument: directMembers.ofDocument,
      document: doc,
      StaleSourceReferenceError,
      owned: (name: string) =>
        name === 'ventriloMeasuredPage' ? capture : null,
      writeHost: (node: FakeElement) => (editableNodes.has(node) ? node : null),
      sourceReference: (_id: string, elementId: number) => {
        const found = refs.get(elementId);
        if (found === undefined) throw new StaleSourceReferenceError('Missing');
        return found;
      },
      withinBudget: () => undefined,
      hitAtPoint: () => hitTarget,
      targetAtPoint: ({ x, y }: { x: number; y: number }) => ({
        elementId: hitTarget?.id === 'search-id' ? 2 : 1,
        x,
        y,
        frame: false,
      }),
      visibleReferenceRects: (node: FakeElement) =>
        entries.find((entry) => entry.node === node)?.descriptor.rects ?? [],
      containsPoint: (
        rect: { x: number; y: number; width: number; height: number },
        x: number,
        y: number,
      ) =>
        x >= rect.x &&
        x < rect.x + rect.width &&
        y >= rect.y &&
        y < rect.y + rect.height,
      fingerprint: (node: FakeElement) =>
        entries.find((entry) => entry.node === node)?.fingerprint ?? '',
      labelOf: (node: FakeElement) =>
        entries.find((entry) => entry.node === node)?.descriptor.label ?? '',
      legacyLabelOf: (node: FakeElement) =>
        node.getAttribute('aria-label') ??
        node.getAttribute('title') ??
        entries.find((entry) => entry.node === node)?.descriptor.label ??
        '',
      styleOf: () => ({ opacity: '1' }),
      parentOf: (node: FakeElement) => node.parentElement,
      elementKind: (node: FakeElement) =>
        entries.some(
          (entry) => entry.node === node && entry.descriptor.kind === 'control',
        )
          ? 'control'
          : 'text',
      requireEnabled: () => undefined,
      ofNode: (node: object, key: string): unknown => Reflect.get(node, key),
      beginObservation: () => undefined,
      settleStyle: () => {
        settled++;
        return Promise.resolve();
      },
      collect: (id: string) => {
        capture = { id, width: 1024, height: 768, nodes: refs };
        return capture;
      },
      endObservation: () => Promise.resolve(),
      discardCapture: () => {
        discarded++;
        capture = null;
      },
    });
    runInContext(resolveSource, context);
    return {
      setHit: (el: FakeElement | null) => {
        hitTarget = el;
      },
      settled: () => settled,
      discarded: () => discarded,
      resolveControl: (command: Record<string, unknown>): unknown => {
        context['command'] = command;
        const result: unknown = runInContext(
          'resolveControl(command)',
          context,
        );
        return result;
      },
      resolveLiveControl: async (
        command: Record<string, unknown>,
      ): Promise<unknown> => {
        context['command'] = command;
        const result: unknown = await runInContext(
          'resolveLiveControl(command)',
          context,
        );
        return result;
      },
    };
  }

  void it('matches exact first, then case-insensitive / trimmed [: *], refuses ambiguity, and filters editable controls', async () => {
    const exactButton = new FakeElement('button');
    const colonButton = new FakeElement('button');
    const searchInput = new FakeInput({ id: 'search-id' });
    const entries: RefEntry[] = [
      {
        descriptor: {
          id: 1,
          kind: 'control',
          label: 'Search',
          rects: [{ x: 10, y: 10, width: 80, height: 30 }],
        },
        node: exactButton,
        fingerprint: 'fp-1',
      },
      {
        descriptor: {
          id: 2,
          kind: 'control',
          label: 'Search:',
          rects: [{ x: 10, y: 50, width: 120, height: 30 }],
        },
        node: colonButton,
        fingerprint: 'fp-2',
      },
      {
        descriptor: {
          id: 3,
          kind: 'control',
          label: 'Filter rows *',
          rects: [{ x: 10, y: 100, width: 150, height: 30 }],
        },
        node: searchInput,
        fingerprint: 'fp-3',
      },
    ];
    const harness = setup(entries, new Set([searchInput]));

    // Exact match wins over normalized fallback 'Search:'.
    harness.setHit(exactButton);
    assert.deepEqual(
      structuredClone(
        harness.resolveControl({
          type: 'resolve-control',
          captureId: 'cap-1',
          label: 'Search',
        }),
      ),
      { type: 'resolved-control', controlId: 1, elementId: 1, x: 50, y: 25 },
    );

    // Case-insensitive + stripped ':' / '*' fallback resolves unique candidate.
    harness.setHit(searchInput);
    assert.deepEqual(
      structuredClone(
        harness.resolveControl({
          type: 'resolve-control',
          captureId: 'cap-1',
          label: 'filter rows',
          kind: 'editable',
        }),
      ),
      { type: 'resolved-control', controlId: 3, elementId: 2, x: 85, y: 115 },
    );

    // Ambiguity when no exact match matches and multiple candidates normalize identically.
    expectControlThrows(
      harness.resolveControl,
      {
        type: 'resolve-control',
        captureId: 'cap-1',
        label: 'SEARCH',
      },
      /ambiguous/u,
    );

    // kind: 'editable' excludes non-editable buttons even when label matches.
    expectControlThrows(
      harness.resolveControl,
      {
        type: 'resolve-control',
        captureId: 'cap-1',
        label: 'Search',
        kind: 'editable',
      },
      /editable control/u,
    );

    // resolveLiveControl settles, collects, resolves, and discards capture on error.
    harness.setHit(exactButton);
    const live = await harness.resolveLiveControl({
      type: 'resolve-live-control',
      captureId: 'cap-live',
      label: 'Search',
      untilMs: Date.now() + 5000,
    });
    assert.deepEqual(structuredClone(live), {
      type: 'resolved-live-control',
      captureId: 'cap-live',
      width: 1024,
      height: 768,
      controlId: 1,
      elementId: 1,
      x: 50,
      y: 25,
    });
    assert.equal(harness.settled(), 1);
    assert.equal(harness.discarded(), 0);

    await expectLiveRejects(
      harness.resolveLiveControl,
      {
        type: 'resolve-live-control',
        captureId: 'cap-miss',
        label: 'Missing button',
        untilMs: Date.now() + 5000,
      },
      /No captured visible control/u,
    );
    assert.equal(harness.discarded(), 1);
  });

  void it('preserves legacy title matching and refuses fuzzy fallback when strict is true', () => {
    const labelledButton = new FakeElement('button', { title: 'Continue' });
    const entries: RefEntry[] = [
      {
        descriptor: {
          id: 1,
          kind: 'control',
          label: 'Proceed',
          rects: [{ x: 10, y: 10, width: 80, height: 30 }],
        },
        node: labelledButton,
        fingerprint: 'fp-strict',
        legacyLabel: 'Continue',
      },
    ];
    const harness = setup(entries, new Set());
    harness.setHit(labelledButton);

    assert.deepEqual(
      structuredClone(
        harness.resolveControl({
          type: 'resolve-control',
          captureId: 'cap-1',
          label: 'Continue',
          strict: true,
        }),
      ),
      { type: 'resolved-control', controlId: 1, elementId: 1, x: 50, y: 25 },
    );

    expectControlThrows(
      harness.resolveControl,
      {
        type: 'resolve-control',
        captureId: 'cap-1',
        label: 'continue:',
        strict: true,
      },
      /No captured visible control/u,
    );
  });

  void it('strict resolution matches captured legacyLabel rather than a live post-capture label mutation', () => {
    const mutatedCancel = new FakeElement('button', { title: 'Confirm' });
    const confirmButton = new FakeElement('button', { title: 'Confirm' });
    const entries: RefEntry[] = [
      {
        descriptor: {
          id: 1,
          kind: 'control',
          label: 'Cancel',
          rects: [{ x: 10, y: 10, width: 80, height: 30 }],
        },
        node: mutatedCancel,
        fingerprint: 'fp-mutated',
        legacyLabel: 'Cancel',
      },
      {
        descriptor: {
          id: 2,
          kind: 'control',
          label: 'Confirm',
          rects: [{ x: 10, y: 60, width: 80, height: 30 }],
        },
        node: confirmButton,
        fingerprint: 'fp-confirm',
        legacyLabel: 'Confirm',
      },
    ];
    const harness = setup(entries, new Set());
    harness.setHit(confirmButton);

    assert.deepEqual(
      structuredClone(
        harness.resolveControl({
          type: 'resolve-control',
          captureId: 'cap-1',
          label: 'Confirm',
          strict: true,
        }),
      ),
      { type: 'resolved-control', controlId: 2, elementId: 1, x: 50, y: 75 },
    );

    // Non-strict punctuation-only query must not match punctuation labels; strict requireControl rejects post-capture mutation.
    expectControlThrows(
      harness.resolveControl,
      { type: 'resolve-control', captureId: 'cap-1', label: ':::' },
      /No captured visible control/u,
    );
    mutatedCancel.attributes.set('title', 'Edited live');
    expectControlThrows(
      harness.resolveControl,
      {
        type: 'resolve-control',
        captureId: 'cap-1',
        label: 'Cancel',
        strict: true,
      },
      /./u,
    );
  });
});

const extractSource = compilePageFunctions(
  ['extractDocumentText'],
  new URL('../../extension/dom-capture/text.ts', import.meta.url),
);

void describe('extractDocumentText field markers', () => {
  void it('emits [Field: label] markers matching fullLabelOf precedence and excludes sensitive fields', async () => {
    const byId = new Map<string, FakeElement>();
    const heading = new FakeElement('span', { id: 'filter-heading' }, [
      new FakeText('Filter table'),
    ]);
    byId.set('filter-heading', heading);

    const emailLabel = new FakeElement('label', { for: 'email-field' }, [
      new FakeText('Work email'),
    ]);
    const labelledByInput = new FakeInput({
      'aria-labelledby': 'filter-heading',
      placeholder: 'Ignored placeholder',
    });
    const titledInput = new FakeInput({ title: 'Company name' });
    const labeledInput = new FakeInput({ id: 'email-field' }, '', [emailLabel]);

    const wrappedSelect = new FakeSelect({ id: 'wrapped-select' }, [
      { text: 'Canada' },
    ]);
    wrappedSelect.children = [
      new FakeElement('option', {}, [new FakeText('Canada')]),
    ];
    const wrappedCountryLabel = new FakeElement(
      'label',
      { for: 'wrapped-select' },
      [new FakeText('Country '), wrappedSelect],
    );
    wrappedSelect.labels = [wrappedCountryLabel];
    const body = new FakeElement('body', {}, [
      new FakeElement('h1', {}, [new FakeText('Directory')]),
      new FakeElement('label', {}, [
        new FakeInput({
          type: 'search',
          'aria-label': 'Search table',
        }),
      ]),
      labelledByInput,
      titledInput,
      emailLabel,
      labeledInput,
      wrappedCountryLabel,
      new FakeElement('li', {}, [new FakeInput({ 'aria-label': 'List task' })]),
      new FakeElement('textarea', { placeholder: 'Notes' }),
      new FakeInput({ type: 'password', 'aria-label': 'Password' }),
      new FakeInput({ type: 'hidden', 'aria-label': 'Token' }),
    ]);
    const doc = Object.assign(new FakeDocument(), {
      baseURI: 'https://example.test/',
      title: 'Directory',
      querySelector: () => body,
      getElementById: (id: string) => byId.get(id) ?? null,
      createTreeWalker(
        root: FakeNode,
        whatToShow: number,
        filter?: { acceptNode?: (node: FakeNode) => number },
      ) {
        const nodes: FakeNode[] = [];
        function walk(node: FakeNode, checkFilter: boolean): void {
          if (checkFilter && node !== root) {
            const wantsElement = (whatToShow & 1) !== 0;
            const wantsText = (whatToShow & 4) !== 0;
            const typeMatch = node.nodeType === 1 ? wantsElement : wantsText;
            const verdict = typeMatch ? (filter?.acceptNode?.(node) ?? 1) : 3;
            if (verdict === 2) return;
            if (verdict === 1) nodes.push(node);
          }
          for (const child of node.childNodes) walk(child, true);
        }
        walk(root, false);
        let index = 0;
        return {
          nextNode: (): FakeNode | null =>
            index < nodes.length ? (nodes[index++] ?? null) : null,
        };
      },
    });
    for (const el of [
      labelledByInput,
      titledInput,
      labeledInput,
      wrappedSelect,
      wrappedCountryLabel,
    ])
      el.ownerDocument = doc;
    if (!('getRootNode' in FakeText.prototype)) {
      Object.defineProperty(FakeText.prototype, 'getRootNode', {
        configurable: true,
        value() {
          return doc;
        },
      });
    }

    const context = createContext({
      exports: {},
      document: doc,
      Document: FakeDocument,
      ShadowRoot: FakeShadowRoot,
      location: { href: 'https://example.test/' },
      window: {},
      EventTarget: { prototype: { dispatchEvent: () => true } },
      Event,
      Date,
      Node: FakeElement,
      NodeFilter: {
        SHOW_ELEMENT: 1,
        SHOW_TEXT: 4,
        FILTER_ACCEPT: 1,
        FILTER_REJECT: 2,
        FILTER_SKIP: 3,
      },
      Element: FakeElement,
      Text: FakeText,
      HTMLElement: FakeElement,
      HTMLInputElement: FakeInput,
      HTMLTextAreaElement: FakeTextArea,
      HTMLSelectElement: FakeSelect,
      HTMLAnchorElement: class extends FakeElement {},
      HTMLSlotElement: class extends FakeElement {},
      HTMLDetailsElement: class extends FakeElement {},
      chrome: { dom: { openOrClosedShadowRoot: () => null } },
      getComputedStyle: () => ({}),
      performance,
      crypto,
      URL,
      URLSearchParams,
    });
    runInContext(extractSource, context);
    const parsed = pageTextSchema.parse(
      await runInContext(
        "extractDocumentText('input[type=\"password\"]', 'test-settle', () => false)",
        context,
      ),
    );
    assert.ok(parsed.text.includes('[Field: Search table]'));
    assert.ok(parsed.text.includes('[Field: Filter table]'));
    assert.doesNotMatch(parsed.text, /\[Field: Ignored placeholder\]/u);
    assert.ok(parsed.text.includes('[Field: Company name]'));
    assert.ok(parsed.text.includes('[Field: Work email]'));
    assert.ok(parsed.text.includes('[Field: Country]'));
    assert.doesNotMatch(parsed.text, /\[Field: Country Canada\]/u);
    assert.ok(parsed.text.includes('[Field: List task]'));
    assert.ok(parsed.text.includes('[Field: Notes]'));
    assert.doesNotMatch(parsed.text, /\[Field: Password\]/u);
    assert.doesNotMatch(parsed.text, /\[Field: Token\]/u);
  });
});
