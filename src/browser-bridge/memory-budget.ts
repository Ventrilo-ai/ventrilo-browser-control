/**
 * Shared in-flight byte budget across one AccountBridge Durable Object's
 * concurrent command response buffers, pending file uploads, and file relays.
 */

export const accountBridgeMemoryLimitBytes = 64 * 1024 * 1024;
export const memoryBudgetExhaustedMessage =
  'The account bridge is temporarily at its memory limit. Wait for in-flight transfers to finish, then try again.';

/** Thrown when an internal bridge transfer cannot reserve in-flight memory. */
export class MemoryBudgetExhaustedError extends Error {
  constructor(message = memoryBudgetExhaustedMessage) {
    super(message);
    this.name = 'MemoryBudgetExhaustedError';
  }
}

/** Idempotent reservation handle owned by one in-flight bridge operation. */
export interface MemoryLease {
  /** Atomically add `bytes` to this lease; returns `false` on overflow or after release. */
  grow(bytes: number): boolean;
  /** Release every byte held by this lease; safe to call multiple times. */
  release(): void;
}

export class InFlightMemoryBudget {
  readonly #limit: number;
  #used = 0;

  constructor(limitBytes = accountBridgeMemoryLimitBytes) {
    if (!Number.isSafeInteger(limitBytes) || limitBytes <= 0)
      throw new Error('Memory budget limit must be a positive integer.');
    this.#limit = limitBytes;
  }

  /** Reserve `bytes` and return an idempotent lease, or `null` when capacity is exhausted. */
  reserve(bytes: number): MemoryLease | null {
    if (!Number.isSafeInteger(bytes) || bytes < 0) return null;
    if (this.#used + bytes > this.#limit) return null;
    this.#used += bytes;
    let held = bytes;
    let released = false;
    return {
      grow: (additional: number): boolean => {
        if (released || !Number.isSafeInteger(additional) || additional < 0)
          return false;
        if (this.#used + additional > this.#limit) return false;
        this.#used += additional;
        held += additional;
        return true;
      },
      release: (): void => {
        if (released) return;
        released = true;
        this.#used -= held;
        held = 0;
      },
    };
  }

  usedBytes(): number {
    return this.#used;
  }

  availableBytes(): number {
    return Math.max(0, this.#limit - this.#used);
  }
}
