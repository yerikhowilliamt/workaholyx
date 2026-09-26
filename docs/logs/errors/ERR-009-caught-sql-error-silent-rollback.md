# Error Log: ERR-009 — A caught SQL error turned COMMIT into a silent ROLLBACK that the helper reported as success

**Date:** 2026-09-26
**Context:** Phase B0, task B0.7 (transaction helper), `apps/api/src/database/transaction.ts`
**Severity:** Critical

## 1. Symptom

A probe transaction inserted a row, then ran a statement that violated a CHECK constraint, caught that error inside the work, registered a post-commit callback and returned normally. The result:

```
{"outcome":"resolved","called":true,"rowsCommitted":0}
```

`runInTransaction` resolved, the post-commit callback ran, and nothing was committed. All 17 B0.7 tests had passed.

## 2. Root Cause

After any statement error, PostgreSQL marks the transaction as aborted. A later `COMMIT` does not raise an error: the server ends the transaction with a ROLLBACK and replies with the `ROLLBACK` command tag. With Prisma 7.10.0 and `@prisma/adapter-pg`, `$transaction` then resolves (observed; the tag is not surfaced). The helper treated "`$transaction` resolved" as "COMMIT succeeded" and then ran the post-commit callbacks.

The existing tests only covered rollbacks that surface as errors: the work throws, or COMMIT itself fails (ERR-005). A caught error surfaces as neither. The same gap hid a caught deadlock: no retry, no deadlock log, and a reported success.

This matters because the design invites exactly this pattern. For example, "a duplicate blocks on the receipt's unique index, then returns the stored outcome" (System Design §4.8.4) is naturally written as catch `23505`, then read. In B3, the callbacks will publish realtime invalidations, which would then announce changes that were never committed.

## 3. How It Was Found

A blind-spot audit (2026-09-26) wrote test cases from the B0.7 acceptance criteria and ADR-0002 without looking at the existing test file, and diffed them against it. "Post-commit callbacks do not run on rollback" produced a case the suite lacked: a rollback caused by an error that the work caught. A temporary real-PostgreSQL probe confirmed it (output above).

## 4. Fix Applied

- `transaction.ts`: after the work and the `beforeCommit` hook, `assertNotAborted` runs `SELECT 1` in the transaction. On an aborted transaction this fails with SQLSTATE `25P02`, and the helper throws `TransactionAbortedError` (the `25P02` error is its `cause`) instead of committing. The error is logged, is not retried, and no callback runs.
- `sql-state.ts`: `SqlState.inFailedSqlTransaction = '25P02'`.
- Tests: "throws instead of reporting success when the work caught a statement error" and "does not commit silently when the work caught the deadlock". Both fail when the check is bypassed.

The check costs one round trip per transaction.

## 5. Lesson Learned

In PostgreSQL, a successful `COMMIT` call does not prove that anything was committed. The command tag can say `ROLLBACK`, and drivers and ORMs may not surface it. "Did not throw" is only a success signal when every path to ROLLBACK is known to throw. The acceptance criterion said "on rollback", but the tests only enumerated rollbacks that throw.

## 6. Prevention

- The helper now refuses to report success for an aborted transaction; the two tests above guard it.
- Business code should not catch SQL errors inside `runInTransaction`. It should avoid them instead (`INSERT … ON CONFLICT`, a prior `SELECT … FOR UPDATE`), or let them propagate. Review item for B1–B4 paths, especially operation receipts (§4.8.4).
- The same pattern may occur in any code that uses `db.$transaction` directly instead of the helper. Those paths should use the helper.
