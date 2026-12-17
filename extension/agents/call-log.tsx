// Load a bounded snapshot only while the reader has opened this agent's log.
// A distinct component per agent prevents a late result replacing another log.
import { useEffect, useRef, useState, type ReactElement } from 'react';
import type { CallEntry, CallPage } from '../../src/monitor/index.ts';
import { describeActivity } from '../agent-activity.ts';
import type { MonitorClient } from './client.ts';
import { clockTime } from './player.ts';

const reasons: Record<NonNullable<CallEntry['reason']>, string> = {
  queue: 'Screenshot queue full',
  privacy: 'Screenshot withheld by privacy controls',
  target: 'Could not confirm the target tab',
  'no-page': 'No single page to capture',
  capture: 'Page capture failed',
  storage: 'Could not save the screenshot locally',
  stopped: 'Task stopped before capture finished',
};

function captureLabel(call: CallEntry, day: number): string {
  switch (call.capture) {
    case 'published':
      return call.receivedAt === null
        ? 'Screenshot record no longer retained'
        : 'Screenshot received ' + clockTime(call.receivedAt, day);
    case 'unavailable':
      return call.reason === null
        ? 'Screenshot unavailable'
        : reasons[call.reason];
    case 'writing':
      return 'Saving screenshot';
    case 'failed':
      return 'Screenshot save failed';
    case 'pending':
      return 'No screenshot reported';
  }
}

type LoadStatus = 'loading' | 'error' | 'ready';
function logStatus(page: CallPage | null, status: LoadStatus): string | null {
  if (status === 'loading') return 'Loading calls…';
  if (status === 'error')
    return page === null
      ? 'Call history unavailable.'
      : 'Refresh failed. Showing earlier results.';
  return page?.calls.length === 0 ? 'No calls recorded for this agent.' : null;
}

export function CallLog({
  chat,
  calls,
  day,
}: {
  readonly chat: string;
  readonly calls: MonitorClient['calls'];
  readonly day: number;
}): ReactElement {
  const heading = useRef<HTMLSpanElement>(null);
  const [request, setRequest] = useState<{ before?: string }>({});
  const [page, setPage] = useState<CallPage | null>(null);
  const [status, setStatus] = useState<LoadStatus>('loading');
  useEffect(() => {
    let current = true;
    void calls(chat, request.before).then(
      (value) => {
        if (!current) return;
        setPage(value);
        setStatus('ready');
      },
      (cause: unknown) => {
        if (!current) return;
        console.error(
          new Error('Could not read Monitor call history.', { cause }),
        );
        setStatus('error');
      },
    );
    return () => {
      current = false;
    };
  }, [chat, calls, request]);
  function load(before?: string): void {
    heading.current?.focus();
    if (before !== request.before) setPage(null);
    setStatus('loading');
    setRequest(before === undefined ? {} : { before });
  }
  const latest = request.before === undefined;
  const action = status === 'error' && latest ? 'Retry' : 'Refresh';
  const before = status === 'error' ? request.before : page?.before;
  return (
    <div className="call-page">
      <div className="call-controls">
        <span tabIndex={-1} ref={heading}>
          Newest calls first
        </span>
        <button
          type="button"
          disabled={status === 'loading'}
          onClick={() => {
            load();
          }}
        >
          {latest ? action : 'Latest'}
        </button>
        {status !== 'loading' && before !== null && before !== undefined ? (
          <button
            type="button"
            onClick={() => {
              load(before);
            }}
          >
            {status === 'error' ? 'Retry' : 'Older'}
          </button>
        ) : null}
      </div>
      <div role="status">{logStatus(page, status)}</div>
      {page !== null ? (
        <ol>
          {page.calls.map((call) => (
            <li key={call.id}>
              <strong dir="auto">
                {call.caption_title ?? describeActivity(call.operation)}
              </strong>
              {call.caption === null ? null : (
                <span dir="auto">{call.caption}</span>
              )}
              <span>
                <time dateTime={new Date(call.admittedAt).toISOString()}>
                  {clockTime(call.admittedAt, day)}
                </time>{' '}
                {call.caption_title === null
                  ? null
                  : '· ' + describeActivity(call.operation) + ' '}
                · {call.status}
              </span>
              <span dir="auto">{captureLabel(call, day)}</span>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}
