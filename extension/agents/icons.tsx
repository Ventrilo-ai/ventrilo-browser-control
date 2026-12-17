// Monitor UI line icons, drawn on a 24px grid and sized by `.ui-icon`.
import type { ReactElement, ReactNode } from 'react';

function Icon({ children }: { readonly children: ReactNode }): ReactElement {
  return (
    <svg className="ui-icon" viewBox="0 0 24 24" aria-hidden="true">
      {children}
    </svg>
  );
}

export function MoreIcon(): ReactElement {
  return (
    <Icon>
      <circle className="ui-icon-solid" cx="5.5" cy="12" r="1.7" />
      <circle className="ui-icon-solid" cx="12" cy="12" r="1.7" />
      <circle className="ui-icon-solid" cx="18.5" cy="12" r="1.7" />
    </Icon>
  );
}

export function PinIcon(): ReactElement {
  return (
    <Icon>
      <path d="M8.5 3.5h7M10 3.5v5l-3 3.5v2h10v-2l-3-3.5v-5M12 14v6.5" />
    </Icon>
  );
}

export function UnpinIcon(): ReactElement {
  return (
    <Icon>
      <path d="M8.5 3.5h7M14 3.5v5l3 3.5v2h-3.5M10 6.5v2L7 12v2h7M12 14v6.5M3.5 3.5l17 17" />
    </Icon>
  );
}

export function LinkIcon(): ReactElement {
  return (
    <Icon>
      <path d="M10 13.5a4 4 0 0 0 6 .4l2.6-2.6a4 4 0 0 0-5.7-5.7L11.5 7" />
      <path d="M14 10.5a4 4 0 0 0-6-.4l-2.6 2.6a4 4 0 0 0 5.7 5.7l1.4-1.4" />
    </Icon>
  );
}

export function OpenIcon(): ReactElement {
  return (
    <Icon>
      <path d="M14 4h6v6M20 4l-8.5 8.5M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />
    </Icon>
  );
}

export function ArchiveIcon(): ReactElement {
  return (
    <Icon>
      <rect x="3.5" y="4.5" width="17" height="4" rx="1" />
      <path d="M5 8.5V18a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5M10 12.5h4" />
    </Icon>
  );
}

export function TrashIcon(): ReactElement {
  return (
    <Icon>
      <path d="M4 7h16M9.5 7V4.5h5V7M6 7l1 12a2 2 0 0 0 2 1.8h6a2 2 0 0 0 2-1.8L18 7M10 11v5.5M14 11v5.5" />
    </Icon>
  );
}

/** A picture frame; crossed out when the picture could not load. */
export function ImageIcon({
  unavailable = false,
}: {
  readonly unavailable?: boolean;
}): ReactElement {
  return (
    <Icon>
      <rect x="3.5" y="5" width="17" height="14" rx="2.5" />
      <path d="M3.5 16l4.5-4.5 3.5 3.5 2.5-2.5 6.5 6" />
      <circle cx="15.5" cy="9.5" r="1.5" />
      {unavailable ? <path d="M3 3l18 18" /> : null}
    </Icon>
  );
}

export function ChevronIcon(): ReactElement {
  return (
    <Icon>
      <path d="M9.5 6l6 6-6 6" />
    </Icon>
  );
}

/** An arrow pointing left: returns to where the person came from. */
export function BackIcon(): ReactElement {
  return (
    <Icon>
      <path d="M19 12H5M11 6l-6 6 6 6" />
    </Icon>
  );
}

export function ChevronDownIcon(): ReactElement {
  return (
    <Icon>
      <path d="M6 9.5l6 6 6-6" />
    </Icon>
  );
}

export function CheckIcon(): ReactElement {
  return (
    <Icon>
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </Icon>
  );
}

export function CopyIcon(): ReactElement {
  return (
    <Icon>
      <rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2.5" />
      <path d="M15.5 5.2A2.5 2.5 0 0 0 13.5 4h-7A2.5 2.5 0 0 0 4 6.5v7a2.5 2.5 0 0 0 1.2 2" />
    </Icon>
  );
}

export function GridIcon(): ReactElement {
  return (
    <Icon>
      <rect x="4" y="4" width="6.5" height="6.5" rx="1.5" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" />
      <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" />
    </Icon>
  );
}

export function ListIcon(): ReactElement {
  return (
    <Icon>
      <circle className="ui-icon-solid" cx="4.5" cy="6" r="1.3" />
      <circle className="ui-icon-solid" cx="4.5" cy="12" r="1.3" />
      <circle className="ui-icon-solid" cx="4.5" cy="18" r="1.3" />
      <path d="M9 6h11M9 12h11M9 18h11" />
    </Icon>
  );
}

/** Four corners pointing outward: opens a task full size. */
export function ExpandIcon(): ReactElement {
  return (
    <Icon>
      <path d="M14.5 4H20v5.5M20 4l-6 6M9.5 20H4v-5.5M4 20l6-6" />
    </Icon>
  );
}

/** Up and down arrows: changes a list's order. */
export function SortIcon(): ReactElement {
  return (
    <Icon>
      <path d="M7.5 19V5M4 8.5L7.5 5 11 8.5M16.5 5v14M13 15.5l3.5 3.5 3.5-3.5" />
    </Icon>
  );
}

export function RefreshIcon(): ReactElement {
  return (
    <Icon>
      <path d="M20 12a8 8 0 1 1-2.34-5.66M17.66 2v4.34h-4.34" />
    </Icon>
  );
}

export function PlayIcon(): ReactElement {
  return (
    <Icon>
      <path className="ui-icon-solid" d="M8 5.5v13l10.5-6.5z" />
    </Icon>
  );
}

export function PauseIcon(): ReactElement {
  return (
    <Icon>
      <rect
        className="ui-icon-solid"
        x="6.5"
        y="5"
        width="3.5"
        height="14"
        rx="1"
      />
      <rect
        className="ui-icon-solid"
        x="14"
        y="5"
        width="3.5"
        height="14"
        rx="1"
      />
    </Icon>
  );
}

/** A filled square: stops a running task. */
export function StopIcon(): ReactElement {
  return (
    <Icon>
      <rect
        className="ui-icon-solid"
        x="6"
        y="6"
        width="12"
        height="12"
        rx="2"
      />
    </Icon>
  );
}

/** Corners pointing outward: fills the window with the player. */
export function MaximizeIcon(): ReactElement {
  return (
    <Icon>
      <path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5" />
    </Icon>
  );
}

/** Corners pointing inward: returns the player to the page. */
export function RestoreIcon(): ReactElement {
  return (
    <Icon>
      <path d="M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5" />
    </Icon>
  );
}

/** Skip to the end: returns a live task to its newest step. */
export function JumpToCurrentIcon(): ReactElement {
  return (
    <Icon>
      <path className="ui-icon-solid" d="M5.5 6v12l9-6z" />
      <path d="M18.5 5.5v13" />
    </Icon>
  );
}

/** A crown: the main agent of a task. */
export function CrownIcon(): ReactElement {
  return (
    <Icon>
      <path d="M3 7l4.5 4L12 4l4.5 7L21 7l-2.3 9.5H5.3zM5.5 20.5h13" />
    </Icon>
  );
}

/** An arrow branching off a line: an agent the main agent started. */
export function SubAgentIcon(): ReactElement {
  return (
    <Icon>
      <path d="M5 4.5v6.5a3.5 3.5 0 0 0 3.5 3.5H19M15 10.5l4 4-4 4" />
    </Icon>
  );
}

/** A dot sending out waves: the agents at work on a task. */
export function SignalIcon(): ReactElement {
  return (
    <Icon>
      <circle cx="12" cy="12" r="1.8" />
      <path d="M8.2 8.2a5.4 5.4 0 0 0 0 7.6M15.8 8.2a5.4 5.4 0 0 1 0 7.6M5.3 5.3a9.5 9.5 0 0 0 0 13.4M18.7 5.3a9.5 9.5 0 0 1 0 13.4" />
    </Icon>
  );
}

export function PencilIcon(): ReactElement {
  return (
    <svg className="ui-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path
        strokeWidth="1.3"
        d="M8 13.3333H14M2.00002 13.3333H3.11638C3.4425 13.3333 3.60556 13.3333 3.75901 13.2965C3.89506 13.2638 4.02512 13.21 4.14441 13.1368C4.27897 13.0544 4.39427 12.9391 4.62487 12.7085L13 4.33333C13.5523 3.78104 13.5523 2.88561 13 2.33333C12.4478 1.78104 11.5523 1.78104 11 2.33333L2.62486 10.7085C2.39425 10.9391 2.27895 11.0544 2.1965 11.1889C2.12339 11.3082 2.06952 11.4383 2.03686 11.5744C2.00002 11.7278 2.00002 11.8909 2.00002 12.217V13.3333Z"
      />
    </svg>
  );
}

/** A video camera: opens the Timelapse Studio for this task. */
export function ShareTimelapseIcon(): ReactElement {
  return (
    <Icon>
      <polygon points="22 7 15.5 12 22 17 22 7" />
      <rect x="2" y="5.5" width="13.5" height="13" rx="2" />
    </Icon>
  );
}

export function DownloadIcon(): ReactElement {
  return (
    <Icon>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </Icon>
  );
}

/** A microphone: starts or stops live voice dictation to steer agents. */
export function MicIcon(): ReactElement {
  return (
    <Icon>
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7" />
    </Icon>
  );
}

/** Four camera tiles: switches to the multi-agent Security Cam grid. */
export function GridCamIcon(): ReactElement {
  return (
    <Icon>
      <rect x="3" y="3" width="7.5" height="7.5" rx="1.5" />
      <rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5" />
      <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5" />
      <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5" />
    </Icon>
  );
}

/** A circle with a checkmark: confirms an agent received steering guidance. */
export function CheckCircleIcon(): ReactElement {
  return (
    <Icon>
      <circle cx="12" cy="12" r="9" />
      <path d="M8.5 12.2l2.3 2.3 4.8-5" />
    </Icon>
  );
}

export function EyeIcon(): ReactElement {
  return (
    <Icon>
      <path d="M1.5 12s4-7.5 10.5-7.5S22.5 12 22.5 12s-4 7.5-10.5 7.5S1.5 12 1.5 12z" />
      <circle cx="12" cy="12" r="3" />
    </Icon>
  );
}

export function EyeOffIcon(): ReactElement {
  return (
    <Icon>
      <path d="M17.9 17.9A10.1 10.1 0 0 1 12 19.5C5.5 19.5 1.5 12 1.5 12a18 18 0 0 1 5-5.6" />
      <path d="M9.9 4.7A9.8 9.8 0 0 1 12 4.5C18.5 4.5 22.5 12 22.5 12a18.2 18.2 0 0 1-2.2 3.2" />
      <line x1="2" y1="2" x2="22" y2="22" />
    </Icon>
  );
}
