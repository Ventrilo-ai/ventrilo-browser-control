import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  mergeNewest,
  needsRefresh,
  type Reel,
} from '../extension/agents/reel.ts';
import type { HistoryEntry, HistoryPage } from '../src/monitor/index.ts';

const view = '01a1c77a-1ea1-7411-ad9c-fe4a493153cb';

function frame(id: number, fields: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    thread: '1234567890abcdef1234567890abcdef',
    browser: '58468bb5-12f4-4215-bd95-1dd34a984709',
    operation: 'click',
    caption_title: null,
    caption: null,
    attached_file: null,
    status: 'completed',
    action: null,
    view: null,
    observedAt: id,
    title: '',
    url: 'https://example.com/',
    bytes: 1,
    file_name: null,
    sha256: null,
    ...fields,
  };
}
// History pages list newest first.
const page = (...entries: HistoryEntry[]): HistoryPage => ({
  entries,
  before: null,
});
const reel = (...frames: HistoryEntry[]): Reel => ({
  frames,
  before: null,
  loading: false,
  error: null,
});

void it('takes the finished record of a step listed while its request ran', () => {
  const listedEarly = frame(2, { status: 'running' });
  const finished = frame(2, { status: 'completed', view });
  assert.equal(needsRefresh([frame(1), listedEarly], finished), true);
  const merged = mergeNewest(
    reel(frame(1), listedEarly),
    page(finished, frame(1)),
  );
  assert.ok(merged !== null);
  assert.deepEqual(merged.frames, [frame(1), finished]);
  assert.equal(needsRefresh(merged.frames, finished), false);
});

void it('appends newer steps in order and keeps an unchanged reel as it is', () => {
  const current = reel(frame(1), frame(2));
  assert.equal(mergeNewest(current, page(frame(2), frame(1))), current);
  assert.equal(needsRefresh(current.frames, frame(3)), true);
  assert.deepEqual(
    mergeNewest(current, page(frame(4), frame(3), frame(2)))?.frames,
    [frame(1), frame(2), frame(3), frame(4)],
  );
  assert.equal(needsRefresh(current.frames, null), false);
});

void it('asks for a reload when the newest page does not overlap the reel', () => {
  assert.equal(mergeNewest(reel(frame(1)), page(frame(9), frame(8))), null);
  assert.deepEqual(mergeNewest(reel(), page(frame(2), frame(1)))?.frames, [
    frame(1),
    frame(2),
  ]);
});

void it('keeps refreshing while an earlier step is still unfinished', () => {
  const unfinished = frame(1, { status: 'running' });
  assert.equal(needsRefresh([unfinished, frame(2)], frame(2)), true);
  assert.equal(needsRefresh([frame(1), frame(2)], frame(2)), false);
});

void it('compares the chat summary without losing history-only HTTP evidence', () => {
  const summary = frame(1);
  const observed = frame(1, { response_status: 429 });
  assert.equal(needsRefresh([observed], summary), false);
  assert.equal(needsRefresh([observed], frame(1, { view })), true);
  assert.deepEqual(mergeNewest(reel(summary), page(observed))?.frames, [
    observed,
  ]);
});
