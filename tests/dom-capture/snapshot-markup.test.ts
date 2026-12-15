import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  documentSnapshotSchema,
  snapshotNames,
} from '../../extension/dom-capture/messages.ts';
import {
  doctypeMarkup,
  droppedAttribute,
  escapeAttribute,
  escapeText,
  limitedQuirksDoctype,
  linkHref,
  placeholderImage,
  randomToken,
  snapshotTokens,
  unavailableImage,
  withoutStyle,
} from '../../extension/dom-capture/snapshot/markup.ts';

void describe('snapshot attribute filtering', () => {
  void it('drops event handlers and loading attributes', () => {
    for (const name of ['onclick', 'onload', 'onerror', 'srcset', 'nonce'])
      assert.equal(droppedAttribute(name), true, name);
    for (const name of ['class', 'id', 'href', 'data-id', 'aria-label'])
      assert.equal(droppedAttribute(name), false, name);
  });

  void it('keeps a page attribute its own rules can select live', () => {
    // No snapshot name is fixed, so none of these can stand for a marker.
    for (const name of ['data-ventrilo-root', 'data-ventrilo-node'])
      assert.equal(droppedAttribute(name), false, name);
  });

  void it('keeps only web and mail links, made absolute', () => {
    const base = 'https://example.org/a/b.html';
    assert.equal(linkHref('../c?d#e', base), 'https://example.org/c?d#e');
    assert.equal(
      linkHref('mailto:x@example.org', base),
      'mailto:x@example.org',
    );
    for (const href of [
      'javascript:alert(1)',
      ' JavaScript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'blob:https://example.org/1',
      'file:///etc/passwd',
      'vbscript:x',
    ])
      assert.equal(linkHref(href, base), null, href);
  });
});

void describe('snapshot escaping and tokens', () => {
  void it('escapes page text and attribute values out of markup', () => {
    assert.equal(
      escapeText('<script>a && b</script>'),
      '&lt;script&gt;a &amp;&amp; b&lt;/script&gt;',
    );
    assert.equal(
      escapeAttribute('x" onload="alert(1)'),
      'x&quot; onload=&quot;alert(1)',
    );
    assert.equal(escapeAttribute('a"&b'), 'a&quot;&amp;b');
    assert.equal(
      escapeAttribute('x"></title><script>alert(1)</script>'),
      'x&quot;&gt;&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;',
    );
  });

  void it('substitutes only the writer’s own tokens', () => {
    const token = randomToken();
    assert.match(token, /^[a-f0-9]{16}$/u);
    assert.notEqual(randomToken(), token);
    const tokens = snapshotTokens(token);
    const other = snapshotTokens(randomToken());
    // Page text that imitates a token without knowing this snapshot's random
    // token, including another snapshot's token and the bare prefixes.
    const pageText = escapeText(
      `${other.resource(0)} ventrilo-res-0 ventrilo-res--1 ${other.sheet(2)}`,
    );
    const markup = `<p>${pageText}</p><img src="${tokens.resource(3)}"><i>${tokens.sheet(1)}</i>`;
    const substituted = markup
      .replace(tokens.resourcePattern, 'R$1')
      .replace(tokens.sheetPattern, 'S$1');
    assert.equal(substituted, `<p>${pageText}</p><img src="R3"><i>S1</i>`);
  });

  void it('refuses a token page text could share', () => {
    for (const token of ['', '(\\d+)', 'ventrilo'])
      assert.throws(snapshotTokens.bind(null, token), token);
  });

  void it('names every marker, added element and layer with the token', () => {
    const token = randomToken();
    const { renamed, ...fixed } = snapshotNames(token);
    // A page's element name cannot produce one of the snapshot's own names.
    const own = [...Object.values(fixed), renamed('form'), renamed('slot')];
    const other = snapshotNames(randomToken());
    const others = new Set<unknown>(Object.values(other));
    for (const name of own) {
      assert.equal(name.includes(`ventrilo-${token}-`), true, name);
      assert.equal(others.has(name), false, name);
    }
    assert.equal(new Set(own).size, own.length);
    assert.notEqual(renamed('form'), other.renamed('form'));
  });

  void it('refuses a snapshot whose token could end a name', () => {
    const snapshot = (token: unknown) => ({
      html: '<!doctype html><html></html>',
      token,
      root: {
        layoutWidth: 1,
        layoutHeight: 1,
        innerWidth: 1,
        innerHeight: 1,
        pixelRatio: 1,
        offsetX: 0,
        rootFontSize: 'medium',
        canvasColor: 'rgb(255, 255, 255)',
        media: {},
        quirks: false,
      },
      missing: [],
    });
    for (const token of [
      '',
      'x"] *{',
      'ABCDEF0123456789',
      '0123456789abcde',
      undefined,
    ])
      assert.equal(
        documentSnapshotSchema.safeParse(snapshot(token)).success,
        false,
      );
    assert.equal(
      documentSnapshotSchema.safeParse(snapshot(randomToken())).success,
      true,
    );
  });
});

void describe('snapshot markup helpers', () => {
  void it('writes an empty image of the intrinsic size', () => {
    assert.equal(
      placeholderImage(120.12345, 80),
      "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120.123' height='80'/%3E",
    );
  });

  void it('removes only the style attribute', () => {
    assert.equal(
      withoutStyle(' data-style="x" style="color:red" id="a"'),
      ' data-style="x" id="a"',
    );
  });

  void it('leaves out doctype identifiers that could end it early', () => {
    assert.equal(
      doctypeMarkup('html', '-//W3C//DTD HTML 4.01//EN', 'x">'),
      '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN">',
    );
    assert.equal(doctypeMarkup('html', '', ''), '<!DOCTYPE html>');
  });

  void it('recognizes limited-quirks doctypes', () => {
    assert.equal(
      limitedQuirksDoctype(
        'CSS1Compat',
        '-//W3C//DTD XHTML 1.0 Transitional//EN',
        '',
      ),
      true,
    );
    assert.equal(
      limitedQuirksDoctype(
        'CSS1Compat',
        '-//W3C//DTD HTML 4.01 Transitional//EN',
        '',
      ),
      false,
    );
    assert.equal(
      limitedQuirksDoctype(
        'CSS1Compat',
        '-//W3C//DTD HTML 4.01 Transitional//EN',
        'http://www.w3.org/TR/html4/loose.dtd',
      ),
      true,
    );
    assert.equal(
      limitedQuirksDoctype(
        'BackCompat',
        '-//W3C//DTD XHTML 1.0 Transitional//EN',
        '',
      ),
      false,
    );
  });
});

function decoded(url: string): string {
  assert.ok(url.startsWith('data:image/svg+xml,'));
  return decodeURIComponent(url.slice('data:image/svg+xml,'.length));
}

void describe('unavailableImage', () => {
  void it('keeps the intrinsic size and lays the label out in the shown box', () => {
    const svg = decoded(
      unavailableImage(
        { width: 1600, height: 900 },
        { width: 640, height: 360 },
        'Image not loaded',
        'opaque',
      ),
    );
    assert.match(svg, /width="1600" height="900"/u);
    assert.match(svg, /viewBox="0 0 640 360" preserveAspectRatio="none"/u);
    assert.match(svg, />Image not loaded<\/text>/u);
    // The whole box is filled: it replaces paint that existed live.
    assert.match(
      svg,
      /<rect x="0.5" y="0.5" width="639" height="359" fill="#/u,
    );
  });

  void it('leaves a clear stand-in’s box unfilled and backs only its label', () => {
    const svg = decoded(
      unavailableImage(
        { width: 300, height: 500 },
        { width: 300, height: 500 },
        'Video not loaded',
        'clear',
      ),
    );
    assert.match(
      svg,
      /<rect x="0.5" y="0.5" width="299" height="499" fill="none" stroke=/u,
    );
    // One filled rectangle remains, the chip, well inside the box.
    const filled = Array.from(svg.matchAll(/<rect[^>]* fill="#[^>]*>/gu));
    assert.equal(filled.length, 1);
    const chip = /width="([\d.]+)" height="([\d.]+)"/u.exec(
      filled[0]?.[0] ?? '',
    );
    assert.ok(chip);
    assert.ok(Number(chip[1]) < 150 && Number(chip[2]) <= 22);
    assert.match(svg, />Video not loaded<\/text>/u);
  });

  void it('draws a clear stand-in too small to read as its outline alone', () => {
    const svg = decoded(
      unavailableImage(
        { width: 20, height: 10 },
        { width: 20, height: 10 },
        'Video not loaded',
        'clear',
      ),
    );
    assert.doesNotMatch(svg, /<text|fill="#/u);
  });

  void it('marks the interior of an unreadable canvas without obscuring it', () => {
    const size = { width: 20, height: 10 };
    const svg = decoded(
      unavailableImage(size, size, 'Canvas not readable', 'translucent'),
    );
    const tint =
      /width="100%" height="100%" fill="[^"]+" fill-opacity="([^"]+)"/u.exec(
        svg,
      );
    assert.ok(tint);
    const opacity = Number(tint[1]);
    assert.ok(opacity > 0 && opacity < 1);
    assert.doesNotMatch(svg, /<text/u);
  });

  void it('escapes the label and omits it in a box too small to read', () => {
    assert.match(
      decoded(
        unavailableImage(
          { width: 200, height: 50 },
          { width: 200, height: 50 },
          'a<b&c',
          'opaque',
        ),
      ),
      />a&lt;b&amp;c</u,
    );
    assert.doesNotMatch(
      decoded(
        unavailableImage(
          { width: 20, height: 10 },
          { width: 20, height: 10 },
          'label',
          'opaque',
        ),
      ),
      /<text/u,
    );
  });
});
