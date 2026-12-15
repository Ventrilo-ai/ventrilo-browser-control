import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  evaluateCwsReleaseFloor,
  parseGitHubReleasePages,
  runCwsReleaseFloorCli,
} from '../../scripts/cws-release-floor.ts';

void describe('Chrome Web Store N / N-1 release floor policy', () => {
  void it('enforces latest (N) and previous (N-1) releases with numeric sorting and pre-attestation sunset', () => {
    const releases = [
      { tagName: 'cli-v9.9.9', draft: false, prerelease: false },
      { tagName: 'ext-v1.0.5', draft: false, prerelease: false },
      { tagName: 'ext-v1.0.9', draft: false, prerelease: false },
      { tagName: 'ext-v1.0.10', draft: false, prerelease: false },
      { tagName: 'ext-v1.0.11', draft: true, prerelease: false },
      { tagName: 'ext-v1.0.12', draft: false, prerelease: true },
    ];

    assert.deepEqual(evaluateCwsReleaseFloor('1.0.10', releases), {
      status: 'allowed',
      servedVersion: '1.0.10',
      latestVersion: '1.0.10',
      previousVersion: '1.0.9',
    });
    assert.deepEqual(evaluateCwsReleaseFloor('1.0.9', releases), {
      status: 'allowed',
      servedVersion: '1.0.9',
      latestVersion: '1.0.10',
      previousVersion: '1.0.9',
    });

    const rollback = evaluateCwsReleaseFloor('1.0.5', releases);
    assert.equal(rollback.status, 'rejected');
    assert.match(rollback.reason, /older than the allowed N \/ N-1/u);

    const stalePreAttestation = evaluateCwsReleaseFloor('1.0.4', releases);
    assert.equal(stalePreAttestation.status, 'rejected');

    const singleAttested = [{ tagName: 'ext-v1.0.5' }];
    assert.deepEqual(evaluateCwsReleaseFloor('1.0.5', singleAttested), {
      status: 'allowed',
      servedVersion: '1.0.5',
      latestVersion: '1.0.5',
      previousVersion: null,
    });
    assert.deepEqual(evaluateCwsReleaseFloor('1.0.4', singleAttested), {
      status: 'pre-attestation',
      servedVersion: '1.0.4',
      latestVersion: '1.0.5',
    });
    assert.deepEqual(evaluateCwsReleaseFloor('1.0.3', singleAttested), {
      status: 'pre-attestation',
      servedVersion: '1.0.3',
      latestVersion: '1.0.5',
    });
    assert.deepEqual(evaluateCwsReleaseFloor('1.0.4', []), {
      status: 'pre-attestation',
      servedVersion: '1.0.4',
      latestVersion: null,
    });

    const twoAttested = [{ tagName: 'ext-v1.0.6' }, { tagName: 'ext-v1.0.5' }];
    for (const legacyVersion of ['1.0.4', '1.0.3']) {
      const sunset = evaluateCwsReleaseFloor(legacyVersion, twoAttested);
      assert.equal(sunset.status, 'rejected');
      assert.equal(sunset.latestVersion, '1.0.6');
      assert.equal(sunset.previousVersion, '1.0.5');
      assert.match(sunset.reason, /Missing published GitHub Release/u);
    }

    const unreleased = evaluateCwsReleaseFloor('1.0.11', releases);
    assert.equal(unreleased.status, 'rejected');
    assert.match(unreleased.reason, /Missing published GitHub Release/u);

    const malformed = evaluateCwsReleaseFloor('1.0.10-beta', releases);
    assert.equal(malformed.status, 'rejected');
    assert.match(
      malformed.reason,
      /Invalid Chrome Web Store manifest version/u,
    );
  });

  void it('validates paginated GitHub Releases JSON with zod and rejects malformed payloads', () => {
    const validPages = JSON.stringify([
      [
        {
          tag_name: 'ext-v1.0.6',
          draft: false,
          prerelease: false,
          html_url: 'https://github.com/example/repo/releases/tag/ext-v1.0.6',
        },
      ],
      [{ tag_name: 'ext-v1.0.5' }],
    ]);
    assert.deepEqual(parseGitHubReleasePages(validPages), [
      { tagName: 'ext-v1.0.6', draft: false, prerelease: false },
      { tagName: 'ext-v1.0.5', draft: false, prerelease: false },
    ]);

    assert.throws(
      parseGitHubReleasePages.bind(undefined, '{not-json'),
      /Invalid GitHub Releases JSON/u,
    );
    assert.throws(
      parseGitHubReleasePages.bind(
        undefined,
        JSON.stringify({ message: 'err' }),
      ),
    );
    assert.throws(
      parseGitHubReleasePages.bind(
        undefined,
        JSON.stringify([[{ tag_name: 123 }]]),
      ),
    );
    assert.throws(
      parseGitHubReleasePages.bind(
        undefined,
        JSON.stringify([{ tag_name: 'ext-v1.0.5' }]),
      ),
    );
  });

  void it('emits status lines and exit codes through the typed CLI entrypoint', async () => {
    const runCaptured = async (
      args: readonly string[],
    ): Promise<{
      readonly code: number;
      readonly stdout: readonly string[];
      readonly stderr: string;
    }> => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runCwsReleaseFloorCli(args, {
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      });
      return { code, stdout, stderr: stderr.join('\n') };
    };

    const missing = await runCaptured([]);
    assert.equal(missing.code, 1);
    assert.deepEqual(missing.stdout, []);
    assert.match(
      missing.stderr,
      /Provide --served-version <version> and --releases-file <path>/u,
    );

    const dir = await mkdtemp(path.join(tmpdir(), 'ventrilo-cws-floor-'));
    try {
      const releasesPath = path.join(dir, 'releases.json');
      await writeFile(
        releasesPath,
        JSON.stringify([
          [
            { tag_name: 'ext-v1.0.7', draft: false, prerelease: false },
            { tag_name: 'ext-v1.0.6', draft: false, prerelease: false },
            { tag_name: 'ext-v1.0.5', draft: false, prerelease: false },
          ],
        ]),
        'utf8',
      );

      const allowed = await runCaptured([
        '--served-version',
        '1.0.6',
        '--releases-file',
        releasesPath,
      ]);
      assert.equal(allowed.code, 0);
      assert.deepEqual(allowed.stdout, ['allowed']);
      assert.match(allowed.stderr, /latest=v1\.0\.7, previous=v1\.0\.6/u);

      const rejected = await runCaptured([
        '--served-version',
        '1.0.5',
        '--releases-file',
        releasesPath,
      ]);
      assert.equal(rejected.code, 1);
      assert.deepEqual(rejected.stdout, []);
      assert.match(rejected.stderr, /older than the allowed N \/ N-1/u);

      await writeFile(
        releasesPath,
        JSON.stringify([
          [{ tag_name: 'ext-v1.0.5', draft: false, prerelease: false }],
        ]),
        'utf8',
      );
      const single = await runCaptured([
        '--served-version',
        '1.0.5',
        '--releases-file',
        releasesPath,
      ]);
      assert.equal(single.code, 0);
      assert.deepEqual(single.stdout, ['allowed']);
      assert.match(single.stderr, /latest=v1\.0\.5, previous=none/u);

      await writeFile(releasesPath, JSON.stringify([[]]), 'utf8');
      const pre = await runCaptured([
        '--served-version',
        '1.0.4',
        '--releases-file',
        releasesPath,
      ]);
      assert.equal(pre.code, 0);
      assert.deepEqual(pre.stdout, ['pre-attestation']);
      assert.match(pre.stderr, /pre-attestation release v1\.0\.4/u);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
