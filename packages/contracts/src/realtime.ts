import { z } from 'zod';
import { errorCodeSchema } from './errors.js';

/**
 * The Socket.IO contract (ADR-0006, System Design §4.1). A signal tells a client that something
 * it may read changed; it holds IDs and a board revision, never card data. The client then
 * reads the current state over HTTP.
 */

/** What a socket can subscribe to. The caller's own room (`user:<userId>`) is not one of them. */
export const realtimeScopeSchema = z.enum(['organization', 'workspace', 'board', 'card']);
export type RealtimeScope = z.infer<typeof realtimeScopeSchema>;

/** A scope a signal can name: the subscribable ones and the caller's notification badge. */
export const signalScopeSchema = z.enum([...realtimeScopeSchema.options, 'notifications']);
export type SignalScope = z.infer<typeof signalScopeSchema>;

/**
 * The message of `subscribe` and `unsubscribe`. Strict: an unknown key or scope fails. The ID is
 * lower-cased like a path ID, so the room name is the same whatever case the client sends.
 */
export const subscriptionRequestSchema = z.strictObject({
  scope: realtimeScopeSchema,
  id: z.uuid().toLowerCase(),
});
export type SubscriptionRequest = z.infer<typeof subscriptionRequestSchema>;

/** The acknowledgement of a message: `ok`, or the code the scope's read route answers. */
export const subscriptionAckSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), code: errorCodeSchema }),
]);
export type SubscriptionAck = z.infer<typeof subscriptionAckSchema>;

/**
 * `invalidate` (server to client). `boardRevision` is the board's revision after the commit for
 * `scope: "board"` and null otherwise. Signals are not ordered across commits.
 */
export const invalidateSignalSchema = z.strictObject({
  scope: signalScopeSchema,
  id: z.uuid(),
  boardRevision: z.number().int().nonnegative().nullable(),
});
export type InvalidateSignal = z.infer<typeof invalidateSignalSchema>;

/** `subscription.revoked` (server to client): the socket left this room. */
export const subscriptionRevokedSchema = z.strictObject({
  scope: realtimeScopeSchema,
  id: z.uuid(),
});
export type SubscriptionRevoked = z.infer<typeof subscriptionRevokedSchema>;
