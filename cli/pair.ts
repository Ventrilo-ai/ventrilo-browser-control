import { z } from 'zod';

import {
  assertLocalServerIdentity,
  readStoredAccessKey,
} from './local-server.ts';
import { localOrigin, openExternalUrl, resolveVentriloPaths } from './paths.ts';

const pairCodePattern = /^[A-Za-z0-9_-]{32,128}$/u;

const pairResponseSchema = z.object({
  code: z.string().regex(pairCodePattern),
  expiresAt: z.int().positive(),
  url: z.url(),
});

function validatePairUrl(rawUrl: string, code: string): string {
  const parsed = new URL(rawUrl);
  const hasMatchingQuery =
    parsed.search === `?code=${code}` && parsed.hash === '';
  const hasMatchingHash =
    parsed.search === '' && parsed.hash === `#code=${code}`;
  if (
    parsed.origin !== localOrigin ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/signin' ||
    (!hasMatchingQuery && !hasMatchingHash) ||
    rawUrl !== parsed.href
  ) {
    throw new Error(
      `Pairing response returned an unexpected URL (expected ${localOrigin}/signin with matching code).`,
    );
  }
  // Signal pairing to /signin without sending the code in the GET request.
  return `${localOrigin}/signin?pair=1#code=${code}`;
}

export interface PairOptions {
  readonly homeDir?: string | undefined;
  readonly open?: boolean | undefined;
}

export interface PairResult {
  readonly url: string;
  readonly expiresAt: number;
  readonly opened: boolean;
}

export async function runPair(options: PairOptions = {}): Promise<PairResult> {
  const paths = resolveVentriloPaths(options.homeDir);
  const accessKey = await readStoredAccessKey(paths.accessKeyPath);

  await assertLocalServerIdentity(accessKey, { timeoutMs: 5_000 });

  let response: Response;
  try {
    response = await fetch(`${localOrigin}/signin/pair`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessKey}`,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
  } catch (cause) {
    throw new Error(
      `Could not reach local Ventrilo server at ${localOrigin}. Start it first with "start".`,
      { cause },
    );
  }
  if (!response.ok) {
    const body = (await response.text()).trim();
    throw new Error(
      `Pairing request failed (${String(response.status)}): ${body || response.statusText}`,
    );
  }
  const parsed = pairResponseSchema.parse(await response.json());
  const validatedUrl = validatePairUrl(parsed.url, parsed.code);
  const opened =
    options.open === false ? false : await openExternalUrl(validatedUrl);
  return {
    url: validatedUrl,
    expiresAt: parsed.expiresAt,
    opened,
  };
}
