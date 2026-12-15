import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import type { HistoryEntry } from '../../src/monitor/index.ts';
import type { LoadedFrameVisual } from '../../extension/agents/timelapse/canvas.ts';
import {
  exportTimelapse,
  gifFrameDelayMs,
  type ExportTimelapseParams,
} from '../../extension/agents/timelapse/exporter.ts';
import {
  createGifEncoder,
  type GifFrameInput,
} from '../../extension/agents/timelapse/gif-encoder.ts';
import {
  buildTimelapseTimeline,
  defaultTimelapseSettings,
  type TimelapseAgent,
} from '../../extension/agents/timelapse/model.ts';
import { muxMp4 } from '../../extension/agents/timelapse/mp4-muxer.ts';
import { historyEntry } from './timelapse-fixtures.ts';

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 2).getUint16(
    0,
    false,
  );
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(
    0,
    false,
  );
}

function findBytes(haystack: Uint8Array, needle: readonly number[]): number {
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function tagBytes(fourcc: string): readonly number[] {
  return Array.from(fourcc, (ch) => ch.charCodeAt(0));
}

interface DecodedGifFrame {
  readonly pixels: number;
  readonly delayCs: number;
  readonly clearCount: number;
  readonly finalNextCode: number;
  readonly finalCodeSize: number;
  readonly firstRgb: readonly [number, number, number];
}

function decodeLzwImageData(
  minCodeSize: number,
  subBytes: readonly number[],
): {
  readonly pixels: number;
  readonly clearCount: number;
  readonly finalNextCode: number;
  readonly finalCodeSize: number;
  readonly firstIndex: number;
} {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let bitPos = 0;
  const readCode = (): number => {
    let code = 0;
    for (let b = 0; b < codeSize; b++) {
      const byteIndex = bitPos >> 3;
      assert.ok(
        byteIndex < subBytes.length,
        'unexpected EOF inside LZW stream',
      );
      const bit = ((subBytes[byteIndex] ?? 0) >> (bitPos & 7)) & 1;
      code |= bit << b;
      bitPos++;
    }
    return code;
  };

  let prevLen = 0;
  const lengths = new Int32Array(4096);
  for (let i = 0; i < clearCode; i++) lengths[i] = 1;
  let pixels = 0;
  let clearCount = 0;
  let hasPrev = false;
  let firstIndex = -1;
  for (;;) {
    const code = readCode();
    if (code === clearCode) {
      clearCount++;
      codeSize = minCodeSize + 1;
      nextCode = eoiCode + 1;
      hasPrev = false;
      continue;
    }
    if (code === eoiCode) break;
    if (firstIndex === -1 && code < clearCode) firstIndex = code;
    const outLen =
      code < nextCode
        ? (lengths[code] ?? 1)
        : (assert.equal(code, nextCode, 'invalid LZW code'), prevLen + 1);
    pixels += outLen;
    if (hasPrev && nextCode < 4096) {
      lengths[nextCode++] = prevLen + 1;
      if (nextCode === 1 << codeSize && codeSize < 12) codeSize++;
    }
    prevLen = outLen;
    hasPrev = true;
  }
  return {
    pixels,
    clearCount,
    finalNextCode: nextCode,
    finalCodeSize: codeSize,
    firstIndex,
  };
}

/** Strict multi-frame GIF89a + LZW decoder validating delays, resets, palette, and EOI alignment. */
function decodeGifFrames(gif: Uint8Array): readonly DecodedGifFrame[] {
  assert.equal(String.fromCharCode(...gif.subarray(0, 6)), 'GIF89a');
  const frames: DecodedGifFrame[] = [];
  // Skip header(13) + NETSCAPE2.0(19)
  let cursor = 13 + 19;
  while (cursor < gif.length) {
    const intro = gif[cursor];
    if (intro === 0x3b) {
      cursor++;
      break;
    }
    assert.equal(intro, 0x21, 'expected GCE extension introducer');
    assert.equal(gif[cursor + 1], 0xf9, 'expected GCE label');
    const delayCs = new DataView(
      gif.buffer,
      gif.byteOffset + cursor + 4,
      2,
    ).getUint16(0, true);
    cursor += 8;

    assert.equal(gif[cursor], 0x2c, 'expected image descriptor');
    const paletteStart = cursor + 10;
    const lzwStart = paletteStart + 256 * 3;
    const minCodeSize = gif[lzwStart] ?? 0;
    assert.equal(minCodeSize, 8);
    const subBytes: number[] = [];
    cursor = lzwStart + 1;
    while (cursor < gif.length) {
      const len = gif[cursor++] ?? 0;
      if (len === 0) break;
      for (let i = 0; i < len; i++) subBytes.push(gif[cursor++] ?? 0);
    }

    const decoded = decodeLzwImageData(minCodeSize, subBytes);
    const rgbOff = paletteStart + Math.max(0, decoded.firstIndex) * 3;
    frames.push({
      delayCs,
      pixels: decoded.pixels,
      clearCount: decoded.clearCount,
      finalNextCode: decoded.finalNextCode,
      finalCodeSize: decoded.finalCodeSize,
      firstRgb: [gif[rgbOff] ?? 0, gif[rgbOff + 1] ?? 0, gif[rgbOff + 2] ?? 0],
    });
  }
  assert.equal(cursor, gif.length);
  return frames;
}

void it('muxes AVCC samples into an ISO BMFF MP4 with valid ftyp, mdat, moov, and sample tables', () => {
  const avcConfig = new Uint8Array([
    0x01, 0x42, 0x00, 0x1f, 0xff, 0xe1, 0x00, 0x04, 0x67, 0x42, 0x00, 0x1f,
    0x01, 0x00, 0x04, 0x68, 0xce, 0x3c, 0x80,
  ]);
  const sampleA = new Uint8Array([0x00, 0x00, 0x00, 0x02, 0x65, 0x88]);
  const sampleB = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x41]);
  const sampleC = new Uint8Array([0x00, 0x00, 0x00, 0x03, 0x65, 0x88, 0x11]);

  const mp4 = muxMp4({
    width: 1280,
    height: 720,
    timescale: 30_000,
    avcDecoderConfig: avcConfig,
    samples: [
      { data: sampleA, durationTicks: 1000, keyframe: true },
      { data: sampleB, durationTicks: 1000, keyframe: false },
      { data: sampleC, durationTicks: 2000, keyframe: true },
    ],
  });

  // Walk top-level boxes: ftyp -> mdat -> moov
  const boxes: { type: string; offset: number; size: number }[] = [];
  let cursor = 0;
  while (cursor < mp4.length) {
    const size = readU32BE(mp4, cursor);
    const type = readFourCC(mp4, cursor + 4);
    assert.ok(size >= 8, `box ${type} has valid header size`);
    boxes.push({ type, offset: cursor, size });
    cursor += size;
  }
  assert.equal(cursor, mp4.length);
  assert.deepEqual(
    boxes.map((box) => box.type),
    ['ftyp', 'mdat', 'moov'],
  );

  // Verify mdat payload contains concatenated samples verbatim.
  const mdat = boxes[1];
  assert.ok(mdat !== undefined);
  const mdatPayload = mp4.subarray(mdat.offset + 8, mdat.offset + mdat.size);
  assert.deepEqual(Array.from(mdatPayload), [
    ...sampleA,
    ...sampleB,
    ...sampleC,
  ]);

  // Verify mvhd timescale & total duration (1000 + 1000 + 2000 = 4000).
  const moov = boxes[2];
  assert.ok(moov !== undefined);
  const moovBytes = mp4.subarray(moov.offset, moov.offset + moov.size);
  const mvhdPos = findBytes(moovBytes, tagBytes('mvhd'));
  assert.ok(mvhdPos > 0);
  assert.equal(readU32BE(moovBytes, mvhdPos + 16), 30_000);
  assert.equal(readU32BE(moovBytes, mvhdPos + 20), 4000);

  // Verify avc1 inside moov embeds exact width/height and avcC payload.
  const avc1Pos = findBytes(moovBytes, tagBytes('avc1'));
  assert.ok(avc1Pos > 0);
  assert.equal(readU16BE(moovBytes, avc1Pos + 28), 1280);
  assert.equal(readU16BE(moovBytes, avc1Pos + 30), 720);
  assert.ok(findBytes(moovBytes, Array.from(avcConfig)) > 0);

  // Verify stts run-length encoding: (2, 1000), (1, 2000).
  const sttsPos = findBytes(mp4, tagBytes('stts'));
  assert.ok(sttsPos > 0);
  assert.equal(readU32BE(mp4, sttsPos + 8), 2);
  assert.equal(readU32BE(mp4, sttsPos + 12), 2);
  assert.equal(readU32BE(mp4, sttsPos + 16), 1000);
  assert.equal(readU32BE(mp4, sttsPos + 20), 1);
  assert.equal(readU32BE(mp4, sttsPos + 24), 2000);

  // Verify stss lists 1-based sync sample indices [1, 3].
  const stssPos = findBytes(mp4, tagBytes('stss'));
  assert.ok(stssPos > 0);
  assert.equal(readU32BE(mp4, stssPos + 8), 2);
  assert.equal(readU32BE(mp4, stssPos + 12), 1);
  assert.equal(readU32BE(mp4, stssPos + 16), 3);

  // Verify stsz sample sizes [6, 5, 7] and stco offset pointing to mdat payload.
  const stszPos = findBytes(mp4, tagBytes('stsz'));
  assert.ok(stszPos > 0);
  assert.equal(readU32BE(mp4, stszPos + 12), 3);
  assert.equal(readU32BE(mp4, stszPos + 16), sampleA.byteLength);
  assert.equal(readU32BE(mp4, stszPos + 20), sampleB.byteLength);
  assert.equal(readU32BE(mp4, stszPos + 24), sampleC.byteLength);

  const stcoPos = findBytes(mp4, tagBytes('stco'));
  assert.ok(stcoPos > 0);
  assert.equal(readU32BE(mp4, stcoPos + 12), mdat.offset + 8);
});

void it('rejects empty sample lists or missing avcC configuration explicitly', () => {
  assert.throws(
    () =>
      muxMp4({
        width: 640,
        height: 360,
        timescale: 30_000,
        avcDecoderConfig: new Uint8Array([1, 2, 3]),
        samples: [],
      }),
    /without encoded video frames/,
  );
  assert.throws(
    () =>
      muxMp4({
        width: 640,
        height: 360,
        timescale: 30_000,
        avcDecoderConfig: new Uint8Array(),
        samples: [
          { data: new Uint8Array([1, 2]), durationTicks: 1000, keyframe: true },
        ],
      }),
    /decoder configuration/,
  );
});

function encodeTestGif(
  width: number,
  height: number,
  frames: readonly GifFrameInput[],
): Uint8Array {
  const encoder = createGifEncoder(width, height);
  for (const frame of frames) encoder.addFrame(frame);
  return encoder.finish();
}

void it('encodes and decodes multi-frame and 1x1 GIF89a streams with NETSCAPE2.0 loop and delays', () => {
  const width = 16;
  const height = 12;
  const makeFrame = (r: number, g: number, b: number): Uint8ClampedArray => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const off = (y * width + x) * 4;
        rgba[off] = (r + x * 12) & 0xff;
        rgba[off + 1] = (g + y * 15) & 0xff;
        rgba[off + 2] = b;
        rgba[off + 3] = 255;
      }
    }
    return rgba;
  };

  const gif = encodeTestGif(width, height, [
    { rgba: makeFrame(30, 80, 210), delayMs: 100 },
    { rgba: makeFrame(210, 60, 120), delayMs: 120 },
  ]);

  const view = new DataView(gif.buffer, gif.byteOffset, gif.byteLength);
  assert.equal(view.getUint16(6, true), width);
  assert.equal(view.getUint16(8, true), height);
  assert.ok(findBytes(gif, tagBytes('NETSCAPE2.0')) > 0);
  const [firstDecoded, secondDecoded] = decodeGifFrames(gif);
  assert.ok(firstDecoded !== undefined && secondDecoded !== undefined);
  assert.equal(firstDecoded.pixels, width * height);
  assert.equal(firstDecoded.delayCs, 10);
  assert.equal(secondDecoded.pixels, width * height);
  assert.equal(secondDecoded.delayCs, 12);

  // 1x1 frame with sub-20ms delay clamps delay to 2 centiseconds cleanly.
  const tiny = encodeTestGif(1, 1, [
    { rgba: new Uint8ClampedArray([10, 200, 50, 255]), delayMs: 10 },
  ]);
  const [tinyFrame] = decodeGifFrames(tiny);
  assert.ok(tinyFrame !== undefined);
  assert.equal(tinyFrame.pixels, 1);
  assert.equal(tinyFrame.delayCs, 2);
});

void it('widens the GIF EOI code cleanly at LZW dictionary-width boundaries and preserves clip duration', () => {
  // Reproduces the 640x360 frame that triggers multiple 4096 resets and crosses an LZW width boundary on final code.
  const w = 640;
  const h = 360;
  const rgba = new Uint8ClampedArray(w * h * 4).fill(255);
  let seed = 1;
  for (let i = 0; i < 8571 * 4; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const v = seed >>> 24;
    rgba[i] = (v & 7) * 36;
    rgba[i + 1] = ((v >> 3) & 7) * 36;
    rgba[i + 2] = (v >> 6) * 85;
  }
  const gif = encodeTestGif(w, h, [{ rgba, delayMs: 80 }]);
  const [frame] = decodeGifFrames(gif);
  assert.ok(frame !== undefined);
  assert.equal(frame.pixels, w * h);
  assert.ok(frame.clearCount >= 2, 'expected mid-stream 4096 dictionary reset');
  assert.equal(frame.finalNextCode, 1024);
  assert.equal(frame.finalCodeSize, 11);

  // Cumulative centisecond delays preserve exact 20.00s total duration at 12fps.
  let totalMs = 0;
  for (let i = 0; i < 240; i++) totalMs += gifFrameDelayMs(i, 12);
  assert.equal(totalMs, 20_000);
});

const demoAgent: TimelapseAgent = {
  id: 'main',
  name: 'Agent',
  role: 'main',
  accent: '#a78bfa',
};

function fillRgba(
  buf: Uint8ClampedArray,
  r: number,
  g: number,
  b: number,
): void {
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = 255;
  }
}

function stubGlobals(
  t: TestContext,
  stubs: Readonly<Record<string, unknown>>,
): void {
  const previous = Object.keys(stubs).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  t.after(() => {
    for (const [key, prev] of previous) {
      if (prev === undefined) Reflect.deleteProperty(globalThis, key);
      else Object.defineProperty(globalThis, key, prev);
    }
  });
  for (const [key, value] of Object.entries(stubs)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
}

function runTestExport(
  overrides: Partial<ExportTimelapseParams> &
    Pick<ExportTimelapseParams, 'format' | 'timeline' | 'resolveVisual'>,
): ReturnType<typeof exportTimelapse> {
  return exportTimelapse({
    settings: defaultTimelapseSettings,
    taskTitle: 'Demo',
    mainAgentName: 'Agent',
    agentCount: 1,
    ...overrides,
  });
}

void it('rejects invalid GIF inputs explicitly and supports incremental encoding', () => {
  assert.throws(() => createGifEncoder(0, 4), /non-positive dimensions/);
  assert.throws(() => createGifEncoder(4, -1), /non-positive dimensions/);
  const stream = createGifEncoder(4, 4);
  assert.throws(() => stream.finish(), /without frames/);
  assert.throws(() => {
    stream.addFrame({ rgba: new Uint8ClampedArray(8), delayMs: 80 });
  }, /smaller than width \* height \* 4/);
  const solid = new Uint8ClampedArray(4 * 4 * 4);
  fillRgba(solid, 220, 20, 30);
  stream.addFrame({ rgba: solid, delayMs: 80 });
  // Mutate the same buffer in place before adding frame 2 to verify eager encoding.
  fillRgba(solid, 20, 40, 230);
  stream.addFrame({ rgba: solid, delayMs: 80 });
  const [redFrame, blueFrame] = decodeGifFrames(stream.finish());
  assert.ok(redFrame !== undefined && blueFrame !== undefined);
  assert.equal(redFrame.pixels, 16);
  assert.deepEqual(redFrame.firstRgb, [220, 20, 30]);
  assert.deepEqual(blueFrame.firstRgb, [20, 40, 230]);
});

void it('enforces explicit WebCodecs errors, Level 4.0 codec probing, and pre-abort boundaries in exportTimelapse', async (t) => {
  const timeline = buildTimelapseTimeline(
    [],
    [demoAgent],
    'main',
    defaultTimelapseSettings,
  );
  let resolveCalls = 0;
  const resolveVisual = (): Promise<{ kind: 'loading' }> => {
    resolveCalls++;
    return Promise.resolve({ kind: 'loading' });
  };

  const runExport = (
    format: 'mp4' | 'gif',
    signal?: AbortSignal,
  ): ReturnType<typeof exportTimelapse> =>
    runTestExport({
      format,
      timeline,
      resolveVisual,
      ...(signal === undefined ? {} : { signal }),
    });

  // Without WebCodecs in Node, MP4 export fails explicitly without fetching screenshots.
  await assert.rejects(
    runExport('mp4'),
    /Local MP4 encoding requires WebCodecs/,
  );
  assert.equal(resolveCalls, 0);

  // Pre-aborted GIF export rejects immediately before touching document or visuals.
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    runExport('gif', preAborted.signal),
    /Export was cancelled/,
  );

  // Stub VideoEncoder / VideoFrame to verify Level 4.0 codec probe order and mid-probe abort.
  const probed: string[] = [];
  let abortOnFirstProbe: AbortController | null = null;
  stubGlobals(t, {
    VideoFrame: () => undefined,
    VideoEncoder: {
      isConfigSupported: (config: { readonly codec: string }) => {
        probed.push(config.codec);
        abortOnFirstProbe?.abort();
        return Promise.resolve({ supported: false });
      },
    },
  });

  await assert.rejects(
    runExport('mp4'),
    /does not support local H\.264 MP4 encoding/,
  );
  assert.deepEqual(probed, [
    'avc1.640028',
    'avc1.4d4028',
    'avc1.42e028',
    'avc1.420028',
  ]);

  probed.length = 0;
  abortOnFirstProbe = new AbortController();
  await assert.rejects(
    runExport('mp4', abortOnFirstProbe.signal),
    /Export was cancelled/,
  );
  assert.deepEqual(probed, ['avc1.640028']);
});

void it('tracks unavailableStepCount, rejects all-unavailable exports, and closes VideoEncoder on failures', async (t) => {
  let returnNullContext = false;
  const noopGradient = { addColorStop: () => undefined };
  const makeContextStub = (w: number, h: number): Record<string, unknown> => {
    const base: Record<string, unknown> = {
      measureText: (text: string) => ({ width: text.length * 7 }),
      createLinearGradient: () => noopGradient,
      createRadialGradient: () => noopGradient,
      getImageData: (_x: number, _y: number, gw: number, gh: number) => ({
        data: new Uint8ClampedArray((gw || w) * (gh || h) * 4).fill(255),
      }),
    };
    return new Proxy(base, {
      get: (target, prop): unknown =>
        typeof prop === 'string' && prop in target
          ? target[prop]
          : (): undefined => undefined,
    });
  };

  let encoderMode: 'ok' | 'missing-avcc' | 'encode-error' | 'stall-flush' =
    'ok';
  let closedCount = 0;
  stubGlobals(t, {
    document: {
      createElement: () => {
        const el = {
          width: 0,
          height: 0,
          getContext: () =>
            returnNullContext ? null : makeContextStub(el.width, el.height),
        };
        return el;
      },
    },
    Path2D: class FakePath2D {
      readonly d: string;
      constructor(d = '') {
        this.d = d;
      }
    },
    VideoFrame: class FakeVideoFrame {
      close(): void {
        /* no-op */
      }
    },
    VideoEncoder: class FakeVideoEncoder {
      static isConfigSupported(): Promise<{ readonly supported: boolean }> {
        return Promise.resolve({ supported: true });
      }
      state = 'unconfigured';
      encodeQueueSize = 0;
      private readonly onOutput: (
        chunk: {
          readonly byteLength: number;
          readonly type: 'key' | 'delta';
          readonly copyTo: (dst: Uint8Array) => void;
        },
        metadata?: {
          readonly decoderConfig?: { readonly description?: Uint8Array };
        },
      ) => void;
      private readonly onError: (cause: Error) => void;
      constructor(init: {
        readonly output: FakeVideoEncoder['onOutput'];
        readonly error: FakeVideoEncoder['onError'];
      }) {
        this.onOutput = init.output;
        this.onError = init.error;
      }
      configure(): void {
        this.state = 'configured';
      }
      encode(_frame: unknown, opts?: { readonly keyFrame?: boolean }): void {
        if (encoderMode === 'encode-error') {
          this.onError(new Error('hardware encode fault'));
          return;
        }
        const payload = new Uint8Array([0x00, 0x00, 0x00, 0x02, 0x65, 0x88]);
        this.onOutput(
          {
            byteLength: payload.byteLength,
            type: opts?.keyFrame === true ? 'key' : 'delta',
            copyTo: (dst) => {
              dst.set(payload);
            },
          },
          encoderMode === 'missing-avcc'
            ? undefined
            : {
                decoderConfig: {
                  description: new Uint8Array([
                    0x01, 0x42, 0x00, 0x1f, 0xff, 0xe1, 0x00, 0x04, 0x67, 0x42,
                    0x00, 0x1f, 0x01, 0x00, 0x04, 0x68, 0xce, 0x3c, 0x80,
                  ]),
                },
              },
        );
      }
      flush(): Promise<void> {
        if (encoderMode === 'stall-flush') {
          return new Promise<void>(() => undefined);
        }
        return Promise.resolve();
      }
      close(): void {
        if (this.state !== 'closed') {
          this.state = 'closed';
          closedCount++;
        }
      }
    },
  });

  const stepA = historyEntry(1, {
    id: 'step-a',
    title: 'Click A',
    observedAt: 1_000,
  });
  const stepB = historyEntry(2, {
    id: 'step-b',
    title: 'Click B',
    observedAt: 2_000,
  });
  const baseTimeline = buildTimelapseTimeline(
    [stepA, stepB],
    [demoAgent],
    'main',
    defaultTimelapseSettings,
  );
  // Shorten duration to 0.25s so tests exercise multi-frame GIF & MP4 deterministically in milliseconds.
  const shortTimeline = {
    ...baseTimeline,
    totalDurationSec: 0.25,
    segments: baseTimeline.segments.map((seg, idx) => ({
      ...seg,
      startSec: idx * 0.125,
      endSec: (idx + 1) * 0.125,
    })),
  };
  const fakeBitmap: ImageBitmap = {
    width: 1000,
    height: 600,
    close: () => undefined,
  };
  const readyVisual: LoadedFrameVisual = {
    kind: 'ready',
    image: fakeBitmap,
    width: 1000,
    height: 600,
  };
  const missingVisual: LoadedFrameVisual = {
    kind: 'unavailable',
    reason: 'Work Chrome is offline.',
  };

  const runExport = (
    format: 'mp4' | 'gif',
    resolveVisual: ExportTimelapseParams['resolveVisual'] = () =>
      Promise.resolve(readyVisual),
    extra?: Pick<ExportTimelapseParams, 'signal' | 'onProgress'>,
  ): ReturnType<typeof exportTimelapse> =>
    runTestExport({
      format,
      timeline: shortTimeline,
      resolveVisual,
      ...extra,
    });

  // All displayed steps unavailable rejects explicitly for both GIF and MP4 and closes encoder.
  closedCount = 0;
  const resolveMissing = (): Promise<LoadedFrameVisual> =>
    Promise.resolve(missingVisual);
  await assert.rejects(
    runExport('gif', resolveMissing),
    /All exported steps had unavailable screenshots/,
  );
  await assert.rejects(
    runExport('mp4', resolveMissing),
    /All exported steps had unavailable screenshots/,
  );
  assert.equal(closedCount, 1);

  // Partial unavailability deduplicates unavailableStepCount per step and reuses the 2-step window.
  const callsByStep = new Map<string, number>();
  const partialResolve = (entry: HistoryEntry): Promise<LoadedFrameVisual> => {
    callsByStep.set(entry.id, (callsByStep.get(entry.id) ?? 0) + 1);
    return Promise.resolve(entry.id === 'step-a' ? missingVisual : readyVisual);
  };
  const gifResult = await runExport('gif', partialResolve);
  assert.equal(gifResult.unavailableStepCount, 1);
  assert.equal(gifResult.blob.type, 'image/gif');
  assert.equal(callsByStep.get('step-a'), 1);
  assert.equal(callsByStep.get('step-b'), 1);

  const mp4Result = await runExport('mp4');
  assert.equal(mp4Result.unavailableStepCount, 0);
  assert.equal(mp4Result.blob.type, 'video/mp4');

  // MP4 encoder errors, missing avcC, null 2D context, and flush abort all reject and close encoder.
  encoderMode = 'encode-error';
  await assert.rejects(runExport('mp4'), /hardware encode fault/);

  encoderMode = 'missing-avcc';
  await assert.rejects(runExport('mp4'), /did not emit decoder configuration/);

  encoderMode = 'ok';
  returnNullContext = true;
  await assert.rejects(
    runExport('mp4'),
    /Could not initialize Canvas 2D context/,
  );
  returnNullContext = false;

  encoderMode = 'stall-flush';
  const flushAbort = new AbortController();
  const pendingFlush = runExport('mp4', undefined, {
    signal: flushAbort.signal,
    onProgress: (progress) => {
      if (progress.percent === 95) flushAbort.abort();
    },
  });
  await assert.rejects(pendingFlush, /Export was cancelled/);
});
