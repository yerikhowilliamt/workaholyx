# Phase B3: Realtime

**Estimate:** 50–70 focused hours (about 3–4 weeks)
**Depends on:** B2 closed
**Verification:** V-10

## 1. Task summary

Tell authorized clients that state changed, without ever sending card data over the socket, and prove that missed messages are recoverable. Includes the bounded two-API-process experiment with the Socket.IO Redis adapter (System Design §3.1, ADR-0006).

Covers FR-27, FR-28 (server side), NFR-02 (live delivery), NFR-04; AC-15 and AC-16 at API level.

## 2. Scope

In scope:

- Socket.IO gateway on the API process: handshake authentication from the session cookie, origin allow-list, per-connection and per-message limits.
- Subscriptions to board, card and user (notification) scopes, each authorized against current database state and acknowledged.
- Post-commit invalidation publisher: opaque scope IDs and revision numbers only, published after commit from every B1/B2 command path that changes visible state; publish failure never changes the command outcome.
- Revision probe endpoint for reconnect, focus and periodic checks.
- Reauthorization of every socket's subscriptions every 30 seconds; revocation events from B1 governance commands remove affected sockets from rooms on every process.
- Redis adapter and a Compose profile running two API processes behind a reverse proxy with sticky sessions for long-polling.
- Readiness reports Redis loss as degraded, not failed.
- Rate-limit counters on the two-process profile: share them between processes, or document that each process counts separately (System Design §7.1).

Out of scope: client reconnection logic, stale indicators and draft handling (F3); dispute-related invalidations beyond what the case revision needs (added in B4 using the same publisher).

## 3. Affected areas

New Realtime module. Every command path from B1 and B2 gains one post-commit publish call; the publish call must sit outside the transaction.

## 4. Approach and decisions

- **Post-commit hook:** the transaction helper from B0 collects invalidations during the transaction and publishes them only after COMMIT succeeds. This keeps publish calls out of business code.
- **Reverse proxy for the experiment:** Caddy or nginx; the same choice is reused in FV. Decide once here.
- **Redis:** added to Compose now, used only as the adapter. Not a cache, not a job store (System Design §4.7).

## 5. Risks and unknowns

- **Subscribe/snapshot race.** A client can subscribe after a change but fetch a snapshot before it. The acknowledgement plus revision probe must close this gap; test it with a barrier.
- **Revocation versus send.** A revoked user may receive ID-and-revision messages for up to 30 seconds (accepted residual risk); any fetch they trigger must fail. Test both halves.
- **Load test tooling** for the gate needs a socket-capable load client. Choose it now so B3 tests and BG load tests share it (approval gate: new dev dependency).

## 6. Implementation steps

1. Gateway with handshake auth, origin check and limits.
2. Subscription authorization and acknowledgement for each scope.
3. Post-commit publisher in the transaction helper; wire every existing command path.
4. Revision probe endpoint.
5. Periodic reauthorization and cross-process revocation.
6. Redis adapter, two-process Compose profile and reverse proxy.
7. V-10 suite.

## 7. Testing strategy

- Integration with real socket clients: unauthorized subscription rejected; invalidation received after commit and never before; payload contains no card fields.
- Multi-process: users on different processes receive each other's invalidations; drop Redis messages and prove the revision probe repairs the gap; stop one process and prove reconnection plus resubscription on the other.
- Concurrency: revocation racing subscription and send.

## 8. Definition of done

- V-10 passes on the two-process profile.
- Every path in the path table that changes visible state (B1 governance paths, B2 command and job paths) has a test asserting its invalidation; B4 and B5 extend the table.
- No regression; context log written.
