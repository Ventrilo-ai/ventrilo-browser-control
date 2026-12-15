import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

import { z } from 'zod';

// Builds two packages from one source. The repository package is what the
// Ventrilo-ai/ventrilo-plugin repository mirrors for the apps that install from
// it: each app's manifest in its own dot-folder beside the shared README,
// license, skills and assets, all copied as they are. The ChatGPT package is
// the contents of the ZIP uploaded to OpenAI, which never reads that
// repository: the ChatGPT manifest without its private App mapping and a
// generated MCP server file at the top level, beside the same skills and
// assets. Nothing is published here.

const claudeManifestSchema = z.looseObject({
  version: z.string(),
  mcpServers: z.object({
    ventrilo: z.object({ type: z.literal('http'), url: z.url() }),
  }),
});

const chatgptManifestSchema = z.looseObject({
  version: z.string(),
  extensions: z.looseObject({ 'com.openai': z.looseObject({}) }),
});

const shared = ['skills', 'assets'] as const;
const repository = ['.claude-plugin', 'README.md', 'LICENSE', ...shared];

export async function buildPluginPackage(
  source: string,
  output: string,
  chatgptOutput: string,
): Promise<void> {
  const claude = claudeManifestSchema.parse(
    JSON.parse(await readFile(`${source}/.claude-plugin/plugin.json`, 'utf8')),
  );
  // Parsed twice: once to check its shape, once as a record that keeps the
  // source's key order for the published copy.
  const chatgptSource: unknown = JSON.parse(
    await readFile(`${source}/plugin.json`, 'utf8'),
  );
  const chatgpt = chatgptManifestSchema.parse(chatgptSource);
  const chatgptFields = z.record(z.string(), z.unknown()).parse(chatgptSource);
  if (claude.version !== chatgpt.version)
    throw new Error(
      `Plugin manifest versions differ: Claude ${claude.version}, ChatGPT ${chatgpt.version}.`,
    );
  const openai = Object.fromEntries(
    Object.entries(chatgpt.extensions['com.openai']).filter(
      ([key]) => key !== 'apps',
    ),
  );

  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  for (const entry of repository)
    await cp(`${source}/${entry}`, `${output}/${entry}`, { recursive: true });

  await rm(chatgptOutput, { recursive: true, force: true });
  await mkdir(chatgptOutput, { recursive: true });
  for (const entry of shared)
    await cp(`${source}/${entry}`, `${chatgptOutput}/${entry}`, {
      recursive: true,
    });
  await writeJson(`${chatgptOutput}/plugin.json`, {
    ...chatgptFields,
    extensions: { ...chatgpt.extensions, 'com.openai': openai },
  });
  await writeJson(`${chatgptOutput}/mcp.json`, {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: {
      ventrilo: {
        type: 'streamable-http',
        url: claude.mcpServers.ventrilo.url,
        extensions: { 'com.openai': { auth: { type: 'oauth' } } },
      },
    },
  });
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

if (import.meta.main) {
  const output = 'dist/plugin-package';
  const chatgptOutput = 'dist/chatgpt-plugin';
  await buildPluginPackage('plugins/ventrilo', output, chatgptOutput);
  console.log(`Plugin repository package: ${output}`);
  console.log(`ChatGPT ZIP contents: ${chatgptOutput}`);
}
