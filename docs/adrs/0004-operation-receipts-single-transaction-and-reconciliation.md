# ADR-0004: Operation receipts — single-transaction execution and a reconciliation tombstone

## Status
Accepted (resolves design gate R-07) — 2026-09-24. Verification: V-04, V-17.

## Context
Connections drop after a commit but before the response arrives. The client then does not know whether its action applied. Blindly retrying can duplicate history and notifications. Treating "no receipt found" as "never happened" is also wrong, because the original transaction may still be in flight. The PRD forbids offline mutation queues and blind replay (NFR-04).

## Decision
- The client generates a **UUIDv7 `operationId`** per user intent. It is bound to the actor and a hash of the canonical command payload. Reusing it with a different payload is an error.
- A card command **inserts its receipt and executes its business logic in the same transaction**. A concurrent duplicate blocks on the receipt's unique index and then returns the stored outcome. There is no separate "processing" state and no executor lease.
- Outcomes are `APPLIED`, `REJECTED`, `DISPUTE_RECORDED`, and `NOT_APPLIED`. `UNKNOWN` exists only on the client.
- After a lost response the client calls `reconcile(operationId)`. If no receipt exists, the server inserts a `NOT_APPLIED` **tombstone**. That insert waits for any in-flight transaction holding the same ID. The result is exactly one of: the original's outcome, or a tombstone that guarantees the original can never commit.
- **Horizon:** IDs more than 24 hours in the past or 10 minutes in the future are rejected (`OPERATION_EXPIRED`). Clients correct their offset from the server `Date` header. Receipts are deleted after 7 days, so an expired ID can never execute again.
- Receipts store only IDs, versions and outcome codes. Permanent card deletion removes receipts scoped to the card (`OperationReceipt.cardId`).
- A duplicate returns the stored outcome but still passes current read authorization and deletion redaction.

Sources: System Design §4.3, §4.8.4, §5.1; ERD `OperationReceipt`.

## Alternatives Considered
- **Durable intake followed by separate execution with a lease:** rejected for commands. It introduces a processing state, stale executors and fencing. Leases are kept only for jobs (ADR-0001).
- **Plain lookup to decide whether to retry:** rejected. Absence of a receipt does not prove an in-flight transaction cannot still commit; only the tombstone fence does.

## Consequences
Positive:
- Exactly one visible outcome per intent, including across API processes.
- The client has a definitive answer before deciding whether to resubmit with a new ID.

Negative / Risks:
- Depends on reasonably correct client clocks after offset correction. A badly skewed client gets `OPERATION_EXPIRED`.
- After a restore, receipts newer than the snapshot are lost. Clients discard pending operations after the forced sign-in (ADR-0007).
