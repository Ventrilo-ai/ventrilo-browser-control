import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  checkDeletedAccounts,
  eraseAccountData,
  eraseDeletedAccounts,
  prepareAccountConnection,
  resumeAccountCleanup,
  soleKnownAccount,
  type AccountDataStorage,
  type AccountStates,
} from '../../extension/account-data.ts';

const generation = '58468bb5-12f4-4215-bd95-1dd34a984709';
const recreated = '58468bb5-12f4-4215-bd95-1dd34a984710';
const account = 'a'.repeat(64);
const otherAccount = 'b'.repeat(64);
const routingToken = `v1.${account}.${'A'.repeat(43)}`;
const rotatedRoutingToken = `v1.${account}.${'C'.repeat(43)}`;
const otherRoutingToken = `v1.${otherAccount}.${'B'.repeat(43)}`;
const current = { account, generation, routingToken };

function fixture(initial?: AccountStates) {
  let state: unknown = initial;
  const held = new Map([
    ['a-file', account],
    ['b-file', otherAccount],
  ]);
  let failRemoval = false;
  const storage: AccountDataStorage = {
    read: () => Promise.resolve(structuredClone(state)),
    write(value) {
      state = structuredClone(value);
      return Promise.resolve();
    },
    removeFiles(owner) {
      if (failRemoval) return Promise.reject(new Error('Storage interrupted.'));
      for (const [id, fileOwner] of held) {
        if (fileOwner === owner) held.delete(id);
      }
      return Promise.resolve();
    },
  };
  return {
    storage,
    held,
    state: () => structuredClone(state),
    interrupt: () => {
      failRemoval = true;
    },
    recover: () => {
      failRemoval = false;
    },
  };
}

void it('accepts a fresh account, remembers its immutable 64-hex key across secret rotation, and preserves additive fields', async () => {
  const f = fixture();
  assert.equal(await prepareAccountConnection(f.storage, current, false), true);
  await resumeAccountCleanup(f.storage);
  // Secret rotation delivers a new routingToken for the same immutable account & generation:
  // updates metadata in place without duplicating keys or orphaning IndexedDB files.
  assert.equal(
    await prepareAccountConnection(
      f.storage,
      { account, generation, routingToken: rotatedRoutingToken },
      false,
    ),
    true,
  );
  assert.deepEqual(f.state(), {
    [account]: {
      state: 'enabled',
      generation,
      routingToken: rotatedRoutingToken,
    },
  });
  assert.equal(await soleKnownAccount(f.storage), account);
  assert.equal(f.held.size, 2);

  // Unknown additive fields persisted by a newer extension survive read-modify-write.
  const futureState = {
    [account]: {
      state: 'enabled' as const,
      generation,
      routingToken: rotatedRoutingToken,
      futureMetadata: 'keep-me',
    },
  };
  await f.storage.write(futureState);
  assert.equal(
    await prepareAccountConnection(f.storage, { account, generation }, false),
    true,
  );
  assert.deepEqual(f.state(), futureState);
});

void it('detects deletion while offline even after the server account was recreated, preserving another account', async () => {
  const f = fixture({
    [account]: { state: 'enabled', generation, routingToken },
    [otherAccount]: {
      state: 'enabled',
      generation,
      routingToken: otherRoutingToken,
    },
  });
  assert.equal(
    await prepareAccountConnection(
      f.storage,
      { account, generation: recreated, routingToken: rotatedRoutingToken },
      false,
    ),
    false,
  );
  assert.deepEqual([...f.held], [['b-file', otherAccount]]);
  assert.deepEqual(f.state(), {
    [account]: { state: 'disabled' },
    [otherAccount]: {
      state: 'enabled',
      generation,
      routingToken: otherRoutingToken,
    },
  });
  assert.equal(
    await prepareAccountConnection(
      f.storage,
      { account, generation: recreated, routingToken: rotatedRoutingToken },
      false,
    ),
    false,
  );
  assert.equal(
    await prepareAccountConnection(
      f.storage,
      { account, generation: recreated, routingToken: rotatedRoutingToken },
      true,
    ),
    true,
  );
});

void it('a mismatch always finishes cleanup before a subsequent explicit reconnect', async () => {
  const f = fixture({
    [account]: { state: 'enabled', generation, routingToken },
  });
  assert.equal(
    await prepareAccountConnection(
      f.storage,
      { account, generation: recreated, routingToken },
      true,
    ),
    false,
  );
  assert.deepEqual([...f.held.keys()], ['b-file']);
  assert.equal(
    await prepareAccountConnection(
      f.storage,
      { account, generation: recreated, routingToken },
      true,
    ),
    true,
  );
});

void it('connected deletion uses the same account-scoped cleanup and persists disabled state', async () => {
  const f = fixture({
    [account]: { state: 'enabled', generation, routingToken },
  });
  await eraseAccountData(f.storage, account);
  await resumeAccountCleanup(f.storage);
  assert.deepEqual([...f.held.keys()], ['b-file']);
  assert.equal(
    await prepareAccountConnection(f.storage, current, false),
    false,
  );
  // Even after a secret rotation, disabled state blocks automatic reconnect on the immutable account key.
  assert.equal(
    await prepareAccountConnection(
      f.storage,
      { account, generation, routingToken: rotatedRoutingToken },
      false,
    ),
    false,
  );
  assert.equal(
    await prepareAccountConnection(
      f.storage,
      { account: otherAccount, generation, routingToken: otherRoutingToken },
      false,
    ),
    true,
  );
  assert.equal(await prepareAccountConnection(f.storage, current, true), true);
});

for (const flow of ['connected', 'offline'] as const) {
  void it(`an interrupted ${flow} wipe retains its intent and blocks reconnect until cleanup`, async () => {
    const f = fixture({
      [account]: { state: 'enabled', generation, routingToken },
    });
    f.interrupt();
    await assert.rejects(
      flow === 'connected'
        ? eraseAccountData(f.storage, account)
        : eraseDeletedAccounts(f.storage, [account]),
      flow === 'connected' ? /interrupted/u : AggregateError,
    );
    assert.deepEqual(f.state(), { [account]: { state: 'deleting' } });
    await assert.rejects(
      prepareAccountConnection(f.storage, current, true),
      /interrupted/u,
    );
    f.recover();
    await resumeAccountCleanup(f.storage);
    assert.deepEqual(f.state(), { [account]: { state: 'disabled' } });
    assert.deepEqual([...f.held], [['b-file', otherAccount]]);
  });
}

void it('unrecognized durable state fails before deleting or connecting', async () => {
  const f = fixture();
  const storage = {
    ...f.storage,
    read: () => Promise.resolve({ [account]: { state: 'unknown' } }),
  };
  await assert.rejects(prepareAccountConnection(storage, current, true));
  assert.equal(f.held.size, 2);
});

void it('reconciles an offline account via its rotatable routingToken, maps back to immutable owner key, and tolerates future fields', async () => {
  const f = fixture({
    [account]: { state: 'enabled', generation, routingToken },
    [otherAccount]: { state: 'disabled' },
  });
  const confirmed = await checkDeletedAccounts(f.storage, (accounts) => {
    assert.deepEqual(accounts, [routingToken]);
    return Promise.resolve({
      deleted: [routingToken],
      unavailable: [],
      serverVersion: 2,
    });
  });
  assert.deepEqual(confirmed, { deleted: [account], unavailable: [] });
  assert.equal(f.held.size, 2);
  await eraseDeletedAccounts(f.storage, confirmed.deleted);
  assert.deepEqual([...f.held], [['b-file', otherAccount]]);
  assert.deepEqual(f.state(), {
    [account]: { state: 'disabled' },
    [otherAccount]: { state: 'disabled' },
  });
  // A repeated confirmation is harmless after the account has been erased.
  await eraseDeletedAccounts(f.storage, confirmed.deleted);
  assert.deepEqual([...f.held], [['b-file', otherAccount]]);
});

void it('never infers deletion from a failed request or an unrequested account', async () => {
  for (const result of [
    ...[401, 403, 500].map((status) => new Error(`HTTP ${String(status)}`)),
    { deleted: [routingToken, otherRoutingToken], unavailable: [] },
    { deleted: [routingToken, 17], unavailable: [] },
  ]) {
    const f = fixture({
      [account]: { state: 'enabled', generation, routingToken },
    });
    const checked = checkDeletedAccounts(f.storage, () =>
      result instanceof Error
        ? Promise.reject(result)
        : Promise.resolve(result),
    );
    if (result instanceof Error) await assert.rejects(checked, result);
    else await assert.rejects(checked);
    assert.equal(f.held.size, 2);
    assert.deepEqual(f.state(), {
      [account]: { state: 'enabled', generation, routingToken },
    });
    assert.equal(
      await prepareAccountConnection(f.storage, current, false),
      true,
    );
  }
});

void it('rechecks local owners before applying a delayed deletion confirmation', async () => {
  const f = fixture({
    [account]: { state: 'enabled', generation, routingToken },
  });
  const confirmed = await checkDeletedAccounts(f.storage, () =>
    Promise.resolve({ deleted: [routingToken], unavailable: [] }),
  );
  await f.storage.write({
    [otherAccount]: {
      state: 'enabled',
      generation: recreated,
      routingToken: otherRoutingToken,
    },
  });
  await eraseDeletedAccounts(f.storage, confirmed.deleted);
  assert.equal(f.held.size, 2);
  assert.deepEqual(f.state(), {
    [otherAccount]: {
      state: 'enabled',
      generation: recreated,
      routingToken: otherRoutingToken,
    },
  });
});

void it('preserves unavailable accounts while erasing confirmed peers and skips already disabled accounts', async () => {
  const f = fixture({
    [account]: { state: 'enabled', generation, routingToken },
    [otherAccount]: {
      state: 'enabled',
      generation,
      routingToken: otherRoutingToken,
    },
  });
  const result = await checkDeletedAccounts(f.storage, () =>
    Promise.resolve({
      deleted: [routingToken],
      unavailable: [otherRoutingToken],
    }),
  );
  assert.deepEqual(result, { deleted: [account], unavailable: [otherAccount] });
  await eraseDeletedAccounts(f.storage, result.deleted);
  assert.deepEqual([...f.held], [['b-file', otherAccount]]);
  await checkDeletedAccounts(f.storage, (accounts) => {
    assert.deepEqual(accounts, [otherRoutingToken]);
    return Promise.resolve({ deleted: [], unavailable: [] });
  });
});

void it('a failed local erasure does not prevent another confirmed account from being erased', async () => {
  const f = fixture({
    [account]: { state: 'enabled', generation, routingToken },
    [otherAccount]: {
      state: 'enabled',
      generation,
      routingToken: otherRoutingToken,
    },
  });
  const storage: AccountDataStorage = {
    ...f.storage,
    removeFiles(owner) {
      return owner === account
        ? Promise.reject(new Error('One account could not be erased.'))
        : f.storage.removeFiles(owner);
    },
  };
  await assert.rejects(
    eraseDeletedAccounts(storage, [account, otherAccount]),
    AggregateError,
  );
  assert.deepEqual([...f.held], [['a-file', account]]);
  assert.deepEqual(f.state(), {
    [account]: { state: 'deleting' },
    [otherAccount]: { state: 'disabled' },
  });
});

void it('bounds each deletion check to 16 versioned routing tokens (including future v2), skips entries without routingToken, and skips empty state', async () => {
  const empty = fixture();
  await checkDeletedAccounts(empty.storage, () => {
    throw new Error('An empty profile must not send a deletion check.');
  });
  const entries = Array.from({ length: 33 }, (_, index) => {
    const id = index.toString(16).padStart(64, '0');
    const version = index === 32 ? 'v2' : 'v1';
    return [
      id,
      {
        state: 'enabled' as const,
        generation,
        routingToken: `${version}.${id}.${'A'.repeat(43)}`,
      },
    ] as const;
  });
  const withoutToken = 'f'.repeat(64);
  const states: AccountStates = {
    ...Object.fromEntries(entries),
    [withoutToken]: { state: 'enabled', generation },
  };
  const f = fixture(states);
  const checked: string[] = [];
  const sizes: number[] = [];
  await checkDeletedAccounts(f.storage, (batch) => {
    checked.push(...batch);
    sizes.push(batch.length);
    return Promise.resolve({ deleted: [], unavailable: [] });
  });
  assert.deepEqual(sizes, [16, 16, 1]);
  assert.deepEqual(
    checked,
    entries.map(([, entry]) => entry.routingToken),
  );
  assert.equal(f.held.size, 2);
});
