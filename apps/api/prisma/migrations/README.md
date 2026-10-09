# Migrations

Every schema change is a Prisma migration in this folder, applied with `pnpm --filter @workaholyx/api migrate` (`prisma migrate deploy`). A migration is the SQL Prisma generates from `../schema.prisma`, followed by hand-written SQL for what Prisma's schema language cannot express ([ERD §1.1](../../../../docs/erd.md#11-conventions)). The rules below come from the B0.9 Prisma spike, capability 7 and probes P1–P3.

## What is raw SQL

| Object | Source | How |
| --- | --- | --- |
| Extensions (`citext`) | ERD §1.1 | `CREATE EXTENSION IF NOT EXISTS` at the top of the first migration that needs it, before Prisma's DDL uses the type. The column itself is declared in the schema as `@db.Citext`. |
| `CHECK` constraints | ERD §1.1, §2 per entity, §5.2 | `ALTER TABLE … ADD CONSTRAINT <table>_<column>_<rule> CHECK (…)`, for example `harness_counters_name_nonblank`. Prisma ignores them. |
| Partial unique indexes, including over expressions (`COALESCE`) | ERD §5.2 | `CREATE UNIQUE INDEX … WHERE …`. Not declared in the schema. |
| Expression indexes (for example on a JSON field) | ERD §5.4 | `CREATE INDEX … ((expr))`. Not declared in the schema. |
| `DEFERRABLE INITIALLY DEFERRED` unique constraints (`Card (boardId, status, columnPosition)`) | ERD §5.2 | The unique stays declared in the schema (`@@unique`); raw SQL turns Prisma's unique index into a constraint of the same name: `ADD CONSTRAINT <name> UNIQUE USING INDEX <name> DEFERRABLE INITIALLY DEFERRED`. |
| `DEFERRABLE INITIALLY DEFERRED` foreign keys (card subtree) | ERD §5.1 | The relation stays declared in the schema; raw SQL runs `ALTER TABLE … ALTER CONSTRAINT <fk> DEFERRABLE INITIALLY DEFERRED`. |
| Triggers and their functions (`Workspace.reviewRequired` freeze, membership role change) | ERD §5.2 | `CREATE FUNCTION` and `CREATE TRIGGER`. |

## Rules

1. **Declare in the schema everything Prisma can express.** Every table, column and column type, primary key, unique constraint, foreign key and plain index stays in `schema.prisma`. Raw SQL only *adds* what the schema cannot say. If a unique, FK or column type is missing from the schema, the next generated migration drops or changes it (P1: removing a `@@unique` generates `DROP INDEX`; P2: `String` instead of `@db.Citext` generates `SET DATA TYPE TEXT`).
2. **Prisma does not see deferrability.** Editing a deferrable relation (for example its `onUpdate`) makes Prisma drop and re-add the FK as NOT DEFERRABLE, and no drift is reported afterwards (P3). Every new FK into the card subtree also starts non-deferrable. Any migration that creates or recreates such an FK must end with the `ALTER CONSTRAINT … DEFERRABLE INITIALLY DEFERRED` for it. B1 adds a catalog test that checks deferrability.
3. **One migration file, two parts.** Part 1 is Prisma's output verbatim; Part 2 is the raw SQL, each object with a comment naming its ERD section. A raw object that must exist before Prisma's DDL (an extension) goes in a Part 0 at the top. Never edit Prisma's part by hand.
4. **Never edit a committed migration.** Add a new one; changing a committed migration needs the project owner's approval.
5. **Any schema object the ERD does not specify, or that differs from it, needs the project owner's approval.** Name every raw object explicitly; never rely on PostgreSQL's generated names.

## Writing a migration

Run from `apps/api` against your local database (`DATABASE_URL`, from the root `.env` or the environment):

1. `pnpm migrate` so the database holds every existing migration.
2. Change `schema.prisma`.
3. `pnpm exec prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script` prints Part 1. Read it: a `DROP` or `ALTER` of an object listed above means rule 1 or 2 was broken.
4. Create `migrations/<YYYYMMDDHHMMSS>_<name>/migration.sql` (UTC timestamp) with the header comment, Part 1 and Part 2.
5. `pnpm migrate`, then check that the schema and the database agree:
   `pnpm exec prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` must print `No difference detected.` and exit 0. Prisma ignores `CHECK` constraints, triggers, partial and expression indexes and deferrability, so this check does not prove they exist; query the catalog (`pg_constraint`, `pg_indexes`, `pg_trigger`) or let the B1 catalog tests do it.

`migration_lock.toml` is written by Prisma; do not edit it.

## Current raw objects

| Migration | Object | Why |
| --- | --- | --- |
| `20261009024246_deletion_notifications_jobs` | Partial UNIQUE `card_deletion_requests_card_id_active_key` | `card_deletion_requests (card_id) WHERE status IN ('PENDING', 'PURGE_AUTHORIZED')`: at most one active deletion request per card, any number of `REJECTED` ones (ERD §5.2, §3.5 item 52, FR-33). |
| `20261009024246_deletion_notifications_jobs` | Deferrable FKs `card_deletion_requests_card_id_fkey`, `card_deletion_requests_change_id_fkey`, `card_deletion_requests_rejected_by_decision_id_fkey`, `notifications_card_id_fkey`, `notifications_card_change_id_fkey`, `notifications_dispute_case_id_fkey` | `ON DELETE CASCADE` (Part 1) made `DEFERRABLE INITIALLY DEFERRED` with `ALTER CONSTRAINT`: every FK from `CardDeletionRequest` and `Notification` into the card subtree, so a card is purged in one transaction in any order and a request or notification is inserted before or after the change, decision or case it points to (ERD §5.1). The FKs to `users` and `workspaces` stay `RESTRICT`. |
| `20261009024246_deletion_notifications_jobs` | `CHECK card_deletion_requests_rejected_by_decision_id_iff_rejected` | `(status = 'REJECTED') = (rejectedByDecisionId IS NOT NULL)` (ERD §2.6). `purgeAuthorizedAt` has no "set iff" rule in the ERD, so it is not a check. |
| `20261009024246_deletion_notifications_jobs` | `CHECK notifications_recipient_user_id_not_actor` | `recipientUserId IS DISTINCT FROM actorUserId`: a notification is never addressed to its own actor, and a system notification (`actorUserId` NULL) passes (ERD §2.7). |
| `20261009024246_deletion_notifications_jobs` | No foreign key, on purpose: `operation_receipts.card_id`, `operation_receipts.target_id`, `card_deletion_records.card_id` | Plain `uuid` columns with no `REFERENCES` clause in Part 1 or Part 2: a receipt and a deletion record outlive the card, `targetId` is polymorphic, and the purge deletes receipts and jobs by `cardId` explicitly. Job payloads reference nothing either (ERD §2.6, §2.7, §5.1). Not an object to create: a migration that adds one of these FKs breaks the ERD. |
| `20261009015101_disputes` | Partial UNIQUE `dispute_cases_card_id_open_key` | `dispute_cases (card_id) WHERE status = 'OPEN'`: at most one open case per card, any number of closed ones (ERD §5.2, §3.5 item 38, FR-36). |
| `20261009015101_disputes` | Deferrable FKs `dispute_cases_card_id_fkey`, `dispute_handler_events_case_id_fkey`, `dispute_objections_case_id_fkey`, `dispute_objections_target_change_id_fkey`, `dispute_evidence_objection_id_fkey`, `dispute_evidence_comment_version_id_fkey`, `dispute_evidence_attachment_id_fkey`, `dispute_evidence_card_change_id_fkey`, `dispute_decisions_case_id_fkey`, `dispute_objection_outcomes_objection_id_fkey`, `dispute_objection_outcomes_decision_id_fkey`, `dispute_objection_outcomes_resulting_change_id_fkey`, `card_changes_decision_id_fkey`, `card_assignment_changes_during_case_id_fkey` | `ON DELETE CASCADE` (Part 1) made `DEFERRABLE INITIALLY DEFERRED` with `ALTER CONSTRAINT`: every FK from the six dispute tables and from the new `CardChange.decisionId` and `CardAssignmentChange.duringCaseId` into the card subtree, so a card is purged in one transaction in any order and a resolution change, its decision and the outcome that points at both are inserted in one transaction in any order (ERD §5.1). |
| `20261009015101_disputes` | `CHECK dispute_cases_closed_at_iff_closed` | `(status = 'CLOSED') = (closedAt IS NOT NULL)` (ERD §2.5). |
| `20261009015101_disputes` | `CHECK dispute_handler_events_release_reason_iff_released` | `(eventType = 'RELEASED') = (releaseReason IS NOT NULL)` (ERD §2.5). The "NULL for ..." notes on `fromUserId`, `toUserId` and `actorUserId` are not checks. |
| `20261009015101_disputes` | `CHECK dispute_objections_manual_fields_required`, `dispute_objections_conflict_fields_required` | A `MANUAL_OBJECTION` has `reason` and `expectedOutcome`; a `CONFLICT_PROPOSAL` has `proposedCommand` and `observedContextRef`. "Required for", so the fields are not forbidden on the other kind (ERD §2.5). `MANUAL_OBJECTION` on a comment change is a command rule, not a check. |
| `20261009015101_disputes` | `CHECK dispute_objections_reason_nonblank`, `_max_length`, `dispute_objections_expected_outcome_nonblank`, `_max_length` | Both texts nonblank and at most 5,000 characters, counted in code points; NULL passes (ERD §2.5, §1.1). |
| `20261009015101_disputes` | `CHECK dispute_evidence_exactly_one_source` | `num_nonnulls(commentVersionId, attachmentId, cardChangeId) = 1` (ERD §2.5). That the cited item belongs to the same card is a command rule (ERD §5.3). |
| `20261009015101_disputes` | `CHECK dispute_decisions_reason_nonblank`, `dispute_decisions_reason_max_length` | `DisputeDecision.reason` nonblank and at most 5,000 characters, counted in code points (ERD §2.5, §1.1). |
| `20261009015101_disputes` | `CHECK dispute_objection_outcomes_resulting_change_unless_preserved` | `outcome = 'PRESERVE_SAVED' OR resultingChangeId IS NOT NULL` (ERD §2.5). |
| `20261009015101_disputes` | `CHECK card_changes_decision_id_iff_resolution_applied` | `(changeType = 'RESOLUTION_APPLIED') = (decisionId IS NOT NULL)` (ERD §2.3 `decisionId`). |
| `20261008160829_attachments` | Deferrable FKs `upload_attempts_card_id_fkey`, `attachments_card_id_fkey`, `attachments_upload_attempt_id_fkey`, `attachments_added_change_id_fkey`, `attachments_removed_change_id_fkey` | `ON DELETE CASCADE` (Part 1) made `DEFERRABLE INITIALLY DEFERRED` with `ALTER CONSTRAINT`: every FK from `UploadAttempt` and `Attachment` into the card subtree, so a card is purged in one transaction in any order and an attachment is inserted before or after the attempt and the change it points to (ERD §5.1). |
| `20261008160829_attachments` | `CHECK attachments_content_type_allowed` | `Attachment.contentType` is one of nine lower-case IANA types without parameters (FR-22 allowlist, the nine types the project owner decided on 2026-10-08); the comparison is case-sensitive (ERD §2.4). |
| `20261008160829_attachments` | `CHECK attachments_size_bytes_range` | `Attachment.sizeBytes BETWEEN 1 AND 10000000` (ERD §2.4, D-16). |
| `20261008160829_attachments` | `CHECK attachments_removed_change_id_iff_not_active` | `(state <> 'ACTIVE') = (removedChangeId IS NOT NULL)`: a `REMOVED` or `PURGED` attachment names its removal change, an `ACTIVE` one has none (ERD §2.4). |
| `20261008151658_card_history_comments` | Deferrable FKs `card_field_changes_change_id_fkey`, `card_assignment_changes_change_id_fkey`, `comments_card_id_fkey`, `comment_versions_comment_id_fkey`, `card_changes_comment_id_fkey`, `card_changes_comment_version_id_fkey` | `ON DELETE CASCADE` (Part 1) made `DEFERRABLE INITIALLY DEFERRED` with `ALTER CONSTRAINT`: every FK from `CardFieldChange`, `CardAssignmentChange`, `Comment`, `CommentVersion` and `CardChange` into the card subtree, so a card is purged in one transaction in any order and a change is inserted before or after the comment rows it points to (ERD §5.1). |
| `20261008151658_card_history_comments` | `CHECK comment_versions_body_nonblank`, `comment_versions_body_max_length` | `CommentVersion.body` nonblank and at most 5,000 characters, counted in code points (ERD §2.4, §1.1). |
| `20261008151658_card_history_comments` | `CHECK card_changes_comment_id_required_for_comment_changes` | `changeType NOT IN ('COMMENT_EDITED','COMMENT_DELETED') OR commentId IS NOT NULL` (ERD §2.3 Constraints). |
| `20261008151658_card_history_comments` | `CHECK card_changes_comment_version_id_required_for_edit` | `changeType <> 'COMMENT_EDITED' OR commentVersionId IS NOT NULL` (ERD §2.3 Constraints). |
| `20261008144743_boards_cards` | Deferrable UNIQUE constraint `cards_board_id_status_column_position_key` | `Card (boardId, status, columnPosition)` `DEFERRABLE INITIALLY DEFERRED`: dense shared order, a reorder shifts several rows in one transaction. Prisma's unique index turned into a constraint of the same name with `ADD CONSTRAINT … UNIQUE USING INDEX` (ERD §5.2, §5.4 Q-03). |
| `20261008144743_boards_cards` | Deferrable FKs `card_changes_card_id_fkey`, `cards_outcome_change_id_fkey`, `card_changes_superseded_by_change_id_fkey` | `ON DELETE CASCADE` (Part 1) made `DEFERRABLE INITIALLY DEFERRED` with `ALTER CONSTRAINT`: the card subtree and its cycles are deleted in one transaction, and a `DONE` card is inserted together with its outcome change (ERD §5.1). |
| `20261008144743_boards_cards` | `CHECK boards_name_nonblank`, `boards_name_max_length` | `Board.name` nonblank and at most 100 characters, counted in code points (ERD §2.3, §1.1). |
| `20261008144743_boards_cards` | `CHECK boards_description_max_length` | `Board.description` at most 1,000 characters; NULL passes (ERD §2.3). |
| `20261008144743_boards_cards` | `CHECK boards_archived_by_user_id_with_archived_at` | `Board.archivedByUserId` is set together with `archivedAt` (ERD §2.3). |
| `20261008144743_boards_cards` | `CHECK cards_title_nonblank`, `cards_title_max_length` | `Card.title` nonblank and at most 200 characters, counted in code points (ERD §2.3). |
| `20261008144743_boards_cards` | `CHECK cards_description_max_length` | `Card.description` at most 10,000 characters; NULL passes (ERD §2.3). |
| `20261008144743_boards_cards` | `CHECK cards_revision_requested_in_progress` | `NOT revisionRequested OR status = 'IN_PROGRESS'` (ERD §2.3, FR-19). |
| `20261008144743_boards_cards` | `CHECK cards_done_effective_completed_at` | `status <> 'DONE' OR effectiveCompletedAt IS NOT NULL` (ERD §2.3, FR-38). |
| `20261008144743_boards_cards` | `CHECK cards_outcome_change_iff_done_or_cancelled` | `(status IN ('DONE','CANCELLED')) = (outcomeChangeId IS NOT NULL)` (ERD §2.3). |
| `20261008144743_boards_cards` | `CHECK card_changes_resolution_iff_no_dispute_closes_at` | `(changeType = 'RESOLUTION_APPLIED') = (disputeClosesAt IS NULL)` (ERD §2.3 Constraints). |
| `20261008144743_boards_cards` | `CHECK card_changes_resolution_iff_not_applicable` | `(changeType = 'RESOLUTION_APPLIED') = (finality = 'NOT_APPLICABLE')` (ERD §2.3 Constraints). |
| `20261008144743_boards_cards` | `CHECK card_changes_final_requires_anchor_verified` | `finality <> 'FINAL' OR anchorVerified` (ERD §2.3 Constraints). |
| `20261008144743_boards_cards` | `CHECK card_changes_work_summary_iff_submitted_completed`, `card_changes_work_summary_nonblank`, `card_changes_work_summary_max_length` | `CardChange.workSummary` is set if and only if `changeType` is `SUBMITTED` or `COMPLETED`; nonblank and at most 5,000 characters (ERD §2.3). |
| `20261008144743_boards_cards` | `CHECK card_changes_reason_iff_revision_or_cancel`, `card_changes_reason_nonblank`, `card_changes_reason_max_length` | `CardChange.reason` is set if and only if `changeType` is `REVISION_REQUESTED` or `CANCELLED`; nonblank and at most 5,000 characters (ERD §2.3). |
| `20261008142150_memberships_invitations` | Partial UNIQUE `organization_memberships_current_episode_key` | `(organization_id, user_id) WHERE status <> 'ENDED'`: one current organization episode per user (ERD §5.2, §3.2 item 6). |
| `20261008142150_memberships_invitations` | Partial UNIQUE `workspace_memberships_current_episode_key` | `(workspace_id, user_id) WHERE status <> 'ENDED'`: one current workspace episode per user (ERD §5.2, §3.2 item 10). |
| `20261008142150_memberships_invitations` | Partial UNIQUE `invitations_pending_scope_email_role_key` | `(organization_id, COALESCE(workspace_id, nil UUID), email, role) WHERE status = 'PENDING'`: one pending invitation per email, scope and role; `email` is `citext` (ERD §5.2, D-19). |
| `20261008142150_memberships_invitations` | `CHECK organization_memberships_end_reason_iff_ended` | `OrganizationMembership.endReason` is set if and only if the status is `ENDED` (ERD §2.2). |
| `20261008142150_memberships_invitations` | `CHECK organization_memberships_end_reason_values` | `OrganizationMembership.endReason` is `REMOVED` or `LEFT` only; NULL passes (ERD §2.2). |
| `20261008142150_memberships_invitations` | `CHECK organization_memberships_ended_at_iff_ended` | `OrganizationMembership.endedAt` is set if and only if the status is `ENDED` (ERD §2.2). |
| `20261008142150_memberships_invitations` | `CHECK workspace_memberships_end_reason_iff_ended` | `WorkspaceMembership.endReason` is set if and only if the status is `ENDED`; all three reasons allowed (ERD §2.2). |
| `20261008142150_memberships_invitations` | `CHECK workspace_memberships_ended_at_iff_ended` | `WorkspaceMembership.endedAt` is set if and only if the status is `ENDED` (ERD §2.2). |
| `20261008142150_memberships_invitations` | `CHECK invitations_accepted_by_user_id_with_accepted_at` | `Invitation.acceptedByUserId` is set together with `acceptedAt` (ERD §2.2). |
| `20261008142150_memberships_invitations` | `CHECK membership_events_exactly_one_episode` | `num_nonnulls(organization_membership_id, workspace_membership_id) = 1` (ERD §2.2). |
| `20261008142150_memberships_invitations` | `CHECK membership_events_invitation_iff_promoted` | `MembershipEvent.invitationId` is set if and only if `eventType = 'PROMOTED_TO_OWNER'` (ERD §2.2, D-20). |
| `20261008142150_memberships_invitations` | Function `membership_role_promotion_only()` and triggers `organization_memberships_role_promotion_only_trg` and `workspace_memberships_role_promotion_only_trg` (`BEFORE UPDATE OF role`, per row) | Rejects a `role` change other than `MEMBER` to `OWNER` on both episode tables, with SQLSTATE `55000` and the message `<table>.role can only change from MEMBER to OWNER` (ERD §5.2, §2.2; D-20). |
| `20261008132931_organizations_workspaces` | `CHECK organizations_name_nonblank` | `Organization.name` nonblank (ERD §2.2, §1.1). |
| `20261008132931_organizations_workspaces` | `CHECK organizations_name_max_length` | `Organization.name` at most 100 characters, counted in code points (ERD §2.2, §1.1). |
| `20261008132931_organizations_workspaces` | `CHECK organizations_description_max_length` | `Organization.description` at most 1,000 characters; NULL passes (ERD §2.2). |
| `20261008132931_organizations_workspaces` | `CHECK workspaces_name_nonblank` | `Workspace.name` nonblank (ERD §2.2, §1.1). |
| `20261008132931_organizations_workspaces` | `CHECK workspaces_name_max_length` | `Workspace.name` at most 100 characters, counted in code points (ERD §2.2, §1.1). |
| `20261008132931_organizations_workspaces` | `CHECK workspaces_description_max_length` | `Workspace.description` at most 1,000 characters; NULL passes (ERD §2.2). |
| `20261008132931_organizations_workspaces` | `CHECK workspaces_activated_at_iff_active` | `Workspace.activatedAt` is set if and only if the status is `ACTIVE` (ERD §2.2). |
| `20261008132931_organizations_workspaces` | `CHECK workspace_status_labels_display_name_nonblank` | `WorkspaceStatusLabel.displayName` nonblank (ERD §2.2, §1.1). |
| `20261008132931_organizations_workspaces` | `CHECK workspace_status_labels_display_name_max_length` | `WorkspaceStatusLabel.displayName` at most 40 characters, counted in code points (ERD §2.2). |
| `20261008132931_organizations_workspaces` | Function `workspaces_review_required_freeze()` and trigger `workspaces_review_required_freeze_trg` (`BEFORE UPDATE OF review_required`, per row) | Rejects a change to `Workspace.reviewRequired` once `firstCardCreatedAt` is set, with SQLSTATE `55000` (ERD §5.2, §2.2; FR-11). |
| `20261008131431_identity` | Extension `citext` (Part 0) | `User.email` and `GoogleIdentity.emailAtLink` are `citext` (ERD §1.1, §2.1). |
| `20261008131431_identity` | `CHECK users_name_nonblank` | `User.name` nonblank (ERD §2.1, §1.1). |
| `20261008131431_identity` | `CHECK users_name_max_length` | `User.name` at most 100 characters, counted in code points (ERD §2.1, §1.1). |
| `20261005082230_harness` | `CHECK harness_counters_name_nonblank` | Proves the raw SQL path (B0.10). `harness_counters` is a B0 test table, not an ERD entity; B1 decides whether to drop it. |
