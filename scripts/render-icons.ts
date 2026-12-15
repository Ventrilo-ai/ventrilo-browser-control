import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

export const extensionIconSizes = [16, 32, 48, 128] as const;

export function iconPaths(name: string): Record<number, string> {
  return Object.fromEntries(
    extensionIconSizes.map((size) => [
      size,
      `assets/${name}-${String(size)}.png`,
    ]),
  );
}

export const extensionIconFiles: readonly string[] = [
  ...Object.values(iconPaths('icon')),
  ...Object.values(iconPaths('toolbar-connected')),
  ...Object.values(iconPaths('toolbar-disconnected')),
];

function withStatusDot(iconSource: string, color: string): string {
  // Give the dot room to overlap the corner of the 64px artwork.
  return `<svg xmlns="http://www.w3.org/2000/svg" width="74" height="74" viewBox="0 0 74 74">
${iconSource}
  <circle cx="59" cy="59" r="12" fill="${color}" stroke="#fff" stroke-width="4.5"/>
</svg>`;
}

// The Chrome Web Store asks for 96px of artwork centered in the 128px icon.
function withStorePadding(iconSource: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">
<g transform="translate(16 16) scale(1.5)">${iconSource}</g>
</svg>`;
}

async function renderIconSet(
  outputRoot: string,
  source: string,
  paths: Record<number, string>,
): Promise<void> {
  for (const [size, relPath] of Object.entries(paths)) {
    const target = path.join(outputRoot, relPath);
    await sharp(Buffer.from(source), { density: 144 })
      .resize(Number(size), Number(size))
      .png()
      .toFile(target);
  }
}

export async function renderExtensionIcons(
  outputRoot = 'extension',
): Promise<void> {
  await mkdir(path.join(outputRoot, 'assets'), { recursive: true });
  const iconSource = await readFile('plugins/ventrilo/assets/icon.svg', 'utf8');
  const icons = iconPaths('icon');
  const connected = iconPaths('toolbar-connected');
  const disconnected = iconPaths('toolbar-disconnected');
  await Promise.all([
    renderIconSet(outputRoot, iconSource, icons),
    renderIconSet(outputRoot, withStatusDot(iconSource, '#147848'), connected),
    renderIconSet(
      outputRoot,
      withStatusDot(iconSource, '#ab271f'),
      disconnected,
    ),
  ]);
  await renderIconSet(outputRoot, withStorePadding(iconSource), {
    128: 'assets/icon-128.png',
  });
}

if (import.meta.main) {
  await renderExtensionIcons('extension');
  console.log('Rendered static extension icons to extension/assets/.');
}
