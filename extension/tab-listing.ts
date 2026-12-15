import type { Tabs } from '../src/browser-bridge/index.ts';

const maxDisplayUrlLength = 2048;

function isAddressTitle(title: string, address: URL): boolean {
  // Chrome's fallback can omit the scheme and www., and format the address for display.
  const unwrapped = title.replace(/^\u202a(.*)\u202c$/u, '$1');
  const hasScheme = /^https?:\/\//iu.test(unwrapped);
  const displayed = URL.parse(
    hasScheme ? unwrapped : `${address.protocol}//${unwrapped}`,
  );
  if (
    displayed?.protocol !== address.protocol ||
    (!hasScheme && (displayed.username !== '' || displayed.password !== '')) ||
    (displayed.host !== address.host &&
      `www.${displayed.host}` !== address.host)
  )
    return false;
  if (displayed.pathname === address.pathname) return true;

  // Chrome may elide the middle while retaining the query or fragment at the end.
  const text = displayed.pathname + displayed.search + displayed.hash;
  const full = address.pathname + address.search + address.hash;
  if (text.length >= full.length) return false;
  for (const gap of text.matchAll(/\.\.\./gu)) {
    if (
      full.startsWith(text.slice(0, gap.index)) &&
      full.endsWith(text.slice(gap.index + gap[0].length))
    )
      return true;
  }
  return false;
}

export interface ListedTabSource {
  readonly title?: string | undefined;
  readonly url?: string | undefined;
  readonly discarded?: boolean | undefined;
  readonly frozen?: boolean | undefined;
}

export interface DescribeListedTabOptions {
  readonly includeState?: boolean;
}

/** Present Chrome tab metadata for browser discovery. */
export function describeListedTab(
  tab: number,
  source: ListedTabSource,
  options?: DescribeListedTabOptions,
): Tabs[number] {
  const address = source.url ?? '';
  const parsed = URL.parse(address);
  if (parsed === null || !['http:', 'https:'].includes(parsed.protocol))
    return { tab, title: 'Page address unavailable', url: '' };

  // Chrome can use the address as the title. Keep it within the same display rules.
  let url = parsed.origin + parsed.pathname;
  if (url.length > maxDisplayUrlLength) url = parsed.origin;
  if (url.length > maxDisplayUrlLength) url = '';
  const title = source.title ?? '';
  const repeatsAddress =
    title.includes(address) || isAddressTitle(title, parsed);
  const describedTitle = repeatsAddress ? url : title;
  if (options?.includeState === true) {
    if (source.discarded === true)
      return { tab, title: describedTitle, url, state: 'discarded' };
    if (source.frozen === true)
      return { tab, title: describedTitle, url, state: 'frozen' };
  }
  return { tab, title: describedTitle, url };
}
