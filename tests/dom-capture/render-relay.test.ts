import assert from 'node:assert/strict';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { buildSync } from 'esbuild';

// The offscreen document's relay and the sandboxed renderer's side of it, each
// loaded as the page script it is, joined by message ports the test delivers.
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
  peer: Port | undefined;
  postMessage(data: unknown, transfer: readonly Port[] = []): void {
    queueMicrotask(() => this.peer?.onmessage?.({ data, ports: transfer }));
  }
  close(): void {
    this.onmessage = null;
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
const request = { target: 'page-snapshot', deadline: 1 };
const image = { ok: true, png: 'AA==', drew: true };

type Listener = (
  value: unknown,
  sender: { readonly id?: string; readonly tab?: object },
  respond: (response: unknown) => void,
) => boolean;

function loadRelay() {
  const posted: {
    readonly message: unknown;
    readonly target: string;
    readonly ports: readonly Port[];
  }[] = [];
  const page: { listener?: Listener; loaded?: () => void; src?: string } = {};
  const frame = {
    set src(value: string) {
      page.src = value;
    },
    addEventListener: (type: string, listener: () => void) => {
      if (type === 'load') page.loaded = listener;
    },
    contentWindow: {
      postMessage: (message: unknown, target: string, ports: Port[]) => {
        posted.push({ message, target, ports });
      },
    },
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
    document: {
      createElement: () => frame,
      body: { append: () => undefined },
    },
    MessageChannel: Channel,
    Error,
    console,
    setTimeout,
    clearTimeout,
  });
  // The renderer's end of the port, once the frame has loaded. A renderer
  // that started acknowledges the port.
  function load(started = true): Port {
    assert.ok(page.loaded);
    page.loaded();
    const port = posted[0]?.ports[0];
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
  return { page, posted, load, send };
}

void it('hands the renderer one port and relays a request over it', async () => {
  const { page, posted, load, send } = loadRelay();
  const port = load();
  assert.equal(page.src, 'renderer.html');
  // Nothing but the port travels by window message.
  assert.equal(posted.length, 1);
  assert.equal(posted[0]?.message, null);
  const received: unknown[] = [];
  port.onmessage = (event) => {
    received.push(event.data);
    event.ports[0]?.postMessage(image);
  };
  const { kept, answers } = send(request, worker);
  assert.equal(kept, true);
  await turn();
  assert.deepEqual(received, [request]);
  assert.deepEqual(answers, [image]);
});

void it('reports a renderer that never acknowledges its port', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { load, send } = loadRelay();
  const received: unknown[] = [];
  load(false).onmessage = (event) => received.push(event.data);
  const { answers } = send(request, worker);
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
  // No snapshot went to a frame that is not the renderer.
  assert.deepEqual(received, []);
});

void it('holds a request until the renderer has loaded', async () => {
  const { load, send } = loadRelay();
  const { answers } = send(request, worker);
  await turn();
  assert.deepEqual(answers, []);
  load().onmessage = (event) => event.ports[0]?.postMessage(image);
  await turn();
  assert.deepEqual(answers, [image]);
});

void it('answers each request on its own port', async () => {
  const { load, send } = loadRelay();
  const replies: (Port | undefined)[] = [];
  load().onmessage = (event) => replies.push(event.ports[0]);
  const first = send({ ...request, deadline: 1 }, worker);
  const second = send({ ...request, deadline: 2 }, worker);
  await turn();
  // Answered out of order.
  const failure = { ok: false, scope: 'image', error: 'second' };
  replies[1]?.postMessage(failure);
  await turn();
  assert.deepEqual(first.answers, []);
  assert.deepEqual(second.answers, [failure]);
  replies[0]?.postMessage(image);
  await turn();
  assert.deepEqual(first.answers, [image]);
  assert.equal(second.answers.length, 1);
});

void it('answers only the service worker’s render requests', async () => {
  const { load, send } = loadRelay();
  const received: unknown[] = [];
  load().onmessage = (event) => received.push(event.data);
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
  load().onmessage = (event) => event.ports[0]?.postMessage(image);
  send(request, worker, () => {
    throw new Error('The message channel is closed.');
  });
  await turn();
  assert.equal(logged.mock.callCount(), 1);
});

void it('reports an answer Chrome refuses to carry', async () => {
  const { load, send } = loadRelay();
  load().onmessage = (event) => event.ports[0]?.postMessage(image);
  const answers: unknown[] = [];
  send(request, worker, (answer) => {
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
    assert.deepEqual(await ask(port, request), []);
  }
  // The request is not a valid render request: the renderer says so, on the
  // request's own reply port.
  const answers = await ask(accepted.port, request);
  assert.equal(answers.length, 1);
  const [answer] = answers;
  assert.ok(typeof answer === 'object' && answer !== null);
  assert.ok('ok' in answer && 'scope' in answer);
  assert.equal(answer.ok, false);
  assert.equal(answer.scope, 'image');
});
