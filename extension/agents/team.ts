// Presents each task's agent report and its separately observed browser steps.
// Home lists root tasks by status; workers are reached through their root.
import {
  agentHost,
  agentHostSchema,
  type AgentHost,
  type AgentIdentity,
  type MonitorChat,
} from '../../src/monitor/index.ts';
import { describeActivity } from '../agent-activity.ts';

export type AgentFamily =
  'openai' | 'claude' | 'antigravity' | 'gemini' | 'grok';

/** Display name, Home filter bucket, and brand icon family for a task. */
export interface AgentDisplay {
  /** Formatted label: "Host · Name", "Host", "Name", or "Unidentified". */
  readonly name: string;
  /** Home filter bucket: resolved host when known, else declared name or Unidentified. */
  readonly filter: string;
  /** Brand mark family: from resolved host first, else declared-name fallback. */
  readonly family: AgentFamily | null;
}

const hostFamilies: Readonly<Record<AgentHost, AgentFamily>> = {
  ChatGPT: 'openai',
  Codex: 'openai',
  Claude: 'claude',
  'Claude Code': 'claude',
  Antigravity: 'antigravity',
  Gemini: 'gemini',
};

export function hostFamily(host: AgentHost): AgentFamily {
  return hostFamilies[host];
}

// Legacy fallback for rows recorded before server host identity was stored.
const familyKeywords: readonly (readonly [string, AgentFamily])[] = [
  ['claude', 'claude'],
  ['chatgpt', 'openai'],
  ['codex', 'openai'],
  ['antigravity', 'antigravity'],
  ['gemini', 'gemini'],
  ['grok', 'grok'],
];

/** The product family a declared agent name mentions, used only when host is null. */
export function agentFamily(name: AgentIdentity): AgentFamily | null {
  const lower = name.toLowerCase();
  return (
    familyKeywords.find(([keyword]) => lower.includes(keyword))?.[1] ?? null
  );
}

export function displayAgent(
  agent: AgentIdentity | null,
  host: AgentHost | null = null,
): AgentDisplay {
  if (host !== null) {
    let name: string = host;
    if (
      agent !== null &&
      agent !== 'Unidentified' &&
      agentHost(agent) !== host
    ) {
      // Keep the verified host distinct if the name starts with another
      // provider's longer label (for example, Claude and Claude Code).
      const display = agent.trim().replace(/\s+/gu, ' ');
      const label = `${display.toLowerCase()} `;
      const repeatsHost =
        label.startsWith(`${host.toLowerCase()} `) &&
        !agentHostSchema.options.some(
          (other) =>
            other.length > host.length && label.startsWith(other.toLowerCase()),
        );
      name = repeatsHost
        ? host + display.slice(host.length)
        : `${host} · ${agent}`;
    }
    return { name, filter: host, family: hostFamily(host) };
  }
  const name = agent ?? 'Unidentified';
  return {
    name,
    filter: name,
    family: agent === null ? null : agentFamily(agent),
  };
}

/** A working task without a running request or recent activity is idle. */
export const idleAfterMs = 5 * 60_000;

/** What people see of a task, in Home's section order. */
export const taskStatuses = ['needs_help', 'live', 'idle'] as const;
export type TaskStatus = (typeof taskStatuses)[number];

export const statusLabels = {
  needs_help: 'Needs help',
  live: 'Live',
  idle: 'Idle',
} as const satisfies Record<TaskStatus, string>;

export interface Member {
  readonly chat: MonitorChat;
  readonly agent: AgentDisplay;
  readonly status: TaskStatus;
  /** Only a request for action from the user is shown with the status. */
  readonly helpRequest: string | null;
  /** Most recent observed activity, independent of the agent's report. */
  readonly now: string;
  /** Page shown by the latest screenshot. */
  readonly where: string;
}

/** How a placed worker relates to its immediate parent. */
export type Parent =
  | 'root'
  // Another worker shown in the same list, directly above in tree order.
  | 'shown'
  // A worker that exists but is not shown in this list or not loaded.
  | 'other'
  | 'deleted';

/** A loaded worker under its root, in tree order. */
export interface Placed {
  readonly member: Member;
  /** 1 for workers placed directly under the root. */
  readonly depth: number;
  readonly parent: Parent;
  /** The immediate parent's task when it is shown in the same list. */
  readonly parentTask: string | null;
}

/** One Home entry. */
export interface Lead {
  readonly member: Member;
  /** When the task last went live, or its last activity when first seen. */
  readonly liveAt: number;
}

export interface Team {
  /** Root tasks Home lists, unordered; homeEntries orders them. */
  readonly home: readonly Lead[];
  readonly archived: readonly Lead[];
  /** Every loaded task, including workers Home does not list. */
  readonly members: ReadonlyMap<string, Member>;
}

export type StatusFilter = 'all' | TaskStatus;

/** Home's filters, shared by the grid and the list. */
export interface HomeFilters {
  readonly status: StatusFilter;
  /** An agent's display name; null shows every agent. */
  readonly agent: string | null;
}

export type ListSort = 'newest' | 'oldest';

/** Who produced an observation in a root's combined activity. */
export interface Source {
  readonly label?: string;
  readonly name: string;
  readonly agent: AgentDisplay;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./u, '');
  } catch {
    return url;
  }
}

export function ago(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${String(minutes)}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${String(hours)}h ago`;
  const today = new Date(now);
  const yesterday = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() - 1,
  ).getTime();
  if (at >= yesterday) return 'Yesterday';
  return new Date(at).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

/** `ago` after other words, as in "Last active yesterday". */
function agoInSentence(at: number, now: number): string {
  const text = ago(at, now);
  return text === 'Yesterday' ? 'yesterday' : text;
}

/** When the task last checked in, as in "Last active 5m ago". */
export function lastActive(chat: MonitorChat, now: number): string {
  return `Last active ${agoInSentence(chat.lastAt, now)}`;
}

function observedActivity(chat: MonitorChat, now: number): string {
  const activity = chat.activity;
  if (activity === null)
    return chat.latestImage === null
      ? 'No steps observed'
      : `Last screenshot · ${describeActivity(chat.latestImage.operation)}`;
  const step = describeActivity(activity.operation);
  const seen = agoInSentence(activity.at, now);
  switch (activity.state) {
    case 'running':
      if ((chat.runningRequests ?? 0) > 1)
        return `${String(chat.runningRequests)} steps running · ${step}`;
      return `${activity.browser === null ? 'Step running' : 'Browser step running'} · ${step}`;
    case 'failed':
      return `Step failed ${seen} · ${step}`;
    case 'completed':
      return `Last seen ${seen} · ${step}`;
    case 'unknown':
      return `Step may not have finished · ${step} · Last seen ${seen}`;
  }
}

/**
 * The report alone decides: the Monitor stores a pending Stop as a stopped
 * report, so a working report (or none) always means the task is working.
 * Working is Live while a request runs or activity is recent, otherwise Idle.
 */
function statusOf(
  chat: MonitorChat,
  running: boolean,
  now: number,
): TaskStatus {
  const state = chat.report?.state ?? 'working';
  if (state === 'working')
    return running || now - chat.lastAt < idleAfterMs ? 'live' : 'idle';
  return state === 'needs_help' ? 'needs_help' : 'idle';
}

// Compare only presentation differences. Keep case, punctuation inside
// the sentence and the original text of anything we display.
function textKey(text: string): string {
  return text.trim().replace(/\s+/gu, ' ').replace(/\.$/u, '');
}

/** Keep a detail only when it adds something to the surrounding text. */
export function distinctText(
  text: string | null | undefined,
  ...shown: readonly (string | null | undefined)[]
): string | null {
  if (text === null || text === undefined) return null;
  const key = textKey(text);
  if (key === '' || shown.some((other) => textKey(other ?? '') === key))
    return null;
  return text;
}

/** A roster keeps every agent but prints each assignment once, including the heading. */
export function taskLabelIds(
  agents: readonly Member[],
  heading: string,
): ReadonlySet<string> {
  const seen = new Set([textKey(heading)]);
  const labels = new Set<string>();
  for (const { chat } of agents) {
    const key = textKey(chat.task);
    if (seen.has(key)) continue;
    seen.add(key);
    labels.add(chat.id);
  }
  return labels;
}

function memberOf(chat: MonitorChat, now: number): Member {
  const report = chat.report;
  const image = chat.latestImage;
  const running = chat.activity?.state === 'running';
  return {
    chat,
    agent: displayAgent(chat.agent, chat.host ?? null),
    status: statusOf(chat, running, now),
    helpRequest: report?.state === 'needs_help' ? report.note : null,
    now: observedActivity(chat, now),
    where: image === null ? '' : image.title || hostOf(image.url),
  };
}

/** The root that owns this worker generation, when it still exists. */
function rootOf(chat: MonitorChat): string | null {
  return chat.worker?.rootAvailable === true ? chat.worker.root : null;
}

function byCreation(a: Member, b: Member): number {
  return a.chat.firstAt - b.chat.firstAt || a.chat.id.localeCompare(b.chat.id);
}

/** Latest to go live first; ties put the newer task first. */
function byRecency(a: Lead, b: Lead): number {
  return b.liveAt - a.liveAt || byCreation(b.member, a.member);
}

/**
 * Orders workers depth-first under their immediate parents. A worker whose
 * parent is not in `workers` is placed directly under the root, marked so the
 * view can say why. Siblings keep their registration order so changing
 * activity never reorders them.
 */
function placeWorkers(
  root: string,
  workers: readonly Member[],
): readonly Placed[] {
  const shown = new Map(workers.map((member) => [member.chat.id, member]));
  const children = new Map<string, Member[]>();
  const top: { member: Member; parent: Parent }[] = [];
  for (const member of workers) {
    const worker = member.chat.worker;
    if (worker === undefined) continue;
    if (worker.parent === root && worker.parentAvailable) {
      top.push({ member, parent: 'root' });
      continue;
    }
    if (worker.parentAvailable && shown.has(worker.parent)) {
      const siblings = children.get(worker.parent) ?? [];
      siblings.push(member);
      children.set(worker.parent, siblings);
      continue;
    }
    top.push({ member, parent: worker.parentAvailable ? 'other' : 'deleted' });
  }
  top.sort((a, b) => byCreation(a.member, b.member));
  const placed: Placed[] = [];
  const visited = new Set<string>();
  function visit(
    member: Member,
    depth: number,
    parent: Parent,
    parentTask: string | null,
  ): void {
    if (visited.has(member.chat.id)) return;
    visited.add(member.chat.id);
    placed.push({ member, depth, parent, parentTask });
    for (const child of (children.get(member.chat.id) ?? []).sort(byCreation))
      visit(child, depth + 1, 'shown', member.chat.task);
  }
  for (const entry of top) visit(entry.member, 1, entry.parent, null);
  return placed;
}

/**
 * Builds Home's lists, ordered by when each task last went live. Given the
 * previous team, only going live moves a task up, so tasks never reshuffle
 * as they take steps, finish or ask for help. Tasks seen for the first time
 * are placed by their last activity.
 */
export function buildTeam(
  chats: ReadonlyMap<string, MonitorChat>,
  now: number,
  previous?: Team,
): Team {
  const members = new Map<string, Member>();
  for (const chat of chats.values()) members.set(chat.id, memberOf(chat, now));
  const prior = new Map<string, Lead>();
  if (previous !== undefined)
    for (const lead of [...previous.home, ...previous.archived])
      prior.set(lead.member.chat.id, lead);
  const home: Lead[] = [];
  const archived: Lead[] = [];
  for (const member of members.values()) {
    const { chat } = member;
    // A worker is reached through its root; it stands alone once that is gone.
    if (rootOf(chat) !== null) continue;
    const before = prior.get(chat.id);
    let liveAt = chat.lastAt;
    if (before?.member.chat.createdRevision === chat.createdRevision)
      liveAt =
        member.status === 'live' && before.member.status !== 'live'
          ? Math.max(now, chat.lastAt)
          : before.liveAt;
    (chat.hidden ? archived : home).push({ member, liveAt });
  }
  return { home, archived, members };
}

export function filterLeads(
  leads: readonly Lead[],
  filters: HomeFilters,
): readonly Lead[] {
  return leads.filter(
    ({ member }) =>
      (filters.agent === null || member.agent.filter === filters.agent) &&
      (filters.status === 'all' || member.status === filters.status),
  );
}

/** Pinned first, then latest to go live; oldest reverses only that order. */
export function listOrder(
  leads: readonly Lead[],
  sort: ListSort,
): readonly Lead[] {
  return leads.toSorted(
    (a, b) =>
      Number(b.member.chat.pinned) - Number(a.member.chat.pinned) ||
      (sort === 'newest' ? byRecency(a, b) : byRecency(b, a)),
  );
}

/** Home's filtered tasks in the order one layout shows them. */
export interface HomeEntries {
  /** Tasks that are not archived. */
  readonly shown: readonly Lead[];
  readonly archived: readonly Lead[];
}

/** The grid splits `shown` into status sections; the list sorts it. */
export function homeEntries(
  team: Team,
  filters: HomeFilters,
  layout: 'grid' | 'list',
  sort: ListSort,
): HomeEntries {
  const order = layout === 'grid' ? 'newest' : sort;
  return {
    shown: listOrder(filterLeads(team.home, filters), order),
    archived: listOrder(filterLeads(team.archived, filters), order),
  };
}

/** The host or legacy agent filter buckets on Home's tasks. */
export function agentOptions(team: Team): readonly string[] {
  const names = new Set(
    [...team.home, ...team.archived].map((lead) => lead.member.agent.filter),
  );
  return [...names].sort((a, b) => a.localeCompare(b));
}

/**
 * A root's loaded workers for the inline roster, or null for a task without
 * workers. Totals come from the root's own count, never from loaded rows.
 */
export function familyOf(team: Team, root: Member): readonly Placed[] | null {
  const count = root.chat.workerCount ?? 0;
  if (root.chat.worker !== undefined || count === 0) return null;
  const workers = [...team.members.values()].filter(
    (member) => rootOf(member.chat) === root.chat.id,
  );
  return placeWorkers(root.chat.id, workers);
}

/** Whether the agent is a task's main agent, not one another agent started. */
export function isMainAgent(member: Member): boolean {
  return member.chat.worker === undefined;
}

/** Registration numbers survive paging, changes in sort order and deletions. */
export function agentLabel(member: Member): string {
  if (isMainAgent(member)) return member.agent.name;
  return workerLabel(member.chat, member.agent.name);
}

function workerLabel(
  { createdRevision, id }: MonitorChat,
  text: string,
): string {
  // Older rows can predate the creation revision.
  const registration =
    createdRevision === 0 ? id.slice(0, 6) : String(createdRevision);
  return `#${registration} · ${text}`;
}

/** A registration can exist without any retained browser request or image. */
export function noStepsRecorded(member: Member): boolean {
  const { chat } = member;
  return (
    !isMainAgent(member) &&
    chat.activity === null &&
    chat.latestImage === null &&
    chat.issue === null &&
    (chat.runningRequests ?? 0) === 0
  );
}

export interface TaskAgents {
  /** The main agent, then its loaded sub agents in the order they started. */
  readonly agents: readonly Member[];
  /** How many of the listed agents are live. */
  readonly running: number;
  /** The main agent and every sub agent, listed here or not. */
  readonly total: number;
}

/**
 * The agents working on a task, or null for a task without sub agents. The
 * main agent's status is the task's own: it is working while its sub agents
 * are.
 */
export function taskAgents(team: Team, root: Member): TaskAgents | null {
  const workers = familyOf(team, root);
  if (workers === null) return null;
  const agents = [root, ...workers.map(({ member }) => member)];
  return {
    agents,
    running: agents.filter((member) => member.status === 'live').length,
    total: (root.chat.workerCount ?? 0) + 1,
  };
}

/** Attributes a stream in a root's combined activity to the agent behind it. */
export function sourceOf(
  root: MonitorChat,
  thread: string,
  chats: ReadonlyMap<string, MonitorChat>,
): Source {
  if (thread === root.id)
    return {
      name: 'Main agent',
      agent: displayAgent(root.agent, root.host ?? null),
    };
  const worker = chats.get(thread);
  if (worker !== undefined && rootOf(worker) === root.id) {
    const agent = displayAgent(worker.agent, worker.host ?? null);
    const label = distinctText(worker.task, root.task) ?? agent.name;
    return { name: workerLabel(worker, label), label, agent };
  }
  return { name: 'A worker not loaded here', agent: displayAgent(null, null) };
}

/** The latest screenshot's source, for roots whose workers also browse. */
export function imageSource(
  chat: MonitorChat,
  chats: ReadonlyMap<string, MonitorChat>,
): Source | null {
  if ((chat.workerCount ?? 0) === 0 || chat.latestImage === null) return null;
  return sourceOf(chat, chat.latestImage.thread, chats);
}

/** The root's current step, named with the stream that is taking it. */
export function familyNow(
  member: Member,
  chats: ReadonlyMap<string, MonitorChat>,
): string {
  const thread = member.chat.activityThread;
  if ((member.chat.workerCount ?? 0) === 0 || thread === undefined)
    return member.now;
  return `${member.now} · ${sourceOf(member.chat, thread, chats).name}`;
}

/** What a Home entry did last and where, for its description and tooltip. */
export function leadActivity(
  member: Member,
  chats: ReadonlyMap<string, MonitorChat>,
): string {
  const source = imageSource(member.chat, chats);
  return [
    familyNow(member, chats),
    distinctText(member.where, member.chat.task, source?.label ?? source?.name),
    source === null ||
    member.chat.activityThread === member.chat.latestImage?.thread
      ? ''
      : `Latest screenshot from ${source.name}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Plain words for where a worker sits, for labels and tooltips. */
export function parentNote(placed: Placed): string | null {
  switch (placed.parent) {
    case 'root':
      return null;
    case 'shown':
      return `Started by ${placed.parentTask ?? 'another worker'}`;
    case 'other':
      return 'Started by another worker';
    case 'deleted':
      return 'The worker that started it was deleted';
  }
}

export interface NumberedAgent {
  readonly member: Member;
  /** 0 for Main agent, 1..N for sub-agents. */
  readonly index: number;
  readonly shortLabel: string;
}

function compareIds(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareSubAgents(a: Member, b: Member): number {
  return (
    a.chat.firstAt - b.chat.firstAt ||
    a.chat.createdRevision - b.chat.createdRevision ||
    compareIds(a.chat.id, b.chat.id)
  );
}

/** Assigns stable display indices: 0 ("Main") for the main agent, 1..N ("Agent N") for sub-agents. */
export function numberFamilyAgents(
  agents: readonly Member[],
): readonly NumberedAgent[] {
  const mains: Member[] = [];
  const subs: Member[] = [];
  for (const member of agents) {
    if (isMainAgent(member)) mains.push(member);
    else subs.push(member);
  }
  subs.sort(compareSubAgents);
  const result: NumberedAgent[] = mains.map((member) => ({
    member,
    index: 0,
    shortLabel: 'Main',
  }));
  let subIndex = 0;
  for (const member of subs) {
    subIndex += 1;
    result.push({
      member,
      index: subIndex,
      shortLabel: `Agent ${String(subIndex)}`,
    });
  }
  return result;
}

const subAgentColorCount = 8;

/**
 * Deterministic color slot in 0..8: 0 for the Main agent, 1..8 for sub-agents.
 */
export function agentColorSlot(index: number): number {
  if (!Number.isFinite(index) || index <= 0) return 0;
  return ((Math.floor(index) - 1) % subAgentColorCount) + 1;
}
