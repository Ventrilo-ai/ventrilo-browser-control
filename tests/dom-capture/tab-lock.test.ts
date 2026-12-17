import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  createTabLocks,
  TabBusy,
} from '../../extension/dom-capture/tab-lock.ts';

const soon = (): number => Date.now() + 1_000;
const turn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

void it('refuses an agent operation that overlaps another agent operation', async () => {
  const locks = createTabLocks();
  const release = await locks.acquire(1, 'agent', soon());
  await assert.rejects(locks.acquire(1, 'agent', soon()), TabBusy);
  release();
  (await locks.acquire(1, 'agent', soon()))();
});

void it('lets different tabs proceed together', async () => {
  const locks = createTabLocks();
  const first = await locks.acquire(1, 'agent', soon());
  const second = await locks.acquire(2, 'monitor', soon());
  first();
  second();
});

void it('makes a monitor capture wait for the operation holding its tab', async () => {
  const locks = createTabLocks();
  const release = await locks.acquire(1, 'agent', soon());
  let held = false;
  const waiting = locks.acquire(1, 'monitor', soon()).then((done) => {
    held = true;
    return done;
  });
  await turn();
  assert.equal(held, false);
  release();
  (await waiting)();
  assert.equal(held, true);
});

void it('makes an agent operation wait for a monitor capture', async () => {
  const locks = createTabLocks();
  const release = await locks.acquire(1, 'monitor', soon());
  let held = false;
  const waiting = locks.acquire(1, 'agent', soon()).then((done) => {
    held = true;
    return done;
  });
  await turn();
  assert.equal(held, false);
  await assert.rejects(locks.acquire(1, 'agent', Date.now() + 20), TabBusy);
  release();
  (await waiting)();
  assert.equal(held, true);
});

void it('ignores a release repeated after another operation took the tab', async () => {
  const locks = createTabLocks();
  const first = await locks.acquire(1, 'agent', soon());
  first();
  const second = await locks.acquire(1, 'agent', soon());
  first();
  await assert.rejects(locks.acquire(1, 'agent', soon()), TabBusy);
  second();
});

void it('lets only one waiting agent operation take a released tab', async () => {
  const locks = createTabLocks();
  const release = await locks.acquire(1, 'monitor', soon());
  const first = locks.acquire(1, 'agent', soon());
  const second = locks.acquire(1, 'agent', soon());
  release();
  const outcomes = await Promise.allSettled([first, second]);
  assert.equal(outcomes[0].status, 'fulfilled');
  assert.equal(outcomes[1].status, 'rejected');
  assert.ok(outcomes[1].reason instanceof TabBusy);
  outcomes[0].value();
});

void it('stops waiting at the deadline', async () => {
  const locks = createTabLocks();
  const release = await locks.acquire(1, 'agent', soon());
  await assert.rejects(locks.acquire(1, 'monitor', Date.now() + 20), TabBusy);
  release();
  (await locks.acquire(1, 'monitor', soon()))();
});

void it('cancels a waiting command without releasing another operation’s tab hold', async () => {
  const locks = createTabLocks();
  const release = await locks.acquire(1, 'monitor', soon());
  const connection = new AbortController();
  const removed = new Error('Browser removed.');
  const waiting = locks.acquire(1, 'agent', soon(), connection.signal);
  connection.abort(removed);
  await assert.rejects(waiting, removed);
  await assert.rejects(locks.acquire(1, 'agent', Date.now() + 10), TabBusy);
  release();
  (await locks.acquire(1, 'agent', soon()))();
});

void it('withdraws the yield request if the waiting agent disconnects', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const locks = createTabLocks();
  const connection = new AbortController();
  const release = await locks.acquire(1, 'monitor', soon(), undefined, () => {
    assert.fail('no agent is waiting');
  });
  const waiting = locks.acquire(
    1,
    'agent',
    Date.now() + 5000,
    connection.signal,
  );
  connection.abort(new Error('disconnected'));
  await assert.rejects(waiting, /disconnected/);
  t.mock.timers.tick(5000);
  release();
});
