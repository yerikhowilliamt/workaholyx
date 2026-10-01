# Micro-Task Plan: Backend Gate (BG)

## 1. Scope

This plan breaks down the [Backend Gate](../07-bg-backend-gate.md) of the [implementation plan](../README.md) into micro-tasks. Scope is **backend-only**: full regression, schema conformance with the ERD, the client compatibility guard, V-15, the V-13 API baseline, query plans, the security pass, the requirement traceability audit, and the frontend integration contract with the API v1 freeze. No browser tests, no public release (FV), no frontend code: the gate exists so that frontend work can start afterwards.

Task IDs use the `BG.N` form. BG starts after B5 is closed (the B5 phase-close entry in `docs/logs/tasks/`). Unlike B1–B5, most tasks here audit and prove; a few add code (the compatibility guard, the V-15 and V-13 harnesses, the schema check and the contract manifest), and fixes found by an audit are separate approved steps.

**Rules that apply to every task below** (the rules of the B1–B5 micro-task plans, §1 of each, still apply):

- **Order matters.** The contract is frozen last, so security fixes, index decisions and the compatibility guard are in v1 before it is locked. After BG.11, every change to endpoints, `packages/contracts` schemas, error codes or socket events outside a task's Scope is AGENTS.md gate 7.
- **A defect found by an audit is not fixed inside the audit task.** It is reported with its evidence; the fix is a separate step the user approves, with its own test, and the audit is re-run afterwards.
- **Flaky means defective.** A test that fails once in a series is a race or a timing dependency; find the cause, record it in `docs/logs/errors/`, and never add a retry (phase plan §3).
- **Approval gates that can arise here:** gate 2 (an index change from query plans, a schema difference from the ERD), gate 5 (any run on the deployment-track host), gate 1 (a package, none expected). Each task names its gate items.

### Decisions on the open points (settled 2026-10-01)

On 2026-10-01 the user chose the proposed default for both. The tasks below refer to them as decisions 1 and 2.

| # | Point | Where | Decision |
| --- | --- | --- | --- |
| 1 | The phase plan says the API "is versioned and frozen as v1" but no earlier phase defines how a version appears on the wire. | BG.10, BG.11 | A global `/v1` path prefix on every route except the health endpoints (monitoring and the proxy keep their paths), applied in BG.10 while no client exists yet, plus the compatibility version of BG.3 for deployments. The contract document carries the same version. |
| 2 | V-13 may run on the deployment-track host (gate 5) or locally with the same limits. | BG.6 | Locally on Compose with Docker limits that reproduce the deployment topology (one API process, the worker and PostgreSQL within 2 GB in total). A run on the DT host is optional and asked for separately. |

## 2. Sequencing Overview

Sizes: S about 2–3 hours, M about 4–5, L about 6–8. The phase estimate (30–50 focused hours) stays in the phase plan.

1. **Baseline.** BG.1 (regression × 3) → BG.2 (schema conformance).
2. **Compatibility and resilience.** BG.3 (compatibility guard) → BG.4 (V-15: migration, rollback and old clients) → BG.5 (V-15: shutdown and forced kill).
3. **Load and plans.** BG.6 (V-13, **stop point** on missing updates or contention) → BG.7 (query plans, **stop point** for any index change).
4. **Security and coverage.** BG.8 (security pass, **stop point** on any open critical or high finding) → BG.9 (traceability).
5. **Contract.** BG.10 (integration contract, **stop point** for the user's review) → BG.11 (freeze v1) → BG.12 (estimates and gate checklist).

| Handoff group | Tasks | Size |
| --- | --- | --- |
| 1. Baseline | BG.1–BG.2 | M, M |
| 2. Compatibility and V-15 | BG.3–BG.5 | M, M, M |
| 3. V-13 (stop point) | BG.6 | L |
| 4. Query plans (stop point) | BG.7 | M |
| 5. Security (stop point) | BG.8 | L |
| 6. Traceability | BG.9 | M |
| 7. Contract (stop point) | BG.10 | L |
| 8. Freeze and gate checklist | BG.11–BG.12 | M, S |

**No package is expected in BG.** The contract manifest uses Zod 4's built-in JSON Schema output; the load driver is the one from B3.11.

## 3. Backend Micro-Tasks

### A. Baseline

### [BG.1] Full regression, three times in a row

- **Scope (do exactly this):** Run every unit, integration, concurrency and process test from B0–B5 on a clean database, three times in a row, locally and in CI (three consecutive workflow runs on one commit). Record each run's counts and duration.
- **Depends on:** B5 closed.
- **Do NOT touch:** any test's expected result, retries, or timeouts as a fix (a failure is a defect handled outside this task).
- **Acceptance criteria:** six green runs (three local, three CI) on one commit, with their output summarized in the handoff; any failure is listed with its output, an `ERR` entry, and the run stops counting until the fix is approved and the series restarts.
- **Notes:** Gate criterion 1.

### [BG.2] Schema conformance with the ERD

- **Scope (do exactly this):** Add a check that reads the migrated schema from the PostgreSQL catalogs (tables, columns with type, nullability and default, primary and unique keys including partial, expression and deferrable ones, foreign keys with their delete behavior and deferrability, CHECK definitions, indexes with predicates, triggers, enum types with their values in order) and compares it with a checked-in manifest written from ERD §2–§5, including every object staged across phases ([README §7](../README.md)).
- **Depends on:** BG.1.
- **Do NOT touch:** migrations (a difference is resolved by a new migration with gate 2 approval, or by an ERD revision if the ERD is wrong, never silently).
- **Acceptance criteria:** the check passes on a freshly migrated database; it fails when a test migration drops a CHECK or adds an enum value (negative controls); every difference found is listed with its ERD section and resolution.
- **Notes:** Gate criterion 8. Keep the manifest next to the check so later schema work updates both.

### B. Compatibility and V-15

### [BG.3] Client compatibility guard (D-10)

- **Scope (do exactly this):** Commands carry the client's API compatibility version in a request header. The server holds the supported range in the configuration module and refuses a command from an incompatible client with a stable error code (`CLIENT_OUTDATED`, the `docs/design.md` §5.2 "Client outdated" state); reads and `reconcile` keep working so an outdated client can settle unknown operations and preserve drafts before it reloads (System Design §6.1). A missing header is treated as incompatible. Add the header and the code to `packages/contracts`.
- **Depends on:** BG.2.
- **Do NOT touch:** command logic, receipts (a refused command creates no receipt).
- **Acceptance criteria:** a compatible command runs; an incompatible or missing version is refused with the code and creates no receipt; `reconcile` and reads answer an outdated client; the supported range comes from configuration and a test changes it through the provider.
- **Notes:** The header name and the version scheme are reported choices. The guard is part of the v1 contract (phase plan §2).

### [BG.4] V-15: compatible migration, rollback and old clients

- **Scope (do exactly this):** Rehearse a compatible rollback with real images: migrate a database to the current release, start the previous release's API image (the image of the B4 phase-close commit) against it, and run a smoke suite of reads and commands; then switch back. Show that an old client (previous compatibility version) gets `CLIENT_OUTDATED` for commands after an incompatible bump and can still reconcile, and that a compatible bump changes nothing for it.
- **Depends on:** BG.3.
- **Do NOT touch:** committed migrations, deployed environments (gate 5).
- **Acceptance criteria:** the previous image serves the smoke suite on the migrated database (or the incompatibility is reported with the migration that causes it and an expand-migrate-contract fix proposed); old-client behavior matches the guard; the procedure is written so DT and FV can repeat it.
- **Notes:** System Design §6.1: rollback means restoring a compatible application release, not an older database.

### [BG.5] V-15: graceful shutdown and forced kill

- **Scope (do exactly this):** On the Compose stack with the built images, prove: SIGTERM (`docker stop` within its timeout) during an in-flight command finishes or never starts it, and its receipt agrees with the database; sockets close before the database pool; a worker stopped mid-job drains or leaves the job reclaimable. SIGKILL during a command transaction leaves no partial state, and `reconcile` returns `NOT_APPLIED`; SIGKILL during an email job, a purge step and an anchor job leads to completion after restart with no fresh token, no duplicate history and no early purge report.
- **Depends on:** BG.4.
- **Do NOT touch:** product code (a failure is reported).
- **Acceptance criteria:** every scenario passes three consecutive runs with its committed-state check; no durable work is lost and no external effect is blindly repeated (V-15); the Docker stop timeout and the in-app drain limit are recorded.
- **Notes:** Earlier phases proved these with spawned `dist/` processes (B1.30, B2.13, B5.5); BG repeats them on the images that ship.

### C. Load and query plans

### [BG.6] V-13 API baseline (stop point)

- **Scope (do exactly this):** Add a reproducible dataset seeder (one workspace, 50 cards, representative comments and files). Write the run parameters before running (duration, rates, command mix, 15 users). Run the B3.11 driver on the deployment topology chosen in decision 2, and measure: p95 time from persistence to invalidation receipt and to refetch completion, missing updates, pool waits, lock waits (sampled from `pg_stat_activity` and `pg_locks`), CPU and memory per process. An optional repeat on the two-process profile is reported separately.
- **Depends on:** BG.5.
- **Do NOT touch:** limits or configured values to make the numbers pass (a §6.2 value is gate 4), the DT host without gate 5 approval.
- **Acceptance criteria:** the result file, parameters and method are in the handoff; missing updates are zero; the measured lock waits on the board and organization rows are reported against the System Design expectation of "negligible".
- **Notes:** **Stop point.** Any missing update, or contention that is not negligible, stops the gate for a decision (phase plan §3). This is a backend baseline, not the final NFR-01 evidence (FV).

### [BG.7] Query plans for Q-01–Q-18 (stop point for index changes)

- **Scope (do exactly this):** Run `EXPLAIN (ANALYZE, BUFFERS)` for each ERD §5.4 query, written as the application issues it, on the V-13 dataset, and record the plan, the index used and the timing. Propose an index addition or removal only with plan evidence.
- **Depends on:** BG.6.
- **Do NOT touch:** indexes or migrations (an index change is gate 2: propose, wait for approval, then add a new migration and re-run the plans and BG.2).
- **Acceptance criteria:** every query has its recorded plan; every partial index is shown to be usable by its query's predicate or the mismatch is reported; every proposal names its query, the evidence and the expected effect.
- **Notes:** **Stop point** only if a change is proposed. A sequential scan on a small table is not a failure (ERD §5.4).

### D. Security and coverage

### [BG.8] Security pass (stop point)

- **Scope (do exactly this):** Review authentication, sessions and CSRF, authorization (tenant boundaries, the policy module, every command and read), file handling (upload validation, download headers, presigned URLs), realtime (handshake, subscriptions, revocation) and secrets handling, using the repository's security review procedure. Collect every security setting chosen and reported in B1–B5 into one table for the user's approval. Classify each finding by severity with its evidence.
- **Depends on:** BG.7.
- **Do NOT touch:** fixes inside this task (each is a separate approved step with a test, followed by a re-check of the finding).
- **Acceptance criteria:** the findings list and the settings table are in the handoff; no critical or high finding is open at the end of the task's fix steps; every medium or low finding is fixed or proposed as tech debt for the user to accept.
- **Notes:** **Stop point** on any open critical or high finding (gate criterion 5). Ask for an independent review (a fresh-context agent or the user's chosen reviewer) in addition to the self-review.

### [BG.9] Requirement traceability audit

- **Scope (do exactly this):** Build one table from every FR, NFR and AC of the PRD, and every V-01–V-17 entry of System Design §9.2, to the tests that prove each part, merging the per-phase tables. Every entry split into parts maps each part to a test. Items that only a browser, a phone or a deployed host can prove are listed as deferred to F3 or FV, each with its reason.
- **Depends on:** BG.8.
- **Do NOT touch:** tests (a missing test is reported and added in a separate approved step).
- **Acceptance criteria:** no row is empty without a named deferral and reason; every test named exists and passed in BG.1's series; the table lives in `docs/logs/tasks/` as part of the BG handoff or is linked from it.
- **Notes:** Gate criterion 2.

### E. Contract and freeze

### [BG.10] Frontend integration contract (stop point)

- **Scope (do exactly this):** Apply the versioning of decision 1. Write the integration contract from the code, not from memory: every endpoint with method, path, request and response schemas (from `packages/contracts`), authorization rule and error codes; operation outcomes and the reconcile flow; socket events and the subscribe, acknowledge, probe and refetch protocol; state machines (card workflow, finality, case, deletion request, upload attempt, invitation, membership); the mapping from each `docs/design.md` §5 state to the fields that drive it; and the integration flows (sign-in and Google, invitation acceptance after registration, a command with an uncertain outcome, reconnect and resynchronization, upload and download).
- **Depends on:** BG.9.
- **Do NOT touch:** behavior beyond the version prefix (a gap the contract reveals is reported and fixed in a separate approved step before the freeze).
- **Acceptance criteria:** every route registered in the API appears in the contract and vice versa (checked by a script against the route registry); every error code in the code base appears with its meaning; every designed state has its fields; the user has reviewed and approved the document.
- **Notes:** **Stop point** for the user's review. The `frontend-integration-contract` procedure (the `codebase-analyst` agent in contract mode) can draft it from the code; the result is checked against the route registry, not trusted as is.

### [BG.11] Freeze API v1

- **Scope (do exactly this):** Generate a contract manifest from the code (routes, request and response JSON Schemas from Zod's built-in output, error codes, socket event schemas, the compatibility version) and check it in. Add a test that fails when the generated manifest differs from the checked-in one, so any contract change is visible in review and needs gate 7 approval. Mark the contract document as v1 frozen with its date.
- **Depends on:** BG.10.
- **Do NOT touch:** the contract itself (this task only freezes what BG.10 approved).
- **Acceptance criteria:** the manifest test passes; a deliberate schema change makes it fail (negative control); the document and the manifest agree.
- **Notes:** Gate criterion 6. From here on, additive changes still update the manifest and the document; non-additive changes are documented revisions.

### [BG.12] Estimates and the gate checklist

- **Scope (do exactly this):** Compare the actual hours of B0–B5, DT and BG with their estimates, re-estimate F1–F3 and FV, re-check the calendar against the ADR-0008 dates (README §3), and fill the gate checklist (phase plan §4, criteria 1–8) with the evidence for each.
- **Depends on:** BG.11.
- **Do NOT touch:** `docs/plannings/README.md` estimates beyond the documented re-estimate the user approves.
- **Acceptance criteria:** every gate criterion is marked passed with its evidence or failed with the reason; the re-estimate and calendar check are in the handoff with the inputs used.
- **Notes:** Gate criterion 7. The BG phase-close entry (template C) follows; its status `Phase closed` is what unlocks frontend work (AGENTS.md hard rules). The F1 micro-task plan is written only then, with template D against the frozen v1 contract (user decision, 2026-10-01); F2, F3 and FV follow the same rule, each before its phase starts.

## 4. Suggested Handoff Points

Write a task handoff entry in `docs/logs/tasks/` at these points before continuing:

- After BG.2 (regression series and schema conformance).
- After BG.5 (compatibility guard and V-15).
- After BG.6 (**stop point**: V-13 baseline).
- After BG.7 (query plans; **stop point** if an index change is proposed).
- After BG.8 (**stop point**: security findings and the settings table).
- After BG.9 (traceability table).
- After BG.10 (**stop point**: the contract for review).
- After BG.12 (gate checklist and re-estimate; then close the gate with template C).
