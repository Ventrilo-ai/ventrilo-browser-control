import { z } from 'zod';
import {
  assertSafeWebhookUrl,
  type McpEventOccurrence,
  type McpEventSubscriptionRecord,
} from '../monitor/index.ts';

const webhookTimeoutMs = 8_000;
const maxVerificationResponseBytes = 4_096;
const maxWebhookFanout = 16;
const verificationResponseSchema = z.object({
  challenge: z.string().min(1).max(256),
});

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore close errors on aborted or already-closed bodies.
  }
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error('Webhook verification response exceeded size limit.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

export function decodeWebhookSecret(secret: string): Uint8Array<ArrayBuffer> {
  if (!secret.startsWith('whsec_'))
    throw new Error('Webhook secret must start with whsec_.');
  const encoded = secret.slice('whsec_'.length);
  let binary: string;
  try {
    binary = atob(encoded);
  } catch (cause) {
    throw new Error('Webhook secret must contain valid base64 after whsec_.', {
      cause,
    });
  }
  if (binary.length < 24 || binary.length > 64)
    throw new Error('Webhook secret must decode to 24–64 bytes.');
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function signStandardWebhook(
  secret: string,
  webhookId: string,
  timestampSeconds: number,
  body: string,
): Promise<string> {
  const keyBytes = decodeWebhookSecret(secret);
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const message = new TextEncoder().encode(
    `${webhookId}.${String(timestampSeconds)}.${body}`,
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, message),
  );
  let binary = '';
  for (const byte of signature) binary += String.fromCharCode(byte);
  return `v1,${btoa(binary)}`;
}

async function signedPost(
  url: string,
  secret: string,
  subscriptionId: string,
  webhookId: string,
  payload: unknown,
  ownOrigin?: string,
): Promise<Response> {
  const safeUrl = assertSafeWebhookUrl(url, ownOrigin);
  const timestamp = Math.floor(Date.now() / 1000);
  const body = JSON.stringify(payload);
  const signature = await signStandardWebhook(
    secret,
    webhookId,
    timestamp,
    body,
  );
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, webhookTimeoutMs);
  try {
    const response = await fetch(safeUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': webhookId,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': signature,
        'X-MCP-Subscription-Id': subscriptionId,
      },
      body,
      signal: controller.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      await cancelBody(response);
      throw new Error('Webhook endpoints cannot redirect.');
    }
    return response;
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyEventWebhook(
  url: string,
  secret: string,
  subscriptionId: string,
  ownOrigin?: string,
): Promise<void> {
  const challenge = crypto.randomUUID();
  const webhookId = `msg_verify_${crypto.randomUUID()}`;
  const response = await signedPost(
    url,
    secret,
    subscriptionId,
    webhookId,
    {
      type: 'verification',
      challenge,
    },
    ownOrigin,
  );
  try {
    if (!response.ok)
      throw new Error(
        `Webhook verification failed with HTTP ${String(response.status)}.`,
      );
    const raw = await readBoundedText(response, maxVerificationResponseBytes);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (cause) {
      throw new Error('Webhook verification response was not valid JSON.', {
        cause,
      });
    }
    const parsed = verificationResponseSchema.safeParse(parsedJson);
    if (!parsed.success || parsed.data.challenge !== challenge)
      throw new Error('Webhook verification did not echo the challenge.');
  } finally {
    await cancelBody(response);
  }
}

export async function deliverEventWebhooks(
  occurrence: McpEventOccurrence,
  subscriptions: readonly McpEventSubscriptionRecord[],
  ownOrigin?: string,
): Promise<void> {
  if (subscriptions.length === 0) return;
  const targets = subscriptions.slice(0, maxWebhookFanout);
  await Promise.allSettled(
    targets.map(async (sub) => {
      try {
        const response = await signedPost(
          sub.url,
          sub.secret,
          sub.id,
          occurrence.eventId,
          occurrence,
          ownOrigin,
        );
        try {
          if (!response.ok)
            console.error(
              new Error(
                `MCP Event webhook delivery failed (${String(response.status)}) for ${sub.id}.`,
              ),
            );
        } finally {
          await cancelBody(response);
        }
      } catch (cause) {
        console.error(
          new Error(`MCP Event webhook delivery error for ${sub.id}.`, {
            cause,
          }),
        );
      }
    }),
  );
}
