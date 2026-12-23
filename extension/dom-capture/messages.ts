import { z } from 'zod';
import {
  attachedFileSchema,
  type FileBytesInput,
} from '../../src/files/index.ts';
import {
  pageViewSchema,
  inspectVideoResultSchema,
  sampleVideoResultSchema,
  type PressKeyInput,
  type PageText,
} from '../../src/browser-bridge/index.ts';

export const pageRectSchema = z.strictObject({
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
});

export type PageRect = z.infer<typeof pageRectSchema>;

export const framePublicationSchema = z.strictObject({
  nonce: z.uuid().nullable(),
});

export const runtimeRetirementSchema = z.strictObject({
  build: z.string().regex(/^[a-f0-9]{64}$/u),
  retired: z.int().nonnegative(),
  refreshRequired: z.boolean(),
  reasons: z.array(z.string().min(1).max(512)).max(8),
});

// A captured element: what its pictured rectangles show, and the label a
// semantic control name matches.
export const pageElementSchema = z.strictObject({
  id: z.int().positive(),
  kind: z.enum(['text', 'control', 'image', 'media', 'frame']),
  label: z.string(),
  rects: z.array(pageRectSchema).min(1),
});

export type PageElement = z.infer<typeof pageElementSchema>;

export const writeActivationSchema = z.strictObject({
  hitIdentity: z.int().positive(),
  editorIdentity: z.int().positive(),
  untilMs: z.int().positive(),
  hitFingerprint: z.string(),
  editorFingerprint: z.string(),
});
export type WriteActivation = z.infer<typeof writeActivationSchema>;

export const clickTransitionSchema = z.strictObject({
  hitIdentity: z.int().positive(),
  hitFingerprint: z.string(),
  focusIdentity: z.int().positive().nullable(),
  proxy: z
    .strictObject({
      editor: z.int().positive(),
      canvas: z.int().positive(),
      document: z.int().positive(),
      activated: z.boolean(),
    })
    .optional(),
  untilMs: z.int().positive(),
  x: z.number(),
  y: z.number(),
});
export type ClickTransition = z.infer<typeof clickTransitionSchema>;

export const frameOwnerSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('available'),
    elementId: z.int().positive(),
    nonce: z.uuid(),
  }),
  z.strictObject({
    status: z.literal('unavailable'),
    elementId: z.int().positive(),
    reason: z.string().min(1),
  }),
]);
export type FrameOwner = z.infer<typeof frameOwnerSchema>;

export interface SchedulerCommand {
  readonly type: 'install' | 'advance';
}
export interface SchedulerState {
  readonly advancedCallbacks: number;
  readonly pendingCallbacks: number;
  readonly completedEffects: number;
  readonly deliveredResizes: number;
  readonly deliveredIntersections: number;
  readonly runtimePending: boolean;
  readonly resizeIssues: readonly string[];
  /** Application callbacks that threw; each is reported to the page when it has reportError. */
  readonly callbackErrors: number;
}

const mainWorldFailureSchema = z.strictObject({
  ok: z.literal(false),
  error: z.string().min(1).max(512),
});

/** Read a page runtime reply without promoting its diagnostics to tool errors. */
export function readMainWorldResult<Result extends { readonly ok: true }>(
  schema: z.ZodType<Result | z.infer<typeof mainWorldFailureSchema>>,
  value: unknown,
  message: string,
): Result {
  const result = schema.safeParse(value);
  if (!result.success) console.warn(message, result.error);
  else if (!result.data.ok) console.warn(message, result.data.error);
  else return result.data;
  throw new Error(message);
}

export const schedulerResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    advancedCallbacks: z.int().nonnegative(),
    pendingCallbacks: z.int().nonnegative(),
    completedEffects: z.int().nonnegative(),
    deliveredResizes: z.int().nonnegative(),
    deliveredIntersections: z.int().nonnegative(),
    runtimePending: z.boolean(),
    resizeIssues: z.array(z.string().min(1)).max(10),
    callbackErrors: z.int().nonnegative(),
  }),
  mainWorldFailureSchema,
]);

export interface PopupEvents {
  readonly enter: string;
  readonly leave: string;
}

export type PopupRelayCommand =
  | {
      readonly type: 'start';
      readonly id: string;
      readonly events: PopupEvents;
      readonly untilMs: number;
    }
  | { readonly type: 'finish'; readonly id: string };

export const popupRelayResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    urls: z.array(z.url({ protocol: /^https?$/u })),
  }),
  mainWorldFailureSchema,
]);

export interface UploadActivationEvents {
  readonly activate: string;
  readonly ready: string;
  readonly input: string;
}

export type UploadActivationCommand =
  | {
      readonly type: 'start';
      readonly id: string;
      readonly events: UploadActivationEvents;
    }
  | { readonly type: 'finish'; readonly id: string };

export const uploadActivationResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true) }),
  mainWorldFailureSchema,
]);

const unavailablePaintSchema = z.strictObject({
  type: z.literal('unavailable'),
  elementId: z.int().positive(),
  rect: pageRectSchema,
  clip: pageRectSchema,
  reason: z.string().min(1),
});
const framePaintSchema = z.strictObject({
  type: z.literal('frame'),
  elementId: z.int().positive(),
  rect: pageRectSchema,
  clip: pageRectSchema,
  width: z.number().positive(),
  height: z.number().positive(),
});
const caretPaintSchema = z.strictObject({
  type: z.literal('caret'),
  rect: pageRectSchema,
  clip: pageRectSchema,
});
// A native file input's label: the chosen file's name, or how many files. The
// snapshot cannot carry a FileList, so its copy of the input shows no label
// and the capture draws the live one in its place.
const fileLabelPaintSchema = z.strictObject({
  type: z.literal('file-label'),
  rect: pageRectSchema,
  clip: pageRectSchema,
  text: z.string().min(1).max(1000),
  font: z.string().min(1).max(500),
  color: z.string().min(1).max(100),
  direction: z.enum(['ltr', 'rtl']),
});

// Capture-owned items of one measured document, in source order: frame owners
// whose child documents are composed in their place, and regions the
// coordinator draws over the snapshot image. Input guards test their
// rectangles, so their order matters only where overlays overlap.
const captureItemSchema = z.discriminatedUnion('type', [
  unavailablePaintSchema,
  framePaintSchema,
  caretPaintSchema,
  fileLabelPaintSchema,
]);

export type CaptureItem = z.infer<typeof captureItemSchema>;

export const measuredPageSchema = z.strictObject({
  response_status: pageViewSchema.shape.response_status,
  selfLinked: z.boolean().optional(),
  captureId: z.uuid(),
  url: z.url(),
  title: z.string(),
  capturedAt: z.iso.datetime(),
  settling: z.enum(['settled', 'changing']),
  width: z.int().positive().max(16384),
  height: z.int().positive().max(16384),
  elements: z.array(pageElementSchema),
  items: z.array(captureItemSchema),
});
export type MeasuredPage = z.infer<typeof measuredPageSchema>;

interface SourcePoint {
  readonly captureId: string;
  readonly elementId: number;
  readonly x: number;
  readonly y: number;
  readonly control?: {
    readonly elementId: number;
    readonly label: string;
    readonly strict?: boolean;
  };
}
export type PageCommand =
  | {
      readonly type: 'begin-find';
      readonly findId: string;
      readonly untilMs: number;
    }
  | { readonly type: 'find-children'; readonly findId: string }
  | { readonly type: 'inspect-find-scope'; readonly findId: string }
  | {
      readonly type: 'validate-find-child';
      readonly findId: string;
      readonly elementId: number;
      readonly nonce: string;
    }
  | {
      readonly type: 'find-text';
      readonly findId: string;
      readonly query: string;
    }
  | { readonly type: 'inspect-find-match'; readonly findId: string }
  | { readonly type: 'release-find'; readonly findId: string }
  | {
      readonly type: 'begin-monitor-capture';
      readonly leaseId: string;
      readonly untilMs: number;
    }
  | { readonly type: 'end-monitor-capture'; readonly leaseId: string }
  | {
      readonly type: 'begin-observation';
      readonly captureId: string;
      readonly untilMs: number;
    }
  | {
      readonly type: 'bind-frames';
      readonly captureId: string;
    }
  | { readonly type: 'sample-observation'; readonly captureId: string }
  | { readonly type: 'end-observation'; readonly captureId: string }
  | {
      readonly type: 'capture';
      readonly captureId: string;
      readonly settling: MeasuredPage['settling'];
    }
  | { readonly type: 'capture-status'; readonly captureId: string }
  | { readonly type: 'release-capture'; readonly captureId: string }
  | {
      readonly type: 'resolve-control';
      readonly captureId: string;
      readonly label: string;
      readonly kind?: 'any' | 'editable';
      readonly strict?: boolean;
    }
  | {
      readonly type: 'resolve-live-control';
      readonly captureId: string;
      readonly untilMs: number;
      readonly label: string;
      readonly kind?: 'any' | 'editable';
    }
  | {
      readonly type: 'target';
      readonly captureId: string;
      readonly x: number;
      readonly y: number;
      readonly videoTarget?: true;
    }
  | ({
      readonly type: 'validate';
      readonly retainUntilMs?: number;
      readonly rejectOpaqueCover?: boolean;
    } & SourcePoint)
  | ({ readonly type: 'validate-focused-frame' } & SourcePoint)
  | {
      readonly type: 'frame';
      readonly captureId: string;
      readonly elementId: number;
    }
  | ({
      readonly type: 'click';
      readonly popupEvents: PopupEvents | null;
      readonly retainCapture?: boolean;
    } & SourcePoint)
  | {
      readonly type: 'complete-click';
      readonly captureId: string;
      readonly transition: ClickTransition;
    }
  | ({
      readonly type: 'drag';
      readonly toX: number;
      readonly toY: number;
      readonly untilMs: number;
    } & SourcePoint)
  | ({
      readonly type: 'scroll';
      readonly deltaX: number;
      readonly deltaY: number;
    } & SourcePoint)
  | ({
      readonly type: 'seek-video';
      readonly seconds: number;
      readonly untilMs: number;
    } & SourcePoint)
  | ({
      readonly type: 'inspect-video';
      readonly track?: number | undefined;
      readonly start?: number | undefined;
      readonly end?: number | undefined;
      readonly maxCues: number;
      readonly maxChars: number;
      readonly untilMs: number;
      readonly urlCheckNonce: string;
    } & SourcePoint)
  | ({
      readonly type: 'sample-video';
      readonly source: 'frames' | 'thumbnails';
      readonly timestamps?: readonly number[] | undefined;
      readonly start?: number | undefined;
      readonly end?: number | undefined;
      readonly count?: number | undefined;
      readonly maxWidth: number;
      readonly restoreTime: boolean;
      readonly untilMs: number;
      readonly urlCheckNonce: string;
    } & SourcePoint)
  | ({
      readonly type: 'press-key';
      readonly key: PressKeyInput['key'];
      readonly editorClick?: ClickTransition;
      readonly retainCapture?: boolean;
      // A batch key follows the target of the step before it. That step's own
      // input may have changed the target or what covers its point, so the
      // key requires the same connected node rather than the pictured state.
      readonly follow?: boolean;
      // Set when that step was a click outside an editor: the focus owner
      // before it, so focus that click moved is recognised.
      readonly afterClick?: { readonly focusBefore: number | null };
    } & SourcePoint)
  | ({
      readonly type: 'prepare-write';
      readonly activation?: WriteActivation;
    } & SourcePoint)
  | ({
      readonly type: 'validate-write';
      readonly activation?: WriteActivation;
    } & SourcePoint)
  | ({
      readonly type: 'validate-native-write';
      readonly untilMs: number;
    } & SourcePoint)
  | ({
      readonly type: 'write';
      readonly text: string;
      readonly retainCapture?: boolean;
    } & SourcePoint)
  | ({
      readonly type: 'prepare-upload';
      readonly id: string;
      readonly events: UploadActivationEvents;
    } & SourcePoint)
  | { readonly type: 'release-upload'; readonly id: string }
  | {
      readonly type: 'upload-file';
      readonly id: string;
      readonly file: FileBytesInput;
      readonly sha256: string;
      readonly size_bytes: number;
    }
  | { readonly type: 'extract-text' }
  | { readonly type: 'resolve-observed-link'; readonly ref: string };

export const inspectedVideoResultSchema = z.strictObject({
  type: z.literal('inspected-video'),
  result: inspectVideoResultSchema,
});
export type InspectedVideoResult = z.infer<typeof inspectedVideoResultSchema>;
export const sampledVideoResultSchema = z.strictObject({
  type: z.literal('sampled-video'),
  result: sampleVideoResultSchema,
  viewInvalidated: z.boolean(),
});
export type SampledVideoResult = z.infer<typeof sampledVideoResultSchema>;

export const pageResultSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('find-begun'),
    frameCount: z.int().nonnegative(),
    publicationId: z.uuid(),
  }),
  z.strictObject({
    type: z.literal('find-children'),
    frameOwners: z.array(frameOwnerSchema),
  }),
  z.strictObject({
    type: z.literal('find-scope'),
    unaccountedOwners: z.int().nonnegative(),
  }),
  z.strictObject({
    type: z.literal('find-match'),
    found: z.boolean(),
    boundsKnown: z.boolean(),
    visible: z.boolean(),
    inView: z.boolean(),
    rects: z.array(pageRectSchema).max(64),
    revealError: z.string().nullable(),
    coverageError: z.string().nullable(),
  }),
  z.strictObject({ type: z.literal('find-released') }),
  z.strictObject({
    type: z.literal('resolved-control'),
    controlId: z.int().positive(),
    elementId: z.int().positive(),
    x: z.number().nonnegative(),
    y: z.number().nonnegative(),
  }),
  z.strictObject({
    type: z.literal('resolved-live-control'),
    captureId: z.uuid(),
    width: z.int().positive().max(16384),
    height: z.int().positive().max(16384),
    controlId: z.int().positive(),
    elementId: z.int().positive(),
    x: z.number().nonnegative(),
    y: z.number().nonnegative(),
  }),
  z.strictObject({
    type: z.literal('observed'),
    changed: z.boolean().nullable(),
  }),
  z.strictObject({ type: z.literal('monitor-capture-begun') }),
  z.strictObject({ type: z.literal('monitor-capture-ended') }),
  z.strictObject({
    type: z.literal('observation-ended'),
    frameOwners: z.array(frameOwnerSchema),
  }),
  z.strictObject({ type: z.literal('captured'), page: measuredPageSchema }),
  z.strictObject({
    type: z.literal('capture-status'),
    settling: measuredPageSchema.shape.settling,
  }),
  z.strictObject({
    type: z.literal('target'),
    elementId: z.int().positive(),
    frame: z.boolean(),
  }),
  z.strictObject({
    type: z.literal('frame'),
    rect: pageRectSchema,
    clip: pageRectSchema,
    width: z.number().positive(),
    height: z.number().positive(),
  }),
  z.strictObject({ type: z.literal('validated') }),
  z.strictObject({ type: z.literal('frames-bound') }),
  z.strictObject({
    type: z.literal('clicked'),
    transition: clickTransitionSchema.nullable(),
    timings: z.strictObject({
      totalMs: z.number().nonnegative(),
      validationMs: z.number().nonnegative(),
      eventsMs: z.number().nonnegative(),
    }),
  }),
  z.strictObject({
    type: z.literal('click-completed'),
    activation: writeActivationSchema.nullable(),
  }),
  z.strictObject({ type: z.literal('dragged') }),
  z.strictObject({ type: z.literal('scrolled') }),
  z.strictObject({
    type: z.literal('sought-video'),
    currentTime: z.number().nonnegative(),
    duration: z.number().nonnegative(),
  }),
  inspectedVideoResultSchema,
  sampledVideoResultSchema,
  z.strictObject({ type: z.literal('key-pressed') }),
  z.strictObject({ type: z.literal('write-prepared') }),
  z.strictObject({ type: z.literal('native-write-validated') }),
  z.strictObject({ type: z.literal('capture-released') }),
  z.strictObject({ type: z.literal('written') }),
  z.strictObject({
    type: z.literal('upload-prepared'),
    activated: z.boolean(),
  }),
  z.strictObject({ type: z.literal('upload-released') }),
  z.strictObject({
    type: z.literal('file-attached'),
    file: attachedFileSchema,
  }),
  z.strictObject({ type: z.literal('text-editing-mode') }),
  z.strictObject({
    type: z.literal('observed-link'),
    href: z.string().nullable(),
  }),
  z.strictObject({
    type: z.literal('error'),
    error: z.string().min(1),
    rejection: z.string().min(1).nullable(),
    privateEntry: z.literal(true).optional(),
  }),
]);

const textExtractedEnvelopeSchema = z.strictObject({
  type: z.literal('text-extracted'),
  page: z.unknown(),
});

export type PageResult =
  | z.infer<typeof pageResultSchema>
  | { readonly type: 'text-extracted'; readonly page: PageText };

export function parsePageResult(
  raw: unknown,
  parseText: (value: unknown) => PageText,
): PageResult {
  if (
    typeof raw === 'object' &&
    raw !== null &&
    Reflect.get(raw, 'type') === 'text-extracted'
  ) {
    const envelope = textExtractedEnvelopeSchema.parse(raw);
    return { type: 'text-extracted', page: parseText(envelope.page) };
  }
  return pageResultSchema.parse(raw);
}
// SVG snapshot of one document: `snapshot.ts` writes it in the page's isolated
// world, Capture's coordinator passes it on, and `renderer.ts` rasterizes it.

// What the snapshot reads from the measurement it follows, which `page.ts`
// leaves in the same isolated world as the document's current capture. The
// snapshot depends on nothing else of the capture.
export interface MeasuredDocument {
  readonly id: string;
  // Released captures (expired, superseded, page hidden) are not snapshotted.
  readonly released: boolean;
  // Each captured element ID's source element; snapshot elements carry these
  // IDs (the `node` snapshot name).
  readonly nodes: ReadonlyMap<number, { readonly node: Element }>;
  // Element IDs of the pictured frame owners, in `nodes`.
  readonly frames: readonly number[];
}

// Snapshot markup conventions shared by the snapshot and the rasterizer (both bundled, so they import these):
// - each frame owner becomes an empty <iframe> with its live computed style
//   inline, which the rasterizer turns into an image box of the same layout; a
//   pictured one also carries `frame` (the owner's captured element ID) and
//   `frameBox` ("width,height" of its content box), and the rasterizer puts
//   the frame's own image there;
// - elements whose custom-element definition was missing live carry
//   `undefined`, so `:defined` can be rewritten;
// - the element matching `:focus` live carries `focus`, it and its ancestors
//   matching `:focus-within` carry `focusWithin`, and one matching
//   `:focus-visible` carries `focusVisible`, so the focus pseudo-classes can be
//   rewritten; `placeholderShown`, `valid` and `invalid` carry the live form
//   states the same way;
// - each element whose source is a captured node carries its element ID in
//   `node`, so the action-accuracy eval can map image hit tests back to it.
// Every name that exists only in the image holds the snapshot's random token.
// The image keeps the page's style sheets, and a page that cannot know the
// token can neither select these names nor write them as its own attributes
// and elements.
export const SNAPSHOT_TOKEN = /^[a-f0-9]{16}$/u;

export interface SnapshotNames {
  // Attributes the snapshot writes and the rasterizer reads.
  readonly frame: string;
  readonly frameBox: string;
  readonly undefined: string;
  readonly focus: string;
  readonly focusWithin: string;
  readonly focusVisible: string;
  readonly placeholderShown: string;
  readonly valid: string;
  readonly invalid: string;
  readonly node: string;
  readonly scrollTarget: string;
  readonly intrinsicWidth: string;
  readonly intrinsicHeight: string;
  // Attributes keying rules the snapshot writes itself.
  readonly generated: string;
  readonly file: string;
  readonly fieldPlaceholder: string;
  readonly overlayPlaceholder: string;
  // The attribute the rasterizer gives <html> in place of `:root`.
  readonly root: string;
  // Elements the snapshot adds.
  readonly slot: string;
  readonly backdrop: string;
  readonly fieldBox: string;
  readonly fieldHint: string;
  // The element standing in for one the image cannot keep under its own name;
  // never one of the names above, whatever the page called its element.
  readonly renamed: (localName: string) => string;
  // The rasterizer's cascade layer.
  readonly layer: string;
}

/** The names of the snapshot whose validated token this is. */
export function snapshotNames(token: string): SnapshotNames {
  const name = (suffix: string): string => `ventrilo-${token}-${suffix}`;
  const attribute = (suffix: string): string => `data-${name(suffix)}`;
  return {
    frame: attribute('frame'),
    frameBox: attribute('frame-box'),
    undefined: attribute('undefined'),
    focus: attribute('focus'),
    focusWithin: attribute('focus-within'),
    focusVisible: attribute('focus-visible'),
    placeholderShown: attribute('placeholder-shown'),
    valid: attribute('valid'),
    invalid: attribute('invalid'),
    node: attribute('node'),
    scrollTarget: attribute('scroll-target'),
    intrinsicWidth: attribute('intrinsic-width'),
    intrinsicHeight: attribute('intrinsic-height'),
    generated: attribute('generated'),
    file: attribute('file'),
    fieldPlaceholder: attribute('field-placeholder'),
    overlayPlaceholder: attribute('overlay-placeholder'),
    root: attribute('root'),
    slot: name('slot'),
    backdrop: name('backdrop'),
    fieldBox: name('field-box'),
    fieldHint: name('field-hint'),
    renamed: (localName) => name(`renamed-${localName}`),
    layer: name('overrides'),
  };
}

// Bounds of a document snapshot, which the snapshot applies before validating
// itself against the schema below.
export const MAX_SNAPSHOT_HTML_LENGTH = 50_000_000;
export const MAX_SNAPSHOT_MISSING = 512;
export const MAX_MISSING_URL_LENGTH = 2048;

const snapshotMissingSchema = z.strictObject({
  reason: z.enum([
    'fetch-failed',
    'deadline-exceeded',
    'too-large',
    'budget-exceeded',
    'unreadable-canvas',
    'stylesheet-unavailable',
    'video-not-loaded',
  ]),
  // The resource URL, or "data:" for an inline one; a canvas reports its
  // document URL, and a video its current source or else its document URL.
  url: z.string().min(1).max(MAX_MISSING_URL_LENGTH),
  // Whether the viewport shows what the resource was for: an image, canvas or
  // video in view, a CSS resource of an element in view, or a font face that
  // text in view draws with (and that no other saved source of its family
  // replaces). Null when that cannot be known, such as for a style sheet.
  visible: z.boolean().nullable(),
});
export type SnapshotMissing = z.infer<typeof snapshotMissingSchema>;

// Live document facts an SVG image cannot determine on its own.
const snapshotRootSchema = z.strictObject({
  // The layout viewport (the width the root lays out in, without a classic
  // scrollbar gutter) and the window's inner size, which is the image size.
  layoutWidth: z.number().positive(),
  layoutHeight: z.number().positive(),
  innerWidth: z.number().positive(),
  innerHeight: z.number().positive(),
  // SVG image documents lay out at scale 1; preserve the source's font metrics.
  pixelRatio: z.number().positive(),
  // Horizontal offset of the layout viewport inside the window (a left-side
  // scrollbar in RTL documents).
  offsetX: z.number(),
  // The root element's computed font size, or "medium" when it is the initial
  // value, so `rem` resolves as live inside the image's <svg> root.
  rootFontSize: z.string().min(1).max(32),
  // The color filled under the document's image: its canvas background color,
  // or white for a top document without one. A child frame's is transparent
  // unless its canvas color is opaque, so its parent shows through.
  canvasColor: z.string().min(1).max(128),
  // Live answers to media features an SVG image answers differently (hover,
  // pointer, scripting, color...), keyed as "feature" or "feature:value".
  media: z.record(z.string().min(1).max(64), z.boolean()),
  // The live document is in quirks mode; an XML image cannot be.
  quirks: z.boolean(),
});
export type SnapshotRoot = z.infer<typeof snapshotRootSchema>;

export const documentSnapshotSchema = z.strictObject({
  // An HTML document with every resource inlined as a data: URL and no
  // scripts, event handlers or active content.
  html: z.string().min(1).max(MAX_SNAPSHOT_HTML_LENGTH),
  // The random token in this snapshot's own names (see snapshotNames).
  token: z.string().regex(SNAPSHOT_TOKEN),
  root: snapshotRootSchema,
  missing: z.array(snapshotMissingSchema).max(MAX_SNAPSHOT_MISSING),
});
export type DocumentSnapshot = z.infer<typeof documentSnapshotSchema>;

// Arguments of the injected snapshot call. `nonce` authorizes this document's
// resource fallback requests to the service worker for one capture.
export interface SnapshotCommand {
  readonly captureId: string;
  readonly untilMs: number;
  readonly nonce: string;
}
export const snapshotResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), snapshot: documentSnapshotSchema }),
  z.strictObject({ ok: z.literal(false), error: z.string().min(1) }),
]);
export type SnapshotResult = z.infer<typeof snapshotResultSchema>;

export interface LiveOverlayPoint {
  readonly x: number;
  readonly y: number;
}

export interface LiveOverlayCommand {
  readonly label?: string;
  readonly token?: string;
  readonly points?: readonly LiveOverlayPoint[];
  readonly idleMs: number;
}

export const liveOverlayStopRequestSchema = z.strictObject({
  type: z.literal('ventrilo-live-overlay-stop'),
  token: z.string().min(1).max(128),
});
export type LiveOverlayStopRequest = z.infer<
  typeof liveOverlayStopRequestSchema
>;

export const liveOverlayStopResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
  }),
  z.strictObject({
    ok: z.literal(false),
    error: z.string().min(1),
    unavailable: z.literal(true).optional(),
  }),
]);
export type LiveOverlayStopResponse = z.infer<
  typeof liveOverlayStopResponseSchema
>;

export type LiveOverlayApplyOutcome = 'applied' | 'unsupported' | 'stale';

export interface LiveOverlayController {
  readonly apply: (
    command: LiveOverlayCommand,
    build: string,
  ) => LiveOverlayApplyOutcome;
  readonly owns: (node: Node) => boolean;
  readonly containsSelection?: (selection: Selection) => boolean;
  readonly setHiddenForFind?: (hidden: boolean) => void;
  readonly dispose: () => void;
}

// Installed in a page's isolated world by snapshot.js and live-overlay-page.js;
// called by Capture's coordinator through serialized functions.
declare global {
  interface Window {
    ventriloPage?: {
      (command: PageCommand): Promise<PageResult> | PageResult;
      dispose?: () => void;
    };
    ventriloPageBuild?: string;
    ventriloSnapshot?: {
      (command: SnapshotCommand, build: string): Promise<SnapshotResult>;
      // Older bundles hold no native media resources and have no disposer.
      dispose?: () => void;
    };
    ventriloSnapshotBuild?: string;
    ventriloLiveOverlay?: LiveOverlayController;
    ventriloLiveOverlayBuild?: string;
    // This document played the silent stream of `background-media.ts`, so
    // Chrome no longer holds its media loads while it is hidden.
    ventriloMediaPlayed?: true;
    // This document pauses media that starts while it has never been shown;
    // the same module sets it, so that it does so once.
    ventriloPlaybackHeld?: true;
  }
}

// A resource the page itself cannot read (CORS), fetched by the service worker
// without credentials for the capture that `nonce` names.
export const snapshotResourceRequestSchema = z.strictObject({
  type: z.literal('snapshot-resource'),
  nonce: z.uuid(),
  url: z.url({ protocol: /^https?$/u }),
  // Date.now() milliseconds after which the requester no longer waits for
  // the answer.
  deadline: z.number().positive(),
});
export const snapshotResourceResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    base64: z.string(),
    mimeType: z.string().min(1).max(128),
    finalUrl: z.url({ protocol: /^https?$/u }).optional(),
  }),
  z.strictObject({ ok: z.literal(false), error: z.string().min(1) }),
]);
export type SnapshotResourceResponse = z.infer<
  typeof snapshotResourceResponseSchema
>;

export const urlExclusionCheckRequestSchema = z.strictObject({
  type: z.literal('capture-url-exclusion-check'),
  nonce: z.uuid(),
  url: z.url({ protocol: /^https?$/u }),
});
export const urlExclusionCheckResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    excluded: z.boolean(),
  }),
  z.strictObject({ ok: z.literal(false), error: z.string().min(1) }),
]);
export type UrlExclusionCheckResponse = z.infer<
  typeof urlExclusionCheckResponseSchema
>;

// Capture-owned paint drawn over the rasterized snapshot, in measured source
// order: the capture items other than frames, and each unavailable frame in its
// owner's place.
const overlaySchema = z.discriminatedUnion('type', [
  unavailablePaintSchema,
  caretPaintSchema,
  fileLabelPaintSchema,
]);
export type SnapshotOverlay = z.infer<typeof overlaySchema>;

// Default and upper bound for the offscreen document's sandboxed renderer
// iframe pool. Both the service worker (`index.ts`) and offscreen relay
// (`offscreen.ts`) size their concurrency against these bounds.
export const DEFAULT_RENDER_POOL_SIZE = 4;
export const MAX_RENDER_POOL_SIZE = 8;

export const renderRequestSchema = z.strictObject({
  target: z.literal('page-snapshot'),
  deadline: z.number().positive(),
  width: z.int().positive().max(16384),
  height: z.int().positive().max(16384),
  snapshot: documentSnapshotSchema,
  // Each captured child document's image (PNG base64), keyed by its owner's
  // element ID; an owner without one is left empty for its overlay.
  frames: z
    .array(
      z.strictObject({ elementId: z.int().positive(), png: z.string().min(1) }),
    )
    .max(32),
  overlays: z.array(overlaySchema),
});
export type RenderRequest = z.infer<typeof renderRequestSchema>;
export const renderResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    png: z.string().min(1),
    // Whether the snapshot image itself (before the canvas color and
    // overlays) painted any pixel with nonzero alpha.
    drew: z.boolean(),
  }),
  z.strictObject({
    ok: z.literal(false),
    // Whether this one image failed, exceeded its rendering deadline, or the
    // renderer itself could not be used (which no image can do without).
    scope: z.enum(['image', 'timeout', 'renderer']),
    error: z.string().min(1),
  }),
]);
export type RenderResponse = z.infer<typeof renderResponseSchema>;

export type PdfResult =
  | { url: string; text: string; complete: boolean }
  | {
      url: string;
      png: string;
      found: boolean;
      complete: boolean;
      pageNumber: number;
      total: number;
    };
declare global {
  interface Window {
    ventriloTextAnchor?: { node: WeakRef<Node>; offset: number };
    ventriloReadPdf?: (
      mode: 'text' | 'image',
      query: string | null,
      untilMs: number,
    ) => Promise<PdfResult>;
  }
}
