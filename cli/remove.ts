import { lstat, readdir, rm, rmdir } from 'node:fs/promises';
import { basename, join } from 'node:path';

import {
  nativeHostName,
  resolveNativeSocketCandidates,
} from './native-messaging.ts';
import {
  captureFilePattern,
  dataDirOwnershipMarker,
  errorCode,
  ownershipMarker,
  resolveVentriloPaths,
} from './paths.ts';

export interface RemoveOptions {
  readonly homeDir?: string | undefined;
  readonly xdgRuntimeDir?: string | undefined;
}

export interface RemoveResult {
  readonly removedDir: string;
  readonly removedParentDir: boolean;
  readonly removedEntries: readonly string[];
}

const nativeHostKnownFiles: ReadonlySet<string> = new Set([
  'run.sh',
  'run.cmd',
  'boot.mjs',
  'ventrilo.mjs',
  'native-host-config.json',
  `${nativeHostName}.json`,
]);

const miniflareRootDirNames: ReadonlySet<string> = new Set([
  'cache',
  'do',
  'kv',
]);

function isKnownTempFile(
  name: string,
  baseNames: ReadonlySet<string>,
): boolean {
  const match = /^\.(.+)\.[0-9a-f]{24}\.tmp$/u.exec(name);
  return match?.[1] !== undefined && baseNames.has(match[1]);
}

async function removeKnownFile(fullPath: string): Promise<boolean> {
  let info;
  try {
    info = await lstat(fullPath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
  if (info.isDirectory() && !info.isSymbolicLink()) return false;
  await rm(fullPath, { force: true });
  return true;
}

async function tryRmdirIfEmpty(dirPath: string): Promise<boolean> {
  try {
    await rmdir(dirPath);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

async function isRealDir(fullPath: string): Promise<boolean> {
  const info = await lstat(fullPath).catch(() => null);
  return info !== null && !info.isSymbolicLink() && info.isDirectory();
}

async function isOwnedDataDirectory(dataDir: string): Promise<boolean> {
  const entries = await readdir(dataDir, { withFileTypes: true });
  if (entries.length === 0) return true;
  const marker = entries.find((entry) => entry.name === dataDirOwnershipMarker);
  if (marker !== undefined && !marker.isSymbolicLink() && marker.isFile()) {
    return true;
  }
  // Backward compatibility for pre-marker Ventrilo Miniflare 5 data directories:
  // every top-level entry must be a real Miniflare root dir (`cache`/`do`/`kv`)
  // and at least one Ventrilo-owned namespace subdir must exist inside it.
  const allMiniflareDirs = entries.every(
    (entry) =>
      !entry.isSymbolicLink() &&
      entry.isDirectory() &&
      miniflareRootDirNames.has(entry.name),
  );
  if (!allMiniflareDirs) return false;
  const [hasAccountBridge, hasOauthKv] = await Promise.all([
    isRealDir(join(dataDir, 'do', 'ventrilo-local-AccountBridge')),
    isRealDir(join(dataDir, 'kv', 'ventrilo-local-oauth-kv')),
  ]);
  return hasAccountBridge || hasOauthKv;
}

async function removeMarkedDirectory(
  fullPath: string,
  checkOwned: (dirPath: string) => Promise<boolean>,
): Promise<boolean> {
  let info;
  try {
    info = await lstat(fullPath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return false;
  if (!(await checkOwned(fullPath))) return false;
  await rm(fullPath, { recursive: true, force: true });
  return true;
}

async function isOwnedExtensionDirectory(dirPath: string): Promise<boolean> {
  const entries = await readdir(dirPath, { withFileTypes: true });
  if (entries.length === 0) return true;
  const marker = entries.find((entry) => entry.name === ownershipMarker);
  return marker !== undefined && !marker.isSymbolicLink() && marker.isFile();
}

async function cleanKnownFilesAndRmdir(
  dirPath: string,
  matchesKnownFile: (name: string) => boolean,
): Promise<{
  readonly removedDir: boolean;
  readonly removedFiles: readonly string[];
}> {
  let info;
  try {
    info = await lstat(dirPath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return { removedDir: false, removedFiles: [] };
    }
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    return { removedDir: false, removedFiles: [] };
  }
  const entries = await readdir(dirPath, { withFileTypes: true });
  const removedFiles: string[] = [];
  for (const entry of entries) {
    if (
      !entry.isSymbolicLink() &&
      entry.isFile() &&
      matchesKnownFile(entry.name)
    ) {
      await rm(join(dirPath, entry.name), { force: true });
      removedFiles.push(entry.name);
    }
  }
  const removedDir = await tryRmdirIfEmpty(dirPath);
  return { removedDir, removedFiles };
}

/**
 * Remove only Ventrilo's known state files and subdirectories inside `homeDir`,
 * then `rmdir` `homeDir` only if it is now empty. Never deletes unrelated user
 * files even when `--home` points at a shared directory.
 */
export async function runRemove(
  options: RemoveOptions = {},
): Promise<RemoveResult> {
  const paths = resolveVentriloPaths(options.homeDir);
  let rootInfo;
  try {
    rootInfo = await lstat(paths.homeDir);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return {
        removedDir: paths.homeDir,
        removedParentDir: false,
        removedEntries: [],
      };
    }
    throw error;
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error(`Refusing to remove non-directory path: ${paths.homeDir}`);
  }

  const removedEntries: string[] = [];
  const directSocketPath = join(paths.homeDir, 'native.sock');
  const knownFiles = [
    paths.accessKeyPath,
    paths.nativeTokenPath,
    directSocketPath,
    paths.oauthClientPath,
    paths.lockPath,
  ];
  const secretFileNames = new Set([
    basename(paths.accessKeyPath),
    basename(paths.nativeTokenPath),
    basename(paths.oauthClientPath),
  ]);

  for (const fullPath of knownFiles) {
    if (await removeKnownFile(fullPath)) {
      removedEntries.push(basename(fullPath));
    }
  }

  // Clean up any leftover atomic temp files from interrupted secret writes.
  const rootEntries = await readdir(paths.homeDir, { withFileTypes: true });
  for (const entry of rootEntries) {
    if (
      !entry.isSymbolicLink() &&
      entry.isFile() &&
      isKnownTempFile(entry.name, secretFileNames)
    ) {
      await rm(join(paths.homeDir, entry.name), { force: true });
      removedEntries.push(entry.name);
    }
  }

  if (await removeMarkedDirectory(paths.dataDir, isOwnedDataDirectory)) {
    removedEntries.push(basename(paths.dataDir));
  }

  const nativeHostClean = await cleanKnownFilesAndRmdir(
    paths.nativeHostDir,
    (name) =>
      nativeHostKnownFiles.has(name) ||
      isKnownTempFile(name, nativeHostKnownFiles),
  );
  if (nativeHostClean.removedDir) {
    removedEntries.push(basename(paths.nativeHostDir));
  } else {
    for (const file of nativeHostClean.removedFiles) {
      removedEntries.push(`${basename(paths.nativeHostDir)}/${file}`);
    }
  }

  const capturesClean = await cleanKnownFilesAndRmdir(
    paths.capturesDir,
    (name) => captureFilePattern.test(name),
  );
  if (capturesClean.removedDir) {
    removedEntries.push(basename(paths.capturesDir));
  } else {
    for (const file of capturesClean.removedFiles) {
      removedEntries.push(`${basename(paths.capturesDir)}/${file}`);
    }
  }

  if (
    await removeMarkedDirectory(paths.extensionDir, isOwnedExtensionDirectory)
  ) {
    removedEntries.push(basename(paths.extensionDir));
  }

  // Clean up any hashed fallback POSIX sockets outside homeDir if present.
  if (process.platform !== 'win32') {
    const candidates = resolveNativeSocketCandidates(paths.homeDir, {
      xdgRuntimeDir: options.xdgRuntimeDir,
    });
    for (const socketPath of candidates) {
      if (socketPath === directSocketPath) continue;
      const sockInfo = await lstat(socketPath).catch(() => null);
      if (sockInfo?.isSocket() === true) {
        await rm(socketPath, { force: true });
      }
    }
  }

  const removedParentDir = await tryRmdirIfEmpty(paths.homeDir);

  return {
    removedDir: paths.homeDir,
    removedParentDir,
    removedEntries,
  };
}
