// A task's status badge and agent label, shared by Home, the task page and the
// inline card.
import type { ReactElement } from 'react';
import { AgentIcon } from './agent.tsx';
import { statusLabels, type AgentDisplay, type TaskStatus } from './team.ts';

/** Every status gets the same flat pill; only Live has a dot. */
export function StatusBadge({
  status,
  helpRequest = null,
  pulsing = false,
}: {
  readonly status: TaskStatus;
  /** Action the user needs to take, read with the status. */
  readonly helpRequest?: string | null;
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
      {helpRequest === null ? null : (
        <span className="visually-hidden">: {helpRequest}</span>
      )}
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
