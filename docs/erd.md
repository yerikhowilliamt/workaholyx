# ERD: Workaholyx

**Version:** 1.8  
**Date:** 2026-12-22  
**Status:** Final — approved data-model baseline. Final means the model is agreed; no migration, schema, or query plan has been implemented or measured.  
**Baseline:** [PRD v1.2](prd.md) and [System Design v1.14](system-design.md).

Version 1.1 applies the consistency review of 2026-09-24:
- In-place promotion by invitation (D-20).
- Emailed tokens derived from a server key (D-21).
- Comment edits and deletions recorded as card changes (D-22). This removes the comment-version targets from disputes.
- Retained-file purge tied to the removal change's finality.
- Resolution changes treated as final outcomes for board archive.
- Removal of the unreachable `COMPLETED` deletion-request status.
- Readmission after organization removal only by an Organization Owner (D-24).

D-23, which covers the 15-minute context rule and the explicit draft rebase, needs no schema change.

Version 1.2 moves the baseline to System Design v1.2, which adds the organization metadata path to the lock matrix (System Design §4.8.3). The data model is unchanged.

Version 1.3 moves the baseline to System Design v1.4. System Design v1.3 and v1.4 add rows to the lock matrix (System Design §4.8.3): workspace creation, the personal board preference and operation reconciliation. Section 2.7 now states what a reconciliation tombstone stores. The data model is unchanged.

Version 1.4 moves the baseline to System Design v1.5, which lets a stored refusal name the request field it is about (System Design §4.8.4). Section 2.7 now states what `resultRef` holds for a `REJECTED` receipt. The data model is unchanged.

Version 1.5 adds `CardChange.attachmentId` (set iff the change is `ATTACHMENT_ADDED` or `ATTACHMENT_REMOVED`), its foreign key to `Attachment` and relationship 84. A removal change could name its file only through `Attachment.removedChangeId`, which a decision clears when it restores the file, so after a restore the history and the staleness check could no longer name the file of the removal. The change now names its file itself, and `Attachment.addedChangeId` and `removedChangeId` are unchanged. The migration backfills every existing attachment change. The CHECK below is added by a later migration, shipped in the release after the one that carries the code writing the column, because a deploy applies a migration before it replaces the running API and the previous release inserts attachment changes without `attachmentId` (System Design 6.1, expand → migrate → contract).

Version 1.6 changes when an `OperationReceipt` is deleted: once seven days have passed since `createdAt` **and** at least 24 hours have passed since the time inside its UUIDv7 ID (Section 2.7, Section 5.5). A reconciliation tombstone fences any ID, also one whose time lies in the future (System Design 4.8.4). Deleted seven days after registration alone, such a tombstone could be gone while its ID is still inside the 24-hour horizon, and a command sent with that ID could then apply after the client was told `NOT_APPLIED`. The data model is unchanged.

Version 1.7 moves the baseline to System Design v1.6, which lets a file removed by a resolution be purged (System Design 5.4.3). The `Attachment` note now names a `RESOLUTION_APPLIED` removal change as settled: it has no window and cannot be disputed (FR-30). The invariant table of Section 5.3 and the retention table of Section 5.5 state the same rule. The data model is unchanged.

Version 1.8 moves the baseline to System Design v1.12. System Design v1.7 to v1.12 change the deletion journal and the purge, the daily journal check, the recovery of an ownership, the meaning of a `workspace` invalidation and the outcomes a decision can choose; none adds or changes a table, column, type or constraint. The data model is unchanged. On 2026-12-26 the baseline line moved to System Design v1.13, which changes only what a page of the web app keeps in memory (Section 4.6); this document stays at version 1.8. On 2026-12-27 it moved to System Design v1.14, which again changes only that; this document stays at version 1.8.

## 1. Scope

This ERD covers the PostgreSQL data model of the Workaholyx MVP: identity, organization and workspace governance, boards and cards with their history, comments and attachments, disputes, delayed permanent deletion, operation receipts, notifications, and durable jobs.

Explicitly excluded:

- Data outside PostgreSQL: attachment bytes, the deletion journal, the security journal, and backups in S3 (System Design 5.4.1). Only their object keys appear here.
- Realtime state: Socket.IO rooms and Redis Pub/Sub messages are not durable.
- Client-only state: drafts, filters, and cache.
- Deferred product features (PRD Section 4): organization/workspace archive or deletion, account email change, Google unlinking, account merging, owner demotion. No columns exist for them.
- History tables for board archive/restore and for organization/workspace/board metadata edits. PRD FR-24 requires card history only; see Section 6.

Mechanisms that this model supports but does not define — the window anchor, conflict classification, lock order, operation reconciliation, purge and restore protocols, and configured limits — are specified in System Design Sections 4.8, 5.4 and 6.2 and are referenced rather than restated.

### 1.1 Conventions

| Topic | Convention |
| --- | --- |
| ORM naming | Prisma (D-11). Models are PascalCase singular (`CardChange`); fields are camelCase (`assigneeUserId`). This document uses these names. |
| Database naming | Every model maps to a snake_case plural table with `@@map` (`card_changes`); every field maps to a snake_case column with `@map` (`assignee_user_id`). Enums map to snake_case type names; values are UPPER_SNAKE_CASE. |
| Primary keys | `uuid`, generated by the application as UUIDv7 for index locality. Composite or natural keys are noted per entity. |
| Time | `timestamptz`, UTC. Workspace timezone affects display and input only. |
| Common columns | Every model has `createdAt timestamptz NOT NULL DEFAULT now()`. `updatedAt` exists only where listed. They are omitted from the field tables unless they carry meaning. |
| Nonblank text | The application stores human-entered text trimmed, so length limits "after trimming" (System Design 6.2) apply to the stored value. Required text uses `CHECK (btrim(col) <> '')`; maximum lengths use `CHECK (char_length(col) <= n)`. |
| Current vs. historical | Fields marked **current** are mutable state. All other fields are written once, except lifecycle timestamps set by a documented transition. History rows are append-only. |
| Raw SQL | Prisma's schema language cannot express partial unique indexes, deferrable constraints, `CHECK` constraints, expression indexes, or `citext`. These are added in hand-written SQL migrations and listed in Section 5. |

### 1.2 Normalization and deliberate denormalization

The model is normalized by default. Values derivable from another row are not stored: for example, an attachment's uploader and upload time come from its `addedChange`, a deletion request's earliest deletion time is its request change's `disputeClosesAt`, a removed attachment's retention follows its removal change's `finality`, and a notification's workspace comes from its card.

Denormalized columns, each with its reason:

| Column | Reason |
| --- | --- |
| `Card.workspaceId` | Every card read and write is authorized by workspace; storing it avoids a join through `Board` on the hottest path. A composite FK to `Board(id, workspaceId)` prevents drift. |
| `WorkspaceMembership.organizationId` | Needed by the composite FKs that bind a workspace episode to the same user's organization episode and to a workspace of the same organization. |
| `Invitation.organizationId` for workspace invitations | One column serves both invitation scopes and the duplicate-invitation index; a composite FK to `Workspace(id, organizationId)` prevents drift. |
| `OperationReceipt.cardId` | Receipts have no FKs to card-scoped rows, only to their actor. They are purged by scope, and this column lets the purge find every receipt for a card and its children. |
| `CardDeletionRecord.workspaceId` | The card row no longer exists; the workspace is the only way to scope visibility of the record. |
| `Card.outcomeChangeId` | The board summary shows when a Done/Cancelled outcome becomes final without scanning card history for every card. |

## 2. Entities

### 2.1 Identity

#### User

Table `users`. One Workaholyx account, independent of how it signs in.

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | Stable internal identity. |
| email | citext | NOT NULL, UNIQUE | Normalized; immutable because email change is out of scope. |
| name | text | NOT NULL, nonblank, ≤100 | |
| emailVerifiedAt | timestamptz | | NULL until verified; password registrations cannot use the application while NULL (FR-01). |
| updatedAt | timestamptz | NOT NULL | **current**. |

#### PasswordCredential

Table `password_credentials`. Optional; absence means Google-only sign-in (FR-01).

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| userId | uuid | PK, FK → User | One password per account. |
| passwordHash | text | NOT NULL | Encoded hash including parameters (Argon2id candidate). |
| requiresReset | boolean | NOT NULL, default false | Set by restore reconciliation when the password changed after the backup point; password sign-in is refused until reset (System Design 5.4.4). |
| updatedAt | timestamptz | NOT NULL | **current**. |

#### GoogleIdentity

Table `google_identities`. An explicitly linked Google account (FR-01).

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| userId | uuid | NOT NULL, FK → User, UNIQUE | One Google identity per account. |
| providerSubject | text | NOT NULL, UNIQUE | Google `sub`; the unique constraint prevents linking one Google account to two users concurrently. |
| emailAtLink | citext | | Informational; matching email never merges accounts. |

#### AuthToken

Table `auth_tokens`. Purpose-bound, single-use tokens.

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| userId | uuid | NOT NULL, FK → User | |
| purpose | AuthTokenPurpose | NOT NULL | |
| tokenVerifier | bytea | NOT NULL, UNIQUE | Hash of the token. Emailed tokens are derived from the server key and this row's ID (D-21), so the raw token is never stored. |
| tokenKeyVersion | smallint | NOT NULL | Version of the derivation key (System Design 6.2). |
| expiresAt | timestamptz | NOT NULL | 24 h verification, 1 h reset, 10 min Google link (System Design 6.2). |
| consumedAt | timestamptz | | Set atomically on use. |

#### Session

Table `sessions`. Opaque server-side sessions shared by all API processes.

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| userId | uuid | NOT NULL, FK → User | |
| tokenVerifier | bytea | NOT NULL, UNIQUE | |
| expiresAt | timestamptz | NOT NULL | Absolute expiry, 30 days. |
| lastSeenAt | timestamptz | NOT NULL | **current**; idle expiry after 7 days. Updates are throttled. |
| revokedAt | timestamptz | | Logout, password change/reset, or restore. |

A session proves identity only; authorization always reads current membership rows.

### 2.2 Governance

#### Organization

Table `organizations`. Its row is also the organization access guard in the lock order (System Design 4.8.3).

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| name | text | NOT NULL, nonblank, ≤100 | **current**; Organization Owners only (FR-41). |
| description | text | ≤1,000 | **current**. |
| createdByUserId | uuid | NOT NULL, FK → User | The creator receives an OWNER episode in the same transaction (FR-03). |
| updatedAt | timestamptz | NOT NULL | **current**. |

#### OrganizationMembership

Table `organization_memberships`. One row per membership **episode**; re-entry after removal or departure creates a new row.

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| organizationId | uuid | NOT NULL, FK → Organization | |
| userId | uuid | NOT NULL, FK → User | |
| role | Role | NOT NULL | **current**; changes only `MEMBER` → `OWNER` when this user accepts an OWNER invitation for the organization (D-20). Demotion is out of scope. |
| status | MembershipStatus | NOT NULL | **current**. |
| endReason | MembershipEndReason | | Required iff `status = 'ENDED'`; `REMOVED` or `LEFT` only. |
| acceptedInvitationId | uuid | FK → Invitation, UNIQUE | NULL for the organization creator. |
| joinedAt | timestamptz | NOT NULL | |
| deactivatedAt | timestamptz | | **current**; cleared on reactivation (history in `MembershipEvent`). |
| endedAt | timestamptz | | Set iff ENDED. |

#### Workspace

Table `workspaces`.

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | UNIQUE `(id, organizationId)` for composite FKs. |
| organizationId | uuid | NOT NULL, FK → Organization | |
| name | text | NOT NULL, nonblank, ≤100 | **current**; Workspace Owners only (FR-41). |
| description | text | ≤1,000 | **current**. |
| status | WorkspaceStatus | NOT NULL | **current**; `PENDING_ACTIVATION` → `ACTIVE` on first owner acceptance, never back (FR-06). |
| activatedAt | timestamptz | | Set iff `ACTIVE`. |
| reviewRequired | boolean | NOT NULL | **current** until locked. |
| firstCardCreatedAt | timestamptz | | Durable first-use marker; once set, `reviewRequired` is immutable, even after that card is deleted (FR-11). |
| timezone | text | NOT NULL | IANA name; defaults to the creating browser's timezone, UTC fallback (D-18). Changing it never rewrites deadlines (FR-38). |
| createdByUserId | uuid | NOT NULL, FK → User | Grants no workspace role (FR-06). |
| updatedAt | timestamptz | NOT NULL | **current**. |

#### WorkspaceStatusLabel

Table `workspace_status_labels`. Display names only; workflow semantics stay canonical (FR-11).

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| workspaceId | uuid | PK, FK → Workspace | |
| status | CardStatus | PK | |
| displayName | text | NOT NULL, nonblank, ≤40 | **current**. |

Six rows are seeded when the workspace is created.

#### WorkspaceMembership

Table `workspace_memberships`. One row per workspace membership episode.

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| workspaceId | uuid | NOT NULL | Composite FK `(workspaceId, organizationId)` → `Workspace(id, organizationId)`. |
| organizationId | uuid | NOT NULL | Denormalized (Section 1.2). |
| userId | uuid | NOT NULL, FK → User | |
| organizationMembershipId | uuid | NOT NULL | Composite FK `(organizationMembershipId, organizationId, userId)` → `OrganizationMembership(id, organizationId, userId)`. |
| role | Role | NOT NULL | **current**; owners are appointed only by invitation (FR-07). An existing `ACTIVE` member who accepts an OWNER invitation is promoted in this episode (D-20), keeping `reviewerEligible` and assignments. Demotion is out of scope. |
| reviewerEligible | boolean | NOT NULL, default false | **current**; never restored implicitly on re-entry (FR-12). |
| status | MembershipStatus | NOT NULL | **current**. |
| endReason | MembershipEndReason | | Required iff ENDED. |
| acceptedInvitationId | uuid | NOT NULL, FK → Invitation, UNIQUE | Every workspace episode starts from an invitation. |
| joinedAt | timestamptz | NOT NULL | |
| deactivatedAt | timestamptz | | **current**. |
| endedAt | timestamptz | | Set iff ENDED. |
| updatedAt | timestamptz | NOT NULL | **current**. |

Effective workspace access requires both the organization episode and the workspace episode to be `ACTIVE`. An active Organization Owner additionally has read-only access to every workspace in the organization without a workspace episode (FR-10).

#### MembershipEvent

Table `membership_events`. Append-only governance history: who changed whose access, and when. Also the source of the revocations written to the security journal (System Design 5.4.4).

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| organizationMembershipId | uuid | FK → OrganizationMembership | Exactly one of the two episode FKs is set (CHECK `num_nonnulls(...) = 1`). |
| workspaceMembershipId | uuid | FK → WorkspaceMembership | |
| actorUserId | uuid | NOT NULL, FK → User | Equals the subject for departure and for acceptance. |
| eventType | MembershipEventType | NOT NULL | |
| invitationId | uuid | FK → Invitation, UNIQUE | Set iff `eventType = 'PROMOTED_TO_OWNER'`: the accepted OWNER invitation (D-20). Joining invitations are on the episode itself. |
| occurredAt | timestamptz | NOT NULL | |

Organization, workspace and subject user are derived from the episode.

#### Invitation

Table `invitations`.

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| organizationId | uuid | NOT NULL, FK → Organization | |
| workspaceId | uuid | | NULL for organization invitations; otherwise composite FK `(workspaceId, organizationId)` → `Workspace`. |
| email | citext | NOT NULL | Acceptance requires an account with the same verified email (FR-02). |
| role | Role | NOT NULL | |
| inviterUserId | uuid | NOT NULL, FK → User | Inviter authority is rechecked at acceptance. |
| tokenVerifier | bytea | NOT NULL, UNIQUE | Derived token, as for `AuthToken` (D-21). |
| tokenKeyVersion | smallint | NOT NULL | |
| status | InvitationStatus | NOT NULL | **current**. |
| expiresAt | timestamptz | NOT NULL | `createdAt + 7 days`; never extended. |
| replacesInvitationId | uuid | FK → Invitation, UNIQUE | Set on resend; the replaced row becomes `SUPERSEDED` in the same transaction. |
| acceptedByUserId | uuid | FK → User | Set together with `acceptedAt` (CHECK). |
| acceptedAt | timestamptz | | |
| closedAt | timestamptz | | Cancellation, supersession, invalidation, or expiry marking. |

Accepting a workspace invitation without a current organization episode also creates an organization `MEMBER` episode referencing the same invitation; acceptance is rejected while the organization episode is `DEACTIVATED` (D-15).

If the recipient already has a current episode in the invitation's scope, acceptance creates no episode (D-20):
- An `ACTIVE` MEMBER accepting an OWNER invitation is promoted in place and gets a `PROMOTED_TO_OWNER` event referencing the invitation.
- A `DEACTIVATED` episode is rejected until reactivated.
- Any other combination is rejected, and the invitation stays `PENDING`.

Promoting an organization episode does not touch its workspace episodes.

Readmission after removal (D-24) is checked at issue and at acceptance. If the recipient has no current organization episode and their latest `ENDED` organization episode has `endReason = 'REMOVED'`, a workspace invitation is valid only if its inviter holds an `ACTIVE` OWNER organization episode at that moment. The stored `endReason` supplies the needed history, so no extra column is required.

### 2.3 Boards and cards

#### Board

Table `boards`.

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | UNIQUE `(id, workspaceId)`. |
| workspaceId | uuid | NOT NULL, FK → Workspace | |
| name | text | NOT NULL, nonblank, ≤100 | **current**; editable only while `ACTIVE`. |
| description | text | ≤1,000 | **current**. |
| status | BoardStatus | NOT NULL | **current**. |
| archivedAt | timestamptz | | **current**; set on archive, cleared on restore. |
| archivedByUserId | uuid | FK → User | **current**; set together with `archivedAt`. |
| boardRevision | bigint | NOT NULL, default 0 | **current**; advances on summary-visible changes, including shared order, always under the board row `FOR UPDATE` (System Design 4.8.3). |
| createdByUserId | uuid | NOT NULL, FK → User | |
| updatedAt | timestamptz | NOT NULL | **current**. |

#### Card

Table `cards`. Current state of one task; history is in `CardChange`.

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| boardId | uuid | NOT NULL | Composite FK `(boardId, workspaceId)` → `Board(id, workspaceId)`. |
| workspaceId | uuid | NOT NULL | Denormalized (Section 1.2). |
| title | text | NOT NULL, nonblank, ≤200 | **current**. |
| description | text | ≤10,000 | **current**. |
| status | CardStatus | NOT NULL, default `TO_DO` | **current**; changed only by workflow commands. |
| priority | CardPriority | NOT NULL, default `NORMAL` | **current**. |
| dueAt | timestamptz | | **current**; a date-and-time instant (FR-38). |
| assigneeUserId | uuid | NOT NULL, FK → User | **current**. |
| reviewerUserId | uuid | FK → User | **current**; required iff the workspace requires review. No CHECK against the assignee, because an assigned Workspace Owner may hold both (FR-17). |
| revisionRequested | boolean | NOT NULL, default false | **current**; CHECK `NOT revisionRequested OR status = 'IN_PROGRESS'` (FR-19). |
| columnPosition | integer | NOT NULL | **current**; dense shared order within `(boardId, status)` (FR-39). |
| version | bigint | NOT NULL, default 0 | **current**; core card version. Not advanced by comments or reorders. |
| firstStartedAt | timestamptz | | Set once on first entry into `IN_PROGRESS`; disqualifies deletion (FR-33). |
| effectiveCompletedAt | timestamptz | | **current**; the effective `DONE` instant for deadline assessment (FR-38). CHECK `status <> 'DONE' OR effectiveCompletedAt IS NOT NULL`. |
| outcomeChangeId | uuid | FK → CardChange, UNIQUE, deferrable | **current**; CHECK `(status IN ('DONE','CANCELLED')) = (outcomeChangeId IS NOT NULL)`. |
| createdByUserId | uuid | NOT NULL, FK → User | |
| updatedAt | timestamptz | NOT NULL | **current**. |

Assignment hold, disputed state, and pending deletion are derived from memberships, `DisputeCase`, and `CardDeletionRequest`; they are not stored on the card, so there is no second source of truth to keep in sync.

#### CardChange

Table `card_changes`. Append-only history. Each row except a resolution is also a disputable **matter** with its own window (FR-35). Comment edits and deletions are card changes too (D-22), so comment conflicts share this matter identity, timeliness and finality; comment creation is additive and records no change.

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | The change ID. |
| cardId | uuid | NOT NULL, FK → Card | |
| sequence | bigint | NOT NULL | UNIQUE `(cardId, sequence)`; assigned under the card lock. |
| changeType | CardChangeType | NOT NULL | |
| actorUserId | uuid | NOT NULL, FK → User | Historical actor; grants no current access. |
| decisionId | uuid | FK → DisputeDecision | Set iff `changeType = 'RESOLUTION_APPLIED'`. |
| attachmentId | uuid | FK → Attachment | Set iff `changeType IN ('ATTACHMENT_ADDED','ATTACHMENT_REMOVED')`: the file the change is about. Unlike `Attachment.removedChangeId`, it is never cleared, so the history names the file of a removal after a decision restores it. |
| commentId | uuid | FK → Comment | Set iff the change concerns one comment: `COMMENT_EDITED`, `COMMENT_DELETED`, or a resolution applied to a comment. |
| commentVersionId | uuid | FK → CommentVersion, UNIQUE | The version this change created: required for `COMMENT_EDITED`, NULL for `COMMENT_DELETED`, set when a resolution selects a comment edit. |
| fromStatus | CardStatus | | Set for status transitions. |
| toStatus | CardStatus | | Set for status transitions. |
| workSummary | text | nonblank, ≤5,000 | Required iff `changeType IN ('SUBMITTED','COMPLETED')`; one per submission, so resubmissions never overwrite earlier ones (FR-18). |
| reason | text | nonblank, ≤5,000 | Required iff `changeType IN ('REVISION_REQUESTED','CANCELLED')`. |
| baseCardVersion | bigint | NOT NULL | Version the command was based on (System Design 4.8.2). Comment changes do not advance the card version, so for them it equals `resultingCardVersion`. |
| resultingCardVersion | bigint | NOT NULL | |
| persistedAt | timestamptz | NOT NULL | Provisional anchor: `clock_timestamp()` sampled as the last statement before COMMIT (System Design 4.8.1). |
| disputeClosesAt | timestamptz | | `persistedAt + 168 h + 60 s`; may only increase during anchor verification. NULL iff `RESOLUTION_APPLIED`, which starts no new appeal window (FR-30). |
| anchorVerified | boolean | NOT NULL, default false | Set from `pg_xact_commit_timestamp(xmin)` or the snapshot-time rule after restore. |
| finality | ChangeFinality | NOT NULL | **current**. |
| finalizedAt | timestamptz | | Set on `FINAL` or `RESOLVED`. |
| supersededByChangeId | uuid | FK → CardChange | Set when a decision overturns this change; the row is kept. |

Constraints:
- CHECK `(changeType = 'RESOLUTION_APPLIED') = (disputeClosesAt IS NULL)`.
- CHECK `(changeType = 'RESOLUTION_APPLIED') = (finality = 'NOT_APPLICABLE')`.
- CHECK `finality <> 'FINAL' OR anchorVerified`. `RESOLVED` needs no verified anchor, because a decision does not depend on the window's end.
- CHECK `changeType NOT IN ('COMMENT_EDITED','COMMENT_DELETED') OR commentId IS NOT NULL`.
- CHECK `changeType <> 'COMMENT_EDITED' OR commentVersionId IS NOT NULL`.
- CHECK `(changeType IN ('ATTACHMENT_ADDED','ATTACHMENT_REMOVED')) = (attachmentId IS NOT NULL)`, added after the column (see the version 1.5 note).

The cluster runs with `track_commit_timestamp = on`.

A card outcome counts as final for board archive when its `outcomeChangeId` row is `FINAL`, `RESOLVED`, or a `RESOLUTION_APPLIED` change (`NOT_APPLICABLE`), since a resolution has no window.

Shared manual reordering is not a card change: it is not disputable (D-17) and not part of the FR-24 history, so it advances only `Board.boardRevision`.

#### CardFieldChange

Table `card_field_changes`. Before/after values of a metadata edit (FR-15, FR-24).

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| changeId | uuid | PK, FK → CardChange | |
| field | CardField | PK | |
| beforeValue | jsonb | | Typed JSON scalar; `DUE_AT` as an ISO-8601 UTC instant. |
| afterValue | jsonb | | |

#### CardAssignmentChange

Table `card_assignment_changes`. Initial assignments and replacements (FR-14, FR-20, FR-37).

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| changeId | uuid | PK, FK → CardChange | |
| role | AssignmentRole | PK | |
| previousUserId | uuid | FK → User | NULL for `INITIAL`. |
| newUserId | uuid | NOT NULL, FK → User | |
| reason | ReplacementReason | NOT NULL | Vacation is intentionally not a value (FR-20). |
| duringCaseId | uuid | FK → DisputeCase | Set for handler-only repair (FR-37); such a change leaves status and the case unchanged. |

#### UserBoardPreference

Table `user_board_preferences`. Personal sort mode per board, stored server-side so it follows the user across devices (FR-39).

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| userId | uuid | PK, FK → User | |
| boardId | uuid | PK, FK → Board | |
| sortMode | BoardSortMode | NOT NULL | **current**; never writes `Card.columnPosition`. Absence means `MANUAL`. |
| updatedAt | timestamptz | NOT NULL | **current**. |

### 2.4 Comments and attachments

#### Comment

Table `comments`.

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| cardId | uuid | NOT NULL, FK → Card | |
| authorUserId | uuid | NOT NULL, FK → User | Only the author edits or deletes, while authorized to comment (FR-23). |
| currentVersionNo | integer | NOT NULL | **current**; the visible version and the comment's context for conflict detection. |
| deletedAt | timestamptz | | **current**; author-deletion marker. Contents remain in `CommentVersion`. |

#### CommentVersion

Table `comment_versions`. Immutable text; the unit cited as evidence.

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | Evidence references this ID, never the latest text. |
| commentId | uuid | NOT NULL, FK → Comment | |
| versionNo | integer | NOT NULL | UNIQUE `(commentId, versionNo)`; starts at 1. |
| body | text | NOT NULL, nonblank, ≤5,000 | |

`createdAt` is the version's timestamp; version 1's is the comment's creation time.

#### UploadAttempt

Table `upload_attempts`. Actor- and card-scoped temporary upload (System Design 5.2).

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| cardId | uuid | NOT NULL, FK → Card | |
| actorUserId | uuid | NOT NULL, FK → User | |
| tempObjectKey | text | NOT NULL, UNIQUE | `uploads/cards/{cardId}/{attemptId}`; unrelated to the filename. |
| declaredFilename | text | NOT NULL | Untrusted client hint. |
| status | UploadAttemptStatus | NOT NULL | **current**. |
| expiresAt | timestamptz | NOT NULL | 15 minutes, equal to the presigned PUT expiry. |

#### Attachment

Table `attachments`.

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| cardId | uuid | NOT NULL, FK → Card | |
| uploadAttemptId | uuid | NOT NULL, FK → UploadAttempt, UNIQUE | |
| originalFilename | text | NOT NULL | Display only. |
| contentType | text | NOT NULL | Server-detected; CHECK against the FR-22 allowlist. |
| sizeBytes | bigint | NOT NULL, CHECK `BETWEEN 1 AND 10000000` | D-16. |
| objectKey | text | NOT NULL, UNIQUE | `attachments/cards/{cardId}/{attachmentId}`. |
| state | AttachmentState | NOT NULL | **current**. |
| addedChangeId | uuid | NOT NULL, FK → CardChange | Supplies uploader and upload time (FR-22). |
| removedChangeId | uuid | FK → CardChange | **current**; set iff `state <> 'ACTIVE'`, cleared if a decision restores the file; the removal change keeps naming the file through `CardChange.attachmentId`. |
| purgedAt | timestamptz | | Set when the object is confirmed deleted after retention. |

A `REMOVED` attachment is retained until its removal change is `FINAL`, `RESOLVED` or a `RESOLUTION_APPLIED` change (no window, FR-30) **and** the card has no open case (System Design 5.4.3). No retention date is stored. A fixed "removal + 7 days" would end before the removal change's window, which includes the commit grace and any anchor extension, and would miss cases that target the removal change without citing the file.

### 2.5 Disputes

#### DisputeCase

Table `dispute_cases`.

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| cardId | uuid | NOT NULL, FK → Card | |
| origin | DisputeOrigin | NOT NULL | How the case opened; later objections may be of either kind. |
| status | DisputeCaseStatus | NOT NULL | **current**. |
| handlerUserId | uuid | FK → User | **current**; NULL while unclaimed or released. |
| caseRevision | bigint | NOT NULL, default 0 | **current**; invalidates stale previews (System Design 4.5). |
| closedAt | timestamptz | | Set iff `CLOSED`. |

#### DisputeHandlerEvent

Table `dispute_handler_events`. Claim, transfer and release history (FR-37).

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| caseId | uuid | NOT NULL, FK → DisputeCase | |
| eventType | HandlerEventType | NOT NULL | |
| fromUserId | uuid | FK → User | NULL for `CLAIMED`. |
| toUserId | uuid | FK → User | NULL for `RELEASED`. |
| actorUserId | uuid | FK → User | NULL for a system release after departure, removal or deactivation. |
| releaseReason | HandlerReleaseReason | | Required iff `RELEASED`. |
| occurredAt | timestamptz | NOT NULL | |

#### DisputeObjection

Table `dispute_objections`. One challenged matter inside a case. Rows exist only for accepted objections: registration and validation happen in the command's single transaction, and rejected attempts are recorded only as `REJECTED` receipts (System Design 4.8.4).

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| caseId | uuid | NOT NULL, FK → DisputeCase | |
| kind | ObjectionKind | NOT NULL | |
| targetChangeId | uuid | NOT NULL, FK → CardChange | The matter, including a comment change for a comment conflict (D-22). |
| submittedByUserId | uuid | NOT NULL, FK → User | Kept here because receipts are deleted after seven days. |
| registeredAt | timestamptz | NOT NULL | `clock_timestamp()` after acquiring the card gate (D-09); timely iff `< target.disputeClosesAt`. |
| reason | text | nonblank, ≤5,000 | Required for `MANUAL_OBJECTION`. |
| expectedOutcome | text | nonblank, ≤5,000 | Required for `MANUAL_OBJECTION`. |
| proposedCommand | jsonb | | Required for `CONFLICT_PROPOSAL`: the competing command's typed payload. |
| observedContextRef | text | | Signed `contextRef` of a conflict proposal (System Design 4.8.2). |
| status | ObjectionStatus | NOT NULL | **current**. |

Constraints: CHECK that manual fields are present for `MANUAL_OBJECTION` and `proposedCommand` plus `observedContextRef` for `CONFLICT_PROPOSAL`. A `MANUAL_OBJECTION` whose target is a `COMMENT_EDITED` or `COMMENT_DELETED` change is rejected by the command (AC-40); this cross-row rule is not a CHECK.

#### DisputeEvidence

Table `dispute_evidence`. Immutable references cited by an objection.

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| objectionId | uuid | NOT NULL, FK → DisputeObjection | |
| commentVersionId | uuid | FK → CommentVersion | |
| attachmentId | uuid | FK → Attachment | Must not be `PURGED`. Any open case on the card holds retained files (System Design 5.4.3). |
| cardChangeId | uuid | FK → CardChange | |

CHECK `num_nonnulls(commentVersionId, attachmentId, cardChangeId) = 1`. Same-card membership of the cited item is validated at insert.

#### DisputeDecision

Table `dispute_decisions`. The single final decision that closes a case (FR-30).

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| caseId | uuid | NOT NULL, FK → DisputeCase, UNIQUE | |
| decidedByUserId | uuid | NOT NULL, FK → User | Must be the case handler at commit. |
| reason | text | NOT NULL, nonblank, ≤5,000 | |
| confirmedCaseRevision | bigint | NOT NULL | Must equal `DisputeCase.caseRevision` at commit. |
| confirmedImpact | jsonb | NOT NULL | The consequences shown and explicitly confirmed. |

`createdAt` is the decision time.

#### DisputeObjectionOutcome

Table `dispute_objection_outcomes`. One outcome per objection; the decision covers every objection in the case.

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| objectionId | uuid | PK, FK → DisputeObjection | |
| decisionId | uuid | NOT NULL, FK → DisputeDecision | |
| outcome | ObjectionOutcome | NOT NULL | `SELECT_PROPOSAL` only for conflict proposals; `GRANT_CORRECTION` only for manual objections (validated by the command). |
| resultingChangeId | uuid | FK → CardChange | The `RESOLUTION_APPLIED` change, including one that selects a comment proposal and so creates a comment version. |

CHECK `outcome = 'PRESERVE_SAVED' OR resultingChangeId IS NOT NULL`.

### 2.6 Deletion

#### CardDeletionRequest

Table `card_deletion_requests`. Pending permanent deletion (FR-33).

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| cardId | uuid | NOT NULL, FK → Card | |
| changeId | uuid | NOT NULL, FK → CardChange, UNIQUE | The `DELETION_REQUESTED` change; requester, request time and earliest deletion time (`disputeClosesAt`) come from it. |
| status | DeletionRequestStatus | NOT NULL | **current**. Completion is not a status: the final purge deletes this row with the card, and `CardDeletionRecord` is the evidence. |
| rejectedByDecisionId | uuid | FK → DisputeDecision | Set iff `REJECTED`. |
| purgeAuthorizedAt | timestamptz | | Irreversible admission gate (System Design 5.4.2 step 1). |

#### CardDeletionRecord

Table `card_deletion_records`. The only data that survives permanent deletion (FR-33, AC-47).

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| cardId | uuid | PK | No FK: the card no longer exists. |
| workspaceId | uuid | NOT NULL, FK → Workspace | Scope for owner-only visibility; adds no card content. |
| deletedByUserId | uuid | NOT NULL, FK → User | The requesting owner. |
| deletedAt | timestamptz | NOT NULL | Actual completion time. |

### 2.7 Notifications and operations

#### Notification

Table `notifications`. Persisted in-app notifications (FR-25). They store references only; titles are joined at read time under current authorization.

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| recipientUserId | uuid | NOT NULL, FK → User | CHECK `recipientUserId IS DISTINCT FROM actorUserId`. |
| actorUserId | uuid | FK → User | NULL for system events. |
| eventType | NotificationEvent | NOT NULL | |
| cardId | uuid | NOT NULL, FK → Card | |
| cardChangeId | uuid | FK → CardChange | |
| disputeCaseId | uuid | FK → DisputeCase | |
| dedupeKey | text | NOT NULL | UNIQUE `(recipientUserId, dedupeKey)`, typically `<eventType>:<sourceId>`. |
| readAt | timestamptz | | **current**. |

#### OperationReceipt

Table `operation_receipts`. Idempotency and reconciliation (System Design 4.8.4).

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | Client-generated UUIDv7 `operationId`. |
| actorUserId | uuid | NOT NULL, FK → User | |
| commandType | text | NOT NULL | |
| payloadHash | bytea | NOT NULL | A reused ID with a different hash or actor is rejected. |
| targetType | text | | |
| targetId | uuid | | Polymorphic, no FK. |
| cardId | uuid | | Card scope, no FK (Section 1.2). |
| status | OperationStatus | NOT NULL | Written once, in the command's transaction or as a `NOT_APPLIED` tombstone. |
| outcomeCode | text | | Stable application code. |
| resultRef | jsonb | | `APPLIED`: IDs and versions only. `REJECTED`: null, or the path of the one request field the refusal is about (`{"field": "body.<name>"}`), never its value. Never card text. |

A reconciliation tombstone (System Design §4.8.4) stores `commandType` `operation.reconcile`, an empty `payloadHash`, no `targetType`, `targetId`, `cardId` or `resultRef`, and `NOT_APPLIED` as both `status` and `outcomeCode`.

`createdAt` is the registration time. A row is deleted once seven days have passed since `createdAt` and at least 24 hours have passed since the time inside its ID; IDs whose time is more than 24 hours old are rejected, so a deleted receipt can never be replayed, a tombstone for an ID dated in the future included.

#### Job

Table `jobs`. PostgreSQL-backed durable jobs (System Design 4.7).

| Field | Type | Constraints | Notes |
| --- | --- | --- | --- |
| id | uuid | PK | |
| type | JobType | NOT NULL | |
| payload | jsonb | NOT NULL | Identifiers only; card-related jobs include `cardId`. |
| status | JobStatus | NOT NULL | **current**. |
| idempotencyKey | text | NOT NULL, UNIQUE | Stable provider key where supported. |
| runAfter | timestamptz | NOT NULL | |
| attempts | integer | NOT NULL, default 0 | |
| maxAttempts | integer | NOT NULL | |
| leaseOwner | text | | |
| leaseGeneration | bigint | NOT NULL, default 0 | Effects are recorded only `WHERE leaseGeneration = <claimed>`. |
| leaseExpiresAt | timestamptz | | |
| lastError | text | | Sanitized; no card contents. |
| completedAt | timestamptz | | |

### 2.8 Enumerations

| Enum | Values |
| --- | --- |
| AuthTokenPurpose | `EMAIL_VERIFICATION`, `PASSWORD_RESET`, `GOOGLE_LINK` |
| Role | `OWNER`, `MEMBER` |
| MembershipStatus | `ACTIVE`, `DEACTIVATED`, `ENDED` |
| MembershipEndReason | `REMOVED`, `LEFT`, `ORGANIZATION_ENDED` (workspace episodes only) |
| MembershipEventType | `JOINED`, `PROMOTED_TO_OWNER`, `DEACTIVATED`, `REACTIVATED`, `REMOVED`, `LEFT`, `ENDED_BY_ORGANIZATION`, `REVIEWER_GRANTED`, `REVIEWER_REVOKED` |
| InvitationStatus | `PENDING`, `ACCEPTED`, `CANCELLED`, `SUPERSEDED`, `INVALIDATED`, `EXPIRED` |
| WorkspaceStatus | `PENDING_ACTIVATION`, `ACTIVE` |
| BoardStatus | `ACTIVE`, `ARCHIVED` |
| BoardSortMode | `MANUAL`, `AUTOMATIC` |
| CardStatus | `TO_DO`, `IN_PROGRESS`, `AWAITING_REVIEW`, `IN_REVIEW`, `DONE`, `CANCELLED` |
| CardPriority | `LOW`, `NORMAL`, `HIGH` |
| CardChangeType | `CREATED`, `STARTED`, `SUBMITTED`, `COMPLETED` (review disabled), `REVIEW_STARTED`, `REVISION_REQUESTED`, `APPROVED`, `CANCELLED`, `METADATA_EDITED`, `ASSIGNMENT_REPLACED`, `ATTACHMENT_ADDED`, `ATTACHMENT_REMOVED`, `COMMENT_EDITED`, `COMMENT_DELETED`, `DELETION_REQUESTED`, `RESOLUTION_APPLIED` |
| ChangeFinality | `OPEN`, `UNDER_CASE`, `FINAL`, `RESOLVED`, `SUPERSEDED`, `NOT_APPLICABLE` |
| CardField | `TITLE`, `DESCRIPTION`, `DUE_AT`, `PRIORITY` |
| AssignmentRole | `ASSIGNEE`, `REVIEWER` |
| ReplacementReason | `INITIAL`, `MEMBER_LEFT`, `MEMBER_REMOVED`, `MEMBER_DEACTIVATED`, `REVIEWER_ELIGIBILITY_REVOKED` |
| UploadAttemptStatus | `ISSUED`, `STORED`, `FINALIZED`, `REJECTED`, `EXPIRED` |
| AttachmentState | `ACTIVE`, `REMOVED`, `PURGED` |
| DisputeOrigin | `AUTOMATIC_CONFLICT`, `MANUAL` |
| DisputeCaseStatus | `OPEN`, `CLOSED` |
| HandlerEventType | `CLAIMED`, `TRANSFERRED`, `RELEASED` |
| HandlerReleaseReason | `HANDLER_LEFT`, `HANDLER_REMOVED`, `HANDLER_DEACTIVATED` |
| ObjectionKind | `CONFLICT_PROPOSAL`, `MANUAL_OBJECTION` |
| ObjectionStatus | `ACCEPTED`, `RESOLVED` |
| ObjectionOutcome | `PRESERVE_SAVED`, `SELECT_PROPOSAL`, `GRANT_CORRECTION` |
| DeletionRequestStatus | `PENDING`, `REJECTED`, `PURGE_AUTHORIZED` |
| NotificationEvent | `ASSIGNED`, `SUBMITTED_FOR_REVIEW`, `REVISION_REQUESTED`, `APPROVED`, `CARD_INFO_CHANGED`, `CARD_CANCELLED`, `CONFLICT_WARNING`, `CONFLICT_DETECTED`, `MANUAL_DISPUTE_SUBMITTED`, `DISPUTE_RESOLVED` |
| OperationStatus | `APPLIED`, `REJECTED`, `DISPUTE_RECORDED`, `NOT_APPLIED` |
| JobType | `SEND_EMAIL`, `VERIFY_CHANGE_ANCHOR`, `FINALIZE_CHANGE_WINDOW`, `CLEAN_RETAINED_FILE`, `CLEAN_UPLOAD_ATTEMPT`, `PURGE_CARD`, `RELEASE_HANDLER`, `CHECK_DELETION_JOURNAL` |
| JobStatus | `PENDING`, `RUNNING`, `SUCCEEDED`, `FAILED_RETRYABLE`, `DEAD` |

## 3. Relationships

Cardinality is written *parent : child*. Every relationship below appears in the diagram of the same number in Section 4, and every line in those diagrams appears here.

### 3.1 Identity

1. **User → PasswordCredential** (1 : 0..1, `PasswordCredential.userId`): A user has at most one password; Google-only accounts have none.
2. **User → GoogleIdentity** (1 : 0..1, `GoogleIdentity.userId`): A user links at most one Google account; unlinking is out of scope.
3. **User → AuthToken** (1 : 0..N, `AuthToken.userId`): A user receives verification, reset and link tokens.
4. **User → Session** (1 : 0..N, `Session.userId`): A user holds any number of sessions.

### 3.2 Governance

5. **Organization → OrganizationMembership** (1 : 0..N, `OrganizationMembership.organizationId`): An organization grants membership episodes.
6. **User → OrganizationMembership** (1 : 0..N, `OrganizationMembership.userId`): A user holds membership episodes in many organizations; at most one is current per organization.
7. **Organization → Workspace** (1 : 0..N, `Workspace.organizationId`): An organization contains workspaces.
8. **Workspace → WorkspaceStatusLabel** (1 : 1..N, `WorkspaceStatusLabel.workspaceId`): A workspace has exactly six status labels, one per canonical status.
9. **Workspace → WorkspaceMembership** (1 : 0..N, `WorkspaceMembership.workspaceId`): A workspace grants membership episodes.
10. **User → WorkspaceMembership** (1 : 0..N, `WorkspaceMembership.userId`): A user holds workspace membership episodes; at most one is current per workspace.
11. **OrganizationMembership → WorkspaceMembership** (1 : 0..N, `WorkspaceMembership.organizationMembershipId`): A workspace membership belongs to the same user's organization membership episode; ending the organization episode ends its workspace episodes.
12. **Organization → Invitation** (1 : 0..N, `Invitation.organizationId`): Every invitation belongs to one organization.
13. **Workspace → Invitation** (0..1 : 0..N, `Invitation.workspaceId`): A workspace invitation also names its workspace; an organization invitation has none.
14. **Invitation → Invitation** (0..1 : 0..1, `Invitation.replacesInvitationId`): A resent invitation replaces exactly one earlier invitation.
15. **Invitation → OrganizationMembership** (0..1 : 0..1, `OrganizationMembership.acceptedInvitationId`): An accepted invitation creates at most one organization episode, including the one created by accepting a workspace invitation (D-15). The creator's first episode has no invitation.
16. **Invitation → WorkspaceMembership** (1 : 0..1, `WorkspaceMembership.acceptedInvitationId`): Every workspace episode starts from exactly one accepted invitation; an invitation creates at most one.
17. **OrganizationMembership → MembershipEvent** (0..1 : 0..N, `MembershipEvent.organizationMembershipId`): Organization-scope events belong to one organization episode.
18. **WorkspaceMembership → MembershipEvent** (0..1 : 0..N, `MembershipEvent.workspaceMembershipId`): Workspace-scope events belong to one workspace episode.
19. **Invitation → MembershipEvent** (0..1 : 0..1, `MembershipEvent.invitationId`): An accepted OWNER invitation that promotes an existing member is recorded by exactly one promotion event (D-20).

### 3.3 Boards and cards

20. **Workspace → Board** (1 : 0..N, `Board.workspaceId`): A workspace contains boards.
21. **Board → Card** (1 : 0..N, `Card.boardId`): A board contains cards.
22. **Card → CardChange** (1 : 1..N, `CardChange.cardId`): A card has at least its creation change.
23. **CardChange → CardFieldChange** (1 : 0..N, `CardFieldChange.changeId`): A metadata edit records one before/after row per changed field.
24. **CardChange → CardAssignmentChange** (1 : 0..N, `CardAssignmentChange.changeId`): A creation records the initial assignee and reviewer; a replacement records one role.
25. **CardChange → Card** (0..1 : 0..1, `Card.outcomeChangeId`): A Done or Cancelled card points to the change that recorded that outcome.
26. **CardChange → CardChange** (0..1 : 0..N, `CardChange.supersededByChangeId`): A resolution change can supersede several earlier changes; each change is superseded at most once.
27. **Board → UserBoardPreference** (1 : 0..N, `UserBoardPreference.boardId`): A board has one personal sort choice per user who set one.
28. **User → UserBoardPreference** (1 : 0..N, `UserBoardPreference.userId`): A user has at most one sort choice per board.

### 3.4 Comments and attachments

29. **Card → Comment** (1 : 0..N, `Comment.cardId`): A card has comments.
30. **Comment → CommentVersion** (1 : 1..N, `CommentVersion.commentId`): A comment has one or more immutable versions.
31. **Card → UploadAttempt** (1 : 0..N, `UploadAttempt.cardId`): A card has upload attempts.
32. **UploadAttempt → Attachment** (1 : 0..1, `Attachment.uploadAttemptId`): A successful attempt finalizes into exactly one attachment.
33. **Card → Attachment** (1 : 0..N, `Attachment.cardId`): A card has active and retained attachments.
34. **CardChange → Attachment** (1 : 0..N, `Attachment.addedChangeId`): Every attachment was added by one change, which records uploader and upload time.
35. **CardChange → Attachment** (0..1 : 0..N, `Attachment.removedChangeId`): A removed attachment points to the change that removed it.
36. **Comment → CardChange** (0..1 : 0..N, `CardChange.commentId`): Edits and deletions of a comment, and resolutions applied to it, are card changes (D-22).
37. **CommentVersion → CardChange** (0..1 : 0..1, `CardChange.commentVersionId`): Every version after the first is created by exactly one change; version 1 comes from comment creation.
84. **Attachment → CardChange** (0..1 : 0..N, `CardChange.attachmentId`): An attachment change names the file it is about; a file has the change that added it and, once removed, the change that removed it.

### 3.5 Disputes and deletion

38. **Card → DisputeCase** (1 : 0..N, `DisputeCase.cardId`): A card has cases over time; at most one is open.
39. **DisputeCase → DisputeHandlerEvent** (1 : 0..N, `DisputeHandlerEvent.caseId`): A case records claims, transfers and releases.
40. **DisputeCase → DisputeObjection** (1 : 1..N, `DisputeObjection.caseId`): A case contains one or more objections.
41. **CardChange → DisputeObjection** (1 : 0..N, `DisputeObjection.targetChangeId`): An objection challenges one card change (the matter), which is a comment change for a comment conflict.
42. **DisputeObjection → DisputeEvidence** (1 : 0..N, `DisputeEvidence.objectionId`): An objection cites evidence items.
43. **CommentVersion → DisputeEvidence** (0..1 : 0..N, `DisputeEvidence.commentVersionId`): Evidence can pin a comment version.
44. **Attachment → DisputeEvidence** (0..1 : 0..N, `DisputeEvidence.attachmentId`): Evidence can pin a retained attachment; the open case holds it until resolution.
45. **CardChange → DisputeEvidence** (0..1 : 0..N, `DisputeEvidence.cardChangeId`): Evidence can reference another change.
46. **DisputeCase → DisputeDecision** (1 : 0..1, `DisputeDecision.caseId`): A case is closed by exactly one decision.
47. **DisputeDecision → DisputeObjectionOutcome** (1 : 1..N, `DisputeObjectionOutcome.decisionId`): A decision records an outcome for every objection in the case.
48. **DisputeObjection → DisputeObjectionOutcome** (1 : 0..1, `DisputeObjectionOutcome.objectionId`): An objection has at most one outcome.
49. **CardChange → DisputeObjectionOutcome** (0..1 : 0..N, `DisputeObjectionOutcome.resultingChangeId`): An outcome that changes card data points to the resulting change.
50. **DisputeDecision → CardChange** (0..1 : 0..N, `CardChange.decisionId`): Resolution changes point to the decision that applied them.
51. **DisputeCase → CardAssignmentChange** (0..1 : 0..N, `CardAssignmentChange.duringCaseId`): A replacement made by the handler during a case points to that case.
52. **Card → CardDeletionRequest** (1 : 0..N, `CardDeletionRequest.cardId`): A card has deletion requests over time; at most one is active.
53. **CardChange → CardDeletionRequest** (1 : 0..1, `CardDeletionRequest.changeId`): Each request is created by one DELETION_REQUESTED change, whose window is the deletion window.
54. **DisputeDecision → CardDeletionRequest** (0..1 : 0..N, `CardDeletionRequest.rejectedByDecisionId`): A rejected request points to the rejecting decision.
55. **Workspace → CardDeletionRecord** (1 : 0..N, `CardDeletionRecord.workspaceId`): A workspace keeps minimal records of its permanently deleted cards.

### 3.6 Notifications and operations

56. **Card → Notification** (1 : 0..N, `Notification.cardId`): Every notification concerns one card.
57. **CardChange → Notification** (0..1 : 0..N, `Notification.cardChangeId`): A notification may be caused by a card change.
58. **DisputeCase → Notification** (0..1 : 0..N, `Notification.disputeCaseId`): A notification may be caused by a case event.

### 3.7 User references

Every other reference to `User` records who acted or who holds an assignment. They are drawn separately so the domain diagrams stay readable.

| # | Child | Meaning | Cardinality (User : child) | Foreign key |
| --- | --- | --- | --- | --- |
| 59 | `Organization` | created | 1 : 0..N | `Organization.createdByUserId` |
| 60 | `Workspace` | created | 1 : 0..N | `Workspace.createdByUserId` |
| 61 | `Board` | created | 1 : 0..N | `Board.createdByUserId` |
| 62 | `Board` | archived | 0..1 : 0..N | `Board.archivedByUserId` |
| 63 | `Card` | created | 1 : 0..N | `Card.createdByUserId` |
| 64 | `Card` | assignee of | 1 : 0..N | `Card.assigneeUserId` |
| 65 | `Card` | reviewer of | 0..1 : 0..N | `Card.reviewerUserId` |
| 66 | `Invitation` | invites | 1 : 0..N | `Invitation.inviterUserId` |
| 67 | `Invitation` | accepts | 0..1 : 0..N | `Invitation.acceptedByUserId` |
| 68 | `MembershipEvent` | acts in | 1 : 0..N | `MembershipEvent.actorUserId` |
| 69 | `CardChange` | acts in | 1 : 0..N | `CardChange.actorUserId` |
| 70 | `CardAssignmentChange` | previous holder | 0..1 : 0..N | `CardAssignmentChange.previousUserId` |
| 71 | `CardAssignmentChange` | new holder | 1 : 0..N | `CardAssignmentChange.newUserId` |
| 72 | `Comment` | authors | 1 : 0..N | `Comment.authorUserId` |
| 73 | `UploadAttempt` | uploads | 1 : 0..N | `UploadAttempt.actorUserId` |
| 74 | `DisputeCase` | handles | 0..1 : 0..N | `DisputeCase.handlerUserId` |
| 75 | `DisputeHandlerEvent` | hands over | 0..1 : 0..N | `DisputeHandlerEvent.fromUserId` |
| 76 | `DisputeHandlerEvent` | receives | 0..1 : 0..N | `DisputeHandlerEvent.toUserId` |
| 77 | `DisputeHandlerEvent` | acts in | 0..1 : 0..N | `DisputeHandlerEvent.actorUserId` |
| 78 | `DisputeObjection` | submits | 1 : 0..N | `DisputeObjection.submittedByUserId` |
| 79 | `DisputeDecision` | decides | 1 : 0..N | `DisputeDecision.decidedByUserId` |
| 80 | `CardDeletionRecord` | deleted | 1 : 0..N | `CardDeletionRecord.deletedByUserId` |
| 81 | `OperationReceipt` | submits | 1 : 0..N | `OperationReceipt.actorUserId` |
| 82 | `Notification` | receives | 1 : 0..N | `Notification.recipientUserId` |
| 83 | `Notification` | caused | 0..1 : 0..N | `Notification.actorUserId` |

## 4. Diagram

The diagram is split by domain; entities shared between domains appear in several diagrams but show their attributes only once. Attribute lists are abbreviated to keys and fields that matter for relationships; Section 2 has the full definitions.

### 4.1 Identity

```mermaid
erDiagram
    User ||--o| PasswordCredential : "has"
    User ||--o| GoogleIdentity : "links"
    User ||--o{ AuthToken : "receives"
    User ||--o{ Session : "holds"
    User {
        uuid id PK
        citext email UK
        text name
        timestamptz emailVerifiedAt
    }
    PasswordCredential {
        uuid userId PK, FK
        text passwordHash
        boolean requiresReset
    }
    GoogleIdentity {
        uuid id PK
        uuid userId FK, UK
        text providerSubject UK
    }
    AuthToken {
        uuid id PK
        uuid userId FK
        AuthTokenPurpose purpose
        bytea tokenVerifier UK
        timestamptz expiresAt
        timestamptz consumedAt
    }
    Session {
        uuid id PK
        uuid userId FK
        bytea tokenVerifier UK
        timestamptz expiresAt
        timestamptz revokedAt
    }
```

### 4.2 Governance

```mermaid
erDiagram
    Organization ||--o{ OrganizationMembership : "grants"
    User ||--o{ OrganizationMembership : "holds"
    Organization ||--o{ Workspace : "contains"
    Workspace ||--|{ WorkspaceStatusLabel : "labels"
    Workspace ||--o{ WorkspaceMembership : "grants"
    User ||--o{ WorkspaceMembership : "holds"
    OrganizationMembership ||--o{ WorkspaceMembership : "parent episode of"
    Organization ||--o{ Invitation : "scopes"
    Workspace |o--o{ Invitation : "scopes"
    Invitation |o--o| Invitation : "replaced by resend"
    Invitation |o--o| OrganizationMembership : "accepted as"
    Invitation ||--o| WorkspaceMembership : "accepted as"
    OrganizationMembership |o--o{ MembershipEvent : "history"
    WorkspaceMembership |o--o{ MembershipEvent : "history"
    Invitation |o--o| MembershipEvent : "promotes"
    Organization {
        uuid id PK
        text name
        uuid createdByUserId FK
    }
    OrganizationMembership {
        uuid id PK
        uuid organizationId FK
        uuid userId FK
        Role role
        MembershipStatus status
        uuid acceptedInvitationId FK, UK
    }
    Workspace {
        uuid id PK
        uuid organizationId FK
        WorkspaceStatus status
        boolean reviewRequired
        timestamptz firstCardCreatedAt
        text timezone
    }
    WorkspaceStatusLabel {
        uuid workspaceId PK, FK
        CardStatus status PK
        text displayName
    }
    WorkspaceMembership {
        uuid id PK
        uuid workspaceId FK
        uuid organizationId FK
        uuid userId FK
        uuid organizationMembershipId FK
        Role role
        boolean reviewerEligible
        MembershipStatus status
        uuid acceptedInvitationId FK, UK
    }
    Invitation {
        uuid id PK
        uuid organizationId FK
        uuid workspaceId FK
        citext email
        Role role
        InvitationStatus status
        timestamptz expiresAt
        uuid replacesInvitationId FK, UK
    }
    MembershipEvent {
        uuid id PK
        uuid organizationMembershipId FK
        uuid workspaceMembershipId FK
        uuid actorUserId FK
        MembershipEventType eventType
        uuid invitationId FK, UK
    }
```

### 4.3 Boards and cards

```mermaid
erDiagram
    Workspace ||--o{ Board : "contains"
    Board ||--o{ Card : "contains"
    Card ||--|{ CardChange : "history"
    CardChange ||--o{ CardFieldChange : "field values"
    CardChange ||--o{ CardAssignmentChange : "assignments"
    CardChange |o--o| Card : "current outcome"
    CardChange |o--o{ CardChange : "supersedes"
    Board ||--o{ UserBoardPreference : "sort choice"
    User ||--o{ UserBoardPreference : "chooses"
    Board {
        uuid id PK
        uuid workspaceId FK
        BoardStatus status
        bigint boardRevision
    }
    Card {
        uuid id PK
        uuid boardId FK
        uuid workspaceId FK
        CardStatus status
        uuid assigneeUserId FK
        uuid reviewerUserId FK
        integer columnPosition
        bigint version
        uuid outcomeChangeId FK, UK
    }
    CardChange {
        uuid id PK
        uuid cardId FK
        bigint sequence
        CardChangeType changeType
        uuid actorUserId FK
        uuid decisionId FK
        uuid attachmentId FK
        uuid commentId FK
        uuid commentVersionId FK, UK
        uuid supersededByChangeId FK
        timestamptz disputeClosesAt
        boolean anchorVerified
        ChangeFinality finality
    }
    CardFieldChange {
        uuid changeId PK, FK
        CardField field PK
        jsonb beforeValue
        jsonb afterValue
    }
    CardAssignmentChange {
        uuid changeId PK, FK
        AssignmentRole role PK
        uuid previousUserId FK
        uuid newUserId FK
        uuid duringCaseId FK
    }
    UserBoardPreference {
        uuid userId PK, FK
        uuid boardId PK, FK
        BoardSortMode sortMode
    }
```

### 4.4 Comments and attachments

```mermaid
erDiagram
    Card ||--o{ Comment : "discussion"
    Comment ||--|{ CommentVersion : "versions"
    Card ||--o{ UploadAttempt : "uploads"
    UploadAttempt ||--o| Attachment : "finalizes into"
    Card ||--o{ Attachment : "files"
    CardChange ||--o{ Attachment : "adds"
    CardChange |o--o{ Attachment : "removes"
    Attachment |o--o{ CardChange : "named by"
    Comment |o--o{ CardChange : "edited or deleted by"
    CommentVersion |o--o| CardChange : "created by"
    Comment {
        uuid id PK
        uuid cardId FK
        uuid authorUserId FK
        integer currentVersionNo
        timestamptz deletedAt
    }
    CommentVersion {
        uuid id PK
        uuid commentId FK
        integer versionNo
        text body
    }
    UploadAttempt {
        uuid id PK
        uuid cardId FK
        uuid actorUserId FK
        text tempObjectKey UK
        UploadAttemptStatus status
        timestamptz expiresAt
    }
    Attachment {
        uuid id PK
        uuid cardId FK
        uuid uploadAttemptId FK, UK
        text objectKey UK
        bigint sizeBytes
        AttachmentState state
        uuid addedChangeId FK
        uuid removedChangeId FK
    }
```

### 4.5 Disputes and deletion

```mermaid
erDiagram
    Card ||--o{ DisputeCase : "cases"
    DisputeCase ||--o{ DisputeHandlerEvent : "handler history"
    DisputeCase ||--|{ DisputeObjection : "contains"
    CardChange ||--o{ DisputeObjection : "challenged by"
    DisputeObjection ||--o{ DisputeEvidence : "cites"
    CommentVersion |o--o{ DisputeEvidence : "cited as"
    Attachment |o--o{ DisputeEvidence : "cited as"
    CardChange |o--o{ DisputeEvidence : "cited as"
    DisputeCase ||--o| DisputeDecision : "closed by"
    DisputeDecision ||--|{ DisputeObjectionOutcome : "addresses"
    DisputeObjection ||--o| DisputeObjectionOutcome : "resolved by"
    CardChange |o--o{ DisputeObjectionOutcome : "results from"
    DisputeDecision |o--o{ CardChange : "applies"
    DisputeCase |o--o{ CardAssignmentChange : "handler repair in"
    Card ||--o{ CardDeletionRequest : "deletion requests"
    CardChange ||--o| CardDeletionRequest : "requests"
    DisputeDecision |o--o{ CardDeletionRequest : "rejects"
    Workspace ||--o{ CardDeletionRecord : "deletion records"
    DisputeCase {
        uuid id PK
        uuid cardId FK
        DisputeCaseStatus status
        uuid handlerUserId FK
        bigint caseRevision
    }
    DisputeHandlerEvent {
        uuid id PK
        uuid caseId FK
        HandlerEventType eventType
        uuid fromUserId FK
        uuid toUserId FK
        uuid actorUserId FK
    }
    DisputeObjection {
        uuid id PK
        uuid caseId FK
        ObjectionKind kind
        uuid targetChangeId FK
        uuid submittedByUserId FK
        timestamptz registeredAt
    }
    DisputeEvidence {
        uuid id PK
        uuid objectionId FK
        uuid commentVersionId FK
        uuid attachmentId FK
        uuid cardChangeId FK
    }
    DisputeDecision {
        uuid id PK
        uuid caseId FK, UK
        uuid decidedByUserId FK
        bigint confirmedCaseRevision
    }
    DisputeObjectionOutcome {
        uuid objectionId PK, FK
        uuid decisionId FK
        ObjectionOutcome outcome
        uuid resultingChangeId FK
    }
    CardDeletionRequest {
        uuid id PK
        uuid cardId FK
        uuid changeId FK, UK
        DeletionRequestStatus status
        uuid rejectedByDecisionId FK
        timestamptz purgeAuthorizedAt
    }
    CardDeletionRecord {
        uuid cardId PK "no FK"
        uuid workspaceId FK
        uuid deletedByUserId FK
        timestamptz deletedAt
    }
```

### 4.6 Notifications and operations

```mermaid
erDiagram
    Card ||--o{ Notification : "notifies about"
    CardChange |o--o{ Notification : "caused"
    DisputeCase |o--o{ Notification : "caused"
    Notification {
        uuid id PK
        uuid recipientUserId FK
        uuid actorUserId FK
        NotificationEvent eventType
        uuid cardId FK
        uuid cardChangeId FK
        uuid disputeCaseId FK
        text dedupeKey
        timestamptz readAt
    }
    OperationReceipt {
        uuid id PK "client operationId"
        uuid actorUserId FK
        bytea payloadHash
        uuid cardId "scope, no FK"
        OperationStatus status
    }
    Job {
        uuid id PK
        JobType type
        JobStatus status
        text idempotencyKey UK
        timestamptz runAfter
        bigint leaseGeneration
    }
```

### 4.7 User references

```mermaid
erDiagram
    User ||--o{ Organization : "created"
    User ||--o{ Workspace : "created"
    User ||--o{ Board : "created"
    User |o--o{ Board : "archived"
    User ||--o{ Card : "created"
    User ||--o{ Card : "assignee of"
    User |o--o{ Card : "reviewer of"
    User ||--o{ Invitation : "invites"
    User |o--o{ Invitation : "accepts"
    User ||--o{ MembershipEvent : "acts in"
    User ||--o{ CardChange : "acts in"
    User |o--o{ CardAssignmentChange : "previous holder"
    User ||--o{ CardAssignmentChange : "new holder"
    User ||--o{ Comment : "authors"
    User ||--o{ UploadAttempt : "uploads"
    User |o--o{ DisputeCase : "handles"
    User |o--o{ DisputeHandlerEvent : "hands over"
    User |o--o{ DisputeHandlerEvent : "receives"
    User |o--o{ DisputeHandlerEvent : "acts in"
    User ||--o{ DisputeObjection : "submits"
    User ||--o{ DisputeDecision : "decides"
    User ||--o{ CardDeletionRecord : "deleted"
    User ||--o{ OperationReceipt : "submits"
    User ||--o{ Notification : "receives"
    User |o--o{ Notification : "caused"
```

## 5. Indexes & Constraints

### 5.1 Foreign key behavior

- Users, organizations, workspaces and boards are never physically deleted in the MVP. Every FK to them is `ON DELETE RESTRICT`.
- The **card subtree** is purged as a unit by permanent deletion. Every FK from `CardChange`, `CardFieldChange`, `CardAssignmentChange`, `Comment`, `CommentVersion`, `UploadAttempt`, `Attachment`, `DisputeCase`, `DisputeHandlerEvent`, `DisputeObjection`, `DisputeEvidence`, `DisputeDecision`, `DisputeObjectionOutcome`, `CardDeletionRequest` and `Notification` to `Card` or to another member of the subtree is `ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED`, so the cycles (`Card.outcomeChangeId`, `CardChange.decisionId`, `CardChange.supersededByChangeId`, and `CardChange.attachmentId` with `Attachment.addedChangeId` and `Attachment.removedChangeId`) are deleted in one transaction regardless of order.
- `OperationReceipt.cardId`, `OperationReceipt.targetId`, `CardDeletionRecord.cardId` and job payloads have no FK. The purge deletes receipts and jobs by `cardId` explicitly (System Design 5.4.2 step 5).

### 5.2 Unique and check constraints requiring raw SQL

| Constraint | Purpose |
| --- | --- |
| Partial UNIQUE `OrganizationMembership (organizationId, userId) WHERE status <> 'ENDED'` | One current organization episode per user. |
| Partial UNIQUE `WorkspaceMembership (workspaceId, userId) WHERE status <> 'ENDED'` | One current workspace episode per user. |
| UNIQUE `OrganizationMembership (id, organizationId, userId)`; composite FKs on `WorkspaceMembership` | A workspace episode belongs to the same user's organization episode in the same organization. |
| Partial UNIQUE `Invitation (organizationId, COALESCE(workspaceId, nil-uuid), email, role) WHERE status = 'PENDING'` | One pending invitation per email, scope and role (D-19). An expired `PENDING` row is marked `EXPIRED` under the same lock before inserting. |
| UNIQUE `Card (boardId, status, columnPosition) DEFERRABLE INITIALLY DEFERRED` | Dense shared order; a reorder can shift several rows in one transaction. |
| Partial UNIQUE `DisputeCase (cardId) WHERE status = 'OPEN'` | At most one open case per card (FR-36). |
| Partial UNIQUE `CardDeletionRequest (cardId) WHERE status IN ('PENDING','PURGE_AUTHORIZED')` | At most one active deletion request. |
| UNIQUE `Notification (recipientUserId, dedupeKey)` | One notification per event and recipient. |
| `CHECK` constraints listed per entity in Section 2 | Nonblank text, lengths, paired lifecycle fields, `num_nonnulls` exclusivity, window/finality consistency. |
| Trigger on `Workspace` | Rejects changes to `reviewRequired` once `firstCardCreatedAt` is set (FR-11). |
| Trigger on `OrganizationMembership` and `WorkspaceMembership` | Permits `role` to change only from `MEMBER` to `OWNER` (D-20); demotion is out of scope. |

### 5.3 Invariants enforced by coordinated transactions

These rules span rows or depend on current membership, so no single constraint can enforce them. Each is checked under the lock order in System Design 4.8.3 (organization → workspace → board → card, READ COMMITTED with explicit row locks).

| Invariant | Source | Check |
| --- | --- | --- |
| Last active owner of every affected scope | FR-05, FR-08 | Count effective active owners under the organization row `FOR UPDATE`; reject the whole cascade. |
| Reviewer present iff review required; non-owner self-review forbidden | FR-14, FR-17 | At card creation and assignment, under the workspace lock; rechecked at each review command. |
| At most five active attachments | FR-22 | Count `state = 'ACTIVE'` under the card lock at upload finalization and restoration. |
| Timely, non-final matter for a new objection | FR-35, FR-30 | `registeredAt < disputeClosesAt` and `finality` not `FINAL`/`RESOLVED` under the card lock. |
| Only the handler decides; preview is current | FR-37 | Conditional claim update; decision commit checks `handlerUserId` and `confirmedCaseRevision`. |
| Deletion only for never-started To Do cards on active boards | FR-33 | `firstStartedAt IS NULL`, `status = 'TO_DO'`, board `ACTIVE`, no open case. |
| No admission after purge authorization | FR-33 | Every admitting command checks `purgeAuthorizedAt` under the card lock. |
| Archive only when every card is final | FR-34 | Query Q-07 under the board lock: every outcome change is `FINAL` (anchor verified by CHECK), `RESOLVED`, or a `RESOLUTION_APPLIED` change; no open case. |
| Retained file purged only after its matter is settled | FR-22, FR-35 | Removal change `FINAL`, `RESOLVED` or `RESOLUTION_APPLIED` (FR-30), and no open case on the card, under the card lock (System Design 5.4.3). |
| Promotion only for an active member of the same scope | FR-07, D-20 | At invitation acceptance under the organization (and workspace) lock. |
| Readmission after removal only by an Organization Owner | FR-02, D-24 | At invitation issue and acceptance under the organization lock: with no current organization episode, a latest `ENDED` episode (Q-18) with `REMOVED` requires an active OWNER organization episode for the inviter. |
| Cited evidence belongs to the same card | FR-23 | Validated when inserting `DisputeEvidence`. |

### 5.4 Indexes

Primary keys and the unique constraints above already provide indexes and are not repeated. PostgreSQL does not index foreign keys automatically; every FK used by a cascade or a frequent join gets an index unless one of the composite indexes below already leads with it. Every index is to be validated with `EXPLAIN (ANALYZE, BUFFERS)` on the V-13 dataset; at tens of cards per board a sequential scan can be the right plan.

| ID | Query | Index |
| --- | --- | --- |
| Q-01 | Authorize a user in a workspace (every request). | `WorkspaceMembership (userId, workspaceId) WHERE status = 'ACTIVE'`; `OrganizationMembership (userId, organizationId) WHERE status = 'ACTIVE'`. |
| Q-02 | Count active owners of a scope. | `WorkspaceMembership (workspaceId) WHERE status = 'ACTIVE' AND role = 'OWNER'`; same shape on `OrganizationMembership`. |
| Q-03 | Board summary: cards per column in shared order. | The deferrable UNIQUE `Card (boardId, status, columnPosition)`. |
| Q-04 | Board summary conditions for a batch of cards (open case, pending deletion). | The two partial UNIQUE indexes on `DisputeCase` and `CardDeletionRequest`, queried with `cardId = ANY($ids)` to avoid N+1 queries. |
| Q-05 | Assignment-hold check for cards on a board. | `Card (assigneeUserId)`, `Card (reviewerUserId)` plus Q-01. |
| Q-06 | Card history page. | UNIQUE `CardChange (cardId, sequence)`. |
| Q-07 | Archive eligibility. | Prefix `(boardId, status)` of Q-03, joined to `CardChange` by `outcomeChangeId`. |
| Q-08 | Comment page (cursor). | `Comment (cardId, createdAt, id)`. |
| Q-09 | Notification inbox (cursor) and unread badge. | `Notification (recipientUserId, createdAt DESC, id DESC)`; partial `WHERE readAt IS NULL`. |
| Q-10 | Anchor verification backlog. | `CardChange (persistedAt) WHERE disputeClosesAt IS NOT NULL AND NOT anchorVerified`. |
| Q-11 | Finalizer: elapsed windows. | `CardChange (disputeClosesAt) WHERE finality = 'OPEN'`. |
| Q-12 | Retained file cleanup after a removal change settles or a case closes. | `Attachment (removedChangeId) WHERE state = 'REMOVED'`; `Attachment (cardId) WHERE state = 'REMOVED'`. |
| Q-13 | Active attachment count. | `Attachment (cardId) WHERE state = 'ACTIVE'`. |
| Q-14 | Job claim. | `Job (runAfter) WHERE status IN ('PENDING','FAILED_RETRYABLE')`. |
| Q-15 | Purge and retention cleanup of receipts and jobs. | `OperationReceipt (cardId)`, `OperationReceipt (createdAt)`, expression index `Job ((payload->>'cardId'))`. |
| Q-16 | Pending invitations for an email at sign-in. | `Invitation (email) WHERE status = 'PENDING'`. |
| Q-17 | Deletion records visible to owners. | `CardDeletionRecord (workspaceId, deletedAt)`. |
| Q-18 | Latest ended organization episode of a user (D-24). | `OrganizationMembership (organizationId, userId, endedAt DESC) WHERE status = 'ENDED'`. |

Partial-index predicates must match the query's `WHERE` clause for the planner to use them; Prisma queries on these paths must be written accordingly.

### 5.5 Retention

| Data | Retained until |
| --- | --- |
| Users, organizations, workspaces, boards, membership episodes and events, invitations | Indefinitely in the MVP. |
| Sessions and auth tokens | 30 days after expiry, revocation or consumption. |
| Card subtree | Until permanent deletion (System Design 5.4.2). |
| Removed attachment bytes | Until the removal change is `FINAL`, `RESOLVED` or a `RESOLUTION_APPLIED` change, and the card has no open case. |
| `CardDeletionRecord` | Lifetime of the workspace. |
| `OperationReceipt` | Seven days after `createdAt`, and at least 24 hours after the time inside its ID. |
| `Job` | Succeeded: seven days. Dead: until handled. |

## 6. Open Questions

None block the MVP data model. One scope decision is recorded for visibility:

- **Board and parent-metadata history.** Board archive/restore and edits to organization, workspace and board names/descriptions keep only their current values (`Board.archivedAt/archivedByUserId`, `updatedAt`). PRD FR-24 requires card history only. If a later requirement asks for this history, it adds a history table without changing existing tables.
