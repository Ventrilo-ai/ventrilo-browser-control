import type { ReactElement } from 'react';

import type { AgentFamily } from './team.ts';

export function BrandMark({
  family,
  className,
}: {
  readonly family: AgentFamily;
  readonly className?: string;
}): ReactElement {
  return (
    <span className={className} data-app-mark={family} aria-hidden="true" />
  );
}

export function AgentIcon({
  family,
}: {
  readonly family: AgentFamily | null;
}): ReactElement {
  if (family !== null)
    return <BrandMark family={family} className="agent-icon" />;
  return (
    <svg
      className="agent-icon"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <rect
        x="3"
        y="4"
        width="18"
        height="16"
        rx="3"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
      />
      <path d="M3 9h18v2H3z" />
    </svg>
  );
}
