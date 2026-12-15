import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Agent, get, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';

import { serveFixture } from '../../../evals/capture-paths/fixture.ts';

void test(
  'the capture fixture serves valid requests after rejecting an invalid target',
  { timeout: 10_000 },
  async (context) => {
    const directory = await mkdtemp(join(tmpdir(), 'capture-fixture-'));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const font = join(directory, 'fixture.ttf');
    await writeFile(font, 'fixture font bytes');

    const fixture = await serveFixture(font);
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    context.after(async () => {
      agent.destroy();
      await fixture.close();
    });

    async function request(path: string) {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        get(
          fixture.origin,
          { agent, path, signal: context.signal },
          resolve,
        ).on('error', reject);
      });
      const { socket, statusCode } = response;
      return { socket, statusCode, body: await text(response) };
    }

    assert.equal(new URL(fixture.origin).hostname, '127.0.0.1');
    const rejected = await request('//[');
    assert.equal(rejected.statusCode, 400);

    const page = await request('/?cover');
    assert.ok(page.socket === rejected.socket, 'the connection stays open');
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /<title>Capture paths fixture<\/title>/u);

    const missing = await request('/route-not-in-fixture');
    assert.equal(missing.statusCode, 404);
  },
);

void test(
  'the policy fixture refuses a second origin that counts its requests',
  { timeout: 10_000 },
  async (context) => {
    const directory = await mkdtemp(join(tmpdir(), 'capture-fixture-'));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const font = join(directory, 'fixture.ttf');
    await writeFile(font, 'fixture font bytes');
    const fixture = await serveFixture(font);
    context.after(() => fixture.close());

    // node:http, not the global fetch other tests replace while they run.
    async function headers(url: string) {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        get(url, { signal: context.signal }, resolve).on('error', reject);
      });
      await text(response);
      return response.headers;
    }

    const plain = await headers(`${fixture.origin}/?cover`);
    assert.equal(plain['content-security-policy'], undefined);
    const policy = await headers(
      `${fixture.origin}/?policy=${encodeURIComponent(fixture.thirdParty.origin)}`,
    );
    assert.equal(policy['content-security-policy'], "img-src 'self' data:");

    assert.notEqual(fixture.thirdParty.origin, fixture.origin);
    assert.deepEqual(fixture.thirdParty.requests(), []);
    const image = await headers(`${fixture.thirdParty.origin}/tracker.png`);
    assert.equal(image['cache-control'], 'no-store');
    assert.deepEqual(fixture.thirdParty.requests(), ['/tracker.png']);
  },
);
