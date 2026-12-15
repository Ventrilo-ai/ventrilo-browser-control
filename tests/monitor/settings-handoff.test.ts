import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { it, type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  MonitorStaleViewerError,
  type MonitorBrowser,
  type MonitorSnapshot,
} from '../../src/monitor/index.ts';
import {
  hostedSettingsUrl,
  settingsSection,
  type SettingsSection,
} from '../../extension/agents/navigation.ts';
import {
  createMonitorState,
  createStaticMonitorStore,
  withMonitorTsxHooks,
} from './ui-test-helpers.ts';

const { Settings } = await withMonitorTsxHooks(async () => {
  const { Settings: SettingsComponent } =
    await import('../../extension/agents/settings.tsx');
  return { Settings: SettingsComponent };
});

async function loadEmbeddedClient(stubKey: string, suffix: string) {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '../../extension/agents/client.ts') {
        const resolved = nextResolve(specifier, context);
        return {
          shortCircuit: true,
          url: `${resolved.url}?embedded-test=${suffix}`,
        };
      }
      if (
        specifier === './host.ts' &&
        context.parentURL?.includes(`embedded-test=${suffix}`)
      )
        return {
          shortCircuit: true,
          url: `data:text/javascript,export const monitorHost = globalThis.${stubKey};`,
        };
      return nextResolve(specifier, context);
    },
  });
  try {
    return await import('../../extension/agents/client.ts');
  } finally {
    hooks.deregister();
  }
}

const generation = '5acd0eb4-f393-45c4-891c-afc8da10c126';
const browser: MonitorBrowser = {
  id: '00000000-0000-4000-8000-000000000002',
  version: '0.84.0',
  online: true,
  lastSeen: 1_800_000_000_000,
  naming: { nickname: 'Work Chrome', platform: 'mac', revision: generation },
  access: { state: 'authorized', revision: generation },
};
const snapshot: MonitorSnapshot = {
  generation,
  tasksEpoch: 1,
  chats: [],
  before: null,
  browsers: [browser],
  usage: { images: 4, bytes: 2048, chats: 2 },
};

function withLocation(t: TestContext, href: string): void {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: new URL(href),
  });
  t.after(() => {
    if (prior === undefined) Reflect.deleteProperty(globalThis, 'location');
    else Object.defineProperty(globalThis, 'location', prior);
  });
}

function renderSettings(
  section: SettingsSection,
  options: {
    readonly embedded: boolean;
    readonly webMonitorUrl?: string | undefined;
  },
): string {
  const state = createMonitorState([browser], [], 'online', true, generation);
  const store = createStaticMonitorStore(state);
  return renderToStaticMarkup(
    createElement(Settings, {
      section,
      email: 'user@example.test',
      webMonitorUrl: options.webMonitorUrl,
      signOutAction: options.embedded ? undefined : '/signout',
      navigate: () => undefined,
      state,
      store,
      setupUrl: options.embedded ? 'https://mcp.ventrilo.ai/setup' : '/setup',
      accountDeletionUrl: undefined,
      connectedAppsAvailable: true,
      embedded: options.embedded,
    }),
  );
}

void it('uses ?settings= hosted handoff links in embedded Settings and fails closed on invalid webMonitorUrl', (t) => {
  withLocation(t, 'https://mcp.ventrilo.ai/monitor/#section=browsers');
  const webMonitorUrl = 'https://mcp.ventrilo.ai/monitor/';

  const embeddedAccess = renderSettings('browsers', {
    embedded: true,
    webMonitorUrl,
  });
  assert.match(embeddedAccess, /Rename Work Chrome/u);
  assert.doesNotMatch(embeddedAccess, /Disconnect Work Chrome/u);
  assert.match(embeddedAccess, /Disconnect a browser/u);
  assert.match(embeddedAccess, /Revoke AI app access/u);
  assert.match(
    embeddedAccess,
    /href="https:\/\/mcp\.ventrilo\.ai\/monitor\/\?settings=browsers"[^>]*target="_blank"[^>]*rel="noreferrer"/u,
  );

  const embeddedPrivacy = renderSettings('privacy', {
    embedded: true,
    webMonitorUrl,
  });
  assert.match(embeddedPrivacy, /Blocked sites/u);
  assert.match(embeddedPrivacy, /Manage blocked sites/u);
  assert.match(embeddedPrivacy, /Usage analytics/u);
  assert.match(embeddedPrivacy, /Delete Ventrilo history and files/u);
  assert.doesNotMatch(embeddedPrivacy, />Delete Ventrilo data</u);
  assert.doesNotMatch(embeddedPrivacy, /Add blocked site/u);
  assert.match(
    embeddedPrivacy,
    /href="https:\/\/mcp\.ventrilo\.ai\/monitor\/\?settings=privacy"[^>]*target="_blank"[^>]*rel="noreferrer"/u,
  );

  const embeddedAccount = renderSettings('account', {
    embedded: true,
    webMonitorUrl,
  });
  assert.match(
    embeddedAccount,
    /href="https:\/\/mcp\.ventrilo\.ai\/monitor\/\?settings=account"/u,
  );

  // Malformed, non-HTTPS, or credentialed webMonitorUrl omits handoff anchors without throwing.
  for (const invalid of [
    '',
    'not-a-url',
    'http://mcp.ventrilo.ai/monitor/',
    'javascript:alert(1)',
    'https://user:pass@mcp.ventrilo.ai/monitor/',
  ]) {
    const rendered = renderSettings('privacy', {
      embedded: true,
      webMonitorUrl: invalid,
    });
    assert.doesNotMatch(rendered, /Manage privacy in browser/u, invalid);
    assert.doesNotMatch(rendered, />Delete Ventrilo data</u, invalid);
  }

  // Hosted Account sign-out handoff also omits invalid webMonitorUrl without throwing.
  assert.doesNotMatch(
    renderSettings('account', {
      embedded: true,
      webMonitorUrl: 'javascript:alert(1)',
    }),
    /Open in browser/u,
  );

  const hostedAccess = renderSettings('browsers', { embedded: false });
  assert.match(hostedAccess, /Rename Work Chrome/u);
  assert.match(hostedAccess, /Disconnect Work Chrome/u);

  const hostedPrivacy = renderSettings('privacy', { embedded: false });
  assert.match(hostedPrivacy, />Delete Ventrilo data</u);
  assert.doesNotMatch(hostedPrivacy, /Manage privacy in browser/u);
});

function withDocument(t: TestContext): void {
  const priorDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const document = Object.assign(new EventTarget(), { hidden: false });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: document,
  });
  t.after(() => {
    if (priorDocument === undefined)
      Reflect.deleteProperty(globalThis, 'document');
    else Object.defineProperty(globalThis, 'document', priorDocument);
  });
}

let embeddedFixtureCounter = 0;

async function createEmbeddedMonitorFixture(
  t: TestContext,
  handlers: {
    readonly appJson: (path: string, body?: unknown) => Promise<unknown>;
    readonly appImageUrl?: (
      id: string,
      signal: AbortSignal,
      viewerGeneration?: string,
    ) => Promise<string>;
  },
) {
  const id = String(++embeddedFixtureCounter);
  const stubKey = `__ventriloTestEmbeddedHost${id}`;
  Object.defineProperty(globalThis, stubKey, {
    configurable: true,
    value: {
      connectMonitorApp: () => Promise.resolve(),
      disposeMonitorApp: () => undefined,
      appJson: handlers.appJson,
      appImageUrl:
        handlers.appImageUrl ??
        (() => Promise.resolve('data:image/png;base64,AA==')),
    },
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, stubKey);
  });

  const embeddedModule = await loadEmbeddedClient(stubKey, id);
  let endedReason: string | undefined;
  const client = embeddedModule.createMonitorClient({
    snapshot: () => undefined,
    status: () => undefined,
    error: () => undefined,
    ended: (reason) => {
      endedReason = reason;
    },
  });
  t.after(() => {
    client.dispose();
  });

  return {
    client,
    module: embeddedModule,
    endedReason: () => endedReason,
  };
}

void it('attaches viewer_generation on embedded reads/mutations/images, expires on MonitorStaleViewerError, and refuses hosted-only actions', async (t) => {
  withDocument(t);

  const jsonCalls: { readonly path: string; readonly body: unknown }[] = [];
  const imageCalls: {
    readonly id: string;
    readonly viewerGeneration: string | undefined;
  }[] = [];
  let staleNext = false;
  const { client, module, endedReason } = await createEmbeddedMonitorFixture(
    t,
    {
      appJson: (path, body) => {
        jsonCalls.push({ path, body });
        if (staleNext) return Promise.reject(new MonitorStaleViewerError());
        if (path.startsWith('/monitor/state')) return Promise.resolve(snapshot);
        if (path.startsWith('/monitor/pin'))
          return Promise.resolve({ accepted: true, futureField: 1 });
        if (path.startsWith('/monitor/connected-apps'))
          return Promise.resolve({
            connected: false,
            apps: [],
            futureField: 1,
          });
        return Promise.resolve({});
      },
      appImageUrl: (id, _signal, viewerGeneration) => {
        imageCalls.push({ id, viewerGeneration });
        if (staleNext) return Promise.reject(new MonitorStaleViewerError());
        return Promise.resolve('data:image/png;base64,AA==');
      },
    },
  );

  client.connect();
  await setImmediate();
  await setImmediate();
  // Bootstrap state read had no viewer_generation yet.
  assert.equal(
    new URL(jsonCalls[0]?.path ?? '', 'https://monitor').searchParams.has(
      'viewer_generation',
    ),
    false,
  );

  // Subsequent everyday mutations, reads, and images attach viewer_generation.
  await client.pin('a'.repeat(32), true);
  assert.equal(
    new URL(jsonCalls.at(-1)?.path ?? '', 'https://monitor').searchParams.get(
      'viewer_generation',
    ),
    generation,
  );
  await client.readConnectedApps();
  assert.equal(
    new URL(jsonCalls.at(-1)?.path ?? '', 'https://monitor').searchParams.has(
      'viewer_generation',
    ),
    false,
  );
  const imgUrl = await module.historyImageUrl(
    '00000000-0000-4000-8000-000000000001',
  );
  assert.equal(imgUrl, 'data:image/png;base64,AA==');
  assert.equal(imageCalls[0]?.viewerGeneration, generation);

  // Hosted-only security-boundary operations fail closed without invoking appJson.
  const beforeDenied = jsonCalls.length;
  await assert.rejects(client.deleteBrowserData(), /hosted Monitor/iu);
  await assert.rejects(client.editPageExclusions(), /hosted Monitor/iu);
  await assert.rejects(client.revokeConnectedApp('g1'), /hosted Monitor/iu);
  await assert.rejects(
    client.removeBrowser({ browser: browser.id, revision: generation }),
    /hosted Monitor/iu,
  );
  assert.equal(jsonCalls.length, beforeDenied);

  // MonitorStaleViewerError ends the embedded viewer immediately.
  staleNext = true;
  await assert.rejects(client.pin('a'.repeat(32), false), /session ended/iu);
  assert.equal(endedReason(), 'expired');
});

void it('binds cold-start readUsageAnalytics generation and expires instead of resurrecting on 410 stale save', async (t) => {
  withDocument(t);

  const pendingState = Promise.withResolvers<unknown>();
  let usageReads = 0;
  const { client, endedReason } = await createEmbeddedMonitorFixture(t, {
    appJson: (path, body) => {
      if (path.startsWith('/monitor/state')) return pendingState.promise;
      if (path.startsWith('/monitor/usage-analytics') && body === undefined) {
        usageReads += 1;
        return Promise.resolve({
          enabled: true,
          generation,
          privacySignal: false,
          futureFlag: true,
        });
      }
      if (path.startsWith('/monitor/usage-analytics') && body !== undefined)
        return Promise.reject(new MonitorStaleViewerError());
      return Promise.resolve({});
    },
  });

  client.connect();
  await setImmediate();
  // Cold-start readUsageAnalytics resolves before /monitor/state finishes.
  const settings = await client.readUsageAnalytics();
  assert.equal(settings.generation, generation);
  assert.equal(usageReads, 1);

  // Stale 410 on saveUsageAnalytics expires the viewer immediately and blocks any retry read.
  await assert.rejects(
    client.saveUsageAnalytics({ enabled: false, generation }),
    /session ended/iu,
  );
  assert.equal(endedReason(), 'expired');
  await assert.rejects(client.readUsageAnalytics(), /Reconnect/iu);
  assert.equal(usageReads, 1);
  pendingState.resolve(snapshot);
});

void it('hostedSettingsUrl strips fragments and settingsSection reads ?settings= while prioritizing #section=', (t) => {
  assert.equal(
    hostedSettingsUrl('privacy', 'https://mcp.ventrilo.ai/monitor/#chat=abc'),
    'https://mcp.ventrilo.ai/monitor/?settings=privacy',
  );
  assert.equal(
    hostedSettingsUrl(
      'browsers',
      'https://mcp.ventrilo.ai/monitor/?settings=account#section=privacy',
    ),
    'https://mcp.ventrilo.ai/monitor/?settings=browsers',
  );
  assert.equal(hostedSettingsUrl('account', undefined), undefined);
  for (const invalid of [
    '',
    'not-a-url',
    'http://mcp.ventrilo.ai/monitor/#chat=abc',
    'https://user:pass@mcp.ventrilo.ai/monitor/#chat=abc',
  ])
    assert.equal(hostedSettingsUrl('privacy', invalid), undefined, invalid);

  withLocation(t, 'https://mcp.ventrilo.ai/monitor/');
  const setLocation = (href: string): void => {
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: new URL(href),
    });
  };
  for (const section of ['browsers', 'privacy', 'account'] as const) {
    setLocation(`https://mcp.ventrilo.ai/monitor/?settings=${section}`);
    assert.equal(settingsSection(), section);
  }
  setLocation('https://mcp.ventrilo.ai/monitor/?settings=unknown');
  assert.equal(settingsSection(), null);
  setLocation(
    'https://mcp.ventrilo.ai/monitor/?settings=privacy#section=browsers',
  );
  assert.equal(settingsSection(), 'browsers');
  setLocation(
    'https://mcp.ventrilo.ai/monitor/?settings=privacy#section=unknown',
  );
  assert.equal(settingsSection(), null);
});

void it('cold-start expireIfStale expires via activeExpire while monitorViewer is unbound and does not expire after dispose()', async (t) => {
  withDocument(t);

  // Cold-start stale rejection on a generation-carrying call before monitorViewer binds.
  const pendingStateA = Promise.withResolvers<unknown>();
  const fixtureA = await createEmbeddedMonitorFixture(t, {
    appJson: (path, body) => {
      if (path.startsWith('/monitor/state')) return pendingStateA.promise;
      if (path.startsWith('/monitor/usage-analytics') && body !== undefined)
        return Promise.reject(new MonitorStaleViewerError('cold-stale'));
      return Promise.resolve({});
    },
  });

  fixtureA.client.connect();
  await setImmediate();
  await assert.rejects(
    fixtureA.client.saveUsageAnalytics({ enabled: false, generation }),
    (cause) =>
      cause instanceof Error &&
      /session ended/iu.test(cause.message) &&
      cause.cause instanceof MonitorStaleViewerError,
  );
  assert.equal(fixtureA.endedReason(), 'expired');
  await assert.rejects(fixtureA.client.readUsageAnalytics(), /Reconnect/iu);
  pendingStateA.resolve(snapshot);

  // Post-dispose() stale rejection clears activeExpire and must neither expire nor wrap.
  const pendingStateB = Promise.withResolvers<unknown>();
  const pendingSaveB = Promise.withResolvers<unknown>();
  const fixtureB = await createEmbeddedMonitorFixture(t, {
    appJson: (path, body) => {
      if (path.startsWith('/monitor/state')) return pendingStateB.promise;
      if (path.startsWith('/monitor/usage-analytics') && body !== undefined)
        return pendingSaveB.promise;
      return Promise.resolve({});
    },
  });

  fixtureB.client.connect();
  await setImmediate();
  const inFlightSave = fixtureB.client.saveUsageAnalytics({
    enabled: false,
    generation,
  });
  await setImmediate();
  fixtureB.client.dispose();
  const lateStale = new MonitorStaleViewerError('late-after-dispose');
  pendingSaveB.reject(lateStale);
  await assert.rejects(inFlightSave, (cause) => cause === lateStale);
  assert.equal(fixtureB.endedReason(), undefined);
  pendingStateB.resolve(snapshot);
});

void it('historyImageUrl expires the embedded viewer on MonitorStaleViewerError', async (t) => {
  withDocument(t);

  let imageCalls = 0;
  const { client, module, endedReason } = await createEmbeddedMonitorFixture(
    t,
    {
      appJson: (path) =>
        path.startsWith('/monitor/state')
          ? Promise.resolve(snapshot)
          : Promise.resolve({}),
      appImageUrl: () => {
        imageCalls += 1;
        return Promise.reject(new MonitorStaleViewerError('stale-image'));
      },
    },
  );

  client.connect();
  await setImmediate();
  await setImmediate();

  await assert.rejects(
    module.historyImageUrl('00000000-0000-4000-8000-000000000001'),
    /session ended/iu,
  );
  assert.equal(endedReason(), 'expired');
  assert.equal(imageCalls, 1);

  await assert.rejects(
    module.historyImageUrl('00000000-0000-4000-8000-000000000002'),
    /session ended/iu,
  );
  assert.equal(imageCalls, 1);
});

void it('guards embedded mutations before monitorViewer binds and expires on accountSetting cross-generation mismatch', async (t) => {
  withDocument(t);

  const pendingState = Promise.withResolvers<unknown>();
  const otherGeneration = '00000000-0000-4000-8000-000000000099';
  const jsonCalls: { readonly path: string; readonly body: unknown }[] = [];
  const { client, module, endedReason } = await createEmbeddedMonitorFixture(
    t,
    {
      appJson: (path, body) => {
        jsonCalls.push({ path, body });
        if (path.startsWith('/monitor/state')) return pendingState.promise;
        if (path.startsWith('/monitor/usage-analytics'))
          return Promise.resolve({
            enabled: true,
            generation: otherGeneration,
            privacySignal: false,
          });
        return Promise.resolve({ accepted: true });
      },
    },
  );

  client.connect();
  await setImmediate();
  const callsBeforeMutations = jsonCalls.length;
  await assert.rejects(
    client.pin('a'.repeat(32), true),
    /Connect and load the monitor before applying this change\./u,
  );
  await assert.rejects(
    client.visibility('a'.repeat(32), true),
    /Connect and load the monitor before applying this change\./u,
  );
  await assert.rejects(
    client.linkChat('a'.repeat(32), null),
    /Connect and load the monitor before applying this change\./u,
  );
  await assert.rejects(
    client.deleteChat('a'.repeat(32), 1),
    /Connect and load the monitor before applying this change\./u,
  );
  module.recordChatLinkAction('open_chat_clicked');
  await setImmediate();
  assert.equal(jsonCalls.length, callsBeforeMutations);

  // Bind monitorViewer via /monitor/state, then verify recordChatLinkAction sends
  // viewer_generation and a mismatched generation from accountSetting expires the viewer.
  pendingState.resolve(snapshot);
  await setImmediate();
  await setImmediate();

  module.recordChatLinkAction('open_chat_clicked');
  await setImmediate();
  assert.equal(
    jsonCalls.at(-1)?.path,
    `/monitor/chat-link-interaction?viewer_generation=${generation}`,
  );

  await assert.rejects(client.readUsageAnalytics(), /session ended/iu);
  assert.equal(endedReason(), 'expired');
});
