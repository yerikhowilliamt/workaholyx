# Error Log: ERR-014 — Lint and typecheck fail on a fresh clone until the Prisma client is generated

**Date:** 2026-09-29
**Context:** Phase B0, task B0.12 (CI), `.github/workflows/ci.yml`, root `lint` and `typecheck` scripts
**Severity:** Minor

## 1. Symptom

Replaying the workflow's steps on a copy of the repository without `node_modules`, `dist` and `apps/api/src/generated`, `pnpm lint` failed right after `pnpm install`:

```
✖ 319 problems (319 errors, 0 warnings)
  ... Unsafe member access .harnessCounter on a type that cannot be resolved   @typescript-eslint/no-unsafe-member-access
  ... Unsafe call of a type that could not be resolved                          @typescript-eslint/no-unsafe-call
```

Every file listed imports `apps/api/src/generated/prisma`. On the developer machine the same command was green.

## 2. Root Cause

The Prisma client is generated code and git-ignored (`apps/api/src/generated/`). It is written by `prisma generate`, which runs inside `pnpm --filter @workaholyx/api build` but not at install. ESLint is type-aware, so it reads the client's types; without them every use resolves to an error type. The lint and typecheck scripts were only ever run on a machine where an earlier build had already generated the client, which hid the dependency.

## 3. How It Was Found

B0.12 replays each `run:` step of the workflow, in order, on a clean copy of the repository before anything is pushed. The first replay stopped at Lint.

## 4. Fix Applied

`.github/workflows/ci.yml` runs `pnpm --filter @workaholyx/api prisma:generate` (an existing script; it needs no database) between install and lint, with a comment pointing here. Verified: the replay then passes lint, typecheck, unit (149/149), integration (49/49) and the drift check.

## 5. Lesson Learned

"Green on my machine" includes every artifact an earlier command left behind. A step that depends on generated files needs its generation named explicitly in the pipeline, and only a clean copy shows the dependency.

## 6. Prevention

- CI generates the client before lint on every push.
- The developer guide (B0.13) must say: after `pnpm install` on a fresh clone, run `pnpm --filter @workaholyx/api prisma:generate` before `pnpm lint` or `pnpm typecheck`. Whether a root script or an install hook should do it instead is left to the user (a root script change is an AGENTS.md Commands update, and B0.12's Scope did not include one).
