import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import {
  basename,
  dirname,
  join,
  posix as posixPath,
  resolve,
  win32 as win32Path,
} from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { z } from 'zod';

const execFileAsync = promisify(execFile);

export const npxCommand = process.platform === 'win32' ? 'npx.cmd' : 'npx';

/** Format a pasted path for PowerShell or a POSIX shell. MCP args stay raw. */
export function quoteShellPath(path: string): string {
  const escapeQuote = process.platform === 'win32' ? "''" : "'\\''";
  return `'${path.replaceAll("'", escapeQuote)}'`;
}

export const localHost = '127.0.0.1';
export const localPort = 47821;
export const localOrigin = `http://${localHost}:${String(localPort)}`;
export const localCliEnableUrl = 'https://mcp.ventrilo.ai/local-cli';
export const ownershipMarker = '.ventrilo-extension-out';
export const dataDirOwnershipMarker = '.ventrilo-data-dir';
export const extensionVersionFile = '.ventrilo-extension-version.json';
export const captureFilePattern =
  /^ventrilo-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/u;

const windowsCsvSidLinePattern = /^"[^"]*","(S-1-\d+(?:-\d+)+)"$/u;
const windowsSidExactPattern = /^S-1-\d+(?:-\d+)+$/u;

export type ExecFileRunner = (
  file: string,
  args: readonly string[],
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

/** Shared default runner for `execFile` across CLI modules. */
export const defaultExecFile: ExecFileRunner = (file, args) =>
  execFileAsync(file, [...args], { encoding: 'utf8' });

/** Extract Node errno code string from an unknown thrown value. */
export function errorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : '';
}

let cachedWindowsSid: string | null | undefined;

export const extensionManifestSchema = z.strictObject({
  packageName: z.string().min(1),
  packageVersion: z.string().min(1),
  extensionVersion: z.string().min(1),
  extensionId: z.string().regex(/^[a-p]{32}$/u),
  serverOrigin: z.literal(localOrigin),
  files: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/u)),
});
export type PackagedExtensionManifest = z.infer<typeof extensionManifestSchema>;

export const installedVersionSchema = z.strictObject({
  packageVersion: z.string().min(1),
  extensionVersion: z.string().min(1),
  extensionId: z.string().regex(/^[a-p]{32}$/u),
  manifestHash: z.string().regex(/^[0-9a-f]{64}$/u),
});
export type InstalledExtensionMeta = z.infer<typeof installedVersionSchema>;

export interface VentriloPaths {
  readonly homeDir: string;
  readonly accessKeyPath: string;
  readonly nativeTokenPath: string;
  readonly nativeHostDir: string;
  readonly capturesDir: string;
  readonly dataDir: string;
  readonly extensionDir: string;
  readonly oauthClientPath: string;
  readonly lockPath: string;
}

export function resolveVentriloPaths(customHome?: string): VentriloPaths {
  const homeDir = resolve(customHome ?? join(homedir(), '.ventrilo'));
  return {
    homeDir,
    accessKeyPath: join(homeDir, 'access-key'),
    nativeTokenPath: join(homeDir, 'native-token'),
    nativeHostDir: join(homeDir, 'native-host'),
    capturesDir: join(homeDir, 'captures'),
    dataDir: join(homeDir, 'data'),
    extensionDir: join(homeDir, 'extension'),
    oauthClientPath: join(homeDir, 'stdio-oauth.json'),
    lockPath: join(homeDir, 'server.lock'),
  };
}

/**
 * Resolve the packaged npm directory containing `worker/`, `extension/`,
 * `extension-manifest.json`, and `package.json`. Supports running from either
 * the built `dist/npm/bin/ventrilo.js` package or an explicit `VENTRILO_PACKAGE_ROOT`.
 */
export function resolvePackageRoot(): string {
  const envRoot = process.env['VENTRILO_PACKAGE_ROOT'];
  if (envRoot !== undefined && envRoot.trim() !== '') return resolve(envRoot);
  const currentDir = dirname(fileURLToPath(import.meta.url));
  // Compiled binary sits at <pkg>/bin/ventrilo.js; source sits at <repo>/cli/paths.ts.
  const candidate = resolve(currentDir, '..');
  if (basename(currentDir) === 'cli') return resolve(candidate, 'dist', 'npm');
  return candidate;
}

export async function readPackageMeta(packageRoot: string): Promise<{
  readonly name: string;
  readonly version: string;
}> {
  const raw: unknown = JSON.parse(
    await readFile(join(packageRoot, 'package.json'), 'utf8'),
  );
  return z
    .object({ name: z.string().min(1), version: z.string().min(1) })
    .parse(raw);
}

export async function readPackagedExtensionManifest(
  packageRoot: string,
): Promise<{
  readonly manifest: PackagedExtensionManifest;
  readonly manifestHash: string;
}> {
  const raw = await readFile(
    join(packageRoot, 'extension-manifest.json'),
    'utf8',
  );
  const manifest = extensionManifestSchema.parse(JSON.parse(raw));
  const manifestHash = createHash('sha256').update(raw).digest('hex');
  return { manifest, manifestHash };
}

/** Parse a Windows user SID strictly from column 2 of `whoami /user /fo csv /nh`. */
export function parseWindowsUserSid(output: string): string | null {
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === '') continue;
    const match = windowsCsvSidLinePattern.exec(line);
    if (match?.[1] !== undefined) return match[1];
  }
  return null;
}

async function resolveWindowsUserSid(
  runExec: ExecFileRunner,
  useCache: boolean,
): Promise<string | null> {
  if (useCache && cachedWindowsSid !== undefined) return cachedWindowsSid;
  try {
    const { stdout } = await runExec('whoami.exe', [
      '/user',
      '/fo',
      'csv',
      '/nh',
    ]);
    const sid = parseWindowsUserSid(stdout);
    if (useCache) cachedWindowsSid = sid;
    return sid;
  } catch {
    if (useCache) cachedWindowsSid = null;
    return null;
  }
}

/**
 * Tighten Windows NTFS ACLs on `targetPath` using the current user's resolved
 * SID (`*S-1-...`). Emits a loud stderr warning without crashing if `whoami` or
 * `icacls` fails.
 */
export async function tightenWindowsOwnerAcl(
  targetPath: string,
  kind: 'file' | 'dir',
  options: {
    readonly runExec?: ExecFileRunner | undefined;
    readonly warn?: ((message: string) => void) | undefined;
    readonly sid?: string | null | undefined;
  } = {},
): Promise<boolean> {
  const runExec = options.runExec ?? defaultExecFile;
  const warn =
    options.warn ??
    ((message: string) => {
      process.stderr.write(`${message}\n`);
    });
  const sid =
    options.sid !== undefined
      ? options.sid
      : await resolveWindowsUserSid(runExec, options.runExec === undefined);
  if (sid === null || !windowsSidExactPattern.test(sid)) {
    warn(
      `WARNING: Could not resolve Windows user SID via whoami /user; permissions on ${targetPath} may be broader than owner-only.`,
    );
    return false;
  }
  const grant = kind === 'dir' ? `*${sid}:(OI)(CI)F` : `*${sid}:(F)`;
  try {
    await runExec('icacls.exe', [
      targetPath,
      '/inheritance:r',
      '/grant:r',
      grant,
    ]);
    return true;
  } catch (cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    warn(
      `WARNING: Could not tighten Windows ACLs on ${targetPath} (${detail}). Permissions may be broader than owner-only.`,
    );
    return false;
  }
}

function isProtectedRootDir(dir: string): boolean {
  const hostNormalized = resolve(dir).toLowerCase();
  if (
    hostNormalized === resolve(tmpdir()).toLowerCase() ||
    hostNormalized === resolve(homedir()).toLowerCase() ||
    dirname(hostNormalized) === hostNormalized
  ) {
    return true;
  }
  const winNormalized = win32Path.resolve(dir).toLowerCase();
  return win32Path.dirname(winNormalized) === winNormalized;
}

async function tightenWindowsDirAclIfSafe(
  dir: string,
  options: {
    readonly runExec?: ExecFileRunner | undefined;
    readonly warn?: ((message: string) => void) | undefined;
  } = {},
): Promise<void> {
  if (isProtectedRootDir(dir)) return;
  await tightenWindowsOwnerAcl(dir, 'dir', {
    runExec: options.runExec,
    warn: options.warn,
  });
}

export type PosixPathKind = 'dir' | 'file' | 'socket';

function matchesPosixKind(
  info: Awaited<ReturnType<typeof lstat>>,
  kind: PosixPathKind,
): boolean {
  switch (kind) {
    case 'dir':
      return info.isDirectory();
    case 'file':
      return info.isFile();
    case 'socket':
      return info.isSocket();
  }
}

const posixKindLabel: Record<PosixPathKind, string> = {
  dir: 'directory',
  file: 'file',
  socket: 'Unix domain socket',
};

async function assertRealDirectory(
  targetPath: string,
  allowMissing: boolean,
): Promise<void> {
  let info;
  try {
    info = await lstat(targetPath);
  } catch (error) {
    if (allowMissing && errorCode(error) === 'ENOENT') return;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(
      `Refusing unsafe path (not a real directory): ${targetPath}`,
    );
  }
}

/**
 * Single owner for `lstat` path-kind and POSIX ownership/permission checks:
 * rejects symlinks and wrong file kinds everywhere, and foreign UIDs or
 * non-owner mode bits (`0o077`) on POSIX. When `tightenMode` is supplied,
 * broad owner-owned POSIX permissions are `chmod`ed and re-verified once.
 */
export async function assertOwnerOnlyPosixPath(
  targetPath: string,
  kind: PosixPathKind,
  options: {
    readonly allowMissing?: boolean | undefined;
    readonly tightenMode?: number | undefined;
    readonly platform?: NodeJS.Platform | undefined;
  } = {},
): Promise<'ok' | 'missing'> {
  const platform = options.platform ?? process.platform;
  let info;
  try {
    info = await lstat(targetPath);
  } catch (error) {
    if (options.allowMissing === true && errorCode(error) === 'ENOENT') {
      return 'missing';
    }
    throw error;
  }
  const label = posixKindLabel[kind];
  if (info.isSymbolicLink() || !matchesPosixKind(info, kind)) {
    throw new Error(
      `Refusing unsafe path (not a real ${label}): ${targetPath}`,
    );
  }
  if (platform === 'win32') return 'ok';
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    throw new Error(`Refusing ${label} owned by another user: ${targetPath}`);
  }
  if ((info.mode & 0o077) !== 0) {
    if (options.tightenMode !== undefined) {
      await chmod(targetPath, options.tightenMode);
      return assertOwnerOnlyPosixPath(targetPath, kind, {
        allowMissing: options.allowMissing,
        platform,
      });
    }
    throw new Error(
      `Refusing ${label} with non-owner permissions (${(info.mode & 0o777).toString(8)}): ${targetPath}`,
    );
  }
  return 'ok';
}

/**
 * Create `dir` (if missing) and enforce owner-only permissions (`0700` on POSIX,
 * SID-scoped NTFS ACLs on Windows), refusing symlinks or foreign-owned dirs.
 */
export async function ensureOwnerOnlyDir(
  dir: string,
  options: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly runExec?: ExecFileRunner | undefined;
    readonly warn?: ((message: string) => void) | undefined;
  } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const resolved = resolve(dir);
  await assertRealDirectory(resolved, true);
  await mkdir(resolved, { recursive: true, mode: 0o700 });
  if (platform === 'win32') {
    await assertOwnerOnlyPosixPath(resolved, 'dir', { platform });
    await tightenWindowsDirAclIfSafe(resolved, options);
    return;
  }
  await assertOwnerOnlyPosixPath(resolved, 'dir', {
    platform,
    tightenMode: 0o700,
  });
}

/**
 * Atomically create a new owner-only file (`O_EXCL`, mode `0600`) and write
 * `content` to it. Unlinks `filePath` on failure only after `open` succeeded so
 * an `EEXIST` error never removes a pre-existing file or symlink.
 */
export async function writeExclusiveOwnerFile(
  filePath: string,
  content: string | Buffer,
): Promise<void> {
  const handle = await open(filePath, 'wx', 0o600);
  let closed = false;
  try {
    if (process.platform !== 'win32') await handle.chmod(0o600);
    if (typeof content === 'string') {
      await handle.writeFile(content, 'utf8');
    } else {
      await handle.writeFile(content);
    }
    await handle.close();
    closed = true;
  } catch (error) {
    if (!closed) await handle.close().catch(() => undefined);
    await rm(filePath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function writeOwnerOnlyFile(
  filePath: string,
  content: string,
  options: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly runExec?: ExecFileRunner | undefined;
    readonly warn?: ((message: string) => void) | undefined;
  } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const resolvedFile = resolve(filePath);
  const dir = dirname(resolvedFile);
  await assertRealDirectory(dir, true);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await assertRealDirectory(dir, false);
  const tmpPath = join(
    dir,
    `.${basename(resolvedFile)}.${randomBytes(12).toString('hex')}.tmp`,
  );
  if (platform === 'win32') {
    await tightenWindowsDirAclIfSafe(dir, options);
    // Create an empty exclusive temp file, tighten its SID ACLs BEFORE writing
    // secret bytes, then write and atomically rename into place.
    const handle = await open(tmpPath, 'wx', 0o600);
    await handle.close();
    try {
      await tightenWindowsOwnerAcl(tmpPath, 'file', {
        runExec: options.runExec,
        warn: options.warn,
      });
      await writeFile(tmpPath, content, 'utf8');
      await rename(tmpPath, resolvedFile);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return;
  }
  await writeExclusiveOwnerFile(tmpPath, content);
  try {
    await rename(tmpPath, resolvedFile);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function sha256File(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

type CollectFilesResult =
  | { readonly ok: true; readonly files: string[] }
  | { readonly ok: false; readonly reason: string };

async function collectFiles(
  root: string,
  prefix = '',
): Promise<CollectFilesResult> {
  const entries = await readdir(root, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      return {
        ok: false,
        reason: `Unexpected symbolic link in extension directory: ${rel}`,
      };
    }
    if (
      prefix === '' &&
      (entry.name === ownershipMarker || entry.name === extensionVersionFile)
    ) {
      if (!entry.isFile()) {
        return {
          ok: false,
          reason: `Unexpected non-regular file in extension directory: ${rel}`,
        };
      }
      continue;
    }
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      const child = await collectFiles(full, rel);
      if (!child.ok) return child;
      files.push(...child.files);
    } else if (entry.isFile()) {
      files.push(rel);
    } else {
      return {
        ok: false,
        reason: `Unexpected non-regular file in extension directory: ${rel}`,
      };
    }
  }
  return { ok: true, files: files.sort() };
}

/** Verify every file in `dir` matches the packaged extension manifest SHA-256s. */
export async function verifyExtensionDirectory(
  dir: string,
  expected: PackagedExtensionManifest,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly reason: string }
> {
  let info;
  try {
    info = await stat(dir);
  } catch {
    return { ok: false, reason: `Extension directory does not exist: ${dir}` };
  }
  if (!info.isDirectory())
    return { ok: false, reason: `Not a directory: ${dir}` };
  const collected = await collectFiles(dir);
  if (!collected.ok) return collected;
  const actualFiles = collected.files;
  const expectedFiles = Object.keys(expected.files).sort();
  if (actualFiles.length !== expectedFiles.length) {
    return {
      ok: false,
      reason: `Extension file count mismatch (found ${String(actualFiles.length)}, expected ${String(expectedFiles.length)}).`,
    };
  }
  for (let index = 0; index < expectedFiles.length; index += 1) {
    const rel = expectedFiles[index];
    if (rel === undefined || actualFiles[index] !== rel)
      return {
        ok: false,
        reason: `Extension file list mismatch at ${rel ?? 'end'}.`,
      };
    const expectedHash = expected.files[rel];
    const actualHash = await sha256File(join(dir, ...rel.split('/')));
    if (actualHash !== expectedHash)
      return {
        ok: false,
        reason: `Extension file hash mismatch for ${rel}.`,
      };
  }
  return { ok: true };
}

export interface ExternalOpenCommand {
  readonly file: string;
  readonly args: readonly string[];
  readonly allowExitCode1: boolean;
}

function hasControlChars(value: string): boolean {
  return (
    value === '' ||
    value.includes('\0') ||
    value.includes('\r') ||
    value.includes('\n')
  );
}

/** Resolve a shell-free OS command to open an `http:` or `https:` URL. */
export function resolveExternalUrlOpenCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): ExternalOpenCommand | null {
  if (hasControlChars(url)) return null;
  const parsed = URL.parse(url);
  if (
    parsed === null ||
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
  ) {
    return null;
  }
  if (platform === 'win32') {
    return {
      file: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', parsed.href],
      allowExitCode1: false,
    };
  }
  return {
    file: platform === 'darwin' ? 'open' : 'xdg-open',
    args: [parsed.href],
    allowExitCode1: false,
  };
}

/** Resolve a shell-free OS command to open an absolute local directory path. */
export function resolveExternalDirectoryOpenCommand(
  dirPath: string,
  platform: NodeJS.Platform = process.platform,
): ExternalOpenCommand | null {
  if (hasControlChars(dirPath)) return null;
  if (platform === 'win32') {
    // Require a concrete Windows drive path (reject UNC shares, URI schemes, and flags).
    if (!/^[a-zA-Z]:[\\/]/u.test(dirPath)) return null;
    return {
      file: 'explorer.exe',
      args: [win32Path.resolve(dirPath)],
      allowExitCode1: true,
    };
  }
  if (!dirPath.startsWith('/')) return null;
  const absolute = posixPath.resolve(dirPath);
  return {
    file: platform === 'darwin' ? 'open' : 'xdg-open',
    args: [absolute],
    allowExitCode1: false,
  };
}

async function runExternalOpenCommand(
  command: ExternalOpenCommand | null,
  runExec: ExecFileRunner = (file, args) =>
    execFileAsync(file, [...args], { encoding: 'utf8', timeout: 10_000 }),
): Promise<boolean> {
  if (command === null) return false;
  try {
    await runExec(command.file, command.args);
    return true;
  } catch (error: unknown) {
    if (
      command.allowExitCode1 &&
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 1
    ) {
      return true;
    }
    return false;
  }
}

export function openExternalUrl(
  url: string,
  options: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly runExec?: ExecFileRunner | undefined;
  } = {},
): Promise<boolean> {
  return runExternalOpenCommand(
    resolveExternalUrlOpenCommand(url, options.platform),
    options.runExec,
  );
}

export function openExternalDirectory(
  dirPath: string,
  options: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly runExec?: ExecFileRunner | undefined;
  } = {},
): Promise<boolean> {
  return runExternalOpenCommand(
    resolveExternalDirectoryOpenCommand(dirPath, options.platform),
    options.runExec,
  );
}
