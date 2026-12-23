import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';

import { compilePageFunctions, directMembers } from './page-functions.ts';

const clickSource = compilePageFunctions([
  'caretAtPoint',
  'withFieldFocus',
  'clickPoint',
]);

type Click = (command: object) => unknown;
function isClick(value: unknown): value is Click {
  return typeof value === 'function';
}

// What happened, in order: each event the page was sent, each time the page's
// world was asked to resolve style at once, and each layout read Capture made.
function fixture(options: { readonly editable: boolean }) {
  const steps: string[] = [];
  class Target {
    readonly isConnected = true;
    ownerDocument: object | null = null;
    dispatchEvent(event: { readonly type: string }): boolean {
      steps.push(event.type);
      return true;
    }
  }
  // An element kind the pictured target is not.
  class Other {
    readonly isConnected = false;
  }
  class FakeEvent {
    readonly type: string;
    constructor(type: string) {
      this.type = type;
    }
  }
  const document = { caretPositionFromPoint: () => read(null) };
  const hit = new Target();
  hit.ownerDocument = document;
  const read = <T>(value: T): T => {
    steps.push('read');
    return value;
  };
  const click: unknown = runInNewContext(
    `${clickSource}
    (command => clickPoint({type: 'click', captureId: 'view', x: 5, y: 5, popupEvents: null, retainCapture: false, ...command}))`,
    {
      ...directMembers,
      HTMLIFrameElement: Other,
      HTMLSelectElement: Other,
      HTMLOptionElement: Other,
      PointerEvent: FakeEvent,
      MouseEvent: FakeEvent,
      Event: FakeEvent,
      StaleSourceReferenceError: Error,
      performance,
      Date,
      document,
      window: {},
      innerWidth: 800,
      innerHeight: 600,
      inputState: { invoked: false },
      pointReferenceWithLayers: () => ({
        reference: { node: hit },
        validated: { live: [] },
      }),
      focusedElement: () => null,
      writeHost: () => null,
      identify: () => 1,
      activationState: () => '',
      consumeInputCapture: () => undefined,
      livePointSignature: () => read('layers'),
      interactionTarget: () => read(hit),
      requireEnabled: () => undefined,
      editableHost: () => read(options.editable ? hit : null),
      focusElement: () => {
        steps.push('focus');
      },
      hasEditorFocus: () => true,
      isTextControl: () => false,
      resolveStyle: () => {
        steps.push('resolve');
      },
    },
  );
  if (!isClick(click)) throw new Error('Unexpected click contract');
  return { click, steps };
}

const EVENTS = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];

// Each read Capture makes after an event must follow a resolve made since
// that event, so the page's world is first to resolve what its handlers
// changed. The command's start settled what came before its first event.
function unresolvedReads(steps: readonly string[]): number {
  let unresolved = 0;
  let resolved = true;
  for (const step of steps) {
    if (step === 'resolve') resolved = true;
    else if (step === 'read') unresolved += resolved ? 0 : 1;
    else resolved = false;
  }
  return unresolved;
}

void it('has the page resolve style before each read between the events of a click', () => {
  const { click, steps } = fixture({ editable: false });
  click({});
  assert.deepEqual(
    steps.filter((step) => EVENTS.includes(step)),
    EVENTS,
  );
  assert.equal(unresolvedReads(steps), 0);
  assert.ok(steps.includes('read'));
});

void it('leaves what the last event changed for the next command to settle', () => {
  const { click, steps } = fixture({ editable: false });
  click({});
  // Nothing is resolved under the listener's frame, or read, after the click.
  assert.equal(steps.at(-1), 'click');
});

void it('resolves before the caret is placed and after the focus it takes', () => {
  const { click, steps } = fixture({ editable: true });
  click({});
  const pressed = steps.indexOf('mousedown');
  const focused = steps.indexOf('focus');
  assert.ok(pressed !== -1 && focused > pressed);
  assert.ok(steps.slice(pressed, focused).includes('resolve'));
  assert.equal(unresolvedReads(steps.filter((step) => step !== 'focus')), 0);
});
