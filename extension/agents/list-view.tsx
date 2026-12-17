// Home's list layout: one flat list of tasks under column headers that sort
// and filter it. Rows open their task; each row's menu stays a separate control.
import { useId, useRef, type ReactElement } from 'react';
import { agentChoices, ChoiceMenu, type Choice } from './home-controls.tsx';
import { ChevronDownIcon, ExpandIcon, SortIcon } from './icons.tsx';
import type { EntryProps } from './member.tsx';
import { TaskPreview, useReplayTrigger } from './preview.tsx';
import { TaskActions } from './task-actions.tsx';
import { AgentLabel, StatusBadge } from './task-meta.tsx';
import {
  lastActive,
  leadActivity,
  statusLabels,
  taskStatuses,
  type HomeFilters,
  type Lead,
  type ListSort,
  type Member,
  type StatusFilter,
} from './team.ts';

const sortChoices: readonly Choice<ListSort>[] = [
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
];

const statusChoices: readonly Choice<StatusFilter>[] = [
  { value: 'all', label: 'All statuses' },
  ...taskStatuses.map((value) => ({ value, label: statusLabels[value] })),
];

function TaskRow({
  member,
  state,
  store,
  now,
  onWatch,
}: EntryProps & { readonly member: Member }): ReactElement {
  const { agent, chat } = member;
  const screen = useRef<HTMLSpanElement>(null);
  const { replay, handlers } = useReplayTrigger();
  const id = useId();
  return (
    <li className="task-row" {...handlers}>
      <div className="task-row-task">
        {/* Monitor morphs this screen into the task view (`cardScreen`). */}
        <span
          ref={screen}
          className="task-row-screen member-screen"
          data-chat={chat.id}
        >
          <TaskPreview
            member={member}
            store={store}
            online={state.online}
            replay={replay}
            size="row"
            descriptionId={`${id}-screen`}
          />
          <span className="task-row-expand" aria-hidden="true">
            <ExpandIcon />
          </span>
        </span>
        <div className="task-row-text">
          {/* Its stretched hit area makes the whole row open the task. */}
          <button
            type="button"
            className="task-row-open"
            aria-describedby={`${id}-status ${id}-activity ${id}-screen`}
            onClick={() => {
              onWatch(chat.id, screen.current);
            }}
          >
            {chat.task}
          </button>
          <p className="task-row-subtitle">
            <span className="task-row-agent-inline">{agent.name} · </span>
            {lastActive(member.chat, now)}
          </p>
          <span id={`${id}-activity`} hidden>
            {leadActivity(member, state.chats)}
          </span>
        </div>
      </div>
      <div className="task-row-status" id={`${id}-status`}>
        <StatusBadge status={member.status} helpRequest={member.helpRequest} />
      </div>
      <div className="task-row-agent">
        <AgentLabel agent={agent} />
      </div>
      <TaskActions chat={chat} online={state.online} store={store} />
    </li>
  );
}

export function TaskRows({
  leads,
  label,
  ...entry
}: EntryProps & {
  readonly leads: readonly Lead[];
  readonly label: string;
}): ReactElement {
  return (
    <ul className="task-list-rows" aria-label={label}>
      {leads.map(({ member }) => (
        <TaskRow key={member.chat.id} member={member} {...entry} />
      ))}
    </ul>
  );
}

/** Home's tasks that are not archived in one list; the headers sort and filter it. */
export function TaskList({
  leads,
  filters,
  onFilters,
  agents,
  sort,
  onSort,
  ...entry
}: EntryProps & {
  /** Filtered and in list order. */
  readonly leads: readonly Lead[];
  readonly filters: HomeFilters;
  readonly onFilters: (next: HomeFilters) => void;
  readonly agents: readonly string[];
  readonly sort: ListSort;
  readonly onSort: (next: ListSort) => void;
}): ReactElement {
  return (
    <div className="task-list">
      <div
        className="task-list-head"
        role="group"
        aria-label="Sort and filter tasks"
      >
        <div className="column-head">
          <ChoiceMenu
            label="Task"
            choices={sortChoices}
            value={sort}
            onChange={onSort}
            className="column-menu-trigger"
          >
            Task
            <SortIcon />
          </ChoiceMenu>
        </div>
        <div className="column-head">
          <ChoiceMenu
            label="Status"
            choices={statusChoices}
            value={filters.status}
            onChange={(status) => {
              onFilters({ ...filters, status });
            }}
            className="column-menu-trigger"
          >
            Status
            <ChevronDownIcon />
          </ChoiceMenu>
        </div>
        <div className="column-head">
          <ChoiceMenu
            label="Agent"
            choices={agentChoices(agents)}
            value={filters.agent}
            onChange={(agent) => {
              onFilters({ ...filters, agent });
            }}
            className="column-menu-trigger"
          >
            Agent
            <ChevronDownIcon />
          </ChoiceMenu>
        </div>
      </div>
      {leads.length === 0 ? null : (
        <TaskRows leads={leads} label="Browser tasks" {...entry} />
      )}
    </div>
  );
}
