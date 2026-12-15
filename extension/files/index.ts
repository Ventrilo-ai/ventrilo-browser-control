import { z } from 'zod';
import {
  localFileReceiptSchema,
  minLocalStorageLimitBytes,
  type LocalFileReceipt,
} from '../../src/stored-files/contracts.ts';
import {
  indexedDBFileStorage,
  type LocalFileStorage,
  type LocalFileTenure,
} from './database.ts';
export { LocalStorageFullError, resetCachedFileDatabase } from './database.ts';
export type {
  LocalFileRecord,
  LocalFileStorage,
  LocalFileTenure,
} from './database.ts';

const canonicalBase64Pattern = /^[A-Za-z0-9+/]*={0,2}$/u;

/** Decode canonical base64 without re-encoding via `btoa`. */
export function decodeCanonicalBase64(
  content: string,
): Uint8Array<ArrayBuffer> {
  if (content.length % 4 !== 0 || !canonicalBase64Pattern.test(content))
    throw new Error('The local file does not use canonical base64 encoding.');
  if (content.endsWith('==')) {
    const last = content[content.length - 3];
    if (last === undefined || !'AQgw'.includes(last))
      throw new Error('The local file does not use canonical base64 encoding.');
  } else if (content.endsWith('=')) {
    const last = content[content.length - 2];
    if (last === undefined || !'AEIMQUYcgkosw048'.includes(last))
      throw new Error('The local file does not use canonical base64 encoding.');
  }
  const binary = atob(content);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1)
    bytes[index] = binary.charCodeAt(index);
  return bytes;
}

const operationMs = 10_000;
// Files erased per transaction. A transaction that runs out of time erases
// nothing, so a large deletion is committed in parts that each keep.
const deletionBatch = 100;
const ownerSchema = z.string().min(1).max(128);
const storageLimitBytesSchema = z.int().min(minLocalStorageLimitBytes);
const usageSchema = z.object({
  size_bytes: z.int().nonnegative(),
  limit_bytes: z.int().positive(),
  file_count: z.int().nonnegative(),
});
const inputSchema = z.strictObject({
  browser: localFileReceiptSchema.shape.browser,
  file_id: localFileReceiptSchema.shape.file_id.optional(),
  file_name: localFileReceiptSchema.shape.file_name,
  mime_type: localFileReceiptSchema.shape.mime_type,
  blob: z.instanceof(Blob),
  sha256: localFileReceiptSchema.shape.sha256.optional(),
  /** The opaque name of the account whose connection stores it. */
  owner: ownerSchema,
});
const lookupSchema = z.strictObject({
  browser: localFileReceiptSchema.shape.browser,
  file_id: localFileReceiptSchema.shape.file_id,
  owner: ownerSchema,
});
const recordSchema = z.strictObject({
  receipt: localFileReceiptSchema,
  blob: z.instanceof(Blob),
  stored_at: z.int().nonnegative(),
  owner: ownerSchema,
});
const tenureSchema = z.strictObject({
  file_id: localFileReceiptSchema.shape.file_id,
  stored_at: z.int().nonnegative(),
  owner: ownerSchema,
});

export type StoreLocalFileInput = z.infer<typeof inputSchema>;
export type LocalFileLookup = z.infer<typeof lookupSchema>;
export type LocalFileContent = LocalFileReceipt & {
  readonly content_base64: string;
};
export type LocalFileUsage = z.infer<typeof usageSchema>;

export class LocalFileMissingError extends Error {
  constructor() {
    super('This file is no longer available in the owning extension profile.');
  }
}

function checkDeadline(deadline: number): void {
  if (Date.now() >= deadline)
    throw new Error('The local file operation exceeded its ten-second budget.');
}
async function checksum(bytes: ArrayBuffer): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map((value) => value.toString(16).padStart(2, '0'))
    .join('');
}

/** Commit bytes and metadata in this extension profile before issuing a receipt. */
export async function storeLocalFile(
  input: StoreLocalFileInput,
  storage: LocalFileStorage = indexedDBFileStorage,
): Promise<LocalFileReceipt> {
  const deadline = Date.now() + operationMs;
  const file = inputSchema.parse(input);
  localFileReceiptSchema.shape.size_bytes.parse(file.blob.size);
  if (file.blob.type !== file.mime_type.toLowerCase())
    throw new Error('The local file Blob MIME type differs from its metadata.');
  const sha256 = await checksum(await file.blob.arrayBuffer());
  if (file.sha256 !== undefined && file.sha256 !== sha256)
    throw new Error('The local file checksum differs from its metadata.');
  const receipt = localFileReceiptSchema.parse({
    file_id: file.file_id ?? crypto.randomUUID(),
    browser: file.browser,
    file_name: file.file_name,
    mime_type: file.mime_type,
    size_bytes: file.blob.size,
    sha256,
  });
  checkDeadline(deadline);
  await storage.add(
    { receipt, blob: file.blob, stored_at: Date.now(), owner: file.owner },
    deadline,
  );
  checkDeadline(deadline);
  return receipt;
}

/** Read only this profile's exact stored file; missing or corrupt bytes fail. */
export async function readLocalFile(
  input: LocalFileLookup,
  storage: LocalFileStorage = indexedDBFileStorage,
): Promise<LocalFileContent> {
  const deadline = Date.now() + operationMs;
  const lookup = lookupSchema.parse(input);
  const value = await storage.get(lookup.file_id, deadline);
  checkDeadline(deadline);
  if (value === undefined) throw new LocalFileMissingError();
  const record = recordSchema.parse(value);
  const receipt = record.receipt;
  if (record.owner !== lookup.owner) throw new LocalFileMissingError();
  if (receipt.file_id !== lookup.file_id || receipt.browser !== lookup.browser)
    throw new Error(
      'The local file does not belong to this extension profile and identity.',
    );
  if (
    record.blob.size !== receipt.size_bytes ||
    record.blob.type !== receipt.mime_type.toLowerCase()
  )
    throw new Error('The local file bytes differ from their stored metadata.');
  const bytes = await record.blob.arrayBuffer();
  if ((await checksum(bytes)) !== receipt.sha256)
    throw new Error(
      'The local file checksum differs from its stored metadata.',
    );
  const parts: string[] = [];
  const data = new Uint8Array(bytes);
  for (let offset = 0; offset < data.length; offset += 16384) {
    checkDeadline(deadline);
    parts.push(String.fromCharCode(...data.subarray(offset, offset + 16384)));
  }
  checkDeadline(deadline);
  return { ...receipt, content_base64: btoa(parts.join('')) };
}

/** Every file this profile holds: when it was stored and under which account. */
export async function listLocalFiles(
  storage: LocalFileStorage = indexedDBFileStorage,
): Promise<readonly LocalFileTenure[]> {
  return z
    .array(tenureSchema)
    .parse(await storage.list(Date.now() + operationMs));
}

/** Profile-wide payload bytes and limit, with an account-specific count for clearing. */
export async function summarizeLocalFiles(
  owner: string,
  storage: LocalFileStorage = indexedDBFileStorage,
): Promise<LocalFileUsage> {
  return usageSchema.parse(
    await storage.usage(ownerSchema.parse(owner), Date.now() + operationMs),
  );
}

/** Save this profile's cap and read it back with the current usage. */
export async function setLocalStorageLimit(
  owner: string,
  limitBytes: number,
  storage: LocalFileStorage = indexedDBFileStorage,
): Promise<LocalFileUsage> {
  return usageSchema.parse(
    await storage.setLimit(
      ownerSchema.parse(owner),
      storageLimitBytesSchema.parse(limitBytes),
      Date.now() + operationMs,
    ),
  );
}

/** Erase this account's saved files. Other accounts in this profile keep theirs. */
export async function clearLocalFiles(
  owner: string,
  storage: LocalFileStorage = indexedDBFileStorage,
): Promise<void> {
  const account = ownerSchema.parse(owner);
  const stored = await listLocalFiles(storage);
  await deleteLocalFiles(
    stored.filter((file) => file.owner === account).map((file) => file.file_id),
    storage,
    account,
  );
}

/**
 * Erase exactly these files' bytes and metadata; an absent file is already
 * gone. A failure leaves the files not yet reached; those before it stay erased.
 */
export async function deleteLocalFiles(
  fileIds: readonly string[],
  storage: LocalFileStorage = indexedDBFileStorage,
  owner?: string,
): Promise<void> {
  const ids = z.array(localFileReceiptSchema.shape.file_id).parse(fileIds);
  for (let offset = 0; offset < ids.length; offset += deletionBatch)
    await storage.remove(
      ids.slice(offset, offset + deletionBatch),
      Date.now() + operationMs,
      owner,
    );
}
