import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { App, type McpUiHostContext } from '@modelcontextprotocol/ext-apps';
import { AppBridge } from '@modelcontextprotocol/ext-apps/app-bridge';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  appJson,
  appImageUrl,
  connectMonitorApp,
  disposeMonitorApp,
  getSurface,
} from '../../extension/agents/app.ts';
import { MonitorStaleViewerError } from '../../src/monitor/index.ts';

void test('embedded presentation pins its originating task independently of expanded navigation and RPC results', async (context) => {
  const task = 'a'.repeat(32);
  const other = 'b'.repeat(32);
  const webMonitorUrl = 'https://ventrilo.test/monitor/';
  let webMonitorMeta = webMonitorUrl;
  const setupMonitorUrl = `${webMonitorUrl}?account_stamp=account-a`;
  let url = new URL('about:blank');
  const events = new EventTarget();
  const page = new EventTarget();
  const properties = new Map<string, PropertyDescriptor | undefined>();
  let accountDeletionMeta: string | undefined =
    'https://chat.ventrilo.ai/delete-account';
  function global(name: string, value: unknown): void {
    properties.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  global('window', events);
  global('localStorage', { getItem: () => null });
  global(
    'document',
    Object.assign(page, {
      documentElement: { style: { setProperty: () => undefined } },
      querySelector: (selector: string) => {
        if (selector === 'meta[name="ventrilo-monitor"]')
          return { content: webMonitorMeta };
        if (
          selector === 'meta[name="ventrilo-account-deletion"]' &&
          accountDeletionMeta !== undefined
        )
          return { content: accountDeletionMeta };
        return null;
      },
    }),
  );
  global('location', {
    get href() {
      return url.href;
    },
  });
  global('history', {
    replaceState(_state: unknown, _unused: string, next: string | URL) {
      url = new URL(next, url);
    },
  });
  global('PopStateEvent', Event);
  const connection: { current?: App } = {};
  let transport = InMemoryTransport.createLinkedPair()[0];
  const originalConnect = context.mock.method(App.prototype, 'connect');
  context.mock.method(
    App.prototype,
    'connect',
    function (this: App, ...args: Parameters<App['connect']>) {
      connection.current = this;
      return originalConnect.call(this, transport, args[1]);
    },
  );
  let sizingStarted = 0;
  let sizingStopped = 0;
  context.mock.method(App.prototype, 'setupSizeChangedNotifications', () => {
    sizingStarted++;
    return () => {
      sizingStopped++;
    };
  });
  const bridges: AppBridge[] = [];
  context.after(async () => {
    disposeMonitorApp();
    await connection.current?.close();
    for (const bridge of bridges) await bridge.close();
    for (const [name, prior] of properties) {
      if (prior === undefined) Reflect.deleteProperty(globalThis, name);
      else Object.defineProperty(globalThis, name, prior);
    }
  });
  const errors: unknown[] = [];
  const browserLinks: string[] = [];
  const serverCalls: { name: string; arguments: unknown }[] = [];
  async function host(
    hostContext: McpUiHostContext,
    capabilities: {
      readonly serverTools: Record<string, never>;
      readonly downloadFile?: Record<string, never>;
    } = { serverTools: {} },
  ): Promise<AppBridge> {
    const pair = InMemoryTransport.createLinkedPair();
    transport = pair[0];
    const bridge = new AppBridge(
      null,
      { name: 'Monitor test', version: '1.0' },
      capabilities,
      { hostContext },
    );
    bridges.push(bridge);
    bridge.onopenlink = ({ url }) => {
      browserLinks.push(url);
      return Promise.resolve({});
    };
    bridge.oncalltool = (params) => {
      serverCalls.push({ name: params.name, arguments: params.arguments });
      const request = z
        .object({ request: z.object({ kind: z.string() }) })
        .parse(params.arguments).request;
      return Promise.resolve({
        content: [],
        _meta: {
          monitor:
            request.kind === 'image' ? { png: 'AA==' } : { fixture: true },
        },
      });
    };
    await bridge.connect(pair[1]);
    await connectMonitorApp(
      () => undefined,
      () => undefined,
      (cause) => {
        errors.push(cause);
      },
    );
    return bridge;
  }
  const modes = [
    'inline',
    'fullscreen',
  ] satisfies McpUiHostContext['availableDisplayModes'];
  assert.equal(getSurface().inlineTask, null);
  const first = await host({ availableDisplayModes: modes });
  assert.equal(sizingStarted, 1);
  assert.equal(
    getSurface().inlineTask,
    null,
    'advertised modes do not establish fullscreen',
  );
  assert.equal(getSurface().webMonitorUrl, undefined);
  assert.equal(
    getSurface().accountDeletionUrl,
    'https://chat.ventrilo.ai/delete-account',
  );
  await first.sendToolInput({ arguments: { activity_id: 'fixture' } });
  await first.sendToolResult({
    content: [],
    _meta: {
      monitorTask: { chat: task },
    },
  });
  await setImmediate();
  assert.equal(getSurface().inlineTask, task);
  assert.equal(url.hash, '#chat=' + task);
  assert.deepEqual(browserLinks, [], 'ordinary tool results stay in the host');

  first.setHostContext({
    displayMode: 'fullscreen',
    availableDisplayModes: modes,
  });
  await setImmediate();
  assert.equal(getSurface().inlineTask, undefined);
  assert.equal(getSurface().webMonitorUrl, webMonitorUrl);
  assert.equal(
    getSurface().accountDeletionUrl,
    'https://chat.ventrilo.ai/delete-account',
  );
  assert.equal(getSurface().signOutAction, undefined);
  assert.equal(getSurface().taskChat?.chat, task);
  assert.equal(sizingStopped, 1, 'fullscreen stops intrinsic size reporting');
  url.hash = 'chat=' + other;
  events.dispatchEvent(new Event('popstate'));
  assert.equal(
    url.hash,
    '#chat=' + other,
    'fullscreen navigation remains independent of origin',
  );
  assert.deepEqual(await appJson('/monitor/state'), { fixture: true });
  assert.equal(
    getSurface().accountDeletionUrl,
    'https://chat.ventrilo.ai/delete-account',
  );
  assert.equal(
    getSurface().taskChat?.chat,
    task,
    'RPC responses do not deliver originating toolresult notifications',
  );
  assert.equal(url.hash, '#chat=' + other);

  serverCalls.length = 0;
  const generation = '00000000-0000-4000-8000-000000000003';
  await appJson(
    `/monitor/state?browser_metadata=1&activity_control=2&viewer_generation=${generation}`,
  );
  await appJson(
    `/monitor/chat?activity_control=2&chat=${task}&viewer_generation=${generation}`,
  );
  const browserName = {
    browser: '00000000-0000-4000-8000-000000000002',
    nickname: 'Work laptop',
    revision: generation,
  };
  await assert.rejects(
    appJson('/monitor/browser-name?browser_metadata=1', browserName),
  );
  await appJson(
    `/monitor/browser-name?browser_metadata=1&viewer_generation=${generation}`,
    browserName,
  );
  // Security-boundary account mutations and page-exclusions reads are rejected before RPC dispatch.
  const removal = {
    browser: browserName.browser,
    revision: browserName.revision,
  };
  await assert.rejects(
    appJson(`/monitor/browser-remove?viewer_generation=${generation}`, removal),
  );
  const exclusions = {
    revision: 2,
    exclusions: { domains: [], pages: ['https://private.example/settings'] },
  };
  await assert.rejects(appJson('/monitor/page-exclusions'));
  await assert.rejects(appJson('/monitor/page-exclusions', exclusions));
  await assert.rejects(
    appJson(
      `/monitor/page-exclusions?viewer_generation=${generation}`,
      exclusions,
    ),
  );
  await assert.rejects(
    appJson(`/monitor/connected-app-revoke?viewer_generation=${generation}`, {
      id: 'grant-1',
    }),
  );
  const stop = { chat: task, createdRevision: 5, action: 'stop' };
  const controlPath = '/monitor/activity-control?activity_control=4';
  const controlWithGeneration = `${controlPath}&viewer_generation=${generation}`;
  await assert.rejects(appJson(controlPath, stop));
  await assert.rejects(
    appJson(controlWithGeneration, { ...stop, action: 'start' }),
  );
  await appJson(controlWithGeneration, stop);
  await assert.rejects(
    appJson('/monitor/delete?browser_metadata=1&activity_control=2', {
      chat: task,
      createdRevision: 5,
    }),
  );
  await appJson(
    `/monitor/delete?browser_metadata=1&activity_control=2&viewer_generation=${generation}`,
    {
      chat: task,
      createdRevision: 5,
    },
  );
  await assert.rejects(
    appJson(`/monitor/delete-data?viewer_generation=${generation}`, {}),
  );
  await assert.rejects(appJson('/monitor/delete-account', {}));
  await assert.rejects(
    appJson(`/monitor/delete-account?viewer_generation=${generation}`, {}),
  );
  await appJson(
    `/monitor/history?page_status=1&calls=1&chat=${task}&viewer_generation=${generation}`,
  );
  const image = '00000000-0000-4000-8000-000000000001';
  assert.equal(
    await appImageUrl(image, new AbortController().signal, generation),
    'data:image/png;base64,AA==',
  );
  assert.deepEqual(serverCalls, [
    {
      name: 'monitor_read',
      arguments: {
        request: {
          kind: 'state',
          browser_metadata: '1',
          activity_control: '2',
          viewer_generation: generation,
        },
      },
    },
    {
      name: 'monitor_read',
      arguments: {
        request: {
          kind: 'chat',
          chat: task,
          activity_control: '2',
          viewer_generation: generation,
        },
      },
    },
    {
      name: 'monitor_update',
      arguments: {
        request: {
          kind: 'browser-name',
          ...browserName,
          browser_metadata: '1',
          viewer_generation: generation,
        },
      },
    },
    {
      name: 'monitor_update',
      arguments: {
        request: {
          kind: 'activity-control',
          ...stop,
          activity_control: '4',
          viewer_generation: generation,
        },
      },
    },
    {
      name: 'monitor_update',
      arguments: {
        request: {
          kind: 'delete',
          browser_metadata: '1',
          activity_control: '2',
          chat: task,
          createdRevision: 5,
          viewer_generation: generation,
        },
      },
    },
    {
      name: 'monitor_read',
      arguments: {
        request: {
          kind: 'history',
          page_status: '1',
          calls: '1',
          chat: task,
          viewer_generation: generation,
        },
      },
    },
    {
      name: 'monitor_read',
      arguments: {
        request: {
          kind: 'image',
          id: image,
          viewer_generation: generation,
        },
      },
    },
  ]);

  // Stale viewer error metadata translates into MonitorStaleViewerError with or without isError.
  const previousHandler = first.oncalltool;
  first.oncalltool = () =>
    Promise.resolve({
      isError: true,
      content: [{ type: 'text', text: 'This monitor session ended.' }],
      _meta: { monitor: { stale: true } },
    });
  await assert.rejects(
    appJson(`/monitor/state?viewer_generation=${generation}`),
    MonitorStaleViewerError,
  );
  first.oncalltool = () =>
    Promise.resolve({
      content: [],
      _meta: { monitor: { stale: true, extra: 1 } },
    });
  await assert.rejects(
    appJson(`/monitor/state?viewer_generation=${generation}`),
    MonitorStaleViewerError,
  );
  first.oncalltool = previousHandler;

  let pops = 0;
  events.addEventListener('popstate', () => {
    pops++;
  });
  first.setHostContext({ displayMode: 'inline', availableDisplayModes: modes });
  await setImmediate();
  assert.equal(getSurface().inlineTask, task);
  assert.equal(getSurface().taskChat, undefined);
  assert.equal(getSurface().webMonitorUrl, undefined);
  assert.equal(
    getSurface().accountDeletionUrl,
    'https://chat.ventrilo.ai/delete-account',
  );
  assert.equal(url.hash, '#chat=' + task);
  assert.equal(pops, 1, 'mode change publishes one corrected selection');
  assert.equal(sizingStarted, 2, 'inline restarts intrinsic size reporting');
  await appJson(controlWithGeneration, stop);
  assert.deepEqual(serverCalls.at(-1), {
    name: 'monitor_update',
    arguments: {
      request: {
        kind: 'activity-control',
        ...stop,
        activity_control: '4',
        viewer_generation: browserName.revision,
      },
    },
  });
  first.setHostContext({ displayMode: 'inline', availableDisplayModes: modes });
  await setImmediate();
  assert.equal(pops, 1, 'unchanged origin does not dispatch another selection');
  assert.equal(
    sizingStarted,
    2,
    'context updates do not duplicate size observers',
  );
  url.hash = 'chat=' + other;
  events.dispatchEvent(new Event('popstate'));
  assert.equal(
    url.hash,
    '#chat=' + task,
    'inline browser navigation is corrected before later listeners',
  );
  assert.equal(
    pops,
    2,
    'pinning during popstate does not recursively dispatch',
  );

  assert.ok(connection.current);
  await connection.current.close();
  assert.equal(sizingStopped, 2, 'disconnect stops size reporting');
  assert.equal(
    getSurface().inlineTask,
    task,
    'disconnect retains the originating task',
  );
  const second = await host({
    displayMode: 'inline',
    availableDisplayModes: modes,
  });
  assert.equal(
    getSurface().inlineTask,
    task,
    'reconnect does not blank the origin',
  );
  assert.equal(sizingStarted, 3);
  await second.sendToolInput({ arguments: {} });
  await second.sendToolResult({ content: [] });
  await setImmediate();
  assert.equal(
    getSurface().inlineTask,
    null,
    'a global originating entry selects no task',
  );
  assert.equal(url.hash, '#chat=');
  await appJson('/monitor/state');
  assert.equal(getSurface().inlineTask, null);

  assert.ok(connection.current);
  await connection.current.close();
  assert.equal(sizingStopped, 3);
  const third = await host({
    displayMode: 'fullscreen',
    availableDisplayModes: ['fullscreen'],
  });
  await third.sendToolInput({ arguments: { activity_id: 'other' } });
  await third.sendToolResult({
    content: [],
    _meta: { monitorTask: { chat: other } },
  });
  await setImmediate();
  assert.equal(getSurface().inlineTask, undefined);
  assert.equal(
    getSurface().taskChat,
    undefined,
    'return requires inline support',
  );
  third.setHostContext({
    displayMode: 'fullscreen',
    availableDisplayModes: modes,
  });
  await setImmediate();
  const taskChat = getSurface().taskChat;
  assert.ok(taskChat);
  assert.equal(
    taskChat.chat,
    other,
    'a new validated originating result replaces the origin',
  );
  accountDeletionMeta = 'https://user:pass@chat.ventrilo.ai/delete-account';
  third.setHostContext({
    displayMode: 'fullscreen',
    availableDisplayModes: modes,
    theme: 'dark',
  });
  await setImmediate();
  assert.equal(
    getSurface().accountDeletionUrl,
    undefined,
    'credentialed account deletion URLs are ignored',
  );
  accountDeletionMeta = 'http://insecure.example/delete-account';
  third.setHostContext({
    displayMode: 'fullscreen',
    availableDisplayModes: modes,
    theme: 'light',
  });
  await setImmediate();
  assert.equal(
    getSurface().accountDeletionUrl,
    undefined,
    'non-https account deletion URLs are ignored',
  );
  accountDeletionMeta = 'https://chat.ventrilo.ai/delete-account';
  third.setHostContext({
    displayMode: 'fullscreen',
    availableDisplayModes: modes,
    theme: 'dark',
  });
  await setImmediate();
  assert.equal(
    getSurface().accountDeletionUrl,
    'https://chat.ventrilo.ai/delete-account',
  );
  // Credentialed openBrowserMonitor URLs match .origin/.pathname and must still be rejected.
  await third.sendToolResult({
    content: [],
    _meta: {
      openBrowserMonitor:
        'https://user:pass@ventrilo.test/monitor/?account_stamp=account-a',
    },
  });
  await setImmediate();
  assert.deepEqual(
    browserLinks,
    [],
    'credentialed openBrowserMonitor must not open',
  );
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof Error);
  assert.ok(errors[0].cause instanceof Error);
  assert.match(errors[0].cause.message, /setup link does not match/iu);
  errors.length = 0;

  await third.sendToolResult({
    content: [],
    _meta: { openBrowserMonitor: setupMonitorUrl },
  });
  await third.sendToolResult({
    content: [],
    _meta: { openBrowserMonitor: setupMonitorUrl },
  });
  await setImmediate();
  assert.deepEqual(
    browserLinks,
    [setupMonitorUrl],
    'the setup result opens the hosted Monitor once',
  );
  await third.sendToolResult({
    content: [],
    _meta: { monitorTask: { chat: other } },
  });
  await setImmediate();
  third.onrequestdisplaymode = ({ mode }) => {
    assert.equal(mode, 'inline');
    third.setHostContext({ displayMode: mode, availableDisplayModes: modes });
    return Promise.resolve({ mode });
  };
  await taskChat.open();
  await setImmediate();
  assert.equal(getSurface().inlineTask, other);
  assert.equal(getSurface().downloadFile, undefined);
  assert.equal(sizingStarted, 4);
  // Invalid or credentialed ventrilo-monitor meta values are ignored by readWebMonitorUrl.
  const priorWebMonitor = webMonitorMeta;
  for (const invalid of [
    '',
    'not-a-url',
    'http://ventrilo.test/monitor/',
    'javascript:alert(1)',
    'https://user:pass@ventrilo.test/monitor/',
  ]) {
    webMonitorMeta = invalid;
    third.setHostContext({
      displayMode: 'fullscreen',
      availableDisplayModes: modes,
      theme: 'light',
    });
    await setImmediate();
    assert.equal(getSurface().webMonitorUrl, undefined, invalid);
  }
  webMonitorMeta = priorWebMonitor;
  third.setHostContext({
    displayMode: 'fullscreen',
    availableDisplayModes: modes,
    theme: 'dark',
  });
  await setImmediate();
  assert.equal(getSurface().webMonitorUrl, webMonitorUrl);

  // openLink rejects non-HTTPS, credentialed, or unallowlisted schemes and forwards https:/claude: links.
  class FakeElement {
    readonly anchor: {
      readonly target: string;
      readonly href: string;
      readonly hasAttribute: (name: string) => boolean;
    };
    constructor(href: string | null) {
      this.anchor = {
        target: '_blank',
        href: href ?? '',
        hasAttribute: (name: string) => name === 'href' && href !== null,
      };
    }
    closest(selector: string) {
      return selector === 'a' ? this.anchor : null;
    }
  }
  global('Element', FakeElement);
  const beforeClicks = browserLinks.length;
  for (const blocked of [
    'javascript:alert(1)',
    'http://ventrilo.test/monitor/',
    'https://user:pass@ventrilo.test/monitor/',
    'file:///etc/passwd',
    'claude://evil.example/x',
  ]) {
    const click = new Event('click', { cancelable: true });
    Object.defineProperty(click, 'target', {
      value: new FakeElement(blocked),
    });
    page.dispatchEvent(click);
    assert.equal(click.defaultPrevented, true, blocked);
  }
  assert.equal(browserLinks.length, beforeClicks);
  assert.equal(errors.length, 5);
  errors.length = 0;

  for (const allowed of [
    'https://ventrilo.test/monitor/?settings=privacy',
    'claude://code/continue?session=local_1234',
  ]) {
    const click = new Event('click', { cancelable: true });
    Object.defineProperty(click, 'target', {
      value: new FakeElement(allowed),
    });
    page.dispatchEvent(click);
    assert.equal(click.defaultPrevented, true, allowed);
  }
  await setImmediate();
  assert.deepEqual(browserLinks.slice(beforeClicks), [
    'https://ventrilo.test/monitor/?settings=privacy',
    'claude://code/continue?session=local_1234',
  ]);

  // Verify embedded downloadFile host capability gating, multi-chunk base64, and denied outcome.
  await third.close();
  await setImmediate();
  const downloader = await host(
    { displayMode: 'fullscreen', availableDisplayModes: modes },
    { serverTools: {}, downloadFile: {} },
  );
  const hostDownload = getSurface().downloadFile;
  assert.ok(hostDownload !== undefined);
  const downloads: unknown[] = [];
  let downloadMode: 'ok' | 'deny' | 'timeout' | 'other-error' = 'ok';
  downloader.ondownloadfile = (params) => {
    downloads.push(params);
    if (downloadMode === 'timeout') {
      return Promise.reject(new Error('Request timed out'));
    }
    if (downloadMode === 'other-error') {
      return Promise.reject(new Error('Disk full'));
    }
    return Promise.resolve(downloadMode === 'deny' ? { isError: true } : {});
  };
  const largeBytes = new Uint8Array(70_000);
  for (let i = 0; i < largeBytes.length; i++) largeBytes[i] = i & 0xff;
  const started = await hostDownload(
    new Blob([largeBytes], { type: 'video/mp4' }),
    'my clip 16x9.mp4',
  );
  assert.equal(started, 'started');
  const downloadParamsSchema = z.object({
    contents: z.array(
      z.object({
        type: z.literal('resource'),
        resource: z.object({
          uri: z.string(),
          mimeType: z.string(),
          blob: z.string(),
        }),
      }),
    ),
  });
  const firstDownload = downloadParamsSchema.parse(downloads[0]);
  const firstItem = firstDownload.contents[0];
  assert.ok(firstItem !== undefined);
  assert.equal(firstItem.resource.uri, 'file:///my%20clip%2016x9.mp4');
  assert.equal(firstItem.resource.mimeType, 'video/mp4');
  assert.deepEqual(
    new Uint8Array(Buffer.from(firstItem.resource.blob, 'base64')),
    largeBytes,
  );
  downloadMode = 'deny';
  const denied = await hostDownload(
    new Blob([new Uint8Array([1, 2])]),
    'clip.bin',
  );
  assert.equal(denied, 'denied');
  const secondDownload = downloadParamsSchema.parse(downloads[1]);
  assert.equal(
    secondDownload.contents[0]?.resource.mimeType,
    'application/octet-stream',
  );
  downloadMode = 'timeout';
  await assert.rejects(
    hostDownload(new Blob([new Uint8Array([1, 2])]), 'slow.mp4'),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /host did not confirm the download in time/);
      assert.ok(error.cause instanceof Error);
      assert.match(error.cause.message, /timed out/i);
      return true;
    },
  );
  downloadMode = 'other-error';
  await assert.rejects(
    hostDownload(new Blob([new Uint8Array([1, 2])]), 'fail.mp4'),
    /Disk full/,
  );

  disposeMonitorApp();
  assert.equal(getSurface().accountDeletionUrl, undefined);
  assert.equal(getSurface().downloadFile, undefined);
  assert.equal(sizingStopped, 4, 'disposal stops intrinsic size reporting');
  assert.deepEqual(errors, []);
});
