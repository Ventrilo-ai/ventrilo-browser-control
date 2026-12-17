// The task view's Activity list: every loaded step of the agent being viewed,
// oldest first, beside the player. Rows seek the shared playback. The list
// follows the current step only while the person is looking at it, so it never
// scrolls away from where they are reading; the step-name pill asks to reveal
// a row explicitly. Beside a list of sub agents the panel can be closed.
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import type { HistoryEntry } from '../../src/monitor/index.ts';
import { CallLog } from './call-log.tsx';
import type { MonitorClient } from './client.ts';
import { ListIcon } from './icons.tsx';
import {
  clockTime,
  incompleteStatusLabel,
  pageIssueLabel,
  playedFraction,
  stepCount,
  stepTitle,
  stepTotal,
} from './player.ts';
import { maxFrames } from './reel.ts';
import {
  PanelHead,
  StepThumbnail,
  useNearby,
  type Watch,
} from './side-panel.tsx';
import type { Playback } from './tape.tsx';

/** Midnight of `now`'s day: rows only re-render when the day changes. */
function startOfDay(now: number): number {
  return new Date(now).setHours(0, 0, 0, 0);
}

function overlaps(row: Element, area: Element): boolean {
  const box = area.getBoundingClientRect();
  const { top, bottom } = row.getBoundingClientRect();
  return bottom > box.top && top < box.bottom;
}

/** Scrolls only the list's own area, never the page around it. */
function scrollWithin(
  area: HTMLElement,
  row: Element,
  align: 'nearest' | 'center',
  behavior: ScrollBehavior,
): void {
  const box = area.getBoundingClientRect();
  const { top, bottom, height } = row.getBoundingClientRect();
  let delta = 0;
  if (align === 'center') delta = top + height / 2 - (box.top + box.height / 2);
  else if (top < box.top) delta = top - box.top;
  else if (bottom > box.bottom) delta = bottom - box.bottom;
  if (delta !== 0) area.scrollBy({ top: delta, behavior });
}

function rowFor(area: HTMLElement, id: string): HTMLElement | null {
  return area.querySelector<HTMLElement>(`[data-entry="${CSS.escape(id)}"]`);
}

const Step = memo(function Step({
  entry,
  index,
  current,
  day,
  flash,
  watch,
  onSeek,
}: {
  readonly entry: HistoryEntry;
  readonly index: number;
  readonly current: boolean;
  readonly day: number;
  /** Changes each time this row is revealed, replaying its highlight. */
  readonly flash: number | undefined;
  readonly watch: Watch;
  readonly onSeek: (index: number) => void;
}): ReactElement {
  const row = useRef<HTMLLIElement>(null);
  const [near, setNear] = useState(false);
  const pageIssue = pageIssueLabel(entry);
  const statusLabel = incompleteStatusLabel(entry.status, entry.action);
  useEffect(() => {
    const element = row.current;
    return element === null ? undefined : watch(element, setNear);
  }, [watch]);
  return (
    <li ref={row} className="activity-step" data-entry={entry.id}>
      <button
        type="button"
        className="activity-step-button"
        aria-current={current ? 'step' : undefined}
        onClick={() => {
          onSeek(index);
        }}
      >
        <span className="step-thumb">
          {near ? <StepThumbnail entry={entry} /> : null}
        </span>
        <span className="activity-step-text">
          <span className="activity-step-title">{stepTitle(entry)}</span>
          <span className="activity-step-meta">
            <time
              className="activity-step-time"
              dateTime={new Date(entry.observedAt).toISOString()}
            >
              {clockTime(entry.observedAt, day)}
            </time>
            {pageIssue === null ? null : (
              <span className="activity-step-status" data-status="page">
                {pageIssue}
              </span>
            )}
            {statusLabel === null ? null : (
              <span className="activity-step-status" data-status={entry.status}>
                {statusLabel}
              </span>
            )}
          </span>
        </span>
      </button>
      {flash === undefined ? null : (
        <span key={flash} className="activity-reveal" aria-hidden="true" />
      )}
    </li>
  );
});

/** Open: "Step 4 of 8". Closed: "8 steps". */
function position(playback: Playback, open: boolean): string {
  const count = playback.frames.length;
  if (count === 0) return playback.loading ? 'Loading…' : 'No screenshots';
  return open ? stepCount(playback.index, count) : stepTotal(count);
}

export function ActivityList({
  chat,
  calls,
  playback,
  now,
  reveal,
  open,
  onToggle,
}: {
  readonly chat: string;
  readonly calls: MonitorClient['calls'];
  readonly playback: Playback;
  readonly now: number;
  /** Bumped by the page when the step-name pill asks to reveal a row. */
  readonly reveal: { readonly index: number; readonly at: number } | null;
  readonly open: boolean;
  /** Absent when the list always stays open. */
  readonly onToggle?: (() => void) | undefined;
}): ReactElement {
  const { frames, index, following, loading } = playback;
  const heading = useId();
  const [reading, setReading] = useState(false);
  const log = useRef<HTMLDetailsElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const watch = useNearby(() => area.current);
  const day = startOfDay(now);

  // Rows keep one stable callback so a step change re-renders two rows, not all.
  const seek = useRef(playback.seek);
  useEffect(() => {
    seek.current = playback.seek;
  });
  const onSeek = useCallback((at: number) => {
    seek.current(at);
  }, []);

  // Follow the current step while the person can see the row it leaves: on
  // first load, while following live, and as playback or arrow keys move on.
  // When they have scrolled elsewhere, leave the list where they put it,
  // unless they just chose Jump to Current.
  const currentId = frames[index]?.id ?? null;
  const shown = useRef<{
    readonly id: string | null;
    readonly following: boolean;
  }>({ id: null, following });
  // Whether the current row was in view when the list last moved. Rows loading
  // around it and the list resizing keep it there only then.
  const inView = useRef(true);
  const current = useRef(currentId);
  current.current = currentId;
  useLayoutEffect(() => {
    // Leave the list mounted at the reader's scroll position. On return,
    // compare against the last step they could see, never a hidden update.
    if (reading) return;
    const before = shown.current;
    shown.current = { id: currentId, following };
    const list = area.current;
    if (list === null || currentId === null) return;
    const row = rowFor(list, currentId);
    if (row === null) return;
    // New rows, or the same step with rows loading around it: stay in view
    // only if it was. A new step: follow from a row the person could see.
    let follow = before.id === null || inView.current;
    let behavior: ScrollBehavior = 'instant';
    if (before.id !== null && currentId !== before.id) {
      const left = rowFor(list, before.id);
      follow =
        left === null ||
        overlaps(left, list) ||
        (following && !before.following);
      behavior = 'auto';
    }
    if (follow) scrollWithin(list, row, 'nearest', behavior);
    inView.current = follow || overlaps(row, list);
  }, [currentId, following, frames.length, reading]);
  // A closed list has no rows on screen; opening it shows the current step.
  useLayoutEffect(() => {
    const list = area.current;
    const row =
      list === null || current.current === null
        ? null
        : rowFor(list, current.current);
    if (!open || list === null || row === null) return;
    scrollWithin(list, row, 'nearest', 'instant');
    inView.current = true;
  }, [open]);
  useEffect(() => {
    const list = area.current;
    if (list === null) return;
    const currentRow = (): HTMLElement | null =>
      current.current === null ? null : rowFor(list, current.current);
    const keep = (): void => {
      const row = currentRow();
      if (row !== null && inView.current)
        scrollWithin(list, row, 'nearest', 'instant');
    };
    const look = (): void => {
      if (list.hidden) return;
      const row = currentRow();
      inView.current = row !== null && overlaps(row, list);
    };
    const resized = new ResizeObserver(keep);
    resized.observe(list);
    list.addEventListener('scroll', look, { passive: true });
    return () => {
      resized.disconnect();
      list.removeEventListener('scroll', look);
    };
  }, []);

  // The step-name pill: bring the list into view, center the row in it, ring
  // it once and move focus to it, so keyboard and screen reader users land
  // there too. The ring follows the row's step, not its position.
  const [flash, setFlash] = useState<{
    readonly id: string;
    readonly at: number;
  } | null>(null);
  useEffect(() => {
    const list = area.current;
    if (list === null || reveal === null || flash?.at === reveal.at) return;
    const id = frames[reveal.index]?.id;
    const row = id === undefined ? null : rowFor(list, id);
    if (id === undefined || row === null) return;
    if (reading && log.current !== null) {
      log.current.open = false;
      return;
    }
    list.scrollIntoView({ block: 'nearest' });
    scrollWithin(list, row, 'center', 'auto');
    row.querySelector('button')?.focus({ preventScroll: true });
    setFlash({ id, at: reveal.at });
    // Only a new reveal moves the list; frames are read for the row's ID.
  }, [reveal, reading]);

  const progress = playedFraction(index, frames.length) * 100;

  return (
    <section
      className="side-panel activity"
      aria-labelledby={heading}
      data-collapsed={open ? undefined : ''}
    >
      <PanelHead
        icon={<ListIcon />}
        title="Activity"
        titleId={heading}
        meta={reading && open ? 'By start time' : position(playback, open)}
        open={open}
        onToggle={onToggle}
      />
      <div className="activity-progress" aria-hidden="true" hidden={!open}>
        <span style={{ inlineSize: `${String(progress)}%` }} />
      </div>
      <details
        ref={log}
        hidden={!open}
        className="call-log"
        onToggle={(event) => {
          setReading(event.currentTarget.open);
        }}
      >
        <summary>Call history</summary>
        {reading && open ? (
          <CallLog key={chat} chat={chat} calls={calls} day={day} />
        ) : null}
      </details>
      <div ref={area} className="activity-scroll" hidden={!open || reading}>
        {playback.truncated && frames.length > 0 ? (
          <p className="activity-truncated">
            Showing the most recent {maxFrames} steps.
          </p>
        ) : null}
        {frames.length === 0 && !loading ? (
          <p className="activity-empty">
            {playback.truncated
              ? 'This agent has no steps among the most recent ones loaded here.'
              : 'Open call history to check for actions without screenshots.'}
          </p>
        ) : null}
        <ol className="activity-steps">
          {frames.map((entry, at) => (
            <Step
              key={entry.id}
              entry={entry}
              index={at}
              current={at === index}
              day={day}
              flash={flash?.id === entry.id ? flash.at : undefined}
              watch={watch}
              onSeek={onSeek}
            />
          ))}
        </ol>
      </div>
    </section>
  );
}
