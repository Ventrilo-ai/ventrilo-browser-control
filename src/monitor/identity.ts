/** Activity grouping is account scoped; this key is not an authorization token. */
export async function activityKey(
  account: string,
  activity: string,
): Promise<string> {
  const bytes = new TextEncoder().encode(
    JSON.stringify([account, 'activity', activity]),
  );
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest).subarray(0, 16), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}
