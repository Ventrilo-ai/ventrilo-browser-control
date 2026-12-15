import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createContext, runInContext } from 'node:vm';

import {
  fieldSelectors,
  isCssMaskedEditable,
} from '../../extension/dom-capture/fields.ts';
import {
  pageTextSchema,
  type PageText,
} from '../../src/browser-bridge/index.ts';
import { windowPageText } from '../../src/mcp/text-window.ts';
import {
  compilePageFunctions,
  fakeDocumentGlobal,
  withGlobals,
} from './page-functions.ts';

interface FakeRectInit {
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
}

interface FakeStyle {
  readonly display?: string;
  readonly visibility?: string;
  readonly opacity?: string;
  readonly contentVisibility?: string;
  readonly overflow?: string;
  readonly overflowX?: string;
  readonly overflowY?: string;
  readonly position?: string;
  readonly whiteSpace?: string;
  readonly webkitTextSecurity?: string;
}

interface ElementOptions {
  readonly attrs?: Readonly<Record<string, string>>;
  readonly style?: FakeStyle;
  readonly rect?: FakeRectInit;
  readonly visible?: boolean;
  readonly pseudos?: readonly string[];
  readonly isContentEditable?: boolean;
}

class FakeText {
  data: string;
  readonly childNodes: readonly (FakeElement | FakeText)[] = [];
  readonly textContent: string;

  constructor(data: string) {
    this.data = data;
    this.textContent = data;
  }
}

class FakeElement {
  readonly #localName: string;
  readonly #childNodes: readonly (FakeElement | FakeText)[];
  readonly #attrs: Map<string, string>;
  readonly #style: FakeStyle;
  readonly #rect: DOMRect;
  readonly #visible: boolean;
  readonly #pseudos: ReadonlySet<string>;
  readonly #isContentEditable: boolean;

  constructor(
    localName: string,
    childNodes: readonly (FakeElement | FakeText)[] = [],
    options: ElementOptions = {},
  ) {
    this.#localName = localName;
    this.#childNodes = childNodes;
    this.#attrs = new Map(Object.entries(options.attrs ?? {}));
    this.#style = options.style ?? {};
    const x = options.rect?.x ?? 0;
    const y = options.rect?.y ?? 0;
    const width = options.rect?.width ?? 800;
    const height = options.rect?.height ?? 40;
    this.#rect = {
      x,
      y,
      left: x,
      top: y,
      width,
      height,
      right: x + width,
      bottom: y + height,
      toJSON: () => ({}),
    };
    this.#visible = options.visible ?? true;
    this.#pseudos = new Set(options.pseudos ?? []);
    this.#isContentEditable = options.isContentEditable ?? false;
  }

  get localName(): string {
    return this.#localName;
  }

  get childNodes(): readonly (FakeElement | FakeText)[] {
    return this.#childNodes;
  }

  get isContentEditable(): boolean {
    return this.#isContentEditable;
  }

  get textContent(): string {
    return this.#childNodes.map((child) => child.textContent).join('');
  }

  getAttribute(name: string): string | null {
    return this.#attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.#attrs.has(name);
  }

  matches(selector: string): boolean {
    return this.#pseudos.has(selector);
  }

  checkVisibility(): boolean {
    return this.#visible;
  }

  getBoundingClientRect(): DOMRect {
    return this.#rect;
  }

  style(): FakeStyle {
    return this.#style;
  }
}

class FakeAnchor extends FakeElement {
  readonly isConnected = true;
  readonly ownerDocument: object;
  href: string;

  constructor(
    href: string,
    childNodes: readonly (FakeElement | FakeText)[],
    ownerDocument: object,
    options: ElementOptions = {},
  ) {
    super('a', childNodes, {
      ...options,
      attrs: { href, ...options.attrs },
      style: { display: 'inline', ...options.style },
    });
    this.href = href;
    this.ownerDocument = ownerDocument;
  }
}

const source = compilePageFunctions(
  ['extractDocumentText'],
  new URL('../../extension/dom-capture/text.ts', import.meta.url),
);

async function runExtraction(
  buildBody: (doc: object) => readonly (FakeElement | FakeText)[],
  viewport: {
    readonly found?: FakeText;
    readonly offset?: number;
    readonly innerHeight?: number;
    readonly realClock?: boolean;
    readonly bodyAttrs?: Readonly<Record<string, string>>;
    readonly clobberDocument?: boolean;
    readonly sensitiveSelector?: string;
  } = {},
): Promise<PageText> {
  const baseURI = 'https://example.test/post';
  let body: FakeElement | null = null;
  class FakeClobberableDocument {
    readonly #title = 'Test Page';
    readonly #designMode = 'off';
    get baseURI(): string {
      return baseURI;
    }
    get title(): string {
      return this.#title;
    }
    get designMode(): string {
      return this.#designMode;
    }
    querySelector(): FakeElement | null {
      return body;
    }
  }
  const document =
    viewport.clobberDocument === true
      ? new FakeClobberableDocument()
      : {
          baseURI,
          title: 'Test Page',
          designMode: 'off',
          querySelector: (): FakeElement | null => body,
        };
  if (viewport.clobberDocument === true) {
    for (const prop of ['designMode', 'querySelector', 'title']) {
      Object.defineProperty(document, prop, {
        value: { tagName: 'IMG' },
        configurable: true,
      });
    }
  }
  body = new FakeElement('body', buildBody(document), {
    ...(viewport.bodyAttrs !== undefined ? { attrs: viewport.bodyAttrs } : {}),
    rect: { x: 0, y: 0, width: 1280, height: 3000 },
  });
  const win = {
    ventriloTextAnchor: viewport.found
      ? { node: new WeakRef(viewport.found), offset: viewport.offset ?? 0 }
      : undefined,
    innerHeight: viewport.innerHeight ?? 800,
  };
  const computeStyle = (element: FakeElement) => ({
    display: element.style().display ?? 'block',
    visibility: element.style().visibility ?? 'visible',
    opacity: element.style().opacity ?? '1',
    contentVisibility: element.style().contentVisibility ?? 'visible',
    overflow: element.style().overflow ?? 'visible',
    overflowX: element.style().overflowX ?? 'visible',
    overflowY: element.style().overflowY ?? 'visible',
    position: element.style().position ?? 'static',
    whiteSpace: element.style().whiteSpace ?? 'normal',
    getPropertyValue: (name: string) =>
      name === '-webkit-text-security'
        ? (element.style().webkitTextSecurity ?? '')
        : '',
  });
  const sensitiveSelector =
    viewport.sensitiveSelector ?? 'input[type="password"]';
  const context = createContext({
    exports: {},
    Document:
      viewport.clobberDocument === true
        ? FakeClobberableDocument
        : fakeDocumentGlobal,
    document,
    location: { href: baseURI },
    window: win,
    EventTarget: {
      prototype: {
        dispatchEvent: () => true,
      },
    },
    Event,
    Date,
    Node: FakeElement,
    Element: FakeElement,
    Text: FakeText,
    HTMLElement: FakeElement,
    HTMLTextAreaElement: class extends FakeElement {},
    HTMLAnchorElement: FakeAnchor,
    HTMLSlotElement: class extends FakeElement {},
    HTMLDetailsElement: class extends FakeElement {},
    chrome: { dom: { openOrClosedShadowRoot: () => null } },
    getComputedStyle: computeStyle,
    isCssMaskedEditable,
    sensitiveSelector,
    performance: viewport.realClock === true ? performance : { now: () => 0 },
    URL,
    URLSearchParams,
    crypto,
  });
  runInContext(source, context);
  return await withGlobals(
    {
      Element: FakeElement,
      HTMLElement: FakeElement,
      getComputedStyle: computeStyle,
    },
    async () => {
      const extraction: unknown = runInContext(
        "exports.extractDocumentText(sensitiveSelector, 'ventrilo:settle', isCssMaskedEditable, () => crypto.randomUUID())",
        context,
      );
      return pageTextSchema.parse(await extraction);
    },
  );
}

void it('excludes checkVisibility-false and visually hidden elements while preserving display:contents, aria-hidden visual text, modal dialogs in inert ancestors, and fixed children of zero-height wrappers', async () => {
  const result = await runExtraction(() => [
    new FakeElement('div', [new FakeText('Hidden via checkVisibility')], {
      visible: false,
    }),
    new FakeElement('div', [new FakeText('Hidden via opacity')], {
      style: { opacity: '0' },
    }),
    new FakeElement(
      'div',
      [new FakeElement('p', [new FakeText('Display contents stays visible')])],
      {
        style: { display: 'contents' },
        visible: false,
      },
    ),
    new FakeElement('span', [new FakeText('4.8 stars')], {
      attrs: { 'aria-hidden': 'true' },
      style: { display: 'inline' },
    }),
    new FakeElement(
      'div',
      [
        new FakeElement(
          'dialog',
          [new FakeText('Active modal inside inert subtree')],
          {
            pseudos: [':modal'],
          },
        ),
      ],
      {
        attrs: { inert: '' },
      },
    ),
    new FakeElement(
      'div',
      [
        new FakeElement(
          'div',
          [new FakeText('Fixed notification inside 0px wrapper')],
          {
            style: { position: 'fixed' },
            rect: { x: 20, y: 20, width: 320, height: 60 },
          },
        ),
      ],
      {
        style: { overflow: 'hidden' },
        rect: { x: 0, y: 0, width: 800, height: 0 },
      },
    ),
    new FakeElement('select', [
      new FakeElement(
        'optgroup',
        [
          new FakeElement('option', [new FakeText('United States')], {
            visible: false,
          }),
          new FakeElement('option', [new FakeText('Canada')], {
            visible: false,
          }),
        ],
        { visible: false },
      ),
    ]),
  ]);
  assert.doesNotMatch(result.text, /Hidden via checkVisibility/u);
  assert.doesNotMatch(result.text, /Hidden via opacity/u);
  assert.match(result.text, /Display contents stays visible/u);
  assert.match(result.text, /4\.8 stars/u);
  assert.match(result.text, /Active modal inside inert subtree/u);
  assert.match(result.text, /Fixed notification inside 0px wrapper/u);
  assert.match(result.text, /United States/u);
  assert.match(result.text, /Canada/u);
  assert.equal(result.omitted_subtrees.hidden, 2);
});

void it('excludes site chrome landmarks outside main/article while keeping search, header and footer inside main/article', async () => {
  const result = await runExtraction(() => [
    new FakeElement('section', [
      new FakeElement('header', [new FakeText('Site Masthead In Section')]),
      new FakeElement('search', [new FakeText('Site Search Widget')]),
      new FakeElement('div', [new FakeText('ARIA Search Widget')], {
        attrs: { role: 'search' },
      }),
      new FakeElement(
        'div',
        [
          new FakeElement('article', [
            new FakeElement('p', [new FakeText('Search result article kept.')]),
          ]),
        ],
        { attrs: { role: 'search' } },
      ),
    ]),
    new FakeElement('main', [
      new FakeElement('header', [new FakeText('Article Header Kept')]),
      new FakeElement('search', [new FakeText('Directory Filter Search Kept')]),
      new FakeElement('p', [new FakeText('Main article body copy.')]),
      new FakeElement('footer', [new FakeText('Article Footer Kept')]),
    ]),
    new FakeElement('footer', [new FakeText('Global Site Footer')]),
  ]);
  assert.doesNotMatch(result.text, /Site Masthead In Section/u);
  assert.doesNotMatch(result.text, /Site Search Widget/u);
  assert.doesNotMatch(result.text, /ARIA Search Widget/u);
  assert.doesNotMatch(result.text, /Global Site Footer/u);
  assert.match(result.text, /Search result article kept\./u);
  assert.match(result.text, /Article Header Kept/u);
  assert.match(result.text, /Directory Filter Search Kept/u);
  assert.match(result.text, /Main article body copy\./u);
  assert.match(result.text, /Article Footer Kept/u);
});

void it('prunes fixed/dialog consent overlays (including submit inputs) while preserving sibling content, in-flow sticky privacy/cookie sections, short in-main camelCase content, and AEM/utility classes', async () => {
  const disclosure =
    'We use cookies and similar technologies to operate this website, analyze traffic, and personalize content according to your preferences.';
  const result = await runExtraction(
    (doc) => [
      new FakeElement(
        'div',
        [
          new FakeElement('p', [
            new FakeText('Sibling notice outside the fixed overlay stays.'),
          ]),
          new FakeElement(
            'div',
            [
              new FakeElement('p', [new FakeText(disclosure)]),
              new FakeElement('p', [new FakeText(disclosure)]),
              new FakeElement('input', [], {
                attrs: { type: 'submit', value: 'Accept' },
              }),
            ],
            { style: { position: 'fixed' } },
          ),
        ],
        { attrs: { id: 'site-consent-sdk' } },
      ),
      new FakeElement(
        'div',
        [
          new FakeElement('p', [new FakeText(disclosure)]),
          new FakeElement('button', [new FakeText('Save Preferences')]),
        ],
        {
          attrs: { role: 'dialog', 'aria-label': 'Privacy Preferences' },
        },
      ),
      new FakeElement(
        'dialog',
        [
          new FakeElement('p', [
            new FakeText('Confirm deleting this workspace permanently?'),
          ]),
          new FakeElement('button', [new FakeText('Delete')]),
        ],
        { pseudos: [':modal'] },
      ),
      new FakeElement(
        'div',
        [
          new FakeElement('h2', [new FakeText('Privacy Settings Dashboard')]),
          new FakeElement('p', [new FakeText('Control notifications below.')]),
          new FakeElement(
            'div',
            [new FakeElement('button', [new FakeText('Save Changes')])],
            { style: { position: 'sticky' } },
          ),
        ],
        { attrs: { class: 'privacy-settings' } },
      ),
      new FakeElement('main', [
        new FakeElement(
          'section',
          [
            new FakeElement('h2', [new FakeText('Quick Cookie Recipe')]),
            new FakeElement('p', [new FakeText('Bake at 350F for 10 min.')]),
            new FakeElement('button', [new FakeText('Print')]),
          ],
          { attrs: { class: 'cookieRecipe' } },
        ),
        new FakeElement(
          'div',
          [
            new FakeAnchor(
              'https://example.test/s1',
              [new FakeText('Panel Link')],
              doc,
            ),
          ],
          { attrs: { class: 'SidebarLayout' } },
        ),
      ]),
      new FakeElement(
        'div',
        [
          new FakeElement('button', [new FakeText('FAQ Question 1')], {
            attrs: { class: 'cmp-accordion__button' },
          }),
          new FakeElement('p', [new FakeText('AEM accordion answer.')]),
        ],
        { attrs: { class: 'cmp-accordion' } },
      ),
      new FakeElement(
        'div',
        [new FakeText('Long uppercase class stays fast and visible')],
        { attrs: { class: 'A'.repeat(32_000) } },
      ),
      new FakeElement(
        'div',
        [
          new FakeElement('p', [new FakeText(disclosure)]),
          new FakeElement('button', [new FakeText('Accept Cookies')]),
        ],
        { attrs: { class: 'privacyBar' }, style: { position: 'fixed' } },
      ),
      new FakeElement(
        'div',
        [
          new FakeElement('p', [
            new FakeText('Manage account privacy settings and visibility.'),
          ]),
          new FakeElement('button', [new FakeText('Save Account Settings')]),
        ],
        { attrs: { role: 'dialog', 'aria-label': 'Privacy settings' } },
      ),
    ],
    { bodyAttrs: { class: 'cookies-accepted' } },
  );
  assert.doesNotMatch(result.text, /personalize content according to/u);
  assert.doesNotMatch(result.text, /Save Preferences/u);
  assert.doesNotMatch(result.text, /Accept Cookies/u);
  assert.match(result.text, /\[Consent overlay omitted\]/u);
  assert.match(
    result.text,
    /Sibling notice outside the fixed overlay stays\./u,
  );
  assert.match(result.text, /Confirm deleting this workspace permanently\?/u);
  assert.match(
    result.text,
    /Manage account privacy settings and visibility\./u,
  );
  assert.match(result.text, /Privacy Settings Dashboard/u);
  assert.match(result.text, /Quick Cookie Recipe/u);
  assert.match(result.text, /Panel Link/u);
  assert.match(result.text, /AEM accordion answer\./u);
  assert.match(result.text, /Long uppercase class stays fast and visible/u);
});

void it('prunes fixed link bars while negative fixtures with identical bar geometry keep alertdialogs, nested dialog/tablist bars, ARIA/native heading bars, sticky bars, and wrapped main directories', async () => {
  const barRect = { x: 0, y: 0, width: 1280, height: 56 };
  const offsetBarRect = { x: 0, y: 64, width: 1280, height: 56 };
  const result = await runExtraction(
    (doc) => [
      new FakeElement(
        'div',
        [
          new FakeAnchor('https://example.test/a', [new FakeText('Home')], doc),
          new FakeAnchor('https://example.test/b', [new FakeText('Blog')], doc),
          new FakeAnchor('https://example.test/c', [new FakeText('Docs')], doc),
          new FakeAnchor('https://example.test/d', [new FakeText('Jobs')], doc),
        ],
        {
          attrs: { class: 'h1a2b3 c4d5e6' },
          style: { position: 'fixed' },
          rect: offsetBarRect,
        },
      ),
      new FakeElement('dialog', [
        new FakeElement(
          'div',
          [
            new FakeAnchor(
              'https://example.test/md1',
              [new FakeText('Modal Back')],
              doc,
            ),
            new FakeAnchor(
              'https://example.test/md2',
              [new FakeText('Modal Help')],
              doc,
            ),
            new FakeAnchor(
              'https://example.test/md3',
              [new FakeText('Modal Next')],
              doc,
            ),
          ],
          { style: { position: 'fixed' }, rect: barRect },
        ),
      ]),
      new FakeElement(
        'div',
        [
          new FakeElement('div', [new FakeText('Workspace ARIA Title')], {
            attrs: { role: 'heading', 'aria-level': '2' },
          }),
          new FakeAnchor(
            'https://example.test/ah1',
            [new FakeText('Overview')],
            doc,
          ),
          new FakeAnchor(
            'https://example.test/ah2',
            [new FakeText('Members')],
            doc,
          ),
          new FakeAnchor(
            'https://example.test/ah3',
            [new FakeText('Billing')],
            doc,
          ),
        ],
        { style: { position: 'fixed' }, rect: barRect },
      ),
      new FakeElement(
        'div',
        [
          new FakeAnchor(
            'https://example.test/d1',
            [new FakeText('Cancel')],
            doc,
          ),
          new FakeAnchor(
            'https://example.test/d2',
            [new FakeText('Discard')],
            doc,
          ),
          new FakeAnchor(
            'https://example.test/d3',
            [new FakeText('Save')],
            doc,
          ),
        ],
        {
          attrs: { role: 'alertdialog' },
          style: { position: 'fixed' },
          rect: barRect,
        },
      ),
      new FakeElement(
        'div',
        [
          new FakeAnchor('https://example.test/t1', [new FakeText('New')], doc),
          new FakeAnchor(
            'https://example.test/t2',
            [new FakeText('Queued')],
            doc,
          ),
          new FakeAnchor(
            'https://example.test/t3',
            [new FakeText('Done')],
            doc,
          ),
        ],
        {
          attrs: { role: 'tablist' },
          style: { position: 'fixed' },
          rect: barRect,
        },
      ),
      new FakeElement(
        'div',
        [
          new FakeElement('h1', [new FakeText('Roadmap')]),
          new FakeAnchor('https://example.test/1', [new FakeText('Tab1')], doc),
          new FakeAnchor('https://example.test/2', [new FakeText('Tab2')], doc),
          new FakeAnchor('https://example.test/3', [new FakeText('Tab3')], doc),
        ],
        {
          style: { position: 'fixed' },
          rect: barRect,
        },
      ),
      new FakeElement(
        'div',
        [
          new FakeAnchor('https://example.test/f1', [new FakeText('All')], doc),
          new FakeAnchor(
            'https://example.test/f2',
            [new FakeText('Open')],
            doc,
          ),
          new FakeAnchor(
            'https://example.test/f3',
            [new FakeText('Closed')],
            doc,
          ),
        ],
        {
          style: { position: 'sticky' },
          rect: barRect,
        },
      ),
      new FakeElement(
        'div',
        [
          new FakeElement('main', [
            new FakeAnchor(
              'https://example.test/p1',
              [new FakeText('One')],
              doc,
            ),
            new FakeAnchor(
              'https://example.test/p2',
              [new FakeText('Two')],
              doc,
            ),
            new FakeAnchor(
              'https://example.test/p3',
              [new FakeText('Three')],
              doc,
            ),
            new FakeAnchor(
              'https://example.test/p4',
              [new FakeText('Four')],
              doc,
            ),
          ]),
        ],
        {
          attrs: { class: 'nav-wrapper' },
          style: { position: 'fixed' },
          rect: barRect,
        },
      ),
    ],
    { innerHeight: 800 },
  );
  assert.doesNotMatch(result.text, /\[Home\]\(https:\/\/example\.test\/a\)/u);
  assert.match(result.text, /\[Modal Help\]\(https:\/\/example\.test\/md2\)/u);
  assert.match(result.text, /Workspace ARIA Title/u);
  assert.match(result.text, /\[Members\]\(https:\/\/example\.test\/ah2\)/u);
  assert.match(result.text, /\[Discard\]\(https:\/\/example\.test\/d2\)/u);
  assert.match(result.text, /\[Queued\]\(https:\/\/example\.test\/t2\)/u);
  assert.match(result.text, /# Roadmap/u);
  assert.match(result.text, /\[Open\]\(https:\/\/example\.test\/f2\)/u);
  assert.match(result.text, /\[One\]\(https:\/\/example\.test\/p1\)/u);
  assert.match(result.text, /\[Four\]\(https:\/\/example\.test\/p4\)/u);
});

void it('preserves pre-wrap editors, split/bounded pre fences with outline, linked card headings, layout tables, nested lists, inline wrappers, labeled small graphics, and icon-only links', async () => {
  const result = await runExtraction((doc) => [
    new FakeElement(
      'div',
      [
        new FakeElement('h2', [new FakeText('Editor Heading')], {
          style: { whiteSpace: 'pre-wrap' },
        }),
        new FakeElement(
          'p',
          [
            new FakeText('First line.\n  Indented line '),
            new FakeAnchor(
              'https://example.test/ref',
              [new FakeText('Reference\nLink')],
              doc,
              { style: { whiteSpace: 'pre-wrap' } },
            ),
          ],
          { style: { whiteSpace: 'pre-wrap' } },
        ),
        new FakeElement(
          'p',
          [new FakeText('Reset   spaces   inside   normal')],
          { style: { whiteSpace: 'normal' } },
        ),
        new FakeElement(
          'ul',
          [
            new FakeElement(
              'li',
              [
                new FakeElement('p', [new FakeText('Editor bullet')], {
                  style: { whiteSpace: 'pre-wrap' },
                }),
              ],
              { style: { whiteSpace: 'pre-wrap' } },
            ),
          ],
          { style: { whiteSpace: 'pre-wrap' } },
        ),
      ],
      { style: { whiteSpace: 'pre-wrap' } },
    ),
    new FakeElement('pre', [
      new FakeElement('span', [new FakeText('``')], {
        style: { display: 'inline' },
      }),
      new FakeElement('span', [new FakeText('`')], {
        style: { display: 'inline' },
      }),
      new FakeText('\n# inside split backtick block\n'),
      new FakeElement('span', [new FakeText('``')], {
        style: { display: 'inline' },
      }),
      new FakeElement('span', [new FakeText('`')], {
        style: { display: 'inline' },
      }),
    ]),
    new FakeElement('pre', [
      new FakeText(`const run = "${'`'.repeat(2000)}";`),
    ]),
    new FakeElement('h2', [
      new FakeElement(
        'span',
        [new FakeElement('span', [new FakeText('Experiment')])],
        { style: { display: 'inline' } },
      ),
      new FakeElement(
        'span',
        [new FakeElement('span', [new FakeText('Results')])],
        { style: { display: 'inline' } },
      ),
    ]),
    new FakeElement('ul', [
      new FakeElement('li', [
        new FakeElement('ul', [
          new FakeElement('li', [new FakeText('Nested item')]),
        ]),
      ]),
      new FakeElement('li', [
        new FakeElement('h3', [new FakeText('Listing Heading')]),
      ]),
    ]),
    new FakeElement('table', [
      new FakeElement('tr', [
        new FakeElement('td', [
          new FakeElement('p', [new FakeText('Comment paragraph one.')]),
          new FakeElement('p', [new FakeText('Comment paragraph two.')]),
        ]),
      ]),
    ]),
    new FakeAnchor(
      'https://example.test/card',
      [new FakeElement('h3', [new FakeText('Card Title')])],
      doc,
      { style: { display: 'block' } },
    ),
    new FakeAnchor(
      'https://example.test/card-2',
      [new FakeText('Second Card')],
      doc,
      { style: { display: 'block' } },
    ),
    new FakeAnchor(
      'https://example.test/download',
      [new FakeElement('svg', [], { rect: { width: 16, height: 16 } })],
      doc,
      { attrs: { 'aria-label': 'Download PDF' } },
    ),
    new FakeAnchor(
      'https://example.test/edit',
      [new FakeElement('svg', [], { rect: { width: 20, height: 20 } })],
      doc,
    ),
    new FakeAnchor(
      'https://example.test/report.pdf',
      [
        new FakeElement('img', [], {
          attrs: { alt: '' },
          rect: { width: 48, height: 48 },
        }),
      ],
      doc,
    ),
    new FakeElement('video', [], { attrs: { title: 'Product demo' } }),
    new FakeAnchor(
      'https://example.test/read',
      [
        new FakeElement('svg', [], { rect: { width: 16, height: 16 } }),
        new FakeElement('span', [new FakeText('Read more')], {
          style: { display: 'inline' },
        }),
      ],
      doc,
    ),
    new FakeElement('img', [], {
      attrs: { alt: '', 'aria-label': 'Service degraded' },
      rect: { width: 16, height: 16 },
    }),
    new FakeElement('svg', [], { rect: { width: 20, height: 20 } }),
    new FakeElement('img', [], {
      attrs: { alt: '' },
      rect: { width: 400, height: 200 },
    }),
    new FakeElement('svg', [], { rect: { width: 640, height: 480 } }),
    new FakeElement('img', [], { rect: { width: 0, height: 0 } }),
  ]);
  assert.match(result.text, /^## Editor Heading$/mu);
  assert.match(
    result.text,
    /First line\.\n {2}Indented line \[Reference Link\]\(https:\/\/example\.test\/ref\)/u,
  );
  assert.match(result.text, /Reset spaces inside normal/u);
  assert.match(result.text, /^- Editor bullet$/mu);
  assert.match(
    result.text,
    /````\n```\n# inside split backtick block\n```\n````/u,
  );
  // Inline backticks do not expand the fence beyond three backticks.
  assert.match(result.text, /\n```\nconst run = "`{2000}";\n```\n/u);
  assert.match(result.text, /^## Experiment Results$/mu);
  assert.doesNotMatch(result.text, /- - Nested item/u);
  assert.match(result.text, /^### Listing Heading$/mu);
  assert.match(
    result.text,
    /Comment paragraph one\.\n\nComment paragraph two\./u,
  );
  assert.match(
    result.text,
    /^### \[Card Title\]\(https:\/\/example\.test\/card\)$/mu,
  );
  assert.match(
    result.text,
    /\[Download PDF\]\(https:\/\/example\.test\/download\)/u,
  );
  assert.match(
    result.text,
    /\[\[Graphic or media omitted\]\]\(https:\/\/example\.test\/edit\)/u,
  );
  assert.match(
    result.text,
    /\[\[Graphic or media omitted\]\]\(https:\/\/example\.test\/report\.pdf\)/u,
  );
  assert.doesNotMatch(result.text, /\[Image alt: Product demo\]/u);
  assert.match(result.text, /\[Read more\]\(https:\/\/example\.test\/read\)/u);
  assert.match(result.text, /\[Image alt: Service degraded\]/u);
  // Combined extraction -> windowPageText outline skips split-backtick block and finds real headings including linked card heading.
  const windowed = windowPageText(result.text, { max_chars: 150 });
  const headingNames = windowed.window.outline?.map((entry) => entry.heading);
  assert.ok(headingNames?.includes('## Editor Heading'));
  assert.ok(headingNames?.includes('## Experiment Results'));
  assert.ok(
    headingNames?.includes('### [Card Title](https://example.test/card)'),
  );
  assert.ok(!headingNames?.includes('# inside split backtick block'));
});

void it('handles many repeated-class rows linearly with a real clock and bounds SVG title inspection', async () => {
  const repeatedClass =
    'flex items-center justify-between gap-2 px-4 py-2 text-sm font-medium text-neutral-900 bg-white border-b border-neutral-200 hover:bg-neutral-50 transition-colors '.repeat(
      4,
    );
  const svgChildren: FakeElement[] = [];
  for (let index = 0; index < 200; index += 1) {
    svgChildren.push(new FakeElement('path'));
  }
  svgChildren.push(new FakeElement('title', [new FakeText('Late title')]));
  const result = await runExtraction(
    () => {
      const rows: FakeElement[] = [
        new FakeElement('svg', svgChildren, {
          rect: { width: 400, height: 300 },
        }),
      ];
      for (let index = 0; index < 3000; index += 1) {
        rows.push(
          new FakeElement('div', [new FakeText(`Row ${String(index)}`)], {
            attrs: { class: repeatedClass },
          }),
        );
      }
      return rows;
    },
    { realClock: true },
  );
  assert.equal(result.limited_by, 'none');
  assert.match(result.text, /\[Graphic or media omitted\]/u);
  assert.doesNotMatch(result.text, /Late title/u);
  assert.match(result.text, /Row 0/u);
  assert.match(result.text, /Row 2999/u);
});

void it('preserves icon-only/protected links in lists and headings, inline pre-wrap whitespace, labeled/counted small icons, and dual-fence code blocks', async () => {
  const dualTicks = '`'.repeat(16);
  const dualTildes = '~'.repeat(16);
  const result = await runExtraction((doc) => [
    new FakeElement('ul', [
      new FakeElement('li', [
        new FakeAnchor(
          'https://example.test/svg-item',
          [new FakeElement('svg', [], { rect: { width: 16, height: 16 } })],
          doc,
        ),
      ]),
      new FakeElement('li', [
        new FakeAnchor(
          'https://example.test/icon-font',
          [new FakeElement('i', [], { attrs: { class: 'fa fa-trash' } })],
          doc,
          { attrs: { 'aria-label': 'Delete row' } },
        ),
      ]),
      new FakeElement('li', [
        new FakeAnchor(
          'https://example.test/secure?token=secret123',
          [new FakeElement('svg', [], { rect: { width: 16, height: 16 } })],
          doc,
        ),
      ]),
    ]),
    new FakeElement('h3', [
      new FakeAnchor(
        'https://example.test/heading-icon',
        [
          new FakeElement('img', [], {
            attrs: { alt: '' },
            rect: { width: 24, height: 24 },
          }),
        ],
        doc,
      ),
    ]),
    new FakeElement(
      'div',
      [
        new FakeElement('span', [new FakeText('First')], {
          style: { display: 'inline' },
        }),
        new FakeText('\n\n    '),
        new FakeElement('span', [new FakeText('Second')], {
          style: { display: 'inline' },
        }),
      ],
      { style: { whiteSpace: 'pre-wrap' } },
    ),
    new FakeElement('svg', [], {
      attrs: { 'aria-labelledby': 'chart-title' },
      rect: { width: 16, height: 16 },
    }),
    new FakeElement('svg', [], { rect: { width: 16, height: 16 } }),
    new FakeElement('img', [], {
      attrs: { alt: '' },
      rect: { width: 16, height: 16 },
    }),
    new FakeElement('pre', [
      new FakeText(`${dualTicks}\n${dualTildes}\n# Inside dual fence`),
    ]),
    new FakeElement('h2', [new FakeText('Real Heading After Dual Fence')]),
    // <br> inside <a> whose second line starts with '#' must not break the link or leak into outline.
    new FakeAnchor(
      'https://html.spec.whatwg.org/multipage/form-elements.html#the-select-element',
      [
        new FakeText('HTML'),
        new FakeElement('br'),
        new FakeText('# the-select-element'),
      ],
      doc,
    ),
    // pre-wrap newline between inline spans inside a heading stays on one line for markdown & outline.
    new FakeElement(
      'h2',
      [
        new FakeElement('span', [new FakeText('Quarterly')], {
          style: { display: 'inline' },
        }),
        new FakeText('\n  '),
        new FakeElement('span', [new FakeText('Results')], {
          style: { display: 'inline' },
        }),
      ],
      { style: { whiteSpace: 'pre-wrap' } },
    ),
  ]);

  assert.match(
    result.text,
    /^- \[\[Graphic or media omitted\]\]\(https:\/\/example\.test\/svg-item\)$/mu,
  );
  assert.match(
    result.text,
    /^- \[Delete row\]\(https:\/\/example\.test\/icon-font\)$/mu,
  );
  assert.match(
    result.text,
    /^- Protected link \[protected link to example\.test; link_ref: [^\]]+\]$/mu,
  );
  assert.match(
    result.text,
    /^### \[\[Graphic or media omitted\]\]\(https:\/\/example\.test\/heading-icon\)$/mu,
  );
  assert.match(result.text, /First\n\n {4}Second/u);
  assert.match(
    result.text,
    /\[HTML # the-select-element\]\(https:\/\/html\.spec\.whatwg\.org\/multipage\/form-elements\.html#the-select-element\)/u,
  );
  assert.match(result.text, /^## Quarterly Results$/mu);
  // 16x16 aria-labelledby SVG emits [Graphic or media omitted], standalone unlabeled 16x16 SVG is counted without text spam, and standalone alt="" is uncounted.
  // Total graphics omitted: svg-item (1) + secure-svg (1) + heading-icon fallback (1) + aria-labelledby svg (1) + unlabeled 16x16 svg (1) = 5.
  assert.equal(result.omitted_subtrees.graphics, 5);
  const inlineOmittedMatches = result.text.match(
    /^\[Graphic or media omitted\]$/gmu,
  );
  assert.equal(inlineOmittedMatches?.length, 1);

  const windowed = windowPageText(result.text, { max_chars: 120 });
  const headingNames = windowed.window.outline?.map((entry) => entry.heading);
  assert.ok(headingNames?.includes('## Real Heading After Dual Fence'));
  assert.ok(headingNames?.includes('## Quarterly Results'));
  assert.ok(!headingNames?.includes('# Inside dual fence'));
  assert.ok(
    !headingNames?.some((entry) => entry.startsWith('# the-select-element')),
  );
  assert.match(result.text, /`{17}\n`{16}\n~{16}\n# Inside dual fence\n`{17}/u);
});

void it('resists clobbered document properties and omits -webkit-text-security editable secrets while keeping read-only spans', async () => {
  const result = await runExtraction(
    () => [
      new FakeElement('div', [new FakeText('TOP-SECRET-PIN-9999')], {
        attrs: { contenteditable: 'true' },
        style: { display: 'block', webkitTextSecurity: 'disc' },
        isContentEditable: true,
      }),
      new FakeElement('input', [], {
        attrs: { type: 'text', 'aria-label': 'PIN Code' },
        style: { display: 'inline-block', webkitTextSecurity: 'disc' },
      }),
      new FakeElement('span', [new FakeText('Visible bullet label')], {
        style: { display: 'inline', webkitTextSecurity: 'disc' },
        isContentEditable: false,
      }),
    ],
    {
      clobberDocument: true,
      sensitiveSelector: fieldSelectors.sensitive,
    },
  );
  assert.equal(result.title, 'Test Page');
  assert.doesNotMatch(result.text, /TOP-SECRET-PIN-9999/u);
  assert.doesNotMatch(result.text, /PIN Code/u);
  assert.match(result.text, /Visible bullet label/u);
});

void it('places the window at a late offset even when the node fits alone', async () => {
  const found = new FakeText(
    'word '.repeat(23800) + 'Selected passage\n# Inside code',
  );
  const result = await runExtraction(
    () => [
      ...longProse(),
      new FakeElement('pre', [found]),
      new FakeElement('h2', [new FakeText('After code')]),
      ...longProse(),
    ],
    { found, offset: 119000 },
  );
  assert.match(result.text, /Selected passage/u);
  const outline = windowPageText(result.text, {
    max_chars: 150,
  }).window.outline?.map((entry) => entry.heading);
  assert.ok(outline?.includes('## After code'));
  assert.ok(!outline?.includes('# Inside code'));
  assert.ok(result.text.length <= 120000);
});

void it('uses the emitted offset of a pre-wrap heading after folding indentation', async () => {
  const prefix = 'heading\n' + ' '.repeat(6000);
  const found = new FakeText(prefix + 'Located phrase');
  const result = await runExtraction(
    () => [
      ...longProse(),
      new FakeElement('h2', [found], { style: { whiteSpace: 'pre-wrap' } }),
      ...longProse(),
    ],
    { found, offset: prefix.length },
  );
  assert.match(result.text, /Located phrase/u);
});

void it('keeps a late match in one large text node', async () => {
  const found = new FakeText('word '.repeat(30000) + 'Late passage');
  const result = await runExtraction(() => [new FakeElement('p', [found])], {
    found,
    offset: 150000,
  });
  assert.match(result.text, /Late passage/u);
  assert.ok(result.text.length <= 120000);
});

function longProse(): FakeElement[] {
  return Array.from(
    { length: 150 },
    () => new FakeElement('p', [new FakeText('prose '.repeat(180))]),
  );
}

void it('uses the located passage for clipped text and assigns protected references within that window', async () => {
  const found = new FakeText('Final chapter');
  const build = (doc: object) => [
    ...Array.from(
      { length: 128 },
      (_, i) =>
        new FakeAnchor(
          'https://example.test/?token=' + String(i),
          [new FakeText('Early')],
          doc,
        ),
    ),
    ...longProse(),
    new FakeElement('p', [found]),
    new FakeAnchor(
      'https://example.test/?token=neverExposed',
      [new FakeText('Destination')],
      doc,
    ),
  ];
  const initial = await runExtraction(build);
  assert.equal(initial.limited_by, 'characters');
  assert.doesNotMatch(initial.text, /Final chapter/u);
  const result = await runExtraction(build, { found });
  assert.match(result.text, /Final chapter/u);
  assert.match(result.text, /Destination .*link_ref:/u);
  assert.doesNotMatch(result.text, /neverExposed/u);
  assert.ok(result.text.length <= 120_000);
});

void it('keeps the located protected label without its destination', async () => {
  const found = new FakeText('Selected label');
  const result = await runExtraction(
    (doc) => [
      ...longProse(),
      new FakeAnchor('https://example.test/?token=neverExposed', [found], doc),
    ],
    { found },
  );
  assert.match(result.text, /Selected label .*link_ref:/u);
  assert.doesNotMatch(result.text, /neverExposed/u);
});

void it('retains a headed result link while filtering consent chrome', async () => {
  const result = await runExtraction((doc) => [
    new FakeElement(
      'aside',
      [
        new FakeElement('h2', [new FakeText('Results')]),
        new FakeElement('p', [
          new FakeText(
            'A descriptive paragraph about this location. '.repeat(6),
          ),
        ]),
        new FakeAnchor(
          'https://example.test/place',
          [new FakeText('Museum address')],
          doc,
        ),
      ],
      { attrs: { class: 'sidebar' } },
    ),
    new FakeElement(
      'div',
      [
        new FakeElement('h2', [new FakeText('Cookie preferences')]),
        new FakeElement('button', [new FakeText('Accept')]),
      ],
      { attrs: { class: 'cookie-sidebar' }, style: { position: 'fixed' } },
    ),
  ]);
  assert.match(result.text, /Museum address/u);
  assert.doesNotMatch(result.text, /Cookie preferences/u);
});
