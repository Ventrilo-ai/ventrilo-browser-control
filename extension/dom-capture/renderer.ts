import {
  renderRequestSchema,
  type RenderRequest,
  type RenderResponse,
  type SnapshotOverlay,
  type SnapshotRoot,
} from './messages.ts';
import { buildSnapshotSvg, paintedAnyPixel } from './raster.ts';

// Rasterizes document snapshots. This page is a manifest sandbox page that the
// offscreen document frames (`offscreen.ts`): Chrome gives it a process of its
// own, without extension APIs, so layout and painting of a page's markup cannot
// hold the extension's other pages, and closing the offscreen document ends a
// render that is still running.

// Embedded data: web fonts can finish loading in Blink's queued tasks after
// decode and redraw the image when they do. Yield one macrotask so queued font
// loads run before the first sample, confirm stability with one short check,
// and if a font redraws keep sampling until two consecutive checks match.
const FONT_WAIT_MS = 1500;
const FONT_SAMPLE_MS = 25;
const PNG_PREFIX = 'data:image/png;base64,';

class RenderDeadlineError extends Error {}

function remainingMs(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0)
    throw new RenderDeadlineError(
      'Snapshot rasterization exceeded its rendering deadline.',
    );
  return remaining;
}

// A canvas that is read back is drawn by this process. An accelerated canvas is
// drawn by the browser's GPU process, which keeps drawing after this page is
// closed and delays every later canvas until it finishes.
function context2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (context === null) throw new Error('Canvas 2D is unavailable.');
  return context;
}

function decodeFailure(svg: string, cause: unknown): string {
  const error = new DOMParser()
    .parseFromString(svg, 'image/svg+xml')
    .querySelector('parsererror');
  if (error !== null) return `xml: ${error.textContent.slice(0, 160)}`;
  return `decode: ${String(cause).slice(0, 120)}`;
}

async function decode(
  image: HTMLImageElement,
  svg: string,
  deadline: number,
): Promise<void> {
  const decoded = image.decode().catch((cause: unknown) => {
    const message = 'The snapshot SVG did not decode.';
    try {
      console.warn(message, decodeFailure(svg, cause));
    } catch (diagnosticError) {
      console.warn(message, cause, diagnosticError);
    }
    throw new Error(message);
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      decoded,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(
            new RenderDeadlineError(
              'Snapshot SVG decoding exceeded its deadline.',
            ),
          );
        }, remainingMs(deadline));
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function sampleHash(
  context: CanvasRenderingContext2D,
  image: HTMLImageElement,
): number {
  const { width, height } = context.canvas;
  context.clearRect(0, 0, width, height);
  context.drawImage(image, 0, 0, width, height);
  const pixels = new Uint32Array(
    context.getImageData(0, 0, width, height).data.buffer,
  );
  let hash = 0;
  for (const pixel of pixels) hash = (Math.imul(hash, 31) + pixel) | 0;
  return hash;
}

async function waitForFonts(
  image: HTMLImageElement,
  root: SnapshotRoot,
  deadline: number,
): Promise<void> {
  if (deadline - Date.now() <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (deadline - Date.now() <= 0) return;
  const probe = document.createElement('canvas');
  probe.width = 320;
  probe.height = Math.max(
    1,
    Math.round((320 * root.innerHeight) / root.innerWidth),
  );
  const context = context2d(probe);
  const start = performance.now();
  let last = sampleHash(context, image);
  let needed = 1;
  let stable = 0;
  while (performance.now() - start < FONT_WAIT_MS) {
    const wait = Math.min(FONT_SAMPLE_MS, deadline - Date.now());
    if (wait <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, wait));
    const hash = sampleHash(context, image);
    if (hash !== last) {
      last = hash;
      needed = 2;
      stable = 0;
      continue;
    }
    stable += 1;
    if (stable >= needed) return;
  }
}

// Chrome draws a file input's label after its button, vertically centered,
// cut in the middle where it does not fit, so the end of the name (its
// extension) stays visible.
function paintFileLabel(
  context: CanvasRenderingContext2D,
  label: Extract<SnapshotOverlay, { type: 'file-label' }>,
): void {
  const { rect } = label;
  context.font = label.font;
  context.fillStyle = label.color;
  context.direction = label.direction;
  context.textAlign = label.direction === 'rtl' ? 'right' : 'left';
  context.textBaseline = 'middle';
  const text =
    context.measureText(label.text).width <= rect.width
      ? label.text
      : ellipsizeMiddle(context, label.text, rect.width);
  context.fillText(
    text,
    label.direction === 'rtl' ? rect.x + rect.width : rect.x,
    rect.y + rect.height / 2,
  );
}

/** The most characters from both ends of the text that fit around "…". */
function ellipsizeMiddle(
  context: CanvasRenderingContext2D,
  text: string,
  available: number,
): string {
  const characters = Array.from(text);
  const kept = (count: number): string =>
    characters.slice(0, Math.ceil(count / 2)).join('') +
    '…' +
    characters.slice(characters.length - Math.floor(count / 2)).join('');
  let low = 0,
    high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (context.measureText(kept(middle)).width <= available) low = middle;
    else high = middle - 1;
  }
  return low === 0 && context.measureText('…').width > available
    ? ''
    : kept(low);
}

function ellipsize(
  context: CanvasRenderingContext2D,
  text: string,
  available: number,
): string {
  if (context.measureText('…').width > available) return '';
  const characters = Array.from(text);
  let low = 0,
    high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (
      context.measureText(characters.slice(0, middle).join('') + '…').width <=
      available
    )
      low = middle;
    else high = middle - 1;
  }
  return characters.slice(0, low).join('') + '…';
}

function paintLabel(
  context: CanvasRenderingContext2D,
  overlay: Extract<SnapshotOverlay, { type: 'unavailable' }>,
): void {
  const { rect, clip } = overlay;
  context.beginPath();
  context.rect(rect.x, rect.y, rect.width, rect.height);
  context.clip();
  context.fillStyle = '#fff3cd';
  context.fillRect(rect.x, rect.y, rect.width, rect.height);
  context.strokeStyle = '#946200';
  context.setLineDash([4, 3]);
  context.strokeRect(rect.x, rect.y, rect.width, rect.height);
  context.fillStyle = '#664d03';
  context.font = '12px system-ui';
  context.textBaseline = 'middle';
  const left = Math.max(rect.x, clip.x);
  const top = Math.max(rect.y, clip.y);
  const width = Math.min(rect.x + rect.width, clip.x + clip.width) - left;
  const height = Math.min(rect.y + rect.height, clip.y + clip.height) - top;
  context.fillText(
    ellipsize(
      context,
      `Unavailable: ${overlay.reason}`,
      Math.max(0, width - 8),
    ),
    left + 4,
    top + height / 2,
  );
}

function paintOverlay(
  context: CanvasRenderingContext2D,
  overlay: SnapshotOverlay,
): void {
  const { rect, clip } = overlay;
  context.save();
  context.beginPath();
  context.rect(clip.x, clip.y, clip.width, clip.height);
  context.clip();
  switch (overlay.type) {
    case 'unavailable':
      paintLabel(context, overlay);
      break;
    case 'caret':
      context.fillStyle = '#00a6c8';
      context.fillRect(rect.x, rect.y, rect.width, rect.height);
      break;
    case 'file-label':
      paintFileLabel(context, overlay);
      break;
  }
  context.restore();
}

async function render(
  request: RenderRequest,
): Promise<Extract<RenderResponse, { ok: true }>> {
  const { deadline } = request;
  const { root } = request.snapshot;
  const svg = buildSnapshotSvg(request);
  remainingMs(deadline);
  const image = new Image();
  // A data: URL, not a blob: URL: Chrome taints the canvas for a foreignObject
  // image from a blob: URL, which makes its pixels unreadable.
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await decode(image, svg, deadline);
  if (/@font-face/iu.test(svg)) await waitForFonts(image, root, deadline);
  remainingMs(deadline);
  const canvas = document.createElement('canvas');
  canvas.width = request.width;
  canvas.height = request.height;
  const context = context2d(canvas);
  // The snapshot alone on a transparent canvas: whether it drew anything is
  // read before the canvas color and overlays go under and over it.
  context.drawImage(image, 0, 0);
  const drew = paintedAnyPixel(
    context.getImageData(0, 0, canvas.width, canvas.height).data,
  );
  context.globalCompositeOperation = 'destination-over';
  context.fillStyle = root.canvasColor;
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.globalCompositeOperation = 'source-over';
  for (const overlay of request.overlays) paintOverlay(context, overlay);
  const dataUrl = canvas.toDataURL('image/png');
  if (!dataUrl.startsWith(PNG_PREFIX))
    throw new Error('Canvas did not produce a PNG.');
  remainingMs(deadline);
  return { ok: true, png: dataUrl.slice(PNG_PREFIX.length), drew };
}

async function answer(value: unknown): Promise<RenderResponse> {
  try {
    return await render(renderRequestSchema.parse(value));
  } catch (cause) {
    return {
      ok: false,
      scope: cause instanceof RenderDeadlineError ? 'timeout' : 'image',
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

// The offscreen document hands over one port when this page has loaded, and
// this page acknowledges it. Requests arrive only on that port, each with the
// port its answer goes to. This page's origin is opaque, so the sender is
// checked by window and by the extension origin this page was loaded from.
const extensionOrigin = new URL(location.href).origin;
let connected = false;
window.addEventListener('message', (event) => {
  const port = event.ports[0];
  if (
    connected ||
    port === undefined ||
    event.source !== window.parent ||
    event.origin !== extensionOrigin
  )
    return;
  connected = true;
  port.onmessage = (request: MessageEvent<unknown>) => {
    const reply = request.ports[0];
    if (reply === undefined) return;
    void answer(request.data).then((response) => {
      reply.postMessage(response);
    });
  };
  port.postMessage(null);
});
