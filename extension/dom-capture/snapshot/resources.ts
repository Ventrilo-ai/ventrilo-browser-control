// Fetching and encoding the snapshot's resources. The page fetches first, from
// its own cache and with its own credentials; a resource it cannot read (CORS)
// or that is slow comes from the service worker, which fetches anonymously for
// the capture its nonce names. Fetched resources are kept per document, so a
// later snapshot of the same page reuses them.

import {
  snapshotResourceRequestSchema,
  snapshotResourceResponseSchema,
} from '../messages.ts';
import {
  FALLBACK_AFTER_MS,
  FONT_WAIT_MS,
  MAX_RESOURCE_BYTES,
  RESOURCE_CACHE_BYTES,
  RESOURCE_WAIT_MS,
  cacheEvictions,
  compactionScale,
  decodeDataURL,
  isCrossOriginPrivateBlocked,
  isFontURL,
  isSameTupleOrigin,
  plainMimeType,
  readCapped,
  withPublicAddressSpace,
  type Size,
} from './resource-rules.ts';

interface CachedResource {
  readonly blob: Blob;
  readonly finalUrl: URL | null;
}

// The document's fetched resources, by canonical URL. The bundle is evaluated
// once per build in each document's isolated world, so this lives as long as
// that installation; retiring the build drops it. Module state, not a window
// property, so page markup cannot clobber it with a named element.
const cache = new Map<string, CachedResource>();

// The bytes, or why there are none: "deadline" when the snapshot's deadline
// (or this resource's own wait) ended first, "too-large" past the
// single-resource limit, null when neither the page nor the service worker
// could read it, or the document's own policy refused to load it.
export type Fetched = Blob | 'deadline' | 'too-large' | null;

export interface FetchContext {
  // Date.now() cutoff for starting resource reads and accepting their results.
  readonly deadline: number;
  readonly nonce: string;
  // Whether the document's own policy is known to have refused this URL. The
  // reads here are not bound by that policy, so such a URL is requested
  // neither by the page's fetch nor by the service worker's.
  readonly refused: (url: string) => boolean;
  // Whether the user's Blocked Sites exclusions forbid fetching this HTTP(S) URL.
  readonly excluded: (url: string) => Promise<boolean>;
  // Captured document origin (e.g. window.origin); opaque/missing fails closed as public.
  readonly documentOrigin?: string;
}

function currentDocumentOrigin(context: FetchContext): string {
  if (context.documentOrigin !== undefined) return context.documentOrigin;
  return typeof window !== 'undefined' ? window.origin : 'null';
}

/**
 * The resource at an absolute URL (http, https, blob or data), refused as
 * "too-large" past `limit` bytes and not requested at all when the document's
 * policy or Blocked Sites refused to load it. A font waits at most FONT_WAIT_MS
 * and any other resource RESOURCE_WAIT_MS, both within the snapshot's deadline;
 * past that deadline the resource is unavailable, including a late decode.
 */
export async function fetchResource(
  url: string,
  context: FetchContext,
  limit: number = MAX_RESOURCE_BYTES,
): Promise<Fetched> {
  if (Date.now() >= context.deadline) return 'deadline';
  const parsed = URL.parse(url);
  if (parsed === null) return null;
  const canonicalUrl = parsed.href;
  const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
  const docOrigin = currentDocumentOrigin(context);
  // Before the cache: an earlier capture may have read what is refused or excluded now.
  if (
    context.refused(canonicalUrl) ||
    (canonicalUrl !== url && context.refused(url))
  )
    return null;
  const until = Math.min(
    context.deadline,
    Date.now() + (isFontURL(canonicalUrl) ? FONT_WAIT_MS : RESOURCE_WAIT_MS),
  );
  if (isHttp) {
    if (isCrossOriginPrivateBlocked(parsed, docOrigin)) return null;
    const isExcluded = await withDeadline(
      context.excluded(canonicalUrl),
      until,
    );
    if (isExcluded === 'deadline') return 'deadline';
    if (isExcluded) return null;
  }
  const cached = cache.get(canonicalUrl);
  if (cached !== undefined) {
    if (cached.finalUrl !== null && cached.finalUrl.href !== canonicalUrl) {
      if (
        context.refused(cached.finalUrl.href) ||
        isCrossOriginPrivateBlocked(cached.finalUrl, docOrigin)
      )
        return null;
      const finalExcluded = await withDeadline(
        context.excluded(cached.finalUrl.href),
        until,
      );
      if (finalExcluded === 'deadline') return 'deadline';
      if (finalExcluded) return null;
    }
    return cached.blob;
  }
  const result = await withDeadline(
    fetchUncached(parsed, { ...context, deadline: until }, limit, docOrigin),
    until,
  );
  if (result === 'deadline' || result === 'too-large' || result === null)
    return result;
  if (parsed.protocol !== 'data:') {
    cache.set(canonicalUrl, result);
    const sizes = new Map(
      Array.from(cache, ([key, entry]) => [key, entry.blob.size] as const),
    );
    for (const key of cacheEvictions(sizes, RESOURCE_CACHE_BYTES))
      cache.delete(key);
  }
  return result.blob;
}

// A recovered stylesheet becomes usable once its text has been read.
export type SheetText = { readonly text: string } | 'deadline' | null;

export async function fetchStylesheetText(
  href: string,
  context: FetchContext,
): Promise<SheetText> {
  const fetched = await fetchResource(href, context);
  if (fetched === 'deadline' || Date.now() >= context.deadline)
    return 'deadline';
  if (!(fetched instanceof Blob)) return null;
  try {
    return await withDeadline(
      fetched.text().then((text) => ({ text })),
      context.deadline,
    );
  } catch {
    // A blob that cannot be read leaves one sheet missing.
    return null;
  }
}

type UncachedFetched = CachedResource | 'deadline' | 'too-large' | null;
type PageFetchResult = CachedResource | 'too-large' | 'blocked' | null;

async function fetchUncached(
  parsed: URL,
  context: FetchContext,
  limit: number,
  docOrigin: string,
): Promise<UncachedFetched> {
  const remaining = context.deadline - Date.now();
  if (remaining <= 0) return 'deadline';
  if (parsed.protocol === 'data:') {
    const decoded = decodeDataURL(parsed.href, limit);
    if (decoded === null || decoded === 'too-large') return decoded;
    if (Date.now() >= context.deadline) return 'deadline';
    return {
      blob: new Blob([decoded.bytes], { type: decoded.mimeType }),
      finalUrl: null,
    };
  }
  const signal = AbortSignal.timeout(remaining);
  const page = pageFetch(parsed, signal, limit, context, docOrigin);
  // Only an HTTP(S) URL can be read by the service worker.
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const result = await page;
    if (result === 'blocked') return null;
    if (result !== null) return result;
    return signal.aborted ? 'deadline' : null;
  }
  const first = await Promise.race([
    page,
    delay<'slow'>(FALLBACK_AFTER_MS, 'slow'),
  ]);
  if (first !== 'slow') {
    if (first === 'blocked') return null;
    if (first !== null) return first;
    if (signal.aborted) return 'deadline';
    return await withDeadline(
      workerFetch(parsed.href, context),
      context.deadline,
    );
  }
  const fallback = workerFetch(parsed.href, context);
  return await withDeadline(
    Promise.race([
      pageThenWorker(page, fallback),
      workerThenPage(page, fallback),
    ]),
    context.deadline,
  );
}

async function pageThenWorker(
  page: Promise<PageFetchResult>,
  fallback: Promise<CachedResource | null>,
): Promise<CachedResource | 'too-large' | null> {
  const own = await page;
  if (own === 'blocked') return null;
  return own ?? (await fallback);
}

async function workerThenPage(
  page: Promise<PageFetchResult>,
  fallback: Promise<CachedResource | null>,
): Promise<CachedResource | null> {
  const fetched = await fallback;
  if (fetched !== null) return fetched;
  const own = await page;
  return own !== null && own !== 'too-large' && own !== 'blocked' ? own : null;
}

async function pageFetch(
  parsed: URL,
  signal: AbortSignal,
  limit: number,
  context: FetchContext,
  docOrigin: string,
): Promise<PageFetchResult> {
  const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
  const sameOrigin = isHttp && isSameTupleOrigin(parsed, docOrigin);
  // Preserve redirects and default referrer so hotlink-checked CDNs keep
  // working, restrict same-origin credentials strictly to verified same-origin
  // URLs, and pin cross-origin fetches on public documents to public addresses.
  const init = withPublicAddressSpace(
    {
      cache: 'force-cache',
      credentials: !isHttp || sameOrigin ? 'same-origin' : 'omit',
      signal,
    },
    parsed,
    docOrigin,
  );
  let response: Response;
  try {
    // force-cache reuses what the page already downloaded instead of
    // refetching it.
    response = await fetch(parsed.href, init);
  } catch {
    // A CORS refusal, network error or the deadline; the service worker may
    // still read it, and the caller tells the deadline apart.
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  let redirectedUrl: URL | null = null;
  if (isHttp && response.url !== '') {
    const finalUrl = URL.parse(response.url);
    if (
      finalUrl === null ||
      (finalUrl.protocol !== 'http:' && finalUrl.protocol !== 'https:') ||
      isCrossOriginPrivateBlocked(finalUrl, docOrigin) ||
      (finalUrl.href !== parsed.href &&
        (context.refused(finalUrl.href) ||
          (await context.excluded(finalUrl.href))))
    ) {
      await response.body?.cancel();
      return 'blocked';
    }
    if (finalUrl.href !== parsed.href) redirectedUrl = finalUrl;
  }
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > limit) {
    await response.body?.cancel();
    return 'too-large';
  }
  let bytes: Uint8Array<ArrayBuffer> | 'too-large';
  try {
    bytes = await readCapped(response.body, limit);
  } catch {
    // The body failed or was aborted mid-transfer.
    return null;
  }
  if (bytes === 'too-large') return 'too-large';
  return {
    blob: new Blob([bytes], {
      type: response.headers.get('content-type') ?? '',
    }),
    finalUrl: redirectedUrl,
  };
}

// The service worker stops waiting and fetching at the requester's deadline.
async function workerFetch(
  url: string,
  context: FetchContext,
): Promise<CachedResource | null> {
  const request = snapshotResourceRequestSchema.safeParse({
    type: 'snapshot-resource',
    nonce: context.nonce,
    url,
    deadline: context.deadline,
  });
  if (!request.success) return null;
  let reply: unknown;
  try {
    reply = await chrome.runtime.sendMessage<typeof request.data, unknown>(
      request.data,
    );
  } catch {
    // No listener or a closed channel: the service worker did not read it.
    return null;
  }
  const response = snapshotResourceResponseSchema.safeParse(reply);
  if (!response.success || !response.data.ok) return null;
  const parsedFinal =
    response.data.finalUrl !== undefined
      ? URL.parse(response.data.finalUrl)
      : null;
  const finalUrl =
    parsedFinal !== null && parsedFinal.href !== url ? parsedFinal : null;
  if (
    finalUrl !== null &&
    (context.refused(finalUrl.href) ||
      isCrossOriginPrivateBlocked(finalUrl, currentDocumentOrigin(context)))
  )
    return null;
  const blob = base64Blob(response.data.base64, response.data.mimeType);
  if (blob === null) return null;
  return { blob, finalUrl };
}

function base64Blob(base64: string, mimeType: string): Blob | null {
  // The service worker reads at most MAX_RESOURCE_BYTES; a longer answer is
  // not one of its own.
  const decoded = decodeDataURL(
    `data:${plainMimeType(mimeType)};base64,${base64}`,
    MAX_RESOURCE_BYTES,
  );
  return decoded === null || decoded === 'too-large'
    ? null
    : new Blob([decoded.bytes], { type: decoded.mimeType });
}

function delay<T>(ms: number, value: T): Promise<T> {
  return new Promise((resolve) => {
    setTimeout(() => {
      resolve(value);
    }, ms);
  });
}

async function withDeadline<T>(
  work: Promise<T>,
  deadline: number,
): Promise<T | 'deadline'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'deadline'>((resolve) => {
    timer = setTimeout(
      () => {
        resolve('deadline');
      },
      Math.max(0, deadline - Date.now()),
    );
  });
  try {
    const result = await Promise.race([work, expired]);
    // Synchronous work and promise callbacks can finish before the timer runs.
    return Date.now() < deadline ? result : 'deadline';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A smaller WebP of a large raster image shown much smaller than its natural
 * size, or the original. `shown` is the largest device-pixel box an <img>
 * shows it in; without one the image keeps its size. GIFs may animate and SVGs
 * are resolution-independent, so only AVIF, JPEG, PNG and WebP are re-encoded.
 */
export async function compactImage(
  blob: Blob,
  shown: Size | null,
): Promise<Blob> {
  if (!/^image\/(?:avif|jpeg|png|webp)$/u.test(blob.type)) return blob;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    // Bytes this document cannot decode are inlined as fetched; the image
    // renders as it did live, or not at all as it did live.
    return blob;
  }
  try {
    const scale = compactionScale(bitmap, shown);
    if (scale === null) return blob;
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(bitmap.width * scale)),
      Math.max(1, Math.round(bitmap.height * scale)),
    );
    const context = canvas.getContext('2d');
    if (context === null) return blob;
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const smaller = await canvas.convertToBlob({
      quality: 0.85,
      type: 'image/webp',
    });
    return smaller.size < blob.size ? smaller : blob;
  } finally {
    bitmap.close();
  }
}

/**
 * An image too large to inline as fetched, drawn once at the shown
 * device-pixel box (its first frame, for an animation), or null when it cannot
 * be decoded.
 */
export async function redrawAtShownSize(
  blob: Blob,
  shown: Size | null,
): Promise<Blob | null> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    return null;
  }
  try {
    const scale =
      shown === null
        ? 1
        : Math.min(
            1,
            Math.max(shown.width / bitmap.width, shown.height / bitmap.height),
          );
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(bitmap.width * scale)),
      Math.max(1, Math.round(bitmap.height * scale)),
    );
    const context = canvas.getContext('2d');
    if (context === null) return null;
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await canvas.convertToBlob({ quality: 0.85, type: 'image/webp' });
  } finally {
    bitmap.close();
  }
}

/** The blob's bytes as base64. */
export async function blobBase64(blob: Blob): Promise<string> {
  const dataURL = await blobDataURL(blob);
  return dataURL.slice(dataURL.indexOf(',') + 1);
}

/** The blob as a data: URL of its own type. */
export function blobDataURL(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('The resource reader returned no data: URL.'));
    };
    reader.onerror = () => {
      reject(
        new Error('The resource could not be read.', { cause: reader.error }),
      );
    };
    reader.readAsDataURL(blob);
  });
}
