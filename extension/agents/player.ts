// The task player's rules: words for each step, its clock text, where
// playback stands and how each control moves it, and the progress bar's
// geometry. Pure, so the view and its tests share one definition.
import type { HistoryEntry, MonitorAction } from '../../src/monitor/index.ts';
import { describeActivity } from '../agent-activity.ts';
import { byteSize } from './byte-size.ts';
import type { TapeAction } from './marker.ts';
import { hostOf, type TaskStatus } from './team.ts';

/** How long replay shows each step. */
export const playStepMs = 1000;
/** Budget for one calm loop of an in-flight pointer animation. */
export const inFlightPointerMs = 3200;
/** Beyond this many steps the progress bar is drawn without its points. */
export const maxMarkedSteps = 60;

/**
 * Badge text when a step or overlaid action did not complete; null for
 * completed or still-running work. Uses `'Outcome unknown'` for uncertain
 * outcomes and reserves `'Stopped early'` for multi-point actions with a known
 * partial stop (`0 < failedFrom < points.length`).
 */
export function incompleteStatusLabel(
  status: HistoryEntry['status'],
  action: MonitorAction | TapeAction | null,
): string | null {
  if (status === 'completed' || status === 'running') return null;
  if (status === 'unknown') return 'Outcome unknown';
  if (
    action !== null &&
    action.points.length > 1 &&
    action.failedFrom !== undefined &&
    action.failedFrom > 0 &&
    action.failedFrom < action.points.length
  )
    return 'Stopped early';
  return 'Didn’t complete';
}

/** Caption text shown in the docked bar while an action is still in flight. */
export function inFlightCaption(action: TapeAction): string {
  const label = describeActivity(action.operation);
  if (action.operation === 'write_fields' && action.points.length > 1)
    return `${label} (${String(action.points.length)} fields)…`;
  return `${label}…`;
}

/**
 * Replay hint shown in the docked bar when a later step's action is overlaid
 * on the current screenshot: explains a multi-field form fill before its values
 * appear, or names an overlaid action that did not complete. Uses `Next:` only
 * when that action is the immediate next replay step.
 */
export function nextActionHint(
  action: TapeAction | null,
  immediate = true,
): string | null {
  if (action === null || action.status === 'running') return null;
  const prefix = immediate ? 'Next' : 'Later on this page';
  if (action.operation === 'write_fields' && action.points.length > 1)
    return `${prefix}: ${describeActivity(action.operation)} (${String(action.points.length)} fields)`;
  if (action.status === 'failed' || action.status === 'unknown')
    return `${prefix}: ${describeActivity(action.operation)}`;
  return null;
}

/** The step's short name: the agent's own, or the operation in plain words. */
export function stepTitle(entry: HistoryEntry): string {
  return entry.caption_title ?? describeActivity(entry.operation);
}

export function pageIssueLabel(entry: HistoryEntry): string | null {
  const code = entry.response_status;
  if (code === undefined || code < 400) return null;
  if (code === 404) return '404 Not found';
  if (code === 429) return '429 Rate limited';
  if (code === 403) return '403 Forbidden';
  return `HTTP ${String(code)}`;
}

const controlDisplayChars = /[\p{Cc}\p{Bidi_Control}]/gu;

/** Long names keep their start and their extension, so the caption fits. */
function shortName(name: string): string {
  const safe = name.replace(controlDisplayChars, '');
  const characters = Array.from(safe);
  if (characters.length <= 48) return safe;
  return `${characters.slice(0, 30).join('')}…${characters.slice(-17).join('')}`;
}

/**
 * One sentence for the step: the agent's own, or what it did and where. An
 * attachment step always leads with the file it used, whatever the agent says.
 */
export function stepCaption(entry: HistoryEntry): string {
  const file = entry.attached_file;
  const named =
    file === null
      ? null
      : `File: ${shortName(file.file_name)} (${byteSize(file.size_bytes)})`;
  const parts = [named, pageIssueLabel(entry)];
  if (entry.caption !== null) parts.push(entry.caption);
  else {
    if (named === null) parts.push(describeActivity(entry.operation));
    parts.push(entry.title || hostOf(entry.url));
  }
  return parts.filter(Boolean).join(' · ');
}

/** The time of day, after the date when it is not today. */
export function clockTime(at: number, now: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  });
  if (date.toDateString() === new Date(now).toDateString()) return time;
  const day = date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
  return `${day}, ${time}`;
}

/**
 * Where playback stands. `follow` shows the newest step and moves with new
 * ones. The others name a step: `hold` stays there after the person picked it,
 * `play` replays forward from it and `pause` freezes it, dimmed.
 */
export type Position =
  | { readonly kind: 'follow' }
  | { readonly kind: 'hold' | 'play' | 'pause'; readonly at: string };

export const follow: Position = { kind: 'follow' };

/** The position as it applies to `frames`: a step no longer loaded follows. */
export function placed(
  position: Position,
  frames: readonly HistoryEntry[],
): Position {
  return position.kind !== 'follow' &&
    !frames.some((frame) => frame.id === position.at)
    ? follow
    : position;
}

/** The shown step's index in `frames`; -1 when there is none. */
export function indexOf(
  position: Position,
  frames: readonly HistoryEntry[],
): number {
  const place = placed(position, frames);
  return place.kind === 'follow'
    ? frames.length - 1
    : frames.findIndex((frame) => frame.id === place.at);
}

/**
 * The steps to play: the loaded ones, then the task's own latest screenshot
 * while they have not caught up with it (it is known before they load), so
 * the player and the Activity list always count the same steps.
 */
export function withLatest(
  frames: readonly HistoryEntry[],
  latest: HistoryEntry | null,
): readonly HistoryEntry[] {
  const last = frames.at(-1);
  return latest === null ||
    (last !== undefined && latest.observedAt <= last.observedAt)
    ? frames
    : [...frames, latest];
}

/**
 * One agent's steps among its task's. A listed sub agent's are the ones its
 * own stream produced. Every other step is the main agent's, so the steps of
 * sub agents the page does not list stay watchable there.
 */
export function stepsOf(
  frames: readonly HistoryEntry[],
  agent: string,
  subAgents: readonly string[],
): readonly HistoryEntry[] {
  return subAgents.includes(agent)
    ? frames.filter((frame) => frame.thread === agent)
    : frames.filter((frame) => !subAgents.includes(frame.thread));
}

/**
 * The agent a task's page opens on before the person picks one: the main
 * agent, unless it has no steps. A main agent that only directs its sub
 * agents would open on an empty player, so the page opens on the sub agent
 * that acted last.
 */
export function openingAgent(
  frames: readonly HistoryEntry[],
  main: string,
  subAgents: readonly string[],
): string {
  return stepsOf(frames, main, subAgents).length > 0
    ? main
    : (frames.at(-1)?.thread ?? main);
}

/** Picks a step: holds there, or follows when it is the newest. */
export function seekTo(
  frames: readonly HistoryEntry[],
  index: number,
): Position {
  const frame = frames[Math.min(Math.max(0, index), frames.length - 1)];
  if (frame === undefined || frame === frames.at(-1)) return follow;
  return { kind: 'hold', at: frame.id };
}

function reviewsHistory(previous: Position, next: Position): boolean {
  return (
    next.kind === 'hold' ||
    (next.kind === 'play' &&
      (previous.kind === 'follow' || previous.at !== next.at))
  );
}

export interface PlaybackPosition {
  readonly position: Position;
  readonly reviewedHistory: boolean;
}

/** Latched once a person selects an older step or starts historical replay. */
export function movePlayback(
  current: PlaybackPosition,
  position: Position,
  source: 'automatic' | 'control' = 'automatic',
): PlaybackPosition {
  if (position === current.position) return current;
  return {
    position,
    reviewedHistory:
      current.reviewedHistory ||
      (source === 'control' && reviewsHistory(current.position, position)),
  };
}

/** One step earlier or later, which also stops replay. */
export function stepBy(
  position: Position,
  frames: readonly HistoryEntry[],
  delta: -1 | 1,
): Position {
  if (frames.length === 0) return position;
  return seekTo(frames, indexOf(position, frames) + delta);
}

/**
 * Play or pause. Pausing freezes the shown step; a Live task following its
 * newest step pauses there. Play continues from the shown step. At the newest
 * step a Live task follows it again, and any other task replays from the
 * start: a quiet task that is still working acts like any other Idle task
 * until its next step makes it Live. Returns `position` itself when there is
 * nothing to do.
 */
export function toggle(
  position: Position,
  frames: readonly HistoryEntry[],
  status: TaskStatus,
): Position {
  const live = status === 'live';
  const place = placed(position, frames);
  const index = indexOf(place, frames);
  const frame = frames[index];
  if (frame === undefined) return position;
  if (place.kind === 'play') return { kind: 'pause', at: frame.id };
  const newest = index === frames.length - 1;
  if (place.kind === 'follow' && live) return { kind: 'pause', at: frame.id };
  if (!newest) return { kind: 'play', at: frame.id };
  if (live) return follow;
  const first = frames[0];
  return frames.length < 2 || first === undefined
    ? position
    : { kind: 'play', at: first.id };
}

/** Replay's next step; reaching the newest step follows it. */
export function advance(
  position: Position,
  frames: readonly HistoryEntry[],
): Position {
  if (position.kind !== 'play') return position;
  const next = seekTo(frames, indexOf(position, frames) + 1);
  return next.kind === 'follow' ? follow : { kind: 'play', at: next.at };
}

/** Whether `toggle` can do anything: pause a Live task, or replay steps. */
export function canToggle(count: number, status: TaskStatus): boolean {
  return count > (status === 'live' ? 0 : 1);
}

/** Moving forward on its own: replaying, or following a Live task. */
export function isActive(
  state: { readonly playing: boolean; readonly following: boolean },
  status: TaskStatus,
): boolean {
  return state.playing || (state.following && status === 'live');
}

/** "Step 4 of 128", or "No steps yet" when none is shown. */
export function stepCount(index: number, count: number): string {
  return index < 0 || index >= count
    ? 'No steps yet'
    : `Step ${String(index + 1)} of ${String(count)}`;
}

/** "8 steps", for a closed Activity list. */
export function stepTotal(count: number): string {
  return count === 1 ? '1 step' : `${String(count)} steps`;
}

/** "Step 4 of 128: Sorted results", for the progress bar's assistive text. */
export function stepPosition(
  index: number,
  frames: readonly HistoryEntry[],
): string {
  const frame = frames[index];
  const count = stepCount(index, frames.length);
  return frame === undefined ? count : `${count}: ${stepTitle(frame)}`;
}

/**
 * Where a step's point sits on the progress bar, from 0 to 1: the first step
 * at the start and the newest at the end. A lone step fills the bar.
 */
export function pointOf(index: number, count: number): number {
  if (count < 2) return count === 1 ? 1 : 0;
  return Math.min(1, Math.max(0, index / (count - 1)));
}

/** The step whose point is nearest `ratio` (0 to 1) along the bar. */
export function pointAt(ratio: number, count: number): number {
  if (count < 2) return 0;
  return Math.min(count - 1, Math.max(0, Math.round(ratio * (count - 1))));
}

/** The points drawn between the bar's ends; none while too dense to tell apart. */
export function stepMarks(count: number): readonly number[] {
  if (count < 3 || count > maxMarkedSteps) return [];
  return Array.from({ length: count - 2 }, (_, at) => pointOf(at + 1, count));
}

/** How far through its steps the task is at the shown one, as "Step 4 of 128" reads. */
export function playedFraction(index: number, count: number): number {
  return count === 0 ? 0 : (index + 1) / count;
}
