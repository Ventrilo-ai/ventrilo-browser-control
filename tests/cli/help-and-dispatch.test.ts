import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import { nativeActionSchema } from '../../extension/native-bridge.ts';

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
      assert.match(result.stdout, /Monitor and Replay/u);
      assert.match(result.stdout, /run-steps --help/u);
      assert.doesNotMatch(result.stdout, /steps\[\]\.input/u);
      assert.equal(result.stderr, '');
    }
  });

  void it('keeps each setup command focused on its own route', async () => {
    const direct = await runCli(['init', '--help']);
    assert.equal(direct.code, 0);
    assert.match(direct.stdout, /Enable Local CLI.*\/local-cli/u);
    assert.doesNotMatch(direct.stdout, /mcp-stdio|run-steps/u);
    const local = await runCli(['setup', '--help']);
    assert.equal(local.code, 0);
    assert.match(local.stdout, /start \[--pair\]/u);
    assert.doesNotMatch(local.stdout, /Chrome Web Store|run-steps/u);
    const invalid = await runCli(['setup', '--pair']);
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /Use --pair with start/u);
  });

  void it('rejects mistyped text mode before taking a screenshot', async () => {
    const result = await runCli(['see', '42', '--mode', 'txt']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--mode text or --mode image/u);
  });

  void it('shows a batch example and distinguishes partial input from completion', async () => {
    const result = await runCli(['run-steps', '--help']);
    assert.equal(result.code, 0);
    const example = /run-steps <view> '([^']+)'/u.exec(result.stdout)?.[1];
    assert.ok(example);
    const steps: unknown = JSON.parse(example);
    nativeActionSchema.parse({
      type: 'run_steps',
      view: '00000000-0000-4000-8000-000000000001',
      steps,
    });
    assert.match(example, /"action":"write".*"label":.*"action":"click"/u);
    assert.match(result.stdout, /"action":"key","key":"Enter"/u);
    assert.doesNotMatch(result.stdout, /mcp-stdio/u);
    assert.match(result.stdout, /steps\[\]\.input/u);
    assert.match(result.stdout, /page\.view/u);
  });

  void it('explains how to get a view when a tab ID is used for input', async () => {
    for (const command of [
      'click',
      'write',
      'scroll',
      'press-key',
      'run-steps',
    ]) {
      const result = await runCli([command, '123']);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /see <tab>.*view from the image/u);
      assert.doesNotMatch(result.stderr, /invalid_format|UUID/u);
    }
  });

  void it('rejects invalid key names and ordering before contacting the extension', async () => {
    const view = '00000000-0000-4000-8000-000000000001';
    for (const [args, explanation] of [
      [['press-key', view, '10', '20', 'private'], /supported key/u],
      [
        [
          'run-steps',
          view,
          '[{"action":"write","label":"Name","text":"private"},{"action":"key","key":"Tab"}]',
        ],
        /supported key/u,
      ],
      [
        ['run-steps', view, '[{"action":"key","key":"Enter"}]'],
        /key step follows/u,
      ],
      [
        [
          'run-steps',
          view,
          '[{"action":"click","label":"private"},{"action":"click","x":1,"y":2}]',
        ],
        /cannot follow a label/u,
      ],
    ] as const) {
      const result = await runCli(args);
      assert.equal(result.code, 1);
      assert.match(result.stderr, explanation);
      assert.doesNotMatch(result.stderr, /private|extension version/u);
    }
  });

  void it('explains malformed batches before contacting Chrome without echoing input', async () => {
    const view = '00000000-0000-4000-8000-000000000001';
    for (const raw of [
      '[{"type":"write","text":"private"}]',
      '[private',
      '[]',
      '{}',
    ]) {
      const result = await runCli(['run-steps', view, raw]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /"action" field/u);
      assert.doesNotMatch(result.stderr, /private|extension version/u);
      assert.equal(result.stdout, '');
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
