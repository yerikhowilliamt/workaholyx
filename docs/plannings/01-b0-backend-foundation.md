# Phase B0: Backend Foundation

**Estimate:** 25–40 focused hours (about 1.5–2 weeks at 20 h/week)
**Depends on:** approved PRD v1.2, System Design v1.2, ERD v1.1
**Micro-tasks:** [01-b0-micro-tasks.md](micro-tasks/01-b0-micro-tasks.md)

## 1. Task summary

Create the repository, tooling and test infrastructure that every later phase relies on: a NestJS API and worker built from one codebase, PostgreSQL configured for the design's requirements, migrations that can carry raw SQL, CI, and a test harness that can prove concurrency behavior with real transactions and barriers. No business feature is built here.

Working assumptions:

- One repository with a pnpm workspace. The frontend app is **not** scaffolded in B0 (backend first); the layout leaves room for `apps/web` in F1.
- The worker is the same NestJS codebase started through a second entrypoint, so API and worker share domain code and database contracts (ADR-0001, System Design §3).
- Prisma is used as ORM and migration tool only if the B0 spike confirms it can do what the lock matrix needs (D-11 names it a candidate, not a pin).

## 2. Scope

In scope:

- pnpm workspace, TypeScript, lint, format, commit hooks.
- `apps/api` with two entrypoints: HTTP/Socket.IO process and worker process.
- `packages/contracts` for runtime-validated request/response schemas that the frontend will later import.
- Docker Compose for local development: PostgreSQL (with `track_commit_timestamp = on`), MinIO (S3-compatible), Mailpit (SMTP capture). Redis is added in B3.
- Configuration module holding the System Design §6.2 values in one versioned place; tests may override them only as §4 describes.
- Prisma schema bootstrap, raw SQL migration path, and the transaction helper that enforces READ COMMITTED plus explicit lock acquisition.
- Test harness: unit tests, integration tests against a real PostgreSQL database per test worker, and a barrier utility for forced interleavings.
- Structured logging with request/operation IDs and a redaction list.
- Health and readiness endpoints.
- GitHub Actions: lint → typecheck → unit → integration → build image.
- `docs/guide.md` (developer guide) and the B0.13 update of `AGENTS.md` (agent rules; canonical list of approval gates).

Out of scope: any ERD entity beyond a trivial table used to prove the harness, authentication, S3 usage beyond a connectivity check, Redis, deployment (the [deployment track](12-dt-deployment-track.md) starts after B0).

## 3. Affected areas

Everything is new. Decisions made here are expensive to change later: package layout, ORM, transaction helper, test harness, and the configuration module. Each of them is used by every later phase.

## 4. Approach and decisions

| Decision | Recommendation | Alternative | Why |
| --- | --- | --- | --- |
| ORM and migrations | Prisma for models and generated client; hand-written SQL migrations for partial unique indexes, deferrable constraints, CHECKs, triggers and `citext` (ERD §1.1, §5.2). Locks via `$queryRaw` `SELECT … FOR UPDATE` inside interactive transactions. | Kysely or plain `pg` with a query builder | Prisma is the ERD's naming basis. The spike (micro-task B0.4) must prove interactive transactions at READ COMMITTED, raw row locks, deferrable constraints, access to `pg_xact_commit_timestamp`, and that later generated migrations leave the raw SQL objects untouched. If any fails, stop and decide before B1. |
| Runtime validation | Zod schemas in `packages/contracts`, applied through a NestJS pipe | class-validator DTOs | Same schemas can be imported by the Next.js client in F1, which keeps the integration contract single-sourced. New dependency: needs approval. |
| Test runner | Jest (NestJS default; the roadmap names it) | Vitest | Lower friction with Nest testing utilities. |
| Integration database | One PostgreSQL service (Compose locally, service container in CI); each Jest worker gets its own database cloned from a migrated template | Testcontainers per suite | Fast and has no extra dependency. Real PostgreSQL is mandatory for §9.2 evidence. |
| Barrier utility | Small in-repo helper: named checkpoints that a test releases explicitly, injectable into the transaction helper as hooks | Sleep-based timing | System Design §9.2 rejects sleeps and parallel promises as evidence. |
| UUIDv7 | Generated in the application (ERD §1.1) | Database default | ERD convention; operation IDs also need the embedded time (§4.8.4). |
| Configured values | The §6.2 values are constants in one versioned module, never read from the environment. A test overrides a value only by replacing the configuration provider in the Nest testing module. | One environment variable per value | Later phases need shorter values in tests (the anchor grace for V-16, the upload expiry for V-07) without letting a deployment change a §6.2 value, which is approval gate 4. |

## 5. Risks and unknowns

- **Prisma limits (high impact).** Interactive transactions have a default timeout, and lock statements must be raw SQL. Prisma Migrate may also try to drop or rewrite, in later generated migrations, objects its schema language cannot express; the spike checks this. If the spike shows the transaction helper cannot hold a deterministic lock chain cleanly, switching ORM after B1 would be costly. The spike is therefore the first real task after scaffolding.
- **ARM image compatibility.** The deployment candidate is t4g (ARM). Build a multi-arch or ARM image in CI early so native dependencies (Argon2 later) do not surprise FV.
- **Scope creep.** B0 is tempting to over-build. Anything not listed in scope waits for the phase that needs it.
- **Approval gates in this phase:** the repository layout, and each new dependency, listed in the Notes of the micro-task that adds it: commit-hook tooling (B0.1), NestJS packages (B0.3), Prisma (B0.4, covering B0.5) and a UUIDv7 library (B0.5), Jest with a TypeScript transform and supertest (B0.6), Zod (B0.3 if configuration validation uses it, otherwise B0.9), a structured logger (B0.10) and the S3 client (B0.11).

## 6. Implementation steps

1. **Repository and tooling:** workspace, TypeScript config, lint/format, pinned Node and pnpm versions. Done when `pnpm lint` and `pnpm typecheck` pass on an empty app.
2. **Local infrastructure:** Compose file with PostgreSQL (`track_commit_timestamp = on`, UTC), MinIO and Mailpit. Done when all three report healthy.
3. **API and worker skeleton:** two entrypoints, configuration module, graceful shutdown hooks enabled. Done when both start and stop cleanly.
4. **Persistence spike, then transaction helper:** prove Prisma against the required database features; then write `runInTransaction` (READ COMMITTED, ordered lock acquisition, bounded deadlock retry that logs an error) and the raw migration convention.
5. **Test harness:** per-worker template database, barrier helper, one test that forces two transactions to interleave and asserts committed state.
6. **Observability baseline:** structured logger, request ID, redaction, health and readiness.
7. **CI:** GitHub Actions running the whole chain with a PostgreSQL service, plus ARM image build.
8. **Documentation:** `docs/guide.md` and `AGENTS.md`.

## 7. Testing strategy

- Unit: configuration validation, test-only overrides of §6.2 values, redaction, UUIDv7 time extraction.
- Integration: transaction helper (isolation level is READ COMMITTED; locks taken in the order requested; deadlock retry logged), migration applies raw SQL objects, `pg_xact_commit_timestamp` returns a value for a committed row.
- Harness self-test: a barrier-forced interleaving where the second transaction must wait on a row lock, verified by inspecting committed state.

## 8. Definition of done

- A fresh clone runs `pnpm install`, `docker compose up`, `pnpm test` and passes locally and in CI.
- The persistence spike result is recorded in its handoff in `docs/logs/tasks/`, and as an ADR if the ORM or migration tool changes.
- `docs/guide.md` explains setup, layout, commands, test types and the barrier helper.
- `AGENTS.md` contains the approval gates and the backend-first rule.
- Context log written in `docs/logs/tasks/`.
