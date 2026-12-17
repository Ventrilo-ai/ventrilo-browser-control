import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { HistoryEntry } from '../../src/monitor/index.ts';
import {
  advance,
  canToggle,
  clockTime,
  follow,
  incompleteStatusLabel,
  indexOf,
  inFlightCaption,
  isActive,
  maxMarkedSteps,
  movePlayback,
  nextActionHint,
  openingAgent,
  pageIssueLabel,
  placed,
  playedFraction,
  pointAt,
  pointOf,
  seekTo,
  stepBy,
  stepCaption,
  stepCount,
  stepMarks,
  stepPosition,
  stepsOf,
  stepTitle,
  stepTotal,
  toggle,
  withLatest,
  type Position,
} from '../../extension/agents/player.ts';

function entry(step: number, fields: Partial<HistoryEntry> = {}): HistoryEntry {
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
    observedAt: step * 1000,
    title: `Step ${String(step)}`,
    url: 'https://www.example.com/path',
    file_name: null,
    sha256: null,
    bytes: 1,
    ...fields,
  };
}

const frames = [0, 1, 2, 3].map((step) => entry(step));

function at(step: number): string {
  const frame = frames[step];
  assert.ok(frame);
  return frame.id;
}

void it('names a step by the agent’s words, or its operation in plain words', () => {
  assert.equal(stepTitle(entry(1)), 'Looking at the page');
  assert.equal(
    stepTitle(entry(1, { caption_title: 'Sorted results' })),
    'Sorted results',
  );
});

void it('separates document failures from completed calls and agent captions', () => {
  const caption = 'Check the published fee.';
  const frame = entry(1, { caption, response_status: 429 });
  assert.equal(pageIssueLabel(frame), '429 Rate limited');
  assert.equal(
    stepCaption(frame),
    '429 Rate limited · Check the published fee.',
  );
  assert.equal(frame.status, 'completed');
  assert.equal(
    pageIssueLabel(entry(2, { response_status: 404 })),
    '404 Not found',
  );
  assert.equal(pageIssueLabel(entry(3, { response_status: 503 })), 'HTTP 503');
  assert.equal(
    pageIssueLabel(entry(4, { status: 'failed', response_status: 403 })),
    '403 Forbidden',
  );
  assert.equal(
    pageIssueLabel(entry(5, { title: '404 Not found', response_status: 200 })),
    null,
  );
  assert.equal(pageIssueLabel(entry(6, { title: 'Just a moment...' })), null);
});

void it('captions a step by the agent’s sentence, or what it did and where', () => {
  assert.equal(
    stepCaption(entry(1, { caption: 'Sorting homes by price.' })),
    'Sorting homes by price.',
  );
  assert.equal(stepCaption(entry(1)), 'Looking at the page · Step 1');
  assert.equal(
    stepCaption(entry(1, { title: '' })),
    'Looking at the page · example.com',
  );
  assert.equal(
    stepCaption(entry(1, { operation: 'click', title: '', url: '' })),
    'Clicking',
  );
  // An attachment names its file before anything the agent says about it.
  const attached_file = {
    file_name: 'report.pdf',
    size_bytes: 52_400,
    sha256: 'c'.repeat(64),
  };
  // Sizes use the reader's own decimal separator.
  const size = `${(52.4).toLocaleString(undefined, { maximumFractionDigits: 1 })} KB`;
  assert.equal(
    stepCaption(entry(1, { operation: 'upload_file', attached_file })),
    `File: report.pdf (${size}) · Step 1`,
  );
  assert.equal(
    stepCaption(
      entry(1, {
        operation: 'upload_file',
        attached_file,
        caption: 'Adding the signed form.',
      }),
    ),
    `File: report.pdf (${size}) · Adding the signed form.`,
  );
  // A long name is shortened in the middle so the agent's words still show.
  const long = `Q3-board-pack-${'appendix-'.repeat(20)}final-v12.pdf`;
  assert.equal(
    stepCaption(
      entry(1, {
        operation: 'upload_file',
        attached_file: { ...attached_file, file_name: long },
        caption: 'Adding the signed form.',
      }),
    ),
    `File: Q3-board-pack-appendix-appendi…dix-final-v12.pdf (${size}) · Adding the signed form.`,
  );
  // Legacy filenames containing control or bidi override characters are stripped before display.
  assert.equal(
    stepCaption(
      entry(1, {
        operation: 'upload_file',
        attached_file: {
          ...attached_file,
          file_name: 'invoice\u202Efdp\n\0.exe',
        },
        caption: 'Uploaded file.',
      }),
    ),
    `File: invoicefdp.exe (${size}) · Uploaded file.`,
  );
});

void it('shows the time of day, after the date only when it is not today', () => {
  const now = new Date(2026, 10, 19, 15, 0, 0).getTime();
  const today = new Date(2026, 10, 19, 13, 45, 17).getTime();
  const earlier = new Date(2026, 10, 17, 13, 42, 31).getTime();
  const time = (value: number): string =>
    new Date(value).toLocaleTimeString(undefined, {
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
    });
  const day = new Date(earlier).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
  assert.equal(clockTime(today, now), time(today));
  assert.equal(clockTime(earlier, now), `${day}, ${time(earlier)}`);
});

void it('resolves the shown step, following when a held step is gone', () => {
  assert.equal(indexOf(follow, frames), 3);
  assert.equal(indexOf(follow, []), -1);
  const hold: Position = { kind: 'hold', at: at(1) };
  assert.equal(indexOf(hold, frames), 1);
  assert.equal(placed(hold, frames), hold);
  assert.equal(placed(hold, frames.slice(2)), follow);
  assert.equal(indexOf(hold, frames.slice(2)), 1);
});

void it('adds the task’s own latest screenshot while the steps lag behind it', () => {
  const latest = entry(9);
  assert.deepEqual(withLatest(frames, latest), [...frames, latest]);
  assert.deepEqual(withLatest([], latest), [latest]);
  assert.equal(withLatest(frames, frames[3] ?? null), frames);
  assert.equal(withLatest(frames, entry(1)), frames);
  assert.equal(withLatest(frames, null), frames);
});

void it('seeks and steps: holds an earlier step and follows the newest', () => {
  assert.deepEqual(seekTo(frames, 1), { kind: 'hold', at: at(1) });
  assert.equal(seekTo(frames, 3), follow);
  assert.equal(seekTo(frames, 99), follow);
  assert.deepEqual(seekTo(frames, -4), { kind: 'hold', at: at(0) });
  assert.equal(seekTo([], 0), follow);
  assert.deepEqual(stepBy(follow, frames, -1), { kind: 'hold', at: at(2) });
  assert.equal(stepBy({ kind: 'hold', at: at(2) }, frames, 1), follow);
  // Stepping stops replay and clears a pause.
  assert.deepEqual(stepBy({ kind: 'play', at: at(1) }, frames, -1), {
    kind: 'hold',
    at: at(0),
  });
  assert.deepEqual(stepBy({ kind: 'pause', at: at(1) }, frames, 1), {
    kind: 'hold',
    at: at(2),
  });
  const none: Position = { kind: 'hold', at: at(0) };
  assert.equal(stepBy(none, [], 1), none);
});

void it('pauses a Live task where it is and resumes following at the newest step', () => {
  assert.deepEqual(toggle(follow, frames, 'live'), {
    kind: 'pause',
    at: at(3),
  });
  assert.equal(toggle({ kind: 'pause', at: at(3) }, frames, 'live'), follow);
  // New steps arrived while paused: play continues from the paused step.
  assert.deepEqual(toggle({ kind: 'pause', at: at(1) }, frames, 'live'), {
    kind: 'play',
    at: at(1),
  });
  assert.deepEqual(toggle({ kind: 'hold', at: at(1) }, frames, 'live'), {
    kind: 'play',
    at: at(1),
  });
  assert.deepEqual(toggle({ kind: 'play', at: at(2) }, frames, 'live'), {
    kind: 'pause',
    at: at(2),
  });
});

void it('records deliberate history review and keeps it through later playback', () => {
  const live = { position: follow, reviewedHistory: false };
  const latest = movePlayback(live, seekTo(frames, 3), 'control');
  const paused = movePlayback(
    latest,
    toggle(latest.position, frames, 'live'),
    'control',
  );
  assert.equal(paused.reviewedHistory, false);
  assert.equal(movePlayback(paused, follow).reviewedHistory, false);

  const seeks = movePlayback(live, seekTo(frames, 1), 'control');
  assert.equal(seeks.reviewedHistory, true);
  assert.equal(movePlayback(seeks, follow).reviewedHistory, true);
  assert.equal(
    movePlayback(paused, stepBy(paused.position, frames, -1), 'control')
      .reviewedHistory,
    true,
  );

  const growing = [...frames, entry(4)];
  assert.equal(movePlayback(paused, paused.position).reviewedHistory, false);
  const catchUp = toggle(paused.position, growing, 'live');
  assert.equal(catchUp.kind, 'play');
  assert.equal(movePlayback(paused, catchUp, 'control').reviewedHistory, false);
  assert.equal(
    movePlayback(paused, seekTo(growing, 3), 'control').reviewedHistory,
    true,
  );
  const replay = toggle(paused.position, frames, 'idle');
  assert.equal(replay.kind, 'play');
  assert.equal(movePlayback(paused, replay, 'control').reviewedHistory, true);
  assert.equal(movePlayback(paused, replay).reviewedHistory, false);
});

// Idle includes a quiet task that is still working: it plays like any other
// Idle task until its next step makes it Live.
for (const status of ['idle', 'needs_help'] as const)
  void it(`replays a ${status} task from the start when Play is pressed at its end`, () => {
    assert.deepEqual(toggle(follow, frames, status), {
      kind: 'play',
      at: at(0),
    });
    assert.deepEqual(toggle({ kind: 'pause', at: at(3) }, frames, status), {
      kind: 'play',
      at: at(0),
    });
    assert.deepEqual(toggle({ kind: 'hold', at: at(2) }, frames, status), {
      kind: 'play',
      at: at(2),
    });
    assert.deepEqual(toggle({ kind: 'play', at: at(2) }, frames, status), {
      kind: 'pause',
      at: at(2),
    });
    const single = frames.slice(0, 1);
    assert.equal(toggle(follow, single, status), follow);
  });

void it('does nothing without steps', () => {
  assert.equal(toggle(follow, [], 'live'), follow);
  assert.equal(toggle(follow, [], 'idle'), follow);
});

void it('says when Play or Pause can do anything', () => {
  assert.equal(canToggle(0, 'live'), false);
  assert.equal(canToggle(1, 'live'), true);
  assert.equal(canToggle(1, 'idle'), false);
  assert.equal(canToggle(2, 'idle'), true);
  assert.equal(canToggle(1, 'needs_help'), false);
  assert.equal(canToggle(2, 'needs_help'), true);
});

void it('advances replay one step at a time and follows on reaching the newest', () => {
  assert.deepEqual(advance({ kind: 'play', at: at(1) }, frames), {
    kind: 'play',
    at: at(2),
  });
  assert.equal(advance({ kind: 'play', at: at(2) }, frames), follow);
  const hold: Position = { kind: 'hold', at: at(1) };
  assert.equal(advance(hold, frames), hold);
  assert.equal(advance(follow, frames), follow);
});

void it('is active while replaying or following a Live task', () => {
  assert.equal(isActive({ playing: true, following: false }, 'idle'), true);
  assert.equal(isActive({ playing: false, following: true }, 'live'), true);
  assert.equal(isActive({ playing: false, following: true }, 'idle'), false);
  assert.equal(
    isActive({ playing: false, following: true }, 'needs_help'),
    false,
  );
  assert.equal(isActive({ playing: false, following: false }, 'live'), false);
});

void it('describes the position for assistive technology', () => {
  assert.equal(stepPosition(1, frames), 'Step 2 of 4: Looking at the page');
  assert.equal(stepPosition(-1, []), 'No steps yet');
  assert.equal(stepCount(3, 128), 'Step 4 of 128');
  assert.equal(stepCount(-1, 0), 'No steps yet');
  assert.equal(stepCount(2, 2), 'No steps yet');
});

void it('places one point per step from the start of the bar to its end', () => {
  assert.equal(pointOf(0, 4), 0);
  assert.equal(pointOf(1, 4), 1 / 3);
  assert.equal(pointOf(3, 4), 1);
  assert.equal(pointOf(0, 1), 1);
  assert.equal(pointOf(-1, 0), 0);
  assert.equal(pointOf(-1, 4), 0);
  // The pointer picks the nearest point, so a thumbnail sits over its own point.
  assert.equal(pointAt(0, 4), 0);
  assert.equal(pointAt(0.16, 4), 0);
  assert.equal(pointAt(0.17, 4), 1);
  assert.equal(pointAt(1, 4), 3);
  assert.equal(pointAt(-0.5, 4), 0);
  assert.equal(pointAt(1.5, 4), 3);
  assert.equal(pointAt(0.7, 1), 0);
  assert.equal(playedFraction(1, 4), 0.5);
  assert.equal(playedFraction(3, 4), 1);
  assert.equal(playedFraction(-1, 0), 0);
});

void it('draws the points between the ends only while they can be told apart', () => {
  assert.deepEqual(stepMarks(4), [1 / 3, 2 / 3]);
  assert.deepEqual(stepMarks(2), []);
  assert.equal(stepMarks(maxMarkedSteps).length, maxMarkedSteps - 2);
  assert.deepEqual(stepMarks(maxMarkedSteps + 1), []);
});

void it('plays a sub agent’s own steps and gives the main agent the rest', () => {
  const frames = [
    entry(1, { thread: 'main' }),
    entry(2, { thread: 'sub' }),
    entry(3, { thread: 'main' }),
    entry(4, { thread: 'unlisted' }),
  ];
  assert.deepEqual(stepsOf(frames, 'sub', ['sub']), [frames[1]]);
  // Steps of a sub agent the page does not list stay watchable.
  assert.deepEqual(
    stepsOf(frames, 'main', ['sub']).map((frame) => frame.thread),
    ['main', 'main', 'unlisted'],
  );
  // A task without sub agents plays every step.
  assert.deepEqual(stepsOf(frames, 'main', []), frames);
  assert.deepEqual(stepsOf(frames, 'sub', ['sub', 'idle']).length, 1);
  assert.deepEqual(stepsOf(frames, 'idle', ['sub', 'idle']), []);
});

void it('opens on the main agent unless only its sub agents took steps', () => {
  const subAgents = ['first', 'second'];
  const subs = [entry(1, { thread: 'first' }), entry(2, { thread: 'second' })];
  assert.equal(openingAgent(null, 'main', subAgents), null);
  assert.equal(openingAgent(null, 'main', subAgents, true), 'main');
  assert.equal(openingAgent([], 'main', subAgents), 'main');
  // The main agent took a step, however long ago.
  assert.equal(
    openingAgent([entry(0, { thread: 'main' }), ...subs], 'main', subAgents),
    'main',
  );
  // It only directs: open on the sub agent that acted last.
  assert.equal(openingAgent(subs, 'main', subAgents), 'second');
  assert.equal(openingAgent(subs, 'main', subAgents, true), 'main');
  // An unlisted sub agent's steps play with the main agent's.
  assert.equal(
    openingAgent(
      [...subs, entry(3, { thread: 'unlisted' })],
      'main',
      subAgents,
    ),
    'main',
  );
});

void it('counts the steps of a closed Activity list', () => {
  assert.equal(stepTotal(0), '0 steps');
  assert.equal(stepTotal(1), '1 step');
  assert.equal(stepTotal(8), '8 steps');
});

void it('labels incomplete steps, in-flight actions, and replay write_fields hints', () => {
  const twoPoints = [
    { x: 1, y: 1 },
    { x: 2, y: 2 },
  ];
  const fourPoints = [
    { x: 1, y: 1 },
    { x: 2, y: 2 },
    { x: 3, y: 3 },
    { x: 4, y: 4 },
  ];
  assert.equal(
    incompleteStatusLabel('completed', {
      operation: 'write_fields',
      status: 'completed',
      points: fourPoints,
      failedFrom: 2,
    }),
    null,
  );
  assert.equal(
    incompleteStatusLabel('running', {
      operation: 'write_fields',
      status: 'running',
      points: fourPoints,
    }),
    null,
  );
  // Partial stop inside a multi-point batch -> "Stopped early".
  assert.equal(
    incompleteStatusLabel('failed', {
      operation: 'write_fields',
      status: 'failed',
      points: fourPoints,
      failedFrom: 2,
    }),
    'Stopped early',
  );
  // Preflight failure (failedFrom = 0) or post-send capture failure (failedFrom = length) -> "Didn’t complete".
  assert.equal(
    incompleteStatusLabel('failed', {
      operation: 'write_fields',
      status: 'failed',
      points: fourPoints,
      failedFrom: 0,
    }),
    'Didn’t complete',
  );
  assert.equal(
    incompleteStatusLabel('failed', {
      operation: 'write_fields',
      status: 'failed',
      points: fourPoints,
      failedFrom: 4,
    }),
    'Didn’t complete',
  );
  assert.equal(
    incompleteStatusLabel('failed', {
      operation: 'click',
      status: 'failed',
      points: [{ x: 1, y: 1 }],
      failedFrom: 0,
    }),
    'Didn’t complete',
  );
  assert.equal(incompleteStatusLabel('failed', null), 'Didn’t complete');
  // Uncertain outcomes stay explicitly unknown instead of claiming failure.
  assert.equal(
    incompleteStatusLabel('unknown', {
      operation: 'write_fields',
      status: 'unknown',
      points: twoPoints,
    }),
    'Outcome unknown',
  );
  assert.equal(incompleteStatusLabel('unknown', null), 'Outcome unknown');

  assert.equal(
    inFlightCaption({
      operation: 'write_fields',
      status: 'running',
      points: [
        { x: 1, y: 1 },
        { x: 2, y: 2 },
        { x: 3, y: 3 },
      ],
    }),
    'Filling in a form (3 fields)…',
  );
  assert.equal(
    inFlightCaption({
      operation: 'write_fields',
      status: 'running',
      points: [{ x: 1, y: 1 }],
    }),
    'Filling in a form…',
  );
  assert.equal(
    inFlightCaption({
      operation: 'click',
      status: 'running',
      points: [{ x: 1, y: 1 }],
    }),
    'Clicking…',
  );

  assert.equal(
    nextActionHint(
      {
        operation: 'write_fields',
        status: 'completed',
        points: twoPoints,
      },
      true,
    ),
    'Next: Filling in a form (2 fields)',
  );
  assert.equal(
    nextActionHint(
      {
        operation: 'write_fields',
        status: 'completed',
        points: twoPoints,
      },
      false,
    ),
    'Later on this page: Filling in a form (2 fields)',
  );
  assert.equal(
    nextActionHint(
      {
        operation: 'click',
        status: 'failed',
        points: [{ x: 1, y: 1 }],
        failedFrom: 0,
      },
      true,
    ),
    'Next: Clicking',
  );
  assert.equal(
    nextActionHint(
      {
        operation: 'click',
        status: 'failed',
        points: [{ x: 1, y: 1 }],
        failedFrom: 0,
      },
      false,
    ),
    'Later on this page: Clicking',
  );
  assert.equal(
    nextActionHint({
      operation: 'click',
      status: 'completed',
      points: [{ x: 1, y: 1 }],
    }),
    null,
  );
  assert.equal(
    nextActionHint({
      operation: 'write_fields',
      status: 'running',
      points: twoPoints,
    }),
    null,
  );
  assert.equal(nextActionHint(null), null);
});
