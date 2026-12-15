import { useEffect, useRef, useState, type ReactElement } from 'react';
import {
  pageExclusionsSchema,
  pruneInvalidPageExclusions,
  type PageExclusionPolicy,
  type PageExclusionSettings as SavedExclusions,
} from '../../src/monitor/index.ts';
import {
  finishLocalPageExclusions,
  readLocalPageExclusions,
} from '../../src/sign-in/browser-identity.ts';
import type { MonitorStore } from './state.ts';

type Rules = PageExclusionPolicy['exclusions'];

export function PageExclusionSettings({
  online,
  local,
  editPageExclusions,
}: {
  readonly online: boolean;
  readonly local: boolean;
  readonly editPageExclusions: MonitorStore['editPageExclusions'];
}): ReactElement {
  const [loaded, setLoaded] = useState<SavedExclusions | null>(null);
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [previous, setPrevious] = useState<Rules | null>(null);
  const [invalid, setInvalid] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!online || loaded !== null) return;
    let open = true;
    void editPageExclusions().then(
      (result) => {
        if (!open) return;
        setLoaded(result);

        setNotice('');
      },
      () => {
        if (open)
          setNotice(
            'Couldn’t load page exclusions. Reopen Settings to try again.',
          );
      },
    );
    return () => {
      open = false;
    };
  }, [online, loaded, editPageExclusions]);

  const generation = loaded?.generation;
  useEffect(() => {
    if (!local || generation === undefined) return;
    let current = true;
    void readLocalPageExclusions(generation).then(
      (rules) => {
        if (current) setPrevious(rules);
      },
      () => {
        if (current)
          setNotice('Previous rules on this browser could not be read.');
      },
    );
    return () => {
      current = false;
    };
  }, [generation, local]);

  async function save(rules: Rules, importing = false): Promise<void> {
    if (!online || loaded === null || busy) return;
    const parsed = pageExclusionsSchema.safeParse(rules);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      setInvalid(true);
      setNotice(issue?.message ?? 'Check the format of the address.');
      input.current?.focus();
      return;
    }
    setBusy(true);
    setInvalid(false);
    setNotice('Saving exclusions…');
    try {
      const result = await editPageExclusions({
        generation: loaded.generation,
        policy: {
          revision: loaded.policy.revision,
          exclusions: parsed.data,
        },
      });
      setLoaded(result);
      setAddress('');
      if (importing) {
        const finished = await finishLocalPageExclusions(result.generation);
        if (finished) setPrevious(null);
        setNotice(
          finished
            ? 'Exclusions saved and imported.'
            : 'Account exclusions saved. Chrome couldn’t confirm the import. Local rules stay active until Chrome confirms the account list covers them. Restore any omitted previous rules and save again to finish.',
        );
      } else {
        setNotice('Exclusions saved.');
      }
    } catch {
      setNotice(
        'Couldn’t confirm the save. Reopen Settings to check the current rules.',
      );
    } finally {
      setBusy(false);
    }
  }

  const rules = loaded?.policy.exclusions;
  function unblock(field: keyof Rules, value: string): void {
    if (rules)
      void save(
        pruneInvalidPageExclusions({
          ...rules,
          [field]: rules[field].filter((entry) => entry !== value),
        }),
      );
  }
  const disabled = !online || rules === undefined || busy;
  return (
    <div className="blocked-sites">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!rules) return;
          const value = address.trim();
          const field = /^https?:\/\//iu.test(value) ? 'pages' : 'domains';
          const cleaned = pruneInvalidPageExclusions(rules);
          void save({
            ...cleaned,
            [field]: [...new Set([...cleaned[field], value])],
          });
        }}
      >
        <input
          aria-label="Site or page address"
          aria-invalid={invalid || undefined}
          aria-describedby="blocked-site-help"
          ref={input}
          value={address}
          placeholder="Add a site or page address…"
          autoComplete="off"
          spellCheck={false}
          required
          onChange={(event) => {
            setAddress(event.currentTarget.value);
            setInvalid(false);
          }}
          disabled={disabled}
        />
        <button
          className="primary"
          disabled={disabled || address.trim() === ''}
        >
          Block
        </button>
      </form>
      <p id="blocked-site-help" className="caption">
        Type a domain like example.com to block a whole site, or paste a full
        address to block one page.
      </p>
      {rules &&
        (rules.domains.length || rules.pages.length ? (
          <table>
            <thead>
              <tr>
                <th>Site or page</th>
                <th>Blocks</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {(['domains', 'pages'] as const).flatMap((field) =>
                rules[field].map((value) => (
                  <tr key={value}>
                    <td>
                      <svg
                        className="site-globe"
                        viewBox="0 0 20 20"
                        aria-hidden="true"
                        fill="none"
                        stroke="currentColor"
                      >
                        <circle cx="10" cy="10" r="8" />
                        <ellipse cx="10" cy="10" rx="3.5" ry="8" />
                        <path d="M2 10h16" />
                      </svg>
                      {value}
                    </td>
                    <td>
                      {field === 'domains'
                        ? 'Whole site and its subdomains'
                        : 'This page only'}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="icon"
                        aria-label={`Unblock ${value}`}
                        disabled={disabled}
                        onClick={() => {
                          unblock(field, value);
                        }}
                      >
                        ×
                      </button>
                    </td>
                  </tr>
                )),
              )}
            </tbody>
          </table>
        ) : (
          <p className="nothing-blocked">Nothing is blocked yet.</p>
        ))}
      {local &&
      previous &&
      rules &&
      previous.domains.length + previous.pages.length > 0 ? (
        <details>
          <summary>Previous rules on this browser</summary>
          <p>{[...previous.domains, ...previous.pages].join(', ')}</p>
          <button
            type="button"
            disabled={disabled}
            onClick={() =>
              void save(
                pruneInvalidPageExclusions({
                  domains: [
                    ...new Set([...rules.domains, ...previous.domains]),
                  ],
                  pages: [...new Set([...rules.pages, ...previous.pages])],
                }),
                true,
              )
            }
          >
            Import rules
          </button>
        </details>
      ) : null}
      <p role="status" className="settings-hint">
        {!online
          ? 'Reconnect the monitor to manage blocked sites.'
          : notice || (rules === undefined ? 'Loading blocked sites…' : '')}
      </p>
    </div>
  );
}
