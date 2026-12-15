// The capture-paths eval worker exposes `ventriloPaths` on its global object;
// the Node runner calls it over the DevTools protocol and validates each
// result with the schema below. Like the fidelity eval's contract, the shapes
// are structural: only the fields the runner reads.
import { z } from 'zod';

const boxSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});

export const inspectionSchema = z.object({
  hidden: z.boolean(),
  /** Boxes of the requested selectors that have one. */
  rects: z.record(z.string(), boxSchema),
  /** Whether each image in the viewport has decoded pixels. */
  loaded: z.record(z.string(), z.boolean()),
  /** Whether each image with an ID is complete (loaded, failed or refused). */
  complete: z.record(z.string(), z.boolean()),
  /** Paths the fixture's policy refused, as the page was told, in order. */
  refused: z.array(z.string()),
  /** The fixture's name and city fields. */
  values: z.array(z.string().nullable()),
  /** The fixture's status output. */
  status: z.string().nullable(),
  // The fidelity eval's view state: scroll position and comparison masks.
  scrollY: z.number(),
  scrollHeight: z.number(),
  masks: z.array(boxSchema).readonly(),
});
export type Inspection = z.infer<typeof inspectionSchema>;

const pageImageSchema = z.object({ view: z.string(), png: z.string() });
const batchSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('complete'), page: pageImageSchema }),
  z.object({
    state: z.literal('stopped'),
    page: pageImageSchema.nullable(),
    error: z.string(),
  }),
]);

const seePageResultSchema = z.discriminatedUnion('mode', [
  pageImageSchema.extend({
    mode: z.literal('image'),
    /** Page callbacks that threw while Capture ran them in a hidden tab. */
    script_errors: z.number().optional(),
    /** Why Capture could not measure some of a hidden tab's observed layout. */
    background_layout_incomplete: z.array(z.string()).optional(),
  }),
  z.object({ mode: z.literal('text') }),
]);
const findTextResultSchema = z.object({
  page: pageImageSchema,
  find: z.object({
    found: z.boolean(),
    visibility: z.string().nullable(),
  }),
});
const seekVideoResultSchema = z.object({
  page: pageImageSchema,
  video: z.object({
    current_time: z.number(),
    duration: z.number(),
  }),
});
const videoCueSchema = z.object({
  start: z.number(),
  end: z.number(),
  text: z.string(),
});
const inspectVideoResultSchema = z.object({
  covered: z.boolean(),
  current_time: z.number().nullable(),
  duration: z.number().nullable(),
  live: z.boolean(),
  paused: z.boolean(),
  ended: z.boolean(),
  muted: z.boolean(),
  ready_state: z.number(),
  network_state: z.number(),
  loading: z.boolean(),
  video_width: z.number(),
  video_height: z.number(),
  cross_origin: z.string().nullable(),
  source_kind: z.enum(['none', 'blob', 'same-origin', 'cross-origin', 'other']),
  buffered: z.array(z.object({ start: z.number(), end: z.number() })),
  seekable: z.array(z.object({ start: z.number(), end: z.number() })),
  tracks: z.array(
    z.object({
      index: z.number(),
      kind: z.string(),
      label: z.string(),
      language: z.string(),
      mode: z.enum(['disabled', 'hidden', 'showing']),
      cue_count: z.number().nullable(),
      has_track_element: z.boolean(),
      status: z
        .enum(['loaded', 'empty', 'error', 'timeout', 'other'])
        .optional(),
    }),
  ),
  selected_track: z.number().nullable(),
  thumbnail_cues: z.number(),
  total_cues: z.number(),
  truncated: z.boolean(),
  cues: z.array(videoCueSchema),
  chapters: z.array(videoCueSchema),
});
const sampleVideoResultSchema = z.object({
  png: z.string(),
  width: z.number(),
  height: z.number(),
  cols: z.number(),
  rows: z.number(),
  tile_width: z.number(),
  tile_height: z.number(),
  duration: z.number(),
  original_time: z.number(),
  restored_time: z.number().nullable(),
  restore_error: z.string().optional(),
  video_width: z.number(),
  video_height: z.number(),
  capture_method: z.enum([
    'live',
    'cors-decoder',
    'hidden-decoder',
    'vtt-thumbnails',
    'other',
  ]),
  frames: z.array(
    z.object({
      index: z.number(),
      requested_time: z.number(),
      actual_time: z.number().nullable(),
      status: z.enum(['ok', 'failed', 'other']),
      error: z.string().optional(),
    }),
  ),
});
type PageImage = z.infer<typeof pageImageSchema>;
type Batch = z.infer<typeof batchSchema>;

/** What each operation of the worker returns. */
export interface PathsResults {
  readonly open: number;
  /** The activated tab. */
  readonly activate: number;
  readonly fitHeight: number;
  /** How many windows were resized. */
  readonly resetWindows: number;
  readonly screenshot: string;
  readonly inspect: Inspection;
  /** The closed tab. */
  readonly close: number;
  /** The tab whose document received the event. */
  readonly notify: number;
  readonly seePage: z.infer<typeof seePageResultSchema>;
  readonly findText: z.infer<typeof findTextResultSchema>;
  readonly writeFields: Batch;
  readonly clickSequence: Batch;
  readonly pressKey: PageImage;
  readonly uploadFile: PageImage;
  readonly scroll: PageImage;
  readonly seekVideo: z.infer<typeof seekVideoResultSchema>;
  readonly inspectVideo: z.infer<typeof inspectVideoResultSchema>;
  readonly sampleVideo: z.infer<typeof sampleVideoResultSchema>;
  readonly monitor: { readonly png: string };
}

export const pathsResults: {
  readonly [K in keyof PathsResults]: z.ZodType<PathsResults[K]>;
} = {
  open: z.number(),
  activate: z.number(),
  fitHeight: z.number(),
  resetWindows: z.number(),
  screenshot: z.string(),
  inspect: inspectionSchema,
  close: z.number(),
  notify: z.number(),
  seePage: seePageResultSchema,
  findText: findTextResultSchema,
  writeFields: batchSchema,
  clickSequence: batchSchema,
  pressKey: pageImageSchema,
  uploadFile: pageImageSchema,
  scroll: pageImageSchema,
  seekVideo: seekVideoResultSchema,
  inspectVideo: inspectVideoResultSchema,
  sampleVideo: sampleVideoResultSchema,
  monitor: z.object({ png: z.string() }),
};

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** The arguments of each operation. */
export interface PathsInputs {
  readonly open: [url: string, active: boolean];
  readonly activate: [tab: number];
  readonly fitHeight: [tab: number, height: number];
  readonly resetWindows: [height: number];
  readonly screenshot: [tab: number];
  readonly inspect: [tab: number, selectors: readonly string[]];
  readonly close: [tab: number];
  /** Dispatches an event of this type on the tab's document, from its page. */
  readonly notify: [tab: number, type: string];
  readonly seePage: [input: { readonly tab: number }];
  readonly findText: [input: { readonly tab: number; readonly query: string }];
  readonly writeFields: [
    input: {
      readonly view: string;
      readonly fields: (Point & { readonly text: string })[];
    },
  ];
  readonly clickSequence: [
    input: {
      readonly view: string;
      readonly targets: (Point | { readonly label: string })[];
    },
  ];
  readonly uploadFile: [
    input: Point & {
      readonly view: string;
      readonly file: {
        readonly file_name: string;
        readonly mime_type: string;
        readonly content_base64: string;
      };
      readonly sha256: string;
      readonly size_bytes: number;
    },
  ];
  readonly pressKey: [
    input: Point & { readonly view: string; readonly key: 'Enter' },
  ];
  readonly scroll: [
    input: Point & {
      readonly view: string;
      readonly direction: 'up' | 'down' | 'left' | 'right';
    },
  ];
  readonly seekVideo: [
    input: Point & {
      readonly view: string;
      readonly seconds: number;
    },
  ];
  readonly inspectVideo: [
    input: Point & {
      readonly view: string;
      readonly track?: number;
      readonly start?: number;
      readonly end?: number;
      readonly max_cues?: number;
      readonly max_chars?: number;
    },
  ];
  readonly sampleVideo: [
    input: Point & {
      readonly view: string;
      readonly source?: 'frames' | 'thumbnails';
      readonly timestamps?: number[];
      readonly start?: number;
      readonly end?: number;
      readonly count?: number;
      readonly max_width?: number;
      readonly restore_time?: boolean;
    },
  ];
  readonly monitor: [tab: number];
}

export type PathsOperation = keyof PathsInputs;
export type PathsResult<K extends PathsOperation> = PathsResults[K];
export type PathsApi = {
  readonly [K in PathsOperation]: (
    ...input: PathsInputs[K]
  ) => Promise<PathsResult<K>>;
};

declare global {
  var ventriloPaths: PathsApi | undefined;
}
