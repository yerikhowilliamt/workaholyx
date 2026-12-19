import type { StorageService } from '../../common/storage/storage.service';
import { uuidv7Timestamp } from '../../common/ids/uuidv7';
import type { PrismaClient } from '../../generated/prisma/client';

// Step 5 of the restore reconciliation (System Design §5.3 step 4, §5.4.4 step 5): the restored
// file rows are compared with one listing of each object prefix, because a database dump plus
// today's bucket is not a consistent recovery point.
//
// - An ACTIVE file without its object stops the tool (AttachmentsMissing, exit 4) before this step
//   changes anything: a file a person can still open is gone, and the operator decides.
// - A REMOVED file without its object was cleaned up after the snapshot (§5.4.3): it becomes PURGED.
// - An object no row names (a file or upload attempt row the snapshot does not hold) is deleted once
//   it is older than ORPHAN_AGE_HOURS; a younger one is kept. Its age is the time in the UUIDv7 that
//   ends its key (the file's or the attempt's ID) against the database clock; a key without one is
//   kept and counted.
//
// The listing is the only existence check: no HEAD per object, so a permission error is a failed
// listing (StorageUnavailable), never a missing object.

/** §5.4.4 step 5: orphan objects are deleted after 24 hours. */
export const ORPHAN_AGE_HOURS = 24;

const PREFIXES = ['attachments/cards/', 'uploads/cards/'] as const;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** ACTIVE files whose object is missing, in ID order. */
export class AttachmentsMissing extends Error {
  constructor(readonly attachmentIds: readonly string[]) {
    super('active files have no object');
  }
}

export interface AttachmentCounts {
  /** REMOVED files without an object, now PURGED. */
  readonly purged: number;
  readonly orphansDeleted: number;
  /** Orphans younger than the age limit, or whose key holds no UUIDv7. */
  readonly orphansKept: number;
}

/** Runs step 5 against the attachments bucket. */
export async function verifyAttachments(
  prisma: PrismaClient,
  storage: Pick<StorageService, 'list' | 'delete'>,
): Promise<AttachmentCounts> {
  const keys = (await Promise.all(PREFIXES.map((prefix) => storage.list(prefix)))).flat();
  const listed = new Set(keys);

  const files = await prisma.$queryRaw<{ id: string; key: string; state: string }[]>`
    SELECT id, object_key AS key, state::text AS state FROM attachments
     WHERE state IN ('ACTIVE', 'REMOVED') ORDER BY id`;
  const missing = files.filter((file) => !listed.has(file.key));
  const missingActive = missing.filter((file) => file.state === 'ACTIVE').map((file) => file.id);
  if (missingActive.length > 0) throw new AttachmentsMissing(missingActive);

  const removed = missing.map((file) => file.id);
  const purged = await prisma.$executeRaw`
    UPDATE attachments SET state = 'PURGED', purged_at = now()
     WHERE id = ANY(${removed}::uuid[]) AND state = 'REMOVED'`;

  const named = await prisma.$queryRaw<{ key: string }[]>`
    SELECT object_key AS key FROM attachments WHERE object_key = ANY(${keys})
    UNION SELECT temp_object_key FROM upload_attempts WHERE temp_object_key = ANY(${keys})`;
  const owned = new Set(named.map((row) => row.key));
  const [clock] = await prisma.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  if (clock === undefined) throw new Error('No database clock.');
  const limit = clock.now.getTime() - ORPHAN_AGE_HOURS * 3_600_000;

  let orphansDeleted = 0;
  let orphansKept = 0;
  for (const key of keys.filter((candidate) => !owned.has(candidate))) {
    const id = key.slice(key.lastIndexOf('/') + 1);
    if (UUID_V7.test(id) && uuidv7Timestamp(id).getTime() < limit) {
      await storage.delete(key);
      orphansDeleted += 1;
    } else {
      orphansKept += 1;
    }
  }
  return { purged, orphansDeleted, orphansKept };
}
