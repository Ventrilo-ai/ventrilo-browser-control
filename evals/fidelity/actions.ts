// Action accuracy: for a grid of points on a captured view, compares the
// element Capture's click path would act on (resolved and validated as for a
// click, without input) with the element the image shows there (a hit test of
// the same SVG markup the renderer drew). Then it scrolls the live page and
// asks again with the same view, which the click path must refuse or still
// resolve to the same element.
import type { Page, Worker } from 'playwright';

import type {
  HitRow,
  Point,
  ResolvedViewPoint,
  SnapshotRequest,
} from './contract.ts';

const columns = 12;
const rows = 8;
const changeScrollPx = 300;

export interface ActionTally {
  readonly points: number;
  // The click path resolved a target where the image shows a captured element.
  readonly exact: number;
  readonly targetContainsShown: number;
  readonly shownContainsTarget: number;
  readonly mismatch: number;
  // The click path resolved a target where the image shows no captured element
  // (page background).
  readonly targetWithoutShown: number;
  readonly refusedUnavailable: number;
  readonly refusedOther: number;
  // Refused points where the image shows a captured element: a click the
  // model could reasonably aim there would be refused.
  readonly refusedOnShown: number;
  readonly refusalReasons: Readonly<Record<string, number>>;
  // Up to five mismatches, as hit-page descriptions.
  readonly mismatchExamples: readonly string[];
  // Every mismatched point, so the runner can tell whether the image differs
  // from the live screenshot there.
  readonly mismatchPoints: readonly Point[];
  // Set by the runner: mismatches where the image differs from the live
  // screenshot within 4px (the rest are hit-test differences at identical
  // pixels, such as a point between two lines of text).
  readonly mismatchImageDiffers?: number;
  // After the live page scrolled, for points that resolved before.
  readonly afterChange: {
    readonly checked: number;
    readonly refused: number;
    readonly sameTarget: number;
    readonly differentTarget: number;
  } | null;
}

export function grid(width: number, height: number): Point[] {
  const points: Point[] = [];
  for (let row = 0; row < rows; row++)
    for (let column = 0; column < columns; column++)
      points.push({
        x: Math.floor(((column + 0.5) * width) / columns),
        y: Math.floor(((row + 0.5) * height) / rows),
      });
  return points;
}

async function resolvePoints(
  worker: Worker,
  view: string,
  points: readonly Point[],
): Promise<ResolvedViewPoint[]> {
  return worker.evaluate(
    async ([id, list]) => {
      const api = globalThis.ventriloFidelity;
      if (api === undefined) throw new Error('Fidelity eval API is missing.');
      return api.resolve(id, list);
    },
    [view, points] as const,
  );
}

function reasonKey(reason: string): string {
  return reason.replace(/\d+/gu, 'N').slice(0, 100);
}

export async function measureActions(
  page: Page,
  worker: Worker,
  hit: Page,
  view: string,
): Promise<ActionTally> {
  const request = await worker.evaluate(
    () => globalThis.ventriloFidelity?.lastSnapshot() ?? null,
  );
  if (request === null)
    throw new Error('The capture passed no snapshot to the eval observer.');
  const points = grid(request.width, request.height);
  const resolved = await resolvePoints(worker, view, points);
  const targets = resolved.map((row) =>
    row.status === 'target' ? row.elementId : null,
  );
  const shown: HitRow[] = await hit.evaluate(
    async ([snapshot, list, ids]: readonly [
      SnapshotRequest,
      readonly Point[],
      readonly (number | null)[],
    ]) => {
      const api = globalThis.ventriloHit;
      if (api === undefined) throw new Error('Hit-test page API is missing.');
      return api.hitTest(snapshot, list, ids);
    },
    [request, points, targets] as const,
  );
  const tally = {
    exact: 0,
    targetContainsShown: 0,
    shownContainsTarget: 0,
    mismatch: 0,
    targetWithoutShown: 0,
    refusedUnavailable: 0,
    refusedOther: 0,
    refusedOnShown: 0,
  };
  const reasons: Record<string, number> = {};
  const examples: string[] = [];
  const mismatched: Point[] = [];
  for (const [index, row] of resolved.entries()) {
    if (row.status === 'refused') {
      if (row.code === 'unavailable-region') tally.refusedUnavailable++;
      else tally.refusedOther++;
      if (shown[index]?.shown != null) tally.refusedOnShown++;
      const key = reasonKey(row.reason);
      reasons[key] = (reasons[key] ?? 0) + 1;
      continue;
    }
    const relation = shown[index]?.relation ?? null;
    if (relation === null) tally.targetWithoutShown++;
    else if (relation === 'exact') tally.exact++;
    else if (relation === 'target-contains-shown') tally.targetContainsShown++;
    else if (relation === 'shown-contains-target') tally.shownContainsTarget++;
    else {
      tally.mismatch++;
      const point = points[index];
      if (point !== undefined) mismatched.push(point);
      const detail = shown[index]?.detail ?? null;
      if (detail !== null && examples.length < 5)
        examples.push(
          `(${String(points[index]?.x)},${String(points[index]?.y)}) ${detail}`,
        );
    }
  }
  const before = await page.evaluate(() => scrollY);
  await page.evaluate((delta) => {
    window.scrollBy({ top: delta, left: 0, behavior: 'instant' });
  }, changeScrollPx);
  await page.waitForTimeout(500);
  let afterChange: ActionTally['afterChange'] = null;
  if ((await page.evaluate(() => scrollY)) !== before) {
    const checked = points.filter((_, index) => targets[index] !== null);
    const again = await resolvePoints(worker, view, checked);
    const previous = targets.filter((target) => target !== null);
    let refused = 0;
    let sameTarget = 0;
    for (const [index, row] of again.entries()) {
      if (row.status === 'refused') refused++;
      else if (row.elementId === previous[index]) sameTarget++;
    }
    afterChange = {
      checked: checked.length,
      refused,
      sameTarget,
      differentTarget: checked.length - refused - sameTarget,
    };
  }
  await page.evaluate((top) => {
    window.scrollTo({ top, left: 0, behavior: 'instant' });
  }, before);
  await page.waitForTimeout(300);
  return {
    points: points.length,
    ...tally,
    refusalReasons: reasons,
    mismatchExamples: examples,
    mismatchPoints: mismatched,
    afterChange,
  };
}
