import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FileRelay,
  assertFileReceipt,
} from '../../src/browser-bridge/file-relay.ts';
import {
  InFlightMemoryBudget,
  MemoryBudgetExhaustedError,
} from '../../src/browser-bridge/memory-budget.ts';
import { MonitorImageUnavailable } from '../../src/monitor/index.ts';
import type { LocalFileReceipt } from '../../src/stored-files/index.ts';

async function fixture(bytes = new Uint8Array([1, 2, 3])) {
  const receipt: LocalFileReceipt = {
    file_id: '6fea56a9-248b-4e35-a486-e7a2da0a91ce',
    browser: '58468bb5-12f4-4215-bd95-1d34a9844709',
    file_name: 'a file.bin',
    mime_type: 'application/octet-stream',
    size_bytes: bytes.byteLength,
    sha256: Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString(
      'hex',
    ),
  };
  return {
    receipt,
    encoded: {
      ...receipt,
      content_base64: Buffer.from(bytes).toString('base64'),
    },
  };
}

void test('relay verifies local bytes before returning a private streamed response', async () => {
  const { receipt, encoded } = await fixture();
  const relay = new FileRelay(() => Promise.resolve(encoded));
  const response = await relay.serve(receipt);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(
    response.headers.get('Content-Security-Policy'),
    "sandbox; default-src 'none'",
  );
  assert.equal(response.headers.get('Content-Length'), '3');
  assert.match(
    response.headers.get('Content-Disposition') ?? '',
    /inline; filename\*=UTF-8''a%20file.bin/u,
  );
  assert.deepEqual(
    new Uint8Array(await response.arrayBuffer()),
    new Uint8Array(Buffer.from(encoded.content_base64, 'base64')),
  );
});

void test('wrong profile, receipt, byte count, encoding and checksum never publish a successful response', async (context) => {
  context.mock.method(console, 'error', () => undefined);
  const { receipt, encoded } = await fixture();
  for (const altered of [
    { ...encoded, browser: crypto.randomUUID() },
    { ...encoded, file_id: crypto.randomUUID() },
    { ...encoded, file_name: 'different.bin' },
    { ...encoded, content_base64: 'AQI=' },
    { ...encoded, content_base64: 'AQID\n' },
    { ...encoded, content_base64: 'BAUG' },
  ]) {
    const response = await new FileRelay(() => Promise.resolve(altered)).serve(
      receipt,
    );
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('Content-Disposition'), null);
  }
});

void test('distinguishes missing bytes from an offline owner and releases the slot', async () => {
  const { receipt, encoded } = await fixture();
  const missing = Promise.withResolvers<unknown>();
  let count = 0;
  const relay = new FileRelay(() => {
    count++;
    if (count === 1) return missing.promise;
    if (count === 2)
      return Promise.reject(new MonitorImageUnavailable('offline'));
    return Promise.resolve(encoded);
  });
  const first = relay.serve(receipt);
  const second = relay.serve(receipt);
  const third = relay.serve(receipt);
  missing.reject(new MonitorImageUnavailable('missing'));

  const absent = await first;
  assert.equal(absent.status, 404);
  assert.equal(absent.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(await absent.json(), { imageError: 'missing' });
  const offline = await second;
  assert.equal(offline.status, 503);
  assert.equal(offline.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(await offline.json(), { imageError: 'offline' });
  assert.equal((await (await third).arrayBuffer()).byteLength, 3);
});

void test('concurrent screenshot pulls queue and cancel releases the active whole-file slot', async () => {
  const { receipt, encoded } = await fixture(new Uint8Array(100_000));
  let pulls = 0;
  const relay = new FileRelay(() => {
    pulls++;
    return Promise.resolve(encoded);
  });
  const first = await relay.serve(receipt);
  const second = relay.serve(receipt);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(pulls, 1);
  await first.body?.cancel();
  const resumed = await second;
  assert.equal(pulls, 2);
  assert.equal(resumed.status, 200);
  await resumed.arrayBuffer();
});

void test('failed local pulls release the slot and queue has a finite admission budget', async (context) => {
  context.mock.method(console, 'error', () => undefined);
  const { receipt, encoded } = await fixture(new Uint8Array(100_000));
  const broken = new FileRelay(() =>
    Promise.reject(new Error('Extension offline')),
  );
  assert.equal((await broken.serve(receipt)).status, 502);
  assert.equal((await broken.serve(receipt)).status, 502);
  const relay = new FileRelay(() => Promise.resolve(encoded));
  const first = await relay.serve(receipt);
  const pending = Array.from({ length: 8 }, () => relay.serve(receipt));
  assert.equal((await relay.serve(receipt)).status, 409);
  await first.body?.cancel();
  for (const item of pending) await (await item).body?.cancel();
});

void test('queued pulls and unread streams expire without retaining the account slot', async (context) => {
  const { receipt, encoded } = await fixture(new Uint8Array(100_000));
  const relay = new FileRelay(() => Promise.resolve(encoded));
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const active = await relay.serve(receipt);
  const waiting = relay.serve(receipt);
  context.mock.timers.tick(30_001);
  assert.equal((await waiting).status, 409);
  context.mock.timers.tick(30_000);
  await assert.rejects(active.arrayBuffer(), /deadline exceeded/u);
  const next = await relay.serve(receipt);
  assert.equal(next.status, 200);
  await next.body?.cancel();
});

void test('file identity rejects cross-producer shadowing in either registration order', async () => {
  const { receipt } = await fixture();
  const screenshot = {
    ...receipt,
    file_name: 'screenshot.png',
    mime_type: 'image/png',
  };
  const video = {
    ...receipt,
    browser: crypto.randomUUID(),
    file_name: 'video.mp4',
    mime_type: 'video/mp4',
  };
  assert.throws(() => {
    assertFileReceipt(video, screenshot);
  }, /exact receipt/u);
  assert.throws(() => {
    assertFileReceipt(screenshot, video);
  }, /exact receipt/u);
  assert.doesNotThrow(() => {
    assertFileReceipt({ ...screenshot }, screenshot);
  });
});

void test('cancelled queued reads are removed before a physical pull, while an active pull drains', async () => {
  const { receipt, encoded } = await fixture(new Uint8Array(100_000));
  const activePull = Promise.withResolvers<unknown>();
  const activeController = new AbortController();
  const obsoleteController = new AbortController();
  const pulls: string[] = [];
  const relay = new FileRelay((file) => {
    pulls.push(file.file_name);
    return pulls.length === 1
      ? activePull.promise
      : Promise.resolve({ ...encoded, ...file });
  });
  const active = relay.serve(
    { ...receipt, file_name: 'active' },
    activeController.signal,
  );
  const obsolete = relay.serve(
    { ...receipt, file_name: 'obsolete' },
    obsoleteController.signal,
  );
  const current = relay.serve({ ...receipt, file_name: 'current' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(pulls, ['active']);
  activeController.abort();
  obsoleteController.abort();
  assert.equal((await obsolete).status, 499);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(pulls, ['active']);
  activePull.resolve({ ...encoded, file_name: 'active' });
  assert.equal((await active).status, 499);
  const response = await current;
  assert.equal(response.status, 200);
  assert.deepEqual(pulls, ['active', 'current']);
  await response.body?.cancel();
});

void test('the relay rechecks an erased receipt before dispatch and before delivering bytes', async () => {
  const { receipt, encoded } = await fixture();
  const started = Promise.withResolvers<undefined>();
  const bytes = Promise.withResolvers<unknown>();
  const reads: string[] = [];
  const relay = new FileRelay((file) => {
    reads.push(file.file_name);
    if (file.file_name === receipt.file_name) {
      started.resolve(undefined);
      return bytes.promise;
    }
    return Promise.resolve({ ...encoded, ...file });
  });
  let erased = false;
  const problem = () => (erased ? 'receipt-unavailable' : null);
  const active = relay.serve(receipt, undefined, problem);
  await started.promise;
  const queued = relay.serve(
    { ...receipt, file_name: 'another screenshot from the erased task' },
    undefined,
    problem,
  );
  const unaffected = relay.serve({ ...receipt, file_name: 'another task' });

  erased = true;
  bytes.resolve(encoded);
  for (const response of [await active, await queued]) {
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), {
      imageError: 'receipt-unavailable',
    });
  }
  assert.equal((await unaffected).status, 200);
  assert.deepEqual(reads, [receipt.file_name, 'another task']);
  await (await unaffected).arrayBuffer();
});

void test('already cancelled reads and cancellation during delivery never dispatch obsolete extra pulls', async () => {
  const { receipt, encoded } = await fixture(new Uint8Array(100_000));
  let pulls = 0;
  const relay = new FileRelay(() => {
    pulls++;
    return Promise.resolve(encoded);
  });
  const cancelled = new AbortController();
  cancelled.abort();
  assert.equal((await relay.serve(receipt, cancelled.signal)).status, 499);
  assert.equal(pulls, 0);
  const delivery = new AbortController();
  const response = await relay.serve(receipt, delivery.signal);
  const next = relay.serve(receipt);
  delivery.abort(new Error('Viewer left'));
  await assert.rejects(response.arrayBuffer(), /Viewer left/u);
  const resumed = await next;
  assert.equal(pulls, 2);
  await resumed.body?.cancel();
});

void test('cancellation after admission but before dispatch releases the reserved slot', async () => {
  const { receipt, encoded } = await fixture();
  let pulls = 0;
  const relay = new FileRelay(() => {
    pulls++;
    return Promise.resolve(encoded);
  });
  const controller = new AbortController();
  const cancelled = relay.serve(receipt, controller.signal);
  controller.abort();
  assert.equal((await cancelled).status, 499);
  assert.equal(pulls, 0);
  const response = await relay.serve(receipt);
  assert.equal(pulls, 1);
  await response.arrayBuffer();
});

void test('relay rejects with 503 when shared DO memory budget is exhausted, maps pull memory exhaustion to 503, and releases bytes on completion', async () => {
  const { receipt, encoded } = await fixture(new Uint8Array(1_024));
  const budget = new InFlightMemoryBudget(1_500);
  const lease = budget.reserve(1_000);
  assert.ok(lease !== null);
  let pulls = 0;
  const relay = new FileRelay(() => {
    pulls += 1;
    return Promise.resolve(encoded);
  }, budget);
  const rejected = await relay.serve(receipt);
  assert.equal(rejected.status, 503);
  assert.equal(rejected.headers.get('Retry-After'), '5');
  assert.equal(pulls, 0);
  assert.equal(budget.usedBytes(), 1_000);

  assert.equal(budget.reserve(-1), null);
  assert.equal(budget.reserve(1.5), null);
  assert.equal(budget.reserve(Number.NaN), null);
  assert.equal(budget.usedBytes(), 1_000);
  assert.equal(lease.grow(-1), false);
  assert.equal(lease.grow(1.5), false);
  assert.equal(lease.grow(Number.NaN), false);
  assert.equal(lease.grow(Number.POSITIVE_INFINITY), false);
  assert.equal(lease.grow(501), false);
  assert.equal(budget.usedBytes(), 1_000);
  assert.equal(lease.grow(200), true);
  assert.equal(budget.usedBytes(), 1_200);

  // Double-release on the lease is an idempotent no-op, and grow() fails after release.
  lease.release();
  lease.release();
  assert.equal(budget.usedBytes(), 0);
  assert.equal(lease.grow(0), false);
  assert.equal(lease.grow(1), false);
  assert.equal(budget.usedBytes(), 0);
  const ok = await relay.serve(receipt);
  assert.equal(ok.status, 200);
  assert.equal(budget.usedBytes(), 1_024);
  await ok.arrayBuffer();
  assert.equal(budget.usedBytes(), 0);

  // If the underlying read_file command overflows memory mid-transfer, FileRelay maps it to 503 + Retry-After.
  const overflowingRelay = new FileRelay(
    () => Promise.reject(new MemoryBudgetExhaustedError()),
    budget,
  );
  const overflowed = await overflowingRelay.serve(receipt);
  assert.equal(overflowed.status, 503);
  assert.equal(overflowed.headers.get('Retry-After'), '5');
  assert.equal(budget.usedBytes(), 0);
});
