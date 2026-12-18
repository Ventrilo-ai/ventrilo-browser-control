import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HistoryEntry, MonitorChat } from '../../src/monitor/index.ts';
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
    const { buildFeedItems, StreamChatPanel } =
      await import('../../extension/agents/stream-chat.tsx');
    return {
      camGridDimensions,
      SecurityCamGrid,
      buildFeedItems,
      StreamChatPanel,
    };
  });
}

const { camGridDimensions, SecurityCamGrid, buildFeedItems, StreamChatPanel } =
  await loadGridModules();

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
      entryId: item.entryId,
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
  assert.equal(capped[0]?.entryId, 'f-010');
  assert.equal(capped.at(-1)?.entryId, 'f-129');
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
  assert.doesNotMatch(chatHtml, /stream-chat-callout/);
  assert.doesNotMatch(chatHtml, /data-state=/);
});
