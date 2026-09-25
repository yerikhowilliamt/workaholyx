# Phase B5: Retention, Purge, Backup and Restore

**Estimate:** 60–90 focused hours (about 3–5 weeks)
**Depends on:** B4 closed
**Verification:** V-07 (retention and purge parts), V-08, V-09, V-16 (restore part); a local restore drill as the rehearsal for V-14

## 1. Task summary

Make deleted data stay deleted and revoked access stay revoked, including after a restore. Implement the purge protocol with the independent deletion journal, retained-file cleanup, retention pruning, scheduled backups, the security journal, and the fail-closed restore procedure (ADR-0007).

Covers FR-22 (retention), FR-33 (purge), NFR-06; D-07, D-08, D-12; AC-46 (cleanup side), AC-47, AC-51, and the B5 parts of AC-13 (permanent deletion removes notifications), AC-28 (and comment histories), AC-29 (cleanup waits for a timely dispute) and AC-45 (the purge removes both kinds of evidence).

## 2. Scope

In scope:

- CardDeletionRecord from ERD §2.6.
- `PURGE_CARD` job with the six idempotent steps of System Design §5.4.2 and recorded progress; UI-facing states pending, cleanup in progress, completed.
- **Purge admission on every path:** once `purgeAuthorizedAt` commits, every admitting command for the card is rejected (System Design §5.4.2 step 1: workflow, metadata, comments, objections and upload finalization), with one path-table test per command.
- **Path table for B5 paths:** lock order for purge authorization, the final purge and retained-file cleanup; the final purge advances `boardRevision` and publishes an invalidation, because the card leaves the summary.
- Deletion journal writer (`deletion-journal/{cardId}/intent|complete`) with Object Lock governance mode on MinIO; `CHECK_DELETION_JOURNAL` reconciliation job.
- Retained-file cleanup `CLEAN_RETAINED_FILE` (System Design §5.4.3), enqueued by the finalizer and by case closure.
- Retention pruning: receipts after 7 days, succeeded jobs after 7 days, sessions and tokens 30 days after end.
- S3 adapter for the B1 `SecurityEventPublisher` (`security-journal/…`).
- Backup process: compressed `pg_dump` every 8 hours to `backups/…`, snapshot-time metadata, 7-day retention, failure alert hook.
- Maintenance mode that blocks public access and stops external-effect workers.
- Restore tooling and runbook implementing System Design §5.3 and §5.4.4 steps 1–7, stopping if either journal cannot be listed.
- Separate credentials per prefix, reproduced in MinIO policies, so least privilege is tested before AWS.

Out of scope: the AWS drill with real detection and timing (FV, V-14), monitoring and alarms on AWS (FV).

## 3. Affected areas

New Recovery and deletion module; hooks into B4's finalizer and case closure; B1's security event sites; the job runner (three new job types); every admitting command path (purge admission check); Compose (backup service, MinIO buckets and policies).

## 4. Approach and decisions

- **Restore tooling as scripts plus a CLI entrypoint in the API codebase,** so recovery steps reuse the same domain code and are testable in CI.
- **Crash testing:** the purge job exposes step boundaries to the barrier helper so tests can kill the worker between any two steps and resume.

## 5. Risks and unknowns

- **Resurrection through late uploads or old object versions (V-07).** The drain step depends on B2's 15-minute upload expiry; tests shorten it through configuration.
- **Restore reviving access (V-09).** Must be proven by restoring a real dump taken before revocations, not by mocking.
- **Object Lock support differences** between MinIO and S3; re-verify on AWS in FV.
- **Operator steps.** Parts of the restore are human decisions (for example restoring a lost owner). The runbook must say exactly where the tooling stops.

## 6. Implementation steps

1. Deletion record schema; journal writer and Object Lock bucket configuration.
2. Purge job, steps 1–6, with progress and resumption; the admission check on every admitting path; board revision and invalidation at the final purge.
3. Deletion journal reconciliation job.
4. Retained-file cleanup job and its triggers.
5. Retention pruning jobs.
6. Security journal adapter.
7. Backup service with metadata and retention.
8. Maintenance mode.
9. Restore tooling and runbook, including the anchor snapshot-time rule.
10. Local end-to-end restore drill and the V-07, V-08, V-09 suites.

## 7. Testing strategy

- Integration: purge removes every card-owned row, receipt, job and notification, and leaves only the minimal record; retained files stay until their matter settles.
- Crash tests: kill after authorization, after journal intent, after object deletion, and during database purge; resume without early completion.
- Path table: after purge authorization, each admitting command is rejected; lock-order assertions for purge authorization, the final purge and retained-file cleanup.
- Restore tests: restore a dump containing a later-deleted card, a later-removed membership, a later password change and a consumed invitation; prove none revive and maintenance stays closed when a journal is unavailable.

## 8. Definition of done

- V-07, V-08, V-09 pass; V-16 restore part passes.
- The path table covers the purge admission check for every admitting command and lock order for every B5 path.
- A local restore drill following the runbook succeeds and its timing is recorded (a rehearsal, not V-14 evidence).
- No regression; context log written.
