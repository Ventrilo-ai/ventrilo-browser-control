import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  browserPageRequestSchema,
  focusTabResultSchema,
  monitorCapabilitiesResultSchema,
  monitorChatSchema,
  type FocusTabTarget,
  type MonitorChat,
  type MonitorSnapshot,
} from '../../src/monitor/index.ts';
import {
  focusLocalTab,
  identifyLocalMonitor,
} from '../../src/sign-in/browser-identity.ts';
import { getSurface } from '../../extension/agents/app.ts';
import {
  focusableTabTarget,
  type MonitorSurface,
} from '../../extension/agents/surface.ts';

const browserA = '00000000-0000-4000-8000-000000000001';
const browserB = '00000000-0000-4000-8000-000000000002';
const generation = '00000000-0000-4000-8000-000000000003';
const thread = 'a'.repeat(32);

const target: FocusTabTarget = {
  browser: browserA,
  generation,
  thread,
  tab: 42,
};

void it('focus-tab and monitor-capabilities schemas enforce strict contracts', () => {
  assert.deepEqual(
    browserPageRequestSchema.parse({ type: 'focus-tab', ...target, tab: 0 }),
    { type: 'focus-tab', ...target, tab: 0 },
  );
  assert.deepEqual(
    browserPageRequestSchema.parse({ type: 'monitor-capabilities' }),
    { type: 'monitor-capabilities' },
  );
  assert.deepEqual(
    monitorCapabilitiesResultSchema.parse({
      browser: browserA,
      focusTab: true,
    }),
    { browser: browserA, focusTab: true },
  );
  assert.equal(
    browserPageRequestSchema.safeParse({
      type: 'focus-tab',
      ...target,
      tab: -1,
    }).success,
    false,
  );
  assert.equal(
    browserPageRequestSchema.safeParse({
      type: 'focus-tab',
      ...target,
      extra: true,
    }).success,
    false,
  );
  for (const status of ['focused', 'missing', 'unavailable', 'failed'] as const)
    assert.deepEqual(focusTabResultSchema.parse({ status }), { status });
  assert.equal(
    focusTabResultSchema.safeParse({ status: 'other' }).success,
    false,
  );
  // Rollback compatibility: Monitor UI parses chat payloads from an older Worker that omits focusTarget.
  const withoutFocusTarget = monitorChatSchema.parse({
    id: thread,
    task: 'Inspect form',
    report: null,
    agent: 'Codex',
    chat_url: null,
    firstAt: 1,
    lastAt: 2,
    hidden: false,
    pinned: false,
    createdRevision: 0,
    activity: null,
    latestImage: null,
    issue: null,
  });
  assert.equal(withoutFocusTarget.focusTarget, undefined);
});

void it('embedded Monitor surface does not expose local Chrome tab focusing', () => {
  const surface = getSurface();
  assert.equal(surface.kind, 'chatgpt');
  assert.equal(surface.focusTab, undefined);
});

void it('focusableTabTarget gates Go to tab on capability, online local profile, generation, and target ownership', () => {
  const webSurface: MonitorSurface = {
    kind: 'web',
    focusTab: () => Promise.resolve('focused'),
  };
  const chat: MonitorChat = {
    id: thread,
    task: 'Inspect form',
    report: null,
    agent: 'Codex',
    chat_url: null,
    firstAt: 1,
    lastAt: 2,
    hidden: false,
    pinned: false,
    createdRevision: 0,
    activity: null,
    focusTarget: { browser: browserA, tab: 42 },
    latestImage: null,
    issue: null,
  };
  const snapshot = (
    online: boolean,
    includeGeneration = true,
  ): MonitorSnapshot => ({
    ...(includeGeneration ? { generation } : {}),
    browsers: [
      {
        id: browserA,
        version: '1.0.2',
        online,
        lastSeen: 1,
        naming: {
          nickname: null,
          platform: 'mac',
          revision: '00000000-0000-4000-8000-000000000099',
        },
        access: {
          state: 'authorized',
          revision: '00000000-0000-4000-8000-000000000098',
        },
      },
    ],
    chats: [chat],
    tasksEpoch: 1,
    before: null,
    usage: {
      images: 0,
      bytes: 0,
      chats: 1,
    },
  });

  // Matching online, capable local Chrome profile exposes the target.
  assert.deepEqual(
    focusableTabTarget(chat, {
      surface: webSurface,
      localBrowser: browserA,
      canFocusLocalTab: true,
      snapshot: snapshot(true),
    }),
    target,
  );

  // Older extension without focusTab capability hides the button even when online and matching.
  assert.equal(
    focusableTabTarget(chat, {
      surface: webSurface,
      localBrowser: browserA,
      canFocusLocalTab: false,
      snapshot: snapshot(true),
    }),
    null,
  );

  // Offline local browser, different browser profile, missing focusTab surface, or missing generation hide the button.
  assert.equal(
    focusableTabTarget(chat, {
      surface: webSurface,
      localBrowser: browserA,
      canFocusLocalTab: true,
      snapshot: snapshot(false),
    }),
    null,
  );
  assert.equal(
    focusableTabTarget(chat, {
      surface: webSurface,
      localBrowser: browserB,
      canFocusLocalTab: true,
      snapshot: snapshot(true),
    }),
    null,
  );
  assert.equal(
    focusableTabTarget(chat, {
      surface: { kind: 'chatgpt' },
      localBrowser: browserA,
      canFocusLocalTab: true,
      snapshot: snapshot(true),
    }),
    null,
  );
  assert.equal(
    focusableTabTarget(
      { ...chat, focusTarget: null },
      {
        surface: webSurface,
        localBrowser: browserA,
        canFocusLocalTab: true,
        snapshot: snapshot(true),
      },
    ),
    null,
  );
  assert.equal(
    focusableTabTarget(chat, {
      surface: webSurface,
      localBrowser: browserA,
      canFocusLocalTab: true,
      snapshot: snapshot(true, false),
    }),
    null,
  );
});

void it('identifyLocalMonitor detects capable extensions and falls back to identify-browser with focusTab: false on older extensions', async (context) => {
  const extensionId = 'a'.repeat(32);
  let onMessage: (message: unknown) => unknown = () => undefined;
  let lastError: { readonly message: string } | undefined;
  let silent = false;
  let rejectCapabilities = false;
  const sent: unknown[] = [];
  const previousDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    'document',
  );
  const previousChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  context.after(() => {
    if (previousDocument === undefined)
      Reflect.deleteProperty(globalThis, 'document');
    else Object.defineProperty(globalThis, 'document', previousDocument);
    if (previousChrome === undefined)
      Reflect.deleteProperty(globalThis, 'chrome');
    else Object.defineProperty(globalThis, 'chrome', previousChrome);
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      querySelector: (selector: string) =>
        selector === 'meta[name="ventrilo-extension-id"]'
          ? { content: extensionId }
          : null,
    },
  });
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: {
      runtime: {
        get lastError() {
          return lastError;
        },
        sendMessage(
          extension: string,
          message: unknown,
          respond: (value: unknown) => void,
        ) {
          assert.equal(extension, extensionId);
          sent.push(message);
          if (silent) return;
          const rejected =
            rejectCapabilities &&
            typeof message === 'object' &&
            message !== null &&
            'type' in message &&
            message.type === 'monitor-capabilities';
          if (rejected) lastError = { message: 'The message port closed.' };
          respond(rejected ? undefined : onMessage(message));
          if (rejected) lastError = undefined;
        },
      },
    },
  });

  // New extension answers monitor-capabilities in one round-trip.
  onMessage = (message) =>
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === 'monitor-capabilities'
      ? { browser: browserA, focusTab: true }
      : undefined;
  assert.deepEqual(await identifyLocalMonitor(), {
    kind: 'connected',
    browser: browserA,
    focusTab: true,
  });

  // Older extension rejects monitor-capabilities and still answers identify-browser.
  onMessage = (message) =>
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === 'identify-browser'
      ? { browser: browserA }
      : undefined;
  assert.deepEqual(await identifyLocalMonitor(), {
    kind: 'connected',
    browser: browserA,
    focusTab: false,
  });

  // An extension that answers without an identity has no open connection.
  // Chrome delivers that empty answer to the page as `null`.
  for (const empty of [null, undefined]) {
    onMessage = () => empty;
    assert.deepEqual(await identifyLocalMonitor(), { kind: 'disconnected' });
  }

  // An older extension rejects monitor-capabilities; its own identify-browser
  // answer still decides.
  rejectCapabilities = true;
  onMessage = () => null;
  assert.deepEqual(await identifyLocalMonitor(), { kind: 'disconnected' });
  rejectCapabilities = false;

  // An answer of another shape confirms nothing.
  onMessage = () => ({ unexpected: true });
  assert.deepEqual(await identifyLocalMonitor(), { kind: 'unknown' });
  onMessage = () => undefined;

  // An absent extension or a failed delivery confirms nothing.
  lastError = { message: 'Could not establish connection.' };
  assert.deepEqual(await identifyLocalMonitor(), { kind: 'unknown' });
  lastError = undefined;

  // Neither does a reply that never arrives.
  context.mock.timers.enable({ apis: ['setTimeout'] });
  silent = true;
  const delayed = identifyLocalMonitor();
  for (let request = 0; request < 2; request += 1) {
    context.mock.timers.tick(2_000);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  assert.deepEqual(await delayed, { kind: 'unknown' });
  context.mock.timers.reset();
  silent = false;

  // focusLocalTab parses all four statuses and defaults malformed replies to failed.
  let reply: unknown = { status: 'focused' };
  onMessage = () => reply;
  assert.equal(await focusLocalTab(target), 'focused');
  reply = { status: 'missing' };
  assert.equal(await focusLocalTab(target), 'missing');
  reply = { status: 'unavailable' };
  assert.equal(await focusLocalTab(target), 'unavailable');
  reply = { status: 'failed' };
  assert.equal(await focusLocalTab(target), 'failed');
  reply = { unexpected: true };
  assert.equal(await focusLocalTab(target), 'failed');
  reply = undefined;
  assert.equal(await focusLocalTab(target), 'failed');
  assert.ok(sent.length > 0);
});
