import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  actionFailedFrom,
  attachedFile,
  inputAttempted,
  picturedAction,
  requestOutcome,
  requestTab,
  requestView,
  suppliedTab,
  suppliedView,
  tabConfirmed,
} from '../../src/browser-bridge/action.ts';
import {
  browserRequestSchema,
  browserResponseSchema,
  navigateTabInputSchema,
  openLinkInputSchema,
  readOnlyPdfView,
} from '../../src/browser-bridge/index.ts';

const id = '58468bb5-12f4-4215-bd95-1dd34a984709';
const view = '01a1c77a-1ea1-7411-ad9c-fe4a493153cb';
const base = {
  id,
  browser: id,
  context: { thread: '1234567890abcdef1234567890abcdef' },
};
const page = {
  view,
  url: 'https://example.com/',
  title: 'Example',
  settling: 'settled',
  png: 'AAAA',
};

void it('admits either the exact URL or an observed link reference', () => {
  const open = { ...base, type: 'open_link', tab: 1 };
  const url = 'https://example.com/report?page=2';
  assert.ok(browserRequestSchema.safeParse({ ...open, url }).success);
  assert.ok(
    browserRequestSchema.safeParse({ ...open, link_ref: view }).success,
  );
  assert.equal(browserRequestSchema.safeParse(open).success, false);
  assert.equal(
    browserRequestSchema.safeParse({ ...open, url, link_ref: view }).success,
    false,
  );
});

void it('allows open_link without tab for url, and keeps tab required for link_ref', () => {
  const url = 'https://example.com/report?page=2';
  assert.ok(openLinkInputSchema.safeParse({ url }).success);
  assert.equal(
    openLinkInputSchema.safeParse({ link_ref: view }).success,
    false,
  );
  assert.ok(openLinkInputSchema.safeParse({ tab: 1, link_ref: view }).success);

  const tabless = browserRequestSchema.parse({
    ...base,
    type: 'open_link',
    url,
  });
  assert.equal(requestTab(tabless), null);
  assert.equal(requestView(tabless), null);
  assert.equal(
    browserRequestSchema.safeParse({
      ...base,
      type: 'open_link',
      link_ref: view,
    }).success,
    false,
  );
});

void it('accepts internal navigate_tab details on browserRequestSchema while rejecting them on MCP input', () => {
  const input = { tab: 1, url: 'https://example.com/' };
  assert.ok(navigateTabInputSchema.safeParse(input).success);
  assert.equal(
    navigateTabInputSchema.safeParse({ ...input, details: true }).success,
    false,
  );
  assert.ok(
    browserRequestSchema.safeParse({
      ...base,
      type: 'navigate_tab',
      ...input,
      details: true,
    }).success,
  );
  assert.equal(
    browserRequestSchema.safeParse({
      ...base,
      type: 'navigate_tab',
      ...input,
      details: false,
    }).success,
    false,
  );
});

void it('reports the pictured point of single-point input', () => {
  for (const extra of [
    { type: 'click' },
    { type: 'scroll', direction: 'down' },
    { type: 'write', text: 'hello' },
  ])
    assert.deepEqual(
      picturedAction(
        browserRequestSchema.parse({ ...base, ...extra, view, x: 12, y: 34.5 }),
      ),
      { view, points: [{ x: 12, y: 34.5 }] },
    );
});

void it('reports every point of a batch, without the written text', () => {
  assert.deepEqual(
    picturedAction(
      browserRequestSchema.parse({
        ...base,
        type: 'write_fields',
        view,
        fields: [
          { x: 1, y: 2, text: 'secret' },
          { x: 3, y: 4, text: 'other' },
        ],
      }),
    ),
    {
      view,
      points: [
        { x: 1, y: 2 },
        { x: 3, y: 4 },
      ],
    },
  );
});

void it('reports only a pictured first target of a click sequence', () => {
  const sequence = (targets: unknown): unknown =>
    picturedAction(
      browserRequestSchema.parse({
        ...base,
        type: 'click_sequence',
        view,
        targets,
      }),
    );
  assert.deepEqual(sequence([{ x: 5, y: 6 }, { label: 'Save' }]), {
    view,
    points: [{ x: 5, y: 6 }],
  });
  assert.equal(sequence([{ label: 'Open' }, { label: 'Save' }]), null);
});

void it('reports no action for requests that send no pictured input', () => {
  assert.equal(
    picturedAction(
      browserRequestSchema.parse({ ...base, type: 'see_page', tab: 1 }),
    ),
    null,
  );
});

void it('reads the view an image result supplies', () => {
  assert.equal(
    suppliedView(
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'click',
        page: { ...page, view: readOnlyPdfView },
      }),
    ),
    null,
  );
  assert.equal(
    suppliedView(
      browserResponseSchema.parse({ id, ok: true, type: 'click', page }),
    ),
    view,
  );
  assert.equal(
    suppliedView(
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'click_points',
        result: {
          state: 'stopped',
          page: null,
          points: [{ index: 0, input: 'not_sent' }],
          point: null,
          error: 'The target changed.',
          failure: { stage: 'dispatch', code: 'target-changed', action: null },
        },
      }),
    ),
    null,
  );
  assert.equal(
    suppliedView(
      browserResponseSchema.parse({ id, ok: true, type: 'open_link', tab: 3 }),
    ),
    null,
  );
});

void it('records a batch that stopped early as not completed', () => {
  const failure = { stage: 'dispatch', code: 'target-changed', action: null };
  const stopped = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'write_fields',
    result: {
      state: 'stopped',
      page,
      fields: [
        { index: 0, input: 'sent' },
        { index: 1, input: 'not_sent' },
      ],
      field: 1,
      error: 'The target changed.',
      failure,
    },
  });
  assert.equal(requestOutcome(stopped), 'failed');
  // Its image still supplies a view the agent can act on.
  assert.equal(suppliedView(stopped), view);
  assert.equal(
    requestOutcome(
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'click_points',
        result: {
          state: 'complete',
          page,
          points: [{ index: 0, input: 'sent' }],
        },
      }),
    ),
    'completed',
  );
  assert.equal(
    requestOutcome(
      browserResponseSchema.parse({ id, ok: true, type: 'click', page }),
    ),
    'completed',
  );
  assert.equal(
    requestOutcome(
      browserResponseSchema.parse({
        id,
        ok: false,
        error: 'The page changed.',
        failure,
      }),
    ),
    'failed',
  );
});

void it('treats only an explicit not-attempted failure as having sent no input', () => {
  const failed = (action: unknown): unknown => ({
    id,
    ok: false,
    error: 'The page changed.',
    failure: { stage: 'dispatch', code: 'target-changed', action },
  });
  const attempted = (action: unknown): boolean =>
    inputAttempted(browserResponseSchema.parse(failed(action)));
  assert.equal(attempted({ status: 'not-attempted', result: null }), false);
  assert.equal(attempted({ status: 'succeeded', result: null }), true);
  assert.equal(attempted({ status: 'unknown', result: null }), true);
  assert.equal(attempted(null), true);
  assert.equal(
    inputAttempted(
      browserResponseSchema.parse({ id, ok: true, type: 'click', page }),
    ),
    true,
  );
});

void it('reports a key press at its point and a step batch at its pictured steps', () => {
  assert.deepEqual(
    picturedAction(
      browserRequestSchema.parse({
        ...base,
        type: 'press_key',
        view,
        x: 5,
        y: 6,
        key: 'Enter',
      }),
    ),
    { view, points: [{ x: 5, y: 6 }] },
  );
  // Key steps add no point, and the written text is not carried.
  assert.deepEqual(
    picturedAction(
      browserRequestSchema.parse({
        ...base,
        type: 'run_steps',
        view,
        steps: [
          { action: 'write', x: 1, y: 2, text: 'secret' },
          { action: 'key', key: 'Enter' },
          { action: 'click', x: 3, y: 4 },
        ],
      }),
    ),
    {
      view,
      points: [
        { x: 1, y: 2 },
        { x: 3, y: 4 },
      ],
    },
  );
});

void it('reads the view and outcome of a key press and a step batch', () => {
  assert.equal(
    suppliedView(
      browserResponseSchema.parse({ id, ok: true, type: 'press_key', page }),
    ),
    view,
  );
  const stopped = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'run_steps',
    result: {
      state: 'stopped',
      page,
      steps: [
        { index: 0, input: 'sent' },
        { index: 1, input: 'not_sent' },
      ],
      step: 1,
      error: 'The click moved focus.',
      failure: { stage: 'dispatch', code: 'run-steps-stopped', action: null },
    },
  });
  assert.equal(requestOutcome(stopped), 'failed');
  assert.equal(suppliedView(stopped), view);
  assert.equal(
    requestOutcome(
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'run_steps',
        result: {
          state: 'complete',
          page,
          steps: [{ index: 0, input: 'sent' }],
        },
      }),
    ),
    'completed',
  );
});

void it('records the file an attachment request puts into the page', () => {
  const sha256 = 'd'.repeat(64);
  const upload = browserRequestSchema.parse({
    ...base,
    type: 'upload_file',
    view,
    x: 1,
    y: 2,
    file: { file_name: 'report.pdf', content_base64: 'AQID' },
    sha256,
    size_bytes: 3,
  });
  assert.deepEqual(attachedFile(upload), {
    file_name: 'report.pdf',
    size_bytes: 3,
    sha256,
  });
  assert.equal(
    attachedFile(
      browserRequestSchema.parse({ ...base, type: 'click', view, x: 1, y: 2 }),
    ),
    null,
  );
  // File names are capped where they enter, so a step can always record one.
  assert.equal(
    browserRequestSchema.safeParse({
      ...upload,
      file: { file_name: 'x'.repeat(256), content_base64: 'AQID' },
    }).success,
    false,
  );
});

void it('computes failedFrom for stopped batches and single-point failures', () => {
  const failure = { stage: 'dispatch', code: 'target-changed', action: null };
  const clickReq = browserRequestSchema.parse({
    ...base,
    type: 'click',
    view,
    x: 10,
    y: 20,
  });
  // Completed or not-attempted single-point requests have no failedFrom.
  assert.equal(
    actionFailedFrom(
      clickReq,
      browserResponseSchema.parse({ id, ok: true, type: 'click', page }),
    ),
    undefined,
  );
  assert.equal(
    actionFailedFrom(
      clickReq,
      browserResponseSchema.parse({
        id,
        ok: false,
        error: 'Stale view.',
        failure: {
          stage: 'dispatch',
          code: 'stale-view',
          action: { status: 'not-attempted', result: null },
        },
      }),
    ),
    undefined,
  );
  // Attempted single-point failure reports failedFrom = 0, unless the failure
  // confirms the input itself succeeded (e.g. post-click observation failed).
  assert.equal(
    actionFailedFrom(
      clickReq,
      browserResponseSchema.parse({
        id,
        ok: false,
        error: 'The click failed.',
        failure,
      }),
    ),
    0,
  );
  assert.equal(
    actionFailedFrom(
      clickReq,
      browserResponseSchema.parse({
        id,
        ok: false,
        error: 'Post-click capture failed.',
        failure: {
          stage: 'observation',
          code: 'capture-failed',
          action: { status: 'succeeded', result: null },
        },
      }),
    ),
    1,
  );

  // write_fields stopped at field 2 -> failedFrom = 2.
  const writeFieldsReq = browserRequestSchema.parse({
    ...base,
    type: 'write_fields',
    view,
    fields: [
      { x: 1, y: 2, text: 'a' },
      { x: 3, y: 4, text: 'b' },
      { x: 5, y: 6, text: 'c' },
      { x: 7, y: 8, text: 'd' },
    ],
  });
  assert.equal(
    actionFailedFrom(
      writeFieldsReq,
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'write_fields',
        result: {
          state: 'stopped',
          page,
          fields: [
            { index: 0, input: 'sent' },
            { index: 1, input: 'sent' },
            { index: 2, input: 'not_sent' },
            { index: 3, input: 'not_sent' },
          ],
          field: 2,
          error: 'Target changed.',
          failure,
        },
      }),
    ),
    2,
  );
  // Falls back to first non-sent receipt when `field` is null.
  assert.equal(
    actionFailedFrom(
      writeFieldsReq,
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'write_fields',
        result: {
          state: 'stopped',
          page: null,
          fields: [
            { index: 0, input: 'sent' },
            { index: 1, input: 'unknown' },
            { index: 2, input: 'not_sent' },
            { index: 3, input: 'not_sent' },
          ],
          field: null,
          error: 'Uncertain.',
          failure,
        },
      }),
    ),
    1,
  );

  // Preflight failure on a later target leaves every receipt `not_sent` even
  // though `field` names the rejected index -> failedFrom must be 0 so all
  // uncompleted fields are marked.
  assert.equal(
    actionFailedFrom(
      writeFieldsReq,
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'write_fields',
        result: {
          state: 'stopped',
          page,
          fields: [
            { index: 0, input: 'not_sent' },
            { index: 1, input: 'not_sent' },
            { index: 2, input: 'not_sent' },
            { index: 3, input: 'not_sent' },
          ],
          field: 2,
          error: 'Preflight failed on field 2.',
          failure: {
            ...failure,
            action: { status: 'not-attempted', result: null },
          },
        },
      }),
    ),
    0,
  );
  // Post-send capture failure after all fields were sent -> failedFrom = 4
  // (points.length) so no succeeded field gets a failure ring.
  assert.equal(
    actionFailedFrom(
      writeFieldsReq,
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'write_fields',
        result: {
          state: 'stopped',
          page: null,
          fields: [
            { index: 0, input: 'sent' },
            { index: 1, input: 'sent' },
            { index: 2, input: 'sent' },
            { index: 3, input: 'sent' },
          ],
          field: null,
          error: 'Observation failed.',
          failure,
        },
      }),
    ),
    4,
  );

  // click_points stopped at point 1 -> failedFrom = 1; preflight at point 1 -> 0.
  const clickPointsReq = browserRequestSchema.parse({
    ...base,
    type: 'click_points',
    view,
    points: [
      { x: 10, y: 10 },
      { x: 20, y: 20 },
    ],
  });
  assert.equal(
    actionFailedFrom(
      clickPointsReq,
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'click_points',
        result: {
          state: 'stopped',
          page,
          points: [
            { index: 0, input: 'sent' },
            { index: 1, input: 'not_sent' },
          ],
          point: 1,
          error: 'Target changed.',
          failure,
        },
      }),
    ),
    1,
  );
  assert.equal(
    actionFailedFrom(
      clickPointsReq,
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'click_points',
        result: {
          state: 'stopped',
          page,
          points: [
            { index: 0, input: 'not_sent' },
            { index: 1, input: 'not_sent' },
          ],
          point: 1,
          error: 'Preflight failed on point 1.',
          failure: {
            ...failure,
            action: { status: 'not-attempted', result: null },
          },
        },
      }),
    ),
    0,
  );

  // click_sequence where pictured target 0 succeeded and named target 1 failed
  // -> failedFrom = 1 (points.length) so succeeded target 0 is not ringed.
  const clickSeqReq = browserRequestSchema.parse({
    ...base,
    type: 'click_sequence',
    view,
    targets: [{ x: 10, y: 10 }, { label: 'Confirm' }],
  });
  assert.equal(
    actionFailedFrom(
      clickSeqReq,
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'click_sequence',
        result: {
          state: 'stopped',
          page,
          points: [
            { index: 0, input: 'sent' },
            { index: 1, input: 'not_sent' },
          ],
          point: 1,
          error: 'Named target missing.',
          failure,
        },
      }),
    ),
    1,
  );
  assert.equal(
    actionFailedFrom(
      clickSeqReq,
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'click_sequence',
        result: {
          state: 'stopped',
          page,
          points: [
            { index: 0, input: 'not_sent' },
            { index: 1, input: 'not_sent' },
          ],
          point: 0,
          error: 'First target missing.',
          failure,
        },
      }),
    ),
    0,
  );

  // run_steps maps a stopped step index through pictured points (skipping key steps),
  // and preflight failure at step 2 with all receipts `not_sent` -> failedFrom = 0.
  const runStepsReq = browserRequestSchema.parse({
    ...base,
    type: 'run_steps',
    view,
    steps: [
      { action: 'write', x: 1, y: 2, text: 'hello' },
      { action: 'key', key: 'Enter' },
      { action: 'click', x: 3, y: 4 },
    ],
  });
  const stoppedStep = (step: number): number | undefined =>
    actionFailedFrom(
      runStepsReq,
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'run_steps',
        result: {
          state: 'stopped',
          page,
          steps: [
            { index: 0, input: 'sent' },
            { index: 1, input: step === 1 ? 'not_sent' : 'sent' },
            { index: 2, input: 'not_sent' },
          ],
          step,
          error: 'Stopped.',
          failure,
        },
      }),
    );
  // Step 1 is a key step after confirmed-sent point 0 -> maps to point 1 so
  // confirmed-sent point 0 is not ringed, while unreached point 1 is.
  assert.equal(stoppedStep(1), 1);
  // Step 2 is the second pictured point -> maps to point 1.
  assert.equal(stoppedStep(2), 1);
  // Trailing key step failure after all pictured points were sent -> points.length
  // (no succeeded pictured point is ringed).
  const trailingKeyReq = browserRequestSchema.parse({
    ...base,
    type: 'run_steps',
    view,
    steps: [
      { action: 'write', x: 1, y: 2, text: 'hello' },
      { action: 'key', key: 'Enter' },
    ],
  });
  assert.equal(
    actionFailedFrom(
      trailingKeyReq,
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'run_steps',
        result: {
          state: 'stopped',
          page,
          steps: [
            { index: 0, input: 'sent' },
            { index: 1, input: 'not_sent' },
          ],
          step: 1,
          error: 'Focus moved.',
          failure,
        },
      }),
    ),
    1,
  );
  // Preflight failure at step 2 leaves all receipts `not_sent` -> failedFrom = 0.
  assert.equal(
    actionFailedFrom(
      runStepsReq,
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'run_steps',
        result: {
          state: 'stopped',
          page,
          steps: [
            { index: 0, input: 'not_sent' },
            { index: 1, input: 'not_sent' },
            { index: 2, input: 'not_sent' },
          ],
          step: 2,
          error: 'Preflight failed at step 2.',
          failure: {
            ...failure,
            action: { status: 'not-attempted', result: null },
          },
        },
      }),
    ),
    0,
  );

  // Requests without pictured points return undefined.
  assert.equal(
    actionFailedFrom(
      browserRequestSchema.parse({ ...base, type: 'see_page', tab: 1 }),
      browserResponseSchema.parse({
        id,
        ok: false,
        error: 'Tab unavailable.',
        failure,
      }),
    ),
    undefined,
  );
});

void it('extracts direct target tabs, consumed views, and opened tabs for Monitor tracking', () => {
  assert.equal(
    requestTab(
      browserRequestSchema.parse({ ...base, type: 'see_page', tab: 12 }),
    ),
    12,
  );
  assert.equal(
    requestTab(
      browserRequestSchema.parse({ ...base, type: 'reload_tab', tab: 13 }),
    ),
    13,
  );
  assert.equal(
    requestTab(
      browserRequestSchema.parse({
        ...base,
        type: 'find_text',
        tab: 14,
        query: 'hello',
      }),
    ),
    14,
  );
  assert.equal(
    requestTab(
      browserRequestSchema.parse({
        ...base,
        type: 'navigate_tab',
        tab: 15,
        url: 'https://example.com/',
      }),
    ),
    15,
  );
  assert.equal(
    requestTab(
      browserRequestSchema.parse({
        ...base,
        type: 'open_link',
        tab: 15,
        url: 'https://example.com/',
      }),
    ),
    null,
  );
  assert.equal(
    requestTab(
      browserRequestSchema.parse({ ...base, type: 'close_tabs', tabs: [15] }),
    ),
    null,
  );
  assert.equal(
    requestView(
      browserRequestSchema.parse({
        ...base,
        type: 'click_sequence',
        view,
        targets: [{ label: 'Submit' }],
      }),
    ),
    view,
  );
  assert.equal(
    requestView(
      browserRequestSchema.parse({ ...base, type: 'see_page', tab: 12 }),
    ),
    null,
  );
  assert.equal(
    suppliedTab(
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'open_link',
        tab: 88,
      }),
    ),
    88,
  );
  assert.equal(
    suppliedTab(
      browserResponseSchema.parse({ id, ok: true, type: 'click', page }),
    ),
    null,
  );
  assert.equal(
    tabConfirmed(
      browserResponseSchema.parse({ id, ok: true, type: 'click', page }),
    ),
    true,
  );
  assert.equal(
    tabConfirmed(
      browserResponseSchema.parse({
        id,
        ok: false,
        error: 'No tab with id: 77.',
        failure: {
          stage: 'dispatch',
          code: 'browser-command-failed',
          action: null,
        },
      }),
    ),
    false,
  );
  assert.equal(
    tabConfirmed(
      browserResponseSchema.parse({
        id,
        ok: false,
        error: 'The page changed before clicking.',
        failure: {
          stage: 'dispatch',
          code: 'target-changed',
          action: { status: 'not-attempted', result: {} },
        },
      }),
    ),
    false,
  );
  assert.equal(
    tabConfirmed(
      browserResponseSchema.parse({
        id,
        ok: false,
        error: 'Action outcome could not be confirmed.',
        failure: {
          stage: 'dispatch',
          code: 'action-failed',
          action: { status: 'unknown', result: {} },
        },
      }),
    ),
    true,
  );
  // Unattempted excluded-page rejections do not confirm the tab.
  assert.equal(
    tabConfirmed(
      browserResponseSchema.parse({
        id,
        ok: false,
        error: 'This page is unavailable under Ventrilo’s page exclusions.',
        failure: {
          stage: 'dispatch',
          code: 'page-private',
          action: { status: 'not-attempted', result: null },
        },
      }),
    ),
    false,
  );
  // Post-action observation withheld on a page-private transition keeps the confirmed tab.
  assert.equal(
    tabConfirmed(
      browserResponseSchema.parse({
        id,
        ok: false,
        error: 'Sensitive entry is paused.',
        failure: {
          stage: 'observation',
          code: 'page-private',
          action: { status: 'succeeded', result: null },
        },
      }),
    ),
    true,
  );
  // Sensitive-entry pauses confirm the tab even when input was rejected before focus.
  assert.equal(
    tabConfirmed(
      browserResponseSchema.parse({
        id,
        ok: false,
        error: 'Sensitive entry is paused.',
        failure: {
          stage: 'dispatch',
          code: 'sensitive-entry-required',
          action: { status: 'not-attempted', result: null },
        },
      }),
    ),
    true,
  );
  // Stopped batches that attempted no input (and captured no page) do not confirm the tab.
  assert.equal(
    tabConfirmed(
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'click_sequence',
        result: {
          state: 'stopped',
          page: null,
          points: [{ index: 0, input: 'not_sent' }],
          point: 0,
          error: 'This page is unavailable under Ventrilo’s page exclusions.',
          failure: {
            stage: 'dispatch',
            code: 'page-private',
            action: { status: 'not-attempted', result: null },
          },
        },
      }),
    ),
    false,
  );
  // Stopped batches that hit sensitive-entry-required, attempted input, or returned a page confirm the tab.
  assert.equal(
    tabConfirmed(
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'write_fields',
        result: {
          state: 'stopped',
          page: null,
          fields: [{ index: 0, input: 'not_sent' }],
          field: 0,
          error: 'Sensitive entry is paused.',
          failure: {
            stage: 'dispatch',
            code: 'sensitive-entry-required',
            action: { status: 'not-attempted', result: null },
          },
        },
      }),
    ),
    true,
  );
  assert.equal(
    tabConfirmed(
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'run_steps',
        result: {
          state: 'stopped',
          page: null,
          steps: [{ index: 0, input: 'unknown' }],
          step: 0,
          error: 'Step outcome unknown.',
          failure: {
            stage: 'dispatch',
            code: 'run-steps-stopped',
            action: { status: 'unknown', result: null },
          },
        },
      }),
    ),
    true,
  );
  assert.equal(
    tabConfirmed(
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'click_points',
        result: {
          state: 'stopped',
          page,
          points: [{ index: 0, input: 'not_sent' }],
          point: 0,
          error: 'Target changed.',
          failure: {
            stage: 'dispatch',
            code: 'click-points-stopped',
            action: { status: 'not-attempted', result: null },
          },
        },
      }),
    ),
    true,
  );
});

void it('tracks label/tab requests and text-mode action results without fabricating pictured points', () => {
  const textPage = {
    mode: 'text' as const,
    url: 'https://example.com/',
    title: 'Example',
    text: 'Rows loaded',
    scope: 'loaded_top_document' as const,
    limited_by: 'none' as const,
    omitted_subtrees: {
      hidden: 0,
      chrome: 0,
      embedded_documents: 0,
      graphics: 0,
    },
  };
  const labelClick = browserRequestSchema.parse({
    ...base,
    type: 'click',
    tab: 9,
    label: 'Search',
    observe: 'text',
  });
  const labelWrite = browserRequestSchema.parse({
    ...base,
    type: 'write',
    view,
    label: 'Filter',
    text: 'Tiger',
    observe: 'text',
  });
  const labelFields = browserRequestSchema.parse({
    ...base,
    type: 'write_fields',
    tab: 9,
    fields: [{ label: 'Filter', text: 'Tiger' }],
  });
  const labelSteps = browserRequestSchema.parse({
    ...base,
    type: 'run_steps',
    tab: 9,
    steps: [
      { action: 'write', label: 'Filter', text: 'Tiger' },
      { action: 'read_text' },
    ],
    observe: 'text',
  });
  for (const req of [labelClick, labelWrite, labelFields, labelSteps])
    assert.equal(picturedAction(req), null, req.type);

  assert.equal(requestTab(labelClick), 9);
  assert.equal(requestView(labelClick), null);
  assert.equal(requestTab(labelWrite), null);
  assert.equal(requestView(labelWrite), view);
  assert.equal(requestTab(labelFields), 9);
  assert.equal(requestTab(labelSteps), 9);

  const textWriteResponse = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'write',
    page: textPage,
  });
  assert.equal(suppliedView(textWriteResponse), null);
  assert.equal(tabConfirmed(textWriteResponse), true);
  assert.equal(actionFailedFrom(labelWrite, textWriteResponse), undefined);

  const stoppedTextSteps = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'run_steps',
    result: {
      state: 'stopped',
      page: textPage,
      steps: [
        { index: 0, input: 'sent' },
        { index: 1, input: 'not_sent' },
      ],
      step: 1,
      error: 'Stopped at read_text',
      failure: {
        stage: 'observation',
        code: 'run-steps-stopped',
        action: { status: 'succeeded', result: null },
      },
    },
  });
  assert.equal(tabConfirmed(stoppedTextSteps), true);
  assert.equal(actionFailedFrom(labelSteps, stoppedTextSteps), undefined);

  const mixedCoordSteps = browserRequestSchema.parse({
    ...base,
    type: 'run_steps',
    view,
    steps: [{ action: 'click', x: 1, y: 2 }, { action: 'read_text' }],
    observe: 'text',
  });
  assert.equal(actionFailedFrom(mixedCoordSteps, stoppedTextSteps), 1);
});

void it('tracks inspect_video and sample_video views without pictured-action points', () => {
  const inspectReq = browserRequestSchema.parse({
    ...base,
    type: 'inspect_video',
    view,
    x: 24,
    y: 36,
  });
  assert.equal(picturedAction(inspectReq), null);
  assert.equal(requestTab(inspectReq), null);
  assert.equal(requestView(inspectReq), view);

  const sampleReq = browserRequestSchema.parse({
    ...base,
    type: 'sample_video',
    view,
    x: 24,
    y: 36,
    count: 4,
  });
  assert.equal(picturedAction(sampleReq), null);
  assert.equal(requestTab(sampleReq), null);
  assert.equal(requestView(sampleReq), view);
});

void it('records both pictured drag endpoints and rejects missing, extra or invalid coordinates', () => {
  const input = {
    ...base,
    type: 'drag',
    view,
    x: 12,
    y: 34.5,
    to_x: 98,
    to_y: 1,
  };
  const request = browserRequestSchema.parse(input);
  assert.equal(requestView(request), view);
  assert.equal(requestTab(request), null);
  assert.deepEqual(picturedAction(request), {
    view,
    points: [
      { x: 12, y: 34.5 },
      { x: 98, y: 1 },
    ],
  });
  for (const override of [
    { to_y: undefined },
    { view: undefined },
    { to_x: -1 },
    { to_x: Infinity },
    { tab: 1 },
    { steps: 99 },
  ])
    assert.equal(
      browserRequestSchema.safeParse({ ...input, ...override }).success,
      false,
    );
});
