import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';

import { reportUninstall } from '../../src/sign-in/browser-uninstall-page.ts';
import { signInReturn } from '../../src/sign-in/return-to.ts';
import {
  browserUninstallPage,
  browserUninstallPageHeaders,
  extensionStoreMeta,
} from './load-sign-in.ts';

function stubBrowserGlobals(
  context: TestContext,
  options: {
    readonly hash: string;
    readonly pathname?: string;
    readonly fetchResponse?: Response | Error;
  },
): {
  readonly status: { textContent: string };
  readonly replaced: string[];
  readonly requests: { readonly url: unknown; readonly init: RequestInit }[];
} {
  const status = { textContent: 'Updating your browser list…' };
  const replaced: string[] = [];
  const requests: { readonly url: unknown; readonly init: RequestInit }[] = [];
  const pathname = options.pathname ?? '/monitor/browser-uninstall';
  const previous = new Map<string, PropertyDescriptor | undefined>();
  function setGlobal(name: string, value: unknown): void {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  setGlobal('document', {
    getElementById: (id: string) => (id === 'uninstall-status' ? status : null),
  });
  setGlobal('location', { hash: options.hash, pathname });
  setGlobal('history', {
    replaceState: (_state: unknown, _title: string, next: string) => {
      replaced.push(next);
    },
  });
  setGlobal('fetch', (url: unknown, init: RequestInit) => {
    requests.push({ url, init });
    if (options.fetchResponse instanceof Error)
      return Promise.reject(options.fetchResponse);
    return Promise.resolve(
      options.fetchResponse ?? new Response(null, { status: 204 }),
    );
  });
  context.after(() => {
    for (const [name, descriptor] of previous) {
      if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
      else Object.defineProperty(globalThis, name, descriptor);
    }
  });
  return { status, replaced, requests };
}

void describe('browser uninstall landing page', () => {
  void it('renders clear uninstall copy, CWS reinstall and settings CTAs, and unchanged security headers', () => {
    const storeUrl = 'https://chromewebstore.google.com/detail/ventrilo/abc123';
    const html = browserUninstallPage({ store: storeUrl });
    assert.match(
      html,
      /<title>Ventrilo Browser Control was removed from Chrome<\/title>/u,
    );
    assert.match(
      html,
      /<h1>Ventrilo Browser Control was removed from Chrome<\/h1>/u,
    );
    assert.match(
      html,
      /<p id="uninstall-status" role="status">Updating your browser list…<\/p>/u,
    );
    assert.match(
      html,
      /<a class="button" href="https:\/\/chromewebstore\.google\.com\/detail\/ventrilo\/abc123">Reinstall extension<\/a>/u,
    );
    assert.match(
      html,
      /<a class="button secondary" href="\/monitor\/\?settings=browsers">Open Monitor settings<\/a>/u,
    );
    const settingsHref =
      /<a class="button secondary" href="([^"]+)">Open Monitor settings<\/a>/u.exec(
        html,
      )?.[1];
    assert.equal(settingsHref, '/monitor/?settings=browsers');
    assert.equal(
      signInReturn(settingsHref, 'https://mcp.ventrilo.ai'),
      'https://mcp.ventrilo.ai/monitor/?settings=browsers',
    );
    assert.match(
      html,
      /<script type="module" src="\/monitor\/browser-uninstall\/page\.js"><\/script>/u,
    );
    assert.doesNotMatch(html, /Ventrilo browser removal/u);
    assert.doesNotMatch(html, />Open Ventrilo</u);

    const unpackedHtml = browserUninstallPage({ unpacked: 'dist/extension' });
    assert.match(
      unpackedHtml,
      /<a class="button" href="\/setup">Reinstall extension<\/a>/u,
    );

    const headers = new Headers(browserUninstallPageHeaders);
    assert.equal(headers.get('Content-Type'), 'text/html; charset=utf-8');
    assert.equal(headers.get('Cache-Control'), 'no-store');
    assert.equal(
      headers.get('Content-Security-Policy'),
      "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    assert.equal(headers.get('Referrer-Policy'), 'same-origin');
    assert.equal(headers.get('X-Content-Type-Options'), 'nosniff');
  });

  void it('updates the status copy after confirming disconnection and strips the fragment', async (context) => {
    const bridge = `v1.${'a'.repeat(64)}.${'A'.repeat(43)}`;
    const key = '00000000-0000-4000-8000-000000000001';
    const { status, replaced, requests } = stubBrowserGlobals(context, {
      hash: `#${bridge}~${key}`,
      fetchResponse: new Response(null, { status: 204 }),
    });
    await reportUninstall();
    assert.deepEqual(replaced, ['/monitor/browser-uninstall']);
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.ok(request);
    assert.equal(request.url, '/monitor/browser-uninstall');
    assert.equal(request.init.method, 'POST');
    assert.equal(request.init.credentials, 'omit');
    assert.equal(request.init.body, JSON.stringify({ bridge, key }));
    assert.equal(
      status.textContent,
      'This Chrome profile has been disconnected. Your past task history is still available in Ventrilo Monitor.',
    );
  });

  void it('reports stale uninstall reports clearly', async (context) => {
    const bridge = `v1.${'a'.repeat(64)}.${'A'.repeat(43)}`;
    const key = '00000000-0000-4000-8000-000000000001';
    const stale = stubBrowserGlobals(context, {
      hash: `#${bridge}~${key}`,
      fetchResponse: new Response(null, { status: 410 }),
    });
    await reportUninstall();
    assert.equal(
      stale.status.textContent,
      'This uninstall report is no longer current. You can check your browser list in Monitor settings.',
    );
  });

  void it('handles missing or malformed uninstall fragments without posting', async (context) => {
    const missing = stubBrowserGlobals(context, { hash: '' });
    await reportUninstall();
    assert.equal(missing.requests.length, 0);
    assert.equal(
      missing.status.textContent,
      'You can check your browser list in Monitor settings.',
    );
  });

  void it('reports malformed uninstall fragments with extra segments clearly', async (context) => {
    const malformed = stubBrowserGlobals(context, { hash: '#a~b~c' });
    await reportUninstall();
    assert.equal(malformed.requests.length, 0);
    assert.deepEqual(malformed.replaced, ['/monitor/browser-uninstall']);
    assert.equal(
      malformed.status.textContent,
      'You can check your browser list in Monitor settings.',
    );
  });

  void it('reports failed uninstall reports clearly', async (context) => {
    const bridge = `v1.${'a'.repeat(64)}.${'A'.repeat(43)}`;
    const key = '00000000-0000-4000-8000-000000000001';
    const failed = stubBrowserGlobals(context, {
      hash: `#${bridge}~${key}`,
      fetchResponse: new Response('error', { status: 500 }),
    });
    await reportUninstall();
    assert.equal(
      failed.status.textContent,
      'Couldn’t confirm the uninstall report. Check your browser list in Monitor settings.',
    );
  });

  void it('restores browser globals after prior uninstall tests complete', () => {
    assert.equal(typeof globalThis.fetch, 'function');
    assert.equal('document' in globalThis, false);
    assert.equal('location' in globalThis, false);
    assert.equal('history' in globalThis, false);
  });
});

void describe('extensionStoreMeta', () => {
  const storeUrl =
    'https://chromewebstore.google.com/detail/ventrilo/abcdefghijklmnopabcdefghijklmnop';

  void it('emits an escaped meta tag only for valid https Chrome Web Store configs', () => {
    assert.equal(
      extensionStoreMeta({ store: `${storeUrl}?hl=en&utm=1` }),
      `<meta name="ventrilo-extension-store" content="${storeUrl}?hl=en&#38;utm=1">`,
    );
    assert.equal(extensionStoreMeta({ unpacked: 'dist/extension' }), '');
    assert.equal(extensionStoreMeta({ store: 'http://example.com' }), '');
    assert.equal(
      extensionStoreMeta({ store: 'https://user:pass@example.com/ext' }),
      '',
    );
    assert.equal(extensionStoreMeta(undefined), '');
  });
});
