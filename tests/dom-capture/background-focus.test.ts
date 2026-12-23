import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';

import { compilePageFunctions, directMembers } from './page-functions.ts';

class Page {
  readonly body = {};
  hidden = true;
  focused = false;
  active: Field | null = null;
  hasFocus(): boolean {
    return this.focused;
  }
}

class Field extends EventTarget {
  readonly ownerDocument: Page;
  isConnected = true;
  readOnly = false;
  disabled = false;
  sensitive = false;
  value = '30 units';
  selections = 0;
  constructor(page: Page) {
    super();
    this.ownerDocument = page;
  }
  getRootNode(): Page {
    return this.ownerDocument;
  }
  getAttribute(name: string): string | null {
    return name === 'aria-disabled' && this.disabled ? 'true' : null;
  }
}

class Transition extends Event {
  readonly relatedTarget: object | null;
  constructor(type: string, init: FocusEventInit) {
    super(type, init);
    this.relatedTarget = init.relatedTarget ?? null;
  }
}

interface Actions {
  click(): void;
  prepare(): void;
  write(): void;
  enter(): void;
  shortcut(): void;
}
function isActions(value: unknown): value is Actions {
  return (
    typeof value === 'object' &&
    value !== null &&
    'click' in value &&
    typeof value.click === 'function' &&
    'prepare' in value &&
    typeof value.prepare === 'function' &&
    'write' in value &&
    typeof value.write === 'function' &&
    'enter' in value &&
    typeof value.enter === 'function' &&
    'shortcut' in value &&
    typeof value.shortcut === 'function'
  );
}

const source = compilePageFunctions([
  'isEnabled',
  'requireEnabled',
  'withFieldFocus',
  'clickPoint',
  'prepareWrite',
  'write',
  'pressKey',
  'editorEvent',
]);

function fixture() {
  const page = new Page();
  const target = new Field(page);
  const previous = new Field(page);
  const events: string[] = [];
  for (const field of [target, previous]) {
    for (const type of ['blur', 'focusout', 'focus', 'focusin']) {
      field.addEventListener(type, (event) => {
        assert.ok(event instanceof Transition);
        assert.equal(event.bubbles, type === 'focusout' || type === 'focusin');
        assert.equal(event.composed, true);
        const recipient = field === target ? 'target' : 'previous';
        const related = event.relatedTarget;
        let other = 'none';
        if (related === previous) other = 'previous';
        if (related === target) other = 'target';
        events.push(`${recipient} ${type} ${other}`);
      });
    }
  }
  class Other extends EventTarget {}
  const capture: { id: string; preparedWrite?: { contents: string } } = {
    id: 'view',
  };
  const actions: unknown = runInNewContext(
    `${source}
    ({
      click: () => clickPoint({x: 1, y: 1, popupEvents: null}),
      prepare: () => prepareWrite({captureId: 'view'}),
      write: () => write({captureId: 'view', text: 'new value'}),
      enter: () => pressKey({key: 'Enter'}),
      shortcut: () => pressKey({key: {shortcut:'a'}})
    })`,
    {
      ...directMembers,
      AbortController,
      HTMLElement: Field,
      HTMLInputElement: Field,
      SVGElement: Other,
      HTMLIFrameElement: Other,
      HTMLSelectElement: Other,
      HTMLOptionElement: Other,
      MouseEvent: Event,
      PointerEvent: Event,
      KeyboardEvent: Event,
      FocusEvent: Transition,
      ClipboardEvent: Event,
      DataTransfer: class {
        setData = () => undefined;
      },
      window: { KeyboardEvent: Event },
      document: page,
      Document: Page,
      performance,
      innerWidth: 100,
      innerHeight: 100,
      inputState: { invoked: false },
      fields: { sensitive: 'private' },
      owned: () => capture,
      focusedElement: () => page.active,
      focusElement: (field: Field) => {
        page.active = field;
      },
      hasEditorFocus: (field: Field) => page.active === field,
      pointReference: () => ({ node: target }),
      pointReferenceWithLayers: () => ({
        reference: { node: target },
        validated: { live: [] },
      }),
      sourceReference: () => ({ node: target }),
      interactionTarget: () => target,
      hitAtPoint: () => target,
      livePointSignature: () => 'stable',
      caretAtPoint: () => null,
      resolveStyle: () => undefined,
      isTextControl: (field: object) => field instanceof Field,
      fieldAncestor: (field: Field) => field.sensitive,
      matchesSelector: () => false,
      parentOf: () => null,
      requireOrdinaryInput: () => undefined,
      requireBatchLifetime: () => undefined,
      consumeInputCapture: () => undefined,
      writeHost: () => target,
      writeTarget: () => target,
      editableHost: () => target,
      editorContents: () => target.value,
      beginNumberWrite: () => null,
      requirePreparedEditor: () => {
        if (capture.preparedWrite?.contents !== target.value)
          throw new Error('stale contents');
        return capture.preparedWrite;
      },
      writeSelectionMatches: () => target.selections === 1,
      insertNatively: () => assert.fail('The page handled the paste.'),
      selectForWrite: () => {
        target.selections += 1;
      },
      keyOwner: () => target,
      keyDefault: () => {
        events.push('default');
      },
    },
  );
  assert.ok(isActions(actions));
  return { page, target, previous, events, actions };
}

void it('opens a hidden draft once and reports a keydown departure before keyup', () => {
  const { page, target, previous, events, actions } = fixture();
  page.active = previous;
  for (const type of ['mousedown', 'pointerup', 'mouseup', 'click']) {
    target.addEventListener(type, () => {
      events.push(type);
    });
  }
  target.addEventListener('focusin', () => {
    target.value = '30';
  });
  actions.click();
  actions.prepare();
  assert.equal(target.selections, 1);
  assert.equal(target.value, '30');
  target.addEventListener('keydown', () => {
    page.active = null;
  });
  target.addEventListener('keyup', () => {
    events.push('keyup');
  });
  actions.enter();
  assert.deepEqual(events, [
    'mousedown',
    'previous blur target',
    'previous focusout target',
    'target focus previous',
    'target focusin previous',
    'pointerup',
    'mouseup',
    'click',
    'target blur none',
    'target focusout none',
    'keyup',
  ]);
  assert.equal(getEventListeners(previous, 'blur').length, 1);
  assert.equal(getEventListeners(target, 'focusout').length, 1);
});

void it('reports departure once when a handled paste moves focus', () => {
  const { page, target, previous, events, actions } = fixture();
  page.active = target;
  actions.prepare();
  target.addEventListener('paste', (event) => {
    event.preventDefault();
    events.push('paste');
    page.active = previous;
  });
  actions.write();
  assert.deepEqual(events, [
    'paste',
    'target blur previous',
    'target focusout previous',
  ]);
  assert.equal(getEventListeners(target, 'blur').length, 1);
  assert.equal(getEventListeners(target, 'focusout').length, 1);
});

void it('requires fresh preparation when activation reformats the field', () => {
  const { target, actions } = fixture();
  target.addEventListener('focus', () => {
    target.value = '30';
  });
  assert.throws(() => {
    actions.prepare();
  }, /stale contents/);
  assert.equal(target.selections, 0);
  actions.prepare();
  assert.equal(target.selections, 1);
});

void it('does not replay observed events or force an exit when Enter keeps focus', () => {
  const { page, target, events, actions } = fixture();
  target.addEventListener('mousedown', () => {
    page.active = target;
    target.dispatchEvent(new Transition('focus', { composed: true }));
  });
  actions.click();
  actions.enter();
  assert.deepEqual(events, [
    'target focus none',
    'target focusin none',
    'default',
  ]);
});

void it('stops on a redirect after activation without selecting or announcing the new field', () => {
  const { page, target, previous, events, actions } = fixture();
  target.addEventListener('focus', () => {
    page.active = previous;
  });
  assert.throws(() => {
    actions.prepare();
  }, /lost focus/);
  assert.equal(target.selections, 0);
  assert.deepEqual(events, ['target focus none']);
});

void it('does not supply transitions after visibility changes or loss of field eligibility', () => {
  for (const change of [
    (page: Page) => {
      page.hidden = false;
    },
    (page: Page) => {
      page.focused = true;
    },
    (_page: Page, field: Field) => {
      field.sensitive = true;
    },
    (_page: Page, field: Field) => {
      field.readOnly = true;
    },
  ]) {
    const { page, target, events, actions } = fixture();
    target.addEventListener('mousedown', () => {
      change(page, target);
    });
    actions.click();
    assert.deepEqual(events, []);
  }
});

void it('leaves foreground focus to the browser and cleans up after interrupted input', () => {
  const { page, target, events, actions } = fixture();
  page.hidden = false;
  page.focused = true;
  actions.click();
  assert.deepEqual(events, []);
  page.hidden = true;
  page.focused = false;
  page.active = null;
  target.addEventListener('mousedown', () => {
    target.isConnected = false;
  });
  assert.throws(() => {
    actions.click();
  }, /retain focus/);
  assert.equal(getEventListeners(target, 'focus').length, 1);
  assert.deepEqual(events, []);
});

void it('does not send Enter to a field disabled by its focus handler', () => {
  const { target, events, actions } = fixture();
  target.addEventListener('focusin', () => {
    target.disabled = true;
  });
  target.addEventListener('keydown', () => {
    events.push('keydown');
  });
  assert.throws(() => {
    actions.enter();
  }, /disabled or inert/);
  assert.equal(target.disabled, true);
  assert.equal(events.includes('keydown'), false);
  assert.equal(events.includes('default'), false);
});

void it('does not notify a field detached by the release handler', () => {
  const { page, target, events, actions } = fixture();
  page.active = target;
  target.addEventListener('click', () => {
    page.active = null;
    target.isConnected = false;
  });
  actions.click();
  assert.deepEqual(events, []);
  assert.equal(getEventListeners(target, 'blur').length, 1);
});

void it('announces a hidden field departure between shortcut keydown and keyup', () => {
  const { page, target, events, actions } = fixture();
  page.active = target;
  target.addEventListener('keydown', () => {
    page.active = null;
  });
  target.addEventListener('keyup', () => {
    events.push('keyup');
  });
  actions.shortcut();
  assert.deepEqual(events, [
    'target blur none',
    'target focusout none',
    'keyup',
  ]);
});
