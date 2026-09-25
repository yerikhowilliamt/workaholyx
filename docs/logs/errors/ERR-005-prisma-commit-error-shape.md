# Error Log: ERR-005 — A COMMIT-time database error reaches `$transaction` in a different shape

**Date:** 2026-09-25
**Context:** Phase B0, task B0.4 (persistence spike), capability 3, `spikes/prisma/src/support.ts`
**Severity:** Minor

## 1. Symptom

A test expected SQLSTATE `23505` when a deferred UNIQUE violation surfaced at COMMIT. It failed with:

```
Error: expected SQLSTATE 23505, got undefined
  [cause]: Error [DriverAdapterError]: UniqueConstraintViolation
    cause: { originalCode: '23505', kind: 'UniqueConstraintViolation', … }
```

The same helper worked for every error raised by a statement.

## 2. Root Cause

With Prisma 7 and `@prisma/adapter-pg`, the error shape depends on where the error is raised:

| Where PostgreSQL raises it | What `$transaction` rejects with | Where the SQLSTATE is |
| --- | --- | --- |
| A statement (query, model call) | `PrismaClientKnownRequestError` (code `P2010`, `P2002`, `P2039`, …) | `meta.driverAdapterError.cause.originalCode` |
| COMMIT (deferred constraint, serialization failure) | The bare `DriverAdapterError`, unwrapped | `cause.originalCode` |

The helper only read the first shape.

## 3. How It Was Found

Printing the rejected error showed that the `DriverAdapterError` was not wrapped.

## 4. Fix Applied

`sqlState()` in `spikes/prisma/src/support.ts` reads `meta.driverAdapterError.cause` first and falls back to `cause`. The test then passed.

## 5. Lesson Learned

Code that classifies database errors by SQLSTATE must handle both shapes. Deferred constraints fail at COMMIT, and a serialization failure (`40001`) can also arrive at COMMIT. A deadlock (`40P01`) is raised by a statement.

## 6. Prevention

- B0.7's `runInTransaction` should classify errors (deadlock retry, constraint mapping) through one helper that handles both shapes.
- That helper needs a test that fails at COMMIT, not only one that fails in a statement.
