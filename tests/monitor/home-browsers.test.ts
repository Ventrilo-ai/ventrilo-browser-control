import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type {
  ConnectedApp,
  MonitorBrowser,
  MonitorChat,
} from '../../src/monitor/index.ts';
import {
  canProbeLocalExtension,
  probeLocalBrowser,
} from '../../src/sign-in/browser-identity.ts';
import { connectionPill } from '../../extension/agents/state.ts';
import {
  readExtensionStoreUrl,
  type MonitorSurface,
} from '../../extension/agents/surface.ts';
import {
  createMonitorState as monitorState,
  createStaticMonitorStore as fakeStore,
  withMonitorTsxHooks,
} from './ui-test-helpers.ts';

async function loadMonitorUi() {
  return withMonitorTsxHooks(async () => {
    const { appHost, appName, appSourceLabel, connectionLabel } =
      await import('../../extension/agents/connected-app-settings.tsx');
    const { ConnectionControl, Monitor } =
      await import('../../extension/agents/monitor.tsx');
    const {
      beginConnectedAppsRead,
      connectedAppsReadFailed,
      buildSetupChecklist,
      FirstTask,
      currentLocalConnection,
      resolveLocalProbe,
      SetupBanner,
      SetupChecklist,
      shouldReadConnectedApps,
    } = await import('../../extension/agents/first-task.tsx');
    return {
      appHost,
      appName,
      appSourceLabel,
      connectionLabel,
      ConnectionControl,
      Monitor,
      beginConnectedAppsRead,
      connectedAppsReadFailed,
      buildSetupChecklist,
      FirstTask,
      currentLocalConnection,
      resolveLocalProbe,
      SetupBanner,
      SetupChecklist,
      shouldReadConnectedApps,
    };
  });
}

const {
  appHost,
  appName,
  appSourceLabel,
  connectionLabel,
  ConnectionControl,
  Monitor,
  beginConnectedAppsRead,
  connectedAppsReadFailed,
  buildSetupChecklist,
  FirstTask,
  currentLocalConnection,
  resolveLocalProbe,
  SetupBanner,
  SetupChecklist,
  shouldReadConnectedApps,
} = await loadMonitorUi();

const storeUrl =
  'https://chromewebstore.google.com/detail/ventrilo/abcdefghijklmnopabcdefghijklmnop';

function stubWindow(
  context: TestContext,
  href = 'https://mcp.example.test/monitor/',
): void {
  const previous = new Map<string, PropertyDescriptor | undefined>();
  function setGlobal(name: string, value: unknown): void {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  setGlobal('location', new URL(href));
  setGlobal('document', { body: {}, querySelector: () => null });
  setGlobal('localStorage', {
    getItem: () => null,
    setItem: () => undefined,
  });
  setGlobal('CSS', { escape: (value: string) => value });
  context.after(() => {
    for (const [name, descriptor] of previous) {
      if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
      else Object.defineProperty(globalThis, name, descriptor);
    }
  });
}

function browser(
  online: boolean,
  access: MonitorBrowser['access']['state'] = 'authorized',
  nickname: string | null = null,
): MonitorBrowser {
  const revision = crypto.randomUUID();
  return {
    id: crypto.randomUUID(),
    version: '0.83.0',
    online,
    lastSeen: 1_700_000_000_000,
    naming: { nickname, platform: 'mac', revision },
    access: { state: access, revision },
  };
}

function connectedApp(redirectHost: string, revoked = false): ConnectedApp {
  return {
    id: crypto.randomUUID(),
    name: null,
    redirectHost,
    publisherHost: null,
    connectedAt: 1_700_000_000_000,
    lastUsedAt: 1_700_000_000_000,
    revoked,
  };
}

function taskChat(id: string, task: string): MonitorChat {
  return {
    id,
    task,
    report: { state: 'done' },
    agent: 'Claude',
    host: 'Claude',
    chat_url: null,
    firstAt: 1_700_000_000_000,
    lastAt: 1_700_000_000_000,
    hidden: false,
    pinned: false,
    createdRevision: 1,
    activity: null,
    latestImage: null,
    issue: null,
  };
}

const webSurface: MonitorSurface = {
  kind: 'web',
  email: 'person@example.com',
  signOutAction: '/signout',
  extensionStoreUrl: storeUrl,
};

const webUnpackedSurface: MonitorSurface = {
  kind: 'web',
  email: 'person@example.com',
  signOutAction: '/signout',
};

void describe('Monitor Home setup checklist and browser availability UX', () => {
  void it('shows hosted setup checklist with Chrome Web Store link when no browser is connected and no local extension is detected', (context) => {
    stubWindow(context);
    for (const browsers of [[], [browser(true, 'removed')]]) {
      const html = renderToStaticMarkup(
        createElement(Monitor, {
          store: fakeStore(monitorState(browsers)),
          surface: webSurface,
        }),
      );
      assert.match(html, /setup-checklist/u);
      assert.match(html, /Ventrilo account/u);
      assert.match(html, /<bdi>person@example\.com<\/bdi>/u);
      assert.match(html, /Chrome extension/u);
      assert.match(html, /Not connected on any browser/u);
      assert.ok(
        html.includes(
          `<a class="button primary setup-cta" href="${storeUrl}" target="_blank" rel="noreferrer">Install extension`,
        ),
      );
      assert.match(
        html,
        /<a class="setup-secondary-link" href="\/setup">Setup<\/a>/u,
      );
      assert.doesNotMatch(html, /Run your first browser task/u);
    }
  });

  void it('falls back to /setup when no Chrome Web Store URL is configured (unpacked dev build)', (context) => {
    stubWindow(context);
    const html = renderToStaticMarkup(
      createElement(Monitor, {
        store: fakeStore(monitorState([])),
        surface: webUnpackedSurface,
      }),
    );
    assert.match(
      html,
      /<a class="button primary setup-cta" href="\/setup">Set up extension<\/a>/u,
    );
    assert.match(html, />Browsers<\/button>/u);
  });

  void it('shows not-connected-here checklist state on hosted Monitor when authorized browsers are offline and no local extension is detected', (context) => {
    stubWindow(context);
    const html = renderToStaticMarkup(
      createElement(Monitor, {
        store: fakeStore(
          monitorState([browser(false, 'authorized', 'Work Chrome')]),
        ),
        surface: webSurface,
      }),
    );
    assert.match(html, /setup-checklist/u);
    assert.match(
      html,
      /Work Chrome is offline\. Ventrilo couldn’t detect the extension here/u,
    );
    assert.ok(
      html.includes(
        `<a class="button primary setup-cta" href="${storeUrl}" target="_blank" rel="noreferrer">Install extension`,
      ),
    );
    assert.match(html, />Browsers<\/button>/u);
    assert.doesNotMatch(html, /Not connected on any browser/u);
  });

  void it('keeps empty Home neutral and omits the setup banner while Monitor is reconnecting, lost, or waiting for a fresh post-reconnect snapshot', (context) => {
    stubWindow(context);
    const chat = taskChat('d'.repeat(32), 'Compare flights');
    for (const [connection, snapshotFresh] of [
      ['reconnecting', false],
      ['lost', false],
      ['online', false],
    ] as const) {
      const emptyHtml = renderToStaticMarkup(
        createElement(Monitor, {
          store: fakeStore(monitorState([], [], connection, snapshotFresh)),
          surface: webSurface,
        }),
      );
      assert.doesNotMatch(emptyHtml, /setup-checklist/u);
      assert.doesNotMatch(emptyHtml, /Run your first browser task/u);
      if (connection === 'lost')
        assert.match(
          emptyHtml,
          /Your tasks will show here once Ventrilo reconnects\./u,
        );

      const tasksHtml = renderToStaticMarkup(
        createElement(Monitor, {
          store: fakeStore(
            monitorState([browser(false)], [chat], connection, snapshotFresh),
          ),
          surface: webSurface,
        }),
      );
      assert.match(tasksHtml, /Compare flights/u);
      assert.doesNotMatch(tasksHtml, /setup-banner/u);
    }
  });

  void it('still shows FirstTask when no tasks exist and at least one browser is online', (context) => {
    stubWindow(context);
    const html = renderToStaticMarkup(
      createElement(Monitor, {
        store: fakeStore(monitorState([browser(true)])),
        surface: webSurface,
      }),
    );
    assert.match(html, /Run your first browser task/u);
    assert.doesNotMatch(html, /setup-checklist/u);
  });

  void it('shows a short 1-line setup banner above past tasks with a collapsed Checklist disclosure and no role=status wrapper', (context) => {
    stubWindow(context);
    const chat = taskChat('a'.repeat(32), 'Check flight prices');
    const noneHtml = renderToStaticMarkup(
      createElement(Monitor, {
        store: fakeStore(monitorState([], [chat])),
        surface: webSurface,
      }),
    );
    assert.match(
      noneHtml,
      /<div class="setup-banner">/u,
      'banner container should not wrap interactive controls in role="status"',
    );
    assert.match(noneHtml, /Set up Chrome for browser tasks/u);
    assert.ok(
      noneHtml.includes(
        `href="${storeUrl}" target="_blank" rel="noreferrer">Install extension`,
      ),
    );
    assert.match(noneHtml, /aria-expanded="false"/u);
    assert.match(noneHtml, /Connection details/u);
    assert.match(noneHtml, /Check flight prices/u);

    const longNickname = 'A very long workstation browser nickname 12345';
    const offlineHtml = renderToStaticMarkup(
      createElement(Monitor, {
        store: fakeStore(
          monitorState([browser(false, 'authorized', longNickname)], [chat]),
        ),
        surface: webSurface,
      }),
    );
    assert.match(offlineHtml, /Set up a Chrome browser/u);
    assert.match(offlineHtml, new RegExp(longNickname, 'u'));
    assert.match(offlineHtml, /Install extension/u);
    assert.match(offlineHtml, /Check flight prices/u);
  });

  void it('omits the setup banner when tasks exist and a browser is online', (context) => {
    stubWindow(context);
    const chat = taskChat('b'.repeat(32), 'Compare hotel rates');
    const html = renderToStaticMarkup(
      createElement(Monitor, {
        store: fakeStore(monitorState([browser(true)], [chat])),
        surface: webSurface,
      }),
    );
    assert.match(html, /Compare hotel rates/u);
    assert.doesNotMatch(html, /setup-banner/u);
  });

  void it('adapts setup actions for embedded Monitor hosts with and without webMonitorUrl and store URL', (context) => {
    stubWindow(context, 'about:blank');
    const embeddedWithUrl: MonitorSurface = {
      kind: 'chatgpt',
      webMonitorUrl: 'https://mcp.example.test/monitor/',
      extensionStoreUrl: storeUrl,
    };
    const withUrlEmpty = renderToStaticMarkup(
      createElement(Monitor, {
        store: fakeStore(monitorState([])),
        surface: embeddedWithUrl,
      }),
    );
    assert.match(withUrlEmpty, /No browser connected/u);
    assert.doesNotMatch(withUrlEmpty, /Not installed/u);
    assert.ok(
      withUrlEmpty.includes(
        `href="${storeUrl}" target="_blank" rel="noreferrer">Install extension`,
      ),
    );
    assert.match(
      withUrlEmpty,
      /href="https:\/\/mcp\.example\.test\/setup" target="_blank" rel="noreferrer">Setup/u,
    );

    const embeddedWithoutUrl: MonitorSurface = { kind: 'chatgpt' };
    const withoutUrlEmpty = renderToStaticMarkup(
      createElement(Monitor, {
        store: fakeStore(monitorState([])),
        surface: embeddedWithoutUrl,
      }),
    );
    assert.match(
      withoutUrlEmpty,
      /<button type="button" class="primary setup-cta">Browsers<\/button>/u,
    );
    assert.doesNotMatch(withoutUrlEmpty, /href="\/setup"/u);

    const chat = taskChat('c'.repeat(32), 'Review pull request');
    const withoutUrlBanner = renderToStaticMarkup(
      createElement(Monitor, {
        store: fakeStore(monitorState([], [chat])),
        surface: embeddedWithoutUrl,
      }),
    );
    assert.match(withoutUrlBanner, /Connect a browser to Ventrilo/u);
    assert.match(withoutUrlBanner, />Browsers<\/button>/u);
    assert.doesNotMatch(withoutUrlBanner, /href="\/setup"/u);
  });
});

void describe('buildSetupChecklist multi-device, probe, and AI app classification', () => {
  const base = {
    browsers: [] as readonly MonitorBrowser[],
    thisBrowser: undefined as string | undefined,
    localProbe: 'not-detected' as const,
    connectedApps: {
      kind: 'loaded' as const,
      apps: [connectedApp('chatgpt.com')],
    },
    email: 'person@example.com',
    installUrl: storeUrl,
    setupUrl: '/setup',
    appsSetupUrl: '/setup/apps',
    connectHref: '/setup/browser?return=/monitor/',
    externalSetup: false,
  };

  void it('holds status neutral and withholds the banner while the hosted Chrome probe is pending', () => {
    for (const availability of [
      { kind: 'none' } as const,
      { kind: 'offline', total: 1 } as const,
    ]) {
      const model = buildSetupChecklist({
        ...base,
        availability,
        browsers:
          availability.kind === 'offline'
            ? [browser(false, 'authorized', 'Work Chrome')]
            : [],
        localProbe: 'pending',
      });
      assert.equal(model.ready, false);
      assert.equal(model.rows[1].status, 'pending');
      assert.equal(model.rows[1].detail, 'Checking this browser…');
      assert.equal(model.banner, null);
    }
  });

  void it('distinguishes hosted not-detected vs embedded unavailable on none-connected accounts', () => {
    const hosted = buildSetupChecklist({
      ...base,
      availability: { kind: 'none' },
      localProbe: 'not-detected',
    });
    assert.equal(hosted.rows[1].status, 'attention');
    assert.equal(hosted.rows[1].detail, 'Not connected on any browser');
    assert.equal(hosted.banner?.text, 'Set up Chrome for browser tasks');

    const embedded = buildSetupChecklist({
      ...base,
      availability: { kind: 'none' },
      localProbe: 'unavailable',
    });
    assert.equal(embedded.rows[1].status, 'attention');
    assert.equal(embedded.rows[1].detail, 'No browser connected');
    assert.equal(embedded.banner?.text, 'Connect a browser to Ventrilo');
  });

  void it('does not claim account pairing when availability is none even if local recovery exists for another account', () => {
    const crossAccount = buildSetupChecklist({
      ...base,
      availability: { kind: 'none' },
      localProbe: 'reconnect',
    });
    assert.equal(crossAccount.rows[1].status, 'attention');
    assert.equal(crossAccount.rows[1].detail, 'Installed, not connected');
    assert.deepEqual(crossAccount.rows[1].primary, {
      kind: 'link',
      label: 'Connect this browser',
      href: '/setup/browser?return=/monitor/',
      external: false,
    });
    assert.equal(crossAccount.banner?.text, 'Connect this Chrome profile');
  });

  void it('distinguishes not-detected on hosted Monitor (single and multiple offline) with a short 1-line banner', () => {
    const work = browser(false, 'authorized', 'Work Chrome');
    const single = buildSetupChecklist({
      ...base,
      availability: { kind: 'offline', total: 1 },
      browsers: [work],
      localProbe: 'not-detected',
    });
    assert.equal(single.ready, false);
    assert.equal(single.rows[1].status, 'attention');
    assert.equal(
      single.rows[1].detail,
      'Work Chrome is offline. Ventrilo couldn’t detect the extension here.',
    );
    assert.deepEqual(single.rows[1].primary, {
      kind: 'link',
      label: 'Install extension',
      href: storeUrl,
      external: true,
    });
    assert.deepEqual(single.rows[1].secondary, {
      kind: 'access',
      label: 'Browsers',
    });
    assert.equal(single.banner?.text, 'Set up a Chrome browser');

    const multiple = buildSetupChecklist({
      ...base,
      availability: { kind: 'offline', total: 2 },
      browsers: [work, browser(false, 'authorized', 'Home Chrome')],
      localProbe: 'not-detected',
    });
    assert.equal(
      multiple.rows[1].detail,
      '2 browsers are offline. Ventrilo couldn’t detect the extension here.',
    );
    assert.equal(multiple.banner?.text, 'Set up a Chrome browser');
  });

  void it('offers one-click Reconnect when offline browsers exist and local recovery is available', () => {
    const work = browser(false, 'authorized', 'Work Chrome');
    const model = buildSetupChecklist({
      ...base,
      availability: { kind: 'offline', total: 1 },
      browsers: [work],
      localProbe: 'reconnect',
    });
    assert.equal(model.rows[1].status, 'attention');
    assert.equal(model.rows[1].detail, 'Extension is offline');
    assert.deepEqual(model.rows[1].primary, {
      kind: 'reconnect',
      label: 'Reconnect',
    });
    assert.equal(model.banner?.text, 'Reconnect this browser');

    const html = renderToStaticMarkup(
      createElement(SetupChecklist, {
        model,
        reconnecting: true,
        onOpenAccess: () => undefined,
        onReconnect: () => undefined,
        onFocusLost: () => undefined,
      }),
    );
    assert.match(html, /disabled=""[^>]*>Reconnecting…<\/button>/u);
    for (const expanded of [false, true]) {
      const banner = renderToStaticMarkup(
        createElement(SetupBanner, {
          model,
          expanded,
          reconnecting: false,
          onOpenAccess: () => undefined,
          onReconnect: () => undefined,
          onToggleChecklist: () => undefined,
          onFocusLost: () => undefined,
        }),
      );
      assert.equal(banner.match(/>Reconnect<\/button>/gu)?.length, 1);
      assert.equal(banner.includes('Chrome extension</h3>'), expanded);
    }
  });

  void it('offers Connect this browser when the extension is installed locally but not connected', () => {
    const noneInstalled = buildSetupChecklist({
      ...base,
      availability: { kind: 'none' },
      localProbe: 'connect',
    });
    assert.equal(noneInstalled.rows[1].status, 'attention');
    assert.equal(noneInstalled.rows[1].detail, 'Installed, not connected');
    assert.deepEqual(noneInstalled.rows[1].primary, {
      kind: 'link',
      label: 'Connect this browser',
      href: '/setup/browser?return=/monitor/',
      external: false,
    });

    const otherOffline = buildSetupChecklist({
      ...base,
      availability: { kind: 'offline', total: 1 },
      browsers: [browser(false, 'authorized', 'Work Chrome')],
      localProbe: 'connect',
    });
    assert.equal(
      otherOffline.rows[1].detail,
      'Work Chrome is offline. The extension is ready to pair here.',
    );
    assert.equal(otherOffline.banner?.text, 'Connect this Chrome profile');
  });

  void it('keeps Browsers primary and avoids claiming absence when probe is unavailable (Safari, mobile, embedded, timeout)', () => {
    const model = buildSetupChecklist({
      ...base,
      availability: { kind: 'offline', total: 1 },
      browsers: [browser(false, 'authorized', 'Work Chrome')],
      localProbe: 'unavailable',
      connectHref: undefined,
      externalSetup: true,
    });
    assert.equal(model.rows[1].detail, 'Work Chrome is offline');
    assert.equal(model.rows[1].status, 'attention');
    assert.deepEqual(model.rows[1].primary, {
      kind: 'access',
      label: 'Browsers',
    });
    assert.equal(model.banner?.text, 'Bring a browser online');
    assert.doesNotMatch(model.rows[1].detail, /this browser|this device/u);
  });

  void it('names an actually online browser when thisBrowser is offline while another device is online', () => {
    const offlineLocal = browser(false, 'authorized', 'Laptop Chrome');
    const onlineOther = browser(true, 'authorized', 'Desktop Chrome');
    const model = buildSetupChecklist({
      ...base,
      availability: { kind: 'online', online: 1, total: 2 },
      browsers: [offlineLocal, onlineOther],
      thisBrowser: offlineLocal.id,
      connectedApps: {
        kind: 'loaded',
        apps: [connectedApp('chatgpt.com', true)],
      },
    });
    assert.equal(model.ready, false);
    assert.equal(model.banner, null);
    assert.equal(model.rows[1].status, 'ready');
    assert.equal(model.rows[1].detail, 'Desktop Chrome');
    assert.equal(model.rows[2].status, 'attention');
    assert.equal(model.rows[2].detail, 'None connected yet');
    assert.deepEqual(model.rows[2].primary, {
      kind: 'link',
      label: 'Connect AI app',
      href: '/setup/apps',
      external: true,
    });

    const html = renderToStaticMarkup(
      createElement(SetupBanner, {
        model,
        expanded: false,
        reconnecting: false,
        onOpenAccess: () => undefined,
        onReconnect: () => undefined,
        onToggleChecklist: () => undefined,
        onFocusLost: () => undefined,
      }),
    );
    assert.equal(html, '');
  });

  void it('labels Codex, Claude Code, unknown local apps, and web apps truthfully without unverified or hash clutter in normal display', () => {
    const codex = {
      ...connectedApp('127.0.0.1'),
      publisherHost: 'chatgpt.com',
      name: 'Codex',
      id: 'client_123456',
    };
    assert.equal(appHost(codex), 'Codex');
    assert.equal(appName(codex), 'Codex');
    assert.equal(connectionLabel(codex), 'Codex');
    assert.equal(appSourceLabel(codex), 'ChatGPT · Local app');
    assert.equal(
      connectionLabel(codex, appHost(codex), true),
      'Codex (ID 123456)',
    );
    assert.notEqual(
      connectionLabel(codex, appHost(codex), true),
      connectionLabel({ ...codex, id: 'client_654321' }, appHost(codex), true),
    );

    const claudeCode = {
      ...connectedApp('localhost'),
      publisherHost: null,
      name: 'Claude Code',
      id: 'client_abcdef',
    };
    assert.equal(appHost(claudeCode), 'Claude Code');
    assert.equal(appName(claudeCode), 'Claude Code');
    assert.equal(connectionLabel(claudeCode), 'Claude Code');
    assert.equal(appSourceLabel(claudeCode), 'Local app · Self-registered');
    assert.equal(
      appSourceLabel({ ...claudeCode, publisherHost: 'claude.ai' }),
      'Claude · Local app',
    );

    const unknownLocal = {
      ...connectedApp('localhost'),
      publisherHost: null,
      name: 'Ventrilo Local MCP (stdio)',
      id: 'client_999999',
    };
    assert.equal(appHost(unknownLocal), null);
    assert.equal(appName(unknownLocal), 'Ventrilo Local MCP (stdio)');
    assert.equal(appSourceLabel(unknownLocal), 'Local app · Self-registered');

    const remoteUnverified = {
      ...codex,
      publisherHost: null,
      redirectHost: 'custom.example',
    };
    assert.equal(appHost(remoteUnverified), null);
    assert.equal(connectionLabel(remoteUnverified), 'custom.example');
    assert.equal(appSourceLabel(remoteUnverified), 'custom.example');

    const spoofedLoopbackCimd = {
      ...connectedApp('127.0.0.1'),
      publisherHost: 'evil.example',
      name: 'Claude',
      id: 'client_spoof1',
    };
    assert.equal(appHost(spoofedLoopbackCimd), null);
    assert.equal(appName(spoofedLoopbackCimd), 'Claude');
    assert.equal(
      appSourceLabel(spoofedLoopbackCimd),
      'evil.example · Local app',
    );

    const mismatchedPublisher = {
      ...connectedApp('127.0.0.1'),
      publisherHost: 'claude.ai',
      name: 'Codex',
      id: 'client_spoof2',
    };
    assert.equal(appHost(mismatchedPublisher), 'Claude');
    assert.equal(appSourceLabel(mismatchedPublisher), 'Claude · Local app');

    const webChatgpt = { ...codex, redirectHost: 'chatgpt.com' };
    assert.equal(appHost(webChatgpt), 'ChatGPT');
    assert.equal(connectionLabel(webChatgpt), 'ChatGPT');
    assert.equal(appSourceLabel(webChatgpt), 'chatgpt.com');
  });

  void it('deduplicates active AI app names and stays fail-safe while connected apps are loading or unavailable', () => {
    const online = browser(true, 'authorized', 'Work Chrome');
    const multiApp = buildSetupChecklist({
      ...base,
      availability: { kind: 'online', online: 1, total: 1 },
      browsers: [online],
      thisBrowser: online.id,
      connectedApps: {
        kind: 'loaded',
        apps: [
          connectedApp('chatgpt.com'),
          connectedApp('chatgpt.com'),
          connectedApp('claude.ai'),
          connectedApp('custom.example'),
        ],
      },
    });
    assert.equal(multiApp.ready, true);
    assert.equal(multiApp.rows[2].status, 'ready');
    assert.equal(multiApp.rows[2].detail, 'ChatGPT, Claude +1');

    for (const kind of ['idle', 'loading', 'unavailable'] as const) {
      const model = buildSetupChecklist({
        ...base,
        availability: { kind: 'online', online: 1, total: 1 },
        browsers: [online],
        connectedApps: { kind },
      });
      assert.equal(model.ready, true);
      assert.notEqual(model.rows[2].status, 'attention');
      assert.notEqual(model.rows[2].status, 'ready');
    }
  });

  void it('renders one step card per row with progress, names what is connected and marks the step to do', () => {
    const model = buildSetupChecklist({
      ...base,
      availability: { kind: 'none' },
      localProbe: 'connect',
    });
    const html = renderToStaticMarkup(
      createElement(SetupChecklist, {
        model,
        reconnecting: false,
        onOpenAccess: () => undefined,
        onReconnect: () => undefined,
        onFocusLost: () => undefined,
      }),
    );
    assert.match(html, />2 of 3 done</u);
    assert.match(html, /Signed in as <bdi>person@example\.com<\/bdi>/u);
    assert.match(html, /Connected: <bdi>ChatGPT<\/bdi>/u);
    assert.match(
      html,
      /<li class="setup-step" data-status="attention" data-current="">/u,
    );
    assert.equal(html.match(/data-current/gu)?.length, 1);
    assert.match(html, /Starter prompts show up here/u);
  });

  void it('names the connected web app and links to it, except inside an AI app', () => {
    const app = (redirectHost: string, lastUsedAt: number | null) => ({
      id: redirectHost.replaceAll('.', '-'),
      name: 'Self-declared name',
      redirectHost,
      publisherHost: null,
      connectedAt: 1,
      lastUsedAt,
      revoked: false,
    });
    const render = (
      connectedApps: Parameters<typeof FirstTask>[0]['connectedApps'],
      embedded = false,
    ): string =>
      renderToStaticMarkup(
        createElement(FirstTask, {
          connectedApps,
          embedded,
          onOpenAccess: () => undefined,
          onFocusLost: () => undefined,
        }),
      );
    const chatgpt = {
      kind: 'loaded',
      connected: true,
      apps: [app('claude.ai', null), app('chatgpt.com', 1)],
    } as const;
    assert.match(render(chatgpt), /Ventrilo is connected to ChatGPT</u);
    assert.match(render(chatgpt), /href="https:\/\/chatgpt\.com\/"/u);
    assert.doesNotMatch(render(chatgpt, true), /Start in/u);

    const newlyExchanged = render({
      kind: 'loaded',
      connected: true,
      apps: [
        { ...app('claude.ai', null), exchanged: false },
        { ...app('chatgpt.com', null), exchanged: true },
        app('claude.ai', 1),
      ],
    });
    assert.match(newlyExchanged, /Ventrilo is connected to ChatGPT</u);

    const localApp = render({
      kind: 'loaded',
      connected: true,
      apps: [
        {
          ...app('127.0.0.1', null),
          name: 'Claude',
          exchanged: true,
        },
      ],
    });
    assert.match(localApp, /Ventrilo is connected to Claude</u);
    assert.doesNotMatch(localApp, /Start in/u);

    const unnamed = render({ ...chatgpt, apps: [app('example.com', 1)] });
    assert.match(unnamed, /Ventrilo is connected</u);
    assert.doesNotMatch(unnamed, /Self-declared name|Start in/u);

    const unconfirmed = render({ kind: 'unavailable' });
    assert.match(unconfirmed, /Run your first browser task/u);
    assert.doesNotMatch(unconfirmed, /Ventrilo is connected</u);
  });
});

void describe('Monitor header connection control', () => {
  const connectHref = '/setup/browser?return=/monitor/';
  const twoBrowsers = (thisOnline: boolean) =>
    connectionPill(monitorState([browser(true), browser(thisOnline)]));
  function header(
    pill: ReturnType<typeof connectionPill>,
    localProbe: Parameters<typeof ConnectionControl>[0]['localProbe'],
    options: { reconnecting?: boolean; connectHref?: string | undefined } = {},
  ): string {
    return renderToStaticMarkup(
      createElement(ConnectionControl, {
        pill,
        localProbe,
        reconnecting: options.reconnecting ?? false,
        connectHref:
          'connectHref' in options ? options.connectHref : connectHref,
        onReconnect: () => undefined,
      }),
    );
  }

  void it('keeps the online count beside Reconnect when another browser is online and this one is paired but offline', () => {
    const html = header(twoBrowsers(false), 'reconnect');
    assert.match(html, /role="status"[^>]*>.*1 of 2 browsers online/u);
    assert.match(
      html,
      /<button type="button" class="connection"><span class="connection-text">Reconnect this browser<\/span><\/button>/u,
    );
    const busy = header(twoBrowsers(false), 'reconnect', {
      reconnecting: true,
    });
    assert.match(busy, /disabled=""[^>]*><span[^>]*>Reconnecting…<\/span>/u);
    assert.match(busy, /1 of 2 browsers online/u);
  });

  void it('keeps the online count beside Connect when this browser is installed but not paired', () => {
    const html = header(twoBrowsers(false), 'connect');
    assert.match(html, /1 of 2 browsers online/u);
    assert.match(
      html,
      /<a class="connection" href="\/setup\/browser\?return=\/monitor\/"[^>]*><span class="connection-text">Connect this browser<\/span><\/a>/u,
    );
    assert.doesNotMatch(html, /Reconnect/u);
    // The visible status already carries the count; the link does not repeat it.
    assert.equal(html.match(/aria-description=/gu)?.length, 1);
  });

  void it('shows only the status when this browser is online, still checking, or has no extension answering', () => {
    for (const [pill, probe] of [
      [twoBrowsers(true), 'unavailable'],
      [twoBrowsers(false), 'pending'],
      [twoBrowsers(false), 'not-detected'],
      [twoBrowsers(false), 'unavailable'],
    ] as const) {
      const html = header(pill, probe);
      assert.match(html, /role="status"/u);
      assert.doesNotMatch(html, /this browser/u);
    }
    assert.match(
      header(twoBrowsers(true), 'unavailable'),
      /2 of 2 browsers online/u,
    );
  });

  void it('swaps the status for the action when no browser is online, as before', () => {
    const offline = connectionPill(
      monitorState([browser(false), browser(false)]),
    );
    const reconnect = header(offline, 'reconnect');
    assert.doesNotMatch(reconnect, /role="status"/u);
    assert.match(reconnect, />Reconnect this browser</u);
    const connect = header(offline, 'connect');
    assert.doesNotMatch(connect, /role="status"/u);
    assert.match(
      connect,
      /aria-description="None of your browsers with Ventrilo is open and connected right now\."/u,
    );
    assert.match(connect, />Connect this browser</u);
  });

  void it('never offers this browser’s action without a connect path (embedded ChatGPT Monitor)', () => {
    for (const probe of ['reconnect', 'connect'] as const) {
      const html = header(twoBrowsers(false), probe, {
        connectHref: undefined,
      });
      assert.match(html, /role="status"/u);
      assert.doesNotMatch(html, /this browser/u);
    }
  });

  void it('keeps Home’s setup cards ready when another browser is online, whatever this browser’s probe', () => {
    const home = browser(true, 'authorized', 'Home Chrome');
    const work = browser(false, 'authorized', 'Work Chrome');
    for (const localProbe of [
      'reconnect',
      'connect',
      'not-detected',
    ] as const) {
      const model = buildSetupChecklist({
        availability: { kind: 'online', online: 1, total: 2 },
        browsers: [home, work],
        thisBrowser: undefined,
        localProbe,
        connectedApps: { kind: 'loaded', apps: [connectedApp('chatgpt.com')] },
        email: 'person@example.com',
        installUrl: storeUrl,
        setupUrl: '/setup',
        appsSetupUrl: '/setup/apps',
        connectHref,
        externalSetup: false,
      });
      assert.equal(model.rows[1].status, 'ready');
      assert.equal(model.rows[1].detail, 'Home Chrome');
      assert.equal(model.banner, null);
    }
  });
});

void describe('resolveLocalProbe and beginConnectedAppsRead', () => {
  void it('downgrades reconnect to connect when the account has no authorized browsers so TopBar and checklist agree', () => {
    assert.equal(
      resolveLocalProbe({
        surfaceKind: 'web',
        availabilityKind: 'none',
        canProbeLocal: true,
        localConnection: 'disconnected',
        localAction: 'reconnect',
      }),
      'connect',
    );
    assert.equal(
      resolveLocalProbe({
        surfaceKind: 'web',
        availabilityKind: 'offline',
        canProbeLocal: true,
        localConnection: 'disconnected',
        localAction: 'reconnect',
      }),
      'reconnect',
    );
    assert.equal(
      resolveLocalProbe({
        surfaceKind: 'web',
        availabilityKind: 'offline',
        canProbeLocal: false,
        localConnection: 'unknown',
        localAction: 'pending',
      }),
      'not-detected',
    );
    assert.equal(
      resolveLocalProbe({
        surfaceKind: 'chatgpt',
        availabilityKind: 'none',
        canProbeLocal: false,
        localConnection: 'unknown',
        localAction: 'pending',
      }),
      'unavailable',
    );
  });

  void it('offers this browser’s action while other browsers are online only on local evidence', () => {
    const online = {
      surfaceKind: 'web' as const,
      availabilityKind: 'online' as const,
      canProbeLocal: true,
    };
    // Paired but offline, with another browser online: Reconnect.
    assert.equal(
      resolveLocalProbe({
        ...online,
        localConnection: 'disconnected',
        localAction: 'reconnect',
      }),
      'reconnect',
    );
    // Installed but never paired, or removed: Connect.
    assert.equal(
      resolveLocalProbe({
        ...online,
        localConnection: 'disconnected',
        localAction: 'connect',
      }),
      'connect',
    );
    // This browser reports an open connection: no action, whatever its pairing.
    for (const localAction of ['reconnect', 'connect', 'pending'] as const)
      assert.equal(
        resolveLocalProbe({
          ...online,
          localConnection: 'connected',
          localAction,
        }),
        'unavailable',
      );
    // It has not answered for these browsers, or not in time: no action.
    assert.equal(
      resolveLocalProbe({
        ...online,
        localConnection: 'unknown',
        localAction: 'reconnect',
      }),
      'pending',
    );
    // No extension answers: no claim about this browser.
    assert.equal(
      resolveLocalProbe({
        ...online,
        localConnection: 'disconnected',
        localAction: 'not-detected',
      }),
      'not-detected',
    );
    assert.equal(
      resolveLocalProbe({
        ...online,
        canProbeLocal: false,
        localConnection: 'disconnected',
        localAction: 'pending',
      }),
      'unavailable',
    );
    // The embedded ChatGPT Monitor and an unknown account state never offer it.
    assert.equal(
      resolveLocalProbe({
        ...online,
        surfaceKind: 'chatgpt',
        canProbeLocal: false,
        localConnection: 'disconnected',
        localAction: 'reconnect',
      }),
      'unavailable',
    );
    assert.equal(
      resolveLocalProbe({
        ...online,
        availabilityKind: 'unknown',
        localConnection: 'disconnected',
        localAction: 'reconnect',
      }),
      'unavailable',
    );
  });

  void it('offers no action on a report read for an earlier set of online browsers', () => {
    const report = {
      identity: { kind: 'disconnected' },
      onlineBrowsers: 'other@1',
    } as const;
    assert.equal(currentLocalConnection(report, 'other@1'), 'disconnected');
    assert.equal(currentLocalConnection(undefined, 'other@1'), 'unknown');
    // This browser reconnected, so the report predates the browsers now online.
    const stale = currentLocalConnection(report, 'other@1,this@1');
    assert.equal(stale, 'unknown');
    assert.equal(
      resolveLocalProbe({
        surfaceKind: 'web',
        availabilityKind: 'online',
        canProbeLocal: true,
        localConnection: stale,
        localAction: 'reconnect',
      }),
      'pending',
    );
  });

  void it('keeps the all-offline result independent of the local connection check', () => {
    for (const localConnection of [
      'unknown',
      'disconnected',
      'connected',
    ] as const)
      assert.equal(
        resolveLocalProbe({
          surfaceKind: 'web',
          availabilityKind: 'offline',
          canProbeLocal: true,
          localConnection,
          localAction: 'reconnect',
        }),
        'reconnect',
      );
  });

  void it('transitions only idle to loading so retries after unavailable or loaded never re-enter loading', () => {
    assert.deepEqual(beginConnectedAppsRead({ kind: 'idle' }), {
      kind: 'loading',
    });
    const unavailable = { kind: 'unavailable' as const };
    assert.equal(beginConnectedAppsRead(unavailable), unavailable);
    const loaded = {
      kind: 'loaded' as const,
      apps: [connectedApp('chatgpt.com')],
    };
    assert.equal(beginConnectedAppsRead(loaded), loaded);
  });
  void it('keeps the confirmed incomplete state when a push-triggered read fails', () => {
    const pending = { kind: 'loaded' as const, connected: false, apps: [] };
    assert.equal(connectedAppsReadFailed(pending), pending);
    assert.deepEqual(connectedAppsReadFailed({ kind: 'loading' }), {
      kind: 'unavailable',
    });
  });
});

void describe('shouldReadConnectedApps lifecycle gate', () => {
  void it('reads only when Home is visible with empty Home or an actively expanded past-tasks checklist', () => {
    assert.equal(
      shouldReadConnectedApps({
        canRead: true,
        homeVisible: true,
        emptyHome: true,
        checklistExpanded: false,
        browserUnavailable: false,
      }),
      true,
    );
    assert.equal(
      shouldReadConnectedApps({
        canRead: true,
        homeVisible: false,
        emptyHome: true,
        checklistExpanded: true,
        browserUnavailable: true,
      }),
      false,
    );
    assert.equal(
      shouldReadConnectedApps({
        canRead: true,
        homeVisible: true,
        emptyHome: false,
        checklistExpanded: false,
        browserUnavailable: true,
      }),
      false,
    );
    assert.equal(
      shouldReadConnectedApps({
        canRead: true,
        homeVisible: true,
        emptyHome: false,
        checklistExpanded: true,
        browserUnavailable: true,
      }),
      true,
    );
    assert.equal(
      shouldReadConnectedApps({
        canRead: true,
        homeVisible: true,
        emptyHome: false,
        checklistExpanded: true,
        browserUnavailable: false,
      }),
      false,
    );
  });
});

type ChromeProbeHandler = (
  message: unknown,
  reply: (value: unknown) => void,
  runtime: { lastError?: { readonly message: string } | undefined },
) => void;

interface ChromeProbeFixture {
  setMeta: (id: string | undefined) => void;
  setHandler: (handler: ChromeProbeHandler | undefined) => void;
}

function stubChromeProbe(context: TestContext): ChromeProbeFixture {
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  let metaId: string | undefined = 'a'.repeat(32);
  let handler:
    | ((
        message: unknown,
        reply: (value: unknown) => void,
        runtime: { lastError?: { readonly message: string } | undefined },
      ) => void)
    | undefined;
  const runtime: {
    lastError?: { readonly message: string } | undefined;
    sendMessage?:
      | ((
          id: string,
          message: unknown,
          reply: (value: unknown) => void,
        ) => void)
      | undefined;
  } = {};
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      querySelector: (selector: string) =>
        selector === 'meta[name="ventrilo-extension-id"]' &&
        metaId !== undefined
          ? { content: metaId }
          : null,
    },
  });
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: { runtime },
  });
  context.after(() => {
    if (prevDoc === undefined) Reflect.deleteProperty(globalThis, 'document');
    else Object.defineProperty(globalThis, 'document', prevDoc);
    if (prevChrome === undefined) Reflect.deleteProperty(globalThis, 'chrome');
    else Object.defineProperty(globalThis, 'chrome', prevChrome);
  });
  return {
    setMeta(id) {
      metaId = id;
    },
    setHandler(next) {
      handler = next;
      runtime.lastError = undefined;
      runtime.sendMessage =
        next === undefined
          ? undefined
          : (_id, message, reply) => {
              runtime.lastError = undefined;
              handler?.(message, reply, runtime);
            };
    },
  };
}

const replyReconnectReady: ChromeProbeHandler = (_msg, reply) => {
  reply(true);
};
const replyOlderInstalled: ChromeProbeHandler = (msg, reply, rt) => {
  if (
    typeof msg === 'object' &&
    msg !== null &&
    'type' in msg &&
    msg.type === 'reconnect-browser'
  ) {
    rt.lastError = { message: 'The message port closed.' };
    reply(undefined);
    return;
  }
  reply({ installed: true });
};
const replyAbsent: ChromeProbeHandler = (_msg, reply, rt) => {
  rt.lastError = { message: 'Receiving end does not exist.' };
  reply(undefined);
};
const replyHung: ChromeProbeHandler = () => undefined;

void describe('probeLocalBrowser and canProbeLocalExtension', () => {
  void it('distinguishes reconnectable, older installed, and not-detected (uninstalled, missing runtime, timeout)', async (context) => {
    const probe = stubChromeProbe(context);

    // No sendMessage API (clean desktop Chrome without extension, Safari, Firefox, mobile)
    probe.setHandler(undefined);
    assert.equal(canProbeLocalExtension(), false);
    assert.equal(await probeLocalBrowser(25), 'not-detected');

    // Missing extension meta
    probe.setMeta(undefined);
    probe.setHandler(replyReconnectReady);
    assert.equal(canProbeLocalExtension(), false);
    assert.equal(await probeLocalBrowser(25), 'not-detected');

    // Recoverable paired extension
    probe.setMeta('a'.repeat(32));
    assert.equal(canProbeLocalExtension(), true);
    assert.equal(await probeLocalBrowser(25), 'reconnect');

    // Older extension rejects reconnect-browser with lastError, answers extension-installed
    probe.setHandler(replyOlderInstalled);
    assert.equal(await probeLocalBrowser(25), 'connect');

    // No receiving extension or restricted sender
    probe.setHandler(replyAbsent);
    assert.equal(await probeLocalBrowser(25), 'not-detected');

    // Slow/hung service worker timeout -> not-detected
    probe.setHandler(replyHung);
    assert.equal(await probeLocalBrowser(15), 'not-detected');
  });
});

function stubStoreMeta(context: TestContext): {
  set: (value: string | undefined) => void;
} {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  let content: string | undefined;
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      querySelector: (selector: string) =>
        selector === 'meta[name="ventrilo-extension-store"]' &&
        content !== undefined
          ? { content }
          : null,
    },
  });
  context.after(() => {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'document');
    else Object.defineProperty(globalThis, 'document', previous);
  });
  return {
    set(value) {
      content = value;
    },
  };
}

void describe('readExtensionStoreUrl', () => {
  void it('reads only https credential-free store URLs from document meta', (context) => {
    const meta = stubStoreMeta(context);

    meta.set(storeUrl);
    assert.equal(readExtensionStoreUrl(), storeUrl);

    meta.set('javascript:alert(1)');
    assert.equal(readExtensionStoreUrl(), undefined);

    meta.set('https://user@example.com/ext');
    assert.equal(readExtensionStoreUrl(), undefined);

    meta.set(undefined);
    assert.equal(readExtensionStoreUrl(), undefined);
  });
});
