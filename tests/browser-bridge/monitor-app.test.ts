import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DurableObjectNamespace } from '@cloudflare/workers-types/index.ts';
import { z } from 'zod';
import { requestMonitorApp } from '../../src/browser-bridge/monitor-app.ts';
import {
  monitorReadSchema,
  monitorUpdateSchema,
  MonitorStaleViewerError,
} from '../../src/monitor/index.ts';

void test('embedded monitor uses one contract with the authenticated account, viewer_generation fencing, and exact mutation body', async () => {
  const chat = 'a'.repeat(32);
  const generation = '00000000-0000-4000-8000-000000000003';
  const browser = {
    browser: '00000000-0000-4000-8000-000000000002',
    revision: generation,
  };
  // Security-boundary account operations are rejected by the embedded schemas.
  assert.equal(
    monitorReadSchema.safeParse({ kind: 'page-exclusions' }).success,
    false,
  );
  for (const forbidden of [
    { kind: 'browser-remove', ...browser, viewer_generation: generation },
    { kind: 'connected-app-revoke', id: 'grant-1' },
    {
      kind: 'page-exclusions',
      revision: 3,
      exclusions: { domains: ['private.example'], pages: [] },
      viewer_generation: generation,
    },
    { kind: 'delete-data', viewer_generation: generation },
  ])
    assert.equal(monitorUpdateSchema.safeParse(forbidden).success, false);
  // Everyday embedded mutations require viewer_generation.
  for (const unguarded of [
    { kind: 'pin', chat, pinned: true },
    { kind: 'visibility', chat, hidden: true },
    { kind: 'chat-link', chat, chat_url: null },
    { kind: 'chat-link-interaction', action: 'open_chat_clicked' },
    { kind: 'browser-name', ...browser, nickname: 'Work' },
    { kind: 'delete', chat, createdRevision: 5 },
  ])
    assert.equal(monitorUpdateSchema.safeParse(unguarded).success, false);

  const stopped = new Error('Captured the service-binding request.');
  const calls: {
    account: string;
    url: URL;
    method: string;
    body: string | undefined;
  }[] = [];
  function unavailable(): never {
    throw new Error(
      'The app must route through its authenticated account name.',
    );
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
        fetch(input: unknown, options: unknown): Promise<never> {
          const url = new URL(z.string().parse(input));
          const init = z
            .object({
              method: z.string(),
              headers: z.record(z.string(), z.string()),
              body: z.string().optional(),
              signal: z.instanceof(AbortSignal),
            })
            .parse(options);
          assert.equal(init.headers['X-Ventrilo-Owner'], account);
          assert.equal(init.headers['Content-Type'], 'application/json');
          assert.equal(init.signal.aborted, false);
          calls.push({ account, url, method: init.method, body: init.body });
          // Stop after capturing the service-binding request.
          return Promise.reject(stopped);
        },
      };
    },
  };
  await assert.rejects(
    requestMonitorApp(namespace, 'account-a', {
      read: { kind: 'state', before: 'next-page' },
    }),
    stopped,
  );
  await assert.rejects(
    requestMonitorApp(namespace, 'account-a', {
      read: {
        kind: 'state',
        before: 'next-page',
        browser_metadata: '2',
        activity_control: '2',
        viewer_generation: generation,
      },
    }),
    stopped,
  );
  await assert.rejects(
    requestMonitorApp(namespace, 'account-b', {
      read: {
        kind: 'chat',
        chat,
        activity_control: '2',
        viewer_generation: generation,
      },
    }),
    stopped,
  );
  await assert.rejects(
    requestMonitorApp(namespace, 'account-b', {
      update: {
        kind: 'browser-name',
        ...browser,
        nickname: null,
        browser_metadata: '1',
        viewer_generation: generation,
      },
    }),
    stopped,
  );
  for (const version of ['3', '4'] as const)
    await assert.rejects(
      requestMonitorApp(namespace, 'account-b', {
        update: {
          kind: 'activity-control',
          chat,
          createdRevision: 5,
          action: 'stop',
          viewer_generation: generation,
          browser_metadata: '2',
          activity_control: version,
        },
      }),
      stopped,
    );
  await assert.rejects(
    requestMonitorApp(namespace, 'account-b', {
      update: {
        kind: 'delete',
        chat,
        createdRevision: 5,
        viewer_generation: generation,
      },
    }),
    stopped,
  );
  await assert.rejects(
    requestMonitorApp(namespace, 'account-b', {
      update: {
        kind: 'delete',
        chat,
        createdRevision: 5,
        browser_metadata: '1',
        activity_control: '2',
        viewer_generation: generation,
      },
    }),
    stopped,
  );
  await assert.rejects(
    requestMonitorApp(namespace, 'account-b', {
      read: { kind: 'usage-analytics', viewer_generation: generation },
    }),
    stopped,
  );
  await assert.rejects(
    requestMonitorApp(namespace, 'account-b', {
      update: {
        kind: 'usage-analytics',
        enabled: false,
        viewer_generation: generation,
      },
    }),
    stopped,
  );
  await assert.rejects(
    requestMonitorApp(namespace, 'account-b', {
      update: {
        kind: 'activity-interaction',
        action: 'history_reviewed',
        viewer_generation: generation,
      },
    }),
    stopped,
  );
  await assert.rejects(
    requestMonitorApp(namespace, 'account-b', {
      update: {
        kind: 'pin',
        chat,
        pinned: true,
        viewer_generation: generation,
      },
    }),
    stopped,
  );
  assert.deepEqual(calls, [
    {
      account: 'account-a',
      url: new URL('https://browser/monitor/state?before=next-page'),
      method: 'GET',
      body: undefined,
    },
    {
      account: 'account-a',
      url: new URL(
        `https://browser/monitor/state?browser_metadata=2&activity_control=2&viewer_generation=${generation}&before=next-page`,
      ),
      method: 'GET',
      body: undefined,
    },
    {
      account: 'account-b',
      url: new URL(
        `https://browser/monitor/chat?activity_control=2&viewer_generation=${generation}&chat=${chat}`,
      ),
      method: 'GET',
      body: undefined,
    },
    {
      account: 'account-b',
      url: new URL(
        `https://browser/monitor/browser-name?browser_metadata=1&viewer_generation=${generation}`,
      ),
      method: 'POST',
      body: JSON.stringify({ ...browser, nickname: null }),
    },
    ...['3', '4'].map((version) => ({
      account: 'account-b',
      url: new URL(
        `https://browser/monitor/activity-control?browser_metadata=2&activity_control=${version}&viewer_generation=${generation}`,
      ),
      method: 'POST',
      body: JSON.stringify({ chat, createdRevision: 5, action: 'stop' }),
    })),
    {
      account: 'account-b',
      url: new URL(
        `https://browser/monitor/delete?viewer_generation=${generation}`,
      ),
      method: 'POST',
      body: JSON.stringify({ chat, createdRevision: 5 }),
    },
    {
      account: 'account-b',
      url: new URL(
        `https://browser/monitor/delete?browser_metadata=1&activity_control=2&viewer_generation=${generation}`,
      ),
      method: 'POST',
      body: JSON.stringify({ chat, createdRevision: 5 }),
    },
    {
      account: 'account-b',
      url: new URL(
        `https://browser/monitor/usage-analytics?viewer_generation=${generation}`,
      ),
      method: 'GET',
      body: undefined,
    },
    {
      account: 'account-b',
      url: new URL(
        `https://browser/monitor/usage-analytics?viewer_generation=${generation}`,
      ),
      method: 'POST',
      body: JSON.stringify({ enabled: false }),
    },
    {
      account: 'account-b',
      url: new URL(
        `https://browser/monitor/activity-interaction?viewer_generation=${generation}`,
      ),
      method: 'POST',
      body: JSON.stringify({ action: 'history_reviewed' }),
    },
    {
      account: 'account-b',
      url: new URL(
        `https://browser/monitor/pin?viewer_generation=${generation}`,
      ),
      method: 'POST',
      body: JSON.stringify({ chat, pinned: true }),
    },
  ]);
});

void test('embedded screenshot reads preserve recognized image outcomes and stale responses throw MonitorStaleViewerError', async (context) => {
  function unavailable(): never {
    throw new Error('Unexpected namespace operation.');
  }
  const stub: ReturnType<DurableObjectNamespace['getByName']> = {
    id: { toString: () => 'account-a', equals: () => false },
    connect: unavailable,
    fetch: unavailable,
  };
  const namespace: DurableObjectNamespace = {
    newUniqueId: unavailable,
    idFromName: unavailable,
    idFromString: unavailable,
    get: unavailable,
    jurisdiction: unavailable,
    getByName: () => stub,
  };
  let response: Response;
  // The app reads only the standard Fetch fields and methods on the response.
  context.mock.method(stub, 'fetch', () => Promise.resolve(response));
  const generation = crypto.randomUUID();
  const image = {
    read: {
      kind: 'image',
      id: crypto.randomUUID(),
      viewer_generation: generation,
    },
  } as const;
  for (const [status, imageError] of [
    [404, 'missing'],
    [404, 'receipt-unavailable'],
    [503, 'offline'],
    [503, 'owner-unknown'],
    [409, 'sign-in-required'],
    [403, 'removed'],
    [403, 'uninstall-reported'],
  ] as const) {
    response = Response.json({ imageError }, { status });
    assert.deepEqual(await requestMonitorApp(namespace, 'account-a', image), {
      imageError,
    });
  }

  response = Response.json({ stale: true }, { status: 410 });
  await assert.rejects(
    requestMonitorApp(namespace, 'account-a', image),
    MonitorStaleViewerError,
  );
  response = Response.json({ stale: true, extra: 1 }, { status: 410 });
  await assert.rejects(
    requestMonitorApp(namespace, 'account-a', {
      read: { kind: 'state', viewer_generation: generation },
    }),
    MonitorStaleViewerError,
  );

  response = new Response('Old receipt is unavailable.', { status: 404 });
  await assert.rejects(
    requestMonitorApp(namespace, 'account-a', image),
    /HTTP 404.*Old receipt is unavailable/u,
  );
  response = Response.json({ imageError: 'missing' }, { status: 503 });
  await assert.rejects(
    requestMonitorApp(namespace, 'account-a', image),
    /HTTP 503/u,
  );
  response = Response.json({ imageError: 'missing' }, { status: 404 });
  await assert.rejects(
    requestMonitorApp(namespace, 'account-a', { read: { kind: 'state' } }),
    /HTTP 404/u,
  );

  response = new Response(new Uint8Array([1, 2, 3]), {
    headers: { 'Content-Type': 'image/png' },
  });
  assert.deepEqual(await requestMonitorApp(namespace, 'account-a', image), {
    png: 'AQID',
  });
});
