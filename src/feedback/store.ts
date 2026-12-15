import type { SqlStorageValue } from '@cloudflare/workers-types/index.ts';
import type { FeedbackKind, FeedbackResult } from './index.ts';

interface FeedbackStorage {
  readonly sql: {
    exec(
      query: string,
      ...bindings: SqlStorageValue[]
    ): { toArray(): readonly object[] };
  };
  transactionSync<T>(operation: () => T): T;
}

const minuteMs = 60_000;
const submissionsPerMinute = 5;
const windowMs = 30 * 24 * 60 * 60 * 1000;
const submissionsPerAccountWindow = 50;
// Leave room for erasure fences even when report text fills the inbox.
const inboxCapacity = 10_000;

/** The same transaction boundary admits submissions and fences erased accounts. */
export class FeedbackStore {
  readonly #storage: FeedbackStorage;

  constructor(storage: FeedbackStorage) {
    this.#storage = storage;
    storage.transactionSync(() => {
      storage.sql.exec(`CREATE TABLE IF NOT EXISTS feedback_submissions (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL,
        submitted_at INTEGER NOT NULL, text TEXT NOT NULL
      )`);
      storage.sql.exec(`CREATE INDEX IF NOT EXISTS feedback_by_owner_time
        ON feedback_submissions (owner, submitted_at)`);
      storage.sql.exec(`CREATE INDEX IF NOT EXISTS feedback_by_time
        ON feedback_submissions (submitted_at)`);
      storage.sql.exec(`CREATE TABLE IF NOT EXISTS feedback_erased_accounts (
        owner TEXT PRIMARY KEY
      )`);
    });
  }

  submit(
    owner: string,
    kind: FeedbackKind,
    text: string,
    now: number,
  ): FeedbackResult {
    const { sql } = this.#storage;
    return this.#storage.transactionSync(() => {
      if (
        sql
          .exec('SELECT 1 FROM feedback_erased_accounts WHERE owner = ?', owner)
          .toArray().length > 0
      )
        return { status: 'account-deleted' };
      const recent = sql.exec(
        `SELECT 1 FROM feedback_submissions WHERE owner = ? AND submitted_at > ? LIMIT 1 OFFSET ?`,
        owner,
        now - minuteMs,
        submissionsPerMinute - 1,
      );
      if (recent.toArray().length > 0) return { status: 'rate-limited' };
      const windowCount = sql.exec(
        `SELECT 1 FROM feedback_submissions WHERE owner = ? AND submitted_at > ? LIMIT 1 OFFSET ?`,
        owner,
        now - windowMs,
        submissionsPerAccountWindow - 1,
      );
      if (windowCount.toArray().length > 0) return { status: 'rate-limited' };
      const full = sql.exec(
        'SELECT 1 FROM feedback_submissions LIMIT 1 OFFSET ?',
        inboxCapacity - 1,
      );
      if (full.toArray().length > 0) return { status: 'feedback-full' };
      const submission_id = crypto.randomUUID();
      sql.exec(
        `INSERT INTO feedback_submissions (id, owner, kind, submitted_at, text)
         VALUES (?, ?, ?, ?, ?)`,
        submission_id,
        owner,
        kind,
        now,
        text,
      );
      return { status: 'submitted', submission_id };
    });
  }

  erase(owner: string): void {
    const { sql } = this.#storage;
    this.#storage.transactionSync(() => {
      sql.exec('DELETE FROM feedback_submissions WHERE owner = ?', owner);
      sql.exec(
        'INSERT OR IGNORE INTO feedback_erased_accounts (owner) VALUES (?)',
        owner,
      );
    });
  }

  expire(cutoff: number): void {
    this.#storage.sql.exec(
      'DELETE FROM feedback_submissions WHERE submitted_at <= ?',
      cutoff,
    );
  }
}
