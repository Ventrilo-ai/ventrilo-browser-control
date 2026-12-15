import { z } from 'zod';

/**
 * The browser session the Worker sets after a Ventrilo sign-in. It replaces
 * the Cloudflare Access cookie for everything a browser reaches directly: the
 * extension's socket and producer requests, the monitor tab and
 * the OAuth consent page. Only a hash of the cookie value is stored.
 */

const cookieName = '__Host-ventrilo-session';
export const sessionSeconds = 30 * 24 * 60 * 60;
// Current Terms wording version, aligned to the Nov 30, 2026 legal pages.
export const termsVersion = '2026-11-30';
// Shipped wording versions, newest first: prior versions stay accepted without
// re-prompting existing sessions/extensions and are erased directly on deletion.
const shippedTermsVersions = [termsVersion, '2026-11-19'] as const;
export type ShippedTermsVersion = (typeof shippedTermsVersions)[number];
const keyPrefix = 'ventrilo-session:';

const sessionSchema = z.object({
  account: z.string().min(1),
  email: z.string().nullable(),
  termsVersion: z.string().optional(),
  authTime: z.int().positive().optional(),
  expiresAt: z.int().positive().optional(),
  keyFingerprint: z
    .string()
    .regex(/^[0-9a-f]{64}$/u)
    .optional(),
});

export interface BrowserSession {
  readonly account: string;
  readonly email: string | null;
  readonly id: string;
  readonly authTime?: number | undefined;
  readonly termsVersion?: string | undefined;
  readonly expiresAt?: number | undefined;
  readonly keyFingerprint?: string | undefined;
}

export type BrowserSessionBinding = Pick<
  BrowserSession,
  'account' | 'id' | 'keyFingerprint'
> & {
  readonly expiresAt: number;
};

/** The part of the `OAUTH_KV` namespace sessions use. */
export type SessionWriteOptions = (
  | { readonly expirationTtl: number }
  | { readonly expiration: number }
  | { readonly metadata: { readonly account: string } }
) & { readonly metadata?: { readonly account: string } };

export interface SessionStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: SessionWriteOptions): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: {
    readonly prefix: string;
    readonly limit: number;
    readonly cursor?: string;
  }): Promise<{
    readonly keys: readonly {
      readonly name: string;
      readonly expiration?: number;
      readonly metadata?: unknown;
    }[];
    readonly cursor?: string;
    readonly list_complete?: boolean;
  }>;
}

async function sessionId(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value),
  );
  return Buffer.from(digest).toString('hex');
}

export function termsKey(
  account: string,
  version: ShippedTermsVersion = termsVersion,
): string {
  return `ventrilo-terms:${version}:${account}`;
}

export function termsKeys(account: string): readonly string[] {
  return shippedTermsVersions.map((version) => termsKey(account, version));
}

export class AccountDeletedError extends Error {
  constructor() {
    super('This Ventrilo account has been deleted.');
  }
}

/** A write that races account erasure must remove its own late record. */
export async function writeAccountRecord(
  store: SessionStore,
  account: string,
  key: string,
  value: string,
  isDeleted: () => Promise<boolean>,
  options?: Parameters<SessionStore['put']>[2],
): Promise<void> {
  await store.put(key, value, { ...options, metadata: { account } });
  if (await isDeleted()) {
    await store.delete(key);
    throw new AccountDeletedError();
  }
}

function isAcceptedTermsVersion(version: string | undefined): boolean {
  return (
    version !== undefined &&
    shippedTermsVersions.some((shipped) => shipped === version)
  );
}

export async function acceptedTermsVersion(
  store: SessionStore,
  account: string,
): Promise<ShippedTermsVersion | null> {
  for (const version of shippedTermsVersions) {
    if ((await store.get(termsKey(account, version))) !== null) return version;
  }
  return null;
}

export async function hasAcceptedTerms(
  store: SessionStore,
  account: string,
): Promise<boolean> {
  return (await acceptedTermsVersion(store, account)) !== null;
}

/** Keep a dated acknowledgment for each account and wording version. */
export async function acceptTerms(
  store: SessionStore,
  account: string,
  isDeleted: () => Promise<boolean>,
): Promise<void> {
  const key = termsKey(account);
  if ((await store.get(key)) === null)
    await writeAccountRecord(
      store,
      account,
      key,
      new Date().toISOString(),
      isDeleted,
    );
}

export async function acceptedSession(
  store: SessionStore,
  request: Request,
  expectedKeyFingerprint?: string,
): Promise<BrowserSession | null> {
  const session = await readSession(store, request, expectedKeyFingerprint);
  if (session === null) return null;
  if (expectedKeyFingerprint !== undefined) return session;
  if (isAcceptedTermsVersion(session.termsVersion)) return session;
  return (await hasAcceptedTerms(store, session.account)) ? session : null;
}

export const maxSessionsPerAccount = 20;
const accountSessionsPrefix = 'ventrilo-account-sessions:';

// Parse each entry tolerantly so future additive fields survive rollbacks
// and a single malformed entry never wipes tracking for sibling sessions.
const accountSessionEntrySchema = z.looseObject({
  id: z.hash('sha256'),
  expiresAt: z.int().positive(),
  keyFingerprint: z
    .string()
    .regex(/^[0-9a-f]{64}$/u)
    .optional(),
});
export type AccountSessionEntry = z.infer<typeof accountSessionEntrySchema>;

export function accountSessionsKey(account: string): string {
  return `${accountSessionsPrefix}${account}`;
}

export interface CreateSessionOptions {
  readonly retireEvicted?: (session: BrowserSessionBinding) => Promise<void>;
  readonly isDeleted?: () => Promise<boolean>;
  /**
   * Session ID being replaced on re-login: dropped from this account's index
   * in the single KV write and excluded from the 20-session cap.
   */
  readonly replacingSessionId?: string | null;
}

export interface EndSessionOptions {
  readonly isDeleted?: (account: string) => Promise<boolean>;
  /**
   * Session already removed from its account index during same-account
   * replacement so `endSession` avoids a second KV write within one second.
   */
  readonly skipIndexRemoval?: {
    readonly account: string;
    readonly id: string;
  };
}

/** Resolve the request cookie's hashed session ID without reading KV. */
export async function requestSessionId(
  request: Request,
): Promise<string | null> {
  const value = cookieValue(request);
  return value === null ? null : sessionId(value);
}

async function readAccountSessions(
  store: SessionStore,
  account: string,
  now: number,
): Promise<AccountSessionEntry[]> {
  const raw = await store.get(accountSessionsKey(account));
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const active: AccountSessionEntry[] = [];
  for (const item of parsed) {
    const entry = accountSessionEntrySchema.safeParse(item);
    if (entry.success && entry.data.expiresAt > now) active.push(entry.data);
  }
  return active;
}

async function writeAccountSessions(
  store: SessionStore,
  account: string,
  entries: readonly AccountSessionEntry[],
  isDeleted?: () => Promise<boolean>,
  throwOnDeleted = true,
): Promise<void> {
  const key = accountSessionsKey(account);
  if (entries.length === 0) {
    await store.delete(key);
    return;
  }
  const maxExpiresMs = Math.max(...entries.map((entry) => entry.expiresAt));
  const expiration = Math.max(
    Math.floor(Date.now() / 1000) + 60,
    Math.ceil(maxExpiresMs / 1000),
  );
  if (isDeleted !== undefined && throwOnDeleted) {
    await writeAccountRecord(
      store,
      account,
      key,
      JSON.stringify(entries),
      isDeleted,
      { expiration },
    );
    return;
  }
  await store.put(key, JSON.stringify(entries), {
    expiration,
    metadata: { account },
  });
  if (isDeleted !== undefined && (await isDeleted())) await store.delete(key);
}

async function removeAccountSession(
  store: SessionStore,
  account: string,
  id: string,
  isDeleted?: () => Promise<boolean>,
  restore?: AccountSessionEntry,
): Promise<void> {
  if (isDeleted !== undefined && (await isDeleted())) {
    await store.delete(accountSessionsKey(account));
    return;
  }
  const now = Date.now();
  const existing = await readAccountSessions(store, account, now);
  const removed = existing.some((entry) => entry.id === id);
  const shouldRestore =
    restore !== undefined &&
    restore.expiresAt > now &&
    restore.id !== id &&
    !existing.some((entry) => entry.id === restore.id);
  if (!removed && !shouldRestore) return;
  const next = existing.filter((entry) => entry.id !== id);
  if (shouldRestore) next.push(restore);
  await writeAccountSessions(store, account, next, isDeleted, false);
}

/**
 * Store a new browser session, FIFO-evicting the oldest sessions by `expiresAt`
 * past the per-account cap (retiring and deleting evicted sessions before
 * dropping them from the index), and return its cookie and identity.
 */
export async function createSession(
  store: SessionStore,
  identity: Pick<
    BrowserSession,
    'account' | 'email' | 'termsVersion' | 'authTime' | 'keyFingerprint'
  >,
  options?: CreateSessionOptions,
): Promise<{
  readonly cookie: string;
  readonly session: BrowserSessionBinding;
  readonly replaced?: AccountSessionEntry;
}> {
  const now = Date.now();
  const value = Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString('base64url');
  const expiration = Math.floor(now / 1000) + sessionSeconds;
  const id = await sessionId(value);
  const session: BrowserSessionBinding = {
    account: identity.account,
    id,
    expiresAt: expiration * 1000,
    ...(identity.keyFingerprint === undefined
      ? {}
      : { keyFingerprint: identity.keyFingerprint }),
  };
  const sessionPayload = JSON.stringify({
    account: identity.account,
    email: identity.email,
    termsVersion: identity.termsVersion,
    authTime: identity.authTime,
    expiresAt: session.expiresAt,
    ...(identity.keyFingerprint === undefined
      ? {}
      : { keyFingerprint: identity.keyFingerprint }),
  });
  if (options?.isDeleted !== undefined) {
    await writeAccountRecord(
      store,
      identity.account,
      `${keyPrefix}${id}`,
      sessionPayload,
      options.isDeleted,
      { expiration },
    );
  } else {
    await store.put(`${keyPrefix}${id}`, sessionPayload, {
      expiration,
      metadata: { account: identity.account },
    });
  }
  let replaced: AccountSessionEntry | undefined;
  try {
    const existing = (
      await readAccountSessions(store, identity.account, now)
    ).filter((entry) => entry.id !== id);
    const replacingId = options?.replacingSessionId ?? null;
    replaced =
      replacingId === null
        ? undefined
        : existing.find((entry) => entry.id === replacingId);
    const others =
      replacingId === null
        ? existing
        : existing.filter((entry) => entry.id !== replacingId);
    const newEntry: AccountSessionEntry = {
      id,
      expiresAt: session.expiresAt,
      ...(identity.keyFingerprint === undefined
        ? {}
        : { keyFingerprint: identity.keyFingerprint }),
    };
    const excess = others.length + 1 - maxSessionsPerAccount;
    let remainingOthers = others;
    const toEvict: BrowserSessionBinding[] = [];
    if (excess > 0) {
      const ordered = [...others].sort((a, b) => a.expiresAt - b.expiresAt);
      for (const entry of ordered.slice(0, excess)) {
        toEvict.push({
          account: identity.account,
          id: entry.id,
          expiresAt: entry.expiresAt,
          ...(entry.keyFingerprint === undefined
            ? {}
            : { keyFingerprint: entry.keyFingerprint }),
        });
      }
      remainingOthers = ordered.slice(excess);
    }
    // Retire and delete evicted sessions before dropping them from the index so
    // a retirement failure never strands an active session outside the cap.
    for (const stale of toEvict) {
      await options?.retireEvicted?.(stale);
      await store.delete(`${keyPrefix}${stale.id}`);
    }
    await writeAccountSessions(
      store,
      identity.account,
      [...remainingOthers, newEntry],
      options?.isDeleted,
    );
  } catch (cause) {
    await store.delete(`${keyPrefix}${id}`).catch(() => undefined);
    throw cause;
  }
  // SameSite=None, like the Access cookie it replaces: the extension's socket
  // and producer requests come from its own origin. Routes that act check
  // `Origin` themselves.
  return {
    cookie: `${cookieName}=${value}; Path=/; Max-Age=${String(sessionSeconds)}; Secure; HttpOnly; SameSite=None`,
    session,
    ...(replaced === undefined ? {} : { replaced }),
  };
}

/** Removes an unpublished session after sign-in could not finish. */
export async function discardSession(
  store: SessionStore,
  id: string,
  account?: string,
  isDeleted?: () => Promise<boolean>,
  restore?: AccountSessionEntry,
): Promise<void> {
  await store.delete(`${keyPrefix}${id}`);
  if (account !== undefined)
    await removeAccountSession(store, account, id, isDeleted, restore);
}

function cookieValue(request: Request): string | null {
  const value = (request.headers.get('Cookie') ?? '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${cookieName}=`))
    ?.slice(cookieName.length + 1);
  return value !== undefined && /^[A-Za-z0-9_-]{43}$/u.test(value)
    ? value
    : null;
}

/** Resolves the cookie against KV. The account bridge decides whether it is still authorized. */
export async function readSession(
  store: SessionStore,
  request: Request,
  expectedKeyFingerprint?: string,
): Promise<BrowserSession | null> {
  const value = cookieValue(request);
  if (value === null) return null;
  const session = await readStoredSession(store, await sessionId(value));
  if (session === null) return null;
  if (expectedKeyFingerprint !== undefined)
    return session.keyFingerprint === expectedKeyFingerprint ? session : null;
  return session.keyFingerprint === undefined ? session : null;
}

async function readStoredSession(
  store: SessionStore,
  id: string,
): Promise<BrowserSession | null> {
  const stored = await store.get(`${keyPrefix}${id}`);
  if (stored === null) return null;
  const session = sessionSchema.parse(JSON.parse(stored));
  if (session.expiresAt !== undefined && session.expiresAt <= Date.now())
    return null;
  return { ...session, id };
}

/** Gets the current session's absolute expiry, including sessions issued before it was stored. */
export async function browserSessionExpiry(
  store: SessionStore,
  session: BrowserSession,
): Promise<number | null> {
  if (session.expiresAt !== undefined)
    return session.expiresAt > Date.now() ? session.expiresAt : null;
  const name = `${keyPrefix}${session.id}`;
  const {
    keys: [key],
  } = await store.list({ prefix: name, limit: 1 });
  if (key?.name !== name || typeof key.expiration !== 'number') return null;
  const expiresAt = key.expiration * 1000;
  return Number.isSafeInteger(expiresAt) && expiresAt > Date.now()
    ? expiresAt
    : null;
}

export async function bindBrowserSession(
  store: SessionStore,
  session: BrowserSession,
): Promise<(BrowserSession & BrowserSessionBinding) | null> {
  const expiresAt = await browserSessionExpiry(store, session);
  return expiresAt === null ? null : { ...session, expiresAt };
}

/** Deletes the request's session and returns the `Set-Cookie` that clears it. */
export async function endSession(
  store: SessionStore,
  request: Request,
  retire: (session: BrowserSessionBinding) => Promise<void>,
  options?: EndSessionOptions,
): Promise<string> {
  const value = cookieValue(request);
  if (value !== null) {
    const id = await sessionId(value);
    const session = await readStoredSession(store, id);
    if (session !== null)
      await retire({
        account: session.account,
        id,
        // Legacy sessions expire within the original KV TTL without a lookup.
        expiresAt: session.expiresAt ?? Date.now() + sessionSeconds * 1000,
        ...(session.keyFingerprint === undefined
          ? {}
          : { keyFingerprint: session.keyFingerprint }),
      });
    await store.delete(`${keyPrefix}${id}`);
    const indexAlreadyUpdated =
      session !== null &&
      options?.skipIndexRemoval?.account === session.account &&
      options.skipIndexRemoval.id === id;
    if (session !== null && !indexAlreadyUpdated) {
      const { isDeleted } = options ?? {};
      await removeAccountSession(
        store,
        session.account,
        id,
        isDeleted === undefined ? undefined : () => isDeleted(session.account),
      );
    }
  }
  return `${cookieName}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=None`;
}
