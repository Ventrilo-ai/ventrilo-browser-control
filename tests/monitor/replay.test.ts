import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { HistoryEntry, HistoryPage } from '../../src/monitor/index.ts';
import {
  loadReplay,
  nextReplay,
  replayDelayMs,
  replayFadeMs,
  replayFrameMs,
  replayPages,
  replayReturnMs,
  sampleEvenly,
  type Replay,
} from '../../extension/agents/replay.ts';

function entry(step: number): HistoryEntry {
  return {
    id: `00000000-0000-4000-8000-${String(step).padStart(12, '0')}`,
    thread: 'chat',
    browser: '00000000-0000-4000-8000-000000000000',
    operation: 'see_page',
    caption_title: null,
    caption: null,
    attached_file: null,
    status: 'completed',
    action: null,
    view: null,
    observedAt: step,
    title: `Step ${String(step)}`,
    url: 'https://example.com/',
    file_name: null,
    sha256: null,
    bytes: 1,
  };
}

/** Steps 0..total-1 served newest first, `size` per page. */
function history(total: number, size = 60) {
  const calls: (string | undefined)[] = [];
  const steps = Array.from({ length: total }, (_, step) => entry(step));
  const list = (_chat: string, before?: string): Promise<HistoryPage> => {
    calls.push(before);
    const end = before === undefined ? total : Number(before);
    const start = Math.max(0, end - size);
    return Promise.resolve({
      entries: steps.slice(start, end).toReversed(),
      before: start === 0 ? null : String(start),
    });
  };
  return { calls, list };
}

void it('keeps short lists whole and samples long ones evenly from first to last', () => {
  const short = [1, 2, 3];
  assert.equal(sampleEvenly(short, 12), short);
  assert.deepEqual(
    sampleEvenly(
      Array.from({ length: 10 }, (_, at) => at),
      4,
    ),
    [0, 3, 6, 9],
  );
  const sampled = sampleEvenly(
    Array.from({ length: 1000 }, (_, at) => at),
    12,
  );
  assert.equal(sampled.length, 12);
  assert.equal(sampled[0], 0);
  assert.equal(sampled.at(-1), 999);
  for (const [at, value] of sampled.slice(1).entries())
    assert.ok(Math.abs(value - (sampled[at] ?? 0) - 999 / 11) <= 1);
});

void it('loads every page of a short task and replays it oldest first', async () => {
  const { calls, list } = history(130);
  const frames = await loadReplay('chat', list);
  assert.deepEqual(calls, [undefined, '70', '10']);
  assert.equal(frames.length, 12);
  assert.equal(frames[0]?.observedAt, 0);
  assert.equal(frames.at(-1)?.observedAt, 129);
  assert.deepEqual(
    frames.map(({ observedAt }) => observedAt),
    frames.map(({ observedAt }) => observedAt).toSorted((a, b) => a - b),
  );
});

void it('stops paging at the cap and replays the newest loaded part', async () => {
  const { calls, list } = history(10_000);
  const frames = await loadReplay('chat', list);
  assert.equal(calls.length, replayPages);
  assert.equal(frames[0]?.observedAt, 10_000 - replayPages * 60);
  assert.equal(frames.at(-1)?.observedAt, 9_999);
});

void it('replays every step of a task with few screenshots', async () => {
  const { list } = history(3);
  const frames = await loadReplay('chat', list);
  assert.deepEqual(
    frames.map(({ observedAt }) => observedAt),
    [0, 1, 2],
  );
});

const frames = [entry(0), entry(1), entry(2)];
const playing = (at: number): Replay => ({ phase: 'playing', frames, at });

void it('starts loading after a short hover, and only while online', () => {
  const off: Replay = { phase: 'off' };
  assert.deepEqual(nextReplay(off, true, true), {
    after: replayDelayMs,
    next: 'load',
  });
  assert.equal(nextReplay(off, true, false), null);
  assert.equal(nextReplay(off, false, true), null);
});

void it('advances one frame at a time, holds the last and pauses offline', () => {
  assert.deepEqual(nextReplay(playing(0), true, true), {
    after: replayFrameMs,
    next: playing(1),
  });
  assert.equal(nextReplay(playing(2), true, true), null);
  assert.equal(nextReplay(playing(1), true, false), null);
});

void it('returns to the latest screenshot after the hover ends, even offline', () => {
  const returning: Replay = { phase: 'returning', frames, at: 1 };
  assert.deepEqual(nextReplay(playing(1), false, false), {
    after: replayReturnMs,
    next: returning,
  });
  assert.deepEqual(nextReplay(returning, true, true), {
    after: replayFadeMs,
    next: { phase: 'off' },
  });
});
