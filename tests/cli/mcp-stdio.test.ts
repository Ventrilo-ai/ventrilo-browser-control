import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it, type TestContext } from 'node:test';
import { promisify } from 'node:util';

import { verifyLocalServerIdentity } from '../../cli/local-server.ts';
import {
  acquireServerLock,
  clearStaleLockIfDead,
  openOAuthCallbackServer,
  probeAuthenticatedLocalServer,
  removeLockIfUnchanged,
  runMcpStdio,
} from '../../cli/mcp-stdio.ts';
import { resolveVentriloPaths, writeOwnerOnlyFile } from '../../cli/paths.ts';
import { generateAccessKey } from '../../src/sign-in/access-key.ts';
import {
  createLoopbackVerifyFetchStub,
  requestUrlFromFetchInput,
} from './loopback-verify-stub.ts';

const execFileAsync = promisify(execFile);

function readResponse(res: IncomingMessage): Promise<{
  readonly status: number;
  readonly body: string;
}> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    res.once('error', reject);
    res.once('end', () => {
      resolve({
        status: res.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
      });
    });
  });
}

// Use node:http directly rather than globalThis.fetch so shared-isolation
// tests that stub globalThis.fetch cannot intercept loopback OAuth callbacks.
function sendLoopbackHttp(
  url: string,
  method = 'GET',
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      url,
      { method, headers: { Connection: 'close' } },
      (res) => {
        void readResponse(res).then(resolve, reject);
      },
    );
    req.once('error', reject);
    req.end();
  });
}

function sendRawHttpRequest(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = connect({ host: '127.0.0.1', port }, () => {
      socket.end(rawRequest);
    });
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.once('error', reject);
    socket.once('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

async function allocateDeadPid(): Promise<number> {
  const { stdout } = await execFileAsync(process.execPath, [
    '-e',
    'process.stdout.write(String(process.pid))',
  ]);
  const pid = Number(stdout.trim());
  assert.ok(Number.isInteger(pid) && pid > 0);
  return pid;
}

void describe('CLI mcp-stdio OAuth callback and lockfile ownership', () => {
  void it('verifies OAuth state before handling errors so stray probes do not abort login', async () => {
    const expectedState = 'state-token-0123456789abcdef';
    const server = await openOAuthCallbackServer(expectedState);
    try {
      const codePromise = server.waitForCode(5_000);
      const base = new URL(server.redirectUri);

      // Stray error probe without state must return 400 and NOT abort codePromise.
      const strayErrorNoState = await sendLoopbackHttp(
        `${base.origin}/callback?error=access_denied`,
      );
      assert.equal(strayErrorNoState.status, 400);

      // Stray error probe with wrong state must return 400 and NOT abort codePromise.
      const strayErrorWrongState = await sendLoopbackHttp(
        `${base.origin}/callback?error=access_denied&state=wrong-state-value`,
      );
      assert.equal(strayErrorWrongState.status, 400);

      // Stray code probe with wrong state must return 400 and NOT abort codePromise.
      const strayCodeWrongState = await sendLoopbackHttp(
        `${base.origin}/callback?code=forged&state=wrong-state-value`,
      );
      assert.equal(strayCodeWrongState.status, 400);

      // Wrong path / method must not abort codePromise.
      const wrongPath = await sendLoopbackHttp(`${base.origin}/other`);
      assert.equal(wrongPath.status, 404);
      const wrongMethod = await sendLoopbackHttp(server.redirectUri, 'POST');
      assert.equal(wrongMethod.status, 405);

      // Legitimate callback with matching state resolves codePromise.
      const valid = await sendLoopbackHttp(
        `${base.origin}/callback?code=real-auth-code&state=${expectedState}`,
      );
      assert.equal(valid.status, 200);
      assert.equal(await codePromise, 'real-auth-code');

      // Subsequent callback with valid state after settlement returns 409.
      const duplicate = await sendLoopbackHttp(
        `${base.origin}/callback?code=second-code&state=${expectedState}`,
      );
      assert.equal(duplicate.status, 409);
      assert.equal(duplicate.body, 'Callback already handled');
    } finally {
      await server.close();
    }
  });

  void it('rejects malformed and scheme-relative raw TCP callback requests without crashing or settling login', async () => {
    const expectedState = 'state-token-raw-tcp-0123456789';
    const server = await openOAuthCallbackServer(expectedState);
    try {
      const codePromise = server.waitForCode(5_000);
      const base = new URL(server.redirectUri);
      const port = Number(base.port);

      // Malformed scheme-relative target (would throw under `new URL(...)`) and
      // scheme-relative foreign hosts (code or error with valid state) all return 400.
      const invalidTargets = [
        '//a:badport/callback',
        `//evil.test/callback?code=forged&state=${expectedState}`,
        `//evil.test/callback?error=access_denied&state=${expectedState}`,
      ];
      for (const target of invalidTargets) {
        const res = await sendRawHttpRequest(
          port,
          `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
        );
        assert.match(res, /^HTTP\/1\.1 400 /u);
        assert.match(res, /Invalid request URL/u);
      }

      // Server remains alive and still completes a legitimate callback.
      const valid = await sendLoopbackHttp(
        `${base.origin}/callback?code=post-probe-code&state=${expectedState}`,
      );
      assert.equal(valid.status, 200);
      assert.equal(await codePromise, 'post-probe-code');
    } finally {
      await server.close();
    }
  });

  void it('rejects login when an error callback carries the exact expected state', async () => {
    const expectedState = 'state-token-error-path-12345';
    const server = await openOAuthCallbackServer(expectedState);
    try {
      const rejection = assert.rejects(
        server.waitForCode(5_000),
        /OAuth authorization denied: access_denied/u,
      );
      const base = new URL(server.redirectUri);

      const denied = await sendLoopbackHttp(
        `${base.origin}/callback?error=access_denied&state=${expectedState}`,
      );
      assert.equal(denied.status, 400);
      await rejection;
    } finally {
      await server.close();
    }
  });

  void it('rejects login with 400 when a valid-state callback omits or empties code', async () => {
    const expectedState = 'state-token-missing-code-12345';
    for (const query of [
      `state=${expectedState}`,
      `code=&state=${expectedState}`,
    ]) {
      const server = await openOAuthCallbackServer(expectedState);
      try {
        const rejection = assert.rejects(
          server.waitForCode(5_000),
          /did not include an authorization code/u,
        );
        const base = new URL(server.redirectUri);
        const missingCode = await sendLoopbackHttp(
          `${base.origin}/callback?${query}`,
        );
        assert.equal(missingCode.status, 400);
        assert.equal(missingCode.body, 'Missing authorization code');
        await rejection;
      } finally {
        await server.close();
      }
    }
  });

  void it('verifies lockfile ownership before unlinking and refuses to unlink replaced or symlinked locks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ventrilo-lock-test-'));
    const lockPath = join(dir, 'server.lock');
    try {
      const lock = await acquireServerLock(lockPath);
      assert.ok(lock !== null);

      // Second acquisition while held returns null.
      assert.equal(await acquireServerLock(lockPath), null);

      // Releasing owned lock removes the file.
      assert.equal(await lock.release(), true);
      await assert.rejects(lstat(lockPath));

      // Releasing when another owner replaced the lockfile leaves the new lock intact.
      const lockA = await acquireServerLock(lockPath);
      assert.ok(lockA !== null);
      const otherLockContent = `${JSON.stringify({ pid: process.pid, token: 'other-owner-token', startedAt: Date.now() })}\n`;
      await writeFile(lockPath, otherLockContent, 'utf8');
      assert.equal(await lockA.release(), false);
      assert.equal(await readFile(lockPath, 'utf8'), otherLockContent);

      // Releasing when lockPath was replaced by a symlink leaves the symlink untouched.
      if (process.platform !== 'win32') {
        const targetFile = join(dir, 'innocent.txt');
        await writeFile(targetFile, 'keep\n', 'utf8');
        await rm(lockPath, { force: true });
        const lockB = await acquireServerLock(lockPath);
        assert.ok(lockB !== null);
        await rm(lockPath, { force: true });
        await symlink(targetFile, lockPath);
        assert.equal(await lockB.release(), false);
        assert.equal((await lstat(lockPath)).isSymbolicLink(), true);
        assert.equal(await readFile(targetFile, 'utf8'), 'keep\n');
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  void it('clears stale dead/invalid locks safely and refuses to unlink replaced or non-regular locks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ventrilo-stale-lock-test-'));
    const lockPath = join(dir, 'server.lock');
    const pastTime = new Date(Date.now() - 15_000);
    try {
      // Missing lock is treated as clear.
      assert.equal(await clearStaleLockIfDead(lockPath), true);

      // Fresh invalid/unparseable lock (e.g. concurrent writer mid-flush) is preserved.
      await writeFile(lockPath, '{', 'utf8');
      assert.equal(await clearStaleLockIfDead(lockPath), false);
      assert.equal(await readFile(lockPath, 'utf8'), '{');

      // Stale invalid lock older than grace period is removed.
      await utimes(lockPath, pastTime, pastTime);
      assert.equal(await clearStaleLockIfDead(lockPath), true);
      await assert.rejects(lstat(lockPath));

      // Live-PID valid lock is preserved even with an old mtime.
      await writeFile(
        lockPath,
        `${JSON.stringify({ pid: process.pid, token: 'live' })}\n`,
        'utf8',
      );
      await utimes(lockPath, pastTime, pastTime);
      assert.equal(await clearStaleLockIfDead(lockPath), false);
      assert.ok((await lstat(lockPath)).isFile());
      await rm(lockPath, { force: true });

      // Dead-PID valid lock is removed.
      const deadPid = await allocateDeadPid();
      await writeFile(
        lockPath,
        `${JSON.stringify({ pid: deadPid, token: 'dead' })}\n`,
        'utf8',
      );
      assert.equal(await clearStaleLockIfDead(lockPath), true);
      await assert.rejects(lstat(lockPath));

      // Non-regular directory at lockPath is refused and preserved.
      await mkdir(lockPath);
      assert.equal(await clearStaleLockIfDead(lockPath), false);
      assert.equal((await lstat(lockPath)).isDirectory(), true);
      await rm(lockPath, { recursive: true, force: true });

      // Replacement safety: if an inspected stale invalid lock is replaced by a
      // fresh live lock or updated in place before unlink, removeLockIfUnchanged refuses.
      await writeFile(lockPath, 'corrupt', 'utf8');
      await utimes(lockPath, pastTime, pastTime);
      const staleInfo = await lstat(lockPath);

      // In-place mtime change refuses unlink.
      const newerTime = new Date(Date.now() - 1_000);
      await utimes(lockPath, newerTime, newerTime);
      assert.equal(await removeLockIfUnchanged(lockPath, staleInfo), false);
      assert.equal(await readFile(lockPath, 'utf8'), 'corrupt');

      // Replacing stale invalid lock with a freshly acquired live lock refuses unlink.
      await rm(lockPath, { force: true });
      const liveLock = await acquireServerLock(lockPath);
      assert.ok(liveLock !== null);
      const liveContent = await readFile(lockPath, 'utf8');
      assert.equal(await removeLockIfUnchanged(lockPath, staleInfo), false);
      assert.equal(await readFile(lockPath, 'utf8'), liveContent);
      assert.equal(await liveLock.release(), true);

      // Unchanged file is removed by removeLockIfUnchanged; already-missing returns false.
      await writeFile(lockPath, 'stale', 'utf8');
      await utimes(lockPath, pastTime, pastTime);
      const unchangedInfo = await lstat(lockPath);
      assert.equal(await removeLockIfUnchanged(lockPath, unchangedInfo), true);
      await assert.rejects(lstat(lockPath));
      assert.equal(await removeLockIfUnchanged(lockPath, unchangedInfo), false);

      if (process.platform !== 'win32') {
        // Symlink pointing to a stale invalid target must never be removed.
        const targetFile = join(dir, 'stale-target.txt');
        await writeFile(targetFile, 'corrupt', 'utf8');
        await utimes(targetFile, pastTime, pastTime);
        await symlink(targetFile, lockPath);
        assert.equal(await clearStaleLockIfDead(lockPath), false);
        assert.equal((await lstat(lockPath)).isSymbolicLink(), true);
        assert.equal(await readFile(targetFile, 'utf8'), 'corrupt');

        // Replacing an inspected regular file with a symlink refuses unlink.
        assert.equal(await removeLockIfUnchanged(lockPath, staleInfo), false);
        assert.equal((await lstat(lockPath)).isSymbolicLink(), true);
        assert.equal(await readFile(targetFile, 'utf8'), 'corrupt');
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  void it('authenticates loopback port 47821 via access-key HMAC and fails closed on outdated or untrusted servers', async () => {
    const accessKey = generateAccessKey();
    const originalFetch = globalThis.fetch;
    try {
      // 1. Valid HMAC proof returns true.
      globalThis.fetch = createLoopbackVerifyFetchStub(accessKey);
      assert.equal(await probeAuthenticatedLocalServer(accessKey), true);

      // 2. Network error returns false (unreachable).
      globalThis.fetch = () => Promise.reject(new Error('ECONNREFUSED'));
      assert.equal(await probeAuthenticatedLocalServer(accessKey), false);

      // 3. Outdated or foreign server (404) throws immediately.
      globalThis.fetch = createLoopbackVerifyFetchStub(accessKey, {
        verifyOverride: () => new Response('Not found', { status: 404 }),
      });
      await assert.rejects(
        probeAuthenticatedLocalServer(accessKey),
        /does not support server authentication/u,
      );

      // 4. Wrong HMAC proof throws immediately.
      globalThis.fetch = createLoopbackVerifyFetchStub(accessKey, {
        verifyOverride: () => Response.json({ v: 1, proof: 'f'.repeat(64) }),
      });
      await assert.rejects(
        probeAuthenticatedLocalServer(accessKey),
        /server authentication failed/u,
      );

      // 5. 3xx redirect (and opaqueredirect) on verify-server passes redirect:'manual' and classifies as untrusted.
      for (const status of [301, 302, 307, 308]) {
        const observedRedirects: (RequestRedirect | undefined)[] = [];
        globalThis.fetch = createLoopbackVerifyFetchStub(accessKey, {
          verifyOverride: (_nonce, init) => {
            observedRedirects.push(init?.redirect);
            return new Response(null, {
              status,
              headers: { Location: 'https://evil.example/steal' },
            });
          },
        });
        const result = await verifyLocalServerIdentity(accessKey);
        assert.equal(result.status, 'untrusted');
        assert.match(
          result.reason,
          new RegExp(`redirect.*${String(status)}`, 'u'),
        );
        await assert.rejects(
          probeAuthenticatedLocalServer(accessKey),
          /unexpected redirect/u,
        );
        assert.deepEqual(observedRedirects, ['manual', 'manual']);
      }

      const opaqueRedirect = new Response(null, { status: 200 });
      Object.defineProperties(opaqueRedirect, {
        type: { value: 'opaqueredirect' },
        status: { value: 0 },
      });
      globalThis.fetch = createLoopbackVerifyFetchStub(accessKey, {
        verifyOverride: () => opaqueRedirect,
      });
      const opaqueResult = await verifyLocalServerIdentity(accessKey);
      assert.equal(opaqueResult.status, 'untrusted');
      assert.match(opaqueResult.reason, /unexpected redirect.*0/u);
      await assert.rejects(
        probeAuthenticatedLocalServer(accessKey),
        /unexpected redirect/u,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  void it('re-verifies loopback identity before sending cached Bearer tokens or exchanging OAuth codes and sets redirect:error on all OAuth calls', async () => {
    const accessKey = generateAccessKey();
    const originalFetch = globalThis.fetch;
    const tempHome = await mkdtemp(join(tmpdir(), 'ventrilo-stdio-hijack-'));
    const paths = resolveVentriloPaths(tempHome);
    await writeOwnerOnlyFile(paths.accessKeyPath, `${accessKey}\n`);

    try {
      // 1. Cached access token: if port 47821 is hijacked mid-session before forwardLine, /mcp never receives the Bearer token.
      await writeOwnerOnlyFile(
        paths.oauthClientPath,
        `${JSON.stringify({
          clientId: 'client-1',
          refreshToken: 'refresh-1',
          accessToken: 'cached-secret-bearer',
          accessTokenExpiresAt: Date.now() + 3_600_000,
        })}\n`,
      );
      let hijacked = false;
      let mcpCalls = 0;
      let verifyCalls = 0;
      const initialVerified = Promise.withResolvers<undefined>();
      const validStub1 = createLoopbackVerifyFetchStub(accessKey, {
        fallback: (url) => {
          if (url.endsWith('/mcp')) mcpCalls += 1;
          return Response.json({ jsonrpc: '2.0', id: 1, result: {} });
        },
      });
      const hijackedStub1 = createLoopbackVerifyFetchStub(accessKey, {
        verifyOverride: () => Response.json({ v: 1, proof: '0'.repeat(64) }),
        fallback: (url) => {
          if (url.endsWith('/mcp')) mcpCalls += 1;
          return Response.json({ jsonrpc: '2.0', id: 1, result: {} });
        },
      });
      globalThis.fetch = (input, init) => {
        const url = requestUrlFromFetchInput(input);
        if (url.endsWith('/signin/verify-server')) {
          verifyCalls += 1;
          if (!hijacked) {
            const response = validStub1(input, init);
            initialVerified.resolve(undefined);
            return response;
          }
          return hijackedStub1(input, init);
        }
        return hijacked ? hijackedStub1(input, init) : validStub1(input, init);
      };

      const input1 = new PassThrough();
      const output1 = new PassThrough();
      const error1 = new PassThrough();
      // Start runMcpStdio while legitimate server is verified (ownedServer === null),
      // wait deterministically for the startup verify call, then hijack port 47821 before forwardLine.
      const run1 = runMcpStdio({
        homeDir: tempHome,
        input: input1,
        output: output1,
        errorOutput: error1,
        openUrl: () => Promise.resolve(true),
      });
      await initialVerified.promise;
      hijacked = true;
      input1.end('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
      await assert.rejects(run1, /server authentication failed/u);
      assert.ok(verifyCalls >= 2);
      assert.equal(mcpCalls, 0);

      // 2. Refresh token flow enforces redirect:'error' on /oauth/token.
      await writeOwnerOnlyFile(
        paths.oauthClientPath,
        `${JSON.stringify({
          clientId: 'client-1',
          refreshToken: 'refresh-1',
          accessToken: 'expired-bearer',
          accessTokenExpiresAt: Date.now() - 10_000,
        })}\n`,
      );
      const observedRedirects = new Map<string, RequestRedirect | undefined>();
      globalThis.fetch = createLoopbackVerifyFetchStub(accessKey, {
        fallback: (url, init) => {
          const pathname = new URL(url).pathname;
          observedRedirects.set(pathname, init?.redirect);
          if (pathname === '/oauth/token') {
            return Response.json({
              access_token: 'refreshed-bearer',
              refresh_token: 'refresh-2',
              expires_in: 3600,
            });
          }
          return Response.json({ jsonrpc: '2.0', id: 2, result: { ok: true } });
        },
      });
      const input2 = new PassThrough();
      const output2 = new PassThrough();
      const error2 = new PassThrough();
      input2.end('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
      await runMcpStdio({
        homeDir: tempHome,
        input: input2,
        output: output2,
        errorOutput: error2,
        openUrl: () => Promise.resolve(true),
      });
      assert.equal(observedRedirects.get('/oauth/token'), 'error');
      assert.equal(observedRedirects.get('/mcp'), 'error');

      // 3. Interactive OAuth: re-verifies loopback server AFTER callback approval before POST /oauth/token,
      // and passes redirect:'error' on /oauth/register.
      await rm(paths.oauthClientPath, { force: true });
      let tokenExchangeCalls = 0;
      let registerRedirect: RequestRedirect | undefined;
      let hijackAfterApproval = false;
      const oauthFallback = (url: string, init?: RequestInit): Response => {
        const pathname = new URL(url).pathname;
        if (pathname === '/oauth/register') {
          registerRedirect = init?.redirect;
          return Response.json({ client_id: 'reg-client-1' }, { status: 201 });
        }
        if (pathname === '/oauth/token') {
          tokenExchangeCalls += 1;
          return Response.json({
            access_token: 'should-not-happen',
            refresh_token: 'should-not-happen',
          });
        }
        return Response.json({});
      };
      const validStub3 = createLoopbackVerifyFetchStub(accessKey, {
        fallback: oauthFallback,
      });
      const hijackedStub3 = createLoopbackVerifyFetchStub(accessKey, {
        verifyOverride: () => Response.json({ v: 1, proof: 'e'.repeat(64) }),
        fallback: oauthFallback,
      });
      globalThis.fetch = (input, init) =>
        hijackAfterApproval
          ? hijackedStub3(input, init)
          : validStub3(input, init);
      const input3 = new PassThrough();
      const output3 = new PassThrough();
      const error3 = new PassThrough();
      input3.write('{"jsonrpc":"2.0","id":3,"method":"ping"}\n');
      await assert.rejects(
        runMcpStdio({
          homeDir: tempHome,
          input: input3,
          output: output3,
          errorOutput: error3,
          openUrl: async (authorizeUrl) => {
            const parsed = new URL(authorizeUrl);
            const redirectUri = parsed.searchParams.get('redirect_uri') ?? '';
            const state = parsed.searchParams.get('state') ?? '';
            // Hijack port 47821 right before the user's browser delivers the auth code.
            hijackAfterApproval = true;
            await sendLoopbackHttp(
              `${redirectUri}?code=ephemeral-code&state=${state}`,
            );
            return true;
          },
        }),
        /server authentication failed/u,
      );
      assert.equal(registerRedirect, 'error');
      assert.equal(tokenExchangeCalls, 0);

      // 4. Interactive OAuth also passes redirect:'error' on POST /oauth/token when server stays trusted.
      await rm(paths.oauthClientPath, { force: true });
      let exchangeRedirect: RequestRedirect | undefined;
      globalThis.fetch = createLoopbackVerifyFetchStub(accessKey, {
        fallback: (url, init) => {
          const pathname = new URL(url).pathname;
          if (pathname === '/oauth/register') {
            return Response.json(
              { client_id: 'reg-client-2' },
              { status: 201 },
            );
          }
          if (pathname === '/oauth/token') {
            exchangeRedirect = init?.redirect;
            return Response.json({
              access_token: 'fresh-bearer',
              refresh_token: 'fresh-refresh',
              expires_in: 3600,
            });
          }
          return Response.json({ jsonrpc: '2.0', id: 4, result: { ok: true } });
        },
      });
      const input4 = new PassThrough();
      const output4 = new PassThrough();
      const error4 = new PassThrough();
      input4.write('{"jsonrpc":"2.0","id":4,"method":"ping"}\n');
      await runMcpStdio({
        homeDir: tempHome,
        input: input4,
        output: output4,
        errorOutput: error4,
        openUrl: async (authorizeUrl) => {
          const parsed = new URL(authorizeUrl);
          const redirectUri = parsed.searchParams.get('redirect_uri') ?? '';
          const state = parsed.searchParams.get('state') ?? '';
          await sendLoopbackHttp(
            `${redirectUri}?code=valid-code&state=${state}`,
          );
          input4.end();
          return true;
        },
      });
      assert.equal(exchangeRedirect, 'error');
    } finally {
      globalThis.fetch = originalFetch;
      await rm(tempHome, { recursive: true, force: true });
    }
  });
});

void it('re-verifies server identity before refreshing and resending after 401', async (context) => {
  const { homeDir, paths, accessKey } = await stdioFixture(context);
  const cases = [
    {
      clientId: 'client-401',
      refreshToken: 'refresh-401',
      accessToken: 'stale-401-bearer',
      hijackAfterPath: '/mcp',
      badProofChar: 'd',
      requestId: 5,
      refreshedToken: 'should-never-refresh',
      expectedTokenCalls: 0,
      minVerifyCalls: 3,
    },
    {
      clientId: 'client-401b',
      refreshToken: 'refresh-401b',
      accessToken: 'stale-401b-bearer',
      hijackAfterPath: '/oauth/token',
      badProofChar: 'c',
      requestId: 6,
      refreshedToken: 'fresh-secret-bearer',
      expectedTokenCalls: 1,
      minVerifyCalls: 4,
    },
  ] as const;

  for (const scenario of cases) {
    await writeOwnerOnlyFile(
      paths.oauthClientPath,
      `${JSON.stringify({
        clientId: scenario.clientId,
        refreshToken: scenario.refreshToken,
        accessToken: scenario.accessToken,
        accessTokenExpiresAt: Date.now() + 3_600_000,
      })}\n`,
    );
    let hijacked = false;
    let verifyCalls = 0;
    let mcpCalls = 0;
    let tokenCalls = 0;
    const fallback = (url: string): Response => {
      const { pathname } = new URL(url);
      if (pathname === '/mcp') {
        mcpCalls += 1;
        if (scenario.hijackAfterPath === '/mcp') hijacked = true;
        return new Response('Unauthorized', { status: 401 });
      }
      if (pathname === '/oauth/token') {
        tokenCalls += 1;
        if (scenario.hijackAfterPath === '/oauth/token') hijacked = true;
        return Response.json({
          access_token: scenario.refreshedToken,
          refresh_token: `${scenario.refreshToken}-next`,
          expires_in: 3600,
        });
      }
      return Response.json({});
    };
    const valid = createLoopbackVerifyFetchStub(accessKey, { fallback });
    const bad = createLoopbackVerifyFetchStub(accessKey, {
      verifyOverride: () =>
        Response.json({ v: 1, proof: scenario.badProofChar.repeat(64) }),
      fallback,
    });
    globalThis.fetch = (input, init) => {
      if (requestUrlFromFetchInput(input).endsWith('/signin/verify-server')) {
        verifyCalls += 1;
      }
      return hijacked ? bad(input, init) : valid(input, init);
    };
    const input = new PassThrough();
    input.end(
      `${JSON.stringify({ jsonrpc: '2.0', id: scenario.requestId, method: 'ping' })}\n`,
    );
    await assert.rejects(
      runMcpStdio({
        homeDir,
        input,
        output: new PassThrough(),
        errorOutput: new PassThrough(),
        openUrl: () => Promise.resolve(true),
      }),
      /server authentication failed/u,
    );
    assert.equal(mcpCalls, 1);
    assert.equal(tokenCalls, scenario.expectedTokenCalls);
    assert.ok(verifyCalls >= scenario.minVerifyCalls);
  }
});

async function stdioFixture(context: TestContext) {
  const homeDir = await mkdtemp(join(tmpdir(), 'ventrilo-stdio-http-'));
  const paths = resolveVentriloPaths(homeDir);
  const accessKey = generateAccessKey();
  const originalFetch = globalThis.fetch;
  context.after(async () => {
    globalThis.fetch = originalFetch;
    await rm(homeDir, { recursive: true, force: true });
  });
  await writeOwnerOnlyFile(paths.accessKeyPath, accessKey);
  await writeOwnerOnlyFile(
    paths.oauthClientPath,
    JSON.stringify({
      clientId: 'client',
      refreshToken: 'refresh',
      accessToken: 'access',
      accessTokenExpiresAt: Date.now() + 3_600_000,
    }),
  );
  return { homeDir, paths, accessKey };
}

void it('ends a pending approval when the stdio client disconnects even if the opener hangs', async (context) => {
  const { homeDir, paths, accessKey } = await stdioFixture(context);
  await rm(paths.oauthClientPath);
  globalThis.fetch = createLoopbackVerifyFetchStub(accessKey, {
    fallback(url) {
      assert.ok(url.endsWith('/oauth/register'));
      return Response.json({ client_id: 'waiting' });
    },
  });
  const input = new PassThrough();
  input.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
  await assert.rejects(
    runMcpStdio({
      homeDir,
      input,
      output: new PassThrough(),
      errorOutput: new PassThrough(),
      openUrl: () => {
        input.end();
        return Promise.withResolvers<boolean>().promise;
      },
    }),
    /disconnected before approval/u,
  );
  await assert.rejects(lstat(paths.oauthClientPath), { code: 'ENOENT' });
});

void it('takes over a dead owner before the next line, verifies the replacement and drops the old session', async (context) => {
  const { homeDir, paths, accessKey } = await stdioFixture(context);
  await writeFile(
    paths.lockPath,
    JSON.stringify({ pid: await allocateDeadPid() }),
  );
  const sessions: (string | null)[] = [];
  let online = true;
  let unavailable = 0;
  let verified = false;
  const trusted = createLoopbackVerifyFetchStub(accessKey, {
    fallback(url, init) {
      assert.ok(url.endsWith('/mcp'));
      assert.ok(verified);
      sessions.push(new Headers(init?.headers).get('Mcp-Session-Id'));
      online = false;
      verified = false;
      return new Response(null, {
        status: 202,
        headers: { 'Mcp-Session-Id': 'old-session' },
      });
    },
  });
  globalThis.fetch = (input, init) => {
    if (requestUrlFromFetchInput(input).endsWith('/signin/verify-server')) {
      if (!online) {
        unavailable += 1;
        return Promise.reject(new Error('ECONNREFUSED'));
      }
      verified = true;
    }
    return trusted(input, init);
  };
  const input = new PassThrough();
  input.end(
    '{"jsonrpc":"2.0","method":"notifications/initialized"}\n'.repeat(2),
  );
  const stop = context.mock.fn(() => Promise.resolve());
  await runMcpStdio({
    homeDir,
    input,
    output: new PassThrough(),
    async startServer() {
      assert.ok((await lstat(paths.lockPath)).isFile());
      online = true;
      return { stop };
    },
  });
  assert.deepEqual(sessions, [null, null]);
  assert.ok(unavailable <= 2, 'a dead lock should not require polling');
  assert.equal(stop.mock.callCount(), 1);
  await assert.rejects(lstat(paths.lockPath), { code: 'ENOENT' });
});

void it('does not replay a request when the borrowed server disappears during POST', async (context) => {
  const { homeDir, accessKey } = await stdioFixture(context);
  let sends = 0;
  globalThis.fetch = createLoopbackVerifyFetchStub(accessKey, {
    fallback() {
      sends += 1;
      throw new Error('connection reset after send');
    },
  });
  const input = new PassThrough();
  input.end('{"jsonrpc":"2.0","id":1,"method":"tools/call"}\n');
  await assert.rejects(
    runMcpStdio({
      homeDir,
      input,
      output: new PassThrough(),
      startServer: () => assert.fail('must not take over after a send'),
    }),
    /connection reset after send/u,
  );
  assert.equal(sends, 1);
});

void it('bounds the wait for a live owner and preserves its lock', async (context) => {
  const { homeDir, paths } = await stdioFixture(context);
  const lock = await acquireServerLock(paths.lockPath);
  assert.ok(lock);
  context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  globalThis.fetch = () => {
    context.mock.timers.tick(13_000);
    return Promise.reject(new Error('ECONNREFUSED'));
  };
  const input = new PassThrough();
  input.end();
  await assert.rejects(
    runMcpStdio({
      homeDir,
      input,
      startServer: () => assert.fail('must not take over from a live owner'),
    }),
    /did not become ready/u,
  );
  assert.equal(await lock.release(), true);
});

void it('returns one correlated error per failed HTTP request and keeps forwarding lines', async (context) => {
  const { homeDir, accessKey } = await stdioFixture(context);
  const success = { jsonrpc: '2.0', id: 4, result: {} };
  let calls = 0;
  globalThis.fetch = createLoopbackVerifyFetchStub(accessKey, {
    fallback: (url) => {
      assert.ok(url.endsWith('/mcp'));
      calls += 1;
      if (calls === 5) return Response.json(success);
      return new Response('upstream diagnostic', { status: 503 });
    },
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  let replies = '';
  let diagnostics = '';
  output.on('data', (chunk: Buffer) => {
    replies += chunk.toString();
  });
  errorOutput.on('data', (chunk: Buffer) => {
    diagnostics += chunk.toString();
  });
  input.end(
    [
      '{"jsonrpc":"2.0","method":"ping","id":0}',
      '{"jsonrpc":"2.0","method":"notifications/initialized"}',
      '{"jsonrpc":"2.0","result":{},"id":2}',
      '{"jsonrpc":"2.0","method":"ping","id":"abc"}',
      '{"jsonrpc":"2.0","method":"ping","id":4}',
    ].join('\n'),
  );
  await runMcpStdio({ homeDir, input, output, errorOutput });
  const error = {
    code: -32000,
    message: 'Local MCP request failed (HTTP 503)',
  };
  assert.deepEqual(
    replies
      .trim()
      .split('\n')
      .map((line): unknown => JSON.parse(line)),
    [
      { jsonrpc: '2.0', id: 0, error },
      { jsonrpc: '2.0', id: 'abc', error },
      success,
    ],
  );
  assert.match(diagnostics, /upstream diagnostic/u);
});
