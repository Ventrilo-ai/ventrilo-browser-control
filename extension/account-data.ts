/** Durable account connection state. Deleting content never changes disclosure consent. */
import { z } from 'zod';
import {
  bridgeRoutingTokenFormatSchema,
  bridgeRoutingTokenMaxLength,
  deletedAccountsBatchLimit,
} from '../src/browser-bridge/index.ts';

const routingTokenFieldSchema = z
  .string()
  .min(1)
  .max(bridgeRoutingTokenMaxLength)
  .optional();

// Tolerate future additive fields on persisted entries so rollbacks never lose state.
const accountStateSchema = z.discriminatedUnion('state', [
  z.looseObject({
    state: z.literal('enabled'),
    generation: z.uuid(),
    routingToken: routingTokenFieldSchema,
  }),
  z.looseObject({
    state: z.literal('deleting'),
    routingToken: routingTokenFieldSchema,
  }),
  z.looseObject({ state: z.literal('disabled') }),
]);
const accountsSchema = z.record(z.string().min(1).max(128), accountStateSchema);
export type AccountStates = z.infer<typeof accountsSchema>;

/** Composition serializes these operations and waits for pending file commits before erasure. */
export interface AccountDataStorage {
  read(): Promise<unknown>;
  write(accounts: AccountStates): Promise<void>;
  removeFiles(account: string): Promise<void>;
}
export interface AccountGeneration {
  readonly account: string;
  readonly generation: string;
  readonly routingToken?: string | undefined;
}

async function readAccounts(
  storage: AccountDataStorage,
): Promise<AccountStates> {
  const value = await storage.read();
  return value === undefined ? {} : accountsSchema.parse(value);
}

/** Older local settings have no recorded owner. Only a sole known account can constrain import. */
export async function soleKnownAccount(
  storage: AccountDataStorage,
): Promise<string | null> {
  const accounts = Object.keys(await readAccounts(storage));
  return accounts.length === 1 ? (accounts[0] ?? null) : null;
}

/** A previously accepted account can migrate to automatic recovery. */
export async function hasEnabledAccount(
  storage: AccountDataStorage,
): Promise<boolean> {
  return Object.values(await readAccounts(storage)).some(
    (account) => account.state === 'enabled',
  );
}

/** Persist the intent before erasing, so termination can only leave resumable work. */
export async function eraseAccountData(
  storage: AccountDataStorage,
  account: string,
): Promise<void> {
  const accounts = await readAccounts(storage);
  await storage.write({ ...accounts, [account]: { state: 'deleting' } });
  await storage.removeFiles(account);
  await storage.write({ ...accounts, [account]: { state: 'disabled' } });
}

/** Complete interrupted deletions before any connection can become usable. */
export async function resumeAccountCleanup(
  storage: AccountDataStorage,
): Promise<void> {
  const accounts = await readAccounts(storage);
  for (const [account, entry] of Object.entries(accounts)) {
    if (entry.state === 'deleting') await eraseAccountData(storage, account);
  }
}

/** Read deletion confirmations without mutating or blocking local account transitions. */
export async function checkDeletedAccounts(
  storage: AccountDataStorage,
  check: (accounts: readonly string[]) => Promise<unknown>,
): Promise<{
  readonly deleted: readonly string[];
  readonly unavailable: readonly string[];
}> {
  const stored = await readAccounts(storage);
  // Query each non-disabled account using its rotatable signed routing token,
  // then map server replies back to the immutable local account owner key.
  const queryTokens: string[] = [];
  const tokenToAccounts = new Map<string, string[]>();
  for (const [account, entry] of Object.entries(stored)) {
    if (entry.state === 'disabled') continue;
    const token =
      entry.routingToken !== undefined &&
      bridgeRoutingTokenFormatSchema.safeParse(entry.routingToken).success
        ? entry.routingToken
        : undefined;
    if (token === undefined) continue;
    const owners = tokenToAccounts.get(token);
    if (owners === undefined) {
      tokenToAccounts.set(token, [account]);
      queryTokens.push(token);
    } else {
      owners.push(account);
    }
  }
  const confirmed = new Set<string>();
  const unavailableAccounts = new Set<string>();
  for (
    let offset = 0;
    offset < queryTokens.length;
    offset += deletedAccountsBatchLimit
  ) {
    const asked = queryTokens.slice(offset, offset + deletedAccountsBatchLimit);
    const { deleted, unavailable } = z
      .object({
        deleted: z.array(z.string()).max(deletedAccountsBatchLimit),
        unavailable: z.array(z.string()).max(deletedAccountsBatchLimit),
      })
      .parse(await check(asked));
    const askedSet = new Set(asked);
    const deletedSet = new Set(deleted);
    if (
      deleted.some((token) => !askedSet.has(token)) ||
      unavailable.some((token) => !askedSet.has(token) || deletedSet.has(token))
    )
      throw new Error(
        'Deletion named an account this profile did not ask about.',
      );
    for (const token of deleted) {
      for (const account of tokenToAccounts.get(token) ?? [])
        confirmed.add(account);
    }
    for (const token of unavailable) {
      for (const account of tokenToAccounts.get(token) ?? [])
        unavailableAccounts.add(account);
    }
  }
  return { deleted: [...confirmed], unavailable: [...unavailableAccounts] };
}

/** Composition queues confirmed erasure and rechecks local ownership after the remote read. */
export async function eraseDeletedAccounts(
  storage: AccountDataStorage,
  confirmed: readonly string[],
): Promise<void> {
  const accounts = await readAccounts(storage);
  const failures: unknown[] = [];
  for (const account of new Set(confirmed)) {
    if (
      !Object.hasOwn(accounts, account) ||
      accounts[account]?.state === 'disabled'
    )
      continue;
    try {
      await eraseAccountData(storage, account);
    } catch (cause) {
      failures.push(cause);
    }
  }
  if (failures.length > 0)
    throw new AggregateError(failures, 'Local account erasure did not finish.');
}

/** A changed store generation erases only that account and requires a later explicit reconnect. */
export async function prepareAccountConnection(
  storage: AccountDataStorage,
  current: AccountGeneration,
  explicit: boolean,
): Promise<boolean> {
  const accounts = await readAccounts(storage);
  const previous = accounts[current.account];
  if (
    previous?.state === 'deleting' ||
    (previous?.state === 'enabled' &&
      previous.generation !== current.generation)
  ) {
    await eraseAccountData(storage, current.account);
    return false;
  }
  if (previous?.state === 'disabled' && !explicit) return false;
  const routingToken =
    current.routingToken ??
    (previous?.state === 'enabled' ? previous.routingToken : undefined);
  await storage.write({
    ...accounts,
    [current.account]: {
      ...previous,
      state: 'enabled',
      generation: current.generation,
      ...(routingToken === undefined ? {} : { routingToken }),
    },
  });
  return true;
}
