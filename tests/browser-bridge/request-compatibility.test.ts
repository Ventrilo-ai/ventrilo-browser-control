import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  browserResponseSchema,
  parseBrowserRequest,
  responseImage,
  tabConfirmed,
  unsupportedBrowserCommandResponse,
} from '../../src/browser-bridge/index.ts';

const browser = '11111111-1111-4111-8111-111111111111';
const otherBrowser = '22222222-2222-4222-8222-222222222222';
const id = '33333333-3333-4333-8333-333333333333';
const view = '44444444-4444-4444-8444-444444444444';
const fileId = '55555555-5555-4555-8555-555555555555';
const context = { thread: 'a'.repeat(32) };

void it('accepts supported tool and file requests for the connected browser', () => {
  const seePage = parseBrowserRequest(
    { type: 'see_page', id, browser, context, tab: 7 },
    browser,
  );
  assert.equal(seePage.status, 'ok');
  assert.equal(seePage.request.type, 'see_page');
  assert.equal(seePage.request.tab, 7);

  const seekVideo = parseBrowserRequest(
    {
      type: 'seek_video',
      id,
      browser,
      context,
      view,
      x: 100,
      y: 200,
      seconds: 12,
    },
    browser,
  );
  assert.equal(seekVideo.status, 'ok');
  assert.equal(seekVideo.request.type, 'seek_video');
  assert.equal(seekVideo.request.seconds, 12);

  const inspectVideo = parseBrowserRequest(
    {
      type: 'inspect_video',
      id,
      browser,
      context,
      view,
      x: 100,
      y: 200,
      track: 0,
      start: 10,
      end: 60,
    },
    browser,
  );
  assert.equal(inspectVideo.status, 'ok');
  assert.equal(inspectVideo.request.type, 'inspect_video');
  assert.equal(inspectVideo.request.track, 0);

  const sampleVideo = parseBrowserRequest(
    {
      type: 'sample_video',
      id,
      browser,
      context,
      view,
      x: 100,
      y: 200,
      count: 6,
      source: 'thumbnails',
    },
    browser,
  );
  assert.equal(sampleVideo.status, 'ok');
  assert.equal(sampleVideo.request.type, 'sample_video');
  assert.equal(sampleVideo.request.source, 'thumbnails');

  const readFile = parseBrowserRequest(
    { type: 'read_file', id, browser, file_id: fileId },
    browser,
  );
  assert.equal(readFile.status, 'ok');
  assert.equal(readFile.request.type, 'read_file');
  assert.equal(readFile.request.file_id, fileId);
});

void it('marks unknown commands and additive parameters for this browser as unsupported', () => {
  const longCommandName = 'future_' + 'x'.repeat(80);
  const cases: readonly { readonly payload: unknown; readonly type: string }[] =
    [
      {
        type: 'future_command',
        payload: {
          type: 'future_command',
          id,
          browser,
          context,
          view,
          x: 100,
          y: 200,
          seconds: 12,
        },
      },
      {
        type: longCommandName,
        payload: {
          type: longCommandName,
          id,
          browser,
          context,
        },
      },
      {
        type: 'see_page',
        payload: {
          type: 'see_page',
          id,
          browser,
          context,
          tab: 7,
          future_option: true,
        },
      },
      {
        type: 'run_steps',
        payload: {
          type: 'run_steps',
          id,
          browser,
          context,
          view,
          steps: [{ action: 'future_action', x: 100, y: 200, seconds: 5 }],
        },
      },
      {
        type: 'connector_ready_v2',
        payload: { type: 'connector_ready_v2', id, browser, context },
      },
      {
        type: 'page_exclusions_v2',
        payload: { type: 'page_exclusions_v2', id, browser, context },
      },
      {
        type: 'inspect_video',
        payload: {
          type: 'inspect_video',
          id,
          browser,
          context,
          view,
          x: 100,
          y: 200,
          future_flag: true,
        },
      },
      {
        type: 'sample_video',
        payload: {
          type: 'sample_video',
          id,
          browser,
          context,
          view,
          x: 100,
          y: 200,
          source: 'future_mode',
        },
      },
    ];

  for (const { payload, type } of cases) {
    const parsed = parseBrowserRequest(payload, browser);
    assert.equal(parsed.status, 'unsupported');
    assert.equal(parsed.id, id);
    assert.equal(parsed.type, type);
    assert.ok(parsed.issues.length > 0);
  }

  const withUnknownKey = parseBrowserRequest(
    {
      type: 'see_page',
      id,
      browser,
      context,
      tab: 7,
      future_option: 'secret-value',
    },
    browser,
  );
  assert.equal(withUnknownKey.status, 'unsupported');
  assert.ok(
    withUnknownKey.issues.some(
      (issue) =>
        issue.code === 'unrecognized_keys' &&
        issue.keys?.includes('future_option') === true,
    ),
  );
  assert.equal(
    JSON.stringify(withUnknownKey.issues).includes('secret-value'),
    false,
  );
});

void it('rejects malformed envelopes and commands targeting another browser as invalid', () => {
  const invalidPayloads: readonly unknown[] = [
    null,
    'not an object',
    { type: 'connector_unknown' },
    { id: 'not-a-uuid', browser, type: 'future_command' },
    { id, browser: 'not-a-uuid', type: 'future_command' },
    { id, browser, type: '' },
    { type: 'see_page', id, browser: otherBrowser, context, tab: 7 },
    { type: 'future_command', id, browser: otherBrowser, context, view },
    { type: 'connector_accepted', id, browser },
    { type: 'page_exclusions', id, browser },
    { type: 'connector_ready', id, browser },
  ];

  for (const payload of invalidPayloads) {
    const parsed = parseBrowserRequest(payload, browser);
    assert.equal(parsed.status, 'invalid');
    assert.ok(parsed.reason.length > 0);
  }

  const secretInvalid = parseBrowserRequest(
    { id: 'secret-envelope-sentinel', browser, type: 'see_page' },
    browser,
  );
  assert.equal(secretInvalid.status, 'invalid');
  assert.equal(
    secretInvalid.reason.includes('secret-envelope-sentinel'),
    false,
  );
});

void it('builds a valid not-attempted error response that leaves Monitor pointers and tabs untouched', () => {
  const response = browserResponseSchema.parse(
    unsupportedBrowserCommandResponse(id),
  );
  assert.equal(response.ok, false);
  assert.equal(response.id, id);
  assert.match(response.error, /Update the extension/u);
  assert.deepEqual(response.failure, {
    stage: 'dispatch',
    code: 'unsupported-browser-command',
    action: { status: 'not-attempted', result: null },
  });

  assert.equal(responseImage(response), null);
  assert.equal(tabConfirmed(response), false);
});
