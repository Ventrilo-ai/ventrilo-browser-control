// Pure Timelapse Studio model: aspect ratio specs, timeline assembly,
// export frame budget, organic Bezier pointer motion through recorded input
// points, and deterministic time-based camera sampling.
import type { HistoryEntry } from '../../../src/monitor/index.ts';
import { actionOn, reachedPoints, type TapeAction } from '../marker.ts';
import { stepTitle } from '../player.ts';

export type TimelapseRatio = '16:9' | '9:16' | '1:1';
export type TimelapseTheme = 'dark' | 'light';
export type TimelapseDuration = 6 | 12 | 20;
export type TimelapseExportFormat = 'mp4' | 'gif';
export type TimelapseLayoutMode = 'single' | 'grid';

export interface TimelapseGridLayout {
  readonly cols: number;
  readonly rows: number;
}

/**
 * Computes responsive grid dimensions for a Security Cam wall of `count`
 * agents. Landscape (`16:9`) and square (`1:1`) prefer wider rows; vertical
 * (`9:16`) swaps `cols` and `rows` whenever `cols > rows` for portrait feeds.
 */
export function gridDimensions(
  count: number,
  ratio: TimelapseRatio,
): TimelapseGridLayout {
  const n = Number.isFinite(count) ? Math.max(1, Math.floor(count)) : 1;
  let cols: number;
  let rows: number;
  if (n <= 1) {
    cols = 1;
    rows = 1;
  } else if (n === 2) {
    cols = 2;
    rows = 1;
  } else if (n <= 4) {
    cols = 2;
    rows = 2;
  } else if (n <= 6) {
    cols = 3;
    rows = 2;
  } else if (n <= 9) {
    cols = 3;
    rows = 3;
  } else if (n <= 12) {
    cols = 4;
    rows = 3;
  } else if (n <= 16) {
    cols = 4;
    rows = 4;
  } else {
    cols = Math.ceil(Math.sqrt(n));
    rows = Math.ceil(n / cols);
  }
  if (ratio === '9:16' && cols > rows) {
    return { cols: rows, rows: cols };
  }
  return { cols, rows };
}

export interface RatioSpec {
  readonly id: TimelapseRatio;
  readonly label: string;
  readonly platforms: string;
  readonly width: number;
  readonly height: number;
  readonly aspect: number;
  /** Preview max CSS width in pixels inside the studio stage. */
  readonly previewMaxWidth: number;
}

export const ratioSpecs: Readonly<Record<TimelapseRatio, RatioSpec>> = {
  '16:9': {
    id: '16:9',
    label: '16:9',
    platforms: 'X · YouTube',
    width: 1920,
    height: 1080,
    aspect: 16 / 9,
    previewMaxWidth: 820,
  },
  '9:16': {
    id: '9:16',
    label: '9:16',
    platforms: 'TikTok · Reels',
    width: 1080,
    height: 1920,
    aspect: 9 / 16,
    previewMaxWidth: 270,
  },
  '1:1': {
    id: '1:1',
    label: '1:1',
    platforms: 'LinkedIn · Instagram',
    width: 1080,
    height: 1080,
    aspect: 1,
    previewMaxWidth: 460,
  },
};

export const ratioList: readonly RatioSpec[] = [
  ratioSpecs['16:9'],
  ratioSpecs['9:16'],
  ratioSpecs['1:1'],
];

export function exportFps(format: TimelapseExportFormat): number {
  return format === 'mp4' ? 30 : 12;
}

export interface TimelapseSettings {
  readonly ratio: TimelapseRatio;
  readonly durationSeconds: TimelapseDuration;
  readonly theme: TimelapseTheme;
  readonly titleCards: boolean;
  readonly skippedIds: readonly string[];
}

export const defaultTimelapseSettings: TimelapseSettings = {
  ratio: '16:9',
  durationSeconds: 12,
  theme: 'dark',
  titleCards: false,
  skippedIds: [],
};

export interface TimelapseAgent {
  readonly id: string;
  readonly name: string;
  readonly role: 'main' | 'sub';
  readonly accent: string;
}

const mainAgentAccent = '#a78bfa';

const subAgentPalette = [
  '#2dd4bf',
  '#fb7185',
  '#fbbf24',
  '#34d399',
  '#60a5fa',
  '#e879f9',
  '#fb923c',
  '#38bdf8',
] as const;

export interface TimelapseAgentSource {
  readonly chat: {
    readonly id: string;
    readonly firstAt?: number | undefined;
    readonly createdRevision?: number | undefined;
  };
  readonly agent: { readonly name: string };
}

function compareIds(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareSubAgentSources(
  a: TimelapseAgentSource,
  b: TimelapseAgentSource,
): number {
  const firstDiff = (a.chat.firstAt ?? 0) - (b.chat.firstAt ?? 0);
  if (firstDiff !== 0) return firstDiff;
  const revisionDiff =
    (a.chat.createdRevision ?? 0) - (b.chat.createdRevision ?? 0);
  if (revisionDiff !== 0) return revisionDiff;
  return compareIds(a.chat.id, b.chat.id);
}

/**
 * Orders and labels agents identically to Security Cam: `Main` first with the
 * violet slot, followed by sub-agents sorted by `firstAt ASC, createdRevision
 * ASC, id ASC` labeled `Agent 1`..`Agent N` across the 8 vibrant sub-agent hues.
 */
export function buildTimelapseAgents(
  main: TimelapseAgentSource,
  agents: readonly TimelapseAgentSource[] | null,
): readonly TimelapseAgent[] {
  const list = agents !== null && agents.length > 0 ? agents : [main];
  const mainEntry =
    list.find((entry) => entry.chat.id === main.chat.id) ?? main;
  const subs = list
    .filter((entry) => entry.chat.id !== mainEntry.chat.id)
    .toSorted(compareSubAgentSources);

  const built: TimelapseAgent[] = [
    {
      id: mainEntry.chat.id,
      name: 'Main',
      role: 'main',
      accent: mainAgentAccent,
    },
  ];
  for (let index = 0; index < subs.length; index++) {
    const sub = subs[index];
    if (sub === undefined) continue;
    built.push({
      id: sub.chat.id,
      name: `Agent ${String(index + 1)}`,
      role: 'sub',
      accent: subAgentPalette[index % subAgentPalette.length] ?? '#2dd4bf',
    });
  }
  return built;
}

export interface TimelapseStep {
  readonly entry: HistoryEntry;
  readonly agentName: string;
  readonly agentAccent: string;
  readonly title: string;
  readonly action: TapeAction | null;
}

export interface TimelapseStepSegment {
  readonly kind: 'step';
  readonly key: string;
  readonly step: TimelapseStep;
  readonly stepIndex: number;
  readonly startSec: number;
  readonly endSec: number;
}

export type TimelapseSegment =
  | {
      readonly kind: 'intro';
      readonly key: 'intro';
      readonly startSec: number;
      readonly endSec: number;
    }
  | TimelapseStepSegment
  | {
      readonly kind: 'outro';
      readonly key: 'outro';
      readonly startSec: number;
      readonly endSec: number;
    };

export interface TimelapseTimeline {
  readonly segments: readonly TimelapseSegment[];
  readonly stepSegments: readonly TimelapseStepSegment[];
  readonly allSteps: readonly TimelapseStep[];
  readonly includedSteps: readonly TimelapseStep[];
  readonly bodyDurationSec: number;
  readonly totalDurationSec: number;
  /** Observed elapsed seconds between first and last included step, or null if not establishable. */
  readonly realSpanSeconds: number | null;
}

export interface ExportFrameBudget {
  readonly fps: number;
  readonly totalFrames: number;
  readonly bodyFrames: number;
  readonly omittedStepCount: number;
}

function toTimelapseStep(
  entry: HistoryEntry,
  allFrames: readonly HistoryEntry[],
  agents: readonly TimelapseAgent[],
  mainId: string,
): TimelapseStep {
  const owner = agents.find((agent) => agent.id === entry.thread) ??
    agents.find((agent) => agent.id === mainId) ??
    agents[0] ?? {
      id: mainId,
      name: 'Agent',
      role: 'main' as const,
      accent: '#a78bfa',
    };
  return {
    entry,
    agentName: owner.name,
    agentAccent: owner.accent,
    title: stepTitle(entry),
    action: actionOn(allFrames, entry),
  };
}

function realSpan(frames: readonly HistoryEntry[]): number | null {
  if (frames.length < 2) return null;
  const first = frames[0];
  const last = frames.at(-1);
  if (first === undefined || last === undefined) return null;
  const elapsedMs = last.observedAt - first.observedAt;
  if (elapsedMs <= 0) return null;
  return Math.max(1, Math.round(elapsedMs / 1000));
}

/**
 * Builds the chronological timelapse timeline from a task's loaded frames,
 * preserving each step's agent attribution and honoring skipped steps.
 */
export function buildTimelapseTimeline(
  frames: readonly HistoryEntry[],
  agents: readonly TimelapseAgent[],
  mainId: string,
  settings: TimelapseSettings,
): TimelapseTimeline {
  const allSteps = frames.map((entry) =>
    toTimelapseStep(entry, frames, agents, mainId),
  );
  const skipped = new Set(settings.skippedIds);

  let includedSteps = allSteps.filter((step) => !skipped.has(step.entry.id));
  if (includedSteps.length === 0 && allSteps[0] !== undefined) {
    includedSteps = [allSteps[0]];
  }

  const targetTotal = settings.durationSeconds;
  const introDur = settings.titleCards ? Math.min(1.25, targetTotal * 0.13) : 0;
  const outroDur = settings.titleCards ? Math.min(1.5, targetTotal * 0.15) : 0;
  const bodyDur = Math.max(2, targetTotal - introDur - outroDur);

  const segments: TimelapseSegment[] = [];
  const stepSegments: TimelapseStepSegment[] = [];
  let cursor = 0;

  if (settings.titleCards) {
    segments.push({
      kind: 'intro',
      key: 'intro',
      startSec: cursor,
      endSec: cursor + introDur,
    });
    cursor += introDur;
  }

  if (includedSteps.length > 0) {
    const stepDur = bodyDur / includedSteps.length;
    includedSteps.forEach((step, index) => {
      const seg: TimelapseStepSegment = {
        kind: 'step',
        key: step.entry.id,
        step,
        stepIndex: index,
        startSec: cursor,
        endSec: cursor + stepDur,
      };
      segments.push(seg);
      stepSegments.push(seg);
      cursor += stepDur;
    });
  }

  if (settings.titleCards) {
    segments.push({
      kind: 'outro',
      key: 'outro',
      startSec: cursor,
      endSec: cursor + outroDur,
    });
    cursor += outroDur;
  }

  const totalDurationSec = cursor > 0 ? cursor : targetTotal;
  const span = realSpan(
    includedSteps.length > 0 ? includedSteps.map((step) => step.entry) : frames,
  );

  return {
    segments,
    stepSegments,
    allSteps,
    includedSteps,
    bodyDurationSec: bodyDur,
    totalDurationSec,
    realSpanSeconds: span,
  };
}

/**
 * Returns the exact midpoint timestamps sampled by the MP4 and GIF exporters
 * so frames always land strictly inside output intervals rather than on
 * floating-point segment boundaries.
 */
export function exportSampleTimestamps(
  totalDurationSec: number,
  fps: number,
): readonly number[] {
  const totalFrames = Math.max(1, Math.round(totalDurationSec * fps));
  const maxTime = Math.max(0, totalDurationSec - 1e-6);
  const timestamps: number[] = [];
  for (let i = 0; i < totalFrames; i++) {
    timestamps.push(Math.min(maxTime, (i + 0.5) / fps));
  }
  return timestamps;
}

/**
 * Computes how many frames the selected export format produces and how many
 * included steps receive zero frames using the exact same sample timestamps
 * the exporter renders.
 */
export function exportFrameBudget(
  timeline: TimelapseTimeline,
  format: TimelapseExportFormat,
): ExportFrameBudget {
  const fps = exportFps(format);
  const timestamps = exportSampleTimestamps(timeline.totalDurationSec, fps);
  const visitedStepIds = new Set<string>();
  let bodyFrames = 0;
  for (const ts of timestamps) {
    const sampled = sampleTimelapseFrame({
      timeline,
      ratio: '16:9',
      sizeOf: () => undefined,
      elapsedSec: ts,
    });
    if (sampled.segment?.kind === 'step') {
      bodyFrames++;
      visitedStepIds.add(sampled.segment.step.entry.id);
    }
  }
  const omittedStepCount = Math.max(
    0,
    timeline.includedSteps.length - visitedStepIds.size,
  );
  return {
    fps,
    totalFrames: timestamps.length,
    bodyFrames,
    omittedStepCount,
  };
}

export interface Point2D {
  /** X coordinate in 0..100 percentage of image width. */
  readonly x: number;
  /** Y coordinate in 0..100 percentage of image height. */
  readonly y: number;
}

export interface CameraPose {
  readonly scale: number;
  /** Pan offset in percentage of viewport width (-50..50). */
  readonly tx: number;
  /** Pan offset in percentage of viewport height (-50..50). */
  readonly ty: number;
}

export const wideCamera: CameraPose = { scale: 1, tx: 0, ty: 0 };

export interface NormalizedTarget {
  /** Framing center X in 0..100 percentage of image width. */
  readonly x: number;
  /** Framing center Y in 0..100 percentage of image height. */
  readonly y: number;
  /** Bounding span width in 0..100 percentage of image width. */
  readonly widthPct: number;
  /** Bounding span height in 0..100 percentage of image height. */
  readonly heightPct: number;
}

/**
 * Returns every confirmed in-bounds action point in exact 0..100 image
 * percentage coordinates, preserving order without shifting or clamping points.
 */
export function resolveActionPoints(
  action: TapeAction | null,
  imageWidth: number,
  imageHeight: number,
): readonly Point2D[] {
  if (action === null || imageWidth <= 0 || imageHeight <= 0) return [];
  return reachedPoints(action, imageWidth, imageHeight).map((pt) => ({
    x: (pt.x * 100) / imageWidth,
    y: (pt.y * 100) / imageHeight,
  }));
}

/**
 * Computes framing bounds (center + span) from confirmed action points for
 * camera framing only — never used as the pointer press destination.
 */
export function resolveCameraFocus(
  points: readonly Point2D[],
): NormalizedTarget | null {
  const first = points[0];
  if (first === undefined) return null;
  let minX = first.x;
  let maxX = first.x;
  let minY = first.y;
  let maxY = first.y;
  for (const pt of points) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }
  return {
    x: (minX + maxX) * 0.5,
    y: (minY + maxY) * 0.5,
    widthPct: Math.min(100, Math.max(6, maxX - minX)),
    heightPct: Math.min(100, Math.max(6, maxY - minY)),
  };
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * Tasteful, context-preserving Smart Camera Shot Planner:
 * - Holds clean 1.0x wide framing for `see_page` / scroll overviews or wide
 *   multi-point actions so rows and context are never clipped offscreen.
 * - Applies subtle 1.10x-1.16x focus only on compact precision clicks/inputs,
 *   edge-clamped so neither page borders nor the Ventrilo pointer badge clip.
 */
export function planCameraShot(params: {
  readonly target: NormalizedTarget | null;
  readonly operation: string;
  readonly ratio: TimelapseRatio;
}): CameraPose {
  const { target, operation, ratio } = params;
  if (target === null) return wideCamera;
  if (
    operation === 'see_page' ||
    operation === 'scroll' ||
    operation === 'navigate_tab' ||
    operation === 'open_link'
  )
    return wideCamera;
  if (target.widthPct > 44 || target.heightPct > 32) return wideCamera;

  const safeScaleX = 92 / Math.max(20, target.widthPct + 34);
  const safeScaleY = 92 / Math.max(20, target.heightPct + 34);
  const cap = ratio === '9:16' ? 1.12 : 1.16;
  const desired = target.widthPct < 18 ? cap : 1.1;
  const scale = Math.max(1, Math.min(desired, safeScaleX, safeScaleY));
  if (scale < 1.04) return wideCamera;

  const maxOffset = (50 * (scale - 1)) / scale;
  const tx = Math.max(-maxOffset, Math.min(maxOffset, (50 - target.x) * 0.6));
  const ty = Math.max(-maxOffset, Math.min(maxOffset, (50 - target.y) * 0.6));
  const screenX = 50 + (target.x + tx - 50) * scale;
  const screenY = 50 + (target.y + ty - 50) * scale;
  if (screenX > 91 || screenY > 87 || screenX < 5 || screenY < 5)
    return wideCamera;
  return { scale, tx, ty };
}

export interface FrameDimensions {
  readonly width: number;
  readonly height: number;
}

export interface SampledTimelapseFrame {
  readonly segment: TimelapseSegment | null;
  readonly displaySegment: TimelapseStepSegment | null;
  readonly previousStep: TimelapseStep | null;
  readonly localProgress: number;
  readonly camera: CameraPose;
}

function plannedPoseForStep(
  step: TimelapseStep | null,
  sizeOf: (entryId: string) => FrameDimensions | undefined,
  ratio: TimelapseRatio,
): CameraPose {
  if (step === null) return wideCamera;
  const size = sizeOf(step.entry.id);
  if (size === undefined) return wideCamera;
  const points = resolveActionPoints(step.action, size.width, size.height);
  const focus = resolveCameraFocus(points);
  return planCameraShot({
    target: focus,
    operation: step.action?.operation ?? step.entry.operation,
    ratio,
  });
}

function lerpPose(a: CameraPose, b: CameraPose, t: number): CameraPose {
  const u = clamp01(t);
  const smooth = u * u * (3 - 2 * u);
  return {
    scale: a.scale + (b.scale - a.scale) * smooth,
    tx: a.tx + (b.tx - a.tx) * smooth,
    ty: a.ty + (b.ty - a.ty) * smooth,
  };
}

function normalizeElapsedSec(
  timeline: TimelapseTimeline,
  elapsedSec: number,
): number {
  return timeline.totalDurationSec > 0
    ? ((elapsedSec % timeline.totalDurationSec) + timeline.totalDurationSec) %
        timeline.totalDurationSec
    : 0;
}

/**
 * Pure time-based frame sampler shared by live preview, MP4 export, and GIF
 * export. Identical timestamps always yield the identical segment and camera
 * pose regardless of seeks, loops, or playback frame rate.
 */
export function sampleTimelapseFrame(params: {
  readonly timeline: TimelapseTimeline;
  readonly ratio: TimelapseRatio;
  readonly sizeOf: (entryId: string) => FrameDimensions | undefined;
  readonly elapsedSec: number;
}): SampledTimelapseFrame {
  const { timeline, ratio, sizeOf, elapsedSec } = params;
  const first = timeline.segments[0];
  if (first === undefined) {
    return {
      segment: null,
      displaySegment: null,
      previousStep: null,
      localProgress: 0,
      camera: wideCamera,
    };
  }
  const clamped = normalizeElapsedSec(timeline, elapsedSec);
  const segment =
    timeline.segments.find(
      (seg) => clamped >= seg.startSec && clamped < seg.endSec,
    ) ??
    timeline.segments.at(-1) ??
    first;
  const span = Math.max(0.001, segment.endSec - segment.startSec);
  const localProgress = clamp01((clamped - segment.startSec) / span);

  let displaySegment: TimelapseStepSegment | null;
  if (segment.kind === 'step') displaySegment = segment;
  else if (segment.kind === 'intro')
    displaySegment = timeline.stepSegments[0] ?? null;
  else displaySegment = timeline.stepSegments.at(-1) ?? null;

  const previousStep =
    displaySegment !== null && displaySegment.stepIndex > 0
      ? (timeline.stepSegments[displaySegment.stepIndex - 1]?.step ?? null)
      : null;

  if (segment.kind !== 'step') {
    return {
      segment,
      displaySegment,
      previousStep,
      localProgress,
      camera: wideCamera,
    };
  }

  const targetPose = plannedPoseForStep(segment.step, sizeOf, ratio);
  const fromPose =
    previousStep !== null
      ? plannedPoseForStep(previousStep, sizeOf, ratio)
      : wideCamera;
  const transitionSec = Math.min(0.32, span * 0.45);
  const segElapsed = clamped - segment.startSec;
  const camera =
    transitionSec > 0 && segElapsed < transitionSec
      ? lerpPose(fromPose, targetPose, segElapsed / transitionSec)
      : targetPose;

  return {
    segment,
    displaySegment,
    previousStep,
    localProgress,
    camera,
  };
}

export interface GridTileState {
  readonly agent: TimelapseAgent;
  readonly step: TimelapseStep | null;
  readonly active: boolean;
}

/**
 * Samples the Security Cam wall state at `elapsedSec`: each agent tile holds
 * its latest captured step at or before `elapsedSec` (or `null` before its
 * first capture), and only the tile whose step is currently advancing is marked
 * `active`.
 */
export function sampleGridFrameState(
  timeline: TimelapseTimeline,
  elapsedSec: number,
  agents: readonly TimelapseAgent[],
): readonly GridTileState[] {
  if (timeline.segments.length === 0 || agents.length === 0) {
    return agents.map((agent) => ({ agent, step: null, active: false }));
  }
  const clamped = normalizeElapsedSec(timeline, elapsedSec);
  const sampled = sampleTimelapseFrame({
    timeline,
    ratio: '16:9',
    sizeOf: () => undefined,
    elapsedSec: clamped,
  });
  const activeStep =
    sampled.segment?.kind === 'step' ? sampled.segment.step : null;

  const knownIds = new Set(agents.map((agent) => agent.id));
  const mainId = agents.find((agent) => agent.role === 'main')?.id ?? null;
  const latestByAgent = new Map<string, TimelapseStep>();
  for (const seg of timeline.stepSegments) {
    if (seg.startSec > clamped) break;
    const thread = seg.step.entry.thread;
    const ownerId = knownIds.has(thread) ? thread : mainId;
    if (ownerId !== null && knownIds.has(ownerId)) {
      latestByAgent.set(ownerId, seg.step);
    }
  }

  return agents.map((agent) => {
    const step = latestByAgent.get(agent.id) ?? null;
    return {
      agent,
      step,
      active:
        activeStep !== null &&
        step !== null &&
        activeStep.entry.id === step.entry.id,
    };
  });
}

/** Human-like pointer velocity curve: gentle takeoff, silky long deceleration. */
export function easeHumanPointer(t: number): number {
  const x = clamp01(t);
  const smooth = x * x * (3 - 2 * x);
  const settle = 1 - Math.pow(1 - x, 3.4);
  return smooth * 0.42 + settle * 0.58;
}

export interface PointerSample {
  /** Position in 0..100 percentage of image dimensions. */
  readonly x: number;
  readonly y: number;
  /** Exact recorded target point for the current click ripple. */
  readonly targetX: number;
  readonly targetY: number;
  /** Subtle velocity-driven banking tilt in degrees. */
  readonly tiltDeg: number;
  /** Continuous spring press-and-release body scale. */
  readonly pressScale: number;
  /** Normalized 0..1 progress of click ripple (null before click). */
  readonly rippleProgress: number | null;
}

/**
 * Samples the organic quadratic Bezier pointer arc, velocity-driven tilt,
 * spring click press, and ripple progress at `localProgress` (0..1) of a step.
 */
export function samplePointerArc(params: {
  readonly from: Point2D;
  readonly to: Point2D;
  readonly localProgress: number;
  readonly arcSign: -1 | 1;
}): PointerSample {
  const { from, to, localProgress, arcSign } = params;
  const p = clamp01(localProgress);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);

  const travelEnd = Math.min(0.5, Math.max(0.28, 0.26 + dist * 0.0032));
  const rawT = Math.min(1, p / travelEnd);
  const u = easeHumanPointer(rawT);

  const bow = Math.min(12, dist * 0.19) * arcSign;
  const nx = dist > 0.5 ? -dy / dist : 0;
  const ny = dist > 0.5 ? dx / dist : 0;
  const ctrlX = (from.x + to.x) * 0.5 + nx * bow;
  const ctrlY = (from.y + to.y) * 0.5 + ny * bow;

  const inv = 1 - u;
  let x = inv * inv * from.x + 2 * inv * u * ctrlX + u * u * to.x;
  let y = inv * inv * from.y + 2 * inv * u * ctrlY + u * u * to.y;

  if (rawT >= 1) {
    const restT = (p - travelEnd) / Math.max(0.01, 1 - travelEnd);
    x += Math.sin(restT * Math.PI * 1.4) * 0.22;
    y += Math.cos(restT * Math.PI * 1.2) * 0.18;
  }

  const glideSpeed = rawT < 1 ? Math.sin(rawT * Math.PI) : 0;
  const tiltDeg = Math.max(-7, Math.min(7, (dx / 45) * 6.5)) * glideSpeed;

  const clickStart = travelEnd + 0.02;
  const clickDur = 0.22;
  let pressScale = 1;
  if (p >= clickStart && p <= clickStart + clickDur) {
    const cp = (p - clickStart) / clickDur;
    pressScale =
      cp < 0.65
        ? 1 - 0.15 * Math.sin((cp / 0.65) * Math.PI)
        : 1 + 0.025 * Math.sin(((cp - 0.65) / 0.35) * Math.PI);
  }

  const rippleStart = clickStart + 0.03;
  const rippleDur = 0.44;
  const rippleProgress =
    p >= rippleStart && p <= rippleStart + rippleDur
      ? (p - rippleStart) / rippleDur
      : null;

  return {
    x,
    y,
    targetX: to.x,
    targetY: to.y,
    tiltDeg,
    pressScale,
    rippleProgress,
  };
}

/**
 * Drives the pointer across one or more confirmed action points in sequence
 * (e.g. multi-field `write_fields` or `click_sequence`) so every press and
 * ripple lands on an actual recorded coordinate.
 */
export function sampleActionPointer(params: {
  readonly from: Point2D;
  readonly points: readonly Point2D[];
  readonly localProgress: number;
  readonly arcSign: -1 | 1;
}): PointerSample | null {
  const { from, points, localProgress, arcSign } = params;
  if (points.length === 0) return null;
  const p = clamp01(localProgress);
  const count = points.length;
  const rawIdx = Math.min(count - 1, Math.floor(p * count));
  const subProgress = p * count - rawIdx;
  const to = points[rawIdx];
  if (to === undefined) return null;
  const start = rawIdx === 0 ? from : (points[rawIdx - 1] ?? from);
  const flippedSign: -1 | 1 = arcSign === 1 ? -1 : 1;
  const subSign: -1 | 1 = rawIdx % 2 === 0 ? arcSign : flippedSign;
  return samplePointerArc({
    from: start,
    to,
    localProgress: subProgress,
    arcSign: subSign,
  });
}

/** Midpoint timestamp for a given step in the timeline, or null if skipped. */
export function stepMidpointSec(
  timeline: TimelapseTimeline,
  entryId: string,
): number | null {
  const seg = timeline.stepSegments.find(
    (item) => item.step.entry.id === entryId,
  );
  return seg === undefined ? null : (seg.startSec + seg.endSec) * 0.5;
}

/** Clean, filesystem-safe filename for exported timelapses. */
export function timelapseFilename(
  task: string,
  ratio: TimelapseRatio,
  format: TimelapseExportFormat,
): string {
  const slug = Array.from(
    task
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/gu, ''),
  )
    .slice(0, 44)
    .join('')
    .replace(/-+$/u, '');
  const base = slug === '' ? 'ventrilo-session' : slug;
  return `${base}-${ratio.replace(':', 'x')}.${format}`;
}

export function formatTimecode(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const mins = Math.floor(clamped / 60);
  const secs = Math.floor(clamped % 60);
  const tenths = Math.floor((clamped % 1) * 10);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(tenths)}`;
}
