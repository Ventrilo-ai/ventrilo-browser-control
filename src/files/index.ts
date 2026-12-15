import { z } from 'zod';

const fileSizeLimit = 10 * 1024 * 1024;

const forbiddenFileNameChars = /[/\\\p{Cc}\p{Bidi_Control}]/u;

// RFC 9110 §5.6.2 token character (`tchar`).
function isHttpTokenChar(code: number): boolean {
  if (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  )
    return true;
  switch (code) {
    case 33: // !
    case 35: // #
    case 36: // $
    case 37: // %
    case 38: // &
    case 39: // '
    case 42: // *
    case 43: // +
    case 45: // -
    case 46: // .
    case 94: // ^
    case 95: // _
    case 96: // `
    case 124: // |
    case 126: // ~
      return true;
    default:
      return false;
  }
}

function readHttpToken(value: string, start: number): number {
  let index = start;
  while (index < value.length && isHttpTokenChar(value.charCodeAt(index)))
    index += 1;
  return index;
}

function skipAsciiSpaces(value: string, start: number): number {
  let index = start;
  while (index < value.length && value.charCodeAt(index) === 32) index += 1;
  return index;
}

function readQuotedMimeValue(value: string, start: number): number {
  let index = start + 1;
  while (index < value.length) {
    const code = value.charCodeAt(index);
    if (code === 92) {
      index += 2;
      if (index > value.length) return -1;
      continue;
    }
    if (code === 34) return index + 1;
    index += 1;
  }
  return -1;
}

/**
 * Linear RFC 9110 media-type validator permitting empty string (unknown MIME)
 * and optional ASCII `; param=value` parameters without control or non-ASCII characters.
 */
function isValidMimeType(value: string): boolean {
  if (value === '') return true;
  if (value.length > 128) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code >= 0x7f) return false;
  }
  let pos = readHttpToken(value, 0);
  if (pos === 0 || value.charCodeAt(pos) !== 47) return false;
  pos += 1;
  const subtypeEnd = readHttpToken(value, pos);
  if (subtypeEnd === pos) return false;
  pos = subtypeEnd;
  while (pos < value.length) {
    pos = skipAsciiSpaces(value, pos);
    if (value.charCodeAt(pos) !== 59) return false;
    pos = skipAsciiSpaces(value, pos + 1);
    const nameEnd = readHttpToken(value, pos);
    if (nameEnd === pos || value.charCodeAt(nameEnd) !== 61) return false;
    pos = nameEnd + 1;
    if (value.charCodeAt(pos) === 34) {
      const quotedEnd = readQuotedMimeValue(value, pos);
      if (quotedEnd === -1) return false;
      pos = quotedEnd;
    } else {
      const valueEnd = readHttpToken(value, pos);
      if (valueEnd === pos) return false;
      pos = valueEnd;
    }
  }
  return true;
}

export const fileNameSchema = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (value) =>
      value.isWellFormed() &&
      value !== '.' &&
      value !== '..' &&
      !forbiddenFileNameChars.test(value),
    'Provide a single filename without path separators or control characters.',
  );

export const fileMimeTypeSchema = z
  .string()
  .max(128)
  .refine(
    isValidMimeType,
    'Provide an empty string or a valid ASCII MIME type.',
  );

export const chatAttachmentInputSchema = z.strictObject({
  download_url: z.url({ protocol: /^https$/u }),
  file_id: z.string().min(1),
  mime_type: fileMimeTypeSchema.optional(),
  file_name: fileNameSchema.optional(),
});

export const fileBytesInputSchema = z.strictObject({
  file_name: fileNameSchema,
  mime_type: fileMimeTypeSchema.optional(),
  content_base64: z.string().max(Math.ceil(fileSizeLimit / 3) * 4),
});
export type FileBytesInput = z.infer<typeof fileBytesInputSchema>;
/** What an uploader states about a file before any of its bytes arrive. */
export const fileUploadDeclarationSchema = z.strictObject({
  file_name: fileBytesInputSchema.shape.file_name,
  mime_type: fileMimeTypeSchema.optional(),
  size_bytes: z.int().nonnegative().max(fileSizeLimit),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type FileUploadDeclaration = z.infer<typeof fileUploadDeclarationSchema>;
/** Names bytes a prepared upload already delivered. */
export const fileReferenceInputSchema = z.strictObject({
  file_ref: z.uuid(),
});
export const attachedFileSchema = z.strictObject({
  file_name: fileNameSchema,
  size_bytes: fileUploadDeclarationSchema.shape.size_bytes,
  sha256: fileUploadDeclarationSchema.shape.sha256,
});

export class FileTransferError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

interface FileReceipt {
  readonly file_id: string | null;
  readonly file_name: string | null;
  readonly declared_mime_type: string | null;
  readonly response_content_type: string | null;
  readonly size_bytes: number;
  readonly sha256: string;
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

async function receiptForBytes(
  bytes: Uint8Array<ArrayBuffer>,
  metadata: Omit<FileReceipt, 'size_bytes' | 'sha256'>,
): Promise<FileReceipt> {
  return {
    ...metadata,
    size_bytes: bytes.byteLength,
    sha256: await sha256Hex(bytes),
  };
}

// Local executors encode the original bytes and pass this object mechanically.
// No local path or invented hosted file reference reaches the remote server.
export async function checksumFileBytes(input: unknown): Promise<FileReceipt> {
  const parsed = fileBytesInputSchema.safeParse(input);
  if (!parsed.success)
    throw new FileTransferError(
      'invalid-file-bytes',
      'A filename and base64 content within the 10-MiB limit are required.',
      { cause: parsed.error },
    );
  const file = parsed.data;
  let binary: string;
  try {
    binary = atob(file.content_base64);
  } catch (cause) {
    throw new FileTransferError(
      'invalid-file-bytes',
      'The file content is not valid base64.',
      { cause },
    );
  }
  if (binary.length > fileSizeLimit)
    throw new FileTransferError(
      'file-size-limit',
      'The decoded file exceeds 10 MiB.',
    );
  if (btoa(binary) !== file.content_base64)
    throw new FileTransferError(
      'invalid-file-bytes',
      'The file content must use canonical base64 without whitespace.',
    );
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1)
    bytes[index] = binary.charCodeAt(index);
  return receiptForBytes(bytes, {
    file_id: null,
    file_name: file.file_name,
    declared_mime_type: file.mime_type ?? null,
    response_content_type: null,
  });
}

async function readFileBytes(
  body: ReadableStream<Uint8Array>,
  limit: number,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let completed = false;
  const aborted = (): boolean => signal.aborted;
  // Cancelling ends a pending read, so an abandoned body stops being held.
  const stop = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  try {
    if (aborted()) return null;
    signal.addEventListener('abort', stop, { once: true });
    for (
      let chunk = await reader.read();
      !chunk.done;
      chunk = await reader.read()
    ) {
      if (aborted()) return null;
      size += chunk.value.byteLength;
      if (size > limit)
        throw new FileTransferError(
          'file-size-limit',
          'The downloaded file exceeds 10 MiB.',
        );
      chunks.push(chunk.value);
    }
    if (aborted()) return null;
    completed = true;
  } finally {
    signal.removeEventListener('abort', stop);
    if (!completed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * The body, or null unless it is exactly the bytes its uploader declared.
 * Aborting the signal stops reading and yields null.
 */
export async function readDeclaredFileBytes(
  body: ReadableStream<Uint8Array> | null,
  declared: FileUploadDeclaration,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer> | null> {
  let bytes: Uint8Array<ArrayBuffer> | null;
  if (body === null) {
    bytes = signal.aborted ? null : new Uint8Array(0);
  } else {
    try {
      bytes = await readFileBytes(body, declared.size_bytes, signal);
    } catch (cause) {
      if (cause instanceof FileTransferError) return null;
      throw cause;
    }
  }
  if (bytes === null) return null;
  return bytes.byteLength === declared.size_bytes &&
    (await sha256Hex(bytes)) === declared.sha256
    ? bytes
    : null;
}

/** The byte form the attachment path already validates and dispatches. */
export function encodeFileBytes(
  declared: FileUploadDeclaration,
  bytes: Uint8Array,
): FileBytesInput {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32_768)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
  return {
    file_name: declared.file_name,
    ...(declared.mime_type === undefined
      ? {}
      : { mime_type: declared.mime_type }),
    content_base64: btoa(binary),
  };
}

// Default OpenAI attachment CDN hosts for developer transfer diagnostics.
const defaultChatAttachmentHosts: readonly string[] = [
  'files.openai.com',
  '.oaiusercontent.com',
];

const attachmentHostLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const attachmentTldLabel =
  /^(?:[a-z]{2,63}|xn--[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?)$/u;
const reservedAttachmentDomains = [
  'localhost',
  'local',
  'internal',
  'home.arpa',
];

function isPublicDnsHostname(hostname: string): boolean {
  if (
    hostname.length === 0 ||
    hostname.length > 253 ||
    hostname.endsWith('.') ||
    hostname.includes(':')
  )
    return false;
  const labels = hostname.split('.');
  if (labels.length < 2) return false;
  const tld = labels.at(-1);
  if (tld === undefined || !attachmentTldLabel.test(tld)) return false;
  if (!labels.every((label) => attachmentHostLabel.test(label))) return false;
  return !reservedAttachmentDomains.some(
    (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
  );
}

function normalizeAllowedHostEntry(raw: string): string | null {
  const entry = raw.trim().toLowerCase();
  if (entry === '') return null;
  if (entry.startsWith('.')) {
    const domain = entry.slice(1);
    return isPublicDnsHostname(domain) ? entry : null;
  }
  return isPublicDnsHostname(entry) ? entry : null;
}

function normalizeAllowedHosts(
  rawEntries: readonly string[],
): readonly string[] {
  if (rawEntries.length > 32) return [];
  const entries: string[] = [];
  for (const raw of rawEntries) {
    const normalized = normalizeAllowedHostEntry(raw);
    if (normalized === null) return [];
    entries.push(normalized);
  }
  return entries;
}

/**
 * Parse a comma-separated host allowlist from environment configuration.
 * Undefined uses OpenAI's default attachment CDN hosts; any empty or invalid
 * override fails closed by returning an empty list.
 */
export function parseChatAttachmentAllowedHosts(
  value: unknown,
): readonly string[] {
  if (value === undefined) return defaultChatAttachmentHosts;
  if (typeof value !== 'string') return [];
  return normalizeAllowedHosts(value.split(','));
}

function isAllowedChatAttachmentHost(
  hostname: string,
  allowedHosts: readonly string[],
): boolean {
  const candidate = hostname.toLowerCase();
  if (!isPublicDnsHostname(candidate)) return false;
  const normalizedHosts = normalizeAllowedHosts(allowedHosts);
  for (const normalized of normalizedHosts) {
    if (normalized.startsWith('.')) {
      if (
        candidate.endsWith(normalized) &&
        candidate.length > normalized.length
      )
        return true;
    } else if (candidate === normalized) {
      return true;
    }
  }
  return false;
}

// Fetch a hosted attachment for its checksum without parsing or persisting it.
export async function checksumChatAttachment(
  input: unknown,
  options?: { readonly allowedHosts?: readonly string[] },
): Promise<FileReceipt> {
  const parsed = chatAttachmentInputSchema.safeParse(input);
  if (!parsed.success)
    throw new FileTransferError(
      'invalid-file-reference',
      'A valid HTTPS file reference is required.',
      { cause: parsed.error },
    );
  const file = parsed.data;
  const url = new URL(file.download_url);
  if (url.protocol !== 'https:' || url.port !== '')
    throw new FileTransferError(
      'invalid-file-reference',
      'File URLs must use standard HTTPS without a custom port.',
    );
  if (url.username !== '' || url.password !== '')
    throw new FileTransferError(
      'invalid-file-reference',
      'File URLs must not contain embedded credentials.',
    );
  const allowedHosts = options?.allowedHosts ?? defaultChatAttachmentHosts;
  if (!isAllowedChatAttachmentHost(url.hostname, allowedHosts))
    throw new FileTransferError(
      'attachment-host-not-allowed',
      'The file download host is not in the configured attachment allowlist.',
    );

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, 15_000);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
    });
    if (
      response.redirected ||
      (response.status >= 300 && response.status < 400)
    )
      throw new FileTransferError(
        'file-download-rejected',
        'File download redirects are not allowed.',
      );
    if (!response.ok)
      throw new FileTransferError(
        'file-download-rejected',
        `File download returned HTTP ${String(response.status)}.`,
      );
    const length = response.headers.get('content-length');
    if (
      length !== null &&
      (!/^\d+$/u.test(length) || Number(length) > fileSizeLimit)
    )
      throw new FileTransferError(
        'file-size-limit',
        'The file size header is invalid or exceeds 10 MiB.',
      );
    if (response.body === null)
      throw new FileTransferError(
        'empty-file',
        'The file response has no body.',
      );
    const bytes = await readFileBytes(
      response.body,
      fileSizeLimit,
      controller.signal,
    );
    if (bytes === null)
      throw new FileTransferError(
        'file-download-deadline',
        'File download exceeded 15 seconds.',
      );
    return await receiptForBytes(bytes, {
      file_id: file.file_id,
      file_name: file.file_name ?? null,
      declared_mime_type: file.mime_type ?? null,
      response_content_type: response.headers.get('content-type'),
    });
  } catch (cause) {
    if (cause instanceof FileTransferError) throw cause;
    throw new FileTransferError(
      controller.signal.aborted
        ? 'file-download-deadline'
        : 'file-download-failed',
      controller.signal.aborted
        ? 'File download exceeded 15 seconds.'
        : 'The file could not be downloaded. Supply a fresh file reference; no retry was attempted.',
      { cause },
    );
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
