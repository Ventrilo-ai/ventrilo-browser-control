import {
  appConnectionStatusPath,
  browserEnrollmentStatusPath,
} from '../monitor/index.ts';
import {
  isExtensionInstalled,
  identifyLocalBrowser,
  sendBrowserMessage,
} from './browser-identity.ts';
import { setupAccountHeader, setupAccountMeta } from './setup-account.ts';
import { appConnectionWaitMs } from './return-to.ts';

const detectionDurationMs = 10 * 60_000;
const loadedAt = Date.now();
// Only resume an OAuth request on this Worker. Fragments carry UI progress only.
const returnPath = new URLSearchParams(location.search).get('return');
const pendingClient = returnPath?.startsWith('/authorize?')
  ? new URL(returnPath, location.origin)
  : null;
const authorization =
  location.pathname === '/setup' &&
  pendingClient?.origin === location.origin &&
  pendingClient.pathname === '/authorize'
    ? pendingClient
    : null;
const accountStamp = document.querySelector<HTMLMetaElement>(
  `meta[name="${setupAccountMeta}"]`,
)?.content;

async function offerNextStep(probeUntil: number): Promise<void> {
  const installed = await isExtensionInstalled();
  const checking = document.getElementById('checking-extension');
  if (!installed) {
    if (checking) checking.hidden = true;
    document.getElementById('install')?.removeAttribute('hidden');
    document.getElementById('install-action')?.removeAttribute('hidden');
    if (Date.now() >= probeUntil)
      throw new Error('Extension detection reached its deadline.');
    setTimeout(start, 2_000, probeUntil);
    return;
  }
  document.getElementById('install')?.remove();
  const connect = document.getElementById('connect');
  if (connect instanceof HTMLButtonElement) {
    if (connect.form?.dataset['submitting'] === 'true') return;
    // The OAuth approval expires after ten minutes, independently of installation.
    if (Date.now() - loadedAt > 9 * 60_000) {
      location.reload();
      return;
    }
    if (location.hash !== '#review') {
      const setup = new URL('/setup', location.origin);
      setup.searchParams.set('return', location.pathname + location.search);
      location.replace(setup);
      return;
    }
    document.getElementById('install-action')?.remove();
    checking?.remove();
    document.getElementById('app-approval')?.removeAttribute('hidden');
    connect.hidden = false;
    connect.disabled = false;
    return;
  }
  if (accountStamp === undefined)
    throw new Error('The setup account is unavailable.');
  const browser = await identifyLocalBrowser();
  if (browser !== null) {
    const status = new URL(browserEnrollmentStatusPath, location.origin);
    status.searchParams.set('browser', browser);
    const response = await fetch(status, {
      headers: { [setupAccountHeader]: accountStamp },
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 204) {
      if (authorization) {
        authorization.hash = 'review';
        location.replace(authorization);
        return;
      }
      const guides = document.getElementById('setup-apps');
      if (guides === null)
        throw new Error('The app setup guide is unavailable.');
      document.getElementById('step-browser')?.remove();
      guides.hidden = false;
      guides.querySelector('h1')?.focus();
      return;
    }
    if (response.status !== 404)
      throw new Error(
        `Browser enrollment check failed (${String(response.status)}).`,
      );
  }
  const connectUrl = new URL('/connect-browser', location.origin);
  if (authorization)
    connectUrl.searchParams.set(
      'return',
      authorization.pathname + authorization.search,
    );
  location.replace(connectUrl);
}

function start(probeUntil = Date.now() + detectionDurationMs): void {
  void offerNextStep(probeUntil).catch((cause: unknown) => {
    document.getElementById('checking-extension')?.setAttribute('hidden', '');
    document.getElementById('extension-error')?.removeAttribute('hidden');
    console.warn(
      new Error('Could not check whether this browser is connected.', {
        cause,
      }),
    );
  });
}

async function continueToApp(link: HTMLAnchorElement): Promise<void> {
  const attempt = link.dataset['attempt'];
  const accountStamp = link.dataset['accountStamp'];
  if (attempt !== undefined && accountStamp !== undefined)
    await sendBrowserMessage({
      type: 'watch-app-connection',
      attempt,
      accountStamp,
    });
  location.replace(link.href);
}

async function waitForApp(
  status: HTMLElement,
  monitor: HTMLAnchorElement,
): Promise<void> {
  const target = new URL(appConnectionStatusPath, location.origin);
  target.search = location.search;
  const start = performance.now();
  const deadline = start + appConnectionWaitMs;
  for (;;) {
    const response = await fetch(target, {
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 204) {
      const heading = status.previousElementSibling;
      if (heading instanceof HTMLHeadingElement)
        heading.textContent = 'Connected';
      status.dataset['loading'] = '';
      status.textContent = 'Opening Monitor…';
      monitor.hidden = true;
      const result = await sendBrowserMessage({ type: 'open-monitor' });
      if (
        typeof result === 'object' &&
        result !== null &&
        'opened' in result &&
        result.opened === true
      )
        location.replace(monitor.href);
      else {
        delete status.dataset['loading'];
        monitor.hidden = false;
        status.textContent =
          'Your AI app is connected. Open Monitor to finish.';
      }
      return;
    }
    if (response.status !== 404)
      throw new Error(
        `AI app connection check failed (${String(response.status)}).`,
      );
    const now = performance.now();
    const remaining = deadline - now;
    if (remaining <= 0)
      throw new Error('AI app connection confirmation timed out.');
    const elapsed = now - start;
    let interval = 10_000;
    if (elapsed < 3_000) interval = 250;
    else if (elapsed < 10_000) interval = 1_000;
    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(remaining, interval)),
    );
  }
}

// One submission only: the approval is single-use and the return to the app can take a moment.
const consentForm = document.getElementById('oauth-consent');
if (consentForm instanceof HTMLFormElement) {
  // Module-local guard avoids colliding with an older page's inline submitOnce
  // listener during rolling deploys, while dataset.submitting still notifies offerNextStep.
  let submitting = false;
  consentForm.addEventListener('submit', (event) => {
    if (submitting) {
      event.preventDefault();
      return;
    }
    submitting = true;
    consentForm.dataset['submitting'] = 'true';
    setTimeout(() => {
      for (const button of consentForm.querySelectorAll('button'))
        button.disabled = true;
      if (
        event.submitter instanceof HTMLButtonElement &&
        event.submitter.value === 'approve'
      )
        event.submitter.textContent = 'Connecting…';
    });
  });
}

const callback = document.getElementById('app-callback');
const appConnection = document.getElementById('app-connection');
const monitor = document.getElementById('app-connection-monitor');
if (callback instanceof HTMLAnchorElement) {
  void continueToApp(callback);
} else if (appConnection !== null && monitor instanceof HTMLAnchorElement) {
  void waitForApp(appConnection, monitor).catch((cause: unknown) => {
    appConnection.textContent =
      'Could not confirm the AI app connection. Check it in your AI app.';
    console.warn(new Error('AI app connection was not confirmed.', { cause }));
  });
} else {
  start();
}
