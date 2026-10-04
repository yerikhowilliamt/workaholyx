# Developer Guide: Workaholyx

**Date:** 2026-09-30
**Scope:** the backend as it stands at the end of phase B0 (no business feature yet, no frontend).

This guide is for a person or an AI agent starting work on the repository. It says how to set up, where things are, which commands exist, and which conventions the code relies on. It links to the design documents and handoffs instead of restating them; where they disagree with this guide, the approved documents win ([AGENTS.md](../AGENTS.md), _Precedence_). The rules an agent must obey (approval gates, scope, evidence) are in [AGENTS.md](../AGENTS.md), not here.

## 1. Setup from a fresh clone

Requirements: Git, Docker with Compose (PostgreSQL, MinIO and Mailpit run in containers), and a Node version manager. Node and pnpm are pinned in files; do not install other versions.

| Pin         | Where                                | Value     |
| ----------- | ------------------------------------ | --------- |
| Node.js     | `.nvmrc` and `engines` in `package.json` | `24.21.0` |
| pnpm        | `packageManager` in `package.json`   | `11.21.0` |

Run these from the repository root, in this order:

```sh
nvm use                                            # or any tool that reads .nvmrc
corepack enable                                    # activates the pinned pnpm
pnpm install                                       # installs dependencies and the pre-commit hook
pnpm --filter @workaholyx/api prisma:generate      # Prisma client (see below)
pnpm test                                          # unit tests; needs no database
```

That is enough for a green `pnpm test`. For everything else:

```sh
docker compose up -d        # PostgreSQL 18, MinIO (+ bucket bootstrap), Mailpit
cp .env.example .env        # needed for integration tests and for running the API or worker
pnpm --filter @workaholyx/api test:integration
```

Notes:

- **`prisma:generate` after install.** The Prisma client is generated code and is git-ignored (`apps/api/src/generated/`). `pnpm install` does not create it. `pnpm lint` and `pnpm typecheck` fail on a fresh clone without it (ERR-014: [`docs/logs/errors/ERR-014-fresh-clone-lint-needs-generated-prisma-client.md`](logs/errors/ERR-014-fresh-clone-lint-needs-generated-prisma-client.md)); CI runs the same step before lint. `pnpm test` does not need it separately, because the API's `test` script builds first and the build runs `prisma generate`. Re-run it after changing `apps/api/prisma/schema.prisma`.
- **`pnpm install` changes your git configuration.** The `prepare` script runs husky, which sets `core.hooksPath` to `.husky`. The pre-commit hook runs lint-staged: a Prettier check on every staged file and ESLint on staged `.ts`, `.tsx`, `.js`, `.mjs` and `.cjs` files.
- **Compose needs no `.env` to start.** Its defaults match `.env.example`. Copy the file to `.env` for the integration tests (they need `DATABASE_URL`) and to run the API or worker. If port 5432 is taken on your machine, set `POSTGRES_PORT` (for example `5433`) and use the same port in `DATABASE_URL`, in both the shell and `.env`.
- **Compose is localhost only.** Every published port is bound to `127.0.0.1`.
- **`docker compose down` keeps your data.** Never add `-v`: it removes the named volumes (`postgres-18-data`, `minio-data`). An agent needs approval first (AGENTS.md gate 6).
- **`docker compose up -d --wait` exits 1 by design.** The one-shot `minio-init` container exits after creating the bucket. Check `docker compose ps` instead, or wait for the named services (`up -d --wait postgres minio`), as CI does.

## 2. Repository layout

```text
apps/api/                     NestJS application: one codebase, two entrypoints (ADR-0001)
  src/main.ts                 HTTP API entrypoint
  src/worker.ts               worker entrypoint (no HTTP listener)
  src/worker-healthcheck.ts   container healthcheck command of the worker
  src/app.module.ts           root module of the API process
  src/worker.module.ts        root module of the worker process
  src/config/                 environment validation and the System Design §6.2 constants
  src/database/               Prisma client, runInTransaction, UUIDv7, SQL states
  src/http/                   validation pipe, error envelope, request context, configureHttpApp
  src/logging/                pino logger and redaction
  src/health/                 readiness model, probes, /health routes
  src/storage/                S3 client module
  src/worker/                 worker runner and worker readiness file
  src/testing/                test-only helpers (barrier, TCP proxy, log capture, fake S3)
  prisma/                     schema.prisma and migrations (see its README)
  Dockerfile                  API and worker image
packages/contracts/           Zod schemas shared by the API and, from F1, the frontend
docs/                         PRD, System Design, ERD, ADRs, design system, this guide
  plannings/                  implementation plan, phase plans, micro-task plans
  logs/                       task handoffs, error log, technical-debt register
.github/workflows/ci.yml      CI
docker-compose.yml            local infrastructure
```

Points that are easy to miss:

- **One image, two commands.** The API and the worker share domain code and database contracts. The worker is `node dist/worker.js`; it has no listener, so its health signal is a file (section 9).
- **`src/testing/` is test-only.** The build excludes it (`tsconfig.build.json`), and an ESLint rule forbids importing it, or `@nestjs/testing`, from production files. Anything a test needs and production must not see goes there.
- **No `apps/web` yet.** Backend first: no frontend code until the Backend Gate has passed (AGENTS.md, _Hard rules_).
- **Approved documents are frozen.** Code follows PRD, System Design, ERD and the ADRs; a change to them is a documented revision, never a side effect of an implementation.

## 3. Commands

The root `package.json`, `apps/api/package.json` and `docker-compose.yml` are the source of truth. If this table and them differ, they win.

| Command                                                  | What it does                                                                                                                                                                 |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install`                                           | Installs dependencies and the pre-commit hook.                                                                                                                               |
| `pnpm --filter @workaholyx/api prisma:generate`          | Writes the Prisma client to `apps/api/src/generated/`.                                                                                                                       |
| `pnpm lint`                                              | ESLint over the repository (type-aware; needs the generated client).                                                                                                         |
| `pnpm typecheck`                                         | Builds `packages/contracts`, then `tsc -p apps/api --noEmit`. A single `tsc --build --noEmit` over both fails with TS6310 (the API references contracts).                      |
| `pnpm format` / `pnpm format:check`                      | Prettier write / check. Markdown is included.                                                                                                                                |
| `pnpm test`                                              | Each workspace package's `test` script. For the API that is: build, then the Jest `unit` project. No database needed.                                                          |
| `pnpm --filter @workaholyx/api test:integration`         | Build, then the Jest `integration` project on real PostgreSQL and MinIO (Compose up first; `DATABASE_URL` from `.env`).                                                       |
| `pnpm --filter @workaholyx/api build`                    | Builds contracts, generates the Prisma client, compiles the API to `apps/api/dist/`.                                                                                          |
| `pnpm --filter @workaholyx/api start`                    | Runs `dist/main.js`, reading the root `.env` if present. Build first.                                                                                                        |
| `pnpm --filter @workaholyx/api start:worker`             | Runs `dist/worker.js`, same environment loading. Build first.                                                                                                                |
| `pnpm migrate`                                           | The one command that changes a database schema (`prisma migrate deploy`). See section 5.                                                                                     |
| `pnpm --filter @workaholyx/api migrate:create --name <n>` | Creates a migration from the schema, without applying it.                                                                                                                    |
| `pnpm --filter @workaholyx/api migrate:diff`             | Drift check between migrations and `schema.prisma`; needs the `<database>_shadow` database.                                                                                   |
| `docker compose up -d` / `docker compose down`           | Start / stop the local infrastructure. `down` keeps data.                                                                                                                    |

Both `start` scripts fail at startup, naming the variable, when `DATABASE_URL` or `S3_BUCKET_ATTACHMENTS` is missing.

## 4. Configuration

There are two kinds of configuration, and they must not be mixed.

**Environment variables** are deployment-specific settings. They are read once and validated by `loadEnvironment` (`apps/api/src/config/environment.ts`); an invalid value stops the process at startup with a message that names the variable and never echoes its value (a URL can carry credentials). The list, with defaults, is in `.env.example`:

| Variable                                                   | Meaning                                                                                                                                                             |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                             | **Required.** `postgres://` or `postgresql://` URL. Keep its port equal to `POSTGRES_PORT`.                                                                        |
| `API_HOST`, `API_PORT`                                     | HTTP listener. Default `127.0.0.1:3000`. A container that publishes the port sets `API_HOST=0.0.0.0`.                                                              |
| `LOG_LEVEL`                                                | `fatal`, `error`, `warn`, `info` (default), `debug`, `trace` or `silent`.                                                                                          |
| `TRUSTED_PROXY_ADDRESSES`                                  | Comma-separated IPs of the reverse proxy whose `x-request-id` header is trusted. Empty (default): the header is ignored.                                            |
| `S3_BUCKET_ATTACHMENTS`                                    | **Required.** Attachments bucket name.                                                                                                                              |
| `S3_ENDPOINT`, `S3_REGION`, `S3_FORCE_PATH_STYLE`          | Empty endpoint means AWS S3. Locally these point at the Compose MinIO (`S3_FORCE_PATH_STYLE=true`). Region defaults to `us-east-1`.                                 |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`                 | Set both or neither. Neither means the SDK's default credential chain (an instance role, System Design §8.2).                                                       |
| `WORKER_READINESS_FILE`                                    | File the worker rewrites for its healthcheck. Default: a file in the system temp folder.                                                                             |
| `AUTH_TOKEN_KEYS`, `AUTH_TOKEN_CURRENT_KEY_VERSION`        | **Required.** Emailed-token derivation keys K[v] (System Design §6.2, D-21): `<version>:<base64url key>` entries, comma-separated, each at least 32 bytes; startup fails without a key for the current version. Rotation adds a version and keeps old ones until their tokens expire. Never logged, never in a job payload. |
| `APP_BASE_URL`                                             | **Required.** Public origin of the web app (no path, query or credentials); links in emails start with it.                                                         |
| `SMTP_HOST`, `SMTP_PORT`, `MAIL_FROM`                      | **Required.** Outgoing email. Locally the Compose Mailpit (`SMTP_PORT` equal to `MAILPIT_SMTP_PORT`); no authentication, no required TLS. The production provider is chosen in FV. |
| `ALLOWED_ORIGINS`                                          | **Required.** Comma-separated origins (`scheme://host[:port]`, no path, wildcard or `null`) whose state-changing requests the API accepts (B1.9, System Design §8.1). The API checks `Origin`, or `Referer` without it; the API sends no CORS headers (same-origin deployment). Locally `http://localhost:3001`. |
| `GOOGLE_CLIENT_ID`                                         | **Required.** OAuth client ID of the web app (B1.12, System Design §8.1): the only audience a Google ID token may carry. `.env.example` holds an obviously fake value, so Google sign-in works only after putting the real client ID of your own Google Cloud project (a manual setup) in `.env`; the tests use a fake verifier and locally generated keys. |
| `POSTGRES_*`, `MINIO_*`, `MAILPIT_*`, `S3_BUCKET_ATTACHMENTS` | Read by `docker-compose.yml` only.                                                                                                                              |

Values in `.env.example` are fake development values. Never put a real secret in `.env.example`, `.env`, Compose, CI or a log.

**Configured values** are the System Design [§6.2](system-design.md#62-configured-values-r-08) numbers: text limits, session and token lifetimes, attachment limits, the window anchor grace and so on. They are **constants**, not environment variables (`apps/api/src/config/configured-values.ts`, frozen, with a version string). A deployment cannot change them, because changing one is a documented design change and an approval gate (AGENTS.md gate 4). Code reads them through the `CONFIGURED_VALUES` injection token.

A test that needs a shorter value (for example the window anchor grace, or the upload expiry) replaces the provider in the Nest testing module. That is the only allowed override, and it is local to that module:

```ts
const shortened: ConfiguredValues = { ...CONFIGURED_VALUES_V1, windowAnchorGraceMs: 50 };

const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
  .overrideProvider(CONFIGURED_VALUES)
  .useValue(shortened)
  .compile();
```

**Tuning values** are engineering constants that are *not* §6.2 rows, because the design leaves them open: the job runner's claim batch size, lease, poll interval, backoff and attempts, its shutdown wait, and the SMTP timeouts (`apps/api/src/config/tuning-values.ts`, injection token `TUNING_VALUES`). Each was chosen in the task that needed it and is listed in that task's handoff; changing one is an engineering decision recorded in a handoff, not a design revision. Tests replace the `TUNING_VALUES` provider the same way as `CONFIGURED_VALUES`.

A test that builds an app from the real modules also overrides `ENVIRONMENT`, usually with `testEnvironment()` (`src/testing/environment.ts`, fake values). `config.module.spec.ts` shows both overrides and proves that environment variables cannot change a §6.2 value.

## 5. Migrations

Prisma Migrate owns `apps/api/prisma/migrations/`. **Read [`apps/api/prisma/migrations/README.md`](../apps/api/prisma/migrations/README.md) before any schema change.** It is the authoritative description; this section only gives the map.

- `pnpm migrate` applies pending migrations in order. It never generates, resets or prompts, and it is the only command that changes a schema. There are no down migrations: locally you re-create the database and migrate again.
- `migrate:create --name <snake_case>` writes a migration from the difference between `schema.prisma` and the migrations, without applying it. It uses a shadow database named `<database>_shadow`.
- `migrate:diff` exits non-zero when the migrations and `schema.prisma` differ. It needs the shadow database to exist (`docker compose exec -T postgres createdb -U workaholyx workaholyx_shadow`). CI runs it.
- **Raw SQL.** Prisma's schema language cannot express partial and expression unique indexes, `DEFERRABLE` constraints, `CHECK` constraints, triggers or the `citext` extension (ERD [§1.1](erd.md#11-conventions) and [§5.2](erd.md#52-unique-and-check-constraints-requiring-raw-sql)). They are hand-written in the same migration, after the generated SQL, under a `-- Raw SQL (hand-written …)` comment, and every raw object is named explicitly.
- **Read the generated SQL before applying it.** A `DROP` of an object created by hand is a defect: declare the object in `schema.prisma` with `map:` set to its raw name (the README explains which objects), never delete the statement.
- **A committed migration is never edited.** A change arrives in a new migration. Editing a committed migration, or any schema object the ERD does not specify, is an approval gate (AGENTS.md gate 2).
- Naming: models are PascalCase singular with `@@map("snake_case_plural")`; non-snake_case fields get `@map`; IDs are UUIDv7 generated by the application (`src/database/uuidv7.ts`), with no database default. Set `onDelete` and `onUpdate` on every relation to what ERD §5.1 says.
- Each phase creates only the ERD objects it uses ([plannings README §7](plannings/README.md#7-phase-staged-schema)).

## 6. Test types

The API has two Jest projects (`apps/api/jest.config.mjs`), both native ESM through `ts-jest`.

| Project       | Files            | Needs                     | Command                                          |
| ------------- | ---------------- | ------------------------- | ------------------------------------------------ |
| `unit`        | `*.spec.ts`      | Nothing external          | `pnpm test`                                      |
| `integration` | `*.int-spec.ts`  | Compose PostgreSQL, MinIO | `pnpm --filter @workaholyx/api test:integration` |

Both scripts build first, because some tests spawn the compiled `dist/` (`process.spec.ts`, the worker tests).

**Evidence must match the claim** (System Design [§9.2](system-design.md#92-verification-plan)):

- A database guarantee is tested on **real PostgreSQL**. No SQLite, and no mocked transaction or ORM for anything that claims a database guarantee.
- A concurrency or interleaving claim is tested with **explicit barriers** or controlled dependencies (section 7). Two parallel promises, arbitrary sleeps, a mocked transaction or a 2xx response do not prove it. Prove that a transaction is waiting from PostgreSQL itself (`pg_stat_activity`, `pg_locks`), and inspect committed state.
- An external effect (S3, email) is tested with **fault injection**. A user-visible recovery needs a real browser test (F-phases).
- Never weaken, skip or retry-to-pass a failing test. A flaky test is a defect. Change an existing test's expected result only when a design document says it is wrong.

**Database per Jest worker.** Each `integration` run gets its own prefix, `<database>_it_<run>_`. Global setup migrates `<prefix>template` through `pnpm migrate`, clones one `<prefix>w<N>` per Jest worker (3 workers), and teardown drops them. Runs that overlap do not collide, and setup drops the databases of aborted runs. The harness only ever creates and drops `<database>_it_*` databases.

- Get a client with `createWorkerClient()` (`src/testing/integration/database.ts`); it points at the worker's own database.
- Every test starts on an empty database: `resetDatabase()` runs before each test through `setupFilesAfterEnv`. Do not rely on rows left by an earlier test.
- `migrations.int-spec.ts` uses a database of its own (`<prefix>migrate`) to apply the migrations from scratch.

**Making a dependency stop.** To test behavior while PostgreSQL or MinIO is down, put a `TcpProxy` in front of it (`src/testing/integration/tcp-proxy.ts`) instead of stopping the shared Compose service that other workers use. `stop()` destroys open connections and closes the listener; `start()` listens again on the same port. `startBlackholeServer()` accepts connections and never answers, which models a hung server. `service-endpoints.ts` builds a `DATABASE_URL` or a storage setting that goes through a proxy port; `src/testing/health/fake-s3-server.ts` is an S3 endpoint with `ok`, `forbidden`, `not-found`, `server-error`, `drop` and `hang` modes.

**Helpers under `src/testing/`:** `barrier.ts`, `integration/postgres-locks.ts` (`waitUntilBlocked`, `canLockRow`, `backendPid`, `deferred`), `environment.ts`, `logging/log-capture.ts` (an in-memory log destination), `http/` (test-only routes for the validation and error tests).

**Repeatability.** A concurrency test is only accepted when it passes many times in a row; earlier tasks ran their new specs 20 consecutive times. The harness had a real race once, so treat one green run as weak evidence (ERR-008).

## 7. The barrier helper

`Barrier` (`apps/api/src/testing/barrier.ts`) forces an interleaving of two transactions. It gives names to points inside `runInTransaction` (`beforeLock`, `afterLock`, `beforeCommit`). A transaction that reaches a named checkpoint stops there until the test releases it. `runInTransaction` runs nothing at those points when it has no hooks, so production code is unaffected.

```ts
const barrier = new Barrier();
try {
  // A takes its locks and pauses just before COMMIT.
  const a = barrier.track(
    runInTransaction(db, workA, {
      hooks: barrier.hooks({ beforeCommit: 'A:before-commit' }),
    }),
  );
  await barrier.reached('A:before-commit'); // A holds its locks, nothing committed

  // B needs the same row: start it, then prove from PostgreSQL that it waits.
  const b = barrier.track(runInTransaction(otherDb, workB));
  await waitUntilBlocked(observer, await backendPidOfB, await backendPidOfA);
  // ... assert committed state: B's change is not visible, A's is not committed ...

  barrier.release('A:before-commit'); // A commits, B is granted its lock
  await a;
  await b;
  // ... assert the committed final state, which only the intended order can produce ...
} finally {
  barrier.releaseAll(); // never leave a transaction paused after a failure
}
```

Rules the helper depends on:

- **Wrap each paused transaction in `track()`.** If it fails before reaching its checkpoint, a pending `reached()` rejects at once with the real error as its `cause`, instead of timing out and hiding it.
- **Checkpoint state only moves forward and is never cleared** (ERR-008: a signal the last waiter had not yet seen was deleted). A reached checkpoint stays reached, a released one stays released, and `release` before arrival is allowed. A second arrival, for example the attempt after a deadlock retry, passes at once.
- **Always call `releaseAll()` in `finally`.** It also releases checkpoints created later.
- **`reached(name, timeoutMs)` bounds the test side** (10 s by default). The paused transaction itself is bounded by Prisma's interactive transaction timeout.
- A hook point can take a function of `(tx, request)` that returns a checkpoint name or `undefined`, to pause only for a certain table or attempt.
- The proof that B waits is from the catalog: `waitUntilBlocked` checks `pg_stat_activity.wait_event_type = 'Lock'` with A's PID in `pg_blocking_pids`; the self-test also checks an ungranted row in `pg_locks` and the committed value. Copy `barrier.int-spec.ts` for the full pattern.

### `runInTransaction` and lock order

Domain code that writes takes its locks through `runInTransaction(db, work)` (`src/database/transaction.ts`), not through a bare `$transaction`:

- It runs at READ COMMITTED and locks explicitly (ADR-0002). `tx.lockRows(level, table, ids, mode)` locks in ascending ID order and rejects, before any SQL runs, a request that goes up the hierarchy (`organization`, `workspace`, `board`, `card`, `entity`) or upgrades `share` to `update`. IDs are also sorted across requests within a level.
- A deadlock abort (`40P01`) is logged as an error and `work` runs once more. Any other error is rethrown unchanged.
- `tx.afterCommit(callback)` runs only after the commit. `work` must let SQL errors propagate: a caught SQL error would leave an aborted transaction, and the helper then throws `TransactionAbortedError` (ERR-009).
- Each upper level is tied to its table (`LEVEL_TABLES`: `organizations`, `workspaces`, `boards`, `cards`); a request that names another table at those levels, or one of them at `entity`, throws a `LockOrderError`. Only the B0 harness table `harness_counters` may be locked at any level ([TD-001](logs/tech-debts/TD-001-lock-level-not-tied-to-table.md), paid in B1.15).
- The governance chains of §4.8.3 (protected-write guard, membership cascade, invitation, workspace settings) are declared and run by `src/governance/lock-chains.ts`; use its helpers rather than calling `lockRows` for those levels directly.

## 8. Logging

Logs are structured JSON, one object per line, from both processes (`apps/api/src/logging/`, pino through nestjs-pino). The rules:

- **Request ID on every request line.** A UUIDv7 is created per request and appears in every line logged during the request, in the error envelope and in the `x-request-id` response header. An incoming `x-request-id` is used only when the socket peer is listed in `TRUSTED_PROXY_ADDRESSES` **and** the value matches `^[A-Za-z0-9._:-]{1,128}$`; otherwise it is ignored.
- **`configureHttpApp(app)`** (`src/http/configure-http-app.ts`) installs the logger and the request context middleware. `main.ts` and every HTTP test call it before `init`/`listen`. It has to run before Nest mounts the body parser, so that a request the parser rejects (400, 413, 415) still gets an ID and a completion line.
- **Completion line.** Each request ends with one line carrying `req` (`method`, `path`; no headers, body or query string), `res.statusCode`, `responseTime`, and `errorCode` for a failed request. A 5xx is logged at `error`, everything else at `info`.
- **Redaction (System Design [§7.4](system-design.md#74-operational-detection)).** Logs must not become a second content archive: no credentials, tokens, raw file contents, comment bodies or card contents. Redaction is by key name, at any depth, twice (before serialization and over each finished line, ERR-012). A key is redacted when, after lowercasing and dropping every character that is not a letter or digit, it:
  - contains `password`, `passwd`, `token`, `secret`, `cookie`, `authorization`, `apikey` or `credential`;
  - ends with `title`, `description`, `body`, `content`, `contents` or `reason`;
  - equals `comment`, `worksummary`, `expectedoutcome`, `file`, `filedata` or `rawheaders`.

  Binary data (`Buffer`, typed arrays, and their JSON forms) becomes `[Redacted binary]`. **Message strings are not scanned**, so never build a message from user content. The implementation is `src/logging/redaction.ts`; a new content-bearing field name from the ERD belongs in that list, with a test.
- **Log identifiers and codes, not values.** A failed dependency probe logs the error name and code, never the driver message, because a message can quote a host or a value.
- `LOG_LEVEL` sets the minimum level. Startup failures before the logger exists are plain text on stderr.
- Tests capture the log through the `LOG_DESTINATION` provider (`src/testing/logging/log-capture.ts`) and assert both what is present and, with `raw()`, what never appears.

## 9. Health and readiness

| Route                   | Answer                                                                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `GET /health/live`      | `200 {"status":"ok"}`. The process is up; touches no dependency.                                                               |
| `GET /health/ready`     | `200` with `ready` or `degraded`; `503` with `not_ready`. Body: `{"status": …, "checks": {"<dependency>": "up" \| "down"}}`. |

- **States.** A dependency is `required` (down means `not_ready`, 503) or `degraded` (down means `degraded`, still 200). PostgreSQL is required. S3 is degraded-only, following System Design [§8.2](system-design.md#82-files-infrastructure-and-live-authorization): an S3 outage stops uploads and purge confirmation, not serving a board. Redis joins in B3 as degraded-only.
- **Body content.** Only `up` or `down` per dependency: no reason, host, credential or provider text (§8.2). The reason goes to the log as error name and code only. Both routes send `cache-control: no-store` and the request ID header. They are unauthenticated and outside the v1 API contract.
- **Bounds.** Each probe is aborted after 2 seconds, and concurrent requests share one probe in flight. The S3 probe is `HeadBucket` on the attachments bucket, so the application's IAM policy needs `s3:ListBucket` on that bucket.
- **Adding a dependency** means adding a probe to `DEPENDENCY_PROBES` in `src/health/readiness.module.ts` with its severity.
- **The worker has no listener.** It rewrites `WORKER_READINESS_FILE` (JSON: `status`, `checks`, `checkedAt`) every 15 seconds, written to a temporary file and renamed. It removes a stale file at start and its own file at shutdown. The container healthcheck command is:

  ```sh
  node dist/worker-healthcheck.js   # exit 0: ready or degraded and checked at most 45 s ago; exit 1 otherwise
  ```

  It imports no Nest code and prints nothing. **It reads only its own process environment, not `.env`.** A container passes the same variables to both processes. In a local shell, when `WORKER_READINESS_FILE` is set only in `.env`, run it from `apps/api` as `node --env-file-if-exists=../../.env dist/worker-healthcheck.js`, or it looks at the default path and exits 1.
- Every health poll writes a normal completion line at `info`; keep that in mind when choosing a polling interval.

## 10. Contracts and the error envelope

`packages/contracts` (`@workaholyx/contracts`) holds the Zod schemas that define what crosses the API boundary. Today that is the error envelope: `errorCodeSchema` (`VALIDATION_FAILED`, `MALFORMED_REQUEST`, `NOT_FOUND`, `INTERNAL_ERROR`), `fieldIssueSchema` and `errorEnvelopeSchema` (`code`, `message`, `details`, `requestId`). It builds to `dist/`; the API's `build` script builds it first, and Jest maps the package to its source.

**Validation.** A request body or path parameter is validated with a schema from contracts, through a class made by `schemaDto`:

```ts
class CreateCardBody extends schemaDto(createCardSchema) {}

@Post()
create(@Body() body: CreateCardBody) {}
```

The global `SchemaValidationPipe` finds the schema from the parameter's type, validates with `safeParseAsync` and hands the handler only the parsed value (unknown keys stripped). It **fails closed**, with HTTP 500, when a body or params argument has no schema, when a single field is read (`@Param('id')`), or when a query argument is typed with a `schemaDto` class (query is not validated yet, so its type would claim more than is true).

**Errors.** `ErrorEnvelopeFilter` turns every error into the envelope. A validation failure is 400 `VALIDATION_FAILED` with one field issue per problem; 404 is `NOT_FOUND`; other 4xx (including body-parser 413 and 415, ERR-011) are `MALFORMED_REQUEST` with the original status; everything else is a generic 500 `INTERNAL_ERROR` that never exposes the cause. Messages are fixed per code. The full cause of a 5xx goes to the log with the request ID.

**Contract stability.** After the Backend Gate, a change to the v1 API contract (endpoints, `packages/contracts` schemas, error codes, socket events) that a task's Scope does not name needs approval (AGENTS.md gate 7); a non-additive change is a documented revision.

## 11. Adding a module

1. **Folder.** `apps/api/src/<name>/` with a `<name>.module.ts`, its providers and controllers, and tests next to the code.
2. **Module.** A Nest `@Module` that imports nothing already global. `ConfigModule`, `LoggingModule`, `DatabaseModule` and `StorageModule` are shared through the root modules; inject `PRISMA_CLIENT`, `ENVIRONMENT`, `CONFIGURED_VALUES` and `S3_CLIENT` by token.
3. **Register it.** Add it to `imports` in `src/app.module.ts` if the HTTP process serves it, and in `src/worker.module.ts` if the worker uses it. Do not register the same providers in both by copying them; import the module.
4. **Contract.** Add the request and response schemas to `packages/contracts/src/<name>.ts` and export them from `src/index.ts`. Controllers use `schemaDto(...)` classes for bodies and params. The frontend will import the same schemas.
5. **Database access.** Reads and writes that need a database guarantee go through `runInTransaction` with `lockRows` in the ADR-0002 order (section 7). Schema changes follow section 5.
6. **Logging.** Log identifiers, codes and durations, never content (section 8). If the module has a field that carries user content, check that its name is covered by the redaction list.
7. **Tests.** `*.spec.ts` for policy and outcome logic, `*.int-spec.ts` for anything that claims a database guarantee, and a barrier test for any concurrency claim (sections 6 and 7). Build HTTP tests from the real modules with `configureHttpApp`, overriding `ENVIRONMENT` and `LOG_DESTINATION`.
8. **Verify.** `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test`, then `pnpm --filter @workaholyx/api test:integration`.
9. **Record.** Write the handoff, and error or technical-debt entries when they apply (`docs/logs/`, AGENTS.md _Logs duty_).

## 12. CI and the API image

**CI runs on GitHub.** The first green runs were on 2026-09-29 (B0.12's branch) and on `dev` after B0.13: every step passed, including the smoke test with `--network host` on Linux and the `linux/arm64` build under QEMU ([B0 phase close](logs/tasks/2026-10-02-B0-phase-close.md)). A deliberately failing test turning a GitHub run red was shown only locally; the user accepted that evidence. A change to the workflow is checked locally the way B0.12 did it (actionlint, then a replay of the changed `run:` steps); it counts as proven on GitHub only after its first run there, which the handoff of that change says.

What the workflow does, on every push and pull request:

1. `verify` job: install (`--frozen-lockfile`), `prisma:generate`, `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test`; then PostgreSQL, MinIO and Mailpit from `docker-compose.yml` (`up -d --wait postgres minio mailpit`, then `run --rm minio-init`; Mailpit is the SMTP server of the integration tests), an assertion that PostgreSQL has `track_commit_timestamp=on` and `TimeZone=UTC`, `cp .env.example .env`, the integration tests, and the migration drift check (it creates `<database>_shadow` first).
2. `image` job (after `verify`): build the image for `linux/amd64`, check its contents, run a smoke test (both processes refuse to start without `DATABASE_URL`; `/health/live` and `/health/ready` return 200 against Compose; the worker healthcheck exits 0; SIGTERM ends each process with exit code 0), then build `linux/amd64` and `linux/arm64` with the tag `workaholyx-api:sha-<commit>`. **Nothing is pushed**; the registry push belongs to the deployment track.

The workflow uses no secret. Third-party actions are pinned to a commit SHA, with the version in a comment.

**Build the image locally**, from the repository root:

```sh
docker build -f apps/api/Dockerfile -t workaholyx-api:local .
```

- One image, two commands: `node dist/main.js` (default) and `node dist/worker.js`; the worker's healthcheck is `node dist/worker-healthcheck.js`.
- It holds production dependencies only, runs as the non-root `node` user, and contains no `.env`. Configuration is injected when the container starts. `API_HOST` defaults to `127.0.0.1`, so a container that publishes a port sets `API_HOST=0.0.0.0`.
- **It cannot run migrations.** It has no Prisma CLI, so `pnpm migrate` is not available inside it. The migration executor is a decision for the deployment track (DT1).
- **`--no-optional` trade-off** (ERR-015: [`ERR-015-prod-install-still-pulls-prisma-cli.md`](logs/errors/ERR-015-prod-install-still-pulls-prisma-cli.md)). A plain `--prod` install still pulled the Prisma CLI, Studio and react, because the lockfile lists `prisma` as an optional dependency of `@prisma/client`. The Dockerfile installs with `--no-optional`, which removes them (162 package folders instead of 297). The cost: a future dependency that ships its platform binary as an optionalDependency (for example a Rust-based Argon2 binding) would be skipped too. B1 must choose then: a binding that ships its binary as a regular dependency, or a `pnpm-workspace.yaml` `overrides` entry that removes only that optional `prisma` (a dependency-graph change that needs approval, AGENTS.md gate 1). The smoke test would show the missing module.

## 13. Where progress is recorded

- **Progress:** the _Current status_ block of [`docs/logs/tasks/README.md`](logs/tasks/README.md), and nowhere else.
- **Plans:** [`docs/plannings/README.md`](plannings/README.md) (delivery rule and gate rules), the phase plans and the micro-task plans.
- **Handoffs, errors, debt:** `docs/logs/tasks/`, `docs/logs/errors/` and `docs/logs/tech-debts/`, each with a README that says how to write an entry. Logs are in English, link instead of restating, and never contain secrets, tokens, connection strings or content.
- **Prompt templates for tasks:** [`docs/plannings/agent-prompt-template.md`](plannings/agent-prompt-template.md).
