import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  publicResourceURL,
  sniffDrawableType,
} from '../../extension/dom-capture/resources.ts';

void describe('publicResourceURL', () => {
  void it('accepts public HTTPS URLs and drops the fragment', () => {
    assert.equal(
      publicResourceURL('https://cdn.example.org/a.woff2#x')?.href,
      'https://cdn.example.org/a.woff2',
    );
    assert.equal(
      publicResourceURL('https://fonts.gstatic.com./s/a.woff2')?.hostname,
      'fonts.gstatic.com',
    );
  });

  void it('refuses what could reach the user network or carry credentials', () => {
    for (const url of [
      'http://cdn.example.org/a.png',
      'https://user:secret@cdn.example.org/a.png',
      'https://cdn.example.org:8443/a.png',
      'https://192.168.1.10/a.png',
      'https://[::1]/a.png',
      'https://intranet/a.png',
      'https://printer.local/a.png',
      'https://build.corp/a.png',
      'https://localhost/a.png',
      'data:image/png;base64,AAAA',
      'not a url',
    ])
      assert.equal(publicResourceURL(url), null, url);
  });
});

void describe('sniffDrawableType', () => {
  const codes = (value: number | string): number[] =>
    typeof value === 'number'
      ? [value]
      : Array.from(value, (character) => character.charCodeAt(0));
  const bytes = (...values: (number | string)[]): Uint8Array =>
    Uint8Array.from(values.flatMap(codes));

  void it('recognizes image and font formats by their signatures', () => {
    assert.equal(sniffDrawableType(bytes(0x89, 'PNG')), 'image/png');
    assert.equal(sniffDrawableType(bytes(0xff, 0xd8, 0xff, 0)), 'image/jpeg');
    assert.equal(sniffDrawableType(bytes('GIF89a')), 'image/gif');
    assert.equal(
      sniffDrawableType(bytes('RIFF', 0, 0, 0, 0, 'WEBP')),
      'image/webp',
    );
    assert.equal(
      sniffDrawableType(bytes(0, 0, 0, 0, 'ftypavif')),
      'image/avif',
    );
    assert.equal(sniffDrawableType(bytes('wOF2')), 'font/woff2');
    assert.equal(sniffDrawableType(bytes('wOFF')), 'font/woff');
    assert.equal(sniffDrawableType(bytes('OTTO')), 'font/otf');
    assert.equal(sniffDrawableType(bytes(0, 1, 0, 0)), 'font/ttf');
  });

  void it('rejects anything else', () => {
    assert.equal(sniffDrawableType(bytes('<!doctype html>')), null);
    assert.equal(sniffDrawableType(bytes('{"a":1}')), null);
    assert.equal(sniffDrawableType(new Uint8Array()), null);
  });
});
