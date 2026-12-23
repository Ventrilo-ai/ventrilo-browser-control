import { z } from 'zod';

const localHealthSchema = z.object({
  status: z.literal('ok'),
  authMode: z.literal('access-key'),
  origin: z.literal('http://127.0.0.1:47821'),
  checks: z.object({ extensionOrigin: z.object({ extensionId: z.string() }) }),
});

export function matchesLocalServer(
  value: unknown,
  extensionId: string,
): boolean {
  const parsed = localHealthSchema.safeParse(value);
  return (
    parsed.success &&
    parsed.data.checks.extensionOrigin.extensionId === extensionId
  );
}

export const browserWatchdogAlarm = 'ventrilo-browser-recovery';

const retryDelaysMs = [1_000, 5_000, 25_000, 60_000, 120_000, 240_000];
export const retryLimit = retryDelaysMs.length;

const readySchema = z.strictObject({
  state: z.literal('enabled'),
  attempts: z.int().nonnegative().max(retryLimit),
  retryAt: z.int().nonnegative(),
});
const stoppedSchema = z.strictObject({
  state: z.literal('stopped'),
  reason: z.enum([
    'manual',
    'exhausted',
    'account-deleted',
    'sign-in-required',
    'connect-required',
    'browser-removed',
  ]),
});
const updateRequiredSchema = z.strictObject({
  state: z.literal('update-required'),
  requiredProtocol: z.string(),
});
const recoverySchema = z.discriminatedUnion('state', [
  readySchema,
  stoppedSchema,
  updateRequiredSchema,
]);
type EnabledRecovery = z.infer<typeof readySchema>;
export type StoppedRecovery = z.infer<typeof stoppedSchema>;
export type BrowserRecovery = z.infer<typeof recoverySchema>;
export type ConnectionTrigger =
  'background' | 'toolbar' | 'monitor' | 'enrolled';

export function requiresBrowserConnect(
  reason: StoppedRecovery['reason'],
): boolean {
  return (
    reason === 'sign-in-required' ||
    reason === 'connect-required' ||
    reason === 'browser-removed'
  );
}

export const healthyConnection: EnabledRecovery = {
  state: 'enabled',
  attempts: 0,
  retryAt: 0,
};

interface RecoveryStorage {
  read(): Promise<unknown>;
  write(recovery: BrowserRecovery, localStart?: string): Promise<void>;
  hasEnabledAccount(): Promise<boolean>;
  probeLocalServer?(): Promise<'offline' | 'same' | { started: string }>;
}

/** Backoff is fixed for the fast attempts and jittered for prolonged outages. */
export function retryAfter(attempts: number, now: number): BrowserRecovery {
  const delay = retryDelaysMs[attempts];
  if (delay === undefined) return { state: 'stopped', reason: 'exhausted' };
  return {
    state: 'enabled',
    attempts,
    retryAt:
      now +
      Math.round(attempts < 3 ? delay : delay * (0.8 + Math.random() * 0.4)),
  };
}

type Attempt =
  | { readonly state: 'attempt'; readonly attempts: number }
  | { readonly state: 'waiting-for-server' }
  | BrowserRecovery;

async function readRecovery(
  storage: RecoveryStorage,
): Promise<BrowserRecovery | undefined> {
  const value = await storage.read();
  return value === undefined ? undefined : recoverySchema.parse(value);
}

async function enrollmentStop(
  storage: RecoveryStorage,
  saved: BrowserRecovery | undefined,
  trigger: ConnectionTrigger,
): Promise<StoppedRecovery | undefined> {
  if (trigger === 'enrolled') return;
  if (saved?.state === 'stopped' && requiresBrowserConnect(saved.reason))
    return saved;
  // A protocol mismatch already passed the grant check. A background retry
  // can also resume its saved state before the local account is established.
  if (
    saved?.state === 'update-required' ||
    (trigger === 'background' && saved !== undefined)
  )
    return;
  if (!(await storage.hasEnabledAccount()))
    return { state: 'stopped', reason: 'connect-required' };
  return undefined;
}

export async function canReconnectBrowser(
  storage: RecoveryStorage,
): Promise<boolean> {
  return (
    (await enrollmentStop(storage, await readRecovery(storage), 'monitor')) ===
    undefined
  );
}

/** Composition serializes transitions. Reserve an attempt before opening its socket. */
export async function reserveConnection(
  storage: RecoveryStorage,
  trigger: ConnectionTrigger,
  now: number,
): Promise<Attempt> {
  const saved = await readRecovery(storage);
  if (trigger === 'background' && saved?.state === 'update-required')
    return saved;
  const stop = await enrollmentStop(storage, saved, trigger);
  if (stop !== undefined) return stop;
  let localStart: string | undefined;
  let prior =
    trigger === 'background' && saved?.state !== 'update-required'
      ? saved
      : undefined;
  // A local client can stop Miniflare between calls. Spend retries only on
  // a running server, once per launch, and never turn a stop into consent.
  if (
    trigger === 'background' &&
    storage.probeLocalServer !== undefined &&
    (prior?.state !== 'stopped' || prior.reason === 'exhausted') &&
    (await storage.hasEnabledAccount())
  ) {
    const server = await storage.probeLocalServer();
    if (server === 'offline') return { state: 'waiting-for-server' };
    if (server !== 'same') {
      prior = undefined;
      localStart = server.started;
    }
  }
  if (prior !== undefined) {
    if (prior.state === 'stopped' || prior.retryAt > now) return prior;
    if (prior.attempts === retryLimit) {
      const stopped = { state: 'stopped', reason: 'exhausted' } as const;
      await storage.write(stopped);
      return stopped;
    }
  }
  const attempts = prior === undefined ? 0 : prior.attempts + 1;
  // Set a fallback deadline for the watchdog in case the worker never receives close.
  const fallback = retryAfter(attempts, now);
  await storage.write(
    fallback.state === 'enabled'
      ? fallback
      : { ...healthyConnection, attempts },
    localStart,
  );
  return { state: 'attempt', attempts };
}

/** A closing socket gets one grace period to deliver its native close event. */
export function watchClosingSocket(
  socket: Pick<WebSocket, 'readyState'>,
  graceMs: number,
  onMissingClose: () => void,
): { observe: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    observe() {
      if (socket.readyState >= WebSocket.CLOSING && timer === undefined)
        timer = setTimeout(onMissingClose, graceMs);
    },
    cancel() {
      clearTimeout(timer);
    },
  };
}

const connectionHistoryKey = 'ventrilo-browser-connection-history';
const connectionHistoryLimit = 16;
const workerStartedAt = Date.now();
const historySchema = z
  .array(
    z.strictObject({
      at: z.int().nonnegative(),
      workerStartedAt: z.int().nonnegative(),
      browser: z.string().length(8),
      attempts: z.int().nonnegative().max(retryLimit),
      event: z.enum(['attempt', 'accepted', 'close', 'failed']),
      code: z.int().optional(),
      reason: z.string().optional(),
      lastPongAgeMs: z.int().nonnegative().nullable().optional(),
    }),
  )
  .max(connectionHistoryLimit);
type ConnectionHistoryEntry = z.infer<typeof historySchema>[number];
const knownPeerReasons = new Set([
  'Browser data deleted.',
  'Browser data deletion did not complete.',
  'Browser command send failed.',
  'Browser WebSocket failed.',
  'Browser protocol mismatch.',
  'Browser registration timed out.',
  'Browser heartbeat expired.',
  'Browser removed.',
  'Invalid browser response.',
  'CloudFlare WebSocket proxy restarting',
]);
interface CloseDetails {
  readonly code: number;
  readonly localReason: string | undefined;
  readonly peerReason: string;
  readonly lastPongAgeMs: number | null;
}
let historyWork = Promise.resolve();

function connectionCloseReason(close: CloseDetails): string {
  if (close.localReason !== undefined) return close.localReason;
  return close.peerReason === '' || knownPeerReasons.has(close.peerReason)
    ? close.peerReason
    : 'Unrecognized peer reason.';
}

/** Keep recent transport transitions inspectable after a service-worker restart. */
export function recordConnectionEvent(
  identity: string,
  attempts: number,
  event: ConnectionHistoryEntry['event'],
  close?: CloseDetails,
): void {
  const entry: ConnectionHistoryEntry = {
    at: Date.now(),
    workerStartedAt,
    browser: identity.slice(0, 8),
    attempts,
    event,
    ...(close === undefined
      ? {}
      : {
          code: close.code,
          reason: connectionCloseReason(close),
          lastPongAgeMs: close.lastPongAgeMs,
        }),
  };
  if (close !== undefined) console.warn('Browser connection closed.', entry);
  historyWork = historyWork
    .then(async () => {
      const value: unknown = (
        await chrome.storage.session.get(connectionHistoryKey)
      )[connectionHistoryKey];
      const stored = historySchema.safeParse(value);
      const recent = stored.success
        ? stored.data.slice(1 - connectionHistoryLimit)
        : [];
      await chrome.storage.session.set({
        [connectionHistoryKey]: [...recent, entry],
      });
    })
    .catch((cause: unknown) => {
      console.warn(
        new Error('Browser connection diagnostics could not be saved.', {
          cause,
        }),
      );
    });
}
