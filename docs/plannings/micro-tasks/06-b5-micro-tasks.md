# Micro-Task Plan: Phase B5 — Retention, Purge, Backup and Restore

## 1. Scope

This plan breaks down [Phase B5](../06-b5-retention-backup-restore.md) of the [implementation plan](../README.md) into micro-tasks. Scope is **backend-only**: purge authorization and the six-step purge with the independent deletion journal, journal reconciliation, retained-file cleanup, retention pruning, the S3 security journal, scheduled backups, maintenance mode, and the fail-closed restore tooling with its runbook and a local drill (ADR-0007). No AWS resources, no AWS drill or alarms (FV, V-14), no frontend code.

Task IDs use the `B5.N` form. B5 starts after B4 is closed (the B4 phase-close entry in `docs/logs/tasks/`).

**Rules that apply to every task below** (the rules of the B1–B4 micro-task plans, §1 of each, still apply):

- **Nothing is destroyed before its journal intent exists.** Every destructive step checks its precondition from durable state (database row or confirmed S3 object), never from memory, so a crash at any point resumes correctly (System Design §5.4.2).
- **Never report completion early.** The card shows "cleanup in progress" from purge authorization until the database purge commits; only then is it gone (§5.4.2).
- **Local only.** Everything runs against Compose PostgreSQL and MinIO. Creating or changing an AWS resource is gate 3, and running a step against a deployed environment is gate 5; neither is part of any task here. The restore tooling is implemented and tested locally (AGENTS.md gate 5 allows that).
- **Real dumps.** Restore tests restore a real `pg_dump` taken before the changes under test, into a separate database created by the test harness, never a mocked restore (phase plan §5).
- **Crash tests** kill the worker process between purge steps through barrier step boundaries (phase plan §4) and resume with a fresh process.
- **Path table.** Purge authorization, the final purge and retained-file cleanup get rows with lock-order, `boardRevision` and invalidation tests; every admitting command gets a test showing it is rejected after purge authorization.
- Logs, job errors and journal entries carry identifiers and times only, never card contents (System Design §7.4).

### Decisions on the open points (settled 2026-10-01)

On 2026-10-01 the user chose the proposed default for all five. The tasks below refer to them as decisions 1–5. Decision 3 approves the backup image as an infrastructure item; its exact pinned versions are still reported in B5.10.

| # | Point | Where | Decision |
| --- | --- | --- | --- |
| 1 | System Design §5.4.2 records purge progress "in the `PURGE_CARD` job's progress", but the `Job` table has no progress column, and adding one is gate 2. | B5.4 | Keep a step number in the job's payload (identifiers and the step only), updated under lease fencing; every step also checks its own completion from durable state, so a lost update only repeats an idempotent step. |
| 2 | Retention pruning has no `JobType` value (the phase plan says "three new job types": `PURGE_CARD`, `CHECK_DELETION_JOURNAL`, `CLEAN_RETAINED_FILE`). | B5.6, B5.8 | Pruning runs as a scheduled routine inside the worker, without job rows. `CHECK_DELETION_JOURNAL` is a self-rescheduling job (each run enqueues the next with an idempotency key per period). |
| 3 | The backup process needs `pg_dump` for PostgreSQL 18 and an S3 upload, which the API image does not have (B0.12: production dependencies only, no tools). | B5.10 | A small backup image built from the pinned PostgreSQL 18 image plus a pinned S3 command-line client (the MinIO client `mc`, which also speaks to AWS S3), with its own Dockerfile and Compose service. The image was approved with this decision. |
| 4 | Restore step 1 cancels every pending `SEND_EMAIL` job, but `JobStatus` has no cancelled value (gate 2 to add one). | B5.12 | Set those jobs to `DEAD` with the sanitized `lastError` `CANCELLED_BY_RESTORE`, so they stay visible and auditable instead of being deleted. |
| 5 | Maintenance mode needs a switch that survives a restore. A switch stored in the database would come back with the backup's old value. | B5.11 | A process-level setting read at start-up (an environment variable). In maintenance the API answers every route except the health endpoints with 503 `MAINTENANCE`, and the worker claims no job with an external effect. Reopening means restarting without the setting after the checks pass. |

## 2. Sequencing Overview

Sizes: S about 2–3 hours, M about 4–5, L about 6–8. The phase estimate (60–90 focused hours) stays in the phase plan.

1. **Storage and permissions.** B5.1 (deletion record, journal bucket) → B5.2 (least-privilege credentials).
2. **Permanent deletion.** B5.3 (purge authorization and admission) → B5.4 (purge steps) → B5.5 (crash resumption and deletion records) → B5.6 (journal reconciliation).
3. **Cleanup and retention.** B5.7 (retained files) → B5.8 (pruning) → B5.9 (security journal).
4. **Backup and recovery.** B5.10 (backup) → B5.11 (maintenance mode) → B5.12 → B5.13 (restore tooling) → B5.14 (runbook and drill).
5. **Evidence.** B5.15 (V-07, V-08, V-09, V-16 restore part, **stop point**) → B5.16 (phase evidence).

| Handoff group | Tasks | Size |
| --- | --- | --- |
| 1. Storage and permissions | B5.1–B5.2 | M, M |
| 2. Purge | B5.3–B5.4 | M, L |
| 3. Purge recovery and records | B5.5–B5.6 | M, S |
| 4. Cleanup, pruning and security journal | B5.7–B5.9 | M, S, S |
| 5. Backup and maintenance | B5.10–B5.11 | M, S |
| 6. Restore tooling | B5.12–B5.13 | L, L |
| 7. Runbook and drill | B5.14 | M |
| 8. Verification suites (stop point) | B5.15 | L |
| 9. Phase evidence | B5.16 | S |

**No npm package is expected in B5.** The S3 client from B0.11 covers Object Lock and listing. The backup image of decision 3 is an infrastructure item, approved with that decision.

**New environment variables** (each added with a fake value to `.env.example` by the task that needs it): the journal bucket name and the per-role credentials (B5.1, B5.2), the backup bucket and schedule (B5.10), the maintenance switch (B5.11).

## 3. Backend Micro-Tasks

### A. Storage and permissions

### [B5.1] Deletion record and the journal bucket

- **Scope (do exactly this):** Add one migration and the Prisma model for `card_deletion_records` (ERD §2.6: card ID without FK, workspace, deleting actor, deletion time) with the Q-17 index. Extend `minio-init` in `docker-compose.yml` to create a journal bucket with Object Lock enabled and a default governance-mode retention of 30 days (System Design §5.4.1), and add a deletion-journal writer port with an S3 adapter that writes `deletion-journal/{cardId}/intent` (card ID, workspace ID, authorization time, job ID) and `…/complete` (completion time), each confirmed by a read-back before it counts as written.
- **Depends on:** B4 closed.
- **Do NOT touch:** the purge job (B5.4), the security journal (B5.9), AWS (gate 3).
- **Acceptance criteria:** `pnpm migrate` and `migrate:diff` are clean; a journal entry cannot be deleted or overwritten within its retention through the application credentials (MinIO governance mode, tested); an uncertain write is retried with the same key and is idempotent; entries contain identifiers and times only.
- **Notes:** Object Lock behavior differs between MinIO and S3; FV re-verifies it on AWS (phase plan §5). The bucket split (journal separate from attachments) is the chosen layout; report it.

### [B5.2] Least-privilege credentials per prefix

- **Scope (do exactly this):** Reproduce the System Design §5.4.1 access table in MinIO policies and users created by `minio-init`: the application role reads, writes and deletes only `attachments/` and `uploads/`; the worker writes the deletion journal and both roles write the security journal, without read or delete; the backup role writes `backups/` only; a recovery role reads the journals and backups. Wire each process to its own credentials.
- **Depends on:** B5.1.
- **Do NOT touch:** AWS IAM (FV), the attachment code paths beyond their credentials.
- **Acceptance criteria:** a test per role shows each allowed action succeeds and each action outside its prefix or verb is refused by MinIO (including the application deleting a journal or backup object and the backup role reading a backup); the API and worker still pass their existing S3 tests with their new credentials.
- **Notes:** Separate container names do not create separate identities on AWS (System Design §8.2); the AWS mapping is FV's work. These are reported security settings.

### B. Permanent deletion

### [B5.3] Purge authorization and the admission gate

- **Scope (do exactly this):** Add the authorization step called from the B4.2 finalizer hook and the B4.11 closure hook: under the card gate (organization and workspace `FOR SHARE`, board and card `FOR UPDATE`), when the card's request is `PENDING`, its `DELETION_REQUESTED` change has a verified anchor, its deadline has passed, it is `FINAL` or `RESOLVED` by a decision that kept the deletion, and the card has no open case, set `purgeAuthorizedAt`, mark the request `PURGE_AUTHORIZED`, enqueue `PURGE_CARD`, advance `boardRevision` and publish. Add the admission check: after authorization every admitting command for the card is rejected (System Design §5.4.2 step 1).
- **Depends on:** B5.2.
- **Do NOT touch:** the purge steps (B5.4), B4 decision logic beyond calling the hook.
- **Acceptance criteria:** the path table has a post-authorization test for every admitting command (workflow, metadata, comments, objections, upload issue and finalization, attachment removal, reorder), each rejected; a decision that upheld deletion before day seven does not authorize before the deadline (AC-46); a timely case unresolved after day seven blocks authorization; with a barrier, an objection registration and the authorization on one card serialize, and an objection that commits first blocks it; the summary and detail show "cleanup in progress".
- **Notes:** Once authorized, nothing can be admitted behind the purge (ADR-0005).

### [B5.4] The purge job, steps 2–6

- **Scope (do exactly this):** Implement `PURGE_CARD` with progress per decision 1. Step 2: write the journal intent and do not continue until it is confirmed. Step 3: if any upload attempt of the card has not passed `expiresAt`, reschedule the job for the latest expiry instead of waiting in-process. Step 4: delete everything under `attachments/cards/{cardId}/` and `uploads/cards/{cardId}/`, then list both and repeat until empty. Step 5, one transaction (board and card `FOR UPDATE`): delete receipts and jobs (except this one) for the card, delete the card (cascading to every card-owned table, notifications included), insert the deletion record with the actual completion time and the requesting actor, advance `boardRevision`, publish the invalidation. Step 6: write the journal completion entry, then mark the job done.
- **Depends on:** B5.3.
- **Do NOT touch:** retained-file cleanup (B5.7), restore (B5.12, B5.13).
- **Acceptance criteria:** after the purge no row references the card except its deletion record, no object exists under its prefixes, and its notifications are gone from every list (AC-13, AC-47 parts); step 4 never runs before a confirmed intent; with the upload expiry shortened through configuration, an attempt still open delays step 4 until it expires; a late object recreated before step 4's listing is deleted by the repeat; no step reports completion before step 5 commits.
- **Notes:** Step boundaries expose barrier checkpoints for B5.5 and B5.15 (phase plan §4). Bucket versioning stays off for attachments (§5.4.1); if that changes, step 4 must delete and list versions.

### [B5.5] Purge crash resumption and deletion-record reads

- **Scope (do exactly this):** Add the crash suite: kill the worker (SIGKILL on a spawned process) after authorization, after the journal intent, after object deletion and during the database purge; a fresh worker resumes from the first unfinished step and finishes exactly once. Add the deletion-record list for a workspace (Q-17), readable only by its active Workspace Owners and the organization's active Owners (AC-47).
- **Depends on:** B5.4.
- **Do NOT touch:** the purge steps themselves (a defect found is fixed under B5.4's scope in its own step).
- **Acceptance criteria:** every kill point resumes to the same final state, with one deletion record and one completion entry; no kill point leaves the card visible as completed while data remains; a member and an outsider cannot list deletion records; the record holds no title or content.
- **Notes:** V-08's crash clauses are re-run in B5.15 with the restore clause.

### [B5.6] Deletion-journal reconciliation

- **Scope (do exactly this):** Add `CHECK_DELETION_JOURNAL` as a self-rescheduling job (decision 2) that checks that every deletion record has both journal entries and that every intent without a completion belongs to a card still being purged; any other finding is logged at error level as an alert.
- **Depends on:** B5.5.
- **Do NOT touch:** alarm delivery (FV), restore (B5.13 uses the same listing code).
- **Acceptance criteria:** a record without an intent, a record without a completion entry, and an intent for a card that neither exists nor has a record each produce one alert line with identifiers only; a consistent state produces none; the job reschedules itself once per period.
- **Notes:** The check interval is a reported chosen value.

### C. Cleanup, retention and the security journal

### [B5.7] Retained-file cleanup

- **Scope (do exactly this):** Implement `CLEAN_RETAINED_FILE` (System Design §5.4.3), enqueued from the B4.2 finalizer hook when a removal change becomes `FINAL` and from the B4.11 closure hook for every removed file on the card. It rechecks under the card row `FOR SHARE` and the attachment row `FOR UPDATE` that the removal change is `FINAL` or `RESOLVED` and the card has no open case, sets `PURGED` in that transaction, then deletes the object idempotently and records `purgedAt`. A file restored by a decision is `ACTIVE` and is skipped.
- **Depends on:** B5.6.
- **Do NOT touch:** active attachments (only the journaled card purge deletes them).
- **Acceptance criteria:** a removed file stays downloadable until its removal change is final and no case is open, then disappears from history (FR-22, AC-29 part); an objection registered in the last minute of the removal change's window keeps the file until resolution, and a case opened while cleanup is pending blocks it (V-07 retention clauses, with a barrier); a file cited as evidence survives until its case closes (AC-45 part); the job is idempotent.
- **Notes:** Retention is never a fixed date (ERD §2.4).

### [B5.8] Retention pruning

- **Scope (do exactly this):** Add the worker's scheduled pruning routine (decision 2) for ERD §5.5: receipts older than seven days (Q-15), succeeded jobs seven days after completion, sessions and auth tokens 30 days after expiry, revocation or consumption. Dead jobs stay until handled.
- **Depends on:** B5.7.
- **Do NOT touch:** invitations, membership episodes and events (kept indefinitely), deletion records.
- **Acceptance criteria:** rows past each threshold are removed and rows inside it remain; a receipt ID older than 24 hours is still rejected after its receipt is pruned (B2.3 horizon); the routine runs in bounded batches; it does not run in maintenance mode.
- **Notes:** Batch size and interval are reported chosen values.

### [B5.9] Security journal on S3

- **Scope (do exactly this):** Add the S3 adapter for the B1.7 `SecurityEventPublisher` port, writing `security-journal/{yyyy-mm-dd}/{eventId}` after commit with identifiers and times only, with a bounded retry; switch the API and worker to it, keeping the local adapter for tests.
- **Depends on:** B5.8.
- **Do NOT touch:** event callers (unchanged since B1), restore replay (B5.13).
- **Acceptance criteria:** every event type lands as one object with the expected key; an S3 failure is logged and never changes the committed outcome; no object contains a token, hash or secret; the credentials can write but not read or delete (B5.2).
- **Notes:** A crash between commit and write can lose an entry; restore step 1 covers that gap unconditionally (System Design §5.4.4).

### D. Backup and recovery

### [B5.10] Backup service

- **Scope (do exactly this):** Add the backup image and Compose service of decision 3: every 8 hours (D-07) a compressed `pg_dump` is stored under a unique key in `backups/` with a metadata object holding a lower-bound snapshot time (sampled before the dump starts; used for backup age and for the security replay window) and an upper-bound time (sampled after the dump's snapshot is taken; used by the anchor snapshot-time rule). Backups older than 7 days are removed (D-12). A failed run is logged at error level, writes a status file the healthcheck reads, and retries.
- **Depends on:** B5.9.
- **Do NOT touch:** monitoring and alarm delivery (FV), the AWS bucket (gate 3).
- **Acceptance criteria:** a run produces a dump that `pg_restore` accepts into a fresh database; the metadata's two times bracket the snapshot; a dump older than 7 days is removed and a younger one kept; a failure (database unreachable) is reported by the healthcheck and retried; the backup role cannot read or delete other prefixes.
- **Notes:** The two bounds differ on purpose: the safe direction for backup age is the earlier time, and for the anchor rule the later one. Add the service and commands to `AGENTS.md` and `docs/guide.md`. The backup image (pinned PostgreSQL 18 base and pinned `mc`) was approved with decision 3; report the exact versions pinned.

### [B5.11] Maintenance mode

- **Scope (do exactly this):** Add the maintenance switch of decision 5. In maintenance the API answers every route except `/health/live` and `/health/ready` with 503 and the code `MAINTENANCE`, refuses socket connections, and readiness reports maintenance; the worker claims no job with an external effect (email, purge, cleanup, journal check) and does not prune.
- **Depends on:** B5.10.
- **Do NOT touch:** the restore steps (B5.12, B5.13 run with the processes in maintenance).
- **Acceptance criteria:** with the switch on, a command, a read and a socket connection are refused and health still answers; pending external-effect jobs stay pending; turning it off after a restart resumes normal service.
- **Notes:** A database flag would be restored from the backup with an old value, which is why the switch is a process setting.

### [B5.12] Restore tooling, part 1: restore, journal check, invalidation and windows

- **Scope (do exactly this):** Add a CLI entrypoint in the API codebase (phase plan §4) that restores a chosen dump into a separate database and then, in order: requires both journals to be listable and exits non-zero if either is not (the environment stays in maintenance); runs System Design §5.4.4 step 1 (revoke every session, invalidate every pending invitation, consume every unconsumed auth token, and cancel every pending `SEND_EMAIL` job per decision 4); step 3 (mark the password credential `requiresReset` for every user whose password change is journaled after the snapshot's lower bound); and step 7 (for every unverified anchor, `disputeClosesAt = max(disputeClosesAt, upperBound + 168 hours)` and `anchorVerified = true`).
- **Depends on:** B5.11.
- **Do NOT touch:** steps 2, 4 and 5 (B5.13), any deployed environment (gate 5).
- **Acceptance criteria:** after restoring a dump taken before a session, a pending invitation, an unconsumed reset token and a pending email existed, none of them works and the email is never sent (AC-51 part); a password changed after the snapshot cannot sign in until reset; an unverified anchor gets the snapshot-time deadline and is never shortened (V-16 restore part); a missing journal stops the tool with a clear message.
- **Notes:** The tool is idempotent: running it twice gives the same state.

### [B5.13] Restore tooling, part 2: revocation replay, re-purge and attachment verification

- **Scope (do exactly this):** Extend the tool with step 2 (replay every journaled revocation after the snapshot's lower bound minus one hour: end or deactivate the membership, revoke eligibility, release affected handlers; never replay a grant; stop with an operator message when a replay would leave an organization or workspace without an active owner), step 4 (for every journaled card that still exists, run purge steps 4–6 and record it), and step 5 (mark a `REMOVED` attachment whose object is missing `PURGED`; report an `ACTIVE` attachment whose object is missing as an error that keeps maintenance; delete objects without a row older than 24 hours).
- **Depends on:** B5.12.
- **Do NOT touch:** live purge logic (reused, not changed), deployed environments (gate 5).
- **Acceptance criteria:** a membership removed after the backup stays removed and its revocation is replayed (AC-51); a card deleted after the backup does not reappear (AC-51, V-08); a replay that would remove a last owner stops the tool and names the scope; a removed file whose object is gone becomes `PURGED`; an orphan object younger than 24 hours is kept.
- **Notes:** Where the tool stops for a human decision is written in the runbook (B5.14).

### [B5.14] Restore runbook and local drill

- **Scope (do exactly this):** Write the runbook (`docs/runbooks/restore.md`) following System Design §5.3 steps 1–7 and §5.4.4: detection record, entering maintenance, restoring into a separate database, running the tool, the operator decisions where it stops, validation checks (sign-in, board read, file download, a workflow command, notifications, deletion suppression), and reopening. Run the drill end to end on Compose, record its timing, and link the runbook from `docs/guide.md`.
- **Depends on:** B5.13.
- **Do NOT touch:** AWS and the V-14 drill (FV), the RTO and RPO values (D-07).
- **Acceptance criteria:** a person following only the runbook completes the drill on a fresh Compose stack; the measured times are in the handoff and labeled a rehearsal, not V-14 evidence; every point where the tool stops is covered by an explicit runbook instruction.
- **Notes:** The runbook is operational documentation, not a design document, so it can change with the tooling.

### E. Evidence

### [B5.15] V-07, V-08, V-09 and V-16 restore suites (stop point)

- **Scope (do exactly this):** Add the verification suites. **V-07** (retention and purge parts): the retained-file clauses of B5.7, and no resurrection during a purge through a late upload or an old object version (upload expiry shortened through configuration). **V-08:** interruptions after authorization, journal write, object deletion and database purge resume safely, leave minimal records only and never report completion early; a backup containing a card deleted afterwards is restored and the card does not reappear. **V-09** (restore part): old grants, password state, consumed invitations, and receipt and job records do not revive access or replay harmful effects; missing journal evidence keeps maintenance closed. **V-16** (restore part): restoring a dump applies the snapshot-time rule.
- **Depends on:** B5.14.
- **Do NOT touch:** product code (a failure is reported).
- **Acceptance criteria:** every suite passes 20 consecutive runs (restore suites may use fewer if a run exceeds a reported duration, with the reason); every barrier or kill scenario has a negative control; the handoff maps each clause to a test.
- **Notes:** **Stop point.** If a suite fails, do not close the phase; report the output.

### [B5.16] Phase evidence

- **Scope (do exactly this):** Check path-table completeness (admission tests for every admitting command; lock order, `boardRevision` and invalidation for purge authorization, the final purge and retained-file cleanup), run the full suite, and write the traceability table for FR-22 (retention), FR-33 (purge), NFR-06, AC-46 (cleanup side), AC-47, AC-51 and the B5 parts of AC-13, AC-28, AC-29 and AC-45 → test names.
- **Depends on:** B5.15.
- **Do NOT touch:** product code beyond a defect the checks expose (reported, then fixed in a separate approved step).
- **Acceptance criteria:** the meta-tests pass; the full unit and integration suite passes with no regression in B0–B4; the table has no empty cell without a reason.
- **Notes:** The phase close (template C) follows, then the Backend Gate.

## 4. Suggested Handoff Points

Write a task handoff entry in `docs/logs/tasks/` at these points before continuing:

- After B5.2 (storage and permissions; list the buckets, roles and policies).
- After B5.4 (purge; ask for a blind-spot audit of the authorization conditions and the admission gate).
- After B5.6 (purge recovery and journal reconciliation).
- After B5.9 (cleanup, pruning and the security journal; list the chosen intervals).
- After B5.11 (backup and maintenance).
- After B5.13 (restore tooling).
- After B5.14 (runbook and drill timing).
- After B5.15 (**stop point**: V-07, V-08, V-09 and V-16 restore results).
- After B5.16 (phase evidence; then close the phase with template C and include the actual hours spent; the Backend Gate follows).
