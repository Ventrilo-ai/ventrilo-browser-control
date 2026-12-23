import assert from 'node:assert/strict';
import { it } from 'node:test';
import { z } from 'zod';
import type { DurableObjectNamespace } from '@cloudflare/workers-types/index.ts';
import {
  allowAppGrant,
  appOnboardingReceipt,
  hasConnectedAppGrant,
  readAppGrantStates,
  readExchangedAppGrants,
  readRevokedApps,
  recordAppGrantExchange,
  revokeAppGrant,
} from '../../src/browser-bridge/server.ts';
import {
  clearAppGrantStates,
  respondAppGrant,
} from '../../src/browser-bridge/app-grants.ts';

function accountNotDeleted(): boolean {
  return false;
}
function unavailable(): never {
  throw new Error('Unexpected account bridge operation.');
}

void it('permanent account erasure removes connected-app access records and preserves the account fence', () => {
  const records = new Map<string, unknown>([
    ['ai-app-grant:first', { revoked: true, lastUsedAt: null }],
    ['ai-app-grant:second', { revoked: false, lastUsedAt: 123 }],
    ['ai-app-grant:exchanged:second', 123],
    ['ai-app-grant:recent-exchanges', { second: 999 }],
    ['account-deletion', { erased: false }],
    ['credential-cleanup-progress', { revision: 1, position: null }],
  ]);
  const list: Parameters<typeof clearAppGrantStates>[0]['list'] = function* (
    options,
  ) {
    assert.equal(options.prefix, 'ai-app-grant:');
    for (const [key] of records)
      if (key.startsWith(options.prefix)) yield [key, undefined];
  };
  clearAppGrantStates({ list, delete: (key) => records.delete(key) });
  assert.deepEqual(
    [...records],
    [
      ['account-deletion', { erased: false }],
      ['credential-cleanup-progress', { revision: 1, position: null }],
    ],
  );
});

void it('does not acknowledge failed connected-app record erasure', () => {
  const failure = new Error('Storage unavailable.');
  const list: Parameters<typeof clearAppGrantStates>[0]['list'] = function* () {
    yield ['ai-app-grant:first', undefined];
  };
  assert.throws(() => {
    clearAppGrantStates({
      list,
      delete() {
        throw failure;
      },
    });
  }, failure);
});

void it('tracks use, revokes account grants only through a current hosted session, and rejects grantId revocations with 403', async (context) => {
  const account = 'account-a';
  const otherAccount = 'account-b';
  const sessionId = 'a'.repeat(64);
  const start = new Date('2026-11-23T12:00:00Z').getTime();
  const changed = context.mock.fn();
  context.mock.timers.enable({ apis: ['Date'], now: start });
  const session = { id: sessionId, expiresAt: start + 200_000 };
  const hostedActor = { account, session };
  const storage = new Map<string, Map<string, unknown>>();
  let signedOut = false;
  function isSessionCurrent(binding: { id: string; expiresAt: number }) {
    return (
      binding.id === sessionId && binding.expiresAt > Date.now() && !signedOut
    );
  }
  const namespace: DurableObjectNamespace = {
    newUniqueId: unavailable,
    idFromName: unavailable,
    idFromString: unavailable,
    get: unavailable,
    jurisdiction: unavailable,
    getByName(owner) {
      const stub: ReturnType<DurableObjectNamespace['getByName']> = {
        id: { toString: () => owner, equals: () => false },
        connect: unavailable,
        fetch: unavailable,
      };
      const records = storage.get(owner) ?? new Map<string, unknown>();
      storage.set(owner, records);
      const grantStorage = {
        list: ({ prefix }: { prefix: string }) =>
          [...records].filter(([key]) => key.startsWith(prefix)),
        get: (key: string) => records.get(key),
        put: (key: string, value: unknown) => {
          records.set(key, value);
        },
      };
      context.mock.method(stub, 'fetch', (url: unknown, input: unknown) => {
        const init = z
          .object({
            method: z.string(),
            headers: z.record(z.string(), z.string()),
            body: z.string(),
          })
          .parse(input);
        assert.equal(init.headers['X-Ventrilo-Owner'], owner);
        return respondAppGrant(
          new Request(z.string().parse(url), init),
          grantStorage,
          isSessionCurrent,
          accountNotDeleted,
          changed,
        );
      });
      return stub;
    },
  };

  const chosen = 'chosen-grant';
  const sibling = 'sibling-grant';
  assert.equal(await allowAppGrant(namespace, account, chosen, false), true);
  assert.equal(
    await hasConnectedAppGrant(namespace, account, {
      includeRecent: true,
      trackedIds: [chosen],
      legacyIds: [],
    }),
    false,
  );
  assert.equal(
    await hasConnectedAppGrant(namespace, account, {
      includeRecent: false,
      trackedIds: [],
      legacyIds: [chosen],
    }),
    true,
  );
  assert.deepEqual(await readAppGrantStates(namespace, account, [chosen]), [
    { id: chosen, revoked: false, lastUsedAt: null },
  ]);
  assert.equal(changed.mock.callCount(), 0);
  const firstAttempt = crypto.randomUUID();
  const overlapAttempt = crypto.randomUUID();
  assert.equal(
    await recordAppGrantExchange(namespace, account, chosen, {
      attempt: firstAttempt,
      session: sessionId,
    }),
    'recorded',
  );
  assert.equal(changed.mock.callCount(), 1);
  assert.equal(
    await appOnboardingReceipt(
      namespace,
      account,
      sessionId,
      firstAttempt,
      'check-onboarding',
    ),
    true,
  );
  assert.deepEqual(
    await readExchangedAppGrants(namespace, account, [
      chosen,
      'unexchanged-grant',
    ]),
    new Set([chosen]),
  );
  // A subsequent or overlapping exchange also confirms its Monitor handoff.
  assert.equal(
    await recordAppGrantExchange(namespace, account, 'overlap-grant', {
      attempt: overlapAttempt,
      session: sessionId,
    }),
    'recorded',
  );
  assert.equal(
    await appOnboardingReceipt(
      namespace,
      account,
      sessionId,
      overlapAttempt,
      'check-onboarding',
    ),
    true,
  );
  assert.equal(
    await revokeAppGrant(namespace, hostedActor, 'overlap-grant'),
    true,
  );
  assert.equal(
    await hasConnectedAppGrant(namespace, account, {
      includeRecent: true,
      trackedIds: [],
      legacyIds: [],
    }),
    true,
  );
  assert.equal(
    await hasConnectedAppGrant(namespace, otherAccount, {
      includeRecent: true,
      trackedIds: [],
      legacyIds: [],
    }),
    false,
  );
  assert.deepEqual(await readAppGrantStates(namespace, account, [chosen]), [
    { id: chosen, revoked: false, lastUsedAt: null },
  ]);
  assert.equal(storage.get(account)?.get(`ai-app-grant:${chosen}`), undefined);
  const attempt = crypto.randomUUID();
  assert.equal(
    await appOnboardingReceipt(
      namespace,
      account,
      sessionId,
      attempt,
      'check-onboarding',
    ),
    false,
  );
  assert.equal(
    await appOnboardingReceipt(
      namespace,
      account,
      sessionId,
      attempt,
      'record-onboarding',
    ),
    true,
  );
  assert.equal(
    await appOnboardingReceipt(
      namespace,
      account,
      sessionId,
      attempt,
      'check-onboarding',
    ),
    true,
  );
  assert.equal(
    await appOnboardingReceipt(
      namespace,
      account,
      'b'.repeat(64),
      attempt,
      'check-onboarding',
    ),
    false,
  );
  assert.equal(
    await appOnboardingReceipt(
      namespace,
      otherAccount,
      sessionId,
      attempt,
      'check-onboarding',
    ),
    false,
  );
  assert.equal(
    await appOnboardingReceipt(
      namespace,
      account,
      sessionId,
      crypto.randomUUID(),
      'check-onboarding',
    ),
    false,
  );
  assert.equal(await allowAppGrant(namespace, account, chosen, true), true);
  context.mock.timers.tick(10_000);
  assert.equal(await allowAppGrant(namespace, account, chosen, true), true);
  assert.deepEqual(await readAppGrantStates(namespace, account, [chosen]), [
    { id: chosen, revoked: false, lastUsedAt: start },
  ]);
  context.mock.timers.tick(50_000);
  assert.equal(await allowAppGrant(namespace, account, chosen, true), true);
  assert.deepEqual(await readAppGrantStates(namespace, account, [chosen]), [
    { id: chosen, revoked: false, lastUsedAt: start + 60_000 },
  ]);

  signedOut = true;
  assert.equal(await revokeAppGrant(namespace, hostedActor, chosen), false);
  signedOut = false;
  assert.equal(
    await revokeAppGrant(
      namespace,
      { account, session: { ...session, expiresAt: start } },
      chosen,
    ),
    false,
  );
  assert.equal(await allowAppGrant(namespace, account, chosen, false), true);
  const app = {
    id: chosen,
    name: 'Example',
    publisherHost: null,
    redirectHost: null,
    revoked: false,
    lastUsedAt: null,
    connectedAt: start,
  };
  assert.equal(await revokeAppGrant(namespace, hostedActor, chosen, app), true);
  assert.equal(
    await hasConnectedAppGrant(namespace, account, {
      includeRecent: true,
      trackedIds: [chosen],
      legacyIds: [],
    }),
    false,
  );
  // Recording an exchange on an already-revoked grant never restores it.
  assert.equal(
    await recordAppGrantExchange(namespace, account, chosen),
    'recorded',
  );
  assert.equal(
    await hasConnectedAppGrant(namespace, account, {
      includeRecent: true,
      trackedIds: [chosen],
      legacyIds: [],
    }),
    false,
  );
  assert.deepEqual(await readRevokedApps(namespace, account), [
    { ...app, revoked: true, revokedAt: Date.now() },
  ]);
  assert.deepEqual(await readRevokedApps(namespace, otherAccount), []);
  assert.equal(await allowAppGrant(namespace, account, chosen, false), false);
  assert.equal(await allowAppGrant(namespace, account, chosen, true), false);
  // MCP OAuth grantId actors are rejected with HTTP 403 at the DO boundary.
  const grantIdRevoke = await namespace
    .getByName(account)
    .fetch('https://browser/app-grants', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Ventrilo-Owner': account,
      },
      body: JSON.stringify({
        kind: 'revoke',
        id: sibling,
        actor: { grantId: chosen },
      }),
    });
  assert.equal(grantIdRevoke.status, 403);
  assert.equal(await allowAppGrant(namespace, account, sibling, false), true);
  assert.equal(
    await allowAppGrant(namespace, otherAccount, chosen, false),
    true,
  );

  const ids = [
    chosen,
    ...Array.from({ length: 110 }, (_, index) => `grant-${String(index)}`),
    sibling,
  ];
  const states = await readAppGrantStates(namespace, account, ids);
  assert.deepEqual(
    states.map((state) => state.id),
    ids,
  );
  assert.deepEqual(states[0], {
    id: chosen,
    revoked: true,
    lastUsedAt: null,
  });
  assert.deepEqual(states.at(-1), {
    id: sibling,
    revoked: false,
    lastUsedAt: null,
  });

  assert.equal(
    await recordAppGrantExchange(namespace, account, sibling),
    'recorded',
  );
  assert.deepEqual(
    [...(await readExchangedAppGrants(namespace, account, ids))],
    [chosen, sibling],
  );
  assert.equal(
    await hasConnectedAppGrant(namespace, account, {
      includeRecent: true,
      trackedIds: [],
      legacyIds: [],
    }),
    true,
  );
  // After the 2-minute KV-lag window expires, recent-only checks stop short-circuiting,
  // while subsequent app exchanges still record onboarding receipts for Monitor handoff.
  context.mock.timers.tick(120_001);
  assert.equal(
    await hasConnectedAppGrant(namespace, account, {
      includeRecent: true,
      trackedIds: [],
      legacyIds: [],
    }),
    false,
  );
  const lateOverlapAttempt = crypto.randomUUID();
  assert.equal(
    await recordAppGrantExchange(namespace, account, 'late-overlap-grant', {
      attempt: lateOverlapAttempt,
      session: sessionId,
    }),
    'recorded',
  );
  assert.equal(
    await appOnboardingReceipt(
      namespace,
      account,
      sessionId,
      lateOverlapAttempt,
      'check-onboarding',
    ),
    true,
  );
  assert.equal(
    await revokeAppGrant(namespace, hostedActor, 'late-overlap-grant'),
    true,
  );
  assert.equal(
    await hasConnectedAppGrant(namespace, account, {
      includeRecent: false,
      trackedIds: ids,
      legacyIds: [],
    }),
    true,
  );

  const peer = 'peer-grant';
  assert.equal(await allowAppGrant(namespace, account, sibling, true), true);
  assert.equal(await allowAppGrant(namespace, account, peer, true), true);
  // Active grantId actors still receive HTTP 403 and cannot revoke peers or themselves.
  for (const target of [peer, sibling]) {
    const denied = await namespace
      .getByName(account)
      .fetch('https://browser/app-grants', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Ventrilo-Owner': account,
        },
        body: JSON.stringify({
          kind: 'revoke',
          id: target,
          actor: { grantId: sibling },
        }),
      });
    assert.equal(denied.status, 403);
  }
  assert.equal(await allowAppGrant(namespace, account, peer, false), true);
  assert.equal(await allowAppGrant(namespace, account, sibling, false), true);
  // Hosted browser session revokes peer and sibling cleanly.
  assert.equal(await revokeAppGrant(namespace, hostedActor, peer), true);
  assert.equal(await allowAppGrant(namespace, account, peer, false), false);
  assert.equal(await allowAppGrant(namespace, otherAccount, peer, false), true);
  assert.equal(await revokeAppGrant(namespace, hostedActor, sibling), true);
  assert.equal(await allowAppGrant(namespace, account, sibling, false), false);
});

for (const kind of ['allow', 'revoke', 'record-exchange'] as const) {
  void it(`rejects a late ${kind} body after account erasure without recreating app access records`, async () => {
    let deleted = false;
    const records = new Map<string, unknown>();
    const consumed = Promise.withResolvers<undefined>();
    const input = Promise.withResolvers<Uint8Array>();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        consumed.resolve(undefined);
        controller.enqueue(await input.promise);
        controller.close();
      },
    });
    const response = respondAppGrant(
      new Request('https://browser/app-grants', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        ...{ duplex: 'half' },
      }),
      {
        list: () => records.entries(),
        get: (key) => records.get(key),
        put: (key, value) => {
          records.set(key, value);
        },
      },
      () => true,
      () => deleted,
      unavailable,
    );
    await consumed.promise;
    deleted = true;
    let action: unknown;
    if (kind === 'allow') action = { kind, id: 'grant-a', recordUse: true };
    else if (kind === 'record-exchange') action = { kind, id: 'grant-a' };
    else
      action = {
        kind,
        id: 'grant-a',
        actor: {
          session: { id: 'a'.repeat(64), expiresAt: Date.now() + 60_000 },
        },
      };
    input.resolve(new TextEncoder().encode(JSON.stringify(action)));
    assert.equal((await response).status, 410);
    assert.equal(records.size, 0);
  });
}

void it('treats 400 from an older DO as empty in readExchangedAppGrants and fails on 410', async (context) => {
  const namespaceWithStatus = (status: number): DurableObjectNamespace => ({
    newUniqueId: unavailable,
    idFromName: unavailable,
    idFromString: unavailable,
    get: unavailable,
    jurisdiction: unavailable,
    getByName(owner) {
      const stub: ReturnType<DurableObjectNamespace['getByName']> = {
        id: { toString: () => owner, equals: () => false },
        connect: unavailable,
        fetch: unavailable,
      };
      context.mock.method(stub, 'fetch', () =>
        Promise.resolve(new Response(null, { status })),
      );
      return stub;
    },
  });

  assert.deepEqual(
    [
      ...(await readExchangedAppGrants(namespaceWithStatus(400), 'acct', [
        'g1',
      ])),
    ],
    [],
  );
  await assert.rejects(
    readExchangedAppGrants(namespaceWithStatus(410), 'acct', ['g1']),
    /AI app exchange state could not be read\./u,
  );
});
