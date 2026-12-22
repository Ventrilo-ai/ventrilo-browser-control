import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { MonitorChat } from '../../src/monitor/index.ts';
import {
  ago,
  agentColorSlot,
  agentFamily,
  agentLabel,
  agentOptions,
  buildTeam,
  displayAgent,
  distinctText,
  familyNow,
  familyOf,
  filterLeads,
  homeEntries,
  hostFamily,
  idleAfterMs,
  imageSource,
  isMainAgent,
  lastActive,
  leadActivity,
  listOrder,
  noStepsRecorded,
  numberFamilyAgents,
  sourceOf,
  taskAgents,
  taskLabelIds,
  type HomeFilters,
  type Lead,
  type Member,
  type TaskStatus,
  type Team,
} from '../../extension/agents/team.ts';

const now = new Date(2026, 10, 18, 12).getTime();
let next = 0;
function key(): string {
  next++;
  return next.toString(16).padStart(32, '0');
}

/** A recently active working task unless overridden. */
function task(overrides: Partial<MonitorChat> = {}): MonitorChat {
  const id = overrides.id ?? key();
  return {
    id,
    task: `Task ${id.slice(-2)}`,
    report: null,
    agent: 'Codex',
    host: null,
    chat_url: null,
    firstAt: now - 60_000 + next,
    lastAt: now,
    hidden: false,
    pinned: false,
    createdRevision: 0,
    activity: null,
    latestImage: null,
    issue: null,
    ...overrides,
  };
}

const working = {
  report: { state: 'working' },
  control: { state: 'working', revision: 0 },
} satisfies Partial<MonitorChat>;
const done = {
  report: { state: 'done' },
  control: { state: 'stopped', revision: 0 },
} satisfies Partial<MonitorChat>;
// The Monitor stores a pending Stop as a stopped report.
const stopped = {
  report: { state: 'stopped' },
  control: { state: 'stopped', revision: 1 },
} satisfies Partial<MonitorChat>;

function running(chat: MonitorChat): MonitorChat {
  return {
    ...chat,
    activity: {
      operation: 'see_page',
      state: 'running',
      browser: null,
      action: null,
      at: chat.lastAt,
    },
  };
}

function worker(
  root: MonitorChat,
  parent: MonitorChat = root,
  overrides: Partial<MonitorChat> = {},
): MonitorChat {
  return task({
    worker: {
      parent: parent.id,
      root: root.id,
      parentAvailable: true,
      rootAvailable: true,
    },
    workerCount: 0,
    runningRequests: 0,
    ...overrides,
  });
}

function team(chats: readonly MonitorChat[], at = now, previous?: Team): Team {
  return buildTeam(new Map(chats.map((chat) => [chat.id, chat])), at, previous);
}

function member(chat: MonitorChat, at = now): Member {
  const result = team([chat], at).members.get(chat.id);
  assert.ok(result);
  return result;
}

function ids(leads: readonly Lead[]): string[] {
  return leads.map((lead) => lead.member.chat.id);
}

const allTasks: HomeFilters = { status: 'all', agent: null };

/** Home as the grid shows it, through the public order owner. */
function gridEntries(result: Team): ReturnType<typeof homeEntries> {
  return homeEntries(result, allTasks, 'grid', 'newest');
}

function section(result: Team, status: TaskStatus): string[] {
  return ids(
    gridEntries(result).shown.filter(({ member }) => member.status === status),
  );
}

function sections(result: Team): Record<TaskStatus | 'archived', string[]> {
  return {
    needs_help: section(result, 'needs_help'),
    live: section(result, 'live'),
    idle: section(result, 'idle'),
    archived: ids(gridEntries(result).archived),
  };
}

const cases: [string, Partial<MonitorChat>, TaskStatus][] = [
  ['no report and no control', {}, 'live'],
  ['a working report', { report: { state: 'working' } }, 'live'],
  ['working control', working, 'live'],
  ['a done report', done, 'idle'],
  [
    'a request for help',
    {
      report: { state: 'needs_help', note: 'Sign in to the airline.' },
      control: { state: 'stopped', revision: 0 },
    },
    'needs_help',
  ],
  ['a Stop, pending or acknowledged', stopped, 'idle'],
  [
    'a Stop acknowledged with a note',
    { ...stopped, report: { state: 'stopped', note: 'Saved the draft.' } },
    'idle',
  ],
];
for (const [name, overrides, status] of cases) {
  void it(`derives ${status} from ${name}`, () => {
    assert.equal(member(task(overrides)).status, status);
  });
}

void it('distinguishes identical worker registrations and keeps actions without screenshots separate from empty registrations', () => {
  const root = task();
  const first = worker(root, root, {
    task: 'Check prices',
    createdRevision: 17,
  });
  const second = worker(root, root, {
    task: 'Check prices',
    createdRevision: 18,
  });
  assert.equal(agentLabel(member(root)), 'Codex');
  assert.equal(agentLabel(member(first)), '#17 · Codex');
  assert.equal(agentLabel(member(second)), '#18 · Codex');
  assert.equal(noStepsRecorded(member(root)), false);
  assert.equal(noStepsRecorded(member(first)), true);
  assert.equal(noStepsRecorded(member(running(second))), false);
  assert.equal(
    noStepsRecorded(
      member({
        ...second,
        activity: {
          operation: 'see_page',
          state: 'failed',
          browser: null,
          action: null,
          at: now,
        },
      }),
    ),
    false,
  );
});

void it('shows only help requests, even for older reports with completion or stop notes', () => {
  assert.equal(
    member(task({ report: { state: 'needs_help', note: 'Sign in.' } }))
      .helpRequest,
    'Sign in.',
  );
  assert.equal(
    member(
      task({
        ...stopped,
        report: { state: 'stopped', note: 'Compared one route.' },
      }),
    ).helpRequest,
    null,
  );
  assert.equal(
    member(
      task({
        ...done,
        report: { state: 'done', note: 'Booked the nonstop flight.' },
      }),
    ).helpRequest,
    null,
  );
  assert.equal(member(task(stopped)).helpRequest, null);
  assert.equal(member(task(done)).helpRequest, null);
  assert.equal(member(task(working)).helpRequest, null);
});

void it('turns idle after five minutes without activity', () => {
  const fresh = task({ ...working, lastAt: now - idleAfterMs + 1 });
  assert.equal(member(fresh).status, 'live');
  assert.equal(member(fresh, now + 1).status, 'idle');
  assert.equal(member(task({ lastAt: now - idleAfterMs })).status, 'idle');
  // A running request keeps an otherwise quiet task live.
  const busy = running(task({ ...working, lastAt: now - 2 * idleAfterMs }));
  assert.equal(member(busy).status, 'live');
  // A finished task is idle however recent or busy it is.
  assert.equal(member(running(task(done))).status, 'idle');
});

void it('reports the observed step independently of the agent report', () => {
  const helped = running(
    task({ report: { state: 'needs_help', note: 'Sign in.' } }),
  );
  const result = member(helped);
  assert.equal(result.status, 'needs_help');
  assert.equal(result.now, 'Step running · Looking at the page');
  assert.ok(helped.activity);
  const failed = member({
    ...helped,
    activity: {
      ...helped.activity,
      state: 'failed',
      at: now - 26 * 3_600_000,
    },
  });
  assert.equal(failed.now, 'Step failed yesterday · Looking at the page');
});

void it('places tasks in status sections, and archived ones apart', () => {
  const live = task(working);
  const idle = task({ ...working, lastAt: now - idleAfterMs });
  const helped = task({ report: { state: 'needs_help', note: 'Help' } });
  const stoppedTask = task(stopped);
  const finished = task(done);
  const archivedLive = task({ ...working, hidden: true });
  const archivedDone = task({ ...done, hidden: true });
  const result = team([
    live,
    idle,
    helped,
    stoppedTask,
    finished,
    archivedLive,
    archivedDone,
  ]);
  assert.deepEqual(section(result, 'needs_help'), [helped.id]);
  assert.deepEqual(section(result, 'live'), [live.id]);
  assert.deepEqual(
    section(result, 'idle').sort(),
    [idle.id, stoppedTask.id, finished.id].sort(),
  );
  assert.deepEqual(
    ids(result.archived).sort(),
    [archivedLive.id, archivedDone.id].sort(),
  );
  assert.equal(result.members.size, 7);
});

void it('orders every section pinned first, then by last activity on first load', () => {
  const make = (base: Partial<MonitorChat>) => {
    const oldPinned = task({ ...base, lastAt: now - 3, pinned: true });
    const older = task({ ...base, lastAt: now - 2 });
    const newer = task({ ...base, lastAt: now - 1 });
    return {
      chats: [older, oldPinned, newer],
      order: [oldPinned, newer, older],
    };
  };
  const live = make(working);
  const finished = make(done);
  const archived = make({ ...done, hidden: true });
  const result = team([...live.chats, ...finished.chats, ...archived.chats]);
  assert.deepEqual(sections(result), {
    needs_help: [],
    live: live.order.map((chat) => chat.id),
    idle: finished.order.map((chat) => chat.id),
    archived: archived.order.map((chat) => chat.id),
  });
});

void it('ties put the newer task first', () => {
  const first = task({ ...done, firstAt: 1, lastAt: now - 10 });
  const second = task({ ...done, firstAt: 2, lastAt: now - 10 });
  assert.deepEqual(ids(gridEntries(team([first, second])).shown), [
    second.id,
    first.id,
  ]);
});

void it('updates to a live task never reorder it', () => {
  const first = task({ ...working, lastAt: now - 3 });
  const second = task({ ...working, lastAt: now - 2 });
  const third = task({ ...working, lastAt: now - 1 });
  const before = team([first, second, third]);
  assert.deepEqual(section(before, 'live'), [third.id, second.id, first.id]);
  const after = team(
    [running({ ...first, lastAt: now }), second, third],
    now,
    before,
  );
  assert.deepEqual(section(after, 'live'), section(before, 'live'));
  assert.equal(
    after.members.get(first.id)?.now.startsWith('Step running'),
    true,
  );
  // Order holds across further rebuilds too.
  const later = team(
    [{ ...first, lastAt: now + 1 }, { ...second, lastAt: now + 2 }, third],
    now + 5,
    after,
  );
  assert.deepEqual(section(later, 'live'), section(before, 'live'));
});

void it('finishing, asking for help or turning idle never moves a task up', () => {
  const active = task({ ...working, lastAt: now - 100 });
  const recent = task({ ...done, lastAt: now - 1 });
  const quiet = task({ ...working, lastAt: now - 50 });
  const before = team([active, recent, quiet]);
  assert.deepEqual(section(before, 'live'), [quiet.id, active.id]);
  // The report arrives before the clock ticks and without newer activity.
  const finished = team([{ ...active, ...done }, recent, quiet], now, before);
  assert.deepEqual(section(finished, 'idle'), [recent.id, active.id]);
  const helped = team(
    [
      { ...active, ...done },
      recent,
      { ...quiet, report: { state: 'needs_help', note: 'Pick one.' } },
    ],
    now,
    finished,
  );
  assert.deepEqual(section(helped, 'needs_help'), [quiet.id]);
  // Turning idle by the clock keeps the order Home already showed.
  const later = team(
    [{ ...active, ...done }, recent, quiet],
    now - 50 + idleAfterMs,
    finished,
  );
  assert.equal(later.members.get(quiet.id)?.status, 'idle');
  assert.deepEqual(section(later, 'idle'), [recent.id, quiet.id, active.id]);
});

void it('a task that goes live moves to the top', () => {
  const live = task({ ...working, lastAt: now - 1 });
  const finished = task({ ...done, lastAt: now - 50 });
  const idle = task({ ...working, lastAt: now - idleAfterMs - 1 });
  const before = team([live, finished, idle]);
  assert.deepEqual(section(before, 'live'), [live.id]);
  const resumed = team(
    [live, { ...finished, ...working, lastAt: now }, idle],
    now,
    before,
  );
  assert.deepEqual(section(resumed, 'live'), [finished.id, live.id]);
  const woke = team(
    [live, { ...finished, ...working, lastAt: now }, running(idle)],
    now + 1,
    resumed,
  );
  assert.deepEqual(section(woke, 'live'), [idle.id, finished.id, live.id]);
  // Once idle again it keeps the place going live gave it.
  const rested = team(
    [live, { ...finished, ...working, lastAt: now }, idle],
    now + 1 + idleAfterMs,
    woke,
  );
  assert.deepEqual(section(rested, 'idle'), [idle.id, finished.id, live.id]);
});

void it('archiving and restoring keep a task’s place in time', () => {
  const kept = task({ ...done, lastAt: now - 1 });
  const archived = task({ ...done, lastAt: now - 5, hidden: true });
  const moving = task({ ...done, lastAt: now - 10 });
  const before = team([kept, archived, moving]);
  const after = team(
    [kept, archived, { ...moving, hidden: true }],
    now,
    before,
  );
  assert.deepEqual(ids(gridEntries(after).archived), [archived.id, moving.id]);
  const restored = team([kept, archived, moving], now, after);
  assert.deepEqual(section(restored, 'idle'), [kept.id, moving.id]);
});

void it('earlier tasks loaded later and recreated tasks place by last activity', () => {
  const shown = task({ ...done, lastAt: now - 10 });
  const before = team([shown]);
  const earlier = task({ ...done, lastAt: now - 1_000 });
  const withEarlier = team([shown, earlier], now, before);
  assert.deepEqual(section(withEarlier, 'idle'), [shown.id, earlier.id]);
  // A deleted task's key reused by a new task does not inherit a move.
  const recreated = { ...shown, ...working, createdRevision: 1 };
  const live = task({ ...working, lastAt: now - 1 });
  const after = team([live, recreated, earlier], now, withEarlier);
  assert.deepEqual(section(after, 'live'), [live.id, recreated.id]);
});

void it('pins stay first however tasks enter', () => {
  const pinned = task({ ...done, lastAt: now - 100, pinned: true });
  const live = task({ ...working, lastAt: now - 1 });
  const before = team([pinned, live]);
  const after = team([pinned, { ...live, ...done }], now, before);
  assert.deepEqual(section(after, 'idle'), [pinned.id, live.id]);
});

void it('only workers whose root is gone appear on Home', () => {
  const root = task({ workerCount: 2, runningRequests: 0 });
  const child = worker(root);
  const nested = worker(root, child);
  const archivedRoot = task({ hidden: true, workerCount: 1 });
  const underArchived = worker(archivedRoot);
  const unloadedRoot = key();
  const elsewhere = task({
    worker: {
      parent: unloadedRoot,
      root: unloadedRoot,
      parentAvailable: true,
      rootAvailable: true,
    },
  });
  const deletedRoot = key();
  const orphan = task({
    ...done,
    worker: {
      parent: deletedRoot,
      root: deletedRoot,
      parentAvailable: false,
      rootAvailable: false,
    },
  });
  const pinnedWorker = worker(root, root, { pinned: true });
  const result = team([
    root,
    child,
    nested,
    archivedRoot,
    underArchived,
    elsewhere,
    orphan,
    pinnedWorker,
  ]);
  assert.deepEqual(sections(result), {
    needs_help: [],
    live: [root.id],
    idle: [orphan.id],
    archived: [archivedRoot.id],
  });
  // The watch view still reaches every loaded worker.
  assert.equal(result.members.size, 8);
});

void it('nested workers follow their loaded parent and say when the parent is missing', () => {
  const root = task({ workerCount: 4, runningRequests: 0 });
  const parent = worker(root);
  const nested = worker(root, parent);
  const unloadedParent = task();
  const stray = worker(root, unloadedParent);
  const orphan = worker(root, parent, {
    worker: {
      parent: parent.id,
      root: root.id,
      parentAvailable: false,
      rootAvailable: true,
    },
  });
  const full = team([root, parent, nested, stray, orphan]);
  const rootMember = full.members.get(root.id);
  assert.ok(rootMember);
  const placed = familyOf(full, rootMember);
  assert.ok(placed);
  assert.deepEqual(
    placed.map((entry) => [
      entry.member.chat.id,
      entry.depth,
      entry.parent,
      entry.parentTask,
    ]),
    [
      [parent.id, 1, 'root', null],
      [nested.id, 2, 'shown', parent.task],
      [stray.id, 1, 'other', null],
      [orphan.id, 1, 'deleted', null],
    ],
  );
});

void it('worker totals come from the root count, not from loaded pages', () => {
  const root = task({ workerCount: 5, runningRequests: 2 });
  const loaded = worker(root);
  const result = team([root, loaded]);
  const rootMember = result.members.get(root.id);
  assert.ok(rootMember);
  const workers = familyOf(result, rootMember);
  assert.ok(workers);
  assert.equal(workers.length, 1);
  // Workers and ordinary tasks have no family of their own.
  const child = result.members.get(loaded.id);
  assert.ok(child);
  assert.equal(familyOf(result, child), null);
});

void it('lists a task’s agents main first, then its sub agents as they started', () => {
  const root = task({ ...working, workerCount: 4, runningRequests: 0 });
  const first = worker(root);
  const nested = worker(root, first, { ...done, lastAt: now - idleAfterMs });
  const second = worker(root, root, {
    report: { state: 'needs_help', note: 'Sign in to continue.' },
    control: { state: 'working', revision: 0 },
  });
  const result = team([second, nested, root, first]);
  const rootMember = result.members.get(root.id);
  assert.ok(rootMember);
  const family = taskAgents(result, rootMember);
  assert.ok(family);
  assert.deepEqual(
    family.agents.map((agent) => [
      agent.chat.id,
      isMainAgent(agent),
      agent.status,
    ]),
    [
      [root.id, true, 'live'],
      [first.id, false, 'live'],
      [nested.id, false, 'idle'],
      [second.id, false, 'needs_help'],
    ],
  );
  assert.equal(family.running, 2);
  // One sub agent is not loaded here; the total still counts it.
  assert.equal(family.total, 5);
});

void it('a task without sub agents, and a sub agent, have no agents list', () => {
  const alone = task();
  const root = task({ workerCount: 1, runningRequests: 0 });
  const child = worker(root);
  const result = team([alone, root, child]);
  for (const id of [alone.id, child.id]) {
    const member = result.members.get(id);
    assert.ok(member);
    assert.equal(taskAgents(result, member), null);
  }
});

void it('shows an assignment once and keeps each worker selectable', () => {
  const root = task({ task: 'Compare rates.' });
  const first = worker(root, root, { task: 'Check Cedar at $150.' });
  const second = worker(root, root, { task: '  Check   Cedar at $150 ' });
  const other = worker(root, root, { task: 'Check Cedar at $151.' });
  const agents = [root, first, second, other].map((chat) => member(chat));
  assert.deepEqual([...taskLabelIds(agents, root.task)], [first.id, other.id]);
  assert.deepEqual([...taskLabelIds(agents, second.task)], [root.id, other.id]);
  assert.equal(agents.length, 4);
  assert.equal(
    distinctText('Check on Dec 17.', 'Check on Dec 16'),
    'Check on Dec 17.',
  );
  assert.equal(distinctText('Check A.', 'Check a.'), 'Check A.');
});

void it('uses the worker name when its assignment repeats the root task', () => {
  const chat = task({ task: 'Choose Cedar.' });
  const child = worker(chat, chat, {
    task: 'Choose Cedar',
    agent: 'Claude',
    createdRevision: 12,
  });
  assert.equal(
    sourceOf(chat, child.id, new Map([[child.id, child]])).name,
    '#12 · Claude',
  );
});

void it('combined activity is attributed to the stream that produced it', () => {
  const root = task({ agent: 'Codex', workerCount: 1 });
  const child = worker(root, root, {
    agent: 'Claude',
    createdRevision: 13,
    task: 'Compare fares',
  });
  const recreated = task({
    worker: {
      parent: root.id,
      root: root.id,
      parentAvailable: false,
      rootAvailable: false,
    },
  });
  const chats = new Map(
    [root, child, recreated].map((chat) => [chat.id, chat]),
  );
  assert.deepEqual(sourceOf(root, root.id, chats), {
    name: 'Main agent',
    agent: { name: 'Codex', filter: 'Codex', family: 'openai' },
  });
  assert.deepEqual(sourceOf(root, child.id, chats), {
    label: 'Compare fares',
    name: '#13 · Compare fares',
    agent: { name: 'Claude', filter: 'Claude', family: 'claude' },
  });
  // A worker of an earlier root generation never belongs to this one.
  assert.deepEqual(sourceOf(root, recreated.id, chats), {
    name: 'A worker not loaded here',
    agent: {
      name: 'Unidentified',
      filter: 'Unidentified',
      family: null,
    },
  });
  assert.equal(sourceOf(root, key(), chats).name, 'A worker not loaded here');
  const image = {
    id: crypto.randomUUID(),
    thread: child.id,
    browser: crypto.randomUUID(),
    operation: 'see_page',
    caption_title: null,
    caption: null,
    attached_file: null,
    status: 'completed' as const,
    action: null,
    view: null,
    observedAt: 1,
    title: 'Fares',
    url: 'https://fares.example/',
    file_name: null,
    sha256: null,
    bytes: 1,
  };
  const busy = { ...root, latestImage: image };
  assert.equal(imageSource(busy, chats)?.name, '#13 · Compare fares');
  // Ordinary tasks need no attribution: the task's own agent took the step.
  assert.equal(imageSource({ ...busy, workerCount: 0 }, chats), null);
  const busyMember = member(busy);
  assert.equal(busyMember.where, 'Fares');
  // A task without an active source does not attribute the step.
  assert.equal(
    familyNow(busyMember, chats),
    'Last screenshot · Looking at the page',
  );
  const sourced = member({
    ...busy,
    activityThread: child.id,
    activity: {
      operation: image.operation,
      state: 'completed',
      browser: image.browser,
      action: null,
      at: now,
    },
  });
  assert.equal(
    familyNow(sourced, chats),
    'Last seen just now · Looking at the page · #13 · Compare fares',
  );
  assert.equal(
    leadActivity({ ...sourced, where: 'Compare fares.' }, chats),
    familyNow(sourced, chats),
  );
  const repeated = new Map([[child.id, { ...child, task: root.task }]]);
  assert.equal(
    leadActivity({ ...sourced, where: 'Claude' }, repeated),
    familyNow(sourced, repeated),
  );
  // Home describes the entry with its step, page and screenshot source.
  assert.equal(
    leadActivity(sourced, chats),
    'Last seen just now · Looking at the page · #13 · Compare fares · Fares',
  );
  assert.equal(
    leadActivity(member({ ...sourced.chat, activityThread: root.id }), chats),
    'Last seen just now · Looking at the page · Main agent · Fares · Latest screenshot from #13 · Compare fares',
  );
  assert.equal(leadActivity(member(task()), chats), 'No steps observed');
});

/** Home tasks of several agents and statuses, for filters and the list. */
function mixedHome() {
  const pinnedDone = task({
    ...done,
    agent: 'Claude',
    lastAt: now - 50,
    pinned: true,
  });
  const live = task({ ...working, agent: 'Codex', lastAt: now - 1 });
  const idle = task({ ...working, agent: null, lastAt: now - idleAfterMs - 1 });
  const helped = task({
    report: { state: 'needs_help', note: 'Help' },
    agent: 'Claude',
    lastAt: now - 20,
  });
  const archived = task({ ...done, agent: 'Gemini', hidden: true });
  const archivedHelp = task({
    report: { state: 'needs_help', note: 'Help' },
    agent: 'Gemini',
    hidden: true,
    lastAt: now - 5,
  });
  const chats = [pinnedDone, live, idle, helped, archived, archivedHelp];
  const result = team(chats);
  return {
    pinnedDone,
    live,
    idle,
    helped,
    archived,
    archivedHelp,
    chats,
    result,
    home: listOrder(result.home, 'newest'),
  };
}

void it('filters by status and agent together', () => {
  const {
    pinnedDone,
    live,
    idle,
    helped,
    archived,
    archivedHelp,
    result,
    home,
  } = mixedHome();
  assert.deepEqual(
    ids(filterLeads(home, { status: 'all', agent: null })),
    ids(home),
  );
  assert.deepEqual(ids(filterLeads(home, { status: 'live', agent: null })), [
    live.id,
  ]);
  assert.deepEqual(ids(filterLeads(home, { status: 'idle', agent: null })), [
    pinnedDone.id,
    idle.id,
  ]);
  assert.deepEqual(
    ids(filterLeads(home, { status: 'needs_help', agent: null })),
    [helped.id],
  );
  assert.deepEqual(
    ids(filterLeads(home, { status: 'idle', agent: 'Claude' })),
    [pinnedDone.id],
  );
  assert.deepEqual(
    ids(filterLeads(home, { status: 'all', agent: 'Unidentified' })),
    [idle.id],
  );
  assert.deepEqual(filterLeads(home, { status: 'live', agent: 'Claude' }), []);
  // Archived tasks filter by their own status.
  assert.deepEqual(
    ids(filterLeads(result.archived, { status: 'idle', agent: 'Gemini' })),
    [archived.id],
  );
  assert.deepEqual(
    ids(filterLeads(result.archived, { status: 'needs_help', agent: null })),
    [archivedHelp.id],
  );
});

void it('lists pinned tasks first, newest or oldest after them', () => {
  const { pinnedDone, live, idle, helped, home } = mixedHome();
  assert.deepEqual(ids(listOrder(home, 'newest')), [
    pinnedDone.id,
    live.id,
    helped.id,
    idle.id,
  ]);
  assert.deepEqual(ids(listOrder(home, 'oldest')), [
    pinnedDone.id,
    idle.id,
    helped.id,
    live.id,
  ]);
});

void it('walks Home in the order each layout shows it', () => {
  const { pinnedDone, live, idle, helped, archived, archivedHelp, result } =
    mixedHome();
  const all: HomeFilters = { status: 'all', agent: null };
  // The grid splits this order into its status sections.
  const grid = homeEntries(result, all, 'grid', 'oldest');
  assert.deepEqual(ids(grid.shown), [
    pinnedDone.id,
    live.id,
    helped.id,
    idle.id,
  ]);
  assert.deepEqual(ids(grid.archived), [archived.id, archivedHelp.id]);
  const list = homeEntries(result, all, 'list', 'oldest');
  assert.deepEqual(ids(list.shown), [
    pinnedDone.id,
    idle.id,
    helped.id,
    live.id,
  ]);
  assert.deepEqual(
    ids(
      homeEntries(result, { status: 'live', agent: null }, 'list', 'newest')
        .shown,
    ),
    [live.id],
  );
});

void it('list order follows when a task went live, not its latest step', () => {
  const quiet = task({ ...done, lastAt: now - 30 });
  const active = task({ ...working, lastAt: now - 40 });
  const before = team([quiet, active]);
  const after = team([quiet, { ...active, lastAt: now }], now, before);
  assert.deepEqual(ids(listOrder(after.home, 'newest')), [quiet.id, active.id]);
});

void it('offers each agent on Home once, sorted', () => {
  const { live, chats } = mixedHome();
  const child = worker(live, live, { agent: 'Hidden worker agent' });
  assert.deepEqual(agentOptions(team([...chats, child])), [
    'Claude',
    'Codex',
    'Gemini',
    'Unidentified',
  ]);
  assert.deepEqual(agentOptions(team([])), []);
});

const minute = 60_000;
const hour = 60 * minute;

void it('says how long ago in plain words', () => {
  assert.equal(ago(now, now), 'just now');
  assert.equal(ago(now + 5_000, now), 'just now');
  assert.equal(ago(now - 44_000, now), 'just now');
  assert.equal(ago(now - 5 * minute, now), '5m ago');
  assert.equal(ago(now - 59 * minute, now), '59m ago');
  assert.equal(ago(now - 3 * hour, now), '3h ago');
  assert.equal(ago(now - 23 * hour, now), '23h ago');
});

void it('says Yesterday for the previous local day, then the date', () => {
  const yesterdayStart = new Date(2026, 10, 17).getTime();
  assert.equal(ago(now - 25 * hour, now), 'Yesterday');
  assert.equal(ago(yesterdayStart, now), 'Yesterday');
  const before = yesterdayStart - 1;
  assert.equal(
    ago(before, now),
    new Date(before).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
    }),
  );
  // Early in the morning, last evening is still hours ago.
  const morning = new Date(2026, 10, 18, 1).getTime();
  assert.equal(ago(morning - 3 * hour, morning), '3h ago');
});

void it('uses local midnight across daylight saving changes', () => {
  const monday = new Date(2026, 2, 9, 12).getTime();
  const sunday = new Date(2026, 2, 8).getTime();
  assert.equal(ago(sunday, monday), 'Yesterday');
  assert.notEqual(ago(sunday - 1, monday), 'Yesterday');
});

void it('says when a task was last active, whatever its status', () => {
  const live = task({
    ...working,
    firstAt: now - 26 * hour,
    lastAt: now - minute,
  });
  assert.equal(lastActive(live, now), 'Last active 1m ago');
  const finished = task({ ...done, lastAt: now - 5 * minute });
  assert.equal(lastActive(finished, now), 'Last active 5m ago');
  const old = task({ ...done, lastAt: now - 25 * hour });
  assert.equal(lastActive(old, now), 'Last active yesterday');
});

void it('picks an agent icon family from a keyword anywhere in the declared name', () => {
  assert.equal(agentFamily('Claude Code'), 'claude');
  assert.equal(agentFamily('claude'), 'claude');
  assert.equal(agentFamily('ChatGPT Agent'), 'openai');
  assert.equal(agentFamily('codex-cli'), 'openai');
  assert.equal(agentFamily('Antigravity'), 'antigravity');
  assert.equal(agentFamily('Gemini CLI'), 'gemini');
  assert.equal(agentFamily('Grok'), 'grok');
  assert.equal(agentFamily('Unidentified'), null);
  assert.equal(agentFamily('Cursor'), null);
});

void it('separates server host identity from display names for icons, labels, and Home filters', () => {
  assert.equal(hostFamily('ChatGPT'), 'openai');
  assert.equal(hostFamily('Codex'), 'openai');
  assert.equal(hostFamily('Claude'), 'claude');
  assert.equal(hostFamily('Claude Code'), 'claude');
  assert.equal(hostFamily('Antigravity'), 'antigravity');
  assert.equal(hostFamily('Gemini'), 'gemini');

  assert.deepEqual(displayAgent('Fermat', 'Codex'), {
    name: 'Codex · Fermat',
    filter: 'Codex',
    family: 'openai',
  });
  assert.deepEqual(displayAgent('Codex', 'Codex'), {
    name: 'Codex',
    filter: 'Codex',
    family: 'openai',
  });
  assert.deepEqual(displayAgent('claude-code', 'Claude Code'), {
    name: 'Claude Code',
    filter: 'Claude Code',
    family: 'claude',
  });
  assert.deepEqual(displayAgent('Google Antigravity', 'Antigravity'), {
    name: 'Antigravity',
    filter: 'Antigravity',
    family: 'antigravity',
  });
  for (const [agent, host, expected] of [
    ['Antigravity Gemini', 'Antigravity', 'Antigravity Gemini'],
    ['Codex Research', 'Codex', 'Codex Research'],
    ['Claude  Code Research', 'Claude', 'Claude · Claude  Code Research'],
    ['Claude  Code Research', 'Claude Code', 'Claude Code Research'],
    ['Claude Code: Research', 'Claude', 'Claude · Claude Code: Research'],
    ['CodexLab', 'Codex', 'Codex · CodexLab'],
    ['codex Research', 'Codex', 'Codex Research'],
    ['Claude code', 'Claude', 'Claude · Claude code'],
    ['Claude Code', 'Claude', 'Claude · Claude Code'],
    ['Claude Code Research', 'Claude', 'Claude · Claude Code Research'],
    ['Claude Code Research', 'Claude Code', 'Claude Code Research'],
  ] as const) {
    assert.equal(displayAgent(agent, host).name, expected);
  }
  assert.deepEqual(displayAgent('Scout', 'Antigravity'), {
    name: 'Antigravity · Scout',
    filter: 'Antigravity',
    family: 'antigravity',
  });
  // Omitted agent ('Unidentified') collapses to the resolved host name.
  assert.deepEqual(displayAgent('Unidentified', 'Antigravity'), {
    name: 'Antigravity',
    filter: 'Antigravity',
    family: 'antigravity',
  });
  // Untrusted display names never override a server-resolved host, even within the same provider family.
  assert.deepEqual(displayAgent('Codex', 'ChatGPT'), {
    name: 'ChatGPT · Codex',
    filter: 'ChatGPT',
    family: 'openai',
  });
  assert.deepEqual(displayAgent('Antigravity', 'Gemini'), {
    name: 'Gemini · Antigravity',
    filter: 'Gemini',
    family: 'gemini',
  });
  // Server host wins over misleading keywords in the free-text display name.
  assert.deepEqual(displayAgent('Claude Helper', 'Codex'), {
    name: 'Codex · Claude Helper',
    filter: 'Codex',
    family: 'openai',
  });
  assert.deepEqual(displayAgent('Claude', 'ChatGPT'), {
    name: 'ChatGPT · Claude',
    filter: 'ChatGPT',
    family: 'openai',
  });
  assert.deepEqual(displayAgent(null, 'ChatGPT'), {
    name: 'ChatGPT',
    filter: 'ChatGPT',
    family: 'openai',
  });

  const fermat = task({ host: 'Codex', agent: 'Fermat' });
  const dalton = task({ host: 'Codex', agent: 'Dalton' });
  const claudeCode = task({ host: 'Claude Code', agent: 'Reviewer' });
  const antigravity = task({ host: 'Antigravity', agent: 'Researcher' });
  const legacy = task({ host: null, agent: 'Cursor' });
  const grouped = team([fermat, dalton, claudeCode, antigravity, legacy]);
  assert.deepEqual(agentOptions(grouped), [
    'Antigravity',
    'Claude Code',
    'Codex',
    'Cursor',
  ]);
  assert.deepEqual(
    ids(filterLeads(grouped.home, { status: 'all', agent: 'Codex' })).sort(),
    [fermat.id, dalton.id].sort(),
  );
  assert.deepEqual(
    ids(filterLeads(grouped.home, { status: 'all', agent: 'Antigravity' })),
    [antigravity.id],
  );
});

void it('numbers the main agent as Main (0) and sub-agents deterministically by creation order', () => {
  const root = task({ id: 'root-main', firstAt: now - 5000 });
  const late = worker(root, root, {
    id: 'sub-z',
    firstAt: now - 1000,
    createdRevision: 12,
  });
  const tieSecond = worker(root, root, {
    id: 'sub-b',
    firstAt: now - 3000,
    createdRevision: 5,
  });
  const tieFirst = worker(root, root, {
    id: 'sub-a',
    firstAt: now - 3000,
    createdRevision: 5,
  });
  const tieEarlierRev = worker(root, root, {
    id: 'sub-c',
    firstAt: now - 3000,
    createdRevision: 4,
  });

  const members = [late, tieSecond, root, tieFirst, tieEarlierRev].map((chat) =>
    member(chat),
  );
  const numbered = numberFamilyAgents(members);
  assert.deepEqual(
    numbered.map((entry) => ({
      id: entry.member.chat.id,
      index: entry.index,
      shortLabel: entry.shortLabel,
    })),
    [
      { id: 'root-main', index: 0, shortLabel: 'Main' },
      { id: 'sub-c', index: 1, shortLabel: 'Agent 1' },
      { id: 'sub-a', index: 2, shortLabel: 'Agent 2' },
      { id: 'sub-b', index: 3, shortLabel: 'Agent 3' },
      { id: 'sub-z', index: 4, shortLabel: 'Agent 4' },
    ],
  );
});

void it('maps main and sub-agent indices to deterministic color slots 0..8', () => {
  assert.equal(agentColorSlot(0), 0);
  assert.equal(agentColorSlot(-3), 0);
  assert.equal(agentColorSlot(Number.NaN), 0);
  assert.equal(agentColorSlot(Number.POSITIVE_INFINITY), 0);
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 16, 17].map(agentColorSlot),
    [1, 2, 3, 4, 5, 6, 7, 8, 1, 2, 8, 1],
  );
});
