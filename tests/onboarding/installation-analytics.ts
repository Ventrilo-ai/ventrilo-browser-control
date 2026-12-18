import assert from 'node:assert/strict';
import { z } from 'zod';
import type { DurableObjectState } from '@cloudflare/workers-types/index.ts';
import { AccountBridge } from '../../src/browser-bridge/server.ts';
import { activityUsageKeyHeader } from '../../src/browser-bridge/usage.ts';
import {
  monitorActivityInteractionPath,
  monitorRequestGenerationQuery,
} from '../../src/monitor/index.ts';
import { MonitorStore } from '../../src/monitor/store.ts';

/** Exercise the real bridge over a disposable Durable Object and mock egress. */
export async function verifyInstallationAnalytics(
  state: DurableObjectState,
  envelopes: readonly unknown[],
): Promise<void> {
  const pending: Promise<unknown>[] = [];
  const fixtureState = new Proxy(state, {
    get(target, key): unknown {
      if (key === 'waitUntil')
        return (operation: Promise<unknown>) => pending.push(operation);
      const member: unknown = Reflect.get(target, key, target);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
  const bridge = new AccountBridge(fixtureState, {
    POSTHOG_PROJECT_TOKEN: 'installation-fixture',
  });
  const owner = crypto.randomUUID();
  const browser = crypto.randomUUID();
  const other = crypto.randomUUID();
  const optedOut = crypto.randomUUID();
  const session = 'a'.repeat(64);
  const authTime = Math.floor(Date.now() / 1_000) - 3;
  const baseline = envelopes.length;

  async function call(path: string, body: unknown, headers?: HeadersInit) {
    const requestHeaders = new Headers(headers);
    requestHeaders.set('Content-Type', 'application/json');
    const request = new Request(`https://browser${path}`, {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify(body),
    });
    const response = await bridge.fetch(request);
    await Promise.all(pending.splice(0));
    return response;
  }
  async function post(path: string, body: unknown, headers?: HeadersInit) {
    return (await call(path, body, headers)).status;
  }

  const sessionHeaders = {
    'X-Ventrilo-Owner': owner,
    'X-Ventrilo-Session': session,
    'X-Ventrilo-Session-Expires': String(Date.now() + 120_000),
  };
  assert.equal(await post('/usage-setup', {}, sessionHeaders), 204);
  assert.equal(
    await post('/browser/enroll', { browser, authTime }, sessionHeaders),
    204,
  );
  assert.notEqual(
    await state.storage.getAlarm(),
    null,
    'First browser enrollment must schedule account maintenance',
  );
  assert.equal(
    await post(
      '/browser/enroll',
      { browser, authTime: authTime + 1 },
      sessionHeaders,
    ),
    204,
  );
  assert.equal(
    await post(
      '/browser/enroll',
      { browser: optedOut, authTime },
      {
        ...sessionHeaders,
        'X-Ventrilo-Enrollment-Opt-Out': '1',
      },
    ),
    204,
  );
  assert.equal(
    await post('/browser/enroll', { browser: other, authTime }, sessionHeaders),
    204,
  );

  const store = new MonitorStore(state, owner);
  function uninstallKey(installation: string): string {
    const revision = store.browserGrantRevision(installation, session);
    assert.ok(revision);
    const key = store.issueBrowserUninstallKey(installation, revision);
    assert.ok(key);
    return key;
  }
  const key = uninstallKey(browser);
  const otherKey = uninstallKey(other);
  assert.equal(await post('/browser/revoke-session', {}, sessionHeaders), 204);
  assert.equal(await post('/browser/uninstall-report', { key }), 204);
  assert.equal(await post('/browser/uninstall-report', { key }), 410);
  assert.equal(
    await post('/browser/uninstall-report', { key: otherKey }, { DNT: '1' }),
    204,
  );

  const event = z.object({
    event: z.string(),
    timestamp: z.iso.datetime(),
    properties: z.object({
      distinct_id: z.literal(owner),
      installation_id: z.hash('sha256'),
      product: z.literal('ventrilo_mcp'),
    }),
  });
  const [enrollment, otherEnrollment, uninstall] = z
    .tuple([event, event, event])
    .parse(envelopes.slice(baseline));
  assert.equal(enrollment.event, 'browser_installation_enrolled');
  assert.equal(otherEnrollment.event, 'browser_installation_enrolled');
  assert.equal(uninstall.event, 'browser_installation_uninstalled');
  assert.equal(
    enrollment.properties.installation_id,
    uninstall.properties.installation_id,
  );
  assert.notEqual(
    enrollment.properties.installation_id,
    otherEnrollment.properties.installation_id,
  );

  const activity = 'a'.repeat(32);
  const ownerHeaders = { 'X-Ventrilo-Owner': owner };
  assert.equal(
    await post(
      '/tracking',
      {
        kind: 'connect',
        activity,
        native: null,
        task: 'Fixture activity',
        agent: 'Codex',
        chat_url: null,
      },
      ownerHeaders,
    ),
    200,
  );
  const resolve = { kind: 'resolve', activity, native: null };
  const askForKey = { ...ownerHeaders, [activityUsageKeyHeader]: '1' };
  const linked = await call('/tracking', resolve, askForKey);
  const activityKey = z
    .hash('sha256')
    .parse(linked.headers.get(activityUsageKeyHeader));
  assert.equal((await linked.text()).includes(activityKey), false);
  assert.equal(
    (await call('/tracking', resolve, ownerHeaders)).headers.get(
      activityUsageKeyHeader,
    ),
    null,
  );

  const basis = envelopes.length;
  const tool = [
    {
      event: 'mcp_tool_called',
      client: 'Codex',
      tool: 'see_page',
      outcome: 'ok',
      duration_ms: 3,
    },
  ];
  const tagged = { ...ownerHeaders, [activityUsageKeyHeader]: activityKey };
  assert.equal(await post('/usage', tool, tagged), 204);
  assert.equal(await post('/usage', tool, ownerHeaders), 204);
  assert.equal(await post('/usage', tool, { ...tagged, DNT: '1' }), 204);
  assert.equal(
    await post(
      `${monitorActivityInteractionPath}?${monitorRequestGenerationQuery}=${store.generation()}`,
      { action: 'viewed' },
      ownerHeaders,
    ),
    200,
  );
  const product = z.object({
    distinct_id: z.literal(owner),
    product: z.literal('ventrilo_mcp'),
  });
  const toolUsage = z.object({
    event: z.literal('mcp_tool_called'),
    properties: product.extend({ activity_key: z.hash('sha256').nullable() }),
  });
  const watchUsage = z.object({
    event: z.literal('monitor_activity_interaction'),
    properties: product.extend({ action: z.literal('viewed') }),
  });
  const [measured, legacy] = z
    .tuple([toolUsage, toolUsage, watchUsage])
    .parse(envelopes.slice(basis));
  assert.equal(measured.properties.activity_key, activityKey);
  assert.equal(legacy.properties.activity_key, null);
  for (const headers of [{ ...askForKey, DNT: '1' }, askForKey]) {
    const suppressed = await call('/tracking', resolve, headers);
    assert.equal(suppressed.status, 200);
    assert.equal(suppressed.headers.get(activityUsageKeyHeader), null);
  }
}
