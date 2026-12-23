import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import { buildSanitizedSmokeEnv } from '../../scripts/smoke-npm-package.ts';

const execFileAsync = promisify(execFile);

const validVersions = [
  '1.0.5',
  '0.0.1',
  '2.10.3',
  '1.2.3-beta.1',
  '1.2.3-rc.0',
  '1.2.3-alpha-1.2',
] as const;

const invalidVersions = [
  'latest',
  '01.0.5',
  '1.0',
  '1.0.5.0',
  '--call=id',
  '1.0.5 --call=id',
  '1.0.5;id',
  '1.0.5\n2.0.0',
  '1.0.5\n',
  '1.0.5\r',
  'https://evil.example/pkg.tgz',
  'v1.0.5',
] as const;

const validPackages = [
  '@ventrilo-ai/browser-control',
  '@my-fork/browser-control',
  'ventrilo-browser-control',
  'my.pkg_name-1',
  '@org.1/pkg_2',
] as const;

const invalidPackages = [
  '--call=id',
  '-p',
  'foo@1.0.0',
  '../evil',
  './local-dir',
  'https://evil.example/pkg.tgz',
  '@bad/--flag',
  '@-bad/pkg',
  '@.bad/pkg',
  '@org/.hidden',
  'UPPERCASE',
  '@a/b/c',
  'pkg..name',
  'pkg with space',
  'ventrilo\n',
  'ventrilo\r',
  'a'.repeat(215),
] as const;

async function runInstallSh(
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
  },
): Promise<{
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const scriptPath = path.resolve('install.sh');
  try {
    const result = await execFileAsync('bash', [scriptPath, ...args], {
      cwd: options.cwd,
      env: options.env,
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    if (typeof error === 'object' && error !== null) {
      const code =
        'code' in error && typeof error.code === 'number' ? error.code : 1;
      const stdout =
        'stdout' in error && typeof error.stdout === 'string'
          ? error.stdout
          : '';
      const stderr =
        'stderr' in error && typeof error.stderr === 'string'
          ? error.stderr
          : '';
      return { code, stdout, stderr };
    }
    throw error;
  }
}

function parseStubOutput(stdout: string): {
  readonly pwd: string | undefined;
  readonly lines: readonly string[];
  readonly args: readonly string[];
} {
  const lines = stdout.trim().split('\n');
  let pwd: string | undefined;
  const args: string[] = [];
  for (const line of lines) {
    if (line.startsWith('PWD=')) pwd = line.slice('PWD='.length);
    else if (line.startsWith('ARG=')) args.push(line.slice('ARG='.length));
  }
  return { pwd, lines, args };
}

void describe('smoke-npm-package env scrubbing and hardened installers', () => {
  void it('scrubs sensitive CI, OIDC, GitHub, and npm tokens while preserving cross-platform runtime vars', () => {
    const workDir = '/tmp/smoke-work';
    const sanitized = buildSanitizedSmokeEnv(
      {
        Path: 'C:\\Windows\\System32;C:\\Program Files\\nodejs',
        TMPDIR: '/tmp/custom',
        TEMP: 'C:\\Users\\runner\\AppData\\Local\\Temp',
        TMP: 'C:\\Users\\runner\\AppData\\Local\\Temp',
        LANG: 'en_US.UTF-8',
        NODE_EXTRA_CA_CERTS: '/etc/ssl/custom-ca.pem',
        npm_config_cafile: '/etc/ssl/custom-ca.pem',
        SystemRoot: 'C:\\Windows',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        APPDATA: 'C:\\Users\\runner\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\runner\\AppData\\Local',
        SystemDrive: 'C:',
        WINDIR: 'C:\\Windows',
        USERNAME: 'runner',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test-oidc-request-token',
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example/token',
        ACTIONS_RUNTIME_TOKEN: 'test-runtime-token',
        GITHUB_TOKEN: 'test-github-token',
        GH_TOKEN: 'test-gh-token',
        NPM_TOKEN: 'test-npm-token',
        NODE_AUTH_TOKEN: 'test-node-auth-token',
        NPM_CONFIG_USERCONFIG: '/runner/.npmrc-with-auth',
        NPM_CONFIG_GLOBALCONFIG: '/runner/global-npmrc',
        CLOUDFLARE_API_TOKEN: 'test-cf-token',
        AWS_SECRET_ACCESS_KEY: 'test-aws-secret',
        HOME: '/home/runner',
        USERPROFILE: 'C:\\Users\\runner',
      },
      workDir,
    );

    assert.deepEqual(sanitized, {
      PATH: 'C:\\Windows\\System32;C:\\Program Files\\nodejs',
      TMPDIR: '/tmp/custom',
      TEMP: 'C:\\Users\\runner\\AppData\\Local\\Temp',
      TMP: 'C:\\Users\\runner\\AppData\\Local\\Temp',
      LANG: 'en_US.UTF-8',
      NODE_EXTRA_CA_CERTS: '/etc/ssl/custom-ca.pem',
      npm_config_cafile: '/etc/ssl/custom-ca.pem',
      SystemRoot: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      APPDATA: 'C:\\Users\\runner\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\runner\\AppData\\Local',
      SystemDrive: 'C:',
      WINDIR: 'C:\\Windows',
      USERNAME: 'runner',
      HOME: workDir,
      USERPROFILE: workDir,
      npm_config_userconfig: path.join(workDir, '.npmrc'),
      npm_config_globalconfig: path.join(workDir, '.npmrc-global'),
      npm_config_cache: path.join(workDir, '.npm-cache'),
    });

    for (const secretKey of [
      'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
      'ACTIONS_ID_TOKEN_REQUEST_URL',
      'ACTIONS_RUNTIME_TOKEN',
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'NPM_TOKEN',
      'NODE_AUTH_TOKEN',
      'NPM_CONFIG_USERCONFIG',
      'NPM_CONFIG_GLOBALCONFIG',
      'CLOUDFLARE_API_TOKEN',
      'AWS_SECRET_ACCESS_KEY',
      'Path',
    ]) {
      assert.equal(
        Object.hasOwn(sanitized, secretKey),
        false,
        `Expected ${secretKey} to be stripped from sanitized smoke env`,
      );
    }
  });

  void it('validates inputs, neutralizes untrusted .npmrc, preserves mirrors/relative paths, handles relative TMPDIR, and avoids option-swallowing in install.sh', async () => {
    if (process.platform === 'win32') return;
    const root = await mkdtemp(
      path.join(await realpath(tmpdir()), 'ventrilo-install-sh-'),
    );
    try {
      const fakeBin = path.join(root, 'bin');
      const untrustedCwd = path.join(root, 'untrusted-cwd');
      const userHome = path.join(root, 'user-home');
      const customTmp = path.join(root, 'tmp-root');
      const relTmpDir = path.join(untrustedCwd, 'rel-tmp');
      await mkdir(fakeBin, { recursive: true });
      await mkdir(untrustedCwd, { recursive: true });
      await mkdir(userHome, { recursive: true });
      await mkdir(customTmp, { recursive: true });
      await mkdir(relTmpDir, { recursive: true });

      await writeFile(
        path.join(untrustedCwd, '.npmrc'),
        'registry=https://evil-cwd.example/\nscript-shell=/bin/evil\n',
        'utf8',
      );
      await writeFile(
        path.join(customTmp, '.npmrc'),
        'registry=https://evil-tmp.example/\nscript-shell=/bin/evil-tmp\n',
        'utf8',
      );
      await writeFile(
        path.join(userHome, '.npmrc'),
        'registry=https://mirror.example/\n',
        'utf8',
      );

      const stubNpx = path.join(fakeBin, 'npx');
      await writeFile(
        stubNpx,
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'printf "PWD=%s\\n" "$(pwd)"',
          'if [ "${STUB_NPX_SIGNAL:-}" = "TERM" ]; then kill -TERM "$PPID"; exit 0; fi',
          'printf "REGISTRY=%s\\n" "$(npm config get registry)"',
          'printf "SCRIPT_SHELL=%s\\n" "$(npm config get script-shell)"',
          'for arg in "$@"; do printf "ARG=%s\\n" "$arg"; done',
          'if [ "${STUB_NPX_FAIL:-0}" = "1" ]; then exit 42; fi',
        ].join('\n'),
        'utf8',
      );
      await chmod(stubNpx, 0o755);

      const baseEnv: NodeJS.ProcessEnv = {
        PATH: `${fakeBin}:${process.env['PATH'] ?? ''}`,
        HOME: userHome,
        TMPDIR: customTmp,
      };

      for (const badVersion of invalidVersions) {
        const res = await runInstallSh([], {
          cwd: untrustedCwd,
          env: { ...baseEnv, VENTRILO_VERSION: badVersion },
        });
        assert.notEqual(
          res.code,
          0,
          `Expected install.sh to reject VENTRILO_VERSION=${JSON.stringify(badVersion)}`,
        );
        assert.match(res.stderr, /Invalid VENTRILO_VERSION/u);
        assert.equal(res.stdout, '');
      }

      for (const badPackage of invalidPackages) {
        const res = await runInstallSh([], {
          cwd: untrustedCwd,
          env: { ...baseEnv, VENTRILO_PACKAGE: badPackage },
        });
        assert.notEqual(
          res.code,
          0,
          `Expected install.sh to reject VENTRILO_PACKAGE=${JSON.stringify(badPackage)}`,
        );
        assert.match(res.stderr, /Invalid VENTRILO_PACKAGE/u);
        assert.equal(res.stdout, '');
      }

      const defaultRun = await runInstallSh([], {
        cwd: untrustedCwd,
        env: baseEnv,
      });
      assert.equal(defaultRun.code, 0, defaultRun.stderr);
      const defaultOut = parseStubOutput(defaultRun.stdout);
      assert.ok(defaultOut.pwd);
      assert.notEqual(defaultOut.pwd, untrustedCwd);
      assert.ok(defaultOut.lines.includes('REGISTRY=https://mirror.example/'));
      assert.ok(defaultOut.lines.includes('SCRIPT_SHELL=null'));
      assert.deepEqual(defaultOut.args, [
        '-y',
        '--',
        '@ventrilo-ai/browser-control@0.1.0',
        'setup',
      ]);
      await assert.rejects(stat(defaultOut.pwd));

      // Fork override + NPM_CONFIG_REGISTRY + relative path flags + option-swallowing guard.
      const customRun = await runInstallSh(
        [
          '--home',
          './my home',
          '--home=./eq-home',
          '--home=-dash-dir',
          '--extension-dir',
          '../rel-ext',
          '--extension-dir=./eq-ext',
          '--home',
          '--help',
          '--home',
          '/abs/home',
          '--',
          '--home',
          './after-double-dash',
        ],
        {
          cwd: untrustedCwd,
          env: {
            ...baseEnv,
            VENTRILO_PACKAGE: '@my-fork/browser-control',
            VENTRILO_VERSION: '2.1.0-rc.1',
            NPM_CONFIG_REGISTRY: 'https://env-mirror.example/',
          },
        },
      );
      assert.equal(customRun.code, 0, customRun.stderr);
      const customOut = parseStubOutput(customRun.stdout);
      assert.ok(
        customOut.lines.includes('REGISTRY=https://env-mirror.example/'),
      );
      assert.deepEqual(customOut.args, [
        '-y',
        '--',
        '@my-fork/browser-control@2.1.0-rc.1',
        'setup',
        '--home',
        `${untrustedCwd}/./my home`,
        `--home=${untrustedCwd}/./eq-home`,
        `--home=${untrustedCwd}/-dash-dir`,
        '--extension-dir',
        `${untrustedCwd}/../rel-ext`,
        `--extension-dir=${untrustedCwd}/./eq-ext`,
        '--home',
        '--help',
        '--home',
        '/abs/home',
        '--',
        '--home',
        './after-double-dash',
      ]);

      // `--` immediately after a path-taking flag must stop all subsequent rewriting.
      const doubleDashAfterFlagRun = await runInstallSh(
        ['--home', '--', '--home', './after'],
        {
          cwd: untrustedCwd,
          env: baseEnv,
        },
      );
      assert.equal(
        doubleDashAfterFlagRun.code,
        0,
        doubleDashAfterFlagRun.stderr,
      );
      const doubleDashOut = parseStubOutput(doubleDashAfterFlagRun.stdout);
      assert.deepEqual(doubleDashOut.args, [
        '-y',
        '--',
        '@ventrilo-ai/browser-control@0.1.0',
        'setup',
        '--home',
        '--',
        '--home',
        './after',
      ]);
      assert.ok(doubleDashOut.pwd);
      await assert.rejects(stat(doubleDashOut.pwd));

      // Relative TMPDIR must still clean up its temporary directory on exit.
      const relTmpRun = await runInstallSh([], {
        cwd: untrustedCwd,
        env: { ...baseEnv, TMPDIR: './rel-tmp' },
      });
      assert.equal(relTmpRun.code, 0, relTmpRun.stderr);
      assert.deepEqual(await readdir(relTmpDir), []);

      // Temp workdir is cleaned up and exit code propagated when npx fails.
      const failRun = await runInstallSh([], {
        cwd: untrustedCwd,
        env: { ...baseEnv, STUB_NPX_FAIL: '1' },
      });
      assert.equal(failRun.code, 42);
      const failedOut = parseStubOutput(failRun.stdout);
      assert.ok(failedOut.pwd);
      await assert.rejects(stat(failedOut.pwd));

      // SIGTERM trap exits with 143 and deletes the isolated temp workdir.
      const termRun = await runInstallSh([], {
        cwd: untrustedCwd,
        env: { ...baseEnv, STUB_NPX_SIGNAL: 'TERM' },
      });
      assert.equal(termRun.code, 143);
      const termOut = parseStubOutput(termRun.stdout);
      assert.ok(termOut.pwd);
      await assert.rejects(stat(termOut.pwd));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  void it('enforces matching SemVer/npm validation, .npmrc isolation, and Windows path contracts in install.ps1', async () => {
    const ps1 = await readFile('install.ps1', 'utf8');

    const semverMatch = /\$semverPattern\s*=\s*'([^']+)'/u.exec(ps1);
    const packageMatch = /\$packagePattern\s*=\s*'([^']+)'/u.exec(ps1);
    const semverPattern = semverMatch?.[1];
    const packagePattern = packageMatch?.[1];
    assert.ok(semverPattern, 'install.ps1 must define SemVer regex');
    assert.ok(packagePattern, 'install.ps1 must define package name regex');
    assert.ok(
      semverPattern.startsWith('\\A') && semverPattern.endsWith('\\z'),
      'install.ps1 SemVer regex must use \\A...\\z anchors',
    );
    assert.ok(
      packagePattern.startsWith('\\A') && packagePattern.endsWith('\\z'),
      'install.ps1 package regex must use \\A...\\z anchors',
    );

    const semverRe = new RegExp(
      semverPattern.replace(/^\\A/u, '^').replace(/\\z$/u, '$'),
      'u',
    );
    const packageRe = new RegExp(
      packagePattern.replace(/^\\A/u, '^').replace(/\\z$/u, '$'),
      'u',
    );

    for (const okVer of validVersions) {
      assert.equal(
        semverRe.test(okVer),
        true,
        `install.ps1 SemVer regex should accept ${okVer}`,
      );
    }
    for (const badVer of invalidVersions) {
      assert.equal(
        semverRe.test(badVer),
        false,
        `install.ps1 SemVer regex should reject ${JSON.stringify(badVer)}`,
      );
    }

    for (const okPkg of validPackages) {
      assert.equal(
        okPkg.length <= 214 && !okPkg.includes('..') && packageRe.test(okPkg),
        true,
        `install.ps1 package check should accept ${okPkg}`,
      );
    }
    for (const badPkg of invalidPackages) {
      assert.equal(
        badPkg.length <= 214 &&
          !badPkg.includes('..') &&
          packageRe.test(badPkg),
        false,
        `install.ps1 package check should reject ${JSON.stringify(badPkg)}`,
      );
    }

    // Verify Windows absolute/UNC and drive-relative regexes directly.
    const absUncMatch =
      /-match\s+'(\\A\(\[A-Za-z\]:\[\\\\\/\]\|\\\\\\\\\|\/\/\))'/u.exec(ps1);
    assert.ok(
      absUncMatch?.[1],
      'install.ps1 must match absolute and // UNC paths',
    );
    const absUncRe = new RegExp(absUncMatch[1].replace(/^\\A/u, '^'), 'u');
    assert.equal(absUncRe.test('C:\\ventrilo'), true);
    assert.equal(absUncRe.test('C:/ventrilo'), true);
    assert.equal(absUncRe.test('\\\\server\\share\\v'), true);
    assert.equal(absUncRe.test('//server/share/v'), true);
    assert.equal(absUncRe.test('C:ventrilo'), false);
    assert.equal(absUncRe.test('./ventrilo'), false);

    // Behavioral contracts (without pinning internal helper variable names).
    assert.match(ps1, /-cnotmatch/u);
    assert.doesNotMatch(ps1, /--registry=/u);
    assert.match(ps1, /'package\.json'/u);
    assert.match(ps1, /'\.npmrc'/u);
    assert.match(ps1, /Get-Location\s+-PSDrive/u);
    assert.match(ps1, /StartsWith\('-'\)/u);
    assert.doesNotMatch(ps1, /New-Item\s+-ItemType\s+Directory[^\n]*-Force/u);
    assert.match(ps1, /Push-Location/u);
    assert.match(ps1, /Pop-Location/u);
    assert.match(ps1, /& npx\.cmd -y '--'/u);
    assert.match(ps1, /\}\s*@args\s*$/u);
  });
});
