import { monitorBrowserSchema } from '../../src/monitor/index.ts';

// Selection stays in the fragment so history writes change neither the path
// nor query. This is also permitted in inherited-origin about:blank documents.
// An empty #chat= means grid. Older links may add `worker=`; it is ignored, so
// they open the main task.
export function requestedChat(): string | null {
  const fragment = new URLSearchParams(new URL(location.href).hash.slice(1));
  const chat = fragment.get('chat');
  return chat === '' ? null : chat;
}

/** The toolbar's profile is a display preference, never access authority. */
export function requestedBrowser(): string | undefined {
  const fragment = new URLSearchParams(new URL(location.href).hash.slice(1));
  const value = monitorBrowserSchema.shape.id.safeParse(
    fragment.get('browser'),
  );
  return value.data;
}

export type SettingsSection = 'browsers' | 'privacy' | 'account';

export function settingsSection(): SettingsSection | null {
  const url = new URL(location.href);
  const section =
    new URLSearchParams(url.hash.slice(1)).get('section') ??
    url.searchParams.get('settings');
  if (section === 'browsers' || section === 'privacy' || section === 'account')
    return section;
  return null;
}

export function withSettings(
  section: SettingsSection | null,
  base = location.href,
): URL {
  const url = new URL(base);
  url.searchParams.delete('settings');
  const fragment = new URLSearchParams(url.hash.slice(1));
  fragment.delete('settings');
  if (section === null) fragment.delete('section');
  else fragment.set('section', section);
  url.hash = fragment.toString();
  return url;
}

/** Parse a credential-free HTTPS URL with a real (non-opaque) origin. */
export function parseHttpsUrl(raw: string): URL | null {
  const url = URL.parse(raw);
  return url?.protocol === 'https:' &&
    url.origin !== 'null' &&
    url.username === '' &&
    url.password === ''
    ? url
    : null;
}

/**
 * Build a hosted Monitor Settings URL using `?settings=<section>` so deep links
 * survive `/signin?return=...` redirects when the browser session is signed out.
 */
export function hostedSettingsUrl(
  section: SettingsSection,
  base: string | undefined,
): string | undefined {
  if (base === undefined) return undefined;
  const url = parseHttpsUrl(base);
  if (url === null) return undefined;
  url.hash = '';
  url.searchParams.set('settings', section);
  return url.href;
}

export function requestedBrowserSettings(): {
  readonly browser: string | undefined;
} | null {
  const fragment = new URLSearchParams(location.hash.slice(1));
  // Old extension builds can still open a retired install prompt.
  if (fragment.get('settings') !== 'browsers' || fragment.get('setup') === '1')
    return null;
  return { browser: requestedBrowser() };
}

export function withChat(chat: string | null, base = location.href): URL {
  const url = new URL(base);
  const browser = new URLSearchParams(url.hash.slice(1)).get('browser');
  const fragment = new URLSearchParams({ chat: chat ?? '' });
  if (browser !== null) fragment.set('browser', browser);
  url.hash = fragment.toString();
  return url;
}
