# Task Handoffs

One handoff entry per finished task (or handoff group) and one per phase close, written with the `tasks-writer` skill. Their purpose is to let the next agent session continue without re-reading the codebase or earlier conversations.

## Current status

Update this block every time an entry is added. It is the first thing the next agent reads.

| Item | Value |
| --- | --- |
| Current phase | B0 — Foundation ([plan](../../plannings/b0-foundation.md); roadmap rewritten 2026-10-05, see [plannings README](../../plannings/README.md)) |
| Last finished task | B0.12 — UUIDv7 utility ([handoff](2026-10-05-B0.12-uuidv7-utility.md)) |
| Next task | B0.13 — Integration test databases ([micro-tasks](../../plannings/micro-tasks/b0-micro-tasks.md)), after the user reviews B0.12 |
| Blocked on | User review of B0.12; still open: keep or delete the B0.9 spike folder (B0.10 handoff section 5), Prisma `cause` on startup failure (B0.11 handoff section 5) |
| Last updated | 2026-10-05 |

## Closed phases

One row per phase-close entry, newest first. Rows here are never removed by rotation, so a phase's result and actual hours survive after its entry file is deleted.

| Phase | Closed on | Status | Actual hours | Summary |
| --- | --- | --- | --- | --- |
| | | | | *No phase closed yet.* |

## Index (newest first)

Add every new entry as the **first row** below the header. Do not reorder older rows.

**Rotation.** This folder holds at most 11 files: this README and 10 entries (agreed with the user on 2026-10-05). When 10 entries exist, delete the oldest entry file (the bottom row) and its row before adding the new one. If that entry is a phase close, its row is already in **Closed phases** (step 4 below). Deleted entries remain readable in git history only if they were committed.

| Date | Task | Entry | Status | Summary |
| --- | --- | --- | --- | --- |
| 2026-10-05 | B0.12 | [2026-10-05-B0.12-uuidv7-utility.md](2026-10-05-B0.12-uuidv7-utility.md) | Done | In-repo RFC 9562 UUIDv7 (`common/ids/uuidv7.ts`, no package): 12-bit counter in `rand_a` keeps IDs from one process strictly ordered within a millisecond and when the clock moves backwards, 62 random bits in `rand_b`; `uuidv7Timestamp` rejects anything but lowercase canonical v7; 26 unit tests, cross-checked with PostgreSQL 18 `uuid_extract_timestamp` |
| 2026-10-05 | B0.11 | [2026-10-05-B0.11-database-module.md](2026-10-05-B0.11-database-module.md) | Done | Global `DatabaseModule` with `PrismaService` (`PrismaPg`, URL from `AppConfig`) imported by API and worker; init runs `SELECT 1` because `$connect()` opens no connection; unreachable database exits 1 with `Cannot connect to the database: <reason>`; Prisma client moved to `apps/api/src/generated/prisma` so the build can run it; 10 files in two batches |
| 2026-10-05 | B0.10 | [2026-10-05-B0.10-prisma-schema-and-migration-convention.md](2026-10-05-B0.10-prisma-schema-and-migration-convention.md) | Done | `apps/api/prisma/schema.prisma` with the `harness_counters` table only; migration `20261005082230_harness` = Prisma DDL + raw `CHECK`; `migrate` script (`prisma migrate deploy`, `prisma.config.ts` loads root `.env`); migrations README with the raw SQL rules from B0.9; spike kept, `postinstall` generates both clients |
| 2026-10-05 | B0.9 | [2026-10-05-B0.9-prisma-spike.md](2026-10-05-B0.9-prisma-spike.md) | Done | Prisma 7.10.0 + `@prisma/adapter-pg` pass all 10 capabilities on real PostgreSQL (23 tests, scratch databases dropped); generated migrations leave raw objects alone if every unique, FK and column type stays declared in the schema; deferrability is invisible to Prisma; the transaction timeout does not cancel a running statement; ERR-001 |
| 2026-10-05 | B0.8 | [2026-10-05-B0.8-worker-entrypoint.md](2026-10-05-B0.8-worker-entrypoint.md) | Done | `worker.ts`: NestJS application context with `ConfigModule`, no HTTP adapter or listener (tested), idle timer until B2's job runner, SIGTERM exit 0; `start:worker` loads root `.env`; no new packages |
| 2026-10-05 | B0.7 | [2026-10-05-B0.7-configuration-module.md](2026-10-05-B0.7-configuration-module.md) | Done | §6.2 values as deep-frozen typed constants; Zod env validation (`PORT` default 3000, `DATABASE_URL` required) in a global `AppConfig` provider; startup exits 1 naming the variable; provider override changes values, env vars cannot; zod 4.6.5; `start` loads root `.env` |
| 2026-10-05 | B0.6 | [2026-10-05-B0.6-api-skeleton-and-unit-test-runner.md](2026-10-05-B0.6-api-skeleton-and-unit-test-runner.md) | Done | `apps/api` on NestJS 12.1.2 (ESM-only, loaded from CommonJS via `require(esm)`), shutdown hooks exit 0 on SIGTERM; Jest 30.5.2 + ts-jest 29.4.14 `unit` project run with `--experimental-vm-modules`; root `pnpm test`; `allowBuilds` denies two Jest install scripts |
| 2026-10-05 | B0.5 | [2026-10-05-B0.5-local-infrastructure.md](2026-10-05-B0.5-local-infrastructure.md) | Done | Compose stack: PostgreSQL 18.6 (`track_commit_timestamp=on`, UTC, port 55432), MinIO (Chainguard image pinned by digest) with private `workaholyx-attachments` bucket, Mailpit; all healthy, localhost-only ports; `.env.example` with fake values |
| 2026-10-05 | B0.4 | [2026-10-05-B0.4-pre-commit-hook.md](2026-10-05-B0.4-pre-commit-hook.md) | Done | husky pre-commit hook installed by `prepare` (`core.hooksPath=.husky/_`), lint-staged runs `prettier --check` and ESLint on staged files; husky 9.1.7, lint-staged 17.6.0 |
| 2026-10-05 | B0.3 | [2026-10-05-B0.3-lint-and-format.md](2026-10-05-B0.3-lint-and-format.md) | Done | Root ESLint (strict type-aware) and Prettier configs, `lint`/`format`/`format:check` scripts; ESLint 10.12.0, @eslint/js 10.0.1, typescript-eslint 8.71.0, Prettier 3.9.9 |

*Status values:* `Done` (acceptance criteria verified), `Partial` (some criteria unverified; the entry says which), `Blocked` (needs a decision; the entry says which), `Phase closed` (gate passed), `Gate failed`.

## Writing an entry

**File name:** `YYYY-MM-DD-<task-id>-<short-slug>.md`

- A single task: `2026-09-25-B0.1-workspace-tooling.md`
- A phase close: `2026-10-08-B0-phase-close.md`

**Steps:**

1. If 10 entries already exist, apply the rotation above.
2. Write the entry file using the structure below.
3. Add its row at the **top** of the index.
4. For a phase close, also add a row at the top of **Closed phases**.
5. Update the **Current status** block.
6. If the task created error or tech-debt entries, list their IDs in section 8 of the handoff.

**Rules:**

- "Done" means verified by tests or an explicit check, not "code written". Say "implemented, not tested" when that is the truth.
- Record the *why* of decisions that the diff does not show.
- Scope the entry to its task. Link to plans and design documents instead of restating them.
- Include actual hours spent when known; phase-close entries must include them, because the plan is re-estimated from them.
- Paste real failing test output in short form when something is not done; never describe a failure as a success.
- Never name or link the local agent instruction files (they are git-ignored and not in the repository). Refer to their content as "the agent rules" or state the rule itself, for example "needs the project owner's approval".

## Entry structure (mirrors `tasks-writer`)

```markdown
# Task Handoff: <Task ID> — <Task Name>

**Date:** YYYY-MM-DD
**Phase:** <phase> · **Micro-task plan:** <link>
**Status:** Done | Partial | Blocked
**Actual hours:** <number, if known>

## 1. Task Summary
One paragraph: what the task set out to do and why (link the micro-task entry).

## 2. Current State
What is done and verified, concretely. Mark anything "implemented, not tested".

## 3. Decisions Made This Session
- **Decision:**
- **Why:**
- **Alternatives considered (if any):**

## 4. Not Done Yet
Deferred or incomplete items, marked "intentionally deferred" or "blocked, needs input".

## 5. Blockers / Open Questions
Decisions or external input needed before continuing.

## 6. Next Steps
Ordered, concrete actions for the next session (usually the next micro-task ID).

## 7. Acceptance Criteria
Each criterion of the micro-task with pass/fail and the evidence (test name, command, output).

## 8. Relevant Files & References
Files touched; links to plans, PRD/System Design/ERD sections, ADRs; error (ERR-NNN) and tech-debt (TD-NNN) entries created.
```

For a **phase close**, sections 2 and 7 hold the gate results from the phase plan's definition of done and the verification entries (V-xx), and section 6 holds the re-estimate for the next phase.
