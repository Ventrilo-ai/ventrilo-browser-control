import assert from 'node:assert/strict';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { buildSync } from 'esbuild';

// The offscreen document's pooled relay and the sandboxed renderer's side of
// it, each loaded as the page script it is, joined by message ports the test
// delivers.
function bundle(path: string): string {
  const compiled = buildSync({
    entryPoints: [fileURLToPath(new URL(path, import.meta.url))],
    bundle: true,
    write: false,
    format: 'iife',
  }).outputFiles[0];
  assert.ok(compiled);
  return compiled.text;
}
const relaySource = bundle('../../extension/dom-capture/offscreen.ts');
const rendererSource = bundle('../../extension/dom-capture/renderer.ts');

interface Delivery {
  readonly data: unknown;
  readonly ports: readonly Port[];
}
class Port {
  onmessage: ((event: Delivery) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  peer: Port | undefined;
  closed = false;
  postMessage(data: unknown, transfer: readonly Port[] = []): void {
    queueMicrotask(() => this.peer?.onmessage?.({ data, ports: transfer }));
  }
  close(): void {
    this.closed = true;
    this.onmessage = null;
    this.onmessageerror = null;
  }
}
class Channel {
  readonly port1 = new Port();
  readonly port2 = new Port();
  constructor() {
    this.port1.peer = this.port2;
    this.port2.peer = this.port1;
  }
}
const turn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

const extension = 'extension-id';
const origin = `chrome-extension://${extension}`;
const worker = { id: extension };
const image = { ok: true, png: 'AA==', drew: true };

function makeRequest(
  overrides: { readonly deadline?: number; readonly id?: number } = {},
): Record<string, unknown> {
  return {
    target: 'page-snapshot',
    deadline: overrides.deadline ?? Date.now() + 5_000,
    ...(overrides.id === undefined ? {} : { id: overrides.id }),
  };
}

type Listener = (
  value: unknown,
  sender: { readonly id?: string; readonly tab?: object },
  respond: (response: unknown) => void,
) => boolean;

interface MockFrame {
  src: string;
  removed: boolean;
  loaded?: () => void;
  errored?: () => void;
  readonly posted: {
    readonly message: unknown;
    readonly target: string;
    readonly ports: readonly Port[];
  }[];
  addEventListener: (type: string, listener: () => void) => void;
  remove: () => void;
  readonly contentWindow: {
    readonly postMessage: (
      message: unknown,
      target: string,
      ports: Port[],
    ) => void;
  };
}

function loadRelay(options: { readonly pool?: number } = {}) {
  const frames: MockFrame[] = [];
  const page: { listener?: Listener; pagehide?: () => void } = {};
  const createFrame = (): MockFrame => {
    const posted: {
      readonly message: unknown;
      readonly target: string;
      readonly ports: readonly Port[];
    }[] = [];
    const frame: MockFrame = {
      src: '',
      removed: false,
      posted,
      addEventListener: (type: string, listener: () => void) => {
        if (type === 'load') frame.loaded = listener;
        if (type === 'error') frame.errored = listener;
      },
      remove: () => {
        frame.removed = true;
      },
      contentWindow: {
        postMessage: (message: unknown, target: string, ports: Port[]) => {
          posted.push({ message, target, ports });
        },
      },
    };
    frames.push(frame);
    return frame;
  };
  runInNewContext(relaySource, {
    chrome: {
      runtime: {
        id: extension,
        onMessage: {
          addListener: (listener: Listener) => {
            page.listener = listener;
          },
        },
      },
    },
    location: {
      search: options.pool === undefined ? '' : `?pool=${String(options.pool)}`,
    },
    document: {
      createElement: createFrame,
      body: { append: () => undefined },
    },
    addEventListener: (type: string, listener: () => void) => {
      if (type === 'pagehide') page.pagehide = listener;
    },
    MessageChannel: Channel,
    Error,
    Date,
    console,
    setTimeout,
    clearTimeout,
  });

  // The renderer's end of the port, once frame `index` has loaded. A renderer
  // that started acknowledges the port.
  function load(index = 0, started = true): Port {
    const frame = frames[index];
    assert.ok(frame?.loaded);
    frame.loaded();
    const port = frame.posted[0]?.ports[0];
    assert.ok(port);
    if (started) port.postMessage(null);
    return port;
  }

  function send(
    value: unknown,
    sender: { readonly id?: string; readonly tab?: object },
    respond?: (response: unknown) => void,
  ): { readonly kept: boolean; readonly answers: unknown[] } {
    assert.ok(page.listener);
    const answers: unknown[] = [];
    const kept = page.listener(
      value,
      sender,
      respond ?? ((answer) => answers.push(answer)),
    );
    return { kept, answers };
  }

  return { page, frames, load, send };
}

void it('hands the renderer one port and relays a request over it', async () => {
  const { frames, load, send } = loadRelay();
  const port = load(0);
  assert.equal(frames.length, 1);
  const frame0 = frames[0];
  assert.ok(frame0);
  assert.equal(frame0.src, 'renderer.html');
  // Nothing but the port travels by window message.
  assert.equal(frame0.posted.length, 1);
  assert.equal(frame0.posted[0]?.message, null);
  const received: unknown[] = [];
  port.onmessage = (event) => {
    received.push(event.data);
    event.ports[0]?.postMessage(image);
  };
  const request = makeRequest();
  const { kept, answers } = send(request, worker);
  assert.equal(kept, true);
  await turn();
  assert.deepEqual(received, [request]);
  assert.deepEqual(answers, [image]);
});

void it('reports a renderer that never acknowledges its port and replaces the slot on the next request', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { frames, load, send } = loadRelay({ pool: 2 });
  const received: unknown[] = [];
  load(0, false).onmessage = (event) => received.push(event.data);
  const { answers } = send(makeRequest(), worker);
  await turn();
  t.mock.timers.tick(1_999);
  await turn();
  assert.deepEqual(answers, []);
  t.mock.timers.tick(1);
  await turn();
  // A failure of the renderer, not of one image.
  assert.deepEqual(structuredClone(answers), [
    {
      ok: false,
      scope: 'renderer',
      error: 'The page image renderer did not start.',
    },
  ]);
  // No snapshot went to a frame that is not the renderer, and the broken frame
  // was removed so a subsequent request gets a fresh iframe.
  assert.deepEqual(received, []);
  assert.equal(frames[0]?.removed, true);

  const retry = send(makeRequest(), worker);
  await turn();
  assert.equal(frames.length, 2);
  load(1).onmessage = (event) => event.ports[0]?.postMessage(image);
  await turn();
  assert.deepEqual(retry.answers, [image]);
});

void it('holds a request until the renderer has loaded', async () => {
  const { load, send } = loadRelay();
  const { answers } = send(makeRequest(), worker);
  await turn();
  assert.deepEqual(answers, []);
  load(0).onmessage = (event) => event.ports[0]?.postMessage(image);
  await turn();
  assert.deepEqual(answers, [image]);
});

void it('dispatches concurrent requests across separate iframe slots and answers each on its own port', async () => {
  const { frames, load, send } = loadRelay({ pool: 3 });
  const replies: (Port | undefined)[] = [];
  const receivedBySlot: number[] = [];
  const port0 = load(0);
  port0.onmessage = (event) => {
    receivedBySlot.push(0);
    replies[0] = event.ports[0];
  };

  const first = send(makeRequest({ id: 1 }), worker);
  const second = send(makeRequest({ id: 2 }), worker);
  const third = send(makeRequest({ id: 3 }), worker);
  await turn();
  // Concurrent requests scale lazily up to pool size (3 distinct iframes).
  assert.equal(frames.length, 3);
  const port1 = load(1);
  port1.onmessage = (event) => {
    receivedBySlot.push(1);
    replies[1] = event.ports[0];
  };
  const port2 = load(2);
  port2.onmessage = (event) => {
    receivedBySlot.push(2);
    replies[2] = event.ports[0];
  };
  await turn();
  assert.deepEqual(receivedBySlot.toSorted(), [0, 1, 2]);

  // Answered out of order.
  const failure = { ok: false, scope: 'image', error: 'second' };
  replies[1]?.postMessage(failure);
  await turn();
  assert.deepEqual(first.answers, []);
  assert.deepEqual(second.answers, [failure]);
  assert.deepEqual(third.answers, []);
  // An image-scoped failure does not tear down its healthy iframe slot.
  assert.equal(frames[1]?.removed, false);

  replies[2]?.postMessage({ ok: true, png: 'CC==', drew: true });
  replies[0]?.postMessage(image);
  await turn();
  assert.deepEqual(first.answers, [image]);
  assert.deepEqual(third.answers, [{ ok: true, png: 'CC==', drew: true }]);
  assert.equal(second.answers.length, 1);
});

void it('queues requests FIFO when all pool slots are busy and enforces queue bounds', async () => {
  const { frames, load, send } = loadRelay({ pool: 2 });
  const dispatched: number[] = [];
  const pendingReplies: Port[] = [];
  const bindPort = (port: Port): void => {
    port.onmessage = (event) => {
      if (
        typeof event.data === 'object' &&
        event.data !== null &&
        'id' in event.data &&
        typeof event.data.id === 'number'
      )
        dispatched.push(event.data.id);
      const reply = event.ports[0];
      if (reply !== undefined) pendingReplies.push(reply);
    };
  };

  bindPort(load(0));
  const r1 = send(makeRequest({ id: 1 }), worker);
  const r2 = send(makeRequest({ id: 2 }), worker);
  const r3 = send(makeRequest({ id: 3 }), worker);
  const r4 = send(makeRequest({ id: 4 }), worker);
  await turn();
  assert.equal(frames.length, 2);
  bindPort(load(1));
  await turn();
  // Only the first 2 are active; 3 and 4 wait in the bounded FIFO queue.
  assert.deepEqual(dispatched, [1, 2]);
  assert.deepEqual(r3.answers, []);
  assert.deepEqual(r4.answers, []);

  // Fill the remaining queue capacity (16 max queued -> 2 already queued + 14 more = 16).
  for (let i = 5; i <= 18; i += 1) send(makeRequest({ id: i }), worker);
  const overflow = send(makeRequest({ id: 19 }), worker);
  await turn();
  assert.deepEqual(structuredClone(overflow.answers), [
    {
      ok: false,
      scope: 'renderer',
      error: 'The page image renderer queue is full.',
    },
  ]);

  // Completing slot 0 dispatches request #3 next; completing slot 1 dispatches #4.
  pendingReplies.shift()?.postMessage(image);
  await turn();
  assert.deepEqual(r1.answers, [image]);
  assert.deepEqual(dispatched, [1, 2, 3]);

  pendingReplies.shift()?.postMessage(image);
  await turn();
  assert.deepEqual(r2.answers, [image]);
  assert.deepEqual(dispatched, [1, 2, 3, 4]);
});

void it('isolates a timed-out slot and recreates only that iframe without affecting sibling slots', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { frames, load, send } = loadRelay({ pool: 2 });
  const port0 = load(0);
  // Slot 0 hangs forever.
  port0.onmessage = () => undefined;

  const hung = send(
    makeRequest({ id: 1, deadline: Date.now() + 1_000 }),
    worker,
  );
  const sibling = send(
    makeRequest({ id: 2, deadline: Date.now() + 5_000 }),
    worker,
  );
  await turn();
  assert.equal(frames.length, 2);
  let siblingReply: Port | undefined;
  const port1 = load(1);
  port1.onmessage = (event) => {
    siblingReply = event.ports[0];
  };
  await turn();
  assert.ok(siblingReply);

  // Advance past slot 0's deadline: only slot 0 times out and is removed.
  t.mock.timers.tick(1_000);
  await turn();
  assert.deepEqual(structuredClone(hung.answers), [
    {
      ok: false,
      scope: 'timeout',
      error:
        'Rendering this document’s image exceeded its time limit and was stopped.',
    },
  ]);
  assert.equal(frames[0]?.removed, true);
  assert.equal(frames[1]?.removed, false);
  assert.deepEqual(sibling.answers, []);

  // Sibling on slot 1 finishes cleanly.
  siblingReply.postMessage(image);
  await turn();
  assert.deepEqual(sibling.answers, [image]);

  // Two more concurrent requests reuse healthy slot 1 AND spawn replacement frame 2.
  const port1Replies: Port[] = [];
  port1.onmessage = (event) => {
    if (event.ports[0] !== undefined) port1Replies.push(event.ports[0]);
  };
  const nextA = send(makeRequest({ id: 3 }), worker);
  const nextB = send(makeRequest({ id: 4 }), worker);
  await turn();
  assert.equal(frames.length, 3);
  const port2 = load(2);
  port2.onmessage = (event) => event.ports[0]?.postMessage(image);
  port1Replies.shift()?.postMessage(image);
  await turn();
  assert.deepEqual(nextA.answers, [image]);
  assert.deepEqual(nextB.answers, [image]);
});

void it('trims extra idle slots back to one warm frame after inactivity', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { frames, load, send } = loadRelay({ pool: 3 });
  const port0 = load(0);
  let reply0: Port | undefined;
  port0.onmessage = (event) => {
    reply0 = event.ports[0];
  };
  const first = send(makeRequest({ id: 1 }), worker);
  const second = send(makeRequest({ id: 2 }), worker);
  await turn();
  assert.equal(frames.length, 2);
  load(1).onmessage = (event) => event.ports[0]?.postMessage(image);
  await turn();
  reply0?.postMessage(image);
  await turn();
  assert.deepEqual(first.answers, [image]);
  assert.deepEqual(second.answers, [image]);

  const frame0 = frames[0];
  const frame1 = frames[1];
  assert.ok(frame0 && frame1);
  t.mock.timers.tick(14_999);
  assert.equal(frame1.removed, false);
  t.mock.timers.tick(1);
  // Extra slot is trimmed while warm slot 0 remains open.
  assert.equal(frame0.removed, false);
  assert.equal(frame1.removed, true);
});

void it('cleans up all slots and fails active and queued requests on pagehide', async () => {
  const { page, frames, load, send } = loadRelay({ pool: 2 });
  const port0 = load(0);
  port0.onmessage = () => undefined;
  const first = send(makeRequest({ id: 1 }), worker);
  const second = send(makeRequest({ id: 2 }), worker);
  const queued = send(makeRequest({ id: 3 }), worker);
  await turn();
  const port1 = load(1);
  port1.onmessage = () => undefined;
  await turn();

  assert.ok(page.pagehide);
  page.pagehide();
  await turn();
  assert.equal(frames[0]?.removed, true);
  assert.equal(frames[1]?.removed, true);
  const expected = [
    {
      ok: false,
      scope: 'renderer',
      error: 'The offscreen renderer closed.',
    },
  ];
  assert.deepEqual(structuredClone(first.answers), expected);
  assert.deepEqual(structuredClone(second.answers), expected);
  assert.deepEqual(structuredClone(queued.answers), expected);
});

void it('answers only the service worker’s render requests', async () => {
  const { load, send } = loadRelay();
  const received: unknown[] = [];
  load(0).onmessage = (event) => received.push(event.data);
  const request = makeRequest();
  for (const [value, sender] of [
    // A content script's message names its tab.
    [request, { id: extension, tab: { id: 3 } }],
    [request, { id: 'another-extension' }],
    [{ type: 'snapshot-resource' }, worker],
    ['page-snapshot', worker],
    [null, worker],
  ] as const)
    assert.equal(send(value, sender).kept, false);
  await turn();
  assert.deepEqual(received, []);
});

void it('logs an answer it cannot return at all', async (t) => {
  const logged = t.mock.method(console, 'error', () => undefined);
  const { load, send } = loadRelay();
  load(0).onmessage = (event) => event.ports[0]?.postMessage(image);
  send(makeRequest(), worker, () => {
    throw new Error('The message channel is closed.');
  });
  await turn();
  assert.equal(logged.mock.callCount(), 1);
});

void it('reports an answer Chrome refuses to carry', async () => {
  const { load, send } = loadRelay();
  load(0).onmessage = (event) => event.ports[0]?.postMessage(image);
  const answers: unknown[] = [];
  send(makeRequest(), worker, (answer) => {
    answers.push(answer);
    if (answers.length === 1)
      throw new Error('Message length exceeded maximum allowed length.');
  });
  await turn();
  // The second answer was built by the page script: compare it by value.
  assert.deepEqual(structuredClone(answers), [
    image,
    // The image was drawn; only it is lost.
    {
      ok: false,
      scope: 'image',
      error: 'Message length exceeded maximum allowed length.',
    },
  ]);
});

function loadRenderer() {
  const parent = {};
  const page: { listener?: (event: object) => void } = {};
  runInNewContext(rendererSource, {
    window: {
      parent,
      addEventListener: (type: string, listener: (event: object) => void) => {
        if (type === 'message') page.listener = listener;
      },
    },
    location: { href: `${origin}/dom-capture/renderer.html` },
    // Chrome gives an extension URL its extension origin; Node's URL calls
    // every such origin "null".
    URL: class {
      readonly origin: string;
      constructor(href: string) {
        this.origin = href.split('/').slice(0, 3).join('/');
      }
    },
    Error,
    Date,
  });
  // A window message carrying one end of a new channel; the other end is
  // returned, with what the page sent back on it.
  function offer(event: { source: object; origin: string }): {
    readonly port: Port;
    readonly acknowledged: unknown[];
  } {
    assert.ok(page.listener);
    const channel = new Channel();
    const acknowledged: unknown[] = [];
    channel.port1.onmessage = (answer) => acknowledged.push(answer.data);
    page.listener({ ...event, ports: [channel.port2] });
    return { port: channel.port1, acknowledged };
  }
  // Sends a request on `port` and collects what comes back on its reply port.
  async function ask(port: Port, value: unknown): Promise<unknown[]> {
    const reply = new Channel();
    const answers: unknown[] = [];
    reply.port1.onmessage = (event) => answers.push(event.data);
    port.postMessage(value, [reply.port2]);
    await turn();
    return answers;
  }
  return { parent, offer, ask };
}

void it('takes requests only on the port its own offscreen document handed over', async () => {
  const { parent, offer, ask } = loadRenderer();
  const invalidRequest = { target: 'page-snapshot', deadline: 1 };
  const refused = [
    offer({ source: {}, origin }),
    offer({ source: parent, origin: 'https://page.example' }),
    offer({ source: parent, origin: 'null' }),
  ];
  const accepted = offer({ source: parent, origin });
  const later = offer({ source: parent, origin });
  await turn();
  // Only the first port from its own offscreen document is acknowledged.
  assert.deepEqual(accepted.acknowledged, [null]);
  for (const { port, acknowledged } of [...refused, later]) {
    assert.deepEqual(acknowledged, []);
    assert.deepEqual(await ask(port, invalidRequest), []);
  }
  // The request is not a valid render request: the renderer says so, on the
  // request's own reply port.
  const answers = await ask(accepted.port, invalidRequest);
  assert.equal(answers.length, 1);
  const [answer] = answers;
  assert.ok(typeof answer === 'object' && answer !== null);
  assert.ok('ok' in answer && 'scope' in answer);
  assert.equal(answer.ok, false);
  assert.equal(answer.scope, 'image');
});
