import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';

/** Revoke an account's grants within the caller's finite cleanup budget. */
export async function revokeAccountGrants(
  oauth: Pick<OAuthHelpers, 'listUserGrants' | 'revokeGrant'>,
  account: string,
  deadline: number,
  checkBudget?: () => void,
): Promise<void> {
  let cursor: string | undefined;
  do {
    if (performance.now() >= deadline)
      throw new Error('Account grant revocation exceeded its deadline.');
    checkBudget?.();
    const page = await oauth.listUserGrants(account, {
      limit: 100,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const grant of page.items) {
      if (performance.now() >= deadline)
        throw new Error('Account grant revocation exceeded its deadline.');
      checkBudget?.();
      await oauth.revokeGrant(grant.id, account);
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
}

/** The provider callback and its settled response belong to one issuance request. */
export function createTokenIssuance(
  isDeleted: (account: string) => Promise<boolean>,
  oauth: Pick<OAuthHelpers, 'revokeGrant'>,
): {
  capture(account: string, grant: string): void;
  finish(): Promise<boolean>;
} {
  const pending: {
    readonly account: string;
    readonly grant: string;
  }[] = [];
  return {
    capture(account, grant) {
      pending.push({ account, grant });
    },
    async finish() {
      let deleted = false;
      for (const entry of pending) {
        if (await isDeleted(entry.account)) {
          // The grant may already be gone; its token prefix must still be erased.
          await oauth.revokeGrant(entry.grant, entry.account);
          deleted = true;
        }
      }
      return deleted;
    },
  };
}

/** The combined provider must dispatch token POSTs through their own issuance scope. */
export function unscopedTokenIssuance(): never {
  throw new Error('Token issuance requires a request-scoped handler.');
}
