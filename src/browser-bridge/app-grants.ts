import type { DurableObjectNamespace } from '@cloudflare/workers-types/index.ts';
import { z } from 'zod';
import { connectedAppSchema, type ConnectedApp } from '../monitor/index.ts';
import { monitorError, readMonitorBody } from './monitor.ts';
import {
  sessionBindingSchema,
  sessionRequired,
  type SessionBinding,
} from './session.ts';

// This route is reachable only through the account Durable Object binding.
export const appGrantPath = '/app-grants';
const readBatchSize = 100;
const grantIdMaxLength = 128;
const requestBytes = readBatchSize * grantIdMaxLength * 6 + 2048;
const usageIntervalMs = 60_000;
const onboardingLifetimeMs = 5 * 60_000;
const onboardingKey = 'ai-app-grant:onboarding';
const onboardingReceipts = z.record(z.string(), z.int());
// Cover Workers KV's documented 60-second eventual-consistency and
// negative-lookup cache window after a code exchange commits, and cover the
// 10-minute authorization-code / waiting-tab lifetime for overlapping handoffs.
const recentExchangeLifetimeMs = 2 * 60_000;
const onboardingArbitrationMs = 10 * 60_000;
export const appConnectionsRevisionKey = 'ai-app-grant:connections-revision';
const recentExchangesKey = 'ai-app-grant:recent-exchanges';
const grantIdSchema = z
  .string()
  .min(1)
  .max(grantIdMaxLength)
  .refine((id) => !id.includes(':'));
const recentExchangesSchema = z.record(grantIdSchema, z.int());
const grantActorSchema = z.union([
  z.strictObject({ session: sessionBindingSchema }),
  z.strictObject({ grantId: grantIdSchema }),
]);
const requestSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('history') }),
  z.strictObject({
    kind: z.literal('has-connected-app'),
    includeRecent: z.boolean(),
    trackedIds: z.array(grantIdSchema).max(readBatchSize),
    legacyIds: z.array(grantIdSchema).max(readBatchSize),
  }),
  z.strictObject({
    kind: z.literal('record-exchange'),
    id: grantIdSchema,
    onboarding: z
      .strictObject({
        attempt: z.uuid(),
        session: z.hash('sha256'),
      })
      .optional(),
  }),
  z.strictObject({
    kind: z.enum(['check-onboarding', 'record-onboarding']),
    attempt: z.uuid(),
    session: z.hash('sha256'),
  }),
  z.strictObject({
    kind: z.literal('read'),
    ids: z.array(grantIdSchema).max(readBatchSize),
  }),
  z.strictObject({
    kind: z.literal('read-exchanged'),
    ids: z.array(grantIdSchema).max(readBatchSize),
  }),
  z.strictObject({
    kind: z.literal('allow'),
    id: grantIdSchema,
    recordUse: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('revoke'),
    id: grantIdSchema,
    actor: grantActorSchema,
    app: connectedAppSchema.optional(),
  }),
]);
const stateSchema = z.strictObject({
  revoked: z.boolean(),
  lastUsedAt: z.int().nonnegative().nullable(),
});
const statesSchema = z.array(stateSchema.extend({ id: grantIdSchema }));
const exchangedIdsSchema = z.strictObject({ ids: z.array(grantIdSchema) });
type GrantState = z.infer<typeof stateSchema>;
type NamedGrantState = Readonly<z.infer<typeof statesSchema.element>>;

function requestAppGrant(
  namespace: DurableObjectNamespace,
  account: string,
  input: z.infer<typeof requestSchema>,
  optOut = false,
) {
  return namespace.getByName(account).fetch(`https://browser${appGrantPath}`, {
    method: 'POST',
    headers: {
      'X-Ventrilo-Owner': account,
      'Content-Type': 'application/json',
      ...(optOut ? { DNT: '1' } : {}),
    },
    body: JSON.stringify(input),
  });
}

export async function readAppGrantStates(
  namespace: DurableObjectNamespace,
  account: string,
  ids: readonly string[],
): Promise<readonly NamedGrantState[]> {
  const states: NamedGrantState[] = [];
  for (let offset = 0; offset < ids.length; offset += readBatchSize) {
    const response = await requestAppGrant(namespace, account, {
      kind: 'read',
      ids: ids.slice(offset, offset + readBatchSize),
    });
    if (!response.ok) throw new Error('AI app access could not be listed.');
    states.push(...statesSchema.parse(await response.json()));
  }
  return states;
}

export async function readExchangedAppGrants(
  namespace: DurableObjectNamespace,
  account: string,
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  const exchanged = new Set<string>();
  for (let offset = 0; offset < ids.length; offset += readBatchSize) {
    const response = await requestAppGrant(namespace, account, {
      kind: 'read-exchanged',
      ids: ids.slice(offset, offset + readBatchSize),
    });
    if (response.status === 400 || response.status === 410) return exchanged;
    if (!response.ok)
      throw new Error('AI app exchange state could not be read.');
    for (const id of exchangedIdsSchema.parse(await response.json()).ids)
      exchanged.add(id);
  }
  return exchanged;
}

export async function readRevokedApps(
  namespace: DurableObjectNamespace,
  account: string,
): Promise<readonly ConnectedApp[]> {
  const response = await requestAppGrant(namespace, account, {
    kind: 'history',
  });
  if (!response.ok) throw new Error('Revoked apps could not be listed.');
  return connectedAppSchema.array().parse(await response.json());
}

export async function appOnboardingReceipt(
  namespace: DurableObjectNamespace,
  account: string,
  session: string,
  attempt: string,
  kind: 'check-onboarding' | 'record-onboarding',
): Promise<boolean> {
  const response = await requestAppGrant(namespace, account, {
    kind,
    attempt,
    session,
  });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error('AI app onboarding could not be checked.');
  return true;
}

export async function allowAppGrant(
  namespace: DurableObjectNamespace,
  account: string,
  id: string,
  recordUse: boolean,
  optOut = false,
): Promise<boolean> {
  const response = await requestAppGrant(
    namespace,
    account,
    {
      kind: 'allow',
      id,
      recordUse,
    },
    optOut,
  );
  if (response.status === 410) return false;
  if (!response.ok) throw new Error('AI app access could not be checked.');
  return true;
}

export async function revokeAppGrant(
  namespace: DurableObjectNamespace,
  actor: { readonly account: string; readonly session: SessionBinding },
  id: string,
  app?: ConnectedApp,
  onRevoked?: () => void,
  optOut = false,
): Promise<boolean> {
  const authority = {
    session: {
      id: actor.session.id,
      expiresAt: actor.session.expiresAt,
      ...(actor.session.keyFingerprint === undefined
        ? {}
        : { keyFingerprint: actor.session.keyFingerprint }),
    },
  };
  const response = await requestAppGrant(
    namespace,
    actor.account,
    {
      kind: 'revoke',
      id,
      actor: authority,
      ...(app ? { app } : {}),
    },
    optOut,
  );
  if (response.status === 401) return false;
  if (!response.ok) throw new Error('AI app access could not be revoked.');
  if (response.headers.get('X-Ventrilo-App-Revoked') === '1') onRevoked?.();
  return true;
}

export async function recordAppGrantExchange(
  namespace: DurableObjectNamespace,
  account: string,
  id: string,
  onboarding?: { readonly attempt: string; readonly session: string },
  onConnected?: () => void,
  optOut = false,
): Promise<'recorded' | 'deleted'> {
  const response = await requestAppGrant(
    namespace,
    account,
    {
      kind: 'record-exchange',
      id,
      ...(onboarding === undefined ? {} : { onboarding }),
    },
    optOut,
  );
  if (response.status === 410) return 'deleted';
  if (!response.ok)
    throw new Error('AI app connection exchange could not be recorded.');
  if (response.headers.get('X-Ventrilo-App-Connected') === '1') onConnected?.();
  return 'recorded';
}

export async function hasConnectedAppGrant(
  namespace: DurableObjectNamespace,
  account: string,
  check: {
    readonly includeRecent: boolean;
    readonly trackedIds: readonly string[];
    readonly legacyIds: readonly string[];
  },
): Promise<boolean> {
  if (
    check.includeRecent &&
    check.trackedIds.length === 0 &&
    check.legacyIds.length === 0
  ) {
    const response = await requestAppGrant(namespace, account, {
      kind: 'has-connected-app',
      includeRecent: true,
      trackedIds: [],
      legacyIds: [],
    });
    if (response.status === 404) return false;
    if (!response.ok)
      throw new Error('Connected AI apps could not be checked.');
    return true;
  }
  const total = Math.max(check.trackedIds.length, check.legacyIds.length);
  for (let offset = 0; offset < total; offset += readBatchSize) {
    const response = await requestAppGrant(namespace, account, {
      kind: 'has-connected-app',
      includeRecent: offset === 0 && check.includeRecent,
      trackedIds: check.trackedIds.slice(offset, offset + readBatchSize),
      legacyIds: check.legacyIds.slice(offset, offset + readBatchSize),
    });
    if (response.status === 204) return true;
    if (response.status !== 404)
      throw new Error('Connected AI apps could not be checked.');
  }
  return false;
}

interface GrantStorage {
  get(key: string): unknown;
  put(
    key: string,
    value: GrantState | ConnectedApp | Record<string, number> | number,
  ): void;
  list(options: { prefix: string }): Iterable<readonly [string, unknown]>;
}
const stateKey = (id: string): string => `ai-app-grant:${id}`;
const exchangedKey = (id: string): string => `ai-app-grant:exchanged:${id}`;

/** Permanent account erasure only; browser-data resets retain revocations. */
export function clearAppGrantStates(storage: {
  list(options: {
    readonly prefix: string;
  }): Iterable<readonly [string, unknown]>;
  delete(key: string): boolean;
}): void {
  for (const [key] of storage.list({ prefix: 'ai-app-grant:' }))
    storage.delete(key);
}

function readState(storage: GrantStorage, id: string): GrantState {
  const value = storage.get(stateKey(id));
  return value === undefined
    ? { revoked: false, lastUsedAt: null }
    : stateSchema.parse(value);
}

export async function respondAppGrant(
  request: Request,
  storage: GrantStorage,
  isSessionCurrent: (session: SessionBinding) => boolean,
  isAccountDeleted: () => boolean,
  onConnectionsChanged: () => void,
): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  let input: z.infer<typeof requestSchema>;
  try {
    input = requestSchema.parse(await readMonitorBody(request, requestBytes));
  } catch (cause) {
    return monitorError(cause, 400);
  }
  if (isAccountDeleted()) return new Response(null, { status: 410 });
  if (input.kind === 'read')
    return Response.json(
      input.ids.map((id) => ({ id, ...readState(storage, id) })),
    );
  if (input.kind === 'read-exchanged')
    return Response.json({
      ids: input.ids.filter(
        (id) => storage.get(exchangedKey(id)) !== undefined,
      ),
    });
  const historyPrefix = 'ai-app-grant:history:';
  if (input.kind === 'history')
    return Response.json(
      Array.from(storage.list({ prefix: historyPrefix }), ([, value]) =>
        connectedAppSchema.parse(value),
      ),
    );
  if (input.kind === 'has-connected-app') {
    const now = Date.now();
    if (input.includeRecent) {
      const recent = recentExchangesSchema.parse(
        storage.get(recentExchangesKey) ?? {},
      );
      if (
        Object.entries(recent).some(
          ([id, exchangedAt]) =>
            now - exchangedAt < recentExchangeLifetimeMs &&
            !readState(storage, id).revoked,
        )
      )
        return new Response(null, { status: 204 });
    }
    const hasTracked = input.trackedIds.some((id) => {
      const state = readState(storage, id);
      return (
        !state.revoked &&
        (state.lastUsedAt !== null ||
          storage.get(exchangedKey(id)) !== undefined)
      );
    });
    if (hasTracked) return new Response(null, { status: 204 });
    const hasLegacy = input.legacyIds.some(
      (id) => !readState(storage, id).revoked,
    );
    return new Response(null, { status: hasLegacy ? 204 : 404 });
  }
  if (input.kind === 'record-exchange') {
    if (readState(storage, input.id).revoked)
      return new Response(null, { status: 204 });
    const newlyConnected = storage.get(exchangedKey(input.id)) === undefined;
    const now = Date.now();
    storage.put(exchangedKey(input.id), now);
    const recent = recentExchangesSchema.parse(
      storage.get(recentExchangesKey) ?? {},
    );
    const activeArbitration = Object.entries(recent).filter(
      ([, exchangedAt]) => now - exchangedAt < onboardingArbitrationMs,
    );
    storage.put(recentExchangesKey, {
      ...Object.fromEntries(activeArbitration),
      [input.id]: now,
    });
    if (input.onboarding !== undefined) {
      const receipts = onboardingReceipts.parse(
        storage.get(onboardingKey) ?? {},
      );
      const key = `${input.onboarding.session}:${input.onboarding.attempt}`;
      storage.put(onboardingKey, {
        ...Object.fromEntries(
          Object.entries(receipts).filter(([, expiresAt]) => expiresAt > now),
        ),
        [key]: now + onboardingLifetimeMs,
      });
    }
    onConnectionsChanged();
    return new Response(null, {
      status: 204,
      headers: newlyConnected ? { 'X-Ventrilo-App-Connected': '1' } : {},
    });
  }
  if ('attempt' in input) {
    const receipts = onboardingReceipts.parse(storage.get(onboardingKey) ?? {});
    const key = `${input.session}:${input.attempt}`;
    const now = Date.now();
    if (input.kind === 'check-onboarding')
      return new Response(null, {
        status: (receipts[key] ?? 0) > now ? 204 : 404,
      });
    storage.put(onboardingKey, {
      ...Object.fromEntries(
        Object.entries(receipts).filter(([, expiresAt]) => expiresAt > now),
      ),
      [key]: now + onboardingLifetimeMs,
    });
    return new Response(null, { status: 204 });
  }
  const { id } = input;
  if (input.kind === 'revoke') {
    const { actor } = input;
    if ('grantId' in actor)
      return monitorError(
        new Error(
          'This security setting requires hosted Monitor in your browser.',
        ),
        403,
      );
    if (!isSessionCurrent(actor.session)) return sessionRequired();
    const newlyRevoked = !readState(storage, id).revoked;
    // Keep the marker through browser-data resets and stale OAuth KV reads.
    if (input.app && storage.get(historyPrefix + id) === undefined)
      storage.put(historyPrefix + id, {
        ...input.app,
        id,
        revoked: true,
        revokedAt: Date.now(),
      });
    storage.put(stateKey(id), { revoked: true, lastUsedAt: null });
    const recent = storage.get(recentExchangesKey);
    if (recent !== undefined) {
      const now = Date.now();
      storage.put(
        recentExchangesKey,
        Object.fromEntries(
          Object.entries(recentExchangesSchema.parse(recent)).filter(
            ([grantId, exchangedAt]) =>
              grantId !== id && now - exchangedAt < onboardingArbitrationMs,
          ),
        ),
      );
    }
    onConnectionsChanged();
    return new Response(null, {
      status: 204,
      headers: newlyRevoked ? { 'X-Ventrilo-App-Revoked': '1' } : {},
    });
  }
  const { revoked, lastUsedAt } = readState(storage, id);
  if (revoked) return new Response(null, { status: 410 });
  const now = Date.now();
  if (
    input.recordUse &&
    (lastUsedAt === null || now - lastUsedAt >= usageIntervalMs)
  ) {
    storage.put(stateKey(id), { revoked: false, lastUsedAt: now });
  }
  return new Response(null, { status: 204 });
}
