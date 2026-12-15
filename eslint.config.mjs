import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

const moduleSyntaxRestrictions = [
  {
    selector: "ImportExpression[source.type!='Literal']",
    message: 'Use explicit import targets so boundaries remain inspectable.',
  },
  {
    selector: 'ExportAllDeclaration',
    message: 'Export a deliberate public interface using named exports.',
  },
];

// Interfaces a <form> or HTMLDocument satisfies. A form's named controls
// (`form.matches`) and a document's named elements (`document.body`,
// `document.querySelectorAll`) replace built-in members on the instance via
// [LegacyOverrideBuiltIns], so Capture reads their members through the DOM
// interface prototypes; see extension/dom-capture/element-members.ts.
const FORM_INTERFACES = new Set([
  'ChildNode',
  'Element',
  'EventTarget',
  'HTMLElement',
  'HTMLFormElement',
  'Node',
  'ParentNode',
]);

const DOCUMENT_INTERFACES = new Set([
  'Document',
  'HTMLDocument',
  'DocumentOrShadowRoot',
  'NonElementParentNode',
]);

const pageElementMembers = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      direct:
        "A form's named controls can replace '{{name}}' on this value. Read it through the interface prototype (extension/dom-capture/element-members.ts).",
      documentDirect:
        "An HTML document's named elements can replace '{{name}}' on this value. Read it through Document/Node/EventTarget.prototype (extension/dom-capture/element-members.ts).",
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    const checker = services.program.getTypeChecker();
    function receiverParts(node) {
      const type = services.getTypeAtLocation(node);
      const bound = checker.getBaseConstraintOfType(type) ?? type;
      return bound.isUnion() ? bound.types : [bound];
    }
    function reportIfClobberable(receiver, reportNode) {
      const parts = receiverParts(receiver);
      if (parts.some((part) => DOCUMENT_INTERFACES.has(part.symbol?.name))) {
        context.report({
          node: reportNode,
          messageId: 'documentDirect',
          data: { name: context.sourceCode.getText(reportNode) },
        });
        return;
      }
      if (parts.some((part) => FORM_INTERFACES.has(part.symbol?.name)))
        context.report({
          node: reportNode,
          messageId: 'direct',
          data: { name: context.sourceCode.getText(reportNode) },
        });
    }
    return {
      MemberExpression(node) {
        const receiver = node.object;
        // Element.prototype.matches and Document.prototype.querySelectorAll
        // are the prototype reads this rule asks for.
        if (
          receiver.type === 'MemberExpression' &&
          receiver.property.type === 'Identifier' &&
          receiver.property.name === 'prototype'
        )
          return;
        reportIfClobberable(receiver, node.property);
      },
      VariableDeclarator(node) {
        if (node.id.type === 'ObjectPattern' && node.init !== null)
          reportIfClobberable(node.init, node.id);
      },
    };
  },
};

export default defineConfig(
  globalIgnores([
    'node_modules/',
    'dist/',
    '.wrangler/',
    'output/',
    '**/logs/',
  ]),
  {
    linterOptions: {
      noInlineConfig: true,
      reportUnusedDisableDirectives: 'error',
    },
  },
  js.configs.recommended,
  {
    files: ['**/*.{js,mjs,cjs,ts,tsx}'],
    rules: {
      'max-depth': ['error', 3],
      'max-nested-callbacks': ['error', 2],
      'no-nested-ternary': 'error',
      'no-restricted-syntax': ['error', ...moduleSyntaxRestrictions],
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      tseslint.configs.strictTypeChecked,
      tseslint.configs.stylisticTypeChecked,
    ],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-check': false,
          'ts-expect-error': true,
          'ts-ignore': true,
          'ts-nocheck': true,
        },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/explicit-module-boundary-types': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/no-unsafe-type-assertion': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
    },
  },
  {
    files: [
      'extension/dom-capture/page.ts',
      'extension/dom-capture/scheduler.ts',
      'extension/dom-capture/popup.ts',
      'extension/dom-capture/upload.ts',
      'extension/dom-capture/text.ts',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...moduleSyntaxRestrictions,
        {
          selector: "ImportDeclaration[importKind!='type']",
          message:
            'Chrome serializes only the injected function. Keep imports type-only and runtime dependencies inside that function.',
        },
        {
          selector: 'ImportExpression',
          message:
            'Injected functions must not acquire runtime dependencies through dynamic imports.',
        },
      ],
    },
  },
  {
    files: ['extension/dom-capture/**/*.ts'],
    ignores: [
      'extension/dom-capture/element-members.ts',
      'extension/dom-capture/offscreen.ts',
      'extension/dom-capture/renderer.ts',
    ],
    plugins: {
      capture: { rules: { 'page-element-members': pageElementMembers } },
    },
    rules: { 'capture/page-element-members': 'error' },
  },
  {
    files: ['extension/dom-capture/page.ts'],
    rules: {
      // Native insertion and deletion require this deprecated DOM API.
      // Keep all other deprecated APIs rejected, including in these files.
      '@typescript-eslint/no-deprecated': [
        'error',
        { allow: [{ from: 'lib', name: 'execCommand' }] },
      ],
    },
  },
);
