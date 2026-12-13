import { Injectable } from '@nestjs/common';
import {
  type DisputeEvidenceItem,
  type DisputeRecordedResult,
  disputeRecordedResultSchema,
  type ManualDisputeRequest,
} from '@workaholyx/contracts';
import { ApiException } from '../../common/http/exception.filter';
import { type Recorded, recorded } from '../../common/http/envelope.interceptor';
import { CardCommandsService, refusalOf } from '../cards/card-commands.service';
import { findCardScope, lockCard, requireAssigned } from '../cards/card-policy';
import { executeOnce, type Intent, payloadHash } from '../operations/receipts';
import { type PolicyDb, requireWorkspaceMember } from '../organizations/access';
import { registerManualDispute, requireNotBeingDeleted } from './case-intake';

// A manual dispute (FR-36, System Design §4.4, §4.5), in the command order of
// card-commands.service.ts with the chain of a card write: organization and workspace FOR SHARE,
// board and card FOR UPDATE. The card lock is the coordination gate of System Design §4.4: the
// registration time is sampled after it, inside the receipt, so a duplicate keeps its first time
// and a rolled-back registration leaves nothing. Every refusal below is stored as REJECTED with
// its code (a stored refusal may name only `body.<field>`, so a bad evidence item names
// `body.evidence`, not its index).

/** The types of change a manual dispute cannot challenge (FR-36, AC-40; a resolution is decided). */
const NOT_DISPUTABLE: readonly string[] = [
  'COMMENT_EDITED',
  'COMMENT_DELETED',
  'RESOLUTION_APPLIED',
];

/** The finalities a change may be challenged in, as in `settleConflict`. */
const DISPUTABLE: readonly string[] = ['OPEN', 'UNDER_CASE'];

type EvidenceKind = 'commentVersionId' | 'attachmentId' | 'cardChangeId';

interface TargetRow {
  readonly changeType: string;
  readonly finality: string;
  /** Timely at the registration time: the anchor is unverified (counts as open), or before the close. */
  readonly windowOpen: boolean;
}

/**
 * The target change of the card, or the refusal it deserves: 404 for an unknown or foreign ID,
 * 409 DISPUTE_TARGET_INVALID for a comment change or a resolution, 409 STALE_FINAL when it is
 * settled or its window closed with a verified anchor at `registeredAt`.
 */
export async function requireDisputableTarget(
  db: PolicyDb,
  cardId: string,
  targetChangeId: string,
  registeredAt: string,
): Promise<void> {
  const [target] = await db.$queryRaw<TargetRow[]>`
    SELECT ch.change_type::text AS "changeType", ch.finality::text AS finality,
           COALESCE(NOT ch.anchor_verified OR ${registeredAt}::timestamptz < ch.dispute_closes_at,
                    false) AS "windowOpen"
      FROM card_changes ch
     WHERE ch.id = ${targetChangeId}::uuid AND ch.card_id = ${cardId}::uuid`;
  if (target === undefined) throw new ApiException('NOT_FOUND', 'body.targetChangeId');
  if (NOT_DISPUTABLE.includes(target.changeType)) {
    throw new ApiException('DISPUTE_TARGET_INVALID', 'body.targetChangeId');
  }
  if (!DISPUTABLE.includes(target.finality) || !target.windowOpen) {
    throw new ApiException('STALE_FINAL');
  }
}

/**
 * 400 EVIDENCE_INVALID unless every item belongs to the card: a retained comment version of one of
 * its comments, a file of it that is not purged (a removed one still is evidence), or one of its
 * changes. Unknown and foreign items are not told apart.
 */
async function requireEvidenceOfCard(
  db: PolicyDb,
  cardId: string,
  evidence: readonly DisputeEvidenceItem[],
): Promise<void> {
  const ofKind = (kind: EvidenceKind): string[] =>
    evidence.flatMap((item) =>
      Object.entries(item)
        .filter(([key]) => key === kind)
        .map(([, id]) => id),
    );
  const [found] = await db.$queryRaw<Record<EvidenceKind, string[]>[]>`
    SELECT ARRAY(SELECT cv.id::text FROM comment_versions cv
                   JOIN comments c ON c.id = cv.comment_id
                  WHERE c.card_id = ${cardId}::uuid
                    AND cv.id = ANY(${ofKind('commentVersionId')}::uuid[])) AS "commentVersionId",
           ARRAY(SELECT a.id::text FROM attachments a
                  WHERE a.card_id = ${cardId}::uuid AND a.state <> 'PURGED'
                    AND a.id = ANY(${ofKind('attachmentId')}::uuid[])) AS "attachmentId",
           ARRAY(SELECT ch.id::text FROM card_changes ch
                  WHERE ch.card_id = ${cardId}::uuid
                    AND ch.id = ANY(${ofKind('cardChangeId')}::uuid[])) AS "cardChangeId"`;
  if (found === undefined) throw new Error('The evidence lookup returned no row.');
  const usable = (item: DisputeEvidenceItem): boolean =>
    Object.entries(item).every(([kind, id]) => found[kind as EvidenceKind].includes(id));
  if (!evidence.every(usable)) throw new ApiException('EVIDENCE_INVALID', 'body.evidence');
}

@Injectable()
export class ManualDisputesService {
  constructor(private readonly commands: CardCommandsService) {}

  /**
   * Registers the caller's dispute of one change of the card, who must be its current assignee or
   * reviewer and an effective member of its workspace (FR-36); a Workspace Owner who is neither
   * gets 403. The card's open case is joined, or a `MANUAL` one opened, and a dispute is allowed
   * while the card is under a case. Answers `DISPUTE_RECORDED` with the case and the objection,
   * for a first request and its duplicate alike.
   */
  async submit(
    userId: string,
    cardId: string,
    input: ManualDisputeRequest,
  ): Promise<Recorded<DisputeRecordedResult>> {
    const intent: Intent = {
      operationId: input.operationId,
      actorUserId: userId,
      commandType: 'card.dispute',
      payloadHash: payloadHash('card.dispute', { cardId }, input),
      targetType: 'card',
      targetId: cardId,
      cardId,
    };
    const target = { operationId: input.operationId, cardId };
    const answer = await this.commands.runWith(
      'card.dispute',
      userId,
      target,
      async (context) => {
        const { tx } = context;
        const scope = await findCardScope(tx, cardId);
        const card = await lockCard(context, scope);
        await requireWorkspaceMember(tx, scope.workspace, userId);

        return executeOnce(tx, intent, async () => {
          const [clock] = await tx.$queryRaw<{ at: string }[]>`
            SELECT clock_timestamp()::text AS at`;
          if (clock === undefined) throw new Error('clock_timestamp() returned no row.');
          const registeredAt = clock.at;
          const refusal = await refusalOf(async () => {
            await requireAssigned(
              tx,
              scope.workspace.id,
              card,
              card.assigneeUserId === userId ? 'ASSIGNEE' : 'REVIEWER',
              userId,
            );
            if (card.workspaceStatus !== 'ACTIVE') throw new ApiException('WORKSPACE_NOT_ACTIVE');
            if (card.boardStatus !== 'ACTIVE') throw new ApiException('BOARD_ARCHIVED');
            await requireNotBeingDeleted(tx, cardId);
            await requireDisputableTarget(tx, cardId, input.targetChangeId, registeredAt);
            await requireEvidenceOfCard(tx, cardId, input.evidence);
          });
          if (refusal !== null) return refusal;
          return registerManualDispute(
            context,
            (signals) => {
              this.commands.signalAfterCommit(context, signals);
            },
            {
              cardId,
              boardId: scope.boardId,
              workspace: scope.workspace,
              actorUserId: userId,
              targetChangeId: input.targetChangeId,
              registeredAt,
              reason: input.reason,
              expectedOutcome: input.expectedOutcome,
              evidence: input.evidence,
              cardVersion: card.version,
            },
          );
        });
      },
      disputeRecordedResultSchema,
    );
    return recorded(answer);
  }
}
