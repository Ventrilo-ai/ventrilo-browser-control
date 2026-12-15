import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  sweepLocalFiles,
  type RetainedFiles,
} from '../../extension/file-retention.ts';
import { retentionMs } from '../../src/monitor/index.ts';

const minute = 60_000;
const now = 100 * 24 * 60 * minute;
const expired = '01a1c77a-1ea1-7411-ad9c-fe4a493153c1';
const forgotten = '01a1c77a-1ea1-7411-ad9c-fe4a493153c2';
const recorded = '01a1c77a-1ea1-7411-ad9c-fe4a493153c3';
const fresh = '01a1c77a-1ea1-7411-ad9c-fe4a493153c4';
const owner = 'account-a';
type Held = Map<string, { stored_at: number; owner: string }>;
function listed(held: Held) {
  return [...held].map(([file_id, tenure]) => ({ file_id, ...tenure }));
}

function files(): { held: Held; store: RetainedFiles } {
  const held: Held = new Map([
    [expired, { stored_at: now - retentionMs - 1, owner }],
    [forgotten, { stored_at: now - 60 * minute, owner }],
    [recorded, { stored_at: now - 11 * minute, owner }],
    [fresh, { stored_at: now - 9 * minute, owner }],
  ]);
  return {
    held,
    store: {
      list: () => Promise.resolve(listed(held)),
      remove(fileIds) {
        for (const id of fileIds) held.delete(id);
        return Promise.resolve();
      },
    },
  };
}

void it('deletes files past retention and those the account forgot, and asks about neither expired nor just-stored files', async () => {
  const { held, store } = files();
  const asked: (readonly string[])[] = [];
  await sweepLocalFiles(store, now, {
    owner,
    limit: 1000,
    forgotten(fileIds) {
      asked.push(fileIds);
      return Promise.resolve([forgotten]);
    },
  });
  assert.deepEqual(asked, [[forgotten, recorded]]);
  assert.deepEqual([...held.keys()], [recorded, fresh]);
});

void it('applies only the age limit when no account connection can answer', async () => {
  const { held, store } = files();
  await sweepLocalFiles(store, now, null);
  assert.deepEqual([...held.keys()], [forgotten, recorded, fresh]);
});

void it('keeps a file exactly at the retention boundary and one the account still records', async () => {
  const { held, store } = files();
  held.set(expired, { stored_at: now - retentionMs, owner });
  await sweepLocalFiles(store, now, {
    owner,
    limit: 1000,
    forgotten: () => Promise.resolve([]),
  });
  assert.equal(held.size, 4);
});

void it('deletes nothing the account did not name when its answer fails or names another file', async () => {
  const failing = files();
  await assert.rejects(
    sweepLocalFiles(failing.store, now, {
      owner,
      limit: 1000,
      forgotten: () => Promise.reject(new Error('offline')),
    }),
    /offline/u,
  );
  // The age limit had already applied; the unanswered files all remain.
  assert.deepEqual([...failing.held.keys()], [forgotten, recorded, fresh]);

  const foreign = files();
  await assert.rejects(
    sweepLocalFiles(foreign.store, now, {
      owner,
      limit: 1000,
      forgotten: () => Promise.resolve([fresh]),
    }),
    /did not ask about/u,
  );
  assert.deepEqual([...foreign.held.keys()], [forgotten, recorded, fresh]);
});

void it('asks about at most 1,000 files at a time and covers all of them', async () => {
  const held: Held = new Map();
  for (let index = 0; index < 2500; index += 1)
    held.set(`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, {
      stored_at: now - 60 * minute,
      owner,
    });
  const sizes: number[] = [];
  await sweepLocalFiles(
    {
      list: () => Promise.resolve(listed(held)),
      remove(fileIds) {
        for (const id of fileIds) held.delete(id);
        return Promise.resolve();
      },
    },
    now,
    {
      owner,
      limit: 1000,
      forgotten(fileIds) {
        sizes.push(fileIds.length);
        return Promise.resolve(fileIds);
      },
    },
  );
  assert.deepEqual(sizes, [1000, 1000, 500]);
  assert.equal(held.size, 0);
});

void it('never asks one account about files stored under another', async () => {
  const { held, store } = files();
  const asked: (readonly string[])[] = [];
  // A different account has no record of any of them and would name them all.
  await sweepLocalFiles(store, now, {
    owner: 'account-b',
    limit: 1000,
    forgotten(fileIds) {
      asked.push(fileIds);
      return Promise.resolve(fileIds);
    },
  });
  assert.deepEqual(asked, []);
  assert.deepEqual([...held.keys()], [forgotten, recorded, fresh]);
});
