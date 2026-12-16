import { z } from 'zod';

import {
  clickPointsInputSchema,
  clickSequenceInputSchema,
  closeTabsInputSchema,
  findTextInputSchema,
  navigateTabInputSchema,
  openLinkInputSchema,
  pointInputSchema,
  pressKeyInputSchema,
  readOnlyPdfView,
  reloadTabInputSchema,
  runStepsInputSchema,
  scrollInputSchema,
  seePageInputSchema,
  writeFieldsInputSchema,
  writeInputSchema,
} from '../src/browser-bridge/index.ts';

/** Reverse-DNS Chrome Native Messaging host name registered by `ventrilo init`. */
export const nativeHostName = 'ai.ventrilo.browser_control';

/** Chunk size safely under Chrome Native Messaging's 1 MiB host-to-ext / ext-to-host limit. */
export const nativeChunkChars = 600_000;

export const nativeActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('status') }),
  z.object({ type: z.literal('tabs') }),
  seePageInputSchema.extend({ type: z.literal('see_page') }),
  reloadTabInputSchema.extend({ type: z.literal('reload_tab') }),
  closeTabsInputSchema.extend({ type: z.literal('close_tabs') }),
  findTextInputSchema.extend({ type: z.literal('find_text') }),
  pointInputSchema.extend({ type: z.literal('click') }),
  scrollInputSchema.extend({ type: z.literal('scroll') }),
  openLinkInputSchema.safeExtend({ type: z.literal('open_link') }),
  navigateTabInputSchema.extend({ type: z.literal('navigate_tab') }),
  writeInputSchema.extend({ type: z.literal('write') }),
  writeFieldsInputSchema.extend({ type: z.literal('write_fields') }),
  clickPointsInputSchema.extend({ type: z.literal('click_points') }),
  clickSequenceInputSchema.extend({ type: z.literal('click_sequence') }),
  pressKeyInputSchema.extend({ type: z.literal('press_key') }),
  runStepsInputSchema.extend({ type: z.literal('run_steps') }),
]);
export type NativeAction = z.infer<typeof nativeActionSchema>;

export const nativeIncomingSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ping') }),
  z.object({
    kind: z.literal('request'),
    id: z.string().min(1),
    action: z.unknown(),
  }),
]);
export type NativeIncomingMessage = z.infer<typeof nativeIncomingSchema>;

export interface NativeChunkMessage {
  readonly kind: 'chunk';
  readonly id: string;
  readonly index: number;
  readonly count: number;
  readonly data: string;
}

export type NativeActionExecutor = (
  action: NativeAction,
  signal: AbortSignal,
) => Promise<unknown>;

export type NativeObservationTarget = number | 'policy-only' | 'unresolved';

export type NativeObservationPrivacyCheck = (
  target: NativeObservationTarget,
) => Promise<string | null>;

export interface NativeBridgeDependencies {
  readonly execute: NativeActionExecutor;
  readonly resolveTab: (target: {
    readonly tab?: number;
    readonly view?: string;
  }) => number;
  readonly beginObservationCheck: () => NativeObservationPrivacyCheck;
  readonly onConnectedChange?: (connected: boolean) => void;
  /** Whether to connect immediately on creation. Set `false` when permission is opt-in. */
  readonly autoStart?: boolean;
}

export interface NativeBridgeController {
  readonly isConnected: () => boolean;
  readonly isEnabled: () => boolean;
  readonly start: () => void;
  readonly stop: () => void;
  readonly reconnect: () => void;
}

function resolveNativeObservationTarget(
  action: NativeAction,
  resolveTab: NativeBridgeDependencies['resolveTab'],
): NativeObservationTarget | null {
  switch (action.type) {
    case 'status':
    case 'close_tabs':
    case 'open_link':
      return null;
    case 'tabs':
      return 'policy-only';
    case 'see_page':
    case 'reload_tab':
    case 'find_text':
    case 'navigate_tab':
      return action.tab;
    case 'click':
    case 'scroll':
    case 'write':
    case 'write_fields':
    case 'click_points':
    case 'click_sequence':
    case 'press_key':
    case 'run_steps': {
      const tab = 'tab' in action ? action.tab : undefined;
      const view = 'view' in action ? action.view : undefined;
      try {
        return resolveTab({
          ...(tab === undefined ? {} : { tab }),
          ...(view === undefined ? {} : { view }),
        });
      } catch {
        return 'unresolved';
      }
    }
  }
}

/** Split a JSON response into Native Messaging chunks safely below 1 MiB each. */
export function splitNativeResponse(
  id: string,
  payload:
    | { readonly ok: true; readonly result: unknown }
    | { readonly ok: false; readonly error: string },
  chunkSize = nativeChunkChars,
): readonly NativeChunkMessage[] {
  // Native clients already accept images without an input target and
  // generate a fresh capture filename when view is absent.
  const serialized = JSON.stringify(payload, (key, value: unknown) =>
    key === 'response_status' || (key === 'view' && value === readOnlyPdfView)
      ? undefined
      : value,
  );
  const count = Math.max(1, Math.ceil(serialized.length / chunkSize));
  const chunks: NativeChunkMessage[] = [];
  for (let index = 0; index < count; index += 1) {
    chunks.push({
      kind: 'chunk',
      id,
      index,
      count,
      data: serialized.slice(index * chunkSize, (index + 1) * chunkSize),
    });
  }
  return chunks;
}

/**
 * Maintain a quiet Chrome Native Messaging connection to the local
 * `@ventrilo-ai/browser-control` host once opted in (`start()`). Never
 * connects or schedules reconnect timers while disabled.
 */
export function startNativeBridge(
  dependencies: NativeBridgeDependencies,
): NativeBridgeController {
  let port: chrome.runtime.Port | null = null;
  let activeController: AbortController | null = null;
  let enabled = dependencies.autoStart !== false;
  let connected = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let backoffMs = 5_000;

  function setConnected(next: boolean): void {
    if (connected === next) return;
    connected = next;
    dependencies.onConnectedChange?.(next);
  }

  function clearRetryTimer(): void {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  }

  function scheduleReconnect(): void {
    if (!enabled || retryTimer !== undefined) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      connect();
    }, backoffMs);
    backoffMs = Math.min(backoffMs * 2, 60_000);
  }

  function postResponse(
    activePort: chrome.runtime.Port,
    id: string,
    payload:
      | { readonly ok: true; readonly result: unknown }
      | { readonly ok: false; readonly error: string },
  ): void {
    try {
      for (const chunk of splitNativeResponse(id, payload)) {
        activePort.postMessage(chunk);
      }
    } catch {
      // Port closed mid-send; onDisconnect cleans up and aborts in-flight work.
    }
  }

  async function runRequest(
    activePort: chrome.runtime.Port,
    controller: AbortController,
    id: string,
    action: NativeAction,
  ): Promise<void> {
    let envelope:
      | { readonly ok: true; readonly result: unknown }
      | { readonly ok: false; readonly error: string };
    try {
      const target = resolveNativeObservationTarget(
        action,
        dependencies.resolveTab,
      );
      const checkObservation =
        target === null ? null : dependencies.beginObservationCheck();
      const result = await dependencies.execute(action, controller.signal);
      controller.signal.throwIfAborted();
      if (checkObservation !== null && target !== null) {
        const unavailable = await checkObservation(target);
        if (unavailable !== null) throw new Error(unavailable);
      }
      controller.signal.throwIfAborted();
      envelope = { ok: true, result };
    } catch (cause: unknown) {
      if (port !== activePort || controller.signal.aborted) return;
      envelope = {
        ok: false,
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }
    if (port !== activePort || controller.signal.aborted) return;
    postResponse(activePort, id, envelope);
  }

  function handleMessage(
    activePort: chrome.runtime.Port,
    controller: AbortController,
    raw: unknown,
  ): void {
    if (port !== activePort || controller.signal.aborted) return;
    const parsed = nativeIncomingSchema.safeParse(raw);
    if (!parsed.success) return;
    const message = parsed.data;
    if (message.kind === 'ping') {
      try {
        activePort.postMessage({ kind: 'pong' });
      } catch {
        // Port closed mid-pong; onDisconnect cleans up.
      }
      return;
    }
    const parsedAction = nativeActionSchema.safeParse(message.action);
    if (!parsedAction.success) {
      postResponse(activePort, message.id, {
        ok: false,
        error:
          'Unsupported or invalid Local CLI action for this extension version. Update or reload the Ventrilo Chrome extension and try again.',
      });
      return;
    }
    void runRequest(activePort, controller, message.id, parsedAction.data);
  }

  function connect(): void {
    if (!enabled || port !== null) return;
    if (typeof chrome.runtime.connectNative !== 'function') return;
    let nextPort: chrome.runtime.Port;
    try {
      nextPort = chrome.runtime.connectNative(nativeHostName);
    } catch {
      scheduleReconnect();
      return;
    }
    const controller = new AbortController();
    port = nextPort;
    activeController = controller;
    backoffMs = 5_000;
    nextPort.onMessage.addListener((raw: unknown) => {
      handleMessage(nextPort, controller, raw);
    });
    nextPort.onDisconnect.addListener(() => {
      // Read lastError to avoid unchecked runtime error logs when host isn't installed.
      const lastError = chrome.runtime.lastError;
      controller.abort(new Error('The native messaging host disconnected.'));
      if (port !== nextPort) return;
      if (lastError === undefined) backoffMs = 5_000;
      port = null;
      activeController = null;
      setConnected(false);
      scheduleReconnect();
    });
    try {
      nextPort.postMessage({
        kind: 'hello',
        extensionId: chrome.runtime.id,
        extensionVersion: chrome.runtime.getManifest().version,
      });
      if (port === nextPort) setConnected(true);
    } catch (cause) {
      controller.abort(
        new Error('The native messaging handshake failed.', { cause }),
      );
      const wasActive = port === nextPort;
      if (wasActive) {
        port = null;
        activeController = null;
      }
      try {
        nextPort.disconnect();
      } catch {
        // Port was already closed before disconnect cleanup.
      }
      if (wasActive) {
        setConnected(false);
        scheduleReconnect();
      }
    }
  }

  function stop(): void {
    enabled = false;
    clearRetryTimer();
    const currentPort = port;
    const currentController = activeController;
    port = null;
    activeController = null;
    currentController?.abort(new Error('Local CLI access was disabled.'));
    if (currentPort !== null) {
      try {
        currentPort.disconnect();
      } catch {
        // Ignore already-closed ports during teardown.
      }
    }
    setConnected(false);
  }

  if (enabled) connect();
  return {
    isConnected: () => connected,
    isEnabled: () => enabled,
    start: () => {
      enabled = true;
      backoffMs = 5_000;
      clearRetryTimer();
      connect();
    },
    stop,
    reconnect: () => {
      if (!enabled) return;
      backoffMs = 5_000;
      clearRetryTimer();
      connect();
    },
  };
}
