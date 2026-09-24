# ADR-0002: READ COMMITTED with explicit, top-down row locks

## Status
Accepted (resolves design gate R-03) — 2026-09-24. Verification: V-01, V-10, V-13.

## Context
Governance changes (removal, deactivation, departure, invitation acceptance) race with card writes that depend on the membership being changed. Last-owner protection must hold across all affected scopes of a cascade. Objection registration must not slip past case closure or purge authorization. Without a documented order, the many paths (commands, workers, intake, archive, upload finalization, purge) could deadlock or over-serialize.

## Decision
- Every business transaction runs at **READ COMMITTED** and takes explicit row locks top-down: **organization → workspace → board → card → entity rows**, sorted by ID within a level. No path acquires a higher level after a lower one.
- The organization row acts as an access guard. Ordinary protected writes take it `FOR SHARE`. Governance changes take it `FOR UPDATE`, which waits for in-flight writes and briefly blocks new ones.
- Every path has a documented row in the lock matrix (System Design §4.8.3). Any transaction that advances `Board.boardRevision` holds the board `FOR UPDATE` from the start. Upgrading a `FOR SHARE` lock later in the same transaction is forbidden.
- Comment creation and retained-file cleanup take the card row `FOR SHARE`, so new comments do not serialize each other.
- Board-summary reads use a short `REPEATABLE READ, READ ONLY` transaction and take no locks (ADR-0006).
- A deadlock abort is treated as a bug: it is logged as an error, followed by one bounded retry that rechecks all business conditions.

Sources: System Design §4.2, §4.8.3; ERD §5.3.

## Alternatives Considered
- **Constraints and optimistic version checks alone:** rejected. Cross-row rules such as last owner, five active attachments and cross-scope authority cannot be enforced that way (ERD §5.3).
- **A finer-grained scheme instead of the organization guard:** not adopted. For teams of 4–15 people the design accepts some lost concurrency in exchange for auditable, all-or-nothing cascades. V-01 measures the contention.

## Consequences
Positive:
- A cascade is all-or-nothing and cannot interleave with a card write that relies on the removed authority.
- One ordering rule, applied by commands and workers alike, makes deadlocks a detectable defect rather than a routine event.

Negative / Risks:
- Governance changes serialize against every card write in the organization. Summary-visible writes on one board serialize on the board row. Both are expected to be negligible at this scale but are unmeasured.
- Every new path must be added to the lock matrix. A path that skips it silently weakens the guarantees.
- Proving the guarantees needs barrier-driven concurrency tests against real PostgreSQL; mocked transactions prove nothing.
