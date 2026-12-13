-- B10.8: the file an attachment change is about (ERD §2.3 CardChange.attachmentId; §3.4 item 84;
-- §5.1 foreign key behavior; §5.4 foreign-key index rule).
-- Part 1 is Prisma's output verbatim (`prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script`).
-- Part 2 is hand-written: objects Prisma's schema language cannot express (ERD §1.1, §5.1, §5.2).
-- Raw objects in this migration: one foreign key made DEFERRABLE INITIALLY DEFERRED (its ON DELETE CASCADE is
-- in Part 1) and one CHECK. The backfill runs before the CHECK, so the CHECK proves every existing row too.
-- Part 1 adds a column, an index and a foreign key; it does not drop or alter an existing object.

-- Part 1: Prisma's output

-- AlterTable
ALTER TABLE "card_changes" ADD COLUMN     "attachment_id" UUID;

-- CreateIndex
CREATE INDEX "card_changes_attachment_id_idx" ON "card_changes"("attachment_id");

-- AddForeignKey
ALTER TABLE "card_changes" ADD CONSTRAINT "card_changes_attachment_id_fkey" FOREIGN KEY ("attachment_id") REFERENCES "attachments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Part 2: raw SQL

-- ERD §5.1: the card subtree is purged in one transaction in any order, and an attachment change and its
-- file are inserted in one transaction in either order (the file also points at the change).
ALTER TABLE "card_changes" ALTER CONSTRAINT "card_changes_attachment_id_fkey" DEFERRABLE INITIALLY DEFERRED;

-- Backfill (ERD §2.3): every attachment change names its file. A removal names the file through
-- removed_change_id, which is still set on every row at this point: no decision has restored a file yet.
UPDATE "card_changes" ch SET "attachment_id" = a."id"
  FROM "attachments" a
 WHERE ch."change_type" = 'ATTACHMENT_ADDED' AND a."added_change_id" = ch."id";

UPDATE "card_changes" ch SET "attachment_id" = a."id"
  FROM "attachments" a
 WHERE ch."change_type" = 'ATTACHMENT_REMOVED' AND a."removed_change_id" = ch."id";

-- The backfill queued deferred checks of the foreign key on this table, and PostgreSQL refuses to alter a table
-- that has pending trigger events. Checking them now also proves that every file named above exists.
SET CONSTRAINTS "card_changes_attachment_id_fkey" IMMEDIATE;

-- ERD §2.3 CardChange.attachmentId: set iff the change is an attachment change. Added after the backfill and
-- validated against every existing row, so the migration fails instead of leaving a change without its file.
ALTER TABLE "card_changes"
    ADD CONSTRAINT "card_changes_attachment_id_iff_attachment_change"
    CHECK (("change_type" IN ('ATTACHMENT_ADDED', 'ATTACHMENT_REMOVED')) = ("attachment_id" IS NOT NULL));
