/**
 * Shared Local CLI opt-in route, status, and extension message contracts used
 * by the no-login hosted `/local-cli` page, the bundled extension fallback page,
 * and the extension service worker.
 */
import { z } from 'zod';

export const localCliPath = '/local-cli';

export const localCliPageRequestSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('local-cli-status') }),
  z.object({ type: z.literal('local-cli-enable') }),
  z.object({ type: z.literal('local-cli-disable') }),
  z.object({ type: z.literal('local-cli-resume') }),
]);
export type LocalCliPageRequest = z.infer<typeof localCliPageRequestSchema>;

export const localCliInternalMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('local-cli-internal-status') }),
  z.object({
    type: z.literal('local-cli-internal-sync'),
    resume: z.boolean(),
  }),
]);
export type LocalCliInternalMessage = z.infer<
  typeof localCliInternalMessageSchema
>;

export const localCliStatusSchema = z.object({
  installed: z.literal(true),
  granted: z.boolean(),
  optional: z.boolean(),
  connected: z.boolean(),
  stopped: z.boolean(),
  extensionVersion: z.string(),
});
export type LocalCliStatus = z.infer<typeof localCliStatusSchema>;

export const localCliActionOutcomeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('enabled'), connected: z.boolean() }),
  z.object({ status: z.literal('disabled') }),
  z.object({ status: z.literal('denied') }),
  z.object({ status: z.literal('required') }),
  z.object({ status: z.literal('opened-extension-page') }),
  z.object({ status: z.literal('failed'), error: z.string().optional() }),
]);
export type LocalCliActionOutcome = z.infer<typeof localCliActionOutcomeSchema>;

const unrecognizedOutcomeErrorSchema = z.object({
  error: z.string().min(1),
});

/**
 * Parse a Local CLI action reply from the extension. Returns `null` only when
 * no reply arrived (`undefined`); unrecognized non-undefined payloads map to a
 * `failed` outcome so newer extension statuses are never misreported as
 * uninstalled or unresponsive.
 */
export function parseLocalCliActionOutcome(
  raw: unknown,
): LocalCliActionOutcome | null {
  if (raw === undefined) return null;
  const parsed = localCliActionOutcomeSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const carriedError = unrecognizedOutcomeErrorSchema.safeParse(raw);
  return {
    status: 'failed',
    error: carriedError.success
      ? carriedError.data.error
      : 'The Ventrilo Chrome extension returned an unrecognized response. Refresh this page and try again.',
  };
}
