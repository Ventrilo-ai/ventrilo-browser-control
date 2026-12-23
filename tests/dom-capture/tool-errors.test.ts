import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { buildSync } from 'esbuild';

import type {
  ClickTransition,
  DocumentSnapshot,
  RenderRequest,
} from '../../extension/dom-capture/messages.ts';
import {
  browserFailureSchema,
  type BrowserFailure,
  type ClickSequenceInput,
  type ClickPointsResult,
  type DragInput,
  type InspectVideoInput,
  type InspectVideoResult,
  type PageView,
  type PointInput,
  type PressKeyInput,
  type SampleVideoInput,
  type SampleVideoResult,
  type SeePageInput,
  type SeePageResult,
  type SeekVideoInput,
  type SeekVideoResult,
} from '../../src/browser-bridge/index.ts';
import { compilePageFunctions } from './page-functions.ts';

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

interface CaptureTools {
  pressKey: (input: PressKeyInput) => Promise<SeePageResult>;
  clickSequence: (input: ClickSequenceInput) => Promise<ClickPointsResult>;
  seePage: (input: SeePageInput) => Promise<SeePageResult>;
  click: (input: PointInput) => Promise<PageView>;
  drag: (input: DragInput) => Promise<PageView>;
  seekVideo: (
    input: SeekVideoInput,
    signal?: AbortSignal,
  ) => Promise<SeekVideoResult>;
  inspectVideo: (
    input: InspectVideoInput,
    signal?: AbortSignal,
  ) => Promise<InspectVideoResult>;
  sampleVideo: (
    input: SampleVideoInput,
    signal?: AbortSignal,
  ) => Promise<SampleVideoResult>;
  captureMonitorObservation: (
    tab: number,
    signal?: AbortSignal,
  ) => Promise<{
    readonly response_status?: number;
    readonly png: string;
    readonly title: string;
    readonly url: string;
  }>;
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

function isCaptureTools(value: unknown): value is CaptureTools {
  return (
    typeof value === 'object' &&
    value !== null &&
    'seePage' in value &&
    typeof value.seePage === 'function' &&
    'pressKey' in value &&
    typeof value.pressKey === 'function' &&
    'clickSequence' in value &&
    typeof value.clickSequence === 'function' &&
    'click' in value &&
    typeof value.click === 'function' &&
    'drag' in value &&
    typeof value.drag === 'function' &&
    'seekVideo' in value &&
    typeof value.seekVideo === 'function' &&
    'inspectVideo' in value &&
    typeof value.inspectVideo === 'function' &&
    'sampleVideo' in value &&
    typeof value.sampleVideo === 'function' &&
    'captureMonitorObservation' in value &&
    typeof value.captureMonitorObservation === 'function' &&
    'useAccountPageExclusions' in value &&
    typeof value.useAccountPageExclusions === 'function'
  );
}

const tab = 3;
const url = 'https://capture.test/';
const childNonce = '9ba7f01f-1ff1-44f6-b990-d24075eab751';
const top = {
  documentId: 'top',
  frameId: 0,
  documentLifecycle: 'active',
  url,
  errorOccurred: false,
};
const child = {
  ...top,
  documentId: 'child',
  frameId: 1,
  parentDocumentId: top.documentId,
};
const bounds = { x: 10, y: 10, width: 20, height: 20 };
const frame = {
  type: 'frame',
  elementId: 2,
  rect: bounds,
  clip: bounds,
  width: 20,
  height: 20,
};
const snapshot: DocumentSnapshot = {
  html: '<html><body>Parent page</body></html>',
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
const diagnostic = 'Page-provided diagnostic.';

function captureFixture(t: TestContext, includeChild = false) {
  // The offscreen document stays open for a while after a render; its timer
  // must not outlive the test.
  const timers = new Set<ReturnType<typeof setTimeout>>();
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
  });
  const renders: (RenderRequest & { readonly holdMs: number })[] = [];
  const warnings: unknown[][] = [];
  // Offscreen documents created and closed, in order.
  const documents: string[] = [];
  const monitorLeases: string[] = [];
  const state: {
    scheduler: (documentId: string) => unknown;
    observation?: () => { changed: boolean };
    render: (request: RenderRequest) => Promise<unknown>;
    clicks: number;
    drags: number;
    interruptDrag?: boolean;
    executeScripts: number;
    seeks: number;
    seekReply: { readonly currentTime: number; readonly duration: number };
    videoTargetCalls: number;
    inspects: number;
    samples: number;
    sampleReply: {
      readonly captureMethod:
        'live' | 'cors-decoder' | 'hidden-decoder' | 'vtt-thumbnails';
      readonly restoredTime: number | null;
      readonly restoreError?: string;
      readonly viewInvalidated?: boolean;
    };
    contexts?: () => Promise<unknown[]>;
    beforeFrame?: () => Promise<void> | void;
    loading?: ReadonlySet<number>;
    onPageCommand?: (command: unknown) => void | Promise<void>;
    observations: number;
    missingHelperProbes?: number;
    installMonitorHelper?: Promise<undefined>;
    cleanupMs?: number;
    endMonitor?: (documentId: string) => void;
    onSeek?: () => void;
    onInspect?: () => void;
    onSample?: () => unknown;
    onValidate?: (rejectOpaqueCover: boolean) => unknown;
    hangSeek?: boolean;
    hangSeekHelperInstall?: boolean;
    validateCoverChecks: number;
    navigateOnClick?: string;
    editorClick?: ClickTransition;
    onKey?: (binding: unknown) => void;
    topStatus?: number;
    topDocumentId: string;
    childDocumentId: string;
    topUrl: string;
    topLifecycle: string;
    childUrl: string;
    childLifecycle: string;
    pendingUrl?: string;
  } = {
    scheduler: () => settled,
    observations: 0,
    render: () => Promise.resolve({ ok: true, png: 'AA==', drew: true }),
    clicks: 0,
    drags: 0,
    executeScripts: 0,
    seeks: 0,
    seekReply: { currentTime: 10, duration: 30 },
    videoTargetCalls: 0,
    inspects: 0,
    samples: 0,
    sampleReply: { captureMethod: 'live', restoredTime: 5 },
    validateCoverChecks: 0,
    topDocumentId: top.documentId,
    childDocumentId: child.documentId,
    topUrl: top.url,
    topLifecycle: top.documentLifecycle,
    childUrl: child.url,
    childLifecycle: child.documentLifecycle,
  };
  const currentTop = (tabId = tab) => ({
    ...top,
    documentId: tabId === tab ? state.topDocumentId : 'top-' + String(tabId),
    url: state.topUrl,
    documentLifecycle: state.topLifecycle,
  });
  const currentChild = () => ({
    ...child,
    documentId: state.childDocumentId,
    url: state.childUrl,
    documentLifecycle: state.childLifecycle,
  });
  function pageReply(
    command: unknown,
    isChild: boolean,
    documentId: string,
  ): unknown {
    assert.ok(
      typeof command === 'object' && command !== null && 'type' in command,
    );
    if (state.missingHelperProbes !== undefined) {
      state.missingHelperProbes++;
      return { type: 'page-helper-missing' };
    }
    const parentTitle =
      documentId === 'destination' ? 'Destination' : 'Parent page';
    switch (command.type) {
      case 'begin-monitor-capture':
        if (state.installMonitorHelper) return { type: 'page-helper-missing' };
        monitorLeases.push(documentId);
        return { type: 'monitor-capture-begun' };
      case 'end-monitor-capture':
        state.endMonitor?.(documentId);
        return { type: 'monitor-capture-ended' };
      case 'begin-observation':
        state.observations++;
        return { type: 'observed', changed: false };
      case 'sample-observation':
        return {
          type: 'observed',
          ...(state.observation?.() ?? { changed: false }),
        };
      case 'capture':
        assert.ok('captureId' in command && 'settling' in command);
        return {
          type: 'captured',
          page: {
            response_status: isChild ? 403 : state.topStatus,
            captureId: command.captureId,
            url,
            title: isChild ? 'Child page' : parentTitle,
            capturedAt: '2026-01-01T00:00:00.000Z',
            settling: command.settling,
            width: isChild ? bounds.width : 100,
            height: isChild ? bounds.height : 100,
            elements: [],
            items: includeChild && !isChild ? [frame] : [],
          },
        };
      case 'bind-frames':
        return { type: 'frames-bound' };
      case 'end-observation':
        return {
          type: 'observation-ended',
          frameOwners:
            includeChild && !isChild
              ? [{ status: 'available', elementId: 2, nonce: childNonce }]
              : [],
        };
      case 'extract-text':
        return {
          type: 'text-extracted',
          page: {
            mode: 'text',
            url,
            title: 'read',
            text: 'ok',
            scope: 'loaded_top_document',
            limited_by: 'none',
            omitted_subtrees: {
              hidden: 0,
              chrome: 0,
              embedded_documents: 0,
              graphics: 0,
            },
          },
        };
      case 'capture-status':
        return { type: 'capture-status', settling: 'settled' };
      case 'frame':
        return {
          type: 'frame',
          rect: frame.rect,
          clip: frame.clip,
          width: frame.width,
          height: frame.height,
        };
      case 'target': {
        if ('videoTarget' in command && command.videoTarget === true) {
          state.videoTargetCalls += 1;
        }
        assert.ok(
          'x' in command &&
            typeof command.x === 'number' &&
            'y' in command &&
            typeof command.y === 'number',
        );
        const hitsChild =
          includeChild &&
          !isChild &&
          command.x >= bounds.x &&
          command.x < bounds.x + bounds.width &&
          command.y >= bounds.y &&
          command.y < bounds.y + bounds.height;
        return {
          type: 'target',
          elementId: hitsChild ? 2 : 1,
          frame: hitsChild,
        };
      }
      case 'validate': {
        const rejectCover =
          'rejectOpaqueCover' in command && command.rejectOpaqueCover === true;
        if (rejectCover) state.validateCoverChecks += 1;
        if (state.onValidate !== undefined) {
          const override = state.onValidate(rejectCover);
          if (override !== undefined) return override;
        }
        return { type: 'validated' };
      }
      case 'release-capture':
        if (state.navigateOnClick && state.clicks)
          state.topDocumentId = state.navigateOnClick;
        return { type: 'capture-released' };
      case 'press-key':
        state.onKey?.(
          'editorClick' in command ? command.editorClick : undefined,
        );
        return { type: 'key-pressed' };
      case 'click':
        state.clicks += 1;
        return {
          type: 'clicked',
          transition: state.editorClick ?? null,
          timings: { totalMs: 0, validationMs: 0, eventsMs: 0 },
        };
      case 'drag':
        state.drags++;
        return state.interruptDrag
          ? {
              type: 'error',
              error: 'The drag path changed during input.',
              rejection: null,
            }
          : { type: 'dragged' };
      case 'seek-video':
        if (state.hangSeekHelperInstall) return { type: 'page-helper-missing' };
        state.seeks += 1;
        state.onSeek?.();
        return {
          type: 'sought-video',
          currentTime: state.seekReply.currentTime,
          duration: state.seekReply.duration,
        };
      case 'inspect-video':
        state.inspects += 1;
        state.onInspect?.();
        return {
          type: 'inspected-video',
          result: {
            covered: false,
            current_time: 5,
            duration: 60,
            live: false,
            paused: true,
            ended: false,
            muted: false,
            ready_state: 4,
            network_state: 1,
            loading: false,
            video_width: 1280,
            video_height: 720,
            cross_origin: null,
            source_kind: 'same-origin',
            buffered: [{ start: 0, end: 60 }],
            seekable: [{ start: 0, end: 60 }],
            tracks: [],
            selected_track: null,
            thumbnail_cues: 0,
            total_cues: 0,
            truncated: false,
            cues: [],
            chapters: [],
          },
        };
      case 'sample-video': {
        state.samples += 1;
        if (state.onSample !== undefined) {
          const override = state.onSample();
          if (override !== undefined) return override;
        }
        const inputSent = state.sampleReply.captureMethod === 'live';
        return {
          type: 'sampled-video',
          viewInvalidated: state.sampleReply.viewInvalidated ?? false,
          result: {
            png: 'AA==',
            width: 640,
            height: 360,
            cols: 2,
            rows: 1,
            tile_width: 311,
            tile_height: 175,
            duration: 60,
            original_time: 5,
            restored_time: state.sampleReply.restoredTime,
            ...(state.sampleReply.restoreError === undefined
              ? {}
              : { restore_error: state.sampleReply.restoreError }),
            video_width: 1280,
            video_height: 720,
            capture_method: state.sampleReply.captureMethod,
            input: inputSent ? 'sent' : 'not_sent',
            frames: [
              { index: 0, requested_time: 10, actual_time: 10, status: 'ok' },
            ],
          },
        };
      }
      default:
        return assert.fail(`Unexpected page command ${String(command.type)}`);
    }
  }

  const chrome = {
    storage: { session: { get: () => Promise.resolve({}) } },
    tabs: {
      get: (id: number) =>
        Promise.resolve({
          url,
          ...(state.pendingUrl === undefined
            ? {}
            : { pendingUrl: state.pendingUrl }),
          incognito: false,
          discarded: false,
          status: state.loading?.has(id) ? 'loading' : 'complete',
        }),
      onUpdated: {
        addListener: () => undefined,
        removeListener: () => undefined,
      },
      onRemoved: {
        addListener: () => undefined,
        removeListener: () => undefined,
      },
    },
    webNavigation: {
      getFrame: async ({
        tabId,
        documentId,
      }: {
        tabId: number;
        documentId: string;
      }) => {
        await state.beforeFrame?.();
        const activeChild = currentChild();
        return documentId === activeChild.documentId
          ? activeChild
          : currentTop(tabId);
      },
      getAllFrames: async () => {
        await state.beforeFrame?.();
        return includeChild ? [currentTop(), currentChild()] : [currentTop()];
      },
    },
    scripting: {
      executeScript({
        target,
        func,
        files,
        args = [],
      }: {
        target: { tabId?: number; documentIds?: string[]; frameIds?: number[] };
        func?: { name: string };
        files?: string[];
        args?: unknown[];
      }) {
        state.executeScripts += 1;
        const activeChild = currentChild();
        const isChild =
          target.documentIds?.[0] === activeChild.documentId ||
          target.frameIds?.[0] === activeChild.frameId;
        const source = isChild ? activeChild : currentTop(target.tabId);
        if (func === undefined) {
          if (files?.includes('dom-capture/pdf.js') === true)
            return Promise.resolve([]);
          if (files?.includes('dom-capture/page-entry.js') === true) {
            if (state.installMonitorHelper) {
              const installed = state.installMonitorHelper;
              delete state.installMonitorHelper;
              return installed.then(() => []);
            }
            if (state.hangSeekHelperInstall) return unanswered();
            return Promise.resolve([
              {
                documentId: source.documentId,
                frameId: source.frameId,
                result: undefined,
              },
            ]);
          }
          return assert.fail(`Unexpected file injection ${String(files)}`);
        }
        let result: unknown;
        switch (func.name) {
          case 'publishChildIdentity':
            result = {
              nonce: isChild ? childNonce : null,
              ...(source.documentId === 'pdf' ? { pdf: true } : {}),
            };
            break;
          case 'func':
            assert.equal(source.documentId, 'pdf');
            result = {
              url,
              png: 'AA==',
              pageNumber: 1,
              total: 1,
              found: false,
              complete: true,
            };
            break;
          case 'runInstalledScheduler':
          case 'runPageScheduler':
            result = state.scheduler(source.documentId);
            break;
          case 'runInstalledPage':
          case 'inspectDocument':
            if (
              state.hangSeek &&
              typeof args[0] === 'object' &&
              args[0] !== null &&
              'type' in args[0] &&
              args[0].type === 'seek-video'
            )
              return unanswered();
            result = pageReply(args[0], isChild, source.documentId);
            break;
          case 'snapshotInstalled':
            result = true;
            break;
          case 'takeSnapshot':
            result = {
              ok: true,
              snapshot: isChild
                ? {
                    ...snapshot,
                    html: `<html><body>Child tab ${String(target.tabId ?? 0)}</body></html>`,
                    root: {
                      ...snapshot.root,
                      layoutWidth: bounds.width,
                      layoutHeight: bounds.height,
                      innerWidth: bounds.width,
                      innerHeight: bounds.height,
                    },
                  }
                : {
                    ...snapshot,
                    html: `<html><body>Parent tab ${String(target.tabId ?? 0)}</body></html>`,
                  },
            };
            break;
          case 'runPopupRelay':
            result = { ok: true, urls: [] };
            break;
          default:
            return assert.fail(`Unexpected injection ${func.name}`);
        }
        const resolveReply = (): Promise<
          { documentId: string; frameId: number; result: unknown }[]
        > =>
          Promise.resolve(result).then((resolved) => [
            {
              documentId: source.documentId,
              frameId: source.frameId,
              result: resolved,
            },
          ]);
        const command =
          typeof args[0] === 'object' && args[0] && 'type' in args[0]
            ? args[0].type
            : undefined;
        const delay = state.onPageCommand?.(command);
        if (delay) return delay.then(resolveReply);
        if (state.cleanupMs && command === 'end-monitor-capture')
          return new Promise((resolve) =>
            setTimeout(() => {
              resolve(resolveReply());
            }, state.cleanupMs),
          );
        return resolveReply();
      },
    },
    offscreen: {
      Reason: { BLOBS: 'BLOBS' },
      createDocument: () => {
        documents.push('create');
        return Promise.resolve();
      },
      closeDocument: () => {
        if (documents.at(-1) !== 'create')
          return Promise.reject(new Error('No current offscreen document.'));
        documents.push('close');
        return Promise.resolve();
      },
    },
    runtime: {
      // An offscreen document is open after a creation not yet closed.
      getContexts: () =>
        state.contexts?.() ??
        Promise.resolve(documents.at(-1) === 'create' ? [{}] : []),
      sendMessage: (request: RenderRequest) => {
        renders.push({ ...request, holdMs: request.deadline - Date.now() });
        return state.render(request);
      },
    },
  };
  const tools: unknown = runInNewContext(`${captureSource}\ncapture`, {
    chrome,
    console: { warn: (...args: unknown[]) => warnings.push(args) },
    AbortController,
    AbortSignal,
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
  assert.ok(isCaptureTools(tools));
  return { state, renders, warnings, documents, monitorLeases, ...tools };
}

const overrun =
  'Rendering this document’s image exceeded its time limit and was stopped.';
const previouslyOverran =
  'Rendering this document’s image previously exceeded its time limit.';
const unanswered = (): Promise<never> => new Promise(() => undefined);

// Capture's timers and deadlines read the mocked clock; this advances it
// until `work` settles.
async function advanceUntilSettled<T>(
  t: TestContext,
  work: Promise<T>,
): Promise<T> {
  const progress = { settled: false };
  const settle = (): void => {
    progress.settled = true;
  };
  work.then(settle, settle);
  const deadline = Date.now() + 60_000;
  while (!progress.settled) {
    assert.ok(Date.now() < deadline, 'fixture exceeded one simulated minute');
    t.mock.timers.tick(50);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return work;
}

void it('keeps observing unmarked delayed changes through the full budget when layout is uncertain', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, seePage } = captureFixture(t);
  const warnings = [
    'reserved scrollbar gutters',
    'scrollbar-dependent box geometry',
  ];
  state.scheduler = () => ({ ...settled, resizeIssues: warnings });
  for (const delay of [1400, 1800]) {
    const start = Date.now();
    let arrived = false;
    state.observation = () => {
      const changed = !arrived && Date.now() - start >= delay;
      arrived ||= changed;
      return { changed };
    };
    const page = await advanceUntilSettled(t, seePage({ tab }));
    assert.equal(arrived, true);
    assert.equal(page.mode, 'image');
    assert.equal(page.settling, 'changing');
    assert.deepEqual(
      Array.from(page.background_layout_incomplete ?? []),
      warnings,
    );
    assert.ok(Date.now() - start >= 2000);
  }
});

void it('keeps the full budget for queued work, changing warnings and other limitations', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, seePage } = captureFixture(t);
  const warning = { ...settled, resizeIssues: ['reserved scrollbar gutters'] };
  let alternate = false;
  for (const scheduler of [
    () => ({ ...warning, runtimePending: true }),
    () => ({ ...warning, pendingCallbacks: 1 }),
    () => ({ ...warning, deliveredIntersections: 1 }),
    () => ({
      ...warning,
      resizeIssues: [...warning.resizeIssues, 'vertical writing modes'],
    }),
    () => ({ ...warning, resizeIssues: [diagnostic] }),
    () => {
      alternate = !alternate;
      return alternate
        ? warning
        : { ...warning, resizeIssues: ['scrollbar-dependent box geometry'] };
    },
  ]) {
    state.scheduler = scheduler;
    const start = Date.now();
    const page = await advanceUntilSettled(t, seePage({ tab }));
    assert.equal(page.mode, 'image');
    assert.equal(page.settling, 'changing');
    assert.ok(Date.now() - start >= 2000);
    assert.equal(JSON.stringify(page).includes(diagnostic), false);
  }
});

void it('waits for a fresh quiet interval after a layout warning clears', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, seePage } = captureFixture(t);
  for (const duration of [0, 400]) {
    const until = Date.now() + duration;
    state.scheduler = () =>
      Date.now() <= until
        ? { ...settled, resizeIssues: ['reserved scrollbar gutters'] }
        : settled;
    const page = await advanceUntilSettled(t, seePage({ tab }));
    assert.equal(page.mode, 'image');
    assert.equal(page.settling, 'settled');
    assert.equal(page.background_layout_incomplete, undefined);
    assert.ok(Date.now() - until >= 250 && Date.now() - until < 500);
  }
});

void it('requests an extension reload if the installed page helper still mismatches', async (t) => {
  const { state, seePage, renders } = captureFixture(t);
  state.missingHelperProbes = 0;
  await assert.rejects(
    seePage({ tab, mode: 'text' }),
    /Reload Ventrilo in chrome:\/\/extensions/u,
  );
  assert.equal(state.missingHelperProbes, 2);
  assert.deepEqual(renders, []);
  delete state.missingHelperProbes;
  assert.equal((await seePage({ tab, mode: 'text' })).mode, 'text');
});

void it('reports a fixed capture error for failed and malformed scheduler replies', async (t) => {
  const { state, seePage, renders, warnings } = captureFixture(t);
  for (const reply of [
    { ok: false, error: diagnostic },
    { ok: false, error: diagnostic.repeat(30) },
    { ...settled, [diagnostic]: true },
  ]) {
    state.scheduler = () => reply;
    await assert.rejects(seePage({ tab }), (error: unknown) => {
      assert.ok(error instanceof Error && 'failure' in error);
      assert.equal(error.message, 'The page scheduler failed.');
      assert.deepEqual(browserFailureSchema.parse(error.failure), {
        stage: 'dispatch',
        code: 'page-capture-failed',
        action: { status: 'not-attempted', result: null },
      });
      return true;
    });
  }
  assert.deepEqual(renders, []);
  assert.deepEqual(warnings[0], ['The page scheduler failed.', diagnostic]);
  assert.ok(warnings[1]?.[1] instanceof Error);
  assert.ok(warnings[2]?.[1] instanceof Error);
});

void it('uses only the top response for action and Monitor screenshots', async (t) => {
  const { state, seePage, captureMonitorObservation } = captureFixture(t, true);
  assert.equal((await seePage({ tab })).response_status, undefined);
  assert.equal(
    (await captureMonitorObservation(tab)).response_status,
    undefined,
  );
  state.topStatus = 429;
  assert.equal((await seePage({ tab })).response_status, 429);
  assert.equal((await captureMonitorObservation(tab)).response_status, 429);
});

void it('labels only the failed frame in the returned parent image', async (t) => {
  const { state, seePage, renders } = captureFixture(t, true);
  state.scheduler = (documentId) =>
    documentId === child.documentId
      ? { ok: false, error: diagnostic }
      : settled;
  const result = await seePage({ tab });
  assert.equal(result.mode, 'image');
  assert.equal(result.title, 'Parent page');
  assert.equal(renders.length, 1);
  assert.deepEqual(structuredClone(renders[0]?.overlays), [
    {
      type: 'unavailable',
      elementId: 2,
      rect: bounds,
      clip: bounds,
      reason: 'The page scheduler failed.',
    },
  ]);
});

void it('rejects a drag crossing an unavailable child before sending input even with both endpoints clear', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, seePage, drag, renders } = captureFixture(t, true);
  state.scheduler = (documentId) =>
    documentId === child.documentId
      ? { ok: false, error: diagnostic }
      : settled;
  const page = await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(page.mode, 'image');
  assert.equal(renders[0]?.overlays[0]?.type, 'unavailable');
  const failure = await expectFailure(
    advanceUntilSettled(
      t,
      drag({ view: page.view, x: 5, y: 20, to_x: 35, to_y: 20 }),
    ),
  );
  assert.equal(failure.code, 'unavailable-region');
  assert.equal(failure.action?.status, 'not-attempted');
  assert.equal(state.drags, 0);
});

void it('reports an interrupted drag as unknown without replaying it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, seePage, drag } = captureFixture(t);
  const page = await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(page.mode, 'image');
  state.interruptDrag = true;
  const failure = await expectFailure(
    advanceUntilSettled(
      t,
      drag({ view: page.view, x: 5, y: 20, to_x: 35, to_y: 20 }),
    ),
  );
  assert.equal(failure.code, 'input-outcome-unknown');
  assert.equal(failure.action?.status, 'unknown');
  assert.equal(state.drags, 1);
});

void it('stops a page image that overruns and reports only that capture', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, seePage, renders, documents } = captureFixture(t);
  state.render = unanswered;
  await assert.rejects(
    advanceUntilSettled(t, seePage({ tab })),
    (error: unknown) => {
      assert.ok(error instanceof Error && 'failure' in error);
      assert.equal(error.message, overrun);
      assert.equal(
        browserFailureSchema.parse(error.failure).code,
        'page-capture-failed',
      );
      return true;
    },
  );
  // The renderer was closed with the image it was still drawing.
  assert.deepEqual(documents, ['create', 'close']);
  const sent = renders[0];
  assert.ok(sent);
  // The renderer was told the hold limit; when the offscreen document itself
  // never answers, the service-worker backstop closes it after its 250 ms
  // grace (within one 50 ms step of the test's clock).
  const overdue = Date.now() - sent.deadline;
  assert.ok(overdue >= 250 && overdue <= 300);
  state.render = () => Promise.resolve({ ok: true, png: 'AA==', drew: true });
  const next = await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(next.mode, 'image');
  assert.deepEqual(documents, ['create', 'close', 'create']);
});

void it('captures another tab alongside an overrunning image and opens a new renderer after backstop close', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, seePage, renders, documents } = captureFixture(t);
  // The first image requested never arrives; the other tab runs concurrently
  // in the shared offscreen pool and succeeds without waiting for the hang.
  state.render = () =>
    renders.length === 1
      ? unanswered()
      : Promise.resolve({ ok: true, png: 'AA==', drew: true });
  const slow = seePage({ tab });
  const other = seePage({ tab: tab + 1 });
  const [stopped, captured] = await advanceUntilSettled(
    t,
    Promise.allSettled([slow, other]),
  );
  assert.equal(stopped.status, 'rejected');
  assert.ok(stopped.reason instanceof Error);
  assert.equal(stopped.reason.message, overrun);
  assert.equal(captured.status, 'fulfilled');
  assert.equal(captured.value.mode, 'image');
  assert.equal(renders.length, 2);
  // `other` succeeded in the same offscreen document before `slow` hit the
  // whole-document backstop close; a subsequent capture opens a fresh one.
  assert.deepEqual(documents, ['create', 'close']);
  const after = await advanceUntilSettled(t, seePage({ tab: tab + 1 }));
  assert.equal(after.mode, 'image');
  assert.deepEqual(documents, ['create', 'close', 'create']);
});

void it('labels the frame when its image fails, and fails the capture when the renderer does', async (t) => {
  const { state, seePage, renders } = captureFixture(t, true);
  const drawn = { ok: true, png: 'AA==', drew: true };
  // The child document's image is requested first.
  state.render = () =>
    Promise.resolve(
      renders.length === 1
        ? {
            ok: false,
            scope: 'image',
            error: 'The snapshot SVG did not decode.',
          }
        : drawn,
    );
  const result = await seePage({ tab });
  assert.equal(result.mode, 'image');
  assert.deepEqual(structuredClone(renders[1]?.overlays), [
    {
      type: 'unavailable',
      elementId: 2,
      rect: bounds,
      clip: bounds,
      reason: 'The snapshot SVG did not decode.',
    },
  ]);
  // No image of the operation can be drawn without the renderer.
  state.render = () =>
    Promise.resolve({
      ok: false,
      scope: 'renderer',
      error: 'The page image renderer did not start.',
    });
  await assert.rejects(seePage({ tab }), {
    message: 'The page image renderer did not start.',
  });
  assert.equal(renders.length, 3);
});

void it('labels only the frame whose image overruns', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, seePage, renders, documents } = captureFixture(t, true);
  // The child document's image is requested first and never arrives.
  state.render = () =>
    renders.length === 1
      ? unanswered()
      : Promise.resolve({ ok: true, png: 'AA==', drew: true });
  const result = await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(result.mode, 'image');
  assert.equal(renders.length, 2);
  assert.deepEqual(structuredClone(renders[1]?.overlays), [
    {
      type: 'unavailable',
      elementId: 2,
      rect: bounds,
      clip: bounds,
      reason: overrun,
    },
  ]);
  // The parent's image was drawn in a new renderer.
  assert.deepEqual(documents, ['create', 'close', 'create']);
});

void it('retries an overrunning child frame with a short hold and heals on recovery', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, seePage, renders } = captureFixture(t, true);
  const drawn = { ok: true, png: 'AA==', drew: true };
  // First capture: child overruns its 5-second hold.
  state.render = (request) =>
    request.width === bounds.width ? unanswered() : Promise.resolve(drawn);
  await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(renders[0]?.holdMs, 5_000);

  // Second capture: child gets a 1-second hold and recovers cleanly.
  state.render = () => Promise.resolve(drawn);
  const second = await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(second.mode, 'image');
  assert.equal(renders[2]?.holdMs, 1_000);
  const secondParent = renders[3];
  assert.ok(secondParent);
  assert.equal(secondParent.frames.length, 1);
  assert.deepEqual(structuredClone(secondParent.overlays), []);

  // Third capture: recovery cleared the record, so a new overrun gets 5 seconds.
  state.render = (request) =>
    request.width === bounds.width ? unanswered() : Promise.resolve(drawn);
  await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(renders[4]?.holdMs, 5_000);
});

void it('skips a persistently overrunning child frame during cooldown, retries at 1 s after, and resets on navigation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, seePage, renders, documents } = captureFixture(t, true);
  const drawn = { ok: true, png: 'AA==', drew: true };
  state.render = (request) =>
    request.width === bounds.width ? unanswered() : Promise.resolve(drawn);

  // Capture 1: child overruns 5 s -> recorded for short retry.
  await advanceUntilSettled(t, seePage({ tab }));
  // Capture 2: child overruns 1 s retry -> enters 60 s skip cooldown.
  await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(renders.length, 4);
  assert.equal(renders[2]?.holdMs, 1_000);

  // Capture 3 (during cooldown): child is skipped without touching the renderer.
  const docsBeforeSkip = documents.length;
  const skipped = await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(skipped.mode, 'image');
  assert.equal(renders.length, 5);
  assert.equal(documents.length, docsBeforeSkip);
  assert.deepEqual(structuredClone(renders[4]?.overlays), [
    {
      type: 'unavailable',
      elementId: 2,
      rect: bounds,
      clip: bounds,
      reason: previouslyOverran,
    },
  ]);

  // After the 60 s cooldown: child is retried with the 1-second limit again.
  t.mock.timers.tick(60_000);
  await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(renders.length, 7);
  assert.equal(renders[5]?.holdMs, 1_000);

  // That reprobe overran, so the same documentId is skipped again immediately.
  await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(renders.length, 8);

  // Navigating the child frame mints a new documentId and gets a fresh 5 s hold.
  state.childDocumentId = 'child-navigated';
  await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(renders.length, 10);
  assert.equal(renders[8]?.holdMs, 5_000);
});

void it('does not downgrade a child frame when the outer operation deadline cuts its hold short', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, seePage, renders } = captureFixture(t, true);
  const drawn = { ok: true, png: 'AA==', drew: true };
  const targetChildHtml = `<html><body>Child tab ${String(tab)}</body></html>`;
  for (const mode of ['expired', 'renderer-timeout'] as const) {
    // Spend 11 seconds of `tab`'s 15-second capture envelope before rendering
    // its child so the outer operation deadline cuts the child's 5-second hold
    // short.
    let delayedOnce = false;
    state.scheduler = (documentId) => {
      if (documentId === top.documentId && !delayedOnce) {
        delayedOnce = true;
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve(settled);
          }, 11_000);
        });
      }
      return settled;
    };
    let cutShortHoldMs = -1;
    state.render = (request) => {
      if (request.snapshot.html === targetChildHtml) {
        cutShortHoldMs = request.deadline - Date.now();
        return mode === 'expired'
          ? unanswered()
          : Promise.resolve({
              ok: false,
              scope: 'timeout',
              error: 'Snapshot rasterization exceeded its rendering deadline.',
            });
      }
      return Promise.resolve(drawn);
    };
    await advanceUntilSettled(t, Promise.allSettled([seePage({ tab })]));
    state.scheduler = () => settled;
    assert.ok(cutShortHoldMs > 0 && cutShortHoldMs < 5_000);
    // Next capture of `tab` must still grant the child its full 5-second hold.
    const nextIndex = renders.length;
    state.render = (request) =>
      request.width === bounds.width ? unanswered() : Promise.resolve(drawn);
    await advanceUntilSettled(t, seePage({ tab }));
    assert.equal(renders[nextIndex]?.holdMs, 5_000);
    // Reset to normal before the next mode via recovery.
    state.render = () => Promise.resolve(drawn);
    await advanceUntilSettled(t, seePage({ tab }));
  }
});

void it('restores the five-second hold after retention expiry, evicts past 64 entries, and never downgrades top documents', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, seePage, renders } = captureFixture(t, true);
  const drawn = { ok: true, png: 'AA==', drew: true };

  // 120 s retention expiry from retry state restores the full 5-second hold.
  state.render = (request) =>
    request.width === bounds.width ? unanswered() : Promise.resolve(drawn);
  await advanceUntilSettled(t, seePage({ tab }));
  t.mock.timers.tick(120_000);
  const afterRetryExpiry = renders.length;
  await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(renders[afterRetryExpiry]?.holdMs, 5_000);

  // Overrun 1 s retry to enter skip state; 180 s (60 s + 120 s) expiry restores 5 s.
  await advanceUntilSettled(t, seePage({ tab }));
  t.mock.timers.tick(180_000);
  const afterSkipExpiry = renders.length;
  await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(renders[afterSkipExpiry]?.holdMs, 5_000);

  // Eviction past 64 entries drops the oldest child back to 5 s while keeping
  // newer entries at 1 s, even well within the 120 s retention window.
  const timeoutReply = {
    ok: false,
    scope: 'timeout',
    error: 'Snapshot rasterization exceeded its rendering deadline.',
  };
  state.render = (request) =>
    Promise.resolve(request.width === bounds.width ? timeoutReply : drawn);
  const evictionStart = Date.now();
  state.childDocumentId = 'child-oldest';
  await advanceUntilSettled(t, seePage({ tab }));
  for (let index = 0; index < 64; index += 1) {
    state.childDocumentId = `child-${String(index)}`;
    await advanceUntilSettled(t, seePage({ tab }));
  }
  assert.ok(Date.now() - evictionStart < 120_000);
  state.childDocumentId = 'child-oldest';
  const oldestRetry = renders.length;
  await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(renders[oldestRetry]?.holdMs, 5_000);

  state.childDocumentId = 'child-63';
  const newestRetry = renders.length;
  await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(renders[newestRetry]?.holdMs, 1_000);

  // Top documents (depth 0) always get the full 5-second hold after an overrun.
  const topOnly = captureFixture(t, false);
  topOnly.state.render = () => unanswered();
  await assert.rejects(advanceUntilSettled(t, topOnly.seePage({ tab })), {
    message: overrun,
  });
  await assert.rejects(advanceUntilSettled(t, topOnly.seePage({ tab })), {
    message: overrun,
  });
  assert.equal(topOnly.renders[0]?.holdMs, 5_000);
  assert.equal(topOnly.renders[1]?.holdMs, 5_000);
});

void it('rejects clicks inside a cooldown-skipped child frame and shares cooldown with monitor captures', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const {
    state,
    seePage,
    click,
    captureMonitorObservation,
    renders,
    monitorLeases,
  } = captureFixture(t, true);
  const drawn = { ok: true, png: 'AA==', drew: true };
  state.render = (request) =>
    request.width === bounds.width ? unanswered() : Promise.resolve(drawn);

  // Two child overruns put `child` into the 60-second skip cooldown.
  await advanceUntilSettled(t, seePage({ tab }));
  await advanceUntilSettled(t, seePage({ tab }));
  const skipped = await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(skipped.mode, 'image');

  // Clicking inside the skipped child's bounds is refused before touching the page.
  await assert.rejects(
    advanceUntilSettled(t, click({ view: skipped.view, x: 15, y: 15 })),
    (error: unknown) => {
      assert.ok(error instanceof Error && 'failure' in error);
      assert.equal(
        error.message,
        `This point is in an unavailable region: ${previouslyOverran}`,
      );
      const failure = browserFailureSchema.parse(error.failure);
      assert.equal(failure.code, 'unavailable-region');
      assert.equal(failure.action?.status, 'not-attempted');
      return true;
    },
  );
  assert.equal(state.clicks, 0);

  // Monitor observation skips the cooled-down child without taking a child lease.
  const rendersBeforeMonitor = renders.length;
  const observed = await advanceUntilSettled(t, captureMonitorObservation(tab));
  assert.equal(observed.png, 'AA==');
  assert.equal(renders.length, rendersBeforeMonitor + 1);
  assert.deepEqual(monitorLeases, [top.documentId]);
  assert.deepEqual(structuredClone(renders.at(-1)?.overlays), [
    {
      type: 'unavailable',
      elementId: 2,
      rect: bounds,
      clip: bounds,
      reason: previouslyOverran,
    },
  ]);

  // A new child that overruns during monitor capture is recorded for the 1 s retry.
  state.childDocumentId = 'child-monitor-slow';
  monitorLeases.length = 0;
  const beforeMonitorOverrun = renders.length;
  await advanceUntilSettled(t, captureMonitorObservation(tab));
  assert.equal(renders[beforeMonitorOverrun]?.holdMs, 5_000);
  assert.deepEqual(monitorLeases, [top.documentId, 'child-monitor-slow']);
  const afterMonitorOverrun = renders.length;
  await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(renders[afterMonitorOverrun]?.holdMs, 1_000);
});

void it('tracks renderer-reported deadline timeouts for child frames without downgrading non-timeout image errors', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, seePage, renders } = captureFixture(t, true);
  const drawn = { ok: true, png: 'AA==', drew: true };

  // A non-timeout image error does not downgrade the child's hold limit.
  state.render = (request) =>
    Promise.resolve(
      request.width === bounds.width
        ? {
            ok: false,
            scope: 'image',
            error: 'The snapshot SVG did not decode.',
          }
        : drawn,
    );
  await advanceUntilSettled(t, seePage({ tab }));

  // Renderer-reported deadline timeout downgrades the next attempt to 1 s, and
  // a second timeout enters the 60 s skip cooldown.
  state.render = (request) =>
    Promise.resolve(
      request.width === bounds.width
        ? {
            ok: false,
            scope: 'timeout',
            error: 'Snapshot rasterization exceeded its rendering deadline.',
          }
        : drawn,
    );
  await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(renders[2]?.holdMs, 5_000);
  await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(renders[4]?.holdMs, 1_000);
  await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(renders.length, 7);
  assert.deepEqual(structuredClone(renders[6]?.overlays), [
    {
      type: 'unavailable',
      elementId: 2,
      rect: bounds,
      clip: bounds,
      reason: previouslyOverran,
    },
  ]);
});

async function clickDuringNavigation(
  t: TestContext,
  destination: 'destination' | 'pdf',
) {
  const { state, seePage, click } = captureFixture(t);
  const before = await seePage({ tab });
  assert.equal(before.mode, 'image');
  state.scheduler = (id) => {
    if (state.clicks && id === top.documentId) {
      state.topDocumentId = destination;
      return { ok: false, error: diagnostic };
    }
    return settled;
  };
  const after = await click({ view: before.view, x: 1, y: 1 });
  assert.equal(after.mode, 'image');
  return { after, state, click };
}

void it('recovers only the observation when a click navigates during sampling', async (t) => {
  const { after, state } = await clickDuringNavigation(t, 'destination');
  assert.equal(after.title, 'Destination');
  assert.equal(state.clicks, 1);
});

void it('stops at the PDF with the first click receipt and rendered page', async (t) => {
  const { state, seePage, clickSequence } = captureFixture(t);
  const before = await seePage({ tab });
  assert.equal(before.mode, 'image');
  state.navigateOnClick = 'pdf';
  const result = await clickSequence({
    view: before.view,
    targets: [{ x: 1, y: 1 }, { label: 'Next page' }],
  });
  assert.equal(result.state, 'stopped');
  assert.equal(result.failure.code, 'click-sequence-document-changed');
  assert.equal(result.point, 0);
  assert.equal(result.points[0]?.input, 'sent');
  assert.equal(result.points[1]?.input, 'not_sent');
  assert.match(result.page?.title ?? '', /Read-only PDF/u);
  assert.equal(state.clicks, 1);
});

void it('returns a read-only PDF after navigation without replaying input', async (t) => {
  const { after, state, click } = await clickDuringNavigation(t, 'pdf');
  assert.match(after.title, /Read-only PDF/u);
  await assert.rejects(
    click({ view: after.view, x: 1, y: 1 }),
    /read-only PDF/u,
  );
  assert.equal(state.clicks, 1);
});

void it('reports sent input when capture fails after a click', async (t) => {
  const { state, seePage, click } = captureFixture(t);
  const page = await seePage({ tab });
  assert.equal(page.mode, 'image');
  state.scheduler = () =>
    state.clicks === 0 ? settled : { ok: false, error: diagnostic };
  await assert.rejects(
    click({ view: page.view, x: 1, y: 1 }),
    (error: unknown) => {
      assert.ok(error instanceof Error && 'failure' in error);
      assert.equal(
        error.message,
        'Input was dispatched, but capturing the resulting page failed: The page scheduler failed.',
      );
      const failure = browserFailureSchema.parse(error.failure);
      assert.equal(failure.code, 'page-capture-failed');
      assert.equal(failure.action?.status, 'succeeded');
      return true;
    },
  );
  assert.equal(state.clicks, 1);
});

void it('preserves the achieved seek receipt when post-seek capture fails', async (t) => {
  const { state, seePage, seekVideo } = captureFixture(t);
  const page = await seePage({ tab });
  assert.equal(page.mode, 'image');
  state.seekReply = { currentTime: 9.5, duration: 30 };
  state.scheduler = () =>
    state.seeks === 0 ? settled : { ok: false, error: diagnostic };
  await assert.rejects(
    seekVideo({ view: page.view, x: 1, y: 1, seconds: 12 }),
    (error: unknown) => {
      assert.ok(error instanceof Error && 'failure' in error);
      assert.equal(
        error.message,
        'Video seek succeeded (9.5s / 30s), but capturing the resulting page failed: The page scheduler failed.',
      );
      const failure = browserFailureSchema.parse(error.failure);
      assert.equal(failure.code, 'page-capture-failed');
      assert.equal(failure.action?.status, 'succeeded');
      return true;
    },
  );
  assert.equal(state.seeks, 1);
});

void it('preserves the achieved seek receipt if the connection aborts before post-seek capture starts and checks ancestor frame covers', async (t) => {
  // Post-seek abort before capture() starts must still report the achieved seek receipt.
  {
    const { state, seePage, seekVideo } = captureFixture(t);
    const page = await seePage({ tab });
    assert.equal(page.mode, 'image');
    const controller = new AbortController();
    state.seekReply = { currentTime: 6.25, duration: 30 };
    state.onSeek = () => {
      controller.abort(new Error('Socket disconnected.'));
    };
    await assert.rejects(
      seekVideo({ view: page.view, x: 1, y: 1, seconds: 6 }, controller.signal),
      (error: unknown) => {
        assert.ok(error instanceof Error && 'failure' in error);
        assert.match(
          error.message,
          /^Video seek succeeded \(6\.25s \/ 30s\), but capturing the resulting page failed:/u,
        );
        const failure = browserFailureSchema.parse(error.failure);
        assert.equal(failure.code, 'page-capture-failed');
        assert.equal(failure.action?.status, 'succeeded');
        return true;
      },
    );
  }

  // Child-frame seek requests opaque-cover validation on ancestor frame owners,
  // and a covered parent frame prevents dispatching seek-video to the child.
  {
    const { state, seePage, seekVideo } = captureFixture(t, true);
    const page = await seePage({ tab });
    assert.equal(page.mode, 'image');
    const result = await seekVideo({
      view: page.view,
      x: 15,
      y: 15,
      seconds: 4,
    });
    assert.equal(result.video.current_time, 10);
    assert.equal(state.validateCoverChecks, 1);
  }
  {
    const { state, seePage, seekVideo } = captureFixture(t, true);
    const page = await seePage({ tab });
    assert.equal(page.mode, 'image');
    state.onValidate = (rejectCover) =>
      rejectCover
        ? {
            type: 'error',
            error: 'The pictured video is covered by another element.',
            rejection: null,
          }
        : undefined;
    await assert.rejects(
      seekVideo({ view: page.view, x: 15, y: 15, seconds: 4 }),
      /covered by another element/u,
    );
    assert.equal(state.validateCoverChecks, 1);
    assert.equal(state.seeks, 0);
  }
});

void it('bounds unresponsive seek-video and helper re-injection waits to the seek sub-budget', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  for (const mode of ['hangSeek', 'hangSeekHelperInstall'] as const) {
    const { state, seePage, seekVideo } = captureFixture(t);
    const page = await advanceUntilSettled(t, seePage({ tab }));
    assert.equal(page.mode, 'image');
    const startedAt = Date.now();
    state[mode] = true;
    await assert.rejects(
      advanceUntilSettled(
        t,
        seekVideo({ view: page.view, x: 1, y: 1, seconds: 5 }),
      ),
      /operation sub-budget/u,
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs >= 6_000 && elapsedMs < 10_000);
  }
});

void it('routes inspectVideo and sampleVideo with videoTarget, ancestor cover policy, and view invalidation rules', async (t) => {
  // Child-frame inspectVideo and thumbnails sampling bypass ancestor opaque-cover rejection,
  // while frames sampling enforces rejectOpaqueCover on the parent frame.
  {
    const { state, seePage, inspectVideo, sampleVideo } = captureFixture(
      t,
      true,
    );
    const page = await seePage({ tab });
    assert.equal(page.mode, 'image');
    state.onValidate = (rejectCover) =>
      rejectCover
        ? {
            type: 'error',
            error: 'The pictured video is covered by another element.',
            rejection: null,
          }
        : undefined;
    const inspected = await inspectVideo({ view: page.view, x: 15, y: 15 });
    assert.equal(inspected.duration, 60);
    assert.equal(state.validateCoverChecks, 0);
    assert.ok(state.videoTargetCalls >= 1);

    state.sampleReply = { captureMethod: 'vtt-thumbnails', restoredTime: 5 };
    const thumbs = await sampleVideo({
      view: page.view,
      x: 15,
      y: 15,
      source: 'thumbnails',
      restore_time: false,
    });
    assert.equal(thumbs.capture_method, 'vtt-thumbnails');
    assert.equal(state.validateCoverChecks, 0);

    // View stayed valid through inspectVideo and thumbnails sampling.
    await assert.rejects(
      sampleVideo({ view: page.view, x: 15, y: 15, source: 'frames' }),
      /covered by another element/u,
    );
    assert.equal(state.validateCoverChecks, 1);
  }

  // Live sampling keeps the view valid when restored cleanly, and invalidates it when
  // restore_time is false, restoredTime is null, or restoreError is reported.
  {
    const { state, seePage, inspectVideo, sampleVideo } = captureFixture(t);
    const page = await seePage({ tab });
    assert.equal(page.mode, 'image');
    state.sampleReply = { captureMethod: 'live', restoredTime: 5 };
    await sampleVideo({ view: page.view, x: 1, y: 1, restore_time: true });
    // View is still valid after clean restore.
    await inspectVideo({ view: page.view, x: 1, y: 1 });

    // restore_time: false invalidates the view.
    state.sampleReply = {
      captureMethod: 'live',
      restoredTime: null,
      viewInvalidated: true,
    };
    await sampleVideo({ view: page.view, x: 1, y: 1, restore_time: false });
    await assert.rejects(
      inspectVideo({ view: page.view, x: 1, y: 1 }),
      /stale/iu,
    );
  }
  {
    const { state, seePage, inspectVideo, sampleVideo } = captureFixture(t);
    const page = await seePage({ tab });
    assert.equal(page.mode, 'image');
    state.sampleReply = {
      captureMethod: 'live',
      restoredTime: null,
      restoreError: 'Could not restore playback time: timed out',
      viewInvalidated: true,
    };
    const res = await sampleVideo({
      view: page.view,
      x: 1,
      y: 1,
      restore_time: true,
    });
    assert.equal(res.restored_time, null);
    assert.match(res.restore_error ?? '', /Could not restore/u);
    await assert.rejects(
      inspectVideo({ view: page.view, x: 1, y: 1 }),
      /stale/iu,
    );
  }
  // Failure after live sampling dispatched input (rejection: null) invalidates the composed view
  // and does not report action.status as not-attempted.
  {
    const { state, seePage, inspectVideo, sampleVideo } = captureFixture(t);
    const page = await seePage({ tab });
    assert.equal(page.mode, 'image');
    state.onSample = () => ({
      type: 'error',
      error: 'PNG encoding exceeded budget.',
      rejection: null,
    });
    const caught = await sampleVideo({
      view: page.view,
      x: 1,
      y: 1,
      restore_time: false,
    }).then(
      () => assert.fail('Expected sampleVideo to reject'),
      (error: unknown) => error,
    );
    assert.ok(
      caught instanceof Error &&
        caught.message.includes('PNG encoding exceeded budget'),
    );
    if ('failure' in caught) {
      assert.notEqual(
        browserFailureSchema.parse(caught.failure).action?.status,
        'not-attempted',
      );
    }
    await assert.rejects(
      inspectVideo({ view: page.view, x: 1, y: 1 }),
      /stale/iu,
    );
  }
});

async function expectFailure(
  promise: Promise<unknown>,
): Promise<BrowserFailure> {
  const error: unknown = await promise.then(
    () => assert.fail('Expected operation to reject with BrowserFailure'),
    (cause: unknown) => cause,
  );
  assert.ok(typeof error === 'object' && error !== null && 'failure' in error);
  return browserFailureSchema.parse(error.failure);
}

void it('revalidates routed document and ancestor exclusions after inspect_video and sample_video', async (t) => {
  const openPrivateView = async (includeChild = false) => {
    const fixture = captureFixture(t, includeChild);
    fixture.useAccountPageExclusions('acct-1', 'gen-1', {
      exclusions: { domains: ['private.test'], pages: [] },
    });
    const page = await fixture.seePage({ tab });
    assert.equal(page.mode, 'image');
    return { ...fixture, page };
  };
  const expectPagePrivate = async (
    promise: Promise<unknown>,
    expectedStatus: 'not-attempted' | 'succeeded',
  ) => {
    const caught = await expectFailure(promise);
    assert.equal(caught.stage, 'observation');
    assert.equal(caught.code, 'page-private');
    assert.equal(caught.action?.status, expectedStatus);
  };

  // 1. inspect_video rejects with page-private / not-attempted when the document becomes excluded or inactive
  for (const mutate of [
    (state: { topUrl: string; topLifecycle: string }) => {
      state.topUrl = 'https://private.test/account';
    },
    (state: { topUrl: string; topLifecycle: string }) => {
      state.topLifecycle = 'prerender';
    },
  ]) {
    const { state, inspectVideo, page } = await openPrivateView();
    state.onInspect = () => {
      mutate(state);
    };
    await expectPagePrivate(
      inspectVideo({ view: page.view, x: 1, y: 1 }),
      'not-attempted',
    );
  }

  // 2. sample_video preserves not-attempted for non-mutating decoders/thumbnails when excluded post-action
  for (const captureMethod of ['vtt-thumbnails', 'cors-decoder'] as const) {
    const { state, sampleVideo, page } = await openPrivateView();
    state.sampleReply = { captureMethod, restoredTime: 5 };
    state.onSample = () => {
      state.topUrl = 'https://private.test/account';
      return undefined;
    };
    await expectPagePrivate(
      sampleVideo({ view: page.view, x: 1, y: 1 }),
      'not-attempted',
    );
  }

  // 3. Live sample_video that sent input reports action.status = succeeded AND deletes the composed view
  {
    const { state, inspectVideo, sampleVideo, page } = await openPrivateView();
    state.sampleReply = {
      captureMethod: 'live',
      restoredTime: 5,
      viewInvalidated: false,
    };
    state.onSample = () => {
      state.topUrl = 'https://private.test/account';
      return undefined;
    };
    await expectPagePrivate(
      sampleVideo({ view: page.view, x: 1, y: 1 }),
      'succeeded',
    );
    // Reset topUrl so the subsequent inspect_video proves the view itself was invalidated
    state.topUrl = url;
    await assert.rejects(
      inspectVideo({ view: page.view, x: 1, y: 1 }),
      /stale/iu,
    );
  }

  // 4. Child-frame video is withheld when only the parent ancestor becomes excluded mid-operation
  {
    const { state, inspectVideo, page } = await openPrivateView(true);
    state.onInspect = () => {
      state.topUrl = 'https://private.test/parent';
    };
    await expectPagePrivate(
      inspectVideo({ view: page.view, x: 15, y: 15 }),
      'not-attempted',
    );
  }
});

void it('rejects see_page before script injection when tab.pendingUrl is excluded', async (t) => {
  const { state, seePage, renders, useAccountPageExclusions } =
    captureFixture(t);
  useAccountPageExclusions('acct-1', 'gen-1', {
    exclusions: { domains: ['private.test'], pages: [] },
  });
  state.pendingUrl = 'https://private.test/account';

  const caught = await expectFailure(seePage({ tab }));
  assert.equal(caught.stage, 'dispatch');
  assert.equal(caught.code, 'page-private');
  assert.equal(caught.action?.status, 'not-attempted');
  assert.equal(state.executeScripts, 0);
  assert.deepEqual(renders, []);
});

void it('keeps SVG decode diagnostics in the renderer console and tags deadline expiry as timeout', async () => {
  const source = compilePageFunctions(
    ['RenderDeadlineError', 'decode', 'decodeFailure', 'remainingMs'],
    new URL('../../extension/dom-capture/renderer.ts', import.meta.url),
  );
  const message = 'The snapshot SVG did not decode.';
  const logs: unknown[][] = [];
  const result: unknown = runInNewContext(
    source + '\ndecode(image, svg, Date.now() + 1000)',
    {
      Error,
      setTimeout,
      clearTimeout,
      svg: '<svg/>',
      image: { decode: () => Promise.reject(new Error('Decode failed.')) },
      DOMParser: class {
        parseFromString() {
          return { querySelector: () => ({ textContent: diagnostic }) };
        }
      },
      console: { warn: (...args: unknown[]) => logs.push(args) },
    },
  );
  await assert.rejects(Promise.resolve(result), { message });
  assert.deepEqual(logs, [[message, `xml: ${diagnostic}`]]);

  const deadlineError: unknown = runInNewContext(
    source +
      '\n(() => { try { remainingMs(Date.now() - 1); return null; } catch (cause) { return cause instanceof RenderDeadlineError; } })()',
    { Error },
  );
  assert.equal(deadlineError, true);
});

void it('yields a macrotask before sampling web fonts and exits on the first stable check', async () => {
  const source = compilePageFunctions(
    [
      'FONT_WAIT_MS',
      'FONT_SAMPLE_MS',
      'waitForFonts',
      'sampleHash',
      'context2d',
    ],
    new URL('../../extension/dom-capture/renderer.ts', import.meta.url),
  );
  async function runWaitForFonts(frames: readonly number[], budgetMs = 5_000) {
    let now = 1_000;
    let drawCount = 0;
    const events: string[] = [];
    const context = {
      canvas: { width: 320, height: 180 },
      clearRect: () => undefined,
      drawImage: () => {
        events.push(`draw:${String(drawCount)}`);
        drawCount += 1;
      },
      getImageData: () => {
        const value = frames[Math.min(drawCount - 1, frames.length - 1)] ?? 0;
        const data = new Uint8ClampedArray(4);
        data[0] = value;
        return { data };
      },
    };
    const work: unknown = runInNewContext(
      `${source}\nwaitForFonts({}, { innerWidth: 1280, innerHeight: 720 }, Date.now() + ${String(budgetMs)})`,
      {
        Error,
        Uint32Array,
        Date: { now: () => now },
        performance: { now: () => now },
        document: {
          createElement: () => ({
            width: 0,
            height: 0,
            getContext: () => context,
          }),
        },
        setTimeout: (callback: () => void, ms?: number) => {
          const delay = ms ?? 0;
          events.push(`wait:${String(delay)}`);
          now += delay;
          queueMicrotask(callback);
        },
      },
    );
    await Promise.resolve(work);
    return { events, elapsedMs: now - 1_000 };
  }

  // Already settled after the initial macrotask yield: one 25 ms confirmation.
  const stable = await runWaitForFonts([7, 7]);
  assert.deepEqual(stable.events, ['wait:0', 'draw:0', 'wait:25', 'draw:1']);
  assert.equal(stable.elapsedMs, 25);

  // Font redraws on the confirmation check: keeps sampling until two consecutive matches.
  const redrawn = await runWaitForFonts([1, 2, 2, 2]);
  assert.deepEqual(redrawn.events, [
    'wait:0',
    'draw:0',
    'wait:25',
    'draw:1',
    'wait:25',
    'draw:2',
    'wait:25',
    'draw:3',
  ]);
  assert.equal(redrawn.elapsedMs, 75);

  // Clamps wait to the remaining deadline.
  const tight = await runWaitForFonts([1, 2, 3], 10);
  assert.deepEqual(tight.events, ['wait:0', 'draw:0', 'wait:10', 'draw:1']);
  assert.equal(tight.elapsedMs, 10);
});

function monitorFixture(t: TestContext, includeChild = false) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const fixture = captureFixture(t, includeChild);
  const ended: string[] = [];
  fixture.state.endMonitor = (id) => {
    ended.push(id);
  };
  return { ...fixture, ended };
}

function advanceBy(t: TestContext, ms: number): Promise<void> {
  return advanceUntilSettled(
    t,
    new Promise<void>((resolve) => setTimeout(resolve, ms)),
  );
}

function slowRender(): Promise<unknown> {
  return new Promise((resolve) =>
    setTimeout(() => {
      resolve({ ok: true, png: 'AA==', drew: true });
    }, 3300),
  );
}

void it('yields a queued draw and restores its tab before the agent wait expires', async (t) => {
  const f = monitorFixture(t);
  f.state.render = slowRender;
  const connection = new AbortController();
  const captures = Promise.allSettled(
    [3, 4, 5, 6, 7].map((id) =>
      f.captureMonitorObservation(id, connection.signal),
    ),
  );
  await advanceBy(t, 1000);
  assert.equal(f.monitorLeases.length, 4);
  assert.equal(f.renders.length, 1);
  const started = Date.now();
  const read = await advanceUntilSettled(
    t,
    f.seePage({ tab: 5, mode: 'text' }),
  );
  assert.ok('text' in read && read.text === 'ok');
  assert.ok(Date.now() - started >= 4600 && Date.now() - started < 5000);
  assert.ok(f.ended.includes('top-5'));
  const results = await advanceUntilSettled(t, captures);
  assert.ok(results[2]?.status === 'rejected');
  assert.match(String(results[2].reason), /yielded to a waiting agent/);
  assert.equal(
    results.filter((result) => result.status === 'fulfilled').length,
    4,
  );
  assert.equal(f.renders.length, 4);
  assert.equal(f.monitorLeases.length, 5);
});

void it('keeps the queue timeout visible through two expired leases', async (t) => {
  const f = monitorFixture(t, true);
  f.state.render = unanswered;
  f.state.endMonitor = (id) => {
    if (id === 'top' || id === 'child') {
      f.ended.push(id);
      throw new Error('expired lease');
    }
  };
  const results = await advanceUntilSettled(
    t,
    Promise.allSettled(
      [4, 5, 6, 3].map((id) => f.captureMonitorObservation(id)),
    ),
  );
  const last = results.at(-1);
  assert.ok(last?.status === 'rejected');
  assert.deepEqual(f.ended.slice(-2), ['child', 'top']);
  assert.match(
    String(last.reason),
    /queue wait exceeded the 15-second capture budget\. Monitor capture cleanup failed\.$/,
  );
});

void it('withdraws a queued monitor on disconnect without stopping the active draw', async (t) => {
  const f = monitorFixture(t);
  const connection = new AbortController();
  const gate = Promise.withResolvers<unknown>();
  f.state.render = () => gate.promise;
  const first = f.captureMonitorObservation(3);
  const second = f.captureMonitorObservation(4, connection.signal);
  await advanceBy(t, 500);
  assert.equal(f.monitorLeases.length, 2);
  connection.abort(new Error('disconnected'));
  await advanceUntilSettled(t, assert.rejects(second, /disconnected/));
  assert.deepEqual(f.ended, ['top-4']);
  gate.resolve({ ok: true, png: 'AA==', drew: true });
  await advanceUntilSettled(t, first);
  assert.equal(f.renders.length, 1);
});

void it('yields behind queued agent images without dispatching a stale monitor draw', async (t) => {
  const f = monitorFixture(t, true);
  f.state.cleanupMs = 150;
  f.state.render = () =>
    new Promise((resolve) =>
      setTimeout(() => {
        resolve({ ok: true, png: 'AA==', drew: true });
      }, 4950),
    );
  // Fill all 4 offscreen renderer pool slots and queue a 5th agent image ahead
  // of the monitor draw (`tab` measures both top and child frames, so it
  // queues behind the single-frame agent tabs and stays queued until yield).
  const images = Promise.all(
    [8, 9, 10, 11, 12].map((id) => f.seePage({ tab: id })),
  );
  const monitor = assert.rejects(
    f.captureMonitorObservation(tab, new AbortController().signal),
    /yielded/,
  );
  await advanceBy(t, 350);
  assert.deepEqual(f.monitorLeases, ['top', 'child']);
  const started = Date.now();
  await advanceUntilSettled(t, f.seePage({ tab, mode: 'text' }));
  assert.ok(Date.now() - started >= 4900);
  await advanceUntilSettled(t, Promise.all([images, monitor]));
  assert.equal(f.renders.length, 5);
});

void it('does not release a Monitor lease when both helper probes missed', async (t) => {
  const f = monitorFixture(t);
  f.state.missingHelperProbes = 0;
  await advanceUntilSettled(
    t,
    assert.rejects(f.captureMonitorObservation(tab), /Reload Ventrilo/u),
  );
  assert.equal(f.state.missingHelperProbes, 2);
  assert.deepEqual(f.monitorLeases, []);
  assert.deepEqual(f.ended, []);
});

void it('skips cleanup if a missing helper never received the lease', async (t) => {
  const f = monitorFixture(t);
  const installed = Promise.withResolvers<undefined>();
  f.state.installMonitorHelper = installed.promise;
  const monitor = assert.rejects(f.captureMonitorObservation(tab), /yielded/);
  await advanceBy(t, 500);
  assert.equal(f.state.installMonitorHelper, undefined);
  const read = f.seePage({ tab, mode: 'text' });
  setTimeout(() => {
    installed.resolve(undefined);
  }, 4700);
  await advanceUntilSettled(t, Promise.all([monitor, read]));
  assert.deepEqual(f.monitorLeases, []);
  assert.deepEqual(f.ended, []);
});

for (const [stage, lookup] of [
  ['access lookup', 1],
  ['lease', 2],
  ['observation', 3],
  ['renderer', 0],
] as const) {
  void it(
    'yields during the last check before dispatching the ' + stage,
    async (t) => {
      const f = monitorFixture(t);
      await new Promise((resolve) => setImmediate(resolve));
      const checking = Promise.withResolvers<undefined>();
      const resume = Promise.withResolvers<undefined>();
      let calls = 0;
      if (stage !== 'renderer') {
        f.state.beforeFrame = () => {
          if (++calls === lookup) {
            checking.resolve(undefined);
            return resume.promise;
          }
          if (calls === lookup + 1)
            return new Promise<void>((resolve) => setTimeout(resolve, 400));
          return undefined;
        };
        f.state.cleanupMs = stage === 'observation' ? 150 : 350;
      } else {
        f.state.contexts = async () => {
          checking.resolve(undefined);
          await resume.promise;
          return [];
        };
      }
      const monitor = assert.rejects(
        f.captureMonitorObservation(tab, new AbortController().signal),
        /yielded/,
      );
      await advanceUntilSettled(t, checking.promise);
      const text = f.seePage({ tab, mode: 'text' });
      if (stage !== 'renderer')
        setTimeout(() => {
          resume.resolve(undefined);
        }, 4700);
      await advanceUntilSettled(t, Promise.all([monitor, text]));
      resume.resolve(undefined);
      assert.equal(
        f.monitorLeases.length,
        lookup === 1 || lookup === 2 ? 0 : 1,
      );
      assert.equal(f.state.observations, stage === 'renderer' ? 1 : 0);
      assert.equal(f.renders.length, 0);
      assert.deepEqual(f.documents, []);
    },
  );
}

void it('prepares a ready tab while four other tabs are loading', async (t) => {
  const f = monitorFixture(t);
  const loading = new Set([4, 5, 6, 7]);
  f.state.loading = loading;
  const connection = new AbortController();
  const waiting = Array.from(loading, (id) =>
    assert.rejects(
      f.captureMonitorObservation(id, connection.signal),
      /disconnected/,
    ),
  );
  const image = await advanceUntilSettled(t, f.captureMonitorObservation(tab));
  assert.equal(image.png, 'AA==');
  assert.deepEqual(f.monitorLeases, ['top']);
  connection.abort(new Error('disconnected'));
  await Promise.all(waiting);
});

void it('finishes an active top draw and restores its lease across yield', async (t) => {
  const f = monitorFixture(t);
  const drawing = Promise.withResolvers<undefined>();
  const finish = Promise.withResolvers<unknown>();
  f.state.render = () => {
    drawing.resolve(undefined);
    return finish.promise;
  };
  const image = f.captureMonitorObservation(tab);
  await advanceUntilSettled(t, drawing.promise);
  const read = f.seePage({ tab, mode: 'text' });
  await advanceBy(t, 4700);
  assert.deepEqual(f.ended, []);
  finish.resolve({ ok: true, png: 'AA==', drew: true });
  const [result, text] = await advanceUntilSettled(
    t,
    Promise.all([image, read]),
  );
  assert.equal(result.png, 'AA==');
  assert.deepEqual(f.ended, ['top']);
  assert.ok('text' in text && text.text === 'ok');
});

for (const phase of ['capture', 'bind-frames']) {
  void it(
    'releases the lease directly on disconnect during ' + phase,
    async (t) => {
      const f = monitorFixture(t, true);
      const connection = new AbortController();
      const after: unknown[] = [];
      f.state.beforeFrame = () => {
        if (connection.signal.aborted) after.push('lookup');
      };
      f.state.onPageCommand = (command) => {
        if (connection.signal.aborted) after.push(command);
        if (command === phase) connection.abort(new Error('disconnected'));
      };
      await advanceUntilSettled(
        t,
        assert.rejects(
          f.captureMonitorObservation(tab, connection.signal),
          /disconnected/,
        ),
      );
      assert.deepEqual(after, ['end-monitor-capture']);
      assert.deepEqual(f.ended, ['top']);
    },
  );
}

void it('restores the lease without waiting for frame identities after agent yield', async (t) => {
  const f = monitorFixture(t, true);
  const binding = Promise.withResolvers<undefined>();
  const reply = Promise.withResolvers<undefined>();
  const commands: unknown[] = [];
  f.state.onPageCommand = (command) => {
    commands.push(command);
    if (command === 'bind-frames') {
      binding.resolve(undefined);
      return reply.promise;
    }
    return undefined;
  };
  const monitor = assert.rejects(
    f.captureMonitorObservation(tab, new AbortController().signal),
    /yielded/,
  );
  await advanceUntilSettled(t, binding.promise);
  const read = f.seePage({ tab, mode: 'text' });
  await advanceBy(t, 4700);
  reply.resolve(undefined);
  const [text] = await advanceUntilSettled(t, Promise.all([read, monitor]));
  assert.ok('text' in text && text.text === 'ok');
  assert.deepEqual(f.ended, ['top']);
  assert.ok(!commands.includes('end-observation'));
});

void it('forwards the canvas binding through fresh editor views only in the clicked document', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, seePage, click, pressKey } = captureFixture(t);
  const point = { x: 1, y: 1 };
  const binding = {
    ...point,
    hitIdentity: 1,
    hitFingerprint: 'hit',
    focusIdentity: 2,
    proxy: { editor: 3, canvas: 4, document: 5, activated: true },
    untilMs: Date.now() + 60000,
  };
  state.editorClick = binding;
  const routed: unknown[] = [];
  state.onKey = (route) => {
    routed.push(route);
  };
  const before = await advanceUntilSettled(t, seePage({ tab }));
  assert.equal(before.mode, 'image');
  const selected = await advanceUntilSettled(
    t,
    click({ view: before.view, ...point }),
  );
  const chord = await advanceUntilSettled(
    t,
    pressKey({
      view: selected.view,
      ...point,
      key: { shortcut: 'b', meta: true, focused_editor: true },
    }),
  );
  assert.equal(chord.mode, 'image');
  const pasted = await advanceUntilSettled(
    t,
    pressKey({ view: chord.view, ...point, key: { paste: 'text' } }),
  );
  assert.equal(pasted.mode, 'image');
  state.scheduler = (id) => {
    if (state.clicks === 2 && id === top.documentId) {
      state.topDocumentId = 'destination';
      return { ok: false, error: diagnostic };
    }
    return settled;
  };
  const navigated = await advanceUntilSettled(
    t,
    click({ view: pasted.view, ...point }),
  );
  assert.equal(navigated.title, 'Destination');
  await advanceUntilSettled(
    t,
    pressKey({ view: navigated.view, ...point, key: { paste: 'text' } }),
  );
  assert.deepEqual(structuredClone(routed), [binding, binding, undefined]);
});
