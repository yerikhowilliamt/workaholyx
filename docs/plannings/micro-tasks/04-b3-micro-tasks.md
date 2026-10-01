# Micro-Task Plan: Phase B3 — Realtime

## 1. Scope

This plan breaks down [Phase B3](../04-b3-realtime.md) of the [implementation plan](../README.md) into micro-tasks. Scope is **backend-only**: the Socket.IO gateway, authorized subscriptions, post-commit invalidations from every B1 and B2 path, the revision probe, periodic reauthorization and cross-process revocation, the Redis adapter, and the bounded two-API-process experiment behind a reverse proxy (System Design §3.1, ADR-0006). No client reconnection logic, stale indicators or drafts (F3), no dispute invalidations beyond the publisher B4 reuses, no frontend code.

Task IDs use the `B3.N` form. B3 starts after B2 is closed (the B2 phase-close entry in `docs/logs/tasks/`).

**Rules that apply to every task below** (they extend the rules of [02-b1-micro-tasks.md](02-b1-micro-tasks.md) §1 and [03-b2-micro-tasks.md](03-b2-micro-tasks.md) §1, which still apply):

- **Signals only.** A socket message carries opaque scope IDs, a message kind and revision values, never card data, names, titles or counts derived from content (ADR-0006). Every message type has a schema in `packages/contracts`, and a test per type rejects an extra field.
- **After commit only.** Invalidations are collected inside the transaction and published by the B0.7 post-commit callbacks. A publish failure is logged and never changes the command's outcome. A message must never be observable before its transaction commits; a barrier test proves it per publisher.
- **Path table.** The "invalidates" column becomes enforced: every B1 and B2 path that changes visible state gets a test asserting the exact invalidation it publishes (phase plan §8). B4 and B5 extend the table.
- **Socket tests use real clients** against a real API process (in-process for single-process tests, spawned `dist/` processes for multi-process ones, as in B2.13). Waiting for a message uses an explicit event or a bounded wait that fails the test, never a sleep that makes a race pass. Timers (the 30-second reauthorization) are driven by an injectable scheduler in tests.
- Security settings the design leaves open (socket limits, transports, proxy headers, rate-limit behavior on two processes) are chosen in the task and reported.

### Decisions on the open points (settled 2026-10-01)

On 2026-10-01 the user chose the proposed default for all four. None of them changed the task list. The tasks below refer to them as decisions 1–4.

| # | Point | Where | Decision |
| --- | --- | --- | --- |
| 1 | The phase plan leaves the reverse proxy open (Caddy or nginx) and reuses the choice in FV. | B3.10 | **Caddy.** Its open-source load balancer has cookie-based sticky sessions, which the long-polling fallback needs (System Design §3.1); nginx's open-source edition offers only `ip_hash`. Its automatic HTTPS also serves FV. |
| 2 | Rate-limit counters on two processes: share them or document per-process counting (System Design §7.1). | B3.10 | **Per-process, documented.** Each process counts separately, so the effective limit can be up to twice the configured value. Sharing counters in Redis would let a Redis outage affect HTTP requests, but Redis must stay degraded-only (§8.2). |
| 3 | The socket-capable load client shared with the Backend Gate (phase plan §5). | B3.11 | **An in-repo driver built on `socket.io-client`** (needed for tests anyway). V-13 must measure from persistence time and count never-observed updates (System Design §9.2), which a generic tool does not do without custom code. No extra package. |
| 4 | Two kinds of change have no revision number to probe: comment creation (no card change, D-22) and governance changes (they do not advance `boardRevision`, System Design §4.8.3). A lost signal for them would not be repaired by a revision probe. | B3.6, B3.7 | The probe returns, besides `boardRevision` and the card's version and last change sequence, the newest comment ID of a card and the newest membership-event ID of a board's workspace. Both are read by query; no schema change. Reported as a design observation. |

## 2. Sequencing Overview

Sizes: S about 2–3 hours, M about 4–5, L about 6–8. The phase estimate (50–70 focused hours) stays in the phase plan.

1. **Gateway and subscriptions.** B3.1 → B3.2.
2. **Publisher and wiring.** B3.3 → B3.4 → B3.5 → B3.6. After B3.6 every path in the path table that changes visible state publishes and is tested.
3. **Recovery and revocation on one process.** B3.7 (probe) → B3.8 (reauthorization).
4. **Two processes.** B3.9 (Redis adapter) → B3.10 (Compose profile and proxy) → B3.11 (load driver).
5. **Evidence.** B3.12 (V-10, **stop point**) → B3.13 (phase evidence).

| Handoff group | Tasks | Size |
| --- | --- | --- |
| 1. Gateway and subscriptions | B3.1–B3.2 | M, M |
| 2. Publisher and governance wiring | B3.3–B3.4 | M, M |
| 3. Card-path wiring | B3.5–B3.6 | M, M |
| 4. Probe and reauthorization | B3.7–B3.8 | S, M |
| 5. Two processes | B3.9–B3.11 | M, M, S |
| 6. V-10 (stop point) | B3.12 | L |
| 7. Phase evidence | B3.13 | S |

**Packages that will need approval in B3** (each is listed again in its task): `@nestjs/websockets`, `@nestjs/platform-socket.io` and `socket.io` (B3.1), `socket.io-client` as a dev dependency (B3.1), `@socket.io/redis-adapter` and a Redis client (B3.9).

**New environment variables:** `REDIS_URL` (B3.9). The two-process profile adds Compose services, not variables, beyond what B3.10 reports.

## 3. Backend Micro-Tasks

### A. Gateway and subscriptions

### [B3.1] Socket.IO gateway: handshake, origin and limits

- **Scope (do exactly this):** Add the Realtime module with a Socket.IO gateway on the API process. The handshake authenticates from the session cookie (B1.8; an unauthenticated, expired or revoked session is refused), checks the origin with the B1.9 allow-list function, and refuses everything else. Set and report the limits: maximum message size, messages per connection per interval, subscriptions per socket, and connections per account. Keep the long-polling fallback enabled (System Design §3.1). On shutdown close realtime connections before the database pools (§6.1).
- **Depends on:** B2 closed.
- **Do NOT touch:** subscriptions (B3.2), publishing (B3.3), Redis (B3.9), the HTTP rate limiter (B1.10).
- **Acceptance criteria:** real-client tests show a connection without a session, with a revoked or expired session, and from a disallowed or `null` origin is refused; an allowed connection succeeds over WebSocket and over long-polling; a client over each limit is refused or disconnected with a stable reason; shutdown closes sockets before the pool (a test observes the order).
- **Notes:** The socket never carries the CSRF token: browsers cannot be made to open a cross-site socket with credentials past the origin check, and the socket accepts no commands. **Approval gate:** `@nestjs/websockets`, `@nestjs/platform-socket.io`, `socket.io`, and `socket.io-client` (dev).

### [B3.2] Subscriptions: board, card and user scopes

- **Scope (do exactly this):** Add subscribe and unsubscribe messages for three scopes: a board (FR-10 read access to the board), a card (read access to the card), and the user's own scope (notifications and membership changes; only one's own). Each subscription is authorized against current database state when it is requested and acknowledged with the scope's current revision values, so a client can follow the acknowledgement with a snapshot (ADR-0006). Unauthorized requests get a refusal that does not reveal whether the scope exists. Track each socket's subscriptions for reauthorization (B3.8).
- **Depends on:** B3.1.
- **Do NOT touch:** publishing (B3.3), reauthorization timing (B3.8).
- **Acceptance criteria:** a member, an active Organization Owner and a stranger get the right answer for each scope; a request for another user's scope is refused; the acknowledgement carries revision values equal to what a read would return at that moment; subscribing twice is idempotent; the subscription limit holds.
- **Notes:** Room names are internal and never derived from client input without authorization.

### B. Publisher and wiring

### [B3.3] Post-commit invalidation publisher

- **Scope (do exactly this):** Add `tx.invalidate(scope, id, kind, revisions)` to the transaction helper: invalidations are collected during the transaction, de-duplicated per scope, and handed to the realtime emitter by the B0.7 post-commit callbacks. Add the message schemas to `packages/contracts`: board (`revision` with `boardRevision`, and `governance` with the workspace's membership-event marker), card (`changed` with version and last change sequence, and `comments` with the newest comment ID), user (`notifications`, `memberships`) and the internal revocation event. The worker (jobs that change visible state) publishes through the same interface; until B3.9 the worker's messages reach API sockets through a stub that tests can observe, and B3.9 routes them through Redis.
- **Depends on:** B3.2.
- **Do NOT touch:** wiring of concrete paths (B3.4–B3.6), Redis (B3.9).
- **Acceptance criteria:** a barrier holding a transaction before commit shows no message is emitted until commit, and a rollback emits none; an emitter that throws does not change the committed outcome and is logged; each message schema rejects an extra field; several invalidations of one scope in one transaction produce one message with the final values.
- **Notes:** Publishing stays out of business code (phase plan §4). Delivery is best effort: lost messages are repaired by the probe (B3.7).

### [B3.4] Governance paths: revocation and governance signals

- **Scope (do exactly this):** Register on the B1.24 post-commit hook: every access-reducing governance command (workspace and organization deactivation, removal, departure, cascade, reviewer-eligibility revocation) emits the internal revocation event for the affected user, which makes every process reauthorize that user's sockets immediately (B3.8 implements the reauthorization; this task emits and routes it). Every B1 path that changes visible state publishes its invalidations: the user scope (`memberships`) of each affected person, and a `governance` signal to every board room of each affected workspace so clients refetch summaries and holds. Fill the "invalidates" column of the path table for all B1 paths, with one test per row.
- **Depends on:** B3.3.
- **Do NOT touch:** governance command logic, `boardRevision` (governance never advances it), B2 paths (B3.5, B3.6).
- **Acceptance criteria:** a test per B1 path asserts exactly the invalidations it publishes and that a rolled-back command publishes none; a removal publishes the revocation event after commit; a governance change on a workspace reaches a subscribed board client as a `governance` signal carrying only IDs and the marker.
- **Notes:** Invitation commands change only what the inviter and invitee can list; they publish to the user scopes affected, nothing to boards.

### [B3.5] Board and card command paths

- **Scope (do exactly this):** Wire every B2 board and card command that changes visible state: board create and metadata, card create, workflow commands, cancellation, metadata edit, replacement and reorder publish the board `revision` signal (when they advance `boardRevision`) and the card `changed` signal. Fill their path-table "invalidates" cells with one test each.
- **Depends on:** B3.4.
- **Do NOT touch:** command logic, comment, attachment, notification and job paths (B3.6).
- **Acceptance criteria:** a test per path asserts the exact signals and revision values, matching the path table's "advances `boardRevision`" column; a rejected command (stored `REJECTED` receipt) publishes nothing; a replayed operation publishes nothing new.
- **Notes:** A mismatch between "advances `boardRevision`" and the published signal is a defect in the B2 path, reported and fixed in its own approved step, not hidden here.

### [B3.6] Comment, attachment, notification and job paths

- **Scope (do exactly this):** Wire the remaining B2 paths: comment create (card `comments` signal with the newest comment ID), comment edit and delete and attachment finalization and removal (card `changed`), notification creation inside any command (user `notifications` for each recipient), and the `VERIFY_CHANGE_ANCHOR` job when it advances `boardRevision` (board `revision`, published from the worker). Fill their path-table cells with one test each.
- **Depends on:** B3.5.
- **Do NOT touch:** command and job logic, upload-attempt issue (it changes nothing another viewer sees).
- **Acceptance criteria:** a test per path asserts the exact signals; a notification signal reaches only the recipient's user scope; the worker's signal reaches API sockets through the B3.3 interface (the stub until B3.9); every path-table row that changes visible state now has an invalidation test (meta-test).
- **Notes:** Comment create advances no revision, which is why the probe needs the comment marker (decision 4).

### C. Recovery and revocation

### [B3.7] Revision probe endpoint

- **Scope (do exactly this):** Add `POST /realtime/probe` taking a bounded list of board and card IDs plus the caller's own scope, and returning the current revision values for each one the caller may read: board (`boardRevision`, the workspace's newest membership-event ID), card (version, last change sequence, newest comment ID), user (newest notification ID and unread count). An unreadable or unknown scope is answered the same way and reveals nothing. Read in one short read-only transaction with a bounded number of queries.
- **Depends on:** B3.6.
- **Do NOT touch:** the summary and detail reads (they stay the source of state; the probe only says whether to refetch).
- **Acceptance criteria:** after each kind of change the probe's values differ from before, including a comment creation and a governance change (decision 4); a removed member's probe for that board returns nothing for it; the query count is constant for the bounded list size; the list limit is enforced.
- **Notes:** Clients call it on reconnect, focus and a bounded periodic interval (ADR-0006); the interval is a client setting (F3), reported here as a recommendation only.

### [B3.8] Periodic reauthorization and revocation handling

- **Scope (do exactly this):** Every 30 seconds per socket (System Design §6.2), re-check the socket's session and every subscription against current database state, batched across sockets; drop subscriptions that are no longer authorized and disconnect a socket whose session ended. Handle the B3.4 revocation event by reauthorizing that user's sockets on this process at once. The interval comes from the configuration module, and tests drive it through an injectable scheduler.
- **Depends on:** B3.7.
- **Do NOT touch:** cross-process delivery of the revocation (B3.9), the 30-second value (§6.2, gate 4).
- **Acceptance criteria:** after a removal the user's socket leaves the board room on the revocation event; with the revocation event suppressed, the next reauthorization tick removes it (the 30-second bound); a revoked session's socket is disconnected at the next tick; a fetch triggered by a late signal is rejected by the HTTP authorization (the second half of the accepted residual risk); one tick for many sockets uses a bounded number of queries.
- **Notes:** The accepted residual: a revoked user may receive ID-and-revision messages for up to 30 seconds (System Design §4.8.3). Both halves are tested, never assumed.

### D. Two processes

### [B3.9] Redis adapter, cross-process revocation and readiness

- **Scope (do exactly this):** Add a Redis service to `docker-compose.yml` (pinned version, localhost-bound, healthcheck) and to the services `.github/workflows/ci.yml` starts. Add the Socket.IO Redis adapter so room broadcasts reach sockets on every process, route the worker's publishes through Redis, and deliver the revocation event to every process. Add the Redis readiness probe as `degraded` (B0.11 `readiness.module.ts`). Redis loss degrades live delivery only: commands, reads and the probe keep working.
- **Depends on:** B3.8.
- **Do NOT touch:** Redis as a cache, job store, session store or permission store (System Design §4.7, ADR-0006), the two-process Compose profile (B3.10).
- **Acceptance criteria:** with two spawned API processes and the worker, a signal from a command on one process and from a job in the worker reaches a socket on the other process; a revocation on one process removes the user's subscriptions on the other; with Redis stopped, `/health/ready` reports `degraded`, commands succeed and the probe still repairs state; when Redis returns, delivery resumes without restarting the API.
- **Notes:** Update the CI description in `AGENTS.md` Commands and `docs/guide.md` §12 and §9 (readiness). **Approval gate:** `@socket.io/redis-adapter` and a Redis client (for example `redis`).

### [B3.10] Two-process Compose profile and reverse proxy

- **Scope (do exactly this):** Add a Compose profile that runs two API processes from the API image, the worker, Redis and the reverse proxy chosen for decision 1, with cookie-based sticky routing so long-polling sessions stay on one process, WebSocket upgrades forwarded, and the proxy's address configured as the only trusted proxy for client-IP forwarding (B0.10, B1.10). Document the rate-limit behavior chosen for decision 2. Add the commands to `AGENTS.md` and `docs/guide.md`.
- **Depends on:** B3.9.
- **Do NOT touch:** HTTPS certificates and production hosting (DT and FV), the single-process default Compose setup.
- **Acceptance criteria:** with the profile up, a smoke script shows WebSocket and long-polling clients both work through the proxy and that a long-polling session stays on one process across requests; requests reach both processes; a forwarded client IP is trusted only from the proxy; the documented rate-limit behavior is demonstrated by a test (one account over the limit on one process).
- **Notes:** The proxy image and its configuration are reused in FV, so keep the configuration in one file. Two processes on one host show process independence, not host-failure tolerance (§3.1).

### [B3.11] Load driver shared with the Backend Gate

- **Scope (do exactly this):** Add an in-repo load driver (decision 3) built on `socket.io-client` and the HTTP client already in use: it signs in N users, subscribes them to one board, runs a configurable mix of commands, and measures for each expected eligible delivery the time from the change's persistence (`persistedAt`, or the receipt time for changes without one) to the client's refetch completing, counting never-observed updates as failures (System Design §9.2). It writes a result file and exits non-zero when a configured threshold is missed.
- **Depends on:** B3.10.
- **Do NOT touch:** the V-13 dataset, duration and rates (fixed at the Backend Gate), product code.
- **Acceptance criteria:** a short run with a few users on the two-process profile produces percentiles and a missed-update count; a run with deliberately dropped messages reports them as missed; the driver's own clock assumptions are written in its README section.
- **Notes:** The full 15-user AC-15 run is part of V-13 at the Backend Gate; B3 uses the driver at small scale in B3.12.

### E. Evidence

### [B3.12] V-10 suite (stop point)

- **Scope (do exactly this):** On two spawned API processes with Redis, add the V-10 scenarios: users on different processes receive each other's authorized invalidations and never a card field; Redis messages dropped (Redis paused or a filtering hook) leave a gap that the probe detects and a refetch repairs; one process stopped makes its clients reconnect to the other, resubscribe with authorization, and catch up through the probe; revocation racing subscription (barrier between the subscription's authorization read and the revocation commit) and revocation racing a send end within the 30-second bound with every triggered fetch rejected; the subscribe-then-snapshot race (barrier holding a commit between acknowledgement and snapshot) cannot leave the client behind once it compares revisions; no message is observed before its commit. Add the API-level parts of AC-15 (a small load-driver run with its result) and AC-16 (after reconnecting, the probe and snapshot include changes made while disconnected; a lost save response is reconciled with B2.3, not replayed).
- **Depends on:** B3.11.
- **Do NOT touch:** product code (a failure is reported), client behavior (F3).
- **Acceptance criteria:** every scenario passes 20 consecutive runs; each barrier scenario fails when its guard is removed (negative control); the handoff maps each V-10 clause to a test.
- **Notes:** **Stop point.** If V-10 fails, do not close the phase; report the output.

### [B3.13] Phase evidence

- **Scope (do exactly this):** Check that every path-table row that changes visible state has an invalidation test, write the traceability table for FR-27, FR-28 (server side), NFR-02 (live delivery), NFR-04, AC-15 and AC-16 (API level) → test names, run the full suite and list the security settings chosen in the phase.
- **Depends on:** B3.12.
- **Do NOT touch:** product code beyond a defect the checks expose (reported, then fixed in a separate approved step).
- **Acceptance criteria:** the meta-test passes; the full unit and integration suite passes with no regression in B0–B2; the table has no empty cell without a reason.
- **Notes:** The phase close (template C) follows.

## 4. Suggested Handoff Points

Write a task handoff entry in `docs/logs/tasks/` at these points before continuing:

- After B3.2 (gateway and subscriptions; list the socket limits chosen).
- After B3.4 (publisher and governance wiring).
- After B3.6 (every visible-state path publishes; list any path-table mismatch found).
- After B3.8 (probe and reauthorization).
- After B3.11 (two processes; list the proxy configuration and the rate-limit behavior).
- After B3.12 (**stop point**: V-10 result).
- After B3.13 (phase evidence; then close the phase with template C and include the actual hours spent to recalibrate B4).
