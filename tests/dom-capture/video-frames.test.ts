import assert from 'node:assert/strict';
import { afterEach, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { buildSync } from 'esbuild';

import { fakeDocumentGlobal, fakeDomGlobals } from './page-functions.ts';

const compiled = buildSync({
  entryPoints: [
    fileURLToPath(
      new URL('../../extension/dom-capture/snapshot/media.ts', import.meta.url),
    ),
  ],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'media',
}).outputFiles[0];
assert.ok(compiled);
const compiledSource = compiled.text;

class Video extends EventTarget {
  // Set on the prototype below, where the DOM defines them and the snapshot
  // reads them.
  declare readonly namespaceURI: string;
  declare readonly localName: string;
  declare readonly shadowRoot: null;
  crossOrigin: string | null = null;
  muted = false;
  preload = '';
  currentSrc = 'https://page.example/video.mp4';
  readyState = 4;
  networkState = 1;
  posterAttribute: string | null = null;
  loadingAttribute: string | null = null;
  autoplay = false;
  srcObject: object | null = null;
  videoWidth = 720;
  videoHeight = 1280;
  outside = false;
  // Whether drawing the video yields pixels.
  decoded = true;
  // Frames decoded so far; null follows `decoded`, as for an opaque frame.
  totalVideoFrames: number | null = null;
  cleaned = false;
  time = 0;
  sourceAttribute: string | null = null;
  loads = 0;
  seeks = 0;
  onSource: () => void = () => {
    this.readyState = 4;
    this.dispatchEvent(new Event('loadeddata'));
  };
  onSeek: () => void = () => {
    this.dispatchEvent(new Event('seeked'));
  };
  get currentTime(): number {
    return this.time;
  }
  set currentTime(time: number) {
    this.seeks++;
    this.time = time;
    queueMicrotask(() => {
      this.onSeek();
    });
  }
  set src(source: string) {
    this.sourceAttribute = source;
    this.currentSrc = source;
    this.loads++;
    queueMicrotask(() => {
      this.onSource();
    });
  }
  removeAttribute(): void {
    this.sourceAttribute = null;
    this.currentSrc = '';
  }
  getAttribute(name: string): string | null {
    if (name === 'poster') return this.posterAttribute;
    return name === 'loading' ? this.loadingAttribute : this.sourceAttribute;
  }
  hasAttribute(): boolean {
    return false;
  }
  load(): void {
    this.cleaned = true;
  }
  getVideoPlaybackQuality(): { totalVideoFrames: number } {
    return {
      totalVideoFrames: this.totalVideoFrames ?? (this.decoded ? 1 : 0),
    };
  }
  getBoundingClientRect(): object {
    return {
      left: 0,
      top: this.outside ? 2000 : 0,
      right: 200,
      bottom: this.outside ? 2200 : 200,
      width: 200,
      height: 200,
    };
  }
}
Object.assign(Video.prototype, {
  namespaceURI: 'http://www.w3.org/1999/xhtml',
  localName: 'video',
  shadowRoot: null,
});

// Stands in for MediaStream, which the reader tests a source against.
class Stream {
  readonly active = true;
}

interface Frames {
  readonly frames: Map<Video, string>;
  readonly unreadable: { video: Video; deadline: boolean; blank: boolean }[];
  readonly notLoaded: Video[];
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose();
});

class TestClock {
  now = Date.now();
  next = 0;
  timers = new Map<number, { run: () => void; at: number }>();
  setTimeout(run: () => void, delay: number): number {
    const id = ++this.next;
    this.timers.set(id, { run, at: this.now + delay });
    return id;
  }
  clearTimeout(id: number): void {
    this.timers.delete(id);
  }
  advance(milliseconds: number): void {
    this.now += milliseconds;
    for (const [id, timer] of this.timers) {
      if (timer.at > this.now) continue;
      this.timers.delete(id);
      timer.run();
    }
  }
}

function isReader(
  value: unknown,
): value is (doc: object, deadline: number) => Promise<Frames> {
  return typeof value === 'function';
}

function fixture(
  videos: Video[],
  configure: (probe: Video) => void = () => undefined,
  clock?: TestClock,
  onEncode: () => Promise<void> = () => Promise.resolve(),
): {
  read: (deadline?: number) => Promise<Frames>;
  dispose: () => void;
  probes: Video[];
  drawn: Video[];
  document: {
    URL: string;
    baseURI: string;
    hidden: boolean;
    defaultView: { origin: string };
  };
  window: Record<string, unknown>;
} {
  const probes: Video[] = [];
  const drawn: Video[] = [];
  class Canvas {
    drawable = true;
    getContext(): object {
      return {
        drawImage: (video: Video) => {
          drawn.push(video);
          this.drawable =
            video.decoded && (!probes.includes(video) || video.seeks > 0);
        },
      };
    }
    convertToBlob(): Promise<Blob> {
      return onEncode().then(
        () => new Blob([this.drawable ? 'frame' : 'transparent']),
      );
    }
  }
  class Reader {
    result = 'data:image/webp;base64,ZnJhbWU=';
    onload: (() => void) | null = null;
    readAsDataURL(blob: Blob): void {
      void blob.arrayBuffer().then((buffer) => {
        this.result = `data:image/webp;base64,${Buffer.from(buffer).toString('base64')}`;
        this.onload?.();
      });
    }
  }
  const doc = {
    URL: 'https://page.example/',
    baseURI: 'https://page.example/',
    hidden: false,
    defaultView: { origin: 'https://page.example' },
    querySelectorAll: () => videos,
    createElement: () => {
      const probe = new Video();
      probe.currentSrc = '';
      probe.readyState = 0;
      configure(probe);
      probes.push(probe);
      return probe;
    },
  };
  const page: Record<string, unknown> = { innerWidth: 1000, innerHeight: 1000 };
  const exports: unknown = runInNewContext(`${compiledSource}\nmedia`, {
    AbortController,
    Document: fakeDocumentGlobal,
    Node: fakeDomGlobals.Node,
    Element: Video,
    HTMLElement: Video,
    HTMLVideoElement: Video,
    HTMLMediaElement: {
      HAVE_CURRENT_DATA: 2,
      NETWORK_IDLE: 1,
      NETWORK_LOADING: 2,
    },
    MediaStream: Stream,
    OffscreenCanvas: Canvas,
    FileReader: Reader,
    URL,
    Map,
    Date: clock ? { now: () => clock.now } : Date,
    setTimeout: clock ? clock.setTimeout.bind(clock) : setTimeout,
    clearTimeout: clock ? clock.clearTimeout.bind(clock) : clearTimeout,
    window: page,
    chrome: { dom: { openOrClosedShadowRoot: () => null } },
  });
  assert.ok(typeof exports === 'object' && exports !== null);
  const reader: unknown = Reflect.get(exports, 'readVideoFrames');
  const disposer: unknown = Reflect.get(exports, 'disposeVideoFrames');
  assert.ok(isReader(reader));
  assert.ok(typeof disposer === 'function');
  const dispose = (): void => {
    Reflect.apply(disposer, undefined, []);
  };
  cleanups.push(dispose);
  return {
    read: (deadline = (clock?.now ?? Date.now()) + 1000) =>
      reader(doc, deadline),
    dispose,
    probes,
    drawn,
    document: doc,
    window: page,
  };
}

void it('reads an ordinary same-origin frame directly', async () => {
  const video = new Video();
  const test = fixture([video]);
  const result = await test.read();
  assert.equal(result.frames.size, 1);
  assert.equal(result.unreadable.length, 0);
  assert.deepEqual(test.drawn, [video]);
  assert.equal(test.probes.length, 0);
});

for (const source of ['', 'https://page.example/video.mp4']) {
  void it(`reads an inherited-origin frame directly with source ${source || '(empty)'}`, async () => {
    const video = new Video();
    video.currentSrc = source;
    const test = fixture([video]);
    test.document.URL = 'about:srcdoc';
    const result = await test.read();
    assert.equal(result.frames.size, 1);
    assert.deepEqual(test.drawn, [video]);
    assert.equal(test.probes.length, 0);
  });
}

void it('decodes a cross-origin source in an inherited-origin document', async () => {
  const video = new Video();
  video.currentSrc = 'https://cdn.example/reel.mp4';
  const test = fixture([video]);
  test.document.URL = 'about:srcdoc';
  assert.equal((await test.read()).frames.size, 1);
  assert.equal(test.probes.length, 1);
});

void it('decodes the exact cross-origin source and time without changing the live player', async () => {
  const video = new Video();
  video.currentSrc = 'https://cdn.example/reel.mp4';
  video.time = 12.5;
  const test = fixture([video]);
  const result = await test.read();
  assert.equal(result.frames.size, 1);
  assert.equal(result.unreadable.length, 0);
  const probe = test.probes[0];
  assert.ok(probe);
  assert.equal(probe.crossOrigin, 'anonymous');
  assert.equal(probe.muted, true);
  assert.equal(probe.time, 12.5);
  assert.equal(probe.cleaned, false);
  assert.equal(probe.currentSrc, video.currentSrc);
  assert.equal(probe.preload, 'metadata');
  video.time = 13.5;
  assert.equal((await test.read()).frames.size, 1);
  assert.equal(test.probes.length, 1);
  assert.equal(probe.loads, 1);
  assert.equal(probe.time, 13.5);
  assert.deepEqual(test.drawn, [probe, probe]);
  assert.equal(video.currentSrc, 'https://cdn.example/reel.mp4');
  assert.equal(video.time, 13.5);
  assert.equal(video.crossOrigin, null);
});

void it('keeps an already CORS-enabled video on direct frame capture', async () => {
  const video = new Video();
  video.currentSrc = 'https://cdn.example/reel.mp4';
  video.crossOrigin = 'anonymous';
  const test = fixture([video]);
  assert.equal((await test.read()).frames.size, 1);
  assert.equal(test.probes.length, 0);
});

void it('decodes drawable pixels at zero on every read while reusing the source', async () => {
  const video = new Video();
  video.currentSrc = 'https://cdn.example/reel.mp4';
  const test = fixture([video]);
  assert.equal(
    (await test.read()).frames.get(video),
    'data:image/webp;base64,ZnJhbWU=',
  );
  assert.equal(
    (await test.read()).frames.get(video),
    'data:image/webp;base64,ZnJhbWU=',
  );
  assert.equal(test.probes.length, 1);
  assert.equal(test.probes[0]?.loads, 1);
  assert.equal(test.probes[0].seeks, 2);
});

void it('isolates a denied CORS source and cleans up its probe', async () => {
  const denied = new Video();
  denied.currentSrc = 'https://cdn.example/denied.mp4';
  const good = new Video();
  const test = fixture([denied, good], (probe) => {
    probe.onSource = () => probe.dispatchEvent(new Event('error'));
  });
  const result = await test.read();
  assert.equal(result.frames.has(good), true);
  assert.equal(result.frames.has(denied), false);
  assert.equal(result.unreadable[0]?.video, denied);
  assert.equal(test.probes.length, 1);
  assert.equal(test.probes[0]?.cleaned, true);
});

void it('discards a decoded frame if the live source changed', async () => {
  const video = new Video();
  video.currentSrc = 'https://cdn.example/reel.mp4';
  const test = fixture([video], (probe) => {
    probe.onSource = () => {
      video.currentSrc = 'https://cdn.example/replacement.mp4';
      probe.dispatchEvent(new Event('loadeddata'));
    };
  });
  const result = await test.read();
  assert.equal(result.frames.size, 0);
  assert.equal(result.unreadable[0]?.video, video);
  assert.equal(test.drawn.length, 0);
  assert.equal(test.probes[0]?.cleaned, true);
});

void it('bounds a stalled decoder while preserving other frames', async () => {
  const clock = new TestClock();
  const stalled = new Video();
  stalled.currentSrc = 'https://cdn.example/stalled.mp4';
  const good = new Video();
  const test = fixture(
    [stalled, good],
    (probe) => {
      probe.onSource = () => undefined;
    },
    clock,
  );
  const deadline = clock.now + 200;
  const completion = { finished: false };
  const pending = test.read(deadline);
  void pending.then(() => {
    completion.finished = true;
  });
  // Let the direct frame finish before advancing the stalled decoder's timer.
  await new Promise<void>((resolve) => setImmediate(resolve));
  clock.advance(99);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(completion.finished, false);
  assert.equal(test.probes[0]?.cleaned, false);
  clock.advance(1);
  const result = await pending;
  assert.equal(clock.now, deadline - 100);
  assert.equal(result.frames.has(good), true);
  assert.equal(result.unreadable[0]?.video, stalled);
  assert.equal(result.unreadable[0].deadline, true);
  assert.equal(result.unreadable[0].blank, false);
  assert.equal(test.probes[0].cleaned, true);
});

void it('does not fetch offscreen videos', async () => {
  const video = new Video();
  video.currentSrc = 'https://cdn.example/offscreen.mp4';
  video.outside = true;
  const test = fixture([video]);
  assert.equal((await test.read()).frames.size, 0);
  assert.equal(test.probes.length, 0);
});

void it('reads direct frames while every cross-origin decoder worker stalls', async () => {
  const clock = new TestClock();
  const stalled = Array.from({ length: 12 }, (_, index) => {
    const video = new Video();
    video.currentSrc = `https://cdn.example/stalled-${String(index)}.mp4`;
    return video;
  });
  const sameOrigin = new Video();
  const corsEnabled = new Video();
  corsEnabled.currentSrc = 'https://cdn.example/readable.mp4';
  corsEnabled.crossOrigin = 'anonymous';
  const test = fixture(
    [...stalled, sameOrigin, corsEnabled],
    (probe) => {
      probe.onSource = () => undefined;
    },
    clock,
  );
  const pending = test.read(clock.now + 200);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(test.drawn.includes(sameOrigin));
  assert.ok(test.drawn.includes(corsEnabled));
  clock.advance(100);
  const result = await pending;
  assert.equal(result.frames.size, 2);
  assert.equal(result.unreadable.length, stalled.length);
  assert.ok(result.unreadable.every((entry) => entry.deadline));
  assert.ok(test.probes.every((probe) => probe.cleaned));
});

void it('releases cached decoders when sources change or leave view', async () => {
  const video = new Video();
  video.currentSrc = 'https://cdn.example/first.mp4';
  const test = fixture([video]);
  await test.read();
  video.currentSrc = 'https://cdn.example/second.mp4';
  await test.read();
  assert.equal(test.probes.length, 2);
  assert.equal(test.probes[0]?.cleaned, true);
  assert.equal(test.probes[1]?.cleaned, false);
  video.outside = true;
  await test.read();
  assert.equal(test.probes[1].cleaned, true);
});

void it('expires idle decoders and renews expiry after reuse', async () => {
  const clock = new TestClock();
  const video = new Video();
  video.currentSrc = 'https://cdn.example/reel.mp4';
  const test = fixture([video], undefined, clock);
  await test.read();
  clock.advance(119_999);
  await test.read();
  clock.advance(119_999);
  assert.equal(test.probes[0]?.cleaned, false);
  clock.advance(1);
  assert.equal(test.probes[0].cleaned, true);
  await test.read();
  assert.equal(test.probes.length, 2);
});

void it('bounds retained decoders and releases all on disposal', async () => {
  const videos = Array.from({ length: 49 }, (_, index) => {
    const video = new Video();
    video.currentSrc = `https://cdn.example/${String(index)}.mp4`;
    return video;
  });
  const test = fixture(videos);
  assert.equal((await test.read()).frames.size, 49);
  assert.equal(test.probes.filter((probe) => !probe.cleaned).length, 48);
  test.dispose();
  assert.equal(
    test.probes.every((probe) => probe.cleaned),
    true,
  );
});

void it('cancels pending reads on disposal without recreating decoders', async () => {
  const videos = Array.from({ length: 20 }, () => {
    const video = new Video();
    video.currentSrc = 'https://cdn.example/reel.mp4';
    return video;
  });
  const test = fixture(videos, (probe) => {
    probe.onSource = () => undefined;
  });
  const pending = test.read();
  const created = test.probes.length;
  test.dispose();
  const result = await pending;
  assert.equal(result.frames.size, 0);
  assert.equal(result.unreadable.length, 20);
  assert.equal(test.probes.length, created);
  assert.equal(
    test.probes.every((probe) => probe.cleaned),
    true,
  );
});

void it('does not let concurrent captures seek the same decoder', async () => {
  const video = new Video();
  video.currentSrc = 'https://cdn.example/reel.mp4';
  const test = fixture([video], (probe) => {
    probe.onSource = () => undefined;
  });
  const pending = test.read();
  assert.equal((await test.read()).unreadable.length, 1);
  const probe = test.probes[0];
  assert.ok(probe);
  probe.readyState = 4;
  probe.dispatchEvent(new Event('loadeddata'));
  assert.equal((await pending).frames.size, 1);
  assert.equal(test.probes.length, 1);
});

void it('invalidates a retained decoder when its live source empties or decoding fails', async () => {
  const video = new Video();
  video.currentSrc = 'https://cdn.example/reel.mp4';
  const test = fixture([video]);
  await test.read();
  video.dispatchEvent(new Event('emptied'));
  assert.equal(test.probes[0]?.cleaned, true);
  await test.read();
  const second = test.probes[1];
  assert.ok(second);
  second.dispatchEvent(new Event('error'));
  assert.equal(second.cleaned, true);
});

void it('discards a retained decoder when a later seek fails', async () => {
  const video = new Video();
  video.currentSrc = 'https://cdn.example/reel.mp4';
  const test = fixture([video]);
  await test.read();
  const probe = test.probes[0];
  assert.ok(probe);
  probe.onSeek = () => undefined;
  video.time = 2;
  assert.equal((await test.read(Date.now() + 100)).frames.size, 0);
  assert.equal(probe.cleaned, true);
});

for (const retained of [false, true]) {
  void it(`rejects a clamped seek on a ${retained ? 'retained' : 'new'} decoder`, async () => {
    const video = new Video();
    video.currentSrc = 'https://cdn.example/reel.mp4';
    const good = new Video();
    const test = fixture([video, good], (probe) => {
      probe.onSeek = () => {
        probe.time = Math.min(probe.time, 1);
        probe.dispatchEvent(new Event('seeked'));
      };
    });
    if (retained) assert.equal((await test.read()).frames.size, 2);
    video.time = 12.5;
    const result = await test.read();
    assert.equal(result.frames.has(video), false);
    assert.equal(result.frames.has(good), true);
    assert.equal(result.unreadable[0]?.video, video);
    assert.equal(test.probes[0]?.cleaned, true);
  });
}

for (const change of ['dispose', 'source'] as const) {
  void it(`rejects a frame if ${change} changes ownership during encoding`, async () => {
    const video = new Video();
    video.currentSrc = 'https://cdn.example/reel.mp4';
    let release = (): void => undefined;
    let encoding = (): void => undefined;
    const started = new Promise<void>((resolve) => {
      encoding = resolve;
    });
    const test = fixture([video], undefined, undefined, () => {
      encoding();
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    const pending = test.read();
    await started;
    if (change === 'dispose') test.dispose();
    else video.currentSrc = 'https://cdn.example/changed.mp4';
    release();
    const result = await pending;
    assert.equal(result.frames.size, 0);
    assert.equal(result.unreadable.length, 1);
    assert.equal(test.probes[0]?.cleaned, true);
  });
}

// A never-shown tab's player: Chrome holds its load, so it has no data.
function heldVideo(): Video {
  const video = new Video();
  video.readyState = 0;
  video.networkState = 2;
  video.videoWidth = 0;
  video.videoHeight = 0;
  return video;
}

void it('lists a hidden document’s loading video that has nothing to show', async () => {
  const held = heldVideo();
  const metadataOnly = heldVideo();
  metadataOnly.readyState = 1;
  const playing = new Video();
  const test = fixture([held, metadataOnly, playing]);
  test.document.hidden = true;
  const result = await test.read();
  assert.equal(result.notLoaded.length, 2);
  assert.equal(result.notLoaded[0], held);
  assert.equal(result.notLoaded[1], metadataOnly);
  assert.equal(result.frames.has(playing), true);
  assert.equal(result.frames.has(held), false);
  assert.equal(result.unreadable.length, 0);
  assert.equal(test.probes.length, 0);
});

void it('leaves a visible document’s loading video as the page shows it', async () => {
  const test = fixture([heldVideo()]);
  const result = await test.read();
  assert.equal(result.notLoaded.length, 0);
  assert.equal(result.frames.size, 0);
  assert.equal(result.unreadable.length, 0);
});

void it('lists no hidden video that has a poster, is not loading, is a stream, is out of view or has a frame', async () => {
  const withPoster = heldVideo();
  withPoster.posterAttribute = 'poster.jpg';
  const notStarted = heldVideo();
  notStarted.networkState = 1;
  const stream = heldVideo();
  stream.srcObject = new Stream();
  const outside = heldVideo();
  outside.outside = true;
  const loaded = new Video();
  loaded.networkState = 2;
  const test = fixture([withPoster, notStarted, stream, outside, loaded]);
  test.document.hidden = true;
  const result = await test.read();
  assert.equal(result.notLoaded.length, 0);
  assert.deepEqual(Array.from(result.frames.keys()), [loaded]);
});

// As Chrome leaves `<video loading="lazy">` in a tab that was never shown.
function lazyVideo(): Video {
  const video = heldVideo();
  video.loadingAttribute = 'LAZY';
  video.networkState = 1;
  video.currentSrc = '';
  video.preload = 'metadata';
  return video;
}

void it('lists a hidden natively lazy video whose load has not started', async () => {
  const lazy = lazyVideo();
  const autoplaying = lazyVideo();
  autoplaying.preload = 'none';
  autoplaying.autoplay = true;
  const test = fixture([lazy, autoplaying]);
  test.document.hidden = true;
  test.window['ventriloMediaPlayed'] = true;
  const result = await test.read();
  assert.deepEqual(Array.from(result.notLoaded), [lazy, autoplaying]);
  assert.equal(test.probes.length, 0);
});

void it('lists no lazy video that would fetch nothing, has a poster or is in a visible document', async () => {
  const wouldNotLoad = lazyVideo();
  wouldNotLoad.preload = 'none';
  const withPoster = lazyVideo();
  withPoster.posterAttribute = 'poster.jpg';
  const eager = lazyVideo();
  eager.loadingAttribute = 'eager';
  const hidden = fixture([wouldNotLoad, withPoster, eager]);
  hidden.document.hidden = true;
  assert.equal((await hidden.read()).notLoaded.length, 0);
  assert.equal((await fixture([lazyVideo()]).read()).notLoaded.length, 0);
});

for (const poster of ['', '  ']) {
  void it(`lists a hidden loading video whose poster attribute is ${JSON.stringify(poster)}`, async () => {
    const held = heldVideo();
    held.posterAttribute = poster;
    const test = fixture([held]);
    test.document.hidden = true;
    assert.equal((await test.read()).notLoaded[0], held);
  });
}

void it('decodes a hidden loaded video whose player has no decoded frame', async () => {
  const video = new Video();
  video.decoded = false;
  video.time = 3;
  const test = fixture([video]);
  test.document.hidden = true;
  const result = await test.read();
  assert.equal(result.frames.get(video), 'data:image/webp;base64,ZnJhbWU=');
  assert.equal(result.notLoaded.length, 0);
  assert.equal(result.unreadable.length, 0);
  assert.equal(test.probes[0]?.time, 3);
  assert.equal(test.probes[0].currentSrc, video.currentSrc);
});

void it('reads a visible video’s frame directly whatever it has decoded', async () => {
  const video = new Video();
  video.decoded = false;
  const test = fixture([video]);
  const result = await test.read();
  assert.equal(result.frames.size, 1);
  assert.deepEqual(test.drawn, [video]);
  assert.equal(test.probes.length, 0);
});

void it('decodes a hidden loading video only in a document that played media', async () => {
  const held = heldVideo();
  const test = fixture([held]);
  test.document.hidden = true;
  assert.equal((await test.read()).notLoaded[0], held);
  assert.equal(test.probes.length, 0);
  test.window['ventriloMediaPlayed'] = true;
  const result = await test.read();
  assert.equal(result.frames.get(held), 'data:image/webp;base64,ZnJhbWU=');
  assert.equal(result.notLoaded.length, 0);
  assert.equal(test.probes[0]?.time, 0);
});

void it('reports a hidden video the decoder cannot serve by whether it holds data', async () => {
  const scriptFed = new Video();
  scriptFed.decoded = false;
  scriptFed.currentSrc = 'blob:https://page.example/1';
  const refusedLoaded = new Video();
  refusedLoaded.decoded = false;
  const refusedCrossOrigin = new Video();
  refusedCrossOrigin.decoded = false;
  refusedCrossOrigin.currentSrc = 'https://cdn.example/loaded.mp4';
  const refusedHeld = heldVideo();
  refusedHeld.currentSrc = 'https://cdn.example/refused.mp4';
  const test = fixture(
    [scriptFed, refusedLoaded, refusedCrossOrigin, refusedHeld],
    (probe) => {
      probe.onSource = () => probe.dispatchEvent(new Event('error'));
    },
  );
  test.document.hidden = true;
  test.window['ventriloMediaPlayed'] = true;
  const result = await test.read();
  assert.equal(result.frames.size, 0);
  assert.deepEqual(
    new Set(Array.from(result.unreadable, (entry) => entry.video)),
    new Set([scriptFed, refusedLoaded, refusedCrossOrigin]),
  );
  // None has decoded a frame, so each paints nothing live.
  assert.ok(result.unreadable.every((entry) => entry.blank && !entry.deadline));
  assert.deepEqual(Array.from(result.notLoaded), [refusedHeld]);
  assert.equal(test.probes.length, 3);
  assert.ok(test.probes.every((probe) => probe.cleaned));
});

void it('reads a hidden player’s decoded frame directly even when it draws no pixel', async () => {
  const transparent = new Video();
  transparent.currentSrc = 'blob:https://page.example/alpha';
  transparent.decoded = false;
  transparent.totalVideoFrames = 3;
  const test = fixture([transparent]);
  test.document.hidden = true;
  const result = await test.read();
  assert.equal(
    result.frames.get(transparent),
    `data:image/webp;base64,${Buffer.from('transparent').toString('base64')}`,
  );
  assert.equal(result.unreadable.length, 0);
  assert.equal(result.notLoaded.length, 0);
  assert.equal(test.probes.length, 0);
});

void it('reads direct frames while every hidden decoder worker stalls', async () => {
  const clock = new TestClock();
  const stalled = Array.from({ length: 12 }, (_, index) => {
    const video = new Video();
    video.currentSrc = `https://page.example/stalled-${String(index)}.mp4`;
    video.decoded = false;
    return video;
  });
  const scriptFed = new Video();
  scriptFed.currentSrc = 'blob:https://page.example/2';
  const test = fixture(
    [...stalled, scriptFed],
    (probe) => {
      probe.onSource = () => undefined;
    },
    clock,
  );
  test.document.hidden = true;
  const pending = test.read(clock.now + 200);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(test.drawn.includes(scriptFed));
  clock.advance(100);
  const result = await pending;
  assert.deepEqual(Array.from(result.frames.keys()), [scriptFed]);
  assert.equal(result.unreadable.length, stalled.length);
  assert.ok(result.unreadable.every((entry) => entry.deadline));
  assert.equal(result.notLoaded.length, 0);
});

void it('keeps the poster of a hidden loaded video that has no decoded frame', async () => {
  const video = new Video();
  video.decoded = false;
  video.posterAttribute = 'poster.jpg';
  const test = fixture([video]);
  test.document.hidden = true;
  const result = await test.read();
  assert.equal(result.frames.size, 0);
  assert.equal(result.notLoaded.length, 0);
  assert.equal(result.unreadable.length, 0);
  assert.equal(test.probes.length, 0);
});
