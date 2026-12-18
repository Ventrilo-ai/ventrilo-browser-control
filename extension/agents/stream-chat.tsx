// Read-only live multi-agent stream chat: a single chronological feed of
// browser steps across every agent in the task family, with smart bottom-pin
// auto-scroll and exact-moment click-to-seek.
import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import type { HistoryEntry } from '../../src/monitor/index.ts';
import { describeActivity } from '../agent-activity.ts';
import { CrownIcon } from './icons.tsx';
import { agentColorSlot, isMainAgent, type NumberedAgent } from './team.ts';

export interface StreamChatPanelProps {
  readonly agents: readonly NumberedAgent[];
  readonly frames: readonly HistoryEntry[];
  readonly viewing?: string | undefined;
  readonly activeEntryId?: string | undefined;
  readonly onSelectFrame: (chatId: string, entryId: string) => void;
}

const maxFeedItems = 120;
const bottomPinThresholdPx = 36;

export interface StreamChatItem {
  readonly id: string;
  readonly entryId: string;
  readonly chatId: string;
  readonly author: string;
  readonly colorSlot: number;
  readonly isMain: boolean;
  readonly message: string;
  readonly timestamp: number;
}

function formatStepMessage(entry: HistoryEntry): string {
  const caption = entry.caption?.trim() ?? '';
  if (caption !== '') return caption;
  const captionTitle = entry.caption_title?.trim() ?? '';
  if (captionTitle !== '') return captionTitle;
  const pageTitle = entry.title.trim();
  if (pageTitle !== '') return pageTitle;
  const operation = entry.operation.trim();
  return operation === '' ? '' : describeActivity(operation);
}

export function buildFeedItems(
  numbered: readonly NumberedAgent[],
  frames: readonly HistoryEntry[],
): readonly StreamChatItem[] {
  const byChatId = new Map<string, NumberedAgent>();
  for (const agent of numbered) {
    byChatId.set(agent.member.chat.id, agent);
  }

  const items: StreamChatItem[] = [];

  for (const entry of frames) {
    const agent = byChatId.get(entry.thread);
    if (agent === undefined) continue;
    const message = formatStepMessage(entry);
    if (message === '') continue;
    items.push({
      id: `step:${entry.id}`,
      entryId: entry.id,
      chatId: agent.member.chat.id,
      author: agent.shortLabel,
      colorSlot: agentColorSlot(agent.index),
      isMain: isMainAgent(agent.member),
      message,
      timestamp: entry.observedAt,
    });
  }

  items.sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    return a.id.localeCompare(b.id);
  });

  return items.length > maxFeedItems ? items.slice(-maxFeedItems) : items;
}

function isNearBottom(element: HTMLElement): boolean {
  return (
    element.scrollHeight - element.scrollTop - element.clientHeight <
    bottomPinThresholdPx
  );
}

function StreamChatRow({
  item,
  active,
  exactStep,
  onSelectFrame,
}: {
  readonly item: StreamChatItem;
  readonly active: boolean;
  readonly exactStep: boolean;
  readonly onSelectFrame: (chatId: string, entryId: string) => void;
}): ReactElement {
  return (
    <li>
      <button
        type="button"
        className="stream-chat-row"
        data-active={active ? '' : undefined}
        data-agent-color={String(item.colorSlot)}
        aria-current={exactStep ? 'step' : undefined}
        onClick={() => {
          onSelectFrame(item.chatId, item.entryId);
        }}
      >
        <span className="stream-chat-badge" aria-hidden="true">
          {item.isMain ? <CrownIcon /> : <span className="stream-chat-dot" />}
        </span>
        <span className="stream-chat-body">
          <span className="stream-chat-author">{item.author}</span>{' '}
          <span className="stream-chat-msg">{item.message}</span>
        </span>
      </button>
    </li>
  );
}

/**
 * Live chronological stream chat combining every agent's browser steps,
 * with smart bottom-pin auto-scroll and exact-moment click-to-seek.
 */
export function StreamChatPanel({
  agents,
  frames,
  viewing,
  activeEntryId,
  onSelectFrame,
}: StreamChatPanelProps): ReactElement {
  const headingId = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedToBottomRef = useRef(true);
  const [showJump, setShowJump] = useState(false);

  const items = useMemo(() => buildFeedItems(agents, frames), [agents, frames]);
  const runningCount = agents.filter(
    (agent) => agent.member.status === 'live',
  ).length;
  const totalCount = agents.length;

  const itemCount = items.length;
  const lastItem = items.at(-1);
  const lastItemKey =
    lastItem === undefined
      ? ''
      : `${lastItem.id}:${String(lastItem.timestamp)}:${lastItem.message}`;

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element === null || !pinnedToBottomRef.current) return;
    element.scrollTop = element.scrollHeight;
  }, [itemCount, lastItemKey]);

  function handleScroll(): void {
    const element = scrollRef.current;
    if (element === null) return;
    const pinned = isNearBottom(element);
    pinnedToBottomRef.current = pinned;
    setShowJump((current) => (current === !pinned ? current : !pinned));
  }

  function jumpToBottom(): void {
    const element = scrollRef.current;
    if (element !== null) {
      element.scrollTop = element.scrollHeight;
    }
    pinnedToBottomRef.current = true;
    setShowJump(false);
  }

  const idleLabel =
    totalCount === 1 ? '1 agent' : `${String(totalCount)} agents`;

  return (
    <section className="side-panel stream-chat" aria-labelledby={headingId}>
      <div className="stream-chat-head">
        <h2 id={headingId} className="stream-chat-title">
          Live Chat
        </h2>
        <span className="stream-chat-meta">
          {runningCount > 0 ? (
            <>
              <span className="stream-chat-live-dot" aria-hidden="true" />
              {String(runningCount)} of {String(totalCount)} live
            </>
          ) : (
            idleLabel
          )}
        </span>
      </div>
      <div className="stream-chat-stage">
        <div
          ref={scrollRef}
          className="stream-chat-feed"
          role="log"
          aria-live="polite"
          onScroll={handleScroll}
        >
          {items.length === 0 ? (
            <p className="stream-chat-empty">
              Agent updates will stream here as they browse…
            </p>
          ) : (
            <ul className="stream-chat-list" role="list">
              {items.map((item) => {
                const exactStep =
                  activeEntryId !== undefined && item.entryId === activeEntryId;
                const active =
                  activeEntryId === undefined
                    ? viewing !== undefined && item.chatId === viewing
                    : exactStep;
                return (
                  <StreamChatRow
                    key={item.id}
                    item={item}
                    active={active}
                    exactStep={exactStep}
                    onSelectFrame={onSelectFrame}
                  />
                );
              })}
            </ul>
          )}
        </div>
        {showJump ? (
          <button
            type="button"
            className="stream-chat-jump"
            onClick={jumpToBottom}
          >
            Jump to live
          </button>
        ) : null}
      </div>
    </section>
  );
}
