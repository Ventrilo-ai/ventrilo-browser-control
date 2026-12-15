import assert from 'node:assert/strict';
import { it } from 'node:test';
import { z } from 'zod';

import { describeListedTab } from '../../extension/tab-listing.ts';

void it('retains a web tab ID, useful title and credential-free display URL', () => {
  const url = 'https://reader:password@example.test:8443/reports?key=value#top';
  const display = 'https://example.test:8443/reports';
  assert.deepEqual(describeListedTab(17, { title: 'Reports', url }), {
    tab: 17,
    title: 'Reports',
    url: display,
  });
  assert.deepEqual(describeListedTab(17, { title: `Loading ${url}`, url }), {
    tab: 17,
    title: display,
    url: display,
  });
  assert.deepEqual(
    describeListedTab(17, {
      title: 'https://example.test:8443/reports?key=value#top',
      url,
    }),
    { tab: 17, title: display, url: display },
  );
});

void it('uses the safe display address for Chrome-formatted address titles', () => {
  const origin = 'http://www.example.test:8443';
  const path = '/report%20summary';
  const suffix = '?view=recents#details';
  assert.deepEqual(
    describeListedTab(18, {
      title: `example.test:8443/report summary${suffix}`,
      url: origin + path + suffix,
    }),
    { tab: 18, title: origin + path, url: origin + path },
  );
  const longPath = `/report...${'x'.repeat(5000)}/summary`;
  assert.deepEqual(
    describeListedTab(18, {
      title: `example.test:8443/report...${'x'.repeat(1800)}.../summary${suffix}`,
      url: origin + longPath + suffix,
    }),
    { tab: 18, title: origin, url: origin },
  );
  const title = 'example.test:8443/a-different-path';
  assert.deepEqual(describeListedTab(18, { title, url: origin + path }), {
    tab: 18,
    title,
    url: origin + path,
  });
  const authored = 'Reports @example.test:8443';
  assert.deepEqual(describeListedTab(18, { title: authored, url: origin }), {
    tab: 18,
    title: authored,
    url: `${origin}/`,
  });
});

void it('keeps oversized web addresses bounded without truncating their paths', () => {
  const origin = 'http://example.test';
  const url = `${origin}/${'x'.repeat(3000)}?query=value`;
  assert.deepEqual(describeListedTab(18, { title: url, url }), {
    tab: 18,
    title: origin,
    url: origin,
  });
});

void it('uses a fixed label and hides both fields for non-web tab metadata', () => {
  const inline = 'data:text/html,%3Cp%3EInline%20document%3C/p%3E';
  for (const source of [
    { title: inline, url: inline },
    { title: 'Inline document', url: inline },
    { title: 'Blob address', url: 'blob:https://example.test/id' },
    { title: 'Settings', url: 'chrome://settings/' },
    { title: 'Malformed address', url: 'https://' },
    { title: 'Address pending' },
  ]) {
    assert.deepEqual(describeListedTab(19, source), {
      tab: 19,
      title: 'Page address unavailable',
      url: '',
    });
    assert.deepEqual(
      describeListedTab(
        19,
        { ...source, frozen: true, discarded: true },
        { includeState: true },
      ),
      {
        tab: 19,
        title: 'Page address unavailable',
        url: '',
      },
    );
  }
});

void it('reports optional frozen or discarded state only when includeState is enabled', () => {
  const url = 'https://example.test/bookmarks';
  assert.deepEqual(
    describeListedTab(21, {
      title: 'Bookmarks',
      url,
      frozen: true,
      discarded: false,
    }),
    { tab: 21, title: 'Bookmarks', url },
  );
  assert.deepEqual(
    describeListedTab(
      21,
      { title: 'Bookmarks', url, frozen: true, discarded: false },
      { includeState: true },
    ),
    { tab: 21, title: 'Bookmarks', url, state: 'frozen' },
  );
  assert.deepEqual(
    describeListedTab(
      22,
      { title: 'Bookmarks', url, frozen: false, discarded: true },
      { includeState: true },
    ),
    { tab: 22, title: 'Bookmarks', url, state: 'discarded' },
  );
  assert.deepEqual(
    describeListedTab(
      23,
      { title: 'Bookmarks', url, frozen: true, discarded: true },
      { includeState: true },
    ),
    { tab: 23, title: 'Bookmarks', url, state: 'discarded' },
  );
  const legacyTabSchema = z.strictObject({
    tab: z.int().nonnegative(),
    title: z.string(),
    url: z.string(),
  });
  assert.deepEqual(
    legacyTabSchema.parse(
      describeListedTab(21, {
        title: 'Bookmarks',
        url,
        frozen: true,
        discarded: true,
      }),
    ),
    { tab: 21, title: 'Bookmarks', url },
  );
  assert.deepEqual(
    describeListedTab(
      24,
      { title: 'Bookmarks', url, frozen: false, discarded: false },
      { includeState: true },
    ),
    { tab: 24, title: 'Bookmarks', url },
  );
});
