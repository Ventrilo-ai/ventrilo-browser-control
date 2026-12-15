// A PNG states its pixel size at fixed offsets: the eight-byte signature, the
// IHDR chunk's length and name, then big-endian width and height.
export function pngSize(png: string): { width: number; height: number } | null {
  let header: string;
  try {
    header = atob(png.slice(0, 32));
  } catch {
    return null;
  }
  if (header.length !== 24 || !header.startsWith('\x89PNG\r\n\x1a\n'))
    return null;
  const word = (offset: number): number =>
    header.charCodeAt(offset) * 0x1000000 +
    header.charCodeAt(offset + 1) * 0x10000 +
    header.charCodeAt(offset + 2) * 0x100 +
    header.charCodeAt(offset + 3);
  if (word(8) !== 13 || header.slice(12, 16) !== 'IHDR') return null;
  const width = word(16);
  const height = word(20);
  if (width <= 0 || height <= 0 || width > 0x7fffffff || height > 0x7fffffff)
    return null;
  return { width, height };
}
