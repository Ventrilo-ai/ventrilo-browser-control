import type { RenderResponse } from './messages.ts';

// The offscreen document draws nothing itself. It frames the renderer
// (`renderer.ts`), which Chrome runs in another process, and passes each render
// request to it and the answer back. The service worker bounds the wait and
// closes this document, and the renderer with it, when a render overruns.
const frame = document.createElement('iframe');
// A loaded renderer acknowledges the port at once. A frame that loaded
// something else, or nothing, never does.
const connectMs = 2_000;
// The renderer's origin is opaque, so a window message to it cannot name its
// origin. Only the port travels that way; snapshots travel on the port.
const renderer = new Promise<MessagePort>((resolve, reject) => {
  frame.addEventListener(
    'load',
    () => {
      const target = frame.contentWindow;
      if (target === null) {
        reject(new Error('The renderer frame has no window.'));
        return;
      }
      const channel = new MessageChannel();
      const unanswered = setTimeout(() => {
        reject(new Error('The page image renderer did not start.'));
      }, connectMs);
      channel.port1.onmessage = () => {
        clearTimeout(unanswered);
        resolve(channel.port1);
      };
      target.postMessage(null, '*', [channel.port2]);
    },
    { once: true },
  );
});
// Each request waiting on the renderer reports the rejection itself.
void renderer.catch(() => undefined);
frame.src = 'renderer.html';
document.body.append(frame);

// Each request carries its own reply port, so an answer reaches only the
// request it answers. The renderer validates the request and the service
// worker validates the answer.
async function relay(request: unknown): Promise<unknown> {
  const port = await renderer;
  const reply = new MessageChannel();
  const answered = Promise.withResolvers<unknown>();
  reply.port1.onmessage = (event: MessageEvent<unknown>) => {
    answered.resolve(event.data);
    reply.port1.close();
  };
  port.postMessage(request, [reply.port2]);
  return answered.promise;
}

type Failure = Extract<RenderResponse, { ok: false }>;

function failed(scope: Failure['scope'], cause: unknown): Failure {
  return {
    ok: false,
    scope,
    error: cause instanceof Error ? cause.message : String(cause),
  };
}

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
    void relay(value)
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
