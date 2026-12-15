// CSS text handling for the document snapshot: url() rewriting, @font-face
// source selection and family names, @import handling, and style text that
// parses the same as HTML raw text or as markup.

// A declaration the CSSOM serialized without a value. A shorthand holding var()
// followed by longhands overriding some of its parts, such as Spotify's
// `animation: fade var(--easing) var(--duration); animation-fill-mode: forwards`,
// cannot be represented: every longhand reads as empty and the shorthand as "".
// Only the sheet's source text still has it.
export const LOST_DECLARATION = /[{;]\s*-?[a-z][a-z-]*:\s*;/u;

// A quoted URL is matched as runs of plain characters between escapes, not one
// alternative per character: that form overflows the engine's stack on a URL of
// some 9,000,000 characters, and an inline resource can be longer.
const CSS_URL =
  /url\(\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|([^)'"\s]*))\s*\)/gu;

// An @import statement in a sheet's source text: its URL and what follows it.
const CSS_IMPORT =
  /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)|"([^"]*)"|'([^']*)')([^;]*);/giu;

// A single-line @charset rule or an @import statement matched in one pass over
// comment-masked CSS so @charset cannot cross newlines, escapes, or comment
// boundaries.
const CSS_CHARSET_OR_IMPORT = new RegExp(
  `${/@charset\s+"[^"\\\r\n\f]*"\s*;/iu.source}|${CSS_IMPORT.source}`,
  'giu',
);

// Fast pre-filter for unquoted `url(` tokens (including CSS-escaped `u`/`r`/`l`
// and malformed/unclosed ones) so stylesheets with only quoted `url("...")`
// skip the full span scan when no `/*` comment is present.
const UNQUOTED_URL_HINT =
  /(?:u|\\(?:u|0{0,4}[57]5(?:\r\n?|[ \t\n\f])?))(?:r|\\(?:r|0{0,4}[57]2(?:\r\n?|[ \t\n\f])?))(?:l|\\(?:l|0{0,4}[46]c(?:\r\n?|[ \t\n\f])?))\([ \t\n\r\f]*(?:[^"' \t\n\r\f]|$)/iu;

/** A value written into `url("...")`: quotes, backslashes and newlines escaped. */
function cssURLString(value: string): string {
  return value
    .replace(/\\/gu, '\\\\')
    .replace(/"/gu, '\\"')
    .replace(/\n/gu, '\\a ');
}

function isCSSDigitCode(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isCSSIdentStartCode(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f ||
    code >= 0x80 ||
    code === 0x00
  );
}

function isCSSIdentCode(code: number): boolean {
  return isCSSIdentStartCode(code) || isCSSDigitCode(code) || code === 0x2d;
}

function isCSSNewlineCode(code: number): boolean {
  return code === 0x0a || code === 0x0d || code === 0x0c;
}

function isCSSWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || isCSSNewlineCode(code);
}

function isValidCSSEscape(css: string, index: number): boolean {
  return (
    css.charCodeAt(index) === 0x5c &&
    !isCSSNewlineCode(css.charCodeAt(index + 1))
  );
}

function hexDigitValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

function escapeStep(css: string, index: number): number {
  return css.charCodeAt(index + 1) === 0x0d &&
    css.charCodeAt(index + 2) === 0x0a
    ? 3
    : 2;
}

/**
 * Decodes one valid CSS escape starting at `backslashIndex` per CSS Syntax
 * Level 3 §4.3.7 and returns the decoded code point and next string offset.
 */
function consumeCSSEscape(
  css: string,
  backslashIndex: number,
): { readonly codePoint: number; readonly end: number } {
  const escapeStart = backslashIndex + 1;
  if (escapeStart >= css.length) return { codePoint: 0xfffd, end: css.length };
  const first = css.charCodeAt(escapeStart);
  let hex = hexDigitValue(first);
  if (hex < 0) {
    const isSurrogatePair =
      first >= 0xd800 &&
      first <= 0xdbff &&
      escapeStart + 1 < css.length &&
      css.charCodeAt(escapeStart + 1) >= 0xdc00 &&
      css.charCodeAt(escapeStart + 1) <= 0xdfff;
    return {
      codePoint: first === 0x00 ? 0xfffd : first,
      end: escapeStart + (isSurrogatePair ? 2 : 1),
    };
  }
  let value = hex;
  let cursor = escapeStart + 1;
  const hexLimit = Math.min(css.length, escapeStart + 6);
  while (cursor < hexLimit) {
    hex = hexDigitValue(css.charCodeAt(cursor));
    if (hex < 0) break;
    value = (value << 4) | hex;
    cursor += 1;
  }
  if (cursor < css.length && isCSSWhitespaceCode(css.charCodeAt(cursor))) {
    cursor +=
      css.charCodeAt(cursor) === 0x0d && css.charCodeAt(cursor + 1) === 0x0a
        ? 2
        : 1;
  }
  const codePoint =
    value === 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)
      ? 0xfffd
      : value;
  return { codePoint, end: cursor };
}

/** CSS Syntax Level 3 §4.3.9: whether `index` starts an ident sequence. */
function startsCSSIdent(css: string, index: number): boolean {
  const first = css.charCodeAt(index);
  if (isCSSIdentStartCode(first)) return true;
  if (first === 0x5c) return isValidCSSEscape(css, index);
  if (first !== 0x2d) return false;
  const second = css.charCodeAt(index + 1);
  return (
    isCSSIdentStartCode(second) ||
    second === 0x2d ||
    isValidCSSEscape(css, index + 1)
  );
}

/** CSS Syntax Level 3 §4.3.10: whether `index` starts a number. */
function startsCSSNumber(css: string, index: number): boolean {
  const first = css.charCodeAt(index);
  if (isCSSDigitCode(first)) return true;
  if (first === 0x2e) return isCSSDigitCode(css.charCodeAt(index + 1));
  if (first !== 0x2b && first !== 0x2d) return false;
  const second = css.charCodeAt(index + 1);
  return (
    isCSSDigitCode(second) ||
    (second === 0x2e && isCSSDigitCode(css.charCodeAt(index + 2)))
  );
}

/**
 * Consumes a CSS ident sequence per CSS Syntax Level 3 §4.3.11 and reports its
 * end offset and whether the decoded sequence is ASCII case-insensitive `"url"`.
 */
function scanCSSIdent(
  css: string,
  start: number,
): { readonly end: number; readonly isUrl: boolean } {
  let index = start;
  let decodedLength = 0;
  let isUrl = true;
  while (index < css.length) {
    const code = css.charCodeAt(index);
    let decoded: number;
    if (isCSSIdentCode(code)) {
      decoded = code;
      index += 1;
    } else if (isValidCSSEscape(css, index)) {
      const escaped = consumeCSSEscape(css, index);
      decoded = escaped.codePoint;
      index = escaped.end;
    } else {
      break;
    }
    if (isUrl) {
      if (decodedLength === 0) isUrl = (decoded | 0x20) === 0x75;
      else if (decodedLength === 1) isUrl = (decoded | 0x20) === 0x72;
      else if (decodedLength === 2) isUrl = (decoded | 0x20) === 0x6c;
      else isUrl = false;
    }
    decodedLength += 1;
  }
  return { end: index, isUrl: isUrl && decodedLength === 3 };
}

/** CSS Syntax Level 3 §4.3.4 / §4.3.12: consumes a numeric token (number, %, or dimension). */
function consumeCSSNumericEnd(css: string, start: number): number {
  let index = start;
  const sign = css.charCodeAt(index);
  if (sign === 0x2b || sign === 0x2d) index += 1;
  while (index < css.length && isCSSDigitCode(css.charCodeAt(index)))
    index += 1;
  if (
    css.charCodeAt(index) === 0x2e &&
    isCSSDigitCode(css.charCodeAt(index + 1))
  ) {
    index += 2;
    while (index < css.length && isCSSDigitCode(css.charCodeAt(index)))
      index += 1;
  }
  const exp = css.charCodeAt(index);
  if (exp === 0x45 || exp === 0x65) {
    let cursor = index + 1;
    const expSign = css.charCodeAt(cursor);
    if (expSign === 0x2b || expSign === 0x2d) cursor += 1;
    if (isCSSDigitCode(css.charCodeAt(cursor))) {
      index = cursor + 1;
      while (index < css.length && isCSSDigitCode(css.charCodeAt(index)))
        index += 1;
    }
  }
  if (startsCSSIdent(css, index)) return scanCSSIdent(css, index).end;
  if (css.charCodeAt(index) === 0x25) return index + 1;
  return index;
}

/**
 * Given the index of `(` immediately following a CSS `url` ident, returns the
 * index of the first non-whitespace URL character if the token is an unquoted
 * `<url-token>` / `<bad-url-token>`, or `-1` when a quote starts a `<function-token>`.
 */
function unquotedCSSUrlContentStart(
  css: string,
  openParenIndex: number,
): number {
  let index = openParenIndex + 1;
  while (index < css.length && isCSSWhitespaceCode(css.charCodeAt(index)))
    index += 1;
  if (index >= css.length) return index;
  const first = css.charCodeAt(index);
  return first === 0x22 || first === 0x27 ? -1 : index;
}

function scanCSSStringEnd(css: string, start: number): number {
  const quote = css.charCodeAt(start);
  let index = start + 1;
  while (index < css.length) {
    const code = css.charCodeAt(index);
    if (code === quote) return index + 1;
    if (code === 0x5c) {
      if (index + 1 >= css.length) return css.length;
      index = isValidCSSEscape(css, index)
        ? consumeCSSEscape(css, index).end
        : index + escapeStep(css, index);
      continue;
    }
    // Unescaped newline ends a CSS bad-string token (CSS Syntax Level 3).
    if (isCSSNewlineCode(code)) return index;
    index += 1;
  }
  return css.length;
}

/**
 * Scans CSS Syntax Level 3 §4.3.14 `<bad-url-token>` remnants up to and
 * including the next unescaped `)` (or EOF).
 */
function scanBadCSSUrlEnd(css: string, start: number): number {
  let index = start;
  while (index < css.length) {
    const code = css.charCodeAt(index);
    if (code === 0x29) return index + 1;
    if (
      code === 0x5c &&
      index + 1 < css.length &&
      isValidCSSEscape(css, index)
    ) {
      index = consumeCSSEscape(css, index).end;
      continue;
    }
    index += 1;
  }
  return css.length;
}

/**
 * Classifies an unquoted `url(` token per CSS Syntax Level 3 §4.3.6: a valid
 * URL body with optional trailing whitespace and an immediate `)` yields
 * `'url'`; unescaped `"`, `'`, `(`, non-printable control characters, non-`)`
 * after whitespace, invalid `\` before newline, or EOF before `)` consumes
 * `<bad-url-token>` remnants to the next unescaped `)` (inclusive) or EOF.
 */
function scanUnquotedCSSUrlEnd(
  css: string,
  contentStart: number,
): { readonly kind: 'url' | 'bad-url'; readonly end: number } {
  let index = contentStart;
  while (index < css.length) {
    const code = css.charCodeAt(index);
    if (code === 0x29) return { kind: 'url', end: index + 1 };
    if (isCSSWhitespaceCode(code)) {
      while (index < css.length && isCSSWhitespaceCode(css.charCodeAt(index)))
        index += 1;
      if (index < css.length && css.charCodeAt(index) === 0x29)
        return { kind: 'url', end: index + 1 };
      return { kind: 'bad-url', end: scanBadCSSUrlEnd(css, index) };
    }
    if (
      code === 0x22 ||
      code === 0x27 ||
      code === 0x28 ||
      // U+0000 becomes U+FFFD before tokenization (CSS Syntax Level 3 §3.3).
      (code >= 0x01 && code <= 0x1f) ||
      code === 0x7f
    )
      return { kind: 'bad-url', end: scanBadCSSUrlEnd(css, index) };
    if (code === 0x5c) {
      if (index + 1 >= css.length || !isValidCSSEscape(css, index))
        return { kind: 'bad-url', end: scanBadCSSUrlEnd(css, index) };
      index = consumeCSSEscape(css, index).end;
      continue;
    }
    index += 1;
  }
  return { kind: 'bad-url', end: css.length };
}

type CSSSpanKind = 'code' | 'string' | 'url' | 'bad-url' | 'comment';

/**
 * Walks `css` in one linear pass per CSS Syntax Level 3 §4.3.1 / §4.3.3 and
 * invokes `onSpan` at each lexical span boundary so comment masking and
 * `<style>` escaping share one tokenizer.
 */
function scanCSSSpans(
  css: string,
  onSpan: (kind: CSSSpanKind, start: number, end: number) => void,
): void {
  let codeStart = 0;
  let index = 0;
  const flushCode = (end: number): void => {
    if (end > codeStart) onSpan('code', codeStart, end);
  };
  while (index < css.length) {
    const code = css.charCodeAt(index);
    if (code === 0x22 || code === 0x27) {
      flushCode(index);
      const end = scanCSSStringEnd(css, index);
      onSpan('string', index, end);
      index = end;
      codeStart = end;
      continue;
    }
    if (code === 0x2f && css.charCodeAt(index + 1) === 0x2a) {
      flushCode(index);
      const close = css.indexOf('*/', index + 2);
      const end = close < 0 ? css.length : close + 2;
      onSpan('comment', index, end);
      index = end;
      codeStart = end;
      continue;
    }
    if (
      code === 0x3c &&
      css.charCodeAt(index + 1) === 0x21 &&
      css.charCodeAt(index + 2) === 0x2d &&
      css.charCodeAt(index + 3) === 0x2d
    ) {
      index += 4;
      continue;
    }
    if (code === 0x23) {
      index += 1;
      if (isCSSIdentCode(css.charCodeAt(index)) || isValidCSSEscape(css, index))
        index = scanCSSIdent(css, index).end;
      continue;
    }
    if (code === 0x40) {
      index += 1;
      if (startsCSSIdent(css, index)) index = scanCSSIdent(css, index).end;
      continue;
    }
    if (startsCSSNumber(css, index)) {
      index = consumeCSSNumericEnd(css, index);
      continue;
    }
    if (
      code === 0x2d &&
      css.charCodeAt(index + 1) === 0x2d &&
      css.charCodeAt(index + 2) === 0x3e
    ) {
      index += 3;
      continue;
    }
    if (startsCSSIdent(css, index)) {
      const ident = scanCSSIdent(css, index);
      const urlStart =
        ident.isUrl && css.charCodeAt(ident.end) === 0x28
          ? unquotedCSSUrlContentStart(css, ident.end)
          : -1;
      if (urlStart >= 0) {
        flushCode(index);
        const scanned = scanUnquotedCSSUrlEnd(css, urlStart);
        onSpan(scanned.kind, index, scanned.end);
        index = scanned.end;
        codeStart = scanned.end;
        continue;
      }
      index = ident.end;
      continue;
    }
    index += 1;
  }
  flushCode(css.length);
}

/**
 * Replaces CSS comments and `<bad-url-token>` spans outside strings and valid
 * unquoted `url(...)` with equal-length spaces, preserving exact character
 * offsets for callers such as `rewriteCSSURLs`, `replaceImports`, and
 * `splitImports`.
 */
function maskCSSComments(cssText: string): string {
  if (!cssText.includes('/*') && !UNQUOTED_URL_HINT.test(cssText))
    return cssText;
  let output = '';
  let lastFlush = 0;
  scanCSSSpans(cssText, (kind, start, end) => {
    if (kind !== 'comment' && kind !== 'bad-url') return;
    output += cssText.slice(lastFlush, start) + ' '.repeat(end - start);
    lastFlush = end;
  });
  return lastFlush === 0 ? cssText : output + cssText.slice(lastFlush);
}

function fontFaceAtMasked(
  masked: string,
  offset: number,
): { readonly family: string | null } | null {
  const start = masked.lastIndexOf('@font-face', offset);
  if (start < 0) return null;
  const end = masked.indexOf('}', start);
  if (end <= offset) return null;
  const family = /font-family\s*:\s*(["']?)([^;"'}]+)\1/iu.exec(
    masked.slice(start, end),
  )?.[2];
  return { family: family === undefined ? null : family.trim().toLowerCase() };
}

/**
 * Replaces each url() with `url("<reference>")`, where `reference` receives the
 * unescaped URL as written, its offset in `cssText`, and a lazy lookup for any
 * enclosing `@font-face` block computed over the same comment-masked text.
 * Same-document references such as `filter: url(#shadow)` stay as written, and
 * so does an @namespace URL, which names a namespace, not a resource.
 */
export function rewriteCSSURLs(
  cssText: string,
  reference: (
    raw: string,
    offset: number,
    fontFace: () => { readonly family: string | null } | null,
  ) => string,
): string {
  const masked = maskCSSComments(cssText);
  let output = '';
  let from = 0;
  for (const match of masked.matchAll(CSS_URL)) {
    const offset = match.index;
    const raw = (match[1] ?? match[2] ?? match[3] ?? '').replace(
      /\\(.)/gu,
      '$1',
    );
    if (
      raw === '' ||
      raw.startsWith('#') ||
      /@namespace\s+(?:[\w-]+\s+)?$/iu.test(
        masked.slice(Math.max(0, offset - 200), offset),
      )
    )
      continue;
    const resolved = reference(raw, offset, () =>
      fontFaceAtMasked(masked, offset),
    );
    output += cssText.slice(from, offset) + `url("${cssURLString(resolved)}")`;
    from = offset + match[0].length;
  }
  return from === 0 ? cssText : output + cssText.slice(from);
}

/**
 * Whether `offset` lies inside an @font-face block of `cssText`, and the family
 * that block declares (lowercased, unquoted), or null when it is outside one.
 */
export function fontFaceAt(
  cssText: string,
  offset: number,
): { readonly family: string | null } | null {
  return fontFaceAtMasked(maskCSSComments(cssText), offset);
}

/** A family name as the snapshot compares them: trimmed, unquoted, lowercase. */
export function familyName(value: string): string {
  return value
    .trim()
    .replace(/^["']|["']$/gu, '')
    .toLowerCase();
}

/** The families a computed `font-family` value lists, in order. */
export function familyNames(fontFamily: string): string[] {
  return fontFamily.split(',').map(familyName);
}

/**
 * A key that a FontFace and the @font-face rule declaring it share. Both
 * serialize descriptors with the same CSS serializer except for keyword
 * weights, which are folded to their numeric values here.
 */
export function faceKey(
  family: string,
  style: string,
  weight: string,
  range: string,
): string {
  let normalizedWeight = weight;
  if (weight === 'normal') normalizedWeight = '400';
  else if (weight === 'bold') normalizedWeight = '700';
  return [
    familyName(family),
    style || 'normal',
    normalizedWeight || '400',
    range || 'U+0-10FFFF',
  ]
    .join('|')
    .toLowerCase();
}

// The first url() of a CSS value, unescaped.
const FIRST_CSS_URL = new RegExp(CSS_URL.source, 'u');
function firstURL(cssText: string): string | null {
  const match = FIRST_CSS_URL.exec(cssText);
  if (match === null) return null;
  return (match[1] ?? match[2] ?? match[3] ?? '').replace(/\\(.)/gu, '$1');
}

/**
 * An @font-face `src` list of a loaded face, cut to the `local()` sources the
 * browser tries first and one source after them: the first usable one the
 * page `requested` (given its url() as written). The other sources are
 * fallbacks for other browsers (Apple's iPhone page lists woff2, woff and ttf
 * for every face, which tripled its size) or ones this browser passed over.
 * When the page requested none, the first usable one that answers as
 * `refused` is kept, so that it takes the missing path when it is read: a
 * record can answer a requested URL as refused, and that source must not be
 * dropped for the device's font. When neither, the face came from a `local()`
 * source before the first usable one,
 * if there is one, and the list keeps only those; otherwise it keeps its first
 * usable source, as it does when nothing is known of the page's requests.
 * Returns the list unchanged when it keeps all of it.
 */
export function usableFontSources(
  sources: string,
  requested: (raw: string) => boolean,
  refused: (raw: string) => boolean,
): string {
  const entries = sources.split(/,(?![^(]*\))/u).map((entry) => entry.trim());
  const local = (entry: string): boolean => /^local\(/iu.test(entry);
  const usable = (entry: string): boolean =>
    entry.includes('url(') &&
    !/format\(\s*["']?(?:embedded-opentype|svg)/iu.test(entry);
  const firstUsable = entries.findIndex(usable);
  if (firstUsable < 0) return sources;
  const locals = entries.slice(0, firstUsable).filter(local);
  const firstThat = (holds: (raw: string) => boolean): string | undefined =>
    entries.find((entry) => usable(entry) && holds(firstURL(entry) ?? ''));
  const chosen = firstThat(requested) ?? firstThat(refused);
  const kept =
    chosen === undefined && locals.length > 0
      ? locals
      : [...locals, chosen ?? entries[firstUsable]];
  return kept.length === entries.length ? sources : kept.join(', ');
}

// The pieces of `cssText` from `from` that `divides` separates outside any
// string or nested function, and the index of the parenthesis that closes the
// function they are in, or null when the text ends first.
function topLevelParts(
  cssText: string,
  from: number,
  divides: (character: string) => boolean,
): { readonly parts: string[]; readonly end: number | null } {
  const parts: string[] = [];
  let depth = 0;
  let quote = '';
  let start = from;
  for (let index = from; index < cssText.length; index += 1) {
    const character = cssText[index] ?? '';
    if (character === '\\') index += 1;
    else if (quote !== '') {
      if (character === quote) quote = '';
    } else if (character === '"' || character === "'") quote = character;
    else if (character === '(') depth += 1;
    else if (character === ')') {
      if (depth === 0)
        return { parts: [...parts, cssText.slice(start, index)], end: index };
      depth -= 1;
    } else if (depth === 0 && divides(character)) {
      parts.push(cssText.slice(start, index));
      start = index + 1;
    }
  }
  return { parts: [...parts, cssText.slice(start)], end: null };
}

// An image-set( function, or a string or comment, which can spell one
// without being one.
const IMAGE_SET_OR_TEXT =
  /"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\/\*[\s\S]*?\*\/|image-set\(/giu;
// A candidate written as a bare string, which names a URL as url() does.
const STRING_CANDIDATE =
  /^\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)')/u;

// The URL an image-set() candidate names, as written, or null for an image
// that is not a URL (a gradient).
function candidateURL(candidate: string): string | null {
  const string = STRING_CANDIDATE.exec(candidate);
  if (string === null) return firstURL(candidate);
  return (string[1] ?? string[2] ?? '').replace(/\\(.)/gu, '$1');
}

// A candidate with every URL it names replaced by an empty image.
function emptiedCandidate(candidate: string): string {
  const empty = 'url("data:,")';
  return candidate.replace(STRING_CANDIDATE, empty).replace(CSS_URL, empty);
}

// The image types of an image-set() candidate that Chrome loads; it passes
// over a candidate of any other type() (measured on Chrome for Testing 155
// and 158, where "image/svg+xml" is not among them; 153 passed over
// "image/jxl" too). Chrome offers no synchronous way to ask, and the list is
// read while the page is walked in one task; where the page's requests are
// listed, they overrule it.
const IMAGE_SET_TYPES: ReadonlySet<string> = new Set([
  'image/apng',
  'image/avif',
  'image/bmp',
  'image/gif',
  'image/jpeg',
  'image/jpg',
  'image/jxl',
  'image/pjpeg',
  'image/png',
  'image/vnd.microsoft.icon',
  'image/webp',
  'image/x-icon',
  'image/x-png',
  'image/x-xbitmap',
]);
const RESOLUTION =
  /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(x|dppx|dpi|dpcm)$/iu;
// Device pixels per CSS pixel that one of each unit is.
const DPPX: Readonly<Record<string, number>> = {
  x: 1,
  dppx: 1,
  dpi: 1 / 96,
  dpcm: 2.54 / 96,
};
const CANDIDATE_TYPE = /^type\(\s*(?:"([^"]*)"|'([^']*)')\s*\)$/iu;

interface ImageSetCandidate {
  readonly text: string;
  // The URL it names, as written, or null for an image that is not a URL.
  readonly url: string | null;
  // In device pixels per CSS pixel, or null when it is not a plain number.
  readonly resolution: number | null;
  // Whether Chrome loads its type().
  readonly loadable: boolean;
}

// A candidate's parts: its image, then a resolution and a type() in either
// order, split where white space is outside any function or string.
function imageSetCandidate(text: string): ImageSetCandidate {
  const tokens = topLevelParts(text, 0, (character) =>
    /\s/u.test(character),
  ).parts.filter((token) => token !== '');
  let resolution: number | null = 1;
  let loadable = true;
  for (const part of tokens.slice(1)) {
    const type = CANDIDATE_TYPE.exec(part);
    const amount = RESOLUTION.exec(part);
    if (type !== null)
      loadable = IMAGE_SET_TYPES.has((type[1] ?? type[2] ?? '').toLowerCase());
    else if (amount !== null)
      resolution =
        Number(amount[1]) * (DPPX[(amount[2] ?? '').toLowerCase()] ?? NaN);
    // A calc() or anything else this cannot weigh.
    else resolution = null;
  }
  return { text, url: candidateURL(text), resolution, loadable };
}

/**
 * The candidate Chrome loads at `ratio` device pixels per CSS pixel: of those
 * whose type it loads, in order of resolution (as written, among equals), the
 * first at or above the ratio, or else the last. Undefined when a resolution
 * cannot be weighed, or it loads none. Measured on Chrome for Testing 153,
 * 155, 157 and 158 at ratios 1, 1.25, 1.5, 2 and 3.
 */
function chosenCandidate(
  candidates: readonly ImageSetCandidate[],
  ratio: number,
): ImageSetCandidate | undefined {
  const weighed: { candidate: ImageSetCandidate; resolution: number }[] = [];
  for (const candidate of candidates) {
    if (candidate.resolution === null || Number.isNaN(candidate.resolution))
      return undefined;
    if (candidate.loadable)
      weighed.push({ candidate, resolution: candidate.resolution });
  }
  weighed.sort((first, second) => first.resolution - second.resolution);
  return (
    weighed.find(({ resolution }) => resolution >= ratio) ?? weighed.at(-1)
  )?.candidate;
}

// A URL as written that needs no request.
const REQUEST_FREE_URL = /^\s*(?:data|blob):/iu;

/**
 * CSS with each image-set() cut to the candidate the page loads. The browser
 * loads one, for the device's resolution, and the others are addresses the
 * page never asks for; an image is laid out at another resolution, so a set
 * left whole would have it choose one of those. The candidate kept is the one
 * Chrome chooses at `ratio`, whether or not it has finished loading, unless
 * the page `requested` others and not that one: then its requests say what it
 * chose, and those are kept. A chosen candidate that needs no request (data:,
 * blob:) has none to be listed, so requests for the others, which another rule
 * or element can have made, say nothing against it. A set whose choice cannot
 * be told either way has each URL emptied.
 */
export function keptImageSets(
  cssText: string,
  requested: (raw: string) => boolean,
  ratio: number,
): string {
  let output = '';
  let from = 0;
  for (const match of cssText.matchAll(IMAGE_SET_OR_TEXT)) {
    // A string or a comment, or something inside a set already written.
    if (!match[0].endsWith('(') || match.index < from) continue;
    const open = match.index + match[0].length;
    const body = topLevelParts(cssText, open, (character) => character === ',');
    // A set that never closes.
    if (body.end === null) continue;
    const candidates = body.parts.map(imageSetCandidate);
    const chosen = chosenCandidate(candidates, ratio);
    const loaded = candidates.filter(
      ({ url }) => url !== null && requested(url),
    );
    let kept: string[];
    if (
      chosen !== undefined &&
      (chosen.url === null ||
        REQUEST_FREE_URL.test(chosen.url) ||
        loaded.length === 0 ||
        loaded.includes(chosen))
    )
      kept = [chosen.text];
    else if (loaded.length > 0) kept = loaded.map(({ text }) => text);
    else kept = body.parts.map(emptiedCandidate);
    output +=
      cssText.slice(from, open) +
      (kept.length === body.parts.length &&
      kept.every((text, index) => text === body.parts[index])
        ? cssText.slice(open, body.end)
        : kept.map((text) => text.trim()).join(', '));
    from = body.end;
  }
  return output + cssText.slice(from);
}

/** An imported sheet's rules as its @import applied them: in its media and layer. */
export function importedCSS(
  css: string,
  media: string,
  layer: string | null,
): string {
  const inMedia = media ? `@media ${media} {\n${css}\n}` : css;
  return layer === null ? inMedia : `@layer ${layer} {\n${inMedia}\n}`;
}

export interface CSSImport {
  readonly href: string;
  readonly media: string;
  // The cascade layer the import names: "" for an anonymous one, null for none.
  readonly layer: string | null;
}

/**
 * Sheet source text with a legacy `<!-- -->` wrapper and @charset removed, and
 * each @import statement replaced by what `replace` returns for it. An import
 * whose URL does not resolve against `base` is removed.
 */
export function replaceImports(
  text: string,
  base: string,
  replace: (statement: CSSImport) => string,
): string {
  const stripped = text.replace(/^\s*<!--/u, '').replace(/-->\s*$/u, '');
  const masked = maskCSSComments(stripped);
  let output = '';
  let from = 0;
  for (const match of masked.matchAll(CSS_CHARSET_OR_IMPORT)) {
    const start = match.index;
    const end = start + match[0].length;
    let replacement = '';
    // The `@charset` branch leaves the `@import` condition group undefined.
    if (match[6] !== undefined) {
      const raw =
        match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? '';
      const href = absoluteURL(raw, base)?.href;
      if (href !== undefined) {
        const conditions = match[6];
        const layer = /\blayer(?:\(([^)]*)\))?/u.exec(conditions);
        replacement = replace({
          href,
          layer: layer === null ? null : (layer[1] ?? ''),
          media: conditions
            .replace(/\blayer(?:\([^)]*\))?/u, '')
            .replace(/\bsupports\([^)]*\)/u, '')
            .trim(),
        });
      }
    }
    output += stripped.slice(from, start) + replacement;
    from = end;
  }
  return from === 0 ? stripped : output + stripped.slice(from);
}

/** Only the @import statements of a sheet's text, and the text without them. */
export function splitImports(text: string): {
  readonly imports: string;
  readonly rest: string;
} {
  const masked = maskCSSComments(text);
  let imports = '';
  let rest = '';
  let from = 0;
  for (const match of masked.matchAll(CSS_IMPORT)) {
    const start = match.index;
    const end = start + match[0].length;
    imports += text.slice(start, end);
    rest += text.slice(from, start);
    from = end;
  }
  return { imports, rest: from === 0 ? text : rest + text.slice(from) };
}

const RANGE_QUERY_KEYWORD =
  /(?:width|height|aspect-ratio|resolution|inline-size|block-size|device-width|device-height|device-aspect-ratio)(?![\w-])/iuy;

function isRangeQueryAt(css: string, offset: number): boolean {
  RANGE_QUERY_KEYWORD.lastIndex = offset;
  return RANGE_QUERY_KEYWORD.test(css);
}

function triggersHtmlTagStart(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x2f ||
    code === 0x21 ||
    code === 0x3f
  );
}

function triggersHtmlEntity(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x23
  );
}

function htmlEscapeFor(css: string, index: number): string | null {
  const code = css.charCodeAt(index);
  if (code === 0x3c && triggersHtmlTagStart(css.charCodeAt(index + 1)))
    return '\\3c ';
  if (code === 0x26 && triggersHtmlEntity(css.charCodeAt(index + 1)))
    return '\\26 ';
  return null;
}

/**
 * Style text that reads the same whichever way the parser takes a <style>'s
 * content: as raw text, as in HTML, or as markup, as inside SVG and MathML.
 * Only what the HTML parser acts on is escaped: `<` before a tag name, `/`, `!`
 * or `?`, and `&` before a possible character reference. Strings, comments,
 * unquoted `url()` tokens and odd-backslash escapes (`\<`) always escape `<`
 * to `\3c `; outside those contexts, a minified media-query range expression
 * such as `(46rem<width)` inserts a space (`(46rem< width)`) so Media Queries
 * Level 4 keeps working without opening a tag in foreign-content `<style>`.
 */
export function styleText(css: string): string {
  if (!css.includes('<') && !css.includes('&')) return css;
  let output = '';
  let lastFlush = 0;
  const replace = (start: number, end: number, text: string): void => {
    output += css.slice(lastFlush, start) + text;
    lastFlush = end;
  };
  const escapeSpan = (kind: CSSSpanKind, start: number, end: number): void => {
    const honorEscapes = kind !== 'comment';
    const keepRangeQueries = kind === 'code';
    let index = start;
    while (index < end) {
      const code = css.charCodeAt(index);
      if (honorEscapes && code === 0x5c) {
        const escaped = htmlEscapeFor(css, index + 1);
        if (escaped !== null) {
          replace(index, index + 2, escaped);
          index += 2;
          continue;
        }
        index += escapeStep(css, index);
        continue;
      }
      if (code === 0x3c && triggersHtmlTagStart(css.charCodeAt(index + 1))) {
        replace(
          index,
          index + 1,
          keepRangeQueries && isRangeQueryAt(css, index + 1) ? '< ' : '\\3c ',
        );
      } else if (
        code === 0x26 &&
        triggersHtmlEntity(css.charCodeAt(index + 1))
      ) {
        replace(index, index + 1, '\\26 ');
      }
      index += 1;
    }
  };
  scanCSSSpans(css, escapeSpan);
  return lastFlush === 0 ? css : output + css.slice(lastFlush);
}

/** The URL `raw` names against `base`, or null when it is not a URL. */
export function absoluteURL(raw: string, base: string): URL | null {
  return URL.parse(raw.trim(), base);
}
