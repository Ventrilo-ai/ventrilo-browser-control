import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createToolbarStatus } from '../../extension/toolbar-status.ts';

const icons = {
  connected: { 16: 'green.png' },
  disconnected: { 16: 'red.png' },
};

void test('an older toolbar update cannot paint a closed connection green', async () => {
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const paths: unknown[] = [];
  const titles: string[] = [];
  const update = createToolbarStatus(
    {
      async setIcon({ path }) {
        paths.push(path);
        entered.resolve(undefined);
        await release.promise;
      },
      setTitle({ title }) {
        titles.push(title);
        return Promise.resolve();
      },
    },
    icons,
  );
  const loading = update(false, 'Connecting');
  await entered.promise;
  const connected = update(true, 'Connected');
  const removed = update(false, 'Removed');
  release.resolve(undefined);
  await Promise.all([loading, connected, removed]);
  assert.deepEqual(paths, [icons.disconnected, icons.disconnected]);
  assert.deepEqual(titles, ['Connecting', 'Removed']);
});

void test('a failed toolbar write waits for its siblings and leaves the next update usable', async () => {
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const titleFailed = new Error('Title rejected');
  const paths: unknown[] = [];
  const update = createToolbarStatus(
    {
      async setIcon({ path }) {
        paths.push(path);
        entered.resolve(undefined);
        await release.promise;
      },
      setTitle: ({ title }) =>
        title === 'Connecting'
          ? Promise.reject(titleFailed)
          : Promise.resolve(),
    },
    icons,
  );
  const failed = assert.rejects(update(false, 'Connecting'), {
    cause: titleFailed,
  });
  await entered.promise;
  const connected = update(true, 'Connected');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(paths, [icons.disconnected]);
  release.resolve(undefined);
  await Promise.all([failed, connected]);
  assert.deepEqual(paths, [icons.disconnected, icons.connected]);
});
