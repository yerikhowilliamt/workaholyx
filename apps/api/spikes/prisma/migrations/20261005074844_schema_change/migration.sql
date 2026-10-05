/*
  Warnings:

  - You are about to alter the column `kind` on the `spike_card_changes` table. The data in that column could be lost. The data in that column will be cast from `Text` to `VarChar(50)`.

*/
-- AlterTable
ALTER TABLE "spike_card_changes" ALTER COLUMN "kind" SET DATA TYPE VARCHAR(50);

-- AlterTable
ALTER TABLE "spike_cards" ADD COLUMN     "title" TEXT;

-- AlterTable
ALTER TABLE "spike_invitations" ADD COLUMN     "expires_at" TIMESTAMPTZ;

-- AlterTable
ALTER TABLE "spike_memberships" ADD COLUMN     "role" "spike_role" NOT NULL DEFAULT 'MEMBER';

-- AlterTable
ALTER TABLE "spike_workspaces" ADD COLUMN     "archived_at" TIMESTAMPTZ;

-- CreateTable
CREATE TABLE "spike_comments" (
    "id" UUID NOT NULL,
    "card_id" UUID NOT NULL,
    "body" TEXT NOT NULL,

    CONSTRAINT "spike_comments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "spike_comments_card_id_idx" ON "spike_comments"("card_id");

-- CreateIndex
CREATE INDEX "spike_cards_board_id_status_idx" ON "spike_cards"("board_id", "status");

-- CreateIndex
CREATE INDEX "spike_invitations_organization_id_idx" ON "spike_invitations"("organization_id");

-- AddForeignKey
ALTER TABLE "spike_comments" ADD CONSTRAINT "spike_comments_card_id_fkey" FOREIGN KEY ("card_id") REFERENCES "spike_cards"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
