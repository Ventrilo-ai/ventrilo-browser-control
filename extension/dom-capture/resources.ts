import {
  snapshotResourceRequestSchema,
  urlExclusionCheckRequestSchema,
  type SnapshotResourceResponse,
  type UrlExclusionCheckResponse,
} from './messages.ts';
import {
  MAX_RESOURCE_BYTES,
  PRIVATE_DESTINATION_FILTERS,
  isPrivateDestination,
  readCapped,
  type PublicRequestInit,
} from './snapshot/resource-rules.ts';

// A page snapshot first reads each resource through the page's own fetch, which
// shares its cache and same-origin cookies. A cross-origin resource the page
// cannot read (CORS) is fetched here instead: from the service worker, without
// credentials or referrer, only for a capture in progress and only for the
// document it granted. What comes back is drawn in the capture image; nothing
// is stored.
//
// The service worker has every host permission, so a page must not steer it to
// the user's network. A requested URL must be public HTTPS, and session rules
// block this extension's own tab-less requests to private destinations, which
// includes every redirect hop, so public fetches may follow redirects. Those
// checks read names, and a public name can resolve to a private address, so a
// public fetch also declares that it connects only to public addresses: Chrome
// then refuses any hop whose connection is not one, before sending its
// request. A browser whose requests do not reflect the declaration gets no
// public fetches. The name checks stay as a second barrier. A page that is
// itself on a private host may also have resources fetched from that same
// host, under a temporary allow rule for exactly that host; no public fetch is
// in flight while any such rule exists.

const maxRequestsPerGrant = 512;
const maxExclusionChecksPerGrant = 1024;
// Requests one grant may have in flight; later ones wait for a free slot
// until the grant or their requester's deadline ends.
const maxInFlightPerGrant = 6;
// Bytes all of one grant's answered requests may return together.
const maxBytesPerGrant = 48_000_000;
const fetchTimeoutMs = 10_000;
// Image and font formats a page can draw, and style sheets. Any other declared
// type (a generic octet-stream, a malformed "image%2Fpng", a form type some CDNs
// send for fonts) is decided by the bytes.
const drawableType =
  /^(?:image\/[a-z0-9.+-]+|font\/[a-z0-9.+-]+|text\/css|application\/(?:font-woff2?|x-font-woff|vnd\.ms-fontobject|x-font-ttf|x-font-opentype))$/u;

// The block rules: private destinations, and plain HTTP to any host. Every hop
// of a public fetch must then be HTTPS, so a public name that resolves to a
// private address fails the TLS handshake before any HTTP request reaches it,
// unless the device holds a certificate for that name; the declared address
// space covers that case. A local page's allow rule (higher priority) still
// admits http://H for its own host.
const blockFilters = [...PRIVATE_DESTINATION_FILTERS, String.raw`^http://`];
// Session rule IDs: the block rules are 1 to 4; a static allow rule for the
// canonical local loopback server (when built for local CLI mode) uses
// reserved ID 500, outside both the block range and dynamic allow rules (>=1000).
const loopbackServerAllowRuleId = 500;
const canonicalLoopbackOrigin = 'http://127.0.0.1:47821';
const canonicalLoopbackFilter = String.raw`^http://127\.0\.0\.1:47821(?:/|$)`;
const firstAllowRuleId = 1000;
const blockPriority = 1;
const allowPriority = 2;

interface Grant {
  readonly tab: number;
  readonly documentId: string;
  readonly allowResourceFetch: boolean;
  readonly isExcludedUrl: (url: string) => boolean;
  // The granted page's own host when that is a private destination: its
  // resources may then come from that host too. Null for a public page.
  readonly localHost: string | null;
  readonly untilMs: number;
  // Aborted when the grant is revoked, ending its requests still in flight.
  readonly controller: AbortController;
  requests: number;
  exclusionChecks: number;
  bytes: number;
  inFlight: number;
  readonly waiting: (() => void)[];
}
const grants = new Map<string, Grant>();

function createGrant(options: {
  readonly tab: number;
  readonly documentId: string;
  readonly allowResourceFetch: boolean;
  readonly localHost: string | null;
  readonly untilMs: number;
  readonly isExcludedUrl: (url: string) => boolean;
}): { readonly nonce: string; readonly revoke: () => void } {
  const nonce = crypto.randomUUID();
  const grant: Grant = {
    tab: options.tab,
    documentId: options.documentId,
    allowResourceFetch: options.allowResourceFetch,
    isExcludedUrl: options.isExcludedUrl,
    localHost: options.localHost,
    untilMs: options.untilMs,
    controller: new AbortController(),
    requests: options.allowResourceFetch ? maxRequestsPerGrant : 0,
    exclusionChecks: maxExclusionChecksPerGrant,
    bytes: options.allowResourceFetch ? maxBytesPerGrant : 0,
    inFlight: 0,
    waiting: [],
  };
  grants.set(nonce, grant);
  return {
    nonce,
    revoke: () => {
      grants.delete(nonce);
      grant.controller.abort();
      for (const wake of grant.waiting.splice(0)) wake();
    },
  };
}

/**
 * Authorizes fallback fetches and URL exclusion checks from one document for
 * one capture. `documentURL` is the document's URL as Chrome reports it (null
 * when unavailable, which grants no local-host fetches). The returned function
 * revokes the grant and aborts its requests, which removes any allow rule they
 * held; it must run when the snapshot ends.
 */
export function grantSnapshotResources(
  tab: number,
  documentId: string,
  documentURL: string | null,
  untilMs: number,
  isExcludedUrl: (url: string) => boolean,
): { readonly nonce: string; readonly revoke: () => void } {
  return createGrant({
    tab,
    documentId,
    allowResourceFetch: true,
    localHost: localPageHost(documentURL),
    untilMs,
    isExcludedUrl,
  });
}

/**
 * Authorizes read-only Blocked Sites URL exclusion checks (without service
 * worker fallback fetch privileges) for one video inspection or sampling call.
 */
export function grantUrlExclusionChecks(
  tab: number,
  documentId: string,
  untilMs: number,
  isExcludedUrl: (url: string) => boolean,
): { readonly nonce: string; readonly revoke: () => void } {
  return createGrant({
    tab,
    documentId,
    allowResourceFetch: false,
    localHost: null,
    untilMs,
    isExcludedUrl,
  });
}

/**
 * A public HTTPS URL: no credentials, port, IP literal, reserved example name
 * or private destination.
 */
export function publicResourceURL(raw: string): URL | null {
  const url = URL.parse(raw);
  if (url === null) return null;
  const hostname = url.hostname.replace(/\.$/u, '');
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    !hostname.includes('.') ||
    hostname.startsWith('[') ||
    /^[\d.]+$/u.test(hostname) ||
    /(?:^|\.)example$/u.test(hostname)
  )
    return null;
  url.hostname = hostname;
  url.hash = '';
  return isPrivateDestination(url) ? null : url;
}

// The page's host, without a trailing dot, when the page is HTTP(S) on a
// private destination; otherwise null.
function localPageHost(documentURL: string | null): string | null {
  const url = documentURL === null ? null : URL.parse(documentURL);
  if (
    url === null ||
    !['http:', 'https:'].includes(url.protocol) ||
    !isPrivateDestination(url)
  )
    return null;
  return url.hostname.replace(/\.$/u, '');
}

// An HTTP(S) URL without credentials on exactly the page's local host, on any
// port.
function localResourceURL(raw: string, host: string): URL | null {
  const url = URL.parse(raw);
  if (
    url === null ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username !== '' ||
    url.password !== '' ||
    url.hostname.replace(/\.$/u, '') !== host
  )
    return null;
  url.hostname = host;
  url.hash = '';
  return url;
}

const unreflectedAddressSpace =
  "This browser's requests do not reflect a public address space, so public resources are not fetched.";

/**
 * Whether a request with these options reflects its declared address space. A
 * browser that does not know the option ignores it, as it does any unknown
 * one, and Chrome does not reflect it while its Local Network Access checks
 * are disabled. Reflection is what can be read here; that Chrome then refuses
 * a connection outside that space is its behavior, not checked per request.
 */
function reflectsAddressSpace(url: string, init: PublicRequestInit): boolean {
  const request = new Request(url, init);
  return (
    'targetAddressSpace' in request && request.targetAddressSpace === 'public'
  );
}

type Destination =
  | { readonly kind: 'public'; readonly url: URL }
  | { readonly kind: 'local'; readonly url: URL; readonly host: string };

function resourceDestination(grant: Grant, raw: string): Destination | null {
  const url = publicResourceURL(raw);
  if (url !== null) return { kind: 'public', url };
  if (grant.localHost === null) return null;
  const local = localResourceURL(raw, grant.localHost);
  return local === null
    ? null
    : { kind: 'local', url: local, host: grant.localHost };
}

/** The drawable format these bytes begin with, or null. */
export function sniffDrawableType(bytes: Uint8Array): string | null {
  const ascii = (from: number, text: string): boolean =>
    Array.from(text).every(
      (character, index) => bytes[from + index] === character.charCodeAt(0),
    );
  if (bytes[0] === 0x89 && ascii(1, 'PNG')) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'image/jpeg';
  if (ascii(0, 'GIF8')) return 'image/gif';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  if (ascii(4, 'ftypavif') || ascii(4, 'ftypavis')) return 'image/avif';
  if (ascii(0, 'wOF2')) return 'font/woff2';
  if (ascii(0, 'wOFF')) return 'font/woff';
  if (ascii(0, 'OTTO')) return 'font/otf';
  if (bytes[0] === 0 && bytes[1] === 1 && bytes[2] === 0 && bytes[3] === 0)
    return 'font/ttf';
  return null;
}

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let start = 0; start < bytes.length; start += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(binary);
}

function grantEnded(grant: Grant): boolean {
  return grant.controller.signal.aborted || Date.now() >= grant.untilMs;
}

// Takes one of the grant's request slots, waiting for one to free up until
// `untilMs` (the earlier of the grant's end and the requester's deadline);
// false when that comes first.
async function acquireSlot(grant: Grant, untilMs: number): Promise<boolean> {
  const ended = (): boolean => grantEnded(grant) || Date.now() >= untilMs;
  while (grant.inFlight >= maxInFlightPerGrant && !ended())
    await waitForSlot(grant, untilMs);
  if (ended()) {
    // A slot released to this request passes to the next one waiting.
    if (grant.inFlight < maxInFlightPerGrant) grant.waiting.shift()?.();
    return false;
  }
  grant.inFlight += 1;
  return true;
}

// Resolves when a slot is released or at `untilMs`, whichever is first; a
// waiter that times out leaves the queue, so a release wakes a live one.
function waitForSlot(grant: Grant, untilMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const wake = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(
      () => {
        const index = grant.waiting.indexOf(wake);
        if (index >= 0) grant.waiting.splice(index, 1);
        resolve();
      },
      Math.max(0, untilMs - Date.now()),
    );
    grant.waiting.push(wake);
  });
}

function releaseSlot(grant: Grant): void {
  grant.inFlight -= 1;
  grant.waiting.shift()?.();
}

async function grantedFetch(
  grant: Grant,
  raw: string,
  untilMs: number,
): Promise<SnapshotResourceResponse> {
  const destination = resourceDestination(grant, raw);
  if (destination === null)
    return {
      ok: false,
      error:
        grant.localHost === null
          ? 'The resource is not a public HTTPS URL.'
          : "The resource is neither a public HTTPS URL nor on the page's own local host.",
    };
  if (grant.isExcludedUrl(destination.url.href))
    return {
      ok: false,
      error: 'The resource URL is excluded by page exclusions.',
    };
  if (!(await acquireSlot(grant, untilMs)))
    return {
      ok: false,
      error: grantEnded(grant)
        ? 'The resource request outlived its grant.'
        : "The resource request's deadline passed before it took a request slot.",
    };
  try {
    return await fetchResource(destination, grant, untilMs);
  } finally {
    releaseSlot(grant);
  }
}

async function fetchResource(
  destination: Destination,
  grant: Grant,
  untilMs: number,
): Promise<SnapshotResourceResponse> {
  const remaining = Math.min(fetchTimeoutMs, untilMs - Date.now());
  if (remaining <= 0)
    return { ok: false, error: 'The capture deadline has passed.' };
  const timeout = AbortSignal.timeout(remaining);
  let response: Response | string;
  try {
    response = await send(
      destination,
      grant,
      AbortSignal.any([grant.controller.signal, timeout]),
    );
  } catch (cause) {
    return { ok: false, error: fetchFailure(cause, grant, timeout) };
  }
  if (typeof response === 'string') return { ok: false, error: response };
  if (
    destination.kind === 'public' &&
    publicResourceURL(response.url) === null
  ) {
    await response.body?.cancel();
    return {
      ok: false,
      error: 'The resource redirected to a URL that is not public HTTPS.',
    };
  }
  if (response.url !== '' && grant.isExcludedUrl(response.url)) {
    await response.body?.cancel();
    return {
      ok: false,
      error: 'The resource redirected to an excluded URL.',
    };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return {
      ok: false,
      error: `The resource answered HTTP ${String(response.status)}.`,
    };
  }
  const limit = Math.min(MAX_RESOURCE_BYTES, grant.bytes);
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > limit) {
    await response.body?.cancel();
    return { ok: false, error: tooLarge(limit) };
  }
  const bytes = await readCapped(response.body, limit);
  // Requests in flight together can each read up to what remained; only what
  // still fits is returned.
  if (bytes === 'too-large' || bytes.byteLength > grant.bytes)
    return { ok: false, error: tooLarge(limit) };
  grant.bytes -= bytes.byteLength;
  const declaredType =
    response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ??
    '';
  const mimeType = drawableType.test(declaredType)
    ? declaredType
    : sniffDrawableType(bytes.subarray(0, 32));
  if (mimeType === null)
    return {
      ok: false,
      error: 'The resource is not an image, font or style sheet.',
    };
  return {
    ok: true,
    base64: base64(bytes),
    mimeType,
    ...(response.url !== '' && response.url !== destination.url.href
      ? { finalUrl: response.url }
      : {}),
  };
}

// The network rules this service worker registered.
interface NetworkRules {
  // The private-destination block rules are registered: a local-host fetch
  // then needs an allow rule for its host.
  readonly blocking: boolean;
  // Why public fetches refuse redirects; null while they may follow them.
  readonly redirectsRefused: string | null;
}
let networkRules: NetworkRules = {
  blocking: false,
  redirectsRefused: 'The private-destination block rules were not registered.',
};
let networkRulesSettled: Promise<void> = Promise.resolve();

// Public fetches follow redirects that the block rules keep from URLs of
// private destinations, so none may be in flight while a dynamic per-host allow
// rule exists. The two kinds take turns in arrival order; fetches of one kind
// run together.
//
// In canonical local loopback builds (`http://127.0.0.1:47821`), one static
// reserved allow rule (`loopbackServerAllowRuleId = 500`) lets the extension's
// own control requests reach its local server. Redirect isolation for public
// page fetches still holds because every public fetch declares
// `targetAddressSpace: 'public'` and `credentials: 'omit'`, which Chromium
// enforces on every redirect hop before opening a loopback connection (and
// public fetches are refused if the browser does not reflect `targetAddressSpace`).
type NetworkKind = Destination['kind'];
interface NetworkWaiter {
  readonly kind: NetworkKind;
  readonly admit: () => void;
  admitted: boolean;
}
const network: {
  kind: NetworkKind;
  active: number;
  readonly waiting: NetworkWaiter[];
} = { kind: 'public', active: 0, waiting: [] };

// Allow rules by host, shared by the local-host fetches in flight to it.
interface AllowRule {
  readonly id: number;
  users: number;
  // Why the rule could not be added, or null once it was.
  readonly added: Promise<string | null>;
}
const allowRules = new Map<string, AllowRule>();
let nextAllowRuleId = firstAllowRuleId;

// Sends one request once the network rules are settled. While the block rules
// are registered it waits for its kind's turn; a local-host request also holds
// its host's allow rule. A public request follows redirects only while the
// block rules stop their private hops; a local one refuses them. Every hop of
// a public request must also connect to a public address.
async function send(
  destination: Destination,
  grant: Grant,
  signal: AbortSignal,
): Promise<Response | string> {
  await Promise.race([networkRulesSettled, abortion(signal)]);
  if (signal.aborted) return waitFailure(grant);
  if (!networkRules.blocking)
    return destination.kind === 'public'
      ? publicFetch(destination.url, signal, 'error')
      : fetch(destination.url.href, requestInit(signal, 'error'));
  if (!(await enterNetwork(destination.kind, signal)))
    return waitFailure(grant);
  try {
    if (destination.kind === 'local')
      return await localFetch(destination.url, destination.host, signal);
    return await publicFetch(
      destination.url,
      signal,
      networkRules.redirectsRefused === null ? 'follow' : 'error',
    );
  } finally {
    leaveNetwork();
  }
}

function requestInit(
  signal: AbortSignal,
  redirect: RequestRedirect,
): RequestInit {
  return {
    cache: 'no-store',
    credentials: 'omit',
    redirect,
    referrerPolicy: 'no-referrer',
    signal,
  };
}

// Fetches a public URL with every connection held to public addresses, or
// says why it was not sent: this is the only way a public request leaves.
async function publicFetch(
  url: URL,
  signal: AbortSignal,
  redirect: RequestRedirect,
): Promise<Response | string> {
  const init: PublicRequestInit = {
    ...requestInit(signal, redirect),
    targetAddressSpace: 'public',
  };
  if (!reflectsAddressSpace(url.href, init)) return unreflectedAddressSpace;
  return fetch(url.href, init);
}

function waitFailure(grant: Grant): string {
  return grant.controller.signal.aborted
    ? 'The resource request was aborted when its grant was revoked.'
    : "The resource request's deadline passed while it waited for its turn to be sent.";
}

// Resolves when `signal` aborts.
function abortion(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else
      signal.addEventListener(
        'abort',
        () => {
          resolve();
        },
        { once: true },
      );
  });
}

// Takes a place in the current turn when it is this kind's and nobody waits;
// otherwise waits to be admitted. False when `signal` aborts first.
async function enterNetwork(
  kind: NetworkKind,
  signal: AbortSignal,
): Promise<boolean> {
  if (
    network.waiting.length === 0 &&
    (network.active === 0 || network.kind === kind)
  ) {
    network.kind = kind;
    network.active += 1;
    return true;
  }
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const waiter: NetworkWaiter = {
    kind,
    admit: () => {
      resolve(undefined);
    },
    admitted: false,
  };
  network.waiting.push(waiter);
  await Promise.race([promise, abortion(signal)]);
  if (!signal.aborted) return true;
  if (waiter.admitted) leaveNetwork();
  else {
    network.waiting.splice(network.waiting.indexOf(waiter), 1);
    admitWaiting();
  }
  return false;
}

function leaveNetwork(): void {
  network.active -= 1;
  admitWaiting();
}

// Admits waiters from the front of the queue while they can share the turn.
function admitWaiting(): void {
  let next = network.waiting[0];
  while (
    next !== undefined &&
    (network.active === 0 || network.kind === next.kind)
  ) {
    network.waiting.shift();
    network.kind = next.kind;
    network.active += 1;
    next.admitted = true;
    next.admit();
    next = network.waiting[0];
  }
}

// Fetches from the page's own local host under its allow rule, refusing
// redirects; the rule is removed when its last user finishes.
async function localFetch(
  url: URL,
  host: string,
  signal: AbortSignal,
): Promise<Response | string> {
  const refused = await holdAllowRule(host);
  try {
    if (refused !== null) return refused;
    return await fetch(url.href, requestInit(signal, 'error'));
  } finally {
    await releaseAllowRule(host);
  }
}

function holdAllowRule(host: string): Promise<string | null> {
  const held = allowRules.get(host);
  if (held !== undefined) {
    held.users += 1;
    return held.added;
  }
  const id = nextAllowRuleId;
  nextAllowRuleId += 1;
  const escaped = host.replace(/[\\^$.|?*+()[\]{}]/gu, '\\$&');
  const added = chrome.declarativeNetRequest
    .updateSessionRules({
      addRules: [
        sessionRule(
          id,
          allowPriority,
          chrome.declarativeNetRequest.RuleActionType.ALLOW,
          String.raw`^https?://${escaped}(?::\d*)?/`,
        ),
      ],
    })
    .then(
      () => null,
      (cause: unknown) =>
        `The page's local host could not be allowed for resource fetches: ${errorMessage(cause)}`,
    );
  allowRules.set(host, { id, users: 1, added });
  return added;
}

async function releaseAllowRule(host: string): Promise<void> {
  const held = allowRules.get(host);
  if (held === undefined) return;
  held.users -= 1;
  if (held.users > 0) return;
  allowRules.delete(host);
  if ((await held.added) !== null) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [held.id],
    });
  } catch (cause) {
    refuseRedirects(
      true,
      `the allow rule for the local host ${host} could not be removed`,
      cause,
    );
  }
}

// One of this module's session rules, for this extension's own requests
// outside tabs; pages' requests, including their workers', are unaffected.
function sessionRule(
  id: number,
  priority: number,
  type: chrome.declarativeNetRequest.RuleActionType,
  regexFilter: string,
): chrome.declarativeNetRequest.Rule {
  const { ResourceType } = chrome.declarativeNetRequest;
  return {
    id,
    priority,
    action: { type },
    condition: {
      regexFilter,
      tabIds: [chrome.tabs.TAB_ID_NONE],
      initiatorDomains: [chrome.runtime.id],
      resourceTypes: [ResourceType.XMLHTTPREQUEST, ResourceType.OTHER],
    },
  };
}

// Replaces this module's session rules with the block rules (and, for canonical
// local loopback builds only, the static reserved allow rule for 127.0.0.1:47821).
// A failure leaves public fetches refusing redirects for this worker's lifetime.
async function registerBlockRules(
  loopbackServerOrigin?: string,
): Promise<void> {
  try {
    const stale = (await chrome.declarativeNetRequest.getSessionRules())
      .map((rule) => rule.id)
      .filter(
        (id) =>
          id <= blockFilters.length ||
          id === loopbackServerAllowRuleId ||
          id >= firstAllowRuleId,
      );
    const rules: chrome.declarativeNetRequest.Rule[] = blockFilters.map(
      (filter, index) =>
        sessionRule(
          index + 1,
          blockPriority,
          chrome.declarativeNetRequest.RuleActionType.BLOCK,
          filter,
        ),
    );
    if (loopbackServerOrigin === canonicalLoopbackOrigin) {
      rules.push(
        sessionRule(
          loopbackServerAllowRuleId,
          allowPriority,
          chrome.declarativeNetRequest.RuleActionType.ALLOW,
          canonicalLoopbackFilter,
        ),
      );
    }
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: stale,
      addRules: rules,
    });
    networkRules = { blocking: true, redirectsRefused: null };
  } catch (cause) {
    refuseRedirects(
      false,
      'its private-destination block rules could not be registered',
      cause,
    );
  }
}

function refuseRedirects(
  blocking: boolean,
  reason: string,
  cause: unknown,
): void {
  const message = `Snapshot resource fetches refuse redirects for this service worker's lifetime: ${reason}.`;
  networkRules = { blocking, redirectsRefused: message };
  console.error(new Error(message, { cause }));
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

// Why a fetch rejected. Chrome reports a refused or blocked redirect, and a
// connection outside the declared address space, like a network error, so they
// are not told apart.
function fetchFailure(
  cause: unknown,
  grant: Grant,
  timeout: AbortSignal,
): string {
  if (grant.controller.signal.aborted)
    return 'The resource request was aborted when its grant was revoked.';
  if (timeout.aborted)
    return 'The resource did not answer before its deadline.';
  return `The resource could not be fetched (a network error, a refused redirect, or a destination that is private or not known to be public): ${errorMessage(cause)}`;
}

function tooLarge(limit: number): string {
  return limit < MAX_RESOURCE_BYTES
    ? "The resource exceeds what remains of the capture's resource bytes."
    : 'The resource is too large.';
}

// The part of a message sender a grant checks; Chrome's MessageSender.
export interface ResourceSender {
  readonly id?: string | undefined;
  readonly documentId?: string | undefined;
  readonly tab?: { readonly id?: number | undefined } | undefined;
}

function authorizeGrant(nonce: string, sender: ResourceSender): Grant | null {
  const grant = grants.get(nonce);
  if (
    grant === undefined ||
    sender.id !== chrome.runtime.id ||
    sender.tab?.id !== grant.tab ||
    sender.documentId !== grant.documentId ||
    grantEnded(grant)
  )
    return null;
  return grant;
}

/**
 * Answers one `capture-url-exclusion-check` request synchronously against the
 * active grant's Blocked Sites predicate.
 */
export function handleUrlExclusionCheckRequest(
  value: unknown,
  sender: ResourceSender,
  respond: (response: UrlExclusionCheckResponse) => void,
): boolean {
  const request = urlExclusionCheckRequestSchema.safeParse(value);
  if (!request.success) return false;
  const grant = authorizeGrant(request.data.nonce, sender);
  if (grant === null || grant.exclusionChecks <= 0) {
    respond({ ok: false, error: 'The URL exclusion check has no grant.' });
    return false;
  }
  grant.exclusionChecks -= 1;
  respond({ ok: true, excluded: grant.isExcludedUrl(request.data.url) });
  return false;
}

/**
 * Answers one snapshot-resource request: true when `respond` will be called
 * later (the fetch runs), false when it was answered now or the message is not
 * a resource request.
 */
export function handleSnapshotResourceRequest(
  value: unknown,
  sender: ResourceSender,
  respond: (response: SnapshotResourceResponse) => void,
): boolean {
  const request = snapshotResourceRequestSchema.safeParse(value);
  if (!request.success) return false;
  const grant = authorizeGrant(request.data.nonce, sender);
  if (grant === null || !grant.allowResourceFetch || grant.requests <= 0) {
    respond({ ok: false, error: 'The resource request has no grant.' });
    return false;
  }
  grant.requests -= 1;
  void grantedFetch(
    grant,
    request.data.url,
    Math.min(grant.untilMs, request.data.deadline),
  )
    .catch((cause: unknown) => ({
      ok: false as const,
      error: errorMessage(cause),
    }))
    .then(respond);
  return true;
}

/**
 * Serves fallback resource requests from snapshot scripts. Registered once by
 * the service worker; requests without a live grant for the sending document
 * are refused. The listener is added at once; requests wait for the returned
 * promise, which settles when the block rules are registered or have failed
 * (logged, and redirects are then refused). A browser that does not hold
 * fetches to public addresses is logged here once. It never rejects.
 */
export function initializeSnapshotResources(
  loopbackServerOrigin?: string,
): Promise<void> {
  chrome.runtime.onMessage.addListener(handleUrlExclusionCheckRequest);
  chrome.runtime.onMessage.addListener(handleSnapshotResourceRequest);
  if (
    !reflectsAddressSpace('https://public.invalid/', {
      targetAddressSpace: 'public',
    })
  )
    console.error(new Error(unreflectedAddressSpace));
  networkRulesSettled = registerBlockRules(loopbackServerOrigin);
  return networkRulesSettled;
}
