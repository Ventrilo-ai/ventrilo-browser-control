// Client-side local timelapse exporter: encodes 100% in the browser using
// WebCodecs VideoEncoder + our ISO BMFF MP4 muxer (MP4) or our incremental
// GIF89a LZW encoder (GIF). Never uploads bytes to any server.
import type { HistoryEntry } from '../../../src/monitor/index.ts';
import { renderTimelapseFrame, type LoadedFrameVisual } from './canvas.ts';
import { createGifEncoder } from './gif-encoder.ts';
import {
  exportFps,
  exportSampleTimestamps,
  ratioSpecs,
  sampleTimelapseFrame,
  timelapseFilename,
  type TimelapseExportFormat,
  type TimelapseSettings,
  type TimelapseTimeline,
} from './model.ts';
import { muxMp4, type Mp4Sample } from './mp4-muxer.ts';

export interface ExportProgress {
  readonly stage: string;
  readonly percent: number;
}

export interface ExportTimelapseParams {
  readonly format: TimelapseExportFormat;
  readonly timeline: TimelapseTimeline;
  readonly settings: TimelapseSettings;
  readonly taskTitle: string;
  readonly mainAgentName: string;
  readonly agentCount: number;
  /**
   * Resolves and decodes a step's screenshot to a settled state (`ready` or
   * `unavailable`) before its frames are rendered, never returning `loading`.
   */
  readonly resolveVisual: (
    entry: HistoryEntry,
    signal?: AbortSignal,
  ) => Promise<LoadedFrameVisual>;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: ExportProgress) => void;
}

export interface ExportTimelapseResult {
  readonly blob: Blob;
  readonly filename: string;
  readonly unavailableStepCount: number;
}

interface EncodedClip {
  readonly blob: Blob;
  readonly unavailableStepCount: number;
}

const drainStallTimeoutMs = 15_000;
const flushTimeoutMs = 30_000;

function bytesToBlob(bytes: Uint8Array, type: string): Blob {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy.buffer], { type });
}

function renderExportFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  elapsedSec: number,
  visuals: ReadonlyMap<string, LoadedFrameVisual>,
  params: ExportTimelapseParams,
): void {
  renderTimelapseFrame({
    ctx,
    width,
    height,
    elapsedSec,
    timeline: params.timeline,
    settings: params.settings,
    taskTitle: params.taskTitle,
    mainAgentName: params.mainAgentName,
    agentCount: params.agentCount,
    visuals,
  });
}

function makeCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function nextFrameYield(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new Error('Export was cancelled.');
}

function toUint8Array(source: AllowSharedBufferSource): Uint8Array {
  if (source instanceof Uint8Array) return source.slice();
  if (ArrayBuffer.isView(source))
    return new Uint8Array(
      source.buffer,
      source.byteOffset,
      source.byteLength,
    ).slice();
  return new Uint8Array(source).slice();
}

async function resolveH264Codec(
  width: number,
  height: number,
  fps: number,
  signal: AbortSignal | undefined,
): Promise<VideoEncoderConfig> {
  // All candidates use Level 4.0 (8,192 macroblocks/frame), which fits 1920x1080,
  // 1080x1920, and 1080x1080 at 30fps on both hardware and software encoders.
  const candidates = [
    'avc1.640028', // High Profile Level 4.0
    'avc1.4d4028', // Main Profile Level 4.0
    'avc1.42e028', // Constrained Baseline Profile Level 4.0
    'avc1.420028', // Baseline Profile Level 4.0
  ];
  for (const codec of candidates) {
    throwIfAborted(signal);
    const config: VideoEncoderConfig = {
      codec,
      width,
      height,
      bitrate: 6_000_000,
      framerate: fps,
      avc: { format: 'avc' },
    };
    const support = await VideoEncoder.isConfigSupported(config);
    if (support.supported === true) return config;
  }
  throw new Error(
    'This browser does not support local H.264 MP4 encoding. Export as a looping GIF instead.',
  );
}

/**
 * Keeps only the current and immediately previous step decoded during export
 * so memory stays bounded while ensuring every rendered step is fully settled.
 */
function createExportVisualWindow(
  resolveVisual: ExportTimelapseParams['resolveVisual'],
  signal: AbortSignal | undefined,
): {
  readonly ensureForTimestamp: (
    timeline: TimelapseTimeline,
    ratio: TimelapseSettings['ratio'],
    elapsedSec: number,
  ) => Promise<ReadonlyMap<string, LoadedFrameVisual>>;
  readonly requireAvailableStepCount: () => number;
} {
  const working = new Map<string, LoadedFrameVisual>();
  const displayedStepIds = new Set<string>();
  const unavailableStepIds = new Set<string>();

  async function ensureEntry(
    entry: HistoryEntry,
    isDisplayed: boolean,
  ): Promise<void> {
    let visual = working.get(entry.id);
    if (visual === undefined) {
      visual = await resolveVisual(entry, signal);
      throwIfAborted(signal);
      working.set(entry.id, visual);
    }
    if (isDisplayed) {
      displayedStepIds.add(entry.id);
      if (visual.kind !== 'ready') unavailableStepIds.add(entry.id);
    }
  }

  return {
    async ensureForTimestamp(timeline, ratio, elapsedSec) {
      const sampled = sampleTimelapseFrame({
        timeline,
        ratio,
        sizeOf: () => undefined,
        elapsedSec,
      });
      const needed = new Set<string>();
      if (sampled.displaySegment !== null) {
        needed.add(sampled.displaySegment.step.entry.id);
        await ensureEntry(sampled.displaySegment.step.entry, true);
      }
      if (sampled.previousStep !== null) {
        needed.add(sampled.previousStep.entry.id);
        await ensureEntry(sampled.previousStep.entry, false);
      }
      for (const id of working.keys()) {
        if (!needed.has(id)) working.delete(id);
      }
      return working;
    },
    requireAvailableStepCount() {
      if (
        displayedStepIds.size > 0 &&
        unavailableStepIds.size >= displayedStepIds.size
      ) {
        throw new Error(
          'All exported steps had unavailable screenshots. Reconnect the browser or hide unavailable steps before exporting.',
        );
      }
      return unavailableStepIds.size;
    },
  };
}

/** Races `encoder.flush()` against caller abort and a bounded stall timeout. */
async function flushEncoderBounded(
  encoder: VideoEncoder,
  signal: AbortSignal | undefined,
): Promise<void> {
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error !== undefined) reject(error);
      else resolve();
    };
    const onAbort = (): void => {
      if (encoder.state !== 'closed') encoder.close();
      finish(new Error('Export was cancelled.'));
    };
    const timer = setTimeout(() => {
      if (encoder.state !== 'closed') encoder.close();
      finish(
        new Error(
          'H.264 encoder timed out while finishing the video. Try exporting as GIF instead.',
        ),
      );
    }, flushTimeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    void encoder.flush().then(
      () => {
        finish();
      },
      (cause: unknown) => {
        finish(
          cause instanceof Error
            ? cause
            : new Error('H.264 encoder failed while finishing the video.'),
        );
      },
    );
  });
}

/**
 * Computes per-frame GIF centisecond delays from cumulative rounded timestamps
 * so 12fps clips preserve their exact selected total duration.
 */
export function gifFrameDelayMs(frameIndex: number, fps: number): number {
  const startCs = Math.round((frameIndex * 100) / fps);
  const endCs = Math.round(((frameIndex + 1) * 100) / fps);
  return Math.max(2, endCs - startCs) * 10;
}

async function exportMp4(params: ExportTimelapseParams): Promise<EncodedClip> {
  if (
    typeof VideoEncoder === 'undefined' ||
    typeof VideoFrame === 'undefined'
  ) {
    throw new Error(
      'Local MP4 encoding requires WebCodecs (Chrome 94+ / Edge / Safari 16.4+). Export as GIF instead.',
    );
  }
  throwIfAborted(params.signal);

  const spec = ratioSpecs[params.settings.ratio];
  const width = spec.width - (spec.width % 2);
  const height = spec.height - (spec.height % 2);
  const fps = exportFps('mp4');
  const timescale = 30_000;
  const ticksPerFrame = timescale / fps;
  const frameDurationUs = Math.round(1_000_000 / fps);
  const timestamps = exportSampleTimestamps(
    params.timeline.totalDurationSec,
    fps,
  );
  const totalFrames = timestamps.length;

  params.onProgress?.({ stage: 'Preparing H.264 encoder…', percent: 4 });
  const config = await resolveH264Codec(width, height, fps, params.signal);
  throwIfAborted(params.signal);

  const samples: Mp4Sample[] = [];
  const state: {
    avcDecoderConfig: Uint8Array | null;
    encoderFailure: Error | null;
  } = {
    avcDecoderConfig: null,
    encoderFailure: null,
  };

  const encoder = new VideoEncoder({
    output: (chunk, metadata) => {
      const desc = metadata?.decoderConfig?.description;
      if (state.avcDecoderConfig === null && desc !== undefined) {
        state.avcDecoderConfig = toUint8Array(desc);
      }
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      samples.push({
        data: bytes,
        durationTicks: ticksPerFrame,
        keyframe: chunk.type === 'key',
      });
    },
    error: (cause) => {
      state.encoderFailure =
        cause instanceof Error ? cause : new Error('H.264 encoding failed.');
    },
  });

  encoder.configure(config);
  const canvas = makeCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (ctx === null) {
    encoder.close();
    throw new Error('Could not initialize Canvas 2D context for export.');
  }

  const visualWindow = createExportVisualWindow(
    params.resolveVisual,
    params.signal,
  );

  const checkEncoderFailure = (): void => {
    if (state.encoderFailure !== null) throw state.encoderFailure;
  };

  async function yieldAndDrain(): Promise<void> {
    let lastQueue = encoder.encodeQueueSize;
    let lastProgressAt = Date.now();
    while (encoder.encodeQueueSize > 12) {
      throwIfAborted(params.signal);
      checkEncoderFailure();
      if (encoder.encodeQueueSize < lastQueue) {
        lastQueue = encoder.encodeQueueSize;
        lastProgressAt = Date.now();
      } else if (Date.now() - lastProgressAt > drainStallTimeoutMs) {
        throw new Error(
          'H.264 encoder stalled during export. Try exporting as GIF instead.',
        );
      }
      await nextFrameYield();
    }
    await nextFrameYield();
  }

  try {
    for (let i = 0; i < totalFrames; i++) {
      throwIfAborted(params.signal);
      checkEncoderFailure();

      const elapsedSec = timestamps[i] ?? 0;
      const visuals = await visualWindow.ensureForTimestamp(
        params.timeline,
        params.settings.ratio,
        elapsedSec,
      );
      throwIfAborted(params.signal);
      checkEncoderFailure();

      renderExportFrame(ctx, width, height, elapsedSec, visuals, params);

      const videoFrame = new VideoFrame(canvas, {
        timestamp: i * frameDurationUs,
        duration: frameDurationUs,
      });
      try {
        encoder.encode(videoFrame, { keyFrame: i % (fps * 2) === 0 });
      } finally {
        videoFrame.close();
      }

      if (i % 6 === 0) {
        const pct = Math.min(92, Math.round(8 + (i / totalFrames) * 84));
        params.onProgress?.({
          stage: `Encoding 1080p MP4 locally (${String(i + 1)}/${String(totalFrames)} frames)…`,
          percent: pct,
        });
        await yieldAndDrain();
      }
    }

    throwIfAborted(params.signal);
    checkEncoderFailure();
    params.onProgress?.({ stage: 'Muxing MP4 container…', percent: 95 });
    await flushEncoderBounded(encoder, params.signal);
    throwIfAborted(params.signal);
    checkEncoderFailure();
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }

  if (state.avcDecoderConfig === null) {
    throw new Error(
      'The browser H.264 encoder did not emit decoder configuration.',
    );
  }

  const unavailableStepCount = visualWindow.requireAvailableStepCount();
  const mp4Bytes = muxMp4({
    width,
    height,
    timescale,
    avcDecoderConfig: state.avcDecoderConfig,
    samples,
  });
  return {
    blob: bytesToBlob(mp4Bytes, 'video/mp4'),
    unavailableStepCount,
  };
}

async function exportGif(params: ExportTimelapseParams): Promise<EncodedClip> {
  throwIfAborted(params.signal);
  const spec = ratioSpecs[params.settings.ratio];
  const maxEdge = 640;
  const scale = Math.min(1, maxEdge / Math.max(spec.width, spec.height));
  const width = Math.max(2, Math.round((spec.width * scale) / 2) * 2);
  const height = Math.max(2, Math.round((spec.height * scale) / 2) * 2);
  const fps = exportFps('gif');
  const timestamps = exportSampleTimestamps(
    params.timeline.totalDurationSec,
    fps,
  );
  const totalFrames = timestamps.length;

  const canvas = makeCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (ctx === null)
    throw new Error('Could not initialize Canvas 2D context for GIF export.');

  const gif = createGifEncoder(width, height);
  const visualWindow = createExportVisualWindow(
    params.resolveVisual,
    params.signal,
  );

  for (let i = 0; i < totalFrames; i++) {
    throwIfAborted(params.signal);

    const elapsedSec = timestamps[i] ?? 0;
    const visuals = await visualWindow.ensureForTimestamp(
      params.timeline,
      params.settings.ratio,
      elapsedSec,
    );
    throwIfAborted(params.signal);

    renderExportFrame(ctx, width, height, elapsedSec, visuals, params);

    const imageData = ctx.getImageData(0, 0, width, height);
    gif.addFrame({ rgba: imageData.data, delayMs: gifFrameDelayMs(i, fps) });

    const pct = Math.min(96, Math.round(5 + ((i + 1) / totalFrames) * 91));
    params.onProgress?.({
      stage: `Encoding GIF locally (${String(i + 1)}/${String(totalFrames)} frames)…`,
      percent: pct,
    });
    await nextFrameYield();
  }

  throwIfAborted(params.signal);
  const unavailableStepCount = visualWindow.requireAvailableStepCount();
  return {
    blob: bytesToBlob(gif.finish(), 'image/gif'),
    unavailableStepCount,
  };
}

export async function exportTimelapse(
  params: ExportTimelapseParams,
): Promise<ExportTimelapseResult> {
  const filename = timelapseFilename(
    params.taskTitle,
    params.settings.ratio,
    params.format,
  );
  const encoded =
    params.format === 'mp4' ? await exportMp4(params) : await exportGif(params);
  throwIfAborted(params.signal);
  params.onProgress?.({ stage: 'Preparing download…', percent: 100 });
  return {
    blob: encoded.blob,
    filename,
    unavailableStepCount: encoded.unavailableStepCount,
  };
}
