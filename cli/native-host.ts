import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, rename, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';

import {
  computeNativeIpcMac,
  createBoundedLineReader,
  createChunkReassembler,
  createNativeFrameDecoder,
  encodeNativeMessage,
  ensureNativeToken,
  ipcAuthenticatedRequestSchema,
  ipcHelloSchema,
  ipcHelloVersionProbeSchema,
  ipcReplySchema,
  maxNativeMessageBytes,
  nativeHelloSchema,
  nativeIpcProtocolVersion,
  nativeTokenPattern,
  resolveNativeSocketPath,
  verifyNativeIpcMac,
  type IpcChallenge,
  type IpcReply,
} from './native-messaging.ts';
import { assertOwnerOnlyPosixPath, resolveVentriloPaths } from './paths.ts';

const defaultIpcRequestTimeoutMs = 10_000;

export interface NativeHostServerOptions {
  readonly homeDir?: string | undefined;
  readonly socketPath?: string | undefined;
  readonly nativeToken?: string | undefined;
  readonly input?: Readable | undefined;
  readonly output?: Writable | undefined;
  readonly ipcRequestTimeoutMs?: number | undefined;
}

export interface RunningNativeHost {
  readonly socketPath: string;
  readonly close: () => Promise<void>;
}

function sendJsonAndEnd(client: Socket, payload: IpcReply): void {
  if (client.destroyed || !client.writable || client.writableEnded) return;
  client.end(`${JSON.stringify(payload)}\n`);
}

function sendJsonLine(client: Socket, payload: IpcChallenge): void {
  if (client.destroyed || !client.writable || client.writableEnded) return;
  client.write(`${JSON.stringify(payload)}\n`);
}

async function preparePosixSocketDir(socketPath: string): Promise<void> {
  const dir = dirname(socketPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await assertOwnerOnlyPosixPath(dir, 'dir');
  const existing = await lstat(socketPath).catch(() => null);
  if (existing !== null && !existing.isSocket()) {
    throw new Error(
      `Refusing to replace non-socket path at IPC endpoint: ${socketPath}`,
    );
  }
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolveClose) => {
    server.close(() => {
      resolveClose();
    });
  });
}

async function listenPosixAtomic(
  server: Server,
  socketPath: string,
): Promise<{ readonly dev: number; readonly ino: number }> {
  // Bind a private sibling path, tighten to 0600, capture (dev, ino), then
  // atomically rename over socketPath. Because libuv only tracks the bound
  // temp path, server.close() on a superseded host cannot unlink a newer
  // replacement host's live socketPath.
  const tmpSocketPath = join(
    dirname(socketPath),
    `.v${randomBytes(4).toString('hex')}`,
  );
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(tmpSocketPath, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  try {
    await chmod(tmpSocketPath, 0o600);
    const info = await lstat(tmpSocketPath);
    if (!info.isSocket()) {
      throw new Error(`Expected Unix domain socket at ${tmpSocketPath}.`);
    }
    const bound = { dev: info.dev, ino: info.ino };
    await rename(tmpSocketPath, socketPath);
    return bound;
  } catch (error) {
    await closeServer(server).catch(() => undefined);
    await rm(tmpSocketPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Run the Chrome Native Messaging host: reads/writes 4-byte LE framed JSON on
 * stdio with the Chrome extension and bridges requests from local CLI processes
 * over a mutually HMAC-authenticated owner-only Unix domain socket (or salted
 * Windows named pipe) — zero TCP ports.
 */
export async function startNativeHost(
  options: NativeHostServerOptions = {},
): Promise<RunningNativeHost> {
  const paths = resolveVentriloPaths(options.homeDir);
  const nativeToken =
    options.nativeToken ?? (await ensureNativeToken(paths.homeDir));
  if (!nativeTokenPattern.test(nativeToken)) {
    throw new Error('Invalid native IPC token.');
  }
  const socketPath =
    options.socketPath ??
    resolveNativeSocketPath(paths.homeDir, { nativeToken });
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const ipcRequestTimeoutMs =
    options.ipcRequestTimeoutMs ?? defaultIpcRequestTimeoutMs;

  if (process.platform !== 'win32') {
    await preparePosixSocketDir(socketPath);
  }

  let extensionInfo: {
    readonly extensionId: string;
    readonly extensionVersion: string;
  } | null = null;

  const pending = new Map<
    string,
    {
      readonly resolve: (payload: IpcReply) => void;
      readonly reject: (error: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  const activeClients = new Set<Socket>();

  const reassembler = createChunkReassembler({
    isExpectedId: (id) => pending.has(id),
  });

  function settlePending(
    id: string,
    outcome:
      | { readonly ok: true; readonly payload: IpcReply }
      | { readonly ok: false; readonly error: Error },
  ): void {
    const waiter = pending.get(id);
    if (waiter === undefined) return;
    clearTimeout(waiter.timer);
    pending.delete(id);
    if (outcome.ok) waiter.resolve(outcome.payload);
    else waiter.reject(outcome.error);
  }

  function failAllPending(reason: string): void {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pending.delete(id);
      reassembler.clear(id);
    }
  }

  const decode = createNativeFrameDecoder(
    (raw) => {
      const hello = nativeHelloSchema.safeParse(raw);
      if (hello.success) {
        extensionInfo = {
          extensionId: hello.data.extensionId,
          extensionVersion: hello.data.extensionVersion,
        };
        return;
      }
      const assembled = reassembler.push(raw);
      switch (assembled.status) {
        case 'incomplete':
          return;
        case 'error':
          settlePending(assembled.id, { ok: false, error: assembled.error });
          return;
        case 'complete': {
          const parsedReply = ipcReplySchema.safeParse(assembled.payload);
          if (!parsedReply.success) {
            settlePending(assembled.id, {
              ok: false,
              error: new Error('Unexpected reply shape from Chrome extension.'),
            });
            return;
          }
          settlePending(assembled.id, { ok: true, payload: parsedReply.data });
          return;
        }
      }
    },
    (error) => {
      failAllPending(error.message);
    },
  );

  function forwardToExtension(
    action: Record<string, unknown>,
  ): Promise<IpcReply> {
    if (action['type'] === 'host_status') {
      return Promise.resolve({
        ok: true,
        result: {
          connected: extensionInfo !== null,
          extension: extensionInfo,
          socketPath,
        },
      });
    }
    const id = randomUUID();
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reassembler.clear(id);
        rejectPromise(
          new Error('Timed out waiting for Chrome extension reply.'),
        );
      }, 45_000);
      pending.set(id, {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      });
      try {
        output.write(encodeNativeMessage({ kind: 'request', id, action }));
      } catch (cause) {
        clearTimeout(timer);
        pending.delete(id);
        rejectPromise(
          new Error('Failed to write request to Chrome extension.', { cause }),
        );
      }
    });
  }

  function dispatchAuthenticatedAction(
    client: Socket,
    action: Record<string, unknown>,
  ): void {
    void forwardToExtension(action).then(
      (reply) => {
        sendJsonAndEnd(client, reply);
      },
      (cause: unknown) => {
        const message = cause instanceof Error ? cause.message : String(cause);
        sendJsonAndEnd(client, { ok: false, error: message });
      },
    );
  }

  function handleClientSocket(client: Socket): void {
    activeClients.add(client);
    let state:
      | { readonly phase: 'await-hello' }
      | {
          readonly phase: 'await-request';
          readonly clientNonce: string;
          readonly hostNonce: string;
        }
      | { readonly phase: 'done' } = { phase: 'await-hello' };
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const clearIdleTimer = (): void => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const failClient = (error: string): void => {
      if (state.phase === 'done') return;
      clearIdleTimer();
      state = { phase: 'done' };
      lineReader.reset();
      if (client.destroyed || !client.writable || client.writableEnded) {
        client.destroy();
        return;
      }
      client.once('finish', () => {
        client.destroy();
      });
      sendJsonAndEnd(client, { ok: false, error });
    };

    const armIdleTimer = (): void => {
      clearIdleTimer();
      idleTimer = setTimeout(() => {
        idleTimer = null;
        failClient('Timed out waiting for IPC request.');
      }, ipcRequestTimeoutMs);
    };

    const handleLine = (line: string): void => {
      if (line === '') {
        failClient('Empty IPC request.');
        return;
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(line);
      } catch {
        failClient('Invalid JSON request.');
        return;
      }
      if (state.phase === 'await-hello') {
        const parsedHello = ipcHelloSchema.safeParse(parsedJson);
        if (!parsedHello.success) {
          const versionProbe = ipcHelloVersionProbeSchema.safeParse(parsedJson);
          if (
            versionProbe.success &&
            versionProbe.data.v > nativeIpcProtocolVersion
          ) {
            failClient(
              `Installed Ventrilo Native Messaging host supports IPC v${String(nativeIpcProtocolVersion)}, but the CLI requested v${String(versionProbe.data.v)}. Re-run \`npx @ventrilo-ai/browser-control init\` and reload the Ventrilo Chrome extension.`,
            );
            return;
          }
          failClient(
            'Local IPC authentication required. Update your Ventrilo CLI and reload the Chrome extension.',
          );
          return;
        }
        const hostNonce = randomBytes(16).toString('hex');
        const hostMac = computeNativeIpcMac(
          nativeToken,
          'host',
          parsedHello.data.clientNonce,
          hostNonce,
        );
        state = {
          phase: 'await-request',
          clientNonce: parsedHello.data.clientNonce,
          hostNonce,
        };
        armIdleTimer();
        sendJsonLine(client, {
          kind: 'challenge',
          v: nativeIpcProtocolVersion,
          hostNonce,
          hostMac,
        });
        return;
      }
      if (state.phase === 'await-request') {
        const parsedReq = ipcAuthenticatedRequestSchema.safeParse(parsedJson);
        if (!parsedReq.success) {
          failClient('Missing authenticated action request.');
          return;
        }
        if (
          !verifyNativeIpcMac(
            nativeToken,
            'client',
            state.clientNonce,
            state.hostNonce,
            parsedReq.data.clientMac,
          )
        ) {
          failClient(
            'Local IPC authentication failed. Re-run `npx @ventrilo-ai/browser-control init` and reload the Chrome extension.',
          );
          return;
        }
        // Authenticated request arrived: clear idle timeout so slow 20-45s Chrome replies complete.
        clearIdleTimer();
        state = { phase: 'done' };
        lineReader.reset();
        dispatchAuthenticatedAction(client, parsedReq.data.action);
      }
    };

    const lineReader = createBoundedLineReader({
      maxBytes: maxNativeMessageBytes,
      isClosed: () => state.phase === 'done',
      onLine: handleLine,
      onOversize: () => {
        failClient('IPC request exceeds 1 MiB limit.');
      },
    });

    armIdleTimer();

    client.on('error', () => {
      clearIdleTimer();
      state = { phase: 'done' };
      lineReader.reset();
      client.destroy();
    });
    client.on('close', () => {
      clearIdleTimer();
      lineReader.reset();
      activeClients.delete(client);
    });
    client.on('end', () => {
      if (state.phase !== 'done') {
        failClient('IPC request ended before newline.');
      }
    });
    client.on('data', (chunk: Buffer) => {
      lineReader.push(chunk);
    });
  }

  const server: Server = createServer(handleClientSocket);
  let boundSocket: { readonly dev: number; readonly ino: number } | null = null;
  if (process.platform === 'win32') {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(socketPath, () => {
        server.off('error', rejectListen);
        resolveListen();
      });
    });
  } else {
    boundSocket = await listenPosixAtomic(server, socketPath);
  }

  const onData = (chunk: Buffer): void => {
    decode(chunk);
  };
  input.on('data', onData);

  const close = async (): Promise<void> => {
    input.off('data', onData);
    failAllPending('Native Messaging host closed.');
    for (const client of activeClients) {
      client.destroy();
    }
    await closeServer(server);
    if (process.platform !== 'win32' && boundSocket !== null) {
      const info = await lstat(socketPath).catch(() => null);
      if (
        info !== null &&
        info.isSocket() &&
        info.dev === boundSocket.dev &&
        info.ino === boundSocket.ino
      ) {
        await rm(socketPath, { force: true });
      }
    }
  };

  return { socketPath, close };
}
