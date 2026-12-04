// Steps 2 and 3 of conflict classification (System Design §4.8.2, ADR-0003). A command names the
// card version it was based on. At that version it runs normally. Behind it, the changes recorded
// since are read; when none of them wrote an element the command writes, the command runs on the
// current state. Any overlap, and an expected version above the card's, answers STALE_REFRESH:
// steps 4 and 5 (a dispute, or STALE_FINAL) need the observed context and the case, which do not
// exist yet.
//
// The later changes are read by `resulting_card_version`, which every change of the card write set
// advances; comment changes, which do not, write no element of it.
import type { AssignmentRole } from '@workaholyx/contracts';
import { ApiException } from '../../common/http/exception.filter';
import type { PolicyDb } from '../organizations/access';

const METADATA = ['TITLE', 'DESCRIPTION', 'DUE_AT', 'PRIORITY'] as const;

/** An element of the card write set: status, a metadata field, an assignment, the attachments. */
export type WriteElement = 'STATUS' | (typeof METADATA)[number] | AssignmentRole | 'ATTACHMENT';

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
  readonly fields: readonly string[];
  readonly roles: readonly string[];
}

/**
 * The elements a recorded change wrote. Every workflow transition, cancellation and deletion
 * request writes the status; a metadata edit writes the fields of its rows; a replacement the
 * roles of its rows; an attachment change the attachments (one element until commands carry
 * attachment IDs); a comment change none. A resolution, and any type not listed, counts as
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
      return ['ATTACHMENT'];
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
 * because the submission locks metadata").
 */
export const COMMAND_WRITE_SETS = {
  'card.start': ['STATUS'],
  'card.submit': ['STATUS', ...METADATA],
  'card.complete': ['STATUS', ...METADATA],
  'card.begin-review': ['STATUS'],
  'card.request-revision': ['STATUS'],
  'card.approve': ['STATUS'],
} as const satisfies Record<string, readonly WriteElement[]>;

/** Whether a command based on `expectedVersion` must refresh instead of running now. */
export function isStale(
  expectedVersion: number,
  currentVersion: number,
  later: readonly LaterChange[],
  writes: readonly WriteElement[],
): boolean {
  if (expectedVersion > currentVersion) return true;
  return later.some((change) => writeSetOf(change).some((element) => writes.includes(element)));
}

/**
 * 409 STALE_REFRESH when the command based on `expectedVersion` overlaps a change recorded since,
 * or names a version the card never had. Read under the card's row lock.
 */
export async function refuseStale(
  db: PolicyDb,
  cardId: string,
  currentVersion: number,
  expectedVersion: number,
  writes: readonly WriteElement[],
): Promise<void> {
  if (expectedVersion === currentVersion) return;
  const later =
    expectedVersion > currentVersion
      ? []
      : await db.$queryRaw<LaterChange[]>`
          SELECT ch.change_type::text AS "changeType",
                 ARRAY(SELECT f.field::text FROM card_field_changes f
                        WHERE f.change_id = ch.id) AS fields,
                 ARRAY(SELECT a.role::text FROM card_assignment_changes a
                        WHERE a.change_id = ch.id) AS roles
            FROM card_changes ch
           WHERE ch.card_id = ${cardId}::uuid
             AND ch.resulting_card_version > ${expectedVersion}`;
  if (isStale(expectedVersion, currentVersion, later, writes)) {
    throw new ApiException('STALE_REFRESH');
  }
}
