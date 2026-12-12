// Steps 2 and 3 of conflict classification (System Design §4.8.2, ADR-0003). A command names the
// card version it was based on and carries the observed context it was read in. At that version it
// runs normally. Behind it, the changes recorded after the context's last change sequence are
// read; when none of them wrote an element the command writes, the command runs on the current
// state. Any overlap, and an expected version above the card's, answers STALE_REFRESH: steps 4 and
// 5 (a dispute, or STALE_FINAL) need the case, which does not exist yet.
//
// The later changes are read by `sequence`, the order of the card's changes; comment changes, which
// do not advance the card version, write no element of the card write set.
import type { AssignmentRole, CardStatus } from '@workaholyx/contracts';
import { ApiException } from '../../common/http/exception.filter';
import type { PolicyDb } from '../organizations/access';
import type { VerifiedContext } from './context-ref';

export const METADATA = ['TITLE', 'DESCRIPTION', 'DUE_AT', 'PRIORITY'] as const;

/**
 * An element of the card write set: status, a metadata field, an assignment, or one attachment
 * by its ID (System Design §4.8.2 "each attachment ID"). `ATTACHMENT` alone stands for every
 * attachment: what a change of unknown type wrote.
 */
export type WriteElement =
  'STATUS' | (typeof METADATA)[number] | AssignmentRole | 'ATTACHMENT' | `ATTACHMENT:${string}`;

/** The write-set element of one attachment. */
export const attachmentElement = (attachmentId: string): WriteElement =>
  `ATTACHMENT:${attachmentId}`;

const EVERY_ELEMENT: readonly WriteElement[] = [
  'STATUS',
  ...METADATA,
  'ASSIGNEE',
  'REVIEWER',
  'ATTACHMENT',
];

/** A change recorded after the command's base version, with its field and assignment rows. */
export interface LaterChange {
  readonly changeType: string;
  /** The card's status before the change, for a change that moved it; else null. */
  readonly fromStatus: CardStatus | null;
  readonly fields: readonly string[];
  readonly roles: readonly string[];
  /** The holder each assignment row replaced, for a replacement; else empty. */
  readonly replaced: readonly { readonly role: AssignmentRole; readonly previousUserId: string }[];
  /** The file an attachment change added or removed; else null. */
  readonly attachmentId: string | null;
}

/**
 * The elements a recorded change wrote. Every workflow transition, cancellation and deletion
 * request writes the status; a metadata edit writes the fields of its rows; a replacement the
 * roles of its rows; an attachment change the file it added or removed; a comment change none. A resolution, and any type not listed, counts as
 * writing every element, so an unknown change can only refuse, never let a command through.
 */
export function writeSetOf(change: LaterChange): readonly WriteElement[] {
  switch (change.changeType) {
    case 'STARTED':
    case 'SUBMITTED':
    case 'COMPLETED':
    case 'REVIEW_STARTED':
    case 'REVISION_REQUESTED':
    case 'APPROVED':
    case 'CANCELLED':
    case 'DELETION_REQUESTED':
      return ['STATUS'];
    case 'METADATA_EDITED':
      return METADATA.filter((field) => change.fields.includes(field));
    case 'ASSIGNMENT_REPLACED':
      return (['ASSIGNEE', 'REVIEWER'] as const).filter((role) => change.roles.includes(role));
    case 'ATTACHMENT_ADDED':
    case 'ATTACHMENT_REMOVED':
      return [change.attachmentId === null ? 'ATTACHMENT' : attachmentElement(change.attachmentId)];
    case 'COMMENT_EDITED':
    case 'COMMENT_DELETED':
      return [];
    default:
      return EVERY_ELEMENT;
  }
}

/**
 * The elements each command writes. A submission and a completion also lock the metadata fields
 * (System Design §4.8.2: "assignee submit versus owner title edit from the same base is step 4,
 * because the submission locks metadata"): their summary is about the fields the owner set. A
 * cancellation writes the status only: whether a card may be cancelled does not depend on its
 * fields, so an edit made since does not refresh it, while a cancellation made since refreshes an
 * edit through the field lock. The metadata edit writes the fields its body names and a
 * replacement the role it names, so theirs are not listed here.
 */
export const COMMAND_WRITE_SETS = {
  'card.start': ['STATUS'],
  'card.submit': ['STATUS', ...METADATA],
  'card.complete': ['STATUS', ...METADATA],
  'card.begin-review': ['STATUS'],
  'card.request-revision': ['STATUS'],
  'card.approve': ['STATUS'],
  'card.cancel': ['STATUS'],
} as const satisfies Record<string, readonly WriteElement[]>;

/** Whether a command based on `expectedVersion` must refresh instead of running now. */
export function isStale(
  expectedVersion: number,
  currentVersion: number,
  later: readonly LaterChange[],
  writes: readonly WriteElement[],
): boolean {
  if (expectedVersion > currentVersion) return true;
  return later.some((change) =>
    writeSetOf(change).some((element) => writes.some((written) => overlaps(element, written))),
  );
}

/** Two elements overlap when equal, or when one is every attachment and the other one of them. */
function overlaps(a: WriteElement, b: WriteElement): boolean {
  const anyFile = (all: WriteElement, one: WriteElement) =>
    all === 'ATTACHMENT' && one.startsWith('ATTACHMENT:');
  return a === b || anyFile(a, b) || anyFile(b, a);
}

/**
 * The card's status at the command's base version: the status the first later change that moved
 * the card moved it from, or the current one when none did. A rule that depends on the status
 * uses it to tell a command that was valid at its base and is invalid now (STALE_REFRESH) from
 * one that was invalid already (its own refusal).
 */
export function statusAtBase(current: CardStatus, later: readonly LaterChange[]): CardStatus {
  return later.find((change) => change.fromStatus !== null)?.fromStatus ?? current;
}

/**
 * The card's assignments at the command's base version: for each role, the holder the first later
 * replacement of it replaced, or the current one when none did. A replacement uses it, as a status
 * rule uses statusAtBase, to tell a command valid at its base and invalid now from one that was
 * invalid already.
 */
export function assignmentsAtBase<
  T extends { assigneeUserId: string; reviewerUserId: string | null },
>(current: T, later: readonly LaterChange[]): T {
  const first = (role: AssignmentRole) =>
    later.flatMap((change) => change.replaced).find((row) => row.role === role)?.previousUserId;
  return {
    ...current,
    assigneeUserId: first('ASSIGNEE') ?? current.assigneeUserId,
    reviewerUserId: first('REVIEWER') ?? current.reviewerUserId,
  };
}

/**
 * 409 STALE_REFRESH when the command based on the version of its verified `context` overlaps a
 * change recorded after the context's last change sequence, or names a version the card never had.
 * Read under the card's row lock. Returns the changes recorded since, oldest first (none at the
 * current version).
 */
export async function refuseStale(
  db: PolicyDb,
  cardId: string,
  currentVersion: number,
  context: VerifiedContext,
  writes: readonly WriteElement[],
): Promise<readonly LaterChange[]> {
  const expectedVersion = context.version;
  if (expectedVersion === currentVersion) return [];
  const later =
    expectedVersion > currentVersion
      ? []
      : await db.$queryRaw<LaterChange[]>`
          SELECT ch.change_type::text AS "changeType", ch.from_status::text AS "fromStatus",
                 ARRAY(SELECT f.field::text FROM card_field_changes f
                        WHERE f.change_id = ch.id) AS fields,
                 ARRAY(SELECT a.role::text FROM card_assignment_changes a
                        WHERE a.change_id = ch.id) AS roles,
                 COALESCE((SELECT jsonb_agg(jsonb_build_object(
                                    'role', a.role, 'previousUserId', a.previous_user_id))
                             FROM card_assignment_changes a
                            WHERE a.change_id = ch.id AND a.previous_user_id IS NOT NULL),
                          '[]'::jsonb) AS replaced,
                 (SELECT a.id FROM attachments a
                   WHERE a.added_change_id = ch.id OR a.removed_change_id = ch.id) AS "attachmentId"
            FROM card_changes ch
           WHERE ch.card_id = ${cardId}::uuid
             AND ch.sequence > ${context.lastChangeSequence}
           ORDER BY ch.sequence`;
  if (isStale(expectedVersion, currentVersion, later, writes)) {
    throw new ApiException('STALE_REFRESH');
  }
  return later;
}
