import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';

import { importPKCS8, SignJWT } from 'jose';
import { z } from 'zod';

import { createFirebaseVerifier } from '../../src/sign-in/firebase.ts';
import {
  isSetupAccountCurrent,
  setupAccountHeader,
  setupAccountStamp,
} from '../../src/sign-in/setup-account.ts';
import {
  AccountDeletedError,
  accountSessionsKey,
  browserSessionExpiry,
  acceptTerms,
  hasAcceptedTerms,
  createSession,
  discardSession,
  endSession,
  maxSessionsPerAccount,
  readSession,
  requestSessionId,
  type SessionStore,
} from '../../src/sign-in/session.ts';
import { extensionInstallSchema, setupLinks } from '../../src/sign-in/setup.ts';
import {
  testCertificate,
  testIdToken,
  testPrivateKey,
} from './test-certificate.ts';

const projectId = 'ventrilo-test';
const now = Date.UTC(2026, 10, 17, 12);

function idToken(
  claims: Record<string, unknown>,
  options: { readonly kid?: string; readonly issuedAt?: number } = {},
): Promise<string> {
  const iat = Math.floor((options.issuedAt ?? now) / 1000);
  return testIdToken(
    projectId,
    'firebase-user-1',
    {
      email: 'person@example.com',
      ...claims,
      iat,
      exp: iat + 3600,
    },
    options.kid ?? 'key-1',
  );
}

function certificateFixture() {
  let time = now;
  let fetches = 0;
  let response = (): Promise<Response> =>
    Promise.resolve(
      Response.json(
        { 'key-1': testCertificate },
        { headers: { 'Cache-Control': 'max-age=3600' } },
      ),
    );
  const verify = createFirebaseVerifier({
    fetch: () => {
      fetches++;
      return response();
    },
    now: () => time,
  });
  return {
    verify,
    fetches: () => fetches,
    advance: (ms: number) => {
      time += ms;
    },
    respond: (next: typeof response) => {
      response = next;
    },
  };
}

void describe('Firebase ID token verification', () => {
  void it('returns the Firebase user as the account and omits unverified email without rejecting login', async () => {
    const { verify } = certificateFixture();
    assert.deepEqual(await verify(await idToken({}), projectId), {
      account: 'firebase-user-1',
      email: 'person@example.com',
    });
    assert.deepEqual(
      await verify(await idToken({ email_verified: false }), projectId),
      {
        account: 'firebase-user-1',
        email: null,
      },
    );
    assert.deepEqual(
      await verify(await idToken({ email_verified: undefined }), projectId),
      {
        account: 'firebase-user-1',
        email: null,
      },
    );
  });

  void it('rejects tokens for another project, guests, stale tokens and unknown keys', async () => {
    const { verify, fetches } = certificateFixture();
    assert.equal(await verify(await idToken({}), 'another-project'), null);
    assert.equal(
      await verify(
        await idToken({ firebase: { sign_in_provider: 'anonymous' } }),
        projectId,
      ),
      null,
    );
    assert.equal(
      await verify(
        await idToken({}, { issuedAt: now - 10 * 60 * 1000 }),
        projectId,
      ),
      null,
    );
    assert.equal(await verify('not-a-token', projectId), null);
    const before = fetches();
    assert.equal(
      await verify(await idToken({}, { kid: 'rotated' }), projectId),
      null,
    );
    assert.equal(
      fetches(),
      before,
      'an unknown key respects the refresh cooldown',
    );
  });

  void it('rejects a signed pooled identity instead of using its physical Firebase subject', async () => {
    const { verify } = certificateFixture();
    const pooled = await idToken({ e2ePoolUserID: 'e2etestApplicationAlias' });
    assert.equal(await verify(pooled, projectId), null);
    assert.ok(await verify(await idToken({}), projectId));
  });

  void it('fails when the signing certificates are unavailable', async () => {
    const verify = createFirebaseVerifier({
      fetch: () => Promise.resolve(new Response('down', { status: 503 })),
      now: () => now,
    });
    await assert.rejects(verify(await idToken({}), projectId), /HTTP 503/u);
  });
});

void it('coalesces cold requests and rejects missing IDs without a download', async () => {
  const f = certificateFixture();
  const valid = await idToken({});
  const missing = await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256' })
    .sign(await importPKCS8(testPrivateKey, 'RS256'));
  assert.equal(await f.verify(missing, projectId), null);
  assert.equal(f.fetches(), 0);
  const users = await Promise.all(
    Array.from({ length: 5 }, () => f.verify(valid, projectId)),
  );
  assert.ok(users.every((user) => user?.account === 'firebase-user-1'));
  assert.equal(f.fetches(), 1);
});

void it('bounds fresh-cache misses across different IDs and successive bursts', async () => {
  const f = certificateFixture();
  const valid = await idToken({});
  await f.verify(valid, projectId);
  const unknown = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      idToken({}, { kid: `unknown-${String(i)}` }),
    ),
  );
  const miss = () =>
    Promise.all(unknown.map((token) => f.verify(token, projectId)));
  assert.deepEqual(await miss(), Array(5).fill(null));
  assert.equal(f.fetches(), 1);
  f.advance(30_000);
  assert.deepEqual(await miss(), Array(5).fill(null));
  assert.equal(f.fetches(), 2, 'one refresh shared by simultaneous misses');
  for (const token of unknown)
    assert.equal(await f.verify(token, projectId), null);
  f.advance(29_999);
  await miss();
  assert.equal(f.fetches(), 2, 'different IDs cannot bypass the cooldown');
  assert.ok(await f.verify(valid, projectId));
  f.advance(1);
  await miss();
  assert.equal(f.fetches(), 3);
});

void it('keeps known keys available during a shared legitimate rotation', async () => {
  const f = certificateFixture();
  const valid = await idToken({});
  const rotated = await idToken({}, { kid: 'key-2' });
  await f.verify(valid, projectId);
  assert.equal(await f.verify(rotated, projectId), null);
  f.advance(30_000);
  const reply = Promise.withResolvers<Response>();
  f.respond(() => reply.promise);
  const rotating = Array.from({ length: 5 }, () =>
    f.verify(rotated, projectId),
  );
  assert.equal(f.fetches(), 2);
  assert.ok(
    await f.verify(valid, projectId),
    'known keys do not wait for refresh',
  );
  // A slow refresh must remain shared even past the minimum interval.
  f.advance(31_000);
  rotating.push(f.verify(rotated, projectId));
  assert.equal(f.fetches(), 2);
  reply.resolve(
    Response.json(
      { 'key-1': testCertificate, 'key-2': testCertificate },
      { headers: { 'Cache-Control': 'max-age=3600' } },
    ),
  );
  assert.ok(
    (await Promise.all(rotating)).every(
      (user) => user?.account === 'firebase-user-1',
    ),
  );
  assert.equal(f.fetches(), 2);
  assert.ok(await f.verify(rotated, projectId));
});

void it('coalesces failures, bounds retries and recovers after the interval', async () => {
  const f = certificateFixture();
  const valid = await idToken({});
  f.respond(() =>
    Promise.resolve(new Response('unavailable', { status: 503 })),
  );
  const failures = await Promise.allSettled(
    Array.from({ length: 5 }, () => f.verify(valid, projectId)),
  );
  assert.ok(failures.every((result) => result.status === 'rejected'));
  assert.equal(f.fetches(), 1);
  await assert.rejects(f.verify(valid, projectId), /cooling down/u);
  assert.equal(f.fetches(), 1);
  f.advance(30_000);
  f.respond(() => Promise.resolve(Response.json({ 'key-1': testCertificate })));
  assert.ok(await f.verify(valid, projectId));
  assert.equal(f.fetches(), 2);
});

void it('retains fresh known keys after refresh failure but never uses expired keys', async () => {
  const f = certificateFixture();
  const valid = await idToken({});
  const unknown = await idToken({}, { kid: 'unknown' });
  f.respond(() =>
    Promise.resolve(
      Response.json(
        { 'key-1': testCertificate },
        { headers: { 'Cache-Control': 'max-age=60' } },
      ),
    ),
  );
  await f.verify(valid, projectId);
  f.advance(30_000);
  f.respond(() =>
    Promise.resolve(new Response('unavailable', { status: 503 })),
  );
  await assert.rejects(f.verify(unknown, projectId), /HTTP 503/u);
  assert.ok(await f.verify(valid, projectId));
  assert.equal(await f.verify(unknown, projectId), null);
  f.advance(30_000);
  await assert.rejects(f.verify(valid, projectId), /HTTP 503/u);
  assert.equal(f.fetches(), 3);
  await assert.rejects(f.verify(valid, projectId), /cooling down/u);
  assert.equal(f.fetches(), 3);
});

void it('does not serve certificates past a shorter upstream cache lifetime', async () => {
  const f = certificateFixture();
  const valid = await idToken({});
  f.respond(() =>
    Promise.resolve(
      Response.json(
        { 'key-1': testCertificate },
        { headers: { 'Cache-Control': 'max-age=1' } },
      ),
    ),
  );
  assert.ok(await f.verify(valid, projectId));
  f.advance(1_000);
  await assert.rejects(f.verify(valid, projectId), /cooling down/u);
  assert.equal(f.fetches(), 1);
  f.advance(29_000);
  assert.ok(await f.verify(valid, projectId));
  assert.equal(f.fetches(), 2);
});

void describe('browser sessions', () => {
  function memoryStore(): SessionStore {
    const values = new Map<
      string,
      { readonly value: string; readonly expiration: number }
    >();
    return {
      get: (key) => Promise.resolve(values.get(key)?.value ?? null),
      put: (key, value, options = { expiration: Infinity }) => {
        let expiration = Infinity;
        if ('expiration' in options) expiration = options.expiration;
        else if ('expirationTtl' in options)
          expiration = Math.floor(Date.now() / 1000) + options.expirationTtl;
        values.set(key, { value, expiration });
        return Promise.resolve();
      },
      delete: (key) => {
        values.delete(key);
        return Promise.resolve();
      },
      list: ({ prefix, limit }) =>
        Promise.resolve({
          keys: [...values]
            .filter(([name]) => name.startsWith(prefix))
            .slice(0, limit)
            .map(([name, { expiration }]) => ({ name, expiration })),
        }),
    };
  }

  async function sessionRequest(store: SessionStore): Promise<Request> {
    const { cookie } = await createSession(store, {
      account: 'firebase-user-1',
      email: null,
    });
    return new Request('https://mcp.example.com/', {
      headers: { Cookie: cookie.split(';')[0] ?? '' },
    });
  }

  void it('reads the account, hashed identity and exact expiry from the cookie it set', async () => {
    const store = memoryStore();
    const { cookie: setCookie, session: minted } = await createSession(store, {
      account: 'firebase-user-1',
      email: null,
    });
    assert.match(setCookie, /HttpOnly; SameSite=None$/u);
    const cookie = setCookie.split(';')[0] ?? '';
    const request = new Request('https://mcp.example.com/monitor/', {
      headers: { Cookie: `other=1; ${cookie}` },
    });
    const value = cookie.slice('__Host-ventrilo-session='.length);
    const id = createHash('sha256').update(value).digest('hex');
    const session = await readSession(store, request);
    const {
      keys: [key],
    } = await store.list({ prefix: 'ventrilo-session:', limit: 1 });
    assert.ok(key?.expiration !== undefined);
    const expiresAt = key.expiration * 1000;
    assert.equal(key.name, `ventrilo-session:${id}`);
    assert.deepEqual(session, {
      account: 'firebase-user-1',
      email: null,
      id,
      expiresAt,
    });
    assert.ok(session);
    assert.deepEqual(minted, {
      account: session.account,
      id: session.id,
      expiresAt,
    });
    assert.equal(await browserSessionExpiry(store, session), expiresAt);
  });

  void it('honors the expiry recorded in a session even if KV still returns it', async () => {
    const store = memoryStore();
    const request = await sessionRequest(store);
    const session = await readSession(store, request);
    assert.ok(session);
    const { account, email, id } = session;
    const expiresAt = Date.now() - 1;
    await store.put(
      `ventrilo-session:${id}`,
      JSON.stringify({ account, email, expiresAt }),
      { expirationTtl: 60 },
    );
    assert.equal(await readSession(store, request), null);
    assert.equal(
      await browserSessionExpiry(store, { ...session, expiresAt }),
      null,
    );
  });

  void it('requires the exact active KV entry for a session created without a recorded expiry', async () => {
    const store = memoryStore();
    const request = await sessionRequest(store);
    const session = await readSession(store, request);
    assert.ok(session);
    const { account, email, id } = session;
    const name = `ventrilo-session:${id}`;
    const expiration = Math.floor(Date.now() / 1000) + 60;
    await store.put(name, JSON.stringify({ account, email }), { expiration });
    const legacy = await readSession(store, request);
    assert.deepEqual(legacy, { account, email, id });
    assert.ok(legacy);
    assert.equal(await browserSessionExpiry(store, legacy), expiration * 1000);
    await store.delete(name);
    await store.put(`${name}-unrelated`, JSON.stringify({ account, email }), {
      expiration,
    });
    assert.equal(await browserSessionExpiry(store, legacy), null);
  });

  void it('fences a setup page’s enrollment check to the account that rendered it', async () => {
    const url = 'https://mcp.example.com/monitor/browser-enrollment';
    const request = new Request(url, {
      headers: {
        [setupAccountHeader]: await setupAccountStamp('firebase-user-1'),
      },
    });
    assert.equal(await isSetupAccountCurrent(request, 'firebase-user-1'), true);
    assert.equal(
      await isSetupAccountCurrent(request, 'firebase-user-2'),
      false,
    );
    assert.equal(
      await isSetupAccountCurrent(new Request(url), 'firebase-user-1'),
      false,
    );
  });

  void it('has no session without a known cookie', async () => {
    const store = memoryStore();
    for (const cookie of [
      '',
      '__Host-ventrilo-session=short',
      `__Host-ventrilo-session=${'a'.repeat(43)}`,
    ])
      assert.equal(
        await readSession(
          store,
          new Request('https://mcp.example.com/', {
            headers: { Cookie: cookie },
          }),
        ),
        null,
      );
  });

  void it('retires only the current browser session before deleting it', async () => {
    const store = memoryStore();
    const request = await sessionRequest(store);
    const otherRequest = await sessionRequest(store);
    const current = await readSession(store, request);
    const other = await readSession(store, otherRequest);
    assert.ok(current?.expiresAt !== undefined && other !== null);
    assert.notEqual(current.id, other.id);
    const failure = new Error('Revocation storage unavailable.');
    function failRetirement(): Promise<never> {
      return Promise.reject(failure);
    }
    await assert.rejects(endSession(store, request, failRetirement), failure);
    assert.deepEqual(await readSession(store, request), current);
    const { account, id, expiresAt } = current;
    async function retireSession(retired: {
      account: string;
      id: string;
      expiresAt: number;
    }): Promise<void> {
      assert.deepEqual(retired, { account, id, expiresAt });
      assert.deepEqual(await readSession(store, request), current);
    }
    assert.match(await endSession(store, request, retireSession), /Max-Age=0/u);
    assert.equal(await readSession(store, request), null);
    assert.deepEqual(await readSession(store, otherRequest), other);
  });

  void it('removes a late Terms record when account deletion wins the write', async () => {
    const store = memoryStore();
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const put = store.put.bind(store);
    store.put = async (key, value, options) => {
      entered.resolve(undefined);
      await release.promise;
      await put(key, value, options);
    };
    let deleted = false;
    const isDeleted = () => Promise.resolve(deleted);
    const writing = acceptTerms(store, 'account-a', isDeleted);
    await entered.promise;
    deleted = true;
    release.resolve(undefined);
    await assert.rejects(writing, /account has been deleted/u);
    assert.equal(await hasAcceptedTerms(store, 'account-a'), false);
  });

  void it('caps active browser sessions at 20 FIFO by expiresAt, preserves replaced session slot, rolls back on retire failure, fences deletion, and parses index entries tolerantly', async (t) => {
    let clock = Date.UTC(2026, 10, 17, 12, 0, 0);
    function currentClock(): number {
      return clock;
    }
    t.mock.method(Date, 'now', currentClock);
    const store = memoryStore();
    const retired: string[] = [];
    let failRetire = false;
    function recordRetired(evicted: { readonly id: string }): Promise<void> {
      if (failRetire) return Promise.reject(new Error('DO unavailable'));
      retired.push(evicted.id);
      return Promise.resolve();
    }
    function noopRetire(): Promise<void> {
      return Promise.resolve();
    }
    const cookies: string[] = [];
    const ids: string[] = [];
    for (let index = 0; index < maxSessionsPerAccount; index += 1) {
      clock += 1_000;
      const created = await createSession(
        store,
        { account: 'account-fifo', email: null },
        { retireEvicted: recordRetired },
      );
      cookies.push(created.cookie.split(';')[0] ?? '');
      ids.push(created.session.id);
    }
    assert.equal(retired.length, 0);
    const firstId = ids[0];
    const secondId = ids[1];
    assert.ok(firstId !== undefined && secondId !== undefined);

    // Re-login carrying an existing cookie excludes that replacing session from the cap (0 evictions).
    clock += 1_000;
    const reloginReq = new Request('https://mcp.example.com/', {
      headers: { Cookie: cookies[0] ?? '' },
    });
    const replacingSessionId = await requestSessionId(reloginReq);
    assert.equal(replacingSessionId, firstId);
    const relogin = await createSession(
      store,
      { account: 'account-fifo', email: null },
      { retireEvicted: recordRetired, replacingSessionId },
    );
    assert.equal(retired.length, 0);
    await endSession(store, reloginReq, noopRetire);
    cookies[0] = relogin.cookie.split(';')[0] ?? '';

    // If retiring the oldest session fails, the unpublished new session is cleaned up and the oldest stays indexed.
    async function sortedSessionKeys(target: SessionStore): Promise<string[]> {
      const listed = await target.list({
        prefix: 'ventrilo-session:',
        limit: 100,
      });
      const names: string[] = [];
      for (const entry of listed.keys) names.push(entry.name);
      return names.sort();
    }
    clock += 1_000;
    const sessionKeysBefore = await sortedSessionKeys(store);
    failRetire = true;
    await assert.rejects(
      createSession(
        store,
        { account: 'account-fifo', email: null },
        { retireEvicted: recordRetired },
      ),
      /DO unavailable/u,
    );
    failRetire = false;
    assert.deepEqual(await sortedSessionKeys(store), sessionKeysBefore);
    assert.notEqual(
      await readSession(
        store,
        new Request('https://mcp.example.com/', {
          headers: { Cookie: cookies[1] ?? '' },
        }),
      ),
      null,
    );

    // On retry, the oldest remaining session (secondId) is retired and deleted before updating the index.
    clock += 1_000;
    await createSession(
      store,
      { account: 'account-fifo', email: null },
      { retireEvicted: recordRetired },
    );
    assert.deepEqual(retired, [secondId]);
    assert.equal(
      await readSession(
        store,
        new Request('https://mcp.example.com/', {
          headers: { Cookie: cookies[1] ?? '' },
        }),
      ),
      null,
    );

    // Signing out frees a slot so the next sign-in does not evict anyone.
    await endSession(
      store,
      new Request('https://mcp.example.com/', {
        headers: { Cookie: cookies[0] },
      }),
      noopRetire,
    );
    clock += 1_000;
    await createSession(
      store,
      { account: 'account-fifo', email: null },
      { retireEvicted: recordRetired },
    );
    assert.equal(retired.length, 1);

    // Tolerant z.looseObject index parsing skips a single malformed element, preserves additive fields,
    // and handles >64 entries without wiping the index.
    const tolerantStore = memoryStore();
    const futureEntries: {
      readonly id: string;
      readonly expiresAt: number;
      readonly futureField: string;
    }[] = [];
    for (let index = 0; index < 70; index += 1) {
      futureEntries.push({
        id: index.toString(16).padStart(64, '0'),
        expiresAt: clock + (index + 1) * 60_000,
        futureField: `keep-${String(index)}`,
      });
    }
    await tolerantStore.put(
      accountSessionsKey('account-tolerant'),
      JSON.stringify([{ bad: true }, ...futureEntries]),
    );
    const evictedFromLarge: string[] = [];
    await createSession(
      tolerantStore,
      { account: 'account-tolerant', email: null },
      {
        retireEvicted: (evicted) => {
          evictedFromLarge.push(evicted.id);
          return Promise.resolve();
        },
      },
    );
    assert.equal(evictedFromLarge.length, 51);
    const savedRaw = await tolerantStore.get(
      accountSessionsKey('account-tolerant'),
    );
    assert.ok(savedRaw !== null);
    const savedList = z
      .array(z.looseObject({ futureField: z.string().optional() }))
      .parse(JSON.parse(savedRaw));
    assert.equal(savedList.length, maxSessionsPerAccount);
    assert.equal(savedList[0]?.futureField, 'keep-51');

    // Deletion fence prevents resurrecting session or index keys after account erasure (both immediate and late).
    function isActiveAccount(): Promise<boolean> {
      return Promise.resolve(false);
    }
    function isErasedAccount(): Promise<boolean> {
      return Promise.resolve(true);
    }
    const fencedStore = memoryStore();
    await assert.rejects(
      createSession(
        fencedStore,
        { account: 'account-deleted', email: null },
        { isDeleted: isErasedAccount },
      ),
      AccountDeletedError,
    );
    assert.equal(
      await fencedStore.get(accountSessionsKey('account-deleted')),
      null,
    );

    let lateCreateChecks = 0;
    function isDeletedOnSecondCreateCheck(): Promise<boolean> {
      lateCreateChecks += 1;
      // Call 1 (session write) passes; call 2 (writeAccountSessions) trips the late deletion fence.
      return Promise.resolve(lateCreateChecks >= 2);
    }
    const lateCreateStore = memoryStore();
    await assert.rejects(
      createSession(
        lateCreateStore,
        { account: 'account-late-deleted', email: null },
        { isDeleted: isDeletedOnSecondCreateCheck },
      ),
      AccountDeletedError,
    );
    assert.equal(lateCreateChecks, 2);
    assert.equal(
      await lateCreateStore.get(accountSessionsKey('account-late-deleted')),
      null,
    );
    assert.deepEqual(await sortedSessionKeys(lateCreateStore), []);

    // discardSession removes its entry from ventrilo-account-sessions:<account> and deletes the key when empty.
    const discardStore = memoryStore();
    const firstDiscard = await createSession(discardStore, {
      account: 'account-discard',
      email: null,
    });
    const secondDiscard = await createSession(discardStore, {
      account: 'account-discard',
      email: null,
    });
    await discardSession(
      discardStore,
      firstDiscard.session.id,
      'account-discard',
      isActiveAccount,
    );
    assert.equal(
      await discardStore.get(`ventrilo-session:${firstDiscard.session.id}`),
      null,
    );
    const afterFirstDiscard = await discardStore.get(
      accountSessionsKey('account-discard'),
    );
    assert.ok(afterFirstDiscard !== null);
    const remainingIds: string[] = [];
    for (const entry of z
      .array(z.object({ id: z.string() }))
      .parse(JSON.parse(afterFirstDiscard)))
      remainingIds.push(entry.id);
    assert.deepEqual(remainingIds, [secondDiscard.session.id]);
    await discardSession(
      discardStore,
      secondDiscard.session.id,
      'account-discard',
      isActiveAccount,
    );
    assert.equal(
      await discardStore.get(`ventrilo-session:${secondDiscard.session.id}`),
      null,
    );
    assert.equal(
      await discardStore.get(accountSessionsKey('account-discard')),
      null,
    );

    // removeAccountSession honors both pre-write and post-write late isDeleted() fences during endSession/discardSession.
    const lateRemoveStore = memoryStore();
    const removedA = await createSession(lateRemoveStore, {
      account: 'account-remove-late',
      email: null,
    });
    await createSession(lateRemoveStore, {
      account: 'account-remove-late',
      email: null,
    });
    let lateRemoveChecks = 0;
    function isDeletedOnSecondRemoveCheck(): Promise<boolean> {
      lateRemoveChecks += 1;
      // Call 1 (before reading/rewriting index) passes; call 2 (after store.put) trips the late fence.
      return Promise.resolve(lateRemoveChecks >= 2);
    }
    await endSession(
      lateRemoveStore,
      new Request('https://mcp.example.com/', {
        headers: { Cookie: removedA.cookie.split(';')[0] ?? '' },
      }),
      noopRetire,
      { isDeleted: isDeletedOnSecondRemoveCheck },
    );
    assert.equal(lateRemoveChecks, 2);
    assert.equal(
      await lateRemoveStore.get(`ventrilo-session:${removedA.session.id}`),
      null,
    );
    assert.equal(
      await lateRemoveStore.get(accountSessionsKey('account-remove-late')),
      null,
    );

    const earlyRemoveStore = memoryStore();
    const earlyA = await createSession(earlyRemoveStore, {
      account: 'account-remove-early',
      email: null,
    });
    await createSession(earlyRemoveStore, {
      account: 'account-remove-early',
      email: null,
    });
    await discardSession(
      earlyRemoveStore,
      earlyA.session.id,
      'account-remove-early',
      isErasedAccount,
    );
    assert.equal(
      await earlyRemoveStore.get(`ventrilo-session:${earlyA.session.id}`),
      null,
    );
    assert.equal(
      await earlyRemoveStore.get(accountSessionsKey('account-remove-early')),
      null,
    );
  });

  void it('consolidates same-account replacement into one KV index write, updates cross-account indices separately, and restores unretired entries on rollback', async (t) => {
    let clock = Date.UTC(2026, 10, 17, 13, 0, 0);
    function currentClock(): number {
      return clock;
    }
    t.mock.method(Date, 'now', currentClock);
    const baseStore = memoryStore();
    const indexWrites = new Map<string, number>();
    function recordWrite(key: string): void {
      if (key.startsWith('ventrilo-account-sessions:'))
        indexWrites.set(key, (indexWrites.get(key) ?? 0) + 1);
    }
    const store: SessionStore = {
      get: (key) => baseStore.get(key),
      put: (key, value, options) => {
        recordWrite(key);
        return baseStore.put(key, value, options);
      },
      delete: (key) => {
        recordWrite(key);
        return baseStore.delete(key);
      },
      list: (options) => baseStore.list(options),
    };
    const retired: string[] = [];
    function recordRetired(session: { readonly id: string }): Promise<void> {
      retired.push(session.id);
      return Promise.resolve();
    }
    async function indexedIds(account: string): Promise<string[]> {
      const raw = await store.get(accountSessionsKey(account));
      if (raw === null) return [];
      const ids: string[] = [];
      for (const entry of z
        .array(z.object({ id: z.string() }))
        .parse(JSON.parse(raw)))
        ids.push(entry.id);
      return ids;
    }

    // Seed account-a right at the 20-session cap.
    const cookiesA: string[] = [];
    const idsA: string[] = [];
    for (let index = 0; index < maxSessionsPerAccount; index += 1) {
      clock += 1_000;
      const created = await createSession(
        store,
        { account: 'account-a', email: null },
        { retireEvicted: recordRetired },
      );
      cookiesA.push(created.cookie.split(';')[0] ?? '');
      idsA.push(created.session.id);
    }
    const oldIdA = idsA[0];
    assert.ok(oldIdA !== undefined);
    indexWrites.clear();

    // Same-account replacement performs exactly 1 write to ventrilo-account-sessions:account-a
    // and evicts 0 unrelated sessions at cap 20.
    clock += 1_000;
    const sameReq = new Request('https://mcp.example.com/', {
      headers: { Cookie: cookiesA[0] ?? '' },
    });
    const replacingId = await requestSessionId(sameReq);
    assert.equal(replacingId, oldIdA);
    const createdSame = await createSession(
      store,
      { account: 'account-a', email: null },
      { retireEvicted: recordRetired, replacingSessionId: replacingId },
    );
    assert.equal(createdSame.replaced?.id, oldIdA);
    await endSession(store, sameReq, recordRetired, {
      skipIndexRemoval: { account: 'account-a', id: replacingId },
    });
    assert.equal(indexWrites.get(accountSessionsKey('account-a')), 1);
    assert.deepEqual(retired, [oldIdA]);
    assert.equal(await store.get(`ventrilo-session:${oldIdA}`), null);
    const idsAfterSame = await indexedIds('account-a');
    assert.equal(idsAfterSame.length, maxSessionsPerAccount);
    assert.equal(idsAfterSame.includes(oldIdA), false);
    assert.equal(idsAfterSame.includes(createdSame.session.id), true);
    for (const survivor of idsA.slice(1))
      assert.equal(idsAfterSame.includes(survivor), true);

    // Cross-account replacement writes account-b's index once and account-old's index once.
    clock += 1_000;
    const oldCross = await createSession(store, {
      account: 'account-old',
      email: null,
    });
    clock += 1_000;
    const keepCross = await createSession(store, {
      account: 'account-old',
      email: null,
    });
    indexWrites.clear();
    retired.length = 0;
    const crossReq = new Request('https://mcp.example.com/', {
      headers: { Cookie: oldCross.cookie.split(';')[0] ?? '' },
    });
    const crossReplacingId = await requestSessionId(crossReq);
    assert.equal(crossReplacingId, oldCross.session.id);
    clock += 1_000;
    const createdCross = await createSession(
      store,
      { account: 'account-new', email: null },
      { retireEvicted: recordRetired, replacingSessionId: crossReplacingId },
    );
    assert.equal(createdCross.replaced, undefined);
    await endSession(store, crossReq, recordRetired, {
      skipIndexRemoval: { account: 'account-new', id: crossReplacingId },
    });
    assert.equal(indexWrites.get(accountSessionsKey('account-new')), 1);
    assert.equal(indexWrites.get(accountSessionsKey('account-old')), 1);
    assert.deepEqual(retired, [oldCross.session.id]);
    assert.equal(
      await store.get(`ventrilo-session:${oldCross.session.id}`),
      null,
    );
    assert.deepEqual(await indexedIds('account-old'), [keepCross.session.id]);
    assert.deepEqual(await indexedIds('account-new'), [
      createdCross.session.id,
    ]);

    // Rollback via discardSession removes the unpublished session and restores the unretired replaced entry.
    clock += 1_000;
    const rollbackExisting = await createSession(store, {
      account: 'account-rollback',
      email: null,
    });
    clock += 1_000;
    const rollbackPending = await createSession(
      store,
      { account: 'account-rollback', email: null },
      { replacingSessionId: rollbackExisting.session.id },
    );
    assert.equal(rollbackPending.replaced?.id, rollbackExisting.session.id);
    await discardSession(
      store,
      rollbackPending.session.id,
      'account-rollback',
      undefined,
      rollbackPending.replaced,
    );
    assert.equal(
      await store.get(`ventrilo-session:${rollbackPending.session.id}`),
      null,
    );
    assert.notEqual(
      await store.get(`ventrilo-session:${rollbackExisting.session.id}`),
      null,
    );
    assert.deepEqual(await indexedIds('account-rollback'), [
      rollbackExisting.session.id,
    ]);
  });
});

void describe('setup links', () => {
  void it("pre-fills Claude with this Worker's MCP URL", () => {
    const links = setupLinks('https://mcp-example.example.com');
    const claude = new URL(links.claude);
    assert.equal(claude.searchParams.get('modal'), 'add-custom-connector');
    assert.equal(
      claude.searchParams.get('connectorUrl'),
      'https://mcp-example.example.com/mcp',
    );
    assert.equal(links.chatgpt, 'https://chatgpt.com/plugins');
  });
});

void describe('extension installation', () => {
  void it('offers the store listing or the unpacked build, nothing else', () => {
    assert.deepEqual(
      extensionInstallSchema.parse({
        store: 'https://chromewebstore.google.com/detail/x',
      }),
      { store: 'https://chromewebstore.google.com/detail/x' },
    );
    assert.deepEqual(extensionInstallSchema.parse({ unpacked: 'dist/x' }), {
      unpacked: 'dist/x',
    });
    for (const install of [
      undefined,
      {},
      { store: 'http://example.com' },
      { store: 'https://a.example', unpacked: 'dist/x' },
    ])
      assert.equal(extensionInstallSchema.safeParse(install).success, false);
  });
});
