// What a document asked the network for, and what its own Content Security
// Policy refused. The snapshot's fetches, made in the extension's isolated
// world and service worker, are not bound by the page's policy, and a style
// can name alternatives of which the page loads one. `load-recorder.ts` keeps
// both facts from the document's start: Chrome reports a request as a resource
// timing entry, whether it loaded, failed or was refused, and each refusal as
// a trusted `securitypolicyviolation` event. The snapshot reads no refused URL
// and, where a style offers alternatives, lets the page's requests say which
// it took. A URL with no entry proves nothing: Chrome lists no request made
// for a cross-origin style sheet it loaded without CORS, and none before a
// request ends.

import {
  classifySubtitleResource,
  hasSubtitleResourceHint,
  type ObservedSubtitleResource,
} from './video-subtitles.ts';

// Distinct requested URLs one document's record holds, and their characters.
// Past either bound later ones are not kept.
export const MAX_REQUESTED_URLS = 8192;
export const MAX_LOAD_RECORD_CHARACTERS = 1_000_000;
export const MAX_SUBTITLE_RESOURCES = 64;
export const MAX_SUBTITLE_RESOURCE_CHARACTERS = 128_000;

// Refusals are kept as a Bloom filter: a block of REFUSAL_BITS bits, of which
// each refused URL sets REFUSAL_HASHES. A set bit is never cleared, so a URL
// once refused answers as refused however many refusals follow, and a page
// that has loads refused in any number cannot make the record forget one. The
// cost is the other way: a URL never refused answers as refused when other
// refusals happen to have set all of its bits, and the snapshot then reports a
// resource missing that it could have read. After 200,000 refusals that is
// under one such URL in a hundred (0.65%); after the few thousand a long-lived
// page collects, under one in a million million. Past 200,000 it grows until
// every URL answers as refused.
export const REFUSAL_BITS = 2 ** 21;
const REFUSAL_HASHES = 7;

/**
 * One document's refusals. How a URL's bits are derived is part of this shape:
 * a build that derives them another way gives the record another shape, so
 * that it does not read an earlier recorder's bits as its own.
 */
export interface Refusals {
  // Where a URL's two hashes start, random for each record: which bits a URL
  // sets cannot be worked out ahead, so none can be chosen to set another's.
  readonly seeds: Uint32Array;
  readonly bits: Uint32Array;
}

// Requests scripts make in any number, which the snapshot never reads; its own
// page-side reads are fetches too.
const SCRIPT_REQUESTS: ReadonlySet<string> = new Set([
  'beacon',
  'fetch',
  'xmlhttprequest',
]);

// The directive those script requests are refused under. Every other refusal
// is kept: a request refused as a script or a video still has an entry, and
// its URL must not then pass for one the page loaded.
const SCRIPT_REQUEST_DIRECTIVE = 'connect-src';

/**
 * One document's loads. URLs are kept as `recordedURL` writes them. A recorder
 * of an earlier build keeps recording across an extension update, so this
 * shape is read back as unknown.
 */
export interface DocumentLoads {
  readonly requested: Set<string>;
  requestedCharacters: number;
  // Whether a request came that the bounds had no room for.
  requestedFull: boolean;
  // Allocated at the document's first refusal.
  refused: Refusals | null;
  // Holds entries Chrome has not delivered yet.
  readonly observer: PerformanceObserver;
  // Separate Bloom filter for enforced `connect-src` refusals so isolated-world
  // fetch readers (`video.ts`) honor page `connect-src` without polluting
  // snapshot's element-load `refused` set. Optional so records created by an
  // earlier build remain distinguishable (`connectRefusedReady !== true`).
  connectRefused?: Refusals | null;
  readonly connectRefusedReady?: true;
  // Bounded record of subtitle and HLS manifest URLs (including fetch/XHR)
  // observed across the document's lifetime, independent of the 250-entry
  // PerformanceResourceTiming buffer and clearResourceTimings(). Optional so
  // records created by an earlier build stay readable.
  readonly subtitleResources?: Map<string, string>;
  subtitleResourceCharacters?: number;
}

export interface FrameIdentityMessage {
  readonly captureId: string;
  readonly nonce: string;
  readonly source: MessageEventSource | null;
  readonly event?: MessageEvent<unknown>;
}

export interface FrameIdentityBridge {
  readonly subscribe: (
    handler: (message: FrameIdentityMessage) => void,
  ) => () => void;
}

declare global {
  interface Window {
    ventriloDocumentLoads?: DocumentLoads;
    ventriloFrameIdentityBridge?: FrameIdentityBridge;
  }
}

// An HTTP(S) URL without fragment or credentials, as Chrome reports a blocked
// URL. Null for anything else.
function plainURL(url: string): URL | null {
  const parsed = URL.parse(url);
  if (parsed === null || !/^https?:$/u.test(parsed.protocol)) return null;
  parsed.hash = '';
  parsed.username = '';
  parsed.password = '';
  return parsed;
}

/** An HTTP(S) URL as the record keys a request; null for anything else. */
export function recordedURL(url: string): string | null {
  return plainURL(url)?.href ?? null;
}

// An HTTP(S) URL as the record keys a refusal: without its query as well. A
// policy matches a URL by scheme, host, port and path, never by query, so what
// it refuses under one query it refuses under any. Addresses that differ only
// there, as a beacon's do, are then one refusal to the record, not thousands.
function refusalKey(url: string): string | null {
  const parsed = plainURL(url);
  if (parsed === null) return null;
  parsed.search = '';
  return parsed.href;
}

// A 32-bit hash's bits spread over all of it (MurmurHash3's finalizer).
function spread(hash: number): number {
  let mixed = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  mixed = Math.imul(mixed ^ (mixed >>> 13), 0xc2b2ae35);
  return (mixed ^ (mixed >>> 16)) >>> 0;
}

// The bits a refusal key sets: REFUSAL_HASHES positions stepped from two
// hashes of the key (FNV-1a's walk from each seed, with two multipliers). An
// odd step visits a different bit every time.
function refusalBits(seeds: Uint32Array, key: string): number[] {
  let first = seeds[0] ?? 0;
  let second = seeds[1] ?? 0;
  for (let index = 0; index < key.length; index += 1) {
    const unit = key.charCodeAt(index);
    first = Math.imul(first ^ unit, 0x01000193);
    second = Math.imul(second ^ unit, 0x5bd1e995);
  }
  const start = spread(first);
  const step = spread(second) | 1;
  return Array.from(
    { length: REFUSAL_HASHES },
    (_, index) => ((start + Math.imul(index, step)) >>> 0) % REFUSAL_BITS,
  );
}

function bitIsSet(bits: Uint32Array, position: number): boolean {
  return ((bits[position >>> 5] ?? 0) & (1 << (position & 31))) !== 0;
}

function entryContentType(entry: { readonly contentType?: unknown }): string {
  return typeof entry.contentType === 'string' ? entry.contentType : '';
}

function normalizedSubtitleUrl(
  url: string,
  contentType: string,
): string | null {
  if (!hasSubtitleResourceHint(url, contentType)) return null;
  const normalized = recordedURL(url);
  if (normalized === null) return null;
  return classifySubtitleResource(normalized, contentType) === null
    ? null
    : normalized;
}

function recordBoundedSubtitleEntry(
  map: Map<string, string>,
  totalChars: number,
  normalized: string,
  contentType: string,
): number {
  const existing = map.get(normalized);
  if (existing !== undefined) {
    if (existing === '' && contentType !== '') {
      map.set(normalized, contentType.slice(0, 128));
    }
    return totalChars;
  }
  if (
    map.size >= MAX_SUBTITLE_RESOURCES ||
    totalChars + normalized.length > MAX_SUBTITLE_RESOURCE_CHARACTERS
  )
    return totalChars;
  map.set(normalized, contentType.slice(0, 128));
  return totalChars + normalized.length;
}

function noteSubtitleResource(
  loads: Pick<
    DocumentLoads,
    'subtitleResources' | 'subtitleResourceCharacters'
  >,
  url: string,
  contentType: string,
): string | null {
  const map = loads.subtitleResources;
  if (map === undefined) return null;
  const normalized = normalizedSubtitleUrl(url, contentType);
  if (normalized === null) return null;
  loads.subtitleResourceCharacters = recordBoundedSubtitleEntry(
    map,
    loads.subtitleResourceCharacters ?? 0,
    normalized,
    contentType,
  );
  return normalized;
}

/** Keeps the URLs the document requested, by its resource timing entries. */
export function noteRequests(
  loads: Pick<
    DocumentLoads,
    | 'requested'
    | 'requestedCharacters'
    | 'requestedFull'
    | 'subtitleResources'
    | 'subtitleResourceCharacters'
  >,
  entries: Iterable<{
    readonly name: string;
    readonly initiatorType: string;
    readonly contentType?: unknown;
  }>,
): void {
  for (const entry of entries) {
    const subtitleUrl = noteSubtitleResource(
      loads,
      entry.name,
      entryContentType(entry),
    );
    if (SCRIPT_REQUESTS.has(entry.initiatorType)) continue;
    const url = subtitleUrl ?? recordedURL(entry.name);
    if (url === null || loads.requested.has(url)) continue;
    if (
      loads.requested.size >= MAX_REQUESTED_URLS ||
      loads.requestedCharacters + url.length > MAX_LOAD_RECORD_CHARACTERS
    ) {
      loads.requestedFull = true;
      continue;
    }
    loads.requested.add(url);
    loads.requestedCharacters += url.length;
  }
}

function addRefusalEntry(
  current: Refusals | null,
  blocked: string,
): Refusals | null {
  // Not every blocked resource is a URL ("inline", "eval").
  const key = refusalKey(blocked);
  if (key === null) return current;
  const target = current ?? {
    seeds: crypto.getRandomValues(new Uint32Array(2)),
    bits: new Uint32Array(REFUSAL_BITS / 32),
  };
  for (const position of refusalBits(target.seeds, key)) {
    const word = position >>> 5;
    target.bits[word] = (target.bits[word] ?? 0) | (1 << (position & 31));
  }
  return target;
}

function matchesRefusal(refused: Refusals | null, key: string): boolean {
  return (
    refused !== null &&
    refusalBits(refused.seeds, key).every((position) =>
      bitIsSet(refused.bits, position),
    )
  );
}

/** Keeps a URL the document's policy refused, for as long as the record lives. */
export function noteRefusal(
  loads: Pick<DocumentLoads, 'refused'>,
  blocked: string,
): void {
  loads.refused = addRefusalEntry(loads.refused, blocked);
}

/** Keeps a URL the document's `connect-src` policy refused. */
export function noteConnectRefusal(
  loads: Pick<DocumentLoads, 'connectRefused'>,
  blocked: string,
): void {
  loads.connectRefused = addRefusalEntry(loads.connectRefused ?? null, blocked);
}

function resourceEntries(
  entries: PerformanceEntryList,
): PerformanceResourceTiming[] {
  return entries.filter((entry) => entry instanceof PerformanceResourceTiming);
}

/**
 * Records, from now on, what the window's document requests and what an
 * enforced policy refuses it. The observer also receives the requests made
 * before it and those past the page's resource timing buffer. The refusal
 * listener sits on the window's capture phase before any page script runs,
 * ahead of every listener the page can add; an event the page made itself is
 * not trusted and is ignored. `document.open()` removes every listener of the
 * window, this one included: what such a document is refused afterwards is
 * not recorded.
 */
export function recordDocumentLoads(target: Window): void {
  const loads: DocumentLoads = {
    requested: new Set(),
    requestedCharacters: 0,
    requestedFull: false,
    refused: null,
    observer: new PerformanceObserver((list) => {
      noteRequests(loads, resourceEntries(list.getEntries()));
    }),
    connectRefused: null,
    connectRefusedReady: true,
    subtitleResources: new Map(),
    subtitleResourceCharacters: 0,
  };
  loads.observer.observe({ type: 'resource', buffered: true });
  target.ventriloDocumentLoads = loads;
  target.addEventListener(
    'securitypolicyviolation',
    (event) => {
      if (!event.isTrusted || event.disposition !== 'enforce') return;
      if (event.effectiveDirective === SCRIPT_REQUEST_DIRECTIVE) {
        noteConnectRefusal(loads, event.blockedURI);
      } else {
        noteRefusal(loads, event.blockedURI);
      }
    },
    true,
  );
}

/**
 * Intercepts `ventrilo-frame-identity` postMessages on `target` in capture
 * phase at `document_start` before any page MAIN-world listener can register,
 * calling `stopImmediatePropagation()` so `(captureId, nonce)` never reaches
 * parent page scripts while forwarding the message to Capture's isolated-world
 * frame-owner binder. Messages carrying another Ventrilo extension's ID are
 * left untouched for two-extension coexistence.
 */
export function installFrameIdentityInterceptor(target: Window): void {
  const ownId =
    typeof chrome !== 'undefined' && typeof chrome.runtime.id === 'string'
      ? chrome.runtime.id
      : '';
  const subscribers = new Set<(message: FrameIdentityMessage) => void>();
  target.ventriloFrameIdentityBridge = {
    subscribe: (handler) => {
      subscribers.add(handler);
      return () => {
        subscribers.delete(handler);
      };
    },
  };
  target.addEventListener(
    'message',
    (event: MessageEvent<unknown>) => {
      if (!event.isTrusted) return;
      const data: unknown = event.data;
      if (
        typeof data !== 'object' ||
        data === null ||
        !('type' in data) ||
        data.type !== 'ventrilo-frame-identity'
      )
        return;
      const messageExtensionId =
        'extensionId' in data && typeof data.extensionId === 'string'
          ? data.extensionId
          : null;
      if (
        ownId !== '' &&
        messageExtensionId !== null &&
        messageExtensionId !== ownId
      )
        return;
      event.stopImmediatePropagation();
      if (ownId !== '' && messageExtensionId !== ownId) return;
      if (
        !('captureId' in data) ||
        typeof data.captureId !== 'string' ||
        !('nonce' in data) ||
        typeof data.nonce !== 'string' ||
        !/^[0-9a-f-]{36}$/u.test(data.nonce)
      )
        return;
      const message: FrameIdentityMessage = {
        captureId: data.captureId,
        nonce: data.nonce,
        source: event.source,
        event,
      };
      for (const subscriber of [...subscribers]) subscriber(message);
    },
    true,
  );
}

/**
 * The window's record as it stands, or undefined when its document started
 * before a recorder watched it. Only an own property counts: a named element
 * can make the same name resolve on window.
 */
export function documentLoads(target: Window): unknown {
  return Object.hasOwn(target, 'ventriloDocumentLoads')
    ? target.ventriloDocumentLoads
    : undefined;
}

/**
 * Settles once the refusals Chrome has already queued are in the record.
 * Chrome fires each `securitypolicyviolation` event from a task it queues when
 * it refuses the load, so a refusal caused in the current task is not recorded
 * while that task and its microtasks run. A task posted now runs after those
 * (measured on Chrome 155 and 158: no number of microtasks, and not
 * `scheduler.yield()`, sees the refusal; one posted task does). Page tasks run
 * meanwhile, so this follows a caller's reads of the page.
 */
export function refusalsDelivered(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

/**
 * Whether the record lists every request Chrome reported for the document:
 * not for a document with no record, nor once a request found the record
 * full. Only then does a URL's absence say the page did not request it.
 */
export function listsRequests(record: unknown): boolean {
  if (!isDocumentLoads(record)) return false;
  // Entries Chrome has queued for the observer may be the ones that fill it.
  noteRequests(record, resourceEntries(record.observer.takeRecords()));
  return !record.requestedFull;
}

// What the record shows of a URL: the page's policy refused it, the page
// requested it, or nothing.
export type LoadState = 'refused' | 'requested' | 'unlisted';

function isRefusals(refused: unknown): refused is Refusals {
  return (
    typeof refused === 'object' &&
    refused !== null &&
    'seeds' in refused &&
    refused.seeds instanceof Uint32Array &&
    refused.seeds.length === 2 &&
    'bits' in refused &&
    refused.bits instanceof Uint32Array &&
    refused.bits.length === REFUSAL_BITS / 32
  );
}

function isDocumentLoads(record: unknown): record is DocumentLoads {
  return (
    typeof record === 'object' &&
    record !== null &&
    'requested' in record &&
    record.requested instanceof Set &&
    'requestedCharacters' in record &&
    typeof record.requestedCharacters === 'number' &&
    'requestedFull' in record &&
    typeof record.requestedFull === 'boolean' &&
    'refused' in record &&
    (record.refused === null || isRefusals(record.refused)) &&
    'observer' in record &&
    record.observer instanceof PerformanceObserver
  );
}

/**
 * What the document's record shows of an absolute URL. Anything but an
 * HTTP(S) URL is unlisted, and so is every URL of a document with no record or
 * one this build cannot read. A request still in flight has no entry yet. A
 * refused URL always answers as refused; rarely, so does one that was not
 * (see REFUSAL_BITS).
 */
export function loadState(record: unknown, url: string): LoadState {
  if (!isDocumentLoads(record)) return 'unlisted';
  const recorded = recordedURL(url);
  const refusal = refusalKey(url);
  if (recorded === null || refusal === null) return 'unlisted';
  if (matchesRefusal(record.refused, refusal)) return 'refused';
  // Entries Chrome has queued for the observer but not delivered yet.
  if (!record.requested.has(recorded))
    noteRequests(record, resourceEntries(record.observer.takeRecords()));
  return record.requested.has(recorded) ? 'requested' : 'unlisted';
}

export type ConnectPolicyState = 'refused' | 'allowed' | 'untracked';

/**
 * Whether an isolated-world fetch of `url` is refused by the page's recorded
 * CSP violations (either element-load directives or `connect-src`), allowed by
 * an active recorder that tracks `connect-src`, or untracked (missing record or
 * an older pre-update recorder without `connectRefusedReady`).
 */
export function connectPolicyState(
  record: unknown,
  url: string,
): ConnectPolicyState {
  if (!isDocumentLoads(record)) return 'untracked';
  const refusal = refusalKey(url);
  if (refusal === null) return 'untracked';
  if (matchesRefusal(record.refused, refusal)) return 'refused';
  const rawConnect: unknown = Reflect.get(record, 'connectRefused');
  if (isRefusals(rawConnect) && matchesRefusal(rawConnect, refusal))
    return 'refused';
  return Reflect.get(record, 'connectRefusedReady') === true
    ? 'allowed'
    : 'untracked';
}

/**
 * Returns the bounded list of non-refused subtitle and HLS manifest URLs the
 * document requested, flushing any queued PerformanceObserver records first and
 * merging optional `PerformanceResourceTiming` fallback entries (for documents
 * recorded by an earlier build without `subtitleResources`).
 */
export function observedSubtitleResources(
  record: unknown,
  fallbackEntries?: Iterable<{
    readonly name: string;
    readonly contentType?: unknown;
  }>,
): readonly ObservedSubtitleResource[] {
  const byUrl = new Map<string, string>();
  let totalChars = 0;
  const addCandidate = (url: string, contentType: string): void => {
    const normalized = normalizedSubtitleUrl(url, contentType);
    if (normalized === null) return;
    if (connectPolicyState(record, normalized) === 'refused') return;
    totalChars = recordBoundedSubtitleEntry(
      byUrl,
      totalChars,
      normalized,
      contentType,
    );
  };
  const readRecordedSubtitles = (): ReadonlyMap<unknown, unknown> | null => {
    if (!isDocumentLoads(record)) return null;
    noteRequests(record, resourceEntries(record.observer.takeRecords()));
    const raw: unknown = Reflect.get(record, 'subtitleResources');
    return raw instanceof Map ? raw : null;
  };
  const recordedSubtitles = readRecordedSubtitles();
  if (recordedSubtitles !== null) {
    for (const [url, contentType] of recordedSubtitles.entries()) {
      if (typeof url !== 'string' || typeof contentType !== 'string') continue;
      if (connectPolicyState(record, url) === 'refused') continue;
      if (byUrl.size >= MAX_SUBTITLE_RESOURCES) break;
      if (totalChars + url.length > MAX_SUBTITLE_RESOURCE_CHARACTERS) continue;
      byUrl.set(url, contentType);
      totalChars += url.length;
    }
  }
  if (fallbackEntries !== undefined) {
    for (const entry of fallbackEntries) {
      if (
        byUrl.size >= MAX_SUBTITLE_RESOURCES ||
        totalChars >= MAX_SUBTITLE_RESOURCE_CHARACTERS
      )
        break;
      addCandidate(entry.name, entryContentType(entry));
    }
  }
  return Array.from(byUrl, ([url, contentType]) => ({ url, contentType }));
}
