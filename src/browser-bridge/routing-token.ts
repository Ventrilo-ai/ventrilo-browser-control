import { parseAccessKey } from '../sign-in/access-key.ts';
import { bridgeRoutingTokenMaxLength } from './contracts.ts';

/**
 * Versioned, purpose-separated HMAC-SHA256 routing tokens
 * (`v1.<64-hex-do-id>.<43-base64url-sig>`) authenticate unauthenticated edge
 * routes before `DurableObjectNamespace.idFromString()` can instantiate an
 * AccountBridge Durable Object.
 */

export type BridgeRoutingTokenPurpose =
  'file-upload' | 'deleted-accounts' | 'browser-uninstall';

export interface BridgeRoutingKeyring {
  readonly primary: string;
  readonly previous: readonly string[];
}

export interface BridgeRoutingSecretInput {
  readonly BRIDGE_ROUTING_SECRET?: unknown;
  readonly BRIDGE_ROUTING_SECRET_PREVIOUS?: unknown;
  readonly AUTH_MODE?: unknown;
  readonly SELF_HOST_ACCESS_KEY?: unknown;
}

const currentRoutingTokenVersion = 'v1';
const v1RoutingTokenPattern = /^v1\.([0-9a-f]{64})\.([A-Za-z0-9_-]{43})$/u;
const canonicalBridgeIdPattern = /^[0-9a-f]{64}$/u;
const minRoutingSecretLength = 32;
const maxCachedKeys = 32;
const encoder = new TextEncoder();

function resolvePreviousSecret(
  raw: unknown,
  authMode: unknown,
):
  | { readonly ok: true; readonly secret: string | null }
  | { readonly ok: false } {
  if (raw === undefined) return { ok: true, secret: null };
  if (typeof raw !== 'string') return { ok: false };
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, secret: null };
  if (trimmed.length < minRoutingSecretLength) return { ok: false };
  if (authMode === 'access-key') {
    const parsedKey = parseAccessKey(trimmed);
    if (parsedKey !== null)
      return { ok: true, secret: `access-key:${parsedKey}` };
  }
  return { ok: true, secret: trimmed };
}

/**
 * Resolve the Worker's primary and optional previous HMAC routing secrets.
 *
 * Explicit `BRIDGE_ROUTING_SECRET` always takes precedence (failing closed if
 * present but malformed). In single-owner `access-key` deployments (self-host
 * and local loopback), derives a domain-separated key from the canonical
 * `SELF_HOST_ACCESS_KEY`. Optional `BRIDGE_ROUTING_SECRET_PREVIOUS` enables
 * zero-downtime key rotation (accepting either a raw previous routing secret
 * or, in `access-key` mode, the previous `vnt_sk_...` access key).
 */
export function resolveBridgeRoutingKeyring(
  env: BridgeRoutingSecretInput,
): BridgeRoutingKeyring | null {
  let primary: string | null = null;
  if (env.BRIDGE_ROUTING_SECRET !== undefined) {
    if (typeof env.BRIDGE_ROUTING_SECRET !== 'string') return null;
    const trimmed = env.BRIDGE_ROUTING_SECRET.trim();
    primary = trimmed.length >= minRoutingSecretLength ? trimmed : null;
  } else if (env.AUTH_MODE === 'access-key') {
    const key = parseAccessKey(env.SELF_HOST_ACCESS_KEY);
    primary = key === null ? null : `access-key:${key}`;
  }
  if (primary === null) return null;

  const previous = resolvePreviousSecret(
    env.BRIDGE_ROUTING_SECRET_PREVIOUS,
    env.AUTH_MODE,
  );
  if (!previous.ok) return null;
  return {
    primary,
    previous:
      previous.secret !== null && previous.secret !== primary
        ? [previous.secret]
        : [],
  };
}

const cachedKeys = new Map<string, Promise<CryptoKey>>();

function importRoutingKey(
  version: 'v1',
  purpose: BridgeRoutingTokenPurpose,
  secret: string,
): Promise<CryptoKey> {
  const cacheKey = `${version}:${purpose}:${secret}`;
  const existing = cachedKeys.get(cacheKey);
  if (existing !== undefined) return existing;
  if (cachedKeys.size >= maxCachedKeys) {
    const oldest = cachedKeys.keys().next().value;
    if (oldest !== undefined) cachedKeys.delete(oldest);
  }
  const key = crypto.subtle
    .digest(
      'SHA-256',
      encoder.encode(
        `ventrilo:bridge-routing-key:${version}:${purpose}:${secret}`,
      ),
    )
    .then((material) =>
      crypto.subtle.importKey(
        'raw',
        material,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign', 'verify'],
      ),
    );
  void key.catch(() => {
    if (cachedKeys.get(cacheKey) === key) cachedKeys.delete(cacheKey);
  });
  cachedKeys.set(cacheKey, key);
  return key;
}

function tokenMessage(
  version: 'v1',
  purpose: BridgeRoutingTokenPurpose,
  bridgeId: string,
): Uint8Array<ArrayBuffer> {
  return encoder.encode(`${version}:${purpose}:${bridgeId}`);
}

/** Issue a versioned, purpose-bound HMAC routing token for a 64-hex Durable Object ID. */
export async function signBridgeRoutingToken(
  bridgeId: string,
  keyring: BridgeRoutingKeyring,
  purpose: BridgeRoutingTokenPurpose,
): Promise<string> {
  if (!canonicalBridgeIdPattern.test(bridgeId))
    throw new Error('Bridge ID must be a 64-character lowercase hex string.');
  if (keyring.primary.length < minRoutingSecretLength)
    throw new Error('Bridge routing secret is too short.');
  const key = await importRoutingKey(
    currentRoutingTokenVersion,
    purpose,
    keyring.primary,
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    tokenMessage(currentRoutingTokenVersion, purpose, bridgeId),
  );
  const encoded = Buffer.from(signature).toString('base64url');
  return `${currentRoutingTokenVersion}.${bridgeId}.${encoded}`;
}

async function verifyV1RoutingToken(
  token: string,
  keyring: BridgeRoutingKeyring,
  purpose: BridgeRoutingTokenPurpose,
): Promise<string | null> {
  const match = v1RoutingTokenPattern.exec(token);
  const bridgeId = match?.[1];
  const signature = match?.[2];
  if (bridgeId === undefined || signature === undefined) return null;
  const decoded = Buffer.from(signature, 'base64url');
  if (decoded.byteLength !== 32 || decoded.toString('base64url') !== signature)
    return null;
  const message = tokenMessage('v1', purpose, bridgeId);
  for (const secret of [keyring.primary, ...keyring.previous]) {
    if (secret.length < minRoutingSecretLength) continue;
    const key = await importRoutingKey('v1', purpose, secret);
    if (await crypto.subtle.verify('HMAC', key, decoded, message))
      return bridgeId;
  }
  return null;
}

/**
 * Verify a versioned, purpose-bound HMAC routing token in constant time across
 * the active keyring and return its 64-hex Durable Object ID, or `null` when
 * malformed, unrecognized version, wrong purpose, or unauthenticated.
 */
export async function verifyBridgeRoutingToken(
  token: string,
  keyring: BridgeRoutingKeyring,
  purpose: BridgeRoutingTokenPurpose,
): Promise<string | null> {
  if (token.length === 0 || token.length > bridgeRoutingTokenMaxLength)
    return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  switch (token.slice(0, dot)) {
    case 'v1':
      return verifyV1RoutingToken(token, keyring, purpose);
    default:
      return null;
  }
}
