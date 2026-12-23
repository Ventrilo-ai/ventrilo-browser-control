import { z } from 'zod';

export const appConnectionsQuery = 'app_connections';
export const connectedAppsPath = '/monitor/connected-apps';
export const revokeConnectedAppPath = '/monitor/connected-app-revoke';

const connectedAppIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/u);
const timestamp = z.int().nonnegative().max(8.64e15);
export const connectedAppSchema = z.object({
  id: connectedAppIdSchema,
  name: z.string().nullable(),
  redirectHost: z.string().nullable(),
  publisherHost: z.string().nullable(),
  connectedAt: timestamp,
  lastUsedAt: timestamp.nullable(),
  exchanged: z.boolean().optional(),
  // A grant still visible in OAuth storage after its access was blocked.
  revoked: z.boolean(),
  revokedAt: timestamp.optional(),
});

export const connectedAppsSchema = z.object({
  apps: z.array(connectedAppSchema),
  connected: z.boolean().optional(),
});
export const revokeConnectedAppSchema = z.strictObject({
  id: connectedAppIdSchema,
});

export type ConnectedApp = z.infer<typeof connectedAppSchema>;
