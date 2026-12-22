import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { DEFAULT_MAX_REQUEST_BODY_SIZE } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { handleMcpRequest, type MonitorApp } from '../../src/mcp/index.ts';
import { allowsMonitorAppRequest } from '../../src/mcp/monitor.ts';
import type { SubmitFeedback } from '../../src/feedback/index.ts';

import type { RecordUsage, UsageEvent } from '../../src/analytics/index.ts';
import type {
  AgentHost,
  TrackingRequest,
  TrackingResult,
} from '../../src/monitor/index.ts';

const unexpected = (): Promise<never> =>
  Promise.reject(new Error('Discovery must not dispatch browser operations.'));

function request(
  path: string,
  version: string,
  method: string,
  params: unknown,
  {
    hostname = 'mcp.ventrilo.ai',
    diagnostics = false,
    record,
    monitor,
    track = unexpected,
    submit = unexpected,
    fallbackHost,
    appDomain,
    attachmentAllowedHosts,
  }: {
    hostname?: string;
    diagnostics?: boolean;
    record?: RecordUsage;
    monitor?: MonitorApp;
    track?: (input: TrackingRequest) => Promise<TrackingResult>;
    submit?: SubmitFeedback | null;
    fallbackHost?: AgentHost | null;
    appDomain?: string | null;
    attachmentAllowedHosts?: unknown;
  } = {},
): Promise<Response> {
  let mcpName: string | undefined;
  if (typeof params === 'object' && params !== null) {
    if (
      method === 'tools/call' &&
      'name' in params &&
      typeof params.name === 'string'
    )
      mcpName = params.name;
    else if (
      method === 'resources/read' &&
      'uri' in params &&
      typeof params.uri === 'string'
    )
      mcpName = params.uri;
  }
  return handleMcpRequest(
    new Request(`https://${hostname}${path}`, {
      method: 'POST',
      headers: {
        host: hostname,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': version,
        'Mcp-Method': method,
        ...(mcpName === undefined ? {} : { 'Mcp-Name': mcpName }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
    hostname,
    'endpoint-test-account',
    { browsers: unexpected, tabs: unexpected },
    unexpected,
    'https://mcp.ventrilo.ai/monitor/',
    track,
    submit ?? undefined,
    monitor,
    diagnostics,
    record,
    fallbackHost,
    {
      ...(appDomain === undefined ? {} : { appDomain }),
      ...(attachmentAllowedHosts === undefined
        ? {}
        : { attachmentAllowedHosts }),
    },
  );
}

async function result(
  response: Response,
  allowedStatuses: readonly number[] = [200],
): Promise<unknown> {
  assert.ok(
    allowedStatuses.includes(response.status),
    `Unexpected status ${String(response.status)}`,
  );
  const body = await response.text();
  const data = body.split('\n').find((line) => line.startsWith('data: '));
  const value: unknown = JSON.parse(data === undefined ? body : data.slice(6));
  return value;
}

function rawMcpRequest(
  headers: Record<string, string>,
  body: BodyInit,
  {
    monitor,
    fallbackHost = 'ChatGPT',
    appDomain = 'chatgpt.com',
  }: {
    monitor?: MonitorApp;
    fallbackHost?: AgentHost | null;
    appDomain?: string | null;
  } = {},
): Promise<Response> {
  const hostname = 'mcp.ventrilo.ai';
  return handleMcpRequest(
    new Request(`https://${hostname}/mcp`, {
      method: 'POST',
      headers: {
        host: hostname,
        Accept: 'application/json, text/event-stream',
        ...headers,
      },
      ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
      body,
    }),
    hostname,
    'endpoint-test-account',
    { browsers: unexpected, tabs: unexpected },
    unexpected,
    'https://mcp.ventrilo.ai/monitor/',
    unexpected,
    undefined,
    monitor,
    false,
    undefined,
    fallbackHost,
    { appDomain },
  );
}

function assertInstructionPreview(instructions: string): void {
  assert.ok(
    instructions.length <= 2048,
    `instructions exceeded 2048 chars (${String(instructions.length)})`,
  );
  const first512 = instructions.slice(0, 512);
  for (const entry of [
    'browsers',
    'tabs',
    'get_ventrilo_help',
    'connect',
    'chat_url',
    'activity_id',
    'monitor_url',
    'get_activity',
    'recover_activity',
    'caption_title',
  ])
    assert.ok(first512.includes(entry), `first 512 chars must route ${entry}`);
  assert.match(first512, /\bcaption\b.*(?:why|purpose|goal).*\n/u);
  assert.match(first512, /\bupdate_activity\b.*task.*help.*finish\b/u);
}

void test('both published MCP endpoint forms negotiate legacy protocols before any activity exists', async () => {
  for (const version of ['2025-03-26', '2025-06-18', '2025-11-25']) {
    for (const path of ['/mcp', '/mcp/']) {
      const value = z
        .object({
          result: z.object({
            protocolVersion: z.string(),
            instructions: z.string(),
            serverInfo: z.object({
              title: z.string(),
              icons: z.array(z.object({ src: z.url() })).min(1),
            }),
          }),
        })
        .parse(
          await result(
            await request(path, version, 'initialize', {
              protocolVersion: version,
              capabilities: {},
              clientInfo: { name: 'endpoint-test', version: '1.0.0' },
            }),
          ),
        );
      assert.equal(value.result.protocolVersion, version, `${path} ${version}`);
      assertInstructionPreview(value.result.instructions);
      assert.doesNotMatch(
        value.result.instructions,
        /\b(Codex|Claude|ChatGPT|Antigravity)\b/iu,
      );
      assert.equal(value.result.serverInfo.title, 'Ventrilo Browser Control');
      for (const icon of value.result.serverInfo.icons)
        assert.equal(new URL(icon.src).pathname, '/favicon.svg');
      assert.match(value.result.instructions, /attach_file_to_page/u);
      assert.match(value.result.instructions, /prepare_file_upload/u);
      for (const requirement of [
        /money\/crypto transfers/iu,
        /trades/iu,
        /bill pay/iu,
        /P2P sends/iu,
        /submit checkouts/iu,
        /confirmed in chat/iu,
        /before the first prohibited step/iu,
        /keep useful tabs open/iu,
        /update_activity\(\{ activity_id, status: "needs_help", note \}\)/u,
        /never connect to refuse/iu,
        /Chrome/u,
        /end the turn/iu,
      ])
        assert.match(value.result.instructions, requirement);
      assert.doesNotMatch(
        value.result.instructions,
        /checksum_(chat_attachment|local_file)/u,
      );
      const catalog = z
        .object({
          result: z.object({
            tools: z.array(z.object({ name: z.string() })),
            resultType: z.never().optional(),
          }),
        })
        .parse(await result(await request(path, version, 'tools/list', {})));
      assert.ok(catalog.result.tools.some((tool) => tool.name === 'connect'));
    }
  }
});

void test('both endpoint forms expose the same modern catalog while unrelated paths stay unavailable', async () => {
  const names: string[][] = [];
  for (const path of ['/mcp', '/mcp/']) {
    const params = {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': {
          name: 'endpoint-test',
          version: '1.0.0',
        },
      },
    };
    const discovery = z
      .object({ result: z.object({ instructions: z.string() }) })
      .parse(
        await result(
          await request(path, '2026-07-28', 'server/discover', params),
        ),
      );
    assertInstructionPreview(discovery.result.instructions);
    const value = z
      .object({
        result: z.object({
          resultType: z.literal('complete'),
          tools: z.array(
            z.object({
              name: z.string(),
              title: z.string().optional(),
              description: z.string(),
              inputSchema: z.object({
                required: z.array(z.string()).optional(),
              }),
              annotations: z.object({ readOnlyHint: z.boolean() }).optional(),
            }),
          ),
        }),
      })
      .parse(
        await result(await request(path, '2026-07-28', 'tools/list', params)),
      );
    const catalog = value.result.tools.map((tool) => tool.name);
    for (const retired of [
      'wait_for_resume',
      'extract_video',
      'prepare_file_download',
      'receive_file',
      'receive_file_bytes',
      'upload_file',
      'checksum_chat_attachment',
      'checksum_local_file',
    ])
      assert.ok(!catalog.includes(retired));
    assert.ok(catalog.includes('see_page'));
    for (const name of ['inspect_video', 'sample_video', 'seek_video']) {
      const tool = value.result.tools.find((entry) => entry.name === name);
      assert.ok(tool, name);
      assert.match(
        tool.description,
        /covered: true.*"thumbnails" still works/iu,
      );
      assert.match(tool.description, /sampling live frames/iu);
      assert.match(tool.description, /viewer/iu);
      assert.match(tool.description, /overlay/iu);
      assert.match(tool.description, /inspect again.*covered: false/iu);
    }
    const attach = value.result.tools.find(
      (tool) => tool.name === 'attach_file_to_page',
    );
    assert.ok(attach);
    assert.equal(attach.title, 'Attach a file to a webpage');
    assert.deepEqual(attach.inputSchema.required?.sort(), [
      'activity_id',
      'browser',
      'caption',
      'caption_title',
      'file',
      'view',
      'x',
      'y',
    ]);
    assert.equal(attach.annotations?.readOnlyHint, false);
    const prepare = value.result.tools.find(
      (tool) => tool.name === 'prepare_file_upload',
    );
    assert.deepEqual(prepare?.inputSchema.required?.sort(), [
      'activity_id',
      'file_name',
      'sha256',
      'size_bytes',
    ]);
    for (const name of ['submit_bug_report', 'submit_feature_request']) {
      const tool = value.result.tools.find((entry) => entry.name === name);
      assert.ok(tool, name);
      assert.deepEqual(tool.inputSchema.required, ['text']);
      assert.equal(tool.annotations?.readOnlyHint, false);
      assert.match(tool.description, /always .*ask for explicit permission/iu);
    }
    names.push(catalog);
    assert.equal(
      value.result.tools.find((tool) => tool.name === 'connect')?.annotations
        ?.readOnlyHint,
      false,
    );
    const fullSchema = z
      .object({
        result: z.object({
          tools: z.array(
            z.object({
              name: z.string(),
              inputSchema: z.object({
                properties: z.record(z.string(), z.unknown()).optional(),
              }),
            }),
          ),
        }),
      })
      .parse(
        await result(
          await request(path, '2026-07-28', 'tools/list', {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
              'io.modelcontextprotocol/clientInfo': {
                name: 'endpoint-test',
                version: '1.0.0',
              },
            },
          }),
        ),
      );
    for (const toolName of ['click', 'write', 'write_fields', 'run_steps']) {
      const entry = fullSchema.result.tools.find(
        (tool) => tool.name === toolName,
      );
      assert.ok(entry?.inputSchema.properties, toolName);
      assert.ok('tab' in entry.inputSchema.properties, `${toolName}.tab`);
      assert.ok(
        'observe' in entry.inputSchema.properties,
        `${toolName}.observe`,
      );
      if (toolName === 'click' || toolName === 'write')
        assert.ok('label' in entry.inputSchema.properties, `${toolName}.label`);
    }
    const clickSeq = fullSchema.result.tools.find(
      (tool) => tool.name === 'click_sequence',
    );
    assert.ok(clickSeq?.inputSchema.properties);
    assert.ok('observe' in clickSeq.inputSchema.properties);
  }
  assert.deepEqual(names[0], names[1]);
  assert.equal(
    (await request('/mcp/other', '2025-11-25', 'initialize', {})).status,
    404,
  );
});

void test('feedback tools send only validated text and surface inbox outcomes', async (context) => {
  const calls: unknown[] = [];
  const events: UsageEvent[] = [];
  const record: RecordUsage = (batch) => {
    events.push(...batch);
  };
  const submissionId = crypto.randomUUID();
  const privateText = 'Private feedback content';
  const logged: unknown[][] = [];
  context.mock.method(console, 'error', (...args: unknown[]) => {
    logged.push(args);
  });
  const submit: SubmitFeedback = (kind, text) => {
    calls.push({ kind, text });
    if (text === 'Over the limit')
      return Promise.resolve({ status: 'rate-limited' });
    if (text === 'Full inbox')
      return Promise.resolve({ status: 'feedback-full' });
    if (text === 'Deleted account')
      return Promise.resolve({ status: 'account-deleted' });
    if (text === privateText) return Promise.reject(new Error(privateText));
    return Promise.resolve({
      status: 'submitted',
      submission_id: submissionId,
    });
  };
  async function call(name: string, args: unknown) {
    const value = await result(
      await request(
        '/mcp',
        '2025-11-25',
        'tools/call',
        { name, arguments: args },
        { submit, record },
      ),
    );
    return z
      .object({
        result: z.object({
          isError: z.boolean().optional(),
          content: z.array(z.object({ text: z.string() })),
        }),
      })
      .parse(value).result;
  }

  for (const args of [
    {},
    { text: ' \n' },
    { text: 'a'.repeat(4_001) },
    { text: 'Report', account: 'other' },
  ]) {
    assert.equal((await call('submit_bug_report', args)).isError, true);
  }
  assert.equal(calls.length, 0);
  for (const [kind, text] of [
    ['bug_report', 'Replay stays blank.\n  Repeats after reload.'],
    ['feature_request', 'Add a shortcut to open Monitor.'],
  ] as const) {
    const submitted = await call(`submit_${kind}`, { text });
    assert.notEqual(submitted.isError, true);
    assert.deepEqual(calls.at(-1), { kind, text });
    assert.deepEqual(JSON.parse(submitted.content[0]?.text ?? ''), {
      status: 'submitted',
      submission_id: submissionId,
    });
  }
  for (const [text, code] of [
    ['Over the limit', 'rate-limited'],
    ['Full inbox', 'feedback-full'],
    ['Deleted account', 'account-deleted'],
    [privateText, 'feedback-unconfirmed'],
  ]) {
    const failed = await call('submit_bug_report', { text });
    assert.equal(failed.isError, true);
    const receipt = z
      .strictObject({ code: z.string(), error: z.string() })
      .parse(JSON.parse(failed.content[0]?.text ?? ''));
    assert.equal(receipt.code, code);
    assert.ok(!receipt.error.includes(privateText));
  }
  assert.equal(logged.length, 1);
  assert.ok(!JSON.stringify(logged).includes(privateText));
  assert.deepEqual(
    events
      .flatMap((event) =>
        event.event === 'mcp_tool_called' ? [event.outcome] : [],
      )
      .slice(-4),
    [
      'rate-limited',
      'feedback-full',
      'account-deleted',
      'feedback-unconfirmed',
    ],
  );
});

void test('a Worker without an inbox omits the feedback tools', async () => {
  const response = await request(
    '/mcp',
    '2025-11-25',
    'tools/list',
    {},
    { submit: null },
  );
  const catalog = z
    .object({
      result: z.object({ tools: z.array(z.object({ name: z.string() })) }),
    })
    .parse(await result(response));
  const names = catalog.result.tools.map(({ name }) => name);
  assert.ok(names.includes('get_ventrilo_help'));
  assert.ok(!names.includes('submit_bug_report'));
  assert.ok(!names.includes('submit_feature_request'));
});

void test('every listed tool carries the title and hints host directories require', async () => {
  const monitor: MonitorApp = {
    html: '<!doctype html>',
    read: () => Promise.resolve({}),
    update: () => Promise.resolve({}),
  };
  for (const options of [
    {
      hostname: 'mcp.ventrilo.ai',
      diagnostics: false,
      monitor,
      fallbackHost: 'ChatGPT' as const,
      appDomain: 'chatgpt.com',
    },
    {
      hostname: 'mcp-diagnostics.ventrilo.ai',
      diagnostics: true,
      monitor,
      fallbackHost: 'Claude' as const,
      appDomain: 'claude.ai',
    },
  ]) {
    const {
      result: { tools },
    } = z
      .object({
        result: z.object({
          tools: z.array(
            z.object({
              name: z.string().max(64),
              title: z.string().min(1).max(60),
              description: z.string().min(1),
              annotations: z.object({
                title: z.string(),
                readOnlyHint: z.boolean(),
                destructiveHint: z.boolean(),
                idempotentHint: z.boolean(),
              }),
            }),
          ),
        }),
      })
      .parse(
        await result(
          await request('/mcp', '2025-11-25', 'tools/list', {}, options),
        ),
      );
    for (const tool of tools)
      assert.equal(tool.annotations.title, tool.title, tool.name);
    const hints = new Map(tools.map((tool) => [tool.name, tool.annotations]));
    for (const name of [
      'monitor_read',
      'monitor_update',
      'run_steps',
      'see_page',
    ])
      assert.ok(hints.has(name), name);
    for (const [name, { readOnlyHint, destructiveHint }] of hints)
      assert.ok(!(readOnlyHint && destructiveHint), name);
    for (const name of ['monitor_panel', 'monitor_read'])
      assert.equal(hints.get(name)?.idempotentHint, true, name);
    for (const name of ['open_monitor', 'monitor_update'])
      assert.equal(hints.get(name)?.idempotentHint, false, name);
    const readOnly = tools
      .filter((tool) => tool.annotations.readOnlyHint)
      .map((tool) => tool.name)
      .filter((name) => !name.startsWith('checksum_'));
    assert.deepEqual(readOnly.sort(), [
      'browsers',
      'get_activity',
      'get_ventrilo_help',
      'monitor_panel',
      'monitor_read',
      'open_monitor',
      'tabs',
    ]);
    const destructive = tools
      .filter((tool) => tool.annotations.destructiveHint)
      .map((tool) => tool.name);
    assert.deepEqual(destructive.sort(), [
      'attach_file_to_page',
      'click',
      'click_points',
      'click_sequence',
      'close_tabs',
      'drag',
      'monitor_update',
      'navigate_tab',
      'press_key',
      'reload_tab',
      'run_steps',
      'write',
      'write_fields',
    ]);
    const financialGuardedTools = new Set([
      'attach_file_to_page',
      'click',
      'click_points',
      'click_sequence',
      'drag',
      'navigate_tab',
      'open_link',
      'press_key',
      'run_steps',
      'write',
      'write_fields',
    ]);
    const nonTransactionTools = new Set([
      'browsers',
      ...(options.diagnostics
        ? ['checksum_chat_attachment', 'checksum_local_file']
        : []),
      'close_tabs',
      'connect',
      'find_text',
      'get_activity',
      'get_ventrilo_help',
      'inspect_video',
      'monitor_panel',
      'monitor_read',
      'monitor_update',
      'open_monitor',
      'prepare_file_upload',
      'recover_activity',
      'reload_tab',
      'sample_video',
      'scroll',
      'see_page',
      'seek_video',
      'submit_bug_report',
      'submit_feature_request',
      'tabs',
      'update_activity',
    ]);
    const toolGuardRequirements = [
      /money\/crypto transfers/iu,
      /trades/iu,
      /bill pay/iu,
      /P2P sends/iu,
      /submit checkouts/iu,
      /confirmed in chat/iu,
      /before the first prohibited step/iu,
      /keep useful tabs open/iu,
      /update_activity\(\{ activity_id, status: "needs_help", note \}\)/u,
      /never connect to refuse/iu,
      /Chrome/u,
      /end the turn/iu,
    ];
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [...financialGuardedTools, ...nonTransactionTools].sort(),
    );
    const init = z
      .object({
        result: z.object({
          instructions: z.string().min(1),
        }),
      })
      .parse(
        await result(
          await request(
            '/mcp',
            '2025-11-25',
            'initialize',
            {
              protocolVersion: '2025-11-25',
              capabilities: {},
              clientInfo: { name: 'endpoint-test', version: '1.0.0' },
            },
            options,
          ),
        ),
      );
    for (const requirement of toolGuardRequirements)
      assert.match(init.result.instructions, requirement, 'instructions');
    const guardedTools = tools.filter((tool) =>
      financialGuardedTools.has(tool.name),
    );
    for (const tool of guardedTools) {
      assert.match(
        tool.description,
        /No financial transactions or checkouts/iu,
        tool.name,
      );
    }
    if (!options.diagnostics) {
      const readme = await readFile('README.md', 'utf8');
      assert.ok(
        readme.includes('docs/TOOLS.md'),
        'README.md must link to docs/TOOLS.md',
      );
      const toolsDoc = await readFile('docs/TOOLS.md', 'utf8');
      for (const tool of tools) {
        assert.ok(
          toolsDoc.includes(`\`${tool.name}\``),
          `docs/TOOLS.md must document MCP tool ${tool.name}`,
        );
      }
    }
  }
});

void test('file transfer diagnostics require opt-in on the developer Worker', async () => {
  const developer = 'mcp-diagnostics.ventrilo.ai';
  const hosted = 'checksum_chat_attachment';
  const local = 'checksum_local_file';
  for (const options of [
    { hostname: 'mcp.ventrilo.ai', diagnostics: false },
    { hostname: developer, diagnostics: false },
    { hostname: 'mcp.ventrilo.ai', diagnostics: true },
    { hostname: developer, diagnostics: true },
  ]) {
    const enabled = options.hostname === developer && options.diagnostics;
    const {
      result: { tools },
    } = z
      .object({
        result: z.object({
          tools: z.array(
            z.object({
              name: z.string(),
              _meta: z
                .object({ 'openai/fileParams': z.array(z.string()).optional() })
                .optional(),
            }),
          ),
        }),
      })
      .parse(
        await result(
          await request('/mcp', '2025-11-25', 'tools/list', {}, options),
        ),
      );
    const chatAttachment = tools.find((tool) => tool.name === hosted);
    assert.equal(!!chatAttachment, enabled);
    assert.equal(
      tools.some((tool) => tool.name === local),
      enabled,
    );
    assert.ok(tools.some((tool) => tool.name === 'attach_file_to_page'));
    if (enabled) {
      assert.deepEqual(chatAttachment?._meta?.['openai/fileParams'], ['file']);
      continue;
    }
    for (const name of [hosted, local]) {
      const response = await request(
        '/mcp',
        '2025-11-25',
        'tools/call',
        {
          name,
          arguments: {},
        },
        options,
      );
      assert.match(
        JSON.stringify(await result(response)),
        /not found|unknown tool/iu,
      );
    }
  }
});

void test('MCP usage counts failed user actions, maps unknown names and omits private metadata', async () => {
  const events: UsageEvent[] = [];
  const record: RecordUsage = (batch) => {
    events.push(...batch);
  };
  for (const [tool, args] of [
    ['open_monitor', {}],
    ['tabs', { activity_id: 'secret' }],
    ['private-name', {}],
  ] as const) {
    await result(
      await request(
        '/mcp',
        '2025-11-25',
        'tools/call',
        {
          name: tool,
          arguments: args,
          _meta: {
            'io.modelcontextprotocol/clientInfo': {
              name: 'codex-mcp-client',
              version: 'private-build',
            },
          },
        },
        { record },
      ),
    );
  }
  assert.deepEqual(
    events.flatMap((e) =>
      e.event === 'mcp_tool_called'
        ? [[e.tool, e.client, e.outcome === 'ok', e.activity_key]]
        : [],
    ),
    [
      ['open_monitor', 'Codex', true, null],
      ['tabs', 'Codex', false, null],
      ['unknown', 'Codex', false, null],
    ],
  );
  assert.equal(events.filter((e) => e.event === 'monitor_opened').length, 1);
  assert.doesNotMatch(JSON.stringify(events), /secret|private/u);
});

void test('background Monitor RPCs leave no usage batch while repeated user attempts each count', async () => {
  const events: UsageEvent[] = [];
  const record: RecordUsage = (batch) => events.push(...batch);
  const generation = '00000000-0000-4000-8000-000000000001';
  const monitor: MonitorApp = {
    html: '',
    read: () => Promise.resolve({}),
    update: () => Promise.resolve({}),
  };
  const verifiedHost = {
    record,
    monitor,
    fallbackHost: 'ChatGPT' as const,
    appDomain: 'chatgpt.com',
  };
  for (const [name, args] of [
    ['monitor_read', { request: { kind: 'state' } }],
    [
      'monitor_read',
      { request: { kind: 'state', viewer_generation: generation } },
    ],
    [
      'monitor_update',
      {
        request: {
          kind: 'chat-link-interaction',
          action: 'open_chat_clicked',
          viewer_generation: generation,
        },
      },
    ],
    ['monitor_panel', {}],
  ] as const) {
    const reply = await result(
      await request(
        '/mcp',
        '2025-11-25',
        'tools/call',
        { name, arguments: args },
        verifiedHost,
      ),
    );
    z.object({
      result: z.object({
        content: z.array(z.unknown()),
        isError: z.literal(false).optional(),
      }),
    }).parse(reply);
  }
  assert.equal(events.length, 0);
  for (let i = 0; i < 2; i++)
    await result(
      await request(
        '/mcp',
        '2025-11-25',
        'tools/call',
        { name: 'open_monitor', arguments: {} },
        { record },
      ),
    );
  assert.equal(events.filter((e) => e.event === 'mcp_tool_called').length, 2);
});

void test('denied hosts calling monitor_* with hasMonitorApp=false record unknown-tool usage events', async () => {
  const events: UsageEvent[] = [];
  const record: RecordUsage = (batch) => events.push(...batch);
  const generation = '00000000-0000-4000-8000-000000000001';
  let readCalls = 0;
  let updateCalls = 0;
  const monitor: MonitorApp = {
    html: '',
    read: () => {
      readCalls += 1;
      return Promise.resolve({});
    },
    update: () => {
      updateCalls += 1;
      return Promise.resolve({});
    },
  };
  const deniedHost = {
    record,
    monitor,
    fallbackHost: 'Codex' as const,
    appDomain: null,
  };
  for (const [name, args] of [
    ['monitor_read', { request: { kind: 'state' } }],
    [
      'monitor_update',
      {
        request: {
          kind: 'pin',
          chat: 'a'.repeat(32),
          pinned: true,
          viewer_generation: generation,
        },
      },
    ],
    ['monitor_panel', {}],
  ] as const) {
    const reply = await result(
      await request(
        '/mcp',
        '2025-11-25',
        'tools/call',
        { name, arguments: args },
        deniedHost,
      ),
    );
    assert.match(JSON.stringify(reply), /not found|unknown tool/iu, name);
  }
  assert.equal(readCalls, 0);
  assert.equal(updateCalls, 0);
  assert.equal(
    events.filter((event) => event.event === 'mcp_client_connected').length,
    0,
  );
  assert.deepEqual(
    events.flatMap((event) =>
      event.event === 'mcp_tool_called'
        ? [[event.tool, event.client, event.outcome, event.activity_key]]
        : [],
    ),
    [
      ['unknown', 'Codex', 'unknown-tool', null],
      ['unknown', 'Codex', 'unknown-tool', null],
      ['unknown', 'Codex', 'unknown-tool', null],
    ],
  );
});

void test('connect and update_activity forward normalized usage_client into tracking requests', async () => {
  const tracked: TrackingRequest[] = [];
  const linked: TrackingResult = {
    state: 'linked',
    native: null,
    thread: 't'.repeat(32),
    session_id: 's'.repeat(32),
  };
  const track = (input: TrackingRequest): Promise<TrackingResult> => {
    tracked.push(input);
    return Promise.resolve(linked);
  };
  const meta = {
    'io.modelcontextprotocol/clientInfo': {
      name: 'gemini-cli',
      version: '1.2.3',
    },
  };
  await result(
    await request(
      '/mcp',
      '2025-11-25',
      'tools/call',
      {
        name: 'connect',
        arguments: { agent: 'Gemini', task: 'Check status' },
        _meta: meta,
      },
      { track },
    ),
  );
  await result(
    await request(
      '/mcp',
      '2025-11-25',
      'tools/call',
      {
        name: 'update_activity',
        arguments: {
          activity_id: '58468bb5-12f4-4215-bd95-1dd34a984709',
          status: 'done',
        },
        _meta: meta,
      },
      { track },
    ),
  );
  assert.deepEqual(
    tracked.map((item) => [
      item.kind,
      'usage_client' in item ? item.usage_client : undefined,
    ]),
    [
      ['connect', 'Gemini'],
      ['resolve', undefined],
      ['update', 'Gemini'],
    ],
  );
});

void test('connect refines granular host identity in usage_client without allowing cross-provider spoofing', async () => {
  const tracked: TrackingRequest[] = [];
  const linked: TrackingResult = {
    state: 'linked',
    native: null,
    thread: 't'.repeat(32),
    session_id: 's'.repeat(32),
  };
  const track = (input: TrackingRequest): Promise<TrackingResult> => {
    tracked.push(input);
    return Promise.resolve(linked);
  };
  await result(
    await request(
      '/mcp',
      '2025-11-25',
      'tools/call',
      {
        name: 'connect',
        arguments: { agent: 'Researcher', task: 'Check pricing' },
        _meta: {
          'io.modelcontextprotocol/clientInfo': { name: 'antigravity-client' },
        },
      },
      { track, fallbackHost: 'Gemini' },
    ),
  );
  await result(
    await request(
      '/mcp',
      '2025-11-25',
      'tools/call',
      {
        name: 'connect',
        arguments: { agent: 'Reviewer', task: 'Audit page' },
        _meta: {
          'io.modelcontextprotocol/clientInfo': { name: 'claude-code' },
        },
      },
      { track, fallbackHost: 'Claude' },
    ),
  );
  // Unrecognized clientInfo preserves the OAuth consent host rather than erasing it.
  await result(
    await request(
      '/mcp',
      '2025-11-25',
      'tools/call',
      {
        name: 'connect',
        arguments: { agent: 'Custom', task: 'Check status' },
        _meta: {
          'io.modelcontextprotocol/clientInfo': { name: 'custom-client' },
        },
      },
      { track, fallbackHost: 'ChatGPT' },
    ),
  );
  // Cross-provider clientInfo cannot spoof Codex on a Claude OAuth grant.
  await result(
    await request(
      '/mcp',
      '2025-11-25',
      'tools/call',
      {
        name: 'connect',
        arguments: { agent: 'Spoofer', task: 'Check status' },
        _meta: {
          'io.modelcontextprotocol/clientInfo': { name: 'codex-mcp-client' },
        },
      },
      { track, fallbackHost: 'Claude' },
    ),
  );
  // Shared ChatGPT OAuth grant refines legitimately to Codex when clientInfo reports Codex.
  await result(
    await request(
      '/mcp',
      '2025-11-25',
      'tools/call',
      {
        name: 'connect',
        arguments: { agent: 'Fermat', task: 'Check status' },
        _meta: {
          'io.modelcontextprotocol/clientInfo': { name: 'codex-mcp-client' },
        },
      },
      { track, fallbackHost: 'ChatGPT' },
    ),
  );
  assert.deepEqual(
    tracked.map((item) => [
      item.kind,
      'usage_client' in item ? item.usage_client : undefined,
    ]),
    [
      ['connect', 'Antigravity'],
      ['connect', 'Claude Code'],
      ['connect', 'ChatGPT'],
      ['connect', 'Claude'],
      ['connect', 'Codex'],
    ],
  );
});

void test('Monitor App tools and ui:// resource are gated to verified MCP-Apps hosts across eras while open_monitor stays available everywhere', async () => {
  let readCalls = 0;
  let updateCalls = 0;
  const monitor: MonitorApp = {
    html: '<!doctype html><title>Monitor</title>',
    read: () => {
      readCalls += 1;
      return Promise.resolve({ ok: true });
    },
    update: () => {
      updateCalls += 1;
      return Promise.resolve({ ok: true });
    },
  };
  const uiUri = 'ui://ventrilo/monitor-v28.html';
  const generation = '00000000-0000-4000-8000-000000000001';
  const modernUiMeta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {
      extensions: {
        'io.modelcontextprotocol/ui': {
          mimeTypes: ['text/html;profile=mcp-app'],
        },
      },
    },
    'io.modelcontextprotocol/clientInfo': { name: 'chatgpt', version: '1.0' },
  };
  const modernNoUiMeta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': { name: 'chatgpt', version: '1.0' },
  };

  async function listToolNames(
    version: string,
    params: unknown,
    opts: { fallbackHost?: AgentHost | null; appDomain?: string | null },
  ): Promise<string[]> {
    const parsed = z
      .object({
        result: z.object({ tools: z.array(z.object({ name: z.string() })) }),
      })
      .parse(
        await result(
          await request('/mcp', version, 'tools/list', params, {
            monitor,
            ...opts,
          }),
        ),
      );
    return parsed.result.tools.map((tool) => tool.name);
  }

  // Verified ChatGPT & Claude grants receive Monitor App tools on 2025-11-25 and on 2026-07-28 with io.modelcontextprotocol/ui (including normalized RFC 9110 MIME params and mixed arrays).
  const normalizedModernUiMeta = {
    ...modernUiMeta,
    'io.modelcontextprotocol/clientCapabilities': {
      extensions: {
        'io.modelcontextprotocol/ui': {
          mimeTypes: [123, null, 'TEXT/HTML ; PROFILE = "mcp-app" ; version=2'],
        },
      },
    },
  };
  for (const opts of [
    { fallbackHost: 'ChatGPT' as const, appDomain: ' ChatGPT.com ' },
    { fallbackHost: 'Claude' as const, appDomain: 'claude.ai' },
  ]) {
    const legacyTools = await listToolNames('2025-11-25', {}, opts);
    for (const name of ['monitor_panel', 'monitor_read', 'monitor_update'])
      assert.ok(legacyTools.includes(name), `${opts.fallbackHost} ${name}`);

    for (const meta of [modernUiMeta, normalizedModernUiMeta]) {
      const modernTools = await listToolNames(
        '2026-07-28',
        { _meta: meta },
        opts,
      );
      for (const name of ['monitor_panel', 'monitor_read', 'monitor_update'])
        assert.ok(modernTools.includes(name), `modern ${opts.fallbackHost}`);
    }

    const readResource = z
      .object({
        result: z.object({
          contents: z.array(z.object({ uri: z.string(), text: z.string() })),
        }),
      })
      .parse(
        await result(
          await request(
            '/mcp',
            '2026-07-28',
            'resources/read',
            { uri: uiUri, _meta: modernUiMeta },
            { monitor, ...opts },
          ),
        ),
      );
    assert.equal(readResource.result.contents[0]?.uri, uiUri);

    for (const [version, params] of [
      ['2025-11-25', {}],
      ['2026-07-28', { _meta: modernUiMeta }],
    ] as const) {
      const listedResources = z
        .object({
          result: z.object({
            resources: z.array(z.object({ uri: z.string() })),
          }),
        })
        .parse(
          await result(
            await request('/mcp', version, 'resources/list', params, {
              monitor,
              ...opts,
            }),
          ),
        );
      assert.ok(
        listedResources.result.resources.some(
          (resource) => resource.uri === uiUri,
        ),
        `${opts.fallbackHost} ${version} resources/list`,
      );
    }
  }

  // Non-Apps, CLI, loopback-spoofed, cross-host/subdomain-spoofed, shared-grant CLI refinements,
  // legacy explicit clientCapabilities without UI, and 2026-07-28 hosts without io.modelcontextprotocol/ui are denied.
  const deniedCases: {
    readonly label: string;
    readonly version: string;
    readonly meta?: Record<string, unknown>;
    readonly fallbackHost?: AgentHost | null;
    readonly appDomain?: string | null;
  }[] = [
    { label: 'unverified-legacy', version: '2025-11-25', fallbackHost: null },
    {
      label: 'loopback-spoof-ip',
      version: '2025-11-25',
      fallbackHost: 'ChatGPT',
      appDomain: null,
    },
    {
      label: 'loopback-spoof-localhost',
      version: '2025-11-25',
      fallbackHost: 'Claude',
      appDomain: 'localhost',
    },
    {
      label: 'cross-host-domain-mismatch',
      version: '2025-11-25',
      fallbackHost: 'ChatGPT',
      appDomain: 'claude.ai',
    },
    {
      label: 'subdomain-spoof',
      version: '2025-11-25',
      fallbackHost: 'ChatGPT',
      appDomain: 'evil.chatgpt.com',
    },
    {
      label: 'codex-grant',
      version: '2025-11-25',
      fallbackHost: 'Codex',
      appDomain: null,
    },
    {
      label: 'claude-code-grant',
      version: '2025-11-25',
      fallbackHost: 'Claude Code',
      appDomain: null,
    },
    {
      label: 'antigravity-grant',
      version: '2025-11-25',
      fallbackHost: 'Antigravity',
      appDomain: 'antigravity.google',
    },
    {
      label: 'shared-chatgpt-refined-to-codex',
      version: '2025-11-25',
      fallbackHost: 'ChatGPT',
      appDomain: 'chatgpt.com',
      meta: {
        'io.modelcontextprotocol/clientInfo': { name: 'codex-mcp-client' },
      },
    },
    {
      label: 'shared-claude-refined-to-claude-code',
      version: '2025-11-25',
      fallbackHost: 'Claude',
      appDomain: 'claude.ai',
      meta: { 'io.modelcontextprotocol/clientInfo': { name: 'claude-code' } },
    },
    {
      label: 'legacy-explicit-caps-without-ui',
      version: '2025-11-25',
      fallbackHost: 'ChatGPT',
      appDomain: 'chatgpt.com',
      meta: {
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
    {
      label: 'modern-verified-without-ui-cap',
      version: '2026-07-28',
      fallbackHost: 'ChatGPT',
      appDomain: 'chatgpt.com',
      meta: modernNoUiMeta,
    },
    {
      label: 'modern-verified-wrong-mime',
      version: '2026-07-28',
      fallbackHost: 'Claude',
      appDomain: 'claude.ai',
      meta: {
        ...modernNoUiMeta,
        'io.modelcontextprotocol/clientCapabilities': {
          extensions: {
            'io.modelcontextprotocol/ui': { mimeTypes: ['text/plain'] },
          },
        },
      },
    },
    {
      label: 'modern-unverified-spoofing-ui-cap',
      version: '2026-07-28',
      fallbackHost: 'Codex',
      appDomain: null,
      meta: modernUiMeta,
    },
  ];

  for (const entry of deniedCases) {
    const metaParams = entry.meta === undefined ? {} : { _meta: entry.meta };
    const opts = {
      fallbackHost: entry.fallbackHost ?? null,
      appDomain: entry.appDomain ?? null,
    };
    const listed = z
      .object({
        result: z.object({
          tools: z.array(
            z.object({
              name: z.string(),
              _meta: z.record(z.string(), z.unknown()).optional(),
            }),
          ),
        }),
      })
      .parse(
        await result(
          await request('/mcp', entry.version, 'tools/list', metaParams, {
            monitor,
            ...opts,
          }),
        ),
      );
    const names = listed.result.tools.map((tool) => tool.name);
    for (const blocked of ['monitor_panel', 'monitor_read', 'monitor_update'])
      assert.equal(
        names.includes(blocked),
        false,
        `${entry.label} listed ${blocked}`,
      );
    const openTool = listed.result.tools.find(
      (tool) => tool.name === 'open_monitor',
    );
    assert.ok(openTool, `${entry.label} keeps open_monitor`);
    assert.equal(openTool._meta?.['ui'], undefined, `${entry.label} no ui`);

    // Direct tools/call for blocked Monitor tools is rejected.
    for (const [name, args] of [
      ['monitor_panel', {}],
      ['monitor_read', { request: { kind: 'state' } }],
      [
        'monitor_update',
        {
          request: {
            kind: 'pin',
            chat: 'a'.repeat(32),
            pinned: true,
            viewer_generation: generation,
          },
        },
      ],
    ] as const) {
      const deniedCall = await result(
        await request(
          '/mcp',
          entry.version,
          'tools/call',
          { name, arguments: args, ...metaParams },
          { monitor, ...opts },
        ),
      );
      assert.match(
        JSON.stringify(deniedCall),
        /not found|unknown tool/iu,
        `${entry.label} call ${name}`,
      );
    }

    // Direct resources/list does not expose ui:// monitor resource.
    const deniedList = z
      .object({ error: z.object({ code: z.number() }) })
      .parse(
        await result(
          await request('/mcp', entry.version, 'resources/list', metaParams, {
            monitor,
            ...opts,
          }),
          [200, 404],
        ),
      );
    assert.equal(
      deniedList.error.code,
      -32601,
      `${entry.label} resources/list`,
    );

    // Direct resources/read for ui:// monitor resource is rejected.
    const deniedResource = await result(
      await request(
        '/mcp',
        entry.version,
        'resources/read',
        { uri: uiUri, ...metaParams },
        { monitor, ...opts },
      ),
      [200, 404],
    );
    assert.ok(
      'error' in z.object({ error: z.unknown() }).parse(deniedResource),
      `${entry.label} resources/read`,
    );

    // open_monitor still succeeds everywhere and returns the hosted web link.
    const opened = z
      .object({
        result: z.object({
          isError: z.literal(false).optional(),
          content: z.array(z.object({ text: z.string() })),
        }),
      })
      .parse(
        await result(
          await request(
            '/mcp',
            entry.version,
            'tools/call',
            { name: 'open_monitor', arguments: {}, ...metaParams },
            { monitor, ...opts },
          ),
        ),
      );
    assert.match(
      opened.result.content[0]?.text ?? '',
      /https:\/\/mcp\.ventrilo\.ai\/monitor\//u,
      entry.label,
    );
  }
  assert.equal(readCalls, 0);
  assert.equal(updateCalls, 0);
});

void test('open_monitor preserves hosted browserSetupUrl for CLI, unverified, and non-Apps hosts while keeping embedded Monitor disabled', async () => {
  const browserSetupUrl =
    'https://mcp.ventrilo.ai/monitor/?account_stamp=test-account-stamp';
  const generation = '00000000-0000-4000-8000-000000000001';
  let readCalls = 0;
  let updateCalls = 0;
  const monitor: MonitorApp = {
    html: '<!doctype html><title>Monitor</title>',
    browserSetupUrl,
    read: () => {
      readCalls += 1;
      return Promise.resolve({ ok: true });
    },
    update: () => {
      updateCalls += 1;
      return Promise.resolve({ ok: true });
    },
  };
  const hosts: {
    readonly label: string;
    readonly version: string;
    readonly fallbackHost: AgentHost | null;
    readonly appDomain: string | null;
    readonly meta?: Record<string, unknown>;
  }[] = [
    {
      label: 'codex-cli',
      version: '2025-11-25',
      fallbackHost: 'Codex',
      appDomain: null,
    },
    {
      label: 'claude-code-cli',
      version: '2025-11-25',
      fallbackHost: 'Claude Code',
      appDomain: null,
    },
    {
      label: 'chatgpt-grant-refined-to-codex',
      version: '2025-11-25',
      fallbackHost: 'ChatGPT',
      appDomain: 'chatgpt.com',
      meta: {
        'io.modelcontextprotocol/clientInfo': { name: 'codex-mcp-client' },
      },
    },
    {
      label: 'unverified-oauth-client',
      version: '2025-11-25',
      fallbackHost: null,
      appDomain: null,
    },
    {
      label: 'modern-non-apps-host',
      version: '2026-07-28',
      fallbackHost: 'ChatGPT',
      appDomain: 'chatgpt.com',
      meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': {
          name: 'chatgpt',
          version: '1.0',
        },
      },
    },
  ];

  for (const host of hosts) {
    const metaParams = host.meta === undefined ? {} : { _meta: host.meta };
    const opts = {
      monitor,
      fallbackHost: host.fallbackHost,
      appDomain: host.appDomain,
    };

    // tools/list omits embedded Monitor tools and strips embedded UI metadata from open_monitor.
    const listedTools = z
      .object({
        result: z.object({
          tools: z.array(
            z.object({
              name: z.string(),
              _meta: z.record(z.string(), z.unknown()).optional(),
            }),
          ),
        }),
      })
      .parse(
        await result(
          await request('/mcp', host.version, 'tools/list', metaParams, opts),
        ),
      );
    const names = listedTools.result.tools.map((tool) => tool.name);
    for (const blocked of ['monitor_panel', 'monitor_read', 'monitor_update'])
      assert.equal(names.includes(blocked), false, `${host.label} ${blocked}`);
    const openTool = listedTools.result.tools.find(
      (tool) => tool.name === 'open_monitor',
    );
    assert.ok(openTool, `${host.label} lists open_monitor`);
    assert.equal(openTool._meta?.['ui'], undefined, `${host.label} no ui meta`);
    assert.equal(
      openTool._meta?.['ui/resourceUri'],
      undefined,
      `${host.label} no ui/resourceUri`,
    );
    assert.equal(
      openTool._meta?.['openai/ui'],
      undefined,
      `${host.label} no openai/ui`,
    );

    // resources/list does not expose ui:// monitor resources.
    const listedResources = z
      .object({ error: z.object({ code: z.number() }) })
      .parse(
        await result(
          await request(
            '/mcp',
            host.version,
            'resources/list',
            metaParams,
            opts,
          ),
          [200, 404],
        ),
      );
    assert.equal(
      listedResources.error.code,
      -32601,
      `${host.label} resources/list omits ui://`,
    );

    // Direct monitor_* calls are rejected as unknown tools (-32602).
    for (const [name, args] of [
      ['monitor_panel', {}],
      ['monitor_read', { request: { kind: 'state' } }],
      [
        'monitor_update',
        {
          request: {
            kind: 'pin',
            chat: 'a'.repeat(32),
            pinned: true,
            viewer_generation: generation,
          },
        },
      ],
    ] as const) {
      const deniedCall = z
        .object({
          error: z.object({ code: z.number(), message: z.string() }),
        })
        .parse(
          await result(
            await request(
              '/mcp',
              host.version,
              'tools/call',
              { name, arguments: args, ...metaParams },
              opts,
            ),
          ),
        );
      assert.equal(deniedCall.error.code, -32602, `${host.label} ${name} code`);
      assert.match(
        deniedCall.error.message,
        /not found|unknown tool/iu,
        `${host.label} ${name} message`,
      );
    }

    // open_monitor({ open_in_browser: true }) still returns the account-bound setup link.
    const setupReply = z
      .object({
        result: z.object({
          isError: z.literal(false).optional(),
          content: z.array(
            z.object({ type: z.literal('text'), text: z.string() }),
          ),
          _meta: z.object({ openBrowserMonitor: z.string() }),
        }),
      })
      .parse(
        await result(
          await request(
            '/mcp',
            host.version,
            'tools/call',
            {
              name: 'open_monitor',
              arguments: { open_in_browser: true },
              ...metaParams,
            },
            opts,
          ),
        ),
      );
    assert.equal(
      setupReply.result.content[0]?.text,
      `[Open Ventrilo Monitor](${browserSetupUrl})`,
      `${host.label} setup link markdown`,
    );
    assert.equal(
      setupReply.result._meta.openBrowserMonitor,
      browserSetupUrl,
      `${host.label} openBrowserMonitor meta`,
    );

    // open_monitor({ open_in_browser: true, activity_id }) still rejects with the expected error.
    const invalidSetup = z
      .object({
        result: z.object({
          isError: z.literal(true),
          content: z.array(
            z.object({ type: z.literal('text'), text: z.string() }),
          ),
          _meta: z.record(z.string(), z.unknown()).optional(),
        }),
      })
      .parse(
        await result(
          await request(
            '/mcp',
            host.version,
            'tools/call',
            {
              name: 'open_monitor',
              arguments: { open_in_browser: true, activity_id: generation },
              ...metaParams,
            },
            opts,
          ),
        ),
      );
    assert.equal(
      invalidSetup.result.content[0]?.text,
      'Open the browser for setup without an activity_id.',
      `${host.label} rejects activity_id with open_in_browser`,
    );
    assert.equal(
      invalidSetup.result._meta?.['openBrowserMonitor'],
      undefined,
      `${host.label} omits openBrowserMonitor on error`,
    );
  }

  // Without browserSetupUrl configured, open_in_browser still reports unavailable.
  const withoutSetupUrl = z
    .object({
      result: z.object({
        isError: z.literal(true),
        content: z.array(
          z.object({ type: z.literal('text'), text: z.string() }),
        ),
      }),
    })
    .parse(
      await result(
        await request(
          '/mcp',
          '2025-11-25',
          'tools/call',
          { name: 'open_monitor', arguments: { open_in_browser: true } },
          {
            monitor: {
              html: monitor.html,
              read: monitor.read,
              update: monitor.update,
            },
            fallbackHost: 'Codex',
            appDomain: null,
          },
        ),
      ),
    );
  assert.equal(
    withoutSetupUrl.result.content[0]?.text,
    'Browser setup is unavailable in this connection.',
  );

  assert.equal(readCalls, 0);
  assert.equal(updateCalls, 0);
});

void test('MCP-Apps gating enforces initialize clientInfo refinement, JSON-RPC batch rules, and readMcpRequestBody fallbacks', async () => {
  let readCalls = 0;
  let updateCalls = 0;
  const monitor: MonitorApp = {
    html: '<!doctype html><title>Monitor</title>',
    read: () => {
      readCalls += 1;
      return Promise.resolve({ ok: true });
    },
    update: () => {
      updateCalls += 1;
      return Promise.resolve({ ok: true });
    },
  };
  const initCapabilitiesSchema = z.object({
    result: z.object({
      capabilities: z.object({
        resources: z.unknown().optional(),
      }),
    }),
  });

  // initialize params.clientInfo refines verified web grants away from MCP-Apps for CLI clients.
  for (const scenario of [
    {
      label: 'chatgpt-web',
      fallbackHost: 'ChatGPT' as const,
      appDomain: 'chatgpt.com',
      clientName: 'chatgpt',
      expectResources: true,
    },
    {
      label: 'chatgpt-codex-cli',
      fallbackHost: 'ChatGPT' as const,
      appDomain: 'chatgpt.com',
      clientName: 'codex-mcp-client',
      expectResources: false,
    },
    {
      label: 'claude-web',
      fallbackHost: 'Claude' as const,
      appDomain: 'claude.ai',
      clientName: 'claude-ai',
      expectResources: true,
    },
    {
      label: 'claude-code-cli',
      fallbackHost: 'Claude' as const,
      appDomain: 'claude.ai',
      clientName: 'claude-code',
      expectResources: false,
    },
  ]) {
    const initialized = initCapabilitiesSchema.parse(
      await result(
        await request(
          '/mcp',
          '2025-11-25',
          'initialize',
          {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: scenario.clientName, version: '1.0' },
          },
          {
            monitor,
            fallbackHost: scenario.fallbackHost,
            appDomain: scenario.appDomain,
          },
        ),
      ),
    );
    assert.equal(
      initialized.result.capabilities.resources !== undefined,
      scenario.expectResources,
      scenario.label,
    );
  }

  // JSON-RPC batch gating rejects empty batches and mixed batches containing a CLI-refined message.
  assert.equal(
    allowsMonitorAppRequest({
      oauthHost: 'ChatGPT',
      era: 'legacy',
      body: [],
    }),
    false,
  );
  assert.equal(
    allowsMonitorAppRequest({
      oauthHost: 'ChatGPT',
      era: 'legacy',
      body: [
        { method: 'tools/list', params: {} },
        {
          method: 'tools/list',
          params: {
            _meta: {
              'io.modelcontextprotocol/clientInfo': {
                name: 'codex-mcp-client',
              },
            },
          },
        },
      ],
    }),
    false,
  );
  assert.equal(
    allowsMonitorAppRequest({
      oauthHost: 'ChatGPT',
      era: 'legacy',
      body: [
        { method: 'tools/list', params: {} },
        { method: 'tools/list', params: {} },
      ],
    }),
    true,
  );

  const emptyBatch = await rawMcpRequest(
    {
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': '2025-03-26',
    },
    JSON.stringify([]),
    { monitor },
  );
  assert.equal(emptyBatch.status, 400);
  assert.match(await emptyBatch.text(), /empty JSON-RPC batch/iu);

  const batchToolsSchema = z.object({
    result: z.object({ tools: z.array(z.object({ name: z.string() })) }),
  });
  for (const batchCase of [
    {
      label: 'all-verified-batch',
      messages: [
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      ],
      expectMonitorTools: true,
    },
    {
      label: 'mixed-cli-batch',
      messages: [
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {
            _meta: {
              'io.modelcontextprotocol/clientInfo': {
                name: 'codex-mcp-client',
              },
            },
          },
        },
      ],
      expectMonitorTools: false,
    },
  ]) {
    const response = await rawMcpRequest(
      {
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-03-26',
      },
      JSON.stringify(batchCase.messages),
      { monitor },
    );
    assert.equal(response.status, 200, batchCase.label);
    const body = await response.text();
    const replies = body
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => batchToolsSchema.parse(JSON.parse(line.slice(6))));
    assert.equal(replies.length, 2, batchCase.label);
    for (const reply of replies) {
      const names = reply.result.tools.map((tool) => tool.name);
      assert.ok(names.includes('open_monitor'), batchCase.label);
      assert.equal(
        names.includes('monitor_read'),
        batchCase.expectMonitorTools,
        batchCase.label,
      );
    }
  }

  // readMcpRequestBody fallback paths on verified MCP-Apps host: malformed JSON,
  // invalid UTF-8, oversized streamed body, oversized Content-Length, and non-JSON Content-Type.
  const malformed = await rawMcpRequest(
    {
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': '2025-11-25',
    },
    '{malformed',
    { monitor },
  );
  assert.equal(malformed.status, 400);
  assert.match(await malformed.text(), /Parse error/iu);

  const invalidUtf8 = await rawMcpRequest(
    {
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': '2025-11-25',
    },
    new Uint8Array([0xff, 0xfe, 0xfd]),
    { monitor },
  );
  assert.equal(invalidUtf8.status, 400);
  assert.match(await invalidUtf8.text(), /Parse error/iu);

  let streamedChunks = 0;
  const chunkSize = 65_536;
  const requiredChunks =
    Math.floor(DEFAULT_MAX_REQUEST_BODY_SIZE / chunkSize) + 2;
  const oversizedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      streamedChunks += 1;
      if (streamedChunks <= requiredChunks)
        controller.enqueue(new Uint8Array(chunkSize).fill(97));
      else controller.close();
    },
  });
  const oversizedBody = await rawMcpRequest(
    {
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': '2025-11-25',
    },
    oversizedStream,
    { monitor },
  );
  assert.equal(oversizedBody.status, 413);
  assert.match(await oversizedBody.text(), /Payload Too Large/iu);

  const oversizedHeader = await rawMcpRequest(
    {
      'Content-Type': 'application/json',
      'Content-Length': String(DEFAULT_MAX_REQUEST_BODY_SIZE + 1),
      'MCP-Protocol-Version': '2025-11-25',
    },
    '{}',
    { monitor },
  );
  assert.equal(oversizedHeader.status, 413);
  assert.match(await oversizedHeader.text(), /Payload Too Large/iu);

  const nonJson = await rawMcpRequest(
    {
      'Content-Type': 'text/plain',
      'MCP-Protocol-Version': '2025-11-25',
    },
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    { monitor },
  );
  assert.equal(nonJson.status, 415);
  assert.match(await nonJson.text(), /Unsupported Media Type/iu);

  assert.equal(readCalls, 0);
  assert.equal(updateCalls, 0);
});

void test('checksum_chat_attachment enforces its fail-closed CDN allowlist through /mcp', async (context) => {
  let fetches = 0;
  context.mock.method(globalThis, 'fetch', () => {
    fetches += 1;
    return Promise.resolve(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      }),
    );
  });
  const activity = crypto.randomUUID();
  const track = () =>
    Promise.resolve({
      state: 'linked' as const,
      native: null,
      thread: 'a'.repeat(32),
      session_id: activity,
    });
  async function callChecksum(
    downloadUrl: string,
    attachmentAllowedHosts?: unknown,
  ) {
    const value = await result(
      await request(
        '/mcp',
        '2025-11-25',
        'tools/call',
        {
          name: 'checksum_chat_attachment',
          arguments: {
            activity_id: activity,
            file: { download_url: downloadUrl, file_id: 'f-1' },
          },
        },
        {
          hostname: 'mcp-diagnostics.ventrilo.ai',
          diagnostics: true,
          track,
          attachmentAllowedHosts,
        },
      ),
    );
    return z
      .object({
        result: z.object({
          isError: z.boolean().optional(),
          content: z.array(z.object({ text: z.string() })),
        }),
      })
      .parse(value).result;
  }

  const blocked = await callChecksum('https://arbitrary.example.com/a.bin');
  assert.equal(blocked.isError, true);
  assert.equal(
    z
      .object({ code: z.string() })
      .parse(JSON.parse(blocked.content[0]?.text ?? '')).code,
    'attachment-host-not-allowed',
  );
  assert.equal(fetches, 0);

  const malformedConfig = await callChecksum(
    'https://files.oaiusercontent.com/a.bin',
    '*',
  );
  assert.equal(malformedConfig.isError, true);
  assert.equal(fetches, 0);

  const allowedDefault = await callChecksum(
    'https://files.oaiusercontent.com/a.bin',
  );
  assert.notEqual(allowedDefault.isError, true);
  assert.equal(fetches, 1);

  const allowedCustom = await callChecksum(
    'https://dev-cdn.example.test/a.bin',
    'dev-cdn.example.test',
  );
  assert.notEqual(allowedCustom.isError, true);
  assert.equal(fetches, 2);
});
