# Micro-Task Plan: Phase B0 — Backend Foundation

## 1. Scope

This plan breaks down [Phase B0](../01-b0-backend-foundation.md) of the [implementation plan](../README.md). Scope is **backend-only**: repository, tooling, local infrastructure, persistence layer, test harness, observability baseline, CI and developer documentation. No business feature and no frontend code.

Task IDs use the `B0.N` form so they are not confused with phase names (B1, B2, …).

Two rules apply to every task below:

- A task that adds or changes a root script or a setup step also updates the Commands section of `AGENTS.md`; that edit is part of its Scope.
- Packages listed under **Approval gate** in a task's Notes need approval before they are added (AGENTS.md gate 1). Listing them lets the user approve the whole list once per task. Only B0.1's ESLint, Prettier and TypeScript are exempt.

## 2. Sequencing Overview

1. Tooling and infrastructure: B0.1 → B0.2 → B0.3.
2. Persistence decision: B0.4 is a spike with a **stop point**. If Prisma fails any required capability, stop and decide the ORM or migration tool before B0.5.
3. Persistence and test foundation: B0.5 → B0.6 → B0.7 → B0.8. The transaction helper and the barrier harness are the two pieces every later phase depends on.
4. Cross-cutting: B0.9 → B0.10 → B0.11 (B0.9 needs only B0.3; B0.11 also needs B0.5).
5. Delivery: B0.12 (CI) → B0.13 (documentation).

## 3. Backend Micro-Tasks

### [B0.1] Workspace and tooling

- **Scope (do exactly this):** Create the pnpm workspace with `apps/api` and `packages/contracts` folders (empty packages with `package.json` and `tsconfig.json`), a shared strict TypeScript base config, ESLint and Prettier config, `.editorconfig`, `.gitignore`, `.nvmrc` pinning the Node LTS version, `packageManager` pinning pnpm, root scripts `lint`, `typecheck`, `format` and `test`, and a pre-commit hook that runs the format check and lint on staged files.
- **Depends on:** none.
- **Do NOT touch:** `docs/`, any NestJS code, any `apps/web` folder (frontend is created in F1).
- **Acceptance criteria:** `pnpm install`, `pnpm lint` and `pnpm typecheck` succeed on the empty workspace; the Node and pnpm versions are pinned in files; `pnpm install` installs the pre-commit hook, which runs the same checks as `pnpm lint` and the format check.
- **Notes:** ESLint, Prettier and TypeScript are expected here (AGENTS.md exception); list them in the task log. **Approval gate:** commit-hook tooling (for example husky and lint-staged) and any ESLint plugin (for example typescript-eslint). Installing the hook changes the local git configuration (`core.hooksPath`); say so in the report. Git is already initialized with the remote `origin`, so this task runs no git write operation.

### [B0.2] Local infrastructure with Docker Compose

- **Scope (do exactly this):** Add `docker-compose.yml` with PostgreSQL (pinned major version, `track_commit_timestamp = on`, `timezone = 'UTC'`, a named volume), MinIO (with a bucket bootstrap container creating the attachments bucket), and Mailpit. Healthchecks on all three. Add `.env.example` with every variable and no secrets.
- **Depends on:** B0.1.
- **Do NOT touch:** application code; Redis (added in B3); Object Lock buckets (added in B5).
- **Acceptance criteria:** `docker compose up -d` brings all services to healthy; `SHOW track_commit_timestamp` returns `on`; the MinIO bucket exists; the Mailpit UI is reachable.
- **Notes:** Keep API, worker and database ports bound to localhost only, mirroring System Design §3 (no public mappings).

### [B0.3] API and worker skeleton with configuration module

- **Scope (do exactly this):** Scaffold NestJS in `apps/api` with two entrypoints, `main.ts` (HTTP) and `worker.ts` (standalone application context, no HTTP listener). Add a configuration module that loads and validates environment variables at startup and exposes the System Design §6.2 values as one typed, versioned object. The §6.2 values are constants in that module, never read from the environment; a test overrides a value only by replacing the configuration provider in the Nest testing module. Enable shutdown hooks in both entrypoints.
- **Depends on:** B0.1, B0.2.
- **Do NOT touch:** database access (B0.5+), logging beyond Nest defaults (B0.10), health endpoints (B0.11).
- **Acceptance criteria:** both processes start and exit cleanly on SIGTERM; startup fails with a clear message when a required variable is missing; a unit test asserts the §6.2 values (for example 10,000,000 bytes, 15-minute context lifetime, 60-second anchor grace) match the design; a test shows that a testing-module override takes effect and that an environment variable cannot change a §6.2 value.
- **Notes:** Configured values live in one file with a comment linking to System Design §6.2; changing one later is a documented design change. **Approval gate:** the NestJS packages (for example `@nestjs/core`, `@nestjs/common`, `@nestjs/platform-express`, `@nestjs/testing`, `reflect-metadata`, `rxjs`), plus `@nestjs/cli` or any other generator if one is used. If configuration validation uses Zod, Zod's approval moves here from B0.9.

### [B0.4] Persistence spike: prove Prisma against the required database features

- **Scope (do exactly this):** In a `spikes/` folder (a throwaway branch needs the user's direct instruction), verify with a scratch schema that Prisma can: (1) run an interactive transaction at READ COMMITTED; (2) execute `SELECT … FOR UPDATE` and `FOR SHARE` through `$queryRaw` inside that transaction and block a second transaction; (3) apply a hand-written SQL migration containing a partial unique index, a `DEFERRABLE INITIALLY DEFERRED` unique constraint, a `CHECK` and a trigger; (4) read `pg_xact_commit_timestamp(xmin)` for a committed row; (5) sample `clock_timestamp()` inside a transaction; (6) configure the interactive transaction timeout; (7) after the hand-written migration, change the Prisma schema and generate the next migration (`prisma migrate dev --create-only`): the generated SQL must not drop or alter the raw objects from (3); (8) apply a deferrable foreign-key cycle with `ON DELETE CASCADE` (the `Card.outcomeChangeId` ↔ `CardChange.cardId` shape, ERD §5.1) and delete both rows in one transaction; (9) run a `REPEATABLE READ, READ ONLY` interactive transaction (board summaries, System Design §4.6); (10) apply a partial unique index over an expression (the `Invitation` index with `COALESCE`, ERD §5.2), a `citext` column and an expression index on a JSON field (`Job ((payload->>'cardId'))`). Record results.
- **Depends on:** B0.2, B0.3.
- **Do NOT touch:** the real schema or migrations folder; the spike code is deleted or kept outside `apps/api/src`.
- **Acceptance criteria:** a short written result per capability (pass/fail with evidence) in `docs/logs/tasks/`. **Stop point:** if any capability fails, do not start B0.5; decide the ORM or migration tool with the user and record it as an ADR.
- **Notes:** D-11 names Prisma a candidate, not a pin. This is the moment to change it cheaply. Capability (7) matters most over time, because every later schema change goes through generated migrations. **Approval gate:** Prisma (`prisma`, `@prisma/client`) for the spike; the same approval covers B0.5 if the spike passes.

### [B0.5] Migration convention, Prisma bootstrap and UUIDv7 utility

- **Scope (do exactly this):** Add Prisma to `apps/api` with the ERD §1.1 naming conventions (`@@map`/`@map` to snake_case). Establish the migration workflow: Prisma-generated migrations plus hand-edited SQL for raw objects, one controlled migration command. Create a single harness table (for example `harness_counters`) used only by B0 tests. Add a UUIDv7 generator and a function that extracts its embedded timestamp.
- **Depends on:** B0.4 passed.
- **Do NOT touch:** any ERD entity (B1 onward).
- **Acceptance criteria:** `pnpm migrate` applies migrations to a clean database; a migration containing raw SQL applies and is reversible by re-creating the database; unit tests for UUIDv7 ordering and time extraction pass.
- **Notes:** Document in the migration folder README which objects must be raw SQL (ERD §5.2), how later generated migrations are kept from touching them (the result of B0.4 capability 7), and the phase-staged schema rule ([README §7](../README.md)). **Approval gate:** a UUIDv7 library, and Prisma if B0.4 did not already cover it.

### [B0.6] Integration test database per Jest worker

- **Scope (do exactly this):** Configure Jest with separate `unit` and `integration` projects. For integration: global setup creates a template database and runs migrations once; each Jest worker clones its own database from the template; teardown drops them. Provide a helper to truncate or reset between tests.
- **Depends on:** B0.5.
- **Do NOT touch:** the transaction helper (B0.7); CI config (B0.12).
- **Acceptance criteria:** running the integration project with several workers in parallel gives each worker an isolated database; a sample test inserting into the harness table does not leak into another worker.
- **Notes:** Real PostgreSQL only. No SQLite, no mocked Prisma for anything that claims a database guarantee (System Design §9.2). **Approval gate:** Jest, its TypeScript transform (for example `ts-jest` or `@swc/jest`) and `supertest`; `pg` only if the harness needs a direct driver.

### [B0.7] Transaction helper with ordered locking

- **Scope (do exactly this):** Implement `runInTransaction` that opens an interactive transaction at READ COMMITTED, exposes `lockRows(level, table, ids, mode)` which sorts IDs and issues `FOR UPDATE`/`FOR SHARE` through raw SQL, rejects a lock request that goes back up the hierarchy (organization → workspace → board → card → entity) or upgrades SHARE to UPDATE at the same level, retries a deadlock abort a bounded number of times and logs each deadlock as an error, and collects post-commit callbacks that run only after COMMIT succeeds. Add named hook points (before lock, after lock, before commit) for the barrier helper.
- **Depends on:** B0.6.
- **Do NOT touch:** business modules; realtime publishing (B3 plugs into the post-commit callbacks).
- **Acceptance criteria:** integration tests prove: isolation level is READ COMMITTED; IDs are locked in sorted order; an upward or upgrade request throws; post-commit callbacks do not run on rollback; a forced deadlock is retried and logged.
- **Notes:** This helper encodes ADR-0002 and System Design §4.8.3. Keep it small; lock rows for specific paths are defined by later phases.

### [B0.8] Barrier helper and interleaving self-test

- **Scope (do exactly this):** Implement a test-only barrier utility: named checkpoints that a transaction reaches and waits at until the test releases them, wired to the B0.7 hook points. Write the self-test: transaction A locks a harness row and pauses before commit; transaction B requests the same row and is proven to be waiting (via `pg_locks` or `pg_stat_activity`); the test releases A, then asserts B's committed result.
- **Depends on:** B0.7.
- **Do NOT touch:** production code paths beyond the already-defined hook points; the barrier must be inert outside tests.
- **Acceptance criteria:** the self-test passes 20 consecutive runs without flakiness; the proof that B is waiting comes from PostgreSQL, not from timing.
- **Notes:** This is the tool every V-xx concurrency test will use. Add a short usage example in the helper's doc comment.

### [B0.9] Contracts package, validation pipe and error envelope

- **Scope (do exactly this):** Set up `packages/contracts` exporting Zod schemas and inferred types. In the API, add a global validation pipe that validates request bodies and params against a route's schema, and a global exception filter that returns one stable error envelope (code, message, details, requestId). Add one example schema and a test route used only in tests.
- **Depends on:** B0.3.
- **Do NOT touch:** real endpoints; ORM records must never be returned directly (System Design §4.3), but no DTO mapping for real entities exists yet.
- **Acceptance criteria:** an invalid payload returns the envelope with HTTP 400 and field details; an unhandled error returns a generic 500 envelope with no stack trace in the body.
- **Notes:** **Approval gate:** Zod, unless B0.3 already added it. The frontend will import these schemas in F1.

### [B0.10] Structured logging, request IDs and redaction

- **Scope (do exactly this):** Replace the default logger with a structured JSON logger. Attach a request ID to every HTTP request (accept a trusted incoming header only from the configured proxy) and include it in logs and error envelopes. Define a redaction list (passwords, tokens, cookies, authorization headers, comment bodies, card titles and descriptions, file contents) applied to every log entry.
- **Depends on:** B0.3, B0.9.
- **Do NOT touch:** metrics or tracing (not in B0).
- **Acceptance criteria:** a test logs an object containing each redacted field and asserts none appears in the output; every HTTP log line carries the request ID.
- **Notes:** System Design §7.4: logs must not become a second content archive. **Approval gate:** the structured logger (for example pino and its NestJS integration).

### [B0.11] Health and readiness endpoints

- **Scope (do exactly this):** Add `GET /health/live` (process up) and `GET /health/ready` (PostgreSQL reachable; S3 reachable). The worker exposes readiness through a file or port usable by a Docker healthcheck. Readiness distinguishes failed dependencies from degraded ones; Redis is added as degraded-only in B3.
- **Depends on:** B0.5, B0.10.
- **Do NOT touch:** Compose healthchecks for PostgreSQL/MinIO (already in B0.2).
- **Acceptance criteria:** with PostgreSQL stopped, `/health/ready` reports not ready while `/health/live` stays up; integration test covers both states.
- **Notes:** Responses contain no internal hostnames or credentials. **Approval gate:** the S3 client used for the readiness check (for example `@aws-sdk/client-s3`); B2 reuses it.

### [B0.12] CI pipeline

- **Scope (do exactly this):** GitHub Actions workflow on push and pull request: install with cache → lint → typecheck → unit tests → integration tests against a PostgreSQL service container configured like Compose (including `track_commit_timestamp`) and MinIO → build the API image for `linux/arm64` and `linux/amd64` with an immutable tag (not pushed yet; the deployment track adds the registry push).
- **Depends on:** B0.8, B0.9, B0.10, B0.11.
- **Do NOT touch:** deployment, registry pushes, secrets beyond test-only values.
- **Acceptance criteria:** the workflow passes on a clean branch; a deliberately failing test makes it fail; the ARM image builds.
- **Notes:** Early ARM builds catch native dependency problems before Argon2 arrives in B1.

### [B0.13] Developer guide and AGENTS.md

- **Scope (do exactly this):** Write `docs/guide.md` (setup, repository layout, commands, configuration, migrations including raw SQL, test types, the barrier helper, logging rules, how to add a module) and update the existing `AGENTS.md`: replace its planned commands with the real ones, and check that its read order, backend-first rule, approval gates (AGENTS.md is their canonical list), testing evidence rules and logs duty still match the repository.
- **Depends on:** B0.12.
- **Do NOT touch:** PRD, System Design, ERD, ADRs.
- **Acceptance criteria:** following `docs/guide.md` from a fresh clone reaches a green `pnpm test`; `AGENTS.md` lists every approval gate explicitly.
- **Notes:** Keep `AGENTS.md` short and enforceable; long explanations belong in the guide.

## 4. Suggested Handoff Points

Write a task handoff entry in `docs/logs/tasks/` at these points before continuing:

- After B0.3 (tooling and infrastructure ready).
- After B0.4 (spike result; mandatory because it is a stop point).
- After B0.8 (persistence and test foundation complete).
- After B0.11 (cross-cutting pieces complete).
- After B0.13 (phase closed; include actual hours spent to recalibrate the next estimates). The next work is DT1 of the [deployment track](../12-dt-deployment-track.md), then B1.
