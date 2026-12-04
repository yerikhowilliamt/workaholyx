import { z } from 'zod';
import { operationIdSchema } from '../dto/operations.js';

const timestampSchema = z.iso.datetime({ precision: 3 });

/**
 * ERD OperationStatus. NOT_APPLIED is a reconciliation tombstone: the operation never committed
 * and never will (System Design §4.8.4).
 */
export const operationStatusSchema = z.enum([
  'APPLIED',
  'REJECTED',
  'DISPUTE_RECORDED',
  'NOT_APPLIED',
]);
export type OperationStatus = z.output<typeof operationStatusSchema>;

/**
 * The stored outcome of one operation ID. Strict, so a test that parses a response fails on any
 * field the contract does not list. `resultRef` holds IDs and versions only, never card text
 * (System Design §4.8.4), and is null when nothing may be shown.
 */
export const operationReceiptSchema = z.strictObject({
  operationId: operationIdSchema,
  status: operationStatusSchema,
  outcomeCode: z.string().min(1),
  resultRef: z.record(z.string(), z.union([z.uuid(), z.number().int().nonnegative()])).nullable(),
  registeredAt: timestampSchema,
});
export type OperationReceipt = z.output<typeof operationReceiptSchema>;
