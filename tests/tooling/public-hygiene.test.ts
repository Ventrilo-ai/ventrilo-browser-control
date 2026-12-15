import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import { scanPublicHygiene } from '../../scripts/check-public-hygiene.ts';
import { generateAccessKey } from '../../src/sign-in/access-key.ts';

const execFileAsync = promisify(execFile);

void describe('public hygiene scanner', () => {
  void it('flags internal secrets, keys, tokens, project IDs, tickets, emails, and legal placeholders while redacting all matches', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ventrilo-hygiene-'));
    try {
      const fakeAccessKey = generateAccessKey();
      const fakeGithubToken = ['ghp', 'A'.repeat(36)].join('_');
      const fakeGithubFineGrained = ['github', 'pat', 'B'.repeat(24)].join('_');
      const fakeNpmToken = ['npm', 'C'.repeat(36)].join('_');
      const fakeCfToken = ['cfat', 'D'.repeat(36)].join('_');
      const fakeCfEnvToken = `CLOUDFLARE_API_TOKEN=${'E'.repeat(40)}`;
      const fakePemHeader = ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ');
      const fakePosthog = ['phc', '0123456789abcdefghijklm'].join('_');
      const fakeGoogleKey = ['AIza', 'SyAbCdEfGhIjKlMnOpQrStUvWxYz012345'].join(
        '',
      );
      const customSecret = 'super-secret-account-id-value';

      await writeFile(
        path.join(dir, 'sample.txt'),
        [
          `token = ${fakePosthog}`,
          `key = ${fakeGoogleKey}`,
          `access = ${fakeAccessKey}`,
          fakePemHeader,
          `gh1 = ${fakeGithubToken}`,
          `gh2 = ${fakeGithubFineGrained}`,
          `npm = ${fakeNpmToken}`,
          `cf1 = ${fakeCfToken}`,
          fakeCfEnvToken,
          'proj = jetpack-production-00000',
          'app = asdk_app_12345',
          'ticket = ENG-1234 on https://linear.app/example-org/issue/ENG-1234',
          'staff = alice@ventrilo.ai',
          'host = mcp-staging.ventrilo.ai',
          'license = Copyright [LEGAL ENTITY]',
          `custom = ${customSecret}`,
        ].join('\n'),
      );
      const findings = await scanPublicHygiene({
        rootDir: dir,
        extraForbiddenLiterals: [customSecret],
      });
      const rules = new Set<string>();
      for (const item of findings) {
        rules.add(item.rule);
        assert.equal(item.match, '[redacted]');
      }
      for (const expectedRule of [
        'posthog-token',
        'google-api-key',
        'ventrilo-access-key',
        'pem-private-key',
        'github-token',
        'npm-token',
        'cloudflare-api-token',
        'internal-firebase-project',
        'private-openai-app-id',
        'linear-ticket-id',
        'linear-url',
        'non-support-ventrilo-email',
        'internal-env-hostname',
        'unreplaced-legal-placeholder',
        'extra-forbidden-literal',
      ]) {
        assert.ok(
          rules.has(expectedRule),
          `Expected hygiene scanner to flag ${expectedRule}`,
        );
      }

      // CLI stderr output must never echo raw secrets.
      let cliStderr = '';
      let cliFailed = false;
      try {
        await execFileAsync(process.execPath, [
          'scripts/check-public-hygiene.ts',
          '--dir',
          dir,
        ]);
      } catch (error) {
        cliFailed = true;
        if (
          typeof error === 'object' &&
          error !== null &&
          'stderr' in error &&
          typeof error.stderr === 'string'
        ) {
          cliStderr = error.stderr;
        }
      }
      assert.equal(cliFailed, true);
      assert.match(cliStderr, /\[ventrilo-access-key\] \[redacted\]/u);
      for (const secret of [
        fakeAccessKey,
        fakeGithubToken,
        fakeGithubFineGrained,
        fakeNpmToken,
        fakeCfToken,
        'E'.repeat(40),
        fakePosthog,
        fakeGoogleKey,
        fakePemHeader,
      ]) {
        assert.equal(
          cliStderr.includes(secret),
          false,
          `CLI hygiene output must not leak matched secret (${secret.slice(0, 8)})`,
        );
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  void it('allows support@ventrilo.ai, production hostnames, placeholders, and generic account_id field names', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ventrilo-hygiene-clean-'));
    try {
      await writeFile(
        path.join(dir, 'README.md'),
        [
          'Contact support@ventrilo.ai for hosted help.',
          'Hosted endpoint: https://mcp.ventrilo.ai/mcp',
          'Set your own account_id in wrangler.json.',
          'Benchmark site: https://linear.app/',
          'SELF_HOST_ACCESS_KEY=vnt_sk_replace_with_generated_43_char_base64url_key_checksum',
          'CLOUDFLARE_API_TOKEN=<your-cloudflare-token-placeholder-value>',
        ].join('\n'),
      );
      const findings = await scanPublicHygiene({ rootDir: dir });
      assert.deepEqual(findings, []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  void it('fails closed on unexpected symlinks while permitting the verified .claude/skills link and symlinked roots', async () => {
    if (process.platform === 'win32') return;
    const dir = await mkdtemp(path.join(tmpdir(), 'ventrilo-hygiene-symlink-'));
    try {
      const scanRoot = path.join(dir, 'repo');
      await mkdir(path.join(scanRoot, '.agents', 'skills'), {
        recursive: true,
      });
      await mkdir(path.join(scanRoot, '.claude'), { recursive: true });
      await writeFile(path.join(scanRoot, 'ok.txt'), 'clean\n', 'utf8');
      await symlink(
        '../.agents/skills',
        path.join(scanRoot, '.claude', 'skills'),
      );

      // Root symlink (simulating macOS /tmp -> /private/tmp) and verified .claude/skills link pass.
      const rootLink = path.join(dir, 'repo-link');
      await symlink(scanRoot, rootLink);
      assert.deepEqual(await scanPublicHygiene({ rootDir: rootLink }), []);

      // Unexpected symlink inside scanned tree fails closed.
      const badLink = path.join(scanRoot, 'sneaky.txt');
      await symlink(path.join(scanRoot, 'ok.txt'), badLink);
      await assert.rejects(
        scanPublicHygiene({ rootDir: scanRoot }),
        /Refusing unexpected symbolic link/u,
      );
      await rm(badLink);

      // .claude/skills pointing somewhere else fails closed.
      const outsideTarget = path.join(dir, 'outside.txt');
      await writeFile(outsideTarget, 'outside\n', 'utf8');
      await rm(path.join(scanRoot, '.claude', 'skills'));
      await symlink(outsideTarget, path.join(scanRoot, '.claude', 'skills'));
      await assert.rejects(
        scanPublicHygiene({ rootDir: scanRoot }),
        /Refusing unexpected symbolic link/u,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
