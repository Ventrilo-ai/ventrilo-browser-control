import {
  urlExclusionCheckRequestSchema,
  urlExclusionCheckResponseSchema,
} from './messages.ts';

/**
 * Memoized, fail-closed Blocked Sites check for one isolated-world operation
 * backed by a service-worker grant nonce. Returns `true` (excluded) when the
 * URL is not HTTP(S), the grant nonce is invalid, or the service worker
 * rejects/fails.
 */
export function createUrlExclusionChecker(
  nonce: string,
): (url: string) => Promise<boolean> {
  const memo = new Map<string, Promise<boolean>>();
  return (url: string): Promise<boolean> => {
    const existing = memo.get(url);
    if (existing !== undefined) return existing;
    const pending = checkUrlExcludedOnce(nonce, url);
    memo.set(url, pending);
    return pending;
  };
}

async function checkUrlExcludedOnce(
  nonce: string,
  url: string,
): Promise<boolean> {
  const request = urlExclusionCheckRequestSchema.safeParse({
    type: 'capture-url-exclusion-check',
    nonce,
    url,
  });
  if (!request.success) return true;
  if (
    typeof chrome === 'undefined' ||
    typeof chrome.runtime.sendMessage !== 'function'
  )
    return true;
  let reply: unknown;
  try {
    reply = await chrome.runtime.sendMessage<typeof request.data, unknown>(
      request.data,
    );
  } catch {
    return true;
  }
  const response = urlExclusionCheckResponseSchema.safeParse(reply);
  return !response.success || !response.data.ok || response.data.excluded;
}
