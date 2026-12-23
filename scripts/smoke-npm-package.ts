import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { z } from 'zod';

const origin = 'http://127.0.0.1:47821';
const redirectUri = 'http://127.0.0.1:48999/callback';
const verifier = 's'.repeat(43);

/**
 * Minimal cross-platform environment allowlist for running `npm` lifecycle
 * scripts (including `workerd` postinstall) and isolated CLI binaries without
 * exposing CI OIDC tokens, GitHub tokens, npm auth tokens, or host npm configs.
 */
const safeSmokeEnvKeys: readonly string[] = [
  'PATH',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'npm_config_cafile',
  'SystemRoot',
  'ComSpec',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'SystemDrive',
  'WINDIR',
  'USERNAME',
];

/**
 * Builds a minimal sanitized environment for `npm` and isolated CLI execution
 * in `smoke-npm-package.ts`, stripping all non-allowlisted variables (such as
 * `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, `GITHUB_TOKEN`, `NPM_TOKEN`, and
 * `NODE_AUTH_TOKEN`) and isolating `HOME`/`USERPROFILE`/user & global npm
 * configs/cache inside `workDir`.
 */
export function buildSanitizedSmokeEnv(
  sourceEnv: NodeJS.ProcessEnv,
  workDir: string,
): NodeJS.ProcessEnv {
  const lowerLookup = new Map<string, string>();
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value !== undefined) lowerLookup.set(key.toLowerCase(), value);
  }
  const env: NodeJS.ProcessEnv = {
    HOME: workDir,
    USERPROFILE: workDir,
    npm_config_userconfig: join(workDir, '.npmrc'),
    npm_config_globalconfig: join(workDir, '.npmrc-global'),
    npm_config_cache: join(workDir, '.npm-cache'),
  };
  for (const key of safeSmokeEnvKeys) {
    const value = lowerLookup.get(key.toLowerCase());
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function exec(
  cmd: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  useShell = false,
): string {
  return execFileSync(cmd, [...args], {
    cwd,
    env,
    encoding: 'utf8',
    shell: useShell,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function execNpm(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): string {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  return exec(npmCmd, args, cwd, env, process.platform === 'win32');
}

async function waitForLocalServer(
  ready: () => boolean,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}/signin`, {
        signal: AbortSignal.timeout(1_000),
      });
      if (res.status === 200 && ready()) return;
    } catch {
      // keep polling until ready
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(
    'Timed out waiting for local Miniflare server on 127.0.0.1:47821',
  );
}

function cookiePair(header: string): string {
  const pair = header.split(';')[0];
  assert.ok(pair);
  return pair;
}

function checkForeignHost(): Promise<number> {
  return new Promise<number>((resolveStatus, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: 47821,
        path: '/signin',
        headers: { Host: 'evil.example:47821' },
      },
      (res) => {
        res.resume();
        resolveStatus(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      tarball: { type: 'string' },
    },
  });
  const distNpm = resolve('dist/npm');
  const workDir = await mkdtemp(join(tmpdir(), 'ventrilo-npm-pack-smoke-'));
  const installDir = join(workDir, 'install');
  const homeDir = join(workDir, 'home');
  const packDir = join(workDir, 'pack');
  const isolatedEnv = buildSanitizedSmokeEnv(process.env, workDir);

  try {
    await mkdir(installDir, { recursive: true });
    let tarballPath: string;
    if (values.tarball !== undefined) {
      tarballPath = resolve(values.tarball);
      console.log(`Using pre-packed tarball: ${tarballPath}`);
    } else {
      await mkdir(packDir, { recursive: true });
      // 1. Pack dist/npm into an exact tarball.
      execNpm(['pack', '--pack-destination', packDir], distNpm, isolatedEnv);
      const tgz = (await readdir(packDir)).find((f) => f.endsWith('.tgz'));
      assert.ok(tgz, 'npm pack did not produce a .tgz tarball');
      tarballPath = join(packDir, tgz);
      console.log(`Packed tarball: ${tgz}`);
    }

    // 2. Install exact tarball into an empty isolated temp directory (no pnpm, no repo).
    execNpm(['init', '-y'], installDir, isolatedEnv);
    execNpm(
      ['install', '--no-audit', '--no-fund', tarballPath],
      installDir,
      isolatedEnv,
    );

    const installed = join(
      installDir,
      'node_modules',
      '@ventrilo-ai',
      'browser-control',
    );
    const workerFiles = await readdir(join(installed, 'worker'), {
      recursive: true,
    });
    assert.deepEqual(
      workerFiles.filter((file) => file.endsWith('.map')),
      [],
    );
    const cliJs = join(installed, 'bin', 'ventrilo.js');

    // 3. Verify --version and setup from isolated install.
    const versionOut = exec(
      process.execPath,
      [cliJs, '--version'],
      installDir,
      isolatedEnv,
    ).trim();
    assert.match(versionOut, /^@ventrilo-ai\/browser-control \d+\.\d+\.\d+/u);
    // Native Messaging launches this bundle outside the npm installation.
    const detachedCli = join(workDir, 'ventrilo.mjs');
    await copyFile(cliJs, detachedCli);
    assert.match(
      exec(process.execPath, [detachedCli, '--help'], workDir, isolatedEnv),
      /Ventrilo Browser Control CLI/u,
    );
    const setupOut = exec(
      process.execPath,
      [cliJs, 'setup', '--home', homeDir],
      installDir,
      isolatedEnv,
    );
    assert.match(setupOut, /start --pair/u);
    assert.doesNotMatch(setupOut, /@latest/u);
    console.log(`Isolated setup succeeded (${versionOut})`);

    // 4. Boot live Miniflare 5 server from the isolated npm install.
    const startServer = (pair = false) => {
      const child = spawn(
        process.execPath,
        [
          cliJs,
          'start',
          '--home',
          homeDir,
          ...(pair ? ['--pair', '--no-open'] : []),
        ],
        {
          cwd: installDir,
          env: isolatedEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      return {
        child,
        ready: () =>
          !pair || /\/signin\?pair=1#code=[A-Za-z0-9_-]{32,}/u.test(stdout),
        stop: async () => {
          child.kill('SIGTERM');
          await new Promise<void>((resolveStop) => {
            child.once('exit', () => {
              resolveStop();
            });
            setTimeout(() => {
              child.kill('SIGKILL');
              resolveStop();
            }, 5_000);
          });
        },
        stderr: () => stderr,
      };
    };

    let server = startServer(true);
    let sessionCookie = '';
    let clientId = '';
    let refreshToken = '';

    try {
      await waitForLocalServer(server.ready);
      console.log('Live Miniflare server ready on http://127.0.0.1:47821');

      // Verify Miniflare debug endpoints are NOT exposed.
      const explorer = await fetch(`${origin}/cdn-cgi/local/explorer`);
      assert.equal(explorer.status, 401);
      const scheduled = await fetch(`${origin}/cdn-cgi/local/scheduled`);
      assert.equal(scheduled.status, 401);

      // Verify foreign Host header is refused with 403.
      const foreignHost = await checkForeignHost();
      assert.equal(foreignHost, 403);

      // Verify `pair` mints a 60s single-use code and authenticates a real session.
      const pairOut = exec(
        process.execPath,
        [cliJs, 'pair', '--home', homeDir, '--no-open'],
        installDir,
        isolatedEnv,
      );
      const pairUrl =
        /http:\/\/127\.0\.0\.1:47821\/signin\?pair=1#code=([A-Za-z0-9_-]+)/u.exec(
          pairOut,
        );
      assert.ok(pairUrl?.[1], 'Missing pairing URL in output');
      const redeem = await fetch(`${origin}/signin/access-key`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ pairingCode: pairUrl[1] }),
      });
      assert.equal(redeem.status, 200);
      const setCookie = redeem.headers.get('set-cookie');
      assert.ok(setCookie);
      sessionCookie = cookiePair(setCookie);

      // Replay of same pairing code fails.
      const replay = await fetch(`${origin}/signin/access-key`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ pairingCode: pairUrl[1] }),
      });
      assert.equal(replay.status, 401);

      // Monitor page loads with ws:// CSP and disabled usage analytics.
      const monitor = await fetch(`${origin}/monitor/`, {
        headers: { Cookie: sessionCookie },
      });
      assert.equal(monitor.status, 200);
      assert.match(
        monitor.headers.get('content-security-policy') ?? '',
        /ws:\/\/127\.0\.0\.1:47821/u,
      );
      assert.match(
        await monitor.text(),
        /<meta name="ventrilo-usage-analytics" content="disabled">/u,
      );

      // Complete OAuth 2.1 flow as a Connected App.
      const reg = await fetch(`${origin}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Ventrilo Local Smoke Client',
          redirect_uris: [redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      });
      assert.equal(reg.status, 201);
      clientId = z
        .object({ client_id: z.string().min(1) })
        .parse(await reg.json()).client_id;
      const challenge = createHash('sha256')
        .update(verifier)
        .digest('base64url');
      const consentGet = await fetch(
        `${origin}/authorize?${new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: 'smoke-state',
        }).toString()}`,
        { headers: { Cookie: sessionCookie }, redirect: 'manual' },
      );
      assert.equal(consentGet.status, 200);
      const consentHtml = await consentGet.text();
      const handle = /name="handle" value="([^"]+)"/u.exec(consentHtml)?.[1];
      assert.ok(handle);
      const consentCookies = consentGet.headers.getSetCookie().map(cookiePair);
      const approve = await fetch(`${origin}/authorize`, {
        method: 'POST',
        headers: {
          Origin: origin,
          Cookie: [sessionCookie, ...consentCookies].join('; '),
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ handle, decision: 'approve' }).toString(),
        redirect: 'manual',
      });
      assert.equal(approve.status, 302);
      const code = new URL(
        approve.headers.get('location') ?? '',
      ).searchParams.get('code');
      assert.ok(code);
      const tokenRes = await fetch(`${origin}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: clientId,
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }).toString(),
      });
      assert.equal(tokenRes.status, 200);
      refreshToken = z
        .object({ refresh_token: z.string().min(1) })
        .parse(await tokenRes.json()).refresh_token;
      console.log(
        'Verified pair + Monitor + OAuth 2.1 Connected App + security guards.',
      );
    } finally {
      await server.stop();
    }

    // 5. Cold restart: verify KV + SQLite state persisted across restart!
    server = startServer();
    try {
      await waitForLocalServer(server.ready);
      const monitorAfterRestart = await fetch(`${origin}/monitor/`, {
        headers: { Cookie: sessionCookie },
      });
      assert.equal(monitorAfterRestart.status, 200);
      const refreshed = await fetch(`${origin}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: refreshToken,
        }).toString(),
      });
      assert.equal(refreshed.status, 200);
      console.log(
        'Verified offline restart persistence for session & OAuth refresh token!',
      );
    } finally {
      await server.stop();
    }

    // 6. Clean remove.
    exec(
      process.execPath,
      [cliJs, 'remove', '--home', homeDir],
      installDir,
      isolatedEnv,
    );
    console.log('ALL ISOLATED NPM PACK SMOKE CHECKS PASSED!');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  await main();
}
