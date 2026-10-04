# Error Log: ERR-020 — The deadlock retry test lets the retry race the woken partner for the victim row

**Date:** 2026-10-04
**Context:** Phase B1, after B1.14–B1.15 (commit `952c527`); a B0.7 test, `apps/api/src/database/transaction.int-spec.ts` › "runInTransaction: deadlock retry"
**Severity:** Minor

## 1. Symptom

CI run 37210877515 (push, `feature/governance-foundation`) failed one of 269 integration tests. CI run 37210897627 (pull request, same commit) passed every job. The failing test was "retries a deadlock abort once, logs it as an error, and runs only the committed attempt's callbacks":

```
PrismaClientKnownRequestError:
Invalid `prisma.$executeRaw()` invocation:
Raw query failed. Code: `40P01`. Message: `deadlock detected`
  at src/database/transaction.int-spec.ts:484:7
  at runInTransaction (src/database/transaction.ts:136:16)
```

The test passed in 30 of 30 local runs before the fix.

## 2. Root Cause

`DEADLOCK_RETRIES` is 1, so a 40P01 can leave `runInTransaction` only from attempt 2. The test sets up one deadlock, for attempt 1. Attempt 1 holds the victim row `v` and the partner waits on it while holding `p`; attempt 1 then updates `p`, and its shorter `deadlock_timeout` makes it the victim. The test assumed that after the abort, the waiting partner always takes `v` before attempt 2 does. PostgreSQL does not guarantee that:

- The partner waits on attempt 1's transaction ID. When attempt 1 rolls back, the partner wakes up and has to re-check the row before it can update it.
- Until the partner writes its own `xmax`, `v` carries the aborted attempt's `xmax`. A new locker treats an aborted `xmax` as free, so it locks the row without waiting and without queueing behind the woken partner.
- If attempt 2 (`BEGIN`, `SET LOCAL`, `SELECT … FOR UPDATE`) gets in during that window, the partner waits on attempt 2 while still holding `p`. Attempt 2 then updates `p` and closes a second deadlock. With the 100 ms timeout attempt 2 is the victim, and the retry gives up.

The window is small, so it shows only on a slow or busy CI runner. The cause was found by reading the code and matching the stack (line 484, error raised from `runInTransaction`), not by reproducing it: an attempt to reproduce under CPU load did not run.

## 3. How It Was Found

The push run failed while the pull request run of the same commit passed, so the code under test had not changed. The stack showed the error leaving `runInTransaction`, which with one retry is only possible when attempt 2 deadlocks. The B1.15 change to `transaction.ts` (`checkLevelTable`) returns early for `harness_counters`, the table this test locks, so it was ruled out.

## 4. Fix Applied

Test only. In `victimWork`, a retry first awaits the previous attempt's partner (`await partners[tx.attempt - 2]?.done`) before it locks `v`. This is a controlled dependency, not a sleep: the partner commits only after it has taken `v`, so attempt 2 always finds `v` free of the partner. No expectation changed. "gives up after the bounded retry" still produces its intended second deadlock, because its second partner starts on attempt 2 and is unaffected.

Verification: the "deadlock retry" block passed 30 consecutive runs. Negative control: with `DEADLOCK_RETRIES = 0` the retry test and the give-up test fail; the file was restored and compared with `cmp`. Full integration suite: 269/269 in three consecutive runs.

## 5. Lesson Learned

Rolling back a row-lock holder does not hand the row to the transaction that was waiting for it. Until that waiter re-checks and writes its own `xmax`, any new locker can take the row first. A test that expects a particular next owner after an abort must wait for that owner explicitly.

## 6. Prevention

- In barrier tests, every assumption of the form "X gets the lock next" is enforced by awaiting X (its commit or its lock checkpoint), never left to scheduling.
- A failure that appears in one CI run and not in another of the same commit is a flaky test: diagnose it, as AGENTS.md requires, rather than re-running.
