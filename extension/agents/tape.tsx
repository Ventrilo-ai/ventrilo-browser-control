// The task player: every saved screenshot of one task, oldest to newest, as a
// video-like player. It follows the newest step, holds a step the person
// picks, replays forward and pauses. `usePlayback` owns that position and is
// shared with the Activity list; `Player` draws it. The rules live in
// player.ts.
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type ReactElement,
} from 'react';
import type {
  HistoryEntry,
  HistoryPage,
  MonitorChat,
} from '../../src/monitor/index.ts';
import { AgentIcon } from './agent.tsx';
import {
  ChevronIcon,
  JumpToCurrentIcon,
  MaximizeIcon,
  PauseIcon,
  PlayIcon,
  RestoreIcon,
} from './icons.tsx';
import { markImageFailed, useImage, type ImageState } from './images.ts';
import {
  actionInFlight,
  actionOn,
  drawablePoints,
  failingPoints,
  reachedPoints,
  type TapeAction,
} from './marker.ts';
import {
  advance,
  canToggle,
  clockTime,
  follow,
  incompleteStatusLabel,
  indexOf,
  inFlightCaption,
  inFlightPointerMs,
  isActive,
  movePlayback,
  nextActionHint,
  placed,
  playStepMs,
  pointAt,
  pointOf,
  seekTo,
  stepBy,
  stepCaption,
  stepMarks,
  stepPosition,
  stepsOf,
  stepTitle,
  toggle,
  withLatest,
  type PlaybackPosition,
  type Position,
} from './player.ts';
import { Pointer } from './pointer.tsx';
import { useScreenshotFailure } from './preview.tsx';
import { maxFrames, mergeNewest, needsRefresh, type Reel } from './reel.ts';
import { StatusBadge } from './task-meta.tsx';
import type { Member } from './team.ts';

const emptyReel: Reel = {
  frames: [],
  before: null,
  loading: true,
  error: null,
};

export type ListHistory = (
  chat: string,
  before?: string,
) => Promise<HistoryPage>;

// The cause is logged for diagnosis; viewers see plain words.
function failure(cause: unknown): string {
  console.error(new Error('Screenshot history could not load.', { cause }));
  return 'Couldn’t load the screenshots.';
}

/** Loads newest-first pages into one chronological reel. */
async function loadReel(
  chat: string,
  list: ListHistory,
  current: () => boolean,
  update: (reel: Reel) => void,
): Promise<void> {
  let frames: HistoryEntry[] = [];
  let cursor: string | null = null;
  do {
    const page = await list(chat, cursor ?? undefined);
    if (!current()) return;
    frames = [...[...page.entries].reverse(), ...frames];
    cursor = page.before;
    update({
      frames,
      before: cursor,
      loading: cursor !== null && frames.length < maxFrames,
      error: null,
    });
  } while (cursor !== null && frames.length < maxFrames);
}

function useReel(
  chat: MonitorChat,
  list: ListHistory,
): { readonly reel: Reel; readonly reload: () => void } {
  const [reel, setReel] = useState<Reel>(emptyReel);
  const [reloads, setReloads] = useState(0);
  const reload = useCallback(() => {
    setReloads((value) => value + 1);
  }, []);
  const generation = useRef(0);
  const latest = chat.latestImage;
  useEffect(() => {
    const revision = ++generation.current;
    const current = (): boolean => revision === generation.current;
    const fail = (cause: unknown): void => {
      if (current())
        setReel((value) => ({
          ...value,
          loading: false,
          error: failure(cause),
        }));
    };
    setReel(emptyReel);
    void loadReel(chat.id, list, current, setReel).catch(fail);
    return () => {
      generation.current++;
    };
  }, [chat.id, list, reloads]);
  // A new capture arrived after the reel loaded, or a step's request ended
  // after its screenshot was listed: bring the reel up to date. `chat` is a new
  // object on each monitor refresh, which is when an ended request shows up.
  const settled = !reel.loading && reel.error === null;
  const stale = needsRefresh(reel.frames, latest);
  useEffect(() => {
    if (!settled || !stale) return undefined;
    const revision = generation.current;
    let active = true;
    void list(chat.id).then(
      (page) => {
        if (!active || revision !== generation.current) return;
        const merged = mergeNewest(reel, page);
        if (merged === null) reload();
        else setReel(merged);
      },
      (cause: unknown) => {
        if (active && revision === generation.current)
          setReel({ ...reel, error: failure(cause) });
      },
    );
    return () => {
      active = false;
    };
  }, [chat.id, list, settled, stale, chat, reel, reload]);
  return { reel, reload };
}

/** Every loaded step of a task and its sub agents, oldest to newest. */
export interface Steps {
  readonly frames: readonly HistoryEntry[];
  readonly loading: boolean;
  /** Plain words. */
  readonly error: string | null;
  /** Older steps are not loaded (the `maxFrames` cap). */
  readonly truncated: boolean;
  readonly reload: () => void;
}

/** One agent's steps among them, and where playback stands. */
export interface Playback extends Steps {
  /** The shown step; -1 when there is none. */
  readonly index: number;
  /** At the newest step and moving with new ones. */
  readonly following: boolean;
  readonly playing: boolean;
  readonly reviewedHistory: boolean;
  /** Explicitly paused, which dims the picture. */
  readonly paused: boolean;
  /** Holds at the step, or follows when it is the newest. */
  readonly seek: (index: number) => void;
  /** Holds playback on a specific history entry by ID. */
  readonly seekToFrame: (entryId: string) => void;
  /** Only explicit jumps ask a scrolled-back list to resume following. */
  readonly jumpCount: number;
  readonly jumpToCurrent: () => void;
  readonly togglePlay: () => void;
  readonly step: (delta: -1 | 1) => void;
}

/**
 * Loads a task's steps and keeps them current. The caller keys it per task
 * and creation revision, so a deleted and recreated task starts over.
 */
export function useSteps(chat: MonitorChat, list: ListHistory): Steps {
  const { reel, reload } = useReel(chat, list);
  return {
    frames: withLatest(reel.frames, chat.latestImage),
    loading: reel.loading,
    error: reel.error,
    truncated: reel.before !== null && !reel.loading,
    reload,
  };
}

/**
 * The playback position over one agent's steps: `viewed` is the task's main
 * agent or one of `subAgents`, the sub agents its page lists, and only that
 * agent's steps play (`stepsOf`). Whether it is live decides what Play does at
 * the newest step. A step that is not the viewed agent's follows its newest.
 */
export function usePlayback(
  steps: Steps,
  viewed: Member,
  subAgents: readonly string[],
): Playback {
  // The viewed agent's newest screenshot is known even when the loaded steps
  // do not reach it: other agents' steps can fill the task's loaded window.
  const latest = viewed.chat.latestImage;
  const own =
    latest !== null && stepsOf([latest], viewed.chat.id, subAgents).length > 0;
  const frames = withLatest(
    stepsOf(steps.frames, viewed.chat.id, subAgents),
    own ? latest : null,
  );
  const { status } = viewed;
  const [playback, move] = useState<PlaybackPosition>({
    position: follow,
    reviewedHistory: false,
  });
  const [jumpCount, setJumpCount] = useState(0);
  const position = placed(playback.position, frames);
  // The replay timer reads the steps loaded when it fires.
  const loaded = useRef(frames);
  loaded.current = frames;
  const tick = useCallback(() => {
    move((current) =>
      movePlayback(current, advance(current.position, loaded.current)),
    );
  }, []);
  useEffect(() => {
    if (position.kind !== 'play') return undefined;
    const timer = setTimeout(tick, playStepMs);
    return () => {
      clearTimeout(timer);
    };
  }, [position, tick]);
  function choose(select: (current: Position) => Position): void {
    move((current) =>
      movePlayback(current, select(current.position), 'control'),
    );
  }
  return {
    ...steps,
    frames,
    index: indexOf(position, frames),
    following: position.kind === 'follow',
    playing: position.kind === 'play',
    reviewedHistory: playback.reviewedHistory,
    paused: position.kind === 'pause',
    seek: (index) => {
      choose(() => seekTo(frames, index));
    },
    seekToFrame: (entryId) => {
      choose(() => ({ kind: 'hold', at: entryId }));
    },
    jumpCount,
    jumpToCurrent: () => {
      if (playback.position.kind !== 'follow')
        setJumpCount((count) => count + 1);
      move((current) => movePlayback(current, follow));
    },
    togglePlay: () => {
      choose((current) => toggle(current, frames, status));
    },
    step: (delta) => {
      choose((current) => stepBy(current, frames, delta));
    },
  };
}

type ReadyImage = Extract<ImageState, { state: 'ready' }>;

/** The step whose pixels are on screen, which may be the held earlier one. */
function picturedEntry(
  entry: HistoryEntry | undefined,
  shown: ReadyImage | null,
  frames: readonly HistoryEntry[],
): HistoryEntry | undefined {
  if (shown === null) return undefined;
  if (entry?.id === shown.id) return entry;
  return frames.find((frame) => frame.id === shown.id);
}

function percent(fraction: number): string {
  return `${String(fraction * 100)}%`;
}

/** Text fields keep their own keys; a slider gives up only its arrows. */
function typing(target: EventTarget | null): boolean {
  return (
    (target instanceof HTMLInputElement && target.type !== 'range') ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

/** A dialog or popover other than the maximized player owns the keyboard. */
function layerOpen(): boolean {
  return (
    document.querySelector(
      'dialog[open], [popover]:popover-open:not(.player, .steer-island)',
    ) !== null
  );
}

function HoverPreview({
  frame,
  index,
  count,
  now,
}: {
  readonly frame: HistoryEntry;
  readonly index: number;
  readonly count: number;
  readonly now: number;
}): ReactElement {
  // Fetch only once the pointer rests, so sweeping across the bar is cheap.
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => {
      setId(frame.id);
    }, 120);
    return () => {
      clearTimeout(timer);
    };
  }, [frame.id]);
  const image = useImage(id === frame.id ? id : null, 'normal', frame.browser);
  const problem = useScreenshotFailure(image, frame.browser);
  return (
    <span
      className="player-hover"
      // Centered over its step's point, kept inside the bar at either end.
      style={{
        insetInlineStart: `clamp(var(--player-hover-half), ${percent(pointOf(index, count))}, 100% - var(--player-hover-half))`,
      }}
      aria-hidden="true"
    >
      <span className="player-hover-image">
        {image?.state === 'ready' ? (
          <img
            src={image.url}
            alt=""
            onError={() => {
              markImageFailed(image.id, image.url);
            }}
          />
        ) : (
          <span className="player-hover-empty">{problem}</span>
        )}
      </span>
      <span className="player-hover-title">{stepTitle(frame)}</span>
      <span className="player-hover-time">
        {clockTime(frame.observedAt, now)}
      </span>
    </span>
  );
}

/**
 * Draws where the next action landed, in the screenshot's own pixels: the
 * viewBox letterboxes exactly as the image's `object-fit: contain` does. The
 * pointer visits each point in order. Dashed rings mark only the failing
 * point(s) of a request that did not complete; multi-field form fills also
 * show subtle focus/typing rings synced to the pointer.
 */
function ActionMarker({
  action,
  from,
  width,
  height,
  canLoop,
}: {
  readonly action: TapeAction;
  readonly from: TapeAction | null;
  readonly width: number;
  readonly height: number;
  /** True only when playback can be paused (WCAG 2.2.2). */
  readonly canLoop: boolean;
}): ReactElement | null {
  const points = drawablePoints(action, width, height);
  const reached = reachedPoints(action, width, height);
  const failed = failingPoints(action, width, height);
  const [first, ...rest] = reached;
  if (first === undefined && failed.length === 0) return null;
  // Sized in image pixels so the marker stays readable on a scaled-down image.
  const unit = Math.max(width, height) / 1000;
  const inFlight = action.status === 'running';
  const loop = inFlight && canLoop;
  const showFieldRings =
    action.operation === 'write_fields' &&
    points.length > 1 &&
    first !== undefined &&
    (action.status === 'running' ||
      action.status === 'completed' ||
      (action.status === 'failed' && action.failedFrom !== undefined));
  // The pointer comes from where the step before left it: its last point.
  const start =
    from === null || inFlight
      ? undefined
      : reachedPoints(from, width, height).at(-1);
  return (
    <svg
      className="action-marker"
      viewBox={`0 0 ${String(width)} ${String(height)}`}
      aria-hidden="true"
    >
      {failed.map((point, at) => (
        <circle
          key={String(at)}
          className="action-ring"
          cx={point.x}
          cy={point.y}
          r={14 * unit}
          strokeWidth={3 * unit}
        />
      ))}
      {first === undefined ? null : (
        <Pointer
          path={[first, ...rest]}
          from={start ?? null}
          scale={1.5 * unit}
          budgetMs={loop ? inFlightPointerMs : playStepMs - 100}
          loop={loop}
          fieldRings={showFieldRings ? { unit } : undefined}
        />
      )}
    </svg>
  );
}

/** The progress bar: one point per step, with a hover preview. */
function Progress({
  playback,
  now,
}: {
  readonly playback: Playback;
  readonly now: number;
}): ReactElement {
  const { frames, index } = playback;
  const count = frames.length;
  const [hover, setHover] = useState<number | null>(null);
  const range = useRef<HTMLInputElement>(null);
  const hovered = hover === null ? undefined : frames[hover];
  // A touch on the bar may be the page scrolling: it seeks once it moves
  // sideways or lifts, never when the browser takes it for a scroll.
  const press = useRef<{
    readonly id: number;
    readonly x: number;
    readonly seeking: boolean;
  } | null>(null);
  // While replaying, the slider keeps the step Play started from, so a focused
  // slider is not read out every second; the bar itself keeps moving.
  const spoken = useRef(index);
  if (!playback.playing) spoken.current = index;
  const sliderAt = playback.playing ? spoken.current : index;

  function stepUnder(event: PointerEvent<HTMLDivElement>): number {
    const box = event.currentTarget.getBoundingClientRect();
    return pointAt((event.clientX - box.left) / box.width, count);
  }
  function seekUnder(event: PointerEvent<HTMLDivElement>): void {
    range.current?.focus({ preventScroll: true });
    playback.seek(stepUnder(event));
  }

  return (
    <div
      className="player-track"
      data-empty={count === 0 ? '' : undefined}
      onPointerDown={(event) => {
        if (count === 0 || event.button !== 0) return;
        const seeking = event.pointerType !== 'touch';
        press.current = { id: event.pointerId, x: event.clientX, seeking };
        if (!seeking) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        seekUnder(event);
      }}
      onPointerMove={(event) => {
        if (count === 0) return;
        if (event.pointerType !== 'touch') setHover(stepUnder(event));
        const held = press.current;
        if (held?.id !== event.pointerId) return;
        if (!held.seeking) {
          if (Math.abs(event.clientX - held.x) <= 8) return;
          press.current = { ...held, seeking: true };
          event.currentTarget.setPointerCapture(event.pointerId);
        }
        seekUnder(event);
      }}
      onPointerUp={(event) => {
        const held = press.current;
        press.current = null;
        if (held?.id === event.pointerId && !held.seeking) seekUnder(event);
      }}
      onPointerCancel={() => {
        press.current = null;
      }}
      onPointerLeave={() => {
        setHover(null);
      }}
    >
      <span className="player-rail" aria-hidden="true">
        <span
          className="player-played"
          style={{ inlineSize: percent(pointOf(index, count)) }}
        />
        {stepMarks(count).map((at) => (
          <span
            key={at}
            className="player-mark"
            style={{ insetInlineStart: percent(at) }}
          />
        ))}
        {index < 0 ? null : (
          <span
            className="player-playhead"
            style={{ insetInlineStart: percent(pointOf(index, count)) }}
          />
        )}
      </span>
      <input
        ref={range}
        className="player-range"
        type="range"
        min={0}
        max={Math.max(0, count - 1)}
        step={1}
        value={Math.max(0, sliderAt)}
        disabled={count < 2}
        aria-label="Task steps"
        aria-valuetext={stepPosition(sliderAt, frames)}
        onChange={(event) => {
          playback.seek(Number(event.target.value));
        }}
      />
      {hovered === undefined || hover === null ? null : (
        <HoverPreview frame={hovered} index={hover} count={count} now={now} />
      )}
    </div>
  );
}

/**
 * Fixed-height single-line docked caption bar below the screenshot stage.
 * Keeps full text in the DOM with ellipsis truncation, mouse `title` reveal,
 * and a keyboard/touch reveal popover only when the caption or hint overflows.
 */
function CaptionBar({
  caption,
  liveRunning,
  liveAnimated,
  currentStatusBadge,
  picturedStatus,
  nextHint,
  nextStatusBadge,
  nextStatus,
}: {
  readonly caption: string | null;
  readonly liveRunning: boolean;
  readonly liveAnimated: boolean;
  readonly currentStatusBadge: string | null;
  readonly picturedStatus: HistoryEntry['status'] | undefined;
  readonly nextHint: string | null;
  readonly nextStatusBadge: string | null;
  readonly nextStatus: HistoryEntry['status'] | undefined;
}): ReactElement {
  const detailId = useId();
  const textRef = useRef<HTMLSpanElement>(null);
  const hintRef = useRef<HTMLSpanElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [overflowed, setOverflowed] = useState(false);
  const [expanded, setExpanded] = useState(false);

  // Close the revealed caption whenever the shown words change.
  useEffect(() => {
    setExpanded(false);
  }, [caption, nextHint]);

  // Measure actual single-line overflow on text changes and resizes so the
  // expand control appears only when text is truncated.
  useLayoutEffect(() => {
    const check = (): void => {
      const text = textRef.current;
      const hint = hintRef.current;
      const clipped =
        (text !== null && text.scrollWidth > text.clientWidth) ||
        (hint !== null && hint.scrollWidth > hint.clientWidth);
      setOverflowed(clipped);
      if (!clipped) {
        // Resizing can remove the focused More button.
        const bar = barRef.current;
        if (bar?.contains(document.activeElement))
          bar.closest<HTMLElement>('.player')?.focus({ preventScroll: true });
        setExpanded(false);
      }
    };
    check();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(check);
    if (textRef.current !== null) observer.observe(textRef.current);
    if (hintRef.current !== null) observer.observe(hintRef.current);
    if (barRef.current !== null) observer.observe(barRef.current);
    return () => {
      observer.disconnect();
    };
  }, [caption, nextHint]);

  useEffect(() => {
    if (!expanded) return undefined;
    function onKey(event: KeyboardEvent): void {
      if (
        event.key !== 'Escape' ||
        event.repeat ||
        event.defaultPrevented ||
        layerOpen()
      )
        return;
      event.preventDefault();
      setExpanded(false);
    }
    function onPointerDown(event: globalThis.PointerEvent): void {
      const target = event.target;
      if (
        !(target instanceof Node) ||
        barRef.current?.contains(target) === true ||
        popoverRef.current?.contains(target) === true
      )
        return;
      setExpanded(false);
    }
    document.addEventListener('keydown', onKey, { capture: true });
    document.addEventListener('pointerdown', onPointerDown, { capture: true });
    return () => {
      document.removeEventListener('keydown', onKey, { capture: true });
      document.removeEventListener('pointerdown', onPointerDown, {
        capture: true,
      });
    };
  }, [expanded]);

  const showPopover = expanded && overflowed && caption !== null;
  return (
    <>
      {showPopover ? (
        <div ref={popoverRef} id={detailId} className="player-caption-popover">
          <p className="player-caption-popover-text">{caption}</p>
          {nextHint === null ? null : (
            <p className="player-caption-popover-hint">{nextHint}</p>
          )}
        </div>
      ) : null}
      <div ref={barRef} className="player-caption-bar">
        {caption === null ? null : (
          <>
            <p className="player-caption">
              {liveRunning ? (
                <span
                  className="player-caption-dot"
                  data-animated={liveAnimated ? '' : undefined}
                  aria-hidden="true"
                />
              ) : null}
              {/* Base captions are already carried by the image's alt text; keep
                  in-flight captions readable in browse mode without live-region
                  re-announcements. */}
              <span
                ref={textRef}
                className="player-caption-text"
                title={caption}
                aria-hidden={!liveRunning || undefined}
              >
                {caption}
              </span>
              {currentStatusBadge === null ||
              picturedStatus === undefined ? null : (
                <span
                  className="player-caption-status"
                  data-status={picturedStatus}
                  aria-hidden="true"
                >
                  {currentStatusBadge}
                </span>
              )}
            </p>
            {nextHint === null &&
            nextStatusBadge === null &&
            !overflowed ? null : (
              <div className="player-caption-meta">
                {nextHint === null ? null : (
                  <span
                    ref={hintRef}
                    className="player-caption-hint"
                    title={nextHint}
                    aria-hidden={nextStatusBadge !== null || undefined}
                  >
                    {nextHint}
                  </span>
                )}
                {nextStatusBadge === null || nextStatus === undefined ? null : (
                  <span
                    className="player-caption-status"
                    data-status={nextStatus}
                    aria-hidden="true"
                  >
                    {nextStatusBadge}
                  </span>
                )}
                {overflowed ? (
                  <button
                    type="button"
                    className="player-caption-expand"
                    aria-expanded={expanded}
                    aria-controls={showPopover ? detailId : undefined}
                    onClick={() => {
                      setExpanded((value) => !value);
                    }}
                  >
                    {expanded ? 'Less' : 'More'}
                    <span className="visually-hidden"> caption</span>
                  </button>
                ) : null}
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
}

export function Player({
  member,
  playback,
  visible,
  now,
  onRevealStep,
}: {
  /** Its status drives the badge and what Play does. */
  readonly member: Member;
  readonly playback: Playback;
  readonly visible: boolean;
  readonly now: number;
  /** The step-name pill asks the page to show that step's Activity row. */
  readonly onRevealStep: (id: string) => void;
}): ReactElement {
  const { chat, agent, status } = member;
  const { frames, index, following, paused } = playback;
  const live = status === 'live';
  const active = isActive(playback, status);
  const playable = canToggle(frames.length, status);
  const entry = frames[index];
  const targetId = entry?.id ?? null;

  // The picture on top stays while the next one loads; the picture it replaces
  // stays underneath while the new one fades in, as on Home's previews.
  const target = useImage(targetId, 'selected', entry?.browser);
  const [layers, setLayers] = useState<{
    readonly top: string | null;
    readonly under: string | null;
  }>({ top: null, under: null });
  const kept = useImage(target?.state === 'loading' ? layers.top : null);
  let shown: ReadyImage | null = null;
  if (target?.state === 'ready') shown = target;
  else if (kept?.state === 'ready') shown = kept;
  const top = shown?.id ?? null;
  if (top !== layers.top) setLayers({ top, under: layers.top });
  const under = useImage(top === null ? null : layers.under);
  // The marker needs the shown step's own image and that image's pixel size.
  const [natural, setNatural] = useState<{
    readonly url: string;
    readonly width: number;
    readonly height: number;
  } | null>(null);
  const recordedNext =
    entry === undefined || target?.state !== 'ready'
      ? null
      : actionOn(frames, entry);
  const liveNext =
    entry === undefined || target?.state !== 'ready' || !following
      ? null
      : actionInFlight(chat.activity, entry);
  const next = recordedNext ?? liveNext;
  const liveRunning =
    recordedNext === null && liveNext !== null && liveNext.status === 'running';
  // Only run persistent in-flight motion while Play/Pause can pause it (WCAG 2.2.2).
  const liveAnimated = liveRunning && active;
  // The pointer glides in from where it acted on the step before this one.
  const earlier = following ? undefined : frames[index - 1];
  const prior = earlier === undefined ? null : actionOn(frames, earlier);
  const immediateNext =
    recordedNext === null
      ? liveNext !== null
      : recordedNext.entryId !== undefined &&
        recordedNext.entryId === frames[index + 1]?.id;
  // Words follow the pixels on screen, never a step still loading.
  const pictured = picturedEntry(entry, shown, frames);
  const baseCaption = pictured === undefined ? null : stepCaption(pictured);
  const caption = liveRunning ? inFlightCaption(liveNext) : baseCaption;
  const nextHint = liveRunning ? null : nextActionHint(next, immediateNext);
  const nextStatusBadge =
    liveRunning || next === null
      ? null
      : incompleteStatusLabel(next.status, next);
  const picturedStatusBadge =
    pictured === undefined
      ? null
      : incompleteStatusLabel(pictured.status, pictured.action);
  const currentStatusBadge = liveRunning ? null : picturedStatusBadge;
  // Announce settled steps (and incomplete action outcomes) without repeating
  // transient in-flight and completed-hint transitions on the same screenshot.
  const announcedParts = [
    baseCaption,
    picturedStatusBadge,
    nextStatusBadge === null ? null : nextHint,
    nextStatusBadge,
  ].filter((part): part is string => part !== null);
  // The position makes each step's announcement differ from the last, even
  // when two steps share a sentence.
  const announced =
    pictured === undefined || announcedParts.length === 0
      ? ''
      : `Step ${String(frames.indexOf(pictured) + 1)}: ${announcedParts.join(' — ')}`;
  const problem = useScreenshotFailure(target, entry?.browser);

  const [maximized, setMaximized] = useState(false);
  const root = useRef<HTMLElement>(null);
  const playButton = useRef<HTMLButtonElement>(null);
  // The top layer fills the app above every bar and container on the page.
  // The page under it gets shorter and may scroll; restoring puts it back.
  const pageScroll = useRef(0);
  useEffect(() => {
    const element = root.current;
    if (element === null) return;
    const open = element.matches(':popover-open');
    if (maximized && !open) {
      pageScroll.current = window.scrollY;
      element.showPopover();
    }
    if (!maximized && open) {
      element.hidePopover();
      window.scrollTo({ top: pageScroll.current, behavior: 'instant' });
    }
  }, [maximized]);
  useEffect(() => {
    if (!maximized) return undefined;
    // Captured before the monitor's own Escape, which leaves the task.
    function onKey(event: KeyboardEvent): void {
      if (
        event.key !== 'Escape' ||
        event.repeat ||
        event.defaultPrevented ||
        layerOpen() ||
        root.current?.querySelector('.player-caption-popover') !== null
      )
        return;
      event.preventDefault();
      setMaximized(false);
    }
    document.addEventListener('keydown', onKey, { capture: true });
    return () => {
      document.removeEventListener('keydown', onKey, { capture: true });
    };
  }, [maximized]);

  // The document listener acts on the latest render's playback.
  const keys = useRef({ playback, playable, visible });
  keys.current = { playback, playable, visible };
  useEffect(() => {
    function onKey(event: KeyboardEvent): void {
      const target = event.target;
      const slider =
        target instanceof HTMLInputElement && target.type === 'range';
      if (
        !keys.current.visible ||
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        typing(target) ||
        layerOpen()
      )
        return;
      const { playback: current, playable: canPlay } = keys.current;
      // The progress bar steps with its own arrow keys.
      if (
        !slider &&
        (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
      ) {
        event.preventDefault();
        current.step(event.key === 'ArrowLeft' ? -1 : 1);
      }
      // Single-letter shortcuts belong to the focused player.
      const key =
        target instanceof Node && root.current?.contains(target)
          ? event.key.toLowerCase()
          : '';
      if (key === 'f') {
        event.preventDefault();
        if (!event.repeat) setMaximized((value) => !value);
      }
      if (
        key === 'k' ||
        (event.key === ' ' &&
          !(
            target instanceof Element &&
            target.closest('button, details') !== null
          ))
      ) {
        event.preventDefault();
        if (canPlay && !event.repeat) current.togglePlay();
      }
    }
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  // Try again leaves with the failure; focus stays on the player.
  function retry(): void {
    root.current?.focus({ preventScroll: true });
    playback.reload();
  }

  // When the step on screen happened; a clock time, never a run duration.
  const time = entry === undefined ? null : clockTime(entry.observedAt, now);
  let message = live
    ? 'Screenshots will show up here as work continues.'
    : 'No screenshots yet.';
  if (playback.truncated)
    message =
      'This agent has no screenshots among the most recent ones loaded here.';
  if (playback.loading && entry === undefined) message = 'Loading…';
  if (playback.error !== null && entry === undefined) message = playback.error;
  if (target?.state === 'loading') message = 'Loading…';
  if (problem !== null) message = problem;
  // One note at the top of the frame. Maximized hides the Activity list, which
  // otherwise says older steps are not loaded; a failed load comes first.
  let note: ReactElement | null = null;
  if (maximized && playback.truncated)
    note = (
      <p className="player-note">Showing the most recent {maxFrames} steps.</p>
    );
  if (playback.error !== null && entry !== undefined)
    note = (
      <p className="player-note" data-error="">
        {playback.error}{' '}
        <button type="button" className="player-retry" onClick={retry}>
          Try again
        </button>
      </p>
    );

  return (
    <section
      ref={root}
      className="player"
      popover="manual"
      tabIndex={-1}
      aria-label="Task screenshots"
      data-active={active ? '' : undefined}
      data-maximized={maximized ? '' : undefined}
    >
      <div className="player-stage">
        <div
          className="watch-screen player-screen"
          data-loading={target?.state === 'loading' ? '' : undefined}
          onClick={() => {
            if (playable) playback.togglePlay();
          }}
        >
          {shown === null ? (
            <span
              className="screenshot-empty"
              data-state={target?.state ?? 'none'}
            >
              {entry === undefined && !playback.loading ? (
                <AgentIcon family={agent.family} />
              ) : null}
              <span>{message}</span>
              {playback.error !== null && entry === undefined ? (
                <button
                  type="button"
                  className="player-retry"
                  onClick={(event) => {
                    event.stopPropagation();
                    retry();
                  }}
                >
                  Try again
                </button>
              ) : null}
            </span>
          ) : (
            <>
              {/* Keyed by step, so the picture on top becomes this one. */}
              {under?.state === 'ready' ? (
                <img
                  key={under.id}
                  className="screenshot"
                  data-leaving=""
                  src={under.url}
                  alt=""
                />
              ) : null}
              <img
                key={shown.id}
                className="screenshot"
                src={shown.url}
                alt={baseCaption ?? ''}
                onLoad={(event) => {
                  setNatural({
                    url: shown.url,
                    width: event.currentTarget.naturalWidth,
                    height: event.currentTarget.naturalHeight,
                  });
                }}
                onError={() => {
                  markImageFailed(shown.id, shown.url);
                }}
              />
            </>
          )}
          {next !== null &&
          entry !== undefined &&
          natural !== null &&
          natural.url === shown?.url ? (
            <ActionMarker
              key={entry.id}
              action={next}
              from={prior}
              width={natural.width}
              height={natural.height}
              canLoop={active}
            />
          ) : null}
          {paused ? (
            <span className="player-paused" aria-hidden="true">
              <PlayIcon />
            </span>
          ) : null}
        </div>
        {note}
        <div className="player-controls">
          <Progress playback={playback} now={now} />
          <div className="player-buttons">
            <button
              ref={playButton}
              type="button"
              className="player-icon-button"
              disabled={!playable}
              aria-label={active ? 'Pause' : 'Play'}
              onClick={playback.togglePlay}
            >
              {active ? <PauseIcon /> : <PlayIcon />}
            </button>
            <StatusBadge status={status} pulsing={live && following} />
            {time === null ? null : <span className="player-time">{time}</span>}
            {entry === undefined || index < 0 ? null : (
              <button
                type="button"
                className="player-step"
                onClick={() => {
                  setMaximized(false);
                  onRevealStep(entry.id);
                }}
              >
                <span className="visually-hidden">Show </span>
                <span className="player-step-name">{stepTitle(entry)}</span>
                <span className="visually-hidden"> in the activity list</span>
                <ChevronIcon />
              </button>
            )}
            <span className="player-spacer" />
            {following ? null : (
              <button
                type="button"
                className="player-jump"
                onClick={() => {
                  // The button leaves with the held step; keep focus nearby.
                  playButton.current?.focus();
                  playback.jumpToCurrent();
                }}
              >
                <JumpToCurrentIcon />
                <span className="player-jump-label">Jump to Current</span>
              </button>
            )}
            <button
              type="button"
              className="player-icon-button"
              aria-label="Maximize player"
              aria-pressed={maximized}
              onClick={() => {
                setMaximized((value) => !value);
              }}
            >
              {maximized ? <RestoreIcon /> : <MaximizeIcon />}
            </button>
          </div>
        </div>
      </div>
      {/* Docked below the screenshot frame with a fixed height so captions never
          cover captured pixels or shift playback controls. */}
      <CaptionBar
        caption={caption}
        liveRunning={liveRunning}
        liveAnimated={liveAnimated}
        currentStatusBadge={currentStatusBadge}
        picturedStatus={pictured?.status}
        nextHint={nextHint}
        nextStatusBadge={nextStatusBadge}
        nextStatus={next?.status}
      />
      {/* Replay changes step every second, faster than speech; the step it
          stops on is announced. */}
      <span className="visually-hidden" aria-live="polite">
        {problem ?? (playback.playing ? '' : announced)}
      </span>
    </section>
  );
}
