// The task view's agents panel: the main agent and the sub agents it started,
// each with its newest screenshot and status. Picking one narrows the player
// and the Activity list to that agent's steps.
import { useEffect, useId, useRef, useState, type ReactElement } from 'react';
import type { HistoryEntry } from '../../src/monitor/index.ts';
import { CrownIcon, SignalIcon } from './icons.tsx';
import {
  PanelHead,
  StepThumbnail,
  useNearby,
  type Watch,
} from './side-panel.tsx';
import { StatusBadge } from './task-meta.tsx';
import {
  agentLabel,
  ago,
  isMainAgent,
  noStepsRecorded,
  taskLabelIds,
  type Member,
  type TaskAgents,
} from './team.ts';

function AgentRow({
  agent,
  viewing,
  showTask,
  latest,
  now,
  watch,
  onView,
}: {
  readonly agent: Member;
  readonly viewing: boolean;
  readonly showTask: boolean;
  readonly latest: HistoryEntry | null;
  readonly now: number;
  readonly watch: Watch;
  readonly onView: (chat: string) => void;
}): ReactElement {
  const { chat, status } = agent;
  const empty = latest === null && noStepsRecorded(agent);
  // Holds its screenshot only while the row is near view in an open panel.
  const row = useRef<HTMLLIElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const element = row.current;
    return element === null ? undefined : watch(element, setNear);
  }, [watch]);
  return (
    <li ref={row}>
      <button
        type="button"
        className="agent-row"
        title={showTask || viewing ? undefined : chat.task}
        aria-current={viewing ? 'true' : undefined}
        onClick={() => {
          onView(chat.id);
        }}
      >
        <span className="step-thumb agent-thumb">
          {near && latest !== null ? <StepThumbnail entry={latest} /> : null}
        </span>
        <span className="agent-row-text">
          <span className="agent-row-name">{agentLabel(agent)}</span>
          <span className={showTask ? 'agent-row-title' : 'visually-hidden'}>
            {chat.task}
          </span>
          <span className="agent-row-meta">
            {status !== 'idle' ? <StatusBadge status={status} /> : null}
            {empty || status === 'idle' ? (
              <span className="agent-row-idle">
                {empty
                  ? 'No steps recorded'
                  : `Idle · ${ago(chat.lastAt, now)}`}
              </span>
            ) : null}
            {viewing ? (
              <span className="agent-row-viewing">Viewing now</span>
            ) : null}
            {isMainAgent(agent) ? (
              <span className="agent-row-main">
                <CrownIcon />
                <span className="visually-hidden">Main agent</span>
              </span>
            ) : null}
          </span>
        </span>
      </button>
    </li>
  );
}

export function TaskAgentList({
  family,
  viewing,
  latestOf,
  open,
  onToggle,
  onView,
  now,
}: {
  readonly family: TaskAgents;
  /** The chat ID of the agent the player shows. */
  readonly viewing: string;
  /** An agent's newest screenshot, when it has one. */
  readonly latestOf: (agent: Member) => HistoryEntry | null;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly onView: (chat: string) => void;
  readonly now: number;
}): ReactElement {
  const heading = useId();
  const unlisted = family.total - family.agents.length;
  const selected = family.agents.find((agent) => agent.chat.id === viewing);
  const labels = taskLabelIds(family.agents, selected?.chat.task ?? '');
  const area = useRef<HTMLDivElement>(null);
  const watch = useNearby(() => area.current);
  return (
    <section
      className="side-panel agents"
      aria-labelledby={heading}
      data-collapsed={open ? undefined : ''}
    >
      <PanelHead
        icon={<SignalIcon />}
        title="This Task’s Agents"
        titleId={heading}
        meta={`${String(family.running)} of ${String(family.total)} running`}
        open={open}
        onToggle={onToggle}
      />
      <div ref={area} className="agents-scroll" hidden={!open}>
        <ul className="agents-list">
          {family.agents.map((agent) => (
            <AgentRow
              key={agent.chat.id}
              agent={agent}
              viewing={agent.chat.id === viewing}
              showTask={labels.has(agent.chat.id)}
              latest={latestOf(agent)}
              now={now}
              watch={watch}
              onView={onView}
            />
          ))}
        </ul>
        {unlisted > 0 ? (
          <p className="agents-more">
            {unlisted === 1
              ? '1 more agent is not shown here.'
              : `${String(unlisted)} more agents are not shown here.`}{' '}
            Their steps play with the main agent’s.
          </p>
        ) : null}
      </div>
    </section>
  );
}
