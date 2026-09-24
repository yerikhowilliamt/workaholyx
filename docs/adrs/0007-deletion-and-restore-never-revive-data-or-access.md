# ADR-0007: Deletion and restore never revive deleted data or revoked access

## Status
Accepted (D-07, D-08, D-12; resolves design gates R-04 and R-05) — 2026-09-24. Verification: V-07, V-08, V-09, V-14.

## Context
- Permanent deletion is allowed only for never-started To Do cards, after their own seven-day window. Afterwards only a minimal record (card ID, actor, time) may remain (FR-33).
- Backups run every 8 hours, with RPO ≤ 12 h and RTO ≤ 4 h (NFR-06), on a self-managed PostgreSQL.
- Restoring an older database can resurrect deleted cards, revoked memberships, old passwords, consumed links, sessions and pending emails. NFR-06 forbids all of these, and accepts that users may need to sign in again.
- A crash can interrupt a purge at any step, and a late upload could recreate a file.

## Decision
**Backups:** a compressed `pg_dump` every 8 hours to private S3 via a write-only role, retained **7 days** (D-12). Deleted data may exist in backups for at most those 7 days, but must never reappear after a restore (D-08).

**Deletion journal and purge.** An independent S3 journal records card IDs only. It is write-only for the worker and protected by Object Lock for 30 days, longer than backup retention. The `PURGE_CARD` job runs idempotent, resumable steps:
1. Authorize in the database. From then on, every new command on the card is rejected.
2. Write the journal intent. *Nothing is destroyed before it exists.*
3. Wait for upload attempts to expire (at most 15 min).
4. Delete the card's S3 prefixes and verify they are empty.
5. Purge the card subtree, receipts, jobs and notifications in one transaction, and insert the minimal record.
6. Write the journal completion entry.

**Fail-closed restore.** Before reopening access:
1. Revoke every session, invalidate every pending invitation and auth token, and cancel pending emails.
2. Replay revocations, never grants, from a security journal of access-removing events.
3. Force a password reset for passwords changed after the snapshot.
4. Re-purge every journaled card that still exists.
5. Verify attachments against the object store.
6. Verify pending dispute anchors with the snapshot-time rule.

If either journal cannot be read, the system **stays in maintenance**.

Sources: System Design D-07, D-08, D-12, §5.2–5.4; ERD §5.1, §5.5; PRD NFR-06, AC-51.

## Alternatives Considered
- **Soft delete:** incompatible with the PRD. Contents must not survive as a hidden archive.
- **Recording deletions only in the database:** rejected. Restoring an older database would lose the record and revive the card.
- **Precise replay from the security journal alone:** rejected. The journal is written after commit and can miss an entry after a crash. The unconditional step 1 covers the gap.
- **Managed database with built-in backups:** a possible later response to recovery needs (System Design §7.3). Not adopted now, because of budget and the host-operation learning goal.

## Consequences
Positive:
- Every destroyed card is journaled, so any restored database can be made safe.
- A crash at any purge step resumes from durable progress.

Negative / Risks:
- Every restore forces all users to sign in again and owners to resend invitations. Changes after the snapshot are lost.
- If a backup predates the purge authorization, the card comes back. The owner must request deletion again, which counts as data loss within RPO.
- Significant machinery: two journals, Object Lock, separate IAM roles and a reconciliation job. All targets are unproven until a restore drill passes (V-14).
- Same-account storage does not protect against account-wide loss.
