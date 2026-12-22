import {
  access,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import {
  accessKeyFingerprint,
  generateAccessKey,
  parseAccessKey,
} from '../src/sign-in/access-key.ts';
import {
  extensionVersionFile,
  localOrigin,
  npxCommand,
  openExternalDirectory,
  quoteShellPath,
  ownershipMarker,
  readPackagedExtensionManifest,
  readPackageMeta,
  resolvePackageRoot,
  resolveVentriloPaths,
  verifyExtensionDirectory,
  writeOwnerOnlyFile,
} from './paths.ts';

export interface SetupOptions {
  readonly homeDir?: string | undefined;
  readonly packageRoot?: string | undefined;
  readonly extensionDir?: string | undefined;
  readonly open?: boolean | undefined;
  readonly rotateKey?: boolean | undefined;
}

export interface SetupResult {
  readonly homeDir: string;
  readonly extensionDir: string;
  readonly accessKeyPath: string;
  readonly keyFingerprint: string;
  readonly rotatedKey: boolean;
  readonly extensionId: string;
  readonly packageSpec: string;
  readonly customHome?: boolean | undefined;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function prepareExtensionTarget(dir: string): Promise<void> {
  if (await exists(dir)) {
    const entries = await readdir(dir);
    if (entries.length > 0 && !entries.includes(ownershipMarker)) {
      throw new Error(
        `Refusing to overwrite non-empty directory without ${ownershipMarker}: ${dir}`,
      );
    }
    await rm(dir, { recursive: true, force: true });
  }
  await mkdir(dir, { recursive: true });
}

async function loadValidKey(path: string): Promise<string | null> {
  try {
    return parseAccessKey(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

export async function runSetup(
  options: SetupOptions = {},
): Promise<SetupResult> {
  const paths = resolveVentriloPaths(options.homeDir);
  const packageRoot = resolve(options.packageRoot ?? resolvePackageRoot());
  const extensionDir = resolve(options.extensionDir ?? paths.extensionDir);

  await mkdir(paths.homeDir, { recursive: true, mode: 0o700 });

  const pkg = await readPackageMeta(packageRoot);
  const { manifest, manifestHash } =
    await readPackagedExtensionManifest(packageRoot);

  // Verify the packaged static extension integrity before extracting it.
  const packagedExtensionDir = join(packageRoot, 'extension');
  const sourceCheck = await verifyExtensionDirectory(
    packagedExtensionDir,
    manifest,
  );
  if (!sourceCheck.ok) {
    throw new Error(
      `Packaged extension integrity check failed: ${sourceCheck.reason}`,
    );
  }

  await prepareExtensionTarget(extensionDir);
  for (const rel of Object.keys(manifest.files).sort()) {
    const src = join(packagedExtensionDir, ...rel.split('/'));
    const dest = join(extensionDir, ...rel.split('/'));
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(src, dest);
  }
  await writeFile(join(extensionDir, ownershipMarker), 'ventrilo-extension\n');
  await writeFile(
    join(extensionDir, extensionVersionFile),
    `${JSON.stringify(
      {
        packageVersion: manifest.packageVersion,
        extensionVersion: manifest.extensionVersion,
        extensionId: manifest.extensionId,
        manifestHash,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  // Verify extracted tree matches manifest.
  const extractedCheck = await verifyExtensionDirectory(extensionDir, manifest);
  if (!extractedCheck.ok) {
    throw new Error(
      `Extracted extension verification failed: ${extractedCheck.reason}`,
    );
  }

  const existingKey =
    options.rotateKey === true ? null : await loadValidKey(paths.accessKeyPath);
  const accessKey = existingKey ?? generateAccessKey();
  const rotatedKey = existingKey === null;
  if (rotatedKey) {
    await writeOwnerOnlyFile(paths.accessKeyPath, `${accessKey}\n`);
  }

  if (options.open === true) {
    await openExternalDirectory(extensionDir);
  }

  const packageSpec = `${pkg.name}@${pkg.version}`;
  return {
    homeDir: paths.homeDir,
    extensionDir,
    accessKeyPath: paths.accessKeyPath,
    keyFingerprint: accessKeyFingerprint(accessKey),
    rotatedKey,
    extensionId: manifest.extensionId,
    packageSpec,
    ...(options.homeDir === undefined ? {} : { customHome: true }),
  };
}

export function formatSetupSummary(result: SetupResult): string {
  const homeArgs = result.customHome === true ? ['--home', result.homeDir] : [];
  const customExtension =
    result.extensionDir !== resolveVentriloPaths(result.homeDir).extensionDir;
  const extensionArgs = customExtension
    ? ['--extension-dir', result.extensionDir]
    : [];
  const extensionFlag = customExtension
    ? ` --extension-dir ${quoteShellPath(result.extensionDir)}`
    : '';
  const homeFlag =
    result.customHome === true
      ? ` --home ${quoteShellPath(result.homeDir)}`
      : '';
  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        ventrilo: {
          command: npxCommand,
          args: [
            '-y',
            result.packageSpec,
            'mcp-stdio',
            ...homeArgs,
            ...extensionArgs,
          ],
        },
      },
    },
    null,
    2,
  );
  return [
    'Ventrilo Browser Control local setup complete.',
    `  Extension dir: ${result.extensionDir}`,
    `  Extension ID:  ${result.extensionId}`,
    `  Access key:    ${result.accessKeyPath} (${result.rotatedKey ? 'generated' : 'preserved'}, fp: ${result.keyFingerprint.slice(0, 12)}…)`,
    `  Local origin:  ${localOrigin}`,
    '',
    'Next steps:',
    '  1. Start the local server and leave this terminal open.',
    `     ${npxCommand} -y ${result.packageSpec} start${homeFlag}${extensionFlag}`,
    '  2. In chrome://extensions, disable any other Ventrilo build in this profile.',
    '     Turn on Developer mode, select Load unpacked and choose this folder.',
    '     Already loaded this folder? Click Reload on the extension, even after restarting Chrome.',
    `     ${result.extensionDir}`,
    '  3. In a second terminal, pair Chrome (one-time link valid for 60 seconds).',
    `     ${npxCommand} -y ${result.packageSpec} pair${homeFlag}`,
    '     For a different Chrome profile, add --no-open and open the link there.',
    '  4. In Monitor, select Connect this browser and confirm on the next page.',
    '  5. Configure a local MCP client below and approve its OAuth prompt.',
    '     Ask the client to list connected browsers. CLI tabs and status use a separate bridge.',
    '',
    'Pinned MCP client config (Claude Desktop / Cursor / Windsurf / stdio hosts):',
    mcpSnippet,
    '',
    `For HTTP MCP clients, point at ${localOrigin}/mcp (OAuth 2.1).`,
  ].join('\n');
}
