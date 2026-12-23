import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { compilePageFunctions, directMembers } from './page-functions.ts';

void it('intersects the whole drag segment with clipped frames, even between moves', () => {
  const compiled = compilePageFunctions(
    ['dragCrossesFrame'],
    new URL('../../extension/dom-capture/index.ts', import.meta.url),
  );
  function isCheck(
    value: unknown,
  ): value is (input: object, frame: object) => boolean {
    return typeof value === 'function';
  }
  const dragCrossesFrame: unknown = runInNewContext(
    compiled + '\ndragCrossesFrame',
  );
  if (!isCheck(dragCrossesFrame)) throw new Error('Missing drag constraint.');
  const input = { view: 'view', x: 1, y: 1, to_x: 21, to_y: 21 };
  const frame = {
    rect: { x: 2, y: 2, width: 0.2, height: 6 },
    clip: { x: 0, y: 0, width: 20, height: 20 },
  };
  assert.equal(dragCrossesFrame(input, frame), true);
  assert.equal(
    dragCrossesFrame({ ...input, x: 21, y: 21, to_x: 1, to_y: 1 }, frame),
    true,
  );
  assert.equal(dragCrossesFrame({ ...input, x: 2, to_x: 2 }, frame), true);
  assert.equal(dragCrossesFrame({ ...input, y: 8, to_y: 8 }, frame), false);
  assert.equal(
    dragCrossesFrame(input, { ...frame, clip: { ...frame.clip, y: 4 } }),
    false,
  );
  assert.equal(dragCrossesFrame({ ...input, y: 5 }, frame), true);
  assert.equal(dragCrossesFrame({ ...input, y: 10 }, frame), false);
});

const dragSource = compilePageFunctions([
  'containsPoint',
  'layerSignature',
  'livePointLayers',
  'validatePointLayers',
  'pointReferenceWithLayers',
  'dragPoint',
]);
function isGesture(
  value: unknown,
): value is (command: object) => Promise<unknown> {
  return typeof value === 'function';
}
interface InputEvent {
  readonly type: string;
  readonly clientX: number;
  readonly clientY: number;
  readonly buttons: number;
  readonly pressure?: number;
}
function fixture(
  options: {
    readonly cancelDown?: boolean;
    readonly follow?: boolean;
    readonly roundedSource?: boolean;
    readonly layer?:
      | 'held'
      | 'otherHandle'
      | 'nested'
      | 'wrapperMoved'
      | 'wrapperControl'
      | 'wrapperReplaced'
      | 'missing'
      | 'moved'
      | 'interactive'
      | 'reparented'
      | 'obstructed'
      | 'focus'
      | 'alreadyEnabled'
      | 'noBase';
    readonly edge?: 'unchanged' | 'moved' | 'far';
    readonly backing?:
      'passive' | 'button' | 'button-child' | 'activated' | 'moved';
    readonly surface?:
      | 'ancestor'
      | 'reparented'
      | 'control'
      | 'modal'
      | 'sibling'
      | 'unpictured';
    readonly change?:
      | 'overlay'
      | 'hidden'
      | 'detach'
      | 'adopt'
      | 'retire'
      | 'navigation'
      | 'frame'
      | 'removed-popup'
      | 'added-popup'
      | 'outside-path'
      | 'disabled'
      | 'disabled-on-down'
      | 'during-up'
      | 'during-down';
  } = {},
) {
  const document = { name: 'document' };
  let center = 10;
  let pending = center;
  class Frame {
    readonly name = 'frame';
  }
  const frame = new Frame();
  const source = { name: 'handle', isConnected: true, ownerDocument: document };
  const board = { name: 'board' };
  const root = { name: 'root' };
  const outer = { name: 'outer' };
  const inner = { name: 'inner' };
  const nested =
    options.layer === 'nested' || options.layer?.startsWith('wrapper');
  const otherHandle = { name: 'otherHandle' };
  const overlay = { name: 'overlay' };
  const surface = { name: 'surface' };
  const edge = { name: 'edge' };
  const edgeBox = { x: 14, y: 20, width: 2, height: 8 };
  const location = { href: 'https://example.test/' };
  const window = new EventTarget();
  Object.defineProperty(window, 'top', { value: window });
  const events: (InputEvent & { readonly target: string })[] = [];
  const state = { invoked: false, scans: 0 };
  let changed = false;
  let retired = false;
  const rect = { x: 0, y: 0, width: 100, height: 100 };
  const handleBox = { ...rect, x: options.roundedSource ? 6.2 : 5, width: 10 };
  const popupBox = {
    x: 17,
    y: options.change === 'outside-path' ? 50 : 23,
    width: 2,
    height: 2,
  };
  const layers = [
    { node: board, rects: [rect] },
    { node: source, rects: [handleBox] },
    ...(options.layer && options.layer !== 'missing'
      ? [{ node: surface, rects: [rect] }]
      : []),
    ...(options.change === 'added-popup' ||
    options.change === 'removed-popup' ||
    options.change === 'outside-path'
      ? [{ node: overlay, rects: [popupBox] }]
      : []),
  ];
  const capture = {
    id: 'view',
    width: 100,
    height: 100,
    unavailable: [],
    layers: layers
      .filter(
        ({ node }) => node !== overlay || options.change !== 'added-popup',
      )
      .map(({ node, rects }) => ({ nodeId: node.name, rects, state: 'same' })),
    nodes: [
      { node: source, descriptor: { rects: [handleBox] } },
      { node: board, descriptor: { rects: [rect] } },
      ...[root, outer, inner].map((node) => ({
        node,
        descriptor: { rects: [rect] },
      })),
      { node: otherHandle, descriptor: { rects: [rect] } },
      { node: edge, descriptor: { rects: [edgeBox] } },
      ...(options.surface === 'unpictured'
        ? []
        : [{ node: surface, descriptor: { rects: [rect] } }]),
    ],
  };
  class GestureEvent {
    readonly type: string;
    constructor(type: string, init: object) {
      this.type = type;
      Object.assign(this, init);
    }
  }
  const gesture: unknown = runInNewContext(dragSource + '\ndragPoint', {
    ...directMembers,
    window,
    document,
    location,
    AbortController,
    HTMLIFrameElement: Frame,
    PointerEvent: GestureEvent,
    MouseEvent: GestureEvent,
    innerWidth: 100,
    innerHeight: 100,
    focusedElement: () =>
      changed && options.layer === 'focus' ? overlay : source,
    owned: () => capture,
    sourceReference: () => ({
      node: source,
      descriptor: { rects: [handleBox] },
    }),
    sourceNodes: () => {
      state.scans++;
      return layers
        .filter(
          ({ node }) => node !== overlay || options.change === 'added-popup',
        )
        .map(({ node, rects }) => ({
          node,
          clip: rects,
          style: {
            visibility: 'visible',
            pointerEvents:
              node === surface && options.layer !== 'alreadyEnabled'
                ? 'none'
                : 'auto',
          },
        }));
    },
    measuredRects: (_node: object, rects: object) => rects,
    identify: (node: { name: string }) => node.name,
    layerState: () => 'same',
    paintSignature: () => '',
    targetAtPoint: () => ({ frame: false }),
    interactionTarget: (x: number) => {
      if (options.change === 'frame' && x === 18) return frame;
      if (options.change === 'disabled' && x === 18) return otherHandle;
      if (options.backing && !options.layer && changed) return board;
      if (options.edge && x > 12 && x < 14) return edge;
      if (changed) return options.surface || options.layer ? surface : overlay;
      if (options.layer === 'otherHandle' && x === 18) return otherHandle;
      return Math.abs(x - center) < 5 ? source : board;
    },
    composedElementsFromPoint: (x: number) => {
      if (changed && options.layer)
        return options.layer === 'obstructed'
          ? [surface, overlay, board]
          : [surface, board];
      if (options.layer === 'noBase') return [source];
      if (options.layer === 'otherHandle' && x === 18)
        return [otherHandle, board];
      return [source, board];
    },
    parentOf: (node: object) => {
      if (node === board && options.backing === 'button-child') return outer;
      if (nested) {
        if (node === surface || node === outer) return root;
        if (node === board) return inner;
        if (node === inner)
          return changed && options.layer === 'wrapperReplaced' ? root : outer;
      }
      if (node === surface && options.layer)
        return options.layer === 'reparented' && changed ? overlay : board;
      return node === source && options.surface && options.surface !== 'sibling'
        ? surface
        : null;
    },
    styleOf: () => ({ pointerEvents: 'auto' }),
    isControl: (node: object) =>
      (node === outer && options.backing === 'button-child') ||
      (node === board && options.backing === 'button'),
    elementKind: (node: object) =>
      (node === outer && options.backing === 'button-child') ||
      (node === board &&
        (options.backing === 'button' ||
          (options.backing === 'activated' && changed))) ||
      ((options.surface === 'control' ||
        options.layer === 'interactive' ||
        (node === inner && options.layer === 'wrapperControl')) &&
        changed)
        ? 'control'
        : null,
    matchesSelector: () => false,
    isTopLayer: () => options.surface === 'modal' && changed,
    resetMeasurements: () => undefined,
    isComposedAncestor: () => options.surface !== 'reparented',
    visibleReferenceRects: (node: object) => {
      if (node === source) return [handleBox];
      if (node === board && options.backing === 'moved' && changed)
        return [{ ...rect, x: 1 }];
      if (node === outer && options.layer === 'wrapperMoved' && changed)
        return [{ ...rect, y: 1 }];
      if (node === surface && options.layer === 'moved' && changed)
        return [{ ...rect, x: 1 }];
      if (node === edge)
        return [{ ...edgeBox, x: options.edge === 'moved' ? 13.9 : 14 }];
      return [rect];
    },
    inputState: state,
    consumeInputCapture: () => undefined,
    requireEnabled: (node: object) => {
      if (
        (options.change === 'disabled' && node === otherHandle) ||
        (options.change === 'disabled-on-down' &&
          node === board &&
          state.invoked)
      )
        throw new Error('disabled');
    },
    withinBudget: () => undefined,
    requireCurrentCaptureBuild: () => {
      if (retired) throw new Error('Capture runtime retired.');
    },
    resolveStyle: () => undefined,
    StaleSourceReferenceError: Error,
    dispatch: (target: { name: string }, event: InputEvent) => {
      events.push({ ...event, target: target.name });
      if (event.type === 'pointerdown' && options.change === 'during-down')
        changed = true;
      if (event.type === 'pointerup' && options.change === 'during-up')
        changed = true;
      if (event.type === 'pointermove' && options.follow)
        pending = event.clientX;
      return !(event.type === 'pointerdown' && options.cancelDown);
    },
    scheduler: {
      yield: () => {
        center = pending;
        if (options.backing) changed = true;
        if (events.some((event) => event.type === 'pointermove')) {
          if (options.change === 'overlay' || options.surface || options.layer)
            changed = true;
          if (options.change === 'navigation') location.href += 'new';
          if (options.change === 'hidden')
            window.dispatchEvent(new Event('pagehide'));
          if (options.change === 'detach') source.isConnected = false;
          if (options.change === 'adopt')
            source.ownerDocument = { name: 'other' };
          if (options.change === 'retire') retired = true;
        }
        return Promise.resolve();
      },
    },
  });
  if (!isGesture(gesture)) throw new Error('Invalid gesture function.');
  return {
    run: (fields: object = {}) =>
      gesture({
        captureId: 'view',
        x: 10,
        y: 20,
        toX: 22,
        toY: 26,
        untilMs: Date.now() + 10000,
        ...fields,
      }),
    events,
    state,
  };
}
void it('yields between small moves so a moving handle retains the gesture and never clicks', async () => {
  const fx = fixture({ follow: true });
  await fx.run();
  assert.deepEqual(
    fx.events.map((event) => event.type),
    [
      'pointerdown',
      'mousedown',
      'pointermove',
      'mousemove',
      'pointermove',
      'mousemove',
      'pointermove',
      'mousemove',
      'pointerup',
      'mouseup',
    ],
  );
  assert.ok(fx.events.every((event) => event.target === 'handle'));
  assert.deepEqual(
    fx.events
      .filter((event) => event.type.startsWith('pointer'))
      .map(({ clientX, clientY, buttons, pressure }) => [
        clientX,
        clientY,
        buttons,
        pressure,
      ]),
    [
      [10, 20, 1, 0.5],
      [14, 22, 1, 0.5],
      [18, 24, 1, 0.5],
      [22, 26, 1, 0.5],
      [22, 26, 0, 0],
    ],
  );
});
void it('honors canceled pointerdown and hit-tests beyond the source', async () => {
  const fx = fixture({ cancelDown: true });
  await fx.run();
  assert.deepEqual(
    fx.events.map((event) => event.type),
    ['pointerdown', 'pointermove', 'pointermove', 'pointermove', 'pointerup'],
  );
  assert.equal(fx.events.at(-1)?.target, 'board');
});
void it('refuses stale paths and expired or empty gestures before pressing', async () => {
  for (const options of [{ untilMs: 0 }, { toX: 10, toY: 20 }, {}]) {
    const fx = fixture(
      Object.keys(options).length === 0 ? { change: 'frame' } : {},
    );
    await assert.rejects(fx.run(options));
    assert.equal(fx.state.invoked, false);
    assert.deepEqual(fx.events, []);
  }
});
void it('checks the layers of all drag samples together and ignores unrelated changes', async () => {
  for (const change of ['removed-popup', 'added-popup'] as const) {
    const fx = fixture({ change });
    await assert.rejects(fx.run(), /pictured layers/);
    assert.equal(fx.state.invoked, false);
    assert.deepEqual(fx.events, []);
  }
  const clear = fixture({ change: 'outside-path' });
  await clear.run();
  assert.equal(clear.state.scans, 1);
});
void it('rejects a disabled interior hit before pressing and checks again while moving', async () => {
  const disabled = fixture({ change: 'disabled' });
  await assert.rejects(disabled.run(), /disabled/);
  assert.equal(disabled.state.invoked, false);
  assert.deepEqual(disabled.events, []);
  const changed = fixture({ change: 'disabled-on-down' });
  await assert.rejects(changed.run(), /disabled/);
  assert.equal(changed.events.at(-2)?.type, 'pointercancel');
  assert.equal(changed.events.at(-1)?.type, 'mouseup');
});
void it('only sends moves behind the source to an unchanged passive backing surface', async () => {
  const clear = fixture({ backing: 'passive' });
  await clear.run();
  assert.equal(clear.events.at(2)?.target, 'board');
  for (const backing of [
    'button',
    'button-child',
    'activated',
    'moved',
  ] as const) {
    const fx = fixture({ backing });
    await assert.rejects(fx.run(), /drag path changed/);
    assert.equal(fx.events.at(-2)?.type, 'pointercancel');
    assert.ok(fx.events.every((event) => event.target !== 'board'));
  }
});
void it('cancels partial input and releases mouse tracking without sending input to a replacement', async () => {
  for (const change of [
    'overlay',
    'hidden',
    'detach',
    'adopt',
    'retire',
    'navigation',
  ] as const) {
    const fx = fixture({ change });
    await assert.rejects(fx.run());
    assert.equal(fx.state.invoked, true);
    assert.deepEqual(
      fx.events.map((event) => event.type),
      [
        'pointerdown',
        'mousedown',
        'pointermove',
        'mousemove',
        'pointercancel',
        'mouseup',
      ],
    );
    assert.equal(
      fx.events.at(-2)?.target,
      change === 'adopt' || change === 'detach' ? 'document' : 'handle',
    );
    assert.equal(fx.events.at(-1)?.target, 'document');
    assert.equal(fx.events.at(-1)?.clientX, 14);
    assert.ok(fx.events.every((event) => event.target !== 'overlay'));
  }
});
void it('never starts or releases mouse tracking if pointerdown replaced the target', async () => {
  const fx = fixture({ change: 'during-down' });
  await assert.rejects(fx.run());
  assert.deepEqual(
    fx.events.map((event) => event.type),
    ['pointerdown', 'pointercancel'],
  );
});
void it('releases the mouse once on the document if pointerup replaces the target', async () => {
  const fx = fixture({ change: 'during-up' });
  await assert.rejects(fx.run(), /drag path changed/);
  assert.deepEqual(
    fx.events
      .filter(({ type }) =>
        ['pointerup', 'pointercancel', 'mouseup'].includes(type),
      )
      .map(({ type, target, clientX, clientY, buttons }) => [
        type,
        target,
        clientX,
        clientY,
        buttons,
      ]),
    [
      ['pointerup', 'board', 22, 26, 0],
      ['mouseup', 'document', 22, 26, 0],
    ],
  );
  assert.ok(fx.events.every((event) => event.target !== 'overlay'));
});

void it('admits an unchanged subpixel interior hit only with matching captured geometry', async () => {
  const fx = fixture({ edge: 'unchanged' });
  await fx.run({ toX: 21 });
  assert.ok(fx.events.some((event) => event.target === 'edge'));
  for (const edge of ['moved', 'far'] as const) {
    const rejected = fixture({ edge });
    await assert.rejects(rejected.run({ toX: edge === 'moved' ? 21 : 18.5 }));
    assert.equal(rejected.state.invoked, false);
  }
});
void it('follows a pictured passive ancestor when it starts tracking a held handle', async () => {
  const fx = fixture({ surface: 'ancestor' });
  await fx.run();
  assert.equal(fx.events.at(-1)?.target, 'surface');
  assert.equal(fx.events.at(-1)?.type, 'mouseup');
});
void it('refuses unrelated, reparented, unpictured or newly interactive drag layers', async () => {
  for (const surface of [
    'sibling',
    'reparented',
    'unpictured',
    'control',
    'modal',
  ] as const) {
    const fx = fixture({ surface });
    await assert.rejects(fx.run());
    assert.equal(fx.events.at(-2)?.type, 'pointercancel');
    assert.ok(fx.events.every((event) => event.target !== 'surface'));
  }
});

void it('allows the held source to move past a subpixel edge in its original box', async () => {
  const fx = fixture({ roundedSource: true, follow: true });
  await fx.run({ toX: 2, toY: 24 });
  assert.equal(fx.events.at(-1)?.clientX, 2);
  assert.ok(fx.events.every((event) => event.target === 'handle'));
});

void it('keeps the original passive backing hit under a tracking layer, directly or through wrappers', async () => {
  for (const layer of ['held', 'otherHandle', 'nested'] as const) {
    const fx = fixture({ layer });
    await fx.run();
    assert.equal(fx.events.at(-1)?.target, 'surface');
    assert.equal(fx.events.at(-1)?.type, 'mouseup');
  }
});
void it('never routes held tracking events into a control ancestor', async () => {
  const fx = fixture({ layer: 'held', backing: 'button-child' });
  await assert.rejects(fx.run({ toX: 14, toY: 24 }), /drag path changed/);
  assert.ok(fx.events.every((event) => event.target !== 'surface'));
});

void it('refuses unknown, changed or obstructed tracking layers', async () => {
  for (const layer of [
    'missing',
    'moved',
    'interactive',
    'reparented',
    'obstructed',
    'focus',
    'alreadyEnabled',
    'wrapperMoved',
    'wrapperReplaced',
    'wrapperControl',
    'noBase',
  ] as const) {
    const fx = fixture({ layer });
    await assert.rejects(fx.run(), /drag path changed/u, layer);
    assert.equal(fx.events.at(-2)?.type, 'pointercancel');
    assert.ok(fx.events.every((event) => event.target !== 'surface'));
  }
});
