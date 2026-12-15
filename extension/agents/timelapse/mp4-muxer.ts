// Minimal, standards-compliant ISO BMFF MP4 muxer for single-track H.264
// (AVCC) streams produced by the browser's WebCodecs VideoEncoder.
// Pure TypeScript, zero external dependencies, deterministic output.

export interface Mp4Sample {
  readonly data: Uint8Array;
  /** Sample presentation duration in timescale ticks. */
  readonly durationTicks: number;
  readonly keyframe: boolean;
}

export interface Mp4MuxInput {
  readonly width: number;
  readonly height: number;
  readonly timescale: number;
  /** Raw avcC box payload from WebCodecs decoderConfig.description. */
  readonly avcDecoderConfig: Uint8Array;
  readonly samples: readonly Mp4Sample[];
}

function ascii(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u16(value: number): Uint8Array {
  const buf = new Uint8Array(2);
  new DataView(buf.buffer).setUint16(0, value, false);
  return buf;
}

function u32(value: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value >>> 0, false);
  return buf;
}

function box(type: string, ...payloads: readonly Uint8Array[]): Uint8Array {
  let size = 8;
  for (const payload of payloads) size += payload.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, size, false);
  out.set(ascii(type), 4);
  let offset = 8;
  for (const payload of payloads) {
    out.set(payload, offset);
    offset += payload.length;
  }
  return out;
}

function fullBox(
  type: string,
  version: number,
  flags: number,
  ...payloads: readonly Uint8Array[]
): Uint8Array {
  const header = new Uint8Array(4);
  header[0] = version & 0xff;
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return box(type, header, ...payloads);
}

const identityMatrix = concatBytes([
  u32(0x00010000),
  u32(0),
  u32(0),
  u32(0),
  u32(0x00010000),
  u32(0),
  u32(0),
  u32(0),
  u32(0x40000000),
]);

function buildFtyp(): Uint8Array {
  return box(
    'ftyp',
    ascii('isom'),
    u32(0x00000200),
    ascii('isom'),
    ascii('iso2'),
    ascii('avc1'),
    ascii('mp41'),
  );
}

function buildMvhd(timescale: number, durationTicks: number): Uint8Array {
  return fullBox(
    'mvhd',
    0,
    0,
    u32(0), // creation_time
    u32(0), // modification_time
    u32(timescale),
    u32(durationTicks),
    u32(0x00010000), // rate 1.0
    u16(0x0100), // volume 1.0
    new Uint8Array(10), // reserved
    identityMatrix,
    new Uint8Array(24), // pre_defined
    u32(2), // next_track_ID
  );
}

function buildTkhd(
  width: number,
  height: number,
  durationTicks: number,
): Uint8Array {
  // Flags 0x000003: track_enabled | track_in_movie
  return fullBox(
    'tkhd',
    0,
    3,
    u32(0),
    u32(0),
    u32(1), // track_ID
    u32(0), // reserved
    u32(durationTicks),
    new Uint8Array(8), // reserved
    u16(0), // layer
    u16(0), // alternate_group
    u16(0), // volume (video = 0)
    u16(0), // reserved
    identityMatrix,
    u32((width & 0xffff) << 16), // 16.16 fixed-point width
    u32((height & 0xffff) << 16), // 16.16 fixed-point height
  );
}

function buildMdhd(timescale: number, durationTicks: number): Uint8Array {
  return fullBox(
    'mdhd',
    0,
    0,
    u32(0),
    u32(0),
    u32(timescale),
    u32(durationTicks),
    u16(0x55c4), // language: 'und'
    u16(0),
  );
}

function buildHdlr(): Uint8Array {
  return fullBox(
    'hdlr',
    0,
    0,
    u32(0),
    ascii('vide'),
    new Uint8Array(12),
    ascii('Ventrilo Video\0'),
  );
}

function buildDinf(): Uint8Array {
  const urlBox = fullBox('url ', 0, 1); // self-contained flag
  const dref = fullBox('dref', 0, 0, u32(1), urlBox);
  return box('dinf', dref);
}

function buildStsd(
  width: number,
  height: number,
  avcDecoderConfig: Uint8Array,
): Uint8Array {
  const compressorName = new Uint8Array(32);
  const avcC = box('avcC', avcDecoderConfig);
  const avc1 = box(
    'avc1',
    new Uint8Array(6), // reserved
    u16(1), // data_reference_index
    new Uint8Array(16), // pre_defined + reserved
    u16(width),
    u16(height),
    u32(0x00480000), // 72 dpi horiz
    u32(0x00480000), // 72 dpi vert
    u32(0), // reserved
    u16(1), // frame_count
    compressorName,
    u16(0x0018), // depth 24-bit
    u16(0xffff), // pre_defined -1
    avcC,
  );
  return fullBox('stsd', 0, 0, u32(1), avc1);
}

function buildStts(samples: readonly Mp4Sample[]): Uint8Array {
  const runs: { count: number; delta: number }[] = [];
  for (const sample of samples) {
    const delta = Math.max(1, Math.round(sample.durationTicks));
    const prev = runs.at(-1);
    if (prev?.delta === delta) prev.count++;
    else runs.push({ count: 1, delta });
  }
  const parts: Uint8Array[] = [u32(runs.length)];
  for (const run of runs) parts.push(u32(run.count), u32(run.delta));
  return fullBox('stts', 0, 0, ...parts);
}

function buildStss(samples: readonly Mp4Sample[]): Uint8Array {
  const syncIndices: number[] = [];
  for (let i = 0; i < samples.length; i++) {
    if (samples[i]?.keyframe === true) syncIndices.push(i + 1);
  }
  const parts: Uint8Array[] = [u32(syncIndices.length)];
  for (const idx of syncIndices) parts.push(u32(idx));
  return fullBox('stss', 0, 0, ...parts);
}

function buildStsc(sampleCount: number): Uint8Array {
  // All samples in one contiguous chunk inside mdat.
  return fullBox('stsc', 0, 0, u32(1), u32(1), u32(sampleCount), u32(1));
}

function buildStsz(samples: readonly Mp4Sample[]): Uint8Array {
  const parts: Uint8Array[] = [u32(0), u32(samples.length)];
  for (const sample of samples) parts.push(u32(sample.data.length));
  return fullBox('stsz', 0, 0, ...parts);
}

function buildStco(chunkOffset: number): Uint8Array {
  return fullBox('stco', 0, 0, u32(1), u32(chunkOffset));
}

/**
 * Muxes encoded AVCC H.264 samples into a single-track ISO BMFF `.mp4` file.
 * Places `ftyp`, `mdat`, then `moov` so chunk offsets are known in one pass.
 */
export function muxMp4(input: Mp4MuxInput): Uint8Array {
  if (input.samples.length === 0)
    throw new Error('Cannot build an MP4 without encoded video frames.');
  if (input.avcDecoderConfig.length === 0)
    throw new Error('Missing H.264 decoder configuration (avcC).');

  let durationTicks = 0;
  for (const sample of input.samples)
    durationTicks += Math.max(1, Math.round(sample.durationTicks));

  const ftyp = buildFtyp();
  const samplePayload = concatBytes(input.samples.map((sample) => sample.data));
  const mdat = box('mdat', samplePayload);
  // First sample starts right after ftyp + mdat's 8-byte box header.
  const mdatDataOffset = ftyp.length + 8;

  const stbl = box(
    'stbl',
    buildStsd(input.width, input.height, input.avcDecoderConfig),
    buildStts(input.samples),
    buildStss(input.samples),
    buildStsc(input.samples.length),
    buildStsz(input.samples),
    buildStco(mdatDataOffset),
  );
  const vmhd = fullBox('vmhd', 0, 1, new Uint8Array(8));
  const minf = box('minf', vmhd, buildDinf(), stbl);
  const mdia = box(
    'mdia',
    buildMdhd(input.timescale, durationTicks),
    buildHdlr(),
    minf,
  );
  const trak = box(
    'trak',
    buildTkhd(input.width, input.height, durationTicks),
    mdia,
  );
  const moov = box('moov', buildMvhd(input.timescale, durationTicks), trak);

  return concatBytes([ftyp, mdat, moov]);
}
