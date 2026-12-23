import { z } from 'zod';
import { assignmentRoleSchema, cardPrioritySchema } from '../models/boards.js';
import { limitedText, TEXT_LIMITS } from '../text.js';
import { contextRefSchema, operationIdSchema } from './operations.js';
import { idParamSchema, pageQuerySchema } from './organizations.js';

/**
 * The page size of `GET /cards/:cardId/changes`. Each change carries the text before and after
 * an edit, so a page of 100 measured 6 to 12 MB at the largest text sizes; 25 keeps a page near
 * 3 MB. Every other list keeps `PAGE_LIMIT`.
 */
export const HISTORY_PAGE_LIMIT = Object.freeze({ default: 25, max: 25 } as const);

/** `pageQuerySchema` with the history's own `limit`: 1 to `HISTORY_PAGE_LIMIT.max`, default the same. */
export const historyPageQuerySchema = pageQuerySchema.extend({
  limit: z
    .string()
    .regex(/^[0-9]{1,4}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(HISTORY_PAGE_LIMIT.max))
    .default(HISTORY_PAGE_LIMIT.default),
});

// The column allows null; blank text says nothing, so it is stored null.
const cardDescriptionSchema = limitedText(TEXT_LIMITS.cardDescription).transform((text) =>
  text === '' ? null : text,
);

// PostgreSQL reads the year as written and refuses 0000, refuses an offset beyond ±15:59, and
// rounds to microseconds, which can carry a long fraction past 9999; an answer writes milliseconds
// and a four-digit UTC year. So: no year 0000 in the text, at most three fraction digits, an
// offset within ±15:59 and a UTC year from 0001 to 9999.
const dueAtSchema = z.iso.datetime({ offset: true }).refine((text) => {
  const offsetHours = Number(/[+-](\d{2}):\d{2}$/.exec(text)?.[1] ?? 0);
  const year = new Date(text).getUTCFullYear();
  return (
    !text.startsWith('0000') &&
    !/\.\d{4}/.test(text) &&
    offsetHours <= 15 &&
    year >= 1 &&
    year <= 9999
  );
}, 'Not an instant that can be stored');

/**
 * `POST /boards/:boardId/cards` (FR-14). `dueAt` is an instant with an explicit offset; the
 * client converts a local deadline in the workspace timezone before sending it. A reviewer is
 * required exactly when the workspace requires review, which the server decides under its locks.
 */
export const createCardRequestSchema = z.strictObject({
  operationId: operationIdSchema,
  title: limitedText(TEXT_LIMITS.cardTitle).min(1),
  description: cardDescriptionSchema.optional(),
  // Lower-cased like a path ID, so the stored rows and the assignment rules compare the same form.
  assigneeUserId: idParamSchema,
  reviewerUserId: idParamSchema.optional(),
  dueAt: dueAtSchema.optional(),
  priority: cardPrioritySchema.optional(),
});
export type CreateCardRequest = z.output<typeof createCardRequestSchema>;

/** The card version the command is based on, from the detail or the summary it was read from. */
const expectedVersionSchema = z.number().int().nonnegative();

/**
 * `POST /cards/:cardId/start`, `/begin-review` and `/approve` (FR-16). Every card command after
 * creation names the version it was based on (System Design §4.8.2).
 */
export const cardTransitionRequestSchema = z.strictObject({
  operationId: operationIdSchema,
  expectedVersion: expectedVersionSchema,
  contextRef: contextRefSchema,
});
export type CardTransitionRequest = z.output<typeof cardTransitionRequestSchema>;

/** `POST /cards/:cardId/submit` and `/complete`: a nonblank work summary (FR-18). */
export const cardSubmissionRequestSchema = z.strictObject({
  ...cardTransitionRequestSchema.shape,
  workSummary: limitedText(TEXT_LIMITS.workSummary).min(1),
});
export type CardSubmissionRequest = z.output<typeof cardSubmissionRequestSchema>;

/** `POST /cards/:cardId/request-revision`: a nonblank revision reason (FR-19). */
export const cardRevisionRequestSchema = z.strictObject({
  ...cardTransitionRequestSchema.shape,
  reason: limitedText(TEXT_LIMITS.revisionReason).min(1),
});
export type CardRevisionRequest = z.output<typeof cardRevisionRequestSchema>;

/** `POST /cards/:cardId/cancel`: a nonblank cancellation reason (FR-32). */
export const cardCancelRequestSchema = z.strictObject({
  ...cardTransitionRequestSchema.shape,
  reason: limitedText(TEXT_LIMITS.cancellationReason).min(1),
});
export type CardCancelRequest = z.output<typeof cardCancelRequestSchema>;

/**
 * `POST /cards/:cardId/request-deletion` (FR-33): the status element's command shape; the
 * confirmation the UI asks for is its own.
 */
export const cardRequestDeletionRequestSchema = z.strictObject({
  ...cardTransitionRequestSchema.shape,
});
export type CardRequestDeletionRequest = z.output<typeof cardRequestDeletionRequestSchema>;

/**
 * `PATCH /cards/:cardId` (FR-15): at least one of the four fields. `description` and `dueAt` take
 * null to clear them; the title cannot be cleared. A field sent with its current value is not a
 * change, which only the server can tell.
 */
export const cardMetadataEditRequestSchema = z
  .strictObject({
    ...cardTransitionRequestSchema.shape,
    title: limitedText(TEXT_LIMITS.cardTitle).min(1).optional(),
    description: cardDescriptionSchema.nullable().optional(),
    dueAt: dueAtSchema.nullable().optional(),
    priority: cardPrioritySchema.optional(),
  })
  .refine(
    (body) =>
      body.title !== undefined ||
      body.description !== undefined ||
      body.dueAt !== undefined ||
      body.priority !== undefined,
    'At least one of title, description, dueAt and priority',
  );
export type CardMetadataEditRequest = z.output<typeof cardMetadataEditRequestSchema>;

/**
 * `POST /cards/:cardId/replace-assignment` (FR-20): the role whose invalid assignment is replaced
 * and the user who takes it, who may be the owner sending it. The reason is the server's.
 */
export const cardReplaceAssignmentRequestSchema = z.strictObject({
  ...cardTransitionRequestSchema.shape,
  role: assignmentRoleSchema,
  // Lower-cased like a path ID, as the creation's user IDs.
  newUserId: idParamSchema,
});
export type CardReplaceAssignmentRequest = z.output<typeof cardReplaceAssignmentRequestSchema>;

/**
 * `POST /cards/:cardId/move` (FR-39, System Design §6.2): the neighbors the client shows the card
 * between after the move, `null` at an end, and the board revision the order was read at. The
 * neighbors may be those of a filtered view, so they need not be adjacent in the full column. A
 * move never changes the card's status.
 */
export const cardMoveRequestSchema = z.strictObject({
  operationId: operationIdSchema,
  boardRevision: z.number().int().nonnegative(),
  previousCardId: idParamSchema.nullable(),
  nextCardId: idParamSchema.nullable(),
});
export type CardMoveRequest = z.output<typeof cardMoveRequestSchema>;
