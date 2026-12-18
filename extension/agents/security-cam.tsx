// Read-only multi-agent Security Cam wall: displays each agent's latest
// screenshot in a balanced responsive grid; clicking any tile opens that
// agent in Single view.
import type { CSSProperties, ReactElement } from 'react';
import type { HistoryEntry } from '../../src/monitor/index.ts';
import { CrownIcon } from './icons.tsx';
import { Screenshot } from './preview.tsx';
import {
  agentColorSlot,
  isMainAgent,
  type Member,
  type NumberedAgent,
} from './team.ts';

function SecurityCamTile({
  item,
  latest,
  onInspect,
}: {
  readonly item: NumberedAgent;
  readonly latest: HistoryEntry | null;
  readonly onInspect: () => void;
}): ReactElement {
  const { member, shortLabel } = item;
  const { chat, status, agent } = member;
  const colorSlot = String(agentColorSlot(item.index));
  return (
    <button type="button" className="cam-tile" onClick={onInspect}>
      <span className="cam-stage">
        <Screenshot
          entry={latest}
          alt={`${shortLabel}: ${chat.task}`}
          empty={status === 'live' ? 'Starting…' : 'No capture yet'}
          agent={agent}
        />
        <span className="cam-hud-top">
          <span className="cam-id" data-agent-color={colorSlot}>
            {isMainAgent(member) ? <CrownIcon /> : null}
            <span
              className="cam-live-dot"
              data-status={status}
              aria-hidden="true"
            />
            {shortLabel}
          </span>
        </span>
      </span>
      <span className="cam-caption">{chat.task}</span>
    </button>
  );
}

export interface CamGridDimensions {
  readonly cols: number;
  readonly rows: number;
}

interface CamWallStyle extends CSSProperties {
  readonly '--cam-cols': number;
  readonly '--cam-rows': number;
}

export function camGridDimensions(count: number): CamGridDimensions {
  if (count <= 2) return { cols: 2, rows: 1 };
  if (count <= 4) return { cols: 2, rows: 2 };
  if (count <= 6) return { cols: 3, rows: 2 };
  if (count <= 9) return { cols: 3, rows: 3 };
  if (count <= 12) return { cols: 4, rows: 3 };
  if (count <= 16) return { cols: 4, rows: 4 };
  const cols = Math.ceil(Math.sqrt(count));
  return { cols, rows: Math.ceil(count / cols) };
}

export function SecurityCamGrid({
  agents,
  latestOf,
  onInspect,
}: {
  readonly agents: readonly NumberedAgent[];
  readonly latestOf: (agent: Member) => HistoryEntry | null;
  readonly onInspect: (chatId: string) => void;
}): ReactElement {
  const { cols, rows } = camGridDimensions(agents.length);
  const wallStyle: CamWallStyle = {
    '--cam-cols': cols,
    '--cam-rows': rows,
  };
  return (
    <div
      className="cam-wall"
      data-cols={String(cols)}
      data-rows={String(rows)}
      style={wallStyle}
      role="list"
      aria-label="Live agent security cams"
    >
      {agents.map((item) => (
        <div key={item.member.chat.id} role="listitem" className="cam-cell">
          <SecurityCamTile
            item={item}
            latest={latestOf(item.member)}
            onInspect={() => {
              onInspect(item.member.chat.id);
            }}
          />
        </div>
      ))}
    </div>
  );
}
