import { z } from 'zod';
import { runInTransaction } from '../../common/database/transaction';
import type { StorageService } from '../../common/storage/storage.service';
import type { CardStatus } from '@workaholyx/contracts';
import type { PrismaClient } from '../../generated/prisma/client';
import { putDeletionCompletion, type JournalRetention } from '../jobs/deletion-journal';
import { deleteCardObjects, purgeCardRows } from '../jobs/purge-card.handler';
import { JournalUnreadable, type JournalKeys, readJournalJson } from './journal-reader';

// Step 4 of the restore reconciliation (System Design §5.3 step 5, §5.4.4 step 4): every card with
// an intent entry in the deletion journal that the restored database still holds is purged again,
// whatever its deletion request says there (none, pending or authorized), because the intent is
// written only once the purge was authorized. The tool runs steps 4 to 6 of §5.4.2 itself, without
// a job: there is no lease to fence (the worker is stopped) and no upload to drain (the API is
// stopped, so no request can still store an object). The deletion record names the intent's
// requester: a backup taken before the request does not hold it.
//
// Every intent of a card still present is read and checked before the first card is destroyed,
// so an unreadable one, or one hidden behind a delete marker, stops the tool (JournalUnreadable,
// exit 2) with nothing destroyed. A card that is already gone is left alone, record or not.

const INTENT_KEY =
  /^deletion-journal\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/intent$/;

const intentSchema = z.object({
  cardId: z.uuid(),
  workspaceId: z.uuid(),
  requestedByUserId: z.uuid(),
  authorizedAt: z.iso.datetime(),
  jobId: z.uuid(),
});

/** A listing that is still not empty after the deletes: the card's rows were left in place. */
export class ObjectsRemain extends Error {
  constructor(readonly cardId: string) {
    super('objects remain under the card prefixes');
  }
}

interface PresentCard {
  readonly cardId: string;
  readonly boardId: string;
  readonly workspaceId: string;
  readonly organizationId: string;
}

/** Purges every journaled card the database still holds; returns how many were purged. */
export async function purgeJournaledCards(
  deps: {
    readonly prisma: PrismaClient;
    readonly storage: Pick<StorageService, 'list' | 'listVersions' | 'delete'>;
    /** The operations bucket: the intents are read and the completions written there. */
    readonly operations: Pick<StorageService, 'get' | 'put'>;
    readonly journal: JournalRetention;
  },
  deletion: JournalKeys,
): Promise<number> {
  const { prisma, storage, operations, journal } = deps;
  const cardOf = (key: string): string[] => {
    const cardId = INTENT_KEY.exec(key)?.[1];
    return cardId === undefined ? [] : [cardId];
  };
  const hidden = new Set(deletion.hidden.flatMap(cardOf));
  const cardIds = [...deletion.keys.flatMap(cardOf), ...hidden];
  if (cardIds.length === 0) return 0;
  const present = await prisma.$queryRaw<PresentCard[]>`
    SELECT c.id AS "cardId", c.board_id AS "boardId", b.workspace_id AS "workspaceId",
           w.organization_id AS "organizationId"
      FROM cards c JOIN boards b ON b.id = c.board_id JOIN workspaces w ON w.id = b.workspace_id
     WHERE c.id = ANY(${cardIds}::uuid[])
     ORDER BY c.id`;

  const requesters = new Map<string, string>();
  for (const card of present) {
    if (hidden.has(card.cardId)) throw new JournalUnreadable('DELETED_ENTRY');
    const intent = intentSchema.safeParse(
      await readJournalJson(operations, `deletion-journal/${card.cardId}/intent`),
    );
    if (!intent.success || intent.data.cardId !== card.cardId) {
      throw new JournalUnreadable('INVALID_ENTRY');
    }
    requesters.set(card.cardId, intent.data.requestedByUserId);
  }

  for (const card of present) {
    const { cardId } = card;
    if (!(await deleteCardObjects(storage, cardId))) throw new ObjectsRemain(cardId);
    const deletedAt = await runInTransaction(
      prisma,
      async ({ tx, lockRows }) => {
        // The chain of System Design §4.8.3 "Purge authorization and final purge".
        await lockRows('organization', 'organizations', [card.organizationId], 'SHARE');
        await lockRows('workspace', 'workspaces', [card.workspaceId], 'SHARE');
        await lockRows('board', 'boards', [card.boardId], 'UPDATE');
        await lockRows('card', 'cards', [cardId], 'UPDATE');
        const [placed] = await tx.$queryRaw<{ status: CardStatus; position: number }[]>`
          SELECT status::text AS status, column_position AS position
            FROM cards WHERE id = ${cardId}::uuid`;
        if (placed === undefined) throw new Error('A journaled card disappeared during the tool.');
        return purgeCardRows(tx, {
          ...card,
          requestedByUserId: requesters.get(cardId) ?? '',
          status: placed.status,
          position: placed.position,
        });
      },
      { label: 'restore.purge' },
    );
    await putDeletionCompletion(operations, journal, { cardId, completedAt: deletedAt });
  }
  return present.length;
}
