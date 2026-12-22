import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  formatUnsupportedSteeringMessage,
  type HistoryEntry,
  type MonitorChat,
} from '../../src/monitor/index.ts';
import type { MonitorStore } from '../../extension/agents/state.ts';
import type { MonitorSurface } from '../../extension/agents/surface.ts';
import {
  buildTeam,
  numberFamilyAgents,
  type Member,
} from '../../extension/agents/team.ts';
import { withMonitorTsxHooks } from './ui-test-helpers.ts';

async function loadGridModules() {
  return withMonitorTsxHooks(async () => {
    const { camGridDimensions, SecurityCamGrid } =
      await import('../../extension/agents/security-cam.tsx');
    const {
      buildFeedItems,
      SteerComposer,
      steeringSupportFor,
      StreamChatPanel,
    } = await import('../../extension/agents/stream-chat.tsx');
    return {
      camGridDimensions,
      SecurityCamGrid,
      buildFeedItems,
      SteerComposer,
      steeringSupportFor,
      StreamChatPanel,
    };
  });
}

const {
  camGridDimensions,
  SecurityCamGrid,
  buildFeedItems,
  SteerComposer,
  steeringSupportFor,
  StreamChatPanel,
} = await loadGridModules();

const now = new Date(2026, 10, 18, 12).getTime();

function makeChat(
  overrides: Partial<MonitorChat> & { id: string },
): MonitorChat {
  return {
    task: `Task ${overrides.id}`,
    report: { state: 'working' },
    agent: 'Claude',
    host: 'Claude',
    chat_url: null,
    firstAt: now - 10_000,
    lastAt: now,
    hidden: false,
    pinned: false,
    createdRevision: 1,
    activity: null,
    latestImage: null,
    issue: null,
    ...overrides,
  };
}

function makeFrame(
  overrides: Partial<HistoryEntry> & { id: string; thread: string },
): HistoryEntry {
  return {
    browser: 'browser-1',
    operation: 'see_page',
    caption_title: null,
    caption: null,
    attached_file: null,
    status: 'completed',
    action: null,
    view: null,
    observedAt: now,
    title: 'Example Page',
    url: 'https://example.com',
    file_name: null,
    sha256: null,
    bytes: 1,
    ...overrides,
  };
}

function membersOf(chats: readonly MonitorChat[]): readonly Member[] {
  const team = buildTeam(new Map(chats.map((chat) => [chat.id, chat])), now);
  return chats.map((chat) => {
    const member = team.members.get(chat.id);
    assert.ok(member);
    return member;
  });
}

void it('computes balanced grid dimensions across agent counts', () => {
  assert.deepEqual(camGridDimensions(1), { cols: 2, rows: 1 });
  assert.deepEqual(camGridDimensions(2), { cols: 2, rows: 1 });
  assert.deepEqual(camGridDimensions(3), { cols: 2, rows: 2 });
  assert.deepEqual(camGridDimensions(4), { cols: 2, rows: 2 });
  assert.deepEqual(camGridDimensions(5), { cols: 3, rows: 2 });
  assert.deepEqual(camGridDimensions(6), { cols: 3, rows: 2 });
  assert.deepEqual(camGridDimensions(9), { cols: 3, rows: 3 });
  assert.deepEqual(camGridDimensions(12), { cols: 4, rows: 3 });
  assert.deepEqual(camGridDimensions(16), { cols: 4, rows: 4 });
  assert.deepEqual(camGridDimensions(17), { cols: 5, rows: 4 });
  assert.deepEqual(camGridDimensions(25), { cols: 5, rows: 5 });
});

void it('merges chronological step messages across family agents with caption precedence and cap', () => {
  const root = makeChat({ id: 'root', firstAt: now - 5000, workerCount: 1 });
  const sub = makeChat({
    id: 'sub-1',
    firstAt: now - 4000,
    worker: {
      parent: root.id,
      root: root.id,
      parentAvailable: true,
      rootAvailable: true,
    },
  });
  const numbered = numberFamilyAgents(membersOf([root, sub]));

  const frames: HistoryEntry[] = [
    makeFrame({
      id: 'f-title',
      thread: sub.id,
      observedAt: now - 2000,
      title: 'Pricing Table',
    }),
    makeFrame({
      id: 'f-caption',
      thread: root.id,
      observedAt: now - 3000,
      caption: 'Opened homepage',
      caption_title: 'Home',
    }),
    makeFrame({
      id: 'f-cap-title',
      thread: sub.id,
      observedAt: now - 1000,
      caption: '   ',
      caption_title: 'Filtered flights',
    }),
    makeFrame({
      id: 'f-op-fallback',
      thread: root.id,
      observedAt: now - 500,
      title: '',
      operation: 'click',
    }),
    makeFrame({
      id: 'f-unknown-thread',
      thread: 'stranger',
      observedAt: now - 100,
      caption: 'Ignored',
    }),
  ];

  const items = buildFeedItems(numbered, frames);
  assert.deepEqual(
    items.map((item) => ({
      entryId: item.kind === 'step' ? item.entryId : null,
      author: item.author,
      colorSlot: item.colorSlot,
      isMain: item.isMain,
      message: item.message,
    })),
    [
      {
        entryId: 'f-caption',
        author: 'Main',
        colorSlot: 0,
        isMain: true,
        message: 'Opened homepage',
      },
      {
        entryId: 'f-title',
        author: 'Agent 1',
        colorSlot: 1,
        isMain: false,
        message: 'Pricing Table',
      },
      {
        entryId: 'f-cap-title',
        author: 'Agent 1',
        colorSlot: 1,
        isMain: false,
        message: 'Filtered flights',
      },
      {
        entryId: 'f-op-fallback',
        author: 'Main',
        colorSlot: 0,
        isMain: true,
        message: 'Clicking',
      },
    ],
  );

  // Keeps the newest 120 items when history exceeds the feed cap.
  const manyFrames = Array.from({ length: 130 }, (_, index) =>
    makeFrame({
      id: `f-${String(index).padStart(3, '0')}`,
      thread: root.id,
      observedAt: now + index,
      caption: `Step ${String(index)}`,
    }),
  );
  const capped = buildFeedItems(numbered, manyFrames);
  assert.equal(capped.length, 120);
  const firstCapped = capped[0];
  const lastCapped = capped.at(-1);
  assert.equal(
    firstCapped?.kind === 'step' ? firstCapped.entryId : null,
    'f-010',
  );
  assert.equal(
    lastCapped?.kind === 'step' ? lastCapped.entryId : null,
    'f-129',
  );
});

void it('renders read-only Security Cam tiles and Live Chat rows without steering controls', () => {
  const root = makeChat({
    id: 'root',
    task: 'Coordinate travel research',
    firstAt: now - 5000,
    workerCount: 1,
  });
  const sub = makeChat({
    id: 'sub-1',
    task: 'Compare hotel rates',
    firstAt: now - 4000,
    report: { state: 'done' },
    worker: {
      parent: root.id,
      root: root.id,
      parentAvailable: true,
      rootAvailable: true,
    },
  });
  const numbered = numberFamilyAgents(membersOf([root, sub]));
  const frames = [
    makeFrame({
      id: 'step-1',
      thread: sub.id,
      observedAt: now - 1000,
      caption: 'Sorted hotels by rating',
    }),
  ];

  const gridHtml = renderToStaticMarkup(
    createElement(SecurityCamGrid, {
      agents: numbered,
      latestOf: () => null,
      onInspect: () => undefined,
    }),
  );
  assert.match(gridHtml, /class="cam-wall"/);
  assert.match(gridHtml, /data-cols="2"/);
  assert.match(gridHtml, /data-rows="1"/);
  assert.match(gridHtml, /data-agent-color="0"/);
  assert.match(gridHtml, /data-agent-color="1"/);
  assert.match(gridHtml, /Coordinate travel research/);
  assert.match(gridHtml, /Compare hotel rates/);
  assert.doesNotMatch(gridHtml, /data-pulse/);
  assert.doesNotMatch(gridHtml, /<button[^>]*class="cam-tile"[^>]*data-status/);

  const chatHtml = renderToStaticMarkup(
    createElement(StreamChatPanel, {
      agents: numbered,
      frames,
      onSelectFrame: () => undefined,
    }),
  );
  assert.match(chatHtml, /Live Chat/);
  assert.match(chatHtml, /1 of 2 live/);
  assert.match(chatHtml, /role="log"/);
  assert.match(chatHtml, /role="list"/);
  assert.match(chatHtml, /Agent 1/);
  assert.match(chatHtml, /Sorted hotels by rating/);
  assert.doesNotMatch(chatHtml, /stream-chat-composer/);
  assert.doesNotMatch(chatHtml, /data-kind="directive"/);
  assert.doesNotMatch(chatHtml, /data-state=/);
});

void it('enables Monitor chat composer for ChatGPT and subscribed clients, and disables with client-specific notice for unsupported clients', () => {
  const surface: MonitorSurface = { kind: 'web' };
  const store: Pick<MonitorStore, 'changeActivityControl'> = {
    changeActivityControl: () => Promise.resolve(),
  };

  const chatgpt = numberFamilyAgents(
    membersOf([
      makeChat({
        id: 'chatgpt-main',
        agent: 'ChatGPT',
        host: 'ChatGPT',
      }),
    ]),
  );
  assert.deepEqual(steeringSupportFor(chatgpt), {
    supported: true,
    subscribed: false,
  });
  const chatgptHtml = renderToStaticMarkup(
    createElement(SteerComposer, {
      numbered: chatgpt,
      defaultTarget: { kind: 'agent', chatId: 'chatgpt-main' },
      online: true,
      surface,
      store,
      onBannerChange: () => undefined,
      allowMentions: false,
    }),
  );
  assert.match(chatgptHtml, /class="stream-chat-input"/);
  assert.match(chatgptHtml, /placeholder="Message ChatGPT…"/);
  assert.doesNotMatch(chatgptHtml, /stream-chat-card-unsupported/);
  assert.doesNotMatch(chatgptHtml, /<input[^>]*disabled/);

  const subscribedClaude = numberFamilyAgents(
    membersOf([
      makeChat({
        id: 'claude-sub',
        agent: 'Claude',
        host: 'Claude',
        mcpEventsSubscribed: true,
      }),
    ]),
  );
  assert.deepEqual(steeringSupportFor(subscribedClaude), {
    supported: true,
    subscribed: true,
  });
  const subscribedHtml = renderToStaticMarkup(
    createElement(SteerComposer, {
      numbered: subscribedClaude,
      defaultTarget: { kind: 'agent', chatId: 'claude-sub' },
      online: true,
      surface,
      store,
      onBannerChange: () => undefined,
      allowMentions: false,
    }),
  );
  assert.match(subscribedHtml, /class="stream-chat-input"/);
  assert.match(subscribedHtml, /placeholder="Message Claude…"/);
  assert.doesNotMatch(subscribedHtml, /stream-chat-card-unsupported/);
  assert.doesNotMatch(subscribedHtml, /<input[^>]*disabled/);

  const unsupportedClients: readonly {
    readonly host: MonitorChat['host'];
    readonly agent: string | null;
    readonly expectedClient: string;
  }[] = [
    {
      host: 'Antigravity',
      agent: 'Antigravity',
      expectedClient: 'Antigravity',
    },
    { host: 'Claude', agent: 'Claude', expectedClient: 'Claude' },
    {
      host: 'Claude Code',
      agent: 'Claude Code',
      expectedClient: 'Claude Code',
    },
    { host: 'Codex', agent: 'Codex', expectedClient: 'Codex' },
    { host: 'Gemini', agent: 'Gemini', expectedClient: 'Gemini' },
    { host: null, agent: 'Custom', expectedClient: 'Custom' },
    { host: null, agent: null, expectedClient: 'This AI app' },
  ];

  for (const client of unsupportedClients) {
    const numbered = numberFamilyAgents(
      membersOf([
        makeChat({
          id: `unsupported-${client.expectedClient.toLowerCase().replace(/\s+/gu, '-')}`,
          agent: client.agent,
          host: client.host,
        }),
      ]),
    );
    const expectedMessage = formatUnsupportedSteeringMessage(
      client.expectedClient,
    );
    assert.deepEqual(steeringSupportFor(numbered), {
      supported: false,
      clientName: client.expectedClient,
      message: expectedMessage,
    });
    const html = renderToStaticMarkup(
      createElement(SteerComposer, {
        numbered,
        defaultTarget: {
          kind: 'agent',
          chatId: numbered[0]?.member.chat.id ?? '',
        },
        online: true,
        surface,
        store,
        onBannerChange: () => undefined,
        allowMentions: false,
      }),
    );
    assert.match(html, /stream-chat-card-unsupported/);
    assert.match(html, /data-disabled=""/);
    assert.match(html, /data-unsupported=""/);
    assert.match(
      html,
      /<p[^>]*class="stream-chat-input-unsupported"[^>]*aria-disabled="true"/,
    );
    assert.ok(html.includes(expectedMessage));
    assert.doesNotMatch(html, /<input[^>]*class="stream-chat-input"/);
  }
});
