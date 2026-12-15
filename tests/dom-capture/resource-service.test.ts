import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type {
  SnapshotResourceResponse,
  UrlExclusionCheckResponse,
} from '../../extension/dom-capture/messages.ts';
import {
  grantSnapshotResources,
  grantUrlExclusionChecks,
  handleSnapshotResourceRequest,
  handleUrlExclusionCheckRequest,
  initializeSnapshotResources,
  type ResourceSender,
} from '../../extension/dom-capture/resources.ts';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const extensionId = 'ventrilo-test-extension';
const publicPage = 'https://news.example.org/article';

type Rule = chrome.declarativeNetRequest.Rule;
type RuleUpdate = chrome.declarativeNetRequest.UpdateRuleOptions;

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
  // Session rule IDs when the request was sent.
  readonly rules: readonly number[];
  readonly answer: (response: Response) => void;
  readonly fail: (cause: Error) => void;
}

let calls: Call[] = [];
let sessionRules = new Map<number, Rule>();
let updates: RuleUpdate[] = [];
// The error a session-rule update fails with, or null when it applies.
let refuseUpdate: (update: RuleUpdate) => Error | null = () => null;
const originalFetch = globalThis.fetch;
const originalRequest = globalThis.Request;

// Chrome's Request while it holds fetches to their declared address space: it
// reflects the option. Node's Request ignores it, as Chrome does with Local
// Network Access checks disabled.
class EnforcingRequest extends originalRequest {
  readonly targetAddressSpace: unknown;
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    super(input, init);
    this.targetAddressSpace = declaredSpace(init);
  }
}

// The address space a request's options declare, if any.
function declaredSpace(init: RequestInit | undefined): unknown {
  return init !== undefined && 'targetAddressSpace' in init
    ? init.targetAddressSpace
    : undefined;
}

// Applies an update as Chrome does: all or nothing, removals first, and an
// added ID must be free.
function updateSessionRules(update: RuleUpdate): Promise<void> {
  updates.push(update);
  const refused = refuseUpdate(update);
  if (refused !== null) return Promise.reject(refused);
  const next = new Map(sessionRules);
  for (const id of update.removeRuleIds ?? []) next.delete(id);
  for (const rule of update.addRules ?? []) {
    if (next.has(rule.id))
      return Promise.reject(new Error(`Rule ${String(rule.id)} exists.`));
    next.set(rule.id, rule);
  }
  sessionRules = next;
  return Promise.resolve();
}

beforeEach(async () => {
  calls = [];
  sessionRules = new Map();
  updates = [];
  refuseUpdate = () => null;
  Object.defineProperty(globalThis, 'chrome', {
    value: {
      runtime: { id: extensionId, onMessage: { addListener: () => null } },
      tabs: { TAB_ID_NONE: -1 },
      declarativeNetRequest: {
        RuleActionType: { BLOCK: 'block', ALLOW: 'allow' },
        ResourceType: { XMLHTTPREQUEST: 'xmlhttprequest', OTHER: 'other' },
        getSessionRules: () => Promise.resolve([...sessionRules.values()]),
        updateSessionRules,
      },
    },
    configurable: true,
  });
  globalThis.fetch = stubFetch;
  globalThis.Request = EnforcingRequest;
  await initializeSnapshotResources();
});

// Records the request for the test to answer; it rejects when its signal
// aborts, as Chrome's fetch does.
function stubFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const { promise, resolve, reject } = Promise.withResolvers<Response>();
  const url = requestURL(input);
  const signal = init?.signal;
  signal?.addEventListener('abort', () => {
    reject(signal.reason);
  });
  calls.push({
    url,
    init,
    rules: [...sessionRules.keys()],
    answer: (response) => {
      resolve(fetchedFrom(response, url));
    },
    fail: reject,
  });
  return promise;
}

function requestURL(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

// A fetched response reports the URL it was read from: the requested one
// unless a test gave the final URL of a redirect.
function fetchedFrom(response: Response, url: string): Response {
  if (response.url === '')
    Object.defineProperty(response, 'url', { value: url });
  return response;
}

function redirectedTo(url: string, response: Response): Response {
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.Request = originalRequest;
});

function png(size = PNG.byteLength): Response {
  const bytes = new Uint8Array(size);
  bytes.set(PNG.subarray(0, Math.min(size, PNG.byteLength)));
  return new Response(bytes, { headers: { 'content-type': 'image/png' } });
}

// Lets pending promise callbacks run.
async function settle(): Promise<void> {
  for (let round = 0; round < 10; round += 1)
    await new Promise((resolve) => setImmediate(resolve));
}

function request(
  nonce: string,
  sender: ResourceSender,
  url = 'https://cdn.example.org/a.png',
  deadline = Date.now() + 5000,
): {
  readonly pending: boolean;
  readonly response: () => SnapshotResourceResponse | undefined;
} {
  let answered: SnapshotResourceResponse | undefined;
  const pending = handleSnapshotResourceRequest(
    { type: 'snapshot-resource', nonce, url, deadline },
    sender,
    (response) => {
      answered = response;
    },
  );
  return { pending, response: () => answered };
}

const owner: ResourceSender = {
  id: extensionId,
  documentId: 'document-1',
  tab: { id: 7 },
};

function grant(
  untilMs = Date.now() + 5000,
  documentURL: string | null = publicPage,
): ReturnType<typeof grantSnapshotResources> {
  return grantSnapshotResources(
    7,
    'document-1',
    documentURL,
    untilMs,
    () => false,
  );
}

// The request sent at `index`, which must exist.
function sent(index: number): Call {
  const call = calls[index];
  assert.ok(call !== undefined, `request ${String(index)} was not sent`);
  return call;
}

function sentURLs(): string[] {
  return calls.map((call) => call.url);
}

// Whether a registered block rule matches the URL, read as Chrome's RE2 does
// for these filters.
function blocked(url: string): boolean {
  return [...sessionRules.values()].some(
    (rule) =>
      rule.action.type === 'block' &&
      new RegExp(rule.condition.regexFilter ?? '$^', 'iu').test(
        new URL(url).href,
      ),
  );
}

function quiet(): undefined {
  return undefined;
}

function refuseRemovals(update: RuleUpdate): Error | null {
  return update.removeRuleIds === undefined
    ? null
    : new Error('Removal failed.');
}

function allowRules(): Rule[] {
  return [...sessionRules.values()].filter(
    (rule) => rule.action.type === 'allow',
  );
}

void describe('snapshot resource grants', () => {
  void it('serves only the granted tab and document before expiry', async () => {
    const granted = grant();
    for (const sender of [
      { ...owner, tab: { id: 8 } },
      { ...owner, documentId: 'document-2' },
      { ...owner, id: 'another-extension' },
    ]) {
      const refused = request(granted.nonce, sender);
      assert.equal(refused.pending, false);
      assert.deepEqual(refused.response(), {
        ok: false,
        error: 'The resource request has no grant.',
      });
    }
    assert.equal(calls.length, 0);
    const served = request(granted.nonce, owner);
    assert.equal(served.pending, true);
    await settle();
    calls[0]?.answer(png());
    await settle();
    assert.equal(served.response()?.ok, true);
    granted.revoke();
    assert.equal(request(granted.nonce, owner).pending, false);
  });

  void it('refuses an expired grant and one past its request count', async () => {
    const expired = grant(Date.now() - 1);
    assert.equal(request(expired.nonce, owner).pending, false);
    const granted = grant(Date.now() + 10000);
    const accepted: boolean[] = [];
    for (let index = 0; index < 513; index += 1) {
      accepted.push(request(granted.nonce, owner).pending);
      await settle();
      for (const call of calls.splice(0)) call.answer(png());
    }
    assert.equal(accepted.filter(Boolean).length, 512);
    assert.equal(accepted.at(-1), false);
    granted.revoke();
  });

  void it('keeps at most six requests in flight; later ones wait', async () => {
    const granted = grant();
    const requests: ReturnType<typeof request>[] = [];
    for (let index = 0; index < 8; index += 1)
      requests.push(
        request(
          granted.nonce,
          owner,
          `https://cdn.example.org/${String(index)}.png`,
        ),
      );
    await settle();
    assert.equal(calls.length, 6);
    calls[0]?.answer(png());
    await settle();
    assert.equal(calls.length, 7);
    assert.equal(requests[0]?.response()?.ok, true);
    assert.equal(requests[7]?.response(), undefined);
    granted.revoke();
    await settle();
    assert.deepEqual(requests[7]?.response(), {
      ok: false,
      error: 'The resource request outlived its grant.',
    });
    assert.equal(calls.length, 7);
  });

  void it('requests without credentials, following redirects', async () => {
    const granted = grant();
    const refused = request(
      granted.nonce,
      owner,
      'https://printer.local/a.png',
    );
    await settle();
    assert.equal(calls.length, 0);
    assert.deepEqual(refused.response(), {
      ok: false,
      error: 'The resource is not a public HTTPS URL.',
    });
    const redirected = request(granted.nonce, owner);
    const moved = request(granted.nonce, owner);
    const failed = request(granted.nonce, owner);
    await settle();
    const init = calls[0]?.init;
    assert.ok(init !== undefined);
    assert.equal(init.redirect, 'follow');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.referrerPolicy, 'no-referrer');
    assert.equal(init.cache, 'no-store');
    assert.equal(declaredSpace(init), 'public');
    // The block rules stop private hops; the final URL is checked again.
    calls[0]?.answer(redirectedTo('http://127.0.0.1/a.png', png()));
    calls[1]?.answer(redirectedTo('https://cdn2.example.org/b.png', png()));
    // Chrome rejects a fetch whose redirect the block rules stopped, and one
    // whose connection is not to a public address.
    calls[2]?.fail(new TypeError('Failed to fetch'));
    await settle();
    assert.deepEqual(redirected.response(), {
      ok: false,
      error: 'The resource redirected to a URL that is not public HTTPS.',
    });
    assert.equal(moved.response()?.ok, true);
    assert.deepEqual(failed.response(), {
      ok: false,
      error:
        'The resource could not be fetched (a network error, a refused redirect, or a destination that is private or not known to be public): Failed to fetch',
    });
    granted.revoke();
  });

  void it('stops reading a body past the byte limit', async () => {
    const granted = grant();
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(1_000_000));
      },
    });
    const large = request(granted.nonce, owner);
    await settle();
    calls[0]?.answer(
      new Response(endless, { headers: { 'content-type': 'image/png' } }),
    );
    for (let round = 0; round < 10 && large.response() === undefined; round++)
      await settle();
    assert.deepEqual(large.response(), {
      ok: false,
      error: 'The resource is too large.',
    });
    assert.ok(pulls <= 12, `read ${String(pulls)} chunks`);
    granted.revoke();
  });

  void it('aborts fetches in flight when the grant is revoked', async () => {
    const granted = grant();
    const inFlight = request(granted.nonce, owner);
    await settle();
    const signal = calls[0]?.init?.signal;
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted, false);
    granted.revoke();
    assert.equal(signal.aborted, true);
    calls[0]?.fail(new DOMException('aborted', 'AbortError'));
    await settle();
    assert.deepEqual(inFlight.response(), {
      ok: false,
      error: 'The resource request was aborted when its grant was revoked.',
    });
  });

  void it('returns at most 48,000,000 bytes per grant', async () => {
    const granted = grant(Date.now() + 10000);
    const answer = async (size: number): Promise<SnapshotResourceResponse> => {
      const pending = request(granted.nonce, owner);
      await settle();
      calls.shift()?.answer(png(size));
      for (let round = 0; round < 50 && !pending.response(); round++)
        await settle();
      const response = pending.response();
      assert.ok(response !== undefined);
      return response;
    };
    for (let index = 0; index < 6; index += 1)
      assert.equal((await answer(7_000_000)).ok, true);
    // 6,000,000 bytes remain.
    assert.deepEqual(await answer(7_000_000), {
      ok: false,
      error:
        "The resource exceeds what remains of the capture's resource bytes.",
    });
    assert.equal((await answer(6_000_000)).ok, true);
    assert.deepEqual(await answer(PNG.byteLength), {
      ok: false,
      error:
        "The resource exceeds what remains of the capture's resource bytes.",
    });
    granted.revoke();
  });

  void it("drops a waiting request at its requester's deadline", async () => {
    const granted = grant(Date.now() + 10000);
    const url = (index: number): string =>
      `https://cdn.example.org/${String(index)}.png`;
    for (let index = 0; index < 6; index += 1)
      request(granted.nonce, owner, url(index));
    const late = request(granted.nonce, owner, url(6), Date.now() - 1);
    const short = request(granted.nonce, owner, url(7), Date.now() + 40);
    const patient = request(granted.nonce, owner, url(8));
    await settle();
    assert.equal(calls.length, 6);
    const dropped = {
      ok: false,
      error:
        "The resource request's deadline passed before it took a request slot.",
    };
    assert.deepEqual(late.response(), dropped);
    await new Promise((resolve) => setTimeout(resolve, 80));
    await settle();
    assert.deepEqual(short.response(), dropped);
    assert.equal(calls.length, 6);
    // The released slot goes to the request still waiting, not the dropped one.
    calls[0]?.answer(png());
    await settle();
    assert.equal(calls.length, 7);
    assert.equal(calls[6]?.url, url(8));
    assert.equal(patient.response(), undefined);
    granted.revoke();
  });

  void it("times a fetch out at its requester's deadline", async () => {
    const granted = grant(Date.now() + 10000);
    const pending = request(granted.nonce, owner, undefined, Date.now() + 40);
    await settle();
    const signal = calls[0]?.init?.signal;
    assert.ok(signal instanceof AbortSignal);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(signal.aborted, true);
    calls[0]?.fail(new DOMException('timed out', 'TimeoutError'));
    await settle();
    assert.deepEqual(pending.response(), {
      ok: false,
      error: 'The resource did not answer before its deadline.',
    });
    granted.revoke();
  });
});

const privateURLs = [
  'http://127.0.0.1:8123/a',
  'https://10.1.2.3/a',
  'https://172.20.0.1/a',
  'https://192.168.0.1/a',
  'https://169.254.169.254/a',
  'https://100.100.0.1/a',
  'https://0.0.0.0/a',
  'https://[::1]/a',
  'https://localhost/a',
  'https://dev.localhost:5173/a',
  'https://printer.local./a',
  'https://intranet/a',
  'https://build.corp/a',
  'https://nas.home.arpa/a',
  'https://a:b@printer.local/a',
  'https://user@127.0.0.1/a',
  // Any plain-HTTP hop: a public name may resolve to a private address.
  'http://lan.example.org/reboot',
];
const publicURLs = [
  'https://cdn.example.org/a.png',
  'https://172.32.0.1/a',
  'https://100.128.0.1/a',
  'https://10.example.com/a',
  'https://local.example.com/a',
  'https://cdn.example.org/?next=http://127.0.0.1/',
];

void describe('snapshot resource network rules', () => {
  void it('blocks private destinations for its own tab-less requests', async () => {
    const blocks = [...sessionRules.values()];
    assert.deepEqual([...sessionRules.keys()], [1, 2, 3, 4]);
    for (const rule of blocks) {
      assert.equal(rule.action.type, 'block');
      assert.equal(rule.priority, 1);
      assert.deepEqual(rule.condition.tabIds, [-1]);
      assert.deepEqual(rule.condition.initiatorDomains, [extensionId]);
      assert.deepEqual(rule.condition.resourceTypes, [
        'xmlhttprequest',
        'other',
      ]);
    }
    for (const url of privateURLs) assert.equal(blocked(url), true, url);
    for (const url of publicURLs) assert.equal(blocked(url), false, url);
    // Registering again replaces the rules, with any allow rule an earlier
    // worker left.
    const [stale] = blocks;
    assert.ok(stale !== undefined);
    sessionRules.set(1004, { ...stale, id: 1004 });
    await initializeSnapshotResources();
    assert.deepEqual([...sessionRules.keys()], [1, 2, 3, 4]);
    assert.deepEqual(updates.at(-1)?.removeRuleIds, [1, 2, 3, 4, 1004]);
  });

  void it('refuses redirects when the block rules cannot be registered', async (t) => {
    const logged = t.mock.method(console, 'error', quiet);
    sessionRules.clear();
    refuseUpdate = () => new Error('Rule limit exceeded.');
    await initializeSnapshotResources();
    assert.equal(logged.mock.callCount(), 1);
    const granted = grant();
    const pending = request(granted.nonce, owner);
    await settle();
    assert.equal(sent(0).init?.redirect, 'error');
    assert.equal(declaredSpace(sent(0).init), 'public');
    sent(0).answer(png());
    await settle();
    assert.equal(pending.response()?.ok, true);
    granted.revoke();
    // A local page's own host is fetched as before, declaring nothing.
    const local = grant(undefined, 'http://localhost:3000/app');
    request(local.nonce, owner, 'http://localhost:5173/a.png');
    await settle();
    assert.equal(sent(1).init?.redirect, 'error');
    assert.equal(declaredSpace(sent(1).init), undefined);
    local.revoke();
  });

  void it('fetches nothing public in a browser whose requests do not reflect the address space', async (t) => {
    const logged = t.mock.method(console, 'error', quiet);
    globalThis.Request = originalRequest;
    await initializeSnapshotResources();
    assert.equal(logged.mock.callCount(), 1);
    const granted = grant();
    const refused = request(granted.nonce, owner);
    await settle();
    assert.equal(calls.length, 0);
    assert.deepEqual(refused.response(), {
      ok: false,
      error:
        "This browser's requests do not reflect a public address space, so public resources are not fetched.",
    });
    granted.revoke();
    // The page's own local host is still read.
    const local = grant(undefined, 'http://localhost:3000/app');
    const own = request(local.nonce, owner, 'http://localhost:5173/a.png');
    const outside = request(local.nonce, owner);
    await settle();
    sent(0).answer(png());
    await settle();
    assert.equal(own.response()?.ok, true);
    assert.equal(outside.response()?.ok, false);
    assert.deepEqual(sentURLs(), ['http://localhost:5173/a.png']);
    local.revoke();
  });

  void it("lets a local page read its own host's resources only", async () => {
    const local = grant(undefined, 'http://localhost:3000/app');
    const refused: ReturnType<typeof request>[] = [];
    for (const url of [
      'http://127.0.0.1:5173/a.png',
      'http://dev.localhost:5173/a.png',
      'http://user@localhost:5173/a.png',
    ])
      refused.push(request(local.nonce, owner, url));
    await settle();
    assert.equal(calls.length, 0);
    for (const pending of refused)
      assert.deepEqual(pending.response(), {
        ok: false,
        error:
          "The resource is neither a public HTTPS URL nor on the page's own local host.",
      });
    const font = request(local.nonce, owner, 'http://localhost.:5173/f.png');
    await settle();
    assert.equal(calls.length, 1);
    assert.equal(sent(0).url, 'http://localhost:5173/f.png');
    assert.equal(sent(0).init?.redirect, 'error');
    // Its own private host is where this request is meant to connect.
    assert.equal(declaredSpace(sent(0).init), undefined);
    const [allow] = allowRules();
    assert.ok(allow !== undefined);
    assert.ok(sent(0).rules.includes(allow.id));
    assert.equal(allow.priority, 2);
    assert.equal(
      allow.condition.regexFilter,
      String.raw`^https?://localhost(?::\d*)?/`,
    );
    assert.deepEqual(allow.condition.tabIds, [-1]);
    assert.deepEqual(allow.condition.initiatorDomains, [extensionId]);
    sent(0).answer(png());
    await settle();
    assert.equal(font.response()?.ok, true);
    assert.deepEqual(allowRules(), []);
    local.revoke();
    const ipv6 = grant(undefined, 'http://[::1]:3000/');
    request(ipv6.nonce, owner, 'http://[::1]:8080/a.png');
    await settle();
    assert.equal(
      allowRules()[0]?.condition.regexFilter,
      String.raw`^https?://\[::1\](?::\d*)?/`,
    );
    ipv6.revoke();
    await settle();
    assert.deepEqual(allowRules(), []);
    // A public page has no local exception.
    const publicGrant = grant();
    const outside = request(
      publicGrant.nonce,
      owner,
      'http://localhost:5173/a.png',
    );
    await settle();
    assert.deepEqual(outside.response(), {
      ok: false,
      error: 'The resource is not a public HTTPS URL.',
    });
    publicGrant.revoke();
  });

  void it('holds public fetches while a local exception is active', async () => {
    const local = grant(Date.now() + 10000, 'http://192.168.1.20/');
    const first = request(local.nonce, owner, 'http://192.168.1.20:8080/a.png');
    await settle();
    const second = request(local.nonce, owner, 'https://192.168.1.20/b.png');
    const publicFetch = request(local.nonce, owner);
    const late = request(
      local.nonce,
      owner,
      'https://cdn.example.org/late.png',
      Date.now() + 40,
    );
    await settle();
    // Local fetches run together; the public ones wait.
    assert.deepEqual(sentURLs(), [
      'http://192.168.1.20:8080/a.png',
      'https://192.168.1.20/b.png',
    ]);
    assert.equal(allowRules().length, 1);
    await new Promise((resolve) => setTimeout(resolve, 80));
    await settle();
    assert.deepEqual(late.response(), {
      ok: false,
      error:
        "The resource request's deadline passed while it waited for its turn to be sent.",
    });
    sent(0).answer(png());
    await settle();
    assert.equal(calls.length, 2);
    assert.equal(allowRules().length, 1);
    sent(1).answer(png());
    await settle();
    assert.equal(first.response()?.ok, true);
    assert.equal(second.response()?.ok, true);
    // Sent only once the allow rule was removed.
    assert.equal(sent(2).url, 'https://cdn.example.org/a.png');
    assert.equal(sent(2).init?.redirect, 'follow');
    assert.deepEqual(sent(2).rules, [1, 2, 3, 4]);
    sent(2).answer(png());
    await settle();
    assert.equal(publicFetch.response()?.ok, true);
    local.revoke();
  });

  void it('holds a local exception until public fetches finish', async () => {
    const local = grant(undefined, 'http://intranet/');
    const publicFetch = request(local.nonce, owner);
    await settle();
    const own = request(local.nonce, owner, 'http://intranet:81/a.png');
    const after = request(local.nonce, owner, 'https://cdn.example.org/b.png');
    await settle();
    assert.equal(calls.length, 1);
    assert.deepEqual(allowRules(), []);
    sent(0).answer(png());
    await settle();
    assert.equal(publicFetch.response()?.ok, true);
    // The local fetch goes next; the public one that arrived after it waits.
    assert.deepEqual(sentURLs(), [
      'https://cdn.example.org/a.png',
      'http://intranet:81/a.png',
    ]);
    assert.equal(allowRules().length, 1);
    sent(1).answer(png());
    await settle();
    assert.equal(own.response()?.ok, true);
    assert.equal(sent(2).url, 'https://cdn.example.org/b.png');
    assert.deepEqual(sent(2).rules, [1, 2, 3, 4]);
    sent(2).answer(png());
    await settle();
    assert.equal(after.response()?.ok, true);
    local.revoke();
  });

  void it('removes the allow rule when the grant is revoked', async () => {
    const local = grant(undefined, 'http://localhost:3000/');
    const pending = request(local.nonce, owner, 'http://localhost:3001/a.png');
    await settle();
    assert.equal(allowRules().length, 1);
    local.revoke();
    await settle();
    assert.deepEqual(pending.response(), {
      ok: false,
      error: 'The resource request was aborted when its grant was revoked.',
    });
    assert.deepEqual(allowRules(), []);
  });

  void it('refuses redirects once an allow rule cannot be removed', async (t) => {
    const logged = t.mock.method(console, 'error', quiet);
    refuseUpdate = refuseRemovals;
    const local = grant(undefined, 'http://localhost:3000/');
    request(local.nonce, owner, 'http://localhost:3001/a.png');
    await settle();
    sent(0).answer(png());
    await settle();
    assert.equal(logged.mock.callCount(), 1);
    request(local.nonce, owner);
    await settle();
    assert.equal(sent(1).init?.redirect, 'error');
    // Local fetches still hold an allow rule while the block rules stand.
    request(local.nonce, owner, 'http://localhost:3002/a.png');
    sent(1).answer(png());
    await settle();
    assert.equal(sent(2).init?.redirect, 'error');
    assert.equal(allowRules().length, 2);
    sent(2).answer(png());
    await settle();
    local.revoke();
  });

  void it('installs the reserved loopback allow rule only for canonical 127.0.0.1:47821 and preserves it across local fetches', async () => {
    await initializeSnapshotResources('http://127.0.0.1:47822');
    assert.equal(sessionRules.has(500), false);

    await initializeSnapshotResources('http://127.0.0.1:47821');
    const reserved = sessionRules.get(500);
    assert.ok(reserved);
    assert.equal(reserved.action.type, 'allow');
    assert.equal(reserved.priority, 2);
    assert.equal(
      reserved.condition.regexFilter,
      String.raw`^http://127\.0\.0\.1:47821(?:/|$)`,
    );

    // A local-host fetch adds and removes its dynamic allow rule (>=1000) without touching rule 500.
    const local = grant(undefined, 'http://192.168.1.50/');
    request(local.nonce, owner, 'http://192.168.1.50/a.png');
    await settle();
    assert.equal(sessionRules.has(500), true);
    sent(0).answer(png());
    await settle();
    local.revoke();
    assert.equal(sessionRules.has(500), true);
    let hasDynamicAllow = false;
    for (const id of sessionRules.keys()) {
      if (id >= 1000) hasDynamicAllow = true;
    }
    assert.equal(hasDynamicAllow, false);

    // Public fetches still declare targetAddressSpace: 'public' and credentials: 'omit'.
    const pub = grant(undefined, publicPage);
    request(pub.nonce, owner);
    await settle();
    assert.equal(declaredSpace(sent(1).init), 'public');
    assert.equal(sent(1).init?.credentials, 'omit');
    sent(1).answer(png());
    await settle();
    pub.revoke();
  });

  void it('enforces Blocked Sites on service-worker fetches and redirects and scopes grantUrlExclusionChecks to read-only checks', async () => {
    const isExcluded = (url: string): boolean =>
      new URL(url).hostname === 'bank.example.org';
    const snap = grantSnapshotResources(
      7,
      'document-1',
      publicPage,
      Date.now() + 5000,
      isExcluded,
    );

    // 1. Direct request to an excluded Blocked Site is rejected before fetch.
    const blockedReq = request(
      snap.nonce,
      owner,
      'https://bank.example.org/logo.png',
    );
    await settle();
    assert.equal(calls.length, 0);
    assert.equal(blockedReq.response()?.ok, false);

    // 2. Redirect to an excluded Blocked Site is rejected after fetch.
    const redirectReq = request(
      snap.nonce,
      owner,
      'https://cdn.example.org/bounce.png',
    );
    await settle();
    const bounced = png();
    Object.defineProperty(bounced, 'url', {
      value: 'https://bank.example.org/secret.png',
    });
    sent(0).answer(bounced);
    await settle();
    assert.equal(redirectReq.response()?.ok, false);
    snap.revoke();

    // 3. grantUrlExclusionChecks answers capture-url-exclusion-check but NEVER grants snapshot-resource fetches.
    const checkGrant = grantUrlExclusionChecks(
      7,
      'document-1',
      Date.now() + 5000,
      isExcluded,
    );
    assert.deepEqual(
      checkUrlExclusion(checkGrant.nonce, 'https://bank.example.org/track.vtt'),
      { ok: true, excluded: true },
    );
    assert.deepEqual(
      checkUrlExclusion(checkGrant.nonce, 'https://cdn.example.org/track.vtt'),
      { ok: true, excluded: false },
    );

    // Wrong tab/document is rejected.
    assert.equal(
      checkUrlExclusion(checkGrant.nonce, 'https://cdn.example.org/track.vtt', {
        ...owner,
        documentId: 'doc-other',
      })?.ok,
      false,
    );

    // Cannot use a URL-exclusion-only nonce to trigger service-worker resource fetches.
    const deniedFetch = request(
      checkGrant.nonce,
      owner,
      'https://cdn.example.org/ok.png',
    );
    await settle();
    assert.equal(deniedFetch.response()?.ok, false);
    assert.equal(calls.length, 1);

    checkGrant.revoke();
    assert.equal(
      checkUrlExclusion(checkGrant.nonce, 'https://cdn.example.org/track.vtt')
        ?.ok,
      false,
    );
  });

  void it('emits finalUrl only on allowed redirects and caps capture-url-exclusion-check at 1024 calls per grant', async () => {
    const snap = grantSnapshotResources(
      7,
      'document-1',
      publicPage,
      Date.now() + 5000,
      neverExcluded,
    );

    // 1. Allowed redirect emits finalUrl in the response.
    const redirected = request(
      snap.nonce,
      owner,
      'https://cdn.example.org/a.png',
    );
    await settle();
    sent(0).answer(redirectedTo('https://images.example.org/b.png', png()));
    await settle();
    const redirectedRes = redirected.response();
    if (!redirectedRes?.ok) assert.fail('Expected ok redirect response.');
    assert.equal(redirectedRes.finalUrl, 'https://images.example.org/b.png');

    // 2. Unredirected response omits finalUrl.
    const direct = request(
      snap.nonce,
      owner,
      'https://cdn.example.org/direct.png',
    );
    await settle();
    sent(1).answer(png());
    await settle();
    const directRes = direct.response();
    if (!directRes?.ok) assert.fail('Expected ok direct response.');
    assert.equal(directRes.finalUrl, undefined);
    assert.equal('finalUrl' in directRes, false);
    snap.revoke();

    // 3. maxExclusionChecksPerGrant allows 1024 checks and fails closed on the 1025th.
    const checkGrant = grantUrlExclusionChecks(
      7,
      'document-1',
      Date.now() + 5000,
      neverExcluded,
    );
    for (let i = 0; i < 1024; i += 1) {
      assert.deepEqual(
        checkUrlExclusion(
          checkGrant.nonce,
          'https://cdn.example.org/track.vtt',
        ),
        { ok: true, excluded: false },
        `check ${String(i + 1)} should succeed`,
      );
    }
    assert.deepEqual(
      checkUrlExclusion(checkGrant.nonce, 'https://cdn.example.org/track.vtt'),
      { ok: false, error: 'The URL exclusion check has no grant.' },
    );
    checkGrant.revoke();
  });
});

function neverExcluded(): boolean {
  return false;
}

function checkUrlExclusion(
  nonce: string,
  url: string,
  sender: ResourceSender = owner,
): UrlExclusionCheckResponse | undefined {
  let reply: UrlExclusionCheckResponse | undefined;
  handleUrlExclusionCheckRequest(
    { type: 'capture-url-exclusion-check', nonce, url },
    sender,
    (res) => {
      reply = res;
    },
  );
  return reply;
}
