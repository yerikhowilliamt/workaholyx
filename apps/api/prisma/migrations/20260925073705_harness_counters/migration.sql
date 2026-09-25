-- CreateTable
CREATE TABLE "harness_counters" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "value" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "harness_counters_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "harness_counters_name_key" ON "harness_counters"("name");

-- Raw SQL (hand-written; Prisma cannot express CHECK constraints). See ../README.md.
ALTER TABLE "harness_counters"
    ADD CONSTRAINT "harness_counters_name_nonblank" CHECK (btrim("name") <> '');
