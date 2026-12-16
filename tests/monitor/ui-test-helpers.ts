import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';
import type {
  MonitorBrowser,
  MonitorChat,
  MonitorSnapshot,
} from '../../src/monitor/index.ts';
import type {
  MonitorState,
  MonitorStore,
} from '../../extension/agents/state.ts';

/** Load Monitor TSX modules in Node using esbuild + a static `react-dom` stub. */
export async function withMonitorTsxHooks<T>(
  load: () => Promise<T>,
): Promise<T> {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react-dom')
        return {
          shortCircuit: true,
          url: 'data:text/javascript,export const createPortal = (node) => node; export const flushSync = (fn) => fn();',
        };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.startsWith('file:') && url.endsWith('.tsx')) {
        const source = readFileSync(fileURLToPath(url), 'utf8');
        const { code } = transformSync(source, {
          loader: 'tsx',
          jsx: 'automatic',
          format: 'esm',
          sourcefile: fileURLToPath(url),
        });
        return { format: 'module', shortCircuit: true, source: code };
      }
      return nextLoad(url, context);
    },
  });
  try {
    return await load();
  } finally {
    hooks.deregister();
  }
}

export function createStaticMonitorStore(state: MonitorState): MonitorStore {
  const unused = (): never => {
    throw new Error('Unexpected store mutation in static render test.');
  };
  return {
    subscribe: () => () => undefined,
    get: () => state,
    reconnect: unused,
    openLinked: unused,
    archive: unused,
    pin: unused,
    changeActivityControl: unused,
    renameBrowser: unused,
    removeBrowser: unused,
    checkBrowserRemoved: unused,
    readBrowser: unused,
    editPageExclusions: unused,
    readUsageAnalytics: unused,
    saveUsageAnalytics: unused,
    readConnectedApps: unused,
    revokeConnectedApp: unused,
    deleteChat: unused,
    browserFiles: unused,
    linkChat: unused,
    loadOlder: unused,
    deleteBrowserData: unused,
    calls: unused,
    history: unused,
    refresh: unused,
    dismissError: unused,
    dispose: unused,
  };
}

export function createMonitorState(
  browsers: readonly MonitorBrowser[],
  chats: readonly MonitorChat[] = [],
  connection: MonitorState['connection'] = 'online',
  snapshotFresh = connection === 'online',
  generation?: string,
): MonitorState {
  const snapshot: MonitorSnapshot = {
    ...(generation === undefined ? {} : { generation }),
    browsers: [...browsers],
    chats: [...chats],
    before: null,
    tasksEpoch: 1,
    usage: { chats: chats.length, images: 0, bytes: 0 },
  };
  return {
    connection,
    online: connection === 'online',
    status:
      connection === 'online' ? 'Monitor connected' : 'Monitor disconnected',
    snapshot,
    snapshotFresh,
    chats: new Map(chats.map((chat) => [chat.id, chat])),
    older: null,
    loadingOlder: false,
    error: null,
    ended: null,
    linked: null,
  };
}
