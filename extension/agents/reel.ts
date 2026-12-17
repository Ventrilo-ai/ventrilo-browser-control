// The tape's loaded steps: one chat's screenshot history, oldest to newest.
import type { HistoryEntry, HistoryPage } from '../../src/monitor/index.ts';

/** Loaded steps are bounded; older ones stay explicitly unloaded. */
export const maxFrames = 600;
/** How many steps one history page holds. */
const newestPage = 60;

export interface Reel {
  readonly frames: readonly HistoryEntry[];
  readonly before: string | null;
  readonly loading: boolean;
  readonly error: string | null;
}

function same(a: HistoryEntry, b: HistoryEntry): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * True when the newest page should be read again: the reel lacks the chat's
 * latest step, holds an older record of it, or holds a recent step whose
 * request had not ended. A step's status and supplied view are recorded when its request
 * ends, which can be after its screenshot was first listed.
 */
export function needsRefresh(
  frames: readonly HistoryEntry[],
  latest: HistoryEntry | null,
): boolean {
  // Only the newest page is re-read, so only steps it can hold are checked.
  if (frames.slice(-newestPage).some((frame) => frame.status === 'running'))
    return true;
  if (latest === null) return false;
  const held = frames.find((frame) => frame.id === latest.id);
  // Chat summaries omit the optional HTTP status returned by history.
  return (
    held === undefined || !same({ ...held, response_status: undefined }, latest)
  );
}

/**
 * Brings the reel up to date with the newest page: known steps take the page's
 * record and newer ones are appended. Returns the same reel when nothing
 * changed, and null when the page does not overlap it, which needs a reload.
 */
export function mergeNewest(reel: Reel, page: HistoryPage): Reel | null {
  const fresh = new Map(page.entries.map((entry) => [entry.id, entry]));
  const known = new Set(reel.frames.map((frame) => frame.id));
  if (reel.frames.length > 0 && !page.entries.some(({ id }) => known.has(id)))
    return null;
  const frames = reel.frames.map((frame) => {
    const entry = fresh.get(frame.id);
    return entry === undefined || same(frame, entry) ? frame : entry;
  });
  const changed = frames.some((frame, at) => frame !== reel.frames[at]);
  const added = [...page.entries]
    .reverse()
    .filter((entry) => !known.has(entry.id));
  return !changed && added.length === 0
    ? reel
    : { ...reel, frames: [...frames, ...added].slice(-maxFrames) };
}
