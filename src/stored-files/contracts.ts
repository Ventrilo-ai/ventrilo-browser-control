import { z } from 'zod';

/** Minimum profile-wide local file storage limit (50 MB) preventing quota starvation. */
export const minLocalStorageLimitBytes = 50_000_000;

const fileInfoSchema = z.strictObject({
  file_name: z
    .string()
    .min(1)
    .max(255)
    .refine(
      (value) =>
        value.isWellFormed() &&
        !/[\\/]/u.test(value) &&
        Array.from(value).every(
          (character) =>
            character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
        ),
      'Expected a file basename.',
    ),
  mime_type: z
    .string()
    .max(128)
    .regex(/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u),
  size_bytes: z
    .int()
    .nonnegative()
    .max(16 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});

/** File bytes belong only to the named local extension installation. */
export const localFileReceiptSchema = fileInfoSchema.extend({
  file_id: z.uuid(),
  browser: z.uuid(),
});
export type LocalFileReceipt = z.infer<typeof localFileReceiptSchema>;

/** One bounded local read reply over the authenticated browser WebSocket. */
export const encodedLocalFileSchema = localFileReceiptSchema.extend({
  content_base64: z.string().max(Math.ceil((16 * 1024 * 1024) / 3) * 4),
});
