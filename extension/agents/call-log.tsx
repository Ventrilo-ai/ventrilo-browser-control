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
  cleared: 'Local files cleared before capture finished',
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

function logStatus(page: CallPage | 'error' | null): string | null {
  if (page === null) return 'Loading calls…';
  if (page === 'error') return 'Call history unavailable.';
  return page.calls.length === 0 ? 'No calls recorded for this agent.' : null;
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
  const [page, setPage] = useState<CallPage | 'error' | null>(null);
  useEffect(() => {
    let current = true;
    void calls(chat, request.before).then(
      (value) => {
        if (current) setPage(value);
      },
      (cause: unknown) => {
        if (!current) return;
        console.error(
          new Error('Could not read Monitor call history.', { cause }),
        );
        setPage('error');
      },
    );
    return () => {
      current = false;
    };
  }, [chat, calls, request]);
  function load(before?: string): void {
    heading.current?.focus();
    setPage(null);
    setRequest(before === undefined ? {} : { before });
  }
  const latest = request.before === undefined;
  const action = page === 'error' && latest ? 'Retry' : 'Refresh';
  const before = page === 'error' ? request.before : page?.before;
  return (
    <div className="call-page">
      <div className="call-controls">
        <span tabIndex={-1} ref={heading}>
          Newest calls first
        </span>
        <button
          type="button"
          disabled={page === null}
          onClick={() => {
            load();
          }}
        >
          {latest ? action : 'Latest'}
        </button>
        {before !== null && before !== undefined ? (
          <button
            type="button"
            onClick={() => {
              load(before);
            }}
          >
            {page === 'error' ? 'Retry' : 'Older'}
          </button>
        ) : null}
      </div>
      <div role="status">{logStatus(page)}</div>
      {page !== null && page !== 'error' ? (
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
