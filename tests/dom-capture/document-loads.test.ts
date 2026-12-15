import assert from 'node:assert/strict';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';

import { buildSync } from 'esbuild';

import {
  MAX_LOAD_RECORD_CHARACTERS,
  MAX_REQUESTED_URLS,
  MAX_SUBTITLE_RESOURCE_CHARACTERS,
  MAX_SUBTITLE_RESOURCES,
  REFUSAL_BITS,
  connectPolicyState,
  listsRequests,
  loadState,
  noteConnectRefusal,
  noteRefusal,
  noteRequests,
  observedSubtitleResources,
  refusalsDelivered,
  type DocumentLoads,
} from '../../extension/dom-capture/document-loads.ts';

function record(): DocumentLoads {
  return {
    requested: new Set(),
    requestedCharacters: 0,
    requestedFull: false,
    refused: null,
    observer: new PerformanceObserver(() => undefined),
  };
}

// A record whose refusals take their bits from fixed seeds, where a test
// counts on which bits those are. A record draws its own at random.
function seeded(first: number, second: number): DocumentLoads {
  return {
    ...record(),
    refused: {
      seeds: new Uint32Array([first, second]),
      bits: new Uint32Array(REFUSAL_BITS / 32),
    },
  };
}

// The positions of the bits a record's refusals have set.
function setBits(loads: DocumentLoads): number[] {
  const positions: number[] = [];
  loads.refused?.bits.forEach((word, index) => {
    for (let bit = 0; bit < 32; bit += 1)
      if ((word & (1 << bit)) !== 0) positions.push(index * 32 + bit);
  });
  return positions;
}

// The bits of https://tracker.example/pixel.png under the seeds its test gives.
const PINNED: readonly number[] = [
  733089, 849883, 966677, 1723268, 1840062, 1956856, 2073650,
];

function requests(loads: DocumentLoads, ...names: string[]): void {
  noteRequests(
    loads,
    names.map((name) => ({ name, initiatorType: 'css' })),
  );
}

void it('tells what the page requested from what its policy refused', () => {
  const loads = record();
  requests(
    loads,
    'https://cdn.example/logo.png',
    'https://cdn.example/sprite.svg#arrow',
    'https://tracker.example/pixel.png?id=7',
  );
  // Not every blocked resource is a URL, and a document refused no URL keeps
  // no bits.
  noteRefusal(loads, 'inline');
  const refusals = (): DocumentLoads['refused'] => loads.refused;
  assert.equal(refusals(), null);
  assert.equal(
    loadState(loads, 'https://tracker.example/pixel.png?id=7'),
    'requested',
  );
  // Chrome reports a blocked URL without fragment or credentials.
  noteRefusal(loads, 'https://tracker.example/pixel.png?id=7');
  assert.equal(refusals()?.bits.length, REFUSAL_BITS / 32);
  assert.equal(setBits(loads).length, 7);

  assert.equal(loadState(loads, 'https://cdn.example/logo.png'), 'requested');
  assert.equal(loadState(loads, 'https://cdn.example/sprite.svg'), 'requested');
  assert.equal(
    loadState(loads, 'https://cdn.example/logo.png#crop'),
    'requested',
  );
  // A refused request has an entry too; the refusal decides.
  assert.equal(
    loadState(loads, 'https://tracker.example/pixel.png?id=7'),
    'refused',
  );
  assert.equal(
    loadState(loads, 'https://user:key@tracker.example/pixel.png?id=7#x'),
    'refused',
  );
  // A policy matches by path, never by query: refused under one query,
  // refused under any, and a thousand such beacons are one refusal.
  assert.equal(
    loadState(loads, 'https://tracker.example/pixel.png?id=8'),
    'refused',
  );
  for (let index = 0; index < 1000; index += 1)
    noteRefusal(loads, `https://tracker.example/pixel.png?t=${String(index)}`);
  assert.equal(setBits(loads).length, 7);
  assert.equal(
    loadState(loads, 'https://tracker.example/other.png?id=7'),
    'unlisted',
  );
});

void it('does not take a script request for a load of the page', () => {
  const loads = record();
  noteRequests(loads, [
    { name: 'https://api.example/poll?1', initiatorType: 'fetch' },
    { name: 'https://api.example/poll?2', initiatorType: 'xmlhttprequest' },
    { name: 'https://api.example/ping', initiatorType: 'beacon' },
    { name: 'https://cdn.example/photo.jpg', initiatorType: 'img' },
    { name: 'https://cdn.example/site.css', initiatorType: 'link' },
    { name: 'not a url', initiatorType: 'css' },
    { name: 'data:image/png;base64,AA==', initiatorType: 'img' },
  ]);
  assert.deepEqual(
    [...loads.requested],
    ['https://cdn.example/photo.jpg', 'https://cdn.example/site.css'],
  );
});

void it('lists nothing it has no record of', () => {
  const url = 'https://tracker.example/a.png';
  for (const unreadable of [
    undefined,
    null,
    'loads',
    {},
    { requested: [] },
    // Refusals kept another way, as a recorder of another build would.
    { ...record(), refused: new Set([url]) },
    { ...record(), refused: new Uint32Array(REFUSAL_BITS / 32) },
    {
      ...record(),
      refused: {
        seeds: new Uint32Array(2),
        bits: new Uint32Array(8).fill(0xffffffff),
      },
    },
  ]) {
    assert.equal(loadState(unreadable, url), 'unlisted');
    assert.equal(listsRequests(unreadable), false);
  }
  const loads = record();
  requests(loads, url);
  assert.equal(loadState(loads, 'data:image/png;base64,AA=='), 'unlisted');
  assert.equal(loadState(loads, 'blob:https://cdn.example/1'), 'unlisted');
  assert.equal(loadState(loads, 'not a url'), 'unlisted');
});

void it('bounds the requests it keeps', () => {
  const loads = record();
  requests(
    loads,
    `https://cdn.example/${'a'.repeat(MAX_LOAD_RECORD_CHARACTERS - 100)}`,
    'https://cdn.example/kept.png',
    `https://cdn.example/${'b'.repeat(200)}`,
  );
  assert.equal(loads.requested.size, 2);
  // Absence from a record that lost a request says nothing.
  assert.equal(listsRequests(loads), false);
  assert.equal(listsRequests(record()), true);
  assert.equal(listsRequests(undefined), false);
  // Requests that fill their bounds leave the refusals theirs.
  noteRefusal(loads, 'https://tracker.example/pixel.png');
  assert.equal(
    loadState(loads, 'https://tracker.example/pixel.png'),
    'refused',
  );

  const full = record();
  requests(
    full,
    ...Array.from(
      { length: MAX_REQUESTED_URLS + 1 },
      (_, index) => `https://cdn.example/${String(index)}`,
    ),
  );
  assert.equal(full.requested.size, MAX_REQUESTED_URLS);
  assert.equal(listsRequests(full), false);
  assert.equal(loadState(full, 'https://cdn.example/0'), 'requested');
});

void it('forgets no refusal, however many a document has', () => {
  const loads = seeded(0x811c9dc5, 0x9747b28c);
  requests(loads, 'https://cdn.example/logo.png');
  const refused = (index: number): string =>
    `https://tracker.example/${String(index)}`;
  const allowed = (index: number): string =>
    `https://cdn.example/photos/${String(index)}.jpg`;
  // Of URLs never refused, how many in 20,000 answer as refused.
  const mistaken = (): number => {
    let count = 0;
    for (let index = 0; index < 20_000; index += 1)
      if (loadState(loads, allowed(index)) === 'refused') count += 1;
    return count;
  };

  // Six times what a list of 4,096 held: no other URL is taken for one (by
  // the arithmetic, one in 48 million is).
  for (let index = 0; index < 25_000; index += 1)
    noteRefusal(loads, refused(index));
  assert.equal(mistaken(), 0);
  assert.equal(loadState(loads, 'https://cdn.example/logo.png'), 'requested');

  // After 200,000, under one in a hundred (0.65%; 130 of these are expected).
  for (let index = 25_000; index < 200_000; index += 1)
    noteRefusal(loads, refused(index));
  const few = mistaken();
  assert.ok(few > 50 && few < 200, String(few));

  // More after more, and every refusal still answers as one, the first and
  // the last alike.
  for (let index = 200_000; index < 250_000; index += 1)
    noteRefusal(loads, refused(index));
  assert.ok(mistaken() > 2 * few);
  for (let index = 0; index < 250_000; index += 1)
    assert.equal(loadState(loads, `${refused(index)}?again`), 'refused');
  assert.equal(listsRequests(loads), true);
});

void it('keys a refusal as Chrome reports it and as a style names it', () => {
  const loads = record();
  // Chrome reports a blocked URL with its path encoded and dot segments
  // resolved (measured on 155 and 158); the host is as a URL parser writes
  // it. A style can spell the URL either way.
  noteRefusal(
    loads,
    'https://xn--bcher-kva.example/stra%C3%9Fe/%E5%9B%BE%20one.png?size=2',
  );
  for (const spelled of [
    'https://b\u00fccher.example/stra\u00dfe/\u56fe one.png',
    'https://B\u00dcCHER.example:443/stra%C3%9Fe/./%E5%9B%BE%20one.png#top',
    'https://xn--bcher-kva.example/stra%C3%9Fe/%E5%9B%BE%20one.png?size=3',
  ])
    assert.equal(loadState(loads, spelled), 'refused', spelled);
  assert.equal(
    loadState(loads, 'https://b\u00fccher.example/strasse/\u56fe one.png'),
    'unlisted',
  );
});

void it('derives the bits of a refusal as every build of this shape does', () => {
  // A recorder of an earlier build keeps writing after an extension update,
  // and a later build reads its bits. A change to this derivation must give
  // the record another shape (see Refusals), not new numbers here.
  const loads = seeded(0x811c9dc5, 0x9747b28c);
  noteRefusal(loads, 'https://tracker.example/pixel.png?id=7');
  assert.deepEqual(setBits(loads), PINNED);
  // Other seeds, other bits: no URL can be aimed at another's.
  const other = seeded(1, 2);
  noteRefusal(other, 'https://tracker.example/pixel.png?id=7');
  assert.equal(setBits(other).filter((bit) => PINNED.includes(bit)).length, 0);
  // Each record draws its own.
  const drawn = [record(), record()].map((made) => {
    noteRefusal(made, 'https://tracker.example/pixel.png');
    return [...(made.refused?.seeds ?? [])].join();
  });
  assert.notEqual(drawn[0], drawn[1]);
});

void it('waits for a task, where a refusal queued before it is delivered', async () => {
  const order: string[] = [];
  // Chrome queues the event as a task when it refuses a load.
  const queued = new MessageChannel();
  queued.port1.onmessage = () => {
    order.push('refusal delivered');
    queued.port1.close();
  };
  queued.port2.postMessage(null);
  const delivered = refusalsDelivered().then(() => order.push('record read'));
  // No number of microtasks reaches it.
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  assert.deepEqual(order, []);
  await delivered;
  assert.deepEqual(order, ['refusal delivered', 'record read']);
});

const compiled = buildSync({
  entryPoints: [
    fileURLToPath(
      new URL('../../extension/dom-capture/document-loads.ts', import.meta.url),
    ),
  ],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'loads',
}).outputFiles[0];
assert.ok(compiled);
const compiledSource = compiled.text;

void it('records requests and trusted, enforced refusals of a document', () => {
  // One realm, as the recorder and the snapshot share one isolated world.
  class FakeResourceTiming {
    readonly name: string;
    readonly initiatorType: string;
    constructor(name: string, initiatorType: string) {
      this.name = name;
      this.initiatorType = initiatorType;
    }
  }
  const observers: FakeObserver[] = [];
  class FakeObserver {
    readonly deliver: (list: { getEntries: () => unknown[] }) => void;
    options: unknown = null;
    pending: unknown[] = [];
    constructor(deliver: (list: { getEntries: () => unknown[] }) => void) {
      this.deliver = deliver;
      observers.push(this);
    }
    observe(options: unknown): void {
      this.options = options;
    }
    takeRecords(): unknown[] {
      const taken = this.pending;
      this.pending = [];
      return taken;
    }
  }
  const listeners: { capture: unknown; listener: (event: unknown) => void }[] =
    [];
  const page = {
    addEventListener(
      type: string,
      listener: (event: unknown) => void,
      capture: unknown,
    ): void {
      assert.equal(type, 'securitypolicyviolation');
      listeners.push({ capture, listener });
    },
  };
  const world = createContext({
    window: page,
    URL,
    crypto,
    PerformanceObserver: FakeObserver,
    PerformanceResourceTiming: FakeResourceTiming,
  });
  runInContext(compiledSource, world);
  const state = (name: string): unknown =>
    runInContext(
      `loads.loadState(loads.documentLoads(window), ${JSON.stringify(`https://site.example/${name}`)})`,
      world,
    );
  assert.equal(state('logo.png'), 'unlisted');
  runInContext('loads.recordDocumentLoads(window)', world);

  const observer = observers[0];
  assert.ok(observer !== undefined && observers.length === 1);
  // Requests made before the recorder, and past the page's buffer.
  assert.equal(
    JSON.stringify(observer.options),
    JSON.stringify({ type: 'resource', buffered: true }),
  );
  const entry = (name: string, initiatorType = 'css'): FakeResourceTiming =>
    new FakeResourceTiming(`https://site.example/${name}`, initiatorType);
  assert.equal(state('logo.png'), 'unlisted');
  observer.deliver({
    getEntries: () => [
      entry('logo.png'),
      entry('font.woff2'),
      entry('sheet.css', 'link'),
      entry('tracker.png'),
      entry('reported.png'),
      entry('forged.png'),
      entry('beacon', 'img'),
      entry('video.mp4', 'video'),
      // Not a resource entry: a mark the page named like a URL.
      { name: 'https://site.example/marked.png', initiatorType: 'css' },
    ],
  });
  // An entry Chrome has queued but not delivered is taken when asked.
  observer.pending = [entry('queued.png')];
  assert.equal(state('queued.png'), 'requested');
  const lists = (): unknown =>
    runInContext('loads.listsRequests(loads.documentLoads(window))', world);
  assert.equal(lists(), true);
  assert.equal(state('marked.png'), 'unlisted');

  assert.equal(listeners.length, 1);
  // The capture phase of the window, ahead of the document's own listeners.
  assert.equal(listeners[0]?.capture, true);
  const report = (
    name: string,
    event: { isTrusted?: boolean; disposition?: string; directive?: string },
  ): void =>
    listeners[0]?.listener({
      isTrusted: event.isTrusted ?? true,
      disposition: event.disposition ?? 'enforce',
      effectiveDirective: event.directive ?? 'img-src',
      blockedURI: `https://site.example/${name}`,
    });
  report('tracker.png', {});
  report('font.woff2', { directive: 'font-src' });
  report('sheet.css', { directive: 'style-src-elem' });
  // A request refused as a video has an entry all the same.
  report('video.mp4', { directive: 'media-src' });
  // A report-only policy refuses nothing; a page-made event proves nothing;
  // a refused connection is a script's request, which is not kept either.
  report('reported.png', { disposition: 'report' });
  report('forged.png', { isTrusted: false });
  report('beacon', { directive: 'connect-src' });
  for (const name of ['tracker.png', 'font.woff2', 'sheet.css', 'video.mp4'])
    assert.equal(state(name), 'refused', name);
  // Queued entries that fill the record are counted before it answers.
  observer.pending = Array.from({ length: MAX_REQUESTED_URLS }, (_, index) =>
    entry(`filler-${String(index)}.png`),
  );
  assert.equal(lists(), false);
  for (const name of ['logo.png', 'reported.png', 'forged.png', 'beacon'])
    assert.equal(state(name), 'requested', name);
});

void it('records fetch/XHR subtitle and HLS resources without polluting snapshot requested URLs', () => {
  const loads: DocumentLoads = {
    ...record(),
    subtitleResources: new Map(),
    subtitleResourceCharacters: 0,
  };
  noteRequests(loads, [
    {
      name: 'https://stream.example/master.m3u8',
      initiatorType: 'fetch',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      name: 'https://cdn.example/captions.vtt',
      initiatorType: 'xmlhttprequest',
      contentType: 'text/vtt',
    },
    {
      name: 'https://cdn.example/blocked.ttml',
      initiatorType: 'fetch',
      contentType: 'application/ttml+xml',
    },
    {
      name: 'https://site.example/app.js',
      initiatorType: 'fetch',
      contentType: 'text/javascript',
    },
  ]);
  // Fetch/XHR requests stay excluded from snapshot's requested set
  assert.equal(loads.requested.size, 0);
  assert.equal(listsRequests(loads), true);

  noteRefusal(loads, 'https://cdn.example/blocked.ttml');
  assert.deepEqual(observedSubtitleResources(loads), [
    {
      url: 'https://stream.example/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      url: 'https://cdn.example/captions.vtt',
      contentType: 'text/vtt',
    },
  ]);

  // Bounded at MAX_SUBTITLE_RESOURCES
  noteRequests(
    loads,
    Array.from({ length: MAX_SUBTITLE_RESOURCES + 10 }, (_, i) => ({
      name: `https://cdn.example/extra-${String(i)}.vtt`,
      initiatorType: 'fetch',
      contentType: 'text/vtt',
    })),
  );
  assert.equal(
    observedSubtitleResources(loads).length,
    MAX_SUBTITLE_RESOURCES - 1,
  );

  // Older DocumentLoads records lacking subtitleResources return [] cleanly
  assert.deepEqual(observedSubtitleResources(record()), []);

  // Merged fallback entries are capped at MAX_SUBTITLE_RESOURCES
  const fallbackOnly = observedSubtitleResources(
    undefined,
    Array.from({ length: MAX_SUBTITLE_RESOURCES + 20 }, (_, i) => ({
      name: `https://cdn.example/fallback-${String(i)}.vtt`,
      contentType: 'text/vtt',
    })),
  );
  assert.equal(fallbackOnly.length, MAX_SUBTITLE_RESOURCES);

  // Oversized fallback URL does not suppress subsequent valid subtitle URLs
  const oversized = `https://cdn.example/${'a'.repeat(MAX_SUBTITLE_RESOURCE_CHARACTERS)}.vtt`;
  const afterOversized = observedSubtitleResources(undefined, [
    { name: oversized, contentType: 'text/vtt' },
    { name: 'https://cdn.example/valid.vtt', contentType: 'text/vtt' },
  ]);
  assert.deepEqual(afterOversized, [
    { url: 'https://cdn.example/valid.vtt', contentType: 'text/vtt' },
  ]);
});

void it('tracks connect-src refusals separately from snapshot loadState and flags legacy records untracked', () => {
  const legacy = record();
  assert.equal(
    connectPolicyState(legacy, 'https://cdn.example/sprite.jpg'),
    'untracked',
  );
  const current: DocumentLoads = {
    ...record(),
    connectRefused: null,
    connectRefusedReady: true,
  };
  assert.equal(
    connectPolicyState(current, 'https://cdn.example/sprite.jpg'),
    'allowed',
  );
  noteConnectRefusal(current, 'https://cdn.example/sprite.jpg');
  noteConnectRefusal(current, 'https://cdn.example/captions.vtt');
  // Snapshot loadState is unaffected by connect-src refusals
  assert.equal(
    loadState(current, 'https://cdn.example/sprite.jpg'),
    'unlisted',
  );
  assert.equal(
    connectPolicyState(current, 'https://cdn.example/sprite.jpg'),
    'refused',
  );
  assert.equal(
    connectPolicyState(current, 'https://cdn.example/captions.vtt'),
    'refused',
  );
  // Element-load refusals also refuse connectPolicyState
  noteRefusal(current, 'https://cdn.example/img-blocked.jpg');
  assert.equal(
    connectPolicyState(current, 'https://cdn.example/img-blocked.jpg'),
    'refused',
  );
  // connect-src refused subtitle URLs are filtered out of observedSubtitleResources
  assert.deepEqual(
    observedSubtitleResources(current, [
      { name: 'https://cdn.example/captions.vtt', contentType: 'text/vtt' },
      { name: 'https://cdn.example/ok.vtt', contentType: 'text/vtt' },
    ]),
    [{ url: 'https://cdn.example/ok.vtt', contentType: 'text/vtt' }],
  );
});

void it('installFrameIdentityInterceptor intercepts own identity messages before MAIN-world listeners and leaves other extensions untouched', () => {
  const captureListeners: ((event: unknown) => void)[] = [];
  const fakeWindow: Record<string, unknown> = {
    addEventListener(
      type: string,
      listener: (event: unknown) => void,
      capture?: boolean,
    ): void {
      if (type === 'message' && capture === true)
        captureListeners.push(listener);
    },
  };
  const world = createContext({
    window: fakeWindow,
    chrome: { runtime: { id: 'ext-own' } },
  });
  runInContext(compiledSource, world);
  runInContext('loads.installFrameIdentityInterceptor(window)', world);

  const delivered: unknown[] = [];
  const unsubscribe: unknown = runInContext(
    'window.ventriloFrameIdentityBridge.subscribe((msg) => onDelivered(msg))',
    Object.assign(world, {
      onDelivered: (msg: unknown) => {
        delivered.push(msg);
      },
    }),
  );
  assert.equal(typeof unsubscribe, 'function');

  const pageReceived: unknown[] = [];
  const dispatchMessage = (event: {
    isTrusted: boolean;
    data: unknown;
    source: object | null;
  }): boolean => {
    const state = { stopped: false };
    const msgEvent = {
      ...event,
      stopImmediatePropagation: () => {
        state.stopped = true;
      },
    };
    for (const listener of captureListeners) {
      listener(msgEvent);
      if (state.stopped) return true;
    }
    pageReceived.push(event.data);
    return false;
  };

  const childWin = { id: 'child' };
  const validUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  // 1. Own extension's identity message is suppressed before MAIN world and forwarded to subscribers.
  assert.equal(
    dispatchMessage({
      isTrusted: true,
      source: childWin,
      data: {
        type: 'ventrilo-frame-identity',
        captureId: 'cap-1',
        nonce: validUuid,
        extensionId: 'ext-own',
      },
    }),
    true,
  );
  assert.equal(pageReceived.length, 0);
  assert.equal(delivered.length, 1);
  const firstDelivered = delivered[0];
  assert.ok(typeof firstDelivered === 'object' && firstDelivered !== null);
  assert.equal(Reflect.get(firstDelivered, 'captureId'), 'cap-1');
  assert.equal(Reflect.get(firstDelivered, 'nonce'), validUuid);
  assert.equal(Reflect.get(firstDelivered, 'source'), childWin);

  // 2. Another Ventrilo extension's identity message is left untouched for two-extension coexistence.
  assert.equal(
    dispatchMessage({
      isTrusted: true,
      source: childWin,
      data: {
        type: 'ventrilo-frame-identity',
        captureId: 'cap-2',
        nonce: validUuid,
        extensionId: 'ext-other',
      },
    }),
    false,
  );
  assert.equal(pageReceived.length, 1);
  assert.equal(delivered.length, 1);

  // 3. Spoofed identity message missing extensionId is stopped and NOT forwarded.
  assert.equal(
    dispatchMessage({
      isTrusted: true,
      source: childWin,
      data: {
        type: 'ventrilo-frame-identity',
        captureId: 'cap-3',
        nonce: validUuid,
      },
    }),
    true,
  );
  assert.equal(pageReceived.length, 1);
  assert.equal(delivered.length, 1);

  // 4. Untrusted and unrelated messages pass through untouched.
  assert.equal(
    dispatchMessage({
      isTrusted: false,
      source: childWin,
      data: {
        type: 'ventrilo-frame-identity',
        captureId: 'cap-4',
        nonce: validUuid,
        extensionId: 'ext-own',
      },
    }),
    false,
  );
  assert.equal(
    dispatchMessage({
      isTrusted: true,
      source: childWin,
      data: { type: 'app-message', payload: 123 },
    }),
    false,
  );
  assert.equal(pageReceived.length, 3);
  assert.equal(delivered.length, 1);

  if (typeof unsubscribe === 'function') Reflect.apply(unsubscribe, null, []);
});
