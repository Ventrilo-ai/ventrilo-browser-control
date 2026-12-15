// Capture-paths eval service worker. It replaces the product worker in a
// separate eval build and exposes Capture's tool functions directly, so the
// runner can drive see_page, find_text, write_fields, click_sequence, press_key,
// upload_file, scroll and the monitor's capture on foreground and background tabs
// without the MCP bridge. Tabs are opened, inspected and screenshotted through
// extension APIs only: nothing attaches a debugger to a page, which would keep
// it visible.
import {
  captureMonitorObservation,
  clickSequence,
  findText,
  initializeBackgroundMedia,
  initializeSnapshotResources,
  inspectVideo,
  loadMediaWhileHidden,
  pressKey,
  sampleVideo,
  scroll,
  seekVideo,
  seePage,
  uploadFile,
  writeFields,
} from '../../../extension/dom-capture/index.ts';
import { useAccountPageExclusions } from '../../../extension/page-privacy.ts';
import { viewState } from '../../fidelity/view-state.ts';
import type { Inspection } from '../contract.ts';

async function open(url: string, active: boolean): Promise<number> {
  const tab = await chrome.tabs.create({ url, active });
  const id = tab.id;
  if (id === undefined) throw new Error('The new tab has no ID.');
  // As open_link does for the background tabs it opens.
  if (!active) loadMediaWhileHidden(id);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const current = await chrome.tabs.get(id);
    if (
      current.status === 'complete' &&
      current.url?.startsWith('http') === true
    )
      return id;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  await chrome.tabs.remove(id);
  throw new Error(`${url} did not finish loading within 30 seconds.`);
}

async function activate(tab: number): Promise<number> {
  const current = await chrome.tabs.update(tab, { active: true });
  if (current?.windowId !== undefined)
    await chrome.windows.update(current.windowId, { focused: true });
  return tab;
}

// Resizes the tab's window until the tab's viewport is `height` tall: a tab
// that was never shown has a different viewport from the one it gets when
// shown, and the reference screenshot must lay out like the capture.
async function fitHeight(tab: number, height: number): Promise<number> {
  let inner = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab },
      func: () => innerHeight,
    });
    inner = result?.result ?? 0;
    if (inner === height) break;
    const current = await chrome.tabs.get(tab);
    const window = await chrome.windows.get(current.windowId);
    await chrome.windows.update(current.windowId, {
      height: (window.height ?? 0) + height - inner,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return inner;
}

async function resetWindows(height: number): Promise<number> {
  let resized = 0;
  for (const window of await chrome.windows.getAll())
    if (window.id !== undefined && window.height !== height) {
      await chrome.windows.update(window.id, { height });
      resized++;
    }
  return resized;
}

async function screenshot(tab: number): Promise<string> {
  const current = await chrome.tabs.get(tab);
  if (!current.active)
    throw new Error('Only the active tab can be screenshotted.');
  const url = await chrome.tabs.captureVisibleTab(current.windowId, {
    format: 'png',
  });
  return url.slice(url.indexOf(',') + 1);
}

async function inspect(
  tab: number,
  selectors: readonly string[],
): Promise<Inspection> {
  const [page] = await chrome.scripting.executeScript({
    target: { tabId: tab },
    world: 'MAIN',
    args: [selectors],
    func: (wanted: readonly string[]) => {
      // Before any layout read here: a read in the page's world resolves its
      // pending styles, and so would itself add refusals.
      const recorded: unknown = Reflect.get(window, 'fixtureRefused');
      const refused = Array.isArray(recorded)
        ? recorded.filter((path): path is string => typeof path === 'string')
        : [];
      const rects: Record<
        string,
        { x: number; y: number; width: number; height: number }
      > = {};
      for (const selector of wanted) {
        const rect = document.querySelector(selector)?.getBoundingClientRect();
        if (rect !== undefined && rect.width > 0 && rect.height > 0)
          rects[selector] = {
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
          };
      }
      const loaded: Record<string, boolean> = {};
      for (const image of Array.from(document.images)) {
        const rect = image.getBoundingClientRect();
        if (
          rect.bottom > 0 &&
          rect.top < innerHeight &&
          rect.width > 1 &&
          rect.height > 1
        )
          loaded[
            image.id ||
              image.currentSrc.slice(0, 80) ||
              String(Object.keys(loaded).length)
          ] = image.complete && image.naturalWidth > 1;
      }
      const complete: Record<string, boolean> = {};
      for (const image of Array.from(document.images))
        if (image.id) complete[image.id] = image.complete;
      const field = (id: string): string | null => {
        const element = document.getElementById(id);
        return element instanceof HTMLInputElement ? element.value : null;
      };
      return {
        hidden: document.hidden,
        rects,
        loaded,
        complete,
        refused,
        values: [field('name'), field('city')],
        status: document.getElementById('status')?.textContent ?? null,
      };
    },
  });
  const [view] = await chrome.scripting.executeScript({
    target: { tabId: tab },
    world: 'MAIN',
    func: viewState,
  });
  if (view?.result === undefined || page?.result === undefined)
    throw new Error('The page inspection returned nothing.');
  return { ...page.result, ...view.result };
}

async function notify(tab: number, type: string): Promise<number> {
  await chrome.scripting.executeScript({
    target: { tabId: tab },
    world: 'MAIN',
    args: [type],
    func: (name: string) => {
      document.dispatchEvent(new Event(name));
    },
  });
  return tab;
}

async function close(tab: number): Promise<number> {
  await chrome.tabs.remove(tab);
  return tab;
}

void initializeSnapshotResources();
// The product worker learns its account's page exclusions when it connects,
// and plays nothing in background tabs before. This worker has no account:
// nothing is excluded.
useAccountPageExclusions('capture-paths-eval', 'capture-paths-eval', {
  revision: 0,
  exclusions: { domains: [], pages: [] },
});
initializeBackgroundMedia();
type EvalPageResult =
  | { readonly mode: 'image'; readonly view: string; readonly png: string }
  | { readonly mode: 'text' };

function requireImagePage(page: EvalPageResult): {
  view: string;
  png: string;
} {
  if (page.mode !== 'image')
    throw new Error('Expected an image capture in capture-paths eval.');
  return { view: page.view, png: page.png };
}

function requireImageBatch(
  result:
    | { readonly state: 'complete'; readonly page: EvalPageResult }
    | {
        readonly state: 'stopped';
        readonly page: EvalPageResult | null;
        readonly error: string;
      },
):
  | { state: 'complete'; page: { view: string; png: string } }
  | {
      state: 'stopped';
      page: { view: string; png: string } | null;
      error: string;
    } {
  return result.state === 'complete'
    ? { state: 'complete', page: requireImagePage(result.page) }
    : {
        state: 'stopped',
        page: result.page === null ? null : requireImagePage(result.page),
        error: result.error,
      };
}

globalThis.ventriloPaths = {
  open,
  activate,
  fitHeight,
  resetWindows,
  screenshot,
  inspect,
  close,
  notify,
  seePage,
  findText,
  writeFields: async (input) => requireImageBatch(await writeFields(input)),
  clickSequence: async (input) => requireImageBatch(await clickSequence(input)),
  pressKey: async (input) => requireImagePage(await pressKey(input)),
  uploadFile,
  scroll,
  seekVideo,
  inspectVideo,
  sampleVideo,
  monitor: captureMonitorObservation,
};
