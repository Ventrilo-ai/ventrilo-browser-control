import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';

import {
  parsePageResult,
  type PageCommand,
} from '../../extension/dom-capture/messages.ts';
import {
  BrowserOperationError,
  browserFailure,
  pageTextSchema,
  type WriteInput,
  type WriteFieldsInput,
  type WriteFieldsResult,
} from '../../src/browser-bridge/index.ts';
import { compilePageFunctions } from './page-functions.ts';

const writeSource = compilePageFunctions(
  [
    'act',
    'answeredBy',
    'failure',
    'inject',
    'observeActionResult',
    'releaseWriteCapture',
    'requireConnection',
    'requireDeliverableText',
    'requireDispatch',
    'requireDocumentAccess',
    'runPicturedBatch',
    'sameGeometry',
    'sameRect',
    'sourceCommand',
    'validateBoundPoint',
    'validateParents',
    'write',
    'writeBoundField',
    'writeFields',
    'writeInputStatus',
    'writeSource',
  ],
  new URL('../../extension/dom-capture/index.ts', import.meta.url),
);

interface WriteTools {
  write: (input: WriteInput, signal?: AbortSignal) => Promise<unknown>;
  writeFields: (
    input: WriteFieldsInput,
    signal?: AbortSignal,
  ) => Promise<WriteFieldsResult>;
}

function isWriteTools(value: unknown): value is WriteTools {
  return (
    typeof value === 'object' &&
    value !== null &&
    'write' in value &&
    typeof value.write === 'function' &&
    'writeFields' in value &&
    typeof value.writeFields === 'function'
  );
}

const viewId = '00000000-0000-4000-8000-000000000001';

function fixture({
  onPrepare = () => undefined,
  onValidate = () => undefined,
  disconnect = false,
  frameX = () => 0,
}: {
  /** Runs while the page prepares a field, before it answers. */
  onPrepare?: (elementId: number) => Promise<void> | undefined;
  /** Runs while the page validates a field for writing. */
  onValidate?: () => void;
  disconnect?: boolean;
  frameX?: () => number;
} = {}) {
  const events: string[] = [];
  let taken = 0;
  const commands: PageCommand[] = [];
  const targets: object[] = [];
  const source = { frame: { documentId: 'editor' }, captureId: 'original' };
  const parent = { frame: { documentId: 'top' }, captureId: 'parent' };
  const rect = { x: 0, y: 0, width: 100, height: 100 };
  const geometry = { rect, clip: rect, width: 100, height: 100 };
  const view = { tab: 1, source: parent };
  const page = { view: 'new observation' };
  const operating = new Map<number, { signal: AbortSignal | undefined }>();
  function route(_view: object, x: number, y: number) {
    return {
      source,
      x,
      y,
      elementId: x,
      parents: [{ source: parent, owner: { elementId: 1, ...geometry }, x, y }],
    };
  }
  const tools: unknown = runInNewContext(
    `${writeSource}\n({write, writeFields})`,
    {
      exports: {},
      Date,
      Error,
      PopupCleanupError: class extends AggregateError {},
      BrowserOperationError,
      browserFailure,
      clearTimeout,
      setTimeout,
      contentRuntimeBuild: 'build',
      contentRuntimeNamespace: '',
      pageEventNames: (namespace: string) => ({
        settle: `settle${namespace}`,
        style: `style${namespace}`,
        focus: `focus${namespace}`,
      }),
      fieldSelectors: {},
      openLink: () => undefined,
      moveLiveTabCursor: () => undefined,
      parsePageResult,
      pageTextSchema,
      performance,
      cleanupCommands: new Set(['release-capture']),
      cleanupGraceMs: 1_000,
      inspectDocument: () => undefined,
      views: new Map([[view.tab, view]]),
      currentView: () => view,
      readFrame: () => view.source.frame,
      operating,
      exclusively: async (
        tab: number,
        signal: AbortSignal | undefined,
        run: () => Promise<unknown>,
      ) => {
        taken += 1;
        operating.set(tab, { signal });
        try {
          return await run();
        } finally {
          operating.delete(tab);
        }
      },
      createCaptureBudget: (tab: number) => ({
        startedAt: performance.now(),
        signal: operating.get(tab)?.signal,
      }),
      requireCaptureBudget: () => undefined,
      injectionUntil: () => Date.now() + 15_000,
      route,
      validatedPoint: route,
      capture: () => page,
      extractText: () => Promise.reject(new Error('unexpected')),
      runInstalledPage: () => undefined,
      readPageExclusions: () => ({ domains: ['excluded.invalid'], pages: [] }),
      excludedPage: () => false,
      chrome: {
        webNavigation: {
          getFrame: ({ documentId }: { documentId: string }) => {
            if (documentId === 'editor') events.push('document checked');
            return {
              documentId,
              documentLifecycle: 'active',
              url: 'https://test.invalid',
            };
          },
        },
        scripting: {
          executeScript: async ({
            target,
            args: [command],
          }: {
            target: { documentIds: string[] };
            args: [PageCommand];
          }) => {
            commands.push(command);
            targets.push(target);
            assert.ok('captureId' in command);
            const documentId =
              command.captureId === 'parent' ? 'top' : 'editor';
            assert.deepEqual([...target.documentIds], [documentId]);
            if (command.type === 'validate-focused-frame')
              events.push('ancestor focus checked');
            if (command.type === 'frame')
              return [
                {
                  documentId,
                  result: {
                    type: 'frame',
                    ...geometry,
                    rect: { ...rect, x: frameX() },
                  },
                },
              ];
            let type = 'validated';
            if (command.type === 'validate-write') onValidate();
            if (command.type === 'validate-native-write')
              type = 'native-write-validated';
            if (command.type === 'prepare-write') {
              events.push(`prepare ${String(command.elementId)}`);
              await onPrepare(command.elementId);
              type = 'write-prepared';
            }
            if (command.type === 'release-capture') {
              events.push(`release ${documentId}`);
              type = 'capture-released';
            }
            if (command.type === 'write') {
              events.push(`dispatch ${String(command.elementId)}`);
              if (disconnect) throw new Error('Chrome lost acknowledgement');
              type = 'written';
            }
            return [{ documentId, result: { type } }];
          },
        },
      },
    },
  );
  assert.ok(isWriteTools(tools));
  return {
    tools,
    events,
    commands,
    targets,
    page,
    /** How many operations have taken the current view. */
    takenViews: () => taken,
  };
}

void it('revalidates the ancestor and document between preparation and dispatch', async () => {
  const { tools, events } = fixture();
  await tools.write({ view: viewId, x: 1, y: 1, text: 'match' });
  assert.deepEqual(events.slice(-4), [
    'prepare 1',
    'ancestor focus checked',
    'document checked',
    'dispatch 1',
  ]);
});

void it('stops if the iframe moves after preparation', async () => {
  let frameX = 0;
  const { tools, events } = fixture({
    frameX: () => frameX,
    onPrepare: () => {
      frameX = 110;
      return undefined;
    },
  });
  await assert.rejects(
    tools.write({ view: viewId, x: 1, y: 1, text: 'write' }),
    (error: unknown) => {
      assert.ok(error instanceof BrowserOperationError);
      assert.match(error.message, /A frame owner changed before input/u);
      assert.equal(error.failure.action?.status, 'unknown');
      return true;
    },
  );
  assert.ok(!events.includes('dispatch 1'));
  assert.deepEqual(events.slice(-2), ['prepare 1', 'ancestor focus checked']);
});

void it('delivers the text only in the write command to the bound document', async () => {
  const { tools, commands, targets } = fixture();
  const text = 'exact requested text';
  await tools.write({ view: viewId, x: 1, y: 1, text });
  const carrying = commands.filter((command) =>
    JSON.stringify(command).includes(text),
  );
  assert.equal(carrying.length, 1);
  const [written] = carrying;
  assert.ok(written?.type === 'write');
  assert.equal(written.text, text);
  // One document and nothing wider, such as every frame of the tab.
  assert.deepEqual(
    JSON.parse(JSON.stringify(targets[commands.indexOf(written)])),
    { tabId: 1, documentIds: ['editor'] },
  );
});

void it('focuses nothing if the iframe moves while the field validates', async () => {
  let frameX = 0;
  const { tools, events } = fixture({
    frameX: () => frameX,
    onValidate: () => {
      frameX = 110;
    },
  });
  await assert.rejects(
    tools.write({ view: viewId, x: 1, y: 1, text: 'write' }),
    (error: unknown) => {
      assert.ok(error instanceof BrowserOperationError);
      assert.match(error.message, /A frame owner changed before input/u);
      assert.equal(error.failure.action?.status, 'not-attempted');
      return true;
    },
  );
  assert.ok(!events.some((event) => /^(prepare|dispatch) /u.test(event)));
});

// Chrome would deliver U+FFFD in place of half a surrogate pair.
void it('refuses text that Chrome would alter in delivery and keeps the view', async () => {
  const { tools, commands, takenViews } = fixture();
  for (const refused of [
    tools.write({ view: viewId, x: 1, y: 1, text: 'half \ud83d pair' }),
    tools.writeFields({
      view: viewId,
      fields: [
        { x: 1, y: 1, text: 'first' },
        { x: 2, y: 1, text: 'low \ude00 alone' },
      ],
    }),
  ])
    await assert.rejects(refused, (error: unknown) => {
      assert.ok(error instanceof BrowserOperationError);
      assert.match(error.message, /unpaired surrogate/u);
      assert.equal(error.failure.action?.status, 'not-attempted');
      return true;
    });
  // Nothing reached the page, and the view is still there to write to.
  assert.deepEqual(commands, []);
  assert.equal(takenViews(), 0);
  // A whole pair is ordinary text.
  await tools.write({ view: viewId, x: 1, y: 1, text: 'whole \u{1f600} pair' });
  assert.ok(commands.some(({ type }) => type === 'write'));
  assert.equal(takenViews(), 1);
});

void it('sends an empty replacement through the same write command', async () => {
  const { tools, commands } = fixture();
  await tools.write({ view: viewId, x: 1, y: 1, text: '' });
  const written = commands.find((command) => command.type === 'write');
  assert.ok(written?.type === 'write');
  assert.equal(written.text, '');
});

void it('reports uncertain input if Chrome loses the result after dispatch', async () => {
  const { tools, events } = fixture({ disconnect: true });
  await assert.rejects(
    tools.write({ view: viewId, x: 1, y: 1, text: 'write' }),
    (error: unknown) => {
      assert.ok(error instanceof BrowserOperationError);
      assert.equal(error.failure.action?.status, 'unknown');
      return true;
    },
  );
  assert.equal(events.at(-1), 'dispatch 1');
});

void it('retains sent receipts and stops the batch when a later field fails after preparation', async () => {
  let frameX = 0;
  const { tools, events, page } = fixture({
    frameX: () => frameX,
    onPrepare: (elementId) => {
      if (elementId === 2) frameX = 110;
      return undefined;
    },
  });
  const result = await tools.writeFields({
    view: viewId,
    fields: [
      { x: 1, y: 1, text: 'first' },
      { x: 2, y: 1, text: 'second' },
      { x: 3, y: 1, text: 'third' },
    ],
  });
  assert.equal(result.state, 'stopped');
  assert.equal(result.field, 1);
  assert.equal(result.page, page);
  // One uncertain field makes the batch uncertain, whatever was sent before.
  assert.equal(result.failure.action?.status, 'unknown');
  assert.deepEqual(
    Array.from(result.fields, ({ input }) => input),
    ['sent', 'unknown', 'not_sent'],
  );
  assert.deepEqual(
    events.filter((event) => /^(prepare|dispatch) /u.test(event)),
    ['prepare 1', 'dispatch 1', 'prepare 2'],
  );
});

void it('releases prepared captures and stops later writes after the connection ends', async () => {
  const connection = new AbortController();
  const preparation = Promise.withResolvers<undefined>();
  const started = Promise.withResolvers<undefined>();
  const { tools, events } = fixture({
    onPrepare: (elementId) => {
      if (elementId !== 2) return undefined;
      started.resolve(undefined);
      return preparation.promise;
    },
  });
  const operation = tools.writeFields(
    {
      view: viewId,
      fields: [
        { x: 1, y: 1, text: 'first' },
        { x: 2, y: 1, text: 'second' },
        { x: 3, y: 1, text: 'third' },
      ],
    },
    connection.signal,
  );
  await started.promise;
  connection.abort(new Error('Browser removed.'));
  preparation.resolve(undefined);
  const result = await operation;
  assert.equal(result.state, 'stopped');
  assert.equal(result.field, 1);
  assert.equal(result.page, null);
  assert.deepEqual(
    Array.from(result.fields, ({ input }) => input),
    ['sent', 'unknown', 'not_sent'],
  );
  assert.deepEqual(
    events.filter((event) => /^(dispatch|release) /u.test(event)),
    ['dispatch 1', 'release editor', 'release top'],
  );
  assert.ok(!events.includes('prepare 3'));
});
