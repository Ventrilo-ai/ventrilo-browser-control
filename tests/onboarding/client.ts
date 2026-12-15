import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import { z } from 'zod';

export const callback = 'http://127.0.0.1:57179/callback';

// Only the client-side callback and ephemeral credential store belong to the
// fixture. The SDK discovers OAuth endpoints and negotiates MCP over HTTP.
export async function startClient(
  endpoint: URL,
): Promise<{ authorization: URL; finish(redirect: URL): Promise<Client> }> {
  let registration: StoredOAuthClientInformation | undefined;
  let tokens: StoredOAuthTokens | undefined;
  let discovery: OAuthDiscoveryState | undefined;
  let verifier: string | undefined;
  let authorization: URL | undefined;
  const state = randomUUID();
  const provider: OAuthClientProvider = {
    redirectUrl: callback,
    clientMetadata: {
      client_name: 'Onboarding test',
      redirect_uris: [callback],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    },
    state: () => state,
    discoveryState: () => discovery,
    saveDiscoveryState(value) {
      discovery = value;
    },
    clientInformation: () => registration,
    saveClientInformation(value) {
      registration = value;
    },
    tokens: () => tokens,
    saveTokens(value) {
      tokens = value;
    },
    saveCodeVerifier(value) {
      verifier = value;
    },
    codeVerifier() {
      assert.ok(verifier);
      return verifier;
    },
    redirectToAuthorization(url) {
      authorization = url;
    },
  };
  const transport = () =>
    new StreamableHTTPClientTransport(endpoint, { authProvider: provider });
  const client = new Client({ name: 'onboarding-test', version: '1' });
  const initial = transport();
  await assert.rejects(client.connect(initial), UnauthorizedError);
  assert.ok(authorization, 'Expected SDK discovery to start OAuth');
  return {
    authorization,
    async finish(redirect: URL) {
      assert.equal(redirect.origin + redirect.pathname, callback);
      assert.equal(redirect.searchParams.get('state'), state);
      await initial.finishAuth(redirect.searchParams);
      await client.connect(transport());
      return client;
    },
  };
}

export async function firstRead(
  client: Client,
  url: string,
  marker: string,
): Promise<{ activity_id: string; browser: string }> {
  const { tools } = await client.listTools();
  for (const name of [
    'browsers',
    'tabs',
    'connect',
    'get_activity',
    'recover_activity',
    'see_page',
  ])
    assert.ok(
      tools.some((tool) => tool.name === name),
      name,
    );
  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, name + ' failed');
    const text = z
      .array(z.object({ type: z.literal('text'), text: z.string() }))
      .parse(result.content);
    assert.equal(text.length, 1, name + ' must return a single JSON block');
    const resultBlock = text[0];
    assert.ok(resultBlock, name + ' result is missing');
    return z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(resultBlock.text));
  }
  const {
    browsers: [connected],
  } = z
    .object({
      browsers: z.tuple([z.object({ browser: z.uuid(), name: z.string() })]),
    })
    .parse(await call('browsers', {}));
  assert.equal(connected.name, `Chrome · ${connected.browser.slice(0, 8)}`);
  const { tabs } = z
    .object({ tabs: z.array(z.object({ tab: z.number(), url: z.string() })) })
    .parse(await call('tabs', { browser: connected.browser }));
  const tab = tabs.find((item) => item.url === url);
  assert.ok(tab, 'Fresh test tab must be visible before registration');
  const { activity_id } = z.object({ activity_id: z.uuid() }).parse(
    await call('connect', {
      agent: 'Codex',
      task: 'Read the onboarding test tab.',
    }),
  );
  const target = { activity_id, browser: connected.browser };
  const page = z
    .object({ text: z.string() })
    .parse(await call('see_page', { ...target, tab: tab.tab, mode: 'text' }));
  assert.ok(
    page.text.includes(marker),
    'First read must return the unique tab text',
  );
  return target;
}
