# AGENTS.md — Workaholyx

Workaholyx is a real-time Kanban app: a NestJS API and worker on PostgreSQL, built backend first, then a Next.js frontend. Approved design documents and plans live under `docs/`. Project progress is recorded in one place only: the **Current status** block of `docs/logs/tasks/README.md`.

## Read order (before starting a task)

1. `docs/logs/tasks/README.md` → **Current status** block + top index row → that one entry file. Older entries only if pointed to.
2. `docs/plannings/README.md` → delivery rule (§1) and gate rules (§4).
3. The phase plan + the specific task entries in the micro-task plan.
4. `docs/logs/tech-debts/README.md` → open items in the module you will touch.
5. Only the PRD / System Design / ERD / ADR sections a task references — never the whole documents.
6. `docs/guide.md` for setup, layout, commands and conventions.

For a question or a request outside the plan, read only what it needs. Task prompt templates: `docs/plannings/agent-prompt-template.md`.

## Precedence

When instructions conflict: (1) the user's explicit instruction in the current session; (2) the approved documents; (3) this file; (4) the phase plan and task entry; (5) logs, which are informational only. A user instruction that contradicts an approved document is applied as a documented revision. A conflict between two approved documents, or any conflict this order does not settle: stop and ask.

## Hard rules

- **Backend first.** No frontend code (`apps/web`, UI) until the Backend Gate (`docs/plannings/07-bg-backend-gate.md`) has passed, meaning its phase-close entry in `docs/logs/tasks/` has status `Phase closed`.
- **Approved documents are frozen.** PRD, System Design, ERD and ADRs are approved. Never change a business rule, schema element, or configured value to make code easier. If the design seems impossible or contradictory, stop and explain. A change is a **documented revision**: propose it, apply it only after approval, bump the document's version and date, and add a change note in the document's existing style. For an ADR, write a new ADR; marking the old one "Superseded by ADR-NNNN" is the only edit allowed to it.
- **Nothing unspecified is enabled** (PRD §8.1). Never enable a user-facing action or permission that the PRD or System Design does not specify. Report any security setting the design leaves open (for example CORS, cookie flags, rate limits) and the value you chose.
- **Do exactly the task's Scope.** Never touch what a task lists under "Do NOT touch". Out-of-scope problems go in the report, not into the diff.
  - Incidental edits the in-scope change needs (lockfile, workspace or tsconfig references, `.env.example` for a variable the task adds) are allowed outside "Do NOT touch" paths; list them in the report. Any other file outside Scope: stop and ask.
  - `docs/logs/**` is always writable for the logs duty; a task's "Do NOT touch: `docs/`" means the design and plan documents.
  - `docs/plannings/**` and `docs/design.md` change only when the task is to write or revise them.
  - For a request outside the micro-task plan, the user's message is the Scope; restate it in your plan.
- **No git write operations** unless the user directly tells you to in the current session: `init`, `add`, `commit`, `push`, opening a pull request, creating or switching branches, and anything destructive (see gate 6). Read-only commands (`status`, `diff`, `log`, `show`) are allowed. A git step in a task's Scope (for example a commit) also waits for that direct instruction; approval of a plan or "proceed" does not count.
- **No real secrets.** Never write a real secret into any file (code, `.env*`, Compose, CI) or into a report; values you create for development and tests must be obviously fake. Redact pasted test output the same way as logs.

## Approval gates — STOP and ask before

This is the canonical list; `docs/plannings/README.md` §5 and the prompt templates point here. Phase plans may name further gate items (for example B0's repository layout); those need approval too.

1. Adding, removing or upgrading any package in any `package.json` (dependencies or devDependencies), including through generators such as `pnpm dlx` or `npx`. Exception: packages a task's Notes mark as expected (B0.1: ESLint, Prettier, TypeScript). Ask with the exact package list; peer dependencies of an approved package are covered. Record every added package and its version in the handoff.
2. Any schema object (table, column, type, constraint, index, trigger, function) that the ERD does not specify or that differs from it, unless the task's Scope names it (for example B0.5's harness table). This includes index changes from Backend Gate query plans, and editing a migration that has already been committed (add a new migration instead).
3. Creating, changing or deleting any cloud or external resource (AWS, GitHub repository settings or secrets, DNS, email provider), paid or not, or spending credit.
4. Changing a configured value in System Design §6.2.
5. Running any command against a deployed environment (its data, the deletion/security journals, backups), including steps of a documented protocol such as the System Design §5.4.4 restore. Implementing the protocol and testing it locally is allowed.
6. Any destructive or irreversible operation the task does not call for: deleting files or folders you did not create in this session; running a generator that overwrites existing files; `git reset --hard`, `git clean`, `git checkout -- .`, `git stash drop`, force push, branch deletion or history rewrite; removing Docker volumes; dropping a database other than the test harness's own; `prisma migrate reset`.
7. After the Backend Gate: a change to the v1 API contract (endpoints, `packages/contracts` schemas, error codes, socket events) that the task's Scope does not name. A non-additive change is also a documented revision.

**What counts as approval:** an explicit user message in the current session that names the item, or that approves a plan listing the item as an approval-gate item. Silence is never approval; neither is a "proceed" or "lanjutkan" given before the item was presented, nor approval of a plan that did not list it. Record each approval (item, scope, date) in section 3 of the handoff; a recorded approval carries over to later sessions for that item only.

**Allowed without asking,** within the task's Scope: creating and editing files, the incidental edits above, running lint, typecheck and tests, formatting files in Scope, `docker compose up` and `down` (without removing volumes), creating and dropping the test harness's own databases, writing `docs/logs/**`, and read-only git commands. Git write operations need a direct instruction (see Hard rules).

**Stop points.** At a task-declared stop point (e.g. B0.4), always stop and report. If a check there fails, do not start the next task until the user decides.

## When something fails or is unclear

- A failure caused by this task: fix it within Scope.
- A pre-existing or flaky failure: do not fix it outside Scope. Report it with its output, set the task status to `Blocked`, and do not start the next task, unless the user has already accepted it as recorded tech debt.
- A missing tool or broken environment (pnpm, Docker, network): stop and report. Do not install global tools or switch package managers.
- An ambiguity that affects a business rule, schema, API shape or security behavior: stop and ask. Record any other judgment call in section 3 of the handoff.

## Testing evidence rules (System Design §9.2)

- Database guarantees: **real PostgreSQL** integration tests (start the Compose services first). No SQLite, no mocked transactions/ORM for anything claiming a database guarantee.
- Concurrency/interleavings: **explicit barriers** or controlled dependencies; prove waiting via PostgreSQL (`pg_locks`/`pg_stat_activity`) and inspect committed state. Two parallel promises, arbitrary sleeps, mocked transactions, or a 2xx HTTP response do **not** count.
- External effects (S3, email): **fault injection**. User-visible recovery: real browser tests.
- Never weaken, skip, or retry-to-pass a failing test. Flaky test = defect. Change an existing test's expected result only when a design document says it is wrong (cite the section), never to match observed behavior.
- A validation step that does not apply yet (no tests exist, documentation-only task) is reported as N/A with the reason, not made to pass artificially.

## Logs duty

- Handoff → `docs/logs/tasks/` (`YYYY-MM-DD-<task-id>-<slug>.md`), one per micro-task session (covering the task, or the group of tasks up to a handoff point in the micro-task plan) and one per phase close. Add its index row at the **top** and update the **Current status** block.
- Non-trivial diagnosed error → `docs/logs/errors/ERR-NNN-<slug>.md`, indexed newest-first.
- Tech debt → `docs/logs/tech-debts/TD-NNN-<slug>.md`, indexed newest-first, only for a shortcut the user has accepted: propose it in the report and write the entry after acceptance; never accept one yourself. A shortcut on a §9.2 evidence type or a V-xx entry needs approval before it is taken.
- Logs are in **English**, link instead of restating, and never contain secrets, tokens, cookies, connection strings, comment/card contents, or file contents — even from test output.
- "Done" means verified by tests or an explicit check, not "code written".
- Follow each folder's `README.md` structure (or the matching skill: `tasks-writer`, `error-writer`, `tech-debt-writer`). If a README and a skill differ, the README wins.

## Workflow

1. Reply with a short plan (files, tests, and every approval-gate item, with the exact package list where relevant). Then wait for the user's OK, unless the prompt explicitly says not to wait. Not waiting never covers an approval-gate item.
2. Implement → `lint` → `typecheck` → relevant tests → full suite for regressions.
3. Check each acceptance criterion one by one; confirm every changed file is in Scope or an allowed incidental edit; write the logs above.
4. **No git write operations (add, commit, push, pull request, branch create/switch, anything destructive) unless the user directly tells you to.** At a handoff point, say in the report whether the work is ready to commit and propose a commit message.
5. Report back in **Indonesian**: status, acceptance criteria pass/fail with evidence, files changed, real test output (paste failures; never call a failure a success), out-of-scope observations, ERR/TD IDs created and shortcuts proposed as tech debt, approvals needed, next task.

## Commands

The root `package.json` scripts and `docker-compose.yml` are the source of truth; check them before running anything. Node and pnpm are pinned (`.nvmrc`, `packageManager`).

- `pnpm install`: installs dependencies and the pre-commit hook (husky sets `core.hooksPath`; the hook runs lint-staged: Prettier check and ESLint on staged files). It does not generate the Prisma client: on a fresh clone run `pnpm --filter @workaholyx/api prisma:generate` before `pnpm lint` or `pnpm typecheck` (ERR-014; `pnpm test` builds it itself). `docs/guide.md` has the full fresh-clone sequence.
- `pnpm lint` (ESLint), `pnpm typecheck` (builds `packages/contracts`, then `tsc -p apps/api --noEmit`; a `--build --noEmit` over both fails with TS6310 because the API references contracts), `pnpm format` (Prettier write), `pnpm format:check` (Prettier check), `pnpm test` (each workspace package's `test` script).
- `pnpm --filter @workaholyx/api build`, then `pnpm --filter @workaholyx/api start` (HTTP API) or `start:worker` (worker, no HTTP listener). Both read the root `.env` if present and fail at startup when `DATABASE_URL`, `S3_BUCKET_ATTACHMENTS`, the token key set (`AUTH_TOKEN_KEYS` with a key for `AUTH_TOKEN_CURRENT_KEY_VERSION`), `APP_BASE_URL`, `ALLOWED_ORIGINS`, `GOOGLE_CLIENT_ID` or the SMTP settings (`SMTP_HOST`, `SMTP_PORT`, `MAIL_FROM`) are missing; copy `.env.example` to `.env` to run them (it also holds the MinIO endpoint and keys for the readiness check, and fake token keys). An existing `.env` needs the B1.4 variables, `ALLOWED_ORIGINS` (B1.9) and `GOOGLE_CLIENT_ID` (B1.12) added from `.env.example`. The API's `test` script builds first, because the process tests spawn `dist/`. `build` first builds `@workaholyx/contracts` (the API imports its `dist/`), then runs `prisma generate` (the client is written to the git-ignored `apps/api/src/generated/`).
- Health (B0.11): the API serves `GET /health/live` (process up) and `GET /health/ready` (200 `ready` or `degraded`, 503 `not_ready`; PostgreSQL is required, S3 is degraded-only). The worker has no listener: it rewrites `WORKER_READINESS_FILE` every 15 seconds, and `node apps/api/dist/worker-healthcheck.js` (exit 0 or 1) is the container healthcheck command. The healthcheck reads only its own process environment, not `.env`: a container injects the same variables into both processes, but in a local shell run `node --env-file-if-exists=../../.env dist/worker-healthcheck.js` from `apps/api` when `WORKER_READINESS_FILE` is set only in `.env`, or it looks at the default path. The integration tests for these need Compose PostgreSQL and MinIO, and put a TCP proxy in front of them to simulate a stop.
- `pnpm migrate`: the one command that changes a database schema (`prisma migrate deploy`, reading `DATABASE_URL` from the environment or the root `.env`). New migrations: `pnpm --filter @workaholyx/api migrate:create --name <name>`; drift check: `migrate:diff` (needs the `<database>_shadow` database). Conventions and the raw SQL rules: `apps/api/prisma/migrations/README.md`; read it before any schema change.
- `pnpm --filter @workaholyx/api test:integration`: the Jest `integration` project, real-PostgreSQL tests (`*.int-spec.ts`; start Compose first, needs `DATABASE_URL`). Each run gets its own prefix `<database>_it_<run>_`: global setup migrates `<prefix>template` and clones one `<prefix>w<N>` per Jest worker (3 workers), and teardown drops the run's databases. Runs at the same time do not collide, and setup drops the databases of aborted runs. Tests connect through `createWorkerClient()` (`apps/api/src/testing/integration/database.ts`); every test starts on an empty database (`resetDatabase()` runs before each test through `setupFilesAfterEnv`). The harness creates and drops only `<database>_it_*` databases; `migrations.int-spec.ts` uses its own `<prefix>migrate`. `pnpm test` runs the `unit` project and needs no database.

- `docker compose up -d`: PostgreSQL 18 (`track_commit_timestamp=on`, `timezone=UTC`), MinIO plus a one-shot `minio-init` that creates the attachments bucket, and Mailpit, all on `127.0.0.1` ports. Defaults match `.env.example`; copy it to `.env` only to override (for example `POSTGRES_PORT` when 5432 is taken). Check health with `docker compose ps`; `--wait` exits 1 because `minio-init` exits by design. `docker compose down` keeps data; never add `-v` without approval (gate 6).
- CI and the API image (B0.12): `.github/workflows/ci.yml` runs on push and pull request: install → `pnpm --filter @workaholyx/api prisma:generate` (lint and typecheck need the git-ignored Prisma client on a fresh clone) → lint → `format:check` → typecheck → unit → Compose PostgreSQL, MinIO and Mailpit (`up -d --wait postgres minio mailpit`, then `run --rm minio-init`; the SMTP integration test needs Mailpit) → integration → `migrate:diff` (creates `<database>_shadow` first), then, after an amd64 image-contents check and smoke test, builds `apps/api/Dockerfile` for `linux/amd64` and `linux/arm64` with the tag `workaholyx-api:sha-<commit>`, not pushed. Build it locally from the repository root: `docker build -f apps/api/Dockerfile -t workaholyx-api:local .`. The image holds production dependencies only (`--no-optional`), runs as non-root, has no `.env` and no Prisma CLI, so it cannot run `pnpm migrate`; `API_HOST` defaults to `127.0.0.1`, so a container that publishes a port sets `API_HOST=0.0.0.0`.

A task that adds or changes a root script or a setup step updates this section.
