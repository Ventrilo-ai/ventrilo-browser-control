import { z } from 'zod';
import { chatKeySchema } from '../src/monitor/index.ts';

const ledgerKey = 'agent-tab-groups-v1';
const groupBudget = 128;
const pendingBudget = 4096;
const groupSchema = z.strictObject({
  id: z.int().nonnegative(),
  window: z.int().nonnegative(),
});
const ledgerSchema = z.array(groupSchema).max(groupBudget);
interface Group {
  id: number;
  window: number;
}
interface Run {
  label: string;
  pending: number;
  groups: Map<number, Group>;
}
const runs = new Map<string, Run>();
let tail: Promise<void> = Promise.resolve();
let ready: Promise<void> | undefined;
let groupingBlocked = false;
const operationMs = 8000;
function report(message: string, cause: unknown): void {
  console.error(new Error(message, { cause }));
}
function withinBudget(until: number): void {
  if (Date.now() >= until)
    throw new Error(
      'Agent group operation exceeded its eight-second budget; a dispatched Chrome operation may still finish.',
    );
}
async function beforeDeadline<T>(
  operation: Promise<T>,
  until: number,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => {
            groupingBlocked = true;
            reject(
              new Error(
                'Agent group operation timed out. Its outcome may be unknown; new grouping is stopped and nothing was replayed.',
              ),
            );
          },
          Math.max(0, until - Date.now()),
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
function queued(operation: (until: number) => Promise<void>): Promise<void> {
  const until = Date.now() + operationMs;
  const task = tail.then(async () => {
    if (ready === undefined)
      throw new Error('Session tab groups have not initialized.');
    await ready;
    withinBudget(until);
    await operation(until);
  });
  tail = task.then(
    () => undefined,
    () => undefined,
  );
  // Keep the underlying operation's queue position after timeout, so cleanup
  // cannot pass an uncertain group call and then be undone by its late effect.
  return beforeDeadline(task, until);
}
async function save(): Promise<void> {
  const groups = [...runs.values()].flatMap((run) => [...run.groups.values()]);
  try {
    await chrome.storage.session.set({
      [ledgerKey]: ledgerSchema.parse(groups),
    });
  } catch (cause) {
    groupingBlocked = true;
    throw new Error(
      'Session group ownership could not be saved. New grouping is stopped.',
      { cause },
    );
  }
}
async function release(group: Group, until: number): Promise<void> {
  withinBudget(until);
  const live = await chrome.tabs.query({
    groupId: group.id,
  });
  const members = live.map((tab) => {
    if (tab.id === undefined)
      throw new Error(
        'An agent group member has no tab identity; cleanup cannot be confirmed.',
      );
    return tab.id;
  });
  withinBudget(until);
  const [first, ...rest] = members;
  if (first !== undefined) await chrome.tabs.ungroup([first, ...rest]);
}
export function initializeAgentTabGroups(): void {
  if (ready !== undefined)
    throw new Error('Session tab groups are already initialized.');
  const until = Date.now() + operationMs;
  ready = beforeDeadline(
    (async () => {
      const stored: unknown = (await chrome.storage.session.get(ledgerKey))[
        ledgerKey
      ];
      if (stored === undefined) return;
      for (const record of ledgerSchema.parse(stored))
        await release(record, until);
      withinBudget(until);
      await chrome.storage.session.remove(ledgerKey);
    })(),
    until,
  );
  void ready.catch((cause: unknown) => {
    report('Previous agent groups could not be retired.', cause);
  });
  chrome.tabGroups.onRemoved.addListener((removed) => {
    void queued(async () => {
      for (const run of runs.values())
        for (const [window, group] of run.groups)
          if (group.id === removed.id) run.groups.delete(window);
      await save();
    }).catch((cause: unknown) => {
      report('Closed agent group ownership could not be released.', cause);
    });
  });
}

function admitted(thread: string, label?: string): Run {
  chatKeySchema.parse(thread);
  const existing = runs.get(thread);
  if (existing !== undefined) return existing;
  if (runs.size >= 256)
    throw new Error('Activity groups reached their 256-task ownership budget.');
  const run: Run = {
    label: label ?? `Ventrilo · ${thread.slice(0, 8)}`,
    pending: 0,
    groups: new Map(),
  };
  runs.set(thread, run);
  return run;
}
async function groupTab(run: Run, tab: number, until: number): Promise<void> {
  if (groupingBlocked)
    throw new Error('Session group ownership is unavailable.');
  withinBudget(until);
  const created = await chrome.tabs.get(tab);
  withinBudget(until);
  if (created.incognito)
    throw new Error('An agent group cannot adopt an incognito tab.');
  const previous = run.groups.get(created.windowId);
  if (
    previous === undefined &&
    [...runs.values()].reduce((count, item) => count + item.groups.size, 0) >=
      groupBudget
  )
    throw new Error('Agent groups reached their 128-group ownership budget.');
  if (previous !== undefined) {
    const live = await chrome.tabGroups.get(previous.id);
    withinBudget(until);
    if (live.windowId !== created.windowId)
      throw new Error(
        'The agent group moved to another window; the new tab was left in its original window.',
      );
  }
  const id = await chrome.tabs.group({
    tabIds: tab,
    ...(previous === undefined
      ? { createProperties: { windowId: created.windowId } }
      : { groupId: previous.id }),
  });
  // Journal every applied effect, including one that finishes after timeout.
  const group = previous ?? {
    id,
    window: created.windowId,
  };
  run.groups.set(created.windowId, group);
  await save();
  withinBudget(until);
  await chrome.tabGroups.update(id, {
    title: run.label,
    color: 'blue',
  });
}
function reportTabFailure(tab: number, cause: unknown): void {
  report(
    `Tab ${String(tab)} opened, but its agent group could not be maintained.`,
    cause,
  );
}
export async function preferredAgentWindow(
  thread: string,
): Promise<number | undefined> {
  const run = runs.get(thread);
  if (run === undefined || run.groups.size === 0) return undefined;
  for (const group of [...run.groups.values()].toReversed()) {
    try {
      const live = await chrome.tabGroups.get(group.id);
      const win = await chrome.windows.get(live.windowId);
      if (!win.incognito && win.type === 'normal' && win.id !== undefined)
        return live.windowId;
    } catch {
      // Closed or missing group/window; fall back to earlier group or default window.
    }
  }
  return undefined;
}
// The callback retains the exact admitted run even when an opening finishes late.
export function agentCreatedTab(
  thread: string | undefined,
  label?: string,
): (tab: number) => void {
  if (thread === undefined) return () => undefined;
  let run: Run;
  try {
    run = admitted(thread, label);
  } catch (cause) {
    return (tab) => {
      reportTabFailure(tab, cause);
    };
  }
  return (tab) => {
    if (!Number.isSafeInteger(tab) || tab < 0) {
      reportTabFailure(tab, new Error('The created tab identity is invalid.'));
      return;
    }
    if (groupingBlocked || run.pending >= pendingBudget) {
      reportTabFailure(
        tab,
        new Error(
          'Chat grouping is unavailable or its pending-tab budget is full.',
        ),
      );
      return;
    }
    run.pending++;
    void queued((until) => groupTab(run, tab, until))
      .finally(() => {
        run.pending--;
      })
      .catch((cause: unknown) => {
        reportTabFailure(tab, cause);
      });
  };
}
