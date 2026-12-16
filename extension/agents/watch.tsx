// One task's page: the player, the header and the side panels. A task whose
// main agent started sub agents lists them all; the person picks whose steps
// to watch, and the player, the header and the Activity list follow that
// agent. The player and the list share one playback, so they always show the
// same step. Mount one view per task generation (key it by chat ID and
// creation revision).
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import type {
  FocusTabTarget,
  HistoryEntry,
  MonitorChat,
} from '../../src/monitor/index.ts';
import { AdmittedWorkNotice, StopTaskAction } from './activity-control.tsx';
import { ActivityList } from './activity-list.tsx';
import { OpenChat } from './chat-link.tsx';
import { recordActivityInteraction } from './client.ts';
import {
  BackIcon,
  CrownIcon,
  OpenIcon,
  PinIcon,
  ShareTimelapseIcon,
  SubAgentIcon,
} from './icons.tsx';
import { ActivityStatusAnnouncement } from './member.tsx';
import { openingAgent, stepsOf } from './player.ts';
import type { MonitorState, MonitorStore } from './state.ts';
import { focusableTabTarget, type MonitorSurface } from './surface.ts';
import { Player, usePlayback, useSteps } from './tape.tsx';
import { TaskActions, pinFailure } from './task-actions.tsx';
import { TaskAgentList } from './task-agents.tsx';
import { AgentLabel, StatusBadge } from './task-meta.tsx';
import {
  agentLabel,
  isMainAgent,
  noStepsRecorded,
  lastActive,
  type Member,
  type TaskAgents,
} from './team.ts';
import {
  defaultTimelapseSettings,
  type TimelapseSettings,
} from './timelapse/model.ts';
import { TimelapseStudio } from './timelapse/studio.tsx';

function RoleIcon({ member }: { readonly member: Member }): ReactElement {
  return isMainAgent(member) ? <CrownIcon /> : <SubAgentIcon />;
}

function RunDetails({
  member,
  now,
  showRole,
}: {
  readonly member: Member;
  readonly now: number;
  /** Only a task with sub agents has roles to tell apart. */
  readonly showRole: boolean;
}): ReactElement {
  return (
    <dl className="run-details">
      <div>
        <dt>Agent</dt>
        <dd>
          <AgentLabel agent={member.agent} />
        </dd>
      </div>
      {showRole ? (
        <div>
          <dt>Role</dt>
          <dd className="run-role">
            <RoleIcon member={member} />
            {isMainAgent(member) ? 'Main agent' : 'Sub agent'}
          </dd>
        </div>
      ) : null}
      <div>
        <dt>Status</dt>
        <dd>
          <StatusBadge status={member.status} />
        </dd>
      </div>
      <div>
        <dt>Activity</dt>
        <dd>
          {noStepsRecorded(member)
            ? 'No steps recorded'
            : lastActive(member.chat, now)}
        </dd>
      </div>
    </dl>
  );
}

type TabFocusStatus = 'pending' | 'missing' | 'unavailable' | 'failed';

interface TabFocusState {
  readonly key: string;
  readonly source: 'header' | 'main-note' | 'viewed-note';
  readonly status: TabFocusStatus;
}

function tabFocusMessage(status: TabFocusStatus | undefined): string | null {
  if (status === 'missing') return 'That tab is no longer open.';
  if (status === 'unavailable')
    return 'That tab is no longer available in this browser session.';
  if (status === 'failed') return 'Could not switch to that tab.';
  return null;
}

function GoToTabButton({
  className,
  status,
  disambiguate,
  onClick,
}: {
  readonly className: string;
  readonly status: TabFocusStatus | undefined;
  readonly disambiguate?: string | undefined;
  readonly onClick: () => void;
}): ReactElement {
  const pending = status === 'pending';
  return (
    <button
      type="button"
      className={className}
      aria-busy={pending || undefined}
      aria-disabled={pending || undefined}
      onClick={() => {
        if (!pending) onClick();
      }}
    >
      {pending ? 'Switching…' : 'Go to tab'}
      {disambiguate === undefined ? null : (
        <span className="visually-hidden"> {disambiguate}</span>
      )}
      <OpenIcon />
    </button>
  );
}

/** What the agent needs from the person, or any other note it left. */
function TaskNote({
  member,
  chatLinked,
  fromMain = false,
  goToTab,
}: {
  readonly member: Member;
  /** The task's header offers Open in Chat. */
  readonly chatLinked: boolean;
  /** The main agent's note, shown while a sub agent is watched. */
  readonly fromMain?: boolean;
  readonly goToTab?:
    | {
        readonly status: TabFocusStatus | undefined;
        readonly disambiguate?: string | undefined;
        readonly onClick: () => void;
      }
    | undefined;
}): ReactElement | null {
  const id = useId();
  const { status, statusNote } = member;
  if (status === 'needs_help') {
    const focusMessage = tabFocusMessage(goToTab?.status);
    return (
      <section className="task-note" data-tone="warning" aria-labelledby={id}>
        <h2 id={id}>
          {fromMain ? 'The main agent needs your help' : 'Needs your help'}
        </h2>
        {statusNote === null ? null : <p>{statusNote}</p>}
        {/* With a chat link, the header's Open in Chat is the way back. */}
        {chatLinked ? null : (
          <p>
            Go back to the chat where this task started to help it continue.
          </p>
        )}
        {goToTab === undefined ? null : (
          <div className="task-note-actions">
            <GoToTabButton
              className="task-note-go-to-tab"
              status={goToTab.status}
              disambiguate={goToTab.disambiguate}
              onClick={goToTab.onClick}
            />
            <p className="task-note-status" role="status" aria-atomic="true">
              {focusMessage ?? ''}
            </p>
          </div>
        )}
      </section>
    );
  }
  if (statusNote !== null)
    return (
      <section className="task-note" aria-labelledby={id}>
        <h2 id={id}>
          {fromMain ? 'Note from the main agent' : 'Note from the agent'}
        </h2>
        <p>{statusNote}</p>
      </section>
    );
  return null;
}

function PinButton({
  chat,
  online,
  store,
}: {
  readonly chat: MonitorChat;
  readonly online: boolean;
  readonly store: MonitorStore;
}): ReactElement {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [tip, setTip] = useState({
    hovered: false,
    focused: false,
    dismissed: false,
  });
  const tooltipOpen = (tip.hovered || tip.focused) && online && !tip.dismissed;
  useEffect(() => {
    if (!tooltipOpen) return undefined;
    // WCAG 1.4.13: Escape dismisses the open tooltip before leaving the task,
    // without stealing Escape from an open dialog or popover menu.
    function onKey(event: KeyboardEvent): void {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        document.querySelector('dialog[open], [popover]:popover-open') !== null
      )
        return;
      event.preventDefault();
      setTip((current) => ({ ...current, dismissed: true }));
    }
    document.addEventListener('keydown', onKey, { capture: true });
    return () => {
      document.removeEventListener('keydown', onKey, { capture: true });
    };
  }, [tooltipOpen]);
  async function toggle(): Promise<void> {
    if (pending || !online) return;
    setPending(true);
    setFailed(false);
    try {
      await store.pin(chat.id, !chat.pinned);
    } catch (cause) {
      console.error(new Error(pinFailure(chat.pinned), { cause }));
      setFailed(true);
    } finally {
      setPending(false);
    }
  }
  const label = chat.pinned ? 'Unpin task' : 'Pin task';
  return (
    <>
      <span
        className="watch-pin-wrap"
        data-tooltip-open={tooltipOpen ? '' : undefined}
        onPointerEnter={(event) => {
          if (event.pointerType === 'touch') return;
          setTip((current) => ({ ...current, hovered: true }));
        }}
        onPointerLeave={() => {
          setTip((current) => ({
            ...current,
            hovered: false,
            dismissed: current.focused ? current.dismissed : false,
          }));
        }}
      >
        <button
          type="button"
          className="icon watch-pin"
          aria-label={label}
          data-pinned={chat.pinned ? '' : undefined}
          aria-busy={pending || undefined}
          aria-disabled={pending || undefined}
          disabled={!online}
          onFocus={(event) => {
            const visible = event.currentTarget.matches(':focus-visible');
            setTip((current) => ({ ...current, focused: visible }));
          }}
          onBlur={() => {
            setTip((current) => ({
              ...current,
              focused: false,
              dismissed: current.hovered ? current.dismissed : false,
            }));
          }}
          onClick={() => {
            void toggle();
          }}
        >
          <PinIcon />
        </button>
        <span className="watch-pin-tooltip" aria-hidden="true">
          {label}
        </span>
      </span>
      {failed ? (
        <p className="watch-pin-note" role="alert">
          {pinFailure(chat.pinned)}
        </p>
      ) : null}
    </>
  );
}

export function WatchView({
  member,
  family,
  state,
  store,
  surface,
  visible,
  localBrowser,
  canFocusLocalTab = false,
  now,
  onBack,
}: {
  readonly member: Member;
  /** The task's agents; null for a task without sub agents. */
  readonly family: TaskAgents | null;
  readonly state: MonitorState;
  readonly store: MonitorStore;
  readonly surface: MonitorSurface;
  readonly visible: boolean;
  /** Confirmed local Chrome profile ID for this account, when available. */
  readonly localBrowser?: string | undefined;
  /** Whether the local extension advertised support for `focus-tab`. */
  readonly canFocusLocalTab?: boolean;
  readonly now: number;
  readonly onBack: () => void;
}): ReactElement {
  const { chat } = member;
  const titleId = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const view = useRef<HTMLElement>(null);
  const reported = useRef({ viewed: false, history_reviewed: false });
  const generation = state.snapshot?.generation;
  // Opens at the top of the page, whatever Home was scrolled to, inside the
  // same update the open animation captures.
  useLayoutEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' });
    title.current?.focus({ preventScroll: true });
  }, []);
  const steps = useSteps(chat, store.history);
  // The agent the person picked; the main agent until they pick one.
  const [picked, setPicked] = useState<string | null>(null);
  const subAgents = (family?.agents ?? [])
    .filter((agent) => !isMainAgent(agent))
    .map((agent) => agent.chat.id);
  // Once the steps have loaded, a page nobody has picked on opens where
  // `openingAgent` says, and stays there until the person picks.
  if (picked === null && !steps.loading) {
    const opening = openingAgent(steps.frames, chat.id, subAgents);
    if (opening !== chat.id) setPicked(opening);
  }
  const [studioOpen, setStudioOpen] = useState(false);
  const [studioSettings, setStudioSettings] = useState<TimelapseSettings>(
    defaultTimelapseSettings,
  );
  const viewed =
    family?.agents.find((agent) => agent.chat.id === picked) ?? member;
  const playback = usePlayback(steps, viewed, subAgents);
  const { reviewedHistory } = playback;
  useLayoutEffect(() => {
    const element = view.current;
    const sent = reported.current;
    if (
      !visible ||
      studioOpen ||
      element === null ||
      generation === undefined ||
      (sent.viewed && (!reviewedHistory || sent.history_reviewed))
    )
      return;
    const reportReview = (): void => {
      if (!reviewedHistory || sent.history_reviewed) return;
      sent.history_reviewed = true;
      recordActivityInteraction('history_reviewed', generation);
    };
    // A visible visit has already been counted. Commit a deliberate review
    // with the playback update, while the person can still leave Watch.
    if (sent.viewed && !document.hidden) {
      reportReview();
      return;
    }
    let observing = true;
    let onScreen = false;
    const report = (): void => {
      if (!observing || !onScreen || document.hidden) return;
      if (!sent.viewed) {
        sent.viewed = true;
        recordActivityInteraction('viewed', generation);
      }
      reportReview();
      stop();
    };
    const observer = new IntersectionObserver((entries) => {
      onScreen = entries.at(-1)?.isIntersecting === true;
      report();
    });
    function stop(): void {
      observing = false;
      observer.disconnect();
      document.removeEventListener('visibilitychange', report);
    }
    observer.observe(element);
    document.addEventListener('visibilitychange', report);
    return stop;
  }, [generation, reviewedHistory, visible, studioOpen]);
  // A sub agent's own newest screenshot is known before the steps load; the
  // task's is its whole family's, so the main agent's comes from its steps.
  const latestOf = (agent: Member): HistoryEntry | null =>
    stepsOf(steps.frames, agent.chat.id, subAgents).at(-1) ??
    (isMainAgent(agent) ? null : agent.chat.latestImage);

  // Activity opens closed beside a list of agents. One that was open stays
  // open when the first sub agent starts, so it never closes under a reader.
  const [activityChosen, setActivityOpen] = useState(family === null);
  const activityOpen = family === null || activityChosen;
  const [agentsOpen, setAgentsOpen] = useState(true);
  const [reveal, setReveal] = useState<{
    readonly index: number;
    readonly at: number;
  } | null>(null);
  const [tabFocus, setTabFocus] = useState<TabFocusState | null>(null);
  const focusAttempt = useRef(0);

  const focusContext = {
    surface,
    localBrowser,
    canFocusLocalTab,
    snapshot: state.snapshot,
  };
  const focusableViewed = focusableTabTarget(viewed.chat, focusContext);
  const focusableMain =
    viewed === member
      ? focusableViewed
      : focusableTabTarget(member.chat, focusContext);
  function targetKey(target: FocusTabTarget): string {
    return `${target.browser}:${target.generation}:${target.thread}:${String(target.tab)}`;
  }
  function statusFor(
    target: FocusTabTarget | null,
    source: TabFocusState['source'],
  ): TabFocusStatus | undefined {
    if (target === null || tabFocus?.source !== source) return undefined;
    return tabFocus.key === targetKey(target) ? tabFocus.status : undefined;
  }
  function focusTarget(
    target: FocusTabTarget,
    source: TabFocusState['source'],
  ): void {
    const focus = surface.focusTab;
    if (focus === undefined) return;
    const key = targetKey(target);
    if (
      tabFocus?.status === 'pending' &&
      tabFocus.key === key &&
      tabFocus.source === source
    )
      return;
    const attempt = ++focusAttempt.current;
    setTabFocus({ key, source, status: 'pending' });
    void focus(target)
      .catch(() => 'failed' as const)
      .then((result) => {
        if (focusAttempt.current !== attempt) return;
        setTabFocus(
          result === 'focused' ? null : { key, source, status: result },
        );
      });
  }
  const headerFocusStatus = statusFor(focusableViewed, 'header');
  const headerFocusMessage = tabFocusMessage(headerFocusStatus);
  const mainDiffersFromViewed =
    viewed !== member &&
    focusableMain !== null &&
    focusableViewed?.tab !== focusableMain.tab;

  const refreshing =
    state.linked?.id === chat.id && state.linked.state !== 'ready';
  let refreshMessage = 'Reconnect to refresh this task.';
  if (state.online) refreshMessage = 'Reload to refresh this task.';
  if (state.linked?.state === 'loading') refreshMessage = 'Refreshing task…';
  const online = state.online && !refreshing;
  const canShareTimelapse = steps.frames.length > 0;

  function closeStudio(): void {
    setStudioOpen(false);
    requestAnimationFrame(() => {
      title.current?.focus({ preventScroll: true });
    });
  }

  if (studioOpen) {
    return (
      <TimelapseStudio
        member={member}
        family={family}
        steps={steps}
        settings={studioSettings}
        onSettingsChange={setStudioSettings}
        surface={surface}
        visible={visible}
        onClose={closeStudio}
      />
    );
  }

  return (
    <main
      ref={view}
      className="watch"
      data-surface={surface.kind}
      aria-labelledby={titleId}
    >
      {/* Outside the layout, which a maximized player hides. */}
      <ActivityStatusAnnouncement member={member} />
      <div className="watch-layout">
        <button type="button" className="ghost watch-back" onClick={onBack}>
          <BackIcon />
          All tasks
        </button>
        <div className="watch-player">
          <Player
            member={viewed}
            playback={playback}
            visible={visible}
            now={now}
            onRevealStep={(index) => {
              setActivityOpen(true);
              setReveal((previous) => ({
                index,
                at: (previous?.at ?? 0) + 1,
              }));
            }}
          />
        </div>
        <header className="watch-header">
          <div className="watch-title-row">
            <div className="watch-title">
              <h1 ref={title} id={titleId} tabIndex={-1}>
                <span className="watch-role">
                  <RoleIcon member={viewed} />
                  {/* A task without sub agents has no roles to name. */}
                  {family === null && isMainAgent(viewed) ? null : (
                    <span className="visually-hidden">
                      {isMainAgent(viewed) ? 'Main agent' : 'Sub agent'}:{' '}
                    </span>
                  )}
                </span>
                <span>{viewed.chat.task}</span>
              </h1>
              {chat.hidden ? (
                <span className="watch-archived">Archived</span>
              ) : null}
            </div>
            <div className="watch-actions">
              <div className="watch-primary">
                <StopTaskAction
                  chat={chat}
                  online={online}
                  store={store}
                  onStopped={() => {
                    // The Stop button leaves; keep focus on the task.
                    title.current?.focus({ preventScroll: true });
                  }}
                />
                {focusableViewed === null ? null : (
                  <GoToTabButton
                    className="watch-go-to-tab"
                    status={headerFocusStatus}
                    onClick={() => {
                      focusTarget(focusableViewed, 'header');
                    }}
                  />
                )}
                {canShareTimelapse ? (
                  <button
                    type="button"
                    className="watch-share-timelapse"
                    onClick={() => {
                      setStudioOpen(true);
                    }}
                  >
                    <ShareTimelapseIcon />
                    Share timelapse
                  </button>
                ) : null}
                {chat.chat_url === null ? null : (
                  <OpenChat
                    url={chat.chat_url}
                    className="watch-open-chat"
                    label="Open in Chat"
                  />
                )}
                <AdmittedWorkNotice chat={chat} />
                {focusableViewed === null ? null : (
                  <p
                    className="watch-tab-note"
                    role="status"
                    aria-atomic="true"
                  >
                    {headerFocusMessage ?? ''}
                  </p>
                )}
              </div>
              <PinButton chat={chat} online={online} store={store} />
              <TaskActions
                chat={chat}
                online={online}
                store={store}
                placement="task"
              />
            </div>
          </div>
          {isMainAgent(viewed) ? null : (
            <p className="watch-delegation">
              {agentLabel(viewed)} · Registered{' '}
              {new Date(viewed.chat.firstAt).toLocaleString()}
              {viewed.chat.delegatedDuring === undefined ? null : (
                <> · Delegated during “{viewed.chat.delegatedDuring}”</>
              )}
            </p>
          )}
          {/* The task's own note stays while a sub agent is watched. */}
          <TaskNote
            member={member}
            chatLinked={chat.chat_url !== null}
            fromMain={viewed !== member}
            goToTab={
              focusableMain === null
                ? undefined
                : {
                    status: statusFor(focusableMain, 'main-note'),
                    disambiguate: mainDiffersFromViewed
                      ? 'for the main agent'
                      : undefined,
                    onClick: () => {
                      focusTarget(focusableMain, 'main-note');
                    },
                  }
            }
          />
          {/* Its way back is already named above when both need help. */}
          {viewed === member ? null : (
            <TaskNote
              member={viewed}
              chatLinked={
                chat.chat_url !== null || member.status === 'needs_help'
              }
              goToTab={
                focusableViewed === null
                  ? undefined
                  : {
                      status: statusFor(focusableViewed, 'viewed-note'),
                      onClick: () => {
                        focusTarget(focusableViewed, 'viewed-note');
                      },
                    }
              }
            />
          )}
          {refreshing ? (
            <div className="watch-refresh">
              <span role="status">{refreshMessage}</span>
              {state.online && state.linked.state !== 'loading' ? (
                <button
                  type="button"
                  onClick={() => {
                    // The button leaves while the task reloads.
                    title.current?.focus({ preventScroll: true });
                    void store.openLinked();
                  }}
                >
                  Reload task
                </button>
              ) : null}
            </div>
          ) : null}
          <RunDetails member={viewed} now={now} showRole={family !== null} />
        </header>
        <div className="watch-side">
          <ActivityList
            playback={playback}
            now={now}
            reveal={reveal}
            open={activityOpen}
            onToggle={
              family === null
                ? undefined
                : () => {
                    setActivityOpen(!activityOpen);
                  }
            }
          />
          {family === null ? null : (
            <TaskAgentList
              family={family}
              viewing={viewed.chat.id}
              latestOf={latestOf}
              open={agentsOpen}
              onToggle={() => {
                setAgentsOpen(!agentsOpen);
              }}
              onView={(id) => {
                setPicked(id);
                playback.jumpToCurrent();
              }}
              now={now}
            />
          )}
        </div>
      </div>
    </main>
  );
}
