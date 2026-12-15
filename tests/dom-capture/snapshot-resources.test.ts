import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { withPublicAddressSpace } from '../../extension/dom-capture/snapshot/resource-rules.ts';
import {
  fetchResource,
  fetchStylesheetText,
  type FetchContext,
} from '../../extension/dom-capture/snapshot/resources.ts';
import { createUrlExclusionChecker } from '../../extension/dom-capture/url-exclusions.ts';
import { withGlobals } from './page-functions.ts';

function context(
  remainingMs: number,
  overrides?: Partial<FetchContext>,
): FetchContext {
  return {
    deadline: Date.now() + remainingMs,
    nonce: 'test',
    refused: () => false,
    excluded: () => Promise.resolve(false),
    documentOrigin: 'https://news.example.org',
    ...overrides,
  };
}

function requestHref(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function responseWithUrl(
  body: string,
  finalUrl: string,
  contentType = 'image/png',
): Response {
  const res = new Response(body, {
    status: 200,
    headers: { 'content-type': contentType },
  });
  Object.defineProperty(res, 'url', { value: finalUrl });
  return res;
}

void describe('fetchResource for data: URLs', () => {
  void it('reads a resource up to the limit', async () => {
    const base64 = await fetchResource(
      `data:image/png;base64,${btoa('abcdef')}`,
      context(1_000),
      6,
    );
    assert.ok(base64 instanceof Blob);
    assert.equal(base64.type, 'image/png');
    assert.equal(await base64.text(), 'abcdef');
    const text = await fetchResource('data:,a%20b%20c', context(1_000), 5);
    assert.ok(text instanceof Blob);
    assert.equal(await text.text(), 'a b c');
  });

  void it('reports a resource past the limit as too large', async () => {
    const live = context(1_000);
    assert.equal(
      await fetchResource(`data:;base64,${btoa('abcdefg')}`, live, 6),
      'too-large',
    );
    assert.equal(await fetchResource('data:,a%20b%20c!', live, 5), 'too-large');
    // The refusal is that resource's alone.
    const next = await fetchResource('data:,ok', live, 5);
    assert.ok(next instanceof Blob);
    assert.equal(await next.text(), 'ok');
  });

  void it('reports a malformed resource as unreadable', async () => {
    assert.equal(
      await fetchResource('data:;base64,%%%', context(1_000), 8),
      null,
    );
  });

  void it('decodes nothing once the deadline has passed', async () => {
    assert.equal(await fetchResource('data:,late', context(0), 8), 'deadline');
    assert.equal(await fetchResource('data:,late', context(-1), 8), 'deadline');
  });
});

void it('discards inline bytes when decoding reaches the deadline', async (t) => {
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  const started = context(1);
  const decode = atob;
  t.mock.method(globalThis, 'atob', (value: string) => {
    now = started.deadline;
    return decode(value);
  });

  assert.equal(await fetchResource('data:;base64,QQ==', started), 'deadline');
});

void it('serves a cached resource only before the snapshot deadline', async (t) => {
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  const started = context(1_000);
  const fetch = t.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(new Response('cached')),
  );
  const url = 'blob:snapshot-resource-cache-deadline-test';

  const first = await fetchResource(url, started);
  assert.ok(first instanceof Blob);
  assert.equal(await first.text(), 'cached');
  assert.equal(await fetchResource(url, started), first);
  now = started.deadline;
  assert.equal(await fetchResource(url, started), 'deadline');
  assert.equal(fetch.mock.callCount(), 1);
});

void it('discards stylesheet text that reaches the deadline while being read', async (t) => {
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  const started = context(1_000);
  const url = 'data:text/css,a%7Bcolor:red%7D';
  assert.deepEqual(await fetchStylesheetText(url, started), {
    text: 'a{color:red}',
  });

  const read = t.mock.method(Blob.prototype, 'text', () => {
    now = started.deadline;
    return Promise.resolve('a{color:red}');
  });
  assert.equal(await fetchStylesheetText(url, started), 'deadline');
  assert.equal(await fetchStylesheetText(url, started), 'deadline');
  assert.equal(read.mock.callCount(), 1);
});

void it('stops waiting for stylesheet text at the snapshot deadline', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const readStarted = Promise.withResolvers<undefined>();
  const pendingText = Promise.withResolvers<string>();
  t.mock.method(Blob.prototype, 'text', () => {
    readStarted.resolve(undefined);
    return pendingText.promise;
  });

  const sheet = fetchStylesheetText(
    'data:text/css,a%7Bcolor:red%7D',
    context(1_000),
  );
  await readStarted.promise;
  t.mock.timers.tick(1_000);
  assert.equal(await sheet, 'deadline');
  pendingText.resolve('a{color:red}');
});

void it('requests nothing the document policy refused to load', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(new Response('bytes')),
  );
  const url = 'https://tracker.example/snapshot-resource-refusal-test.png';
  const reading = context(1_000);
  const refusing = {
    ...context(1_000),
    refused: (asked: string) => asked === url,
  };

  assert.equal(await fetchResource(url, refusing), null);
  assert.equal(await fetchStylesheetText(url, refusing), null);
  assert.equal(fetch.mock.callCount(), 0);

  // What an earlier capture read is not served once it is refused.
  assert.ok((await fetchResource(url, reading)) instanceof Blob);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(await fetchResource(url, refusing), null);
  assert.equal(fetch.mock.callCount(), 1);
});

void it('blocks cross-origin private-network fetches, enforces Blocked Sites before cache and after redirect, and pins cross-origin public pageFetch to targetAddressSpace: public', async (t) => {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  let workerCalls = 0;

  t.mock.method(
    globalThis,
    'fetch',
    (input: string | URL | Request, init?: RequestInit) => {
      const target = requestHref(input);
      seen.push({ url: target, init });
      if (target === 'https://cdn.example.org/redirect-private.png')
        return Promise.resolve(
          responseWithUrl('secret', 'http://127.0.0.1:8080/internal.png'),
        );
      if (target === 'https://cdn.example.org/redirect-excluded.png')
        return Promise.resolve(
          responseWithUrl('blocked', 'https://bank.example.org/private.png'),
        );
      return Promise.resolve(
        new Response('ok', {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
      );
    },
  );

  await withGlobals(
    {
      chrome: {
        runtime: {
          sendMessage: () => {
            workerCalls += 1;
            return Promise.resolve({
              ok: false,
              error: 'unexpected worker call',
            });
          },
        },
      },
    },
    async () => {
      // 1. Public document blocks cross-origin private-network literals without calling fetch or worker.
      const publicCtx = context(5_000, {
        excluded: (url) =>
          Promise.resolve(new URL(url).hostname === 'bank.example.org'),
      });
      for (const privateUrl of [
        'http://127.0.0.1/secret.png',
        'https://169.254.169.254/latest/meta-data/',
        'https://[::1]/local.png',
        'https://intranet/logo.png',
        'https://printer.local/status.png',
        'https://192.168.1.1/router.png',
      ]) {
        assert.equal(
          await fetchResource(privateUrl, publicCtx),
          null,
          `should block ${privateUrl}`,
        );
      }
      assert.equal(seen.length, 0);
      assert.equal(workerCalls, 0);

      // 2. Public cross-origin fetch uses targetAddressSpace: 'public' and credentials: 'omit' (preserving redirects/referrer).
      const crossOrigin = await fetchResource(
        'https://cdn.example.org/public-asset.png',
        publicCtx,
      );
      assert.ok(crossOrigin instanceof Blob);
      assert.equal(seen.length, 1);
      const firstInit = seen[0]?.init;
      assert.ok(firstInit !== undefined);
      assert.equal(firstInit.credentials, 'omit');
      assert.equal(Reflect.get(firstInit, 'targetAddressSpace'), 'public');
      assert.equal(firstInit.redirect, undefined);

      // 3. Same-origin public fetch keeps credentials: 'same-origin' without targetAddressSpace.
      const sameOrigin = await fetchResource(
        'https://news.example.org/same-origin-asset.png',
        publicCtx,
      );
      assert.ok(sameOrigin instanceof Blob);
      assert.equal(seen.length, 2);
      const secondInit = seen[1]?.init;
      assert.ok(secondInit !== undefined);
      assert.equal(secondInit.credentials, 'same-origin');
      assert.equal(Reflect.get(secondInit, 'targetAddressSpace'), undefined);

      // 4. Blocked Sites check runs BEFORE cache lookup (cannot serve previously cached URL once excluded).
      const excludedLaterCtx: FetchContext = {
        ...publicCtx,
        excluded: (url) =>
          Promise.resolve(url === 'https://cdn.example.org/public-asset.png'),
      };
      assert.equal(
        await fetchResource(
          'https://cdn.example.org/public-asset.png',
          excludedLaterCtx,
        ),
        null,
      );
      assert.equal(seen.length, 2);

      // 5. Redirect to private IP or Blocked Site cancels body and returns null without falling back to workerFetch.
      assert.equal(
        await fetchResource(
          'https://cdn.example.org/redirect-private.png',
          publicCtx,
        ),
        null,
      );
      assert.equal(
        await fetchResource(
          'https://cdn.example.org/redirect-excluded.png',
          publicCtx,
        ),
        null,
      );
      assert.equal(workerCalls, 0);

      // 6. Opaque 'null' origin fails closed as public: blocks private IPs and uses credentials: 'omit' + targetAddressSpace: 'public'.
      const opaqueCtx: FetchContext = {
        ...publicCtx,
        documentOrigin: 'null',
      };
      assert.equal(
        await fetchResource('http://127.0.0.1/opaque.png', opaqueCtx),
        null,
      );
      const opaquePublic = await fetchResource(
        'https://cdn.example.org/opaque-ok.png',
        opaqueCtx,
      );
      assert.ok(opaquePublic instanceof Blob);
      const lastOpaqueInit = seen.at(-1)?.init;
      assert.ok(lastOpaqueInit !== undefined);
      assert.equal(lastOpaqueInit.credentials, 'omit');
      assert.equal(Reflect.get(lastOpaqueInit, 'targetAddressSpace'), 'public');

      // 7. Local page keeps same-origin private fetches working with credentials: 'same-origin'.
      const localCtx: FetchContext = {
        ...publicCtx,
        documentOrigin: 'http://127.0.0.1:3000',
      };
      const localAsset = await fetchResource(
        'http://127.0.0.1:3000/local-logo.png',
        localCtx,
      );
      assert.ok(localAsset instanceof Blob);
      const lastLocalInit = seen.at(-1)?.init;
      assert.ok(lastLocalInit !== undefined);
      assert.equal(lastLocalInit.credentials, 'same-origin');
      assert.equal(Reflect.get(lastLocalInit, 'targetAddressSpace'), undefined);
    },
  );
});

void it('blocks leading whitespace and C0 controls and re-checks cached redirect targets on cache hit', async (t) => {
  const seen: string[] = [];
  let workerCalls = 0;

  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const target = requestHref(input);
    seen.push(target);
    if (target === 'https://cdn.example.org/page-redir-later-blocked.png')
      return Promise.resolve(
        responseWithUrl(
          'page-redirect-bytes',
          'https://later-blocked.example.org/avatar.png',
        ),
      );
    if (target === 'https://cdn.example.org/worker-redir-later-blocked.png')
      return Promise.reject(new TypeError('CORS failure'));
    return Promise.resolve(new Response('ok', { status: 200 }));
  });

  const ctx1 = context(5_000, {
    nonce: '00000000-0000-4000-8000-000000000001',
    excluded: (url) =>
      Promise.resolve(new URL(url).hostname === 'bank.example.org'),
  });

  const fakeChrome = {
    runtime: {
      sendMessage: (msg: unknown) => {
        workerCalls += 1;
        if (
          typeof msg === 'object' &&
          msg !== null &&
          Reflect.get(msg, 'url') ===
            'https://cdn.example.org/worker-redir-later-blocked.png'
        ) {
          return Promise.resolve({
            ok: true,
            base64: btoa('worker-bytes'),
            mimeType: 'image/png',
            finalUrl: 'https://later-blocked-worker.example.org/avatar.png',
          });
        }
        return Promise.resolve({ ok: false, error: 'unexpected worker call' });
      },
    },
  };

  await withGlobals({ chrome: fakeChrome }, async () => {
    // 1. Leading whitespace / C0 controls cannot bypass Blocked Sites or private-network checks.
    for (const sneaky of [
      ' https://bank.example.org/secret.png',
      '\thttps://bank.example.org/secret.png',
      '\u0001https://bank.example.org/secret.png',
      ' https://127.0.0.1/secret.png',
      '\thttp://[::1]/secret.png',
    ]) {
      assert.equal(await fetchResource(sneaky, ctx1), null, sneaky);
    }
    assert.equal(seen.length, 0);
    assert.equal(workerCalls, 0);

    // 2. Page-fetched redirect target is cached alongside finalUrl and re-checked when newly excluded or refused.
    const firstPageRedir = await fetchResource(
      'https://cdn.example.org/page-redir-later-blocked.png',
      ctx1,
    );
    assert.ok(firstPageRedir instanceof Blob);
    assert.equal(seen.length, 1);

    // Still served from cache when neither initial nor final URL is blocked.
    const secondPageRedir = await fetchResource(
      'https://cdn.example.org/page-redir-later-blocked.png',
      ctx1,
    );
    assert.equal(secondPageRedir, firstPageRedir);
    assert.equal(seen.length, 1);

    // Newly adding the redirect target to Blocked Sites or CSP refusals blocks the cache hit.
    assert.equal(
      await fetchResource(
        'https://cdn.example.org/page-redir-later-blocked.png',
        {
          ...ctx1,
          excluded: (url) =>
            Promise.resolve(
              new URL(url).hostname === 'later-blocked.example.org',
            ),
        },
      ),
      null,
    );
    assert.equal(
      await fetchResource(
        'https://cdn.example.org/page-redir-later-blocked.png',
        {
          ...ctx1,
          refused: (url) =>
            new URL(url).hostname === 'later-blocked.example.org',
        },
      ),
      null,
    );
    assert.equal(seen.length, 1);

    // 3. Service-worker fallback redirect target is also recorded and re-checked on cache hit.
    const firstWorkerRedir = await fetchResource(
      'https://cdn.example.org/worker-redir-later-blocked.png',
      ctx1,
    );
    assert.ok(firstWorkerRedir instanceof Blob);
    assert.equal(workerCalls, 1);
    assert.equal(
      await fetchResource(
        'https://cdn.example.org/worker-redir-later-blocked.png',
        {
          ...ctx1,
          excluded: (url) =>
            Promise.resolve(
              new URL(url).hostname === 'later-blocked-worker.example.org',
            ),
        },
      ),
      null,
    );
    assert.equal(workerCalls, 1);
  });
});

void it('withPublicAddressSpace and createUrlExclusionChecker enforce address-space pinning and fail-closed memoized checks', async () => {
  const base: RequestInit = { credentials: 'omit' };
  for (const [url, origin, expected] of [
    ['https://cdn.example.org/a.png', 'https://news.example.org', 'public'],
    ['https://news.example.org/a.png', 'https://news.example.org', undefined],
    ['https://cdn.example.org/a.png', 'http://127.0.0.1:3000', undefined],
    ['blob:https://news.example.org/1', 'https://news.example.org', undefined],
  ] as const) {
    assert.equal(
      Reflect.get(
        withPublicAddressSpace(base, new URL(url), origin),
        'targetAddressSpace',
      ),
      expected,
      `${origin} -> ${url}`,
    );
  }

  let sent = 0;
  const fakeChrome = {
    runtime: {
      sendMessage: (msg: unknown) => {
        sent += 1;
        const url: unknown =
          typeof msg === 'object' && msg !== null
            ? Reflect.get(msg, 'url')
            : null;
        if (url === 'https://error.example.org/a')
          return Promise.reject(new Error('disconnected'));
        return Promise.resolve({
          ok: true,
          excluded: url === 'https://blocked.example.org/a',
        });
      },
    },
  };

  await withGlobals({ chrome: fakeChrome }, async () => {
    const checker = createUrlExclusionChecker(
      '00000000-0000-4000-8000-000000000001',
    );
    assert.equal(await checker('https://allowed.example.org/a'), false);
    assert.equal(await checker('https://allowed.example.org/a'), false);
    assert.equal(sent, 1);
    assert.equal(await checker('https://blocked.example.org/a'), true);
    assert.equal(await checker('https://error.example.org/a'), true);
    assert.equal(await checker('javascript:alert(1)'), true);
    // Invalid nonce fails closed without messaging the service worker.
    const badNonce = createUrlExclusionChecker('not-a-uuid');
    assert.equal(await badNonce('https://allowed.example.org/a'), true);
  });
});

void it('rejects initial workerFetch and pageFetch redirect targets on CSP refusal, private IP, or non-HTTP(S) without caching or worker fallback', async (t) => {
  const workerFinalByUrl = new Map<string, string>();
  const pageFinalByUrl = new Map<string, string>();
  let fetchCalls = 0;
  let workerCalls = 0;

  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    fetchCalls += 1;
    const target = requestHref(input);
    if (workerFinalByUrl.has(target))
      return Promise.reject(new TypeError('CORS failure'));
    const redirected = pageFinalByUrl.get(target);
    if (redirected !== undefined)
      return Promise.resolve(responseWithUrl('blocked-bytes', redirected));
    return Promise.resolve(responseWithUrl('clean-bytes', target));
  });

  const fakeChrome = {
    runtime: {
      sendMessage: (msg: unknown) => {
        workerCalls += 1;
        const url: unknown =
          typeof msg === 'object' && msg !== null
            ? Reflect.get(msg, 'url')
            : '';
        const finalUrl =
          typeof url === 'string' ? workerFinalByUrl.get(url) : undefined;
        return Promise.resolve({
          ok: true,
          base64: btoa('worker-bytes'),
          mimeType: 'image/png',
          ...(finalUrl !== undefined ? { finalUrl } : {}),
        });
      },
    },
  };

  const baseCtx = context(5_000, {
    nonce: '00000000-0000-4000-8000-000000000002',
    refused: (u) => new URL(u).hostname === 'csp-refused.example.org',
  });

  // 1. Initial workerFetch redirect to CSP-refused or private-network finalUrl
  // returns null and does NOT cache.
  const workerCases = [
    {
      label: 'workerFetch CSP-refused finalUrl',
      url: 'https://cdn.example.org/init-worker-csp-refused.png',
      finalUrl: 'https://csp-refused.example.org/tracker.png',
    },
    {
      label: 'workerFetch private IPv4 finalUrl',
      url: 'https://cdn.example.org/init-worker-private-v4.png',
      finalUrl: 'http://127.0.0.1/internal.png',
    },
    {
      label: 'workerFetch private IPv6 finalUrl',
      url: 'https://cdn.example.org/init-worker-private-v6.png',
      finalUrl: 'https://[::1]/internal.png',
    },
  ] as const;

  const verifyWorkerAndPageRejections = async (): Promise<void> => {
    for (const entry of workerCases) {
      workerFinalByUrl.set(entry.url, entry.finalUrl);
      const beforeWorker = workerCalls;
      assert.equal(await fetchResource(entry.url, baseCtx), null, entry.label);
      assert.equal(workerCalls, beforeWorker + 1, entry.label);

      // Proves nothing was cached: a later unredirected answer succeeds via a new fetch.
      workerFinalByUrl.delete(entry.url);
      const recovered = await fetchResource(entry.url, baseCtx);
      assert.ok(
        recovered instanceof Blob,
        `${entry.label} must not cache null`,
      );
    }

    // 2. Initial pageFetch redirect to CSP-refused or non-HTTP(S) response.url
    // returns null WITHOUT falling back to workerFetch and WITHOUT caching.
    const pageCases = [
      {
        label: 'pageFetch CSP-refused response.url',
        url: 'https://cdn.example.org/init-page-csp-refused.png',
        finalUrl: 'https://csp-refused.example.org/secret.png',
      },
      {
        label: 'pageFetch file: response.url',
        url: 'https://cdn.example.org/init-page-file-url.png',
        finalUrl: 'file:///etc/passwd',
      },
      {
        label: 'pageFetch data: response.url',
        url: 'https://cdn.example.org/init-page-data-url.png',
        finalUrl: 'data:image/png;base64,AA==',
      },
      {
        label: 'pageFetch unparseable response.url',
        url: 'https://cdn.example.org/init-page-invalid-url.png',
        finalUrl: 'not a valid url',
      },
    ] as const;

    const workerCallsBeforePage = workerCalls;
    for (const entry of pageCases) {
      pageFinalByUrl.set(entry.url, entry.finalUrl);
      const beforeFetch = fetchCalls;
      assert.equal(await fetchResource(entry.url, baseCtx), null, entry.label);
      assert.equal(fetchCalls, beforeFetch + 1, entry.label);
      assert.equal(workerCalls, workerCallsBeforePage, entry.label);

      // Proves nothing was cached: removing the bad redirect lets a new fetch succeed.
      pageFinalByUrl.delete(entry.url);
      const recovered = await fetchResource(entry.url, baseCtx);
      assert.ok(
        recovered instanceof Blob,
        `${entry.label} must not cache null`,
      );
      assert.equal(fetchCalls, beforeFetch + 2, entry.label);
    }
  };

  await withGlobals({ chrome: fakeChrome }, verifyWorkerAndPageRejections);
});

void it('returns deadline when a cached redirect target exclusion check exceeds the snapshot deadline', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const initialUrl = 'https://cdn.example.org/cache-hit-final-deadline.png';
  const redirectedUrl = 'https://images.example.org/final-deadline-target.png';

  const fetchMock = t.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(responseWithUrl('cached-redirect-bytes', redirectedUrl)),
  );

  // Prime the cache with an allowed redirect.
  const primed = await fetchResource(initialUrl, context(5_000));
  assert.ok(primed instanceof Blob);
  assert.equal(fetchMock.mock.callCount(), 1);

  // On cache hit, initial URL check resolves immediately, while the cached
  // finalUrl exclusion check hangs past the deadline.
  const finalCheckStarted = Promise.withResolvers<undefined>();
  const pendingFinalCheck = Promise.withResolvers<boolean>();
  const slowFinalCtx = context(1_000, {
    excluded: (url) => {
      if (url === redirectedUrl) {
        finalCheckStarted.resolve(undefined);
        return pendingFinalCheck.promise;
      }
      return Promise.resolve(false);
    },
  });

  const pending = fetchResource(initialUrl, slowFinalCtx);
  await finalCheckStarted.promise;
  t.mock.timers.tick(1_000);
  assert.equal(await pending, 'deadline');
  assert.equal(fetchMock.mock.callCount(), 1);
  pendingFinalCheck.resolve(false);
});
