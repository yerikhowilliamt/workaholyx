# AGENTS.md — Workaholyx

Workaholyx is a real-time Kanban app: a NestJS API and worker on PostgreSQL, built backend first, then a Next.js frontend. Approved design documents and plans live under `docs/`. Project progress is recorded in one place only: the **Current status** block of `docs/logs/tasks/README.md`.

## Read order (before starting a task)

1. `docs/logs/tasks/README.md` → **Current status** block + top index row → that one entry file. Older entries only if pointed to.
2. `docs/plannings/README.md` → delivery rule (§1), how a phase is built (§3) and gate rules (§5).
3. The current phase's plan (`docs/plannings/<phase>-<slug>.md`) → the specific micro-task entry in `docs/plannings/micro-tasks/<phase>-micro-tasks.md`.
4. `docs/logs/tech-debts/README.md` → open items in the module you will touch.
5. Only the PRD / System Design / ERD / ADR sections a task references — never the whole documents.
6. `docs/guide.md` for setup and conventions, once B0.25 has written it.

For a question or a request outside the plan, read only what it needs. Prompt templates for starting and reviewing tasks: `docs/plannings/prompt-template.md`; plan and report formats: `docs/plannings/templates/plan-and-report-format.md`.

## Precedence

When instructions conflict: (1) the user's explicit instruction in the current session; (2) the approved documents; (3) this file; (4) the phase plan and task entry; (5) logs, which are informational only. A user instruction that contradicts an approved document is applied as a documented revision. A conflict between two approved documents, or any conflict this order does not settle: stop and ask.

## Hard rules

- **Backend first.** No frontend code (`apps/web`, UI) until the Backend Gate (`docs/plannings/README.md` §6) has passed, meaning the **Closed phases** table in `docs/logs/tasks/README.md` lists BG with status `Phase closed`.
- **Approved documents are frozen.** PRD, System Design, ERD and ADRs are approved. Never change a business rule, schema element, or configured value to make code easier. If the design seems impossible or contradictory, stop and explain. A change is a **documented revision**: propose it, apply it only after approval, bump the document's version and date, and add a change note in the document's existing style. For an ADR, write a new ADR; marking the old one "Superseded by ADR-NNNN" is the only edit allowed to it.
- **Nothing unspecified is enabled** (PRD §8.1). Never enable a user-facing action or permission that the PRD or System Design does not specify. Report any security setting the design leaves open (for example CORS, cookie flags, rate limits) and the value you chose.
- **Do exactly the task's Scope.** Never touch what a task lists under "Do NOT touch". Out-of-scope problems go in the report, not into the diff.
  - Incidental edits the in-scope change needs (lockfile, workspace or tsconfig references, `.env.example` for a variable the task adds) are allowed outside "Do NOT touch" paths; list them in the report. Any other file outside Scope: stop and ask.
  - `docs/logs/**` is always writable for the logs duty; a task's "Do NOT touch: `docs/`" means the design and plan documents.
  - `docs/plannings/**` and `docs/design.md` change only when the task is to write or revise them.
  - For a request outside the micro-task plan, the user's message is the Scope; restate it in your plan.
- **No git write operations** unless the user directly tells you to in the current session: `init`, `add`, `commit`, `push`, opening a pull request, creating or switching branches, and anything destructive (see gate 6). Read-only commands (`status`, `diff`, `log`, `show`) are allowed. A git step in a task's Scope (for example a commit) also waits for that direct instruction; approval of a plan or "proceed" does not count.
- **At most 5 files per review batch.** The user reviews every batch, so one batch creates or edits at most 5 files. Test files count. Not counted: the lockfile, other generated files (state which ones in the report), and `docs/logs/**`. When a step's code plus the tests that verify it would exceed 5 files, say so in the plan with the file list and let the user decide (allow the larger batch, or split); never move tests to a later batch on your own. A task that needs more files is split into batches of at most 5, each a coherent step that passes the lint, typecheck and tests that exist at that point. After each batch, stop and report; start the next batch only after the user's OK. Never merge unrelated content into one file to stay under the limit.
- **No real secrets.** Never write a real secret into any file (code, `.env*`, Compose, CI) or into a report; values you create for development and tests must be obviously fake. Redact pasted test output the same way as logs.

## Approval gates — STOP and ask before

This is the canonical list; `docs/plannings/README.md` §8 and the phase plans point here. Phase plans may name further gate items (for example B0's repository layout); those need approval too.

1. Adding, removing or upgrading any package in any `package.json` (dependencies or devDependencies), including through generators such as `pnpm dlx` or `npx`. Exception: packages a task's Notes mark as expected (in B0: TypeScript, ESLint, Prettier). Ask with the exact package list; peer dependencies of an approved package are covered. Record every added package and its version in the handoff.
2. Any schema object (table, column, type, constraint, index, trigger, function) that the ERD does not specify or that differs from it, unless the task's Scope names it (for example B0.10's harness table). This includes index changes from Backend Gate query plans, and editing a migration that has already been committed (add a new migration instead).
3. Creating, changing or deleting any cloud or external resource (AWS, GitHub repository settings or secrets, DNS, email provider), paid or not, or spending credit.
4. Changing a configured value in System Design §6.2.
5. Running any command against a deployed environment (its data, the deletion/security journals, backups), including steps of a documented protocol such as the System Design §5.4.4 restore. Implementing the protocol and testing it locally is allowed.
6. Any destructive or irreversible operation the task does not call for: deleting files or folders you did not create in this session (except the `docs/logs/tasks/` rotation in Logs duty); running a generator that overwrites existing files; `git reset --hard`, `git clean`, `git checkout -- .`, `git stash drop`, force push, branch deletion or history rewrite; removing Docker volumes; dropping a database other than the test harness's own; `prisma migrate reset`.
7. After the Backend Gate: a change to the v1 API contract (endpoints, `packages/contracts` schemas, error codes, socket events) that the task's Scope does not name. A non-additive change is also a documented revision.

**What counts as approval:** an explicit user message in the current session that names the item, or that approves a plan listing the item as an approval-gate item. Silence is never approval; neither is a "proceed" or "lanjutkan" given before the item was presented, nor approval of a plan that did not list it. Record each approval (item, scope, date) in section 3 of the handoff; a recorded approval carries over to later sessions for that item only.

**Allowed without asking,** within the task's Scope: creating and editing files, the incidental edits above, running lint, typecheck and tests, formatting files in Scope, `docker compose up` and `down` (without removing volumes), creating and dropping the test harness's own databases, writing `docs/logs/**`, and read-only git commands. Git write operations need a direct instruction (see Hard rules).

**Stop points.** At a task-declared stop point (e.g. B0.9), always stop and report. If a check there fails, do not start the next task until the user decides.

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

- Handoff → `docs/logs/tasks/` (`YYYY-MM-DD-<task-id>-<slug>.md`), one per micro-task session (covering the task, or the group of tasks up to a handoff point in the micro-task plan) and one per phase close. Add its index row at the **top** and update the **Current status** block. The folder holds at most 11 files including `README.md`: when 10 entries exist, delete the oldest entry file and its index row before adding the new one, after copying a phase-close entry's row into the **Closed phases** table (see that README).
- Non-trivial diagnosed error → `docs/logs/errors/ERR-NNN-<slug>.md`, indexed newest-first.
- Tech debt → `docs/logs/tech-debts/TD-NNN-<slug>.md`, indexed newest-first, only for a shortcut the user has accepted: propose it in the report and write the entry after acceptance; never accept one yourself. A shortcut on a §9.2 evidence type or a V-xx entry needs approval before it is taken.
- Logs are in **English**, link instead of restating, and never contain secrets, tokens, cookies, connection strings, comment/card contents, or file contents — even from test output.
- "Done" means verified by tests or an explicit check, not "code written".
- Follow each folder's `README.md` structure (or the matching skill: `tasks-writer`, `error-writer`, `tech-debt-writer`). If a README and a skill differ, the README wins.

## Workflow

1. Reply with a plan in the **Plan** format of `docs/plannings/templates/plan-and-report-format.md` (files grouped into review batches of at most 5, tests, and every approval-gate item, with the exact package list where relevant). Then wait for the user's OK, unless the prompt explicitly says not to wait. Not waiting never covers an approval-gate item.
2. Implement one batch → `lint` → `typecheck` → relevant tests → full suite for regressions → stop for review.
3. Check each acceptance criterion one by one; confirm every changed file is in Scope or an allowed incidental edit; write the logs above.
4. **No git write operations (add, commit, push, pull request, branch create/switch, anything destructive) unless the user directly tells you to.** At a handoff point, say in the report whether the work is ready to commit and propose a commit message.
5. Report back in **Indonesian** in the **Report** format of the same file (phase closes and phase plans use its own formats there): status, acceptance criteria pass/fail with evidence, files changed, real test output (paste failures; never call a failure a success), out-of-scope observations, ERR/TD IDs created and shortcuts proposed as tech debt, approvals needed, next task.

## Commands

The root `package.json` scripts and `docker-compose.yml` are the source of truth; check them before running anything. Available: `pnpm install`, `pnpm typecheck` (B0.1; Node pinned in `.nvmrc`, pnpm pinned by `packageManager` in `package.json`); `pnpm lint` (ESLint with type-aware TypeScript rules, fails on any warning), `pnpm format` (Prettier write) and `pnpm format:check` (B0.3; Markdown and `docs/` are not formatted); `pnpm install` also runs `prepare`, which installs the husky pre-commit hook (sets `core.hooksPath` to `.husky/_`); the hook runs `lint-staged`, which checks staged files with `prettier --check` and ESLint (B0.4). `docker compose up -d` starts the local stack (B0.5): PostgreSQL 18 (`track_commit_timestamp=on`, `timezone=UTC`) on `127.0.0.1:55432`, MinIO on `127.0.0.1:9000` (console `9001`) with a one-shot `minio-init` that creates the private `workaholyx-attachments` bucket, and Mailpit (SMTP `127.0.0.1:1025`, UI `http://127.0.0.1:8025`). `docker compose ps -a` should show three services `healthy` and `minio-init` `Exited (0)`. `docker compose down` stops it and keeps the named volumes; never add `-v` without approval (gate 6). Compose defaults match `.env.example`; Compose needs `.env` only to override them, but the API needs it (below). `pnpm test` runs every package's `test` script (B0.6); in `apps/api` that is Jest (project `unit`: `src/**/*.spec.ts`) started with `--experimental-vm-modules`, because NestJS 12 is ESM-only and Jest needs that flag to `require()` it (the `ExperimentalWarning` it prints is expected). `pnpm --filter @workaholyx/api build` compiles the API to `apps/api/dist`, and `pnpm --filter @workaholyx/api start` runs it on `PORT` (default 3000), loading the root `.env` if it exists (`cp .env.example .env` first for local development); SIGTERM closes it with exit code 0. `pnpm --filter @workaholyx/api start:worker` runs the worker (B0.8, `dist/worker.js`): a NestJS application context with no HTTP listener, the same root `.env` and environment validation, and exit code 0 on SIGTERM. The API validates its environment at startup (B0.7, `apps/api/src/common/config`): `DATABASE_URL` is required, and a missing or invalid variable exits with code 1 and a message naming it (never its value). System Design §6.2 values are constants in `configured-values.ts`, never environment variables; tests change them only by overriding the `AppConfig` provider. `pnpm --filter @workaholyx/api migrate` (B0.10) applies every pending migration (`prisma migrate deploy`) to the database in `DATABASE_URL`, taken from the environment or the root `.env` (`apps/api/prisma.config.ts`; Prisma 7 does not load `.env` itself). The schema is `apps/api/prisma/schema.prisma`; read `apps/api/prisma/migrations/README.md` before writing a migration, because raw SQL objects and drift checks follow its rules. The `apps/api` `postinstall` runs `prisma generate` for the real schema (client in `apps/api/src/generated/prisma`, TypeScript that `tsc` compiles into `dist`; ignored by git, Prettier and ESLint, never edited) and for the B0.9 spike; `pnpm install` skips it when nothing changed, so after editing a schema, or in a fresh checkout before `typecheck` or `build`, run `pnpm --filter @workaholyx/api run postinstall`. API and worker connect to `DATABASE_URL` at startup (B0.11, `apps/api/src/common/database`, global `PrismaService`): an unreachable database exits with code 1 and `Cannot connect to the database: <reason>` (never the URL), so start Compose first. `pnpm-workspace.yaml` `allowBuilds` keeps install scripts disabled for `@parcel/watcher` and `unrs-resolver` (both ship prebuilt binaries); pnpm fails the install for any other unreviewed build script. A task that adds or changes a root script or a setup step updates this section.
