import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import type { DurableObjectNamespace } from '@cloudflare/workers-types/index.ts';
import {
  clickBrowser,
  seeBrowserPage,
} from '../../src/browser-bridge/server.ts';
import type { RecordUsage, UsageEvent } from '../../src/analytics/index.ts';
import {
  handleMcpRequest,
  type BrowserOperations,
  type BrowserDiscoveryOperations,
} from '../../src/mcp/index.ts';
import {
  activityReminder,
  connectReminder,
  withActivity,
} from '../../src/mcp/activity.ts';
import { missingChatUrlHint } from '../../src/mcp/chat-origin.ts';
import { nativeSessionKey, type TrackSession } from '../../src/mcp/session.ts';
import {
  activityKey,
  trackingRecovery,
  type ActivityControl,
  type ActivityReport,
  type AgentHost,
  type TrackingRequest,
} from '../../src/monitor/index.ts';
import {
  BrowserOperationError,
  pageViewSchema,
  readOnlyPdfView,
  type ThreadContext,
} from '../../src/browser-bridge/index.ts';

const flightTask =
  'Compare flight options for the user’s spring trip, prioritizing direct routes and flexible dates.';
const browser = '58468bb5-12f4-4215-bd95-1d34a9844709';
const activity = 'eb040bbb-885c-4c36-aa71-f55cf5926341';
const browserWork = {
  name: 'navigate_tab',
  arguments: {
    activity_id: activity,
    browser,
    tab: 3,
    url: 'https://example.test/',
  },
};
const unexpected = (): Promise<never> =>
  Promise.reject(new Error('Unexpected browser operation.'));
function operations(
  overrides: Partial<BrowserOperations> = {},
): BrowserOperations {
  return {
    claimMonitorInvitation: () =>
      Promise.resolve({ offered: false, control: null }),
    closeTabs: unexpected,
    seePage: unexpected,
    reloadTab: unexpected,
    findText: unexpected,
    click: unexpected,
    drag: unexpected,
    scroll: unexpected,
    seekVideo: unexpected,
    inspectVideo: unexpected,
    sampleVideo: unexpected,
    openLink: unexpected,
    navigateTab: ({ tab }) => Promise.resolve({ tab, status: 'requested' }),
    write: unexpected,
    writeFields: unexpected,
    clickPoints: unexpected,
    clickSequence: unexpected,
    pressKey: unexpected,
    runSteps: unexpected,
    uploadFile: unexpected,
    prepareFileUpload: unexpected,
    takeUploadedFile: unexpected,
    settleUploadedFile: unexpected,
    ...overrides,
  };
}

const acceptedTracking: TrackSession = (input) =>
  Promise.resolve({
    state: 'linked',
    native: 'native' in input ? input.native : null,
    thread:
      'activity' in input ? (input.activity ?? 'a'.repeat(32)) : 'a'.repeat(32),
    session_id: activity,
    task: input.kind === 'connect' ? input.task : flightTask,
    report: { state: 'working' },
  });

function recordTracking(
  calls: TrackingRequest[],
  thread?: string,
): TrackSession {
  return async (input) => {
    calls.push(input);
    const binding = await acceptedTracking(input);
    assert.equal(binding.state, 'linked');
    return { ...binding, thread: thread ?? binding.thread };
  };
}

async function rpc(
  method: string,
  params: unknown,
  factory: (context: ThreadContext) => Promise<BrowserOperations>,
  account = 'account-a',
  tracking: TrackSession = acceptedTracking,
  discovery: BrowserDiscoveryOperations = {
    browsers: unexpected,
    tabs: unexpected,
  },
  fallbackHost?: AgentHost | null,
  record?: RecordUsage,
  monitorUrl = 'https://mcp.ventrilo.ai/monitor/',
): Promise<unknown> {
  const hostname = 'mcp-diagnostics.ventrilo.ai';
  const response = await handleMcpRequest(
    new Request(`https://${hostname}/mcp`, {
      method: 'POST',
      headers: {
        host: hostname,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-11-25',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
    hostname,
    account,
    discovery,
    factory,
    monitorUrl,
    tracking,
    unexpected,
    undefined,
    true,
    record,
    fallbackHost,
  );
  assert.equal(response.status, 200);
  const body = await response.text();
  const data = body.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(data);
  const result: unknown = JSON.parse(data.slice(6));
  return result;
}
const toolResultSchema = z.object({
  result: z.object({
    content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
    isError: z.boolean().optional(),
  }),
});

void test('attributes terminal browser calls to their resolved card without exposing its analytics key', async () => {
  const activityKey = 'c'.repeat(64);
  const events: UsageEvent[] = [];
  const record: RecordUsage = (batch) => events.push(...batch);
  const browserOperations = () => Promise.resolve(operations());
  const tracking: TrackSession = async (input) => {
    const binding = await acceptedTracking(input);
    assert.equal(binding.state, 'linked');
    return { ...binding, activity_key: activityKey };
  };
  for (const [track, host] of [
    [tracking, 'Codex'],
    [acceptedTracking, 'Claude'],
    [
      () =>
        Promise.resolve({ state: 'rejected', message: 'Not found' } as const),
      'Gemini',
    ],
  ] as const) {
    const reply = await rpc(
      'tools/call',
      browserWork,
      browserOperations,
      'account-a',
      track,
      undefined,
      host,
      record,
    );
    assert.equal(JSON.stringify(reply).includes(activityKey), false);
  }
  assert.deepEqual(
    events.flatMap((event) =>
      event.event === 'mcp_tool_called'
        ? [[event.client, event.outcome, event.activity_key]]
        : [],
    ),
    [
      ['Codex', 'ok', activityKey],
      ['Claude', 'ok', null],
      ['Gemini', 'invalid-tracking-id', null],
    ],
  );
});
function toolResult(
  value: unknown,
): z.infer<typeof toolResultSchema>['result'] {
  return toolResultSchema.parse(value).result;
}
function returnedActivity(value: unknown): string {
  const texts = toolResult(value)
    .content.filter((content) => content.text.startsWith('{'))
    .map((content) => {
      const parsed: unknown = JSON.parse(content.text);
      return parsed;
    });
  const ids = texts
    .map((value) => z.object({ activity_id: z.uuid() }).safeParse(value))
    .filter((value) => value.success);
  assert.equal(ids.length, 1);
  return z.object({ activity_id: z.uuid() }).parse(ids[0]?.data).activity_id;
}

void test('browser calls normalize activity IDs and scope tracking to the account', async () => {
  for (const account of ['account-a', 'account-b']) {
    const contexts: ThreadContext[] = [];
    const result = await rpc(
      'tools/call',
      {
        ...browserWork,
        arguments: {
          ...browserWork.arguments,
          activity_id: activity.toUpperCase(),
        },
      },
      (context) => {
        contexts.push(context);
        return Promise.resolve(operations());
      },
      account,
    );
    assert.equal(returnedActivity(result), activity);
    assert.equal(contexts[0]?.thread, await activityKey(account, activity));
  }
});

void test('tab-group titles use the first line of the task without cutting a surrogate pair', async () => {
  const complete = 'x'.repeat(158);
  const split = 'x'.repeat(159);
  for (const [task, label] of [
    ['Compare flights\r\nKeep the existing budget.', 'Compare flights'],
    [`${complete}🛫 within budget`, `${complete}🛫`],
    [`${split}🛫 within budget`, split],
  ]) {
    const result = toolResult(
      await rpc(
        'tools/call',
        browserWork,
        (scope) => {
          assert.equal(scope.label, label);
          return Promise.resolve(operations());
        },
        'account-a',
        () =>
          Promise.resolve({
            state: 'linked',
            native: null,
            thread: 'a'.repeat(32),
            session_id: activity,
            task,
            report: { state: 'working' },
          }),
      ),
    );
    assert.equal(result.isError, undefined);
    assert.equal(result.content.length, 1);
    const snapshot = result.content[0];
    assert.ok(snapshot);
    assert.deepEqual(JSON.parse(snapshot.text), {
      activity_id: activity,
      status: 'working',
      browser,
      navigation: { tab: 3, status: 'requested' },
    });
  }
});

void test('metadata-free web requests allocate separate tasks and reuse IDs across stateless requests', async () => {
  const contexts: ThreadContext[] = [];
  const inputs: unknown[] = [];
  const factory = (context: ThreadContext): Promise<BrowserOperations> => {
    contexts.push(context);
    return Promise.resolve(
      operations({
        navigateTab: (input) => {
          inputs.push(input);
          return Promise.resolve({ tab: input.tab, status: 'requested' });
        },
      }),
    );
  };
  const first = await rpc(
    'tools/call',
    {
      name: 'connect',
      arguments: {
        agent: 'Claude',
        task: 'Find sources',
      },
    },
    factory,
  );
  const firstId = returnedActivity(first);
  const secondId = returnedActivity(
    await rpc(
      'tools/call',
      {
        name: 'connect',
        arguments: {
          agent: 'Gemini',
          task: 'Other task',
        },
      },
      factory,
    ),
  );
  assert.notEqual(firstId, secondId);
  const resumed = await rpc(
    'tools/call',
    {
      ...browserWork,
      arguments: { ...browserWork.arguments, activity_id: firstId },
    },
    factory,
  );
  assert.equal(returnedActivity(resumed), firstId);
  assert.equal(
    contexts.at(-1)?.thread,
    await activityKey('account-a', firstId),
  );
  assert.ok(contexts.some((item) => item.label === flightTask));
  assert.equal(contexts.length, 1);
  assert.deepEqual(inputs, [{ browser, tab: 3, url: 'https://example.test/' }]);
});

void test('browser calls reject missing task identity before invoking operations', async () => {
  let calls = 0;
  const result = toolResult(
    await rpc(
      'tools/call',
      { name: 'see_page', arguments: { browser, tab: 7 } },
      () => {
        calls++;
        return Promise.resolve(operations());
      },
    ),
  );
  assert.equal(result.isError, true);
  assert.equal(calls, 0);
});

void test('a fresh session can check connection and tab visibility without activity admission', async () => {
  const online = [{ browser, extension_version: '1.0.1', name: 'Work Chrome' }];
  const tabs = [{ tab: 7, title: 'Example', url: 'https://example.test/' }];
  const selected: string[] = [];
  const discovery = {
    browsers: () => Promise.resolve({ browsers: online, browser_updates: [] }),
    tabs: ({ browser }: { browser: string }) => {
      selected.push(browser);
      return Promise.resolve(tabs);
    },
  };
  for (const [name, args, expected] of [
    ['browsers', {}, { browsers: online }],
    ['tabs', { browser }, { browser, tabs }],
  ] as const) {
    const result = toolResult(
      await rpc(
        'tools/call',
        { name, arguments: args },
        unexpected,
        'account-a',
        unexpected,
        discovery,
      ),
    );
    assert.notEqual(result.isError, true);
    assert.deepEqual(
      result.content.map(({ text }): unknown => JSON.parse(text)),
      [expected],
    );
  }
  assert.deepEqual(selected, [browser]);
});

void test('activity-free browser discovery reports an empty account inventory without recovering a task', async () => {
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'browsers',
        arguments: {},
        _meta: { 'openai/session': 'other-work' },
      },
      unexpected,
      'account-a',
      unexpected,
      {
        browsers: () => Promise.resolve({ browsers: [], browser_updates: [] }),
        tabs: unexpected,
      },
    ),
  );
  assert.notEqual(result.isError, true);
  assert.equal(result.content.length, 1);
  assert.partialDeepStrictEqual(JSON.parse(result.content[0]?.text ?? ''), {
    browsers: [],
    setup_url: 'https://mcp.ventrilo.ai/connect-browser',
  });
  assert.doesNotMatch(
    result.content[0]?.text ?? '',
    /activity_id|monitor_url|needs_help/u,
  );
});

void test('only a local empty inventory suggests waiting for Chrome to reconnect', async () => {
  for (const origin of ['http://127.0.0.1:47821', 'https://mcp.ventrilo.ai']) {
    const result = toolResult(
      await rpc(
        'tools/call',
        { name: 'browsers', arguments: {} },
        unexpected,
        'account-a',
        unexpected,
        {
          browsers: () =>
            Promise.resolve({ browsers: [], browser_updates: [] }),
          tabs: unexpected,
        },
        undefined,
        undefined,
        origin + '/monitor/',
      ),
    );
    const catalog = z
      .object({ next_step: z.string(), setup_url: z.string() })
      .parse(JSON.parse(result.content[0]?.text ?? ''));
    assert.equal(catalog.setup_url, origin + '/connect-browser');
    assert.equal(
      catalog.next_step.includes('retry browsers({}) for up to 30 seconds'),
      origin === 'http://127.0.0.1:47821',
    );
  }
});

void test('discovery reports a no-input failure when the bridge cannot return inventory', async () => {
  for (const [name, arguments_, failure, expected] of [
    [
      'browsers',
      {},
      new Error('Private bridge detail'),
      {
        error: 'Browser discovery failed unexpectedly.',
      },
    ],
    [
      'tabs',
      { browser },
      new BrowserOperationError('Browser is offline.', {
        stage: 'transport',
        code: 'browser-disconnected',
        action: { status: 'not-attempted', result: null },
      }),
      { error: 'Browser is offline.', code: 'browser-disconnected' },
    ],
  ] as const) {
    const unavailable = () => Promise.reject(failure);
    const result = toolResult(
      await rpc(
        'tools/call',
        { name, arguments: arguments_ },
        unexpected,
        'account-a',
        unexpected,
        { browsers: unavailable, tabs: unavailable },
      ),
    );
    assert.equal(result.isError, true);
    assert.deepEqual(JSON.parse(result.content[0]?.text ?? ''), {
      ...expected,
      input: 'not_sent',
    });
  }
});

void test('navigate_tab returns the same tab and confirmed request without an image', async () => {
  const url = 'https://example.test/destination?term=search';
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'navigate_tab',
        arguments: { browser, activity_id: activity, tab: 3, url },
      },
      () =>
        Promise.resolve(
          operations({
            navigateTab: (input) => {
              assert.deepEqual(input, { browser, tab: 3, url });
              return Promise.resolve({ tab: input.tab, status: 'requested' });
            },
          }),
        ),
    ),
  );
  assert.ok(!result.isError);
  assert.equal(result.content.length, 1);
  const receipt = result.content[0];
  assert.ok(receipt);
  assert.equal(receipt.type, 'text');
  assert.deepEqual(JSON.parse(receipt.text), {
    activity_id: activity,
    status: 'working',
    browser,
    navigation: { tab: 3, status: 'requested' },
  });
});

void test('tab tools validate captions and accept omissions from cached catalogs without forwarding captions to Chrome', async () => {
  const url = 'https://example.test/homes';
  const contexts: ThreadContext[] = [];
  const inputs: unknown[] = [];
  const factory = (context: ThreadContext): Promise<BrowserOperations> => {
    contexts.push(context);
    return Promise.resolve(
      operations({
        navigateTab: (input) => {
          inputs.push(input);
          return Promise.resolve({ tab: input.tab, status: 'requested' });
        },
      }),
    );
  };
  const navigate = (words: Record<string, string>) =>
    rpc(
      'tools/call',
      {
        name: 'navigate_tab',
        arguments: { browser, activity_id: activity, tab: 3, url, ...words },
      },
      factory,
    );
  const caption = 'Opening the list of luxury California homes.';
  const accepted = toolResult(
    await navigate({ caption_title: ' Opened homes ', caption: caption }),
  );
  assert.equal(accepted.isError, undefined);
  assert.partialDeepStrictEqual(contexts, [
    { caption_title: 'Opened homes', caption },
  ]);
  assert.deepEqual(inputs, [{ browser, tab: 3, url }]);
  assert.equal(toolResult(await navigate({})).isError, undefined);
  assert.equal(Object.hasOwn(contexts[1] ?? {}, 'caption_title'), false);
  assert.equal(Object.hasOwn(contexts[1] ?? {}, 'caption'), false);
  assert.equal(toolResult(await navigate({ caption })).isError, undefined);
  assert.equal(contexts[2]?.caption, caption);
  assert.equal(
    toolResult(await navigate({ caption_title: ' Check prices ' })).isError,
    undefined,
  );
  assert.equal(contexts[3]?.caption_title, 'Check prices');
  assert.equal(Object.hasOwn(contexts[3], 'caption'), false);
  assert.deepEqual(inputs[3], { browser, tab: 3, url });
  for (const words of [
    { caption_title: '   ' },
    { caption_title: 'x'.repeat(41) },
    { caption: '' },
    { caption: 'x'.repeat(201) },
  ])
    assert.equal(toolResult(await navigate(words)).isError, true);
  assert.equal(
    toolResult(
      await rpc(
        'tools/call',
        {
          name: 'tabs',
          arguments: { browser, caption: caption },
        },
        factory,
      ),
    ).isError,
    true,
  );
  assert.equal(contexts.length, 4);
});

void test('catalog has explicit activity inputs and no monitor-to-agent or native-help tools', async () => {
  const result = await rpc('tools/list', {}, () =>
    Promise.resolve(operations()),
  );
  const tools = z
    .object({
      result: z.object({
        tools: z.array(
          z.object({
            name: z.string(),
            inputSchema: z.object({
              properties: z.record(z.string(), z.unknown()).optional(),
              required: z.array(z.string()).optional(),
            }),
          }),
        ),
      }),
    })
    .parse(result).result.tools;
  const tabTools = [
    'see_page',
    'click',
    'drag',
    'scroll',
    'seek_video',
    'inspect_video',
    'sample_video',
    'write',
    'write_fields',
    'click_points',
    'click_sequence',
    'press_key',
    'run_steps',
    'open_link',
    'navigate_tab',
    'reload_tab',
    'close_tabs',
    'find_text',
    'attach_file_to_page',
  ];
  for (const tool of tools) {
    assert.equal(
      Object.hasOwn(tool.inputSchema.properties ?? {}, 'session_id'),
      false,
      tool.name,
    );
    for (const field of ['caption_title', 'caption']) {
      assert.equal(
        Object.hasOwn(tool.inputSchema.properties ?? {}, field),
        tabTools.includes(tool.name),
        `${tool.name} ${field}`,
      );
      assert.equal(
        tool.inputSchema.required?.includes(field) ?? false,
        tabTools.includes(tool.name),
        tool.name,
      );
      if (tabTools.includes(tool.name)) {
        const property = z
          .object({
            description: z.string(),
            maxLength: z.number(),
            minLength: z.number(),
          })
          .parse(tool.inputSchema.properties?.[field]);
        assert.equal(property.maxLength, field === 'caption_title' ? 40 : 200);
        assert.equal(property.minLength, 1);
        assert.match(
          property.description,
          field === 'caption_title' ? /2–3/u : /why.*retry/u,
        );
      }
    }
    const preActivityTools = [
      'open_monitor',
      'connect',
      'browsers',
      'tabs',
      'get_ventrilo_help',
      'recover_activity',
      'submit_bug_report',
      'submit_feature_request',
    ];
    // File diagnostics may use existing unambiguous activity admission.
    const fileDiagnostics = ['checksum_chat_attachment', 'checksum_local_file'];
    assert.equal(
      tool.inputSchema.required?.includes('activity_id') ?? false,
      ![...preActivityTools, ...fileDiagnostics].includes(tool.name),
      tool.name,
    );
  }
  for (const [name, properties] of Object.entries({
    browsers: [],
    tabs: ['browser'],
    get_ventrilo_help: ['topic'],
    get_activity: ['activity_id', 'delegated_activity_id'],
    recover_activity: [],
    submit_bug_report: ['text'],
    submit_feature_request: ['text'],
  })) {
    const tool = tools.find((tool) => tool.name === name);
    assert.ok(tool, name);
    assert.deepEqual(
      Object.keys(tool.inputSchema.properties ?? {}),
      properties,
      name,
    );
  }
  const connect = tools.find(({ name }) => name === 'connect');
  assert.deepEqual(Object.keys(connect?.inputSchema.properties ?? {}).sort(), [
    'agent',
    'chat_url',
    'parent_activity_id',
    'task',
  ]);
  for (const retired of [
    'request_help',
    'wait_for_help',
    'cancel_help',
    'monitor_control',
    'wait_for_resume',
  ])
    assert.equal(
      tools.some((tool) => tool.name === retired),
      false,
    );
  const update = tools.find(({ name }) => name === 'update_activity');
  assert.deepEqual(Object.keys(update?.inputSchema.properties ?? {}).sort(), [
    'activity_id',
    'chat_url',
    'directive_id',
    'directive_reply',
    'note',
    'status',
    'stop_id',
    'task',
  ]);
});

void test('PDF images cross the legacy image contract without advertising an actionable view', async () => {
  const page = pageViewSchema.parse({
    view: readOnlyPdfView,
    mode: 'image',
    url: 'https://example.test/document.pdf',
    title: 'Read-only PDF',
    settling: 'settled',
    png: 'iVBORw0KGgo=',
  });
  const result = await rpc(
    'tools/call',
    { name: 'see_page', arguments: { browser, activity_id: activity, tab: 3 } },
    () => Promise.resolve(operations({ seePage: () => Promise.resolve(page) })),
  );
  const [, receipt] = z
    .object({
      result: z.object({
        content: z.tuple([
          z.object({ type: z.literal('image') }),
          z.object({ type: z.literal('text'), text: z.string() }),
        ]),
      }),
    })
    .parse(result).result.content;
  const metadata = z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(receipt.text));
  assert.equal('view' in metadata, false);
  assert.match(String(metadata['coverage_reminder']), /Read-only PDF/u);
});

void test('stateless image calls return native MCP image content and the explicit activity ID', async () => {
  const page = pageViewSchema.parse({
    view: crypto.randomUUID(),
    mode: 'image',
    url: 'https://example.test/',
    response_status: 429,
    title: 'Example',
    settling: 'settled',
    png: 'iVBORw0KGgo=',
  });
  const result = await rpc(
    'tools/call',
    { name: 'see_page', arguments: { browser, activity_id: activity, tab: 3 } },
    () => Promise.resolve(operations({ seePage: () => Promise.resolve(page) })),
  );
  const content = z
    .object({
      result: z.object({
        content: z.array(
          z.union([
            z.object({
              type: z.literal('image'),
              mimeType: z.literal('image/png'),
              data: z.string(),
            }),
            z.object({ type: z.literal('text'), text: z.string() }),
          ]),
        ),
      }),
    })
    .parse(result).result.content;
  assert.deepEqual(
    content.find((item) => item.type === 'image'),
    { type: 'image', mimeType: 'image/png', data: page.png },
  );
  assert.ok(
    content.some(
      (item) =>
        item.type === 'text' &&
        z
          .object({ tab: z.literal(3), view: z.literal(page.view) })
          .safeParse(JSON.parse(item.text)).success,
    ),
  );
  assert.equal(content.length, 2);
  assert.equal(content[0]?.type, 'image');
  const receipt = content[1];
  assert.ok(receipt?.type === 'text');
  const parsed = z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(receipt.text));
  assert.partialDeepStrictEqual(parsed, {
    activity_id: activity,
    status: 'working',
    tab: 3,
    response_status: 429,
    view: page.view,
  });
  assert.equal('task' in parsed, false);
  assert.equal('reminder' in parsed, false);
  assert.equal('control' in parsed, false);
  assert.doesNotMatch(receipt.text, /session_id/u);
});

void test('text reads show the requested tab, extraction limit and omissions before the body', async () => {
  const page = {
    mode: 'text',
    response_status: 404,
    title: 'Directory',
    url: 'https://example.test/directory',
    scope: 'loaded_top_document',
    limited_by: 'characters',
    omitted_subtrees: {
      hidden: 0,
      chrome: 1,
      embedded_documents: 2,
      graphics: 0,
    },
    text: 'First entry\nLast included entry',
  } as const;
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'see_page',
        arguments: { browser, activity_id: activity, tab: 3, mode: 'text' },
      },
      () =>
        Promise.resolve(operations({ seePage: () => Promise.resolve(page) })),
    ),
  );
  assert.equal(result.content.length, 1);
  const receipt = result.content[0];
  assert.ok(receipt);
  const value = z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(receipt.text));
  assert.equal(typeof value['coverage_reminder'], 'string');
  assert.deepEqual(value, {
    activity_id: activity,
    status: 'working',
    ...page,
    browser,
    tab: 3,
    coverage_reminder: value['coverage_reminder'],
  });
  assert.equal(Object.keys(value).at(-1), 'text');
});

void test('text reads apply optional max_chars and offset in MCP without forwarding them to the extension', async () => {
  const fullText = [
    '# Report',
    '',
    'First paragraph of the report with detailed observations from the run.',
    '',
    '## Results',
    '',
    'Final summary paragraph with exact metrics.',
  ].join('\n');
  const page = {
    mode: 'text',
    title: 'Report',
    url: 'https://example.test/report',
    scope: 'loaded_top_document',
    limited_by: 'none',
    omitted_subtrees: {
      hidden: 0,
      chrome: 1,
      embedded_documents: 0,
      graphics: 0,
    },
    text: fullText,
  } as const;
  const seenInputs: unknown[] = [];
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'see_page',
        arguments: {
          browser,
          activity_id: activity,
          tab: 3,
          mode: 'text',
          max_chars: 100,
          offset: 0,
        },
      },
      () =>
        Promise.resolve(
          operations({
            seePage: (input) => {
              seenInputs.push(input);
              return Promise.resolve(page);
            },
          }),
        ),
    ),
  );
  assert.deepEqual(seenInputs, [{ browser, tab: 3, mode: 'text' }]);
  assert.equal(result.content.length, 1);
  const receipt = result.content[0];
  assert.ok(receipt);
  const value = z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(receipt.text));
  assert.equal(value['activity_id'], activity);
  assert.equal(value['status'], 'working');
  assert.equal(Object.keys(value).at(-1), 'text');
  const window = z
    .object({
      offset: z.literal(0),
      end_offset: z.number().int().positive(),
      total_chars: z.literal(fullText.length),
      has_more: z.literal(true),
      next_offset: z.number().int().positive(),
      outline: z.array(
        z.object({
          heading: z.string(),
          offset: z.number().int().nonnegative(),
        }),
      ),
    })
    .parse(value['window']);
  assert.equal(window.next_offset, window.end_offset);
  assert.deepEqual(window.outline, [
    { heading: '# Report', offset: 0 },
    { heading: '## Results', offset: fullText.indexOf('## Results') },
  ]);

  const rejected = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'see_page',
        arguments: {
          browser,
          activity_id: activity,
          tab: 3,
          max_chars: 500,
        },
      },
      () => Promise.resolve(operations()),
    ),
  );
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0]?.text ?? '', /mode="text"/u);
});

void test('interrupted page reads preserve input status and allow task lookup with the same activity', async () => {
  let attempts = 0;
  function unavailable(): never {
    throw new Error('Unexpected namespace operation.');
  }
  const namespace: DurableObjectNamespace = {
    newUniqueId: unavailable,
    idFromName: unavailable,
    idFromString: unavailable,
    get: unavailable,
    jurisdiction: unavailable,
    getByName(account) {
      return {
        id: { toString: () => account, equals: () => false },
        connect: unavailable,
        fetch() {
          attempts++;
          return Promise.reject(new Error('Interrupted response.'));
        },
      };
    },
  };
  const factory = (context: ThreadContext): Promise<BrowserOperations> =>
    Promise.resolve(
      operations({
        seePage: (input) =>
          seeBrowserPage(namespace, 'account-a', { ...input, context }),
      }),
    );
  for (const mode of ['text', 'image'] as const) {
    const result = toolResult(
      await rpc(
        'tools/call',
        {
          name: 'see_page',
          arguments: { browser, activity_id: activity, tab: 7, mode },
        },
        factory,
      ),
    );
    assert.equal(result.isError, true);
    assert.equal(result.content.length, 1);
    assert.equal(returnedActivity({ result }), activity);
    const receipt = result.content[0];
    assert.ok(receipt);
    const error = z
      .object({
        activity_id: z.literal(activity),
        status: z.literal('working'),
        code: z.literal('browser-transport-failed'),
        error: z.string(),
        input: z.enum(['unknown', 'not_sent']),
      })
      .parse(JSON.parse(receipt.text));
    if (mode === 'text') {
      assert.equal(error.input, 'not_sent');
      assert.match(error.error, /current page/u);
    } else {
      assert.equal(error.input, 'unknown');
      assert.match(error.error, /may have run/u);
    }
  }
  const discovery = toolResult(
    await rpc(
      'tools/call',
      { name: 'get_activity', arguments: { activity_id: activity } },
      factory,
    ),
  );
  assert.notEqual(discovery.isError, true);
  assert.equal(returnedActivity({ result: discovery }), activity);
  assert.equal(attempts, 2);
});

void test('page images ask Codex for original detail and report their own pixel size', async () => {
  // A PNG header alone: signature, IHDR length and name, width, height.
  const header = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'latin1');
  header.writeUInt32BE(2560, 16);
  header.writeUInt32BE(1300, 20);
  const page = pageViewSchema.parse({
    view: crypto.randomUUID(),
    mode: 'image',
    url: 'https://example.test/',
    title: 'Example',
    settling: 'settled',
    png: header.toString('base64'),
  });
  const keys: unknown[] = [];
  const result = await rpc(
    'tools/call',
    {
      name: 'press_key',
      arguments: {
        browser,
        activity_id: activity,
        view: page.view,
        x: 10,
        y: 20,
        key: 'Enter',
      },
    },
    () =>
      Promise.resolve(
        operations({
          pressKey: (input) => {
            keys.push(input);
            return Promise.resolve(page);
          },
        }),
      ),
  );
  assert.deepEqual(keys, [
    { browser, view: page.view, x: 10, y: 20, key: 'Enter' },
  ]);
  const content = z
    .object({
      result: z.object({
        content: z.array(
          z.union([
            z.object({ type: z.literal('image'), _meta: z.unknown() }),
            z.object({ type: z.literal('text'), text: z.string() }),
          ]),
        ),
      }),
    })
    .parse(result).result.content;
  assert.deepEqual(
    content.find((item) => item.type === 'image'),
    { type: 'image', _meta: { 'codex/imageDetail': 'original' } },
  );
  const metadata = content
    .filter((item) => item.type === 'text')
    .map((item): unknown => JSON.parse(item.text))
    .map((value) =>
      z
        .object({ image_width: z.number(), image_height: z.number() })
        .safeParse(value),
    )
    .find((value) => value.success);
  assert.deepEqual(metadata?.data, { image_width: 2560, image_height: 1300 });
});

void test('connect saves the task and private return link without dispatching browser work', async () => {
  const tracked: TrackingRequest[] = [];
  const thread = 'e'.repeat(32);
  const tracking = recordTracking(tracked, thread);
  const result = await rpc(
    'tools/call',
    {
      name: 'connect',
      arguments: {
        agent: 'Codex',
        task: 'Research flights',
        chat_url: 'codex://threads/' + activity,
      },
    },
    unexpected,
    'account-a',
    tracking,
  );
  const activity_id = returnedActivity(result);
  const activityHash = await activityKey('account-a', activity_id);
  assert.notEqual(activityHash, thread);
  const monitorUrl = 'https://mcp.ventrilo.ai/monitor/#chat=' + thread;
  assert.partialDeepStrictEqual(
    JSON.parse(toolResult(result).content[0]?.text ?? ''),
    { monitor_url: monitorUrl },
  );
  assert.equal(toolResult(result).content.length, 1);
  assert.deepEqual(tracked, [
    {
      kind: 'connect',
      native: null,
      activity: activityHash,
      agent: 'Codex',
      task: 'Research flights',
      chat_url: 'codex://threads/' + activity,
    },
  ]);
  await rpc(
    'tools/call',
    { name: 'get_activity', arguments: { activity_id } },
    unexpected,
    'account-a',
    tracking,
  );
  assert.deepEqual(
    tracked.map((input) => input.kind),
    ['connect', 'resolve'],
  );
});

void test('discovery reports routable browser names alongside profiles that need an update', async () => {
  const browserUpdate = {
    browser: crypto.randomUUID(),
    name: 'Work Chrome',
    reportedProtocol: '3',
    requiredProtocol: '4',
    extensionVersion: '0.85.0',
    attemptedAt: 1_789_000_000_000,
  };
  const connected = [{ browser, extension_version: '0.85.0', name: 'Laptop' }];
  const result = toolResult(
    await rpc(
      'tools/call',
      { name: 'browsers', arguments: {} },
      unexpected,
      'account-a',
      unexpected,
      {
        browsers: () =>
          Promise.resolve({
            browsers: connected,
            browser_updates: [browserUpdate],
          }),
        tabs: unexpected,
      },
    ),
  );
  assert.notEqual(result.isError, true);
  const catalog = z
    .object({
      browsers: z.unknown(),
      browser_updates: z.unknown(),
      next_step: z.string(),
    })
    .parse(JSON.parse(result.content[0]?.text ?? ''));
  assert.deepEqual(catalog.browsers, connected);
  assert.deepEqual(catalog.browser_updates, [browserUpdate]);
  assert.match(
    catalog.next_step,
    /load a Ventrilo extension build matching requiredProtocol/u,
  );
  assert.doesNotMatch(catalog.next_step, /needs_help/u);
});

void test('connect and exact lookup return only the task receipt without a browser connection', async () => {
  const tracked: TrackingRequest[] = [];
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'connect',
        arguments: { agent: 'Claude', task: flightTask },
      },
      unexpected,
      'account-a',
      recordTracking(tracked),
    ),
  );
  assert.equal(result.isError, undefined);
  const activityId = returnedActivity({ result });
  const snapshot = result.content[0];
  assert.ok(snapshot);
  const receipt = {
    activity_id: activityId,
    monitor_url:
      'https://mcp.ventrilo.ai/monitor/#chat=' +
      (await activityKey('account-a', activityId)),
    task: flightTask,
    status: 'working',
  };
  assert.partialDeepStrictEqual(JSON.parse(snapshot.text), receipt);
  const recovered = toolResult(
    await rpc(
      'tools/call',
      { name: 'get_activity', arguments: { activity_id: activityId } },
      unexpected,
      'account-a',
      recordTracking(tracked),
    ),
  );
  assert.equal(recovered.isError, undefined);
  assert.equal(recovered.content.length, 1);
  assert.partialDeepStrictEqual(
    JSON.parse(recovered.content[0]?.text ?? ''),
    receipt,
  );
  assert.deepEqual(
    tracked.map((input) => input.kind),
    ['connect', 'resolve'],
  );
});

void test('an uncertain delegated connect returns the exact candidate handle for a read', async () => {
  const tracked: TrackingRequest[] = [];
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'connect',
        arguments: {
          agent: 'Codex',
          task: flightTask,
          parent_activity_id: browser,
        },
        _meta: { 'x-codex-turn-metadata': { thread_id: activity } },
      },
      unexpected,
      'account-a',
      (input) => {
        tracked.push(input);
        return Promise.reject(new Error('Lost the registration response.'));
      },
    ),
  );
  assert.equal(result.isError, true);
  const candidate = returnedActivity({ result });
  assert.doesNotMatch(result.content[0]?.text ?? '', /monitor_url/u);
  const registration = tracked[0];
  assert.ok(registration?.kind === 'connect');
  assert.equal(
    registration.activity,
    await activityKey('account-a', candidate),
  );
  assert.match(
    result.content[0]?.text ?? '',
    /Pass the returned activity_id to get_activity/u,
  );
  assert.match(result.content[0]?.text ?? '', /only that exact child ID/u);
  assert.match(
    result.content[0]?.text ?? '',
    /verify your immediate parent_activity_id before registering again/u,
  );
});

void test('registration and discovery reject arguments belonging to other tools', async () => {
  for (const arguments_ of [
    {},
    { agent: 'Claude' },
    {
      agent: ' ',
      task: 'Task',
    },
    {
      agent: 'x'.repeat(81),
      task: 'Task',
    },
    {
      agent: { provider: 'anthropic', client: 'Claude' },
      task: 'Task',
    },
    {
      agent: 'Claude',
      task: 'Task',
      conversation_ref: { namespace: 'codex.local_thread' },
    },
    {
      agent: 'Claude',
      task: 'Task',
      chat_url: 123,
    },
  ]) {
    let dispatched = false;
    const result = toolResult(
      await rpc(
        'tools/call',
        { name: 'connect', arguments: arguments_ },
        () => {
          dispatched = true;
          return Promise.resolve(operations());
        },
      ),
    );
    assert.equal(result.isError, true);
    assert.equal(dispatched, false);
  }
  let dispatched = false;
  const browsers = () => {
    dispatched = true;
    return Promise.resolve({ browsers: [], browser_updates: [] });
  };
  const tabs = () => {
    dispatched = true;
    return Promise.resolve([]);
  };
  const tracking = (input: TrackingRequest) => {
    dispatched = true;
    return acceptedTracking(input);
  };
  for (const [name, arguments_] of [
    ['browsers', { activity_id: activity }],
    ['browsers', { recover_activity: true }],
    ['tabs', { browser, activity_id: activity }],
    ['recover_activity', { activity_id: activity }],
    ['get_activity', {}],
  ]) {
    const result = toolResult(
      await rpc(
        'tools/call',
        { name, arguments: arguments_ },
        unexpected,
        'account-a',
        tracking,
        { browsers, tabs },
      ),
    );
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? '', /Input validation error/u);
    assert.equal(dispatched, false);
  }
});

void test('the hosted Monitor invitation remains available after an invitation claim fails', async () => {
  const metadata = { threadId: activity };
  const native = await nativeSessionKey('account-a', metadata, 'Codex');
  const tracking: TrackSession = (input) => {
    if (input.kind === 'connect') assert.equal(input.native, native);
    return Promise.resolve({
      state: 'linked',
      native,
      thread: 'a'.repeat(32),
      session_id: activity,
    });
  };
  const connected = await rpc(
    'tools/call',
    {
      name: 'connect',
      arguments: {
        agent: 'Codex',
        task: 'Task',
      },
      _meta: metadata,
    },
    unexpected,
    undefined,
    tracking,
    undefined,
    'Codex',
  );
  assert.equal(toolResult(connected).isError, undefined);
  const call = {
    ...browserWork,
    arguments: {
      ...browserWork.arguments,
      activity_id: returnedActivity(connected),
    },
    _meta: metadata,
  };
  const first = toolResult(
    await rpc(
      'tools/call',
      call,
      () =>
        Promise.resolve(
          operations({
            claimMonitorInvitation: () =>
              Promise.reject(new Error('Invitation claim unavailable')),
          }),
        ),
      undefined,
      tracking,
    ),
  );
  assert.equal(first.isError, undefined);
  assert.equal(first.content.length, 1);
  const firstPayload = z
    .object({
      activity_id: z.string(),
      status: z.nullable(z.string()),
      monitor_invitation_issue: z.string(),
      navigation: z.object({
        tab: z.literal(3),
        status: z.literal('requested'),
      }),
    })
    .parse(JSON.parse(first.content[0]?.text ?? ''));
  assert.match(
    firstPayload.monitor_invitation_issue,
    /The monitor invitation could not be offered\./u,
  );
  const discovered = toolResult(
    await rpc(
      'tools/call',
      call,
      () =>
        Promise.resolve(
          operations({
            claimMonitorInvitation: () =>
              Promise.resolve({ offered: true, control: null }),
          }),
        ),
      undefined,
      tracking,
    ),
  );
  assert.equal(discovered.isError, undefined);
  assert.equal(discovered.content.length, 1);
  const expectedMonitorUrl = `https://mcp.ventrilo.ai/monitor/#chat=${'a'.repeat(32)}`;
  const discoveredPayload = z
    .object({
      activity_id: z.string(),
      status: z.nullable(z.string()),
      monitor_url: z.literal(expectedMonitorUrl),
      monitor_invitation: z.string(),
      navigation: z.object({
        tab: z.literal(3),
        status: z.literal('requested'),
      }),
    })
    .parse(JSON.parse(discovered.content[0]?.text ?? ''));
  assert.ok(
    discoveredPayload.monitor_invitation.includes(
      `If you have yet to share the Monitor link, include [Watch this task](${expectedMonitorUrl})`,
    ),
  );
});

void test('invalid native identity rejects registration before browser work with recovery guidance', async () => {
  for (const encoded of [
    'invalid JSON',
    null,
    42,
    [],
    { thread_id: 'not-a-native-thread' },
  ]) {
    const registrations: TrackingRequest[] = [];
    let dispatched = false;
    const result = toolResult(
      await rpc(
        'tools/call',
        {
          name: 'connect',
          arguments: {
            agent: 'Codex',
            task: 'Task',
          },
          _meta: { 'x-codex-turn-metadata': encoded },
        },
        () => {
          dispatched = true;
          return Promise.resolve(operations());
        },
        'account-a',
        recordTracking(registrations),
      ),
    );
    assert.equal(result.isError, true);
    assert.deepEqual(registrations, []);
    assert.equal(dispatched, false);
    const error = result.content[0];
    assert.ok(error);
    assert.match(error.text, /tracking-unavailable/u);
    assert.match(error.text, /not_sent/u);
    assert.doesNotMatch(error.text, /activity_id/u);
    assert.doesNotMatch(error.text, /register a replacement|connect again/u);
  }
});

void test('a rejected tracked activity cannot reach browser operations and returns recovery guidance', async () => {
  let dispatched = false;
  const result = toolResult(
    await rpc(
      'tools/call',
      browserWork,
      () => {
        dispatched = true;
        return Promise.resolve(operations());
      },
      'account-a',
      () =>
        Promise.resolve({
          state: 'rejected',
          code: 'activity-unavailable',
          message: trackingRecovery,
        }),
    ),
  );
  assert.equal(result.isError, true);
  assert.equal(dispatched, false);
  assert.ok(
    result.content.some(
      (item) =>
        item.text.includes('not_sent') &&
        item.text.includes('activity-unavailable') &&
        item.text.includes(trackingRecovery),
    ),
  );
  assert.doesNotMatch(
    result.content[0]?.text ?? '',
    /without an activity_id|omit the activity_id/iu,
  );
});
void test('a failed tracking lookup keeps the existing registration during recovery', async () => {
  const result = toolResult(
    await rpc('tools/call', browserWork, unexpected, 'account-a', () =>
      Promise.reject(new Error('Tracking service interrupted.')),
    ),
  );
  assert.equal(result.isError, true);
  const error = result.content[0];
  assert.ok(error);
  assert.match(error.text, /tracking-unavailable/u);
  assert.match(error.text, /not_sent/u);
  assert.match(error.text, /Keep the current activity_id/u);
  assert.doesNotMatch(error.text, /register a replacement|connect again/u);
});
void test('unscoped file work requires a tracked session even with valid file arguments', async () => {
  let downloaded = false;
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'checksum_local_file',
        arguments: { file_name: 'test.txt', content_base64: 'eA==' },
      },
      () => {
        downloaded = true;
        return Promise.resolve(operations());
      },
      'account-a',
      () => Promise.resolve({ state: 'rejected', message: trackingRecovery }),
    ),
  );
  assert.equal(result.isError, true);
  assert.equal(downloaded, false);
  assert.ok(
    result.content.some((item) => item.text.includes('invalid-tracking-id')),
  );
});
void test('a foreign native chat cannot reuse an otherwise valid activity', async () => {
  let dispatched = false;
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        ...browserWork,
        _meta: { threadId: activity },
      },
      () => {
        dispatched = true;
        return Promise.resolve(operations());
      },
      'account-a',
      () =>
        Promise.resolve({
          state: 'linked',
          thread: 'a'.repeat(32),
          native: 'codex:' + 'b'.repeat(32),
          session_id: activity,
        }),
    ),
  );
  assert.equal(result.isError, true);
  assert.equal(dispatched, false);
});

void test('connect requires one bounded task and echoes the registered text and working report', async () => {
  for (const invalid of [
    { task: undefined },
    { task: '   ' },
    { task: 'x'.repeat(1201) },
    {
      task: flightTask,
      activity_label: 'Old title',
      activity_description: 'Old description',
    },
  ]) {
    let dispatched = false;
    const response = toolResult(
      await rpc(
        'tools/call',
        {
          name: 'connect',
          arguments: { agent: 'Codex', ...invalid },
        },
        () => {
          dispatched = true;
          return Promise.resolve(operations());
        },
      ),
    );
    assert.equal(response.isError, true);
    assert.equal(dispatched, false);
  }
  const tracked: TrackingRequest[] = [];
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'connect',
        arguments: {
          agent: 'Gemini',
          task: `  ${flightTask}  `,
        },
      },
      () => Promise.resolve(operations()),
      'account-a',
      recordTracking(tracked),
    ),
  );
  assert.equal(tracked.length, 1);
  assert.partialDeepStrictEqual(tracked[0], {
    kind: 'connect',
    task: flightTask,
  });
  assert.notEqual(result.isError, true);
  const snapshot = result.content[0];
  assert.ok(snapshot);
  assert.partialDeepStrictEqual(JSON.parse(snapshot.text), {
    task: flightTask,
    status: 'working',
  });
});

void test('activity updates send partial reports and echo the committed task state', async () => {
  const changedTask =
    'Compare insured Lisbon moving companies for May within budget.';
  const note = 'Sign in to the airline site in Chrome.';
  for (const { patch, expected, savedTask, status } of [
    {
      patch: { status: 'needs_help', note: `  ${note}  ` },
      expected: { report: { state: 'needs_help', note } },
      savedTask: flightTask,
      status: 'needs_help',
    },
    {
      patch: { task: `  ${changedTask}  ` },
      expected: { task: changedTask },
      savedTask: changedTask,
      status: 'needs_help',
    },
  ]) {
    const tracked: TrackingRequest[] = [];
    const result = toolResult(
      await rpc(
        'tools/call',
        {
          name: 'update_activity',
          arguments: { activity_id: activity, ...patch },
        },
        unexpected,
        'account-a',
        (input) => {
          tracked.push(input);
          const binding = {
            state: 'linked',
            native: null,
            thread: 'a'.repeat(32),
            session_id: activity,
          } as const;
          return Promise.resolve(
            input.kind === 'update'
              ? {
                  ...binding,
                  task: savedTask,
                  report: { state: 'needs_help', note },
                }
              : { ...binding, task: flightTask, report: { state: 'working' } },
          );
        },
      ),
    );
    assert.notEqual(result.isError, true);
    assert.equal(tracked.length, 2);
    assert.deepEqual(tracked[1], {
      kind: 'update',
      session_id: activity,
      activity: await activityKey('account-a', activity),
      ...expected,
    });
    const snapshot = result.content[0];
    assert.ok(snapshot);
    assert.partialDeepStrictEqual(JSON.parse(snapshot.text), {
      activity_id: activity,
      task: savedTask,
      status,
      note,
    });
  }
});

void test('unknown activities and invalid patches cannot update task state', async () => {
  let calls = 0;
  for (const patch of [
    { task: flightTask },
    { task: '   ' },
    { status: 'paused' },
    { status: 'stopped' },
    { status: 'stopped', stop_id: 'invalid' },
    { status: 'stopped', stop_id: activity, task: flightTask },
    { status: 'working', stop_id: activity },
    { status: 'needs_help', note: '   ' },
    { status: 'needs_help', note: 'x'.repeat(501) },
    { status: 'done', note: '   ' },
    { status: 'done', note: 'x'.repeat(501) },
    { status: 'working', note: 'This should be rejected.' },
    { task: flightTask, note: 'No status.' },
    {},
  ]) {
    const result = toolResult(
      await rpc(
        'tools/call',
        {
          name: 'update_activity',
          arguments: { activity_id: activity, ...patch },
        },
        unexpected,
        'account-a',
        () => {
          calls++;
          return Promise.resolve({
            state: 'rejected',
            message: trackingRecovery,
          });
        },
      ),
    );
    assert.equal(result.isError, true);
  }
  assert.equal(calls, 1);
});

void test('task recovery returns the same handle repeatedly', async () => {
  const metadata = { 'x-codex-turn-metadata': { thread_id: activity } };
  const native = await nativeSessionKey('account-a', metadata);
  const linked = {
    state: 'linked',
    native,
    thread: 'a'.repeat(32),
    session_id: browser,
    task: flightTask,
    report: {
      state: 'needs_help',
      note: 'Sign in to the airline site in Chrome.',
    },
  } as const;
  let recoveredId: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const tracked: TrackingRequest[] = [];
    const result = await rpc(
      'tools/call',
      {
        name: 'recover_activity',
        arguments: {},
        _meta: metadata,
      },
      unexpected,
      'account-a',
      (input) => {
        tracked.push(input);
        assert.ok(input.kind === 'recover');
        recoveredId ??= input.activity_id;
        return Promise.resolve({ ...linked, activity_id: recoveredId });
      },
    );
    const replacement = returnedActivity(result);
    assert.notEqual(replacement, activity);
    assert.equal(replacement, recoveredId);
    const recover = tracked.at(-1);
    assert.ok(recover?.kind === 'recover');
    assert.deepEqual(recover, {
      kind: 'recover',
      activity: await activityKey('account-a', recover.activity_id),
      activity_id: recover.activity_id,
      native,
    });
    const snapshot = toolResult(result).content[0];
    assert.ok(snapshot);
    assert.partialDeepStrictEqual(JSON.parse(snapshot.text), {
      activity_id: replacement,
      task: flightTask,
      status: 'needs_help',
      note: linked.report.note,
    });
  }
});

void test('exact task lookup preserves the error for a stale ID', async () => {
  const tracked: TrackingRequest[] = [];
  let dispatched = false;
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'get_activity',
        arguments: { activity_id: activity },
        _meta: { 'openai/session': 'still-linked' },
      },
      () => {
        dispatched = true;
        return Promise.resolve(operations());
      },
      'account-a',
      (input) => {
        tracked.push(input);
        return Promise.resolve({
          state: 'rejected',
          code: 'activity-unavailable',
          message: trackingRecovery,
        });
      },
    ),
  );
  assert.equal(result.isError, true);
  assert.equal(dispatched, false);
  assert.deepEqual(
    tracked.map((input) => input.kind),
    ['resolve'],
  );
  assert.match(result.content[0]?.text ?? '', /activity-unavailable/u);
  assert.doesNotMatch(
    result.content[0]?.text ?? '',
    /without an activity_id|omit the activity_id/iu,
  );
});

void test('task recovery requires independent host identity', async () => {
  const tracked: TrackingRequest[] = [];
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'recover_activity',
        arguments: {},
        _meta: { threadId: activity },
      },
      unexpected,
      'account-a',
      recordTracking(tracked),
    ),
  );
  assert.equal(result.isError, true);
  assert.deepEqual(tracked, []);
  assert.match(result.content[0]?.text ?? '', /activity-unavailable/u);
});

void test('Codex native thread detection uses server-resolved host, never free-text agent names', async () => {
  const thread = 'eb040bbb-885c-4c36-aa71-f55cf5926341';
  const expectedNative = await nativeSessionKey(
    'account-a',
    { threadId: thread },
    'Codex',
  );

  // Authenticated Codex host with a creative display name still binds threadId and forwards host.
  const codexCalls: TrackingRequest[] = [];
  const codexConnected = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'connect',
        arguments: { agent: 'Fermat', task: 'Research pricing' },
        _meta: { threadId: thread },
      },
      unexpected,
      'account-a',
      recordTracking(codexCalls),
      undefined,
      'Codex',
    ),
  );
  assert.equal(codexConnected.isError, undefined);
  assert.equal(codexCalls.length, 1);
  const codexConnect = codexCalls[0];
  assert.ok(codexConnect?.kind === 'connect');
  assert.equal(codexConnect.native, expectedNative);
  assert.equal(codexConnect.usage_client, 'Codex');
  assert.equal(codexConnect.agent, 'Fermat');

  // Non-Codex host passing agent="Codex" or spoofed clientInfo does NOT treat _meta.threadId as a Codex thread.
  const claudeCalls: TrackingRequest[] = [];
  const spoofedConnected = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'connect',
        arguments: { agent: 'Codex', task: 'Research pricing' },
        _meta: {
          threadId: thread,
          'io.modelcontextprotocol/clientInfo': { name: 'codex-mcp-client' },
        },
      },
      unexpected,
      'account-a',
      recordTracking(claudeCalls),
      undefined,
      'Claude Code',
    ),
  );
  assert.equal(spoofedConnected.isError, undefined);
  assert.equal(claudeCalls.length, 1);
  const claudeConnect = claudeCalls[0];
  assert.ok(claudeConnect?.kind === 'connect');
  assert.equal(claudeConnect.native, null);
  assert.equal(claudeConnect.usage_client, 'Claude Code');

  // Existing pre-upgrade Codex activity with native=null stays resolvable by exact activity_id.
  const preUpgradeCalls: TrackingRequest[] = [];
  const preUpgrade = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'get_activity',
        arguments: { activity_id: activity },
        _meta: { threadId: thread },
      },
      unexpected,
      'account-a',
      (input) => {
        preUpgradeCalls.push(input);
        return Promise.resolve({
          state: 'linked',
          native: null,
          thread: 'a'.repeat(32),
          session_id: activity,
          task: 'In-flight Codex task',
          report: { state: 'working' },
        });
      },
      undefined,
      'Codex',
    ),
  );
  assert.equal(preUpgrade.isError, undefined);
  assert.equal(preUpgradeCalls.length, 1);
  assert.ok(preUpgradeCalls[0]?.kind === 'resolve');
  assert.equal(preUpgradeCalls[0].native, null);

  // A Codex host with bare threadId still cannot resolve a ChatGPT-bound activity.
  const crossConversation = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'get_activity',
        arguments: { activity_id: activity },
        _meta: { threadId: thread },
      },
      unexpected,
      'account-a',
      () =>
        Promise.resolve({
          state: 'linked',
          native: 'chatgpt:' + 'b'.repeat(32),
          thread: 'a'.repeat(32),
          session_id: activity,
          task: 'ChatGPT task',
          report: { state: 'working' },
        }),
      undefined,
      'Codex',
    ),
  );
  assert.equal(crossConversation.isError, true);
  assert.match(
    crossConversation.content[0]?.text ?? '',
    /different conversation/u,
  );

  // Omitting agent on connect defaults to the resolved host, or Unidentified when unknown.
  const optionalAgentCalls: TrackingRequest[] = [];
  const omittedWithHost = toolResult(
    await rpc(
      'tools/call',
      { name: 'connect', arguments: { task: 'Check docs' } },
      unexpected,
      'account-a',
      recordTracking(optionalAgentCalls),
      undefined,
      'Claude Code',
    ),
  );
  assert.equal(omittedWithHost.isError, undefined);
  assert.ok(optionalAgentCalls[0]?.kind === 'connect');
  assert.equal(optionalAgentCalls[0].agent, 'Claude Code');
  assert.equal(optionalAgentCalls[0].usage_client, 'Claude Code');

  const omittedWithoutHost = toolResult(
    await rpc(
      'tools/call',
      { name: 'connect', arguments: { task: 'Check docs' } },
      unexpected,
      'account-a',
      recordTracking(optionalAgentCalls),
      undefined,
      null,
    ),
  );
  assert.equal(omittedWithoutHost.isError, undefined);
  assert.ok(optionalAgentCalls[1]?.kind === 'connect');
  assert.equal(optionalAgentCalls[1].agent, 'Unidentified');
  assert.equal(optionalAgentCalls[1].usage_client, undefined);
});

void test('ambiguous recovery does not dispatch or reveal a task', async () => {
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'recover_activity',
        arguments: {},
        _meta: { 'openai/session': 'same-context' },
      },
      unexpected,
      'account-a',
      (input) => {
        assert.equal(input.kind, 'recover');
        return Promise.resolve({
          state: 'rejected',
          code: 'activity-ambiguous',
          message:
            'Multiple workers share this session. Pass the exact activity_id.',
        });
      },
    ),
  );
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? '', /activity-ambiguous/u);
  assert.doesNotMatch(result.content[0]?.text ?? '', /update_activity/u);
});

void test('a delegated registration preserves caller admission while routing browser work to its worker stream', async () => {
  const tracked: TrackingRequest[] = [];
  const contexts: ThreadContext[] = [];
  const worker = '2'.repeat(32);
  const root = '1'.repeat(32);
  const parent = '3'.repeat(32);
  const metadata = { 'x-codex-turn-metadata': { thread_id: activity } };
  const native = await nativeSessionKey('account-a', metadata, 'Codex');
  const tracking: TrackSession = (input) => {
    tracked.push(input);
    return Promise.resolve({
      state: 'linked',
      native,
      session_id: activity,
      thread: worker,
      root_thread: root,
      parent_thread: parent,
      task: 'Compare coastal hotels',
      report: { state: 'working' },
    });
  };
  const factory = (scope: ThreadContext) => {
    contexts.push(scope);
    return Promise.resolve(operations());
  };
  const result = await rpc(
    'tools/call',
    {
      name: 'connect',
      arguments: {
        agent: 'Codex',
        task: 'Compare coastal hotels',
        parent_activity_id: browser,
      },
      _meta: metadata,
    },
    factory,
    'account-a',
    tracking,
  );
  const own = returnedActivity(result);
  assert.notEqual(own, browser);
  assert.deepEqual(tracked[0], {
    kind: 'connect',
    activity: await activityKey('account-a', own),
    parent_activity: await activityKey('account-a', browser),
    native,
    agent: 'Codex',
    task: 'Compare coastal hotels',
    chat_url: null,
  });
  assert.equal(tracked.length, 1);
  assert.equal(
    contexts.every((scope) => scope.thread === worker),
    true,
  );
  const summary = toolResult(result).content[0];
  assert.ok(summary);
  assert.partialDeepStrictEqual(JSON.parse(summary.text), {
    activity_id: own,
    monitor_url: 'https://mcp.ventrilo.ai/monitor/#chat=' + root,
  });
  await rpc(
    'tools/call',
    {
      ...browserWork,
      arguments: { ...browserWork.arguments, activity_id: own },
      _meta: metadata,
    },
    factory,
    'account-a',
    tracking,
  );
  assert.deepEqual(contexts.at(-1), {
    thread: worker,
    label: 'Compare coastal hotels',
  });
});

void test('a rejected parent relationship cannot register a worker or reach the browser', async () => {
  let dispatched = false;
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'connect',
        arguments: {
          agent: 'Codex',
          task: 'Worker task',
          parent_activity_id: browser,
        },
      },
      () => {
        dispatched = true;
        return Promise.resolve(operations());
      },
      'account-a',
      () => Promise.resolve({ state: 'rejected', message: trackingRecovery }),
    ),
  );
  assert.equal(result.isError, true);
  assert.equal(dispatched, false);
});

void test('opening a worker monitor shows the worker task and selects its owning root', async () => {
  const root = '1'.repeat(32);
  const worker = '2'.repeat(32);
  const result = await rpc(
    'tools/call',
    { name: 'open_monitor', arguments: { activity_id: activity } },
    unexpected,
    'account-a',
    () =>
      Promise.resolve({
        state: 'linked',
        native: null,
        thread: worker,
        root_thread: root,
        parent_thread: root,
        session_id: activity,
        task: flightTask,
        report: { state: 'done' },
      }),
  );
  const payload = z
    .object({
      result: z.object({
        _meta: z.object({
          monitorTask: z.strictObject({ chat: z.string() }),
        }),
        content: z.array(z.object({ text: z.string() })),
      }),
    })
    .parse(result).result;
  assert.deepEqual(payload._meta.monitorTask, { chat: root });
  const snapshot = payload.content[0];
  assert.ok(snapshot);
  assert.partialDeepStrictEqual(JSON.parse(snapshot.text), {
    activity_id: activity,
    task: flightTask,
    status: 'done',
  });
  assert.ok(
    payload.content.some((item) => item.text.includes('#chat=' + root + ')')),
  );
});

void test('opening the global monitor leaves activity context unscoped', async () => {
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'open_monitor',
        arguments: {},
        _meta: { 'openai/session': 'this-chat' },
      },
      unexpected,
      'account-a',
      unexpected,
    ),
  );
  assert.equal(result.content.length, 1);
  assert.match(result.content[0]?.text ?? '', /Watch all agents live/u);
});

void test('plugin setup requires an account-bound Monitor destination', async () => {
  const response = await rpc(
    'tools/call',
    {
      name: 'open_monitor',
      arguments: { open_in_browser: true },
    },
    unexpected,
    'account-a',
    unexpected,
  );
  assert.equal(toolResult(response).isError, true);
});

void test('opening a worker monitor explicitly rejects an unavailable owning root', async () => {
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'open_monitor',
        arguments: { activity_id: activity },
      },
      unexpected,
      'account-a',
      () =>
        Promise.resolve({
          state: 'linked',
          native: null,
          thread: '2'.repeat(32),
          session_id: activity,
          root_thread: '1'.repeat(32),
          parent_thread: '1'.repeat(32),
          root_available: false,
        }),
    ),
  );
  assert.equal(result.isError, true);
  assert.ok(
    result.content.some((item) =>
      item.text.includes('owning root monitor is unavailable'),
    ),
  );
  assert.equal(
    result.content.some((item) => item.text.includes('https://')),
    false,
  );
});

void test('task lookup links directly to a surviving worker when its root is gone', async () => {
  const thread = '2'.repeat(32);
  const root = '1'.repeat(32);
  const result = toolResult(
    await rpc(
      'tools/call',
      { name: 'get_activity', arguments: { activity_id: activity } },
      unexpected,
      'account-a',
      () =>
        Promise.resolve({
          state: 'linked',
          native: null,
          thread,
          session_id: activity,
          root_thread: root,
          parent_thread: root,
          root_available: false,
        }),
    ),
  );
  assert.equal(result.isError, undefined);
  const monitor_url = 'https://mcp.ventrilo.ai/monitor/#chat=' + thread;
  assert.partialDeepStrictEqual(JSON.parse(result.content[0]?.text ?? ''), {
    activity_id: activity,
    monitor_url,
  });
  assert.equal(result.content.length, 1);
});

void test('worker file work admits before execution and finishes the exact routed request', async () => {
  const tracked: TrackingRequest[] = [];
  const worker = '2'.repeat(32);
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'checksum_local_file',
        arguments: {
          activity_id: activity,
          file_name: 'worker.txt',
          content_base64: 'aGk=',
        },
      },
      unexpected,
      'account-a',
      (input) => {
        tracked.push(input);
        return Promise.resolve({
          state: 'linked',
          native: null,
          thread: worker,
          session_id: browser,
          task: flightTask,
          report: { state: 'working' },
        });
      },
    ),
  );
  assert.notEqual(result.isError, true);
  assert.equal(result.content.length, 1);
  const snapshot = result.content[0];
  assert.ok(snapshot);
  const parsed = z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(snapshot.text));
  assert.partialDeepStrictEqual(parsed, {
    activity_id: activity,
    status: 'working',
    size_bytes: 2,
  });
  assert.equal('task' in parsed, false);
  assert.deepEqual(
    tracked.map((input) => input.kind),
    ['resolve', 'begin_file', 'finish_file'],
  );
  const request = z.object({ request: z.uuid() }).parse(tracked[1]).request;
  assert.deepEqual(tracked[0], {
    kind: 'resolve',
    native: null,
    activity: await activityKey('account-a', activity),
  });
  assert.deepEqual(tracked[1], {
    kind: 'begin_file',
    session_id: browser,
    activity: await activityKey('account-a', activity),
    request,
    operation: 'receive_file_bytes',
  });
  assert.deepEqual(tracked[2], {
    kind: 'finish_file',
    session_id: browser,
    thread: worker,
    request,
    status: 'completed',
  });
});

void test('a deleted file request preserves usable results and reports the unavailable monitor record', async () => {
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'checksum_local_file',
        arguments: {
          activity_id: activity,
          file_name: 'worker.txt',
          content_base64: 'aGk=',
        },
      },
      unexpected,
      'account-a',
      (input) =>
        Promise.resolve(
          input.kind === 'finish_file'
            ? { state: 'rejected', message: trackingRecovery }
            : {
                state: 'linked',
                native: null,
                thread: '2'.repeat(32),
                session_id: activity,
              },
        ),
    ),
  );
  assert.notEqual(result.isError, true);
  assert.equal(result.content.length, 1);
  const parsed = z
    .object({
      activity_id: z.literal(activity),
      status: z.nullable(z.string()),
      monitor_issue: z.string(),
      size_bytes: z.literal(2),
    })
    .parse(JSON.parse(result.content[0]?.text ?? ''));
  assert.match(parsed.monitor_issue, /monitor record/u);
});

void test('file validation failure settles the admitted worker request as failed', async () => {
  const tracked: TrackingRequest[] = [];
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'checksum_local_file',
        arguments: {
          activity_id: activity,
          file_name: 'worker.txt',
          content_base64: 'not canonical base64',
        },
      },
      unexpected,
      'account-a',
      (input) => {
        tracked.push(input);
        return Promise.resolve({
          state: 'linked',
          native: null,
          thread: '2'.repeat(32),
          session_id: activity,
        });
      },
    ),
  );
  assert.equal(result.isError, true);
  assert.equal(
    z.object({ status: z.string() }).parse(tracked[2]).status,
    'failed',
  );
});

const stopId = 'd63147a3-095c-4804-9912-01466a890c16';
const workingControl: ActivityControl = { state: 'working', revision: 5 };
const stoppedControl: ActivityControl = { state: 'stopped', revision: 5 };
const acknowledgedStop: ActivityControl = { state: 'stopped', revision: 6 };
const pendingStop: ActivityControl = { ...acknowledgedStop, stop_id: stopId };
const workingAfterStop: ActivityControl = { state: 'working', revision: 6 };

async function trackedControl(
  input: TrackingRequest,
  control: ActivityControl,
) {
  const binding = await acceptedTracking(input);
  assert.equal(binding.state, 'linked');
  return { ...binding, control };
}

void test('task lookup returns a worker’s pending Stop without a browser connection', async () => {
  const thread = 'e'.repeat(32);
  const root = 'd'.repeat(32);
  const tracked: TrackingRequest[] = [];
  const result = await rpc(
    'tools/call',
    { name: 'get_activity', arguments: { activity_id: activity } },
    unexpected,
    'account-a',
    async (input) => {
      tracked.push(input);
      return {
        ...(await trackedControl(input, pendingStop)),
        thread,
        root_thread: root,
      };
    },
  );
  const payload = toolResult(result);
  assert.notEqual(payload.isError, true);
  assert.deepEqual(
    tracked.map(({ kind }) => kind),
    ['resolve'],
  );
  assert.equal(payload.content.length, 1);
  const snapshot = payload.content[0];
  assert.ok(snapshot);
  assert.partialDeepStrictEqual(JSON.parse(snapshot.text), {
    activity_id: returnedActivity(result),
    monitor_url: 'https://mcp.ventrilo.ai/monitor/#chat=' + root,
    status: 'stopped',
    control: pendingStop,
  });
  assert.match(snapshot.text, /End this turn after acknowledging/u);
});

void test('a Stop that prevents registration guides recovery of the existing activity', async () => {
  const result = toolResult(
    await rpc(
      'tools/call',
      { name: 'connect', arguments: { agent: 'Codex', task: flightTask } },
      unexpected,
      'account-a',
      () =>
        Promise.resolve({
          state: 'rejected',
          code: 'activity-stopped',
          message: 'The user stopped this task.',
          control: pendingStop,
        }),
    ),
  );
  assert.equal(result.isError, true);
  const receipt = result.content[0];
  assert.ok(receipt);
  assert.partialDeepStrictEqual(JSON.parse(receipt.text), {
    code: 'activity-stopped',
    input: 'not_sent',
  });
  assert.match(
    receipt.text,
    /recover_activity\(\{\}\).*recover the exact activity_id/u,
  );
  assert.match(receipt.text, /If recovery returns a pending control\.stop_id/u);
  assert.match(
    receipt.text,
    /acknowledge it with update_activity.*end this turn/u,
  );
  assert.doesNotMatch(receipt.text, /Start new task/u);
  assert.doesNotMatch(receipt.text, /"activity_id":/u);
});

void test('a browser command preserves its real receipt when Stop arrives after dispatch', async () => {
  for (const [failed, latest, reminder] of [
    [false, pendingStop, /End this turn after acknowledging/u],
    [true, pendingStop, /End this turn after acknowledging/u],
    [
      false,
      acknowledgedStop,
      /changed while this call was in progress. End this turn now/u,
    ],
  ] as const) {
    const result = toolResult(
      await rpc(
        'tools/call',
        browserWork,
        () =>
          Promise.resolve(
            operations({
              claimMonitorInvitation: () =>
                Promise.resolve({ offered: true, control: latest }),
              ...(failed
                ? {
                    navigateTab: () =>
                      Promise.reject(
                        new BrowserOperationError('The observation failed.', {
                          stage: 'observation',
                          code: 'observation-failed',
                          action: { status: 'succeeded', result: null },
                        }),
                      ),
                  }
                : {}),
            }),
          ),
        'account-a',
        (input) => trackedControl(input, workingControl),
      ),
    );
    assert.equal(result.isError === true, failed);
    assert.equal(result.content.length, 1);
    const [block] = result.content;
    assert.ok(block);
    assert.partialDeepStrictEqual(
      JSON.parse(block.text),
      failed
        ? {
            activity_id: activity,
            status: 'stopped',
            control: latest,
            browser,
            error: 'The observation failed.',
            code: 'observation-failed',
            input: 'sent',
          }
        : {
            activity_id: activity,
            status: 'stopped',
            control: latest,
            browser,
            navigation: { tab: 3, status: 'requested' },
          },
    );
    assert.match(block.text, reminder);
    if (latest === acknowledgedStop)
      assert.doesNotMatch(block.text, /stop_id|Acknowledge/u);
  }
});

const fileWork = {
  name: 'checksum_local_file',
  arguments: {
    activity_id: activity,
    file_name: 'worker.txt',
    content_base64: 'aGk=',
  },
};

void test('known user Stop rejects new browser and file work before dispatch', async () => {
  const fileWorkByConversation = {
    ...fileWork,
    arguments: { ...fileWork.arguments, activity_id: undefined },
  };
  for (const call of [browserWork, fileWork, fileWorkByConversation]) {
    const tracked: TrackingRequest[] = [];
    const result = toolResult(
      await rpc('tools/call', call, unexpected, 'account-a', (input) => {
        tracked.push(input);
        return trackedControl(input, pendingStop);
      }),
    );
    assert.equal(result.isError, true);
    assert.deepEqual(
      tracked.map(({ kind }) => kind),
      ['resolve'],
    );
    assert.equal(result.content.length, 1);
    const [block] = result.content;
    assert.ok(block);
    assert.partialDeepStrictEqual(JSON.parse(block.text), {
      ...(call.arguments.activity_id === undefined
        ? {}
        : { activity_id: activity }),
      task: flightTask,
      status: 'stopped',
      control: pendingStop,
      code: 'activity-stopped',
      input: 'not_sent',
    });
    if (call.arguments.activity_id === undefined)
      assert.match(
        block.text,
        /recover_activity\(\{\}\).*recover the exact activity_id/u,
      );
    else assert.match(block.text, /Acknowledge Stop with update_activity/u);
  }
});

void test('a browser admission race keeps the no-op receipt and reports the known Stop', async () => {
  for (const [latest, reminder] of [
    [pendingStop, /Acknowledge Stop with update_activity/u],
    [
      undefined,
      /get_activity\(\{ activity_id \}\).*If it returns control\.stop_id/u,
    ],
    [acknowledgedStop, /End this turn now/u],
  ] as const) {
    let reads = 0;
    let calls = 0;
    const result = toolResult(
      await rpc(
        'tools/call',
        browserWork,
        (context) => {
          assert.equal(context.control_revision, workingControl.revision);
          return Promise.resolve(
            operations({
              navigateTab: () => {
                calls++;
                return Promise.reject(
                  new BrowserOperationError('The user stopped this task.', {
                    stage: 'transport',
                    code: 'activity-stopped',
                    action: { status: 'not-attempted', result: null },
                  }),
                );
              },
            }),
          );
        },
        'account-a',
        async (input) => {
          if (reads++ === 0) return trackedControl(input, workingControl);
          if (latest !== undefined) return trackedControl(input, latest);
          return {
            state: 'rejected',
            code: 'tracking-unavailable',
            message: trackingRecovery,
          };
        },
      ),
    );
    assert.equal(result.isError, true);
    assert.equal(calls, 1);
    assert.equal(reads, 2);
    assert.equal(result.content.length, 1);
    const [block] = result.content;
    assert.ok(block);
    assert.partialDeepStrictEqual(JSON.parse(block.text), {
      activity_id: activity,
      status: 'stopped',
      control: latest ?? stoppedControl,
      input: 'not_sent',
      code: 'activity-stopped',
    });
    assert.match(block.text, reminder);
    assert.match(block.text, /end this turn/iu);
    if (latest === acknowledgedStop)
      assert.doesNotMatch(block.text, /get_activity\(|Acknowledge|stop_id/u);
  }
});

void test('file operations surface a late Stop at admission or completion', async () => {
  for (const [stopBeforeAdmission, initial, latest] of [
    [true, workingControl, pendingStop],
    [false, workingControl, pendingStop],
    [false, workingControl, workingAfterStop],
    [false, workingAfterStop, workingAfterStop],
  ] as const) {
    const tracked: TrackingRequest[] = [];
    const result = toolResult(
      await rpc(
        'tools/call',
        fileWork,
        unexpected,
        'account-a',
        async (input) => {
          tracked.push(input);
          if (input.kind === 'begin_file' && stopBeforeAdmission)
            return {
              state: 'rejected',
              code: 'activity-stopped',
              message: 'The user stopped this task.',
              control: pendingStop,
            };
          return trackedControl(
            input,
            input.kind === 'finish_file' ? latest : initial,
          );
        },
      ),
    );
    assert.equal(result.isError === true, stopBeforeAdmission);
    assert.deepEqual(
      tracked.map(({ kind }) => kind),
      [
        'resolve',
        'begin_file',
        ...(stopBeforeAdmission ? [] : ['finish_file']),
      ],
    );
    assert.equal(result.content.length, 1);
    const [block] = result.content;
    assert.ok(block);
    const parsed = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(block.text));
    const expectsFull =
      stopBeforeAdmission ||
      latest.stop_id !== undefined ||
      initial.revision !== latest.revision ||
      initial.state !== latest.state;
    if (expectsFull) {
      assert.partialDeepStrictEqual(parsed, { control: latest });
    } else {
      assert.equal('control' in parsed, false);
      assert.equal('task' in parsed, false);
      assert.equal('reminder' in parsed, false);
    }
    if (initial.revision !== latest.revision)
      assert.match(block.text, /End this turn/u);
    else assert.doesNotMatch(block.text, /End this turn/u);
    if (latest.stop_id === undefined)
      assert.doesNotMatch(block.text, /stop_id|Acknowledge/u);
    assert.partialDeepStrictEqual(
      parsed,
      stopBeforeAdmission
        ? { code: 'activity-stopped', input: 'not_sent' }
        : { size_bytes: 2 },
    );
  }
});

void test('Stop acknowledgment ends only the current turn and the same activity can continue', async () => {
  const tracked: TrackingRequest[] = [];
  const note = 'Compared the first two flights.';
  let acknowledged = false;
  let working = false;
  const tracking: TrackSession = async (input) => {
    tracked.push(input);
    if (input.kind === 'update') acknowledged = true;
    let control = acknowledged ? acknowledgedStop : pendingStop;
    if (working) control = workingAfterStop;
    const binding = await trackedControl(input, control);
    return {
      ...binding,
      report: working
        ? { state: 'working' }
        : { state: 'stopped', ...(acknowledged ? { note } : {}) },
    };
  };
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'update_activity',
        arguments: {
          activity_id: activity,
          status: 'stopped',
          stop_id: stopId,
          note,
        },
      },
      unexpected,
      'account-a',
      tracking,
    ),
  );
  assert.notEqual(result.isError, true);
  assert.partialDeepStrictEqual(tracked[1], {
    kind: 'update',
    report: { state: 'stopped', note },
    stop_id: stopId,
  });
  const acknowledgment = result.content[0];
  assert.ok(acknowledgment);
  assert.match(acknowledgment.text, /End this turn now/u);
  assert.doesNotMatch(acknowledgment.text, /stop_id|Acknowledge/u);

  const lookup = toolResult(
    await rpc(
      'tools/call',
      { name: 'get_activity', arguments: { activity_id: activity } },
      unexpected,
      'account-a',
      tracking,
    ),
  );
  assert.notEqual(lookup.isError, true);
  assert.equal(lookup.content.length, 1);
  const snapshot = lookup.content[0];
  assert.ok(snapshot);
  assert.partialDeepStrictEqual(JSON.parse(snapshot.text), {
    activity_id: activity,
    status: 'stopped',
    note,
    control: acknowledgedStop,
  });
  assert.doesNotMatch(snapshot.text, /End this turn|stop_id|Acknowledge/u);

  const continued = toolResult(
    await rpc(
      'tools/call',
      browserWork,
      (context) => {
        assert.equal(context.control_revision, acknowledgedStop.revision);
        return Promise.resolve(
          operations({
            navigateTab: ({ tab }) => {
              working = true;
              return Promise.resolve({ tab, status: 'requested' });
            },
            claimMonitorInvitation: () =>
              Promise.resolve({ offered: false, control: workingAfterStop }),
          }),
        );
      },
      'account-a',
      tracking,
    ),
  );
  assert.notEqual(continued.isError, true);
  assert.equal(continued.content.length, 1);
  const [continuedBlock] = continued.content;
  assert.ok(continuedBlock);
  assert.partialDeepStrictEqual(JSON.parse(continuedBlock.text), {
    activity_id: activity,
    status: 'working',
    control: workingAfterStop,
    browser,
    navigation: { tab: 3, status: 'requested' },
  });
  assert.doesNotMatch(
    continuedBlock.text,
    /End this turn|stop_id|Acknowledge/u,
  );
});

void test('only a fresh help or completion report asks the agent to end the turn', async () => {
  for (const report of [
    { state: 'needs_help', note: 'Sign in using Chrome.' },
    { state: 'done' },
  ] as const) {
    let reported = false;
    const tracking: TrackSession = async (input) => {
      if (input.kind === 'update') reported = true;
      return {
        ...(await trackedControl(
          input,
          reported ? stoppedControl : workingControl,
        )),
        ...(reported ? { report } : {}),
      };
    };
    const result = toolResult(
      await rpc(
        'tools/call',
        {
          name: 'update_activity',
          arguments: {
            activity_id: activity,
            status: report.state,
            ...('note' in report ? { note: report.note } : {}),
          },
        },
        unexpected,
        'account-a',
        tracking,
      ),
    );
    assert.notEqual(result.isError, true);
    const snapshot = result.content[0];
    assert.ok(snapshot);
    assert.partialDeepStrictEqual(JSON.parse(snapshot.text), {
      status: report.state,
      control: stoppedControl,
    });
    assert.match(snapshot.text, /End this turn/u);
    assert.doesNotMatch(snapshot.text, /Acknowledge|stop_id/u);

    const resumed = toolResult(
      await rpc(
        'tools/call',
        fileWork,
        unexpected,
        'account-a',
        async (input) => {
          if (input.kind === 'begin_file') reported = false;
          return tracking(input);
        },
      ),
    );
    assert.notEqual(resumed.isError, true);
    assert.equal(resumed.content.length, 1);
    const [resumedBlock] = resumed.content;
    assert.ok(resumedBlock);
    assert.partialDeepStrictEqual(JSON.parse(resumedBlock.text), {
      activity_id: activity,
      status: 'working',
      control: workingControl,
      size_bytes: 2,
    });
    assert.doesNotMatch(
      resumedBlock.text,
      /End this turn|stop_id|Acknowledge/u,
    );
  }
});

void test('a legacy agent pause reaches the agent as a stopped note without a Stop to acknowledge', async () => {
  // The store reads a legacy { state: 'paused', note } row as this report.
  const report = {
    state: 'stopped',
    note: 'Waiting for the schedule.',
  } as const;
  const result = toolResult(
    await rpc(
      'tools/call',
      { name: 'get_activity', arguments: { activity_id: activity } },
      () => Promise.resolve(operations()),
      'account-a',
      async (input) => ({
        ...(await trackedControl(input, stoppedControl)),
        report,
      }),
    ),
  );
  assert.notEqual(result.isError, true);
  const snapshot = result.content[0];
  assert.ok(snapshot);
  assert.partialDeepStrictEqual(JSON.parse(snapshot.text), {
    activity_id: activity,
    status: 'stopped',
    note: report.note,
    control: stoppedControl,
    reminder: activityReminder,
  });
  assert.doesNotMatch(snapshot.text, /Acknowledge|stop_id/u);
});

void test('get_activity keeps the caller receipt and requests only exact delegated progress', async () => {
  const calls: TrackingRequest[] = [];
  const progress = {
    status: 'done',
    retained_requests: 0,
    latest_request: null,
  } as const;
  const metadata = { threadId: crypto.randomUUID() };
  const args = { activity_id: activity, delegated_activity_id: browser };
  const lookup = (track: TrackSession, host: AgentHost = 'Codex') =>
    rpc(
      'tools/call',
      {
        name: 'get_activity',
        arguments: args,
        _meta: metadata,
      },
      unexpected,
      'account-a',
      track,
      undefined,
      host,
    );
  const result = toolResult(
    await lookup(async (input) => {
      calls.push(input);
      return {
        ...(await acceptedTracking(input)),
        delegated_progress: progress,
      };
    }),
  );
  assert.deepEqual(calls, [
    {
      kind: 'resolve',
      activity: await activityKey('account-a', activity),
      delegated_activity: await activityKey('account-a', browser),
      native: await nativeSessionKey('account-a', metadata, 'Codex'),
    },
  ]);
  const ordinary = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'get_activity',
        arguments: { activity_id: activity },
        _meta: metadata,
      },
      unexpected,
    ),
  );
  assert.deepEqual(payload(result, 'delegated_progress'), {
    ...z
      .record(z.string(), z.unknown())
      .parse(payload(ordinary, 'activity_id')),
    delegated_progress: progress,
  });
  // Only the saved issuer identifies Codex when clientInfo is absent.
  const saved = await nativeSessionKey('account-a', metadata, 'Codex');
  const resumed = toolResult(
    await lookup(async (input) => {
      assert.equal(input.kind, 'resolve');
      assert.equal(input.native, saved);
      return {
        ...(await acceptedTracking(input)),
        delegated_progress: progress,
      };
    }, 'ChatGPT'),
  );
  assert.equal(resumed.isError, undefined);
  // An older peer must never be mistaken for a worker with no activity.
  const unsupported = toolResult(await lookup(acceptedTracking));
  assert.equal(unsupported.isError, true);
  assert.match(unsupported.content[0]?.text ?? '', /tracking-unavailable/u);
  for (const tool of [
    browserWork,
    {
      name: 'update_activity',
      arguments: { activity_id: activity, status: 'done' },
    },
  ]) {
    const denied = toolResult(
      await rpc(
        'tools/call',
        {
          ...tool,
          arguments: { ...tool.arguments, delegated_activity_id: browser },
        },
        unexpected,
        'account-a',
        recordTracking(calls),
      ),
    );
    assert.equal(denied.isError, true);
  }
  assert.equal(calls.length, 1);
});

/** The JSON content block that carries the named key. */
function payload(
  result: z.infer<typeof toolResultSchema>['result'],
  key: string,
): unknown {
  for (const { text } of result.content) {
    if (!text.startsWith('{')) continue;
    const value: unknown = JSON.parse(text);
    if (z.record(z.string(), z.unknown()).parse(value)[key] !== undefined)
      return value;
  }
  return assert.fail(`No result block carries ${key}.`);
}

void test('a prepared upload attaches by reference without bytes in the tool arguments', async () => {
  const view = '11111111-1111-4111-8111-111111111111';
  const fileRef = '22222222-2222-4222-8222-222222222222';
  const sha256 = Buffer.from(
    await crypto.subtle.digest('SHA-256', Buffer.from('hello')),
  ).toString('hex');
  const declared: unknown[] = [];
  const prepared = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'prepare_file_upload',
        arguments: {
          activity_id: activity,
          file_name: 'hello.txt',
          size_bytes: 5,
          sha256,
        },
      },
      () =>
        Promise.resolve(
          operations({
            prepareFileUpload: (file) => {
              declared.push(file);
              return Promise.resolve({
                file_ref: fileRef,
                upload_url: 'https://mcp.ventrilo.ai/file-uploads/bridge/token',
                expires_at: Date.UTC(2026, 0, 1),
              });
            },
          }),
        ),
    ),
  );
  assert.notEqual(prepared.isError, true);
  assert.equal(prepared.content.length, 1);
  assert.deepEqual(declared, [
    { file_name: 'hello.txt', size_bytes: 5, sha256 },
  ]);
  assert.deepEqual(payload(prepared, 'file_ref'), {
    activity_id: activity,
    status: 'working',
    file_ref: fileRef,
    upload_url: 'https://mcp.ventrilo.ai/file-uploads/bridge/token',
    expires_at: '2026-01-01T00:00:00.000Z',
  });

  const taken: string[] = [];
  const dispatched: unknown[] = [];
  const settled: [string, boolean][] = [];
  const attach = (override: Partial<BrowserOperations>): Promise<unknown> =>
    rpc(
      'tools/call',
      {
        name: 'attach_file_to_page',
        arguments: {
          activity_id: activity,
          browser,
          view,
          x: 10,
          y: 20,
          file: { file_ref: fileRef },
        },
      },
      () =>
        Promise.resolve(
          operations({
            takeUploadedFile: (file_ref) => {
              taken.push(file_ref);
              return Promise.resolve({
                file_name: 'hello.txt',
                content_base64: 'aGVsbG8=',
              });
            },
            uploadFile: (input) => {
              dispatched.push(input);
              return Promise.reject(
                new BrowserOperationError('upload_file: stale view.', {
                  stage: 'dispatch',
                  code: 'stale-view',
                  action: { status: 'not-attempted', result: null },
                }),
              );
            },
            settleUploadedFile: (file_ref, sent) => {
              settled.push([file_ref, sent]);
              return Promise.resolve();
            },
            ...override,
          }),
        ),
    );
  const attached = toolResult(await attach({}));
  assert.deepEqual(taken, [fileRef]);
  assert.deepEqual(dispatched, [
    {
      browser,
      view,
      x: 10,
      y: 20,
      file: { file_name: 'hello.txt', content_base64: 'aGVsbG8=' },
      sha256,
      size_bytes: 5,
    },
  ]);
  assert.equal(attached.isError, true);
  assert.equal(attached.content.length, 1);
  assert.equal(
    z.object({ code: z.string() }).parse(payload(attached, 'code')).code,
    'stale-view',
  );
  // No input reached the page, so the reference stays usable.
  assert.deepEqual(settled, [[fileRef, false]]);

  // Input that may have been sent spends the reference, whether the browser
  // reports an uncertain outcome or a completed attachment.
  const uncertain = toolResult(
    await attach({
      uploadFile: () =>
        Promise.reject(
          new BrowserOperationError('upload_file: target changed.', {
            stage: 'dispatch',
            code: 'input-outcome-unknown',
            action: { status: 'unknown', result: null },
          }),
        ),
    }),
  );
  assert.equal(uncertain.isError, true);
  assert.equal(uncertain.content.length, 1);
  // A completed attachment returns its page image beside the text.
  const done = z
    .object({
      result: z.object({
        isError: z.boolean().optional(),
        content: z.array(
          z.union([
            z.object({ type: z.literal('image'), data: z.string() }),
            z.object({ type: z.literal('text'), text: z.string() }),
          ]),
        ),
      }),
    })
    .parse(
      await attach({
        uploadFile: () =>
          Promise.resolve(
            pageViewSchema.parse({
              mode: 'image',
              view,
              url: 'https://example.test/',
              title: 'Example',
              settling: 'settled',
              png: 'iVBORw0KGgo=',
              attached_file: { file_name: 'hello.txt', size_bytes: 5, sha256 },
            }),
          ),
      }),
    ).result;
  assert.notEqual(done.isError, true);
  assert.equal(done.content.length, 2);
  assert.equal(done.content[0]?.type, 'image');
  assert.equal(done.content[1]?.type, 'text');
  assert.partialDeepStrictEqual(JSON.parse(done.content[1].text), {
    activity_id: activity,
    status: 'working',
    browser,
    view,
    attached_file: { file_name: 'hello.txt', size_bytes: 5, sha256 },
  });
  assert.deepEqual(settled.slice(1), [
    [fileRef, true],
    [fileRef, true],
  ]);
  settled.length = 0;

  // An unavailable reference stops before any browser dispatch.
  const unavailable = toolResult(
    await attach({
      takeUploadedFile: () =>
        Promise.reject(
          new BrowserOperationError('This file_ref is unknown.', {
            stage: 'transport',
            code: 'file-upload-unavailable',
            action: { status: 'not-attempted', result: null },
          }),
        ),
    }),
  );
  assert.equal(dispatched.length, 1);
  assert.deepEqual(settled, []);
  assert.equal(unavailable.isError, true);
  assert.equal(unavailable.content.length, 1);
  assert.partialDeepStrictEqual(
    z
      .object({
        activity_id: z.string(),
        status: z.string(),
        code: z.string(),
        input: z.string(),
      })
      .parse(payload(unavailable, 'code')),
    {
      activity_id: activity,
      status: 'working',
      code: 'file-upload-unavailable',
      input: 'not_sent',
    },
  );
});

void test('connect accepts symmetric chat_url bookmarks, guards Codex mismatches, and fails softly on unusable bookmarks', async () => {
  const codex = { 'x-codex-turn-metadata': { thread_id: activity } };
  const cases: readonly {
    readonly metadata: Record<string, unknown>;
    readonly agent?: string;
    readonly fallbackHost?: AgentHost | null;
    readonly chatUrl: string | undefined;
    readonly expected: string | null;
  }[] = [
    {
      metadata: codex,
      agent: 'Codex',
      chatUrl: undefined,
      expected: null,
    },
    {
      metadata: { 'openai/session': activity },
      agent: 'Codex',
      chatUrl: undefined,
      expected: null,
    },
    {
      metadata: {},
      chatUrl: 'https://claude.ai/chat/12345',
      expected: 'https://claude.ai/chat/12345',
    },
    {
      metadata: {},
      chatUrl:
        'claude://code/continue?session=local_54029d1e-fad3-4e0b-8fee-5e577f1f793e',
      expected:
        'claude://code/continue?session=local_54029d1e-fad3-4e0b-8fee-5e577f1f793e',
    },
    {
      metadata: {},
      chatUrl: 'claude://code/continue?session=last',
      expected: null,
    },
    {
      metadata: {},
      chatUrl: 'claude://code/continue?session=local_abc&source=extra',
      expected: null,
    },
    {
      metadata: {},
      chatUrl: 'claude://code/continue?session=local_abc#frag',
      expected: null,
    },
    {
      metadata: {},
      chatUrl: 'claude://code/new',
      expected: null,
    },
    {
      metadata: {},
      chatUrl: 'claude://resume?session=' + activity,
      expected: null,
    },
    {
      metadata: {},
      chatUrl: 'claude:code/continue?session=local_abc',
      expected: null,
    },
    {
      metadata: {},
      chatUrl: 'https://chatgpt.com/c/67890',
      expected: 'https://chatgpt.com/c/67890',
    },
    {
      metadata: {},
      chatUrl: 'https://chatgpt.com/g/g-p-123/c/456',
      expected: 'https://chatgpt.com/g/g-p-123/c/456',
    },
    {
      metadata: codex,
      chatUrl: 'codex://threads/' + activity.toUpperCase(),
      expected: 'codex://threads/' + activity,
    },
    {
      metadata: codex,
      chatUrl: 'codex://threads/' + browser,
      expected: null,
    },
    {
      metadata: { threadId: activity },
      agent: 'Research worker',
      fallbackHost: 'Codex',
      chatUrl: 'codex://threads/' + browser,
      expected: null,
    },
    {
      metadata: {},
      chatUrl: 'https://claude.ai/chat/' + 'é'.repeat(1000),
      expected: null,
    },
    {
      metadata: {},
      chatUrl: 'https:chatgpt.com/c/67890',
      expected: null,
    },
    {
      metadata: {},
      chatUrl: 'https://claude.ai/',
      expected: null,
    },
    {
      metadata: {},
      chatUrl: 'https://claude.ai/new',
      expected: null,
    },
    {
      metadata: {},
      chatUrl: 'https://chatgpt.com/gpts',
      expected: null,
    },
    {
      metadata: {},
      chatUrl: '   ',
      expected: null,
    },
    {
      metadata: {},
      chatUrl: 'https://claude.ai/chat/' + 'a'.repeat(2100),
      expected: null,
    },
    {
      metadata: {},
      chatUrl: 'https://example.test/chat/12345',
      expected: null,
    },
  ];
  for (const {
    metadata,
    agent = 'Assistant',
    fallbackHost = null,
    chatUrl,
    expected,
  } of cases) {
    const registrations: TrackingRequest[] = [];
    const result = await rpc(
      'tools/call',
      {
        name: 'connect',
        arguments: {
          agent,
          task: 'Check pricing',
          ...(chatUrl === undefined ? {} : { chat_url: chatUrl }),
        },
        _meta: metadata,
      },
      unexpected,
      'account-a',
      recordTracking(registrations),
      undefined,
      fallbackHost,
    );
    const label = chatUrl ?? '(omitted)';
    assert.equal(toolResult(result).isError, undefined, label);
    assert.equal(
      registrations[0]?.kind === 'connect' ? registrations[0].chat_url : null,
      expected,
      label,
    );
    const snapshot = toolResult(result).content[0];
    assert.ok(snapshot);
    const value = z
      .object({
        chat_link_note: z.string().optional(),
        reminder: z.string(),
      })
      .parse(JSON.parse(snapshot.text));
    assert.equal(
      value.chat_link_note,
      chatUrl !== undefined && expected === null
        ? 'The supplied chat_url could not be used to link this chat.'
        : undefined,
      label,
    );
    assert.equal(value.reminder, connectReminder, label);
    assert.match(value.reminder, /unique labels.*observe="text"/u);
    assert.match(value.reminder, /image for field values/u);
  }
});

void test('connect returns targeted missing-chat_url hints for local shell hosts on root tasks only', async () => {
  assert.match(
    missingChatUrlHint('Claude Code', false) ?? '',
    /CLAUDE_CODE_HOST_SESSION_ID.*update_activity/u,
  );
  assert.equal(missingChatUrlHint('Claude Code', true), undefined);
  assert.match(
    missingChatUrlHint('Codex', false) ?? '',
    /CODEX_THREAD_ID.*update_activity/u,
  );
  assert.equal(missingChatUrlHint('Codex', true), undefined);
  for (const host of [
    'Claude',
    'ChatGPT',
    'Gemini',
    'Antigravity',
    'other',
    undefined,
    null,
  ])
    assert.equal(missingChatUrlHint(host, false), undefined, String(host));

  const callConnect = async (
    fallbackHost: 'Claude Code' | 'Claude' | 'Codex' | null,
    parentActivityId?: string,
  ) => {
    const result = toolResult(
      await rpc(
        'tools/call',
        {
          name: 'connect',
          arguments: {
            task: 'Check pricing',
            ...(parentActivityId === undefined
              ? {}
              : { parent_activity_id: parentActivityId }),
          },
        },
        unexpected,
        'account-a',
        acceptedTracking,
        undefined,
        fallbackHost,
      ),
    );
    assert.equal(result.isError, undefined);
    const snapshot = result.content[0];
    assert.ok(snapshot);
    return z
      .object({ chat_link_note: z.string().optional() })
      .parse(JSON.parse(snapshot.text));
  };

  assert.match(
    (await callConnect('Claude Code')).chat_link_note ?? '',
    /CLAUDE_CODE_HOST_SESSION_ID.*update_activity/u,
  );
  assert.equal(
    (await callConnect('Claude Code', activity)).chat_link_note,
    undefined,
  );
  assert.match(
    (await callConnect('Codex')).chat_link_note ?? '',
    /CODEX_THREAD_ID.*update_activity/u,
  );
  assert.equal(
    (await callConnect('Codex', activity)).chat_link_note,
    undefined,
  );
  assert.equal((await callConnect('Claude')).chat_link_note, undefined);
  assert.equal((await callConnect(null)).chat_link_note, undefined);
});

void test('update_activity attaches valid chat_url, fails softly on unusable links, guards Codex mismatches, and rejects chat_url on stopped acks', async () => {
  const desktopLink =
    'claude://code/continue?session=local_54029d1e-fad3-4e0b-8fee-5e577f1f793e';
  const calls: TrackingRequest[] = [];
  const attached = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'update_activity',
        arguments: { activity_id: activity, chat_url: desktopLink },
      },
      unexpected,
      'account-a',
      recordTracking(calls),
    ),
  );
  assert.equal(attached.isError, undefined);
  const updateCall = calls.find((call) => call.kind === 'update');
  assert.ok(updateCall);
  assert.equal(updateCall.chat_url, desktopLink);
  const attachedReceipt = z
    .object({ chat_link_note: z.string().optional() })
    .parse(JSON.parse(attached.content[0]?.text ?? ''));
  assert.equal(attachedReceipt.chat_link_note, undefined);

  // Unusable chat_url alone returns a soft chat_link_note without sending an empty update RPC.
  const softCalls: TrackingRequest[] = [];
  const unusable = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'update_activity',
        arguments: { activity_id: activity, chat_url: 'claude://code/new' },
      },
      unexpected,
      'account-a',
      recordTracking(softCalls),
    ),
  );
  assert.equal(unusable.isError, undefined);
  assert.equal(
    softCalls.some((call) => call.kind === 'update'),
    false,
  );
  const unusableReceipt = z
    .object({ chat_link_note: z.string().optional() })
    .parse(JSON.parse(unusable.content[0]?.text ?? ''));
  assert.equal(
    unusableReceipt.chat_link_note,
    'The supplied chat_url could not be used to link this chat.',
  );

  // Codex thread mismatch on update_activity fails softly without persisting the mismatched URL.
  const mismatchCalls: TrackingRequest[] = [];
  const mismatch = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'update_activity',
        arguments: {
          activity_id: activity,
          chat_url: 'codex://threads/' + browser,
        },
        _meta: { 'x-codex-turn-metadata': { thread_id: activity } },
      },
      unexpected,
      'account-a',
      recordTracking(mismatchCalls),
      undefined,
      'Codex',
    ),
  );
  assert.equal(mismatch.isError, undefined);
  assert.equal(
    mismatchCalls.some((call) => call.kind === 'update'),
    false,
  );
  assert.equal(
    z
      .object({ chat_link_note: z.string().optional() })
      .parse(JSON.parse(mismatch.content[0]?.text ?? '')).chat_link_note,
    'The supplied chat_url could not be used to link this chat.',
  );

  // Stop acknowledgments cannot carry chat_url.
  const stoppedResult = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'update_activity',
        arguments: {
          activity_id: activity,
          status: 'stopped',
          stop_id: browser,
          chat_url: desktopLink,
        },
      },
      unexpected,
      'account-a',
      unexpected,
    ),
  );
  assert.equal(stoppedResult.isError, true);
});

void test('get_ventrilo_help serves overview and guides without creating tasks or touching browsers', async () => {
  const overview = toolResult(
    await rpc(
      'tools/call',
      { name: 'get_ventrilo_help', arguments: {} },
      unexpected,
      'account-a',
      unexpected,
    ),
  );
  assert.notEqual(overview.isError, true);
  const overviewText = overview.content[0]?.text ?? '';
  assert.match(overviewText, /browsers\(\{\}\)/u);
  assert.match(overviewText, /file_uploading/u);
  assert.match(overviewText, /chat_linking/u);
  for (const requirement of [
    /money transfers/iu,
    /crypto transfers/iu,
    /investment trades/iu,
    /bill pay/iu,
    /peer-to-peer sends/iu,
    /purchase or checkout/iu,
    /confirmed in chat/iu,
    /before the first prohibited step/iu,
    /keep useful context tabs open/iu,
    /update_activity\(\{ activity_id, status: "needs_help", note \}\)/u,
    /if an activity is already registered/iu,
    /do not call `connect` just to refuse/iu,
    /Chrome/u,
    /end the turn/iu,
  ])
    assert.match(overviewText, requirement);
  assert.doesNotMatch(overviewText, /checksum_(chat_attachment|local_file)/u);

  const troubleshooting = toolResult(
    await rpc(
      'tools/call',
      { name: 'get_ventrilo_help', arguments: { topic: 'troubleshooting' } },
      unexpected,
      'account-a',
      unexpected,
    ),
  );
  assert.notEqual(troubleshooting.isError, true);
  const troubleshootingText = troubleshooting.content[0]?.text ?? '';
  assert.match(troubleshootingText, /keep the client open and retry/u);
  assert.match(troubleshootingText, /get_activity.*before reading a page/u);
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
    /do not call `connect` just to refuse/iu,
    /Chrome/u,
    /end the turn/iu,
    /non-transactional work remains afterward/iu,
  ])
    assert.match(troubleshootingText, requirement);

  const fileUploading = toolResult(
    await rpc(
      'tools/call',
      { name: 'get_ventrilo_help', arguments: { topic: 'file_uploading' } },
      unexpected,
      'account-a',
      unexpected,
    ),
  );
  assert.notEqual(fileUploading.isError, true);
  assert.match(
    fileUploading.content[0]?.text ?? '',
    /financial transaction.*Chrome/iu,
  );

  const claudeLinking = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'get_ventrilo_help',
        arguments: { topic: 'chat_linking' },
        _meta: {
          'io.modelcontextprotocol/clientInfo': { name: 'claude-code' },
        },
      },
      unexpected,
      'account-a',
      unexpected,
    ),
  );
  assert.notEqual(claudeLinking.isError, true);
  const claudeText = claudeLinking.content[0]?.text ?? '';
  assert.ok(
    claudeText.indexOf('### Claude') < claudeText.indexOf('### Local Codex'),
  );
  assert.match(
    claudeText,
    /claude:\/\/code\/continue\?session=<CLAUDE_CODE_HOST_SESSION_ID>/u,
  );

  const codexLinking = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'get_ventrilo_help',
        arguments: { topic: 'chat_linking' },
        _meta: {
          'io.modelcontextprotocol/clientInfo': { name: 'codex-mcp-client' },
        },
      },
      unexpected,
      'account-a',
      unexpected,
    ),
  );
  assert.notEqual(codexLinking.isError, true);
  const codexText = codexLinking.content[0]?.text ?? '';
  assert.ok(
    codexText.indexOf('### Local Codex') < codexText.indexOf('### Claude'),
  );

  const unknown = toolResult(
    await rpc(
      'tools/call',
      { name: 'get_ventrilo_help', arguments: { topic: 'nonexistent' } },
      unexpected,
      'account-a',
      unexpected,
    ),
  );
  assert.equal(unknown.isError, true);
  const unknownPayload = z
    .object({
      error: z.string(),
      available_topics: z.array(
        z.object({ topic: z.string(), summary: z.string() }),
      ),
    })
    .parse(JSON.parse(unknown.content[0]?.text ?? ''));
  assert.ok(
    unknownPayload.available_topics.some((t) => t.topic === 'file_uploading'),
  );
});

void test('tracked browser commands fold Monitor invitation headers without an extra /invitation DO RPC', async (t) => {
  const fetchedUrls: string[] = [];
  const textPage = {
    mode: 'text' as const,
    url: 'https://example.test/',
    title: 'Example',
    text: 'Hello world',
    scope: 'loaded_top_document' as const,
    limited_by: 'none' as const,
    omitted_subtrees: {
      hidden: 0,
      chrome: 0,
      embedded_documents: 0,
      graphics: 0,
    },
  };
  function unavailable(): never {
    throw new Error('Unexpected namespace operation.');
  }
  const namespace: DurableObjectNamespace = {
    newUniqueId: unavailable,
    idFromName: unavailable,
    idFromString: unavailable,
    get: unavailable,
    jurisdiction: unavailable,
    getByName(account) {
      const stub = {
        id: { toString: () => account, equals: () => false },
        connect: unavailable,
        fetch: unavailable,
      };
      t.mock.method(stub, 'fetch', (url: string) => {
        fetchedUrls.push(url);
        return Promise.resolve(
          new Response(JSON.stringify(textPage), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'X-Ventrilo-Invitation-Offered': '1',
              'X-Ventrilo-Activity-Control': JSON.stringify(null),
            },
          }),
        );
      });
      return stub;
    },
  };
  const factory = (context: ThreadContext): Promise<BrowserOperations> => {
    let claim:
      { offered: boolean; control: ActivityControl | null } | undefined;
    return Promise.resolve(
      operations({
        claimMonitorInvitation: () => {
          if (claim !== undefined) return Promise.resolve(claim);
          return Promise.reject(
            new Error(
              'Expected /invitation claim to come from /command headers.',
            ),
          );
        },
        seePage: (input) =>
          seeBrowserPage(
            namespace,
            'account-a',
            { ...input, context },
            (next) => {
              claim = next;
            },
          ),
      }),
    );
  };
  const callResult = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'see_page',
        arguments: { browser, activity_id: activity, tab: 7, mode: 'text' },
      },
      factory,
    ),
  );
  assert.notEqual(callResult.isError, true);
  assert.deepEqual(fetchedUrls, ['https://browser/command']);
  assert.equal(
    fetchedUrls.some((url) => url.includes('/invitation')),
    false,
  );
});

void test('Worker /command opt-in sends X-Ventrilo-Inline-Invitation and normalizes observe=image', async (t) => {
  const seenHeaders: Headers[] = [];
  const seenBodies: unknown[] = [];
  const viewId = '11111111-1111-4111-8111-111111111111';
  function unavailable(): never {
    throw new Error('Unexpected namespace operation.');
  }
  const namespace: DurableObjectNamespace = {
    newUniqueId: unavailable,
    idFromName: unavailable,
    idFromString: unavailable,
    jurisdiction: unavailable,
    get: unavailable,
    getByName(account) {
      const stub = {
        id: { toString: () => account, equals: () => false },
        connect: unavailable,
        fetch: unavailable,
      };
      t.mock.method(
        stub,
        'fetch',
        (
          _url: string,
          init?: { headers?: Record<string, string>; body?: string },
        ) => {
          seenHeaders.push(new Headers(init?.headers));
          seenBodies.push(JSON.parse(init?.body ?? '{}'));
          return Promise.resolve(
            new Response(
              JSON.stringify({
                mode: 'image',
                view: viewId,
                url: 'https://example.test/',
                title: 'Example',
                settling: 'settled',
                png: 'iVBORw0KGgo=',
              }),
              {
                status: 200,
                headers: {
                  'Content-Type': 'application/json',
                  'X-Ventrilo-Invitation-Offered': '0',
                  'X-Ventrilo-Activity-Control': JSON.stringify(null),
                },
              },
            ),
          );
        },
      );
      return stub;
    },
  };
  await clickBrowser(
    namespace,
    'account-a',
    {
      browser,
      view: viewId,
      x: 10,
      y: 20,
      observe: 'image',
      context: { thread: '1234567890abcdef1234567890abcdef' },
    },
    () => undefined,
  );
  assert.equal(seenHeaders[0]?.get('X-Ventrilo-Inline-Invitation'), '1');
  const sentBody = seenBodies[0];
  assert.equal(
    typeof sentBody === 'object' && sentBody !== null && 'observe' in sentBody,
    false,
  );
});

void test('open_link allows omitting tab with url while requiring tab with link_ref', async () => {
  const listed = await rpc('tools/list', {}, () =>
    Promise.resolve(operations()),
  );
  const tools = z
    .object({
      result: z.object({
        tools: z.array(
          z.object({
            name: z.string(),
            inputSchema: z.object({
              properties: z.record(z.string(), z.unknown()).optional(),
              required: z.array(z.string()).optional(),
            }),
          }),
        ),
      }),
    })
    .parse(listed).result.tools;
  const openLinkTool = tools.find((tool) => tool.name === 'open_link');
  assert.ok(openLinkTool);
  assert.equal(
    Object.hasOwn(openLinkTool.inputSchema.properties ?? {}, 'tab'),
    true,
  );
  assert.equal(
    openLinkTool.inputSchema.required?.includes('tab') ?? false,
    false,
  );
  assert.equal(
    openLinkTool.inputSchema.required?.includes('browser') ?? false,
    true,
  );
  assert.equal(
    openLinkTool.inputSchema.required?.includes('activity_id') ?? false,
    true,
  );

  const openCalls: unknown[] = [];
  const factory = (): Promise<BrowserOperations> =>
    Promise.resolve(
      operations({
        openLink: (input) => {
          openCalls.push(input);
          return Promise.resolve(14);
        },
      }),
    );

  const urlWithoutTab = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'open_link',
        arguments: {
          activity_id: activity,
          browser,
          url: 'https://example.test/article',
        },
      },
      factory,
    ),
  );
  assert.equal(urlWithoutTab.isError, undefined);
  assert.equal(urlWithoutTab.content.length, 1);
  assert.deepEqual(JSON.parse(urlWithoutTab.content[0]?.text ?? ''), {
    activity_id: activity,
    status: 'working',
    browser,
    tab: 14,
  });
  assert.deepEqual(openCalls, [
    { browser, url: 'https://example.test/article' },
  ]);

  const linkRef = '33333333-3333-4333-8333-333333333333';
  const linkRefWithoutTab = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'open_link',
        arguments: { activity_id: activity, browser, link_ref: linkRef },
      },
      factory,
    ),
  );
  assert.equal(linkRefWithoutTab.isError, true);
  assert.match(
    linkRefWithoutTab.content[0]?.text ?? '',
    /Input validation error.*opener tab ID/u,
  );
  assert.equal(openCalls.length, 1);

  const linkRefWithTab = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'open_link',
        arguments: {
          activity_id: activity,
          browser,
          tab: 3,
          link_ref: linkRef,
        },
      },
      factory,
    ),
  );
  assert.equal(linkRefWithTab.isError, undefined);
  assert.deepEqual(openCalls[1], { browser, tab: 3, link_ref: linkRef });
});

void test('navigate_tab wraps receipts under navigation without colliding with activity status', async () => {
  const cases = [
    { tab: 3, status: 'observed', url: 'https://example.test/landing' },
    { tab: 3, status: 'redirected', url: 'https://example.test/redirected' },
    {
      tab: 3,
      status: 'requested',
      loading_state: 'loading',
      reason:
        'Chrome accepted the navigation, and the tab is still loading after the 4.5s observation window.',
    },
  ] as const;

  for (const receipt of cases) {
    const result = toolResult(
      await rpc('tools/call', browserWork, () =>
        Promise.resolve(
          operations({
            navigateTab: () => Promise.resolve(receipt),
          }),
        ),
      ),
    );
    assert.equal(result.isError, undefined);
    assert.equal(result.content.length, 1);
    assert.deepEqual(JSON.parse(result.content[0]?.text ?? ''), {
      activity_id: activity,
      status: 'working',
      browser,
      navigation: receipt,
    });
  }
});

void test('text-only and image tools emit single-JSON or [image, JSON] with lean steady state and full metadata on transitions', async () => {
  const view = '44444444-4444-4444-8444-444444444444';
  const pageImage = pageViewSchema.parse({
    mode: 'image',
    view,
    url: 'https://example.test/',
    title: 'Example',
    settling: 'settled',
    png: 'iVBORw0KGgo=',
  });
  const sha256 = Buffer.from(
    await crypto.subtle.digest('SHA-256', Buffer.from('hello')),
  ).toString('hex');

  const steadyFactory = (): Promise<BrowserOperations> =>
    Promise.resolve(
      operations({
        openLink: () => Promise.resolve(9),
        closeTabs: () =>
          Promise.resolve({ results: [{ tab: 9, status: 'closed' }] }),
        seePage: (input) =>
          Promise.resolve(
            input.mode === 'text'
              ? {
                  mode: 'text',
                  url: 'https://example.test/',
                  title: 'Example',
                  scope: 'loaded_top_document',
                  limited_by: 'none',
                  omitted_subtrees: {
                    hidden: 0,
                    chrome: 0,
                    embedded_documents: 0,
                    graphics: 0,
                  },
                  text: 'Page body',
                }
              : pageImage,
          ),
        click: () => Promise.resolve(pageImage),
        prepareFileUpload: () =>
          Promise.resolve({
            file_ref: view,
            upload_url: 'https://mcp.ventrilo.ai/file-uploads/bridge/token',
            expires_at: Date.UTC(2026, 0, 1),
          }),
        uploadFile: () => Promise.resolve(pageImage),
      }),
    );

  // Steady-state text-only calls emit 1 JSON block with ONLY { activity_id, status } + payload.
  const textCalls = [
    {
      name: 'open_link',
      arguments: {
        activity_id: activity,
        browser,
        url: 'https://example.test/',
      },
    },
    browserWork,
    {
      name: 'see_page',
      arguments: { activity_id: activity, browser, tab: 3, mode: 'text' },
    },
    {
      name: 'close_tabs',
      arguments: { activity_id: activity, browser, tabs: [9] },
    },
    {
      name: 'prepare_file_upload',
      arguments: {
        activity_id: activity,
        file_name: 'hello.txt',
        size_bytes: 5,
        sha256,
      },
    },
    fileWork,
  ] as const;

  for (const call of textCalls) {
    const result = toolResult(await rpc('tools/call', call, steadyFactory));
    assert.notEqual(result.isError, true, call.name);
    assert.equal(result.content.length, 1, call.name);
    const parsed = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(result.content[0]?.text ?? ''));
    assert.equal(parsed['activity_id'], activity, call.name);
    assert.equal(parsed['status'], 'working', call.name);
    for (const omitted of [
      'task',
      'reminder',
      'control',
      'note',
      'monitor_url',
    ])
      assert.equal(omitted in parsed, false, `${call.name} omits ${omitted}`);
    if (call.name === 'see_page')
      assert.equal(Object.keys(parsed).at(-1), 'text');
  }

  // Steady-state image calls emit [image, single-JSON] without full metadata.
  const imageCalls = [
    {
      name: 'see_page',
      arguments: { activity_id: activity, browser, tab: 3, mode: 'image' },
    },
    {
      name: 'click',
      arguments: { activity_id: activity, browser, view, x: 10, y: 20 },
    },
    {
      name: 'attach_file_to_page',
      arguments: {
        activity_id: activity,
        browser,
        view,
        x: 10,
        y: 20,
        file: { file_name: 'hello.txt', content_base64: 'aGVsbG8=' },
      },
    },
  ] as const;

  const imageResultSchema = z.object({
    result: z.object({
      isError: z.boolean().optional(),
      content: z.tuple([
        z.object({ type: z.literal('image'), data: z.string() }),
        z.object({ type: z.literal('text'), text: z.string() }),
      ]),
    }),
  });
  for (const call of imageCalls) {
    const raw = await rpc('tools/call', call, steadyFactory);
    const parsedResult = imageResultSchema.parse(raw).result;
    assert.equal(parsedResult.isError, undefined, call.name);
    const json = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(parsedResult.content[1].text));
    assert.equal(json['activity_id'], activity, call.name);
    assert.equal(json['status'], 'working', call.name);
    for (const omitted of [
      'task',
      'reminder',
      'control',
      'note',
      'monitor_url',
    ])
      assert.equal(omitted in json, false, `${call.name} omits ${omitted}`);
  }

  // begin_file tracking rejection returns single-JSON trackingError in lean mode (no double-wrapping).
  const beginFileFailure = toolResult(
    await rpc('tools/call', fileWork, unexpected, 'account-a', (input) =>
      input.kind === 'begin_file'
        ? Promise.reject(new Error('Store busy'))
        : trackedControl(input, workingControl),
    ),
  );
  assert.equal(beginFileFailure.isError, true);
  assert.equal(beginFileFailure.content.length, 1);
  const beginErrorJson = z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(beginFileFailure.content[0]?.text ?? ''));
  assert.partialDeepStrictEqual(beginErrorJson, {
    activity_id: activity,
    status: 'working',
    code: 'tracking-unavailable',
    input: 'not_sent',
  });
  assert.equal('task' in beginErrorJson, false);
  assert.equal('control' in beginErrorJson, false);

  // Reactivating from stopped/done to working at the SAME revision triggers full metadata via controlChanged.
  let reactivated = false;
  const reactivatedResult = toolResult(
    await rpc(
      'tools/call',
      browserWork,
      () =>
        Promise.resolve(
          operations({
            navigateTab: ({ tab }) => {
              reactivated = true;
              return Promise.resolve({ tab, status: 'requested' });
            },
            claimMonitorInvitation: () =>
              Promise.resolve({ offered: false, control: workingControl }),
          }),
        ),
      'account-a',
      async (input) => ({
        ...(await trackedControl(
          input,
          reactivated ? workingControl : stoppedControl,
        )),
        report: reactivated ? { state: 'working' } : { state: 'done' },
      }),
    ),
  );
  assert.equal(reactivatedResult.isError, undefined);
  assert.equal(reactivatedResult.content.length, 1);
  const reactivatedJson = z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(reactivatedResult.content[0]?.text ?? ''));
  assert.partialDeepStrictEqual(reactivatedJson, {
    activity_id: activity,
    task: flightTask,
    status: 'working',
    control: workingControl,
    reminder: activityReminder,
    browser,
    navigation: { tab: 3, status: 'requested' },
  });

  // open_monitor(activity_id) emits single JSON in full mode.
  const openedMonitor = toolResult(
    await rpc(
      'tools/call',
      { name: 'open_monitor', arguments: { activity_id: activity } },
      unexpected,
      'account-a',
      (input) => trackedControl(input, workingControl),
    ),
  );
  assert.equal(openedMonitor.isError, undefined);
  assert.equal(openedMonitor.content.length, 1);
  assert.partialDeepStrictEqual(
    JSON.parse(openedMonitor.content[0]?.text ?? ''),
    {
      activity_id: activity,
      task: flightTask,
      status: 'working',
      control: workingControl,
      reminder: activityReminder,
    },
  );
});

void test('update_activity accepts an optional trimmed note on done and echoes it in the receipt', async () => {
  const note = 'Booked the nonstop flight and saved confirmation details.';
  const tracked: TrackingRequest[] = [];
  let savedReport: ActivityReport = { state: 'working' };
  const result = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'update_activity',
        arguments: {
          activity_id: activity,
          status: 'done',
          note: `  ${note}  `,
        },
      },
      unexpected,
      'account-a',
      async (input) => {
        tracked.push(input);
        if (input.kind === 'update' && input.report?.state === 'done')
          savedReport = input.report;
        return {
          ...(await trackedControl(
            input,
            savedReport.state === 'done' ? stoppedControl : workingControl,
          )),
          report: savedReport,
        };
      },
    ),
  );
  assert.equal(result.isError, undefined);
  assert.equal(result.content.length, 1);
  assert.deepEqual(tracked[1], {
    kind: 'update',
    session_id: activity,
    activity: await activityKey('account-a', activity),
    report: { state: 'done', note },
  });
  assert.partialDeepStrictEqual(JSON.parse(result.content[0]?.text ?? ''), {
    activity_id: activity,
    task: flightTask,
    status: 'done',
    note,
    control: stoppedControl,
    reminder: 'Share the final result if you just finished. End this turn.',
  });
});

void test('withActivity rejects single-JSON payloads and [image, JSON] metadata that collide with envelope keys', () => {
  const binding = {
    state: 'linked',
    native: null,
    thread: 'a'.repeat(32),
    session_id: activity,
    task: flightTask,
    report: { state: 'working' },
  } as const;
  for (const mode of ['lean', 'full'] as const) {
    for (const key of ['status', 'activity_id'] as const) {
      assert.throws(
        () =>
          withActivity(
            {
              content: [
                { type: 'text', text: JSON.stringify({ [key]: 'collision' }) },
              ],
            },
            binding,
            activity,
            { mode },
          ),
        new RegExp(`collided with activity envelope key: ${key}`),
      );
      assert.throws(
        () =>
          withActivity(
            {
              content: [
                { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
                { type: 'text', text: JSON.stringify({ [key]: 'collision' }) },
              ],
            },
            binding,
            activity,
            { mode },
          ),
        new RegExp(`collided with activity envelope key: ${key}`),
      );
    }
  }
});

void test('inspect_video and sample_video require activity admission and return structured MCP payloads', async () => {
  const view = '11111111-1111-4111-8111-111111111111';
  let calls = 0;
  for (const name of ['inspect_video', 'sample_video'] as const) {
    const missing = toolResult(
      await rpc(
        'tools/call',
        { name, arguments: { browser, view, x: 50, y: 60 } },
        () => {
          calls += 1;
          return Promise.resolve(operations());
        },
      ),
    );
    assert.equal(missing.isError, true);
  }
  assert.equal(calls, 0);
  const seenInspect: unknown[] = [];
  const seenSample: unknown[] = [];
  const inspected = {
    covered: true,
    current_time: 0,
    duration: 120,
    live: false,
    paused: true,
    ended: false,
    muted: false,
    ready_state: 4,
    network_state: 1,
    loading: false,
    video_width: 1280,
    video_height: 720,
    cross_origin: null,
    source_kind: 'same-origin' as const,
    buffered: [{ start: 0, end: 30 }],
    seekable: [{ start: 0, end: 120 }],
    tracks: [
      {
        index: 0,
        kind: 'subtitles',
        label: 'English',
        language: 'en',
        mode: 'disabled' as const,
        cue_count: 1,
        has_track_element: true,
      },
    ],
    selected_track: 0,
    thumbnail_cues: 12,
    total_cues: 1,
    truncated: false,
    cues: [{ start: 1, end: 4, text: 'Hello' }],
    chapters: [{ start: 0, end: 60, text: 'Intro' }],
  };
  const sampled = {
    png: 'iVBORw0KGgo=',
    width: 640,
    height: 220,
    cols: 2,
    rows: 1,
    tile_width: 311,
    tile_height: 175,
    duration: 120,
    original_time: 0,
    restored_time: 0,
    video_width: 1280,
    video_height: 720,
    capture_method: 'vtt-thumbnails' as const,
    input: 'not_sent' as const,
    frames: [
      { index: 0, requested_time: 30, actual_time: 30, status: 'ok' as const },
      { index: 1, requested_time: 90, actual_time: 90, status: 'ok' as const },
    ],
  };

  const inspectReply = toolResult(
    await rpc(
      'tools/call',
      {
        name: 'inspect_video',
        arguments: { browser, activity_id: activity, view, x: 50, y: 60 },
      },
      () =>
        Promise.resolve(
          operations({
            inspectVideo: (input) => {
              seenInspect.push(input);
              return Promise.resolve(inspected);
            },
          }),
        ),
    ),
  );
  assert.notEqual(inspectReply.isError, true);
  assert.deepEqual(seenInspect, [{ browser, view, x: 50, y: 60 }]);
  assert.deepEqual(JSON.parse(inspectReply.content[0]?.text ?? ''), {
    activity_id: activity,
    status: 'working',
    browser,
    video: inspected,
  });

  const sampleRaw = await rpc(
    'tools/call',
    {
      name: 'sample_video',
      arguments: {
        browser,
        activity_id: activity,
        view,
        x: 50,
        y: 60,
        count: 2,
        source: 'thumbnails',
      },
    },
    () =>
      Promise.resolve(
        operations({
          sampleVideo: (input) => {
            seenSample.push(input);
            return Promise.resolve(sampled);
          },
        }),
      ),
  );
  assert.deepEqual(seenSample, [
    { browser, view, x: 50, y: 60, count: 2, source: 'thumbnails' },
  ]);
  const sampleContent = z
    .object({
      result: z.object({
        isError: z.boolean().optional(),
        content: z.array(
          z.union([
            z.object({
              type: z.literal('image'),
              mimeType: z.literal('image/png'),
              data: z.string(),
              annotations: z.object({ audience: z.array(z.string()) }),
            }),
            z.object({ type: z.literal('text'), text: z.string() }),
          ]),
        ),
      }),
    })
    .parse(sampleRaw).result;
  assert.notEqual(sampleContent.isError, true);
  assert.equal(sampleContent.content.length, 2);
  assert.deepEqual(sampleContent.content[0], {
    type: 'image',
    mimeType: 'image/png',
    data: sampled.png,
    annotations: { audience: ['assistant'] },
  });
  const textBlock = sampleContent.content[1];
  assert.ok(textBlock?.type === 'text');
  const expectedMeta = Object.fromEntries(
    Object.entries(sampled).filter(([key]) => key !== 'png'),
  );
  assert.deepEqual(JSON.parse(textBlock.text), {
    activity_id: activity,
    status: 'working',
    browser,
    sample: expectedMeta,
  });
});
