// Fidelity-eval service worker. It replaces the product worker in a separate
// eval extension build and exposes only Capture's ordinary image observation,
// so the measured pixels come from the same see_page path the MCP tool uses,
// and the click path's target resolution, without input, for the action
// accuracy measurement.
import {
  initializeSnapshotResources,
  observeTopSnapshots,
  resolveViewPoint,
  seePage,
} from '../../../extension/dom-capture/index.ts';
import type {
  FidelityCapture,
  Point,
  ResolvedViewPoint,
  SnapshotRequest,
} from '../contract.ts';

let last: SnapshotRequest | null = null;

async function onlyPageTab(): Promise<number> {
  const tabs = (await chrome.tabs.query({})).filter(
    (tab) => tab.url?.startsWith('http') === true,
  );
  const tab = tabs[0];
  if (tabs.length !== 1 || tab?.id === undefined)
    throw new Error(
      `The eval browser must hold exactly one HTTP(S) tab; found ${String(tabs.length)}.`,
    );
  return tab.id;
}

async function see(): Promise<FidelityCapture> {
  const started = performance.now();
  last = null;
  const page = await seePage({ tab: await onlyPageTab() });
  if (page.mode !== 'image')
    throw new Error('Capture returned a text observation.');
  return {
    png: page.png,
    view: page.view,
    settling: page.settling,
    captureMs: performance.now() - started,
    documents: page.timings?.documents ?? null,
    measureMs: page.timings?.measureMs ?? null,
    renderMs: page.timings?.renderMs ?? null,
  };
}

async function resolve(
  view: string,
  points: readonly Point[],
): Promise<ResolvedViewPoint[]> {
  const rows: ResolvedViewPoint[] = [];
  for (const point of points)
    rows.push(await resolveViewPoint({ view, x: point.x, y: point.y }));
  return rows;
}

void initializeSnapshotResources();
observeTopSnapshots((request) => {
  last = request;
});
globalThis.ventriloFidelity = { see, lastSnapshot: () => last, resolve };
