# Migrations

Prisma Migrate owns this folder. Every migration is either SQL that `prisma migrate dev --create-only` generated, or that SQL plus a hand-written raw SQL section. The rules below come from ERD [§1.1](../../../../docs/erd.md#11-conventions) and [§5.2](../../../../docs/erd.md#52-unique-and-check-constraints-requiring-raw-sql), from the [B0.4 spike](../../../../docs/logs/tasks/2026-09-25-B0.4-persistence-spike.md) and from the [phase-staged schema rule](../../../../docs/plannings/README.md#7-phase-staged-schema).

## Commands

All commands read `DATABASE_URL`, from the environment or from the repository-root `.env` (a variable that is already set wins). `migrate:create` and `migrate:diff` also use a shadow database named `<database>_shadow` on the same server; `migrate:diff` needs that database to exist.

| Command                                                                 | What it does                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm migrate` (root)                                                   | The one command that changes a database: `prisma migrate deploy` applies pending migrations in order and never generates, resets or prompts.                                                                                                          |
| `pnpm --filter @workaholyx/api migrate:create --name <snake_case_name>` | `prisma migrate dev --create-only`: writes a new migration from the difference between `schema.prisma` and the migrations, without applying it.                                                                                                       |
| `pnpm --filter @workaholyx/api migrate:diff`                            | Drift check: exits non-zero when the migrations and `schema.prisma` differ. CI runs it (B0.12).                                                                                                                                                       |
| `pnpm --filter @workaholyx/api test:integration`                        | Migrates a template database through `pnpm migrate` and clones one database per Jest worker from it; `migrations.int-spec.ts` also applies the migrations to its own new database, checks the raw objects, then re-creates it and applies them again. |

There are no down migrations. Locally, a migration is reversed by re-creating the database and running `pnpm migrate` again. Never use `prisma migrate reset` or `migrate dev` without `--create-only` against a database you care about (AGENTS.md gate 6).

## Adding a migration

1. Change `schema.prisma`. Models are PascalCase singular with `@@map("snake_case_plural")`; every field whose name is not already snake_case gets `@map("snake_case")`; enums get `@@map` and UPPER_SNAKE_CASE values. IDs are `String @id @db.Uuid` with no database default: the application generates them with `uuidv7()` (`src/database/uuidv7.ts`).
2. Set `onDelete` **and** `onUpdate` on every relation to what ERD §5.1 says. Prisma's default is `ON UPDATE CASCADE`, which the ERD does not specify.
3. Run `migrate:create`, then **read the generated SQL before applying it.** Any `DROP` or `ALTER … DROP` of an object this folder created by hand is a defect: fix the schema (see below). Do not delete the statement from the SQL; the next generated migration would emit it again.
4. Add the raw SQL section to the same migration, after the generated SQL, under a comment `-- Raw SQL (hand-written …)`. Name every raw object explicitly.
5. Run `pnpm migrate`, `migrate:diff` (with the shadow database) and `test:integration`.

**Committed migrations are never edited.** A change to an object arrives in a new migration.

## Objects that must be raw SQL

Prisma's schema language cannot express these. They live only in the raw SQL sections (ERD §1.1 "Raw SQL" and §5.2):

- partial UNIQUE indexes, for example `OrganizationMembership (organizationId, userId) WHERE status <> 'ENDED'`, and the partial UNIQUEs on `WorkspaceMembership`, `DisputeCase` and `CardDeletionRequest`;
- expression indexes, for example the `Invitation` partial UNIQUE over `COALESCE(workspace_id, <nil uuid>)` and `Job ((payload->>'cardId'))`;
- `DEFERRABLE INITIALLY DEFERRED` constraints: `Card (boardId, status, columnPosition)` and the card-subtree foreign keys (ERD §5.1);
- `CHECK` constraints: nonblank text (`btrim(col) <> ''`), maximum lengths, paired lifecycle fields, `num_nonnulls` exclusivity, and the others listed per entity in ERD §2;
- triggers: `Workspace.reviewRequired` frozen once `firstCardCreatedAt` is set (and the marker itself kept), and membership `role` changing only from `MEMBER` to `OWNER`;
- the `citext` extension. Prisma does not emit `CREATE EXTENSION` for `@db.Citext`, so the first migration that uses a `citext` column (B1) starts with `CREATE EXTENSION IF NOT EXISTS "citext";`.

## Keeping generated migrations away from raw objects (B0.4 capability 7)

The spike proved that later generated migrations leave partial and expression indexes, CHECKs, triggers and altered FK deferrability alone, because Prisma does not model them. It found one exception ([ERR-004](../../../../docs/logs/errors/ERR-004-prisma-migrate-drops-deferrable-unique.md)): a raw object Prisma _can_ partly express, but that is missing from the schema, is dropped by the next generated migration. For the deferrable `Card` UNIQUE, the naive schema produced `DROP INDEX "…_key"`.

The convention that makes capability 7 pass:

1. **Declare every raw object that Prisma can partly express** in `schema.prisma`, with `map:` set to its raw name: a plain UNIQUE as `@@unique([...], map: "<name>")`, an index as `@@index([...], map: "<name>")`, a foreign key as a relation with `map: "<name>"`. The raw section then changes only what Prisma cannot say, for example re-creating the UNIQUE as `DEFERRABLE INITIALLY DEFERRED` or altering an FK to `DEFERRABLE`.
2. **Do not declare** what Prisma cannot express at all (partial or expression indexes, CHECKs, triggers). Prisma never sees them, so it never drops them.
3. **Review every generated migration for `DROP`** before applying it (step 3 above).
4. **CI runs the drift check** (`migrate:diff`). It fails when a raw object has no matching declaration, or when the schema and the migrations disagree.

## Phase-staged schema

Each phase creates only the ERD objects it uses, exactly as the ERD specifies them ([plannings README §7](../../../../docs/plannings/README.md#7-phase-staged-schema)):

- A column, FK or CHECK that references a table from a later phase is added by that phase's migration, for example `CardChange.decisionId` in B4.
- An enum is created with all of its ERD values in the first phase that uses it.
- Anything the ERD does not specify, or that differs from it, needs approval first (AGENTS.md gate 2).

## Current migrations

| Migration                          | Contents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `20260925073705_harness_counters`  | `harness_counters`, a B0 test-harness table (B0.5 Scope, not an ERD entity). Raw: `CHECK harness_counters_name_nonblank`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `20261002154728_identity_schema`   | ERD §2.1 identity (B1.1): enum `auth_token_purpose`; `users`, `password_credentials`, `google_identities`, `auth_tokens`, `sessions`; FKs `ON DELETE RESTRICT`. Raw: `CREATE EXTENSION citext` (first statement), `CHECK users_name_nonblank`, `users_name_length`.                                                                                                                                                                                                                                                                                                                                                                                   |
| `20261002154936_jobs`              | ERD §2.7 jobs (B1.2): enums `job_type`, `job_status` (all values); `jobs` with UNIQUE `idempotency_key`. Raw: partial index `jobs_run_after_due_idx` (Q-14; the claim query repeats its predicate) and expression index `jobs_payload_card_id_idx` (Q-15).                                                                                                                                                                                                                                                                                                                                                                                            |
| `20261004121156_governance_schema` | ERD §2.2 governance (B1.14): enums `role`, `membership_status`, `membership_end_reason`, `membership_event_type`, `invitation_status`, `workspace_status`, `card_status` (all values); the seven governance tables; UNIQUE `(id, organization_id, user_id)` and `(id, organization_id)` with the composite FKs; FK indexes; every FK `ON DELETE RESTRICT`. Raw: partial UNIQUEs on current episodes and on pending invitations (`COALESCE(workspace_id, nil uuid)`), the §2.2 CHECKs, triggers `workspaces_review_required_locked` (also keeps `first_card_created_at` once set) and `*_role_promotion_only`, partial indexes Q-01, Q-02, Q-16, Q-18. |
