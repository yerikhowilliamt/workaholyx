# Error Log: ERR-019 — The Prisma driver adapter drops the constraint name a trigger raises

**Date:** 2026-10-04
**Context:** Phase B1, task B1.14, `apps/api/src/governance/governance-schema.int-spec.ts` and the triggers of migration `20261004121156_governance_schema`
**Severity:** Minor

## 1. Symptom

The schema test asserts that each rejection names its constraint. Every CHECK test passed, but the four trigger tests failed on the name although the SQLSTATE was right:

```
Expected substring: "workspaces_review_required_locked"
Database error. Code: `23514`. Message: `review_required cannot change after the first card was created`
{"driverAdapterError":{"cause":{"originalCode":"23514","originalMessage":"review_required cannot change after the first card was created","kind":"postgres","code":"23514","severity":"ERROR",...}}}
```

## 2. Root Cause

The triggers raise `check_violation` with `USING CONSTRAINT = '<name>'`, which PostgreSQL sends in the error's constraint field, separate from the message. `@prisma/adapter-pg` (Prisma 7.10) passes on the code, message and severity, but not the constraint field. A CHECK violation still carries its name because PostgreSQL puts the constraint name in the *message* text ("violates check constraint …"); a trigger's message is whatever the function writes.

## 3. How It Was Found

The failing assertions printed the whole serialized error: the CHECK errors contained their names only inside `originalMessage`, and the trigger errors had no field holding the name at all.

## 4. Fix Applied

No schema change: the migration was already applied to the local database, and the SQLSTATE plus a distinct message identify each trigger. The test recognises the triggers by their messages (`REVIEW_POLICY_LOCKED`, `PROMOTION_ONLY`, commented), and each test updates a single table, so the shared role-trigger message is unambiguous.

## 5. Lesson Learned

Only the SQLSTATE and the message text reach the application through the adapter. A constraint name set in a trigger's `RAISE … USING CONSTRAINT` is invisible to it, so code must never branch on that name.

## 6. Prevention

- Commands that can hit these triggers (B1.19 review policy, B1.22–B1.23 promotion) check the condition themselves under the lock chain first. The trigger is the backstop, and its rejection maps to a generic error by SQLSTATE `23514`.
- A future trigger that the application must tell apart from the others puts a distinctive message in its RAISE (or a dedicated SQLSTATE) and gets a test asserting it.
