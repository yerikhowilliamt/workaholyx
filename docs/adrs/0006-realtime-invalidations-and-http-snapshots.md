# ADR-0006: Realtime as authorized invalidation signals; state comes from HTTP snapshots

## Status
Accepted (includes D-04) — 2026-09-24. Verification: V-10, V-11, V-13.

## Context
NFR-01 targets at least 95% of updates visible within two seconds for 15 active users. Live messages can be lost on disconnects, process restarts, or Redis Pub/Sub drops. Pushing card contents over sockets would make authorization of every delivery critical and would leak data after revocation. The learning objective also calls for a multi-process realtime demonstration.

## Decision
- **HTTP carries every command and read. Socket.IO only signals that something changed.** Invalidations contain opaque scope IDs and revision numbers, never card data. Clients refetch through normal authorized reads.
- **Full board-summary snapshots** (D-04) with a `boardRevision` captured in the same short `REPEATABLE READ, READ ONLY` transaction. Card detail loads separately; comments, history and notifications use cursor pagination on `(createdAt, id)`.
- The client reconciles on reconnect, on focus and on bounded periodic probes. Subscriptions are acknowledged and followed by a snapshot, so subscribe/snapshot races cannot leave a client permanently behind. Older responses never replace a newer revision.
- While disconnected or stale, the client shows a stale indicator and disables mutations. Reconnect = authenticate → reauthorize subscriptions → reconcile unknown operations → fetch snapshots → re-enable actions.
- **Revocation:** after commit a governance transaction publishes a revocation event and processes drop affected sockets from rooms. Each process also reauthorizes every socket's subscriptions every **30 seconds**. The accepted residual: a revoked user may receive ID-and-revision invalidations for up to 30 seconds. Any fetch those trigger is rejected.
- **Scaling experiment only:** two API processes behind a reverse proxy with the Socket.IO Redis adapter and sticky routing for long-polling fallback. Redis is not a job store, cache or permission store.

Sources: System Design D-04, §3.1, §4.6, §4.8.3, §8.2.

## Alternatives Considered
- **Pushing card data over sockets:** rejected. Every delivery would carry authorization risk, and lost messages would still need reconciliation.
- **Incremental/delta board payloads:** not adopted. Boards have tens of cards, so full snapshots are simpler. Payload size and latency are still unmeasured.
- **WebSocket-only transport (no long-polling fallback):** recorded as an alternative with different compatibility trade-offs. Fallback plus sticky routing is the proposed default for the experiment.

## Consequences
Positive:
- Lost messages degrade freshness, not correctness. Revision reconciliation repairs them.
- Authorization is concentrated in HTTP reads.

Negative / Risks:
- Each change costs an extra round trip (signal → fetch), which counts against the two-second target.
- Full snapshots will not scale to large boards. Revisit this when board size grows.
- Two processes on one host show process independence, not host-failure tolerance.
