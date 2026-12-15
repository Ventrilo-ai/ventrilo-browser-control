import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

// Injected document runtimes compare this identity against the worker's. Every
// bundle that injects Capture's serialized functions must use the same value.
// Walk relative TS module imports transitively without importing esbuild (this
// module is also imported by `scripts/verify-cws.ts`, which bundles into the
// standalone CLI binary).
const contentRuntimeEntries = [
  'extension/dom-capture/bootstrap.ts',
  'extension/dom-capture/live-overlay-page.ts',
  'extension/dom-capture/load-recorder.ts',
  'extension/dom-capture/page-entry.ts',
  'extension/dom-capture/snapshot.ts',
];
const schedulerRuntimeEntries = ['extension/dom-capture/scheduler.ts'];
const relativeImportPattern =
  /(?:^|\n)[ \t]*(?:import|export)\b[\s\S]*?\bfrom\s*['"](\.[^'"]+\.tsx?)['"]|(?:^|\n)[ \t]*import\s*['"](\.[^'"]+\.tsx?)['"]/gu;

async function collectTransitiveSources(
  entryPoints: readonly string[],
): Promise<ReadonlyMap<string, Buffer>> {
  const contents = new Map<string, Buffer>();
  const queue = entryPoints.map((entry) => path.posix.normalize(entry));
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined || contents.has(current)) continue;
    const raw = await readFile(current);
    contents.set(current, raw);
    const dir = path.posix.dirname(current);
    const source = raw.toString('utf8');
    for (const match of source.matchAll(relativeImportPattern)) {
      const specifier = match[1] ?? match[2];
      if (specifier === undefined) continue;
      const resolved = path.posix.normalize(path.posix.join(dir, specifier));
      if (!contents.has(resolved)) queue.push(resolved);
    }
  }
  return contents;
}

async function bundleInputsHash(
  entryPoints: readonly string[],
): Promise<string> {
  const files = await collectTransitiveSources(entryPoints);
  const hash = createHash('sha256');
  for (const inputPath of [...files.keys()].toSorted()) {
    const bytes = files.get(inputPath);
    if (bytes === undefined) continue;
    hash.update(inputPath);
    hash.update('\0');
    hash.update(bytes);
    hash.update('\0');
  }
  return hash.digest('hex');
}

/** What one extension build talks to and which Chrome identity it has. */
export interface ExtensionTarget {
  readonly serverOrigin: string;
  /**
   * The manifest `key`: a base64 DER public key that fixes the extension ID.
   * Only public keys are kept; unpacked builds need no private key.
   */
  readonly key: string;
}

/**
 * The production Worker and the published Chrome extension. The key is the
 * Chrome Web Store item's public key, so unpacked production builds get the
 * store's extension ID.
 */
export const productionTarget: ExtensionTarget = {
  serverOrigin: 'https://mcp.ventrilo.ai',
  key:
    'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEArywHL4+8QTcPSRUyxVKM' +
    'wilunCdjr6Sxg9F/kNUzMBFthMxQ2rAz14zPJ1rS/2X911S80Vbh9rllalLX93CX' +
    'Z7fJKOEPIoUfRu49SEm2xOlcPA24ZEyGo+fi7Xz5BDb7hV4mmv4xkvnbucramvoF' +
    'fW7cGdahyqh4o0I4tGam+cEFQNH5FavxLr02OMsSbRgTKWFmG1+s5X0hw76LMuym' +
    'uuR0/tIT9O8NIpluHtM6KwoGiHHBmLAOfm03glcqcYs3nQj1ijvJOTY8eYwVEbSq' +
    'Sbziwk+HTejObZDRugVjq1GiODiNsJWueHcViQF3+YjlLafbpqaXG4wRuxaFPFu5' +
    '+QIDAQAB',
};

// Every developer build shares this key, so developer builds never take the
// production extension ID.
const developerKey =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAmmKOfHQ3ZF+A6N0/7Gd3' +
  'R+jP++S0tKlir357AEbJhZH9U3gdDIqJcBbjvxbvhUfHmREHeKs0EAgp8yqYopnF' +
  '5t+n6Bux5Cx0fxj78p2IRo5ikLkOzw2uQnE8SXsg06A77zaP1xAwb523AOvM16N2' +
  'xoGzHQ4UeXdODiPuIWnbmhXShwpBi+98vBQKyEuP1kjU5m8/+B/kpNAYEqLWH5XN' +
  '9rCdt0t9dFHca07AzIe8MfJAI7j0YfoD6waIVcbB4qZpmJPd/h/dFugq+yicibM2' +
  'kH2PkQgBwDvk/b7LAFw/2nnT9/MisQ1Zaav9k2ePmwaAw7v0dIqRFjBq8VESsegp' +
  'cwIDAQAB';

/**
 * Public community key for self-hosted Cloudflare Workers builds. Distinct
 * from productionKey so self-hosted and Chrome Web Store extensions coexist.
 */
export const communityKey =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAvPvf5MBwaCOUtAQW35c3' +
  'CmDvt+hDSl3bmAg3QVK8Osbpd9fpCdkCUYVxnRVGl5PKaN75ddFMYVnbyvmE9TGB' +
  'S/kIFIq/lGwzyzeUGB+omsq+NS0r6m16yJTNkpwWZLGE0mwX1zWzsGDl74thp+G+' +
  'Z6nnltrQjUKzLtvahKUK+AjvjHM1CbCzkUnvunkhiMkrdr9b/v0RDci4Txn+cMZ8' +
  'zIvjv+1lExrJP1HgFxSBXfnxzs9Rq3iz0//+Vg79Fs9NuQCXh9TxToVOfQYAQZhD' +
  'LqAJu+IpXHcKT5eugtG/iaslAl0GKYB0jzAL4EByVZJO/uYhcExFjeOzsGBEucka' +
  'RQIDAQAB';

/**
 * Public key for local CLI loopback builds (`http://127.0.0.1:47821`).
 * Distinct from both productionKey and communityKey so all three coexist.
 */
export const localKey =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwoHAzzLbkHjvzs5DmjfU' +
  '7QHRU6YsJdEHegNEwAyfO8AuM2zhUBrdqaRGltsmt/L+dWIiCr4dNRMoqPjf4p2J' +
  'mLQKGGHHf0BHtdfRlI0KALrulljow9VuyrYfpISchDAhgywb+3lbwBRbOSj5OBW3' +
  'OWJTFShhdy3Rcm1oLXjXoa0b7gIWsjfjUOeMIfxgExRx8fEh518OSwFObRJyV8Ow' +
  'rKZdknwDtDr4HUSC2p4Y4MgUbo8tTcQjiFFe+JuQDYRk/TnrDo2Qvinu2IlCd20B' +
  't9DorOe5Y6WyNBSPVMtUmndBjukzw7LLD3U7CW67XQLegIqcu9t0KKkQg61xq3UO' +
  '1QIDAQAB';

/** Canonical fixed origin for local CLI builds. */
export const localLoopbackOrigin = 'http://127.0.0.1:47821';

/** Target for the prebuilt local CLI extension. */
export const localTarget: ExtensionTarget = {
  serverOrigin: localLoopbackOrigin,
  key: localKey,
};

/** Validates and constructs a custom self-hosted or local extension target. */
export function customTarget(origin: string, key: string): ExtensionTarget {
  const parsed = new URL(origin);
  if (parsed.origin !== origin)
    throw new Error('Extension origin must not include a path, query or hash.');
  const isHttps = parsed.protocol === 'https:';
  const isCanonicalLocal = origin === localLoopbackOrigin;
  if (!isHttps && !isCanonicalLocal)
    throw new Error(
      `Extension origin must use https:// or exact ${localLoopbackOrigin}.`,
    );
  if (
    !/^[A-Za-z0-9+/]+=*$/u.test(key) ||
    Buffer.from(key, 'base64').length < 32
  )
    throw new Error(
      'Extension manifest key must be a valid base64 DER public key.',
    );
  return { serverOrigin: origin, key };
}

export function releaseTarget(environment: string): ExtensionTarget {
  if (environment === 'production') return productionTarget;
  if (environment === 'development' || environment === 'staging')
    return {
      serverOrigin: `https://mcp-${environment}.ventrilo.ai`,
      key: developerKey,
    };
  throw new Error(
    'A release environment is development, staging, or production.',
  );
}

/** Only the onboarding test build is allowed to talk to the local Worker. */
export const onboardingTarget: ExtensionTarget = {
  key: developerKey,
  serverOrigin: 'https://onboarding.example.org:18787',
};

/** Chrome's extension ID for a manifest key: SHA-256, first 16 bytes, a-p. */
export function extensionId(key: string): string {
  const digest = createHash('sha256').update(Buffer.from(key, 'base64'));
  return Array.from(digest.digest().subarray(0, 16), (byte) =>
    String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15)),
  ).join('');
}

/** esbuild `define` values shared by every extension bundle. */
export async function extensionDefines(
  target: ExtensionTarget,
): Promise<Record<string, string>> {
  const [content, scheduler] = await Promise.all([
    bundleInputsHash(contentRuntimeEntries),
    bundleInputsHash(schedulerRuntimeEntries),
  ]);
  return {
    'process.env.NODE_ENV': '"production"',
    VENTRILO_SERVER_ORIGIN: JSON.stringify(target.serverOrigin),
    // The production extension keeps its original MAIN-world page names.
    VENTRILO_RUNTIME_NAMESPACE: JSON.stringify(
      target.key === productionTarget.key ? '' : `:${extensionId(target.key)}`,
    ),
    VENTRILO_CONTENT_BUILD: JSON.stringify(content),
    VENTRILO_SCHEDULER_BUILD: JSON.stringify(scheduler),
  };
}
