# ADR-0005: Dispute timeliness at database registration, and a conservative commit-verified window anchor

## Status
Accepted (D-09; resolves design gate R-01) — 2026-09-24. Verification: V-05, V-16.

## Context
Each persisted change has a seven-day dispute window that starts at successful persistence (FR-35). Two boundaries must be exact:

- **When is an objection "on time"?** Arrival at a proxy, the start of a transaction, or a browser click do not prove anything. A lock wait can push registration past the deadline.
- **When did the window start?** Any timestamp sampled inside a transaction precedes COMMIT. Using it as the anchor could make the window *shorter* than seven days after commit, which violates the PRD.

## Decision
- **Registration boundary:** acquire the card coordination gate first, then sample `clock_timestamp()` once. Store it as `registeredAt` and compare it with the target change's `disputeClosesAt`. Registration is timely only if `registeredAt < disputeClosesAt` **and** its transaction commits. `now()`/`CURRENT_TIMESTAMP` (transaction start) are never used for this check.
- Registration, case closure and deletion authorization share the gate. A finalizer waits for in-flight registrations and records an irreversible decision before releasing the gate, so no intake can land behind a committed closure or purge.
- **Provisional anchor:** as the last statement before COMMIT, store `persistedAt = clock_timestamp()` and `disputeClosesAt = persistedAt + 168 h + G`, with grace `G = 60 s`, and `anchorVerified = false`.
- **Verification job:** with `track_commit_timestamp = on`, a job created in the same transaction reads `pg_xact_commit_timestamp(xmin)` and sets `disputeClosesAt = max(current, commit_ts + 168 h)`, `anchorVerified = true`. It can only extend the window.
- Finalizer, archive eligibility, deletion authorization and every "too late" rejection require `anchorVerified = true`. An unverified anchor counts as still open. Resolution changes have no window.
- After a logical restore, where `xmin` changes, verification uses the backup snapshot time as a safe upper bound on the commit instant.

Sources: System Design D-09, §4.4, §4.8.1; ERD `CardChange`.

## Alternatives Considered
- **Server arrival time or browser timestamp as receipt time:** rejected (D-09). It would reserve a place before the deadline for a request that has not been registered.
- **`now()` after a lock wait:** rejected. It is the transaction start time and can confer false timeliness.
- **In-transaction timestamp as the final anchor:** rejected. It precedes COMMIT and can shorten the window.

## Consequences
Positive:
- A window is never shorter than seven days after commit, and timeliness is decided by one clock.

Negative / Risks:
- Windows can be up to 60 seconds longer than seven days. This is recorded as a PRD clarification.
- Extra job type and backlog (`VERIFY_CHANGE_ANCHOR`). A stalled verifier delays archive, deletion and finality but never makes them wrong.
- Depends on NTP discipline on the database host (ADR-0001).
