import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  InMemoryTransport,
  isJSONRPCResponse,
  McpServer,
  type JSONRPCRequest,
  type JSONRPCResponse,
} from '@modelcontextprotocol/server';
import { RESOURCE_URI_META_KEY } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { registerMonitorTool, type MonitorApp } from '../../src/mcp/monitor.ts';
import { MonitorStaleViewerError } from '../../src/monitor/index.ts';

async function request(
  client: InMemoryTransport,
  message: JSONRPCRequest,
): Promise<JSONRPCResponse> {
  const response = Promise.withResolvers<JSONRPCResponse>();
  client.onmessage = (received) => {
    if (isJSONRPCResponse(received) && received.id === message.id)
      response.resolve(received);
  };
  await client.send(message);
  return response.promise;
}

async function connectMonitor(
  context: TestContext,
  monitor: MonitorApp,
): Promise<InMemoryTransport> {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const server = new McpServer({
    name: 'monitor-test',
    version: '1.0.0',
  });
  registerMonitorTool(
    server,
    'https://monitor.test/',
    () =>
      Promise.resolve({
        state: 'linked',
        native: null,
        thread: 'a'.repeat(32),
        session_id: '00000000-0000-4000-8000-000000000001',
      }),
    monitor,
  );
  context.after(async () => {
    await client.close();
    await server.close();
  });
  await client.start();
  await server.connect(transport);
  const initialized = await request(client, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    },
  });
  assert.ok('result' in initialized);
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return client;
}

void test('monitor image reads receive the SDK cancellation signal', async (context) => {
  const entered = Promise.withResolvers<AbortSignal>();
  const stopped = Promise.withResolvers<undefined>();
  const client = await connectMonitor(context, {
    html: '<!doctype html>',
    read: (_input, signal) => {
      entered.resolve(signal);
      return new Promise<void>((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            stopped.resolve(undefined);
            resolve();
          },
          { once: true },
        );
      });
    },
    update: () => Promise.resolve({}),
  });
  await client.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'monitor_read',
      arguments: {
        request: { kind: 'image', id: '00000000-0000-4000-8000-000000000001' },
      },
    },
  });
  const signal = await entered.promise;
  assert.equal(signal.aborted, false);
  await client.send({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 2, reason: 'Selected another frame' },
  });
  await stopped.promise;
  assert.equal(signal.aborted, true);
});

void test(
  'both monitor entrypoints advertise the only registered v28 template',
  { timeout: 1_000 },
  async (context) => {
    const html = '<!doctype html>';
    const client = await connectMonitor(context, {
      html,
      read: () => Promise.resolve({}),
      update: () => Promise.resolve({}),
    });
    const uri = 'ui://ventrilo/monitor-v28.html';
    const listedTools = await request(client, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    });
    assert.ok('result' in listedTools);
    const entrypoint = z.object({ name: z.string(), _meta: z.unknown() });
    const tools = entrypoint.array().parse(listedTools.result['tools']);
    for (const name of ['open_monitor', 'monitor_panel']) {
      const tool = tools.find((candidate) => candidate.name === name);
      assert.ok(tool);
      assert.partialDeepStrictEqual(tool._meta, {
        [RESOURCE_URI_META_KEY]: uri,
        ui: { resourceUri: uri },
      });
    }
    const listedResources = await request(client, {
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/list',
    });
    assert.ok('result' in listedResources);
    const resources = z.object({ uri: z.string() }).array();
    assert.deepEqual(resources.parse(listedResources.result['resources']), [
      { uri },
    ]);
    const resource = await request(client, {
      jsonrpc: '2.0',
      id: 4,
      method: 'resources/read',
      params: { uri },
    });
    assert.ok('result' in resource);
    assert.partialDeepStrictEqual(resource.result, {
      contents: [{ uri, text: html }],
    });
  },
);

void test('monitor_read and monitor_update reject security-boundary account mutations and unguarded mutations', async (context) => {
  const generation = '00000000-0000-4000-8000-000000000001';
  let readCalls = 0;
  let updateCalls = 0;
  const client = await connectMonitor(context, {
    html: '<!doctype html>',
    read: () => {
      readCalls += 1;
      return Promise.resolve({});
    },
    update: () => {
      updateCalls += 1;
      return Promise.resolve({});
    },
  });
  const rejected = [
    { name: 'monitor_read', request: { kind: 'page-exclusions' } },
    {
      name: 'monitor_update',
      request: {
        kind: 'page-exclusions',
        viewer_generation: generation,
        revision: 0,
        exclusions: { domains: ['private.example'], pages: [] },
      },
    },
    { name: 'monitor_update', request: { kind: 'delete-data' } },
    {
      name: 'monitor_update',
      request: { kind: 'connected-app-revoke', id: 'grant-1' },
    },
    {
      name: 'monitor_update',
      request: {
        kind: 'browser-remove',
        browser: generation,
        revision: generation,
      },
    },
    {
      name: 'monitor_update',
      request: { kind: 'pin', chat: 'a'.repeat(32), pinned: true },
    },
  ];
  for (const [index, entry] of rejected.entries()) {
    const response = await request(client, {
      jsonrpc: '2.0',
      id: index + 2,
      method: 'tools/call',
      params: { name: entry.name, arguments: { request: entry.request } },
    });
    assert.ok(
      'error' in response ||
        ('result' in response && response.result['isError'] === true),
      JSON.stringify(entry),
    );
  }
  assert.equal(readCalls, 0);
  assert.equal(updateCalls, 0);
});

void test('the embedded Monitor app can read and save usage analytics and surfaces stale viewer errors structurally', async (context) => {
  const generation = '00000000-0000-4000-8000-000000000001';
  const update = {
    kind: 'usage-analytics',
    viewer_generation: generation,
    enabled: false,
  };
  const stored = {
    enabled: true,
    generation,
    privacySignal: false,
  };
  const saved = {
    enabled: false,
    generation,
    privacySignal: false,
  };
  let failStale = false;
  const client = await connectMonitor(context, {
    html: '<!doctype html>',
    read: (input) => {
      if (failStale) return Promise.reject(new MonitorStaleViewerError());
      assert.deepEqual(input, { kind: 'usage-analytics' });
      return Promise.resolve(stored);
    },
    update: (input) => {
      assert.deepEqual(input, update);
      return Promise.resolve(saved);
    },
  });
  for (const { id, name, input, result } of [
    {
      id: 2,
      name: 'monitor_read',
      input: { kind: 'usage-analytics', future_opt_in: '1' },
      result: stored,
    },
    {
      id: 3,
      name: 'monitor_update',
      input: { ...update, future_opt_in: '1' },
      result: saved,
    },
  ]) {
    const response = await request(client, {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name,
        arguments: { request: input, future_wrapper_key: true },
      },
    });
    assert.ok('result' in response);
    assert.deepEqual(response.result._meta, { monitor: result });
  }
  failStale = true;
  const stale = await request(client, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'monitor_read',
      arguments: {
        request: { kind: 'state', viewer_generation: generation },
      },
    },
  });
  assert.ok('result' in stale);
  assert.equal(stale.result['isError'], true);
  assert.deepEqual(stale.result._meta, { monitor: { stale: true } });
});

void test('the shared monitor resource and tool results omit per-account deletion metadata', async (context) => {
  const html =
    '<!doctype html><meta name="ventrilo-account-deletion" content="https://chat.ventrilo.ai/delete-account" /><title>Account-neutral monitor</title>';
  const uri = 'ui://ventrilo/monitor-v28.html';
  const generation = '00000000-0000-4000-8000-000000000001';
  const client = await connectMonitor(context, {
    html,
    read: () => Promise.resolve({}),
    update: () => Promise.resolve({}),
  });
  const resource = await request(client, {
    jsonrpc: '2.0',
    id: 2,
    method: 'resources/read',
    params: { uri },
  });
  assert.ok('result' in resource);
  assert.partialDeepStrictEqual(resource.result, {
    contents: [{ uri, text: html }],
  });
  const operations = [
    { name: 'open_monitor', arguments: {} },
    {
      name: 'monitor_panel',
      arguments: { activity_id: generation },
    },
    { name: 'monitor_read', arguments: { request: { kind: 'state' } } },
    {
      name: 'monitor_update',
      arguments: {
        request: {
          kind: 'pin',
          chat: 'a'.repeat(32),
          pinned: true,
          viewer_generation: generation,
        },
      },
    },
  ];
  for (const [index, params] of operations.entries()) {
    const result = await request(client, {
      jsonrpc: '2.0',
      id: index + 3,
      method: 'tools/call',
      params,
    });
    assert.ok('result' in result);
    assert.equal(result.result._meta?.['monitorAccountDeletion'], undefined);
  }
});
