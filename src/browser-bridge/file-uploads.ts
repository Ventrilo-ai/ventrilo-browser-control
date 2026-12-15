import { z } from 'zod';
import {
  encodeFileBytes,
  fileReferenceInputSchema,
  fileUploadDeclarationSchema,
  readDeclaredFileBytes,
  type FileBytesInput,
  type FileUploadDeclaration,
} from '../files/index.ts';
import {
  InFlightMemoryBudget,
  memoryBudgetExhaustedMessage,
  type MemoryLease,
} from './memory-budget.ts';

/** Internal account route for preparing and taking; public uploads use a child path. */
export const fileUploadPath = '/file-uploads';
export const fileUploadReceivePath = `${fileUploadPath}/receive`;
export const fileUploadTokenHeader = 'X-Ventrilo-Upload-Token';
export const fileUploadLengthHeader = 'X-Ventrilo-Upload-Length';
/** An unguessable single-upload capability; it never names the account. */
export const fileUploadTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);

const threadSchema = z.string().regex(/^[a-f0-9]{32}$/u);
export const fileUploadRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('prepare'),
    thread: threadSchema,
    file: fileUploadDeclarationSchema,
  }),
  z.strictObject({
    kind: z.literal('take'),
    thread: threadSchema,
    file_ref: fileReferenceInputSchema.shape.file_ref,
  }),
  // How the attachment that took the bytes ended: whether input may have
  // reached the page.
  z.strictObject({
    kind: z.literal('settle'),
    thread: threadSchema,
    file_ref: fileReferenceInputSchema.shape.file_ref,
    sent: z.boolean(),
  }),
]);
export type FileUploadRequest = z.infer<typeof fileUploadRequestSchema>;
export const preparedFileUploadSchema = z.strictObject({
  file_ref: fileReferenceInputSchema.shape.file_ref,
  token: fileUploadTokenSchema,
  expires_at: z.int().positive(),
});
type FileUploadResult =
  | {
      readonly ok: true;
      readonly value:
        | z.infer<typeof preparedFileUploadSchema>
        | FileBytesInput
        | { readonly settled: true };
    }
  | { readonly ok: false; readonly code: string; readonly message: string };

const lifetimeMs = 5 * 60_000;
const pendingLimit = 4;
const pendingBytesLimit = 20 * 1024 * 1024;
const headers = { 'Cache-Control': 'no-store' };

interface PendingUpload {
  readonly file_ref: string;
  readonly thread: string;
  readonly file: FileUploadDeclaration;
  readonly timer: ReturnType<typeof setTimeout>;
  /** Ends an upload still being read when this reservation is dropped. */
  readonly dropped: AbortController;
  readonly memoryLease: MemoryLease;
  bytes: Uint8Array | null;
  receiving: boolean;
  /** Taken by an attachment whose outcome is not settled yet. */
  attaching: boolean;
}

function refusal(status: number, error: string): Response {
  return Response.json({ error }, { status, headers });
}

/**
 * Bytes an agent's own shell or sandbox uploads between preparing a file and
 * attaching it. They wait in this account object's memory only: a restart or
 * the deadline drops them, and the agent prepares again.
 */
export class PendingFileUploads {
  readonly #byToken = new Map<string, PendingUpload>();
  readonly #memoryBudget: InFlightMemoryBudget;

  constructor(memoryBudget: InFlightMemoryBudget = new InFlightMemoryBudget()) {
    this.#memoryBudget = memoryBudget;
  }

  /**
   * One admitted prepare, take or settle from a signed-in agent's task. A take
   * lends the bytes to one attachment at a time. Settling keeps them for
   * another try when no input reached the page, and drops them otherwise.
   */
  request(input: FileUploadRequest): FileUploadResult {
    if (input.kind === 'prepare')
      return this.#prepare(input.thread, input.file);
    for (const [token, pending] of this.#byToken) {
      if (
        pending.file_ref !== input.file_ref ||
        pending.thread !== input.thread
      )
        continue;
      if (input.kind === 'settle') {
        if (input.sent) this.#drop(token, pending);
        else pending.attaching = false;
        return { ok: true, value: { settled: true } };
      }
      if (pending.bytes === null)
        return {
          ok: false,
          code: 'file-upload-incomplete',
          message:
            'No bytes have been uploaded for this file_ref yet. Upload the file to its upload_url first.',
        };
      if (pending.attaching)
        return {
          ok: false,
          code: 'file-upload-in-use',
          message:
            'This file_ref is being attached, or its last attachment did not report whether input reached the page. Prepare and upload the file again.',
        };
      pending.attaching = true;
      return { ok: true, value: encodeFileBytes(pending.file, pending.bytes) };
    }
    // An expired or already settled reference has nothing left to settle.
    if (input.kind === 'settle') return { ok: true, value: { settled: true } };
    return {
      ok: false,
      code: 'file-upload-unavailable',
      message:
        'This file_ref is unknown, expired or already attached. Prepare and upload the file again.',
    };
  }

  #prepare(thread: string, file: FileUploadDeclaration): FileUploadResult {
    let declaredBytes = file.size_bytes;
    for (const pending of this.#byToken.values())
      declaredBytes += pending.file.size_bytes;
    if (this.#byToken.size >= pendingLimit || declaredBytes > pendingBytesLimit)
      return {
        ok: false,
        code: 'file-upload-budget-exhausted',
        message:
          'Too many prepared files are waiting. Attach one or wait for it to expire, then prepare again.',
      };
    const memoryLease = this.#memoryBudget.reserve(file.size_bytes);
    if (memoryLease === null)
      return {
        ok: false,
        code: 'memory-budget-exhausted',
        message: memoryBudgetExhaustedMessage,
      };
    const token = Buffer.from(
      crypto.getRandomValues(new Uint8Array(32)),
    ).toString('base64url');
    const file_ref = crypto.randomUUID();
    const pending: PendingUpload = {
      file_ref,
      thread,
      file,
      timer: setTimeout(() => {
        this.#drop(token, pending);
      }, lifetimeMs),
      dropped: new AbortController(),
      memoryLease,
      bytes: null,
      receiving: false,
      attaching: false,
    };
    this.#byToken.set(token, pending);
    return {
      ok: true,
      value: { file_ref, token, expires_at: Date.now() + lifetimeMs },
    };
  }

  /** The link's upload when it may still receive a body of this length. */
  #admit(
    token: string | null,
    length: string | null,
  ): PendingUpload | Response {
    const pending = token === null ? undefined : this.#byToken.get(token);
    if (pending === undefined)
      return refusal(404, 'This upload link is unknown or has expired.');
    if (pending.bytes !== null || pending.receiving)
      return refusal(409, 'This upload link has already been used.');
    if (length !== null && length !== String(pending.file.size_bytes))
      return this.#mismatch();
    return pending;
  }

  #mismatch(): Response {
    return refusal(
      422,
      'The uploaded bytes do not match the declared size and SHA-256. Send the exact file bytes as the request body.',
    );
  }

  /**
   * Answers from the link and stated length alone, so the public route can
   * refuse before it forwards a body: a sender whose forwarded body goes
   * unread loses its connection instead of reading the refusal.
   */
  check(token: string | null, length: string | null): Response {
    const admitted = this.#admit(token, length);
    return admitted instanceof Response
      ? admitted
      : new Response(null, { status: 204, headers });
  }

  /** The public, unauthenticated ingress: only the declared bytes are kept. */
  async receive(
    token: string | null,
    body: ReadableStream<Uint8Array> | null,
    length: string | null,
  ): Promise<Response> {
    const pending = this.#admit(token, length);
    if (pending instanceof Response) return pending;
    pending.receiving = true;
    let bytes: Uint8Array | null;
    try {
      bytes = await readDeclaredFileBytes(
        body,
        pending.file,
        pending.dropped.signal,
      );
    } finally {
      pending.receiving = false;
    }
    if (pending.dropped.signal.aborted)
      return refusal(404, 'This upload link expired during the upload.');
    if (bytes === null) return this.#mismatch();
    pending.bytes = bytes;
    return Response.json(
      {
        uploaded: true,
        size_bytes: pending.file.size_bytes,
        sha256: pending.file.sha256,
      },
      { headers },
    );
  }

  clear(): void {
    for (const [token, pending] of this.#byToken) this.#drop(token, pending);
  }

  #drop(token: string, pending: PendingUpload): void {
    clearTimeout(pending.timer);
    pending.dropped.abort();
    this.#byToken.delete(token);
    pending.memoryLease.release();
  }
}
