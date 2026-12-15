import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { compilePageFunctions, directMembers } from './page-functions.ts';

const findSource = compilePageFunctions([
  'changesScrollAxes',
  'clientBox',
  'findCheckpoint',
  'clipFindOverflow',
  'clipsOverflow',
  'findClipFor',
  'hasFindBox',
  'hasKnownFindGeometry',
  'intersect',
  'findScrollPath',
  'findTextInDocument',
  'nearestScrollDelta',
  'revealFindMatch',
  'revealFindOwner',
  'revealFindRange',
]);

function isFind(value: unknown): value is () => Promise<unknown> {
  return typeof value === 'function';
}

class Scroller {
  readonly isConnected = true;
  readonly clientHeight = 100;
  readonly scrollHeight = 2000;
  readonly clientWidth = 100;
  readonly scrollWidth = 2000;
  readonly currentCSSZoom = 1;
  readonly clientLeft = 0;
  readonly clientTop = 0;
  scrollLeft = 0;
  scrollTop = 0;
  pendingScroll: number | null = null;
  ownerReveals = 0;

  getBoundingClientRect(): object {
    return { x: 0, y: 0, width: 100, height: 100 };
  }

  scrollIntoView(): void {
    this.ownerReveals++;
  }

  scrollBy(options: { readonly left: number; readonly top: number }): void {
    this.scrollLeft += options.left;
    this.scrollTop += options.top;
  }

  scrollTo(options: { readonly left: number; readonly top: number }): void {
    this.pendingScroll = null;
    this.scrollLeft = options.left;
    this.scrollTop = options.top;
  }
}

function fixture(
  queries: readonly ('public' | 'private')[],
  {
    nativeReveal = true,
    privateLayout,
    directShadowText = false,
    boundsKnown = true,
  }: {
    nativeReveal?: boolean;
    privateLayout?: 'fixed' | 'boxless-fixed';
    directShadowText?: boolean;
    boundsKnown?: boolean;
  } = {},
) {
  const viewport = new Scroller();
  const privateScroller = new Scroller();
  const unrelatedScroller = new Scroller();
  const boxlessAncestor = new Scroller();
  const target = nativeReveal ? viewport : new Scroller();
  class Text {
    readonly parentElement = null;
  }
  const publicMatch = {
    kind: 'range',
    range: { startContainer: directShadowText ? new Text() : target },
  };
  const privateMatch = {
    kind: 'range',
    range: { startContainer: privateScroller },
  };
  let selection: typeof publicMatch | null = null;
  const session: {
    readonly id: string;
    readonly binding: { readonly shadows: readonly object[] };
    result: { readonly revealError: string | null } | null;
  } = { id: 'fixture', binding: { shadows: [] }, result: null };
  const results = queries.values();
  const browserWindow = {
    get parent() {
      return browserWindow;
    },
    find: () => {
      switch (results.next().value) {
        case 'public':
          selection = publicMatch;
          if (nativeReveal) viewport.scrollTop = 1200;
          return true;
        case 'private':
          selection = privateMatch;
          privateScroller.pendingScroll = 900;
          return true;
        case undefined:
          return false;
      }
    },
  };
  function matchRect() {
    const left = (nativeReveal ? 0 : 450) - target.scrollLeft;
    const top = 1200 - target.scrollTop;
    return {
      left,
      right: left + 50,
      top,
      bottom: top + 20,
      width: 50,
      height: 20,
    };
  }
  const find: unknown = runInNewContext(
    `${findSource}\n(() => findTextInDocument('fixture', 'target'))`,
    {
      ...directMembers,
      Element: Scroller,
      Text,
      document: {
        documentElement: viewport,
        scrollingElement: viewport,
        querySelectorAll: () => [
          ...new Set([viewport, target, privateScroller, unrelatedScroller]),
        ],
      },
      window: browserWindow,
      parentOf: (element: Scroller | Text) => {
        if (element instanceof Text) return target;
        if (element === viewport) return null;
        if (element === boxlessAncestor) return unrelatedScroller;
        if (element === privateScroller && privateLayout === 'boxless-fixed')
          return boxlessAncestor;
        return privateLayout === 'fixed' && element === privateScroller
          ? unrelatedScroller
          : viewport;
      },
      currentFind: () => session,
      nativeFindMatch: () => selection,
      getSelection: () => ({
        removeAllRanges: () => {
          selection = null;
        },
      }),
      inspectFind: () => {
        const rect = matchRect();
        return {
          ...session.result,
          boundsKnown,
          visible: selection !== null,
          inView: rect.right <= 100 && rect.bottom <= 100,
        };
      },
      findRangeFragments: (range: typeof publicMatch.range) => [
        {
          owner:
            range.startContainer instanceof Text
              ? target
              : range.startContainer,
          rects: [matchRect()],
          range: { getClientRects: () => [matchRect()] },
        },
      ],
      fieldAncestor: (owner: Scroller) => owner === privateScroller,
      sameFindMatch: (left: object, right: object) => left === right,
      focusedElement: () => null,
      styleOf: (node: Scroller) => ({
        scrollBehavior:
          node === viewport || node === target ? 'auto' : 'smooth',
        transform: 'none',
        rotate: node === target ? '0deg' : 'none',
        scale: node === target ? '1' : 'none',
        perspective: 'none',
        display: node === boxlessAncestor ? 'contents' : 'block',
        overflowX: 'auto',
        overflowY: 'auto',
        position:
          node === boxlessAncestor ||
          (privateLayout === 'fixed' && node === privateScroller)
            ? 'fixed'
            : 'static',
      }),
      isTopLayer: () => false,
      isLiveOverlayHost: () => false,
      setLiveOverlayHiddenForFind: () => undefined,
      establishesFixedContainer: () => false,
      viewportOverflowOwner: () => viewport,
      findOwnerVisible: () => true,
      scrollAxes: () => ({ x: true, y: true }),
      clipFor: () => ({ x: 0, y: 0, width: 100, height: 100 }),
      boundsOf: () => ({ x: 0, y: 0, width: 100, height: 100 }),
      fields: { sensitive: '' },
      inputState: { invoked: false },
      requireObservableDocument: () => undefined,
      withinBudget: () => undefined,
      discardCapture: () => undefined,
      resetMeasurements: () => undefined,
      settleStyle: () => Promise.resolve(),
    },
  );
  if (!isFind(find)) throw new Error('Find command was not built.');
  return {
    find: async () => {
      const receipt = await find();
      assert.ok(
        typeof receipt === 'object' &&
          receipt !== null &&
          'revealError' in receipt,
      );
      assert.equal(receipt.revealError, null);
    },
    viewport,
    target,
    privateScroller,
    unrelatedScroller,
    selection: () => selection,
    publicMatch,
  };
}

void it('keeps the accepted range scroll inside an already visible owner', async () => {
  const page = fixture(['public']);
  await page.find();
  assert.equal(page.viewport.scrollTop, 1200);
  assert.equal(page.selection(), page.publicMatch);
});

void it('scrolls both axes to reveal a range in a nested oversized owner with neutral transforms', async () => {
  const page = fixture(['public'], { nativeReveal: false });
  await page.find();
  assert.equal(page.target.scrollTop, 1120);
  assert.equal(page.target.scrollLeft, 400);
  assert.equal(page.viewport.scrollTop, 0);
  assert.equal(page.viewport.scrollLeft, 0);
  assert.equal(page.selection(), page.publicMatch);
});

void it('reveals a text node directly inside a shadow root via its host', async () => {
  const page = fixture(['public'], {
    nativeReveal: false,
    directShadowText: true,
  });
  await page.find();
  assert.equal(page.target.scrollTop, 1120);
  assert.equal(page.target.scrollLeft, 400);
  assert.equal(page.selection(), page.publicMatch);
});

void it('uses native owner reveal when exact range bounds are unavailable', async () => {
  const page = fixture(['public'], { nativeReveal: false, boundsKnown: false });
  await page.find();
  assert.equal(page.target.ownerReveals, 1);
  assert.equal(page.target.scrollTop, 0);
  assert.equal(page.target.scrollLeft, 0);
});

void it('preserves a feed animation outside a fixed private match before revealing a public match', async () => {
  const page = fixture(['private', 'public'], { privateLayout: 'fixed' });
  page.unrelatedScroller.pendingScroll = 700;
  await page.find();
  assert.equal(page.privateScroller.pendingScroll, null);
  assert.equal(page.privateScroller.scrollTop, 0);
  assert.equal(page.unrelatedScroller.pendingScroll, 700);
  assert.equal(page.viewport.scrollTop, 1200);
  assert.equal(page.selection(), page.publicMatch);
});

void it('restores the original selection and offsets after private-only matches', async () => {
  const page = fixture(['private', 'private']);
  await page.find();
  assert.equal(page.privateScroller.pendingScroll, null);
  assert.equal(page.privateScroller.scrollTop, 0);
  assert.equal(page.viewport.scrollTop, 0);
  assert.equal(page.selection(), null);
});

void it('ignores a boxless fixed ancestor while restoring a skipped match', async () => {
  const page = fixture(['private', 'public'], {
    privateLayout: 'boxless-fixed',
  });
  page.unrelatedScroller.pendingScroll = 700;
  await page.find();
  assert.equal(page.privateScroller.pendingScroll, null);
  assert.equal(page.unrelatedScroller.pendingScroll, null);
  assert.equal(page.selection(), page.publicMatch);
});

void it('uses native box visibility for a selected control when exact range geometry is unavailable', () => {
  const rect = { x: 8, y: 8, width: 70, height: 40 };
  const element = {
    isConnected: true,
    value: 'ordinary selected value',
    selectionStart: 0,
    selectionEnd: 8,
    getBoundingClientRect: () => rect,
  };
  const session = {
    id: 'control',
    result: {
      found: true,
      match: {
        kind: 'control',
        element,
        value: element.value,
        start: 0,
        end: 8,
      },
      revealError: null,
      coverageError: null,
    },
  };
  const receipt: unknown = runInNewContext(
    `${compilePageFunctions(['inspectFind'])}
inspectFind(session)`,
    {
      session,
      currentFind: () => session,
      getSelection: () => ({ toString: () => 'ordinary' }),
      hasEditorFocus: () => true,
      fieldAncestor: () => false,
      isInsideLiveOverlay: () => false,
      fields: { sensitive: '' },
      findOwnerVisible: () => true,
      hasKnownFindGeometry: () => false,
      clipFor: () => ({ x: 0, y: 0, width: 100, height: 100 }),
      intersect: () => rect,
    },
  );
  assert.ok(
    typeof receipt === 'object' &&
      receipt !== null &&
      'boundsKnown' in receipt &&
      'inView' in receipt,
  );
  assert.equal(receipt.boundsKnown, true);
  assert.equal(receipt.inView, true);
});
