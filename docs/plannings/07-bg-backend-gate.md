# Backend Gate (BG)

**Estimate:** 30–50 focused hours (about 2–3 weeks)
**Depends on:** B0–B5 closed
**Verification:** full regression, V-13 (API and socket level), V-15

## 1. Purpose

No frontend work starts until this gate passes. The gate proves the backend works as a whole, not only phase by phase, and freezes the contract the frontend will be built against.

## 2. Scope

In scope:

- **Full regression:** every unit, integration and concurrency test from B0–B5 green in CI, on a clean database, run three times in a row to expose flaky interleaving tests.
- **Requirement coverage audit:** a traceability table from every FR, NFR and AC to its tests. Items that can only be proven with a browser, phone or deployed host are listed explicitly as deferred to F3 or FV, each with its reason. For entries split into parts across phases, every part maps to a test.
- **V-13 at API level:** reproducible dataset (one workspace, 50 cards, representative comments and files), 15 concurrent simulated users over HTTP and Socket.IO, fixed duration and rates; measure p95 time from persistence to invalidation receipt, missing updates, pool waits, lock waits, CPU and memory. Run it on the deployment topology (one API process, the worker and PostgreSQL within 2 GB of memory): on the DT host with approval (AGENTS.md gate 5), or locally with the same limits. A repeat run on the two-process profile is optional and reported separately. This is a backend baseline, not the final NFR-01 evidence.
- **V-15:** compatible migration with rollback to the previous release, old clients against the new API, graceful shutdown, forced kill during a transaction and during a job; prove no lost durable work and no blind duplicate external effect.
- **Client compatibility guard (D-10, System Design §6.1):** commands carry the client's API compatibility version. The server refuses incompatible new commands with a stable error code, while `reconcile` keeps working so an outdated client can settle unknown operations before it reloads. The guard is part of the v1 contract, and V-15 exercises it.
- **Schema conformance:** the migrated schema matches the ERD, including the objects staged across phases ([README §7](README.md)): every table, column, constraint, index, trigger and enum value. Differences are resolved before the gate passes.
- **Security pass:** run a security review over authentication, authorization, file handling and realtime; fix or record every finding.
- **Frontend integration contract:** endpoints, schemas from `packages/contracts`, error codes, operation outcomes, socket events, state machines, UI state mapping and integration flows. The API is versioned and frozen as v1; later changes are additive or go through a documented revision.
- **Query plans:** `EXPLAIN (ANALYZE, BUFFERS)` for Q-01–Q-18 on the V-13 dataset; add or drop indexes only with evidence.

Out of scope: browser tests, the public release (FV).

## 3. Risks

- Flaky concurrency tests usually indicate a real race or a test that relies on timing. Fix the cause; do not add retries.
- The load test may expose lock contention on the board row or the organization row. System Design expects it to be negligible; if not, record the measurement and decide before continuing.

## 4. Gate criteria

The gate passes only when all of the following are true:

1. Full regression green three times in a row.
2. Traceability table complete, with every deferred item named and justified.
3. V-13 API baseline recorded with its method, and no missing updates.
4. V-15 passes.
5. No open critical or high security finding.
6. Integration contract written and API v1 frozen.
7. Estimates for F1–FV re-checked against actual hours spent on B0–B5 and the deployment track.
8. The schema matches the ERD.
