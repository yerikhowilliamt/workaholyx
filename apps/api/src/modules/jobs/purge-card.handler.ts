import type { CardStatus } from '@workaholyx/contracts';
import { runInTransaction } from '../../common/database/transaction';
import { StorageUnavailable, type StorageService } from '../../common/storage/storage.service';
import type { Prisma, PrismaClient } from '../../generated/prisma/client';
import { closeGap } from '../cards/card-placement';
import { UPLOAD_DRAIN_MARGIN_SECONDS } from './clean-upload-attempt.handler';
import {
  putDeletionCompletion,
  putDeletionIntent,
  type JournalRetention,
} from './deletion-journal';
import type { JobHandler } from './job-runner';

// The PURGE_CARD job (FR-33, System Design §5.4.2 steps 2 to 6; step 1, the authorization, is the
// finalizer's). It destroys a card for good, so every run goes through the steps in order and
// reads its progress from durable state instead of a counter that could disagree with it: the
// intent entry is put again (naming this run's job), the drain is measured from the rows, the objects are
// deleted and listed again, the card is either still there or gone with its deletion record, and
// the completion entry is put again. A run that stops anywhere is followed by one that finishes.
//
// Step 5 is the only step that cannot be taken back, and it is fenced: it locks the job's own row
// and commits only while that row is still RUNNING at the generation this run claimed. A run
// whose lease was reclaimed (a stall past the lease, then a second claim) commits nothing.

/** The handler's last_error codes. `retry` runs the job again after the backoff or `runAfter`. */
export const PURGE_CODE = Object.freeze({
  /** dead: the payload is not exactly { cardId: <UUID> }. */
  PAYLOAD_INVALID: 'PURGE_PAYLOAD_INVALID',
  /** dead: the card exists and has no deletion request in PURGE_AUTHORIZED; nothing was touched. */
  NOT_AUTHORIZED: 'PURGE_NOT_AUTHORIZED',
  /** dead: the card is gone and no deletion record names it, so there is nothing to finish. */
  CARD_NOT_FOUND: 'PURGE_CARD_NOT_FOUND',
  /** retry: an upload may still write an object; `runAfter` is the end of the margin. */
  NOT_DRAINED: 'PURGE_NOT_DRAINED',
  /** retry: a listing after the deletes was not empty, versions and delete markers included. */
  OBJECTS_REMAIN: 'PURGE_OBJECTS_REMAIN',
  /** retry: the job was reclaimed; the runner drops this result because its generation is old. */
  LEASE_LOST: 'PURGE_LEASE_LOST',
  /** retry: a journal put, a delete or a listing failed; the adapter logged `storage.failed`. */
  STORAGE_UNAVAILABLE: 'STORAGE_UNAVAILABLE',
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parsePayload(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { cardId, ...rest } = payload as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return undefined;
  return typeof cardId === 'string' && UUID.test(cardId) ? cardId : undefined;
}

/** Everything under these prefixes belongs to the card (System Design §5.4.1). */
const cardPrefixes = (cardId: string): string[] => [
  `attachments/cards/${cardId}/`,
  `uploads/cards/${cardId}/`,
];

interface CardState {
  readonly boardId: string;
  readonly workspaceId: string;
  readonly organizationId: string;
  readonly authorizedAt: Date | null;
  readonly requestedByUserId: string | null;
  /** When the last upload that could still write an object has had its margin. */
  readonly drainedAt: Date | null;
  readonly drained: boolean | null;
}

type Step5 =
  | { readonly kind: 'purged' | 'already purged'; readonly deletedAt: Date }
  | { readonly kind: 'lease lost' }
  | { readonly kind: 'not authorized' }
  | { readonly kind: 'not found' };

/**
 * Step 4 of System Design §5.4.2: deletes every key under the card's two prefixes, then lists both
 * again, versions and delete markers included (a delete marker is not a deletion). True when both
 * are empty. A failed delete or listing is a StorageUnavailable; nothing of the card's rows is
 * touched here. The restore tool calls it too (§5.4.4 step 4).
 */
export async function deleteCardObjects(
  storage: Pick<StorageService, 'list' | 'listVersions' | 'delete'>,
  cardId: string,
): Promise<boolean> {
  const prefixes = cardPrefixes(cardId);
  for (const prefix of prefixes) {
    for (const key of await storage.list(prefix)) await storage.delete(key);
  }
  for (const prefix of prefixes) {
    if ((await storage.list(prefix)).length > 0) return false;
    if ((await storage.listVersions(prefix)).length > 0) return false;
  }
  return true;
}

/** The card as step 5 removes it: where it sits and who asked for its deletion. */
export interface CardRowsPurge {
  readonly cardId: string;
  readonly boardId: string;
  readonly workspaceId: string;
  /** The deletion record's person: the request's actor, or the intent's after a restore. */
  readonly requestedByUserId: string;
  readonly status: CardStatus;
  readonly position: number;
  /** A job that names the card and stays: the purge job whose result the runner records. */
  readonly keepJobId?: string;
}

/**
 * The writes of step 5 of System Design §5.4.2, in the caller's transaction, which already holds
 * the board and the card FOR UPDATE: receipts and jobs that name the card, the card with
 * everything it owns, its gap in the column, then the deletion record and one board revision.
 * Returns the record's time.
 */
export async function purgeCardRows(
  tx: Prisma.TransactionClient,
  purge: CardRowsPurge,
): Promise<Date> {
  const { cardId } = purge;
  await tx.$executeRaw`
    DELETE FROM operation_receipts
     WHERE card_id = ${cardId}::uuid
        OR (target_type = 'card' AND target_id = ${cardId}::uuid)`;
  // Jobs name the card in their payload (ERD §5.1: no FK).
  await tx.$executeRaw`
    DELETE FROM jobs
     WHERE payload ->> 'cardId' = ${cardId}
       AND id IS DISTINCT FROM ${purge.keepJobId ?? null}::uuid`;
  // Everything the card owns, notifications included, goes with it (deferred FKs, ERD §5.1).
  await tx.$executeRaw`DELETE FROM cards WHERE id = ${cardId}::uuid`;
  await closeGap(tx, purge.boardId, purge.status, purge.position);
  const [record] = await tx.$queryRaw<{ deletedAt: Date }[]>`
    INSERT INTO card_deletion_records (card_id, workspace_id, deleted_by_user_id, deleted_at)
    VALUES (${cardId}::uuid, ${purge.workspaceId}::uuid,
            ${purge.requestedByUserId}::uuid, clock_timestamp())
    RETURNING deleted_at AS "deletedAt"`;
  await tx.$executeRaw`
    UPDATE boards SET board_revision = board_revision + 1 WHERE id = ${purge.boardId}::uuid`;
  if (record === undefined) throw new Error('The deletion record was not written.');
  return record.deletedAt;
}

/**
 * Purges one authorized card. A card that is not in PURGE_AUTHORIZED is never touched. A card that
 * is gone with its deletion record only gets its completion entry. A journal that cannot be
 * written, a storage failure, an upload that may still land and a listing that is not empty are
 * `retry`: nothing past that point has run.
 */
export function createPurgeCardHandler(deps: {
  readonly prisma: PrismaClient;
  /** The attachments bucket: the card's objects. */
  readonly storage: Pick<StorageService, 'list' | 'listVersions' | 'delete'>;
  /** The operations bucket: the deletion journal. */
  readonly operations: Pick<StorageService, 'put'>;
  /** The `deletionJournal` values of System Design §6.2. */
  readonly journal: JournalRetention;
}): JobHandler {
  const { prisma, storage, operations, journal } = deps;

  const complete = async (cardId: string, completedAt: Date) => {
    try {
      await putDeletionCompletion(operations, journal, { cardId, completedAt });
    } catch (error: unknown) {
      if (error instanceof StorageUnavailable) {
        return { outcome: 'retry', code: PURGE_CODE.STORAGE_UNAVAILABLE } as const;
      }
      throw error;
    }
    return { outcome: 'succeeded' } as const;
  };

  const recordOf = async (cardId: string): Promise<Date | undefined> => {
    const [record] = await prisma.$queryRaw<{ deletedAt: Date }[]>`
      SELECT deleted_at AS "deletedAt" FROM card_deletion_records WHERE card_id = ${cardId}::uuid`;
    return record?.deletedAt;
  };

  return async ({ id: jobId, payload, leaseGeneration }) => {
    const cardId = parsePayload(payload);
    if (cardId === undefined) return { outcome: 'dead', code: PURGE_CODE.PAYLOAD_INVALID };

    // Read before the locks to know which chain to take: the ancestors of a card never change,
    // and no command can change its deletion request once the purge is authorized.
    const [card] = await prisma.$queryRaw<CardState[]>`
      SELECT c.board_id AS "boardId", b.workspace_id AS "workspaceId",
             w.organization_id AS "organizationId",
             r.purge_authorized_at AS "authorizedAt", ch.actor_user_id AS "requestedByUserId",
             d."drainedAt", d."drainedAt" < clock_timestamp() AS drained
        FROM cards c
        JOIN boards b ON b.id = c.board_id
        JOIN workspaces w ON w.id = b.workspace_id
        LEFT JOIN card_deletion_requests r ON r.card_id = c.id AND r.status = 'PURGE_AUTHORIZED'
        LEFT JOIN card_changes ch ON ch.id = r.change_id
        CROSS JOIN LATERAL (
          SELECT GREATEST(r.purge_authorized_at,
                          (SELECT max(u.expires_at) FROM upload_attempts u WHERE u.card_id = c.id))
                 + make_interval(secs => ${UPLOAD_DRAIN_MARGIN_SECONDS}) AS "drainedAt") d
       WHERE c.id = ${cardId}::uuid`;

    if (card === undefined) {
      const deletedAt = await recordOf(cardId);
      if (deletedAt === undefined) return { outcome: 'dead', code: PURGE_CODE.CARD_NOT_FOUND };
      const done = await complete(cardId, deletedAt);
      if (done.outcome === 'succeeded') {
        // A dead job of an earlier run is the only one left that names the card: delete it once
        // the completion is confirmed, or the maintenance tick would replace it again each time
        // retention removes the finished replacement.
        await prisma.$executeRaw`
          DELETE FROM jobs WHERE payload ->> 'cardId' = ${cardId} AND id <> ${jobId}::uuid`;
      }
      return done;
    }
    if (
      card.authorizedAt === null ||
      card.requestedByUserId === null ||
      card.drainedAt === null ||
      card.drained === null
    ) {
      return { outcome: 'dead', code: PURGE_CODE.NOT_AUTHORIZED };
    }
    const { requestedByUserId } = card;

    // Step 2: no object or row is destroyed before this entry is confirmed.
    try {
      await putDeletionIntent(operations, journal, {
        cardId,
        workspaceId: card.workspaceId,
        requestedByUserId,
        authorizedAt: card.authorizedAt,
        jobId,
      });
    } catch (error: unknown) {
      if (error instanceof StorageUnavailable) {
        return { outcome: 'retry', code: PURGE_CODE.STORAGE_UNAVAILABLE };
      }
      throw error;
    }

    // Step 3: an upload request may still be writing its object (the bytes travel through the
    // API), so wait out the margin after every attempt and after the authorization itself.
    if (!card.drained) {
      // One millisecond late: the instant has microseconds and a JavaScript date does not.
      return {
        outcome: 'retry',
        code: PURGE_CODE.NOT_DRAINED,
        runAfter: new Date(card.drainedAt.getTime() + 1),
      };
    }

    // Step 4.
    try {
      if (!(await deleteCardObjects(storage, cardId))) {
        return { outcome: 'retry', code: PURGE_CODE.OBJECTS_REMAIN };
      }
    } catch (error: unknown) {
      if (error instanceof StorageUnavailable) {
        return { outcome: 'retry', code: PURGE_CODE.STORAGE_UNAVAILABLE };
      }
      throw error;
    }

    // Step 5: one transaction, under the whole chain of System Design §4.8.3 "Purge
    // authorization and final purge" and the job's own row.
    const done = await runInTransaction(
      prisma,
      async ({ tx, lockRows }): Promise<Step5> => {
        await lockRows('organization', 'organizations', [card.organizationId], 'SHARE');
        await lockRows('workspace', 'workspaces', [card.workspaceId], 'SHARE');
        await lockRows('board', 'boards', [card.boardId], 'UPDATE');
        await lockRows('card', 'cards', [cardId], 'UPDATE');
        await lockRows('entity', 'jobs', [jobId], 'UPDATE');
        // The fence. The claim never takes a row this transaction holds, so a claim that got in
        // first shows here as another generation.
        const [held] = await tx.$queryRaw<{ one: number }[]>`
          SELECT 1 AS one FROM jobs
           WHERE id = ${jobId}::uuid AND status = 'RUNNING'
             AND lease_generation = ${leaseGeneration}::bigint`;
        if (held === undefined) return { kind: 'lease lost' };

        const [placed] = await tx.$queryRaw<{ status: string; position: number }[]>`
          SELECT status::text AS status, column_position AS position
            FROM cards WHERE id = ${cardId}::uuid`;
        if (placed === undefined) {
          // A run that held the lease before this one committed already: finish its step 6.
          const [record] = await tx.$queryRaw<{ deletedAt: Date }[]>`
            SELECT deleted_at AS "deletedAt" FROM card_deletion_records
             WHERE card_id = ${cardId}::uuid`;
          return record === undefined
            ? { kind: 'not found' }
            : { kind: 'already purged', deletedAt: record.deletedAt };
        }
        const [request] = await tx.$queryRaw<{ one: number }[]>`
          SELECT 1 AS one FROM card_deletion_requests
           WHERE card_id = ${cardId}::uuid AND status = 'PURGE_AUTHORIZED'`;
        if (request === undefined) return { kind: 'not authorized' };

        const deletedAt = await purgeCardRows(tx, {
          cardId,
          boardId: card.boardId,
          workspaceId: card.workspaceId,
          requestedByUserId,
          status: placed.status as CardStatus,
          position: placed.position,
          keepJobId: jobId,
        });
        return { kind: 'purged', deletedAt };
      },
      { label: 'job.PURGE_CARD' },
    );
    if (done.kind === 'lease lost') return { outcome: 'retry', code: PURGE_CODE.LEASE_LOST };
    if (done.kind === 'not authorized') {
      return { outcome: 'dead', code: PURGE_CODE.NOT_AUTHORIZED };
    }
    if (done.kind === 'not found') return { outcome: 'dead', code: PURGE_CODE.CARD_NOT_FOUND };

    // Step 6.
    return complete(cardId, done.deletedAt);
  };
}
