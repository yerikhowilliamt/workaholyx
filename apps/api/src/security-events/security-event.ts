// The security events of System Design §5.4.4: each event that removes or
// changes access, written to the security journal after commit so restore
// reconciliation can reapply revocations. An event holds identifiers and times
// only (plus its type and, for memberships, which scope): never a token, hash,
// email address or any other value. Every variant is a strict object, so a
// caller cannot add a field such as a token or a password hash by mistake.
//
// The variants are fixed here (B1.7); the tasks that own the commands publish
// them: logout and the other session revocations from B1.8, password change and
// reset in B1.11, Google link in B1.13, membership end and deactivation in
// B1.24–B1.26, reviewer-eligibility revocation in B1.27. A task that needs
// another identifier on its event adds it here.
import { z } from 'zod';

const id = z.uuid();
/** When the change took effect, from the database clock of the transaction (ADR-0001). */
const occurredAt = z.date();

const membershipChange = {
  scope: z.enum(['ORGANIZATION', 'WORKSPACE']),
  /** The organization or workspace ID, according to `scope`. */
  scopeId: id,
  membershipId: id,
  userId: id,
  occurredAt,
};

export const securityEventSchema = z.discriminatedUnion('type', [
  /** A membership episode ended (removal or departure). */
  z.strictObject({ type: z.literal('MEMBERSHIP_ENDED'), ...membershipChange }),
  z.strictObject({ type: z.literal('MEMBERSHIP_DEACTIVATED'), ...membershipChange }),
  z.strictObject({
    type: z.literal('REVIEWER_ELIGIBILITY_REVOKED'),
    workspaceId: id,
    userId: id,
    occurredAt,
  }),
  z.strictObject({ type: z.literal('PASSWORD_CHANGED'), userId: id, occurredAt }),
  z.strictObject({ type: z.literal('PASSWORD_RESET'), userId: id, occurredAt }),
  z.strictObject({
    type: z.literal('GOOGLE_LINKED'),
    userId: id,
    googleIdentityId: id,
    occurredAt,
  }),
  /** One or more sessions of one user revoked by one command (logout, sign-in rotation, revoke-all). */
  z.strictObject({
    type: z.literal('SESSION_REVOKED'),
    userId: id,
    sessionIds: z.array(id).min(1),
    occurredAt,
  }),
]);

export type SecurityEvent = z.infer<typeof securityEventSchema>;
export type SecurityEventType = SecurityEvent['type'];

/** An event that does not match its schema. The message names paths and codes, never values. */
export class SecurityEventSchemaError extends Error {
  override readonly name = 'SecurityEventSchemaError';
}

/** Validates an event; throws a SecurityEventSchemaError that carries no value. */
export function parseSecurityEvent(event: unknown): SecurityEvent {
  const parsed = securityEventSchema.safeParse(event);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}:${i.code}`);
  throw new SecurityEventSchemaError(`Invalid security event (${issues.join(', ')})`);
}

/**
 * The event as a log or journal record: identifiers as they are, times as
 * ISO 8601 strings. Field names avoid the redaction list (ERR-016).
 */
export function securityEventRecord(event: SecurityEvent): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(event).map(([key, value]) => [
      key,
      value instanceof Date ? value.toISOString() : value,
    ]),
  );
}
