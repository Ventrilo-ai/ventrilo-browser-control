// Eval-only page: loads the exact SVG markup Capture's renderer draws as a
// document and hit-tests it, to learn which captured element the image shows
// at a point. The product never loads snapshot markup as a document.
import {
  renderRequestSchema,
  snapshotNames,
} from '../../../extension/dom-capture/messages.ts';
import { buildSnapshotSvg } from '../../../extension/dom-capture/raster.ts';
import type {
  HitRelation,
  HitRow,
  Point,
  SnapshotRequest,
} from '../contract.ts';

function describe(element: Element | null): string {
  if (element === null) return 'none';
  const id = element.id === '' ? '' : `#${element.id}`;
  const classes = (element.getAttribute('class') ?? '')
    .trim()
    .split(/\s+/u)
    .filter((name) => name !== '')
    .slice(0, 2)
    .map((name) => `.${name}`)
    .join('');
  return `${element.localName}${id}${classes}`.slice(0, 60);
}

function owner(element: Element | null, node: string): Element | null {
  return element?.closest(`[${node}]`) ?? null;
}

function relation(
  document: Document,
  shown: Element,
  target: number,
  node: string,
): HitRelation {
  const id = Number(shown.getAttribute(node));
  if (id === target) return 'exact';
  const element = document.querySelector(`[${node}="${String(target)}"]`);
  if (element === null) return 'mismatch';
  if (element.contains(shown)) return 'target-contains-shown';
  if (shown.contains(element)) return 'shown-contains-target';
  return 'mismatch';
}

// `node` is the attribute holding each captured element's ID in this snapshot.
async function load(
  value: SnapshotRequest,
): Promise<{ frame: HTMLIFrameElement; url: string; node: string }> {
  const request = renderRequestSchema.omit({ target: true }).parse(value);
  const url = URL.createObjectURL(
    new Blob([buildSnapshotSvg(request)], { type: 'image/svg+xml' }),
  );
  const frame = document.createElement('iframe');
  frame.style.cssText = `position:fixed;left:0;top:0;border:0;width:${String(request.width)}px;height:${String(request.height)}px`;
  const loaded = new Promise<void>((resolve) => {
    frame.addEventListener('load', () => {
      resolve();
    });
  });
  frame.src = url;
  document.body.append(frame);
  await loaded;
  // Web fonts settle as they do before the renderer samples the image.
  await frame.contentDocument?.fonts.ready;
  await new Promise<void>((resolve) => setTimeout(resolve, 200));
  return { frame, url, node: snapshotNames(request.snapshot.token).node };
}

async function hitTest(
  request: SnapshotRequest,
  points: readonly Point[],
  targets: readonly (number | null)[],
): Promise<HitRow[]> {
  const { frame, url, node } = await load(request);
  try {
    const document = frame.contentDocument;
    if (document === null) throw new Error('The hit-test document is missing.');
    return points.map((point, index) => {
      const shown = owner(document.elementFromPoint(point.x, point.y), node);
      const target = targets[index] ?? null;
      const related =
        shown === null || target === null
          ? null
          : relation(document, shown, target, node);
      return {
        shown: shown === null ? null : Number(shown.getAttribute(node)),
        relation: related,
        detail:
          related === 'mismatch' && target !== null
            ? `shown ${describe(shown)} / target ${describe(document.querySelector(`[${node}="${String(target)}"]`))}`
            : null,
      };
    });
  } finally {
    frame.remove();
    URL.revokeObjectURL(url);
  }
}

globalThis.ventriloHit = { hitTest };
