import { z } from 'zod';
import type { SecurityEventType } from '../../common/storage/security-journal';
import type { OperationsStorage } from '../../common/storage/storage.service';

// Step 0 of the restore reconciliation (System Design §5.4.4): list both journals of the operations
// bucket and read the security events from the replay window on. The tool runs with credentials
// that may list and read the journals (the worker's may not, §5.4.1). Any listing that fails, any
// entry of the window that cannot be read, is not JSON, has a type this tool does not know or lacks
// an ID its type needs is a JournalUnreadable: the environment stays in maintenance (§5.3, "If the
// independent deletion journal is unavailable or incomplete, remain in maintenance"), because a
// skipped entry could be the revocation that keeps someone out.

export const SECURITY_JOURNAL_PREFIX = 'security-journal/';
export const DELETION_JOURNAL_PREFIX = 'deletion-journal/';

/** Entries read at once; a bound on open requests, not a configured value. */
const READ_BATCH = 16;

/** Why a journal is unreadable: the step that failed, never a key's content or a provider message. */
export type UnreadableReason = 'LIST_FAILED' | 'READ_FAILED' | 'INVALID_ENTRY';

export class JournalUnreadable extends Error {
  constructor(readonly reason: UnreadableReason) {
    super(`journal unreadable: ${reason}`);
  }
}

// A record over the writer's union, so a type the writer gains and the reader lacks fails the
// typecheck instead of stopping every restore with exit 2.
const KNOWN_TYPES: Record<SecurityEventType, true> = {
  MEMBERSHIP_ENDED: true,
  MEMBERSHIP_DEACTIVATED: true,
  REVIEWER_REVOKED: true,
  PASSWORD_CHANGED: true,
  PASSWORD_RESET: true,
  GOOGLE_LINKED: true,
  SESSION_REVOKED: true,
};
const TYPES = Object.keys(KNOWN_TYPES) as [SecurityEventType, ...SecurityEventType[]];

/** The three types the replay applies; each names its episode and organization. */
const MEMBERSHIP_TYPES: readonly SecurityEventType[] = [
  'MEMBERSHIP_ENDED',
  'MEMBERSHIP_DEACTIVATED',
  'REVIEWER_REVOKED',
];

const entrySchema = z
  .object({
    type: z.enum(TYPES),
    occurredAt: z.iso.datetime(),
    userId: z.uuid(),
    organizationId: z.uuid().optional(),
    workspaceId: z.uuid().optional(),
    membershipId: z.uuid().optional(),
    sessionId: z.uuid().optional(),
  })
  .refine(
    (entry) =>
      !MEMBERSHIP_TYPES.includes(entry.type) ||
      (entry.organizationId !== undefined &&
        entry.membershipId !== undefined &&
        (entry.type !== 'REVIEWER_REVOKED' || entry.workspaceId !== undefined)),
  );

/** One security event as the writer stored it, with its time parsed. */
export type JournalEntry = Omit<z.infer<typeof entrySchema>, 'occurredAt'> & {
  readonly occurredAt: Date;
};

export interface Journals {
  /** The security events at or after the window's start, in no particular order. */
  readonly security: readonly JournalEntry[];
  /** Every key under the deletion journal; step 4 of System Design §5.4.4 reads them. */
  readonly deletionKeys: readonly string[];
}

/** Lists both journals and reads every security event that occurred at or after `from`. */
export async function readJournals(operations: OperationsStorage, from: Date): Promise<Journals> {
  const [securityKeys, deletionKeys] = await Promise.all([
    list(operations, SECURITY_JOURNAL_PREFIX),
    list(operations, DELETION_JOURNAL_PREFIX),
  ]);
  // The key's day is the UTC day of the entry's time, so an earlier day holds no entry of the
  // window; the entry's own time decides within the first day.
  const firstDay = `${SECURITY_JOURNAL_PREFIX}${from.toISOString().slice(0, 10)}/`;
  const candidates = securityKeys.filter((key) => key >= firstDay);
  const entries: JournalEntry[] = [];
  for (let start = 0; start < candidates.length; start += READ_BATCH) {
    const batch = candidates.slice(start, start + READ_BATCH);
    entries.push(...(await Promise.all(batch.map((key) => read(operations, key)))));
  }
  return { security: entries.filter((entry) => entry.occurredAt >= from), deletionKeys };
}

async function list(operations: OperationsStorage, prefix: string): Promise<string[]> {
  try {
    return await operations.list(prefix);
  } catch {
    throw new JournalUnreadable('LIST_FAILED');
  }
}

async function read(operations: OperationsStorage, key: string): Promise<JournalEntry> {
  let text: string;
  try {
    const { body } = await operations.get(key);
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk as Uint8Array));
    text = Buffer.concat(chunks).toString('utf8');
  } catch {
    throw new JournalUnreadable('READ_FAILED');
  }
  let parsed: z.infer<typeof entrySchema>;
  try {
    parsed = entrySchema.parse(JSON.parse(text));
  } catch {
    throw new JournalUnreadable('INVALID_ENTRY');
  }
  return { ...parsed, occurredAt: new Date(parsed.occurredAt) };
}
