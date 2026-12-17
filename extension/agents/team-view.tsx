// Home's gallery: task cards in Needs help, Live and Idle sections.
import { useId, useRef, type ReactElement } from 'react';
import { OpenChat } from './chat-link.tsx';
import { ExpandIcon } from './icons.tsx';
import type { EntryProps } from './member.tsx';
import { TaskPreview, useReplayTrigger } from './preview.tsx';
import { TaskActions } from './task-actions.tsx';
import { AgentLabel, StatusBadge } from './task-meta.tsx';
import {
  ago,
  leadActivity,
  statusLabels,
  taskStatuses,
  type Lead,
  type Member,
} from './team.ts';

/**
 * The title button opens the task and stretches over the whole card; the
 * chat link and the task menu sit above it. The screenshot replays while the
 * card is hovered or holds focus.
 */
function TaskCard({
  member,
  state,
  store,
  now,
  onWatch,
}: EntryProps & { readonly member: Member }): ReactElement {
  const { agent, chat } = member;
  const id = useId();
  const screen = useRef<HTMLDivElement>(null);
  const { replay, handlers } = useReplayTrigger();
  const activity = leadActivity(member, state.chats);
  // Live cards show no time.
  const time = member.status === 'live' ? null : ago(chat.lastAt, now);
  return (
    <article className="task-card" {...handlers}>
      {/* Monitor morphs this screen into the task view (`cardScreen`). */}
      <div className="member-screen" data-chat={chat.id} ref={screen}>
        <TaskPreview
          member={member}
          store={store}
          online={state.online}
          replay={replay}
          size="card"
          descriptionId={`${id}-screen`}
        />
        <span className="task-card-status" id={`${id}-status`}>
          <StatusBadge
            status={member.status}
            helpRequest={member.helpRequest}
          />
        </span>
        <span className="task-card-expand" aria-hidden="true">
          <ExpandIcon />
        </span>
        {chat.chat_url === null ? null : (
          <OpenChat
            url={chat.chat_url}
            className="task-card-chat"
            label={
              <span className="visually-hidden">Open chat for {chat.task}</span>
            }
          />
        )}
      </div>
      <header className="task-card-head">
        <h3>
          <button
            type="button"
            className="task-card-open"
            aria-describedby={`${id}-status ${id}-activity ${id}-screen`}
            onClick={() => {
              onWatch(chat.id, screen.current);
            }}
          >
            {chat.task}
          </button>
        </h3>
        <TaskActions chat={chat} online={state.online} store={store} />
      </header>
      <p className="task-card-meta">
        <AgentLabel agent={agent} />
        {time === null ? null : (
          <time dateTime={new Date(chat.lastAt).toISOString()}>{time}</time>
        )}
      </p>
      <span className="visually-hidden" id={`${id}-activity`}>
        {activity}
      </span>
    </article>
  );
}

export function TaskGrid({
  leads,
  ...entry
}: EntryProps & { readonly leads: readonly Lead[] }): ReactElement {
  return (
    <div className="task-grid">
      {leads.map(({ member }) => (
        <TaskCard key={member.chat.id} member={member} {...entry} />
      ))}
    </div>
  );
}

/**
 * One section per status, keeping the order of `leads`; an empty section is
 * left out, label and all.
 */
export function Gallery({
  leads,
  ...entry
}: EntryProps & { readonly leads: readonly Lead[] }): ReactElement {
  return (
    <div className="gallery">
      {taskStatuses.map((status) => {
        const section = leads.filter(({ member }) => member.status === status);
        const id = `${status}-title`;
        return section.length === 0 ? null : (
          <section key={status} className="task-group" aria-labelledby={id}>
            <h2 id={id}>{statusLabels[status]}</h2>
            <TaskGrid leads={section} {...entry} />
          </section>
        );
      })}
    </div>
  );
}
