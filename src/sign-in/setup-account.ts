export const setupAccountHeader = 'X-Ventrilo-Setup-Account';
export const setupAccountMeta = 'ventrilo-setup-account';

/** Correlates a signed-in page with later requests. The cookie still authenticates. */
export async function setupAccountStamp(account: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`ventrilo:setup-account:${account}`),
  );
  return Buffer.from(digest).toString('hex');
}

/** Rejects a page whose account differs from the current authenticated one. */
export async function isSetupAccountCurrent(
  request: Request,
  account: string,
): Promise<boolean> {
  const stamp = request.headers.get(setupAccountHeader);
  return stamp !== null && stamp === (await setupAccountStamp(account));
}
