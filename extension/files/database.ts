import { z } from 'zod';
import {
  localFileReceiptSchema,
  minLocalStorageLimitBytes,
  type LocalFileReceipt,
} from '../../src/stored-files/contracts.ts';

export interface LocalFileRecord {
  readonly receipt: LocalFileReceipt;
  readonly blob: Blob;
  readonly stored_at: number;
  readonly owner: string;
}

/** Metadata read from the file index without loading its Blob. */
export interface LocalFileTenure {
  readonly file_id: string;
  /** When the bytes were committed here; retention counts from it. */
  readonly stored_at: number;
  /** An opaque name for the account the file was stored under. */
  readonly owner: string;
}

/** The local file contract: a change must commit before it acknowledges. */
export interface LocalFileStorage {
  add(record: LocalFileRecord, deadline: number): Promise<void>;
  get(fileId: string, deadline: number): Promise<unknown>;
  /** Every stored file's tenure, without reading any bytes. */
  list(deadline: number): Promise<unknown>;
  usage(owner: string, deadline: number): Promise<unknown>;
  setLimit(
    owner: string,
    limitBytes: number,
    deadline: number,
  ): Promise<unknown>;
  remove(
    fileIds: readonly string[],
    deadline: number,
    owner?: string,
  ): Promise<void>;
}

const databaseName = 'ventrilo-files';
const storeName = 'files';
const metadataIndex = 'metadata';
const budgetStore = 'budget';
const budgetKey = 'profile';
const defaultLimitBytes = 10_000_000_000;
// Tolerate future additive fields in the IndexedDB budget store on rollback.
const storageBudgetSchema = z.looseObject({
  size_bytes: z.int().nonnegative(),
  limit_bytes: z.int().positive(),
});

function effectiveStorageLimit(limitBytes: number): number {
  return Math.max(limitBytes, minLocalStorageLimitBytes);
}
const fileMetadataSchema = z.object({
  owner: z.string().min(1).max(128),
  receipt: z.object({ size_bytes: localFileReceiptSchema.shape.size_bytes }),
});

export class LocalStorageFullError extends Error {
  readonly source: 'limit' | 'disk';

  constructor(source: 'limit' | 'disk', cause?: DOMException) {
    super(
      source === 'limit'
        ? 'This write exceeds the local file storage limit.'
        : 'Chrome reported that the device is out of storage space.',
      { cause },
    );
    this.source = source;
  }
}

function storageError(cause: DOMException | null, message: string): Error {
  return cause?.name === 'QuotaExceededError'
    ? new LocalStorageFullError('disk', cause)
    : new Error(message, { cause });
}

interface CachedDatabase {
  readonly promise: Promise<IDBDatabase>;
  readonly state: { closed: boolean };
}

let cachedDatabase: CachedDatabase | null = null;

/** Close and drop any cached IndexedDB handle (used by tests and explicit resets). */
export function resetCachedFileDatabase(): void {
  const current = cachedDatabase;
  cachedDatabase = null;
  if (current === null) return;
  current.state.closed = true;
  void current.promise.then(
    (database) => {
      database.close();
    },
    () => undefined,
  );
}

function openNewDatabase(state: { closed: boolean }): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 4);
    let upgradeError: Error | undefined;
    let settled = false;
    const clear = (): void => {
      state.closed = true;
      if (cachedDatabase?.state === state) cachedDatabase = null;
    };
    request.onupgradeneeded = (event) => {
      // No customer data predates version 3. Preserve older developer databases
      // until their owner explicitly resets them rather than guessing owners.
      const transaction = request.transaction;
      if (transaction === null) return;
      if (event.oldVersion !== 0 && event.oldVersion !== 3) {
        upgradeError = new Error(
          "Reset this developer extension's local file database before using this build.",
        );
        transaction.abort();
        return;
      }
      const budget = request.result.createObjectStore(budgetStore);
      if (event.oldVersion === 0) {
        const files = request.result.createObjectStore(storeName, {
          keyPath: 'receipt.file_id',
        });
        files.createIndex(metadataIndex, ['owner', 'stored_at']);
        budget.add(
          { size_bytes: 0, limit_bytes: defaultLimitBytes },
          budgetKey,
        );
        return;
      }
      // Existing files stay in place. Account for their committed payloads once.
      let sizeBytes = 0;
      const cursor = transaction.objectStore(storeName).openCursor();
      cursor.onsuccess = () => {
        if (state.closed) {
          transaction.abort();
          return;
        }
        const entry = cursor.result;
        if (entry === null) {
          budget.add(
            { size_bytes: sizeBytes, limit_bytes: defaultLimitBytes },
            budgetKey,
          );
          return;
        }
        const file = fileMetadataSchema.safeParse(entry.value);
        if (!file.success) {
          upgradeError = new Error('The local file has invalid metadata.', {
            cause: file.error,
          });
          transaction.abort();
          return;
        }
        sizeBytes += file.data.receipt.size_bytes;
        entry.continue();
      };
    };
    request.onblocked = () => {
      if (settled) return;
      settled = true;
      clear();
      reject(
        new Error('Another extension context blocked the local file database.'),
      );
    };
    request.onerror = () => {
      if (settled) return;
      settled = true;
      clear();
      reject(
        upgradeError ??
          storageError(
            request.error,
            'The local file database could not open.',
          ),
      );
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => {
        clear();
        database.close();
      };
      database.onclose = () => {
        clear();
      };
      if (state.closed) {
        database.close();
        if (!settled) {
          settled = true;
          reject(new Error('The local file database closed before opening.'));
        }
        return;
      }
      settled = true;
      resolve(database);
    };
  });
}

async function openDatabase(deadline: number): Promise<IDBDatabase> {
  if (cachedDatabase === null || cachedDatabase.state.closed) {
    const state = { closed: false };
    const promise = openNewDatabase(state);
    void promise.catch(() => undefined);
    cachedDatabase = { promise, state };
  }
  const entry = cachedDatabase;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const database = await Promise.race([
      entry.promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => {
            reject(
              new Error(
                'Opening the local file database exceeded its deadline.',
              ),
            );
          },
          Math.max(0, deadline - Date.now()),
        );
      }),
    ]);
    if (entry.state.closed) {
      if (cachedDatabase === entry) cachedDatabase = null;
      throw new Error('The local file database closed before opening.');
    }
    return database;
  } finally {
    clearTimeout(timer);
  }
}

type FileOperation =
  | {
      readonly type: 'add';
      readonly record: LocalFileRecord;
    }
  | { readonly type: 'get'; readonly fileId: string }
  | { readonly type: 'list' }
  | { readonly type: 'usage'; readonly owner: string }
  | {
      readonly type: 'set-limit';
      readonly owner: string;
      readonly limitBytes: number;
    }
  | {
      readonly type: 'remove';
      readonly fileIds: readonly string[];
      readonly owner: string | undefined;
    };

async function transact(
  operation: FileOperation,
  deadline: number,
): Promise<unknown> {
  const database = await openDatabase(deadline);
  if (Date.now() >= deadline)
    throw new Error('The local file database deadline expired.');
  return await new Promise((resolve, reject) => {
    const usesBudget = operation.type !== 'get' && operation.type !== 'list';
    const transaction = database.transaction(
      usesBudget ? [storeName, budgetStore] : storeName,
      operation.type === 'add' ||
        operation.type === 'remove' ||
        operation.type === 'set-limit'
        ? 'readwrite'
        : 'readonly',
      { durability: 'strict' },
    );
    const files = transaction.objectStore(storeName);
    let result: unknown;
    let failure: Error | undefined;
    function abort(error: Error): void {
      failure = error;
      transaction.abort();
    }
    if (operation.type === 'get') {
      const request = files.get(operation.fileId);
      request.onsuccess = () => {
        result = request.result;
      };
    } else if (operation.type === 'list') {
      const metadata: unknown[] = [];
      result = metadata;
      const cursor = files.index(metadataIndex).openKeyCursor();
      cursor.onsuccess = () => {
        const position = cursor.result;
        if (position === null) return;
        const key: unknown = position.key;
        if (!Array.isArray(key)) {
          transaction.abort();
          return;
        }
        const parts: readonly unknown[] = key;
        metadata.push({
          file_id: position.primaryKey,
          owner: parts[0],
          stored_at: parts[1],
        });
        position.continue();
      };
    } else {
      const budget = transaction.objectStore(budgetStore);
      const request = budget.get(budgetKey);
      request.onsuccess = () => {
        const record = storageBudgetSchema.safeParse(request.result);
        if (!record.success) {
          abort(
            new Error('The local storage budget is invalid.', {
              cause: record.error,
            }),
          );
          return;
        }
        const current = record.data;
        switch (operation.type) {
          case 'add': {
            const sizeBytes =
              current.size_bytes + operation.record.receipt.size_bytes;
            if (sizeBytes > effectiveStorageLimit(current.limit_bytes)) {
              abort(new LocalStorageFullError('limit'));
              return;
            }
            files.add(operation.record);
            budget.put({ ...current, size_bytes: sizeBytes }, budgetKey);
            break;
          }
          case 'remove': {
            let sizeBytes = current.size_bytes;
            for (const fileId of new Set(operation.fileIds)) {
              const lookup = files.get(fileId);
              lookup.onsuccess = () => {
                const value: unknown = lookup.result;
                if (value === undefined) return;
                const file = fileMetadataSchema.safeParse(value);
                if (!file.success) {
                  abort(
                    new Error('The local file has invalid metadata.', {
                      cause: file.error,
                    }),
                  );
                  return;
                }
                if (
                  operation.owner !== undefined &&
                  file.data.owner !== operation.owner
                )
                  return;
                sizeBytes -= file.data.receipt.size_bytes;
                if (sizeBytes < 0) {
                  abort(new Error('The local storage total is inconsistent.'));
                  return;
                }
                files.delete(fileId);
                budget.put({ ...current, size_bytes: sizeBytes }, budgetKey);
              };
            }
            break;
          }
          case 'set-limit':
          case 'usage': {
            const next =
              operation.type === 'set-limit'
                ? { ...current, limit_bytes: operation.limitBytes }
                : current;
            if (operation.type === 'set-limit') budget.put(next, budgetKey);
            const count = files
              .index(metadataIndex)
              .count(
                IDBKeyRange.bound(
                  [operation.owner, 0],
                  [operation.owner, Number.MAX_SAFE_INTEGER],
                ),
              );
            count.onsuccess = () => {
              result = {
                size_bytes: next.size_bytes,
                limit_bytes: effectiveStorageLimit(next.limit_bytes),
                file_count: count.result,
              };
            };
            break;
          }
        }
      };
    }
    let settled = false;
    const timer = setTimeout(
      () => {
        if (settled) return;
        settled = true;
        const cause = new Error(
          'The local file transaction exceeded its deadline. Its outcome may be unknown.',
        );
        try {
          transaction.abort();
        } catch (cleanup) {
          reject(
            new AggregateError(
              [cause, cleanup],
              'The local file transaction expired and could not confirm its abort.',
              { cause: cleanup },
            ),
          );
          return;
        }
        reject(cause);
      },
      Math.max(0, deadline - Date.now()),
    );
    transaction.onabort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        failure ??
          storageError(
            transaction.error,
            `The local file transaction was not committed (${transaction.error?.name ?? 'UnknownError'}).`,
          ),
      );
    };
    transaction.oncomplete = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
  });
}

export const indexedDBFileStorage: LocalFileStorage = {
  async add(record, deadline) {
    await transact({ type: 'add', record }, deadline);
  },
  get(fileId, deadline) {
    return transact({ type: 'get', fileId }, deadline);
  },
  list(deadline) {
    return transact({ type: 'list' }, deadline);
  },
  usage(owner, deadline) {
    return transact({ type: 'usage', owner }, deadline);
  },
  setLimit(owner, limitBytes, deadline) {
    return transact({ type: 'set-limit', owner, limitBytes }, deadline);
  },
  async remove(fileIds, deadline, owner) {
    await transact({ type: 'remove', fileIds, owner }, deadline);
  },
};
