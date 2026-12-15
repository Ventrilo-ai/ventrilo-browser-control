import sharp from 'sharp';

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Difference {
  /** Share of pixels whose largest channel differs by more than 48 of 255. */
  readonly strict: number;
  /** Same, but a pixel also matches anything within 1px in the other image. */
  readonly shifted: number;
}

interface Pixels {
  readonly width: number;
  readonly height: number;
  readonly data: Buffer;
}

// The baseline page-snapshot benchmark's threshold, kept so results compare.
const channelThreshold = 48;

async function pixels(png: Buffer, masks: readonly Rect[]): Promise<Pixels> {
  const { data, info } = await sharp(png)
    .flatten({ background: '#ffffff' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  for (const mask of masks) {
    const left = Math.max(0, Math.floor(mask.x));
    const top = Math.max(0, Math.floor(mask.y));
    const right = Math.min(info.width, Math.ceil(mask.x + mask.width));
    const bottom = Math.min(info.height, Math.ceil(mask.y + mask.height));
    for (let y = top; y < bottom; y++)
      data.fill(0, (y * info.width + left) * 3, (y * info.width + right) * 3);
  }
  return { width: info.width, height: info.height, data };
}

function same(a: Buffer, i: number, b: Buffer, j: number): boolean {
  return (
    Math.abs((a[i] ?? 0) - (b[j] ?? 0)) <= channelThreshold &&
    Math.abs((a[i + 1] ?? 0) - (b[j + 1] ?? 0)) <= channelThreshold &&
    Math.abs((a[i + 2] ?? 0) - (b[j + 2] ?? 0)) <= channelThreshold
  );
}

function matchesNear(a: Pixels, b: Pixels, x: number, y: number): boolean {
  const i = (y * a.width + x) * 3;
  for (let dy = -1; dy <= 1; dy++) {
    const ny = y + dy;
    if (ny < 0 || ny >= b.height) continue;
    for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx;
      if (
        nx >= 0 &&
        nx < b.width &&
        same(a.data, i, b.data, (ny * b.width + nx) * 3)
      )
        return true;
    }
  }
  return false;
}

/**
 * For each point, whether the two PNGs differ (strict threshold) anywhere
 * within `radius` pixels of it, after blacking out `masks` in both as
 * `compare` does.
 */
export async function differsNear(
  a: Buffer,
  b: Buffer,
  masks: readonly Rect[],
  points: readonly { readonly x: number; readonly y: number }[],
  radius = 4,
): Promise<boolean[]> {
  const left = await pixels(a, masks);
  const right = await pixels(b, masks);
  const differsAt = (x: number, y: number): boolean => {
    const i = (y * left.width + x) * 3;
    return !same(left.data, i, right.data, (y * right.width + x) * 3);
  };
  return points.map((point) => {
    for (let y = point.y - radius; y <= point.y + radius; y++)
      for (let x = point.x - radius; x <= point.x + radius; x++)
        if (
          x >= 0 &&
          y >= 0 &&
          x < Math.min(left.width, right.width) &&
          y < Math.min(left.height, right.height) &&
          differsAt(x, y)
        )
          return true;
    return false;
  });
}

/** Compares two PNGs of the same viewport after blacking out `masks` in both. */
export async function compare(
  livePng: Buffer,
  candidatePng: Buffer,
  masks: readonly Rect[],
): Promise<Difference & { readonly diffPng: Buffer }> {
  const live = await pixels(livePng, masks);
  const candidate = await pixels(candidatePng, masks);
  if (live.width !== candidate.width || live.height !== candidate.height)
    throw new Error(
      `Image sizes differ: live ${String(live.width)}x${String(live.height)}, candidate ${String(candidate.width)}x${String(candidate.height)}.`,
    );
  const total = live.width * live.height;
  const diff = Buffer.alloc(total * 3);
  let strict = 0;
  let shifted = 0;
  for (let y = 0; y < live.height; y++) {
    for (let x = 0; x < live.width; x++) {
      const i = (y * live.width + x) * 3;
      const gray = Math.round(
        ((live.data[i] ?? 0) +
          (live.data[i + 1] ?? 0) +
          (live.data[i + 2] ?? 0)) /
          6 +
          128,
      );
      diff.fill(gray, i, i + 3);
      if (same(live.data, i, candidate.data, i)) continue;
      strict++;
      const moved =
        matchesNear(live, candidate, x, y) &&
        matchesNear(candidate, live, x, y);
      if (moved) {
        diff.set([255, 170, 0], i);
        continue;
      }
      shifted++;
      diff.set([220, 0, 0], i);
    }
  }
  const diffPng = await sharp(diff, {
    raw: { width: live.width, height: live.height, channels: 3 },
  })
    .png()
    .toBuffer();
  return { strict: strict / total, shifted: shifted / total, diffPng };
}
