// Which action to draw on a tape step: the one taken on the view that step's
// screenshot supplied. Its points are pictured coordinates of that image.
import type { HistoryEntry, MonitorChat } from '../../src/monitor/index.ts';

export interface TapeAction {
  /** History entry ID for recorded actions; omitted for live in-flight work. */
  readonly entryId?: string | undefined;
  readonly operation: string;
  readonly status: HistoryEntry['status'];
  readonly points: readonly { readonly x: number; readonly y: number }[];
  /** First point index whose input failed or did not complete, when known. */
  readonly failedFrom?: number | undefined;
}

/**
 * The request that acted on `shown`'s view, or null when the screenshot
 * supplied no view or no loaded step acted on it. A request known to have
 * attempted no input carries no action, so one refused before dispatch, or
 * rejected for reusing a consumed view, is never drawn. Several attempts can
 * still name one view when an outcome is uncertain. At most one can complete,
 * because a completed action consumes the view, so that one is drawn;
 * otherwise the latest attempt is. Steps are matched by view identity,
 * never by order, so another tab's steps in between cannot be mistaken for it.
 */
export function actionOn(
  frames: readonly HistoryEntry[],
  shown: HistoryEntry,
): TapeAction | null {
  if (shown.view === null) return null;
  const acted = frames.filter((frame) => frame.action?.view === shown.view);
  const next =
    acted.find((frame) => frame.status === 'completed') ?? acted.at(-1);
  if (next?.action == null) return null;
  return {
    entryId: next.id,
    operation: next.operation,
    status: next.status,
    points: next.action.points,
    ...(next.action.failedFrom === undefined
      ? {}
      : { failedFrom: next.action.failedFrom }),
  };
}

/**
 * The chat's current request when it acts on `shown`'s view. It is known from
 * the moment the request starts, before any step records it, so the newest
 * screenshot can show the action in flight.
 */
export function actionInFlight(
  activity: MonitorChat['activity'],
  shown: HistoryEntry,
): TapeAction | null {
  if (shown.view === null || activity?.action?.view !== shown.view) return null;
  return {
    operation: activity.operation,
    status: activity.state,
    points: activity.action.points,
    ...(activity.action.failedFrom === undefined
      ? {}
      : { failedFrom: activity.action.failedFrom }),
  };
}

/** Points that lie inside the image; a point outside it is not drawn. */
export function drawablePoints(
  action: TapeAction,
  width: number,
  height: number,
): TapeAction['points'] {
  return action.points.filter((point) => point.x < width && point.y < height);
}

/**
 * In-bounds points whose input was confirmed sent (or targeted while live in
 * flight). For failed or uncertain (`unknown`) actions, keeps only the prefix
 * strictly before `failedFrom` (0 when absent) so replay never animates
 * pressing targets whose input was not confirmed sent.
 */
export function reachedPoints(
  action: TapeAction,
  width: number,
  height: number,
): TapeAction['points'] {
  const points =
    action.status === 'failed' || action.status === 'unknown'
      ? action.points.slice(0, Math.max(0, action.failedFrom ?? 0))
      : action.points;
  return points.filter((point) => point.x < width && point.y < height);
}

/**
 * In-bounds points whose input failed or did not complete. Returns empty while
 * running, after completion, or when `failedFrom >= points.length` (every
 * pictured input was sent). Slices from `failedFrom` (default 0) before bounds
 * filtering so succeeded points before `failedFrom` are never ringed.
 */
export function failingPoints(
  action: TapeAction,
  width: number,
  height: number,
): TapeAction['points'] {
  if (
    action.status === 'completed' ||
    action.status === 'running' ||
    action.points.length === 0
  )
    return [];
  const start = Math.max(0, action.failedFrom ?? 0);
  return action.points
    .slice(start)
    .filter((point) => point.x < width && point.y < height);
}
