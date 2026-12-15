// This entry is used only by the local wrangler dev process. The production
// token verifier still checks the issuer, audience, signature and expiry.
import { z } from 'zod';
import type { Response as WorkersResponse } from '@cloudflare/workers-types/index.ts';
import worker from '../../src/main.ts';
import { AccountBridge as ProductionBridge } from '../../src/browser-bridge/server.ts';
import { activityUsageKeyHeader } from '../../src/browser-bridge/usage.ts';
import { verifyInstallationAnalytics } from './installation-analytics.ts';
import { testCertificate } from '../sign-in/test-certificate.ts';
export { FeedbackInbox } from '../../src/main.ts';

const installationFixture = '/fixture/installation-analytics';
const toolUsageFixture = '/fixture/tool-usage';
const envelopes: unknown[] = [];

export class AccountBridge extends ProductionBridge {
  readonly #state: ConstructorParameters<typeof ProductionBridge>[0];
  #legacyTracking = false;

  constructor(...args: ConstructorParameters<typeof ProductionBridge>) {
    super(...args);
    this.#state = args[0];
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === installationFixture) {
      await verifyInstallationAnalytics(this.#state, envelopes);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === toolUsageFixture) {
      if (request.method === 'POST') {
        this.#legacyTracking = true;
        return new Response(null, { status: 204 });
      }
      const account = z.uuid().parse(url.searchParams.get('account'));
      const fixtureTool = z.object({
        event: z.literal('mcp_tool_called'),
        properties: z.object({
          distinct_id: z.literal(account),
          tool: z.literal('see_page'),
          outcome: z.literal('ok'),
        }),
      });
      const fixtureConnected = z.object({
        event: z.enum(['mcp_app_connected', 'mcp_client_connected']),
        properties: z.object({ distinct_id: z.literal(account) }),
      });
      return Response.json(
        envelopes.filter(
          (event) =>
            fixtureTool.safeParse(event).success ||
            fixtureConnected.safeParse(event).success,
        ),
      );
    }
    const response = await super.fetch(request);
    if (this.#legacyTracking && url.pathname === '/tracking')
      response.headers.delete(activityUsageKeyHeader);
    return response;
  }
}

export default {
  ...worker,
  async fetch(
    ...[request, env, context]: Parameters<typeof worker.fetch>
  ): Promise<Response | WorkersResponse> {
    const url = new URL(request.url);
    if (url.pathname === installationFixture)
      return env.BROWSER_BRIDGES.getByName(crypto.randomUUID()).fetch(
        request.url,
      );
    if (url.pathname === toolUsageFixture) {
      const account = z.uuid().parse(url.searchParams.get('account'));
      return env.BROWSER_BRIDGES.getByName(account).fetch(request.url, {
        method: request.method,
      });
    }
    return worker.fetch(request, env, context);
  },
};

globalThis.fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url === 'https://us.i.posthog.com/batch/') {
    const { batch } = z
      .object({
        api_key: z.enum(['installation-fixture', 'onboarding-fixture']),
        batch: z.array(z.unknown()),
      })
      .parse(JSON.parse(z.string().parse(init?.body)));
    envelopes.push(...batch);
    return Promise.resolve(new Response(null, { status: 200 }));
  }
  if (
    url ===
    'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'
  ) {
    return Promise.resolve(Response.json({ onboarding: testCertificate }));
  }
  throw new Error('Unexpected Worker egress: ' + new URL(url).origin);
};
