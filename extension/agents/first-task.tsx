// Home before the account's first task: how to start one from an AI app, with a
// starter prompt to copy. Tasks cannot be started from the Monitor itself.
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from 'react';
import {
  appStartUrls,
  isLoopbackHost,
  starterPrompts,
  type AgentHost,
  type ConnectedApp,
  type MonitorBrowser,
} from '../../src/monitor/index.ts';
import { pointerArt } from '../agent-pointer.ts';
import { BrandMark } from './agent.tsx';
import { browserDisplayName } from './browser-names.ts';
import { appHost, appName } from './connected-app-settings.tsx';
import { CheckIcon, ChevronIcon, CopyIcon, OpenIcon } from './icons.tsx';
import type { BrowserAvailability } from './state.ts';
import { hostFamily } from './team.ts';

/** One click's outcome; `count` makes each report a new status message. */
interface CopyReport {
  readonly prompt: string;
  readonly result: 'copied' | 'failed';
  readonly count: number;
}

const copyMessages = {
  copied: 'Copied. Paste it into your AI app.',
  failed: 'Could not copy. Select the prompt and copy it yourself.',
};
const copyReportMs = 4_000;

function AppArt(): ReactElement {
  return (
    <div className="first-task-app">
      <div className="first-task-window">
        <span className="first-task-window-head">
          <BrandMark family="claude" />
          <span className="first-task-line" />
        </span>
        <span className="first-task-bubble" />
        <span className="first-task-line" />
        <span className="first-task-line" />
        <span className="first-task-input">
          <span className="first-task-line" />
          <span className="first-task-send" />
        </span>
      </div>
      <span className="first-task-app-chip">
        <BrandMark family="openai" />
      </span>
    </div>
  );
}

function ComposerArt(): ReactElement {
  return (
    <div className="first-task-composer">
      <span className="first-task-connected">
        <svg viewBox="0 0 32 32">
          <path d={pointerArt.logoPath} />
        </svg>
        Ventrilo connected
      </span>
      <span className="first-task-typed">
        Use Ventrilo to find what is trending
      </span>
      <span className="first-task-composer-actions">
        <svg viewBox="0 0 16 16">
          <path d="M8 3v10M3 8h10" />
        </svg>
        <span className="first-task-send">
          <svg viewBox="0 0 16 16">
            <path d="M8 13V3M4 7l4-4 4 4" />
          </svg>
        </span>
      </span>
      <span className="first-task-tip">Paste</span>
      <svg className="first-task-cursor" viewBox="0 0 24 24">
        <path d={pointerArt.arrowPath} />
      </svg>
    </div>
  );
}

function TaskArt(): ReactElement {
  return (
    <div className="first-task-card">
      <span className="first-task-card-screen">
        <span className="first-task-live">Live</span>
        <span className="first-task-line" />
        <span className="first-task-line" />
        <span className="first-task-line" />
      </span>
      <span className="first-task-card-title">Find what is trending today</span>
      <span className="first-task-card-meta">
        <BrandMark family="claude" />
        Claude · just now
      </span>
    </div>
  );
}

const steps: readonly {
  readonly title: string;
  readonly body: string;
  readonly art: ReactElement;
}[] = [
  {
    title: 'Open your AI app',
    body: 'Claude, ChatGPT or any app where you connected Ventrilo.',
    art: <AppArt />,
  },
  {
    title: 'Paste a starter prompt',
    body: 'Copy one below and send it. “Use Ventrilo” points your agent at the browser.',
    art: <ComposerArt />,
  },
  {
    title: 'Watch it here',
    body: 'The task shows up on this page, live. Watch each step, stop it or replay it later.',
    art: <TaskArt />,
  },
];

export function FirstTask({
  connectedApps,
  embedded,
  onOpenAccess,
  onFocusLost,
}: {
  readonly connectedApps: ConnectedAppsState;
  /** Inside an AI app already, so there is no app to open. */
  readonly embedded: boolean;
  readonly onOpenAccess: () => void;
  readonly onFocusLost: () => void;
}): ReactElement {
  const id = useId();
  const container = useRef<HTMLElement>(null);
  useRestoreFocusOnUnmount(container, onFocusLost);
  const [report, setReport] = useState<CopyReport | null>(null);
  const copies = useRef(0);

  useEffect(() => {
    if (report === null) return undefined;
    const timer = setTimeout(() => {
      setReport(null);
    }, copyReportMs);
    return () => {
      clearTimeout(timer);
    };
  }, [report]);

  const { connected, host, web } = connectedApp(connectedApps);
  const displayHost = host === 'Antigravity' ? 'Google Antigravity' : host;
  const startUrl =
    embedded || !web || host === null ? undefined : appStartUrls[host];

  async function copy(prompt: string): Promise<void> {
    let result: CopyReport['result'] = 'copied';
    try {
      await navigator.clipboard.writeText(prompt);
    } catch (cause) {
      // A host frame can deny clipboard access; the prompt stays selectable.
      console.warn('The starter prompt could not be copied.', cause);
      result = 'failed';
    }
    copies.current += 1;
    setReport({ prompt, result, count: copies.current });
  }

  let status = '';
  if (report !== null) {
    // A screen reader skips a message identical to the last one it read.
    status = `${copyMessages[report.result]}${report.count % 2 === 0 ? ' ' : ''}`;
  }
  return (
    <section
      ref={container}
      className="first-task"
      aria-labelledby={`${id}-title`}
    >
      {connected ? (
        <div className="first-task-intro">
          <div className="first-task-link" aria-hidden="true">
            {host === null ? null : <BrandMark family={hostFamily(host)} />}
            <CheckIcon />
            <svg className="first-task-logo" viewBox="0 0 32 32">
              <path d={pointerArt.logoPath} />
            </svg>
          </div>
          <h2 id={`${id}-title`}>
            Ventrilo is connected
            {displayHost === null ? '' : ` to ${displayHost}`}
          </h2>
          <p>
            {displayHost ?? 'Your AI app'} can now see and use pages in your
            browser when you ask it to. Tasks show up here, live.
          </p>
        </div>
      ) : (
        <>
          <div className="first-task-intro">
            <h2 id={`${id}-title`}>Run your first browser task</h2>
            <p>
              Tasks start in your AI app, not on this page. Ask it to use
              Ventrilo and the task shows up here.
            </p>
          </div>
          <ol className="first-task-steps" role="list">
            {steps.map((step) => (
              <li key={step.title}>
                <div className="first-task-art" aria-hidden="true">
                  {step.art}
                </div>
                <h3>{step.title}</h3>
                <p>{step.body}</p>
              </li>
            ))}
          </ol>
        </>
      )}
      <div className="first-task-starter">
        <div className="first-task-starter-head">
          <h3>Try one in {displayHost ?? 'your AI app'}</h3>
          {startUrl === undefined ? null : (
            <a
              className="button primary"
              href={startUrl}
              target="_blank"
              rel="noreferrer"
            >
              Start in {displayHost}
              <OpenIcon />
            </a>
          )}
        </div>
        {starterPrompts.map((prompt) => (
          <div key={prompt} className="first-task-prompt">
            <p>{prompt}</p>
            <button
              type="button"
              aria-label={`Copy prompt: ${prompt}`}
              onClick={() => {
                void copy(prompt);
              }}
            >
              {report?.result === 'copied' && report.prompt === prompt ? (
                <CheckIcon />
              ) : (
                <CopyIcon />
              )}
              Copy
            </button>
          </div>
        ))}
        {/* Outside the button, so the outcome is announced as well as shown. */}
        <p
          className="first-task-copy-status"
          role="status"
          data-result={report?.result}
        >
          {status}
        </p>
      </div>
      {connected ? null : (
        <p className="first-task-setup">
          Haven’t connected an AI app yet?{' '}
          <button type="button" className="link" onClick={onOpenAccess}>
            Open Access settings
          </button>
        </p>
      )}
    </section>
  );
}

export type LocalBrowserProbe =
  'unavailable' | 'pending' | 'not-detected' | 'connect' | 'reconnect';

export type ConnectedAppsState =
  | { readonly kind: 'idle' | 'loading' | 'unavailable' }
  | {
      readonly kind: 'loaded';
      readonly apps: readonly ConnectedApp[];
      readonly connected?: boolean | undefined;
    };

/** The newest active app, preferring one that has exchanged or used its access. */
function connectedApp(state: ConnectedAppsState): {
  readonly connected: boolean;
  readonly host: AgentHost | null;
  readonly web: boolean;
} {
  if (state.kind !== 'loaded')
    return { connected: false, host: null, web: false };
  const active = state.apps.filter((app) => !app.revoked);
  const app =
    active.find(
      (item) => item.exchanged === true || item.lastUsedAt !== null,
    ) ?? active[0];
  return {
    connected: state.connected ?? app !== undefined,
    host: app === undefined ? null : appHost(app),
    web: app !== undefined && !isLoopbackHost(app.redirectHost ?? ''),
  };
}

export type SetupAction =
  | {
      readonly kind: 'link';
      readonly label: string;
      readonly href: string;
      readonly external: boolean;
    }
  | { readonly kind: 'access'; readonly label: string }
  | { readonly kind: 'reconnect'; readonly label: string };

export type SetupChecklistRow =
  | {
      readonly id: 'account' | 'extension' | 'app';
      readonly label: string;
      readonly status: 'ready';
      readonly detail: string;
      readonly isolateDetail?: boolean;
    }
  | {
      readonly id: 'extension' | 'app';
      readonly label: string;
      readonly status: 'attention';
      readonly detail: string;
      readonly primary: SetupAction;
      readonly secondary?: SetupAction | undefined;
    }
  | {
      readonly id: 'extension' | 'app';
      readonly label: string;
      readonly status: 'pending' | 'unknown';
      readonly detail: string;
      readonly action?: SetupAction | undefined;
    };

export interface SetupChecklistModel {
  readonly ready: boolean;
  readonly rows: readonly [
    SetupChecklistRow,
    SetupChecklistRow,
    SetupChecklistRow,
  ];
  readonly banner: {
    readonly text: string;
    readonly action: SetupAction;
  } | null;
}

export interface SetupChecklistInput {
  readonly availability: Exclude<BrowserAvailability, { kind: 'unknown' }>;
  readonly browsers: readonly MonitorBrowser[];
  readonly thisBrowser: string | undefined;
  readonly localProbe: LocalBrowserProbe;
  readonly connectedApps: ConnectedAppsState;
  readonly email: string | undefined;
  readonly installUrl: string | undefined;
  readonly setupUrl: string | undefined;
  readonly appsSetupUrl: string | undefined;
  readonly connectHref: string | undefined;
  readonly externalSetup: boolean;
}

function extensionAttention(
  detail: string,
  bannerText: string,
  primary: SetupAction,
  secondary?: SetupAction,
): {
  readonly row: SetupChecklistRow;
  readonly banner: SetupChecklistModel['banner'];
} {
  return {
    row: {
      id: 'extension',
      label: 'Chrome extension',
      status: 'attention',
      detail,
      primary,
      secondary,
    },
    banner: { text: bannerText, action: primary },
  };
}

function installOrSetupAction(
  input: SetupChecklistInput,
  storeLabel: string,
  setupLabel: string,
): SetupAction | undefined {
  if (input.installUrl !== undefined)
    return {
      kind: 'link',
      label: storeLabel,
      href: input.installUrl,
      external: true,
    };
  if (input.setupUrl !== undefined)
    return {
      kind: 'link',
      label: setupLabel,
      href: input.setupUrl,
      external: input.externalSetup,
    };
  return undefined;
}

function extensionChecklistState(input: SetupChecklistInput): {
  readonly row: SetupChecklistRow;
  readonly banner: SetupChecklistModel['banner'];
} {
  const authorized = input.browsers.filter(
    (browser) => browser.access.state !== 'removed',
  );
  if (input.availability.kind === 'online') {
    const online = authorized.filter((browser) => browser.online);
    const firstOnline = online[0];
    const onlineLocal = online.find(
      (browser) => browser.id === input.thisBrowser,
    );
    let detail = `${String(online.length)} browsers online`;
    if (onlineLocal !== undefined)
      detail = browserDisplayName(onlineLocal.id, authorized);
    else if (online.length === 1 && firstOnline !== undefined)
      detail = browserDisplayName(firstOnline.id, authorized);
    return {
      row: {
        id: 'extension',
        label: 'Chrome extension',
        status: 'ready',
        detail,
        isolateDetail: true,
      },
      banner: null,
    };
  }

  if (input.localProbe === 'pending')
    return {
      row: {
        id: 'extension',
        label: 'Chrome extension',
        status: 'pending',
        detail: 'Checking this browser…',
      },
      banner: null,
    };

  const browsersAction: SetupAction = { kind: 'access', label: 'Browsers' };
  const setupLinkAction: SetupAction | undefined =
    input.setupUrl === undefined
      ? undefined
      : {
          kind: 'link',
          label: 'Setup',
          href: input.setupUrl,
          external: input.externalSetup,
        };

  if (input.availability.kind === 'none') {
    if (
      (input.localProbe === 'connect' || input.localProbe === 'reconnect') &&
      input.connectHref !== undefined
    )
      return extensionAttention(
        'Installed, not connected',
        'Connect this Chrome profile',
        {
          kind: 'link',
          label: 'Connect this browser',
          href: input.connectHref,
          external: false,
        },
        setupLinkAction,
      );

    const install = installOrSetupAction(
      input,
      'Install extension',
      'Set up extension',
    );
    const primary = install ?? browsersAction;
    let secondary: SetupAction | undefined;
    if (input.installUrl !== undefined) secondary = setupLinkAction;
    else if (install !== undefined) secondary = browsersAction;
    const hostedNotDetected = input.localProbe === 'not-detected';
    return extensionAttention(
      hostedNotDetected
        ? 'Not connected on any browser'
        : 'No browser connected',
      hostedNotDetected
        ? 'Set up Chrome for browser tasks'
        : 'Connect a browser to Ventrilo',
      primary,
      secondary,
    );
  }

  if (input.localProbe === 'reconnect')
    return extensionAttention(
      'Extension is offline',
      'Reconnect this browser',
      { kind: 'reconnect', label: 'Reconnect' },
      browsersAction,
    );

  const single = authorized.length === 1 ? authorized[0] : undefined;
  const singleName =
    single === undefined
      ? undefined
      : browserDisplayName(single.id, authorized);
  const allOfflineDesc =
    singleName === undefined
      ? `${String(authorized.length)} browsers are offline`
      : `${singleName} is offline`;

  if (input.localProbe === 'connect' && input.connectHref !== undefined)
    return extensionAttention(
      `${allOfflineDesc}. The extension is ready to pair here.`,
      'Connect this Chrome profile',
      {
        kind: 'link',
        label: 'Connect this browser',
        href: input.connectHref,
        external: false,
      },
      browsersAction,
    );

  if (input.localProbe === 'not-detected') {
    const install = installOrSetupAction(
      input,
      'Install extension',
      'Set up extension',
    );
    return extensionAttention(
      `${allOfflineDesc}. Ventrilo couldn’t detect the extension here.`,
      'Set up a Chrome browser',
      install ?? browsersAction,
      install === undefined ? undefined : browsersAction,
    );
  }

  return extensionAttention(
    allOfflineDesc,
    'Bring a browser online',
    browsersAction,
    installOrSetupAction(input, 'Install extension', 'Set up another'),
  );
}

function appChecklistRow(input: SetupChecklistInput): SetupChecklistRow {
  if (input.connectedApps.kind === 'loaded') {
    const active = input.connectedApps.apps.filter((app) => !app.revoked);
    if (input.connectedApps.connected ?? active.length > 0) {
      const names = [...new Set(active.map((app) => appName(app)))];
      const detail =
        names.length <= 2
          ? names.join(', ')
          : `${names[0] ?? ''}, ${names[1] ?? ''} +${String(names.length - 2)}`;
      return {
        id: 'app',
        label: 'AI app',
        status: 'ready',
        detail: detail || 'AI app connected',
        isolateDetail: names.length > 0,
      };
    }
    const primary: SetupAction =
      input.appsSetupUrl === undefined
        ? { kind: 'access', label: 'Access settings' }
        : {
            kind: 'link',
            label: 'Connect AI app',
            href: input.appsSetupUrl,
            external: true,
          };
    return {
      id: 'app',
      label: 'AI app',
      status: 'attention',
      detail: 'None connected yet',
      primary,
    };
  }
  if (input.connectedApps.kind === 'unavailable')
    return {
      id: 'app',
      label: 'AI app',
      status: 'unknown',
      detail: 'Check in Access settings',
      action: { kind: 'access', label: 'Access settings' },
    };
  return {
    id: 'app',
    label: 'AI app',
    status: 'pending',
    detail: 'Checking…',
  };
}

/** Build the 3-row Monitor Home setup checklist and compact past-tasks banner. */
export function buildSetupChecklist(
  input: SetupChecklistInput,
): SetupChecklistModel {
  const accountRow: SetupChecklistRow = {
    id: 'account',
    label: 'Ventrilo account',
    status: 'ready',
    detail: input.email ?? 'Signed in',
    isolateDetail: input.email !== undefined,
  };
  const extension = extensionChecklistState(input);
  const appRow = appChecklistRow(input);
  return {
    ready: extension.row.status === 'ready' && appRow.status !== 'attention',
    rows: [accountRow, extension.row, appRow],
    banner: extension.banner,
  };
}

function useRestoreFocusOnUnmount(
  container: RefObject<HTMLElement | null>,
  onFocusLost: () => void,
): void {
  const restore = useRef(onFocusLost);
  restore.current = onFocusLost;
  useLayoutEffect(() => {
    const element = container.current;
    return () => {
      if (element?.contains(document.activeElement) === true) restore.current();
    };
  }, [container]);
}

function SetupActionControl({
  action,
  emphasis,
  reconnecting,
  onOpenAccess,
  onReconnect,
}: {
  readonly action: SetupAction;
  readonly emphasis: 'primary' | 'secondary';
  readonly reconnecting: boolean;
  readonly onOpenAccess: () => void;
  readonly onReconnect: () => void;
}): ReactElement {
  if (action.kind === 'link')
    return (
      <a
        className={
          emphasis === 'primary'
            ? 'button primary setup-cta'
            : 'setup-secondary-link'
        }
        href={action.href}
        target={action.external ? '_blank' : undefined}
        rel={action.external ? 'noreferrer' : undefined}
      >
        {action.label}
        {action.external ? <OpenIcon /> : null}
      </a>
    );
  if (action.kind === 'reconnect')
    return (
      <button
        type="button"
        className={
          emphasis === 'primary'
            ? 'primary setup-cta'
            : 'link setup-secondary-action'
        }
        disabled={reconnecting}
        onClick={onReconnect}
      >
        {reconnecting ? 'Reconnecting…' : action.label}
      </button>
    );
  return (
    <button
      type="button"
      className={
        emphasis === 'primary'
          ? 'primary setup-cta'
          : 'link setup-secondary-action'
      }
      onClick={onOpenAccess}
    >
      {action.label}
    </button>
  );
}

function StepArt({
  id,
}: {
  readonly id: SetupChecklistRow['id'];
}): ReactElement {
  if (id === 'app') return <AppArt />;
  if (id === 'account')
    return (
      <span className="setup-art-card">
        <span className="setup-art-avatar" />
        <span className="first-task-line" />
      </span>
    );
  return (
    <span className="setup-art-card">
      <span className="setup-art-dot" />
      <span className="setup-art-dot" />
      <span className="first-task-line" />
      <span className="setup-art-logo">
        <svg viewBox="0 0 32 32">
          <path d={pointerArt.logoPath} />
        </svg>
      </span>
    </span>
  );
}

function stepBody(row: SetupChecklistRow): ReactElement | string {
  if (row.status !== 'ready' || !row.isolateDetail) return row.detail;
  const detail = <bdi>{row.detail}</bdi>;
  return row.id === 'account' ? (
    <>Signed in as {detail}</>
  ) : (
    <>Connected: {detail}</>
  );
}

interface SetupCardsProps {
  readonly compact?: boolean;
  readonly rows: SetupChecklistModel['rows'];
  readonly reconnecting: boolean;
  readonly onOpenAccess: () => void;
  readonly onReconnect: () => void;
}

function SetupCards({
  compact = false,
  rows,
  reconnecting,
  onOpenAccess,
  onReconnect,
}: SetupCardsProps): ReactElement {
  const current = rows.find((row) => row.status === 'attention');
  const control = (
    action: SetupAction,
    emphasis: 'primary' | 'secondary',
  ): ReactElement => (
    <SetupActionControl
      action={action}
      emphasis={emphasis}
      reconnecting={reconnecting}
      onOpenAccess={onOpenAccess}
      onReconnect={onReconnect}
    />
  );
  return (
    <ol className="first-task-steps setup-steps" role="list">
      {rows.map((row, index) => (
        <li
          key={row.id}
          className="setup-step"
          data-status={row.status}
          data-current={row === current ? '' : undefined}
        >
          <div className="first-task-art" aria-hidden="true">
            <StepArt id={row.id} />
          </div>
          <span className="setup-step-mark" aria-hidden="true">
            {row.status === 'ready' ? <CheckIcon /> : null}
            {row.status === 'unknown' ? '?' : null}
            {row.status === 'attention' || row.status === 'pending'
              ? index + 1
              : null}
          </span>
          <h3>{row.label}</h3>
          <p>{stepBody(row)}</p>
          <div className="setup-step-foot">
            {row.status === 'ready' && !compact ? (
              <span className="setup-step-done">Done</span>
            ) : null}
            {row.status === 'attention' ? (
              <>
                {control(
                  row.primary,
                  compact && row !== current ? 'secondary' : 'primary',
                )}
                {row.secondary === undefined
                  ? null
                  : control(row.secondary, 'secondary')}
              </>
            ) : null}
            {(row.status === 'pending' || row.status === 'unknown') &&
            row.action !== undefined
              ? control(row.action, 'secondary')
              : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** Empty Home before setup is done: one card per step, in the first-task layout. */
export function SetupChecklist({
  model,
  reconnecting,
  onOpenAccess,
  onReconnect,
  onFocusLost,
}: {
  readonly model: SetupChecklistModel;
  readonly reconnecting: boolean;
  readonly onOpenAccess: () => void;
  readonly onReconnect: () => void;
  readonly onFocusLost: () => void;
}): ReactElement {
  const id = useId();
  const container = useRef<HTMLElement>(null);
  useRestoreFocusOnUnmount(container, onFocusLost);
  const done = model.rows.filter((row) => row.status === 'ready').length;
  return (
    <section
      ref={container}
      className="first-task setup-checklist"
      aria-labelledby={`${id}-title`}
    >
      <div className="first-task-intro">
        <p className="setup-pill">{done} of 3 done</p>
        <h2 id={`${id}-title`}>Finish setting up Ventrilo</h2>
        <p>Then ask your AI app to use Ventrilo. Your tasks show up here.</p>
      </div>
      <SetupCards
        rows={model.rows}
        reconnecting={reconnecting}
        onOpenAccess={onOpenAccess}
        onReconnect={onReconnect}
      />
      <p className="first-task-setup">
        Starter prompts show up here once all three are done.
      </p>
    </section>
  );
}

/**
 * This Chrome's own connection report for the browsers now online. A report
 * read for an earlier set says nothing about this one, so it stays `unknown`
 * until the extension answers again.
 */
export function currentLocalConnection(
  report:
    | {
        readonly identity: {
          readonly kind: 'connected' | 'disconnected' | 'unknown';
        };
        readonly onlineBrowsers: string;
      }
    | undefined,
  onlineBrowsers: string,
): 'connected' | 'disconnected' | 'unknown' {
  return report?.onlineBrowsers === onlineBrowsers
    ? report.identity.kind
    : 'unknown';
}

/**
 * Resolve the shared TopBar/Home probe state without claiming pairing when the
 * account has no browsers. While other browsers are online, only this Chrome's
 * own evidence offers an action: its extension identifies itself only over an
 * open connection, so an answer means this browser is connected.
 */
export function resolveLocalProbe(input: {
  readonly surfaceKind: 'web' | 'chatgpt';
  readonly availabilityKind: BrowserAvailability['kind'];
  readonly canProbeLocal: boolean;
  /** This Chrome's own report for the current browsers; `unknown` until it answers. */
  readonly localConnection: 'connected' | 'disconnected' | 'unknown';
  readonly localAction: 'pending' | 'reconnect' | 'connect' | 'not-detected';
}): LocalBrowserProbe {
  if (input.surfaceKind !== 'web' || input.availabilityKind === 'unknown')
    return 'unavailable';
  if (input.availabilityKind === 'online') {
    if (!input.canProbeLocal || input.localConnection === 'connected')
      return 'unavailable';
    return input.localConnection === 'unknown' ? 'pending' : input.localAction;
  }
  if (!input.canProbeLocal) return 'not-detected';
  if (input.availabilityKind === 'none' && input.localAction === 'reconnect')
    return 'connect';
  return input.localAction;
}

/** Keep prior loaded or unavailable connected-app state intact while background retries run. */
export function beginConnectedAppsRead(
  previous: ConnectedAppsState,
): ConnectedAppsState {
  return previous.kind === 'idle' ? { kind: 'loading' } : previous;
}

export function connectedAppsReadFailed(
  previous: ConnectedAppsState,
): ConnectedAppsState {
  return previous.kind === 'loaded' ? previous : { kind: 'unavailable' };
}

/** Pure visibility gate for connected-app setup reads on Monitor Home. */
export function shouldReadConnectedApps(input: {
  readonly canRead: boolean;
  readonly homeVisible: boolean;
  readonly emptyHome: boolean;
  readonly checklistExpanded: boolean;
  readonly browserUnavailable: boolean;
}): boolean {
  return (
    input.canRead &&
    input.homeVisible &&
    (input.emptyHome || (input.checklistExpanded && input.browserUnavailable))
  );
}

function connectionSummary(rows: SetupChecklistModel['rows']): string {
  const app = rows[2];
  if (app.status === 'pending') return 'Checking app access…';
  if (app.status === 'unknown') return 'App access unconfirmed';
  return `${String(rows.filter((row) => row.status === 'ready').length)} of 3 connected`;
}

/** Compact width-capped notice on Home when past tasks exist and no browser is online. */
export function SetupBanner({
  model,
  expanded,
  reconnecting,
  onOpenAccess,
  onReconnect,
  onToggleChecklist,
  onFocusLost,
}: {
  readonly model: SetupChecklistModel;
  readonly expanded: boolean;
  readonly reconnecting: boolean;
  readonly onOpenAccess: () => void;
  readonly onReconnect: () => void;
  readonly onToggleChecklist: () => void;
  readonly onFocusLost: () => void;
}): ReactElement | null {
  const panelId = useId();
  const container = useRef<HTMLDivElement>(null);
  useRestoreFocusOnUnmount(container, onFocusLost);
  const { banner } = model;
  if (banner === null) return null;
  return (
    <div ref={container} className="setup-banner">
      <div className="setup-banner-bar">
        <div className="setup-banner-text">
          <svg aria-hidden="true" viewBox="0 0 32 32">
            <path d={pointerArt.logoPath} />
          </svg>
          <div>
            <strong>
              {reconnecting && banner.action.kind === 'reconnect'
                ? 'Reconnecting this browser…'
                : banner.text}
            </strong>
            <p>
              {expanded ? connectionSummary(model.rows) : model.rows[1].detail}
            </p>
          </div>
        </div>
        <div className="setup-banner-actions">
          {!expanded && (
            <SetupActionControl
              action={banner.action}
              emphasis="primary"
              reconnecting={reconnecting}
              onOpenAccess={onOpenAccess}
              onReconnect={onReconnect}
            />
          )}
          <button
            type="button"
            className="setup-banner-toggle"
            aria-expanded={expanded}
            aria-controls={panelId}
            onClick={onToggleChecklist}
          >
            <span>Connection details</span>
            <ChevronIcon />
          </button>
        </div>
      </div>
      <div id={panelId} className="setup-banner-panel" hidden={!expanded}>
        {expanded ? (
          <SetupCards
            compact
            rows={model.rows}
            reconnecting={reconnecting}
            onOpenAccess={onOpenAccess}
            onReconnect={onReconnect}
          />
        ) : null}
      </div>
    </div>
  );
}
