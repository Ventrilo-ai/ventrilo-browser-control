import assert from 'node:assert/strict';

import { loopbackVerifyServerPath } from '../../cli/local-server.ts';
import { localOrigin } from '../../cli/paths.ts';
import { computeLoopbackServerProof } from '../../src/sign-in/access-key.ts';

export function requestUrlFromFetchInput(
  input: string | URL | Request,
): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

export function extractNonceFromFetchInit(init?: RequestInit): string {
  const rawBody = typeof init?.body === 'string' ? init.body : '{}';
  const parsed: unknown = JSON.parse(rawBody);
  return typeof parsed === 'object' &&
    parsed !== null &&
    'nonce' in parsed &&
    typeof parsed.nonce === 'string'
    ? parsed.nonce
    : '';
}

/** Build a `fetch` stub that answers `POST /signin/verify-server` with a real HMAC proof. */
export function createLoopbackVerifyFetchStub(
  accessKey: string,
  options: {
    readonly verifyOverride?:
      ((nonce: string, init?: RequestInit) => Response) | undefined;
    readonly fallback?:
      ((url: string, init?: RequestInit) => Response) | undefined;
  } = {},
): typeof globalThis.fetch {
  return (input, init) => {
    const url = requestUrlFromFetchInput(input);
    if (url === `${localOrigin}${loopbackVerifyServerPath}`) {
      assert.equal(
        init?.redirect,
        'manual',
        'verify-server request must pass redirect: "manual"',
      );
      const nonce = extractNonceFromFetchInit(init);
      if (options.verifyOverride !== undefined) {
        return Promise.resolve(options.verifyOverride(nonce, init));
      }
      return Promise.resolve(
        Response.json({
          v: 1,
          proof: computeLoopbackServerProof(accessKey, nonce, localOrigin),
        }),
      );
    }
    if (options.fallback !== undefined) {
      return Promise.resolve(options.fallback(url, init));
    }
    return Promise.resolve(new Response('Not found', { status: 404 }));
  };
}
