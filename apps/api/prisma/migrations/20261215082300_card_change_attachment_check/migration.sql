-- B11.1: the check that makes CardChange.attachmentId mandatory for attachment changes (ERD §2.3
-- Constraints, version 1.5 note).
-- Part 1 is empty: `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script`
-- prints nothing for this change, because Prisma's schema language cannot express a CHECK.
-- Part 2 is hand-written (ERD §1.1).
-- Raw objects in this migration: one CHECK.
-- This is the contract step (System Design §6.1) of the change that B10.8 started: the release that carries
-- the code writing the column is live, so the check no longer fails the writes of the release it replaces.
-- A deploy applies this migration before it replaces the running API, and a rollback runs the previous
-- release against it. Until then the previous release can still have inserted an attachment change without
-- the column, so the backfill of B10.8 runs again before the check is added.
-- The statements run as one transaction: if the check fails, the backfill is rolled back with it.

-- Part 1: Prisma's output (none)

-- Part 2: raw SQL

-- Backfill (ERD §2.3): every attachment change that exists names its file. Only rows still without one are
-- touched. A removal names the file through removed_change_id.
UPDATE "card_changes" ch SET "attachment_id" = a."id"
  FROM "attachments" a
 WHERE ch."attachment_id" IS NULL
   AND ch."change_type" = 'ATTACHMENT_ADDED' AND a."added_change_id" = ch."id";

UPDATE "card_changes" ch SET "attachment_id" = a."id"
  FROM "attachments" a
 WHERE ch."attachment_id" IS NULL
   AND ch."change_type" = 'ATTACHMENT_REMOVED' AND a."removed_change_id" = ch."id";

-- The foreign key of attachment_id is deferred (ERD §5.1), so the updates above leave checks queued until the
-- transaction ends, and PostgreSQL refuses an ALTER TABLE on a table with queued checks (SQLSTATE 55006).
SET CONSTRAINTS "card_changes_attachment_id_fkey" IMMEDIATE;

-- ERD §2.3: attachmentId is set if and only if the change is an attachment change. The check is validated
-- against every row in this statement (no NOT VALID). A removal whose file a decision has since restored
-- (removed_change_id is cleared then) and that still has no attachment_id cannot be placed: the migration
-- fails on it instead of guessing the file.
ALTER TABLE "card_changes" ADD CONSTRAINT "card_changes_attachment_id_iff_attachment_change"
  CHECK (("change_type" IN ('ATTACHMENT_ADDED', 'ATTACHMENT_REMOVED')) = ("attachment_id" IS NOT NULL));
