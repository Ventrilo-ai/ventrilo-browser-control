import { useEffect, useId, useRef, useState, type ReactElement } from 'react';
import {
  browserNicknameLimit,
  browserRenameSchema,
  type MonitorBrowser,
} from '../../src/monitor/index.ts';
import { PencilIcon } from './icons.tsx';
import { HostedSettingHandoff } from './settings-handoff.tsx';
import { browserDefaultName, browserDisplayName } from './browser-names.ts';
import type { MonitorState, MonitorStore } from './state.ts';

export interface BrowserEditorRequest {
  readonly browser: string;
  readonly requestId: number;
}

type Naming = MonitorBrowser['naming'];

type Save =
  | { readonly kind: 'idle'; readonly naming: Naming }
  | { readonly kind: 'saving' }
  | { readonly kind: 'checking' }
  | { readonly kind: 'check-failed'; readonly nickname: string | null }
  | { readonly kind: 'missing' };

function BrowserNameEditor({
  editing,
  state,
  store,
  onFinish,
}: {
  readonly editing: MonitorBrowser;
  readonly state: MonitorState;
  readonly store: MonitorStore;
  readonly onFinish: (message?: string) => void;
}): ReactElement {
  const title = useId();
  const label = useId();
  const feedback = useId();
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(
    editing.naming.nickname ?? browserDefaultName(editing),
  );
  const [save, setSave] = useState<Save>({
    kind: 'idle',
    naming: editing.naming,
  });
  const [notice, setNotice] = useState('');
  const [invalid, setInvalid] = useState(false);
  const browser = state.snapshot?.browsers.find(
    (entry) => entry.id === editing.id,
  );
  const defaultName = browserDefaultName(browser ?? editing);
  const changing = save.kind === 'saving' || save.kind === 'checking';
  const missing =
    browser === undefined ||
    browser.access.state === 'removed' ||
    save.kind === 'missing';
  const canSave = state.online && !missing && save.kind === 'idle';
  let message = notice;
  if (save.kind === 'saving') message = 'Saving browser name…';
  else if (save.kind === 'checking')
    message = 'Checking whether the name was saved…';
  else if (missing)
    message = 'This browser is no longer in your account’s list.';
  else if (!state.online) message = 'Reconnect the monitor to save a name.';
  else if (save.kind === 'check-failed')
    message =
      'We couldn’t check whether the name was saved. Try checking again.';

  useEffect(() => {
    const frame = requestAnimationFrame(() => input.current?.focus());
    return () => {
      cancelAnimationFrame(frame);
    };
  }, []);

  async function checkSaved(nickname: string | null): Promise<void> {
    setSave({ kind: 'checking' });
    try {
      // An already pending monitor refresh could have read before the save.
      const current = await store.readBrowser(editing.id);
      if (current === undefined || current.access.state === 'removed') {
        setSave({ kind: 'missing' });
      } else if (current.naming.nickname === nickname) {
        onFinish('Browser name saved.');
      } else {
        setSave({ kind: 'idle', naming: current.naming });
        setNotice(
          `The save couldn’t be confirmed. The current name is ${current.naming.nickname ?? browserDefaultName(current)}.`,
        );
      }
      store.refresh();
    } catch {
      setSave({ kind: 'check-failed', nickname });
    }
  }

  async function submit(nickname: string | null): Promise<void> {
    if (!canSave) return;
    const parsed = browserRenameSchema.safeParse({
      browser: editing.id,
      revision: save.naming.revision,
      nickname,
    });
    if (!parsed.success) {
      setInvalid(true);
      setNotice(
        `Enter a browser name of up to ${String(browserNicknameLimit)} characters.`,
      );
      input.current?.focus();
      return;
    }
    setInvalid(false);
    setSave({ kind: 'saving' });
    try {
      const result = await store.renameBrowser(parsed.data);
      if (result.status === 'saved') {
        onFinish('Browser name saved.');
      } else if (result.status === 'conflict') {
        setSave({ kind: 'idle', naming: result.browser.naming });
        setNotice(
          `The current name is ${result.browser.naming.nickname ?? browserDefaultName(result.browser)}. Your edit is still here.`,
        );
      } else {
        setSave({ kind: 'missing' });
      }
    } catch {
      await checkSaved(parsed.data.nickname);
    }
  }

  return (
    <form
      className="browser-name-editor"
      name="browser-name"
      method="post"
      aria-labelledby={title}
      onSubmit={(event) => {
        event.preventDefault();
        void submit(
          draft.trim() === '' || draft === defaultName ? null : draft,
        );
      }}
    >
      <h4 id={title}>
        {`Rename ${browserDisplayName(editing.id, state.snapshot?.browsers ?? [editing])}`}
      </h4>
      <label htmlFor={label}>Browser name</label>
      <input
        ref={input}
        id={label}
        name="nickname"
        type="text"
        autoComplete="off"
        title={`Clear the name and save to restore ${defaultName}.`}
        maxLength={browserNicknameLimit}
        placeholder={defaultName}
        value={draft}
        readOnly={changing || missing}
        aria-invalid={invalid || undefined}
        aria-describedby={message === '' ? undefined : feedback}
        onChange={(event) => {
          setDraft(event.currentTarget.value);
          if (invalid) {
            setInvalid(false);
            setNotice('');
          }
        }}
      />
      <div className="browser-name-actions">
        <button type="submit" disabled={!canSave}>
          Save
        </button>
        {save.kind === 'check-failed' ? (
          <button
            type="button"
            className="ghost"
            disabled={!state.online}
            onClick={() => {
              void checkSaved(save.nickname);
            }}
          >
            Check again
          </button>
        ) : null}
        <button
          type="button"
          className="ghost"
          disabled={changing}
          onClick={() => {
            onFinish();
          }}
        >
          Cancel
        </button>
      </div>
      <p id={feedback} role="status" className="settings-hint">
        {message}
      </p>
    </form>
  );
}

type BrowserEdit =
  | { readonly kind: 'rename'; readonly browser: MonitorBrowser }
  | {
      readonly kind: 'disconnect';
      readonly browser: MonitorBrowser;
      readonly name: string;
    };

function DisconnectBrowserConfirmation({
  edit,
  state,
  store,
  onFinish,
}: {
  readonly edit: Extract<BrowserEdit, { kind: 'disconnect' }>;
  readonly state: MonitorState;
  readonly store: MonitorStore;
  readonly onFinish: (message?: string) => void;
}): ReactElement {
  const title = useId();
  const body = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  const { browser, name } = edit;
  const request = { browser: browser.id, revision: browser.access.revision };
  const [phase, setPhase] = useState<
    'confirming' | 'disconnecting' | 'checking' | 'check-failed' | 'unconfirmed'
  >('confirming');
  const current = state.snapshot?.browsers.find(({ id }) => id === browser.id);
  const currentAccess =
    current !== undefined &&
    current.access.state !== 'removed' &&
    current.access.revision === browser.access.revision;
  const busy = phase === 'disconnecting' || phase === 'checking';
  const canDisconnect = phase === 'confirming' && state.online && currentAccess;
  let status = '';
  if (phase === 'disconnecting') status = 'Disconnecting browser…';
  else if (phase === 'checking')
    status = 'Checking whether the browser was disconnected…';
  else if (phase === 'check-failed')
    status = 'We couldn’t check whether the browser was disconnected.';
  else if (phase === 'unconfirmed')
    status =
      'We couldn’t confirm the disconnect. Check the updated browser list.';
  else if (!currentAccess)
    status =
      'This browser’s connection changed. Confirm again from the browser list.';
  else if (!state.online)
    status = 'Reconnect the monitor to disconnect this browser.';

  useEffect(() => {
    cancel.current?.focus();
  }, []);

  async function check(): Promise<void> {
    setPhase('checking');
    try {
      if (await store.checkBrowserRemoved(request)) {
        onFinish('Browser disconnected.');
      } else {
        setPhase('unconfirmed');
      }
    } catch {
      setPhase('check-failed');
    }
  }

  async function disconnect(): Promise<void> {
    try {
      setPhase('disconnecting');
      const result = await store.removeBrowser(request);
      if (result.status === 'removed') onFinish('Browser disconnected.');
      else await check();
    } catch {
      await check();
    }
  }

  return (
    <form
      className="confirm"
      method="post"
      aria-labelledby={title}
      aria-describedby={body}
      onSubmit={(event) => {
        event.preventDefault();
        if (canDisconnect) void disconnect();
      }}
    >
      <h4 id={title} className="popup-title">{`Disconnect ${name}?`}</h4>
      <p id={body} className="popup-body">
        Task history and files stay saved. To reconnect, click the Ventrilo
        toolbar icon in that Chrome profile, then sign in and connect.
      </p>
      <div className="popup-actions">
        <button
          ref={cancel}
          type="button"
          className="ghost"
          disabled={busy}
          onClick={() => {
            onFinish();
          }}
        >
          {phase === 'unconfirmed' || !currentAccess
            ? 'Back to browsers'
            : 'Cancel'}
        </button>
        {phase === 'check-failed' ? (
          <button
            type="button"
            disabled={!state.online}
            onClick={() => void check()}
          >
            Check again
          </button>
        ) : null}
        {phase === 'confirming' || phase === 'disconnecting' ? (
          <button
            type="submit"
            className="destructive"
            disabled={!canDisconnect}
            aria-busy={phase === 'disconnecting'}
          >
            Disconnect browser
          </button>
        ) : null}
      </div>
      <p role="status" className="settings-hint">
        {status}
      </p>
    </form>
  );
}

function browserStatus(browser: MonitorBrowser): string {
  if (browser.access.state === 'sign-in-required') return 'Sign-in required';
  const mismatch = browser.protocolMismatch;
  if (mismatch !== undefined) {
    return Number(mismatch.reportedProtocol) < Number(mismatch.requiredProtocol)
      ? 'Update needed'
      : 'Version mismatch';
  }
  if (browser.online) return 'Online';
  // Enrollment has no extension version until the installation first connects.
  return browser.version === '' ? 'Waiting for first connection' : 'Offline';
}

const attemptDateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

function BrowserProtocolDetails({
  id,
  mismatch,
}: {
  readonly id: string;
  readonly mismatch: NonNullable<MonitorBrowser['protocolMismatch']>;
}): ReactElement {
  const attempt = new Date(mismatch.attemptedAt);
  return (
    <p className="browser-settings-reconnect muted">
      Protocol {mismatch.reportedProtocol} reported. This server requires
      protocol {mismatch.requiredProtocol}. Use a matching Ventrilo build in
      that Chrome profile. Browser ID {id.slice(0, 8)}. Last attempt{' '}
      <time dateTime={attempt.toISOString()}>
        {attemptDateFormat.format(attempt)}
      </time>
      .
    </p>
  );
}

export type BrowserDisconnectMode =
  | { readonly kind: 'inline' }
  | { readonly kind: 'hosted'; readonly url: string | undefined };

export function BrowserSettings({
  state,
  store,
  setupUrl,
  thisBrowser,
  browserEditor,
  disconnect = { kind: 'inline' },
}: {
  readonly state: MonitorState;
  readonly store: MonitorStore;
  readonly setupUrl: string | undefined;
  readonly thisBrowser?: string | undefined;
  readonly browserEditor?: BrowserEditorRequest | undefined;
  readonly disconnect?: BrowserDisconnectMode;
}): ReactElement {
  const canRemove = disconnect.kind === 'inline';
  const heading = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const [message, setMessage] = useState('');
  const browsers =
    state.snapshot?.browsers.filter(
      ({ access }) => access.state !== 'removed',
    ) ?? [];
  const [editing, setEditing] = useState<BrowserEdit | null>(() => {
    const browser = browsers.find(({ id }) => id === browserEditor?.browser);
    return browser === undefined ? null : { kind: 'rename', browser };
  });
  const empty = state.snapshot !== undefined && browsers.length === 0;

  function finish(next = ''): void {
    setEditing(null);
    setMessage(next);
    requestAnimationFrame(() => {
      const button = opener.current;
      if (button?.isConnected === true && !button.disabled) button.focus();
      else heading.current?.focus();
    });
  }

  function edit(next: BrowserEdit, button: HTMLButtonElement): void {
    opener.current = button;
    setMessage('');
    setEditing(next);
  }

  return (
    <section>
      <h2 ref={heading} tabIndex={-1}>
        Browsers
      </h2>
      <p>
        Chrome profiles AI apps can use. An app can only reach a browser while
        it is online.
      </p>
      {state.snapshot === undefined || empty ? (
        <p role="status">
          {empty ? 'No browsers are connected to this account.' : state.status}
        </p>
      ) : null}
      {empty && state.online && setupUrl !== undefined ? (
        <>
          <p className="muted">
            Open setup in the Chrome profile you want to connect.
          </p>
          <a href={setupUrl} target="_blank" rel="noreferrer">
            Set up Ventrilo in Chrome
          </a>
        </>
      ) : null}
      {browsers.length === 0 ? null : (
        <ul className="browser-settings-list" role="list">
          {browsers.map((browser) => {
            const name = browserDisplayName(browser.id, browsers);
            return (
              <li key={browser.id} className="browser-settings-row">
                {editing?.kind === 'rename' &&
                editing.browser.id === browser.id ? (
                  <BrowserNameEditor
                    editing={editing.browser}
                    state={state}
                    store={store}
                    onFinish={finish}
                  />
                ) : (
                  <>
                    <span className="browser-name">
                      <strong>{name}</strong>
                      {browser.id === thisBrowser ? (
                        <small className="this-browser">This browser</small>
                      ) : null}
                    </span>
                    <span
                      className="browser-status"
                      data-status={browserStatus(browser)}
                    >
                      {browserStatus(browser)}
                      {browserStatus(browser) === 'Offline'
                        ? ` · Last seen ${new Date(browser.lastSeen).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`
                        : ''}
                    </span>
                    <div className="browser-settings-actions">
                      <button
                        type="button"
                        className="ghost"
                        aria-label={`Rename ${name}`}
                        disabled={editing !== null}
                        onClick={(event) => {
                          edit(
                            { kind: 'rename', browser },
                            event.currentTarget,
                          );
                        }}
                      >
                        <PencilIcon />
                      </button>
                      {canRemove ? (
                        <button
                          type="button"
                          className="ghost"
                          aria-label={`Disconnect ${name}`}
                          disabled={editing !== null || !state.online}
                          onClick={(event) => {
                            edit(
                              { kind: 'disconnect', browser, name },
                              event.currentTarget,
                            );
                          }}
                        >
                          Disconnect
                        </button>
                      ) : null}
                    </div>
                  </>
                )}
                {browser.access.state === 'sign-in-required' ? (
                  <p className="browser-settings-reconnect muted">
                    Click the Ventrilo toolbar icon in that Chrome profile to
                    sign in and connect.
                  </p>
                ) : null}
                {browser.protocolMismatch !== undefined ? (
                  <BrowserProtocolDetails
                    id={browser.id}
                    mismatch={browser.protocolMismatch}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {disconnect.kind === 'hosted' ? (
        <HostedSettingHandoff
          title="Disconnect a browser"
          description="Disconnecting a browser requires Ventrilo Monitor in your browser."
          href={disconnect.url}
          label="Manage access in browser"
        />
      ) : null}
      {editing?.kind === 'rename' &&
      !browsers.some(({ id }) => id === editing.browser.id) ? (
        <div role="status">
          This browser is no longer connected.{' '}
          <button
            type="button"
            onClick={() => {
              finish();
            }}
          >
            Close
          </button>
        </div>
      ) : null}
      {canRemove && editing?.kind === 'disconnect' ? (
        <DisconnectBrowserConfirmation
          edit={editing}
          state={state}
          store={store}
          onFinish={finish}
        />
      ) : null}
      <p role="status" className="settings-hint">
        {message}
      </p>
    </section>
  );
}
