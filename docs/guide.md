# Developer Guide

How to set up, run, test and extend Workaholyx. Each section ends with a **Source** line naming the files that are the truth for it. When a section and its source disagree, the source wins and this guide is the bug.

Workaholyx is a real-time Kanban app. The backend is a NestJS API and worker on PostgreSQL, built first. The Next.js frontend (`apps/web`) is built only after the backend is finished and its API is frozen, so it does not exist yet.

## Contents

1. [Setup](#1-setup)
2. [Repository layout](#2-repository-layout)
3. [Commands](#3-commands)
4. [Configuration](#4-configuration)
5. [Migrations](#5-migrations)
6. [Tests](#6-tests)
7. [The barrier helper](#7-the-barrier-helper)
8. [Response envelope and validation](#8-response-envelope-and-validation)
9. [Logging rules](#9-logging-rules)
10. [Health and readiness](#10-health-and-readiness)
11. [CI and the image](#11-ci-and-the-image)
12. [Adding a module](#12-adding-a-module)
13. [Changes that need the project owner's approval](#13-changes-that-need-the-project-owners-approval)
14. [Troubleshooting](#14-troubleshooting)

## 1. Setup

You need Node.js, Docker (with Compose) and network access to the npm registry. Node and pnpm versions are pinned in files, so do not install other versions.

1. **Node.** Use the version in `.nvmrc` (24.22.1). `package.json` `engines` accepts `>=24.21.0 <25`.
2. **pnpm.** The version is pinned by `packageManager` in the root `package.json` (11.21.0). Enable it with `corepack enable`; do not install pnpm globally and do not use npm or yarn.
3. **Install.** From the repository root:

   ```sh
   pnpm install
   ```

   This also runs two scripts you should know about. `prepare` installs the husky pre-commit hook, which sets `core.hooksPath` to `.husky/_` and runs `lint-staged` (Prettier check and ESLint on staged files). The `apps/api` `postinstall` runs `prisma generate`, which writes the Prisma client to `apps/api/src/generated/prisma` (ignored by git, Prettier and ESLint; never edit it). pnpm fails the install for any build script that `pnpm-workspace.yaml` (`allowBuilds`) has not reviewed.

4. **Environment file.**

   ```sh
   cp .env.example .env
   ```

   `.env` is ignored by git. Every value in `.env.example` is a fake development placeholder. Never put a real secret in `.env.example` or in any other committed file. The API, the worker and the tests need `.env`; Compose only needs it to override its defaults.

5. **Local services.**

   ```sh
   docker compose up -d
   docker compose ps -a
   ```

   `up -d` returns before the services are healthy. Repeat `ps -a` until you see `postgres`, `minio` and `mailpit` as `healthy` and `minio-init` as `Exited (0)` (about 10 to 20 seconds). Do not use `docker compose up -d --wait` for the whole stack: `minio-init` is a one-shot service that exits on purpose, so `--wait` reports failure (exit code 1) even though everything is up. To wait for the two services the tests need, use `docker compose up -d --wait postgres minio`, then `docker compose run --rm --no-deps minio-init`. The services are bound to `127.0.0.1`:

   | Service | Address | Notes |
   | --- | --- | --- |
   | PostgreSQL 18 | `127.0.0.1:55432` | `track_commit_timestamp=on`, `timezone=UTC`. Port 55432, not 5432, so a PostgreSQL on the host does not collide. |
   | MinIO (S3) | `127.0.0.1:9000`, console `9001` | `minio-init` creates the private `workaholyx-attachments` bucket and exits. |
   | Mailpit | SMTP `127.0.0.1:1025`, UI `http://127.0.0.1:8025` | Catches outgoing mail. |

   `docker compose down` stops the stack and keeps the named volumes. Do not add `-v` unless you mean to delete the local database and bucket.

6. **Check.**

   ```sh
   pnpm test
   ```

   A green run means the toolchain, the services and the migrations all work. See [Tests](#6-tests) for what runs.

**Source:** `.nvmrc`, root `package.json`, `pnpm-workspace.yaml`, `.env.example`, `docker-compose.yml`, `.husky/pre-commit`, `.lintstagedrc.json`, `apps/api/package.json`.

## 2. Repository layout

```text
apps/api/                 NestJS 12: one codebase, two entrypoints
  src/main.ts             HTTP entrypoint (the API)
  src/worker.ts           worker entrypoint (jobs); no HTTP layer
  src/app.module.ts       root module of the API
  src/worker.module.ts    root module of the worker
  src/common/             what every module uses (see below)
  src/generated/          Prisma client, generated, ignored by git
  prisma/                 schema.prisma and migrations
  test/                   integration and e2e tests, and test support code
  Dockerfile              API and worker image
packages/contracts/       Zod schemas and inferred types shared with the future frontend
deploy/                   production stack, its local smoke test and the host scripts (section 11)
docs/                     approved design documents, the deployment runbook and this guide
.github/workflows/        CI
```

The API and the worker share domain code (`system-design.md` §3, ADR-0001), so there is one package and two entrypoints rather than two applications.

### The `common` rule

`apps/api/src/common/` holds only what every module needs. Business rules never live there.

| Folder | Holds |
| --- | --- |
| `config` | Environment validation (`config.module.ts`) and the System Design §6.2 constants (`configured-values.ts`) |
| `database` | `PrismaService`, the transaction helper (`transaction.ts`) and the lock-order rules (`lock-order.ts`) |
| `http` | The response envelope interceptor and the exception filter |
| `validation` | The global Zod validation pipe |
| `logging` | The JSON logger and the redaction policy |
| `middleware` | The request ID middleware |
| `health` | The health routes and the worker readiness file |
| `ids` | UUIDv7 generation (`uuidv7()`) and timestamp extraction |

Business modules go in `apps/api/src/modules/<module>/` (service, controller, gateway). None exists yet; see [Adding a module](#12-adding-a-module).

### `packages/contracts`

Zod schemas and their inferred types: the envelope, the cursor pagination meta, the error codes and items, and reusable rules such as `limitedText(max)`, which counts Unicode code points after trimming. Request and response schemas of each module go here too, so the frontend can import the same package later. Its `exports` give TypeScript the source (`src/index.ts`) and Node the build (`dist/index.js`, which the API's `build` script makes first); the API and the worker load that build at runtime, and the image copies it.

**Source:** the folder tree itself, `apps/api/src/app.module.ts`, `apps/api/src/worker.module.ts`, `packages/contracts/package.json`, `system-design.md` §3 and §4.1.

## 3. Commands

Run everything from the repository root. The scripts in `package.json` are the truth; check them before relying on this table.

| Command | What it does | Needs the services? |
| --- | --- | --- |
| `pnpm install` | Installs dependencies, the git hook and the Prisma client | No |
| `pnpm lint` | ESLint over the repository with type-aware rules; fails on any warning | No |
| `pnpm format` | Prettier, write | No |
| `pnpm format:check` | Prettier, check only. Markdown and `docs/` are not formatted. | No |
| `pnpm typecheck` | `tsc --noEmit` in every package | No (the Prisma client must exist: run `pnpm install` first) |
| `pnpm test` | Every package's `test` script: `contracts` and all three `apps/api` Jest projects | Yes |
| `pnpm --filter @workaholyx/api test --selectProjects unit` | Unit tests only | No |
| `pnpm --filter @workaholyx/api test --selectProjects integration` | Integration tests only (also `e2e`) | Yes |
| `pnpm --filter @workaholyx/contracts test` | Contracts tests | No |
| `pnpm --filter @workaholyx/api build` | Compiles the API and the worker to `apps/api/dist` | No |
| `pnpm --filter @workaholyx/api start` | Runs the built API on `PORT` (default 3000) | Yes |
| `pnpm --filter @workaholyx/api start:worker` | Runs the built worker | Yes |
| `pnpm --filter @workaholyx/api migrate` | Applies every pending migration (`prisma migrate deploy`) to `DATABASE_URL` | Yes |
| `pnpm --filter @workaholyx/api run postinstall` | Regenerates the Prisma client after editing `schema.prisma` | No |
| `docker compose up -d` / `down` | Starts / stops the local services | n/a |

Notes:

- `start` and `start:worker` need a prior `build`, and read the root `.env` if it exists. A SIGTERM closes either process with exit code 0.
- Pass Jest arguments **without** `--`: `pnpm --filter @workaholyx/api test --selectProjects unit` works, while `... test -- --selectProjects unit` hands Jest a literal `--`.
- The API `test` script starts Jest with `--experimental-vm-modules`, because NestJS 12 is ESM-only and Jest needs the flag to `require()` it. The `ExperimentalWarning` it prints is expected.
- `pnpm --filter @workaholyx/api spike:prisma` runs the Prisma spike that justified the migration approach; it is not part of normal work.
- A fresh checkout needs the Prisma client before `typecheck` or `build`. `pnpm install` generates it; if you edit the schema or install produced nothing new, run the `postinstall` command above.
- The commit hook runs `lint-staged`. CI sets `HUSKY=0` so installing there does not touch git configuration.

**Source:** root `package.json`, `apps/api/package.json`, `packages/contracts/package.json`, `apps/api/jest.config.ts`.

## 4. Configuration

There are two kinds of configuration, and they are never mixed.

### Environment variables (per deployment)

The API and the worker validate the environment at startup with the same schema. A missing or invalid variable exits with code 1 and a message that names the variable and never its value. For `GOOGLE_CLIENT_ID`, `SMTP_URL` and `MAIL_FROM`, an empty value (`NAME=`) counts as absent.

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `DATABASE_URL` | Yes | | PostgreSQL URL (`postgres://` or `postgresql://`) |
| `S3_REGION` | Yes | | S3 region |
| `S3_BUCKET_ATTACHMENTS` | Yes | | Name of the private attachments bucket |
| `S3_ENDPOINT` | No | provider default | Set locally to MinIO; absent in deployed environments |
| `S3_FORCE_PATH_STYLE` | No | `false` | `true` for MinIO |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | No | | Local MinIO credentials. Set both or neither. Deployed environments use role credentials and set neither. |
| `PORT` | No | `3000` | API listen port (1 to 65535) |
| `TRUSTED_PROXY_ADDRESSES` | No | empty | Comma-separated exact IP addresses (IPv4 or IPv6; no CIDR range, hostname or zone ID) of the reverse proxies whose `X-Request-Id` the API adopts ([section 9](#request-id)). Spaces around entries are ignored. IPv6 is stored in the form Node reports a peer in (`0:0:0:0:0:0:0:1` becomes `::1`), and `::ffff:10.0.0.1` as `10.0.0.1`. An empty entry, a repeated address or an IPv4-compatible IPv6 address (`::1.2.3.4`, the deprecated `::/96` range) is invalid. Empty trusts no proxy. The worker validates it but does not use it. |
| `PUBLIC_ORIGIN` | Yes | | Origin of the web app, used for email links and the origin check. An origin only, written exactly as the browser sends it: scheme, lower-case host and an optional non-default port, with no path, trailing slash, user info, query or fragment. `https`, or `http` only for `localhost`, `127.0.0.1` or `[::1]`. |
| `EMAILED_TOKEN_KEYS` | Yes | | Keys for emailed tokens: comma-separated `<version>:<key>`. A version is 1 to 32767, written without a sign or leading zero, and unique; a key is unpadded base64url of 32 to 64 bytes. The highest version is current; keep an older version until its tokens expire. Spaces around entries are ignored. A secret: an error names the entry's position only. |
| `GOOGLE_CLIENT_ID` | No | | Google web client ID (`<digits>-<lower-case letters and digits>.apps.googleusercontent.com`). Absent: the Google routes answer 404. |
| `SMTP_URL`, `MAIL_FROM` | No | | SMTP server (`smtp://` or `smtps://`, with a host; may hold credentials, a secret) and the sender address (an address only, no display name). Set both or neither. Absent: the worker sends no email and email jobs wait. Locally Mailpit. |

`.env.example` also lists the variables read only by `docker-compose.yml` (`POSTGRES_*`, `MINIO_*`, `MAILPIT_*`) and `NODE_ENV`. Compose has defaults for its own variables, equal to `.env.example`.

The API and worker connect to PostgreSQL at startup. If it is unreachable they exit with code 1 and `Cannot connect to the database: <reason>`, never the URL. Start the services first.

The validator is `apps/api/src/common/config/config.module.ts`. Adding a variable means adding it there, to `.env.example`, to the CI workflow's `integration` job if tests need it, and to this table.

### Configured values (per release)

The values in System Design §6.2 (text limits, attachment limits, session and token lifetimes, operation ID windows, retention, and so on) are constants in `apps/api/src/common/config/configured-values.ts`, except the text limits: they are defined once, as `TEXT_LIMITS` in `packages/contracts/src/text.ts`, so the request schemas and the frontend share them, and `configured-values.ts` takes that same frozen object as `textLimits`. The values are versioned with the code and are **never** environment variables. Code reads them through the injectable `AppConfig` (`config.values`). A test that needs other values replaces the `AppConfig` provider; it never sets an environment variable for them. The request schemas read `TEXT_LIMITS` directly, so that replacement does not change the text limits validation enforces: a test of a text limit uses the §6.2 value. Changing one is a design revision (see [section 13](#13-changes-that-need-the-project-owners-approval)).

**Source:** `apps/api/src/common/config/config.module.ts`, `configured-values.ts`, `packages/contracts/src/text.ts`, `.env.example`, `system-design.md` §6.2.

## 5. Migrations

Every schema change is a Prisma migration in `apps/api/prisma/migrations/`, applied with `pnpm --filter @workaholyx/api migrate`. The schema is `apps/api/prisma/schema.prisma`, and it must match [`erd.md`](erd.md).

Prisma's schema language cannot express everything the ERD requires, so a migration has two parts: the SQL Prisma generates, followed by hand-written raw SQL. Raw SQL covers `CHECK` constraints, partial and expression unique indexes, `DEFERRABLE INITIALLY DEFERRED` constraints and foreign keys, triggers and their functions, and extensions such as `citext`.

The rules (full text, with the reason for each, in [the migrations README](../apps/api/prisma/migrations/README.md)):

1. Declare in `schema.prisma` everything Prisma can express. Raw SQL only adds. Otherwise the next generated migration drops or changes the object.
2. Prisma cannot see deferrability. A migration that creates or recreates a foreign key into the card subtree must end with `ALTER CONSTRAINT ... DEFERRABLE INITIALLY DEFERRED` for it.
3. One migration file, two parts: Prisma's output verbatim, then the raw SQL with a comment naming its ERD section. An extension goes in a Part 0 at the top. Never edit Prisma's part by hand.
4. Never edit a committed migration. Add a new one.
5. Name every raw object explicitly; never rely on PostgreSQL's generated names.

To write one, run these from `apps/api` against your local database:

1. `pnpm migrate`, so the database holds every existing migration.
2. Change `schema.prisma`, then regenerate the client with `pnpm run postinstall`.
3. `pnpm exec prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script` prints Part 1. A `DROP` or `ALTER` of a raw object means rule 1 or 2 was broken.
4. Create `migrations/<YYYYMMDDHHMMSS>_<name>/migration.sql` (UTC timestamp) with Part 1 and Part 2.
5. `pnpm migrate`, then `pnpm exec prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` must print `No difference detected.` Prisma ignores checks, triggers, partial and expression indexes and deferrability, so that output does not prove they exist: the schema tests in section 6 do.

### The schema must match the ERD

`apps/api/test/integration/schema/erd-manifest.ts` lists every table, column (type, nullability, default), enum (values in order), primary key, unique, foreign key (columns, delete action, deferrability), check, index, trigger, function and extension that the ERD asks for, each with the ERD section it comes from. It is written from the ERD, never from the database or from `prisma migrate diff`. `erd-schema.int-spec.ts` compares the migrated catalog with it in both directions and names every object that is missing, extra or different. The only tables allowed beyond the ERD are `harness_counters` (the test harness table, kept by decision of the project owner and revisited at the Backend Gate) and `_prisma_migrations`.

When a migration adds or changes an object, update the manifest from the ERD in the same change. If the ERD does not specify the object, it needs the project owner's approval and a documented ERD revision first (section 13). Never edit the manifest to make a failing test pass; a difference between the database and the ERD is fixed by a new migration. The same test checks that every raw object of the manifest is named in the "Current raw objects" table of the migrations README.

Prisma 7 does not load `.env` itself. `apps/api/prisma.config.ts` loads the root `.env` (variables already in the environment win), and `DATABASE_URL` is read there so that `prisma generate` works without a database.

The runtime image carries no Prisma schema engine and cannot run `migrate`. A deployed environment applies migrations with the migrate image (section 11), its one migration executor; locally, `pnpm --filter @workaholyx/api migrate` runs from a checkout. Integration tests need no separate migrate step: the Jest global setup migrates a template database once per run.

**Source:** `apps/api/prisma/migrations/README.md`, `apps/api/prisma.config.ts`, `apps/api/prisma/schema.prisma`, `apps/api/test/integration/schema/erd-manifest.ts`, `erd.md` §1.1, §5.1, §5.2, §5.4.

## 6. Tests

`pnpm test` runs the `contracts` tests and the three Jest projects of `apps/api`:

| Project | Files | Uses services? | Purpose |
| --- | --- | --- | --- |
| `unit` | `apps/api/src/**/*.spec.ts` | No | Pure logic: validation pipe, lock-order rules, redaction, UUIDv7, config |
| `integration` | `apps/api/test/integration/**/*.int-spec.ts`, `apps/api/src/**/*.int-spec.ts` | PostgreSQL, MinIO | Database guarantees, transactions, health, worker readiness |
| `e2e` | `apps/api/test/e2e/**/*.e2e-spec.ts` | PostgreSQL, MinIO | The real `AppModule` over HTTP: envelope, request ID |
| `contracts` | `packages/contracts/src/**/*.spec.ts` | No | Zod schemas and rules |

The integration and e2e projects read `DATABASE_URL` and the `S3_*` variables from the root `.env`, so `cp .env.example .env` and `docker compose up -d` (wait until the services are healthy) come first.

### How the test databases work

- **Global setup** creates a template database named `workaholyx_test_<8 hex>_template`, applies every migration to it once, and forbids connections to it.
- **Each Jest worker** clones its own database (`..._w<JEST_WORKER_ID>`) from the template on first use. `connectTestDatabase()` in `test/integration/database.ts` returns a Prisma client, a `reset()` that empties every table except Prisma's migration history, and `disconnect()`. Connecting resets the database, so no test file sees rows left by an earlier one; a database cloned just now is already empty and is not reset (no migration inserts rows, so the template holds none).
- **Time limit.** The `integration` and `e2e` projects give every test and hook 30 s (`jest.setTimeout` in `apps/api/test/integration/test-timeout.ts`, which both load through `setupFilesAfterEnv`; Jest 30 ignores `testTimeout` inside a project); `unit` keeps Jest's 5 s default. During full parallel runs one clone took up to 3.4 s and one `TRUNCATE` of every table up to 4.9 s, so a setup that does both could pass the 5 s default. A migration that inserts rows into the template would make a fresh clone non-empty: reset fresh clones again if one ever does.
- **Global teardown** drops every database of the run and fails if any remain. Every name the harness creates or drops must match `workaholyx_test_<8 hex>_...`, so it cannot touch another database.

### Schema tests and fixtures

The database schema has its own integration specs in `apps/api/test/integration/schema/`, one per domain (identity, workspaces, memberships, invitations, cards, card changes, card history, comments, attachments, disputes, deletion and notifications, receipts and jobs), plus `card-subtree.int-spec.ts` (the purge of a card and its subtree), `indexes.int-spec.ts` (every index by name) and `erd-schema.int-spec.ts` (the schema against the ERD manifest, section 5). They run in the `integration` project:

```sh
pnpm --filter @workaholyx/api test --selectProjects integration --testPathPatterns schema
```

- **Raw SQL, not Prisma.** A schema test inserts rows with SQL through a raw `pg` connection, because with Prisma's driver adapter the SQLSTATE is nested and the constraint name is not reliable. `test/support/schema.ts` gives `openSchemaSession(db)`: `expectViolation(sql, params, { code, constraint })` (or `message` for a trigger) fails unless PostgreSQL rejects the statement with exactly that SQLSTATE and constraint or message, and catalog readers (`columns`, `constraints`, `indexes`, `triggers`, `enumValues`) return plain objects. Each constraint has one write PostgreSQL rejects and one it accepts; a deferrable object is also checked in the catalog.
- **Fixtures.** `test/support/fixtures.ts` has one `insert<Entity>` function per ERD entity (`insertUser`, `insertOrganization`, `insertWorkspace`, `insertCard`, `insertCardChange`, `insertAttachment`, `insertDisputeCase`, `insertNotification`, `insertJob`, and so on). Each fills only what the schema needs, generates its UUIDv7 key with the application's generator, accepts overrides, takes any `pg` client (`schema.client`, or a client inside a transaction) and returns the ID. `insertCardSubtree` builds a whole card with one row in every table of its subtree.
- **Services.** The schema specs need the Compose stack like every integration spec. Each Jest worker has its own database, and `db.reset()` empties it between tests.

### Evidence rules

What a test may claim depends on what it ran against:

- A claim about a **database guarantee** (a constraint, a lock, isolation, a trigger) needs a **real PostgreSQL** test. No SQLite, and no mocked ORM or transaction.
- A claim about **concurrency or interleaving** needs explicit barriers (next section) and proof from PostgreSQL that one transaction waits for another, using `pg_locks` or `pg_stat_activity`, plus an inspection of the committed state. Two parallel promises, arbitrary sleeps, mocked transactions, or a 2xx response do not count.
- A claim about an **external effect** (S3, email) needs fault injection: a closed port, a server that accepts and never answers, a stopped dependency. A claim about user-visible recovery needs a real browser test.
- Never weaken, skip or retry a failing test to get green. A flaky test is a defect. Change an existing test's expected result only when a design document says it is wrong.

Test files that exercise a failing dependency do it without stopping a Compose service: PostgreSQL loss is simulated with `ALTER DATABASE ... ALLOW_CONNECTIONS false` plus `pg_terminate_backend`, then restored.

**Source:** `apps/api/jest.config.ts`, `apps/api/test/integration/global-setup.ts`, `global-teardown.ts`, `database.ts`, `apps/api/test/support/schema.ts`, `fixtures.ts`, `apps/api/test/integration/schema/`, `system-design.md` §9.2.

## 7. The barrier helper

`apps/api/test/support/barrier.ts` forces an exact interleaving of two transactions. The transaction helper exposes three named hook points inside every transaction: `beforeLock` (after the lock-order check, before the lock statement), `afterLock` (rows are locked) and `beforeCommit` (work done, before COMMIT). The barrier pauses a transaction at one of them until the test releases it. There are no hooks outside tests.

Pattern, which every concurrency test uses:

1. `installBarrier()` and create checkpoints, each matched by the `label` passed to `runInTransaction` (and optionally attempt, lock level and table).
2. Start transaction A and `await` its checkpoint's `reached`: A now holds its lock and is paused before COMMIT.
3. Start transaction B, let it reach its own checkpoint, release it so it sends its lock statement.
4. `waitUntilBlocked(prisma, pid)` reads PostgreSQL until B's backend is waiting, and returns `blockingPids`. Assert that they name A's backend. This is the proof that B waits; timing is not.
5. Release A. Await both, then assert the committed state with a fresh query.
6. `afterEach(() => barrier.restore())`.

Limits: Prisma rolls back an interactive transaction after 5 s, so do not hold one longer. Only one barrier can be installed at a time. A full usage example is in the comment at the top of `barrier.ts`; the self-test is `test/integration/interleaving.int-spec.ts`.

**Source:** `apps/api/test/support/barrier.ts`, `apps/api/src/common/database/transaction.ts`, ADR-0002, `system-design.md` §4.8.3.

## 8. Response envelope and validation

### Transactions and locks

Business writes run in `runInTransaction(prisma, async ({ tx, lockRows, afterCommit }) => { ... }, { label })` (`common/database/transaction.ts`): READ COMMITTED, with row locks taken only through `lockRows(level, table, ids, mode)`. IDs are sorted before locking. The lock order is organization, workspace, board, card, entity, top-down. A request that goes back up, or upgrades `SHARE` to `UPDATE` at a level, throws `LockOrderError` before any SQL is sent. A deadlock is logged as an error and the transaction is retried once. `afterCommit` callbacks run only after COMMIT succeeds. Never write ad hoc `FOR UPDATE` or `FOR SHARE`.

### The envelope

Every JSON response from the API has the same shape (defined in `packages/contracts/src/envelope.ts`):

```text
{ data, meta, errors, code, status }
```

- `status` repeats the HTTP status.
- `code` is `OK` on success, otherwise a stable error code: `VALIDATION_ERROR` (400), `UNAUTHENTICATED` (401), `FORBIDDEN` (403), `NOT_FOUND` (404) or `INTERNAL_ERROR` (500).
- `errors` is `null` on success, or an array of `{ code, field, message }`. `data` is `null` on failure.
- `meta` appears only on paginated lists: `{ nextCursor, hasMore, limit }`. Pagination is cursor-based, with no page number or total.
- The request ID is the `X-Request-Id` response header, never an envelope field. Socket events and file downloads do not use the envelope.

Handlers return plain data; the global `EnvelopeInterceptor` wraps it. A handler that returns something already shaped like an envelope fails. List handlers return `cursorPage(items, meta)`. Return application DTOs, never ORM records.

Errors become envelopes in the global `HttpExceptionFilter`. It never forwards an exception's message, stack, cause or body: it uses fixed messages per code, and an unsupported status becomes a generic 500. The health routes are the exception to the envelope (see [section 10](#10-health-and-readiness)).

### Validation

A global `ZodValidationPipe` validates body, query and params against the Zod schema the route declares, and passes the **parsed output** to the handler:

```ts
@Post()
create(@Body({ schema: createCardSchema }) body: CreateCardDto) { ... }

@Get(':id')
get(@Param('id', { schema: idSchema }) id: string) { ... }
```

A body, query or param without a schema is a programming error and throws, so no route receives unvalidated input. A failure returns 400 `VALIDATION_ERROR` with one item per failed field. `field` is the path with a prefix, `body.`, `query.` or `params.`, for example `body.title`. Schemas live in `packages/contracts`, and text limits use `limitedText(max)` with the constants from §6.2, never a copied number.

**Source:** `apps/api/src/common/http/`, `apps/api/src/common/validation/zod-validation.pipe.ts`, `apps/api/src/common/database/transaction.ts`, `packages/contracts/src/`, `system-design.md` §4.6 and §4.8.3.

## 9. Logging rules

The API and the worker write newline-delimited JSON to stdout through one logger (`common/logging`). Level is `info`; the service label is `workaholyx-api` or `workaholyx-worker`. Under `NODE_ENV=test` the default logger discards output, so tests that check logs construct their own logger with a capture destination.

### Redaction

The final serialized record is scrubbed recursively. A field whose normalized name (case, underscores and hyphens ignored) is on the protected list (`REDACTED_FIELDS` in `redaction.ts`) keeps its name and has its whole value replaced by:

```text
[REDACTED]
```

The list covers credentials and password aliases, token aliases, cookies and authorization headers, whole `headers`, `body`, `title`, comment, card and file content names, URL, query and parameter fields, and error `message`, `stack` and `cause`.

### What a message must never contain

Redaction works on **field names**. It cannot remove a protected value that is concatenated into `msg`, or stored under a field name that is not on the list. So:

- The message and the `event` of every log call are **fixed operational text**. Never interpolate user input, a URL or query string, a credential, an error's text, or the content of a comment, card, title, description or file.
- To log a failure, use `write(level, fields, event)` with fixed fields (an `event` name, a status, a code), not `logger.error(error)` or a template string containing the error. Raw error message, stack and cause are deliberately unavailable in logs; fixed class labels and outcome codes remain.
- Never put a secret, token, cookie, connection string or content in a log, a test name or a committed file. Redact test output you paste anywhere.

### Request ID

Every request gets an ID (UUIDv7), returned in `X-Request-Id` and added as `requestId` to every log line written during that request, including lines from code that never sees the request object. An incoming `X-Request-Id` is adopted only when the TCP peer's address is listed in `TRUSTED_PROXY_ADDRESSES` ([section 4](#environment-variables-per-deployment)) and the value is 8 to 64 characters of `A-Z`, `a-z`, `0-9`, `.`, `_` or `-`; otherwise a fresh ID is generated. The list is empty by default and in local development, so there every request gets a fresh ID. Each request also writes one completion line: `event: http.request`, with method, matched route template, status, outcome, duration and request ID, and never the URL, query, headers or body.

The completion line is written at `info`, except for a health probe that answered below 500. A probe is `GET` or `HEAD` whose route template is `/health/live` or `/health/ready`: a query string does not change the template, and another method is not a probe. Its line is written at `debug`, so polling healthchecks do not fill the log at the `info` level. A probe answering 5xx, or one the client aborted before it was answered (`outcome: ABORTED`), stays at `info`. Probes still get an ID and the `X-Request-Id` header.

**Source:** `apps/api/src/common/logging/redaction.ts`, `logger.module.ts`, `apps/api/src/common/middleware/request-id.middleware.ts`, `system-design.md` §7.1 and §7.4.

## 10. Health and readiness

### API routes

Both are unauthenticated infrastructure probes, outside the envelope, with `Cache-Control: no-store`.

| Route | Answer |
| --- | --- |
| `GET /health/live` | Always 200 `{"status":"up"}`. Calls no dependency. |
| `GET /health/ready` | 200 `ready`, 200 `degraded` or 503 `unavailable`, with a per-dependency body |

```text
{ "status": "ready" | "degraded" | "unavailable",
  "checks": { "database": C, "storage": C } }     C = { "status": "up" } or
                                                      { "status": "down", "reason": "TIMEOUT" | "UNAVAILABLE" }
```

- PostgreSQL down gives `unavailable` and HTTP **503**, whatever S3 says (`SELECT 1`).
- Only S3 down gives `degraded` and HTTP **200**: boards still work and only uploads and purges are affected (`HeadBucket` on the attachments bucket).
- Each check has a 2000 ms deadline. `TIMEOUT` means the deadline passed; every other failure is `UNAVAILABLE`. No host, port, bucket, credential or error text appears in a response.
- The S3 check needs `s3:ListBucket` on the attachments bucket for the role in a deployed environment.
- `/health/*` is reachable by anyone who can reach the API. Restrict it at the proxy in deployment.

### Worker readiness file

The worker has no HTTP layer, so it reports readiness through a file that a Docker healthcheck reads. The check passes while the file exists and was modified less than 30 s ago:

```text
test -n "$(find /tmp/workaholyx-worker-ready -mmin -0.5)"
```

- It needs a shell (Docker `CMD-SHELL`) and GNU `find`, which the image has. `find` alone is not enough: for a stale file it prints nothing but still exits 0.
- The file exists while the worker is `ready` or `degraded` and is removed when PostgreSQL is down, at startup (so a stale file from a crash never counts) and at shutdown.
- The worker checks at startup and then 5000 ms after the previous check finished; a check takes at most about 2 s. Every check that finds the worker `ready` or `degraded` refreshes the file's modification time, so a worker whose event loop is stuck fails the healthcheck although the file is still there. 30 s allows about four missed refreshes. It is a deployment value, not a configured value of `system-design.md` §6.2.
- When the file is missing, the worker writes it atomically (temporary file, then rename); otherwise it only moves the modification time forward. If the refresh fails, for example because the file was deleted, the same check writes the file again. A failed write logs one `worker.readiness_error` line per check and is retried on the next one.
- The worker writes one `worker.readiness_changed` log line whenever the status changes.
- The container's `/tmp` must be writable; with a read-only root filesystem, mount a tmpfs there. Two workers on one host share the path, so run one per container.

**Source:** `apps/api/src/common/health/`, `system-design.md` §8.2.

## 11. CI and the image

### CI

`.github/workflows/ci.yml` runs on every push and pull request, and when started by hand (`workflow_dispatch`). It uses no stored secret: credentials in it are the same fake development values as `.env.example`, and the run's automatic `GITHUB_TOKEN` has `contents: read` in every job except `publish`, which also gets `packages: write`. Actions are pinned by commit SHA. Jobs, in order:

| Job | Runs |
| --- | --- |
| `checks` | `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, then unit tests: `pnpm --filter @workaholyx/contracts test` and `pnpm --filter @workaholyx/api test --selectProjects unit` |
| `integration` | `docker compose up -d --wait postgres minio`, `docker compose run --rm --no-deps minio-init`, then `pnpm --filter @workaholyx/api test --selectProjects integration e2e` with the `DATABASE_URL` and `S3_*` variables set at job level |
| `image` | For `linux/amd64` and `linux/arm64` (one build per platform): builds the runtime image, runs a smoke test and fails if it contains a `schema-engine*` file, then builds the migrate image. On arm64 it also starts PostgreSQL with `docker compose up -d --wait postgres`, runs the migrate image on the empty database, and checks `prisma migrate status` and the `_prisma_migrations` row count against the migration folders |
| `publish` | Only for a push to `main` or a manual run started on `main`; skipped for every other branch, pull request and manual run. After `image` passed on both architectures: logs in to `ghcr.io` with `GITHUB_TOKEN`, rebuilds the runtime and migrate images for `linux/arm64`, pushes them under the full commit SHA, reads both back and prints their digests and compressed sizes, then logs out (see "Published images") |

CI starts PostgreSQL and MinIO from `docker-compose.yml`, so images and settings are defined once. A change that passes locally with `pnpm lint`, `pnpm format:check`, `pnpm typecheck` and `pnpm test` should pass CI.

### The image

`apps/api/Dockerfile` builds one image with two entrypoints. Build it from the repository root:

```sh
docker buildx build --platform linux/arm64 -f apps/api/Dockerfile -t workaholyx-api:<tag> .
```

| Process | Command | Healthcheck |
| --- | --- | --- |
| API (default) | `node dist/main.js` | `GET /health/ready` |
| Worker | `node dist/worker.js` | `test -n "$(find /tmp/workaholyx-worker-ready -mmin -0.5)"` (shell form; file modified less than 30 s ago, §10) |

- A build without `--target` builds the last stage, `runtime`, which must stay last in the Dockerfile.
- The `image` job tags its images `workaholyx-api:<40-character commit SHA>-<amd64|arm64>` and `workaholyx-migrate:<40-character commit SHA>-<amd64|arm64>` and pushes nothing. Only the `publish` job pushes (see "Published images"). There is no mutable `latest`.
- The image has no `HEALTHCHECK`, because one image serves two processes; the run definition supplies it. It has no `curl`; the API check can use `node -e` with `fetch`.
- The base is the official Node image matching `.nvmrc`, pinned by digest. The process runs as the non-root user `node`.
- The runtime stage skips install scripts, so it holds no Prisma schema engine and cannot run `migrate`. The query compiler is WASM inside `@prisma/client`, so the app needs no engine at runtime.
- `.dockerignore` keeps environment files, repository metadata, documentation, tests and generated output out of the build context. No secret or `.env` belongs in an image; the container reads its configuration from the environment.

### The migrate image

The `migrate` target is the one migration executor of a deployed environment (`system-design.md` §6.1). Build it from the repository root:

```sh
docker buildx build --target migrate --platform linux/arm64 -f apps/api/Dockerfile -t workaholyx-migrate:<tag> .
```

- It holds the same production dependencies as the runtime image, the Prisma CLI they resolve, the schema engine for its target platform, `prisma.config.ts`, `prisma/schema.prisma` and `prisma/migrations`. It has no `dist`, no `.env` and no tests.
- It runs as `node` in `apps/api`. The default command is `prisma migrate deploy` (`node node_modules/prisma/build/index.js migrate deploy`), against `DATABASE_URL` from the environment. It is a one-shot container: it applies the pending migrations and exits.
- The engine is downloaded at build time by the `@prisma/engines` install script for the target platform, with checksum verification. That script does not fail on a failed download, so the build checks the engine itself: exactly one engine, every shared library found, and the engine and the CLI report their versions. The build therefore needs the network to Prisma's binary host; the container does not.
- `CHECKPOINT_DISABLE=1` turns off Prisma's update check, which would otherwise send the CLI version, OS and command to Prisma.

```sh
docker run --rm -e DATABASE_URL workaholyx-migrate:<tag>
docker run --rm -e DATABASE_URL workaholyx-migrate:<tag> node node_modules/prisma/build/index.js migrate status
```

`-e DATABASE_URL` without a value passes the variable from your shell, so the connection string does not appear in the command line. The container must reach PostgreSQL by name: attach it to the database's Docker network, for example `--network workaholyx_default` and the host `postgres:5432` for the local Compose stack.

### Published images

The `publish` job is the only way an image reaches the registry. A release is a `main` commit whose CI run is green, so the job runs only for a push to `main` and for a manual run started on `main` (Actions tab, workflow `CI`, "Run workflow"); everywhere else it is skipped.

| Target | Published as |
| --- | --- |
| `runtime` (API and worker) | `ghcr.io/yerikhowilliamt/workaholyx-api:<40-character commit SHA>` |
| `migrate` (migration executor) | `ghcr.io/yerikhowilliamt/workaholyx-migrate:<40-character commit SHA>` |

- Only `linux/arm64` is published, the architecture of the EC2 host. The tag is the full commit SHA and nothing else: no `latest`, no branch or version tag.
- Provenance and SBOM attestations are off, so each tag points at one image manifest, not an index. Its digest, which the job prints, is the one a deployment pins. The compressed size the job prints is the config plus the layers: what the registry stores and what a first pull downloads.
- The job rebuilds the images from the same commit, base image digest and lockfile as the images the `image` job tested. They are not byte-identical, because build timestamps differ. Re-running the job for the same commit pushes a new digest under the same tag, so a deployment records the digest it pulled.
- The labels `org.opencontainers.image.source` (this repository's URL) and `org.opencontainers.image.revision` (the commit SHA) are set at build time, so `docker inspect` shows the commit an image was built from.
- A package first pushed by a workflow with `GITHUB_TOKEN` is linked to this repository and private like it. Never push these names from a workstation: a package created outside the workflow is not linked, and the workflow's `GITHUB_TOKEN` can then no longer push to it.
- Pulling needs `docker login ghcr.io` with a token that has the `read:packages` scope.
- Creating a package, changing a package's settings (visibility, access) and deleting a package or a version need the project owner's approval.

### Deploying a release

The first deployed environment is one EC2 host. Its runbook is [`deployment.md`](deployment.md) §3: provisioning, host preparation, deploy, rollback, secret rotation and the verification checklist. A release is a `main` commit whose CI run is green, `publish` included; the operator copies that commit's `deploy/` files to the host and runs `deploy.sh` with its SHA.

| File in `deploy/` | Purpose |
| --- | --- |
| `compose.yml` | The production stack (project `workaholyx-ec2`): Caddy, API, worker, PostgreSQL and the one-shot `migrate`. The app images are pinned by commit SHA and digest |
| `Caddyfile` | The public surface: only `GET` and `HEAD /health/live` reach the API, everything else gets 404 |
| `app.env.example` | The variables `compose.yml` reads, with fake values. On the host `deploy.sh` renders `app.env`; a real one is never committed |
| `bootstrap-host.sh` | Prepares a new Amazon Linux 2023 arm64 host: Docker, the Compose plugin checked against its SHA-256, log rotation, the root-only `/srv/workaholyx` |
| `deploy.sh <full SHA>` | Deploys a published release: reads Parameter Store, pulls both images and pins their digests in `app.env`, starts PostgreSQL, runs `migrate` and stops if it fails, then starts Caddy, API and worker and appends the release to `releases.log`. `--dry-run` prints the steps without running them and works anywhere |
| `compose.local.yml`, `smoke-test.sh` | The local smoke test of the production stack: `deploy/smoke-test.sh` builds both images, starts the stack as project `workaholyx-ec2-smoke` and checks routing, published ports, health, request IDs, a graceful stop and database durability. It binds ports 80, 443 and `127.0.0.1:3000` while it runs and removes its project, volumes included, when it exits |

Only the operator runs `bootstrap-host.sh` and `deploy.sh`, on the host, and each run against the environment needs the project owner's approval.

**Source:** `.github/workflows/ci.yml`, `apps/api/Dockerfile`, `.dockerignore`, `deploy/`, `deployment.md`, `system-design.md` §6.1.

## 12. Adding a module

The shape below is the convention for the first business module onward. No module exists yet, so the paths are the plan, not a copy of existing code.

1. **Contracts first.** Add the request schemas (DTOs) and the response models in `packages/contracts`, using the shared envelope, pagination meta, error codes and `limitedText` with a limit from `TEXT_LIMITS`. Add their unit tests there.
2. **Schema.** If the module needs tables, the ERD defines them and a migration adds them (see [section 5](#5-migrations)). A table or column the ERD does not specify needs approval.
3. **Service.** In `apps/api/src/modules/<module>/`, put policy and persistence in a service. Writes use `runInTransaction` with `lockRows` in the documented lock order. Take IDs from `uuidv7()`. Read limits from `AppConfig`, never from literals. Text limits are the exception in tests: replacing `AppConfig` does not change what the request schemas enforce (see [section 4](#4-configuration)).
4. **Controller** (and a socket gateway where the module has one). Declare a Zod schema on every body, query and param. Return plain DTOs; use `cursorPage` for lists. Throw Nest HTTP exceptions with the standard statuses; the filter maps them to codes.
5. **Wire it.** Add the module to `AppModule` (and to `WorkerModule` if jobs use it). `ConfigModule`, `DatabaseModule` and `LoggerModule` are global: inject `AppConfig`, `PrismaService` and `ApiLogger` without importing them.
6. **Tests.** Unit tests for pure logic. Integration tests on real PostgreSQL for every database guarantee. Barrier tests for every concurrency claim. E2E tests for each endpoint against the contracts, including authorization failures and the error envelope.
7. **Regression.** Run `pnpm lint`, `pnpm format:check`, `pnpm typecheck` and `pnpm test`. Every earlier module's tests must still pass.

Code that every module needs goes to `common`; business rules stay in the owning module.

**Source:** `system-design.md` §4.1, §4.6 and §4.8.3, `apps/api/src/common/`, `packages/contracts/src/`.

## 13. Changes that need the project owner's approval

Do not make these changes on your own judgment. Propose them, and wait for the project owner's explicit approval:

- Adding, removing or upgrading any package in any `package.json`, including through a generator such as `pnpm dlx` or `npx`.
- Any schema object (table, column, type, constraint, index, trigger, function) that the ERD does not specify or that differs from it, and any edit to a migration that has already been committed (add a new migration instead).
- Creating, changing or deleting any cloud or external resource (hosting, GitHub repository settings or secrets, DNS, email provider), or spending credit.
- Changing a configured value in System Design §6.2.
- Running any command against a deployed environment: its data, journals, backups or restores.
- Any destructive or irreversible operation: deleting files you did not create, `git reset --hard`, `git clean`, a force push, removing Docker volumes, dropping a database other than a test harness's own, `prisma migrate reset`.
- After the backend is finished and its API is frozen: any change to the v1 API contract (endpoints, `packages/contracts` schemas, error codes, socket events).

Two more rules apply to all changes:

- The product requirements, System Design, ERD and ADRs are approved documents. Never bend a business rule, schema element or configured value to make code easier. If the design looks contradictory, stop and raise it. A change is a documented revision: proposed, approved, versioned and noted in the document. An ADR is never edited except to mark it superseded by a new one.
- Nothing unspecified is enabled. Do not add a user-facing action or permission that the requirements do not specify, and report any security setting the design leaves open (for example CORS, cookie flags, rate limits) together with the value you chose.

## 14. Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `Invalid environment: DATABASE_URL (missing)` or another variable named | `.env` is missing or incomplete. `cp .env.example .env`. |
| `Cannot connect to the database: ...` | The services are not up. `docker compose up -d`, then `docker compose ps -a` until they are healthy. |
| `Integration tests need the Compose PostgreSQL (docker compose up -d): ...` | Same: start the services and check `DATABASE_URL`. |
| `typecheck` or `build` cannot find `src/generated/prisma` | The client was not generated. `pnpm install`, or `pnpm --filter @workaholyx/api run postinstall`. |
| `pnpm install` fails on an unreviewed build script | A new dependency ships an install script. It must be reviewed in `pnpm-workspace.yaml` (`allowBuilds`); adding a dependency needs approval. |
| `pnpm install` times out on the registry | A slow link to the npm registry. Retry; the cache makes later runs fast. |
| Port already in use on `docker compose up` | Something else holds 55432, 9000, 9001, 1025 or 8025. Stop it, or override the port in `.env`. |
| Jest `ExperimentalWarning` about VM Modules | Expected (see [section 3](#3-commands)). |
| Test databases left behind after an interrupted run | Ctrl-C skips the global teardown. With no test run active, list them with `SELECT datname FROM pg_database WHERE datname LIKE 'workaholyx\_test\_%';` and drop each one with `DROP DATABASE "<name>" WITH (FORCE);`. |
| `Exceeded timeout of 30000 ms` in an integration or e2e test | More than 30 s is not a slow setup (clone up to 3.4 s, `TRUNCATE` up to 4.9 s as measured): look for a hang, such as a lock never released or a promise never settled. Do not raise the limit to get green. |
| Two stacks, one host | Compose names the project `workaholyx`, so a second checkout reuses the first one's containers and volumes. Stop the first with `docker compose down`, or set `COMPOSE_PROJECT_NAME` and different ports. |

**Source:** the error messages in `apps/api/src/common/config`, `apps/api/src/common/database/prisma.service.ts` and `apps/api/test/integration/global-setup.ts`; `docker-compose.yml`.
