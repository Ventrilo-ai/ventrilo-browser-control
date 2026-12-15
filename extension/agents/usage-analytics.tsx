import { useEffect, useId, useState, type ReactElement } from 'react';
import type { UsageAnalyticsSettings } from '../../src/monitor/index.ts';
import { MonitorCapabilityUnavailable } from './client.ts';
import type { MonitorStore } from './state.ts';

const privacyPolicyUrl = 'https://ventrilo.ai/privacy-policy';

type Preference =
  | { readonly kind: 'loading' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'loaded'; readonly settings: UsageAnalyticsSettings }
  // The switch shows the requested position until the account confirms it.
  | {
      readonly kind: 'saving';
      readonly settings: UsageAnalyticsSettings;
      readonly enabled: boolean;
    };

export function UsageAnalytics({
  online,
  read,
  save,
}: {
  readonly online: boolean;
  readonly read: MonitorStore['readUsageAnalytics'];
  readonly save: MonitorStore['saveUsageAnalytics'];
}): ReactElement {
  const control = useId();
  const scope = useId();
  const signal = useId();
  const [preference, setPreference] = useState<Preference>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState('');

  useEffect(() => {
    if (!online) return;
    let current = true;
    void read().then(
      (settings) => {
        if (current) setPreference({ kind: 'loaded', settings });
      },
      (cause: unknown) => {
        if (!current) return;
        if (cause instanceof MonitorCapabilityUnavailable) {
          setPreference({ kind: 'unsupported' });
          return;
        }
        console.error(
          new Error('Usage analytics settings could not load.', { cause }),
        );
        setPreference({ kind: 'unavailable' });
      },
    );
    return () => {
      current = false;
    };
  }, [attempt, online, read]);

  const currentSettings =
    preference.kind === 'loaded' ? preference.settings : null;
  useEffect(() => {
    if (!online || currentSettings === null) return;
    let active = true;
    async function refresh(): Promise<void> {
      if (document.hidden || currentSettings === null) return;
      try {
        const next = await read();
        if (
          !active ||
          (next.enabled === currentSettings.enabled &&
            next.privacySignal === currentSettings.privacySignal &&
            next.generation === currentSettings.generation)
        )
          return;
        setPreference({ kind: 'loaded', settings: next });
        setStatus('');
      } catch (cause: unknown) {
        if (!active) return;
        if (cause instanceof MonitorCapabilityUnavailable) {
          setStatus('');
          setPreference({ kind: 'unsupported' });
          return;
        }
        console.warn(
          new Error('Usage analytics background refresh failed.', { cause }),
        );
      }
    }
    const onResume = (): void => {
      void refresh();
    };
    window.addEventListener('focus', onResume);
    document.addEventListener('visibilitychange', onResume);
    return () => {
      active = false;
      window.removeEventListener('focus', onResume);
      document.removeEventListener('visibilitychange', onResume);
    };
  }, [currentSettings, online, read]);

  function checkAgain(clearStatus = false): void {
    if (clearStatus) setStatus('');
    setPreference({ kind: 'loading' });
    setAttempt((previous) => previous + 1);
  }

  async function saveChoice(enabled: boolean): Promise<void> {
    if (
      !online ||
      preference.kind !== 'loaded' ||
      preference.settings.privacySignal
    )
      return;
    const { settings } = preference;
    setPreference({ kind: 'saving', settings, enabled });
    setStatus('Saving…');
    try {
      const saved = await save({ enabled, generation: settings.generation });
      setPreference({ kind: 'loaded', settings: saved });
      // A privacy signal can keep it off; its note explains why.
      if (saved.enabled !== enabled) setStatus('');
      else if (enabled)
        setStatus('Saved. Usage analytics is on for your account.');
      else setStatus('Saved. Usage analytics is off for your account.');
    } catch (cause) {
      if (cause instanceof MonitorCapabilityUnavailable) {
        setStatus('');
        setPreference({ kind: 'unsupported' });
        return;
      }
      console.error(
        new Error('Usage analytics change could not be confirmed.', { cause }),
      );
      setStatus('Couldn’t save your choice. Check the setting and try again.');
      checkAgain();
    }
  }

  const settings = 'settings' in preference ? preference.settings : null;
  const saving = preference.kind === 'saving';
  let message = status;
  if (!online) message = 'Reconnect the monitor to manage usage analytics.';
  else if (preference.kind === 'unsupported')
    message = 'Usage analytics settings aren’t available on this version.';
  else if (preference.kind === 'unavailable')
    message = 'Couldn’t load your usage analytics choice.';
  return (
    <section>
      <h2>Usage analytics</h2>
      <p>
        Help improve Ventrilo by sharing how you use it. This is linked to your
        account.
      </p>
      <div className="setting-row">
        <div>
          <label htmlFor={control}>Share usage analytics</label>
          <p id={scope}>
            Applies to your whole account. Turning it off stops future sharing.
            Anything already shared is kept as described in our{' '}
            <a href={privacyPolicyUrl} target="_blank" rel="noreferrer">
              Privacy Policy
            </a>
            .
          </p>
          {settings?.privacySignal === true ? (
            <p id={signal} className="usage-analytics-signal">
              Off because your browser or AI app asks not to be tracked.
            </p>
          ) : null}
        </div>
        {online && settings !== null ? (
          <input
            id={control}
            className="switch"
            type="checkbox"
            role="switch"
            aria-describedby={
              settings.privacySignal ? `${scope} ${signal}` : scope
            }
            checked={saving ? preference.enabled : settings.enabled}
            disabled={settings.privacySignal}
            aria-disabled={saving || undefined}
            aria-busy={saving || undefined}
            onChange={(event) => {
              void saveChoice(event.currentTarget.checked);
            }}
          />
        ) : null}
        {online && preference.kind === 'loading' ? <span>Loading…</span> : null}
        {online && preference.kind === 'unavailable' ? (
          <button
            type="button"
            onClick={() => {
              checkAgain(true);
            }}
          >
            Try again
          </button>
        ) : null}
      </div>
      <p className="settings-hint" role="status">
        {message}
      </p>
    </section>
  );
}
