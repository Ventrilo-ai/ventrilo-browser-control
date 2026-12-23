import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  access,
  chmod,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import {
  dirname,
  isAbsolute,
  join,
  posix as posixPath,
  resolve,
  win32 as win32Path,
} from 'node:path';

import { z } from 'zod';

import {
  assertOwnerOnlyPosixPath,
  defaultExecFile,
  ensureOwnerOnlyDir,
  errorCode,
  resolveVentriloPaths,
  writeOwnerOnlyFile,
  type ExecFileRunner,
} from './paths.ts';

export const nativeHostName = 'ai.ventrilo.browser_control';
export const maxNativeMessageBytes = 1024 * 1024;
export const nativeIpcProtocolVersion = 2;
export const nativeTokenPattern = /^[0-9a-f]{64}$/u;
export const nativeNoncePattern = /^[0-9a-f]{32}$/u;
const nativeIpcMacDomain = 'ventrilo-native-ipc-v2:';

/** Shared Mode 1a extension-to-host and v2 mutually authenticated local IPC wire schemas. */
export const nativeHelloSchema = z.object({
  kind: z.literal('hello'),
  extensionId: z.string().min(1),
  extensionVersion: z.string().min(1),
});
export type NativeHello = z.infer<typeof nativeHelloSchema>;

export const ipcHelloSchema = z.object({
  kind: z.literal('hello'),
  v: z.literal(nativeIpcProtocolVersion),
  clientNonce: z.string().regex(nativeNoncePattern),
});
export type IpcHello = z.infer<typeof ipcHelloSchema>;

export const ipcHelloVersionProbeSchema = z.object({
  kind: z.literal('hello'),
  v: z.int().positive(),
});

export const ipcChallengeSchema = z.object({
  kind: z.literal('challenge'),
  v: z.literal(nativeIpcProtocolVersion),
  hostNonce: z.string().regex(nativeNoncePattern),
  hostMac: z.string().regex(nativeTokenPattern),
});
export type IpcChallenge = z.infer<typeof ipcChallengeSchema>;

export const ipcChallengeVersionProbeSchema = z.object({
  kind: z.literal('challenge'),
  v: z.int().positive(),
});

export const ipcAuthenticatedRequestSchema = z.object({
  kind: z.literal('request'),
  v: z.literal(nativeIpcProtocolVersion),
  clientMac: z.string().regex(nativeTokenPattern),
  action: z.record(z.string(), z.unknown()),
});
export type IpcAuthenticatedRequest = z.infer<
  typeof ipcAuthenticatedRequestSchema
>;

export const ipcReplySchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
export type IpcReply = z.infer<typeof ipcReplySchema>;

/**
 * Bounded O(n) newline-delimited Buffer frame reader shared by both
 * `cli/native-host.ts` and `cli/actions.ts`.
 */
export function createBoundedLineReader(options: {
  readonly maxBytes: number;
  readonly isClosed: () => boolean;
  readonly onLine: (line: string) => void;
  readonly onOversize: () => void;
}): {
  readonly push: (chunk: Buffer) => void;
  readonly flushRemainder: () => string;
  readonly reset: () => void;
} {
  const chunks: Buffer[] = [];
  let rawBytes = 0;

  const reset = (): void => {
    chunks.length = 0;
    rawBytes = 0;
  };

  return {
    push(chunk: Buffer): void {
      if (options.isClosed()) return;
      let current = chunk;
      while (!options.isClosed() && current.byteLength > 0) {
        const newlineOffset = current.indexOf(0x0a);
        if (newlineOffset === -1) {
          rawBytes += current.byteLength;
          if (rawBytes > options.maxBytes) {
            reset();
            options.onOversize();
            return;
          }
          chunks.push(current);
          return;
        }
        if (rawBytes + newlineOffset > options.maxBytes) {
          reset();
          options.onOversize();
          return;
        }
        const lineBuffer =
          chunks.length === 0
            ? current.subarray(0, newlineOffset)
            : Buffer.concat([...chunks, current.subarray(0, newlineOffset)]);
        reset();
        current = current.subarray(newlineOffset + 1);
        options.onLine(lineBuffer.toString('utf8').trim());
      }
    },
    flushRemainder(): string {
      if (chunks.length === 0) return '';
      const text = Buffer.concat(chunks).toString('utf8').trim();
      reset();
      return text;
    },
    reset,
  };
}

/** All official and open-source extension IDs permitted to connect to the local native host. */
export const allowedExtensionOrigins: readonly string[] = [
  'chrome-extension://lmpoohfhlmpcnkhajlomnblkdaanncip/', // Official Chrome Web Store
  'chrome-extension://coiphmhkoikcbpjlficfbikdfhdaijeb/', // Community Self-Hosted
  'chrome-extension://bhkaimpfpefnhcjmgedegogehigfimnd/', // Local CLI Unpacked
];

/** Generate a 256-bit hex secret used to mutually authenticate local Mode 1a IPC peers. */
export function generateNativeToken(): string {
  return randomBytes(32).toString('hex');
}

/** Compute a domain-separated HMAC-SHA256 tag for the Mode 1a mutual IPC handshake. */
export function computeNativeIpcMac(
  token: string,
  role: 'host' | 'client',
  clientNonce: string,
  hostNonce: string,
): string {
  return createHmac('sha256', token)
    .update(nativeIpcMacDomain)
    .update(role)
    .update(':')
    .update(clientNonce)
    .update(':')
    .update(hostNonce)
    .digest('hex');
}

/** Constant-time verification of a Mode 1a mutual IPC handshake MAC. */
export function verifyNativeIpcMac(
  token: string,
  role: 'host' | 'client',
  clientNonce: string,
  hostNonce: string,
  mac: unknown,
): boolean {
  if (
    !nativeTokenPattern.test(token) ||
    !nativeNoncePattern.test(clientNonce) ||
    !nativeNoncePattern.test(hostNonce) ||
    typeof mac !== 'string' ||
    !nativeTokenPattern.test(mac)
  ) {
    return false;
  }
  const expected = computeNativeIpcMac(token, role, clientNonce, hostNonce);
  return timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(expected, 'hex'));
}

/**
 * Read `~/.ventrilo/native-token` while failing closed on symlinks, foreign
 * owners, or non-owner POSIX permission bits. Returns `null` only if absent.
 */
export async function readNativeToken(homeDir: string): Promise<string | null> {
  const { nativeTokenPath } = resolveVentriloPaths(homeDir);
  const state = await assertOwnerOnlyPosixPath(nativeTokenPath, 'file', {
    allowMissing: true,
  });
  if (state === 'missing') return null;
  let raw: string;
  try {
    raw = (await readFile(nativeTokenPath, 'utf8')).trim();
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
  if (!nativeTokenPattern.test(raw)) {
    throw new Error(
      `Malformed native IPC token at ${nativeTokenPath}. Close Chrome, move this file aside, then rerun init with the same home and reopen Chrome.`,
    );
  }
  return raw;
}

/** Read an existing valid per-home native IPC token or generate and persist a fresh one. */
export async function ensureNativeToken(homeDir: string): Promise<string> {
  const existing = await readNativeToken(homeDir);
  if (existing !== null) return existing;
  const { nativeTokenPath } = resolveVentriloPaths(homeDir);
  const token = generateNativeToken();
  await writeOwnerOnlyFile(nativeTokenPath, `${token}\n`);
  return token;
}

/** Encode one JSON message with Chrome Native Messaging's 4-byte uint32 LE framing. */
export function encodeNativeMessage(message: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(message), 'utf8');
  if (payload.byteLength > maxNativeMessageBytes) {
    throw new Error(
      `Native message exceeds 1 MiB limit (${String(payload.byteLength)} bytes).`,
    );
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.byteLength, 0);
  return Buffer.concat([header, payload]);
}

/** Stateful incremental parser for Chrome Native Messaging 4-byte LE framed streams. */
export function createNativeFrameDecoder(
  onMessage: (message: unknown) => void,
  onError?: (error: Error) => void,
): (chunk: Buffer) => void {
  let buffer: Buffer = Buffer.alloc(0);
  return (chunk: Buffer) => {
    buffer = buffer.byteLength === 0 ? chunk : Buffer.concat([buffer, chunk]);
    while (buffer.byteLength >= 4) {
      const length = buffer.readUInt32LE(0);
      if (length === 0 || length > maxNativeMessageBytes) {
        onError?.(
          new Error(`Invalid native message frame length: ${String(length)}.`),
        );
        buffer = Buffer.alloc(0);
        return;
      }
      if (buffer.byteLength < 4 + length) return;
      const body = buffer.subarray(4, 4 + length).toString('utf8');
      buffer = buffer.subarray(4 + length);
      try {
        onMessage(JSON.parse(body));
      } catch (cause) {
        onError?.(
          new Error('Malformed JSON in native messaging frame.', { cause }),
        );
      }
    }
  };
}

export const maxReassembledPayloadBytes = 32 * 1024 * 1024;
export const maxPendingChunkRequests = 32;

const chunkSchema = z.object({
  kind: z.literal('chunk'),
  id: z.string().min(1),
  index: z.int().nonnegative(),
  count: z.int().positive().max(256),
  data: z.string(),
});

export interface ChunkReassemblerOptions {
  readonly isExpectedId?: ((id: string) => boolean) | undefined;
  readonly maxPayloadBytes?: number | undefined;
  readonly maxPendingRequests?: number | undefined;
}

/** Outcome of feeding one native message frame into `ChunkReassembler.push`. */
export type ChunkPushResult =
  | { readonly status: 'incomplete' }
  | { readonly status: 'error'; readonly id: string; readonly error: Error }
  | {
      readonly status: 'complete';
      readonly id: string;
      readonly payload: unknown;
    };

export interface ChunkReassembler {
  readonly push: (raw: unknown) => ChunkPushResult;
  readonly clear: (id: string) => void;
}

/** Reassemble chunked extension replies (e.g., PNG screenshots > 600 KiB). */
export function createChunkReassembler(
  options: ChunkReassemblerOptions = {},
): ChunkReassembler {
  const isExpectedId = options.isExpectedId;
  const maxPayloadBytes = options.maxPayloadBytes ?? maxReassembledPayloadBytes;
  const maxPendingRequests =
    options.maxPendingRequests ?? maxPendingChunkRequests;
  const pending = new Map<
    string,
    {
      readonly count: number;
      readonly parts: Map<number, string>;
      bytes: number;
    }
  >();
  let totalBytes = 0;

  function deleteEntry(id: string): void {
    const existing = pending.get(id);
    if (existing === undefined) return;
    totalBytes -= existing.bytes;
    pending.delete(id);
  }

  return {
    push(raw: unknown): ChunkPushResult {
      const parsed = chunkSchema.safeParse(raw);
      if (!parsed.success) return { status: 'incomplete' };
      const { id, index, count, data } = parsed.data;
      if (isExpectedId !== undefined && !isExpectedId(id)) {
        return { status: 'incomplete' };
      }
      if (index >= count) {
        deleteEntry(id);
        return {
          status: 'error',
          id,
          error: new Error('Invalid chunk index in native messaging reply.'),
        };
      }
      let entry = pending.get(id);
      if (entry !== undefined && entry.count !== count) {
        deleteEntry(id);
        return {
          status: 'error',
          id,
          error: new Error(
            'Inconsistent chunk count in native messaging reply.',
          ),
        };
      }
      if (entry === undefined && pending.size >= maxPendingRequests) {
        return {
          status: 'error',
          id,
          error: new Error('Too many pending chunked native replies.'),
        };
      }
      const chunkBytes = Buffer.byteLength(data, 'utf8');
      const previousPart = entry?.parts.get(index);
      const previousBytes =
        previousPart === undefined
          ? 0
          : Buffer.byteLength(previousPart, 'utf8');
      const nextEntryBytes = (entry?.bytes ?? 0) - previousBytes + chunkBytes;
      const nextTotalBytes = totalBytes - previousBytes + chunkBytes;
      if (
        nextEntryBytes > maxPayloadBytes ||
        nextTotalBytes > maxPayloadBytes
      ) {
        deleteEntry(id);
        return {
          status: 'error',
          id,
          error: new Error(
            `Chunked native reply exceeds ${String(maxPayloadBytes)} byte limit.`,
          ),
        };
      }
      if (entry === undefined) {
        entry = { count, parts: new Map(), bytes: 0 };
        pending.set(id, entry);
      }
      entry.parts.set(index, data);
      entry.bytes = nextEntryBytes;
      totalBytes = nextTotalBytes;
      if (entry.parts.size < count) return { status: 'incomplete' };
      deleteEntry(id);
      const assembled: string[] = [];
      for (let i = 0; i < count; i += 1) {
        const part = entry.parts.get(i);
        if (part === undefined) {
          return {
            status: 'error',
            id,
            error: new Error('Missing chunk in native messaging reply.'),
          };
        }
        assembled.push(part);
      }
      try {
        const payload: unknown = JSON.parse(assembled.join(''));
        return { status: 'complete', id, payload };
      } catch (cause) {
        return {
          status: 'error',
          id,
          error: new Error('Malformed JSON in reassembled native reply.', {
            cause,
          }),
        };
      }
    },
    clear(id: string): void {
      deleteEntry(id);
    },
  };
}

/** Owner-only local IPC endpoint (Unix domain socket on POSIX, salted per-home named pipe on Windows). */
const maxPosixSocketBytes = 96;

export interface ResolveNativeSocketOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly nativeToken?: string | undefined;
  readonly xdgRuntimeDir?: string | undefined;
}

/**
 * Return ordered local IPC endpoint candidates for `homeDir`. When a long
 * POSIX `--home` exceeds the 96-byte `sun_path` budget, returns both the
 * `$XDG_RUNTIME_DIR` candidate (when applicable) and the per-UID `tmpdir()`
 * candidate so CLI probing and `remove` match even when Chrome and the shell
 * disagree on `$XDG_RUNTIME_DIR`.
 */
export function resolveNativeSocketCandidates(
  homeDir: string,
  options: ResolveNativeSocketOptions = {},
): readonly string[] {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    const token = options.nativeToken;
    if (token === undefined || !nativeTokenPattern.test(token)) {
      throw new Error(
        'A valid native IPC token is required to resolve the Windows named pipe path.',
      );
    }
    const normalizedHome = win32Path.resolve(homeDir).toLowerCase();
    const digest = createHash('sha256')
      .update('ventrilo-win32-pipe-v2:')
      .update(normalizedHome)
      .update('\0')
      .update(token)
      .digest('hex')
      .slice(0, 32);
    return [`\\\\.\\pipe\\ventrilo-bc-${digest}`];
  }
  const resolvedHome = resolve(homeDir);
  const direct = join(resolvedHome, 'native.sock');
  if (Buffer.byteLength(direct, 'utf8') <= maxPosixSocketBytes) return [direct];
  // macOS caps sockaddr_un.sun_path at 104 bytes (Linux at 108). Prefer user-owned
  // $XDG_RUNTIME_DIR when set and short enough, otherwise fall back to an
  // owner-only per-UID directory under tmpdir().
  const digest = createHash('sha256')
    .update(resolvedHome)
    .digest('hex')
    .slice(0, 16);
  const candidates: string[] = [];
  const addIfShort = (candidate: string): void => {
    if (
      Buffer.byteLength(candidate, 'utf8') <= maxPosixSocketBytes &&
      !candidates.includes(candidate)
    ) {
      candidates.push(candidate);
    }
  };
  const xdg = options.xdgRuntimeDir ?? process.env['XDG_RUNTIME_DIR'];
  if (xdg !== undefined && xdg.trim() !== '' && isAbsolute(xdg)) {
    addIfShort(join(resolve(xdg), 'ventrilo', `${digest}.sock`));
  }
  const uid =
    typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  const tmpCandidate = join(tmpdir(), `ventrilo-ipc-${uid}`, `${digest}.sock`);
  if (!candidates.includes(tmpCandidate)) {
    candidates.push(tmpCandidate);
  }
  // When XDG_RUNTIME_DIR is absent in a Linux shell (e.g. SSH/tmux) while
  // desktop Chrome inherited /run/user/<uid>, probe that standard path second.
  if (
    platform === 'linux' &&
    options.xdgRuntimeDir === undefined &&
    (process.env['XDG_RUNTIME_DIR'] === undefined ||
      process.env['XDG_RUNTIME_DIR'].trim() === '') &&
    typeof process.getuid === 'function'
  ) {
    addIfShort(join('/run/user', uid, 'ventrilo', `${digest}.sock`));
  }
  return candidates;
}

export function resolveNativeSocketPath(
  homeDir: string,
  options: ResolveNativeSocketOptions = {},
): string {
  const first = resolveNativeSocketCandidates(homeDir, options)[0];
  if (first === undefined) {
    throw new Error('Could not resolve native IPC socket path.');
  }
  return first;
}

export interface NativeManifestSpec {
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly type: 'stdio';
  readonly allowed_origins: readonly string[];
}

export function buildNativeHostManifest(
  launcherPath: string,
  extraOrigins: readonly string[] = [],
): NativeManifestSpec {
  return {
    name: nativeHostName,
    description: 'Ventrilo Browser Control local Native Messaging bridge',
    path: resolve(launcherPath),
    type: 'stdio',
    allowed_origins: [
      ...new Set([...allowedExtensionOrigins, ...extraOrigins]),
    ],
  };
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/** Resolve browser NativeMessagingHosts directories on macOS and Linux. */
export async function resolvePosixManifestPaths(
  platform: NodeJS.Platform = process.platform,
  userHome: string = homedir(),
): Promise<readonly string[]> {
  if (platform === 'darwin') {
    const base = join(userHome, 'Library', 'Application Support');
    const primary = join(
      base,
      'Google',
      'Chrome',
      'NativeMessagingHosts',
      `${nativeHostName}.json`,
    );
    const optionalBrowsers = [
      join(base, 'Chromium'),
      join(base, 'BraveSoftware', 'Brave-Browser'),
      join(base, 'Microsoft Edge'),
      join(base, 'Arc', 'User Data'),
    ];
    const paths = [primary];
    for (const browserRoot of optionalBrowsers) {
      if (await pathExists(browserRoot)) {
        paths.push(
          join(browserRoot, 'NativeMessagingHosts', `${nativeHostName}.json`),
        );
      }
    }
    return paths;
  }
  const configRoot =
    process.env['XDG_CONFIG_HOME'] ?? join(userHome, '.config');
  const primary = join(
    configRoot,
    'google-chrome',
    'NativeMessagingHosts',
    `${nativeHostName}.json`,
  );
  const optionalBrowsers = [
    join(configRoot, 'chromium'),
    join(configRoot, 'BraveSoftware', 'Brave-Browser'),
    join(configRoot, 'microsoft-edge'),
  ];
  const paths = [primary];
  for (const browserRoot of optionalBrowsers) {
    if (await pathExists(browserRoot)) {
      paths.push(
        join(browserRoot, 'NativeMessagingHosts', `${nativeHostName}.json`),
      );
    }
  }
  return paths;
}

export interface InstallNativeHostResult {
  readonly launcherPath: string;
  readonly manifestPaths: readonly string[];
  readonly socketPath: string;
}

function escapeShArg(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

function rejectNullByte(value: string, label: string): void {
  if (value.includes('\0')) {
    throw new Error(`Invalid ${label}: contains NUL byte.`);
  }
}

export interface WindowsLauncherFiles {
  readonly runCmd: string;
  readonly bootMjs: string;
  readonly configJson: string;
}

/**
 * Build the hardened Windows Native Messaging launcher triad (`run.cmd`,
 * `boot.mjs`, `native-host-config.json`). CLI entrypoint and `--home` paths
 * travel only through JSON—never through `cmd.exe` batch interpolation—and
 * `run.cmd` disables delayed expansion while escaping `%` in `nodeExe`.
 */
export function buildWindowsLauncherFiles(input: {
  readonly nodeExe: string;
  readonly cliPath: string;
  readonly homeDir: string;
}): WindowsLauncherFiles {
  rejectNullByte(input.nodeExe, 'node executable path');
  rejectNullByte(input.cliPath, 'CLI entrypoint path');
  rejectNullByte(input.homeDir, 'home directory path');
  if (/[\r\n"]/u.test(input.nodeExe)) {
    throw new Error(
      'Invalid Windows node executable path: contains quote or newline.',
    );
  }
  const escapedNodeExe = input.nodeExe.replace(/%/gu, '%%');
  const runCmd = [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    `"${escapedNodeExe}" "%~dp0boot.mjs"`,
    '',
  ].join('\r\n');
  const bootMjs = [
    "import { readFile } from 'node:fs/promises';",
    "import { pathToFileURL } from 'node:url';",
    "const raw = await readFile(new URL('./native-host-config.json', import.meta.url), 'utf8');",
    'const config = JSON.parse(raw);',
    "process.argv = [process.execPath, config.cliPath, 'native-host', '--home', config.homeDir];",
    'await import(pathToFileURL(config.cliPath).href);',
    '',
  ].join('\n');
  const configJson = `${JSON.stringify(
    {
      v: 1,
      cliPath: input.cliPath,
      homeDir: input.homeDir,
    },
    null,
    2,
  )}\n`;
  return { runCmd, bootMjs, configJson };
}

/**
 * Install the Chrome Native Messaging host launcher, per-home IPC secret, and
 * manifest(s) for the current user (no admin/sudo required on macOS, Linux, or Windows HKCU).
 */
export async function installNativeHost(options: {
  readonly homeDir: string;
  readonly cliEntrypoint: string;
  readonly nodeExecutable?: string | undefined;
  readonly manifestDirOverride?: string | undefined;
}): Promise<InstallNativeHostResult> {
  const paths = resolveVentriloPaths(options.homeDir);
  const { homeDir, nativeHostDir } = paths;
  const nodeExe = resolve(options.nodeExecutable ?? process.execPath);
  const entrypoint = resolve(options.cliEntrypoint);
  rejectNullByte(homeDir, 'home directory path');
  rejectNullByte(nodeExe, 'node executable path');
  rejectNullByte(entrypoint, 'CLI entrypoint path');

  await ensureOwnerOnlyDir(homeDir);
  await ensureOwnerOnlyDir(nativeHostDir);
  // Keep the self-contained npm bundle across npx cache eviction. The source
  // entrypoint needs its checkout for relative TypeScript imports.
  let cliPath = entrypoint;
  if (!entrypoint.endsWith('.ts')) {
    cliPath = join(nativeHostDir, 'ventrilo.mjs');
    await writeOwnerOnlyFile(cliPath, await readFile(entrypoint, 'utf8'));
  }
  const nativeToken = await ensureNativeToken(homeDir);

  const isWin = process.platform === 'win32';
  const launcherPath = join(nativeHostDir, isWin ? 'run.cmd' : 'run.sh');
  if (isWin) {
    const files = buildWindowsLauncherFiles({ nodeExe, cliPath, homeDir });
    await writeOwnerOnlyFile(
      join(nativeHostDir, 'native-host-config.json'),
      files.configJson,
    );
    await writeOwnerOnlyFile(join(nativeHostDir, 'boot.mjs'), files.bootMjs);
    await writeOwnerOnlyFile(launcherPath, files.runCmd);
  } else {
    const script = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `exec ${escapeShArg(nodeExe)} ${escapeShArg(cliPath)} native-host --home ${escapeShArg(homeDir)}`,
      '',
    ].join('\n');
    await writeOwnerOnlyFile(launcherPath, script);
    await chmod(launcherPath, 0o700);
  }

  const manifest = buildNativeHostManifest(launcherPath);
  const manifestBody = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestPaths: string[] = [];

  if (options.manifestDirOverride !== undefined) {
    const target = join(
      resolve(options.manifestDirOverride),
      `${nativeHostName}.json`,
    );
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, manifestBody, 'utf8');
    manifestPaths.push(target);
  } else if (isWin) {
    const target = join(nativeHostDir, `${nativeHostName}.json`);
    await writeOwnerOnlyFile(target, manifestBody);
    manifestPaths.push(target);
    await registerWindowsHost(target);
  } else {
    const targets = await resolvePosixManifestPaths();
    for (const target of targets) {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, manifestBody, 'utf8');
      manifestPaths.push(target);
    }
  }

  return {
    launcherPath,
    manifestPaths,
    socketPath: resolveNativeSocketPath(homeDir, { nativeToken }),
  };
}

const manifestPathReaderSchema = z.object({
  path: z.string().min(1),
});

function isContainedPath(
  candidate: string,
  container: string,
  platform: NodeJS.Platform,
): boolean {
  if (platform === 'win32') {
    const rel = win32Path.relative(
      win32Path.resolve(container).toLowerCase(),
      win32Path.resolve(candidate).toLowerCase(),
    );
    return (
      rel !== '' &&
      rel !== '..' &&
      !rel.startsWith('..\\') &&
      !win32Path.isAbsolute(rel)
    );
  }
  const rel = posixPath.relative(
    posixPath.resolve(container),
    posixPath.resolve(candidate),
  );
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith('../') &&
    !posixPath.isAbsolute(rel)
  );
}

async function manifestPointsInsideHome(
  manifestFile: string,
  homeDir: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(manifestFile, 'utf8');
  } catch {
    return false;
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return false;
  }
  const parsed = manifestPathReaderSchema.safeParse(parsedJson);
  if (!parsed.success) return false;
  if (isContainedPath(parsed.data.path, homeDir, platform)) return true;
  if (platform !== 'win32') {
    const [realHome, realLauncher] = await Promise.all([
      realpath(homeDir).catch(() => null),
      realpath(parsed.data.path).catch(() => null),
    ]);
    if (realHome !== null && realLauncher !== null) {
      return isContainedPath(realLauncher, realHome, platform);
    }
  }
  return false;
}

const chromeRegistryKey = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${nativeHostName}`;
const windowsHostKeys = [
  chromeRegistryKey,
  `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${nativeHostName}`,
  `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${nativeHostName}`,
];

async function registerWindowsHost(target: string): Promise<void> {
  for (const regKey of windowsHostKeys) {
    try {
      await defaultExecFile('reg.exe', [
        'add',
        regKey,
        '/ve',
        '/t',
        'REG_SZ',
        '/d',
        target,
        '/f',
      ]);
    } catch (cause) {
      if (regKey === chromeRegistryKey)
        throw new Error(
          'Chrome could not register the Local CLI host. Check Windows registry permissions and rerun init.',
          { cause },
        );
      // Secondary browsers are optional.
    }
  }
}

function parseWindowsRegistryDefaultValue(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /REG_SZ\s+(.+)$/u.exec(line.trim());
    if (match?.[1] !== undefined && match[1].trim() !== '') {
      return match[1].trim();
    }
  }
  return null;
}

export async function windowsChromeHostRegistered(
  manifest: string,
  runExec: ExecFileRunner = defaultExecFile,
): Promise<boolean> {
  try {
    const { stdout } = await runExec('reg.exe', [
      'query',
      chromeRegistryKey,
      '/ve',
    ]);
    const registered = parseWindowsRegistryDefaultValue(stdout);
    return (
      registered !== null && win32Path.relative(manifest, registered) === ''
    );
  } catch {
    return false;
  }
}

async function uninstallWindowsRegistryManifests(
  targetHome: string,
  runExec: ExecFileRunner,
): Promise<readonly string[]> {
  const removed: string[] = [];
  for (const regKey of windowsHostKeys) {
    try {
      const { stdout } = await runExec('reg.exe', ['query', regKey, '/ve']);
      const manifestFile = parseWindowsRegistryDefaultValue(stdout);
      if (manifestFile === null) continue;
      const owned =
        isContainedPath(manifestFile, targetHome, 'win32') ||
        (await manifestPointsInsideHome(manifestFile, targetHome, 'win32'));
      if (!owned) continue;
      await runExec('reg.exe', ['delete', regKey, '/f']);
      removed.push(regKey);
    } catch {
      // Ignore missing keys.
    }
  }
  return removed;
}

function resolveTargetHome(
  homeDir: string | undefined,
  platform: NodeJS.Platform,
): string {
  return platform === 'win32'
    ? win32Path.resolve(homeDir ?? join(homedir(), '.ventrilo'))
    : resolveVentriloPaths(homeDir).homeDir;
}

/**
 * Remove only Native Messaging manifests whose `"path"` points inside the
 * `homeDir` being removed, so `--home <test-dir>` never wipes global manifests
 * belonging to another Ventrilo home.
 */
export async function uninstallNativeHostManifests(
  options: {
    readonly homeDir?: string | undefined;
    readonly manifestPathsOverride?: readonly string[] | undefined;
    readonly platform?: NodeJS.Platform | undefined;
    readonly runExec?: ExecFileRunner | undefined;
  } = {},
): Promise<{ readonly removedManifestPaths: readonly string[] }> {
  const platform = options.platform ?? process.platform;
  const targetHome = resolveTargetHome(options.homeDir, platform);

  if (platform === 'win32' && options.manifestPathsOverride === undefined) {
    return {
      removedManifestPaths: await uninstallWindowsRegistryManifests(
        targetHome,
        options.runExec ?? defaultExecFile,
      ),
    };
  }

  const removedManifestPaths: string[] = [];
  const targets =
    options.manifestPathsOverride ??
    (await resolvePosixManifestPaths(platform));
  for (const target of targets) {
    if (await manifestPointsInsideHome(target, targetHome, platform)) {
      await rm(target, { force: true });
      removedManifestPaths.push(target);
    }
  }
  return { removedManifestPaths };
}

/** Detect whether a Ventrilo Native Messaging manifest is currently installed for `homeDir`. */
export async function isNativeHostManifestInstalled(
  options: {
    readonly homeDir?: string | undefined;
    readonly manifestPathsOverride?: readonly string[] | undefined;
    readonly platform?: NodeJS.Platform | undefined;
  } = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const targetHome = resolveTargetHome(options.homeDir, platform);
  const launcher =
    platform === 'win32'
      ? win32Path.join(targetHome, 'native-host', 'run.cmd')
      : posixPath.join(targetHome, 'native-host', 'run.sh');
  if (!(await pathExists(launcher))) return false;
  if (platform === 'win32' && options.manifestPathsOverride === undefined) {
    const localManifest = win32Path.join(
      targetHome,
      'native-host',
      `${nativeHostName}.json`,
    );
    return (
      (await pathExists(localManifest)) &&
      windowsChromeHostRegistered(localManifest)
    );
  }
  const targets =
    options.manifestPathsOverride ??
    (await resolvePosixManifestPaths(platform));
  for (const target of targets) {
    if (await manifestPointsInsideHome(target, targetHome, platform)) {
      return true;
    }
  }
  return false;
}
