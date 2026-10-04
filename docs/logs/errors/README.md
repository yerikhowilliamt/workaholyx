# Error Log

Engineering failures recorded for learning, written with the `error-writer` skill. Each entry explains the wrong assumption behind a bug, how it was found, and what prevents it from happening again. It is not a bug tracker: open, unfixed defects belong in the task handoff (as blockers) or in tech debt, not here.

## What deserves an entry

Log it when at least one is true:

- The root cause was a wrong mental model of a library, framework, PostgreSQL, Socket.IO, S3 or the design itself.
- It was a concurrency, locking, transaction, timing or ordering problem.
- It broke a design guarantee (authorization, dispute timeliness, receipts, deletion, restore), even briefly in a test.
- It took real diagnosis effort, or the same pattern may exist elsewhere in the codebase.
- A test was flaky and the cause was found.

Do not log typos, obvious syntax errors or trivial mistakes unless explicitly asked.

## Index (newest first)

Add every new entry as the **first row** below the header.

| ID | Date | Severity | Task | Entry | Lesson (one line) |
| --- | --- | --- | --- | --- | --- |
| ERR-020 | 2026-10-04 | Minor | B0.7 test, found after B1.15 | [ERR-020-deadlock-retry-test-races-woken-partner.md](ERR-020-deadlock-retry-test-races-woken-partner.md) | Rolling back a row-lock holder does not hand the row to its waiter; a new locker can take it first, so a test that expects the next owner after an abort must await that owner |
| ERR-019 | 2026-10-04 | Minor | B1.14 | [ERR-019-adapter-drops-trigger-constraint-name.md](ERR-019-adapter-drops-trigger-constraint-name.md) | `@prisma/adapter-pg` passes on only the SQLSTATE and message, so a trigger's `RAISE … USING CONSTRAINT` name never reaches the application; recognise triggers by SQLSTATE and message |
| ERR-018 | 2026-10-03 | Minor | B1.8 | [ERR-018-nest-not-found-catch-all-in-express-router.md](ERR-018-nest-not-found-catch-all-in-express-router.md) | Nest registers its 404 handler as a `{/*splat}` route on every method, so the Express router stack is not a list of application routes; a route-enumerating test must exclude it explicitly and keep a 404 test |
| ERR-017 | 2026-10-03 | Minor | B1.5 | [ERR-017-argon2-package-phc-parameter-order.md](ERR-017-argon2-package-phc-parameter-order.md) | `argon2@0.45` encodes PHC parameters as `m,p,t`, which the reference libargon2 decoder rejects; write the stored hash in the reference `m,t,p` order and check encodings against the reference decoder |
| ERR-016 | 2026-10-02 | Minor | B1.4 | [ERR-016-log-field-silently-redacted-by-suffix.md](ERR-016-log-field-silently-redacted-by-suffix.md) | The redaction list matches name patterns (`…reason`, `…title`, `*token*` …); a diagnostic log field with such a name is silently `[Redacted]`, so check new field names against `isRedactedKey` and assert logged values in tests |
| ERR-015 | 2026-09-29 | Minor | B0.12 | [ERR-015-prod-install-still-pulls-prisma-cli.md](ERR-015-prod-install-still-pulls-prisma-cli.md) | `--prod` keeps what a production dependency pulls through an optional peer (`@prisma/client` → `prisma`, Studio, react); install with `--no-optional` and check the built image's contents |
| ERR-014 | 2026-09-29 | Minor | B0.12 | [ERR-014-fresh-clone-lint-needs-generated-prisma-client.md](ERR-014-fresh-clone-lint-needs-generated-prisma-client.md) | Type-aware lint and typecheck need the git-ignored Prisma client; run `prisma:generate` after install on a fresh clone, and replay pipelines on a clean copy |
| ERR-013 | 2026-09-29 | Major | B0.11 | [ERR-013-pg-pool-hung-connect-blocks-disconnect.md](ERR-013-pg-pool-hung-connect-blocks-disconnect.md) | `pg` waits forever to connect by default; set `connectionTimeoutMillis` or `$disconnect()` blocks shutdown on a server that accepts TCP and stays silent |
| ERR-012 | 2026-09-28 | Critical | B0.10 | [ERR-012-pino-child-bindings-skip-log-formatter.md](ERR-012-pino-child-bindings-skip-log-formatter.md) | pino's `formatters.log` misses child bindings; redact the finished line at the destination and test every path into a line; follow-up 2026-09-29: recognize binary in its serialized JSON form |
| ERR-011 | 2026-09-27 | Major | B0.9 | [ERR-011-body-parser-errors-not-http-exceptions.md](ERR-011-body-parser-errors-not-http-exceptions.md) | Nest converts only `SyntaxError`/`URIError` to `HttpException`; map body-parser `http-errors` 4xx yourself or they become 500s |
| ERR-010 | 2026-09-27 | Minor | B0.9 | [ERR-010-tsc-build-trusts-buildinfo-outside-outdir.md](ERR-010-tsc-build-trusts-buildinfo-outside-outdir.md) | `tsc --build` trusts a buildinfo that outlives deleted output; keep `tsBuildInfoFile` under `outDir` |
| ERR-009 | 2026-09-26 | Critical | B0.7 | [ERR-009-caught-sql-error-silent-rollback.md](ERR-009-caught-sql-error-silent-rollback.md) | COMMIT on an aborted transaction rolls back without an error; check the transaction is not aborted before reporting success |
| ERR-008 | 2026-09-25 | Major | B0.6 | [ERR-008-rendezvous-final-signal-deleted-before-seen.md](ERR-008-rendezvous-final-signal-deleted-before-seen.md) | A barrier's last signal must outlive every waiter, or waiters must accept a later state that implies it |
| ERR-007 | 2026-09-25 | Minor | B0.6 | [ERR-007-jest-esm-global-setup-imports-not-transformed.md](ERR-007-jest-esm-global-setup-imports-not-transformed.md) | Jest ESM `globalSetup` imports are resolved by Node, not ts-jest; main-process hooks import only packages or `dist/` |
| ERR-006 | 2026-09-25 | Minor | B0.5 | [ERR-006-pg18-not-null-constraints-in-catalog.md](ERR-006-pg18-not-null-constraints-in-catalog.md) | PostgreSQL 18 stores NOT NULL as `pg_constraint` rows (`contype = 'n'`); filter them in catalog assertions |
| ERR-005 | 2026-09-25 | Minor | B0.4 | [ERR-005-prisma-commit-error-shape.md](ERR-005-prisma-commit-error-shape.md) | A COMMIT-time error rejects `$transaction` with a bare `DriverAdapterError`; read SQLSTATE from both shapes |
| ERR-004 | 2026-09-25 | Major | B0.4 | [ERR-004-prisma-migrate-drops-deferrable-unique.md](ERR-004-prisma-migrate-drops-deferrable-unique.md) | Prisma Migrate drops a raw UNIQUE it could express; declare it with `@@unique(..., map:)` and review generated SQL for DROP |
| ERR-003 | 2026-09-25 | Major | B0.3 | [ERR-003-worker-sigterm-before-shutdown-hooks.md](ERR-003-worker-sigterm-before-shutdown-hooks.md) | A Nest application context runs bootstrap hooks before `enableShutdownHooks()`; start worker work explicitly after it |
| ERR-002 | 2026-09-25 | Major | B0.2 | [ERR-002-compose-volume-name-collision.md](ERR-002-compose-volume-name-collision.md) | A Compose volume name can silently reuse an older project's data; check `docker volume ls` before the first `up` |
| ERR-001 | 2026-09-25 | Major | B0.1 | [ERR-001-lint-staged-diff-stages-files.md](ERR-001-lint-staged-diff-stages-files.md) | lint-staged runs `git add` in every mode; verify hooks by running the task commands directly |

*Severity is impact-based:* `Critical` (would break a design guarantee or lose/expose data), `Major` (wrong behavior or blocked progress), `Minor` (limited impact, useful lesson).

## Writing an entry

**ID:** `ERR-NNN`, sequential, never reused (`ERR-001`, `ERR-002`, …).
**File name:** `ERR-NNN-<short-slug>.md`, for example `ERR-001-prisma-interactive-tx-timeout.md`.

**Steps:**

1. Take the next free ID from the top of the index.
2. Write the entry using the structure below.
3. Add its row at the **top** of the index.
4. Reference the ID in the task handoff where it happened.

**Rules:**

- Root cause, not symptom. "The test failed" is a symptom; "the second transaction read a stale row because the lock was taken after the read" is a root cause.
- Keep **Fix Applied** (what changed) separate from **Lesson Learned** (what to think differently next time).
- If the pattern may exist elsewhere, say where.
- Paste error messages verbatim but strip secrets, tokens, connection strings and user content.

## Entry structure (mirrors `error-writer`)

```markdown
# Error Log: ERR-NNN — <Short Descriptive Title>

**Date:** YYYY-MM-DD
**Context:** <phase, task ID, module>
**Severity:** Critical | Major | Minor

## 1. Symptom
What was observed: error message, stack trace or incorrect behavior, verbatim where possible.

## 2. Root Cause
Why it happened, clear enough for someone who never saw the bug.

## 3. How It Was Found
How the root cause was diagnosed.

## 4. Fix Applied
What changed, with file references or commit.

## 5. Lesson Learned
The wrong assumption or missing check behind it.

## 6. Prevention
Concrete measures (test, lint rule, helper, review item). If none applies, say so.
```
