import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/client';
import type { Page } from 'playwright';
import { z } from 'zod';
import {
  activityControlQuery,
  activityControlVersion,
  historyPageSchema,
} from '../../src/monitor/index.ts';
import { origin } from './worker.ts';

const fixture = 'https://example.com/ventrilo-attachment-test';
const bytes = Buffer.from('attachment fixture');
const file = {
  file_name: 'fixture.txt',
  content_base64: bytes.toString('base64'),
  mime_type: 'text/plain',
};

function attachmentPage(activation: string): string {
  return `<!doctype html><meta charset="utf-8">
    <button type="button" style="width: 180px; height: 44px">Add a file</button>
    <output>Waiting for a file</output>
    <div></div>
    <script>
      const button = document.querySelector('button');
      const inputs = [];
      globalThis.fixtureInputs = inputs;
      function makeInput() {
        const input = document.createElement('input');
        input.type = 'file';
        input.hidden = true;
        inputs.push(input);
        input.addEventListener('change', async () => {
          const file = input.files[0];
          document.querySelector('output').textContent =
            file.name + ': ' + await file.text();
        });
        return input;
      }
      button.addEventListener('click', () => {
        const input = makeInput();
        ${activation}
      });
    </script>`;
}

export async function verifyFileAttachment(
  tab: Page,
  client: Client,
  target: { activity_id: string; browser: string },
): Promise<void> {
  async function call(
    name: string,
    args: Record<string, unknown>,
    scope: Record<string, unknown> = target,
  ) {
    const result = await client.callTool({
      name,
      arguments: { ...scope, ...args },
    });
    const receipt = result.content.findLast((item) => item.type === 'text');
    assert.ok(receipt, name + ' returned no receipt');
    const value: unknown = JSON.parse(receipt.text);
    return { value, failed: result.isError === true };
  }

  const cases = [
    { activation: 'input.click();' },
    { activation: 'input.showPicker();' },
    {
      activation: `const root = document.createElement('div').attachShadow({ mode: 'closed' });
        root.append(input);
        input.click();`,
    },
    {
      activation: `const root = document.createElement('div').attachShadow({ mode: 'open' });
        root.append(makeInput(), input);
        input.showPicker();`,
    },
    {
      activation: `const root = document.createElement('div').attachShadow({ mode: 'closed' });
        const other = makeInput();
        root.append(input, other);
        input.click();
        other.click();`,
      error: /multiple different file inputs/u,
    },
    {
      activation: `const root = document.querySelector('div').attachShadow({ mode: 'open' });
        root.append(input);
        input.click();`,
    },
    {
      activation: 'document.body.append(input); input.click(); input.remove();',
      error: /target changed during attachment/u,
    },
    {
      activation: 'input.click(); document.body.append(input); input.click();',
      error: /file input changed its connection/u,
    },
    {
      activation: 'input.click(); makeInput().click();',
      error: /multiple different file inputs/u,
    },
    {
      activation:
        'document.implementation.createHTMLDocument().adoptNode(input); input.click();',
      error: /File upload activation failed/u,
    },
    {
      activation: `document.implementation.createHTMLDocument().adoptNode(input);
        Object.defineProperty(input, 'ownerDocument', { value: document });
        input.click();`,
      error: /did not identify a native file input/u,
    },
  ];

  for (const [index, { activation, error }] of cases.entries()) {
    const url = fixture + '/' + String(index);
    await tab.route(url, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: attachmentPage(activation),
      }),
    );
    await tab.goto(url);
    const listed = await call('tabs', {}, { browser: target.browser });
    const { tabs } = z
      .object({ tabs: z.array(z.object({ tab: z.number(), url: z.string() })) })
      .parse(listed.value);
    const fixtureTab = tabs.find((item) => item.url === url);
    assert.ok(fixtureTab);
    const page = await call('see_page', { tab: fixtureTab.tab });
    const { view } = z.object({ view: z.uuid() }).parse(page.value);
    const attachment = await call('attach_file_to_page', {
      view,
      x: 60,
      y: 30,
      file,
    });
    const fileCounts = await tab.evaluate(() => {
      const inputs: unknown = Reflect.get(window, 'fixtureInputs');
      if (!Array.isArray(inputs))
        throw new Error('The fixture did not expose its file inputs.');
      return inputs.map((input: unknown) => {
        if (!(input instanceof HTMLInputElement) || input.files === null)
          throw new Error('The fixture did not retain its native file input.');
        return input.files.length;
      });
    });
    if (error !== undefined) {
      assert.ok(attachment.failed, activation);
      const failure = z
        .object({ error: z.string(), input: z.literal('unknown') })
        .parse(attachment.value);
      assert.match(failure.error, error);
      assert.ok(
        fileCounts.length > 0 && fileCounts.every((count) => count === 0),
        JSON.stringify({ activation, fileCounts }),
      );
      assert.equal(
        await tab.locator('output').innerText(),
        'Waiting for a file',
      );
      continue;
    }
    assert.equal(
      attachment.failed,
      false,
      JSON.stringify({ activation, result: attachment.value }),
    );
    assert.ok(
      fileCounts[0] === 1 && fileCounts.slice(1).every((count) => count === 0),
      JSON.stringify({ activation, fileCounts }),
    );
    const { attached_file: receipt } = z
      .object({
        attached_file: z.object({
          file_name: z.string(),
          size_bytes: z.number(),
          sha256: z.string(),
        }),
      })
      .parse(attachment.value);
    assert.deepEqual(receipt, {
      file_name: file.file_name,
      size_bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    await tab
      .getByText('fixture.txt: attachment fixture', { exact: true })
      .waitFor();
  }

  // The same attachment from a prepared upload: only a short reference
  // passes through the tool call, and the bytes arrive over plain HTTP.
  const url = fixture + '/prepared';
  await tab.route(url, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: attachmentPage('input.click();'),
    }),
  );
  await tab.goto(url);
  const { tabs } = z
    .object({ tabs: z.array(z.object({ tab: z.number(), url: z.string() })) })
    .parse((await call('tabs', {}, { browser: target.browser })).value);
  const fixtureTab = tabs.find((item) => item.url === url);
  assert.ok(fixtureTab);
  const declaration = {
    file_name: file.file_name,
    mime_type: file.mime_type,
    size_bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  const prepared = await call('prepare_file_upload', declaration, {
    activity_id: target.activity_id,
  });
  assert.equal(prepared.failed, false, JSON.stringify(prepared.value));
  const { file_ref, upload_url } = z
    .object({ file_ref: z.uuid(), upload_url: z.url() })
    .parse(prepared.value);
  const attachPrepared = async (reference: string) =>
    call('attach_file_to_page', {
      view: z
        .object({ view: z.uuid() })
        .parse((await call('see_page', { tab: fixtureTab.tab })).value).view,
      x: 60,
      y: 30,
      file: { file_ref: reference },
    });
  const early = await attachPrepared(file_ref);
  assert.equal(
    z.object({ code: z.string() }).parse(early.value).code,
    'file-upload-incomplete',
  );
  const upload = (body: string, init: RequestInit = {}): Promise<Response> =>
    fetch(upload_url, { method: 'POST', body, ...init });
  const text = bytes.toString();
  // A well-formed link whose token differs in its first character.
  const tokenStart = upload_url.lastIndexOf('/') + 1;
  const otherLink =
    upload_url.slice(0, tokenStart) +
    (upload_url[tokenStart] === 'A' ? 'B' : 'A') +
    upload_url.slice(tokenStart + 1);
  assert.equal((await upload('another file')).status, 422);
  assert.equal(
    (await upload(text, { headers: { Origin: 'https://example.com' } })).status,
    403,
  );
  assert.equal((await fetch(upload_url)).status, 405);
  assert.equal(
    (
      await fetch(otherLink, {
        method: 'POST',
        body: text,
      })
    ).status,
    404,
  );
  const uploaded = await upload(text);
  assert.equal(uploaded.status, 200, await uploaded.clone().text());
  assert.equal((await upload(text)).status, 409);
  // An attach that sends no input, here against an unknown view, leaves the
  // reference usable.
  const unsent = await call('attach_file_to_page', {
    view: crypto.randomUUID(),
    x: 60,
    y: 30,
    file: { file_ref },
  });
  assert.equal(unsent.failed, true);
  assert.equal(
    z.object({ input: z.string() }).parse(unsent.value).input,
    'not_sent',
    JSON.stringify(unsent.value),
  );
  const attached = await attachPrepared(file_ref);
  assert.equal(attached.failed, false, JSON.stringify(attached.value));
  assert.deepEqual(
    z
      .object({
        attached_file: z.object({
          file_name: z.string(),
          size_bytes: z.number(),
          sha256: z.string(),
        }),
      })
      .parse(attached.value).attached_file,
    {
      file_name: declaration.file_name,
      size_bytes: declaration.size_bytes,
      sha256: declaration.sha256,
    },
  );
  await tab
    .getByText('fixture.txt: attachment fixture', { exact: true })
    .waitFor();
  const reused = await attachPrepared(file_ref);
  assert.equal(
    z.object({ code: z.string() }).parse(reused.value).code,
    'file-upload-unavailable',
  );

  // Monitor records the file on every attachment step, by either byte form.
  const located = await client.callTool({
    name: 'get_activity',
    arguments: { activity_id: target.activity_id },
  });
  const chat = located.content
    .flatMap((item) =>
      item.type === 'text'
        ? [/#chat=([a-f0-9]{32})/u.exec(item.text)?.[1]]
        : [],
    )
    .find((key) => key !== undefined);
  assert.ok(chat, JSON.stringify(located.content));
  const monitor = await tab.context().newPage();
  try {
    await monitor.goto(origin + '/monitor/');
    const query = new URLSearchParams({
      chat,
      [activityControlQuery]: activityControlVersion,
    });
    const history = historyPageSchema.parse(
      await monitor.evaluate(async (url) => {
        const value: unknown = await (await fetch(url)).json();
        return value;
      }, `/monitor/history?${query}`),
    );
    const attachments = history.entries.filter(
      (entry) => entry.operation === 'upload_file',
    );
    assert.ok(attachments.length > 0);
    for (const entry of attachments)
      assert.deepEqual(entry.attached_file, {
        file_name: declaration.file_name,
        size_bytes: declaration.size_bytes,
        sha256: declaration.sha256,
      });
    assert.ok(
      history.entries
        .filter((entry) => entry.operation !== 'upload_file')
        .every((entry) => entry.attached_file === null),
    );
  } finally {
    await monitor.close();
  }
}
