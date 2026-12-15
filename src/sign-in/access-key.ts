import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

/** Fixed account ID for single-owner access-key deployments (self-host & local). */
export const selfHostOwnerAccount = 'owner';

/** Canonical local loopback origin supported without HTTPS. */
export const localLoopbackOrigin = 'http://127.0.0.1:47821';

/** Loopback HMAC server-identity challenge path shared by Worker and CLI. */
export const loopbackVerifyServerPath = '/signin/verify-server';

const accessKeyPrefix = 'vnt_sk_';
const accessKeyPattern = /^vnt_sk_([A-Za-z0-9_-]{43})_([A-Za-z0-9_-]{8})$/u;
const checksumDomain = 'ventrilo-access-key-checksum:';
const fingerprintDomain = 'ventrilo-access-key-fp:';
const serverVerifyDomain = 'ventrilo-loopback-server-verify-v1:';
const sha256HexPattern = /^[0-9a-f]{64}$/u;

/** Allowed nonce format for loopback server-identity HMAC challenges. */
export const loopbackVerifyNoncePattern = /^[A-Za-z0-9_-]{32,128}$/u;

function computeChecksum(payload: string): string {
  return createHash('sha256')
    .update(checksumDomain)
    .update(payload)
    .digest()
    .subarray(0, 6)
    .toString('base64url');
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** Generate a canonical 256-bit `vnt_sk_<payload>_<checksum>` access key. */
export function generateAccessKey(): string {
  const payload = randomBytes(32).toString('base64url');
  return `${accessKeyPrefix}${payload}_${computeChecksum(payload)}`;
}

/**
 * Validate a canonical access key: exact prefix, canonical 32-byte base64url
 * payload, and matching 48-bit SHA-256 checksum. Returns the trimmed key or `null`.
 */
export function parseAccessKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const candidate = raw.trim();
  const match = accessKeyPattern.exec(candidate);
  if (match === null) return null;
  const payload = match[1];
  const checksum = match[2];
  if (payload === undefined || checksum === undefined) return null;
  const decoded = Buffer.from(payload, 'base64url');
  if (decoded.byteLength !== 32 || decoded.toString('base64url') !== payload)
    return null;
  const expected = computeChecksum(payload);
  if (!timingSafeEqual(Buffer.from(checksum), Buffer.from(expected)))
    return null;
  return candidate;
}

/** Constant-time SHA-256 comparison of a submitted key against a configured key. */
export function verifyAccessKey(
  submitted: unknown,
  configured: string,
): boolean {
  const validConfigured = parseAccessKey(configured);
  const validSubmitted = parseAccessKey(submitted);
  if (validConfigured === null || validSubmitted === null) return false;
  return timingSafeEqual(
    sha256Digest(validSubmitted),
    sha256Digest(validConfigured),
  );
}

/** Domain-separated SHA-256 hex fingerprint used to bind sessions and grants to a key. */
export function accessKeyFingerprint(configured: string): string {
  return createHash('sha256')
    .update(fingerprintDomain)
    .update(configured)
    .digest('hex');
}

/**
 * Compute a domain-separated HMAC-SHA256 proof that the loopback server at
 * `origin` possesses `accessKey` for a fresh client `nonce`.
 */
export function computeLoopbackServerProof(
  accessKey: string,
  nonce: string,
  origin: string = localLoopbackOrigin,
): string {
  return createHmac('sha256', accessKey)
    .update(serverVerifyDomain)
    .update(origin)
    .update('\0')
    .update(nonce)
    .digest('hex');
}

/** Constant-time verification of a loopback server proof returned by `/signin/verify-server`. */
export function verifyLoopbackServerProof(
  accessKey: string,
  nonce: string,
  proof: unknown,
  origin: string = localLoopbackOrigin,
): boolean {
  if (
    !loopbackVerifyNoncePattern.test(nonce) ||
    typeof proof !== 'string' ||
    !sha256HexPattern.test(proof)
  )
    return false;
  const validKey = parseAccessKey(accessKey);
  if (validKey === null) return false;
  const expected = computeLoopbackServerProof(validKey, nonce, origin);
  return timingSafeEqual(
    Buffer.from(proof, 'hex'),
    Buffer.from(expected, 'hex'),
  );
}

export interface AuthEnvironmentInput {
  readonly AUTH_MODE?: unknown;
  readonly SELF_HOST_ACCESS_KEY?: unknown;
  readonly FIREBASE_PROJECT_ID?: unknown;
  readonly FIREBASE_API_KEY?: unknown;
  readonly FIREBASE_AUTH_DOMAIN?: unknown;
  readonly FIREBASE_CHATGPT_PROVIDER?: unknown;
}

export type AuthConfig =
  | {
      readonly mode: 'firebase';
      readonly projectId: string;
      readonly apiKey: string;
      readonly authDomain: string;
      readonly chatgptProvider: string | undefined;
    }
  | {
      readonly mode: 'access-key';
      readonly accessKey: string;
      readonly keyFingerprint: string;
    }
  | {
      readonly mode: 'invalid';
      readonly reason: string;
    };

// Strict ASCII DNS hostname (no scheme, port, path, whitespace, or CSP delimiters).
const firebaseAuthDomainPattern =
  /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u;

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** Resolve and validate the Worker authentication configuration at ingress. */
export function resolveAuthConfig(env: AuthEnvironmentInput): AuthConfig {
  const mode = env.AUTH_MODE;
  if (mode === 'access-key') {
    const accessKey = parseAccessKey(env.SELF_HOST_ACCESS_KEY);
    if (accessKey === null)
      return {
        mode: 'invalid',
        reason:
          'SELF_HOST_ACCESS_KEY is missing or malformed. Generate a canonical vnt_sk_... key with pnpm self-host and set it as a Worker secret.',
      };
    return {
      mode: 'access-key',
      accessKey,
      keyFingerprint: accessKeyFingerprint(accessKey),
    };
  }
  if (mode === undefined || mode === '' || mode === 'firebase') {
    const projectId = nonEmptyString(env.FIREBASE_PROJECT_ID);
    const apiKey = nonEmptyString(env.FIREBASE_API_KEY);
    const authDomain = nonEmptyString(env.FIREBASE_AUTH_DOMAIN);
    if (
      projectId === undefined ||
      apiKey === undefined ||
      authDomain === undefined
    )
      return {
        mode: 'invalid',
        reason:
          'Authentication is not configured. Set Firebase variables or configure AUTH_MODE="access-key" with SELF_HOST_ACCESS_KEY.',
      };
    if (!firebaseAuthDomainPattern.test(authDomain))
      return {
        mode: 'invalid',
        reason: 'FIREBASE_AUTH_DOMAIN must be a valid hostname.',
      };
    return {
      mode: 'firebase',
      projectId,
      apiKey,
      authDomain,
      chatgptProvider: nonEmptyString(env.FIREBASE_CHATGPT_PROVIDER),
    };
  }
  return {
    mode: 'invalid',
    reason: 'AUTH_MODE must be "firebase" or "access-key".',
  };
}

/**
 * Active access-key fingerprint for Durable Object enforcement:
 * - `undefined`: Firebase mode (no access-key fingerprint bound)
 * - `string`: valid `access-key` mode fingerprint
 * - `null`: misconfigured `access-key` mode (fail closed)
 */
export function activeAccessKeyFingerprint(
  env: Pick<AuthEnvironmentInput, 'AUTH_MODE' | 'SELF_HOST_ACCESS_KEY'>,
): string | null | undefined {
  if (env.AUTH_MODE !== 'access-key') return undefined;
  const key = parseAccessKey(env.SELF_HOST_ACCESS_KEY);
  return key === null ? null : accessKeyFingerprint(key);
}
