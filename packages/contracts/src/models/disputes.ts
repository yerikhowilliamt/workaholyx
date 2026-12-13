import { z } from 'zod';
import { disputeEvidenceItemSchema } from '../dto/disputes.js';
import { cardChangeTypeSchema } from './cards.js';
import { cardPersonSchema, disputeOriginSchema } from './boards.js';

const timestampSchema = z.iso.datetime({ precision: 3 });

/** ERD §2.8 DisputeCaseStatus. */
export const disputeCaseStatusSchema = z.enum(['OPEN', 'CLOSED']);
export type DisputeCaseStatus = z.output<typeof disputeCaseStatusSchema>;

/** ERD §2.8 ObjectionKind. */
export const objectionKindSchema = z.enum(['CONFLICT_PROPOSAL', 'MANUAL_OBJECTION']);
export type ObjectionKind = z.output<typeof objectionKindSchema>;

/** ERD §2.8 ObjectionStatus. */
export const objectionStatusSchema = z.enum(['ACCEPTED', 'RESOLVED']);
export type ObjectionStatus = z.output<typeof objectionStatusSchema>;

/** ERD §2.8 HandlerEventType and HandlerReleaseReason. */
export const handlerEventTypeSchema = z.enum(['CLAIMED', 'TRANSFERRED', 'RELEASED']);
export const handlerReleaseReasonSchema = z.enum([
  'HANDLER_LEFT',
  'HANDLER_REMOVED',
  'HANDLER_DEACTIVATED',
]);

/** ERD §2.8 ChangeFinality: where a challenged change stands. */
export const changeFinalitySchema = z.enum([
  'OPEN',
  'UNDER_CASE',
  'FINAL',
  'RESOLVED',
  'SUPERSEDED',
  'NOT_APPLICABLE',
]);

/** The change an objection challenges. */
export const challengedChangeSchema = z.strictObject({
  id: z.uuid(),
  changeType: cardChangeTypeSchema,
  actor: cardPersonSchema,
  persistedAt: timestampSchema,
  disputeClosesAt: timestampSchema.nullable(),
  finality: changeFinalitySchema,
});

/**
 * One accepted objection of a case. `reason`, `expectedOutcome` and `proposedCommand` are text a
 * participant wrote, neither validated nor trusted: a client shows them as text and a decision never
 * runs `proposedCommand` as it stands. A manual objection has the two texts, a conflict proposal the
 * command (its `command` names the type, the rest is the body that was sent). The signed context
 * of a proposal is not shown.
 */
export const caseObjectionSchema = z.strictObject({
  id: z.uuid(),
  kind: objectionKindSchema,
  targetChange: challengedChangeSchema,
  submittedBy: cardPersonSchema,
  registeredAt: timestampSchema,
  reason: z.string().nullable(),
  expectedOutcome: z.string().nullable(),
  proposedCommand: z.looseObject({ command: z.string() }).nullable(),
  status: objectionStatusSchema,
  evidence: z.array(disputeEvidenceItemSchema),
});
export type CaseObjection = z.output<typeof caseObjectionSchema>;

/** One claim, transfer or release of the case's handler, in the order it happened (FR-37). */
export const handlerEventSchema = z.strictObject({
  id: z.uuid(),
  eventType: handlerEventTypeSchema,
  from: cardPersonSchema.nullable(),
  to: cardPersonSchema.nullable(),
  /** Null for a release that the system made when the handler left, was removed or deactivated. */
  actor: cardPersonSchema.nullable(),
  releaseReason: handlerReleaseReasonSchema.nullable(),
  occurredAt: timestampSchema,
});
export type HandlerEvent = z.output<typeof handlerEventSchema>;

/**
 * `GET /cases/:caseId` (FR-37): the case, its objections in registration order and its handler
 * events, for every reader of the card. `handler` is null until an owner claims the case and after
 * a release. `caseRevision` is what a decision's preview later has to match.
 */
export const disputeCaseSchema = z.strictObject({
  id: z.uuid(),
  cardId: z.uuid(),
  origin: disputeOriginSchema,
  status: disputeCaseStatusSchema,
  handler: cardPersonSchema.nullable(),
  caseRevision: z.number().int().nonnegative(),
  closedAt: timestampSchema.nullable(),
  createdAt: timestampSchema,
  objections: z.array(caseObjectionSchema),
  handlerEvents: z.array(handlerEventSchema),
});
export type DisputeCase = z.output<typeof disputeCaseSchema>;

/** What a claim and a transfer answer, the first time and for a duplicate alike. */
export const caseHandlerResultSchema = z.strictObject({
  caseId: z.uuid(),
  cardId: z.uuid(),
  handlerUserId: z.uuid(),
  caseRevision: z.number().int().nonnegative(),
});
export type CaseHandlerResult = z.output<typeof caseHandlerResultSchema>;
