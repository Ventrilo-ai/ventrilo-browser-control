import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';

import { z } from 'zod';

import {
  formatNativeStatus,
  formatPageResult,
  pruneCaptureFiles,
  runInit,
  sendNativeAction,
} from '../../cli/actions.ts';
import { startNativeHost } from '../../cli/native-host.ts';
import {
  allowedExtensionOrigins,
  buildNativeHostManifest,
  buildWindowsLauncherFiles,
  computeNativeIpcMac,
  createChunkReassembler,
  createNativeFrameDecoder,
  encodeNativeMessage,
  ensureNativeToken,
  generateNativeToken,
  installNativeHost,
  maxNativeMessageBytes,
  nativeHostName,
  nativeIpcProtocolVersion,
  readNativeToken,
  resolveNativeSocketCandidates,
  resolveNativeSocketPath,
} from '../../cli/native-messaging.ts';
import { localCliEnableUrl, resolveVentriloPaths } from '../../cli/paths.ts';
import { splitNativeResponse } from '../../extension/native-bridge.ts';

function collectSlicedFrames(combined: Buffer): unknown[] {
  const received: unknown[] = [];
  const decode = createNativeFrameDecoder((msg) => {
    received.push(msg);
  });
  // Feed in tiny 3-byte slices to test partial header and payload buffering.
  for (let offset = 0; offset < combined.byteLength; offset += 3) {
    decode(combined.subarray(offset, offset + 3));
  }
  return received;
}

const mockHostRequestSchema = z.object({
  kind: z.literal('request'),
  id: z.string(),
  action: z.object({ type: z.string() }),
});

type MockHostRequest = z.infer<typeof mockHostRequestSchema>;

function writeMockResponse(
  extToHost: PassThrough,
  id: string,
  payload:
    | { readonly ok: true; readonly result: unknown }
    | { readonly ok: false; readonly error: string },
): void {
  for (const chunk of splitNativeResponse(id, payload)) {
    extToHost.write(encodeNativeMessage(chunk));
  }
}

function defaultMockExtensionHandler(
  req: MockHostRequest,
  extToHost: PassThrough,
): void {
  const result =
    req.action.type === 'tabs'
      ? {
          tabs: [
            { tab: 7, title: 'Example', url: 'https://example.com' },
            {
              tab: 8,
              title: 'Sleeping',
              url: 'https://example.com/sleep',
              state: 'frozen',
            },
          ],
        }
      : {
          view: '33333333-3333-4333-8333-333333333333',
          title: 'Example',
          url: 'https://example.com',
          png: Buffer.from('fake-png-bytes').toString('base64'),
        };
  writeMockResponse(extToHost, req.id, { ok: true, result });
}

function attachMockExtensionPeer(
  extToHost: PassThrough,
  hostToExt: PassThrough,
  onRequest: (
    req: MockHostRequest,
    extToHost: PassThrough,
  ) => void = defaultMockExtensionHandler,
): void {
  const decodeHostReq = createNativeFrameDecoder((raw) => {
    const req = mockHostRequestSchema.safeParse(raw);
    if (!req.success) return;
    onRequest(req.data, extToHost);
  });
  hostToExt.on('data', (chunk: Buffer) => {
    decodeHostReq(chunk);
  });
}

void it('reports a responding local bridge independently of cloud and pause status', () => {
  for (const stopped of [true, false]) {
    const reply = { extensionId: 'test', cloudConnected: false, stopped };
    assert.deepEqual(formatNativeStatus(reply), {
      ...reply,
      localCliConnected: true,
    });
  }
  assert.throws(() => formatNativeStatus({}));
});

void describe('Chrome Native Messaging framing, manifest, and mutually authenticated IPC bridge', () => {
  void it('encodes and decodes fragmented 4-byte LE frames and reassembles chunked >1 MiB payloads', () => {
    const combined = Buffer.concat([
      encodeNativeMessage({ kind: 'hello', version: '1.0.3' }),
      encodeNativeMessage({ kind: 'ping' }),
    ]);
    assert.deepEqual(collectSlicedFrames(combined), [
      { kind: 'hello', version: '1.0.3' },
      { kind: 'ping' },
    ]);

    // Split a 1.3 MiB base64 payload into chunks (<600 KiB each) and reassemble.
    const pdf = splitNativeResponse('pdf', {
      ok: true,
      result: {
        page: {
          response_status: 404,
          view: '00000000-0000-0000-0000-000000000000',
          png: 'data',
        },
      },
    });
    assert.deepEqual(JSON.parse(pdf[0]?.data ?? ''), {
      ok: true,
      result: { page: { png: 'data' } },
    });
    const bigPayload = 'A'.repeat(1_300_000);
    const chunks = splitNativeResponse('req-1', {
      ok: true,
      result: { png: bigPayload },
    });
    assert.equal(chunks.length, 3);
    const reassembler = createChunkReassembler();
    assert.deepEqual(reassembler.push(chunks[0]), { status: 'incomplete' });
    assert.deepEqual(reassembler.push(chunks[1]), { status: 'incomplete' });
    const done = reassembler.push(chunks[2]);
    assert.ok(done.status === 'complete');
    assert.equal(done.id, 'req-1');
    assert.deepEqual(done.payload, {
      ok: true,
      result: { png: bigPayload },
    });
  });

  void it('installs Native Messaging manifest, owner-only native-token, and supports init auto-open', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ventrilo-native-manifest-'));
    const homeDir = join(dir, 'home');
    const manifestDir = join(dir, 'manifests');
    try {
      await writeFile(join(dir, 'ventrilo.js'), '// test CLI');
      const openedUrls: string[] = [];
      const result = await runInit({
        homeDir,
        cliEntrypoint: join(dir, 'ventrilo.js'),
        manifestDirOverride: manifestDir,
        open: true,
        openUrl: (url) => {
          openedUrls.push(url);
          return Promise.resolve(true);
        },
      });
      assert.equal(result.manifestPaths.length, 1);
      assert.equal(result.enableUrl, localCliEnableUrl);
      assert.equal(result.opened, true);
      assert.deepEqual(openedUrls, [localCliEnableUrl]);

      const manifestPath = result.manifestPaths[0];
      assert.ok(manifestPath);
      const parsed = z
        .object({
          name: z.literal(nativeHostName),
          type: z.literal('stdio'),
          path: z.string().min(1),
          allowed_origins: z.array(z.string()),
        })
        .parse(JSON.parse(await readFile(manifestPath, 'utf8')));
      assert.equal(parsed.path, result.launcherPath);
      for (const origin of allowedExtensionOrigins) {
        assert.ok(parsed.allowed_origins.includes(origin), origin);
      }
      const token = await readNativeToken(homeDir);
      assert.ok(token !== null && /^[0-9a-f]{64}$/u.test(token));
      if (process.platform !== 'win32') {
        assert.equal((await stat(result.launcherPath)).mode & 0o777, 0o700);
        const tokenPath = resolveVentriloPaths(homeDir).nativeTokenPath;
        assert.equal((await stat(tokenPath)).mode & 0o777, 0o600);
      }
      const custom = buildNativeHostManifest(result.launcherPath, [
        'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/',
      ]);
      assert.equal(
        custom.allowed_origins.length,
        allowedExtensionOrigins.length + 1,
      );

      // Re-init refreshes the installed bundle and preserves the native token.
      const bundle = join(dir, 'ventrilo.js');
      await writeFile(
        bundle,
        'console.log(JSON.stringify(process.argv.slice(2)));',
      );
      await installNativeHost({
        homeDir,
        cliEntrypoint: join(dir, 'ventrilo.js'),
        manifestDirOverride: manifestDir,
      });
      assert.equal(await readNativeToken(homeDir), token);
      await rm(bundle);
      const output =
        process.platform === 'win32'
          ? execFileSync(process.execPath, [
              join(homeDir, 'native-host', 'boot.mjs'),
            ])
          : execFileSync(result.launcherPath);
      assert.equal(
        output.toString().trim(),
        JSON.stringify(['native-host', '--home', homeDir]),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  void it('bridges local CLI actions over mutually HMAC-authenticated IPC and rejects wrong tokens or unauthenticated peers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ventrilo-native-ipc-'));
    const socketPath = join(dir, 'native.sock');
    const extToHost = new PassThrough();
    const hostToExt = new PassThrough();

    attachMockExtensionPeer(extToHost, hostToExt);

    const host = await startNativeHost({
      homeDir: dir,
      socketPath,
      input: extToHost,
      output: hostToExt,
    });
    try {
      if (process.platform !== 'win32') {
        assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
      }
      await sendNativeFrame(extToHost, {
        kind: 'hello',
        extensionId: 'lmpoohfhlmpcnkhajlomnblkdaanncip',
        extensionVersion: '1.0.3',
      });

      const hostStatus = await sendNativeAction(
        { type: 'host_status' },
        { homeDir: dir, socketPath },
      );
      assert.deepEqual(hostStatus, {
        connected: true,
        extension: {
          extensionId: 'lmpoohfhlmpcnkhajlomnblkdaanncip',
          extensionVersion: '1.0.3',
        },
        socketPath,
      });

      const tabs = await sendNativeAction(
        { type: 'tabs' },
        { homeDir: dir, socketPath },
      );
      assert.deepEqual(tabs, {
        tabs: [
          { tab: 7, title: 'Example', url: 'https://example.com' },
          {
            tab: 8,
            title: 'Sleeping',
            url: 'https://example.com/sleep',
            state: 'frozen',
          },
        ],
      });

      const seen = await sendNativeAction(
        { type: 'see_page', tab: 7, mode: 'image' },
        { homeDir: dir, socketPath },
      );
      const outPng = join(dir, 'shot.png');
      const formatted = z
        .object({
          view: z.string(),
          image_path: z.string(),
        })
        .parse(await formatPageResult(seen, outPng));
      assert.equal(formatted.image_path, outPng);
      assert.equal(await readFile(outPng, 'utf8'), 'fake-png-bytes');

      const outNested = join(dir, 'nested.png');
      const nested = z
        .object({
          state: z.literal('complete'),
          page: z.object({ image_path: z.string() }),
        })
        .parse(
          await formatPageResult(
            {
              state: 'complete',
              page: {
                view: '33333333-3333-4333-8333-333333333333',
                png: Buffer.from('nested-png-bytes').toString('base64'),
              },
            },
            outNested,
          ),
        );
      assert.equal(nested.page.image_path, outNested);
      assert.equal(await readFile(outNested, 'utf8'), 'nested-png-bytes');

      // Wrong client token fails mutual auth before sending the action!
      await assert.rejects(
        sendNativeAction(
          { type: 'tabs' },
          { homeDir: dir, socketPath, nativeToken: generateNativeToken() },
        ),
        /authentication failed/u,
      );

      // Legacy unauthenticated raw `{ action }` request is rejected by the host.
      const legacyClientReply = await rawIpcExchange(
        socketPath,
        `${JSON.stringify({ action: { type: 'tabs' } })}\n`,
      );
      assert.match(legacyClientReply, /Local IPC authentication required/u);

      // Forged clientMac after a valid hello is rejected by the host.
      const forgedMacReply = await forgedClientMacExchange(socketPath);
      assert.match(forgedMacReply, /Local IPC authentication failed/u);
    } finally {
      await host.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  void it('rejects unauthenticated legacy hosts and untrusted spoofed IPC peers without sending actions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ventrilo-spoof-ipc-'));
    const legacySock = join(dir, 'legacy.sock');
    const spoofSock = join(dir, 'spoof.sock');
    const token = await ensureNativeToken(dir);
    const legacyServer = await listenLegacyIpcServer(legacySock);
    const spoofServer = await listenSpoofIpcServer(spoofSock);
    try {
      await assert.rejects(
        sendNativeAction(
          { type: 'tabs' },
          { homeDir: dir, socketPath: legacySock, nativeToken: token },
        ),
        /older or unauthenticated IPC protocol/u,
      );
      await assert.rejects(
        sendNativeAction(
          { type: 'tabs' },
          { homeDir: dir, socketPath: spoofSock, nativeToken: token },
        ),
        /authentication failed/u,
      );
      assert.equal(spoofServer.receivedSecondLine(), false);
    } finally {
      await legacyServer.close();
      await spoofServer.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  void it('prefers $XDG_RUNTIME_DIR for long POSIX --home paths, uses salted per-home Windows pipes, and builds hardened run.cmd', async () => {
    const tokenA = generateNativeToken();
    const tokenB = generateNativeToken();

    // Salted per-home Windows named pipes vary by home and token and require a token.
    const pipeA = resolveNativeSocketPath('C:\\Users\\alice\\.ventrilo', {
      platform: 'win32',
      nativeToken: tokenA,
    });
    const pipeB = resolveNativeSocketPath('C:\\Users\\alice\\other-home', {
      platform: 'win32',
      nativeToken: tokenA,
    });
    const pipeDifferentToken = resolveNativeSocketPath(
      'C:\\Users\\alice\\.ventrilo',
      {
        platform: 'win32',
        nativeToken: tokenB,
      },
    );
    assert.match(pipeA, /^\\\\\.\\pipe\\ventrilo-bc-[0-9a-f]{32}$/u);
    assert.notEqual(pipeA, pipeB);
    assert.notEqual(pipeA, pipeDifferentToken);
    assert.throws(
      resolveNativeSocketPath.bind(undefined, 'C:\\Users\\alice\\.ventrilo', {
        platform: 'win32',
      }),
      /token is required/u,
    );

    // Hardened Windows launcher keeps cliPath/homeDir out of cmd.exe syntax and escapes % in nodeExe.
    const winFiles = buildWindowsLauncherFiles({
      nodeExe: 'C:\\Program Files\\100%Node\\node.exe',
      cliPath: 'C:\\Users\\R&D\\%TEMP%\\!BANG!\\ventrilo.js',
      homeDir: 'C:\\Users\\R&D\\home&calc\\%APPDATA%',
    });
    assert.match(winFiles.runCmd, /setlocal DisableDelayedExpansion/u);
    assert.match(
      winFiles.runCmd,
      /"C:\\Program Files\\100%%Node\\node\.exe" "%~dp0boot\.mjs"/u,
    );
    assert.doesNotMatch(winFiles.runCmd, /calc|APPDATA|BANG|ventrilo\.js/u);
    const parsedConfig = z
      .strictObject({
        v: z.literal(1),
        cliPath: z.string(),
        homeDir: z.string(),
      })
      .parse(JSON.parse(winFiles.configJson));
    assert.equal(
      parsedConfig.cliPath,
      'C:\\Users\\R&D\\%TEMP%\\!BANG!\\ventrilo.js',
    );
    assert.equal(parsedConfig.homeDir, 'C:\\Users\\R&D\\home&calc\\%APPDATA%');
    assert.throws(
      buildWindowsLauncherFiles.bind(undefined, {
        nodeExe: 'C:\\bad"quote\\node.exe',
        cliPath: 'C:\\cli.js',
        homeDir: 'C:\\home',
      }),
    );
    assert.throws(
      buildWindowsLauncherFiles.bind(undefined, {
        nodeExe: 'C:\\bad\r\nnode.exe',
        cliPath: 'C:\\cli.js',
        homeDir: 'C:\\home',
      }),
    );

    if (process.platform === 'win32') return;
    const base = await mkdtemp(join(tmpdir(), 'ventrilo-long-home-'));
    const longHome = join(
      base,
      'very-long-directory-segment-for-sun-path-testing',
      'another-long-segment-pushing-past-104-bytes',
      'ventrilo-home',
    );
    try {
      const xdgSocket = resolveNativeSocketPath(longHome, {
        xdgRuntimeDir: '/run/user/1000',
      });
      assert.ok(xdgSocket.startsWith('/run/user/1000/ventrilo/'));
      assert.ok(Buffer.byteLength(xdgSocket, 'utf8') <= 96);

      const socketPath = resolveNativeSocketPath(longHome, {
        xdgRuntimeDir: '',
      });
      assert.ok(Buffer.byteLength(longHome, 'utf8') > 104);
      assert.ok(Buffer.byteLength(socketPath, 'utf8') <= 96);
      const extToHost = new PassThrough();
      const hostToExt = new PassThrough();
      const host = await startNativeHost({
        homeDir: longHome,
        socketPath,
        input: extToHost,
        output: hostToExt,
      });
      try {
        assert.equal(host.socketPath, socketPath);
        const status = await sendNativeAction(
          { type: 'host_status' },
          { homeDir: longHome, socketPath },
        );
        assert.deepEqual(status, {
          connected: false,
          extension: null,
          socketPath,
        });
      } finally {
        await host.close();
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  void it('waits for an installed host that binds just after the first CLI request', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ventrilo-host-wake-'));
    const homeDir = join(dir, 'home');
    const manifestFile = join(dir, `${nativeHostName}.json`);
    try {
      const launcher = join(
        homeDir,
        'native-host',
        process.platform === 'win32' ? 'run.cmd' : 'run.sh',
      );
      await ensureNativeToken(homeDir);
      await mkdir(dirname(launcher), { recursive: true });
      await writeFile(launcher, '');
      await writeFile(manifestFile, JSON.stringify({ path: launcher }));
      const request = sendNativeAction(
        { type: 'host_status' },
        { homeDir, manifestPathsOverride: [manifestFile] },
      );
      await new Promise((resolve) => setTimeout(resolve, 75));
      const host = await startNativeHost({
        homeDir,
        input: new PassThrough(),
        output: new PassThrough(),
      });
      try {
        assert.deepEqual(await request, {
          connected: false,
          extension: null,
          socketPath: host.socketPath,
        });
      } finally {
        await host.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  void it('prints clickable /local-cli URL on connection failure depending on manifest presence and rejects unsafe POSIX permissions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ventrilo-cli-errors-'));
    const homeDir = join(dir, 'home');
    const manifestFile = join(dir, `${nativeHostName}.json`);
    try {
      // 1. Manifest absent (or pointing at a different home) -> 2-step init + enable URL.
      await writeFile(
        manifestFile,
        '{"path":"/tmp/other-home/run.sh"}\n',
        'utf8',
      );
      await assert.rejects(
        sendNativeAction(
          { type: 'tabs' },
          { homeDir, manifestPathsOverride: [manifestFile] },
        ),
        new RegExp(
          `init[\\s\\S]*${localCliEnableUrl.replaceAll('/', '\\/')}`,
          'u',
        ),
      );

      // A manifest alone is not useful if the launcher has gone missing.
      const launcher = join(
        homeDir,
        'native-host',
        process.platform === 'win32' ? 'run.cmd' : 'run.sh',
      );
      await writeFile(manifestFile, JSON.stringify({ path: launcher }), 'utf8');
      await ensureNativeToken(homeDir);
      await assert.rejects(
        sendNativeAction(
          { type: 'tabs' },
          { homeDir, manifestPathsOverride: [manifestFile] },
        ),
        /init --home '.*ventrilo-cli-errors-.*home'/u,
      );

      // 2. Manifest and launcher installed for this home -> direct enable URL.
      await mkdir(join(homeDir, 'native-host'), { recursive: true });
      await writeFile(launcher, '');
      await assert.rejects(
        sendNativeAction(
          { type: 'tabs' },
          { homeDir, manifestPathsOverride: [manifestFile] },
        ),
        new RegExp(
          `Enable Local CLI in Chrome: ${localCliEnableUrl.replaceAll('/', '\\/')}`,
          'u',
        ),
      );

      // 3. POSIX loose permissions on native-token or socket directory fail closed.
      if (process.platform !== 'win32') {
        const tokenPath = resolveVentriloPaths(homeDir).nativeTokenPath;
        await chmod(tokenPath, 0o644);
        await assert.rejects(
          readNativeToken(homeDir),
          /non-owner permissions/u,
        );
        await chmod(tokenPath, 0o600);

        const looseDir = join(dir, 'loose-ipc');
        await mkdir(looseDir, { mode: 0o755 });
        await chmod(looseDir, 0o755);
        const extToHost = new PassThrough();
        const hostToExt = new PassThrough();
        await assert.rejects(
          startNativeHost({
            homeDir,
            socketPath: join(looseDir, 'native.sock'),
            input: extToHost,
            output: hostToExt,
          }),
          /non-owner permissions/u,
        );
      }
      await writeFile(resolveVentriloPaths(homeDir).nativeTokenPath, 'invalid');
      await assert.rejects(
        ensureNativeToken(homeDir),
        /move this file aside.*same home/u,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  void it('stores default scratch PNGs in owner-only ~/.ventrilo/captures/ with 24h & count pruning, while keeping explicit --out untouched', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ventrilo-png-actions-'));
    const homeDir = join(dir, 'home');
    const capturesDir = resolveVentriloPaths(homeDir).capturesDir;
    const pngBase64 = Buffer.from('png-body').toString('base64');
    try {
      // Non-UUID / path-traversal view is rejected explicitly without writing a file.
      await assert.rejects(
        formatPageResult({ view: '../../evil', png: pngBase64 }, undefined, {
          homeDir,
        }),
      );
      await assert.rejects(
        formatPageResult(
          {
            state: 'complete',
            page: { view: 'not-a-uuid', png: pngBase64 },
          },
          undefined,
          { homeDir },
        ),
      );

      // Auto-named screenshot writes inside <homeDir>/captures/ (NOT tmpdir()) with 0700 dir & 0600 file.
      const viewId = randomUUID();
      const expectedAutoPath = join(capturesDir, `ventrilo-${viewId}.png`);
      const formatted = z
        .object({ view: z.uuid(), image_path: z.string() })
        .parse(
          await formatPageResult({ view: viewId, png: pngBase64 }, undefined, {
            homeDir,
          }),
        );
      assert.equal(formatted.image_path, expectedAutoPath);
      assert.equal(await readFile(expectedAutoPath, 'utf8'), 'png-body');
      if (process.platform !== 'win32') {
        assert.equal((await stat(capturesDir)).mode & 0o777, 0o700);
        assert.equal((await stat(expectedAutoPath)).mode & 0o777, 0o600);
      }

      // Calling again with the same view refuses to overwrite pre-existing auto-named target (EEXIST).
      await assert.rejects(
        formatPageResult({ view: viewId, png: pngBase64 }, undefined, {
          homeDir,
        }),
        /EEXIST/u,
      );

      // Pre-planted symlink at auto-named target is also rejected without following it.
      if (process.platform !== 'win32') {
        const symlinkViewId = randomUUID();
        const symlinkTarget = join(dir, 'innocent.txt');
        await writeFile(symlinkTarget, 'keep-me', 'utf8');
        const plantedAutoPath = join(
          capturesDir,
          `ventrilo-${symlinkViewId}.png`,
        );
        await symlink(symlinkTarget, plantedAutoPath);
        await assert.rejects(
          formatPageResult({ view: symlinkViewId, png: pngBase64 }, undefined, {
            homeDir,
          }),
          /EEXIST/u,
        );
        assert.equal((await lstat(plantedAutoPath)).isSymbolicLink(), true);
        assert.equal(await readFile(symlinkTarget, 'utf8'), 'keep-me');
      }

      // Missing view uses a random UUID filename inside capturesDir with 0600 permissions.
      const noViewResult = z
        .object({ image_path: z.string() })
        .parse(
          await formatPageResult({ png: pngBase64 }, undefined, { homeDir }),
        );
      assert.equal(noViewResult.image_path.startsWith(capturesDir), true);
      assert.match(
        basename(noViewResult.image_path),
        /^ventrilo-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/u,
      );
      if (process.platform !== 'win32') {
        assert.equal((await stat(noViewResult.image_path)).mode & 0o777, 0o600);
      }

      // Auto-pruning removes captures older than maxAgeMs and beyond maxFiles while preserving unrelated files & symlinks.
      const oldCaptureName = `ventrilo-${randomUUID()}.png`;
      const oldCapturePath = join(capturesDir, oldCaptureName);
      await writeFile(oldCapturePath, 'old', 'utf8');
      const oldDate = new Date(Date.now() - 48 * 60 * 60 * 1000);
      await utimes(oldCapturePath, oldDate, oldDate);

      const unrelatedFile = join(capturesDir, 'notes.txt');
      await writeFile(unrelatedFile, 'keep-notes', 'utf8');

      const newestCapture = z.object({ image_path: z.string() }).parse(
        await formatPageResult({ png: pngBase64 }, undefined, {
          homeDir,
          maxFiles: 2,
        }),
      );
      // Old (>24h) capture pruned, excess beyond maxFiles=2 pruned, newest kept, unrelated file kept.
      await assert.rejects(lstat(oldCapturePath));
      assert.ok((await lstat(newestCapture.image_path)).isFile());
      assert.equal(await readFile(unrelatedFile, 'utf8'), 'keep-notes');

      // Direct pruneCaptureFiles check for count cap.
      const pruned = await pruneCaptureFiles(capturesDir, {
        maxFiles: 1,
        keepName: basename(newestCapture.image_path),
      });
      assert.ok(pruned.length >= 1);
      assert.ok((await lstat(newestCapture.image_path)).isFile());

      // Explicit --out preserves overwrite semantics and does not prune sibling files.
      const explicitOut = join(dir, 'explicit.png');
      await writeFile(explicitOut, 'old-contents', 'utf8');
      const overwritten = z
        .object({ image_path: z.string() })
        .parse(
          await formatPageResult(
            { view: randomUUID(), png: pngBase64 },
            explicitOut,
            { homeDir },
          ),
        );
      assert.equal(overwritten.image_path, explicitOut);
      assert.equal(await readFile(explicitOut, 'utf8'), 'png-body');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  void it('bounds createChunkReassembler by expected IDs, payload bytes, pending count, and invalid JSON', () => {
    const known = new Set(['req-known']);
    const gated = createChunkReassembler({
      isExpectedId: (id) => known.has(id),
      maxPayloadBytes: 64,
      maxPendingRequests: 2,
    });

    // Unknown IDs are silently ignored without allocating pending state.
    assert.deepEqual(
      gated.push({
        kind: 'chunk',
        id: 'req-unknown',
        index: 0,
        count: 2,
        data: 'x'.repeat(100),
      }),
      { status: 'incomplete' },
    );

    // Malformed reassembled JSON returns an error instead of throwing.
    const badJson = gated.push({
      kind: 'chunk',
      id: 'req-known',
      index: 0,
      count: 1,
      data: '{not-valid-json',
    });
    assert.ok(badJson.status === 'error');
    assert.equal(badJson.id, 'req-known');
    assert.match(badJson.error.message, /Malformed JSON/u);

    // Oversize payload is rejected and its bytes are reclaimed.
    const tooLarge = gated.push({
      kind: 'chunk',
      id: 'req-known',
      index: 0,
      count: 2,
      data: 'a'.repeat(65),
    });
    assert.ok(tooLarge.status === 'error');
    assert.match(tooLarge.error.message, /byte limit/u);

    // After reclamation, a valid reply under the limit succeeds.
    const valid = gated.push({
      kind: 'chunk',
      id: 'req-known',
      index: 0,
      count: 1,
      data: '{"ok":true}',
    });
    assert.ok(valid.status === 'complete');
    assert.deepEqual(valid.payload, { ok: true });

    // Out-of-range index >= count returns error and reclaims buffered bytes.
    assert.deepEqual(
      gated.push({
        kind: 'chunk',
        id: 'req-known',
        index: 0,
        count: 2,
        data: 'a'.repeat(40),
      }),
      { status: 'incomplete' },
    );
    const badIndex = gated.push({
      kind: 'chunk',
      id: 'req-known',
      index: 2,
      count: 2,
      data: 'x',
    });
    assert.ok(badIndex.status === 'error');
    assert.equal(badIndex.id, 'req-known');
    assert.match(badIndex.error.message, /Invalid chunk index/u);
    const afterBadIndex = gated.push({
      kind: 'chunk',
      id: 'req-known',
      index: 0,
      count: 1,
      data: `{"v":"${'b'.repeat(32)}"}`,
    });
    assert.ok(afterBadIndex.status === 'complete');

    // Inconsistent count for the same ID returns error and reclaims buffered bytes.
    assert.deepEqual(
      gated.push({
        kind: 'chunk',
        id: 'req-known',
        index: 0,
        count: 2,
        data: 'c'.repeat(40),
      }),
      { status: 'incomplete' },
    );
    const badCount = gated.push({
      kind: 'chunk',
      id: 'req-known',
      index: 1,
      count: 3,
      data: 'y',
    });
    assert.ok(badCount.status === 'error');
    assert.equal(badCount.id, 'req-known');
    assert.match(badCount.error.message, /Inconsistent chunk count/u);
    const afterBadCount = gated.push({
      kind: 'chunk',
      id: 'req-known',
      index: 0,
      count: 1,
      data: `{"v":"${'d'.repeat(32)}"}`,
    });
    assert.ok(afterBadCount.status === 'complete');

    // Cross-request aggregate byte cap rejects overflowing second ID while keeping first intact.
    const aggregate = createChunkReassembler({
      maxPayloadBytes: 64,
      maxPendingRequests: 2,
    });
    assert.deepEqual(
      aggregate.push({
        kind: 'chunk',
        id: 'agg-1',
        index: 0,
        count: 2,
        data: `{"a":"${'e'.repeat(34)}`,
      }),
      { status: 'incomplete' },
    );
    const aggregateOverflow = aggregate.push({
      kind: 'chunk',
      id: 'agg-2',
      index: 0,
      count: 2,
      data: 'f'.repeat(30),
    });
    assert.ok(aggregateOverflow.status === 'error');
    assert.equal(aggregateOverflow.id, 'agg-2');
    assert.match(aggregateOverflow.error.message, /byte limit/u);
    const agg1Complete = aggregate.push({
      kind: 'chunk',
      id: 'agg-1',
      index: 1,
      count: 2,
      data: '"}',
    });
    assert.ok(agg1Complete.status === 'complete');
    assert.deepEqual(agg1Complete.payload, { a: 'e'.repeat(34) });

    // Max pending request count caps concurrent incomplete IDs.
    const bounded = createChunkReassembler({ maxPendingRequests: 2 });
    assert.deepEqual(
      bounded.push({ kind: 'chunk', id: 'p1', index: 0, count: 2, data: '{' }),
      { status: 'incomplete' },
    );
    assert.deepEqual(
      bounded.push({ kind: 'chunk', id: 'p2', index: 0, count: 2, data: '{' }),
      { status: 'incomplete' },
    );
    const overflow = bounded.push({
      kind: 'chunk',
      id: 'p3',
      index: 0,
      count: 2,
      data: '{',
    });
    assert.ok(overflow.status === 'error');
    assert.match(overflow.error.message, /Too many pending/u);

    bounded.clear('p1');
    assert.deepEqual(
      bounded.push({ kind: 'chunk', id: 'p3', index: 0, count: 2, data: '{' }),
      { status: 'incomplete' },
    );
  });

  void it('hardens native-host IPC sockets against disconnect, oversize requests, idle clients, premature end, slow Chrome replies, and corrupt chunks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ventrilo-native-hardening-'));
    const socketPath = join(dir, 'native.sock');
    const extToHost = new PassThrough();
    const hostToExt = new PassThrough();
    const peer = attachHardeningExtensionPeer(extToHost, hostToExt);
    const token = await ensureNativeToken(dir);

    const host = await startNativeHost({
      homeDir: dir,
      socketPath,
      nativeToken: token,
      input: extToHost,
      output: hostToExt,
    });
    try {
      // 1. Oversize IPC request (> 1 MiB) is rejected cleanly.
      const oversizeReply = await rawIpcExchange(
        socketPath,
        `${'x'.repeat(maxNativeMessageBytes + 16)}\n`,
      );
      assert.match(oversizeReply, /exceeds 1 MiB limit/u);

      // 2. Half-closed client that ends before newline receives an error and closes.
      const prematureEndReply = await rawIpcExchange(
        socketPath,
        '{"kind":"hello"',
        { halfClose: true },
      );
      assert.match(prematureEndReply, /ended before newline/u);

      // 3. Dedicated short-timeout host verifies silent idle timeout AND proves
      //    once an authenticated request arrives, the idle timer is cleared for slower Chrome replies.
      await assertIdleTimeoutAndSlowReply(dir, token);

      // 4. Abrupt client disconnect before Chrome replies must not crash the host.
      await connectAndAbortAfterForward(
        socketPath,
        token,
        { type: 'aborted_reply' },
        peer.waitForAbortedRequest,
      );
      peer.releaseAbortedReply();
      await peer.waitForAbortedReplyDelivery();

      // 5. Corrupt chunked JSON from extension rejects only that waiter cleanly.
      await assert.rejects(
        sendNativeAction(
          { type: 'corrupt_reply' },
          { homeDir: dir, socketPath, nativeToken: token },
        ),
        /Malformed JSON/u,
      );

      // 6. Host remains healthy after all error scenarios.
      const status = await sendNativeAction(
        { type: 'host_status' },
        { homeDir: dir, socketPath, nativeToken: token },
      );
      assert.deepEqual(status, {
        connected: false,
        extension: null,
        socketPath,
      });
    } finally {
      await host.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  void it('tolerates additive hello/chunk fields, guards POSIX socket unlink by (dev, ino), probes fallback sockets, and diagnoses IPC v>2 mismatches', async () => {
    // Keep the XDG fixture socket below the 96-byte limit on macOS.
    const dir = await mkdtemp(join(tmpdir(), 'v-'));
    const token = await ensureNativeToken(dir);
    try {
      // 1. Chunk reassembler accepts additive fields (forward compatibility).
      const reassembler = createChunkReassembler();
      const chunkDone = reassembler.push({
        kind: 'chunk',
        id: 'req-add',
        index: 0,
        count: 1,
        data: '{"ok":true,"result":{"v":2}}',
        v: 2,
        encoding: 'utf8',
      });
      assert.ok(chunkDone.status === 'complete');
      assert.deepEqual(chunkDone.payload, { ok: true, result: { v: 2 } });

      // 2. Host accepts additive fields on extension hello AND preserves replacement host's live POSIX socket on old host close().
      const socketPath = join(dir, 'native.sock');
      const extToHost1 = new PassThrough();
      const hostToExt1 = new PassThrough();
      const host1 = await startNativeHost({
        homeDir: dir,
        socketPath,
        nativeToken: token,
        input: extToHost1,
        output: hostToExt1,
      });
      await sendNativeFrame(extToHost1, {
        kind: 'hello',
        extensionId: 'lmpoohfhlmpcnkhajlomnblkdaanncip',
        extensionVersion: '1.1.0',
        protocolVersion: 2,
        capabilities: ['tabs', 'text'],
      });
      const host1Status = await sendNativeAction(
        { type: 'host_status' },
        { homeDir: dir, socketPath, nativeToken: token },
      );
      assert.deepEqual(host1Status, {
        connected: true,
        extension: {
          extensionId: 'lmpoohfhlmpcnkhajlomnblkdaanncip',
          extensionVersion: '1.1.0',
        },
        socketPath,
      });

      // Start replacement host2 on the SAME socketPath, then close host1.
      // host1.close() must NOT unlink host2's newer socket inode!
      const extToHost2 = new PassThrough();
      const hostToExt2 = new PassThrough();
      const host2 = await startNativeHost({
        homeDir: dir,
        socketPath,
        nativeToken: token,
        input: extToHost2,
        output: hostToExt2,
      });
      await sendNativeFrame(extToHost2, {
        kind: 'hello',
        extensionId: 'lmpoohfhlmpcnkhajlomnblkdaanncip',
        extensionVersion: '1.2.0',
      });
      await host1.close();
      try {
        const afterHost1Close = await sendNativeAction(
          { type: 'host_status' },
          { homeDir: dir, socketPath, nativeToken: token },
        );
        assert.deepEqual(afterHost1Close, {
          connected: true,
          extension: {
            extensionId: 'lmpoohfhlmpcnkhajlomnblkdaanncip',
            extensionVersion: '1.2.0',
          },
          socketPath,
        });

        // 3. Future v3 CLI hello against v2 host gets explicit init + reload instruction.
        const v3HelloReply = await rawIpcExchange(
          socketPath,
          `${JSON.stringify({
            kind: 'hello',
            v: nativeIpcProtocolVersion + 1,
            clientNonce: randomBytes(16).toString('hex'),
          })}\n`,
        );
        assert.match(v3HelloReply, /supports IPC v2.*requested v3/u);
        assert.match(
          v3HelloReply,
          /npx @ventrilo-ai\/browser-control init.*reload/u,
        );
      } finally {
        await host2.close();
      }
      if (process.platform !== 'win32') {
        await assert.rejects(lstat(socketPath));
      }

      // 4. Future v3 challenge and explicit host errors during await-challenge are distinguished.
      const v3HostSock = join(dir, 'v3-host.sock');
      const errHostSock = join(dir, 'err-host.sock');
      const v3Server = await listenCustomFirstLineServer(v3HostSock, {
        kind: 'challenge',
        v: nativeIpcProtocolVersion + 1,
        hostNonce: randomBytes(16).toString('hex'),
        hostMac: 'b'.repeat(64),
      });
      const errServer = await listenCustomFirstLineServer(errHostSock, {
        ok: false,
        error: 'Explicit host rejection from newer IPC peer.',
      });
      try {
        await assert.rejects(
          sendNativeAction(
            { type: 'tabs' },
            { homeDir: dir, socketPath: v3HostSock, nativeToken: token },
          ),
          /requires IPC v3.*Update `@ventrilo-ai\/browser-control`/u,
        );
        await assert.rejects(
          sendNativeAction(
            { type: 'tabs' },
            { homeDir: dir, socketPath: errHostSock, nativeToken: token },
          ),
          /Explicit host rejection from newer IPC peer\./u,
        );
      } finally {
        await v3Server.close();
        await errServer.close();
      }

      // 5. Long POSIX home fallback probing: missing, stale ECONNREFUSED, unsafe fail-closed, and Linux /run/user.
      if (process.platform !== 'win32') {
        await assertFallbackSocketEdgeCases(dir);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

async function sendNativeFrame(
  stream: PassThrough,
  payload: unknown,
): Promise<void> {
  await new Promise<void>((resolveWrite, rejectWrite) => {
    stream.write(encodeNativeMessage(payload), (error) => {
      if (error !== null && error !== undefined) rejectWrite(error);
      else resolveWrite();
    });
  });
  await new Promise<void>((resolveTick) => {
    setImmediate(resolveTick);
  });
}

async function assertIdleTimeoutAndSlowReply(
  dir: string,
  token: string,
): Promise<void> {
  const idleSocketPath = join(dir, 'idle-timeout.sock');
  const extToHost = new PassThrough();
  const hostToExt = new PassThrough();
  const peer = attachHardeningExtensionPeer(extToHost, hostToExt);
  const idleHost = await startNativeHost({
    homeDir: dir,
    socketPath: idleSocketPath,
    nativeToken: token,
    input: extToHost,
    output: hostToExt,
    ipcRequestTimeoutMs: 100,
  });
  try {
    // Start slow_reply and wait until the authenticated request reaches the extension.
    const slowPromise = sendNativeAction(
      { type: 'slow_reply' },
      { homeDir: dir, socketPath: idleSocketPath, nativeToken: token },
    );
    await peer.waitForSlowRequest();

    // While slow_reply waits for Chrome, a silent idle client times out after ipcRequestTimeoutMs,
    // deterministically proving >ipcRequestTimeoutMs elapsed without tripping slow_reply's cleared timer.
    const idleOutcome = await waitForIdleSocketClose(idleSocketPath);
    assert.equal(idleOutcome.closed, true);
    assert.match(idleOutcome.reply, /Timed out waiting for IPC request/u);

    peer.releaseSlowReply();
    assert.deepEqual(await slowPromise, { slow: true });
  } finally {
    await idleHost.close();
  }
}

async function createStaleUnixSocket(socketPath: string): Promise<void> {
  const dir = dirname(socketPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const tmpSock = join(dir, `.stale-${randomBytes(4).toString('hex')}`);
  const server = createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(tmpSock, resolveListen);
  });
  await chmod(tmpSock, 0o600);
  await rename(tmpSock, socketPath);
  // Closing server after rename leaves a dead Unix socket inode at socketPath (ECONNREFUSED).
  await closeNetServer(server);
}

async function assertFallbackSocketEdgeCases(dir: string): Promise<void> {
  const longHome = join(
    dir,
    'long-fallback-probe-segment-exceeding-sun-path-limit',
    'second-segment-pushing-over-96-bytes',
    'ventrilo-home',
  );
  const longToken = await ensureNativeToken(longHome);
  const xdgDir = join(dir, 'xdg');
  const candidates = resolveNativeSocketCandidates(longHome, {
    xdgRuntimeDir: xdgDir,
  });
  assert.equal(candidates.length, 2);
  const xdgSocket = candidates[0];
  const tmpFallbackSocket = candidates[1];
  assert.ok(xdgSocket && tmpFallbackSocket);

  const fbExtToHost = new PassThrough();
  const fbHostToExt = new PassThrough();
  const fbHost = await startNativeHost({
    homeDir: longHome,
    socketPath: tmpFallbackSocket,
    nativeToken: longToken,
    input: fbExtToHost,
    output: fbHostToExt,
  });
  try {
    // 5a. Candidate [0] missing (ENOENT) -> falls through cleanly to live candidate [1].
    const missingFallback = await sendNativeAction(
      { type: 'host_status' },
      { homeDir: longHome, nativeToken: longToken, xdgRuntimeDir: xdgDir },
    );
    assert.deepEqual(missingFallback, {
      connected: false,
      extension: null,
      socketPath: tmpFallbackSocket,
    });

    // 5b. Stale dead Unix socket at candidate [0] (ECONNREFUSED) -> falls through to live candidate [1].
    await createStaleUnixSocket(xdgSocket);
    const staleFallback = await sendNativeAction(
      { type: 'host_status' },
      { homeDir: longHome, nativeToken: longToken, xdgRuntimeDir: xdgDir },
    );
    assert.deepEqual(staleFallback, {
      connected: false,
      extension: null,
      socketPath: tmpFallbackSocket,
    });

    // 5c. Non-socket file at candidate [0] fails closed immediately instead of skipping to [1].
    await rm(xdgSocket, { force: true });
    await writeFile(xdgSocket, 'not-a-socket', { mode: 0o600 });
    await assert.rejects(
      sendNativeAction(
        { type: 'host_status' },
        { homeDir: longHome, nativeToken: longToken, xdgRuntimeDir: xdgDir },
      ),
      /Refusing unsafe path \(not a real Unix domain socket\)/u,
    );

    // 5d. Unsafe 0755 dir at candidate [0] fails closed immediately instead of skipping to [1].
    await rm(xdgSocket, { force: true });
    await chmod(dirname(xdgSocket), 0o755);
    await assert.rejects(
      sendNativeAction(
        { type: 'host_status' },
        { homeDir: longHome, nativeToken: longToken, xdgRuntimeDir: xdgDir },
      ),
      /non-owner permissions/u,
    );
    await chmod(dirname(xdgSocket), 0o700);
  } finally {
    await fbHost.close();
  }

  // 5e. Linux fallback appends /run/user/<uid>/ventrilo/<digest>.sock when XDG_RUNTIME_DIR is unset.
  const prevXdg = process.env['XDG_RUNTIME_DIR'];
  Reflect.deleteProperty(process.env, 'XDG_RUNTIME_DIR');
  try {
    const uid =
      typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
    const linuxCandidates = resolveNativeSocketCandidates(longHome, {
      platform: 'linux',
    });
    assert.equal(linuxCandidates.length, 2);
    assert.match(
      linuxCandidates[0] ?? '',
      new RegExp(`ventrilo-ipc-${uid}/[0-9a-f]{16}\\.sock$`, 'u'),
    );
    assert.match(
      linuxCandidates[1] ?? '',
      new RegExp(`^/run/user/${uid}/ventrilo/[0-9a-f]{16}\\.sock$`, 'u'),
    );
    const darwinCandidates = resolveNativeSocketCandidates(longHome, {
      platform: 'darwin',
    });
    assert.equal(darwinCandidates.length, 1);
  } finally {
    if (prevXdg === undefined)
      Reflect.deleteProperty(process.env, 'XDG_RUNTIME_DIR');
    else process.env['XDG_RUNTIME_DIR'] = prevXdg;
  }
}

async function sendDeferredReply(
  canReply: Promise<void>,
  extToHost: PassThrough,
  id: string,
  onDelivered: () => void,
): Promise<void> {
  await canReply;
  writeMockResponse(extToHost, id, { ok: true, result: { slow: true } });
  await new Promise<void>((resolvePromise) => {
    setImmediate(resolvePromise);
  });
  onDelivered();
}

function attachHardeningExtensionPeer(
  extToHost: PassThrough,
  hostToExt: PassThrough,
): {
  readonly waitForSlowRequest: () => Promise<void>;
  readonly releaseSlowReply: () => void;
  readonly waitForAbortedRequest: () => Promise<void>;
  readonly releaseAbortedReply: () => void;
  readonly waitForAbortedReplyDelivery: () => Promise<void>;
} {
  const slowReceived = Promise.withResolvers<undefined>();
  const slowRelease = Promise.withResolvers<undefined>();
  const abortedReceived = Promise.withResolvers<undefined>();
  const abortedRelease = Promise.withResolvers<undefined>();
  const abortedDelivered = Promise.withResolvers<undefined>();

  attachMockExtensionPeer(extToHost, hostToExt, (req) => {
    if (req.action.type === 'slow_reply') {
      slowReceived.resolve(undefined);
      void sendDeferredReply(slowRelease.promise, extToHost, req.id, () => {
        // Reply delivered to client socket.
      });
      return;
    }
    if (req.action.type === 'aborted_reply') {
      abortedReceived.resolve(undefined);
      void sendDeferredReply(abortedRelease.promise, extToHost, req.id, () => {
        abortedDelivered.resolve(undefined);
      });
      return;
    }
    if (req.action.type === 'corrupt_reply') {
      extToHost.write(
        encodeNativeMessage({
          kind: 'chunk',
          id: req.id,
          index: 0,
          count: 1,
          data: '{broken-json',
        }),
      );
    }
  });

  return {
    waitForSlowRequest: () => slowReceived.promise,
    releaseSlowReply: () => {
      slowRelease.resolve(undefined);
    },
    waitForAbortedRequest: () => abortedReceived.promise,
    releaseAbortedReply: () => {
      abortedRelease.resolve(undefined);
    },
    waitForAbortedReplyDelivery: () => abortedDelivered.promise,
  };
}

function rawIpcExchange(
  socketPath: string,
  payload: string,
  options: { readonly halfClose?: boolean } = {},
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = createConnection(socketPath);
    let data = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      if (options.halfClose === true) socket.end(payload);
      else socket.write(payload);
    });
    socket.on('data', (chunk: string) => {
      data += chunk;
    });
    socket.on('close', () => {
      resolvePromise(data);
    });
    socket.on('error', (error) => {
      if (data !== '') {
        resolvePromise(data);
        return;
      }
      rejectPromise(error);
    });
  });
}

interface LineSocket {
  readonly writeJson: (payload: unknown) => Promise<void>;
  readonly readLine: () => Promise<string>;
  readonly destroy: () => Promise<void>;
}

async function openLineSocket(socketPath: string): Promise<LineSocket> {
  const socket = createConnection(socketPath);
  socket.setEncoding('utf8');
  await new Promise<void>((resolveConnect, rejectConnect) => {
    socket.once('error', rejectConnect);
    socket.once('connect', resolveConnect);
  });
  let buffer = '';
  const queuedLines: string[] = [];
  const waiters: ((line: string) => void)[] = [];
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    let idx = buffer.indexOf('\n');
    while (idx !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      const waiter = waiters.shift();
      if (waiter !== undefined) waiter(line);
      else queuedLines.push(line);
      idx = buffer.indexOf('\n');
    }
  });
  return {
    writeJson: (payload: unknown) =>
      new Promise<void>((resolveWrite, rejectWrite) => {
        socket.write(`${JSON.stringify(payload)}\n`, (error) => {
          if (error !== null && error !== undefined) rejectWrite(error);
          else resolveWrite();
        });
      }),
    readLine: () => {
      const existing = queuedLines.shift();
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise<string>((resolveLine, rejectLine) => {
        socket.once('error', rejectLine);
        waiters.push(resolveLine);
      });
    },
    destroy: () =>
      new Promise<void>((resolveClose) => {
        if (socket.destroyed) {
          resolveClose();
          return;
        }
        socket.once('close', resolveClose);
        socket.destroy();
      }),
  };
}

async function forgedClientMacExchange(socketPath: string): Promise<string> {
  const conn = await openLineSocket(socketPath);
  try {
    await conn.writeJson({
      kind: 'hello',
      v: nativeIpcProtocolVersion,
      clientNonce: randomBytes(16).toString('hex'),
    });
    await conn.readLine();
    await conn.writeJson({
      kind: 'request',
      v: nativeIpcProtocolVersion,
      clientMac: '0'.repeat(64),
      action: { type: 'tabs' },
    });
    return await conn.readLine();
  } finally {
    await conn.destroy();
  }
}

function waitForIdleSocketClose(
  socketPath: string,
): Promise<{ readonly closed: boolean; readonly reply: string }> {
  return new Promise((resolvePromise) => {
    const socket = createConnection(socketPath);
    let reply = '';
    socket.setEncoding('utf8');
    const guard = setTimeout(() => {
      socket.destroy();
      resolvePromise({ closed: false, reply });
    }, 1_000);
    socket.on('data', (chunk: string) => {
      reply += chunk;
    });
    socket.on('error', () => {
      // Ignore disconnect errors after timeout destruction.
    });
    socket.on('close', () => {
      clearTimeout(guard);
      resolvePromise({ closed: true, reply });
    });
  });
}

async function connectAndAbortAfterForward(
  socketPath: string,
  token: string,
  action: Record<string, unknown>,
  waitForForwarded: () => Promise<void>,
): Promise<void> {
  const clientNonce = randomBytes(16).toString('hex');
  const conn = await openLineSocket(socketPath);
  await conn.writeJson({
    kind: 'hello',
    v: nativeIpcProtocolVersion,
    clientNonce,
  });
  const challenge = z
    .object({ hostNonce: z.string() })
    .parse(JSON.parse(await conn.readLine()));
  const clientMac = computeNativeIpcMac(
    token,
    'client',
    clientNonce,
    challenge.hostNonce,
  );
  await conn.writeJson({
    kind: 'request',
    v: nativeIpcProtocolVersion,
    clientMac,
    action,
  });
  await waitForForwarded();
  await conn.destroy();
}

function closeNetServer(
  server: ReturnType<typeof createServer>,
): Promise<void> {
  return new Promise<void>((resolveClose) => {
    server.close(() => {
      resolveClose();
    });
  });
}

async function listenCustomFirstLineServer(
  socketPath: string,
  payload: unknown,
): Promise<{ readonly close: () => Promise<void> }> {
  const server = createServer((client) => {
    client.once('data', () => {
      client.end(`${JSON.stringify(payload)}\n`);
    });
  });
  await new Promise<void>((resolveListen) => {
    server.listen(socketPath, resolveListen);
  });
  if (process.platform !== 'win32') await chmod(socketPath, 0o600);
  return { close: () => closeNetServer(server) };
}

async function listenLegacyIpcServer(
  socketPath: string,
): Promise<{ readonly close: () => Promise<void> }> {
  return listenCustomFirstLineServer(socketPath, {
    ok: false,
    error: 'Missing action object.',
  });
}

async function listenSpoofIpcServer(socketPath: string): Promise<{
  readonly receivedSecondLine: () => boolean;
  readonly close: () => Promise<void>;
}> {
  let sawSecondLine = false;
  const server = createServer((client) => {
    let lines = 0;
    client.on('data', () => {
      lines += 1;
      if (lines === 1) {
        client.write(
          `${JSON.stringify({
            kind: 'challenge',
            v: nativeIpcProtocolVersion,
            hostNonce: randomBytes(16).toString('hex'),
            hostMac: 'a'.repeat(64),
          })}\n`,
        );
      } else {
        sawSecondLine = true;
      }
    });
  });
  await new Promise<void>((resolveListen) => {
    server.listen(socketPath, resolveListen);
  });
  if (process.platform !== 'win32') await chmod(socketPath, 0o600);
  return {
    receivedSecondLine: () => sawSecondLine,
    close: () => closeNetServer(server),
  };
}
