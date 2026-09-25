-- AlterTable
ALTER TABLE "spike_cards" ADD COLUMN     "description" TEXT;

-- AlterTable
ALTER TABLE "spike_invitations" ADD COLUMN     "expires_at" TIMESTAMPTZ(6);

-- AlterTable
ALTER TABLE "spike_jobs" ADD COLUMN     "run_after" TIMESTAMPTZ(6);

-- AlterTable
ALTER TABLE "spike_memberships" ADD COLUMN     "note" TEXT;

-- CreateIndex
CREATE INDEX "spike_jobs_run_after_idx" ON "spike_jobs"("run_after");
