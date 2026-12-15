// Zero-dependency looping GIF89a encoder with per-frame median-cut 256-color
// quantization and variable-width LZW compression. Pure TypeScript so it runs
// cleanly in browsers and unit tests alike.

export interface GifFrameInput {
  /** Tightly packed RGBA pixels (`width * height * 4`). */
  readonly rgba: Uint8ClampedArray;
  /** Frame display duration in milliseconds. */
  readonly delayMs: number;
}

interface ColorBucket {
  readonly colors: Uint8Array;
  readonly count: number;
}

function sampleFrameColors(rgba: Uint8ClampedArray): Uint8Array {
  const pixelCount = Math.floor(rgba.length / 4);
  const step = Math.max(1, Math.floor(pixelCount / 6000));
  const samples: number[] = [];
  for (let i = 0; i < pixelCount; i += step) {
    const off = i * 4;
    samples.push(rgba[off] ?? 0, rgba[off + 1] ?? 0, rgba[off + 2] ?? 0);
  }
  return new Uint8Array(samples);
}

function channelRange(bucket: ColorBucket): {
  readonly channel: 0 | 1 | 2;
  readonly span: number;
} {
  let minR = 255;
  let maxR = 0;
  let minG = 255;
  let maxG = 0;
  let minB = 255;
  let maxB = 0;
  for (let i = 0; i < bucket.count; i++) {
    const off = i * 3;
    const r = bucket.colors[off] ?? 0;
    const g = bucket.colors[off + 1] ?? 0;
    const b = bucket.colors[off + 2] ?? 0;
    if (r < minR) minR = r;
    if (r > maxR) maxR = r;
    if (g < minG) minG = g;
    if (g > maxG) maxG = g;
    if (b < minB) minB = b;
    if (b > maxB) maxB = b;
  }
  const spanR = maxR - minR;
  const spanG = maxG - minG;
  const spanB = maxB - minB;
  if (spanG >= spanR && spanG >= spanB) return { channel: 1, span: spanG };
  if (spanR >= spanB) return { channel: 0, span: spanR };
  return { channel: 2, span: spanB };
}

function splitBucket(
  bucket: ColorBucket,
  channel: 0 | 1 | 2,
): [ColorBucket, ColorBucket] {
  const indices = new Uint32Array(bucket.count);
  for (let i = 0; i < bucket.count; i++) indices[i] = i;
  indices.sort(
    (a, b) =>
      (bucket.colors[a * 3 + channel] ?? 0) -
      (bucket.colors[b * 3 + channel] ?? 0),
  );
  const mid = Math.floor(bucket.count / 2);
  const copySlice = (start: number, count: number): ColorBucket => {
    const colors = new Uint8Array(count * 3);
    for (let i = 0; i < count; i++) {
      const src = (indices[start + i] ?? 0) * 3;
      const dst = i * 3;
      colors[dst] = bucket.colors[src] ?? 0;
      colors[dst + 1] = bucket.colors[src + 1] ?? 0;
      colors[dst + 2] = bucket.colors[src + 2] ?? 0;
    }
    return { colors, count };
  };
  return [copySlice(0, mid), copySlice(mid, bucket.count - mid)];
}

function buildMedianCutPalette(rgba: Uint8ClampedArray): Uint8Array {
  const sampled = sampleFrameColors(rgba);
  const initialCount = Math.floor(sampled.length / 3);
  const palette = new Uint8Array(256 * 3);
  if (initialCount === 0) return palette;

  const buckets: ColorBucket[] = [{ colors: sampled, count: initialCount }];
  while (buckets.length < 256) {
    let bestIndex = -1;
    let bestScore = -1;
    let bestChannel: 0 | 1 | 2 = 0;
    for (let i = 0; i < buckets.length; i++) {
      const bucket = buckets[i];
      if (bucket === undefined || bucket.count < 2) continue;
      const { channel, span } = channelRange(bucket);
      const score = span * bucket.count;
      if (score > bestScore) {
        bestScore = score;
        bestIndex = i;
        bestChannel = channel;
      }
    }
    if (bestIndex === -1 || bestScore <= 0) break;
    const chosen = buckets[bestIndex];
    if (chosen === undefined) break;
    const [left, right] = splitBucket(chosen, bestChannel);
    buckets.splice(bestIndex, 1, left, right);
  }

  for (let i = 0; i < buckets.length && i < 256; i++) {
    const bucket = buckets[i];
    if (bucket === undefined || bucket.count === 0) continue;
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    for (let j = 0; j < bucket.count; j++) {
      sumR += bucket.colors[j * 3] ?? 0;
      sumG += bucket.colors[j * 3 + 1] ?? 0;
      sumB += bucket.colors[j * 3 + 2] ?? 0;
    }
    palette[i * 3] = Math.round(sumR / bucket.count);
    palette[i * 3 + 1] = Math.round(sumG / bucket.count);
    palette[i * 3 + 2] = Math.round(sumB / bucket.count);
  }
  return palette;
}

function nearestColor(
  r: number,
  g: number,
  b: number,
  palette: Uint8Array,
): number {
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < 256; i++) {
    const dr = r - (palette[i * 3] ?? 0);
    const dg = g - (palette[i * 3 + 1] ?? 0);
    const db = b - (palette[i * 3 + 2] ?? 0);
    const dist = dr * dr * 2 + dg * dg * 4 + db * db;
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
      if (dist === 0) break;
    }
  }
  return best;
}

function mapPixelsToPalette(
  rgba: Uint8ClampedArray,
  pixelCount: number,
  palette: Uint8Array,
): Uint8Array {
  // 5-bit-per-channel LUT (32768 entries) caches palette matches so 720p frames
  // quantize in milliseconds without repeated 256-entry scans.
  const cache = new Int16Array(32768).fill(-1);
  const indexed = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i++) {
    const off = i * 4;
    const r = rgba[off] ?? 0;
    const g = rgba[off + 1] ?? 0;
    const b = rgba[off + 2] ?? 0;
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let match = cache[key] ?? -1;
    if (match === -1) {
      match = nearestColor(r, g, b, palette);
      cache[key] = match;
    }
    indexed[i] = match;
  }
  return indexed;
}

function lzwCompress(indices: Uint8Array, minCodeSize: number): Uint8Array {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  const maxTableSize = 4096;

  // Compact open-addressed hash table (size 8192) mapping (prefix<<8 | k) -> code.
  const tableKeys = new Int32Array(8192).fill(-1);
  const tableVals = new Uint16Array(8192);
  let nextCode = eoiCode + 1;
  let codeSize = minCodeSize + 1;

  const subBlocks: number[] = [];
  const blockBuf = new Uint8Array(255);
  let blockLen = 0;
  let bitAcc = 0;
  let bitCount = 0;

  const flushBlock = (): void => {
    if (blockLen === 0) return;
    subBlocks.push(blockLen);
    for (let i = 0; i < blockLen; i++) subBlocks.push(blockBuf[i] ?? 0);
    blockLen = 0;
  };

  const pushByte = (byte: number): void => {
    blockBuf[blockLen++] = byte;
    if (blockLen === 255) flushBlock();
  };

  const emitCode = (code: number): void => {
    bitAcc |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      pushByte(bitAcc & 0xff);
      bitAcc >>>= 8;
      bitCount -= 8;
    }
  };

  const resetTable = (): void => {
    tableKeys.fill(-1);
    nextCode = eoiCode + 1;
    codeSize = minCodeSize + 1;
  };

  emitCode(clearCode);
  let prefix = indices[0] ?? 0;
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i] ?? 0;
    const key = (prefix << 8) | k;
    let slot = ((key * 2654435761) >>> 19) & 8191;
    let found = -1;
    while (tableKeys[slot] !== -1) {
      if (tableKeys[slot] === key) {
        found = tableVals[slot] ?? -1;
        break;
      }
      slot = (slot + 1) & 8191;
    }
    if (found !== -1) {
      prefix = found;
      continue;
    }
    emitCode(prefix);
    if (nextCode < maxTableSize) {
      tableKeys[slot] = key;
      tableVals[slot] = nextCode++;
      if (nextCode > 1 << codeSize && codeSize < 12) codeSize++;
    } else {
      emitCode(clearCode);
      resetTable();
    }
    prefix = k;
  }

  emitCode(prefix);
  // If the final pixel code lets the decoder reach a code-width boundary, it
  // increments its read width before reading the end-of-information code.
  if (nextCode === 1 << codeSize && codeSize < 12) codeSize++;
  emitCode(eoiCode);
  if (bitCount > 0) pushByte(bitAcc & 0xff);
  flushBlock();
  subBlocks.push(0); // block terminator
  return new Uint8Array(subBlocks);
}

function writeU16LE(out: number[], value: number): void {
  out.push(value & 0xff, (value >>> 8) & 0xff);
}

export interface GifStreamEncoder {
  /** Quantizes and LZW-compresses a single RGBA frame immediately. */
  readonly addFrame: (frame: GifFrameInput) => void;
  /** Finalizes the GIF89a container with its trailer byte. */
  readonly finish: () => Uint8Array;
}

function encodeFrameChunk(
  width: number,
  height: number,
  frame: GifFrameInput,
): Uint8Array {
  const pixelCount = width * height;
  if (frame.rgba.length < pixelCount * 4) {
    throw new Error('GIF frame buffer is smaller than width * height * 4.');
  }
  const delayCs = Math.max(2, Math.round(frame.delayMs / 10));
  const palette = buildMedianCutPalette(frame.rgba);
  const indexed = mapPixelsToPalette(frame.rgba, pixelCount, palette);
  const minCodeSize = 8;
  const compressed = lzwCompress(indexed, minCodeSize);

  const header: number[] = [];
  // Graphic Control Extension
  header.push(0x21, 0xf9, 0x04, 0x04);
  writeU16LE(header, delayCs);
  header.push(0x00, 0x00);
  // Image Descriptor with 256-color local palette (0x87)
  header.push(0x2c);
  writeU16LE(header, 0);
  writeU16LE(header, 0);
  writeU16LE(header, width);
  writeU16LE(header, height);
  header.push(0x87);

  const chunk = new Uint8Array(
    header.length + palette.byteLength + 1 + compressed.byteLength,
  );
  let offset = 0;
  chunk.set(header, offset);
  offset += header.length;
  chunk.set(palette, offset);
  offset += palette.byteLength;
  chunk[offset++] = minCodeSize;
  chunk.set(compressed, offset);
  return chunk;
}

/**
 * Creates an incremental looping GIF89a encoder that compresses each frame
 * immediately so raw RGBA buffers are never retained across the export.
 */
export function createGifEncoder(
  width: number,
  height: number,
): GifStreamEncoder {
  if (width <= 0 || height <= 0)
    throw new Error('Cannot encode a GIF with non-positive dimensions.');

  const header: number[] = [
    0x47,
    0x49,
    0x46,
    0x38,
    0x39,
    0x61, // "GIF89a"
  ];
  writeU16LE(header, width);
  writeU16LE(header, height);
  // No global color table (each frame carries an optimal local 256-color palette).
  header.push(0x70, 0x00, 0x00);
  // NETSCAPE2.0 infinite loop application extension
  header.push(
    0x21,
    0xff,
    0x0b,
    0x4e,
    0x45,
    0x54,
    0x53,
    0x43,
    0x41,
    0x50,
    0x45,
    0x32,
    0x2e,
    0x30,
    0x03,
    0x01,
    0x00,
    0x00,
    0x00,
  );

  const headerBytes = new Uint8Array(header);
  const chunks: Uint8Array[] = [headerBytes];
  let totalBytes = headerBytes.byteLength;
  let frameCount = 0;

  return {
    addFrame(frame: GifFrameInput): void {
      const chunk = encodeFrameChunk(width, height, frame);
      chunks.push(chunk);
      totalBytes += chunk.byteLength;
      frameCount++;
    },
    finish(): Uint8Array {
      if (frameCount === 0)
        throw new Error('Cannot encode a GIF without frames.');
      const out = new Uint8Array(totalBytes + 1);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      out[offset] = 0x3b; // GIF Trailer
      return out;
    },
  };
}
