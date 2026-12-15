import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { DurableObjectNamespace } from '@cloudflare/workers-types/index.ts';
import { z } from 'zod';
import {
  enrollBrowser,
  routeBrowserConnection,
  routeBrowserUninstall,
} from '../../src/browser-bridge/server.ts';
import { signBridgeRoutingToken } from '../../src/browser-bridge/routing-token.ts';
import {
  tamperRoutingToken,
  testRotatedRoutingKeys,
  testRoutingKeys,
} from './routing-token-fixture.ts';

const session = {
  account: 'account-a',
  id: 'a'.repeat(64),
  expiresAt: 3600,
};
const browser = '00000000-0000-4000-8000-000000000001';
const extensionOrigin = `chrome-extension://${'a'.repeat(32)}`;

function unavailable(): never {
  throw new Error('Unexpected account bridge operation.');
}

function accountBridge(): {
  namespace: DurableObjectNamespace;
  stub: ReturnType<DurableObjectNamespace['getByName']>;
} {
  const stub: ReturnType<DurableObjectNamespace['getByName']> = {
    id: { toString: () => session.account, equals: () => false },
    connect: unavailable,
    fetch: unavailable,
  };
  return {
    stub,
    namespace: {
      newUniqueId: unavailable,
      idFromName: unavailable,
      idFromString: unavailable,
      get: unavailable,
      jurisdiction: unavailable,
      getByName(name) {
        assert.equal(name, session.account);
        return stub;
      },
    },
  };
}

void it('checks reconnect for the exact extension origin and browser and propagates a revoked grant', async (context) => {
  const { namespace, stub } = accountBridge();
  const url = `https://mcp.example.test/browser/browsers?browser=${browser}`;
  const wrongMethod = await routeBrowserConnection(
    new Request(url, { headers: { Origin: extensionOrigin } }),
    session,
    namespace,
    extensionOrigin,
  );
  assert.equal(wrongMethod.status, 405);
  for (const headers of [{}, { Origin: 'https://mcp.example.test' }]) {
    const denied = await routeBrowserConnection(
      new Request(url, { method: 'POST', headers }),
      session,
      namespace,
      extensionOrigin,
    );
    assert.equal(denied.status, 403);
  }
  context.mock.method(stub, 'fetch', (input: unknown, init: unknown) => {
    assert.equal(input, url);
    assert.deepEqual(init, {
      method: 'POST',
      headers: {
        'X-Ventrilo-Owner': session.account,
        'X-Ventrilo-Session': session.id,
        'X-Ventrilo-Session-Expires': String(session.expiresAt),
      },
    });
    return Promise.resolve(new Response('Connect again.', { status: 403 }));
  });
  for (const body of [null, new Uint8Array(0)]) {
    const response = await routeBrowserConnection(
      new Request(url, {
        method: 'POST',
        headers: { Origin: extensionOrigin },
        body,
      }),
      session,
      namespace,
      extensionOrigin,
    );
    assert.equal(response.status, 403);
    assert.equal(
      response.headers.get('Access-Control-Allow-Origin'),
      extensionOrigin,
    );
    assert.equal(await response.text(), 'Connect again.');
  }
});

void it('forwards fresh enrollment only to the signed-in account and exposes a stale attempt', async (context) => {
  const { namespace, stub } = accountBridge();
  let status = 204;
  const optOutSignals: (string | undefined)[] = [];
  context.mock.method(stub, 'fetch', (url: unknown, value: unknown) => {
    assert.equal(url, 'https://browser/browser/enroll');
    const init = z
      .object({
        body: z.string(),
        method: z.string(),
        headers: z.record(z.string(), z.string()),
      })
      .parse(value);
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['X-Ventrilo-Owner'], session.account);
    assert.equal(init.headers['X-Ventrilo-Session'], session.id);
    optOutSignals.push(init.headers['X-Ventrilo-Enrollment-Opt-Out']);
    assert.equal(init.headers['DNT'], undefined);
    assert.deepEqual(JSON.parse(init.body), { browser, authTime: 10 });
    return Promise.resolve(new Response(null, { status }));
  });
  assert.equal(
    await enrollBrowser(namespace, session, browser, 10, false),
    true,
  );
  assert.equal(
    await enrollBrowser(namespace, session, browser, 10, true),
    true,
  );
  assert.deepEqual(optOutSignals, [undefined, '1']);
  status = 409;
  assert.equal(
    await enrollBrowser(namespace, session, browser, 10, false),
    false,
  );
  status = 503;
  await assert.rejects(
    enrollBrowser(namespace, session, browser, 10, false),
    /enrollment could not be saved/u,
  );
});

void it('relays the Chrome email as JSON only from the configured extension', async (context) => {
  const { namespace, stub } = accountBridge();
  const url = `https://mcp.example.test/browser/browsers?browser=${browser}`;
  const body = JSON.stringify({ email: 'me@example.test' });
  const request = (origin: string, payload = body) =>
    new Request(url, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: payload,
    });
  assert.equal(
    (
      await routeBrowserConnection(
        request('https://mcp.example.test'),
        session,
        namespace,
        extensionOrigin,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await routeBrowserConnection(
        request(extensionOrigin, 'x'.repeat(4097)),
        session,
        namespace,
        extensionOrigin,
      )
    ).status,
    400,
  );
  context.mock.method(stub, 'fetch', (input: unknown, init: unknown) => {
    assert.equal(input, url);
    assert.deepEqual(init, {
      method: 'POST',
      headers: {
        'X-Ventrilo-Owner': session.account,
        'X-Ventrilo-Session': session.id,
        'X-Ventrilo-Session-Expires': String(session.expiresAt),
        'Content-Type': 'application/json',
      },
      body,
    });
    return Promise.resolve(Response.json([]));
  });
  const response = await routeBrowserConnection(
    request(extensionOrigin),
    session,
    namespace,
    extensionOrigin,
  );
  assert.deepEqual(await response.json(), []);
});

void it('routes only same-origin POSTs carrying a purpose-scoped uninstall report', async (context) => {
  const { namespace, stub } = accountBridge();
  const origin = 'https://mcp.example.test';
  const url = `${origin}/monitor/browser-uninstall`;
  const bridgeId = 'a'.repeat(64);
  const foreignBridgeId = 'b'.repeat(64);
  const bridge = await signBridgeRoutingToken(
    bridgeId,
    testRoutingKeys,
    'browser-uninstall',
  );
  const foreignBridge = await signBridgeRoutingToken(
    foreignBridgeId,
    testRoutingKeys,
    'browser-uninstall',
  );
  const wrongPurposeBridge = await signBridgeRoutingToken(
    bridgeId,
    testRoutingKeys,
    'file-upload',
  );
  const tamperedBridge = tamperRoutingToken(bridge);
  const key = crypto.randomUUID();
  function report(requestOrigin: string, body: object, optOut = false) {
    return new Request(url, {
      method: 'POST',
      headers: {
        Origin: requestOrigin,
        'Content-Type': 'application/json',
        ...(optOut ? { 'Sec-GPC': '1' } : {}),
      },
      body: JSON.stringify(body),
    });
  }
  assert.equal(
    (
      await routeBrowserUninstall(
        new Request(url),
        origin,
        namespace,
        testRoutingKeys,
      )
    ).status,
    405,
  );
  assert.equal(
    (
      await routeBrowserUninstall(
        report('https://other.test', { bridge, key }),
        origin,
        namespace,
        testRoutingKeys,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await routeBrowserUninstall(
        report(origin, { bridge, key }),
        origin,
        namespace,
        null,
      )
    ).status,
    503,
  );
  assert.equal(
    (
      await routeBrowserUninstall(
        report(origin, { bridge, key: 'invalid' }),
        origin,
        namespace,
        testRoutingKeys,
      )
    ).status,
    400,
  );
  // Raw unsigned 64-hex, unknown token version (v2), wrong-purpose, and tampered HMAC all return 410 before idFromString.
  for (const invalidBridge of [
    bridgeId,
    `v2.${bridgeId}.${'A'.repeat(43)}`,
    wrongPurposeBridge,
    tamperedBridge,
  ]) {
    assert.equal(
      (
        await routeBrowserUninstall(
          report(origin, { bridge: invalidBridge, key }),
          origin,
          namespace,
          testRoutingKeys,
        )
      ).status,
      410,
      invalidBridge,
    );
  }

  context.mock.method(namespace, 'idFromString', (value: string) => {
    if (value !== bridgeId) throw new Error('Invalid account bridge address.');
    return stub.id;
  });
  context.mock.method(namespace, 'get', (id: unknown) => {
    assert.equal(id, stub.id);
    return stub;
  });
  const forwarded: unknown[] = [];
  context.mock.method(stub, 'fetch', (target: unknown, options: unknown) => {
    assert.equal(target, 'https://browser/browser/uninstall-report');
    forwarded.push(options);
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  assert.equal(
    (
      await routeBrowserUninstall(
        report(origin, { bridge: foreignBridge, key }),
        origin,
        namespace,
        testRoutingKeys,
      )
    ).status,
    410,
  );
  // Accepts previous-secret token during key rotation and tolerates additive JSON fields.
  assert.equal(
    (
      await routeBrowserUninstall(
        report(origin, { bridge, key, futureField: true }),
        origin,
        namespace,
        testRotatedRoutingKeys,
      )
    ).status,
    204,
  );
  assert.equal(
    (
      await routeBrowserUninstall(
        report(origin, { bridge, key }, true),
        origin,
        namespace,
        testRoutingKeys,
      )
    ).status,
    204,
  );
  assert.deepEqual(forwarded, [
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
    },
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', DNT: '1' },
      body: JSON.stringify({ key }),
    },
  ]);
});
