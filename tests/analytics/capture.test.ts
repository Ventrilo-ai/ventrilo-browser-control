import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  analyticsOptOut,
  appUsageSchema,
  disclosedAppUsage,
  sendUsage,
  usageClient,
  usageEventSchema,
  type UsageEvent,
} from '../../src/analytics/index.ts';

void it('posts only the account identifier and allowed properties to the selected project', async (t) => {
  const payload: UsageEvent = {
    event: 'monitor_opened',
    surface: 'web',
    entry: 'link',
    display_mode: 'web',
  };
  const captured = t.mock.method(
    globalThis,
    'fetch',
    (url: unknown, init: RequestInit) => {
      assert.equal(url, 'https://us.i.posthog.com/batch/');
      assert.equal(init.redirect, 'manual');
      assert.ok(typeof init.body === 'string');
      assert.deepEqual(JSON.parse(init.body), {
        api_key: 'dev-key',
        batch: [
          {
            event: 'monitor_opened',
            properties: {
              surface: 'web',
              entry: 'link',
              display_mode: 'web',
              distinct_id: 'account',
              product: 'ventrilo_mcp',
              $geoip_disable: true,
              $process_person_profile: true,
            },
          },
        ],
      });
      return Promise.resolve(new Response(null, { status: 200 }));
    },
  );
  await sendUsage('dev-key', 'account', [payload]);
  assert.equal(captured.mock.callCount(), 1);
  assert.equal(
    usageEventSchema.safeParse({ ...payload, url: 'private' }).success,
    false,
  );
  assert.equal(
    usageEventSchema.safeParse({
      event: 'extension_disconnected',
      extension_version: '1.0',
      close_code: 1000,
      reconnect_attempt: 0,
      close_reason: 'arbitrary user text',
    }).success,
    false,
  );
});

void it('only accepts categorical chat link actions without destinations or pasted text', () => {
  const event = {
    event: 'monitor_chat_link_interaction',
    action: 'link_pasted',
  };
  assert.equal(usageEventSchema.safeParse(event).success, true);
  for (const extra of [
    { url: 'https://example.org/private' },
    { clipboard: 'private' },
    { action: 'custom' },
  ])
    assert.equal(
      usageEventSchema.safeParse({ ...event, ...extra }).success,
      false,
    );
});

void it('only accepts categorical Monitor activity actions', () => {
  const event = { event: 'monitor_activity_interaction', action: 'viewed' };
  assert.equal(usageEventSchema.safeParse(event).success, true);
  assert.equal(
    usageEventSchema.safeParse({ ...event, action: 'history_reviewed' })
      .success,
    true,
  );
  assert.equal(
    usageEventSchema.safeParse({ ...event, action: 'paused' }).success,
    false,
  );
  assert.equal(
    usageEventSchema.safeParse({ ...event, activity_id: 'private' }).success,
    false,
  );
});

void it('classifies granular agent hosts and validates auth and task completion events strictly', () => {
  for (const name of ['gemini', 'Gemini-CLI', 'gemini-cli-mcp-client'])
    assert.equal(usageClient(name), 'Gemini');
  for (const name of [
    'antigravity',
    'antigravity-client',
    'Google Antigravity',
  ])
    assert.equal(usageClient(name), 'Antigravity');
  assert.equal(usageClient('claude-code'), 'Claude Code');
  assert.equal(usageClient('Claude Desktop'), 'Claude');
  assert.equal(usageClient('unknown-host'), 'other');

  for (const valid of [
    {
      event: 'mcp_auth_completed',
      surface: 'oauth',
      client: 'Antigravity',
      is_new_consent: true,
    },
    {
      event: 'mcp_auth_completed',
      surface: 'setup',
      client: null,
      is_new_consent: false,
    },
    {
      event: 'browser_task_completed',
      client: 'Claude Code',
      outcome: 'completed',
      duration_ms: 1500,
    },
  ])
    assert.equal(usageEventSchema.safeParse(valid).success, true);

  for (const invalid of [
    {
      event: 'mcp_auth_completed',
      surface: 'oauth',
      client: 'Gemini',
      is_new_consent: true,
      email: 'user@example.com',
    },
    {
      event: 'browser_task_completed',
      client: 'Gemini',
      outcome: 'completed',
      duration_ms: -1,
    },
    {
      event: 'browser_task_completed',
      client: 'Gemini',
      outcome: 'abandoned',
      duration_ms: 10,
    },
    {
      event: 'browser_task_completed',
      client: 'Gemini',
      outcome: 'completed',
      duration_ms: 10,
      task: 'private',
    },
  ])
    assert.equal(usageEventSchema.safeParse(invalid).success, false);
});

void it('honors either positive privacy header without treating absence or zero as consent', () => {
  for (const signal of ['DNT', 'Sec-GPC']) {
    assert.equal(analyticsOptOut(new Headers({ [signal]: '1' })), true);
    assert.equal(analyticsOptOut(new Headers({ [signal]: '0' })), false);
  }
  assert.equal(
    analyticsOptOut(new Headers({ DNT: '0', 'Sec-GPC': '1' })),
    true,
  );
  assert.equal(analyticsOptOut(new Headers()), false);
});

void it('suppresses URLs and multi-dot emails in disclosedAppUsage in linear time without rejecting long names', () => {
  const key = 'a'.repeat(64);
  for (const privateLabel of [
    'https://private.example/app',
    'custom+1.0-a://callback',
    '\u212A://private.example/app',
    'user@example.com',
    'a@b.c.de',
    'My App (a+b@sub.domain.org)',
    'a@..com',
    'person@\u212A.com',
    '\u017F@example.com',
    'person@example.\u017F\u212A',
  ]) {
    assert.equal(
      disclosedAppUsage(privateLabel, 'client.example', key, []).app_name,
      null,
      privateLabel,
    );
    assert.equal(
      appUsageSchema.safeParse({
        app_name: privateLabel,
        app_domain: 'client.example',
        app_connection_key: key,
      }).success,
      false,
      privateLabel,
    );
  }
  for (const publicLabel of [
    'Claude Desktop',
    '123://not-a-scheme',
    'a!1://not-a-scheme',
    'a@.com',
    'a@b.c',
    'a@b.12',
    '@example.com',
  ]) {
    assert.equal(
      disclosedAppUsage(publicLabel, 'client.example', key, []).app_name,
      publicLabel,
      publicLabel,
    );
  }

  // Adversarial 60k-character inputs complete in linear time without CPU stalls.
  const longBenign = 'a'.repeat(60_000);
  const longEmailLike = `a@${'b.'.repeat(25_000)}1`;
  const longSchemeLike = `${'a'.repeat(50_000)}://host`;
  const started = performance.now();
  assert.equal(
    disclosedAppUsage(longBenign, 'client.example', key, []).app_name,
    'a'.repeat(128),
  );
  assert.equal(
    disclosedAppUsage(longEmailLike, 'client.example', key, []).app_name,
    longEmailLike.slice(0, 128),
  );
  assert.equal(
    disclosedAppUsage(longSchemeLike, 'client.example', key, []).app_name,
    null,
  );
  assert.ok(performance.now() - started < 500);
});

void it('keeps raw Firebase UIDs for GDPR parity and pseudonymizes the single-owner access-key distinct_id', async (t) => {
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => {
    assert.ok(typeof init.body === 'string');
    const parsed: unknown = JSON.parse(init.body);
    assert.ok(
      typeof parsed === 'object' && parsed !== null && 'batch' in parsed,
    );
    assert.ok(Array.isArray(parsed.batch));
    const first: unknown = parsed.batch[0];
    assert.ok(
      typeof first === 'object' && first !== null && 'properties' in first,
    );
    const props: unknown = first.properties;
    assert.ok(
      typeof props === 'object' &&
        props !== null &&
        'distinct_id' in props &&
        typeof props.distinct_id === 'string',
    );
    sent.push(props.distinct_id);
    return Promise.resolve(new Response(null, { status: 200 }));
  });
  const payload: UsageEvent = {
    event: 'monitor_opened',
    surface: 'web',
    entry: 'link',
    display_mode: 'web',
  };
  await sendUsage('dev-key', 'firebase-uid-123', [payload]);
  await sendUsage('dev-key', 'owner', [payload], 'fp-deployment-a');
  await sendUsage('dev-key', 'owner', [payload], 'fp-deployment-b');
  await sendUsage('dev-key', 'owner', [payload], 'fp-deployment-a');
  assert.equal(sent[0], 'firebase-uid-123');
  assert.match(sent[1] ?? '', /^self-host:[0-9a-f]{32}$/u);
  assert.notEqual(sent[1], 'owner');
  assert.notEqual(sent[1], sent[2]);
  assert.equal(sent[1], sent[3]);
});
