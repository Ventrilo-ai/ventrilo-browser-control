import { errors, importX509, jwtVerify, type CryptoKey } from 'jose';
import { z } from 'zod';

/**
 * Verifies the Firebase ID token the sign-in page posts once, right after the
 * Ventrilo (Firebase) sign-in, as Firebase documents for third-party JWT
 * libraries. The token is only read here; it is never stored or forwarded.
 */

const certificatesUrl =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const certificatesTimeoutMs = 5_000;
// Google's response sets its own max-age; this bounds a missing one.
const defaultCertificatesMaxAgeMs = 60 * 60 * 1000;
// Bound refresh work per isolate, including unknown IDs and failed downloads.
const certificatesRefreshIntervalMs = 30_000;
// The page requests a fresh token immediately before posting it.
const maxTokenAge = '5 minutes';
const clockToleranceSeconds = 60;

const certificatesSchema = z.record(z.string(), z.string().min(1));

// `sub` is the Firebase user ID, the Ventrilo account. The OAuth provider
// rejects user IDs containing `:`; Firebase IDs never do.
const claimsSchema = z.object({
  // Pooled test tokens have a different application UID from their physical
  // Firebase subject. MCP requires the actual shared Firebase identity.
  e2ePoolUserID: z.never().optional(),
  sub: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[^:]+$/u),
  email: z.string().optional(),
  email_verified: z.boolean().optional(),
  auth_time: z.int().positive().optional(),
  firebase: z.object({ sign_in_provider: z.string() }),
});

export interface FirebaseIdentity {
  readonly account: string;
  readonly email: string | null;
  readonly authTime?: number;
}

export interface FirebaseDependencies {
  readonly fetch: (
    url: string,
    init: { readonly signal: AbortSignal },
  ) => Promise<Response>;
  readonly now: () => number;
}

/**
 * Returns the verifier for one isolate, which caches Google's signing
 * certificates. It resolves to the identity, or to `null` when the token does
 * not verify for this project or belongs to a guest. It rejects when the
 * certificates are unavailable.
 */
export function createFirebaseVerifier(
  dependencies: FirebaseDependencies,
): (token: string, projectId: string) => Promise<FirebaseIdentity | null> {
  let certificates: {
    readonly expiresAt: number;
    readonly keys: ReadonlyMap<string, CryptoKey>;
  } | null = null;
  let refreshing: Promise<ReadonlyMap<string, CryptoKey>> | null = null;
  let refreshAfter = 0;

  async function loadKeys(): Promise<ReadonlyMap<string, CryptoKey>> {
    const response = await dependencies.fetch(certificatesUrl, {
      signal: AbortSignal.timeout(certificatesTimeoutMs),
    });
    if (!response.ok)
      throw new Error(
        `Firebase signing certificates are unavailable (HTTP ${String(response.status)}).`,
      );
    const keys = new Map<string, CryptoKey>();
    for (const [kid, pem] of Object.entries(
      certificatesSchema.parse(await response.json()),
    ))
      keys.set(kid, await importX509(pem, 'RS256'));
    const maxAge = /max-age=(\d+)/u.exec(
      response.headers.get('Cache-Control') ?? '',
    )?.[1];
    certificates = {
      expiresAt:
        dependencies.now() +
        (maxAge === undefined
          ? defaultCertificatesMaxAgeMs
          : Number(maxAge) * 1000),
      keys,
    };
    return keys;
  }

  async function refreshKeys(): Promise<ReadonlyMap<string, CryptoKey>> {
    if (refreshing !== null) return refreshing;
    if (dependencies.now() < refreshAfter)
      throw new Error('Firebase signing certificates refresh is cooling down.');
    refreshing = loadKeys();
    try {
      return await refreshing;
    } finally {
      refreshAfter = dependencies.now() + certificatesRefreshIntervalMs;
      refreshing = null;
    }
  }

  // Google rotates keys; unfamiliar IDs share a bounded refresh, never a bypass.
  async function signingKey(kid: string | undefined): Promise<CryptoKey> {
    if (kid === undefined)
      throw new errors.JWKSNoMatchingKey('Missing Firebase signing key.');
    const cached =
      certificates !== null && dependencies.now() < certificates.expiresAt
        ? certificates.keys
        : await refreshKeys();
    let key = cached.get(kid);
    if (
      key === undefined &&
      (refreshing !== null || dependencies.now() >= refreshAfter)
    )
      key = (await refreshKeys()).get(kid);
    if (key === undefined)
      throw new errors.JWKSNoMatchingKey('Unknown Firebase signing key.');
    return key;
  }

  return async (token, projectId) => {
    try {
      const { payload } = await jwtVerify(
        token,
        (header) => signingKey(header.kid),
        {
          issuer: `https://securetoken.google.com/${projectId}`,
          audience: projectId,
          algorithms: ['RS256'],
          maxTokenAge,
          clockTolerance: clockToleranceSeconds,
          currentDate: new Date(dependencies.now()),
        },
      );
      const claims = claimsSchema.safeParse(payload);
      if (
        !claims.success ||
        claims.data.firebase.sign_in_provider === 'anonymous'
      )
        return null;
      return {
        account: claims.data.sub,
        email:
          claims.data.email_verified === true
            ? (claims.data.email ?? null)
            : null,
        ...(claims.data.auth_time === undefined
          ? {}
          : { authTime: claims.data.auth_time }),
      };
    } catch (cause) {
      if (cause instanceof errors.JOSEError) return null;
      throw cause;
    }
  };
}
