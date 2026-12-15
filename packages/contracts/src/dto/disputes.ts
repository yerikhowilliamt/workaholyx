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

/** ERD §2.8 ObjectionOutcome: what a decision does with one objection. */
export const objectionOutcomeSchema = z.enum([
  'PRESERVE_SAVED',
  'SELECT_PROPOSAL',
  'GRANT_CORRECTION',
]);
export type ObjectionOutcome = z.output<typeof objectionOutcomeSchema>;

/**
 * What an applied outcome does to the card, one element at a time: the status or the holder it
 * returns to, a file, the deletion request. `to` names a status, a user ID, a file state or a
 * request state, and is null where only the element is named (a metadata field): the impact
 * never carries card text.
 */
export const impactEffectSchema = z.strictObject({
  element: z.string().min(1),
  to: z.string().nullable(),
});
export type ImpactEffect = z.output<typeof impactEffectSchema>;

/**
 * The impact of a set of outcomes (System Design §4.5): per objection what the decision would do.
 * The server computes it, the preview shows it and the confirmation sends it back unchanged, so
 * a decision is made on what was seen. `resultingChange` is null for an outcome that writes
 * nothing to the card and names the `RESOLUTION_APPLIED` change's effects otherwise; `supersedes`
 * lists the later changes the outcome replaces (FR-30, AC-43), oldest first.
 */
export const resolutionImpactSchema = z.strictObject({
  outcomes: z.array(
    z.strictObject({
      objectionId: z.uuid(),
      outcome: objectionOutcomeSchema,
      targetChangeId: z.uuid(),
      resultingChange: z
        .strictObject({
          changeType: z.literal('RESOLUTION_APPLIED'),
          effects: z.array(impactEffectSchema),
        })
        .nullable(),
      supersedes: z.array(z.uuid()),
    }),
  ),
});
export type ResolutionImpact = z.output<typeof resolutionImpactSchema>;

const chosenOutcomeSchema = z.strictObject({
  objectionId: evidenceId,
  outcome: objectionOutcomeSchema,
});

/**
 * `POST /cases/:caseId/preview` (System Design §4.5): the outcomes chosen so far, one per
 * objection at most, possibly none. The preview writes nothing. Whether every ID belongs to the
 * case and none repeats is checked by the server.
 */
export const previewCaseRequestSchema = z.strictObject({
  outcomes: z.array(chosenOutcomeSchema).default([]),
});
export type PreviewCaseRequest = z.output<typeof previewCaseRequestSchema>;

/**
 * `POST /cases/:caseId/resolve` (FR-30, System Design §4.5): the revision and the impact the
 * handler saw, one outcome per objection of the case, and a nonblank reason. Whether the outcomes
 * cover exactly the case's objections is checked by the server under the locks.
 */
export const resolveCaseRequestSchema = z.strictObject({
  operationId: operationIdSchema,
  caseRevision: z.number().int().nonnegative(),
  outcomes: z.array(chosenOutcomeSchema),
  reason: limitedText(TEXT_LIMITS.decisionReason).min(1),
  confirmedImpact: resolutionImpactSchema,
});
export type ResolveCaseRequest = z.output<typeof resolveCaseRequestSchema>;
