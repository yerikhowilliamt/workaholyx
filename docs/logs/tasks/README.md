# Task Handoffs

One handoff entry per finished task (or handoff group) and one per phase close, written with the `tasks-writer` skill. Their purpose is to let the next agent session continue without re-reading the codebase or earlier conversations.

## Current status

Update this block every time an entry is added. It is the first thing the next agent reads.

| Item | Value |
| --- | --- |
| Current phase | B1 — Identity, Governance and Jobs ([plan](../../plannings/02-b1-identity-governance.md), [micro-tasks](../../plannings/micro-tasks/02-b1-micro-tasks.md)) |
| Last finished task | B1.14–B1.15, governance schema and lock helpers, stop point closed 2026-10-04 ([entry](2026-10-04-B1.14-B1.15-governance-foundation.md)); TD-001 paid (option A, approved); blind-spot audit findings D-1 (no lock on another organization's workspace) and D-2 (durable first-use marker, approved) fixed; committed on `feature/governance-foundation` |
| Next task | B1.16–B1.19 (handoff group 7, policy, organization and workspace) in a new session; the B1.15 stop point is closed (2026-10-04, see the entry) |
| Blocked on | Nothing for B1.16. Not committed yet: the ERR-020 test fix and review finding R-1 (UUID validation in `lockScope`), both verified. Open for the user, not blocking: schedule the separate B0.6 worker-isolation fix task (option A; recurred in 1 of 3 full runs on 2026-10-04); the local dev database still has the pre-D-2 trigger; open point 2 (no resend-verification action, a PRD FR-01 revision if wanted). B1.22 must refuse invitation acceptance while the address is unverified (point 3) |
| Last updated | 2026-10-04 |

## Index (newest first)

Add every new entry as the **first row** below the header. Do not reorder older rows.

| Date | Task | Entry | Status | Summary |
| --- | --- | --- | --- | --- |
| 2026-10-04 | B1.14–B1.15 | [2026-10-04-B1.14-B1.15-governance-foundation.md](2026-10-04-B1.14-B1.15-governance-foundation.md) | Done | **Stop point (closed 2026-10-04 by the user).** Migration `governance_schema`: seven enums (all values, `card_status` included), seven ERD §2.2 tables, composite FKs, every FK `RESTRICT`, partial UNIQUEs on current episodes and pending invitations (`COALESCE`), named CHECKs, review-policy and promotion-only triggers, Q-01/Q-02/Q-16/Q-18 and six FK indexes; `governance/lock-chains.ts`: four §4.8.3 chains as data (`GOVERNANCE_LOCK_CHAINS`, `acquireLockChain`, four helpers); TD-001 paid (`LEVEL_TABLES`); 316/316 unit, 267/267 integration in 2 of 3 runs (B0.6 flake in the other), new specs 20/20 runs, barrier evidence with 5 negative controls plus 1 for TD-001; ERR-019 |
| 2026-10-04 | B1.12–B1.13 | [2026-10-04-B1.12-B1.13-google.md](2026-10-04-B1.12-B1.13-google.md) | Done | Handoff point; identity complete. `GoogleIdTokenVerifier` port, adapter on `google-auth-library@11.1.0` (approved; certificate source injectable, issuers exactly the two of Google's guide, library errors never logged), fake for tests; `POST /auth/google` (linked subject signs in; new subject with a free address creates a password-less user + identity; a taken address gets 409 `GOOGLE_ACCOUNT_LINK_REQUIRED`, no merge; rotation; per-IP `googleSignIn` 60/15 min; point 3: verified only for a vouched gmail.com or `hd` address, otherwise one `EMAIL_VERIFICATION` email through B1.6); `POST /account/password` (409 `PASSWORD_ALREADY_SET`, no rotation, `PASSWORD_CHANGED`); `POST /account/google-link/start` (10-min `GOOGLE_LINK` token + nonce) and `/complete` (nonce-bound ID token, conditional consume for the same user, identity, rotation, new CSRF token, `SESSION_REVOKED` + `GOOGLE_LINKED`; 409 `GOOGLE_IDENTITY_TAKEN` / `GOOGLE_ALREADY_LINKED`); `GOOGLE_CLIENT_ID` required (fake value); Google test-coverage statement in section 3 (signature, issuer, audience, expiry proven on local keys; real certificate fetch manual); 302/302 unit, 223/223 integration in 3 of 3 runs, new specs 20/20 runs, 9 negative controls; invitation check deferred to B1.22; no ERR or TD |
| 2026-10-03 | B1.9–B1.11 | [2026-10-03-B1.9-B1.11-csrf-ratelimit-password-reset.md](2026-10-03-B1.9-B1.11-csrf-ratelimit-password-reset.md) | Blocked | Handoff point. Origin allow-list (`ALLOWED_ORIGINS`, required; `Origin`, else `Referer`; `null` refused; every method but GET/HEAD/OPTIONS; 403 `ORIGIN_NOT_ALLOWED`; no CORS headers) and derived CSRF token (`X-CSRF-Token` = HMAC(K[v], "CSRF" ‖ sessionId), non-public routes, 403 `CSRF_TOKEN_INVALID`, returned by login and `/me`); in-memory fixed-window rate limits (per IP for public routes via the trusted-proxy rule and IPv6 /64, per account otherwise; 429 `RATE_LIMITED` + `Retry-After`; values and arithmetic in section 3); password reset request/confirm (1 h token, job only for password accounts, conditional consume, other reset tokens consumed, all sessions revoked) and change (rotation, other sessions revoked); sign-in now locks the credential (approved); 288/288 unit, 190/190 integration, new specs 20/20 runs, 5 negative controls; no ERR or TD; revised 2026-10-04 after a blind-spot audit: a login carrying a live session needs its CSRF token, a full rate-limit table keeps refusing buckets; 290/290 unit, 191/191 integration in 4 of 5 runs (the other: both B0.6 worker-isolation tests timed out, flaky, decision needed), 2 negative controls |
| 2026-10-03 | B1.6–B1.8 | [2026-10-03-B1.6-B1.8-registration-sessions.md](2026-10-03-B1.6-B1.8-registration-sessions.md) | Done | Handoff point. Registration (one transaction: user, Argon2id credential, 24 h `EMAIL_VERIFICATION` token, `SEND_EMAIL` job; taken address → same 202, nothing written) and verification (conditional consume, one generic `INVALID_TOKEN`); `SecurityEventPublisher` port, seven strict §5.4.4 events, post-commit helper, log and capturing adapters; sessions (256-bit secret, SHA-256 verifier, 30 d absolute, 7 d idle, 5 min `last_seen_at` throttle, rotation on sign-in, `revokeAllExcept`), login with dummy hash and rehash, logout behind the guard, `GET /me`, global default-deny guard with `@Public()`; cookie `__Host-workaholyx_session` Secure/HttpOnly/SameSite=Lax/Path=/; B1.5 stop point cleared; 224/224 unit, 146/146 integration, new specs 20/20 runs, 8 negative controls; ERR-018; open point 2 reported |
| 2026-10-03 | B1.5 | [2026-10-03-B1.5-argon2id-hasher.md](2026-10-03-B1.5-argon2id-hasher.md) | Done | **Stop point.** `PasswordHasher` port + `Argon2PasswordHasher` on `argon2@0.45.1` (approved; prebuilds inside the package, so `--no-optional` keeps them: ERR-015 settled, Dockerfile and CI unchanged; `allowBuilds: argon2: false`); PHC written in reference `m,t,p` order (ERR-017), only that form accepted, verify ceiling, NFKC; benchmark on `linux/arm64` native, 2 GiB, 2 CPU: proposed m=19456 KiB, t=3, p=1 (p95 66 ms, burst of 4 198 ms, peak 91 MiB), above the OWASP floor, timings a lower bound for t4g; password bounds 15–128 code points proposed for B1.6; 25 new unit tests, 6 mutation controls; 202/202 unit, 96/96 integration; contents check and amd64 smoke replayed (Rosetta), arm64 builds and loads the hasher, missing-prebuild negative control; GitHub not yet run |
| 2026-10-01 | B1.1–B1.4 | [2026-10-01-B1.1-B1.4-jobs-email-foundation.md](2026-10-01-B1.1-B1.4-jobs-email-foundation.md) | Done | Identity tables (citext, CHECKs, `ON DELETE RESTRICT`) and `jobs` (Q-14 partial and Q-15 expression index) in two migrations; `enqueueJob` in the caller's transaction (strict per-type schemas, identifiers-only guard, idempotency key) and `claimJobs` (`SKIP LOCKED`, proven with barrier + `pg_locks`); `JobRunner` with lease fencing, capped backoff to `DEAD`, expired-lease reclaim, graceful stop; D-21 token derivation, SMTP adapter (`nodemailer@10.0.13`, approved), `SEND_EMAIL`/`AUTH_TOKEN`; Mailpit in CI; `pg_xact_commit_timestamp` test (B0 gap); 177/177 unit, 96/96 integration, 20/20 runs, 7 negative controls; ERR-016; CI change not yet run on GitHub, image smoke at process level only (file date from the task prompt, work done 2026-10-02) |
| 2026-10-02 | B0 | [2026-10-02-B0-phase-close.md](2026-10-02-B0-phase-close.md) | Phase closed | Template C: gate rules 1–5 pass (6–7 N/A), definition of done passes; B0.12 now proven on GitHub (runs 36603523334, 36743485512: smoke on Linux and arm64 build under QEMU), its failing-test criterion accepted on local evidence (user, option b); three consecutive runs 149/149 unit and 49/49 integration; fresh `git clone` passes; gap: no test for `pg_xact_commit_timestamp` since the spike was deleted, to be added at the start of B1 (user, option a); actual hours not measured, B1 estimate unchanged at 90–130 h |
| 2026-09-30 | B0.13 | [2026-09-30-B0.13-developer-guide.md](2026-09-30-B0.13-developer-guide.md) | Done | `docs/guide.md` (13 sections: fresh-clone setup, layout, commands, configuration and the §6.2 constants, migrations and raw SQL, test types, barrier helper, logging and redaction, health and readiness, contracts and the error envelope, adding a module, CI and the image; says CI has not run on GitHub); `prisma:generate` after install documented, no script added (user chose option a); `AGENTS.md` verified against the repository (3 small edits, all seven gates present); replay of the guide on a clean copy: `pnpm test` 149/149, lint, format check, typecheck exit 0, integration 49/49, drift check clean; documentation-only, no new tests (N/A); handoff point for B0.12–B0.13, actual hours not measured (about 2 h for this task); no ERR or TD created |
| 2026-09-29 | B0.12 | [2026-09-29-B0.12-ci-pipeline.md](2026-09-29-B0.12-ci-pipeline.md) | Partial | GitHub Actions `ci.yml` (install → Prisma client → lint → format check → typecheck → unit → Compose PostgreSQL + MinIO → integration → `migrate:diff`; then amd64 smoke and amd64+arm64 image with immutable `sha-` tag, not pushed) and `apps/api/Dockerfile` (production dependencies only, `--no-optional`, non-root, no `.env`); actions pinned to SHAs; replay on a clean copy passes (149/149 unit, 49/49 integration), 3 negative controls, both platforms build, smoke passes; **not yet run on GitHub** (push needs the user's instruction); ERR-014, ERR-015; revised 2026-09-30 after a blind-spot audit: PostgreSQL settings asserted, image-contents check fails when it cannot list packages, worker and its healthcheck in the smoke test, timeouts on the refuse-to-start checks, no cancel on `main`; each change replayed with a negative control; PR tag/merge-SHA question left to DT |
| 2026-09-28 | B0.11 | [2026-09-28-B0.11-health-readiness.md](2026-09-28-B0.11-health-readiness.md) | Done | `GET /health/live` and `/health/ready` (200 `ready`/`degraded`, 503 `not_ready`; PostgreSQL required, S3 degraded-only per System Design §8.2; body is `up`/`down` only, no host, credential or provider text); worker readiness file + `worker-healthcheck` exit code; `@aws-sdk/client-s3@3.1142.0` (pnpm added a `minimumReleaseAgeExclude` for it, needs review); ERR-013 (`connectionTimeoutMillis` so a silent database cannot block shutdown); 149/149 unit, 46/46 integration, 20/20 runs, 7 negative controls, manual run against Compose; handoff point for B0.9–B0.11 (file date from the task prompt, work done 2026-09-29); revised 2026-09-29 after a blind-spot audit: the worker healthcheck needs the same env as the worker when the path is only in `.env` (documented in AGENTS.md and `.env.example`, proven by a test), 3 worker-process integration tests (boot with PostgreSQL down then recover, SIGTERM on a hung PostgreSQL, env-file path); 149/149 unit, 49/49 integration |
| 2026-09-26 | B0.10 | [2026-09-26-B0.10-structured-logging.md](2026-09-26-B0.10-structured-logging.md) | Done | pino 10.3.1 + nestjs-pino 5.2.1 + pino-http 11.0.0; JSON logs for API and worker; request ID (UUIDv7, `x-request-id` trusted only from `TRUSTED_PROXY_ADDRESSES`) in every request line, the envelope and a response header, middleware mounted before the body parser; key-based redaction at any depth plus a per-line destination pass (ERR-012); completion line with `errorCode` and `responseTime`; 91/91 unit, 38/38 integration, 20/20 runs, 4 negative controls (file date from the task prompt, work done 2026-09-28); revised 2026-09-29 after a blind-spot audit: binary data serialized in child bindings and `err` properties is redacted (ERR-012 follow-up), ERD column `reason` and `rawHeaders` redacted, request ID proven after `await`; 97/97 unit, 4 negative controls, integration not re-run (Docker down) |
| 2026-09-27 | B0.9 | [2026-09-27-B0.9-contracts-validation-errors.md](2026-09-27-B0.9-contracts-validation-errors.md) | Done | `packages/contracts` with the error envelope schema (Zod 4.6.5); global `SchemaValidationPipe` (body/params via `schemaDto`, fails closed without a schema) and `ErrorEnvelopeFilter` (400 `VALIDATION_FAILED` with field issues, generic 500); interim server-side requestId; 10 real-HTTP tests, 20/20 runs, 3 negative controls; ERR-010; revised 2026-09-27 after a blind-spot audit: body-parser 4xx (413/415) keep their status instead of 500 (ERR-011), deliberate 5xx kept, `schemaDto`-typed query fails closed, async schemas, urlencoded parser reported for B1; 65/65 unit, 20/20 runs, 4 negative controls |
| 2026-09-26 | B0.8 | [2026-09-26-B0.8-barrier-helper.md](2026-09-26-B0.8-barrier-helper.md) | Done | Test-only `Barrier` with named checkpoints on the B0.7 hooks (monotonic state per ERR-008, inert outside tests); self-test: B proven waiting on A via `pg_stat_activity`/`pg_blocking_pids`/`pg_locks`, committed value checked; 34/34 in 20 of 20 runs, negative control fails; handoff point for B0.5–B0.8; revised 2026-09-26 after a blind-spot audit: `track()` fails `reached()` fast, `beforeLock`/deadlock-retry/negative-control tests, ESLint blocks production imports of `src/testing/`; 38/38 in 20 of 20 runs |
| 2026-09-25 | B0.7 | [2026-09-25-B0.7-transaction-helper.md](2026-09-25-B0.7-transaction-helper.md) | Done | `runInTransaction`: READ COMMITTED, sorted top-down `lockRows` (upward and SHARE→UPDATE rejected), one logged deadlock retry (ADR-0002), post-commit callbacks, hook points; `sqlState` for both error shapes; revised 2026-09-26: IDs sorted across requests within a level, a caught SQL error no longer reports a silent rollback as success (ERR-009); 21 real-PostgreSQL tests, 20/20 runs, 6 negative controls |
| 2026-09-25 | B0.6 | [2026-09-25-B0.6-jest-db-per-worker.md](2026-09-25-B0.6-jest-db-per-worker.md) | Done | Jest `unit`/`integration` projects; migrated template cloned per worker, dropped at teardown; `resetDatabase`; cross-worker rendezvous proves isolation (20/20 runs after the ERR-008 fix, fails in band); per-run prefix with advisory lock; automatic reset before every test; ERR-007, ERR-008 |
| 2026-09-25 | B0.5 | [2026-09-25-B0.5-prisma-bootstrap-uuidv7.md](2026-09-25-B0.5-prisma-bootstrap-uuidv7.md) | Done | Prisma 7.10.0 in `apps/api`, `harness_counters` migration with raw CHECK, `pnpm migrate`, drift check, migration README; in-house UUIDv7; all criteria pass; `spikes/prisma` deleted; ERR-006 |
| 2026-09-25 | B0.4 | [2026-09-25-B0.4-persistence-spike.md](2026-09-25-B0.4-persistence-spike.md) | Done | Prisma 7.10.0 + adapter-pg spike: 10/10 capabilities pass (24 tests, 10 stable reruns); generated migrations spare raw objects if plain UNIQUEs are declared with `map:`; ERR-004, ERR-005 |
| 2026-09-25 | B0.3 | [2026-09-25-B0.3-api-worker-skeleton.md](2026-09-25-B0.3-api-worker-skeleton.md) | Done | NestJS 12 (ESM) API + worker entrypoints with shutdown hooks; §6.2 values as a frozen versioned constant; env validation; Jest 30 (ESM) brought forward; ERR-003 |
| 2026-09-25 | B0.2 | [2026-09-25-B0.2-local-infrastructure.md](2026-09-25-B0.2-local-infrastructure.md) | Done | Compose: PostgreSQL 18.6 (commit timestamps, UTC), Chainguard MinIO pinned by digest + bucket bootstrap, Mailpit; localhost-only ports; ERR-002 |
| 2026-09-25 | B0.1 | [2026-09-25-B0.1-workspace-tooling.md](2026-09-25-B0.1-workspace-tooling.md) | Done | pnpm workspace, strict TS, ESLint/Prettier, pinned Node 24.21.0 / pnpm 11.21.0, husky + lint-staged hook |

*Status values:* `Done` (acceptance criteria verified), `Partial` (some criteria unverified; the entry says which), `Blocked` (needs a decision; the entry says which), `Phase closed` (gate passed), `Gate failed`.

## Writing an entry

**File name:** `YYYY-MM-DD-<task-id>-<short-slug>.md`

- A single task: `2026-09-25-B0.1-workspace-tooling.md`
- A handoff group: `2026-09-27-B0.5-B0.8-persistence-test-harness.md`
- A phase close: `2026-10-08-B0-phase-close.md`

**Steps:**

1. Write the entry file using the structure below.
2. Add its row at the **top** of the index.
3. Update the **Current status** block.
4. If the task created error or tech-debt entries, list their IDs in section 8 of the handoff.

**Rules:**

- "Done" means verified by tests or an explicit check, not "code written". Say "implemented, not tested" when that is the truth.
- Record the *why* of decisions that the diff does not show.
- Scope the entry to its task. Link to plans and design documents instead of restating them.
- Include actual hours spent when known; phase-close entries must include them, because the plan is re-estimated from them.
- Paste real failing test output in short form when something is not done; never describe a failure as a success.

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
