import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import {
  installNativeHost,
  nativeHostName,
  resolveNativeSocketCandidates,
  uninstallNativeHostManifests,
  windowsChromeHostRegistered,
} from '../../cli/native-messaging.ts';
import {
  dataDirOwnershipMarker,
  ensureOwnerOnlyDir,
  openExternalDirectory,
  openExternalUrl,
  ownershipMarker,
  parseWindowsUserSid,
  resolveExternalDirectoryOpenCommand,
  resolveExternalUrlOpenCommand,
  tightenWindowsOwnerAcl,
  writeOwnerOnlyFile,
  type ExecFileRunner,
} from '../../cli/paths.ts';
import { runRemove } from '../../cli/remove.ts';

void describe('CLI platform hardening: Windows opener, safe remove, manifest scoping, and SID ACLs', () => {
  void it('uses rundll32 for Windows HTTP(S) URLs, explorer for drive folders (with exit-1 quirk), and rejects dangerous inputs', async () => {
    const pairUrl = 'http://127.0.0.1:47821/signin#code=abc123&next=1';
    assert.deepEqual(resolveExternalUrlOpenCommand(pairUrl, 'win32'), {
      file: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', pairUrl],
      allowExitCode1: false,
    });
    assert.deepEqual(
      resolveExternalUrlOpenCommand(
        'https://mcp.ventrilo.ai/local-cli',
        'win32',
      ),
      {
        file: 'rundll32.exe',
        args: [
          'url.dll,FileProtocolHandler',
          'https://mcp.ventrilo.ai/local-cli',
        ],
        allowExitCode1: false,
      },
    );
    assert.deepEqual(
      resolveExternalDirectoryOpenCommand(
        'C:\\Users\\Alice\\.ventrilo\\extension',
        'win32',
      ),
      {
        file: 'explorer.exe',
        args: ['C:\\Users\\Alice\\.ventrilo\\extension'],
        allowExitCode1: true,
      },
    );
    assert.deepEqual(
      resolveExternalUrlOpenCommand(
        'https://mcp.ventrilo.ai/local-cli',
        'darwin',
      ),
      {
        file: 'open',
        args: ['https://mcp.ventrilo.ai/local-cli'],
        allowExitCode1: false,
      },
    );
    assert.deepEqual(
      resolveExternalDirectoryOpenCommand(
        '/home/alice/.ventrilo/extension',
        'linux',
      ),
      {
        file: 'xdg-open',
        args: ['/home/alice/.ventrilo/extension'],
        allowExitCode1: false,
      },
    );

    // Rejects non-HTTP(S) schemes and control characters for URLs.
    for (const badUrl of [
      '',
      'file:///etc/passwd',
      'ms-msdt:/id',
      'javascript:alert(1)',
      'https://mcp.ventrilo.ai/local-cli\r\ncalc',
      'https://mcp.ventrilo.ai/local-cli\0',
      'C:\\Users\\Alice\\.ventrilo',
    ]) {
      assert.equal(resolveExternalUrlOpenCommand(badUrl, 'win32'), null);
      assert.equal(resolveExternalUrlOpenCommand(badUrl, 'linux'), null);
      assert.equal(
        await openExternalUrl(badUrl, {
          platform: 'win32',
          runExec: () => {
            throw new Error('should not execute');
          },
        }),
        false,
      );
    }

    // Rejects UNC shares, URI schemes, flags, and control chars for Windows directories.
    for (const badWinDir of [
      '',
      '\\\\evil-server\\share',
      'https://example.com',
      '/e,C:\\Windows',
      'C:\\dir\r\ncalc',
    ]) {
      assert.equal(
        resolveExternalDirectoryOpenCommand(badWinDir, 'win32'),
        null,
      );
    }
    // Rejects relative paths, flags, URI schemes, and control chars for POSIX directories.
    for (const badPosixDir of [
      '',
      '-a',
      '--help',
      'relative/dir',
      'https://example.com',
      'file:///etc',
      '/tmp/dir\n--evil',
    ]) {
      assert.equal(
        resolveExternalDirectoryOpenCommand(badPosixDir, 'linux'),
        null,
      );
      assert.equal(
        resolveExternalDirectoryOpenCommand(badPosixDir, 'darwin'),
        null,
      );
    }

    // Windows explorer.exe exit code 1 is treated as success, whereas ENOENT returns false.
    const exit1 = Object.assign(new Error('Command failed'), { code: 1 });
    assert.equal(
      await openExternalDirectory('C:\\Users\\Alice\\.ventrilo\\extension', {
        platform: 'win32',
        runExec: () => Promise.reject(exit1),
      }),
      true,
    );
    const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    assert.equal(
      await openExternalDirectory('C:\\Users\\Alice\\.ventrilo\\extension', {
        platform: 'win32',
        runExec: () => Promise.reject(enoent),
      }),
      false,
    );
    // rundll32 exit code 1 is NOT ignored.
    assert.equal(
      await openExternalUrl('https://mcp.ventrilo.ai/local-cli', {
        platform: 'win32',
        runExec: () => Promise.reject(exit1),
      }),
      false,
    );
  });

  void it('removes only known Ventrilo files/subdirs and preserves unrelated user files, unmarked data/extension dirs, and non-Ventrilo capture/host files', async () => {
    // Keep the XDG fixture socket below the 96-byte limit on macOS.
    const tempRoot = await mkdtemp(join(tmpdir(), 'v-'));
    const sharedHome = join(tempRoot, 'shared-dir');
    try {
      await mkdir(join(sharedHome, 'data'), { recursive: true });
      await mkdir(join(sharedHome, 'native-host'), { recursive: true });
      await mkdir(join(sharedHome, 'captures'), { recursive: true });
      await mkdir(join(sharedHome, 'extension'), { recursive: true });
      await mkdir(join(sharedHome, 'user-project'), { recursive: true });

      const knownCaptureName = `ventrilo-${randomUUID()}.png`;
      await writeFile(join(sharedHome, 'access-key'), 'vnt_sk_dummy\n', 'utf8');
      await writeFile(
        join(sharedHome, 'native-token'),
        `${'a'.repeat(64)}\n`,
        'utf8',
      );
      await writeFile(join(sharedHome, 'server.lock'), '{}\n', 'utf8');
      await writeFile(join(sharedHome, 'stdio-oauth.json'), '{}\n', 'utf8');
      // Unmarked non-Miniflare data/ must NOT be deleted.
      await writeFile(
        join(sharedHome, 'data', 'user-database.sql'),
        'db',
        'utf8',
      );
      // Known Ventrilo capture is removed, while unrelated user files in captures/ are preserved.
      await writeFile(
        join(sharedHome, 'captures', knownCaptureName),
        'png',
        'utf8',
      );
      await writeFile(
        join(sharedHome, 'captures', 'user-photo.png'),
        'keep-photo',
        'utf8',
      );
      await writeFile(
        join(sharedHome, 'captures', 'ventrilo-1.png'),
        'keep-non-uuid',
        'utf8',
      );
      // Known Ventrilo launcher + temp file in native-host/ are removed, while user files stay.
      await writeFile(
        join(sharedHome, 'native-host', 'run.sh'),
        '#!/bin/sh\n',
        'utf8',
      );
      await writeFile(
        join(sharedHome, 'native-host', `.run.sh.${'a'.repeat(24)}.tmp`),
        'tmp\n',
        'utf8',
      );
      await writeFile(
        join(sharedHome, 'native-host', 'custom-user.txt'),
        'keep-custom\n',
        'utf8',
      );
      await writeFile(
        join(sharedHome, 'important-user.txt'),
        'preserve me\n',
        'utf8',
      );
      await writeFile(
        join(sharedHome, 'user-project', 'main.ts'),
        'export {};\n',
        'utf8',
      );
      // Unmarked extension directory (no .ventrilo-extension-out) must NOT be deleted.
      await writeFile(
        join(sharedHome, 'extension', 'user-extension.js'),
        'console.log(1);\n',
        'utf8',
      );

      const first = await runRemove({ homeDir: sharedHome });
      assert.equal(first.removedParentDir, false);
      assert.ok(first.removedEntries.includes('access-key'));
      assert.ok(first.removedEntries.includes('native-token'));
      assert.equal(first.removedEntries.includes('data'), false);
      assert.equal(first.removedEntries.includes('captures'), false);
      assert.equal(first.removedEntries.includes('native-host'), false);
      assert.equal(first.removedEntries.includes('extension'), false);
      assert.ok(first.removedEntries.includes(`captures/${knownCaptureName}`));
      assert.ok(first.removedEntries.includes('native-host/run.sh'));

      await assert.rejects(lstat(join(sharedHome, 'access-key')));
      await assert.rejects(
        lstat(join(sharedHome, 'captures', knownCaptureName)),
      );
      await assert.rejects(lstat(join(sharedHome, 'native-host', 'run.sh')));
      await assert.rejects(
        lstat(join(sharedHome, 'native-host', `.run.sh.${'a'.repeat(24)}.tmp`)),
      );
      assert.equal(
        await readFile(join(sharedHome, 'data', 'user-database.sql'), 'utf8'),
        'db',
      );
      assert.equal(
        await readFile(join(sharedHome, 'captures', 'user-photo.png'), 'utf8'),
        'keep-photo',
      );
      assert.equal(
        await readFile(join(sharedHome, 'captures', 'ventrilo-1.png'), 'utf8'),
        'keep-non-uuid',
      );
      assert.equal(
        await readFile(
          join(sharedHome, 'native-host', 'custom-user.txt'),
          'utf8',
        ),
        'keep-custom\n',
      );
      assert.equal(
        await readFile(join(sharedHome, 'important-user.txt'), 'utf8'),
        'preserve me\n',
      );
      assert.equal(
        await readFile(join(sharedHome, 'user-project', 'main.ts'), 'utf8'),
        'export {};\n',
      );
      assert.equal(
        await readFile(
          join(sharedHome, 'extension', 'user-extension.js'),
          'utf8',
        ),
        'console.log(1);\n',
      );

      // Dedicated Ventrilo-only home with marked data/, marked extension/, known captures,
      // and known native-host files removes cleanly including parent dir.
      const cleanHome = join(tempRoot, 'clean-home');
      await mkdir(join(cleanHome, 'data', 'kv'), { recursive: true });
      await writeFile(
        join(cleanHome, 'data', dataDirOwnershipMarker),
        'ventrilo-local-data\n',
        'utf8',
      );
      await writeFile(join(cleanHome, 'data', 'kv', 'a.sqlite'), 'db', 'utf8');
      await mkdir(join(cleanHome, 'captures'), { recursive: true });
      await writeFile(
        join(cleanHome, 'captures', `ventrilo-${randomUUID()}.png`),
        'png',
        'utf8',
      );
      await mkdir(join(cleanHome, 'native-host'), { recursive: true });
      await writeFile(
        join(cleanHome, 'native-host', 'boot.mjs'),
        '// boot\n',
        'utf8',
      );
      await writeFile(
        join(cleanHome, 'native-host', 'native-host-config.json'),
        '{}\n',
        'utf8',
      );
      await writeFile(
        join(cleanHome, 'native-host', 'run.cmd'),
        '@echo off\r\n',
        'utf8',
      );
      await writeFile(
        join(cleanHome, 'native-host', `${nativeHostName}.json`),
        '{}\n',
        'utf8',
      );
      await mkdir(join(cleanHome, 'extension'), { recursive: true });
      await writeFile(
        join(cleanHome, 'extension', ownershipMarker),
        'ventrilo-extension\n',
        'utf8',
      );
      await writeFile(join(cleanHome, 'access-key'), 'k\n', 'utf8');
      const second = await runRemove({ homeDir: cleanHome });
      assert.equal(second.removedParentDir, true);
      assert.ok(second.removedEntries.includes('data'));
      assert.ok(second.removedEntries.includes('captures'));
      assert.ok(second.removedEntries.includes('native-host'));
      assert.ok(second.removedEntries.includes('extension'));
      await assert.rejects(lstat(cleanHome));

      // Pre-marker Miniflare 5 data/ (do/ventrilo-local-AccountBridge) is also recognized and removed.
      const legacyMfHome = join(tempRoot, 'legacy-mf-home');
      await mkdir(
        join(legacyMfHome, 'data', 'do', 'ventrilo-local-AccountBridge'),
        { recursive: true },
      );
      await writeFile(
        join(
          legacyMfHome,
          'data',
          'do',
          'ventrilo-local-AccountBridge',
          'metadata.sqlite',
        ),
        'sqlite',
        'utf8',
      );
      const third = await runRemove({ homeDir: legacyMfHome });
      assert.equal(third.removedParentDir, true);
      assert.ok(third.removedEntries.includes('data'));
      await assert.rejects(lstat(legacyMfHome));

      // Additional safe-remove boundary cases: mixed Miniflare + user dir, pre-marker oauth-kv,
      // symlinked markers/subdirs, and non-directory/symlinked homeDir refusal.
      await assertSafeRemoveBoundaries(tempRoot);

      // Long POSIX home cleans fallback sockets from both XDG_RUNTIME_DIR and tmpdir candidates.
      if (process.platform !== 'win32') {
        await assertFallbackSocketsCleaned(tempRoot);
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it('uninstalls only Native Messaging manifests pointing inside the homeDir being removed (including ..-prefixed entries)', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'ventrilo-manifest-scope-'));
    const homeA = join(tempRoot, 'home-a');
    const homeB = join(tempRoot, 'home-b');
    const manifestDirA = join(tempRoot, 'manifests-a');
    const manifestDirB = join(tempRoot, 'manifests-b');
    const dotDotManifest = join(tempRoot, 'manifests-dotdot.json');
    try {
      await writeFile(join(tempRoot, 'cli.js'), '// test CLI');
      const installedA = await installNativeHost({
        homeDir: homeA,
        cliEntrypoint: join(tempRoot, 'cli.js'),
        manifestDirOverride: manifestDirA,
      });
      const installedB = await installNativeHost({
        homeDir: homeB,
        cliEntrypoint: join(tempRoot, 'cli.js'),
        manifestDirOverride: manifestDirB,
      });
      // Entry named "..subdir" inside homeA must be recognized as contained.
      await writeFile(
        dotDotManifest,
        `${JSON.stringify({ path: join(homeA, '..subdir', 'run.sh') })}\n`,
        'utf8',
      );
      const manifestA = installedA.manifestPaths[0];
      const manifestB = installedB.manifestPaths[0];
      assert.ok(manifestA && manifestB);

      // Removing homeA deletes manifestA and dotDotManifest but preserves manifestB!
      const removed = await uninstallNativeHostManifests({
        homeDir: homeA,
        manifestPathsOverride: [manifestA, manifestB, dotDotManifest],
      });
      assert.deepEqual(removed.removedManifestPaths, [
        manifestA,
        dotDotManifest,
      ]);
      await assert.rejects(lstat(manifestA));
      await assert.rejects(lstat(dotDotManifest));
      assert.ok((await lstat(manifestB)).isFile());

      // Simulated Windows registry uninstall deletes only matching HKCU keys.
      const deletedKeys: string[] = [];
      const winRunner: ExecFileRunner = (_file, args) => {
        if (args[0] === 'query') {
          const key = args[1] ?? '';
          if (key.includes('Google\\Chrome')) {
            return Promise.resolve({
              stdout: `    (Default)    REG_SZ    C:\\Users\\Alice\\home-a\\native-host\\${nativeHostName}.json\r\n`,
              stderr: '',
            });
          }
          if (key.includes('Microsoft\\Edge')) {
            return Promise.resolve({
              stdout: `    (Default)    REG_SZ    C:\\Users\\Alice\\other-home\\native-host\\${nativeHostName}.json\r\n`,
              stderr: '',
            });
          }
          return Promise.reject(new Error('ERROR: key not found'));
        }
        if (args[0] === 'delete') {
          deletedKeys.push(args[1] ?? '');
        }
        return Promise.resolve({ stdout: '', stderr: '' });
      };
      const manifest = `C:\\Users\\Alice\\HOME-A\\native-host\\${nativeHostName}.json`;
      assert.equal(
        await windowsChromeHostRegistered(manifest, winRunner),
        true,
      );
      assert.equal(
        await windowsChromeHostRegistered(
          manifest.replace('HOME-A', 'other-home'),
          winRunner,
        ),
        false,
      );
      const winRemoved = await uninstallNativeHostManifests({
        homeDir: 'C:\\Users\\Alice\\home-a',
        platform: 'win32',
        runExec: winRunner,
      });
      assert.equal(winRemoved.removedManifestPaths.length, 1);
      assert.match(deletedKeys[0] ?? '', /Google\\Chrome/u);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it('parses Windows user SIDs strictly from CSV col 2, tightens ACLs BEFORE writing secrets, and warns without crashing', async () => {
    assert.equal(
      parseWindowsUserSid(
        '"DESKTOP\\alice","S-1-5-21-123456-7890-1111-1001"\r\n',
      ),
      'S-1-5-21-123456-7890-1111-1001',
    );
    assert.equal(
      parseWindowsUserSid('"AzureAD\\Alice","S-1-12-1-987654-3210-1001"\r\n'),
      'S-1-12-1-987654-3210-1001',
    );
    // Rejects SID-like string planted in CSV column 1 (computer/user name).
    assert.equal(
      parseWindowsUserSid('"S-1-5-21-999-999-999-500\\alice","not-a-sid"\r\n'),
      null,
    );
    assert.equal(parseWindowsUserSid('no sid here'), null);

    const tempRoot = await mkdtemp(join(tmpdir(), 'ventrilo-win-acl-'));
    const secretDir = join(tempRoot, 'ventrilo-home');
    const secretFile = join(secretDir, 'access-key');
    try {
      const calls: {
        readonly file: string;
        readonly args: readonly string[];
        readonly fileBytesAtCall?: number | undefined;
      }[] = [];
      const warnings: string[] = [];

      const okRunner: ExecFileRunner = async (file, args) => {
        if (file === 'whoami.exe') {
          calls.push({ file, args });
          return {
            stdout: '"CORP\\alice","S-1-5-21-111-222-333-1001"\r\n',
            stderr: '',
          };
        }
        const target = args[0] ?? '';
        let fileBytesAtCall: number | undefined;
        if (target.endsWith('.tmp')) {
          fileBytesAtCall = (await readFile(target)).byteLength;
        }
        calls.push({ file, args, fileBytesAtCall });
        return { stdout: '', stderr: '' };
      };

      await writeOwnerOnlyFile(secretFile, 'top-secret-key\n', {
        platform: 'win32',
        runExec: okRunner,
        warn: (msg) => {
          warnings.push(msg);
        },
      });
      assert.equal(warnings.length, 0);
      assert.equal(await readFile(secretFile, 'utf8'), 'top-secret-key\n');

      const icaclsCalls = [];
      for (const call of calls) {
        if (call.file === 'icacls.exe') icaclsCalls.push(call);
      }
      assert.equal(icaclsCalls.length, 2);
      const dirCall = icaclsCalls[0];
      const fileCall = icaclsCalls[1];
      assert.ok(dirCall !== undefined && fileCall !== undefined);
      // 1. Parent dir tightened with (OI)(CI)F using resolved SID.
      assert.deepEqual(dirCall.args, [
        secretDir,
        '/inheritance:r',
        '/grant:r',
        '*S-1-5-21-111-222-333-1001:(OI)(CI)F',
      ]);
      // 2. Temp file tightened BEFORE any secret bytes were written (0 bytes at icacls call!).
      assert.equal(fileCall.fileBytesAtCall, 0);
      assert.equal(fileCall.args[3], '*S-1-5-21-111-222-333-1001:(F)');

      // Loud warning without crashing when icacls fails.
      const failWarnings: string[] = [];
      const ok = await tightenWindowsOwnerAcl(secretFile, 'file', {
        sid: 'S-1-5-21-111-222-333-1001',
        runExec: () => Promise.reject(new Error('Access denied')),
        warn: (msg) => {
          failWarnings.push(msg);
        },
      });
      assert.equal(ok, false);
      assert.equal(failWarnings.length, 1);
      assert.match(
        failWarnings[0] ?? '',
        /WARNING: Could not tighten Windows ACLs/u,
      );

      // Symlinked directory must be rejected by lstat BEFORE icacls.exe runs or any file is written.
      if (process.platform !== 'win32') {
        const innocentDir = join(tempRoot, 'innocent-dir');
        await mkdir(innocentDir, { recursive: true });
        const linkedDir = join(tempRoot, 'linked-captures');
        await symlink(innocentDir, linkedDir);
        let execCalls = 0;
        const failIfCalled: ExecFileRunner = () => {
          execCalls += 1;
          return Promise.reject(
            new Error('icacls.exe must not run on symlink'),
          );
        };
        await assert.rejects(
          ensureOwnerOnlyDir(linkedDir, {
            platform: 'win32',
            runExec: failIfCalled,
          }),
          /Refusing unsafe path \(not a real directory\)/u,
        );
        await assert.rejects(
          writeOwnerOnlyFile(join(linkedDir, 'secret'), 'leak\n', {
            platform: 'win32',
            runExec: failIfCalled,
          }),
          /Refusing unsafe path \(not a real directory\)/u,
        );
        assert.equal(execCalls, 0);
        await assert.rejects(lstat(join(innocentDir, 'secret')));
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

function closeNetServer(
  server: ReturnType<typeof createServer>,
): Promise<void> {
  return new Promise<void>((resolveClose) => {
    server.close(() => {
      resolveClose();
    });
  });
}

async function assertFallbackSocketsCleaned(tempRoot: string): Promise<void> {
  const longHome = join(
    tempRoot,
    'long-remove-home-segment-exceeding-sun-path-limit',
    'second-long-segment-for-fallback-socket-cleanup',
    'ventrilo-home',
  );
  const xdgDir = join(tempRoot, 'xdg');
  await mkdir(longHome, { recursive: true });
  const candidates = resolveNativeSocketCandidates(longHome, {
    xdgRuntimeDir: xdgDir,
  });
  assert.equal(candidates.length, 2);
  const servers: ReturnType<typeof createServer>[] = [];
  for (const candidate of candidates) {
    await mkdir(dirname(candidate), { recursive: true, mode: 0o700 });
    const srv = createServer();
    await new Promise<void>((resolveListen) => {
      srv.listen(candidate, resolveListen);
    });
    servers.push(srv);
  }
  try {
    await runRemove({ homeDir: longHome, xdgRuntimeDir: xdgDir });
    for (const candidate of candidates) {
      await assert.rejects(lstat(candidate));
    }
  } finally {
    await Promise.all(servers.map(closeNetServer));
  }
}

async function assertSafeRemoveBoundaries(tempRoot: string): Promise<void> {
  // 1. data/ with a Miniflare dir PLUS an unrelated top-level dir must be preserved.
  const mixedHome = join(tempRoot, 'mixed-mf-home');
  await mkdir(join(mixedHome, 'data', 'do', 'ventrilo-local-AccountBridge'), {
    recursive: true,
  });
  await mkdir(join(mixedHome, 'data', 'user-notes'), { recursive: true });
  await writeFile(
    join(mixedHome, 'data', 'user-notes', 'keep.txt'),
    'important-notes',
    'utf8',
  );
  const mixedRes = await runRemove({ homeDir: mixedHome });
  assert.equal(mixedRes.removedParentDir, false);
  assert.equal(mixedRes.removedEntries.includes('data'), false);
  assert.equal(
    await readFile(join(mixedHome, 'data', 'user-notes', 'keep.txt'), 'utf8'),
    'important-notes',
  );

  // 2. Pre-marker data/kv/ventrilo-local-oauth-kv is recognized and removed cleanly.
  const oauthKvHome = join(tempRoot, 'legacy-oauth-kv-home');
  await mkdir(join(oauthKvHome, 'data', 'kv', 'ventrilo-local-oauth-kv'), {
    recursive: true,
  });
  await writeFile(
    join(oauthKvHome, 'data', 'kv', 'ventrilo-local-oauth-kv', 'blob.bin'),
    'kv-data',
    'utf8',
  );
  const oauthKvRes = await runRemove({ homeDir: oauthKvHome });
  assert.equal(oauthKvRes.removedParentDir, true);
  assert.ok(oauthKvRes.removedEntries.includes('data'));
  await assert.rejects(lstat(oauthKvHome));

  // 3. Regular file homeDir is refused explicitly.
  const fileHome = join(tempRoot, 'not-a-dir-home');
  await writeFile(fileHome, 'plain-file', 'utf8');
  await assert.rejects(
    runRemove({ homeDir: fileHome }),
    /Refusing to remove non-directory path/u,
  );
  assert.equal(await readFile(fileHome, 'utf8'), 'plain-file');

  if (process.platform === 'win32') return;

  // 4. Symlinked homeDir is refused without modifying its target directory.
  const realHomeTarget = join(tempRoot, 'real-home-target');
  await mkdir(realHomeTarget, { recursive: true });
  await writeFile(join(realHomeTarget, 'access-key'), 'keep-key\n', 'utf8');
  const linkedHome = join(tempRoot, 'linked-home');
  await symlink(realHomeTarget, linkedHome);
  await assert.rejects(
    runRemove({ homeDir: linkedHome }),
    /Refusing to remove non-directory path/u,
  );
  assert.equal((await lstat(linkedHome)).isSymbolicLink(), true);
  assert.equal(
    await readFile(join(realHomeTarget, 'access-key'), 'utf8'),
    'keep-key\n',
  );

  // 5. Symlinked .ventrilo-data-dir marker inside data/ must NOT authorize deleting data/.
  const symlinkMarkerHome = join(tempRoot, 'symlink-marker-home');
  const realMarkerTarget = join(tempRoot, 'external-marker');
  await mkdir(join(symlinkMarkerHome, 'data'), { recursive: true });
  await writeFile(realMarkerTarget, 'ventrilo-local-data\n', 'utf8');
  await symlink(
    realMarkerTarget,
    join(symlinkMarkerHome, 'data', dataDirOwnershipMarker),
  );
  await writeFile(
    join(symlinkMarkerHome, 'data', 'keep.txt'),
    'preserve',
    'utf8',
  );
  const markerRes = await runRemove({ homeDir: symlinkMarkerHome });
  assert.equal(markerRes.removedParentDir, false);
  assert.equal(markerRes.removedEntries.includes('data'), false);
  assert.equal(
    await readFile(join(symlinkMarkerHome, 'data', 'keep.txt'), 'utf8'),
    'preserve',
  );

  // 6. Symlinked data/, captures/, native-host/, and extension/ subdirs are never deleted or traversed.
  const symlinkSubdirsHome = join(tempRoot, 'symlink-subdirs-home');
  const extTargetsRoot = join(tempRoot, 'symlink-targets');
  await mkdir(symlinkSubdirsHome, { recursive: true });
  const captureName = `ventrilo-${randomUUID()}.png`;
  const subdirSpecs = [
    {
      name: 'data',
      marker: { file: dataDirOwnershipMarker, body: 'ventrilo-local-data\n' },
      keepFile: 'db.sqlite',
      keepBody: 'keep-db',
    },
    {
      name: 'captures',
      keepFile: captureName,
      keepBody: 'keep-png',
    },
    {
      name: 'native-host',
      keepFile: 'run.sh',
      keepBody: 'keep-sh',
    },
    {
      name: 'extension',
      marker: { file: ownershipMarker, body: 'ventrilo-extension\n' },
      keepFile: 'manifest.json',
      keepBody: 'keep-ext',
    },
  ] as const;

  for (const spec of subdirSpecs) {
    const targetDir = join(extTargetsRoot, spec.name);
    await mkdir(targetDir, { recursive: true });
    if ('marker' in spec) {
      await writeFile(
        join(targetDir, spec.marker.file),
        spec.marker.body,
        'utf8',
      );
    }
    await writeFile(join(targetDir, spec.keepFile), spec.keepBody, 'utf8');
    await symlink(targetDir, join(symlinkSubdirsHome, spec.name));
  }

  const subdirsRes = await runRemove({ homeDir: symlinkSubdirsHome });
  assert.equal(subdirsRes.removedParentDir, false);
  assert.deepEqual(subdirsRes.removedEntries, []);
  for (const spec of subdirSpecs) {
    assert.equal(
      (await lstat(join(symlinkSubdirsHome, spec.name))).isSymbolicLink(),
      true,
    );
    assert.equal(
      await readFile(join(extTargetsRoot, spec.name, spec.keepFile), 'utf8'),
      spec.keepBody,
    );
  }
}
