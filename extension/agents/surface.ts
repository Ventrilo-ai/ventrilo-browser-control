import type {
  FocusTabResult,
  FocusTabTarget,
  MonitorChat,
  MonitorSnapshot,
} from '../../src/monitor/index.ts';
import { parseHttpsUrl } from './navigation.ts';

/** Host actions available to this instance, discovered after its handshake. */
export interface MonitorSurface {
  readonly kind: 'web' | 'chatgpt';
  readonly email?: string | undefined;
  readonly signOutAction?: string;
  readonly webMonitorUrl?: string;
  readonly accountDeletionUrl?: string;
  readonly extensionStoreUrl?: string;
  readonly usageAnalyticsDisabled?: true;
  /** Undefined is expanded; null is inline without an originating task. */
  readonly inlineTask?: string | null;
  readonly taskChat?: {
    readonly chat: string;
    readonly open: () => Promise<void>;
  };
  /** Hosted Monitor capability: switch to a tab controlled in the local Chrome session. */
  readonly focusTab?: (
    target: FocusTabTarget,
  ) => Promise<FocusTabResult['status']>;
  /** Local file download capability: browser anchor download on web or host downloadFile in embedded apps. */
  readonly downloadFile?: (
    blob: Blob,
    filename: string,
  ) => Promise<'started' | 'denied'>;
}

/** Return this chat's focus target when the local Chrome profile can switch to it. */
export function focusableTabTarget(
  chat: MonitorChat,
  context: {
    readonly surface: MonitorSurface;
    readonly localBrowser: string | undefined;
    readonly canFocusLocalTab: boolean;
    readonly snapshot: MonitorSnapshot | undefined;
  },
): FocusTabTarget | null {
  const target = chat.focusTarget;
  const generation = context.snapshot?.generation;
  if (
    target == null ||
    generation === undefined ||
    !context.canFocusLocalTab ||
    context.localBrowser === undefined ||
    context.surface.focusTab === undefined ||
    target.browser !== context.localBrowser
  )
    return null;
  const online = context.snapshot?.browsers.some(
    (browser) => browser.id === context.localBrowser && browser.online,
  );
  if (online !== true) return null;
  return {
    browser: target.browser,
    generation,
    thread: chat.id,
    tab: target.tab,
  };
}

function readHttpsMetaUrl(name: string): string | undefined {
  const content = document.querySelector<HTMLMetaElement>(
    `meta[name="${name}"]`,
  )?.content;
  return content === undefined ? undefined : parseHttpsUrl(content)?.href;
}

export function readWebMonitorUrl(): string | undefined {
  return readHttpsMetaUrl('ventrilo-monitor');
}

export function readAccountDeletionUrl(): string | undefined {
  return readHttpsMetaUrl('ventrilo-account-deletion');
}

export function readExtensionStoreUrl(): string | undefined {
  return readHttpsMetaUrl('ventrilo-extension-store');
}

export function readUsageAnalyticsDisabled(): boolean {
  return (
    document.querySelector<HTMLMetaElement>(
      'meta[name="ventrilo-usage-analytics"]',
    )?.content === 'disabled'
  );
}
