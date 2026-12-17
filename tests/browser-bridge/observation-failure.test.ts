import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  browserResponseSchema,
  pageTextSchema,
  pageViewSchema,
  serializeBrowserResponse,
  responseHasObservation,
  withoutObservation,
} from '../../src/browser-bridge/index.ts';

const id = '58468bb5-12f4-4215-bd95-1dd34a984709';
const page = pageViewSchema.parse({
  view: id,
  url: 'https://fixture.example/private',
  title: 'Withheld page',
  settling: 'settled',
  png: 'aGk=',
  openedTabs: [42],
});
const textPage = pageTextSchema.parse({
  mode: 'text',
  url: 'https://fixture.example/private',
  title: 'Withheld text page',
  text: 'Private content',
  scope: 'loaded_top_document',
  limited_by: 'none',
  omitted_subtrees: {
    hidden: 0,
    chrome: 0,
    embedded_documents: 0,
    graphics: 0,
  },
  openedTabs: [42],
});

void test('keeps nested reads compatible with Workers that did not request HTTP status', () => {
  const reply = (status: object) => ({
    id,
    ok: true,
    type: 'run_steps',
    result: {
      state: 'complete',
      page: { ...page, ...status },
      steps: [
        { index: 0, input: 'not_sent', text: { ...textPage, ...status } },
      ],
    },
  });
  const current = browserResponseSchema.parse(reply({ response_status: 429 }));
  assert.deepEqual(
    JSON.parse(serializeBrowserResponse(current, true)),
    current,
  );
  assert.deepEqual(
    JSON.parse(serializeBrowserResponse(current, false)),
    reply({}),
  );
});

void test('withholds a completed batch screenshot and retains its input and opened-tab receipts', () => {
  const response = {
    id,
    ok: true,
    type: 'click_points',
    result: {
      state: 'complete',
      points: [{ index: 0, input: 'sent' }],
      page,
    },
  } as const;
  const complete = browserResponseSchema.parse(response);
  assert.ok(complete.ok);
  for (const code of [
    'device-storage-full',
    'device-storage-check-failed',
    'page-private',
  ] as const) {
    const result = browserResponseSchema.parse(
      withoutObservation(complete, code, 'Observation unavailable.'),
    );
    assert.ok(result.ok && result.type === 'click_points');
    assert.deepEqual(result.result, {
      state: 'stopped',
      page: null,
      point: null,
      points: [{ index: 0, input: 'sent' }],
      error: 'Observation unavailable.',
      failure: {
        stage: 'observation',
        code,
        action: { status: 'succeeded', result: { openedTabs: [42] } },
      },
    });
  }
});

void test('keeps an already stopped batch’s original failure and per-step input state', () => {
  const response = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'run_steps',
    result: {
      state: 'stopped',
      page,
      steps: [
        { index: 0, input: 'sent' },
        { index: 1, input: 'unknown' },
        { index: 2, input: 'not_sent' },
      ],
      step: 1,
      error: 'Step did not confirm dispatch.',
      failure: {
        stage: 'dispatch',
        code: 'step-failed',
        action: { status: 'unknown', result: null },
      },
    },
  });
  assert.ok(response.ok && response.type === 'run_steps');
  const result = browserResponseSchema.parse(
    withoutObservation(response, 'page-private', 'Observation withheld.'),
  );
  assert.ok(result.ok && result.type === 'run_steps');
  assert.deepEqual(result.result, {
    ...response.result,
    page: null,
    error: 'Step did not confirm dispatch. Observation withheld.',
    failure: {
      stage: 'dispatch',
      code: 'step-failed',
      action: { status: 'unknown', result: { openedTabs: [42] } },
    },
  });
});

void test('detects text-mode action observations and intermediate run_steps read_text payloads', () => {
  const clickText = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'click',
    page: textPage,
  });
  const stoppedWithReadText = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'run_steps',
    result: {
      state: 'stopped',
      page: null,
      steps: [
        { index: 0, input: 'not_sent', text: textPage },
        { index: 1, input: 'not_sent' },
      ],
      step: 1,
      error: 'Sensitive entry paused.',
      failure: {
        stage: 'dispatch',
        code: 'sensitive-entry-required',
        action: { status: 'not-attempted', result: null },
      },
    },
  });
  const stoppedWithoutObservation = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'run_steps',
    result: {
      state: 'stopped',
      page: null,
      steps: [{ index: 0, input: 'not_sent' }],
      step: 0,
      error: 'Missing control.',
      failure: {
        stage: 'dispatch',
        code: 'run-steps-stopped',
        action: { status: 'not-attempted', result: null },
      },
    },
  });
  const openLink = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'open_link',
    tab: 9,
  });

  assert.equal(responseHasObservation(clickText), true);
  assert.equal(responseHasObservation(stoppedWithReadText), true);
  assert.equal(responseHasObservation(stoppedWithoutObservation), false);
  assert.equal(responseHasObservation(openLink), false);
});

void test('withholds text-mode action observations while preserving openedTabs and strips run_steps step.text', () => {
  const clickText = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'click',
    page: textPage,
  });
  assert.ok(clickText.ok);
  const withheldClick = browserResponseSchema.parse(
    withoutObservation(clickText, 'page-private', 'Observation withheld.'),
  );
  assert.deepEqual(withheldClick, {
    id,
    ok: false,
    error: 'Observation withheld.',
    failure: {
      stage: 'observation',
      code: 'page-private',
      action: { status: 'succeeded', result: { openedTabs: [42] } },
    },
  });

  const completeRunSteps = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'run_steps',
    result: {
      state: 'complete',
      page: textPage,
      steps: [
        { index: 0, input: 'sent' },
        { index: 1, input: 'not_sent', text: textPage },
      ],
    },
  });
  assert.ok(completeRunSteps.ok);
  const withheldRunSteps = browserResponseSchema.parse(
    withoutObservation(
      completeRunSteps,
      'page-private',
      'Observation withheld.',
    ),
  );
  assert.ok(withheldRunSteps.ok && withheldRunSteps.type === 'run_steps');
  assert.equal(responseHasObservation(withheldRunSteps), false);
  assert.deepEqual(withheldRunSteps.result, {
    state: 'stopped',
    page: null,
    step: null,
    steps: [
      { index: 0, input: 'sent' },
      { index: 1, input: 'not_sent' },
    ],
    error: 'Observation withheld.',
    failure: {
      stage: 'observation',
      code: 'page-private',
      action: { status: 'succeeded', result: { openedTabs: [42] } },
    },
  });

  const readOnlyRunSteps = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'run_steps',
    result: {
      state: 'complete',
      page: textPage,
      steps: [{ index: 0, input: 'not_sent', text: textPage }],
    },
  });
  assert.ok(readOnlyRunSteps.ok);
  const withheldReadOnly = browserResponseSchema.parse(
    withoutObservation(
      readOnlyRunSteps,
      'page-private',
      'Observation withheld.',
    ),
  );
  assert.ok(withheldReadOnly.ok && withheldReadOnly.type === 'run_steps');
  assert.equal(withheldReadOnly.result.state, 'stopped');
  assert.equal(withheldReadOnly.result.failure.action?.status, 'not-attempted');

  const stoppedAfterReadText = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'run_steps',
    result: {
      state: 'stopped',
      page: null,
      steps: [
        { index: 0, input: 'not_sent', text: textPage },
        { index: 1, input: 'not_sent' },
      ],
      step: 1,
      error: 'Sensitive entry is paused.',
      failure: {
        stage: 'dispatch',
        code: 'sensitive-entry-required',
        action: { status: 'not-attempted', result: null },
      },
    },
  });
  assert.ok(stoppedAfterReadText.ok);
  const withheldStopped = browserResponseSchema.parse(
    withoutObservation(
      stoppedAfterReadText,
      'page-private',
      'Sensitive entry is paused.',
    ),
  );
  assert.ok(withheldStopped.ok && withheldStopped.type === 'run_steps');
  assert.equal(responseHasObservation(withheldStopped), false);
  assert.deepEqual(withheldStopped.result, {
    state: 'stopped',
    page: null,
    step: 1,
    steps: [
      { index: 0, input: 'not_sent' },
      { index: 1, input: 'not_sent' },
    ],
    error: 'Sensitive entry is paused.',
    failure: {
      stage: 'dispatch',
      code: 'sensitive-entry-required',
      action: { status: 'not-attempted', result: null },
    },
  });
});

void test('treats inspect_video and sample_video as observations and reports input status accurately when withheld', () => {
  const inspected = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'inspect_video',
    result: {
      covered: false,
      current_time: 10,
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
  });
  assert.equal(responseHasObservation(inspected), true);
  assert.ok(inspected.ok);
  const withheldInspected = browserResponseSchema.parse(
    withoutObservation(inspected, 'page-private', 'Observation withheld.'),
  );
  assert.deepEqual(withheldInspected, {
    id,
    ok: false,
    error: 'Observation withheld.',
    failure: {
      stage: 'observation',
      code: 'page-private',
      action: { status: 'not-attempted', result: null },
    },
  });

  const sampleBase = {
    png: 'iVBORw0KGgo=',
    width: 640,
    height: 360,
    cols: 2,
    rows: 1,
    tile_width: 300,
    tile_height: 168,
    duration: 60,
    original_time: 5,
    restored_time: 5,
    video_width: 1280,
    video_height: 720,
    frames: [
      { index: 0, requested_time: 10, actual_time: 10, status: 'ok' as const },
    ],
  };
  const liveSample = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'sample_video',
    result: { ...sampleBase, capture_method: 'live', input: 'sent' },
  });
  assert.equal(responseHasObservation(liveSample), true);
  assert.ok(liveSample.ok);
  const withheldLive = browserResponseSchema.parse(
    withoutObservation(liveSample, 'page-private', 'Observation withheld.'),
  );
  assert.equal(withheldLive.ok, false);
  assert.equal(withheldLive.failure.action?.status, 'succeeded');

  for (const method of [
    'vtt-thumbnails',
    'cors-decoder',
    'hidden-decoder',
  ] as const) {
    const detachedSample = browserResponseSchema.parse({
      id,
      ok: true,
      type: 'sample_video',
      result: { ...sampleBase, capture_method: method, input: 'not_sent' },
    });
    assert.equal(responseHasObservation(detachedSample), true);
    assert.ok(detachedSample.ok);
    const withheldDetached = browserResponseSchema.parse(
      withoutObservation(
        detachedSample,
        'page-private',
        'Observation withheld.',
      ),
    );
    assert.equal(withheldDetached.ok, false);
    assert.equal(withheldDetached.failure.action?.status, 'not-attempted');
  }

  const unknownInputSample = browserResponseSchema.parse({
    id,
    ok: true,
    type: 'sample_video',
    result: {
      ...sampleBase,
      capture_method: 'future_method',
      input: 'future_input_state',
    },
  });
  assert.ok(unknownInputSample.ok);
  const withheldUnknown = browserResponseSchema.parse(
    withoutObservation(
      unknownInputSample,
      'page-private',
      'Observation withheld.',
    ),
  );
  assert.equal(withheldUnknown.ok, false);
  assert.equal(withheldUnknown.failure.action?.status, 'unknown');
});
