import assert from 'node:assert/strict';
import { it } from 'node:test';
import { z } from 'zod';
import type { DurableObjectNamespace } from '@cloudflare/workers-types/index.ts';
import type { UsageEvent } from '../../src/analytics/index.ts';
import {
  AccountUsage,
  activityUsageKeyHeader,
  readUsageBatch,
  recordAccountUsage,
  respondUsageAnalytics,
  type UsageState,
} from '../../src/browser-bridge/usage.ts';
import {
  usageAnalyticsPath,
  usageAnalyticsSettingsSchema,
} from '../../src/monitor/index.ts';

const open: UsageEvent = {
  event: 'monitor_opened',
  surface: 'web',
  entry: 'link',
  display_mode: 'web',
};

void it('scopes usage keys to the account, root creation, and Monitor generation', async () => {
  const stored = account(true);
  const usage = stored.reopen();
  const root = { thread: 'a'.repeat(32), revision: 12 };
  const first = await usage.activityKey('account', 'generation-one', root);
  assert.equal(z.hash('sha256').parse(first), first);
  assert.equal(
    await stored.reopen().activityKey('account', 'generation-one', root),
    first,
  );
  assert.notEqual(
    await usage.activityKey('other', 'generation-one', root),
    first,
  );
  assert.notEqual(
    await usage.activityKey('account', 'generation-two', root),
    first,
  );
  assert.notEqual(
    await usage.activityKey('account', 'generation-one', {
      ...root,
      revision: 13,
    }),
    first,
  );
  usage.setEnabled(false);
  assert.equal(
    await usage.activityKey('account', 'generation-one', root),
    undefined,
  );
  usage.setEnabled(true);
  assert.equal(
    await usage.activityKey('account', 'generation-one', root),
    first,
  );
  usage.erasePreference();
  usage.setEnabled(true);
  assert.notEqual(
    await usage.activityKey('account', 'generation-one', root),
    first,
  );
});

void it('keeps a tagged tool event compatible with a strict older usage receiver', async (context) => {
  const activity_key = 'a'.repeat(64);
  const event = {
    event: 'mcp_tool_called',
    client: 'Claude',
    tool: 'see_page',
    outcome: 'ok',
    duration_ms: 10,
  } as const;
  const pending: Promise<unknown>[] = [];
  let captured = false;
  context.mock.method(console, 'warn', () => undefined);
  function unavailable(): never {
    throw new Error('Unexpected namespace method.');
  }
  const namespace: DurableObjectNamespace = {
    newUniqueId: unavailable,
    idFromName: unavailable,
    idFromString: unavailable,
    get: unavailable,
    jurisdiction: unavailable,
    getByName(account) {
      assert.equal(account, 'account');
      return {
        id: { toString: () => account, equals: () => false },
        connect: unavailable,
        fetch(input: unknown, init: unknown): Promise<never> {
          assert.equal(input, 'https://browser/usage');
          const { headers, body } = z
            .object({
              headers: z.record(z.string(), z.string()),
              body: z.string(),
            })
            .parse(init);
          assert.equal(
            new Headers(headers).get(activityUsageKeyHeader),
            activity_key,
          );
          assert.deepEqual(JSON.parse(body), [event]);
          captured = true;
          return Promise.reject(new Error('Captured legacy usage request.'));
        },
      };
    },
  };
  recordAccountUsage(
    {
      waitUntil: (delivery) => {
        pending.push(delivery);
      },
    },
    namespace,
    'account',
    new Request('https://mcp.ventrilo.ai/mcp'),
    [{ ...event, activity_key }],
  );
  await Promise.all(pending);
  assert.equal(captured, true);
});

function account(stored?: boolean, distinctIdSalt?: string) {
  const pending: Promise<unknown>[] = [];
  const values = new Map<string, unknown>();
  if (stored !== undefined) values.set('usage-enabled', stored);
  const state: UsageState = {
    storage: {
      kv: {
        get: (key) => values.get(key),
        put: (key, value) => {
          values.set(key, value);
        },
        delete: (key) => {
          values.delete(key);
        },
      },
    },
    waitUntil: (task) => {
      pending.push(task);
    },
  };
  const flush = () => Promise.all(pending.splice(0));
  return {
    flush,
    reopen: () => new AccountUsage(state, 'test-ingestion-key', distinctIdSalt),
    async capture(usage: AccountUsage, event: UsageEvent = open) {
      usage.capture('account', [event]);
      await flush();
    },
  };
}

void it('keeps installation lifecycle out of ordinary usage batches while preserving valid siblings', () => {
  const event = {
    event: 'browser_installation_enrolled',
    installation_id: 'a'.repeat(64),
  };
  assert.deepEqual(readUsageBatch([event]), []);
  assert.deepEqual(
    readUsageBatch([open, { ...event, timestamp: new Date().toISOString() }]),
    [open],
  );
  assert.throws(() => readUsageBatch(['not-an-event']));
});

void it('links enrollment and uninstall to one account-scoped installation without sending the browser ID', async (t) => {
  const enrolledAt = new Date('2026-12-03T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: enrolledAt });
  const enrolled = 'browser_installation_enrolled';
  const uninstalled = 'browser_installation_uninstalled';
  const browser = crypto.randomUUID();
  const batch = z.object({
    batch: z.array(
      z.strictObject({
        event: z.enum([enrolled, uninstalled]),
        timestamp: z.iso.datetime(),
        properties: z.strictObject({
          installation_id: z.hash('sha256'),
          distinct_id: z.string(),
          product: z.literal('ventrilo_mcp'),
          $geoip_disable: z.literal(true),
          $process_person_profile: z.literal(true),
        }),
      }),
    ),
  });
  const events: z.infer<typeof batch>['batch'] = [];
  t.mock.method(globalThis, 'fetch', (url: unknown, init: RequestInit) => {
    assert.equal(url, 'https://us.i.posthog.com/batch/');
    assert.ok(typeof init.body === 'string');
    assert.equal(init.body.includes(browser), false);
    events.push(...batch.parse(JSON.parse(init.body)).batch);
    return Promise.resolve(new Response(null, { status: 200 }));
  });
  const stored = account(true);
  const usage = stored.reopen();

  usage.captureInstallation('one', browser, enrolled);
  t.mock.timers.tick(2_000);
  await stored.flush();
  stored.reopen().captureInstallation('one', browser, uninstalled);
  await stored.flush();
  usage.captureInstallation('one', crypto.randomUUID(), enrolled);
  await stored.flush();
  usage.captureInstallation('two', browser, enrolled);
  await stored.flush();

  assert.deepEqual(
    events.map(({ event, properties }) => [event, properties.distinct_id]),
    [
      [enrolled, 'one'],
      [uninstalled, 'one'],
      [enrolled, 'one'],
      [enrolled, 'two'],
    ],
  );
  const [first, removed, otherBrowser, otherAccount] = events;
  assert.ok(first && removed && otherBrowser && otherAccount);
  assert.equal(first.timestamp, enrolledAt.toISOString());
  assert.equal(removed.timestamp, new Date().toISOString());
  assert.equal(
    first.properties.installation_id,
    removed.properties.installation_id,
  );
  assert.notEqual(
    first.properties.installation_id,
    otherBrowser.properties.installation_id,
  );
  assert.notEqual(
    first.properties.installation_id,
    otherAccount.properties.installation_id,
  );

  usage.captureInstallation('one', browser, uninstalled);
  usage.erasePreference();
  await stored.flush();
  usage.captureInstallation('one', browser, uninstalled);
  await stored.flush();
  assert.equal(events.length, 4);
});

void it('sends only while an existing or newly onboarded account has analytics enabled', async (t) => {
  const egress = t.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(new Response(null, { status: 200 })),
  );
  const fresh = account();
  const usage = fresh.reopen();
  await fresh.capture(usage);
  assert.equal(egress.mock.callCount(), 0);
  usage.acceptTerms(false);
  const existing = account(true);
  await fresh.capture(usage);
  await existing.capture(existing.reopen());
  assert.equal(egress.mock.callCount(), 2);

  usage.setEnabled(false);
  usage.setEnabled(false);
  usage.clearBrowserHistory();
  const reopened = fresh.reopen();
  reopened.acceptTerms(false);
  await fresh.capture(reopened);
  assert.equal(reopened.enabled(), false);
  assert.equal(egress.mock.callCount(), 2);

  reopened.setEnabled(true);
  reopened.setEnabled(true);
  reopened.clearBrowserHistory();
  await fresh.capture(fresh.reopen());
  assert.equal(egress.mock.callCount(), 3);

  reopened.acceptTerms(true);
  await fresh.capture(fresh.reopen());
  const legacy = account(false);
  const optedOut = legacy.reopen();
  optedOut.acceptTerms(false);
  await legacy.capture(optedOut);
  assert.equal(egress.mock.callCount(), 3);

  reopened.erasePreference();
  assert.equal(reopened.enabled(), false);
});

void it('keeps the saved choice through egress failure and clears only connection markers with browser history', async (t) => {
  let fail = true;
  const egress = t.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(new Response(null, { status: fail ? 503 : 200 })),
  );
  const warn = t.mock.method(console, 'warn', () => undefined);
  const stored = account(true);
  const usage = stored.reopen();
  const connected: UsageEvent = {
    event: 'mcp_client_connected',
    client: 'Codex',
    client_version: null,
  };
  await stored.capture(usage);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(stored.reopen().enabled(), true);

  fail = false;
  await stored.capture(usage, connected);
  await stored.capture(usage, connected);
  assert.equal(egress.mock.callCount(), 2);
  usage.clearBrowserHistory();
  await stored.capture(stored.reopen(), connected);
  assert.equal(egress.mock.callCount(), 3);
});

void it('enforces generation, session revocation, privacy signals, and zero-event reads and saves', async (t) => {
  const egress = t.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(new Response(null, { status: 200 })),
  );
  const generation = '5acd0eb4-f393-45c4-891c-afc8da10c126';
  const stored = account(true);
  const usage = stored.reopen();
  let current = true;
  let sessionCurrent = true;
  const url = `https://browser${usageAnalyticsPath}`;
  const hostedHeaders = {
    'Content-Type': 'application/json',
    'X-Ventrilo-Session': 'a'.repeat(64),
  };

  // GET reports enabled, generation, and privacySignal without emitting analytics.
  const initial = usageAnalyticsSettingsSchema.parse(
    await (
      await respondUsageAnalytics(new Request(url), {
        usage,
        generation,
        expectedGeneration: null,
        optOut: false,
        isCurrent: () => current,
        isSessionCurrent: () => sessionCurrent,
      })
    ).json(),
  );
  assert.deepEqual(initial, {
    enabled: true,
    generation,
    privacySignal: false,
  });

  // Unsupported method and missing generation are rejected.
  assert.equal(
    (
      await respondUsageAnalytics(new Request(url, { method: 'PUT' }), {
        usage,
        generation,
        expectedGeneration: null,
        optOut: false,
        isCurrent: () => current,
        isSessionCurrent: () => sessionCurrent,
      })
    ).status,
    405,
  );
  assert.equal(
    (
      await respondUsageAnalytics(
        new Request(url, {
          method: 'POST',
          headers: hostedHeaders,
          body: JSON.stringify({ enabled: false }),
        }),
        {
          usage,
          generation,
          expectedGeneration: null,
          optOut: false,
          isCurrent: () => current,
          isSessionCurrent: () => sessionCurrent,
        },
      )
    ).status,
    400,
  );

  // Explicit opt-out, then privacy-signal attempt to opt back in stays off.
  const disabled = usageAnalyticsSettingsSchema.parse(
    await (
      await respondUsageAnalytics(
        new Request(url, {
          method: 'POST',
          headers: hostedHeaders,
          body: JSON.stringify({ enabled: false }),
        }),
        {
          usage,
          generation,
          expectedGeneration: generation,
          optOut: false,
          isCurrent: () => current,
          isSessionCurrent: () => sessionCurrent,
        },
      )
    ).json(),
  );
  assert.equal(disabled.enabled, false);
  const locked = usageAnalyticsSettingsSchema.parse(
    await (
      await respondUsageAnalytics(
        new Request(url, {
          method: 'POST',
          headers: hostedHeaders,
          body: JSON.stringify({ enabled: true }),
        }),
        {
          usage,
          generation,
          expectedGeneration: generation,
          optOut: true,
          isCurrent: () => current,
          isSessionCurrent: () => sessionCurrent,
        },
      )
    ).json(),
  );
  assert.deepEqual(locked, {
    enabled: false,
    generation,
    privacySignal: true,
  });

  // The bridge denies hosted writes after retirement and authorizes embedded
  // writes through the app grant.
  sessionCurrent = false;
  assert.equal(
    (
      await respondUsageAnalytics(
        new Request(url, {
          method: 'POST',
          headers: hostedHeaders,
          body: JSON.stringify({ enabled: true }),
        }),
        {
          usage,
          generation,
          expectedGeneration: generation,
          optOut: false,
          isCurrent: () => current,
          isSessionCurrent: () => sessionCurrent,
        },
      )
    ).status,
    401,
  );
  assert.equal(usage.enabled(), false);
  const embedded = usageAnalyticsSettingsSchema.parse(
    await (
      await respondUsageAnalytics(
        new Request(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        }),
        {
          usage,
          generation,
          expectedGeneration: generation,
          optOut: false,
          isCurrent: () => current,
          isSessionCurrent: () => true,
        },
      )
    ).json(),
  );
  assert.equal(embedded.enabled, true);

  // A monitor invalidated while reading the body rejects with 410 without mutating the preference.
  current = false;
  assert.equal(
    (
      await respondUsageAnalytics(
        new Request(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        }),
        {
          usage,
          generation,
          expectedGeneration: generation,
          optOut: false,
          isCurrent: () => current,
          isSessionCurrent: () => true,
        },
      )
    ).status,
    410,
  );
  assert.equal(usage.enabled(), true);
  assert.equal(egress.mock.callCount(), 0);
});

void it('waits for admitted delivery during erasure and suppresses later capture', async (t) => {
  const { reopen, flush } = account(true);
  const usage = reopen();
  const endDelivery = Promise.withResolvers<Response>();
  const fetch = t.mock.method(globalThis, 'fetch', () => endDelivery.promise);
  usage.capture('account', [open]);
  usage.erasePreference();
  let drained = false;
  const drainedUsage = usage.drain().then(() => {
    drained = true;
  });
  await Promise.resolve();
  assert.equal(drained, false);
  usage.capture('account', [open]);
  assert.equal(fetch.mock.callCount(), 1);
  endDelivery.resolve(new Response(null, { status: 200 }));
  await drainedUsage;
  await flush();
  assert.equal(drained, true);
});

void it('deduplicates daily MCP sightings by connection with a coarse fallback', async (t) => {
  const keys: (string | undefined)[] = [];
  t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => {
    const body = z.string().parse(init.body);
    const { batch } = z
      .object({
        batch: z.array(
          z.object({
            properties: z.object({ app_connection_key: z.string().optional() }),
          }),
        ),
      })
      .parse(JSON.parse(body));
    for (const { properties } of batch)
      keys.push(properties.app_connection_key);
    return Promise.resolve(new Response(null, { status: 200 }));
  });
  const stored = account(true);
  const usage = stored.reopen();
  const connected = {
    event: 'mcp_client_connected',
    client: 'other',
    client_version: null,
  } as const;
  for (const key of ['a'.repeat(64), 'b'.repeat(64), 'a'.repeat(64)]) {
    await stored.capture(usage, {
      ...connected,
      app: { app_name: 'Example', app_domain: null, app_connection_key: key },
    });
  }
  await stored.capture(usage, connected);
  await stored.capture(usage, connected);
  assert.deepEqual(keys, ['a'.repeat(64), 'b'.repeat(64), undefined]);
});

void it('preserves valid sibling usage events when a batch includes an unrecognized future tool', () => {
  const events = readUsageBatch([
    {
      event: 'mcp_client_connected',
      client: 'Claude',
      client_version: '1.0',
    },
    {
      event: 'mcp_tool_called',
      tool: 'future_unreleased_tool',
      client: 'Claude',
      outcome: 'ok',
      duration_ms: 12,
      activity_key: null,
    },
  ]);
  assert.deepEqual(events, [
    {
      event: 'mcp_client_connected',
      client: 'Claude',
      client_version: '1.0',
    },
  ]);
});

void it('forwards distinctIdSalt into sendUsage for both capture and captureInstallation', async (t) => {
  const deliveries: { readonly event: string; readonly distinctId: string }[] =
    [];
  const payloadSchema = z.object({
    batch: z.array(
      z.object({
        event: z.string(),
        properties: z.object({ distinct_id: z.string() }),
      }),
    ),
  });
  t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => {
    const { batch } = payloadSchema.parse(
      JSON.parse(z.string().parse(init.body)),
    );
    for (const item of batch)
      deliveries.push({
        event: item.event,
        distinctId: item.properties.distinct_id,
      });
    return Promise.resolve(new Response(null, { status: 200 }));
  });

  const browser = crypto.randomUUID();
  const unsalted = account(true);
  const saltedA = account(true, 'salt-deployment-a');
  const saltedB = account(true, 'salt-deployment-b');

  for (const fixture of [unsalted, saltedA, saltedB]) {
    const usage = fixture.reopen();
    usage.capture('owner', [open]);
    usage.captureInstallation(
      'owner',
      browser,
      'browser_installation_enrolled',
    );
    await fixture.flush();
  }

  assert.equal(deliveries.length, 6);
  const [
    unsaltedCapture,
    unsaltedInstall,
    saltedACapture,
    saltedAInstall,
    saltedBCapture,
    saltedBInstall,
  ] = deliveries;
  assert.ok(
    unsaltedCapture !== undefined &&
      unsaltedInstall !== undefined &&
      saltedACapture !== undefined &&
      saltedAInstall !== undefined &&
      saltedBCapture !== undefined &&
      saltedBInstall !== undefined,
  );
  assert.equal(unsaltedCapture.event, 'monitor_opened');
  assert.equal(unsaltedInstall.event, 'browser_installation_enrolled');
  assert.equal(unsaltedCapture.distinctId, unsaltedInstall.distinctId);
  assert.match(saltedACapture.distinctId, /^self-host:[0-9a-f]{32}$/u);
  assert.equal(saltedACapture.distinctId, saltedAInstall.distinctId);
  assert.notEqual(saltedACapture.distinctId, unsaltedCapture.distinctId);
  assert.equal(saltedBCapture.distinctId, saltedBInstall.distinctId);
  assert.notEqual(saltedACapture.distinctId, saltedBCapture.distinctId);
});
