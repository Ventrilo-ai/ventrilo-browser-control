// Limits and decisions for the snapshot's inlined resources. The snapshot
// travels as one document with every resource inlined as base64, so the budget
// is charged in encoded bytes and leaves room for the markup under the
// document's 50,000,000-character limit.

// A single resource larger than this is not inlined.
export const MAX_RESOURCE_BYTES = 8_000_000;
// An <img> source up to this size is read and redrawn at its shown size (a
// 10 MB animated GIF hero on theverge.com); larger ones are not read.
export const MAX_IMAGE_SOURCE_BYTES = 32_000_000;
// Base64 characters all inlined resources may add to the markup.
export const RESOURCE_BUDGET = 40_000_000;
// Bytes of fetched resources one document keeps for its later snapshots.
export const RESOURCE_CACHE_BYTES = 32_000_000;
// Fonts are cosmetic (a missing face draws fallback text and is logged), so a
// slow font server does not hold the snapshot: at most this long each.
export const FONT_WAIT_MS = 1_500;
// Any other resource waits at most this long, so one slow or never-ending
// response becomes a missing resource rather than the snapshot's deadline.
export const RESOURCE_WAIT_MS = 5_000;
// The page's own connections to a host can be saturated (fonts on bestbuy.com
// waited 10 s); after this long the extension's fetch races the page's.
export const FALLBACK_AFTER_MS = 1_000;
// Concurrent resource fetches, and concurrent lazy image probes.
export const RESOURCE_WORKERS = 12;
// Lazy images in view of a hidden document probed for their source (CSS-Tricks
// shows 23); further ones stay empty boxes.
export const MAX_LAZY_IMAGE_PROBES = 48;
// A data: URL this short is written inline as is rather than decoded.
const INLINE_DATA_URL_LENGTH = 2048;

// Canonical HTTP(S) URLs of private destinations, as declarativeNetRequest
// (RE2) filters that JavaScript evaluates the same way: IPv4 loopback, private,
// link-local, shared (100.64/10) and 0/8 addresses; IPv6 literals, localhost
// and private-use names; single-label names. Three filters, because fewer
// exceed the API's 2 KB compiled-regex limit (Chrome 157). A user-info prefix
// (user:pass@) is skipped, so it cannot hide the host. Hosts are matched
// lexically; a public fetch's declared address space covers names that resolve
// privately.
export const PRIVATE_DESTINATION_FILTERS: readonly string[] = [
  String.raw`^https?://(?:[^/@]*@)?(?:(?:127|10|0)(?:\.\d+){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d+){2}|192\.168(?:\.\d+){2}|169\.254(?:\.\d+){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d+){2})(?::\d*)?/`,
  String.raw`^https?://(?:[^/@]*@)?(?:\[|(?:[^/:@]*\.)?(?:localhost|local|internal|intranet|lan|home|corp|test|invalid|onion|home\.arpa)\.?(?::\d*)?/)`,
  String.raw`^https?://(?:[^/@]*@)?[^/:.@]+\.?(?::\d*)?/`,
];

const PRIVATE_DESTINATION_PATTERNS: readonly RegExp[] =
  PRIVATE_DESTINATION_FILTERS.map((filter) => new RegExp(filter, 'iu'));

// A fetch option (Local Network Access) that TypeScript's DOM types lack: the
// address space every connection of the request, redirect hops included, must
// be in. Chrome fails the fetch at a connection to a loopback or local address
// and at one whose address it cannot see (through a proxy), before any request
// is sent on it.
export interface PublicRequestInit extends RequestInit {
  readonly targetAddressSpace: 'public';
}

/** Whether a URL's host is a private destination covered by the block rules. */
export function isPrivateDestination(url: URL): boolean {
  return PRIVATE_DESTINATION_PATTERNS.some((pattern) => pattern.test(url.href));
}

/**
 * Whether `url` shares a non-opaque tuple origin with `documentOrigin`.
 * Rejects opaque `"null"` origins so two unrelated sandboxed or `data:`
 * contexts never compare as same-origin.
 */
export function isSameTupleOrigin(url: URL, documentOrigin: string): boolean {
  if (
    documentOrigin === '' ||
    documentOrigin === 'null' ||
    url.origin === 'null'
  )
    return false;
  const docUrl = URL.parse(documentOrigin);
  return (
    docUrl !== null && docUrl.origin !== 'null' && url.origin === docUrl.origin
  );
}

/**
 * Whether a document at `documentOrigin` is treated as a public web document
 * for cross-origin private-network guards. Opaque or non-HTTP(S) origins fail
 * closed as public so sandboxed or `about:srcdoc` frames cannot reach private
 * destinations.
 */
export function isPublicDocumentOrigin(documentOrigin: string): boolean {
  if (documentOrigin === '' || documentOrigin === 'null') return true;
  const parsed = URL.parse(documentOrigin);
  if (
    parsed === null ||
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
  )
    return true;
  return !isPrivateDestination(parsed);
}

/**
 * Whether a cross-origin HTTP(S) fetch from `documentOrigin` targets a private
 * destination while the captured document is public.
 */
export function isCrossOriginPrivateBlocked(
  url: URL,
  documentOrigin: string,
): boolean {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  return (
    isPublicDocumentOrigin(documentOrigin) &&
    !isSameTupleOrigin(url, documentOrigin) &&
    isPrivateDestination(url)
  );
}

/**
 * Pins cross-origin HTTP(S) fetches from public documents to the public address
 * space so Chrome refuses connections to loopback or local-network addresses
 * across every redirect hop.
 */
export function withPublicAddressSpace(
  init: RequestInit,
  url: URL,
  documentOrigin: string,
): RequestInit | PublicRequestInit {
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    isSameTupleOrigin(url, documentOrigin) ||
    !isPublicDocumentOrigin(documentOrigin)
  )
    return init;
  return { ...init, targetAddressSpace: 'public' };
}

/** A short data URL the writer preserves without resource substitution. */
export function inlineDataURL(url: URL): string | null {
  return url.protocol === 'data:' && url.href.length <= INLINE_DATA_URL_LENGTH
    ? url.href
    : null;
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

/**
 * A response body's bytes, read as a stream and cancelled as soon as they pass
 * `limit`, so a server that sends more (or never stops) cannot make the reader
 * hold more than `limit` bytes. A body that fails mid-transfer rejects.
 */
export async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | 'too-large'> {
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    total += read.value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return 'too-large';
    }
    chunks.push(read.value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Base64 characters `bytes` bytes take when inlined `uses` times. */
export function inlineCharge(bytes: number, uses: number): number {
  return Math.ceil(bytes / 3) * 4 * Math.max(1, uses);
}

/**
 * Whether an image is worth re-encoding before it is inlined. The image is
 * drawn locally and never stored, so bytes matter far less than the page-thread
 * time re-encoding costs (measured: up to 100 s of cumulative encoding on The
 * Verge and Vox). Only an image over a megapixel showing over four times the
 * pixels of the box it is drawn in qualifies; one whose natural or shown size
 * is unknown never does.
 */
export function worthCompacting(
  natural: Size | null,
  shown: Size | null,
): boolean {
  if (natural === null || shown === null) return false;
  const pixels = natural.width * natural.height;
  return pixels >= 1_000_000 && pixels > 4 * shown.width * shown.height;
}

/**
 * The scale a re-encoded image is drawn at: enough to cover the shown
 * device-pixel box (object-fit: cover crops), never upscaled, or null when the
 * image keeps its bytes. Without a shown size (a CSS image, whose intrinsic size
 * can position it) the image keeps its size and so its bytes. An image above
 * half its size or under a megapixel also keeps its bytes.
 */
export function compactionScale(
  natural: Size,
  shown: Size | null,
): number | null {
  const cover =
    shown === null
      ? 1
      : Math.min(
          1,
          Math.max(shown.width / natural.width, shown.height / natural.height),
        );
  const scale = cover > 0.8 ? 1 : cover;
  if (scale >= 0.5 || natural.width * natural.height < 1_000_000) return null;
  return scale;
}

/** Whether a URL names a web font file, by its extension. */
export function isFontURL(url: string): boolean {
  return /\.(?:woff2?|ttf|otf|eot)(?:[?#]|$)/iu.test(url);
}

const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/u;

/** A response type as written into a data: URL: a plain type/subtype only. */
export function plainMimeType(type: string): string {
  const plain = (type.split(';')[0] ?? '').trim().toLowerCase();
  return MIME_TYPE.test(plain) ? plain : 'application/octet-stream';
}

/** What a data: URL holds. */
export interface DataURLContent {
  readonly mimeType: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

/**
 * The bytes and type a data: URL holds, "too-large" past `limit` bytes, or
 * null when it is malformed. Decoded here rather than fetched: a page's
 * connect-src may refuse data:. The page writes the URL, so nothing is decoded
 * or allocated for a payload longer than the longest encoding of `limit` bytes
 * (base64 whitespace counts toward its length), and a shorter one is never
 * written out as more than `limit` bytes.
 */
export function decodeDataURL(
  url: string,
  limit: number,
): DataURLContent | 'too-large' | null {
  // Split at the first comma rather than matched whole: a pattern would walk
  // a payload of any length before its length could be checked.
  const comma = url.indexOf(',');
  if (!url.startsWith('data:') || comma === -1) return null;
  const header = url.slice('data:'.length, comma);
  const payload = url.slice(comma + 1);
  const semicolon = header.indexOf(';');
  const type = semicolon === -1 ? header : header.slice(0, semicolon);
  const mimeType = type === '' ? 'text/plain' : type;
  const base64 = semicolon !== -1 && header.includes(';base64', semicolon);
  // A percent-encoded byte takes at most three characters.
  const longest = base64 ? inlineCharge(limit, 1) : limit * 3;
  if (payload.length > longest) return 'too-large';
  try {
    if (!base64) {
      const text = decodeURIComponent(payload);
      // Encoded into at most `limit` bytes (a UTF-16 unit takes at most
      // three), so the encoder stops at the limit instead of passing it.
      const bytes = new Uint8Array(Math.min(text.length * 3, limit));
      const { read, written } = new TextEncoder().encodeInto(text, bytes);
      if (read < text.length) return 'too-large';
      return { mimeType, bytes: bytes.subarray(0, written) };
    }
    const binary = atob(payload);
    if (binary.length > limit) return 'too-large';
    // A loop, not Uint8Array.from with a callback per character: inline images
    // can run to megabytes.
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1)
      bytes[index] = binary.charCodeAt(index);
    return { mimeType, bytes };
  } catch {
    // Malformed percent-encoding or base64: the URL holds no readable bytes.
    return null;
  }
}

/**
 * The keys to evict, oldest first, so the cache's entries total at most
 * `limit` bytes.
 */
export function cacheEvictions(
  sizes: ReadonlyMap<string, number>,
  limit: number,
): string[] {
  let total = 0;
  for (const size of sizes.values()) total += size;
  const evicted: string[] = [];
  for (const [key, size] of sizes) {
    if (total <= limit) break;
    total -= size;
    evicted.push(key);
  }
  return evicted;
}
