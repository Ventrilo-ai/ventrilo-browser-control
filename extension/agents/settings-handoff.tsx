import type { ReactElement } from 'react';
import { OpenIcon } from './icons.tsx';

/** One-click external link to a hosted Monitor Settings section (`openLink`). */
export function HostedActionLink({
  href,
  label,
}: {
  readonly href: string | undefined;
  readonly label: string;
}): ReactElement | null {
  if (href === undefined) return null;
  return (
    <a className="settings-action" href={href} target="_blank" rel="noreferrer">
      {label}
      <OpenIcon />
    </a>
  );
}

/** Shared setting row handing off a security-boundary control to hosted Monitor. */
export function HostedSettingHandoff({
  title,
  description,
  href,
  label,
}: {
  readonly title: string;
  readonly description: string;
  readonly href: string | undefined;
  readonly label: string;
}): ReactElement {
  return (
    <div className="setting-row">
      <div>
        <strong>{title}</strong>
        <p>{description}</p>
      </div>
      <HostedActionLink href={href} label={label} />
    </div>
  );
}
