import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const cliEntrypoint = resolve('cli/index.ts');

interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function isExecFailure(error: unknown): error is {
  readonly code: number | string | null;
  readonly stdout: string;
  readonly stderr: string;
} {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    'stdout' in error &&
    'stderr' in error &&
    typeof error.stdout === 'string' &&
    typeof error.stderr === 'string'
  );
}

async function runCli(args: readonly string[]): Promise<CliResult> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [cliEntrypoint, ...args],
      { timeout: 10_000 },
    );
    return { code: 0, stdout, stderr };
  } catch (error: unknown) {
    if (isExecFailure(error)) {
      return {
        code: typeof error.code === 'number' ? error.code : 1,
        stdout: error.stdout,
        stderr: error.stderr,
      };
    }
    throw error;
  }
}

void describe('CLI help flags and subcommand dispatch', () => {
  void it('prints top-level usage and exits 0 for --help and -h', async () => {
    for (const flag of ['--help', '-h']) {
      const result = await runCli([flag]);
      assert.equal(result.code, 0, flag);
      assert.match(result.stdout, /Ventrilo Browser Control CLI/u);
      assert.match(result.stdout, /Usage:/u);
      assert.equal(result.stderr, '');
    }
  });

  void it('prints usage and exits 0 for remove --help and remove -h without deleting --home', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'ventrilo-cli-help-'));
    const homeDir = join(tempRoot, 'home');
    const sentinelPath = join(homeDir, 'sentinel.txt');
    try {
      await mkdir(homeDir, { recursive: true });
      await writeFile(sentinelPath, 'keep-intact\n', 'utf8');

      for (const args of [
        ['remove', '--home', homeDir, '--help'],
        ['remove', '--home', homeDir, '-h'],
        ['remove', '--help'],
        ['remove', '-h'],
      ]) {
        const result = await runCli(args);
        assert.equal(result.code, 0, args.join(' '));
        assert.match(result.stdout, /Ventrilo Browser Control CLI/u);
        assert.match(result.stdout, /Usage:/u);
        assert.equal(result.stderr, '');
        assert.equal(await readFile(sentinelPath, 'utf8'), 'keep-intact\n');
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it('prints usage and exits 0 for tabs --help and verify --help', async () => {
    for (const args of [
      ['tabs', '--help'],
      ['tabs', '-h'],
    ]) {
      const result = await runCli(args);
      assert.equal(result.code, 0, args.join(' '));
      assert.match(result.stdout, /Ventrilo Browser Control CLI/u);
      assert.match(result.stdout, /Usage:/u);
      assert.equal(result.stderr, '');
    }

    for (const args of [
      ['verify', '--help'],
      ['verify', '-h'],
    ]) {
      const result = await runCli(args);
      assert.equal(result.code, 0, args.join(' '));
      assert.match(result.stdout, /Usage:/u);
      assert.match(result.stdout, /--expected-zip/u);
      assert.equal(result.stderr, '');
    }
  });

  void it('exits non-zero for unknown subcommands including with --help', async () => {
    for (const args of [['bogus'], ['bogus', '--help'], ['bogus', '-h']]) {
      const result = await runCli(args);
      assert.notEqual(result.code, 0, args.join(' '));
      assert.match(result.stderr, /Unknown command: bogus/u);
      assert.equal(result.stdout, '');
    }
  });
});
