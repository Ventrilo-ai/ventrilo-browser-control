// Pure Canvas 2D / OffscreenCanvas WYSIWYG frame renderer for Ventrilo
// Timelapse Studio. Shared by the live 60fps preview canvas, the WebCodecs
// MP4 exporter, and the GIF89a exporter — zero external network fetches.
import { pointerArt } from '../../agent-pointer.ts';
import {
  formatTimecode,
  gridDimensions,
  resolveActionPoints,
  sampleActionPointer,
  sampleGridFrameState,
  sampleTimelapseFrame,
  type CameraPose,
  type FrameDimensions,
  type GridTileState,
  type TimelapseAgent,
  type TimelapseLayoutMode,
  type TimelapseSettings,
  type TimelapseStep,
  type TimelapseTheme,
  type TimelapseTimeline,
} from './model.ts';

export type RenderContext2D =
  CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export type LoadedFrameVisual =
  | { readonly kind: 'loading' }
  | {
      readonly kind: 'ready';
      readonly image: CanvasImageSource;
      readonly width: number;
      readonly height: number;
    }
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface FrameRenderParams {
  readonly ctx: RenderContext2D;
  readonly width: number;
  readonly height: number;
  readonly elapsedSec: number;
  readonly timeline: TimelapseTimeline;
  readonly settings: TimelapseSettings;
  readonly taskTitle: string;
  readonly mainAgentName: string;
  readonly agentCount: number;
  readonly visuals: ReadonlyMap<string, LoadedFrameVisual>;
  readonly layoutMode?: TimelapseLayoutMode | undefined;
  readonly agents?: readonly TimelapseAgent[] | undefined;
}

export type RenderTimelapseFrameParams = FrameRenderParams;

const ventriloIconPath =
  'M0.0170898 0.00976562V10.8983L6.54699 17.4527V6.56418L0.0170898 0.00976562ZM13.0769 10.8983L6.54699 17.4527L13.0769 24.0072L19.6068 17.4527V6.56418L13.0769 0.00976562V10.8983Z';
const cachedPaths = new Map<string, Path2D>();

function cachedPath(svgPath: string): Path2D {
  let path = cachedPaths.get(svgPath);
  if (path === undefined) {
    path = new Path2D(svgPath);
    cachedPaths.set(svgPath, path);
  }
  return path;
}

const uiFont =
  "Inter, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif";
const monoFont = 'ui-monospace, Menlo, monospace';

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

function roundedRectPath(ctx: RenderContext2D, r: Rect, radius: number): void {
  const rad = Math.max(0, Math.min(radius, r.w / 2, r.h / 2));
  ctx.beginPath();
  ctx.roundRect(r.x, r.y, r.w, r.h, rad);
}

function fitRect(container: Rect, aspect: number): Rect {
  const containerAspect = container.w / Math.max(1, container.h);
  let w = container.w;
  let h = container.h;
  if (containerAspect > aspect) {
    w = h * aspect;
  } else {
    h = w / aspect;
  }
  return {
    x: container.x + (container.w - w) * 0.5,
    y: container.y + (container.h - h) * 0.5,
    w,
    h,
  };
}

function truncateLine(
  ctx: RenderContext2D,
  text: string,
  maxWidth: number,
): string {
  if (text === '' || ctx.measureText(text).width <= maxWidth) return text;
  let trimmed = text;
  while (trimmed.length > 1 && ctx.measureText(`${trimmed}…`).width > maxWidth)
    trimmed = trimmed.slice(0, -1).trimEnd();
  return `${trimmed}…`;
}

function wrapLines(
  ctx: RenderContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): readonly string[] {
  const words = text.trim().split(/\s+/u);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const candidate = current === '' ? word : `${current} ${word}`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current !== '') {
      lines.push(current);
      if (lines.length >= maxLines) return lines;
    }
    current = word;
  }
  if (current !== '' && lines.length < maxLines) lines.push(current);
  return lines;
}

function drawBackdrop(
  ctx: RenderContext2D,
  w: number,
  h: number,
  theme: TimelapseTheme,
): void {
  ctx.save();
  const base = ctx.createLinearGradient(0, 0, w, h);
  if (theme === 'light') {
    base.addColorStop(0, '#f8fafc');
    base.addColorStop(0.55, '#eef2ff');
    base.addColorStop(1, '#f1f5f9');
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, w, h);

    const g1 = ctx.createRadialGradient(
      w * 0.2,
      h * 0.15,
      0,
      w * 0.2,
      h * 0.15,
      Math.max(w, h) * 0.55,
    );
    g1.addColorStop(0, 'rgba(124, 58, 237, 0.14)');
    g1.addColorStop(1, 'rgba(124, 58, 237, 0)');
    ctx.fillStyle = g1;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
    return;
  }

  base.addColorStop(0, '#090d1a');
  base.addColorStop(0.52, '#131129');
  base.addColorStop(1, '#0c1426');
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, w, h);

  const g1 = ctx.createRadialGradient(
    w * 0.18,
    h * 0.2,
    0,
    w * 0.18,
    h * 0.2,
    Math.max(w, h) * 0.55,
  );
  g1.addColorStop(0, 'rgba(124, 58, 237, 0.42)');
  g1.addColorStop(1, 'rgba(124, 58, 237, 0)');
  ctx.fillStyle = g1;
  ctx.fillRect(0, 0, w, h);

  const g2 = ctx.createRadialGradient(
    w * 0.84,
    h * 0.8,
    0,
    w * 0.84,
    h * 0.8,
    Math.max(w, h) * 0.5,
  );
  g2.addColorStop(0, 'rgba(56, 189, 248, 0.22)');
  g2.addColorStop(1, 'rgba(56, 189, 248, 0)');
  ctx.fillStyle = g2;
  ctx.fillRect(0, 0, w, h);
  ctx.restore();
}

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

function rippleAlpha(t: number, peak: number, maxAlpha: number): number {
  return t < peak
    ? (t / peak) * maxAlpha
    : (1 - (t - peak) / (1 - peak)) * maxAlpha;
}

function drawLayeredRipple(
  ctx: RenderContext2D,
  x: number,
  y: number,
  progress: number,
  accentHex: string,
  unit: number,
): void {
  ctx.save();

  const glowT = Math.min(1, progress / 0.8);
  const glowAlpha = rippleAlpha(glowT, 0.2, 0.38);
  const glowRadius = (10 + easeOutCubic(glowT) * 28) * unit;
  if (glowAlpha > 0.01) {
    const grad = ctx.createRadialGradient(x, y, 0, x, y, glowRadius);
    grad.addColorStop(0, accentHex);
    grad.addColorStop(1, 'rgba(124, 58, 237, 0)');
    ctx.globalAlpha = Math.max(0, glowAlpha);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, glowRadius, 0, Math.PI * 2);
    ctx.fill();
  }

  const strokeRing = (radius: number, alpha: number, width: number): void => {
    if (alpha <= 0.01) return;
    ctx.globalAlpha = Math.max(0, alpha);
    ctx.strokeStyle = accentHex;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.stroke();
  };

  strokeRing(
    (7 + easeOutCubic(progress) * 32) * unit,
    rippleAlpha(progress, 0.14, 0.72),
    Math.max(1.2, 1.6 * unit),
  );

  if (progress > 0.14) {
    const p2 = (progress - 0.14) / 0.86;
    strokeRing(
      (6 + easeOutCubic(p2) * 27) * unit,
      rippleAlpha(p2, 0.18, 0.45),
      Math.max(1, 1.1 * unit),
    );
  }
  ctx.restore();
}

function drawVentriloPointer(
  ctx: RenderContext2D,
  x: number,
  y: number,
  scale: number,
  tiltDeg: number,
  pressScale: number,
  arrowColor: string,
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  ctx.rotate((tiltDeg * Math.PI) / 180);
  ctx.scale(pressScale, pressScale);

  // White badge circle with subtle drop shadow
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.30)';
  ctx.shadowBlur = 4;
  ctx.shadowOffsetY = 1.5;
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#e4e4e7';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(
    pointerArt.badge.x,
    pointerArt.badge.y,
    pointerArt.badge.radius,
    0,
    Math.PI * 2,
  );
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  // Ventrilo geometric icon inside badge
  const logoSize = 10.3;
  ctx.save();
  ctx.translate(
    pointerArt.badge.x - logoSize / 2,
    pointerArt.badge.y - logoSize / 2,
  );
  ctx.scale(logoSize / 32, logoSize / 32);
  ctx.fillStyle = '#18181b';
  ctx.fill(cachedPath(pointerArt.logoPath));
  ctx.restore();

  // Stemless arrow with tip at exact (0, 0)
  const arrowScale = 20 / 24;
  const arrowTip = 4 * arrowScale;
  ctx.save();
  ctx.translate(-arrowTip, -arrowTip);
  ctx.scale(arrowScale, arrowScale);
  ctx.shadowColor = 'rgba(124, 58, 237, 0.65)';
  ctx.shadowBlur = 8;
  const arrowPath = cachedPath(pointerArt.arrowPath);
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 3.2;
  ctx.lineJoin = 'round';
  ctx.stroke(arrowPath);
  ctx.fillStyle = arrowColor;
  ctx.fill(arrowPath);
  ctx.restore();

  ctx.restore();
}

function drawCornerPill(
  ctx: RenderContext2D,
  frame: Rect,
  text: string,
  dotColor: string,
  unit: number,
): void {
  ctx.save();
  const fontSize = Math.max(10, Math.round(11 * unit));
  ctx.font = `600 ${String(fontSize)}px ${uiFont}`;
  const label = truncateLine(ctx, text, frame.w * 0.48);
  const padX = 9 * unit;
  const dotR = 3.2 * unit;
  const textW = ctx.measureText(label).width;
  const pillW = padX * 2 + dotR * 2 + 6 * unit + textW;
  const pillH = 22 * unit;
  const rect: Rect = {
    x: frame.x + 10 * unit,
    y: frame.y + 10 * unit,
    w: pillW,
    h: pillH,
  };
  roundedRectPath(ctx, rect, pillH / 2);
  ctx.fillStyle = 'rgba(2, 6, 23, 0.74)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = dotColor;
  ctx.beginPath();
  ctx.arc(rect.x + padX + dotR, rect.y + pillH / 2, dotR, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#f8fafc';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, rect.x + padX + dotR * 2 + 6 * unit, rect.y + pillH / 2);
  ctx.restore();
}

interface PaneDrawArgs {
  readonly ctx: RenderContext2D;
  readonly slot: Rect;
  readonly step: TimelapseStep;
  readonly previousStep: TimelapseStep | null;
  readonly visual: LoadedFrameVisual | undefined;
  readonly camera: CameraPose;
  readonly localProgress: number;
  readonly arcSign: -1 | 1;
  readonly pointerColor: string;
  readonly showAgentPill: boolean;
  readonly isLight: boolean;
  readonly unit: number;
}

function drawStepPointer(params: {
  readonly ctx: RenderContext2D;
  readonly step: TimelapseStep;
  readonly previousStep: TimelapseStep | null;
  readonly visualWidth: number;
  readonly visualHeight: number;
  readonly fitted: Rect;
  readonly localProgress: number;
  readonly arcSign: -1 | 1;
  readonly pointerColor: string;
  readonly unit: number;
}): void {
  const {
    ctx,
    step,
    previousStep,
    visualWidth,
    visualHeight,
    fitted,
    localProgress,
    arcSign,
    pointerColor,
    unit,
  } = params;
  const points = resolveActionPoints(step.action, visualWidth, visualHeight);
  if (points.length === 0) return;
  const prevPoints =
    previousStep !== null
      ? resolveActionPoints(previousStep.action, visualWidth, visualHeight)
      : [];
  const from = prevPoints.at(-1) ?? { x: 24, y: 28 };
  const sample = sampleActionPointer({
    from,
    points,
    localProgress,
    arcSign,
  });
  if (sample === null) return;
  const targetPxX = fitted.x + (sample.targetX / 100) * fitted.w;
  const targetPxY = fitted.y + (sample.targetY / 100) * fitted.h;
  if (sample.rippleProgress !== null) {
    drawLayeredRipple(
      ctx,
      targetPxX,
      targetPxY,
      sample.rippleProgress,
      pointerColor,
      unit,
    );
  }
  const ptrPxX = fitted.x + (sample.x / 100) * fitted.w;
  const ptrPxY = fitted.y + (sample.y / 100) * fitted.h;
  drawVentriloPointer(
    ctx,
    ptrPxX,
    ptrPxY,
    Math.max(0.75, 1.05 * unit),
    sample.tiltDeg,
    sample.pressScale,
    pointerColor,
  );
}

function drawSitePane(args: PaneDrawArgs): void {
  const {
    ctx,
    slot,
    step,
    previousStep,
    visual,
    camera,
    localProgress,
    arcSign,
    pointerColor,
    showAgentPill,
    isLight,
    unit,
  } = args;

  const imgAspect =
    visual?.kind === 'ready' && visual.height > 0
      ? visual.width / visual.height
      : 16 / 10;
  const frameRect = fitRect(slot, imgAspect);
  const radius = Math.round(12 * unit);

  // Subtle elevation shadow beneath the rock-steady site window
  ctx.save();
  ctx.shadowColor = isLight ? 'rgba(15, 23, 42, 0.18)' : 'rgba(2, 6, 23, 0.58)';
  ctx.shadowBlur = 28 * unit;
  ctx.shadowOffsetY = 10 * unit;
  roundedRectPath(ctx, frameRect, radius);
  ctx.fillStyle = '#0f172a';
  ctx.fill();
  ctx.restore();

  ctx.save();
  roundedRectPath(ctx, frameRect, radius);
  ctx.clip();

  ctx.fillStyle = '#0b1220';
  ctx.fillRect(frameRect.x, frameRect.y, frameRect.w, frameRect.h);

  if (visual?.kind === 'ready') {
    const fitted = fitRect(
      frameRect,
      visual.width / Math.max(1, visual.height),
    );

    // Inner-pane continuous camera transform (keeps outer rounded frame steady)
    ctx.save();
    const cx = frameRect.x + frameRect.w / 2;
    const cy = frameRect.y + frameRect.h / 2;
    ctx.translate(cx, cy);
    ctx.scale(camera.scale, camera.scale);
    ctx.translate(
      (camera.tx / 100) * frameRect.w - cx,
      (camera.ty / 100) * frameRect.h - cy,
    );

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(visual.image, fitted.x, fitted.y, fitted.w, fitted.h);

    drawStepPointer({
      ctx,
      step,
      previousStep,
      visualWidth: visual.width,
      visualHeight: visual.height,
      fitted,
      localProgress,
      arcSign,
      pointerColor,
      unit,
    });
    ctx.restore();
  } else {
    ctx.fillStyle = '#94a3b8';
    ctx.font = `500 ${String(Math.round(13 * unit))}px ${uiFont}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const message =
      visual?.kind === 'unavailable'
        ? visual.reason
        : 'Loading screenshot from Chrome…';
    ctx.fillText(
      truncateLine(ctx, message, frameRect.w - 32 * unit),
      frameRect.x + frameRect.w / 2,
      frameRect.y + frameRect.h / 2,
    );
  }

  if (showAgentPill) {
    drawCornerPill(ctx, frameRect, step.agentName, step.agentAccent, unit);
  }

  roundedRectPath(ctx, frameRect, radius);
  ctx.strokeStyle = isLight
    ? 'rgba(15, 23, 42, 0.10)'
    : 'rgba(255, 255, 255, 0.12)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();
}

function drawVentriloWordmark(
  ctx: RenderContext2D,
  options: {
    readonly x: number;
    readonly y: number;
    readonly align: 'right' | 'center';
    readonly fontSize: number;
    readonly iconH: number;
    readonly gap: number;
    readonly accentColor: string;
    readonly textColor: string;
  },
): void {
  const word = 'ventrilo.ai';
  ctx.font = `600 ${String(options.fontSize)}px ${uiFont}`;
  const iconScale = options.iconH / 24;
  const iconW = 20 * iconScale;
  const totalW = ctx.measureText(word).width + options.gap + iconW;
  const startX =
    options.align === 'center' ? options.x - totalW / 2 : options.x - totalW;

  ctx.save();
  ctx.translate(startX, options.y - options.iconH / 2);
  ctx.scale(iconScale, iconScale);
  ctx.fillStyle = options.accentColor;
  ctx.fill(cachedPath(ventriloIconPath));
  ctx.restore();

  ctx.fillStyle = options.textColor;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(word, startX + iconW + options.gap, options.y);
}

function drawColophon(
  ctx: RenderContext2D,
  rect: Rect,
  taskTitle: string,
  isLight: boolean,
  unit: number,
): void {
  const cy = rect.y + rect.h / 2;
  const mutedColor = isLight ? '#475569' : '#cbd5e1';
  const accentColor = isLight ? '#7c3aed' : '#a78bfa';

  ctx.save();
  const fontSize = Math.max(10, Math.round(12 * unit));
  ctx.font = `500 ${String(fontSize)}px ${uiFont}`;
  ctx.fillStyle = mutedColor;
  ctx.globalAlpha = isLight ? 0.65 : 0.6;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';

  const maxTitleW = Math.max(80, rect.w - 115 * unit);
  ctx.fillText(truncateLine(ctx, taskTitle, maxTitleW), rect.x, cy);

  drawVentriloWordmark(ctx, {
    x: rect.x + rect.w,
    y: cy,
    align: 'right',
    fontSize,
    iconH: 12 * unit,
    gap: 5 * unit,
    accentColor,
    textColor: mutedColor,
  });
  ctx.restore();
}

function drawTitleCardOverlay(
  ctx: RenderContext2D,
  w: number,
  h: number,
  kind: 'intro' | 'outro',
  params: {
    readonly taskTitle: string;
    readonly mainAgentName: string;
    readonly agentCount: number;
    readonly stepCount: number;
    readonly realSpanSeconds: number | null;
    readonly targetDuration: number;
  },
  unit: number,
): void {
  ctx.save();
  ctx.fillStyle = 'rgba(6, 10, 20, 0.90)';
  ctx.fillRect(0, 0, w, h);

  const cx = w / 2;
  const cy = h / 2;
  const maxTextW = Math.min(w * 0.8, 680 * unit);

  if (kind === 'intro') {
    const agentLine =
      params.agentCount > 1
        ? `${params.mainAgentName} + ${String(params.agentCount - 1)} sub-agent${params.agentCount > 2 ? 's' : ''}`
        : `${params.mainAgentName} · Ventrilo`;
    ctx.font = `600 ${String(Math.round(13 * unit))}px ${uiFont}`;
    ctx.fillStyle = '#c4b5fd';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(agentLine, cx, cy - 38 * unit);

    ctx.font = `600 ${String(Math.round(24 * unit))}px ${uiFont}`;
    ctx.fillStyle = '#f8fafc';
    const lines = wrapLines(ctx, params.taskTitle, maxTextW, 3);
    const lineH = 32 * unit;
    const startY = cy - ((lines.length - 1) * lineH) / 2 + 4 * unit;
    lines.forEach((line, i) => {
      ctx.fillText(line, cx, startY + i * lineH);
    });

    ctx.font = `500 ${String(Math.round(12 * unit))}px ${monoFont}`;
    ctx.fillStyle = '#94a3b8';
    const timingLabel =
      params.realSpanSeconds !== null
        ? `${String(params.stepCount)} steps · ${String(params.realSpanSeconds)}s → ${String(params.targetDuration)}s`
        : `${String(params.stepCount)} ${params.stepCount === 1 ? 'step' : 'steps'} · ${String(params.targetDuration)}s`;
    ctx.fillText(timingLabel, cx, startY + lines.length * lineH + 14 * unit);
  } else {
    ctx.font = `600 ${String(Math.round(12 * unit))}px ${uiFont}`;
    ctx.fillStyle = '#a78bfa';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('VENTRILO TIMELAPSE', cx, cy - 34 * unit);

    ctx.font = `600 ${String(Math.round(22 * unit))}px ${uiFont}`;
    ctx.fillStyle = '#f8fafc';
    const lines = wrapLines(ctx, params.taskTitle, maxTextW, 2);
    const lineH = 30 * unit;
    lines.forEach((line, i) => {
      ctx.fillText(line, cx, cy + i * lineH);
    });

    drawVentriloWordmark(ctx, {
      x: cx,
      y: cy + lines.length * lineH + 22 * unit,
      align: 'center',
      fontSize: Math.round(13 * unit),
      iconH: 13 * unit,
      gap: 6 * unit,
      accentColor: '#a78bfa',
      textColor: '#cbd5e1',
    });
  }
  ctx.restore();
}

function visualSizeOf(
  visuals: ReadonlyMap<string, LoadedFrameVisual>,
): (entryId: string) => FrameDimensions | undefined {
  return (entryId) => {
    const visual = visuals.get(entryId);
    return visual?.kind === 'ready'
      ? { width: visual.width, height: visual.height }
      : undefined;
  };
}

function drawPerimeterHairline(
  ctx: RenderContext2D,
  width: number,
  height: number,
  isLight: boolean,
): void {
  ctx.save();
  ctx.strokeStyle = isLight
    ? 'rgba(15, 23, 42, 0.10)'
    : 'rgba(255, 255, 255, 0.12)';
  ctx.lineWidth = 1;
  ctx.strokeRect(0.5, 0.5, width - 1, height - 1);
  ctx.restore();
}

function drawImageCoverTop(
  ctx: RenderContext2D,
  visual: Extract<LoadedFrameVisual, { readonly kind: 'ready' }>,
  dest: Rect,
): void {
  const srcW = Math.max(1, visual.width);
  const srcH = Math.max(1, visual.height);
  const srcAspect = srcW / srcH;
  const dstAspect = dest.w / Math.max(1, dest.h);

  let sx = 0;
  let sw = srcW;
  let sh = srcH;
  if (srcAspect > dstAspect) {
    sw = srcH * dstAspect;
    sx = (srcW - sw) * 0.5;
  } else {
    sh = srcW / dstAspect;
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(visual.image, sx, 0, sw, sh, dest.x, dest.y, dest.w, dest.h);
}

function gridTileCaption(tile: GridTileState): string {
  if (tile.step === null) return 'Waiting…';
  if (tile.step.title !== '') return tile.step.title;
  return tile.step.entry.caption_title ?? tile.step.entry.title;
}

function drawGridHeader(
  ctx: RenderContext2D,
  rect: Rect,
  options: {
    readonly taskTitle: string;
    readonly agentCount: number;
    readonly timecode: string;
    readonly isLight: boolean;
    readonly unit: number;
  },
): void {
  const { taskTitle, agentCount, timecode, isLight, unit } = options;
  const cy = rect.y + rect.h / 2;
  const titleColor = isLight ? '#0f172a' : '#f8fafc';
  const mutedColor = isLight ? '#475569' : '#cbd5e1';
  const accentColor = isLight ? '#7c3aed' : '#a78bfa';

  ctx.save();
  const badgeFontSize = Math.max(10, Math.round(11.5 * unit));
  const iconH = 12 * unit;
  const iconGap = 5 * unit;
  const word = 'ventrilo.ai';
  ctx.font = `600 ${String(badgeFontSize)}px ${uiFont}`;
  const badgeW = ctx.measureText(word).width + iconGap + 20 * (iconH / 24);

  drawVentriloWordmark(ctx, {
    x: rect.x + rect.w,
    y: cy,
    align: 'right',
    fontSize: badgeFontSize,
    iconH,
    gap: iconGap,
    accentColor,
    textColor: mutedColor,
  });

  const gap = 12 * unit;
  const timeRight = rect.x + rect.w - badgeW - gap;
  const timeFontSize = Math.max(10, Math.round(11.5 * unit));
  ctx.font = `500 ${String(timeFontSize)}px ${monoFont}`;
  const timeW = ctx.measureText(timecode).width;
  ctx.fillStyle = mutedColor;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText(timecode, timeRight, cy);

  const pillLabel = `${String(agentCount)} agents`;
  const pillFontSize = Math.max(9, Math.round(10.5 * unit));
  ctx.font = `600 ${String(pillFontSize)}px ${uiFont}`;
  const pillPadX = 9 * unit;
  const dotR = 3 * unit;
  const pillTextW = ctx.measureText(pillLabel).width;
  const pillW = pillPadX * 2 + dotR * 2 + 6 * unit + pillTextW;
  const pillH = Math.min(rect.h - 2, 22 * unit);
  const pillRect: Rect = {
    x: timeRight - timeW - gap - pillW,
    y: cy - pillH / 2,
    w: pillW,
    h: pillH,
  };
  roundedRectPath(ctx, pillRect, pillH / 2);
  ctx.fillStyle = isLight
    ? 'rgba(124, 58, 237, 0.12)'
    : 'rgba(167, 139, 250, 0.16)';
  ctx.fill();
  ctx.strokeStyle = isLight
    ? 'rgba(124, 58, 237, 0.28)'
    : 'rgba(167, 139, 250, 0.34)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = accentColor;
  ctx.beginPath();
  ctx.arc(pillRect.x + pillPadX + dotR, cy, dotR, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = isLight ? '#5b21b6' : '#ddd6fe';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(pillLabel, pillRect.x + pillPadX + dotR * 2 + 6 * unit, cy);

  const maxTitleW = Math.max(40, pillRect.x - rect.x - gap);
  const titleFontSize = Math.max(11, Math.round(14 * unit));
  ctx.font = `600 ${String(titleFontSize)}px ${uiFont}`;
  ctx.fillStyle = titleColor;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(truncateLine(ctx, taskTitle, maxTitleW), rect.x, cy);
  ctx.restore();
}

function drawGridTile(args: {
  readonly ctx: RenderContext2D;
  readonly rect: Rect;
  readonly tile: GridTileState;
  readonly visual: LoadedFrameVisual | undefined;
  readonly isLight: boolean;
  readonly unit: number;
  readonly tileScale: number;
}): void {
  const { ctx, rect, tile, visual, isLight, unit, tileScale } = args;
  const scaledUnit = unit * tileScale;
  const radius = Math.max(4, Math.round(10 * scaledUnit));

  // Elevation shadow or subtle accent highlight glow when this tile is active.
  ctx.save();
  if (tile.active) {
    ctx.shadowColor = tile.agent.accent;
    ctx.shadowBlur = Math.max(8, 18 * scaledUnit);
    ctx.shadowOffsetY = 0;
  } else {
    ctx.shadowColor = isLight
      ? 'rgba(15, 23, 42, 0.14)'
      : 'rgba(2, 6, 23, 0.48)';
    ctx.shadowBlur = 14 * scaledUnit;
    ctx.shadowOffsetY = 4 * scaledUnit;
  }
  roundedRectPath(ctx, rect, radius);
  ctx.fillStyle = isLight ? '#f8fafc' : '#0b1220';
  ctx.fill();
  ctx.restore();

  ctx.save();
  roundedRectPath(ctx, rect, radius);
  ctx.clip();

  const captionH = Math.max(18, Math.round(24 * scaledUnit));
  const mediaRect: Rect = {
    x: rect.x,
    y: rect.y,
    w: rect.w,
    h: Math.max(1, rect.h - captionH),
  };
  const captionRect: Rect = {
    x: rect.x,
    y: rect.y + mediaRect.h,
    w: rect.w,
    h: captionH,
  };

  ctx.fillStyle = isLight ? '#e2e8f0' : '#0f172a';
  ctx.fillRect(mediaRect.x, mediaRect.y, mediaRect.w, mediaRect.h);

  if (tile.step !== null && visual?.kind === 'ready') {
    drawImageCoverTop(ctx, visual, mediaRect);
  } else {
    ctx.fillStyle = isLight ? '#64748b' : '#94a3b8';
    ctx.font = `500 ${String(Math.max(10, Math.round(12 * scaledUnit)))}px ${uiFont}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      tile.step === null ? 'Waiting…' : 'Loading…',
      mediaRect.x + mediaRect.w * 0.5,
      mediaRect.y + mediaRect.h * 0.5,
    );
  }

  drawCornerPill(
    ctx,
    mediaRect,
    tile.agent.name,
    tile.agent.accent,
    Math.max(0.55, scaledUnit),
  );

  // Compact bottom 1-line caption strip
  let captionBg = 'rgba(10, 15, 28, 0.94)';
  if (isLight) {
    captionBg = tile.active ? '#ffffff' : '#f8fafc';
  } else if (tile.active) {
    captionBg = 'rgba(17, 24, 39, 0.98)';
  }
  ctx.fillStyle = captionBg;
  ctx.fillRect(captionRect.x, captionRect.y, captionRect.w, captionRect.h);

  ctx.fillStyle = isLight
    ? 'rgba(15, 23, 42, 0.08)'
    : 'rgba(255, 255, 255, 0.08)';
  ctx.fillRect(captionRect.x, captionRect.y, captionRect.w, 1);

  const captionPadX = Math.max(6, 9 * scaledUnit);
  const captionFontSize = Math.max(9, Math.round(10.5 * scaledUnit));
  ctx.font = `${tile.active ? '600' : '500'} ${String(captionFontSize)}px ${uiFont}`;
  let captionTextColor = '#e2e8f0';
  if (tile.step === null) {
    captionTextColor = '#64748b';
  } else if (isLight) {
    captionTextColor = tile.active ? '#0f172a' : '#334155';
  } else if (tile.active) {
    captionTextColor = '#f8fafc';
  }
  ctx.fillStyle = captionTextColor;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(
    truncateLine(
      ctx,
      gridTileCaption(tile),
      Math.max(20, captionRect.w - captionPadX * 2),
    ),
    captionRect.x + captionPadX,
    captionRect.y + captionRect.h * 0.5,
  );
  ctx.restore();

  // Crisp outer tile border (accent-highlighted when active).
  ctx.save();
  roundedRectPath(ctx, rect, radius);
  if (tile.active) {
    ctx.strokeStyle = tile.agent.accent;
    ctx.lineWidth = Math.max(1.5, 2 * scaledUnit);
  } else {
    ctx.strokeStyle = isLight
      ? 'rgba(15, 23, 42, 0.14)'
      : 'rgba(255, 255, 255, 0.14)';
    ctx.lineWidth = 1;
  }
  ctx.stroke();
  ctx.restore();
}

function resolveGridTileVisual(
  tile: GridTileState,
  timeline: TimelapseTimeline,
  elapsedSec: number,
  visuals: ReadonlyMap<string, LoadedFrameVisual>,
): LoadedFrameVisual | undefined {
  if (tile.step === null) return undefined;
  const direct = visuals.get(tile.step.entry.id);
  if (direct?.kind === 'ready') return direct;
  // Hold the agent's most recently decoded screenshot while the new step loads
  // from Chrome IndexedDB during rapid preview playback.
  for (let i = timeline.stepSegments.length - 1; i >= 0; i--) {
    const segment = timeline.stepSegments[i];
    if (
      segment?.step.entry.thread !== tile.agent.id ||
      segment.startSec > elapsedSec
    )
      continue;
    const ready = visuals.get(segment.step.entry.id);
    if (ready?.kind === 'ready') return ready;
  }
  return direct;
}

function renderGridTimelapseFrame(
  params: FrameRenderParams,
  agents: readonly TimelapseAgent[],
  unit: number,
  isLight: boolean,
): void {
  const {
    ctx,
    width,
    height,
    elapsedSec,
    timeline,
    settings,
    taskTitle,
    mainAgentName,
    visuals,
  } = params;

  const clampedSec =
    timeline.totalDurationSec > 0
      ? ((elapsedSec % timeline.totalDurationSec) + timeline.totalDurationSec) %
        timeline.totalDurationSec
      : 0;
  const sampled = sampleTimelapseFrame({
    timeline,
    ratio: settings.ratio,
    sizeOf: () => undefined,
    elapsedSec: clampedSec,
  });
  const tiles = sampleGridFrameState(timeline, clampedSec, agents);
  const { cols, rows } = gridDimensions(agents.length, settings.ratio);

  const isVertical = settings.ratio === '9:16';
  const padX = Math.round(width * 0.026);
  const padTop = Math.round(isVertical ? height * 0.055 : height * 0.024);
  const padBottom = Math.round(isVertical ? height * 0.06 : height * 0.024);
  const headerH = Math.round(30 * unit);
  const headerGap = Math.round(10 * unit);

  drawGridHeader(
    ctx,
    {
      x: padX,
      y: padTop,
      w: Math.max(1, width - padX * 2),
      h: headerH,
    },
    {
      taskTitle,
      agentCount: agents.length,
      timecode: formatTimecode(clampedSec),
      isLight,
      unit,
    },
  );

  const stageRect: Rect = {
    x: padX,
    y: padTop + headerH + headerGap,
    w: Math.max(1, width - padX * 2),
    h: Math.max(1, height - padTop - headerH - headerGap - padBottom),
  };
  const gap = Math.max(4, Math.round((cols >= 4 || rows >= 4 ? 7 : 10) * unit));
  const tileW = Math.max(1, (stageRect.w - gap * (cols - 1)) / cols);
  const tileH = Math.max(1, (stageRect.h - gap * (rows - 1)) / rows);
  const tileScale = Math.max(
    0.58,
    Math.min(1, Math.min(tileW, tileH) / Math.max(1, 200 * unit)),
  );

  for (let index = 0; index < tiles.length; index++) {
    const tile = tiles[index];
    if (tile === undefined) continue;
    const col = index % cols;
    const row = Math.floor(index / cols);
    const rect: Rect = {
      x: stageRect.x + col * (tileW + gap),
      y: stageRect.y + row * (tileH + gap),
      w: tileW,
      h: tileH,
    };
    const visual = resolveGridTileVisual(tile, timeline, clampedSec, visuals);
    drawGridTile({
      ctx,
      rect,
      tile,
      visual,
      isLight,
      unit,
      tileScale,
    });
  }

  if (sampled.segment?.kind === 'intro' || sampled.segment?.kind === 'outro') {
    drawTitleCardOverlay(
      ctx,
      width,
      height,
      sampled.segment.kind,
      {
        taskTitle,
        mainAgentName,
        agentCount: agents.length,
        stepCount: timeline.includedSteps.length,
        realSpanSeconds: timeline.realSpanSeconds,
        targetDuration: settings.durationSeconds,
      },
      unit,
    );
  }

  drawPerimeterHairline(ctx, width, height, isLight);
}

/**
 * Renders one full WYSIWYG timelapse frame at `(width × height)` using the
 * deterministic time-based frame sampler shared by preview and export.
 */
export function renderTimelapseFrame(params: FrameRenderParams): void {
  const {
    ctx,
    width,
    height,
    elapsedSec,
    timeline,
    settings,
    taskTitle,
    mainAgentName,
    agentCount,
    visuals,
    layoutMode = 'single',
    agents,
  } = params;

  const unit = Math.min(width, height) / 600;
  const isLight = settings.theme === 'light';
  drawBackdrop(ctx, width, height, settings.theme);

  if (layoutMode === 'grid' && agents !== undefined && agents.length > 1) {
    renderGridTimelapseFrame(params, agents, unit, isLight);
    return;
  }

  const sampled = sampleTimelapseFrame({
    timeline,
    ratio: settings.ratio,
    sizeOf: visualSizeOf(visuals),
    elapsedSec,
  });

  const isVertical = settings.ratio === '9:16';
  const padX = Math.round(width * 0.032);
  const padTop = Math.round(isVertical ? height * 0.11 : height * 0.036);
  const colophonH = Math.round(28 * unit);
  const padBottom = Math.round(isVertical ? height * 0.16 : height * 0.02);

  const stageRect: Rect = {
    x: padX,
    y: padTop,
    w: Math.max(1, width - padX * 2),
    h: Math.max(1, height - padTop - padBottom - colophonH),
  };

  if (sampled.displaySegment !== null) {
    const sign: -1 | 1 = sampled.displaySegment.stepIndex % 2 === 0 ? 1 : -1;
    drawSitePane({
      ctx,
      slot: stageRect,
      step: sampled.displaySegment.step,
      previousStep: sampled.previousStep,
      visual: visuals.get(sampled.displaySegment.step.entry.id),
      camera: sampled.camera,
      localProgress:
        sampled.segment?.kind === 'step' ? sampled.localProgress : 1,
      arcSign: sign,
      pointerColor: '#7c3aed',
      showAgentPill: agentCount > 1,
      isLight,
      unit,
    });
  }

  drawColophon(
    ctx,
    {
      x: padX,
      y: stageRect.y + stageRect.h + Math.round(4 * unit),
      w: stageRect.w,
      h: colophonH,
    },
    taskTitle,
    isLight,
    unit,
  );

  if (sampled.segment?.kind === 'intro' || sampled.segment?.kind === 'outro') {
    drawTitleCardOverlay(
      ctx,
      width,
      height,
      sampled.segment.kind,
      {
        taskTitle,
        mainAgentName,
        agentCount,
        stepCount: timeline.includedSteps.length,
        realSpanSeconds: timeline.realSpanSeconds,
        targetDuration: settings.durationSeconds,
      },
      unit,
    );
  }

  // Crisp 1px perimeter hairline so video never bleeds into light or dark feeds.
  drawPerimeterHairline(ctx, width, height, isLight);
}
