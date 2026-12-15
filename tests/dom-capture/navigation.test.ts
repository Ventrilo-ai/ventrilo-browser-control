import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { BrowserOperationError } from '../../src/browser-bridge/index.ts';
import { navigateLink } from '../../extension/dom-capture/navigation.ts';
import {
  clearAccountPageExclusions,
  useAccountPageExclusions,
} from '../../extension/page-privacy.ts';

const input = { tab: 8, url: 'https://example.test/article?edition=1#notes' };
const source: {
  url: string;
  incognito: boolean;
  status?: string;
  pendingUrl?: string;
} = { url: 'https://example.test/', incognito: false };
const destination = {
  ...input,
  tabId: input.tab,
  frameId: 0,
  documentId: 'new',
  documentLifecycle: 'active',
};

function install(t: TestContext) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  t.after(() => {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'chrome');
    else Object.defineProperty(globalThis, 'chrome', previous);
  });
  function navigationEvent() {
    const listeners = new Set<(event: typeof destination) => void>();
    return {
      listeners,
      addListener: (fn: (event: typeof destination) => void) =>
        listeners.add(fn),
      removeListener: (fn: (event: typeof destination) => void) =>
        listeners.delete(fn),
      emit(change: Partial<typeof destination>) {
        for (const fn of listeners) fn({ ...destination, ...change });
      },
    };
  }
  const commit = navigationEvent();
  const fragment = navigationEvent();
  const frame = { ...destination, errorOccurred: false };
  const updates: unknown[] = [];
  const started = Promise.withResolvers<undefined>();
  const browser = {
    tabs: {
      get: (): Promise<typeof source> => Promise.resolve(source),
      update(tab: number, properties: { url: string }) {
        updates.push({ tab, properties });
        started.resolve(undefined);
        return Promise.resolve(undefined);
      },
    },
    webNavigation: {
      onCommitted: commit,
      onReferenceFragmentUpdated: fragment,
      getFrame: (): Promise<typeof frame | null | undefined> =>
        Promise.resolve(frame),
    },
  };
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: browser,
  });
  return {
    browser,
    updates,
    started: started.promise,
    commit,
    fragment,
    frame,
  };
}

void it('observes only a matching top-document transition and reports its origin and path', async (t) => {
  const setup = install(t);
  let invalidated = false;
  const result = navigateLink(input, () => {
    invalidated = true;
  });
  await setup.started;
  assert.equal(invalidated, true);
  setup.commit.emit({ tabId: 99, url: source.url });
  setup.commit.emit({ frameId: 4, url: source.url });
  setup.commit.emit({});
  assert.deepEqual(await result, {
    tab: 8,
    status: 'observed',
    url: 'https://example.test/article',
  });
  assert.deepEqual(setup.updates, [{ tab: 8, properties: { url: input.url } }]);
  assert.equal(setup.commit.listeners.size, 0);
  assert.equal(setup.fragment.listeners.size, 0);
});

void it('keeps a superseding document unconfirmed even when its display URL matches', async (t) => {
  const setup = install(t);
  const result = navigateLink(input, () => undefined);
  await setup.started;
  setup.frame.documentId = 'replacement';
  setup.commit.emit({});
  assert.deepEqual(await result, {
    tab: 8,
    status: 'requested',
    loading_state: 'superseded',
    reason:
      'A subsequent navigation superseded the observed commit before confirmation.',
  });
});

void it('attaches onReferenceFragmentUpdated for same-document fragment navigation and resolves observed', async (t) => {
  const setup = install(t);
  const sameDocSource = {
    ...source,
    url: 'https://example.test/article?edition=1#old',
  };
  setup.browser.tabs.get = () => Promise.resolve(sameDocSource);
  setup.frame.url = sameDocSource.url;
  const result = navigateLink(input, () => undefined);
  await setup.started;
  assert.equal(setup.commit.listeners.size, 1);
  assert.equal(setup.fragment.listeners.size, 1);
  setup.frame.url = input.url;
  setup.fragment.emit({});
  assert.deepEqual(await result, {
    tab: 8,
    status: 'observed',
    url: 'https://example.test/article',
  });
  assert.equal(setup.commit.listeners.size, 0);
  assert.equal(setup.fragment.listeners.size, 0);
});

void it('ignores prior-document SPA hash changes during cross-document navigation until the real commit arrives', async (t) => {
  const setup = install(t);
  const priorFrame = {
    ...destination,
    url: source.url,
    documentId: 'prior-doc',
    errorOccurred: false,
  };
  let phase: 'preflight' | 'destination' = 'preflight';
  setup.browser.webNavigation.getFrame = () =>
    Promise.resolve(phase === 'preflight' ? priorFrame : setup.frame);

  const result = navigateLink(input, () => undefined);
  await setup.started;

  // Prior-document fragment update and commit must be ignored (never falsely reported as redirected).
  setup.fragment.emit({
    url: 'https://example.test/#hash',
    documentId: 'prior-doc',
  });
  setup.commit.emit({
    url: 'https://example.test/#hash',
    documentId: 'prior-doc',
  });
  assert.equal(
    await Promise.race([result, Promise.resolve('pending')]),
    'pending',
  );

  // Once the real new-document commit lands, it confirms as observed.
  phase = 'destination';
  setup.commit.emit({ url: input.url, documentId: 'new' });
  assert.deepEqual(await result, {
    tab: 8,
    status: 'observed',
    url: 'https://example.test/article',
  });
});

void it('blocks navigation before dispatch when preflight priorFrame has an excluded URL', async (t) => {
  const setup = install(t);
  t.after(clearAccountPageExclusions);
  useAccountPageExclusions('fixture-account', crypto.randomUUID(), {
    revision: 1,
    exclusions: { domains: ['excluded-frame.example'], pages: [] },
  });
  setup.browser.webNavigation.getFrame = () =>
    Promise.resolve({
      ...setup.frame,
      url: 'https://excluded-frame.example/secret',
    });

  await assert.rejects(
    navigateLink(input, () => assert.fail('View changed before dispatch')),
    (cause: unknown) =>
      cause instanceof BrowserOperationError &&
      cause.failure.code === 'page-private' &&
      cause.failure.action?.status === 'not-attempted',
  );
  assert.deepEqual(setup.updates, []);
});

void it('blocks navigation before dispatch when source tab has an excluded pendingUrl', async (t) => {
  const setup = install(t);
  t.after(clearAccountPageExclusions);
  useAccountPageExclusions('fixture-account', crypto.randomUUID(), {
    revision: 1,
    exclusions: { domains: ['pending-private.example'], pages: [] },
  });
  setup.browser.tabs.get = () =>
    Promise.resolve({
      ...source,
      pendingUrl: 'https://pending-private.example/account',
    });

  await assert.rejects(
    navigateLink(input, () => assert.fail('View changed before dispatch')),
    (cause: unknown) =>
      cause instanceof BrowserOperationError &&
      cause.failure.code === 'page-private' &&
      cause.failure.action?.status === 'not-attempted',
  );
  assert.deepEqual(setup.updates, []);
});

void it('treats dropping a fragment as a full page load and requires a new document commit', async (t) => {
  const setup = install(t);
  const targetUrl = 'https://example.test/inbox';
  const sourceUrl = `${targetUrl}#label/1`;
  setup.browser.tabs.get = () => Promise.resolve({ ...source, url: sourceUrl });

  const priorFrame = {
    ...destination,
    url: sourceUrl,
    documentId: 'prior-doc',
    errorOccurred: false,
  };
  const nextFrame = {
    ...destination,
    url: targetUrl,
    documentId: 'new-doc',
    errorOccurred: false,
  };
  let phase: 'preflight' | 'destination' = 'preflight';
  setup.browser.webNavigation.getFrame = () =>
    Promise.resolve(phase === 'preflight' ? priorFrame : nextFrame);

  const result = navigateLink({ tab: 8, url: targetUrl }, () => undefined);
  await setup.started;
  assert.equal(setup.fragment.listeners.size, 0);

  setup.commit.emit({ url: targetUrl, documentId: 'prior-doc' });
  assert.equal(
    await Promise.race([result, Promise.resolve('pending')]),
    'pending',
  );

  phase = 'destination';
  setup.commit.emit({ url: targetUrl, documentId: 'new-doc' });
  assert.deepEqual(await result, {
    tab: 8,
    status: 'observed',
    url: targetUrl,
  });
});

void it('ignores unrelated fragment updates during same-document fragment navigation until the target fragment fires', async (t) => {
  const setup = install(t);
  const sourceUrl = 'https://example.test/inbox#a';
  const targetUrl = 'https://example.test/inbox#b';
  setup.browser.tabs.get = () => Promise.resolve({ ...source, url: sourceUrl });

  const priorFrame = {
    ...destination,
    url: sourceUrl,
    documentId: 'same-doc',
    errorOccurred: false,
  };
  const targetFrame = {
    ...destination,
    url: targetUrl,
    documentId: 'same-doc',
    errorOccurred: false,
  };
  let phase: 'preflight' | 'destination' = 'preflight';
  setup.browser.webNavigation.getFrame = () =>
    Promise.resolve(phase === 'preflight' ? priorFrame : targetFrame);

  const result = navigateLink({ tab: 8, url: targetUrl }, () => undefined);
  await setup.started;
  assert.equal(setup.fragment.listeners.size, 1);

  setup.fragment.emit({
    url: 'https://example.test/inbox#c',
    documentId: 'same-doc',
  });
  assert.equal(
    await Promise.race([result, Promise.resolve('pending')]),
    'pending',
  );

  phase = 'destination';
  setup.fragment.emit({ url: targetUrl, documentId: 'same-doc' });
  assert.deepEqual(await result, {
    tab: 8,
    status: 'observed',
    url: 'https://example.test/inbox',
  });
});

void it('treats navigating to an empty fragment as same-document fragment navigation', async (t) => {
  const setup = install(t);
  const sourceUrl = 'https://example.test/inbox#a';
  const targetUrl = 'https://example.test/inbox#';
  setup.browser.tabs.get = () => Promise.resolve({ ...source, url: sourceUrl });

  const priorFrame = {
    ...destination,
    url: sourceUrl,
    documentId: 'same-doc',
    errorOccurred: false,
  };
  const targetFrame = {
    ...destination,
    url: targetUrl,
    documentId: 'same-doc',
    errorOccurred: false,
  };
  let phase: 'preflight' | 'destination' = 'preflight';
  setup.browser.webNavigation.getFrame = () =>
    Promise.resolve(phase === 'preflight' ? priorFrame : targetFrame);

  const result = navigateLink({ tab: 8, url: targetUrl }, () => undefined);
  await setup.started;
  assert.equal(setup.fragment.listeners.size, 1);

  phase = 'destination';
  setup.fragment.emit({ url: targetUrl, documentId: 'same-doc' });
  assert.deepEqual(await result, {
    tab: 8,
    status: 'observed',
    url: 'https://example.test/inbox',
  });
});

void it('uses fresh priorFrame.url to classify same-document fragment navigation when tabs.get has stale fragment', async (t) => {
  const setup = install(t);
  const targetUrl = 'https://example.test/inbox#b';
  setup.browser.tabs.get = () => Promise.resolve({ ...source, url: targetUrl });

  const priorFrame = {
    ...destination,
    url: 'https://example.test/inbox#a',
    documentId: 'same-doc',
    errorOccurred: false,
  };
  const targetFrame = {
    ...destination,
    url: targetUrl,
    documentId: 'same-doc',
    errorOccurred: false,
  };
  let phase: 'preflight' | 'destination' = 'preflight';
  setup.browser.webNavigation.getFrame = () =>
    Promise.resolve(phase === 'preflight' ? priorFrame : targetFrame);

  const result = navigateLink({ tab: 8, url: targetUrl }, () => undefined);
  await setup.started;
  assert.equal(setup.fragment.listeners.size, 1);

  phase = 'destination';
  setup.fragment.emit({ url: targetUrl, documentId: 'same-doc' });
  assert.deepEqual(await result, {
    tab: 8,
    status: 'observed',
    url: 'https://example.test/inbox',
  });
});

void it('reports a confirmed redirect with only its sanitized origin and pathname', async (t) => {
  const setup = install(t);
  const redirected = 'https://example.test/redirected?token=secret#frag';
  const result = navigateLink(input, () => undefined);
  await setup.started;
  setup.frame.url = redirected;
  setup.commit.emit({ url: redirected });
  assert.deepEqual(await result, {
    tab: input.tab,
    status: 'redirected',
    url: 'https://example.test/redirected',
  });
});

void it('reports superseded when a subsequent transition changes the frame URL before confirmation', async (t) => {
  const setup = install(t);
  const result = navigateLink(input, () => undefined);
  await setup.started;
  setup.commit.emit({ url: 'https://example.test/redirected' });
  assert.deepEqual(await result, {
    tab: input.tab,
    status: 'requested',
    loading_state: 'superseded',
    reason:
      'A subsequent navigation superseded the observed commit before confirmation.',
  });
});

void it('observes commits up to the 4.5s budget and reports loading states on expiry', async (t) => {
  const setup = install(t);
  t.mock.timers.enable({
    apis: ['setTimeout', 'Date'],
    now: 1_800_000_000_000,
  });
  const result = navigateLink(input, () => undefined);
  await setup.started;
  t.mock.timers.tick(2_000);
  setup.commit.emit({});
  assert.deepEqual(await result, {
    tab: 8,
    status: 'observed',
    url: 'https://example.test/article',
  });
});

void it('blocks redirects to excluded pages without leaking the excluded URL', async (t) => {
  for (const stage of ['committed', 'frame'] as const) {
    const setup = install(t);
    t.after(clearAccountPageExclusions);
    useAccountPageExclusions('fixture-account', crypto.randomUUID(), {
      revision: 1,
      exclusions: { domains: ['secret-host.example'], pages: [] },
    });
    const excludedUrl = 'https://secret-host.example/private?token=1';
    const result = navigateLink(input, () => undefined);
    await setup.started;
    if (stage === 'committed') {
      setup.frame.url = excludedUrl;
      setup.commit.emit({ url: excludedUrl });
    } else {
      setup.frame.url = excludedUrl;
      setup.commit.emit({ url: 'https://example.test/intermediate' });
    }
    await assert.rejects(result, (cause: unknown) => {
      assert.ok(cause instanceof BrowserOperationError);
      assert.equal(cause.failure.code, 'page-private');
      assert.equal(cause.failure.action?.status, 'succeeded');
      assert.equal(cause.message.includes('secret-host.example'), false);
      return true;
    });
  }
});

void it('classifies requested outcomes across loading, complete, error, missing frame, and non-HTTP(S) URLs', async (t) => {
  t.mock.timers.enable({
    apis: ['setTimeout', 'Date'],
    now: 1_800_000_000_000,
  });

  // 1. Timeout before commit while tab is loading or has pendingUrl -> 'loading'.
  for (const tabState of [
    { ...source, status: 'loading' },
    {
      ...source,
      status: 'complete',
      pendingUrl: 'https://example.test/next?secret=1',
    },
  ]) {
    const setup = install(t);
    let calls = 0;
    setup.browser.tabs.get = () => {
      calls += 1;
      return Promise.resolve(calls === 1 ? source : tabState);
    };
    const result = navigateLink(input, () => undefined);
    await setup.started;
    t.mock.timers.tick(4_500);
    const outcome = await result;
    assert.equal(outcome.status, 'requested');
    assert.equal(outcome.loading_state, 'loading');
    assert.ok(typeof outcome.reason === 'string' && outcome.reason.length > 0);
  }

  // 2. Timeout before commit when tab finished loading -> 'complete'.
  {
    const setup = install(t);
    let calls = 0;
    setup.browser.tabs.get = () => {
      calls += 1;
      return Promise.resolve(
        calls === 1
          ? source
          : { ...source, status: 'complete', pendingUrl: '' },
      );
    };
    const result = navigateLink(input, () => undefined);
    await setup.started;
    t.mock.timers.tick(4_500);
    const outcome = await result;
    assert.equal(outcome.status, 'requested');
    assert.equal(outcome.loading_state, 'complete');
  }

  // 3. Top frame reports errorOccurred -> 'error'.
  {
    const setup = install(t);
    setup.frame.errorOccurred = true;
    const result = navigateLink(input, () => undefined);
    await setup.started;
    setup.commit.emit({});
    const outcome = await result;
    assert.equal(outcome.status, 'requested');
    assert.equal(outcome.loading_state, 'error');
  }

  // 4. Top frame is missing (null or undefined) -> 'unknown' cleanly without throwing.
  for (const missing of [null, undefined]) {
    const setup = install(t);
    let calls = 0;
    setup.browser.webNavigation.getFrame = () => {
      calls += 1;
      return Promise.resolve(calls === 1 ? setup.frame : missing);
    };
    const result = navigateLink(input, () => undefined);
    await setup.started;
    setup.commit.emit({});
    const outcome = await result;
    assert.equal(outcome.status, 'requested');
    assert.equal(outcome.loading_state, 'unknown');
  }

  // 5. Post-commit getFrame timeout (Date.now() >= until) probes tabs.get for loading, complete, or unknown.
  for (const [probeResult, expectedState] of [
    [{ ...source, status: 'loading' }, 'loading'],
    [{ ...source, status: 'complete' }, 'complete'],
    [source, 'unknown'],
  ] as const) {
    const setup = install(t);
    let tabCalls = 0;
    setup.browser.tabs.get = () => {
      tabCalls += 1;
      return Promise.resolve(tabCalls === 1 ? source : probeResult);
    };
    let frameCalls = 0;
    const stalledFrame = Promise.withResolvers<typeof setup.frame>();
    setup.browser.webNavigation.getFrame = () => {
      frameCalls += 1;
      return frameCalls === 1
        ? Promise.resolve({
            ...setup.frame,
            url: source.url,
            documentId: 'old',
          })
        : stalledFrame.promise;
    };
    const result = navigateLink(input, () => undefined);
    await setup.started;
    setup.commit.emit({});
    t.mock.timers.tick(4_500);
    const outcome = await result;
    assert.equal(outcome.status, 'requested');
    assert.equal(outcome.loading_state, expectedState);
  }

  // 5. Non-HTTP(S) frame URL without error -> 'unknown' without leaking the URL.
  {
    const setup = install(t);
    setup.frame.url = 'about:blank';
    const result = navigateLink(input, () => undefined);
    await setup.started;
    setup.commit.emit({ url: 'about:blank' });
    const outcome = await result;
    assert.equal(outcome.status, 'requested');
    assert.equal(outcome.loading_state, 'unknown');
    assert.equal(outcome.reason?.includes('about:blank'), false);
  }
});

void it('downgrades redirects and detailed loading outcomes when includeDetails is false', async (t) => {
  // Redirect downgrade.
  {
    const setup = install(t);
    const redirected = 'https://example.test/redirected?token=secret#frag';
    const result = navigateLink(input, () => undefined, undefined, {
      includeDetails: false,
    });
    await setup.started;
    setup.frame.url = redirected;
    setup.commit.emit({ url: redirected });
    assert.deepEqual(await result, { tab: input.tab, status: 'requested' });
  }

  // Timeout downgrade.
  {
    const setup = install(t);
    t.mock.timers.enable({
      apis: ['setTimeout', 'Date'],
      now: 1_800_000_000_000,
    });
    const result = navigateLink(input, () => undefined, undefined, {
      includeDetails: false,
    });
    await setup.started;
    t.mock.timers.tick(4_500);
    assert.deepEqual(await result, { tab: input.tab, status: 'requested' });
  }
});

void it('blocks native navigation when the connection ends during preflight', async (t) => {
  const setup = install(t);
  const tab = Promise.withResolvers<typeof source>();
  setup.browser.tabs.get = () => tab.promise;
  const connection = new AbortController();
  let invalidated = false;
  const result = navigateLink(
    input,
    () => {
      invalidated = true;
    },
    connection.signal,
  );
  connection.abort(new Error('Browser removed.'));
  tab.resolve(source);
  await assert.rejects(result, (cause: unknown) => {
    assert.ok(cause instanceof BrowserOperationError);
    assert.equal(cause.failure.action?.status, 'not-attempted');
    return true;
  });
  assert.deepEqual(setup.updates, []);
  assert.equal(invalidated, false);
  assert.equal(setup.commit.listeners.size, 0);
  assert.equal(setup.fragment.listeners.size, 0);
});

for (const [endpoint, rule] of [
  ['source', source.url],
  ['destination', 'https://example.test/article'],
] as const) {
  void it(`blocks navigation when a new rule excludes the ${endpoint} during preflight`, async (t) => {
    const setup = install(t);
    t.after(clearAccountPageExclusions);
    const tab = Promise.withResolvers<typeof source>();
    setup.browser.tabs.get = () => tab.promise;
    const result = navigateLink(input, () =>
      assert.fail('View changed before dispatch'),
    );
    useAccountPageExclusions('fixture-account', crypto.randomUUID(), {
      revision: 1,
      exclusions: { domains: [], pages: [rule] },
    });
    tab.resolve(source);
    await assert.rejects(
      result,
      (cause: unknown) =>
        cause instanceof BrowserOperationError &&
        cause.failure.code === 'page-private' &&
        cause.failure.action?.status === 'not-attempted',
    );
    assert.deepEqual(setup.updates, []);
  });
}

void it('reports that navigation was sent when Chrome loses the tab during landing verification', async (t) => {
  const setup = install(t);
  const lost = new Error('The tab closed');
  setup.browser.webNavigation.getFrame = () => Promise.reject(lost);
  const result = navigateLink(input, () => undefined);
  await setup.started;
  setup.commit.emit({});
  await assert.rejects(
    result,
    (cause: unknown) =>
      cause instanceof BrowserOperationError &&
      cause.cause === lost &&
      cause.failure.action?.status === 'succeeded',
  );
  assert.equal(setup.updates.length, 1);
});

void it('rejects private tabs and restricted URLs before changing the view or tab', async (t) => {
  const setup = install(t);
  let invalidations = 0;
  for (const [tab, url] of [
    [{ ...source, incognito: true }, input.url],
    [{ ...source, url: 'chrome://settings/' }, input.url],
    [source, 'file:///local-page'],
  ] as const) {
    setup.browser.tabs.get = () => Promise.resolve(tab);
    await assert.rejects(
      navigateLink({ ...input, url }, () => {
        invalidations += 1;
      }),
      (cause: unknown) =>
        cause instanceof BrowserOperationError &&
        cause.failure.action?.status === 'not-attempted',
    );
  }
  assert.equal(invalidations, 0);
  assert.equal(setup.updates.length, 0);
});

void it('expires a stalled preflight without late dispatch', async (t) => {
  const setup = install(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const preflight = Promise.withResolvers<typeof source>();
  setup.browser.tabs.get = () => preflight.promise;
  const result = navigateLink(input, () =>
    assert.fail('View changed before dispatch'),
  );
  t.mock.timers.runAll();
  await assert.rejects(
    result,
    (cause: unknown) =>
      cause instanceof BrowserOperationError &&
      cause.failure.action?.status === 'not-attempted',
  );
  preflight.resolve(source);
  await Promise.resolve();
  assert.equal(setup.updates.length, 0);
});

void it('detaches listeners at expiry and keeps the native update pending until Chrome answers', async (t) => {
  const setup = install(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const update = Promise.withResolvers<undefined>();
  const invoked = Promise.withResolvers<undefined>();
  setup.browser.tabs.update = () => {
    invoked.resolve(undefined);
    return update.promise;
  };
  const result = navigateLink(input, () => undefined);
  await invoked.promise;
  assert.equal(setup.commit.listeners.size, 1);
  assert.equal(setup.fragment.listeners.size, 0);
  t.mock.timers.runAll();
  assert.equal(setup.commit.listeners.size, 0);
  assert.equal(setup.fragment.listeners.size, 0);
  assert.equal(
    await Promise.race([result, Promise.resolve('pending')]),
    'pending',
  );
  update.reject(new Error('Chrome lost the tab'));
  await assert.rejects(
    result,
    (cause: unknown) =>
      cause instanceof BrowserOperationError &&
      cause.failure.action?.status === 'unknown',
  );
});
