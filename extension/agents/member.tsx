// Provider identity, reported status and how a view opens a task.
import { useEffect, useRef, type ReactElement } from 'react';
import { AgentIcon } from './agent.tsx';
import type { MonitorState, MonitorStore } from './state.ts';
import {
  agentLabel,
  noStepsRecorded,
  parentNote,
  statusLabels,
  type AgentDisplay,
  type Member,
  type Placed,
  type Source,
} from './team.ts';

/** Opens a task, morphing from `from` when it is the task's preview. */
export type OnWatch = (chat: string, from: HTMLElement | null) => void;

/** What every Home entry needs to show and open its task. */
export interface EntryProps {
  readonly state: MonitorState;
  readonly store: MonitorStore;
  readonly now: number;
  readonly onWatch: OnWatch;
}

export function Avatar({
  agent,
}: {
  readonly agent: AgentDisplay;
}): ReactElement {
  return (
    <span className="avatar" aria-hidden="true">
      <AgentIcon family={agent.family} />
    </span>
  );
}

export function ActivityNote({
  member,
}: {
  readonly member: Member;
}): ReactElement | null {
  if (member.statusNote === null) return null;
  return <p className="activity-note">{member.statusNote}</p>;
}

/** Announces changes to the focused task once, even if the monitor polls again. */
export function ActivityStatusAnnouncement({
  member,
}: {
  readonly member: Member;
}): ReactElement {
  const region = useRef<HTMLParagraphElement>(null);
  const previous = useRef<string | undefined>(undefined);
  const message = [statusLabels[member.status], member.statusNote]
    .filter((part) => part !== null)
    .join('. ');
  useEffect(() => {
    if (region.current !== null && previous.current !== undefined)
      region.current.textContent = message;
    previous.current = message;
  }, [message]);
  return <p className="visually-hidden" role="status" ref={region} />;
}

/** Names the agent behind a screenshot in a root's combined activity. */
export function SourceTag({
  source,
  className = 'source-tag',
}: {
  readonly source: Source;
  readonly className?: string;
}): ReactElement {
  return (
    <span className={className} title={`From ${source.name}`}>
      <span className="source-icon" aria-hidden="true">
        <AgentIcon family={source.agent.family} />
      </span>
      <span className="source-name">
        <span className="visually-hidden">From </span>
        {source.name}
      </span>
    </span>
  );
}

const rosterRows = 3;

/**
 * The workers a root shows here. Totals come from the root's own count; rows
 * beyond the first few and workers not on this page are summarized.
 */
export function WorkerRoster({
  workers,
  total,
}: {
  readonly workers: readonly Placed[];
  readonly total: number;
}): ReactElement {
  const rows = workers.slice(0, rosterRows);
  const more = Math.max(0, total - rows.length);
  return (
    <div className="roster">
      <p className="roster-head">
        Workers <span className="count">{total}</span>
      </p>
      {rows.length === 0 ? null : (
        <ul className="roster-list">
          {rows.map((placed) => {
            const { member } = placed;
            const note = parentNote(placed);
            const title = [
              agentLabel(member),
              member.chat.task,
              member.chat.delegatedDuring === undefined
                ? null
                : `Delegated during “${member.chat.delegatedDuring}”`,
              member.statusNote,
              note,
            ]
              .filter((part) => part !== null)
              .join(' · ');
            return (
              <li
                key={member.chat.id}
                data-depth={String(Math.min(placed.depth, 3))}
              >
                <span className="roster-row" title={title}>
                  <span
                    className="roster-dot"
                    data-status={member.status}
                    aria-hidden="true"
                  />
                  <span className="roster-icon" aria-hidden="true">
                    <AgentIcon family={member.agent.family} />
                  </span>
                  <span className="roster-title">
                    {agentLabel(member)} · {member.chat.task}
                  </span>
                  <span className="roster-now">
                    {member.status === 'idle' && noStepsRecorded(member)
                      ? 'No steps recorded'
                      : statusLabels[member.status]}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {more === 0 ? null : (
        <p className="roster-more">
          {rows.length === 0
            ? `${String(more)} not shown here`
            : `+${String(more)} more`}
        </p>
      )}
    </div>
  );
}
