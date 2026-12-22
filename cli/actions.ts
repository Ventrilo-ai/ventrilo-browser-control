import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, readdir, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { z } from 'zod';

import {
  computeNativeIpcMac,
  createBoundedLineReader,
  installNativeHost,
  ipcChallengeSchema,
  ipcChallengeVersionProbeSchema,
  ipcReplySchema,
  isNativeHostManifestInstalled,
  maxReassembledPayloadBytes,
  nativeIpcProtocolVersion,
  readNativeToken,
  resolveNativeSocketCandidates,
  verifyNativeIpcMac,
  type IpcAuthenticatedRequest,
  type IpcHello,
} from './native-messaging.ts';
import {
  assertOwnerOnlyPosixPath,
  captureFilePattern,
  ensureOwnerOnlyDir,
  localCliEnableUrl,
  npxCommand,
  openExternalUrl,
  quoteShellPath,
  resolveVentriloPaths,
  writeExclusiveOwnerFile,
} from './paths.ts';

export const captureMaxAgeMs = 24 * 60 * 60 * 1000;
export const captureMaxFiles = 200;

const pageWithPngSchema = z.looseObject({
  png: z.string().min(1),
  view: z.uuid().optional(),
  title: z.string().optional(),
  url: z.string().optional(),
});

const candidatePageWithPngSchema = z.looseObject({
  png: z.string().min(1),
});

const nestedCandidatePageWithPngSchema = z.looseObject({
  page: candidatePageWithPngSchema,
});

const nestedPageWithPngSchema = z.looseObject({
  page: pageWithPngSchema,
});

async function formatNotRunningError(
  homeDir: string,
  cause?: unknown,
  manifestPathsOverride?: readonly string[],
): Promise<Error> {
  const installed = await isNativeHostManifestInstalled({
    homeDir,
    manifestPathsOverride,
  });
  if (installed) {
    return new Error(
      [
        'Local CLI is not enabled in Chrome or the Ventrilo extension is not connected.',
        `Enable Local CLI in Chrome: ${localCliEnableUrl}`,
        '(If already enabled, make sure Chrome is open with the Ventrilo extension enabled, or reload the extension.)',
      ].join('\n'),
      cause === undefined ? undefined : { cause },
    );
  }
  const homeFlag =
    homeDir === resolveVentriloPaths().homeDir
      ? ''
      : ` --home ${quoteShellPath(homeDir)}`;
  return new Error(
    [
      'Local CLI host missing or registered for another home.',
      `1. Install the host: ${npxCommand} -y @ventrilo-ai/browser-control init${homeFlag}`,
      `2. Enable Local CLI in Chrome: ${localCliEnableUrl}`,
    ].join('\n'),
    cause === undefined ? undefined : { cause },
  );
}

async function verifyPosixSocketEndpoint(
  socketPath: string,
): Promise<'ok' | 'missing'> {
  if (process.platform === 'win32') return 'ok';
  const dirState = await assertOwnerOnlyPosixPath(dirname(socketPath), 'dir', {
    allowMissing: true,
  });
  if (dirState === 'missing') return 'missing';
  return assertOwnerOnlyPosixPath(socketPath, 'socket', { allowMissing: true });
}

export interface SendNativeActionOptions {
  readonly homeDir?: string | undefined;
  readonly socketPath?: string | undefined;
  readonly nativeToken?: string | undefined;
  readonly xdgRuntimeDir?: string | undefined;
  readonly manifestPathsOverride?: readonly string[] | undefined;
}

type SocketExchangeResult =
  | { readonly kind: 'ok'; readonly value: unknown }
  | { readonly kind: 'connect-unavailable'; readonly cause: unknown }
  | { readonly kind: 'error'; readonly error: Error };

function classifyInvalidChallenge(parsedJson: unknown): Error {
  const versionProbe = ipcChallengeVersionProbeSchema.safeParse(parsedJson);
  if (versionProbe.success && versionProbe.data.v > nativeIpcProtocolVersion) {
    return new Error(
      `The running Ventrilo Native Messaging host requires IPC v${String(versionProbe.data.v)}, which is newer than this CLI (v${String(nativeIpcProtocolVersion)}). Update \`@ventrilo-ai/browser-control\` and try again.`,
    );
  }
  const reply = ipcReplySchema.safeParse(parsedJson);
  if (
    reply.success &&
    !reply.data.ok &&
    reply.data.error !== 'Missing action object.'
  ) {
    return new Error(reply.data.error);
  }
  return new Error(
    'The running Ventrilo Native Messaging host is using an older or unauthenticated IPC protocol. Reload the Ventrilo Chrome extension (or restart Chrome) and try again.',
  );
}

function exchangeOnSocket(
  socketPath: string,
  nativeToken: string,
  action: Record<string, unknown>,
): Promise<SocketExchangeResult> {
  return new Promise((resolvePromise) => {
    const clientNonce = randomBytes(16).toString('hex');
    const socket = createConnection(socketPath);
    let phase: 'await-challenge' | 'await-reply' | 'done' = 'await-challenge';
    let connected = false;
    let settled = false;

    const finish = (result: SocketExchangeResult): void => {
      if (settled) return;
      settled = true;
      phase = 'done';
      lineReader.reset();
      clearTimeout(timer);
      if (!socket.destroyed) socket.destroy();
      resolvePromise(result);
    };

    const timer = setTimeout(() => {
      finish({
        kind: 'error',
        error: new Error('Timed out waiting for local Chrome bridge.'),
      });
    }, 45_000);

    const handleLine = (line: string): void => {
      if (line === '') {
        finish({
          kind: 'error',
          error: new Error('Empty response from local Chrome bridge.'),
        });
        return;
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(line);
      } catch (cause) {
        finish({
          kind: 'error',
          error: new Error('Invalid JSON response from local Chrome bridge.', {
            cause,
          }),
        });
        return;
      }
      if (phase === 'await-challenge') {
        const challenge = ipcChallengeSchema.safeParse(parsedJson);
        if (!challenge.success) {
          finish({
            kind: 'error',
            error: classifyInvalidChallenge(parsedJson),
          });
          return;
        }
        if (
          !verifyNativeIpcMac(
            nativeToken,
            'host',
            clientNonce,
            challenge.data.hostNonce,
            challenge.data.hostMac,
          )
        ) {
          finish({
            kind: 'error',
            error: new Error(
              'Local Ventrilo Native Messaging host authentication failed (token mismatch or untrusted IPC peer). Re-run `npx @ventrilo-ai/browser-control init` and reload the Ventrilo Chrome extension.',
            ),
          });
          return;
        }
        const clientMac = computeNativeIpcMac(
          nativeToken,
          'client',
          clientNonce,
          challenge.data.hostNonce,
        );
        phase = 'await-reply';
        const authenticatedRequest = {
          kind: 'request',
          v: nativeIpcProtocolVersion,
          clientMac,
          action,
        } satisfies IpcAuthenticatedRequest;
        socket.write(`${JSON.stringify(authenticatedRequest)}\n`);
        return;
      }
      if (phase === 'await-reply') {
        const reply = ipcReplySchema.safeParse(parsedJson);
        if (!reply.success) {
          finish({
            kind: 'error',
            error: new Error(
              'Unexpected response shape from local Chrome bridge.',
            ),
          });
          return;
        }
        if (!reply.data.ok) {
          finish({ kind: 'error', error: new Error(reply.data.error) });
          return;
        }
        finish({ kind: 'ok', value: reply.data.result });
      }
    };

    const isSettled = (): boolean => settled;
    const lineReader = createBoundedLineReader({
      maxBytes: maxReassembledPayloadBytes,
      isClosed: isSettled,
      onLine: handleLine,
      onOversize: () => {
        finish({
          kind: 'error',
          error: new Error(
            'Response from local Chrome bridge exceeded size limit.',
          ),
        });
      },
    });

    socket.on('connect', () => {
      connected = true;
      const hello = {
        kind: 'hello',
        v: nativeIpcProtocolVersion,
        clientNonce,
      } satisfies IpcHello;
      socket.write(`${JSON.stringify(hello)}\n`);
    });
    socket.on('data', (chunk: Buffer) => {
      lineReader.push(chunk);
    });
    socket.on('end', () => {
      if (isSettled()) return;
      const remainder = lineReader.flushRemainder();
      if (remainder !== '') {
        handleLine(remainder);
      }
      if (!isSettled()) {
        finish({
          kind: 'error',
          error: new Error('Empty response from local Chrome bridge.'),
        });
      }
    });
    socket.on('error', (cause: NodeJS.ErrnoException) => {
      if (isSettled()) return;
      if (
        !connected &&
        (cause.code === 'ENOENT' || cause.code === 'ECONNREFUSED')
      ) {
        finish({ kind: 'connect-unavailable', cause });
        return;
      }
      if (!connected && (cause.code === 'EPERM' || cause.code === 'EACCES')) {
        finish({
          kind: 'error',
          error: new Error(
            `${cause.message}. Local bridge access was denied. Check whether the agent sandbox or OS blocks this connection. Chrome's status is unknown.`,
            { cause },
          ),
        });
        return;
      }
      finish({ kind: 'error', error: cause });
    });
  });
}

/** A successful status reply came through the local bridge, even while paused. */
export function formatNativeStatus(raw: unknown): Record<string, unknown> {
  const status = z.looseObject({ extensionId: z.string().min(1) }).parse(raw);
  return { ...status, localCliConnected: true };
}

/** Send a single mutually-authenticated action to the local Chrome Native Messaging host over IPC (no TCP port). */
export async function sendNativeAction(
  action: Record<string, unknown>,
  options: SendNativeActionOptions = {},
): Promise<unknown> {
  const paths = resolveVentriloPaths(options.homeDir);
  const nativeToken =
    options.nativeToken ?? (await readNativeToken(paths.homeDir));
  if (nativeToken === null) {
    throw await formatNotRunningError(
      paths.homeDir,
      undefined,
      options.manifestPathsOverride,
    );
  }
  const candidates =
    options.socketPath !== undefined
      ? [options.socketPath]
      : resolveNativeSocketCandidates(paths.homeDir, {
          nativeToken,
          xdgRuntimeDir: options.xdgRuntimeDir,
        });

  let lastConnectCause: unknown;
  // Chrome can launch the host after the first CLI process starts. Only
  // missing/refused sockets reach the next pass. Never repeat an exchange.
  for (const waitMs of [0, 100, 200, 400, 500]) {
    if (waitMs > 0) {
      if (
        !(await isNativeHostManifestInstalled({
          homeDir: paths.homeDir,
          manifestPathsOverride: options.manifestPathsOverride,
        }))
      )
        break;
      await delay(waitMs);
    }
    for (const candidate of candidates) {
      const endpointState = await verifyPosixSocketEndpoint(candidate);
      if (endpointState === 'missing') continue;
      const outcome = await exchangeOnSocket(candidate, nativeToken, action);
      switch (outcome.kind) {
        case 'ok':
          return outcome.value;
        case 'error':
          throw outcome.error;
        case 'connect-unavailable':
          lastConnectCause = outcome.cause;
          break;
      }
    }
  }
  throw await formatNotRunningError(
    paths.homeDir,
    lastConnectCause,
    options.manifestPathsOverride,
  );
}

export async function runInit(options: {
  readonly homeDir?: string | undefined;
  readonly cliEntrypoint: string;
  readonly manifestDirOverride?: string | undefined;
  readonly open?: boolean | undefined;
  readonly openUrl?: ((url: string) => Promise<boolean>) | undefined;
}): Promise<{
  readonly launcherPath: string;
  readonly manifestPaths: readonly string[];
  readonly socketPath: string;
  readonly enableUrl: string;
  readonly opened: boolean;
}> {
  const paths = resolveVentriloPaths(options.homeDir);
  const installed = await installNativeHost({
    homeDir: paths.homeDir,
    cliEntrypoint: options.cliEntrypoint,
    manifestDirOverride: options.manifestDirOverride,
  });
  const opener = options.openUrl ?? openExternalUrl;
  const opened =
    options.open === true ? await opener(localCliEnableUrl) : false;
  return {
    ...installed,
    enableUrl: localCliEnableUrl,
    opened,
  };
}

/**
 * Remove expired (> `maxAgeMs`) or excess (beyond `maxFiles` newest) scratch
 * capture PNGs inside `capturesDir`, leaving unrelated files and symlinks untouched.
 */
export async function pruneCaptureFiles(
  capturesDir: string,
  options: {
    readonly now?: number | undefined;
    readonly maxAgeMs?: number | undefined;
    readonly maxFiles?: number | undefined;
    readonly keepName?: string | undefined;
  } = {},
): Promise<readonly string[]> {
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? captureMaxAgeMs;
  const maxFiles = options.maxFiles ?? captureMaxFiles;
  const keepName = options.keepName;
  const entries = await readdir(capturesDir, { withFileTypes: true }).catch(
    () => [],
  );
  const candidates: {
    readonly name: string;
    readonly fullPath: string;
    readonly mtimeMs: number;
  }[] = [];
  for (const entry of entries) {
    if (
      entry.isSymbolicLink() ||
      !entry.isFile() ||
      !captureFilePattern.test(entry.name)
    ) {
      continue;
    }
    const fullPath = join(capturesDir, entry.name);
    const info = await lstat(fullPath).catch(() => null);
    if (info === null || info.isSymbolicLink() || !info.isFile()) continue;
    candidates.push({ name: entry.name, fullPath, mtimeMs: info.mtimeMs });
  }

  const removed: string[] = [];
  const survivors: typeof candidates = [];
  for (const candidate of candidates) {
    if (candidate.name !== keepName && now - candidate.mtimeMs > maxAgeMs) {
      await rm(candidate.fullPath, { force: true }).catch(() => undefined);
      removed.push(candidate.name);
    } else {
      survivors.push(candidate);
    }
  }

  survivors.sort((left, right) => {
    if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
    return right.name.localeCompare(left.name);
  });

  if (survivors.length > maxFiles) {
    const excess = survivors
      .filter((entry) => entry.name !== keepName)
      .slice(Math.max(0, maxFiles - (keepName !== undefined ? 1 : 0)));
    for (const candidate of excess) {
      await rm(candidate.fullPath, { force: true }).catch(() => undefined);
      removed.push(candidate.name);
    }
  }

  return removed;
}

export interface FormatPageResultOptions {
  readonly homeDir?: string | undefined;
  readonly now?: number | undefined;
  readonly maxAgeMs?: number | undefined;
  readonly maxFiles?: number | undefined;
}

async function writePngPage(
  page: z.infer<typeof pageWithPngSchema>,
  outPath?: string,
  options: FormatPageResultOptions = {},
): Promise<Record<string, unknown>> {
  const { png, ...rest } = page;
  const bytes = Buffer.from(png, 'base64');
  if (outPath !== undefined) {
    const target = resolve(outPath);
    await writeFile(target, bytes);
    return { ...rest, image_path: target };
  }
  const paths = resolveVentriloPaths(options.homeDir);
  await ensureOwnerOnlyDir(paths.homeDir);
  await ensureOwnerOnlyDir(paths.capturesDir);
  const target = join(
    paths.capturesDir,
    `ventrilo-${page.view ?? randomUUID()}.png`,
  );
  await writeExclusiveOwnerFile(target, bytes);
  await pruneCaptureFiles(paths.capturesDir, {
    now: options.now,
    maxAgeMs: options.maxAgeMs,
    maxFiles: options.maxFiles,
    keepName: basename(target),
  }).catch(() => undefined);
  return { ...rest, image_path: target };
}

export async function formatPageResult(
  raw: unknown,
  outPath?: string,
  options: FormatPageResultOptions = {},
): Promise<unknown> {
  if (candidatePageWithPngSchema.safeParse(raw).success) {
    return writePngPage(pageWithPngSchema.parse(raw), outPath, options);
  }
  if (nestedCandidatePageWithPngSchema.safeParse(raw).success) {
    const { page, ...rest } = nestedPageWithPngSchema.parse(raw);
    return {
      ...rest,
      page: await writePngPage(page, outPath, options),
    };
  }
  return raw;
}
