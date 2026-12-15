import { z } from 'zod';

export const feedbackInputSchema = z.strictObject({
  text: z
    .string()
    .min(1)
    .max(4_000)
    .refine(
      (text) => text.trim().length > 0,
      'Feedback text must contain something other than whitespace.',
    )
    .describe('User-approved feedback text.'),
});

export type FeedbackKind = 'bug_report' | 'feature_request';

/** A receipt exists only after a submission has been stored. */
export type FeedbackResult =
  | { readonly status: 'submitted'; readonly submission_id: string }
  | { readonly status: 'rate-limited' }
  | { readonly status: 'feedback-full' }
  | { readonly status: 'account-deleted' };

/** Account-scoped submission of text validated at the MCP boundary. */
export type SubmitFeedback = (
  kind: FeedbackKind,
  text: string,
) => Promise<FeedbackResult>;
