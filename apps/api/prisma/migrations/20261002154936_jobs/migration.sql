-- CreateEnum
CREATE TYPE "job_type" AS ENUM ('SEND_EMAIL', 'VERIFY_CHANGE_ANCHOR', 'FINALIZE_CHANGE_WINDOW', 'CLEAN_RETAINED_FILE', 'CLEAN_UPLOAD_ATTEMPT', 'PURGE_CARD', 'RELEASE_HANDLER', 'CHECK_DELETION_JOURNAL');

-- CreateEnum
CREATE TYPE "job_status" AS ENUM ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED_RETRYABLE', 'DEAD');

-- CreateTable
CREATE TABLE "jobs" (
    "id" UUID NOT NULL,
    "type" "job_type" NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "job_status" NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "run_after" TIMESTAMPTZ NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL,
    "lease_owner" TEXT,
    "lease_generation" BIGINT NOT NULL DEFAULT 0,
    "lease_expires_at" TIMESTAMPTZ,
    "last_error" TEXT,
    "completed_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "jobs_idempotency_key_key" ON "jobs"("idempotency_key");

-- Raw SQL (hand-written; Prisma cannot express partial or expression indexes). See ../README.md.
-- Q-14 (ERD §5.4), job claim. The claim query's WHERE must repeat this predicate
-- for the planner to use the index.
CREATE INDEX "jobs_run_after_due_idx" ON "jobs" ("run_after")
    WHERE "status" IN ('PENDING', 'FAILED_RETRYABLE');

-- Q-15 (ERD §5.4), purge and retention cleanup of a card's jobs (readers arrive in B5).
CREATE INDEX "jobs_payload_card_id_idx" ON "jobs" (("payload" ->> 'cardId'));
