import { z } from 'zod';

/**
 * The `contextRef` of a command (System Design §4.8.2): the opaque token a read returned, sent back
 * unchanged. Only its length is checked here; the server verifies it after the caller's authority.
 */
export const contextRefSchema = z.string().min(1).max(512);

/**
 * The `operationId` of a command request (System Design §4.3, §4.8.4): a UUIDv7 the client
 * generates, in lowercase canonical form. It is not lowercased here: the stored receipt's ID must
 * be exactly what the client sends again, so another spelling of one ID is refused.
 */
export const operationIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, {
    message: 'Must be a UUIDv7 in lowercase canonical form',
  });
