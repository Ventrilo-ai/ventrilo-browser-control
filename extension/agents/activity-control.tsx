import { useState, type ReactElement } from 'react';
import type {
  ActivityStopScope,
  MonitorChat,
} from '../../src/monitor/index.ts';
import { StopIcon } from './icons.tsx';
import type { MonitorStore } from './state.ts';

export function AdmittedWorkNotice({
  chat,
}: {
  readonly chat: MonitorChat;
}): ReactElement | null {
  const { activity } = chat;
  if (chat.control?.state !== 'stopped' || activity?.state !== 'running')
    return null;
  return (
    <p className="stop-task-note">
      {activity.browser === null
        ? 'Finishing a file operation already in progress.'
        : 'Finishing a browser command already in progress.'}
    </p>
  );
}

export function StopTaskAction({
  chat,
  online,
  store,
  onStopped,
  scope,
  label,
}: {
  readonly chat: MonitorChat;
  readonly online: boolean;
  readonly store: MonitorStore;
  /** Called once the monitor confirms this Stop. */
  readonly onStopped?: () => void;
  readonly scope?: ActivityStopScope | undefined;
  readonly label?: string | undefined;
}): ReactElement | null {
  const [request, setRequest] = useState<'idle' | 'pending' | 'failed'>('idle');
  const control = chat.control;
  const canStop =
    scope === 'agent'
      ? control?.state === 'working'
      : control?.state === 'working' || control?.can_stop === true;
  const pending = request === 'pending';
  if (!canStop && !pending) return null;

  async function stopTask(): Promise<void> {
    if (!canStop || pending || !online) return;
    setRequest('pending');
    try {
      await store.changeActivityControl({
        chat: chat.id,
        createdRevision: chat.createdRevision,
        action: 'stop',
        ...(scope === undefined ? {} : { scope }),
      });
      setRequest('idle');
      onStopped?.();
    } catch (cause) {
      console.error(
        new Error('Could not confirm that the task stopped.', { cause }),
      );
      setRequest('failed');
    }
  }

  return (
    <>
      <button
        type="button"
        className="stop-task"
        aria-busy={pending || undefined}
        aria-disabled={pending || undefined}
        disabled={!online}
        onClick={() => {
          void stopTask();
        }}
      >
        <StopIcon />
        {pending ? 'Stopping…' : (label ?? 'Stop task')}
      </button>
      {request === 'failed' ? (
        <p className="stop-task-note" role="alert">
          The monitor couldn’t confirm that the task stopped. Check the task’s
          status before trying again.
        </p>
      ) : null}
    </>
  );
}
