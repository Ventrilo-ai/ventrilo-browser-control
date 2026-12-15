// The Ventrilo pointer: a stemless arrowhead with the logo badge at its lower
// right. The artwork, colours and motion define the Ventrilo on-page action
// pointer, which the Monitor's tape also draws.
// It is drawn in SVG user units with its hotspot, the arrow tip, at the origin.

export interface Point {
  readonly x: number;
  readonly y: number;
}

// The arrow's 24-unit path is drawn 20 units wide with its tip at the origin.
const arrowScale = 20 / 24;
const arrowTip = 4 * arrowScale;
const logoSize = 10.3;
const badge = { x: 19, y: 21, radius: 10 };
export const pointerArt = {
  badge,
  arrowPath: 'M4 4 L20 10.6 L12.6 12.6 L10.6 20 Z',
  arrowTransform: `translate(${String(-arrowTip)} ${String(-arrowTip)}) scale(${String(arrowScale)})`,
  logoPath:
    'M 11.739 8.725 L 11.739 23.245 L 3 14.504 L 3 -0.015 L 11.739 8.725 Z M 29.221 8.725 L 20.48 -0.015 L 20.48 14.504 L 11.739 23.245 L 20.48 31.985 L 29.221 23.245 L 29.221 8.725 Z',
  logoTransform: `translate(${String(badge.x - logoSize / 2)} ${String(badge.y - logoSize / 2)}) scale(${String(logoSize / 32)})`,
} as const;

/** One stop of the pointer: it arrives, then presses until it leaves. */
export interface Visit {
  readonly at: Point;
  readonly arriveMs: number;
  readonly leaveMs: number;
}

const appearMs = 220;
const pressMs = 240;
const loopPressMs = 300;
const loopDwellMs = 240;
const singlePulseMs = 1400;
const travelEasing = 'cubic-bezier(0.45, 0, 0.2, 1)';

function travelMs(from: Point, to: Point, scale: number): number {
  return Math.min(
    Math.max(
      100 + (Math.hypot(to.x - from.x, to.y - from.y) / scale) * 0.15,
      120,
    ),
    250,
  );
}

/** The CSS transform that puts the pointer's hotspot at `point`. */
export function placePointer(point: Point, scale: number): string {
  return `translate(${String(point.x)}px, ${String(point.y)}px) scale(${String(scale)})`;
}

/**
 * When the pointer reaches and leaves each point, in order. It glides from
 * `from`, or appears in place at the first point, and presses at every stop.
 * Distances are divided by `scale` so timing follows the drawn pointer's size.
 * A sequence longer than `budgetMs` is sped up evenly to fit it, so no point
 * is dropped.
 */
function pointerVisits(
  from: Point | null,
  points: readonly Point[],
  scale: number,
  budgetMs: number,
): { readonly visits: readonly Visit[]; readonly totalMs: number } {
  const visits: Visit[] = [];
  let at = from;
  let clock = 0;
  for (const point of points) {
    const travel = at === null ? appearMs : travelMs(at, point, scale);
    visits.push({
      at: point,
      arriveMs: clock + travel,
      leaveMs: clock + travel + pressMs,
    });
    clock += travel + pressMs;
    at = point;
  }
  const speed = clock > budgetMs ? budgetMs / clock : 1;
  return {
    visits: visits.map((visit) => ({
      at: visit.at,
      arriveMs: visit.arriveMs * speed,
      leaveMs: visit.leaveMs * speed,
    })),
    totalMs: clock * speed,
  };
}

function pushVisitKeyframes(
  visits: readonly Visit[],
  totalMs: number,
  scale: number,
  travel: Keyframe[],
  press: Keyframe[],
): void {
  for (const visit of visits) {
    const arrive = visit.arriveMs / totalMs;
    const leave = visit.leaveMs / totalMs;
    const transform = placePointer(visit.at, scale);
    travel.push(
      { offset: arrive, transform, opacity: 1, easing: 'linear' },
      { offset: leave, transform, opacity: 1, easing: travelEasing },
    );
    press.push(
      { offset: arrive, transform: 'scale(1)', easing: 'ease-out' },
      { offset: arrive + (leave - arrive) * 0.35, transform: 'scale(0.82)' },
      { offset: leave, transform: 'scale(1)' },
    );
  }
}

/**
 * Keyframes for one visit of `path`: `travel` moves the pointer, `press`
 * pulses its body at each stop. Both run for `totalMs`.
 */
export function pointerMotion(
  from: Point | null,
  path: readonly [Point, ...Point[]],
  scale: number,
  budgetMs: number,
): {
  readonly travel: Keyframe[];
  readonly press: Keyframe[];
  readonly visits: readonly Visit[];
  readonly totalMs: number;
} {
  const { visits, totalMs } = pointerVisits(from, path, scale, budgetMs);
  const travel: Keyframe[] = [
    {
      offset: 0,
      transform: placePointer(
        from ?? path[0],
        from === null ? scale * 0.6 : scale,
      ),
      opacity: from === null ? 0 : 1,
      easing: travelEasing,
    },
  ];
  const press: Keyframe[] = [{ offset: 0, transform: 'scale(1)' }];
  pushVisitKeyframes(visits, totalMs, scale, travel, press);
  return { travel, press, visits, totalMs };
}

/**
 * Continuous loop keyframes while an action is still in flight, so the pointer
 * keeps gently pulsing or cycling across target points instead of freezing
 * dead while waiting for capture.
 */
export function pointerLoopMotion(
  path: readonly [Point, ...Point[]],
  scale: number,
  budgetMs: number,
): {
  readonly travel: Keyframe[];
  readonly press: Keyframe[];
  readonly visits: readonly Visit[];
  readonly totalMs: number;
} {
  const first = path[0];
  if (path.length === 1) {
    const transform = placePointer(first, scale);
    return {
      travel: [
        { offset: 0, transform, opacity: 1 },
        { offset: 1, transform, opacity: 1 },
      ],
      press: [
        { offset: 0, transform: 'scale(1)', easing: 'ease-in-out' },
        { offset: 0.35, transform: 'scale(0.88)', easing: 'ease-in-out' },
        { offset: 0.7, transform: 'scale(1)' },
        { offset: 1, transform: 'scale(1)' },
      ],
      visits: [{ at: first, arriveMs: 0, leaveMs: singlePulseMs * 0.7 }],
      totalMs: singlePulseMs,
    };
  }
  const rawVisits: Visit[] = [{ at: first, arriveMs: 0, leaveMs: loopPressMs }];
  let clock = loopPressMs;
  let previous = first;
  for (let i = 1; i < path.length; i++) {
    const point = path[i];
    if (point === undefined) continue;
    const travel = travelMs(previous, point, scale);
    rawVisits.push({
      at: point,
      arriveMs: clock + travel,
      leaveMs: clock + travel + loopPressMs,
    });
    clock += travel + loopPressMs;
    previous = point;
  }
  const dwellEnd = clock + loopDwellMs;
  const rawTotal = dwellEnd + travelMs(previous, first, scale);
  const speed = rawTotal > budgetMs ? budgetMs / rawTotal : 1;
  const totalMs = rawTotal * speed;
  const visits: Visit[] = rawVisits.map((visit) => ({
    at: visit.at,
    arriveMs: visit.arriveMs * speed,
    leaveMs: visit.leaveMs * speed,
  }));
  const firstTransform = placePointer(first, scale);
  const travel: Keyframe[] = [];
  const press: Keyframe[] = [];
  pushVisitKeyframes(visits, totalMs, scale, travel, press);
  const lastTransform = placePointer(previous, scale);
  travel.push(
    {
      offset: (dwellEnd * speed) / totalMs,
      transform: lastTransform,
      opacity: 1,
      easing: travelEasing,
    },
    { offset: 1, transform: firstTransform, opacity: 1 },
  );
  press.push({ offset: 1, transform: 'scale(1)' });
  return { travel, press, visits, totalMs };
}

/**
 * Opacity and transform keyframes for one multi-field focus ring, synced to
 * the pointer's visit timing.
 */
export function fieldRingKeyframes(
  visit: Visit,
  totalMs: number,
  loop: boolean,
): Keyframe[] {
  const arrive = Math.min(1, Math.max(0, visit.arriveMs / totalMs));
  const leave = Math.min(1, Math.max(arrive, visit.leaveMs / totalMs));
  const peak = arrive + (leave - arrive) * 0.35;
  const resting = loop
    ? { opacity: 0.22, transform: 'scale(0.88)' }
    : { opacity: 0.18, transform: 'scale(0.86)' };
  const frames: Keyframe[] = [{ offset: 0, ...resting }];
  if (arrive > 0)
    frames.push({ offset: arrive, ...resting, easing: 'ease-out' });
  if (peak > arrive)
    frames.push({
      offset: peak,
      opacity: 0.95,
      transform: 'scale(1.14)',
      easing: 'ease-in-out',
    });
  if (loop) {
    if (leave < 1) {
      frames.push({
        offset: leave,
        opacity: 0.6,
        transform: 'scale(1)',
        easing: 'ease-out',
      });
      const settle = Math.min(1, leave + Math.min(0.12, (1 - leave) * 0.5));
      if (settle < 1) frames.push({ offset: settle, ...resting });
    }
    frames.push({ offset: 1, ...resting });
    return frames;
  }
  frames.push({ offset: leave, opacity: 0.6, transform: 'scale(1)' });
  if (leave < 1)
    frames.push({ offset: 1, opacity: 0.6, transform: 'scale(1)' });
  return frames;
}
