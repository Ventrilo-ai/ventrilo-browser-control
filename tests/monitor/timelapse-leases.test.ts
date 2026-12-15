import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { MonitorBrowser } from '../../src/monitor/index.ts';
import {
  acquireImageLease,
  imageCacheGeneration,
  imageCacheVersion,
  markImageFailed,
  readCachedImage,
  resetImages,
  subscribeImages,
  withLeasedImage,
  type ImageLease,
} from '../../extension/agents/images.ts';
import {
  previewWindowEntries,
  summarizeUnavailableSteps,
} from '../../extension/agents/timelapse/frames-loader.ts';
import { historyEntry } from './timelapse-fixtures.ts';

function browserEntry(
  id: string,
  overrides: Partial<MonitorBrowser> = {},
): MonitorBrowser {
  return {
    id,
    version: '1.0.5',
    online: true,
    lastSeen: 2_000,
    naming: { nickname: null, platform: 'mac', revision: 'n-1' },
    access: { state: 'authorized', revision: 'rev-1' },
    ...overrides,
  };
}

function pngResponse(): Response {
  return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
    status: 200,
    headers: { 'content-type': 'image/png' },
  });
}

function imageErrorResponse(imageError: string, status: number): Response {
  return Response.json({ imageError }, { status });
}

async function primeCachedImage(
  id: string,
  browser: string,
  browsers: readonly MonitorBrowser[],
): Promise<void> {
  const lease = acquireImageLease(id, 'normal', browser, browsers);
  await waitForLeaseSettled(lease);
  lease.release();
}

function stalledResponse(
  signal: AbortSignal | null | undefined,
  state: { aborted: boolean },
): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener('abort', () => {
      state.aborted = true;
      reject(new DOMException('Aborted', 'AbortError'));
    });
  });
}

function waitForLeaseSettled(lease: ImageLease): Promise<void> {
  if (lease.read().state !== 'loading') return Promise.resolve();
  return new Promise<void>((resolve) => {
    const unsubscribe = subscribeImages(() => {
      if (lease.read().state !== 'loading') {
        unsubscribe();
        resolve();
      }
    });
  });
}

void it('rejects a pending withLeasedImage wait promptly when resetImages() clears the cache', async (t) => {
  let fetchStarted = false;
  const fetchState = { aborted: false };
  t.mock.method(globalThis, 'fetch', (_input: unknown, init?: RequestInit) => {
    fetchStarted = true;
    return stalledResponse(init?.signal, fetchState);
  });
  t.after(() => {
    resetImages();
  });

  const beforeGen = imageCacheGeneration();
  const pending = withLeasedImage(
    'shot-reset-1',
    'browser-1',
    [browserEntry('browser-1')],
    undefined,
    (state) => Promise.resolve(state),
  );
  await setImmediate();
  assert.equal(fetchStarted, true);
  resetImages();
  assert.equal(imageCacheGeneration(), beforeGen + 1);
  await assert.rejects(pending, /Screenshot cache was cleared/);
  assert.equal(fetchState.aborted, true);
});

void it('retries a cached offline slot immediately when a new lease arrives with a fresher online sighting', async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', () => {
    attempts++;
    if (attempts === 1) {
      return Promise.resolve(imageErrorResponse('offline', 503));
    }
    return Promise.resolve(pngResponse());
  });
  t.mock.method(URL, 'createObjectURL', () => 'blob:retried-shot');
  t.mock.method(URL, 'revokeObjectURL', () => undefined);
  t.after(() => {
    resetImages();
  });

  const firstLease = acquireImageLease('shot-retry-1', 'normal', 'browser-1', [
    browserEntry('browser-1', { lastSeen: 1_000 }),
  ]);
  await waitForLeaseSettled(firstLease);
  assert.deepEqual(firstLease.read(), {
    state: 'unavailable',
    reason: 'offline',
  });
  firstLease.release();

  const settled = await withLeasedImage(
    'shot-retry-1',
    'browser-1',
    [browserEntry('browser-1', { lastSeen: 5_000 })],
    undefined,
    (state) => Promise.resolve(state),
  );
  assert.equal(attempts, 2);
  assert.deepEqual(settled, {
    state: 'ready',
    id: 'shot-retry-1',
    url: 'blob:retried-shot',
  });
});

function gatedResponse(
  id: string,
  signal: AbortSignal | null | undefined,
  gates: Map<string, () => void>,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    signal?.addEventListener('abort', () => {
      reject(new DOMException('Aborted', 'AbortError'));
    });
    gates.set(id, () => {
      resolve(pngResponse());
    });
  });
}

void it('honors setPriority promotion, double-release safety, and generation-safe release', async (t) => {
  const order: string[] = [];
  const gates = new Map<string, () => void>();
  const signals = new Map<string, AbortSignal | null | undefined>();
  t.mock.method(globalThis, 'fetch', (input: unknown, init?: RequestInit) => {
    const id = decodeURIComponent(String(input).split('/').at(-1) ?? '');
    order.push(id);
    signals.set(id, init?.signal);
    return gatedResponse(id, init?.signal, gates);
  });
  t.mock.method(URL, 'createObjectURL', () => 'blob:priority-shot');
  t.mock.method(URL, 'revokeObjectURL', () => undefined);
  t.after(() => {
    resetImages();
  });

  const online = [browserEntry('browser-1')];
  const blocker = acquireImageLease(
    'shot-block',
    'normal',
    'browser-1',
    online,
  );
  const normal = acquireImageLease(
    'shot-normal',
    'normal',
    'browser-1',
    online,
  );
  const promoted = acquireImageLease(
    'shot-promo',
    'normal',
    'browser-1',
    online,
  );
  const promotedPeer = acquireImageLease(
    'shot-promo',
    'selected',
    'browser-1',
    online,
  );
  // Promote and verify ref-counted priority stays selected until both demote.
  promoted.setPriority('selected');
  promotedPeer.setPriority('normal');
  await setImmediate();
  gates.get('shot-block')?.();
  await setImmediate();
  await setImmediate();
  assert.deepEqual(order.slice(0, 2), ['shot-block', 'shot-promo']);

  // Double-releasing one lease must not abort the active request while a peer lease remains.
  promoted.release();
  promoted.release();
  promoted.setPriority('normal'); // no-op after release
  assert.equal(signals.get('shot-promo')?.aborted, false);
  gates.get('shot-promo')?.();
  await waitForLeaseSettled(promotedPeer);
  assert.equal(promotedPeer.read().state, 'ready');

  blocker.release();
  normal.release();
  promotedPeer.release();

  // Release on an old-generation lease must not touch a new-generation lease for the same ID.
  const stale = acquireImageLease('shot-gen', 'normal', 'browser-1', online);
  resetImages();
  const fresh = acquireImageLease('shot-gen', 'normal', 'browser-1', online);
  await setImmediate();
  stale.release();
  assert.equal(signals.get('shot-gen')?.aborted, false);
  gates.get('shot-gen')?.();
  await waitForLeaseSettled(fresh);
  assert.equal(fresh.read().state, 'ready');
  fresh.release();
});

void it('handles syncPresence transitions, readCachedImage grant changes, and withLeasedImage abort cleanup', async (t) => {
  let fetchCalls = 0;
  let lastSignal: AbortSignal | null | undefined;
  let nextResponse: 'png' | 'missing' | 'uninstall' | 'stall' = 'png';
  t.mock.method(globalThis, 'fetch', (_input: unknown, init?: RequestInit) => {
    fetchCalls++;
    lastSignal = init?.signal;
    if (nextResponse === 'missing') {
      return Promise.resolve(imageErrorResponse('missing', 404));
    }
    if (nextResponse === 'uninstall') {
      return Promise.resolve(imageErrorResponse('uninstall-reported', 403));
    }
    if (nextResponse === 'stall') {
      return stalledResponse(init?.signal, { aborted: false });
    }
    return Promise.resolve(pngResponse());
  });
  t.mock.method(URL, 'createObjectURL', () => 'blob:presence-shot');
  t.mock.method(URL, 'revokeObjectURL', () => undefined);
  t.after(() => {
    resetImages();
  });

  // Offline browser blocks initial fetch; syncPresence to online starts fetch cleanly.
  const offlineBrowser = browserEntry('browser-1', { online: false });
  const lease = acquireImageLease('shot-sync-1', 'normal', 'browser-1', [
    offlineBrowser,
  ]);
  assert.equal(fetchCalls, 0);
  assert.deepEqual(lease.read(), { state: 'unavailable', reason: 'offline' });
  lease.syncPresence([browserEntry('browser-1', { lastSeen: 3_000 })]);
  await waitForLeaseSettled(lease);
  assert.equal(fetchCalls, 1);
  assert.equal(lease.read().state, 'ready');
  lease.release();

  // Confirmed 'missing' does not retry on newer sightings.
  nextResponse = 'missing';
  const missingLease = acquireImageLease(
    'shot-missing',
    'normal',
    'browser-1',
    [browserEntry('browser-1', { lastSeen: 3_000 })],
  );
  await waitForLeaseSettled(missingLease);
  assert.equal(fetchCalls, 2);
  missingLease.syncPresence([
    browserEntry('browser-1', {
      lastSeen: 9_000,
      access: { state: 'authorized', revision: 'rev-2' },
    }),
  ]);
  assert.equal(fetchCalls, 2);
  missingLease.release();

  // readCachedImage respects grant changes on uninstall-reported.
  nextResponse = 'uninstall';
  const uninstallLease = acquireImageLease(
    'shot-uninstall',
    'normal',
    'browser-1',
    [browserEntry('browser-1', { lastSeen: 3_000 })],
  );
  await waitForLeaseSettled(uninstallLease);
  assert.deepEqual(
    readCachedImage('shot-uninstall', 'browser-1', [
      browserEntry('browser-1', {
        online: false,
        access: { state: 'authorized', revision: 'rev-1' },
      }),
    ]),
    { state: 'unavailable', reason: 'uninstall-reported' },
  );
  assert.deepEqual(
    readCachedImage('shot-uninstall', 'browser-1', [
      browserEntry('browser-1', {
        online: false,
        access: { state: 'authorized', revision: 'rev-2' },
      }),
    ]),
    { state: 'unavailable', reason: 'offline' },
  );
  uninstallLease.release();

  // Pre-aborted withLeasedImage never calls fetch; mid-wait abort aborts fetch and skips use().
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    withLeasedImage(
      'shot-preabort',
      'browser-1',
      [browserEntry('browser-1')],
      preAborted.signal,
      () => Promise.resolve('never'),
    ),
    /Screenshot load was cancelled/,
  );
  assert.equal(fetchCalls, 3);

  nextResponse = 'stall';
  const midAbort = new AbortController();
  let useCalled = false;
  const midPending = withLeasedImage(
    'shot-midabort',
    'browser-1',
    [browserEntry('browser-1')],
    midAbort.signal,
    () => {
      useCalled = true;
      return Promise.resolve('never');
    },
  );
  await setImmediate();
  midAbort.abort();
  await assert.rejects(midPending, /Screenshot load was cancelled/);
  assert.equal(lastSignal?.aborted, true);
  assert.equal(useCalled, false);
});

void it('summarizes unavailable included steps from shared cache and invalidates stale offline state on reconnect', async (t) => {
  resetImages();
  let nextMode: 'offline' | 'missing' | 'receipt' | 'ready' = 'offline';
  let fetchCount = 0;
  let nextBlobId = 0;
  const revokedUrls: string[] = [];
  t.mock.method(
    URL,
    'createObjectURL',
    () => `blob:test-summary-${String(++nextBlobId)}`,
  );
  t.mock.method(URL, 'revokeObjectURL', (url: string) => {
    revokedUrls.push(url);
  });
  t.mock.method(globalThis, 'fetch', () => {
    fetchCount++;
    if (nextMode === 'offline')
      return Promise.resolve(imageErrorResponse('offline', 503));
    if (nextMode === 'missing')
      return Promise.resolve(imageErrorResponse('missing', 404));
    if (nextMode === 'receipt')
      return Promise.resolve(imageErrorResponse('receipt-unavailable', 404));
    return Promise.resolve(pngResponse());
  });
  t.after(() => {
    resetImages();
  });

  const workOffline = browserEntry('browser-work', {
    online: false,
    lastSeen: 1_000,
    naming: { nickname: 'Work Chrome', platform: 'mac', revision: 'n-1' },
  });
  const signInNeeded = browserEntry('browser-personal', {
    online: true,
    naming: { nickname: 'Personal Chrome', platform: 'mac', revision: 'n-2' },
    access: { state: 'sign-in-required', revision: 'rev-2' },
  });
  const onlineChrome = (
    overrides: Partial<MonitorBrowser> = {},
  ): MonitorBrowser =>
    browserEntry('browser-online', {
      online: true,
      lastSeen: 1_000,
      naming: { nickname: 'Online Chrome', platform: 'mac', revision: 'n-3' },
      ...overrides,
    });
  const onlineInitial = onlineChrome();
  const onlineReconnected = onlineChrome({ lastSeen: 5_000 });
  const onlineNewGrant = onlineChrome({
    access: { state: 'authorized', revision: 'rev-2' },
  });

  // Mixed unavailability collects all unavailable IDs while keeping the first corrective message.
  const mixed = summarizeUnavailableSteps(
    [
      { id: 's-ok', browser: 'browser-online' },
      { id: 's1', browser: 'browser-work' },
      { id: 's3', browser: 'browser-personal' },
    ],
    [onlineInitial, workOffline, signInNeeded],
  );
  assert.deepEqual(mixed.unavailableIds, ['s1', 's3']);
  assert.match(mixed.message ?? '', /Work Chrome is offline/);

  // Sign-in-required tells the user to click the Ventrilo toolbar icon.
  const needsSignIn = summarizeUnavailableSteps(
    [{ id: 's3', browser: 'browser-personal' }],
    [signInNeeded],
  );
  assert.deepEqual(needsSignIn.unavailableIds, ['s3']);
  assert.match(needsSignIn.message ?? '', /needs to sign in again/);

  // A cached offline slot outside the active preview window clears to `loading`
  // on a fresher online sighting OR a new grant revision at the same lastSeen,
  // and switches immediately when the browser transitions to sign-in-required.
  await primeCachedImage('s4', 'browser-online', [onlineInitial]);

  const stillOffline = summarizeUnavailableSteps(
    [
      { id: 's4', browser: 'browser-online' },
      { id: 's5', browser: 'browser-online' },
    ],
    [onlineInitial],
  );
  assert.deepEqual(stillOffline.unavailableIds, ['s4']);
  assert.match(stillOffline.message ?? '', /Online Chrome is offline/);

  const switchedToSignIn = summarizeUnavailableSteps(
    [{ id: 's4', browser: 'browser-online' }],
    [
      onlineChrome({
        access: { state: 'sign-in-required', revision: 'rev-2' },
      }),
    ],
  );
  assert.deepEqual(switchedToSignIn.unavailableIds, ['s4']);
  assert.match(switchedToSignIn.message ?? '', /needs to sign in again/);

  assert.deepEqual(
    readCachedImage('s4', 'browser-online', [onlineReconnected]),
    { state: 'loading' },
  );
  assert.deepEqual(readCachedImage('s4', 'browser-online', [onlineNewGrant]), {
    state: 'loading',
  });
  const afterReconnect = summarizeUnavailableSteps(
    [{ id: 's4', browser: 'browser-online' }],
    [onlineReconnected],
  );
  assert.deepEqual(afterReconnect.unavailableIds, []);
  assert.equal(afterReconnect.message, null);

  // Confirmed `missing` and `receipt-unavailable` slots remain unavailable even
  // after fresher online sightings, and still report when `browsers === null`.
  nextMode = 'missing';
  await primeCachedImage('s-miss', 'browser-online', [onlineInitial]);
  nextMode = 'receipt';
  await primeCachedImage('s-receipt', 'browser-online', [onlineInitial]);

  assert.deepEqual(
    readCachedImage('s-miss', 'browser-online', [onlineReconnected]),
    { state: 'unavailable', reason: 'missing' },
  );
  assert.deepEqual(
    readCachedImage('s-receipt', 'browser-online', [onlineReconnected]),
    { state: 'unavailable', reason: 'receipt-unavailable' },
  );
  const withNullBrowsers = summarizeUnavailableSteps(
    [
      { id: 's-uncached', browser: 'browser-online' },
      { id: 's-miss', browser: 'browser-online' },
      { id: 's-receipt', browser: 'browser-online' },
    ],
    null,
  );
  assert.deepEqual(withNullBrowsers.unavailableIds, ['s-miss', 's-receipt']);

  // Decode failures via markImageFailed ignore mismatched URLs, revoke and
  // increment imageCacheVersion on match, and evict on release for fresh retry.
  nextMode = 'ready';
  const readyLease = acquireImageLease('s6', 'normal', 'browser-online', [
    onlineReconnected,
  ]);
  await waitForLeaseSettled(readyLease);
  const settled = readyLease.read();
  assert.equal(settled.state, 'ready');
  const versionBefore = imageCacheVersion();
  markImageFailed('s6', 'blob:wrong-url');
  assert.equal(imageCacheVersion(), versionBefore);
  assert.equal(readyLease.read().state, 'ready');
  assert.deepEqual(revokedUrls, []);

  markImageFailed('s6', settled.url);
  assert.ok(imageCacheVersion() > versionBefore);
  assert.deepEqual(revokedUrls, [settled.url]);

  const afterDecodeFailure = summarizeUnavailableSteps(
    [{ id: 's6', browser: 'browser-online' }],
    [onlineReconnected],
  );
  assert.deepEqual(afterDecodeFailure.unavailableIds, ['s6']);
  assert.equal(afterDecodeFailure.message, 'Couldn’t load this screenshot.');
  readyLease.release();

  const fetchesBeforeRetry = fetchCount;
  const retryLease = acquireImageLease('s6', 'normal', 'browser-online', [
    onlineReconnected,
  ]);
  await waitForLeaseSettled(retryLease);
  assert.equal(fetchCount, fetchesBeforeRetry + 1);
  assert.equal(retryLease.read().state, 'ready');
  retryLease.release();
});

void it('builds bounded trimmed-order preview windows with forward-first expansion and previous-step reservation', () => {
  assert.deepEqual(previewWindowEntries([], null, null), []);

  const included = Array.from({ length: 15 }, (_, index) =>
    historyEntry(index, {
      id: `step-${String(index)}`,
      observedAt: index * 1000,
      title: `Step ${String(index)}`,
    }),
  );
  // Missing/null activeEntryId falls back to index 0 and caps at 10 entries.
  const fromStart = previewWindowEntries(included, null, null);
  assert.equal(fromStart.length, 10);
  assert.deepEqual(
    fromStart.map((entry) => entry.id),
    Array.from({ length: 10 }, (_, index) => `step-${String(index)}`),
  );

  // Active in the middle expands forward-first (after, then before) and always
  // reserves a distant `previousEntryId` without duplicating adjacent entries.
  const midWithDistantPrev = previewWindowEntries(included, 'step-7', 'step-0');
  assert.equal(midWithDistantPrev.length, 10);
  assert.deepEqual(
    midWithDistantPrev.map((entry) => entry.id),
    [
      'step-7',
      'step-0',
      'step-8',
      'step-6',
      'step-9',
      'step-5',
      'step-10',
      'step-4',
      'step-11',
      'step-3',
    ],
  );

  const adjacentPrev = previewWindowEntries(included, 'step-7', 'step-6');
  assert.equal(new Set(adjacentPrev.map((entry) => entry.id)).size, 10);
  assert.equal(adjacentPrev[0]?.id, 'step-7');
  assert.equal(adjacentPrev[1]?.id, 'step-6');
});
