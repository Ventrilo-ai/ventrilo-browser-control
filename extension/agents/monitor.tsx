// Hosted monitor entry: account browser tasks and their screenshot history.
// The shared selection reader accepts fragment routes and existing ?chat= links.
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from 'react';
import { flushSync } from 'react-dom';
import {
  appSetupGuidesPath,
  browserConnectPath,
  chatKeySchema,
} from '../../src/monitor/index.ts';
import { resetImages, ScreenshotBrowsers } from './images.ts';
import {
  canProbeLocalExtension,
  identifyLocalMonitor,
  probeLocalBrowser,
  sendBrowserMessage,
  type LocalBrowserProbeResult,
  type LocalMonitorIdentity,
} from '../../src/sign-in/browser-identity.ts';
import type { BrowserEditorRequest } from './browser-settings.tsx';
import {
  requestedBrowserSettings,
  requestedChat as readRequestedChat,
  withChat,
  settingsSection,
  withSettings,
  type SettingsSection,
} from './navigation.ts';
import {
  FilterBar,
  noFilters,
  readView,
  saveView,
  type HomeView,
} from './home-controls.tsx';
import {
  beginConnectedAppsRead,
  connectedAppsReadFailed,
  buildSetupChecklist,
  FirstTask,
  currentLocalConnection,
  resolveLocalProbe,
  SetupBanner,
  SetupChecklist,
  shouldReadConnectedApps,
  type ConnectedAppsState,
  type LocalBrowserProbe,
} from './first-task.tsx';
import { BackIcon, ChevronIcon, RefreshIcon } from './icons.tsx';
import { InlineMonitor } from './inline-monitor.tsx';
import { TaskList, TaskRows } from './list-view.tsx';
import type { EntryProps } from './member.tsx';
import { Settings } from './settings.tsx';
import {
  browserAvailability,
  connectionPill,
  type ConnectionPill,
  type MonitorState,
  type MonitorStore,
} from './state.ts';
import type { MonitorSurface } from './surface.ts';
import {
  agentOptions,
  buildTeam,
  homeEntries,
  taskAgents,
  type HomeEntries,
  type HomeFilters,
  type ListSort,
  type Team,
} from './team.ts';
import { Gallery, TaskGrid } from './team-view.tsx';
import { WatchView } from './watch.tsx';

function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 30_000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  return now;
}

function cardScreen(chat: string | null): HTMLElement | null {
  return chat === null
    ? null
    : document.querySelector<HTMLElement>(
        `.member-screen[data-chat="${chat}"]`,
      );
}
function watchScreen(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.watch-screen');
}

/**
 * Morphs one teammate's screen between the grid and the watch view. `to` finds
 * the destination screen after the update, with or without the animation.
 */
function morph(
  update: () => void,
  from: HTMLElement | null,
  to: () => HTMLElement | null,
): ViewTransition | undefined {
  if (
    typeof document.startViewTransition !== 'function' ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    flushSync(update);
    to();
    return undefined;
  }
  const name = 'member-screen';
  const named: { target: HTMLElement | null } = { target: null };
  if (from !== null) from.style.viewTransitionName = name;
  const transition = document.startViewTransition(() => {
    from?.style.removeProperty('view-transition-name');
    flushSync(update);
    named.target = to();
    if (named.target !== null) named.target.style.viewTransitionName = name;
  });
  const cleanup = (): void => {
    from?.style.removeProperty('view-transition-name');
    named.target?.style.removeProperty('view-transition-name');
  };
  void transition.ready.catch((cause: unknown) => {
    console.warn('The monitor animation was skipped.', cause);
  });
  void transition.finished.then(cleanup, (cause: unknown) => {
    cleanup();
    console.error(new Error('The monitor view could not change.', { cause }));
  });
  return transition;
}

function requestedChat(): string | null {
  const value = readRequestedChat();
  return value !== null && chatKeySchema.safeParse(value).success
    ? value
    : null;
}
/** Escape in a text field edits it; on a slider or checkbox it leaves the task. */
function typing(target: EventTarget | null): boolean {
  if (target instanceof HTMLTextAreaElement) return true;
  return (
    target instanceof HTMLInputElement &&
    !['range', 'checkbox', 'radio', 'button'].includes(target.type)
  );
}

/** The Ventrilo wordmark, matching `VentriloTextLogo` in the main app. */
function Wordmark(): ReactElement {
  return (
    <svg
      className="brand"
      viewBox="0 0 130 24"
      // A narrowed box crops to the mark at the start.
      preserveAspectRatio="xMinYMid slice"
      role="img"
      aria-label="Ventrilo"
    >
      <path d="M0.0170898 0.00976562V10.8983L6.54699 17.4527V6.56418L0.0170898 0.00976562ZM13.0769 10.8983L6.54699 17.4527L13.0769 24.0072L19.6068 17.4527V6.56418L13.0769 0.00976562V10.8983Z" />
      <path d="M32.2979 20.6915L26.1392 3.3457H28.9459L33.3119 15.6572C33.6239 16.5093 33.8924 17.3138 34.1173 18.07C34.3422 18.8261 34.5333 19.5614 34.6893 20.2739C34.7062 20.3437 34.7192 20.4135 34.7283 20.4827C34.7367 20.5525 34.7497 20.6223 34.7673 20.6915H32.2986H32.2979ZM33.8053 20.6915L33.8833 20.2739C34.0393 19.5262 34.2343 18.77 34.4683 18.0047C34.7023 17.2394 34.9577 16.4571 35.2346 15.6572L39.626 3.3457H42.3547L36.196 20.6915H33.8053Z" />
      <path d="M47.6556 21.1085C46.1652 21.1085 44.9308 20.8038 43.9526 20.1958C42.9737 19.587 42.2502 18.761 41.7829 17.7178C41.3149 16.6745 41.0815 15.4832 41.0815 14.1444C41.0815 12.8056 41.324 11.6664 41.8089 10.6232C42.2938 9.5799 43.0302 8.75391 44.0176 8.14519C45.0049 7.53646 46.2172 7.23242 47.6556 7.23242C48.9894 7.23242 50.1282 7.52406 51.0727 8.10604C52.0165 8.68867 52.7269 9.48464 53.2034 10.4927C53.6798 11.5013 53.9177 12.6405 53.9177 13.9095C53.9177 14.3447 53.9002 14.6748 53.8657 14.9005H43.1336V12.9961H52.515L51.3977 14.1698C51.5186 12.4656 51.2631 11.2051 50.6313 10.3876C49.9989 9.57011 49.0154 9.16169 47.6816 9.16169C46.3478 9.16169 45.3338 9.5401 44.6409 10.2963C43.948 11.0525 43.6016 12.3436 43.6016 14.1698C43.6016 15.996 43.9656 17.2872 44.6929 18.0434C45.4203 18.7995 46.4343 19.1779 47.7336 19.1779C48.8419 19.1779 49.6953 18.9607 50.2933 18.5262C50.8913 18.0916 51.2937 17.5005 51.5017 16.7522H53.8924C53.7364 17.8998 53.1689 18.9131 52.19 19.7912C51.2111 20.6694 49.6992 21.1085 47.6556 21.1085Z" />
      <path d="M55.4146 20.6916V7.64933H58.0132V20.6916H55.4146ZM57.2599 15.1876C57.2599 12.9445 57.6843 11.0577 58.5332 9.52771C59.3821 7.99773 60.7764 7.23242 62.7173 7.23242C64.3975 7.23242 65.6059 7.67608 66.3424 8.56275C67.0788 9.44941 67.4467 10.7797 67.4467 12.5537V20.6923H64.848V12.7886C64.848 11.5196 64.5964 10.6369 64.0946 10.141C63.5922 9.64514 62.8817 9.39787 61.9639 9.39787C60.647 9.39787 59.6597 9.85849 59.0013 10.7804C58.3428 11.7023 58.0139 13.1716 58.0139 15.1889H57.2605L57.2599 15.1876Z" />
      <path d="M74.3303 20.6905C73.2909 20.6905 72.4895 20.5561 71.9266 20.286C71.3637 20.0165 70.9691 19.6081 70.7442 19.0601C70.5187 18.512 70.4062 17.778 70.4062 16.8561V9.6571H67.9375V8.30068L70.6402 7.36182L71.7056 4.70117H73.0049V7.6489H77.163V9.6571H73.0049V18.604H76.903V20.6905H74.3303Z" />
      <path d="M78.0845 20.6905V7.64823H80.6572V11.2477L80.6832 11.6914V20.6905H78.0845ZM79.8518 15.7085C79.8518 14.2653 80.0208 12.9265 80.3588 11.6914C80.6968 10.457 81.2636 9.43983 82.0612 8.63929C82.8581 7.8394 83.9234 7.43945 85.2572 7.43945H85.6472V9.96961H84.9979C83.3521 9.96961 82.2211 10.4439 81.6068 11.3913C80.9919 12.3393 80.6845 13.7779 80.6845 15.7085H79.8531H79.8518Z" />
      <path d="M86.2837 5.69318V3.3457H89.5577V5.69318H86.2837ZM86.6217 20.6915V7.6492H89.2204V20.6915H86.6217Z" />
      <path d="M91.3398 20.6908V2.43164H93.9385V20.6908H91.3398Z" />
      <path d="M102.173 21.1085C100.718 21.1085 99.4875 20.8038 98.4833 20.1958C97.4784 19.587 96.725 18.7571 96.2226 17.7047C95.7201 16.653 95.4692 15.4662 95.4692 14.1444C95.4692 12.8225 95.7201 11.6664 96.2226 10.6232C96.725 9.5799 97.4784 8.75391 98.4833 8.14519C99.4875 7.53646 100.718 7.23242 102.173 7.23242C103.629 7.23242 104.858 7.53711 105.863 8.14519C106.868 8.75391 107.622 9.58447 108.124 10.6362C108.627 11.6886 108.877 12.8578 108.877 14.1444C108.877 15.431 108.626 16.6269 108.124 17.6786C107.622 18.731 106.868 19.5655 105.863 20.1827C104.858 20.7999 103.629 21.1085 102.173 21.1085ZM98.0939 14.1705C98.0939 15.8923 98.4189 17.1312 99.0683 17.8874C99.7183 18.6436 100.753 19.022 102.174 19.022C103.595 19.022 104.63 18.6436 105.28 17.8874C105.93 17.1312 106.254 15.8923 106.254 14.1705C106.254 12.4487 105.929 11.2097 105.28 10.4535C104.63 9.69734 103.595 9.31893 102.174 9.31893C100.753 9.31893 99.7183 9.69734 99.0683 10.4535C98.4189 11.2097 98.0939 12.4487 98.0939 14.1705Z" />
      <path d="M109.411 20.6916V18.1875H112.503V20.6916H109.411Z" />
      <path d="M117.991 21.0303C116.657 21.0303 115.604 20.691 114.834 20.0131C114.063 19.3352 113.677 18.3957 113.677 17.1959C113.677 16.4828 113.807 15.8616 114.067 15.3312C114.327 14.8008 114.747 14.3617 115.328 14.0139C115.908 13.6662 116.674 13.4137 117.627 13.2578L120.875 12.7097C121.516 12.6053 121.98 12.4403 122.266 12.2139C122.552 11.9881 122.695 11.6488 122.695 11.1967C122.695 10.5534 122.482 10.0621 122.058 9.72284C121.634 9.38357 120.893 9.21394 119.837 9.21394C118.78 9.21394 117.987 9.42272 117.459 9.83963C116.93 10.2572 116.631 10.8829 116.563 11.718H113.964C113.981 10.7968 114.211 9.99622 114.652 9.31833C115.094 8.63979 115.747 8.11849 116.614 7.75313C117.48 7.38776 118.52 7.20508 119.733 7.20508C121.482 7.20508 122.812 7.57044 123.722 8.30052C124.631 9.0306 125.086 10.0138 125.086 11.2482V17.7172C125.086 18.6737 125.129 19.6647 125.216 20.691H122.851C122.747 19.6654 122.695 18.6828 122.695 17.7433C122.4 18.6821 121.864 19.4651 121.084 20.0908C120.304 20.7165 119.274 21.0296 117.991 21.0296V21.0303ZM118.537 19.0214C119.42 19.0214 120.174 18.8172 120.797 18.4088C121.421 18.0003 121.893 17.4438 122.214 16.7392C122.534 16.0352 122.695 15.2392 122.695 14.3526V13.5703C122.383 13.7967 122.045 13.9748 121.681 14.1053C121.318 14.2358 120.884 14.3623 120.382 14.4837L118.589 14.9013C117.774 15.0931 117.185 15.358 116.821 15.6966C116.457 16.0359 116.275 16.501 116.275 17.0922C116.275 17.6833 116.479 18.1746 116.886 18.5138C117.293 18.8531 117.843 19.0227 118.537 19.0227V19.0214Z" />
      <path d="M126.726 5.69318V3.3457H130V5.69318H126.726ZM127.063 20.6915V7.6492H129.662V20.6915H127.063Z" />
    </svg>
  );
}

/**
 * The header's account status, or this browser's Reconnect/Connect action when
 * the local probe offers one. With other browsers online the status stays
 * beside the action so the account's online count remains visible.
 */
export function ConnectionControl({
  pill,
  localProbe,
  reconnecting,
  connectHref,
  onReconnect,
}: {
  readonly pill: ConnectionPill;
  readonly localProbe: LocalBrowserProbe;
  readonly reconnecting: boolean;
  readonly connectHref: string | undefined;
  readonly onReconnect: () => void;
}): ReactElement {
  const status = (
    <span
      className="connection"
      data-tone={pill.tone}
      role="status"
      aria-description={pill.detail}
    >
      <span className="connection-dot" aria-hidden="true" />
      <span className="connection-text">{pill.text}</span>
    </span>
  );
  // With other browsers online the status stays visible beside the action.
  const statusShown = pill.tone === 'on';
  let action: ReactElement | null = null;
  if (connectHref !== undefined && localProbe === 'reconnect')
    action = (
      <button
        type="button"
        className="connection"
        disabled={reconnecting}
        onClick={onReconnect}
      >
        <span className="connection-text">
          {reconnecting ? 'Reconnecting…' : 'Reconnect this browser'}
        </span>
      </button>
    );
  if (connectHref !== undefined && localProbe === 'connect')
    action = (
      <a
        className="connection"
        href={connectHref}
        aria-description={statusShown ? undefined : pill.detail}
      >
        <span className="connection-text">Connect this browser</span>
      </a>
    );
  if (action === null) return status;
  if (!statusShown) return action;
  return (
    <>
      {status}
      {action}
    </>
  );
}

function TopBar({
  state,
  store,
  onHome,
  onSettings,
  settingsTrigger,
  onChat,
  settingsOpen,
  localProbe,
  reconnecting,
  connectHref,
  onReconnect,
}: {
  readonly state: MonitorState;
  readonly store: MonitorStore;
  readonly settingsTrigger: React.RefObject<HTMLButtonElement | null>;
  readonly onHome: () => void;
  readonly onSettings: () => void;
  readonly onChat: (() => void) | undefined;
  /** On the Settings page the gear becomes the way back to Home. */
  readonly settingsOpen: boolean;
  readonly localProbe: LocalBrowserProbe;
  readonly reconnecting: boolean;
  readonly connectHref: string | undefined;
  readonly onReconnect: () => void;
}): ReactElement {
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <button
          type="button"
          className="brand-home"
          aria-label="Ventrilo.ai home"
          onClick={onHome}
        >
          <Wordmark />
        </button>
        <div className="topbar-end">
          {onChat === undefined ? null : (
            <button type="button" className="topbar-back" onClick={onChat}>
              <BackIcon />
              <span className="topbar-label">Back to chat</span>
            </button>
          )}
          <ConnectionControl
            pill={connectionPill(state)}
            localProbe={localProbe}
            reconnecting={reconnecting}
            connectHref={connectHref}
            onReconnect={onReconnect}
          />
          {state.connection === 'lost' ? (
            <button
              type="button"
              className="connection-retry"
              onClick={store.reconnect}
            >
              <RefreshIcon />
              <span className="topbar-label">Reconnect</span>
            </button>
          ) : null}
          <button
            type="button"
            className="icon settings-button"
            ref={settingsTrigger}
            aria-label={settingsOpen ? 'Monitor home' : 'Settings'}
            onClick={onSettings}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              {settingsOpen ? (
                <path d="m3 10 9-7.5 9 7.5M5 8.5V21h5v-7h4v7h5V8.5" />
              ) : (
                <>
                  <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
                  <circle cx="12" cy="12" r="3" />
                </>
              )}
            </svg>
          </button>
        </div>
      </div>
    </header>
  );
}

function MonitorEndPage({
  reason,
}: {
  readonly reason: NonNullable<MonitorState['ended']>;
}): ReactElement {
  const heading = useRef<HTMLHeadingElement>(null);
  // The previous view is gone; announce the outcome.
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <Wordmark />
        </div>
      </header>
      <main className="done-page">
        <h1 ref={heading} tabIndex={-1}>
          {
            {
              deleted: 'Ventrilo history and files deleted',
              expired: 'This monitor session ended',
            }[reason]
          }
        </h1>
        {reason === 'deleted' ? (
          <>
            <p>
              Ventrilo deleted your task history and disconnected from your
              browsers. Connected browsers were asked to clear their saved
              screenshots and files. Offline browsers clear them when you
              reconnect.
            </p>
            <p className="muted">
              Your Ventrilo account, chats in AI apps, files saved to Downloads
              and other accounts’ files are kept.
            </p>
            <p>
              To reconnect, click the Ventrilo icon in Chrome’s toolbar and
              follow the prompts. You can close this page.
            </p>
          </>
        ) : null}
        {reason === 'expired' ? (
          <p>Reload this page to connect to your current Ventrilo account.</p>
        ) : null}
      </main>
    </>
  );
}

/** Quiet stand-ins while the first snapshot loads. */
function Placeholders({ view }: { readonly view: HomeView }): ReactElement {
  return (
    <>
      <p className="visually-hidden" role="status">
        Loading your tasks…
      </p>
      <div className="home-placeholders" data-view={view} aria-hidden="true">
        {[0, 1, 2].map((index) => (
          <div key={index} className="home-placeholder">
            <span className="home-placeholder-media" />
            <span className="home-placeholder-line" />
          </div>
        ))}
      </div>
    </>
  );
}

/** Archived tasks, collapsed until asked for, in the current view's layout. */
function Archived({
  expanded,
  onToggle,
  children,
}: {
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly children: ReactElement;
}): ReactElement {
  const id = useId();
  return (
    <section className="archived" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>
        <button
          type="button"
          className="archived-toggle"
          aria-expanded={expanded}
          aria-controls={`${id}-tasks`}
          onClick={onToggle}
        >
          <ChevronIcon />
          Archived
        </button>
      </h2>
      <div id={`${id}-tasks`} className="archived-tasks" hidden={!expanded}>
        {expanded ? children : null}
      </div>
    </section>
  );
}

function Home({
  team,
  entries: { shown, archived },
  agents,
  state,
  store,
  now,
  onWatch,
  filters,
  onFilters,
  view,
  onView,
  sort,
  onSort,
  archivedExpanded,
  onToggleArchived,
  onOpenAccess,
  email,
  thisBrowser,
  localProbe,
  reconnecting,
  onReconnect,
  connectedApps,
  checklistExpanded,
  onToggleChecklist,
  installUrl,
  setupUrl,
  appsSetupUrl,
  connectHref,
  externalSetup,
}: EntryProps & {
  readonly team: Team;
  readonly entries: HomeEntries;
  readonly onOpenAccess: () => void;
  readonly email: string | undefined;
  readonly thisBrowser: string | undefined;
  readonly localProbe: LocalBrowserProbe;
  readonly reconnecting: boolean;
  readonly onReconnect: () => void;
  readonly connectedApps: ConnectedAppsState;
  readonly checklistExpanded: boolean;
  readonly onToggleChecklist: () => void;
  readonly installUrl: string | undefined;
  readonly setupUrl: string | undefined;
  readonly appsSetupUrl: string | undefined;
  readonly connectHref: string | undefined;
  readonly externalSetup: boolean;
  readonly agents: readonly string[];
  readonly filters: HomeFilters;
  readonly onFilters: (next: HomeFilters) => void;
  readonly view: HomeView;
  readonly onView: (next: HomeView) => void;
  readonly sort: ListSort;
  readonly onSort: (next: ListSort) => void;
  readonly archivedExpanded: boolean;
  readonly onToggleArchived: () => void;
}): ReactElement {
  const entry = { state, store, now, onWatch };
  const title = useRef<HTMLHeadingElement>(null);
  // Setup cards shown on this visit turn into the first task once all are done.
  const [sawSetup, setSawSetup] = useState(false);
  const focusHome = (): void => {
    title.current?.focus();
  };
  const noMatches =
    (filters.status !== 'all' || filters.agent !== null) &&
    shown.length + archived.length === 0;
  const availability = browserAvailability(state);
  const checklist =
    availability.kind === 'unknown' || state.snapshot === undefined
      ? null
      : buildSetupChecklist({
          availability,
          browsers: state.snapshot.browsers,
          thisBrowser,
          localProbe,
          connectedApps,
          email,
          installUrl,
          setupUrl,
          appsSetupUrl,
          connectHref,
          externalSetup,
        });
  const pendingView =
    state.connection === 'lost' ? (
      <p className="home-note">
        Your tasks will show here once Ventrilo reconnects.
      </p>
    ) : (
      <Placeholders view={view} />
    );
  let body: ReactElement;
  if (state.snapshot === undefined) body = pendingView;
  else if (team.members.size === 0 && state.older === null) {
    if (
      checklist === null ||
      (availability.kind === 'online' && connectedApps.kind === 'loading')
    )
      body = pendingView;
    else if (checklist.ready)
      body = (
        <FirstTask
          finishedSetup={sawSetup && checklist.rows[2].status === 'ready'}
          onOpenAccess={onOpenAccess}
          onFocusLost={focusHome}
        />
      );
    else {
      if (!sawSetup) setSawSetup(true);
      body = (
        <SetupChecklist
          model={checklist}
          reconnecting={reconnecting}
          onOpenAccess={onOpenAccess}
          onReconnect={onReconnect}
          onFocusLost={focusHome}
        />
      );
    }
  } else
    body = (
      <>
        {checklist !== null && checklist.banner !== null ? (
          <SetupBanner
            model={checklist}
            expanded={checklistExpanded}
            reconnecting={reconnecting}
            onOpenAccess={onOpenAccess}
            onReconnect={onReconnect}
            onToggleChecklist={onToggleChecklist}
            onFocusLost={focusHome}
          />
        ) : null}
        <FilterBar
          filters={filters}
          onFilters={onFilters}
          agents={agents}
          view={view}
          onView={onView}
        />
        {view === 'grid' ? (
          <Gallery leads={shown} {...entry} />
        ) : (
          <TaskList
            leads={shown}
            filters={filters}
            onFilters={onFilters}
            agents={agents}
            sort={sort}
            onSort={onSort}
            {...entry}
          />
        )}
        {/* Mounted with the filters, so a change that empties Home is announced. */}
        <p className="visually-hidden" role="status">
          {noMatches ? 'No tasks match these filters' : ''}
        </p>
        {noMatches ? (
          <div className="home-empty">
            <p>
              <strong>No tasks match these filters</strong>
            </p>
            <button
              type="button"
              onClick={() => {
                onFilters(noFilters);
                // This button leaves with the empty state; keep focus on Home.
                title.current?.focus();
              }}
            >
              Clear filters
            </button>
          </div>
        ) : null}
        {state.older === null ? null : (
          <div className="home-foot">
            <button
              type="button"
              className="ghost"
              disabled={!state.online || state.loadingOlder}
              onClick={store.loadOlder}
            >
              {state.loadingOlder ? 'Loading…' : 'Show earlier tasks'}
            </button>
          </div>
        )}
        {archived.length === 0 ? null : (
          <Archived expanded={archivedExpanded} onToggle={onToggleArchived}>
            {view === 'grid' ? (
              <TaskGrid leads={archived} {...entry} />
            ) : (
              <TaskRows leads={archived} label="Archived tasks" {...entry} />
            )}
          </Archived>
        )}
      </>
    );
  return (
    <main className="home" aria-labelledby="team-title">
      {/* Task actions return focus here when their task leaves the page. */}
      <h1 ref={title} id="team-title" className="home-title" tabIndex={-1}>
        Your Browser Tasks
      </h1>
      {body}
    </main>
  );
}

export function Monitor({
  store,
  surface,
}: {
  readonly store: MonitorStore;
  readonly surface: MonitorSurface;
}): ReactElement {
  const state = useSyncExternalStore(store.subscribe, store.get, store.get);
  const now = useNow();
  const inline = surface.inlineTask !== undefined;
  const [watching, setWatching] = useState<string | null>(null);
  const transition = useRef<ViewTransition | undefined>(undefined);
  const [settings, setSettings] = useState(settingsSection);
  const settingsTrigger = useRef<HTMLButtonElement>(null);
  function showSettings(section: SettingsSection | null): void {
    history.pushState(null, '', withSettings(section));
    setSettings(section);
    if (section === null)
      requestAnimationFrame(() => settingsTrigger.current?.focus());
  }
  const [settingsRequest, setSettingsRequest] = useState(
    requestedBrowserSettings,
  );
  const [browserEditor, setBrowserEditor] = useState<BrowserEditorRequest>();
  function openAccessSettings(): void {
    setBrowserEditor(undefined);
    showSettings('browsers');
  }
  const browserEditorRequest = useRef(0);
  const [hostError, setHostError] = useState<string | null>(null);
  const chat =
    surface.taskChat?.chat === watching ? surface.taskChat : undefined;
  function openChat(): void {
    if (chat === undefined) return;
    void chat.open().catch((cause: unknown) => {
      setHostError(
        cause instanceof Error ? cause.message : 'The chat could not open.',
      );
    });
  }
  // Home's controls outlive Home itself while a task is open.
  const [filters, setFilters] = useState<HomeFilters>(noFilters);
  const [view, setView] = useState(readView);
  const [sort, setSort] = useState<ListSort>('newest');
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const { chats } = state;
  let setupUrl = surface.kind === 'web' ? '/setup' : undefined;
  if (surface.webMonitorUrl !== undefined)
    setupUrl = new URL('/setup', surface.webMonitorUrl).href;
  let appsSetupUrl: string | undefined;
  if (setupUrl !== undefined)
    appsSetupUrl =
      surface.kind === 'web'
        ? appSetupGuidesPath
        : new URL(appSetupGuidesPath, setupUrl).href;
  const connectHref =
    surface.kind === 'web'
      ? `${browserConnectPath}?return=/monitor/`
      : undefined;
  const availability = browserAvailability(state);
  const browserUnavailable =
    availability.kind === 'none' || availability.kind === 'offline';
  const canProbeLocal = surface.kind === 'web' && canProbeLocalExtension();
  const onlineBrowsers =
    state.snapshot?.browsers
      .filter((browser) => browser.online)
      .map((browser) => `${browser.id}@${browser.version}`)
      .sort()
      .join(',') ?? '';
  const [localMonitor, setLocalMonitor] = useState<{
    readonly identity: LocalMonitorIdentity;
    readonly onlineBrowsers: string;
  }>();
  const localConnection = currentLocalConnection(localMonitor, onlineBrowsers);
  // With other browsers online, probe only once this Chrome reports no open connection.
  const checkLocalExtension =
    canProbeLocal &&
    (browserUnavailable ||
      (availability.kind === 'online' && localConnection === 'disconnected'));
  const [localAction, setLocalAction] = useState<
    'pending' | LocalBrowserProbeResult
  >('pending');
  const [probeRevision, setProbeRevision] = useState(0);
  const [reconnectingLocal, setReconnectingLocal] = useState(false);
  const [connectedApps, setConnectedApps] = useState<ConnectedAppsState>({
    kind: 'idle',
  });
  const [checklistExpanded, setChecklistExpanded] = useState(false);
  const [appsRevision, setAppsRevision] = useState(0);
  const localProbe = resolveLocalProbe({
    surfaceKind: surface.kind,
    availabilityKind: availability.kind,
    canProbeLocal,
    localConnection,
    localAction,
  });
  async function reconnectLocalBrowser(): Promise<void> {
    if (connectHref === undefined || reconnectingLocal) return;
    setReconnectingLocal(true);
    try {
      const result = await sendBrowserMessage(
        { type: 'reconnect-browser', action: 'start' },
        20_000,
      );
      if (result === 'connect-required') window.location.assign(connectHref);
      else if (result === 'update-required')
        setHostError(
          'Update the Ventrilo extension to reconnect this browser.',
        );
      else if (result !== 'requested')
        setHostError(
          'Could not confirm the reconnect request. Check your connection and try again.',
        );
    } finally {
      setReconnectingLocal(false);
    }
  }
  const localIdentity = localMonitor?.identity;
  const thisBrowser =
    localIdentity?.kind === 'connected' &&
    state.snapshot?.browsers.some(
      (browser) => browser.id === localIdentity.browser,
    )
      ? localIdentity.browser
      : undefined;
  const canFocusLocalTab =
    thisBrowser !== undefined &&
    localIdentity?.kind === 'connected' &&
    localIdentity.focusTab;
  const [grid, setGrid] = useState(() => ({
    chats,
    now,
    team: buildTeam(chats, now),
  }));
  let team = grid.team;
  if (grid.chats !== chats || grid.now !== now) {
    team = buildTeam(chats, now, grid.team);
    setGrid({ chats, now, team });
  }
  const agents = agentOptions(team);
  // A filtered agent whose last task is gone stops narrowing Home for good.
  if (filters.agent !== null && !agents.includes(filters.agent))
    setFilters({ ...filters, agent: null });
  const entries = homeEntries(team, filters, view, sort);
  const selected = inline ? surface.inlineTask : watching;
  const member = team.members.get(selected ?? '');

  useEffect(() => {
    if (
      !inline &&
      watching !== null &&
      !state.chats.has(watching) &&
      (state.linked === null || state.linked.state === 'ready')
    ) {
      history.replaceState(null, '', withChat(null));
      setWatching(null);
    }
  }, [inline, state.chats, state.linked, watching]);

  // Deleted browser data invalidates every cached screenshot.
  useEffect(() => {
    if (state.ended !== null) resetImages();
  }, [state.ended]);

  useEffect(() => {
    if (surface.kind !== 'web') return;
    function readSettings(): void {
      setSettingsRequest(requestedBrowserSettings());
    }
    window.addEventListener('hashchange', readSettings);
    return () => {
      window.removeEventListener('hashchange', readSettings);
    };
  }, [surface.kind]);

  useEffect(() => {
    if (!checkLocalExtension) {
      setLocalAction('pending');
      return;
    }
    let current = true;
    void probeLocalBrowser().then((value) => {
      if (current) setLocalAction(value);
    });
    return () => {
      current = false;
    };
  }, [checkLocalExtension, availability.kind, probeRevision]);

  // Ask again on return to the tab until this Chrome is known to be connected.
  const recheckLocalOnVisible = canProbeLocal && localProbe !== 'unavailable';
  useEffect(() => {
    if (!recheckLocalOnVisible) return;
    function onVisible(): void {
      if (document.visibilityState === 'visible')
        setProbeRevision((revision) => revision + 1);
    }
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [recheckLocalOnVisible]);

  useEffect(() => {
    if (!browserUnavailable) setChecklistExpanded(false);
  }, [browserUnavailable]);

  const homeVisible =
    !inline &&
    settings === null &&
    member === undefined &&
    (state.linked === null || state.linked.state === 'ready');
  const emptyHome =
    state.snapshot !== undefined &&
    team.members.size === 0 &&
    state.older === null &&
    availability.kind !== 'unknown';
  const canReadApps = surface.kind === 'web' || state.online;
  const wantConnectedApps = shouldReadConnectedApps({
    canRead: canReadApps,
    homeVisible,
    emptyHome,
    checklistExpanded,
    browserUnavailable,
  });

  const appConnectionsRevision = state.snapshot?.appConnectionsRevision;
  useEffect(() => {
    if (!wantConnectedApps) return;
    let current = true;
    setConnectedApps(beginConnectedAppsRead);
    function show(result: ConnectedAppsState): void {
      if (current) setConnectedApps(result);
    }
    async function readApps(): Promise<void> {
      const result = await store.readConnectedApps(true);
      show({ kind: 'loaded', ...result });
      // With Chrome still offline the checklist stays visible and shows app names.
      if (current && browserUnavailable && result.connected) {
        const { apps } = await store.readConnectedApps();
        show({ kind: 'loaded', connected: true, apps });
      }
    }
    void readApps().catch((cause: unknown) => {
      if (!current) return;
      console.error(new Error('Connected AI apps could not load.', { cause }));
      setConnectedApps(connectedAppsReadFailed);
    });
    return () => {
      current = false;
    };
  }, [
    wantConnectedApps,
    store,
    appsRevision,
    appConnectionsRevision,
    browserUnavailable,
  ]);

  useEffect(() => {
    if (!wantConnectedApps) return;
    function onVisible(): void {
      if (document.visibilityState === 'visible')
        setAppsRevision((revision) => revision + 1);
    }
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [wantConnectedApps]);

  useEffect(() => {
    // Ask only against browsers this connection has confirmed, so the report is
    // never recorded for a snapshot that predates a reconnect.
    if (surface.kind !== 'web' || !state.snapshotFresh) {
      setLocalMonitor(undefined);
      return;
    }
    // Settings can reopen in a monitor that checked before extension consent.
    let current = true;
    void identifyLocalMonitor().then((identity) => {
      if (current) setLocalMonitor({ identity, onlineBrowsers });
    });
    return () => {
      current = false;
    };
  }, [
    surface.kind,
    state.snapshotFresh,
    settingsRequest,
    settings,
    onlineBrowsers,
    probeRevision,
  ]);

  useEffect(() => {
    if (
      surface.kind !== 'web' ||
      settingsRequest === null ||
      state.snapshot === undefined
    )
      return;
    const selected = state.snapshot.browsers.find(
      (entry) => entry.id === settingsRequest.browser,
    );
    setBrowserEditor(
      selected === undefined
        ? undefined
        : { browser: selected.id, requestId: ++browserEditorRequest.current },
    );
    history.replaceState(null, '', withSettings('browsers'));
    setSettings('browsers');
    setSettingsRequest(null);
  }, [surface.kind, settingsRequest, state.snapshot]);

  useEffect(() => {
    if (state.linked?.state !== 'ready') return;
    setWatching(state.linked.id);
  }, [state.linked]);

  // Browser Back/Forward move between the team and a teammate.
  const current = useRef(watching);
  current.current = inline || settings !== null ? null : watching;
  useEffect(() => {
    function onPop(): void {
      const next = requestedChat();
      // Host mode changes can select a task before surface subscribers render.
      // Commit history selections without snapshotting the previous presentation.
      flushSync(() => {
        setSettings(settingsSection());
        void store.openLinked();
        setWatching(next);
      });
    }
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
    };
  }, [store]);

  function watch(chat: string, from: HTMLElement | null): void {
    history.pushState(null, '', withChat(chat));
    transition.current = morph(
      () => {
        if (requestedChat() !== chat) return;
        void store.openLinked();
        setWatching(chat);
      },
      from ?? cardScreen(chat),
      watchScreen,
    );
  }
  function back(): void {
    const previous = watching;
    // A host can replace the initial task route without a previous grid entry.
    // Select the grid explicitly instead of traversing host-owned history.
    history.pushState(null, '', withSettings(null, withChat(null).href));
    function openHome(): void {
      if (requestedChat() !== null || settingsSection() !== null) return;
      setSettings(null);
      setBrowserEditor(undefined);
      void store.openLinked();
      setWatching(null);
    }
    if (settings !== null) {
      openHome();
      return;
    }
    transition.current = morph(openHome, watchScreen(), () => {
      // Home comes back at the task page's scroll; bring its card into view.
      const card = cardScreen(previous);
      card?.scrollIntoView({ block: 'nearest' });
      return card;
    });
  }
  const leave = useRef(back);
  leave.current = back;
  // On window, so the task view's own Escape (leaving maximize) runs first and
  // cancels it.
  useEffect(() => {
    function onKey(event: KeyboardEvent): void {
      if (
        event.defaultPrevented ||
        event.key !== 'Escape' ||
        event.repeat ||
        current.current === null ||
        document.querySelector(
          'dialog[open], [popover]:popover-open:not(.steer-island)',
        ) !== null ||
        typing(event.target)
      )
        return;
      event.preventDefault();
      leave.current();
    }
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  useEffect(() => {
    if (settings !== null) {
      document.title = 'Settings · Ventrilo';
      return;
    }
    document.title =
      member === undefined
        ? 'Browser activity · Ventrilo'
        : `${member.chat.task} · Ventrilo`;
  }, [member, settings]);

  useLayoutEffect(() => {
    if (!inline) return;
    transition.current?.skipTransition();
    transition.current = undefined;
    setSettings(null);
    setHostError(null);
  }, [inline]);

  if (state.ended !== null) return <MonitorEndPage reason={state.ended} />;
  const screenshotBrowsers = state.snapshot?.browsers ?? null;
  if (surface.inlineTask !== undefined)
    return (
      <ScreenshotBrowsers value={screenshotBrowsers}>
        <InlineMonitor
          task={surface.inlineTask}
          member={member}
          team={team}
          state={state}
          store={store}
        />
      </ScreenshotBrowsers>
    );

  return (
    <ScreenshotBrowsers value={screenshotBrowsers}>
      <TopBar
        localProbe={localProbe}
        reconnecting={reconnectingLocal}
        connectHref={connectHref}
        onReconnect={() => {
          void reconnectLocalBrowser();
        }}
        settingsTrigger={settingsTrigger}
        state={state}
        store={store}
        onChat={settings !== null || chat === undefined ? undefined : openChat}
        settingsOpen={settings !== null}
        onHome={() => {
          setView('grid');
          if (settings !== null || requestedChat() !== null) back();
        }}
        onSettings={settings === null ? openAccessSettings : back}
      />
      {hostError === null ? null : (
        <div className="toast" role="alert">
          <span>{hostError}</span>
          <button
            type="button"
            className="ghost"
            onClick={() => {
              setHostError(null);
            }}
          >
            Dismiss
          </button>
        </div>
      )}
      {state.error === null ? null : (
        <div className="toast" role="alert">
          <span>{state.error}</span>
          <button type="button" className="ghost" onClick={store.dismissError}>
            Dismiss
          </button>
        </div>
      )}
      <div hidden={settings !== null}>
        {member === undefined &&
        state.linked !== null &&
        state.linked.state !== 'ready' ? (
          <main className="team-page">
            <p role="status">
              {state.linked.state === 'loading' ? 'Loading task…' : null}
              {state.linked.state === 'waiting' && state.online
                ? 'Reload to load this activity.'
                : null}
              {state.linked.state === 'waiting' && !state.online
                ? 'Reconnect to load this activity.'
                : null}
              {state.linked.state === 'unavailable'
                ? 'This activity could not be loaded.'
                : null}
            </p>
            <button type="button" className="ghost" onClick={back}>
              ← All tasks
            </button>
            {state.online && state.linked.state !== 'loading' ? (
              <button
                type="button"
                disabled={!state.online}
                onClick={() => {
                  void store.openLinked();
                }}
              >
                Reload task
              </button>
            ) : null}
          </main>
        ) : null}
        {member === undefined &&
        (state.linked === null || state.linked.state === 'ready') ? (
          <Home
            team={team}
            entries={entries}
            agents={agents}
            state={state}
            store={store}
            now={now}
            onWatch={watch}
            filters={filters}
            onFilters={setFilters}
            view={view}
            onView={(next) => {
              setView(next);
              saveView(next);
            }}
            sort={sort}
            onSort={setSort}
            archivedExpanded={archivedExpanded}
            onToggleArchived={() => {
              setArchivedExpanded(!archivedExpanded);
            }}
            onOpenAccess={openAccessSettings}
            email={surface.email}
            thisBrowser={thisBrowser}
            localProbe={localProbe}
            reconnecting={reconnectingLocal}
            onReconnect={() => {
              void reconnectLocalBrowser();
            }}
            connectedApps={connectedApps}
            checklistExpanded={checklistExpanded}
            onToggleChecklist={() => {
              setChecklistExpanded((expanded) => !expanded);
            }}
            installUrl={surface.extensionStoreUrl}
            setupUrl={setupUrl}
            appsSetupUrl={appsSetupUrl}
            connectHref={connectHref}
            externalSetup={surface.kind !== 'web'}
          />
        ) : null}
        {member === undefined ? null : (
          <WatchView
            key={`${member.chat.id}:${String(member.chat.createdRevision)}`}
            member={member}
            family={taskAgents(team, member)}
            state={state}
            store={store}
            surface={surface}
            visible={settings === null}
            localBrowser={thisBrowser}
            canFocusLocalTab={canFocusLocalTab}
            now={now}
            onBack={back}
          />
        )}
      </div>
      <Settings
        section={settings}
        email={surface.email}
        webMonitorUrl={surface.webMonitorUrl}
        signOutAction={surface.signOutAction}
        navigate={showSettings}
        state={state}
        store={store}
        setupUrl={setupUrl}
        usageAnalyticsDisabled={surface.usageAnalyticsDisabled}
        accountDeletionUrl={surface.accountDeletionUrl}
        connectedAppsAvailable={surface.kind === 'web' || state.online}
        embedded={surface.kind !== 'web'}
        {...(thisBrowser === undefined ? {} : { thisBrowser })}
        {...(browserEditor === undefined ? {} : { browserEditor })}
      />
    </ScreenshotBrowsers>
  );
}
