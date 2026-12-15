// A task's status badge and agent label, shared by Home, the task page and the
// inline card.
import type { ReactElement } from 'react';
import { AgentIcon } from './agent.tsx';
import { statusLabels, type AgentDisplay, type TaskStatus } from './team.ts';

/** Every status gets the same flat pill; only Live has a dot. */
export function StatusBadge({
  status,
  note = null,
  pulsing = false,
}: {
  readonly status: TaskStatus;
  /** The agent's note, read with the status. */
  readonly note?: string | null;
  /** Live's dot pulses while the player follows its newest step. */
  readonly pulsing?: boolean;
}): ReactElement {
  return (
    <span
      className="status-badge"
      data-status={status}
      data-pulsing={pulsing ? '' : undefined}
    >
      {status === 'live' ? (
        <span className="status-badge-dot" aria-hidden="true" />
      ) : null}
      {statusLabels[status]}
      {note === null ? null : <span className="visually-hidden">: {note}</span>}
    </span>
  );
}

/** The agent's mark in a circle and its name; text size and color come from the context. */
export function AgentLabel({
  agent,
}: {
  readonly agent: AgentDisplay;
}): ReactElement {
  return (
    <span className="agent-label">
      <span className="agent-avatar" aria-hidden="true">
        <AgentIcon family={agent.family} />
      </span>
      <span className="agent-name">{agent.name}</span>
    </span>
  );
}
