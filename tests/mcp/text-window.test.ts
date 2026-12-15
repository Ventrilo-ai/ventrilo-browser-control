import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { windowPageText } from '../../src/mcp/text-window.ts';

void describe('windowPageText', () => {
  void it('snaps slices to paragraph and line boundaries and handles multi-backtick, tilde and inline backtick lines in outline', () => {
    const doc = [
      '# Title',
      '',
      'Opening paragraph with enough words to establish a clear boundary before the next section.',
      '',
      '```js``` inline code at column zero must not open a fence',
      '',
      '## Architecture',
      '',
      '````markdown',
      '```sh',
      '# comment inside nested backtick fence must not appear',
      '```',
      '````',
      '',
      '~~~',
      '# comment inside tilde fence must not appear',
      '~~~',
      '',
      'Second section paragraph describing the architecture cleanly.',
      '',
      '## Benchmarks',
      '',
      'Final benchmark numbers and conclusion.',
    ].join('\n');

    const first = windowPageText(doc, { max_chars: 180 });
    assert.equal(first.window.offset, 0);
    assert.equal(first.window.total_chars, doc.length);
    assert.equal(first.window.has_more, true);
    assert.equal(first.window.next_offset, first.window.end_offset);
    assert.ok(first.text.length <= 180);
    assert.ok(first.text.endsWith('\n\n') || first.text.endsWith('\n'));
    assert.deepEqual(first.window.outline, [
      { heading: '# Title', offset: 0 },
      { heading: '## Architecture', offset: doc.indexOf('## Architecture') },
      { heading: '## Benchmarks', offset: doc.indexOf('## Benchmarks') },
    ]);
    assert.equal(first.window.outline_truncated, undefined);

    // Jumping directly to a heading offset starts right at that heading and does not repeat outline.
    const benchmarkOffset = first.window.outline[2]?.offset;
    assert.ok(benchmarkOffset !== undefined);
    const jumped = windowPageText(doc, {
      offset: benchmarkOffset,
      max_chars: 500,
    });
    assert.ok(jumped.text.startsWith('## Benchmarks'));
    assert.equal(jumped.window.has_more, false);
    assert.equal(jumped.window.next_offset, null);
    assert.equal(jumped.window.outline, undefined);

    // Paging sequentially over static text reconstructs it losslessly.
    let reconstructed = '';
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page = windowPageText(doc, { offset: cursor, max_chars: 120 });
      reconstructed += page.text;
      cursor = page.window.next_offset;
    }
    assert.equal(reconstructed, doc);
  });

  void it('returns an empty outline on headingless truncated first reads and marks outline_truncated above 40 headings', () => {
    const plain = 'No headings in this long document. '.repeat(20);
    const headingless = windowPageText(plain, { max_chars: 120 });
    assert.equal(headingless.window.has_more, true);
    assert.deepEqual(headingless.window.outline, []);
    const secondPage = windowPageText(plain, {
      offset: headingless.window.next_offset ?? 0,
      max_chars: 120,
    });
    assert.equal(secondPage.window.outline, undefined);

    const sections: string[] = [];
    for (let index = 1; index <= 45; index += 1) {
      sections.push(`## Section ${String(index)}\n\nBody paragraph.`);
    }
    const doc = sections.join('\n\n');
    const slice = windowPageText(doc, { max_chars: 200 });
    assert.equal(slice.window.outline?.length, 40);
    assert.equal(slice.window.outline_truncated, true);
  });

  void it('keeps protected link_ref tokens intact across window boundaries, avoids surrogate splits, and handles past-end offsets', () => {
    const token =
      '[protected link to auth.example.test; link_ref: 12345678-1234-4123-8123-123456789abc]';
    const doc = `${'a'.repeat(80)} ${token},trailing text after link`;
    // rawEnd = 130 lands inside the UUID; slice must snap cleanly before the protected token.
    const first = windowPageText(doc, { max_chars: 130 });
    assert.equal(first.text, `${'a'.repeat(80)} `);
    const second = windowPageText(doc, {
      offset: first.window.next_offset ?? 0,
      max_chars: 200,
    });
    assert.ok(second.text.startsWith(token));

    // rawEnd right after '],' with no space there would space-snap inside 'link_ref: ' unless guarded on final cut.
    const afterBracket = windowPageText(doc, {
      max_chars: 81 + token.length + 1,
    });
    assert.equal(afterBracket.text, `${'a'.repeat(80)} `);
    const afterBracketNext = windowPageText(doc, {
      offset: afterBracket.window.next_offset ?? 0,
      max_chars: 200,
    });
    assert.ok(afterBracketNext.text.startsWith(token));

    // A single protected token longer than max_chars starting at offset completes intact instead of splitting the UUID.
    const longHostToken =
      '[protected link to downloads.files.very-long-s3-subdomain.example.test; link_ref: 12345678-1234-4123-8123-123456789abc]';
    const longDoc = `${longHostToken} trailing summary`;
    const tiny = windowPageText(longDoc, { max_chars: 100 });
    assert.equal(tiny.text, longHostToken);
    assert.equal(tiny.window.end_offset, longHostToken.length);
    assert.equal(tiny.window.has_more, true);

    // Bracketed IPv6 hostnames inside a protected token do not trick token-end detection into splitting link_ref.
    const ipv6Token =
      '[protected link to [2001:db8::1]; link_ref: 12345678-1234-4123-8123-123456789abc]';
    const ipv6Doc = `${'x'.repeat(80)} ${ipv6Token} trailing`;
    const ipv6Slice = windowPageText(ipv6Doc, { max_chars: 130 });
    assert.equal(ipv6Slice.text, `${'x'.repeat(80)} `);
    const ipv6Next = windowPageText(ipv6Doc, {
      offset: ipv6Slice.window.next_offset ?? 0,
      max_chars: 200,
    });
    assert.ok(ipv6Next.text.startsWith(ipv6Token));

    const emojis = '🚀'.repeat(80);
    const slice = windowPageText(emojis, { max_chars: 101 });
    assert.equal(slice.text.length, 100);
    assert.equal(slice.window.end_offset, 100);
    assert.equal(slice.window.has_more, true);

    const midSurrogate = windowPageText('🚀🚀hello world', {
      offset: 3,
      max_chars: 100,
    });
    assert.equal(midSurrogate.window.offset, 2);
    assert.equal(midSurrogate.text, '🚀hello world');

    const pastEnd = windowPageText('Short text', {
      offset: 500,
      max_chars: 100,
    });
    assert.equal(pastEnd.text, '');
    assert.equal(pastEnd.window.offset, 10);
    assert.equal(pastEnd.window.end_offset, 10);
    assert.equal(pastEnd.window.has_more, false);
    assert.equal(pastEnd.window.next_offset, null);
  });
});
