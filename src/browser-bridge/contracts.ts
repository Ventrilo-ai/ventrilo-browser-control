import { encodedLocalFileSchema } from '../stored-files/contracts.ts';
import {
  browserProtocolMismatchSchema,
  connectorReadySchema,
  storedPageExclusionPolicySchema,
  stepCaptionSchema,
  responseStatusSchema,
  type AppUsageIdentity,
  type TrackingResult,
} from '../monitor/index.ts';
import { z } from 'zod';
import { attachedFileSchema, fileBytesInputSchema } from '../files/index.ts';

/** Worker-local tracking reply with optional analytics metadata. */
export type ActivityTrackingResult = TrackingResult & {
  readonly activity_key?: string;
};

export const browserSocketPath = '/browser/socket';
export const browserCapabilitiesQuery = 'capabilities';
export const openLinkWithoutTabCapability = 'open-link-without-tab';
export const navigateTabDetailsCapability = 'navigate-tab-details';
export const tabStatesCapability = 'tab-states';
export const editorEventsCapability = 'editor-events';
export const semanticActionsCapability = 'semantic-actions';
export const pageStatusCapability = 'page-status';
export const pointerDragCapability = 'pointer-drag';
export const videoToolsCapability = 'video-tools';
export const browserListPath = '/browser/browsers';
export const browserUninstallQuery = 'uninstall-report';
export const bridgeRoutingTokenMaxLength = 256;
/** Version-agnostic syntax check for signed routing tokens (`v<n>.<payload>`). */
export const bridgeRoutingTokenFormatSchema = z
  .string()
  .min(1)
  .max(bridgeRoutingTokenMaxLength)
  .regex(/^v[1-9]\d*\./u);
export const deletedAccountsBatchLimit = 16;
export const keepaliveRequest = 'ping';
export const keepaliveResponse = 'pong';
export const keepaliveIntervalMs = 20_000;
export const keepaliveTimeoutMs = 10_000;

/** The extension and bridge use one browser socket protocol. */
export const browserProtocol = '4';

export const browserProtocolRejectionSchema = z.strictObject({
  status: z.literal('unsupported-browser-protocol'),
  requiredProtocol: browserProtocolMismatchSchema.shape.requiredProtocol,
});

/**
 * File retention between the account and extension. The extension owns its local bytes: it names files it
 * holds, the account answers which it no longer records, and the extension
 * deletes exactly those.
 */
export const forgottenFilesPath = '/monitor/forgotten-files';
export const clearBrowserFilesPath = '/monitor/clear-browser-files';
export const stopTaskPath = '/monitor/stop-task';
export const stopTaskRequestSchema = z.strictObject({
  thread: z.string().regex(/^[a-f0-9]{32}$/u),
});
export const stopTaskResponseSchema = z.strictObject({
  accepted: z.literal(true),
  threads: z
    .array(z.string().regex(/^[a-f0-9]{32}$/u))
    .min(1)
    .max(256),
});
/** How many files one question may name. */
export const fileInventoryLimit = 1000;
export const fileInventorySchema = z.strictObject({
  file_ids: z.array(z.uuid()).min(1).max(fileInventoryLimit),
});
export const forgottenFilesSchema = z.strictObject({
  forgotten: z.array(z.uuid()).max(fileInventoryLimit),
});
/** Accepts the account generation after local cleanup and registration persist. */
export const connectorAcceptedSchema = z.strictObject({
  type: z.literal('connector_accepted'),
  token: z.uuid(),
  generation: z.uuid(),
});

// Tolerate additive handshake/policy fields from newer Workers without triggering 4008 disconnects.
export const connectorConfirmedSchema = z.object({
  ...connectorAcceptedSchema.shape,
  policy: storedPageExclusionPolicySchema,
  uninstallKey: z.uuid().optional(),
});
export const connectorExclusionsSchema = z.object({
  type: z.literal('page_exclusions'),
  policy: storedPageExclusionPolicySchema,
});

export const browserTargetSchema = z.strictObject({ browser: z.uuid() });
export type BrowserTarget = z.infer<typeof browserTargetSchema>;
export const threadContextSchema = z.strictObject({
  thread: z.string().regex(/^[a-f0-9]{32}$/u),
  label: z.string().min(1).max(160).optional(),
  checkpoint: z.int().positive().optional(),
  page_status: z.literal(true).optional(),
  // Saved on the Monitor request; the bridge never sends them to the extension.
  ...stepCaptionSchema.shape,
});
export type ThreadContext = z.infer<typeof threadContextSchema> & {
  readonly control_revision?: number | undefined;
  readonly app?: AppUsageIdentity | undefined;
};
export type BrowserCommandTarget = BrowserTarget & {
  readonly context: ThreadContext;
};
export const browsersSchema = z.array(
  z.strictObject({
    browser: browserTargetSchema.shape.browser,
    extension_version: browserProtocolMismatchSchema.shape.extensionVersion,
  }),
);
export type Browsers = z.infer<typeof browsersSchema>;

export const browserDiscoverySchema = z.strictObject({
  browsers: z.array(browsersSchema.element.extend({ name: z.string() })),
  browser_updates: z.array(
    browserProtocolMismatchSchema.extend({
      browser: browserTargetSchema.shape.browser,
      name: z.string(),
    }),
  ),
});
export type BrowserDiscovery = z.infer<typeof browserDiscoverySchema>;

const tabSchema = z.int().nonnegative();
export const observeModeSchema = z
  .enum(['image', 'text'])
  .describe(
    'Image (default) returns a fresh screenshot and action view; text returns fast DOM text verification (Monitor still records screenshots asynchronously).',
  );
export type ObserveMode = z.infer<typeof observeModeSchema>;
export const semanticLabelSchema = z.string().trim().min(1).max(160);
const pngSchema = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/u);
// Tolerate additive tab metadata and future lifecycle states from newer
// extensions without closing the browser socket over an unknown field.
const tabLifecycleStateSchema = z
  .string()
  .transform((value): 'frozen' | 'discarded' | undefined =>
    value === 'frozen' || value === 'discarded' ? value : undefined,
  );
export const tabsSchema = z.array(
  z
    .object({
      tab: tabSchema,
      title: z.string(),
      url: z.string(),
      state: tabLifecycleStateSchema.optional(),
    })
    .transform(({ tab, title, url, state }) => ({
      tab,
      title,
      url,
      ...(state === undefined ? {} : { state }),
    })),
);
export type Tabs = z.infer<typeof tabsSchema>;
export const seePageInputSchema = z.strictObject({
  tab: tabSchema,
  mode: z
    .enum(['image', 'text'])
    .optional()
    .describe(
      'Image by default; text extracts the currently loaded DOM without scrolling.',
    ),
});
export type SeePageInput = z.infer<typeof seePageInputSchema>;
export const reloadTabInputSchema = z.strictObject({ tab: tabSchema });
export type ReloadTabInput = z.infer<typeof reloadTabInputSchema>;
export const closeTabsInputSchema = z.strictObject({
  tabs: z
    .array(tabSchema)
    .min(1)
    .max(100)
    .refine((tabs) => new Set(tabs).size === tabs.length, {
      message: 'Tab IDs must be unique.',
    }),
});
export type CloseTabsInput = z.infer<typeof closeTabsInputSchema>;
export const closeTabsResultSchema = z.strictObject({
  results: z
    .array(
      z.discriminatedUnion('status', [
        z.strictObject({ tab: tabSchema, status: z.literal('closed') }),
        z.strictObject({
          tab: tabSchema,
          status: z.enum(['not_sent', 'unknown']),
          error: z.string(),
        }),
      ]),
    )
    .min(1)
    .max(100),
});
export type CloseTabsResult = z.infer<typeof closeTabsResultSchema>;
export const findTextInputSchema = z.strictObject({
  tab: tabSchema,
  query: z.string().min(1).max(1000),
});
export type FindTextInput = z.infer<typeof findTextInputSchema>;
export const pointInputSchema = z.strictObject({
  view: z.uuid(),
  x: z.number().nonnegative(),
  y: z.number().nonnegative(),
});
export type PointInput = z.infer<typeof pointInputSchema>;
function refineSemanticActionTarget(
  value: {
    readonly view?: string | undefined;
    readonly tab?: number | undefined;
    readonly x?: number | undefined;
    readonly y?: number | undefined;
    readonly label?: string | undefined;
  },
  ctx: z.RefinementCtx,
  noun: 'control' | 'field',
  verb: 'clicks' | 'writes',
): void {
  const hasCoords = value.x !== undefined || value.y !== undefined;
  const bothCoords = value.x !== undefined && value.y !== undefined;
  if (hasCoords && !bothCoords)
    ctx.addIssue({
      code: 'custom',
      message: 'Pass both x and y coordinates.',
    });
  if (bothCoords === (value.label !== undefined))
    ctx.addIssue({
      code: 'custom',
      message: `Pass either x/y coordinates or a ${noun} label.`,
    });
  if (bothCoords && value.view === undefined)
    ctx.addIssue({
      code: 'custom',
      message: `Coordinate ${verb} require a pictured view.`,
    });
  if (bothCoords && value.tab !== undefined)
    ctx.addIssue({
      code: 'custom',
      message: 'Pass view (not tab) with pictured coordinates.',
    });
  if (
    value.label !== undefined &&
    (value.view === undefined) === (value.tab === undefined)
  )
    ctx.addIssue({
      code: 'custom',
      message: `Label ${verb} require either view or tab.`,
    });
}
export const clickInputSchema = z
  .strictObject({
    view: z
      .uuid()
      .optional()
      .describe(
        'Current image view ID (required with x/y; optional with label).',
      ),
    tab: tabSchema
      .optional()
      .describe('Target tab ID when acting directly by label without a view.'),
    x: z.number().nonnegative().optional(),
    y: z.number().nonnegative().optional(),
    label: semanticLabelSchema
      .optional()
      .describe(
        'Visible text or accessibility label of a unique control in the top document.',
      ),
    observe: observeModeSchema.optional(),
  })
  .superRefine((value, ctx) => {
    refineSemanticActionTarget(value, ctx, 'control', 'clicks');
  });
export type ClickInput = z.infer<typeof clickInputSchema>;
export const dragInputSchema = pointInputSchema.extend({
  to_x: z.number().nonnegative(),
  to_y: z.number().nonnegative(),
});
export type DragInput = z.infer<typeof dragInputSchema>;
export const scrollInputSchema = pointInputSchema.extend({
  direction: z.enum(['up', 'down', 'left', 'right']),
});
export type ScrollInput = z.infer<typeof scrollInputSchema>;
export const seekVideoInputSchema = pointInputSchema.extend({
  seconds: z.number().nonnegative(),
});
export type SeekVideoInput = z.infer<typeof seekVideoInputSchema>;
export const VIDEO_MAX_RANGES = 16;
export const VIDEO_MAX_TRACKS = 32;
const VIDEO_MAX_CUES = 500;
const VIDEO_MAX_CUE_CHARS = 60_000;
export const VIDEO_MAX_CUE_TEXT_CHARS = 2_000;
export const VIDEO_MAX_CHAPTERS = 64;
export const VIDEO_MAX_CHAPTER_TEXT_CHARS = 500;
export const VIDEO_MAX_SAMPLE_COUNT = 16;
export const VIDEO_DEFAULT_MAX_CUES = 200;
export const VIDEO_DEFAULT_MAX_CHARS = 24_000;
export const VIDEO_DEFAULT_MAX_WIDTH = 1280;
const VIDEO_MIN_MAX_WIDTH = 320;
const VIDEO_MAX_MAX_WIDTH = 1920;

function refineTimeRange(
  value: {
    readonly start?: number | undefined;
    readonly end?: number | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (
    value.start !== undefined &&
    value.end !== undefined &&
    value.start > value.end
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['end'],
      message: 'end must be greater than or equal to start.',
    });
  }
}

export const inspectVideoInputSchema = pointInputSchema
  .extend({
    track: z
      .int()
      .nonnegative()
      .max(VIDEO_MAX_TRACKS - 1)
      .optional(),
    start: z.number().nonnegative().optional(),
    end: z.number().nonnegative().optional(),
    max_cues: z.int().min(1).max(VIDEO_MAX_CUES).optional(),
    max_chars: z.int().min(200).max(VIDEO_MAX_CUE_CHARS).optional(),
  })
  .superRefine(refineTimeRange);
export type InspectVideoInput = z.infer<typeof inspectVideoInputSchema>;
export const sampleVideoSourceSchema = z.enum(['frames', 'thumbnails']);
export type SampleVideoSource = z.infer<typeof sampleVideoSourceSchema>;
export const sampleVideoInputSchema = pointInputSchema
  .extend({
    source: sampleVideoSourceSchema.optional(),
    timestamps: z
      .array(z.number().nonnegative())
      .min(1)
      .max(VIDEO_MAX_SAMPLE_COUNT)
      .optional(),
    start: z.number().nonnegative().optional(),
    end: z.number().nonnegative().optional(),
    count: z.int().min(1).max(VIDEO_MAX_SAMPLE_COUNT).optional(),
    max_width: z
      .int()
      .min(VIDEO_MIN_MAX_WIDTH)
      .max(VIDEO_MAX_MAX_WIDTH)
      .optional(),
    restore_time: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.timestamps !== undefined &&
      (value.start !== undefined ||
        value.end !== undefined ||
        value.count !== undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['timestamps'],
        message: 'Provide either timestamps or start/end/count, not both.',
      });
    }
    refineTimeRange(value, ctx);
  });
export type SampleVideoInput = z.infer<typeof sampleVideoInputSchema>;
export const navigateTabInputSchema = z.strictObject({
  tab: tabSchema,
  url: z.url({ protocol: /^https?$/u }),
});
export type NavigateTabInput = z.infer<typeof navigateTabInputSchema>;
const sanitizedOriginPathSchema = z.string().refine((value) => {
  const url = URL.parse(value);
  return (
    url !== null &&
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    value === url.origin + url.pathname
  );
}, 'A navigation URL must contain only its HTTP(S) origin and path.');
export const navigateTabLoadingStateSchema = z.enum([
  'loading',
  'complete',
  'error',
  'superseded',
  'unknown',
]);
export type NavigateTabLoadingState = z.infer<
  typeof navigateTabLoadingStateSchema
>;
export const navigateTabResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    tab: tabSchema,
    status: z.literal('requested'),
    loading_state: navigateTabLoadingStateSchema.optional(),
    reason: z.string().min(1).max(300).optional(),
  }),
  z.strictObject({
    tab: tabSchema,
    status: z.literal('observed'),
    url: sanitizedOriginPathSchema,
  }),
  z.strictObject({
    tab: tabSchema,
    status: z.literal('redirected'),
    url: sanitizedOriginPathSchema,
  }),
]);
export type NavigateTabResult = z.infer<typeof navigateTabResultSchema>;
export const openLinkInputSchema = z
  .strictObject({
    tab: tabSchema
      .optional()
      .describe(
        'Optional when url is passed (opens in the task’s existing tab-group window or the last-focused regular Chrome window); required with link_ref as the opener tab.',
      ),
    url: navigateTabInputSchema.shape.url.optional(),
    link_ref: z
      .uuid()
      .optional()
      .describe('Reference from the latest text read of this tab.'),
  })
  .refine(
    ({ url, link_ref }) => (url === undefined) !== (link_ref === undefined),
    'Pass exactly one of url or link_ref.',
  )
  .refine(({ tab, link_ref }) => link_ref === undefined || tab !== undefined, {
    message: 'Pass the opener tab ID when using link_ref.',
    path: ['tab'],
  });
export type OpenLinkInput = z.infer<typeof openLinkInputSchema>;
const writeTextSchema = z.string().max(1_000_000);
export const writeInputSchema = z
  .strictObject({
    view: z
      .uuid()
      .optional()
      .describe(
        'Current image view ID (required with x/y; optional with label).',
      ),
    tab: tabSchema
      .optional()
      .describe('Target tab ID when writing directly by label without a view.'),
    x: z.number().nonnegative().optional(),
    y: z.number().nonnegative().optional(),
    label: semanticLabelSchema
      .optional()
      .describe(
        'Visible label, aria-label, aria-labelledby, title, or placeholder of a unique field in the top document.',
      ),
    text: writeTextSchema,
    observe: observeModeSchema.optional(),
  })
  .superRefine((value, ctx) => {
    refineSemanticActionTarget(value, ctx, 'field', 'writes');
  });
export type WriteInput = z.infer<typeof writeInputSchema>;
export const writeFieldTargetSchema = z
  .strictObject({
    x: z.number().nonnegative().optional(),
    y: z.number().nonnegative().optional(),
    label: semanticLabelSchema.optional(),
    text: writeTextSchema,
  })
  .superRefine((field, ctx) => {
    const hasCoords = field.x !== undefined || field.y !== undefined;
    const bothCoords = field.x !== undefined && field.y !== undefined;
    if (hasCoords && !bothCoords)
      ctx.addIssue({
        code: 'custom',
        message: 'Pass both x and y coordinates for a field.',
      });
    if (bothCoords === (field.label !== undefined))
      ctx.addIssue({
        code: 'custom',
        message: 'Each field must pass either x/y coordinates or label.',
      });
  });
export const writeFieldsInputSchema = z
  .strictObject({
    view: z.uuid().optional(),
    tab: tabSchema.optional(),
    fields: z.array(writeFieldTargetSchema).min(1).max(8),
    observe: observeModeSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.view === undefined) === (value.tab === undefined))
      ctx.addIssue({
        code: 'custom',
        message: 'Pass either view or tab.',
      });
    let picturedViewActive = value.view !== undefined;
    for (const field of value.fields) {
      if (
        (field.x !== undefined || field.y !== undefined) &&
        !picturedViewActive
      ) {
        ctx.addIssue({
          code: 'custom',
          message:
            value.tab !== undefined
              ? 'Coordinate fields require view; tab-only calls must use label.'
              : 'Coordinate fields cannot follow a label field.',
        });
        break;
      }
      if (field.label !== undefined) picturedViewActive = false;
    }
  });
export type WriteFieldsInput = z.infer<typeof writeFieldsInputSchema>;
export const clickPointsInputSchema = z.strictObject({
  view: z.uuid(),
  points: z
    .array(pointInputSchema.omit({ view: true }))
    .min(1)
    .max(8),
});
export type ClickPointsInput = z.infer<typeof clickPointsInputSchema>;
export const clickSequenceInputSchema = z.strictObject({
  view: z.uuid(),
  targets: z
    .array(
      z.union([
        pointInputSchema.omit({ view: true }),
        z.strictObject({ label: semanticLabelSchema }),
      ]),
    )
    .min(1)
    .max(8)
    .refine(
      (targets) =>
        targets.every((target, index) => index === 0 || 'label' in target),
      'Only the first target may use pictured coordinates.',
    ),
  observe: observeModeSchema.optional(),
});
export type ClickSequenceInput = z.infer<typeof clickSequenceInputSchema>;
/**
 * The keys press_key and run_steps can send. Page input is untrusted, so the
 * browser performs no default action for it: Capture performs the defaults it
 * can reproduce exactly (Enter, Backspace, Delete) and sends the others as
 * events only. Tab, Space and printable keys are absent because their defaults
 * (focus traversal, activation, text entry) cannot be reproduced that way;
 * write enters text.
 */
export const PAGE_KEYS = [
  'Enter',
  'Escape',
  'Backspace',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
] as const;
export const pageKeySchema = z.enum(PAGE_KEYS);
export type PageKey = z.infer<typeof pageKeySchema>;
export const pressKeyInputSchema = pointInputSchema.extend({
  key: z.union([
    pageKeySchema,
    z.strictObject({
      shortcut: z.string().regex(/^[a-z0-9]$/u),
      meta: z.boolean().optional(),
      ctrl: z.boolean().optional(),
      alt: z.boolean().optional(),
      shift: z.boolean().optional(),
      focused_editor: z.boolean().optional(),
    }),
    z.strictObject({ paste: writeTextSchema.min(1) }),
  ]),
  observe: observeModeSchema.optional(),
});
export type PressKeyInput = z.infer<typeof pressKeyInputSchema>;
const picturedStepPoint = pointInputSchema.omit({ view: true }).shape;
const runStepSchema = z.union([
  z.strictObject({ action: z.literal('click'), ...picturedStepPoint }),
  z.strictObject({ action: z.literal('click'), label: semanticLabelSchema }),
  z.strictObject({
    action: z.literal('write'),
    ...picturedStepPoint,
    text: writeTextSchema,
  }),
  z.strictObject({
    action: z.literal('write'),
    label: semanticLabelSchema,
    text: writeTextSchema,
  }),
  z.strictObject({ action: z.literal('key'), key: pageKeySchema }),
  z.strictObject({ action: z.literal('read_text') }),
]);
export const runStepsInputSchema = z
  .strictObject({
    view: z.uuid().optional(),
    tab: tabSchema.optional(),
    steps: z.array(runStepSchema).min(1).max(8),
    observe: observeModeSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.view === undefined) === (value.tab === undefined))
      ctx.addIssue({
        code: 'custom',
        message: 'Pass either view or tab.',
      });
    if (value.steps[0]?.action === 'key')
      ctx.addIssue({
        code: 'custom',
        message:
          'A key step follows the click or write whose target receives it.',
      });
    for (let index = 1; index < value.steps.length; index += 1) {
      if (
        value.steps[index]?.action === 'key' &&
        value.steps[index - 1]?.action === 'read_text'
      )
        ctx.addIssue({
          code: 'custom',
          message:
            'A key step must follow a click, write, or key step, not read_text.',
        });
    }
    let picturedViewActive = value.view !== undefined;
    for (const step of value.steps) {
      if ('x' in step && !picturedViewActive) {
        ctx.addIssue({
          code: 'custom',
          message:
            value.tab !== undefined
              ? 'Coordinate steps require view; tab-only calls must use label.'
              : 'Coordinate steps cannot follow a label or read_text step.',
        });
        break;
      }
      if (step.action === 'read_text' || 'label' in step)
        picturedViewActive = false;
    }
  });
export type RunStepsInput = z.infer<typeof runStepsInputSchema>;
export const uploadFileInputSchema = pointInputSchema.extend({
  file: fileBytesInputSchema,
});
export type UploadFileInput = z.infer<typeof uploadFileInputSchema>;
const preparedUploadFileInputSchema = uploadFileInputSchema.extend({
  sha256: attachedFileSchema.shape.sha256,
  size_bytes: attachedFileSchema.shape.size_bytes,
});
export type PreparedUploadFileInput = z.infer<
  typeof preparedUploadFileInputSchema
>;
export const pageTimingsSchema = z.strictObject({
  guardMs: z.number().nonnegative().optional(),
  inputMs: z.number().nonnegative().optional(),
  captureMs: z.number().nonnegative(),
  measureMs: z.number().nonnegative(),
  renderMs: z.number().nonnegative(),
  documents: z.int().nonnegative(),
  extensionMs: z.number().nonnegative().optional(),
  bridgeMs: z.number().nonnegative().optional(),
  clickSchedulerMs: z.number().nonnegative().optional(),
  clickPopupStartMs: z.number().nonnegative().optional(),
  clickSourceMs: z.number().nonnegative().optional(),
  clickPopupFinishMs: z.number().nonnegative().optional(),
  clickPageMs: z.number().nonnegative().optional(),
  clickPageValidationMs: z.number().nonnegative().optional(),
  clickPageEventsMs: z.number().nonnegative().optional(),
});
export type PageTimings = z.infer<typeof pageTimingsSchema>;
/**
 * Every reason Capture's background runtime gives for layout it cannot
 * measure. tests/browser-bridge/page-view.test.ts checks this list against the
 * runtime's source.
 */
export const BACKGROUND_LAYOUT_REASONS = [
  'unresolved layout dimensions',
  'non-HTML or foreign-document layout',
  'device-pixel layout observations',
  'inline embedded-content layout',
  'fragmented layout',
  'vertical writing modes',
  'unsupported box sizing',
  'reserved scrollbar gutters',
  'scrollbar-dependent box geometry',
  'multi-column layout',
] as const;
export type BackgroundLayoutReason = (typeof BACKGROUND_LAYOUT_REASONS)[number];
// Older peers require a UUID on every image. Reserve the nil UUID for a
// read-only rendering, which cannot be used as an input target.
export const readOnlyPdfView = '00000000-0000-0000-0000-000000000000';
export const pageViewSchema = z.strictObject({
  response_status: responseStatusSchema.optional(),
  mode: z.literal('image').default('image'),
  view: z.uuid(),
  url: z.string(),
  title: z.string(),
  settling: z.enum(['settled', 'changing']),
  // How many callbacks of a background tab's page, or of its frames, threw
  // while Capture ran them for this capture. Each was reported to the page
  // where it has reportError, as the browser does, and the capture went on.
  // Only the count is carried: an exception's text is page-controlled, and a
  // third-party frame could address the model through it.
  script_errors: z.int().positive().optional(),
  // Why Capture could not measure some of a background tab's layout the page
  // observes (for example, a size that depends on whether a scrollbar shows):
  // those parts may differ from the shown tab. Only Capture's own phrases are
  // accepted; the runtime that reports them runs in the page, which could
  // otherwise put its own words here.
  background_layout_incomplete: z
    .array(z.enum(BACKGROUND_LAYOUT_REASONS))
    .min(1)
    .max(BACKGROUND_LAYOUT_REASONS.length)
    .optional(),
  png: pngSchema,
  openedTabs: z.array(tabSchema).optional(),
  attached_file: attachedFileSchema.optional(),
  timings: pageTimingsSchema.optional(),
});
export type PageView = z.infer<typeof pageViewSchema>;

export const pageTextSchema = z.strictObject({
  response_status: responseStatusSchema.optional(),
  mode: z.literal('text'),
  url: z.string(),
  title: z.string(),
  text: z.string().max(120_000),
  scope: z.literal('loaded_top_document'),
  limited_by: z.enum(['none', 'characters', 'nodes', 'time']),
  omitted_subtrees: z.strictObject({
    hidden: z.int().nonnegative(),
    chrome: z.int().nonnegative(),
    embedded_documents: z.int().nonnegative(),
    graphics: z.int().nonnegative(),
  }),
  openedTabs: z.array(tabSchema).optional(),
});
export type PageText = z.infer<typeof pageTextSchema>;
export const seePageResultSchema = z.discriminatedUnion('mode', [
  pageViewSchema,
  pageTextSchema,
]);
export type SeePageResult = z.infer<typeof seePageResultSchema>;
export const actionPageResultSchema = z.union([pageViewSchema, pageTextSchema]);
export type ActionPageResult = z.infer<typeof actionPageResultSchema>;

const findCoverage = {
  searched_documents: z.int().nonnegative(),
  unavailable_frames: z.int().nonnegative(),
  first_unavailable_reason: z.string().nullable(),
  scope_complete: z.boolean(),
  reveal_error: z.string().nullable(),
};
export const findSummarySchema = z.discriminatedUnion('found', [
  z.strictObject({
    ...findCoverage,
    found: z.literal(true),
    visibility: z.enum(['in_view', 'hidden', 'offscreen', 'unavailable']),
  }),
  z.strictObject({
    ...findCoverage,
    found: z.literal(false),
    visibility: z.null(),
  }),
]);
export type FindSummary = z.infer<typeof findSummarySchema>;
export const findTextResultSchema = z.strictObject({
  page: pageViewSchema,
  find: findSummarySchema,
});
export type FindTextResult = z.infer<typeof findTextResultSchema>;
// Tolerate additive metadata from newer extensions on seek replies without
// closing the browser socket over an unknown optional field.
export const seekVideoSummarySchema = z.object({
  current_time: z.number().nonnegative(),
  duration: z.number().nonnegative(),
});
export type SeekVideoSummary = z.infer<typeof seekVideoSummarySchema>;
export const seekVideoResultSchema = z.object({
  page: pageViewSchema,
  video: seekVideoSummarySchema,
});
export type SeekVideoResult = z.infer<typeof seekVideoResultSchema>;
// Tolerate additive metadata from newer extensions on video inspect/sample
// replies without closing the browser socket over an unknown optional field.
export const videoTimeRangeSchema = z.object({
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
});
export type VideoTimeRange = z.infer<typeof videoTimeRangeSchema>;
function tolerantEnum<
  const Known extends readonly [string, ...string[]],
  const Fallback extends string,
>(known: Known, fallback: Fallback) {
  return z
    .string()
    .transform(
      (value): Known[number] | Fallback =>
        known.find((entry) => entry === value) ?? fallback,
    );
}
const tolerantVideoTrackStatusSchema = tolerantEnum(
  ['loaded', 'empty', 'error', 'timeout'],
  'other',
);
const tolerantSourceKindSchema = tolerantEnum(
  ['none', 'blob', 'same-origin', 'cross-origin'],
  'other',
);
const tolerantSampledFrameStatusSchema = tolerantEnum(
  ['ok', 'failed'],
  'other',
);
const tolerantCaptureMethodSchema = tolerantEnum(
  ['live', 'cors-decoder', 'hidden-decoder', 'vtt-thumbnails'],
  'other',
);
const tolerantVideoInputStateSchema = tolerantEnum(
  ['sent', 'not_sent'],
  'unknown',
).default('unknown');
export const videoTrackSummarySchema = z.object({
  index: z.int().nonnegative(),
  kind: z.string(),
  label: z.string(),
  language: z.string(),
  mode: z.enum(['disabled', 'hidden', 'showing']),
  cue_count: z.int().nonnegative().nullable(),
  has_track_element: z.boolean(),
  status: tolerantVideoTrackStatusSchema.optional(),
});
export type VideoTrackSummary = z.infer<typeof videoTrackSummarySchema>;
export const videoCueSchema = z.object({
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
  text: z.string(),
});
export type VideoCue = z.infer<typeof videoCueSchema>;
export const inspectVideoResultSchema = z.object({
  covered: z.boolean(),
  current_time: z.number().nonnegative().nullable(),
  duration: z.number().nonnegative().nullable(),
  live: z.boolean(),
  paused: z.boolean(),
  ended: z.boolean(),
  muted: z.boolean(),
  ready_state: z.int().min(0).max(4),
  network_state: z.int().min(0).max(3),
  loading: z.boolean(),
  video_width: z.int().nonnegative(),
  video_height: z.int().nonnegative(),
  cross_origin: z.string().nullable(),
  source_kind: tolerantSourceKindSchema,
  buffered: z.array(videoTimeRangeSchema),
  seekable: z.array(videoTimeRangeSchema),
  tracks: z.array(videoTrackSummarySchema),
  selected_track: z.int().nonnegative().nullable(),
  thumbnail_cues: z.int().nonnegative(),
  total_cues: z.int().nonnegative(),
  truncated: z.boolean(),
  cues: z.array(videoCueSchema),
  chapters: z.array(videoCueSchema),
});
export type InspectVideoResult = z.infer<typeof inspectVideoResultSchema>;
export const sampledVideoFrameSchema = z.object({
  index: z.int().nonnegative(),
  requested_time: z.number().nonnegative(),
  actual_time: z.number().nonnegative().nullable(),
  status: tolerantSampledFrameStatusSchema,
  error: z.string().optional(),
});
export type SampledVideoFrame = z.infer<typeof sampledVideoFrameSchema>;
export const sampleVideoResultSchema = z.object({
  png: z.string().min(1),
  width: z.int().positive(),
  height: z.int().positive(),
  cols: z.int().positive(),
  rows: z.int().positive(),
  tile_width: z.int().positive(),
  tile_height: z.int().positive(),
  duration: z.number().nonnegative(),
  original_time: z.number().nonnegative(),
  restored_time: z.number().nonnegative().nullable(),
  restore_error: z.string().optional(),
  video_width: z.int().positive(),
  video_height: z.int().positive(),
  capture_method: tolerantCaptureMethodSchema,
  input: tolerantVideoInputStateSchema,
  frames: z.array(sampledVideoFrameSchema).min(1),
});
export type SampleVideoResult = z.infer<typeof sampleVideoResultSchema>;

export const browserFailureSchema = z.strictObject({
  stage: z.enum([
    'dispatch',
    'observation',
    'measurement',
    'render',
    'transport',
    'deadline',
  ]),
  code: z.string().min(1),
  action: z
    .strictObject({
      status: z.enum(['succeeded', 'failed', 'not-attempted', 'unknown']),
      result: z.record(z.string(), z.json()).nullable(),
    })
    .nullable(),
});
export type BrowserFailure = z.infer<typeof browserFailureSchema>;
const batchInputReceiptsSchema = z
  .array(
    z.strictObject({
      index: z.int().nonnegative(),
      input: z.enum(['not_sent', 'sent', 'unknown']),
    }),
  )
  .min(1)
  .max(8)
  .refine(
    (fields) => fields.every((field, index) => field.index === index),
    'Input receipts must correspond to array order.',
  );
export const writeFieldsResultSchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('complete'),
    page: actionPageResultSchema,
    fields: batchInputReceiptsSchema.refine(
      (fields) => fields.every((field) => field.input === 'sent'),
      'A complete field batch must report every input as sent.',
    ),
  }),
  z
    .strictObject({
      state: z.literal('stopped'),
      page: actionPageResultSchema.nullable(),
      fields: batchInputReceiptsSchema,
      field: z.int().nonnegative().nullable(),
      error: z.string().min(1),
      failure: browserFailureSchema,
    })
    .refine(
      (result) => result.field === null || result.field < result.fields.length,
      'The stopped field must identify a returned field receipt.',
    ),
]);
export type WriteFieldsResult = z.infer<typeof writeFieldsResultSchema>;
export const clickPointsResultSchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('complete'),
    page: actionPageResultSchema,
    points: batchInputReceiptsSchema.refine(
      (points) => points.every((point) => point.input === 'sent'),
      'A complete click batch must report every input as sent.',
    ),
  }),
  z
    .strictObject({
      state: z.literal('stopped'),
      page: actionPageResultSchema.nullable(),
      points: batchInputReceiptsSchema,
      point: z.int().nonnegative().nullable(),
      error: z.string().min(1),
      failure: browserFailureSchema,
    })
    .refine(
      (result) => result.point === null || result.point < result.points.length,
      'The stopped point must identify a returned input receipt.',
    ),
]);
export type ClickPointsResult = z.infer<typeof clickPointsResultSchema>;
const runStepReceiptsSchema = z
  .array(
    z.strictObject({
      index: z.int().nonnegative(),
      input: z.enum(['not_sent', 'sent', 'unknown']),
      text: pageTextSchema.optional(),
    }),
  )
  .min(1)
  .max(8)
  .refine(
    (steps) => steps.every((step, index) => step.index === index),
    'Input receipts must correspond to array order.',
  );
export const runStepsResultSchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('complete'),
    page: actionPageResultSchema,
    steps: runStepReceiptsSchema.refine(
      (steps) =>
        steps.every((step) =>
          step.text !== undefined
            ? step.input === 'not_sent'
            : step.input === 'sent',
        ),
      'A complete step batch must report every input as sent and every text read as not_sent.',
    ),
  }),
  z
    .strictObject({
      state: z.literal('stopped'),
      page: actionPageResultSchema.nullable(),
      steps: runStepReceiptsSchema,
      step: z.int().nonnegative().nullable(),
      error: z.string().min(1),
      failure: browserFailureSchema,
    })
    .refine(
      (result) => result.step === null || result.step < result.steps.length,
      'The stopped step must identify a returned input receipt.',
    ),
]);
export type RunStepsResult = z.infer<typeof runStepsResultSchema>;

// Responses are ordered chunks, validated before dispatch to the caller.
export const browserResponseChunkCharacters = 24_000;
export const browserResponseChunkSchema = z.strictObject({
  type: z.literal('response_chunk'),
  id: z.uuid(),
  index: z.int().nonnegative(),
  count: z.int().positive(),
  data: z.string().min(1).max(browserResponseChunkCharacters),
});
export type BrowserResponseChunk = z.infer<typeof browserResponseChunkSchema>;
const browserRequestRoutingShape = {
  id: z.uuid(),
  browser: browserTargetSchema.shape.browser,
};
export const browserRequestSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...browserRequestRoutingShape,
    type: z.literal('read_file'),
    file_id: z.uuid(),
  }),
  z.strictObject({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('tabs'),
    details: z.literal(true).optional(),
  }),
  seePageInputSchema.extend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('see_page'),
  }),
  reloadTabInputSchema.extend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('reload_tab'),
  }),
  closeTabsInputSchema.extend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('close_tabs'),
  }),
  findTextInputSchema.extend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('find_text'),
  }),
  clickInputSchema.safeExtend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('click'),
  }),
  dragInputSchema.extend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('drag'),
  }),
  scrollInputSchema.extend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('scroll'),
  }),
  seekVideoInputSchema.extend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('seek_video'),
  }),
  inspectVideoInputSchema.safeExtend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('inspect_video'),
  }),
  sampleVideoInputSchema.safeExtend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('sample_video'),
  }),
  openLinkInputSchema.safeExtend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('open_link'),
  }),
  navigateTabInputSchema.extend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('navigate_tab'),
    details: z.literal(true).optional(),
  }),
  writeInputSchema.safeExtend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('write'),
  }),
  writeFieldsInputSchema.safeExtend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('write_fields'),
  }),
  clickPointsInputSchema.extend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('click_points'),
  }),
  clickSequenceInputSchema.safeExtend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('click_sequence'),
  }),
  preparedUploadFileInputSchema.extend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('upload_file'),
  }),
  pressKeyInputSchema.extend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('press_key'),
  }),
  runStepsInputSchema.safeExtend({
    ...browserRequestRoutingShape,
    context: threadContextSchema,
    type: z.literal('run_steps'),
  }),
]);
export type BrowserRequest = z.infer<typeof browserRequestSchema>;
const browserRequestEnvelopeSchema = z.object({
  ...browserRequestRoutingShape,
  type: z.string().min(1),
});
export interface BrowserRequestSchemaIssue {
  readonly code: string;
  readonly path: readonly PropertyKey[];
  readonly keys?: readonly string[];
}
export type ParsedBrowserRequest =
  | { readonly status: 'ok'; readonly request: BrowserRequest }
  | {
      readonly status: 'unsupported';
      readonly id: string;
      readonly type: string;
      readonly issues: readonly BrowserRequestSchemaIssue[];
    }
  | {
      readonly status: 'invalid';
      readonly reason: string;
    };

function summarizeSchemaIssue(
  issue: z.core.$ZodIssue,
): BrowserRequestSchemaIssue {
  if (issue.code === 'unrecognized_keys')
    return { code: issue.code, path: issue.path, keys: issue.keys };
  return { code: issue.code, path: issue.path };
}

const connectorControlTypes = new Set<string>([
  connectorConfirmedSchema.shape.type.value,
  connectorExclusionsSchema.shape.type.value,
  connectorReadySchema.shape.type.value,
]);

/**
 * Decode a cloud command for one browser installation.
 *
 * A malformed envelope, socket control message type, or mismatched browser ID
 * is a protocol error (`invalid`). A valid command envelope for this
 * installation that fails `browserRequestSchema` (such as an unknown command
 * type or an additive parameter from a newer Worker) returns `unsupported` so
 * the extension can answer `not-attempted` without dropping the socket.
 */
export function parseBrowserRequest(
  value: unknown,
  expectedBrowser: string,
): ParsedBrowserRequest {
  const envelope = browserRequestEnvelopeSchema.safeParse(value);
  if (!envelope.success) {
    const issues = envelope.error.issues.map(summarizeSchemaIssue);
    return {
      status: 'invalid',
      reason: `Cloud request envelope mismatch: ${JSON.stringify(issues)}`,
    };
  }
  if (connectorControlTypes.has(envelope.data.type))
    return {
      status: 'invalid',
      reason: `Unexpected socket control message type: ${envelope.data.type}.`,
    };
  if (envelope.data.browser !== expectedBrowser)
    return {
      status: 'invalid',
      reason: 'The cloud command targets another browser installation.',
    };
  const parsed = browserRequestSchema.safeParse(value);
  if (parsed.success) return { status: 'ok', request: parsed.data };
  return {
    status: 'unsupported',
    id: envelope.data.id,
    type: envelope.data.type,
    issues: parsed.error.issues.map(summarizeSchemaIssue),
  };
}
export const browserResponseSchema = z.union([
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(true),
    type: z.literal('read_file'),
    result: encodedLocalFileSchema,
  }),
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(true),
    type: z.literal('close_tabs'),
    result: closeTabsResultSchema,
  }),
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(true),
    type: z.literal('find_text'),
    result: findTextResultSchema,
  }),
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(true),
    type: z.literal('seek_video'),
    result: seekVideoResultSchema,
  }),
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(true),
    type: z.literal('inspect_video'),
    result: inspectVideoResultSchema,
  }),
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(true),
    type: z.literal('sample_video'),
    result: sampleVideoResultSchema,
  }),
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(true),
    type: z.literal('click_sequence'),
    result: clickPointsResultSchema,
  }),
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(true),
    type: z.literal('click_points'),
    result: clickPointsResultSchema,
  }),
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(true),
    type: z.literal('write_fields'),
    result: writeFieldsResultSchema,
  }),
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(true),
    type: z.literal('run_steps'),
    result: runStepsResultSchema,
  }),
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(true),
    type: z.literal('tabs'),
    tabs: tabsSchema,
  }),
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(true),
    type: z.literal('open_link'),
    tab: tabSchema,
  }),
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(true),
    type: z.literal('navigate_tab'),
    result: navigateTabResultSchema,
  }),
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(true),
    type: z.literal('see_page'),
    page: seePageResultSchema,
  }),
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(true),
    type: z.enum(['click', 'write', 'press_key']),
    page: actionPageResultSchema,
  }),
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(true),
    type: z.enum(['reload_tab', 'drag', 'scroll', 'upload_file']),
    page: pageViewSchema,
  }),
  z.strictObject({
    id: z.uuid(),
    ok: z.literal(false),
    error: z.string().min(1),
    failure: browserFailureSchema,
  }),
]);
export type BrowserResponse = z.infer<typeof browserResponseSchema>;

export function serializeBrowserResponse(
  wire: BrowserResponse,
  pageStatus: boolean,
): string {
  // Older Workers strictly parse every nested page, including run_steps reads.
  return pageStatus
    ? JSON.stringify(wire)
    : JSON.stringify(wire, (key, value: unknown) =>
        key === 'response_status' ? undefined : value,
      );
}

/**
 * Wire shape         Image used by timing and monitor callers
 * page               The image, or null for text
 * result.page        The image, or null for a batch stopped without one
 * metadata or error  null
 */
export function responseImage(response: BrowserResponse): PageView | null {
  if (!response.ok) return null;
  if ('page' in response)
    return response.page.mode === 'image' ? response.page : null;
  if ('result' in response && 'page' in response.result) {
    const page = response.result.page;
    return page !== null && page.mode === 'image' ? page : null;
  }
  return null;
}

/**
 * Whether a successful browser response carries any page image or DOM text
 * observation (including intermediate `run_steps` `read_text` receipts).
 */
export function responseHasObservation(response: BrowserResponse): boolean {
  if (!response.ok) return false;
  if (response.type === 'inspect_video' || response.type === 'sample_video')
    return true;
  if ('page' in response) return true;
  if ('result' in response && 'page' in response.result) {
    if (response.result.page !== null) return true;
    if (
      response.type === 'run_steps' &&
      response.result.steps.some((step) => step.text !== undefined)
    )
      return true;
  }
  return false;
}
