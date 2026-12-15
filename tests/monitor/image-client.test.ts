import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { it } from 'node:test';
import { historyImageUrl } from '../../extension/agents/client.ts';
import { MonitorImageUnavailable } from '../../src/monitor/index.ts';

function png(): Response {
  return new Response(new Uint8Array([137, 80, 78, 71]), {
    headers: { 'Content-Type': 'image/png' },
  });
}

function failedBody(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.error(new Error('body failed'));
    },
  });
}

void it('only classifies exact screenshot problems with their matching HTTP status', async (context) => {
  const fetch = context.mock.method(globalThis, 'fetch');
  for (const [status, imageError] of [
    [404, 'missing'],
    [404, 'receipt-unavailable'],
    [503, 'offline'],
    [503, 'owner-unknown'],
    [409, 'sign-in-required'],
    [403, 'removed'],
    [403, 'uninstall-reported'],
  ] as const) {
    fetch.mock.mockImplementation(() =>
      Promise.resolve(Response.json({ imageError }, { status })),
    );
    await assert.rejects(
      historyImageUrl(imageError),
      (error: unknown) =>
        error instanceof MonitorImageUnavailable &&
        error.imageError === imageError,
    );
  }

  for (const response of [
    new Response('No receipt', { status: 404 }),
    Response.json({ imageError: 'missing' }, { status: 503 }),
    Response.json({ imageError: 'offline' }, { status: 502 }),
  ]) {
    fetch.mock.mockImplementation(() => Promise.resolve(response));
    await assert.rejects(
      historyImageUrl('uncertain'),
      (error: unknown) =>
        error instanceof Error && !(error instanceof MonitorImageUnavailable),
    );
  }
});

void it('loads a 200-card grid in FIFO order, holding admission through each image body', async (context) => {
  const started: string[] = [];
  const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  let created = 0;
  context.mock.method(URL, 'createObjectURL', (blob: Blob) => {
    assert.equal(blob.type, 'image/png');
    return `blob:test/${String(created++)}`;
  });
  context.mock.method(
    globalThis,
    'fetch',
    (input: unknown, options?: RequestInit) => {
      assert.equal(typeof input, 'string');
      assert.ok(options);
      assert.equal(options.credentials, 'same-origin');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      started.push(String(input));
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              bodies.push(controller);
            },
          }),
          { headers: { 'Content-Type': 'image/png' } },
        ),
      );
    },
  );
  const requests = Array.from({ length: 200 }, (_, index) =>
    historyImageUrl(`grid/${String(index)}`),
  );
  await setImmediate();
  assert.equal(started.length, 1);
  for (let index = 0; index < requests.length; index++) {
    assert.equal(started.length, index + 1);
    const complete = bodies[index];
    const request = requests[index];
    assert.ok(complete);
    assert.ok(request);
    complete.enqueue(new Uint8Array([137, 80, 78, 71]));
    complete.close();
    assert.equal(await request, `blob:test/${String(index)}`);
    await setImmediate();
    assert.equal(started.length, Math.min(index + 2, requests.length));
  }
  assert.deepEqual(
    started,
    Array.from(
      { length: 200 },
      (_, index) => `/monitor/images/grid%2F${String(index)}`,
    ),
  );
  assert.equal(created, 200);
});

void it('releases the next image after fetch, HTTP, body or validation failure without retrying', async (context) => {
  context.mock.method(URL, 'createObjectURL', () => 'blob:success');
  const fetch = context.mock.method(globalThis, 'fetch');
  const cases: readonly (readonly [() => Promise<Response>, RegExp])[] = [
    [() => Promise.reject(new Error('network failed')), /network failed/u],
    [
      () => Promise.resolve(new Response('extension offline', { status: 409 })),
      /HTTP 409.*extension offline/u,
    ],
    [
      () => Promise.resolve(new Response(failedBody(), { status: 502 })),
      /body failed/u,
    ],
    [
      () =>
        Promise.resolve(
          new Response(failedBody(), {
            headers: { 'Content-Type': 'image/png' },
          }),
        ),
      /body failed/u,
    ],
    [
      () =>
        Promise.resolve(
          new Response('wrong MIME', {
            headers: { 'Content-Type': 'application/pdf' },
          }),
        ),
      /invalid screenshot/u,
    ],
    [
      () =>
        Promise.resolve(
          new Response(null, { headers: { 'Content-Type': 'image/png' } }),
        ),
      /invalid screenshot/u,
    ],
    [
      () =>
        Promise.resolve(
          new Response(new Uint8Array(3 * 1024 * 1024 + 1), {
            headers: { 'Content-Type': 'image/png' },
          }),
        ),
      /invalid screenshot/u,
    ],
  ];
  for (const [index, [failure, message]] of cases.entries()) {
    const attempted: string[] = [];
    const bad = `failure-${String(index)}`;
    fetch.mock.mockImplementation((input: unknown) => {
      const path = String(input);
      attempted.push(path);
      return path.endsWith(bad) ? failure() : Promise.resolve(png());
    });
    const rejected = assert.rejects(historyImageUrl(bad), message);
    const following = historyImageUrl(`after-${String(index)}`);
    await rejected;
    assert.equal(await following, 'blob:success');
    assert.deepEqual(attempted, [
      `/monitor/images/${bad}`,
      `/monitor/images/after-${String(index)}`,
    ]);
  }
});

void it('bounds pending images and queue wait, aborts an expired transfer and admits fresh work', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const first = Promise.withResolvers<Response>();
  let activeSignal: AbortSignal | null | undefined;
  let calls = 0;
  let created = 0;
  context.mock.method(
    URL,
    'createObjectURL',
    () => `blob:test/${String(created++)}`,
  );
  context.mock.method(
    globalThis,
    'fetch',
    (_input: unknown, options?: RequestInit) => {
      calls++;
      if (calls !== 1) return Promise.resolve(png());
      activeSignal = options?.signal;
      return first.promise;
    },
  );
  const pending = Promise.allSettled(
    Array.from({ length: 257 }, (_, index) =>
      historyImageUrl(`waiting-${String(index)}`),
    ),
  );
  await setImmediate();
  assert.equal(calls, 1);
  await assert.rejects(
    historyImageUrl('overflow'),
    /screenshot queue is full/u,
  );
  assert.equal(calls, 1);
  context.mock.timers.tick(74_999);
  await setImmediate();
  assert.ok(activeSignal);
  assert.equal(activeSignal.aborted, false);
  context.mock.timers.tick(1);
  const outcomes = await pending;
  assert.equal(activeSignal.aborted, true);
  assert.equal(calls, 1);
  for (const [index, outcome] of outcomes.entries()) {
    assert.equal(outcome.status, 'rejected');
    const reason: unknown = outcome.reason;
    assert.ok(reason instanceof Error);
    assert.match(
      reason.message,
      index === 0
        ? /retrieval exceeded 75 seconds/u
        : /queue wait exceeded 75 seconds/u,
    );
  }
  assert.equal(await historyImageUrl('fresh'), 'blob:test/0');
  assert.equal(calls, 2);
  first.resolve(png());
  await setImmediate();
  assert.equal(created, 1);
});

void it('starts the transfer budget at dispatch, aborts a stalled body and never publishes its late result', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const first = Promise.withResolvers<Response>();
  let lateBody: ReadableStreamDefaultController<Uint8Array> | undefined;
  let bodySignal: AbortSignal | null | undefined;
  let calls = 0;
  let created = 0;
  context.mock.method(
    URL,
    'createObjectURL',
    () => `blob:test/${String(created++)}`,
  );
  context.mock.method(
    globalThis,
    'fetch',
    (_input: unknown, options?: RequestInit) => {
      calls++;
      if (calls === 1) return first.promise;
      if (calls !== 2) return Promise.resolve(png());
      bodySignal = options?.signal;
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              lateBody = controller;
            },
          }),
          { headers: { 'Content-Type': 'image/png' } },
        ),
      );
    },
  );
  const prior = historyImageUrl('prior');
  const expired = assert.rejects(
    historyImageUrl('stalled-body'),
    /retrieval exceeded 75 seconds/u,
  );
  await setImmediate();
  context.mock.timers.tick(30_000);
  first.resolve(png());
  assert.equal(await prior, 'blob:test/0');
  await setImmediate();
  assert.equal(calls, 2);
  context.mock.timers.tick(45_000);
  await setImmediate();
  assert.ok(bodySignal);
  assert.equal(bodySignal.aborted, false);
  context.mock.timers.tick(29_999);
  assert.equal(bodySignal.aborted, false);
  context.mock.timers.tick(1);
  await expired;
  assert.equal(bodySignal.aborted, true);
  assert.equal(await historyImageUrl('next'), 'blob:test/1');
  assert.ok(lateBody);
  lateBody.enqueue(new Uint8Array([137, 80, 78, 71]));
  lateBody.close();
  await setImmediate();
  assert.equal(created, 2);
});

void it('cancels queued images without fetching them or blocking the next request', async (context) => {
  const active = Promise.withResolvers<Response>();
  const cancelled = new AbortController();
  const started: string[] = [];
  context.mock.method(URL, 'createObjectURL', () => 'blob:queued-cancel');
  context.mock.method(globalThis, 'fetch', (input: unknown) => {
    const path = String(input);
    started.push(path);
    return path.endsWith('/active') ? active.promise : Promise.resolve(png());
  });
  const first = historyImageUrl('active');
  const rejected = assert.rejects(
    historyImageUrl('obsolete', { signal: cancelled.signal }),
    /selection changed/u,
  );
  const following = historyImageUrl('following');
  await setImmediate();
  assert.deepEqual(started, ['/monitor/images/active']);
  cancelled.abort(new Error('selection changed'));
  await rejected;
  assert.deepEqual(started, ['/monitor/images/active']);
  active.resolve(png());
  await Promise.all([first, following]);
  assert.deepEqual(started, [
    '/monitor/images/active',
    '/monitor/images/following',
  ]);
});

void it('aborts an abandoned active body promptly and discards its late bytes', async (context) => {
  const cancelled = new AbortController();
  let body: ReadableStreamDefaultController<Uint8Array> | undefined;
  let activeSignal: AbortSignal | null | undefined;
  const started: string[] = [];
  let created = 0;
  context.mock.method(URL, 'createObjectURL', () => {
    created++;
    return 'blob:active-cancel';
  });
  context.mock.method(
    globalThis,
    'fetch',
    (input: unknown, options?: RequestInit) => {
      const path = String(input);
      started.push(path);
      if (!path.endsWith('/abandoned')) return Promise.resolve(png());
      activeSignal = options?.signal;
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              body = controller;
            },
          }),
          { headers: { 'Content-Type': 'image/png' } },
        ),
      );
    },
  );
  const rejected = assert.rejects(
    historyImageUrl('abandoned', { signal: cancelled.signal }),
    /selection changed/u,
  );
  const following = historyImageUrl('selected', { priority: 'selected' });
  await setImmediate();
  assert.deepEqual(started, ['/monitor/images/abandoned']);
  assert.ok(activeSignal);
  assert.equal(activeSignal.aborted, false);
  cancelled.abort(new Error('selection changed'));
  await rejected;
  assert.equal(activeSignal.aborted, true);
  assert.equal(await following, 'blob:active-cancel');
  assert.deepEqual(started, [
    '/monitor/images/abandoned',
    '/monitor/images/selected',
  ]);
  assert.ok(body);
  body.enqueue(new Uint8Array([137, 80, 78, 71]));
  body.close();
  await setImmediate();
  assert.equal(created, 1);
});

void it('admits selected images before the normal backlog while preserving FIFO within each priority', async (context) => {
  const active = Promise.withResolvers<Response>();
  const started: string[] = [];
  context.mock.method(URL, 'createObjectURL', () => 'blob:priority');
  context.mock.method(globalThis, 'fetch', (input: unknown) => {
    const path = String(input);
    started.push(path);
    return path.endsWith('/active') ? active.promise : Promise.resolve(png());
  });
  const first = historyImageUrl('active');
  const normalA = historyImageUrl('normal-a');
  const normalB = historyImageUrl('normal-b');
  const selectedA = historyImageUrl('selected-a', { priority: 'selected' });
  const selectedB = historyImageUrl('selected-b', { priority: 'selected' });
  await setImmediate();
  assert.deepEqual(started, ['/monitor/images/active']);
  active.resolve(png());
  await Promise.all([first, normalA, normalB, selectedA, selectedB]);
  assert.deepEqual(started, [
    '/monitor/images/active',
    '/monitor/images/selected-a',
    '/monitor/images/selected-b',
    '/monitor/images/normal-a',
    '/monitor/images/normal-b',
  ]);
});

void it('honors a queued image promoted to the selected priority before dispatch', async (context) => {
  const active = Promise.withResolvers<Response>();
  const started: string[] = [];
  const promoted: { priority: 'normal' | 'selected' } = { priority: 'normal' };
  context.mock.method(URL, 'createObjectURL', () => 'blob:promoted');
  context.mock.method(globalThis, 'fetch', (input: unknown) => {
    const path = String(input);
    started.push(path);
    return path.endsWith('/active') ? active.promise : Promise.resolve(png());
  });
  const first = historyImageUrl('active');
  const normal = historyImageUrl('normal');
  const selected = historyImageUrl('promoted', promoted);
  await setImmediate();
  promoted.priority = 'selected';
  active.resolve(png());
  await Promise.all([first, normal, selected]);
  assert.deepEqual(started, [
    '/monitor/images/active',
    '/monitor/images/promoted',
    '/monitor/images/normal',
  ]);
});

void it('rejects an already aborted image request before it consumes admission', async (context) => {
  const cancelled = new AbortController();
  const started: string[] = [];
  cancelled.abort(new Error('already obsolete'));
  context.mock.method(URL, 'createObjectURL', () => 'blob:after-aborted');
  context.mock.method(globalThis, 'fetch', (input: unknown) => {
    started.push(String(input));
    return Promise.resolve(png());
  });
  await assert.rejects(
    historyImageUrl('never-started', { signal: cancelled.signal }),
    /already obsolete/u,
  );
  assert.equal(
    await historyImageUrl('fresh-after-aborted'),
    'blob:after-aborted',
  );
  assert.deepEqual(started, ['/monitor/images/fresh-after-aborted']);
});
