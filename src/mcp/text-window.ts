import { z } from 'zod';

export const seePageMaxCharsLimit = 120_000;
const seePageMinCharsLimit = 100;
const maxSnapChars = 400;
const maxOutlineEntries = 40;
const maxOutlineHeadingChars = 120;

export const seePageTextWindowFields = {
  max_chars: z
    .int()
    .min(seePageMinCharsLimit)
    .max(seePageMaxCharsLimit)
    .optional()
    .describe(
      'Optional (text mode only). Maximum characters of page text to return (100–120000); a single protected link_ref token starting at offset is returned whole. Omit for the full extracted text up to 120,000 characters.',
    ),
  offset: z
    .int()
    .nonnegative()
    .max(seePageMaxCharsLimit)
    .optional()
    .describe(
      'Optional (text mode only). Character offset into the extracted text to start from (default 0).',
    ),
};

export interface PageTextHeading {
  readonly heading: string;
  readonly offset: number;
}

export interface PageTextWindow {
  readonly offset: number;
  readonly end_offset: number;
  readonly total_chars: number;
  readonly has_more: boolean;
  readonly next_offset: number | null;
  readonly outline?: readonly PageTextHeading[];
  readonly outline_truncated?: true;
}

export interface WindowedPageText {
  readonly text: string;
  readonly window: PageTextWindow;
}

function avoidSplitSurrogateStart(text: string, offset: number): number {
  if (offset <= 0 || offset >= text.length) return offset;
  const cur = text.charCodeAt(offset);
  const prev = text.charCodeAt(offset - 1);
  if (cur >= 0xdc00 && cur <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff)
    return offset - 1;
  return offset;
}

function avoidSplitSurrogate(text: string, start: number, end: number): number {
  if (end <= start || end >= text.length) return end;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff && end - 1 > start) return end - 1;
  return end;
}

function avoidSplitProtectedLink(
  text: string,
  start: number,
  end: number,
): number {
  const tokenStart = text.lastIndexOf('[protected link to ', end);
  if (tokenStart < start || end - tokenStart > 360) return end;
  const sep = text.indexOf('; ', tokenStart);
  const searchFrom = sep !== -1 && sep - tokenStart <= 300 ? sep : tokenStart;
  const tokenEnd = text.indexOf(']', searchFrom);
  if (tokenEnd === -1) return tokenStart > start ? tokenStart : end;
  if (tokenEnd >= end) {
    if (tokenStart > start) return tokenStart;
    if (tokenEnd - start <= 360) return tokenEnd + 1;
  }
  return end;
}

function snapEndBackward(text: string, start: number, rawEnd: number): number {
  if (rawEnd >= text.length) return text.length;
  const snapWindow = Math.min(maxSnapChars, Math.floor((rawEnd - start) / 4));
  const floor = Math.max(start + 1, rawEnd - snapWindow);
  let end = avoidSplitSurrogate(text, start, rawEnd);
  const paragraph = text.lastIndexOf('\n\n', rawEnd);
  if (paragraph >= floor) {
    end = paragraph + 2 <= rawEnd ? paragraph + 2 : paragraph;
  } else {
    const line = text.lastIndexOf('\n', rawEnd);
    if (line >= floor) {
      end = line + 1 <= rawEnd ? line + 1 : line;
    } else {
      const space = text.lastIndexOf(' ', rawEnd);
      if (space >= floor) {
        end = space + 1 <= rawEnd ? space + 1 : space;
      }
    }
  }
  return avoidSplitProtectedLink(text, start, end);
}

function clipHeading(heading: string): string {
  if (heading.length <= maxOutlineHeadingChars) return heading;
  const end = avoidSplitSurrogate(heading, 0, maxOutlineHeadingChars - 1);
  return `${heading.slice(0, end)}…`;
}

function extractOutline(text: string): {
  readonly headings: PageTextHeading[];
  readonly truncated: boolean;
} {
  const headings: PageTextHeading[] = [];
  let truncated = false;
  let fenceChar = '';
  let fenceLength = 0;
  let lineStart = 0;
  while (lineStart < text.length) {
    const lineBreak = text.indexOf('\n', lineStart);
    const lineEnd = lineBreak === -1 ? text.length : lineBreak;
    const line = text.slice(lineStart, lineEnd);
    lineStart = lineEnd + 1;
    if (fenceLength > 0) {
      const closeMatch =
        fenceChar === '`'
          ? /^ {0,3}(`{3,})\s*$/u.exec(line)?.[1]
          : /^ {0,3}(~{3,})\s*$/u.exec(line)?.[1];
      if (closeMatch !== undefined && closeMatch.length >= fenceLength) {
        fenceChar = '';
        fenceLength = 0;
      }
      continue;
    }
    const backtickOpen = /^ {0,3}(`{3,})[^`]*$/u.exec(line)?.[1];
    if (backtickOpen !== undefined) {
      fenceChar = '`';
      fenceLength = backtickOpen.length;
      continue;
    }
    const tildeOpen = /^ {0,3}(~{3,})/u.exec(line)?.[1];
    if (tildeOpen !== undefined) {
      fenceChar = '~';
      fenceLength = tildeOpen.length;
      continue;
    }
    if (!/^#{1,6} \S/u.test(line)) continue;
    if (headings.length >= maxOutlineEntries) {
      truncated = true;
      break;
    }
    headings.push({
      heading: clipHeading(line.trim()),
      offset: lineEnd - line.length,
    });
  }
  return { headings, truncated };
}

export function windowPageText(
  text: string,
  options: {
    readonly max_chars?: number | undefined;
    readonly offset?: number | undefined;
  },
): WindowedPageText {
  const totalChars = text.length;
  const start = avoidSplitSurrogateStart(
    text,
    Math.min(options.offset ?? 0, totalChars),
  );
  const limit = options.max_chars ?? seePageMaxCharsLimit;
  const rawEnd = Math.min(totalChars, start + limit);
  const end =
    start >= totalChars ? totalChars : snapEndBackward(text, start, rawEnd);
  const hasMore = end < totalChars;
  const includeOutline = start === 0 && hasMore;
  const outlineResult = includeOutline
    ? extractOutline(text)
    : { headings: [], truncated: false };
  return {
    text: text.slice(start, end),
    window: {
      offset: start,
      end_offset: end,
      total_chars: totalChars,
      has_more: hasMore,
      next_offset: hasMore ? end : null,
      ...(includeOutline ? { outline: outlineResult.headings } : {}),
      ...(outlineResult.truncated ? { outline_truncated: true } : {}),
    },
  };
}
