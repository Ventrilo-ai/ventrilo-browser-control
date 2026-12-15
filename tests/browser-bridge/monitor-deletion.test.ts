import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { DurableObjectNamespace } from '@cloudflare/workers-types/index.ts';
import { z } from 'zod';
import {
  monitorError,
  routeMonitorRequest,
  sanitizePublicErrorMessage,
} from '../../src/browser-bridge/monitor.ts';
import { trackSession } from '../../src/browser-bridge/server.ts';
import {
  clearBrowserFilesPath,
  stopTaskPath,
} from '../../src/browser-bridge/index.ts';
import { PublicMonitorError } from '../../src/monitor/index.ts';

function unavailable(): never {
  throw new Error('Denied deletion must not reach any account bridge.');
}
const namespace: DurableObjectNamespace = {
  newUniqueId: unavailable,
  idFromName: unavailable,
  idFromString: unavailable,
  get: unavailable,
  getByName: unavailable,
  jurisdiction: unavailable,
};
const expiresAt = Date.now() + 60_000;
const session = { account: 'account-a', id: 'a'.repeat(64), expiresAt };
const unboundSession = { account: session.account, id: session.id };
const origin = 'https://mcp.ventrilo.ai';
const extensionOrigin = `chrome-extension://${'a'.repeat(32)}`;
const otherExtensionOrigin = `chrome-extension://${'b'.repeat(32)}`;
const generation = '5acd0eb4-f393-45c4-891c-afc8da10c126';

void it('binds the Monitor viewer upgrade to the authenticated session and deadline', async () => {
  const url = `${origin}/monitor/live`;
  const request = new Request(url, {
    headers: {
      Origin: origin,
      Upgrade: 'websocket',
      'X-Ventrilo-Session': 'b'.repeat(64),
      'X-Ventrilo-Session-Expires': String(expiresAt + 60_000),
    },
  });
  assert.equal(
    (
      await routeMonitorRequest(
        request,
        unboundSession,
        namespace,
        extensionOrigin,
        origin,
      )
    ).status,
    401,
  );
  const forwarded = new Error('Captured the viewer upgrade.');
  await assert.rejects(
    routeMonitorRequest(
      request,
      session,
      {
        newUniqueId: unavailable,
        idFromName: unavailable,
        idFromString: unavailable,
        get: unavailable,
        jurisdiction: unavailable,
        getByName(account) {
          assert.equal(account, session.account);
          return {
            id: { toString: () => account, equals: () => false },
            connect: unavailable,
            fetch(input: unknown, init: unknown): Promise<never> {
              assert.equal(input, url);
              assert.deepEqual(init, {
                headers: {
                  'X-Ventrilo-Owner': session.account,
                  'X-Ventrilo-Session': session.id,
                  'X-Ventrilo-Session-Expires': String(expiresAt),
                  Upgrade: 'websocket',
                },
                signal: request.signal,
              });
              return Promise.reject(forwarded);
            },
          };
        },
      },
      extensionOrigin,
      origin,
    ),
    forwarded,
  );
});

void it('requires same-origin POST before a browser data deletion can reach an account bridge', async () => {
  for (const headers of [
    {},
    { Origin: 'https://other.example' },
    { Origin: origin, 'Sec-Fetch-Site': 'cross-site' },
  ]) {
    const response = await routeMonitorRequest(
      new Request(`${origin}/monitor/delete-data`, {
        method: 'POST',
        headers,
        body: '{}',
      }),
      session,
      namespace,
      extensionOrigin,
      origin,
    );
    assert.equal(response.status, 403);
  }
  const get = await routeMonitorRequest(
    new Request(`${origin}/monitor/delete-data`, {
      headers: { Origin: origin },
    }),
    session,
    namespace,
    extensionOrigin,
    origin,
  );
  assert.equal(get.status, 405);
  const invalid = await routeMonitorRequest(
    new Request(
      `${origin}/monitor/delete-data?viewer_generation=${generation}`,
      {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'text/plain' },
        body: '{}',
      },
    ),
    session,
    namespace,
    extensionOrigin,
    origin,
  );
  assert.equal(invalid.status, 400);
});

void it('chat link mutations require the owning origin before reaching an account bridge', async () => {
  for (const headers of [
    {},
    { Origin: 'https://other.example' },
    { Origin: origin, 'Sec-Fetch-Site': 'cross-site' },
  ]) {
    const response = await routeMonitorRequest(
      new Request(`${origin}/monitor/chat-link`, {
        method: 'POST',
        headers,
        body: '{}',
      }),
      session,
      namespace,
      extensionOrigin,
      origin,
    );
    assert.equal(response.status, 403);
  }
});

void it('routes the browser-enrollment GET to the authenticated account without a write generation', async () => {
  const browser = '5acd0eb4-f393-45c4-891c-afc8da10c126';
  const url = `${origin}/monitor/browser-enrollment?browser=${browser}`;
  const captured = new Error('Captured the account bridge read.');
  await assert.rejects(
    routeMonitorRequest(
      new Request(url),
      session,
      {
        newUniqueId: unavailable,
        idFromName: unavailable,
        idFromString: unavailable,
        get: unavailable,
        jurisdiction: unavailable,
        getByName(account) {
          assert.equal(account, 'account-a');
          return {
            id: { toString: () => account, equals: () => false },
            connect: unavailable,
            fetch(input: unknown, init: unknown): Promise<never> {
              assert.equal(
                input,
                url.replace('/monitor/', '/browser-session/monitor/'),
              );
              assert.ok(
                typeof init === 'object' && init !== null && 'headers' in init,
              );
              assert.deepEqual(init.headers, {
                'X-Ventrilo-Owner': 'account-a',
                'X-Ventrilo-Session': session.id,
                'X-Ventrilo-Session-Expires': String(expiresAt),
              });
              return Promise.reject(captured);
            },
          };
        },
      },
      extensionOrigin,
      origin,
    ),
    captured,
  );
});

void it('monitor mutations require same-origin POST JSON before reaching an account bridge', async () => {
  for (const path of [
    'activity-control',
    'activity-interaction',
    'pin',
    'delete',
    'delete-data',
    'browser-name',
    'page-exclusions',
    'usage-analytics',
    'browser-remove',
  ]) {
    for (const headers of [
      {},
      { Origin: 'https://other.example' },
      { Origin: origin, 'Sec-Fetch-Site': 'cross-site' },
    ]) {
      const response = await routeMonitorRequest(
        new Request(`${origin}/monitor/${path}`, {
          method: 'POST',
          headers,
          body: '{}',
        }),
        session,
        namespace,
        extensionOrigin,
        origin,
      );
      assert.equal(response.status, 403);
    }
    const unsupported = await routeMonitorRequest(
      new Request(`${origin}/monitor/${path}`, {
        method: ['browser-name', 'page-exclusions', 'usage-analytics'].includes(
          path,
        )
          ? 'PUT'
          : 'GET',
        headers: { Origin: origin },
      }),
      session,
      namespace,
      extensionOrigin,
      origin,
    );
    assert.equal(unsupported.status, 405);
    const unguarded = await routeMonitorRequest(
      new Request(`${origin}/monitor/${path}`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: '{}',
      }),
      session,
      namespace,
      extensionOrigin,
      origin,
    );
    assert.equal(unguarded.status, 400);
    assert.match(await unguarded.text(), /current monitor generation/u);
    const wrongType = await routeMonitorRequest(
      new Request(`${origin}/monitor/${path}?viewer_generation=${generation}`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'text/plain' },
        body: '{}',
      }),
      session,
      namespace,
      extensionOrigin,
      origin,
    );
    assert.equal(wrongType.status, 400);
    if (path === 'usage-analytics') {
      const missingSession = await routeMonitorRequest(
        new Request(
          `${origin}/monitor/${path}?viewer_generation=${generation}`,
          {
            method: 'POST',
            headers: { Origin: origin, 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: true }),
          },
        ),
        unboundSession,
        namespace,
        extensionOrigin,
        origin,
      );
      assert.equal(missingSession.status, 401);
    }
  }
});

void it('only the owning extension origin may ask which files the account forgot', async () => {
  for (const headers of [
    {},
    { Origin: origin },
    { Origin: otherExtensionOrigin },
  ]) {
    const response = await routeMonitorRequest(
      new Request(`${origin}/monitor/forgotten-files`, {
        method: 'POST',
        headers,
        body: '{}',
      }),
      session,
      namespace,
      extensionOrigin,
      origin,
    );
    assert.equal(response.status, 403);
  }
  const get = await routeMonitorRequest(
    new Request(`${origin}/monitor/forgotten-files`, {
      headers: { Origin: extensionOrigin },
    }),
    session,
    namespace,
    extensionOrigin,
    origin,
  );
  assert.equal(get.status, 405);
});

void it('routes browser file clearing only through the owning extension producer', async () => {
  const url = `${origin}${clearBrowserFilesPath}`;
  for (const suppliedOrigin of [origin, otherExtensionOrigin]) {
    const denied = await routeMonitorRequest(
      new Request(url, {
        method: 'POST',
        headers: {
          Origin: suppliedOrigin,
          'Content-Type': 'application/json',
          'X-Ventrilo-Connection': generation,
        },
        body: '{}',
      }),
      session,
      namespace,
      extensionOrigin,
      origin,
    );
    assert.equal(denied.status, 403);
  }
  const get = await routeMonitorRequest(
    new Request(url, { headers: { Origin: extensionOrigin } }),
    session,
    namespace,
    extensionOrigin,
    origin,
  );
  assert.equal(get.status, 405);

  let forwarded: unknown;
  const response = await routeMonitorRequest(
    new Request(url, {
      method: 'POST',
      headers: {
        Origin: extensionOrigin,
        'Content-Type': 'application/json',
        'X-Ventrilo-Connection': generation,
      },
      body: '{}',
    }),
    session,
    {
      newUniqueId: unavailable,
      idFromName: unavailable,
      idFromString: unavailable,
      get: unavailable,
      jurisdiction: unavailable,
      getByName(account) {
        assert.equal(account, 'account-a');
        return {
          id: { toString: () => account, equals: () => false },
          connect: unavailable,
          fetch(input: unknown, init: unknown): Promise<never> {
            forwarded = { input, init };
            return Promise.reject(new Error('Captured the producer request.'));
          },
        };
      },
    },
    extensionOrigin,
    origin,
  );
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: 'Monitor operation failed.',
  });
  assert.deepEqual(forwarded, {
    input: url,
    init: {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Ventrilo-Owner': 'account-a',
        'X-Ventrilo-Connection': generation,
        'X-Ventrilo-Producer': 'browser',
      },
      body: '{}',
    },
  });
});

void it('forwards Do Not Track on hosted Monitor Stop, Delete, and tracking requests', async () => {
  const seenHeaders: Record<string, string>[] = [];
  const captured = new Error('Captured forwarded request.');
  const captureNamespace: DurableObjectNamespace = {
    newUniqueId: unavailable,
    idFromName: unavailable,
    idFromString: unavailable,
    get: unavailable,
    jurisdiction: unavailable,
    getByName(account) {
      assert.equal(account, session.account);
      return {
        id: { toString: () => account, equals: () => false },
        connect: unavailable,
        fetch(_input: unknown, init: unknown): Promise<never> {
          seenHeaders.push(
            z.object({ headers: z.record(z.string(), z.string()) }).parse(init)
              .headers,
          );
          return Promise.reject(captured);
        },
      };
    },
  };
  for (const path of [
    '/monitor/activity-control',
    '/monitor/delete',
    '/monitor/activity-interaction',
  ]) {
    const response = await routeMonitorRequest(
      new Request(`${origin}${path}?viewer_generation=${generation}`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Content-Type': 'application/json',
          DNT: '1',
        },
        body: '{}',
      }),
      session,
      captureNamespace,
      extensionOrigin,
      origin,
    );
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'Monitor operation failed.',
    });
  }
  await assert.rejects(
    routeMonitorRequest(
      new Request(`${origin}/monitor/usage-analytics`, {
        headers: { 'Sec-GPC': '1' },
      }),
      session,
      captureNamespace,
      extensionOrigin,
      origin,
    ),
    captured,
  );
  const usageSave = await routeMonitorRequest(
    new Request(
      `${origin}/monitor/usage-analytics?viewer_generation=${generation}`,
      {
        method: 'POST',
        headers: {
          Origin: origin,
          'Content-Type': 'application/json',
          'Sec-GPC': '1',
        },
        body: JSON.stringify({ enabled: false }),
      },
    ),
    session,
    captureNamespace,
    extensionOrigin,
    origin,
  );
  assert.equal(usageSave.status, 400);
  assert.deepEqual(await usageSave.json(), {
    error: 'Monitor operation failed.',
  });
  const saveHeaders = seenHeaders.at(-1);
  assert.ok(saveHeaders);
  assert.equal(saveHeaders['X-Ventrilo-Session'], session.id);
  assert.equal(saveHeaders['X-Ventrilo-Session-Expires'], String(expiresAt));
  const producer = await routeMonitorRequest(
    new Request(`${origin}/monitor/forgotten-files`, {
      method: 'POST',
      headers: {
        Origin: extensionOrigin,
        'Content-Type': 'application/json',
        'Sec-GPC': '1',
      },
      body: '{}',
    }),
    session,
    captureNamespace,
    extensionOrigin,
    origin,
  );
  assert.equal(producer.status, 400);
  assert.deepEqual(await producer.json(), {
    error: 'Monitor operation failed.',
  });
  await assert.rejects(
    trackSession(
      captureNamespace,
      session.account,
      {
        kind: 'resolve',
        activity: 'a'.repeat(32),
        native: null,
      },
      true,
    ),
    captured,
  );
  assert.deepEqual(
    seenHeaders.map((h) => [h['DNT'], h['Sec-GPC']]),
    [
      ['1', undefined],
      ['1', undefined],
      ['1', undefined],
      ['1', undefined],
      ['1', undefined],
      [undefined, undefined],
      ['1', undefined],
    ],
  );
});

void it('routes browser task stops only through the owning extension producer and forwards DNT', async () => {
  const url = `${origin}${stopTaskPath}`;
  const body = JSON.stringify({ thread: 'a'.repeat(32) });
  for (const suppliedOrigin of [origin, otherExtensionOrigin]) {
    const denied = await routeMonitorRequest(
      new Request(url, {
        method: 'POST',
        headers: {
          Origin: suppliedOrigin,
          'Content-Type': 'application/json',
          'X-Ventrilo-Connection': generation,
        },
        body,
      }),
      session,
      namespace,
      extensionOrigin,
      origin,
    );
    assert.equal(denied.status, 403);
  }
  const get = await routeMonitorRequest(
    new Request(url, { headers: { Origin: extensionOrigin } }),
    session,
    namespace,
    extensionOrigin,
    origin,
  );
  assert.equal(get.status, 405);

  let forwarded: unknown;
  const response = await routeMonitorRequest(
    new Request(url, {
      method: 'POST',
      headers: {
        Origin: extensionOrigin,
        'Content-Type': 'application/json',
        'X-Ventrilo-Connection': generation,
        DNT: '1',
      },
      body,
    }),
    session,
    {
      newUniqueId: unavailable,
      idFromName: unavailable,
      idFromString: unavailable,
      get: unavailable,
      jurisdiction: unavailable,
      getByName(account) {
        assert.equal(account, 'account-a');
        return {
          id: { toString: () => account, equals: () => false },
          connect: unavailable,
          fetch(input: unknown, init: unknown): Promise<never> {
            forwarded = { input, init };
            return Promise.reject(new Error('Captured the producer stop.'));
          },
        };
      },
    },
    extensionOrigin,
    origin,
  );
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: 'Monitor operation failed.',
  });
  assert.deepEqual(forwarded, {
    input: url,
    init: {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Ventrilo-Owner': 'account-a',
        'X-Ventrilo-Connection': generation,
        'X-Ventrilo-Producer': 'browser',
        DNT: '1',
      },
      body,
    },
  });
});

void it('retains the smaller body limits when routing hosted Monitor analytics', async () => {
  const response = await routeMonitorRequest(
    new Request(
      `${origin}/monitor/usage-analytics?viewer_generation=${generation}`,
      {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: ' '.repeat(128) + '{"enabled":true}',
      },
    ),
    session,
    namespace,
    extensionOrigin,
    origin,
  );
  assert.equal(response.status, 400);
  assert.match(
    await response.text(),
    /monitor request exceeds its byte budget/u,
  );
});

void it('rejects unknown monitor POST routes with HTTP 405 without reaching the account bridge', async () => {
  const denied = await routeMonitorRequest(
    new Request(`${origin}/monitor/unreleased-producer-action`, {
      method: 'POST',
      headers: {
        Origin: extensionOrigin,
        'Content-Type': 'application/json',
        'X-Ventrilo-Connection': generation,
      },
      body: '{}',
    }),
    session,
    namespace,
    extensionOrigin,
    origin,
  );
  assert.equal(denied.status, 405);
});

void it('rejects producer monitor routes when configured extensionOrigin is not canonical even if Origin matches', async () => {
  for (const path of [
    '/monitor/capture',
    '/monitor/forgotten-files',
    clearBrowserFilesPath,
    stopTaskPath,
  ]) {
    for (const invalidOrigin of [
      '',
      'null',
      'https://evil.example',
      'chrome-extension://owner',
      `chrome-extension://${'A'.repeat(32)}`,
    ]) {
      const denied = await routeMonitorRequest(
        new Request(`${origin}${path}`, {
          method: 'POST',
          headers: {
            Origin: invalidOrigin,
            'Content-Type': 'application/json',
            'X-Ventrilo-Connection': generation,
          },
          body: '{}',
        }),
        session,
        namespace,
        invalidOrigin,
        origin,
      );
      assert.equal(denied.status, 403, `${path} with ${invalidOrigin}`);
    }
  }
});

void it('enforces configured monitorOrigin instead of request.url origin and sanitizes internal errors', async (context) => {
  context.mock.method(console, 'warn', () => undefined);
  context.mock.method(console, 'error', () => undefined);
  const spoofedUrl = `https://spoofed.workers.dev/monitor/pin?viewer_generation=${generation}`;
  const rejected = await routeMonitorRequest(
    new Request(spoofedUrl, {
      method: 'POST',
      headers: {
        Origin: 'https://spoofed.workers.dev',
        'Content-Type': 'application/json',
      },
      body: '{}',
    }),
    session,
    namespace,
    extensionOrigin,
    origin,
  );
  assert.equal(rejected.status, 403);

  const zodFailure = z.strictObject({ id: z.uuid() }).safeParse({ id: 123 });
  assert.equal(zodFailure.success, false);
  const zodRes = monitorError(zodFailure.error, 400);
  assert.deepEqual(await zodRes.json(), {
    error: 'Invalid request parameters.',
  });

  for (const internal of [
    new Error(
      'SQLITE_CONSTRAINT: UNIQUE constraint failed: cloud_monitor_v1_chats.id',
    ),
    new Error('no such table: local_file_v1_receipts'),
    new Error('database is locked'),
    new Error('account_page_exclusions check failed'),
    new Error('Unclassified internal error must fail closed.'),
    new TypeError('Cannot read properties of undefined'),
  ]) {
    assert.equal(
      sanitizePublicErrorMessage(internal, 'Monitor operation failed.'),
      'Monitor operation failed.',
    );
  }
  assert.equal(
    sanitizePublicErrorMessage(
      new SyntaxError('Unexpected token } at position 4'),
      'Monitor operation failed.',
    ),
    'Invalid JSON request body.',
  );
  assert.equal(
    sanitizePublicErrorMessage(
      new PublicMonitorError('Chat was not found.'),
      'Monitor operation failed.',
    ),
    'Chat was not found.',
  );
});
