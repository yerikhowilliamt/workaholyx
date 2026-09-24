# ADR-0001: Modular monolith with PostgreSQL as the single authority

## Status
Accepted — 2026-09-24. Design baseline; not yet implemented or verified.

## Context
Workaholyx is a collaborative Kanban product for teams of 4–15 people. The hard part is not throughput. It is keeping coupled invariants correct under concurrency: scoped membership and ownership, last-owner protection, review rules, dispute windows, evidence retention and delayed deletion. These rules cross the membership, card, dispute and deletion areas, often in one transaction.

The project is also a learning and portfolio vehicle (NestJS, Next.js, Socket.IO, Redis, containers and cloud are named learning directions, PRD §8.1). It is run by one operator on IDR 300,000 per month.

## Decision
- **Next.js** renders the UI and may proxy requests. It never writes to the database and has no authorization logic of its own.
- **NestJS** owns every business command, authorization decision and transaction boundary, and serves HTTP and Socket.IO. Commands are named business actions (`start`, `submit`, `approve`, `claim-case`, and so on) with no generic status-setting endpoint (D-03). Authorization is reusable backend policy evaluated over **fresh database state**, never over session claims or UI state (D-01).
- **PostgreSQL** holds all authoritative state, including sessions, receipts, notifications and jobs. Structural rules are database constraints. Cross-row rules run in coordinated transactions (ADR-0002). **Its host clock is the only time authority** (NTP-synchronized) for deadlines. Prisma is the candidate ORM (D-11), with hand-written SQL for partial indexes, deferrable constraints and locks.
- A **worker** process shares the domain code and runs **PostgreSQL-backed typed jobs** created in the same transaction as the change that needs them (email, anchor verification, finalization, cleanup, purge). Workers claim jobs with `FOR UPDATE SKIP LOCKED` and lease-generation fencing. Required in-app notifications are inserted in the same transaction as the mutation (D-02).
- Internal modules (Identity, Membership, Workspace & board, Card workflow, Attachments, Disputes, Operations, Jobs, Realtime, Recovery) are logical boundaries, not deployable services.

Sources: System Design D-01–D-03, D-11, §1, §3, §4.1–4.3, §4.7, §6; ERD §1.1, §5.

## Alternatives Considered
- **Microservices:** rejected. Membership, card and dispute invariants must commit atomically. Splitting them needs distributed coordination to solve what one PostgreSQL transaction already solves, and a solo operator could not run it (System Design §7.3).
- **Next.js full-stack writing to the database:** rejected. It would create a second write and authorization path.
- **Redis or a message broker for jobs, caching or permissions:** rejected for the MVP. Enqueueing would not be atomic with the commit, and it adds infrastructure without a measured need. Redis appears only in the realtime scaling experiment (ADR-0006).

## Consequences
Positive:
- Business change, history, notifications and jobs commit or roll back together.
- Revocation applies on the next request, because authority is always read from the database.
- One deploy unit and a small operational footprint.

Negative / Risks:
- PostgreSQL is a single bottleneck and failure domain. Tuning must follow measurement (V-13), and recovery is our job (ADR-0007).
- Module boundaries depend on discipline and review.
- Jobs are not exactly-once externally. An email may be sent twice, which is mitigated by stable keys and re-derived links.
- Prisma does not prove concurrency. Critical paths are SQL and need real-PostgreSQL tests.
