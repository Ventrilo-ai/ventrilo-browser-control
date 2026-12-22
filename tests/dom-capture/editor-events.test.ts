import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';

import {
  pressKeyInputSchema,
  runStepsInputSchema,
} from '../../src/browser-bridge/index.ts';
import { compilePageFunctions, directMembers } from './page-functions.ts';

const source = compilePageFunctions([
  'editingProxy',
  'editorTarget',
  'editorEvent',
]);
class Editor {
  isConnected = true;
  isContentEditable = true;
  role = 'textbox';
  ownerDocument: object | null = null;
  sensitive = false;
}
class Frame {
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
function fixture() {
  const realm = {
    HTMLElement: Editor,
    KeyboardEvent: InputEventRecord,
    ClipboardEvent: InputEventRecord,
    DataTransfer: Transfer,
  };
  const hit = { isConnected: true };
  const frame = new Frame();
  const editor = new Editor();
  const doc = {
    URL: 'about:blank',
    designMode: 'off',
    defaultView: realm,
    activeElement: editor,
  };
  frame.contentDocument = doc;
  editor.ownerDocument = doc;
  const events: InputEventRecord[] = [];
  const binding = {
    hitIdentity: 1,
    hitFingerprint: 'same',
    untilMs: Date.now() + 10_000,
    x: 2,
    y: 3,
    focusIdentity: 2,
    proxy: { editor: 3, canvas: 4 },
  };
  const state: { invoked: boolean; focus: object; masked: boolean } = {
    invoked: false,
    focus: frame,
    masked: false,
  };
  const invoke: unknown = runInNewContext(
    source +
      '\n(key => editorEvent({captureId:"view",x:2,y:3,editorClick:binding}, hit, key))',
    {
      ...directMembers,
      window: realm,
      hit,
      HTMLSelectElement: Other,
      HTMLIFrameElement: Frame,
      attributeOf: (node: Editor) => node.role,
      binding,
      editorCanvas: () => 4,
      identify: (node: object) => {
        const identities: object[] = [hit, frame, editor];
        return identities.indexOf(node) + 1;
      },
      activationState: () => 'same',
      focusedElement: () => state.focus,
      editableHost: () => null,
      keyOwner: () => hit,
      requireOrdinaryInput: (node: Editor) => {
        if (node.sensitive) throw new Error('Sensitive');
      },
      requireEnabled: () => undefined,
      hasSensitiveEditableDescendant: () => false,
      isCssMaskedEditable: () => state.masked,
      SensitiveFieldError: Error,
      StaleSourceReferenceError: Error,
      inputState: state,
      consumeInputCapture: () => undefined,
      resolveStyle: () => undefined,
      dispatch: (target: object, event: InputEventRecord) => {
        assert.equal(target, state.focus === frame ? editor : hit);
        events.push(event);
        return true;
      },
    },
  );
  if (typeof invoke !== 'function')
    throw new Error('Missing editor event function');
  const send = (key: object): void => {
    Reflect.apply(invoke, undefined, [key]);
  };
  return { send, events, frame, editor, doc, state, binding, hit };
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
      f.binding.proxy.canvas = 5;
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

void it('requires one visible canvas beneath a non-control click for frame routing', () => {
  const container = { contains: () => true };
  class Canvas {
    parentElement = container;
  }
  const layers: { node: Canvas }[] = [];
  const hit = { control: false };
  const canvas: unknown = runInNewContext(
    compilePageFunctions(['editorCanvas']) + ';(()=>editorCanvas(hit,1,2))',
    {
      hit,
      HTMLCanvasElement: Canvas,
      ...directMembers,
      document: {},
      Node: { prototype: container },
      withinBudget: () => undefined,
      parentOf: () => null,
      identify: () => 5,
      matchesSelector: () => hit.control,
      livePointLayers: () => ({ live: layers }),
    },
  );
  if (typeof canvas !== 'function') throw new Error('Missing canvas test');
  assert.equal(Reflect.apply(canvas, undefined, []), undefined);
  layers.push({ node: new Canvas() });
  assert.equal(Reflect.apply(canvas, undefined, []), 5);
  hit.control = true;
  assert.equal(Reflect.apply(canvas, undefined, []), undefined);
  hit.control = false;
  container.contains = () => false;
  assert.equal(Reflect.apply(canvas, undefined, []), undefined);
  container.contains = () => true;
  layers.push({ node: new Canvas() });
  assert.equal(Reflect.apply(canvas, undefined, []), undefined);
});

void it('permits the initial frame body to yield to a textbox but refuses editor replacement', () => {
  const body = { editable: false };
  const editor = { editable: true };
  const accepts: unknown = runInNewContext(
    compilePageFunctions(['acceptsEditorFocus']) + ';acceptsEditorFocus',
    {
      ...directMembers,
      matchesSelector: (target: { editable: boolean }) => target.editable,
    },
  );
  if (typeof accepts !== 'function') throw new Error('Missing focus test');
  const permits = (prior: object | null): unknown => {
    return Reflect.apply(accepts, undefined, [{ body }, prior, editor]);
  };
  assert.equal(permits(body), true);
  assert.equal(permits(editor), true);
  assert.equal(permits(null), false);
  assert.equal(permits({ editable: true }), false);
  body.editable = true;
  assert.equal(permits(body), false);
});
