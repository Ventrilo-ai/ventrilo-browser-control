import { termsVersion } from './session.ts';
import type { ConsentDescription } from '@cloudflare/workers-oauth-provider';

import tokens from '../../dist/setup/tokens.css.txt';
import localCliCss from '../../dist/setup/local-cli.css.txt';
import {
  appSetupGuidesPath,
  appStartUrls,
  browserUninstallPath,
  parseExtensionOriginId,
  starterPrompts,
} from '../monitor/index.ts';
import { localCliPath } from './local-cli-contracts.ts';
import {
  extensionInstallSchema,
  type ExtensionInstall,
  type SetupLinks,
} from './setup.ts';

/**
 * The pages a person sees: the Ventrilo sign-in (Firebase Authentication, the
 * same account as chat.ventrilo.ai), the consent page that connects an AI app,
 * notices and setup. Client metadata on the consent page is attacker-chosen and escaped.
 */

export interface FirebaseWebConfig {
  readonly apiKey: string;
  readonly authDomain: string;
  readonly projectId: string;
  readonly chatgptProvider?: string | undefined;
}

// Pinned Firebase JS SDK release.
const firebaseSdk = 'https://www.gstatic.com/firebasejs/12.19.0';

export const escapeHtml = (value: string): string =>
  value.replace(
    /[&<>"']/gu,
    (character) => `&#${String(character.charCodeAt(0))};`,
  );

const escape = escapeHtml;

const interFonts = `/* Inter license: /assets/Inter-LICENSE.txt */
@font-face{font-family:Inter;font-weight:400;font-display:swap;src:url(/assets/Inter-Regular.woff2) format("woff2")}
@font-face{font-family:Inter;font-weight:500;font-display:swap;src:url(/assets/Inter-Medium.woff2) format("woff2")}
@font-face{font-family:Inter;font-weight:600;font-display:swap;src:url(/assets/Inter-SemiBold.woff2) format("woff2")}`;

export function monitorProfileHead(email: string | null): string {
  return `<style>${interFonts}</style>${email === null ? '' : `<meta name="ventrilo-account-email" content="${escape(email)}">`}`;
}

// The ventrilo.ai look: hero gradient fading to white, frosted cards, pill
// buttons, Inter. Fonts and the backdrop are served from `/assets/`.
const style = `:root{color-scheme:only light}
${interFonts}
*{box-sizing:border-box}
body{
  margin:0;
  min-height:100vh;
  font:var(--text-base)/1.5 Inter,var(--font-ui);
  color:var(--color-text);
  background:
    linear-gradient(var(--color-hero-scrim),var(--color-hero-scrim)) top center/100% 900px no-repeat,
    url(/assets/hero-bg.jpg) top center/100% 900px no-repeat,
    linear-gradient(120deg,#6f7cf2,#9fb6ff 45%,#e7a8f5) top center/100% 900px no-repeat,
    var(--color-bg);
  position:relative;
  isolation:isolate;
}
body::after{content:"";position:absolute;inset:0;z-index:-1;background:linear-gradient(180deg,transparent 300px,var(--color-bg) 900px)}
main{max-width:720px;margin:0 auto;padding:var(--space-64) var(--space-24) 96px;display:flex;flex-direction:column;gap:var(--space-16)}
main.auth{max-width:584px;padding:var(--space-64) var(--space-24) 96px}.auth .card{padding:var(--space-40)}.auth .brand{display:block;width:108px;height:20px;margin-bottom:var(--space-32);background:currentColor;forced-color-adjust:none;mask:url(/assets/wordmark.svg) no-repeat center/contain}.auth .card h1{font-size:40px;line-height:1.1;letter-spacing:-1.6px}.auth .lead{font-size:var(--text-lg);margin:0}.auth .actions{margin:var(--space-32) 0 0}.auth #status{margin-top:var(--space-16)}
main.narrow{max-width:488px;min-height:100vh;justify-content:center;padding-block:var(--space-48)}
h1{font-size:56px;line-height:1;letter-spacing:-2.8px;font-weight:400;margin:0}
.card h1{font-size:28px;line-height:1.2;letter-spacing:-.8px;margin:0 0 var(--space-12)}
.card{
  background:var(--color-glass);
  border:1px solid var(--color-glass-border);
  border-radius:var(--radius-xl);
  box-shadow:0 24px 32px light-dark(#2921611a,#0006);
  backdrop-filter:blur(20px);
  -webkit-backdrop-filter:blur(20px);
  padding:var(--space-32);
}
h2{font-size:20px;line-height:30px;font-weight:600;letter-spacing:-.4px;margin:0}
p{margin:0 0 var(--space-16);color:var(--color-muted)}
p:last-child{margin-bottom:0}
strong{color:var(--color-text);font-weight:500}
a{color:var(--color-text)}
.actions{display:flex;flex-wrap:wrap;gap:var(--space-12);margin:0 0 var(--space-16)}
button,a.button{
  font:500 var(--text-lg)/1.5 Inter,var(--font-ui);
  display:inline-flex;
  align-items:center;
  justify-content:center;
  padding:var(--space-12) var(--space-24);
  border-radius:var(--radius-full);
  border:1px solid var(--color-action);
  background:var(--color-action);
  color:var(--color-on-action);
  text-decoration:none;
  cursor:pointer;
}
button.secondary,a.button.secondary,button[value=deny]{background:var(--color-surface);color:var(--color-text);border-color:var(--color-control-border)}
button.google{font:500 var(--text-sm)/var(--leading-sm) Roboto,Inter,var(--font-ui);min-height:40px;padding:0 var(--space-16);gap:var(--space-10);background:#fff;color:#1f1f1f;border-color:#747775}
button.google:hover:not(:disabled){background:#f2f2f2}
button.google:focus-visible{outline:2px solid var(--color-accent);outline-offset:3px}
button.google img{width:18px;height:18px;flex:none;object-fit:contain}
button:disabled{opacity:.6;cursor:default}
#sign-in-page{margin-top:var(--space-24)}
#sign-in-page .actions{margin:0}
#sign-in-page .field{display:grid;gap:var(--space-6);margin:0 0 var(--space-16)}
#sign-in-page label{font-size:var(--text-sm);font-weight:500;color:var(--color-text)}
#sign-in-page input[type=password]{width:100%;font:14px/1.5 var(--font-code);padding:var(--space-10) var(--space-14);border:1px solid var(--color-control-border);border-radius:var(--radius-lg);background:var(--color-surface);color:var(--color-text)}
#sign-in-page input[type=password]:focus-visible{outline:2px solid var(--color-accent);outline-offset:2px}
#sign-in-page .hint{font-size:var(--text-sm);color:var(--color-muted);margin:var(--space-12) 0 0}
#sign-in-page .provider-actions{display:grid;gap:var(--space-10)}
.provider-actions button{font:500 var(--text-sm)/var(--leading-sm) Roboto,Inter,var(--font-ui);gap:var(--space-10);min-height:44px;padding:var(--space-10) var(--space-16);background:#fff;border-color:#747775;color:#1f1f1f}
.provider-actions button:enabled:hover{background:#f2f2f2;border-color:#1f1f1f}
.provider-actions button:focus-visible{outline:2px solid var(--color-accent);outline-offset:3px}
.provider-actions button img{width:18px;height:18px;flex:none;object-fit:contain}
/* The official Blossom includes clear space around the visible mark. */
.provider-actions img[src="/assets/sign-in-openai-blossom.svg"]{scale:2}
.terms-notice{margin:var(--space-12) 0 0;font-size:var(--text-sm);line-height:var(--leading-sm);color:var(--color-muted)}
.terms-notice a{color:var(--color-accent);text-decoration:underline;text-underline-offset:2px;white-space:nowrap}
a.button[aria-disabled]{pointer-events:none}
button[hidden]{display:none}
code{font:13px/1.5 var(--font-code);background:var(--color-sunken);padding:var(--space-2) var(--space-6);border-radius:var(--radius-sm);color:var(--color-text);overflow-wrap:anywhere}
.copy{display:flex;align-items:center;gap:var(--space-8);background:var(--color-surface);border:1px solid var(--color-border);border-radius:var(--radius-lg);padding:var(--space-6) var(--space-6) var(--space-6) var(--space-14);margin:0 0 var(--space-12)}
.copy code{flex:1;background:none;padding:0;min-width:0}
.copy button{font-size:var(--text-sm);padding:var(--space-6) var(--space-14)}
main:has(#setup-apps:not([hidden])){max-width:1040px;padding-top:var(--space-28)}
main:has(#setup-apps:not([hidden])) .card{padding:var(--space-28) var(--space-32)}
main:has(#setup-apps:not([hidden])) .brand{margin-bottom:var(--space-16)}
.apps-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:0 var(--space-16)}
.apps-head a{font-size:var(--text-sm);font-weight:500;white-space:nowrap}
#setup-apps h1{font-size:30px;letter-spacing:-1px;margin-bottom:var(--space-6)}
/* Focused on reveal so screen readers start at the step; it is not a control. */
#setup-apps h1:focus{outline:none}
#setup-apps>p{margin-bottom:var(--space-12)}
.apps{display:inline-flex;gap:var(--space-4);margin:0 0 var(--space-16);padding:var(--space-4);border:1px solid var(--color-border-strong);border-radius:var(--radius-full);background:var(--color-surface)}
.apps label{position:relative;display:inline-flex;align-items:center;gap:var(--space-8);padding:var(--space-6) var(--space-14);border:1px solid transparent;border-radius:var(--radius-full);color:var(--color-subtle);font-weight:500;cursor:pointer}
.apps input{position:absolute;inset:0;margin:0;opacity:0;cursor:inherit}
.apps label:has(:checked){border-color:var(--color-control-border);background:var(--color-sunken);color:var(--color-text)}
.apps label:has(:focus-visible){outline:2px solid var(--color-accent);outline-offset:2px}
#setup-apps:has(input[value=claude]:checked) .walk[data-app=chatgpt],#setup-apps:has(input[value=chatgpt]:checked) .walk[data-app=claude],.walk [hidden]{display:none}
.walk{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);gap:var(--space-36);align-items:start}
.walk-steps{display:grid;gap:var(--space-2);margin:0;padding:0;list-style:none;counter-reset:step}
.walk-steps li{display:grid;grid-template-columns:auto minmax(0,1fr);column-gap:var(--space-12);padding:var(--space-8) var(--space-12);border:1px solid transparent;border-radius:var(--radius-lg);counter-increment:step}
.walk-steps li::before{content:counter(step);display:grid;place-items:center;width:28px;height:28px;border-radius:50%;background:var(--color-sunken);color:var(--color-subtle);font-size:var(--text-sm);font-weight:600}
.walk-steps li[data-done]::before{content:"\\2713";background:var(--color-success-bg);color:var(--color-success)}
.walk-steps li[aria-current]{border-color:var(--color-border-strong);background:var(--color-surface)}
.walk-steps li[aria-current]::before{background:var(--color-accent-bg);color:var(--color-accent)}
.walk-title{justify-content:flex-start;padding:0;border:0;border-radius:var(--radius-sm);background:none;color:var(--color-subtle);font-size:var(--text-base);line-height:28px;text-align:start}
li[data-done] .walk-title{color:var(--color-muted)}
li[aria-current] .walk-title{color:var(--color-text);font-weight:600}
.walk-body{grid-column:2}
.walk-body p{margin:var(--space-4) 0 0;font-size:var(--text-sm)}
.walk-body .actions,.walk-body .copy{margin:var(--space-12) 0 0}
.walk-body .copy code{font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.walk-shot{--stage:clamp(240px,100dvh - 340px,460px);display:grid;place-items:center;height:var(--stage);padding:var(--space-12);border:1px solid var(--color-border-strong);border-radius:var(--radius-lg);background:var(--color-sunken)}
.walk-shot img{display:block;max-width:100%;max-height:calc(var(--stage) - 2*var(--space-12));width:auto;height:auto;border-radius:var(--radius-md)}
.walk-nav{display:flex;align-items:center;gap:var(--space-12);margin-top:var(--space-12)}
.walk-progress{display:flex;flex:1;gap:var(--space-6)}
.walk-progress span{flex:1;max-width:48px;height:4px;border-radius:2px;background:var(--color-border-strong)}
.walk-progress span[data-on]{background:var(--color-accent)}
.walk-count{color:var(--color-subtle);font-size:var(--text-sm)}
.walk-nav button,.walk-nav a.button{padding:var(--space-6) var(--space-20);font-size:var(--text-base)}
@media (max-width:820px){.walk{grid-template-columns:minmax(0,1fr);gap:var(--space-20)}.walk-shot{height:auto}.walk-shot img{max-height:none}}
.connected h1:focus{outline:none}
.connected h2{margin:var(--space-24) 0 var(--space-12);font-size:var(--text-sm);line-height:var(--leading-sm);letter-spacing:0}
.connected .copy{padding-block:var(--space-10)}
.connected .actions{margin:var(--space-24) 0 0}
.connected-art{display:flex;align-items:center;justify-content:center;gap:var(--space-8);margin-bottom:var(--space-24)}
.connected-art span{width:48px;height:48px;border:1px solid var(--color-border);border-radius:var(--radius-lg);background:#fff center/26px no-repeat}
.connected-art [data-mark=Claude]{background-image:url(/assets/mark-claude.svg)}
.connected-art [data-mark=ChatGPT]{background-image:url(/assets/sign-in-openai-blossom.svg);background-size:52px}
/* The wordmark's first 22px are the logo. */
.connected-art [data-mark=Ventrilo]{display:grid;place-items:center;background:var(--color-action)}
.connected-art [data-mark=Ventrilo]::before{content:"";width:22px;height:26px;background:var(--color-on-action);mask:url(/assets/wordmark.svg) left/auto 26px no-repeat}
.connected-art i{display:grid;place-items:center;width:20px;height:20px;border-radius:50%;background:var(--color-accent);color:#fff;font:600 12px/1 var(--font-ui)}
.connected-art i::before{content:"\\2713"}
.warn{color:var(--color-warning)}
button.link{background:none;border:0;color:var(--color-text);padding:0;font-size:var(--text-sm);text-decoration:underline}
footer{text-align:center}
#status:empty{display:none}
@view-transition{navigation:auto}
.narrow .card,.auth .card{view-transition-name:panel}
::view-transition-group(panel){animation-duration:.35s;animation-timing-function:cubic-bezier(.2,.8,.2,1)}
@media (prefers-reduced-motion:reduce){@view-transition{navigation:none}::view-transition-group(*),::view-transition-old(*),::view-transition-new(*){animation:none}}
@media (max-width:600px){main.auth{padding:var(--space-32) var(--space-12) var(--space-48)}.auth .card{padding:var(--space-24)}.auth .card h1{font-size:32px;letter-spacing:-1.2px}.auth .brand{margin-bottom:var(--space-24)}}
@media (max-height:540px){main.auth{padding:var(--space-16) var(--space-16) var(--space-24)}.auth .card{padding:var(--space-20) var(--space-24)}.auth .brand{margin-bottom:var(--space-12)}.auth .card h1{font-size:28px;letter-spacing:-.8px;margin-bottom:var(--space-8)}.auth .lead{font-size:var(--text-base)}#sign-in-page{margin-top:var(--space-14)}#sign-in-page .provider-actions{gap:var(--space-8)}.provider-actions button{min-height:40px;padding:0 var(--space-16)}.terms-notice{margin-top:var(--space-8)}}
@media (max-width:810px){h1{font-size:40px;letter-spacing:-2px}main{padding:var(--space-40) var(--space-12) var(--space-64)}.card{padding:var(--space-24)}}`;

const pageStyles = `${tokens}\n${style}`.replace(
  /<\/style/giu,
  (match) => `<\\/${match.slice(2)}`,
);

// Fetched before first paint so the page doesn't flash white or reflow its text.
const preload = [
  '<link rel="preload" href="/assets/hero-bg.jpg" as="image">',
  ...['Regular', 'Medium', 'SemiBold'].map(
    (weight) =>
      `<link rel="preload" href="/assets/Inter-${weight}.woff2" as="font" type="font/woff2" crossorigin>`,
  ),
].join('');

export function authPage(
  title: string,
  body: string,
  head = '',
  layout = 'narrow',
): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title>${preload}<style>${pageStyles}</style>${head}</head><body><main class="${layout}">${body}</main></body></html>`;
}

const page = authPage;

export function extensionIdentityMeta(extensionOrigin: string): string {
  const id = parseExtensionOriginId(extensionOrigin);
  return id === null
    ? ''
    : `<meta name="ventrilo-extension-id" content="${id}">`;
}

export function extensionStoreMeta(install: unknown): string {
  const parsed = extensionInstallSchema.safeParse(install);
  if (!parsed.success || !('store' in parsed.data)) return '';
  const target = URL.parse(parsed.data.store);
  if (
    target?.protocol !== 'https:' ||
    target.username !== '' ||
    target.password !== ''
  )
    return '';
  return `<meta name="ventrilo-extension-store" content="${escape(target.href)}">`;
}

const browserSetupScriptTag =
  '<script type="module" src="/setup/browser.js"></script>';

function signOutForm(returnTo?: typeof appSetupGuidesPath): string {
  const action =
    returnTo === undefined
      ? '/signout'
      : `/signout?${new URLSearchParams({ return: returnTo })}`;
  return `<form method="post" action="${escape(action)}" aria-label="Sign out"><button type="submit" class="link">Sign out</button><p>Connected AI apps keep their access when you sign out.</p></form>`;
}

export const signOutFooter = `<footer>${signOutForm()}</footer>`;

// Step 1 on setup: the extension in this Chrome profile.
function extensionStep(install: ExtensionInstall): string {
  const how =
    'store' in install
      ? `<div class="actions"><a class="button" href="${escape(install.store)}" target="_blank" rel="noopener">Add to Chrome</a></div>`
      : `<p>Developer build: in <code>chrome://extensions</code>, turn on Developer mode, then Load unpacked <code>${escape(install.unpacked)}</code>.</p>`;
  return `<section id="step-browser"><p id="checking-extension" role="status">Checking this browser…</p>
<div id="install" hidden><h1>Set up this browser</h1>${how}</div>
<p id="extension-error" hidden>Could not check this browser. <a href="">Reload to try again</a></p>
<noscript>Enable JavaScript to check for the extension.</noscript></section>`;
}

export function signInPage(
  config: FirebaseWebConfig,
  returnTo: string,
  session: { email: string | null; stamp: string } | null = null,
  browser?: { install: ExtensionInstall; meta: string },
): string {
  let intro = 'Sign in or create a Ventrilo account.';
  if (session)
    intro = session.email
      ? `Signed in as ${escape(session.email)}.`
      : 'You’re signed in.';
  let title = session ? 'Review the Terms of Use' : 'Sign in to Ventrilo';
  const chatgptProvider = session ? undefined : config.chatgptProvider;
  let label = 'Continue with Google';
  if (session) label = browser ? 'Connect this browser' : 'Agree and continue';
  if (browser) {
    title = 'Connect this browser';
    intro = session
      ? `${intro} AI apps you approve can see and use pages in this Chrome profile.`
      : 'AI apps you approve can see and use pages in this Chrome profile.';
  }
  const googleSignIn = session === null;
  const needsTerms = !(browser && session);
  const termsActions = chatgptProvider
    ? `<strong>${label}</strong> or <strong>Continue with ChatGPT</strong>`
    : `<strong>${label}</strong>`;
  const termsNotice = needsTerms
    ? `<p class="terms-notice" id="terms-notice">By clicking ${termsActions}, you agree to our <a href="https://ventrilo.ai/terms-of-use" target="_blank" rel="noopener noreferrer">Terms of Use</a> and acknowledge our <a href="https://ventrilo.ai/privacy-policy" target="_blank" rel="noopener noreferrer">Privacy Policy</a>.</p>`
    : '';
  const termsRef = needsTerms ? ' aria-describedby="terms-notice"' : '';
  return page(
    title,
    `<section class="card"><span class="brand" role="img" aria-label="Ventrilo"></span><h1>${title}</h1>
<p class="lead">${intro}</p>
<form id="sign-in-page" ${browser ? 'data-browser-connect' : ''} ${needsTerms ? `data-terms-version="${termsVersion}"` : ''} data-account-stamp="${escape(session?.stamp ?? '')}" data-api-key="${escape(config.apiKey)}" data-auth-domain="${escape(config.authDomain)}" data-project-id="${escape(config.projectId)}" data-return-to="${escape(returnTo)}">
<div class="actions${chatgptProvider ? ' provider-actions' : ''}"><button id="sign-in"${googleSignIn ? ' class="google"' : ''} type="submit" disabled${termsRef}>${googleSignIn ? '<img src="/assets/mark-google.svg" alt="" width="18" height="18">' : ''}${label}</button>${chatgptProvider ? `<button type="submit" value="${escape(chatgptProvider)}" data-oai-siwc-button disabled${termsRef}><img src="/assets/sign-in-openai-blossom.svg" alt="" width="18" height="18">Continue with ChatGPT</button>` : ''}</div>
${termsNotice}</form>
${browser ? `<div id="connect-install" hidden>${'store' in browser.install ? `<a href="${escape(browser.install.store)}" target="_blank" rel="noopener">Add to Chrome</a>` : `Load <code>${escape(browser.install.unpacked)}</code> in <code>chrome://extensions</code>.`} <a href="">Check again</a> after installing or updating the extension.</div>` : ''}<p id="status" role="status"></p></section>${session ? signOutFooter : ''}`,
    (browser?.meta ?? '') +
      '<link rel="preload" as="image" href="/assets/wordmark.svg"><script type="module" src="/signin/page.js"></script>',
    'auth',
  );
}

export function signInPageHeaders(config: FirebaseWebConfig): HeadersInit {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; script-src 'self' https://www.gstatic.com https://apis.google.com; connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com; frame-src https://${config.authDomain}; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  };
}

// Signs in with a Firebase popup on the configured Firebase auth domain, then
// posts a freshly minted ID token so the Worker can set its session. The
// Firebase login lives only in memory: the Worker's cookie is the session, so
// no long-lived Ventrilo refresh token is left in this site's storage.
export const signInScript = `const form = document.getElementById('sign-in-page');
const { apiKey, authDomain, projectId, returnTo, accountStamp, termsVersion } = form.dataset;
const buttons = form.querySelectorAll('button[type=submit]');
const status = document.getElementById('status');
const connectingBrowser = form.hasAttribute('data-browser-connect');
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
if(!installed) document.getElementById('connect-install').hidden = false;
let firebase;
try {
  if (accountStamp) {
    firebase = null;
  } else {
    const [app, sdk] = await Promise.all([
      import('${firebaseSdk}/firebase-app.js'), import('${firebaseSdk}/firebase-auth.js'),
    ]);
    const auth = sdk.initializeAuth(app.initializeApp({ apiKey, authDomain, projectId }), {
      persistence: sdk.inMemoryPersistence, popupRedirectResolver: sdk.browserPopupRedirectResolver,
    });
    firebase = { sdk, auth };
  }
} catch {
  status.textContent = 'Sign-in could not load. Reload the page to try again.';
}
let busy = false;
function update() {
  const disabled = busy || !installed || firebase === undefined;
  for (const button of buttons) button.disabled = disabled;
}
update();
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy || !installed || firebase === undefined) return;
  busy = true;
  update();
  status.textContent = accountStamp && !connectingBrowser ? 'Saving…' : '';
  try {
    let identity = { accountStamp };
    if (firebase) {
      const { sdk, auth } = firebase;
      const providerId = event.submitter?.value;
      const provider = providerId ? new sdk.OAuthProvider(providerId) : new sdk.GoogleAuthProvider();
      if (providerId) {
        provider.addScope('email');
        provider.addScope('profile');
      } else if (connectingBrowser) provider.setCustomParameters({prompt:'select_account'});
      const { user } = await sdk.signInWithPopup(auth, provider);
      identity = { idToken: await user.getIdToken(true) };
    }
    if (termsVersion) {
      const response = await fetch(connectingBrowser ? '/signin/terms' : '/signin/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...identity, terms: termsVersion }),
      });
      if (!response.ok) throw new Error(await response.text());
    }
    if (connectingBrowser) {
      const result = await extensionRequest(accountStamp ? {type:'connect-browser-session', sessionStamp:accountStamp} : {type:'connect-browser', idToken:identity.idToken},45_000);
      if (accountStamp && (!result || result.status==='consent-required' || result.status==='conflict')) {
        const url = new URL(location.href);
        url.searchParams.set('reauth','1');
        location.replace(url);
        return;
      }
      if(result?.status !== 'authorized') throw new Error('Could not connect this browser. Update the extension and sign in again.');
    }
    const next = new URL(returnTo);
    if (connectingBrowser && next.pathname === '/authorize') next.hash = 'review';
    location.replace(next);
  } catch (error) {
    status.textContent = 'Sign-in did not finish: ' + (error instanceof Error ? error.message : String(error));
    busy = false;
    update();
  }
});
`;

export function consentPage(
  details: ConsentDescription,
  handle: string,
  email: string | null,
  install: ExtensionInstall,
  extensionMeta: string,
): string {
  const name = escape(details.clientName);
  const store = 'store' in install;
  const installation = store
    ? `Add the Ventrilo extension to use this browser with ${name}.`
    : `In <code>chrome://extensions</code>, choose <strong>Load unpacked</strong> and select <code>${escape(install.unpacked)}</code>.`;
  const access = `Access goes to <strong>${escape(details.redirectHost)}</strong>.`;
  let publisher = '';
  if (details.clientDomain === undefined)
    publisher = 'This app registered itself, so its name is not verified. ';
  else if (details.clientDomain !== details.redirectHost)
    publisher = `Published by <strong>${escape(details.clientDomain)}</strong>. `;
  return page(
    `Connect ${details.clientName} to Ventrilo`,
    `<section class="card" id="step-app"><span class="brand" role="img" aria-label="Ventrilo"></span>
<p id="checking-extension" role="status">Checking this browser…</p>
<noscript>Enable JavaScript to check for the Ventrilo extension.</noscript>
<div id="install" hidden><h1>Set up this browser</h1><p>${installation}</p></div>
<div id="app-approval" hidden><h1>Connect ${name}?</h1>
<p>Signed in${email === null ? '' : ` as <strong>${escape(email)}</strong>`}.</p>
<p>${name} and its AI agents can see and use pages in your browser and manage your Ventrilo Monitor settings.</p>
<p>${publisher}${access}</p>
${details.redirectIsLoopback ? '<p class="warn">This sends access to an app on your computer. Continue only if you just started connecting from it.</p>' : ''}</div>
<p id="extension-error" hidden>Could not check this browser. <a href="">Reload this page</a> to try again.</p>
<form id="oauth-consent" method="post" class="actions">
<input type="hidden" name="handle" value="${escape(handle)}">
<input type="hidden" name="finish" value="monitor">
${store ? `<span id="install-action" hidden><a class="button" href="${escape(install.store)}" target="_blank" rel="noopener">Add to Chrome</a></span>` : ''}
<button name="decision" value="approve" id="connect" hidden disabled>Connect</button>
<button name="decision" value="deny">Cancel</button></form></section>
${signOutFooter}`,
    extensionMeta + browserSetupScriptTag,
    'auth',
  );
}

const maxRegistrationUriLength = 2048;
const allowedNativeRedirectSchemes: ReadonlySet<string> = new Set([
  'cursor:',
  'vscode:',
  'vscode-insiders:',
  'claude:',
  'chatgpt:',
  'codex:',
  'antigravity:',
  'windsurf:',
  'zed:',
  'raycast:',
  'vscodium:',
  'kiro:',
  'trae:',
  'positron:',
  'goose:',
]);
// RFC 8252 §7.1 reverse-DNS private-use scheme (e.g. `com.example.app:`).
const reverseDnsRedirectSchemePattern =
  /^[a-z]{2,63}(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+:$/u;

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]' ||
    /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u.test(
      normalized,
    )
  );
}

/** Allow only https, IPv4/localhost loopback http, allowlisted native app schemes, or RFC 8252 reverse-DNS schemes. */
export function isAllowedOAuthRedirectUri(rawUri: string): boolean {
  const trimmed = rawUri.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > maxRegistrationUriLength ||
    trimmed.includes('#') ||
    /[\p{Cc}\u007f-\u009f]/u.test(trimmed)
  )
    return false;
  const parsed = URL.parse(trimmed);
  if (parsed?.username !== '' || parsed.password !== '') return false;
  // Bracketed IPv6 literals cannot be represented in CSP Level 3 `form-action`
  // `host-source` expressions, so browsers would block the Approve/Cancel 302.
  if (parsed.hostname.startsWith('[')) return false;
  if (parsed.protocol === 'https:') return parsed.hostname !== '';
  if (parsed.protocol === 'http:') return isLoopbackHostname(parsed.hostname);
  return (
    allowedNativeRedirectSchemes.has(parsed.protocol) ||
    (parsed.protocol.length <= 254 &&
      reverseDnsRedirectSchemePattern.test(parsed.protocol))
  );
}

function consentFormActionTarget(redirectUri: string): string | null {
  if (!isAllowedOAuthRedirectUri(redirectUri)) return null;
  const parsed = URL.parse(redirectUri.trim());
  if (parsed === null) return null;
  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
    return !parsed.hostname.startsWith('[') && !/[\s;,'"]/u.test(parsed.origin)
      ? parsed.origin
      : null;
  }
  // Native/custom and RFC 8252 reverse-DNS schemes have opaque `'null'`
  // origins; CSP Level 3 scheme-source syntax is `<scheme>:`.
  return /^[a-z][a-z0-9+.-]*:$/u.test(parsed.protocol) ? parsed.protocol : null;
}

/**
 * Emit `form-action` scoped strictly to `'self'` plus the validated OAuth
 * redirect origin (or custom scheme) so Chrome and Safari allow cross-origin
 * 302 redirects on Approve/Cancel while blocking injected form exfiltration.
 */
export function consentPageHeaders(redirectUri: string): HeadersInit {
  const target = consentFormActionTarget(redirectUri);
  const formAction =
    target === null ? "form-action 'self'" : `form-action 'self' ${target}`;
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; ${formAction}; frame-ancestors 'none'`,
    // Preserve Origin on the consent page's native form submissions.
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
  };
}

/** A dead end with a way on: what happened, then the setup page. */
export function noticePage(title: string, text: string): string {
  return page(
    title,
    `<section class="card"><h1>${escape(title)}</h1><p>${escape(text)}</p><div class="actions"><a class="button" href="/setup">Open Ventrilo setup</a></div></section>`,
  );
}

export const noticePageHeaders: HeadersInit = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

export function browserUninstallPage(install: ExtensionInstall): string {
  const reinstallHref = 'store' in install ? install.store : '/setup';
  return page(
    'Ventrilo Browser Control was removed from Chrome',
    `<section class="card"><h1>Ventrilo Browser Control was removed from Chrome</h1>
<p id="uninstall-status" role="status">Updating your browser list…</p>
<noscript><p>Open Monitor settings to check or remove the old browser.</p></noscript>
<div class="actions"><a class="button" href="${escape(reinstallHref)}">Reinstall extension</a><a class="button secondary" href="/monitor/?settings=browsers">Open Monitor settings</a></div></section>`,
    `<script type="module" src="${browserUninstallPath}/page.js"></script>`,
  );
}

export const browserUninstallPageHeaders: HeadersInit = {
  ...noticePageHeaders,
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'same-origin',
};

/**
 * No-login Local CLI opt-in page. Communicates solely with the installed
 * Ventrilo extension via `externally_connectable` without requiring a Ventrilo
 * account or cloud session.
 */
export function localCliPage(
  install: ExtensionInstall,
  extensionMeta: string,
): string {
  const installAction =
    'store' in install
      ? `<div class="actions"><a class="button" href="${escape(install.store)}" target="_blank" rel="noopener">Add to Chrome</a><button id="local-cli-check-again" type="button" class="secondary">Check again</button></div>`
      : `<p>Load the unpacked extension from <code>${escape(install.unpacked)}</code> in <code>chrome://extensions</code>, then select Check again.</p><div class="actions"><button id="local-cli-check-again" type="button" class="secondary">Check again</button></div>`;
  return page(
    'Local CLI access | Ventrilo',
    `<section class="card"><span class="brand" role="img" aria-label="Ventrilo"></span><h1>Local CLI access</h1>
<p class="lead">Let local terminal commands control this Chrome profile through Chrome Native Messaging with no account sign-in or open network ports.</p>
<p id="local-cli-checking">Checking for the Ventrilo Chrome extension…</p>
<div id="local-cli-install" hidden>
<p>Install or enable the Ventrilo Browser Control extension in this Chrome profile to manage Local CLI access.</p>
${installAction}
</div>
<div id="local-cli-controls" hidden>
<div class="cli-status"><span id="local-cli-badge" class="cli-badge" data-tone="off">Disabled</span></div>
<p id="local-cli-summary"></p>
<div class="actions">
<button id="local-cli-enable" type="button" hidden>Enable Local CLI</button>
<button id="local-cli-resume" type="button" hidden>Resume Local CLI</button>
<button id="local-cli-disable" type="button" class="secondary" hidden>Disable Local CLI</button>
</div>
<div class="cli-cmd-wrap">
<h2>Terminal setup command</h2>
<p>Run this once on your machine to install the local Native Messaging host:</p>
<div class="copy"><code id="local-cli-init-cmd">npx @ventrilo-ai/browser-control init</code><span class="copy-wrap"><button type="button" class="secondary" command="--copy" commandfor="local-cli-init-cmd">Copy</button><span class="copy-tip" role="status"></span></span></div>
<p>Your blocked sites and in-tab live indicator with its Stop button remain active during local CLI sessions.</p>
</div>
</div>
<p id="local-cli-feedback" class="cli-feedback" role="status"></p>
<p id="local-cli-error" class="cli-error" role="alert"></p>
<noscript><p>Enable JavaScript in Chrome to toggle Local CLI access for the Ventrilo extension.</p></noscript></section>`,
    `${extensionMeta}<style>${localCliCss}</style><link rel="preload" as="image" href="/assets/wordmark.svg"><script type="module" src="${localCliPath}/page.js"></script>`,
    'auth',
  );
}

export const localCliPageHeaders: HeadersInit = {
  ...browserUninstallPageHeaders,
  'X-Frame-Options': 'DENY',
};

interface AppStep {
  readonly title: string;
  readonly body: string;
  /** Trusted markup shown under the text: the step's button or copy field. */
  readonly extra?: string;
  /** The step's screenshot, served from `/assets/setup-<name>.jpg`; it opens full size. */
  readonly image: {
    readonly name: string;
    readonly alt: string;
    readonly width: number;
    readonly height: number;
  };
}

/**
 * One app's setup as a walkthrough: every step listed, the current one open
 * beside its screenshot. The first step is current until `setupScript` moves on;
 * on the last step Next gives way to the link that leaves for the Monitor.
 */
function walkthrough(app: string, steps: readonly AppStep[]): string {
  const total = String(steps.length);
  const list = steps
    .map(
      ({ title, body, extra = '' }, index) =>
        `<li${index === 0 ? ' aria-current="step"' : ''}><button type="button" class="walk-title">${escape(title)}</button><div class="walk-body"${index === 0 ? '' : ' hidden'}><p>${escape(body)}</p>${extra}</div></li>`,
    )
    .join('');
  const shots = steps
    .map(
      ({ image }, index) =>
        `<a class="walk-shot" href="/assets/setup-${image.name}.jpg" target="_blank" rel="noopener"${index === 0 ? '' : ' hidden'}><img src="/assets/setup-${image.name}.jpg" alt="${escape(image.alt)}" width="${String(image.width)}" height="${String(image.height)}" decoding="async"></a>`,
    )
    .join('');
  const progress = steps
    .map((_, index) => `<span${index === 0 ? ' data-on' : ''}></span>`)
    .join('');
  return `<div class="walk" data-app="${app}"><ol class="walk-steps" role="list">${list}</ol>
<div class="walk-view">${shots}<div class="walk-nav"><span class="walk-progress" aria-hidden="true">${progress}</span><span class="walk-count" role="status">Step 1 of ${total}</span><button type="button" class="secondary walk-back" disabled>Back</button><button type="button" class="walk-next">Next</button><a class="button walk-done" href="/monitor/" hidden>I’m done</a></div></div></div>`;
}

/**
 * Replaces the guide once a new app has used its access. `redirectHost` is the
 * verified host that received the grant; null covers every other app.
 */
function connectedPanel(
  app: 'Claude' | 'ChatGPT' | null,
  redirectHost: string | null,
): string {
  const id = `connected-${app?.toLowerCase() ?? 'other'}`;
  const startUrl = app === null ? undefined : appStartUrls[app];
  const prompts = starterPrompts
    .map(
      (prompt, index) =>
        `<div class="copy"><code id="${id}-${String(index)}">${escape(prompt)}</code><button class="secondary" type="button" data-copy="${id}-${String(index)}">Copy</button></div>`,
    )
    .join('');
  return `<section class="connected" data-connected="${redirectHost ?? ''}" aria-labelledby="${id}" hidden>
${app === null ? '' : `<div class="connected-art" aria-hidden="true"><span data-mark="${app}"></span><i></i><span data-mark="Ventrilo"></span></div>`}
<h1 id="${id}" tabindex="-1">Ventrilo is connected${app === null ? '' : ` to ${app}`}</h1>
<p>${app ?? 'Your AI app'} can now see and use pages in your browser when you ask it to. You can close this tab.</p>
<h2>Try one in ${app ?? 'your AI app'}</h2>
${prompts}
<div class="actions"><a class="button${startUrl === undefined ? '' : ' secondary'}" href="/monitor/">Open Monitor</a>${startUrl === undefined ? '' : `<a class="button" href="${startUrl}" target="_blank" rel="noopener">Start in ${app ?? ''}</a>`}</div></section>`;
}

function localAppsSection(mcpUrl: string, hidden: boolean): string {
  return `<section id="setup-apps" aria-labelledby="setup-apps-title"${hidden ? ' hidden' : ''}><div class="apps-head"><h1 id="setup-apps-title" tabindex="-1">Connect a local AI app</h1><a href="/monitor/">Open Monitor</a></div>
<p>This Ventrilo server is running locally on loopback. Web apps like claude.ai and chatgpt.com cannot reach <code>127.0.0.1</code>; connect desktop or terminal MCP clients using the URL below or the configuration printed by <code>setup</code>.</p>
<div class="copy"><code id="mcp-url">${escape(mcpUrl)}</code><button class="secondary" type="button" data-copy="mcp-url">Copy</button></div>
<div class="actions"><a class="button" href="/monitor/">Open Monitor</a></div></section>`;
}

export function setupPage(
  links: SetupLinks,
  email: string | null,
  browser?: { readonly install: ExtensionInstall; readonly meta: string },
  local = false,
): string {
  if (local) {
    return page(
      'Set up Ventrilo',
      `<div class="card"><span class="brand" role="img" aria-label="Ventrilo"></span>
${browser === undefined ? '' : extensionStep(browser.install)}
${localAppsSection(links.mcp, browser !== undefined)}</div>
<footer>${signOutForm(browser === undefined ? appSetupGuidesPath : undefined)}</footer>`,
      (browser === undefined ? '' : browser.meta + browserSetupScriptTag) +
        '<script type="module" src="/setup/page.js"></script>',
      'auth',
    );
  }
  return page(
    'Set up Ventrilo',
    `<div class="card"><span class="brand" role="img" aria-label="Ventrilo"></span>
${browser === undefined ? '' : extensionStep(browser.install)}
<section id="setup-apps" aria-labelledby="setup-apps-title"${browser === undefined ? '' : ' hidden'}><div class="apps-head"><h1 id="setup-apps-title" tabindex="-1">Add Ventrilo to your AI app</h1><a href="/monitor/">I’m done</a></div>
<p>Already added Ventrilo? Open your AI app and start a chat.</p>
<div class="apps" role="radiogroup" aria-label="AI app"><label><input type="radio" name="setup-app" value="claude" checked>Claude</label><label><input type="radio" name="setup-app" value="chatgpt">ChatGPT</label></div>
${walkthrough('claude', [
  {
    title: 'Open Claude’s connector settings',
    body: 'Claude opens an Add custom connector dialog with Ventrilo’s name and server URL filled in.',
    extra: `<div class="actions"><a class="button" id="claude-button" href="${escape(links.claude)}" target="_blank" rel="noopener">Add to Claude</a></div>`,
    image: {
      name: 'claude-continue',
      alt: 'Claude’s Add custom connector dialog with the name Ventrilo and the server URL filled in.',
      width: 1040,
      height: 936,
    },
  },
  {
    title: 'Select Continue',
    body: 'Check that the name is Ventrilo and the URL is the one below, then select Continue.',
    extra: `<div class="copy"><code>${escape(links.mcp)}</code></div>`,
    image: {
      name: 'claude-continue',
      alt: 'Claude’s Add custom connector dialog with the name Ventrilo, the server URL and the Continue button marked.',
      width: 1040,
      height: 936,
    },
  },
  {
    title: 'Select Add',
    body: 'On the next screen, select Add.',
    image: {
      name: 'claude-add',
      alt: 'The second screen of Claude’s Add custom connector dialog with the Add button marked.',
      width: 1040,
      height: 470,
    },
  },
  {
    title: 'Select Connect',
    body: 'Claude shows Ventrilo as a custom connector that is not connected yet. Select Connect.',
    image: {
      name: 'claude-connect',
      alt: 'Ventrilo’s connector page in Claude, showing Not connected and the Connect button marked.',
      width: 1100,
      height: 493,
    },
  },
  {
    title: 'Approve access',
    body: 'On the Ventrilo page that opens, select Connect.',
    image: {
      name: 'claude-approve',
      alt: 'Ventrilo’s Connect Claude? page with the Connect button marked.',
      width: 1100,
      height: 871,
    },
  },
])}
${walkthrough('chatgpt', [
  {
    title: 'Open ChatGPT’s Plugins page',
    body: 'We copy the server URL for you when you open it.',
    extra: `<div class="actions"><a class="button" id="chatgpt-button" href="${escape(links.chatgpt)}" target="_blank" rel="noopener" data-copy-on-open="mcp-url">Add to ChatGPT</a></div>`,
    image: {
      name: 'chatgpt-add-menu',
      alt: 'ChatGPT’s Plugins page with its Add menu open.',
      width: 510,
      height: 425,
    },
  },
  {
    title: 'Add a custom MCP server',
    body: 'Select Add, then Add custom MCP server.',
    image: {
      name: 'chatgpt-add-menu',
      alt: 'ChatGPT’s Add menu open, with Add and then Add custom MCP server marked 1 and 2.',
      width: 510,
      height: 425,
    },
  },
  {
    title: 'Fill in the form',
    body: 'Name it Ventrilo, paste the server URL below, choose OAuth, tick “I understand and want to continue”, then select Create as a plugin.',
    extra: `<div class="copy"><code id="mcp-url">${escape(links.mcp)}</code><button class="secondary" type="button" data-copy="mcp-url">Copy</button></div>`,
    image: {
      name: 'chatgpt-form',
      alt: 'ChatGPT’s Add custom MCP server form with the name, server URL, OAuth, the acknowledgment checkbox and Create as a plugin marked 1 to 5.',
      width: 1100,
      height: 1379,
    },
  },
  {
    title: 'Continue to Ventrilo',
    body: 'Select Continue to Ventrilo.',
    image: {
      name: 'chatgpt-continue',
      alt: 'ChatGPT’s Ventrilo dialog with the Continue to Ventrilo button marked.',
      width: 706,
      height: 522,
    },
  },
  {
    title: 'Approve access',
    body: 'On the Ventrilo page that opens, select Connect.',
    image: {
      name: 'chatgpt-approve',
      alt: 'Ventrilo’s Connect ChatGPT? page with the Connect button marked.',
      width: 1100,
      height: 788,
    },
  },
])}</section>
${connectedPanel('Claude', 'claude.ai')}
${connectedPanel('ChatGPT', 'chatgpt.com')}
${connectedPanel(null, null)}</div>
<footer>${email === null ? '' : `<p>Signed in as ${escape(email)}.</p>`}${signOutForm(browser === undefined ? appSetupGuidesPath : undefined)}</footer>`,
    (browser === undefined ? '' : browser.meta + browserSetupScriptTag) +
      '<script type="module" src="/setup/page.js"></script>',
    'auth',
  );
}

export const setupPageHeaders: HeadersInit = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

export function appApprovalPage(
  redirectTo: string,
  onboarding: { readonly attempt: string; readonly accountStamp: string },
  extensionMeta: string,
): string {
  return page(
    'Continue to your AI app',
    `<section class="card"><h1>Continue to your AI app</h1><div class="actions"><a class="button" id="app-callback" data-attempt="${escape(onboarding.attempt)}" data-account-stamp="${escape(onboarding.accountStamp)}" href="${escape(redirectTo)}">Continue</a></div></section>`,
    extensionMeta + browserSetupScriptTag,
    'auth',
  );
}

export function appConnectionPage(
  monitorUrl: string,
  extensionMeta: string,
): string {
  return page(
    'Connecting your AI app',
    `<section class="card"><h1>Connecting your AI app</h1><p role="status" id="app-connection">Waiting for your AI app to finish connecting…</p><div class="actions"><a class="button" id="app-connection-monitor" href="${escape(monitorUrl)}">Open Monitor</a></div></section>`,
    extensionMeta + browserSetupScriptTag,
    'auth',
  );
}
