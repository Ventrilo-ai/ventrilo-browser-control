import { z } from 'zod';

import {
  loopbackVerifyNoncePattern,
  loopbackVerifyServerPath,
} from './access-key.ts';
import {
  authPage,
  escapeHtml,
  noticePageHeaders,
  signOutFooter,
} from './pages.ts';
import type { SessionStore } from './session.ts';
import type { ExtensionInstall } from './setup.ts';

export const accessKeySignInPath = '/signin/access-key';
export const loopbackPairPath = '/signin/pair';
export { loopbackVerifyServerPath };
export const pairingCodeTtlSeconds = 60;

export const loopbackVerifyServerRequestSchema = z.object({
  nonce: z.string().regex(loopbackVerifyNoncePattern),
});

const pairingPrefix = 'ventrilo-pair:';
const pairingRecordSchema = z.strictObject({
  keyFingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
  expiresAt: z.int().positive(),
});

// Synchronous in-isolate claim table prevents two concurrent POSTs from both
// redeeming the same single-use pairing code before KV delete settles.
const claimedPairingKeys = new Map<string, number>();
// Separate in-flight set ensures invalid pairing probes (`raw === null`) never
// enter `claimedPairingKeys` or evict legitimately claimed keys.
const inFlightPairingKeys = new Set<string>();

function pruneClaimedPairingKeys(now: number): void {
  for (const [key, expiresAt] of claimedPairingKeys) {
    if (expiresAt <= now) claimedPairingKeys.delete(key);
  }
  while (claimedPairingKeys.size > 1024) {
    const oldest = claimedPairingKeys.keys().next().value;
    if (oldest === undefined) break;
    claimedPairingKeys.delete(oldest);
  }
}

async function pairingStorageKey(code: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(code),
  );
  return `${pairingPrefix}${Buffer.from(digest).toString('hex')}`;
}

export async function mintLoopbackPairingCode(
  store: SessionStore,
  keyFingerprint: string,
  now = Date.now(),
): Promise<{ readonly code: string; readonly expiresAt: number }> {
  const code = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
    'base64url',
  );
  const expiresAt = now + pairingCodeTtlSeconds * 1000;
  const key = await pairingStorageKey(code);
  await store.put(key, JSON.stringify({ keyFingerprint, expiresAt }), {
    expirationTtl: pairingCodeTtlSeconds,
  });
  return { code, expiresAt };
}

export async function consumeLoopbackPairingCode(
  store: SessionStore,
  code: string,
  expectedFingerprint: string,
  now = Date.now(),
): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{32,128}$/u.test(code)) return false;
  const key = await pairingStorageKey(code);
  pruneClaimedPairingKeys(now);
  if (claimedPairingKeys.has(key) || inFlightPairingKeys.has(key)) return false;
  inFlightPairingKeys.add(key);
  try {
    const raw = await store.get(key);
    if (raw === null) return false;
    pruneClaimedPairingKeys(now);
    claimedPairingKeys.set(key, now + pairingCodeTtlSeconds * 1000);
    await store.delete(key);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return false;
    }
    const parsed = pairingRecordSchema.safeParse(parsedJson);
    if (!parsed.success) return false;
    return (
      parsed.data.expiresAt > now &&
      parsed.data.keyFingerprint === expectedFingerprint
    );
  } finally {
    inFlightPairingKeys.delete(key);
  }
}

export const accessKeySignInPageHeaders: HeadersInit = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

export function authMisconfiguredResponse(reason: string): Response {
  const body = authPage(
    'Server authentication not configured',
    `<section class="card"><span class="brand" role="img" aria-label="Ventrilo"></span><h1>Server setup incomplete</h1>
<p>${escapeHtml(reason)}</p>
<p>Run <code>pnpm self-host --origin https://your-host.example</code> to generate a canonical 256-bit access key, then store it with <code>wrangler secret put SELF_HOST_ACCESS_KEY</code>.</p></section>`,
    '',
    'auth',
  );
  return new Response(body, { status: 503, headers: noticePageHeaders });
}

export function accessKeySignInPage(options: {
  readonly returnTo: string;
  readonly loopback: boolean;
  readonly sessionStamp?: string | undefined;
  readonly browser?: {
    readonly install: ExtensionInstall;
    readonly meta: string;
  };
}): string {
  const { returnTo, loopback, sessionStamp, browser } = options;
  const hasRecentSession = sessionStamp !== undefined;
  const title = browser
    ? 'Connect this browser'
    : loopback
      ? 'Pair Chrome on this computer'
      : 'Sign in to Ventrilo';
  let intro = loopback
    ? 'Run <code>npx -y @ventrilo-ai/browser-control pair --no-open</code> and open the link in this Chrome profile, or enter your local access key.'
    : 'Enter your self-hosted access key to sign in.';
  if (browser) {
    if (hasRecentSession)
      intro =
        'You’re signed in. AI apps you approve can see and use pages in this Chrome profile.';
    else if (loopback)
      intro =
        'AI apps you approve can see and use pages in this Chrome profile. Run <code>npx -y @ventrilo-ai/browser-control pair --no-open</code> and open the link here, or enter your local access key.';
    else
      intro =
        'AI apps you approve can see and use pages in this Chrome profile. Enter your access key to continue.';
  }
  const label = browser || loopback ? title : 'Sign in';
  const keyField = hasRecentSession
    ? ''
    : `<div class="field"><label for="access-key">Access key</label><input id="access-key" name="accessKey" type="password" autocomplete="current-password" placeholder="vnt_sk_…" required></div>`;
  const installNotice = browser
    ? `<div id="connect-install" hidden>${'store' in browser.install ? `<a href="${escapeHtml(browser.install.store)}" target="_blank" rel="noopener">Add to Chrome</a>` : `Load <code>${escapeHtml(browser.install.unpacked)}</code> in <code>chrome://extensions</code>.`} <a href="">Check again</a> after installing or updating the extension.</div>`
    : '';
  return authPage(
    title,
    `<section class="card"><span class="brand" role="img" aria-label="Ventrilo"></span><h1>${title}</h1>
<p class="lead">${intro}</p>
<form id="sign-in-page" ${browser ? 'data-browser-connect' : ''} ${loopback ? 'data-loopback' : ''} data-session-stamp="${escapeHtml(sessionStamp ?? '')}" data-return-to="${escapeHtml(returnTo)}">
${keyField}
<div class="actions"><button id="sign-in" type="submit" disabled>${label}</button></div>
</form>
${installNotice}<p id="status" role="status"></p></section>${hasRecentSession ? signOutFooter : ''}`,
    (browser?.meta ?? '') +
      '<link rel="preload" as="image" href="/assets/wordmark.svg"><script type="module" src="/signin/page.js"></script>',
    'auth',
  );
}

export const accessKeySignInScript = `const form = document.getElementById('sign-in-page');
const { returnTo, sessionStamp } = form.dataset;
const buttons = form.querySelectorAll('button[type=submit]');
const status = document.getElementById('status');
const keyInput = document.getElementById('access-key');
const connectingBrowser = form.hasAttribute('data-browser-connect');
const loopback = form.hasAttribute('data-loopback');
const extensionId = document.querySelector('meta[name="ventrilo-extension-id"]')?.content;
function extensionRequest(message, timeoutMs) {
  return new Promise((resolve) => {
    const runtime = globalThis.chrome?.runtime;
    if (!/^[a-p]{32}$/.test(extensionId ?? '') || typeof runtime?.sendMessage !== 'function') {
      resolve(undefined);
      return;
    }
    const timeout = setTimeout(() => resolve(undefined), timeoutMs);
    try {
      runtime.sendMessage(extensionId, message, (result) => {
        clearTimeout(timeout);
        resolve(runtime.lastError === undefined ? result : undefined);
      });
    } catch {
      clearTimeout(timeout);
      resolve(undefined);
    }
  });
}
const installed = !connectingBrowser || (await extensionRequest({type:'extension-installed'},2_000))?.installed === true;
if (!installed) document.getElementById('connect-install').hidden = false;
let busy = false;
function update() {
  const disabled = busy || !installed;
  for (const button of buttons) button.disabled = disabled;
}
async function finishSignIn(payload) {
  busy = true;
  update();
  status.textContent = loopback ? 'Pairing Chrome…' : 'Signing in…';
  try {
    let stamp = sessionStamp;
    if (!stamp) {
      const response = await fetch('${accessKeySignInPath}', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error(await response.text());
      const data = await response.json();
      stamp = data.sessionStamp;
    }
    if (connectingBrowser) {
      status.textContent = 'Connecting this browser…';
      const result = await extensionRequest({ type: 'connect-browser-session', sessionStamp: stamp }, 45_000);
      if (sessionStamp && (!result || result.status === 'consent-required' || result.status === 'conflict')) {
        const url = new URL(location.href);
        url.searchParams.set('reauth', '1');
        location.replace(url);
        return;
      }
      if (result?.status !== 'authorized') throw new Error('Could not connect this browser. Reload the extension and sign in again.');
    }
    const next = new URL(returnTo);
    if (connectingBrowser && next.pathname === '/authorize') next.hash = 'review';
    location.replace(next);
  } catch (error) {
    status.textContent = (loopback ? 'Pairing did not finish: ' : 'Sign-in did not finish: ') + (error instanceof Error ? error.message : String(error));
    busy = false;
    update();
  }
}
update();
form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (busy || !installed) return;
  const accessKey = keyInput ? keyInput.value.trim() : '';
  if (!sessionStamp && !accessKey) {
    status.textContent = 'Enter your access key to continue.';
    return;
  }
  void finishSignIn({ accessKey });
});
if (loopback && !sessionStamp) {
  const currentUrl = new URL(location.href);
  const hashParams = new URLSearchParams(currentUrl.hash.slice(1));
  const pairingCode = hashParams.get('code') ?? currentUrl.searchParams.get('code');
  if (pairingCode) {
    if (hashParams.has('code')) {
      hashParams.delete('code');
      const remaining = hashParams.toString();
      currentUrl.hash = remaining ? '#' + remaining : '';
    }
    if (currentUrl.searchParams.has('code')) currentUrl.searchParams.delete('code');
    history.replaceState(null, '', currentUrl.href);
    if (installed) void finishSignIn({ pairingCode });
  }
}
`;
