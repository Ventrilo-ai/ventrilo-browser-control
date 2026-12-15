import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createMonitorCaptures } from '../../extension/monitor-captures.ts';

const turn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });
function recorder(ran: string[], name: string): () => Promise<void> {
  return () => {
    ran.push(name);
    return Promise.resolve();
  };
}
function held(
  ran: string[],
  name: string,
  passed: Promise<unknown>,
): () => Promise<void> {
  return async () => {
    ran.push(name);
    await passed;
  };
}

void it('runs every admitted capture even when later requests follow', async () => {
  const captures = createMonitorCaptures(16);
  const ran: string[] = [];
  assert.equal(captures.admit(1, recorder(ran, '1:open')), true);
  assert.equal(captures.admit(1, recorder(ran, '1:read')), true);
  assert.equal(captures.admit(2, recorder(ran, '2:open')), true);
  assert.equal(captures.admit(2, recorder(ran, '2:read')), true);
  await captures.settle([1, 2], 1_000);
  assert.deepEqual(ran.toSorted(), ['1:open', '1:read', '2:open', '2:read']);
});

void it('captures one tab in admission order and other tabs alongside', async () => {
  const captures = createMonitorCaptures(16);
  const ran: string[] = [];
  const first = Promise.withResolvers<undefined>();
  captures.admit(1, held(ran, '1:first', first.promise));
  captures.admit(1, recorder(ran, '1:second'));
  captures.admit(2, recorder(ran, '2:first'));
  await turn();
  assert.deepEqual(ran, ['1:first', '2:first']);
  first.resolve(undefined);
  await captures.settle([1], 1_000);
  assert.deepEqual(ran, ['1:first', '2:first', '1:second']);
});

void it('keeps capturing a tab after one of its captures rejects', async (t) => {
  const logged = t.mock.method(console, 'error', () => undefined);
  const captures = createMonitorCaptures(16);
  const ran: string[] = [];
  captures.admit(1, () => Promise.reject(new Error('recorder broke')));
  captures.admit(1, recorder(ran, '1:after'));
  await captures.settle([1], 1_000);
  assert.deepEqual(ran, ['1:after']);
  assert.equal(logged.mock.callCount(), 1);
});

void it('refuses captures beyond its limit until one finishes', async () => {
  const captures = createMonitorCaptures(2);
  const ran: string[] = [];
  const gate = Promise.withResolvers<undefined>();
  assert.equal(captures.admit(1, held(ran, '1', gate.promise)), true);
  assert.equal(captures.admit(2, held(ran, '2', gate.promise)), true);
  assert.equal(captures.admit(3, recorder(ran, '3:refused')), false);
  gate.resolve(undefined);
  await captures.settle([1, 2, 3], 1_000);
  assert.deepEqual(ran, ['1', '2']);
  assert.equal(captures.admit(3, recorder(ran, '3')), true);
  await captures.settle([3], 1_000);
  assert.deepEqual(ran, ['1', '2', '3']);
});

void it('settles only the named tabs, bounded by its wait', async () => {
  const captures = createMonitorCaptures(16);
  const ran: string[] = [];
  const gate = Promise.withResolvers<undefined>();
  const idle = performance.now();
  await captures.settle([1], 1_000);
  assert.ok(performance.now() - idle < 500);
  captures.admit(1, held(ran, '1', gate.promise));
  const other = performance.now();
  await captures.settle([2], 1_000);
  assert.ok(performance.now() - other < 500);
  const bounded = performance.now();
  await captures.settle([1], 20);
  assert.ok(performance.now() - bounded < 500);
  gate.resolve(undefined);
  await captures.settle([1], 1_000);
  assert.deepEqual(ran, ['1']);
});
