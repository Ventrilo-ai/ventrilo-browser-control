import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  buildTimelapseAgents,
  buildTimelapseTimeline,
  defaultTimelapseSettings,
  easeHumanPointer,
  exportFrameBudget,
  exportSampleTimestamps,
  formatTimecode,
  gridDimensions,
  planCameraShot,
  resolveActionPoints,
  resolveCameraFocus,
  sampleActionPointer,
  sampleGridFrameState,
  samplePointerArc,
  sampleTimelapseFrame,
  stepMidpointSec,
  timelapseFilename,
  wideCamera,
  type TimelapseAgent,
  type TimelapseAgentSource,
  type TimelapseSettings,
} from '../../extension/agents/timelapse/model.ts';
import { historyEntry as entry } from './timelapse-fixtures.ts';

const mainAgent: TimelapseAgent = {
  id: 'main',
  name: 'Coordinator',
  role: 'main',
  accent: '#a78bfa',
};

const subAgent: TimelapseAgent = {
  id: 'sub-1',
  name: 'Researcher',
  role: 'sub',
  accent: '#38bdf8',
};

void it('starts immediately on site frames without title cards by default', () => {
  const frames = [entry(1), entry(2), entry(3)];
  const timeline = buildTimelapseTimeline(
    frames,
    [mainAgent],
    'main',
    defaultTimelapseSettings,
  );
  assert.equal(timeline.segments.length, 3);
  assert.equal(timeline.stepSegments.length, 3);
  assert.equal(timeline.segments[0]?.kind, 'step');
  assert.equal(timeline.segments.at(-1)?.kind, 'step');
  assert.ok(Math.abs(timeline.totalDurationSec - 12) < 1e-6);
  assert.equal(timeline.includedSteps.length, 3);
});

void it('adds intro and outro title cards when enabled and preserves target duration', () => {
  const frames = [entry(1), entry(2)];
  const settings: TimelapseSettings = {
    ...defaultTimelapseSettings,
    durationSeconds: 12,
    titleCards: true,
  };
  const timeline = buildTimelapseTimeline(
    frames,
    [mainAgent],
    'main',
    settings,
  );
  assert.deepEqual(
    timeline.segments.map((seg) => seg.kind),
    ['intro', 'step', 'step', 'outro'],
  );
  assert.equal(timeline.stepSegments.length, 2);
  assert.ok(Math.abs(timeline.totalDurationSec - 12) < 1e-6);
});

void it('preserves multi-agent attribution and skips excluded steps without ever emptying the timeline', () => {
  const frames = [
    entry(1, { thread: 'main' }),
    entry(2, { thread: 'sub-1' }),
    entry(3, { thread: 'sub-1' }),
  ];
  const trimmed = buildTimelapseTimeline(
    frames,
    [mainAgent, subAgent],
    'main',
    {
      ...defaultTimelapseSettings,
      skippedIds: [frames[1]?.id ?? ''],
    },
  );
  assert.equal(trimmed.includedSteps.length, 2);
  assert.equal(trimmed.includedSteps[0]?.agentName, 'Coordinator');
  assert.equal(trimmed.includedSteps[1]?.agentName, 'Researcher');

  // Even if every step is marked skipped, at least one step stays playable.
  const allSkipped = buildTimelapseTimeline(
    frames,
    [mainAgent, subAgent],
    'main',
    {
      ...defaultTimelapseSettings,
      skippedIds: frames.map((frame) => frame.id),
    },
  );
  assert.equal(allSkipped.includedSteps.length, 1);
});

void it('reports export frame budgets accurately with midpoint sampling and observed span', () => {
  // 72 steps in a 6s GIF (12fps = 72 frames) must all be visited with 0 omissions.
  const exact72 = Array.from({ length: 72 }, (_, i) => entry(i + 1));
  const exactTimeline = buildTimelapseTimeline(exact72, [mainAgent], 'main', {
    ...defaultTimelapseSettings,
    durationSeconds: 6,
  });
  const exactBudget = exportFrameBudget(exactTimeline, 'gif');
  assert.equal(exactBudget.fps, 12);
  assert.equal(exactBudget.bodyFrames, 72);
  assert.equal(exactBudget.omittedStepCount, 0);
  assert.equal(exportSampleTimestamps(6, 12).length, 72);

  // 100 steps in a 6s GIF omits 28 steps; MP4 (180 frames) omits 0.
  const frames = Array.from({ length: 100 }, (_, i) => entry(i + 1));
  const timeline = buildTimelapseTimeline(frames, [mainAgent], 'main', {
    ...defaultTimelapseSettings,
    durationSeconds: 6,
  });
  const gifBudget = exportFrameBudget(timeline, 'gif');
  assert.equal(gifBudget.fps, 12);
  assert.equal(gifBudget.bodyFrames, 72);
  assert.equal(gifBudget.omittedStepCount, 28);

  const mp4Budget = exportFrameBudget(timeline, 'mp4');
  assert.equal(mp4Budget.fps, 30);
  assert.equal(mp4Budget.bodyFrames, 180);
  assert.equal(mp4Budget.omittedStepCount, 0);

  // Title cards shrink body duration and shift boundaries, which exportFrameBudget accounts for.
  const sixty = Array.from({ length: 60 }, (_, i) => entry(i + 1));
  const plain60 = buildTimelapseTimeline(sixty, [mainAgent], 'main', {
    ...defaultTimelapseSettings,
    durationSeconds: 6,
  });
  assert.equal(exportFrameBudget(plain60, 'gif').omittedStepCount, 0);
  const cards60 = buildTimelapseTimeline(sixty, [mainAgent], 'main', {
    ...defaultTimelapseSettings,
    durationSeconds: 6,
    titleCards: true,
  });
  const cardsBudget = exportFrameBudget(cards60, 'gif');
  assert.equal(cardsBudget.totalFrames, 72);
  assert.ok(cardsBudget.bodyFrames < 60 && cardsBudget.omittedStepCount > 0);

  // Empty frames stay valid and report zero omitted steps.
  const emptyTimeline = buildTimelapseTimeline(
    [],
    [mainAgent],
    'main',
    defaultTimelapseSettings,
  );
  assert.deepEqual(emptyTimeline.segments, []);
  assert.equal(emptyTimeline.realSpanSeconds, null);
  assert.equal(exportFrameBudget(emptyTimeline, 'gif').bodyFrames, 0);
  assert.equal(exportFrameBudget(emptyTimeline, 'gif').omittedStepCount, 0);
  assert.deepEqual(
    sampleTimelapseFrame({
      timeline: emptyTimeline,
      ratio: '16:9',
      sizeOf: () => undefined,
      elapsedSec: 1,
    }),
    {
      segment: null,
      displaySegment: null,
      previousStep: null,
      localProgress: 0,
      camera: wideCamera,
    },
  );

  // Observed elapsed span is honest (never fabricated as frames.length * 2).
  const singleTimeline = buildTimelapseTimeline(
    [entry(1)],
    [mainAgent],
    'main',
    defaultTimelapseSettings,
  );
  assert.equal(singleTimeline.realSpanSeconds, null);

  const sameTs = buildTimelapseTimeline(
    [entry(1, { observedAt: 5_000 }), entry(2, { observedAt: 5_000 })],
    [mainAgent],
    'main',
    defaultTimelapseSettings,
  );
  assert.equal(sameTs.realSpanSeconds, null);

  const fastFrames = Array.from({ length: 10 }, (_, i) =>
    entry(i + 1, { observedAt: 1_700_000_000_000 + i * 444 }),
  );
  const fastTimeline = buildTimelapseTimeline(
    fastFrames,
    [mainAgent],
    'main',
    defaultTimelapseSettings,
  );
  assert.equal(fastTimeline.realSpanSeconds, 4);

  // Midpoint seek lands strictly inside even dense step segments (<50ms wide), and returns null for unknown IDs.
  const denseStep = frames[50];
  assert.ok(denseStep !== undefined);
  const mid = stepMidpointSec(timeline, denseStep.id);
  assert.ok(mid !== null);
  const sampled = sampleTimelapseFrame({
    timeline,
    ratio: '16:9',
    sizeOf: () => undefined,
    elapsedSec: mid,
  });
  assert.equal(sampled.displaySegment?.step.entry.id, denseStep.id);
  assert.equal(stepMidpointSec(timeline, 'missing-id'), null);
});

void it('keeps exact recorded action points separate from camera framing focus', () => {
  // Edge point is NOT shifted inward to 5%-95%.
  const edgePoints = resolveActionPoints(
    {
      operation: 'click',
      status: 'completed',
      points: [{ x: 20, y: 10 }],
    },
    1000,
    500,
  );
  assert.deepEqual(edgePoints, [{ x: 2, y: 2 }]);

  // Multi-point write_fields preserves every real point in order while focus computes bounds.
  const multiPoints = resolveActionPoints(
    {
      operation: 'write_fields',
      status: 'completed',
      points: [
        { x: 100, y: 100 },
        { x: 700, y: 120 },
      ],
    },
    1000,
    500,
  );
  assert.deepEqual(multiPoints, [
    { x: 10, y: 20 },
    { x: 70, y: 24 },
  ]);
  const focus = resolveCameraFocus(multiPoints);
  assert.ok(focus !== null);
  assert.equal(focus.x, 40);
  assert.equal(focus.widthPct, 60);

  // Pointer presses visit each recorded point in sequence rather than the empty midpoint.
  const sampleMulti = (
    localProgress: number,
    points = multiPoints,
  ): ReturnType<typeof sampleActionPointer> =>
    sampleActionPointer({
      from: { x: 0, y: 0 },
      points,
      localProgress,
      arcSign: 1,
    });
  const firstHit = sampleMulti(0.35);
  const secondHit = sampleMulti(0.85);
  assert.ok(firstHit !== null);
  assert.ok(secondHit !== null);
  assert.equal(firstHit.targetX, 10);
  assert.equal(firstHit.targetY, 20);
  assert.equal(secondHit.targetX, 70);
  assert.equal(secondHit.targetY, 24);

  // Leg transition at 0.5 starts from points[0], and out-of-range progress clamps cleanly.
  const legStart = sampleMulti(0.5);
  assert.ok(legStart !== null);
  assert.equal(legStart.x, 10);
  assert.equal(legStart.y, 20);
  assert.equal(sampleMulti(1.5)?.targetX, 70);
  assert.equal(sampleMulti(0.5, []), null);

  // Invalid dimensions and empty focus degrade cleanly; single-point focus enforces min span 6%.
  assert.deepEqual(resolveActionPoints(null, 1000, 500), []);
  assert.deepEqual(
    resolveActionPoints(
      { operation: 'click', status: 'completed', points: [{ x: 10, y: 10 }] },
      0,
      500,
    ),
    [],
  );
  assert.equal(resolveCameraFocus([]), null);
  assert.deepEqual(resolveCameraFocus([{ x: 50, y: 50 }]), {
    x: 50,
    y: 50,
    widthPct: 6,
    heightPct: 6,
  });
});

void it('plans tasteful geometry-aware camera shots and deterministic frame sampling', () => {
  // Overview operations hold a steady 1.0x frame.
  assert.deepEqual(
    planCameraShot({
      target: { x: 50, y: 50, widthPct: 10, heightPct: 8 },
      operation: 'see_page',
      ratio: '16:9',
    }),
    wideCamera,
  );

  // Wide rows stay at 1.0x so full context remains visible.
  assert.deepEqual(
    planCameraShot({
      target: { x: 50, y: 50, widthPct: 55, heightPct: 10 },
      operation: 'click',
      ratio: '16:9',
    }),
    wideCamera,
  );

  // Compact centered button gets subtle capped focus (<=1.16 on 16:9, <=1.12 on 9:16).
  const landscape = planCameraShot({
    target: { x: 48, y: 45, widthPct: 10, heightPct: 8 },
    operation: 'click',
    ratio: '16:9',
  });
  assert.ok(landscape.scale > 1.04 && landscape.scale <= 1.16);

  const vertical = planCameraShot({
    target: { x: 48, y: 45, widthPct: 10, heightPct: 8 },
    operation: 'click',
    ratio: '9:16',
  });
  assert.ok(vertical.scale > 1.04 && vertical.scale <= 1.12);

  // Far-edge target falls back to wide framing so the cursor pill stays inside.
  assert.deepEqual(
    planCameraShot({
      target: { x: 94, y: 92, widthPct: 8, heightPct: 8 },
      operation: 'click',
      ratio: '16:9',
    }),
    wideCamera,
  );

  // Deterministic sampler yields the exact same pose across loops, transitions from prior pose, and holds wide on title cards.
  const frames = [
    entry(1, { view: 'view-1', operation: 'see_page' }),
    entry(2, {
      view: 'view-2',
      operation: 'click',
      action: { view: 'view-1', points: [{ x: 480, y: 225 }] },
    }),
  ];
  const timeline = buildTimelapseTimeline(
    frames,
    [mainAgent],
    'main',
    defaultTimelapseSettings,
  );
  const sizeOf = (): { readonly width: number; readonly height: number } => ({
    width: 1000,
    height: 500,
  });
  const sampleAt = (
    targetTimeline: typeof timeline,
    elapsedSec: number,
  ): ReturnType<typeof sampleTimelapseFrame> =>
    sampleTimelapseFrame({
      timeline: targetTimeline,
      ratio: '16:9',
      sizeOf,
      elapsedSec,
    });
  const atStart = sampleAt(timeline, 0);
  const midTransition = sampleAt(timeline, 0.15);
  const wrappedLoop = sampleAt(timeline, 12.15);
  const settledPose = sampleAt(timeline, 1.0);
  const segTwoTransition = sampleAt(timeline, 6.15);
  assert.deepEqual(atStart.camera, wideCamera);
  assert.deepEqual(midTransition, wrappedLoop);
  assert.ok(
    midTransition.camera.scale > wideCamera.scale &&
      midTransition.camera.scale < settledPose.camera.scale,
  );
  assert.equal(segTwoTransition.previousStep?.entry.id, frames[0]?.id);
  assert.ok(
    segTwoTransition.camera.scale > wideCamera.scale &&
      segTwoTransition.camera.scale < settledPose.camera.scale,
  );

  // Trimming leading/trailing steps updates realSpanSeconds to the retained range.
  const spanFrames = [
    entry(1, { observedAt: 10_000 }),
    entry(2, { observedAt: 20_000 }),
    entry(3, { observedAt: 35_000 }),
    entry(4, { observedAt: 90_000 }),
  ];
  const trimmedSpan = buildTimelapseTimeline(spanFrames, [mainAgent], 'main', {
    ...defaultTimelapseSettings,
    skippedIds: [spanFrames[0]?.id ?? '', spanFrames[3]?.id ?? ''],
  });
  assert.equal(trimmedSpan.realSpanSeconds, 15);

  // Intro & outro segments use wide camera and display first/last included step.
  const withCards = buildTimelapseTimeline(frames, [mainAgent], 'main', {
    ...defaultTimelapseSettings,
    titleCards: true,
  });
  const introSample = sampleAt(withCards, 0.2);
  const outroSample = sampleAt(withCards, withCards.totalDurationSec - 0.1);
  assert.equal(introSample.segment?.kind, 'intro');
  assert.deepEqual(introSample.camera, wideCamera);
  assert.equal(introSample.displaySegment?.step.entry.id, frames[0]?.id);
  assert.equal(outroSample.segment?.kind, 'outro');
  assert.deepEqual(outroSample.camera, wideCamera);
  assert.equal(outroSample.displaySegment?.step.entry.id, frames[1]?.id);
});

void it('samples organic pointer arcs that start at origin, settle at target, and trigger ripples after arrival', () => {
  assert.equal(easeHumanPointer(0), 0);
  assert.equal(easeHumanPointer(1), 1);

  const sampleArc = (
    localProgress: number,
  ): ReturnType<typeof samplePointerArc> =>
    samplePointerArc({
      from: { x: 20, y: 30 },
      to: { x: 75, y: 65 },
      localProgress,
      arcSign: 1,
    });

  const start = sampleArc(0);
  assert.equal(start.x, 20);
  assert.equal(start.y, 30);
  assert.equal(start.tiltDeg, 0);
  assert.equal(start.rippleProgress, null);

  const mid = sampleArc(0.2);
  assert.notEqual(mid.tiltDeg, 0);
  assert.equal(mid.rippleProgress, null);

  const clicking = sampleArc(0.65);
  assert.ok(Math.abs(clicking.x - 75) < 1);
  assert.ok(Math.abs(clicking.y - 65) < 1);
  assert.equal(clicking.tiltDeg, 0);
  assert.ok(clicking.rippleProgress !== null && clicking.rippleProgress >= 0);
});

void it('builds canonical Security Cam agent attribution with 9-color palette wrapping, and formats filenames cleanly', () => {
  const makeMember = (
    id: string,
    name: string,
    extra?: {
      readonly firstAt?: number;
      readonly createdRevision?: number;
    },
  ): TimelapseAgentSource => ({
    chat: { id, ...extra },
    agent: { name },
  });
  const main = makeMember('main', 'Claude');
  assert.deepEqual(buildTimelapseAgents(main, null), [
    { id: 'main', name: 'Main', role: 'main', accent: '#a78bfa' },
  ]);

  // Canonical Security Cam ordering: Main first, then sub-agents by firstAt, createdRevision, id.
  const unordered = [
    makeMember('sub-late', 'Worker', { firstAt: 300, createdRevision: 1 }),
    makeMember('sub-tie-b', 'Worker', { firstAt: 100, createdRevision: 2 }),
    main,
    makeMember('sub-tie-a', 'Worker', { firstAt: 100, createdRevision: 2 }),
    makeMember('sub-early', 'Worker', { firstAt: 100, createdRevision: 1 }),
  ];
  const ordered = buildTimelapseAgents(main, unordered);
  assert.deepEqual(
    ordered.map((agent) => ({
      id: agent.id,
      name: agent.name,
      role: agent.role,
    })),
    [
      { id: 'main', name: 'Main', role: 'main' },
      { id: 'sub-early', name: 'Agent 1', role: 'sub' },
      { id: 'sub-tie-a', name: 'Agent 2', role: 'sub' },
      { id: 'sub-tie-b', name: 'Agent 3', role: 'sub' },
      { id: 'sub-late', name: 'Agent 4', role: 'sub' },
    ],
  );

  // 9-color palette: Main uses violet (#a78bfa), Agents 1..8 get 8 distinct colors, Agent 9 wraps to Agent 1.
  const ten = [
    main,
    ...Array.from({ length: 9 }, (_, i) =>
      makeMember(`sub-${String(i + 1).padStart(2, '0')}`, 'Worker', {
        firstAt: (i + 1) * 100,
      }),
    ),
  ];
  const built = buildTimelapseAgents(main, ten);
  assert.equal(built.length, 10);
  assert.equal(built[0]?.accent, '#a78bfa');
  assert.equal(new Set(built.slice(0, 9).map((agent) => agent.accent)).size, 9);
  const agentOne = built[1];
  const agentNine = built[9];
  assert.ok(agentOne !== undefined && agentNine !== undefined);
  assert.equal(agentNine.name, 'Agent 9');
  assert.equal(agentNine.accent, agentOne.accent);

  assert.equal(
    timelapseFilename('Compare Flights & Book NYC!', '16:9', 'mp4'),
    'compare-flights-book-nyc-16x9.mp4',
  );
  assert.equal(
    timelapseFilename('   ', '9:16', 'gif'),
    'ventrilo-session-9x16.gif',
  );
  const longName = timelapseFilename('a'.repeat(60), '1:1', 'mp4');
  assert.equal(longName, `${'a'.repeat(44)}-1x1.mp4`);
  assert.equal(formatTimecode(0), '00:00.0');
  assert.equal(formatTimecode(65.49), '01:05.4');
});

void it('computes responsive gridDimensions for landscape, square, and portrait ratios', () => {
  const cases: readonly (readonly [
    number,
    { readonly cols: number; readonly rows: number },
    { readonly cols: number; readonly rows: number },
  ])[] = [
    [1, { cols: 1, rows: 1 }, { cols: 1, rows: 1 }],
    [2, { cols: 2, rows: 1 }, { cols: 1, rows: 2 }],
    [4, { cols: 2, rows: 2 }, { cols: 2, rows: 2 }],
    [6, { cols: 3, rows: 2 }, { cols: 2, rows: 3 }],
    [9, { cols: 3, rows: 3 }, { cols: 3, rows: 3 }],
    [12, { cols: 4, rows: 3 }, { cols: 3, rows: 4 }],
    [16, { cols: 4, rows: 4 }, { cols: 4, rows: 4 }],
    [20, { cols: 5, rows: 4 }, { cols: 4, rows: 5 }],
  ];
  for (const [count, landscape, portrait] of cases) {
    assert.deepEqual(gridDimensions(count, '16:9'), landscape);
    assert.deepEqual(gridDimensions(count, '1:1'), landscape);
    assert.deepEqual(gridDimensions(count, '9:16'), portrait);
  }
});

void it('samples multi-agent grid frame state holding previous frames while another agent advances', () => {
  const agentTwo: TimelapseAgent = {
    id: 'sub-2',
    name: 'Agent 2',
    role: 'sub',
    accent: '#fb7185',
  };
  const agents: readonly TimelapseAgent[] = [mainAgent, subAgent, agentTwo];
  const frames = [
    entry(1, { id: 'm1', thread: 'main' }),
    entry(2, { id: 's1-a', thread: 'sub-1' }),
    entry(3, { id: 'm2', thread: 'main' }),
    entry(4, { id: 's2-a', thread: 'sub-2' }),
  ];
  // 4 steps over 12s => 3s each: [0,3), [3,6), [6,9), [9,12)
  const timeline = buildTimelapseTimeline(
    frames,
    agents,
    'main',
    defaultTimelapseSettings,
  );

  // At t=1s: only Main has captured and is active; sub-1 and sub-2 are waiting.
  const at1 = sampleGridFrameState(timeline, 1, agents);
  assert.deepEqual(
    at1.map((tile) => ({
      id: tile.agent.id,
      stepId: tile.step?.entry.id ?? null,
      active: tile.active,
    })),
    [
      { id: 'main', stepId: 'm1', active: true },
      { id: 'sub-1', stepId: null, active: false },
      { id: 'sub-2', stepId: null, active: false },
    ],
  );

  // At t=4s: Main holds m1 (inactive), sub-1 advances to s1-a (active), sub-2 still waiting.
  const at4 = sampleGridFrameState(timeline, 4, agents);
  assert.deepEqual(
    at4.map((tile) => ({
      id: tile.agent.id,
      stepId: tile.step?.entry.id ?? null,
      active: tile.active,
    })),
    [
      { id: 'main', stepId: 'm1', active: false },
      { id: 'sub-1', stepId: 's1-a', active: true },
      { id: 'sub-2', stepId: null, active: false },
    ],
  );

  // At t=7s: Main advances to m2 (active), sub-1 holds s1-a (inactive), sub-2 still waiting.
  const at7 = sampleGridFrameState(timeline, 7, agents);
  assert.deepEqual(
    at7.map((tile) => ({
      id: tile.agent.id,
      stepId: tile.step?.entry.id ?? null,
      active: tile.active,
    })),
    [
      { id: 'main', stepId: 'm2', active: true },
      { id: 'sub-1', stepId: 's1-a', active: false },
      { id: 'sub-2', stepId: null, active: false },
    ],
  );

  // At t=10s (and looped t=22s): Main holds m2, sub-1 holds s1-a, sub-2 is active on s2-a.
  const at10 = sampleGridFrameState(timeline, 10, agents);
  const atLooped = sampleGridFrameState(timeline, 22, agents);
  assert.deepEqual(atLooped, at10);
  assert.deepEqual(
    at10.map((tile) => ({
      id: tile.agent.id,
      stepId: tile.step?.entry.id ?? null,
      active: tile.active,
    })),
    [
      { id: 'main', stepId: 'm2', active: false },
      { id: 'sub-1', stepId: 's1-a', active: false },
      { id: 'sub-2', stepId: 's2-a', active: true },
    ],
  );

  // Empty timeline yields quiet waiting tiles for every agent.
  const emptyTimeline = buildTimelapseTimeline(
    [],
    agents,
    'main',
    defaultTimelapseSettings,
  );
  assert.deepEqual(
    sampleGridFrameState(emptyTimeline, 1, agents).map((tile) => ({
      step: tile.step,
      active: tile.active,
    })),
    [
      { step: null, active: false },
      { step: null, active: false },
      { step: null, active: false },
    ],
  );

  // Intro & outro title cards mark no tile as active.
  const withCards = buildTimelapseTimeline(frames, agents, 'main', {
    ...defaultTimelapseSettings,
    titleCards: true,
  });
  const introTiles = sampleGridFrameState(withCards, 0.2, agents);
  assert.equal(
    introTiles.every((tile) => tile.step === null && !tile.active),
    true,
  );
  const outroTiles = sampleGridFrameState(
    withCards,
    withCards.totalDurationSec - 0.1,
    agents,
  );
  assert.deepEqual(
    outroTiles.map((tile) => ({
      stepId: tile.step?.entry.id ?? null,
      active: tile.active,
    })),
    [
      { stepId: 'm2', active: false },
      { stepId: 's1-a', active: false },
      { stepId: 's2-a', active: false },
    ],
  );
});
