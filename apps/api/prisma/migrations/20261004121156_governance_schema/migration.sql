-- CreateEnum
CREATE TYPE "role" AS ENUM ('OWNER', 'MEMBER');

-- CreateEnum
CREATE TYPE "membership_status" AS ENUM ('ACTIVE', 'DEACTIVATED', 'ENDED');

-- CreateEnum
CREATE TYPE "membership_end_reason" AS ENUM ('REMOVED', 'LEFT', 'ORGANIZATION_ENDED');

-- CreateEnum
CREATE TYPE "membership_event_type" AS ENUM ('JOINED', 'PROMOTED_TO_OWNER', 'DEACTIVATED', 'REACTIVATED', 'REMOVED', 'LEFT', 'ENDED_BY_ORGANIZATION', 'REVIEWER_GRANTED', 'REVIEWER_REVOKED');

-- CreateEnum
CREATE TYPE "invitation_status" AS ENUM ('PENDING', 'ACCEPTED', 'CANCELLED', 'SUPERSEDED', 'INVALIDATED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "workspace_status" AS ENUM ('PENDING_ACTIVATION', 'ACTIVE');

-- CreateEnum
CREATE TYPE "card_status" AS ENUM ('TO_DO', 'IN_PROGRESS', 'AWAITING_REVIEW', 'IN_REVIEW', 'DONE', 'CANCELLED');

-- CreateTable
CREATE TABLE "organizations" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "organizations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organization_memberships" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" "role" NOT NULL,
    "status" "membership_status" NOT NULL,
    "end_reason" "membership_end_reason",
    "accepted_invitation_id" UUID,
    "joined_at" TIMESTAMPTZ NOT NULL,
    "deactivated_at" TIMESTAMPTZ,
    "ended_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "organization_memberships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workspaces" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "status" "workspace_status" NOT NULL,
    "activated_at" TIMESTAMPTZ,
    "review_required" BOOLEAN NOT NULL,
    "first_card_created_at" TIMESTAMPTZ,
    "timezone" TEXT NOT NULL,
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "workspaces_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workspace_status_labels" (
    "workspace_id" UUID NOT NULL,
    "status" "card_status" NOT NULL,
    "display_name" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workspace_status_labels_pkey" PRIMARY KEY ("workspace_id","status")
);

-- CreateTable
CREATE TABLE "workspace_memberships" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "organization_membership_id" UUID NOT NULL,
    "role" "role" NOT NULL,
    "reviewer_eligible" BOOLEAN NOT NULL DEFAULT false,
    "status" "membership_status" NOT NULL,
    "end_reason" "membership_end_reason",
    "accepted_invitation_id" UUID NOT NULL,
    "joined_at" TIMESTAMPTZ NOT NULL,
    "deactivated_at" TIMESTAMPTZ,
    "ended_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "workspace_memberships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "membership_events" (
    "id" UUID NOT NULL,
    "organization_membership_id" UUID,
    "workspace_membership_id" UUID,
    "actor_user_id" UUID NOT NULL,
    "event_type" "membership_event_type" NOT NULL,
    "invitation_id" UUID,
    "occurred_at" TIMESTAMPTZ NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "membership_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invitations" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "workspace_id" UUID,
    "email" CITEXT NOT NULL,
    "role" "role" NOT NULL,
    "inviter_user_id" UUID NOT NULL,
    "token_verifier" BYTEA NOT NULL,
    "token_key_version" SMALLINT NOT NULL,
    "status" "invitation_status" NOT NULL,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "replaces_invitation_id" UUID,
    "accepted_by_user_id" UUID,
    "accepted_at" TIMESTAMPTZ,
    "closed_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "invitations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organization_memberships_accepted_invitation_id_key" ON "organization_memberships"("accepted_invitation_id");

-- CreateIndex
CREATE UNIQUE INDEX "organization_memberships_id_organization_id_user_id_key" ON "organization_memberships"("id", "organization_id", "user_id");

-- CreateIndex
CREATE INDEX "workspaces_organization_id_idx" ON "workspaces"("organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "workspaces_id_organization_id_key" ON "workspaces"("id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "workspace_memberships_accepted_invitation_id_key" ON "workspace_memberships"("accepted_invitation_id");

-- CreateIndex
CREATE INDEX "workspace_memberships_organization_membership_id_idx" ON "workspace_memberships"("organization_membership_id");

-- CreateIndex
CREATE UNIQUE INDEX "membership_events_invitation_id_key" ON "membership_events"("invitation_id");

-- CreateIndex
CREATE INDEX "membership_events_organization_membership_id_idx" ON "membership_events"("organization_membership_id");

-- CreateIndex
CREATE INDEX "membership_events_workspace_membership_id_idx" ON "membership_events"("workspace_membership_id");

-- CreateIndex
CREATE UNIQUE INDEX "invitations_token_verifier_key" ON "invitations"("token_verifier");

-- CreateIndex
CREATE UNIQUE INDEX "invitations_replaces_invitation_id_key" ON "invitations"("replaces_invitation_id");

-- CreateIndex
CREATE INDEX "invitations_workspace_id_idx" ON "invitations"("workspace_id");

-- CreateIndex
CREATE INDEX "invitations_inviter_user_id_idx" ON "invitations"("inviter_user_id");

-- AddForeignKey
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "organization_memberships" ADD CONSTRAINT "organization_memberships_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "organization_memberships" ADD CONSTRAINT "organization_memberships_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "organization_memberships" ADD CONSTRAINT "organization_memberships_accepted_invitation_id_fkey" FOREIGN KEY ("accepted_invitation_id") REFERENCES "invitations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "workspace_status_labels" ADD CONSTRAINT "workspace_status_labels_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "workspace_memberships" ADD CONSTRAINT "workspace_memberships_workspace_fkey" FOREIGN KEY ("workspace_id", "organization_id") REFERENCES "workspaces"("id", "organization_id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "workspace_memberships" ADD CONSTRAINT "workspace_memberships_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "workspace_memberships" ADD CONSTRAINT "workspace_memberships_organization_membership_fkey" FOREIGN KEY ("organization_membership_id", "organization_id", "user_id") REFERENCES "organization_memberships"("id", "organization_id", "user_id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "workspace_memberships" ADD CONSTRAINT "workspace_memberships_accepted_invitation_id_fkey" FOREIGN KEY ("accepted_invitation_id") REFERENCES "invitations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "membership_events" ADD CONSTRAINT "membership_events_organization_membership_id_fkey" FOREIGN KEY ("organization_membership_id") REFERENCES "organization_memberships"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "membership_events" ADD CONSTRAINT "membership_events_workspace_membership_id_fkey" FOREIGN KEY ("workspace_membership_id") REFERENCES "workspace_memberships"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "membership_events" ADD CONSTRAINT "membership_events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "membership_events" ADD CONSTRAINT "membership_events_invitation_id_fkey" FOREIGN KEY ("invitation_id") REFERENCES "invitations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_workspace_fkey" FOREIGN KEY ("workspace_id", "organization_id") REFERENCES "workspaces"("id", "organization_id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_inviter_user_id_fkey" FOREIGN KEY ("inviter_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_accepted_by_user_id_fkey" FOREIGN KEY ("accepted_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_replaces_invitation_id_fkey" FOREIGN KEY ("replaces_invitation_id") REFERENCES "invitations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- Raw SQL (hand-written; Prisma cannot express partial or expression indexes,
-- CHECK constraints or triggers). See ../README.md. Sources: ERD §2.2, §5.2, §5.4.

-- ERD §5.2: one current (non-ENDED) episode per user and scope.
CREATE UNIQUE INDEX "organization_memberships_current_key" ON "organization_memberships" ("organization_id", "user_id")
    WHERE "status" <> 'ENDED';
CREATE UNIQUE INDEX "workspace_memberships_current_key" ON "workspace_memberships" ("workspace_id", "user_id")
    WHERE "status" <> 'ENDED';

-- ERD §5.2 (D-19): one pending invitation per email, scope and role. An
-- organization invitation has no workspace, so NULL is folded into the nil UUID,
-- which no UUIDv7 can equal.
CREATE UNIQUE INDEX "invitations_pending_key" ON "invitations"
    ("organization_id", COALESCE("workspace_id", '00000000-0000-0000-0000-000000000000'::uuid), "email", "role")
    WHERE "status" = 'PENDING';

-- ERD §1.1 nonblank text and §2.2 lengths (code points, after trimming).
ALTER TABLE "organizations"
    ADD CONSTRAINT "organizations_name_nonblank" CHECK (btrim("name") <> ''),
    ADD CONSTRAINT "organizations_name_length" CHECK (char_length("name") <= 100),
    ADD CONSTRAINT "organizations_description_length" CHECK (char_length("description") <= 1000);

ALTER TABLE "workspaces"
    ADD CONSTRAINT "workspaces_name_nonblank" CHECK (btrim("name") <> ''),
    ADD CONSTRAINT "workspaces_name_length" CHECK (char_length("name") <= 100),
    ADD CONSTRAINT "workspaces_description_length" CHECK (char_length("description") <= 1000),
    -- activatedAt is set iff ACTIVE.
    ADD CONSTRAINT "workspaces_activated_at_iff_active" CHECK (("status" = 'ACTIVE') = ("activated_at" IS NOT NULL));

ALTER TABLE "workspace_status_labels"
    ADD CONSTRAINT "workspace_status_labels_display_name_nonblank" CHECK (btrim("display_name") <> ''),
    ADD CONSTRAINT "workspace_status_labels_display_name_length" CHECK (char_length("display_name") <= 40);

-- End reason and end time are present exactly when ENDED; an organization
-- episode ends only by REMOVED or LEFT (ORGANIZATION_ENDED is for workspace
-- episodes, ERD §2.8).
ALTER TABLE "organization_memberships"
    ADD CONSTRAINT "organization_memberships_end_reason_iff_ended" CHECK (("status" = 'ENDED') = ("end_reason" IS NOT NULL)),
    ADD CONSTRAINT "organization_memberships_ended_at_iff_ended" CHECK (("status" = 'ENDED') = ("ended_at" IS NOT NULL)),
    ADD CONSTRAINT "organization_memberships_end_reason_scope" CHECK ("end_reason" IN ('REMOVED', 'LEFT'));

ALTER TABLE "workspace_memberships"
    ADD CONSTRAINT "workspace_memberships_end_reason_iff_ended" CHECK (("status" = 'ENDED') = ("end_reason" IS NOT NULL)),
    ADD CONSTRAINT "workspace_memberships_ended_at_iff_ended" CHECK (("status" = 'ENDED') = ("ended_at" IS NOT NULL));

-- Exactly one episode key; invitationId exactly for a promotion (D-20).
ALTER TABLE "membership_events"
    ADD CONSTRAINT "membership_events_one_episode" CHECK (num_nonnulls("organization_membership_id", "workspace_membership_id") = 1),
    ADD CONSTRAINT "membership_events_invitation_iff_promotion" CHECK (("event_type" = 'PROMOTED_TO_OWNER') = ("invitation_id" IS NOT NULL));

-- acceptedByUserId and acceptedAt are set together.
ALTER TABLE "invitations"
    ADD CONSTRAINT "invitations_accepted_pair" CHECK (("accepted_by_user_id" IS NULL) = ("accepted_at" IS NULL));

-- ERD §5.2 (FR-11): reviewRequired cannot change once the first-use marker is
-- set. The marker is durable (ERD §2.2, "even after that card is deleted"), so
-- once set it cannot be cleared or rewritten either: clearing it first would
-- otherwise unlock the policy. The marker itself is written by B2 (card creation).
CREATE FUNCTION "workspaces_review_required_locked"() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    IF NEW."first_card_created_at" IS DISTINCT FROM OLD."first_card_created_at" THEN
        RAISE EXCEPTION 'first_card_created_at cannot change once set'
            USING ERRCODE = 'check_violation', CONSTRAINT = 'workspaces_review_required_locked',
                  TABLE = TG_TABLE_NAME;
    END IF;
    RAISE EXCEPTION 'review_required cannot change after the first card was created'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'workspaces_review_required_locked',
              TABLE = TG_TABLE_NAME;
END;
$$;
CREATE TRIGGER "workspaces_review_required_locked"
    BEFORE UPDATE ON "workspaces"
    FOR EACH ROW
    WHEN (OLD."first_card_created_at" IS NOT NULL
          AND (NEW."review_required" IS DISTINCT FROM OLD."review_required"
               OR NEW."first_card_created_at" IS DISTINCT FROM OLD."first_card_created_at"))
    EXECUTE FUNCTION "workspaces_review_required_locked"();

-- ERD §5.2 (D-20): a membership role changes only from MEMBER to OWNER;
-- demotion is out of scope. One function for both episode tables.
CREATE FUNCTION "membership_role_promotion_only"() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    IF NOT (OLD."role" = 'MEMBER' AND NEW."role" = 'OWNER') THEN
        RAISE EXCEPTION 'a membership role changes only from MEMBER to OWNER'
            USING ERRCODE = 'check_violation', CONSTRAINT = TG_TABLE_NAME || '_role_promotion_only',
                  TABLE = TG_TABLE_NAME;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER "organization_memberships_role_promotion_only"
    BEFORE UPDATE ON "organization_memberships"
    FOR EACH ROW
    WHEN (NEW."role" IS DISTINCT FROM OLD."role")
    EXECUTE FUNCTION "membership_role_promotion_only"();
CREATE TRIGGER "workspace_memberships_role_promotion_only"
    BEFORE UPDATE ON "workspace_memberships"
    FOR EACH ROW
    WHEN (NEW."role" IS DISTINCT FROM OLD."role")
    EXECUTE FUNCTION "membership_role_promotion_only"();

-- ERD §5.4. Partial-index predicates must match the query's WHERE clause, so
-- the queries on these paths write the same predicate with literal values.
-- Q-01, authorize a user in a workspace (every request).
CREATE INDEX "workspace_memberships_active_user_idx" ON "workspace_memberships" ("user_id", "workspace_id")
    WHERE "status" = 'ACTIVE';
CREATE INDEX "organization_memberships_active_user_idx" ON "organization_memberships" ("user_id", "organization_id")
    WHERE "status" = 'ACTIVE';
-- Q-02, count the active owners of a scope.
CREATE INDEX "workspace_memberships_active_owner_idx" ON "workspace_memberships" ("workspace_id")
    WHERE "status" = 'ACTIVE' AND "role" = 'OWNER';
CREATE INDEX "organization_memberships_active_owner_idx" ON "organization_memberships" ("organization_id")
    WHERE "status" = 'ACTIVE' AND "role" = 'OWNER';
-- Q-16, pending invitations for an email at sign-in.
CREATE INDEX "invitations_pending_email_idx" ON "invitations" ("email")
    WHERE "status" = 'PENDING';
-- Q-18, latest ended organization episode of a user (D-24).
CREATE INDEX "organization_memberships_ended_idx" ON "organization_memberships" ("organization_id", "user_id", "ended_at" DESC)
    WHERE "status" = 'ENDED';
