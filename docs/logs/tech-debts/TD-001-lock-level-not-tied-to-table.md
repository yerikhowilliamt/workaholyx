# Tech Debt: TD-001 — `lockRows` trusts the caller's lock level instead of deriving it from the table

**Date:** 2026-09-26
**Context:** Phase B0, task B0.7 (transaction helper), `apps/api/src/database/transaction.ts`
**Priority:** Medium
**Status:** Paid

## 1. What Was Deferred

`tx.lockRows(level, table, ids, mode)` takes `level` and `table` independently. The top-down order check of [ADR-0002](../../adrs/0002-read-committed-with-explicit-hierarchical-locks.md) runs on the declared `level` only. Nothing checks that the table belongs to that level. For example, locking `organizations` declared as `entity` passes the check. The blind-spot audit of 2026-09-26 confirmed this with a probe.

## 2. Why It Was Taken

It was a deliberate scope call. B0 has no business tables, only the test table `harness_counters`, which the B0.7 tests use at every level. The mapping from level to table cannot be written or tested until the tables exist.

## 3. Current Impact

None yet. No business path calls `lockRows`.

## 4. Risk If Left Unaddressed

It starts to matter with the first business lock path in B1 (organizations, workspaces) and B2 (boards, cards). A path that declares the wrong level can acquire a higher row after a lower one without a `LockOrderError`. That brings back the deadlocks and interleavings that ADR-0002 and System Design §4.8.3 exclude. Deadlocks are logged and retried once, but a cascade can still interleave with a card write. The lock matrix is only enforced as far as every caller declares the level correctly.

## 5. Proposed Fix

- Map the four upper levels to their tables (`organization` → `organizations`, `workspace` → `workspaces`, `board` → `boards`, `card` → `cards`, using the ERD names), and throw when `level` and `table` disagree.
- Allow only tables outside that map at `entity`.
- Alternatively, derive `level` from `table` and drop the parameter for the upper levels.
- Add a test per mismatch direction.
- Decide how the B0 harness tests, which lock `harness_counters` at every level, keep working, for example through a test-only mapping.

## 6. Estimated Effort

S (about 1–2 hours, including tests), once the tables exist.

## 7. Related Task/PR

Taken in B0.7 (revision of 2026-09-26, [handoff](../tasks/2026-09-25-B0.7-transaction-helper.md)). Pay down with the first B1 task that adds a business lock path, and before any B2 path locks boards or cards. Accepted by the user on 2026-09-26 ("yaa tulis sebagai td").

**Resolution:** Paid in B1.15 (2026-10-04, option A approved by the user: "TD-001: A, OK"). `lockRows` checks `LEVEL_TABLES` (`organization` → `organizations`, `workspace` → `workspaces`, `board` → `boards`, `card` → `cards`) before any SQL: an upper level naming another table, or `entity` naming one of the four, throws a `LockOrderError`. The B0 harness table `harness_counters` stays allowed at every level (`HARNESS_TABLE`), so the B0.7 and B0.8 tests run unchanged. New test "throws when the table is not the table of the level, in both directions (TD-001)" in `transaction.int-spec.ts`; it fails when the check is removed. See the [B1.14–B1.15 handoff](../tasks/2026-10-04-B1.14-B1.15-governance-foundation.md).
