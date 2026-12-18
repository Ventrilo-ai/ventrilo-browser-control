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
  ActivityStopScope,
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
  GridCamIcon,
  OpenIcon,
  PinIcon,
  ShareTimelapseIcon,
  SubAgentIcon,
} from './icons.tsx';
import { ActivityStatusAnnouncement } from './member.tsx';
import { openingAgent, stepsOf } from './player.ts';
import {
  SecurityCamGrid,
  SteerIslandToast,
  type VoiceActivityBanner,
} from './security-cam.tsx';
import type { MonitorState, MonitorStore } from './state.ts';
import { SteerComposer, StreamChatPanel } from './stream-chat.tsx';
import { focusableTabTarget, type MonitorSurface } from './surface.ts';
import { Player, usePlayback, useSteps } from './tape.tsx';
import { TaskActions, pinFailure } from './task-actions.tsx';
import { TaskAgentList } from './task-agents.tsx';
import { AgentLabel, StatusBadge } from './task-meta.tsx';
import {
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
import { numberFamilyAgents, type SteerTarget } from './voice-steer.ts';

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
  status,
  onClick,
}: {
  readonly status: TabFocusStatus | undefined;
  readonly onClick: () => void;
}): ReactElement {
  const pending = status === 'pending';
  return (
    <button
      type="button"
      className="watch-go-to-tab"
      aria-busy={pending || undefined}
      aria-disabled={pending || undefined}
      onClick={() => {
        if (!pending) onClick();
      }}
    >
      {pending ? 'Switching…' : 'Go to tab'}
      <OpenIcon />
    </button>
  );
}

function HelpCard({
  request,
  chatLinked,
}: {
  readonly request: string;
  readonly chatLinked: boolean;
}): ReactElement {
  const id = useId();
  return (
    <section className="task-help" aria-labelledby={id}>
      <h2 id={id}>
        <StatusBadge status="needs_help" />
      </h2>
      <div className="task-help-body">
        <p>{request}</p>
        {chatLinked ? null : (
          <p className="task-help-return">
            Reply in the original chat to continue.
          </p>
        )}
      </div>
    </section>
  );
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
        document.querySelector(
          'dialog[open], [popover]:popover-open:not(.steer-island)',
        ) !== null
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
  // A visible request settles selection immediately. Otherwise wait for
  // successful history, including a retry, before choosing a stream.
  if (picked === null) {
    const opening = openingAgent(
      steps.loading || steps.error !== null ? null : steps.frames,
      chat.id,
      subAgents,
      member.helpRequest !== null,
    );
    if (opening !== null) setPicked(opening);
  }
  const [studioOpen, setStudioOpen] = useState(false);
  const [studioSettings, setStudioSettings] = useState<TimelapseSettings>(
    defaultTimelapseSettings,
  );
  const hasSubAgents = family !== null && family.agents.length > 1;
  const [viewModeChoice, setViewModeChoice] = useState<
    'auto' | 'cam' | 'single'
  >('auto');
  let viewMode: 'cam' | 'single' = hasSubAgents ? 'cam' : 'single';
  if (viewModeChoice !== 'auto') viewMode = viewModeChoice;
  const showingCamGrid = viewMode === 'cam' && hasSubAgents;
  const [voiceBanner, setVoiceBanner] = useState<VoiceActivityBanner | null>(
    null,
  );
  const [pulsedChats, setPulsedChats] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const pulseTimersRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    const timers = pulseTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);
  function pulseAgent(chatId: string): void {
    const existing = pulseTimersRef.current.get(chatId);
    if (existing !== undefined) window.clearTimeout(existing);
    setPulsedChats((previous) => {
      const next = new Set(previous);
      next.add(chatId);
      return next;
    });
    const timer = window.setTimeout(() => {
      pulseTimersRef.current.delete(chatId);
      setPulsedChats((previous) => {
        if (!previous.has(chatId)) return previous;
        const next = new Set(previous);
        next.delete(chatId);
        return next;
      });
    }, 2400);
    pulseTimersRef.current.set(chatId, timer);
  }
  const steerAgents = family?.agents ?? [member];
  const viewed =
    family?.agents.find((agent) => agent.chat.id === picked) ?? member;
  const playback = usePlayback(steps, viewed, subAgents);
  const defaultSteerTarget: SteerTarget = showingCamGrid
    ? { kind: 'main' }
    : { kind: 'agent', chatId: viewed.chat.id };
  const activeEntryId =
    !showingCamGrid && playback.index >= 0
      ? playback.frames[playback.index]?.id
      : undefined;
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
  const [agentsOpen, setAgentsOpen] = useState(!hasSubAgents);
  const [reveal, setReveal] = useState<{
    readonly id: string;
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
  function targetKey(target: FocusTabTarget): string {
    return `${target.browser}:${target.generation}:${target.thread}:${String(target.tab)}`;
  }
  function focusTarget(target: FocusTabTarget): void {
    const focus = surface.focusTab;
    if (focus === undefined) return;
    const key = targetKey(target);
    if (tabFocus?.status === 'pending' && tabFocus.key === key) return;
    const attempt = ++focusAttempt.current;
    setTabFocus({ key, status: 'pending' });
    void focus(target)
      .catch(() => 'failed' as const)
      .then((result) => {
        if (focusAttempt.current !== attempt) return;
        setTabFocus(result === 'focused' ? null : { key, status: result });
      });
  }
  const help = viewed.helpRequest;
  const focusStatus =
    focusableViewed !== null && tabFocus?.key === targetKey(focusableViewed)
      ? tabFocus.status
      : undefined;
  const refreshing =
    state.linked?.id === chat.id && state.linked.state !== 'ready';
  let refreshMessage = 'Reconnect to refresh this task.';
  if (state.online) refreshMessage = 'Reload to refresh this task.';
  if (state.linked?.state === 'loading') refreshMessage = 'Refreshing task…';
  const online = state.online && !refreshing;
  const canShareTimelapse = steps.frames.length > 0;
  const viewedNumbered = numberFamilyAgents(steerAgents).find(
    (item) => item.member.chat.id === viewed.chat.id,
  );
  const stoppingSingleSubAgent =
    hasSubAgents && !showingCamGrid && !isMainAgent(viewed);
  const stopChat = stoppingSingleSubAgent ? viewed.chat : chat;
  let stopScope: ActivityStopScope | undefined;
  let stopLabel: string | undefined;
  if (stoppingSingleSubAgent) {
    stopScope = 'agent';
    stopLabel = `Stop ${viewedNumbered?.shortLabel ?? 'agent'}`;
  } else if (hasSubAgents) {
    stopLabel = 'Stop all';
  }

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
        initialMode={showingCamGrid ? 'grid' : 'single'}
        viewedAgent={viewed}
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
      <ActivityStatusAnnouncement key={viewed.chat.id} member={viewed} />
      <SteerIslandToast
        banner={voiceBanner}
        agents={steerAgents}
        onDismissBanner={() => {
          setVoiceBanner(null);
        }}
        onPulseAgent={pulseAgent}
        onInspect={
          hasSubAgents
            ? (id) => {
                setPicked(id);
                setViewModeChoice('single');
                playback.jumpToCurrent();
              }
            : undefined
        }
      />
      <div
        className="watch-layout"
        data-mode={showingCamGrid ? 'cam' : 'single'}
      >
        <div className="watch-topbar">
          <div className="watch-nav-left">
            <button type="button" className="ghost watch-back" onClick={onBack}>
              <BackIcon />
              All tasks
            </button>
            {hasSubAgents && !showingCamGrid ? (
              <button
                type="button"
                className="ghost watch-back-grid"
                onClick={() => {
                  setPicked(chat.id);
                  setViewModeChoice('cam');
                }}
              >
                <GridCamIcon />
                Back to grid
              </button>
            ) : null}
          </div>
          {hasSubAgents ? (
            <div
              className="watch-mode-switch"
              role="group"
              aria-label="Monitor layout"
            >
              <button
                type="button"
                className="watch-mode-btn"
                aria-pressed={viewMode === 'cam'}
                onClick={() => {
                  setViewModeChoice('cam');
                }}
              >
                <GridCamIcon />
                Grid ({String(family.agents.length)})
              </button>
              <button
                type="button"
                className="watch-mode-btn"
                aria-pressed={viewMode === 'single'}
                onClick={() => {
                  setViewModeChoice('single');
                }}
              >
                Single
              </button>
            </div>
          ) : null}
        </div>
        {showingCamGrid ? (
          <div className="watch-cam">
            <SecurityCamGrid
              agents={family.agents}
              latestOf={latestOf}
              pulsedChats={pulsedChats}
              onInspect={(id) => {
                setPicked(id);
                setViewModeChoice('single');
                playback.jumpToCurrent();
              }}
            />
          </div>
        ) : (
          <div className="watch-player">
            <Player
              member={viewed}
              playback={playback}
              visible={visible}
              now={now}
              onRevealStep={(id) => {
                setActivityOpen(true);
                setReveal((previous) => ({
                  id,
                  at: (previous?.at ?? 0) + 1,
                }));
              }}
            />
          </div>
        )}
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
                  chat={stopChat}
                  scope={stopScope}
                  label={stopLabel}
                  online={online}
                  store={store}
                  onStopped={() => {
                    // The Stop button leaves; keep focus on the task.
                    title.current?.focus({ preventScroll: true });
                  }}
                />
                {!showingCamGrid && focusableViewed !== null ? (
                  <GoToTabButton
                    status={focusStatus}
                    onClick={() => {
                      focusTarget(focusableViewed);
                    }}
                  />
                ) : null}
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
                {!showingCamGrid && focusableViewed !== null ? (
                  <p
                    className="watch-tab-note"
                    role="status"
                    aria-atomic="true"
                  >
                    {tabFocusMessage(focusStatus) ?? ''}
                  </p>
                ) : null}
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
          {help === null ? null : (
            <HelpCard request={help} chatLinked={chat.chat_url !== null} />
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
          {hasSubAgents ? (
            <StreamChatPanel
              agents={family.agents}
              frames={steps.frames}
              viewing={viewed.chat.id}
              activeEntryId={activeEntryId}
              defaultTarget={defaultSteerTarget}
              online={online}
              surface={surface}
              store={store}
              onBannerChange={setVoiceBanner}
              onSelectStep={(id, entryId) => {
                setPicked(id);
                setViewModeChoice('single');
                if (entryId === undefined) playback.jumpToCurrent();
                else playback.seekToFrame(entryId);
              }}
            />
          ) : null}
          {showingCamGrid ? null : (
            <ActivityList
              chat={viewed.chat.id}
              calls={store.calls}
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
              footer={
                hasSubAgents ? undefined : (
                  <SteerComposer
                    numbered={numberFamilyAgents(steerAgents)}
                    defaultTarget={defaultSteerTarget}
                    online={online}
                    surface={surface}
                    store={store}
                    onBannerChange={setVoiceBanner}
                    allowMentions={false}
                  />
                )
              }
            />
          )}
          {family === null || showingCamGrid ? null : (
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
