import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { before, after, it } from 'node:test';
import {
  chromium,
  type BrowserContext,
  type Page,
  type Worker,
} from 'playwright';
import type { Client } from '@modelcontextprotocol/client';
import { browserListPath } from '../../src/browser-bridge/index.ts';
import {
  connectedAppsPath,
  activityControlQuery,
  activityControlVersion,
  browserMetadataQuery,
  browserMetadataVersion,
  browserRenamePath,
  browserRenameResultSchema,
  monitorActivityInteractionPath,
  monitorBrowserSchema,
  monitorRequestGenerationQuery,
} from '../../src/monitor/index.ts';
import { testIdToken } from '../sign-in/test-certificate.ts';
import { verifyFileAttachment } from './attachment.ts';
import { startClient, firstRead, callback } from './client.ts';
import { localWorker, origin, project } from './worker.ts';

const guideTitle = 'Which AI app do you want to connect to your browser?';
const local = localWorker();
before(async () => {
  await local.ready();
});
after(async () => {
  await local.close();
});

void it('captures installation analytics at the account bridge transitions', async () => {
  const response = await fetch(origin + '/fixture/installation-analytics');
  assert.equal(response.status, 204, await response.text());
});

// Stub only the external identity provider UI and key issuer. Ventrilo verifies the
// signed identity and handles Terms, sessions and browser enrollment normally.
async function firebaseIdentity(
  context: BrowserContext,
  provider: 'Google' | 'ChatGPT',
): Promise<string> {
  const providerId = provider === 'Google' ? 'google.com' : 'oidc.openai';
  const account = randomUUID();
  const token = await testIdToken(
    project,
    account,
    {
      auth_time: Math.floor(Date.now() / 1000),
      firebase: { sign_in_provider: providerId },
    },
    'onboarding',
  );
  await context.route(
    'https://www.gstatic.com/firebasejs/**/firebase-*.js',
    (route) => {
      const app = new URL(route.request().url()).pathname.endsWith(
        '/firebase-app.js',
      );
      return route.fulfill({
        contentType: 'application/javascript',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: app
          ? 'export function initializeApp() {}'
          : `export const inMemoryPersistence = {}, popupRedirectResolver = {};
             export function initializeAuth() {}
             export class GoogleAuthProvider {
               providerId = 'google.com';
               setCustomParameters() {}
             }
             export class OAuthProvider {
               scopes = new Set();
               constructor(providerId) { this.providerId = providerId; }
               addScope(scope) { this.scopes.add(scope); }
             }
             export async function signInWithPopup(auth, provider) {
               if (provider.providerId !== ${JSON.stringify(providerId)})
                 throw new Error('Unexpected Firebase sign-in provider: ' + provider.providerId);
               if (provider instanceof OAuthProvider && !(provider.scopes.has('email') && provider.scopes.has('profile')))
                 throw new Error('Missing ChatGPT sign-in scopes');
               return {user: {getIdToken: async () => ${JSON.stringify(token)}}};
             }`,
      });
    },
  );
  return account;
}

async function verifyToolUsage(fixture: URL, legacy: boolean): Promise<void> {
  const app = z.object({
    product: z.literal('ventrilo_mcp'),
    app_name: z.literal('Onboarding test'),
    app_domain: z.null(),
    app_connection_key: z.hash('sha256'),
  });
  const events = z.array(
    z.discriminatedUnion('event', [
      z.object({ event: z.literal('mcp_app_connected'), properties: app }),
      z.object({ event: z.literal('mcp_client_connected'), properties: app }),
      z.object({
        event: z.literal('mcp_tool_called'),
        properties: app.extend({ activity_key: z.hash('sha256').nullable() }),
      }),
    ]),
  );
  for (let attempt = 0; attempt < 20; attempt++) {
    const response = await fetch(fixture);
    assert.equal(response.status, 200);
    const captured = events.parse(await response.json());
    const seen = captured.find((event) => event.event === 'mcp_tool_called');
    const connected = captured.find(
      (event) => event.event === 'mcp_app_connected',
    );
    const daily = captured.filter(
      (event) => event.event === 'mcp_client_connected',
    );
    if (seen !== undefined && connected !== undefined && daily.length > 0) {
      assert.equal(seen.properties.activity_key === null, legacy);
      assert.equal(
        seen.properties.app_connection_key,
        connected.properties.app_connection_key,
      );
      assert.deepEqual(
        daily.map(({ properties }) => properties),
        [connected.properties],
      );
      return;
    }
    await delay(50);
  }
  assert.fail(
    'The successful MCP page read did not reach the fixture analytics sink.',
  );
}

async function verifyDiscoveryNames(
  context: BrowserContext,
  extension: Worker,
  client: Client,
  target: { activity_id: string; browser: string },
): Promise<void> {
  const email = 'profile@example.test';
  const status = new URL(browserListPath, origin);
  status.searchParams.set('browser', target.browser);
  assert.equal(
    await extension.evaluate(
      async ({ url, email }) => {
        const response = await fetch(url, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email }),
        });
        return response.status;
      },
      { url: status.href, email },
    ),
    200,
  );

  const monitor = await context.newPage();
  try {
    await monitor.goto(origin + '/monitor/');
    const query = new URLSearchParams({
      [activityControlQuery]: activityControlVersion,
      [browserMetadataQuery]: browserMetadataVersion,
    });
    const snapshot = z
      .object({ generation: z.uuid(), browsers: z.array(monitorBrowserSchema) })
      .parse(
        await monitor.evaluate(async (url) => {
          const value: unknown = await (await fetch(url)).json();
          return value;
        }, `/monitor/state?${query}`),
      );
    const browser = snapshot.browsers.find(({ id }) => id === target.browser);
    assert.ok(browser);
    assert.equal(browser.naming.defaultName, email);
    assert.equal(browser.naming.nickname, null);
    query.set(monitorRequestGenerationQuery, snapshot.generation);
    let revision = browser.naming.revision;
    const fallback = `Chrome · ${target.browser.slice(0, 8)}`;
    for (const [nickname, expectedName] of [
      [null, fallback],
      [`${email} `, fallback],
      ['Fixture laptop', 'Fixture laptop'],
    ] as const) {
      if (nickname !== null) {
        const renamed = browserRenameResultSchema.parse(
          await monitor.evaluate(
            async ({ url, body }) => {
              const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body,
              });
              const value: unknown = await response.json();
              return value;
            },
            {
              url: `${browserRenamePath}?${query}`,
              body: JSON.stringify({
                browser: target.browser,
                nickname,
                revision,
              }),
            },
          ),
        );
        assert.equal(renamed.status, 'saved');
        assert.equal(renamed.browser.naming.nickname, nickname.trim());
        revision = renamed.browser.naming.revision;
      }
      const result = await client.callTool({
        name: 'browsers',
        arguments: {},
      });
      assert.ok(!result.isError);
      const receipt = z
        .object({ type: z.literal('text'), text: z.string() })
        .parse(result.content[0]);
      const catalog = z
        .object({
          browsers: z.tuple([
            z.object({ browser: z.uuid(), name: z.string() }),
          ]),
        })
        .parse(JSON.parse(receipt.text));
      assert.deepEqual(catalog.browsers, [
        { browser: target.browser, name: expectedName },
      ]);
    }
  } finally {
    await monitor.close();
  }
}

async function verifyChatLinkActions(context: BrowserContext): Promise<void> {
  const monitor = await context.newPage();
  await monitor.goto(origin + '/monitor/');
  const menu = monitor
    .getByRole('button', {
      name: /Actions for Read the onboarding test tab/u,
    })
    .first();
  const field = monitor.getByRole('textbox', { name: 'Chat link' });
  const destination = 'https://example.org/fixture-chat';
  await context.route(destination, (route) =>
    route.fulfill({ body: 'Chat fixture' }),
  );
  const reports: unknown[] = [];
  monitor.on('request', (request) => {
    if (new URL(request.url()).pathname === '/monitor/chat-link-interaction')
      reports.push(JSON.parse(request.postData() ?? 'null'));
  });
  await menu.click();
  await monitor.getByRole('button', { name: /Add chat link/u }).click();
  await field.fill(destination);
  await monitor.getByRole('button', { name: 'Save', exact: true }).click();
  await field.waitFor({ state: 'hidden' });
  await menu.click();
  await monitor.getByRole('button', { name: /Change chat link/u }).click();
  // Use the disposable runner's native clipboard, including Chrome's insertion event.
  await field.press('Control+a');
  await field.press('Control+c');
  await field.press('Control+v');
  await monitor.getByRole('button', { name: 'Cancel', exact: true }).click();
  await monitor.keyboard.press('Escape');
  const opened = context.waitForEvent('page');
  await monitor
    .getByRole('link', {
      name: /^Open chat for Read the onboarding test tab/u,
    })
    .first()
    .click();
  const chatPage = await opened;
  await chatPage.waitForURL(destination);
  assert.deepEqual(
    reports,
    [
      'add_link_clicked',
      'change_link_clicked',
      'link_pasted',
      'open_chat_clicked',
    ].map((action) => ({ action })),
  );
  await chatPage.close();
  await monitor.close();
}

async function verifyActivityInteractions(
  context: BrowserContext,
  client: Client,
  browser: string,
  fixtureUrl: string,
): Promise<void> {
  const task = 'Watch a quiet activity';
  const registration = await client.callTool({
    name: 'connect',
    arguments: { agent: 'Codex', task },
  });
  assert.ok(!registration.isError, JSON.stringify(registration.content));
  const receipt = registration.content.find((item) => item.type === 'text');
  assert.ok(receipt);
  const { activity_id } = z
    .object({ activity_id: z.uuid() })
    .parse(JSON.parse(receipt.text));
  const listed = await client.callTool({
    name: 'tabs',
    arguments: { browser },
  });
  const listing = listed.content.find((item) => item.type === 'text');
  assert.ok(listing);
  const { tabs } = z
    .object({ tabs: z.array(z.object({ tab: z.number(), url: z.string() })) })
    .parse(JSON.parse(listing.text));
  const fixtureTab = tabs.find((item) => item.url === fixtureUrl);
  assert.ok(fixtureTab);
  const { tab } = fixtureTab;

  const monitor = await context.newPage();
  try {
    const reports: unknown[] = [];
    const isReport = (url: string): boolean =>
      new URL(url).pathname === monitorActivityInteractionPath;
    monitor.on('request', (request) => {
      if (isReport(request.url()))
        reports.push(JSON.parse(request.postData() ?? 'null'));
    });
    await monitor.goto(origin + '/monitor/');
    const open = monitor.getByRole('button', { name: task, exact: true });
    await open.waitFor();
    assert.deepEqual(reports, []);
    const [viewed] = await Promise.all([
      monitor.waitForResponse((response) => isReport(response.url())),
      open.click(),
    ]);
    assert.equal(viewed.status(), 200);
    const steps = monitor.getByRole('slider', { name: 'Task steps' });
    assert.equal(await steps.getAttribute('max'), '0');
    assert.deepEqual(reports, [{ action: 'viewed' }]);

    async function recordStep(caption_title: string): Promise<void> {
      const result = await client.callTool({
        name: 'see_page',
        arguments: { activity_id, browser, tab, caption_title },
      });
      assert.ok(!result.isError, JSON.stringify(result.content));
    }
    await recordStep('First fixture step');
    await recordStep('Second fixture step');
    await monitor.locator('input[aria-label="Task steps"][max="1"]').waitFor();
    await monitor.getByRole('button', { name: 'Pause', exact: true }).click();
    await monitor
      .getByRole('button', { name: 'Settings', exact: true })
      .click();
    const settings = monitor.getByRole('heading', { name: 'Settings' });
    await settings.press('ArrowLeft');
    await settings.press('Escape');
    await recordStep('Third fixture step');
    await monitor.locator('input[aria-label="Task steps"][max="2"]').waitFor();
    assert.equal(await steps.inputValue(), '1');
    assert.deepEqual(reports, [{ action: 'viewed' }]);

    // This visit already intersected. Its review must still be sent when a
    // later viewport observation cannot complete before leaving Watch.
    await monitor.evaluate(() => {
      const watch = document.querySelector('main.watch');
      if (watch === null) throw new Error('Watch is not open.');
      window.IntersectionObserver = class extends IntersectionObserver {
        override observe(target: Element): void {
          if (target !== watch) super.observe(target);
        }
      };
    });
    const pausedStep = monitor
      .getByRole('region', { name: 'Activity' })
      .getByRole('button', { name: /^Second fixture step/u });
    const [reviewed] = await Promise.all([
      monitor.waitForResponse((response) => isReport(response.url())),
      (async () => {
        await pausedStep.click();
        await steps.press('ArrowRight');
        await steps.press('ArrowLeft');
        await monitor
          .getByRole('button', { name: 'All tasks', exact: true })
          .click();
      })(),
    ]);
    assert.equal(reviewed.status(), 200);
    const [reopened] = await Promise.all([
      monitor.waitForResponse((response) => isReport(response.url())),
      open.click(),
    ]);
    assert.equal(reopened.status(), 200);
    assert.deepEqual(reports, [
      { action: 'viewed' },
      { action: 'history_reviewed' },
      { action: 'viewed' },
    ]);
  } finally {
    await monitor.close();
  }
}

async function expectMonitorFocus(
  activeTab: () => Promise<string | undefined>,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  let active: string | undefined;
  do {
    active = await activeTab();
    if (
      active !== undefined &&
      new URL(active).pathname === '/monitor/' &&
      new URL(active).origin === origin
    )
      return;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail(
    `Expected the active tab to be Monitor, got ${active ?? 'no tab'}`,
  );
}

async function verifyReturningAppFocusesMonitor(
  context: BrowserContext,
  endpoint: URL,
  activeTab: () => Promise<string | undefined>,
): Promise<void> {
  const existingPages = new Set(context.pages());
  const second = await startClient(endpoint);
  const page = await context.newPage();
  let secondClient: Client | undefined;
  try {
    await page.goto(second.authorization.href);
    await page
      .getByRole('heading', { name: 'Add Ventrilo to Onboarding test' })
      .waitFor();
    assert.equal(
      await page.locator('input[name="finish"][value="monitor"]').count(),
      1,
    );
    const approval = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/authorize',
    );
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    assert.equal((await approval).status(), 200);
    await page.waitForURL((u) => u.origin + u.pathname === callback);
    assert.equal(
      await activeTab(),
      page.url(),
      'Monitor waits for token exchange on returning app authorization',
    );
    secondClient = await second.finish(new URL(page.url()));
    await expectMonitorFocus(activeTab);
  } finally {
    await secondClient?.close();
    for (const opened of context.pages()) {
      if (!existingPages.has(opened) && !opened.isClosed())
        await opened.close();
    }
  }
}

async function verifyRevokedConnections(page: Page): Promise<void> {
  await page.goto(new URL('/monitor/?settings=browsers', origin).href);
  const rows = page
    .getByRole('list', { name: 'Connected app connections' })
    .getByRole('listitem');
  await rows.nth(1).waitFor();
  assert.equal(await rows.count(), 2);
  for (const remaining of [1, 0]) {
    await rows
      .first()
      .getByRole('button', { name: /^Revoke access for /u })
      .click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Revoke access', exact: true })
      .click();
    await rows.nth(remaining).waitFor({ state: 'detached' });
    assert.equal(await rows.count(), remaining);
  }
  await page.reload();
  await page
    .getByText('No AI apps are connected to this account.', { exact: true })
    .waitFor();
  assert.equal(await rows.count(), 0);
}

async function observeDelayedConnection(
  monitor: Page,
): Promise<() => Promise<void>> {
  let documentLoads = 0;
  let setupReads = 0;
  let changes = 0;
  monitor.on('domcontentloaded', () => {
    documentLoads++;
  });
  monitor.on('request', (request) => {
    if (new URL(request.url()).pathname === connectedAppsPath) setupReads++;
  });
  monitor.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname === '/monitor/live') {
      socket.on('framereceived', ({ payload }) => {
        if (payload === '{"type":"changed"}') changes++;
      });
    }
  });
  await monitor.goto(origin + '/monitor/');
  await monitor.getByText('2 of 3 done', { exact: true }).waitFor();
  const initialReads = setupReads;
  await delay(40_000);
  assert.equal(setupReads, initialReads);
  assert.ok(
    await monitor.getByRole('link', { name: 'Connect AI app' }).isVisible(),
  );
  const changesBeforeExchange = changes;
  return async () => {
    await monitor
      .getByRole('heading', { name: 'Ventrilo is connected', exact: true })
      .waitFor();
    assert.ok(changes > changesBeforeExchange);
    assert.ok(setupReads > initialReads);
    assert.equal(documentLoads, 1);
    await monitor.close();
  };
}

const termsNotice =
  'By clicking Continue with Google or Continue with ChatGPT, you agree to our Terms of Use and acknowledge our Privacy Policy.';

for (const [order, provider] of [
  ['extension', 'Google'],
  ['connector', 'Google'],
  ['connector', 'ChatGPT'],
] as const) {
  void it(
    `${order} first with ${provider} reads a fresh tab without reconnecting`,
    { timeout: provider === 'ChatGPT' ? 135000 : 90000 },
    async (t) => {
      const context = await chromium.launchPersistentContext('', {
        channel: 'chromium',
        headless: true,
        ...(process.env['CHROME_PATH']
          ? { executablePath: process.env['CHROME_PATH'] }
          : {}),
        ignoreDefaultArgs: ['--disable-extensions'],
        args: [
          '--host-resolver-rules=MAP ' +
            new URL(origin).hostname +
            ' 127.0.0.1',
          '--no-proxy-server',
          '--enable-unsafe-extension-debugging',
          '--enable-extensions',
          '--ignore-certificate-errors-spki-list=' + local.spki,
        ],
      });
      await context.tracing.start({ screenshots: true, snapshots: true });
      t.after(async () => {
        try {
          await mkdir('output/onboarding', { recursive: true });
          await context.tracing.stop({
            path: `output/onboarding/${order}-${provider}.zip`,
          });
        } finally {
          await context.close();
        }
      });
      context.setDefaultTimeout(15000);
      const browser = context.browser();
      assert.ok(browser);
      const cdp = await browser.newBrowserCDPSession();
      const install = () =>
        cdp.send('Extensions.loadUnpacked', {
          path: path.resolve('dist/onboarding/extension'),
        });
      const account = await firebaseIdentity(context, provider);
      await context.route(callback + '*', (route) =>
        route.fulfill({ body: 'Approved' }),
      );
      const url = 'https://example.com/ventrilo-onboarding-test';
      const marker = 'Test tab reads ' + randomUUID();
      await context.route(url, (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<main>' + marker + '</main>',
        }),
      );
      const tab = await context.newPage();
      await tab.goto(url);
      const endpoint = new URL('/mcp', origin);
      let setup: Page | undefined;
      let page = context.pages()[0];
      assert.ok(page);
      if (order === 'extension') {
        const opened = context.waitForEvent('page');
        await install();
        page = await opened;
        const notice = page.locator('#terms-notice');
        await notice.waitFor();
        assert.equal(await page.getByRole('checkbox').count(), 0);
        assert.equal(await notice.textContent(), termsNotice);
        assert.equal(
          await page
            .getByRole('link', { name: 'Terms of Use' })
            .getAttribute('href'),
          'https://ventrilo.ai/terms-of-use',
        );
        assert.equal(
          await page
            .getByRole('link', { name: 'Privacy Policy' })
            .getAttribute('href'),
          'https://ventrilo.ai/privacy-policy',
        );
        await page
          .getByRole('button', {
            name: `Continue with ${provider}`,
            exact: true,
          })
          .click();
        const guide = page.getByRole('heading', { name: guideTitle });
        await page.waitForURL(origin + '/setup');
        await guide.waitFor();
        await page.reload();
        await guide.waitFor();
        assert.equal(page.url(), origin + '/setup');
        await page.getByRole('button', { name: 'Check the URL' }).click();
        assert.equal(
          await page
            .getByRole('img', {
              name: /^Claude’s Add custom connector dialog/u,
            })
            .getAttribute('src'),
          '/assets/guide-claude-continue.jpg',
        );
        const apps = page.getByRole('group', { name: 'AI app' });
        await apps.getByRole('button', { name: 'ChatGPT' }).click();
        await page
          .getByRole('button', { name: 'Sign in and open Plugins' })
          .click();
        assert.equal(
          await page
            .getByRole('link', { name: 'Open ChatGPT Plugins' })
            .getAttribute('href'),
          'https://chatgpt.com/plugins',
        );
        await page.getByRole('button', { name: 'Fill in the form' }).click();
        assert.equal(
          await page
            .getByRole('img', { name: /ChatGPT’s Add custom MCP server form/u })
            .getAttribute('src'),
          '/assets/guide-chatgpt-form.jpg',
        );
        await page.getByRole('button', { name: 'Choose your AI app' }).click();
        await page.getByRole('radio', { name: 'Claude' }).check();
        await page
          .getByRole('button', { name: 'Continue with Claude' })
          .click();
        const picker = page.getByRole('link', { name: 'Add to Claude' });
        const href = await picker.getAttribute('href');
        assert.ok(href);
        assert.equal(
          new URL(href).searchParams.get('connectorUrl'),
          endpoint.href,
        );
        // Hand the advertised URL to our SDK client in place of the hosted app.
        await context.route(href, (route) =>
          route.fulfill({ body: 'Test MCP client' }),
        );
        const handoff = context.waitForEvent('page');
        await picker.click();
        setup = page;
        page = await handoff;
      }
      const oauth = await startClient(endpoint);
      if (order === 'connector') {
        const popup = tab.waitForEvent('popup');
        await tab.evaluate(() => {
          window.open('about:blank', 'connector', 'popup');
        });
        page = await popup;
      }
      await page.goto(oauth.authorization.href);
      if (order === 'connector') {
        const notice = page.locator('#terms-notice');
        await notice.waitFor();
        assert.equal(await page.getByRole('checkbox').count(), 0);
        assert.equal(await notice.textContent(), termsNotice);
        await page
          .getByRole('button', { name: `Continue with ${provider}` })
          .click();
        await page
          .getByRole('heading', { name: 'Set up this browser' })
          .waitFor();
        await install();
        const connect = page.getByRole('button', {
          name: 'Connect this browser',
          exact: true,
        });
        await connect.waitFor();
        assert.equal(await page.getByRole('checkbox').count(), 0);
        assert.equal(await page.locator('#terms-notice').count(), 0);
        await connect.click();
      }
      await page
        .getByRole('heading', { name: 'Add Ventrilo to Onboarding test' })
        .waitFor();
      await page.getByRole('button', { name: 'Connect', exact: true }).click();
      await page.waitForURL((u) => u.origin + u.pathname === callback);
      const [extension] = context.serviceWorkers();
      assert.ok(extension);
      const activeTab = () =>
        extension.evaluate(async () => {
          const [active] = await chrome.tabs.query({
            active: true,
            lastFocusedWindow: true,
          });
          return active?.url;
        });
      assert.equal(
        await activeTab(),
        page.url(),
        'Monitor waits for token exchange',
      );
      const callbackUrl = new URL(page.url());
      if (order === 'connector') {
        const windowType = await extension.evaluate(async () => {
          const [active] = await chrome.tabs.query({
            active: true,
            lastFocusedWindow: true,
          });
          return active === undefined
            ? undefined
            : (await chrome.windows.get(active.windowId)).type;
        });
        assert.equal(
          windowType,
          'popup',
          'the app-first flow uses a real OAuth popup',
        );
        await page.close();
      }
      // A separate Monitor window cannot be navigated by the OAuth handoff.
      const observer =
        provider === 'ChatGPT'
          ? await browser.newContext({
              storageState: await context.storageState(),
            })
          : undefined;
      const monitor = await observer?.newPage();
      if (observer) t.after(() => observer.close());
      const verifyPush = monitor
        ? await observeDelayedConnection(monitor)
        : undefined;
      const connected = setup?.getByRole('heading', {
        name: 'Ventrilo is connected',
        exact: true,
      });
      if (setup && connected) {
        // Approved but not exchanged: returning to setup keeps the guide.
        const read = setup.waitForResponse(
          (response) => new URL(response.url()).pathname === connectedAppsPath,
        );
        await setup.evaluate(() => {
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await read;
        assert.equal(await connected.isVisible(), false);
        await setup
          .getByRole('button', { name: 'Connect and approve' })
          .click();
        await setup.getByRole('button', { name: 'Finish setup' }).click();
        await setup
          .getByText(/^Not connected yet\./u)
          .filter({ visible: true })
          .waitFor();
        assert.equal(await connected.isVisible(), false);
      }
      const client = await oauth.finish(callbackUrl);
      t.after(() => client.close());
      await verifyPush?.();
      await expectMonitorFocus(activeTab);
      if (setup && connected) {
        await setup.bringToFront();
        await connected.waitFor();
        assert.equal(
          await setup.getByRole('button', { name: 'Finish setup' }).isVisible(),
          false,
        );
        await setup.close();
      }
      const landing = context
        .pages()
        .findLast((tab) => tab.url().startsWith(`${origin}/monitor/`));
      assert.ok(landing);
      await landing
        .getByRole('heading', { name: 'Your Browser Tasks' })
        .waitFor();
      const setupTool = await client.callTool({
        name: 'open_monitor',
        arguments: { open_in_browser: true },
      });
      const setupHref = z
        .object({ _meta: z.object({ openBrowserMonitor: z.url() }) })
        .parse(setupTool)._meta.openBrowserMonitor;
      const setupLink = new URL(setupHref);
      assert.equal(setupLink.pathname, '/monitor/');
      assert.equal(setupLink.searchParams.has('settings'), false);
      assert.ok(setupLink.searchParams.get('account_stamp'));
      assert.equal(
        landing.url(),
        setupLink.href,
        'OAuth and plugin setup use the same account-bound Monitor URL',
      );
      const wrongAccount = new URL(setupLink);
      wrongAccount.searchParams.set('account_stamp', 'different-account');
      const statuses = await landing.evaluate(
        async ({ right, wrong }) => [
          (await fetch(right)).status,
          (await fetch(wrong)).status,
        ],
        { right: setupLink.href, wrong: wrongAccount.href },
      );
      assert.deepEqual(
        statuses,
        [200, 409],
        'the setup link is bound to the authorized account',
      );
      await landing
        .getByRole('button', { name: 'Settings', exact: true })
        .click();
      await landing
        .getByRole('list', { name: 'Connected app connections' })
        .waitFor();
      const openedGuides = context.waitForEvent('page');
      await landing.getByRole('link', { name: 'Add an AI app' }).click();
      const guides = await openedGuides;
      await guides.waitForURL(new URL('/setup?view=apps', origin).href);
      await guides.getByRole('heading', { name: guideTitle }).waitFor();
      await guides.getByRole('link', { name: 'Open Monitor' }).click();
      await guides.waitForURL(new URL('/monitor/', origin).href);
      await guides.close();
      await landing
        .getByRole('button', { name: 'Monitor home', exact: true })
        .click();
      const usageFixture = new URL('/fixture/tool-usage', origin);
      usageFixture.searchParams.set('account', account);
      const legacyTracking = order === 'connector' && provider === 'Google';
      if (legacyTracking) {
        const legacy = await fetch(usageFixture, { method: 'POST' });
        assert.equal(legacy.status, 204);
      }
      const target = await firstRead(client, url, marker);
      await verifyToolUsage(usageFixture, legacyTracking);
      if (order === 'extension') {
        await t.test(
          'focuses Monitor after subsequent AI app authorizations complete token exchange',
          () => verifyReturningAppFocusesMonitor(context, endpoint, activeTab),
        );
        await t.test(
          'refreshes the saved browser nickname and hides the default profile email',
          () => verifyDiscoveryNames(context, extension, client, target),
        );
        await t.test(
          'records chat link actions with an isolated CI clipboard',
          {
            skip: process.env['GITHUB_ACTIONS'] !== 'true',
          },
          () => verifyChatLinkActions(context),
        );
        await t.test(
          'reports one visible view and one deliberate review per visit',
          () =>
            verifyActivityInteractions(context, client, target.browser, url),
        );
        await t.test('attaches through one exact native file input', () =>
          verifyFileAttachment(tab, client, target),
        );
        await t.test(
          'removes revoked connections from Settings across reloads',
          () => verifyRevokedConnections(landing),
        );
      }
      const events = await extension.evaluate(
        async () =>
          (
            await chrome.storage.session.get(
              'ventrilo-browser-connection-history',
            )
          )['ventrilo-browser-connection-history'],
      );
      assert.deepEqual(
        z
          .array(z.object({ event: z.string() }))
          .parse(events)
          .map((e) => e.event),
        ['attempt', 'accepted'],
        'Only one browser socket handshake through the first read',
      );
    },
  );
}

function scheduleExtensionReload(): void {
  setTimeout(() => {
    chrome.runtime.reload();
  }, 25);
}

void it(
  'local CLI onboarding stays on /local-cli, opens local-cli.html#enable, and recovers across extension reload',
  { timeout: 60000 },
  async (t) => {
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      headless: true,
      ...(process.env['CHROME_PATH']
        ? { executablePath: process.env['CHROME_PATH'] }
        : {}),
      ignoreDefaultArgs: ['--disable-extensions'],
      args: [
        '--host-resolver-rules=MAP ' + new URL(origin).hostname + ' 127.0.0.1',
        '--no-proxy-server',
        '--enable-unsafe-extension-debugging',
        '--enable-extensions',
        '--ignore-certificate-errors-spki-list=' + local.spki,
      ],
    });
    await context.tracing.start({ screenshots: true, snapshots: true });
    t.after(async () => {
      try {
        await mkdir('output/onboarding', { recursive: true });
        await context.tracing.stop({
          path: 'output/onboarding/local-cli.zip',
        });
      } finally {
        await context.close();
      }
    });
    context.setDefaultTimeout(15000);
    const browser = context.browser();
    assert.ok(browser);
    const cdp = await browser.newBrowserCDPSession();

    // 1. Open hosted /local-cli before installing the extension -> shows install prompt.
    //    Enable Developer mode on chrome://extensions first so Chrome allows an
    //    unpacked extension to stay enabled across chrome.runtime.reload() (matching
    //    Web Store extensions and real unpacked installs).
    const extensionsAdmin = await context.newPage();
    await extensionsAdmin.goto('chrome://extensions');
    await extensionsAdmin.locator('#devMode').click();
    await extensionsAdmin.close();

    const localCliPage = await context.newPage();
    await localCliPage.goto(origin + '/local-cli');
    await localCliPage
      .getByRole('heading', { name: 'Local CLI access' })
      .waitFor();
    await localCliPage.locator('#local-cli-install').waitFor({
      state: 'visible',
    });

    // 2. Install the optional-permission onboarding extension -> reloads /local-cli without
    //    opening /signin, and /local-cli automatically opens local-cli.html#enable (1-click handoff).
    const workerPromise = context.waitForEvent('serviceworker');
    const extensionPageOpened = context.waitForEvent('page');
    await cdp.send('Extensions.loadUnpacked', {
      path: path.resolve('dist/onboarding/extension'),
    });
    const extension = await workerPromise;
    const extensionPage = await extensionPageOpened;
    await extensionPage.waitForURL(
      (url) =>
        url.protocol === 'chrome-extension:' &&
        url.pathname === '/local-cli.html' &&
        url.hash === '#enable',
    );
    assert.equal(
      context.pages().some((page) => page.url().startsWith(`${origin}/signin`)),
      false,
      'Installing with /local-cli open must not redirect to /signin',
    );

    // 3. Extension confirmation tab focuses Enable Local CLI; worker starts without connectNative.
    await extensionPage.locator('#local-cli-controls').waitFor({
      state: 'visible',
    });
    assert.equal(
      await extensionPage.locator('#local-cli-badge').textContent(),
      'Disabled',
    );
    assert.equal(
      await extensionPage.evaluate(
        () => document.activeElement?.id === 'local-cli-enable',
      ),
      true,
      'Fallback page focuses Enable Local CLI on #enable',
    );
    const workerState = await extension.evaluate(() => ({
      optional:
        chrome.runtime
          .getManifest()
          .optional_permissions?.includes('nativeMessaging') === true,
      connectNativeType: typeof chrome.runtime.connectNative,
    }));
    assert.deepEqual(workerState, {
      optional: true,
      connectNativeType: 'undefined',
    });

    // 4. Returning to /local-cli and reloading in the same tab session shows Disabled controls
    //    without auto-opening a second confirmation tab, while clicking Enable manually still works.
    const pagesBeforeReload = context.pages().length;
    await localCliPage.bringToFront();
    await localCliPage.locator('#local-cli-controls').waitFor({
      state: 'visible',
    });
    assert.equal(
      await localCliPage.locator('#local-cli-badge').textContent(),
      'Disabled',
    );
    await localCliPage.reload();
    await localCliPage.locator('#local-cli-controls').waitFor({
      state: 'visible',
    });
    await delay(400);
    assert.equal(
      context.pages().length,
      pagesBeforeReload,
      'Reloading /local-cli must not auto-open a second confirmation tab',
    );
    await localCliPage
      .getByRole('button', { name: 'Enable Local CLI', exact: true })
      .click();
    await delay(300);
    assert.equal(
      extensionPage.isClosed(),
      false,
      'Existing confirmation tab remains open after manual Enable click',
    );

    // 5. Reloading the extension (the recovery path used when connectNative is unbound after grant)
    //    closes local-cli.html cleanly, restarts the worker without opening /signin, and leaves
    //    /local-cli connected via auto-poll with no manual refresh.
    const extensionPageClosed = extensionPage.waitForEvent('close');
    const restartedWorkerPromise = context.waitForEvent('serviceworker');
    await localCliPage.bringToFront();
    await extension.evaluate(scheduleExtensionReload);
    await extensionPageClosed;
    const restartedWorker = await restartedWorkerPromise;
    await delay(1_800);
    assert.equal(
      context.pages().some((page) => page.url().startsWith(`${origin}/signin`)),
      false,
      'Extension reload must not open /signin',
    );
    assert.equal(
      await localCliPage.locator('#local-cli-controls').isVisible(),
      true,
      'Hosted /local-cli stays on controls across reload without flashing install',
    );
    assert.equal(
      await localCliPage.locator('#local-cli-badge').textContent(),
      'Disabled',
    );
    assert.equal(
      await restartedWorker.evaluate(
        () => chrome.runtime.getManifest().version.length > 0,
      ),
      true,
    );
  },
);
