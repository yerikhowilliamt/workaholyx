# Error Log: ERR-003 — Worker could be killed by SIGTERM before its shutdown hooks were registered

**Date:** 2026-09-25
**Context:** Phase B0, task B0.3 (API and worker skeleton), `apps/api/src/worker.ts`
**Severity:** Major

## 1. Symptom

The process test for the worker failed on its first run. The worker had logged that it started, but after SIGTERM the process ended without running the shutdown hooks:

```
● entrypoints › worker starts without an HTTP listener and stops cleanly on SIGTERM
  Expected substring: "Shutdown hooks completed (signal: SIGTERM)"
  Received string:    "... LOG [WorkerRunner] Worker started"
```

The same test for the API process passed.

## 2. Root Cause

In NestJS 12, `NestFactory.createApplicationContext()` calls `init()` itself, so `onModuleInit` and `onApplicationBootstrap` run **before** it returns. `enableShutdownHooks()` can only be called on the returned context, which is after bootstrap. The worker's placeholder loop started in `onApplicationBootstrap` and logged "Worker started". A SIGTERM that arrived between that log line and `enableShutdownHooks()` met no signal listener, so Node applied the default action and killed the process without running any shutdown hook.

`NestFactory.create()` for the HTTP process does not have this gap: it does not initialize, and `listen()` runs `init()` after `enableShutdownHooks()`.

## 3. How It Was Found

The test waits for "Worker started" and then sends SIGTERM immediately, which lands exactly in the gap. Reading `node_modules/@nestjs/core/nest-factory.js` confirmed that `createApplicationContext` ends with `return context.init()`.

## 4. Fix Applied

`WorkerRunner` no longer uses `onApplicationBootstrap`. `worker.ts` calls `app.enableShutdownHooks()` first and then `app.get(WorkerRunner).start()`. The runner logs "Worker started" only after the hooks are in place. The process test then passed 10 consecutive runs. See the [B0.3 handoff](../tasks/2026-09-25-B0.3-api-worker-skeleton.md).

## 5. Lesson Learned

In a Nest application context, bootstrap hooks run before the shutdown hooks can be enabled. Work started from `onModuleInit` or `onApplicationBootstrap` in the worker is not covered by graceful shutdown.

## 6. Prevention

- The worker's job loop (claiming, draining) must be started explicitly after `enableShutdownHooks()`, never from a bootstrap hook. The comment on `WorkerRunner.start()` says so.
- `apps/api/src/process.spec.ts` sends SIGTERM right after the readiness line and asserts that the shutdown hook ran, so a regression is caught.
