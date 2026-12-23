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
import { appAuthorizePath } from './return-to.ts';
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

// The setup design's look: a white page, purple actions, Inter. Fonts and
// images are served from `/assets/`. Text uses the design's own shades, and
// `antialiased` stops macOS from drawing it heavier than the design.
const style = `:root{color-scheme:only light;--color-text:#0f172a;--color-muted:#475569;--color-subtle:#64748b;--tint:linear-gradient(135deg,#eef0ff,#fcf0fd);-webkit-font-smoothing:antialiased}
${interFonts}
*,::before,::after{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;min-height:100dvh;font:var(--text-base)/1.5 Inter,var(--font-ui);color:var(--color-text);background:var(--color-bg)}
main{max-width:584px;min-height:100dvh;margin:0 auto;padding:var(--space-48) var(--space-24);display:flex;flex-direction:column;justify-content:center;gap:var(--space-16)}
main.narrow{max-width:488px}
.brand{display:block;width:130px;height:24px;background:currentColor;forced-color-adjust:none;mask:url(/assets/wordmark.svg) no-repeat left/contain}
.card{padding:var(--space-40);border:1px solid var(--color-border-strong);border-radius:var(--radius-lg);background:var(--color-surface)}
.card .brand{margin-bottom:var(--space-32)}
h1{margin:0 0 var(--space-12);font-size:32px;line-height:1.1;font-weight:600;letter-spacing:-.02em}
/* Focused on reveal so screen readers start at the step; it is not a control. */
h1:focus{outline:none}
h2{margin:0;font-size:var(--text-lg);line-height:26px;font-weight:600}
p{margin:0 0 var(--space-16);color:var(--color-muted)}
p:last-child{margin-bottom:0}
.lead{margin:0;font-size:var(--text-lg);line-height:var(--leading-lg)}
.lead+p{margin-top:var(--space-16)}
strong{color:var(--color-text);font-weight:500}
a:not(.button){color:var(--color-text)}
.actions{display:flex;flex-wrap:wrap;gap:var(--space-12);margin:0 0 var(--space-16)}
.card .actions{margin:var(--space-24) 0 0}
.auth #status{margin-top:var(--space-16)}
:where(button,a.button){
  display:inline-flex;
  align-items:center;
  justify-content:center;
  gap:var(--space-6);
  min-height:40px;
  padding:var(--space-8) var(--space-14);
  border:1px solid var(--color-accent);
  border-radius:var(--radius-sm);
  background:var(--color-accent);
  color:#fff;
  font:600 var(--text-sm)/22px Inter,var(--font-ui);
  text-decoration:none;
  cursor:pointer;
}
:where(button:enabled,a.button):hover{background:color-mix(in srgb,var(--color-accent),#000 12%)}
:where(button,a,input):focus-visible{outline:2px solid var(--color-accent);outline-offset:2px}
button.secondary,a.button.secondary,button.google,button[value=deny]{background:var(--color-surface);color:var(--color-subtle);border-color:var(--color-border-strong)}
button.ghost,a.button.ghost{background:none;color:var(--color-muted);border-color:transparent}
button:is(.secondary,.google,.ghost,[value=deny]):enabled:hover,a.button:is(.secondary,.ghost):hover{background:var(--color-hover)}
button:disabled{opacity:.6;cursor:default}
#sign-in-page{margin-top:var(--space-24)}
#sign-in-page .actions{margin:0}
#sign-in-page .field{display:grid;gap:var(--space-6);margin:0 0 var(--space-16)}
#sign-in-page label{font-size:var(--text-sm);font-weight:500;color:var(--color-text)}
#sign-in-page input[type=password]{width:100%;font:14px/1.5 var(--font-code);padding:var(--space-10) var(--space-14);border:1px solid var(--color-control-border);border-radius:var(--radius-md);background:var(--color-surface);color:var(--color-text)}
#sign-in-page .hint{font-size:var(--text-sm);color:var(--color-muted);margin:var(--space-12) 0 0}
/* The official Blossom includes clear space around the visible mark. */
img[src="/assets/sign-in-openai-blossom.svg"]{scale:2}
.terms-notice{margin:0;font-size:var(--text-xs);line-height:18px;color:var(--color-text)}
.terms-notice strong{font-weight:600}
.terms-notice a{color:var(--color-link);text-underline-offset:2px;white-space:nowrap}
.local-setup{margin:0;font-size:var(--text-xs);line-height:18px;color:var(--color-muted)}
.local-setup a{color:var(--color-link);text-underline-offset:2px}
a.button[aria-disabled]{pointer-events:none}
code{font:13px/1.5 var(--font-code);background:var(--color-sunken);padding:var(--space-2) var(--space-6);border-radius:var(--radius-sm);color:var(--color-text);overflow-wrap:anywhere}
.copy{display:flex;align-items:center;gap:var(--space-8);min-height:40px;margin:0 0 var(--space-12);padding:var(--space-4) var(--space-4) var(--space-4) var(--space-12);border-radius:var(--radius-md);background:var(--color-hover)}
.copy code{flex:1;min-width:0;padding:0;background:none}
button.icon{flex:none;width:32px;min-height:32px;padding:0;border:0;background:none;color:var(--color-subtle)}
button.icon:hover{background:var(--color-sunken)}
button.icon::before,.sign-out::after{content:"";width:16px;height:16px;background:currentColor;mask:url(/assets/icon-copy.svg) center/contain no-repeat}
button.icon[data-copied]::before{content:"\\2713";background:none;mask:none;color:var(--color-success);line-height:16px}
.consent-note{margin:var(--space-16) 0 0;padding:var(--space-12) var(--space-14);border:1px solid var(--color-border);border-radius:var(--radius-md);background:var(--color-hover);color:var(--color-subtle);font-size:var(--text-sm);line-height:20px}
button.link{min-height:0;background:none;border:0;color:var(--color-text);padding:0;font-weight:500;text-decoration:underline}
footer{text-align:center}
#status:empty{display:none}
/* Sign-in and the extension-removed page follow the reader's light or dark
   setting; the other pages are light only. */
:root:has(.themed){
  color-scheme:light dark;
  --color-text:light-dark(#101828,#f5f5f6);
  --color-muted:light-dark(#64748b,#94a3b8);
  --color-subtle:var(--color-muted);
  --color-accent:#7c3aed;
  --color-link:light-dark(#7c3aed,#a78bfa);
  --color-surface:light-dark(#fff,#1b2534);
  --art-panel:url(/assets/art-panel-light.jpg);
  --art-page:url(/assets/art-page-light.jpg);
  --art-task:url(/assets/art-task-light.jpg);
  --art-activity:url(/assets/art-activity-light.jpg);
}
@media (prefers-color-scheme:dark){:root:has(.themed){
  --art-panel:url(/assets/art-panel-dark.jpg);
  --art-page:url(/assets/art-page-dark.jpg);
  --art-task:url(/assets/art-task-dark.jpg);
  --art-activity:url(/assets/art-activity-dark.jpg);
}}
.themed h1{line-height:40px;font-weight:500}
.themed p:not(.terms-notice){font-weight:500}
.themed :is(button:not(.link),a.button){width:100%;padding-block:7px;border-radius:var(--radius-md);font-weight:500;font-size:var(--text-base);line-height:24px}
main.split{max-width:none;padding:0;display:grid;grid-template-columns:minmax(0,760fr) minmax(0,680fr);gap:0}
/* The mockup keeps the design's proportions, touches the panel's right edge
   and shrinks to stay whole in a short window. */
.art{position:sticky;top:0;height:100dvh;display:grid;align-items:center;justify-items:end;overflow:hidden;background:var(--art-panel) center/cover}
.art div{position:relative;container-type:inline-size;width:min(100%,(100dvh - 96px)*760/838);aspect-ratio:760/838}
.art i{position:absolute;background:center/100% 100% no-repeat}
.art i:first-child{inset:0 0 auto 8.42%;aspect-ratio:1392/1225;border-radius:1.9cqw 0 0 1.9cqw;background-image:var(--art-task);box-shadow:0 24px 56px -8px light-dark(#0d053338,#0d053380)}
.art i:last-child{left:49.47%;bottom:0;width:42.1%;aspect-ratio:640/643;border-radius:1.26cqw;background-image:var(--art-activity);box-shadow:0 2px 6px light-dark(#0d053314,#0d05334d),0 12px 32px -4px light-dark(#0d053333,#0d05338c)}
.sign-in{display:grid;grid-template:1fr auto 1fr/minmax(0,400px);justify-content:center;gap:var(--space-24);min-height:100dvh;padding:60px var(--space-24);background:linear-gradient(189deg,light-dark(#fff,#000) 31%,light-dark(#fcfcff,#0f172a) 55%,light-dark(#f7f8ff,#202a64) 78%,light-dark(#faf7ff,#292665))}
.sign-in>div{grid-row:2}
.sign-in .small-print{grid-row:3;align-self:end;display:grid;gap:var(--space-12)}
.small-print footer,.small-print footer *{font-size:var(--text-xs);line-height:18px;text-align:start}
.sign-in .brand{margin-bottom:var(--space-12)}
.sign-in .actions{display:grid}
.sign-in .actions button{min-height:48px;gap:var(--space-8)}
.sign-in .actions img{width:16px;height:16px;flex:none}
.sign-in img[src="/assets/sign-in-openai-blossom.svg"]{filter:invert(1)}
.sign-in :is(#connect-install,#status){margin-top:var(--space-16);color:var(--color-muted)}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes reveal{from{opacity:0}to{opacity:1}}
#checking-extension,#app-connection[data-loading]{display:flex;align-items:center;gap:var(--space-8);color:var(--color-subtle)}
#checking-extension::before,#app-connection[data-loading]::before{content:"";flex:none;width:15px;height:15px;border:2px solid var(--color-border-strong);border-top-color:var(--color-accent);border-radius:50%;animation:spin .7s linear infinite}
.card:has(#checking-extension:not([hidden])) #oauth-consent{display:none}
main:has(#checking-extension:not([hidden])) footer{visibility:hidden}
.card:has(#app-callback){animation:reveal .2s ease-out .35s both}
.card:has(#app-callback) .actions{animation:reveal .2s ease-out 2s both}
.sign-in button[data-loading]{opacity:.85}
.sign-in button[data-loading]::before{content:"";flex:none;width:15px;height:15px;border:2px solid color-mix(in srgb,currentColor 30%,transparent);border-top-color:currentColor;border-radius:50%;animation:spin .7s linear infinite}
.sign-in button[data-loading] img{display:none}
main.removed{max-width:none;align-items:center;background:var(--art-page) center/cover}
.removed .card{width:min(100%,457px);border-radius:var(--radius-xl);background:light-dark(#f8fafc,#0f172a);box-shadow:0 24px 64px light-dark(#12084033,#12084080);text-align:center}
.removed .card::before{content:"";display:block;width:45.6px;height:55.8px;margin:0 auto var(--space-24);background:light-dark(#231f20,#fff);mask:url(/assets/wordmark.svg) left/auto 100% no-repeat}
main.setup{max-width:none;padding:0;display:grid;grid-template:auto minmax(0,1fr)/minmax(0,1fr);gap:0}
.apps-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:0 var(--space-16)}
.bar{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);align-items:center;gap:var(--space-12) var(--space-16);min-height:72px;padding:var(--space-12) var(--space-24) var(--space-12) var(--space-32);border-bottom:1px solid var(--color-border-strong)}
.switch{grid-column:2;justify-self:center;display:flex;gap:var(--space-2);padding:var(--space-4);border-radius:10px;background:var(--color-hover)}
.switch button{gap:var(--space-8);padding:var(--space-6) var(--space-14) var(--space-6) var(--space-12);min-height:0;border-color:transparent;border-radius:7px;background:none;color:var(--color-subtle);font-weight:500;font-size:var(--text-base);line-height:24px;white-space:nowrap}
.switch button[aria-pressed=true]{border-color:var(--color-border-strong);background:var(--color-surface);color:var(--color-text);box-shadow:var(--shadow-menu)}
.switch img{width:16px;height:16px}
.account{grid-column:3;justify-self:end;min-width:0;max-width:100%;display:flex;align-items:center;gap:var(--space-12);color:var(--color-subtle);font-size:var(--text-sm);font-weight:500}
.account span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.account form{flex:none}
button.sign-out{min-height:36px;padding:var(--space-8) var(--space-12);border-radius:var(--radius-md);font-size:var(--text-xs);line-height:18px;color:var(--color-subtle)}
.sign-out::after{mask-image:url(/assets/icon-sign-out.svg)}
.setup #step-browser{place-self:center;width:min(100% - 48px,536px);margin-block:var(--space-32)}
.setup #setup-apps{display:grid;grid-template-columns:auto minmax(0,1fr)}
.rail{display:flex;flex-direction:column;width:264px;padding:var(--space-24);border-right:1px solid var(--color-border-strong);background:linear-gradient(#fff,#fdfcff 50%,#f5f2ff 80%,#fbeefd)}
.rail ol{margin:var(--space-20) 0 0;padding:0;list-style:none;counter-reset:rail}
.rail li{position:relative;display:flex;gap:var(--space-12);align-items:start;height:64px;counter-increment:rail}
.rail li::before{content:"";flex:none;display:grid;place-items:center;width:20px;height:20px;margin:2px;border:1.5px dashed var(--color-control-border);border-radius:50%}
.rail li:not(:last-child)::after{content:"";position:absolute;left:11px;top:26px;bottom:4px;width:1px;background:var(--color-border-strong)}
.rail li[data-done]::before{content:counter(rail);border:0;background:var(--color-accent);color:#fff;font-size:var(--text-xs);font-weight:600}
.rail li[data-done]::after{background:var(--color-accent)}
.rail li[aria-current]::before{border:1.5px solid var(--color-accent)}
.rail button{min-height:0;padding:var(--space-2) 0;border:0;background:none;color:var(--color-subtle);font-weight:400;line-height:20px;text-align:start}
.rail li[data-done] button{color:var(--color-accent);font-weight:500}
.rail li[aria-current] button{color:var(--color-text);font-weight:600}
.rail .progress{margin-top:auto;display:grid;gap:var(--space-8);color:var(--color-muted);font-size:var(--text-xs);font-weight:500;line-height:16px;text-align:end}
.progress i{height:4px;border-radius:2px;background:linear-gradient(var(--color-accent),var(--color-accent)) left/var(--done,20%) no-repeat var(--color-sunken)}
.stage{display:grid;align-items:center;padding:var(--space-40) clamp(var(--space-24),6.7vw,96px)}
.step{display:grid;grid-template-columns:minmax(0,470px) minmax(0,1fr);align-items:center;gap:clamp(var(--space-28),4vw,56px)}
.step>div{display:grid;gap:var(--space-28)}
.step h1{margin-bottom:var(--space-12);line-height:40px}
.step .actions{margin:0;align-items:center}
.step .eyebrow{margin:0 0 var(--space-12);color:var(--color-accent);font-size:13px;font-weight:600;line-height:18px;text-transform:uppercase}
.step ol{margin:0;padding:0;list-style:none;counter-reset:step}
.step li{display:grid;grid-template-columns:auto minmax(0,1fr);gap:var(--space-12) var(--space-14);align-items:start;padding:var(--space-16) 0;counter-increment:step}
.step li::before{content:counter(step);display:grid;place-items:center;width:32px;height:32px;margin-block:-4px;border-radius:var(--radius-md);background:var(--tint);color:var(--color-accent);font-size:var(--text-sm)}
.step li>.copy{grid-column:2;margin:0}
.step li .copy code{font:var(--text-sm)/20px Inter,var(--font-ui)}
.step>img{justify-self:center;max-width:100%;height:auto;max-height:calc(100dvh - 120px);object-fit:contain}
.next{min-width:107px}
.finish-status:empty{display:none}
.step.choose{grid-template-columns:minmax(0,860px)}
.step.single{grid-template-columns:minmax(0,620px)}
.step.single .copy code{font:13px/1.5 var(--font-code)}
.step li .install-hint{grid-column:2;border:1px solid var(--color-border);border-radius:var(--radius-md);padding:var(--space-10) var(--space-14);background:var(--color-surface);font-size:var(--text-sm);color:var(--color-subtle)}
.install-hint summary{display:flex;align-items:center;justify-content:space-between;gap:var(--space-8);cursor:pointer;font-weight:500;color:var(--color-secondary);list-style:none}
.install-hint summary::-webkit-details-marker{display:none}
.install-hint summary::after{content:"";flex:none;width:7px;height:7px;margin-right:2px;border-right:1.5px solid var(--color-subtle);border-bottom:1.5px solid var(--color-subtle);transform:rotate(45deg);transition:transform .15s}
.install-hint[open] summary::after{transform:rotate(-135deg)}
.install-hint-body{display:grid;gap:var(--space-10);margin-top:var(--space-12);padding-top:var(--space-12);border-top:1px solid var(--color-border)}
.install-hint-body .copy{margin:0}
.install-hint-body p{margin:0;font-size:var(--text-sm);line-height:20px;color:var(--color-subtle)}
.install-hint-body .switch-web{justify-self:start;padding:0;min-height:0;font-size:var(--text-sm);font-weight:500;color:var(--color-accent)}
.choices{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--space-16)}
.choices label{display:grid;grid-template-columns:auto auto minmax(0,1fr) auto;gap:var(--space-2) var(--space-8);align-items:center;padding:var(--space-16);border:1px solid var(--color-border);border-radius:12px;color:var(--color-secondary);font-weight:500;cursor:pointer}
.choices label:has(:checked){border-color:var(--color-accent);background:var(--tint)}
.choices input{width:20px;height:20px;margin:0 var(--space-4) 0 0;accent-color:var(--color-accent)}
.choices img{width:20px;height:20px}
.choices span{color:var(--color-muted);font-weight:400}
.choices span:last-child{grid-column:2/-1}
.choices span:not(:last-child){color:var(--color-subtle)}
.connected{display:grid;gap:var(--space-20);width:min(100%,680px);margin-inline:auto;padding:var(--space-32) var(--space-40);border-radius:20px;background:var(--color-surface);box-shadow:0 4px 10px #3321801a,0 16px 40px -8px #33218033}
.connected h1{font-size:44px;line-height:52px}
.connected h2{margin-bottom:var(--space-16);font-size:13px;line-height:18px}
.connected .copy{margin-bottom:var(--space-16);padding-block:var(--space-14)}
.connected .copy:last-child{margin:0}
.connected .copy code{color:var(--color-subtle)}
.connected code::before,.connected code::after{content:"\\22"}
.connected .actions{justify-content:center;margin:0}
.connected .actions a{flex:0 1 272px}
.connected .note{color:var(--color-subtle);font-size:13px;text-align:center}
.connected-art{display:flex;align-items:center;justify-content:center;gap:var(--space-8)}
.connected-art span{display:grid;place-items:center;width:56px;height:56px;border:1px solid var(--color-border-strong);border-radius:var(--radius-lg);box-shadow:var(--shadow-menu)}
.connected-art span img{width:28px;height:28px}
.connected-art i{display:grid;place-items:center;width:72px;background:linear-gradient(var(--color-accent),var(--color-accent)) center/100% 1.5px no-repeat}
.connected-art i::before{content:"\\2713";display:grid;place-items:center;width:20px;height:20px;border-radius:50%;background:var(--color-accent);box-shadow:0 0 0 2px var(--color-bg);color:#fff;font:600 12px/1 var(--font-ui)}
@view-transition{navigation:auto}
.narrow .card,.auth .card{view-transition-name:panel}
::view-transition-group(panel){animation-duration:.35s;animation-timing-function:cubic-bezier(.2,.8,.2,1)}
@media (prefers-reduced-motion:reduce){@view-transition{navigation:none}::view-transition-group(*),::view-transition-old(*),::view-transition-new(*){animation:none}.sign-in [data-loading]::before,#checking-extension::before,#app-connection[data-loading]::before,.card:has(#app-callback),.card:has(#app-callback) .actions{animation:none}}
@media (max-width:960px){main.split{grid-template-columns:minmax(0,1fr)}.art{display:none}}
@media (max-width:1080px){.setup #setup-apps{grid-template-columns:minmax(0,1fr);align-content:start}.rail{width:auto;padding:var(--space-16) var(--space-24);border:0;background:none}.rail ol{display:none}.rail .progress{margin-top:var(--space-12)}.stage{padding-top:var(--space-16)}.step{grid-template-columns:minmax(0,600px);justify-content:center}.account span{display:none}.step>img{max-height:none}}
@media (max-width:1120px){.bar{display:flex;flex-wrap:wrap;justify-content:space-between;padding-inline:var(--space-24)}.switch{order:1;width:100%;flex-wrap:wrap}.switch button{flex:1 1 auto}}
@media (max-width:600px){main{padding:var(--space-24) var(--space-12)}.card{padding:var(--space-24)}h1{font-size:28px}.choices{grid-template-columns:minmax(0,1fr)}.connected h1{font-size:32px;line-height:1.15}.connected .actions a{flex:1 1 100%}.connected{padding:var(--space-24)}}
@media (max-height:540px){main{padding-block:var(--space-16)}.card{padding:var(--space-20) var(--space-24)}.card .brand{margin-bottom:var(--space-12)}}`;

const pageStyles = `${tokens}\n${style}`.replace(
  /<\/style/giu,
  (match) => `<\\/${match.slice(2)}`,
);

// Fetched before first paint so the page doesn't reflow its text.
const preload = [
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
  const scheme = layout.includes('themed') ? 'light dark' : 'light';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="${scheme}"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title>${preload}<style>${pageStyles}</style>${head}</head><body><main class="${layout}">${body}</main></body></html>`;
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

function signOutForm(
  returnTo?: typeof appSetupGuidesPath,
  bar = false,
): string {
  const action =
    returnTo === undefined
      ? '/signout'
      : `/signout?${new URLSearchParams({ return: returnTo })}`;
  return `<form method="post" action="${escape(action)}" aria-label="Sign out">${
    bar
      ? '<button type="submit" class="secondary sign-out">Sign out</button>'
      : '<button type="submit" class="link">Sign out</button><p>Connected AI apps keep their access when you sign out.</p>'
  }</form>`;
}

export const signOutFooter = `<footer>${signOutForm()}</footer>`;

// Step 1 on setup: the extension in this Chrome profile.
function extensionStep(install: ExtensionInstall, card = false): string {
  const how =
    'store' in install
      ? `<div class="actions"><a class="button" href="${escape(install.store)}" target="_blank" rel="noopener">Add to Chrome</a></div>`
      : `<p>Developer build: in <code>chrome://extensions</code>, turn on Developer mode, then Load unpacked <code>${escape(install.unpacked)}</code>.</p>`;
  return `<section id="step-browser"${card ? ' class="card"' : ''}><p id="checking-extension" role="status">Checking this browser…</p>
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
  // A new install lands here signed out; terminal-only use needs no account.
  // Not offered while an app waits on this sign-in, where it would abandon it.
  const localSetup =
    browser &&
    session === null &&
    URL.parse(returnTo)?.pathname !== appAuthorizePath
      ? `<p class="local-setup">Using a terminal? <a href="${localCliPath}">Set up locally without an account</a>.</p>`
      : '';
  const chatgptButton = chatgptProvider
    ? `<button type="submit" value="${escape(chatgptProvider)}" data-oai-siwc-button disabled${termsRef}><img src="/assets/sign-in-openai-blossom.svg" alt="" width="16" height="16">Continue with ChatGPT</button>`
    : '';
  return page(
    title,
    `<div class="art" aria-hidden="true"><div><i></i><i></i></div></div>
<section class="sign-in"><div><span class="brand" role="img" aria-label="Ventrilo"></span><h1>${title}</h1>
<p>${intro}</p>
<form id="sign-in-page" ${browser ? 'data-browser-connect' : ''} ${needsTerms ? `data-terms-version="${termsVersion}"` : ''} data-account-stamp="${escape(session?.stamp ?? '')}" data-api-key="${escape(config.apiKey)}" data-auth-domain="${escape(config.authDomain)}" data-project-id="${escape(config.projectId)}" data-return-to="${escape(returnTo)}">
<div class="actions">${chatgptButton}<button id="sign-in"${googleSignIn ? ' class="google"' : ''} type="submit" disabled${termsRef}>${googleSignIn ? '<img src="/assets/mark-google.svg" alt="" width="16" height="16">' : ''}${label}</button></div></form>
${browser ? `<div id="connect-install" hidden>${'store' in browser.install ? `<a href="${escape(browser.install.store)}" target="_blank" rel="noopener">Add to Chrome</a>` : `Load <code>${escape(browser.install.unpacked)}</code> in <code>chrome://extensions</code>.`} <a href="">Check again</a> after installing or updating the extension.</div>` : ''}<p id="status" role="status"></p></div>
<div class="small-print">${termsNotice}${localSetup}${session ? signOutFooter : ''}</div></section>`,
    (browser?.meta ?? '') +
      '<link rel="preload" as="image" href="/assets/wordmark.svg"><script type="module" src="/signin/page.js"></script>',
    'split themed',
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
function setLoading(active, activeButton) {
  form.setAttribute?.('aria-busy', String(active));
  for (const button of buttons) {
    if (!button.dataset) continue;
    if (active && button === activeButton) button.dataset.loading = '';
    else delete button.dataset.loading;
  }
}
update();
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy || !installed || firebase === undefined) return;
  const submitter = event.submitter ?? buttons[0];
  busy = true;
  update();
  status.textContent = accountStamp && !connectingBrowser ? 'Saving…' : '';
  if (!firebase) setLoading(true, submitter);
  try {
    let identity = { accountStamp };
    if (firebase) {
      const { sdk, auth } = firebase;
      const providerId = submitter?.value;
      const provider = providerId ? new sdk.OAuthProvider(providerId) : new sdk.GoogleAuthProvider();
      if (providerId) {
        provider.addScope('email');
        provider.addScope('profile');
      } else if (connectingBrowser) provider.setCustomParameters({prompt:'select_account'});
      const { user } = await sdk.signInWithPopup(auth, provider);
      setLoading(true, submitter);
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
    setLoading(false);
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
  const host = escape(details.redirectHost);
  let publisher = '';
  if (details.clientDomain === undefined)
    publisher = 'This app registered itself, so its name is not verified. ';
  else if (details.clientDomain !== details.redirectHost)
    publisher = `Published by <strong>${escape(details.clientDomain)}</strong>. `;
  const localTarget =
    details.clientDomain === undefined
      ? 'an app on this computer'
      : `<strong>${name}</strong> on this computer`;
  const destination = details.redirectIsLoopback
    ? `Connects directly to ${localTarget} (<code>${host}</code>)—continue only if you just started connecting from it.`
    : `Access goes to <strong>${host}</strong>.`;
  return page(
    `Add Ventrilo to ${details.clientName}`,
    `<section class="card" id="step-app"><span class="brand" role="img" aria-label="Ventrilo"></span>
<p id="checking-extension" role="status">Checking this browser…</p>
<noscript>Enable JavaScript to check for the Ventrilo extension.</noscript>
<div id="install" hidden><h1>Set up this browser</h1><p>${installation}</p></div>
<div id="app-approval" hidden><h1>Add Ventrilo to ${name}</h1>
<p>Signed in${email === null ? '' : ` as <strong>${escape(email)}</strong>`}.</p>
<p>${name} can read, click, type, and run multi-tab tasks in your logged-in Chrome browser—and manage your Ventrilo Monitor settings. Watch live, hit Stop, or revoke access anytime.</p>
<p class="consent-note">${publisher}${destination}</p></div>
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
    'removed themed',
  );
}

export const browserUninstallPageHeaders: HeadersInit = {
  ...noticePageHeaders,
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'same-origin',
};

const localCliHostedStyle = `body.local-cli-hosted{
  margin:0;
  min-block-size:100dvh;
  font:400 var(--text-base)/1.5 Inter,var(--font-ui);
  color:#0f172a;
  background:#ffffff;
  color-scheme:light;
  -webkit-font-smoothing:antialiased;
}
body.local-cli-hosted *,body.local-cli-hosted *::before,body.local-cli-hosted *::after{box-sizing:border-box}
.lc-shell{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1fr);min-block-size:100dvh;background:#ffffff}
.lc-showcase{position:relative;overflow:hidden;min-inline-size:0;background:#eef0ff;border-inline-end:1px solid rgba(15,23,42,.06)}
.lc-backdrop{
  position:absolute;
  inset:0;
  background:
    linear-gradient(155deg,rgba(255,255,255,.32) 0%,rgba(255,255,255,.16) 50%,rgba(245,243,255,.42) 100%),
    url(/assets/hero-bg.jpg) center/cover no-repeat;
}
.lc-mockup{
  position:relative;
  z-index:1;
  block-size:100%;
  min-block-size:640px;
  display:flex;
  flex-direction:column;
  justify-content:center;
  padding-block:clamp(24px,4vh,56px);
  padding-inline-start:clamp(28px,4vw,56px);
  user-select:none;
  pointer-events:none;
}
.lc-monitor{
  inline-size:max(880px,132%);
  background:#ffffff;
  border:1px solid rgba(15,23,42,.08);
  border-radius:14px;
  box-shadow:0 24px 56px -8px rgba(49,46,129,.22);
  overflow:hidden;
}
.lc-monitor-bar{display:flex;align-items:center;justify-content:space-between;padding:12px 20px;background:#ffffff;border-block-end:1px solid #f1f5f9}
.lc-monitor-logo{display:block;inline-size:86px;block-size:16px;background:#0f172a;forced-color-adjust:none;mask:url(/assets/wordmark.svg) no-repeat left center/contain}
.lc-monitor-meta{display:inline-flex;align-items:center;gap:6px;font-size:10.5px;font-weight:500;color:#475569;white-space:nowrap}
.lc-online-dot{inline-size:6px;block-size:6px;border-radius:50%;background:#22c55e}
.lc-monitor-body{padding:14px 16px 20px;display:flex;flex-direction:column;gap:11px;max-inline-size:732px}
.lc-player{position:relative;aspect-ratio:16/9;border-radius:11px;overflow:hidden;border:1px solid #e2e8f0;background:#0f172a}
.lc-player img{display:block;inline-size:100%;block-size:100%;object-fit:cover;object-position:top center}
.lc-player-fade{position:absolute;inset-inline:0;inset-block-end:0;block-size:52%;background:linear-gradient(180deg,rgba(15,23,42,0) 0%,rgba(15,23,42,.72) 56%,rgba(15,23,42,.96) 100%)}
.lc-subtitle{position:absolute;inset-inline:28px;inset-block-end:50px;max-inline-size:500px;padding:6px 10px;border-radius:6px;background:rgba(15,23,42,.92);color:#fff;font-size:12px;font-weight:500;line-height:1.45;border:1px solid rgba(255,255,255,.08)}
.lc-player-controls{position:absolute;inset-inline:12px;inset-block-end:10px;display:flex;flex-direction:column;gap:7px}
.lc-progress{position:relative;block-size:10px;display:flex;align-items:center}
.lc-progress-played{inline-size:100%;block-size:3px;border-radius:999px;background:#7c3aed}
.lc-progress-ticks{position:absolute;inset-inline:12%;inset-block-start:3.5px;display:flex;justify-content:space-between}
.lc-progress-ticks i{display:block;inline-size:2px;block-size:3px;background:rgba(15,23,42,.65)}
.lc-playhead{position:absolute;inset-inline-end:0;inline-size:10px;block-size:10px;border-radius:50%;background:#a78bfa;box-shadow:0 0 0 2px rgba(124,58,237,.45)}
.lc-controls-row{display:flex;align-items:center;gap:12px;font-size:10.5px;font-weight:500;color:#94a3b8;white-space:nowrap}
.lc-pause-icon{display:inline-flex;gap:3px;padding-inline:4px}
.lc-pause-icon i{display:block;inline-size:3px;block-size:11px;border-radius:1px;background:#fff}
.lc-live-tag{display:inline-flex;align-items:center;gap:5px;color:#fff;font-size:9.5px}
.lc-live-dot{display:inline-block;inline-size:6px;block-size:6px;border-radius:50%;background:#7c3aed}
.lc-chapter-pill{padding:3px 9px;border-radius:999px;background:rgba(15,23,42,.68);color:#cbd5e1;font-size:10px;border:1px solid rgba(148,163,184,.18)}
.lc-task-head{display:flex;flex-direction:column;gap:10px;padding-inline:2px}
.lc-task-title-row{display:flex;align-items:center;justify-content:space-between;gap:12px;max-inline-size:620px}
.lc-task-title{display:inline-flex;align-items:center;gap:8px;font-size:14px;font-weight:600;color:#0f172a}
.lc-task-title svg{inline-size:16px;block-size:16px;color:#64748b;flex:none}
.lc-stop-pill{display:inline-flex;align-items:center;gap:5px;padding:5px 10px;border-radius:999px;background:#0f172a;color:#fff;font-size:10.5px;font-weight:600;white-space:nowrap}
.lc-stop-pill svg{inline-size:12px;block-size:12px}
.lc-identity-row{display:flex;align-items:center;gap:20px}
.lc-identity-item{display:inline-flex;align-items:center;gap:8px}
.lc-identity-item>div{display:flex;flex-direction:column}
.lc-identity-item strong{font-size:10.5px;font-weight:600;color:#0f172a;line-height:1.3}
.lc-identity-item span{font-size:9px;color:#64748b;line-height:1.3}
.lc-avatar-agent,.lc-avatar-profile{position:relative;display:inline-grid;place-items:center;inline-size:24px;block-size:24px;border-radius:50%;flex:none}
.lc-avatar-agent{background:#f1f5f9;color:#0f172a;border:1px solid #e2e8f0}
.lc-avatar-agent svg{inline-size:14px;block-size:14px}
.lc-avatar-profile{background:#ede9fe;color:#6d28d9;font-size:11px;font-weight:600}
.lc-avatar-profile i{position:absolute;inset-inline-end:-1px;inset-block-end:-1px;inline-size:7px;block-size:7px;border-radius:50%;background:#22c55e;border:1.5px solid #ffffff}
.lc-stats-row{display:flex;align-items:center;gap:32px;padding-block-start:8px;border-block-start:1px solid #f1f5f9;max-inline-size:320px}
.lc-stats-row>div{display:flex;flex-direction:column;gap:4px}
.lc-stats-row span{font-size:9.5px;color:#64748b}
.lc-stats-row b{font-size:10.5px;font-weight:600;color:#0f172a}
.lc-stat-live{display:inline-flex;align-items:center;gap:5px;font-style:normal;font-size:9.5px;font-weight:600;color:#6d28d9;background:#f3e8ff;padding:2px 8px;border-radius:999px}
.lc-stat-live i{inline-size:5px;block-size:5px;border-radius:50%;background:#7c3aed}
.lc-activity{
  position:relative;
  margin-block-start:-118px;
  margin-inline-start:clamp(196px,22vw,310px);
  inline-size:min(312px,calc(100% - 48px));
  background:#ffffff;
  border:1px solid rgba(15,23,42,.08);
  border-radius:13px;
  box-shadow:0 20px 44px -6px rgba(15,23,42,.18);
  overflow:hidden;
}
.lc-activity-head{display:flex;align-items:center;justify-content:space-between;padding:11px 14px;border-block-end:1.5px solid #7c3aed;font-size:11.5px}
.lc-activity-title{display:inline-flex;align-items:center;gap:7px;font-weight:600;color:#0f172a}
.lc-activity-title svg{inline-size:14px;block-size:14px;color:#475569}
.lc-activity-count{font-size:10.5px;color:#64748b}
.lc-activity-list{display:flex;flex-direction:column;gap:4px;padding:8px}
.lc-step{display:flex;align-items:center;gap:10px;padding:6px;border-radius:9px}
.lc-step-active{background:#f5f3ff}
.lc-thumb{inline-size:58px;block-size:42px;border-radius:7px;overflow:hidden;border:1px solid #e2e8f0;flex:none;background:#f8fafc}
.lc-step-active .lc-thumb{border-color:#c4b5fd}
.lc-thumb img{display:block;inline-size:100%;block-size:100%;object-fit:cover}
.lc-thumb-1 img{object-position:left center}
.lc-thumb-2 img{object-position:center 20%}
.lc-thumb-3 img{object-position:right center}
.lc-step-text{min-inline-size:0;display:flex;flex-direction:column;gap:3px}
.lc-step-text b{font-size:11px;font-weight:500;color:#0f172a;line-height:1.2}
.lc-step-active .lc-step-text b{color:#7c3aed}
.lc-time-pill{align-self:flex-start;padding:1px 5px;border-radius:4px;font-size:9px;font-weight:500;background:#f1f5f9;color:#64748b}
.lc-step-active .lc-time-pill{background:#ede9fe;color:#6d28d9}
.lc-domain{display:inline-flex;align-items:center;gap:5px;font-size:9.5px;color:#64748b}
.lc-domain i{display:inline-block;inline-size:7px;block-size:7px;border-radius:50%;background:#f43f5e}
.lc-main{
  position:relative;
  min-inline-size:0;
  display:flex;
  flex-direction:column;
  align-items:center;
  justify-content:center;
  padding-block:clamp(32px,5vh,56px);
  padding-inline:clamp(24px,4.5vw,56px);
  background:linear-gradient(180deg,#ffffff 0%,#ffffff 68%,#f5f3ff 100%);
}
.lc-content{inline-size:min(100%,400px);min-inline-size:0;display:flex;flex-direction:column;gap:24px}
.lc-header{display:flex;flex-direction:column;gap:10px}
.lc-brand{display:block;inline-size:126px;block-size:23px;margin-block-end:2px;background:#0f172a;forced-color-adjust:none;mask:url(/assets/wordmark.svg) no-repeat left center/contain}
.lc-header h1{margin:0;font-size:clamp(28px,2.8vw,32px);font-weight:500;line-height:1.2;letter-spacing:-.02em;color:#0f172a}
.lc-lead{margin:0;font-size:15px;line-height:1.5;color:#64748b}
.lc-features{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:9px}
.lc-features li{display:flex;align-items:center;gap:10px;font-size:14px;line-height:1.4;color:#334155}
.lc-feature-icon{display:inline-grid;place-items:center;inline-size:18px;block-size:18px;color:#7c3aed;flex:none}
.lc-feature-icon svg{inline-size:16px;block-size:16px}
.lc-panel{display:flex;flex-direction:column}
.lc-checking,.lc-panel-copy,.lc-summary,.lc-noscript{margin:0 0 16px;font-size:14px;line-height:1.5;color:#475569}
.lc-checking:last-child,.lc-noscript{margin-block-end:0}
body.local-cli-hosted .cli-status{margin:0 0 8px}
body.local-cli-hosted .cli-badge{background:#f1f5f9;color:#334155;font-size:12.5px;padding:3px 10px}
body.local-cli-hosted .cli-badge[data-tone="on"]{background:#ecfdf5;color:#047857}
body.local-cli-hosted .cli-badge[data-tone="warn"]{background:#fffbeb;color:#b45309}
body.local-cli-hosted .lc-actions{display:grid;gap:10px;margin:0}
body.local-cli-hosted button,body.local-cli-hosted a.button{
  font:500 15px/1.4 Inter,var(--font-ui);
  display:inline-flex;
  align-items:center;
  justify-content:center;
  inline-size:100%;
  min-block-size:48px;
  padding:10px 16px;
  border-radius:8px;
  border:1px solid transparent;
  background:#7c3aed;
  color:#ffffff;
  text-decoration:none;
  cursor:pointer;
  transition:background-color .15s,border-color .15s,color .15s;
}
body.local-cli-hosted button:hover:not(:disabled),body.local-cli-hosted a.button:hover{background:#6d28d9}
body.local-cli-hosted button.secondary,body.local-cli-hosted a.button.secondary{background:#ffffff;color:#334155;border-color:#e2e8f0;box-shadow:0 1px 2px rgba(15,23,42,.05)}
body.local-cli-hosted button.secondary:hover:not(:disabled),body.local-cli-hosted a.button.secondary:hover{background:#f8fafc;border-color:#cbd5e1;color:#0f172a}
body.local-cli-hosted button:disabled{opacity:.6;cursor:default}
body.local-cli-hosted button[hidden]{display:none}
body.local-cli-hosted button:focus-visible,body.local-cli-hosted a:focus-visible{outline:2px solid #7c3aed;outline-offset:2px}
body.local-cli-hosted .cli-cmd-wrap{margin-block-start:20px;padding-block-start:16px;border-block-start:1px solid #e2e8f0}
body.local-cli-hosted .cli-cmd-wrap h2{font-size:12.5px;font-weight:500;color:#64748b;margin:0 0 8px}
body.local-cli-hosted .copy{display:flex;align-items:center;gap:8px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:6px 6px 6px 12px;margin:0}
body.local-cli-hosted .copy code{flex:1;min-inline-size:0;font:12.5px/1.5 var(--font-code);color:#0f172a;background:none;padding:0;overflow-wrap:anywhere}
body.local-cli-hosted .copy-wrap button{inline-size:auto;min-inline-size:56px;min-block-size:34px;padding:6px 12px;font-size:13px}
body.local-cli-hosted .copy-tip{background:#0f172a;color:#ffffff}
body.local-cli-hosted .cli-feedback{color:#334155}
body.local-cli-hosted .cli-error{background:#fef2f2;color:#b91c1c;border-color:#fecaca}
body.local-cli-hosted .cli-error:empty{border-color:transparent}
.lc-panel-copy code{font:12px/1.4 var(--font-code);padding:1px 5px;border-radius:4px;background:#f1f5f9;color:#0f172a}
.lc-footer{font-size:12px;line-height:1.5;color:#64748b}
.lc-footer a{color:#7c3aed;text-decoration:underline;text-underline-offset:2px}
.lc-footer a:hover{color:#5b21b6}
@media (max-width:960px){
  .lc-shell{grid-template-columns:minmax(0,1fr)}
  .lc-showcase{display:none}
  .lc-main{justify-content:flex-start;padding-block:40px 56px}
}
@media (prefers-reduced-motion:reduce){
  body.local-cli-hosted button,body.local-cli-hosted a.button{transition:none}
}`;

const localCliPageStyles =
  `${tokens}\n${interFonts}\n${localCliCss}\n${localCliHostedStyle}`.replace(
    /<\/style/giu,
    (match) => `<\\/${match.slice(2)}`,
  );

const localCliPreload = [
  '<link rel="preload" href="/assets/hero-bg.jpg" as="image">',
  '<link rel="preload" href="/assets/local-cli-monitor-preview.jpg" as="image">',
  '<link rel="preload" href="/assets/wordmark.svg" as="image">',
  ...['Regular', 'Medium', 'SemiBold'].map(
    (weight) =>
      `<link rel="preload" href="/assets/Inter-${weight}.woff2" as="font" type="font/woff2" crossorigin>`,
  ),
].join('');

// Decorative Monitor preview matching the dark onboarding design; strictly non-interactive.
const localCliShowcase = `<aside class="lc-showcase" aria-hidden="true">
<div class="lc-backdrop"></div>
<div class="lc-mockup">
<div class="lc-monitor">
<div class="lc-monitor-bar">
<span class="lc-monitor-logo"></span>
<div class="lc-monitor-meta"><span class="lc-online-dot"></span><span>2 of 3 browsers online</span></div>
</div>
<div class="lc-monitor-body">
<div class="lc-player">
<img src="/assets/local-cli-monitor-preview.jpg" alt="" width="960" height="495" decoding="async">
<div class="lc-player-fade"></div>
<div class="lc-subtitle">On airbnb.com/rooms/7284… reading the Oceanfront Private Beach Access listing in Santa Barbara: $8,218 a night, sleeps 12</div>
<div class="lc-player-controls">
<div class="lc-progress"><span class="lc-progress-played"></span><span class="lc-progress-ticks"><i></i><i></i><i></i><i></i><i></i><i></i><i></i></span><span class="lc-playhead"></span></div>
<div class="lc-controls-row">
<span class="lc-pause-icon"><i></i><i></i></span>
<span class="lc-live-tag"><i class="lc-live-dot"></i>Live</span>
<span class="lc-runtime">Running 4:15 &middot; 1:45:17 PM</span>
<span class="lc-chapter-pill">Looking at page &#8250;</span>
</div>
</div>
</div>
<div class="lc-task-head">
<div class="lc-task-title-row">
<div class="lc-task-title"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 11.5 1.5 5l3.5 2.5L8 3.5l3 4 3.5-2.5-1 6.5h-11Z"/></svg><span>Find California&#39;s most expensive Airbnbs</span></div>
<span class="lc-stop-pill"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="5.5"/><rect x="6" y="6" width="4" height="4" rx=".6" fill="currentColor" stroke="none"/></svg>Stop task</span>
</div>
<div class="lc-identity-row">
<div class="lc-identity-item"><span class="lc-avatar-agent"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="8" cy="8" r="5"/><path d="M5.5 6.5 8 5l2.5 1.5v3L8 11 5.5 9.5v-3Z"/></svg></span><div><strong>Codex</strong><span>Running 2 other tasks</span></div></div>
<div class="lc-identity-item"><span class="lc-avatar-profile">W<i></i></span><div><strong>Work profile</strong><span>Active on this browser</span></div></div>
</div>
<div class="lc-stats-row">
<div><span>Status</span><em class="lc-stat-live"><i></i>Live</em></div>
<div><span>Started</span><b>1:41 PM</b></div>
<div><span>Running for</span><b>4m 15s</b></div>
</div>
</div>
</div>
</div>
<div class="lc-activity">
<div class="lc-activity-head">
<span class="lc-activity-title"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.5M2.5 8h.5M2.5 12h.5"/></svg>Activity</span>
<span class="lc-activity-count">Step 8 of 8 &#8964;</span>
</div>
<div class="lc-activity-list">
<div class="lc-step"><div class="lc-thumb lc-thumb-1"><img src="/assets/local-cli-monitor-preview.jpg" alt="" width="64" height="48" decoding="async"></div><div class="lc-step-text"><b>Filtered results</b><span class="lc-time-pill">1:43:20 PM</span><span class="lc-domain"><i></i>airbnb.com</span></div></div>
<div class="lc-step"><div class="lc-thumb lc-thumb-2"><img src="/assets/local-cli-monitor-preview.jpg" alt="" width="64" height="48" decoding="async"></div><div class="lc-step-text"><b>Opened listing</b><span class="lc-time-pill">1:44:12 PM</span><span class="lc-domain"><i></i>airbnb.com</span></div></div>
<div class="lc-step"><div class="lc-thumb lc-thumb-3"><img src="/assets/local-cli-monitor-preview.jpg" alt="" width="64" height="48" decoding="async"></div><div class="lc-step-text"><b>Checking prices</b><span class="lc-time-pill">1:44:58 PM</span><span class="lc-domain"><i></i>airbnb.com</span></div></div>
<div class="lc-step lc-step-active"><div class="lc-thumb"><img src="/assets/local-cli-monitor-preview.jpg" alt="" width="64" height="48" decoding="async"></div><div class="lc-step-text"><b>Looking at page</b><span class="lc-time-pill">1:45:17 PM</span><span class="lc-domain"><i></i>airbnb.com</span></div></div>
</div>
</div>
</div>
</aside>`;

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
      ? `<div class="actions lc-actions"><a class="button" href="${escape(install.store)}" target="_blank" rel="noopener">Add to Chrome</a><button id="local-cli-check-again" type="button" class="secondary">Check again</button></div>`
      : `<p class="lc-panel-copy">Load the unpacked extension from <code>${escape(install.unpacked)}</code> in <code>chrome://extensions</code>, then select Check again.</p><div class="actions lc-actions"><button id="local-cli-check-again" type="button" class="secondary">Check again</button></div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Local CLI access | Ventrilo</title>${localCliPreload}<style>${localCliPageStyles}</style>${extensionMeta}<script type="module" src="${localCliPath}/page.js"></script></head><body class="local-cli-hosted"><div class="lc-shell">${localCliShowcase}<main class="lc-main"><div class="lc-content">
<header class="lc-header">
<span class="lc-brand" role="img" aria-label="Ventrilo"></span>
<h1>Local CLI access</h1>
<p class="lc-lead">Allow programs running as you to control this Chrome profile. No sign-in required.</p>
</header>
<ul class="lc-features">
<li><span class="lc-feature-icon" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m3.5 8.5 3 3 6-6.5"/></svg></span><span>No debugger notice or focus theft</span></li>
<li><span class="lc-feature-icon" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m3.5 8.5 3 3 6-6.5"/></svg></span><span>Use Stop in a tab to pause control</span></li>
<li><span class="lc-feature-icon" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m3.5 8.5 3 3 6-6.5"/></svg></span><span>Enable in one Chrome profile, no open ports</span></li>
</ul>
<section class="lc-panel" aria-label="Local CLI setup">
<p id="local-cli-checking" class="lc-checking">Checking for the Ventrilo Chrome extension…</p>
<div id="local-cli-install" hidden>
<p class="lc-panel-copy">Install the Ventrilo extension in this Chrome profile to enable Local CLI access.</p>
${installAction}
</div>
<div id="local-cli-controls" hidden>
<div class="cli-status"><span id="local-cli-badge" class="cli-badge" data-tone="off">Disabled</span></div>
<p id="local-cli-summary" class="lc-summary"></p>
<div class="actions lc-actions">
<button id="local-cli-enable" type="button" hidden>Enable Local CLI</button>
<button id="local-cli-resume" type="button" hidden>Resume Local CLI</button>
<button id="local-cli-disable" type="button" class="secondary" hidden>Disable Local CLI</button>
</div>
<div class="cli-cmd-wrap" id="local-cli-next" hidden>
<h2 id="local-cli-next-title"></h2>
<p id="local-cli-check-profile" class="lc-panel-copy">Look for a familiar tab before asking your agent to act.</p>
<div class="copy"><code id="local-cli-command"></code><span class="copy-wrap"><button type="button" class="secondary" command="--copy" commandfor="local-cli-command">Copy</button><span class="copy-tip" role="status"></span></span></div>
</div>
</div>
<p id="local-cli-feedback" class="cli-feedback" role="status"></p>
<p id="local-cli-error" class="cli-error" role="alert"></p>
<noscript><p class="lc-noscript">Enable JavaScript in Chrome to manage Local CLI access.</p></noscript>
</section>
<footer class="lc-footer">Open-source (Apache-2.0) &middot; <a href="https://github.com/Ventrilo-ai/ventrilo-browser-control" target="_blank" rel="noopener">GitHub</a> &middot; <a href="/signin">Cloud sign in</a></footer>
</div></main></div></body></html>`;
}

export const localCliPageHeaders: HeadersInit = {
  ...browserUninstallPageHeaders,
  'X-Frame-Options': 'DENY',
};

type SetupApp = 'Claude' | 'ChatGPT' | 'Claude Code' | 'Codex';

const appMarks: Readonly<Record<SetupApp, string>> = {
  Claude: '<img src="/assets/mark-claude.svg" alt="">',
  ChatGPT: '<img src="/assets/sign-in-openai-blossom.svg" alt="">',
  'Claude Code': '<img src="/assets/mark-claude.svg" alt="">',
  Codex: '<img src="/assets/sign-in-openai-blossom.svg" alt="">',
};

interface GuideStep {
  readonly label: string;
  readonly title: string;
  readonly lead: string;
  /** Trusted markup, one numbered instruction each. */
  readonly instructions: readonly string[];
  /** Trusted markup for the link that opens the app; other steps show Next. */
  readonly open?: string;
  /** Optional app screenshot served from `/assets/guide-<name>.jpg`. */
  readonly image?: {
    readonly name: string;
    readonly alt: string;
    readonly width: number;
    readonly height: number;
  };
}

function cliServerName(mcpUrl: string): string {
  const host = URL.parse(mcpUrl)?.hostname.toLowerCase() ?? '';
  const match = /^mcp-([a-z0-9-]+)\.ventrilo\.ai$/u.exec(host);
  return match?.[1] === undefined ? 'ventrilo' : `ventrilo-${match[1]}`;
}

function copyField(id: string, value: string, label: string): string {
  return `<div class="copy"><code id="${id}">${escape(value)}</code><button type="button" class="icon" data-copy="${id}" aria-label="${escape(label)}"></button></div>`;
}

/** Choosing the app and route are steps 1–2 for every guide, so `setupScript` can switch in place. */
function guideRail(app: SetupApp, steps: readonly GuideStep[]): string {
  const items = [
    'Choose your AI app',
    'Choose setup',
    ...steps.map(({ label }) => label),
  ]
    .map(
      (label, index) =>
        `<li${index === 0 ? ' aria-current="step"' : ''}><button type="button">${escape(label)}</button></li>`,
    )
    .join('');
  return `<ol role="list" data-app="${app}"${app === 'Claude' ? '' : ' hidden'}>${items}</ol>`;
}

function guideSteps(app: SetupApp, steps: readonly GuideStep[]): string {
  return steps
    .map(({ title, lead, instructions, open, image }, index) => {
      const last = index === steps.length - 1;
      const next = last
        ? '<button type="button" class="finish">Finish setup</button>'
        : '<button type="button" class="next">Next</button>';
      const shot =
        image === undefined
          ? ''
          : `\n<img src="/assets/guide-${image.name}.jpg" alt="${escape(image.alt)}" width="${String(image.width)}" height="${String(image.height)}">`;
      return `<section class="step${image === undefined ? ' single' : ''}" data-app="${app}" data-step="${String(index + 2)}" hidden><div><div>${last ? '<p class="eyebrow">Final step</p>' : ''}<h1 tabindex="-1">${escape(title)}</h1><p class="lead">${escape(lead)}</p></div>
<ol role="list">${instructions.map((item) => `<li>${item}</li>`).join('')}</ol>
<div class="actions"><button type="button" class="ghost back">Back</button>${open ?? next}</div>${last ? '<p class="finish-status" role="status"></p>' : ''}</div>${shot}</section>`;
    })
    .join('\n');
}

function cliInstallHint(options: {
  readonly cliName: string;
  readonly webName: string;
  readonly copyId: string;
  readonly command: string;
  readonly altNote: string;
}): string {
  return `<details class="install-hint"><summary>Don’t have ${escape(options.cliName)} installed?</summary><div class="install-hint-body"><p>Install ${escape(options.cliName)} first, then run the command above:</p>${copyField(options.copyId, options.command, `Copy ${options.cliName} install command`)}<p>${options.altNote}</p><button type="button" class="link switch-web">Use ${escape(options.webName)} on the web instead</button></div></details>`;
}

function claudeCodeGuide(links: SetupLinks): readonly GuideStep[] {
  const name = cliServerName(links.mcp);
  const command = `claude mcp add --transport http --scope user ${name} ${links.mcp} && claude mcp login ${name}`;
  const install = cliInstallHint({
    cliName: 'Claude Code',
    webName: 'Claude',
    copyId: 'claude-code-install-cmd',
    command: 'curl -fsSL https://claude.ai/install.sh | bash',
    altNote:
      'macOS / Linux. On Windows PowerShell run <code>irm https://claude.ai/install.ps1 | iex</code>, or with Homebrew run <code>brew install --cask claude-code</code>.',
  });
  return [
    {
      label: 'Run command and approve',
      title: 'Run one command in your terminal',
      lead: 'Paste this into your terminal. Chrome opens right away to approve Ventrilo—and every run streams live in your Monitor.',
      instructions: [
        `<span><strong>Run in Terminal:</strong> adds Ventrilo and starts sign-in.</span>${copyField('claude-code-cmd', command, 'Copy Claude Code command')}${install}`,
        'In the Ventrilo tab that opens, click “Connect”.',
        'Come back to this tab—it updates automatically—or click “Finish setup”.',
      ],
    },
  ];
}

function codexGuide(links: SetupLinks): readonly GuideStep[] {
  const name = cliServerName(links.mcp);
  const command = `codex mcp add ${name} --url ${links.mcp}`;
  const install = cliInstallHint({
    cliName: 'Codex',
    webName: 'ChatGPT',
    copyId: 'codex-install-cmd',
    command: 'npm install -g @openai/codex',
    altNote: `Or on macOS with Homebrew: <code>brew install --cask codex</code>. On older Codex versions, run <code>codex mcp login ${escape(name)}</code> if Chrome doesn’t open automatically.`,
  });
  return [
    {
      label: 'Run command and approve',
      title: 'Run one command in your terminal',
      lead: 'Paste this into your terminal. Chrome opens right away to approve Ventrilo—and every run streams live in your Monitor.',
      instructions: [
        `<span><strong>Run in Terminal:</strong> adds Ventrilo and starts sign-in.</span>${copyField('codex-cmd', command, 'Copy Codex command')}${install}`,
        'In the Ventrilo tab that opens, click “Connect”.',
        'Come back to this tab—it updates automatically—or click “Finish setup”.',
      ],
    },
  ];
}

function claudeGuide(links: SetupLinks): readonly GuideStep[] {
  const dialog = {
    name: 'claude-continue',
    alt: 'Claude’s Add custom connector dialog with the server URL marked.',
    width: 603,
    height: 350,
  };
  return [
    {
      label: 'Sign in and open Claude',
      title: 'Open Claude and add Ventrilo',
      lead: 'Sign in to Claude first if you haven’t already. The button fills in Ventrilo’s details for you.',
      instructions: [
        'Sign in to Claude at claude.ai, if you haven’t already.',
        'Click “Add to Claude” below. Claude opens in a new tab.',
      ],
      open: `<a class="button" href="${escape(links.claude)}" target="_blank" rel="noopener">Add to Claude <span aria-hidden="true">↗</span></a>`,
      image: dialog,
    },
    {
      label: 'Check the URL',
      title: 'Check the URL, then click “Continue”',
      lead: 'Claude’s dialog already has the Ventrilo address.',
      instructions: [
        `<span><strong>Server URL:</strong> check that it matches the one below.</span>${copyField('claude-mcp-url', links.mcp, 'Copy server URL')}`,
        'Click “Continue”.',
      ],
      image: dialog,
    },
    {
      label: 'Add the connector',
      title: 'Check the details, then click “Add”',
      lead: 'Claude shows one more screen before it adds Ventrilo.',
      instructions: ['Keep the details Claude filled in.', 'Click “Add”.'],
      image: {
        name: 'claude-add',
        alt: 'The second screen of Claude’s Add custom connector dialog with the Add button marked.',
        width: 616,
        height: 384,
      },
    },
    {
      label: 'Connect and approve',
      title: 'Click “Connect”, then approve in Ventrilo',
      lead: 'Claude now lists Ventrilo, but it isn’t connected yet.',
      instructions: [
        'Click “Connect” on Claude’s Ventrilo page.',
        'In the Ventrilo tab that opens, click “Connect”.',
        'Come back to this tab and click “Finish setup”.',
      ],
      image: {
        name: 'claude-connect',
        alt: 'Ventrilo’s page in Claude, showing Not connected and the Connect button marked.',
        width: 616,
        height: 289,
      },
    },
  ];
}

function chatgptGuide(links: SetupLinks): readonly GuideStep[] {
  return [
    {
      label: 'Sign in and open Plugins',
      title: 'Open ChatGPT and go to Plugins',
      lead: 'Sign in to ChatGPT first if you haven’t already, then open the Plugins page.',
      instructions: [
        'Sign in to ChatGPT at chatgpt.com, if you haven’t already.',
        'Click “Open ChatGPT Plugins” below. Plugins opens in a new tab, and we copy the server URL for you.',
      ],
      // ChatGPT can't be pre-filled, so opening it also copies the server URL.
      open: `<a class="button" href="${escape(links.chatgpt)}" target="_blank" rel="noopener" data-copy-on-open="mcp-url">Open ChatGPT Plugins <span aria-hidden="true">↗</span></a>`,
      image: {
        name: 'chatgpt-open',
        alt: 'ChatGPT’s Plugins page with Plugins marked in the sidebar.',
        width: 520,
        height: 336,
      },
    },
    {
      label: 'Add a custom MCP server',
      title: 'Choose “Add custom MCP server”',
      lead: 'Ventrilo isn’t in ChatGPT’s plugin list, so you add it yourself.',
      instructions: [
        'Click “Add” in the top right of the Plugins page.',
        'Click “Add custom MCP server” in the menu.',
        'When the form opens, come back here and click “Next”.',
      ],
      image: {
        name: 'chatgpt-add',
        alt: 'ChatGPT’s Add menu open, with Add custom MCP server marked.',
        width: 517,
        height: 336,
      },
    },
    {
      label: 'Fill in the form and create',
      title: 'Fill in the form, then click “Create as a plugin”',
      lead: 'Do these in order in ChatGPT’s form.',
      instructions: [
        '<span><strong>Name:</strong> type “Ventrilo”.</span>',
        `<span><strong>Server URL:</strong> copy the URL below and paste it in.</span>${copyField('mcp-url', links.mcp, 'Copy server URL')}`,
        '<span><strong>Authentication:</strong> select “OAuth”.</span>',
        'Tick “I understand and want to continue”.',
        'Click “Create as a plugin”.',
      ],
      image: {
        name: 'chatgpt-form',
        alt: 'ChatGPT’s Add custom MCP server form with the name, server URL, OAuth, the acknowledgment checkbox and Create as a plugin marked.',
        width: 478,
        height: 724,
      },
    },
    {
      label: 'Connect and approve',
      title: 'Click “Continue to Ventrilo”, then approve',
      lead: 'ChatGPT shows Ventrilo with a plain grey icon. That’s the right one.',
      instructions: [
        'Click “Continue to Ventrilo” on the Ventrilo plugin page.',
        'In the Ventrilo tab that opens, click “Connect”.',
        'Come back to this tab and click “Finish setup”.',
      ],
      image: {
        name: 'chatgpt-continue',
        alt: 'ChatGPT’s Ventrilo dialog with the Continue to Ventrilo button marked.',
        width: 344,
        height: 248,
      },
    },
  ];
}

/**
 * Replaces the steps once a new app has used its access. `redirectHost` is the
 * verified host that received the grant; null covers every other app.
 */
function connectedPanel(
  app: SetupApp | null,
  redirectHost: string | null,
): string {
  const slug = app?.toLowerCase().replace(/\s+/gu, '-') ?? 'other';
  const id = `connected-${slug}`;
  const name = app ?? 'Your AI app';
  const startUrl = app === null ? undefined : appStartUrls[app];
  const prompts = starterPrompts
    .map((prompt, index) =>
      copyField(
        `${id}-${String(index)}`,
        prompt,
        `Copy prompt ${String(index + 1)}`,
      ),
    )
    .join('');
  return `<section class="connected" data-connected="${redirectHost ?? ''}"${app === null ? '' : ` data-app="${app}"`} aria-labelledby="${id}" hidden>
${app === null ? '' : `<div class="connected-art" aria-hidden="true"><span>${appMarks[app]}</span><i></i><img src="/assets/mark-ventrilo.svg" alt="" width="56" height="56"></div>`}
<div><h1 id="${id}" tabindex="-1">Ventrilo is connected${app === null ? '' : ` to ${app}`}</h1>
<p>${name} can now see and use pages in this browser when you ask it to. You can close this tab.</p></div>
<div><h2>Try one in ${app ?? 'your AI app'}:</h2>${prompts}</div>
<div class="actions"><a class="button${startUrl === undefined ? '' : ' secondary'}" href="/monitor/">Open Monitor</a>${startUrl === undefined ? '' : `<a class="button" href="${startUrl}" target="_blank" rel="noopener">Start in ${name} <span aria-hidden="true">↗</span></a>`}</div>
<p class="note">Signing out of this page doesn’t disconnect ${app ?? 'your AI app'}. It stays connected to this browser.</p></section>`;
}

function localAppsSection(mcpUrl: string, hidden: boolean): string {
  return `<section id="setup-apps" aria-labelledby="setup-apps-title"${hidden ? ' hidden' : ''}><div class="apps-head"><h1 id="setup-apps-title" tabindex="-1">Connect a local AI app</h1><a href="/monitor/">Open Monitor</a></div>
<p>Add this URL to an MCP client on this computer, then approve the app in this Chrome profile.</p>
${copyField('mcp-url', mcpUrl, 'Copy server URL')}
<p>For a client that uses stdio, paste the JSON from <code>setup</code> instead. Web apps like claude.ai and chatgpt.com cannot reach this server.</p>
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
  const claude = claudeGuide(links);
  const chatgpt = chatgptGuide(links);
  const claudeCode = claudeCodeGuide(links);
  const codex = codexGuide(links);
  type SetupFamily = 'Claude' | 'ChatGPT';
  const switchTo = (family: SetupFamily) =>
    `<button type="button" data-family="${family}" aria-pressed="${String(family === 'Claude')}">${appMarks[family]}${family}</button>`;
  const familyChoice = (family: SetupFamily, text: string) =>
    `<label><input type="radio" name="setup-app" value="${family}"${family === 'Claude' ? ' checked' : ''}>${appMarks[family]}${family}<span>${text}</span></label>`;
  const routeStep = (options: {
    readonly family: SetupFamily;
    readonly webTitle: string;
    readonly webDuration: string;
    readonly webText: string;
    readonly cliTitle: string;
    readonly cliText: string;
  }) => {
    const group = `setup-route-${options.family.toLowerCase()}`;
    return `<section class="step choose" data-family="${options.family}" data-step="1" hidden><div><div><h1 tabindex="-1">How do you use ${options.family}?</h1><p class="lead">Pick your setup route. Both stream runs live to your Monitor.</p></div>
<div class="choices" role="radiogroup" aria-label="${options.family} setup route"><label><input type="radio" name="${group}" data-route value="web" checked>${appMarks[options.family]}${options.webTitle}<span>${options.webDuration}</span><span>${options.webText}</span></label><label><input type="radio" name="${group}" data-route value="cli">${appMarks[options.family]}${options.cliTitle}<span>~20 sec</span><span>${options.cliText}</span></label></div>
<div class="actions"><button type="button" class="ghost back">Back</button><button type="button" class="next"><span>Continue with <span class="app-name">${options.family}</span></span></button></div></div></section>`;
  };
  return page(
    'Set up Ventrilo',
    `<header class="bar"><span class="brand" role="img" aria-label="Ventrilo"></span>
<div class="switch" role="group" aria-label="AI app" hidden>${switchTo('Claude')}${switchTo('ChatGPT')}</div>
<div class="account">${email === null ? '' : `<span>Signed in as ${escape(email)}</span>`}${signOutForm(browser === undefined ? appSetupGuidesPath : undefined, true)}</div></header>
${browser === undefined ? '' : extensionStep(browser.install, true)}
<section id="setup-apps" aria-labelledby="setup-apps-title"${browser === undefined ? '' : ' hidden'}>
<div class="rail"><h2 id="setup-apps-title">Connect <span class="rail-name">Claude</span></h2>${guideRail('Claude', claude)}${guideRail('ChatGPT', chatgpt)}${guideRail('Claude Code', claudeCode)}${guideRail('Codex', codex)}
<div class="progress"><span role="status">Step 1 of ${String(claude.length + 2)}</span><i></i></div></div>
<div class="stage"><section class="step choose" data-step="0"><div><div><h1 tabindex="-1">Which AI app do you want to connect to your browser?</h1><p class="lead">Pick one to start. You can connect others later.</p></div>
<div class="choices" role="radiogroup" aria-label="AI app">${familyChoice('Claude', 'Claude on web & Desktop, or Claude Code.')}${familyChoice('ChatGPT', 'ChatGPT on web & Desktop, or Codex.')}</div>
<div class="actions"><button type="button" class="next"><span>Continue with <span class="family-name">Claude</span></span></button><a class="button ghost" href="/monitor/">Already connected? Open Monitor</a></div></div></section>
${routeStep({
  family: 'Claude',
  webTitle: 'Claude (Web & Desktop)',
  webDuration: '~1 min',
  webText:
    'Works in claude.ai, Claude Desktop, and Claude Code via custom connector.',
  cliTitle: 'Claude Code',
  cliText: 'One command for Claude Code only (doesn’t add to claude.ai chat).',
})}
${routeStep({
  family: 'ChatGPT',
  webTitle: 'ChatGPT (Web & Desktop)',
  webDuration: '~2 min',
  webText: 'Works in chatgpt.com and ChatGPT Desktop via custom MCP plugin.',
  cliTitle: 'Codex (CLI & app)',
  cliText: 'One command for Codex only (doesn’t add to chatgpt.com chat).',
})}
${guideSteps('Claude', claude)}
${guideSteps('ChatGPT', chatgpt)}
${guideSteps('Claude Code', claudeCode)}
${guideSteps('Codex', codex)}
${connectedPanel('Claude', 'claude.ai')}
${connectedPanel('ChatGPT', 'chatgpt.com')}
${connectedPanel('Claude Code', 'localhost')}
${connectedPanel('Codex', 'localhost')}
${connectedPanel(null, null)}</div></section>`,
    (browser === undefined ? '' : browser.meta + browserSetupScriptTag) +
      '<script type="module" src="/setup/page.js"></script>',
    'setup',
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
