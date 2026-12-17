import assert from 'node:assert/strict';
import { it } from 'node:test';

import { monitorQueue } from '../../extension/dom-capture/monitor-queue.ts';

const expired = (): Error => new Error('expired');
const soon = (): number => Date.now() + 2_000;

void it('hands the first free slot to the oldest waiting capture', async () => {
  const run = monitorQueue(4, expired);
  const gates = Array.from({ length: 6 }, () =>
    Promise.withResolvers<undefined>(),
  );
  const started: number[] = [];
  const jobs: Promise<undefined>[] = [];
  for (const [i, gate] of gates.entries()) {
    jobs.push(
      run(soon(), undefined, () => {
        started.push(i);
        return gate.promise;
      }),
    );
  }
  assert.deepEqual(started, [0, 1, 2, 3]);
  gates.at(2)?.resolve(undefined);
  await jobs.at(2);
  assert.deepEqual(started, [0, 1, 2, 3, 4]);
  gates.at(4)?.resolve(undefined);
  await jobs.at(4);
  assert.deepEqual(started, [0, 1, 2, 3, 4, 5]);
  for (const gate of gates) gate.resolve(undefined);
  await Promise.all(jobs);
});

void it('skips cancelled and expired draws and releases the slot on failure', async () => {
  const draw = monitorQueue(1, expired);
  const gate = Promise.withResolvers<undefined>();
  const first = draw(soon(), undefined, () => gate.promise);
  const controller = new AbortController();
  const skipped = (): Promise<never> => assert.fail('unexpected draw');
  const cancelled = draw(soon(), controller.signal, skipped);
  controller.abort(new Error('disconnected'));
  await assert.rejects(cancelled, /disconnected/);
  await assert.rejects(draw(Date.now() + 10, undefined, skipped), /expired/);
  const last = draw(soon(), undefined, () => Promise.resolve('ok'));
  gate.reject(new Error('failed'));
  await assert.rejects(first, /failed/);
  assert.equal(await last, 'ok');
});
