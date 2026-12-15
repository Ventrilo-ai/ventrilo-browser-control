import assert from 'node:assert/strict';
import { it } from 'node:test';

import { pngSize } from '../../src/mcp/page-image.ts';

// The PNG specification's fixed layout: signature, IHDR length and name, then
// width and height as big-endian 32-bit integers.
function png(width: number, height: number): string {
  const bytes = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'latin1');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes.toString('base64');
}

void it('reads the pixel size a PNG states, including sizes past 16 bits', () => {
  assert.deepEqual(pngSize(png(1440, 900)), { width: 1440, height: 900 });
  assert.deepEqual(pngSize(png(2560, 1300)), { width: 2560, height: 1300 });
  assert.deepEqual(pngSize(png(70000, 3)), { width: 70000, height: 3 });
});

void it('reports no size for anything that is not a PNG header', () => {
  assert.equal(pngSize(''), null);
  assert.equal(pngSize('AAAA'), null);
  assert.equal(pngSize(Buffer.alloc(40).toString('base64')), null);
  assert.equal(pngSize('not base64 at all !!!!!!!!!!!!!!!!!!'), null);
});

void it('validates IHDR chunk length, tag, and PNG dimension bounds', () => {
  const makeHeader = (
    length: number,
    tag: string,
    width: number,
    height: number,
  ): string => {
    const bytes = Buffer.alloc(40);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
    bytes.writeUInt32BE(length, 8);
    bytes.write(tag, 12, 'latin1');
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    return bytes.toString('base64');
  };
  assert.deepEqual(pngSize(makeHeader(13, 'IHDR', 0x7fffffff, 1)), {
    width: 0x7fffffff,
    height: 1,
  });
  assert.equal(pngSize(makeHeader(12, 'IHDR', 100, 100)), null);
  assert.equal(pngSize(makeHeader(13, 'tEXt', 100, 100)), null);
  assert.equal(pngSize(makeHeader(13, 'IHDR', 0, 100)), null);
  assert.equal(pngSize(makeHeader(13, 'IHDR', 100, 0)), null);
  assert.equal(pngSize(makeHeader(13, 'IHDR', 0x80000000, 100)), null);
  assert.equal(pngSize(makeHeader(13, 'IHDR', 100, 0x80000000)), null);
});
