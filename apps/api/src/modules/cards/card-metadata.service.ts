import { Injectable } from '@nestjs/common';
import type { CardMetadataEditRequest, CardStatus } from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { ApiException } from '../../common/http/exception.filter';
import { registerConflict, requireAdmitted, requireNotBeingDeleted } from '../disputes/case-intake';
import { executeOnce, type Intent, payloadHash } from '../operations/receipts';
import {
  clockAfterLocks,
  type PolicyDb,
  requireWorkspaceMember,
  requireWorkspaceOwner,
} from '../organizations/access';
import { recordNotifications } from '../notifications/notification-writer';
import { boardSignals, notifiedSignals } from '../realtime/realtime-publisher';
import { anchorChanges, type FieldValue, recordMetadataChange } from './card-changes';
import { type CardCommandAnswer, CardCommandsService, outcomeOf } from './card-commands.service';
import { findCardScope, lockCard, requireNotHeld } from './card-policy';
import {
  classifyStale,
  fieldsAtBase,
  invalidatingChange,
  statusAtBase,
  statusBefore,
} from './card-staleness';
import { verifyCardContext } from './context-ref';

// The metadata edit of FR-15, in the command order of card-commands.service.ts. Inside the
// receipt: the owner's authority, the workspace and the board (step 1 of System Design §4.8.2);
// the hold of an invalid assignment (FR-20, an edit of a held card is refused); the stale rule on
// the fields the body names; the field lock of the current status; and whether anything changes.

/** The statuses whose fields may be edited (FR-15); every later status locks them. */
export const EDITABLE: readonly CardStatus[] = ['TO_DO', 'IN_PROGRESS'];

export interface Metadata {
  readonly title: string;
  readonly description: string | null;
  readonly dueAt: Date | null;
  readonly priority: string;
}

@Injectable()
export class CardMetadataService {
  constructor(
    private readonly commands: CardCommandsService,
    private readonly config: AppConfig,
  ) {}

  /**
   * Edits the title, description, due time and priority of a card in To Do or In Progress, for an
   * effective Workspace Owner, under the locks of a transition. Applied: one METADATA_EDITED change
   * with a before and after row per changed field (a field sent with its current value is not a
   * change; an edit that changes nothing is refused with CARD_UNCHANGED); `version` advances, and
   * `boardRevision` unless only the description changed, which the board summary does not show.
   * A field locked by a status change made after the command's base is a conflict with the change
   * that locked it (DISPUTE_RECORDED, or STALE_FINAL when that change can no longer be disputed);
   * one already locked at the base answers CARD_FIELDS_LOCKED, and an edit that changed nothing
   * at its base and changes nothing now answers CARD_UNCHANGED, never a conflict. A card with an
   * assignment on hold answers ASSIGNMENT_ON_HOLD.
   */
  edit(userId: string, cardId: string, input: CardMetadataEditRequest): Promise<CardCommandAnswer> {
    const intent: Intent = {
      operationId: input.operationId,
      actorUserId: userId,
      commandType: 'card.edit-metadata',
      payloadHash: payloadHash('card.edit-metadata', { cardId }, input),
      targetType: 'card',
      targetId: cardId,
      cardId,
    };
    const target = { operationId: input.operationId, cardId };
    return this.commands.runRecordable('card.edit-metadata', userId, target, async (context) => {
      const { tx } = context;
      const scope = await findCardScope(tx, cardId);
      const card = await lockCard(context, scope);
      await requireWorkspaceMember(tx, scope.workspace, userId);

      const changeIds: string[] = [];
      const outcome = await executeOnce(tx, intent, async () => {
        let fields: FieldValue[] = [];
        const refusal = await outcomeOf(
          async () => {
            await requireWorkspaceOwner(tx, scope.workspace, userId);
            if (card.workspaceStatus !== 'ACTIVE') throw new ApiException('WORKSPACE_NOT_ACTIVE');
            if (card.boardStatus !== 'ACTIVE') throw new ApiException('BOARD_ARCHIVED');
            await requireNotBeingDeleted(tx, cardId);
            await requireNotHeld(tx, scope.workspace.id, card);
            const current = await metadataOf(tx, cardId);
            const locked = !EDITABLE.includes(card.status);
            fields = changedFields(current, input);
            // Valid at its base and invalid now only because a later change locked the fields:
            // step 4 against the change that locked them, even when an earlier edit overlaps
            // (System Design §4.8.2). Refused at its base too: its own refusal.
            await classifyStale(
              tx,
              cardId,
              card.version,
              await verifyCardContext(tx, this.config, userId, cardId, input),
              sentFields(input).map(({ field }) => field),
              {
                // Refused now and refused at its base, whichever the reasons: locked or changing
                // nothing. It answers what the command gets on the card now (the lock first).
                refusedAtBase: (changes) => {
                  if (!locked && fields.length > 0) return null;
                  const atBase = fieldsAtBase(metadataValues(current), changes);
                  const refusedAtBase =
                    !EDITABLE.includes(statusAtBase(card.status, changes)) ||
                    sentFields(input).every(({ field, after }) => atBase[field] === after);
                  if (!refusedAtBase) return null;
                  return new ApiException(locked ? 'CARD_FIELDS_LOCKED' : 'CARD_UNCHANGED');
                },
                invalidatedBy: (changes) =>
                  locked
                    ? invalidatingChange(changes, card.status, statusBefore, (status) =>
                        EDITABLE.includes(status),
                      )
                    : undefined,
              },
            );
            await requireAdmitted(tx, cardId);
            if (locked) throw new ApiException('CARD_FIELDS_LOCKED');
            if (fields.length === 0) throw new ApiException('CARD_UNCHANGED');
          },
          (found) =>
            registerConflict(
              context,
              (signals) => {
                this.commands.signalAfterCommit(context, signals);
              },
              {
                cardId,
                boardId: scope.boardId,
                workspace: scope.workspace,
                actorUserId: userId,
                command: 'card.edit-metadata',
                body: input,
                cardVersion: card.version,
                found,
              },
            ),
        );
        if (refusal !== null) return refusal;

        const at = await clockAfterLocks(tx);
        const version = card.version + 1;
        const changeId = await recordMetadataChange(tx, {
          cardId,
          actorUserId: userId,
          fields,
          baseVersion: input.expectedVersion,
          resultingVersion: version,
          at,
        });
        changeIds.push(changeId);
        const told = await recordNotifications(tx, {
          eventType: 'CARD_INFO_CHANGED',
          cardId,
          cardChangeId: changeId,
          actorUserId: userId,
          recipientUserIds: [card.assigneeUserId, card.reviewerUserId],
          at,
        });
        const changed = (field: FieldValue['field']) => fields.some((f) => f.field === field);
        const after = (field: FieldValue['field']) => fields.find((f) => f.field === field)?.after;
        // dueAt is written as sent; PostgreSQL stores the instant (System Design §6.2).
        await tx.$executeRaw`
          UPDATE cards
             SET title = CASE WHEN ${changed('TITLE')} THEN ${after('TITLE') ?? null} ELSE title END,
                 description = CASE WHEN ${changed('DESCRIPTION')} THEN ${after('DESCRIPTION') ?? null}
                                    ELSE description END,
                 due_at = CASE WHEN ${changed('DUE_AT')} THEN ${input.dueAt ?? null}::timestamptz
                               ELSE due_at END,
                 priority = CASE WHEN ${changed('PRIORITY')}
                                 THEN ${after('PRIORITY') ?? null}::card_priority ELSE priority END,
                 version = ${version},
                 updated_at = ${at}
           WHERE id = ${cardId}::uuid`;
        if (fields.some(({ field }) => field !== 'DESCRIPTION')) {
          await tx.$executeRaw`
            UPDATE boards SET board_revision = board_revision + 1 WHERE id = ${scope.boardId}::uuid`;
        }
        // A description-only edit leaves the revision as it was; the card still changed.
        this.commands.signalAfterCommit(context, [
          ...(await boardSignals(tx, scope.boardId, cardId)),
          ...(await notifiedSignals(tx, scope.workspace, told)),
        ]);
        return { status: 'APPLIED', resultRef: { cardId, version } };
      });
      await anchorChanges(
        tx,
        input.operationId,
        changeIds,
        this.config.values.windowAnchorGraceSeconds,
      );
      return outcome;
    });
  }
}

/**
 * The fields the body names, with the value it sends; `DUE_AT` as an ISO-8601 UTC instant. A lone
 * UTF-16 surrogate becomes U+FFFD, as the database stores it in a text column: jsonb refuses it,
 * and the compared value must be the stored one.
 */
export function sentFields(input: CardMetadataEditRequest): Omit<FieldValue, 'before'>[] {
  const sent: Omit<FieldValue, 'before'>[] = [];
  if (input.title !== undefined) sent.push({ field: 'TITLE', after: input.title.toWellFormed() });
  if (input.description !== undefined) {
    sent.push({ field: 'DESCRIPTION', after: input.description?.toWellFormed() ?? null });
  }
  if (input.dueAt !== undefined) {
    sent.push({
      field: 'DUE_AT',
      after: input.dueAt === null ? null : new Date(input.dueAt).toISOString(),
    });
  }
  if (input.priority !== undefined) sent.push({ field: 'PRIORITY', after: input.priority });
  return sent;
}

/** The sent fields whose value differs from the card's; a due time compares as an instant. */
function changedFields(current: Metadata, input: CardMetadataEditRequest): FieldValue[] {
  const before = metadataValues(current);
  return sentFields(input)
    .map((sent) => ({ ...sent, before: before[sent.field] }))
    .filter(({ before: value, after }) => value !== after);
}

/** The card's fields as the changes store them (ERD §2.3): text, an ISO instant, or null. */
export function metadataValues(current: Metadata): Record<FieldValue['field'], string | null> {
  return {
    TITLE: current.title,
    DESCRIPTION: current.description,
    DUE_AT: current.dueAt?.toISOString() ?? null,
    PRIORITY: current.priority,
  };
}

export async function metadataOf(tx: PolicyDb, cardId: string): Promise<Metadata> {
  const [row] = await tx.$queryRaw<Metadata[]>`
    SELECT title, description, due_at AS "dueAt", priority::text AS priority
      FROM cards WHERE id = ${cardId}::uuid`;
  if (row === undefined) throw new Error('The locked card was not read back.');
  return row;
}
