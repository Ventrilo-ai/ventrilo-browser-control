export const appAuthorizePath = '/authorize';
// The OAuth provider retains an unused authorization code for ten minutes.
export const appConnectionWaitMs = 10 * 60_000;

/**
 * Return an absolute URL on the configured origin. Keep the origin attached
 * because a normalized path can start with two slashes.
 */
export function signInReturn(value: string | null, origin: string): string {
  const fallback = `${origin}/monitor/`;
  if (value?.startsWith('/') !== true) return fallback;
  for (let index = 0; index < value.length; index += 1)
    if (value.charCodeAt(index) <= 0x20 || value[index] === '\\')
      return fallback;
  const url = URL.parse(value, origin);
  return url?.origin === origin
    ? `${origin}${url.pathname}${url.search}`
    : fallback;
}
