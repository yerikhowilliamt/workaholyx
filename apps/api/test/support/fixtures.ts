// Row fixtures for schema tests. Each inserts with raw SQL (no ORM), generates its UUIDv7 primary
// key with the application's generator (ERD §1.1) and returns the ID. They take any `pg` client, so
// a test can pass `schema.client` or a client that is inside a transaction. A fixture fills only
// what the schema needs; anything else a test cares about is an override or its own SQL.
import { randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { parseEnvironment } from '../../src/common/config/config.module';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { signContext } from '../../src/modules/cards/context-ref';

type Queryable = Pick<Client, 'query'>;

export interface UserOverrides {
  email?: string;
  name?: string;
}

/** Inserts a `users` row and returns its ID. The default email is unique per ID. */
export async function insertUser(
  client: Queryable,
  overrides: UserOverrides = {},
): Promise<string> {
  const id = uuidv7();
  await client.query('INSERT INTO users (id, email, name, updated_at) VALUES ($1, $2, $3, now())', [
    id,
    overrides.email ?? `user-${id}@example.test`,
    overrides.name ?? 'Test User',
  ]);
  return id;
}

export interface OrganizationOverrides {
  /** The creating user. When absent, a user is inserted with `insertUser`. */
  createdByUserId?: string;
  name?: string;
  description?: string | null;
}

/** Inserts an `organizations` row and returns its ID. */
export async function insertOrganization(
  client: Queryable,
  overrides: OrganizationOverrides = {},
): Promise<string> {
  const id = uuidv7();
  const createdByUserId = overrides.createdByUserId ?? (await insertUser(client));
  await client.query(
    `INSERT INTO organizations (id, name, description, created_by_user_id, updated_at)
     VALUES ($1, $2, $3, $4, now())`,
    [id, overrides.name ?? 'Test Organization', overrides.description ?? null, createdByUserId],
  );
  return id;
}

export interface WorkspaceOverrides {
  /** The parent organization. When absent, one is inserted with `insertOrganization`. */
  organizationId?: string;
  /** The creating user. When absent, a user is inserted with `insertUser`. */
  createdByUserId?: string;
  name?: string;
  description?: string | null;
  status?: 'PENDING_ACTIVATION' | 'ACTIVE';
  /** Must be set exactly when `status` is `ACTIVE`; the fixture does not fill it in. */
  activatedAt?: Date | null;
  reviewRequired?: boolean;
  firstCardCreatedAt?: Date | null;
  timezone?: string;
}

/**
 * Inserts a `workspaces` row and returns its ID. The defaults (`PENDING_ACTIVATION`, review
 * required, `UTC`) are values for tests; the schema itself has no defaults for them.
 */
export async function insertWorkspace(
  client: Queryable,
  overrides: WorkspaceOverrides = {},
): Promise<string> {
  const id = uuidv7();
  const createdByUserId = overrides.createdByUserId ?? (await insertUser(client));
  const organizationId =
    overrides.organizationId ?? (await insertOrganization(client, { createdByUserId }));
  await client.query(
    `INSERT INTO workspaces (id, organization_id, name, description, status, activated_at,
       review_required, first_card_created_at, timezone, created_by_user_id, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())`,
    [
      id,
      organizationId,
      overrides.name ?? 'Test Workspace',
      overrides.description ?? null,
      overrides.status ?? 'PENDING_ACTIVATION',
      overrides.activatedAt ?? null,
      overrides.reviewRequired ?? true,
      overrides.firstCardCreatedAt ?? null,
      overrides.timezone ?? 'UTC',
      createdByUserId,
    ],
  );
  return id;
}

export type Role = 'OWNER' | 'MEMBER';
export type MembershipStatus = 'ACTIVE' | 'DEACTIVATED' | 'ENDED';
export type MembershipEndReason = 'REMOVED' | 'LEFT' | 'ORGANIZATION_ENDED';
export type InvitationStatus =
  'PENDING' | 'ACCEPTED' | 'CANCELLED' | 'SUPERSEDED' | 'INVALIDATED' | 'EXPIRED';
export type MembershipEventType =
  | 'JOINED'
  | 'PROMOTED_TO_OWNER'
  | 'DEACTIVATED'
  | 'REACTIVATED'
  | 'REMOVED'
  | 'LEFT'
  | 'ENDED_BY_ORGANIZATION'
  | 'REVIEWER_GRANTED'
  | 'REVIEWER_REVOKED';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

async function organizationOfWorkspace(client: Queryable, workspaceId: string): Promise<string> {
  const result = await client.query<{ organization_id: string }>(
    'SELECT organization_id FROM workspaces WHERE id = $1',
    [workspaceId],
  );
  const row = result.rows[0];
  if (!row) throw new Error('fixture: workspace not found');
  return row.organization_id;
}

export interface OrganizationMembershipOverrides {
  /** When absent, an organization is inserted with `insertOrganization`. */
  organizationId?: string;
  /** When absent, a user is inserted with `insertUser`. */
  userId?: string;
  role?: Role;
  status?: MembershipStatus;
  /** Must be set exactly when `status` is `ENDED`; the fixture does not fill it in. */
  endReason?: MembershipEndReason | null;
  acceptedInvitationId?: string | null;
  joinedAt?: Date;
  deactivatedAt?: Date | null;
  /** Must be set exactly when `status` is `ENDED`; the fixture does not fill it in. */
  endedAt?: Date | null;
}

/** Inserts an `organization_memberships` row (one episode) and returns its ID. */
export async function insertOrganizationMembership(
  client: Queryable,
  overrides: OrganizationMembershipOverrides = {},
): Promise<string> {
  const id = uuidv7();
  const organizationId = overrides.organizationId ?? (await insertOrganization(client));
  const userId = overrides.userId ?? (await insertUser(client));
  await client.query(
    `INSERT INTO organization_memberships (id, organization_id, user_id, role, status, end_reason,
       accepted_invitation_id, joined_at, deactivated_at, ended_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      id,
      organizationId,
      userId,
      overrides.role ?? 'MEMBER',
      overrides.status ?? 'ACTIVE',
      overrides.endReason ?? null,
      overrides.acceptedInvitationId ?? null,
      overrides.joinedAt ?? new Date(),
      overrides.deactivatedAt ?? null,
      overrides.endedAt ?? null,
    ],
  );
  return id;
}

export interface InvitationOverrides {
  /**
   * When absent: the organization of `workspaceId` if that is given, otherwise a new organization.
   * Pass both to build an invitation whose workspace belongs to another organization.
   */
  organizationId?: string;
  /** NULL (the default) is an organization invitation. */
  workspaceId?: string | null;
  email?: string;
  role?: Role;
  /** When absent, a user is inserted with `insertUser`. */
  inviterUserId?: string;
  /** A random 32-byte value when absent (a test value, not a derived token). */
  tokenVerifier?: Buffer;
  tokenKeyVersion?: number;
  status?: InvitationStatus;
  expiresAt?: Date;
  replacesInvitationId?: string | null;
  /** Must be set together with `acceptedAt`. */
  acceptedByUserId?: string | null;
  acceptedAt?: Date | null;
  closedAt?: Date | null;
}

/** Inserts an `invitations` row and returns its ID. The default email is unique per ID. */
export async function insertInvitation(
  client: Queryable,
  overrides: InvitationOverrides = {},
): Promise<string> {
  const id = uuidv7();
  const workspaceId = overrides.workspaceId ?? null;
  const organizationId =
    overrides.organizationId ??
    (workspaceId === null
      ? await insertOrganization(client)
      : await organizationOfWorkspace(client, workspaceId));
  const inviterUserId = overrides.inviterUserId ?? (await insertUser(client));
  await client.query(
    `INSERT INTO invitations (id, organization_id, workspace_id, email, role, inviter_user_id,
       token_verifier, token_key_version, status, expires_at, replaces_invitation_id,
       accepted_by_user_id, accepted_at, closed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      id,
      organizationId,
      workspaceId,
      overrides.email ?? `invitee-${id}@example.test`,
      overrides.role ?? 'MEMBER',
      inviterUserId,
      overrides.tokenVerifier ?? randomBytes(32),
      overrides.tokenKeyVersion ?? 1,
      overrides.status ?? 'PENDING',
      overrides.expiresAt ?? new Date(Date.now() + SEVEN_DAYS_MS),
      overrides.replacesInvitationId ?? null,
      overrides.acceptedByUserId ?? null,
      overrides.acceptedAt ?? null,
      overrides.closedAt ?? null,
    ],
  );
  return id;
}

export interface WorkspaceMembershipOverrides {
  /** When absent, a workspace is inserted (in `organizationId` if that is given). */
  workspaceId?: string;
  /** When absent: the organization of `workspaceId` if that is given, otherwise a new one. */
  organizationId?: string;
  /** When absent, a user is inserted with `insertUser`. */
  userId?: string;
  /** When absent, an organization episode for `organizationId` and `userId` is inserted. */
  organizationMembershipId?: string;
  /**
   * When absent, an `ACCEPTED` workspace invitation in the organization of the workspace is
   * inserted. Pass your own when `organizationId` and `workspaceId` disagree.
   */
  acceptedInvitationId?: string;
  role?: Role;
  reviewerEligible?: boolean;
  status?: MembershipStatus;
  /** Must be set exactly when `status` is `ENDED`; the fixture does not fill it in. */
  endReason?: MembershipEndReason | null;
  joinedAt?: Date;
  deactivatedAt?: Date | null;
  /** Must be set exactly when `status` is `ENDED`; the fixture does not fill it in. */
  endedAt?: Date | null;
}

/**
 * Inserts a `workspace_memberships` row (one episode) with the rows it must reference, and
 * returns its ID. The defaults give a consistent episode; every override can break one link.
 */
export async function insertWorkspaceMembership(
  client: Queryable,
  overrides: WorkspaceMembershipOverrides = {},
): Promise<string> {
  const id = uuidv7();
  const userId = overrides.userId ?? (await insertUser(client));
  let workspaceId = overrides.workspaceId;
  let organizationId = overrides.organizationId;
  if (workspaceId === undefined) {
    organizationId ??= await insertOrganization(client);
    workspaceId = await insertWorkspace(client, { organizationId });
  } else {
    organizationId ??= await organizationOfWorkspace(client, workspaceId);
  }
  const organizationMembershipId =
    overrides.organizationMembershipId ??
    (await insertOrganizationMembership(client, { organizationId, userId }));
  const acceptedInvitationId =
    overrides.acceptedInvitationId ??
    (await insertInvitation(client, {
      workspaceId,
      role: overrides.role ?? 'MEMBER',
      status: 'ACCEPTED',
      acceptedByUserId: userId,
      acceptedAt: new Date(),
    }));
  await client.query(
    `INSERT INTO workspace_memberships (id, workspace_id, organization_id, user_id,
       organization_membership_id, role, reviewer_eligible, status, end_reason,
       accepted_invitation_id, joined_at, deactivated_at, ended_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now())`,
    [
      id,
      workspaceId,
      organizationId,
      userId,
      organizationMembershipId,
      overrides.role ?? 'MEMBER',
      overrides.reviewerEligible ?? false,
      overrides.status ?? 'ACTIVE',
      overrides.endReason ?? null,
      acceptedInvitationId,
      overrides.joinedAt ?? new Date(),
      overrides.deactivatedAt ?? null,
      overrides.endedAt ?? null,
    ],
  );
  return id;
}

export interface MembershipEventOverrides {
  /** When both episode IDs are absent, an organization episode is inserted. */
  organizationMembershipId?: string | null;
  workspaceMembershipId?: string | null;
  /** When absent, a user is inserted with `insertUser`. */
  actorUserId?: string;
  eventType?: MembershipEventType;
  /** Must be set exactly when `eventType` is `PROMOTED_TO_OWNER`; the fixture does not fill it in. */
  invitationId?: string | null;
  occurredAt?: Date;
}

/** Inserts a `membership_events` row and returns its ID. */
export async function insertMembershipEvent(
  client: Queryable,
  overrides: MembershipEventOverrides = {},
): Promise<string> {
  const id = uuidv7();
  const organizationMembershipId =
    overrides.organizationMembershipId ??
    (overrides.workspaceMembershipId == null ? await insertOrganizationMembership(client) : null);
  const actorUserId = overrides.actorUserId ?? (await insertUser(client));
  await client.query(
    `INSERT INTO membership_events (id, organization_membership_id, workspace_membership_id,
       actor_user_id, event_type, invitation_id, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      organizationMembershipId,
      overrides.workspaceMembershipId ?? null,
      actorUserId,
      overrides.eventType ?? 'JOINED',
      overrides.invitationId ?? null,
      overrides.occurredAt ?? new Date(),
    ],
  );
  return id;
}

export type BoardStatus = 'ACTIVE' | 'ARCHIVED';
export type CardStatus =
  'TO_DO' | 'IN_PROGRESS' | 'AWAITING_REVIEW' | 'IN_REVIEW' | 'DONE' | 'CANCELLED';
export type CardChangeType =
  | 'CREATED'
  | 'STARTED'
  | 'SUBMITTED'
  | 'COMPLETED'
  | 'REVIEW_STARTED'
  | 'REVISION_REQUESTED'
  | 'APPROVED'
  | 'CANCELLED'
  | 'METADATA_EDITED'
  | 'ASSIGNMENT_REPLACED'
  | 'ATTACHMENT_ADDED'
  | 'ATTACHMENT_REMOVED'
  | 'COMMENT_EDITED'
  | 'COMMENT_DELETED'
  | 'DELETION_REQUESTED'
  | 'RESOLUTION_APPLIED';
export type ChangeFinality =
  'OPEN' | 'UNDER_CASE' | 'FINAL' | 'RESOLVED' | 'SUPERSEDED' | 'NOT_APPLICABLE';

export interface BoardOverrides {
  /** When absent, a workspace is inserted with `insertWorkspace`. */
  workspaceId?: string;
  /** When absent, a user is inserted with `insertUser`. */
  createdByUserId?: string;
  name?: string;
  description?: string | null;
  status?: BoardStatus;
  /** Must be set together with `archivedByUserId`; the fixture does not fill it in. */
  archivedAt?: Date | null;
  archivedByUserId?: string | null;
}

/** Inserts a `boards` row (`ACTIVE` by default) and returns its ID. */
export async function insertBoard(
  client: Queryable,
  overrides: BoardOverrides = {},
): Promise<string> {
  const id = uuidv7();
  const createdByUserId = overrides.createdByUserId ?? (await insertUser(client));
  const workspaceId = overrides.workspaceId ?? (await insertWorkspace(client, { createdByUserId }));
  await client.query(
    `INSERT INTO boards (id, workspace_id, name, description, status, archived_at,
       archived_by_user_id, created_by_user_id, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())`,
    [
      id,
      workspaceId,
      overrides.name ?? 'Test Board',
      overrides.description ?? null,
      overrides.status ?? 'ACTIVE',
      overrides.archivedAt ?? null,
      overrides.archivedByUserId ?? null,
      createdByUserId,
    ],
  );
  return id;
}

const DISPUTE_WINDOW_MS = (168 * 60 * 60 + 60) * 1000;

export interface CardChangeOverrides {
  /** The card the change belongs to. When absent, a card is inserted with `insertCard`. */
  cardId?: string;
  /** The row's own ID, for a test that points another row at it. */
  id?: string;
  /** When absent, the next free sequence of the card (1 for a new card). */
  sequence?: number;
  changeType?: CardChangeType;
  /** When absent, a user is inserted with `insertUser`. */
  actorUserId?: string;
  fromStatus?: CardStatus | null;
  toStatus?: CardStatus | null;
  /**
   * The file an attachment change names. The file must exist by COMMIT, so a change of that kind
   * is inserted with its file by `insertAttachment`, not here: this field is for a test that holds
   * a transaction.
   */
  attachmentId?: string | null;
  /** Required exactly for `SUBMITTED` and `COMPLETED`; the fixture does not fill it in. */
  workSummary?: string | null;
  /** Required exactly for `REVISION_REQUESTED` and `CANCELLED`; the fixture does not fill it in. */
  reason?: string | null;
  baseCardVersion?: number;
  resultingCardVersion?: number;
  persistedAt?: Date;
  /** NULL exactly for `RESOLUTION_APPLIED`; the default is `persistedAt` plus 168 h and 60 s. */
  disputeClosesAt?: Date | null;
  anchorVerified?: boolean;
  /** `NOT_APPLICABLE` exactly for `RESOLUTION_APPLIED`; the default is `OPEN`. */
  finality?: ChangeFinality;
  finalizedAt?: Date | null;
  supersededByChangeId?: string | null;
}

/**
 * Inserts a `card_changes` row and returns its ID. The defaults give a `CREATED` change with an
 * open window; the checks tie several columns to `changeType`, so a test that changes the type
 * passes the matching columns too.
 */
export async function insertCardChange(
  client: Queryable,
  overrides: CardChangeOverrides = {},
): Promise<string> {
  const id = overrides.id ?? uuidv7();
  const cardId = overrides.cardId ?? (await insertCard(client)).cardId;
  const actorUserId = overrides.actorUserId ?? (await insertUser(client));
  let sequence = overrides.sequence;
  if (sequence === undefined) {
    const next = await client.query<{ next: string }>(
      'SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM card_changes WHERE card_id = $1',
      [cardId],
    );
    sequence = Number(next.rows[0]?.next ?? 1);
  }
  const persistedAt = overrides.persistedAt ?? new Date();
  const disputeClosesAt =
    overrides.disputeClosesAt === undefined
      ? new Date(persistedAt.getTime() + DISPUTE_WINDOW_MS)
      : overrides.disputeClosesAt;
  await client.query(
    `INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id, from_status,
       to_status, work_summary, reason, base_card_version, resulting_card_version, persisted_at,
       dispute_closes_at, anchor_verified, finality, finalized_at, superseded_by_change_id,
       attachment_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
    [
      id,
      cardId,
      sequence,
      overrides.changeType ?? 'CREATED',
      actorUserId,
      overrides.fromStatus ?? null,
      overrides.toStatus ?? null,
      overrides.workSummary ?? null,
      overrides.reason ?? null,
      overrides.baseCardVersion ?? 0,
      overrides.resultingCardVersion ?? 0,
      persistedAt,
      disputeClosesAt,
      overrides.anchorVerified ?? false,
      overrides.finality ?? 'OPEN',
      overrides.finalizedAt ?? null,
      overrides.supersededByChangeId ?? null,
      overrides.attachmentId ?? null,
    ],
  );
  return id;
}

export interface ChangeWindow {
  readonly disputeClosesAt?: Date;
  readonly anchorVerified?: boolean;
  readonly finality?: ChangeFinality;
}

/**
 * Moves a change's dispute window or settles it, for a test of what a command does at the edge of
 * the window (System Design §4.4) or after the change is final. `FINAL` needs a verified anchor,
 * which the fixture sets too unless the test says otherwise.
 */
export async function setChangeWindow(
  client: Queryable,
  changeId: string,
  window: ChangeWindow,
): Promise<void> {
  const final = window.finality === 'FINAL';
  await client.query(
    `UPDATE card_changes
        SET dispute_closes_at = COALESCE($2, dispute_closes_at),
            anchor_verified = COALESCE($3, anchor_verified),
            finality = COALESCE($4::change_finality, finality),
            finalized_at = CASE WHEN $4::change_finality IN ('FINAL', 'RESOLVED') THEN now()
                                ELSE finalized_at END
      WHERE id = $1`,
    [
      changeId,
      window.disputeClosesAt ?? null,
      window.anchorVerified ?? (final ? true : null),
      window.finality ?? null,
    ],
  );
}

export interface CardOverrides {
  /** When absent, a board is inserted with `insertBoard`. */
  boardId?: string;
  /** When absent: the workspace of `boardId` if that is given, otherwise the new board's. */
  workspaceId?: string;
  title?: string;
  description?: string | null;
  status?: CardStatus;
  revisionRequested?: boolean;
  /** When absent, one after the highest position of the same board and status. */
  columnPosition?: number;
  /** Must be set when `status` is `DONE`; the fixture does not fill it in. */
  effectiveCompletedAt?: Date | null;
  /** When absent, a user is inserted with `insertUser`. */
  assigneeUserId?: string;
  reviewerUserId?: string | null;
  /** The creating user, who is also the actor of the `CREATED` change. */
  createdByUserId?: string;
}

/**
 * Inserts a `cards` row and its `CREATED` change (sequence 1), card first and change second, and
 * returns both IDs. A `TO_DO` card needs no outcome change; a test that needs a `DONE` or
 * `CANCELLED` card writes its own SQL, because the outcome change and the card must be inserted
 * in one transaction.
 */
export async function insertCard(
  client: Queryable,
  overrides: CardOverrides = {},
): Promise<{ cardId: string; changeId: string }> {
  const id = uuidv7();
  const createdByUserId = overrides.createdByUserId ?? (await insertUser(client));
  const boardId = overrides.boardId ?? (await insertBoard(client, { createdByUserId }));
  let workspaceId = overrides.workspaceId;
  if (workspaceId === undefined) {
    const board = await client.query<{ workspace_id: string }>(
      'SELECT workspace_id FROM boards WHERE id = $1',
      [boardId],
    );
    const row = board.rows[0];
    if (!row) throw new Error('fixture: board not found');
    workspaceId = row.workspace_id;
  }
  const status = overrides.status ?? 'TO_DO';
  let columnPosition = overrides.columnPosition;
  if (columnPosition === undefined) {
    const next = await client.query<{ next: number }>(
      `SELECT COALESCE(MAX(column_position), 0) + 1 AS next
         FROM cards WHERE board_id = $1 AND status = $2`,
      [boardId, status],
    );
    columnPosition = next.rows[0]?.next ?? 1;
  }
  const assigneeUserId = overrides.assigneeUserId ?? (await insertUser(client));
  await client.query(
    `INSERT INTO cards (id, board_id, workspace_id, title, description, status,
       revision_requested, column_position, effective_completed_at, assignee_user_id,
       reviewer_user_id, created_by_user_id, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())`,
    [
      id,
      boardId,
      workspaceId,
      overrides.title ?? 'Test Card',
      overrides.description ?? null,
      status,
      overrides.revisionRequested ?? false,
      columnPosition,
      overrides.effectiveCompletedAt ?? null,
      assigneeUserId,
      overrides.reviewerUserId ?? null,
      createdByUserId,
    ],
  );
  const changeId = await insertCardChange(client, {
    cardId: id,
    sequence: 1,
    changeType: 'CREATED',
    actorUserId: createdByUserId,
  });
  return { cardId: id, changeId };
}

/**
 * How the outcome change of a finished card stands. `FINAL` and `RESOLVED` are settled; `RESOLUTION`
 * is a `RESOLUTION_APPLIED` change, which has no window; the rest are not final: `OPEN` has a
 * window still running, `OPEN_PAST_VERIFIED` and `OPEN_PAST_UNVERIFIED` a window that has closed
 * with no finalizer run yet (the second with an anchor that was never verified, V-16), and
 * `UNDER_CASE` is held by a case.
 */
export type OutcomeKind =
  | 'FINAL'
  | 'RESOLVED'
  | 'RESOLUTION'
  | 'OPEN'
  | 'OPEN_PAST_VERIFIED'
  | 'OPEN_PAST_UNVERIFIED'
  | 'UNDER_CASE';

export interface FinishedCardOverrides {
  boardId: string;
  workspaceId: string;
  /** The assignee, creator and actor of every change. */
  userId: string;
  /** Default `CANCELLED`. A `DONE` card is approved. */
  status?: 'DONE' | 'CANCELLED';
  /** Default `FINAL`. */
  outcome?: OutcomeKind;
}

/**
 * Inserts a `DONE` or `CANCELLED` card with its `CREATED` change and its outcome change, which the
 * card names (`outcome_change_id`), in one transaction that this fixture opens and commits: the
 * client must not be inside one. A `RESOLUTION` outcome also gets the closed case and the decision
 * its change names. Returns the card and its outcome change.
 */
export async function insertFinishedCard(
  client: Queryable,
  overrides: FinishedCardOverrides,
): Promise<{ cardId: string; outcomeChangeId: string }> {
  const { boardId, workspaceId, userId } = overrides;
  const status = overrides.status ?? 'CANCELLED';
  const outcome = overrides.outcome ?? 'FINAL';
  const cardId = uuidv7();
  const outcomeChangeId = uuidv7();
  const day = 24 * 60 * 60 * 1000;
  const past = new Date(Date.now() - 8 * day);
  const settled =
    outcome === 'FINAL' || outcome === 'RESOLVED'
      ? {
          persistedAt: past,
          disputeClosesAt: new Date(Date.now() - day),
          anchorVerified: outcome === 'FINAL',
          finality: outcome,
          finalizedAt: new Date(),
        }
      : null;
  const open = {
    OPEN: {},
    OPEN_PAST_VERIFIED: {
      persistedAt: past,
      disputeClosesAt: new Date(Date.now() - day),
      anchorVerified: true,
    },
    OPEN_PAST_UNVERIFIED: { persistedAt: past, disputeClosesAt: new Date(Date.now() - day) },
    UNDER_CASE: { finality: 'UNDER_CASE' as const },
  } as const;
  await client.query('BEGIN');
  try {
    const position = await client.query<{ next: number }>(
      `SELECT COALESCE(MAX(column_position), 0) + 1 AS next
         FROM cards WHERE board_id = $1 AND status = $2`,
      [boardId, status],
    );
    await client.query(
      `INSERT INTO cards (id, board_id, workspace_id, title, status, column_position,
         effective_completed_at, assignee_user_id, created_by_user_id, outcome_change_id, updated_at)
       VALUES ($1, $2, $3, 'Test Card', $4, $5, $6, $7, $7, $8, now())`,
      [
        cardId,
        boardId,
        workspaceId,
        status,
        position.rows[0]?.next ?? 1,
        status === 'DONE' ? new Date() : null,
        userId,
        outcomeChangeId,
      ],
    );
    await insertCardChange(client, { cardId, sequence: 1, actorUserId: userId });
    if (outcome === 'RESOLUTION') {
      const decisionId = uuidv7();
      const caseId = uuidv7();
      await client.query(
        `INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id, decision_id,
           base_card_version, resulting_card_version, persisted_at, dispute_closes_at, finality)
         VALUES ($1, $2, 2, 'RESOLUTION_APPLIED', $3, $4, 0, 0, now(), NULL, 'NOT_APPLICABLE')`,
        [outcomeChangeId, cardId, userId, decisionId],
      );
      await insertDisputeCase(client, {
        id: caseId,
        cardId,
        status: 'CLOSED',
        closedAt: new Date(),
      });
      await insertDisputeDecision(client, { id: decisionId, caseId, decidedByUserId: userId });
    } else {
      await insertCardChange(client, {
        id: outcomeChangeId,
        cardId,
        sequence: 2,
        actorUserId: userId,
        ...(status === 'DONE'
          ? { changeType: 'APPROVED', fromStatus: 'IN_REVIEW', toStatus: 'DONE' }
          : {
              changeType: 'CANCELLED',
              fromStatus: 'TO_DO',
              toStatus: 'CANCELLED',
              reason: 'Fixture',
            }),
        ...(settled ?? open[outcome as keyof typeof open]),
      });
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
  return { cardId, outcomeChangeId };
}

export type CardField = 'TITLE' | 'DESCRIPTION' | 'DUE_AT' | 'PRIORITY';
export type AssignmentRole = 'ASSIGNEE' | 'REVIEWER';
export type ReplacementReason =
  | 'INITIAL'
  | 'MEMBER_LEFT'
  | 'MEMBER_REMOVED'
  | 'MEMBER_DEACTIVATED'
  | 'REVIEWER_ELIGIBILITY_REVOKED';

export interface CardFieldChangeOverrides {
  /** The change the row belongs to. When absent, a card is inserted and its `CREATED` change used. */
  changeId?: string;
  field?: CardField;
  /** A JSON text (`'"old"'`), `null` for SQL NULL; the fixture casts it to `jsonb`. */
  beforeValue?: string | null;
  afterValue?: string | null;
}

/** Inserts a `card_field_changes` row (`TITLE` by default) and returns its change ID and field. */
export async function insertCardFieldChange(
  client: Queryable,
  overrides: CardFieldChangeOverrides = {},
): Promise<{ changeId: string; field: CardField }> {
  const changeId = overrides.changeId ?? (await insertCard(client)).changeId;
  const field = overrides.field ?? 'TITLE';
  await client.query(
    `INSERT INTO card_field_changes (change_id, field, before_value, after_value)
     VALUES ($1, $2, $3::jsonb, $4::jsonb)`,
    [changeId, field, overrides.beforeValue ?? '"before"', overrides.afterValue ?? '"after"'],
  );
  return { changeId, field };
}

export interface CardAssignmentChangeOverrides {
  /** The change the row belongs to. When absent, a card is inserted and its `CREATED` change used. */
  changeId?: string;
  role?: AssignmentRole;
  /** NULL for `INITIAL`; the fixture does not fill it in. */
  previousUserId?: string | null;
  /** When absent, a user is inserted with `insertUser`. */
  newUserId?: string;
  reason?: ReplacementReason;
}

/** Inserts a `card_assignment_changes` row (an `INITIAL` `ASSIGNEE` by default) and returns its key. */
export async function insertCardAssignmentChange(
  client: Queryable,
  overrides: CardAssignmentChangeOverrides = {},
): Promise<{ changeId: string; role: AssignmentRole }> {
  const changeId = overrides.changeId ?? (await insertCard(client)).changeId;
  const role = overrides.role ?? 'ASSIGNEE';
  const newUserId = overrides.newUserId ?? (await insertUser(client));
  await client.query(
    `INSERT INTO card_assignment_changes (change_id, role, previous_user_id, new_user_id, reason)
     VALUES ($1, $2, $3, $4, $5)`,
    [changeId, role, overrides.previousUserId ?? null, newUserId, overrides.reason ?? 'INITIAL'],
  );
  return { changeId, role };
}

export interface CommentOverrides {
  /** When absent, a card is inserted with `insertCard`. */
  cardId?: string;
  /** When absent, a user is inserted with `insertUser`. */
  authorUserId?: string;
  /** The text of version 1. */
  body?: string;
  deletedAt?: Date | null;
}

/**
 * Inserts a `comments` row with `current_version_no` 1 and its version 1, comment first and version
 * second (autocommit-safe), and returns both IDs. Creating a comment records no card change (ERD §2.3).
 */
export async function insertComment(
  client: Queryable,
  overrides: CommentOverrides = {},
): Promise<{ commentId: string; versionId: string; cardId: string; authorUserId: string }> {
  const commentId = uuidv7();
  const cardId = overrides.cardId ?? (await insertCard(client)).cardId;
  const authorUserId = overrides.authorUserId ?? (await insertUser(client));
  await client.query(
    `INSERT INTO comments (id, card_id, author_user_id, current_version_no, deleted_at)
     VALUES ($1, $2, $3, 1, $4)`,
    [commentId, cardId, authorUserId, overrides.deletedAt ?? null],
  );
  const versionId = await insertCommentVersion(client, {
    commentId,
    versionNo: 1,
    body: overrides.body,
  });
  return { commentId, versionId, cardId, authorUserId };
}

export interface CommentVersionOverrides {
  /** When absent, a comment is inserted with `insertComment`. */
  commentId?: string;
  /** When absent, one after the highest version of the comment. */
  versionNo?: number;
  body?: string;
}

/** Inserts a `comment_versions` row and returns its ID. It does not touch `comments.current_version_no`. */
export async function insertCommentVersion(
  client: Queryable,
  overrides: CommentVersionOverrides = {},
): Promise<string> {
  const id = uuidv7();
  const commentId = overrides.commentId ?? (await insertComment(client)).commentId;
  let versionNo = overrides.versionNo;
  if (versionNo === undefined) {
    const next = await client.query<{ next: number }>(
      'SELECT COALESCE(MAX(version_no), 0) + 1 AS next FROM comment_versions WHERE comment_id = $1',
      [commentId],
    );
    versionNo = next.rows[0]?.next ?? 1;
  }
  await client.query(
    'INSERT INTO comment_versions (id, comment_id, version_no, body) VALUES ($1, $2, $3, $4)',
    [id, commentId, versionNo, overrides.body ?? 'Test comment'],
  );
  return id;
}

export interface CommentChangeOverrides {
  /** The card the change belongs to; it must be the comment's card for a consistent history. */
  cardId: string;
  commentId: string;
  /** Required for `COMMENT_EDITED`; the fixture does not fill it in. */
  commentVersionId?: string | null;
  changeType?: 'COMMENT_EDITED' | 'COMMENT_DELETED';
  /** When absent, the next free sequence of the card. */
  sequence?: number;
  /** When absent, a user is inserted with `insertUser`. */
  actorUserId?: string;
}

/**
 * Inserts a `COMMENT_EDITED` (default) or `COMMENT_DELETED` change with an open window and returns
 * its ID. `insertCardChange` stays as in B1.5 and has no comment columns.
 */
export async function insertCommentChange(
  client: Queryable,
  overrides: CommentChangeOverrides,
): Promise<string> {
  const id = uuidv7();
  const actorUserId = overrides.actorUserId ?? (await insertUser(client));
  let sequence = overrides.sequence;
  if (sequence === undefined) {
    const next = await client.query<{ next: string }>(
      'SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM card_changes WHERE card_id = $1',
      [overrides.cardId],
    );
    sequence = Number(next.rows[0]?.next ?? 1);
  }
  const persistedAt = new Date();
  await client.query(
    `INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id, comment_id,
       comment_version_id, base_card_version, resulting_card_version, persisted_at,
       dispute_closes_at, finality)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 0, $8, $9, 'OPEN')`,
    [
      id,
      overrides.cardId,
      sequence,
      overrides.changeType ?? 'COMMENT_EDITED',
      actorUserId,
      overrides.commentId,
      overrides.commentVersionId ?? null,
      persistedAt,
      new Date(persistedAt.getTime() + DISPUTE_WINDOW_MS),
    ],
  );
  return id;
}

export type UploadAttemptStatus = 'ISSUED' | 'STORED' | 'FINALIZED' | 'REJECTED' | 'EXPIRED';
export type AttachmentState = 'ACTIVE' | 'REMOVED' | 'PURGED';

export interface UploadAttemptOverrides {
  /** The row's own ID, for a test that points another row at it. */
  id?: string;
  /** When absent, a card is inserted with `insertCard`. */
  cardId?: string;
  /** When absent, a user is inserted with `insertUser`. */
  actorUserId?: string;
  /** The default is `uploads/cards/{cardId}/{attemptId}` (ERD §2.4). */
  tempObjectKey?: string;
  declaredFilename?: string;
  status?: UploadAttemptStatus;
  /** The default is 15 minutes from now (ERD §2.4). */
  expiresAt?: Date;
}

/** Inserts an `upload_attempts` row (`ISSUED` by default) and returns its ID and card ID. */
export async function insertUploadAttempt(
  client: Queryable,
  overrides: UploadAttemptOverrides = {},
): Promise<{ uploadAttemptId: string; cardId: string }> {
  const id = overrides.id ?? uuidv7();
  const cardId = overrides.cardId ?? (await insertCard(client)).cardId;
  const actorUserId = overrides.actorUserId ?? (await insertUser(client));
  await client.query(
    `INSERT INTO upload_attempts (id, card_id, actor_user_id, temp_object_key, declared_filename,
       status, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      cardId,
      actorUserId,
      overrides.tempObjectKey ?? `uploads/cards/${cardId}/${id}`,
      overrides.declaredFilename ?? 'notes.txt',
      overrides.status ?? 'ISSUED',
      overrides.expiresAt ?? new Date(Date.now() + 15 * 60 * 1000),
    ],
  );
  return { uploadAttemptId: id, cardId };
}

export interface AttachmentOverrides {
  /** The row's own ID, for a test that points another row at it. */
  id?: string;
  /** When absent: the card of `uploadAttemptId` or `addedChangeId` if given, otherwise a new card. */
  cardId?: string;
  /** When absent, a `FINALIZED` upload attempt is inserted for the card. */
  uploadAttemptId?: string;
  originalFilename?: string;
  /** Must be one of the nine allowlisted types (ERD §2.4); the default is `text/plain`. */
  contentType?: string;
  sizeBytes?: number;
  /** The default is `attachments/cards/{cardId}/{attachmentId}` (ERD §2.4). */
  objectKey?: string;
  state?: AttachmentState;
  /**
   * When absent, an `ATTACHMENT_ADDED` change naming this file is inserted with it, in one
   * statement: the change and the file point at each other, and a change naming a file that does
   * not exist yet is refused at COMMIT. A change passed here must already name this file.
   */
  addedChangeId?: string;
  /** Required exactly when `state` is not `ACTIVE`; the fixture does not fill it in. */
  removedChangeId?: string | null;
  /**
   * Inserts an `ATTACHMENT_REMOVED` change naming this file with it and sets `removedChangeId` to
   * it, for a `REMOVED` or `PURGED` file; the change's ID is returned as `removedChangeId`.
   */
  withRemoval?: boolean;
  purgedAt?: Date | null;
}

/** Inserts an `attachments` row (`ACTIVE` by default) and returns its IDs. */
export async function insertAttachment(
  client: Queryable,
  overrides: AttachmentOverrides = {},
): Promise<{
  attachmentId: string;
  cardId: string;
  uploadAttemptId: string;
  addedChangeId: string;
  removedChangeId: string | null;
}> {
  const id = overrides.id ?? uuidv7();
  const cardId = overrides.cardId ?? (await insertCard(client)).cardId;
  const uploadAttemptId =
    overrides.uploadAttemptId ??
    (await insertUploadAttempt(client, { cardId, status: 'FINALIZED' })).uploadAttemptId;
  const addedChangeId = overrides.addedChangeId ?? uuidv7();
  const removedChangeId = overrides.withRemoval ? uuidv7() : (overrides.removedChangeId ?? null);
  const changes: { id: string; type: string }[] = [];
  if (overrides.addedChangeId === undefined) {
    changes.push({ id: addedChangeId, type: 'ATTACHMENT_ADDED' });
  }
  if (overrides.withRemoval && removedChangeId !== null) {
    changes.push({ id: removedChangeId, type: 'ATTACHMENT_REMOVED' });
  }
  const next = await client.query<{ next: string }>(
    'SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM card_changes WHERE card_id = $1',
    [cardId],
  );
  const firstSequence = Number(next.rows[0]?.next ?? 1);
  const actorUserId = changes.length > 0 ? await insertUser(client) : null;
  // One statement: the changes name the file and the file names the changes, so each side is
  // checked at the statement's own COMMIT, whether or not the caller holds a transaction.
  await client.query(
    `WITH new_file AS (
       INSERT INTO attachments (id, card_id, upload_attempt_id, original_filename, content_type,
         size_bytes, object_key, state, added_change_id, removed_change_id, purged_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)),
     new_changes AS (
       INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id, attachment_id,
         base_card_version, resulting_card_version, persisted_at, dispute_closes_at, finality)
       SELECT change.id, $2, $12::bigint + change.position, change.type::card_change_type, $15,
              $1, 0, 0, now(), now() + interval '168 hours 60 seconds', 'OPEN'
         FROM unnest($13::uuid[], $14::text[]) WITH ORDINALITY AS change(id, type, position))
     SELECT 1`,
    [
      id,
      cardId,
      uploadAttemptId,
      overrides.originalFilename ?? 'notes.txt',
      overrides.contentType ?? 'text/plain',
      overrides.sizeBytes ?? 1024,
      overrides.objectKey ?? `attachments/cards/${cardId}/${id}`,
      overrides.state ?? 'ACTIVE',
      addedChangeId,
      removedChangeId,
      overrides.purgedAt ?? null,
      firstSequence - 1,
      changes.map((change) => change.id),
      changes.map((change) => change.type),
      actorUserId,
    ],
  );
  return { attachmentId: id, cardId, uploadAttemptId, addedChangeId, removedChangeId };
}

export type DisputeOrigin = 'AUTOMATIC_CONFLICT' | 'MANUAL';
export type DisputeCaseStatus = 'OPEN' | 'CLOSED';
export type ObjectionKind = 'CONFLICT_PROPOSAL' | 'MANUAL_OBJECTION';
export type ObjectionStatus = 'ACCEPTED' | 'RESOLVED';

export interface DisputeCaseOverrides {
  /** The row's own ID, for a test that points another row at it. */
  id?: string;
  /** When absent, a card is inserted with `insertCard`. */
  cardId?: string;
  origin?: DisputeOrigin;
  status?: DisputeCaseStatus;
  handlerUserId?: string | null;
  caseRevision?: number;
  /** Must be set exactly when `status` is `CLOSED`; the fixture does not fill it in. */
  closedAt?: Date | null;
}

/** Inserts a `dispute_cases` row (a `MANUAL`, `OPEN` case by default) and returns its ID and card ID. */
export async function insertDisputeCase(
  client: Queryable,
  overrides: DisputeCaseOverrides = {},
): Promise<{ caseId: string; cardId: string }> {
  const id = overrides.id ?? uuidv7();
  const cardId = overrides.cardId ?? (await insertCard(client)).cardId;
  await client.query(
    `INSERT INTO dispute_cases (id, card_id, origin, status, handler_user_id, case_revision, closed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      cardId,
      overrides.origin ?? 'MANUAL',
      overrides.status ?? 'OPEN',
      overrides.handlerUserId ?? null,
      overrides.caseRevision ?? 0,
      overrides.closedAt ?? null,
    ],
  );
  return { caseId: id, cardId };
}

export interface DisputeObjectionOverrides {
  /** The row's own ID, for a test that points another row at it. */
  id?: string;
  /** When absent, an `OPEN` case is inserted with `insertDisputeCase`. */
  caseId?: string;
  kind?: ObjectionKind;
  /** When absent, the `CREATED` change of the case's card. */
  targetChangeId?: string;
  /** When absent, a user is inserted with `insertUser`. */
  submittedByUserId?: string;
  registeredAt?: Date;
  /** Absent: filled for `MANUAL_OBJECTION`, NULL otherwise. `null` is SQL NULL. */
  reason?: string | null;
  /** Absent: filled for `MANUAL_OBJECTION`, NULL otherwise. `null` is SQL NULL. */
  expectedOutcome?: string | null;
  /** A JSON text. Absent: `{}` for `CONFLICT_PROPOSAL`, NULL otherwise. `null` is SQL NULL. */
  proposedCommand?: string | null;
  /** Absent: filled for `CONFLICT_PROPOSAL`, NULL otherwise. `null` is SQL NULL. */
  observedContextRef?: string | null;
  status?: ObjectionStatus;
}

/**
 * Inserts a `dispute_objections` row (an `ACCEPTED` `MANUAL_OBJECTION` by default, with the fields its
 * kind requires) and returns its IDs.
 */
export async function insertDisputeObjection(
  client: Queryable,
  overrides: DisputeObjectionOverrides = {},
): Promise<{ objectionId: string; caseId: string; targetChangeId: string }> {
  const id = overrides.id ?? uuidv7();
  const kind = overrides.kind ?? 'MANUAL_OBJECTION';
  const manual = kind === 'MANUAL_OBJECTION';
  const caseId = overrides.caseId ?? (await insertDisputeCase(client)).caseId;
  let targetChangeId = overrides.targetChangeId;
  if (targetChangeId === undefined) {
    const target = await client.query<{ id: string }>(
      `SELECT c.id FROM card_changes c JOIN dispute_cases d ON d.card_id = c.card_id
        WHERE d.id = $1 ORDER BY c.sequence LIMIT 1`,
      [caseId],
    );
    const row = target.rows[0];
    if (!row) throw new Error('fixture: the case has no card change to challenge');
    targetChangeId = row.id;
  }
  const submittedByUserId = overrides.submittedByUserId ?? (await insertUser(client));
  await client.query(
    `INSERT INTO dispute_objections (id, case_id, kind, target_change_id, submitted_by_user_id,
       registered_at, reason, expected_outcome, proposed_command, observed_context_ref, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)`,
    [
      id,
      caseId,
      kind,
      targetChangeId,
      submittedByUserId,
      overrides.registeredAt ?? new Date(),
      overrides.reason === undefined ? (manual ? 'The change was wrong.' : null) : overrides.reason,
      overrides.expectedOutcome === undefined
        ? manual
          ? 'Undo the change.'
          : null
        : overrides.expectedOutcome,
      overrides.proposedCommand === undefined ? (manual ? null : '{}') : overrides.proposedCommand,
      overrides.observedContextRef === undefined
        ? manual
          ? null
          : 'context-ref-test'
        : overrides.observedContextRef,
      overrides.status ?? 'ACCEPTED',
    ],
  );
  return { objectionId: id, caseId, targetChangeId };
}

export interface DisputeEvidenceOverrides {
  /** When absent, an objection is inserted with `insertDisputeObjection`. */
  objectionId?: string;
  /**
   * The three sources are exactly-one. When none of them is given (all `undefined`), the evidence cites
   * the objection's target change; as soon as one is given, the others are NULL unless given too.
   */
  commentVersionId?: string | null;
  attachmentId?: string | null;
  cardChangeId?: string | null;
}

/** Inserts a `dispute_evidence` row and returns its ID. */
export async function insertDisputeEvidence(
  client: Queryable,
  overrides: DisputeEvidenceOverrides = {},
): Promise<string> {
  const id = uuidv7();
  const objectionId = overrides.objectionId ?? (await insertDisputeObjection(client)).objectionId;
  const { commentVersionId, attachmentId } = overrides;
  let { cardChangeId } = overrides;
  if (commentVersionId === undefined && attachmentId === undefined && cardChangeId === undefined) {
    const target = await client.query<{ target_change_id: string }>(
      'SELECT target_change_id FROM dispute_objections WHERE id = $1',
      [objectionId],
    );
    cardChangeId = target.rows[0]?.target_change_id ?? null;
  }
  await client.query(
    `INSERT INTO dispute_evidence (id, objection_id, comment_version_id, attachment_id, card_change_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [id, objectionId, commentVersionId ?? null, attachmentId ?? null, cardChangeId ?? null],
  );
  return id;
}

export interface DisputeDecisionOverrides {
  /** The row's own ID, for a test that points another row at it. */
  id?: string;
  /** When absent, a `CLOSED` case (with `closedAt` set) is inserted with `insertDisputeCase`. */
  caseId?: string;
  /** When absent, a user is inserted with `insertUser`. */
  decidedByUserId?: string;
  reason?: string;
  confirmedCaseRevision?: number;
  /** A JSON text; the fixture casts it to `jsonb`. */
  confirmedImpact?: string;
}

/** Inserts a `dispute_decisions` row and returns its ID, case ID and the case's card ID. */
export async function insertDisputeDecision(
  client: Queryable,
  overrides: DisputeDecisionOverrides = {},
): Promise<{ decisionId: string; caseId: string; cardId: string }> {
  const id = overrides.id ?? uuidv7();
  const caseId =
    overrides.caseId ??
    (await insertDisputeCase(client, { status: 'CLOSED', closedAt: new Date() })).caseId;
  const card = await client.query<{ card_id: string }>(
    'SELECT card_id FROM dispute_cases WHERE id = $1',
    [caseId],
  );
  const cardId = card.rows[0]?.card_id;
  if (cardId === undefined) throw new Error('fixture: case not found');
  const decidedByUserId = overrides.decidedByUserId ?? (await insertUser(client));
  await client.query(
    `INSERT INTO dispute_decisions (id, case_id, decided_by_user_id, reason, confirmed_case_revision,
       confirmed_impact)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      id,
      caseId,
      decidedByUserId,
      overrides.reason ?? 'The handler decided.',
      overrides.confirmedCaseRevision ?? 0,
      overrides.confirmedImpact ?? '{}',
    ],
  );
  return { decisionId: id, caseId, cardId };
}

export type DeletionRequestStatus = 'PENDING' | 'REJECTED' | 'PURGE_AUTHORIZED';
export type NotificationEvent =
  | 'ASSIGNED'
  | 'SUBMITTED_FOR_REVIEW'
  | 'REVISION_REQUESTED'
  | 'APPROVED'
  | 'CARD_INFO_CHANGED'
  | 'CARD_CANCELLED'
  | 'CONFLICT_WARNING'
  | 'CONFLICT_DETECTED'
  | 'MANUAL_DISPUTE_SUBMITTED'
  | 'DISPUTE_RESOLVED';
export type OperationStatus = 'APPLIED' | 'REJECTED' | 'DISPUTE_RECORDED' | 'NOT_APPLIED';
export type JobType =
  | 'SEND_EMAIL'
  | 'VERIFY_CHANGE_ANCHOR'
  | 'FINALIZE_CHANGE_WINDOW'
  | 'CLEAN_RETAINED_FILE'
  | 'CLEAN_UPLOAD_ATTEMPT'
  | 'PURGE_CARD'
  | 'RELEASE_HANDLER'
  | 'CHECK_DELETION_JOURNAL';
export type JobStatus = 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED_RETRYABLE' | 'DEAD';

export interface CardDeletionRequestOverrides {
  /** The row's own ID, for a test that points another row at it. */
  id?: string;
  /** When absent, a card is inserted with `insertCard`. */
  cardId?: string;
  /** When absent, a `DELETION_REQUESTED` change is inserted on the card with `insertCardChange`. */
  changeId?: string;
  status?: DeletionRequestStatus;
  /** Must be set exactly when `status` is `REJECTED`; the fixture does not fill it in. */
  rejectedByDecisionId?: string | null;
  purgeAuthorizedAt?: Date | null;
}

/** Inserts a `card_deletion_requests` row (`PENDING` by default) and returns its ID, card ID and change ID. */
export async function insertCardDeletionRequest(
  client: Queryable,
  overrides: CardDeletionRequestOverrides = {},
): Promise<{ requestId: string; cardId: string; changeId: string }> {
  const id = overrides.id ?? uuidv7();
  const cardId = overrides.cardId ?? (await insertCard(client)).cardId;
  const changeId =
    overrides.changeId ??
    (await insertCardChange(client, { cardId, changeType: 'DELETION_REQUESTED' }));
  await client.query(
    `INSERT INTO card_deletion_requests (id, card_id, change_id, status, rejected_by_decision_id,
       purge_authorized_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      id,
      cardId,
      changeId,
      overrides.status ?? 'PENDING',
      overrides.rejectedByDecisionId ?? null,
      overrides.purgeAuthorizedAt ?? null,
    ],
  );
  return { requestId: id, cardId, changeId };
}

export interface CardDeletionRecordOverrides {
  /** The deleted card's ID. There is no card: the record has no foreign key. When absent, a new UUID. */
  cardId?: string;
  /** When absent, a workspace is inserted with `insertWorkspace`. */
  workspaceId?: string;
  /** When absent, a user is inserted with `insertUser`. */
  deletedByUserId?: string;
  deletedAt?: Date;
}

/** Inserts a `card_deletion_records` row and returns the card ID and the workspace ID. */
export async function insertCardDeletionRecord(
  client: Queryable,
  overrides: CardDeletionRecordOverrides = {},
): Promise<{ cardId: string; workspaceId: string }> {
  const cardId = overrides.cardId ?? uuidv7();
  const workspaceId = overrides.workspaceId ?? (await insertWorkspace(client));
  const deletedByUserId = overrides.deletedByUserId ?? (await insertUser(client));
  await client.query(
    `INSERT INTO card_deletion_records (card_id, workspace_id, deleted_by_user_id, deleted_at)
     VALUES ($1, $2, $3, $4)`,
    [cardId, workspaceId, deletedByUserId, overrides.deletedAt ?? new Date()],
  );
  return { cardId, workspaceId };
}

export interface NotificationOverrides {
  /** The row's own ID, for a test that points another row at it. */
  id?: string;
  /** When absent, a user is inserted with `insertUser`. */
  recipientUserId?: string;
  /** Absent: a new user is inserted, so the actor differs from the recipient. `null` is SQL NULL (a system event). */
  actorUserId?: string | null;
  eventType?: NotificationEvent;
  /** When absent, a card is inserted with `insertCard`. */
  cardId?: string;
  cardChangeId?: string | null;
  disputeCaseId?: string | null;
  /** When absent, `<eventType>:<id>`, which is unique per notification. */
  dedupeKey?: string;
  readAt?: Date | null;
}

/** Inserts a `notifications` row (an `ASSIGNED` one by default) and returns its ID, recipient ID and card ID. */
export async function insertNotification(
  client: Queryable,
  overrides: NotificationOverrides = {},
): Promise<{ notificationId: string; recipientUserId: string; cardId: string }> {
  const id = overrides.id ?? uuidv7();
  const recipientUserId = overrides.recipientUserId ?? (await insertUser(client));
  const actorUserId =
    overrides.actorUserId === undefined ? await insertUser(client) : overrides.actorUserId;
  const cardId = overrides.cardId ?? (await insertCard(client)).cardId;
  const eventType = overrides.eventType ?? 'ASSIGNED';
  await client.query(
    `INSERT INTO notifications (id, recipient_user_id, actor_user_id, event_type, card_id,
       card_change_id, dispute_case_id, dedupe_key, read_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      id,
      recipientUserId,
      actorUserId,
      eventType,
      cardId,
      overrides.cardChangeId ?? null,
      overrides.disputeCaseId ?? null,
      overrides.dedupeKey ?? `${eventType}:${id}`,
      overrides.readAt ?? null,
    ],
  );
  return { notificationId: id, recipientUserId, cardId };
}

export interface OperationReceiptOverrides {
  /** The client's `operationId`. When absent, a new UUID. */
  id?: string;
  /** When absent, a user is inserted with `insertUser`. */
  actorUserId?: string;
  commandType?: string;
  payloadHash?: Buffer;
  targetType?: string | null;
  /** Polymorphic, no foreign key. */
  targetId?: string | null;
  /** Card scope, no foreign key. */
  cardId?: string | null;
  status?: OperationStatus;
  outcomeCode?: string | null;
  /** A JSON text; the fixture casts it to `jsonb`. */
  resultRef?: string | null;
}

/** Inserts an `operation_receipts` row (an `APPLIED` one by default) and returns its ID and actor ID. */
export async function insertOperationReceipt(
  client: Queryable,
  overrides: OperationReceiptOverrides = {},
): Promise<{ receiptId: string; actorUserId: string }> {
  const id = overrides.id ?? uuidv7();
  const actorUserId = overrides.actorUserId ?? (await insertUser(client));
  await client.query(
    `INSERT INTO operation_receipts (id, actor_user_id, command_type, payload_hash, target_type,
       target_id, card_id, status, outcome_code, result_ref)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
    [
      id,
      actorUserId,
      overrides.commandType ?? 'test.command',
      overrides.payloadHash ?? randomBytes(32),
      overrides.targetType ?? null,
      overrides.targetId ?? null,
      overrides.cardId ?? null,
      overrides.status ?? 'APPLIED',
      overrides.outcomeCode ?? null,
      overrides.resultRef ?? null,
    ],
  );
  return { receiptId: id, actorUserId };
}

export interface JobOverrides {
  /** The row's own ID, for a test that points another row at it. */
  id?: string;
  type?: JobType;
  /** A JSON text; the fixture casts it to `jsonb`. */
  payload?: string;
  status?: JobStatus;
  /** When absent, `job-<id>`, which is unique per job. */
  idempotencyKey?: string;
  runAfter?: Date;
  attempts?: number;
  maxAttempts?: number;
  leaseOwner?: string | null;
  leaseGeneration?: number;
  leaseExpiresAt?: Date | null;
  lastError?: string | null;
  completedAt?: Date | null;
}

/** Inserts a `jobs` row (a `PENDING` `SEND_EMAIL` job by default) and returns its ID. */
export async function insertJob(client: Queryable, overrides: JobOverrides = {}): Promise<string> {
  const id = overrides.id ?? uuidv7();
  await client.query(
    `INSERT INTO jobs (id, type, payload, status, idempotency_key, run_after, attempts,
       max_attempts, lease_owner, lease_generation, lease_expires_at, last_error, completed_at)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      id,
      overrides.type ?? 'SEND_EMAIL',
      overrides.payload ?? '{}',
      overrides.status ?? 'PENDING',
      overrides.idempotencyKey ?? `job-${id}`,
      overrides.runAfter ?? new Date(),
      overrides.attempts ?? 0,
      overrides.maxAttempts ?? 5,
      overrides.leaseOwner ?? null,
      overrides.leaseGeneration ?? 0,
      overrides.leaseExpiresAt ?? null,
      overrides.lastError ?? null,
      overrides.completedAt ?? null,
    ],
  );
  return id;
}

export interface CardSubtreeFixture {
  organizationId: string;
  workspaceId: string;
  boardId: string;
  cardId: string;
  /** Creator of the card, the board and the workspace; also the actor of the `CREATED` change. */
  creatorUserId: string;
  /** Referenced by `cards.assignee_user_id` and by no other row. */
  assigneeUserId: string;
  /** The eight changes of the card, by type; `sequence` follows the order of this list. */
  changeIds: {
    created: string;
    metadataEdited: string;
    assignmentReplaced: string;
    commentEdited: string;
    attachmentAdded: string;
    deletionRequested: string;
    resolutionApplied: string;
    cancelled: string;
  };
  caseId: string;
  objectionId: string;
  decisionId: string;
  receiptId: string;
  jobId: string;
}

/**
 * Builds one `CANCELLED` card with a row in every card-subtree table of ERD §5.1 (eight in
 * `card_changes`, one in each of the other fourteen) and, outside the subtree, a user per role, an
 * organization, a workspace, a board, an operation receipt and a job that name the card, and a
 * deletion record with the card's ID (receipts, jobs and records have no foreign key).
 *
 * The subtree rows are inserted in one transaction that this fixture opens and commits, so the
 * client must not be inside a transaction. Three cycles are closed in that transaction, each by
 * inserting a row before the row it points to, which the deferred foreign keys allow until COMMIT:
 *   1. `cards.outcome_change_id` points to the `CANCELLED` change, which is inserted last.
 *   2. The `RESOLUTION_APPLIED` change carries `decision_id` of a decision inserted after it.
 *   3. The `METADATA_EDITED` change carries `superseded_by_change_id` of that resolution change,
 *      inserted after it.
 * `card_assignment_changes.during_case_id` points to the case, which is inserted after it.
 * The fixture rolls back and rethrows when any statement or the COMMIT fails.
 */
export async function insertCardSubtree(client: Queryable): Promise<CardSubtreeFixture> {
  const creatorUserId = await insertUser(client);
  const assigneeUserId = await insertUser(client);
  const organizationId = await insertOrganization(client, { createdByUserId: creatorUserId });
  const workspaceId = await insertWorkspace(client, {
    organizationId,
    createdByUserId: creatorUserId,
  });
  const boardId = await insertBoard(client, { workspaceId, createdByUserId: creatorUserId });
  const cardId = uuidv7();
  const caseId = uuidv7();
  const decisionId = uuidv7();
  const resolutionChangeId = uuidv7();
  const cancelledChangeId = uuidv7();

  const receipt = await insertOperationReceipt(client, {
    cardId,
    targetType: 'CARD',
    targetId: cardId,
  });
  const jobId = await insertJob(client, {
    type: 'PURGE_CARD',
    payload: JSON.stringify({ cardId }),
  });
  await insertCardDeletionRecord(client, {
    cardId,
    workspaceId,
    deletedByUserId: creatorUserId,
  });

  await client.query('BEGIN');
  try {
    // Cycle 1: the card names an outcome change that does not exist yet.
    await client.query(
      `INSERT INTO cards (id, board_id, workspace_id, title, status, column_position,
         assignee_user_id, created_by_user_id, outcome_change_id, updated_at)
       VALUES ($1, $2, $3, 'Subtree Card', 'CANCELLED', 1, $4, $5, $6, now())`,
      [cardId, boardId, workspaceId, assigneeUserId, creatorUserId, cancelledChangeId],
    );
    const created = await insertCardChange(client, {
      cardId,
      changeType: 'CREATED',
      actorUserId: creatorUserId,
    });
    // Cycle 3: superseded by the resolution change, which is inserted below.
    const metadataEdited = await insertCardChange(client, {
      cardId,
      changeType: 'METADATA_EDITED',
      finality: 'SUPERSEDED',
      supersededByChangeId: resolutionChangeId,
    });
    await insertCardFieldChange(client, { changeId: metadataEdited });
    const assignmentReplaced = await insertCardChange(client, {
      cardId,
      changeType: 'ASSIGNMENT_REPLACED',
    });
    await insertCardAssignmentChange(client, { changeId: assignmentReplaced });
    // The case does not exist yet.
    await client.query(
      'UPDATE card_assignment_changes SET during_case_id = $1 WHERE change_id = $2',
      [caseId, assignmentReplaced],
    );
    const comment = await insertComment(client, { cardId });
    const commentEdited = await insertCommentChange(client, {
      cardId,
      commentId: comment.commentId,
      commentVersionId: comment.versionId,
    });
    const attachment = await insertAttachment(client, { cardId });
    const deletion = await insertCardDeletionRequest(client, { cardId });
    await insertDisputeCase(client, { id: caseId, cardId, status: 'CLOSED', closedAt: new Date() });
    await client.query(
      `INSERT INTO dispute_handler_events (id, case_id, event_type, to_user_id, actor_user_id,
         occurred_at)
       VALUES ($1, $2, 'CLAIMED', $3, $3, now())`,
      [uuidv7(), caseId, await insertUser(client)],
    );
    const objection = await insertDisputeObjection(client, {
      caseId,
      targetChangeId: metadataEdited,
    });
    await insertDisputeEvidence(client, {
      objectionId: objection.objectionId,
      attachmentId: attachment.attachmentId,
    });
    // Cycle 2: the resolution change names a decision that is inserted right after it.
    await client.query(
      `INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id, decision_id,
         base_card_version, resulting_card_version, persisted_at, dispute_closes_at, finality)
       VALUES ($1, $2,
         (SELECT COALESCE(MAX(sequence), 0) + 1 FROM card_changes WHERE card_id = $2),
         'RESOLUTION_APPLIED', $3, $4, 0, 0, now(), NULL, 'NOT_APPLICABLE')`,
      [resolutionChangeId, cardId, await insertUser(client), decisionId],
    );
    await insertDisputeDecision(client, { id: decisionId, caseId });
    await client.query(
      `INSERT INTO dispute_objection_outcomes (objection_id, decision_id, outcome,
         resulting_change_id)
       VALUES ($1, $2, 'GRANT_CORRECTION', $3)`,
      [objection.objectionId, decisionId, resolutionChangeId],
    );
    await insertCardChange(client, {
      id: cancelledChangeId,
      cardId,
      changeType: 'CANCELLED',
      reason: 'Cancelled for the subtree fixture.',
      fromStatus: 'TO_DO',
      toStatus: 'CANCELLED',
    });
    await insertNotification(client, {
      cardId,
      cardChangeId: created,
      disputeCaseId: caseId,
    });
    await client.query('COMMIT');
    return {
      organizationId,
      workspaceId,
      boardId,
      cardId,
      creatorUserId,
      assigneeUserId,
      changeIds: {
        created,
        metadataEdited,
        assignmentReplaced,
        commentEdited,
        attachmentAdded: attachment.addedChangeId,
        deletionRequested: deletion.changeId,
        resolutionApplied: resolutionChangeId,
        cancelled: cancelledChangeId,
      },
      caseId,
      objectionId: objection.objectionId,
      decisionId,
      receiptId: receipt.receiptId,
      jobId,
    };
  } catch (error: unknown) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/**
 * The objection a recorded answer names (System Design §4.8.2 step 4): its kind, the change it
 * targets with that change's type and finality, and the command it proposes.
 */
export async function objectionOf(
  client: Queryable,
  objectionId: string,
): Promise<{
  caseId: string;
  kind: string;
  status: string;
  targetId: string;
  targetType: string;
  targetFinality: string;
  proposed: Record<string, unknown> | null;
}> {
  const { rows } = await client.query<{
    caseId: string;
    kind: string;
    status: string;
    targetId: string;
    targetType: string;
    targetFinality: string;
    proposed: Record<string, unknown> | null;
  }>(
    `SELECT o.case_id AS "caseId", o.kind::text AS kind, o.status::text AS status,
            o.target_change_id AS "targetId", ch.change_type::text AS "targetType",
            ch.finality::text AS "targetFinality", o.proposed_command AS proposed
       FROM dispute_objections o JOIN card_changes ch ON ch.id = o.target_change_id
      WHERE o.id = $1`,
    [objectionId],
  );
  return firstRow(rows);
}

export interface ContextRefOptions {
  /**
   * The card version the token says the actor saw; default the card's current version. A token
   * for an older version carries the change sequence the card had at that version, as a client
   * that read it then would hold.
   */
  readonly version?: number;
  /** When the token was issued; default the database's `now()`. Set back to make it old. */
  readonly issuedAt?: Date;
}

/** The one row a query must return. */
function firstRow<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error('The query returned no row.');
  return row;
}

const keyRing = () => parseEnvironment(process.env).emailedTokenKeys;

/** A card token as the card detail would issue it to `actorId`, signed with the environment's key ring. */
export async function cardContextRef(
  client: Queryable,
  actorId: string,
  cardId: string,
  options: ContextRefOptions = {},
): Promise<string> {
  const current = await client.query<{ version: string }>(
    'SELECT version::text FROM cards WHERE id = $1',
    [cardId],
  );
  const version = options.version ?? Number(current.rows[0]?.version ?? 0);
  const seen = await client.query<{ now: Date; seq: string }>(
    `SELECT now() AS now,
            COALESCE((SELECT max(sequence) FROM card_changes
                       WHERE card_id = $1 AND resulting_card_version <= $2), 0)::text AS seq`,
    [cardId, version],
  );
  return signContext(keyRing(), {
    kind: 'CARD',
    actorId,
    cardId,
    version,
    lastChangeSequence: BigInt(seen.rows[0]?.seq ?? '0'),
    issuedAt: options.issuedAt ?? firstRow(seen.rows).now,
  });
}

/**
 * A comment token as the comment page would issue it to `actorId`. `version` is the comment's
 * version number (default its current one). The card's version and sequence are its current ones,
 * except for an older comment version: then the sequence is the one just before the change that
 * wrote the next version, as a client that read the comment then would hold.
 */
export async function commentContextRef(
  client: Queryable,
  actorId: string,
  commentId: string,
  options: ContextRefOptions = {},
): Promise<string> {
  const comment = await client.query<{ cardId: string; versionNo: number }>(
    'SELECT card_id AS "cardId", current_version_no AS "versionNo" FROM comments WHERE id = $1',
    [commentId],
  );
  const cardId = comment.rows[0]?.cardId ?? commentId;
  const seen = await client.query<{ now: Date; version: string; seq: string }>(
    `SELECT now() AS now, (SELECT version FROM cards WHERE id = $1)::text AS version,
            COALESCE((SELECT ch.sequence - 1
                        FROM card_changes ch
                        JOIN comment_versions v ON v.id = ch.comment_version_id
                       WHERE v.comment_id = $2 AND v.version_no = $3 + 1),
                     (SELECT max(sequence) FROM card_changes WHERE card_id = $1),
                     0)::text AS seq`,
    [cardId, commentId, options.version ?? comment.rows[0]?.versionNo ?? 1],
  );
  return signContext(keyRing(), {
    kind: 'COMMENT',
    actorId,
    cardId,
    version: Number(seen.rows[0]?.version ?? 0),
    lastChangeSequence: BigInt(seen.rows[0]?.seq ?? '0'),
    issuedAt: options.issuedAt ?? firstRow(seen.rows).now,
    commentId,
    commentVersionNo: options.version ?? comment.rows[0]?.versionNo ?? 1,
  });
}
