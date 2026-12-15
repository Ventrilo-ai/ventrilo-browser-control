import type {
  DurableObjectNamespace,
  DurableObjectState,
} from '@cloudflare/workers-types/index.ts';
import { z } from 'zod';
import {
  appUsageHeader,
  analyticsOptOut,
  usageEventSchema,
  sendUsage,
  type InstallationEvent,
  type UsageEvent,
  type AppUsageIdentity,
} from '../analytics/index.ts';
import {
  PublicMonitorError,
  usageAnalyticsPath,
  usageAnalyticsSettingsSchema,
  usageAnalyticsUpdateSchema,
} from '../monitor/index.ts';
import {
  monitorError,
  monitorHeaders,
  monitorRequestBodyLimit,
  monitorStaleResponse,
  readMonitorBody,
} from './monitor.ts';
import { sessionRequired } from './session.ts';

const deliveryPath = '/usage';
const setupPath = '/usage-setup';
const usageDaysSchema = z.record(z.string(), z.string());
const preferenceKey = 'usage-enabled';
const activityKeySeed = 'usage-activity-key-seed';
export const activityUsageKeyHeader = 'X-Ventrilo-Usage-Activity-Key';
const usageEnvelopeSchema = z.array(z.unknown()).min(1).max(3);
const usageEventTagSchema = z.object({ event: z.string().min(1) });

/**
 * Parse a usage batch per event so an unrecognized future tool or event name
 * never discards valid sibling events during rolling Worker/DO updates.
 * Structurally invalid non-event entries still fail closed.
 */
export function readUsageBatch(body: unknown): UsageEvent[] {
  const entries = usageEnvelopeSchema.parse(body);
  const events: UsageEvent[] = [];
  let dropped = 0;
  for (const entry of entries) {
    const parsed = usageEventSchema.safeParse(entry);
    if (parsed.success) {
      events.push(parsed.data);
      continue;
    }
    if (!usageEventTagSchema.safeParse(entry).success) throw parsed.error;
    dropped += 1;
  }
  if (dropped > 0)
    console.warn('Dropped unrecognized usage events from batch.', { dropped });
  return events;
}

async function requestUsage(
  namespace: DurableObjectNamespace,
  account: string,
  path: string,
  body: unknown,
  optOut: boolean,
  activityKey: string | null = null,
  app?: AppUsageIdentity,
): Promise<void> {
  const reply = await namespace
    .getByName(account)
    .fetch('https://browser' + path, {
      method: 'POST',
      headers: {
        'X-Ventrilo-Owner': account,
        'Content-Type': 'application/json',
        ...(optOut ? { DNT: '1' } : {}),
        ...(activityKey === null
          ? {}
          : { [activityUsageKeyHeader]: activityKey }),
        ...(app === undefined
          ? {}
          : { [appUsageHeader]: encodeURIComponent(JSON.stringify(app)) }),
      },
      body: JSON.stringify(body),
    });
  if (!reply.ok)
    throw new Error(
      'Account analytics request failed (HTTP ' + String(reply.status) + ').',
    );
}
export function setupUsage(
  namespace: DurableObjectNamespace,
  account: string,
  optOut: boolean,
): Promise<void> {
  return requestUsage(namespace, account, setupPath, {}, optOut);
}
export function recordAccountUsage(
  ctx: Pick<ExecutionContext, 'waitUntil'>,
  namespace: DurableObjectNamespace,
  account: string,
  request: Request,
  events: readonly UsageEvent[],
): void {
  // A terminal response contributes at most one tool event to the batch.
  // Older peers ignore the private header and require the original JSON shape.
  let activityKey: string | null = null;
  let terminalCalls = 0;
  let app: AppUsageIdentity | undefined;
  const body = events.map((event) => {
    if (
      event.event === 'mcp_auth_completed' ||
      event.event === 'mcp_client_connected' ||
      event.event === 'browser_task_started'
    ) {
      const { app: disclosed, ...wireEvent } = event;
      app = disclosed ?? app;
      return wireEvent;
    }
    if (event.event !== 'mcp_tool_called') return event;
    const { activity_key, app: disclosed, ...wireEvent } = event;
    activityKey = activity_key ?? null;
    app = disclosed ?? app;
    terminalCalls++;
    return wireEvent;
  });
  ctx.waitUntil(
    requestUsage(
      namespace,
      account,
      deliveryPath,
      body,
      analyticsOptOut(request.headers),
      terminalCalls === 1 ? activityKey : null,
      app,
    ).catch(() => {
      console.warn('Account analytics delivery failed.');
    }),
  );
}
export interface UsageState {
  readonly waitUntil: DurableObjectState['waitUntil'];
  readonly storage: {
    readonly kv: {
      get(key: string): unknown;
      put(key: string, value: boolean | string | Record<string, string>): void;
      delete(key: string): void;
    };
  };
}
export class AccountUsage {
  readonly #state: UsageState;
  readonly #key: string | undefined;
  readonly #distinctIdSalt: string | undefined;
  readonly #deliveries = new Set<Promise<void>>();
  #activitySigningKey: Promise<CryptoKey> | undefined;
  constructor(
    state: UsageState,
    key: string | undefined,
    distinctIdSalt?: string,
  ) {
    this.#state = state;
    this.#key = key;
    this.#distinctIdSalt = distinctIdSalt;
  }
  acceptTerms(optOut: boolean): void {
    if (optOut) this.setEnabled(false);
    else if (this.#state.storage.kv.get(preferenceKey) === undefined)
      this.setEnabled(true);
  }
  enabled(): boolean {
    return this.#state.storage.kv.get(preferenceKey) === true;
  }
  setEnabled(enabled: boolean): void {
    if (this.#state.storage.kv.get(preferenceKey) !== enabled)
      this.#state.storage.kv.put(preferenceKey, enabled);
  }
  clearBrowserHistory(): void {
    this.#state.storage.kv.delete('usage-days');
  }
  erasePreference(): void {
    this.#state.storage.kv.delete(preferenceKey);
    this.#state.storage.kv.delete(activityKeySeed);
    this.#activitySigningKey = undefined;
  }
  async drain(): Promise<void> {
    await Promise.all(this.#deliveries);
  }
  #loadActivitySigningKey(): Promise<CryptoKey> {
    const storage = this.#state.storage.kv;
    let seed = z.uuid().optional().parse(storage.get(activityKeySeed));
    if (seed === undefined) {
      seed = crypto.randomUUID();
      storage.put(activityKeySeed, seed);
    }
    return crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(seed),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
  }
  async activityKey(
    account: string,
    generation: string,
    root: { readonly thread: string; readonly revision: number },
  ): Promise<string | undefined> {
    if (!this.#key || !this.enabled()) return undefined;
    this.#activitySigningKey ??= this.#loadActivitySigningKey();
    const key = await this.#activitySigningKey;
    const bytes = new TextEncoder().encode(
      JSON.stringify([
        'ventrilo:analytics-activity',
        account,
        generation,
        root.thread,
        root.revision,
      ]),
    );
    return Buffer.from(await crypto.subtle.sign('HMAC', key, bytes)).toString(
      'hex',
    );
  }
  capture(account: string, events: readonly UsageEvent[]): void {
    this.#capture(this.deliver(account, events));
  }
  captureInstallation(
    account: string,
    browser: string,
    event: InstallationEvent,
  ): void {
    this.#capture(this.#deliverInstallation(account, browser, event));
  }
  #capture(delivery: Promise<void>): void {
    const pending = delivery
      .catch(() => {
        console.warn('Account analytics delivery failed.');
      })
      .finally(() => {
        this.#deliveries.delete(pending);
      });
    this.#deliveries.add(pending);
    this.#state.waitUntil(pending);
  }
  async #deliverInstallation(
    account: string,
    browser: string,
    event: InstallationEvent,
  ): Promise<void> {
    if (!this.#key || !this.enabled()) return;
    const timestamp = new Date().toISOString();
    const bytes = new TextEncoder().encode(
      JSON.stringify(['ventrilo:analytics-installation', account, browser]),
    );
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    if (!this.enabled()) return;
    await sendUsage(
      this.#key,
      account,
      [
        {
          event,
          timestamp,
          installation_id: Buffer.from(digest).toString('hex'),
        },
      ],
      this.#distinctIdSalt,
    );
  }
  private async deliver(
    account: string,
    events: readonly UsageEvent[],
  ): Promise<void> {
    if (!this.#key || !this.enabled()) return;
    const batch = events.filter((event) => {
      if (event.event !== 'mcp_client_connected') return true;
      const today = new Date().toISOString().slice(0, 10);
      const days = usageDaysSchema.parse(
        this.#state.storage.kv.get('usage-days') ?? {},
      );
      const connection = event.app?.app_connection_key ?? event.client;
      if (days[connection] === today) return false;
      this.#state.storage.kv.put('usage-days', {
        ...Object.fromEntries(
          Object.entries(days).filter(([, day]) => day === today),
        ),
        [connection]: today,
      });
      return true;
    });
    if (batch.length)
      await sendUsage(this.#key, account, batch, this.#distinctIdSalt);
  }
}

export async function respondUsageAnalytics(
  request: Request,
  context: {
    readonly usage: Pick<AccountUsage, 'enabled' | 'setEnabled'>;
    readonly generation: string;
    readonly expectedGeneration: string | null;
    readonly optOut: boolean;
    readonly isCurrent: () => boolean;
    readonly isSessionCurrent: () => boolean;
  },
): Promise<Response> {
  if (request.method === 'POST') {
    if (context.expectedGeneration === null)
      return monitorError(
        new PublicMonitorError('A current monitor generation is required.'),
        400,
      );
    let enabled: boolean;
    try {
      enabled = usageAnalyticsUpdateSchema.parse(
        await readMonitorBody(
          request,
          monitorRequestBodyLimit(usageAnalyticsPath),
        ),
      ).enabled;
    } catch (cause) {
      return monitorError(cause, 400);
    }
    if (!context.isSessionCurrent()) return sessionRequired();
    if (!context.isCurrent()) return monitorStaleResponse();
    context.usage.setEnabled(enabled && !context.optOut);
  } else if (request.method !== 'GET') {
    return monitorError(
      new PublicMonitorError('Unsupported monitor method.'),
      405,
    );
  }
  return Response.json(
    usageAnalyticsSettingsSchema.parse({
      enabled: context.usage.enabled(),
      generation: context.generation,
      privacySignal: context.optOut,
    }),
    { headers: monitorHeaders },
  );
}
