import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { buildSync } from 'esbuild';

import type { DocumentSnapshot } from '../../extension/dom-capture/messages.ts';
import {
  browserFailureSchema,
  type PageView,
  type ReloadTabInput,
  type SeePageInput,
  type SeePageResult,
} from '../../src/browser-bridge/index.ts';

const compiled = buildSync({
  stdin: {
    contents:
      "export * from './extension/dom-capture/index.ts';\nexport { useAccountPageExclusions } from './extension/page-privacy.ts';\n",
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'capture',
  define: {
    VENTRILO_CONTENT_BUILD: JSON.stringify('a'.repeat(64)),
    VENTRILO_SCHEDULER_BUILD: JSON.stringify('b'.repeat(64)),
    VENTRILO_RUNTIME_NAMESPACE: JSON.stringify(''),
  },
}).outputFiles[0];
assert.ok(compiled);
const captureSource = compiled.text;

interface ReloadTools {
  reloadTab: (input: ReloadTabInput, signal?: AbortSignal) => Promise<PageView>;
  seePage: (
    input: SeePageInput,
    signal?: AbortSignal,
  ) => Promise<SeePageResult>;
  useAccountPageExclusions: (
    account: string,
    generation: string,
    policy: {
      readonly exclusions: {
        readonly domains: readonly string[];
        readonly pages: readonly string[];
      };
    },
  ) => void;
}

function isReloadTools(value: unknown): value is ReloadTools {
  return (
    typeof value === 'object' &&
    value !== null &&
    'reloadTab' in value &&
    typeof value.reloadTab === 'function' &&
    'seePage' in value &&
    typeof value.seePage === 'function' &&
    'useAccountPageExclusions' in value &&
    typeof value.useAccountPageExclusions === 'function'
  );
}

const snapshot: DocumentSnapshot = {
  html: '<html><body>Reloaded page</body></html>',
  token: 'a'.repeat(16),
  root: {
    layoutWidth: 100,
    layoutHeight: 100,
    innerWidth: 100,
    innerHeight: 100,
    pixelRatio: 1,
    offsetX: 0,
    rootFontSize: 'medium',
    canvasColor: 'white',
    media: {},
    quirks: false,
  },
  missing: [],
};

const settled = {
  ok: true,
  advancedCallbacks: 0,
  pendingCallbacks: 0,
  completedEffects: 0,
  deliveredResizes: 0,
  deliveredIntersections: 0,
  runtimePending: false,
  resizeIssues: [],
  callbackErrors: 0,
};

async function expectBrowserFailure(
  work: () => Promise<unknown>,
  expected: {
    readonly code: string;
    readonly status: 'not-attempted' | 'unknown' | 'succeeded';
    readonly match?: RegExp;
    readonly notMatch?: RegExp;
  },
): Promise<void> {
  await assert.rejects(work, (cause: unknown) => {
    assert.ok(cause instanceof Error);
    if (expected.match !== undefined)
      assert.match(cause.message, expected.match);
    if (expected.notMatch !== undefined)
      assert.doesNotMatch(cause.message, expected.notMatch);
    assert.ok('failure' in cause);
    const parsed = browserFailureSchema.parse(cause.failure);
    assert.equal(parsed.code, expected.code);
    assert.equal(parsed.action?.status, expected.status);
    return true;
  });
}

async function expectErrorMessage(
  work: () => Promise<unknown>,
  matches: readonly RegExp[],
  notMatches: readonly RegExp[] = [],
): Promise<void> {
  await assert.rejects(work, (cause: unknown) => {
    assert.ok(cause instanceof Error);
    for (const pattern of matches) assert.match(cause.message, pattern);
    for (const pattern of notMatches)
      assert.doesNotMatch(cause.message, pattern);
    return true;
  });
}

function createReloadFixture(t: TestContext) {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
  });

  const tabId = 9;
  const updatedListeners = new Set<
    (tab: number, change: chrome.tabs.OnUpdatedInfo) => void
  >();
  const removedListeners = new Set<(tab: number) => void>();
  const documents: string[] = [];

  function emitStatuses(
    ...statuses: readonly ('loading' | 'complete')[]
  ): void {
    for (const status of statuses) {
      for (const listener of updatedListeners) listener(tabId, { status });
    }
  }
  function emitRemoved(): void {
    for (const listener of removedListeners) listener(tabId);
  }

  const state = {
    url: 'https://example.test/bookmarks',
    frameUrl: 'https://example.test/bookmarks',
    incognito: false,
    discarded: false,
    frozen: false,
    status: 'complete',
    documentId: 'doc-1',
    reloadCalls: 0,
    executeCalls: 0,
    failGetFrame: false,
    onGetFrame: () => undefined,
    onReload: () => {
      state.discarded = false;
      state.frozen = false;
      state.status = 'complete';
      state.documentId = 'doc-2';
      emitStatuses('loading', 'complete');
    },
  };

  const topFrame = () => ({
    documentId: state.documentId,
    frameId: 0,
    documentLifecycle: 'active',
    url: state.frameUrl,
    errorOccurred: false,
  });

  function pageReply(command: unknown): unknown {
    assert.ok(
      typeof command === 'object' && command !== null && 'type' in command,
    );
    switch (command.type) {
      case 'begin-observation':
      case 'sample-observation':
        return { type: 'observed', changed: false };
      case 'capture':
        assert.ok('captureId' in command);
        return {
          type: 'captured',
          page: {
            captureId: command.captureId,
            url: state.url,
            title: 'Bookmarks',
            capturedAt: '2026-12-09T00:00:00.000Z',
            settling: 'settled',
            width: 100,
            height: 100,
            elements: [],
            items: [],
          },
        };
      case 'bind-frames':
        return { type: 'frames-bound' };
      case 'end-observation':
        return { type: 'observation-ended', frameOwners: [] };
      case 'capture-status':
        return { type: 'capture-status', settling: 'settled' };
      default:
        return assert.fail(`Unexpected page command ${String(command.type)}`);
    }
  }

  const chrome = {
    storage: { session: { get: () => Promise.resolve({}) } },
    tabs: {
      get: (id: number) => {
        if (id !== tabId) return Promise.reject(new Error('No tab with id.'));
        return Promise.resolve({
          id: tabId,
          url: state.url,
          incognito: state.incognito,
          discarded: state.discarded,
          frozen: state.frozen,
          status: state.status,
        });
      },
      reload: (id: number) => {
        assert.equal(id, tabId);
        state.reloadCalls += 1;
        queueMicrotask(() => {
          state.onReload();
        });
        return Promise.resolve();
      },
      onUpdated: {
        addListener: (
          fn: (tab: number, change: chrome.tabs.OnUpdatedInfo) => void,
        ) => {
          updatedListeners.add(fn);
        },
        removeListener: (
          fn: (tab: number, change: chrome.tabs.OnUpdatedInfo) => void,
        ) => {
          updatedListeners.delete(fn);
        },
      },
      onRemoved: {
        addListener: (fn: (tab: number) => void) => {
          removedListeners.add(fn);
        },
        removeListener: (fn: (tab: number) => void) => {
          removedListeners.delete(fn);
        },
      },
    },
    webNavigation: {
      getFrame: () => {
        state.onGetFrame();
        if (state.failGetFrame)
          return Promise.reject(new Error('Frame unavailable while frozen.'));
        return Promise.resolve(topFrame());
      },
      getAllFrames: () => Promise.resolve([topFrame()]),
    },
    scripting: {
      executeScript({
        func,
        files,
        args = [],
      }: {
        func?: { name: string };
        files?: string[];
        args?: unknown[];
      }) {
        state.executeCalls += 1;
        if (state.discarded || state.frozen)
          return assert.fail(
            'executeScript must not be called while tab is discarded or frozen.',
          );
        if (func === undefined) {
          assert.ok(files?.includes('dom-capture/page-entry.js'));
          return Promise.resolve([
            { documentId: state.documentId, frameId: 0, result: undefined },
          ]);
        }
        let result: unknown;
        switch (func.name) {
          case 'publishChildIdentity':
            result = { nonce: null };
            break;
          case 'runInstalledScheduler':
          case 'runPageScheduler':
            result = settled;
            break;
          case 'runInstalledPage':
          case 'inspectDocument':
            result = pageReply(args[0]);
            break;
          case 'snapshotInstalled':
            result = true;
            break;
          case 'takeSnapshot':
            result = { ok: true, snapshot };
            break;
          default:
            return assert.fail(`Unexpected injection ${func.name}`);
        }
        return Promise.resolve([
          { documentId: state.documentId, frameId: 0, result },
        ]);
      },
    },
    offscreen: {
      Reason: { BLOBS: 'BLOBS' },
      createDocument: () => {
        documents.push('create');
        return Promise.resolve();
      },
      closeDocument: () => {
        documents.push('close');
        return Promise.resolve();
      },
    },
    runtime: {
      getContexts: () =>
        Promise.resolve(documents.at(-1) === 'create' ? [{}] : []),
      sendMessage: () => Promise.resolve({ ok: true, png: 'AA==', drew: true }),
    },
  };

  const tools: unknown = runInNewContext(`${captureSource}\ncapture`, {
    chrome,
    console: { warn: () => undefined },
    AbortController,
    Error,
    Date,
    URL,
    TextEncoder,
    crypto,
    performance: { now: () => Date.now() },
    setTimeout: (callback: () => void, ms?: number) => {
      const timer = setTimeout(callback, ms);
      timers.add(timer);
      return timer;
    },
    clearTimeout,
  });
  assert.ok(isReloadTools(tools));
  return {
    tabId,
    state,
    updatedListeners,
    removedListeners,
    emitStatuses,
    emitRemoved,
    ...tools,
  };
}

void it('reloads a discarded tab without pre-reload script injection and captures the fresh page', async (t) => {
  const { tabId, state, emitStatuses, reloadTab } = createReloadFixture(t);
  state.discarded = true;
  state.status = 'unloaded';
  // Even if the browser coalesces 'loading' and jumps from 'unloaded' to 'complete', reload succeeds.
  state.onReload = () => {
    state.discarded = false;
    state.status = 'complete';
    state.documentId = 'doc-reloaded';
    emitStatuses('complete');
  };

  const page = await reloadTab({ tab: tabId });
  assert.equal(state.reloadCalls, 1);
  assert.equal(page.mode, 'image');
  assert.equal(page.url, state.url);
  assert.equal(page.png, 'AA==');
});

void it('reloads a frozen/sleeping tab without pre-reload script injection and verifies a new top document', async (t) => {
  const { tabId, state, emitStatuses, reloadTab } = createReloadFixture(t);
  state.frozen = true;
  state.documentId = 'doc-frozen';

  // If the reload does not produce a new top documentId, reloadTab rejects explicitly.
  state.onReload = () => {
    state.frozen = false;
    emitStatuses('loading', 'complete');
  };
  await assert.rejects(() => reloadTab({ tab: tabId }), /new top document/u);

  // When reload replaces the top document, reloadTab succeeds and captures it.
  state.frozen = true;
  state.onReload = () => {
    state.frozen = false;
    state.documentId = 'doc-fresh';
    emitStatuses('loading', 'complete');
  };
  const page = await reloadTab({ tab: tabId });
  assert.equal(state.reloadCalls, 2);
  assert.equal(page.mode, 'image');
  assert.equal(page.png, 'AA==');
});

void it('rejects a frozen tab that stays frozen after reload without giving circular reload_tab advice', async (t) => {
  const { tabId, state, emitStatuses, reloadTab } = createReloadFixture(t);
  state.frozen = true;
  state.onReload = () => {
    state.documentId = 'doc-still-frozen';
    emitStatuses('loading', 'complete');
  };

  await expectBrowserFailure(() => reloadTab({ tab: tabId }), {
    code: 'tab-reload-failed',
    status: 'succeeded',
    match: /remained frozen/u,
    notMatch: /Use reload_tab/u,
  });
  assert.equal(state.reloadCalls, 1);
  assert.equal(state.executeCalls, 0);
});

void it('rejects excluded, incognito, and non-HTTP(S) tabs before dispatching reload', async (t) => {
  const { tabId, state, reloadTab, useAccountPageExclusions } =
    createReloadFixture(t);

  // Frozen tab whose top frame is on an excluded domain rejects pre-dispatch.
  useAccountPageExclusions('account-a', 'gen-1', {
    exclusions: { domains: ['bank.test'], pages: [] },
  });
  state.frozen = true;
  state.url = 'https://example.test/ok';
  state.frameUrl = 'https://bank.test/account';

  await expectBrowserFailure(() => reloadTab({ tab: tabId }), {
    code: 'page-private',
    status: 'not-attempted',
  });
  assert.equal(state.reloadCalls, 0);

  // Exclusion policy change arriving while frozen-tab getFrame awaits rejects pre-dispatch.
  state.url = 'https://example.test/newly-excluded';
  state.frameUrl = 'https://example.test/newly-excluded';
  state.onGetFrame = () => {
    useAccountPageExclusions('account-a', 'gen-2', {
      exclusions: { domains: ['example.test'], pages: [] },
    });
  };
  await expectBrowserFailure(() => reloadTab({ tab: tabId }), {
    code: 'page-private',
    status: 'not-attempted',
  });
  state.onGetFrame = () => undefined;
  assert.equal(state.reloadCalls, 0);

  // Incognito and non-HTTP(S) tabs reject before dispatching reload.
  for (const blocked of [
    {
      setup: {
        frozen: false,
        incognito: true,
        url: 'https://allowed.test/private',
        frameUrl: 'https://allowed.test/private',
      },
      match: /non-incognito/u,
    },
    {
      setup: {
        incognito: false,
        url: 'chrome://settings/',
        frameUrl: 'chrome://settings/',
      },
      match: /HTTP\(S\)/u,
    },
  ]) {
    Object.assign(state, blocked.setup);
    await expectErrorMessage(() => reloadTab({ tab: tabId }), [blocked.match]);
    assert.equal(state.reloadCalls, 0);
  }
});

void it('reloads a loaded unfrozen tab, requires loading before complete, and handles remained-discarded, getFrame fallback, post-reload privacy redirect, and abort/removal cleanup', async (t) => {
  const {
    tabId,
    state,
    updatedListeners,
    removedListeners,
    emitStatuses,
    emitRemoved,
    reloadTab,
    useAccountPageExclusions,
  } = createReloadFixture(t);

  // 1. Loaded unfrozen tab: stray 'complete' before 'loading' is ignored; new document succeeds.
  state.documentId = 'doc-loaded-1';
  state.onReload = () => {
    // Stray complete event before loading must not finish early with the old documentId.
    emitStatuses('complete');
    state.documentId = 'doc-loaded-2';
    emitStatuses('loading', 'complete');
  };
  const loadedPage = await reloadTab({ tab: tabId });
  assert.equal(loadedPage.mode, 'image');
  assert.equal(state.reloadCalls, 1);

  // 2. Frozen tab where webNavigation.getFrame rejects falls back to previousDocumentId = null and reloads.
  state.frozen = true;
  state.failGetFrame = true;
  state.onReload = () => {
    state.frozen = false;
    state.failGetFrame = false;
    state.documentId = 'doc-after-fallback';
    emitStatuses('loading', 'complete');
  };
  const fallbackPage = await reloadTab({ tab: tabId });
  assert.equal(fallbackPage.mode, 'image');

  // 3. Tab remaining discarded after reload rejects without circular reload_tab advice.
  state.discarded = true;
  state.status = 'unloaded';
  const execBeforeDiscarded = state.executeCalls;
  state.onReload = () => {
    emitStatuses('complete');
  };
  await expectBrowserFailure(() => reloadTab({ tab: tabId }), {
    code: 'tab-reload-failed',
    status: 'succeeded',
    match: /remained discarded/u,
    notMatch: /Use reload_tab/u,
  });
  assert.equal(state.executeCalls, execBeforeDiscarded);

  // 4. Post-reload redirect to an excluded URL preserves code='page-private' and action.status='succeeded'.
  useAccountPageExclusions('account-a', 'gen-3', {
    exclusions: { domains: ['secret.test'], pages: [] },
  });
  state.discarded = false;
  state.status = 'complete';
  state.url = 'https://example.test/ok';
  state.frameUrl = 'https://example.test/ok';
  state.onReload = () => {
    state.url = 'https://secret.test/redirected';
    state.frameUrl = 'https://secret.test/redirected';
    state.documentId = 'doc-secret';
    emitStatuses('loading', 'complete');
  };
  await expectBrowserFailure(() => reloadTab({ tab: tabId }), {
    code: 'page-private',
    status: 'succeeded',
  });

  // 5. Aborting signal during reload rejects promptly and cleans up all listeners.
  state.url = 'https://example.test/ok';
  state.frameUrl = 'https://example.test/ok';
  const abortController = new AbortController();
  state.onReload = () => {
    abortController.abort();
  };
  await assert.rejects(
    () => reloadTab({ tab: tabId }, abortController.signal),
    /connection ended/u,
  );
  assert.equal(updatedListeners.size, 0);
  assert.equal(removedListeners.size, 0);

  // 6. Tab closing during reload rejects promptly and cleans up all listeners.
  state.onReload = () => {
    emitRemoved();
  };
  await assert.rejects(
    () => reloadTab({ tab: tabId }),
    /closed during reload/u,
  );
  assert.equal(updatedListeners.size, 0);
  assert.equal(removedListeners.size, 0);
});

void it('gives seePage distinct actionable recovery errors for discarded, frozen, and incognito tabs', async (t) => {
  const { tabId, state, seePage } = createReloadFixture(t);

  for (const testCase of [
    {
      setup: { discarded: true, frozen: false, incognito: false },
      matches: [/discarded/u, /reload_tab/u],
      notMatches: [],
    },
    {
      setup: { discarded: false, frozen: true, incognito: false },
      matches: [/frozen\/asleep/u, /reload_tab/u, /wake it in place/u],
      notMatches: [],
    },
    {
      setup: { discarded: false, frozen: false, incognito: true },
      matches: [/non-incognito/u],
      notMatches: [/reload_tab/u],
    },
  ]) {
    Object.assign(state, testCase.setup);
    await expectErrorMessage(
      () => seePage({ tab: tabId }),
      testCase.matches,
      testCase.notMatches,
    );
  }
});
