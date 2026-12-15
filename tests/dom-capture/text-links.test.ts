import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createContext, runInContext } from 'node:vm';

import { pageTextSchema } from '../../src/browser-bridge/index.ts';
import { compilePageFunctions, fakeDocumentGlobal } from './page-functions.ts';

class Text {
  readonly data: string;

  constructor(data: string) {
    this.data = data;
  }
}

class Element {
  readonly #localName: string;
  readonly #childNodes: readonly (Element | Text)[];
  readonly #attributes: ReadonlySet<string>;

  constructor(
    localName: string,
    childNodes: readonly (Element | Text)[],
    attributes: ReadonlySet<string> = new Set(),
  ) {
    this.#localName = localName;
    this.#childNodes = childNodes;
    this.#attributes = attributes;
  }

  // On the prototype, where the DOM defines them and text mode reads them.
  get localName(): string {
    return this.#localName;
  }

  get childNodes(): readonly (Element | Text)[] {
    return this.#childNodes;
  }

  getAttribute(): null {
    return null;
  }

  hasAttribute(name: string): boolean {
    return this.#attributes.has(name);
  }

  matches(): boolean {
    return false;
  }
}

class Anchor extends Element {
  readonly isConnected = true;
  readonly ownerDocument: object;
  href: string;

  constructor(href: string, label: string, ownerDocument: object) {
    super('a', [new Text(label)], new Set(['href']));
    this.href = href;
    this.ownerDocument = ownerDocument;
  }
}

class TextArea extends Element {}

const source = compilePageFunctions(
  ['extractDocumentText', 'resolveObservedLink'],
  new URL('../../extension/dom-capture/text.ts', import.meta.url),
);

function createTextContext(options?: {
  readonly now?: () => number;
  readonly onDispatchEvent?: (event: Event) => void;
  readonly onComputedStyle?: () => void;
}) {
  const baseURI = 'https://example.test/reports/source';
  const location = { href: baseURI };
  const body: Element[] = [];
  const document = {
    baseURI,
    title: 'Reports',
    querySelector: () => new Element('body', body),
  };
  const context = createContext({
    exports: {},
    Document: fakeDocumentGlobal,
    document,
    location,
    window: {},
    // The event is dispatched through the prototype, whatever the window's
    // own members are named.
    EventTarget: {
      prototype: {
        dispatchEvent: (event: Event) => {
          options?.onDispatchEvent?.(event);
          return true;
        },
      },
    },
    Event,
    Date: { now: () => options?.now?.() ?? 0 },
    Node: Element,
    Element,
    Text,
    HTMLElement: Element,
    HTMLTextAreaElement: TextArea,
    HTMLAnchorElement: Anchor,
    HTMLSlotElement: class extends Element {},
    HTMLDetailsElement: class extends Element {},
    chrome: { dom: { openOrClosedShadowRoot: () => null } },
    getComputedStyle: () => {
      options?.onComputedStyle?.();
      return {};
    },
    performance,
    crypto,
    URL,
    URLSearchParams,
  });
  runInContext(source, context);
  return { baseURI, location, body, document, context };
}

void it('protects path-relative query and fragment links while preserving reference checks and ordinary links', async () => {
  let now = 0;
  // The page's world resolves style before the text is read.
  const styleEvents: string[] = [];
  let styleReads = 0;
  const { baseURI, location, body, document, context } = createTextContext({
    now: () => now,
    onDispatchEvent: (event) => styleEvents.push(event.type),
    onComputedStyle: () => {
      styleReads += 1;
    },
  });
  const destination = (nested: string): string => {
    const url = new URL('continue', baseURI);
    url.searchParams.set('next', nested);
    return url.href;
  };
  const query = destination('account/reset?token=sample-query=');
  const fragment = destination('account#settings?signature=sample-fragment');
  const ordinary = destination('account/details?view=summary');
  const anchor = new Anchor(query, 'Reset account', document);
  body.push(
    anchor,
    new Anchor(fragment, 'Open sample-fragment', document),
    new Anchor(ordinary, 'Account details', document),
    new TextArea('textarea', [new Text('Unrendered textarea default')]),
  );

  const read = async () => {
    const extraction: unknown = runInContext(
      "extractDocumentText('input', 'ventrilo-page-settle-test', () => false, () => crypto.randomUUID())",
      context,
    );
    // The page's world was asked, and nothing is read until it had its turn.
    assert.deepEqual(styleEvents, ['ventrilo-page-settle-test']);
    assert.equal(styleReads, 0);
    return pageTextSchema.parse(await extraction);
  };
  const resolve = (ref: string): unknown =>
    runInContext(`resolveObservedLink(${JSON.stringify(ref)})`, context);
  const { text } = await read();
  assert.ok(styleReads > 0);
  const queryRef =
    /Reset account \[protected link to example\.test; link_ref: ([\w-]+)\]/u.exec(
      text,
    )?.[1];
  const fragmentRef =
    /Protected link \[protected link to example\.test; link_ref: ([\w-]+)\]/u.exec(
      text,
    )?.[1];
  assert.ok(queryRef);
  assert.ok(fragmentRef);
  assert.doesNotMatch(text, /sample-query|sample-fragment/u);
  assert.doesNotMatch(text, /Unrendered textarea default/u);
  assert.ok(text.includes(`[Account details](${ordinary})`));
  assert.equal(resolve(queryRef), query);
  assert.equal(resolve(fragmentRef), fragment);

  anchor.href = ordinary;
  assert.equal(resolve(queryRef), null);
  location.href = `${baseURI}#later`;
  assert.equal(resolve(fragmentRef), null);
  location.href = baseURI;
  now = 120_000;
  assert.equal(resolve(fragmentRef), null);
});

void it('redacts secondary # fragments and expanded or hyphenated credential parameters while preserving ordinary hash links', async () => {
  const { baseURI, body, document, context } = createTextContext();
  const nestedSecondary = new URL('continue', baseURI);
  nestedSecondary.searchParams.set(
    'next',
    'https://example.test/#/callback?state=1#access_token=nested-sec-hash',
  );
  const protectedLinks: readonly [string, string, string][] = [
    ['https://example.test/?jsc_token=sample-jsc', 'Challenge', 'sample-jsc'],
    [
      'https://example.test/?solution=sample-solution',
      'Challenge answer',
      'sample-solution',
    ],
    [
      'https://example.test/?custom-token=other-value',
      'Other token',
      'other-value',
    ],
    [
      'https://example.test/#/callback#access_token=sec-hash-access',
      'Secondary hash access',
      'sec-hash-access',
    ],
    [
      'https://example.test/#/callback?state=1#id_token=sec-hash-id',
      'Secondary hash id',
      'sec-hash-id',
    ],
    [
      'https://example.test/#/route#sub?session-token=sec-hash-session',
      'Secondary hash query',
      'sec-hash-session',
    ],
    [
      'https://example.test/#/callback??access_token=sec-double-q',
      'Double query prefix',
      'sec-double-q',
    ],
    [nestedSecondary.href, 'Nested secondary hash', 'nested-sec-hash'],
    [
      'https://example.test/dl?X-Amz-Security-Token=aws-sec-tok',
      'AWS security token',
      'aws-sec-tok',
    ],
    [
      'https://example.test/dl?X-Amz-Signature=aws-sig-tok',
      'AWS signature',
      'aws-sig-tok',
    ],
    [
      'https://example.test/dl?X-Goog-Signature=goog-sig-tok',
      'Google signature',
      'goog-sig-tok',
    ],
    [
      'https://example.test/oauth?client_secret=oauth-sec',
      'Client secret',
      'oauth-sec',
    ],
    ['https://example.test/oauth?jwt=jwt-sec', 'JWT credential', 'jwt-sec'],
    [
      'https://example.test/session?session_token=under-sess',
      'Session token',
      'under-sess',
    ],
    [
      'https://example.test/api?api-key=hyphen-api',
      'Hyphenated API key',
      'hyphen-api',
    ],
    [
      'https://example.test/api?refresh-token=hyphen-ref',
      'Hyphenated refresh token',
      'hyphen-ref',
    ],
    [
      'https://example.test/api?auth-token=hyphen-auth',
      'Hyphenated auth token',
      'hyphen-auth',
    ],
    [
      'https://example.test/api?client-secret=hyphen-cs',
      'Hyphenated client secret',
      'hyphen-cs',
    ],
    [
      'https://example.test/api?access-token=hyphen-acc',
      'Hyphenated access token',
      'hyphen-acc',
    ],
    [
      'https://example.test/api?id-token=hyphen-id',
      'Hyphenated ID token',
      'hyphen-id',
    ],
  ];
  const ordinaryHash = 'https://example.test/#/docs#section-2?page=3';
  for (const [href, label] of protectedLinks) {
    body.push(new Anchor(href, label, document));
  }
  body.push(new Anchor(ordinaryHash, 'Docs section', document));

  const extraction: unknown = runInContext(
    "extractDocumentText('input', 'ventrilo-page-settle-test', () => false, () => crypto.randomUUID())",
    context,
  );
  const { text } = pageTextSchema.parse(await extraction);

  for (const [, label, secret] of protectedLinks) {
    assert.ok(
      text.includes(`${label} [protected link to example.test; link_ref: `),
      `expected protected link for ${label}`,
    );
    assert.equal(text.includes(secret), false, `secret leaked: ${secret}`);
  }
  assert.ok(text.includes(`[Docs section](${ordinaryHash})`));
});
