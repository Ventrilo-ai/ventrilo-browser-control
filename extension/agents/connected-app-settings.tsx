import {
  useEffect,
  useId,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from 'react';
import {
  agentHost,
  appSetupGuidesPath,
  isLoopbackHost,
  oauthAgentHost,
  refineAgentHost,
  type AgentHost,
  type ConnectedApp,
} from '../../src/monitor/index.ts';
import { BrandMark } from './agent.tsx';
import { LinkIcon, OpenIcon } from './icons.tsx';
import { HostedSettingHandoff } from './settings-handoff.tsx';
import type { MonitorStore } from './state.ts';
import { hostFamily } from './team.ts';

type Read = MonitorStore['readConnectedApps'];
type Revoke = MonitorStore['revokeConnectedApp'];
type Inventory =
  | { readonly kind: 'loading' | 'unavailable' }
  | { readonly kind: 'loaded'; readonly apps: readonly ConnectedApp[] };

const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

// A blocked grant can still need a credential-cleanup retry.
function needsSettingsRow(app: ConnectedApp): boolean {
  return !app.revoked || app.revokedAt === undefined;
}

function verifiedPublisherHost(publisherHost: string | null): AgentHost | null {
  if (publisherHost === null) return null;
  return oauthAgentHost(null, publisherHost, publisherHost);
}

export function appHost(app: ConnectedApp): AgentHost | null {
  if (isLoopbackHost(app.redirectHost ?? '')) {
    if (app.publisherHost !== null) {
      const publisher = verifiedPublisherHost(app.publisherHost);
      return publisher === null
        ? null
        : refineAgentHost(publisher, agentHost(app.name));
    }
    return agentHost(app.name);
  }
  return oauthAgentHost(app.name, app.redirectHost, app.publisherHost);
}

export function appName(app: ConnectedApp, host = appHost(app)): string {
  if (host === 'Antigravity') return 'Google Antigravity';
  if (isLoopbackHost(app.redirectHost ?? ''))
    return host ?? app.name ?? app.publisherHost ?? 'Local AI app';
  return (
    host ??
    app.redirectHost ??
    app.publisherHost ??
    app.name ??
    'Unknown AI app'
  );
}

/** Truthful origin/publisher summary for a connected app row. */
export function appSourceLabel(app: ConnectedApp): string | null {
  if (isLoopbackHost(app.redirectHost ?? '')) {
    const publisher = verifiedPublisherHost(app.publisherHost);
    if (publisher === 'Antigravity') return 'Google Antigravity · Local app';
    if (publisher !== null) return `${publisher} · Local app`;
    if (app.publisherHost !== null) return `${app.publisherHost} · Local app`;
    return 'Local app · Self-registered';
  }
  return app.redirectHost ?? app.publisherHost;
}

// Separate grants can share a client name; disambiguate only when duplicates exist.
export function connectionLabel(
  app: ConnectedApp,
  host = appHost(app),
  disambiguate = false,
): string {
  const name = appName(app, host);
  return disambiguate ? `${name} (ID ${app.id.slice(-6)})` : name;
}

function time(value: number, dateOnly = false): ReactElement {
  const date = new Date(value);
  return (
    <time dateTime={date.toISOString()}>
      {dateOnly
        ? date.toLocaleDateString(undefined, {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
          })
        : dateFormat.format(date)}
    </time>
  );
}

export type ConnectedAppRevocationMode =
  | { readonly kind: 'inline'; readonly revoke: Revoke }
  | { readonly kind: 'hosted'; readonly url: string | undefined };

function RevokeAppDialog({
  selected,
  disambiguate,
  pending,
  onDismiss,
  onConfirm,
}: {
  readonly selected: ConnectedApp;
  readonly disambiguate: boolean;
  readonly pending: boolean;
  readonly onDismiss: () => void;
  readonly onConfirm: (app: ConnectedApp) => void;
}): ReactElement {
  const dialog = useRef<HTMLDialogElement>(null);
  const confirmationTitle = useId();
  const confirmationDescription = useId();
  useEffect(() => {
    if (dialog.current?.open === false) dialog.current.showModal();
  }, [selected.id]);
  const removeLabel = selected.revoked ? 'Finish removal' : 'Revoke access';
  const label = connectionLabel(selected, appHost(selected), disambiguate);
  return (
    <dialog
      ref={dialog}
      className="app-revoke-dialog"
      aria-labelledby={confirmationTitle}
      aria-describedby={confirmationDescription}
      closedby={pending ? 'none' : 'any'}
      onCancel={(event) => {
        event.preventDefault();
        if (!pending) onDismiss();
      }}
    >
      <h4 id={confirmationTitle} className="popup-title">
        {selected.revoked ? 'Finish removing ' : 'Revoke '}
        <bdi>{label}</bdi>
        {selected.revoked ? '?' : '’s access?'}
      </h4>
      <p id={confirmationDescription} className="popup-body">
        {selected.revoked
          ? 'Ventrilo will finish removing credentials for this connection.'
          : 'This connection will lose access to your browsers. You can approve it again from the app.'}
      </p>
      <div className="popup-actions">
        <button
          type="button"
          className="ghost"
          disabled={pending}
          onClick={() => {
            if (!pending) {
              dialog.current?.close();
              onDismiss();
            }
          }}
        >
          Cancel
        </button>
        <button
          type="button"
          className="destructive"
          disabled={pending}
          aria-busy={pending}
          aria-describedby={confirmationDescription}
          onClick={() => {
            onConfirm(selected);
          }}
        >
          {pending ? 'Removing…' : removeLabel}
        </button>
      </div>
    </dialog>
  );
}

function AppInventory({
  heading,
  read,
  revoke,
}: {
  readonly heading: RefObject<HTMLHeadingElement | null>;
  readonly read: Read;
  readonly revoke: Revoke | undefined;
}): ReactElement {
  const [inventory, setInventory] = useState<Inventory>({ kind: 'loading' });
  const [readRevision, setReadRevision] = useState(0);
  const [selection, setSelection] = useState<{
    readonly id: string;
    readonly pending: boolean;
  } | null>(null);
  const [message, setMessage] = useState('');

  useEffect(() => {
    let current = true;
    void read().then(
      ({ apps }) => {
        if (current)
          setInventory({
            kind: 'loaded',
            apps: apps.filter(needsSettingsRow),
          });
      },
      (cause: unknown) => {
        if (!current) return;
        console.error(
          new Error('Connected AI apps could not load.', { cause }),
        );
        setInventory({ kind: 'unavailable' });
      },
    );
    return () => {
      current = false;
    };
  }, [read, readRevision]);

  function refresh(): void {
    setInventory({ kind: 'loading' });
    setReadRevision((revision) => revision + 1);
    heading.current?.focus();
  }

  function finish(text: string): void {
    setSelection(null);
    setMessage(text);
    requestAnimationFrame(() => {
      heading.current?.focus();
    });
  }

  async function remove(app: ConnectedApp): Promise<void> {
    if (revoke === undefined || selection?.id !== app.id || selection.pending)
      return;
    setSelection({ id: app.id, pending: true });
    try {
      await revoke(app.id);
      setInventory((current) =>
        current.kind === 'loaded'
          ? {
              kind: 'loaded',
              apps: current.apps.filter((entry) => entry.id !== app.id),
            }
          : current,
      );
      finish('AI app connection removed.');
    } catch (cause) {
      console.error(
        new Error('AI app removal could not be confirmed.', { cause }),
      );
      finish(
        'Couldn’t confirm removal. Check the refreshed list before trying again.',
      );
      refresh();
    }
  }

  const nameCounts = new Map<string, number>();
  if (inventory.kind === 'loaded') {
    for (const app of inventory.apps) {
      const baseName = appName(app);
      nameCounts.set(baseName, (nameCounts.get(baseName) ?? 0) + 1);
    }
  }
  const selected =
    revoke !== undefined && inventory.kind === 'loaded'
      ? inventory.apps.find((app) => app.id === selection?.id)
      : undefined;
  const selectedDuplicate =
    selected !== undefined && (nameCounts.get(appName(selected)) ?? 0) > 1;
  return (
    <>
      {inventory.kind === 'loading' ? <p>Checking connected AI apps…</p> : null}
      {inventory.kind === 'unavailable' ? (
        <>
          <p role="status">Couldn’t load connected AI apps.</p>
          <button type="button" className="ghost" onClick={refresh}>
            Try again
          </button>
        </>
      ) : null}
      {inventory.kind === 'loaded' && inventory.apps.length === 0 ? (
        <p>No AI apps are connected to this account.</p>
      ) : null}
      {inventory.kind === 'loaded' && inventory.apps.length > 0 ? (
        <ul
          className="connected-app-list"
          role="list"
          aria-label="Connected app connections"
        >
          {inventory.apps.map((app) => {
            const host = appHost(app);
            const name = appName(app, host);
            const duplicate = (nameCounts.get(name) ?? 0) > 1;
            const actionLabel = connectionLabel(app, host, duplicate);
            const source = appSourceLabel(app);

            return (
              <li key={app.id} className="app-row" data-revoked={app.revoked}>
                <span className="app-mark">
                  {host === null ? (
                    <LinkIcon />
                  ) : (
                    <BrandMark family={hostFamily(host)} />
                  )}
                </span>
                <div>
                  <strong>
                    <bdi>{name}</bdi>
                  </strong>
                  <p>
                    {app.revoked ? (
                      'Access blocked · Removal incomplete'
                    ) : (
                      <>
                        {source}
                        {source === null ? '' : ' · '}
                        Connected {time(app.connectedAt, !duplicate)}
                        {app.lastUsedAt === null ? (
                          ''
                        ) : (
                          <> · Last used {time(app.lastUsedAt)}</>
                        )}
                        {duplicate ? <> · ID {app.id.slice(-6)}</> : ''}
                      </>
                    )}
                  </p>
                </div>
                {revoke === undefined ? null : (
                  <button
                    type="button"
                    aria-label={`${app.revoked ? 'Finish removal' : 'Revoke access'} for ${actionLabel}`}
                    aria-haspopup="dialog"
                    onClick={() => {
                      setMessage('');
                      setSelection({ id: app.id, pending: false });
                    }}
                  >
                    {app.revoked ? 'Finish removal' : 'Revoke access'}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {selected !== undefined && selection !== null ? (
        <RevokeAppDialog
          selected={selected}
          disambiguate={selectedDuplicate}
          pending={selection.pending}
          onDismiss={() => {
            setSelection(null);
          }}
          onConfirm={(target) => {
            void remove(target);
          }}
        />
      ) : null}
      <p className="settings-hint" role="status">
        {message}
      </p>
    </>
  );
}

export function ConnectedAppSettings({
  available,
  reconnect,
  read,
  revocation,
  setupUrl,
}: {
  readonly available: boolean;
  readonly reconnect: () => void;
  readonly read: Read;
  readonly revocation: ConnectedAppRevocationMode;
  readonly setupUrl?: string | undefined;
}): ReactElement {
  const heading = useRef<HTMLHeadingElement>(null);
  return (
    <section>
      <div className="settings-heading">
        <h2 ref={heading} tabIndex={-1}>
          Connected apps
        </h2>
        {setupUrl === undefined ? null : (
          <a
            className="settings-action"
            href={
              new URL(appSetupGuidesPath, new URL(setupUrl, location.href)).href
            }
            target="_blank"
            rel="noreferrer"
          >
            Add an AI app
            <OpenIcon />
          </a>
        )}
      </div>
      <p className="muted">
        AI apps allowed to use your browsers. They keep access after you sign
        out.
      </p>
      {available ? (
        <AppInventory
          heading={heading}
          read={read}
          revoke={revocation.kind === 'inline' ? revocation.revoke : undefined}
        />
      ) : (
        <p className="settings-hint">
          <button type="button" className="link" onClick={reconnect}>
            Reconnect
          </button>{' '}
          to check connected AI apps.
        </p>
      )}
      {revocation.kind === 'hosted' ? (
        <HostedSettingHandoff
          title="Revoke AI app access"
          description="Revoking an AI app requires Ventrilo Monitor in your browser."
          href={revocation.url}
          label="Manage access in browser"
        />
      ) : null}
    </section>
  );
}
