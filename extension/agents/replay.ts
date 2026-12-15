// Hover replay of a task that is not live: which screenshots it shows, when.
import type { HistoryEntry, HistoryPage } from '../../src/monitor/index.ts';

/** Hover this long before history loads, so passing the pointer over costs nothing. */
export const replayDelayMs = 400;
export const replayFrameMs = 1000;
/** After the hover ends, the last frame stays this long before the latest returns. */
export const replayReturnMs = 600;
/** Matches the preview's CSS crossfade. */
export const replayFadeMs = 500;
/** History pages read per replay; a longer task replays its newest part. */
export const replayPages = 5;
const replayFrames = 12;

export type Replay =
  | { readonly phase: 'off' }
  | {
      // Returning shows the latest screenshot over the frames, then turns off.
      readonly phase: 'playing' | 'returning';
      /** Oldest first. */
      readonly frames: readonly HistoryEntry[];
      /** The frame shown; later frames preload hidden. */
      readonly at: number;
    };

export interface ReplayStep {
  readonly after: number;
  /** `load` reads the frames and starts playing when there are two or more. */
  readonly next: Replay | 'load';
}

/** Up to `count` items spread evenly from the first to the last, in order. */
export function sampleEvenly<T>(
  items: readonly T[],
  count: number,
): readonly T[] {
  if (items.length <= count) return items;
  const step = (items.length - 1) / Math.max(1, count - 1);
  const picked = new Set(
    Array.from({ length: count }, (_, at) => Math.round(at * step)),
  );
  return items.filter((_, at) => picked.has(at));
}

/** Reads newest-first history pages and samples them oldest first. */
export async function loadReplay(
  chat: string,
  list: (chat: string, before?: string) => Promise<HistoryPage>,
): Promise<readonly HistoryEntry[]> {
  const newestFirst: HistoryEntry[] = [];
  let before: string | null | undefined;
  for (let page = 0; page < replayPages && before !== null; page++) {
    const result = await list(chat, before);
    newestFirst.push(...result.entries);
    before = result.before;
  }
  return sampleEvenly(newestFirst.toReversed(), replayFrames);
}

/**
 * The replay's next scheduled change, or null while it rests. Offline pauses
 * on the shown frame; the last frame holds until the hover ends.
 */
export function nextReplay(
  replay: Replay,
  hovered: boolean,
  online: boolean,
): ReplayStep | null {
  switch (replay.phase) {
    case 'off':
      return hovered && online ? { after: replayDelayMs, next: 'load' } : null;
    case 'playing':
      if (!hovered)
        return {
          after: replayReturnMs,
          next: { ...replay, phase: 'returning' },
        };
      return online && replay.at < replay.frames.length - 1
        ? { after: replayFrameMs, next: { ...replay, at: replay.at + 1 } }
        : null;
    case 'returning':
      return { after: replayFadeMs, next: { phase: 'off' } };
  }
}
