import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from 'react';
import { minLocalStorageLimitBytes } from '../../src/monitor/index.ts';
import { byteSize, bytesPerGigabyte } from './byte-size.ts';
import {
  BrowserSettings,
  type BrowserEditorRequest,
} from './browser-settings.tsx';
import { ConnectedAppSettings } from './connected-app-settings.tsx';
import { resetImages } from './images.ts';
import type { MonitorState, MonitorStore } from './state.ts';
import { PageExclusionSettings } from './page-exclusion-settings.tsx';
import { HostedActionLink, HostedSettingHandoff } from './settings-handoff.tsx';
import { UsageAnalytics } from './usage-analytics.tsx';
import {
  readTheme,
  saveTheme,
  subscribeTheme,
  type ThemePreference,
} from './theme.ts';
import {
  hostedSettingsUrl,
  withSettings,
  type SettingsSection,
} from './navigation.ts';
const sections = {
  browsers: 'Access',
  privacy: 'Privacy & data',
  account: 'Account',
} satisfies Record<SettingsSection, string>;

type BrowserFiles = Awaited<ReturnType<MonitorStore['browserFiles']>>;
type FileRead = { readonly browser: string } & (
  | { readonly kind: 'loaded'; readonly files: BrowserFiles }
  | { readonly kind: 'failed' }
);

type Deletion = (
  | { readonly scope: 'browser'; readonly browser: string }
  | { readonly scope: 'account' }
) & {
  readonly phase: 'confirming' | 'deleting' | 'failed';
};

type LimitSave =
  | { readonly phase: 'idle' | 'saving' | 'saved' }
  | { readonly phase: 'failed'; readonly message: string };

const themes: readonly {
  readonly value: ThemePreference;
  readonly label: string;
}[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

function Appearance(): ReactElement {
  const theme = useSyncExternalStore(subscribeTheme, readTheme, () => 'system');
  return (
    <section aria-labelledby="appearance-heading">
      <h2 id="appearance-heading">Appearance</h2>
      <div
        className="segmented"
        role="radiogroup"
        aria-labelledby="appearance-heading"
        aria-describedby="appearance-hint"
      >
        {themes.map(({ value, label }) => (
          <label key={value} className="segment">
            <input
              type="radio"
              name="theme"
              value={value}
              checked={theme === value}
              onChange={() => {
                saveTheme(value);
              }}
            />
            {label}
          </label>
        ))}
      </div>
      <p id="appearance-hint" className="settings-hint">
        Applies on this device. System matches your device’s setting, or
        ChatGPT’s when Ventrilo is open there.
      </p>
    </section>
  );
}

export function Settings({
  section,
  email,
  webMonitorUrl,
  signOutAction,
  navigate,
  state,
  store,
  setupUrl,
  accountDeletionUrl,
  usageAnalyticsDisabled,
  connectedAppsAvailable,
  embedded = false,
  thisBrowser,
  browserEditor,
}: {
  readonly section: SettingsSection | null;
  readonly email: string | undefined;
  readonly webMonitorUrl: string | undefined;
  readonly signOutAction: string | undefined;
  readonly navigate: (section: SettingsSection | null) => void;
  readonly state: MonitorState;
  readonly store: MonitorStore;
  readonly setupUrl: string | undefined;
  readonly accountDeletionUrl: string | undefined;
  readonly usageAnalyticsDisabled?: true | undefined;
  readonly connectedAppsAvailable: boolean;
  readonly embedded?: boolean;
  readonly thisBrowser?: string | undefined;
  readonly browserEditor?: BrowserEditorRequest | undefined;
}): ReactElement | null {
  const heading = useRef<HTMLHeadingElement>(null);
  const browserAction = useRef<HTMLButtonElement>(null);
  const accountAction = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const browserHeading = useRef<HTMLHeadingElement>(null);
  const accountHeading = useRef<HTMLHeadingElement>(null);
  const deleteTitle = useId();
  const deleteBody = useId();
  const storageUsage = useId();
  const storageLimit = useId();
  const storageLimitInput = useRef<HTMLInputElement>(null);
  const [deletion, setDeletion] = useState<Deletion | null>(null);
  const [fileRead, setFileRead] = useState<FileRead>();
  const [fileReadRevision, setFileReadRevision] = useState(0);
  const [filesCleared, setFilesCleared] = useState<string>();
  const [limitDraft, setLimitDraft] = useState<string>();
  const [limitSave, setLimitSave] = useState<LimitSave>({ phase: 'idle' });
  const savingLimit = limitSave.phase === 'saving';
  const browser =
    section === 'privacy' && state.online ? thisBrowser : undefined;
  const result = fileRead?.browser === browser ? fileRead : undefined;
  const files = result?.kind === 'loaded' ? result.files : null;
  const deleting = deletion?.phase === 'deleting';
  const browserDeletion = deletion?.scope === 'browser';
  const canDelete =
    state.online &&
    deletion?.phase === 'confirming' &&
    (deletion.scope !== 'browser' ||
      (deletion.browser === browser && files !== null && files.file_count > 0));
  const { browserFiles } = store;

  useEffect(() => {
    setDeletion((current) => (current?.phase === 'deleting' ? current : null));
    if (section !== 'privacy') {
      setFileRead(undefined);
      setFilesCleared(undefined);
      setLimitDraft(undefined);
      setLimitSave((current) =>
        current.phase === 'saving' ? current : { phase: 'idle' },
      );
    }
    if (
      section !== null &&
      (browserEditor === undefined || section !== 'browsers')
    )
      heading.current?.focus();
  }, [section, browserEditor]);
  useEffect(() => {
    if (deletion === null) return;
    if (dialog.current?.open === false) dialog.current.showModal();
    if (deletion.phase !== 'deleting') cancel.current?.focus();
  }, [deletion]);
  useEffect(() => {
    if (browser === undefined || deleting || savingLimit) return;
    let current = true;
    void browserFiles('read').then(
      (files) => {
        if (current) setFileRead({ browser, kind: 'loaded', files });
      },
      (cause: unknown) => {
        if (!current) return;
        console.error(new Error('Browser files could not load.', { cause }));
        setFileRead({ browser, kind: 'failed' });
      },
    );
    return () => {
      current = false;
    };
  }, [browser, browserFiles, deleting, fileReadRevision, savingLimit]);

  function finishDeletion(): void {
    const { action, heading: fallback } = {
      browser: { action: browserAction, heading: browserHeading },
      account: { action: accountAction, heading: accountHeading },
    }[deletion?.scope ?? 'account'];
    setDeletion(null);
    requestAnimationFrame(() => {
      const element = action.current;
      if (element !== null && !element.disabled) element.focus();
      else fallback.current?.focus();
    });
  }

  async function deleteData(): Promise<void> {
    if (!canDelete) return;
    setDeletion({ ...deletion, phase: 'deleting' });
    try {
      if (deletion.scope === 'account') {
        await store.deleteBrowserData();
      } else {
        const files = await browserFiles('clear');
        setFileRead({
          browser: deletion.browser,
          kind: 'loaded',
          files,
        });
        if (files === null) {
          setDeletion({ ...deletion, phase: 'failed' });
          return;
        }
        resetImages();
        setFilesCleared(deletion.browser);
        finishDeletion();
      }
    } catch (cause) {
      console.error(
        new Error('Settings deletion did not complete.', { cause }),
      );
      setDeletion({ ...deletion, phase: 'failed' });
    }
  }

  async function saveStorageLimit(): Promise<void> {
    const input = storageLimitInput.current;
    if (browser === undefined || input === null || savingLimit) return;
    const limitBytes = Math.round(input.valueAsNumber * bytesPerGigabyte);
    if (
      !Number.isSafeInteger(limitBytes) ||
      limitBytes < minLocalStorageLimitBytes
    ) {
      const minGb = (
        minLocalStorageLimitBytes / bytesPerGigabyte
      ).toLocaleString(undefined, { maximumFractionDigits: 3 });
      const minMb = Math.round(minLocalStorageLimitBytes / 1_000_000);
      setLimitSave({
        phase: 'failed',
        message: `Storage limit must be at least ${minGb} GB (${String(minMb)} MB).`,
      });
      return;
    }
    setLimitSave({ phase: 'saving' });
    try {
      const files = await browserFiles({ limit_bytes: limitBytes });
      if (files === null)
        throw new Error('Reconnect this browser to save its storage limit.');
      setFileRead({ browser, kind: 'loaded', files });
      setLimitDraft(undefined);
      setLimitSave({ phase: 'saved' });
    } catch (cause) {
      setLimitSave({
        phase: 'failed',
        message:
          cause instanceof Error
            ? cause.message
            : 'The storage limit could not be saved.',
      });
    }
  }

  let fileDetails: ReactElement;
  if (browser === undefined || (result?.kind === 'loaded' && files === null)) {
    let hint =
      'Open Ventrilo from the Chrome toolbar in a connected profile to manage its storage.';
    if (!state.online)
      hint = 'Reconnect Monitor to check the files in this Chrome profile.';
    else if (browser !== undefined)
      hint =
        'Reconnect or update the Ventrilo extension in this Chrome profile to manage its files.';
    fileDetails = <p className="muted">{hint}</p>;
  } else if (result?.kind === 'failed') {
    fileDetails = (
      <>
        <p role="status">Couldn’t read files on this browser.</p>
        <button
          type="button"
          className="ghost"
          disabled={deleting}
          onClick={() => {
            setFileRead(undefined);
            setFileReadRevision((revision) => revision + 1);
          }}
        >
          Try again
        </button>
      </>
    );
  } else if (files === null) {
    fileDetails = <p role="status">Checking files on this browser…</p>;
  } else if (files.limit_bytes === undefined) {
    fileDetails = (
      <>
        <p>
          {byteSize(files.size_bytes)} saved for this account on this browser.
        </p>
        <p className="muted">
          Update the Ventrilo extension to manage this browser’s storage limit.
        </p>
      </>
    );
  } else {
    const limit = files.limit_bytes;
    const used = files.size_bytes;
    let level: 'near' | 'full' | undefined;
    if (used >= limit) level = 'full';
    else if (used >= limit * 0.9) level = 'near';
    const limitGB = limit / bytesPerGigabyte;
    fileDetails = (
      <>
        <div className="storage-summary">
          <strong>This browser</strong>
          <span>{byteSize(Math.max(0, limit - used))} left under limit</span>
        </div>
        <meter
          aria-label="Browser storage used"
          aria-describedby={storageUsage}
          max={limit}
          value={Math.min(used, limit)}
          data-level={level}
        />
        <p className="caption" id={storageUsage}>
          {byteSize(used)} used of{' '}
          {limitGB.toLocaleString(undefined, { maximumFractionDigits: 3 })} GB
        </p>
        {limitSave.phase === 'failed' ? (
          <p className="popup-error" role="alert">
            {limitSave.message}
          </p>
        ) : null}
        {limitSave.phase === 'saved' ? (
          <p role="status">Storage limit saved.</p>
        ) : null}
        <form
          className="setting-row"
          onSubmit={(event) => {
            event.preventDefault();
            void saveStorageLimit();
          }}
        >
          <label htmlFor={storageLimit}>Storage limit (GB)</label>
          <div className="limit-field">
            <input
              id={storageLimit}
              ref={storageLimitInput}
              name="storage-limit"
              type="number"
              inputMode="decimal"
              min={minLocalStorageLimitBytes / bytesPerGigabyte}
              max={Math.floor(Number.MAX_SAFE_INTEGER / 1_000_000) / 1_000}
              step={0.001}
              required
              value={limitDraft ?? String(limitGB)}
              disabled={savingLimit || deletion !== null}
              onChange={(event) => {
                setLimitDraft(event.currentTarget.value);
                setLimitSave({ phase: 'idle' });
              }}
            />
            <button type="submit" disabled={savingLimit || deletion !== null}>
              {savingLimit ? 'Saving…' : 'Save limit'}
            </button>
          </div>
        </form>
      </>
    );
  }

  const copy = {
    browser: {
      title: 'Clear files on this browser?',
      label: 'Clear files',
      progress: 'Clearing…',
      error:
        'Ventrilo couldn’t confirm that all files were cleared. Check the saved file count before trying again.',
    },
    account: {
      title: 'Delete Ventrilo history and files?',
      label: 'Delete Ventrilo data',
      progress: 'Deleting…',
      error:
        'Ventrilo couldn’t confirm deletion. Reopen this confirmation to try again.',
    },
  }[deletion?.scope ?? 'account'];
  const confirmation =
    deletion === null ? null : (
      <dialog
        ref={dialog}
        className="app-revoke-dialog"
        aria-labelledby={deleteTitle}
        aria-describedby={deleteBody}
        onCancel={(e) => {
          e.preventDefault();
          if (!deleting) finishDeletion();
        }}
      >
        <h2 className="popup-title" id={deleteTitle}>
          {copy.title}
        </h2>
        {browserDeletion ? (
          <p id={deleteBody} className="popup-body">
            This deletes Ventrilo screenshots and files saved in this Chrome
            profile. Your tasks and files saved in other browsers stay
            available.
          </p>
        ) : (
          <>
            <p id={deleteBody} className="popup-body">
              This can’t be undone. Ventrilo also disconnects from your
              browsers.
            </p>
            <dl className="popup-facts">
              <div>
                <dt>Deleted</dt>
                <dd>Your Ventrilo tasks, screenshots, and saved files</dd>
              </div>
              <div>
                <dt>Kept</dt>
                <dd>
                  Your Ventrilo account and AI app chats. Chrome, your open
                  tabs, browsing history, bookmarks, and downloads.
                </dd>
              </div>
            </dl>
            <p className="popup-note">
              Offline browsers clear their saved screenshots and files when you
              reconnect them. To reconnect a browser, click the Ventrilo icon in
              Chrome’s toolbar.
            </p>
          </>
        )}
        <div className="popup-actions">
          <button
            ref={cancel}
            type="button"
            className="ghost"
            disabled={deleting}
            onClick={finishDeletion}
          >
            {deletion.phase === 'failed' ? 'Close' : 'Cancel'}
          </button>
          {deletion.phase === 'failed' ? null : (
            <button
              type="button"
              className="destructive"
              aria-busy={deleting}
              disabled={!canDelete}
              onClick={() => {
                void deleteData();
              }}
            >
              {deleting ? copy.progress : copy.label}
            </button>
          )}
        </div>
        {deletion.phase === 'failed' ? (
          <p className="popup-error" role="alert">
            {copy.error}
          </p>
        ) : null}
      </dialog>
    );

  if (section === null) return null;
  const usage = state.snapshot?.usage;
  const confirming = deletion !== null && section === 'privacy';
  const accessInBrowserUrl = embedded
    ? hostedSettingsUrl('browsers', webMonitorUrl)
    : undefined;
  const privacyInBrowserUrl = embedded
    ? hostedSettingsUrl('privacy', webMonitorUrl)
    : undefined;
  const accountInBrowserUrl = hostedSettingsUrl('account', webMonitorUrl);
  const deleteAccountControl = embedded ? (
    <HostedActionLink
      href={privacyInBrowserUrl}
      label="Manage privacy in browser"
    />
  ) : (
    <button
      ref={accountAction}
      type="button"
      className="danger"
      disabled={!state.online || deletion !== null}
      onClick={() => {
        setDeletion({ scope: 'account', phase: 'confirming' });
      }}
    >
      Delete Ventrilo data
    </button>
  );
  return (
    <main
      className="settings"
      onKeyDown={(event) => {
        if (
          event.key === 'Escape' &&
          event.currentTarget.querySelector('dialog:modal') === null &&
          !event.defaultPrevented &&
          !(
            event.target instanceof HTMLInputElement ||
            event.target instanceof HTMLTextAreaElement
          )
        ) {
          event.preventDefault();
          if (confirming && !deleting) finishDeletion();
          else navigate(null);
        }
      }}
    >
      <h1 ref={heading} tabIndex={-1}>
        Settings
      </h1>
      <nav className="settings-tabs" aria-label="Settings sections">
        {(['browsers', 'privacy', 'account'] as const).map((key) => (
          <a
            key={key}
            href={withSettings(key).href}
            aria-current={key === section ? 'page' : undefined}
            onClick={(event) => {
              if (
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              )
                return;
              event.preventDefault();
              if (key !== section) navigate(key);
            }}
          >
            {sections[key]}
          </a>
        ))}
      </nav>
      {confirming ? confirmation : null}
      <div hidden={section !== 'browsers'}>
        <BrowserSettings
          key={
            browserEditor === undefined
              ? 'browsers'
              : `${browserEditor.browser}:${String(browserEditor.requestId)}`
          }
          state={state}
          store={store}
          setupUrl={setupUrl}
          thisBrowser={thisBrowser}
          browserEditor={browserEditor}
          disconnect={
            embedded
              ? { kind: 'hosted', url: accessInBrowserUrl }
              : { kind: 'inline' }
          }
        />
        {section === 'browsers' ? (
          <ConnectedAppSettings
            available={connectedAppsAvailable}
            reconnect={store.reconnect}
            read={store.readConnectedApps}
            revocation={
              embedded
                ? { kind: 'hosted', url: accessInBrowserUrl }
                : { kind: 'inline', revoke: store.revokeConnectedApp }
            }
            setupUrl={setupUrl}
          />
        ) : null}
      </div>
      <div hidden={section !== 'privacy'}>
        <section>
          <h2 id="page-exclusions-heading">Blocked sites</h2>
          <p>
            Ventrilo will not read or act on these, in any browser on this
            account.
          </p>
          {embedded ? (
            <HostedSettingHandoff
              title="Manage blocked sites"
              description="Viewing and editing blocked sites requires Ventrilo Monitor in your browser."
              href={privacyInBrowserUrl}
              label="Manage privacy in browser"
            />
          ) : (
            <PageExclusionSettings
              online={state.online}
              local={thisBrowser !== undefined}
              editPageExclusions={store.editPageExclusions}
            />
          )}
        </section>
        {section === 'privacy' && usageAnalyticsDisabled !== true && (
          <UsageAnalytics
            key={state.online ? 'connected' : 'disconnected'}
            online={state.online}
            read={store.readUsageAnalytics}
            save={store.saveUsageAnalytics}
          />
        )}
        <section>
          <h2 ref={browserHeading} tabIndex={-1}>
            History &amp; files
          </h2>
          <p>
            Screenshots and files from your browser tasks. Anything older than
            30 days is removed automatically.
          </p>
          {files === null && (
            <>
              <div className="storage-summary">
                <strong>This browser</strong>
                <span>Usage unavailable</span>
              </div>
              <div className="unavailable-meter" aria-hidden="true" />
            </>
          )}
          {fileDetails}
          <div className="setting-row">
            <div>
              <strong>Clear files on this browser</strong>
              <p>
                Removes saved files from this browser only. Other browsers keep
                theirs.
              </p>
            </div>
            <button
              type="button"
              ref={browserAction}
              className="outline"
              disabled={
                deletion !== null ||
                savingLimit ||
                browser === undefined ||
                files === null ||
                files.file_count === 0
              }
              onClick={() => {
                if (browser === undefined) return;
                setFilesCleared(undefined);
                setDeletion({ scope: 'browser', browser, phase: 'confirming' });
              }}
            >
              Clear files
            </button>
          </div>
          {filesCleared !== undefined && filesCleared === browser ? (
            <p role="status">Files cleared on this browser.</p>
          ) : null}
          <div className="setting-row">
            <div>
              <strong>All browsers</strong>
              <p>Task history and files kept for your account</p>
            </div>
            <span>
              {usage === undefined
                ? 'Usage unavailable'
                : `${usage.chats.toLocaleString()} tasks · ${usage.images.toLocaleString()} screenshots`}
            </span>
          </div>
          <div className="setting-row">
            <div>
              <h3 ref={accountHeading} tabIndex={-1}>
                Delete Ventrilo history and files
              </h3>
              <p>
                {embedded
                  ? 'Permanently removing task history, screenshots, and saved files requires Ventrilo Monitor in your browser.'
                  : 'Permanently removes task history, screenshots, and files saved by Ventrilo and disconnects Ventrilo from your browsers.'}
              </p>
            </div>
            {deleteAccountControl}
          </div>
          {embedded || state.online || deleting ? null : (
            <p className="settings-hint">
              <button type="button" className="link" onClick={store.reconnect}>
                Reconnect
              </button>{' '}
              to manage account history and files.
            </p>
          )}
        </section>
      </div>
      <div hidden={section !== 'account'}>
        <section>
          <h2>Profile</h2>
          <div className="setting-row">
            <strong>Email address</strong>
            <span>{email ?? 'Unavailable in this view'}</span>
          </div>
        </section>
        <Appearance />
        <section>
          <h2>Session</h2>
          <div className="setting-row">
            <div>
              <strong>Sign out</strong>
              <p>
                Signs you out of Ventrilo in this browser. AI apps keep their
                access until you revoke it under Access.
              </p>
            </div>
            {signOutAction !== undefined ? (
              <form action={signOutAction} method="post">
                <button type="submit">Sign out</button>
              </form>
            ) : null}
            {signOutAction === undefined &&
            accountInBrowserUrl !== undefined ? (
              <a target="_blank" rel="noreferrer" href={accountInBrowserUrl}>
                Open in browser
              </a>
            ) : null}
          </div>
        </section>
        {accountDeletionUrl !== undefined ? (
          <section>
            <h2>Ventrilo account</h2>
            <div className="setting-row">
              <div>
                <strong>Delete Ventrilo account</strong>
                <p>
                  Delete your Ventrilo account in Ventrilo account settings. You
                  can also remove Browser Tasks history and files under Privacy
                  &amp; data.
                </p>
              </div>
              <a href={accountDeletionUrl} target="_blank" rel="noreferrer">
                Delete account
              </a>
            </div>
          </section>
        ) : null}
      </div>
    </main>
  );
}
