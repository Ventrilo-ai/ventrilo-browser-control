import assert from 'node:assert/strict';
import { it } from 'node:test';

import type {
  GrantSummary,
  OAuthHelpers,
} from '@cloudflare/workers-oauth-provider';

import {
  findAccountAppGrant,
  connectedAppMetadata,
  hasActiveConnectedApp,
  readConnectedApps,
  type AppGrantState,
  type ConnectedAppCheck,
} from '../../src/sign-in/connected-apps.ts';

const account = 'signed-in-account';

function grant(
  id: string,
  overrides: Partial<GrantSummary> = {},
): GrantSummary {
  return {
    id,
    clientId: `${id}-client`,
    userId: account,
    scope: [],
    metadata: {},
    createdAt: 100,
    ...overrides,
  };
}

function unusedState(id: string): AppGrantState {
  return { id, revoked: false, lastUsedAt: null };
}

void it('lists separate current grants sharing a redirect host and joins status by grant ID', async () => {
  const lookups: string[] = [];
  const oauth: Pick<OAuthHelpers, 'listUserGrants' | 'lookupClient'> = {
    listUserGrants: (user, options) => {
      assert.equal(user, account);
      if (options?.cursor === 'next-page')
        return Promise.resolve({
          items: [
            grant('newer', {
              createdAt: 200,
              metadata: connectedAppMetadata(
                'Newer',
                'shared.example',
                undefined,
              ),
            }),
            grant('expired', { expiresAt: 1 }),
          ],
        });
      assert.equal(options?.cursor, undefined);
      return Promise.resolve({
        items: [
          grant('older', {
            metadata: connectedAppMetadata(
              'Older',
              'shared.example',
              undefined,
            ),
          }),
          grant('foreign', { userId: 'another-account' }),
        ],
        cursor: 'next-page',
      });
    },
    lookupClient: (clientId) => {
      lookups.push(clientId);
      return Promise.resolve(null);
    },
  };

  const result = await readConnectedApps(oauth, account, (ids) => {
    assert.equal(ids.length, 1);
    const id = ids[0];
    assert.ok(id !== undefined);
    return Promise.resolve([
      id === 'older'
        ? { id, revoked: true, lastUsedAt: 150_000 }
        : unusedState(id),
    ]);
  });
  assert.deepEqual(result.apps, [
    {
      id: 'newer',
      name: 'Newer',
      redirectHost: 'shared.example',
      publisherHost: null,
      connectedAt: 200_000,
      lastUsedAt: null,
      revoked: false,
    },
    {
      id: 'older',
      name: 'Older',
      redirectHost: 'shared.example',
      publisherHost: null,
      connectedAt: 100_000,
      lastUsedAt: 150_000,
      revoked: true,
    },
  ]);
  assert.deepEqual(lookups, []);
  assert.equal(
    (await findAccountAppGrant(oauth, account, 'newer'))?.app.id,
    'newer',
  );
  assert.equal(await findAccountAppGrant(oauth, account, 'expired'), undefined);
  assert.equal(await findAccountAppGrant(oauth, account, 'foreign'), undefined);
});

void it('keeps legacy grants identifiable without fetching remote metadata or exposing callback paths', async (context) => {
  context.mock.method(console, 'warn', () => undefined);
  const hostClientId = 'https://publisher.example/oauth/client';
  const lookups: string[] = [];
  const oauth: Pick<OAuthHelpers, 'listUserGrants' | 'lookupClient'> = {
    listUserGrants: () =>
      Promise.resolve({
        items: [
          grant('desktop', {
            clientId: hostClientId,
            redirectUri: 'http://127.0.0.1:3000/callback/private',
          }),
          grant('registered', {
            redirectUri: 'https://redirect.example/oauth/private',
          }),
          grant('unavailable'),
          grant('unlabeled', {
            clientId: hostClientId,
            metadata: connectedAppMetadata(
              hostClientId,
              'redirect.example',
              'publisher.example',
            ),
          }),
        ],
      }),
    lookupClient: (clientId) => {
      lookups.push(clientId);
      if (clientId !== 'registered-client')
        return Promise.reject(new Error('Registration storage unavailable.'));
      return Promise.resolve({
        clientId,
        clientName: 'Registered app',
        redirectUris: ['https://registration.example/callback'],
        tokenEndpointAuthMethod: 'none',
      });
    },
  };

  const result = await readConnectedApps(oauth, account, (ids) =>
    Promise.resolve(ids.map(unusedState)),
  );
  assert.deepEqual(lookups, ['registered-client', 'unavailable-client']);
  assert.deepEqual(
    result.apps.map(({ id, name, redirectHost, publisherHost }) => ({
      id,
      name,
      redirectHost,
      publisherHost,
    })),
    [
      {
        id: 'desktop',
        name: null,
        redirectHost: '127.0.0.1',
        publisherHost: 'publisher.example',
      },
      {
        id: 'registered',
        name: 'Registered app',
        redirectHost: 'redirect.example',
        publisherHost: null,
      },
      {
        id: 'unavailable',
        name: null,
        redirectHost: null,
        publisherHost: null,
      },
      {
        id: 'unlabeled',
        name: null,
        redirectHost: 'redirect.example',
        publisherHost: 'publisher.example',
      },
    ],
  );
});

void it('detects active connected apps across recent exchanges, legacy grants and tracked exchanges', async () => {
  const trackedMetadata = connectedAppMetadata(
    'Tracked App',
    'tracked.example',
    undefined,
  );
  const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
  // Short-circuits immediately on a strongly-consistent recent exchange without touching KV.
  assert.equal(
    await hasActiveConnectedApp(
      {
        listUserGrants: () => assert.fail('Should not list KV on recent hit'),
      },
      account,
      (check) => {
        assert.deepEqual(check, {
          includeRecent: true,
          trackedIds: [],
          legacyIds: [],
        });
        return Promise.resolve(true);
      },
    ),
    true,
  );

  const emptyChecks: ConnectedAppCheck[] = [];
  const emptyOauth: Pick<OAuthHelpers, 'listUserGrants'> = {
    listUserGrants: () =>
      Promise.resolve({
        items: [
          grant('expired', { expiresAt: 1 }),
          grant('foreign', { userId: 'another-account' }),
        ],
      }),
  };
  assert.equal(
    await hasActiveConnectedApp(emptyOauth, account, (check) => {
      emptyChecks.push(check);
      return Promise.resolve(false);
    }),
    false,
  );
  assert.deepEqual(emptyChecks, [
    { includeRecent: true, trackedIds: [], legacyIds: [] },
  ]);

  // Splits tracked unexchanged candidates from legacy and refreshed (expiresAt-bearing) grants.
  const splitChecks: ConnectedAppCheck[] = [];
  const splitOauth: Pick<OAuthHelpers, 'listUserGrants'> = {
    listUserGrants: () =>
      Promise.resolve({
        items: [
          grant('tracked-pending', { metadata: trackedMetadata }),
          grant('tracked-refreshed', {
            metadata: trackedMetadata,
            expiresAt: futureExpiry,
          }),
          grant('legacy-grant'),
        ],
      }),
  };
  assert.equal(
    await hasActiveConnectedApp(splitOauth, account, (check) => {
      splitChecks.push(check);
      return Promise.resolve(check.legacyIds.includes('tracked-refreshed'));
    }),
    true,
  );
  assert.deepEqual(splitChecks, [
    { includeRecent: true, trackedIds: [], legacyIds: [] },
    {
      includeRecent: false,
      trackedIds: ['tracked-pending'],
      legacyIds: ['tracked-refreshed', 'legacy-grant'],
    },
  ]);

  let shortCircuitPages = 0;
  const shortCircuitOauth: Pick<OAuthHelpers, 'listUserGrants'> = {
    listUserGrants: (_user, options) => {
      shortCircuitPages += 1;
      assert.equal(options?.cursor, undefined);
      return Promise.resolve({
        items: [grant('active-legacy')],
        cursor: 'unread-page-2',
      });
    },
  };
  const checkWith =
    (
      revokedIds: ReadonlySet<string>,
      exchangedIds: ReadonlySet<string> = new Set(),
    ) =>
    (check: ConnectedAppCheck) =>
      Promise.resolve(
        check.trackedIds.some(
          (id) => !revokedIds.has(id) && exchangedIds.has(id),
        ) || check.legacyIds.some((id) => !revokedIds.has(id)),
      );
  assert.equal(
    await hasActiveConnectedApp(
      shortCircuitOauth,
      account,
      checkWith(new Set()),
    ),
    true,
  );
  assert.equal(shortCircuitPages, 1);

  const skippedChecks: ConnectedAppCheck[] = [];
  const skippedEmptyOauth: Pick<OAuthHelpers, 'listUserGrants'> = {
    listUserGrants: (_user, options) => {
      if (options?.cursor === 'page-2')
        return Promise.resolve({
          items: [grant('active-page-2', { metadata: trackedMetadata })],
        });
      return Promise.resolve({
        items: [
          grant('expired', { expiresAt: 1 }),
          grant('foreign', { userId: 'another-account' }),
        ],
        cursor: 'page-2',
      });
    },
  };
  assert.equal(
    await hasActiveConnectedApp(skippedEmptyOauth, account, (check) => {
      skippedChecks.push(check);
      return Promise.resolve(check.trackedIds.includes('active-page-2'));
    }),
    true,
  );
  assert.deepEqual(skippedChecks, [
    { includeRecent: true, trackedIds: [], legacyIds: [] },
    { includeRecent: false, trackedIds: ['active-page-2'], legacyIds: [] },
  ]);

  const pagedOauth: Pick<OAuthHelpers, 'listUserGrants'> = {
    listUserGrants: (_user, options) => {
      if (options?.cursor === 'page-2')
        return Promise.resolve({
          items: [grant('active-later', { metadata: trackedMetadata })],
        });
      return Promise.resolve({
        items: [grant('revoked-only', { metadata: trackedMetadata })],
        cursor: 'page-2',
      });
    },
  };
  assert.equal(
    await hasActiveConnectedApp(
      pagedOauth,
      account,
      checkWith(
        new Set(['revoked-only']),
        new Set(['revoked-only', 'active-later']),
      ),
    ),
    true,
  );
  assert.equal(
    await hasActiveConnectedApp(
      pagedOauth,
      account,
      checkWith(
        new Set(['revoked-only', 'active-later']),
        new Set(['revoked-only', 'active-later']),
      ),
    ),
    false,
  );
});

void it('marks exchanged grants from readExchanged or expiresAt fallback and omits exchanged when absent', async () => {
  const futureExpiry = Math.floor(Date.now() / 1_000) + 3_600;
  const oauth: Pick<OAuthHelpers, 'listUserGrants' | 'lookupClient'> = {
    listUserGrants: () =>
      Promise.resolve({
        items: [
          grant('exchanged-by-do', {
            createdAt: 300,
            metadata: connectedAppMetadata('Claude', 'claude.ai', undefined),
          }),
          grant('exchanged-by-expiry', {
            createdAt: 200,
            expiresAt: futureExpiry,
            metadata: connectedAppMetadata('ChatGPT', 'chatgpt.com', undefined),
          }),
          grant('abandoned', {
            createdAt: 100,
            metadata: connectedAppMetadata('Claude', 'claude.ai', undefined),
          }),
        ],
      }),
    lookupClient: () => Promise.resolve(null),
  };

  const result = await readConnectedApps(
    oauth,
    account,
    (ids) => Promise.resolve(ids.map(unusedState)),
    [],
    () => Promise.resolve(new Set(['exchanged-by-do'])),
  );
  assert.deepEqual(
    result.apps.map(({ id, exchanged }) => ({ id, exchanged })),
    [
      { id: 'exchanged-by-do', exchanged: true },
      { id: 'exchanged-by-expiry', exchanged: true },
      { id: 'abandoned', exchanged: undefined },
    ],
  );
});
