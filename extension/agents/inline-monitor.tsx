// Inline cards show only their originating task's latest observation. A root
// with workers adds a read-only summary of them.
import type { ReactElement } from 'react';
import { AdmittedWorkNotice, StopTaskAction } from './activity-control.tsx';
import {
  InlineHelpRequest,
  ActivityStatusAnnouncement,
  Avatar,
  SourceTag,
  WorkerRoster,
} from './member.tsx';
import { Screenshot } from './preview.tsx';
import type { MonitorState, MonitorStore } from './state.ts';
import { StatusBadge } from './task-meta.tsx';
import {
  familyNow,
  familyOf,
  imageSource,
  type Member,
  type Team,
} from './team.ts';

export function InlineMonitor({
  task,
  member,
  team,
  state,
  store,
}: {
  readonly task: string | null;
  readonly member: Member | undefined;
  readonly team: Team;
  readonly state: MonitorState;
  readonly store: MonitorStore;
}): ReactElement {
  let message = 'This task is not available.';
  if (task === null) message = 'Expand the monitor to view all browser tasks.';
  else if (state.snapshot === undefined) message = state.status;
  else if (state.linked?.id === task && state.linked.state === 'loading')
    message = 'Loading this task…';
  else if (!state.online) message = 'Reconnect to load this task.';
  const workers = member === undefined ? null : familyOf(team, member);
  const source =
    member === undefined ? null : imageSource(member.chat, state.chats);
  // A root's activity and screenshot can come from different workers, so its
  // line names the step's source instead of pairing it with the page.
  let activity = '';
  if (member !== undefined)
    activity =
      workers === null
        ? [member.now, member.where].filter((part) => part !== '').join(' · ')
        : familyNow(member, state.chats);

  return (
    <main className="inline-monitor" aria-label="This chat’s browser activity">
      {member === undefined ? (
        <p role="status">{message}</p>
      ) : (
        <>
          <header className="inline-heading">
            <Avatar agent={member.agent} />
            <h2 title={member.chat.task}>{member.chat.task}</h2>
            <StatusBadge status={member.status} />
          </header>
          <ActivityStatusAnnouncement
            key={`${member.chat.id}:${String(member.chat.createdRevision)}:status`}
            member={member}
          />
          <InlineHelpRequest member={member} />
          <AdmittedWorkNotice chat={member.chat} />
          <StopTaskAction
            key={`${member.chat.id}:${String(member.chat.createdRevision)}:stop`}
            chat={member.chat}
            online={state.online}
            store={store}
          />
          <div className="inline-screen">
            <Screenshot
              key={`${member.chat.id}:${String(member.chat.createdRevision)}`}
              entry={member.chat.latestImage}
              alt={`${member.chat.task}: ${member.where}`}
              empty="Nothing to show yet"
              agent={member.agent}
            />
            {source === null ? null : (
              <SourceTag source={source} className="source-tag inline-source" />
            )}
          </div>
          <p className="inline-activity" title={activity}>
            {activity}
          </p>
          {workers === null ? null : (
            <WorkerRoster
              workers={workers}
              rootTask={member.chat.task}
              total={member.chat.workerCount ?? 0}
            />
          )}
        </>
      )}
      {state.error === null ? null : <p role="alert">{state.error}</p>}
      {state.online ? null : (
        <div className="inline-connection">
          <span role="status">{state.status}</span>
          {state.connection === 'lost' ? (
            <button type="button" onClick={store.reconnect}>
              Reconnect
            </button>
          ) : null}
        </div>
      )}
    </main>
  );
}
