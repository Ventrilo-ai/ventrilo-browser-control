import {
  browserFailureSchema,
  type BrowserFailure,
  type BrowserResponse,
} from './contracts.ts';
export type BrowserFailureStage = BrowserFailure['stage'];
export class BrowserOperationError extends Error {
  readonly failure: BrowserFailure;
  constructor(
    message: string,
    failure: BrowserFailure,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'BrowserOperationError';
    this.failure = browserFailureSchema.parse(failure);
  }
}
export function browserFailure(
  stage: BrowserFailureStage,
  code: string,
  cause: unknown,
  action: BrowserFailure['action'] = null,
): BrowserFailure {
  return {
    stage,
    code,
    action:
      action ??
      (cause instanceof BrowserOperationError ? cause.failure.action : null),
  };
}

export type DeviceStorageFailureCode =
  'device-storage-full' | 'device-storage-check-failed';

/** Explicit `not-attempted` reply for a command shape this extension does not implement. */
export function unsupportedBrowserCommandResponse(id: string): BrowserResponse {
  return {
    id,
    ok: false,
    error:
      'This Ventrilo extension does not support this browser command or its parameters. Update the extension if a newer version is available.',
    failure: browserFailure(
      'dispatch',
      'unsupported-browser-command',
      undefined,
      { status: 'not-attempted', result: null },
    ),
  };
}

/** Withhold the observation while retaining the browser's known input receipts. */
export function withoutObservation(
  response: Extract<BrowserResponse, { ok: true }>,
  code: DeviceStorageFailureCode | 'page-private',
  message: string,
): BrowserResponse {
  let page:
    Extract<BrowserResponse, { readonly page: unknown }>['page'] | null = null;
  if ('page' in response) page = response.page;
  else if ('result' in response && 'page' in response.result)
    page = response.result.page;
  const image = page !== null && page.mode === 'image' ? page : null;
  const metadata = {
    ...(code !== 'page-private' && response.type === 'find_text'
      ? { find: response.result.find }
      : {}),
    ...(page?.openedTabs === undefined ? {} : { openedTabs: page.openedTabs }),
    ...(image?.attached_file === undefined
      ? {}
      : { attached_file: { ...image.attached_file } }),
  };
  const previous =
    'result' in response &&
    'state' in response.result &&
    response.result.state === 'stopped'
      ? response.result
      : null;
  const noInputSent =
    response.type === 'see_page' ||
    response.type === 'inspect_video' ||
    (response.type === 'sample_video' &&
      response.result.input === 'not_sent') ||
    (response.type === 'run_steps' &&
      response.result.steps.every((step) => step.input === 'not_sent'));
  const unknownInput =
    response.type === 'sample_video' && response.result.input === 'unknown';
  let defaultStatus: 'succeeded' | 'not-attempted' | 'unknown' = 'succeeded';
  if (unknownInput) defaultStatus = 'unknown';
  else if (noInputSent) defaultStatus = 'not-attempted';
  let action: BrowserFailure['action'] =
    previous === null
      ? {
          status: defaultStatus,
          result: null,
        }
      : previous.failure.action;
  if (Object.keys(metadata).length !== 0)
    action = {
      status: action?.status ?? 'unknown',
      result: { ...action?.result, ...metadata },
    };
  const failure =
    previous === null
      ? browserFailure('observation', code, undefined, action)
      : { ...previous.failure, action };
  let error = message;
  if (previous !== null)
    error =
      previous.error === message ? message : `${previous.error} ${message}`;
  const stopped = { state: 'stopped' as const, page: null, error, failure };
  if (response.type === 'write_fields') {
    const { fields } = response.result;
    const field =
      response.result.state === 'stopped' ? response.result.field : null;
    return { ...response, result: { ...stopped, fields, field } };
  }
  if (response.type === 'click_points' || response.type === 'click_sequence') {
    const { points } = response.result;
    const point =
      response.result.state === 'stopped' ? response.result.point : null;
    return { ...response, result: { ...stopped, points, point } };
  }
  if (response.type === 'run_steps') {
    const steps = response.result.steps.map(({ index, input }) => ({
      index,
      input,
    }));
    const step =
      response.result.state === 'stopped' ? response.result.step : null;
    return { ...response, result: { ...stopped, steps, step } };
  }
  return { id: response.id, ok: false, error, failure };
}
