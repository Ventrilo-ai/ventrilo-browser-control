import { z } from 'zod';
import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { accountSessionsKey, termsKeys, type SessionStore } from './session.ts';
import { revokeAccountGrants } from './token-issuance.ts';

export interface CredentialCleanupCheckpoint {
  read(): Promise<unknown>;
  write(position: unknown): Promise<void>;
  clear(): Promise<void>;
}

const accountDeletionRequestSchema = z.strictObject({
  userID: z.string().min(1).max(128),
  firebaseProjectId: z.string().min(1),
});

const deletionResponseHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

/** Handle a private service-binding account-deletion request, enforcing Firebase project match. */
export async function handleAccountDeletionRequest(
  request: Request,
  expectedFirebaseProjectId: string,
  readBody: (request: Request) => Promise<unknown>,
  erase: (userID: string) => Promise<void>,
): Promise<Response> {
  if (request.method !== 'POST')
    return new Response(null, {
      status: 405,
      headers: deletionResponseHeaders,
    });
  let raw: unknown;
  try {
    raw = await readBody(request);
  } catch {
    return new Response('Invalid account deletion request.', {
      status: 400,
      headers: deletionResponseHeaders,
    });
  }
  const parsed = accountDeletionRequestSchema.safeParse(raw);
  if (!parsed.success)
    return new Response('Invalid account deletion request.', {
      status: 400,
      headers: deletionResponseHeaders,
    });
  if (parsed.data.firebaseProjectId !== expectedFirebaseProjectId)
    return new Response('Firebase project mismatch.', {
      status: 403,
      headers: deletionResponseHeaders,
    });
  await erase(parsed.data.userID);
  return Response.json({ deleted: true }, { headers: deletionResponseHeaders });
}

const phases = ['tokens', 'sessions', 'consent', 'terms', 'apps'] as const;
const positionSchema = z.strictObject({
  phase: z.enum(phases),
  cursor: z.string().max(2048).optional(),
  lastName: z.string().max(512).optional(),
});
const ownerSchema = z.object({ account: z.string().min(1).max(128) });
type CleanupPosition = z.infer<typeof positionSchema>;
type RecordPhase = Exclude<CleanupPosition['phase'], 'terms' | 'apps'>;
type ListedCredential = Awaited<
  ReturnType<SessionStore['list']>
>['keys'][number];

function credentialPrefix(phase: RecordPhase, account: string): string {
  switch (phase) {
    case 'tokens':
      return `token:${account}:`;
    case 'sessions':
      return 'ventrilo-session:';
    case 'consent':
      return 'ventrilo-consent-account:';
  }
}

function ownsCredential(
  account: string,
  phase: RecordPhase,
  prefix: string,
  { name, metadata }: ListedCredential,
  value: string | null | undefined,
): boolean {
  // workers-oauth-provider 1.2.4 may leave tokens after their grant was removed.
  // Its grant/token IDs contain no colons; Firebase UIDs may contain them.
  if (phase === 'tokens')
    return /^[^:]+:[^:]+$/u.test(name.slice(prefix.length));
  const owner = ownerSchema.safeParse(metadata);
  if (owner.success) return owner.data.account === account;
  if (value === undefined)
    throw new Error('Credential lookup omitted a requested record.');
  if (value === null) return false;
  if (phase === 'consent') return value === account;
  try {
    const parsed = ownerSchema.safeParse(JSON.parse(value));
    if (parsed.success) return parsed.data.account === account;
  } catch {
    // Fall through to skip corrupt legacy session records.
  }
  console.warn(
    'Skipping corrupt legacy session record during account deletion.',
  );
  return false;
}

/** Bounded erasure of current and legacy credentials, after execution is fenced. */
export async function eraseAccountCredentials(
  store: SessionStore,
  oauth: Pick<OAuthHelpers, 'listUserGrants' | 'revokeGrant'>,
  account: string,
  checkpoint: CredentialCleanupCheckpoint,
  readRecords: (
    keys: readonly string[],
  ) => Promise<ReadonlyMap<string, string | null>>,
): Promise<void> {
  const deadline = performance.now() + 25_000;
  let operations = 0;
  function checkBudget(): void {
    if (performance.now() >= deadline)
      throw new Error('Account credential cleanup exceeded its deadline.');
    // Leave headroom for OAuth's own KV work, the checkpoint and the caller.
    if (++operations > 500)
      throw new Error(
        'Account credential cleanup exhausted its operation budget.',
      );
  }
  const saved = await checkpoint.read();
  let position: CleanupPosition =
    saved === null ? { phase: 'tokens' } : positionSchema.parse(saved);
  const initial = JSON.stringify(position);
  async function erasePage(
    keys: readonly ListedCredential[],
    phase: RecordPhase,
    prefix: string,
  ): Promise<void> {
    const pending = keys.filter(
      ({ name }) => position.lastName === undefined || name > position.lastName,
    );
    for (let offset = 0; offset < pending.length; offset += 100) {
      const batch = pending.slice(offset, offset + 100);
      const needed = batch.filter(
        ({ metadata }) =>
          phase !== 'tokens' && !ownerSchema.safeParse(metadata).success,
      );
      let values: ReadonlyMap<string, string | null> = new Map();
      if (needed.length > 0) {
        checkBudget();
        values = await readRecords(needed.map(({ name }) => name));
      }
      for (const record of batch) {
        if (
          ownsCredential(
            account,
            phase,
            prefix,
            record,
            values.get(record.name),
          )
        ) {
          checkBudget();
          await store.delete(record.name);
        }
        position = { ...position, lastName: record.name };
      }
    }
  }
  async function eraseTerms(): Promise<void> {
    for (const key of termsKeys(account)) {
      checkBudget();
      await store.delete(key);
    }
  }
  try {
    await revokeAccountGrants(oauth, account, deadline, checkBudget);
    while (position.phase !== 'apps') {
      if (position.phase === 'terms') {
        await eraseTerms();
        position = { phase: 'apps' };
        continue;
      }
      const phase = position.phase;
      const prefix = credentialPrefix(phase, account);
      checkBudget();
      const page = await store.list({
        prefix,
        limit: 1000,
        ...(position.cursor === undefined ? {} : { cursor: position.cursor }),
      });
      await erasePage(page.keys, phase, prefix);
      if (page.list_complete === false && !page.cursor)
        throw new Error('Account credential listing returned no continuation.');
      position =
        page.list_complete === false ||
        (page.list_complete === undefined && page.cursor !== undefined)
          ? { phase, cursor: page.cursor }
          : { phase: phases[phases.indexOf(phase) + 1] ?? 'apps' };
    }
    checkBudget();
    await store.delete(`ventrilo-apps:${account}`);
    checkBudget();
    await store.delete(accountSessionsKey(account));
    await checkpoint.clear();
  } catch (cause) {
    if (JSON.stringify(position) !== initial) {
      try {
        await checkpoint.write(position);
      } catch (checkpointError) {
        throw new AggregateError(
          [cause, checkpointError],
          'Credential cleanup failed and its checkpoint could not be advanced.',
          { cause: checkpointError },
        );
      }
    }
    throw cause;
  }
}
