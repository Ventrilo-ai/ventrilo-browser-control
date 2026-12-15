import { z } from 'zod';
import { localFileReceiptSchema, type LocalFileReceipt } from './contracts.ts';

export type LocalFileSqlValue = string | number | null | ArrayBuffer;
export interface LocalFileSqlCursor {
  toArray(): Record<string, unknown>[];
}
export interface LocalFileSql {
  exec(query: string, ...bindings: LocalFileSqlValue[]): LocalFileSqlCursor;
}
export interface LocalFileStorage {
  readonly sql: LocalFileSql;
  transactionSync<T>(operation: () => T): T;
}
const receiptRowSchema = z.object({ receipt_json: z.string() });
const scopeSchema = z.string().min(1).max(64);
const maxLocalFileReceipts = 20_000;
function readReceipt(value: unknown): LocalFileReceipt {
  try {
    const row = receiptRowSchema.parse(value);
    const parsed: unknown = JSON.parse(row.receipt_json);
    return localFileReceiptSchema.parse(parsed);
  } catch (cause) {
    throw new Error('Stored local file metadata is invalid.', { cause });
  }
}
/** Retains prior export receipts only for ordinary age and task cleanup. */
export class LocalFileStore {
  readonly #storage: LocalFileStorage;

  /** Erase file metadata in the caller's transaction, including earlier schemas. */
  static clear(storage: LocalFileStorage): void {
    storage.sql.exec('DROP VIEW IF EXISTS local_file_task_storage');
    storage.sql.exec('DROP TABLE IF EXISTS local_file_v1_receipts');
    storage.sql.exec('DROP TABLE IF EXISTS local_file_v1_grants');
  }

  constructor(storage: LocalFileStorage) {
    this.#storage = storage;
    storage.transactionSync(() => {
      const columns = storage.sql
        .exec('PRAGMA table_info(local_file_v1_receipts)')
        .toArray()
        .map((row) => z.object({ name: z.string() }).parse(row).name);
      if (
        columns.length > 0 &&
        !['registered_at', 'scope'].every((name) => columns.includes(name))
      )
        throw new Error(
          'Developer file metadata uses a prelaunch schema. Reset the developer account store before loading this build.',
        );
      storage.sql.exec(`CREATE TABLE IF NOT EXISTS local_file_v1_receipts (
        file_id TEXT PRIMARY KEY, browser TEXT NOT NULL, receipt_json TEXT NOT NULL,
        registered_at INTEGER NOT NULL, scope TEXT NOT NULL
      )`);
      storage.sql.exec('DROP TABLE IF EXISTS local_file_v1_grants');
    });
  }

  /** Forget the receipts of one task. File bytes are the extension's to delete. */
  forgetScope(scope: string): void {
    this.#storage.sql.exec(
      'DELETE FROM local_file_v1_receipts WHERE scope = ?',
      scopeSchema.parse(scope),
    );
  }

  /** Forget the receipts held by one extension profile. */
  forgetBrowser(browser: string): void {
    this.#storage.sql.exec(
      'DELETE FROM local_file_v1_receipts WHERE browser = ?',
      z.uuid().parse(browser),
    );
  }

  /** Forget receipts registered before the retention cutoff. */
  expire(before: number): void {
    this.#storage.sql.exec(
      'DELETE FROM local_file_v1_receipts WHERE registered_at < ?',
      z.int().nonnegative().parse(before),
    );
  }

  /** FIFO-evict oldest receipts beyond the per-account receipt cap. */
  pruneToCap(maxReceipts = maxLocalFileReceipts): void {
    const cap = z.int().nonnegative().parse(maxReceipts);
    const excess =
      z
        .object({ count: z.int().nonnegative() })
        .parse(
          this.#storage.sql
            .exec('SELECT COUNT(*) AS count FROM local_file_v1_receipts')
            .toArray()[0],
        ).count - cap;
    if (excess <= 0) return;
    this.#storage.sql.exec(
      `DELETE FROM local_file_v1_receipts WHERE file_id IN (
        SELECT file_id FROM local_file_v1_receipts
        ORDER BY registered_at ASC, file_id ASC LIMIT ?
      )`,
      excess,
    );
  }

  /** When the oldest kept receipt was registered, or null when none is kept. */
  oldest(): number | null {
    return z
      .object({ at: z.int().nonnegative().nullable() })
      .parse(
        this.#storage.sql
          .exec('SELECT MIN(registered_at) AS at FROM local_file_v1_receipts')
          .toArray()[0],
      ).at;
  }

  find(fileId: string): LocalFileReceipt | null {
    const id = z.uuid().parse(fileId);
    const row = this.#storage.sql
      .exec(
        'SELECT receipt_json FROM local_file_v1_receipts WHERE file_id = ?',
        id,
      )
      .toArray()[0];
    return row === undefined ? null : readReceipt(row);
  }
}
