import assert from 'node:assert/strict';
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { prepareSelfHost } from '../../scripts/self-host.ts';
import { generateAccessKey } from '../../src/sign-in/access-key.ts';

void describe('self-host preparation hardening', () => {
  void it('keeps the default and self-host Wrangler configurations identical', async () => {
    const readConfig = async (name: string): Promise<unknown> =>
      JSON.parse(
        await readFile(new URL(`../../${name}`, import.meta.url), 'utf8'),
      );
    assert.deepEqual(
      await readConfig('wrangler.self-host.json'),
      await readConfig('wrangler.json'),
    );
  });

  void it('rejects SELF_HOST_ACCESS_KEY in --vars-file without writing wrangler.json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ventrilo-self-host-vars-'));
    const outDir = join(dir, 'out');
    const varsPath = join(dir, 'vars.json');
    try {
      await writeFile(
        varsPath,
        JSON.stringify({ SELF_HOST_ACCESS_KEY: generateAccessKey() }),
        'utf8',
      );
      await assert.rejects(
        prepareSelfHost({
          origin: 'https://mcp.example.com',
          outDir,
          varsFile: varsPath,
          skipExtension: true,
        }),
        /Refusing to write SELF_HOST_ACCESS_KEY/u,
      );
      await assert.rejects(stat(join(outDir, 'wrangler.json')));

      // Case-variant key is also rejected.
      await writeFile(
        varsPath,
        JSON.stringify({ self_host_access_key: generateAccessKey() }),
        'utf8',
      );
      await assert.rejects(
        prepareSelfHost({
          origin: 'https://mcp.example.com',
          outDir,
          varsFile: varsPath,
          skipExtension: true,
        }),
        /Refusing to write SELF_HOST_ACCESS_KEY/u,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  void it('writes access-key atomically with 0600 permissions and leaves no temp files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ventrilo-self-host-atomic-'));
    const outDir = join(dir, 'out');
    const varsPath = join(dir, 'vars.json');
    try {
      await writeFile(
        varsPath,
        JSON.stringify({ POSTHOG_PROJECT_TOKEN: '' }),
        'utf8',
      );
      const first = await prepareSelfHost({
        origin: 'https://mcp.example.com',
        outDir,
        varsFile: varsPath,
        skipExtension: true,
      });
      assert.ok(first.accessKeyPath !== null);
      if (process.platform !== 'win32') {
        assert.equal((await stat(first.accessKeyPath)).mode & 0o777, 0o600);
        // Even if permissions were loosened, rotation atomically replaces it with a 0600 file.
        await chmod(first.accessKeyPath, 0o644);
      }

      const rotated = await prepareSelfHost({
        origin: 'https://mcp.example.com',
        outDir,
        varsFile: varsPath,
        rotateKey: true,
        skipExtension: true,
      });
      assert.equal(rotated.rotated, true);
      assert.notEqual(rotated.accessKey, first.accessKey);
      assert.ok(rotated.accessKeyPath !== null);
      if (process.platform !== 'win32') {
        assert.equal((await stat(rotated.accessKeyPath)).mode & 0o777, 0o600);
      }
      assert.equal(
        (await readFile(rotated.accessKeyPath, 'utf8')).trim(),
        rotated.accessKey,
      );

      const entries = await readdir(outDir);
      for (const name of entries) {
        assert.equal(name.endsWith('.tmp'), false);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  void it('rejects BRIDGE_ROUTING_SECRET and BRIDGE_ROUTING_SECRET_PREVIOUS in --vars-file, provisions a 0600 routing secret for firebase mode, sets workers_dev by domain, and keeps observability opt-in', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ventrilo-self-host-opts-'));
    try {
      for (const secretVar of [
        'BRIDGE_ROUTING_SECRET',
        'BRIDGE_ROUTING_SECRET_PREVIOUS',
      ]) {
        const badVars = join(dir, `bad-${secretVar}.json`);
        await writeFile(
          badVars,
          JSON.stringify({ [secretVar]: 's'.repeat(40) }),
          'utf8',
        );
        await assert.rejects(
          prepareSelfHost({
            origin: 'https://mcp.example.com',
            outDir: join(dir, `rejected-${secretVar}`),
            varsFile: badVars,
            skipExtension: true,
          }),
          new RegExp(`Refusing to write ${secretVar}`, 'u'),
        );
      }

      // Custom domain: workers_dev false, observability disabled by default, firebase mode creates 0600 bridge-routing-secret.
      const customOut = join(dir, 'custom');
      const custom = await prepareSelfHost({
        origin: 'https://mcp.example.com',
        authMode: 'firebase',
        outDir: customOut,
        skipExtension: true,
      });
      assert.ok(custom.bridgeRoutingSecretPath !== null);
      assert.equal(custom.accessKeyPath, null);
      if (process.platform !== 'win32') {
        assert.equal(
          (await stat(custom.bridgeRoutingSecretPath)).mode & 0o777,
          0o600,
        );
      }
      const customSecret = (
        await readFile(custom.bridgeRoutingSecretPath, 'utf8')
      ).trim();
      assert.ok(customSecret.length >= 32);
      const customConfig: unknown = JSON.parse(
        await readFile(custom.configPath, 'utf8'),
      );
      assert.ok(typeof customConfig === 'object' && customConfig !== null);
      assert.equal(Reflect.get(customConfig, 'workers_dev'), false);
      assert.deepEqual(Reflect.get(customConfig, 'observability'), {
        enabled: false,
      });

      // workers.dev origin + explicit observability opt-in.
      const devOut = join(dir, 'workers-dev');
      const dev = await prepareSelfHost({
        origin: 'https://ventrilo.demo.workers.dev',
        outDir: devOut,
        observability: true,
        skipExtension: true,
      });
      const devConfig: unknown = JSON.parse(
        await readFile(dev.configPath, 'utf8'),
      );
      assert.ok(typeof devConfig === 'object' && devConfig !== null);
      assert.equal(Reflect.get(devConfig, 'workers_dev'), true);
      assert.deepEqual(Reflect.get(devConfig, 'observability'), {
        enabled: true,
        traces: { enabled: true },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
