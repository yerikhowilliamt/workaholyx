# Error Log: ERR-013 — A database that accepts TCP and never answers made shutdown hang forever

**Date:** 2026-09-29
**Context:** Phase B0, task B0.11 (readiness), `apps/api/src/database/database.module.ts` and `prisma-client.ts`; found by the first run of the "PostgreSQL accepts connections but never answers" integration test
**Severity:** Major

## 1. Symptom

The readiness endpoint answered correctly (503 `not_ready` within the probe timeout), but `app.close()` never returned, so the test and its `afterEach` hook both hit Jest's 5 s limit:

```
thrown: "Exceeded timeout of 5000 ms for a hook."
> 57 | afterEach(async () => {
```

A standalone reproduction (a `PrismaClient` on a server that accepts and stays silent, one `$queryRaw`, then `$disconnect()`) was still pending after 8 s.

## 2. Root Cause

`pg` has no connection timeout by default (`connectionTimeoutMillis` is `0`, meaning wait forever). A server that accepts the TCP connection but never completes the PostgreSQL handshake leaves the pool's connect attempt pending indefinitely. `$disconnect()` ends the pool and waits for every pending client, so process shutdown waited on a connection that would never finish. The readiness probe's own timeout does not help: it stops waiting for the result, but the underlying attempt keeps going.

Real causes of this state are a network partition, a firewall that drops instead of rejecting, or a database host that is frozen; in each, a stuck shutdown means the orchestrator waits for its kill timeout, and the shutdown hooks (job drain in later phases) never run.

## 3. How It Was Found

The blackhole test was written on purpose ("accepts connections but never answers"), because a refused connection fails fast and proves nothing about a hung one. After it timed out, a scratch script isolated Prisma and the pool from Nest, and the same script with `connectionTimeoutMillis: 2000` finished `$disconnect()` in about 1.5 s.

## 4. Fix Applied

`PoolOptions` in `prisma-client.ts` gains `connectionTimeoutMillis`; `DatabaseModule` sets it to `CONNECTION_TIMEOUT_MS` (5 s). The integration test now also asserts that `app.close()` returns within that timeout plus a margin. Negative control: with the option removed, only that test fails.

A query that hangs on an established connection is not bounded by this option. It is not covered yet (see the B0.11 handoff, section 4).

## 5. Lesson Learned

Every network client needs an explicit timeout at each stage (connect, handshake, request), and shutdown must not depend on the remote side answering. "The health check reports it correctly" and "the process can still stop" are separate properties; test both against a hung dependency, not only a refused one.

## 6. Prevention

- Every new client of an external service (S3 in B2, Redis in B3, SMTP in B1) gets a hung-server test that also closes the app.
- Any new pool or client is created with its timeouts set in the module that owns it, not left at library defaults.
