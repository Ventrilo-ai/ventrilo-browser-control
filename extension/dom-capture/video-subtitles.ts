// Pure parsers and classifiers for non-<track> subtitle resources (WebVTT,
// SRT, TTML/timed-text XML, HLS master/subtitle playlists, and WebVTT #xywh
// thumbnail cues) discovered from a document's observed network requests.

export interface RawTimedCue {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface ParsedThumbnailCue {
  readonly start: number;
  readonly end: number;
  readonly imageUrl: string;
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
  readonly hasRect: boolean;
}

export interface ObservedSubtitleResource {
  readonly url: string;
  readonly contentType: string;
}

export type SubtitleResourceKind = 'vtt' | 'srt' | 'ttml' | 'hls';

export interface HlsSubtitleTrack {
  readonly url: string;
  readonly label: string;
  readonly language: string;
  readonly isDefault: boolean;
  readonly isForced: boolean;
}

export interface HlsMediaSegment {
  readonly url: string;
  readonly start: number;
  readonly end: number;
}

export interface HlsMediaPlaylistResult {
  readonly segments: readonly HlsMediaSegment[];
  readonly encrypted: boolean;
  readonly hasSkippedSegments?: boolean;
}

const MAX_PARSED_SUBTITLE_CUES = 10_000;

const BLOCKED_CONTENT_TYPES =
  /^(?:text\/(?:javascript|css|html|csv)|application\/(?:javascript|ecmascript|json|wasm|pdf|octet-stream-video)|image\/|font\/|video\/)/iu;

const BINARY_SEGMENT_EXTENSION =
  /\.(?:ts|m4s|mp4|m4a|m4v|aac|mp3|webm|mkv|ogg|oga|ogv|fmp4|cmfv|cmfa|jpg|jpeg|png|webp|avif|gif)$/iu;

const SUBTITLE_PATH_HINT =
  /\.(?:vtt|webvtt|srt|ttml|dfxp|ttml2|m3u8)(?:$|[?#])/iu;

const SUBTITLE_MIME_TYPES: ReadonlyMap<string, SubtitleResourceKind> = new Map([
  ['text/vtt', 'vtt'],
  ['application/x-subrip', 'srt'],
  ['text/srt', 'srt'],
  ['application/ttml+xml', 'ttml'],
  ['text/ttml', 'ttml'],
  ['application/smil+xml', 'ttml'],
  ['application/vnd.apple.mpegurl', 'hls'],
  ['application/x-mpegurl', 'hls'],
  ['audio/mpegurl', 'hls'],
  ['audio/x-mpegurl', 'hls'],
]);

function normalizedMime(contentType: string): string {
  const semi = contentType.indexOf(';');
  const raw = semi === -1 ? contentType : contentType.slice(0, semi);
  return raw.trim().toLowerCase();
}

/**
 * Fast string pre-filter for `document-loads.ts` so unrelated page requests
 * skip URL parsing on every PerformanceResourceTiming entry.
 */
export function hasSubtitleResourceHint(
  url: string,
  contentType = '',
): boolean {
  const mime = normalizedMime(contentType);
  if (mime !== '' && SUBTITLE_MIME_TYPES.has(mime)) return true;
  if (
    mime !== '' &&
    (BLOCKED_CONTENT_TYPES.test(mime) || mime.startsWith('audio/'))
  )
    return false;
  return SUBTITLE_PATH_HINT.test(url);
}

/**
 * Classifies an HTTP(S) resource URL + optional MIME type as a supported
 * subtitle or HLS manifest resource, or null if unrelated.
 */
export function classifySubtitleResource(
  url: string,
  contentType = '',
): SubtitleResourceKind | null {
  const parsed = URL.parse(url);
  if (
    parsed === null ||
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
  )
    return null;

  const mime = normalizedMime(contentType);
  const byMime = SUBTITLE_MIME_TYPES.get(mime);
  if (byMime !== undefined) return byMime;

  if (mime !== '' && BLOCKED_CONTENT_TYPES.test(mime)) return null;
  if (mime.startsWith('audio/')) return null;

  const pathname = parsed.pathname.toLowerCase();
  if (pathname.endsWith('.vtt') || pathname.endsWith('.webvtt')) return 'vtt';
  if (pathname.endsWith('.srt')) return 'srt';
  if (
    pathname.endsWith('.ttml') ||
    pathname.endsWith('.dfxp') ||
    pathname.endsWith('.ttml2')
  )
    return 'ttml';
  if (pathname.endsWith('.m3u8')) return 'hls';
  return null;
}

/**
 * Resolves a child URL inside a playlist against the playlist's base URL,
 * allowing only HTTP(S) and blocking HTTPS -> HTTP downgrade.
 */
export function resolvePlaylistUrl(
  rawUri: string,
  baseUrl: string,
): string | null {
  const trimmed = rawUri.trim();
  if (trimmed === '') return null;
  const base = URL.parse(baseUrl);
  if (base === null) return null;
  const resolved = URL.parse(trimmed, base);
  if (
    resolved === null ||
    (resolved.protocol !== 'http:' && resolved.protocol !== 'https:')
  )
    return null;
  if (resolved.protocol === 'http:' && base.protocol !== 'http:') return null;
  resolved.hash = '';
  resolved.username = '';
  resolved.password = '';
  return resolved.href;
}

function decodeHtmlEntities(raw: string): string {
  return raw.replace(
    /&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|([a-zA-Z]{2,8}));/gu,
    (
      match,
      dec: string | undefined,
      hex: string | undefined,
      named?: string,
    ) => {
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);
        if (code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
        return match;
      }
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        if (code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
        return match;
      }
      switch (named) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        case 'nbsp':
          return ' ';
        case undefined:
        default:
          return match;
      }
    },
  );
}

function parseClockTimestamp(token: string): number | null {
  const trimmed = token.trim();
  const hms = /^(\d{1,3}):(\d{2}):(\d{2})(?:[.,](\d{1,3}))?$/u.exec(trimmed);
  if (hms !== null) {
    const hours = Number(hms[1]);
    const minutes = Number(hms[2]);
    const seconds = Number(hms[3]);
    const frac =
      hms[4] === undefined ? 0 : Number(hms[4].padEnd(3, '0')) / 1000;
    if (minutes >= 60 || seconds >= 60) return null;
    return hours * 3600 + minutes * 60 + seconds + frac;
  }
  const ms = /^(\d{1,3}):(\d{2})(?:[.,](\d{1,3}))?$/u.exec(trimmed);
  if (ms !== null) {
    const minutes = Number(ms[1]);
    const seconds = Number(ms[2]);
    const frac = ms[3] === undefined ? 0 : Number(ms[3].padEnd(3, '0')) / 1000;
    if (seconds >= 60) return null;
    return minutes * 60 + seconds + frac;
  }
  return null;
}

function normalizeLines(rawText: string): string[] {
  return rawText
    .replace(/^\uFEFF/u, '')
    .replace(/\r\n?/gu, '\n')
    .split('\n');
}

function skipVttMagicLine(lines: readonly string[]): number | null {
  let i = 0;
  while (i < lines.length && lines[i]?.trim() === '') i += 1;
  return /^WEBVTT(?:$|[ \t])/u.test(lines[i] ?? '') ? i + 1 : null;
}

/**
 * Reads an HLS WebVTT `X-TIMESTAMP-MAP=MPEGTS:...,LOCAL:...` header and
 * returns its raw `MPEGTS / 90000 - LOCAL` offset in seconds, or `null` when
 * absent or malformed.
 */
export function parseVttTimestampMap(rawText: string): number | null {
  const lines = normalizeLines(rawText);
  let i = skipVttMagicLine(lines);
  if (i === null) return null;
  while (i < lines.length) {
    const headerLine = lines[i]?.trim() ?? '';
    i += 1;
    if (headerLine === '') break;
    if (!headerLine.startsWith('X-TIMESTAMP-MAP=')) continue;
    const body = headerLine.slice('X-TIMESTAMP-MAP='.length);
    const localMatch =
      /LOCAL:(\d{1,3}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)/iu.exec(body);
    const mpegtsMatch = /MPEGTS:(\d+)/iu.exec(body);
    if (localMatch === null || mpegtsMatch === null) continue;
    const localSeconds = parseClockTimestamp(localMatch[1] ?? '');
    const mpegts = Number(mpegtsMatch[1]);
    if (localSeconds !== null && Number.isFinite(mpegts) && mpegts >= 0) {
      return mpegts / 90_000 - localSeconds;
    }
  }
  return null;
}

/**
 * Parses WebVTT or SRT subtitle text into timed cues. An explicit
 * `timestampOffset` (in seconds, e.g. relative HLS segment `X-TIMESTAMP-MAP`
 * shift) can be added to cue timestamps; standalone WebVTT headers are NOT
 * shifted by raw MPEGTS because the stream's initial PTS_0 is unknown without
 * media demuxing.
 */
export function parseVttOrSrt(
  rawText: string,
  format: 'vtt' | 'srt',
  timestampOffset = 0,
): readonly RawTimedCue[] {
  const lines = normalizeLines(rawText);
  let startLine = 0;

  if (format === 'vtt') {
    const afterMagic = skipVttMagicLine(lines);
    if (afterMagic === null) return [];
    startLine = afterMagic;
    // Skip optional WebVTT header metadata lines up to the first blank line.
    while (startLine < lines.length) {
      const headerLine = lines[startLine]?.trim() ?? '';
      startLine += 1;
      if (headerLine === '') break;
    }
  }

  const cues: RawTimedCue[] = [];
  let i = startLine;
  while (i < lines.length && cues.length < MAX_PARSED_SUBTITLE_CUES) {
    const line = lines[i]?.trim() ?? '';
    if (line === '') {
      i += 1;
      continue;
    }
    if (
      format === 'vtt' &&
      (line === 'NOTE' ||
        line.startsWith('NOTE ') ||
        line.startsWith('NOTE\t') ||
        line === 'STYLE' ||
        line.startsWith('STYLE ') ||
        line === 'REGION' ||
        line.startsWith('REGION '))
    ) {
      i += 1;
      while (i < lines.length && (lines[i]?.trim() ?? '') !== '') i += 1;
      continue;
    }

    let timingLine = line;
    let cursor = i;
    if (!timingLine.includes('-->')) {
      const next = lines[i + 1]?.trim() ?? '';
      if (next.includes('-->')) {
        timingLine = next;
        cursor = i + 1;
      } else {
        i += 1;
        continue;
      }
    }

    const timingMatch =
      /^(\d{1,3}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*-->\s*(\d{1,3}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)(?:[ \t].*)?$/u.exec(
        timingLine,
      );
    if (timingMatch === null) {
      i = cursor + 1;
      continue;
    }

    const rawStart = parseClockTimestamp(timingMatch[1] ?? '');
    const rawEnd = parseClockTimestamp(timingMatch[2] ?? '');
    i = cursor + 1;
    const bodyLines: string[] = [];
    while (i < lines.length) {
      const current = lines[i] ?? '';
      if (current.trim() === '') break;
      bodyLines.push(current);
      i += 1;
    }
    if (rawStart === null || rawEnd === null) continue;
    const text = decodeHtmlEntities(bodyLines.join('\n')).trim();
    if (text === '') continue;
    const start = Math.max(0, rawStart + timestampOffset);
    const end = Math.max(start, rawEnd + timestampOffset);
    cues.push({
      start,
      end,
      text,
    });
  }
  return cues;
}

function parseTtmlTime(
  value: string,
  tickRate: number,
  frameRate: number,
): number | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const clock = parseClockTimestamp(trimmed);
  if (clock !== null) return clock;

  const frames = /^(\d{1,3}):(\d{2}):(\d{2}):(\d{1,3})$/u.exec(trimmed);
  if (frames !== null) {
    const h = Number(frames[1]);
    const m = Number(frames[2]);
    const s = Number(frames[3]);
    const f = Number(frames[4]);
    if (m >= 60 || s >= 60 || frameRate <= 0) return null;
    return h * 3600 + m * 60 + s + f / frameRate;
  }

  const metric = /^(\d+(?:\.\d+)?)(h|m|s|ms|f|t)$/u.exec(trimmed);
  if (metric !== null) {
    const n = Number(metric[1]);
    if (!Number.isFinite(n) || n < 0) return null;
    switch (metric[2]) {
      case 'h':
        return n * 3600;
      case 'm':
        return n * 60;
      case 's':
        return n;
      case 'ms':
        return n / 1000;
      case 'f':
        return frameRate > 0 ? n / frameRate : null;
      case 't':
        return tickRate > 0 ? n / tickRate : null;
      case undefined:
      default:
        return null;
    }
  }
  return null;
}

function isXmlNameStart(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f
  );
}

function isXmlNameChar(code: number): boolean {
  return (
    isXmlNameStart(code) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x3a ||
    code === 0x2e ||
    code === 0x2d
  );
}

function isAsciiSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function readXmlAttributes(rawAttrs: string): ReadonlyMap<string, string> {
  const attrs = new Map<string, string>();
  let i = 0;
  while (i < rawAttrs.length) {
    while (i < rawAttrs.length && !isXmlNameStart(rawAttrs.charCodeAt(i)))
      i += 1;
    if (i >= rawAttrs.length) break;
    const nameStart = i;
    i += 1;
    while (i < rawAttrs.length && isXmlNameChar(rawAttrs.charCodeAt(i))) i += 1;
    const name = rawAttrs.slice(nameStart, i).toLowerCase();
    while (i < rawAttrs.length && isAsciiSpace(rawAttrs.charCodeAt(i))) i += 1;
    if (i >= rawAttrs.length || rawAttrs.charCodeAt(i) !== 0x3d) continue;
    i += 1;
    while (i < rawAttrs.length && isAsciiSpace(rawAttrs.charCodeAt(i))) i += 1;
    if (i >= rawAttrs.length) break;
    const quote = rawAttrs.charCodeAt(i);
    if (quote !== 0x22 && quote !== 0x27) continue;
    i += 1;
    const valEnd = rawAttrs.indexOf(quote === 0x22 ? '"' : "'", i);
    if (valEnd < 0) break;
    attrs.set(name, decodeHtmlEntities(rawAttrs.slice(i, valEnd)));
    i = valEnd + 1;
  }
  return attrs;
}

interface ActiveTtmlCue {
  readonly tag: 'p' | 'text';
  readonly bounds: { readonly start: number; readonly end: number };
  readonly parts: string[];
}

function scanXmlTagEnd(text: string, from: number): number {
  let quote = 0;
  for (let i = from; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (quote !== 0) {
      if (code === quote) quote = 0;
    } else if (code === 0x22 || code === 0x27) {
      quote = code;
    } else if (code === 0x3e) {
      return i;
    }
  }
  return -1;
}

function extractXmlLocalName(qualified: string): string {
  const colon = qualified.lastIndexOf(':');
  return (colon < 0 ? qualified : qualified.slice(colon + 1)).toLowerCase();
}

function trimTagAttrs(
  text: string,
  start: number,
  gtIndex: number,
  isClose: boolean,
): { readonly rawAttrs: string; readonly isSelfClosing: boolean } {
  let end = gtIndex;
  while (end > start && isAsciiSpace(text.charCodeAt(end - 1))) end -= 1;
  const isSelfClosing =
    !isClose && end > start && text.charCodeAt(end - 1) === 0x2f;
  if (isSelfClosing) end -= 1;
  return { rawAttrs: text.slice(start, end), isSelfClosing };
}

function resolveTtmlCueBounds(
  attrs: ReadonlyMap<string, string>,
  tickRate: number,
  frameRate: number,
  containerOffset: number,
): { readonly start: number; readonly end: number } | null {
  if (attrs.has('start')) {
    const startNum = Number(attrs.get('start'));
    if (!Number.isFinite(startNum) || startNum < 0) return null;
    const durNum = Number(attrs.get('dur') ?? '0');
    const end =
      Number.isFinite(durNum) && durNum >= 0 ? startNum + durNum : startNum;
    return {
      start: startNum + containerOffset,
      end: Math.max(startNum, end) + containerOffset,
    };
  }
  if (attrs.has('t')) {
    const startMs = Number(attrs.get('t'));
    if (!Number.isFinite(startMs) || startMs < 0) return null;
    const durMs = Number(attrs.get('d') ?? '0');
    const start = startMs / 1000;
    const end =
      Number.isFinite(durMs) && durMs >= 0 ? (startMs + durMs) / 1000 : start;
    return {
      start: start + containerOffset,
      end: Math.max(start, end) + containerOffset,
    };
  }
  const beginAttr = attrs.get('begin');
  const endAttr = attrs.get('end');
  const durAttr = attrs.get('dur');
  if (
    beginAttr !== undefined ||
    endAttr !== undefined ||
    durAttr !== undefined
  ) {
    const start =
      beginAttr === undefined
        ? 0
        : parseTtmlTime(beginAttr, tickRate, frameRate);
    if (start === null) return null;
    let end: number | null = null;
    if (endAttr !== undefined) {
      end = parseTtmlTime(endAttr, tickRate, frameRate);
    } else if (durAttr !== undefined) {
      const dur = parseTtmlTime(durAttr, tickRate, frameRate);
      if (dur !== null) end = start + dur;
    }
    if (beginAttr === undefined && end === null) return null;
    const shiftedStart = Math.max(0, start + containerOffset);
    const shiftedEnd =
      end === null
        ? shiftedStart
        : Math.max(shiftedStart, end + containerOffset);
    return {
      start: shiftedStart,
      end: shiftedEnd,
    };
  }
  return null;
}

function readTtmlFrameRate(normalized: string): {
  readonly frameRate: number;
  readonly declared: boolean;
} {
  const rateMatch = /\b(?:ttp:)?frameRate\s*=\s*["'](\d+(?:\.\d+)?)["']/iu.exec(
    normalized,
  );
  const declared = rateMatch !== null && Number(rateMatch[1]) > 0;
  const base = declared ? Number(rateMatch[1]) : 30;
  const multMatch =
    /\b(?:ttp:)?frameRateMultiplier\s*=\s*["'](\d+)\s+(\d+)["']/iu.exec(
      normalized,
    );
  if (multMatch !== null) {
    const num = Number(multMatch[1]);
    const den = Number(multMatch[2]);
    if (num > 0 && den > 0) return { frameRate: (base * num) / den, declared };
  }
  return { frameRate: base, declared };
}

/**
 * Parses W3C TTML / DFXP and XML timed-text subtitle documents into timed cues,
 * honoring declared `ttp:tickRate`, `ttp:frameRate`, `ttp:frameRateMultiplier`,
 * and `<body>`/`<div>` container `begin` offsets.
 */
export function parseTtml(rawText: string): readonly RawTimedCue[] {
  const normalized = rawText.replace(/^\uFEFF/u, '');
  if (
    !/<(?:[a-zA-Z_][\w.-]*:)?(?:tt|transcript|timedtext)\b/iu.test(normalized)
  )
    return [];

  const { frameRate, declared: hasDeclaredFrameRate } =
    readTtmlFrameRate(normalized);
  const tickRateMatch = /\b(?:ttp:)?tickRate\s*=\s*["'](\d+)["']/iu.exec(
    normalized,
  );
  // Per TTML2, when `ttp:tickRate` is omitted and `ttp:frameRate` is declared,
  // tick rate defaults to effective frame rate (times subFrameRate, default 1).
  let tickRate = hasDeclaredFrameRate ? frameRate : 10_000_000;
  if (tickRateMatch !== null && Number(tickRateMatch[1]) > 0) {
    tickRate = Number(tickRateMatch[1]);
  }

  const cues: RawTimedCue[] = [];
  const offsetStack: number[] = [];
  let containerOffset = 0;
  const state: { activeCue: ActiveTtmlCue | null } = { activeCue: null };

  const appendText = (chunk: string, decode: boolean): void => {
    if (state.activeCue === null || chunk === '') return;
    state.activeCue.parts.push(decode ? decodeHtmlEntities(chunk) : chunk);
  };

  const flushCue = (): void => {
    const cue = state.activeCue;
    if (cue === null) return;
    const cleaned = cue.parts.join('').replace(/\s+/gu, ' ').trim();
    if (cleaned !== '') {
      cues.push({
        start: cue.bounds.start,
        end: cue.bounds.end,
        text: cleaned,
      });
    }
    state.activeCue = null;
  };

  // Single-pass O(N) streaming scan over XML tokens so unclosed tags, CDATA,
  // or malformed attributes never backtrack or rescan forward.
  let i = 0;
  while (i < normalized.length && cues.length < MAX_PARSED_SUBTITLE_CUES) {
    const lt = normalized.indexOf('<', i);
    if (lt < 0) break;
    if (lt > i) appendText(normalized.slice(i, lt), true);
    i = lt;

    if (normalized.startsWith('<![CDATA[', i)) {
      const close = normalized.indexOf(']]>', i + 9);
      if (close < 0) break;
      appendText(normalized.slice(i + 9, close), false);
      i = close + 3;
      continue;
    }
    if (normalized.startsWith('<!--', i)) {
      const close = normalized.indexOf('-->', i + 4);
      if (close < 0) break;
      i = close + 3;
      continue;
    }
    if (normalized.startsWith('<?', i)) {
      const close = normalized.indexOf('?>', i + 2);
      if (close < 0) break;
      i = close + 2;
      continue;
    }
    if (normalized.startsWith('<!', i)) {
      const close = normalized.indexOf('>', i + 2);
      if (close < 0) break;
      i = close + 1;
      continue;
    }

    let cursor = i + 1;
    const isClose = normalized.charCodeAt(cursor) === 0x2f;
    if (isClose) cursor += 1;
    if (
      cursor >= normalized.length ||
      !isXmlNameStart(normalized.charCodeAt(cursor))
    ) {
      appendText('<', false);
      i += 1;
      continue;
    }

    const nameStart = cursor;
    cursor += 1;
    while (
      cursor < normalized.length &&
      isXmlNameChar(normalized.charCodeAt(cursor))
    )
      cursor += 1;
    const afterName = normalized.charCodeAt(cursor);
    if (
      cursor < normalized.length &&
      !isAsciiSpace(afterName) &&
      afterName !== 0x2f &&
      afterName !== 0x3e
    ) {
      appendText('<', false);
      i += 1;
      continue;
    }

    const gtIndex = scanXmlTagEnd(normalized, cursor);
    if (gtIndex < 0) break;
    const localName = extractXmlLocalName(normalized.slice(nameStart, cursor));
    const { rawAttrs, isSelfClosing } = trimTagAttrs(
      normalized,
      cursor,
      gtIndex,
      isClose,
    );
    i = gtIndex + 1;

    if (localName === 'body' || localName === 'div') {
      state.activeCue = null;
      if (isClose) {
        containerOffset -= offsetStack.pop() ?? 0;
      } else if (!isSelfClosing) {
        const beginAttr = readXmlAttributes(rawAttrs).get('begin');
        const delta =
          beginAttr === undefined
            ? 0
            : (parseTtmlTime(beginAttr, tickRate, frameRate) ?? 0);
        offsetStack.push(delta);
        containerOffset += delta;
      }
      continue;
    }

    if (localName === 'p' || localName === 'text') {
      if (isClose && state.activeCue?.tag === localName) flushCue();
      if (isClose || isSelfClosing) continue;
      const bounds = resolveTtmlCueBounds(
        readXmlAttributes(rawAttrs),
        tickRate,
        frameRate,
        containerOffset,
      );
      if (bounds !== null)
        state.activeCue = { tag: localName, bounds, parts: [] };
      else if (state.activeCue?.tag === localName) state.activeCue = null;
      continue;
    }

    if (localName === 'br' && !isClose) appendText(' ', false);
  }
  return cues;
}

function parseHlsAttributeList(raw: string): ReadonlyMap<string, string> {
  const attrs = new Map<string, string>();
  let i = 0;
  while (i < raw.length) {
    while (
      i < raw.length &&
      (raw[i] === ',' || raw[i] === ' ' || raw[i] === '\t')
    )
      i += 1;
    const keyStart = i;
    while (i < raw.length && raw[i] !== '=' && raw[i] !== ',') i += 1;
    if (i >= raw.length || raw[i] !== '=') break;
    const key = raw.slice(keyStart, i).trim().toUpperCase();
    i += 1;
    let value: string;
    if (raw[i] === '"') {
      i += 1;
      const valStart = i;
      while (i < raw.length && raw[i] !== '"') i += 1;
      value = raw.slice(valStart, i);
      if (raw[i] === '"') i += 1;
    } else {
      const valStart = i;
      while (i < raw.length && raw[i] !== ',') i += 1;
      value = raw.slice(valStart, i).trim();
    }
    if (key !== '') attrs.set(key, value);
  }
  return attrs;
}

/**
 * Returns true if the text is an HLS multivariant (master) playlist.
 */
export function isHlsMasterPlaylist(rawText: string): boolean {
  const normalized = rawText.replace(/^\uFEFF/u, '').trimStart();
  if (!normalized.startsWith('#EXTM3U')) return false;
  return (
    normalized.includes('#EXT-X-STREAM-INF:') ||
    normalized.includes('#EXT-X-MEDIA:')
  );
}

function hasExtM3uHeader(lines: readonly string[]): boolean {
  return (
    lines
      .find((line) => line.trim() !== '')
      ?.trim()
      .startsWith('#EXTM3U') === true
  );
}

/**
 * Extracts `TYPE=SUBTITLES` tracks from an HLS multivariant (master) playlist.
 */
export function parseHlsMasterSubtitleTracks(
  rawText: string,
  baseUrl: string,
): readonly HlsSubtitleTrack[] {
  const lines = normalizeLines(rawText);
  if (!hasExtM3uHeader(lines)) return [];

  const tracks: HlsSubtitleTrack[] = [];
  const seenUrls = new Set<string>();
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('#EXT-X-MEDIA:')) continue;
    const attrs = parseHlsAttributeList(line.slice('#EXT-X-MEDIA:'.length));
    if (attrs.get('TYPE')?.toUpperCase() !== 'SUBTITLES') continue;
    const uri = attrs.get('URI');
    if (uri === undefined || uri === '') continue;
    const resolved = resolvePlaylistUrl(uri, baseUrl);
    if (resolved === null || seenUrls.has(resolved)) continue;
    seenUrls.add(resolved);
    tracks.push({
      url: resolved,
      label: attrs.get('NAME') ?? '',
      language: attrs.get('LANGUAGE') ?? '',
      isDefault: attrs.get('DEFAULT')?.toUpperCase() === 'YES',
      isForced: attrs.get('FORCED')?.toUpperCase() === 'YES',
    });
  }
  return tracks;
}

/**
 * Parses an HLS media playlist into timed subtitle segments, rejecting obvious
 * binary audio/video segment playlists and reporting encryption.
 */
export function parseHlsMediaPlaylist(
  rawText: string,
  baseUrl: string,
): HlsMediaPlaylistResult {
  const lines = normalizeLines(rawText);
  if (!hasExtM3uHeader(lines)) {
    return { segments: [], encrypted: false };
  }

  const segments: HlsMediaSegment[] = [];
  let cursor = 0;
  let pendingDuration: number | null = null;
  let hasSkippedSegments = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === '') continue;
    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseHlsAttributeList(line.slice('#EXT-X-KEY:'.length));
      const method = attrs.get('METHOD')?.toUpperCase() ?? 'NONE';
      if (method !== 'NONE') {
        return { segments: [], encrypted: true };
      }
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const comma = line.indexOf(',');
      const durStr =
        comma === -1
          ? line.slice('#EXTINF:'.length)
          : line.slice('#EXTINF:'.length, comma);
      const dur = Number(durStr.trim());
      pendingDuration = Number.isFinite(dur) && dur >= 0 ? dur : 0;
      continue;
    }
    if (line.startsWith('#')) continue;

    if (pendingDuration === null) continue;
    const resolved = resolvePlaylistUrl(line, baseUrl);
    const dur = pendingDuration;
    pendingDuration = null;
    if (resolved === null) {
      cursor += dur;
      hasSkippedSegments = true;
      continue;
    }

    const parsed = URL.parse(resolved);
    if (parsed !== null && BINARY_SEGMENT_EXTENSION.test(parsed.pathname)) {
      return { segments: [], encrypted: false };
    }
    segments.push({
      url: resolved,
      start: cursor,
      end: cursor + dur,
    });
    cursor += dur;
  }

  return {
    segments,
    encrypted: false,
    ...(hasSkippedSegments ? { hasSkippedSegments: true } : {}),
  };
}

/**
 * Selects HLS subtitle segments overlapping `[start, end]` (with 1s padding
 * for boundary cues), bounded to `maxSegments`.
 */
export function selectHlsSubtitleSegments(
  segments: readonly HlsMediaSegment[],
  start: number | undefined,
  end: number | undefined,
  maxSegments: number,
): {
  readonly selected: readonly HlsMediaSegment[];
  readonly truncated: boolean;
} {
  const filtered =
    start === undefined && end === undefined
      ? segments
      : segments.filter((seg) => {
          if (start !== undefined && seg.end + 1 < start) return false;
          if (end !== undefined && seg.start - 1 > end) return false;
          return true;
        });
  if (filtered.length <= maxSegments) {
    return { selected: filtered, truncated: false };
  }
  return {
    selected: filtered.slice(0, maxSegments),
    truncated: true,
  };
}

/**
 * Sorts timed cues chronologically and removes exact duplicate cues that
 * frequently repeat across adjacent HLS subtitle segment boundaries.
 */
export function dedupeSortedCues(
  cues: readonly RawTimedCue[],
): readonly RawTimedCue[] {
  const sorted = cues.toSorted(
    (a, b) =>
      a.start - b.start || a.end - b.end || a.text.localeCompare(b.text),
  );
  const out: RawTimedCue[] = [];
  for (const cue of sorted) {
    const prev = out[out.length - 1];
    if (
      prev !== undefined &&
      Math.abs(prev.start - cue.start) < 0.001 &&
      Math.abs(prev.end - cue.end) < 0.001 &&
      prev.text === cue.text
    ) {
      continue;
    }
    out.push(cue);
  }
  return out;
}

/**
 * Parses a fetched subtitle document (WebVTT, SRT, or TTML/XML) using format
 * hints and content sniffing.
 */
export function parseSubtitlePayload(
  rawText: string,
  hint: 'vtt' | 'srt' | 'ttml' | null,
  contentType = '',
  vttTimestampOffset = 0,
): readonly RawTimedCue[] {
  const mime = normalizedMime(contentType);
  if (mime !== '' && BLOCKED_CONTENT_TYPES.test(mime)) return [];

  const trimmed = rawText.replace(/^\uFEFF/u, '').trimStart();
  if (/^WEBVTT(?:$|[ \t\r\n])/u.test(trimmed)) {
    return parseVttOrSrt(rawText, 'vtt', vttTimestampOffset);
  }
  if (trimmed.startsWith('<')) {
    return parseTtml(rawText);
  }
  if (
    hint === 'srt' ||
    mime === 'application/x-subrip' ||
    mime === 'text/srt'
  ) {
    return parseVttOrSrt(rawText, 'srt');
  }
  if (hint === 'ttml') return parseTtml(rawText);
  return [];
}

/**
 * Best-effort heuristic inferring a compact label and optional BCP-47-like
 * language hint from a direct subtitle file URL (filename suffix or
 * `lang`/`language` query parameters).
 */
export function inferTrackMetaFromUrl(url: string): {
  readonly label: string;
  readonly language: string;
} {
  const parsed = URL.parse(url);
  if (parsed === null) return { label: '', language: '' };
  const segments = parsed.pathname.split('/').filter((s) => s !== '');
  const filename = segments[segments.length - 1] ?? '';
  let decoded = filename;
  try {
    decoded = decodeURIComponent(filename);
  } catch {
    // Keep raw filename if percent-encoding is malformed.
  }
  const langMatch =
    /(?:^|[._-])([a-z]{2}(?:-[a-zA-Z]{2,4})?)\.(?:vtt|webvtt|srt|ttml|dfxp|ttml2|m3u8)$/iu.exec(
      decoded,
    );
  const queryLang =
    parsed.searchParams.get('lang') ?? parsed.searchParams.get('language');
  const language =
    langMatch?.[1] ??
    (queryLang !== null && /^[a-z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$/u.test(queryLang)
      ? queryLang
      : '');
  return {
    label: decoded.slice(0, 256),
    language: language.slice(0, 256),
  };
}

/**
 * Best-effort parser for a WebVTT `#xywh` sprite thumbnail cue or standalone
 * image-URL thumbnail cue.
 */
export function parseThumbnailCue(
  cue: RawTimedCue,
  baseUrl: string,
): ParsedThumbnailCue | null {
  const raw = cue.text.trim();
  if (raw === '') return null;
  const hashIdx = raw.indexOf('#');
  const pathPart = hashIdx === -1 ? raw : raw.slice(0, hashIdx);
  const fragment = hashIdx === -1 ? '' : raw.slice(hashIdx + 1);
  const base = URL.parse(baseUrl);
  const resolved = URL.parse(pathPart, baseUrl);
  if (
    resolved === null ||
    (resolved.protocol !== 'http:' && resolved.protocol !== 'https:')
  )
    return null;
  if (resolved.protocol === 'http:' && base?.protocol !== 'http:') return null;
  const xywh = /(?:^|&)xywh=(\d+),(\d+),(\d+),(\d+)(?:&|$)/u.exec(fragment);
  if (xywh !== null) {
    const sx = Number(xywh[1]);
    const sy = Number(xywh[2]);
    const sw = Number(xywh[3]);
    const sh = Number(xywh[4]);
    if (sw <= 0 || sh <= 0) return null;
    return {
      start: cue.start,
      end: cue.end,
      imageUrl: resolved.href,
      sx,
      sy,
      sw,
      sh,
      hasRect: true,
    };
  }
  if (!/\.(?:jpe?g|png|webp|avif)(?:\?|$)/iu.test(resolved.pathname))
    return null;
  return {
    start: cue.start,
    end: cue.end,
    imageUrl: resolved.href,
    sx: 0,
    sy: 0,
    sw: 0,
    sh: 0,
    hasRect: false,
  };
}

/**
 * Picks the thumbnail cue covering `seconds` using half-open `[start, end)`
 * intervals, allowing the final cue's closed `end` boundary.
 */
export function pickThumbnailCue(
  cues: readonly ParsedThumbnailCue[],
  seconds: number,
): ParsedThumbnailCue | null {
  for (const cue of cues) {
    if (seconds >= cue.start && seconds < cue.end) return cue;
  }
  const last = cues[cues.length - 1];
  if (last !== undefined && seconds >= last.start && seconds <= last.end) {
    return last;
  }
  return null;
}

/**
 * Best-effort check for whether a WebVTT file is a storyboard/thumbnail cue
 * track rather than spoken captions (at least half of the first 12 cues parse
 * as thumbnail cues).
 */
export function isMostlyThumbnailVtt(
  cues: readonly RawTimedCue[],
  baseUrl: string,
): boolean {
  if (cues.length === 0) return false;
  const sample = cues.slice(0, 12);
  let thumbCount = 0;
  for (const cue of sample) {
    if (parseThumbnailCue(cue, baseUrl) !== null) thumbCount += 1;
  }
  return thumbCount * 2 >= sample.length;
}
