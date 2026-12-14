import { isDeepStrictEqual } from 'node:util';
import { Injectable } from '@nestjs/common';
import {
  type CasePreview,
  type CaseResolutionResult,
  caseResolutionResultSchema,
  type PreviewCaseRequest,
  type ResolveCaseRequest,
} from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { CardCommandsService, refusalOf } from '../cards/card-commands.service';
import { lockCard } from '../cards/card-policy';
import { cleanRetainedFileJob, enqueueJob, finalizeAfterCaseJob } from '../jobs/job-queue';
import { recordNotifications } from '../notifications/notification-writer';
import { executeOnce, type Intent, payloadHash } from '../operations/receipts';
import {
  clockAfterLocks,
  type PolicyDb,
  requireWorkspaceMember,
  requireWorkspaceOwner,
  type WorkspaceRef,
} from '../organizations/access';
import { boardSignals, notifiedSignals } from '../realtime/realtime-publisher';
import { inReadOnlySnapshot } from '../workspaces/board-summary.service';
import { requireNotBeingDeleted } from './case-intake';
import { findCaseScope } from './cases.service';
import { applyRevert, type PlanContext } from './resolution-effects';
import {
  allowedOutcomes,
  type CaseObjectionRef,
  chosenOutcomes,
  planDecision,
  type PlannedDecision,
} from './resolution-impact';

// The owner's decision on a case (FR-30, System Design §4.4, §4.5): a preview that writes nothing,
// then a confirmation that closes the case. The preview is one READ ONLY snapshot with no lock
// and no receipt, so a handler reading the impact and writing a reason holds nothing. The
// confirmation takes the chain of System Design §4.8.3 "Objection registration, case closure"
// (board and card FOR UPDATE, then the case row), so it waits for a registration in flight and
// judges the case as that registration left it: an objection that committed first advanced
// `caseRevision`, and the confirmation answers PREVIEW_STALE instead of closing behind it. Only
// PRESERVE_SAVED can be applied; the other two outcomes are offered and refused until a decision
// may change the card.

interface CaseState {
  readonly status: 'OPEN' | 'CLOSED';
  readonly handlerUserId: string | null;
  readonly caseRevision: number;
}

/** The case's objections in registration order, the order of every impact. */
async function objectionsOf(db: PolicyDb, caseId: string): Promise<CaseObjectionRef[]> {
  return db.$queryRaw<CaseObjectionRef[]>`
    SELECT o.id, o.kind::text AS kind, o.target_change_id AS "targetChangeId",
           t.change_type::text AS "targetType", o.submitted_by_user_id AS "submittedByUserId",
           o.proposed_command AS "proposedCommand"
      FROM dispute_objections o JOIN card_changes t ON t.id = o.target_change_id
     WHERE o.case_id = ${caseId}::uuid ORDER BY o.registered_at, o.id`;
}

/**
 * Everyone a decision tells (FR-25 "Affected participants receive the outcome"): each
 * objection's submitter, the actor of each challenged change, and the card's assignee and
 * reviewer after the decision. The writer leaves the decider out.
 */
async function participantsOf(db: PolicyDb, caseId: string, cardId: string): Promise<string[]> {
  const rows = await db.$queryRaw<{ userId: string }[]>`
    SELECT o.submitted_by_user_id AS "userId" FROM dispute_objections o WHERE o.case_id = ${caseId}::uuid
    UNION
    SELECT t.actor_user_id FROM dispute_objections o
      JOIN card_changes t ON t.id = o.target_change_id WHERE o.case_id = ${caseId}::uuid
    UNION
    SELECT c.assignee_user_id FROM cards c WHERE c.id = ${cardId}::uuid
    UNION
    SELECT c.reviewer_user_id FROM cards c WHERE c.id = ${cardId}::uuid AND c.reviewer_user_id IS NOT NULL`;
  return rows.map((row) => row.userId);
}

@Injectable()
export class ResolutionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly commands: CardCommandsService,
    private readonly config: AppConfig,
  ) {}

  /**
   * What the case's handler may choose for each objection, and the impact of the outcomes chosen
   * so far (possibly none), in one snapshot that writes nothing and stores no receipt. Only the
   * case's handler: 404 or 403 by the read rule first, 403 FORBIDDEN for a member who is no
   * Workspace Owner, 409 CASE_CLOSED, then 403 NOT_CASE_HANDLER for any other owner and while
   * nobody handles the case. 400 VALIDATION_ERROR or 409 RESOLUTION_NOT_APPLICABLE (field
   * `body.outcomes`) for an outcome that does not fit, as for the confirmation.
   */
  preview(userId: string, caseId: string, input: PreviewCaseRequest): Promise<CasePreview> {
    return inReadOnlySnapshot(this.prisma, async (tx) => {
      const [row] = await tx.$queryRaw<
        (CaseState & {
          cardId: string;
          workspace: WorkspaceRef;
          cardVersion: number;
          reviewRequired: boolean;
        })[]
      >`
        SELECT d.status::text AS status, d.handler_user_id AS "handlerUserId",
               d.case_revision::integer AS "caseRevision", d.card_id AS "cardId",
               c.version::integer AS "cardVersion", w.review_required AS "reviewRequired",
               jsonb_build_object('id', w.id, 'organizationId', w.organization_id,
                                  'name', w.name, 'status', w.status) AS workspace
          FROM dispute_cases d
          JOIN cards c ON c.id = d.card_id
          JOIN workspaces w ON w.id = c.workspace_id
         WHERE d.id = ${caseId}::uuid`;
      if (row === undefined) throw new ApiException('NOT_FOUND');
      await requireWorkspaceMember(tx, row.workspace, userId);
      await requireWorkspaceOwner(tx, row.workspace, userId);
      if (row.status !== 'OPEN') throw new ApiException('CASE_CLOSED');
      if (row.handlerUserId !== userId) throw new ApiException('NOT_CASE_HANDLER');

      const objections = await objectionsOf(tx, caseId);
      const outcomes = chosenOutcomes(objections, input.outcomes, false);
      const { impact } = await planDecision(
        tx,
        {
          cardId: row.cardId,
          workspaceId: row.workspace.id,
          reviewRequired: row.reviewRequired,
          maxActiveFiles: this.config.values.attachments.maxActiveFilesPerCard,
        },
        objections,
        outcomes,
      );
      return {
        caseId,
        cardId: row.cardId,
        caseRevision: row.caseRevision,
        cardVersion: row.cardVersion,
        objections: objections.map((objection) => ({
          objectionId: objection.id,
          allowedOutcomes: allowedOutcomes(objection),
        })),
        impact,
      };
    });
  }

  /**
   * Closes the case with the handler's decision (FR-30): the caller is the handler and an active
   * Workspace Owner, `caseRevision` and `confirmedImpact` are those of a preview that is still
   * current (409 PREVIEW_STALE), every objection has exactly one outcome and a nonblank reason is
   * given. It writes the decision and an outcome per objection, settles each challenged change
   * that stands as `RESOLVED`, closes the objections and the case, and advances the board
   * revision. A challenged change that a decision corrects (GRANT_CORRECTION) or whose competing
   * proposal it selects (SELECT_PROPOSAL, which runs the proposal on the result of the revert) is
   * reverted by one RESOLUTION_APPLIED change and, with the later changes it replaces, becomes
   * `SUPERSEDED`; each
   * such change advances the card's version, and nothing else does. `caseRevision` stays: the
   * decision records the revision it confirmed, which must equal it at commit
   * (ERD §2.5). Then it queues the cleanup of every removed file whose removal is settled, and the
   * finalizer of a pending deletion request whose change is settled, which the open case had held
   * back; tells the participants `DISPUTE_RESOLVED`; and signals after COMMIT.
   */
  resolve(
    userId: string,
    caseId: string,
    input: ResolveCaseRequest,
  ): Promise<CaseResolutionResult> {
    return this.commands.runWith(
      'case.resolve',
      userId,
      { operationId: input.operationId },
      async (context) => {
        const { tx, lockRows } = context;
        const scope = await findCaseScope(tx, caseId);
        const card = await lockCard(context, scope);
        await lockRows('entity', 'dispute_cases', [caseId], 'UPDATE');
        const [found] = await tx.$queryRaw<CaseState[]>`
          SELECT status::text AS status, handler_user_id AS "handlerUserId",
                 case_revision::integer AS "caseRevision"
            FROM dispute_cases WHERE id = ${caseId}::uuid`;
        if (found === undefined) throw new ApiException('NOT_FOUND');
        await requireWorkspaceMember(tx, scope.workspace, userId);

        const intent: Intent = {
          operationId: input.operationId,
          actorUserId: userId,
          commandType: 'case.resolve',
          payloadHash: payloadHash('case.resolve', { caseId }, input),
          targetType: 'case',
          targetId: caseId,
          cardId: scope.cardId,
        };
        return executeOnce(tx, intent, async () => {
          const checked: { objections: CaseObjectionRef[]; planned: PlannedDecision | null } = {
            objections: [],
            planned: null,
          };
          const refusal = await refusalOf(async () => {
            await requireWorkspaceOwner(tx, scope.workspace, userId);
            if (card.workspaceStatus !== 'ACTIVE') throw new ApiException('WORKSPACE_NOT_ACTIVE');
            if (card.boardStatus !== 'ACTIVE') throw new ApiException('BOARD_ARCHIVED');
            await requireNotBeingDeleted(tx, scope.cardId);
            if (found.status !== 'OPEN') throw new ApiException('CASE_CLOSED');
            if (found.handlerUserId !== userId) throw new ApiException('NOT_CASE_HANDLER');
            // Before the outcomes: an objection that joined after the preview is a stale
            // preview (V-06), not a decision that misses an objection.
            if (found.caseRevision !== input.caseRevision) throw new ApiException('PREVIEW_STALE');
            checked.objections = await objectionsOf(tx, caseId);
            const outcomes = chosenOutcomes(checked.objections, input.outcomes, true);
            checked.planned = await planDecision(
              tx,
              {
                cardId: scope.cardId,
                workspaceId: scope.workspace.id,
                reviewRequired: card.reviewRequired,
                maxActiveFiles: this.config.values.attachments.maxActiveFilesPerCard,
              } satisfies PlanContext,
              checked.objections,
              outcomes,
            );
            if (!isDeepStrictEqual(checked.planned.impact, input.confirmedImpact)) {
              throw new ApiException('PREVIEW_STALE');
            }
          });
          if (refusal !== null) return refusal;

          const planned = checked.planned;
          if (planned === null) throw new Error('A checked decision has no plan.');
          const at = await clockAfterLocks(tx);
          const decisionId = uuidv7();
          await tx.$executeRaw`
            INSERT INTO dispute_decisions (id, case_id, decided_by_user_id, reason,
                                           confirmed_case_revision, confirmed_impact, created_at)
            VALUES (${decisionId}::uuid, ${caseId}::uuid, ${userId}::uuid, ${input.reason},
                    ${found.caseRevision}, ${JSON.stringify(planned.impact)}::jsonb, ${at})`;
          // One RESOLUTION_APPLIED change per challenged change that is corrected, oldest first.
          let version = card.version;
          const resulting = new Map<string, string>();
          for (const group of planned.applying) {
            if (group.plan === null) continue;
            const applied = await applyRevert(tx, group.plan, {
              cardId: scope.cardId,
              boardId: scope.boardId,
              actorUserId: userId,
              decisionId,
              version,
              at,
            });
            version = applied.version;
            for (const objectionId of group.objectionIds) {
              resulting.set(objectionId, applied.changeId);
            }
          }
          for (const { objectionId, outcome } of input.outcomes) {
            await tx.$executeRaw`
              INSERT INTO dispute_objection_outcomes (objection_id, decision_id, outcome,
                                                      resulting_change_id, created_at)
              VALUES (${objectionId}::uuid, ${decisionId}::uuid, ${outcome}::objection_outcome,
                      ${resulting.get(objectionId) ?? null}::uuid, ${at})`;
          }
          // What a correction replaced is not settled here: only the changes that still stand.
          await tx.$executeRaw`
            UPDATE card_changes SET finality = 'RESOLVED', finalized_at = ${at}
             WHERE id = ANY(${checked.objections.map((o) => o.targetChangeId)}::uuid[])
               AND finality IN ('OPEN', 'UNDER_CASE')`;
          await tx.$executeRaw`
            UPDATE dispute_objections SET status = 'RESOLVED' WHERE case_id = ${caseId}::uuid`;
          await tx.$executeRaw`
            UPDATE dispute_cases SET status = 'CLOSED', closed_at = ${at} WHERE id = ${caseId}::uuid`;
          await tx.$executeRaw`
            UPDATE boards SET board_revision = board_revision + 1 WHERE id = ${scope.boardId}::uuid`;

          // The case is closed in this transaction, so the cleanup and the finalizer that an open
          // case held back (finalizer, System Design §5.4.3) are due now.
          const files = await tx.$queryRaw<{ id: string }[]>`
            SELECT a.id FROM attachments a JOIN card_changes ch ON ch.id = a.removed_change_id
             WHERE a.card_id = ${scope.cardId}::uuid AND a.state = 'REMOVED'
               AND ch.finality IN ('FINAL', 'RESOLVED', 'NOT_APPLICABLE')`;
          for (const file of files)
            await enqueueJob(tx, cleanRetainedFileJob(file.id, scope.cardId));
          const requests = await tx.$queryRaw<{ changeId: string }[]>`
            SELECT r.change_id AS "changeId" FROM card_deletion_requests r
              JOIN card_changes ch ON ch.id = r.change_id
             WHERE r.card_id = ${scope.cardId}::uuid AND r.status = 'PENDING'
               AND ch.finality IN ('FINAL', 'RESOLVED')`;
          for (const request of requests) {
            await enqueueJob(tx, finalizeAfterCaseJob(request.changeId, scope.cardId, caseId));
          }

          const told = await recordNotifications(tx, {
            eventType: 'DISPUTE_RESOLVED',
            cardId: scope.cardId,
            cardChangeId: null,
            actorUserId: userId,
            disputeCaseId: caseId,
            dedupeSource: caseId,
            recipientUserIds: await participantsOf(tx, caseId, scope.cardId),
            at,
          });
          this.commands.signalAfterCommit(context, [
            ...(await boardSignals(tx, scope.boardId, scope.cardId)),
            ...(await notifiedSignals(tx, scope.workspace, told)),
          ]);
          return {
            status: 'APPLIED',
            resultRef: { caseId, decisionId, cardId: scope.cardId, version },
          };
        });
      },
      caseResolutionResultSchema,
    );
  }
}
