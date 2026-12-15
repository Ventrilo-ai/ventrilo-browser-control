import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';

import { fakeDocumentGlobal } from './page-functions.ts';

import {
  initializeBackgroundMedia,
  loadMediaWhileHidden,
} from '../../extension/dom-capture/background-media.ts';
import {
  clearAccountPageExclusions,
  protectHostedAccountControls,
  useAccountPageExclusions,
} from '../../extension/page-privacy.ts';

const extension = 'ventrilo-extension';
const ours = { muted: true, reason: 'extension', extensionId: extension };

interface Tab {
  readonly id: number;
  active: boolean;
  // The top document's address.
  url?: string;
  mutedInfo?: { muted: boolean; reason?: string; extensionId?: string };
}
interface Committed {
  readonly tabId: number;
  readonly frameId: number;
  readonly documentId: string;
  readonly url: string;
  readonly documentLifecycle: string;
}

// Lets the module's promise chains run.
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn++)
    await new Promise((resolve) => setImmediate(resolve));
}

// The account's page exclusions, as the connected worker knows them.
function knowExclusions(domains: string[] = []): void {
  useAccountPageExclusions('account', 'generation', {
    revision: 0,
    exclusions: { domains, pages: [] },
  });
}

/**
 * A Chrome whose worker has just started: the module holds no state of its
 * own. The account's exclusions are known and empty unless a test says
 * otherwise.
 */
function startWorker(
  context: TestContext,
  tabs: Tab[],
  options: {
    readonly frames?: readonly Omit<Committed, 'tabId'>[];
    readonly refuseMute?: boolean;
  } = {},
) {
  knowExclusions();
  const committed: ((event: Committed) => void)[] = [];
  const activated: ((event: { tabId: number }) => void)[] = [];
  const played: { tab: number; document: string }[] = [];
  const injected: (() => unknown)[] = [];
  const find = (id: number): Tab => {
    const tab = tabs.find((candidate) => candidate.id === id);
    if (tab === undefined) throw new Error(`No tab with id: ${String(id)}.`);
    return tab;
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  context.after(() => {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'chrome');
    else Object.defineProperty(globalThis, 'chrome', previous);
  });
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: {
      runtime: { id: extension },
      tabs: {
        get: (id: number) => Promise.resolve().then(() => find(id)),
        update: (id: number, change: { muted: boolean }) =>
          Promise.resolve().then(() => {
            const tab = find(id);
            if (options.refuseMute !== true)
              tab.mutedInfo = { ...ours, muted: change.muted };
            return tab;
          }),
        query: (filter: { active: boolean; muted: boolean }) =>
          Promise.resolve(
            tabs.filter(
              (tab) =>
                tab.active === filter.active &&
                (tab.mutedInfo?.muted === true) === filter.muted,
            ),
          ),
        onActivated: {
          addListener: (listener: (event: { tabId: number }) => void) =>
            activated.push(listener),
        },
      },
      webNavigation: {
        onCommitted: {
          addListener: (listener: (event: Committed) => void) =>
            committed.push(listener),
        },
        getAllFrames: () => Promise.resolve(options.frames ?? []),
      },
      scripting: {
        executeScript: (injection: {
          target: { tabId: number; documentIds: string[] };
          func: () => unknown;
        }) => {
          injected.push(injection.func);
          for (const document of injection.target.documentIds)
            played.push({ tab: injection.target.tabId, document });
          return Promise.resolve([{ result: 'played' }]);
        },
      },
    },
  });
  initializeBackgroundMedia();
  return {
    played,
    injected,
    // A top document unless a frame is named.
    commit: (
      tabId: number,
      documentId: string,
      url: string,
      frameId = 0,
    ): void => {
      for (const listener of committed)
        listener({
          tabId,
          frameId,
          documentId,
          url,
          documentLifecycle: 'active',
        });
    },
    activate: (tabId: number): void => {
      find(tabId).active = true;
      for (const listener of activated) listener({ tabId });
    },
  };
}

void it('mutes a task tab and plays in each document it loads until the tab is shown', async (context) => {
  const tab: Tab = { id: 5, active: false };
  const chrome = startWorker(context, [tab, { id: 9, active: false }], {
    frames: [
      {
        frameId: 0,
        documentId: 'first',
        url: 'https://page.example/',
        documentLifecycle: 'active',
      },
      {
        frameId: 7,
        documentId: 'prerendered',
        url: 'https://page.example/next',
        documentLifecycle: 'prerender',
      },
      {
        frameId: 3,
        documentId: 'blank-frame',
        url: 'about:blank',
        documentLifecycle: 'active',
      },
    ],
  });
  loadMediaWhileHidden(5);
  await settle();
  assert.deepEqual(tab.mutedInfo, ours);
  assert.deepEqual(chrome.played, [{ tab: 5, document: 'first' }]);

  chrome.commit(5, 'second', 'https://page.example/watch');
  chrome.commit(5, 'frame', 'https://player.example/embed');
  chrome.commit(9, 'other-tab', 'https://page.example/');
  chrome.commit(5, 'blank', 'about:blank');
  chrome.commit(-1, 'no-tab', 'https://page.example/');
  await settle();
  assert.deepEqual(chrome.played.slice(1), [
    { tab: 5, document: 'second' },
    { tab: 5, document: 'frame' },
  ]);

  chrome.activate(5);
  await settle();
  assert.equal(tab.mutedInfo.muted, false);
  chrome.commit(5, 'after-shown', 'https://page.example/later');
  await settle();
  assert.equal(chrome.played.length, 3);
});

void it('leaves a tab to the person who changes its mute', async (context) => {
  const kept: Tab = { id: 5, active: false };
  const unmuted: Tab = { id: 6, active: false };
  const chrome = startWorker(context, [kept, unmuted]);
  loadMediaWhileHidden(5);
  loadMediaWhileHidden(6);
  await settle();
  kept.mutedInfo = { muted: true, reason: 'user' };
  unmuted.mutedInfo = { muted: false, reason: 'user' };
  chrome.commit(5, 'kept', 'https://page.example/');
  chrome.commit(6, 'unmuted', 'https://page.example/');
  chrome.activate(5);
  await settle();
  assert.deepEqual(chrome.played, []);
  assert.deepEqual(kept.mutedInfo, { muted: true, reason: 'user' });
});

void it('plays nothing in a tab Chrome did not mute', async (context) => {
  const errors = context.mock.method(console, 'error', () => undefined);
  const chrome = startWorker(context, [{ id: 5, active: false }], {
    refuseMute: true,
    frames: [
      {
        frameId: 0,
        documentId: 'first',
        url: 'https://page.example/',
        documentLifecycle: 'active',
      },
    ],
  });
  loadMediaWhileHidden(5);
  await settle();
  chrome.commit(5, 'second', 'https://page.example/watch');
  await settle();
  assert.deepEqual(chrome.played, []);
  assert.equal(errors.mock.callCount(), 1);
});

void it('leaves a tab that opened in front unmuted', async (context) => {
  const tab: Tab = { id: 5, active: true };
  const chrome = startWorker(context, [tab], {
    frames: [
      {
        frameId: 0,
        documentId: 'first',
        url: 'https://page.example/',
        documentLifecycle: 'active',
      },
    ],
  });
  loadMediaWhileHidden(5);
  await settle();
  assert.equal(tab.mutedInfo?.muted, false);
  assert.deepEqual(chrome.played, []);
});

void it('plays nothing in an excluded page, its frames or an excluded frame', async (context) => {
  protectHostedAccountControls('https://settings.example');
  const excludedTop: Tab = {
    id: 5,
    active: false,
    url: 'https://private.example/inbox',
  };
  const allowedTop: Tab = {
    id: 6,
    active: false,
    url: 'https://page.example/',
  };
  const chrome = startWorker(context, [excludedTop, allowedTop], {
    frames: [
      {
        frameId: 0,
        documentId: 'private-top',
        url: 'https://private.example/inbox',
        documentLifecycle: 'active',
      },
      {
        frameId: 4,
        documentId: 'frame-there-already',
        url: 'https://player.example/embed',
        documentLifecycle: 'active',
      },
    ],
  });
  knowExclusions(['private.example']);
  loadMediaWhileHidden(5);
  loadMediaWhileHidden(6);
  await settle();
  chrome.commit(5, 'private', 'https://private.example/inbox');
  chrome.commit(5, 'frame-in-private', 'https://player.example/embed', 4);
  chrome.commit(6, 'private-frame', 'https://private.example/widget', 4);
  chrome.commit(6, 'monitor', 'https://settings.example/monitor/');
  chrome.commit(6, 'frame', 'https://player.example/embed', 4);
  await settle();
  assert.deepEqual(chrome.played, [{ tab: 6, document: 'frame' }]);
});

void it('plays nothing until the account’s page exclusions are known', async (context) => {
  const tab: Tab = { id: 5, active: false, mutedInfo: { ...ours } };
  const chrome = startWorker(context, [tab]);
  clearAccountPageExclusions();
  chrome.commit(5, 'before', 'https://page.example/');
  await settle();
  assert.deepEqual(chrome.played, []);
  knowExclusions();
  chrome.commit(5, 'after', 'https://page.example/next');
  await settle();
  assert.deepEqual(chrome.played, [{ tab: 5, document: 'after' }]);
  chrome.activate(5);
  clearAccountPageExclusions();
  await settle();
  assert.equal(tab.mutedInfo?.muted, false);
});

void it('serves tabs an earlier worker muted and unmutes one shown since', async (context) => {
  const waiting: Tab = { id: 1, active: false, mutedInfo: { ...ours } };
  const shown: Tab = { id: 2, active: true, mutedInfo: { ...ours } };
  const personal: Tab = {
    id: 3,
    active: true,
    mutedInfo: { muted: true, reason: 'user' },
  };
  const chrome = startWorker(context, [waiting, shown, personal]);
  await settle();
  assert.equal(waiting.mutedInfo?.muted, true);
  assert.equal(shown.mutedInfo?.muted, false);
  assert.deepEqual(personal.mutedInfo, { muted: true, reason: 'user' });
  chrome.commit(1, 'waiting', 'https://page.example/');
  chrome.commit(2, 'shown', 'https://page.example/');
  chrome.commit(3, 'personal', 'https://page.example/');
  await settle();
  assert.deepEqual(chrome.played, [{ tab: 1, document: 'waiting' }]);
});

// A page's video or audio element, as far as the injected function uses one.
class Media {
  readonly namespaceURI: string = 'http://www.w3.org/1999/xhtml';
  readonly localName: string = 'video';
  readonly HAVE_CURRENT_DATA = 2;
  paused = true;
  ended = false;
  readyState = 4;
  isConnected = true;
  // The document the element is in; the fake one unless a test moves it.
  ownerDocument: { hidden: boolean } = { hidden: true };
  plays = 0;
  pauses = 0;
  // Whether Chrome refuses to start it.
  refused = false;
  // What the page does when its element is paused.
  onPause: () => void = () => undefined;
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.pauses++;
    this.onPause();
  }
  play(): Promise<void> {
    this.plays++;
    if (this.refused) return Promise.reject(new Error('NotAllowedError'));
    this.paused = false;
    return Promise.resolve();
  }
}

/**
 * A document holding the given media, the globals the injected function reads,
 * and what the page and the browser do to it.
 */
function page(media: Media[], hidden = true) {
  type Listener = (event: { target: unknown }) => void;
  // By event type and phase, as the DOM tells a capturing listener from a
  // bubbling one when it is removed.
  const listeners = new Map<string, Set<Listener>>();
  const emit = (type: string, target: unknown): void => {
    for (const listener of Array.from(listeners.get(`${type} capture`) ?? []))
      listener({ target });
  };
  const key = (type: string, capture?: boolean): string =>
    capture === true ? `${type} capture` : type;
  const document = {
    hidden,
    querySelectorAll: () => media,
    // The silent stream's canvas and its detached player.
    createElement: (name: string) =>
      name === 'canvas'
        ? {
            getContext: () => ({ fillRect: () => undefined }),
            captureStream: () => ({ getTracks: () => [] }),
          }
        : new Media(),
  };
  for (const element of media) element.ownerDocument = document;
  const window: Record<string, unknown> = {
    addEventListener: (
      type: string,
      listener: Listener,
      capture?: boolean,
    ): void => {
      const name = key(type, capture);
      listeners.set(name, (listeners.get(name) ?? new Set()).add(listener));
    },
    removeEventListener: (
      type: string,
      listener: Listener,
      capture?: boolean,
    ): void => {
      listeners.get(key(type, capture))?.delete(listener);
    },
  };
  return {
    document,
    window,
    globals: {
      Document: fakeDocumentGlobal,
      document,
      window,
      setTimeout,
      clearTimeout,
      console,
    },
    // The page's element begins to play, as its `playing` event reports.
    start: (element: Media): void => {
      element.paused = false;
      emit('playing', element);
    },
    // How many listeners the function has left on the window.
    listening: (): number =>
      Array.from(listeners.values()).reduce((sum, set) => sum + set.size, 0),
    // The document's visibility is reported, changed or not.
    report: (): void => {
      emit('visibilitychange', document);
    },
    show: (): void => {
      document.hidden = false;
      emit('visibilitychange', document);
    },
  };
}

/**
 * Runs what the module injects into a document, as Chrome serializes it; again
 * in the same document when called again with the same target.
 */
async function inject(
  context: TestContext,
  target: ReturnType<typeof page>,
): Promise<unknown> {
  const chrome = startWorker(context, [{ id: 5, active: false }], {
    frames: [
      {
        frameId: 0,
        documentId: 'first',
        url: 'https://page.example/',
        documentLifecycle: 'active',
      },
    ],
  });
  loadMediaWhileHidden(5);
  await settle();
  const [func] = chrome.injected;
  assert.ok(func);
  const result: unknown = await runInNewContext(
    `(${String(func)})()`,
    target.globals,
  );
  return result;
}

void it('pauses media the page starts in a hidden document until it is shown', async (context) => {
  const video = new Media();
  const untouched = new Media();
  const restarted = new Media();
  const document = page([video, untouched, restarted]);
  assert.equal(await inject(context, document), 'played');
  assert.equal(document.window['ventriloMediaPlayed'], true);

  document.start(video);
  document.start(restarted);
  assert.deepEqual([video.paused, restarted.paused], [true, true]);
  // The page starts one again itself; it is not started a second time.
  restarted.paused = false;
  document.show();
  assert.deepEqual([video.paused, video.plays], [false, 1]);
  assert.equal(restarted.plays, 0);
  assert.deepEqual([untouched.paused, untouched.plays], [true, 0]);
  // A shown document's media is the page's own again.
  assert.equal(document.listening(), 0);
});

void it('starts held media again wherever the page moved it, unless it left the document', async (context) => {
  const listed = new Media();
  // No longer among the document's own elements, as one moved into a shadow
  // tree.
  const moved = new Media();
  const removed = new Media();
  // Moved into another document: a frame of the same tab, and a tab that is
  // still hidden.
  const framed = new Media();
  const elsewhere = new Media();
  const document = page([listed]);
  for (const element of [moved, removed])
    element.ownerDocument = document.document;
  await inject(context, document);
  for (const element of [listed, moved, removed, framed, elsewhere])
    document.start(element);
  removed.isConnected = false;
  framed.ownerDocument = { hidden: false };
  elsewhere.ownerDocument = { hidden: true };
  document.show();
  assert.deepEqual(
    [listed, moved, removed, framed, elsewhere].map((element) => element.plays),
    [1, 1, 0, 1, 0],
  );
});

void it('pauses only HTML video and audio elements', async (context) => {
  class Audio extends Media {
    override readonly localName = 'audio';
  }
  class Other extends Media {
    override readonly localName = 'canvas';
  }
  // The name in another namespace, as `<svg><video>` parses.
  class Foreign extends Media {
    override readonly namespaceURI = 'http://www.w3.org/2000/svg';
  }
  const audio = new Audio();
  const canvas = new Other();
  const foreign = new Foreign();
  const document = page([]);
  await inject(context, document);
  for (const element of [audio, canvas, foreign]) document.start(element);
  assert.deepEqual(
    [audio.paused, canvas.paused, foreign.paused],
    [true, false, false],
  );
});

void it('holds until the document is shown, and never in a shown one', async (context) => {
  const video = new Media();
  const document = page([video]);
  await inject(context, document);
  document.report();
  document.start(video);
  assert.equal(video.paused, true);
  // Shown without the function hearing of it.
  document.document.hidden = false;
  document.start(video);
  assert.equal(video.paused, false);
});

void it('warns when held media does not start again', async (context) => {
  const warnings = context.mock.method(console, 'warn', () => undefined);
  const video = new Media();
  video.refused = true;
  const document = page([video]);
  await inject(context, document);
  document.start(video);
  document.show();
  await settle();
  assert.deepEqual([video.paused, video.plays], [true, 1]);
  assert.equal(warnings.mock.callCount(), 1);
});

void it('holds a document once when it is reached twice', async (context) => {
  const video = new Media();
  const document = page([video]);
  await inject(context, document);
  await inject(context, document);
  video.onPause = () => {
    document.start(video);
  };
  document.start(video);
  assert.equal(video.pauses, 3);
});

void it('pauses media that was playing before the document was reached', async (context) => {
  const playing = new Media();
  playing.paused = false;
  const waiting = new Media();
  waiting.paused = false;
  waiting.readyState = 1;
  const ended = new Media();
  ended.paused = false;
  ended.ended = true;
  const document = page([playing, waiting, ended]);
  await inject(context, document);
  assert.deepEqual(
    [playing.paused, waiting.paused, ended.paused],
    [true, false, false],
  );
  document.show();
  assert.deepEqual([playing.plays, waiting.plays, ended.plays], [1, 0, 0]);
});

void it('leaves media to play that the page starts again each time', async (context) => {
  const video = new Media();
  const document = page([video]);
  await inject(context, document);
  video.onPause = () => {
    document.start(video);
  };
  document.start(video);
  assert.deepEqual([video.paused, video.pauses], [false, 3]);
  document.show();
  assert.equal(video.plays, 0);
});

void it('leaves the media of a shown document alone', async (context) => {
  const video = new Media();
  const document = page([video], false);
  assert.equal(await inject(context, document), 'shown');
  document.start(video);
  assert.equal(video.paused, false);
  assert.equal(Object.hasOwn(document.window, 'ventriloMediaPlayed'), false);
});
