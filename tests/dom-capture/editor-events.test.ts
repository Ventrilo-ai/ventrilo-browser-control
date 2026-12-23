import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';

import {
  pressKeyInputSchema,
  runStepsInputSchema,
} from '../../src/browser-bridge/index.ts';
import { clickTransitionSchema } from '../../extension/dom-capture/messages.ts';
import {
  fieldSelectors,
  isCssMaskedEditable,
} from '../../extension/dom-capture/fields.ts';
import {
  compilePageFunctions,
  directMembers,
  fakeDomInterface,
  withGlobals,
} from './page-functions.ts';

const source = compilePageFunctions([
  'clickPoint',
  'pressKey',
  'withFieldFocus',
  'isControl',
  'editorCanvas',
  'editingProxy',
  'hasSensitiveEditableDescendant',
  'editorTarget',
  'editorEvent',
]);
class Editor {
  isConnected = true;
  editable = true;
  readonly childNodes: Editor[] = [];
  localName = 'div';
  get isContentEditable() {
    return this.editable;
  }
  set isContentEditable(value: boolean) {
    this.editable = value;
  }
  getAttribute() {
    return null;
  }
  role = 'textbox';
  ownerDocument: object | null = null;
  sensitive = false;
}
class Frame {
  ownerDocument: object | null = null;
  isConnected = true;
  contentDocument: object | null = null;
}
class Other {
  disabled = true;
}
class Transfer {
  readonly contents = new Map<string, string>();
  setData(type: string, text: string) {
    this.contents.set(type, text);
  }
}
class InputEventRecord {
  readonly type: string;
  readonly init: KeyboardEventInit & { clipboardData?: Transfer };
  constructor(
    type: string,
    init: KeyboardEventInit & { clipboardData?: Transfer },
  ) {
    this.type = type;
    this.init = init;
  }
}
function fixture(
  options: {
    readonly outside?: boolean;
    readonly initial?: 'body' | 'editable-body' | 'different' | 'none';
    readonly role?: string;
    readonly canvasButton?: boolean;
    readonly checkMask?: typeof isCssMaskedEditable;
  } = {},
) {
  const realm = {
    Element: Editor,
    HTMLElement: Editor,
    KeyboardEvent: InputEventRecord,
    ClipboardEvent: InputEventRecord,
    DataTransfer: Transfer,
  };
  const document = {};

  const frame = new Frame();
  frame.ownerDocument = document;
  const container = { role: options.role, shared: !options.outside };
  class Canvas {
    parentElement = container;
  }
  const canvas = new Canvas();
  const hit = Object.assign(options.canvasButton ? canvas : {}, {
    isConnected: true,
    ownerDocument: document,
    role: options.canvasButton ? 'button' : undefined,
  });
  const live = [{ node: canvas }];
  const body = new Editor();
  body.isContentEditable = options.initial === 'editable-body';
  const editor = new Editor();
  const doc = {
    URL: 'about:blank',
    designMode: 'off',
    defaultView: realm,
    body,
    activeElement: {
      retained: editor,
      body,
      'editable-body': body,
      none: null,
      different: new Editor(),
    }[options.initial ?? 'retained'],
  };
  frame.contentDocument = doc;
  editor.ownerDocument = doc;
  const events: InputEventRecord[] = [];
  const state: {
    invoked: boolean;
    focus: object;
    masked: boolean;
    direct: boolean;
    onKeyDown?: () => void;
  } = {
    invoked: false,
    focus: frame,
    masked: false,
    direct: false,
  };
  const invoke: unknown = runInNewContext(
    source +
      '\n((key,editorClick) => key === null ? clickPoint({x:2,y:3,popupEvents:{enter:"enter",leave:"leave"}}).transition : pressKey({captureId:"view",x:2,y:3,editorClick,key}))',
    {
      ...directMembers,
      window: realm,
      document,
      performance,
      Event,
      innerWidth: 20,
      innerHeight: 20,
      PointerEvent: InputEventRecord,
      MouseEvent: InputEventRecord,
      HTMLCanvasElement: Canvas,
      HTMLSelectElement: Other,
      HTMLOptionElement: Other,
      HTMLIFrameElement: Frame,
      Node: {
        prototype: {
          contains: (node: object) =>
            node === hit || (node === frame && container.shared),
        },
      },
      attributeOf: (node: { role?: string }, name: string) =>
        name === 'role' ? (node.role ?? null) : null,
      styleOf: () => ({}),
      parentOf: (node: object) => (node === hit ? container : null),

      matchesSelector: (node: object) =>
        node === body && body.isContentEditable,
      withinBudget: () => undefined,
      pointReferenceWithLayers: () => ({
        reference: { node: hit },
        validated: { live },
      }),
      interactionTarget: () => hit,
      livePointSignature: () => 'same',
      writeHost: () => null,
      identify: (node: object) => {
        const identities: object[] = [hit, frame, editor, canvas, doc];
        return identities.indexOf(node) + 1;
      },
      activationState: () => 'same',
      focusedElement: () => state.focus,
      editableHost: () => (state.direct ? hit : null),
      isTextControl: () => false,
      keyOwner: () => hit,
      requireOrdinaryInput: (node: Editor) => {
        if (node.sensitive) throw new Error('Sensitive');
      },
      requireEnabled: () => undefined,
      fields: fieldSelectors,
      isCssMaskedEditable: options.checkMask ?? (() => state.masked),
      SensitiveFieldError: Error,
      StaleSourceReferenceError: Error,
      inputState: state,
      consumeInputCapture: () => undefined,
      resolveStyle: () => undefined,
      dispatch: (target: object, event: InputEventRecord) => {
        if (event.type === 'click') doc.activeElement = editor;
        if (['paste', 'keydown', 'keyup'].includes(event.type)) {
          assert.equal(target, state.focus === frame ? editor : hit);
          events.push(event);
          if (event.type === 'keydown') state.onKeyDown?.();
        }
        return event.type !== 'pointerdown';
      },
    },
  );
  if (typeof invoke !== 'function')
    throw new Error('Missing editor event function');
  const binding = clickTransitionSchema.parse(
    Reflect.apply(invoke, undefined, [null]),
  );
  state.invoked = false;
  const send = (key: object): void => {
    Reflect.apply(invoke, undefined, [key, binding]);
  };
  return {
    send,
    events,
    frame,
    editor,
    doc,
    state,
    binding,
    hit,
    container,
    live,
  };
}

void it('limits shortcuts to one alphanumeric key and keeps batch defaults distinct', () => {
  const point = { view: crypto.randomUUID(), x: 2, y: 3 };
  for (const key of [
    { shortcut: 'T' },
    { shortcut: 'ab' },
    { shortcut: 'a', paste: 'x' },
    { paste: '' },
    { paste: 'x', html: true },
    'a',
  ])
    assert.equal(
      pressKeyInputSchema.safeParse({ ...point, key }).success,
      false,
    );
  assert.equal(
    runStepsInputSchema.safeParse({
      view: point.view,
      steps: [
        { action: 'click', x: 2, y: 3 },
        { action: 'key', key: { shortcut: 't' } },
      ],
    }).success,
    false,
  );
});

void it('dispatches a canvas shortcut at the pictured owner without moving focus', () => {
  const { send, events, state, hit } = fixture();
  state.focus = hit;
  send({ shortcut: 't' });
  assert.deepEqual(
    events.map((e) => [e.type, e.init.key, e.init.code]),
    [
      ['keydown', 't', 'KeyT'],
      ['keyup', 't', 'KeyT'],
    ],
  );
});

void it('delivers a chord and a single uncancelled plain paste to the bound editing realm', () => {
  const { send, events } = fixture();
  send({ shortcut: 'b', meta: true, focused_editor: true });
  send({ paste: 'a<b>c' });
  assert.deepEqual(
    events.map((e) => e.type),
    ['keydown', 'keyup', 'paste'],
  );
  assert.equal(events[0]?.init.metaKey, true);
  assert.equal(events[0].init.code, 'KeyB');
  assert.deepEqual(
    events[2]?.init.clipboardData?.contents,
    new Map([['text/plain', 'a<b>c']]),
  );
});

void it('blocks a masked span inheriting editability in the textbox frame before paste', async () => {
  const f = fixture({ checkMask: isCssMaskedEditable });
  const span = new Editor();
  span.localName = 'span';
  f.editor.childNodes.push(span);
  const paste = () => {
    f.send({ paste: 'hello' });
  };
  await withGlobals(
    {
      Element: fakeDomInterface(),
      HTMLElement: class extends Editor {},
      getComputedStyle: (node: Editor) => ({
        getPropertyValue: () => (node === span ? 'disc' : 'none'),
      }),
    },
    () => {
      assert.throws(paste, /manual entry/);
      assert.equal(f.state.invoked, false);
      assert.equal(f.events.length, 0);
      span.isContentEditable = false;
      paste();
      assert.equal(f.events[0]?.type, 'paste');
    },
  );
});

void it('refuses stale and sensitive editor routes before dispatch', () => {
  type Fixture = ReturnType<typeof fixture>;
  const mutations: ((f: Fixture) => void)[] = [
    (f) => {
      f.state.focus = f.hit;
    },
    (f) => {
      f.editor.isConnected = false;
    },
    (f) => {
      f.frame.contentDocument = null;
    },
    (f) => {
      f.doc.activeElement = new Editor();
      f.doc.activeElement.ownerDocument = f.doc;
    },
    (f) => {
      f.doc.URL = 'https://example.test/';
    },
    (f) => {
      f.doc.designMode = 'on';
    },
    (f) => {
      f.binding.untilMs = 0;
    },
    (f) => {
      f.binding.hitFingerprint = 'changed';
    },
    (f) => {
      assert.ok(f.binding.proxy);
      f.binding.proxy.canvas = 5;
    },
    (f) => {
      f.container.shared = false;
    },
    (f) => {
      f.container.role = 'slider';
    },
    (f) => {
      f.live.push(...f.live);
    },
    (f) => {
      f.live.length = 0;
    },
    (f) => {
      const replacement = { ...f.doc };
      f.frame.contentDocument = replacement;
      f.editor.ownerDocument = replacement;
    },
    (f) => {
      f.binding.y = 4;
    },
    (f) => {
      f.editor.sensitive = true;
    },
    (f) => {
      f.state.masked = true;
    },
    (f) => {
      f.editor.isContentEditable = false;
    },
    (f) => {
      f.editor.role = 'button';
    },
  ];
  for (const mutate of mutations) {
    const f = fixture();
    mutate(f);
    assert.throws(() => {
      f.send({ paste: 'hello' });
    }, /matching focused editor|Sensitive|manual entry/);
    assert.equal(f.events.length, 0);
    assert.equal(f.state.invoked, false);
  }
});

void it('requires a shared container for retained focus or activation from the unedited frame body', () => {
  for (const options of [
    { outside: true },
    { outside: true, initial: 'editable-body' },
    { initial: 'different' },
    { initial: 'none' },
    { canvasButton: true },
    { role: 'slider' },
    { role: 'checkbox' },
  ] as const) {
    const f = fixture(options);
    assert.equal(f.binding.proxy, undefined);
    assert.throws(() => {
      f.send({ paste: 'hello' });
    }, /matching focused editor/);
    assert.deepEqual(f.events, []);
  }
  const f = fixture({ outside: true, initial: 'body' });
  f.send({ paste: 'hello' });
  assert.equal(f.events[0]?.type, 'paste');
});

void it('stops a focused shortcut on loss of the frame, document, or editing owner', () => {
  type Fixture = ReturnType<typeof fixture>;
  const changes: ((f: Fixture) => void)[] = [
    (f) => {
      f.state.focus = f.hit;
    },
    (f) => {
      f.frame.isConnected = false;
    },
    (f) => {
      f.frame.contentDocument = { ...f.doc };
    },
    (f) => {
      f.doc.activeElement = new Editor();
    },
    (f) => {
      f.editor.isConnected = false;
    },
    (f) => {
      f.editor.ownerDocument = {};
    },
  ];
  for (const change of changes) {
    const f = fixture();
    f.state.onKeyDown = () => {
      change(f);
    };
    assert.throws(() => {
      f.send({ shortcut: 'b', focused_editor: true });
    }, /after keydown/);
    assert.deepEqual(
      f.events.map((event) => event.type),
      ['keydown'],
    );
  }
});

void it('stops a direct focused shortcut on redirect and an ordinary shortcut on adoption', () => {
  for (const direct of [true, false]) {
    const f = fixture();
    f.state.focus = f.hit;
    f.state.direct = direct;
    f.state.onKeyDown = () => {
      if (direct) f.state.focus = {};
      else f.hit.ownerDocument = {};
    };
    assert.throws(() => {
      f.send({ shortcut: 'a', focused_editor: direct });
    }, /after keydown/);
    assert.deepEqual(
      f.events.map((event) => event.type),
      ['keydown'],
    );
  }
});
