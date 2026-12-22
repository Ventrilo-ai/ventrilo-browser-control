import { z } from 'zod';
import {
  chatLinkInteraction,
  monitorActivityInteraction,
} from '../analytics/index.ts';
import {
  activityControlQuery,
  activityControlVersions,
  activityDirectiveInstructionSchema,
  browserRenameSchema,
  browserMetadataQuery,
  browserMetadataVersion,
  chatKeySchema,
  chatLinkSchema,
  deleteChatSchema,
  monitorRequestGenerationQuery,
  pageStatusQuery,
  pinSchema,
  steeringQuery,
  steeringVersion,
  visibilitySchema,
} from './contracts.ts';

const browserMetadataOptIn = z
  .literal(['1', browserMetadataVersion])
  .optional();
const activityControlOptIn = z.enum(activityControlVersions(1)).optional();
const steeringOptIn = z.literal(steeringVersion).optional();
const optionalViewerGeneration = z.uuid().optional();

export const usageAnalyticsPath = '/monitor/usage-analytics';
export const monitorActivityInteractionPath = '/monitor/activity-interaction';
export const usageAnalyticsUpdateSchema = z.strictObject({
  enabled: z.boolean(),
});
export const usageAnalyticsSettingsSchema = z.object({
  ...usageAnalyticsUpdateSchema.shape,
  generation: z.uuid(),
  privacySignal: z.boolean(),
});
export type UsageAnalyticsSettings = z.infer<
  typeof usageAnalyticsSettingsSchema
>;
export interface UsageAnalyticsEdit {
  readonly enabled: boolean;
  readonly generation: string;
}

// Everyday embedded Monitor operations only: no browser execution, no arbitrary
// URLs, and no security-boundary account mutations (Blocked sites, browser
// disconnect, connected-app revocation, and full data erasure require a hosted
// Monitor browser session). Strip-mode `z.object` tolerates future additive
// opt-ins from newer Monitor bundles while strictly validating required fields.
export const monitorReadSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('state'),
    before: z.string().max(256).optional(),
    [browserMetadataQuery]: browserMetadataOptIn,
    [activityControlQuery]: activityControlOptIn,
    [steeringQuery]: steeringOptIn,
    [monitorRequestGenerationQuery]: optionalViewerGeneration,
  }),
  z.object({
    kind: z.literal('chat'),
    chat: chatKeySchema,
    [activityControlQuery]: activityControlOptIn,
    [steeringQuery]: steeringOptIn,
    [monitorRequestGenerationQuery]: optionalViewerGeneration,
  }),
  z.object({
    kind: z.literal('history'),
    [pageStatusQuery]: z.literal('1').optional(),
    chat: chatKeySchema,
    calls: z.literal('1').optional(),
    before: z.string().max(256).optional(),
    [activityControlQuery]: activityControlOptIn,
    [monitorRequestGenerationQuery]: optionalViewerGeneration,
  }),
  z.object({
    kind: z.literal('image'),
    id: z.uuid(),
    [monitorRequestGenerationQuery]: optionalViewerGeneration,
  }),
  z.object({
    kind: z.literal('usage-analytics'),
    [monitorRequestGenerationQuery]: optionalViewerGeneration,
  }),
  z.object({ kind: z.literal('connected-apps') }),
]);
export const monitorUpdateSchema = z.discriminatedUnion('kind', [
  z
    .object({
      chat: chatKeySchema,
      createdRevision: z.int().nonnegative(),
      action: z.enum(['stop', 'steer']),
      instruction: activityDirectiveInstructionSchema.optional(),
      kind: z.literal('activity-control'),
      [monitorRequestGenerationQuery]: z.uuid(),
      [browserMetadataQuery]: browserMetadataOptIn,
      [activityControlQuery]: z.enum(activityControlVersions(3)),
      [steeringQuery]: steeringOptIn,
    })
    .refine(
      ({ action, instruction }) =>
        action === 'steer'
          ? instruction !== undefined
          : instruction === undefined,
      'A steer mutation requires instruction; stop must omit instruction.',
    ),
  z.object({
    ...visibilitySchema.shape,
    kind: z.literal('visibility'),
    [monitorRequestGenerationQuery]: z.uuid(),
  }),
  z.object({
    ...chatLinkSchema.shape,
    kind: z.literal('chat-link'),
    [monitorRequestGenerationQuery]: z.uuid(),
  }),
  z.object({
    ...chatLinkInteraction.shape,
    kind: z.literal('chat-link-interaction'),
    [monitorRequestGenerationQuery]: z.uuid(),
  }),
  z.object({
    ...monitorActivityInteraction.shape,
    kind: z.literal('activity-interaction'),
    [monitorRequestGenerationQuery]: z.uuid(),
  }),
  z.object({
    ...pinSchema.shape,
    kind: z.literal('pin'),
    [monitorRequestGenerationQuery]: z.uuid(),
  }),
  z.object({
    ...browserRenameSchema.shape,
    kind: z.literal('browser-name'),
    [monitorRequestGenerationQuery]: z.uuid(),
    [browserMetadataQuery]: browserMetadataOptIn,
  }),
  z.object({
    ...usageAnalyticsUpdateSchema.shape,
    kind: z.literal('usage-analytics'),
    [monitorRequestGenerationQuery]: z.uuid(),
  }),
  z.object({
    ...deleteChatSchema.shape,
    kind: z.literal('delete'),
    [monitorRequestGenerationQuery]: z.uuid(),
    [browserMetadataQuery]: browserMetadataOptIn,
    [activityControlQuery]: activityControlOptIn,
    [steeringQuery]: steeringOptIn,
  }),
]);
export type MonitorRead = z.infer<typeof monitorReadSchema>;
export type MonitorUpdate = z.infer<typeof monitorUpdateSchema>;
