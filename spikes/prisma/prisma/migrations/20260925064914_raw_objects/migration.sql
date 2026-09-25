-- B0.4 spike: hand-written raw objects that the Prisma schema language cannot
-- express (ERD §5.1, §5.2 shapes). Capability 7 checks that later generated
-- migrations leave every object in this file untouched.

-- Capability 3: partial UNIQUE (one current membership episode per user).
CREATE UNIQUE INDEX "spike_memberships_current_key"
  ON "spike_memberships" ("organization_id", "user_id")
  WHERE "status" <> 'ENDED';

-- Capability 3: CHECK constraints.
ALTER TABLE "spike_memberships"
  ADD CONSTRAINT "spike_memberships_status_check"
  CHECK ("status" IN ('ACTIVE', 'DEACTIVATED', 'ENDED'));

ALTER TABLE "spike_cards"
  ADD CONSTRAINT "spike_cards_title_nonblank_check"
  CHECK (btrim("title") <> '');

ALTER TABLE "spike_cards"
  ADD CONSTRAINT "spike_cards_outcome_check"
  CHECK (("status" IN ('DONE', 'CANCELLED')) = ("outcome_change_id" IS NOT NULL));

-- Capability 3: DEFERRABLE INITIALLY DEFERRED unique constraint (dense order).
ALTER TABLE "spike_cards"
  ADD CONSTRAINT "spike_cards_position_key"
  UNIQUE ("board_id", "status", "column_position")
  DEFERRABLE INITIALLY DEFERRED;

-- Capability 3: trigger permitting a role change only from MEMBER to OWNER.
CREATE FUNCTION "spike_memberships_role_guard"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."role" IS DISTINCT FROM OLD."role"
     AND NOT (OLD."role" = 'MEMBER' AND NEW."role" = 'OWNER') THEN
    RAISE EXCEPTION 'role may change only from MEMBER to OWNER'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "spike_memberships_role_guard"
  BEFORE UPDATE OF "role" ON "spike_memberships"
  FOR EACH ROW EXECUTE FUNCTION "spike_memberships_role_guard"();

-- Capability 8: the Card.outcomeChangeId <-> CardChange.cardId cycle, both
-- ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED (ERD §5.1).
ALTER TABLE "spike_cards"
  ALTER CONSTRAINT "spike_cards_outcome_change_id_fkey"
  DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE "spike_card_changes"
  ALTER CONSTRAINT "spike_card_changes_card_id_fkey"
  DEFERRABLE INITIALLY DEFERRED;

-- Capability 10: partial UNIQUE over an expression (Invitation, D-19).
CREATE UNIQUE INDEX "spike_invitations_pending_key"
  ON "spike_invitations" (
    "organization_id",
    COALESCE("workspace_id", '00000000-0000-0000-0000-000000000000'::uuid),
    "email",
    "role"
  )
  WHERE "status" = 'PENDING';

-- Capability 10: expression index on a JSON field.
CREATE INDEX "spike_jobs_payload_card_id_idx"
  ON "spike_jobs" (("payload" ->> 'cardId'));
