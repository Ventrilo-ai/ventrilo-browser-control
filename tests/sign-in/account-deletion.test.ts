import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  eraseAccountCredentials,
  handleAccountDeletionRequest,
  type CredentialCleanupCheckpoint,
} from '../../src/sign-in/account-deletion.ts';
import {
  acceptTerms,
  hasAcceptedTerms,
  termsKey,
  type SessionStore,
} from '../../src/sign-in/session.ts';

void it('accepts private deletion requests only for POST with a matching Firebase project', async () => {
  const erased: string[] = [];
  const erase = (userID: string): Promise<void> => {
    erased.push(userID);
    return Promise.resolve();
  };
  const getResponse = await handleAccountDeletionRequest(
    new Request('https://account-deletion/', { method: 'GET' }),
    'demo-project-staging',
    () => Promise.resolve({}),
    erase,
  );
  assert.equal(getResponse.status, 405);
  assert.deepEqual(erased, []);

  const mismatch = await handleAccountDeletionRequest(
    new Request('https://account-deletion/', { method: 'POST' }),
    'demo-project-staging',
    () =>
      Promise.resolve({
        userID: 'account-a',
        firebaseProjectId: 'demo-project-dev',
      }),
    erase,
  );
  assert.equal(mismatch.status, 403);
  assert.deepEqual(erased, []);

  const invalidSchema = await handleAccountDeletionRequest(
    new Request('https://account-deletion/', { method: 'POST' }),
    'demo-project-staging',
    () =>
      Promise.resolve({
        userID: '',
        firebaseProjectId: 'demo-project-staging',
      }),
    erase,
  );
  assert.equal(invalidSchema.status, 400);
  assert.equal(invalidSchema.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.deepEqual(erased, []);

  const malformed = await handleAccountDeletionRequest(
    new Request('https://account-deletion/', { method: 'POST' }),
    'demo-project-staging',
    () => Promise.reject(new SyntaxError('Unexpected token')),
    erase,
  );
  assert.equal(malformed.status, 400);
  assert.equal(malformed.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.deepEqual(erased, []);

  const ok = await handleAccountDeletionRequest(
    new Request('https://account-deletion/', { method: 'POST' }),
    'demo-project-staging',
    () =>
      Promise.resolve({
        userID: 'account-a',
        firebaseProjectId: 'demo-project-staging',
      }),
    erase,
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Cache-Control'), 'no-store');
  assert.equal(ok.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.deepEqual(await ok.json(), { deleted: true });
  assert.deepEqual(erased, ['account-a']);
});

function fixture() {
  const records = new Map([
    [
      'ventrilo-session:first',
      JSON.stringify({ account: 'account-a', email: 'a@example.com' }),
    ],
    [
      'ventrilo-session:second',
      JSON.stringify({ account: 'account-b', email: 'b@example.com' }),
    ],
    ['ventrilo-session:third', JSON.stringify({ account: 'account-a' })],
    [termsKey('account-a'), 'accepted'],
    [termsKey('account-b'), 'accepted'],
    ['ventrilo-apps:account-a', '[]'],
    ['ventrilo-apps:account-b', '[]'],
    ['ventrilo-account-sessions:account-a', '[]'],
    ['ventrilo-account-sessions:account-b', '[]'],
    ['ventrilo-consent-account:first', 'account-a'],
    ['ventrilo-consent-account:second', 'account-b'],
    ['token:account-a:missing-grant:orphan', 'opaque'],
    ['token:account-b:missing-grant:orphan', 'opaque'],
  ]);
  const metadata = new Map<string, unknown>();
  const grants = new Set(['grant-a', 'grant-b']);
  const bulkReads: (readonly string[])[] = [];
  const lists: { prefix: string; limit: number; cursor?: string }[] = [];
  let failGrant = false;
  let progress: { revision: number; position: unknown } = {
    revision: 0,
    position: null,
  };
  const store: SessionStore = {
    get: (key) => Promise.resolve(records.get(key) ?? null),
    put(key, value, options) {
      records.set(key, value);
      if (options?.metadata !== undefined) metadata.set(key, options.metadata);
      return Promise.resolve();
    },
    delete(key) {
      records.delete(key);
      metadata.delete(key);
      return Promise.resolve();
    },
    list(options) {
      lists.push(options);
      const names = [...records.keys()]
        .filter(
          (name) =>
            name.startsWith(options.prefix) &&
            (options.cursor === undefined || name > options.cursor),
        )
        .sort();
      const selected = names.slice(0, options.limit);
      const last = selected.at(-1);
      const complete = selected.length === names.length;
      return Promise.resolve({
        keys: selected.map((name) => ({
          name,
          ...(metadata.has(name) ? { metadata: metadata.get(name) } : {}),
        })),
        list_complete: complete,
        ...(!complete && last !== undefined ? { cursor: last } : {}),
      });
    },
  };
  const oauth = {
    listUserGrants(account: string) {
      assert.equal(account, 'account-a');
      return Promise.resolve({
        items: [...grants].map((id) => ({
          id,
          clientId: 'client',
          userId: account,
          scope: [],
          metadata: {},
          createdAt: 1,
        })),
      });
    },
    revokeGrant(id: string, account: string) {
      assert.equal(account, 'account-a');
      if (failGrant)
        return Promise.reject(new Error('Grant revocation unavailable'));
      grants.delete(id);
      return Promise.resolve();
    },
  };
  function checkpoint(): CredentialCleanupCheckpoint {
    let revision: number | undefined;
    function write(position: unknown): Promise<void> {
      if (revision !== progress.revision)
        return Promise.reject(new Error('Checkpoint changed.'));
      revision++;
      progress = { revision, position: structuredClone(position) };
      return Promise.resolve();
    }
    return {
      read() {
        revision = progress.revision;
        return Promise.resolve(structuredClone(progress.position));
      },
      write,
      clear: () => write(null),
    };
  }
  const readRecords = (
    keys: readonly string[],
  ): Promise<ReadonlyMap<string, string | null>> => {
    assert.ok(keys.length <= 100);
    bulkReads.push(keys);
    return Promise.resolve(
      new Map(keys.map((key) => [key, records.get(key) ?? null])),
    );
  };
  return {
    records,
    metadata,
    grants,
    lists,
    bulkReads,
    store,
    oauth,
    checkpoint,
    readRecords,
    progress: () => structuredClone(progress),
    fail(value: boolean) {
      failGrant = value;
    },
  };
}

async function erase(f: ReturnType<typeof fixture>): Promise<void> {
  await eraseAccountCredentials(
    f.store,
    f.oauth,
    'account-a',
    f.checkpoint(),
    f.readRecords,
  );
}

void it('erases account credentials and orphan OAuth tokens while preserving another account', async () => {
  const f = fixture();
  await erase(f);
  assert.equal(f.grants.size, 0);
  assert.deepEqual([...f.records.keys()].sort(), [
    'token:account-b:missing-grant:orphan',
    'ventrilo-account-sessions:account-b',
    'ventrilo-apps:account-b',
    'ventrilo-consent-account:second',
    'ventrilo-session:second',
    termsKey('account-b'),
  ]);
  await erase(f);
  assert.equal(f.records.size, 6);
  assert.equal(f.progress().position, null);
});

void it('preserves unfinished cleanup and safely retries failed grant revocation', async () => {
  const f = fixture();
  f.fail(true);
  await assert.rejects(erase(f), /revocation unavailable/u);
  assert.equal(f.records.size, 13);
  f.fail(false);
  await erase(f);
  assert.equal(f.records.size, 6);
});

void it('never reports completion when credential pagination is incomplete', async () => {
  const f = fixture();
  f.store.list = () => Promise.resolve({ keys: [], list_complete: false });
  await assert.rejects(erase(f), /no continuation/u);
});

void it('skips value reads for 20,000 metadata-owned foreign sessions', async () => {
  const f = fixture();
  for (let index = 0; index < 20_000; index++) {
    const key = `ventrilo-session:foreign-${String(index).padStart(5, '0')}`;
    f.records.set(key, 'The cleanup must not parse another account’s value.');
    f.metadata.set(key, { account: 'account-b' });
  }
  await erase(f);
  assert.equal(f.records.size, 20_006);
  assert.ok(f.lists.every((page) => page.limit === 1000));
  assert.ok(f.lists.length < 30);
  assert.ok(f.bulkReads.flat().every((name) => !name.includes('foreign-')));
});

void it('uses bounded bulk reads for legacy owners instead of one operation per record', async () => {
  const f = fixture();
  for (let index = 0; index < 1200; index++)
    f.records.set(
      `ventrilo-session:legacy-${String(index).padStart(4, '0')}`,
      JSON.stringify({ account: 'account-b' }),
    );
  await erase(f);
  assert.equal(f.records.size, 1206);
  assert.ok(f.bulkReads.length < 20);
  assert.ok(f.bulkReads.every((keys) => keys.length <= 100));
});

void it('resumes inside a slow legacy page without repeating completed foreign records', async (context) => {
  const f = fixture();
  f.records.clear();
  f.grants.clear();
  const names = Array.from(
    { length: 250 },
    (_, index) => `ventrilo-session:${String(index).padStart(3, '0')}`,
  );
  for (const name of names)
    f.records.set(name, JSON.stringify({ account: 'account-b' }));
  let elapsed = 0;
  context.mock.method(performance, 'now', () => elapsed);
  const read = async (keys: readonly string[]) => {
    const result = await f.readRecords(keys);
    elapsed = 25_000;
    return result;
  };
  await assert.rejects(
    eraseAccountCredentials(
      f.store,
      f.oauth,
      'account-a',
      f.checkpoint(),
      read,
    ),
    /deadline/u,
  );
  assert.deepEqual(f.progress().position, {
    phase: 'sessions',
    lastName: names[99],
  });
  elapsed = 0;
  await erase(f);
  assert.equal(f.bulkReads[1]?.[0], names[100]);
  assert.equal(f.records.size, 250);
  assert.equal(f.progress().position, null);
});

void it('saves progress before the platform operation ceiling and advances on retry', async () => {
  const f = fixture();
  f.records.clear();
  f.grants.clear();
  const visits: (string | undefined)[] = [];
  f.store.list = (options) => {
    if (options.prefix !== 'ventrilo-session:')
      return Promise.resolve({ keys: [], list_complete: true });
    visits.push(options.cursor);
    const page = Number(options.cursor ?? '0');
    return Promise.resolve({
      keys: [
        {
          name: `ventrilo-session:${String(page).padStart(4, '0')}`,
          metadata: { account: 'account-b' },
        },
      ],
      list_complete: page === 600,
      ...(page < 600 ? { cursor: String(page + 1) } : {}),
    });
  };
  await assert.rejects(erase(f), /operation budget/u);
  const completedPages = visits.length;
  assert.ok(completedPages < 1000);
  await erase(f);
  assert.equal(visits[completedPages], String(completedPages));
  assert.equal(f.progress().position, null);
});

void it('deletes current and retired shipped Terms acknowledgments directly and isolates other owners', async () => {
  const f = fixture();
  f.records.delete(termsKey('account-a'));
  await acceptTerms(f.store, 'account-a', () => Promise.resolve(false));
  await acceptTerms(f.store, 'parent:account-a', () => Promise.resolve(false));
  const retiredA = termsKey('account-a', '2026-11-19');
  const retiredParent = termsKey('parent:account-a', '2026-11-19');
  const retiredB = termsKey('account-b', '2026-11-19');
  f.records.set(retiredA, '2026-11-20T00:00:00.000Z');
  f.records.set(retiredParent, '2026-11-20T00:00:00.000Z');
  f.records.set(retiredB, '2026-11-20T00:00:00.000Z');
  assert.equal(await hasAcceptedTerms(f.store, 'account-a'), true);
  f.records.set(
    'ventrilo-session:malformed-metadata',
    JSON.stringify({ account: 'account-b' }),
  );
  f.metadata.set('ventrilo-session:malformed-metadata', { account: 19 });
  await erase(f);
  assert.equal(await hasAcceptedTerms(f.store, 'account-a'), false);
  assert.equal(f.records.has(retiredA), false);
  assert.equal(await hasAcceptedTerms(f.store, 'parent:account-a'), true);
  assert.equal(f.records.has(retiredParent), true);
  assert.equal(await hasAcceptedTerms(f.store, 'account-b'), true);
  assert.equal(f.records.has(retiredB), true);
  assert.equal(
    f.lists.some(({ prefix }) => prefix === 'ventrilo-terms:'),
    false,
  );
  assert.equal(f.records.has('ventrilo-session:malformed-metadata'), true);
});

void it('retries retired and current Terms erasure when a mid-phase delete fails', async () => {
  const f = fixture();
  const retiredA = termsKey('account-a', '2026-11-19');
  const currentA = termsKey('account-a');
  f.records.set(retiredA, '2026-11-20T00:00:00.000Z');
  let failRetired = true;
  const originalDelete = f.store.delete.bind(f.store);
  f.store.delete = (key) => {
    if (failRetired && key === retiredA) {
      failRetired = false;
      return Promise.reject(new Error('Transient KV delete failure'));
    }
    return originalDelete(key);
  };
  await assert.rejects(erase(f), /Transient KV delete failure/u);
  assert.equal(f.records.has(currentA), false);
  assert.equal(f.records.has(retiredA), true);
  assert.deepEqual(f.progress().position, { phase: 'terms' });
  await erase(f);
  assert.equal(f.records.has(currentA), false);
  assert.equal(f.records.has(retiredA), false);
  assert.equal(f.progress().position, null);
});

void it('resumes an existing Terms cursor with a direct delete and preserves a UID prefix neighbor', async () => {
  const f = fixture();
  f.records.clear();
  f.grants.clear();
  await acceptTerms(f.store, 'account-a', () => Promise.resolve(false));
  await acceptTerms(f.store, 'account-a:child', () => Promise.resolve(false));
  const prior = f.checkpoint();
  await prior.read();
  await prior.write({
    phase: 'terms',
    cursor: 'previous-listing-cursor',
    lastName: termsKey('account-a:child'),
  });
  await erase(f);
  assert.equal(await hasAcceptedTerms(f.store, 'account-a'), false);
  assert.equal(await hasAcceptedTerms(f.store, 'account-a:child'), true);
  assert.equal(f.lists.length, 0);
  assert.equal(f.progress().position, null);
});

void it('cannot overwrite a checkpoint cleared by a concurrent successful attempt', async () => {
  const f = fixture();
  const lagging = f.checkpoint();
  const clear = lagging.clear.bind(lagging);
  lagging.clear = async () => {
    const winning = f.checkpoint();
    await winning.read();
    await winning.clear();
    await clear();
  };
  await assert.rejects(
    eraseAccountCredentials(
      f.store,
      f.oauth,
      'account-a',
      lagging,
      f.readRecords,
    ),
    AggregateError,
  );
  assert.equal(f.progress().position, null);
});

void it('preserves tokens belonging to a UID that extends the deleted UID', async () => {
  const f = fixture();
  const other = 'token:account-a:child:grant:token';
  f.records.set(other, 'opaque');
  await eraseAccountCredentials(
    f.store,
    f.oauth,
    'account-a',
    f.checkpoint(),
    f.readRecords,
  );
  assert.equal(f.records.get(other), 'opaque');
  assert.equal(f.records.has('token:account-a:missing-grant:orphan'), false);
  await eraseAccountCredentials(
    f.store,
    {
      listUserGrants: () => Promise.resolve({ items: [] }),
      revokeGrant: () => Promise.resolve(),
    },
    'account-a:child',
    f.checkpoint(),
    f.readRecords,
  );
  assert.equal(f.records.has(other), false);
});

void it('skips corrupt legacy session records with a warning without stalling erasure', async (context) => {
  const f = fixture();
  const warnings: unknown[][] = [];
  context.mock.method(console, 'warn', (...args: unknown[]) => {
    warnings.push(args);
  });
  f.records.set('ventrilo-session:corrupt-json', '{not-json');
  f.records.set(
    'ventrilo-session:corrupt-shape',
    JSON.stringify({ account: 42 }),
  );
  await erase(f);
  assert.equal(f.records.has('ventrilo-session:first'), false);
  assert.equal(f.records.has('ventrilo-session:third'), false);
  assert.equal(f.records.has('ventrilo-session:corrupt-json'), true);
  assert.equal(f.records.has('ventrilo-session:corrupt-shape'), true);
  assert.equal(warnings.length, 2);
});
