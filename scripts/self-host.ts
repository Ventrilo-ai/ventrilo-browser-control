import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import {
  accessKeyFingerprint,
  generateAccessKey,
  parseAccessKey,
} from '../src/sign-in/access-key.ts';
import { buildExtension } from './build-extension.ts';
import {
  communityKey,
  customTarget,
  extensionId,
} from './extension-defines.ts';

const wranglerTemplateSchema = z.looseObject({
  main: z.string().default('src/main.ts'),
  compatibility_date: z.string(),
  compatibility_flags: z.array(z.string()).optional(),
  observability: z.unknown().optional(),
  rules: z.array(z.unknown()).optional(),
  account_id: z.string().optional(),
  migrations: z.array(z.unknown()).optional(),
});

const varsFileSchema = z.record(z.string(), z.unknown());

export interface SelfHostOptions {
  readonly origin: string;
  readonly name?: string | undefined;
  readonly authMode?: 'access-key' | 'firebase' | undefined;
  readonly outDir?: string | undefined;
  readonly extensionKey?: string | undefined;
  readonly varsFile?: string | undefined;
  readonly baseConfig?: string | undefined;
  readonly rotateKey?: boolean | undefined;
  readonly skipExtension?: boolean | undefined;
  readonly observability?: boolean | undefined;
}

export interface SelfHostResult {
  readonly outDir: string;
  readonly configPath: string;
  readonly extensionDir: string;
  readonly extensionId: string;
  readonly accessKeyPath: string | null;
  readonly accessKey: string | null;
  readonly keyFingerprint: string | null;
  readonly rotated: boolean;
  readonly bridgeRoutingSecretPath: string | null;
}

function toPosixPath(value: string): string {
  return sep === '/' ? value : value.split(sep).join('/');
}

function validateHttpsOrigin(raw: string): URL {
  const origin = new URL(raw);
  if (origin.protocol !== 'https:' || origin.origin !== raw)
    throw new Error(
      `--origin must be an exact https origin without path, query, or trailing slash (got ${raw}).`,
    );
  return origin;
}

async function writeSecretFile(
  filePath: string,
  content: string,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  if (process.platform === 'win32') {
    await writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 });
    return;
  }
  const tmpPath = join(
    dir,
    `.${basename(filePath)}.${randomBytes(12).toString('hex')}.tmp`,
  );
  const handle = await open(tmpPath, 'wx', 0o600);
  let closed = false;
  try {
    await handle.chmod(0o600);
    await handle.writeFile(content, 'utf8');
    await handle.close();
    closed = true;
    await rename(tmpPath, filePath);
  } catch (error) {
    if (!closed) await handle.close().catch(() => undefined);
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function resolveSecretFile(
  filePath: string,
  rotate: boolean,
  parse: (raw: string) => string | null,
  generate: () => string,
): Promise<{ readonly value: string; readonly rotated: boolean }> {
  if (!rotate) {
    try {
      const existing = parse(await readFile(filePath, 'utf8'));
      if (existing !== null) return { value: existing, rotated: false };
    } catch {
      // Missing or unreadable file falls through to secret generation.
    }
  }
  const value = generate();
  await writeSecretFile(filePath, `${value}\n`);
  return { value, rotated: true };
}

function parseRoutingSecretFile(raw: string): string | null {
  const candidate = raw.trim();
  return candidate.length >= 32 ? candidate : null;
}

function defaultWorkerName(origin: URL): string {
  if (origin.hostname.endsWith('.workers.dev')) {
    const firstLabel = origin.hostname.split('.')[0];
    if (
      firstLabel !== undefined &&
      /^[a-z0-9][a-z0-9-]{0,62}$/u.test(firstLabel)
    ) {
      return firstLabel;
    }
  }
  return 'ventrilo-browser-control';
}

const forbiddenPlaintextSecrets = new Set([
  'SELF_HOST_ACCESS_KEY',
  'BRIDGE_ROUTING_SECRET',
  'BRIDGE_ROUTING_SECRET_PREVIOUS',
]);

export async function prepareSelfHost(
  options: SelfHostOptions,
): Promise<SelfHostResult> {
  const origin = validateHttpsOrigin(options.origin);
  const name = options.name ?? defaultWorkerName(origin);
  const authMode = options.authMode ?? 'access-key';
  const outDir = resolve(options.outDir ?? 'dist/self-host');
  const extensionDir = resolve(outDir, 'extension');
  const configPath = resolve(outDir, 'wrangler.json');
  const extensionKey = options.extensionKey ?? communityKey;
  const id = extensionId(extensionKey);

  await mkdir(outDir, { recursive: true });

  const baseSourcePath = resolve(
    options.baseConfig ?? 'wrangler.self-host.json',
  );
  const baseRaw: unknown = JSON.parse(await readFile(baseSourcePath, 'utf8'));
  const base = wranglerTemplateSchema.parse(baseRaw);

  const extraVars =
    options.varsFile === undefined
      ? {}
      : varsFileSchema.parse(
          JSON.parse(await readFile(resolve(options.varsFile), 'utf8')),
        );
  for (const key of Object.keys(extraVars)) {
    const upper = key.toUpperCase();
    if (forbiddenPlaintextSecrets.has(upper)) {
      throw new Error(
        `Refusing to write ${upper} into plaintext wrangler.json vars. Set it with \`npx wrangler secret put ${upper}\` instead.`,
      );
    }
  }

  let accessKeyPath: string | null = null;
  let accessKey: string | null = null;
  let keyFingerprint: string | null = null;
  let rotated = false;
  let bridgeRoutingSecretPath: string | null = null;

  if (authMode === 'access-key') {
    accessKeyPath = resolve(outDir, 'access-key');
    const resolved = await resolveSecretFile(
      accessKeyPath,
      options.rotateKey === true,
      parseAccessKey,
      generateAccessKey,
    );
    accessKey = resolved.value;
    keyFingerprint = accessKeyFingerprint(resolved.value);
    rotated = resolved.rotated;
  } else {
    bridgeRoutingSecretPath = resolve(outDir, 'bridge-routing-secret');
    await resolveSecretFile(
      bridgeRoutingSecretPath,
      options.rotateKey === true,
      parseRoutingSecretFile,
      () => randomBytes(32).toString('base64url'),
    );
  }

  const mainRelative = toPosixPath(relative(outDir, resolve(base.main)));
  const unpackedDisplay = toPosixPath(relative(process.cwd(), extensionDir));
  const useBaseAccountAndMigrations = options.baseConfig !== undefined;
  const migrations =
    useBaseAccountAndMigrations && base.migrations !== undefined
      ? base.migrations
      : [
          {
            tag: 'v1-account-bridge',
            new_sqlite_classes: ['AccountBridge'],
          },
        ];

  const isWorkersDev = origin.hostname.endsWith('.workers.dev');
  let observability: unknown = { enabled: false };
  if (options.observability === true) {
    observability = { enabled: true, traces: { enabled: true } };
  } else if (useBaseAccountAndMigrations && base.observability !== undefined) {
    observability = base.observability;
  }
  const config: Record<string, unknown> = {
    name,
    main: mainRelative,
    compatibility_date: base.compatibility_date,
    ...(base.compatibility_flags === undefined
      ? {}
      : { compatibility_flags: base.compatibility_flags }),
    ...(useBaseAccountAndMigrations && base.account_id !== undefined
      ? { account_id: base.account_id }
      : {}),
    workers_dev: isWorkersDev,
    preview_urls: false,
    observability,
    ...(base.rules === undefined ? {} : { rules: base.rules }),
    ...(isWorkersDev
      ? {}
      : { routes: [{ pattern: origin.hostname, custom_domain: true }] }),
    services: [],
    kv_namespaces: [{ binding: 'OAUTH_KV' }],
    durable_objects: {
      bindings: [{ name: 'BROWSER_BRIDGES', class_name: 'AccountBridge' }],
    },
    migrations,
    vars: {
      ...extraVars,
      AUTH_MODE: authMode,
      POSTHOG_PROJECT_TOKEN:
        typeof extraVars['POSTHOG_PROJECT_TOKEN'] === 'string'
          ? extraVars['POSTHOG_PROJECT_TOKEN']
          : '',
      MCP_ORIGIN: origin.origin,
      EXTENSION_ORIGIN: `chrome-extension://${id}`,
      EXTENSION_INSTALL: { unpacked: unpackedDisplay },
    },
  };

  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');

  if (options.skipExtension !== true) {
    const target = customTarget(origin.origin, extensionKey);
    await buildExtension({
      target,
      output: extensionDir,
      label: origin.hostname,
    });
  }

  return {
    outDir,
    configPath,
    extensionDir,
    extensionId: id,
    accessKeyPath,
    accessKey,
    keyFingerprint,
    rotated,
    bridgeRoutingSecretPath,
  };
}

function parseAuthMode(value: string): 'access-key' | 'firebase' {
  if (value === 'access-key' || value === 'firebase') return value;
  throw new Error(
    `--auth-mode must be "access-key" or "firebase" (got ${value}).`,
  );
}

async function runCli(): Promise<void> {
  const { values } = parseArgs({
    options: {
      origin: { type: 'string' },
      name: { type: 'string' },
      'auth-mode': { type: 'string', default: 'access-key' },
      out: { type: 'string' },
      key: { type: 'string' },
      'vars-file': { type: 'string' },
      'base-config': { type: 'string' },
      'rotate-key': { type: 'boolean', default: false },
      'skip-extension': { type: 'boolean', default: false },
      observability: { type: 'boolean', default: false },
    },
  });
  if (values.origin === undefined) {
    throw new Error(
      'Usage: pnpm self-host --origin https://mcp.example.com [--name ventrilo-browser-control] [--auth-mode access-key] [--out dist/self-host] [--rotate-key] [--observability]',
    );
  }
  const result = await prepareSelfHost({
    origin: values.origin,
    name: values.name,
    authMode: parseAuthMode(values['auth-mode']),
    outDir: values.out,
    extensionKey: values.key,
    varsFile: values['vars-file'],
    baseConfig: values['base-config'],
    rotateKey: values['rotate-key'],
    skipExtension: values['skip-extension'],
    observability: values.observability,
  });
  const configDisplay = toPosixPath(relative(process.cwd(), result.configPath));
  const extDisplay = toPosixPath(relative(process.cwd(), result.extensionDir));
  console.log(
    `Prepared self-host deployment in ${toPosixPath(relative(process.cwd(), result.outDir))}`,
  );
  console.log(`  Wrangler config: ${configDisplay}`);
  console.log(`  Extension dir:   ${extDisplay} (id: ${result.extensionId})`);
  if (result.accessKeyPath !== null && result.keyFingerprint !== null) {
    const keyDisplay = toPosixPath(
      relative(process.cwd(), result.accessKeyPath),
    );
    console.log(
      `  Access key:      ${keyDisplay} (${result.rotated ? 'newly generated' : 'preserved existing'}, fp: ${result.keyFingerprint.slice(0, 12)}…)`,
    );
    console.log('');
    console.log('Next steps (nothing has been deployed):');
    console.log(
      `  1. Set secret:  npx wrangler secret put SELF_HOST_ACCESS_KEY --config ${configDisplay} < ${keyDisplay}`,
    );
    console.log(
      `  2. Deploy:      npx wrangler deploy --config ${configDisplay}`,
    );
    console.log(
      `  3. Extension:   chrome://extensions → Developer mode → Load unpacked → ${extDisplay}`,
    );
  } else if (result.bridgeRoutingSecretPath !== null) {
    const secretDisplay = toPosixPath(
      relative(process.cwd(), result.bridgeRoutingSecretPath),
    );
    console.log('');
    console.log('Next steps (nothing has been deployed):');
    console.log(
      `  1. Set secret:  npx wrangler secret put BRIDGE_ROUTING_SECRET --config ${configDisplay} < ${secretDisplay}`,
    );
    console.log(
      `  2. Deploy:      npx wrangler deploy --config ${configDisplay}`,
    );
    console.log(
      `  3. Extension:   chrome://extensions → Developer mode → Load unpacked → ${extDisplay}`,
    );
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  await runCli();
}
