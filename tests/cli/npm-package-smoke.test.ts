import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it, type TestContext } from 'node:test';

import { z } from 'zod';

import {
  loadVerifiedWorkerBundle,
  readStoredAccessKey,
  startLocalServer,
} from '../../cli/local-server.ts';
import {
  extensionVersionFile,
  ownershipMarker,
  readPackagedExtensionManifest,
  verifyExtensionDirectory,
  writeOwnerOnlyFile,
} from '../../cli/paths.ts';
import { runRemove } from '../../cli/remove.ts';
import { formatSetupSummary, runSetup } from '../../cli/setup.ts';
import {
  buildCliPackage,
  type BuildCliPackageResult,
} from '../../scripts/build-cli-package.ts';
import { parseAccessKey } from '../../src/sign-in/access-key.ts';

interface SharedBuiltPackage {
  readonly root: string;
  readonly pkgDir: string;
  readonly built: BuildCliPackageResult;
}

void describe('CLI package build, setup, extension integrity, and installers', () => {
  let sharedPkg: SharedBuiltPackage | null = null;

  before(async () => {
    const root = await mkdtemp(join(tmpdir(), 'ventrilo-cli-shared-'));
    const fakeWorkerDir = join(root, 'fake-worker');
    const pkgDir = join(root, 'pkg');
    await mkdir(fakeWorkerDir, { recursive: true });
    await writeFile(
      join(fakeWorkerDir, 'main.js'),
      'export class AccountBridge {} export default { fetch() { console.info("worker diagnostic"); return new Response("ok"); } };\n//# sourceMappingURL=main.js.map\n',
      'utf8',
    );
    await writeFile(join(fakeWorkerDir, 'main.js.map'), 'private build path');
    await mkdir(join(fakeWorkerDir, 'chunks'));
    await writeFile(
      join(fakeWorkerDir, 'chunks', 'vendor.js.map'),
      'embedded source',
    );
    const built = await buildCliPackage({
      outDir: pkgDir,
      packageName: '@ventrilo-ai/browser-control',
      version: '1.2.3',
      reuseWorkerDir: fakeWorkerDir,
    });
    sharedPkg = { root, pkgDir, built };
  });

  after(async () => {
    if (sharedPkg !== null) {
      await rm(sharedPkg.root, { recursive: true, force: true });
      sharedPkg = null;
    }
  });

  function requireSharedPkg(): SharedBuiltPackage {
    if (sharedPkg === null) {
      throw new Error('Shared CLI package fixture was not initialized.');
    }
    return sharedPkg;
  }

  void it(
    'keeps Worker diagnostics off the MCP stdout stream',
    checkWorkerDiagnostics,
  );

  async function checkWorkerDiagnostics(t: TestContext): Promise<void> {
    const { root, pkgDir } = requireSharedPkg();
    const homeDir = join(root, 'log-home');
    await runSetup({ homeDir, packageRoot: pkgDir });
    const info = t.mock.method(console, 'log', () => undefined);
    const error = t.mock.method(console, 'error', () => undefined);
    const server = await startLocalServer({
      homeDir,
      packageRoot: pkgDir,
    }).catch((cause: unknown) => {
      if (
        cause instanceof Error &&
        cause.message.startsWith('Port 47821 on 127.0.0.1 is already in use')
      ) {
        t.skip('A local Ventrilo server is already running');
        return;
      }
      throw cause;
    });
    if (!server) return;
    try {
      const response = await server.miniflare.dispatchFetch(server.url);
      assert.equal(await response.text(), 'ok');
    } finally {
      await server.stop();
    }
    assert.equal(info.mock.callCount(), 0);
    assert.ok(
      error.mock.calls.some(
        ({ arguments: args }) => args[0] === 'worker diagnostic',
      ),
    );
  }

  void it('excludes source maps from the staged Worker and its manifest without changing the input', async () => {
    const { root, pkgDir } = requireSharedPkg();
    const worker = join(pkgDir, 'worker');
    const files = await readdir(worker, { recursive: true });
    for (const file of files) assert.ok(!file.endsWith('.map'), file);
    assert.doesNotMatch(
      await readFile(join(worker, 'main.js'), 'utf8'),
      /sourceMappingURL/u,
    );
    const { manifest } = await loadVerifiedWorkerBundle(pkgDir);
    assert.equal(manifest.modules.length, 1);
    assert.equal(manifest.modules[0]?.path, 'main.js');
    assert.equal(
      await readFile(join(root, 'fake-worker', 'main.js.map'), 'utf8'),
      'private build path',
    );
  });

  void it('builds dist/npm package, extracts SHA-verified extension, rejects tampering, and cleans up', async () => {
    const { built, pkgDir } = requireSharedPkg();
    const tempRoot = await mkdtemp(join(tmpdir(), 'ventrilo-cli-unit-'));
    const pkgOutDir = join(tempRoot, 'pkg');
    const homeDir = join(tempRoot, 'home');
    try {
      await cp(pkgDir, pkgOutDir, { recursive: true });
      assert.equal(built.version, '1.2.3');
      assert.ok(built.workerdCompatibilityDate >= '2026-10-16');

      const pkgJson = z
        .object({
          name: z.literal('@ventrilo-ai/browser-control'),
          mcpName: z.literal('ai.ventrilo/browser-control'),
          version: z.literal('1.2.3'),
          license: z.literal('Apache-2.0'),
          engines: z.object({ node: z.string().startsWith('>=22') }),
          dependencies: z.object({ miniflare: z.string().min(1) }),
        })
        .parse(
          JSON.parse(await readFile(join(pkgOutDir, 'package.json'), 'utf8')),
        );
      assert.equal(pkgJson.dependencies.miniflare, built.miniflareVersion);

      // Worker manifest carries per-module SHA-256 and loads cleanly.
      const verifiedWorker = await loadVerifiedWorkerBundle(pkgOutDir);
      assert.equal(verifiedWorker.manifest.mainModule, 'main.js');
      assert.ok(Object.hasOwn(verifiedWorker.modules, 'main.js'));

      // Run setup against the built package.
      const first = await runSetup({
        homeDir,
        packageRoot: pkgOutDir,
      });
      assert.equal(first.rotatedKey, true);
      assert.equal(first.packageSpec, '@ventrilo-ai/browser-control@1.2.3');
      const storedKey = await readStoredAccessKey(first.accessKeyPath);
      assert.equal(parseAccessKey(storedKey), storedKey);
      if (process.platform !== 'win32') {
        assert.equal((await stat(first.accessKeyPath)).mode & 0o777, 0o600);
      }

      // Summary pins exact version (never @latest).
      const summary = formatSetupSummary(first);
      assert.match(summary, /@ventrilo-ai\/browser-control@1\.2\.3/u);
      assert.doesNotMatch(summary, /@latest/u);
      assert.match(
        summary,
        /second terminal[\s\S]* pair[\s\S]*Connect this browser/u,
      );
      assert.match(summary, /list connected browsers/u);
      assert.match(summary, /Click Reload/u);
      assert.match(summary, /access key, close it.*pair command/u);
      assert.ok(
        summary.includes(
          'codex mcp add ventrilo --url http://127.0.0.1:47821/mcp',
        ),
      );
      assert.match(summary, /codex mcp login ventrilo/u);
      assert.ok(summary.includes('http://127.0.0.1:47821/monitor/'));
      assert.match(summary, /paired profile and choose Reconnect/u);
      assert.match(summary, /same Ventrilo home share one approval/u);
      assert.match(summary, /see_page.*finish the task/u);
      assert.match(summary, /completed task to replay/u);
      assert.match(summary, /Ctrl\+C.*before launching the client/u);
      assert.match(summary, /short sessions or multiple clients/u);
      assert.match(summary, /server stops when the client exits/u);

      const custom = formatSetupSummary({
        ...first,
        extensionDir: join(homeDir, 'other folder'),
      });
      const runner = process.platform === 'win32' ? 'npx.cmd' : 'npx';
      assert.ok(custom.includes(`${runner} -y ${first.packageSpec} start`));
      assert.ok(custom.includes(`${runner} -y ${first.packageSpec} pair`));
      assert.ok(
        custom.includes(`--extension-dir '${join(homeDir, 'other folder')}'`),
      );
      assert.match(custom, /"mcp-stdio"[\s\S]*"--extension-dir"/u);
      assert.doesNotMatch(summary, /--extension-dir/u);

      // Second setup preserves existing access key.
      const second = await runSetup({
        homeDir,
        packageRoot: pkgOutDir,
      });
      assert.equal(second.rotatedKey, false);
      assert.equal(await readStoredAccessKey(second.accessKeyPath), storedKey);

      // Tampering a single byte in the extracted extension fails verification and startLocalServer.
      const { manifest } = await readPackagedExtensionManifest(pkgOutDir);
      assert.equal(
        (await verifyExtensionDirectory(first.extensionDir, manifest)).ok,
        true,
      );
      const manifestFile = join(first.extensionDir, 'manifest.json');
      const originalManifest = await readFile(manifestFile, 'utf8');
      await writeFile(manifestFile, `${originalManifest} `, 'utf8');
      assert.equal(
        (await verifyExtensionDirectory(first.extensionDir, manifest)).ok,
        false,
      );
      await assert.rejects(
        startLocalServer({ homeDir, packageRoot: pkgOutDir }),
        /Run setup, then reload the extension in Chrome/u,
      );

      // Version mismatch in metadata file also fails with clear reload message.
      await writeFile(manifestFile, originalManifest, 'utf8');
      await writeFile(
        join(first.extensionDir, extensionVersionFile),
        JSON.stringify({
          packageVersion: '0.0.1',
          extensionVersion: '0.0.1',
          extensionId: manifest.extensionId,
          manifestHash: '0'.repeat(64),
        }),
        'utf8',
      );
      await assert.rejects(
        startLocalServer({ homeDir, packageRoot: pkgOutDir }),
        /Run setup, then reload the extension in Chrome/u,
      );

      // Symlinked root directory stays valid (e.g. macOS /tmp -> /private/tmp),
      // while any symlink inside the extension tree (including marker and version files) fails closed.
      if (process.platform !== 'win32') {
        const rootLink = join(tempRoot, 'extension-root-link');
        await symlink(first.extensionDir, rootLink);
        assert.equal(
          (await verifyExtensionDirectory(rootLink, manifest)).ok,
          true,
        );

        const plantedLink = join(first.extensionDir, 'extra-link.txt');
        await symlink(manifestFile, plantedLink);
        const symlinkResult = await verifyExtensionDirectory(
          first.extensionDir,
          manifest,
        );
        assert.ok(!symlinkResult.ok);
        assert.match(symlinkResult.reason, /symbolic link/u);
        await rm(plantedLink);

        // Symlink masquerading as ownershipMarker must fail before skipping marker files.
        const markerPath = join(first.extensionDir, ownershipMarker);
        const markerBackup = await readFile(markerPath, 'utf8');
        await rm(markerPath);
        await symlink(manifestFile, markerPath);
        const markerLinkResult = await verifyExtensionDirectory(
          first.extensionDir,
          manifest,
        );
        assert.ok(!markerLinkResult.ok);
        assert.match(markerLinkResult.reason, /symbolic link/u);
        await rm(markerPath);
        await writeFile(markerPath, markerBackup, 'utf8');

        // Symlinked extension version metadata surfaces symlink tampering instead of generic not-found.
        const versionPath = join(first.extensionDir, extensionVersionFile);
        await rm(versionPath);
        await symlink(manifestFile, versionPath);
        await assert.rejects(
          startLocalServer({ homeDir, packageRoot: pkgOutDir }),
          /Refusing symbolic link for extension version metadata/u,
        );
      }

      // Refuses to overwrite non-empty directory without ownership marker.
      const foreignDir = join(tempRoot, 'foreign');
      await mkdir(foreignDir, { recursive: true });
      await writeFile(join(foreignDir, 'important.txt'), 'keep me\n', 'utf8');
      await assert.rejects(
        runSetup({
          homeDir,
          packageRoot: pkgOutDir,
          extensionDir: foreignDir,
        }),
        new RegExp(ownershipMarker, 'u'),
      );

      // Remove cleans ~/.ventrilo cleanly.
      await runRemove({ homeDir });
      await assert.rejects(stat(homeDir));
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it('writes owner-only secret files atomically on POSIX without following target symlinks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ventrilo-owner-file-'));
    try {
      const secretPath = join(dir, 'secret.txt');
      const innocentPath = join(dir, 'innocent.txt');
      await writeFile(innocentPath, 'untouched\n', 'utf8');
      if (process.platform !== 'win32') {
        await symlink(innocentPath, secretPath);
      }
      await writeOwnerOnlyFile(secretPath, 'top-secret\n');
      assert.equal(await readFile(secretPath, 'utf8'), 'top-secret\n');
      if (process.platform !== 'win32') {
        const info = await lstat(secretPath);
        assert.equal(info.isSymbolicLink(), false);
        assert.equal(info.mode & 0o777, 0o600);
        assert.equal(await readFile(innocentPath, 'utf8'), 'untouched\n');
      }
      const entries = await readdir(dir);
      for (const name of entries) {
        assert.equal(name.endsWith('.tmp'), false);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  void it('rejects tampered, symlinked, escaping, or unhashed worker/manifest.json entries and build-time symlinks', async () => {
    const { pkgDir } = requireSharedPkg();
    const tempRoot = await mkdtemp(
      join(tmpdir(), 'ventrilo-worker-integrity-'),
    );
    const pkgOutDir = join(tempRoot, 'pkg');
    try {
      await cp(pkgDir, pkgOutDir, { recursive: true });

      const workerDir = join(pkgOutDir, 'worker');
      const manifestPath = join(workerDir, 'manifest.json');
      const originalManifestText = await readFile(manifestPath, 'utf8');
      const originalMainJs = await readFile(join(workerDir, 'main.js'), 'utf8');
      const writeManifest = (manifestObj: Record<string, unknown>) =>
        writeFile(manifestPath, JSON.stringify(manifestObj), 'utf8');

      // 1. Tampered module byte fails SHA-256 verification.
      await writeFile(
        join(workerDir, 'main.js'),
        `${originalMainJs}// tampered\n`,
        'utf8',
      );
      await assert.rejects(
        loadVerifiedWorkerBundle(pkgOutDir),
        /SHA-256 mismatch/u,
      );
      await writeFile(join(workerDir, 'main.js'), originalMainJs, 'utf8');

      // 2. Missing sha256 in manifest.json fails closed with clear rebuild/update guidance.
      const parsedManifest = z
        .looseObject({
          modules: z.array(
            z.strictObject({
              type: z.enum(['esm', 'text', 'data']),
              path: z.string(),
              sha256: z.string(),
            }),
          ),
        })
        .parse(JSON.parse(originalManifestText));
      const modulesWithoutSha: Record<string, unknown>[] = [];
      for (const { type, path } of parsedManifest.modules) {
        modulesWithoutSha.push({ type, path });
      }
      await writeManifest({ ...parsedManifest, modules: modulesWithoutSha });
      await assert.rejects(
        loadVerifiedWorkerBundle(pkgOutDir),
        /worker\/manifest\.json[\s\S]*sha256[\s\S]*Rebuild or update/u,
      );

      // 2b. Additive unknown fields in worker/manifest.json remain forward-compatible.
      const modulesWithExtraField: Record<string, unknown>[] = [];
      for (const mod of parsedManifest.modules) {
        modulesWithExtraField.push({ ...mod, size: originalMainJs.length });
      }
      await writeManifest({
        ...parsedManifest,
        schemaVersion: 2,
        modules: modulesWithExtraField,
      });
      const forwardCompatBundle = await loadVerifiedWorkerBundle(pkgOutDir);
      assert.equal(forwardCompatBundle.manifest.mainModule, 'main.js');
      assert.ok(Object.hasOwn(forwardCompatBundle.modules, 'main.js'));

      // 2c. Malformed JSON in worker/manifest.json surfaces clear rebuild/update guidance.
      await writeFile(manifestPath, '{not-json', 'utf8');
      await assert.rejects(
        loadVerifiedWorkerBundle(pkgOutDir),
        /Invalid worker\/manifest\.json[\s\S]*Rebuild or update/u,
      );

      // 2d. Duplicate module paths and missing mainModule fail closed.
      await writeManifest({
        ...parsedManifest,
        modules: [...parsedManifest.modules, ...parsedManifest.modules],
      });
      await assert.rejects(
        loadVerifiedWorkerBundle(pkgOutDir),
        /Duplicate worker module entry: main\.js/u,
      );

      await writeManifest({
        ...parsedManifest,
        mainModule: 'missing.js',
      });
      await assert.rejects(
        loadVerifiedWorkerBundle(pkgOutDir),
        /mainModule missing\.js is missing from modules/u,
      );
      await writeFile(manifestPath, originalManifestText, 'utf8');

      // 2e. --reuse-worker against a previously built worker/ dir skips root manifest.json
      //     so the rebuilt package boots cleanly without self-hashing manifest.json.
      const reusedOutDir = join(tempRoot, 'pkg-reused');
      await buildCliPackage({
        outDir: reusedOutDir,
        packageName: '@ventrilo-ai/browser-control',
        version: '1.2.4',
        reuseWorkerDir: workerDir,
      });
      const reusedBundle = await loadVerifiedWorkerBundle(reusedOutDir);
      for (const mod of reusedBundle.manifest.modules) {
        assert.notEqual(mod.path, 'manifest.json');
      }
      assert.ok(Object.hasOwn(reusedBundle.modules, 'main.js'));

      // 2f. Non-directory worker root and non-regular manifest.json in reuseWorkerDir fail closed.
      const nonDirPkg = join(tempRoot, 'pkg-non-dir-worker');
      await mkdir(nonDirPkg, { recursive: true });
      await writeFile(join(nonDirPkg, 'worker'), 'not a dir\n', 'utf8');
      await assert.rejects(
        loadVerifiedWorkerBundle(nonDirPkg),
        /Worker bundle path is not a directory/u,
      );

      const dirManifestWorker = join(tempRoot, 'worker-dir-manifest');
      await mkdir(join(dirManifestWorker, 'manifest.json'), {
        recursive: true,
      });
      await writeFile(
        join(dirManifestWorker, 'main.js'),
        originalMainJs,
        'utf8',
      );
      await assert.rejects(
        buildCliPackage({
          outDir: join(tempRoot, 'pkg-dir-manifest'),
          packageName: '@ventrilo-ai/browser-control',
          version: '1.2.3',
          reuseWorkerDir: dirManifestWorker,
        }),
        /Refusing non-regular file in package tree: manifest\.json/u,
      );

      // 3. Path traversal in manifest.json is rejected.
      const outsideFile = join(tempRoot, 'outside.js');
      await writeFile(outsideFile, 'export default {};\n', 'utf8');
      await writeManifest({
        ...parsedManifest,
        modules: [
          ...parsedManifest.modules,
          { type: 'esm', path: '../outside.js', sha256: 'a'.repeat(64) },
        ],
      });
      await assert.rejects(
        loadVerifiedWorkerBundle(pkgOutDir),
        /Invalid worker module path/u,
      );
      await writeFile(manifestPath, originalManifestText, 'utf8');

      if (process.platform !== 'win32') {
        // 4. Symlinked module and symlinked intermediate subdirectory inside worker/ are rejected.
        await rm(join(workerDir, 'main.js'));
        await symlink(outsideFile, join(workerDir, 'main.js'));
        await assert.rejects(
          loadVerifiedWorkerBundle(pkgOutDir),
          /Refusing symbolic link/u,
        );
        await rm(join(workerDir, 'main.js'));
        await writeFile(join(workerDir, 'main.js'), originalMainJs, 'utf8');

        const outsideSub = join(tempRoot, 'outside-sub');
        const subModBody = 'export const value = 1;\n';
        await mkdir(outsideSub, { recursive: true });
        await writeFile(join(outsideSub, 'mod.js'), subModBody, 'utf8');
        await symlink(outsideSub, join(workerDir, 'sub'));
        await writeManifest({
          ...parsedManifest,
          modules: [
            ...parsedManifest.modules,
            {
              type: 'esm',
              path: 'sub/mod.js',
              sha256: createHash('sha256').update(subModBody).digest('hex'),
            },
          ],
        });
        await assert.rejects(
          loadVerifiedWorkerBundle(pkgOutDir),
          /Refusing symbolic link in worker bundle: sub\/mod\.js/u,
        );
        await rm(join(workerDir, 'sub'));
        await writeFile(manifestPath, originalManifestText, 'utf8');

        // 4b. Symlinked packageRoot/worker directory itself is rejected even when targeting a valid worker dir,
        //     while a symlinked ancestor above packageRoot (e.g. macOS /tmp -> /private/tmp) still works.
        const pkgAncestorLink = join(tempRoot, 'pkg-ancestor-link');
        await symlink(pkgOutDir, pkgAncestorLink);
        assert.equal(
          (await loadVerifiedWorkerBundle(pkgAncestorLink)).manifest.mainModule,
          'main.js',
        );

        const symlinkWorkerPkg = join(tempRoot, 'pkg-symlink-worker');
        await mkdir(symlinkWorkerPkg, { recursive: true });
        await symlink(workerDir, join(symlinkWorkerPkg, 'worker'));
        await assert.rejects(
          loadVerifiedWorkerBundle(symlinkWorkerPkg),
          /Refusing symbolic link for worker directory/u,
        );

        // 5. buildCliPackage fails closed if reuseWorkerDir contains a symlink (including manifest.json).
        const symlinkManifestWorker = join(tempRoot, 'worker-symlink-manifest');
        await mkdir(symlinkManifestWorker, { recursive: true });
        await writeFile(
          join(symlinkManifestWorker, 'main.js'),
          originalMainJs,
          'utf8',
        );
        await symlink(
          manifestPath,
          join(symlinkManifestWorker, 'manifest.json'),
        );
        await assert.rejects(
          buildCliPackage({
            outDir: join(tempRoot, 'pkg-symlink-manifest'),
            packageName: '@ventrilo-ai/browser-control',
            version: '1.2.3',
            reuseWorkerDir: symlinkManifestWorker,
          }),
          /Refusing symbolic link in package tree: manifest\.json/u,
        );

        const symlinkedWorker = join(tempRoot, 'worker-symlink-file');
        await mkdir(symlinkedWorker, { recursive: true });
        await writeFile(
          join(symlinkedWorker, 'main.js'),
          originalMainJs,
          'utf8',
        );
        await symlink(outsideFile, join(symlinkedWorker, 'linked.js'));
        await assert.rejects(
          buildCliPackage({
            outDir: join(tempRoot, 'pkg-symlink'),
            packageName: '@ventrilo-ai/browser-control',
            version: '1.2.3',
            reuseWorkerDir: symlinkedWorker,
          }),
          /Refusing symbolic link/u,
        );
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it('keeps install.sh and install.ps1 safe, pinned, and free of sudo or unverified downloads', async () => {
    const sh = await readFile('install.sh', 'utf8');
    assert.match(sh, /^main\(\)\s*\{/mu);
    assert.match(sh, /^main "\$@"\s*$/mu);
    assert.doesNotMatch(sh, /\bsudo\b|\.pkg\b|curl\s+.*nodejs/iu);
    assert.match(sh, /npx -y/u);

    const ps1 = await readFile('install.ps1', 'utf8');
    const registry = z
      .object({ packages: z.array(z.object({ version: z.string() })).min(1) })
      .parse(JSON.parse(await readFile('server.json', 'utf8')));
    const version = registry.packages[0]?.version;
    assert.ok(version);
    assert.ok(sh.includes('VENTRILO_VERSION:-' + version + '}'));
    assert.ok(ps1.includes("else { '" + version + "' }"));
    assert.match(ps1, /npx\.cmd/u);
    assert.doesNotMatch(
      ps1,
      /Invoke-WebRequest|\.msi\b|Start-Process.*-Verb\s+RunAs/iu,
    );

    // Ensure chmod doesn't error if verified on POSIX.
    if (process.platform !== 'win32') {
      await chmod('install.sh', 0o755);
    }
  });
});
