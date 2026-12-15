import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  LOST_DECLARATION,
  faceKey,
  familyNames,
  fontFaceAt,
  importedCSS,
  keptImageSets,
  replaceImports,
  rewriteCSSURLs,
  splitImports,
  styleText,
  usableFontSources,
} from '../../extension/dom-capture/snapshot/css.ts';
import {
  canvasColor,
  containsPositioned,
  gutterPadding,
  isUnreferencedSvgContainerDescendant,
  shiftedInsets,
  type Insets,
  svgImageOutsideView,
  viewportUses,
  type ContainingStyle,
  type GutterBox,
} from '../../extension/dom-capture/snapshot/layout.ts';
import { breaksOnReparse } from '../../extension/dom-capture/snapshot/markup.ts';
import {
  cacheEvictions,
  compactionScale,
  decodeDataURL,
  inlineCharge,
  isFontURL,
  plainMimeType,
  readCapped,
  worthCompacting,
} from '../../extension/dom-capture/snapshot/resource-rules.ts';
import {
  createSnapshotWriter,
  planSnapshotElements,
} from '../../extension/dom-capture/snapshot/serialize.ts';
import { withGlobals } from './page-functions.ts';

const seenURLs: string[] = [];
function recordReference(raw: string): string {
  seenURLs.push(raw);
  return `ref:${raw}`;
}
const changed = (): string => 'changed';
const quotedSVG = (): string => 'data:image/svg+xml,"a\\b\nc';
const imports: unknown[] = [];
function recordImport(statement: unknown): string {
  imports.push(statement);
  return '[import]';
}

function collectImports(
  css: string,
  base = 'https://example.com/main.css',
  marker = '[ok]',
): { readonly text: string; readonly imports: unknown[] } {
  const found: unknown[] = [];
  const text = replaceImports(css, base, (statement) => {
    found.push(statement);
    return marker;
  });
  return { text, imports: found };
}

function assertMaskedCSSComments(): void {
  const seen: { raw: string; offset: number; face: unknown }[] = [];
  const css =
    '/* @font-face { font-family: "Fake"; url(https://evil.test/in-comment.png) */ ' +
    'div/*keep*/.cls{background:url(https://good.test/a.png)} ' +
    '@font-face{/* font-family: "Spoof"; */ font-family: "Real/*Font*/"; /* } */ src:url("https://good.test/f/*1*/.woff2")} ' +
    'a{background:url(https://good.test/unquoted/*ok*/.png)} ' +
    '@namespace /* ns */ svg url(http://www.w3.org/2000/svg); ' +
    '/* @namespace */ b{background:url(https://good.test/b.png)} ' +
    '/* unterminated url(https://evil.test/unclosed.png)';
  const rewritten = rewriteCSSURLs(css, (raw, offset, fontFace) => {
    const face = fontFace();
    assert.deepEqual(face, fontFaceAt(css, offset));
    seen.push({ raw, offset, face });
    return `ref:${raw}`;
  });
  assert.deepEqual(
    seen.map(({ raw, face }) => ({ raw, face })),
    [
      { raw: 'https://good.test/a.png', face: null },
      {
        raw: 'https://good.test/f/*1*/.woff2',
        face: { family: 'real/*font*/' },
      },
      { raw: 'https://good.test/unquoted/*ok*/.png', face: null },
      { raw: 'https://good.test/b.png', face: null },
    ],
  );
  // Compound selector `div/*keep*/.cls` is preserved verbatim without injecting whitespace.
  assert.ok(
    rewritten.includes(
      'div/*keep*/.cls{background:url("ref:https://good.test/a.png")}',
    ),
  );
  assert.ok(
    rewritten.includes(
      '@namespace /* ns */ svg url(http://www.w3.org/2000/svg);',
    ),
  );
  assert.ok(
    rewritten.includes('/* unterminated url(https://evil.test/unclosed.png)'),
  );

  // Commented-out @import is ignored by both replaceImports and splitImports,
  // while comments inside a live @import are masked before parsing layer/media.
  const importCss =
    '/* @import "evil.css"; */ ' +
    '@import /* c */ url("good/*1*/.css") /* layer(bad) */ screen; ' +
    'div/*keep*/.cls{color:red} ' +
    '/* @import "unclosed.css";';
  const split = splitImports(importCss);
  assert.equal(
    split.imports,
    '@import /* c */ url("good/*1*/.css") /* layer(bad) */ screen;',
  );
  assert.equal(
    split.rest,
    '/* @import "evil.css"; */  div/*keep*/.cls{color:red} /* @import "unclosed.css";',
  );
  const replaced = collectImports(
    importCss,
    'https://example.com/css/main.css',
  );
  assert.deepEqual(replaced.imports, [
    {
      href: 'https://example.com/css/good/*1*/.css',
      layer: null,
      media: 'screen',
    },
  ]);
  assert.equal(
    replaced.text,
    '/* @import "evil.css"; */ [ok] div/*keep*/.cls{color:red} /* @import "unclosed.css";',
  );
}

function assertBadCSSUrlMasking(): void {
  const commentPayload =
    '/* ) @import "https://evil.test/pwn.css"; url(https://evil.test/pwn.png) */';
  const badUrlPayload =
    'foo @import "https://evil.test/pwn.css"; url(https://evil.test/pwn.png)';
  const nonUrlTopLevelPrefixes = [
    '#url',
    '@url',
    'a.\\+url',
    'a.\\\\url',
    'a.\\ url',
    'a.\\3a url',
    '#1url',
    '#\\url',
    '@\\url',
  ];
  const nonUrlValuePrefixes = [
    '1url',
    '1.5url',
    '-1url',
    '+1url',
    '.5url',
    '-url',
    '--url',
    '\u0000url',
  ];
  const badUrlValuePrefixes = [
    '1%url',
    '1.url',
    '1e+url',
    '\\url',
    'u\\rl',
    'ur\\l',
    '\\75 rl',
    '\\75\r\nrl',
    '\\000075\\72\\6c ',
    '\\55\\52\\4C',
  ];
  const bypassCases = [
    'a{background:url(foo /* @import "https://evil.test/pwn.css"; @font-face{font-family:"x";src:url(https://evil.test/pwn.woff2)} */ )}',
    'a{background:url(unclosed; }\n/* @import "https://evil.test/pwn.css"; url(https://evil.test/pwn.png) */',
    'a{background:url(foo @import "https://evil.test/pwn.css"; )}',
    'a{background:url(foo @font-face{font-family:"x";src:url("https://evil.test/pwn.woff2")} )}',
    'a{background:url(foo"bar /* @import "https://evil.test/pwn.css"; */ )}',
    'a{background:url(foo\'bar /* @import "https://evil.test/pwn.css"; */ )}',
    'a{background:url(foo(bar /* @import "https://evil.test/pwn.css"; */ )}',
    'a{background:url(foo\u0001/* @import "https://evil.test/pwn.css"; */ )}',
    'a{background:url(foo\u000b/* @import "https://evil.test/pwn.css"; */ )}',
    'a{background:url(foo\\\n/* @import "https://evil.test/pwn.css"; */ )}',
    'a{background:url(foo\\) /* @import "https://evil.test/pwn.css"; */ )}',
    // Non-url tokens (`#url`, `@url`, escaped-prefix idents, dimensions, NUL-prefixed idents)
    // must NOT start a fake `<bad-url-token>` that unmasks trailing comments.
    ...nonUrlTopLevelPrefixes.map((p) => `${p}(foo ${commentPayload}`),
    ...nonUrlValuePrefixes.map((p) => `a{b:${p}(foo ${commentPayload}}`),
    // Real `<bad-url-token>` after `<CDO-token>` (`<!--`), `<CDC-token>` (`-->`),
    // percentages, non-dimension delims, and CSS §4.3.7 escaped spellings of `url`.
    'a{}<!--url(foo @import "https://evil.test/pwn.css"; @font-face{font-family:"x";src:url("https://evil.test/pwn.woff2")} )',
    `a{}-->url(${badUrlPayload})`,
    ...badUrlValuePrefixes.map((p) => `a{b:${p}(${badUrlPayload})}`),
    `a{}<!--\\75 rl(${badUrlPayload})`,
  ];
  for (const badCss of bypassCases) {
    const urls: string[] = [];
    const rewritten = rewriteCSSURLs(badCss, (raw, _offset, fontFace) => {
      urls.push(`${raw}:${fontFace()?.family ?? 'none'}`);
      return `ref:${raw}`;
    });
    assert.deepEqual(urls, [], badCss);
    assert.equal(rewritten, badCss, badCss);
    assert.deepEqual(
      collectImports(badCss, 'https://example.com/main.css', '[bad]'),
      { text: badCss, imports: [] },
      badCss,
    );
    assert.deepEqual(splitImports(badCss), { imports: '', rest: badCss });
  }

  // First unescaped `)` closes <bad-url-token> per CSS Syntax Level 3 §4.3.14,
  // leaving subsequent real rules and valid unquoted URLs intact.
  const trailing =
    'a{b:url(foo /* )}; @font-face{font-family:"Real";src:url(  https://good.test/real.woff2  )} /* */';
  const found: { raw: string; face: unknown }[] = [];
  rewriteCSSURLs(trailing, (raw, offset, fontFace) => {
    const face = fontFace();
    assert.deepEqual(face, fontFaceAt(trailing, offset));
    found.push({ raw, face });
    return `ref:${raw}`;
  });
  assert.deepEqual(found, [
    { raw: 'https://good.test/real.woff2', face: { family: 'real' } },
  ]);

  // A real URL and `@import` after a `#url(...)` comment stay active while the
  // commented `@import` inside `#url(...)` stays masked.
  const afterHashUrl: string[] = [];
  assert.equal(
    rewriteCSSURLs(
      '#url(foo bar /* ) */) a{b:url(https://good.test/after.png)}',
      (raw) => {
        afterHashUrl.push(raw);
        return `ref:${raw}`;
      },
    ),
    '#url(foo bar /* ) */) a{b:url("ref:https://good.test/after.png")}',
  );
  assert.deepEqual(afterHashUrl, ['https://good.test/after.png']);
  assert.deepEqual(
    collectImports(
      '#url(foo /* ) @import "https://evil.test/pwn.css"; */) @import "https://good.test/after.css";',
    ),
    {
      text: '#url(foo /* ) @import "https://evil.test/pwn.css"; */) [ok]',
      imports: [
        { href: 'https://good.test/after.css', layer: null, media: '' },
      ],
    },
  );

  // CSS Syntax Level 3 §3.3 replaces U+0000 with U+FFFD before tokenization,
  // so unquoted `url(...)` containing NUL stays a valid `<url-token>` rather
  // than `<bad-url-token>` across rewriteCSSURLs, replaceImports, and splitImports.
  const nulUrl = 'https://ex.test/a\u0000b';
  const nulSeen: string[] = [];
  assert.equal(
    rewriteCSSURLs(`a{background:url(${nulUrl})}`, (raw) => {
      nulSeen.push(raw);
      return `ref:${raw}`;
    }),
    `a{background:url("ref:${nulUrl}")}`,
  );
  assert.deepEqual(nulSeen, [nulUrl]);
  const nulImportCss = `@import url(${nulUrl}); a{color:red}`;
  assert.deepEqual(collectImports(nulImportCss), {
    text: '[ok] a{color:red}',
    imports: [{ href: 'https://ex.test/a%00b', layer: null, media: '' }],
  });
  assert.deepEqual(splitImports(nulImportCss), {
    imports: `@import url(${nulUrl});`,
    rest: ' a{color:red}',
  });
}

function assertCharsetImportMasking(): void {
  // Unescaped newline closes a bad-string token before `/*`, so the trailing
  // comment stays masked and cannot be unmasked by `@charset` removal.
  for (const newline of ['\n', '\r', '\f']) {
    const bypass = `@charset "foo${newline}/* "; @import "https://evil.test/pwn.css"; */`;
    assert.deepEqual(
      collectImports(bypass, 'https://example.com/main.css', '[bad]'),
      { text: bypass, imports: [] },
    );
  }

  // Commented `@charset "` quotes do not swallow a live `@import` between comments.
  assert.deepEqual(
    collectImports(
      '/* @charset " */ @import \'https://good.test/real.css\'; /* "; */',
    ),
    {
      text: '/* @charset " */ [ok] /* "; */',
      imports: [{ href: 'https://good.test/real.css', layer: null, media: '' }],
    },
  );

  // `@charset` whose string spells an `@import` is removed without firing `replace`,
  // and commented `@charset` stays untouched.
  assert.deepEqual(
    collectImports(
      '/* @charset "utf-8"; */ @charset "@import \'https://evil.test/pwn.css\';"; @import "https://good.test/ok.css";',
    ),
    {
      text: '/* @charset "utf-8"; */  [ok]',
      imports: [{ href: 'https://good.test/ok.css', layer: null, media: '' }],
    },
  );
}

// Which url()s a test's page loaded, as written.
const every = (): boolean => true;
const none = (): boolean => false;
const only =
  (...loaded: string[]) =>
  (raw: string): boolean =>
    loaded.includes(raw);

void describe('snapshot CSS url() rewriting', () => {
  void it('replaces each form of url() with a quoted reference', () => {
    const css = rewriteCSSURLs(
      'a{background:url(a.png)} b{background:url("b c.png")} c{mask:url(\'d\\).svg\')}',
      recordReference,
    );
    assert.deepEqual(seenURLs, ['a.png', 'b c.png', 'd).svg']);
    assert.equal(
      css,
      'a{background:url("ref:a.png")} b{background:url("ref:b c.png")} c{mask:url("ref:d).svg")}',
    );
  });

  void it('keeps same-document references and @namespace URLs as written', () => {
    const source =
      '@namespace svg url(http://www.w3.org/2000/svg); a{filter:url(#shadow)} b{x:url()}';
    assert.equal(rewriteCSSURLs(source, changed), source);
  });

  void it('reads a quoted url() of any length', () => {
    // Longer than any inline resource the snapshot accepts, ending in an
    // escaped quote.
    const payload = 'A'.repeat(48_000_000);
    assert.equal(
      rewriteCSSURLs(`a{b:url("data:;base64,${payload}\\"")}`, changed),
      'a{b:url("changed")}',
    );
    assert.equal(
      rewriteCSSURLs(`a{b:url('data:;base64,${payload}\\'')}`, changed),
      'a{b:url("changed")}',
    );
  });

  void it('escapes quotes, backslashes and newlines in the reference', () => {
    assert.equal(
      rewriteCSSURLs('a{b:url(x)}', quotedSVG),
      'a{b:url("data:image/svg+xml,\\"a\\\\b\\a c")}',
    );
  });
});

void describe('snapshot font faces', () => {
  void it('finds the family of the @font-face block around a source', () => {
    const css =
      '@font-face{font-family:"Inter Var";src:url(inter.woff2)} a{background:url(bg.png)}';
    assert.deepEqual(fontFaceAt(css, css.indexOf('url(inter')), {
      family: 'inter var',
    });
    assert.equal(fontFaceAt(css, css.indexOf('url(bg')), null);
    assert.deepEqual(fontFaceAt('@font-face{src:url(x.woff)}', 16), {
      family: null,
    });
  });

  void it('lists computed families unquoted and lowercase', () => {
    assert.deepEqual(familyNames('"Helvetica Neue", Arial, sans-serif'), [
      'helvetica neue',
      'arial',
      'sans-serif',
    ]);
  });

  void it('keys a FontFace and its rule alike, folding keyword weights', () => {
    assert.equal(
      faceKey('"Inter"', '', 'bold', ''),
      faceKey('inter', 'normal', '700', 'U+0-10FFFF'),
    );
    assert.notEqual(
      faceKey('inter', 'italic', '400', ''),
      faceKey('inter', 'normal', '400', ''),
    );
  });

  void it('keeps the source the page requested after the local ones', () => {
    const list =
      'local("Inter"), url(a.eot?#iefix) format("embedded-opentype"), url(a.woff2) format("woff2"), url(a.woff) format("woff")';
    // Nothing known of the page's requests: the first usable source.
    assert.equal(
      usableFontSources(list, every, none),
      'local("Inter"), url(a.woff2) format("woff2")',
    );
    // The browser passed over the first source and requested the second.
    assert.equal(
      usableFontSources(list, only('a.woff'), none),
      'local("Inter"), url(a.woff) format("woff")',
    );
    // It requested none: the face came from the device.
    assert.equal(usableFontSources(list, none, none), 'local("Inter")');
    // It requested none, and one answers as refused: the page asked for that
    // one, so it stays to be reported missing, not dropped for the device's.
    assert.equal(
      usableFontSources(list, none, only('a.woff')),
      'local("Inter"), url(a.woff) format("woff")',
    );
    assert.equal(
      usableFontSources(list, none, every),
      'local("Inter"), url(a.woff2) format("woff2")',
    );
    // A source it loaded after one that was refused is the one it shows.
    assert.equal(
      usableFontSources(list, only('a.woff'), only('a.woff2')),
      'local("Inter"), url(a.woff) format("woff")',
    );
    // No local source comes first, so the first usable one stays.
    assert.equal(
      usableFontSources('url(a.woff2), url(a.woff)', none, none),
      'url(a.woff2)',
    );
    assert.equal(
      usableFontSources('url(a.woff2), local("Inter")', none, none),
      'url(a.woff2)',
    );
    assert.equal(
      usableFontSources('url("a b.woff2"), url(c.woff)', only('c.woff'), none),
      'url(c.woff)',
    );
    const single = 'url(a.woff2) format("woff2")';
    assert.equal(usableFontSources(single, every, none), single);
    assert.equal(usableFontSources('local(Arial)', none, none), 'local(Arial)');
    const legacy = 'url(a.eot) format("embedded-opentype")';
    assert.equal(usableFontSources(legacy, none, every), legacy);
    const inline = 'url("data:font/woff2;base64,AA,BB==")';
    assert.equal(usableFontSources(inline, every, none), inline);
  });

  void it('cuts an image-set to the candidate Chrome loads', () => {
    const cut = (set: string, ratio: number): string =>
      keptImageSets(`a{b:image-set(${set})}`, none, ratio).slice(
        'a{b:image-set('.length,
        -2,
      );
    // Measured on Chrome for Testing 153: in order of resolution, the first
    // at or above the device's ratio, or else the highest.
    const three = 'url(1.png) 1x, url(2.png) 2x, url(3.png) 3x';
    assert.equal(cut(three, 1), 'url(1.png) 1x');
    assert.equal(cut(three, 1.25), 'url(2.png) 2x');
    assert.equal(cut(three, 2), 'url(2.png) 2x');
    assert.equal(cut(three, 3), 'url(3.png) 3x');
    assert.equal(cut(three, 4), 'url(3.png) 3x');
    assert.equal(cut('url(3.png) 3x, url(1.png) 1x', 1), 'url(1.png) 1x');
    assert.equal(
      cut('url(a.png) 0.5x, url(b.png) 0.75x', 1),
      'url(b.png) 0.75x',
    );
    // No resolution is 1x; among equals the first written; other units.
    assert.equal(cut('url(a.png), url(b.png) 2x', 1), 'url(a.png)');
    assert.equal(cut('url(a.png), url(b.png) 2x', 1.5), 'url(b.png) 2x');
    assert.equal(cut('url(a.png) 1x, url(b.png) 1x', 1), 'url(a.png) 1x');
    assert.equal(
      cut('url(a.png) 96dpi, url(b.png) 192dpi', 2),
      'url(b.png) 192dpi',
    );
    assert.equal(
      cut('url(a.png) 37.8dpcm, url(b.png) 2dppx', 1),
      'url(a.png) 37.8dpcm',
    );
    // A candidate without a URL is chosen like any other, and loads nothing.
    assert.equal(
      cut('linear-gradient(red, blue) 1x, url(b.png) 2x', 1),
      'linear-gradient(red, blue) 1x',
    );
    // A type Chrome does not load is passed over, whatever its resolution.
    assert.equal(
      cut(
        'url(a.tiff) type("image/tiff") 1x, url(a.svg) 1x type("image/svg+xml"), url(a.png) type("IMAGE/PNG") 1x',
        1,
      ),
      'url(a.png) type("IMAGE/PNG") 1x',
    );
    // One it loads is chosen like an untyped candidate.
    assert.equal(
      cut('url(a.jxl) type("image/jxl") 1x, url(a.png) 1x', 1),
      'url(a.jxl) type("image/jxl") 1x',
    );
    assert.equal(
      cut('url(a.tiff) type("image/tiff"), url(a.jpg) type("image/pjpeg")', 1),
      'url(a.jpg) type("image/pjpeg")',
    );
    // Formats best first, each at two densities: the first format it loads,
    // at the device's density.
    const formats =
      'url("g.heic") type("image/heic") 1x, url("g-2x.heic") type("image/heic") 2x, url("g.avif") type("image/avif") 1x, url("g-2x.avif") type("image/avif") 2x, url("g.jpg") type("image/jpeg") 1x, url("g-2x.jpg") type("image/jpeg") 2x';
    assert.equal(cut(formats, 1), 'url("g.avif") type("image/avif") 1x');
    assert.equal(cut(formats, 2), 'url("g-2x.avif") type("image/avif") 2x');
    // Strings name URLs too; a quoted comma or parenthesis splits nothing.
    assert.equal(cut(`"a 1x.png" 1x, 'b.png' 2x`, 2), `'b.png' 2x`);
    assert.equal(
      cut('url("p,(q 2x.png") 1x, url(r.png) 2x', 1),
      'url("p,(q 2x.png") 1x',
    );
  });

  void it('lets the requests the page made overrule the candidate it expects', () => {
    const set =
      'a{background-image:linear-gradient(red,blue),image-set(url("one.png") 1dppx, url("two.png") 2dppx, url("three.png") 3dppx)}';
    const kept = (candidates: string): string =>
      `a{background-image:linear-gradient(red,blue),image-set(${candidates})}`;
    // Nothing requested yet, or nothing listed: the candidate Chrome chooses.
    assert.equal(keptImageSets(set, none, 2), kept('url("two.png") 2dppx'));
    // Requested, with others: that candidate alone.
    assert.equal(
      keptImageSets(set, only('one.png', 'two.png'), 2),
      kept('url("two.png") 2dppx'),
    );
    assert.equal(keptImageSets(set, every, 1), kept('url("one.png") 1dppx'));
    // The page requested another and not that one: its requests decide.
    assert.equal(
      keptImageSets(set, only('three.png'), 2),
      kept('url("three.png") 3dppx'),
    );
    // A single candidate, and CSS without a set, stay as written.
    const single = 'a{b:image-set(url(x.png) 2x)}';
    assert.equal(keptImageSets(single, none, 1), single);
    const plain = 'a{b:url(x.png)}';
    assert.equal(keptImageSets(plain, none, 1), plain);
  });

  void it('reads no candidate of an image-set it cannot choose from', () => {
    // A resolution it cannot weigh, with nothing requested: every URL emptied.
    assert.equal(
      keptImageSets(
        `a{b:image-set(url("/stream") calc(1x * 2), url(https://tracker.example/?leak) 2x type("image/png"), 'three.png' 3x, linear-gradient(red, blue) 4x)}`,
        none,
        1,
      ),
      'a{b:image-set(url("data:,") calc(1x * 2), url("data:,") 2x type("image/png"), url("data:,") 3x, linear-gradient(red, blue) 4x)}',
    );
    // The page's requests still say what it chose.
    assert.equal(
      keptImageSets(
        'a{b:image-set(url(one.png) calc(1x * 2), url(two.png) 1x)}',
        only('one.png'),
        1,
      ),
      'a{b:image-set(url(one.png) calc(1x * 2))}',
    );
    // Chrome loads none of these types, and neither does the snapshot.
    assert.equal(
      keptImageSets('a{b:image-set(url(a.tiff) type("image/tiff"))}', none, 1),
      'a{b:image-set(url("data:,") type("image/tiff"))}',
    );
  });

  void it('cuts each image-set alone, whatever its spelling', () => {
    assert.equal(
      keptImageSets(
        'a{b:-webkit-image-set(url(x\\,y.png) 1x, url(z.png) 2x)}c{d:IMAGE-SET(url(p.png) 1x, url(r.png) 2x)}',
        none,
        2,
      ),
      'a{b:-webkit-image-set(url(z.png) 2x)}c{d:IMAGE-SET(url(r.png) 2x)}',
    );
    // A set that never closes is left, and does not stop the next one.
    assert.equal(
      keptImageSets(
        'a{b:"image-set("}c{d:image-set(url(one.png) 1x, url(two.png) 2x)}',
        none,
        2,
      ),
      'a{b:"image-set("}c{d:image-set(url(two.png) 2x)}',
    );
    // A candidate that needs no request is never listed: it is no sign that
    // the page chose otherwise, and is kept when Chrome chooses it.
    const inline =
      'a{b:image-set(url("data:image/png;base64,AA") 1x, url(hero.png) 2x)}';
    assert.equal(
      keptImageSets(inline, none, 2),
      'a{b:image-set(url(hero.png) 2x)}',
    );
    assert.equal(
      keptImageSets(inline, none, 1),
      'a{b:image-set(url("data:image/png;base64,AA") 1x)}',
    );
    // Nor is a request for the other candidate, which another rule or an
    // element can have made, a sign that the page chose it here.
    assert.equal(
      keptImageSets(inline, only('hero.png'), 1),
      'a{b:image-set(url("data:image/png;base64,AA") 1x)}',
    );
    assert.equal(
      keptImageSets(
        'a{b:image-set(url( BLOB:https://site.example/1 ) 1x, url(hero.png) 2x)}',
        only('hero.png'),
        1,
      ),
      'a{b:image-set(url( BLOB:https://site.example/1 ) 1x)}',
    );
    // A chosen candidate that does need a request is still overruled.
    assert.equal(
      keptImageSets(
        'a{b:image-set(url(small.png) 1x, url(hero.png) 2x)}',
        only('hero.png'),
        1,
      ),
      'a{b:image-set(url(hero.png) 2x)}',
    );
    // Text that spells a set, in a string or a comment, is left as written.
    for (const text of [
      'a::before{content:"image-set(one, two)"}',
      "a::before{content:'image-set(one, two)'}",
      'a{/* image-set(one, two) */b:c}',
      'a::before{content:"a \\" image-set(one, two)"}',
    ])
      assert.equal(keptImageSets(text, none, 1), text);
    assert.equal(
      keptImageSets(
        'a::before{content:"image-set(one, two)"}c{d:image-set(url(one.png) 1x, url(two.png) 2x)}',
        none,
        2,
      ),
      'a::before{content:"image-set(one, two)"}c{d:image-set(url(two.png) 2x)}',
    );
    const open = 'a{b:image-set(url(x.png) 1x';
    assert.equal(keptImageSets(open, none, 1), open);
  });
});

void describe('snapshot style text', () => {
  void it('escapes what the HTML parser acts on and keeps range queries', () => {
    assert.equal(
      styleText('a::after{content:"</style>&amp"}@media (width < 96rem){}'),
      'a::after{content:"\\3c /style>\\26 amp"}@media (width < 96rem){}',
    );
    assert.equal(styleText('a{content:"\\<b"}'), 'a{content:"\\3c b"}');
  });

  void it('inserts a space before media-query range keywords outside strings/comments and escapes < everywhere else', () => {
    // Minified range queries outside strings/comments get a space before the keyword.
    assert.equal(
      styleText(
        '@media (46rem<width) and (300px<height) and (1/1<aspect-ratio) and (2dppx<resolution) and (10rem<inline-size) and (10rem<block-size) and (100px<device-width) and (100px<device-height) and (1/1<device-aspect-ratio) and (10px<WIDTH){}',
      ),
      '@media (46rem< width) and (300px< height) and (1/1< aspect-ratio) and (2dppx< resolution) and (10rem< inline-size) and (10rem< block-size) and (100px< device-width) and (100px< device-height) and (1/1< device-aspect-ratio) and (10px< WIDTH){}',
    );
    // Custom identifiers with a range keyword prefix are still escaped.
    assert.equal(styleText('<width-custom>'), '\\3c width-custom>');
    // Inside double- and single-quoted strings, range keywords are ALWAYS escaped.
    assert.equal(
      styleText(
        'a{content:"<width><script>x</script></width>";--b:\'<height>&amp;\'}',
      ),
      'a{content:"\\3c width>\\3c script>x\\3c /script>\\3c /width>";--b:\'\\3c height>\\26 amp;\'}',
    );
    // Unterminated strings stop at unescaped newlines or EOF; escaped newlines continue them.
    assert.equal(
      styleText('a{content:"<width\n@media (46rem<width){}'),
      'a{content:"\\3c width\n@media (46rem< width){}',
    );
    assert.equal(
      styleText('a{content:"line1\\\n<width"}'),
      'a{content:"line1\\\n\\3c width"}',
    );
    assert.equal(
      styleText('a{content:"unterminated <width'),
      'a{content:"unterminated \\3c width',
    );
    // Escaped backslash before closing quote closes the string normally.
    assert.equal(
      styleText('a{content:"\\\\"}@media (46rem<width){}'),
      'a{content:"\\\\"}@media (46rem< width){}',
    );
    // Comments (including unterminated /*) always escape < and &.
    assert.equal(
      styleText('/* <width> &amp; </style> */ @media (46rem<width){}'),
      '/* \\3c width> \\26 amp; \\3c /style> */ @media (46rem< width){}',
    );
    assert.equal(
      styleText('/* unterminated <width><height>'),
      '/* unterminated \\3c width>\\3c height>',
    );
    // Odd backslash escapes outside strings escape to \3c instead of inserting space.
    assert.equal(
      styleText('.\\<width{color:red}.\\\\\\<width{color:blue}'),
      '.\\3c width{color:red}.\\\\\\3c width{color:blue}',
    );
    assert.equal(
      styleText('.\\\\<width{color:green}'),
      '.\\\\< width{color:green}',
    );
    // Unquoted url(...) escapes <width to \3c width (no inserted space) and & to \26 .
    assert.equal(
      styleText(
        'a{background:url(https://example.test/<width?a=1&b=2);mask:URL(https://example.test/\\<height)}',
      ),
      'a{background:url(https://example.test/\\3c width?a=1\\26 b=2);mask:URL(https://example.test/\\3c height)}',
    );
    // Non-url custom function ending in url( does not swallow following range queries.
    assert.equal(
      styleText('a{x:my-url(1)}@media (46rem<width){}'),
      'a{x:my-url(1)}@media (46rem< width){}',
    );
    // Malformed/unclosed unquoted url(...) (<bad-url-token>) still escapes < and &
    // without inserting range-query spaces inside the token.
    assert.equal(
      styleText('a{b:url(foo <width) @media (46rem<width){}'),
      'a{b:url(foo \\3c width) @media (46rem< width){}',
    );
    assert.equal(
      styleText('a{b:url(foo /* <width> &amp; */ )}'),
      'a{b:url(foo /* \\3c width> \\26 amp; */ )}',
    );
    assert.equal(
      styleText('a{b:url(unclosed <width'),
      'a{b:url(unclosed \\3c width',
    );
    assert.equal(
      styleText('a{b:url(foo\\\n<width)}@media (46rem<width){}'),
      'a{b:url(foo\\\n\\3c width)}@media (46rem< width){}',
    );
    // Escaped CRLF continues CSS strings (without closing early at `\n`) and
    // triggers `<bad-url-token>` inside unquoted `url()`.
    assert.equal(
      styleText('a{content:"line1\\\r\n<width"}@media (46rem<width){}'),
      'a{content:"line1\\\r\n\\3c width"}@media (46rem< width){}',
    );
    assert.equal(
      styleText('a{content:"\\22\r\n<width"}@media (46rem<width){}'),
      'a{content:"\\22\r\n\\3c width"}@media (46rem< width){}',
    );
    assert.equal(
      styleText('a{b:url(foo\\\r\n<width)}@media (46rem<width){}'),
      'a{b:url(foo\\\r\n\\3c width)}@media (46rem< width){}',
    );
    // Backslashes inside CSS comments are literal, so `</style>` is escaped
    // without consuming the preceding backslash.
    assert.equal(styleText('/* \\</style> */'), '/* \\\\3c /style> */');
    // Non-url tokens (`#url`, `@url`, escaped-prefix idents, dimensions) do not
    // enter `<bad-url-token>` and leave trailing comments and range queries intact.
    for (const prefix of [
      '#url',
      '@url',
      'a.\\+url',
      'a.\\\\url',
      'a.\\3a url',
      'a{b:1.5url',
    ]) {
      assert.equal(
        styleText(`${prefix}(foo /* ) " */ @media (46rem<width){}`),
        `${prefix}(foo /* ) " */ @media (46rem< width){}`,
        prefix,
      );
    }
    // `<CDO-token>` (`<!--`) and CSS-escaped `url(` tokens enter unquoted URL
    // mode and escape `<width` inside the URL while preserving outer range queries.
    assert.equal(
      styleText('<!--url(foo <width) @media (46rem<width){}'),
      '\\3c !--url(foo \\3c width) @media (46rem< width){}',
    );
    for (const escapedUrl of ['\\url', 'u\\rl', '\\75 rl']) {
      assert.equal(
        styleText(`a{b:${escapedUrl}(foo <width) @media (46rem<width){}`),
        `a{b:${escapedUrl}(foo \\3c width) @media (46rem< width){}`,
        escapedUrl,
      );
    }
  });

  void it('masks CSS comments across url(), @font-face, and @import without corrupting strings, offsets, or selectors', () => {
    assertMaskedCSSComments();
  });

  void it('masks malformed and unclosed unquoted url() tokens across url(), @font-face, and @import', () => {
    assertBadCSSUrlMasking();
  });

  void it('strips @charset only outside CSS comments without crossing newlines', () => {
    assertCharsetImportMasking();
  });

  void it('wraps imported rules in their media and layer', () => {
    assert.equal(importedCSS('a{}', '', null), 'a{}');
    assert.equal(
      importedCSS('a{}', 'print', 'base'),
      '@layer base {\n@media print {\na{}\n}\n}',
    );
  });

  void it('turns @import statements into their resolved URL, media and layer', () => {
    const text = replaceImports(
      '<!-- @charset "utf-8"; @import url("a.css") layer(base) screen; @import \'b.css\'; p{} -->',
      'https://example.com/css/main.css',
      recordImport,
    );
    assert.deepEqual(imports, [
      { href: 'https://example.com/css/a.css', layer: 'base', media: 'screen' },
      { href: 'https://example.com/css/b.css', layer: null, media: '' },
    ]);
    assert.equal(text.trim(), '[import] [import] p{}');
  });

  void it('separates @import statements from the rest of a sheet', () => {
    assert.deepEqual(splitImports('@import "a.css"; a{color:red}'), {
      imports: '@import "a.css";',
      rest: ' a{color:red}',
    });
  });

  void it('recognizes declarations the CSSOM lost', () => {
    assert.equal(LOST_DECLARATION.test('a{animation: ;color:red}'), true);
    assert.equal(LOST_DECLARATION.test('a{color:red}'), false);
  });
});

void describe('snapshot resource rules', () => {
  void it('charges base64 characters for each use', () => {
    assert.equal(inlineCharge(3, 1), 4);
    assert.equal(inlineCharge(4, 1), 8);
    assert.equal(inlineCharge(3, 3), 12);
    assert.equal(inlineCharge(3, 0), 4);
  });

  void it('compacts only large images shown much smaller', () => {
    const large = { width: 2000, height: 1000 };
    assert.equal(worthCompacting(large, { width: 500, height: 250 }), true);
    assert.equal(worthCompacting(large, { width: 1000, height: 500 }), false);
    assert.equal(
      worthCompacting({ width: 900, height: 900 }, { width: 10, height: 10 }),
      false,
    );
    assert.equal(worthCompacting(null, { width: 10, height: 10 }), false);
    assert.equal(worthCompacting(large, null), false);
  });

  void it('scales a compacted image to cover its shown box', () => {
    const natural = { width: 4000, height: 2000 };
    assert.equal(compactionScale(natural, { width: 1000, height: 400 }), 0.25);
    assert.equal(compactionScale(natural, { width: 2400, height: 400 }), null);
    assert.equal(compactionScale(natural, null), null);
    assert.equal(
      compactionScale({ width: 900, height: 900 }, { width: 10, height: 10 }),
      null,
    );
  });

  void it('decodes base64 and percent-encoded data: URLs', () => {
    const base64 = decodeDataURL('data:image/png;base64,AAEC', 3);
    assert.ok(base64 !== null && base64 !== 'too-large');
    assert.equal(base64.mimeType, 'image/png');
    assert.deepEqual(Array.from(base64.bytes), [0, 1, 2]);
    const text = decodeDataURL('data:,a%20b', 3);
    assert.ok(text !== null && text !== 'too-large');
    assert.equal(text.mimeType, 'text/plain');
    assert.equal(new TextDecoder().decode(text.bytes), 'a b');
    const typed = decodeDataURL('data:text/css;charset=utf-8,a%7Bb%7D', 8);
    assert.ok(typed !== null && typed !== 'too-large');
    assert.equal(typed.mimeType, 'text/css');
    assert.equal(new TextDecoder().decode(typed.bytes), 'a{b}');
    assert.equal(decodeDataURL('data:;base64,%%%', 8), null);
    assert.equal(decodeDataURL('data:,%E0%A4%A', 8), null);
    assert.equal(decodeDataURL('data:image/png;base64', 8), null);
    assert.equal(decodeDataURL('https://example.com/a.png', 8), null);
  });

  void it('refuses a base64 data: URL past the byte limit', () => {
    // Six bytes; one more needs a second padded group.
    const fits = decodeDataURL(`data:;base64,${btoa('abcdef')}`, 6);
    assert.ok(fits !== null && fits !== 'too-large');
    assert.equal(new TextDecoder().decode(fits.bytes), 'abcdef');
    assert.equal(
      decodeDataURL(`data:;base64,${btoa('abcdefg')}`, 6),
      'too-large',
    );
    // As long as the limit's own encoding, and still one byte over it.
    assert.equal(decodeDataURL(`data:;base64,${btoa('abc')}`, 2), 'too-large');
    const empty = decodeDataURL('data:;base64,', 0);
    assert.ok(empty !== null && empty !== 'too-large');
    assert.equal(empty.bytes.byteLength, 0);
  });

  void it('refuses a percent-encoded data: URL past the byte limit', () => {
    const fits = decodeDataURL('data:,%E2%82%AC%E2%82%AC', 6);
    assert.ok(fits !== null && fits !== 'too-large');
    assert.equal(new TextDecoder().decode(fits.bytes), '\u20ac\u20ac');
    assert.equal(decodeDataURL('data:,%E2%82%AC%E2%82%ACa', 6), 'too-large');
    assert.equal(decodeDataURL('data:,abcdefg', 6), 'too-large');
    // Short enough to be decoded, and stopped at the limit while encoding.
    assert.equal(decodeDataURL('data:,\u20ac\u20aca', 6), 'too-large');
    const unescaped = decodeDataURL('data:,\u20ac\u20ac', 6);
    assert.ok(unescaped !== null && unescaped !== 'too-large');
    assert.equal(unescaped.bytes.byteLength, 6);
  });

  void it('refuses an oversized data: URL without decoding it', () => {
    // Malformed throughout: decoding either payload would report null.
    assert.equal(
      decodeDataURL(`data:;base64,${'%'.repeat(13)}`, 9),
      'too-large',
    );
    assert.equal(decodeDataURL(`data:,${'%'.repeat(28)}`, 9), 'too-large');
    assert.equal(decodeDataURL(`data:;base64,${'%'.repeat(12)}`, 9), null);
    assert.equal(decodeDataURL(`data:,${'%'.repeat(27)}`, 9), null);
  });

  void it('writes only a plain type into data: URLs', () => {
    assert.equal(plainMimeType('Image/PNG; charset=binary'), 'image/png');
    assert.equal(plainMimeType('image%2Fpng'), 'application/octet-stream');
    assert.equal(plainMimeType(''), 'application/octet-stream');
  });

  void it('recognizes font files by extension', () => {
    assert.equal(isFontURL('https://a.test/f.woff2?v=1'), true);
    assert.equal(isFontURL('https://a.test/f.TTF'), true);
    assert.equal(isFontURL('https://a.test/f.woff2.png'), false);
  });

  void it('evicts the oldest cache entries beyond the limit', () => {
    const sizes = new Map([
      ['a', 40],
      ['b', 30],
      ['c', 50],
    ]);
    assert.deepEqual(cacheEvictions(sizes, 100), ['a']);
    assert.deepEqual(cacheEvictions(sizes, 120), []);
    assert.deepEqual(cacheEvictions(sizes, 10), ['a', 'b', 'c']);
  });
});

void describe('SVG <image> viewport rule', () => {
  const viewport = { width: 1280, height: 720 };
  const svg = (localName: string) => ({
    namespaceURI: 'http://www.w3.org/2000/svg',
    localName,
  });
  const below = {
    left: 10,
    top: 900,
    right: 110,
    bottom: 1000,
    width: 100,
    height: 100,
  };
  const empty = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };

  void it('skips only a laid-out image whose box misses the viewport', () => {
    assert.equal(svgImageOutsideView(below, viewport, [svg('svg')]), true);
    assert.equal(
      svgImageOutsideView({ ...below, top: 600, bottom: 700 }, viewport, [
        svg('svg'),
      ]),
      false,
    );
    // An empty box (not rendered where it sits) is fetched.
    assert.equal(svgImageOutsideView(empty, viewport, [svg('g')]), false);
  });

  void it('prunes unreferenced containers and fetches referenced ones', () => {
    const referenced = new Set(['target']);
    for (const container of [
      'pattern',
      'symbol',
      'mask',
      'clipPath',
      'marker',
      'filter',
      'defs',
    ]) {
      // Unreferenced container content is pruned even with an empty box.
      assert.equal(
        svgImageOutsideView(empty, viewport, [svg(container), svg('svg')]),
        true,
        `${container} unreferenced empty`,
      );
      assert.equal(
        svgImageOutsideView(
          empty,
          viewport,
          [{ ...svg(container), id: 'unused' }, svg('svg')],
          { elementId: 'also-unused', referencedIds: referenced },
        ),
        true,
        `${container} unused id`,
      );
      // Referenced by container id (`<defs>` itself is never a renderable target).
      assert.equal(
        svgImageOutsideView(
          empty,
          viewport,
          [{ ...svg(container), id: 'target' }, svg('svg')],
          { referencedIds: referenced },
        ),
        container === 'defs',
        `${container} referenced by container id`,
      );
      // Referenced by inner wrapper or image own id.
      assert.equal(
        svgImageOutsideView(
          below,
          viewport,
          [{ ...svg('g'), id: 'target' }, svg(container), svg('svg')],
          { referencedIds: referenced },
        ),
        false,
        `${container} referenced by descendant wrapper id`,
      );
      assert.equal(
        svgImageOutsideView(empty, viewport, [svg(container), svg('svg')], {
          elementId: 'target',
          referencedIds: referenced,
        }),
        false,
        `${container} referenced by element id`,
      );
    }
    // An HTML element of the same name is no SVG container.
    assert.equal(
      svgImageOutsideView(below, viewport, [
        { namespaceURI: 'http://www.w3.org/1999/xhtml', localName: 'mask' },
      ]),
      true,
    );
  });
});

void describe('color under a document image', () => {
  const none = 'rgba(0, 0, 0, 0)';
  const plain = (backgroundColor: string) => ({
    backgroundColor,
    backgroundImage: 'none',
  });
  const pictured = (backgroundColor: string) => ({
    backgroundColor,
    backgroundImage: 'linear-gradient(red, red)',
  });

  void it("is the root's color, or else the body's", () => {
    for (const top of [true, false]) {
      assert.equal(
        canvasColor(plain('rgb(1, 2, 3)'), plain('rgb(4, 5, 6)'), top),
        'rgb(1, 2, 3)',
      );
      assert.equal(
        canvasColor(plain(none), plain('rgb(4, 5, 6)'), top),
        'rgb(4, 5, 6)',
      );
      assert.equal(
        canvasColor(plain(none), plain('oklch(0.8 0.2 150)'), top),
        'oklch(0.8 0.2 150)',
      );
    }
  });

  void it("is not the body's when the root has a background image", () => {
    const body = plain('rgb(4, 5, 6)');
    assert.equal(canvasColor(pictured(none), body, true), 'white');
    assert.equal(canvasColor(pictured(none), body, false), 'transparent');
    assert.equal(
      canvasColor(pictured('rgb(1, 2, 3)'), body, false),
      'rgb(1, 2, 3)',
    );
  });

  void it('is white for a top document without one', () => {
    assert.equal(canvasColor(plain(none), plain(none), true), 'white');
    assert.equal(canvasColor(plain(none), null, true), 'white');
  });

  void it('leaves a child frame without one transparent', () => {
    assert.equal(canvasColor(plain(none), plain(none), false), 'transparent');
    assert.equal(canvasColor(plain(none), null, false), 'transparent');
  });

  void it('leaves a child frame with a translucent one transparent', () => {
    for (const color of [
      'rgba(0, 0, 255, 0.5)',
      'oklch(0.8 0.2 150 / 0.5)',
      'color(srgb 1 0 0 / 0.5)',
    ]) {
      assert.equal(
        canvasColor(plain(none), plain(color), false),
        'transparent',
        color,
      );
      assert.equal(
        canvasColor(plain(color), null, false),
        'transparent',
        color,
      );
      assert.equal(canvasColor(plain(none), plain(color), true), color, color);
    }
  });
});

void describe('snapshot scrollbar gutters', () => {
  const box: GutterBox = {
    display: 'block',
    overflowX: 'hidden',
    overflowY: 'auto',
    scrollbarGutter: 'auto',
    direction: 'ltr',
    offsetWidth: 317,
    clientWidth: 300,
    offsetHeight: 200,
    clientHeight: 198,
    borderLeft: 1,
    borderRight: 1,
    borderTop: 1,
    borderBottom: 1,
    paddingLeft: '4px',
    paddingRight: '8px',
    paddingBottom: '0px',
  };

  void it('turns a live vertical gutter into padding on its side', () => {
    assert.equal(
      gutterPadding(box),
      'padding-right:calc(8px + 15px) !important;',
    );
    assert.equal(
      gutterPadding({ ...box, direction: 'rtl' }),
      'padding-left:calc(4px + 15px) !important;',
    );
  });

  void it('adds a horizontal gutter to the bottom padding', () => {
    assert.equal(
      gutterPadding({ ...box, offsetWidth: 302, clientHeight: 183 }),
      'padding-bottom:calc(0px + 15px) !important;',
    );
  });

  void it('ignores boxes that are not scroll containers and 1px rounding', () => {
    assert.equal(gutterPadding({ ...box, display: 'inline' }), '');
    assert.equal(gutterPadding({ ...box, display: 'contents' }), '');
    assert.equal(
      gutterPadding({ ...box, overflowX: 'visible', overflowY: 'hidden' }),
      '',
    );
    assert.equal(gutterPadding({ ...box, offsetWidth: 303 }), '');
  });

  void it('counts a stable gutter without overflow', () => {
    assert.equal(
      gutterPadding({
        ...box,
        overflowX: 'visible',
        overflowY: 'visible',
        scrollbarGutter: 'stable',
      }),
      'padding-right:calc(8px + 15px) !important;',
    );
  });
});

void describe('containing block of positioned descendants', () => {
  const plain: ContainingStyle = {
    display: 'block',
    position: 'static',
    transform: 'none',
    translate: 'none',
    rotate: 'none',
    scale: 'none',
    perspective: 'none',
    transformStyle: 'flat',
    offsetPath: 'none',
    filter: 'none',
    backdropFilter: 'none',
    contain: 'none',
    contentVisibility: 'visible',
    willChange: 'auto',
  };
  const contains = (
    change: Partial<ContainingStyle>,
  ): { absolute: boolean; fixed: boolean } => {
    const style = { ...plain, ...change };
    return {
      absolute: containsPositioned(style, false),
      fixed: containsPositioned(style, true),
    };
  };
  const both = { absolute: true, fixed: true };
  const neither = { absolute: false, fixed: false };
  const absoluteOnly = { absolute: true, fixed: false };

  void it('is neither for a static box without containing properties', () => {
    assert.deepEqual(contains({}), neither);
    for (const change of [
      { contain: 'size' },
      { contain: 'style' },
      { willChange: 'opacity' },
      { contentVisibility: 'hidden' },
    ])
      assert.deepEqual(contains(change), neither, JSON.stringify(change));
  });

  void it('contains absolute descendants only when positioned', () => {
    for (const position of ['relative', 'absolute', 'sticky', 'fixed'])
      assert.deepEqual(contains({ position }), absoluteOnly, position);
    assert.deepEqual(contains({ willChange: 'position' }), absoluteOnly);
  });

  void it('contains both for transforms, filters, containment and their hints', () => {
    for (const change of [
      { transform: 'matrix(1, 0, 0, 1, 0, 0)' },
      { translate: '0px' },
      { rotate: '0deg' },
      { scale: '1' },
      { perspective: '100px' },
      { offsetPath: 'path("M 0 0")' },
      { transformStyle: 'preserve-3d' },
      { filter: 'opacity(1)' },
      { backdropFilter: 'blur(0px)' },
      { contain: 'layout' },
      { contain: 'paint' },
      { contain: 'strict' },
      { contain: 'content' },
      { contain: 'size layout' },
      { contentVisibility: 'auto' },
      { willChange: 'transform' },
      { willChange: 'opacity, transform' },
      { willChange: 'filter' },
      { willChange: 'backdrop-filter' },
      { willChange: 'contain' },
    ])
      assert.deepEqual(contains(change), both, JSON.stringify(change));
  });

  void it('ignores transforms and containment on inline boxes, not filters', () => {
    for (const change of [
      { transform: 'matrix(1, 0, 0, 1, 0, 0)' },
      { contain: 'strict' },
      { willChange: 'transform' },
    ])
      assert.deepEqual(
        contains({ display: 'inline', ...change }),
        neither,
        JSON.stringify(change),
      );
    assert.deepEqual(
      contains({ display: 'inline', filter: 'blur(1px)' }),
      both,
    );
    assert.deepEqual(
      contains({ display: 'ruby', transform: 'matrix(1, 0, 0, 1, 0, 0)' }),
      neither,
    );
    assert.deepEqual(
      contains({ display: 'inline list-item', transform: 'scale(2)' }),
      neither,
    );
    assert.deepEqual(
      contains({ display: 'inline list-item', position: 'relative' }),
      absoluteOnly,
    );
    assert.deepEqual(
      contains({
        display: 'inline flow-root list-item',
        transform: 'scale(2)',
      }),
      both,
    );
    assert.deepEqual(
      contains({ display: 'inline', position: 'relative' }),
      absoluteOnly,
    );
    assert.deepEqual(
      contains({
        display: 'inline-block',
        transform: 'matrix(1, 0, 0, 1, 0, 0)',
      }),
      both,
    );
  });
});

void describe('scroll shift through insets', () => {
  const inset = (used: number, auto = false) => ({ used, auto });
  const insets = (change: Partial<Insets>): Insets => ({
    top: inset(10),
    right: inset(20),
    bottom: inset(30),
    left: inset(40),
    width: '50px',
    height: '60px',
    anchoredX: false,
    anchoredY: false,
    ...change,
  });

  void it('moves a single specified inset, writes the other auto and pins the size', () => {
    assert.equal(
      shiftedInsets(
        insets({ bottom: inset(30, true), right: inset(20, true) }),
        5,
        1000,
      ),
      'top:-990px !important;bottom:auto !important;height:60px !important;' +
        'left:35px !important;right:auto !important;width:50px !important;',
    );
    assert.equal(
      shiftedInsets(insets({ top: inset(10, true) }), 0, 100),
      'top:auto !important;bottom:130px !important;height:60px !important;',
    );
  });

  void it('moves both specified insets oppositely, keeping the size they set', () => {
    assert.equal(
      shiftedInsets(insets({}), 0, 100),
      'top:-90px !important;bottom:130px !important;',
    );
  });

  void it('pins the start inset and size at the static position when both are auto', () => {
    assert.equal(
      shiftedInsets(
        insets({ top: inset(2007, true), bottom: inset(-1803, true) }),
        0,
        300,
      ),
      'top:1707px !important;bottom:auto !important;height:60px !important;',
    );
    assert.equal(
      shiftedInsets(
        insets({ left: inset(7, true), right: inset(1263, true) }),
        -600,
        0,
      ),
      'left:607px !important;right:auto !important;width:50px !important;',
    );
  });

  void it('leaves an axis placed against an anchor alone', () => {
    assert.equal(
      shiftedInsets(insets({ anchoredY: true }), 5, 100),
      'left:35px !important;right:25px !important;',
    );
  });

  void it('leaves an axis without offset alone', () => {
    assert.equal(shiftedInsets(insets({}), 0, 0), '');
  });
});

void describe('readCapped', () => {
  function chunks(count: number, size: number): ReadableStream<Uint8Array> {
    let sent = 0;
    return new ReadableStream({
      pull(controller) {
        if (sent === count) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(new Uint8Array(size).fill(sent));
      },
    });
  }

  void it('returns the whole body when it fits', async () => {
    const bytes = await readCapped(chunks(3, 4), 12);
    assert.deepEqual(
      bytes,
      Uint8Array.from([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]),
    );
    assert.deepEqual(await readCapped(null, 0), new Uint8Array(0));
  });

  void it('cancels the stream as soon as it passes the limit', async () => {
    let pulls = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    assert.equal(await readCapped(endless, 4096), 'too-large');
    assert.ok(cancelled);
    assert.ok(pulls <= 6, `pulled ${String(pulls)} chunks`);
  });
});

const REPARSE_HTML_NS = 'http://www.w3.org/1999/xhtml';
const REPARSE_SVG_NS = 'http://www.w3.org/2000/svg';

class FakeReparseNode {
  #parentElement: FakeReparseEl | null = null;
  readonly #baseURI = 'https://app.example/page';
  readonly #assignedSlot = null;
  protected readonly nodeChildren: (FakeReparseEl | FakeReparseText)[] = [];
  protected readonly nodeText: string;

  constructor(text = '') {
    this.nodeText = text;
  }
  get parentElement(): FakeReparseEl | null {
    return this.#parentElement;
  }
  set parentElement(value: FakeReparseEl | null) {
    this.#parentElement = value;
  }
  get textContent(): string {
    return this.nodeText;
  }
  get baseURI(): string {
    return this.#baseURI;
  }
  get childNodes(): readonly (FakeReparseEl | FakeReparseText)[] {
    return this.nodeChildren;
  }
  get assignedSlot(): null {
    return this.#assignedSlot;
  }
  protected rootNode: unknown = null;
  getRootNode(): unknown {
    return this.rootNode ?? this;
  }
}

class FakeReparseText extends FakeReparseNode {
  readonly data: string;
  readonly nodeType = 3;
  constructor(data: string) {
    super(data);
    this.data = data;
  }
}

class FakeReparseEl extends FakeReparseNode {
  readonly #localName: string;
  readonly #ns: string;
  readonly #attrs: Map<string, string>;
  readonly #isContentEditable: boolean;
  readonly #scrollZero = 0;
  readonly #boxWidth = 100;
  readonly #boxHeight = 20;
  readonly #offsetW = 120;
  readonly #nullShadow = null;
  readonly styleObj: Readonly<Record<string, string>>;
  readonly clientRectCount: number;

  constructor(
    localName: string,
    ns = REPARSE_HTML_NS,
    options: {
      readonly attrs?: Readonly<Record<string, string>>;
      readonly isContentEditable?: boolean;
      readonly style?: Readonly<Record<string, string>>;
      readonly clientRectCount?: number;
    } = {},
  ) {
    super();
    this.#localName = localName;
    this.#ns = ns;
    this.#attrs = new Map(Object.entries(options.attrs ?? {}));
    this.#isContentEditable = options.isContentEditable ?? false;
    this.styleObj = options.style ?? {};
    this.clientRectCount = options.clientRectCount ?? 1;
  }
  get localName(): string {
    return this.#localName;
  }
  get namespaceURI(): string {
    return this.#ns;
  }
  get attributes(): readonly {
    readonly name: string;
    readonly value: string;
  }[] {
    return Array.from(this.#attrs, ([name, value]) => ({ name, value }));
  }
  #ownerDoc: unknown = null;
  get ownerDocument(): unknown {
    return this.#ownerDoc;
  }
  set ownerDocument(value: unknown) {
    this.#ownerDoc = value;
    this.rootNode = value;
  }
  get scrollTop(): number {
    return this.#scrollZero;
  }
  get scrollLeft(): number {
    return this.#scrollZero;
  }
  get clientWidth(): number {
    return this.#boxWidth;
  }
  get clientHeight(): number {
    return this.#boxHeight;
  }
  get scrollWidth(): number {
    return this.#boxWidth;
  }
  get scrollHeight(): number {
    return this.#boxHeight;
  }
  get shadowRoot(): null {
    return this.#nullShadow;
  }
  get isContentEditable(): boolean {
    return this.#isContentEditable;
  }
  get offsetWidth(): number {
    return this.#offsetW;
  }
  append(...children: (FakeReparseEl | FakeReparseText)[]): this {
    for (const child of children) {
      child.parentElement = this;
      this.nodeChildren.push(child);
    }
    return this;
  }
  getAttribute(name: string): string | null {
    return this.#attrs.get(name) ?? null;
  }
  getAttributeNames(): string[] {
    return Array.from(this.#attrs.keys());
  }
  hasAttribute(name: string): boolean {
    return this.#attrs.has(name);
  }
  matches(): boolean {
    return false;
  }
  getClientRects(): readonly { readonly width: number }[] {
    return Array.from({ length: this.clientRectCount }, () => ({ width: 50 }));
  }
  getBoundingClientRect(): {
    x: number;
    y: number;
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  } {
    return {
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 100,
      bottom: 20,
      width: 100,
      height: 20,
    };
  }
}

void it('marks obsolete RAWTEXT and non-HTML/uppercase RCDATA/RAWTEXT tags as breaksOnReparse while keeping legitimate foreign SVG <title>/<style>', async () => {
  await withGlobals(
    {
      Element: FakeReparseEl,
      Node: FakeReparseEl,
      HTMLParagraphElement: class extends FakeReparseEl {},
    },
    () => {
      const check = (el: FakeReparseEl): boolean =>
        Boolean(Reflect.apply(breaksOnReparse, null, [el]));

      // Obsolete RAWTEXT/PLAINTEXT elements in HTML, foreign namespaces, and uppercase.
      for (const ns of [REPARSE_HTML_NS, 'urn:x', REPARSE_SVG_NS]) {
        for (const tag of [
          'xmp',
          'XMP',
          'plaintext',
          'PLAINTEXT',
          'noembed',
          'NOEMBED',
          'noframes',
          'NOFRAMES',
        ]) {
          assert.equal(check(new FakeReparseEl(tag, ns)), true, `${ns}:${tag}`);
        }
      }

      // Non-HTML or uppercase textarea/style/title must rename to avoid RCDATA/RAWTEXT breakout.
      assert.equal(
        check(new FakeReparseEl('textarea', REPARSE_HTML_NS)),
        false,
      );
      assert.equal(check(new FakeReparseEl('TEXTAREA', REPARSE_HTML_NS)), true);
      assert.equal(check(new FakeReparseEl('textarea', 'urn:x')), true);
      assert.equal(check(new FakeReparseEl('textarea', REPARSE_SVG_NS)), true);

      assert.equal(check(new FakeReparseEl('style', REPARSE_HTML_NS)), false);
      assert.equal(check(new FakeReparseEl('STYLE', REPARSE_HTML_NS)), true);
      assert.equal(check(new FakeReparseEl('style', 'urn:x')), true);

      assert.equal(check(new FakeReparseEl('title', REPARSE_HTML_NS)), false);
      assert.equal(check(new FakeReparseEl('TITLE', REPARSE_HTML_NS)), true);
      assert.equal(check(new FakeReparseEl('title', 'urn:x')), true);
      assert.equal(check(new FakeReparseEl('TITLE', REPARSE_SVG_NS)), true);

      // SVG <title> / <style> directly in SVG foreign content stay intact,
      // while inside HTML mode or SVG HTML integration points (<desc>, <foreignObject>, <title>) they rename.
      const svgRoot = new FakeReparseEl('svg', REPARSE_SVG_NS);
      const svgGroup = new FakeReparseEl('g', REPARSE_SVG_NS);
      const directSvgTitle = new FakeReparseEl('title', REPARSE_SVG_NS);
      const nestedTitleInTitle = new FakeReparseEl('title', REPARSE_SVG_NS);
      const nestedSvgTitle = new FakeReparseEl('title', REPARSE_SVG_NS);
      const directSvgStyle = new FakeReparseEl('style', REPARSE_SVG_NS);
      const svgDesc = new FakeReparseEl('desc', REPARSE_SVG_NS);
      const titleInDesc = new FakeReparseEl('title', REPARSE_SVG_NS);
      const groupInDesc = new FakeReparseEl('g', REPARSE_SVG_NS);
      const titleInDescGroup = new FakeReparseEl('title', REPARSE_SVG_NS);
      const foreignInDesc = new FakeReparseEl('title', 'urn:x');
      const svgForeignObject = new FakeReparseEl(
        'foreignObject',
        REPARSE_SVG_NS,
      );
      const titleInForeignObject = new FakeReparseEl('title', REPARSE_SVG_NS);
      const innerSvgInForeignObject = new FakeReparseEl('svg', REPARSE_SVG_NS);
      const titleInReenteredSvg = new FakeReparseEl('title', REPARSE_SVG_NS);
      const styleInReenteredSvg = new FakeReparseEl('style', REPARSE_SVG_NS);
      const svgTitleInBody = new FakeReparseEl('title', REPARSE_SVG_NS);
      const body = new FakeReparseEl('body', REPARSE_HTML_NS);
      svgRoot.append(
        svgGroup,
        directSvgTitle,
        directSvgStyle,
        svgDesc,
        svgForeignObject,
      );
      directSvgTitle.append(nestedTitleInTitle);
      svgGroup.append(nestedSvgTitle);
      svgDesc.append(titleInDesc, groupInDesc, foreignInDesc);
      groupInDesc.append(titleInDescGroup);
      svgForeignObject.append(titleInForeignObject, innerSvgInForeignObject);
      innerSvgInForeignObject.append(titleInReenteredSvg, styleInReenteredSvg);
      body.append(svgRoot, svgTitleInBody);

      assert.equal(check(directSvgTitle), false);
      assert.equal(check(nestedSvgTitle), false);
      assert.equal(check(directSvgStyle), false);
      assert.equal(check(titleInDesc), true);
      assert.equal(check(titleInDescGroup), true);
      assert.equal(check(foreignInDesc), true);
      assert.equal(check(titleInForeignObject), true);
      assert.equal(check(nestedTitleInTitle), true);
      assert.equal(check(titleInReenteredSvg), false);
      assert.equal(check(styleInReenteredSvg), false);
      assert.equal(check(svgTitleInBody), true);

      // Ordinary elements stay unchanged.
      for (const tag of ['div', 'pre', 'code', 'span']) {
        assert.equal(
          check(new FakeReparseEl(tag, REPARSE_HTML_NS)),
          false,
          tag,
        );
      }
    },
  );
});

void it('drops uppercase/foreign active elements, renames foreign rawtext in planSnapshotElements, drops unreferenced SVG pattern/feImage hrefs, and renders multi-fragment inline CSS-masked editors without throwing', async () => {
  const html = new FakeReparseEl('html', REPARSE_HTML_NS);
  const body = new FakeReparseEl('body', REPARSE_HTML_NS);
  const foreignPlaintext = new FakeReparseEl('PLAINTEXT', 'urn:x');
  const foreignScript = new FakeReparseEl('SCRIPT', 'urn:x');
  const foreignIframe = new FakeReparseEl('IFRAME', 'urn:x');
  const upperHtmlIframe = new FakeReparseEl('IFRAME', REPARSE_HTML_NS, {
    attrs: { src: 'https://evil.test/upper-frame' },
  });
  const foreignLink = new FakeReparseEl('LINK', 'urn:x', {
    attrs: { rel: 'stylesheet', href: 'https://evil.test/foreign-link.css' },
  });
  const upperHtmlLink = new FakeReparseEl('LINK', REPARSE_HTML_NS, {
    attrs: { rel: 'stylesheet', href: 'https://evil.test/upper-link.css' },
  });
  const upperMeta = new FakeReparseEl('META', 'urn:x', {
    attrs: { 'http-equiv': 'refresh', content: '0;url=https://evil.test' },
  });
  const shadowHost = new FakeReparseEl('div', REPARSE_HTML_NS);
  const shadowUpperStyle = new FakeReparseEl('STYLE', REPARSE_HTML_NS).append(
    new FakeReparseText('body{color:red}'),
  );
  const shadowUpperLink = new FakeReparseEl('LINK', REPARSE_HTML_NS, {
    attrs: { rel: 'stylesheet', href: 'https://evil.test/shadow-link.css' },
  });
  const shadowSpan = new FakeReparseEl('span', REPARSE_HTML_NS);

  const svg = new FakeReparseEl('svg', REPARSE_SVG_NS);
  const unrefPattern = new FakeReparseEl('pattern', REPARSE_SVG_NS, {
    attrs: {
      id: 'unref-pat',
      href: 'https://tracker.example/unref-pattern.svg',
    },
  });
  const unrefFilter = new FakeReparseEl('filter', REPARSE_SVG_NS, {
    attrs: { id: 'unref-flt' },
  });
  const unrefFeImage = new FakeReparseEl('feImage', REPARSE_SVG_NS, {
    attrs: { href: 'https://tracker.example/unref-feimage.png' },
  });
  unrefFilter.append(unrefFeImage);
  const refPattern = new FakeReparseEl('pattern', REPARSE_SVG_NS, {
    attrs: {
      id: 'ref-pat',
      href: 'https://cdn.example/ref-pattern.svg',
    },
  });
  const refFilter = new FakeReparseEl('filter', REPARSE_SVG_NS, {
    attrs: { id: 'ref-flt' },
  });
  const refFeImage = new FakeReparseEl('feImage', REPARSE_SVG_NS, {
    attrs: { href: 'https://cdn.example/ref-feimage.png' },
  });
  refFilter.append(refFeImage);
  svg.append(unrefPattern, unrefFilter, refPattern, refFilter);

  const multiLineMasked = new FakeReparseEl('span', REPARSE_HTML_NS, {
    attrs: { contenteditable: 'true' },
    isContentEditable: true,
    style: { display: 'inline', '-webkit-text-security': 'disc' },
    clientRectCount: 3,
  }).append(new FakeReparseText('top secret value'));
  const multiLineEmpty = new FakeReparseEl('span', REPARSE_HTML_NS, {
    attrs: { contenteditable: 'true' },
    isContentEditable: true,
    style: { display: 'inline', '-webkit-text-security': 'disc' },
    clientRectCount: 2,
  });
  body.append(
    foreignPlaintext,
    foreignScript,
    foreignIframe,
    upperHtmlIframe,
    foreignLink,
    upperHtmlLink,
    upperMeta,
    shadowHost,
    svg,
    multiLineMasked,
    multiLineEmpty,
  );
  html.append(body);

  class FakeDocument extends FakeReparseNode {
    readonly #doctype = null;
    get documentElement(): FakeReparseEl {
      return html;
    }
    get scrollingElement(): FakeReparseEl {
      return html;
    }
    get body(): FakeReparseEl {
      return body;
    }
    get doctype(): null {
      return this.#doctype;
    }
    get adoptedStyleSheets(): readonly CSSStyleSheet[] {
      return [];
    }
    get styleSheets(): readonly CSSStyleSheet[] {
      return [];
    }
    get fonts(): readonly unknown[] {
      return [];
    }
  }
  class FakeShadowRoot extends FakeReparseNode {
    readonly host: FakeReparseEl;
    constructor(host: FakeReparseEl, children: readonly FakeReparseEl[]) {
      super();
      this.host = host;
      this.nodeChildren.push(...children);
    }
  }
  const hostShadow = new FakeShadowRoot(shadowHost, [
    shadowUpperStyle,
    shadowUpperLink,
    shadowSpan,
  ]);

  const doc = new FakeDocument();
  for (const el of [
    html,
    body,
    foreignPlaintext,
    foreignLink,
    upperHtmlLink,
    shadowHost,
    shadowUpperStyle,
    shadowUpperLink,
    shadowSpan,
    svg,
    unrefPattern,
    unrefFilter,
    unrefFeImage,
    refPattern,
    refFilter,
    refFeImage,
    multiLineMasked,
    multiLineEmpty,
  ])
    el.ownerDocument = doc;

  const styleOf = (el: FakeReparseEl) => {
    const base: Record<PropertyKey, unknown> = {
      display: el.styleObj['display'] ?? 'block',
      visibility: 'visible',
      opacity: '1',
      position: 'static',
      width: '100px',
      height: '20px',
      boxSizing: 'content-box',
      paddingLeft: '0px',
      paddingRight: '0px',
      paddingTop: '0px',
      paddingBottom: '0px',
      borderLeftWidth: '0px',
      borderRightWidth: '0px',
      borderTopWidth: '0px',
      borderBottomWidth: '0px',
      content: 'normal',
      overflow: 'visible',
      overflowX: 'visible',
      overflowY: 'visible',
      scrollbarGutter: 'auto',
      direction: 'ltr',
      getPropertyValue: (name: string) => el.styleObj[name] ?? '',
      getPropertyPriority: () => '',
      [Symbol.iterator]: function* () {
        yield* Object.keys(el.styleObj);
      },
    };
    return new Proxy(base, {
      get: (target, prop) => (prop in target ? target[prop] : ''),
    });
  };

  await withGlobals(
    {
      Document: FakeDocument,
      Node: FakeReparseNode,
      Element: FakeReparseEl,
      HTMLElement: FakeReparseEl,
      Text: FakeReparseText,
      HTMLButtonElement: class extends FakeReparseEl {},
      HTMLCanvasElement: class extends FakeReparseEl {},
      HTMLFieldSetElement: class extends FakeReparseEl {},
      HTMLSelectElement: class extends FakeReparseEl {},
      HTMLSlotElement: class extends FakeReparseEl {},
      HTMLTextAreaElement: class extends FakeReparseEl {},
      HTMLInputElement: class extends FakeReparseEl {},
      HTMLVideoElement: class extends FakeReparseEl {},
      HTMLAudioElement: class extends FakeReparseEl {},
      HTMLStyleElement: class extends FakeReparseEl {},
      SVGElement: class extends FakeReparseEl {},
      SVGStyleElement: class extends FakeReparseEl {},
      HTMLTitleElement: class extends FakeReparseEl {},
      HTMLLinkElement: class extends FakeReparseEl {},
      HTMLImageElement: class extends FakeReparseEl {},
      HTMLOptionElement: class extends FakeReparseEl {},
      HTMLProgressElement: class extends FakeReparseEl {},
      HTMLMeterElement: class extends FakeReparseEl {},
      HTMLParagraphElement: class extends FakeReparseEl {},
      SVGImageElement: class extends FakeReparseEl {},
      ShadowRoot: FakeShadowRoot,
      chrome: {
        dom: {
          openOrClosedShadowRoot: (el: FakeReparseEl) =>
            el === shadowHost ? hostShadow : null,
        },
      },
      window: { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1 },
      getComputedStyle: styleOf,
    },
    () => {
      const plan: unknown = Reflect.apply(planSnapshotElements, null, [
        doc,
        new Map(),
      ]);
      assert.ok(plan instanceof Map);
      assert.equal(plan.has(foreignScript), false);
      assert.equal(plan.has(foreignIframe), false);
      assert.equal(plan.has(upperHtmlIframe), false);
      assert.equal(plan.has(upperMeta), false);
      assert.equal(plan.has(shadowUpperStyle), false);
      assert.equal(plan.has(shadowUpperLink), false);
      assert.equal(plan.has(shadowSpan), true);
      const plaintextPlan: unknown = plan.get(foreignPlaintext);
      assert.ok(typeof plaintextPlan === 'object' && plaintextPlan !== null);
      assert.equal(Reflect.get(plaintextPlan, 'renamed'), true);

      const writer: unknown = Reflect.apply(createSnapshotWriter, null, [
        {
          doc,
          elements: plan,
          token: '0123456789abcdef',
          uses: {
            urls: new Set(),
            families: new Set(),
            svgReferences: new Map([[doc, new Set(['ref-pat', 'ref-flt'])]]),
          },
          requested: () => false,
          listsRequests: () => false,
          refused: () => false,
          sticky: new Map(),
          videoFrames: new Map(),
          lazyImages: new Map(),
          pinned: new Map(),
          frames: new Map(),
          focus: new Map(),
          annotations: new Map(),
          mediumRoot: false,
        },
      ]);
      assert.ok(
        typeof writer === 'object' &&
          writer !== null &&
          'writeDocument' in writer &&
          typeof writer.writeDocument === 'function' &&
          'resources' in writer &&
          Array.isArray(writer.resources) &&
          'pendingSheets' in writer &&
          Array.isArray(writer.pendingSheets),
      );
      const markup: unknown = Reflect.apply(writer.writeDocument, writer, []);
      assert.equal(typeof markup, 'string');
      const text = String(markup);
      assert.match(text, /<ventrilo-0123456789abcdef-renamed-plaintext/u);
      assert.doesNotMatch(text, /<PLAINTEXT/u);
      assert.doesNotMatch(text, /<IFRAME/u);
      assert.doesNotMatch(text, /<LINK/u);
      assert.doesNotMatch(text, /<STYLE/u);
      assert.doesNotMatch(
        text,
        /foreign-link\.css|upper-link\.css|shadow-link\.css/u,
      );
      assert.equal(writer.pendingSheets.length, 0);
      assert.doesNotMatch(text, /top secret value/u);
      assert.match(text, />Filled<\/span>/u);

      const resourceUrls: string[] = [];
      for (const entry of writer.resources) {
        if (typeof entry === 'object' && entry !== null) {
          const url: unknown = Reflect.get(entry, 'url');
          if (typeof url === 'string') resourceUrls.push(url);
        }
      }
      assert.deepEqual(resourceUrls, [
        'https://cdn.example/ref-pattern.svg',
        'https://cdn.example/ref-feimage.png',
      ]);
      assert.match(text, /<pattern id="unref-pat"><\/pattern>/u);
      assert.match(
        text,
        /<filter id="unref-flt"><feImage><\/feImage><\/filter>/u,
      );
      assert.match(text, /<pattern id="ref-pat" href="[^"]+"><\/pattern>/u);
      assert.match(
        text,
        /<filter id="ref-flt"><feImage href="[^"]+"><\/feImage><\/filter>/u,
      );
    },
  );
});

class FakeSvgNode {
  readonly #localName: string;
  readonly #ns: string;
  readonly #attrs: Map<string, string>;
  readonly #style: Readonly<Record<string, string>>;
  readonly #box: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  #parentElement: FakeSvgNode | null = null;
  readonly #children: FakeSvgNode[] = [];
  readonly #root: object;
  attrReads = 0;

  constructor(
    localName: string,
    ns: string,
    root: object,
    options: {
      readonly attrs?: Readonly<Record<string, string>>;
      readonly style?: Readonly<Record<string, string>>;
      readonly box?: {
        left: number;
        top: number;
        right: number;
        bottom: number;
        width: number;
        height: number;
      };
    } = {},
  ) {
    this.#localName = localName;
    this.#ns = ns;
    this.#root = root;
    this.#attrs = new Map(Object.entries(options.attrs ?? {}));
    this.#style = options.style ?? {};
    this.#box = options.box ?? {
      left: 0,
      top: 0,
      right: 100,
      bottom: 100,
      width: 100,
      height: 100,
    };
  }
  get localName(): string {
    return this.#localName;
  }
  get namespaceURI(): string {
    return this.#ns;
  }
  #shadowRoot: object | null = null;
  get parentElement(): FakeSvgNode | null {
    return this.#parentElement;
  }
  get childNodes(): readonly FakeSvgNode[] {
    return this.#children;
  }
  get shadowRoot(): object | null {
    return this.#shadowRoot;
  }
  attachShadowRoot(root: object): void {
    this.#shadowRoot = root;
  }
  append(...nodes: FakeSvgNode[]): this {
    for (const node of nodes) {
      node.#parentElement = this;
      this.#children.push(node);
    }
    return this;
  }
  getRootNode(): object {
    return this.#root;
  }
  getAttribute(name: string): string | null {
    this.attrReads += 1;
    return this.#attrs.get(name) ?? null;
  }
  getBoundingClientRect(): {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  } {
    return this.#box;
  }
  querySelectorAll(selector: string): FakeSvgNode[] {
    if (selector !== '*') return [];
    const out: FakeSvgNode[] = [];
    const stack = [...this.#children].reverse();
    while (stack.length > 0) {
      const node = stack.pop();
      if (node === undefined) break;
      out.push(node);
      for (let i = node.#children.length - 1; i >= 0; i -= 1) {
        const child = node.#children[i];
        if (child !== undefined) stack.push(child);
      }
    }
    return out;
  }
  styleValue(name: string): string {
    return this.#style[name] ?? '';
  }
}

class FakeSvgHTMLElement extends FakeSvgNode {}

class FakeSvgShadowRoot {
  readonly host: FakeSvgNode;
  readonly elements: FakeSvgNode[] = [];
  constructor(host: FakeSvgNode) {
    this.host = host;
  }
  querySelectorAll(selector: string): readonly FakeSvgNode[] {
    return selector === '*' ? this.elements : [];
  }
}

void it('blocks container self-href, excludes <defs> id and HTML <a>/display:none seeding (including ancestor <g> and ShadowRoot.host), resolves computed styles across <base>, and fast-skips pages without SVG containers', async () => {
  const emptyBox = {
    left: 0,
    top: 0,
    right: 0,
    bottom: 0,
    width: 0,
    height: 0,
  };
  class FakeDoc {
    readonly #baseURI: string;
    readonly #url: string;
    readonly elements: FakeSvgNode[] = [];
    constructor(baseURI: string, url: string) {
      this.#baseURI = baseURI;
      this.#url = url;
    }
    get baseURI(): string {
      return this.#baseURI;
    }
    get URL(): string {
      return this.#url;
    }
    querySelectorAll(selector: string): readonly FakeSvgNode[] {
      return selector === '*' ? this.elements : [];
    }
  }

  // 1. Page with zero SVG containers fast-skips all attribute scans on HTML elements.
  const plainDoc = new FakeDoc('https://app.example/', 'https://app.example/');
  const plainDiv = new FakeSvgNode('div', REPARSE_HTML_NS, plainDoc, {
    attrs: { id: 'main' },
  });
  const plainLink = new FakeSvgNode('a', REPARSE_HTML_NS, plainDoc, {
    attrs: { href: '#anything' },
  });
  plainDoc.elements.push(plainDiv, plainLink);

  // 2. Complex SVG page exercising:
  // - <a href="#pool"> and <defs id="pool"> (must NOT mark pool or its image referenced)
  // - <use href="#hidden-sym" style="display:none"> and <g style="display:none"><use href="#ancestor-hidden-sym"></g>
  // - ShadowRoot.host with display:none vs visible ShadowRoot.host
  // - Unreferenced <pattern id="unref-pat" href="https://tracker.example/direct-pattern.svg#x"> directly under <svg>
  // - Case-insensitive fill="URL(#used-sym)" + marker="url(#used-marker)"
  // - Transitive computed-style reference inside <symbol id="used-sym"> matching doc.URL under a different <base>
  const svgDoc = new FakeDoc(
    'https://cdn.example/base/',
    'https://app.example/dashboard',
  );
  const body = new FakeSvgNode('body', REPARSE_HTML_NS, svgDoc);
  const htmlLink = new FakeSvgNode('a', REPARSE_HTML_NS, svgDoc, {
    attrs: { href: '#pool' },
  });
  const svg = new FakeSvgNode('svg', REPARSE_SVG_NS, svgDoc);
  const defs = new FakeSvgNode('defs', REPARSE_SVG_NS, svgDoc, {
    attrs: { id: 'pool' },
    box: emptyBox,
  });
  const unrefImgInDefs = new FakeSvgNode('image', REPARSE_SVG_NS, svgDoc, {
    attrs: { href: 'https://tracker.example/defs.png' },
    box: emptyBox,
  });
  const hiddenSym = new FakeSvgNode('symbol', REPARSE_SVG_NS, svgDoc, {
    attrs: { id: 'hidden-sym' },
    box: emptyBox,
  });
  const ancestorHiddenSym = new FakeSvgNode('symbol', REPARSE_SVG_NS, svgDoc, {
    attrs: { id: 'ancestor-hidden-sym' },
    box: emptyBox,
  });
  const usedSym = new FakeSvgNode('symbol', REPARSE_SVG_NS, svgDoc, {
    attrs: { id: 'used-sym' },
    box: emptyBox,
  });
  const styledRectInSym = new FakeSvgNode('rect', REPARSE_SVG_NS, svgDoc, {
    style: { fill: 'url("https://app.example/dashboard#css-pat")' },
    box: emptyBox,
  });
  const cssPat = new FakeSvgNode('pattern', REPARSE_SVG_NS, svgDoc, {
    attrs: { id: 'css-pat' },
    box: emptyBox,
  });
  const usedMarker = new FakeSvgNode('marker', REPARSE_SVG_NS, svgDoc, {
    attrs: { id: 'used-marker' },
    box: emptyBox,
  });
  const unrefPatDirect = new FakeSvgNode('pattern', REPARSE_SVG_NS, svgDoc, {
    attrs: {
      id: 'unref-pat',
      href: 'https://tracker.example/direct-pattern.svg#x',
    },
    box: emptyBox,
  });
  const hiddenUse = new FakeSvgNode('use', REPARSE_SVG_NS, svgDoc, {
    attrs: { href: '#hidden-sym' },
    style: { display: 'none' },
    box: emptyBox,
  });
  const hiddenGroup = new FakeSvgNode('g', REPARSE_SVG_NS, svgDoc, {
    style: { display: 'none' },
    box: emptyBox,
  });
  const useInHiddenGroup = new FakeSvgNode('use', REPARSE_SVG_NS, svgDoc, {
    attrs: { href: '#ancestor-hidden-sym' },
    box: emptyBox,
  });
  hiddenGroup.append(useInHiddenGroup);
  const visibleRect = new FakeSvgNode('rect', REPARSE_SVG_NS, svgDoc, {
    attrs: { fill: 'URL(#used-sym)' },
  });
  const horizontalLine = new FakeSvgNode('line', REPARSE_SVG_NS, svgDoc, {
    attrs: { marker: 'url(#used-marker)' },
    box: { left: 10, top: 10, right: 110, bottom: 10, width: 100, height: 0 },
  });

  const createShadowSvgHost = (
    display: 'none' | 'block',
    symbolId: string,
  ): {
    readonly host: FakeSvgHTMLElement;
    readonly shadow: FakeSvgShadowRoot;
  } => {
    const host = new FakeSvgHTMLElement('div', REPARSE_HTML_NS, svgDoc, {
      style: { display },
      box: emptyBox,
    });
    const shadow = new FakeSvgShadowRoot(host);
    host.attachShadowRoot(shadow);
    const shadowSvg = new FakeSvgNode('svg', REPARSE_SVG_NS, shadow, {
      box: emptyBox,
    });
    const shadowDefs = new FakeSvgNode('defs', REPARSE_SVG_NS, shadow, {
      box: emptyBox,
    });
    const shadowSym = new FakeSvgNode('symbol', REPARSE_SVG_NS, shadow, {
      attrs: { id: symbolId },
      box: emptyBox,
    });
    const shadowUse = new FakeSvgNode('use', REPARSE_SVG_NS, shadow, {
      attrs: { href: `#${symbolId}` },
      box: emptyBox,
    });
    shadowDefs.append(shadowSym);
    shadowSvg.append(shadowDefs, shadowUse);
    shadow.elements.push(shadowSvg, shadowDefs, shadowSym, shadowUse);
    return { host, shadow };
  };
  // Shadow host with display:none hides empty-box SVG <use> inside its ShadowRoot;
  // positive control: visible shadow host DOES seed empty-box SVG <use>.
  const { host: hiddenShadowHost, shadow: hiddenShadow } = createShadowSvgHost(
    'none',
    'shadow-host-hidden-sym',
  );
  const { host: visibleShadowHost, shadow: visibleShadow } =
    createShadowSvgHost('block', 'shadow-host-visible-sym');

  defs.append(
    unrefImgInDefs,
    hiddenSym,
    ancestorHiddenSym,
    usedSym,
    cssPat,
    usedMarker,
  );
  usedSym.append(styledRectInSym);
  svg.append(
    defs,
    unrefPatDirect,
    hiddenUse,
    hiddenGroup,
    visibleRect,
    horizontalLine,
  );
  body.append(htmlLink, svg, hiddenShadowHost, visibleShadowHost);
  svgDoc.elements.push(
    body,
    htmlLink,
    svg,
    defs,
    unrefImgInDefs,
    hiddenSym,
    ancestorHiddenSym,
    usedSym,
    styledRectInSym,
    cssPat,
    usedMarker,
    unrefPatDirect,
    hiddenUse,
    hiddenGroup,
    useInHiddenGroup,
    visibleRect,
    horizontalLine,
    hiddenShadowHost,
    visibleShadowHost,
  );

  const styleOf = (el: FakeSvgNode) => ({
    display: el.styleValue('display') || 'block',
    content: 'none',
    fontFamily: '',
    getPropertyValue: (prop: string) => el.styleValue(prop),
  });

  await withGlobals(
    {
      Document: FakeDoc,
      Node: FakeSvgNode,
      Element: FakeSvgNode,
      HTMLElement: FakeSvgHTMLElement,
      ShadowRoot: FakeSvgShadowRoot,
      chrome: { dom: { openOrClosedShadowRoot: () => null } },
      window: { innerWidth: 1280, innerHeight: 800 },
      getComputedStyle: styleOf,
    },
    () => {
      const plainUses: unknown = Reflect.apply(viewportUses, null, [plainDoc]);
      assert.ok(
        typeof plainUses === 'object' &&
          plainUses !== null &&
          'svgReferences' in plainUses &&
          plainUses.svgReferences instanceof Map,
      );
      assert.equal(plainDiv.attrReads, 0);
      assert.equal(plainLink.attrReads, 0);
      const plainRefs: unknown = plainUses.svgReferences.get(plainDoc);
      assert.ok(plainRefs instanceof Set);
      assert.equal(plainRefs.size, 0);

      const uses: unknown = Reflect.apply(viewportUses, null, [svgDoc]);
      assert.ok(
        typeof uses === 'object' &&
          uses !== null &&
          'svgReferences' in uses &&
          uses.svgReferences instanceof Map,
      );
      const refs: unknown = uses.svgReferences.get(svgDoc);
      assert.ok(refs instanceof Set);
      // HTML <a>, direct display:none <use>, and ancestor display:none <g> do NOT seed.
      assert.equal(refs.has('pool'), false);
      assert.equal(refs.has('hidden-sym'), false);
      assert.equal(refs.has('ancestor-hidden-sym'), false);
      // Case-insensitive URL(#used-sym), marker="url(#used-marker)", and
      // transitive computed-style fill matching doc.URL under different <base> DO resolve.
      assert.equal(refs.has('used-sym'), true);
      assert.equal(refs.has('css-pat'), true);
      assert.equal(refs.has('used-marker'), true);

      // ShadowRoot.host display:none suppresses seeding inside the shadow tree,
      // while a visible ShadowRoot.host allows seeding.
      const hiddenShadowRefs: unknown = uses.svgReferences.get(hiddenShadow);
      assert.ok(hiddenShadowRefs instanceof Set);
      assert.equal(hiddenShadowRefs.has('shadow-host-hidden-sym'), false);
      const visibleShadowRefs: unknown = uses.svgReferences.get(visibleShadow);
      assert.ok(visibleShadowRefs instanceof Set);
      assert.equal(visibleShadowRefs.has('shadow-host-visible-sym'), true);

      // Unreferenced <pattern href="..."> directly under <svg> IS detected as unreferenced.
      assert.equal(
        Reflect.apply(isUnreferencedSvgContainerDescendant, null, [
          unrefPatDirect,
          uses.svgReferences,
        ]),
        true,
      );
      // Referenced <pattern id="css-pat"> is NOT unreferenced.
      assert.equal(
        Reflect.apply(isUnreferencedSvgContainerDescendant, null, [
          cssPat,
          uses.svgReferences,
        ]),
        false,
      );
      // Unreferenced <image> inside <defs id="pool"> stays unreferenced even if 'pool' were in refs.
      const poisonedRefs = new Map<unknown, ReadonlySet<string>>([
        [svgDoc, new Set(['pool'])],
      ]);
      assert.equal(
        Reflect.apply(isUnreferencedSvgContainerDescendant, null, [
          unrefImgInDefs,
          poisonedRefs,
        ]),
        true,
      );
    },
  );
});
