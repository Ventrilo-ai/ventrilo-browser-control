import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { SqlStorageValue } from '@cloudflare/workers-types/index.ts';
import { z } from 'zod';
import {
  numberFamilyAgents,
  parseVoiceSteering,
} from '../../extension/agents/voice-steer.ts';
import type { Member } from '../../extension/agents/team.ts';
import {
  decodeWebhookSecret,
  signStandardWebhook,
  verifyEventWebhook,
} from '../../src/browser-bridge/event-webhooks.ts';
import {
  handleMcpRequest,
  type BrowserOperations,
} from '../../src/mcp/index.ts';
import {
  activityKey,
  assertSafeWebhookUrl,
  formatUnsupportedSteeringMessage,
  mcpEventName,
  monitorChatSchema,
  monitorUpdateSchema,
  type TrackingRequest,
} from '../../src/monitor/index.ts';
import { MonitorStore } from '../../src/monitor/store.ts';

function createMemoryStore(owner = 'acct-test'): {
  readonly store: MonitorStore;
  readonly close: () => void;
} {
  const database = new DatabaseSync(':memory:');
  let transaction = 0;
  const storage = {
    sql: {
      exec(query: string, ...bindings: SqlStorageValue[]) {
        const parameters = bindings.map((value) =>
          value instanceof ArrayBuffer ? new Uint8Array(value) : value,
        );
        const rows = database.prepare(query).all(...parameters);
        return { toArray: () => rows };
      },
    },
    transactionSync<T>(closure: () => T): T {
      const savepoint = `test_tx_${String(++transaction)}`;
      database.exec(`SAVEPOINT ${savepoint}`);
      try {
        const result = closure();
        database.exec(`RELEASE ${savepoint}`);
        return result;
      } catch (cause) {
        database.exec(`ROLLBACK TO ${savepoint}`);
        database.exec(`RELEASE ${savepoint}`);
        throw cause;
      }
    },
  };
  const store = new MonitorStore({ storage }, owner);
  return {
    store,
    close: () => {
      database.close();
    },
  };
}

function makeMember(id: string, task: string, root?: string): Member {
  const now = Date.now();
  const chat = monitorChatSchema.parse({
    id,
    task,
    report: { state: 'working' },
    agent: 'Claude',
    host: 'Claude',
    chat_url: null,
    firstAt: now,
    lastAt: now,
    hidden: false,
    pinned: false,
    createdRevision: 1,
    ...(root === undefined
      ? {}
      : {
          worker: {
            parent: root,
            root,
            parentAvailable: true,
            rootAvailable: true,
          },
        }),
    activity: null,
    latestImage: null,
    issue: null,
  });
  return {
    chat,
    agent: { name: 'Claude', filter: 'Claude', family: 'claude' },
    status: 'live',
    helpRequest: null,
    now: 'Working',
    where: '',
  };
}

function unusedOp(name: string): () => Promise<never> {
  return () => Promise.reject(new Error(`Unexpected call to ${name}`));
}

function makeOperations(
  overrides: Partial<BrowserOperations>,
): BrowserOperations {
  return {
    claimMonitorInvitation: () =>
      Promise.resolve({ offered: false, control: null }),
    closeTabs: unusedOp('closeTabs'),
    seePage: unusedOp('seePage'),
    reloadTab: unusedOp('reloadTab'),
    findText: unusedOp('findText'),
    click: unusedOp('click'),
    scroll: unusedOp('scroll'),
    seekVideo: unusedOp('seekVideo'),
    inspectVideo: unusedOp('inspectVideo'),
    sampleVideo: unusedOp('sampleVideo'),
    openLink: unusedOp('openLink'),
    navigateTab: unusedOp('navigateTab'),
    write: unusedOp('write'),
    writeFields: unusedOp('writeFields'),
    clickPoints: unusedOp('clickPoints'),
    clickSequence: unusedOp('clickSequence'),
    pressKey: unusedOp('pressKey'),
    runSteps: unusedOp('runSteps'),
    uploadFile: unusedOp('uploadFile'),
    prepareFileUpload: unusedOp('prepareFileUpload'),
    takeUploadedFile: unusedOp('takeUploadedFile'),
    settleUploadedFile: unusedOp('settleUploadedFile'),
    ...overrides,
  };
}

void test('parseVoiceSteering resolves spoken agent numbers, broadcasts, and main-agent directives', () => {
  const rootId = '1'.repeat(32);
  const w1Id = '2'.repeat(32);
  const w2Id = '3'.repeat(32);
  const numbered = numberFamilyAgents([
    makeMember(rootId, 'Coordinate job search'),
    makeMember(w1Id, 'Research fintech roles', rootId),
    makeMember(w2Id, 'Research pharma roles', rootId),
  ]);

  const direct = parseVoiceSteering(
    'Wait, tell agent 2 to stop researching pharma and stay on job applications',
    numbered,
    { kind: 'main' },
  );
  assert.deepEqual(direct.target, { kind: 'agent', chatId: w2Id });
  assert.equal(direct.targetLabel, 'Agent 2');
  assert.equal(
    direct.instruction,
    'Stop researching pharma and stay on job applications',
  );
  assert.equal(direct.matchedByVoice, true);

  const wordNum = parseVoiceSteering(
    'Agent one, prioritize remote roles',
    numbered,
    { kind: 'main' },
  );
  assert.deepEqual(wordNum.target, { kind: 'agent', chatId: w1Id });
  assert.equal(wordNum.instruction, 'Prioritize remote roles');

  const broadcast = parseVoiceSteering(
    'Tell everyone to skip senior director titles',
    numbered,
    { kind: 'main' },
  );
  assert.deepEqual(broadcast.target, { kind: 'all' });
  assert.equal(broadcast.instruction, 'Skip senior director titles');

  const fallback = parseVoiceSteering(
    'Focus only on Series A startups',
    numbered,
    { kind: 'main' },
  );
  assert.deepEqual(fallback.target, { kind: 'main' });
  assert.equal(fallback.matchedByVoice, false);
  assert.equal(fallback.instruction, 'Focus only on Series A startups');
});

void test('parseVoiceSteering matches mid-sentence single agents while routing multi-agent and main-addressed commands to Main', () => {
  const rootId = '0'.repeat(32);
  const workerIds = Array.from({ length: 8 }, (_, idx) =>
    String(idx + 1).repeat(32),
  );
  const baseTime = 1_700_000_000_000;
  const members: Member[] = [
    makeMember(rootId, 'Coordinate team'),
    ...workerIds.map((id, idx) => {
      const member = makeMember(id, `Task ${String(idx + 1)}`, rootId);
      return {
        ...member,
        chat: {
          ...member.chat,
          firstAt: baseTime + idx * 10,
          createdRevision: idx + 1,
        },
      };
    }),
  ];
  // Shuffled input still produces canonical creation-order numbering.
  const numbered = numberFamilyAgents([
    ...members.slice(4),
    ...members.slice(0, 4),
  ]);
  const firstNumbered = numbered[0];
  const eighthNumbered = numbered[8];
  assert.ok(firstNumbered);
  assert.ok(eighthNumbered);
  assert.equal(firstNumbered.shortLabel, 'Main');
  assert.equal(firstNumbered.index, 0);
  assert.equal(eighthNumbered.shortLabel, 'Agent 8');
  assert.equal(eighthNumbered.member.chat.id, workerIds[7]);

  const wikiRace = parseVoiceSteering(
    "Can we have Agent 8 go play today's wiki race, actually?",
    numbered,
    { kind: 'main' },
  );
  assert.deepEqual(wikiRace.target, { kind: 'agent', chatId: workerIds[7] });
  assert.equal(wikiRace.targetLabel, 'Agent 8');
  assert.equal(wikiRace.instruction, "Go play today's wiki race, actually?");
  assert.equal(wikiRace.matchedByVoice, true);

  const politeStop = parseVoiceSteering(
    'please tell agent 3 to stop',
    numbered,
    { kind: 'main' },
  );
  assert.deepEqual(politeStop.target, { kind: 'agent', chatId: workerIds[2] });
  assert.equal(politeStop.targetLabel, 'Agent 3');
  assert.equal(politeStop.instruction, 'Stop');
  assert.equal(politeStop.matchedByVoice, true);

  const redirectWord = parseVoiceSteering(
    'redirect agent two to check flights',
    numbered,
    { kind: 'main' },
  );
  assert.deepEqual(redirectWord.target, {
    kind: 'agent',
    chatId: workerIds[1],
  });
  assert.equal(redirectWord.targetLabel, 'Agent 2');
  assert.equal(redirectWord.instruction, 'Check flights');
  assert.equal(redirectWord.matchedByVoice, true);

  const contextual = parseVoiceSteering(
    'Instead of flights, send agent 4 to hotels',
    numbered,
    { kind: 'main' },
  );
  assert.deepEqual(contextual.target, { kind: 'agent', chatId: workerIds[3] });
  assert.equal(contextual.targetLabel, 'Agent 4');
  assert.equal(
    contextual.instruction,
    'Instead of flights, send agent 4 to hotels',
  );
  assert.equal(contextual.matchedByVoice, true);

  const halfAgents = parseVoiceSteering(
    'Can we get half the agents to focus on car detailing?',
    numbered,
    { kind: 'agent', chatId: workerIds[0] ?? '' },
  );
  assert.deepEqual(halfAgents.target, { kind: 'main' });
  assert.equal(halfAgents.targetLabel, 'Main (fan-out)');
  assert.equal(halfAgents.matchedByVoice, true);

  const mainOverride = parseVoiceSteering(
    'Main agent, stop agent 4',
    numbered,
    { kind: 'main' },
  );
  assert.deepEqual(mainOverride.target, { kind: 'main' });
  assert.equal(mainOverride.targetLabel, 'Main (fan-out)');
  assert.equal(mainOverride.instruction, 'Stop agent 4');
  assert.equal(mainOverride.matchedByVoice, true);

  const multipleAgents = parseVoiceSteering(
    'Have Agent 2 and Agent 5 switch to car detailing',
    numbered,
    { kind: 'main' },
  );
  assert.deepEqual(multipleAgents.target, { kind: 'main' });
  assert.equal(multipleAgents.targetLabel, 'Main (fan-out)');
  assert.equal(multipleAgents.matchedByVoice, true);

  const politeBroadcast = parseVoiceSteering(
    'Can we have everyone focus on remote roles?',
    numbered,
    { kind: 'main' },
  );
  assert.deepEqual(politeBroadcast.target, { kind: 'all' });
  assert.equal(politeBroadcast.targetLabel, 'All agents');
  assert.equal(politeBroadcast.instruction, 'Focus on remote roles?');
  assert.equal(politeBroadcast.matchedByVoice, true);
});

void test('parseVoiceSteering prioritizes @mentions and falls back cleanly to defaultTarget', () => {
  const rootId = 'a'.repeat(32);
  const workerIds = Array.from(
    { length: 8 },
    (_, idx) => `${String(idx + 1)}${'b'.repeat(31)}`,
  );
  const baseTime = 1_700_000_000_000;
  const numbered = numberFamilyAgents([
    makeMember(rootId, 'Coordinate shops'),
    ...workerIds.map((id, idx) => {
      const member = makeMember(id, `Shop worker ${String(idx + 1)}`, rootId);
      return {
        ...member,
        chat: {
          ...member.chat,
          firstAt: baseTime + idx * 10,
          createdRevision: idx + 1,
        },
      };
    }),
  ]);
  const a4 = workerIds[3];
  const a8 = workerIds[7];
  assert.ok(a4);
  assert.ok(a8);

  const atAgentSpace = parseVoiceSteering(
    '@Agent 4 check Burlingame shops',
    numbered,
    { kind: 'main' },
  );
  assert.deepEqual(atAgentSpace.target, { kind: 'agent', chatId: a4 });
  assert.equal(atAgentSpace.targetLabel, 'Agent 4');
  assert.equal(atAgentSpace.instruction, 'Check Burlingame shops');
  assert.equal(atAgentSpace.matchedByVoice, true);

  const atAgentCompact = parseVoiceSteering(
    '@Agent8 play wiki race',
    numbered,
    { kind: 'main' },
  );
  assert.deepEqual(atAgentCompact.target, { kind: 'agent', chatId: a8 });
  assert.equal(atAgentCompact.targetLabel, 'Agent 8');
  assert.equal(atAgentCompact.instruction, 'Play wiki race');
  assert.equal(atAgentCompact.matchedByVoice, true);

  const atAgentDash = parseVoiceSteering(
    '@agent-4, focus on Millbrae',
    numbered,
    { kind: 'main' },
  );
  assert.deepEqual(atAgentDash.target, { kind: 'agent', chatId: a4 });
  assert.equal(atAgentDash.targetLabel, 'Agent 4');
  assert.equal(atAgentDash.instruction, 'Focus on Millbrae');
  assert.equal(atAgentDash.matchedByVoice, true);

  const atAgentHash = parseVoiceSteering('@agent#4: skip Yelp', numbered, {
    kind: 'main',
  });
  assert.deepEqual(atAgentHash.target, { kind: 'agent', chatId: a4 });
  assert.equal(atAgentHash.targetLabel, 'Agent 4');
  assert.equal(atAgentHash.instruction, 'Skip Yelp');
  assert.equal(atAgentHash.matchedByVoice, true);

  const atAgentMidSentence = parseVoiceSteering(
    'Instead of Redwood City, have @Agent 4 check Burlingame',
    numbered,
    { kind: 'main' },
  );
  assert.deepEqual(atAgentMidSentence.target, { kind: 'agent', chatId: a4 });
  assert.equal(atAgentMidSentence.targetLabel, 'Agent 4');
  assert.equal(
    atAgentMidSentence.instruction,
    'Instead of Redwood City, have @Agent 4 check Burlingame',
  );
  assert.equal(atAgentMidSentence.matchedByVoice, true);

  const atMultiAgent = parseVoiceSteering(
    '@Agent 4 and @Agent 8 compare quotes',
    numbered,
    { kind: 'agent', chatId: a4 },
  );
  assert.deepEqual(atMultiAgent.target, { kind: 'main' });
  assert.equal(atMultiAgent.targetLabel, 'Main (fan-out)');
  assert.equal(
    atMultiAgent.instruction,
    '@Agent 4 and @Agent 8 compare quotes',
  );
  assert.equal(atMultiAgent.matchedByVoice, true);

  const atMain = parseVoiceSteering(
    '@Main split half to car detailing',
    numbered,
    { kind: 'agent', chatId: a4 },
  );
  assert.deepEqual(atMain.target, { kind: 'main' });
  assert.equal(atMain.targetLabel, 'Main (fan-out)');
  assert.equal(atMain.instruction, 'Split half to car detailing');
  assert.equal(atMain.matchedByVoice, true);

  const atMainAgent = parseVoiceSteering(
    '@main agent, reassign @Agent 4 to detailing',
    numbered,
    { kind: 'agent', chatId: a4 },
  );
  assert.deepEqual(atMainAgent.target, { kind: 'main' });
  assert.equal(atMainAgent.targetLabel, 'Main (fan-out)');
  assert.equal(atMainAgent.instruction, 'Reassign @Agent 4 to detailing');
  assert.equal(atMainAgent.matchedByVoice, true);

  const atAll = parseVoiceSteering('@all wrap up and summarize', numbered, {
    kind: 'agent',
    chatId: a4,
  });
  assert.deepEqual(atAll.target, { kind: 'all' });
  assert.equal(atAll.targetLabel, 'All agents');
  assert.equal(atAll.instruction, 'Wrap up and summarize');
  assert.equal(atAll.matchedByVoice, true);

  const atEveryone = parseVoiceSteering('@everyone wrap up now', numbered, {
    kind: 'main',
  });
  assert.deepEqual(atEveryone.target, { kind: 'all' });
  assert.equal(atEveryone.targetLabel, 'All agents');
  assert.equal(atEveryone.instruction, 'Wrap up now');
  assert.equal(atEveryone.matchedByVoice, true);

  const plainDefaultAgent = parseVoiceSteering('focus on San Mateo', numbered, {
    kind: 'agent',
    chatId: a4,
  });
  assert.deepEqual(plainDefaultAgent.target, { kind: 'agent', chatId: a4 });
  assert.equal(plainDefaultAgent.targetLabel, 'Agent 4');
  assert.equal(plainDefaultAgent.instruction, 'focus on San Mateo');
  assert.equal(plainDefaultAgent.matchedByVoice, false);

  const emailNotMention = parseVoiceSteering(
    'send quotes to team@all.example',
    numbered,
    { kind: 'agent', chatId: a4 },
  );
  assert.deepEqual(emailNotMention.target, { kind: 'agent', chatId: a4 });
  assert.equal(emailNotMention.targetLabel, 'Agent 4');
  assert.equal(emailNotMention.instruction, 'send quotes to team@all.example');
  assert.equal(emailNotMention.matchedByVoice, false);
});

void test('MonitorStore steering directives isolate workers, emit MCP Events with roster, and support main-thread fan-out', async () => {
  const account = 'acct-test';
  const { store, close } = createMemoryStore(account);
  try {
    const rootActivityId = crypto.randomUUID();
    const w1ActivityId = crypto.randomUUID();
    const w2ActivityId = crypto.randomUUID();
    const rootKey = await activityKey(account, rootActivityId);
    const w1Key = await activityKey(account, w1ActivityId);
    const w2Key = await activityKey(account, w2ActivityId);

    const rootConnect = store.track({
      kind: 'connect',
      activity: rootKey,
      task: 'Coordinate research',
      agent: 'Claude',
      chat_url: null,
      native: null,
    });
    assert.equal(rootConnect.state, 'linked');

    const w1Connect = store.track({
      kind: 'connect',
      activity: w1Key,
      parent_activity: rootKey,
      task: 'Research fintech jobs',
      agent: 'Claude',
      chat_url: null,
      native: null,
    });
    assert.equal(w1Connect.state, 'linked');

    const w2Connect = store.track({
      kind: 'connect',
      activity: w2Key,
      parent_activity: rootKey,
      task: 'Research pharma companies',
      agent: 'Claude',
      chat_url: null,
      native: null,
    });
    assert.equal(w2Connect.state, 'linked');

    // Subscribe via MCP Events
    const secret = `whsec_${btoa('0123456789abcdef0123456789abcdef')}`;
    assert.equal(decodeWebhookSecret(secret).byteLength, 32);
    const sub = store.subscribeEvent({
      id: 'sub_test_main',
      name: mcpEventName,
      activity_key: rootKey,
      url: 'https://hooks.example.test/mcp',
      secret,
    });
    assert.equal(sub.id, 'sub_test_main');
    assert.equal(store.activeEventSubscriptionCount(), 1);

    // Baseline poll with cursor=null starts from now
    const baseline = store.pollEvents({
      name: mcpEventName,
      activity_key: rootKey,
      cursor: null,
    });
    assert.equal(baseline.events.length, 0);

    // User steers Main thread from Monitor
    const rootChat = store.getChat(rootConnect.thread);
    assert.ok(rootChat);
    assert.equal(rootChat.mcpEventsSubscribed, true);
    const steerResult = store.changeActivityControlWithEvents({
      chat: rootConnect.thread,
      createdRevision: rootChat.createdRevision,
      action: 'steer',
      instruction: 'Redirect the pharma subagent to fintech job applications',
    });
    assert.ok(steerResult.emitted);
    assert.equal(steerResult.emitted.subscriptions.length, 1);
    assert.equal(steerResult.emitted.occurrence.data.roster.length, 3);
    assert.equal(
      steerResult.emitted.occurrence.data.instruction,
      'Redirect the pharma subagent to fintech job applications',
    );

    // Sign check matches Standard Webhooks v1,<base64>
    const sig = await signStandardWebhook(
      secret,
      steerResult.emitted.occurrence.eventId,
      1_700_000_000,
      JSON.stringify(steerResult.emitted.occurrence),
    );
    assert.match(sig, /^v1,[A-Za-z0-9+/]+=*$/u);

    // Poll retrieves the emitted event
    const polled = store.pollEvents({
      name: mcpEventName,
      activity_key: rootKey,
      cursor: baseline.nextCursor ?? '0',
    });
    assert.equal(polled.events.length, 1);
    const directiveId = polled.events[0]?.data.directive_id;
    assert.ok(directiveId);

    // Main thread acknowledges AND fans out directly to Agent 2 (leaving Agent 1 untouched)
    const acked = store.track({
      kind: 'update',
      session_id: rootConnect.session_id,
      activity: rootKey,
      directive_id: directiveId,
      directive_reply: 'Redirected Agent 2 from pharma to fintech jobs',
      forward_directives: [
        {
          thread: w2Connect.thread,
          instruction: 'Stop researching pharma and search fintech PM jobs',
        },
      ],
    });
    assert.equal(acked.state, 'linked');

    const rootAfter = store.getChat(rootConnect.thread);
    assert.ok(rootAfter);
    assert.ok(rootAfter.directive);
    assert.equal(rootAfter.directive.state, 'acknowledged');
    assert.equal(
      rootAfter.directive.reply,
      'Redirected Agent 2 from pharma to fintech jobs',
    );

    // Agent 1 untouched; Agent 2 has pending directive and is NOT stopped
    const w1After = store.getChat(w1Connect.thread);
    assert.equal(w1After?.directive, undefined);
    const w2After = store.getChat(w2Connect.thread);
    assert.ok(w2After);
    assert.ok(w2After.directive);
    assert.equal(w2After.directive.state, 'pending');
    assert.equal(w2After.control?.state, 'working');
  } finally {
    close();
  }
});

void test('MCP Events steering enforces client support, emits events without tool-output prompt injection, and dynamically unlocks subscribed clients', async () => {
  const account = 'acct-mcp-events';
  const { store, close } = createMemoryStore(account);
  try {
    const browserId = crypto.randomUUID();
    const clickCalls: number[] = [];
    const seeCalls: number[] = [];

    async function rpc(
      method: string,
      params: Record<string, unknown>,
      clientHost: 'ChatGPT' | 'Claude' | 'Antigravity' = 'ChatGPT',
      ownerApp = `app-${clientHost.toLowerCase()}`,
    ) {
      const request = new Request('https://mcp.example.test/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Host: 'mcp.example.test',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const response = await handleMcpRequest(
        request,
        'mcp.example.test',
        account,
        {
          browsers: () =>
            Promise.resolve({ browsers: [], browser_updates: [] }),
          tabs: () => Promise.resolve([]),
        },
        () =>
          Promise.resolve(
            makeOperations({
              seePage: () => {
                seeCalls.push(1);
                return Promise.resolve({
                  mode: 'text' as const,
                  url: 'https://example.test',
                  title: 'Example',
                  text: 'Hello',
                  scope: 'loaded_top_document' as const,
                  limited_by: 'none' as const,
                  omitted_subtrees: {
                    hidden: 0,
                    chrome: 0,
                    embedded_documents: 0,
                    graphics: 0,
                  },
                });
              },
              click: () => {
                clickCalls.push(1);
                return Promise.resolve({
                  mode: 'text' as const,
                  url: 'https://example.test',
                  title: 'Example',
                  text: 'Clicked',
                  scope: 'loaded_top_document' as const,
                  limited_by: 'none' as const,
                  omitted_subtrees: {
                    hidden: 0,
                    chrome: 0,
                    embedded_documents: 0,
                    graphics: 0,
                  },
                });
              },
            }),
          ),
        'https://mcp.example.test/monitor/',
        (input: TrackingRequest) =>
          Promise.resolve(
            store.track(input, undefined, false, undefined, ownerApp),
          ),
        undefined,
        undefined,
        false,
        undefined,
        clientHost,
        {
          ownerApp,
          events: {
            subscribe: (input) => Promise.resolve(store.subscribeEvent(input)),
            unsubscribe: (id, app) => {
              store.unsubscribeEvent(id, app);
              return Promise.resolve({});
            },
            poll: (input) => Promise.resolve(store.pollEvents(input)),
          },
        },
      );
      const raw = await response.text();
      const dataLine = raw
        .split('\n')
        .find((line) => line.startsWith('data: '));
      const parsed: unknown = JSON.parse(dataLine ? dataLine.slice(6) : raw);
      return z.record(z.string(), z.unknown()).parse(parsed);
    }

    const listed = z
      .object({
        result: z.object({
          events: z.array(z.object({ name: z.string() })),
        }),
      })
      .parse(await rpc('events/list', {}));
    assert.equal(listed.result.events[0]?.name, mcpEventName);

    // Unsupported clients without an active MCP Events subscription are rejected server-side.
    for (const unsupportedHost of ['Claude', 'Antigravity'] as const) {
      const connected = z
        .object({
          result: z.object({
            content: z.array(
              z.object({ type: z.literal('text'), text: z.string() }),
            ),
          }),
        })
        .parse(
          await rpc(
            'tools/call',
            {
              name: 'connect',
              arguments: { task: `Task on ${unsupportedHost}` },
            },
            unsupportedHost,
          ),
        );
      const { activity_id } = z
        .object({ activity_id: z.uuid() })
        .parse(JSON.parse(connected.result.content[0]?.text ?? '{}'));
      const key = await activityKey(account, activity_id);
      const resolved = store.track({
        kind: 'resolve',
        activity: key,
        native: null,
      });
      assert.equal(resolved.state, 'linked');
      const chat = store.getChat(resolved.thread);
      assert.ok(chat);
      assert.equal(chat.mcpEventsSubscribed, undefined);
      assert.throws(
        () => {
          store.changeActivityControlWithEvents({
            chat: resolved.thread,
            createdRevision: chat.createdRevision,
            action: 'steer',
            instruction: 'Should be rejected',
          });
        },
        new RegExp(
          formatUnsupportedSteeringMessage(unsupportedHost).replace(
            /[.*+?^${}()|[\]\\]/gu,
            '\\$&',
          ),
          'u',
        ),
      );

      // Dynamically subscribing unlocks steering for that client.
      if (unsupportedHost === 'Claude') {
        const secret = `whsec_${btoa('0123456789abcdef0123456789abcdef')}`;
        store.subscribeEvent({
          id: 'sub_claude_dynamic',
          name: mcpEventName,
          activity_key: key,
          owner_app: 'app-claude',
          url: 'https://hooks.example.test/claude',
          secret,
        });
        assert.equal(store.getChat(resolved.thread)?.mcpEventsSubscribed, true);
        const dynamicSteer = store.changeActivityControlWithEvents({
          chat: resolved.thread,
          createdRevision: chat.createdRevision,
          action: 'steer',
          instruction: 'Now allowed after subscribing',
        });
        assert.ok(dynamicSteer.emitted);
        assert.equal(dynamicSteer.emitted.subscriptions.length, 1);
      }
    }

    // Connect a ChatGPT agent and verify steering goes ONLY through MCP Events (zero tool-output injection).
    const connected = z
      .object({
        result: z.object({
          content: z.array(
            z.object({ type: z.literal('text'), text: z.string() }),
          ),
        }),
      })
      .parse(
        await rpc(
          'tools/call',
          { name: 'connect', arguments: { task: 'Research pharma' } },
          'ChatGPT',
        ),
      );
    const { activity_id } = z
      .object({ activity_id: z.uuid() })
      .parse(JSON.parse(connected.result.content[0]?.text ?? '{}'));
    const key = await activityKey(account, activity_id);
    const resolved = store.track({
      kind: 'resolve',
      activity: key,
      native: null,
    });
    assert.equal(resolved.state, 'linked');
    const chat = store.getChat(resolved.thread);
    assert.ok(chat);

    // Steer from Monitor
    const steered = store.changeActivityControlWithEvents({
      chat: resolved.thread,
      createdRevision: chat.createdRevision,
      action: 'steer',
      instruction: 'Switch to fintech jobs',
    });
    assert.ok(steered.emitted);
    const directiveId = steered.emitted.occurrence.data.directive_id;

    // Browser tools (click, see_page, get_activity) NEVER pause or inject user_directive into tool output.
    const clickRaw = await rpc(
      'tools/call',
      {
        name: 'click',
        arguments: {
          browser: browserId,
          activity_id,
          tab: 1,
          label: 'Submit',
        },
      },
      'ChatGPT',
    );
    assert.equal(clickCalls.length, 1);
    assert.doesNotMatch(
      JSON.stringify(clickRaw),
      /user_directive|activity-directive-pending|Switch to fintech jobs/u,
    );

    const seeRaw = await rpc(
      'tools/call',
      {
        name: 'see_page',
        arguments: { browser: browserId, activity_id, tab: 1, mode: 'text' },
      },
      'ChatGPT',
    );
    assert.equal(seeCalls.length, 1);
    assert.doesNotMatch(
      JSON.stringify(seeRaw),
      /user_directive|activity-directive-pending|Switch to fintech jobs/u,
    );

    const lookupRaw = await rpc(
      'tools/call',
      { name: 'get_activity', arguments: { activity_id } },
      'ChatGPT',
    );
    assert.doesNotMatch(
      JSON.stringify(lookupRaw),
      /user_directive|activity-directive-pending|Switch to fintech jobs/u,
    );
    assert.equal(store.getChat(resolved.thread)?.directive?.state, 'pending');

    // Acknowledge via update_activity after receiving the MCP Event.
    await rpc(
      'tools/call',
      {
        name: 'update_activity',
        arguments: {
          activity_id,
          directive_id: directiveId,
          directive_reply: 'Switched to fintech jobs',
          task: 'Search fintech jobs',
        },
      },
      'ChatGPT',
    );
    const finalChat = store.getChat(resolved.thread);
    assert.ok(finalChat);
    assert.ok(finalChat.directive);
    assert.equal(finalChat.directive.state, 'acknowledged');
    assert.equal(finalChat.directive.reply, 'Switched to fintech jobs');
  } finally {
    close();
  }
});

void test('connect returns canonical agent_label/agent_index matching Monitor order and MCP Events carry the canonical roster', async () => {
  const account = 'acct-canonical-roster';
  const { store, close } = createMemoryStore(account);
  try {
    const browserId = crypto.randomUUID();
    const clickCalls: number[] = [];

    async function callTool(name: string, args: Record<string, unknown>) {
      const request = new Request('https://mcp.example.test/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Host: 'mcp.example.test',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      const response = await handleMcpRequest(
        request,
        'mcp.example.test',
        account,
        {
          browsers: () =>
            Promise.resolve({ browsers: [], browser_updates: [] }),
          tabs: () => Promise.resolve([]),
        },
        () =>
          Promise.resolve(
            makeOperations({
              click: () => {
                clickCalls.push(1);
                return Promise.resolve({
                  mode: 'text' as const,
                  url: 'https://example.test',
                  title: 'Example',
                  text: 'Clicked',
                  scope: 'loaded_top_document' as const,
                  limited_by: 'none' as const,
                  omitted_subtrees: {
                    hidden: 0,
                    chrome: 0,
                    embedded_documents: 0,
                    graphics: 0,
                  },
                });
              },
            }),
          ),
        'https://mcp.example.test/monitor/',
        (input: TrackingRequest) => Promise.resolve(store.track(input)),
        undefined,
        undefined,
        false,
        undefined,
        'ChatGPT',
      );
      const raw = await response.text();
      const dataLine = raw
        .split('\n')
        .find((line) => line.startsWith('data: '));
      const parsed = z
        .object({
          result: z.object({
            isError: z.boolean().optional(),
            content: z.array(
              z.object({ type: z.literal('text'), text: z.string() }),
            ),
          }),
        })
        .parse(JSON.parse(dataLine ? dataLine.slice(6) : raw));
      const body: unknown = JSON.parse(parsed.result.content[0]?.text ?? '{}');
      return {
        isError: parsed.result.isError === true,
        payload: z.record(z.string(), z.unknown()).parse(body),
      };
    }

    const connectPayloadSchema = z.object({
      activity_id: z.uuid(),
      agent_index: z.int().nonnegative(),
      agent_label: z.string(),
    });

    const mainRes = connectPayloadSchema.parse(
      (await callTool('connect', { task: 'Coordinate car research' })).payload,
    );
    assert.equal(mainRes.agent_index, 0);
    assert.equal(mainRes.agent_label, 'Main');

    const sub1Res = connectPayloadSchema.parse(
      (
        await callTool('connect', {
          task: 'Research sedans',
          parent_activity_id: mainRes.activity_id,
        })
      ).payload,
    );
    assert.equal(sub1Res.agent_index, 1);
    assert.equal(sub1Res.agent_label, 'Agent 1');

    const sub2Res = connectPayloadSchema.parse(
      (
        await callTool('connect', {
          task: 'Research SUVs',
          parent_activity_id: mainRes.activity_id,
        })
      ).payload,
    );
    assert.equal(sub2Res.agent_index, 2);
    assert.equal(sub2Res.agent_label, 'Agent 2');

    const sub3Res = connectPayloadSchema.parse(
      (
        await callTool('connect', {
          task: 'Research EVs',
          parent_activity_id: mainRes.activity_id,
        })
      ).payload,
    );
    assert.equal(sub3Res.agent_index, 3);
    assert.equal(sub3Res.agent_label, 'Agent 3');

    // Monitor UI numberFamilyAgents matches exact SQLite / connect() order even when given reversed chats.
    const snapshot = store.snapshot([]);
    const members: Member[] = [...snapshot.chats].reverse().map((chat) => ({
      chat,
      agent: { name: 'ChatGPT', filter: 'ChatGPT', family: 'openai' },
      status: 'live',
      helpRequest: null,
      now: 'Working',
      where: '',
    }));
    const numbered = numberFamilyAgents(members);
    assert.deepEqual(
      numbered.map((item) => ({
        index: item.index,
        label: item.shortLabel,
        task: item.member.chat.task,
      })),
      [
        { index: 0, label: 'Main', task: 'Coordinate car research' },
        { index: 1, label: 'Agent 1', task: 'Research sedans' },
        { index: 2, label: 'Agent 2', task: 'Research SUVs' },
        { index: 3, label: 'Agent 3', task: 'Research EVs' },
      ],
    );

    // Steer Main from Monitor: roster is delivered ONLY in the MCP Event payload (not get_activity).
    const mainThread = numbered[0]?.member.chat.id;
    const sub2Thread = numbered[2]?.member.chat.id;
    assert.ok(mainThread);
    assert.ok(sub2Thread);
    const mainChat = store.getChat(mainThread);
    assert.ok(mainChat);
    const steered = store.changeActivityControlWithEvents({
      chat: mainThread,
      createdRevision: mainChat.createdRevision,
      action: 'steer',
      instruction: 'Have Agent 2 switch to car detailing',
    });
    assert.ok(steered.emitted);
    assert.deepEqual(
      steered.emitted.occurrence.data.roster.map((entry) => ({
        index: entry.index,
        label: entry.label,
        thread: entry.thread,
        role: entry.role,
        task: entry.task,
      })),
      numbered.map((item) => ({
        index: item.index,
        label: item.shortLabel,
        thread: item.member.chat.id,
        role: item.index === 0 ? 'main' : 'subagent',
        task: item.member.chat.task,
      })),
    );

    const mainLookup = await callTool('get_activity', {
      activity_id: mainRes.activity_id,
    });
    assert.equal(mainLookup.payload['agent_index'], 0);
    assert.equal(mainLookup.payload['agent_label'], 'Main');
    assert.equal(mainLookup.payload['user_directive'], undefined);

    // Main acknowledges and forwards to Agent 2 using the exact thread ID from the MCP Event roster.
    await callTool('update_activity', {
      activity_id: mainRes.activity_id,
      directive_id: steered.emitted.occurrence.data.directive_id,
      directive_reply: 'Forwarded car detailing to Agent 2',
      forward_directives: [
        { thread: sub2Thread, instruction: 'Switch to car detailing' },
      ],
    });

    const sub2Directive = store.getChat(sub2Thread)?.directive;
    assert.ok(sub2Directive);
    assert.equal(sub2Directive.state, 'pending');
    assert.equal(sub2Directive.instruction, 'Switch to car detailing');

    // Agent 2's browser calls proceed normally without tool-output directive injection.
    const sub2Click = await callTool('click', {
      browser: browserId,
      activity_id: sub2Res.activity_id,
      tab: 1,
      label: 'Search',
    });
    assert.equal(sub2Click.isError, false);
    assert.equal(clickCalls.length, 1);
    assert.equal(sub2Click.payload['user_directive'], undefined);

    // Agent 2 acknowledges via update_activity.
    await callTool('update_activity', {
      activity_id: sub2Res.activity_id,
      directive_id: sub2Directive.id,
      directive_reply: 'Changing directions to car detailing',
      task: 'Research car detailing',
    });
    const sub2After = store.getChat(sub2Thread);
    assert.ok(sub2After?.directive);
    assert.equal(sub2After.directive.state, 'acknowledged');
    assert.equal(
      sub2After.directive.reply,
      'Changing directions to car detailing',
    );
  } finally {
    close();
  }
});

void test('single-agent stop halts only the targeted sub-agent while Main and siblings keep working, and family/omitted scope stops the whole family', async () => {
  const account = 'acct-single-agent-stop';
  const { store, close } = createMemoryStore(account);
  try {
    const browserId = crypto.randomUUID();
    const seeCalls: string[] = [];

    async function callTool(name: string, args: Record<string, unknown>) {
      const request = new Request('https://mcp.example.test/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Host: 'mcp.example.test',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      const response = await handleMcpRequest(
        request,
        'mcp.example.test',
        account,
        {
          browsers: () =>
            Promise.resolve({ browsers: [], browser_updates: [] }),
          tabs: () => Promise.resolve([]),
        },
        (context) =>
          Promise.resolve(
            makeOperations({
              seePage: () => {
                seeCalls.push(context.thread);
                return Promise.resolve({
                  mode: 'text' as const,
                  url: 'https://example.test',
                  title: 'Example',
                  text: 'Hello',
                  scope: 'loaded_top_document' as const,
                  limited_by: 'none' as const,
                  omitted_subtrees: {
                    hidden: 0,
                    chrome: 0,
                    embedded_documents: 0,
                    graphics: 0,
                  },
                });
              },
            }),
          ),
        'https://mcp.example.test/monitor/',
        (input: TrackingRequest) => Promise.resolve(store.track(input)),
        undefined,
      );
      const raw = await response.text();
      const dataLine = raw
        .split('\n')
        .find((line) => line.startsWith('data: '));
      const parsed = z
        .object({
          result: z.object({
            isError: z.boolean().optional(),
            content: z.array(
              z.object({ type: z.literal('text'), text: z.string() }),
            ),
          }),
        })
        .parse(JSON.parse(dataLine ? dataLine.slice(6) : raw));
      const body: unknown = JSON.parse(parsed.result.content[0]?.text ?? '{}');
      return {
        isError: parsed.result.isError === true,
        payload: z.record(z.string(), z.unknown()).parse(body),
      };
    }

    const connectIdSchema = z.object({ activity_id: z.uuid() });
    const mainId = connectIdSchema.parse(
      (await callTool('connect', { task: 'Coordinate family' })).payload,
    ).activity_id;
    const sub1Id = connectIdSchema.parse(
      (
        await callTool('connect', {
          task: 'Subagent 1 research',
          parent_activity_id: mainId,
        })
      ).payload,
    ).activity_id;
    const sub2Id = connectIdSchema.parse(
      (
        await callTool('connect', {
          task: 'Subagent 2 research',
          parent_activity_id: mainId,
        })
      ).payload,
    ).activity_id;

    const resolveThread = async (activityId: string): Promise<string> => {
      const key = await activityKey(account, activityId);
      const resolved = store.track({
        kind: 'resolve',
        activity: key,
        native: null,
      });
      assert.equal(resolved.state, 'linked');
      return resolved.thread;
    };

    const mainThread = await resolveThread(mainId);
    const sub1Thread = await resolveThread(sub1Id);
    const sub2Thread = await resolveThread(sub2Id);

    const mainBefore = store.getChat(mainThread);
    const sub1Before = store.getChat(sub1Thread);
    const sub2Before = store.getChat(sub2Thread);
    assert.ok(mainBefore && sub1Before && sub2Before);
    assert.equal(mainBefore.control?.state, 'working');
    assert.equal(sub1Before.control?.state, 'working');
    assert.equal(sub2Before.control?.state, 'working');

    // Validate monitorUpdateSchema accepts optional scope on stop and rejects scope on steer.
    const viewerGen = crypto.randomUUID();
    assert.equal(
      monitorUpdateSchema.safeParse({
        kind: 'activity-control',
        chat: sub1Thread,
        createdRevision: sub1Before.createdRevision,
        action: 'stop',
        scope: 'agent',
        viewer_generation: viewerGen,
        activity_control: '10',
      }).success,
      true,
    );
    assert.equal(
      monitorUpdateSchema.safeParse({
        kind: 'activity-control',
        chat: mainThread,
        createdRevision: mainBefore.createdRevision,
        action: 'stop',
        scope: 'family',
        viewer_generation: viewerGen,
        activity_control: '10',
      }).success,
      true,
    );
    assert.equal(
      monitorUpdateSchema.safeParse({
        kind: 'activity-control',
        chat: sub1Thread,
        createdRevision: sub1Before.createdRevision,
        action: 'steer',
        instruction: 'Change direction',
        scope: 'agent',
        viewer_generation: viewerGen,
        activity_control: '10',
      }).success,
      false,
    );

    // Stop ONLY subAgent1 with scope: 'agent'.
    const stoppedOne = store.changeActivityControl({
      chat: sub1Thread,
      createdRevision: sub1Before.createdRevision,
      action: 'stop',
      scope: 'agent',
    });
    assert.equal(stoppedOne.length, 1);
    assert.equal(stoppedOne[0]?.outcome, 'stopped');

    const sub1Control = store.findActivityControl(sub1Thread);
    assert.ok(sub1Control?.stop_id);
    assert.equal(sub1Control.state, 'stopped');
    assert.equal(store.getChat(sub1Thread)?.control?.state, 'stopped');

    // Main and subAgent2 remain working with untouched revisions.
    assert.equal(store.getChat(mainThread)?.control?.state, 'working');
    assert.equal(store.getChat(sub2Thread)?.control?.state, 'working');
    assert.equal(store.findActivityControl(mainThread)?.stop_id, undefined);
    assert.equal(store.findActivityControl(sub2Thread)?.stop_id, undefined);
    assert.equal(
      store.findActivityControl(mainThread)?.revision,
      mainBefore.control.revision,
    );
    assert.equal(
      store.findActivityControl(sub2Thread)?.revision,
      sub2Before.control.revision,
    );

    // Repeating single-agent stop on already-stopped subAgent1 is idempotent.
    const epochBeforeRepeat = store.tasksEpoch();
    assert.deepEqual(
      store.changeActivityControl({
        chat: sub1Thread,
        createdRevision: sub1Before.createdRevision,
        action: 'stop',
        scope: 'agent',
      }),
      [],
    );
    assert.equal(store.tasksEpoch(), epochBeforeRepeat);
    assert.equal(
      store.findActivityControl(sub1Thread)?.stop_id,
      sub1Control.stop_id,
    );

    // subAgent1's next MCP tool call returns activity-stopped with its exact stop_id.
    const sub1Call = await callTool('see_page', {
      browser: browserId,
      activity_id: sub1Id,
      tab: 1,
      mode: 'text',
    });
    assert.equal(sub1Call.isError, true);
    const sub1Stopped = z
      .object({
        code: z.literal('activity-stopped'),
        control: z.object({
          state: z.literal('stopped'),
          stop_id: z.literal(sub1Control.stop_id),
        }),
      })
      .parse(sub1Call.payload);
    assert.equal(sub1Stopped.control.stop_id, sub1Control.stop_id);
    assert.deepEqual(seeCalls, []);

    // Main and subAgent2 continue executing MCP tool calls normally.
    const mainCall = await callTool('see_page', {
      browser: browserId,
      activity_id: mainId,
      tab: 1,
      mode: 'text',
    });
    assert.equal(mainCall.isError, false);
    const sub2Call = await callTool('see_page', {
      browser: browserId,
      activity_id: sub2Id,
      tab: 2,
      mode: 'text',
    });
    assert.equal(sub2Call.isError, false);
    assert.deepEqual(seeCalls, [mainThread, sub2Thread]);

    // subAgent1 can acknowledge its single-agent stop with its exact stop_id.
    const sub1Ack = await callTool('update_activity', {
      activity_id: sub1Id,
      status: 'stopped',
      stop_id: sub1Control.stop_id,
      note: 'Stopped subAgent1 cleanly.',
    });
    assert.equal(sub1Ack.isError, false);
    assert.equal(store.findActivityControl(sub1Thread)?.stop_id, undefined);
    assert.deepEqual(store.getChat(sub1Thread)?.report, {
      state: 'stopped',
      note: 'Stopped subAgent1 cleanly.',
    });

    // Explicit scope: 'family' on Main stops remaining working members (Main + subAgent2).
    const stoppedRest = store.changeActivityControl({
      chat: mainThread,
      createdRevision: mainBefore.createdRevision,
      action: 'stop',
      scope: 'family',
    });
    assert.equal(stoppedRest.length, 2);
    const familyStopId = store.findActivityControl(mainThread)?.stop_id;
    assert.ok(familyStopId);
    assert.equal(store.findActivityControl(sub2Thread)?.stop_id, familyStopId);
    assert.equal(store.getChat(mainThread)?.control?.state, 'stopped');
    assert.equal(store.getChat(sub2Thread)?.control?.state, 'stopped');
    // Already-acknowledged subAgent1 keeps its stopped note and does not get a new pending stop.
    assert.equal(store.findActivityControl(sub1Thread)?.stop_id, undefined);

    const mainAfterFamilyStop = await callTool('see_page', {
      browser: browserId,
      activity_id: mainId,
      tab: 1,
      mode: 'text',
    });
    assert.equal(mainAfterFamilyStop.isError, true);
    assert.equal(mainAfterFamilyStop.payload['code'], 'activity-stopped');

    const sub2AfterFamilyStop = await callTool('see_page', {
      browser: browserId,
      activity_id: sub2Id,
      tab: 2,
      mode: 'text',
    });
    assert.equal(sub2AfterFamilyStop.isError, true);
    assert.equal(sub2AfterFamilyStop.payload['code'], 'activity-stopped');

    // Omitted scope defaults to 'family' and stops a new Main + all sub-agents together.
    const main2Id = connectIdSchema.parse(
      (await callTool('connect', { task: 'Second family main' })).payload,
    ).activity_id;
    const sub2aId = connectIdSchema.parse(
      (
        await callTool('connect', {
          task: 'Second family worker A',
          parent_activity_id: main2Id,
        })
      ).payload,
    ).activity_id;
    const sub2bId = connectIdSchema.parse(
      (
        await callTool('connect', {
          task: 'Second family worker B',
          parent_activity_id: main2Id,
        })
      ).payload,
    ).activity_id;

    const main2Thread = await resolveThread(main2Id);
    const sub2aThread = await resolveThread(sub2aId);
    const sub2bThread = await resolveThread(sub2bId);
    const main2Chat = store.getChat(main2Thread);
    assert.ok(main2Chat);

    const omittedScopeCompleted = store.changeActivityControl({
      chat: main2Thread,
      createdRevision: main2Chat.createdRevision,
      action: 'stop',
    });
    assert.equal(omittedScopeCompleted.length, 3);
    const omittedStopId = store.findActivityControl(main2Thread)?.stop_id;
    assert.ok(omittedStopId);
    assert.equal(
      store.findActivityControl(sub2aThread)?.stop_id,
      omittedStopId,
    );
    assert.equal(
      store.findActivityControl(sub2bThread)?.stop_id,
      omittedStopId,
    );
    assert.equal(store.getChat(main2Thread)?.control?.state, 'stopped');
    assert.equal(store.getChat(sub2aThread)?.control?.state, 'stopped');
    assert.equal(store.getChat(sub2bThread)?.control?.state, 'stopped');
  } finally {
    close();
  }
});

void test('assertSafeWebhookUrl and verifyEventWebhook block SSRF, redirects, and oversized bodies', async () => {
  const blockedUrls = [
    'http://hooks.example.com/mcp',
    'https://127.0.0.1/mcp',
    'https://169.254.169.254/latest/meta-data/',
    'https://10.0.0.5/hook',
    'https://172.16.0.1/hook',
    'https://192.168.1.1/hook',
    'https://[::1]/hook',
    'https://[::ffff:127.0.0.1]/hook',
    'https://[::ffff:7f00:1]/hook',
    'https://[fd00:ec2::254]/hook',
    'https://localhost/hook',
    'https://service.internal/hook',
    'https://user:pass@hooks.example.com/hook',
    'https://hooks.example.com:8443/hook',
    'https://mcp.ventrilo.ai/hook',
  ];
  for (const url of blockedUrls) {
    assert.throws(
      () => assertSafeWebhookUrl(url, 'https://mcp.ventrilo.ai'),
      `Expected ${url} to be rejected`,
    );
  }
  assert.equal(
    assertSafeWebhookUrl(
      'https://hooks.example.com/mcp',
      'https://mcp.ventrilo.ai',
    ),
    'https://hooks.example.com/mcp',
  );

  const originalFetch = globalThis.fetch;
  const secret = `whsec_${btoa('0123456789abcdef0123456789abcdef')}`;
  try {
    let sawManualRedirect = false;
    globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      sawManualRedirect = init?.redirect === 'manual';
      let target: string;
      if (typeof input === 'string') target = input;
      else if (input instanceof URL) target = input.href;
      else target = input.url;
      if (new URL(target).hostname === 'redirect.example.com') {
        return Promise.resolve(
          new Response(null, {
            status: 307,
            headers: { Location: 'https://169.254.169.254/' },
          }),
        );
      }
      return Promise.resolve(new Response('a'.repeat(8192), { status: 200 }));
    };

    await assert.rejects(
      verifyEventWebhook(
        'https://redirect.example.com/hook',
        secret,
        'sub_redirect_1111',
      ),
      /redirect/iu,
    );
    assert.equal(sawManualRedirect, true);
    await assert.rejects(
      verifyEventWebhook(
        'https://oversized.example.com/hook',
        secret,
        'sub_oversized_1111',
      ),
      /size limit/iu,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

void test('security invariants: OAuth app isolation, subscription caps, sub-agent forward_directives block, task deletion wipe, and stopped-chat steer rejection', async () => {
  const account = 'acct-sec-invariants';
  const { store, close } = createMemoryStore(account);
  try {
    const appA = 'a'.repeat(64);
    const appB = 'b'.repeat(64);
    const secret = `whsec_${btoa('0123456789abcdef0123456789abcdef')}`;
    const rootKey = await activityKey(account, 'root-sec');
    const subKey = await activityKey(account, 'sub-sec');

    const rootConnect = store.track(
      {
        kind: 'connect',
        activity: rootKey,
        task: 'Main task',
        agent: 'ChatGPT',
        usage_client: 'ChatGPT',
        chat_url: null,
        native: null,
      },
      undefined,
      false,
      undefined,
      appA,
    );
    assert.equal(rootConnect.state, 'linked');

    const subConnect = store.track(
      {
        kind: 'connect',
        activity: subKey,
        parent_activity: rootKey,
        task: 'Sub task',
        agent: 'ChatGPT',
        usage_client: 'ChatGPT',
        chat_url: null,
        native: null,
      },
      undefined,
      false,
      undefined,
      appA,
    );
    assert.equal(subConnect.state, 'linked');

    const rootChat = store.getChat(rootConnect.thread);
    assert.ok(rootChat);
    store.changeActivityControlWithEvents({
      chat: rootConnect.thread,
      createdRevision: rootChat.createdRevision,
      action: 'steer',
      instruction: 'Private direction for App A',
    });

    // App A can read its own event; App B cannot.
    const pollA = store.pollEvents({
      name: mcpEventName,
      activity_key: null,
      owner_app: appA,
      cursor: '0',
    });
    assert.equal(pollA.events.length, 1);
    const pollB = store.pollEvents({
      name: mcpEventName,
      activity_key: null,
      owner_app: appB,
      cursor: '0',
    });
    assert.equal(pollB.events.length, 0);

    // Malformed cursor is rejected instead of replaying from 0.
    assert.throws(() => {
      store.pollEvents({
        name: mcpEventName,
        activity_key: null,
        owner_app: appA,
        cursor: 'not-a-number',
      });
    }, /cursor/iu);

    // App B cannot overwrite or delete App A's subscription; per-app cap (4) holds.
    store.subscribeEvent({
      id: 'sub_appa_0001',
      name: mcpEventName,
      activity_key: null,
      owner_app: appA,
      url: 'https://hooks.example.com/a1',
      secret,
    });
    assert.throws(() => {
      store.subscribeEvent({
        id: 'sub_appa_0001',
        name: mcpEventName,
        activity_key: null,
        owner_app: appB,
        url: 'https://hooks.example.com/evil',
        secret,
      });
    }, /another app/iu);
    store.unsubscribeEvent('sub_appa_0001', appB);
    assert.equal(store.activeEventSubscriptionCount(), 1);
    for (let i = 2; i <= 4; i++) {
      store.subscribeEvent({
        id: `sub_appa_000${String(i)}`,
        name: mcpEventName,
        activity_key: null,
        owner_app: appA,
        url: `https://hooks.example.com/a${String(i)}`,
        secret,
      });
    }
    assert.throws(() => {
      store.subscribeEvent({
        id: 'sub_appa_0005',
        name: mcpEventName,
        activity_key: null,
        owner_app: appA,
        url: 'https://hooks.example.com/a5',
        secret,
      });
    }, /limit/iu);

    // Sub-agent cannot forge forward_directives targeting Main.
    const subSpoof = store.track({
      kind: 'update',
      session_id: subConnect.session_id,
      activity: subKey,
      forward_directives: [
        { thread: rootConnect.thread, instruction: 'Spoofed by sub-agent' },
      ],
    });
    assert.equal(subSpoof.state, 'rejected');
    assert.equal(
      store.getChat(rootConnect.thread)?.directive?.instruction,
      'Private direction for App A',
    );

    // Deleting the task wipes its steering events.
    store.deleteChat(rootConnect.thread, rootChat.createdRevision);
    const afterDelete = store.pollEvents({
      name: mcpEventName,
      activity_key: null,
      owner_app: appA,
      cursor: '0',
    });
    assert.equal(afterDelete.events.length, 0);

    // Steering a stopped chat is rejected cleanly.
    const root2Key = await activityKey(account, 'root-sec-2');
    const root2 = store.track({
      kind: 'connect',
      activity: root2Key,
      task: 'Stopped task',
      agent: 'ChatGPT',
      usage_client: 'ChatGPT',
      chat_url: null,
      native: null,
    });
    assert.equal(root2.state, 'linked');
    const chat2 = store.getChat(root2.thread);
    assert.ok(chat2);
    store.changeActivityControlWithEvents({
      chat: root2.thread,
      createdRevision: chat2.createdRevision,
      action: 'stop',
    });
    assert.throws(() => {
      store.changeActivityControlWithEvents({
        chat: root2.thread,
        createdRevision: chat2.createdRevision,
        action: 'steer',
        instruction: 'Cannot steer stopped chat',
      });
    }, /active/iu);
  } finally {
    close();
  }
});

void test('ChatGPT MCP Events wire compatibility: capabilities.events, delivery:["webhook"], and delivery.url unsubscribe', async () => {
  const account = 'acct-chatgpt-events-compat';
  const { store, close } = createMemoryStore(account);
  try {
    async function rpc(
      method: string,
      params: Record<string, unknown>,
      extraHeaders?: Record<string, string>,
    ) {
      const request = new Request('https://mcp.example.test/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Host: 'mcp.example.test',
          ...extraHeaders,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const response = await handleMcpRequest(
        request,
        'mcp.example.test',
        account,
        {
          browsers: () =>
            Promise.resolve({ browsers: [], browser_updates: [] }),
          tabs: () => Promise.resolve([]),
        },
        () => Promise.resolve(makeOperations({})),
        'https://mcp.example.test/monitor/',
        (input: TrackingRequest) => Promise.resolve(store.track(input)),
        undefined,
        undefined,
        false,
        undefined,
        'ChatGPT',
        {
          ownerApp: 'chatgpt-app',
          events: {
            subscribe: (input) => Promise.resolve(store.subscribeEvent(input)),
            unsubscribe: (id, ownerApp) => {
              store.unsubscribeEvent(id, ownerApp);
              return Promise.resolve({});
            },
            poll: (input) => Promise.resolve(store.pollEvents(input)),
          },
        },
      );
      const raw = await response.text();
      const dataLine = raw
        .split('\n')
        .find((line) => line.startsWith('data: '));
      const parsed: unknown = JSON.parse(dataLine ? dataLine.slice(6) : raw);
      return z.record(z.string(), z.unknown()).parse(parsed);
    }

    const capabilitiesSchema = z.object({
      result: z.object({
        capabilities: z.object({
          events: z.object({}),
          extensions: z.object({
            'io.modelcontextprotocol/events': z.object({}),
          }),
        }),
      }),
    });

    // 1. Legacy initialize includes top-level capabilities.events: {} alongside extension
    //    and contains zero tool-output user_directive steering instructions.
    const initRaw = await rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'chatgpt-connector', version: '1.0' },
    });
    const init = capabilitiesSchema.parse(initRaw);
    assert.deepEqual(init.result.capabilities.events, {});
    assert.doesNotMatch(JSON.stringify(initRaw), /user_directive/u);

    // 2. Modern MCP 2.0 server/discover also includes top-level capabilities.events: {}.
    const discover = capabilitiesSchema.parse(
      await rpc(
        'server/discover',
        {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': {
              name: 'chatgpt-connector',
              version: '2.0',
            },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
        {
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'server/discover',
        },
      ),
    );
    assert.deepEqual(discover.result.capabilities.events, {});

    // 3. events/list advertises delivery: ["webhook"] per OpenAI docs.
    const listed = z
      .object({
        result: z.object({
          events: z.array(
            z.object({
              name: z.string(),
              delivery: z.array(z.string()),
            }),
          ),
        }),
      })
      .parse(await rpc('events/list', {}));
    const firstEvent = listed.result.events[0];
    assert.ok(firstEvent);
    assert.equal(firstEvent.name, mcpEventName);
    assert.deepEqual(firstEvent.delivery, ['webhook']);

    // 4. events/subscribe accepts webhook payload (even if mode is omitted) and
    //    events/unsubscribe removes the matching subscription by { name, arguments, delivery.url }.
    const secret = `whsec_${btoa('0123456789abcdef0123456789abcdef')}`;
    const webhookUrl = 'https://hooks.openai.example/events';
    const subRes = z
      .object({
        result: z.object({
          id: z.string(),
          subscriptionId: z.string(),
        }),
      })
      .parse(
        await rpc('events/subscribe', {
          name: mcpEventName,
          arguments: {},
          delivery: { url: webhookUrl, secret },
        }),
      );
    assert.equal(subRes.result.id, subRes.result.subscriptionId);
    assert.equal(store.activeEventSubscriptionCount(), 1);

    await rpc('events/unsubscribe', {
      name: mcpEventName,
      arguments: {},
      delivery: { url: webhookUrl },
    });
    assert.equal(store.activeEventSubscriptionCount(), 0);
  } finally {
    close();
  }
});
