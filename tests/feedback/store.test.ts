import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { SqlStorageValue } from '@cloudflare/workers-types/index.ts';
import { FeedbackStore } from '../../src/feedback/store.ts';

function storage(database: DatabaseSync) {
  return {
    sql: {
      exec(query: string, ...bindings: SqlStorageValue[]) {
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
      database.exec('BEGIN');
      try {
        const result = operation();
        database.exec('COMMIT');
        return result;
      } catch (cause) {
        database.exec('ROLLBACK');
        throw cause;
      }
    },
  };
}

void test('the inbox shares a rolling limit across report kinds and preserves other accounts on erasure', (context) => {
  const database = new DatabaseSync(':memory:');
  context.after(() => {
    database.close();
  });
  const inbox = new FeedbackStore(storage(database));
  const now = 100_000;
  for (let index = 0; index < 5; index++) {
    const kind = index % 2 === 0 ? 'bug_report' : 'feature_request';
    assert.equal(
      inbox.submit('alice', kind, 'Feedback text', now + index).status,
      'submitted',
    );
  }
  assert.equal(
    inbox.submit('alice', 'bug_report', 'Sixth submission', now + 59_999)
      .status,
    'rate-limited',
  );
  assert.equal(
    inbox.submit('alice', 'bug_report', 'After the cutoff', now + 60_000)
      .status,
    'submitted',
  );
  const bob = inbox.submit(
    'bob',
    'feature_request',
    'Bob feedback',
    now + 60_000,
  );
  assert.equal(bob.status, 'submitted');
  inbox.erase('alice');
  inbox.erase('alice');

  const reopened = new FeedbackStore(storage(database));
  assert.equal(
    reopened.submit('alice', 'feature_request', 'Late submission', now + 60_000)
      .status,
    'account-deleted',
  );
  assert.deepEqual(
    database
      .prepare('SELECT id, kind, submitted_at, text FROM feedback_submissions')
      .all()
      .map((row) => ({ ...row })),
    [
      {
        id: bob.submission_id,
        kind: 'feature_request',
        submitted_at: now + 60_000,
        text: 'Bob feedback',
      },
    ],
  );
});

void test('expiry removes old text while keeping near-boundary submissions and erasure fences', (context) => {
  const database = new DatabaseSync(':memory:');
  context.after(() => {
    database.close();
  });
  const inbox = new FeedbackStore(storage(database));
  inbox.erase('removed');
  assert.equal(
    inbox.submit('alice', 'bug_report', 'Old feedback', 500).status,
    'submitted',
  );
  assert.equal(
    inbox.submit('bob', 'feature_request', 'Current feedback', 501).status,
    'submitted',
  );
  inbox.expire(500);
  assert.deepEqual(
    database
      .prepare('SELECT text FROM feedback_submissions')
      .all()
      .map((row) => row['text']),
    ['Current feedback'],
  );
  inbox.expire(501);
  assert.equal(
    database.prepare('SELECT text FROM feedback_submissions').all().length,
    0,
  );
  assert.equal(
    inbox.submit('removed', 'bug_report', 'Late submission', 502).status,
    'account-deleted',
  );
});

void test('a full feedback inbox leaves room to erase accounts', (context) => {
  const database = new DatabaseSync(':memory:');
  context.after(() => {
    database.close();
  });
  const inbox = new FeedbackStore(storage(database));
  database.exec(`WITH RECURSIVE rows(index_id) AS (
      VALUES(1) UNION ALL SELECT index_id + 1 FROM rows WHERE index_id < 10000
    )
    INSERT INTO feedback_submissions (id, owner, kind, submitted_at, text)
    SELECT index_id, 'existing-account', 'bug_report', 100, 'Feedback' FROM rows`);
  assert.equal(
    inbox.submit('other', 'bug_report', 'Over capacity', 101).status,
    'feedback-full',
  );
  inbox.erase('removed');
  inbox.expire(100);
  assert.equal(
    inbox.submit('removed', 'bug_report', 'Late feedback', 102).status,
    'account-deleted',
  );
  assert.equal(
    inbox.submit('other', 'bug_report', 'Available again', 102).status,
    'submitted',
  );
});

void test('caps each account at 50 submissions per rolling 30-day window without blocking other accounts', (context) => {
  const database = new DatabaseSync(':memory:');
  context.after(() => {
    database.close();
  });
  const inbox = new FeedbackStore(storage(database));
  const start = 10_000_000;
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
  for (let index = 0; index < 50; index++) {
    // Space submissions across separate minutes so the per-minute limit does not trip.
    const submittedAt = start + index * 60_001;
    assert.equal(
      inbox.submit(
        'alice',
        'bug_report',
        `Report ${String(index)}`,
        submittedAt,
      ).status,
      'submitted',
    );
  }
  const justAfterFiftieth = start + 50 * 60_001;
  assert.equal(
    inbox.submit('alice', 'feature_request', 'Fifty-first', justAfterFiftieth)
      .status,
    'rate-limited',
  );
  // Another account can still submit normally.
  assert.equal(
    inbox.submit('bob', 'bug_report', 'Bob report', justAfterFiftieth).status,
    'submitted',
  );
  // Once the first submission falls outside the 30-day window, alice can submit again.
  assert.equal(
    inbox.submit('alice', 'bug_report', 'After 30 days', start + thirtyDaysMs)
      .status,
    'submitted',
  );
});
