import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';

import { compilePageFunctions } from './page-functions.ts';
import { pageId } from '../../extension/dom-capture/page-id.ts';

const source = compilePageFunctions(
  ['observationUrl'],
  new URL('../../extension/dom-capture/index.ts', import.meta.url),
);
function observationUrl(raw: string, linked = true, sample = ''): unknown {
  return runInNewContext(
    source + '\nobservationUrl(raw, undefined, sample, linked)',
    {
      sample,
      linked,
      exports: {},
      URL,
      raw,
    },
  );
}

void it('retains a single record or search parameter and drops ambiguous or protected URLs', () => {
  const base = 'https://example.org/results';
  assert.equal(observationUrl(base + '?id=123456', false), base);
  assert.equal(observationUrl(base + '?q=private+name', false), base);
  const url = base + '?id=123';
  assert.equal(observationUrl(url, false, '[link](' + url + '4)'), base);
  assert.equal(observationUrl(url, false, '[link](' + url + ')'), url);
  for (const search of [
    '?id=123',
    '?query=History+Museum',
    '?q=state%3Aopen+label%3Abug',
  ]) {
    assert.equal(observationUrl(base + search + '#fragment'), base + search);
  }
  for (const search of [
    '?id=abc',
    '?q=123456&token=123456',
    '?query=one&query=two',
    '?q=secret',
    '?q=some%40example.com',
    '?jsc_token=123',
  ]) {
    assert.equal(observationUrl(base + search), base);
  }
});

void it('creates distinct v4 identifiers with only getRandomValues available', () => {
  const makeId = (): unknown =>
    runInNewContext('(' + pageId.toString() + ')()', {
      crypto: { getRandomValues: crypto.getRandomValues.bind(crypto) },
    });
  const a = makeId();
  assert.match(
    String(a),
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  assert.notEqual(a, makeId());
});
