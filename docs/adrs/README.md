# Architecture Decision Records — Workaholyx

This directory holds the architecture decisions that shape Workaholyx: the choices that are expensive to reverse or that the system's correctness depends on. They come from [PRD v1.2](../prd.md) (2026-09-24), [System Design v1.12](../system-design.md) (2026-12-22) and [ERD v1.8](../erd.md) (2026-12-22).

"Accepted" means the design is agreed, not implemented or verified. Each ADR names the verification entries (V-xx, System Design §9.2) that must pass first.

Smaller decisions and configured values (sessions, token derivation, membership episodes, attachment handling, card ordering, limits and lifetimes) stay in System Design §6.2, §8 and the ERD. They do not get their own ADR.

## Index

| ADR | Decision | Source |
| --- | --- | --- |
| [0001](0001-modular-monolith-on-postgresql.md) | Modular monolith (Next.js, NestJS, worker) with PostgreSQL as the single authority | D-01–D-03, D-11 |
| [0002](0002-read-committed-with-explicit-hierarchical-locks.md) | READ COMMITTED with explicit top-down row locks | R-03 |
| [0003](0003-conflict-classification-signed-observed-context.md) | Conflict classification from signed observed context; no first/last-writer-wins | R-02, D-17, D-22, D-23 |
| [0004](0004-operation-receipts-single-transaction-and-reconciliation.md) | Operation receipts with single-transaction execution and a reconciliation tombstone | R-07 |
| [0005](0005-dispute-timeliness-and-conservative-window-anchor.md) | Dispute timeliness at DB registration; commit-verified window anchor | D-09, R-01 |
| [0006](0006-realtime-invalidations-and-http-snapshots.md) | Realtime invalidations; state from HTTP snapshots | D-04 |
| [0007](0007-deletion-and-restore-never-revive-data-or-access.md) | Deletion journal and fail-closed restore | D-07, D-08, D-12, R-04, R-05 |
| [0008](0008-single-host-docker-compose-ec2-then-lightsail.md) | Single host with Docker Compose: EC2, then Lightsail | D-05, D-06, D-14 |
| [0009](0009-stored-refusals-name-their-field.md) | Stored refusals name their field; amends the receipt redaction rule of ADR-0004 | R-07 |
| [0010](0010-browser-reaches-the-api-under-one-origin.md) | The browser reaches the API under `/api` on one origin; a proxy removes the prefix | System Design §3, §8.1 |

## Conventions

- One file per decision: `NNNN-kebab-case-title.md`, numbered sequentially and never reused.
- Write an ADR only for a decision that is costly to reverse or that correctness depends on.
- Status: `Proposed`, `Accepted`, `Superseded by ADR-NNNN`, or `Deprecated`, with a date. A superseding ADR links the old one, and the old one's status is updated.
- Sections: **Status**, **Context**, **Decision** (ending with `Sources:`), **Alternatives Considered** (genuine contenders only), **Consequences** (positive, and negative/risks).

## Template

```markdown
# ADR-NNNN: <Short decision title>

## Status
Proposed | Accepted | Superseded by ADR-NNNN — YYYY-MM-DD

## Context
<Forces and constraints that led here>

## Decision
<The decision, stated plainly>

Sources: <PRD / System Design / ERD references>

## Alternatives Considered
- **<Option>:** <why not chosen>

## Consequences
Positive:
- ...

Negative / Risks:
- ...
```
