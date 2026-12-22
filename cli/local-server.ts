import { createHash, randomBytes } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import type { Miniflare } from 'miniflare';
import { z } from 'zod';

import {
  loopbackVerifyServerPath,
  parseAccessKey,
  verifyLoopbackServerProof,
} from '../src/sign-in/access-key.ts';
import {
  dataDirOwnershipMarker,
  ensureOwnerOnlyDir,
  errorCode,
  extensionVersionFile,
  installedVersionSchema,
  localHost,
  localOrigin,
  localPort,
  readPackagedExtensionManifest,
  resolvePackageRoot,
  resolveVentriloPaths,
  verifyExtensionDirectory,
  writeExclusiveOwnerFile,
} from './paths.ts';

export { loopbackVerifyServerPath };

const verifyServerResponseSchema = z.object({
  proof: z.string().regex(/^[0-9a-f]{64}$/u),
});

export type LocalServerVerifyResult =
  | { readonly status: 'verified' }
  | { readonly status: 'unreachable'; readonly cause: unknown }
  | { readonly status: 'outdated'; readonly httpStatus: number }
  | { readonly status: 'untrusted'; readonly reason: string };

const workerManifestSchema = z.object({
  mainModule: z.string().min(1),
  compatibilityDate: z.string().min(1),
  compatibilityFlags: z.array(z.string()),
  extensionOrigin: z.string().regex(/^chrome-extension:\/\/[a-p]{32}$/u),
  modules: z.array(
    z.object({
      type: z.enum(['esm', 'text', 'data']),
      path: z.string().min(1),
      sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    }),
  ),
});

type WorkerManifest = z.infer<typeof workerManifestSchema>;

export type LoadedWorkerModules = Record<
  string,
  {
    readonly type: 'esm' | 'text' | 'data';
    readonly contents: string | Uint8Array<ArrayBuffer>;
  }
>;

export interface VerifiedWorkerBundle {
  readonly workerRoot: string;
  readonly manifest: WorkerManifest;
  readonly modules: LoadedWorkerModules;
}

export interface StartLocalServerOptions {
  readonly homeDir?: string | undefined;
  readonly packageRoot?: string | undefined;
  readonly extensionDir?: string | undefined;
  readonly skipExtensionCheck?: boolean | undefined;
}

export interface RunningLocalServer {
  readonly url: string;
  readonly miniflare: Miniflare;
  readonly stop: () => Promise<void>;
}

function validateRelativeModulePath(relPath: string): readonly string[] {
  if (
    relPath === '' ||
    relPath.includes('\\') ||
    relPath.includes('\0') ||
    relPath.startsWith('/') ||
    relPath.endsWith('/') ||
    isAbsolute(relPath)
  ) {
    throw new Error(`Invalid worker module path: ${relPath}`);
  }
  const segments = relPath.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`Invalid worker module path: ${relPath}`);
    }
  }
  return segments;
}

async function resolveContainedRegularFile(
  rootReal: string,
  relPath: string,
): Promise<string> {
  const segments = validateRelativeModulePath(relPath);
  let cursor = rootReal;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined) {
      throw new Error(`Invalid worker module path: ${relPath}`);
    }
    cursor = join(cursor, segment);
    const info = await lstat(cursor);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link in worker bundle: ${relPath}`);
    }
    const isLast = index === segments.length - 1;
    if (isLast && !info.isFile()) {
      throw new Error(`Worker module is not a regular file: ${relPath}`);
    }
    if (!isLast && !info.isDirectory()) {
      throw new Error(`Worker module parent is not a directory: ${relPath}`);
    }
  }
  const realFilePath = await realpath(cursor);
  const relReal = relative(rootReal, realFilePath);
  const relPosix = sep === '/' ? relReal : relReal.split(sep).join('/');
  if (
    relReal === '' ||
    relReal.startsWith('..') ||
    isAbsolute(relReal) ||
    relPosix !== relPath
  ) {
    throw new Error(`Worker module escapes worker directory: ${relPath}`);
  }
  return realFilePath;
}

/**
 * Load and verify `worker/manifest.json` and every declared module from
 * `packageRoot/worker`, checking `lstat` non-symlink, `realpath` containment,
 * and SHA-256 over the exact buffer passed to Miniflare.
 */
export async function loadVerifiedWorkerBundle(
  packageRoot: string,
): Promise<VerifiedWorkerBundle> {
  const workerRoot = join(resolve(packageRoot), 'worker');
  const workerInfo = await lstat(workerRoot);
  if (workerInfo.isSymbolicLink()) {
    throw new Error(
      `Refusing symbolic link for worker directory: ${workerRoot}`,
    );
  }
  if (!workerInfo.isDirectory()) {
    throw new Error(`Worker bundle path is not a directory: ${workerRoot}`);
  }
  const workerRootReal = await realpath(workerRoot);
  const manifestFile = await resolveContainedRegularFile(
    workerRootReal,
    'manifest.json',
  );
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  } catch (cause) {
    throw new Error(
      `Invalid worker/manifest.json at ${manifestFile}. Rebuild or update the Ventrilo CLI package.`,
      { cause },
    );
  }
  const parsedManifest = workerManifestSchema.safeParse(rawManifest);
  if (!parsedManifest.success) {
    const summary = parsedManifest.error.issues
      .map((issue) => {
        const field = issue.path.map(String).join('.');
        return field === '' ? issue.message : `${field}: ${issue.message}`;
      })
      .join('; ');
    throw new Error(
      `Invalid or incompatible worker/manifest.json at ${manifestFile} (${summary}). Rebuild or update the Ventrilo CLI package.`,
      { cause: parsedManifest.error },
    );
  }
  const manifest = parsedManifest.data;
  validateRelativeModulePath(manifest.mainModule);

  const loadedModules: LoadedWorkerModules = {};
  for (const entry of manifest.modules) {
    if (Object.hasOwn(loadedModules, entry.path)) {
      throw new Error(`Duplicate worker module entry: ${entry.path}`);
    }
    const filePath = await resolveContainedRegularFile(
      workerRootReal,
      entry.path,
    );
    const buf = await readFile(filePath);
    const actualSha = createHash('sha256').update(buf).digest('hex');
    if (actualSha !== entry.sha256) {
      throw new Error(
        `Worker module SHA-256 mismatch for ${entry.path}: actual=${actualSha} expected=${entry.sha256}`,
      );
    }
    if (entry.type === 'data') {
      const bytes = new Uint8Array(new ArrayBuffer(buf.byteLength));
      bytes.set(buf);
      loadedModules[entry.path] = { type: 'data', contents: bytes };
    } else {
      loadedModules[entry.path] = {
        type: entry.type,
        contents: buf.toString('utf8'),
      };
    }
  }
  if (!Object.hasOwn(loadedModules, manifest.mainModule)) {
    throw new Error(
      `Worker manifest mainModule ${manifest.mainModule} is missing from modules.`,
    );
  }
  return { workerRoot: workerRootReal, manifest, modules: loadedModules };
}

/** Pre-flight check that canonical 127.0.0.1:47821 is free before mutating state. */
export function assertLoopbackPortAvailable(): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer();
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') {
        rejectPromise(
          new Error(
            `Port ${String(localPort)} on ${localHost} is already in use. Check for a running Ventrilo server or forwarded port. If your server is already running, keep it open and skip this second start. Otherwise identify the listener before stopping anything.`,
          ),
        );
        return;
      }
      rejectPromise(error);
    });
    server.listen(localPort, localHost, () => {
      server.close((closeError) => {
        if (closeError) rejectPromise(closeError);
        else resolvePromise();
      });
    });
  });
}

async function verifyInstalledExtension(
  packageRoot: string,
  extensionDir: string,
): Promise<void> {
  const { manifest, manifestHash } =
    await readPackagedExtensionManifest(packageRoot);
  const versionPath = join(extensionDir, extensionVersionFile);
  let info;
  try {
    info = await lstat(versionPath);
  } catch (cause) {
    throw new Error(
      `Local extension not found in ${extensionDir}. Run setup, then load the unpacked extension in Chrome.`,
      { cause },
    );
  }
  if (info.isSymbolicLink()) {
    throw new Error(
      `Refusing symbolic link for extension version metadata in ${extensionDir}. Run setup, then reload the extension in Chrome.`,
    );
  }
  if (!info.isFile()) {
    throw new Error(
      `Extension version metadata is not a regular file in ${extensionDir}. Run setup, then reload the extension in Chrome.`,
    );
  }
  let metaRaw: string;
  try {
    metaRaw = await readFile(versionPath, 'utf8');
  } catch (cause) {
    throw new Error(
      `Local extension not found in ${extensionDir}. Run setup, then load the unpacked extension in Chrome.`,
      { cause },
    );
  }
  let parsedMeta;
  try {
    parsedMeta = installedVersionSchema.safeParse(JSON.parse(metaRaw));
  } catch {
    parsedMeta = { success: false as const };
  }
  if (!parsedMeta.success || parsedMeta.data.manifestHash !== manifestHash) {
    throw new Error(
      `Installed extension in ${extensionDir} does not match this CLI version (${manifest.packageVersion}). Run setup, then reload the extension in Chrome.`,
    );
  }
  const verified = await verifyExtensionDirectory(extensionDir, manifest);
  if (!verified.ok) {
    throw new Error(
      `Installed extension verification failed (${verified.reason}). Run setup, then reload the extension in Chrome.`,
    );
  }
}

export async function readStoredAccessKey(
  accessKeyPath: string,
): Promise<string> {
  let raw: string;
  try {
    raw = await readFile(accessKeyPath, 'utf8');
  } catch {
    throw new Error(
      `Local access key not found at ${accessKeyPath}. Run setup first.`,
    );
  }
  const key = parseAccessKey(raw);
  if (key === null)
    throw new Error(
      `Local access key at ${accessKeyPath} is malformed. Run setup --rotate-key to regenerate it.`,
    );
  return key;
}

/**
 * Cryptographically verify that the server listening on `http://127.0.0.1:47821`
 * holds this home directory's `accessKey` via an HMAC-SHA256 challenge before
 * sending any credentials or OAuth tokens to it.
 */
export async function verifyLocalServerIdentity(
  accessKey: string,
  options: {
    readonly timeoutMs?: number | undefined;
  } = {},
): Promise<LocalServerVerifyResult> {
  const nonce = randomBytes(24).toString('base64url');
  let response: Response;
  try {
    response = await fetch(`${localOrigin}${loopbackVerifyServerPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ nonce }),
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs ?? 2_000),
    });
  } catch (cause: unknown) {
    return { status: 'unreachable', cause };
  }
  if (
    response.type === 'opaqueredirect' ||
    (response.status >= 300 && response.status < 400)
  ) {
    return {
      status: 'untrusted',
      reason: `unexpected redirect (HTTP ${String(response.status)})`,
    };
  }
  if (response.status === 404 || response.status === 405) {
    return { status: 'outdated', httpStatus: response.status };
  }
  if (!response.ok) {
    return {
      status: 'untrusted',
      reason: `unexpected HTTP ${String(response.status)}`,
    };
  }
  let parsedJson: unknown;
  try {
    parsedJson = await response.json();
  } catch {
    return { status: 'untrusted', reason: 'malformed JSON proof response' };
  }
  const parsed = verifyServerResponseSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return { status: 'untrusted', reason: 'missing or malformed proof field' };
  }
  if (!verifyLoopbackServerProof(accessKey, nonce, parsed.data.proof)) {
    return {
      status: 'untrusted',
      reason:
        'access-key HMAC mismatch (wrong home directory or untrusted process)',
    };
  }
  return { status: 'verified' };
}

/**
 * Probe `http://127.0.0.1:47821` with an access-key HMAC challenge. Returns
 * `true` only when the verified server is ready, `false` when nothing is
 * listening yet, and throws immediately if an outdated or untrusted server
 * occupies port `47821`.
 */
export async function probeAuthenticatedLocalServer(
  accessKey: string,
  options: {
    readonly timeoutMs?: number | undefined;
  } = {},
): Promise<boolean> {
  const result = await verifyLocalServerIdentity(accessKey, {
    timeoutMs: options.timeoutMs ?? 1_500,
  });
  switch (result.status) {
    case 'verified':
      return true;
    case 'unreachable':
      return false;
    case 'outdated':
      throw new Error(
        `The server listening on ${localOrigin} does not support server authentication (HTTP ${String(result.httpStatus)}). Stop the older or unrelated process on port ${String(localPort)} and restart with \`ventrilo start\`.`,
      );
    case 'untrusted':
      throw new Error(
        `Refusing to send credentials to ${localOrigin}: server authentication failed (${result.reason}). Stop any other process on port ${String(localPort)} and restart with \`ventrilo start\`.`,
      );
  }
}

/** Throw an actionable error unless `127.0.0.1:47821` proves possession of `accessKey`. */
export async function assertLocalServerIdentity(
  accessKey: string,
  options: {
    readonly timeoutMs?: number | undefined;
  } = {},
): Promise<void> {
  if (await probeAuthenticatedLocalServer(accessKey, options)) return;
  throw new Error(
    `Could not reach local Ventrilo server at ${localOrigin}. Start it first with "start".`,
  );
}

export async function startLocalServer(
  options: StartLocalServerOptions = {},
): Promise<RunningLocalServer> {
  const paths = resolveVentriloPaths(options.homeDir);
  const packageRoot = resolve(options.packageRoot ?? resolvePackageRoot());
  const extensionDir = resolve(options.extensionDir ?? paths.extensionDir);

  if (options.skipExtensionCheck !== true) {
    await verifyInstalledExtension(packageRoot, extensionDir);
  }
  const accessKey = await readStoredAccessKey(paths.accessKeyPath);
  const bundle = await loadVerifiedWorkerBundle(packageRoot);
  await assertLoopbackPortAvailable();
  await ensureOwnerOnlyDir(paths.dataDir);
  await writeExclusiveOwnerFile(
    join(paths.dataDir, dataDirOwnershipMarker),
    'ventrilo-local-data\n',
  ).catch((error: unknown) => {
    if (errorCode(error) !== 'EEXIST') throw error;
  });

  // Native Messaging runs the installed bundle outside node_modules.
  const { Miniflare } = await import('miniflare');
  const mf = new Miniflare({
    host: localHost,
    port: localPort,
    resourcePersistencePath: paths.dataDir,
    // mcp-stdio can own this server. Reserve stdout for JSON-RPC frames.
    handleStructuredLogs: ({ message }) => {
      console.error(message);
    },
    cf: false,
    telemetry: { enabled: false },
    unsafeLocalExplorer: false,
    unsafeTriggerHandlers: false,
    workers: [
      {
        config: {
          name: 'ventrilo-local',
          compatibilityDate: bundle.manifest.compatibilityDate,
          compatibilityFlags: bundle.manifest.compatibilityFlags,
          manifest: {
            mainModule: bundle.manifest.mainModule,
            modulesRoot: bundle.workerRoot,
            modules: bundle.modules,
          },
          exports: {
            AccountBridge: { type: 'durable-object', storage: 'sqlite' },
          },
          env: {
            OAUTH_KV: { type: 'kv', id: 'ventrilo-local-oauth-kv' },
            BROWSER_BRIDGES: {
              type: 'durable-object',
              worker: 'ventrilo-local',
              exportName: 'AccountBridge',
            },
            AUTH_MODE: { type: 'text', value: 'access-key' },
            SELF_HOST_ACCESS_KEY: { type: 'text', value: accessKey },
            MCP_ORIGIN: { type: 'text', value: localOrigin },
            LOCAL_SERVER_STARTED_AT: {
              type: 'text',
              value: String(Date.now()),
            },
            EXTENSION_ORIGIN: {
              type: 'text',
              value: bundle.manifest.extensionOrigin,
            },
            EXTENSION_INSTALL: {
              type: 'json',
              value: { unpacked: extensionDir },
            },
          },
        },
      },
    ],
  });

  const readyUrl = await mf.ready.catch(async (cause: unknown) => {
    await mf.dispose();
    throw cause;
  });
  return {
    url: readyUrl.origin,
    miniflare: mf,
    stop: async () => {
      await mf.dispose();
    },
  };
}
