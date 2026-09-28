# Error Log: ERR-010 — `tsc --build` skips a project whose output was deleted when its buildinfo lives outside `outDir`

**Date:** 2026-09-27
**Context:** Phase B0, task B0.9 (contracts package), `packages/contracts/tsconfig.json`, root `typecheck` script
**Severity:** Minor

## 1. Symptom

After `packages/contracts/dist/` was deleted (the state of a fresh clone), `pnpm typecheck` (`tsc --build packages/contracts && tsc -p apps/api --noEmit`) failed, and `dist/` was still missing afterwards:

```
Found 7 errors in 4 files.

Errors  Files
     1  apps/api/src/http/error-envelope.filter.ts:10
     4  apps/api/src/http/error-envelope.spec.ts:4
     1  apps/api/src/http/request-validation.error.ts:1
     1  apps/api/src/http/schema-validation.pipe.ts:2
```

Every error is on an `@workaholyx/contracts` import. With `dist/` present, the same command passed.

## 2. Root Cause

`tsc --build` decides whether a project is up to date from its `.tsbuildinfo`. The contracts project wrote it next to `tsconfig.json` (the composite default), outside `outDir`. Deleting `dist/` left the buildinfo in place, so `tsc --build` reported the project as up to date and emitted nothing. The API then had no `dist/index.d.ts` to resolve the import against.

## 3. How It Was Found

A deliberate fresh-clone check: delete `packages/contracts/dist`, then run `pnpm lint` and `pnpm typecheck`. `ls` showed that `dist/` was still absent after the typecheck, which pointed at the build step, not at module resolution.

## 4. Fix Applied

`packages/contracts/tsconfig.json` sets `"tsBuildInfoFile": "dist/tsconfig.tsbuildinfo"`, the same pattern as `apps/api/tsconfig.build.json`. Deleting `dist/` now also deletes the buildinfo. Verified: after `rm -rf packages/contracts/dist`, `pnpm typecheck` and `pnpm --filter @workaholyx/api run build` both exit 0.

## 5. Lesson Learned

Build output and build state must be deleted together. A buildinfo outside `outDir` can outlive the output it describes, and `tsc --build` then skips a project whose output no longer exists.

## 6. Prevention

- Every emitting TypeScript project keeps `tsBuildInfoFile` under its `outDir`.
- CI (B0.12) runs on a fresh clone, which exercises the missing-`dist/` path on every push.
