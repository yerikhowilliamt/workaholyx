import { z } from 'zod';
import { limitedText, TEXT_LIMITS } from '../text.js';
import { operationIdSchema } from './operations.js';

/** The most items of evidence one manual dispute may cite: a guard against oversized bodies (System Design §4.5). */
export const MAX_DISPUTE_EVIDENCE = 10;

// Lowercased so an ID written in capitals is the same item as its lowercase form: the server
// compares IDs as text, and a repeat is found by the same text.
const evidenceId = z.uuid().transform((id) => id.toLowerCase());

/**
 * One cited item (System Design §4.5, ERD §2.5 DisputeEvidence): exactly one of a retained comment
 * version, a file, or a change of the card. Whether it belongs to the card is checked by the
 * server under the card's lock.
 */
export const disputeEvidenceItemSchema = z.union([
  z.strictObject({ commentVersionId: evidenceId }),
  z.strictObject({ attachmentId: evidenceId }),
  z.strictObject({ cardChangeId: evidenceId }),
]);
export type DisputeEvidenceItem = z.output<typeof disputeEvidenceItemSchema>;

const evidenceKey = (item: DisputeEvidenceItem): string => Object.entries(item).flat().join(':');

/**
 * `POST /cards/:cardId/disputes` (FR-36): the change challenged, a nonblank reason and the
 * expected corrective outcome, and the evidence, which may be empty. A repeated item is refused
 * at its own index.
 */
export const manualDisputeRequestSchema = z.strictObject({
  operationId: operationIdSchema,
  targetChangeId: z.uuid(),
  reason: limitedText(TEXT_LIMITS.disputeReason).min(1),
  expectedOutcome: limitedText(TEXT_LIMITS.expectedOutcome).min(1),
  evidence: z
    .array(disputeEvidenceItemSchema)
    .max(MAX_DISPUTE_EVIDENCE)
    .default([])
    .superRefine((items, ctx) => {
      const seen = new Set<string>();
      items.forEach((item, index) => {
        const key = evidenceKey(item);
        if (seen.has(key)) {
          ctx.addIssue({ code: 'custom', path: [index], message: 'Evidence must not repeat' });
        }
        seen.add(key);
      });
    }),
});
export type ManualDisputeRequest = z.output<typeof manualDisputeRequestSchema>;

/** `POST /cases/:caseId/claim` (FR-37): the owner claims the case for themself; the ID is the only input. */
export const claimCaseRequestSchema = z.strictObject({ operationId: operationIdSchema });
export type ClaimCaseRequest = z.output<typeof claimCaseRequestSchema>;

/**
 * `POST /cases/:caseId/transfer` (FR-37): the active Workspace Owner the current handler hands
 * the case to. Whether that person is one is checked under the locks of the command.
 */
export const transferCaseRequestSchema = z.strictObject({
  operationId: operationIdSchema,
  toUserId: z.uuid(),
});
export type TransferCaseRequest = z.output<typeof transferCaseRequestSchema>;
