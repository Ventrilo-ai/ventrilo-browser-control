import { readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import { walkRegularFiles } from './walk-dir.ts';

export interface HygieneRule {
  readonly name: string;
  readonly pattern: RegExp;
}

export const defaultHygieneRules: readonly HygieneRule[] = [
  { name: 'posthog-token', pattern: /\bphc_[A-Za-z0-9]{20,}\b/u },
  { name: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/u },
  {
    name: 'ventrilo-access-key',
    pattern: /\bvnt_sk_[A-Za-z0-9_-]{43}_[A-Za-z0-9_-]{8}(?![A-Za-z0-9_-])/u,
  },
  {
    name: 'pem-private-key',
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/u,
  },
  {
    name: 'github-token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/u,
  },
  { name: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/u },
  {
    name: 'cloudflare-api-token',
    pattern:
      /\b(?:cf[au]t_[A-Za-z0-9_-]{32,}|(?:CLOUDFLARE|CF)_API_TOKEN\s*[:=]\s*['"]?(?!<|\$\{|\$\(|your[-_]|example|placeholder|redacted|xxx)[A-Za-z0-9_-]{32,})(?![A-Za-z0-9_-])/iu,
  },
  {
    name: 'internal-firebase-project',
    pattern: /\bjetpack-(?:development|staging|production)(?:-[a-z0-9]+)?\b/iu,
  },
  { name: 'private-openai-app-id', pattern: /\basdk_app_[A-Za-z0-9_-]+\b/u },
  { name: 'linear-ticket-id', pattern: /\bENG-\d+\b/u },
  { name: 'linear-url', pattern: /\blinear\.app\/[a-z0-9_-]+\/issue\b/iu },
  {
    name: 'non-support-ventrilo-email',
    pattern: /\b(?!support@)[A-Za-z0-9._%+-]+@ventrilo\.ai\b/iu,
  },
  {
    name: 'internal-env-hostname',
    pattern:
      /\b(?!mcp-diagnostics\.)(?:mcp|chat|auth)-[a-z0-9]+\.ventrilo\.ai\b/iu,
  },
  { name: 'unreplaced-legal-placeholder', pattern: /\[LEGAL ENTITY\]/u },
];

const skippedDirs: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'dist',
  '.wrangler',
  'output',
]);

// Tracked in-repo symlink so Claude Code shares `.agents/skills` (which is scanned directly).
const allowedRepoSymlinks: ReadonlyMap<string, string> = new Map([
  ['.claude/skills', '../.agents/skills'],
]);

const binaryExtensions: ReadonlySet<string> = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.woff2',
  '.woff',
  '.ttf',
  '.ico',
  '.zip',
  '.crx',
  '.gz',
  '.pdf',
]);

const allowlistedPaths: ReadonlySet<string> = new Set([
  'tests/sign-in/test-certificate.ts',
  'scripts/check-public-hygiene.ts',
  'tests/tooling/public-hygiene.test.ts',
]);

export interface HygieneFinding {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly match: string;
}

export interface ScanHygieneOptions {
  readonly rootDir: string;
  readonly extraForbiddenLiterals?: readonly string[];
  readonly allowlist?: ReadonlySet<string>;
}

async function isAllowedRepoSymlink(
  relPath: string,
  fullPath: string,
): Promise<boolean> {
  const expectedTarget = allowedRepoSymlinks.get(relPath);
  if (expectedTarget === undefined) return false;
  const actualTarget = (await readlink(fullPath)).replaceAll('\\', '/');
  return actualTarget === expectedTarget;
}

function scanContent(
  relPath: string,
  content: string,
  extraLiterals: readonly string[],
): HygieneFinding[] {
  const findings: HygieneFinding[] = [];
  const lines = content.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const lineText = lines[index] ?? '';
    for (const rule of defaultHygieneRules) {
      const matched = rule.pattern.exec(lineText);
      if (matched !== null) {
        findings.push({
          file: relPath,
          line: index + 1,
          rule: rule.name,
          match: '[redacted]',
        });
      }
    }
    for (const literal of extraLiterals) {
      if (literal !== '' && lineText.includes(literal)) {
        findings.push({
          file: relPath,
          line: index + 1,
          rule: 'extra-forbidden-literal',
          match: '[redacted]',
        });
      }
    }
  }
  return findings;
}

export async function scanPublicHygiene(
  options: ScanHygieneOptions,
): Promise<readonly HygieneFinding[]> {
  const allowlist = options.allowlist ?? allowlistedPaths;
  const extraLiterals = options.extraForbiddenLiterals ?? [];
  const files = await walkRegularFiles(options.rootDir, {
    label: 'scanned tree',
    skipDirs: skippedDirs,
    allowSymlink: isAllowedRepoSymlink,
  });
  const findings: HygieneFinding[] = [];
  for (const { rel, full } of files) {
    if (allowlist.has(rel)) continue;
    if (binaryExtensions.has(path.extname(full).toLowerCase())) continue;
    const content = await readFile(full, 'utf8');
    findings.push(...scanContent(rel, content, extraLiterals));
  }
  return findings;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      dir: { type: 'string' },
      'extra-literals': { type: 'string' },
    },
  });
  const rootDir = path.resolve(values.dir ?? '.');
  let extraForbiddenLiterals: readonly string[] = [];
  if (values['extra-literals'] !== undefined) {
    extraForbiddenLiterals = z
      .array(z.string().min(1))
      .parse(JSON.parse(await readFile(values['extra-literals'], 'utf8')));
  }
  const findings = await scanPublicHygiene({
    rootDir,
    extraForbiddenLiterals,
  });
  if (findings.length > 0) {
    for (const finding of findings) {
      console.error(
        `${finding.file}:${String(finding.line)} [${finding.rule}] ${finding.match}`,
      );
    }
    process.exitCode = 1;
    return;
  }
  console.log(`Public hygiene check passed (${rootDir}).`);
}

if (import.meta.main) {
  await main();
}
