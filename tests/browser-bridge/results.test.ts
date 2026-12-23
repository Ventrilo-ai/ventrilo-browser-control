import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  browserRequestSchema,
  browserResponseSchema,
  closeTabsResultSchema,
  navigateTabResultSchema,
  tabsSchema,
  pageTextSchema,
  pageViewSchema,
  responseImage,
  runStepsResultSchema,
  type BrowserRequest,
} from '../../src/browser-bridge/index.ts';
import { encodedLocalFileSchema } from '../../src/stored-files/contracts.ts';
import { readBrowserResult } from '../../src/browser-bridge/server.ts';

const browser = '58468bb5-12f4-4215-bd95-1dd34a984709';
const id = '01a1c77a-1ea1-7411-ad9c-fe4a493153cb';
const fileId = '01a1c286-6504-7490-8b4a-21e628289a60';
const target = {
  browser,
  id,
  context: { thread: '1234567890abcdef1234567890abcdef' },
};
const point = { view: fileId, x: 10, y: 20 };
const page = pageViewSchema.parse({
  mode: 'image',
  view: fileId,
  url: 'https://example.test/',
  title: 'Example',
  settling: 'settled',
  png: 'iVBORw0KGgo=',
  timings: {
    captureMs: 12,
    measureMs: 4,
    renderMs: 5,
    documents: 1,
    extensionMs: 15,
  },
});
const timed = { ...page, timings: { ...page.timings, bridgeMs: 31 } };
const file = {
  file_id: fileId,
  browser,
  file_name: 'video.mp4',
  mime_type: 'video/mp4',
  size_bytes: 1,
  sha256: '0'.repeat(64),
};

void it('preserves every successful metadata result instead of interpreting it as a page', () => {
  const examples: { request: BrowserRequest; body: unknown }[] = [
    {
      request: browserRequestSchema.parse({ ...target, type: 'tabs' }),
      body: (() => {
        const parsed = tabsSchema.parse([
          { tab: 7, title: 'Example', url: 'https://example.test/' },
          {
            tab: 8,
            title: 'Sleeping',
            url: 'https://example.test/sleep',
            state: 'frozen',
          },
          {
            tab: 9,
            title: 'Future',
            url: 'https://example.test/future',
            state: 'archived',
            pinned: true,
          },
        ]);
        assert.deepEqual(parsed[2], {
          tab: 9,
          title: 'Future',
          url: 'https://example.test/future',
        });
        assert.equal('state' in parsed[2], false);
        return parsed;
      })(),
    },
    {
      request: browserRequestSchema.parse({
        ...target,
        type: 'open_link',
        tab: 7,
        url: 'https://example.test/',
      }),
      body: 8,
    },
    {
      request: browserRequestSchema.parse({
        ...target,
        type: 'close_tabs',
        tabs: [7],
      }),
      body: closeTabsResultSchema.parse({
        results: [{ tab: 7, status: 'closed' }],
      }),
    },
    {
      request: browserRequestSchema.parse({
        ...target,
        type: 'navigate_tab',
        tab: 7,
        url: 'https://example.test/search?q=private',
      }),
      body: { tab: 7, status: 'observed', url: 'https://example.test/search' },
    },
    {
      request: browserRequestSchema.parse({
        ...target,
        type: 'navigate_tab',
        tab: 7,
        url: 'https://example.test/start',
      }),
      body: {
        tab: 7,
        status: 'redirected',
        url: 'https://example.test/landing',
      },
    },
    {
      request: browserRequestSchema.parse({
        ...target,
        type: 'navigate_tab',
        tab: 7,
        url: 'https://example.test/slow',
      }),
      body: {
        tab: 7,
        status: 'requested',
        loading_state: 'loading',
        reason: 'Chrome accepted the navigation, and the tab is still loading.',
      },
    },
    {
      request: browserRequestSchema.parse({
        browser,
        id,
        type: 'read_file',
        file_id: fileId,
      }),
      body: encodedLocalFileSchema.parse({ ...file, content_base64: 'eA==' }),
    },
  ];
  for (const example of examples)
    assert.deepEqual(
      readBrowserResult(example.request, example.body, 31),
      example.body,
      example.request.type,
    );
});

void it('navigation receipts distinguish a pending landing and expose only the observed origin and path', () => {
  const receipt = (result: unknown) =>
    browserResponseSchema.safeParse({
      id,
      ok: true,
      type: 'navigate_tab',
      result,
    }).success;
  assert.ok(receipt({ tab: 7, status: 'requested' }));
  assert.ok(
    navigateTabResultSchema.safeParse({ tab: 7, status: 'requested' }).success,
  );
  assert.ok(
    receipt({ tab: 7, status: 'observed', url: 'https://example.test/a' }),
  );
  assert.ok(
    receipt({ tab: 7, status: 'redirected', url: 'https://example.test/b' }),
  );
  assert.ok(
    navigateTabResultSchema.safeParse({
      tab: 7,
      status: 'redirected',
      url: 'http://example.test/b',
    }).success,
  );
  assert.equal(receipt({ tab: 7, status: 'observed' }), false);
  assert.equal(receipt({ tab: 7, status: 'redirected' }), false);
  assert.equal(
    receipt({ tab: 7, status: 'requested', url: 'https://example.test/a' }),
    false,
  );
  for (const state of [
    'loading',
    'complete',
    'error',
    'superseded',
    'unknown',
  ] as const) {
    assert.ok(
      receipt({
        tab: 7,
        status: 'requested',
        loading_state: state,
        reason: 'Navigation state reported.',
      }),
      state,
    );
  }
  assert.equal(
    receipt({
      tab: 7,
      status: 'requested',
      loading_state: 'idle',
      reason: 'Unsupported state.',
    }),
    false,
  );
  assert.equal(
    receipt({
      tab: 7,
      status: 'requested',
      loading_state: 'loading',
      reason: '',
    }),
    false,
  );
  assert.equal(
    receipt({
      tab: 7,
      status: 'requested',
      loading_state: 'loading',
      reason: 'x'.repeat(301),
    }),
    false,
  );
  for (const url of [
    'https://example.test/a?q=sensitive',
    'https://example.test/a#sensitive',
    'https://user:password@example.test/a',
    'chrome://settings/',
    'file:///local-page',
    'about:blank',
    'not a URL',
  ]) {
    assert.equal(receipt({ tab: 7, status: 'observed', url }), false);
    assert.equal(receipt({ tab: 7, status: 'redirected', url }), false);
  }
});

void it('preserves text results without adding image views or image timings', () => {
  const request = browserRequestSchema.parse({
    ...target,
    type: 'see_page',
    tab: 7,
    mode: 'text',
  });
  const text = pageTextSchema.parse({
    mode: 'text',
    url: 'https://example.test/',
    title: 'Example',
    text: 'Loaded content',
    scope: 'loaded_top_document',
    limited_by: 'none',
    omitted_subtrees: {
      hidden: 0,
      chrome: 0,
      embedded_documents: 0,
      graphics: 0,
    },
  });
  assert.deepEqual(readBrowserResult(request, text, 31), text);
  assert.throws(() => readBrowserResult(request, page, 31));
});

void it('adds bridge timing to each single-image operation and validates the image result', () => {
  const requests = [
    { ...target, type: 'see_page', tab: 7 },
    { ...target, type: 'reload_tab', tab: 7 },
    { ...target, ...point, type: 'click' },
    { ...target, ...point, type: 'press_key', key: 'Enter' },
    { ...target, ...point, type: 'drag', to_x: 10, to_y: 20 },
    { ...target, ...point, type: 'scroll', direction: 'down' },
    { ...target, ...point, type: 'write', text: 'value' },
    {
      ...target,
      ...point,
      type: 'upload_file',
      file: { file_name: 'x.txt', content_base64: 'eA==' },
      sha256: '0'.repeat(64),
      size_bytes: 1,
    },
  ];
  for (const value of requests) {
    const request = browserRequestSchema.parse(value);
    assert.deepEqual(readBrowserResult(request, page, 31), timed, request.type);
    assert.throws(() => readBrowserResult(request, { tabs: [] }, 31));
  }
  const { timings, ...untimed } = page;
  assert.ok(timings);
  assert.deepEqual(
    readBrowserResult(browserRequestSchema.parse(requests[0]), untimed, 31),
    untimed,
  );
});

void it('retains find coverage and batch receipts while timing only their available page', () => {
  const findRequest = browserRequestSchema.parse({
    ...target,
    type: 'find_text',
    tab: 7,
    query: 'Example',
  });
  const found = {
    page,
    find: {
      found: false,
      visibility: null,
      searched_documents: 1,
      unavailable_frames: 0,
      first_unavailable_reason: null,
      scope_complete: true,
      reveal_error: null,
    },
  };
  assert.deepEqual(readBrowserResult(findRequest, found, 31), {
    ...found,
    page: timed,
  });
  const batches = [
    {
      request: {
        ...target,
        type: 'write_fields',
        view: fileId,
        fields: [{ x: 10, y: 20, text: 'x' }],
      },
      key: 'fields',
    },
    {
      request: {
        ...target,
        type: 'click_points',
        view: fileId,
        points: [{ x: 10, y: 20 }],
      },
      key: 'points',
    },
    {
      request: {
        ...target,
        type: 'click_sequence',
        view: fileId,
        targets: [{ x: 10, y: 20 }],
      },
      key: 'points',
    },
  ];
  for (const example of batches) {
    const request = browserRequestSchema.parse(example.request);
    const complete = {
      state: 'complete',
      page,
      [example.key]: [{ index: 0, input: 'sent' }],
    };
    assert.deepEqual(readBrowserResult(request, complete, 31), {
      ...complete,
      page: timed,
    });
    const stopped = {
      state: 'stopped',
      page: null,
      [example.key]: [{ index: 0, input: 'not_sent' }],
      [example.key === 'fields' ? 'field' : 'point']: 0,
      error: 'Target changed',
      failure: {
        stage: 'dispatch',
        code: 'target-changed',
        action: { status: 'not-attempted', result: null },
      },
    };
    assert.deepEqual(readBrowserResult(request, stopped, 31), stopped);
  }
});

void it('preserves text action results and returns null from responseImage for PageText', () => {
  const textPage = pageTextSchema.parse({
    mode: 'text',
    url: 'https://example.test/',
    title: 'Example',
    text: 'Tiger Nixon\tEdinburgh\t$320,800',
    scope: 'loaded_top_document',
    limited_by: 'none',
    omitted_subtrees: {
      hidden: 0,
      chrome: 0,
      embedded_documents: 0,
      graphics: 0,
    },
    openedTabs: [9],
  });

  const singleClick = browserRequestSchema.parse({
    ...target,
    type: 'click',
    tab: 7,
    label: 'Search',
    observe: 'text',
  });
  const singleResult = readBrowserResult(singleClick, textPage, 12);
  assert.deepEqual(singleResult, textPage);
  assert.equal(
    responseImage(
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'click',
        page: textPage,
      }),
    ),
    null,
  );
  assert.deepEqual(
    responseImage(
      browserResponseSchema.parse({ id, ok: true, type: 'click', page }),
    ),
    page,
  );

  const stepsReq = browserRequestSchema.parse({
    ...target,
    type: 'run_steps',
    tab: 7,
    observe: 'text',
    steps: [
      { action: 'write', label: 'Search', text: 'Tiger Nixon' },
      { action: 'read_text' },
    ],
  });
  const stepsBody = {
    state: 'complete' as const,
    steps: [
      { index: 0, input: 'sent' as const },
      { index: 1, input: 'not_sent' as const, text: textPage },
    ],
    page: textPage,
  };
  assert.deepEqual(readBrowserResult(stepsReq, stepsBody, 12), stepsBody);
  assert.equal(
    responseImage(
      browserResponseSchema.parse({
        id,
        ok: true,
        type: 'run_steps',
        result: stepsBody,
      }),
    ),
    null,
  );

  for (const requestValue of [
    {
      ...target,
      type: 'press_key',
      ...point,
      key: 'Enter',
      observe: 'text',
    },
    {
      ...target,
      type: 'write',
      tab: 7,
      label: 'Search',
      text: 'Tiger',
      observe: 'text',
    },
  ]) {
    const req = browserRequestSchema.parse(requestValue);
    assert.deepEqual(readBrowserResult(req, textPage, 12), textPage);
  }

  for (const batchText of [
    {
      request: {
        ...target,
        type: 'write_fields',
        tab: 7,
        fields: [{ label: 'Search', text: 'Tiger' }],
        observe: 'text',
      },
      key: 'fields',
    },
    {
      request: {
        ...target,
        type: 'click_sequence',
        view: fileId,
        targets: [{ label: 'Apply' }],
        observe: 'text',
      },
      key: 'points',
    },
  ]) {
    const req = browserRequestSchema.parse(batchText.request);
    const body = {
      state: 'complete',
      [batchText.key]: [{ index: 0, input: 'sent' }],
      page: textPage,
    };
    assert.deepEqual(readBrowserResult(req, body, 12), body);
  }

  // Complete run_steps receipts must match read_text vs action steps.
  assert.equal(
    runStepsResultSchema.safeParse({
      state: 'complete',
      steps: [{ index: 0, input: 'sent', text: textPage }],
      page: textPage,
    }).success,
    false,
  );
  assert.equal(
    runStepsResultSchema.safeParse({
      state: 'complete',
      steps: [{ index: 0, input: 'not_sent' }],
      page: textPage,
    }).success,
    false,
  );
});
