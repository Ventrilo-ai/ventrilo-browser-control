import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import ts from 'typescript';

// Tests can exercise browser functions with their own runtime collaborators.
export function compilePageFunctions(
  names: readonly string[],
  url = new URL('../../extension/dom-capture/page.ts', import.meta.url),
): string {
  const source = readFileSync(url, 'utf8');
  const file = ts.createSourceFile(
    url.pathname,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const selected = new Set(names);
  const functions: string[] = [];
  function visit(node: ts.Node): void {
    if (
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
      node.name !== undefined &&
      selected.has(node.name.text)
    )
      functions.push(node.getText(file));
    else if (
      ts.isVariableStatement(node) &&
      node.declarationList.declarations.some(
        (declaration) =>
          ts.isIdentifier(declaration.name) &&
          selected.has(declaration.name.text),
      )
    )
      functions.push(node.getText(file));
    ts.forEachChild(node, visit);
  }
  visit(file);
  assert.equal(functions.length, selected.size);
  return ts.transpileModule(functions.join('\n'), {
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.CommonJS,
    },
  }).outputText;
}

// inspectDocument reads the members of page elements through their interface
// prototypes, with these nested readers. Test fakes keep their members on the
// instance, so a fake's context takes plain reads in their place.
export const directMembers = {
  ofNode: (node: object, key: string): unknown => Reflect.get(node, key),
  ofElement: (element: object, key: string): unknown =>
    Reflect.get(element, key),
  ofHTMLElement: (element: object, key: string): unknown =>
    Reflect.get(element, key),
  ofDocument: (doc: object, key: string): unknown => Reflect.get(doc, key),
  queryRootAll: (
    root: { querySelectorAll: (selectors: string) => unknown },
    selectors: string,
  ): unknown => root.querySelectorAll(selectors),
  rootActiveElement: (root: object): unknown =>
    Reflect.get(root, 'activeElement'),
  rootElementById: (
    root: { getElementById: (id: string) => unknown },
    id: string,
  ): unknown => root.getElementById(id),
  rootElementFromPoint: (
    root: { elementFromPoint: (x: number, y: number) => unknown },
    x: number,
    y: number,
  ): unknown => root.elementFromPoint(x, y),
  rootElementsFromPoint: (
    root: { elementsFromPoint: (x: number, y: number) => unknown },
    x: number,
    y: number,
  ): unknown => root.elementsFromPoint(x, y),
  createDocTreeWalker: (
    doc: {
      createTreeWalker: (
        root: unknown,
        whatToShow?: unknown,
        filter?: unknown,
      ) => unknown;
    },
    root: unknown,
    whatToShow?: unknown,
    filter?: unknown,
  ): unknown => doc.createTreeWalker(root, whatToShow, filter),
  createDocRange: (doc: { createRange: () => unknown }): unknown =>
    doc.createRange(),
  docGetSelection: (doc: { getSelection: () => unknown }): unknown =>
    doc.getSelection(),
  docExecCommand: (
    doc: {
      execCommand: (
        commandId: string,
        showUI?: boolean,
        value?: string,
      ) => unknown;
    },
    commandId: string,
    showUI?: boolean,
    value?: string,
  ): unknown => doc.execCommand(commandId, showUI, value),
  docCaretPositionFromPoint: (
    doc: { caretPositionFromPoint: (x: number, y: number) => unknown },
    x: number,
    y: number,
  ): unknown => doc.caretPositionFromPoint(x, y),
  rootOf: (node: { getRootNode: () => unknown }): unknown => node.getRootNode(),
  attributeOf: (
    element: { getAttribute: (name: string) => unknown },
    name: string,
  ): unknown => element.getAttribute(name),
  hasAttribute: (
    element: { hasAttribute: (name: string) => unknown },
    name: string,
  ): unknown => element.hasAttribute(name),
  matchesSelector: (
    element: { matches: (selectors: string) => unknown },
    selectors: string,
  ): unknown => element.matches(selectors),
  dispatch: (
    target: { dispatchEvent: (event: unknown) => unknown },
    event: unknown,
  ): unknown => target.dispatchEvent(event),
  focusOn: (element: { focus: (options: object) => void }): void => {
    element.focus({ preventScroll: true });
  },
};

/** Temporarily installs global test stubs and restores exact descriptors in `finally`. */
export async function withGlobals<T>(
  overrides: Readonly<Record<string, unknown>>,
  run: () => Promise<T> | T,
): Promise<T> {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value,
      writable: true,
      configurable: true,
    });
  }
  try {
    return await run();
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor === undefined) {
        Reflect.deleteProperty(globalThis, key);
      } else {
        Object.defineProperty(globalThis, key, descriptor);
      }
    }
  }
}

export function fakeDomInterface(): { readonly prototype: object } {
  const proto: Record<PropertyKey, unknown> = new Proxy(
    {},
    {
      get(_target, key, receiver: unknown) {
        if (
          receiver !== proto &&
          typeof receiver === 'object' &&
          receiver !== null
        ) {
          for (
            let cur: object | null = receiver;
            cur !== null && cur !== proto;
            cur = Reflect.getPrototypeOf(cur)
          ) {
            const desc = Object.getOwnPropertyDescriptor(cur, key);
            if (desc === undefined) continue;
            const getter: unknown = Reflect.get(desc, 'get');
            if (typeof getter === 'function') {
              const applied: unknown = Reflect.apply(getter, receiver, []);
              return applied;
            }
            const value: unknown = Reflect.get(desc, 'value');
            return value;
          }
          if (!Object.hasOwn(receiver, 'constructor')) return undefined;
        }
        return function (this: object, ...args: unknown[]): unknown {
          const member: unknown = Reflect.get(this, key);
          return typeof member === 'function'
            ? Reflect.apply(member, this, args)
            : member;
        };
      },
      set(_target, key, value, receiver: unknown) {
        if (
          receiver !== proto &&
          typeof receiver === 'object' &&
          receiver !== null
        ) {
          Object.defineProperty(receiver, key, {
            value,
            writable: true,
            enumerable: true,
            configurable: true,
          });
          return true;
        }
        return false;
      },
    },
  );
  return { prototype: proto };
}

export const fakeDocumentGlobal = fakeDomInterface();

export const fakeDomGlobals = {
  Document: fakeDocumentGlobal,
  Node: fakeDomInterface(),
  Element: fakeDomInterface(),
  HTMLElement: fakeDomInterface(),
  EventTarget: fakeDomInterface(),
};
