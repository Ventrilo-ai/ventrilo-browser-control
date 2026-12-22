// What the monitor's tape needs to show where a request acted: the pictured
// points it sent input to, and the action view its image result supplied.
import type { MonitorAction, MonitorAttachedFile } from '../monitor/index.ts';
import {
  readOnlyPdfView,
  responseImage,
  type BrowserFailure,
  type BrowserRequest,
  type BrowserResponse,
} from './contracts.ts';

interface PicturedRequest {
  readonly action: MonitorAction;
  /**
   * Maps each batch receipt index to the pictured point index where its failure
   * begins (`action.points.length` for non-pictured trailing targets or steps).
   */
  readonly receiptPoints?: readonly number[] | undefined;
}

function picturedRequest(request: BrowserRequest): PicturedRequest | null {
  if (request.type === 'drag')
    return {
      action: {
        view: request.view,
        points: [
          { x: request.x, y: request.y },
          { x: request.to_x, y: request.to_y },
        ],
      },
    };
  if (
    request.type === 'scroll' ||
    request.type === 'seek_video' ||
    request.type === 'press_key' ||
    request.type === 'upload_file'
  )
    return {
      action: { view: request.view, points: [{ x: request.x, y: request.y }] },
    };
  if (request.type === 'click' || request.type === 'write') {
    if (
      request.view === undefined ||
      request.x === undefined ||
      request.y === undefined
    )
      return null;
    return {
      action: { view: request.view, points: [{ x: request.x, y: request.y }] },
    };
  }
  if (request.type === 'click_points')
    return {
      action: {
        view: request.view,
        points: request.points.map(({ x, y }) => ({ x, y })),
      },
      receiptPoints: request.points.map((_point, index) => index),
    };
  if (request.type === 'write_fields') {
    if (request.view === undefined) return null;
    const points: { x: number; y: number }[] = [];
    const receiptPoints: number[] = [];
    for (const field of request.fields) {
      receiptPoints.push(points.length);
      if (field.x !== undefined && field.y !== undefined)
        points.push({ x: field.x, y: field.y });
    }
    if (points.length === 0) return null;
    return { action: { view: request.view, points }, receiptPoints };
  }
  if (request.type === 'run_steps') {
    if (request.view === undefined) return null;
    // Key, read_text, and label steps have no pictured coordinate point: a
    // failure on them maps to the next pictured point (never ringing an
    // earlier confirmed-sent point).
    const points: { x: number; y: number }[] = [];
    const receiptPoints: number[] = [];
    for (const step of request.steps) {
      receiptPoints.push(points.length);
      if (
        (step.action === 'click' || step.action === 'write') &&
        'x' in step &&
        'y' in step
      )
        points.push({ x: step.x, y: step.y });
    }
    if (points.length === 0) return null;
    return { action: { view: request.view, points }, receiptPoints };
  }
  if (request.type === 'click_sequence') {
    // Only the first target may be pictured; later ones are named controls.
    const first = request.targets[0];
    if (first === undefined || !('x' in first)) return null;
    return {
      action: { view: request.view, points: [{ x: first.x, y: first.y }] },
      receiptPoints: request.targets.map((_target, index) =>
        index === 0 ? 0 : 1,
      ),
    };
  }
  return null;
}

/** The pictured points a request sends input to; null when it sends none. */
export function picturedAction(request: BrowserRequest): MonitorAction | null {
  return picturedRequest(request)?.action ?? null;
}

/** The file an attachment request puts into the page; null for other requests. */
export function attachedFile(
  request: BrowserRequest,
): MonitorAttachedFile | null {
  if (request.type !== 'upload_file') return null;
  return {
    file_name: request.file.file_name,
    size_bytes: request.size_bytes,
    sha256: request.sha256,
  };
}

/** The action view a successful image result supplies, if it has one. */
export function suppliedView(response: BrowserResponse): string | null {
  const view = responseImage(response)?.view;
  return view === readOnlyPdfView ? null : (view ?? null);
}

/** The Chrome tab ID a request directly targets; null for view-based, multi-tab or new-tab requests. */
export function requestTab(request: BrowserRequest): number | null {
  switch (request.type) {
    case 'see_page':
    case 'reload_tab':
    case 'find_text':
    case 'navigate_tab':
      return request.tab;
    case 'click':
    case 'write':
    case 'write_fields':
    case 'run_steps':
      return request.tab ?? null;
    case 'open_link':
    case 'close_tabs':
    case 'tabs':
    case 'read_file':
    case 'drag':
    case 'scroll':
    case 'seek_video':
    case 'inspect_video':
    case 'sample_video':
    case 'click_points':
    case 'click_sequence':
    case 'upload_file':
    case 'press_key':
      return null;
  }
}

/** The prior action view a request consumes; null when it does not act on a view. */
export function requestView(request: BrowserRequest): string | null {
  switch (request.type) {
    case 'drag':
    case 'scroll':
    case 'seek_video':
    case 'inspect_video':
    case 'sample_video':
    case 'click_points':
    case 'click_sequence':
    case 'upload_file':
    case 'press_key':
      return request.view;
    case 'click':
    case 'write':
    case 'write_fields':
    case 'run_steps':
      return request.view ?? null;
    case 'see_page':
    case 'reload_tab':
    case 'find_text':
    case 'navigate_tab':
    case 'open_link':
    case 'close_tabs':
    case 'tabs':
    case 'read_file':
      return null;
  }
}

/** The newly opened Chrome tab ID a response produced, if any. */
export function suppliedTab(response: BrowserResponse): number | null {
  return response.ok && response.type === 'open_link' ? response.tab : null;
}

/**
 * False only when the response establishes that the request attempted no
 * input. Such a request did not act, so the monitor draws nothing for it; a
 * failure that does not say is treated as possibly sent.
 */
export function inputAttempted(response: BrowserResponse): boolean {
  return response.ok || response.failure.action?.status !== 'not-attempted';
}

function failureConfirmsTab(failure: BrowserFailure): boolean {
  if (failure.code === 'sensitive-entry-required') return true;
  return failure.action !== null && failure.action.status !== 'not-attempted';
}

/**
 * Whether the browser confirmed it operated on (or hit a sensitive-entry pause
 * on) the request's tab. Unattempted rejections (including stopped batches that
 * attempted no input) and dispatch failures with `action: null` (such as a
 * missing or closed tab ID) return false so Monitor does not overwrite a valid
 * tab.
 */
export function tabConfirmed(response: BrowserResponse): boolean {
  if (!response.ok) return failureConfirmsTab(response.failure);
  if (
    response.type === 'write_fields' ||
    response.type === 'click_points' ||
    response.type === 'click_sequence' ||
    response.type === 'run_steps'
  ) {
    if (response.result.state === 'complete') return true;
    return (
      response.result.page !== null ||
      failureConfirmsTab(response.result.failure)
    );
  }
  return true;
}

/**
 * How a response ended, for the monitor. A batch that stopped early answers
 * successfully with its receipts, but did not complete what was asked.
 */
export function requestOutcome(
  response: BrowserResponse,
): 'completed' | 'failed' {
  if (!response.ok) return 'failed';
  if (
    response.type === 'write_fields' ||
    response.type === 'click_points' ||
    response.type === 'click_sequence' ||
    response.type === 'run_steps'
  )
    return response.result.state === 'complete' ? 'completed' : 'failed';
  return 'completed';
}

function firstUnsent(
  items: readonly {
    readonly input: 'not_sent' | 'sent' | 'unknown';
    readonly text?: unknown;
  }[],
): number | null {
  const index = items.findIndex(
    (item) => item.input !== 'sent' && item.text === undefined,
  );
  return index >= 0 ? index : null;
}

function batchReceipts(response: BrowserResponse):
  | readonly {
      readonly input: 'not_sent' | 'sent' | 'unknown';
      readonly text?: unknown;
    }[]
  | null {
  if (!response.ok) return null;
  if (response.type === 'write_fields' && response.result.state === 'stopped')
    return response.result.fields;
  if (
    (response.type === 'click_points' || response.type === 'click_sequence') &&
    response.result.state === 'stopped'
  )
    return response.result.points;
  if (response.type === 'run_steps' && response.result.state === 'stopped')
    return response.result.steps;
  return null;
}

/**
 * First pictured point index whose input failed or did not complete. Derived
 * from the earliest non-`'sent'` input receipt using the same step-to-point
 * mapping as `picturedAction`, so batch preflight failures (which report a
 * later target index while every receipt is `'not_sent'`) ring every
 * uncompleted target. Returns `action.points.length` when every pictured input
 * was sent (including `!ok` responses whose `failure.action.status` is
 * `'succeeded'`) and a later non-pictured step or capture failed. Undefined
 * when the request completed, sent no pictured input, or was not attempted.
 */
export function actionFailedFrom(
  request: BrowserRequest,
  response: BrowserResponse,
): number | undefined {
  const pictured = picturedRequest(request);
  if (pictured === null) return undefined;
  if (!inputAttempted(response) || requestOutcome(response) === 'completed')
    return undefined;
  const count = pictured.action.points.length;
  if (!response.ok)
    return response.failure.action?.status === 'succeeded' ? count : 0;
  const receipts = batchReceipts(response);
  if (receipts === null) return 0;
  const unsent = firstUnsent(receipts);
  if (unsent === null) return count;
  const mapped = pictured.receiptPoints?.[unsent] ?? unsent;
  return Math.min(Math.max(0, mapped), count);
}
