import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  access,
  chmod,
  copyFile,
  cp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { build } from 'esbuild';
import { z } from 'zod';

import { buildExtension, ownershipMarker } from './build-extension.ts';
import {
  extensionId,
  localLoopbackOrigin,
  localTarget,
} from './extension-defines.ts';
import { walkRegularFiles } from './walk-dir.ts';

const require = createRequire(import.meta.url);

export interface BuildCliPackageOptions {
  readonly outDir?: string | undefined;
  readonly packageName?: string | undefined;
  readonly version?: string | undefined;
  readonly reuseWorkerDir?: string | undefined;
}

export interface BuildCliPackageResult {
  readonly outDir: string;
  readonly packageName: string;
  readonly version: string;
  readonly miniflareVersion: string;
  readonly workerdCompatibilityDate: string;
  readonly extensionId: string;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function classifyWorkerModule(relPath: string): 'esm' | 'text' | 'data' {
  if (relPath.endsWith('.js') || relPath.endsWith('.mjs')) return 'esm';
  if (relPath.endsWith('.txt') || relPath.endsWith('.svg')) return 'text';
  return 'data';
}

function resolveWorkerdCompatibilityDate(): {
  readonly miniflareVersion: string;
  readonly workerdCompatibilityDate: string;
} {
  const miniflarePkgPath = require.resolve('miniflare/package.json');
  const miniflarePkg = z
    .object({ version: z.string().min(1) })
    .parse(require(miniflarePkgPath));
  const miniflareRequire = createRequire(miniflarePkgPath);
  const workerdMod = z
    .object({ compatibilityDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u) })
    .parse(miniflareRequire('workerd'));
  return {
    miniflareVersion: miniflarePkg.version,
    workerdCompatibilityDate: workerdMod.compatibilityDate,
  };
}

const REPO_URL_BASE = 'https://github.com/Ventrilo-ai/ventrilo-browser-control';

function rewriteReadmeLinksForNpm(markdown: string): string {
  return markdown.replace(
    /(\]\()([^)\s]+)(\))/gu,
    (_match, open: string, target: string, close: string) => {
      if (
        target.startsWith('http://') ||
        target.startsWith('https://') ||
        target.startsWith('mailto:') ||
        target.startsWith('#')
      )
        return `${open}${target}${close}`;
      const normalized = target.replace(/^\.\//u, '');
      const kind = normalized.endsWith('/') ? 'tree' : 'blob';
      return `${open}${REPO_URL_BASE}/${kind}/main/${normalized}${close}`;
    },
  );
}

export async function buildCliPackage(
  options: BuildCliPackageOptions = {},
): Promise<BuildCliPackageResult> {
  const outDir = path.resolve(options.outDir ?? 'dist/npm');
  const packageName = options.packageName ?? '@ventrilo-ai/browser-control';

  const wranglerConfig = z
    .object({
      compatibility_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
      compatibility_flags: z.array(z.string()).default([]),
    })
    .parse(JSON.parse(await readFile('wrangler.self-host.json', 'utf8')));

  const { miniflareVersion, workerdCompatibilityDate } =
    resolveWorkerdCompatibilityDate();
  if (workerdCompatibilityDate < wranglerConfig.compatibility_date) {
    throw new Error(
      `Installed workerd compatibilityDate (${workerdCompatibilityDate}) is older than wrangler.json (${wranglerConfig.compatibility_date}). Upgrade miniflare/workerd before building the CLI package.`,
    );
  }

  const extManifest = z
    .object({ version: z.string().min(1) })
    .parse(JSON.parse(await readFile('extension/manifest.json', 'utf8')));
  const version = options.version ?? extManifest.version;

  const workerWalkOptions = {
    label: 'package tree',
    skipRootFiles: new Set(['manifest.json']),
  } as const;
  const reusedWorkerSource =
    options.reuseWorkerDir === undefined
      ? undefined
      : path.resolve(options.reuseWorkerDir);
  if (reusedWorkerSource !== undefined) {
    await walkRegularFiles(reusedWorkerSource, workerWalkOptions);
  }

  await rm(outDir, { recursive: true, force: true });
  await mkdir(path.join(outDir, 'bin'), { recursive: true });
  await mkdir(path.join(outDir, 'worker'), { recursive: true });

  // 1. Build static local loopback extension (http://127.0.0.1:47821, localKey)
  //    and record per-file SHA-256 checksums for setup/start verification.
  const extensionDir = path.join(outDir, 'extension');
  await buildExtension({
    target: localTarget,
    output: extensionDir,
    label: 'Local',
  });
  const extFiles = await walkRegularFiles(extensionDir, {
    label: 'package tree',
    skipRootFiles: new Set([ownershipMarker]),
  });
  const fileHashes: Record<string, string> = {};
  for (const file of extFiles) {
    const bytes = await readFile(file.full);
    fileHashes[file.rel] = createHash('sha256').update(bytes).digest('hex');
  }
  const localExtId = extensionId(localTarget.key);
  await writeFile(
    path.join(outDir, 'extension-manifest.json'),
    `${JSON.stringify(
      {
        packageName,
        packageVersion: version,
        extensionVersion: extManifest.version,
        extensionId: localExtId,
        serverOrigin: localLoopbackOrigin,
        files: fileHashes,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  // 2. Populate complete Worker module graph into dist/npm/worker/.
  const workerDir = path.join(outDir, 'worker');
  if (reusedWorkerSource !== undefined) {
    await cp(reusedWorkerSource, workerDir, {
      recursive: true,
    });
  } else {
    const wranglerCli = fileURLToPath(import.meta.resolve('wrangler'));
    execFileSync(
      process.execPath,
      [
        wranglerCli,
        'deploy',
        '--dry-run',
        '--config',
        'wrangler.self-host.json',
        '--outdir',
        workerDir,
      ],
      {
        stdio: 'inherit',
        env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
      },
    );
  }
  // Wrangler's source maps contain build paths and embedded sources. Clean
  // only the staging copy, before hashing it or including worker/ in npm.
  const staged = await walkRegularFiles(workerDir, workerWalkOptions);
  for (const file of staged) {
    if (file.rel.endsWith('.map')) {
      await rm(file.full);
    } else if (classifyWorkerModule(file.rel) === 'esm') {
      const source = await readFile(file.full, 'utf8');
      const clean = source.replace(
        /(?<=\n)\/\/[#@] sourceMappingURL=[^\r\n]*(?:\r?\n)?$/u,
        '',
      );
      if (clean !== source) await writeFile(file.full, clean);
    }
  }
  const workerFiles = staged.filter((file) => !file.rel.endsWith('.map'));
  if (!workerFiles.some((file) => file.rel === 'main.js'))
    throw new Error(`Worker bundle missing main.js in ${workerDir}`);
  const workerModules = await Promise.all(
    workerFiles.map(async (file) => {
      const bytes = await readFile(file.full);
      return {
        type: classifyWorkerModule(file.rel),
        path: file.rel,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    }),
  );
  const workerManifest = {
    mainModule: 'main.js',
    compatibilityDate: wranglerConfig.compatibility_date,
    compatibilityFlags: wranglerConfig.compatibility_flags,
    extensionOrigin: `chrome-extension://${localExtId}`,
    modules: workerModules,
  };
  await writeFile(
    path.join(workerDir, 'manifest.json'),
    `${JSON.stringify(workerManifest, null, 2)}\n`,
    'utf8',
  );

  // 3. Bundle CLI entrypoint into standalone ESM JS (miniflare stays external).
  const binPath = path.join(outDir, 'bin', 'ventrilo.js');
  await build({
    entryPoints: ['cli/index.ts'],
    outfile: binPath,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    external: ['miniflare'],
    sourcemap: false,
  });
  if (process.platform !== 'win32') await chmod(binPath, 0o755);

  // 4. Copy docs/license files when present.
  const filesAllowlist = [
    'bin/',
    'worker/',
    'extension/',
    'extension-manifest.json',
  ];
  for (const doc of ['LICENSE', 'NOTICE', 'README.md']) {
    if (await pathExists(doc)) {
      if (doc === 'README.md') {
        const readme = await readFile(doc, 'utf8');
        await writeFile(
          path.join(outDir, doc),
          rewriteReadmeLinksForNpm(readme),
          'utf8',
        );
      } else {
        await copyFile(doc, path.join(outDir, doc));
      }
      filesAllowlist.push(doc);
    }
  }

  // 5. Emit publishable dist/npm/package.json.
  const packageJson = {
    name: packageName,
    mcpName: 'ai.ventrilo/browser-control',
    version,
    description:
      'Local CLI, Native Messaging host, Worker runtime, and Chrome extension for Ventrilo Browser Control MCP.',
    keywords: [
      'mcp',
      'mcp-server',
      'chrome',
      'browser-automation',
      'ai-agents',
      'claude',
      'codex',
      'cloudflare-workers',
    ],
    license: 'Apache-2.0',
    type: 'module',
    engines: {
      node: '>=22.12.0',
    },
    bin: {
      'ventrilo-browser-control': './bin/ventrilo.js',
      ventrilo: './bin/ventrilo.js',
    },
    files: filesAllowlist,
    dependencies: {
      miniflare: miniflareVersion,
    },
    repository: {
      type: 'git',
      url: 'git+https://github.com/Ventrilo-ai/ventrilo-browser-control.git',
    },
    homepage: 'https://github.com/Ventrilo-ai/ventrilo-browser-control#readme',
    bugs: {
      url: 'https://github.com/Ventrilo-ai/ventrilo-browser-control/issues',
    },
  };
  await writeFile(
    path.join(outDir, 'package.json'),
    `${JSON.stringify(packageJson, null, 2)}\n`,
    'utf8',
  );

  return {
    outDir,
    packageName,
    version,
    miniflareVersion,
    workerdCompatibilityDate,
    extensionId: localExtId,
  };
}

async function runCli(): Promise<void> {
  const { values } = parseArgs({
    options: {
      out: { type: 'string' },
      'package-name': { type: 'string' },
      version: { type: 'string' },
      'reuse-worker': { type: 'string' },
    },
  });
  const result = await buildCliPackage({
    outDir: values.out,
    packageName: values['package-name'],
    version: values.version,
    reuseWorkerDir: values['reuse-worker'],
  });
  console.log(
    `Built ${result.packageName}@${result.version} in ${path.relative(process.cwd(), result.outDir)} (miniflare=${result.miniflareVersion}, workerd=${result.workerdCompatibilityDate}, ext=${result.extensionId})`,
  );
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  await runCli();
}
