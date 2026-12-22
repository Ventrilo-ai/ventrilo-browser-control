import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readFile, rm, type FileHandle } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

import { z } from 'zod';

import {
  assertLocalServerIdentity,
  probeAuthenticatedLocalServer,
  readStoredAccessKey,
  startLocalServer,
  type RunningLocalServer,
  type StartLocalServerOptions,
} from './local-server.ts';
import {
  errorCode,
  localHost,
  localOrigin,
  openExternalUrl,
  resolveVentriloPaths,
  writeExclusiveOwnerFile,
  writeOwnerOnlyFile,
} from './paths.ts';

export { probeAuthenticatedLocalServer };

const storedOAuthSchema = z.object({
  clientId: z.string().min(1),
  refreshToken: z.string().min(1),
  accessToken: z.string().min(1).optional(),
  accessTokenExpiresAt: z.int().nonnegative().optional(),
});
type StoredOAuth = z.infer<typeof storedOAuthSchema>;

const registerResponseSchema = z.object({
  client_id: z.string().min(1),
});
const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
});

const lockFileSchema = z.object({
  pid: z.int().positive(),
  token: z.string().min(1).optional(),
  startedAt: z.int().nonnegative().optional(),
});
type LockFileData = z.infer<typeof lockFileSchema>;

type LockFileInspection =
  | { readonly kind: 'missing' }
  | { readonly kind: 'non-regular' }
  | { readonly kind: 'invalid'; readonly info: Stats }
  | {
      readonly kind: 'valid';
      readonly info: Stats;
      readonly data: LockFileData;
    };

const staleUnparseableLockGraceMs = 5_000;
const lockReadFlags =
  constants.O_RDONLY |
  (Number.isInteger(constants.O_NOFOLLOW) ? constants.O_NOFOLLOW : 0) |
  (Number.isInteger(constants.O_NONBLOCK) ? constants.O_NONBLOCK : 0);

type StdioServer = Pick<RunningLocalServer, 'stop'>;

export interface McpStdioOptions extends StartLocalServerOptions {
  readonly startServer?: (
    options: StartLocalServerOptions,
  ) => Promise<StdioServer>;
  readonly input?: Readable | undefined;
  readonly output?: Writable | undefined;
  readonly errorOutput?: Writable | undefined;
  readonly openUrl?: ((url: string) => Promise<boolean>) | undefined;
}

export interface AcquiredServerLock {
  readonly token: string;
  readonly release: () => Promise<boolean>;
}

export interface OAuthCallbackServer {
  readonly redirectUri: string;
  readonly waitForCode: (
    timeoutMs: number,
    input?: Readable,
  ) => Promise<string>;
  readonly close: () => Promise<void>;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

async function inspectLockFile(lockPath: string): Promise<LockFileInspection> {
  let preInfo: Stats;
  try {
    preInfo = await lstat(lockPath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { kind: 'missing' };
    throw error;
  }
  if (preInfo.isSymbolicLink() || !preInfo.isFile()) {
    return { kind: 'non-regular' };
  }
  let handle: FileHandle;
  try {
    handle = await open(lockPath, lockReadFlags);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') return { kind: 'missing' };
    if (code === 'ELOOP' || code === 'EISDIR') return { kind: 'non-regular' };
    throw error;
  }
  let info: Stats;
  let raw: string;
  try {
    info = await handle.stat();
    if (!info.isFile()) return { kind: 'non-regular' };
    raw = await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return { kind: 'invalid', info };
  }
  const parsed = lockFileSchema.safeParse(parsedJson);
  if (!parsed.success) return { kind: 'invalid', info };
  return { kind: 'valid', info, data: parsed.data };
}

/** Remove `lockPath` only if `lstat` still matches the inspected regular file's identity and mtime. */
export async function removeLockIfUnchanged(
  lockPath: string,
  expected: Stats,
): Promise<boolean> {
  const latest = await lstat(lockPath).catch(() => null);
  if (
    latest === null ||
    latest.isSymbolicLink() ||
    !latest.isFile() ||
    latest.ino !== expected.ino ||
    latest.mtimeMs !== expected.mtimeMs
  ) {
    return false;
  }
  try {
    await rm(lockPath, { force: true });
  } catch (error) {
    const code = errorCode(error);
    if (
      code === 'ERR_FS_EISDIR' ||
      code === 'EISDIR' ||
      code === 'EPERM' ||
      code === 'EBUSY'
    ) {
      return false;
    }
    throw error;
  }
  return true;
}

async function releaseOwnedLock(
  lockPath: string,
  ownerToken: string,
): Promise<boolean> {
  const inspection = await inspectLockFile(lockPath);
  if (
    inspection.kind !== 'valid' ||
    inspection.data.pid !== process.pid ||
    inspection.data.token !== ownerToken
  ) {
    return false;
  }
  return removeLockIfUnchanged(lockPath, inspection.info);
}

/** Acquire an exclusive owner-tagged lockfile, returning a verified release handle. */
export async function acquireServerLock(
  lockPath: string,
): Promise<AcquiredServerLock | null> {
  const token = randomBytes(16).toString('hex');
  const body = `${JSON.stringify({ pid: process.pid, token, startedAt: Date.now() })}\n`;
  try {
    await writeExclusiveOwnerFile(lockPath, body);
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return null;
    throw error;
  }
  return {
    token,
    release: () => releaseOwnedLock(lockPath, token),
  };
}

/** Clear a stale lockfile if its owner process is dead or its unparseable content outlived the grace period. */
export async function clearStaleLockIfDead(lockPath: string): Promise<boolean> {
  let inspection: LockFileInspection;
  try {
    inspection = await inspectLockFile(lockPath);
  } catch {
    return false;
  }
  switch (inspection.kind) {
    case 'missing':
      return true;
    case 'non-regular':
      return false;
    case 'invalid': {
      if (Date.now() - inspection.info.mtimeMs < staleUnparseableLockGraceMs) {
        return false;
      }
      return removeLockIfUnchanged(lockPath, inspection.info);
    }
    case 'valid': {
      if (isProcessAlive(inspection.data.pid)) return false;
      return removeLockIfUnchanged(lockPath, inspection.info);
    }
  }
}

async function ensureLocalServerRunning(
  options: McpStdioOptions,
  lockPath: string,
  accessKey: string,
): Promise<StdioServer | null> {
  const deadline = Date.now() + 13_000;
  let lock: AcquiredServerLock | null = null;
  while (lock === null) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(
        `Local Ventrilo server did not become ready at ${localOrigin}.`,
      );
    }
    if (
      await probeAuthenticatedLocalServer(accessKey, {
        timeoutMs: Math.min(1_500, remaining),
      })
    )
      return null;
    lock = await acquireServerLock(lockPath);
    if (lock === null && (await clearStaleLockIfDead(lockPath))) {
      lock = await acquireServerLock(lockPath);
    }
    const waitMs = Math.min(150, deadline - Date.now());
    if (lock === null && waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
  const activeLock = lock;
  try {
    const start = options.startServer ?? startLocalServer;
    const server = await start({
      homeDir: options.homeDir,
      packageRoot: options.packageRoot,
      extensionDir: options.extensionDir,
      skipExtensionCheck: options.skipExtensionCheck,
    });
    return {
      async stop() {
        try {
          await server.stop();
        } finally {
          await activeLock.release();
        }
      },
    };
  } catch (error) {
    await activeLock.release();
    throw error;
  }
}

async function loadStoredOAuth(path: string): Promise<StoredOAuth | null> {
  try {
    const parsed = storedOAuthSchema.safeParse(
      JSON.parse(await readFile(path, 'utf8')),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function refreshOAuthToken(
  oauthPath: string,
  stored: StoredOAuth,
): Promise<StoredOAuth | null> {
  const response = await fetch(`${localOrigin}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: stored.clientId,
      refresh_token: stored.refreshToken,
    }).toString(),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return null;
  const parsed = tokenResponseSchema.parse(await response.json());
  const next: StoredOAuth = {
    clientId: stored.clientId,
    refreshToken: parsed.refresh_token ?? stored.refreshToken,
    accessToken: parsed.access_token,
    accessTokenExpiresAt:
      Date.now() + Math.floor((parsed.expires_in ?? 3600) * 1000),
  };
  await writeOwnerOnlyFile(oauthPath, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

function statesMatch(actual: string | null, expected: string): boolean {
  if (actual === null) return false;
  const actualBuf = Buffer.from(actual, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.byteLength !== expectedBuf.byteLength) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

type CallbackOutcome =
  | { readonly ok: true; readonly code: string }
  | { readonly ok: false; readonly error: Error };

function sendPlainText(
  res: ServerResponse,
  status: number,
  body: string,
): void {
  res
    .writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
    })
    .end(body);
}

/** Start a loopback OAuth callback listener that verifies state before acting on errors or codes. */
export async function openOAuthCallbackServer(
  expectedState: string,
): Promise<OAuthCallbackServer> {
  let settled = false;
  let settle: ((outcome: CallbackOutcome) => void) | undefined;
  const outcomePromise = new Promise<CallbackOutcome>((resolve) => {
    settle = resolve;
  });

  const callbackServer = createServer((req, res) => {
    if (req.method !== 'GET') {
      sendPlainText(res, 405, 'Method not allowed');
      return;
    }
    const url = URL.parse(req.url ?? '/', `http://${localHost}`);
    if (url?.origin !== `http://${localHost}`) {
      sendPlainText(res, 400, 'Invalid request URL');
      return;
    }
    if (url.pathname !== '/callback') {
      sendPlainText(res, 404, 'Not found');
      return;
    }
    const state = url.searchParams.get('state');
    // Verify state before checking `error` so stray local probes cannot abort login.
    if (!statesMatch(state, expectedState)) {
      sendPlainText(res, 400, 'Invalid state');
      return;
    }
    if (settled) {
      sendPlainText(res, 409, 'Callback already handled');
      return;
    }
    const err = url.searchParams.get('error');
    if (err !== null) {
      settled = true;
      sendPlainText(res, 400, 'Authorization denied.');
      settle?.({
        ok: false,
        error: new Error(`OAuth authorization denied: ${err}`),
      });
      return;
    }
    const code = url.searchParams.get('code');
    if (code === null || code === '') {
      settled = true;
      sendPlainText(res, 400, 'Missing authorization code');
      settle?.({
        ok: false,
        error: new Error(
          'OAuth callback did not include an authorization code.',
        ),
      });
      return;
    }
    settled = true;
    res
      .writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      })
      .end(
        '<!doctype html><title>Ventrilo Connected</title><p>Connected. You may close this tab.</p>',
      );
    settle?.({ ok: true, code });
  });

  await new Promise<void>((resolve, reject) => {
    callbackServer.once('error', reject);
    callbackServer.listen(0, localHost, () => {
      resolve();
    });
  });

  const address = callbackServer.address();
  if (address === null || typeof address === 'string') {
    callbackServer.close();
    throw new Error('Could not determine loopback callback port.');
  }
  const redirectUri = `http://${localHost}:${String(address.port)}/callback`;

  return {
    redirectUri,
    async waitForCode(timeoutMs: number, input?: Readable): Promise<string> {
      const disconnected = (): void => {
        if (settled) return;
        settled = true;
        settle?.({
          ok: false,
          error: new Error('MCP client disconnected before approval.'),
        });
      };
      input?.once('end', disconnected);
      if (input?.readableEnded) disconnected();
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        settle?.({
          ok: false,
          error: new Error('Timed out waiting for OAuth approval in browser.'),
        });
      }, timeoutMs);
      let outcome: CallbackOutcome;
      try {
        outcome = await outcomePromise;
      } finally {
        input?.off('end', disconnected);
        clearTimeout(timer);
      }
      if (!outcome.ok) throw outcome.error;
      return outcome.code;
    },
    async close(): Promise<void> {
      callbackServer.closeAllConnections();
      await new Promise<void>((resolve) => {
        callbackServer.close(() => {
          resolve();
        });
      });
    },
  };
}

interface ApprovalPrompt {
  readonly input: Readable;
  readonly openUrl: (url: string) => Promise<boolean>;
  readonly errorOutput: Writable;
}

async function authorizeInteractiveOAuth(
  oauthPath: string,
  accessKey: string,
  { input, openUrl, errorOutput }: ApprovalPrompt,
): Promise<StoredOAuth> {
  const expectedState = randomBytes(24).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const callback = await openOAuthCallbackServer(expectedState);

  try {
    const redirectUri = callback.redirectUri;

    const register = await fetch(`${localOrigin}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Ventrilo Local MCP (stdio)',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!register.ok) {
      throw new Error(
        `OAuth client registration failed (HTTP ${String(register.status)}).`,
      );
    }
    const { client_id: clientId } = registerResponseSchema.parse(
      await register.json(),
    );

    const authorizeUrl = `${localOrigin}/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: expectedState,
    }).toString()}`;
    errorOutput.write(
      `Approve Ventrilo Local MCP in the Chrome profile paired with this server. Keep the client running. If needed, open this link there:\n  ${authorizeUrl}\n`,
    );
    // The printed URL also works when the system opener fails or stays open.
    const approval = callback.waitForCode(180_000, input);
    if (!input.readableEnded) void openUrl(authorizeUrl).catch(() => false);
    const code = await approval;
    // Re-verify port 47821 after browser approval so a hijacked loopback
    // process cannot capture the authorization code or PKCE code_verifier.
    await assertLocalServerIdentity(accessKey);

    const tokenRes = await fetch(`${localOrigin}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!tokenRes.ok) {
      throw new Error(
        `OAuth token exchange failed (HTTP ${String(tokenRes.status)}).`,
      );
    }
    const tokens = tokenResponseSchema.parse(await tokenRes.json());
    if (tokens.refresh_token === undefined) {
      throw new Error('OAuth server did not return a refresh token.');
    }
    const next: StoredOAuth = {
      clientId,
      refreshToken: tokens.refresh_token,
      accessToken: tokens.access_token,
      accessTokenExpiresAt:
        Date.now() + Math.floor((tokens.expires_in ?? 3600) * 1000),
    };
    await writeOwnerOnlyFile(oauthPath, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  } finally {
    await callback.close();
  }
}

async function resolveAccessToken(
  oauthPath: string,
  accessKey: string,
  prompt: ApprovalPrompt,
  verifyServer: () => Promise<void>,
  forceRefresh = false,
): Promise<string> {
  const existing = await loadStoredOAuth(oauthPath);
  if (
    !forceRefresh &&
    existing?.accessToken !== undefined &&
    existing.accessTokenExpiresAt !== undefined &&
    existing.accessTokenExpiresAt > Date.now() + 60_000
  ) {
    return existing.accessToken;
  }
  await verifyServer();
  if (existing !== null) {
    const refreshed = await refreshOAuthToken(oauthPath, existing);
    if (refreshed?.accessToken !== undefined) return refreshed.accessToken;
  }
  const fresh = await authorizeInteractiveOAuth(oauthPath, accessKey, prompt);
  if (fresh.accessToken === undefined)
    throw new Error('OAuth authorization did not produce an access token.');
  return fresh.accessToken;
}

function writeJsonLine(output: Writable, text: string): void {
  const trimmed = text.trim();
  if (trimmed !== '') output.write(`${trimmed}\n`);
}

const rpcRequest = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.string(),
  id: z.union([z.string(), z.number()]),
});

function emitHttpError(output: Writable, line: string, message: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  // Notifications and client responses must never receive a reply.
  const request = rpcRequest.safeParse(parsed);
  if (!request.success) return;
  writeJsonLine(
    output,
    JSON.stringify({
      jsonrpc: '2.0',
      id: request.data.id,
      error: { code: -32000, message },
    }),
  );
}

function emitSsePayloads(output: Writable, body: string): void {
  const events = body.split(/\r?\n\r?\n/u);
  for (const chunk of events) {
    const dataLines = chunk
      .split(/\r?\n/u)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart());
    if (dataLines.length > 0) writeJsonLine(output, dataLines.join('\n'));
  }
}

export async function runMcpStdio(
  options: McpStdioOptions = {},
): Promise<void> {
  const paths = resolveVentriloPaths(options.homeDir);
  const accessKey = await readStoredAccessKey(paths.accessKeyPath);
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const prompt = {
    input,
    openUrl: options.openUrl ?? openExternalUrl,
    errorOutput,
  };
  let ownedServer = await ensureLocalServerRunning(
    options,
    paths.lockPath,
    accessKey,
  );
  let sessionId: string | null = null;

  const cleanup = async (): Promise<void> => {
    await ownedServer?.stop();
  };

  const onSignal = (): void => {
    void cleanup().finally(() => {
      process.exit(0);
    });
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  async function forwardLine(line: string): Promise<void> {
    const trimmed = line.trim();
    if (trimmed === '') return;
    // A borrowed server can stop when its owner exits. Allow takeover only
    // on the first identity check, before sending any credentials or action.
    let canTakeOver = ownedServer === null;
    async function verifyServer(): Promise<void> {
      if (canTakeOver) {
        canTakeOver = false;
        if (await probeAuthenticatedLocalServer(accessKey)) return;
        ownedServer = await ensureLocalServerRunning(
          options,
          paths.lockPath,
          accessKey,
        );
        sessionId = null;
      }
      await assertLocalServerIdentity(accessKey);
    }
    let token = await resolveAccessToken(
      paths.oauthClientPath,
      accessKey,
      prompt,
      verifyServer,
    );
    const send = async (bearer: string): Promise<Response> => {
      await verifyServer();
      return fetch(`${localOrigin}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bearer}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(sessionId === null ? {} : { 'Mcp-Session-Id': sessionId }),
        },
        redirect: 'error',
        body: trimmed,
      });
    };

    let response = await send(token);
    if (response.status === 401) {
      token = await resolveAccessToken(
        paths.oauthClientPath,
        accessKey,
        prompt,
        verifyServer,
        true,
      );
      response = await send(token);
    }
    const nextSession = response.headers.get('Mcp-Session-Id');
    if (nextSession !== null && nextSession !== '') sessionId = nextSession;
    if (response.status === 202 || response.status === 204) return;
    const contentType = response.headers.get('Content-Type') ?? '';
    const body = await response.text();
    if (!response.ok) {
      const message = `Local MCP request failed (HTTP ${String(response.status)})`;
      errorOutput.write(`${message}: ${body}\n`);
      emitHttpError(output, trimmed, message);
      return;
    }
    if (contentType.includes('text/event-stream')) {
      emitSsePayloads(output, body);
      return;
    }
    writeJsonLine(output, body);
  }

  try {
    const rl = createInterface({ input, crlfDelay: Infinity });
    for await (const line of rl) {
      await forwardLine(line);
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await cleanup();
  }
}
