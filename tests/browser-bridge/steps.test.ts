import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  clickInputSchema,
  clickSequenceInputSchema,
  pageTextSchema,
  pressKeyInputSchema,
  runStepsInputSchema,
  writeFieldsInputSchema,
  writeInputSchema,
} from '../../src/browser-bridge/index.ts';

const view = '6f0e3c0a-5a0b-4c58-9d0f-0f6f5a1f2b3c';

void it('accepts the keys whose effect can be sent and refuses the others', () => {
  for (const key of ['Enter', 'Escape', 'ArrowDown', 'Backspace', 'PageUp'])
    assert.equal(
      pressKeyInputSchema.safeParse({ view, x: 1, y: 2, key }).success,
      true,
    );
  // Focus traversal, activation and text entry have no reproducible default.
  for (const key of ['Tab', ' ', 'Space', 'a', 'enter', 'F5', ''])
    assert.equal(
      pressKeyInputSchema.safeParse({ view, x: 1, y: 2, key }).success,
      false,
    );
});

void it('accepts mixed steps whose keys follow a pictured target', () => {
  assert.equal(
    runStepsInputSchema.safeParse({
      view,
      steps: [
        { action: 'write', x: 10, y: 20, text: 'shoes' },
        { action: 'key', key: 'Enter' },
        { action: 'click', x: 30, y: 40 },
        { action: 'key', key: 'Escape' },
      ],
    }).success,
    true,
  );
});

void it('refuses a leading key, coordinates on a key, and oversized batches', () => {
  const refused: unknown[] = [
    [{ action: 'key', key: 'Enter' }],
    [
      { action: 'click', x: 1, y: 1 },
      { action: 'key', key: 'Enter', x: 1, y: 1 },
    ],
    [{ action: 'write', x: 1, y: 1 }],
    [{ action: 'scroll', x: 1, y: 1, direction: 'down' }],
    [],
    Array.from({ length: 9 }, () => ({ action: 'click', x: 1, y: 1 })),
  ];
  for (const steps of refused)
    assert.equal(runStepsInputSchema.safeParse({ view, steps }).success, false);
});

void it('accepts semantic label targeting, tab-only calls, observe modes, and read_text steps while refusing invalid mixes', () => {
  assert.equal(
    clickInputSchema.safeParse({ tab: 7, label: 'Search', observe: 'text' })
      .success,
    true,
  );
  assert.equal(
    writeInputSchema.safeParse({
      tab: 7,
      label: 'Search',
      text: 'Tiger Nixon',
      observe: 'text',
    }).success,
    true,
  );
  assert.equal(
    writeFieldsInputSchema.safeParse({
      tab: 7,
      fields: [{ label: 'Search', text: '' }],
      observe: 'text',
    }).success,
    true,
  );
  assert.equal(
    clickSequenceInputSchema.safeParse({
      view,
      targets: [{ label: 'Filter' }, { label: 'Apply' }],
      observe: 'text',
    }).success,
    true,
  );
  assert.equal(
    pressKeyInputSchema.safeParse({
      view,
      x: 1,
      y: 2,
      key: 'Enter',
      observe: 'text',
    }).success,
    true,
  );
  assert.equal(
    runStepsInputSchema.safeParse({
      tab: 7,
      observe: 'text',
      steps: [
        { action: 'write', label: 'Search', text: 'zzz' },
        { action: 'read_text' },
        { action: 'write', label: 'Search', text: '' },
        { action: 'key', key: 'Enter' },
        { action: 'read_text' },
      ],
    }).success,
    true,
  );

  assert.equal(
    clickInputSchema.safeParse({ view, label: 'Search' }).success,
    true,
  );
  assert.equal(
    writeInputSchema.safeParse({
      view,
      label: 'Search',
      text: 'Tiger Nixon',
    }).success,
    true,
  );
  assert.equal(
    writeFieldsInputSchema.safeParse({
      view,
      fields: [
        { x: 1, y: 2, text: 'Ada' },
        { label: 'Email', text: 'ada@example.test' },
      ],
    }).success,
    true,
  );
  assert.equal(
    runStepsInputSchema.safeParse({
      view,
      steps: [
        { action: 'click', x: 1, y: 2 },
        { action: 'write', label: 'Search', text: 'Tiger' },
      ],
    }).success,
    true,
  );

  // Refused mixed/invalid forms.
  const invalidTargets: readonly { readonly success: boolean }[] = [
    clickInputSchema.safeParse({ tab: 7, x: 1, y: 2 }),
    clickInputSchema.safeParse({ view, tab: 7, label: 'Search' }),
    clickInputSchema.safeParse({ label: 'Search' }),
    clickInputSchema.safeParse({ x: 1, y: 2 }),
    clickInputSchema.safeParse({ view, tab: 7, x: 1, y: 2 }),
    clickInputSchema.safeParse({ view, x: 1 }),
    clickInputSchema.safeParse({ view, x: 1, y: 2, label: 'Search' }),
    writeInputSchema.safeParse({ tab: 7, x: 1, y: 2, text: 'hi' }),
    writeInputSchema.safeParse({ view, tab: 7, label: 'Search', text: 'hi' }),
    writeInputSchema.safeParse({ label: 'Search', text: 'hi' }),
    writeInputSchema.safeParse({ x: 1, y: 2, text: 'hi' }),
    writeInputSchema.safeParse({ view, tab: 7, x: 1, y: 2, text: 'hi' }),
    writeInputSchema.safeParse({ view, x: 1, text: 'hi' }),
    writeFieldsInputSchema.safeParse({
      view,
      tab: 7,
      fields: [{ label: 'Name', text: 'Ada' }],
    }),
    writeFieldsInputSchema.safeParse({
      fields: [{ label: 'Name', text: 'Ada' }],
    }),
    writeFieldsInputSchema.safeParse({
      view,
      fields: [{ x: 1, text: 'Ada' }],
    }),
    writeFieldsInputSchema.safeParse({
      view,
      fields: [{ x: 1, y: 2, label: 'Name', text: 'Ada' }],
    }),
    runStepsInputSchema.safeParse({
      view,
      tab: 7,
      steps: [{ action: 'click', label: 'Search' }],
    }),
    runStepsInputSchema.safeParse({
      steps: [{ action: 'click', label: 'Search' }],
    }),
  ];
  for (const parsed of invalidTargets) assert.equal(parsed.success, false);
  assert.equal(
    writeFieldsInputSchema.safeParse({
      tab: 7,
      fields: [{ x: 1, y: 2, text: 'hi' }],
    }).success,
    false,
  );
  assert.equal(
    runStepsInputSchema.safeParse({
      tab: 7,
      steps: [{ action: 'click', x: 1, y: 2 }],
    }).success,
    false,
  );
  assert.equal(
    runStepsInputSchema.safeParse({
      tab: 7,
      steps: [{ action: 'read_text' }, { action: 'key', key: 'Enter' }],
    }).success,
    false,
  );
  assert.equal(
    runStepsInputSchema.safeParse({
      view,
      steps: [
        { action: 'click', label: 'Edit' },
        { action: 'click', x: 1, y: 2 },
      ],
    }).success,
    false,
  );
  assert.equal(
    runStepsInputSchema.safeParse({
      view,
      steps: [
        { action: 'read_text' },
        { action: 'write', x: 1, y: 2, text: 'a' },
      ],
    }).success,
    false,
  );
  assert.equal(
    writeFieldsInputSchema.safeParse({
      view,
      fields: [
        { label: 'Name', text: 'Ada' },
        { x: 1, y: 2, text: 'Lovelace' },
      ],
    }).success,
    false,
  );

  // PageText preserves optional openedTabs for popup tracking in text mode.
  assert.equal(
    pageTextSchema.safeParse({
      mode: 'text',
      url: 'https://example.test/',
      title: 'Example',
      text: 'Result',
      scope: 'loaded_top_document',
      limited_by: 'none',
      omitted_subtrees: {
        hidden: 0,
        chrome: 0,
        embedded_documents: 0,
        graphics: 0,
      },
      openedTabs: [12],
    }).success,
    true,
  );
});
