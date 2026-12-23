import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';

import { compilePageFunctions, directMembers } from './page-functions.ts';

import { fieldSelectors } from '../../extension/dom-capture/fields.ts';

interface SelectionRange {
  startContainer: object;
  startOffset: number;
  endContainer: object;
  endOffset: number;
}
interface NativeSelection {
  text: string;
  ranges: SelectionRange[];
}
type Listener = () => void;

class Editor {
  type = 'number';
  readonly localName: string = 'input';
  readonly isContentEditable: boolean = false;
  readonly childNodes: (Editor | RichText)[] = [];
  parentElement: RichElement | null = null;
  value = '98765';
  sensitive = false;
  readOnly = false;
  isConnected = true;
  validity = { badInput: false };
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  selections = 0;
  readonly listeners = new Map<string, Set<Listener>>();
  parentNode: object | null = { childNodes: { item: () => this } };
  root: object = {};
  ownerDocument: object = {};
  onSelect: (() => void) | undefined;
  onDispatch: ((event: Paste) => boolean) | undefined;
  get previousSibling(): Editor | RichText | null {
    return sibling(this, -1);
  }
  get nextSibling(): Editor | RichText | null {
    return sibling(this, 1);
  }
  getRootNode(): object {
    return this.root;
  }
  getAttribute(): null {
    return null;
  }
  matches(selector: string): boolean {
    assert.equal(selector, fieldSelectors.sensitive);
    return this.sensitive;
  }
  select(): void {
    this.selections += 1;
    if (this.type === 'text') {
      this.selectionStart = 0;
      this.selectionEnd = this.value.length;
    }
    this.onSelect?.();
  }
  // Bubbles to the nearest listening ancestor.
  dispatchEvent(event: Paste): boolean {
    event.target ??= this;
    if (this.onDispatch !== undefined) return this.onDispatch(event);
    return this.parentElement?.dispatchEvent(event) ?? true;
  }
  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }
  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }
  emit(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }
}
class Input extends Editor {}
class Textarea extends Editor {}
class RichElement extends Editor {
  override readonly localName: string;
  override readonly isContentEditable = true;
  readonly attributes = new Set<string>();
  shadowRoot: object | null = null;
  constructor(localName = 'div', ...children: (Editor | RichText)[]) {
    super();
    this.localName = localName;
    this.parentNode = null;
    this.append(...children);
  }
  append(...children: (Editor | RichText)[]): void {
    this.childNodes.push(...children);
    for (const child of children) {
      child.parentElement = this;
      child.parentNode = this;
    }
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
}
class LineBreak extends RichElement {
  constructor() {
    super('br');
  }
}
class Picture extends RichElement {
  readonly alt: string;
  readonly offsetWidth: number;
  readonly offsetHeight: number;
  constructor(
    shown: {
      src?: true;
      srcset?: true;
      alt?: string;
      width?: number;
      height?: number;
    } = {},
  ) {
    super('img');
    if (shown.src) this.attributes.add('src');
    if (shown.srcset) this.attributes.add('srcset');
    this.alt = shown.alt ?? '';
    this.offsetWidth = shown.width ?? 0;
    this.offsetHeight = shown.height ?? 0;
  }
}
class RichText {
  parentElement: RichElement | null = null;
  parentNode: RichElement | null = null;
  readonly childNodes: readonly never[] = [];
  readonly length: number;
  constructor(length: number) {
    this.length = length;
  }
  get previousSibling(): Editor | RichText | null {
    return sibling(this, -1);
  }
  get nextSibling(): Editor | RichText | null {
    return sibling(this, 1);
  }
}
function sibling(
  node: Editor | RichText,
  step: number,
): Editor | RichText | null {
  const siblings = node.parentElement?.childNodes ?? [];
  return siblings[siblings.indexOf(node) + step] ?? null;
}
class Transfer {
  readonly data = new Map<string, string>();
  setData(type: string, value: string): void {
    this.data.set(type, value);
  }
}
class Paste {
  target: Editor | null = null;
  readonly type: string;
  readonly init: {
    clipboardData: Transfer;
    bubbles: boolean;
    cancelable: boolean;
    composed: boolean;
  };
  constructor(type: string, init: Paste['init']) {
    this.type = type;
    this.init = init;
  }
}
class PageDocument {
  activeElement: object | null = null;
}
class Shadow {
  activeElement: object | null = null;
  host = new Editor();
}
interface NumberState {
  selection: unknown;
}
interface WriteContract {
  target: () => unknown;
  begin: (editor: Editor) => NumberState | null;
  select: (editor: Editor) => unknown;
  matches: (editor: Editor, selection: unknown, pasting: boolean) => boolean;
  write: (command: { text: string; captureId: string }) => unknown;
  releaseCapture: () => void;
}
function isContract(value: unknown): value is WriteContract {
  return (
    typeof value === 'object' &&
    value !== null &&
    ['target', 'begin', 'select', 'matches', 'write', 'releaseCapture'].every(
      (name) => typeof Reflect.get(value, name) === 'function',
    )
  );
}

const writeSource = compilePageFunctions([
  'isTextControl',
  'editableHost',
  'fieldAncestor',
  'hasSensitiveEditableDescendant',
  'requireOrdinaryInput',
  'requireObservableDocument',
  'writeTarget',
  'beginNumberWrite',
  'numberWriteMatches',
  'hasEditorFocus',
  'selectForWrite',
  'readNumberSelection',
  'writeSelectionMatches',
  'editableContainer',
  'paddingImage',
  'selectionStartsEditor',
  'selectionEndsEditor',
  'write',
  'withFieldFocus',
  'insertNatively',
  'retainCapture',
  'requirePreparedEditor',
]);

function fixture(
  value = '98765',
  badInput = false,
  editor: Editor = new Input(),
) {
  editor.value = value;
  editor.validity.badInput = badInput;
  const document = new PageDocument();
  document.activeElement = editor;
  editor.root = document;
  editor.ownerDocument = document;
  let selection: NativeSelection | null = null;
  function selected(): NativeSelection {
    const parent = editor.parentNode;
    assert.ok(parent);
    return {
      text: editor.value,
      ranges: [
        {
          startContainer: parent,
          startOffset: 0,
          endContainer: parent,
          endOffset: 1,
        },
      ],
    };
  }
  editor.onSelect = () => {
    selection = selected();
  };
  const commands: string[] = [];
  // The command before each time the page's world was asked to resolve style.
  const resolvedAfter: (string | undefined)[] = [];
  const native: {
    deleteCompletes: boolean;
    /** Whether a page listener takes the paste and cancels it. */
    handlesPaste: boolean;
    insertCompletes: boolean;
    duringPaste: (() => void) | undefined;
    readonly pastes: Paste[];
    readonly inserted: string[];
  } = {
    deleteCompletes: true,
    handlesPaste: false,
    insertCompletes: true,
    duringPaste: undefined,
    pastes: [],
    inserted: [],
  };
  editor.onDispatch = (event) => {
    commands.push(event.type);
    native.pastes.push(event);
    native.duringPaste?.();
    return !native.handlesPaste;
  };
  const prepared: {
    editor: Editor;
    hit: Editor;
    root: object;
    contents: string;
    associatedControl: null;
    activation: null;
    number: NumberState | null;
  } = {
    editor,
    hit: editor,
    root: document,
    contents: value,
    associatedControl: null,
    activation: null,
    number: null,
  };
  const capture = {
    id: 'view',
    preparedWrite: prepared,
    nodes: new Map([[1, { node: editor }]]),
  };
  const runtime: unknown = runInNewContext(
    `
    ${writeSource}
    ({target: () => writeTarget({type: 'validate-native-write'}), begin: beginNumberWrite,
      select: selectForWrite,
      matches: writeSelectionMatches, write: command => write({...command, elementId: 1}),
      releaseCapture: () => retainCapture({preparedWrite: prepared, nodes: new Map()}).release()})
  `,
    {
      ...directMembers,
      resolveStyle: () => {
        resolvedAfter.push(commands.at(-1));
      },
      EventTarget: Editor,
      HTMLElement: Editor,
      HTMLBRElement: LineBreak,
      HTMLInputElement: Input,
      HTMLTextAreaElement: Textarea,
      Element: Editor,
      HTMLImageElement: Picture,
      CharacterData: RichText,
      DataTransfer: Transfer,
      ClipboardEvent: Paste,
      Document: PageDocument,
      ShadowRoot: Shadow,
      chrome: {
        dom: {
          openOrClosedShadowRoot: (node: RichElement) => node.shadowRoot,
        },
      },
      document: Object.assign(document, {
        getSelection: () =>
          selection === null
            ? null
            : {
                toString: () => selection?.text ?? '',
                getComposedRanges: () => selection?.ranges ?? [],
              },
        execCommand: (command: string, _ui?: boolean, value?: string) => {
          commands.push(command);
          if (command === 'delete' && native.deleteCompletes) {
            editor.value = '';
            editor.validity.badInput = false;
          }
          if (command !== 'insertText') return true;
          assert.ok(value !== undefined);
          native.inserted.push(value);
          return native.insertCompletes;
        },
      }),
      window: {
        setTimeout: () => 1,
        clearTimeout: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      },
      prepared,
      inputState: { invoked: false },
      owned: (key: string) =>
        key === 'ventriloMeasuredPage' ? capture : undefined,
      StaleSourceReferenceError: Error,
      UnsupportedEditingSurfaceError: Error,
      SensitiveFieldError: Error,
      fields: fieldSelectors,
      isCssMaskedEditable: () => false,
      withinBudget: () => undefined,
      parentOf: () => null,
      pointReference: () => ({ node: editor }),
      requireBatchLifetime: () => undefined,
      resetMeasurements: () => undefined,
      writeHost: () => editor,
      interactionTarget: () => editor,
      requireEnabled: () => undefined,
      validatePointLayers: () => undefined,
      consumeInputCapture: () => undefined,
      editorContents: (target: Editor) => target.value,
    },
  );
  if (!isContract(runtime)) throw new Error('Unexpected write contract');
  const contract = runtime;
  function prepare(): NumberState {
    const state = contract.begin(editor);
    assert.ok(state);
    prepared.number = state;
    state.selection = contract.select(editor);
    return state;
  }
  return {
    editor,
    document,
    contract,
    commands,
    resolvedAfter,
    native,
    prepare,
    changeSelection: (next: NativeSelection | null) => {
      selection = next;
    },
    selected,
  };
}

void it('refuses a sensitive editor at both write admission and dispatch', () => {
  const { editor, contract, commands } = fixture();
  assert.equal(contract.target(), editor);
  editor.sensitive = true;
  assert.throws(() => contract.target(), /complete it directly in Chrome/u);
  assert.throws(
    () => contract.write({ text: 'xxxx', captureId: 'view' }),
    /complete it directly in Chrome/u,
  );
  assert.deepEqual(commands, []);
});

// Expected outcomes below come from the documented write contract and adverse
// cases, independently of the source predicates the VM executes.
void it('preflights writable numbers and text, rejecting readonly fields before input', () => {
  const { contract, editor } = fixture();
  assert.equal(contract.target(), editor);
  editor.readOnly = true;
  assert.throws(() => contract.target(), /read-only/);
  editor.readOnly = false;
  editor.type = 'text';
  assert.equal(contract.target(), editor);
  const selection = contract.select(editor);
  assert.equal(contract.matches(editor, selection, true), true);
  editor.selectionStart = 1;
  assert.equal(contract.matches(editor, selection, true), false);
});

void it('reselects empty, populated, signed and exponent numbers before one insertion', () => {
  for (const value of ['', '98765', '-12.75', '6.02e23']) {
    const f = fixture(value);
    f.prepare();
    const result = f.contract.write({ text: 'xxxxx', captureId: 'view' });
    assert.ok(typeof result === 'object' && result !== null);
    assert.equal(Reflect.get(result, 'type'), 'written');
    assert.equal(f.editor.selections, 2);
    assert.deepEqual(f.commands, ['paste', 'insertText']);
    assert.equal(f.editor.listeners.get('input')?.size, 0);
  }
});

const plain = 'text/plain';

void it('gives the exact text to an editor that handles paste and inserts nothing natively', () => {
  const f = fixture();
  f.prepare();
  f.native.handlesPaste = true;
  const text = '  first line\nsecond\tline <b>&amp;</b> \u{1f600}\n';
  f.contract.write({ text, captureId: 'view' });
  assert.deepEqual(f.commands, ['paste']);
  const [paste] = f.native.pastes;
  assert.ok(paste);
  assert.deepEqual([...paste.init.clipboardData.data], [[plain, text]]);
  assert.deepEqual(
    [paste.init.bubbles, paste.init.cancelable, paste.init.composed],
    [true, true, true],
  );
  assert.equal(f.editor.listeners.get('input')?.size, 0);
});

void it('inserts the exact text natively when the editor leaves paste to the browser', () => {
  const f = fixture();
  f.prepare();
  const text = '  first line\nsecond\tline <b>&amp;</b> \u{1f600}\n';
  f.contract.write({ text, captureId: 'view' });
  assert.deepEqual(f.commands, ['paste', 'insertText']);
  // The page's world resolves what the paste's handlers changed before the
  // native insertion, which restyles in Capture's own world.
  assert.deepEqual(f.resolvedAfter, ['paste']);
  assert.deepEqual(f.native.inserted, [text]);
  assert.deepEqual(
    f.native.pastes.map((paste) => paste.init.clipboardData.data.get(plain)),
    [text],
  );
});

void it('inserts nothing natively once a paste listener moves focus or selection', () => {
  for (const move of [
    (f: ReturnType<typeof fixture>) => {
      f.document.activeElement = null;
    },
    (f: ReturnType<typeof fixture>) => {
      f.changeSelection(null);
    },
  ]) {
    const f = fixture();
    f.prepare();
    f.native.duringPaste = () => {
      move(f);
    };
    assert.throws(
      () => f.contract.write({ text: 'next', captureId: 'view' }),
      /while handling paste\. Nothing was inserted natively/u,
    );
    assert.deepEqual(f.commands, ['paste']);
    assert.equal(f.editor.listeners.get('input')?.size, 0);
  }
});

void it('bounds the line breaks of a native insertion, not of a handled paste', () => {
  const most = 'line\n'.repeat(1_000);
  const f = fixture();
  f.prepare();
  f.contract.write({ text: most, captureId: 'view' });
  assert.deepEqual(f.native.inserted, [most]);

  const beyond = fixture();
  beyond.prepare();
  assert.throws(
    () => beyond.contract.write({ text: `${most}\n`, captureId: 'view' }),
    (error: unknown) => {
      // The error belongs to the page's realm, so it is read structurally.
      const message: unknown =
        typeof error === 'object' && error !== null
          ? Reflect.get(error, 'message')
          : undefined;
      assert.ok(typeof message === 'string');
      assert.match(
        message,
        /at most 1000 line breaks\. The text has 1001\. Nothing was inserted natively/u,
      );
      // The message counts the text and never quotes it.
      assert.ok(!message.includes('line\n'));
      return true;
    },
  );
  assert.deepEqual(beyond.commands, ['paste']);

  const handled = fixture();
  handled.prepare();
  handled.native.handlesPaste = true;
  handled.contract.write({ text: `${most}\n`, captureId: 'view' });
  assert.deepEqual(handled.commands, ['paste']);

  // Chrome breaks a line at a carriage return too, and once at the pair.
  const pairs = fixture();
  pairs.prepare();
  pairs.contract.write({ text: 'line\r\n'.repeat(1_000), captureId: 'view' });
  assert.deepEqual(pairs.commands, ['paste', 'insertText']);
  const returns = fixture();
  returns.prepare();
  assert.throws(
    () =>
      returns.contract.write({
        text: 'line\r'.repeat(1_001),
        captureId: 'view',
      }),
    /The text has 1001\./u,
  );
  assert.deepEqual(returns.commands, ['paste']);
});

void it('lets a number field listener take the paste, then releases its listener', () => {
  const f = fixture('98765');
  f.prepare();
  f.native.handlesPaste = true;
  f.contract.write({ text: '42', captureId: 'view' });
  assert.deepEqual(f.commands, ['paste']);
  assert.equal(f.native.pastes[0]?.target, f.editor);
  assert.equal(f.editor.listeners.get('input')?.size, 0);
});

void it('dispatches the paste at the editing host, not at an element inside it', () => {
  const strong = new RichElement('strong', new RichText(5));
  const editor = new RichElement('div', new RichElement('p', strong));
  const f = fixture('first', false, editor);
  f.changeSelection({
    text: 'first',
    ranges: [
      {
        startContainer: editor,
        startOffset: 0,
        endContainer: editor,
        endOffset: 1,
      },
    ],
  });
  f.contract.write({ text: 'next', captureId: 'view' });
  assert.equal(f.native.pastes[0]?.target, editor);
});

void it('reports a native insertion that Chrome rejects', () => {
  const f = fixture();
  f.prepare();
  f.native.insertCompletes = false;
  assert.throws(
    () => f.contract.write({ text: 'next', captureId: 'view' }),
    /rejected native text insertion/u,
  );
  assert.deepEqual(f.commands, ['paste', 'insertText']);
});

void it('uses native deletion for clearing, including hidden bad-input text', () => {
  const f = fixture('', true);
  f.prepare();
  f.contract.write({ text: '', captureId: 'view' });
  assert.equal(f.editor.selections, 2);
  assert.deepEqual(f.commands, ['delete']);
  assert.equal(f.editor.listeners.get('input')?.size, 0);
});

void it('rejects partial, collapsed, unrelated, and missing selection before native dispatch', () => {
  const f = fixture();
  const state = f.prepare();
  const original = f.selected();
  const unrelated = {};
  for (const next of [
    { ...original, text: '8765' },
    { ...original, text: '' },
    {
      text: original.text,
      ranges: [
        {
          startContainer: unrelated,
          startOffset: 0,
          endContainer: unrelated,
          endOffset: 1,
        },
      ],
    },
    {
      text: original.text,
      ranges: original.ranges.map((range) => ({ ...range, endOffset: 2 })),
    },
    {
      text: original.text,
      ranges: original.ranges.map((range) => ({
        ...range,
        endContainer: unrelated,
      })),
    },
    { text: original.text, ranges: [] },
    null,
  ]) {
    f.changeSelection(next);
    assert.equal(f.contract.matches(f.editor, state.selection, true), false);
    assert.throws(
      () => f.contract.write({ text: 'x', captureId: 'view' }),
      /selection/,
    );
  }
  assert.deepEqual(f.commands, []);
  f.contract.releaseCapture();
  assert.equal(f.editor.listeners.get('input')?.size, 0);
});

void it('rejects loss of focus and loss of selection during final reselection', () => {
  const f = fixture();
  f.prepare();
  f.document.activeElement = null;
  assert.throws(
    () => f.contract.write({ text: 'x', captureId: 'view' }),
    /lost focus/,
  );
  f.document.activeElement = f.editor;
  f.editor.onSelect = () => {
    f.changeSelection(null);
  };
  assert.throws(
    () => f.contract.write({ text: 'x', captureId: 'view' }),
    /selection/,
  );
  assert.deepEqual(f.commands, []);
  f.contract.releaseCapture();
});

void it('pastes at the caret of a blank editor and refuses to clear there', () => {
  const heading = new RichElement('h2', new LineBreak());
  const editor = new RichElement('div', heading);
  const f = fixture('', false, editor);
  f.changeSelection({
    text: '',
    ranges: [
      {
        startContainer: heading,
        startOffset: 0,
        endContainer: heading,
        endOffset: 0,
      },
    ],
  });
  assert.throws(
    () => f.contract.write({ text: '', captureId: 'view' }),
    /selection changed/,
  );
  f.contract.write({ text: 'xxxx', captureId: 'view' });
  assert.deepEqual(f.commands, ['paste', 'insertText']);

  // An authored hard break is content the caret does not cover.
  heading.append(new LineBreak());
  assert.throws(
    () => f.contract.write({ text: 'xxxx', captureId: 'view' }),
    /selection changed/,
  );
  assert.deepEqual(f.commands, ['paste', 'insertText']);
});

void it('accepts whole nested text boundaries and refuses a skipped edge node', () => {
  const start = new RichText(5);
  const end = new RichText(4);
  const last = new RichElement('p', new RichElement('strong', end));
  const editor = new RichElement('div', new RichElement('p', start), last);
  const f = fixture('firstlast', false, editor);
  f.changeSelection({
    text: 'firstlast',
    ranges: [
      {
        startContainer: start,
        startOffset: 0,
        endContainer: end,
        endOffset: end.length,
      },
    ],
  });
  f.contract.write({ text: 'xxxx', captureId: 'view' });
  assert.deepEqual(f.commands, ['paste', 'insertText']);

  last.append(new Editor());
  assert.throws(
    () => f.contract.write({ text: 'xxxx', captureId: 'view' }),
    /selection changed/,
  );
  assert.deepEqual(f.commands, ['paste', 'insertText']);
});

void it('invalidates native edits even when value and badInput remain unchanged', () => {
  const f = fixture('', true);
  f.prepare();
  f.editor.emit('input');
  assert.throws(
    () => f.contract.write({ text: 'x', captureId: 'view' }),
    /numeric field or its contents changed/,
  );
  f.contract.releaseCapture();
  assert.equal(f.editor.listeners.get('input')?.size, 0);
});

void it('rejects type changes and programmatic clearing of invalid visible text', () => {
  const f = fixture('', true);
  f.prepare();
  f.editor.type = 'email';
  assert.throws(
    () => f.contract.write({ text: 'x', captureId: 'view' }),
    /numeric field or its contents changed/,
  );
  f.editor.type = 'number';
  f.editor.validity.badInput = false;
  assert.throws(
    () => f.contract.write({ text: '', captureId: 'view' }),
    /numeric field or its contents changed/,
  );
  f.contract.releaseCapture();
});

void it('rejects unsupported native controls during write preflight', () => {
  const { contract, editor } = fixture();
  for (const type of ['date', 'range', 'checkbox', 'file']) {
    editor.type = type;
    assert.throws(
      () => contract.target(),
      /not inside an editable text surface/,
    );
  }
});

void it('rejects changed numeric contents and document ownership before dispatch', () => {
  const f = fixture();
  f.prepare();
  f.editor.value = '12';
  assert.throws(
    () => f.contract.write({ text: 'x', captureId: 'view' }),
    /contents or its pictured target changed/,
  );
  f.editor.value = '98765';
  f.editor.root = {};
  assert.throws(
    () => f.contract.write({ text: 'x', captureId: 'view' }),
    /contents or its pictured target changed/,
  );
  assert.deepEqual(f.commands, []);
  f.contract.releaseCapture();
});

void it('fails numeric deletion that leaves invalid visible text despite an empty value', () => {
  const f = fixture('', true);
  f.prepare();
  f.native.deleteCompletes = false;
  assert.throws(
    () => f.contract.write({ text: '', captureId: 'view' }),
    /did not leave the bound editor empty/,
  );
  assert.deepEqual(f.commands, ['delete']);
  assert.equal(f.editor.listeners.get('input')?.size, 0);
});

type Boundary = readonly [node: Editor | RichText, offset: number];
type Selected = readonly [start: Boundary, end: Boundary];

// Whether the write accepts these composed ranges as the editor's selection.
function selects(
  editor: RichElement,
  ranges: readonly Selected[],
  pasting = true,
): boolean {
  const f = fixture('', false, editor);
  f.changeSelection({
    text: '',
    ranges: ranges.map(([start, end]) => ({
      startContainer: start[0],
      startOffset: start[1],
      endContainer: end[0],
      endOffset: end[1],
    })),
  });
  return f.contract.matches(editor, null, pasting);
}
function line(...children: (Editor | RichText)[]): RichElement {
  return new RichElement('div', ...children);
}

void it('accepts a full contenteditable selection restated inside the editor', () => {
  const first = new RichText(8);
  const last = new RichText(6);
  const firstLine = line(first);
  const editor = line(firstLine, line(new RichElement('span', last)));
  line(new RichText(6), editor, new RichText(5));
  const end: Boundary = [last, last.length];
  assert.equal(
    selects(editor, [
      [
        [editor, 0],
        [editor, 2],
      ],
    ]),
    true,
  );
  // An editor that owns its selection moves the boundaries into its content.
  assert.equal(selects(editor, [[[first, 0], end]]), true);
  assert.equal(selects(editor, [[[firstLine, 0], end]]), true);
});

void it('accepts a selection or caret that ends before padding at the end of a line', () => {
  const first = new RichText(8);
  const emptyLine = line(new LineBreak());
  const editor = line(line(first), emptyLine);
  assert.equal(
    selects(editor, [
      [
        [first, 0],
        [emptyLine, 0],
      ],
    ]),
    true,
  );
  const blank = line(new LineBreak());
  assert.equal(
    selects(line(blank), [
      [
        [blank, 0],
        [blank, 0],
      ],
    ]),
    true,
  );
  // A hard break stays inside the range; only the final one follows it.
  const text = new RichText(3);
  const broken = line(text, new LineBreak(), new LineBreak());
  assert.equal(
    selects(line(broken), [
      [
        [text, 0],
        [broken, 2],
      ],
    ]),
    true,
  );
  const bare = line(new RichText(3), new LineBreak());
  assert.equal(
    selects(bare, [
      [
        [bare, 0],
        [bare, 1],
      ],
    ]),
    true,
  );
  // Padding images follow a trailing image, with or without a final break.
  const padded = line(
    new Picture({ src: true }),
    new Picture(),
    new LineBreak(),
  );
  assert.equal(
    selects(line(padded), [
      [
        [padded, 0],
        [padded, 1],
      ],
    ]),
    true,
  );
  const unbroken = line(new Picture({ src: true }), new Picture());
  assert.equal(
    selects(line(unbroken), [
      [
        [unbroken, 0],
        [unbroken, 1],
      ],
    ]),
    true,
  );
  // Padding may keep one dimension, as a zero-width spacer one line high does.
  for (const spacer of [
    new Picture({ height: 16 }),
    new Picture({ width: 16 }),
  ]) {
    const spaced = line(new RichText(3), spacer, new LineBreak());
    assert.equal(
      selects(line(spaced), [
        [
          [spaced, 0],
          [spaced, 1],
        ],
      ]),
      true,
    );
  }
});

void it('rejects a selection that ends before a line break or image it must contain', () => {
  const text = new RichText(3);
  const broken = line(text, new LineBreak(), new LineBreak());
  const editor = line(broken);
  const start: Boundary = [text, 0];
  assert.equal(selects(editor, [[start, [broken, 1]]]), false);
  assert.equal(selects(editor, [[start, [text, text.length]]]), false);
  // Only padding at the boundary itself is passed over, never further out.
  const marked = new RichElement('b', new LineBreak());
  const nested = line(line(new RichText(3), marked, new LineBreak()));
  assert.equal(
    selects(nested, [
      [
        [nested, 0],
        [marked, 0],
      ],
    ]),
    false,
  );
  const block = new RichText(3);
  const afterBlock = line(line(block), new LineBreak());
  assert.equal(
    selects(afterBlock, [
      [
        [block, 0],
        [block, block.length],
      ],
    ]),
    false,
  );
  // An image with a source, alternative text or an area of its own is content.
  for (const image of [
    new Picture({ src: true }),
    new Picture({ alt: 'diagram' }),
    new Picture({ srcset: true }),
    new Picture({ width: 40, height: 30 }),
  ]) {
    const pictured = line(new RichText(3), image, new LineBreak());
    const start: Boundary = [pictured, 0];
    assert.equal(selects(line(pictured), [[start, [pictured, 1]]]), false);
    assert.equal(selects(line(pictured), [[start, [pictured, 2]]]), true);
  }
  // Padding counts only directly at the boundary, and only before a break
  // that is final.
  const inner = new RichText(3);
  const outer = line(line(inner), new Picture());
  assert.equal(
    selects(outer, [
      [
        [inner, 0],
        [inner, inner.length],
      ],
    ]),
    false,
  );
  const spaced = line(
    new RichText(3),
    new Picture(),
    new LineBreak(),
    new LineBreak(),
  );
  assert.equal(
    selects(line(spaced), [
      [
        [spaced, 0],
        [spaced, 1],
      ],
    ]),
    false,
  );
  const followed = line(new Picture(), new RichText(3));
  assert.equal(
    selects(line(followed), [
      [
        [followed, 0],
        [followed, 0],
      ],
    ]),
    false,
  );
});

void it('rejects a boundary inside a noneditable island, nested host or shadow host', () => {
  const first = new RichText(5);
  const last = new RichText(4);
  const chip = new RichElement('span', last);
  const editor = line(line(first), line(chip));
  const range: Selected = [
    [first, 0],
    [last, last.length],
  ];
  assert.equal(selects(editor, [range]), true);
  chip.attributes.add('contenteditable');
  assert.equal(selects(editor, [range]), false);
  chip.attributes.clear();
  chip.shadowRoot = {};
  assert.equal(selects(editor, [range]), false);
  chip.shadowRoot = null;
  const opening = new RichElement('span', new RichText(5));
  const island = line(line(opening), line(new RichText(4)));
  opening.attributes.add('contenteditable');
  assert.equal(
    selects(island, [
      [
        [opening, 0],
        [island, 2],
      ],
    ]),
    false,
  );
});

void it('reports lost focus apart from a changed selection in a contenteditable editor', () => {
  const text = new RichText(5);
  const editor = line(line(text));
  const f = fixture('hello', false, editor);
  f.changeSelection({
    text: 'hello',
    ranges: [
      {
        startContainer: text,
        startOffset: 0,
        endContainer: text,
        endOffset: text.length,
      },
    ],
  });
  f.document.activeElement = null;
  assert.throws(
    () => f.contract.write({ text: 'xxxx', captureId: 'view' }),
    /lost focus/,
  );
  f.document.activeElement = editor;
  f.contract.write({ text: 'xxxx', captureId: 'view' });
  assert.deepEqual(f.commands, ['paste', 'insertText']);
});

void it('rejects contenteditable selections that leave a node or text outside', () => {
  const first = new RichText(8);
  const last = new RichText(6);
  const lastLine = line(last, new RichElement('hr'), new LineBreak());
  const editor = line(new RichElement('hr'), line(first), lastLine);
  const start: Boundary = [editor, 0];
  const end: Boundary = [lastLine, 2];
  assert.equal(selects(editor, [[start, end]]), true);
  // The edge nodes are left out: a rule before the first line, or a rule
  // after the last text.
  assert.equal(selects(editor, [[[first, 0], end]]), false);
  assert.equal(selects(editor, [[start, [last, last.length]]]), false);
  assert.equal(selects(editor, [[start, [lastLine, 1]]]), false);
  // The end stops before a later line of the editor itself.
  assert.equal(selects(editor, [[start, [editor, 2]]]), false);
  assert.equal(selects(editor, [[start, [first, first.length]]]), false);
  // Text is left out, or only a caret remains in a populated editor.
  const only = new RichText(3);
  const plain = line(line(only));
  assert.equal(
    selects(plain, [
      [
        [only, 1],
        [only, only.length],
      ],
    ]),
    false,
  );
  assert.equal(
    selects(plain, [
      [
        [only, 0],
        [only, only.length - 1],
      ],
    ]),
    false,
  );
  assert.equal(selects(editor, [[[editor, 1], end]]), false);
  assert.equal(selects(editor, [[start, [last, 5]]]), false);
  assert.equal(selects(editor, [[end, end]]), false);
  assert.equal(selects(editor, []), false);
  assert.equal(
    selects(editor, [
      [start, end],
      [start, end],
    ]),
    false,
  );
});

void it('rejects contenteditable selections with a boundary outside the editor', () => {
  const first = new RichText(8);
  const last = new RichText(6);
  const editor = line(line(first), line(last));
  const page = line(editor);
  const start: Boundary = [first, 0];
  const end: Boundary = [last, last.length];
  assert.equal(selects(editor, [[start, end]]), true);
  // Even a range that covers exactly the editor is refused from outside it.
  assert.equal(
    selects(editor, [
      [
        [page, 0],
        [page, 1],
      ],
    ]),
    false,
  );
  assert.equal(selects(editor, [[[page, 0], end]]), false);
  assert.equal(selects(editor, [[start, [page, 1]]]), false);
});

void it('clears through a selection, not at a caret inside the editor', () => {
  const blank = line(new LineBreak());
  const editor = line(blank);
  const caret: Selected = [
    [blank, 0],
    [blank, 0],
  ];
  assert.equal(selects(editor, [caret], false), false);
  assert.equal(
    selects(
      editor,
      [
        [
          [editor, 0],
          [editor, 1],
        ],
      ],
      false,
    ),
    true,
  );
  const childless = line();
  assert.equal(
    selects(
      childless,
      [
        [
          [childless, 0],
          [childless, 0],
        ],
      ],
      false,
    ),
    true,
  );
});
