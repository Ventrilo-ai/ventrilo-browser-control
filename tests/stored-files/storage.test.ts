import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';
import {
  LocalFileStore,
  type LocalFileSqlValue,
  type LocalFileReceipt,
} from '../../src/stored-files/index.ts';

const scope = 'c'.repeat(32);

function fileReceipt(): LocalFileReceipt {
  return {
    file_id: crypto.randomUUID(),
    browser: crypto.randomUUID(),
    file_name: 'legacy.mp4',
    mime_type: 'video/mp4',
    size_bytes: 100,
    sha256: 'a'.repeat(64),
  };
}

function fixture(): {
  database: DatabaseSync;
  store: LocalFileStore;
  reopen: () => LocalFileStore;
} {
  const database = new DatabaseSync(':memory:');
  let transaction = 0;
  const storage = {
    sql: {
      exec(query: string, ...bindings: LocalFileSqlValue[]) {
        const rows = database
          .prepare(query)
          .all(
            ...bindings.map((value) =>
              value instanceof ArrayBuffer ? new Uint8Array(value) : value,
            ),
          );
        return { toArray: () => rows };
      },
    },
    transactionSync<T>(operation: () => T): T {
      const savepoint = `file_test_${String(++transaction)}`;
      database.exec(`SAVEPOINT ${savepoint}`);
      try {
        const result = operation();
        database.exec(`RELEASE ${savepoint}`);
        return result;
      } catch (cause) {
        database.exec(`ROLLBACK TO ${savepoint}`);
        database.exec(`RELEASE ${savepoint}`);
        throw cause;
      }
    },
  };
  const reopen = () => new LocalFileStore(storage);
  return { database, store: reopen(), reopen };
}

void it('forgets receipts by task, by age, and reports the oldest kept', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const receipt = fileReceipt();
  const inTask = { ...receipt, file_id: crypto.randomUUID() };
  const inOtherTask = { ...receipt, file_id: crypto.randomUUID() };
  assert.equal(store.oldest(), null);
  const insert = database.prepare(
    'INSERT INTO local_file_v1_receipts(file_id, browser, receipt_json, registered_at, scope) VALUES (?, ?, ?, ?, ?)',
  );
  for (const [file, owner] of [
    [receipt, scope],
    [inTask, 'a'.repeat(32)],
    [inOtherTask, 'b'.repeat(32)],
  ] as const)
    insert.run(
      file.file_id,
      file.browser,
      JSON.stringify(file),
      Date.now(),
      owner,
    );
  store.forgetScope('a'.repeat(32));
  assert.equal(store.find(inTask.file_id), null);
  assert.deepEqual(store.find(inOtherTask.file_id), inOtherTask);
  assert.deepEqual(store.find(receipt.file_id), receipt);

  database
    .prepare(
      'UPDATE local_file_v1_receipts SET registered_at = 1000 WHERE file_id = ?',
    )
    .run(receipt.file_id);
  assert.equal(store.oldest(), 1000);
  // A receipt registered exactly at the cutoff is kept.
  store.expire(1000);
  assert.deepEqual(store.find(receipt.file_id), receipt);
  store.expire(1001);
  assert.equal(store.find(receipt.file_id), null);
  assert.deepEqual(store.find(inOtherTask.file_id), inOtherTask);

  store.expire(Date.now() + 1);
  assert.equal(store.find(inOtherTask.file_id), null);
  assert.equal(store.oldest(), null);
});

void it('removes retired download grants on upgrade while retaining their file receipts', (context) => {
  const { database, reopen } = fixture();
  context.after(() => {
    database.close();
  });
  const receipt = fileReceipt();
  database.exec(`CREATE TABLE local_file_v1_grants (
    token_hash TEXT PRIMARY KEY, receipt_json TEXT NOT NULL, expires_at INTEGER NOT NULL
  )`);
  database
    .prepare('INSERT INTO local_file_v1_grants VALUES (?, ?, ?)')
    .run('synthetic-token-hash', JSON.stringify(receipt), Date.now() + 60_000);
  database
    .prepare('INSERT INTO local_file_v1_receipts VALUES (?, ?, ?, ?, ?)')
    .run(
      receipt.file_id,
      receipt.browser,
      JSON.stringify(receipt),
      Date.now(),
      scope,
    );
  assert.deepEqual(reopen().find(receipt.file_id), receipt);
  assert.equal(
    database
      .prepare(
        "SELECT name FROM sqlite_schema WHERE name = 'local_file_v1_grants'",
      )
      .get(),
    undefined,
  );
  assert.deepEqual(reopen().find(receipt.file_id), receipt);
});

void it('FIFO-evicts oldest receipts beyond the 20,000-receipt cap', (context) => {
  const { database, store } = fixture();
  context.after(() => {
    database.close();
  });
  const base = fileReceipt();
  database.exec('BEGIN');
  const insert = database.prepare(
    'INSERT INTO local_file_v1_receipts(file_id, browser, receipt_json, registered_at, scope) VALUES (?, ?, ?, ?, ?)',
  );
  for (let i = 1; i <= 20_005; i += 1) {
    const fileId = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    insert.run(
      fileId,
      base.browser,
      JSON.stringify({ ...base, file_id: fileId }),
      1_000 + i,
      scope,
    );
  }
  database.exec('COMMIT');
  store.pruneToCap();
  const countRow = database
    .prepare('SELECT COUNT(*) AS count FROM local_file_v1_receipts')
    .get();
  assert.equal(countRow?.['count'], 20_000);
  // Oldest 5 receipts were evicted; 6th and newest remain.
  assert.equal(store.find('00000000-0000-4000-8000-000000000005'), null);
  assert.notEqual(store.find('00000000-0000-4000-8000-000000000006'), null);
  assert.notEqual(store.find('00000000-0000-4000-8000-000000020005'), null);
});
