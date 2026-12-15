import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import type { DurableObjectNamespace } from '@cloudflare/workers-types/index.ts';
import {
  PendingFileUploads,
  fileUploadLengthHeader,
  fileUploadTokenHeader,
  preparedFileUploadSchema,
} from '../../src/browser-bridge/file-uploads.ts';
import {
  prepareBrowserFileUpload,
  routeFileUpload,
} from '../../src/browser-bridge/server.ts';
import { InFlightMemoryBudget } from '../../src/browser-bridge/memory-budget.ts';
import {
  signBridgeRoutingToken,
  verifyBridgeRoutingToken,
} from '../../src/browser-bridge/routing-token.ts';
import {
  tamperRoutingToken,
  testRotatedRoutingKeys,
  testRoutingKeys,
} from './routing-token-fixture.ts';
import type { FileUploadDeclaration } from '../../src/files/index.ts';

const thread = 'a'.repeat(32);
const otherThread = 'b'.repeat(32);

async function declare(
  bytes: Uint8Array<ArrayBuffer>,
): Promise<FileUploadDeclaration> {
  return {
    file_name: 'report.pdf',
    mime_type: 'application/pdf',
    size_bytes: bytes.byteLength,
    sha256: Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString(
      'hex',
    ),
  };
}

function body(bytes: Uint8Array<ArrayBuffer>): ReadableStream<Uint8Array> {
  return new Blob([bytes]).stream();
}

function prepare(uploads: PendingFileUploads, file: FileUploadDeclaration) {
  const result = uploads.request({ kind: 'prepare', thread, file });
  assert.ok(result.ok);
  return preparedFileUploadSchema.parse(result.value);
}

/** The refusal code of a take, or its bytes. */
/** Whether settling succeeded; it always does, even with nothing to settle. */
function settle(
  uploads: PendingFileUploads,
  file_ref: string,
  sent: boolean,
  from = thread,
): boolean {
  return uploads.request({ kind: 'settle', thread: from, file_ref, sent }).ok;
}

function take(
  uploads: PendingFileUploads,
  file_ref: string,
  from = thread,
): unknown {
  const result = uploads.request({ kind: 'take', thread: from, file_ref });
  return result.ok ? result.value : result.code;
}

void test('an upload link keeps only the declared bytes and serves one attachment', async () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const uploads = new PendingFileUploads();
  const { file_ref, token, expires_at } = prepare(
    uploads,
    await declare(bytes),
  );
  assert.ok(expires_at > Date.now());
  assert.equal(take(uploads, file_ref), 'file-upload-incomplete');
  assert.equal(uploads.check(token, null).status, 204);
  assert.equal(uploads.check(token, '4').status, 204);

  // Another file, a truncated file and a longer file are all refused.
  for (const wrong of [
    new Uint8Array([4, 3, 2, 1]),
    new Uint8Array([1, 2, 3]),
    new Uint8Array([1, 2, 3, 4, 5]),
  ])
    assert.equal((await uploads.receive(token, body(wrong), null)).status, 422);
  // A stated length that differs is refused without reading the body.
  const unread = body(bytes);
  assert.equal(uploads.check(token, '5').status, 422);
  assert.equal((await uploads.receive(token, unread, '5')).status, 422);
  assert.equal(unread.locked, false);

  const accepted = await uploads.receive(token, body(bytes), '4');
  assert.equal(accepted.status, 200);
  assert.equal(accepted.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await accepted.json(), {
    uploaded: true,
    size_bytes: 4,
    sha256: (await declare(bytes)).sha256,
  });
  assert.equal(uploads.check(token, '4').status, 409);
  assert.equal((await uploads.receive(token, body(bytes), null)).status, 409);

  // The reference belongs to the task that prepared it and lends its bytes
  // to one attachment at a time.
  const lent = {
    file_name: 'report.pdf',
    mime_type: 'application/pdf',
    content_base64: 'AQIDBA==',
  };
  assert.equal(take(uploads, file_ref, otherThread), 'file-upload-unavailable');
  assert.deepEqual(take(uploads, file_ref), lent);
  assert.equal(take(uploads, file_ref), 'file-upload-in-use');
  // Another task cannot settle it, and an attachment that sent no input
  // returns the bytes for another try.
  assert.ok(settle(uploads, file_ref, false, otherThread));
  assert.equal(take(uploads, file_ref), 'file-upload-in-use');
  assert.ok(settle(uploads, file_ref, false));
  assert.deepEqual(take(uploads, file_ref), lent);
  // An attachment that may have sent input spends them.
  assert.ok(settle(uploads, file_ref, true));
  assert.equal(take(uploads, file_ref), 'file-upload-unavailable');
  assert.ok(settle(uploads, file_ref, false));
  assert.equal(take(uploads, file_ref), 'file-upload-unavailable');
  assert.equal(uploads.check(token, null).status, 404);
});

void test('unknown links are refused before their body is read', async () => {
  const uploads = new PendingFileUploads();
  const unread = body(new Uint8Array([1]));
  for (const token of [null, 'x'.repeat(43)]) {
    assert.equal(uploads.check(token, null).status, 404);
    assert.equal((await uploads.receive(token, unread, null)).status, 404);
  }
  assert.equal(unread.locked, false);
});

void test('the deadline and data deletion each retire a link', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const bytes = new Uint8Array([9]);
  const uploads = new PendingFileUploads();
  const expiring = prepare(uploads, await declare(bytes));
  assert.equal(
    (await uploads.receive(expiring.token, body(bytes), null)).status,
    200,
  );
  context.mock.timers.tick(5 * 60_000);
  assert.equal(take(uploads, expiring.file_ref), 'file-upload-unavailable');

  const deleted = prepare(uploads, await declare(bytes));
  uploads.clear();
  assert.equal(uploads.check(deleted.token, null).status, 404);
});

void test('a stalled upload is cancelled when its link expires or its data is deleted', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const uploads = new PendingFileUploads();
  for (const retire of [
    () => {
      context.mock.timers.tick(5 * 60_000);
    },
    () => {
      uploads.clear();
    },
  ]) {
    const { token, file_ref } = prepare(uploads, await declare(bytes));
    let cancelled = false;
    // Sends a prefix, then never finishes.
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 2));
      },
      cancel() {
        cancelled = true;
      },
    });
    const receiving = uploads.receive(token, stalled, null);
    await new Promise((resolve) => setImmediate(resolve));
    // Only one upload at a time may use a link.
    assert.equal(uploads.check(token, null).status, 409);
    assert.equal((await uploads.receive(token, body(bytes), null)).status, 409);
    retire();
    assert.equal((await receiving).status, 404);
    assert.equal(cancelled, true);
    assert.equal(take(uploads, file_ref), 'file-upload-unavailable');
  }
});

void test('waiting files are bounded by count and by declared bytes', async () => {
  const small = await declare(new Uint8Array([1]));
  const refused = (uploads: PendingFileUploads): unknown => {
    const result = uploads.request({ kind: 'prepare', thread, file: small });
    return result.ok ? result.value : result.code;
  };
  const counted = new PendingFileUploads();
  for (let index = 0; index < 4; index += 1) prepare(counted, small);
  assert.equal(refused(counted), 'file-upload-budget-exhausted');
  counted.clear();

  const sized = new PendingFileUploads();
  const large = { ...small, size_bytes: 10 * 1024 * 1024 };
  prepare(sized, large);
  prepare(sized, large);
  assert.equal(refused(sized), 'file-upload-budget-exhausted');
  sized.clear();
});

void test('the public route forwards only purpose-verified HMAC shell uploads to the named account object', async (context) => {
  const bridgeId = 'c'.repeat(64);
  const foreignBridgeId = 'd'.repeat(64);
  const bridge = await signBridgeRoutingToken(
    bridgeId,
    testRoutingKeys,
    'file-upload',
  );
  const foreignBridge = await signBridgeRoutingToken(
    foreignBridgeId,
    testRoutingKeys,
    'file-upload',
  );
  const wrongPurposeBridge = await signBridgeRoutingToken(
    bridgeId,
    testRoutingKeys,
    'deleted-accounts',
  );
  const tamperedBridge = tamperRoutingToken(bridge);
  const token = 'T'.repeat(43);
  const forwarded: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string | null;
  }[] = [];
  const unavailable = (): never => {
    throw new Error('Unexpected account bridge operation.');
  };
  const stub: ReturnType<DurableObjectNamespace['get']> = {
    id: { toString: () => bridgeId, equals: () => false },
    connect: unavailable,
    fetch: unavailable,
  };
  let admission = 204;
  context.mock.method(stub, 'fetch', async (url: unknown, init: unknown) => {
    const request = z
      .object({
        method: z.literal('POST').optional(),
        headers: z.record(z.string(), z.string()),
        body: z.instanceof(ReadableStream).optional(),
      })
      .parse(init);
    forwarded.push({
      url: z.string().parse(url),
      method: request.method ?? 'GET',
      headers: request.headers,
      body:
        request.body === undefined
          ? null
          : await new Response(request.body).text(),
    });
    return request.method === undefined
      ? new Response(null, { status: admission })
      : Response.json({ uploaded: true });
  });
  const idFromStringCalls: string[] = [];
  const namespace: DurableObjectNamespace = {
    newUniqueId: unavailable,
    idFromName: unavailable,
    jurisdiction: unavailable,
    getByName: unavailable,
    idFromString(id) {
      idFromStringCalls.push(id);
      if (id !== bridgeId) throw new TypeError('Invalid id.');
      return stub.id;
    },
    get(id) {
      assert.equal(id, stub.id);
      return stub;
    },
  };
  const upload = (
    path: string,
    init: RequestInit = { method: 'POST', body: 'bytes' },
    keys: typeof testRoutingKeys | null = testRotatedRoutingKeys,
  ): Promise<Response> =>
    routeFileUpload(
      new Request(`https://mcp.ventrilo.ai${path}`, init),
      namespace,
      keys,
    );

  for (const [path, init, status] of [
    [`/file-uploads/${bridge}`, undefined, 404],
    [`/file-uploads/${bridge}/short`, undefined, 404],
    [`/file-uploads/${bridge}/${token}/extra`, undefined, 404],
    // Raw unsigned 64-hex, wrong-purpose, unknown version, and tampered tokens are rejected before idFromString.
    [`/file-uploads/${bridgeId}/${token}`, undefined, 404],
    [`/file-uploads/${wrongPurposeBridge}/${token}`, undefined, 404],
    [`/file-uploads/v2.${bridgeId}.${'A'.repeat(43)}/${token}`, undefined, 404],
    [`/file-uploads/${tamperedBridge}/${token}`, undefined, 404],
    [`/file-uploads/${foreignBridge}/${token}`, undefined, 404],
    [`/file-uploads/${bridge}/${token}`, { method: 'GET' }, 405],
    [
      `/file-uploads/${bridge}/${token}`,
      {
        method: 'POST',
        body: 'bytes',
        headers: { Origin: 'https://example.com' },
      },
      403,
    ],
  ] as const)
    assert.equal((await upload(path, init)).status, status, path);
  assert.equal(forwarded.length, 0);
  // Only the validly signed foreignBridge reached idFromString; raw, wrong-purpose & tampered never did.
  assert.deepEqual(idFromStringCalls, [foreignBridgeId]);
  assert.equal(
    (await upload(`/file-uploads/${bridge}/${token}`, undefined, null)).status,
    503,
  );

  for (const method of ['POST', 'PUT']) {
    const response = await upload(`/file-uploads/${bridge}/${token}`, {
      method,
      body: 'bytes',
      headers: { 'Content-Length': '5' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  }
  const upload_headers = {
    [fileUploadTokenHeader]: token,
    [fileUploadLengthHeader]: '5',
  };
  const url = 'https://browser/file-uploads/receive';
  const admitted = [
    { url, method: 'GET', headers: upload_headers, body: null },
    { url, method: 'POST', headers: upload_headers, body: 'bytes' },
  ];
  assert.deepEqual(forwarded, [...admitted, ...admitted]);

  // A link refused from its headers never has its body forwarded.
  admission = 404;
  forwarded.length = 0;
  assert.equal((await upload(`/file-uploads/${bridge}/${token}`)).status, 404);
  assert.deepEqual(
    forwarded.map(({ method }) => method),
    ['GET'],
  );
});

void test('PendingFileUploads reserves and releases declared bytes against the shared DO memory budget', async () => {
  const budget = new InFlightMemoryBudget(12 * 1024 * 1024);
  const uploads = new PendingFileUploads(budget);
  const small = await declare(new Uint8Array([1]));
  const tenMiB = { ...small, size_bytes: 10 * 1024 * 1024 };
  const threeMiB = { ...small, size_bytes: 3 * 1024 * 1024 };

  const first = prepare(uploads, tenMiB);
  assert.equal(budget.usedBytes(), 10 * 1024 * 1024);
  const blocked = uploads.request({ kind: 'prepare', thread, file: threeMiB });
  if (blocked.ok) assert.fail('Expected memory budget exhaustion.');
  assert.equal(blocked.code, 'memory-budget-exhausted');

  // Settling as sent releases the reservation so the next upload succeeds.
  assert.ok(settle(uploads, first.file_ref, true));
  assert.equal(budget.usedBytes(), 0);
  prepare(uploads, threeMiB);
  assert.equal(budget.usedBytes(), 3 * 1024 * 1024);
  uploads.clear();
  assert.equal(budget.usedBytes(), 0);
});

void test('prepareBrowserFileUpload signs a file-upload routing token that round-trips through routeFileUpload and fails closed without a keyring', async (context) => {
  const bytes = new Uint8Array([10, 20, 30, 40]);
  const declaration = await declare(bytes);
  const bridgeId = 'e'.repeat(64);
  const uploads = new PendingFileUploads();
  context.after(() => {
    uploads.clear();
  });
  let getByNameCalls = 0;
  const unavailable = (): never => {
    throw new Error('Unexpected account bridge operation.');
  };
  const stub: ReturnType<DurableObjectNamespace['get']> = {
    id: { toString: () => bridgeId, equals: () => false },
    connect: unavailable,
    fetch: unavailable,
  };
  context.mock.method(stub, 'fetch', async (url: unknown, init: unknown) => {
    const target = z.string().parse(url);
    if (target === 'https://browser/file-uploads') {
      const request = z
        .object({
          method: z.literal('POST'),
          headers: z.record(z.string(), z.string()),
          body: z.string(),
        })
        .parse(init);
      assert.equal(request.headers['X-Ventrilo-Owner'], 'account-a');
      const payload = z
        .strictObject({
          kind: z.literal('prepare'),
          thread: z.string(),
          file: z.object({
            file_name: z.string(),
            mime_type: z.string(),
            size_bytes: z.int().nonnegative(),
            sha256: z.hash('sha256'),
          }),
        })
        .parse(JSON.parse(request.body));
      const result = uploads.request(payload);
      assert.ok(result.ok);
      return Response.json({ ...result.value, bridge: bridgeId });
    }
    assert.equal(target, 'https://browser/file-uploads/receive');
    const request = z
      .object({
        method: z.literal('POST').optional(),
        headers: z.record(z.string(), z.string()),
        body: z.instanceof(ReadableStream).optional(),
      })
      .parse(init);
    const token = request.headers[fileUploadTokenHeader] ?? null;
    const length = request.headers[fileUploadLengthHeader] ?? null;
    if (request.method === undefined) return uploads.check(token, length);
    const stream =
      request.body === undefined ? null : new Response(request.body).body;
    return uploads.receive(token, stream, length);
  });
  const namespace: DurableObjectNamespace = {
    newUniqueId: unavailable,
    idFromName: unavailable,
    jurisdiction: unavailable,
    getByName(name) {
      getByNameCalls += 1;
      assert.equal(name, 'account-a');
      return stub;
    },
    idFromString(id) {
      assert.equal(id, bridgeId);
      return stub.id;
    },
    get(id) {
      assert.equal(id, stub.id);
      return stub;
    },
  };

  await assert.rejects(
    prepareBrowserFileUpload(
      namespace,
      'account-a',
      { thread },
      declaration,
      null,
    ),
    /Bridge routing secret is not configured/u,
  );
  assert.equal(getByNameCalls, 0);

  const prepared = await prepareBrowserFileUpload(
    namespace,
    'account-a',
    { thread },
    declaration,
    testRoutingKeys,
  );
  assert.equal(getByNameCalls, 1);
  assert.ok(prepared.expires_at > Date.now());
  const match = /^\/file-uploads\/([^/]+)\/([A-Za-z0-9_-]{43})$/u.exec(
    prepared.upload_path,
  );
  const signedBridge = match?.[1];
  assert.ok(signedBridge !== undefined);
  assert.notEqual(signedBridge, bridgeId);
  assert.equal(
    await verifyBridgeRoutingToken(
      signedBridge,
      testRoutingKeys,
      'file-upload',
    ),
    bridgeId,
  );
  assert.equal(
    await verifyBridgeRoutingToken(
      signedBridge,
      testRoutingKeys,
      'deleted-accounts',
    ),
    null,
  );

  const uploaded = await routeFileUpload(
    new Request(`https://mcp.ventrilo.ai${prepared.upload_path}`, {
      method: 'POST',
      body: bytes,
      headers: { 'Content-Length': String(bytes.byteLength) },
    }),
    namespace,
    testRoutingKeys,
  );
  assert.equal(uploaded.status, 200);
  assert.deepEqual(await uploaded.json(), {
    uploaded: true,
    size_bytes: bytes.byteLength,
    sha256: declaration.sha256,
  });
  assert.deepEqual(take(uploads, prepared.file_ref), {
    file_name: declaration.file_name,
    mime_type: declaration.mime_type,
    content_base64: Buffer.from(bytes).toString('base64'),
  });
});
