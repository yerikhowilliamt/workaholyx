import { z } from 'zod';
import type { SecurityEventType } from '../../common/storage/security-journal';
import type { OperationsStorage, StorageService } from '../../common/storage/storage.service';

// Step 0 of the restore reconciliation (System Design §5.4.4): list both journals of the operations
// bucket and read the security events from the replay window on. The tool runs with credentials
// that may list and read the journals (the worker's may not, §5.4.1). Any listing that fails, any
// entry of the window that cannot be read, is not JSON, has a type this tool does not know or lacks
// an ID its type needs is a JournalUnreadable: the environment stays in maintenance (§5.3, "If the
// independent deletion journal is unavailable or incomplete, remain in maintenance"), because a
// skipped entry could be the revocation that keeps someone out.
//
// Object Lock keeps an entry's version, but a delete without a version ID still hides it behind a
// delete marker, and a plain listing no longer names it. Each prefix is therefore also listed by
// version: an entry hidden that way is DELETED_ENTRY where the tool would have read it (a security
// event of the window, the intent of a card the restored database still holds), so the operator
// finds out who deleted it and removes the marker before the tool runs again. Older entries may
// be hidden by the bucket's lifecycle rule, which is why the rest are left alone and only counted
// in the tool's log.

export const SECURITY_JOURNAL_PREFIX = 'security-journal/';
export const DELETION_JOURNAL_PREFIX = 'deletion-journal/';

/** Entries read at once; a bound on open requests, not a configured value. */
const READ_BATCH = 16;

/** Why a journal is unreadable: the step that failed, never a key's content or a provider message. */
export type UnreadableReason = 'LIST_FAILED' | 'READ_FAILED' | 'INVALID_ENTRY' | 'DELETED_ENTRY';

export class JournalUnreadable extends Error {
  constructor(readonly reason: UnreadableReason) {
    super(`journal unreadable: ${reason}`);
  }
}

/** What the tool does with an entry of each type of the security journal. */
export type Handling = 'replay' | 'password reset' | 'nothing more';

// A record over the writer's union: a type the writer gains fails the typecheck until its handling
// is decided here, and the steps choose their entries by this value, never by a list of their own.
export const HANDLING: Record<SecurityEventType, Handling> = {
  MEMBERSHIP_ENDED: 'replay',
  MEMBERSHIP_DEACTIVATED: 'replay',
  REVIEWER_REVOKED: 'replay',
  PASSWORD_CHANGED: 'password reset',
  PASSWORD_RESET: 'password reset',
  // Step 1 ends every session and link of everyone; a link made after the snapshot is a grant,
  // which is never replayed.
  GOOGLE_LINKED: 'nothing more',
  SESSION_REVOKED: 'nothing more',
};
const TYPES = Object.keys(HANDLING) as [SecurityEventType, ...SecurityEventType[]];

/** The membership revocations of step 2; each names its episode and organization. */
const MEMBERSHIP_TYPES = TYPES.filter((type) => HANDLING[type] === 'replay');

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
  /** The deletion journal; step 4 reads the intents among them. */
  readonly deletion: JournalKeys;
  /** Keys of both journals whose latest version is a delete marker. */
  readonly hiddenEntries: number;
}

export interface JournalKeys {
  /** Every key with a current version. */
  readonly keys: readonly string[];
  /** Every key whose latest version is a delete marker. */
  readonly hidden: readonly string[];
}

/** Lists both journals and reads every security event that occurred at or after `from`. */
export async function readJournals(operations: OperationsStorage, from: Date): Promise<Journals> {
  const [security, deletion] = await Promise.all([
    list(operations, SECURITY_JOURNAL_PREFIX),
    list(operations, DELETION_JOURNAL_PREFIX),
  ]);
  // The key's day is the UTC day of the entry's time, so an earlier day holds no entry of the
  // window; the entry's own time decides within the first day.
  const firstDay = `${SECURITY_JOURNAL_PREFIX}${from.toISOString().slice(0, 10)}/`;
  if (security.hidden.some((key) => key >= firstDay)) throw new JournalUnreadable('DELETED_ENTRY');
  const candidates = security.keys.filter((key) => key >= firstDay);
  const entries: JournalEntry[] = [];
  for (let start = 0; start < candidates.length; start += READ_BATCH) {
    const batch = candidates.slice(start, start + READ_BATCH);
    entries.push(...(await Promise.all(batch.map((key) => read(operations, key)))));
  }
  return {
    security: entries.filter((entry) => entry.occurredAt >= from),
    deletion,
    hiddenEntries: security.hidden.length + deletion.hidden.length,
  };
}

async function list(operations: OperationsStorage, prefix: string): Promise<JournalKeys> {
  try {
    const [keys, versions] = await Promise.all([
      operations.list(prefix),
      operations.listVersions(prefix),
    ]);
    const current = new Set(keys);
    const hidden = versions.filter(
      (version) => version.isDeleteMarker && !current.has(version.key),
    );
    return { keys, hidden: [...new Set(hidden.map((version) => version.key))] };
  } catch {
    throw new JournalUnreadable('LIST_FAILED');
  }
}

/**
 * The JSON of one journal entry. A failed GET is READ_FAILED and text that is not JSON is
 * INVALID_ENTRY; the deletion intents of step 4 are read through it too.
 */
export async function readJournalJson(
  operations: Pick<StorageService, 'get'>,
  key: string,
): Promise<unknown> {
  let text: string;
  try {
    const { body } = await operations.get(key);
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk as Uint8Array));
    text = Buffer.concat(chunks).toString('utf8');
  } catch {
    throw new JournalUnreadable('READ_FAILED');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new JournalUnreadable('INVALID_ENTRY');
  }
}

async function read(operations: OperationsStorage, key: string): Promise<JournalEntry> {
  const parsed = entrySchema.safeParse(await readJournalJson(operations, key));
  if (!parsed.success) throw new JournalUnreadable('INVALID_ENTRY');
  return { ...parsed.data, occurredAt: new Date(parsed.data.occurredAt) };
}
