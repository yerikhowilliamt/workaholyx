# Error Log: ERR-001 — Prisma 7 client fails under Jest without --experimental-vm-modules

**Date:** 2026-10-05
**Context:** B0 Foundation, B0.9 persistence spike, `apps/api/spikes/prisma`
**Severity:** Minor

## 1. Symptom

Every test in the spike failed in `beforeAll` at the first query:

```text
PrismaClientKnownRequestError:
Invalid `prisma.$executeRawUnsafe()` invocation:

A dynamic import callback was invoked without --experimental-vm-modules
```

## 2. Root Cause

Prisma 7's client has no Rust query engine. Its CommonJS runtime (`@prisma/client/runtime/client`) loads the query compiler with a dynamic `import()` on the first query. Jest runs test code in `vm` contexts, and a dynamic `import()` inside one needs Node's `--experimental-vm-modules`. The spike script started Jest without it, on the assumption that only NestJS (ESM-only, B0.6) needed the flag.

## 3. How It Was Found

The message names the flag. The client is constructed without error; the failure appears only at the first query, which is the point where the compiler is loaded.

## 4. Fix Applied

The `spike:prisma` script in `apps/api/package.json` runs Jest with `NODE_OPTIONS=--experimental-vm-modules`, as the `test` script already does.

## 5. Lesson Learned

Any Jest project that executes Prisma 7 queries needs `--experimental-vm-modules`, not only projects that import NestJS. Generated-client CommonJS output does not mean the runtime avoids dynamic imports.

## 6. Prevention

B0.13 (the `integration` Jest project) must start Jest with the same flag. The current root `test` script already sets it for every project in `apps/api/jest.config.ts`.
