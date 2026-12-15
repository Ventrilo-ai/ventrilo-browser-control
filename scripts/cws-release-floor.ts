import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { z } from 'zod';

/**
 * Owns the CI Chrome Web Store release-floor policy (`verify-cws.yml`), keeping
 * repository-specific GitHub Release checks out of the user-facing CLI bundle.
 */

export interface CwsReleaseEntry {
  readonly tagName: string;
  readonly draft?: boolean;
  readonly prerelease?: boolean;
}

export type CwsReleaseFloorResult =
  | {
      readonly status: 'allowed';
      readonly servedVersion: string;
      readonly latestVersion: string;
      readonly previousVersion: string | null;
    }
  | {
      readonly status: 'pre-attestation';
      readonly servedVersion: string;
      readonly latestVersion: string | null;
    }
  | {
      readonly status: 'rejected';
      readonly servedVersion: string;
      readonly latestVersion: string | null;
      readonly previousVersion: string | null;
      readonly reason: string;
    };

const cwsVersionPattern = /^[0-9]+(?:\.[0-9]+){1,3}$/u;
const extReleaseTagPattern = /^ext-v([0-9]+(?:\.[0-9]+){1,3})$/u;
const preAttestationVersions: ReadonlySet<string> = new Set(['1.0.3', '1.0.4']);

const githubReleasePagesSchema = z.array(
  z.array(
    z.object({
      tag_name: z.string(),
      draft: z.boolean().default(false),
      prerelease: z.boolean().default(false),
    }),
  ),
);

/**
 * Validates JSON produced by `gh api --paginate --slurp repos/.../releases`
 * into typed release entries.
 */
export function parseGitHubReleasePages(
  rawJson: string,
): readonly CwsReleaseEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new Error('Invalid GitHub Releases JSON payload.', { cause: error });
  }
  const pages = githubReleasePagesSchema.parse(parsed);
  const releases: CwsReleaseEntry[] = [];
  for (const page of pages) {
    for (const item of page) {
      releases.push({
        tagName: item.tag_name,
        draft: item.draft,
        prerelease: item.prerelease,
      });
    }
  }
  return releases;
}

function parseExtensionVersionParts(
  version: string,
): readonly [bigint, bigint, bigint, bigint] {
  const segments = version.split('.');
  return [
    BigInt(segments[0] ?? '0'),
    BigInt(segments[1] ?? '0'),
    BigInt(segments[2] ?? '0'),
    BigInt(segments[3] ?? '0'),
  ];
}

function compareExtensionVersionsDesc(left: string, right: string): number {
  const leftParts = parseExtensionVersionParts(left);
  const rightParts = parseExtensionVersionParts(right);
  for (let index = 0; index < 4; index += 1) {
    const leftValue = leftParts[index] ?? 0n;
    const rightValue = rightParts[index] ?? 0n;
    if (leftValue > rightValue) return -1;
    if (leftValue < rightValue) return 1;
  }
  if (left > right) return -1;
  if (left < right) return 1;
  return 0;
}

/**
 * Verifies that the live served Chrome Web Store version matches either the
 * latest (`N`) or immediately previous (`N-1`) published `ext-v*` GitHub
 * release, catching old-version rollbacks while tolerating 1-7 day CWS review
 * lag. Pre-attestation versions (`1.0.3`/`1.0.4`) are permitted only until at
 * least two attested `ext-v*` releases exist.
 */
export function evaluateCwsReleaseFloor(
  servedVersion: string,
  releases: readonly CwsReleaseEntry[],
): CwsReleaseFloorResult {
  const uniqueVersions = new Set<string>();
  for (const release of releases) {
    if (release.draft === true || release.prerelease === true) continue;
    const match = extReleaseTagPattern.exec(release.tagName);
    const extracted = match?.[1];
    if (extracted !== undefined) uniqueVersions.add(extracted);
  }
  const sortedVersions = [...uniqueVersions].sort(compareExtensionVersionsDesc);
  const latestVersion = sortedVersions[0] ?? null;
  const previousVersion = sortedVersions[1] ?? null;

  if (!cwsVersionPattern.test(servedVersion)) {
    return {
      status: 'rejected',
      servedVersion,
      latestVersion,
      previousVersion,
      reason: `Invalid Chrome Web Store manifest version format: ${servedVersion}`,
    };
  }

  if (
    latestVersion !== null &&
    (servedVersion === latestVersion || servedVersion === previousVersion)
  ) {
    return {
      status: 'allowed',
      servedVersion,
      latestVersion,
      previousVersion,
    };
  }

  if (sortedVersions.length < 2 && preAttestationVersions.has(servedVersion)) {
    return {
      status: 'pre-attestation',
      servedVersion,
      latestVersion,
    };
  }

  const windowLabel = `latest=${latestVersion ?? 'none'}, previous=${previousVersion ?? 'none'}`;
  if (uniqueVersions.has(servedVersion)) {
    return {
      status: 'rejected',
      servedVersion,
      latestVersion,
      previousVersion,
      reason: `Served Chrome Web Store version ${servedVersion} is older than the allowed N / N-1 release floor (${windowLabel}).`,
    };
  }
  return {
    status: 'rejected',
    servedVersion,
    latestVersion,
    previousVersion,
    reason: `Missing published GitHub Release ext-v${servedVersion} for live Chrome Web Store build (${windowLabel}).`,
  };
}

export interface CwsReleaseFloorIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

const defaultIo: CwsReleaseFloorIo = {
  stdout: (line) => {
    console.log(line);
  },
  stderr: (line) => {
    console.error(line);
  },
};

export async function runCwsReleaseFloorCli(
  args: readonly string[] = process.argv.slice(2),
  io: CwsReleaseFloorIo = defaultIo,
): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      'served-version': { type: 'string' },
      'releases-file': { type: 'string' },
    },
  });
  const servedVersion = values['served-version'];
  const releasesFile = values['releases-file'];
  if (servedVersion === undefined || releasesFile === undefined) {
    io.stderr(
      '::error::Provide --served-version <version> and --releases-file <path>.',
    );
    return 1;
  }

  const rawJson = await readFile(releasesFile, 'utf8');
  const releases = parseGitHubReleasePages(rawJson);
  const verdict = evaluateCwsReleaseFloor(servedVersion, releases);

  switch (verdict.status) {
    case 'pre-attestation':
      io.stderr(
        `::notice::Live Chrome Web Store still serves pre-attestation release v${verdict.servedVersion}; skipping until attested ext-v* releases roll out.`,
      );
      io.stdout('pre-attestation');
      return 0;
    case 'rejected':
      io.stderr(`::error::${verdict.reason}`);
      return 1;
    case 'allowed': {
      const prevLabel =
        verdict.previousVersion === null
          ? 'none'
          : `v${verdict.previousVersion}`;
      io.stderr(
        `Release floor verified: served=v${verdict.servedVersion} (latest=v${verdict.latestVersion}, previous=${prevLabel})`,
      );
      io.stdout('allowed');
      return 0;
    }
  }
}

const isDirectEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntrypoint) {
  process.exitCode = await runCwsReleaseFloorCli();
}
