import assert from 'node:assert/strict';
import { it } from 'node:test';
import { indexedDBFileStorage } from '../../extension/files/database.ts';
import {
  clearLocalFiles,
  decodeCanonicalBase64,
  deleteLocalFiles,
  listLocalFiles,
  LocalFileMissingError,
  LocalStorageFullError,
  readLocalFile,
  resetCachedFileDatabase,
  setLocalStorageLimit,
  storeLocalFile,
  summarizeLocalFiles,
  type LocalFileRecord,
  type LocalFileStorage,
} from '../../extension/files/index.ts';

const browser = '58468bb5-12f4-4215-bd95-1dd34a984709';
const otherBrowser = '01a1c286-6504-7490-8b4a-21e628289a60';
const fileId = '01a1c77a-1ea1-7411-ad9c-fe4a493153cb';
const input = {
  browser,
  file_id: fileId,
  file_name: 'notes.txt',
  mime_type: 'text/plain',
  blob: new Blob(['retained bytes'], { type: 'text/plain' }),
  owner: 'account-a',
};
// The storage operations a test does not exercise must not run.
const unused = {
  list: () => Promise.reject(new Error('Unexpected listing.')),
  usage: () => Promise.reject(new Error('Unexpected usage read.')),
  setLimit: () => Promise.reject(new Error('Unexpected limit update.')),
  remove: () => Promise.reject(new Error('Unexpected deletion.')),
};
function storage(): {
  records: Map<string, LocalFileRecord>;
  store: LocalFileStorage;
} {
  const records = new Map<string, LocalFileRecord>();
  let limit = 10_000_000_000;
  function usage(owner: string) {
    return Promise.resolve({
      file_count: [...records.values()].filter(
        (record) => record.owner === owner,
      ).length,
      size_bytes: [...records.values()].reduce(
        (size, { receipt }) => size + receipt.size_bytes,
        0,
      ),
      limit_bytes: limit,
    });
  }
  return {
    records,
    store: {
      list() {
        return Promise.resolve(
          [...records.values()].map(({ receipt, owner, stored_at }) => ({
            file_id: receipt.file_id,
            owner,
            stored_at,
          })),
        );
      },
      usage,
      setLimit(owner, limitBytes) {
        limit = limitBytes;
        return usage(owner);
      },
      remove(fileIds, _deadline, owner) {
        for (const id of fileIds) {
          if (owner === undefined || records.get(id)?.owner === owner)
            records.delete(id);
        }
        return Promise.resolve();
      },
      add(record) {
        if (records.has(record.receipt.file_id))
          return Promise.reject(
            new DOMException('Duplicate file identity.', 'ConstraintError'),
          );
        records.set(record.receipt.file_id, record);
        return Promise.resolve();
      },
      get(id) {
        return Promise.resolve(records.get(id));
      },
    },
  };
}

void it('retains exact bytes with a profile-bound receipt and reads them through a fresh store handle', async () => {
  const { records, store } = storage();
  const receipt = await storeLocalFile(input, store);
  assert.equal(receipt.browser, browser);
  assert.equal(receipt.file_id, fileId);
  assert.equal(receipt.size_bytes, 14);
  assert.equal('content_base64' in receipt, false);
  assert.equal('expires_at_ms' in receipt, false);
  const reopened: LocalFileStorage = {
    ...unused,
    add: () => Promise.reject(new Error('Unexpected insertion.')),
    get: (id) => Promise.resolve(records.get(id)),
  };
  const result = await readLocalFile(
    { browser, file_id: fileId, owner: input.owner },
    reopened,
  );
  assert.deepEqual(result, {
    ...receipt,
    content_base64: btoa('retained bytes'),
  });
  await assert.rejects(
    readLocalFile(
      { browser: otherBrowser, file_id: fileId, owner: input.owner },
      reopened,
    ),
    (error: unknown) =>
      error instanceof Error &&
      !(error instanceof LocalFileMissingError) &&
      error.message.includes('does not belong'),
  );
  await assert.rejects(
    readLocalFile({ browser, file_id: fileId, owner: 'account-b' }, reopened),
    LocalFileMissingError,
  );
  await assert.rejects(
    readLocalFile(
      { browser: otherBrowser, file_id: fileId, owner: 'account-b' },
      reopened,
    ),
    LocalFileMissingError,
  );
  await assert.rejects(
    readLocalFile(
      { browser, file_id: otherBrowser, owner: input.owner },
      reopened,
    ),
    LocalFileMissingError,
  );
});

void it('keeps storage failures and late lookups distinct from a missing local file', async (t) => {
  const { store } = storage();
  const lookup = { browser, file_id: fileId, owner: input.owner };
  const cause = new Error('Local file transaction was aborted.');
  await assert.rejects(
    readLocalFile(lookup, { ...store, get: () => Promise.reject(cause) }),
    (error) => error === cause,
  );

  let now = 5_000;
  t.mock.method(Date, 'now', () => now);
  await assert.rejects(
    readLocalFile(lookup, {
      ...store,
      get: (_id, deadline) => {
        now = deadline;
        return Promise.resolve(undefined);
      },
    }),
    (error) =>
      error instanceof Error &&
      !(error instanceof LocalFileMissingError) &&
      error.message.includes('ten-second budget'),
  );
});

void it('does not issue a receipt before commit or replace an existing file identity', async () => {
  const entered = Promise.withResolvers<undefined>();
  const committed = Promise.withResolvers<undefined>();
  let acknowledged = false;
  const pending: LocalFileStorage = {
    ...unused,
    add: async () => {
      entered.resolve(undefined);
      await committed.promise;
    },
    get: () => Promise.resolve(undefined),
  };
  const result = storeLocalFile(input, pending).then((receipt) => {
    acknowledged = true;
    return receipt;
  });
  await entered.promise;
  assert.equal(acknowledged, false);
  committed.resolve(undefined);
  await result;
  assert.equal(acknowledged, true);

  const { records, store } = storage();
  const receipt = await storeLocalFile(input, store);
  await assert.rejects(
    storeLocalFile(
      { ...input, blob: new Blob(['replacement'], { type: 'text/plain' }) },
      store,
    ),
    { name: 'ConstraintError' },
  );
  const original = await readLocalFile(
    { browser, file_id: receipt.file_id, owner: input.owner },
    store,
  );
  assert.equal(atob(original.content_base64), 'retained bytes');
  assert.equal(records.size, 1);
});

void it('propagates quota failure without a receipt, fallback or eviction', async () => {
  const cause = new DOMException(
    'No local space remains.',
    'QuotaExceededError',
  );
  let writes = 0;
  const unavailable: LocalFileStorage = {
    ...unused,
    add: () => {
      writes++;
      return Promise.reject(cause);
    },
    get: () => Promise.reject(new Error('No read fallback is allowed.')),
  };
  await assert.rejects(
    storeLocalFile(input, unavailable),
    (error) => error === cause,
  );
  assert.equal(writes, 1);
});

void it('rejects changed bytes, metadata, checksums and oversized input before publication', async () => {
  const { store } = storage();
  const receipt = await storeLocalFile(input, store);
  const valid: LocalFileRecord = {
    receipt,
    blob: input.blob,
    owner: input.owner,
    stored_at: Date.now(),
  };
  for (const invalid of [
    { ...valid, blob: new Blob(['changed bytes!'], { type: 'text/plain' }) },
    { ...valid, receipt: { ...receipt, sha256: '0'.repeat(64) } },
    { ...valid, receipt: { ...receipt, size_bytes: 1 } },
    { ...valid, receipt: { ...receipt, file_id: otherBrowser } },
  ]) {
    await assert.rejects(
      readLocalFile(
        { browser, file_id: fileId, owner: input.owner },
        { ...store, get: () => Promise.resolve(invalid) },
      ),
      (error) =>
        error instanceof Error && !(error instanceof LocalFileMissingError),
    );
  }
  let writes = 0;
  const noWrite: LocalFileStorage = {
    ...unused,
    add: () => {
      writes++;
      return Promise.resolve();
    },
    get: () => Promise.resolve(undefined),
  };
  await assert.rejects(
    storeLocalFile({ ...input, sha256: '0'.repeat(64) }, noWrite),
    /checksum/u,
  );
  await assert.rejects(
    storeLocalFile(
      {
        ...input,
        blob: new Blob([new Uint8Array(16 * 1024 * 1024 + 1)], {
          type: 'text/plain',
        }),
      },
      noWrite,
    ),
  );
  assert.equal(writes, 0);
});

void it('retains empty files as exact bytes', async () => {
  const { store } = storage();
  const receipt = await storeLocalFile(
    { ...input, blob: new Blob([], { type: 'text/plain' }) },
    store,
  );
  const result = await readLocalFile(
    { browser, file_id: receipt.file_id, owner: input.owner },
    store,
  );
  assert.equal(result.size_bytes, 0);
  assert.equal(result.content_base64, '');
});

void it('does not acknowledge a late commit as an on-time receipt or erase its bytes', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const records = new Map<string, LocalFileRecord>();
  const late: LocalFileStorage = {
    ...unused,
    add(record) {
      records.set(record.receipt.file_id, record);
      now += 10_000;
      return Promise.resolve();
    },
    get: (id) => Promise.resolve(records.get(id)),
  };
  await assert.rejects(storeLocalFile(input, late), /ten-second budget/u);
  assert.equal(records.size, 1);
});

void it('records when and under which account each file was stored and deletes exactly the named files', async (t) => {
  let now = 5000;
  t.mock.method(Date, 'now', () => now);
  const { records, store } = storage();
  const first = await storeLocalFile(input, store);
  now = 9000;
  const second = await storeLocalFile(
    { ...input, file_id: otherBrowser, owner: 'account-b' },
    store,
  );
  assert.deepEqual(await listLocalFiles(store), [
    { file_id: first.file_id, stored_at: 5000, owner: 'account-a' },
    { file_id: second.file_id, stored_at: 9000, owner: 'account-b' },
  ]);
  assert.equal(records.get(first.file_id)?.owner, 'account-a');
  assert.equal(records.get(second.file_id)?.stored_at, 9000);
  await deleteLocalFiles([first.file_id], store);
  assert.deepEqual([...records.keys()], [second.file_id]);
  assert.deepEqual(
    (await listLocalFiles(store)).map((file) => file.file_id),
    [second.file_id],
  );
  await assert.rejects(
    readLocalFile(
      { browser, file_id: first.file_id, owner: input.owner },
      store,
    ),
    /no longer available/u,
  );
  // Nothing named: no storage transaction; an invalid name deletes nothing.
  await deleteLocalFiles([], { ...store, remove: unused.remove });
  await assert.rejects(deleteLocalFiles(['../file'], store));
  assert.equal(records.size, 1);
  // Metadata without its account is reported, never silently skipped.
  await assert.rejects(
    listLocalFiles({
      ...store,
      list: () => Promise.resolve([{ file_id: fileId, stored_at: 1 }]),
    }),
  );
});

void it('erases a large set in parts, so a failure keeps what was already erased', async () => {
  const ids = Array.from(
    { length: 250 },
    (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
  );
  const held = new Set(ids);
  const sizes: number[] = [];
  const store: LocalFileStorage = {
    ...unused,
    add: () => Promise.reject(new Error('Unexpected store.')),
    get: () => Promise.reject(new Error('Unexpected read.')),
    remove(fileIds) {
      // One transaction: all of its files or none.
      if (sizes.length === 2)
        return Promise.reject(new Error('The transaction ran out of time.'));
      sizes.push(fileIds.length);
      for (const id of fileIds) held.delete(id);
      return Promise.resolve();
    },
  };
  await assert.rejects(deleteLocalFiles(ids, store), /ran out of time/u);
  assert.deepEqual(sizes, [100, 100]);
  assert.deepEqual([...held], ids.slice(200));
});

void it('reports profile usage and keeps clearing scoped to the current account', async () => {
  const { records, store } = storage();
  const first = await storeLocalFile(input, store);
  const second = await storeLocalFile(
    { ...input, file_id: otherBrowser, owner: 'account-b' },
    store,
  );
  const emptyFile = await storeLocalFile(
    {
      ...input,
      file_id: crypto.randomUUID(),
      blob: new Blob([], { type: input.mime_type }),
    },
    store,
  );
  assert.deepEqual(await summarizeLocalFiles(input.owner, store), {
    file_count: 2,
    size_bytes: first.size_bytes + second.size_bytes,
    limit_bytes: 10_000_000_000,
  });
  await assert.rejects(setLocalStorageLimit(input.owner, 1, store));
  await assert.rejects(setLocalStorageLimit(input.owner, 49_999_999, store));
  await setLocalStorageLimit(input.owner, 50_000_000, store);
  await setLocalStorageLimit(input.owner, 25_000_000_000, store);
  await clearLocalFiles(input.owner, {
    ...store,
    // An ID both cleared and then saved by another account after the listing
    // belongs to its replacement owner by the time the delete commits.
    async remove(ids, deadline, owner) {
      await store.remove([emptyFile.file_id], deadline);
      await storeLocalFile(
        { ...input, file_id: emptyFile.file_id, owner: 'account-b' },
        store,
      );
      await store.remove(ids, deadline, owner);
    },
  });
  assert.deepEqual(await summarizeLocalFiles(input.owner, store), {
    file_count: 0,
    size_bytes: second.size_bytes * 2,
    limit_bytes: 25_000_000_000,
  });
  assert.deepEqual([...records.keys()], [second.file_id, emptyFile.file_id]);
});

void it('decodes canonical base64 bytes and rejects non-canonical padding or characters', () => {
  assert.deepEqual([...decodeCanonicalBase64('')], []);
  assert.deepEqual([...decodeCanonicalBase64(btoa('a'))], [97]);
  assert.deepEqual([...decodeCanonicalBase64(btoa('ab'))], [97, 98]);
  assert.deepEqual([...decodeCanonicalBase64(btoa('abc'))], [97, 98, 99]);

  // Non-canonical unused padding bits or malformed padding must fail.
  for (const invalid of ['YR==', 'YWJ=', 'YQ', 'Y===', 'abc$', 'YQ==!'])
    assert.throws(
      () => decodeCanonicalBase64(invalid),
      /canonical base64/u,
      invalid,
    );

  // Large (16 MiB) canonical payloads must decode linearly without V8 regex backtracking limits.
  const large = Buffer.alloc(16 * 1024 * 1024, 0x42).toString('base64');
  const decoded = decodeCanonicalBase64(large);
  assert.equal(decoded.byteLength, 16 * 1024 * 1024);
  assert.equal(decoded[0], 0x42);
  assert.equal(decoded[decoded.byteLength - 1], 0x42);
});

void it('reuses the cached IndexedDB handle across transactions and invalidates on close or versionchange', async () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'indexedDB',
  );
  let opens = 0;
  let closes = 0;
  let activeDb:
    | {
        onversionchange: (() => void) | null;
        onclose: (() => void) | null;
        onerror: (() => void) | null;
        close: () => void;
        transaction: () => unknown;
      }
    | undefined;

  function makeCursorRequest() {
    const request: {
      onsuccess: (() => void) | null;
      result: null;
    } = {
      onsuccess: null,
      result: null,
    };
    queueMicrotask(() => {
      request.onsuccess?.();
    });
    return request;
  }

  Reflect.set(globalThis, 'indexedDB', {
    open: () => {
      opens += 1;
      const openReq: {
        onsuccess: (() => void) | null;
        onerror: (() => void) | null;
        onupgradeneeded: ((event: { oldVersion: number }) => void) | null;
        onblocked: (() => void) | null;
        result: typeof activeDb;
        error: null;
        transaction: null;
      } = {
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
        result: undefined,
        error: null,
        transaction: null,
      };
      const db: {
        onversionchange: (() => void) | null;
        onclose: (() => void) | null;
        onerror: (() => void) | null;
        close: () => void;
        transaction: () => unknown;
      } = {
        onversionchange: null,
        onclose: null,
        onerror: null,
        close: () => {
          closes += 1;
        },
        transaction: () => {
          const tx: {
            oncomplete: (() => void) | null;
            onerror: (() => void) | null;
            onabort: (() => void) | null;
            error: null;
            objectStore: () => {
              index: () => {
                openKeyCursor: () => ReturnType<typeof makeCursorRequest>;
              };
            };
          } = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            error: null,
            objectStore: () => ({
              index: () => ({
                openKeyCursor: () => {
                  const cursor = makeCursorRequest();
                  queueMicrotask(() => {
                    tx.oncomplete?.();
                  });
                  return cursor;
                },
              }),
            }),
          };
          return tx;
        },
      };
      activeDb = db;
      openReq.result = db;
      queueMicrotask(() => {
        openReq.onsuccess?.();
      });
      return openReq;
    },
  });

  try {
    resetCachedFileDatabase();
    assert.deepEqual(await listLocalFiles(), []);
    assert.deepEqual(await listLocalFiles(), []);
    assert.equal(opens, 1);

    // database.onerror leaves the healthy cached connection open and reusable.
    activeDb?.onerror?.();
    assert.deepEqual(await listLocalFiles(), []);
    assert.equal(opens, 1);
    assert.equal(closes, 0);

    // onclose clears cache so next operation opens a fresh database connection.
    activeDb?.onclose?.();
    assert.deepEqual(await listLocalFiles(), []);
    assert.equal(opens, 2);

    // onversionchange closes and clears cached connection.
    activeDb?.onversionchange?.();
    assert.equal(closes, 1);
    assert.deepEqual(await listLocalFiles(), []);
    assert.equal(opens, 3);

    resetCachedFileDatabase();
    await Promise.resolve();
    assert.equal(closes, 2);
  } finally {
    resetCachedFileDatabase();
    if (originalDescriptor === undefined) {
      Reflect.deleteProperty(globalThis, 'indexedDB');
    } else {
      Object.defineProperty(globalThis, 'indexedDB', originalDescriptor);
    }
  }
});

void it('keeps an IndexedDB waiter timeout local without aborting another concurrent caller', async () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'indexedDB',
  );
  let opens = 0;
  let closes = 0;
  let triggerOpenSuccess: (() => void) | undefined;

  Reflect.set(globalThis, 'indexedDB', {
    open: () => {
      opens += 1;
      const openReq: {
        onsuccess: (() => void) | null;
        onerror: (() => void) | null;
        onupgradeneeded: null;
        onblocked: null;
        result: unknown;
        error: null;
        transaction: null;
      } = {
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
        result: undefined,
        error: null,
        transaction: null,
      };
      openReq.result = {
        onversionchange: null,
        onclose: null,
        onerror: null,
        close: () => {
          closes += 1;
        },
        transaction: () => {
          const tx: {
            oncomplete: (() => void) | null;
            onerror: null;
            onabort: null;
            error: null;
            objectStore: () => {
              index: () => {
                openKeyCursor: () => {
                  onsuccess: (() => void) | null;
                  result: null;
                };
              };
            };
          } = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            error: null,
            objectStore: () => ({
              index: () => ({
                openKeyCursor: () => {
                  const cursor: {
                    onsuccess: (() => void) | null;
                    result: null;
                  } = {
                    onsuccess: null,
                    result: null,
                  };
                  queueMicrotask(() => {
                    cursor.onsuccess?.();
                    tx.oncomplete?.();
                  });
                  return cursor;
                },
              }),
            }),
          };
          return tx;
        },
      };
      triggerOpenSuccess = () => {
        openReq.onsuccess?.();
      };
      return openReq;
    },
  });

  try {
    resetCachedFileDatabase();
    const shortWaiter = indexedDBFileStorage.list(Date.now() + 5);
    const longWaiter = indexedDBFileStorage.list(Date.now() + 5_000);
    await assert.rejects(shortWaiter, /exceeded its deadline/u);
    assert.equal(opens, 1);
    assert.equal(closes, 0);
    triggerOpenSuccess?.();
    assert.deepEqual(await longWaiter, []);
    assert.equal(opens, 1);
    assert.equal(closes, 0);
  } finally {
    resetCachedFileDatabase();
    if (originalDescriptor === undefined) {
      Reflect.deleteProperty(globalThis, 'indexedDB');
    } else {
      Object.defineProperty(globalThis, 'indexedDB', originalDescriptor);
    }
  }
});

void it('clears failed/blocked IndexedDB opens and closes an in-flight open on reset', async () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'indexedDB',
  );
  let opens = 0;
  let closes = 0;
  let mode: 'error' | 'blocked' | 'pending-reset' | 'ok' = 'error';
  let triggerSuccess: (() => void) | undefined;

  Reflect.set(globalThis, 'indexedDB', {
    open: () => {
      opens += 1;
      const openReq: {
        onsuccess: (() => void) | null;
        onerror: (() => void) | null;
        onupgradeneeded: null;
        onblocked: (() => void) | null;
        result: unknown;
        error: Error | null;
        transaction: null;
      } = {
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
        result: {
          onversionchange: null,
          onclose: null,
          onerror: null,
          close: () => {
            closes += 1;
          },
          transaction: () => {
            const tx: {
              oncomplete: (() => void) | null;
              onerror: null;
              onabort: null;
              error: null;
              objectStore: () => {
                index: () => {
                  openKeyCursor: () => {
                    onsuccess: (() => void) | null;
                    result: null;
                  };
                };
              };
            } = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              error: null,
              objectStore: () => ({
                index: () => ({
                  openKeyCursor: () => {
                    const cursor = {
                      onsuccess: null as (() => void) | null,
                      result: null,
                    };
                    queueMicrotask(() => {
                      cursor.onsuccess?.();
                      tx.oncomplete?.();
                    });
                    return cursor;
                  },
                }),
              }),
            };
            return tx;
          },
        },
        error: new Error('Open failed.'),
        transaction: null,
      };
      if (mode === 'error') queueMicrotask(() => openReq.onerror?.());
      else if (mode === 'blocked') queueMicrotask(() => openReq.onblocked?.());
      else if (mode === 'pending-reset')
        triggerSuccess = () => openReq.onsuccess?.();
      else queueMicrotask(() => openReq.onsuccess?.());
      return openReq;
    },
  });

  try {
    resetCachedFileDatabase();
    mode = 'error';
    await assert.rejects(
      indexedDBFileStorage.list(Date.now() + 5_000),
      /could not open/u,
    );
    mode = 'blocked';
    await assert.rejects(
      indexedDBFileStorage.list(Date.now() + 5_000),
      /blocked/u,
    );
    assert.equal(opens, 2);

    mode = 'pending-reset';
    const pending = indexedDBFileStorage.list(Date.now() + 5_000);
    resetCachedFileDatabase();
    triggerSuccess?.();
    await assert.rejects(pending, /closed before opening/u);
    assert.equal(closes, 1);

    mode = 'ok';
    assert.deepEqual(await indexedDBFileStorage.list(Date.now() + 5_000), []);
    assert.equal(opens, 4);
  } finally {
    resetCachedFileDatabase();
    if (originalDescriptor === undefined) {
      Reflect.deleteProperty(globalThis, 'indexedDB');
    } else {
      Object.defineProperty(globalThis, 'indexedDB', originalDescriptor);
    }
  }
});

void it('clamps legacy <50 MB limits consistently on IndexedDB usage reads and preserves additive budget fields', async () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'indexedDB',
  );
  const originalKeyRange = Object.getOwnPropertyDescriptor(
    globalThis,
    'IDBKeyRange',
  );
  let storedBudget: Record<string, unknown> = {
    size_bytes: 1_024,
    limit_bytes: 10_000_000,
    futureField: 'preserve-me',
  };
  Object.defineProperty(globalThis, 'IDBKeyRange', {
    configurable: true,
    value: { bound: (lower: unknown, upper: unknown) => ({ lower, upper }) },
  });
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: {
      open: () => {
        const openReq = {
          onupgradeneeded: null as (() => void) | null,
          onblocked: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onsuccess: null as (() => void) | null,
          result: {
            onversionchange: null,
            onclose: null,
            onerror: null,
            close: () => undefined,
            transaction: () => {
              const tx = {
                oncomplete: null as (() => void) | null,
                onerror: null,
                onabort: null,
                error: null,
                abort: () => undefined,
                objectStore: (name: string) => {
                  if (name === 'budget') {
                    return {
                      get: () => {
                        const req = {
                          onsuccess: null as (() => void) | null,
                          result: storedBudget,
                        };
                        queueMicrotask(() => req.onsuccess?.());
                        return req;
                      },
                      put: (value: Record<string, unknown>) => {
                        storedBudget = value;
                      },
                    };
                  }
                  return {
                    index: () => ({
                      count: () => {
                        const req = {
                          onsuccess: null as (() => void) | null,
                          result: 2,
                        };
                        queueMicrotask(() => {
                          req.onsuccess?.();
                          tx.oncomplete?.();
                        });
                        return req;
                      },
                    }),
                  };
                },
              };
              return tx;
            },
          },
          error: null,
          transaction: null,
        };
        queueMicrotask(() => openReq.onsuccess?.());
        return openReq;
      },
    },
  });
  try {
    resetCachedFileDatabase();
    const summary = await summarizeLocalFiles('a'.repeat(64));
    assert.deepEqual(summary, {
      file_count: 2,
      size_bytes: 1_024,
      limit_bytes: 50_000_000,
    });
    const updated = await setLocalStorageLimit('a'.repeat(64), 100_000_000);
    assert.equal(updated.limit_bytes, 100_000_000);
    assert.equal(storedBudget['futureField'], 'preserve-me');
  } finally {
    resetCachedFileDatabase();
    if (originalDescriptor === undefined)
      Reflect.deleteProperty(globalThis, 'indexedDB');
    else Object.defineProperty(globalThis, 'indexedDB', originalDescriptor);
    if (originalKeyRange === undefined)
      Reflect.deleteProperty(globalThis, 'IDBKeyRange');
    else Object.defineProperty(globalThis, 'IDBKeyRange', originalKeyRange);
  }
});

void it('clamps legacy <50 MB limits on IndexedDB storeLocalFile adds while preserving additive fields and aborting past 50 MB', async () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'indexedDB',
  );
  let storedBudget: Record<string, unknown> = {
    size_bytes: 9_999_000,
    limit_bytes: 10_000_000,
    futureField: 'preserve-me',
  };
  const addedRecords: unknown[] = [];

  function createTransaction() {
    let aborted = false;
    const tx = {
      oncomplete: null as (() => void) | null,
      onerror: null as (() => void) | null,
      onabort: null as (() => void) | null,
      error: null,
      abort: () => {
        if (aborted) return;
        aborted = true;
        queueMicrotask(() => tx.onabort?.());
      },
      objectStore: (name: string) => {
        if (name === 'budget') {
          return {
            get: () => {
              const req = {
                onsuccess: null as (() => void) | null,
                result: storedBudget,
              };
              queueMicrotask(() => req.onsuccess?.());
              return req;
            },
            put: (value: Record<string, unknown>) => {
              storedBudget = value;
              queueMicrotask(() => {
                if (!aborted) tx.oncomplete?.();
              });
            },
          };
        }
        return {
          add: (record: unknown) => {
            addedRecords.push(record);
          },
        };
      },
    };
    return tx;
  }

  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: {
      open: () => {
        const openReq = {
          onupgradeneeded: null as (() => void) | null,
          onblocked: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onsuccess: null as (() => void) | null,
          result: {
            onversionchange: null,
            onclose: null,
            onerror: null,
            close: () => undefined,
            transaction: createTransaction,
          },
          error: null,
          transaction: null,
        };
        queueMicrotask(() => openReq.onsuccess?.());
        return openReq;
      },
    },
  });

  try {
    resetCachedFileDatabase();
    // 9,999,000 + 2,000 = 10,001,000 (above legacy 10 MB limit, within clamped 50 MB floor) succeeds.
    const accepted = await storeLocalFile({
      browser,
      file_name: 'within-floor.txt',
      mime_type: 'text/plain',
      blob: new Blob([new Uint8Array(2_000)], { type: 'text/plain' }),
      owner: 'account-a',
    });
    assert.equal(accepted.size_bytes, 2_000);
    assert.equal(addedRecords.length, 1);
    assert.equal(storedBudget['size_bytes'], 10_001_000);
    assert.equal(storedBudget['limit_bytes'], 10_000_000);
    assert.equal(storedBudget['futureField'], 'preserve-me');

    // 49,999,000 + 2,000 = 50,001,000 (above clamped 50 MB floor) aborts with LocalStorageFullError('limit').
    storedBudget = {
      size_bytes: 49_999_000,
      limit_bytes: 10_000_000,
      futureField: 'preserve-me',
    };
    await assert.rejects(
      storeLocalFile({
        browser,
        file_name: 'over-floor.txt',
        mime_type: 'text/plain',
        blob: new Blob([new Uint8Array(2_000)], { type: 'text/plain' }),
        owner: 'account-a',
      }),
      (error: unknown) =>
        error instanceof LocalStorageFullError && error.source === 'limit',
    );
    assert.equal(addedRecords.length, 1);
    assert.equal(storedBudget['size_bytes'], 49_999_000);
    assert.equal(storedBudget['futureField'], 'preserve-me');
  } finally {
    resetCachedFileDatabase();
    if (originalDescriptor === undefined)
      Reflect.deleteProperty(globalThis, 'indexedDB');
    else Object.defineProperty(globalThis, 'indexedDB', originalDescriptor);
  }
});
