-- Hand-added (B0.4 finding): Prisma does not emit CREATE EXTENSION for a
-- @db.Citext column unless the extension is declared in the schema.
CREATE EXTENSION IF NOT EXISTS "citext";

-- CreateTable
CREATE TABLE "spike_lock_rows" (
    "id" INTEGER NOT NULL,
    "value" INTEGER NOT NULL,

    CONSTRAINT "spike_lock_rows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spike_memberships" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "status" TEXT NOT NULL,
    "role" TEXT NOT NULL,

    CONSTRAINT "spike_memberships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spike_cards" (
    "id" UUID NOT NULL,
    "board_id" UUID NOT NULL,
    "status" TEXT NOT NULL,
    "column_position" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "outcome_change_id" UUID,

    CONSTRAINT "spike_cards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spike_card_changes" (
    "id" UUID NOT NULL,
    "card_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,

    CONSTRAINT "spike_card_changes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spike_invitations" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "workspace_id" UUID,
    "email" CITEXT NOT NULL,
    "role" TEXT NOT NULL,
    "status" TEXT NOT NULL,

    CONSTRAINT "spike_invitations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spike_jobs" (
    "id" UUID NOT NULL,
    "payload" JSONB NOT NULL,

    CONSTRAINT "spike_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "spike_cards_outcome_change_id_key" ON "spike_cards"("outcome_change_id");

-- CreateIndex
CREATE INDEX "spike_card_changes_card_id_idx" ON "spike_card_changes"("card_id");

-- AddForeignKey
ALTER TABLE "spike_cards" ADD CONSTRAINT "spike_cards_outcome_change_id_fkey" FOREIGN KEY ("outcome_change_id") REFERENCES "spike_card_changes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spike_card_changes" ADD CONSTRAINT "spike_card_changes_card_id_fkey" FOREIGN KEY ("card_id") REFERENCES "spike_cards"("id") ON DELETE CASCADE ON UPDATE CASCADE;
