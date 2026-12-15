import { Injectable } from '@nestjs/common';
import {
  caseHandlerResultSchema,
  type CaseHandlerResult,
  type ClaimCaseRequest,
  type DisputeCase,
  type DisputeEvidenceItem,
  type TransferCaseRequest,
} from '@workaholyx/contracts';
import { PrismaService } from '../../common/database/prisma.service';
import type { TransactionContext } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { CardCommandsService, refusalOf } from '../cards/card-commands.service';
import { type CardScope, effectiveMembers, findCardScope } from '../cards/card-policy';
import { executeOnce, type Intent, payloadHash } from '../operations/receipts';
import { requireNotBeingDeleted } from './case-intake';
import {
  clockAfterLocks,
  type PolicyDb,
  requireWorkspaceMember,
  requireWorkspaceOwner,
  type WorkspaceRef,
} from '../organizations/access';
import { cardSignal } from '../realtime/realtime-publisher';
import { inReadOnlySnapshot } from '../workspaces/board-summary.service';

// The case: its read and the handler's claim and transfer (FR-37, System Design §4.5, §4.8.3). A
// claim or a transfer runs the order of card-commands.service.ts with the chain of "Claim,
// transfer, handler release": organization, workspace and board FOR SHARE (a handler change is not
// summary-visible, so it never waits for the board's writers), the card FOR UPDATE (the coordination
// gate of the card's objections and closure) and the case row FOR UPDATE. The read rule answers
// first, as for the card (404 or 403, nothing stored); every other refusal is stored as REJECTED.

interface Person {
  readonly id: string;
  readonly name: string;
}
const person = (id: string | null, name: string | null): Person | null =>
  id === null || name === null ? null : { id, name };

interface CaseRow {
  readonly id: string;
  readonly cardId: string;
  readonly origin: DisputeCase['origin'];
  readonly status: DisputeCase['status'];
  readonly caseRevision: number;
  readonly closedAt: Date | null;
  readonly createdAt: Date;
  readonly workspace: WorkspaceRef;
  readonly handlerId: string | null;
  readonly handlerName: string | null;
}

interface ObjectionRow {
  readonly id: string;
  readonly kind: DisputeCase['objections'][number]['kind'];
  readonly registeredAt: Date;
  readonly reason: string | null;
  readonly expectedOutcome: string | null;
  readonly proposedCommand: { command: string } | null;
  readonly status: DisputeCase['objections'][number]['status'];
  readonly submitterId: string;
  readonly submitterName: string;
  readonly targetId: string;
  readonly targetType: DisputeCase['objections'][number]['targetChange']['changeType'];
  readonly targetActorId: string;
  readonly targetActorName: string;
  readonly targetPersistedAt: Date;
  readonly targetClosesAt: Date | null;
  readonly targetFinality: DisputeCase['objections'][number]['targetChange']['finality'];
  readonly evidence: DisputeEvidenceItem[];
}

interface EventRow {
  readonly id: string;
  readonly eventType: DisputeCase['handlerEvents'][number]['eventType'];
  readonly releaseReason: DisputeCase['handlerEvents'][number]['releaseReason'];
  readonly occurredAt: Date;
  readonly fromId: string | null;
  readonly fromName: string | null;
  readonly toId: string | null;
  readonly toName: string | null;
  readonly actorId: string | null;
  readonly actorName: string | null;
}

interface DecisionRow {
  readonly id: string;
  readonly reason: string;
  readonly confirmedCaseRevision: number;
  readonly createdAt: Date;
  readonly deciderId: string;
  readonly deciderName: string;
}

interface OutcomeRow {
  readonly objectionId: string;
  readonly outcome: NonNullable<DisputeCase['decision']>['outcomes'][number]['outcome'];
  readonly resultingChangeId: string | null;
}

/** The case's state under its locks. */
interface LockedCase {
  readonly status: 'OPEN' | 'CLOSED';
  readonly handlerUserId: string | null;
}

/** The card of a case, unlocked, only to learn which rows to lock; 404 when the case is unknown. */
export async function findCaseScope(db: PolicyDb, caseId: string): Promise<CardScope> {
  const [row] = await db.$queryRaw<{ cardId: string }[]>`
    SELECT card_id AS "cardId" FROM dispute_cases WHERE id = ${caseId}::uuid`;
  if (row === undefined) throw new ApiException('NOT_FOUND');
  return findCardScope(db, row.cardId);
}

@Injectable()
export class CasesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly commands: CardCommandsService,
  ) {}

  /**
   * The case for a reader of its card's workspace (FR-10, FR-37: other owners may inspect), in one
   * snapshot with no lock: the case, its objections in registration order with the challenged
   * change, the submitter and the evidence, the handler events and, once it is closed, the
   * decision with the outcome of each objection. 404 for an unknown case, and
   * for a caller who cannot read the workspace the answers of requireWorkspaceMember. The texts of
   * an objection are caller input: they are returned as stored and never logged.
   */
  read(userId: string, caseId: string): Promise<DisputeCase> {
    return inReadOnlySnapshot(this.prisma, async (tx) => {
      const [row] = await tx.$queryRaw<CaseRow[]>`
        SELECT d.id, d.card_id AS "cardId", d.origin::text AS origin, d.status::text AS status,
               d.case_revision::integer AS "caseRevision", d.closed_at AS "closedAt",
               d.created_at AS "createdAt",
               jsonb_build_object('id', w.id, 'organizationId', w.organization_id,
                                  'name', w.name, 'status', w.status) AS workspace,
               h.id AS "handlerId", h.name AS "handlerName"
          FROM dispute_cases d
          JOIN cards c ON c.id = d.card_id
          JOIN workspaces w ON w.id = c.workspace_id
          LEFT JOIN users h ON h.id = d.handler_user_id
         WHERE d.id = ${caseId}::uuid`;
      if (row === undefined) throw new ApiException('NOT_FOUND');
      await requireWorkspaceMember(tx, row.workspace, userId);
      const objections = await tx.$queryRaw<ObjectionRow[]>`
        SELECT o.id, o.kind::text AS kind, o.registered_at AS "registeredAt", o.reason,
               o.expected_outcome AS "expectedOutcome", o.proposed_command AS "proposedCommand",
               o.status::text AS status, s.id AS "submitterId", s.name AS "submitterName",
               t.id AS "targetId", t.change_type::text AS "targetType",
               ta.id AS "targetActorId", ta.name AS "targetActorName",
               t.persisted_at AS "targetPersistedAt", t.dispute_closes_at AS "targetClosesAt",
               t.finality::text AS "targetFinality",
               COALESCE((SELECT jsonb_agg(
                           CASE WHEN e.comment_version_id IS NOT NULL
                                  THEN jsonb_build_object('commentVersionId', e.comment_version_id)
                                WHEN e.attachment_id IS NOT NULL
                                  THEN jsonb_build_object('attachmentId', e.attachment_id)
                                ELSE jsonb_build_object('cardChangeId', e.card_change_id) END
                           ORDER BY e.created_at, e.id)
                          FROM dispute_evidence e WHERE e.objection_id = o.id),
                        '[]'::jsonb) AS evidence
          FROM dispute_objections o
          JOIN users s ON s.id = o.submitted_by_user_id
          JOIN card_changes t ON t.id = o.target_change_id
          JOIN users ta ON ta.id = t.actor_user_id
         WHERE o.case_id = ${caseId}::uuid
         ORDER BY o.registered_at, o.id`;
      const events = await tx.$queryRaw<EventRow[]>`
        SELECT e.id, e.event_type::text AS "eventType", e.release_reason::text AS "releaseReason",
               e.occurred_at AS "occurredAt", f.id AS "fromId", f.name AS "fromName",
               t.id AS "toId", t.name AS "toName", a.id AS "actorId", a.name AS "actorName"
          FROM dispute_handler_events e
          LEFT JOIN users f ON f.id = e.from_user_id
          LEFT JOIN users t ON t.id = e.to_user_id
          LEFT JOIN users a ON a.id = e.actor_user_id
         WHERE e.case_id = ${caseId}::uuid
         ORDER BY e.occurred_at, e.id`;
      const [decision] = await tx.$queryRaw<DecisionRow[]>`
        SELECT dd.id, dd.reason, dd.confirmed_case_revision::integer AS "confirmedCaseRevision",
               dd.created_at AS "createdAt", u.id AS "deciderId", u.name AS "deciderName"
          FROM dispute_decisions dd JOIN users u ON u.id = dd.decided_by_user_id
         WHERE dd.case_id = ${caseId}::uuid`;
      const outcomes =
        decision === undefined
          ? []
          : await tx.$queryRaw<OutcomeRow[]>`
              SELECT oo.objection_id AS "objectionId", oo.outcome::text AS outcome,
                     oo.resulting_change_id AS "resultingChangeId"
                FROM dispute_objection_outcomes oo JOIN dispute_objections o ON o.id = oo.objection_id
               WHERE oo.decision_id = ${decision.id}::uuid ORDER BY o.registered_at, o.id`;
      return {
        id: row.id,
        cardId: row.cardId,
        origin: row.origin,
        status: row.status,
        handler: person(row.handlerId, row.handlerName),
        caseRevision: row.caseRevision,
        closedAt: row.closedAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
        objections: objections.map((o) => ({
          id: o.id,
          kind: o.kind,
          targetChange: {
            id: o.targetId,
            changeType: o.targetType,
            actor: { id: o.targetActorId, name: o.targetActorName },
            persistedAt: o.targetPersistedAt.toISOString(),
            disputeClosesAt: o.targetClosesAt?.toISOString() ?? null,
            finality: o.targetFinality,
          },
          submittedBy: { id: o.submitterId, name: o.submitterName },
          registeredAt: o.registeredAt.toISOString(),
          reason: o.reason,
          expectedOutcome: o.expectedOutcome,
          proposedCommand: o.proposedCommand,
          status: o.status,
          evidence: o.evidence,
        })),
        handlerEvents: events.map((e) => ({
          id: e.id,
          eventType: e.eventType,
          from: person(e.fromId, e.fromName),
          to: person(e.toId, e.toName),
          actor: person(e.actorId, e.actorName),
          releaseReason: e.releaseReason,
          occurredAt: e.occurredAt.toISOString(),
        })),
        decision:
          decision === undefined
            ? null
            : {
                id: decision.id,
                decidedBy: { id: decision.deciderId, name: decision.deciderName },
                reason: decision.reason,
                confirmedCaseRevision: decision.confirmedCaseRevision,
                createdAt: decision.createdAt.toISOString(),
                outcomes,
              },
      };
    });
  }

  /**
   * An active Workspace Owner of the card's workspace becomes the handler of an open case nobody
   * handles (FR-37). Two claims at once: the card lock queues them, the second finds the handler
   * and answers 409 CASE_ALREADY_CLAIMED (the handler's own repeat included); a closed case
   * answers 409 CASE_CLOSED. Advances `caseRevision` and records a `CLAIMED` event; the board
   * revision is unchanged.
   */
  claim(userId: string, caseId: string, input: ClaimCaseRequest): Promise<CaseHandlerResult> {
    return this.handlerCommand('case.claim', userId, caseId, input, (found) => {
      if (found.handlerUserId !== null) throw new ApiException('CASE_ALREADY_CLAIMED');
    });
  }

  /**
   * The current handler hands the case to another active Workspace Owner (FR-37): only the
   * handler (403 NOT_CASE_HANDLER for any other owner, and while nobody handles it), and only to
   * an effective owner of the workspace who is not themselves (409 TRANSFER_TARGET_INVALID on
   * `body.toUserId`). Records a `TRANSFERRED` event and advances `caseRevision`.
   */
  transfer(userId: string, caseId: string, input: TransferCaseRequest): Promise<CaseHandlerResult> {
    return this.handlerCommand(
      'case.transfer',
      userId,
      caseId,
      input,
      async (found, context, workspace) => {
        if (found.handlerUserId !== userId) throw new ApiException('NOT_CASE_HANDLER');
        const target = (await effectiveMembers(context.tx, workspace.id)).get(input.toUserId);
        if (target?.role !== 'OWNER' || input.toUserId === userId) {
          throw new ApiException('TRANSFER_TARGET_INVALID', 'body.toUserId');
        }
      },
      input.toUserId,
    );
  }

  /**
   * The shared run of a claim and a transfer: the chain above, the read rule, then in the receipt
   * the owner's authority, the closed case, `check`, and the write of the new handler. `toUserId`
   * is absent for a claim, which makes the caller the handler.
   */
  private handlerCommand(
    command: 'case.claim' | 'case.transfer',
    userId: string,
    caseId: string,
    input: ClaimCaseRequest | TransferCaseRequest,
    check: (
      found: LockedCase,
      context: TransactionContext,
      workspace: WorkspaceRef,
    ) => Promise<void> | void,
    toUserId?: string,
  ): Promise<CaseHandlerResult> {
    return this.commands.runWith(
      command,
      userId,
      { operationId: input.operationId },
      async (context) => {
        const { tx, lockRows } = context;
        const scope = await findCaseScope(tx, caseId);
        await lockRows('organization', 'organizations', [scope.workspace.organizationId], 'SHARE');
        await lockRows('workspace', 'workspaces', [scope.workspace.id], 'SHARE');
        await lockRows('board', 'boards', [scope.boardId], 'SHARE');
        await lockRows('card', 'cards', [scope.cardId], 'UPDATE');
        await lockRows('entity', 'dispute_cases', [caseId], 'UPDATE');
        const [found] = await tx.$queryRaw<LockedCase[]>`
          SELECT status::text AS status, handler_user_id AS "handlerUserId"
            FROM dispute_cases WHERE id = ${caseId}::uuid`;
        if (found === undefined) throw new ApiException('NOT_FOUND');
        await requireWorkspaceMember(tx, scope.workspace, userId);

        const intent: Intent = {
          operationId: input.operationId,
          actorUserId: userId,
          commandType: command,
          payloadHash: payloadHash(command, { caseId }, input),
          targetType: 'case',
          targetId: caseId,
          cardId: scope.cardId,
        };
        return executeOnce(tx, intent, async () => {
          const refusal = await refusalOf(async () => {
            await requireWorkspaceOwner(tx, scope.workspace, userId);
            await requireNotBeingDeleted(tx, scope.cardId);
            if (found.status !== 'OPEN') throw new ApiException('CASE_CLOSED');
            await check(found, context, scope.workspace);
          });
          if (refusal !== null) return refusal;

          const handlerUserId = toUserId ?? userId;
          const at = await clockAfterLocks(tx);
          // The lock makes the condition certain; it stays as the claim's own statement of the rule.
          const [updated] = await tx.$queryRaw<{ caseRevision: number }[]>`
            UPDATE dispute_cases
               SET handler_user_id = ${handlerUserId}::uuid, case_revision = case_revision + 1
             WHERE id = ${caseId}::uuid AND status = 'OPEN'
               AND handler_user_id IS NOT DISTINCT FROM ${found.handlerUserId}::uuid
            RETURNING case_revision::integer AS "caseRevision"`;
          if (updated === undefined) throw new Error('The locked case changed under its lock.');
          await tx.$executeRaw`
            INSERT INTO dispute_handler_events (id, case_id, event_type, from_user_id, to_user_id,
                                                actor_user_id, occurred_at, created_at)
            VALUES (${uuidv7()}::uuid, ${caseId}::uuid,
                    ${command === 'case.claim' ? 'CLAIMED' : 'TRANSFERRED'}::handler_event_type,
                    ${command === 'case.claim' ? null : userId}::uuid, ${handlerUserId}::uuid,
                    ${userId}::uuid, ${at}, ${at})`;
          this.commands.signalAfterCommit(context, [cardSignal(scope.cardId)]);
          return {
            status: 'APPLIED',
            resultRef: {
              caseId,
              cardId: scope.cardId,
              handlerUserId,
              caseRevision: updated.caseRevision,
            },
          };
        });
      },
      caseHandlerResultSchema,
    );
  }
}
