import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeSessionKey } from '../../src/mcp/session.ts';
const thread = 'eb040bbb-885c-4c36-aa71-f55cf5926341';
void test('native identity uses a scoped issuer, never a transport, root, agent name or call identifier', async () => {
  assert.equal(
    await nativeSessionKey('a', { sessionId: thread, callId: 'call' }),
    null,
  );
  assert.equal(
    await nativeSessionKey('a', { threadId: 'another-client-format' }),
    null,
  );
  assert.equal(await nativeSessionKey('a', { threadId: thread }), null);
  // Raw unrefined clientInfo in _meta does not qualify bare threadId without a resolved Codex host.
  assert.equal(
    await nativeSessionKey('a', {
      threadId: thread,
      'io.modelcontextprotocol/clientInfo': { name: 'codex-mcp-client' },
    }),
    null,
  );
  const direct = await nativeSessionKey('a', { threadId: thread }, 'Codex');
  assert.match(direct ?? '', /^codex:/u);
  assert.equal(
    await nativeSessionKey('a', {
      'x-codex-turn-metadata': { thread_id: thread },
    }),
    direct,
  );
  assert.notEqual(
    await nativeSessionKey('b', { threadId: thread }, 'Codex'),
    direct,
  );
  assert.notEqual(
    await nativeSessionKey('a', { 'openai/session': thread }),
    direct,
  );
  await assert.rejects(
    nativeSessionKey(
      'a',
      {
        threadId: thread,
        'x-codex-turn-metadata': { thread_id: crypto.randomUUID() },
      },
      'Codex',
    ),
    /disagree/u,
  );
});

void test('anonymous conversation IDs reject blank values and preserve genuine opaque bytes', async () => {
  await assert.rejects(
    nativeSessionKey('a', { 'openai/session': '  ' }),
    /blank/u,
  );
  assert.notEqual(
    await nativeSessionKey('a', { 'openai/session': ' id ' }),
    await nativeSessionKey('a', { 'openai/session': 'id' }),
  );
});
