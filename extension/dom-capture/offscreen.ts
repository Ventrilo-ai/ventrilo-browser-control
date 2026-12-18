import {
  DEFAULT_RENDER_POOL_SIZE,
  MAX_RENDER_POOL_SIZE,
  type RenderResponse,
} from './messages.ts';

// The offscreen document draws nothing itself. It manages a bounded pool of
// sandboxed renderer frames (`renderer.ts`), each holding at most one active
// render so concurrent captures can overlap decode, font waits and IPC, and a
// failed or overrunning render recycles only its own iframe slot instead of
// disturbing sibling renders.

// A loaded renderer acknowledges its port at once. A frame that loaded
// something else, or nothing, never does.
const connectMs = 2_000;
// Extra slots beyond the pre-warmed slot 0 are trimmed once idle so memory
// returns to a single frame after concurrent bursts subside.
const slotIdleMs = 15_000;
const maxQueuedRequests = 16;
const renderOverrunMessage =
  'Rendering this document’s image exceeded its time limit and was stopped.';
const queueOverrunMessage =
  'Waiting for a renderer slot exceeded its deadline.';
const poolClosedMessage = 'The offscreen renderer closed.';

type Failure = Extract<RenderResponse, { ok: false }>;

function failed(scope: Failure['scope'], cause: unknown): Failure {
  return {
    ok: false,
    scope,
    error: cause instanceof Error ? cause.message : String(cause),
  };
}

function configuredPoolSize(): number {
  const search =
    typeof location === 'object' && typeof location.search === 'string'
      ? location.search
      : '';
  if (search === '') return DEFAULT_RENDER_POOL_SIZE;
  const match = /(?:^\?|&)pool=(\d+)(?:&|$)/u.exec(search);
  if (match?.[1] === undefined) return DEFAULT_RENDER_POOL_SIZE;
  const parsed = Number.parseInt(match[1], 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_RENDER_POOL_SIZE;
  return Math.min(parsed, MAX_RENDER_POOL_SIZE);
}

function extractDeadline(value: object): number | null {
  if (!('deadline' in value)) return null;
  const { deadline } = value;
  return typeof deadline === 'number' && Number.isFinite(deadline)
    ? deadline
    : null;
}

function shouldRecycleAfterAnswer(answer: unknown): boolean {
  if (typeof answer !== 'object' || answer === null) return false;
  if (!('ok' in answer) || answer.ok !== false) return false;
  if (!('scope' in answer)) return false;
  return answer.scope === 'timeout' || answer.scope === 'renderer';
}

interface RendererSlot {
  readonly frame: HTMLIFrameElement;
  readonly ready: Promise<MessagePort>;
  port: MessagePort | null;
  connectTimer: ReturnType<typeof setTimeout> | undefined;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  busy: boolean;
  disposed: boolean;
  abortActive: ((answer: Failure) => void) | null;
}

interface PendingRequest {
  readonly request: unknown;
  readonly deadline: number | null;
  readonly resolve: (answer: unknown) => void;
  queueTimer: ReturnType<typeof setTimeout> | undefined;
}

const poolSize = configuredPoolSize();
const slots: RendererSlot[] = [];
const pending: PendingRequest[] = [];
let closed = false;

function disposeSlot(slot: RendererSlot, activeFailure?: Failure): void {
  if (slot.disposed) return;
  slot.disposed = true;
  clearTimeout(slot.connectTimer);
  slot.connectTimer = undefined;
  clearTimeout(slot.idleTimer);
  slot.idleTimer = undefined;
  const abort = slot.abortActive;
  slot.abortActive = null;
  if (abort !== null && activeFailure !== undefined) abort(activeFailure);
  slot.port?.close();
  slot.port = null;
  const index = slots.indexOf(slot);
  if (index >= 0) slots.splice(index, 1);
  if (typeof slot.frame.remove === 'function') slot.frame.remove();
}

function scheduleSlotIdleTrim(slot: RendererSlot): void {
  clearTimeout(slot.idleTimer);
  slot.idleTimer = undefined;
  if (slot.disposed || slots.length <= 1 || slots[0] === slot) return;
  slot.idleTimer = setTimeout(() => {
    slot.idleTimer = undefined;
    if (!slot.busy && !slot.disposed && slots.length > 1) disposeSlot(slot);
  }, slotIdleMs);
}

// The renderer's origin is opaque, so a window message to it cannot name its
// origin. Only the port travels that way; snapshots travel on the port.
function createSlot(): RendererSlot {
  const frame = document.createElement('iframe');
  const connected = Promise.withResolvers<MessagePort>();
  const slot: RendererSlot = {
    frame,
    ready: connected.promise,
    port: null,
    connectTimer: undefined,
    idleTimer: undefined,
    busy: false,
    disposed: false,
    abortActive: null,
  };
  // Each request waiting on the slot reports the rejection itself.
  void slot.ready.catch(() => undefined);

  function onFrameLoad(): void {
    if (slot.disposed) return;
    const target = frame.contentWindow;
    if (target === null) {
      connected.reject(new Error('The renderer frame has no window.'));
      return;
    }
    const channel = new MessageChannel();
    slot.connectTimer = setTimeout(() => {
      slot.connectTimer = undefined;
      channel.port1.close();
      connected.reject(new Error('The page image renderer did not start.'));
    }, connectMs);
    channel.port1.onmessage = () => {
      clearTimeout(slot.connectTimer);
      slot.connectTimer = undefined;
      if (slot.disposed) {
        channel.port1.close();
        return;
      }
      slot.port = channel.port1;
      connected.resolve(channel.port1);
    };
    try {
      target.postMessage(null, '*', [channel.port2]);
    } catch (cause) {
      clearTimeout(slot.connectTimer);
      slot.connectTimer = undefined;
      channel.port1.close();
      connected.reject(cause);
    }
  }

  function onFrameError(): void {
    clearTimeout(slot.connectTimer);
    slot.connectTimer = undefined;
    connected.reject(new Error('The renderer frame failed to load.'));
  }

  frame.addEventListener('load', onFrameLoad, { once: true });
  frame.addEventListener('error', onFrameError, { once: true });
  frame.src = 'renderer.html';
  document.body.append(frame);
  slots.push(slot);
  return slot;
}

type PortWaitResult =
  | { readonly kind: 'port'; readonly port: MessagePort }
  | { readonly kind: 'failed'; readonly answer: Failure };

async function waitForSlotPort(
  slot: RendererSlot,
  deadline: number | null,
): Promise<PortWaitResult> {
  const raced = Promise.withResolvers<PortWaitResult>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  const finish = (result: PortWaitResult): void => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    slot.abortActive = null;
    raced.resolve(result);
  };
  slot.abortActive = (answer) => {
    finish({ kind: 'failed', answer });
  };
  if (deadline !== null) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      finish({
        kind: 'failed',
        answer: failed('timeout', renderOverrunMessage),
      });
      return raced.promise;
    }
    timer = setTimeout(() => {
      finish({
        kind: 'failed',
        answer: failed('timeout', renderOverrunMessage),
      });
    }, remaining);
  }
  void slot.ready.then(
    (port) => {
      finish({ kind: 'port', port });
    },
    (cause: unknown) => {
      finish({ kind: 'failed', answer: failed('renderer', cause) });
    },
  );
  return raced.promise;
}

// Each request carries its own reply port, so an answer reaches only the
// request it answers. The renderer validates the request and the service
// worker validates the answer.
function askSlotPort(
  slot: RendererSlot,
  port: MessagePort,
  request: unknown,
  deadline: number | null,
): Promise<{ readonly answer: unknown; readonly recycle: boolean }> {
  const reply = new MessageChannel();
  const settled = Promise.withResolvers<{
    readonly answer: unknown;
    readonly recycle: boolean;
  }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;

  const finish = (answer: unknown, recycle: boolean): void => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    slot.abortActive = null;
    port.onmessageerror = null;
    reply.port1.onmessage = null;
    reply.port1.onmessageerror = null;
    reply.port1.close();
    settled.resolve({ answer, recycle });
  };

  slot.abortActive = (answer) => {
    finish(answer, true);
  };
  port.onmessageerror = () => {
    finish(
      failed('renderer', new Error('The renderer message port failed.')),
      true,
    );
  };
  reply.port1.onmessageerror = () => {
    finish(
      failed('renderer', new Error('The renderer reply port failed.')),
      true,
    );
  };
  reply.port1.onmessage = (event: MessageEvent<unknown>) => {
    finish(event.data, shouldRecycleAfterAnswer(event.data));
  };

  if (deadline !== null) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      finish(failed('timeout', renderOverrunMessage), true);
      return settled.promise;
    }
    timer = setTimeout(() => {
      finish(failed('timeout', renderOverrunMessage), true);
    }, remaining);
  }

  try {
    port.postMessage(request, [reply.port2]);
  } catch (cause) {
    finish(failed('renderer', cause), true);
  }
  return settled.promise;
}

async function runOnSlot(
  slot: RendererSlot,
  item: PendingRequest,
): Promise<void> {
  try {
    const ready = await waitForSlotPort(slot, item.deadline);
    if (ready.kind === 'failed') {
      disposeSlot(slot);
      item.resolve(ready.answer);
      return;
    }
    const { answer, recycle } = await askSlotPort(
      slot,
      ready.port,
      item.request,
      item.deadline,
    );
    if (recycle) disposeSlot(slot);
    item.resolve(answer);
  } finally {
    if (!slot.disposed) {
      slot.busy = false;
      if (pending.length === 0) scheduleSlotIdleTrim(slot);
    }
    drainQueue();
  }
}

function acquireSlot(): RendererSlot | null {
  for (const slot of slots) if (!slot.busy && !slot.disposed) return slot;
  if (slots.length < poolSize) return createSlot();
  return null;
}

function drainQueue(): void {
  while (!closed && pending.length > 0) {
    const slot = acquireSlot();
    if (slot === null) return;
    const next = pending.shift();
    if (next === undefined) return;
    clearTimeout(next.queueTimer);
    next.queueTimer = undefined;
    if (next.deadline !== null && next.deadline <= Date.now()) {
      next.resolve(failed('timeout', queueOverrunMessage));
      continue;
    }
    clearTimeout(slot.idleTimer);
    slot.idleTimer = undefined;
    slot.busy = true;
    void runOnSlot(slot, next);
  }
}

function enqueue(request: object): Promise<unknown> {
  if (closed) return Promise.resolve(failed('renderer', poolClosedMessage));
  const deadline = extractDeadline(request);
  if (deadline !== null && deadline <= Date.now())
    return Promise.resolve(failed('timeout', renderOverrunMessage));
  if (pending.length >= maxQueuedRequests)
    return Promise.resolve(
      failed('renderer', new Error('The page image renderer queue is full.')),
    );
  const answered = Promise.withResolvers<unknown>();
  const item: PendingRequest = {
    request,
    deadline,
    resolve: answered.resolve,
    queueTimer: undefined,
  };
  if (deadline !== null) {
    item.queueTimer = setTimeout(() => {
      const index = pending.indexOf(item);
      if (index < 0) return;
      pending.splice(index, 1);
      item.resolve(failed('timeout', queueOverrunMessage));
    }, deadline - Date.now());
  }
  pending.push(item);
  drainQueue();
  return answered.promise;
}

function closePool(): void {
  if (closed) return;
  closed = true;
  const closedFailure = failed('renderer', poolClosedMessage);
  for (const item of pending.splice(0)) {
    clearTimeout(item.queueTimer);
    item.queueTimer = undefined;
    item.resolve(closedFailure);
  }
  for (const slot of [...slots]) disposeSlot(slot, closedFailure);
}

// Pre-warm one renderer slot on startup; additional slots up to `poolSize`
// spawn lazily when concurrent captures arrive.
createSlot();
if (typeof addEventListener === 'function')
  addEventListener('pagehide', closePool, { once: true });

// Only the service worker's render requests are answered. Other extension
// messages belong to the service worker, such as the content scripts'
// snapshot-resource requests, and a content script's message names its tab.
chrome.runtime.onMessage.addListener(
  (value: unknown, sender, respond: (response: unknown) => void) => {
    if (
      sender.id !== chrome.runtime.id ||
      sender.tab !== undefined ||
      typeof value !== 'object' ||
      value === null ||
      !('target' in value) ||
      value.target !== 'page-snapshot'
    )
      return false;
    void enqueue(value)
      // The renderer could not be asked: no image was drawn.
      .catch((cause: unknown) => failed('renderer', cause))
      .then((answer) => {
        // Chrome refuses an answer over its message limit, which is that
        // image's failure.
        try {
          respond(answer);
        } catch (cause) {
          respond(failed('image', cause));
        }
      })
      .catch((cause: unknown) => {
        console.error(
          new Error('The page image answer could not be returned.', { cause }),
        );
      });
    return true;
  },
);
