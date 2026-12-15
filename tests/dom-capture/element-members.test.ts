import assert from 'node:assert/strict';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { buildSync } from 'esbuild';

const compiled = buildSync({
  entryPoints: [
    fileURLToPath(
      new URL(
        '../../extension/dom-capture/element-members.ts',
        import.meta.url,
      ),
    ),
  ],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'members',
}).outputFiles[0];
assert.ok(compiled);
const source = compiled.text;

const NODE = {
  childNodes: ['text'],
  parentElement: 'parent',
  ownerDocument: 'document',
  baseURI: 'https://page.example/',
};
const ELEMENT = {
  localName: 'form',
  namespaceURI: 'http://www.w3.org/1999/xhtml',
  bounds: 'bounds',
};

// Members live on the interface prototypes, as the DOM defines them.
class FakeNode {
  get childNodes(): string[] {
    return NODE.childNodes;
  }
  get parentElement(): string {
    return NODE.parentElement;
  }
  get ownerDocument(): string {
    return NODE.ownerDocument;
  }
  get baseURI(): string {
    return NODE.baseURI;
  }
}
class FakeElement extends FakeNode {
  get localName(): string {
    return ELEMENT.localName;
  }
  get namespaceURI(): string {
    return ELEMENT.namespaceURI;
  }
  getAttribute(name: string): string | null {
    return name === 'id' ? 'checkout' : null;
  }
  hasAttribute(name: string): boolean {
    return name === 'id';
  }
  matches(selectors: string): boolean {
    return selectors === 'form';
  }
  getBoundingClientRect(): string {
    return ELEMENT.bounds;
  }
}

const SHADOWED = [
  'childNodes',
  'parentElement',
  'ownerDocument',
  'baseURI',
  'localName',
  'namespaceURI',
  'getAttribute',
  'hasAttribute',
  'matches',
  'getBoundingClientRect',
];

void it('reads the members a form control shadows through the prototypes', () => {
  // A form's named controls are own properties that replace its members.
  const control = { control: true };
  const form = new FakeElement();
  for (const name of SHADOWED)
    Object.defineProperty(form, name, { value: control });
  assert.equal(Reflect.get(form, 'matches'), control);
  assert.equal(Reflect.get(form, 'childNodes'), control);

  const read: unknown = runInNewContext(
    `${source}
    JSON.stringify([
      members.ofElement(form, 'localName'),
      members.ofElement(form, 'namespaceURI'),
      members.ofNode(form, 'parentElement'),
      Array.from(members.ofNode(form, 'childNodes')),
      members.ofHTMLElement(form, 'ownerDocument'),
      members.ofNode(form, 'baseURI'),
      members.attributeOf(form, 'id'),
      members.attributeOf(form, 'name'),
      members.hasAttribute(form, 'id'),
      members.matchesSelector(form, 'form'),
      members.boundsOf(form),
    ])`,
    { Node: FakeNode, Element: FakeElement, HTMLElement: FakeElement, form },
  );
  assert.equal(
    read,
    JSON.stringify([
      ELEMENT.localName,
      ELEMENT.namespaceURI,
      NODE.parentElement,
      NODE.childNodes,
      NODE.ownerDocument,
      NODE.baseURI,
      'checkout',
      null,
      true,
      true,
      ELEMENT.bounds,
    ]),
  );
});

void it('reads Document members through Document.prototype even when named elements clobber own properties', async () => {
  const { createDocumentElement, ofDocument, queryAll } =
    await import('../../extension/dom-capture/element-members.ts');
  const { withGlobals } = await import('./page-functions.ts');

  const realBody = { real: 'body' };
  const realHtml = { real: 'html' };
  const clobberImg = { tagName: 'IMG', clobbered: true };

  class FakeDocument {
    get body(): unknown {
      return realBody;
    }
    get documentElement(): unknown {
      return realHtml;
    }
    querySelectorAll(selector: string): unknown {
      return [{ matched: selector }];
    }
    createElement(tag: string): unknown {
      return { tag };
    }
  }

  const doc = new FakeDocument();
  for (const name of [
    'body',
    'documentElement',
    'querySelectorAll',
    'createElement',
  ]) {
    Object.defineProperty(doc, name, { value: clobberImg, configurable: true });
  }

  await withGlobals({ Document: FakeDocument }, () => {
    const typedDoc: unknown = doc;
    // Narrow via runtime check against the stubbed Document class.
    assert.ok(typedDoc instanceof FakeDocument);
    assert.equal(Reflect.apply(ofDocument, null, [doc, 'body']), realBody);
    assert.equal(
      Reflect.apply(ofDocument, null, [doc, 'documentElement']),
      realHtml,
    );
    assert.deepEqual(Reflect.apply(queryAll, null, [doc, 'div']), [
      { matched: 'div' },
    ]);
    assert.deepEqual(
      Reflect.apply(createDocumentElement, null, [doc, 'span']),
      { tag: 'span' },
    );
  });
});
