import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  actionInFlight,
  actionOn,
  drawablePoints,
  failingPoints,
  reachedPoints,
} from '../extension/agents/marker.ts';
import type { HistoryEntry } from '../src/monitor/index.ts';

const viewA = '01a1c77a-1ea1-7411-ad9c-fe4a493153cb';
const viewB = '01a1c286-6504-7490-8b4a-21e628289a60';
const browser = '58468bb5-12f4-4215-bd95-1dd34a984709';

function frame(
  id: number,
  fields: Partial<Pick<HistoryEntry, 'view' | 'action' | 'status'>> & {
    readonly operation: string;
  },
): HistoryEntry {
  return {
    id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    thread: '1234567890abcdef1234567890abcdef',
    browser,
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

void it('draws the action taken on the shown view, not merely the next step', () => {
  const seen = frame(1, { operation: 'see_page', view: viewA });
  const otherTab = frame(2, { operation: 'see_page', view: viewB });
  const click = frame(3, {
    operation: 'click',
    status: 'failed',
    action: { view: viewA, points: [{ x: 10, y: 20 }] },
  });
  const frames = [seen, otherTab, click];
  assert.deepEqual(actionOn(frames, seen), {
    entryId: click.id,
    operation: 'click',
    status: 'failed',
    points: [{ x: 10, y: 20 }],
  });
  assert.equal(actionOn(frames, otherTab), null);
});

void it('draws nothing on a monitor-only capture or an unused view', () => {
  const capture = frame(1, { operation: 'open_link' });
  const acted = frame(2, {
    operation: 'click',
    view: viewB,
    action: { view: viewA, points: [{ x: 1, y: 1 }] },
  });
  assert.equal(actionOn([capture, acted], capture), null);
  assert.equal(actionOn([capture, acted], acted), null);
});

void it('does not draw a point outside the image', () => {
  const action = {
    operation: 'click_points',
    status: 'completed' as const,
    points: [
      { x: 10, y: 10 },
      { x: 800, y: 10 },
      { x: 10, y: 600 },
    ],
  };
  assert.deepEqual(drawablePoints(action, 800, 600), [{ x: 10, y: 10 }]);
});

void it('draws the completed attempt on a view, else the latest', () => {
  const seen = frame(1, { operation: 'see_page', view: viewA });
  // Attempts whose input may have been sent keep their action; a request
  // known to have sent none has no action and is never a candidate.
  const uncertain = frame(2, {
    operation: 'click',
    status: 'failed',
    action: { view: viewA, points: [{ x: 10, y: 20 }] },
  });
  const retried = frame(3, {
    operation: 'click',
    view: viewB,
    action: { view: viewA, points: [{ x: 10, y: 20 }] },
  });
  assert.equal(actionOn([seen, uncertain, retried], seen)?.status, 'completed');
  // An uncertain later attempt on the same view does not displace it.
  const reused = frame(4, {
    operation: 'click',
    status: 'failed',
    action: { view: viewA, points: [{ x: 99, y: 99 }] },
  });
  assert.deepEqual(actionOn([seen, retried, reused], seen)?.points, [
    { x: 10, y: 20 },
  ]);
  // With no completed request, the latest attempt is drawn.
  assert.deepEqual(actionOn([seen, uncertain, reused], seen)?.points, [
    { x: 99, y: 99 },
  ]);
  // A refused retry carries no action, so the attempt that was sent is drawn.
  const noInput = frame(5, { operation: 'click', status: 'failed' });
  assert.deepEqual(actionOn([seen, uncertain, noInput], seen)?.points, [
    { x: 10, y: 20 },
  ]);
});

void it("draws the chat's current request on the view it acts on", () => {
  const seen = frame(1, { operation: 'see_page', view: viewA });
  const activity = {
    browser,
    operation: 'click',
    state: 'running' as const,
    action: { view: viewA, points: [{ x: 10, y: 20 }] },
    at: 2,
  };
  assert.deepEqual(actionInFlight(activity, seen), {
    operation: 'click',
    status: 'running',
    points: [{ x: 10, y: 20 }],
  });
  const other = frame(3, { operation: 'see_page', view: viewB });
  assert.equal(actionInFlight(activity, other), null);
  assert.equal(actionInFlight({ ...activity, action: null }, seen), null);
  assert.equal(actionInFlight(null, seen), null);
  assert.equal(
    actionInFlight(activity, frame(4, { operation: 'see_page' })),
    null,
  );
});

void it('preserves failedFrom and rings only failing target points from failedFrom onward', () => {
  const seen = frame(1, { operation: 'see_page', view: viewA });
  const stopped = frame(2, {
    operation: 'write_fields',
    status: 'failed',
    action: {
      view: viewA,
      points: [
        { x: 10, y: 10 },
        { x: 20, y: 20 },
        { x: 30, y: 30 },
        { x: 40, y: 40 },
      ],
      failedFrom: 2,
    },
  });
  const overlaid = actionOn([seen, stopped], seen);
  const expected = {
    entryId: stopped.id,
    operation: 'write_fields',
    status: 'failed' as const,
    points: [
      { x: 10, y: 10 },
      { x: 20, y: 20 },
      { x: 30, y: 30 },
      { x: 40, y: 40 },
    ],
    failedFrom: 2,
  };
  assert.deepEqual(overlaid, expected);
  // When an earlier failed attempt and a later completed attempt both name one
  // view, actionOn carries the completed step's own entryId so callers can tell
  // whether it is the immediate next replay step.
  const laterCompleted = frame(3, {
    operation: 'write_fields',
    status: 'completed',
    action: {
      view: viewA,
      points: [
        { x: 10, y: 10 },
        { x: 20, y: 20 },
      ],
    },
  });
  assert.equal(
    actionOn([seen, stopped, laterCompleted], seen)?.entryId,
    laterCompleted.id,
  );
  // Succeeded fields 0..1 are reached (not ringed); failing points from index 2 onward are ringed.
  assert.deepEqual(reachedPoints(expected, 800, 600), [
    { x: 10, y: 10 },
    { x: 20, y: 20 },
  ]);
  assert.deepEqual(failingPoints(expected, 800, 600), [
    { x: 30, y: 30 },
    { x: 40, y: 40 },
  ]);
  // Preflight failure (failedFrom = 0) has zero reached points so replay never animates unsent fields.
  assert.deepEqual(reachedPoints({ ...expected, failedFrom: 0 }, 800, 600), []);
  // Uncertain (`unknown`) or legacy failed actions without `failedFrom` never
  // animate unconfirmed targets as reached; they draw only dashed rings.
  assert.deepEqual(
    reachedPoints(
      {
        operation: 'click_points',
        status: 'unknown',
        points: [
          { x: 10, y: 10 },
          { x: 20, y: 20 },
        ],
      },
      800,
      600,
    ),
    [],
  );
  assert.deepEqual(
    reachedPoints(
      {
        operation: 'click_points',
        status: 'failed',
        points: [
          { x: 10, y: 10 },
          { x: 20, y: 20 },
        ],
      },
      800,
      600,
    ),
    [],
  );
  // Completed and running actions never draw failure rings.
  assert.deepEqual(
    failingPoints({ ...expected, status: 'completed' }, 800, 600),
    [],
  );
  assert.deepEqual(
    failingPoints({ ...expected, status: 'running' }, 800, 600),
    [],
  );
  // Missing failedFrom defaults to 0 (safe fallback for legacy/timeout entries).
  assert.deepEqual(
    failingPoints(
      {
        operation: 'click_points',
        status: 'unknown',
        points: [
          { x: 10, y: 10 },
          { x: 20, y: 20 },
        ],
      },
      800,
      600,
    ),
    [
      { x: 10, y: 10 },
      { x: 20, y: 20 },
    ],
  );
  // failedFrom === points.length means every pictured input succeeded (e.g., a
  // later named control or post-action capture failed) -> zero failure rings.
  assert.deepEqual(
    failingPoints(
      {
        operation: 'click_sequence',
        status: 'failed',
        points: [{ x: 10, y: 10 }],
        failedFrom: 1,
      },
      800,
      600,
    ),
    [],
  );
  // Slices by original index BEFORE bounds filtering so earlier out-of-bounds
  // points cannot shift failedFrom off target.
  assert.deepEqual(
    failingPoints(
      {
        operation: 'write_fields',
        status: 'failed',
        points: [
          { x: 999, y: 999 },
          { x: 50, y: 50 },
          { x: 60, y: 60 },
        ],
        failedFrom: 2,
      },
      800,
      600,
    ),
    [{ x: 60, y: 60 }],
  );
});
