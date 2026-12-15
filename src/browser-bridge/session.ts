import { z } from 'zod';

export const sessionBindingSchema = z.strictObject({
  id: z.string().regex(/^[0-9a-f]{64}$/u),
  expiresAt: z.int().positive(),
  keyFingerprint: z
    .string()
    .regex(/^[0-9a-f]{64}$/u)
    .optional(),
});
export type SessionBinding = Readonly<z.infer<typeof sessionBindingSchema>>;

export interface AccountSession {
  readonly account: string;
  readonly id: string;
  readonly expiresAt?: number | undefined;
  readonly keyFingerprint?: string | undefined;
}

export const sessionStatusPath = '/browser/session-status';

export function readSessionBinding(
  headers: Headers,
): SessionBinding | undefined {
  const keyFingerprint = headers.get('X-Ventrilo-Key-Fingerprint');
  return sessionBindingSchema.safeParse({
    id: headers.get('X-Ventrilo-Session'),
    expiresAt: Number(headers.get('X-Ventrilo-Session-Expires')),
    ...(keyFingerprint === null ? {} : { keyFingerprint }),
  }).data;
}

export function sessionHeaders(
  session: AccountSession & SessionBinding,
): Record<string, string> {
  return {
    'X-Ventrilo-Owner': session.account,
    'X-Ventrilo-Session': session.id,
    'X-Ventrilo-Session-Expires': String(session.expiresAt),
    ...(session.keyFingerprint === undefined
      ? {}
      : { 'X-Ventrilo-Key-Fingerprint': session.keyFingerprint }),
  };
}

export function sessionRequired(): Response {
  return new Response('Sign in to Ventrilo first.', {
    status: 401,
    headers: { 'Cache-Control': 'no-store' },
  });
}
