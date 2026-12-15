import { DurableObject } from 'cloudflare:workers';
import type { FeedbackKind, FeedbackResult } from './index.ts';
import { FeedbackStore } from './store.ts';

const retentionMs = 30 * 24 * 60 * 60 * 1000;
export const feedbackInboxName = 'inbox';

async function ownerKey(account: string): Promise<string> {
  const input = new TextEncoder().encode(`ventrilo:feedback:${account}`);
  return Buffer.from(await crypto.subtle.digest('SHA-256', input)).toString(
    'hex',
  );
}

/** Private Worker binding for the environment's operator inbox. */
export class FeedbackInbox extends DurableObject {
  readonly #store = new FeedbackStore(this.ctx.storage);

  async submit(
    account: string,
    kind: FeedbackKind,
    text: string,
  ): Promise<FeedbackResult> {
    return this.#store.submit(await ownerKey(account), kind, text, Date.now());
  }

  async erase(account: string): Promise<void> {
    this.#store.erase(await ownerKey(account));
  }

  prune(): void {
    this.#store.expire(Date.now() - retentionMs);
  }
}
