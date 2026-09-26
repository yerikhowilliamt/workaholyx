# Error Log: ERR-008 — Worker isolation rendezvous deletes its last signal before the partner sees it

**Date:** 2026-09-25
**Context:** Phase B0, task B0.6 (integration database per Jest worker), `apps/api/src/testing/integration/worker-isolation.ts`
**Severity:** Major

## 1. Symptom

`test:integration` failed in 6 of 15 consecutive runs. Every failure came from the second rendezvous step of "does not see the rows another worker inserts at the same time", in one file or the other:

```
● integration database per Jest worker (isolation-b) › does not see the rows another worker inserts at the same time
  "isolation-a:done" was not committed in another worker database within 30000 ms. This test needs at least two Jest workers running in parallel (see the test:integration script).
```

Failing runs took about 32 s; passing runs about 5 s. The B0.6 handoff had recorded 6 of 6 passing runs, so the flake got through.

## 2. Root Cause

The `:done` step was a two-party barrier whose last signal could be deleted before it was seen. With B committing `B:done` first:

1. B commits `B:done` and polls every 50 ms for `A:done`.
2. A commits `A:done`, finds `B:done` on its first poll, and moves on to the next test, which calls `resetDatabase` (`TRUNCATE`).
3. The truncate removes `A:done` from A's database, often before B's next poll.
4. B never sees `A:done` and times out.

Each file waited for a row that its partner was allowed to delete as soon as the partner itself was released. The error message wrongly blamed a lack of parallel workers.

## 3. How It Was Found

A blind-spot audit read the rendezvous without the handoff's conclusions and traced the timeline above. Repeated runs (15) then showed the failure rate, and every failure named the `:done` step. The `:ready` step cannot fail this way: a file keeps its `:ready` row until it has seen the partner's `:done`, which the partner commits only after seeing that `:ready`.

## 4. Fix Applied

In `worker-isolation.ts`, the `:done` wait polls the partner's database (the one where `<partner>:ready` was found) and passes when `<partner>:done` is there, **or** `<partner>:ready` has disappeared. A file resets only after it has committed `:done`, so a missing `:ready` row proves that the partner passed the step. The `:ready` wait now also asserts that the partner's row is in exactly one other database.

Verification: 25 of 25 consecutive `test:integration` runs passed (`--maxWorkers=3`). With `--maxWorkers=1`, the negative control still fails at the `:ready` step as intended.

## 5. Lesson Learned

In a barrier built on shared state, the last signal must stay readable until every waiter has seen it, or waiters must accept a later state that implies it. A few green runs are not evidence of a timing proof; the handoff's 6 of 6 hid a failure rate of about 40 %.

## 6. Prevention

- Before accepting a rendezvous or barrier test, write down for each signal who deletes it and when, and check that no waiter can miss it.
- Verify timing-sensitive tests with at least 20 repeated runs, and record the count in the handoff.
- B0.8 (barrier harness): its named checkpoints must not be cleared while a waiter can still be waiting on them.
