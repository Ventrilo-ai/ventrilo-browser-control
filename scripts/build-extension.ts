import { createHash } from 'node:crypto';
import {
  access,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { build, type BuildOptions } from 'esbuild';
import { z } from 'zod';

import {
  buildDeterministicZip,
  type ArchiveEntry,
} from './deterministic-zip.ts';
import {
  communityKey,
  customTarget,
  extensionDefines,
  localKey,
  localLoopbackOrigin,
  localTarget,
  onboardingTarget,
  productionTarget,
  releaseTarget,
  type ExtensionTarget,
} from './extension-defines.ts';
import { extensionIconFiles, iconPaths } from './render-icons.ts';
import { walkRegularFiles } from './walk-dir.ts';

export const ownershipMarker = '.ventrilo-extension-out';

const contentScriptEntrySchema = z.looseObject({
  matches: z.array(z.string()),
  exclude_matches: z.array(z.string()).optional(),
  exclude_globs: z.array(z.string()).optional(),
});

const baseManifestSchema = z.looseObject({
  name: z.string(),
  permissions: z.array(z.string()),
  optional_permissions: z.array(z.string()).optional(),
  action: z.looseObject({}),
  content_scripts: z.array(contentScriptEntrySchema),
});

type BaseManifest = z.infer<typeof baseManifestSchema>;

export interface BuildExtensionOptions {
  readonly target: ExtensionTarget;
  readonly output: string;
  readonly label?: string;
  readonly skipMonitor?: boolean;
  readonly storeZip?: string;
  readonly checksums?: string;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function prepareOutputDir(output: string): Promise<void> {
  const resolved = path.resolve(output);
  const distRoot = path.resolve('dist');
  const insideDist =
    resolved === distRoot || resolved.startsWith(`${distRoot}${path.sep}`);
  if (!insideDist && (await pathExists(resolved))) {
    const entries = await readdir(resolved);
    const hasMarker = entries.includes(ownershipMarker);
    if (entries.length > 0 && !hasMarker)
      throw new Error(
        `Refusing to overwrite non-empty output directory without ${ownershipMarker}: ${output}`,
      );
  }
  await rm(resolved, { recursive: true, force: true });
  await mkdir(path.join(resolved, 'dom-capture'), { recursive: true });
  await mkdir(path.join(resolved, 'assets'), { recursive: true });
  if (!insideDist)
    await writeFile(path.join(resolved, ownershipMarker), 'ventrilo\n');
}

async function collectFiles(rootDir: string): Promise<ArchiveEntry[]> {
  const files = await walkRegularFiles(rootDir, {
    label: 'extension output',
    skipRootFiles: new Set([ownershipMarker]),
  });
  const entries: ArchiveEntry[] = [];
  for (const file of files) {
    entries.push({ name: file.rel, data: await readFile(file.full) });
  }
  return entries;
}

function compareNames(left: ArchiveEntry, right: ArchiveEntry): number {
  if (left.name < right.name) return -1;
  if (left.name > right.name) return 1;
  return 0;
}

function formatChecksums(entries: readonly ArchiveEntry[]): string {
  const sorted = [...entries].sort(compareNames);
  const lines = sorted.map((entry) => {
    const digest = createHash('sha256').update(entry.data).digest('hex');
    return `${digest}  ${entry.name}`;
  });
  return `${lines.join('\n')}\n`;
}

function contentScriptExclusions(serverOrigin: string): {
  readonly exclude_matches?: readonly string[];
  readonly exclude_globs?: readonly string[];
} {
  const parsed = new URL(serverOrigin);
  if (parsed.port !== '') {
    return { exclude_globs: [`${parsed.origin}/*`] };
  }
  if (parsed.protocol === 'https:') {
    return {
      exclude_matches: [
        `https://${parsed.hostname}/*`,
        `http://${parsed.hostname}/*`,
      ],
    };
  }
  return { exclude_matches: [`${parsed.origin}/*`] };
}

function buildManifestObject(
  baseManifest: BaseManifest,
  target: ExtensionTarget,
  label: string | undefined,
  includeKey: boolean,
): Record<string, unknown> {
  const icons = iconPaths('icon');
  const disconnected = iconPaths('toolbar-disconnected');
  const socketOrigin = target.serverOrigin.replace(/^http/u, 'ws');
  const exclusions = contentScriptExclusions(target.serverOrigin);
  const contentScripts = baseManifest.content_scripts.map((entry) => ({
    ...entry,
    ...(exclusions.exclude_matches === undefined
      ? {}
      : {
          exclude_matches: [
            ...new Set([
              ...(entry.exclude_matches ?? []),
              ...exclusions.exclude_matches,
            ]),
          ],
        }),
    ...(exclusions.exclude_globs === undefined
      ? {}
      : {
          exclude_globs: [
            ...new Set([
              ...(entry.exclude_globs ?? []),
              ...exclusions.exclude_globs,
            ]),
          ],
        }),
  }));
  const isLocalCliBuild = target.serverOrigin === localLoopbackOrigin;
  const basePermissions = baseManifest.permissions.filter(
    (perm) => perm !== 'nativeMessaging',
  );
  const baseOptional = (baseManifest.optional_permissions ?? []).filter(
    (perm) => perm !== 'nativeMessaging',
  );
  const permissions = isLocalCliBuild
    ? [...basePermissions, 'nativeMessaging']
    : basePermissions;
  const optionalPermissions = isLocalCliBuild
    ? baseOptional
    : [...baseOptional, 'nativeMessaging'];
  const manifestRest: Record<string, unknown> = { ...baseManifest };
  Reflect.deleteProperty(manifestRest, 'optional_permissions');
  const manifest: Record<string, unknown> = {
    ...manifestRest,
    permissions,
    ...(optionalPermissions.length > 0
      ? { optional_permissions: optionalPermissions }
      : {}),
    name:
      label === undefined
        ? baseManifest.name
        : `${baseManifest.name} (${label})`,
    icons,
    action: { ...baseManifest.action, default_icon: disconnected },
    content_scripts: contentScripts,
    ...(includeKey ? { key: target.key } : {}),
    externally_connectable: { matches: [`${target.serverOrigin}/*`] },
    content_security_policy: {
      extension_pages: `script-src 'self'; object-src 'none'; connect-src http: https: data: ${socketOrigin}; img-src 'self' blob: data:`,
      // The renderer page loads its own script and the snapshot image.
      // `style-src-attr 'unsafe-inline'` prevents Blink from raising a CSP
      // violation (with synchronous V8 stack capture) for every inline style
      // attribute parsed inside `DOMParser().parseFromString` while keeping
      // `<style>` blocks, external styles, and all network fetches blocked by
      // `default-src 'none'` and `img-src data:`.
      sandbox:
        "sandbox allow-scripts; default-src 'none'; script-src 'self'; img-src data:; style-src-attr 'unsafe-inline'",
    },
  };
  return manifest;
}

async function buildMonitorAssets(
  define: Record<string, string>,
): Promise<void> {
  await rm('dist/monitor', { recursive: true, force: true });
  await mkdir('dist/monitor', { recursive: true });
  const monitorBuild = {
    entryPoints: ['extension/agents/page.tsx'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2024',
    minifySyntax: true,
  } satisfies BuildOptions;
  await build({
    ...monitorBuild,
    outdir: 'dist/monitor',
    define: { ...define, VENTRILO_EMBEDDED: 'false' },
  });
  await build({
    ...monitorBuild,
    entryPoints: {
      browser: 'src/sign-in/browser-page.ts',
      'browser-uninstall': 'src/sign-in/browser-uninstall-page.ts',
      'local-cli': 'src/sign-in/local-cli-page.ts',
    },
    outdir: 'dist/setup',
    outExtension: { '.js': '.js.txt' },
    minify: true,
  });
  const app = await build({
    ...monitorBuild,
    outfile: 'page.js',
    write: false,
    minify: true,
    define: { ...define, VENTRILO_EMBEDDED: 'true' },
  });
  const appJs = app.outputFiles.find(
    (file) => path.basename(file.path) === 'page.js',
  )?.text;
  if (appJs === undefined)
    throw new Error('The monitor app build did not produce JavaScript.');
  const html = await readFile('extension/agents/index.html', 'utf8');
  const tokens = await readFile('ui/tokens.css', 'utf8');
  // Inter travels inside the monitor CSS: the ChatGPT app may load no font files.
  const interWeights = { Regular: 400, Medium: 500, SemiBold: 600 };
  const fontFaces = await Promise.all(
    Object.entries(interWeights).map(async ([name, weight]) => {
      const font = await readFile(
        `src/sign-in/assets/Inter-${name}.woff2`,
        'base64',
      );
      return `@font-face{font-family:Inter;font-style:normal;font-weight:${String(weight)};font-display:swap;src:url(data:font/woff2;base64,${font}) format("woff2")}`;
    }),
  );
  const interLicense = await readFile(
    'src/sign-in/assets/Inter-LICENSE.txt',
    'utf8',
  );
  // Inline the first-party app marks for both hosted and offline embedded Monitor.
  const monitorStyle = await build({
    entryPoints: ['extension/agents/page.css'],
    bundle: true,
    loader: { '.svg': 'dataurl', '.png': 'dataurl' },
    write: false,
  });
  const stylesheet = monitorStyle.outputFiles[0]?.text;
  if (!stylesheet) throw new Error('The Monitor build did not produce CSS.');
  const css = `/*\n${interLicense}*/\n${fontFaces.join('\n')}\n${tokens}\n${stylesheet}`;
  // Callback replacements preserve literal dollar sequences in bundled code.
  const appHtml = html
    .replace(
      '<link rel="stylesheet" href="page.css" />',
      () =>
        `<style>${css.replace(/<\/style/giu, (match) => `<\\/${match.slice(2)}`)}</style>`,
    )
    .replace(
      '<script type="module" src="page.js"></script>',
      () =>
        `<script type="module">${appJs.replace(/<\/script/giu, (match) => `<\\/${match.slice(2)}`)}</script>`,
    );
  await writeFile('dist/monitor/app.html.txt', appHtml);
  await copyFile('extension/agents/index.html', 'dist/monitor/index.html');
  await writeFile('dist/monitor/page.css', css);
  await writeFile('dist/setup/tokens.css.txt', tokens);
  await copyFile('ui/local-cli.css', 'dist/setup/local-cli.css.txt');
  for (const name of ['index.html', 'page.js', 'page.css'])
    await copyFile(`dist/monitor/${name}`, `dist/monitor/${name}.txt`);
}

export async function buildExtension(
  options: BuildExtensionOptions,
): Promise<void> {
  const { target, output, label, skipMonitor, storeZip, checksums } = options;
  const define = await extensionDefines(target);
  const toolbarIcons = {
    connected: iconPaths('toolbar-connected'),
    disconnected: iconPaths('toolbar-disconnected'),
  };

  await prepareOutputDir(output);
  await build({
    entryPoints: [
      'extension/service-worker.ts',
      'extension/dom-capture/offscreen.ts',
      'extension/maintenance.ts',
      'extension/local-cli.ts',
    ],
    outbase: 'extension',
    outdir: output,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome142',
    // The store allows minification but not obfuscation. Functions Chrome injects
    // by their source text stay self-contained, so renaming inside them is safe.
    minify: true,
    define: { ...define, VENTRILO_TOOLBAR_ICONS: JSON.stringify(toolbarIcons) },
  });
  await build({
    entryPoints: ['extension/local-cli.css'],
    outfile: path.join(output, 'local-cli.css'),
    bundle: true,
    minify: true,
  });
  // PDF.js uses @licstart, which esbuild does not retain when minifying.
  const pdfNotice = 'PDF.js (pdfjs-dist) — Copyright 2024 Mozilla Foundation';
  const pdfChanges =
    'Bundled and minified by Ventrilo with timer-based frame scheduling.';
  // Hidden tabs suspend animation frames. Only the PDF bundle schedules
  // display-intent rendering via timers. Never change the page's own globals.
  await build({
    entryPoints: ['extension/dom-capture/pdf.ts'],
    banner: {
      js: `/*! ${pdfNotice}. Apache-2.0. ${pdfChanges} See THIRD_PARTY_NOTICES.txt. */`,
    },
    outbase: 'extension',
    outdir: output,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome142',
    minify: true,
    define: {
      ...define,
      'window.requestAnimationFrame': 'window.setTimeout',
      'window.cancelAnimationFrame': 'window.clearTimeout',
    },
  });
  await build({
    entryPoints: [
      'extension/dom-capture/bootstrap.ts',
      'extension/dom-capture/load-recorder.ts',
      'extension/dom-capture/live-overlay-page.ts',
      'extension/dom-capture/page-entry.ts',
      'extension/dom-capture/snapshot.ts',
      // A classic script: the sandboxed renderer page has an opaque origin.
      'extension/dom-capture/renderer.ts',
    ],
    outbase: 'extension',
    outdir: output,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome142',
    minify: true,
    define,
  });

  await Promise.all(
    extensionIconFiles.map((relPath) =>
      copyFile(path.join('extension', relPath), path.join(output, relPath)),
    ),
  );
  await copyFile(
    'extension/maintenance.html',
    path.join(output, 'maintenance.html'),
  );
  await copyFile(
    'extension/local-cli.html',
    path.join(output, 'local-cli.html'),
  );
  for (const page of ['offscreen.html', 'renderer.html'])
    await copyFile(
      path.join('extension/dom-capture', page),
      path.join(output, 'dom-capture', page),
    );

  // Include the same notices in unpacked, self-hosted and store builds.
  const notices = [
    pdfNotice,
    pdfChanges,
    await readFile('node_modules/pdfjs-dist/LICENSE', 'utf8'),
    'Zod (zod)',
    await readFile('node_modules/zod/LICENSE', 'utf8'),
  ];
  await copyFile('LICENSE', path.join(output, 'LICENSE'));
  await copyFile('NOTICE', path.join(output, 'NOTICE'));
  await writeFile(
    path.join(output, 'THIRD_PARTY_NOTICES.txt'),
    notices.join('\n\n'),
  );

  // The key and the entries naming the Worker follow the same target as the code.
  const baseManifest = baseManifestSchema.parse(
    JSON.parse(await readFile('extension/manifest.json', 'utf8')),
  );
  const unpackedManifest = buildManifestObject(
    baseManifest,
    target,
    label,
    true,
  );
  await writeFile(
    path.join(output, 'manifest.json'),
    `${JSON.stringify(unpackedManifest, null, 2)}\n`,
  );

  if (storeZip !== undefined || checksums !== undefined) {
    const unpackedEntries = await collectFiles(output);
    if (storeZip !== undefined) {
      // Chrome Web Store omits `key` from manifest.json and proves item identity in CRX3 headers.
      const storeManifest = buildManifestObject(
        baseManifest,
        target,
        label,
        false,
      );
      const storeManifestBytes = Buffer.from(
        `${JSON.stringify(storeManifest, null, 2)}\n`,
        'utf8',
      );
      const storeEntries = unpackedEntries.map((entry) =>
        entry.name === 'manifest.json'
          ? { name: entry.name, data: storeManifestBytes }
          : entry,
      );
      await mkdir(path.dirname(path.resolve(storeZip)), { recursive: true });
      await writeFile(storeZip, buildDeterministicZip(storeEntries));
      if (checksums !== undefined) {
        await mkdir(path.dirname(path.resolve(checksums)), { recursive: true });
        await writeFile(checksums, formatChecksums(storeEntries));
      }
    } else if (checksums !== undefined) {
      await mkdir(path.dirname(path.resolve(checksums)), { recursive: true });
      await writeFile(checksums, formatChecksums(unpackedEntries));
    }
  }

  if (skipMonitor !== true) await buildMonitorAssets(define);
}

function resolveKeyArg(keyArg: string | undefined): string {
  if (keyArg === undefined || keyArg === 'community') return communityKey;
  if (keyArg === 'local') return localKey;
  if (keyArg === 'production') return productionTarget.key;
  return keyArg;
}

function resolveCliOptions(): BuildExtensionOptions {
  const { values } = parseArgs({
    options: {
      environment: { type: 'string' },
      onboarding: { type: 'boolean' },
      local: { type: 'boolean' },
      origin: { type: 'string' },
      key: { type: 'string' },
      label: { type: 'string' },
      out: { type: 'string' },
      'skip-monitor': { type: 'boolean' },
      'store-zip': { type: 'string' },
      checksums: { type: 'string' },
    },
  });
  const { environment, onboarding, local, origin } = values;
  const selected = [
    environment !== undefined,
    onboarding === true,
    local === true,
    origin !== undefined,
  ];
  if (selected.filter(Boolean).length > 1)
    throw new Error('Choose one extension target.');

  let target: ExtensionTarget;
  let defaultLabel: string | undefined;
  let defaultOutput: string;
  if (onboarding === true) {
    target = onboardingTarget;
    defaultOutput = 'dist/onboarding/extension';
  } else if (local === true) {
    target = localTarget;
    defaultLabel = 'local';
    defaultOutput = 'dist/extension-local';
  } else if (origin !== undefined) {
    target = customTarget(origin, resolveKeyArg(values.key));
    defaultLabel = 'self-hosted';
    defaultOutput = 'dist/extension-custom';
  } else {
    const envName = environment ?? 'production';
    target = releaseTarget(envName);
    defaultLabel = envName === 'production' ? undefined : envName;
    defaultOutput =
      defaultLabel === undefined
        ? 'dist/extension'
        : `dist/extension-${defaultLabel}`;
  }

  const label = values.label ?? defaultLabel;
  return {
    target,
    output: values.out ?? defaultOutput,
    ...(label === undefined ? {} : { label }),
    skipMonitor: values['skip-monitor'] === true,
    ...(values['store-zip'] === undefined
      ? {}
      : { storeZip: values['store-zip'] }),
    ...(values.checksums === undefined ? {} : { checksums: values.checksums }),
  };
}

if (import.meta.main) {
  await buildExtension(resolveCliOptions());
}
