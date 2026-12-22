import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { runPair, type PairResult } from '../../cli/pair.ts';
import {
  localOrigin,
  resolveVentriloPaths,
  writeOwnerOnlyFile,
} from '../../cli/paths.ts';
import { generateAccessKey } from '../../src/sign-in/access-key.ts';
import { createLoopbackVerifyFetchStub } from './loopback-verify-stub.ts';

async function runStubbedPair(
  body: unknown,
  options: {
    readonly verifyOverride?: (nonce: string) => Response;
    readonly onPairCalled?: () => void;
  } = {},
): Promise<PairResult> {
  const homeDir = await mkdtemp(join(tmpdir(), 'ventrilo-pair-test-'));
  const paths = resolveVentriloPaths(homeDir);
  const accessKey = generateAccessKey();
  await writeOwnerOnlyFile(paths.accessKeyPath, `${accessKey}\n`);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = createLoopbackVerifyFetchStub(accessKey, {
    verifyOverride: options.verifyOverride,
    fallback: () => {
      options.onPairCalled?.();
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  try {
    return await runPair({ homeDir, open: false });
  } finally {
    globalThis.fetch = originalFetch;
    await rm(homeDir, { recursive: true, force: true });
  }
}

void describe('CLI pairing response validation', () => {
  const validCode = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v';
  const expiresAt = Date.now() + 60_000;
  const browserUrl = `${localOrigin}/signin?pair=1#code=${validCode}`;

  void it('refuses to send the access key when /signin/verify-server fails or is unsupported', async () => {
    let pairCalls = 0;
    const validPayload = {
      code: validCode,
      expiresAt,
      url: `${localOrigin}/signin#code=${validCode}`,
    };

    // Outdated or unrelated server returning 404.
    await assert.rejects(
      runStubbedPair(validPayload, {
        verifyOverride: () => new Response('Not found', { status: 404 }),
        onPairCalled: () => {
          pairCalls += 1;
        },
      }),
      /does not support server authentication/u,
    );
    assert.equal(pairCalls, 0);

    // Untrusted server returning a wrong HMAC proof.
    await assert.rejects(
      runStubbedPair(validPayload, {
        verifyOverride: () =>
          Response.json({ v: 1, proof: '0'.repeat(64) }, { status: 200 }),
        onPairCalled: () => {
          pairCalls += 1;
        },
      }),
      /server authentication failed/u,
    );
    assert.equal(pairCalls, 0);

    // Untrusted server returning a 3xx redirect on /signin/verify-server.
    await assert.rejects(
      runStubbedPair(validPayload, {
        verifyOverride: () =>
          new Response(null, {
            status: 302,
            headers: { Location: 'https://evil.example/steal' },
          }),
        onPairCalled: () => {
          pairCalls += 1;
        },
      }),
      /unexpected redirect/u,
    );
    assert.equal(pairCalls, 0);
  });

  void it('marks validated pairing links and keeps the code in the browser fragment', async () => {
    const queryUrl = `${localOrigin}/signin?code=${validCode}`;
    const queryResult = await runStubbedPair({
      code: validCode,
      expiresAt,
      url: queryUrl,
    });
    assert.deepEqual(queryResult, {
      url: browserUrl,
      expiresAt,
      opened: false,
    });

    const hashUrl = `${localOrigin}/signin#code=${validCode}`;
    const hashResult = await runStubbedPair({
      code: validCode,
      expiresAt,
      url: hashUrl,
    });
    assert.deepEqual(hashResult, {
      url: browserUrl,
      expiresAt,
      opened: false,
    });
  });

  void it('accepts additive server JSON fields for forward compatibility while keeping strict code and URL validation', async () => {
    const hashUrl = `${localOrigin}/signin#code=${validCode}`;
    const result = await runStubbedPair({
      code: validCode,
      expiresAt,
      url: hashUrl,
      ttlSeconds: 60,
      delivery: 'fragment',
    });
    assert.deepEqual(result, {
      url: browserUrl,
      expiresAt,
      opened: false,
    });
  });

  void it('rejects malformed pairing codes and untrusted or mismatched URLs', async () => {
    const otherValidCode = 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2H1g0F9e';
    const cases: readonly {
      readonly label: string;
      readonly payload: Record<string, unknown>;
    }[] = [
      {
        label: 'short code',
        payload: {
          code: 'too-short-code',
          expiresAt,
          url: `${localOrigin}/signin?code=too-short-code`,
        },
      },
      {
        label: 'overlong code',
        payload: {
          code: 'a'.repeat(129),
          expiresAt,
          url: `${localOrigin}/signin?code=${'a'.repeat(129)}`,
        },
      },
      {
        label: 'code with shell metacharacters',
        payload: {
          code: `${validCode}&calc`,
          expiresAt,
          url: `${localOrigin}/signin?code=${validCode}&calc`,
        },
      },
      {
        label: 'foreign origin',
        payload: {
          code: validCode,
          expiresAt,
          url: `https://evil.example/signin?code=${validCode}`,
        },
      },
      {
        label: 'file scheme',
        payload: {
          code: validCode,
          expiresAt,
          url: `file:///etc/passwd?code=${validCode}`,
        },
      },
      {
        label: 'wrong pathname',
        payload: {
          code: validCode,
          expiresAt,
          url: `${localOrigin}/setup?code=${validCode}`,
        },
      },
      {
        label: 'mismatched URL code',
        payload: {
          code: validCode,
          expiresAt,
          url: `${localOrigin}/signin?code=${otherValidCode}`,
        },
      },
      {
        label: 'extra query parameter',
        payload: {
          code: validCode,
          expiresAt,
          url: `${localOrigin}/signin?code=${validCode}&next=https://evil.example`,
        },
      },
      {
        label: 'query combined with fragment',
        payload: {
          code: validCode,
          expiresAt,
          url: `${localOrigin}/signin?code=${validCode}#extra`,
        },
      },
      {
        label: 'fragment combined with query',
        payload: {
          code: validCode,
          expiresAt,
          url: `${localOrigin}/signin?foo=1#code=${validCode}`,
        },
      },
      {
        label: 'userinfo in URL',
        payload: {
          code: validCode,
          expiresAt,
          url: `http://user@127.0.0.1:47821/signin?code=${validCode}`,
        },
      },
    ];

    for (const testCase of cases) {
      await assert.rejects(
        runStubbedPair(testCase.payload),
        `Expected pairing validation to reject ${testCase.label}`,
      );
    }
  });
});
