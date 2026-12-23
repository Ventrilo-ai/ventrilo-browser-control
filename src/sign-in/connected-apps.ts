import type {
  GrantSummary,
  OAuthHelpers,
} from '@cloudflare/workers-oauth-provider';
import { z } from 'zod';

import type { ConnectedApp } from '../monitor/index.ts';

// A full page can cost a KV list, one read per grant, a per-grant legacy
// registration lookup, and an account-state read. Keep the scan within the
// provider's expected Worker subrequest budget.
const grantPageSize = 32;
const grantPageLimit = 14;

const appMetadataSchema = z.object({
  name: z.string(),
  redirectHost: z.string().min(1),
  publisherHost: z.string().min(1).nullable(),
  exchangeTracked: z.boolean().optional(),
});
export type ConnectedAppMetadata = z.infer<typeof appMetadataSchema>;

export interface AppGrantState {
  readonly id: string;
  readonly revoked: boolean;
  readonly lastUsedAt: number | null;
}

export interface ConnectedAppCheck {
  readonly includeRecent: boolean;
  readonly trackedIds: readonly string[];
  readonly legacyIds: readonly string[];
}

/** Snapshots the name and domains shown at consent. */
export function connectedAppMetadata(
  name: string,
  redirectHost: string,
  publisherHost: string | undefined,
): ConnectedAppMetadata {
  return {
    name,
    redirectHost,
    publisherHost: publisherHost ?? null,
    exchangeTracked: true,
  };
}

async function* activeGrantPages(
  oauth: Pick<OAuthHelpers, 'listUserGrants'>,
  account: string,
): AsyncGenerator<GrantSummary[]> {
  const now = Math.floor(Date.now() / 1000);
  let cursor: string | undefined;
  for (let page = 0; page < grantPageLimit; page += 1) {
    const batch = await oauth.listUserGrants(account, {
      limit: grantPageSize,
      ...(cursor === undefined ? {} : { cursor }),
    });
    yield batch.items.filter(
      (grant) =>
        grant.userId === account &&
        (grant.expiresAt === undefined || grant.expiresAt > now),
    );
    if (batch.cursor === undefined) return;
    if (batch.cursor === cursor)
      throw new Error(
        'The connected apps list could not advance to the next page.',
      );
    cursor = batch.cursor;
  }
  throw new Error('This account exceeds the connected apps request limit.');
}

async function registeredName(
  oauth: Pick<OAuthHelpers, 'lookupClient'>,
  clientId: string,
): Promise<string | null> {
  try {
    const registration = await oauth.lookupClient(clientId);
    return displayLabel(registration?.clientName);
  } catch (cause) {
    console.warn(
      new Error('An AI app registration could not be read.', { cause }),
    );
    return null;
  }
}

function displayLabel(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? null : trimmed;
}

async function appFromGrant(
  oauth: Pick<OAuthHelpers, 'lookupClient'>,
  grant: GrantSummary,
  state: AppGrantState | undefined,
  exchanged = false,
): Promise<ConnectedApp> {
  const snapshot = appMetadataSchema.safeParse(grant.metadata).data;
  const clientUrl = URL.parse(grant.clientId);
  const publisherHost =
    snapshot?.publisherHost ??
    (clientUrl?.protocol === 'https:' ? clientUrl.hostname : null);
  const redirectHost =
    snapshot?.redirectHost ??
    (grant.redirectUri === undefined
      ? null
      : displayLabel(URL.parse(grant.redirectUri)?.hostname));
  // An HTTPS client ID already supplies the publisher's domain. The history
  // page does not fetch current metadata from that external publisher.
  const name =
    snapshot === undefined && publisherHost === null
      ? await registeredName(oauth, grant.clientId)
      : displayLabel(snapshot?.name);
  return {
    id: grant.id,
    name: name === grant.clientId ? null : name,
    redirectHost,
    publisherHost,
    connectedAt: grant.createdAt * 1000,
    lastUsedAt: state?.lastUsedAt ?? null,
    ...(exchanged ? { exchanged: true } : {}),
    revoked: state?.revoked ?? false,
  };
}

/** Lists provider grants, including those with revocation cleanup pending. */
export async function readConnectedApps(
  oauth: Pick<OAuthHelpers, 'listUserGrants' | 'lookupClient'>,
  account: string,
  readStates: (ids: readonly string[]) => Promise<readonly AppGrantState[]>,
  history: readonly ConnectedApp[] = [],
  readExchanged?: (ids: readonly string[]) => Promise<ReadonlySet<string>>,
): Promise<{ apps: ConnectedApp[] }> {
  const apps: ConnectedApp[] = [];
  for await (const grants of activeGrantPages(oauth, account)) {
    if (grants.length === 0) continue;
    const ids = grants.map(({ id }) => id);
    const [states, exchangedIds] = await Promise.all([
      readStates(ids),
      readExchanged === undefined
        ? Promise.resolve(new Set<string>())
        : readExchanged(ids),
    ]);
    const statesById = new Map(states.map((state) => [state.id, state]));
    const entries = await Promise.all(
      grants.map((grant) =>
        appFromGrant(
          oauth,
          grant,
          statesById.get(grant.id),
          grant.expiresAt !== undefined || exchangedIds.has(grant.id),
        ),
      ),
    );
    apps.push(...entries);
  }
  const activeIds = new Set(apps.map((app) => app.id));
  apps.push(...history.filter((app) => !activeIds.has(app.id)));
  apps.sort(
    (a, b) => b.connectedAt - a.connectedAt || a.id.localeCompare(b.id),
  );
  return { apps };
}

/** Confirms the requested grant belongs to the signed-in account. */
export async function findAccountAppGrant(
  oauth: Pick<OAuthHelpers, 'listUserGrants' | 'lookupClient'>,
  account: string,
  id: string,
): Promise<
  | { app: ConnectedApp; metadata: unknown; needsExchangeProof: boolean }
  | undefined
> {
  for await (const grants of activeGrantPages(oauth, account)) {
    const grant = grants.find((grant) => grant.id === id);
    if (grant !== undefined) {
      return {
        app: await appFromGrant(oauth, grant, undefined),
        metadata: grant.metadata,
        needsExchangeProof: requiresExchangeProof(grant),
      };
    }
  }
  return undefined;
}

function requiresExchangeProof(grant: GrantSummary): boolean {
  // The provider leaves expiresAt undefined until an authorization code is
  // exchanged, so a defined expiry proves the grant has been used.
  if (grant.expiresAt !== undefined) return false;
  return (
    appMetadataSchema.safeParse(grant.metadata).data?.exchangeTracked === true
  );
}

/** Reports whether the account already has an active connected AI app grant. */
export async function hasActiveConnectedApp(
  oauth: Pick<OAuthHelpers, 'listUserGrants'>,
  account: string,
  checkGrants: (check: ConnectedAppCheck) => Promise<boolean>,
): Promise<boolean> {
  if (
    await checkGrants({
      includeRecent: true,
      trackedIds: [],
      legacyIds: [],
    })
  )
    return true;
  for await (const grants of activeGrantPages(oauth, account)) {
    if (grants.length === 0) continue;
    const trackedIds: string[] = [];
    const legacyIds: string[] = [];
    for (const grant of grants) {
      if (requiresExchangeProof(grant)) trackedIds.push(grant.id);
      else legacyIds.push(grant.id);
    }
    if (
      await checkGrants({
        includeRecent: false,
        trackedIds,
        legacyIds,
      })
    )
      return true;
  }
  return false;
}
