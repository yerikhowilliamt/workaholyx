// The schema the ERD asks for, written from the ERD and not from the database.
//
// Every entry names the ERD section it comes from. Structure (columns, types, nullability,
// defaults, keys, foreign keys with their delete action and deferrability, which columns a check
// constrains, predicates, trigger events) is read from ERD §1.1, §2, §3, §5.1, §5.2 and §5.4.
// The ERD gives no names to checks, triggers, functions and partial indexes; those names follow
// the migrations README (rule 5: `<table>_<column>_<rule>` for checks, `<table>_<columns>_key` and
// `_idx` for indexes) and the names the project owner approved, and a name that differs from the
// database is reported as a missing and an extra object.
//
// Do not generate this file from `prisma migrate diff` or from a catalog dump and do not edit it
// to match the database: a manifest taken from the database proves nothing. If the database
// differs from the ERD, the difference is reported and fixed by a new, approved migration.
//
// Compared with the migrated catalog by `erd-schema.int-spec.ts`, in both directions.

/** PostgreSQL type as `information_schema` reports it (`udt_name` for enums and citext). */
export interface ExpectedColumn {
  name: string;
  type: string;
  nullable: boolean;
  /** `now()`, a literal as written (`false`, `0`, an enum label) or null for no default. */
  default: string | null;
}

export interface ExpectedTable {
  name: string;
  erd: string;
  columns: ExpectedColumn[];
  /** Primary key columns in key order. */
  primaryKey: string[];
}

export interface ExpectedEnum {
  name: string;
  values: string[];
  erd: string;
}

export interface ExpectedUnique {
  name: string;
  table: string;
  /** Key columns in order; an expression key is its expression text. */
  keys: string[];
  /** The `WHERE` of a partial unique index, else absent. */
  where?: string;
  /** A constraint `DEFERRABLE INITIALLY DEFERRED` (ERD §5.2), else a plain unique index. */
  deferrable: boolean;
  erd: string;
}

export interface ExpectedForeignKey {
  /** The relationship number of ERD §3 or §3.7. */
  number: number;
  name: string;
  table: string;
  columns: string[];
  references: string;
  referencedColumns: string[];
  onDelete: 'CASCADE' | 'RESTRICT';
  /** `DEFERRABLE INITIALLY DEFERRED` (ERD §5.1, the card subtree), else not deferrable. */
  deferrable: boolean;
  erd: string;
}

export interface ExpectedCheck {
  name: string;
  table: string;
  /** The columns the check refers to. */
  columns: string[];
  /** Text the check definition must contain, taken from the ERD rule. */
  fragments: string[];
  erd: string;
}

export interface ExpectedIndex {
  name: string;
  table: string;
  keys: string[];
  /** Key columns stored `DESC`. */
  desc: string[];
  where?: string;
  /** The ERD query (Q-xx) or the foreign key it serves. */
  serves: string;
  erd: string;
}

export interface ExpectedTrigger {
  name: string;
  table: string;
  timing: 'BEFORE';
  /** The event as PostgreSQL prints it. */
  event: string;
  function: string;
  erd: string;
}

export interface ExpectedFunction {
  name: string;
  returns: string;
  erd: string;
}

export interface ErdManifest {
  tables: ExpectedTable[];
  enums: ExpectedEnum[];
  uniques: ExpectedUnique[];
  foreignKeys: ExpectedForeignKey[];
  checks: ExpectedCheck[];
  indexes: ExpectedIndex[];
  triggers: ExpectedTrigger[];
  functions: ExpectedFunction[];
  extensions: { name: string; erd: string }[];
  /** The only tables the database may hold beyond the ERD, with the reason. */
  allowedExtraTables: { name: string; reason: string }[];
}

// ---------------------------------------------------------------------------------------------
// Naming helpers (ERD §1.1: PascalCase models and camelCase fields map to snake_case)
// ---------------------------------------------------------------------------------------------

function snake(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

function snakeList(fields: string): string[] {
  return fields.split(',').map((field) => snake(field.trim()));
}

const TYPES: Record<string, string> = {
  uuid: 'uuid',
  text: 'text',
  citext: 'citext',
  timestamptz: 'timestamp with time zone',
  boolean: 'boolean',
  bigint: 'bigint',
  integer: 'integer',
  smallint: 'smallint',
  bytea: 'bytea',
  jsonb: 'jsonb',
};

/**
 * One field of an ERD table: `name type`, `name type?` when nullable, `name type = default`.
 * An ERD enum type (capitalized) maps to its snake_case type name.
 */
function column(spec: string): ExpectedColumn {
  const [declaration = '', fallback] = spec.split(' = ');
  const [field = '', rawType = ''] = declaration.split(' ');
  const nullable = rawType.endsWith('?');
  const erdType = nullable ? rawType.slice(0, -1) : rawType;
  const type = /^[A-Z]/.test(erdType) ? snake(erdType) : TYPES[erdType];
  if (type === undefined) throw new Error(`erd-manifest: unknown type in "${spec}"`);
  return { name: snake(field), type, nullable, default: fallback ?? null };
}

/**
 * An ERD entity. `createdAt` is on every model (ERD §1.1); `updatedAt` only where the entity
 * lists it. `pk` is the composite key when the ERD names one, else `id`.
 */
function table(
  name: string,
  erd: string,
  fields: string[],
  options: { updatedAt?: boolean; pk?: string } = {},
): ExpectedTable {
  const columns = fields.map(column);
  columns.push(column('createdAt timestamptz = now()'));
  if (options.updatedAt === true) columns.push(column('updatedAt timestamptz'));
  return { name, erd, columns, primaryKey: snakeList(options.pk ?? 'id') };
}

// ---------------------------------------------------------------------------------------------
// ERD §2: entities (33 tables)
// ---------------------------------------------------------------------------------------------

const TABLES: ExpectedTable[] = [
  // §2.1 Identity
  table(
    'users',
    '§2.1 User',
    ['id uuid', 'email citext', 'name text', 'emailVerifiedAt timestamptz?'],
    { updatedAt: true },
  ),
  table(
    'password_credentials',
    '§2.1 PasswordCredential',
    ['userId uuid', 'passwordHash text', 'requiresReset boolean = false'],
    { updatedAt: true, pk: 'userId' },
  ),
  table('google_identities', '§2.1 GoogleIdentity', [
    'id uuid',
    'userId uuid',
    'providerSubject text',
    'emailAtLink citext?',
  ]),
  table('auth_tokens', '§2.1 AuthToken', [
    'id uuid',
    'userId uuid',
    'purpose AuthTokenPurpose',
    'tokenVerifier bytea',
    'tokenKeyVersion smallint',
    'expiresAt timestamptz',
    'consumedAt timestamptz?',
  ]),
  table('sessions', '§2.1 Session', [
    'id uuid',
    'userId uuid',
    'tokenVerifier bytea',
    'expiresAt timestamptz',
    'lastSeenAt timestamptz',
    'revokedAt timestamptz?',
  ]),

  // §2.2 Governance
  table(
    'organizations',
    '§2.2 Organization',
    ['id uuid', 'name text', 'description text?', 'createdByUserId uuid'],
    { updatedAt: true },
  ),
  table('organization_memberships', '§2.2 OrganizationMembership', [
    'id uuid',
    'organizationId uuid',
    'userId uuid',
    'role Role',
    'status MembershipStatus',
    'endReason MembershipEndReason?',
    'acceptedInvitationId uuid?',
    'joinedAt timestamptz',
    'deactivatedAt timestamptz?',
    'endedAt timestamptz?',
  ]),
  table(
    'workspaces',
    '§2.2 Workspace',
    [
      'id uuid',
      'organizationId uuid',
      'name text',
      'description text?',
      'status WorkspaceStatus',
      'activatedAt timestamptz?',
      'reviewRequired boolean',
      'firstCardCreatedAt timestamptz?',
      'timezone text',
      'createdByUserId uuid',
    ],
    { updatedAt: true },
  ),
  table(
    'workspace_status_labels',
    '§2.2 WorkspaceStatusLabel',
    ['workspaceId uuid', 'status CardStatus', 'displayName text'],
    { pk: 'workspaceId,status' },
  ),
  table(
    'workspace_memberships',
    '§2.2 WorkspaceMembership',
    [
      'id uuid',
      'workspaceId uuid',
      'organizationId uuid',
      'userId uuid',
      'organizationMembershipId uuid',
      'role Role',
      'reviewerEligible boolean = false',
      'status MembershipStatus',
      'endReason MembershipEndReason?',
      'acceptedInvitationId uuid',
      'joinedAt timestamptz',
      'deactivatedAt timestamptz?',
      'endedAt timestamptz?',
    ],
    { updatedAt: true },
  ),
  table('membership_events', '§2.2 MembershipEvent', [
    'id uuid',
    'organizationMembershipId uuid?',
    'workspaceMembershipId uuid?',
    'actorUserId uuid',
    'eventType MembershipEventType',
    'invitationId uuid?',
    'occurredAt timestamptz',
  ]),
  table('invitations', '§2.2 Invitation', [
    'id uuid',
    'organizationId uuid',
    'workspaceId uuid?',
    'email citext',
    'role Role',
    'inviterUserId uuid',
    'tokenVerifier bytea',
    'tokenKeyVersion smallint',
    'status InvitationStatus',
    'expiresAt timestamptz',
    'replacesInvitationId uuid?',
    'acceptedByUserId uuid?',
    'acceptedAt timestamptz?',
    'closedAt timestamptz?',
  ]),

  // §2.3 Boards and cards
  table(
    'boards',
    '§2.3 Board',
    [
      'id uuid',
      'workspaceId uuid',
      'name text',
      'description text?',
      'status BoardStatus',
      'archivedAt timestamptz?',
      'archivedByUserId uuid?',
      'boardRevision bigint = 0',
      'createdByUserId uuid',
    ],
    { updatedAt: true },
  ),
  table(
    'cards',
    '§2.3 Card',
    [
      'id uuid',
      'boardId uuid',
      'workspaceId uuid',
      'title text',
      'description text?',
      'status CardStatus = TO_DO',
      'priority CardPriority = NORMAL',
      'dueAt timestamptz?',
      'assigneeUserId uuid',
      'reviewerUserId uuid?',
      'revisionRequested boolean = false',
      'columnPosition integer',
      'version bigint = 0',
      'firstStartedAt timestamptz?',
      'effectiveCompletedAt timestamptz?',
      'outcomeChangeId uuid?',
      'createdByUserId uuid',
    ],
    { updatedAt: true },
  ),
  table('card_changes', '§2.3 CardChange', [
    'id uuid',
    'cardId uuid',
    'sequence bigint',
    'changeType CardChangeType',
    'actorUserId uuid',
    'decisionId uuid?',
    'attachmentId uuid?',
    'commentId uuid?',
    'commentVersionId uuid?',
    'fromStatus CardStatus?',
    'toStatus CardStatus?',
    'workSummary text?',
    'reason text?',
    'baseCardVersion bigint',
    'resultingCardVersion bigint',
    'persistedAt timestamptz',
    'disputeClosesAt timestamptz?',
    'anchorVerified boolean = false',
    'finality ChangeFinality',
    'finalizedAt timestamptz?',
    'supersededByChangeId uuid?',
  ]),
  table(
    'card_field_changes',
    '§2.3 CardFieldChange',
    ['changeId uuid', 'field CardField', 'beforeValue jsonb?', 'afterValue jsonb?'],
    { pk: 'changeId,field' },
  ),
  table(
    'card_assignment_changes',
    '§2.3 CardAssignmentChange',
    [
      'changeId uuid',
      'role AssignmentRole',
      'previousUserId uuid?',
      'newUserId uuid',
      'reason ReplacementReason',
      'duringCaseId uuid?',
    ],
    { pk: 'changeId,role' },
  ),
  table(
    'user_board_preferences',
    '§2.3 UserBoardPreference',
    ['userId uuid', 'boardId uuid', 'sortMode BoardSortMode'],
    { updatedAt: true, pk: 'userId,boardId' },
  ),

  // §2.4 Comments and attachments
  table('comments', '§2.4 Comment', [
    'id uuid',
    'cardId uuid',
    'authorUserId uuid',
    'currentVersionNo integer',
    'deletedAt timestamptz?',
  ]),
  table('comment_versions', '§2.4 CommentVersion', [
    'id uuid',
    'commentId uuid',
    'versionNo integer',
    'body text',
  ]),
  table('upload_attempts', '§2.4 UploadAttempt', [
    'id uuid',
    'cardId uuid',
    'actorUserId uuid',
    'tempObjectKey text',
    'declaredFilename text',
    'status UploadAttemptStatus',
    'expiresAt timestamptz',
  ]),
  table('attachments', '§2.4 Attachment', [
    'id uuid',
    'cardId uuid',
    'uploadAttemptId uuid',
    'originalFilename text',
    'contentType text',
    'sizeBytes bigint',
    'objectKey text',
    'state AttachmentState',
    'addedChangeId uuid',
    'removedChangeId uuid?',
    'purgedAt timestamptz?',
  ]),

  // §2.5 Disputes
  table('dispute_cases', '§2.5 DisputeCase', [
    'id uuid',
    'cardId uuid',
    'origin DisputeOrigin',
    'status DisputeCaseStatus',
    'handlerUserId uuid?',
    'caseRevision bigint = 0',
    'closedAt timestamptz?',
  ]),
  table('dispute_handler_events', '§2.5 DisputeHandlerEvent', [
    'id uuid',
    'caseId uuid',
    'eventType HandlerEventType',
    'fromUserId uuid?',
    'toUserId uuid?',
    'actorUserId uuid?',
    'releaseReason HandlerReleaseReason?',
    'occurredAt timestamptz',
  ]),
  table('dispute_objections', '§2.5 DisputeObjection', [
    'id uuid',
    'caseId uuid',
    'kind ObjectionKind',
    'targetChangeId uuid',
    'submittedByUserId uuid',
    'registeredAt timestamptz',
    'reason text?',
    'expectedOutcome text?',
    'proposedCommand jsonb?',
    'observedContextRef text?',
    'status ObjectionStatus',
  ]),
  table('dispute_evidence', '§2.5 DisputeEvidence', [
    'id uuid',
    'objectionId uuid',
    'commentVersionId uuid?',
    'attachmentId uuid?',
    'cardChangeId uuid?',
  ]),
  table('dispute_decisions', '§2.5 DisputeDecision', [
    'id uuid',
    'caseId uuid',
    'decidedByUserId uuid',
    'reason text',
    'confirmedCaseRevision bigint',
    'confirmedImpact jsonb',
  ]),
  table(
    'dispute_objection_outcomes',
    '§2.5 DisputeObjectionOutcome',
    ['objectionId uuid', 'decisionId uuid', 'outcome ObjectionOutcome', 'resultingChangeId uuid?'],
    { pk: 'objectionId' },
  ),

  // §2.6 Deletion
  table('card_deletion_requests', '§2.6 CardDeletionRequest', [
    'id uuid',
    'cardId uuid',
    'changeId uuid',
    'status DeletionRequestStatus',
    'rejectedByDecisionId uuid?',
    'purgeAuthorizedAt timestamptz?',
  ]),
  table(
    'card_deletion_records',
    '§2.6 CardDeletionRecord',
    ['cardId uuid', 'workspaceId uuid', 'deletedByUserId uuid', 'deletedAt timestamptz'],
    { pk: 'cardId' },
  ),

  // §2.7 Notifications and operations
  table('notifications', '§2.7 Notification', [
    'id uuid',
    'recipientUserId uuid',
    'actorUserId uuid?',
    'eventType NotificationEvent',
    'cardId uuid',
    'cardChangeId uuid?',
    'disputeCaseId uuid?',
    'dedupeKey text',
    'readAt timestamptz?',
  ]),
  table('operation_receipts', '§2.7 OperationReceipt', [
    'id uuid',
    'actorUserId uuid',
    'commandType text',
    'payloadHash bytea',
    'targetType text?',
    'targetId uuid?',
    'cardId uuid?',
    'status OperationStatus',
    'outcomeCode text?',
    'resultRef jsonb?',
  ]),
  table('jobs', '§2.7 Job', [
    'id uuid',
    'type JobType',
    'payload jsonb',
    'status JobStatus',
    'idempotencyKey text',
    'runAfter timestamptz',
    'attempts integer = 0',
    'maxAttempts integer',
    'leaseOwner text?',
    'leaseGeneration bigint = 0',
    'leaseExpiresAt timestamptz?',
    'lastError text?',
    'completedAt timestamptz?',
  ]),
];

// ---------------------------------------------------------------------------------------------
// ERD §2.8: enumerations (30), values in declaration order
// ---------------------------------------------------------------------------------------------

function enumType(name: string, values: string[]): ExpectedEnum {
  return { name: snake(name), values, erd: `§2.8 ${name}` };
}

const ENUMS: ExpectedEnum[] = [
  enumType('AuthTokenPurpose', ['EMAIL_VERIFICATION', 'PASSWORD_RESET', 'GOOGLE_LINK']),
  enumType('Role', ['OWNER', 'MEMBER']),
  enumType('MembershipStatus', ['ACTIVE', 'DEACTIVATED', 'ENDED']),
  enumType('MembershipEndReason', ['REMOVED', 'LEFT', 'ORGANIZATION_ENDED']),
  enumType('MembershipEventType', [
    'JOINED',
    'PROMOTED_TO_OWNER',
    'DEACTIVATED',
    'REACTIVATED',
    'REMOVED',
    'LEFT',
    'ENDED_BY_ORGANIZATION',
    'REVIEWER_GRANTED',
    'REVIEWER_REVOKED',
  ]),
  enumType('InvitationStatus', [
    'PENDING',
    'ACCEPTED',
    'CANCELLED',
    'SUPERSEDED',
    'INVALIDATED',
    'EXPIRED',
  ]),
  enumType('WorkspaceStatus', ['PENDING_ACTIVATION', 'ACTIVE']),
  enumType('BoardStatus', ['ACTIVE', 'ARCHIVED']),
  enumType('BoardSortMode', ['MANUAL', 'AUTOMATIC']),
  enumType('CardStatus', [
    'TO_DO',
    'IN_PROGRESS',
    'AWAITING_REVIEW',
    'IN_REVIEW',
    'DONE',
    'CANCELLED',
  ]),
  enumType('CardPriority', ['LOW', 'NORMAL', 'HIGH']),
  enumType('CardChangeType', [
    'CREATED',
    'STARTED',
    'SUBMITTED',
    'COMPLETED',
    'REVIEW_STARTED',
    'REVISION_REQUESTED',
    'APPROVED',
    'CANCELLED',
    'METADATA_EDITED',
    'ASSIGNMENT_REPLACED',
    'ATTACHMENT_ADDED',
    'ATTACHMENT_REMOVED',
    'COMMENT_EDITED',
    'COMMENT_DELETED',
    'DELETION_REQUESTED',
    'RESOLUTION_APPLIED',
  ]),
  enumType('ChangeFinality', [
    'OPEN',
    'UNDER_CASE',
    'FINAL',
    'RESOLVED',
    'SUPERSEDED',
    'NOT_APPLICABLE',
  ]),
  enumType('CardField', ['TITLE', 'DESCRIPTION', 'DUE_AT', 'PRIORITY']),
  enumType('AssignmentRole', ['ASSIGNEE', 'REVIEWER']),
  enumType('ReplacementReason', [
    'INITIAL',
    'MEMBER_LEFT',
    'MEMBER_REMOVED',
    'MEMBER_DEACTIVATED',
    'REVIEWER_ELIGIBILITY_REVOKED',
  ]),
  enumType('UploadAttemptStatus', ['ISSUED', 'STORED', 'FINALIZED', 'REJECTED', 'EXPIRED']),
  enumType('AttachmentState', ['ACTIVE', 'REMOVED', 'PURGED']),
  enumType('DisputeOrigin', ['AUTOMATIC_CONFLICT', 'MANUAL']),
  enumType('DisputeCaseStatus', ['OPEN', 'CLOSED']),
  enumType('HandlerEventType', ['CLAIMED', 'TRANSFERRED', 'RELEASED']),
  enumType('HandlerReleaseReason', ['HANDLER_LEFT', 'HANDLER_REMOVED', 'HANDLER_DEACTIVATED']),
  enumType('ObjectionKind', ['CONFLICT_PROPOSAL', 'MANUAL_OBJECTION']),
  enumType('ObjectionStatus', ['ACCEPTED', 'RESOLVED']),
  enumType('ObjectionOutcome', ['PRESERVE_SAVED', 'SELECT_PROPOSAL', 'GRANT_CORRECTION']),
  enumType('DeletionRequestStatus', ['PENDING', 'REJECTED', 'PURGE_AUTHORIZED']),
  enumType('NotificationEvent', [
    'ASSIGNED',
    'SUBMITTED_FOR_REVIEW',
    'REVISION_REQUESTED',
    'APPROVED',
    'CARD_INFO_CHANGED',
    'CARD_CANCELLED',
    'CONFLICT_WARNING',
    'CONFLICT_DETECTED',
    'MANUAL_DISPUTE_SUBMITTED',
    'DISPUTE_RESOLVED',
  ]),
  enumType('OperationStatus', ['APPLIED', 'REJECTED', 'DISPUTE_RECORDED', 'NOT_APPLIED']),
  enumType('JobType', [
    'SEND_EMAIL',
    'VERIFY_CHANGE_ANCHOR',
    'FINALIZE_CHANGE_WINDOW',
    'CLEAN_RETAINED_FILE',
    'CLEAN_UPLOAD_ATTEMPT',
    'PURGE_CARD',
    'RELEASE_HANDLER',
    'CHECK_DELETION_JOURNAL',
  ]),
  enumType('JobStatus', ['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED_RETRYABLE', 'DEAD']),
];

// ---------------------------------------------------------------------------------------------
// ERD §2 "UNIQUE" and §5.2: unique indexes and constraints (30)
// ---------------------------------------------------------------------------------------------

/** A plain UNIQUE of the ERD; Prisma names it `<table>_<columns>_key`. */
function unique(tableName: string, fields: string, erd: string): ExpectedUnique {
  const keys = snakeList(fields);
  return {
    name: `${tableName}_${keys.join('_')}_key`,
    table: tableName,
    keys,
    deferrable: false,
    erd,
  };
}

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

const UNIQUES: ExpectedUnique[] = [
  unique('users', 'email', '§2.1 User'),
  unique('google_identities', 'userId', '§2.1 GoogleIdentity'),
  unique('google_identities', 'providerSubject', '§2.1 GoogleIdentity'),
  unique('auth_tokens', 'tokenVerifier', '§2.1 AuthToken'),
  unique('sessions', 'tokenVerifier', '§2.1 Session'),
  unique('workspaces', 'id,organizationId', '§2.2 Workspace'),
  unique('organization_memberships', 'acceptedInvitationId', '§2.2 OrganizationMembership'),
  unique('organization_memberships', 'id,organizationId,userId', '§5.2'),
  unique('workspace_memberships', 'acceptedInvitationId', '§2.2 WorkspaceMembership'),
  unique('membership_events', 'invitationId', '§2.2 MembershipEvent'),
  unique('invitations', 'tokenVerifier', '§2.2 Invitation'),
  unique('invitations', 'replacesInvitationId', '§2.2 Invitation'),
  unique('boards', 'id,workspaceId', '§2.3 Board'),
  unique('cards', 'outcomeChangeId', '§2.3 Card'),
  unique('card_changes', 'cardId,sequence', '§2.3 CardChange'),
  unique('card_changes', 'commentVersionId', '§2.3 CardChange'),
  unique('comment_versions', 'commentId,versionNo', '§2.4 CommentVersion'),
  unique('upload_attempts', 'tempObjectKey', '§2.4 UploadAttempt'),
  unique('attachments', 'uploadAttemptId', '§2.4 Attachment'),
  unique('attachments', 'objectKey', '§2.4 Attachment'),
  unique('dispute_decisions', 'caseId', '§2.5 DisputeDecision'),
  unique('card_deletion_requests', 'changeId', '§2.6 CardDeletionRequest'),
  unique('notifications', 'recipientUserId,dedupeKey', '§2.7 Notification'),
  unique('jobs', 'idempotencyKey', '§2.7 Job'),
  // §5.2, Card (boardId, status, columnPosition) DEFERRABLE INITIALLY DEFERRED
  {
    name: 'cards_board_id_status_column_position_key',
    table: 'cards',
    keys: ['board_id', 'status', 'column_position'],
    deferrable: true,
    erd: '§5.2',
  },
  // §5.2, partial UNIQUE indexes
  {
    name: 'organization_memberships_current_episode_key',
    table: 'organization_memberships',
    keys: ['organization_id', 'user_id'],
    where: "status <> 'ENDED'",
    deferrable: false,
    erd: '§5.2',
  },
  {
    name: 'workspace_memberships_current_episode_key',
    table: 'workspace_memberships',
    keys: ['workspace_id', 'user_id'],
    where: "status <> 'ENDED'",
    deferrable: false,
    erd: '§5.2',
  },
  {
    name: 'invitations_pending_scope_email_role_key',
    table: 'invitations',
    keys: ['organization_id', `COALESCE(workspace_id, '${NIL_UUID}')`, 'email', 'role'],
    where: "status = 'PENDING'",
    deferrable: false,
    erd: '§5.2',
  },
  {
    name: 'dispute_cases_card_id_open_key',
    table: 'dispute_cases',
    keys: ['card_id'],
    where: "status = 'OPEN'",
    deferrable: false,
    erd: '§5.2',
  },
  {
    name: 'card_deletion_requests_card_id_active_key',
    table: 'card_deletion_requests',
    keys: ['card_id'],
    where: "status IN ('PENDING', 'PURGE_AUTHORIZED')",
    deferrable: false,
    erd: '§5.2',
  },
];

// ---------------------------------------------------------------------------------------------
// ERD §3, §3.7 and §5.1: foreign keys (84: 35 CASCADE DEFERRABLE INITIALLY DEFERRED, 49 RESTRICT)
// ---------------------------------------------------------------------------------------------

/**
 * Relationship `number` of ERD §3 or §3.7. `fields` and `target` are the ERD's child columns and
 * parent columns (default `id`). The card subtree (§5.1) is `CASCADE DEFERRABLE INITIALLY
 * DEFERRED`; every other foreign key is `RESTRICT`.
 */
function fk(
  number: number,
  tableName: string,
  fields: string,
  references: string,
  options: { cascade?: boolean; target?: string; name?: string } = {},
): ExpectedForeignKey {
  const columns = snakeList(fields);
  const cascade = options.cascade === true;
  return {
    number,
    name: options.name ?? `${tableName}_${columns.join('_')}_fkey`,
    table: tableName,
    columns,
    references,
    referencedColumns: snakeList(options.target ?? 'id'),
    onDelete: cascade ? 'CASCADE' : 'RESTRICT',
    deferrable: cascade,
    erd: `§3 #${String(number)}${cascade ? ', §5.1' : ''}`,
  };
}

const SUBTREE = { cascade: true };

const FOREIGN_KEYS: ExpectedForeignKey[] = [
  // §3.1 Identity
  fk(1, 'password_credentials', 'userId', 'users'),
  fk(2, 'google_identities', 'userId', 'users'),
  fk(3, 'auth_tokens', 'userId', 'users'),
  fk(4, 'sessions', 'userId', 'users'),
  // §3.2 Governance
  fk(5, 'organization_memberships', 'organizationId', 'organizations'),
  fk(6, 'organization_memberships', 'userId', 'users'),
  fk(7, 'workspaces', 'organizationId', 'organizations'),
  fk(8, 'workspace_status_labels', 'workspaceId', 'workspaces'),
  fk(9, 'workspace_memberships', 'workspaceId,organizationId', 'workspaces', {
    target: 'id,organizationId',
  }),
  fk(10, 'workspace_memberships', 'userId', 'users'),
  fk(
    11,
    'workspace_memberships',
    'organizationMembershipId,organizationId,userId',
    'organization_memberships',
    {
      target: 'id,organizationId,userId',
      // `<table>_<columns>_fkey` is 87 characters; PostgreSQL identifiers stop at 63 bytes and
      // Prisma shortens the column part, so this one name is spelled out.
      name: 'workspace_memberships_organization_membership_id_organizat_fkey',
    },
  ),
  fk(12, 'invitations', 'organizationId', 'organizations'),
  fk(13, 'invitations', 'workspaceId,organizationId', 'workspaces', {
    target: 'id,organizationId',
  }),
  fk(14, 'invitations', 'replacesInvitationId', 'invitations'),
  fk(15, 'organization_memberships', 'acceptedInvitationId', 'invitations'),
  fk(16, 'workspace_memberships', 'acceptedInvitationId', 'invitations'),
  fk(17, 'membership_events', 'organizationMembershipId', 'organization_memberships'),
  fk(18, 'membership_events', 'workspaceMembershipId', 'workspace_memberships'),
  fk(19, 'membership_events', 'invitationId', 'invitations'),
  // §3.3 Boards and cards
  fk(20, 'boards', 'workspaceId', 'workspaces'),
  fk(21, 'cards', 'boardId,workspaceId', 'boards', { target: 'id,workspaceId' }),
  fk(22, 'card_changes', 'cardId', 'cards', SUBTREE),
  fk(23, 'card_field_changes', 'changeId', 'card_changes', SUBTREE),
  fk(24, 'card_assignment_changes', 'changeId', 'card_changes', SUBTREE),
  fk(25, 'cards', 'outcomeChangeId', 'card_changes', SUBTREE),
  fk(26, 'card_changes', 'supersededByChangeId', 'card_changes', SUBTREE),
  fk(27, 'user_board_preferences', 'boardId', 'boards'),
  fk(28, 'user_board_preferences', 'userId', 'users'),
  // §3.4 Comments and attachments
  fk(29, 'comments', 'cardId', 'cards', SUBTREE),
  fk(30, 'comment_versions', 'commentId', 'comments', SUBTREE),
  fk(31, 'upload_attempts', 'cardId', 'cards', SUBTREE),
  fk(32, 'attachments', 'uploadAttemptId', 'upload_attempts', SUBTREE),
  fk(33, 'attachments', 'cardId', 'cards', SUBTREE),
  fk(34, 'attachments', 'addedChangeId', 'card_changes', SUBTREE),
  fk(35, 'attachments', 'removedChangeId', 'card_changes', SUBTREE),
  fk(36, 'card_changes', 'commentId', 'comments', SUBTREE),
  fk(37, 'card_changes', 'commentVersionId', 'comment_versions', SUBTREE),
  // §3.5 Disputes and deletion
  fk(38, 'dispute_cases', 'cardId', 'cards', SUBTREE),
  fk(39, 'dispute_handler_events', 'caseId', 'dispute_cases', SUBTREE),
  fk(40, 'dispute_objections', 'caseId', 'dispute_cases', SUBTREE),
  fk(41, 'dispute_objections', 'targetChangeId', 'card_changes', SUBTREE),
  fk(42, 'dispute_evidence', 'objectionId', 'dispute_objections', SUBTREE),
  fk(43, 'dispute_evidence', 'commentVersionId', 'comment_versions', SUBTREE),
  fk(44, 'dispute_evidence', 'attachmentId', 'attachments', SUBTREE),
  fk(45, 'dispute_evidence', 'cardChangeId', 'card_changes', SUBTREE),
  fk(46, 'dispute_decisions', 'caseId', 'dispute_cases', SUBTREE),
  fk(47, 'dispute_objection_outcomes', 'decisionId', 'dispute_decisions', SUBTREE),
  fk(48, 'dispute_objection_outcomes', 'objectionId', 'dispute_objections', SUBTREE),
  fk(49, 'dispute_objection_outcomes', 'resultingChangeId', 'card_changes', SUBTREE),
  fk(50, 'card_changes', 'decisionId', 'dispute_decisions', SUBTREE),
  fk(51, 'card_assignment_changes', 'duringCaseId', 'dispute_cases', SUBTREE),
  fk(52, 'card_deletion_requests', 'cardId', 'cards', SUBTREE),
  fk(53, 'card_deletion_requests', 'changeId', 'card_changes', SUBTREE),
  fk(54, 'card_deletion_requests', 'rejectedByDecisionId', 'dispute_decisions', SUBTREE),
  fk(55, 'card_deletion_records', 'workspaceId', 'workspaces'),
  // §3.6 Notifications and operations
  fk(56, 'notifications', 'cardId', 'cards', SUBTREE),
  fk(57, 'notifications', 'cardChangeId', 'card_changes', SUBTREE),
  fk(58, 'notifications', 'disputeCaseId', 'dispute_cases', SUBTREE),
  // §3.7 User references (all RESTRICT, ERD §5.1)
  fk(59, 'organizations', 'createdByUserId', 'users'),
  fk(60, 'workspaces', 'createdByUserId', 'users'),
  fk(61, 'boards', 'createdByUserId', 'users'),
  fk(62, 'boards', 'archivedByUserId', 'users'),
  fk(63, 'cards', 'createdByUserId', 'users'),
  fk(64, 'cards', 'assigneeUserId', 'users'),
  fk(65, 'cards', 'reviewerUserId', 'users'),
  fk(66, 'invitations', 'inviterUserId', 'users'),
  fk(67, 'invitations', 'acceptedByUserId', 'users'),
  fk(68, 'membership_events', 'actorUserId', 'users'),
  fk(69, 'card_changes', 'actorUserId', 'users'),
  fk(70, 'card_assignment_changes', 'previousUserId', 'users'),
  fk(71, 'card_assignment_changes', 'newUserId', 'users'),
  fk(72, 'comments', 'authorUserId', 'users'),
  fk(73, 'upload_attempts', 'actorUserId', 'users'),
  fk(74, 'dispute_cases', 'handlerUserId', 'users'),
  fk(75, 'dispute_handler_events', 'fromUserId', 'users'),
  fk(76, 'dispute_handler_events', 'toUserId', 'users'),
  fk(77, 'dispute_handler_events', 'actorUserId', 'users'),
  fk(78, 'dispute_objections', 'submittedByUserId', 'users'),
  fk(79, 'dispute_decisions', 'decidedByUserId', 'users'),
  fk(80, 'card_deletion_records', 'deletedByUserId', 'users'),
  fk(81, 'operation_receipts', 'actorUserId', 'users'),
  fk(82, 'notifications', 'recipientUserId', 'users'),
  fk(83, 'notifications', 'actorUserId', 'users'),
  // §3.4 item 84, added by ERD v1.5 after the user references
  fk(84, 'card_changes', 'attachmentId', 'attachments', SUBTREE),
];

// ---------------------------------------------------------------------------------------------
// ERD §2 per-entity constraints and §1.1 text rules: CHECK constraints (61)
// ---------------------------------------------------------------------------------------------

/** ERD §1.1: required text is `btrim(col) <> ''`. */
function nonblank(tableName: string, field: string, erd: string): ExpectedCheck {
  const col = snake(field);
  return {
    name: `${tableName}_${col}_nonblank`,
    table: tableName,
    columns: [col],
    fragments: ['btrim('],
    erd,
  };
}

/** ERD §1.1: a maximum length is `char_length(col) <= n`. */
function maxLength(tableName: string, field: string, limit: number, erd: string): ExpectedCheck {
  const col = snake(field);
  return {
    name: `${tableName}_${col}_max_length`,
    table: tableName,
    columns: [col],
    fragments: ['char_length(', `<= ${String(limit)}`],
    erd,
  };
}

/** A named rule over `fields`, whose definition must carry every one of `fragments`. */
function rule(
  name: string,
  tableName: string,
  fields: string,
  fragments: string[],
  erd: string,
): ExpectedCheck {
  return { name, table: tableName, columns: snakeList(fields), fragments, erd };
}

const CHECKS: ExpectedCheck[] = [
  // §2.1 User
  nonblank('users', 'name', '§2.1 User'),
  maxLength('users', 'name', 100, '§2.1 User'),
  // §2.2 Organization, Workspace, WorkspaceStatusLabel
  nonblank('organizations', 'name', '§2.2 Organization'),
  maxLength('organizations', 'name', 100, '§2.2 Organization'),
  maxLength('organizations', 'description', 1000, '§2.2 Organization'),
  nonblank('workspaces', 'name', '§2.2 Workspace'),
  maxLength('workspaces', 'name', 100, '§2.2 Workspace'),
  maxLength('workspaces', 'description', 1000, '§2.2 Workspace'),
  rule(
    'workspaces_activated_at_iff_active',
    'workspaces',
    'activatedAt,status',
    ["'ACTIVE'", 'IS NOT NULL'],
    '§2.2 Workspace (activatedAt set iff ACTIVE)',
  ),
  nonblank('workspace_status_labels', 'displayName', '§2.2 WorkspaceStatusLabel'),
  maxLength('workspace_status_labels', 'displayName', 40, '§2.2 WorkspaceStatusLabel'),
  // §2.2 OrganizationMembership, WorkspaceMembership
  rule(
    'organization_memberships_end_reason_iff_ended',
    'organization_memberships',
    'endReason,status',
    ["'ENDED'", 'IS NOT NULL'],
    '§2.2 OrganizationMembership (endReason required iff ENDED)',
  ),
  rule(
    'organization_memberships_end_reason_values',
    'organization_memberships',
    'endReason',
    ["'REMOVED'", "'LEFT'"],
    '§2.2 OrganizationMembership (REMOVED or LEFT only)',
  ),
  rule(
    'organization_memberships_ended_at_iff_ended',
    'organization_memberships',
    'endedAt,status',
    ["'ENDED'", 'IS NOT NULL'],
    '§2.2 OrganizationMembership (endedAt set iff ENDED)',
  ),
  rule(
    'workspace_memberships_end_reason_iff_ended',
    'workspace_memberships',
    'endReason,status',
    ["'ENDED'", 'IS NOT NULL'],
    '§2.2 WorkspaceMembership (endReason required iff ENDED)',
  ),
  rule(
    'workspace_memberships_ended_at_iff_ended',
    'workspace_memberships',
    'endedAt,status',
    ["'ENDED'", 'IS NOT NULL'],
    '§2.2 WorkspaceMembership (endedAt set iff ENDED)',
  ),
  // §2.2 Invitation, MembershipEvent
  rule(
    'invitations_accepted_by_user_id_with_accepted_at',
    'invitations',
    'acceptedByUserId,acceptedAt',
    ['IS NULL'],
    '§2.2 Invitation (acceptedByUserId set together with acceptedAt)',
  ),
  rule(
    'membership_events_exactly_one_episode',
    'membership_events',
    'organizationMembershipId,workspaceMembershipId',
    ['num_nonnulls(', '= 1'],
    '§2.2 MembershipEvent',
  ),
  rule(
    'membership_events_invitation_iff_promoted',
    'membership_events',
    'invitationId,eventType',
    ["'PROMOTED_TO_OWNER'", 'IS NOT NULL'],
    '§2.2 MembershipEvent (invitationId set iff PROMOTED_TO_OWNER)',
  ),
  // §2.3 Board
  nonblank('boards', 'name', '§2.3 Board'),
  maxLength('boards', 'name', 100, '§2.3 Board'),
  maxLength('boards', 'description', 1000, '§2.3 Board'),
  rule(
    'boards_archived_by_user_id_with_archived_at',
    'boards',
    'archivedByUserId,archivedAt',
    ['IS NULL'],
    '§2.3 Board (archivedByUserId set together with archivedAt)',
  ),
  // §2.3 Card
  nonblank('cards', 'title', '§2.3 Card'),
  maxLength('cards', 'title', 200, '§2.3 Card'),
  maxLength('cards', 'description', 10000, '§2.3 Card'),
  rule(
    'cards_revision_requested_in_progress',
    'cards',
    'revisionRequested,status',
    ["'IN_PROGRESS'"],
    '§2.3 Card (NOT revisionRequested OR status = IN_PROGRESS)',
  ),
  rule(
    'cards_done_effective_completed_at',
    'cards',
    'status,effectiveCompletedAt',
    ["'DONE'", 'IS NOT NULL'],
    '§2.3 Card (status <> DONE OR effectiveCompletedAt IS NOT NULL)',
  ),
  rule(
    'cards_outcome_change_iff_done_or_cancelled',
    'cards',
    'status,outcomeChangeId',
    ["'DONE'", "'CANCELLED'", 'IS NOT NULL'],
    '§2.3 Card (status IN DONE, CANCELLED = outcomeChangeId IS NOT NULL)',
  ),
  // §2.3 CardChange, "Constraints" list and field notes
  rule(
    'card_changes_resolution_iff_no_dispute_closes_at',
    'card_changes',
    'changeType,disputeClosesAt',
    ["'RESOLUTION_APPLIED'", 'IS NULL'],
    '§2.3 CardChange, Constraints 1',
  ),
  rule(
    'card_changes_resolution_iff_not_applicable',
    'card_changes',
    'changeType,finality',
    ["'RESOLUTION_APPLIED'", "'NOT_APPLICABLE'"],
    '§2.3 CardChange, Constraints 2',
  ),
  rule(
    'card_changes_final_requires_anchor_verified',
    'card_changes',
    'finality,anchorVerified',
    ["'FINAL'"],
    '§2.3 CardChange, Constraints 3',
  ),
  rule(
    'card_changes_comment_id_required_for_comment_changes',
    'card_changes',
    'changeType,commentId',
    ["'COMMENT_EDITED'", "'COMMENT_DELETED'", 'IS NOT NULL'],
    '§2.3 CardChange, Constraints 4',
  ),
  rule(
    'card_changes_comment_version_id_required_for_edit',
    'card_changes',
    'changeType,commentVersionId',
    ["'COMMENT_EDITED'", 'IS NOT NULL'],
    '§2.3 CardChange, Constraints 5',
  ),
  rule(
    'card_changes_work_summary_iff_submitted_completed',
    'card_changes',
    'workSummary,changeType',
    ["'SUBMITTED'", "'COMPLETED'", 'IS NOT NULL'],
    '§2.3 CardChange (workSummary required iff SUBMITTED, COMPLETED)',
  ),
  nonblank('card_changes', 'workSummary', '§2.3 CardChange'),
  maxLength('card_changes', 'workSummary', 5000, '§2.3 CardChange'),
  rule(
    'card_changes_reason_iff_revision_or_cancel',
    'card_changes',
    'reason,changeType',
    ["'REVISION_REQUESTED'", "'CANCELLED'", 'IS NOT NULL'],
    '§2.3 CardChange (reason required iff REVISION_REQUESTED, CANCELLED)',
  ),
  nonblank('card_changes', 'reason', '§2.3 CardChange'),
  maxLength('card_changes', 'reason', 5000, '§2.3 CardChange'),
  rule(
    'card_changes_decision_id_iff_resolution_applied',
    'card_changes',
    'changeType,decisionId',
    ["'RESOLUTION_APPLIED'", 'IS NOT NULL'],
    '§2.3 CardChange (decisionId set iff RESOLUTION_APPLIED)',
  ),
  rule(
    'card_changes_attachment_id_iff_attachment_change',
    'card_changes',
    'changeType,attachmentId',
    ["'ATTACHMENT_ADDED'", "'ATTACHMENT_REMOVED'", 'IS NOT NULL'],
    '§2.3 CardChange (attachmentId set iff ATTACHMENT_ADDED, ATTACHMENT_REMOVED)',
  ),
  // §2.4 CommentVersion, Attachment
  nonblank('comment_versions', 'body', '§2.4 CommentVersion'),
  maxLength('comment_versions', 'body', 5000, '§2.4 CommentVersion'),
  rule(
    'attachments_content_type_allowed',
    'attachments',
    'contentType',
    [
      "'application/pdf'",
      "'application/vnd.openxmlformats-officedocument.wordprocessingml.document'",
      "'text/plain'",
      "'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'",
      "'text/csv'",
      "'application/vnd.openxmlformats-officedocument.presentationml.presentation'",
      "'image/jpeg'",
      "'image/png'",
      "'image/webp'",
    ],
    '§2.4 Attachment (the FR-22 allowlist: nine types decided by the project owner, 2026-10-08)',
  ),
  rule(
    'attachments_size_bytes_range',
    'attachments',
    'sizeBytes',
    ['>= 1', '<= 10000000'],
    '§2.4 Attachment (BETWEEN 1 AND 10000000)',
  ),
  rule(
    'attachments_removed_change_id_iff_not_active',
    'attachments',
    'state,removedChangeId',
    ["'ACTIVE'", 'IS NOT NULL'],
    '§2.4 Attachment (removedChangeId set iff state <> ACTIVE)',
  ),
  // §2.5 Disputes
  rule(
    'dispute_cases_closed_at_iff_closed',
    'dispute_cases',
    'status,closedAt',
    ["'CLOSED'", 'IS NOT NULL'],
    '§2.5 DisputeCase (closedAt set iff CLOSED)',
  ),
  rule(
    'dispute_handler_events_release_reason_iff_released',
    'dispute_handler_events',
    'eventType,releaseReason',
    ["'RELEASED'", 'IS NOT NULL'],
    '§2.5 DisputeHandlerEvent (releaseReason required iff RELEASED)',
  ),
  rule(
    'dispute_objections_manual_fields_required',
    'dispute_objections',
    'kind,reason,expectedOutcome',
    ["'MANUAL_OBJECTION'", 'IS NOT NULL'],
    '§2.5 DisputeObjection, Constraints (manual fields)',
  ),
  rule(
    'dispute_objections_conflict_fields_required',
    'dispute_objections',
    'kind,proposedCommand,observedContextRef',
    ["'CONFLICT_PROPOSAL'", 'IS NOT NULL'],
    '§2.5 DisputeObjection, Constraints (conflict fields)',
  ),
  nonblank('dispute_objections', 'reason', '§2.5 DisputeObjection'),
  maxLength('dispute_objections', 'reason', 5000, '§2.5 DisputeObjection'),
  nonblank('dispute_objections', 'expectedOutcome', '§2.5 DisputeObjection'),
  maxLength('dispute_objections', 'expectedOutcome', 5000, '§2.5 DisputeObjection'),
  rule(
    'dispute_evidence_exactly_one_source',
    'dispute_evidence',
    'commentVersionId,attachmentId,cardChangeId',
    ['num_nonnulls(', '= 1'],
    '§2.5 DisputeEvidence',
  ),
  nonblank('dispute_decisions', 'reason', '§2.5 DisputeDecision'),
  maxLength('dispute_decisions', 'reason', 5000, '§2.5 DisputeDecision'),
  rule(
    'dispute_objection_outcomes_resulting_change_unless_preserved',
    'dispute_objection_outcomes',
    'outcome,resultingChangeId',
    ["'PRESERVE_SAVED'", 'IS NOT NULL'],
    '§2.5 DisputeObjectionOutcome',
  ),
  // §2.6 CardDeletionRequest, §2.7 Notification
  rule(
    'card_deletion_requests_rejected_by_decision_id_iff_rejected',
    'card_deletion_requests',
    'status,rejectedByDecisionId',
    ["'REJECTED'", 'IS NOT NULL'],
    '§2.6 CardDeletionRequest (rejectedByDecisionId set iff REJECTED)',
  ),
  rule(
    'notifications_recipient_user_id_not_actor',
    'notifications',
    'recipientUserId,actorUserId',
    ['IS DISTINCT FROM'],
    '§2.7 Notification',
  ),
];

// ---------------------------------------------------------------------------------------------
// ERD §5.4: indexes that no primary key or unique provides (45)
// ---------------------------------------------------------------------------------------------

function qIndex(
  name: string,
  tableName: string,
  keys: string[],
  serves: string,
  options: { where?: string; desc?: string[] } = {},
): ExpectedIndex {
  return {
    name,
    table: tableName,
    keys,
    desc: options.desc ?? [],
    ...(options.where === undefined ? {} : { where: options.where }),
    serves,
    erd: `§5.4 ${serves}`,
  };
}

/**
 * ERD §5.4, intro: "every FK used by a cascade or a frequent join gets an index unless one of the
 * composite indexes below already leads with it". A partial index cannot serve a cascade over
 * every row, so it does not count. The erd-schema spec re-derives this list from the foreign keys
 * above and fails if it is not exactly the set of cascade foreign keys that nothing else leads.
 */
function fkIndex(tableName: string, field: string): ExpectedIndex {
  const col = snake(field);
  return {
    name: `${tableName}_${col}_idx`,
    table: tableName,
    keys: [col],
    desc: [],
    serves: `${tableName}.${col}`,
    erd: '§5.4 foreign-key rule, §5.1 cascade',
  };
}

const INDEXES: ExpectedIndex[] = [
  // Q-01 Authorize a user in a workspace
  qIndex(
    'workspace_memberships_active_user_workspace_idx',
    'workspace_memberships',
    ['user_id', 'workspace_id'],
    'Q-01',
    { where: "status = 'ACTIVE'" },
  ),
  qIndex(
    'organization_memberships_active_user_organization_idx',
    'organization_memberships',
    ['user_id', 'organization_id'],
    'Q-01',
    { where: "status = 'ACTIVE'" },
  ),
  // Q-02 Count active owners of a scope
  qIndex(
    'workspace_memberships_active_owner_workspace_idx',
    'workspace_memberships',
    ['workspace_id'],
    'Q-02',
    { where: "status = 'ACTIVE' AND role = 'OWNER'" },
  ),
  qIndex(
    'organization_memberships_active_owner_organization_idx',
    'organization_memberships',
    ['organization_id'],
    'Q-02',
    { where: "status = 'ACTIVE' AND role = 'OWNER'" },
  ),
  // Q-05 Assignment-hold check
  qIndex('cards_assignee_user_id_idx', 'cards', ['assignee_user_id'], 'Q-05'),
  qIndex('cards_reviewer_user_id_idx', 'cards', ['reviewer_user_id'], 'Q-05'),
  // Q-08 Comment page (cursor)
  qIndex('comments_card_id_created_at_id_idx', 'comments', ['card_id', 'created_at', 'id'], 'Q-08'),
  // Q-09 Notification inbox (cursor) and unread badge
  qIndex(
    'notifications_recipient_user_id_created_at_id_idx',
    'notifications',
    ['recipient_user_id', 'created_at', 'id'],
    'Q-09',
    { desc: ['created_at', 'id'] },
  ),
  qIndex(
    'notifications_recipient_unread_idx',
    'notifications',
    ['recipient_user_id', 'created_at', 'id'],
    'Q-09',
    { where: 'read_at IS NULL', desc: ['created_at', 'id'] },
  ),
  // Q-10 Anchor verification backlog, Q-11 Finalizer
  qIndex('card_changes_anchor_backlog_idx', 'card_changes', ['persisted_at'], 'Q-10', {
    where: 'dispute_closes_at IS NOT NULL AND NOT anchor_verified',
  }),
  qIndex('card_changes_open_dispute_closes_at_idx', 'card_changes', ['dispute_closes_at'], 'Q-11', {
    where: "finality = 'OPEN'",
  }),
  // Q-12 Retained file cleanup, Q-13 Active attachment count
  qIndex(
    'attachments_removed_change_id_removed_idx',
    'attachments',
    ['removed_change_id'],
    'Q-12',
    { where: "state = 'REMOVED'" },
  ),
  qIndex('attachments_card_id_removed_idx', 'attachments', ['card_id'], 'Q-12', {
    where: "state = 'REMOVED'",
  }),
  qIndex('attachments_card_id_active_idx', 'attachments', ['card_id'], 'Q-13', {
    where: "state = 'ACTIVE'",
  }),
  // Q-14 Job claim
  qIndex('jobs_run_after_claimable_idx', 'jobs', ['run_after'], 'Q-14', {
    where: "status IN ('PENDING', 'FAILED_RETRYABLE')",
  }),
  // Q-15 Purge and retention cleanup of receipts and jobs
  qIndex('operation_receipts_card_id_idx', 'operation_receipts', ['card_id'], 'Q-15'),
  qIndex('operation_receipts_created_at_idx', 'operation_receipts', ['created_at'], 'Q-15'),
  qIndex('jobs_payload_card_id_idx', 'jobs', ["(payload ->> 'cardId')"], 'Q-15'),
  // Q-16 Pending invitations for an email
  qIndex('invitations_email_pending_idx', 'invitations', ['email'], 'Q-16', {
    where: "status = 'PENDING'",
  }),
  // Q-17 Deletion records visible to owners
  qIndex(
    'card_deletion_records_workspace_id_deleted_at_idx',
    'card_deletion_records',
    ['workspace_id', 'deleted_at'],
    'Q-17',
  ),
  // Q-18 Latest ended organization episode of a user
  qIndex(
    'organization_memberships_ended_latest_idx',
    'organization_memberships',
    ['organization_id', 'user_id', 'ended_at'],
    'Q-18',
    { where: "status = 'ENDED'", desc: ['ended_at'] },
  ),
  // The 24 foreign-key indexes (see fkIndex)
  fkIndex('card_changes', 'supersededByChangeId'),
  fkIndex('card_changes', 'decisionId'),
  fkIndex('card_changes', 'attachmentId'),
  fkIndex('card_changes', 'commentId'),
  fkIndex('card_assignment_changes', 'duringCaseId'),
  fkIndex('upload_attempts', 'cardId'),
  fkIndex('attachments', 'cardId'),
  fkIndex('attachments', 'addedChangeId'),
  fkIndex('attachments', 'removedChangeId'),
  fkIndex('dispute_cases', 'cardId'),
  fkIndex('dispute_handler_events', 'caseId'),
  fkIndex('dispute_objections', 'caseId'),
  fkIndex('dispute_objections', 'targetChangeId'),
  fkIndex('dispute_evidence', 'objectionId'),
  fkIndex('dispute_evidence', 'commentVersionId'),
  fkIndex('dispute_evidence', 'attachmentId'),
  fkIndex('dispute_evidence', 'cardChangeId'),
  fkIndex('dispute_objection_outcomes', 'decisionId'),
  fkIndex('dispute_objection_outcomes', 'resultingChangeId'),
  fkIndex('card_deletion_requests', 'cardId'),
  fkIndex('card_deletion_requests', 'rejectedByDecisionId'),
  fkIndex('notifications', 'cardId'),
  fkIndex('notifications', 'cardChangeId'),
  fkIndex('notifications', 'disputeCaseId'),
];

// ---------------------------------------------------------------------------------------------
// ERD §5.2: triggers and their functions
// ---------------------------------------------------------------------------------------------

const TRIGGERS: ExpectedTrigger[] = [
  {
    name: 'workspaces_review_required_freeze_trg',
    table: 'workspaces',
    timing: 'BEFORE',
    event: 'UPDATE OF review_required',
    function: 'workspaces_review_required_freeze',
    erd: '§5.2 (reviewRequired immutable once firstCardCreatedAt is set)',
  },
  {
    name: 'organization_memberships_role_promotion_only_trg',
    table: 'organization_memberships',
    timing: 'BEFORE',
    event: 'UPDATE OF role',
    function: 'membership_role_promotion_only',
    erd: '§5.2 (role changes only MEMBER to OWNER)',
  },
  {
    name: 'workspace_memberships_role_promotion_only_trg',
    table: 'workspace_memberships',
    timing: 'BEFORE',
    event: 'UPDATE OF role',
    function: 'membership_role_promotion_only',
    erd: '§5.2 (role changes only MEMBER to OWNER)',
  },
];

const FUNCTIONS: ExpectedFunction[] = [
  { name: 'workspaces_review_required_freeze', returns: 'trigger', erd: '§5.2' },
  { name: 'membership_role_promotion_only', returns: 'trigger', erd: '§5.2' },
];

export const ERD_MANIFEST: ErdManifest = {
  tables: TABLES,
  enums: ENUMS,
  uniques: UNIQUES,
  foreignKeys: FOREIGN_KEYS,
  checks: CHECKS,
  indexes: INDEXES,
  triggers: TRIGGERS,
  functions: FUNCTIONS,
  extensions: [
    { name: 'citext', erd: '§1.1 (User.email, GoogleIdentity.emailAtLink, Invitation.email)' },
    {
      name: 'plpgsql',
      erd: '§5.2 (PostgreSQL built-in language; the two trigger functions are written in it)',
    },
  ],
  allowedExtraTables: [
    {
      name: 'harness_counters',
      reason:
        'Test harness table kept by decision of the project owner (2026-10-08); not an ERD entity, revisited at the Backend Gate.',
    },
    { name: '_prisma_migrations', reason: "Prisma's migration history." },
  ],
};
