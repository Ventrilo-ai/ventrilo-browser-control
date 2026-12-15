import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';

import { popupLimitRefusal } from '../../extension/dom-capture/popup-limits.ts';
import {
  BrowserOperationError,
  browserFailure,
  type ClickPointsInput,
  type ClickPointsResult,
  type ClickSequenceInput,
  type PageView,
  type PointInput,
} from '../../src/browser-bridge/index.ts';
import { compilePageFunctions } from './page-functions.ts';

const clickSource = compilePageFunctions(
  [
    'act',
    'click',
    'clickBoundPoint',
    'clickPoints',
    'clickSequence',
    'failure',
    'openCommandLink',
    'observeActionResult',
    'openRelayedPopups',
    'requireCaptureBudget',
    'requireConnection',
    'runPicturedBatch',
  ],
  new URL('../../extension/dom-capture/index.ts', import.meta.url),
);

type OpenTab = (input: { tab: number; url: string }) => Promise<number>;

interface ClickTools {
  click: (
    input: PointInput,
    openTab: OpenTab,
    signal?: AbortSignal,
  ) => Promise<PageView>;
  clickPoints: (
    input: ClickPointsInput,
    openTab: OpenTab,
  ) => Promise<ClickPointsResult>;
  clickSequence: (
    input: ClickSequenceInput,
    openTab: OpenTab,
  ) => Promise<ClickPointsResult>;
}

function isClickTools(value: unknown): value is ClickTools {
  return (
    typeof value === 'object' &&
    value !== null &&
    'click' in value &&
    typeof value.click === 'function' &&
    'clickPoints' in value &&
    typeof value.clickPoints === 'function' &&
    'clickSequence' in value &&
    typeof value.clickSequence === 'function'
  );
}

const viewId = '00000000-0000-4000-8000-000000000001';
const urls = (count: number, click = 0): string[] =>
  Array.from(
    { length: count },
    (_, index) => `https://popup.invalid/${String(click)}/${String(index)}`,
  );
const points = (count: number): ClickPointsInput['points'] =>
  Array.from({ length: count }, (_, index) => ({ x: index + 1, y: 1 }));

// Each click relays the next reply. Opening a tab takes `openMs` of the
// operation's fifteen seconds.
function fixture(replies: readonly (readonly string[])[], openMs = 0) {
  let now = 0;
  let clicks = 0;
  const opened: string[] = [];
  const source = { frame: { documentId: 'top' }, captureId: 'original' };
  const view = { tab: 1, source };
  const page = { view: viewId, timings: { captureMs: 0 } };
  const operating = new Map<number, { signal: AbortSignal | undefined }>();
  const route = (_view: object, x: number, y: number) => ({
    source,
    x,
    y,
    elementId: x,
    parents: [],
  });
  const openTab: OpenTab = ({ url }) => {
    opened.push(url);
    now += openMs;
    return Promise.resolve(opened.length);
  };
  const tools: unknown = runInNewContext(
    `${clickSource}\n({click, clickPoints, clickSequence})`,
    {
      exports: {},
      Date,
      Error,
      AggregateError,
      BrowserOperationError,
      CaptureIntegrityError: class extends Error {},
      PopupCleanupError: class extends AggregateError {},
      browserFailure,
      popupLimitRefusal,
      captureBudgetMs: 15_000,
      performance: { now: () => now },
      views: new Map([[view.tab, view]]),
      currentView: () => view,
      operating,
      async exclusively(
        tab: number,
        signal: AbortSignal | undefined,
        run: () => Promise<unknown>,
      ) {
        operating.set(tab, { signal });
        try {
          return await run();
        } finally {
          operating.delete(tab);
        }
      },
      createCaptureBudget: (tab: number) => ({
        startedAt: now,
        signal: operating.get(tab)?.signal,
      }),
      route,
      validatedPoint: route,
      moveLiveTabCursor: () => undefined,
      sequencePoint: (_view: object, target: { x: number; y: number }) => ({
        point: route(view, target.x, target.y),
        viewport: { x: target.x, y: target.y },
      }),
      readFrame: () => source.frame,
      validateParents: () => undefined,
      validateBoundPoint: () => undefined,
      sourceCommand: () => ({ type: 'validated' }),
      releaseWriteCapture: () => undefined,
      releaseSequenceCaptures: () => [],
      capture: () => page,
      extractText: () => Promise.reject(new Error('unexpected')),
      clickSource: () => {
        const reply = replies[clicks];
        clicks += 1;
        assert.ok(reply !== undefined);
        return { urls: reply, transition: null, timings: {} };
      },
    },
  );
  assert.ok(isClickTools(tools));
  return { tools, opened, openTab, clicks: () => clicks };
}

void it('refuses more than four popups per click or eight per operation', () => {
  assert.equal(popupLimitRefusal(4, 0), null);
  assert.equal(popupLimitRefusal(1, 7), null);
  assert.equal(popupLimitRefusal(0, 8), null);
  assert.match(
    popupLimitRefusal(5, 0) ?? '',
    /4 background tabs one click may open/u,
  );
  assert.match(
    popupLimitRefusal(1, 8) ?? '',
    /8 background tabs one operation may open/u,
  );
});

void it('opens the popups an allowed single click relays', async () => {
  const requested = urls(4);
  const { tools, opened, openTab } = fixture([requested]);
  const result = await tools.click({ view: viewId, x: 1, y: 1 }, openTab);
  assert.deepEqual(opened, requested);
  assert.deepEqual(Array.from(result.openedTabs ?? []), [1, 2, 3, 4]);
});

void it('stops relayed popups after revocation and preserves the sent click', async () => {
  const requested = urls(2);
  const { tools, opened, openTab } = fixture([requested]);
  const selected = new AbortController();
  const openThenRevoke: OpenTab = async (input) => {
    const tab = await openTab(input);
    selected.abort(new Error('Browser removed.'));
    return tab;
  };
  await assert.rejects(
    tools.click({ view: viewId, x: 1, y: 1 }, openThenRevoke, selected.signal),
    (error: unknown) => {
      assert.ok(error instanceof BrowserOperationError);
      assert.equal(error.failure.code, 'connection-interrupted');
      assert.equal(error.failure.action?.status, 'succeeded');
      return true;
    },
  );
  assert.deepEqual(opened, requested.slice(0, 1));
});

void it('opens no tab from a single click that relays too many popups', async () => {
  const { tools, opened, openTab } = fixture([urls(5)]);
  await assert.rejects(
    tools.click({ view: viewId, x: 1, y: 1 }, openTab),
    (error: unknown) => {
      assert.ok(error instanceof BrowserOperationError);
      assert.equal(error.failure.code, 'popup-limit-exceeded');
      assert.equal(error.failure.action?.status, 'succeeded');
      assert.match(error.message, /popup requests \(5\)/u);
      return true;
    },
  );
  assert.deepEqual(opened, []);
});

void it('stops opening a single click popups once the operation deadline passes', async () => {
  const requested = urls(3);
  const { tools, opened, openTab } = fixture([requested], 8_000);
  await assert.rejects(
    tools.click({ view: viewId, x: 1, y: 1 }, openTab),
    (error: unknown) => {
      assert.ok(error instanceof BrowserOperationError);
      assert.equal(error.failure.action?.status, 'succeeded');
      assert.match(
        error.message,
        /Page operation exceeded 15 seconds\. Opened tabs: 1, 2\./u,
      );
      return true;
    },
  );
  assert.deepEqual(opened, requested.slice(0, 2));
});

void it('opens one popup for every click of a full batch', async () => {
  const replies = points(8).map((_, click) => urls(1, click));
  const { tools, opened, openTab } = fixture(replies);
  const result = await tools.clickPoints(
    { view: viewId, points: points(8) },
    openTab,
  );
  assert.equal(result.state, 'complete');
  assert.deepEqual(opened, replies.flat());
  assert.equal(result.page.openedTabs?.length, 8);
});

void it('refuses the batched click whose popups pass the operation limit', async () => {
  const replies = [urls(3, 0), urls(3, 1), urls(3, 2), urls(1, 3)];
  const { tools, opened, openTab, clicks } = fixture(replies);
  const result = await tools.clickPoints(
    { view: viewId, points: points(4) },
    openTab,
  );
  assert.equal(result.state, 'stopped');
  assert.equal(result.point, 2);
  assert.equal(clicks(), 3);
  assert.deepEqual(opened, [...urls(3, 0), ...urls(3, 1)]);
  assert.deepEqual(
    Array.from(result.points, ({ input }) => input),
    ['sent', 'sent', 'sent', 'not_sent'],
  );
  assert.match(result.error, /popup requests \(3\) .*\(6 already opened\)/u);
  assert.match(result.error, /Opened tabs: 1, 2, 3, 4, 5, 6\./u);
  assert.equal(result.failure.action?.status, 'succeeded');
  assert.equal(result.page?.openedTabs?.length, 6);
});

void it('refuses a batched click that relays too many popups by itself', async () => {
  const { tools, opened, openTab } = fixture([urls(1, 0), urls(5, 1)]);
  const result = await tools.clickPoints(
    { view: viewId, points: points(2) },
    openTab,
  );
  assert.equal(result.state, 'stopped');
  assert.equal(result.point, 1);
  assert.deepEqual(opened, urls(1, 0));
  assert.match(result.error, /4 background tabs one click may open/u);
});

void it('stops a batch before creating a tab after its deadline', async () => {
  const { tools, opened, openTab, clicks } = fixture(
    [urls(2, 0), urls(1, 1)],
    15_000,
  );
  const result = await tools.clickPoints(
    { view: viewId, points: points(2) },
    openTab,
  );
  assert.equal(result.state, 'stopped');
  assert.equal(result.point, 0);
  assert.equal(clicks(), 1);
  assert.deepEqual(opened, urls(1, 0));
  assert.match(result.error, /Page operation exceeded 15 seconds/u);
});

void it('counts popups across the clicks of a sequence', async () => {
  const replies = [urls(4, 0), urls(4, 1), urls(1, 2)];
  const { tools, opened, openTab } = fixture(replies);
  const result = await tools.clickSequence(
    { view: viewId, targets: points(3) },
    openTab,
  );
  assert.equal(result.state, 'stopped');
  assert.equal(result.point, 2);
  assert.deepEqual(opened, [...urls(4, 0), ...urls(4, 1)]);
  assert.match(result.error, /8 background tabs one operation may open/u);
  assert.equal(result.page?.openedTabs?.length, 8);
});
