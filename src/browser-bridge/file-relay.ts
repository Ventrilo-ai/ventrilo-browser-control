import {
  encodedLocalFileSchema,
  type LocalFileReceipt,
} from '../stored-files/contracts.ts';
import {
  MonitorImageUnavailable,
  PublicMonitorError,
  monitorImageProblemStatus,
  type MonitorImageProblem,
} from '../monitor/index.ts';
import {
  InFlightMemoryBudget,
  MemoryBudgetExhaustedError,
  memoryBudgetExhaustedMessage,
  type MemoryLease,
} from './memory-budget.ts';
import { monitorHeaders } from './monitor.ts';

function memoryBudgetResponse(): Response {
  return new Response(memoryBudgetExhaustedMessage, {
    status: 503,
    headers: { ...monitorHeaders, 'Retry-After': '5' },
  });
}

export function monitorImageProblemResponse(
  imageError: MonitorImageProblem['imageError'],
): Response {
  return Response.json(
    { imageError },
    { status: monitorImageProblemStatus[imageError], headers: monitorHeaders },
  );
}

/** File IDs are immutable across producers, profile owners and byte transfers. */
export function assertFileReceipt(
  actual: LocalFileReceipt,
  expected: LocalFileReceipt,
): void {
  for (const key of [
    'file_id',
    'browser',
    'file_name',
    'mime_type',
    'size_bytes',
    'sha256',
  ] as const)
    if (actual[key] !== expected[key])
      throw new PublicMonitorError(
        'A file identity must retain its exact receipt and owning browser.',
      );
}

/** One whole file in transit per account; queued requests retain metadata only. */
export class FileRelay {
  readonly #pull: (file: LocalFileReceipt) => Promise<unknown>;
  readonly #memoryBudget: InFlightMemoryBudget;
  #active = false;
  readonly #waiting = new Set<() => void>();

  constructor(
    pull: (file: LocalFileReceipt) => Promise<unknown>,
    memoryBudget: InFlightMemoryBudget = new InFlightMemoryBudget(),
  ) {
    this.#pull = pull;
    this.#memoryBudget = memoryBudget;
  }

  async #acquire(
    signal?: AbortSignal,
  ): Promise<'ready' | 'busy' | 'cancelled'> {
    if (signal?.aborted) return 'cancelled';
    if (!this.#active) {
      this.#active = true;
      return 'ready';
    }
    if (this.#waiting.size >= 8) return 'busy';
    return new Promise((resolve) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        this.#waiting.delete(ready);
      };
      const ready = (): void => {
        cleanup();
        resolve('ready');
      };
      const cancel = (): void => {
        cleanup();
        resolve('cancelled');
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve('busy');
      }, 30_000);
      this.#waiting.add(ready);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }

  #release(): void {
    const next = this.#waiting.values().next();
    if (next.done) this.#active = false;
    else {
      this.#waiting.delete(next.value);
      next.value();
    }
  }

  async serve(
    file: LocalFileReceipt,
    signal?: AbortSignal,
    currentProblem: () => MonitorImageProblem['imageError'] | null = () => null,
  ): Promise<Response> {
    const admission = await this.#acquire(signal);
    const cancelled = (): Response =>
      new Response('The file request was cancelled.', {
        status: 499,
        headers: monitorHeaders,
      });
    if (admission === 'cancelled') return cancelled();
    if (admission === 'busy')
      return new Response(
        'The account file-transfer queue is full or its wait budget expired.',
        {
          status: 409,
          headers: monitorHeaders,
        },
      );
    let streaming = false;
    let lease: MemoryLease | null = null;
    try {
      if (signal?.aborted) return cancelled();
      const before = currentProblem();
      if (before !== null) return monitorImageProblemResponse(before);
      lease = this.#memoryBudget.reserve(file.size_bytes);
      if (lease === null) return memoryBudgetResponse();
      // A dispatched pull has no extension cancellation protocol. Drain it
      // before releasing the whole-file slot, even if its caller went away.
      const pulled = await this.#pull(file);
      if (signal?.aborted) return cancelled();
      const encoded = encodedLocalFileSchema.parse(pulled);
      assertFileReceipt(encoded, file);
      const binary = atob(encoded.content_base64);
      if (
        binary.length !== file.size_bytes ||
        btoa(binary) !== encoded.content_base64
      )
        throw new Error('The local file byte count or encoding is invalid.');
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index++)
        bytes[index] = binary.charCodeAt(index);
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      if (signal?.aborted) return cancelled();
      const after = currentProblem();
      if (after !== null) return monitorImageProblemResponse(after);
      const checksum = Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      if (checksum !== file.sha256)
        throw new Error('The local file checksum does not match its receipt.');
      let offset = 0;
      let released = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let cancel: (() => void) | undefined;
      const release = (): void => {
        if (released) return;
        released = true;
        clearTimeout(timer);
        if (cancel !== undefined) signal?.removeEventListener('abort', cancel);
        lease?.release();
        this.#release();
      };
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          cancel = () => {
            controller.error(signal?.reason);
            release();
          };
          signal?.addEventListener('abort', cancel, { once: true });
          timer = setTimeout(() => {
            controller.error(new Error('File delivery deadline exceeded.'));
            release();
          }, 60_000);
        },
        pull(controller) {
          if (offset === bytes.length) {
            controller.close();
            release();
            return;
          }
          const end = Math.min(offset + 65_536, bytes.length);
          controller.enqueue(bytes.slice(offset, end));
          offset = end;
        },
        cancel: release,
      });
      const response = new Response(stream, {
        headers: {
          ...monitorHeaders,
          'Content-Security-Policy': "sandbox; default-src 'none'",
          'Content-Type': file.mime_type,
          'Content-Length': String(file.size_bytes),
          'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.file_name)}`,
        },
      });
      streaming = true;
      return response;
    } catch (cause) {
      if (signal?.aborted) return cancelled();
      if (cause instanceof MonitorImageUnavailable)
        return monitorImageProblemResponse(
          currentProblem() ?? cause.imageError,
        );
      if (cause instanceof MemoryBudgetExhaustedError)
        return memoryBudgetResponse();
      console.error('Extension file transfer failed.', {
        file: file.file_id,
        cause,
      });
      return new Response(
        'The owning extension could not provide a valid local file. Keep that Chrome profile connected and retain its local data.',
        {
          status: 502,
          headers: monitorHeaders,
        },
      );
    } finally {
      if (!streaming) {
        lease?.release();
        this.#release();
      }
    }
  }
}
