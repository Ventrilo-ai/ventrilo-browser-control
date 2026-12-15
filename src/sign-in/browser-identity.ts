import {
  browserFilesResultSchema,
  extensionInstalledResultSchema,
  focusTabResultSchema,
  identifyBrowserResultSchema,
  monitorCapabilitiesResultSchema,
  storedPageExclusionsSchema,
  type BrowserFileUsage,
  type FocusTabResult,
  type FocusTabTarget,
  type MonitorCapabilitiesResult,
  type PageExclusions,
  type BrowserPageRequest,
} from '../monitor/index.ts';

import type { LocalCliPageRequest } from './local-cli-contracts.ts';

// The hosted page can call only the message API Chromium exposes to webpages.
declare const chrome:
  | {
      readonly runtime?: {
        readonly lastError?: { readonly message?: string };
        readonly sendMessage?: (
          extensionId: string,
          message: unknown,
          reply: (value: unknown) => void,
        ) => void;
      };
    }
  | undefined;

function extensionId(): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const id = document.querySelector<HTMLMetaElement>(
    'meta[name="ventrilo-extension-id"]',
  )?.content;
  return id !== undefined && /^[a-p]{32}$/u.test(id) ? id : undefined;
}

function runtime() {
  return typeof chrome === 'undefined' ? undefined : chrome.runtime;
}

export type LocalBrowserProbeResult = 'reconnect' | 'connect' | 'not-detected';

/** True when this document can message an extension via chrome.runtime. */
export function canProbeLocalExtension(): boolean {
  return (
    extensionId() !== undefined && typeof runtime()?.sendMessage === 'function'
  );
}

/** Sends one request; `undefined` means nothing answered, unlike an empty answer. */
function requestBrowser(
  request: BrowserPageRequest | LocalCliPageRequest,
  timeoutMs: number,
): Promise<{ readonly value: unknown } | undefined> {
  const id = extensionId();
  const api = runtime();
  if (id === undefined || typeof api?.sendMessage !== 'function')
    return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const deadline = setTimeout(() => {
      resolve(undefined);
    }, timeoutMs);
    try {
      api.sendMessage?.(id, request, (value) => {
        clearTimeout(deadline);
        resolve(api.lastError === undefined ? { value } : undefined);
      });
    } catch {
      clearTimeout(deadline);
      resolve(undefined);
    }
  });
}

export async function sendBrowserMessage(
  request: BrowserPageRequest | LocalCliPageRequest,
  timeoutMs = 2_000,
): Promise<unknown> {
  return (await requestBrowser(request, timeoutMs))?.value;
}

/** Checks this profile's installation without exposing an account or browser ID. */
export async function isExtensionInstalled(
  timeoutMs = 2_000,
): Promise<boolean> {
  const result = await sendBrowserMessage(
    { type: 'extension-installed' },
    timeoutMs,
  );
  return extensionInstalledResultSchema.safeParse(result).success;
}

/**
 * Probes the local Chromium profile for a reconnectable or installed extension.
 * Returns `'not-detected'` whenever no extension replies (uninstalled, non-Chrome,
 * restricted sender, or timeout) so callers never invent a confirmed absence.
 */
export async function probeLocalBrowser(
  timeoutMs = 2_000,
): Promise<LocalBrowserProbeResult> {
  if (!canProbeLocalExtension()) return 'not-detected';
  if (
    (await sendBrowserMessage(
      { type: 'reconnect-browser', action: 'check' },
      timeoutMs,
    )) === true
  )
    return 'reconnect';
  return (await isExtensionInstalled(timeoutMs)) ? 'connect' : 'not-detected';
}

export async function identifyLocalBrowser(): Promise<string | null> {
  const result = identifyBrowserResultSchema.safeParse(
    await sendBrowserMessage({ type: 'identify-browser' }),
  );
  return result.success ? result.data.browser : null;
}

/**
 * What this Chrome's extension reports about its own connection. It identifies
 * itself only over an open connection, so `disconnected` is its answer without
 * an identity. `unknown` covers no answer in time, a failed delivery and an
 * answer of another shape.
 */
export type LocalMonitorIdentity =
  | ({ readonly kind: 'connected' } & MonitorCapabilitiesResult)
  | { readonly kind: 'disconnected' }
  | { readonly kind: 'unknown' };

/**
 * Identify the local Chrome installation for hosted Monitor and detect whether
 * it supports `focus-tab`. Older extensions reject `monitor-capabilities` and
 * fall back to `identify-browser` with `focusTab: false`.
 */
export async function identifyLocalMonitor(): Promise<LocalMonitorIdentity> {
  const capabilities = monitorCapabilitiesResultSchema.safeParse(
    await sendBrowserMessage({ type: 'monitor-capabilities' }),
  );
  if (capabilities.success) return { kind: 'connected', ...capabilities.data };
  const reply = await requestBrowser({ type: 'identify-browser' }, 2_000);
  if (reply === undefined) return { kind: 'unknown' };
  // Chrome delivers the extension's empty answer to the page as `null`.
  if (reply.value === undefined || reply.value === null)
    return { kind: 'disconnected' };
  const identified = identifyBrowserResultSchema.safeParse(reply.value);
  return identified.success
    ? { kind: 'connected', browser: identified.data.browser, focusTab: false }
    : { kind: 'unknown' };
}

/** Bring a tab controlled in this local Chrome session to the foreground. */
export async function focusLocalTab(
  target: FocusTabTarget,
): Promise<FocusTabResult['status']> {
  const reply = await sendBrowserMessage(
    { type: 'focus-tab', ...target },
    5_000,
  );
  const result = focusTabResultSchema.safeParse(reply);
  return result.success ? result.data.status : 'failed';
}

export type BrowserFilesAction =
  'read' | 'clear' | { readonly limit_bytes: number };

export async function manageBrowserFiles(
  generation: string,
  action: BrowserFilesAction,
): Promise<BrowserFileUsage | null> {
  const request = { type: 'browser-files', generation } as const;
  const reply = await sendBrowserMessage(
    typeof action === 'string'
      ? { ...request, action }
      : { ...request, action: 'set-limit', ...action },
    action === 'clear' ? 75_000 : 15_000,
  );
  if (reply === undefined && action === 'read') return null;
  const result = browserFilesResultSchema.safeParse(reply);
  if (!result.success || result.data.status === 'failed') {
    const errors = {
      read: 'The files on this browser could not be read.',
      clear:
        'The files could not be confirmed cleared. Check this browser and try again.',
      'set-limit':
        'The storage limit could not be saved. Check this browser and try again.',
    };
    throw new Error(errors[typeof action === 'string' ? action : 'set-limit']);
  }
  if (result.data.status === 'unavailable') return null;
  if (result.data.status === 'insufficient-space')
    throw new Error(
      'This device does not have enough free space for that limit.',
    );
  const { file_count, size_bytes, limit_bytes } = result.data;
  return { file_count, size_bytes, limit_bytes };
}

/** Reads older rules from the connected installation when the user requests an import. */
export async function readLocalPageExclusions(
  generation: string,
): Promise<PageExclusions | null> {
  const result = storedPageExclusionsSchema.safeParse(
    await sendBrowserMessage({ type: 'read-legacy-exclusions', generation }),
  );
  return result.data ?? null;
}

export async function finishLocalPageExclusions(
  generation: string,
): Promise<boolean> {
  return (
    (await sendBrowserMessage({
      type: 'finish-legacy-exclusions',
      generation,
    })) === true
  );
}
