# Error Log: ERR-007 — Jest ESM global setup loads its imports without ts-jest

**Date:** 2026-09-25
**Context:** Phase B0, task B0.6 (integration database per Jest worker), `apps/api/jest.config.mjs`
**Severity:** Minor

## 1. Symptom

The first run of the `integration` project failed before any test ran:

```
Error [ERR_MODULE_NOT_FOUND]: Jest: Got error running globalSetup - …/apps/api/src/testing/integration/global-setup.ts,
reason: Cannot find module '…/apps/api/src/database/prisma-client.js' imported from …/global-setup.ts
```

## 2. Root Cause

In native ESM mode (`--experimental-vm-modules`, `extensionsToTreatAsEsm: ['.ts']`), Jest transforms the `globalSetup` file itself with ts-jest. Its `import` statements are then resolved by Node's own ESM loader in the main process. Jest's `moduleNameMapper` (`.js` → `.ts`) and the ts-jest transform apply only inside test environments. So `./prisma-client.js` pointed at a file that exists only after compilation, and the import failed. Test files do not hit this because Jest's module registry resolves their imports.

## 3. How It Was Found

The stack trace came from `node:internal/modules/esm/resolve`, not from `jest-resolve`, which showed that Node was resolving the import.

## 4. Fix Applied

Global setup and teardown are plain JavaScript (`src/testing/integration/{global-setup,global-teardown,harness-databases}.mjs`, with `// @ts-check`). They import the compiled client from `dist/database/prisma-client.js`, and the `test:integration` script builds first. Test-side helpers stay in TypeScript (`src/testing/integration/database.ts`). They learn the database prefix from `INTEGRATION_DATABASE_PREFIX`, which global setup sets before Jest spawns its workers.

## 5. Lesson Learned

Code that runs in Jest's main process (`globalSetup`, `globalTeardown`, a custom reporter) does not get the per-test transform and module mapping. In an ESM TypeScript project, it may import only packages or compiled output.

## 6. Prevention

- Keep main-process Jest hooks in `.mjs`, and import from `dist/` or from packages only. The comment at the top of `harness-databases.mjs` states this rule.
- The `test:integration` script must keep its build step.
