import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { z } from 'zod';

import { buildPluginPackage } from '../../scripts/plugin-package.ts';

const source = 'plugins/ventrilo';

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8'));
}

void describe('public plugin package', () => {
  let output = '';
  let chatgptOutput = '';
  before(async () => {
    output = await mkdtemp(join(tmpdir(), 'ventrilo-plugin-'));
    chatgptOutput = await mkdtemp(join(tmpdir(), 'ventrilo-chatgpt-'));
    await buildPluginPackage(source, output, chatgptOutput);
  });
  after(async () => {
    await rm(output, { recursive: true, force: true });
    await rm(chatgptOutput, { recursive: true, force: true });
  });

  async function assertSharedFilesMatchSource(
    directory: string,
  ): Promise<void> {
    const entries = await readdir(directory, { recursive: true });
    const sharedFiles = entries.filter(
      (entry) =>
        (entry.startsWith('skills/') || entry.startsWith('assets/')) &&
        entry.includes('.'),
    );
    assert.notEqual(sharedFiles.length, 0);
    for (const entry of sharedFiles)
      assert.deepEqual(
        await readFile(join(directory, entry)),
        await readFile(join(source, entry)),
        entry,
      );
  }

  void it('publishes only repository-installed apps and the shared files', async () => {
    const entries = await readdir(output, { recursive: true });
    // ChatGPT is uploaded as a ZIP, so none of its files reach the repository.
    for (const path of ['.app.json', 'plugin.json', 'mcp.json', 'agents'])
      assert.equal(entries.includes(path), false, path);
    for (const path of ['.claude-plugin/plugin.json', 'README.md', 'LICENSE'])
      assert.ok(entries.includes(path), path);
    await assertSharedFilesMatchSource(output);
    const identitySkill = (
      await readFile(join(output, 'skills/browser-identity/SKILL.md'), 'utf8')
    ).replace(/\s+/gu, ' ');
    for (const requirement of [
      /money transfers/iu,
      /crypto transfers/iu,
      /investment trades/iu,
      /bill pay/iu,
      /peer-to-peer sends/iu,
      /purchase or checkout/iu,
      /confirms in chat/iu,
      /before the first prohibited step/iu,
      /keep useful context tabs open/iu,
      /update_activity\(\{ activity_id, status: "needs_help", note \}\)/u,
      /if an activity is already registered/iu,
      /without calling `connect`/iu,
      /non-transactional work remains afterward/iu,
      /attach a file to initiate, prepare, or submit a financial transaction/iu,
      /Chrome/u,
      /end the turn/iu,
    ])
      assert.match(identitySkill, requirement);
  });

  void it('builds the ChatGPT ZIP contents without the App mapping', async () => {
    const entries = await readdir(chatgptOutput, { recursive: true });
    assert.equal(entries.includes('.app.json'), false);
    assert.equal(entries.includes('.claude-plugin'), false);
    await assertSharedFilesMatchSource(chatgptOutput);
    const claude = z
      .object({
        displayName: z.string(),
        version: z.string(),
        mcpServers: z.object({ ventrilo: z.object({ url: z.string() }) }),
      })
      .parse(await readJson(join(output, '.claude-plugin/plugin.json')));
    const openaiPackage = z
      .object({
        version: z.string(),
        extensions: z.object({ 'com.openai': z.unknown() }),
      })
      .parse(await readJson(join(chatgptOutput, 'plugin.json')));
    assert.equal(openaiPackage.version, claude.version);
    const openai = z
      .looseObject({
        onboardingSkill: z.string(),
        interface: z.looseObject({
          displayName: z.string(),
          logo: z.string(),
          composerIcon: z.string(),
        }),
      })
      .parse(openaiPackage.extensions['com.openai']);
    const server = z
      .object({
        mcpServers: z.object({
          ventrilo: z.object({
            type: z.literal('streamable-http'),
            url: z.string(),
            extensions: z.object({
              'com.openai': z.object({
                auth: z.object({ type: z.literal('oauth') }),
              }),
            }),
          }),
        }),
      })
      .parse(await readJson(join(chatgptOutput, 'mcp.json')));
    assert.equal('apps' in openai, false);
    assert.equal(openai.interface.displayName, 'Ventrilo Browser Control');
    assert.equal(claude.displayName, openai.interface.displayName);
    assert.equal(
      server.mcpServers.ventrilo.url,
      claude.mcpServers.ventrilo.url,
    );
    // The manifest and server file sit at the top of the ZIP, beside skills/
    // and assets/, so the manifest's paths resolve from there.
    for (const path of [
      openai.onboardingSkill,
      openai.interface.logo,
      openai.interface.composerIcon,
    ])
      await access(join(chatgptOutput, path));
  });

  void it('exports the walkthrough prompts and review cases from the source manifest', async () => {
    const reviewCase = z.looseObject({
      description: z.string().min(1),
      prompt: z.string().min(1),
    });
    const manifest = z.object({
      extensions: z.object({
        'com.openai': z.object({
          review: z.looseObject({
            prompts: z.array(z.string().min(1)).length(3),
            test_cases: z.looseObject({
              positive: z
                .array(
                  reviewCase.extend({
                    tools_triggered: z.string().min(1),
                    expected_behavior: z.string().min(1),
                  }),
                )
                .length(5),
              negative: z.array(reviewCase).length(3),
            }),
          }),
        }),
      }),
    });
    const canonical = manifest.parse(
      await readJson(join(source, 'plugin.json')),
    );
    const built = manifest.parse(
      await readJson(join(chatgptOutput, 'plugin.json')),
    );
    assert.deepEqual(
      built.extensions['com.openai'].review,
      canonical.extensions['com.openai'].review,
    );
  });
});
