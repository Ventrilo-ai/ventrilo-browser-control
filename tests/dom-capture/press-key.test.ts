import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';

import { compilePageFunctions, directMembers } from './page-functions.ts';

interface KeyEvent {
  readonly type: string;
  readonly key: string;
  readonly keyCode: number;
  defaultPrevented: boolean;
}
type Handler = (event: KeyEvent, target: Node) => void;

class Page {
  focused: Node | null = null;
  // The last key event, and whether a node held focus, each time the page's
  // world was asked to resolve style.
  readonly resolvedAfter: string[] = [];
  // Whether the document has page-world listeners, which focus for Capture.
  pageWorld = true;
  // Which world called each focus(): the page's, or Capture's own.
  readonly focusedBy: string[] = [];
  focusing: 'page' | 'isolated' = 'isolated';
  readonly body = {};
  // What is at the pictured point: its hit element and its layer signature.
  under: object | null = null;
  layers = 'layers';
  readonly commands: string[] = [];
  readonly events: string[] = [];
  editing = true;
  execCommand(command: string): boolean {
    this.commands.push(command);
    return this.editing;
  }
}

class Node {
  tabIndex = -1;
  identity = 0;
  isConnected = true;
  parent: Node | null = null;
  localName = 'div';
  type = '';
  readOnly = false;
  href = '';
  disabled = false;
  form: Form | null = null;
  clicks = 0;
  focusable = true;
  // The shadow root the node is in, when it is in one.
  shadow: Shadow | null = null;
  handler: Handler | undefined;
  readonly attributes = new Set<string>();
  // Descendants, for contains().
  readonly inside = new Set<Node>();
  readonly page: Page;
  ownerDocument: Page;
  constructor(page: Page) {
    this.ownerDocument = page;
    this.page = page;
  }
  contains(other: Node): boolean {
    return other === this || this.inside.has(other);
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  getRootNode(): object {
    return this.shadow ?? this.page.body;
  }
  focus(): void {
    this.page.focusedBy.push(this.page.focusing);
    if (this.focusable) this.page.focused = this;
  }
  click(): void {
    this.clicks += 1;
  }
  dispatchEvent(event: KeyEvent): boolean {
    this.page.events.push(
      `${event.type}:${event.key}:${String(event.keyCode)}`,
    );
    this.handler?.(event, this);
    return !event.defaultPrevented;
  }
}
class Input extends Node {}
class Textarea extends Node {}
class Button extends Node {}
class Anchor extends Node {}
class Select extends Node {}
class Frame extends Node {}
class Svg extends Node {}
class Root {
  controls: Node[] = [];
  querySelectorAll(): Node[] {
    return this.controls;
  }
}
class Shadow extends Root {}
class Form {
  readonly root = new Root();
  submits = 0;
  // A control in the form's tree that this form owns.
  add(control: Node): void {
    control.form = this;
    this.root.controls.push(control);
  }
  getRootNode(): Root {
    return this.root;
  }
  requestSubmit(): void {
    this.submits += 1;
  }
}

interface Command {
  readonly key: string;
  readonly follow?: boolean;
  readonly afterClick?: { readonly focusBefore: number | null };
}
type Press = (command: Command) => unknown;
function isPress(value: unknown): value is Press {
  return typeof value === 'function';
}

const keySource = compilePageFunctions([
  'focusElement',
  'withFieldFocus',
  'keyOwner',
  'submitImplicitly',
  'blocksImplicitSubmission',
  'keyDefault',
  'pressKey',
]);

function fixture(hit: Node, page: Page) {
  const inputState = { invoked: false };
  const capture = { id: 'view', nodes: new Map([[1, { node: hit }]]) };
  const textual = (node: Node): boolean =>
    node instanceof Textarea ||
    (node instanceof Input && ['text', 'search'].includes(node.type));
  const press: unknown = runInNewContext(
    `${keySource}
    (command => pressKey({type: 'press-key', captureId: 'view', elementId: 1, x: 5, y: 5, ...command}))`,
    {
      ...directMembers,
      Node,
      HTMLElement: Node,
      HTMLFormElement: Form,
      SVGElement: Svg,
      HTMLInputElement: Input,
      HTMLTextAreaElement: Textarea,
      HTMLButtonElement: Button,
      HTMLAnchorElement: Anchor,
      HTMLSelectElement: Select,
      HTMLIFrameElement: Frame,
      Document: Root,
      ShadowRoot: Shadow,
      KeyboardEvent: class {
        defaultPrevented = false;
        readonly type: string;
        readonly key: string;
        readonly keyCode: number;
        constructor(type: string, init: { key: string; keyCode: number }) {
          this.type = type;
          this.key = init.key;
          this.keyCode = init.keyCode;
        }
      },
      StaleSourceReferenceError: Error,
      MouseEvent: class {
        readonly relatedTarget: Node;
        readonly cancelable: boolean;
        constructor(
          _type: string,
          init: { relatedTarget: Node; cancelable?: boolean },
        ) {
          this.relatedTarget = init.relatedTarget;
          this.cancelable = init.cancelable === true;
        }
      },
      pageEvents: { style: 'style', focus: 'focus' },
      // The page world focuses and cancels the event, when it is there.
      window: {
        dispatchEvent: (event: {
          relatedTarget: Node;
          cancelable: boolean;
        }) => {
          if (!page.pageWorld) return true;
          page.focusing = 'page';
          try {
            event.relatedTarget.focus();
          } finally {
            page.focusing = 'isolated';
          }
          // Canceling says the page world answered, if the event allows it.
          return !event.cancelable;
        },
      },
      identify: (node: Node) => node.identity,
      document: page,
      inputState,
      owned: () => capture,
      requireBatchLifetime: () => undefined,
      pointReference: () => ({ node: hit }),
      consumeInputCapture: () => undefined,
      focusedElement: () => page.focused,
      resolveStyle: () => {
        page.resolvedAfter.push(
          `${page.events.at(-1) ?? 'none'} focused=${String(page.focused !== null)}`,
        );
      },
      requireOrdinaryInput: () => undefined,
      hitAtPoint: () => page.under,
      livePointSignature: () => page.layers,
      parentOf: (node: Node) => node.parent,
      isTextControl: textual,
      editableHost: (node: Node) => (textual(node) ? node : null),
      isEnabled: (node: Node) => !node.disabled,
      requireEnabled: (node: Node) => {
        if (node.disabled) throw new Error('The target is disabled or inert.');
      },
    },
  );
  if (!isPress(press)) throw new Error('Unexpected key contract');
  return { press, inputState };
}

function searchForm(page: Page, fields = 1) {
  const form = new Form();
  const field = new Input(page);
  field.type = 'search';
  field.localName = 'input';
  field.tabIndex = 0;
  form.add(field);
  for (let extra = 1; extra < fields; extra++) {
    const other = new Input(page);
    other.type = 'text';
    form.add(other);
  }
  return { form, field };
}

// Expected outcomes come from UI Events (key event order, cancellation) and
// HTML implicit submission, not from the predicates the VM executes.
void it('focuses the pictured field and sends Enter as keydown, keypress, keyup', () => {
  const page = new Page();
  const { form, field } = searchForm(page);
  const { press, inputState } = fixture(field, page);
  const result = press({ key: 'Enter' });
  assert.ok(typeof result === 'object' && result !== null);
  assert.equal(Reflect.get(result, 'type'), 'key-pressed');
  assert.equal(page.focused, field);
  assert.equal(inputState.invoked, true);
  assert.deepEqual(page.events, [
    'keydown:Enter:13',
    'keypress:Enter:13',
    'keyup:Enter:13',
  ]);
  assert.equal(form.submits, 1);
  // Before the reads that follow the focus, and those that follow the key.
  assert.deepEqual(page.resolvedAfter, [
    'none focused=true',
    'keypress:Enter:13 focused=true',
  ]);
  // The page's world focused it; Capture's own world did not.
  assert.deepEqual(page.focusedBy, ['page']);
});

void it('focuses the field itself in a document without page-world listeners', () => {
  const page = new Page();
  page.pageWorld = false;
  const { field } = searchForm(page);
  const { press } = fixture(field, page);
  press({ key: 'Enter' });
  assert.equal(page.focused, field);
  assert.deepEqual(page.focusedBy, ['isolated']);
});

void it('does not focus again from its own world once the page world answered', () => {
  const page = new Page();
  const { field } = searchForm(page);
  field.shadow = new Shadow();
  // A page handler moved focus away: the page's world answered all the same.
  field.focus = () => {
    page.focusedBy.push(page.focusing);
  };
  const { press } = fixture(field, page);
  assert.throws(() => press({ key: 'Enter' }), /key was not sent/);
  assert.deepEqual(page.events, []);
  assert.equal(page.focused, null);
  assert.deepEqual(page.focusedBy, ['page']);
});

void it('activates the default button instead of submitting around it', () => {
  const page = new Page();
  const { form, field } = searchForm(page, 3);
  // Another form's button earlier in the tree is not this form's default.
  const foreign = new Button(page);
  foreign.type = 'submit';
  form.root.controls.unshift(foreign);
  const submit = new Input(page);
  submit.type = 'image';
  form.add(submit);
  fixture(field, page).press({ key: 'Enter' });
  assert.equal(foreign.clicks, 0);
  assert.equal(submit.clicks, 1);
  assert.equal(form.submits, 0);
});

void it('does not submit past a disabled default button or several fields', () => {
  const page = new Page();
  const disabled = searchForm(page);
  const submit = new Button(page);
  submit.type = 'submit';
  submit.disabled = true;
  disabled.form.add(submit);
  fixture(disabled.field, page).press({ key: 'Enter' });
  assert.equal(submit.clicks, 0);
  assert.equal(disabled.form.submits, 0);

  const several = searchForm(page, 2);
  fixture(several.field, page).press({ key: 'Enter' });
  assert.equal(several.form.submits, 0);
});

void it('performs no default when the page cancels the key or moves focus', () => {
  for (const takeOver of [
    (event: KeyEvent): void => {
      if (event.type === 'keydown') event.defaultPrevented = true;
    },
    (event: KeyEvent, target: Node): void => {
      if (event.type === 'keydown') target.page.focused = null;
    },
  ]) {
    const page = new Page();
    const { form, field } = searchForm(page);
    field.handler = takeOver;
    fixture(field, page).press({ key: 'Enter' });
    assert.equal(form.submits, 0);
    assert.deepEqual(page.events, ['keydown:Enter:13', 'keyup:Enter:13']);
  }
});

void it('sends navigation keys as events only, with their legacy codes', () => {
  const page = new Page();
  const { form, field } = searchForm(page);
  const { press } = fixture(field, page);
  press({ key: 'ArrowDown' });
  press({ key: 'Escape' });
  assert.deepEqual(page.events, [
    'keydown:ArrowDown:40',
    'keyup:ArrowDown:40',
    'keydown:Escape:27',
    'keyup:Escape:27',
  ]);
  assert.deepEqual(page.commands, []);
  assert.equal(form.submits, 0);
});

void it('deletes and breaks lines natively in an editable field only', () => {
  const page = new Page();
  const editor = new Textarea(page);
  editor.tabIndex = 0;
  const { press, inputState } = fixture(editor, page);
  // Without focus there is no caret a click or write placed: refused unsent.
  for (const key of ['Backspace', 'Delete', 'Enter'])
    assert.throws(() => press({ key }), /no caret/);
  assert.equal(inputState.invoked, false);
  assert.deepEqual(page.events, []);
  press({ key: 'Escape' });
  assert.equal(page.focused, editor);
  press({ key: 'Backspace' });
  press({ key: 'Delete' });
  press({ key: 'Enter' });
  assert.deepEqual(page.commands, ['delete', 'forwardDelete', 'insertText']);
  editor.readOnly = true;
  press({ key: 'Backspace' });
  press({ key: 'Enter' });
  assert.equal(page.commands.length, 3);
  editor.readOnly = false;
  page.editing = false;
  assert.throws(() => press({ key: 'Backspace' }), /did not perform/);
});

void it('sends the key to the nearest focusable ancestor of the pictured element', () => {
  const page = new Page();
  const option = new Node(page);
  const label = new Node(page);
  const list = new Node(page);
  list.attributes.add('tabindex');
  label.parent = option;
  option.parent = list;
  const seen: Node[] = [];
  list.handler = (_event, target) => seen.push(target);
  fixture(label, page).press({ key: 'ArrowDown' });
  assert.equal(page.focused, list);
  assert.deepEqual(seen, [list, list]);
});

void it('activates a focused button or link on Enter and leaves plain elements alone', () => {
  const page = new Page();
  const button = new Button(page);
  button.tabIndex = 0;
  fixture(button, page).press({ key: 'Enter' });
  assert.equal(button.clicks, 1);
  // An element that takes no focus: focus() leaves the focus owner unchanged.
  const plain = new Node(page);
  plain.focusable = false;
  fixture(plain, page).press({ key: 'Enter' });
  assert.equal(plain.clicks, 0);
  assert.notEqual(page.focused, plain);
  assert.equal(page.events.at(-1), 'keyup:Enter:13');
});

void it('refuses selects, frames and disabled targets before any input', () => {
  const page = new Page();
  const select = new Select(page);
  select.tabIndex = 0;
  const frame = new Frame(page);
  const disabled = new Button(page);
  disabled.tabIndex = 0;
  disabled.disabled = true;
  for (const hit of [select, frame, disabled]) {
    const { press, inputState } = fixture(hit, page);
    assert.throws(() => press({ key: 'Enter' }));
    assert.equal(inputState.invoked, false);
  }
  assert.deepEqual(page.events, []);
});

void it('follows only a still-connected previous target in a batch', () => {
  const page = new Page();
  const { form, field } = searchForm(page);
  const { press, inputState } = fixture(field, page);
  field.isConnected = false;
  assert.throws(() => press({ key: 'Enter', follow: true }), /left the page/);
  assert.equal(inputState.invoked, false);
  field.isConnected = true;
  press({ key: 'Enter', follow: true });
  assert.equal(form.submits, 1);
});

void it('sends no key when taking focus changes what is at the point', () => {
  for (const change of [
    (page: Page): void => {
      page.under = {};
    },
    (page: Page): void => {
      page.layers = 'an overlay opened';
    },
  ]) {
    const page = new Page();
    const { form, field } = searchForm(page);
    field.focus = () => {
      page.focused = field;
      change(page);
    };
    const { press, inputState } = fixture(field, page);
    assert.throws(() => press({ key: 'Enter' }), /changed the page/);
    // Focus moved, so the outcome is not a clean refusal.
    assert.equal(inputState.invoked, true);
    assert.deepEqual(page.events, []);
    assert.equal(form.submits, 0);
    // A control that already owns focus is not refocused or rechecked.
    press({ key: 'Enter' });
    assert.equal(form.submits, 1);
  }
});

void it('submits from every input type HTML lets Enter submit, and counts them', () => {
  const page = new Page();
  const { form, field } = searchForm(page);
  field.type = 'date';
  fixture(field, page).press({ key: 'Enter' });
  assert.equal(form.submits, 1);
  const time = new Input(page);
  time.type = 'datetime-local';
  form.add(time);
  fixture(field, page).press({ key: 'Enter' });
  assert.equal(form.submits, 1);
  // A checkbox neither submits on Enter here nor blocks submission.
  const box = new Input(page);
  box.type = 'checkbox';
  box.tabIndex = 0;
  const other = searchForm(page);
  other.form.add(box);
  fixture(box, page).press({ key: 'Enter' });
  assert.equal(other.form.submits, 0);
  fixture(other.field, page).press({ key: 'Enter' });
  assert.equal(other.form.submits, 1);
});

void it('follows focus a batch click moved only within the clicked control', () => {
  const page = new Page();
  const wrapper = new Node(page);
  wrapper.tabIndex = 0;
  wrapper.identity = 1;
  const inner = new Node(page);
  inner.identity = 2;
  const menuItem = new Button(page);
  menuItem.tabIndex = 0;
  menuItem.identity = 4;
  wrapper.inside.add(inner);
  const seen: Node[] = [];
  for (const node of [wrapper, inner, menuItem])
    node.handler = (event, target) => {
      if (event.type === 'keydown') seen.push(target);
    };
  const { press, inputState } = fixture(wrapper, page);
  const afterClick = { focusBefore: 3 };
  // The clicked wrapper focused its own input: the key follows it.
  page.focused = inner;
  press({ key: 'ArrowDown', follow: true, afterClick });
  assert.deepEqual(seen, [inner]);
  // The click opened something else that took focus. Nothing pictured it, so
  // the key reaches neither it nor the clicked control, and nothing is sent.
  inputState.invoked = false;
  page.focused = menuItem;
  assert.throws(
    () => press({ key: 'Enter', follow: true, afterClick }),
    /did not picture/,
  );
  assert.equal(inputState.invoked, false);
  assert.equal(menuItem.clicks, 0);
  assert.equal(page.focused, menuItem);
  assert.deepEqual(seen, [inner]);
  // Focus the click left alone is no evidence: the clicked control gets it.
  page.focused = menuItem;
  press({ key: 'Escape', follow: true, afterClick: { focusBefore: 4 } });
  assert.deepEqual(seen, [inner, wrapper]);
  // Focus on the body, or a key after a write, also stays with the target.
  page.focused = null;
  press({ key: 'Escape', follow: true, afterClick });
  page.focused = menuItem;
  press({ key: 'Escape', follow: true });
  assert.deepEqual(seen, [inner, wrapper, wrapper, wrapper]);
});

void it('stops a key when a handler adopts its recipient into another document', () => {
  for (const changedAt of ['keydown', 'keypress']) {
    const page = new Page();
    const { field, form } = searchForm(page);
    field.handler = (event) => {
      if (event.type === changedAt) field.ownerDocument = new Page();
    };
    const { press, inputState } = fixture(field, page);
    assert.throws(() => press({ key: 'Enter' }), /changed documents/);
    assert.equal(inputState.invoked, true);
    assert.equal(form.submits, 0);
    assert.equal(page.events.at(-1), `${changedAt}:Enter:13`);
  }
});
