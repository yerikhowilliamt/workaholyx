# Micro-Task Plan: Phase B2 — Kanban Core

## 1. Scope

This plan breaks down [Phase B2](../03-b2-kanban-core.md) of the [implementation plan](../README.md) into micro-tasks. Scope is **backend-only**: boards and cards with the full command model (operation receipts, observed context, classification steps 1–3, change recording with the window anchor), workflow for both review modes, assignment holds and replacement, comments, attachments on S3, notifications, history, shared ordering, personal sort and deadlines. No disputes, finalizer, deletion request or board archive (B4), no purge or retained-file cleanup (B5), no live delivery (B3), no frontend code.

Task IDs use the `B2.N` form. B2 starts after B1 is closed (the B1 phase-close entry in `docs/logs/tasks/`). Tasks are grouped by the four milestones of the phase plan (§4): M1 command foundation and workflow, M2 assignment continuity, M3 comments and attachments, M4 notifications, history, ordering and deadlines.

**Rules that apply to every task below** (they extend the B1 rules in [02-b1-micro-tasks.md](02-b1-micro-tasks.md) §1, which still apply: module recipe and full check, proposed endpoint paths, environment variables, approval gates, non-§6.2 constants, evidence rules with negative controls, reported security settings):

- **Every board and card command goes through the B2.3 executor** (receipt and business logic in one transaction) and, for card commands, the B2.4 classification. No command writes card state outside it.
- **Path table** ([README §4](../README.md), rule 6). B2.2 introduces it. Every task that adds a command or job path adds its row (lock chain, whether it advances `boardRevision`, what it invalidates, which holds and admission checks apply) with a lock-order assertion test and a `boardRevision` test. A path whose chain is not in System Design §4.8.3 is reported as a design observation in the task's handoff.
- **Staged schema** ([README §7](../README.md)). Three ERD columns are staged to B4 and are **not** created here: `CardChange.decisionId` with its CHECK, `CardAssignmentChange.duringCaseId`, and `Notification.disputeCaseId`. Every other column of the B2 tables is created exactly as the ERD specifies. Enums are created with all their ERD values in the task whose migration first uses them, including the dispute values of `CardChangeType`, `ChangeFinality` and `NotificationEvent`.
- **B4 rewrite marker.** Until B4, a stale command that overlaps an intervening change is rejected (B2.4). Every test that asserts that temporary rejection carries a `B4-REWRITE` marker in its name, and each handoff lists the marked tests it added.
- **Archived boards.** Board archive is B4, but every card and board command in B2 already checks that the board is `ACTIVE`. B2 tests set `ARCHIVED` directly to prove the check.
- **Designed states** ([README §4](../README.md), rule 7). Read responses carry the data that `docs/design.md` §5.1 and §6.2 need for the states that exist in B2: assignment hold, revision requested, recorded outcome with its finality due time, due soon and overdue, cancelled. Open case and pending deletion are added in B4.

### Decisions taken with the user (settled 2026-10-01)

| # | Point | Decision |
| --- | --- | --- |
| D1 | Upload transfer path (phase plan §4, M3) | Presigned PUT to `uploads/cards/{cardId}/{attemptId}`, expiring with the 15-minute upload attempt. Size and content are validated at finalization. |
| D2 | Deadline input (phase plan §4, M4) | Resolved on the server: the API takes a local date-time in the workspace timezone, rejects a nonexistent local time with the nearest valid times, and requires an explicit offset choice for an ambiguous one. |
| D3 | FR-20 holds "status changes" while an assignment is invalid, and FR-32 makes cancellation "subject to applicable holds"; whether the assignment hold blocks cancellation was not stated (B2.11, B2.14). | The hold blocks cancellation too. An owner who wants to cancel first replaces the invalid assignment, possibly with themselves (FR-20). |
| D4 | A Workspace Owner who was both assignee and reviewer and returns as an ordinary member loses the self-review exception (FR-12), so the reviewer assignment is invalid; `ReplacementReason` has no value for this case and adding one is a schema change (gate 2) (B2.14, B2.15). | The reviewer assignment is treated as invalid (hold), and the replacement records the reason matching how the person lost ownership: `MEMBER_REMOVED`, `MEMBER_LEFT` or `MEMBER_DEACTIVATED`. |

## 2. Sequencing Overview

Sizes: S about 2–3 hours, M about 4–5, L about 6–8. The phase estimate (130–180 focused hours) stays in the phase plan.

1. **M1 foundation.** B2.1 (schema) → B2.2 (lock chains and path table) → B2.3 (receipts) → B2.4 (context and classification) → B2.5 (change recording and anchor job, **stop point**). Every card command in B2 to B4 is built on these five.
2. **M1 boards, cards and workflow.** B2.6 → B2.7 → B2.8 → B2.9 → B2.10 → B2.11 → B2.12, then B2.13 (V-04 and V-17 with a second API process, **stop point**).
3. **M2 assignment continuity.** B2.14 → B2.15 → B2.16 (V-02 and the V-01 card re-run).
4. **M3 comments and attachments.** B2.17 → B2.18, then B2.19 → B2.20 → B2.21 → B2.22.
5. **M4 notifications, history, ordering and deadlines.** B2.23 → B2.24 → B2.25 → B2.26 → B2.27 → B2.28, then B2.29 (phase evidence).

| Handoff group | Tasks | Size |
| --- | --- | --- |
| 1. Schema and path table | B2.1–B2.2 | L, M |
| 2. Command foundation (stop point) | B2.3–B2.5 | L, M, M |
| 3. Boards, card creation and reads | B2.6–B2.8 | M, M, L |
| 4. Workflow and metadata | B2.9–B2.12 | M, M, S, M |
| 5. Receipt evidence (stop point) | B2.13 | L |
| 6. Assignment continuity | B2.14–B2.16 | M, M, L |
| 7. Comments | B2.17–B2.18 | M, M |
| 8. Attachments | B2.19–B2.22 | M, L, S, M |
| 9. Notifications and history | B2.23–B2.25 | L, M, M |
| 10. Ordering and deadlines | B2.26–B2.28 | M, S, L |
| 11. Phase evidence | B2.29 | L |

**Packages that will need approval in B2** (each is listed again in its task): the S3 presigner `@aws-sdk/s3-request-presigner` (B2.19; the S3 client itself was approved in B0.11), a file-type detection library (B2.20), and a timezone library only if the `Intl`-based resolver of B2.28 proves insufficient. Transfer limits are built in-house (B2.19, B2.22).

**No new environment variable is expected.** The `contextRef` key is derived from the B1.4 key set under its own purpose label, as the CSRF token in B1.9 is.

## 3. Backend Micro-Tasks

### M1. Command foundation, boards, cards and workflow

### [B2.1] Card-core schema

- **Scope (do exactly this):** Add one migration (hand-edited SQL for the raw parts) and the Prisma models for the enums `BoardStatus`, `CardPriority`, `CardChangeType`, `ChangeFinality`, `CardField`, `AssignmentRole`, `ReplacementReason` and `OperationStatus` (all ERD values), and the tables `boards`, `cards`, `card_changes` **without** `decisionId`, `card_field_changes`, `card_assignment_changes` **without** `duringCaseId`, `comments`, `comment_versions` and `operation_receipts` (ERD §2.3, §2.4, §2.7). Include: `Board` unique `(id, workspaceId)`; the composite FK `Card (boardId, workspaceId)`; the deferrable unique `Card (boardId, status, columnPosition)`; the `Card` CHECKs on `revisionRequested`, `effectiveCompletedAt` and `outcomeChangeId`; the deferrable `Card.outcomeChangeId` FK; `CardChange` unique `(cardId, sequence)` and unique `commentVersionId`, the CHECKs listed under the entity except the staged `decisionId` one, and the required-iff CHECKs on `workSummary` and `reason`; `CommentVersion` unique `(commentId, versionNo)`; every text CHECK; the FK behavior of ERD §5.1 (card subtree `ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED`, everything else `RESTRICT`, no FK from a receipt to a card). Add the indexes Q-05, Q-08, Q-10, Q-11 and the `OperationReceipt` parts of Q-15, and an index for every FK a cascade or join uses. Extend the test factories.
- **Depends on:** B1 closed.
- **Do NOT touch:** the three staged columns (B4), dispute and deletion tables (B4), `upload_attempts` and `attachments` (B2.19), `notifications` (B2.23), `user_board_preferences` (B2.27), any endpoint.
- **Acceptance criteria:** `pnpm migrate` and `migrate:diff` are clean; one integration test per constraint inserts a violating row and sees the rejection (including a `DONE` card without an outcome change, `revisionRequested` outside `IN_PROGRESS`, a `RESOLUTION_APPLIED` change with a window, a `COMMENT_EDITED` change without a version, a card whose workspace differs from its board's); swapping two cards' positions inside one transaction succeeds while a duplicate position at commit fails; deleting a card inside one transaction removes it with its changes despite the `outcomeChangeId` cycle (a test-only statement; no product path deletes cards in B2).
- **Notes:** `comments` and `comment_versions` are created here, not in M3, because `CardChange.commentId` and `commentVersionId` reference them. Q-11 is created here because its table is; its reader is the B4 finalizer.

### [B2.2] Card lock chains, path table and lock-order assertion

- **Scope (do exactly this):** Extend the B1.15 chain declarations with the B2 rows of System Design §4.8.3: board create and metadata; card create; workflow, metadata, assignment and cancel; reorder; comment create; comment edit and delete; upload finalization and attachment removal; anchor verification. Add the path table to the test suite with one row per path (lock chain, advances `boardRevision`, invalidates, holds and admission checks), filled now for every B1 governance path. Add a lock-order assertion helper that records the `lockRows` requests of a path through the B0.7 `beforeLock` hook and compares them with the declared chain, and a meta-test that fails when a row has no lock-order test or no `boardRevision` test.
- **Depends on:** B2.1.
- **Do NOT touch:** the B0.7 helper's rules, governance commands (they are only observed), any card command (each task adds its own row).
- **Acceptance criteria:** every B1 governance path passes the assertion; a deliberately reordered or undeclared lock in a test path makes the assertion fail (negative control); the meta-test fails for a row without its tests; the table is readable as the single list B3–B5 extend.
- **Notes:** The table is the tool that catches a missed `boardRevision` path before it breaks realtime in B3 (phase plan §5). Upload-attempt issue (B2.19) has no matrix row; its chain is chosen there and reported.

### [B2.3] Operation receipts and the command executor

- **Scope (do exactly this):** Implement the executor every board and card command uses (ADR-0004, System Design §4.3, §4.8.4). It validates the envelope (UUIDv7 `operationId` within 24 hours in the past and 10 minutes in the future, else `OPERATION_EXPIRED`; target; `expectedVersion`; typed payload; `contextRef`), computes a canonical payload hash, and in one `runInTransaction` takes the path's lock chain, inserts the receipt, runs the handler inside a savepoint, and writes `status`, `outcomeCode` and `resultRef` (IDs and versions only) in the same transaction. A rejection rolls back to the savepoint and commits the `REJECTED` receipt alone. A concurrent duplicate blocks on the receipt's key and returns the stored outcome; a reused ID with another actor or hash is rejected. A stored outcome is returned only if the actor can still read the target. Add `POST /operations/:operationId/reconcile`, which inserts a `NOT_APPLIED` tombstone when no receipt exists (waiting for any in-flight holder of the ID) and returns the row's outcome.
- **Depends on:** B2.2.
- **Do NOT touch:** classification (B2.4), change recording (B2.5), any concrete command, receipt pruning (B5).
- **Acceptance criteria:** integration tests show that a repeated ID returns the stored outcome without re-running the handler (history unchanged); another payload or another actor with the same ID is rejected; IDs outside the horizon are rejected; a `REJECTED` outcome is stored and replayed, and the handler's partial writes are gone; with a barrier, a concurrent duplicate is proven waiting on the receipt (`pg_locks`) and returns the first outcome; reconcile of an unknown ID commits a tombstone, and the original arriving afterwards gets `NOT_APPLIED` and never executes; a duplicate from an actor who lost read access gets the not-found answer; responses carry the server `Date` header.
- **Notes:** `payloadHash` and `commandType` are NOT NULL, so the reconcile request carries the original command type and payload (the client still holds them) and the tombstone stores their hash; report this. Receipts are not card rows (no FK), so a board command uses `targetType` without `cardId`.

### [B2.4] Observed context and classification steps 1–3

- **Scope (do exactly this):** Implement the `contextRef` (System Design §4.8.2): an HMAC-signed token with actor ID, card ID, core card version, last change sequence, the comment versions shown, and issue time, keyed from the B1.4 key set under its own purpose label. Verification rejects a forged token, another actor's or another card's, and one older than 15 minutes (§6.2). Implement one classification function with the write-set declarations (status for every workflow transition and cancellation; each metadata field; assignee; reviewer; each attachment ID; comments in their own scope) and steps 1–3: step 1 rejects missing authority and context-independent validation failures; step 2 runs when `b = v`; step 3 applies a stale command that is valid on the current state and disjoint from every change after the context's last sequence. Any other stale command (overlapping, or invalid now only because of an intervening change) is rejected with refreshed state through one explicit extension point that B4 replaces with steps 4–5.
- **Depends on:** B2.3.
- **Do NOT touch:** dispute objections and cases (B4), any concrete command.
- **Acceptance criteria:** unit tests cover steps 1–3 with the §4.8.2 examples (owner title edit versus assignee upload applies under step 3; assignee submit versus owner title edit from one base is rejected now and marked `B4-REWRITE`; a replaced reviewer's approval is step 1); tokens that are tampered with, belong to another actor or card, or are 15 minutes and one second old are rejected; a token contains no card text; the temporary rejection uses one stable code that the handoff names.
- **Notes:** Keep steps 1–3 in one function so B4 changes one branch, not every command (phase plan §5). The comment scope uses the comment's version as `b` and `v`.

### [B2.5] Change recording and the window anchor job (stop point)

- **Scope (do exactly this):** Implement `recordChange`: under the card lock assign the next `sequence`, insert the change with `finality = OPEN` and base and resulting card versions. Add a pre-commit statement registry to the B0.7 transaction helper (production code, not the test hooks) so that, as the last statement before COMMIT, one update sets `persistedAt = clock_timestamp()` and `disputeClosesAt = persistedAt + 168 hours + G` for the changes of the transaction (System Design §4.8.1). Enqueue `VERIFY_CHANGE_ANCHOR` (`{ changeId, cardId }`) in the same transaction. Its handler takes the matrix chain (board and card `FOR UPDATE`), reads `pg_xact_commit_timestamp(xmin)` for the change row, sets `disputeClosesAt = max(disputeClosesAt, commitTs + 168 hours)` and `anchorVerified = true`, and advances `boardRevision` only when the change is the card's outcome change and its deadline moved. It never decreases a deadline.
- **Depends on:** B2.4.
- **Do NOT touch:** the finalizer and `FINAL` (B4), the snapshot-time rule after restore (B5), the B0.7 test hooks.
- **Acceptance criteria:** integration tests show the pre-commit statement runs after every other statement of the transaction; with a barrier holding the transaction after it and `G` overridden to 0 through the configuration provider, the job extends the deadline to commit time + 168 hours; with an artificially later deadline the job leaves it unchanged; two changes on one card serialize on the card lock and get consecutive sequences; the job is idempotent; its payload has IDs only; a NULL commit timestamp leaves the anchor unverified and the job retryable (reported, because B5 adds the restore rule).
- **Notes:** **Stop point.** Receipts, classification and change recording are the base of every card command until the end of B4. Stop and report with the evidence even when green. A later update of a change row changes its `xmin`, which can only move the verified anchor later (the safe direction); note it for B4. The V-16 barrier suite is B4.

### [B2.6] Board creation, metadata and board list

- **Scope (do exactly this):** Add the commands to create a board (name, description) and to edit its name and description, for active Workspace Owners of that workspace only (FR-13, FR-41). The workspace must be `ACTIVE` (FR-06) and the board `ACTIVE` for an edit. Chain: organization `FOR SHARE`, workspace `FOR SHARE`, board `FOR UPDATE`. An edit advances `boardRevision`. Add `GET /workspaces/:id/boards` for readers of the workspace (FR-10), returning each board's ID, name, status and revision; B4.15 separates archived boards in it.
- **Depends on:** B2.5.
- **Do NOT touch:** archive and restore (B4), cards.
- **Acceptance criteria:** integration tests show an owner creates and edits; a member, and an Organization Owner without workspace ownership, cannot (AC-36 board part); a pending workspace rejects creation; a board set to `ARCHIVED` rejects an edit; limits and blank names are rejected; the board list shows a workspace's boards to its readers and nothing to a stranger; the path-table rows pass.
- **Notes:** The board name is part of the summary, so an edit advances the revision; System Design §4.8.3 lists only card fields, so report this. Board commands use the receipt executor like card commands; report it, because receipts were specified for card commands.

### [B2.7] Card creation

- **Scope (do exactly this):** Add the create-card command (FR-14) for active Workspace Owners: title, optional description, priority (default `NORMAL`), exactly one assignee who is an effectively active workspace member, and a reviewer exactly when the workspace requires review, who must be effectively active and reviewer-eligible. A non-owner cannot be both; a Workspace Owner may be. The workspace and board must be `ACTIVE`. Chain: organization `FOR SHARE`, workspace `FOR UPDATE` (to set `firstCardCreatedAt` when NULL), board `FOR UPDATE`. Place the card at the end of `TO_DO`, record a `CREATED` change with its `INITIAL` assignment rows, and advance `boardRevision`.
- **Depends on:** B2.6.
- **Do NOT touch:** the deadline (B2.28 adds `dueAt` to this command), attachments at creation (added after creation through B2.19), notifications (B2.23).
- **Acceptance criteria:** AC-06 (no assignee, or no reviewer when review is required, is rejected; one reviewer serves several cards); an ineligible or inactive reviewer is rejected; a non-owner as both is rejected and an owner as both is accepted; an Organization Owner without workspace ownership cannot create; the first card sets the marker and the B1.19 review-policy toggle is then refused; a barrier shows the toggle and the first card creation serialize on the workspace row (V-02 clause); positions stay dense; a replayed operation creates no second card.
- **Notes:** Report that files are attached after creation through the upload flow (FR-14 lists attachments as optional at creation).

### [B2.8] Board summary and card detail reads

- **Scope (do exactly this):** Add `GET /boards/:id/summary`: one short `REPEATABLE READ, READ ONLY` transaction, no locks, a fixed number of batched queries. It returns the board (name, status, revision), the workspace's status labels, review policy and timezone, and every card including cancelled ones (title, status, position, assignee and reviewer, priority, `dueAt`, `revisionRequested`, the outcome with its change's finality, `disputeClosesAt` and `anchorVerified`) with a `contextRef` per card. Add `GET /cards/:id` with the card, its assignments, version, last change sequence and a `contextRef`. Both apply the FR-10 read policy.
- **Depends on:** B2.7.
- **Do NOT touch:** hold data (B2.14), comments and attachments in the detail (B2.17, B2.22), open case and pending deletion (B4).
- **Acceptance criteria:** a query-count assertion shows the same number of queries for 10 and 50 cards; with a barrier, a card write that commits between the summary's queries does not appear in some queries and not others (revision and cards come from one snapshot); a removed member gets the not-found answer and an active Organization Owner can read; each `contextRef` verifies for its card; no field holds data of a card the reader cannot see.
- **Notes:** Search and filters (FR-26) run on the client over this summary; it therefore returns cancelled cards for the dedicated filter.

### [B2.9] Workflow: start, submit and complete

- **Scope (do exactly this):** Add the assignee-side commands (FR-16, FR-18): start (`TO_DO` → `IN_PROGRESS`, sets `firstStartedAt` once), submit (`IN_PROGRESS` → `AWAITING_REVIEW` when review is required; nonblank work summary; clears `revisionRequested`), and complete (`IN_PROGRESS` → `DONE` when review is not required; nonblank work summary; sets `outcomeChangeId` and `effectiveCompletedAt`). The actor must be the assigned assignee with effective access, owners included (FR-17). Each moves the card to the end of the target column and compacts the source column, advances the card version and `boardRevision`, and records `STARTED`, `SUBMITTED` or `COMPLETED`. Add the unit-tested transition table for both review modes.
- **Depends on:** B2.8.
- **Do NOT touch:** reviewer commands (B2.10), holds (B2.14), notifications (B2.23).
- **Acceptance criteria:** the transition table test covers every allowed and forbidden pair in both modes; an unassigned owner cannot start or submit (AC-08); a blank or whitespace summary is rejected and the card does not move (AC-09); two resubmissions keep both summaries; `effectiveCompletedAt` equals the completing change's `persistedAt`; positions stay dense in both columns; a stale disjoint command applies (step 3).
- **Notes:** `effectiveCompletedAt` is set by the B2.5 pre-commit statement from the same sampled instant; report this reading of "effective completion instant" (System Design §5.1).

### [B2.10] Workflow: begin review, request revision and approve

- **Scope (do exactly this):** Add the reviewer-side commands: begin review (`AWAITING_REVIEW` → `IN_REVIEW`), request revision (`IN_REVIEW` → `IN_PROGRESS`, nonblank reason, sets `revisionRequested`) and approve (`IN_REVIEW` → `DONE`, sets `outcomeChangeId` and `effectiveCompletedAt`). The actor must be the assigned reviewer, effectively active and reviewer-eligible. When the reviewer is also the assignee, the actor must currently be an active Workspace Owner of the workspace (FR-17).
- **Depends on:** B2.9.
- **Do NOT touch:** replacement (B2.15), holds (B2.14), the dispute branch (B4).
- **Acceptance criteria:** an ordinary reviewer who is also the assignee cannot review, and an owner holding both can only by following every transition (AC-08); a blank revision reason is rejected and leaves the card in `IN_REVIEW` (AC-09); after a revision and a resubmission the indicator is cleared and the reason and earlier summaries remain (AC-48 second part); a reviewer whose eligibility was revoked is rejected (AC-30 part); approve versus request-revision from one base is rejected now and marked `B4-REWRITE`.
- **Notes:** The approve-versus-revision case becomes a `CONFLICT_PROPOSAL` in B4 (System Design §4.8.2).

### [B2.11] Cancellation

- **Scope (do exactly this):** Add the cancel command (FR-32): any active Workspace Owner, assigned or not, cancels a card that is not `DONE` or `CANCELLED`, with a nonblank reason. Record `CANCELLED`, set `outcomeChangeId`, move the card to the end of the `CANCELLED` column, advance the version and `boardRevision`.
- **Depends on:** B2.10.
- **Do NOT touch:** the assignment-hold check (B2.14 adds it to this command per decision D3), the dispute branch (B4).
- **Acceptance criteria:** a non-owner cannot cancel; a blank reason is rejected and the card is unchanged; a `DONE` card cannot be cancelled; the cancelled card appears in the summary with its status and outcome window data.
- **Notes:** Cancellation shares the status write-set element with every workflow transition (System Design §4.8.2).

### [B2.12] Basic information edits

- **Scope (do exactly this):** Add the metadata edit command for title, description and priority (FR-15): active Workspace Owners only, card in `TO_DO` or `IN_PROGRESS`, board `ACTIVE`. Record `METADATA_EDITED` with one `CardFieldChange` per changed field (before and after values); reject an edit that changes nothing. Advance the card version, and `boardRevision` when the title or priority changes.
- **Depends on:** B2.11.
- **Do NOT touch:** `dueAt` (B2.28), the open-case check (B4), notifications (B2.23).
- **Acceptance criteria:** only owners can edit, and only in the two allowed states, including an owner who is assigned (AC-12); before and after values are stored per field; a stale edit of a different field applies (step 3); a stale edit of the same field is rejected and marked `B4-REWRITE`; a description-only edit holds the board lock but does not advance the revision.
- **Notes:** The board row is still taken `FOR UPDATE` for every metadata edit, as the matrix row says, so the chain is the same whichever fields change.

### [B2.13] V-04 and V-17 with a second API process (stop point)

- **Scope (do exactly this):** Add a test harness that starts a second API process from the built `dist/` against the same per-worker test database, on its own port, signed in as the same user. Add the suites: concurrent same-ID requests produce one outcome; a reused ID with another payload is rejected; a response dropped after commit is reconciled from the second process with the original outcome and no duplicate history (V-04); with a barrier holding the original transaction before commit in the test process, reconciliation from the second process is proven waiting (`pg_locks`), and then returns the outcome after a commit or `NOT_APPLIED` after an abort, and the original is never visible afterwards (V-17); IDs outside the horizon are rejected.
- **Depends on:** B2.12.
- **Do NOT touch:** Redis and the two-process deployment profile (B3), product code (a failure is reported).
- **Acceptance criteria:** each suite passes 20 consecutive runs; each barrier test fails when the receipt or the barrier is removed; the duplicate-notification clause of V-04 is listed as re-checked in B2.29 once notifications exist.
- **Notes:** **Stop point.** If V-04 or V-17 fails, do not start M2. The barrier lives in the test process (the build excludes `src/testing/**`), so only the original operation runs in-process.

### M2. Assignment continuity

### [B2.14] Assignment validity and holds

- **Scope (do exactly this):** Add a derived validity check to the authorization policy module: the assignee is valid when they are an effectively active workspace member; the reviewer is valid when effectively active and reviewer-eligible, and, when they are also the assignee, an active Workspace Owner (FR-12, FR-17). An unfinished card with an invalid required assignment is on hold. Apply the hold as a step-1 rejection to every status-changing command, including cancellation (decision D3). Expose the hold, its role and its cause in the summary and the detail, computed in batch.
- **Depends on:** B2.13.
- **Do NOT touch:** stored hold state (holds are derived, ERD §2.3), `boardRevision` on membership changes (System Design §4.8.3: governance changes do not advance it), the B1 governance commands.
- **Acceptance criteria:** removal, deactivation (workspace or organization) and eligibility revocation each hold status changes and show the hold, while metadata edits remain possible (AC-10, AC-30); the last reviewer losing eligibility holds the card and keeps the membership; a returning unreplaced member's card resumes without any per-card action (FR-21); a former owner returning as a member holds a self-review card (decision D4); `DONE` and `CANCELLED` cards never show a hold; the summary query count is still constant.
- **Notes:** The B1.27 hook is not needed for holds, because nothing is written when a membership changes. The post-commit governance invalidation (B3) makes clients refetch.

### [B2.15] Assignment replacement

- **Scope (do exactly this):** Add the replace command (FR-20) for active Workspace Owners: it changes one role (assignee or reviewer) only when its current holder is invalid, with the reason derived on the server from the holder's membership state (`MEMBER_LEFT`, `MEMBER_REMOVED`, `MEMBER_DEACTIVATED`, `REVIEWER_ELIGIBILITY_REVOKED`, decision D4). The new holder must be valid for the role, the owner may take over, and the self-review rule applies. Status is unchanged. Record `ASSIGNMENT_REPLACED` with one assignment row, advance the version and `boardRevision`.
- **Depends on:** B2.14.
- **Do NOT touch:** handler-only repair during a case (B4), vacation or any reason not in the enum.
- **Acceptance criteria:** a reviewer replaced during `IN_REVIEW` leaves the card in `IN_REVIEW` with earlier notes, and only the replacement can decide next (AC-48 first part); a valid holder cannot be replaced; a replaced member who returns does not reclaim the card (FR-21, AC-10); a departed member's assignment follows the same rule (AC-41 part); a non-owner cannot replace; the recorded reason matches the membership state.
- **Notes:** "Take over" is a replacement with the acting owner as the new holder; no separate command.

### [B2.16] V-02 suite and the V-01 card re-run

- **Scope (do exactly this):** Add the V-02 suite: required summaries and reasons are atomic with their transitions (a forced failure of the change insert leaves the status unchanged); the review policy stays locked after the first card, including the race with first-card creation; replacement and returning-member behavior preserve assignments, stage and notes. Re-run the V-01 clauses B1.29 deferred: a promoted member keeps their card assignments; concurrent card writes on one board during a governance change never deadlock on the board row; a read-only Organization Owner cannot run any card command.
- **Depends on:** B2.15.
- **Do NOT touch:** product code (a failure is reported).
- **Acceptance criteria:** every scenario uses a barrier with a PostgreSQL waiting proof and a committed-state check, passes 20 consecutive runs and has a negative control; no deadlock is logged; the handoff maps each V-02 clause and each deferred V-01 clause to a test name, with "after the card is deleted" (FR-11) marked for B5.
- **Notes:** The handoff after this task asks for a blind-spot audit (`blind-spot-auditor` in a fresh context, given the task IDs and ACs only), because card authority, holds and replacement are where implementation and tests can share a wrong reading.

### M3. Comments and attachments

### [B2.17] Comment creation and reads

- **Scope (do exactly this):** Add the create-comment command (FR-23) for active Workspace Owners and the card's assigned assignee and reviewer, on any card status while the board is `ACTIVE`, including held cards. Chain: organization, workspace, board and card all `FOR SHARE`. It creates the comment with version 1 and no card change; the card version and `boardRevision` do not move. Add the comment list (cursor on `(createdAt, id)`, Q-08, authorization checked per page) and the version history of a comment. The card detail now includes the comment versions shown, and its `contextRef` carries them.
- **Depends on:** B2.16.
- **Do NOT touch:** edit and delete (B2.18), notifications (FR-25 has no comment event).
- **Acceptance criteria:** a member without a role on the card, and an Organization Owner without workspace ownership, can read but not comment (AC-05); a comment on a `DONE`, `CANCELLED` or held card succeeds; a board set to `ARCHIVED` rejects it; pagination stays stable while new comments arrive; two comments created concurrently on one card both succeed without waiting on each other (barrier proof that the shared card lock does not serialize them).
- **Notes:** Comments are additive and outside the card write set (System Design §4.8.2).

### [B2.18] Comment edit and delete

- **Scope (do exactly this):** Add author-only edit and delete while the author is still authorized to comment (FR-23, D-22). Chain: organization, workspace and board `FOR SHARE`, card `FOR UPDATE` (assigns the change sequence), comment `FOR UPDATE`. An edit adds a version and records `COMMENT_EDITED` with the comment and version IDs; a delete sets `deletedAt` and records `COMMENT_DELETED`. Neither advances the core card version or `boardRevision`; both get a window and an anchor job like any change. Classification uses the comment's version.
- **Depends on:** B2.17.
- **Do NOT touch:** the manual-dispute rule for comments (B4), owner resolution of comment conflicts (B4).
- **Acceptance criteria:** an author edits and readers see the edited flag and every version (AC-27); an owner cannot edit or delete another author's comment; an author who lost authority cannot; a deletion keeps its time, content and versions in history (AC-28 B2 part); edits of two different comments both apply; two edits of the same comment from one version leave the first applied and the second rejected, marked `B4-REWRITE`; the core card version is unchanged.
- **Notes:** Work summaries, reasons and decisions are separate records, so a comment edit never rewrites them (AC-27).

### [B2.19] Upload attempts with presigned PUT

- **Scope (do exactly this):** Add one migration with the enums `UploadAttemptStatus` and `AttachmentState` and the tables `upload_attempts` and `attachments` (ERD §2.4) with their constraints (content-type allowlist CHECK, size CHECK, unique keys, `removedChangeId` set exactly when not `ACTIVE`, card-subtree cascade FKs) and the Q-12 and Q-13 indexes. Add the issue-upload command: the actor has upload authority (active Workspace Owner, or the card's assigned assignee or reviewer), the card is `TO_DO` or `IN_PROGRESS`, the board is `ACTIVE`, the declared extension is allowed, the declared size is 1–10,000,000 bytes, and fewer than five attachments are active. It creates an `ISSUED` attempt expiring in 15 minutes with `tempObjectKey = uploads/cards/{cardId}/{attemptId}`, a presigned PUT URL with the same expiry that signs the exact content length, and a `CLEAN_UPLOAD_ATTEMPT` job due at expiry. Its handler marks an unfinalized attempt `EXPIRED` and deletes its temporary object and any final object copied for it (B2.20), idempotently. Bound outstanding issued attempts per account and in total.
- **Depends on:** B2.18.
- **Do NOT touch:** finalization (B2.20), removal (B2.21), download (B2.22), retained-file cleanup and purge (B5).
- **Acceptance criteria:** each rejection rule is tested with an explanation listing the supported formats (AC-11 part); a PUT with another length is refused by MinIO; the URL stops working after expiry; the cleanup job deletes the temporary object and marks the attempt; the outstanding-attempt limit refuses one over the limit with a stable error; the path-table row passes.
- **Notes:** System Design §4.8.3 has no row for issuing an attempt; use the comment-create chain (all `FOR SHARE`) and report it. Run the attachment suite against real S3 in FV (phase plan §5). The limit values are reported security settings. **Approval gate:** `@aws-sdk/s3-request-presigner`.

### [B2.20] Upload finalization

- **Scope (do exactly this):** Add the finalize-upload command. Before taking any lock: check that the attempt belongs to the actor and card, is `ISSUED` and unexpired; read the temporary object's size (1–10,000,000 and equal to the declared size) and content; detect the type by magic bytes and container structure (PDF, JPEG, PNG, WEBP; DOCX, XLSX and PPTX as Office Open XML packages with the matching main part; TXT and CSV as valid UTF-8 without NUL bytes, told apart by the declared extension) and require it to match the declared extension; copy the object to `attachments/cards/{cardId}/{attachmentId}` while the attempt is still unexpired. Then, in the transaction (organization, workspace and board `FOR SHARE`, card `FOR UPDATE`): recheck authority, stage, board, attempt status and `clock_timestamp() < expiresAt`, and fewer than five active attachments; insert the `ACTIVE` attachment with an `ATTACHMENT_ADDED` change; mark the attempt `FINALIZED`. After commit delete the temporary object. A rejection marks the attempt `REJECTED` and leaves both objects to the cleanup job.
- **Depends on:** B2.19.
- **Do NOT touch:** the dispute and pending-deletion admission checks (B4), purge (B5).
- **Acceptance criteria:** with a barrier, two finalizations for the fifth slot leave exactly one `ACTIVE` attachment and one rejection with an explanation (V-07 part); access revoked between issue and finalization rejects it and creates no attachment (V-07 part); a PNG declared as PDF, an executable renamed `.txt`, and 10,000,001 bytes are rejected; a finalization after expiry is rejected; a failed finalization never shows an attachment (FR-22); size, uploader and upload time are available from the attachment and its change.
- **Notes:** The copy must not land after `expiresAt`, because the purge drains uploads by that time (System Design §5.4.2 step 3). Start it only while a safety margin remains and record the margin chosen; B5 proves V-07's resurrection clause. **Approval gate:** a file-type detection library (for example `file-type`; check that its module format works with the API build).

### [B2.21] Attachment removal

- **Scope (do exactly this):** Add the remove-attachment command (FR-22): an active Workspace Owner may remove any attachment; the assignee or reviewer only their own upload while still assigned with upload authority; the card is `TO_DO` or `IN_PROGRESS` and the board `ACTIVE`. Set `REMOVED` with `removedChangeId`, record `ATTACHMENT_REMOVED`, advance the card version. The object is retained.
- **Depends on:** B2.20.
- **Do NOT touch:** retained-file cleanup (B5), restoration by a decision (B4).
- **Acceptance criteria:** from five active files, removing one and uploading a replacement leaves five active and the removed file retained and readable (AC-29 B2 part); an assignee cannot remove the owner's upload; removal is rejected in the locked stages; the removal change gets its window and anchor job.
- **Notes:** The slot is free as soon as the removal commits; retention follows the removal change's finality (System Design §5.4.3), not a date.

### [B2.22] Authorized download, range requests and transfer limits

- **Scope (do exactly this):** Add `GET /attachments/:id/content`, which streams the private object through the API after checking current card read access on every request, range requests included (D-13). It serves `ACTIVE` and `REMOVED` attachments and not `PURGED` ones; supports a single byte range (206 with `Content-Range`, 416 when unsatisfiable); and sets the detected content type, `Content-Disposition: attachment` with a safely encoded filename, `X-Content-Type-Options: nosniff` and `Cache-Control: private, no-store`. Bound concurrent downloads per account and in total. Add the attachment list (active and retained, with uploader, time and size) to the card detail.
- **Depends on:** B2.21.
- **Do NOT touch:** presigned download URLs (never used, System Design §5.2), purge (B5).
- **Acceptance criteria:** a current reader downloads a retained file, and a reader who lost access is refused, including on a range request made after the revocation (AC-45 B2 part); range responses return the right bytes; a request over the transfer limit is refused with a stable error; a `PURGED` attachment (set directly) is not found; the headers are present on every response.
- **Notes:** An already-authorized stream may finish (D-13). The limit values and response headers are reported security settings.

### M4. Notifications, history, ordering and deadlines

### [B2.23] Notifications: schema and FR-25 events

- **Scope (do exactly this):** Add one migration with the `NotificationEvent` enum (all values) and the `notifications` table **without** `disputeCaseId` (staged to B4), with the actor CHECK, the unique `(recipientUserId, dedupeKey)`, the card-subtree cascade FKs and the Q-09 indexes. Add a helper that creates notifications in the command's transaction (D-02), never for the actor, with the dedupe key `<eventType>:<sourceId>`. Wire the FR-25 rows that exist in B2 into their commands: card creation and replacement (`ASSIGNED` to each newly assigned person), submission (`SUBMITTED_FOR_REVIEW` to the reviewer), revision (`REVISION_REQUESTED` to the assignee), approval (`APPROVED` to the assignee), metadata edit (`CARD_INFO_CHANGED` to the assignee and reviewer) and cancellation (`CARD_CANCELLED` to the assignee and reviewer).
- **Depends on:** B2.22.
- **Do NOT touch:** conflict and dispute events (B4), notification reads (B2.24), realtime delivery (B3).
- **Acceptance criteria:** one integration test per FR-25 row above checks recipients and that the actor is excluded (an owner who is the assignee editing metadata gets nothing); a rolled-back command creates none; a replayed operation creates no duplicate; completion without review creates none (FR-25 has no such event); the path-table rows record the new writes.
- **Notes:** The phase plan puts notifications in M4, so this task changes commands from M1 and M2; list each changed command in the handoff.

### [B2.24] Notification reads

- **Scope (do exactly this):** Add the notification list (cursor on `(createdAt DESC, id DESC)`, Q-09), the unread count (partial index), and marking one notification read. Every read joins card titles at read time and hides a notification while its recipient cannot read its card; it reappears when access returns and the card still exists.
- **Depends on:** B2.23.
- **Do NOT touch:** marking unread or marking all read (not specified), realtime badge updates (B3).
- **Acceptance criteria:** notifications persist across logout and login; a removed member sees none of that workspace's notifications and the unread count excludes them, and both come back after re-admission (AC-13 B2 part); another user's notification cannot be marked; marking read is idempotent.
- **Notes:** The read actions offered are a reported choice (FR-25 asks for read and unread state, nothing more).

### [B2.25] Card history read

- **Scope (do exactly this):** Add `GET /cards/:id/history`, newest first, with a cursor on `sequence` (Q-06) and authorization per page. Each entry carries actor, time, type, the status transition, work summary or reason, field before and after values, assignment changes with their reason, comment version and deletion references, attachment added and removed with a download reference for retained files, and the change's finality and `disputeClosesAt`.
- **Depends on:** B2.24.
- **Do NOT touch:** dispute entries (B4 adds them), deletion records (B5).
- **Acceptance criteria:** each B2 change type renders with its data (FR-24); resubmissions show every summary; an actor who left is still named without gaining access; a reader who lost access is refused; the query count per page is constant.
- **Notes:** The history is the path to retained files (FR-22), so its download references point at the B2.22 endpoint.

### [B2.26] Shared reorder

- **Scope (do exactly this):** Add the reorder command (FR-39, D-17, §6.2) for active Workspace Owners: card ID, target neighbor IDs from the complete column, and `boardRevision`. Chain: organization and workspace `FOR SHARE`, board `FOR UPDATE`, affected cards `FOR UPDATE` sorted. A revision mismatch or a missing neighbor is rejected with the current order (never disputable); a board set to `ARCHIVED` is rejected. Positions stay dense; `boardRevision` advances; card versions do not; no card change is recorded.
- **Depends on:** B2.25.
- **Do NOT touch:** the open-case and pending-deletion checks (B4), personal sort (B2.27).
- **Acceptance criteria:** an outdated reorder is rejected with the current order and creates neither history nor a case (AC-34); cards hidden by a filter keep their relative order because neighbors resolve in the complete column (V-12 part); with a barrier, two reorders from one revision leave the first applied and the second rejected; a non-owner cannot reorder; reordering never changes status.
- **Notes:** Compaction moves other cards' positions without counting as reordering them (System Design §4.6).

### [B2.27] Personal sort mode

- **Scope (do exactly this):** Add one migration with the `BoardSortMode` enum and the `user_board_preferences` table. Add setting one's own sort mode on a board (`MANUAL` or `AUTOMATIC`) for anyone who can read it; the summary returns the reader's mode (absent means `MANUAL`). Put the comparator in `packages/contracts`: priority High, Normal, Low; due time ascending with no due time last; card creation time; card ID.
- **Depends on:** B2.26.
- **Do NOT touch:** `columnPosition`, `boardRevision`.
- **Acceptance criteria:** the comparator unit test covers every tie-breaker; setting automatic mode leaves the shared order unchanged, and returning to manual shows the current shared order (AC-34); the preference is per user and per board.
- **Notes:** The preference is not a card command, so it is an idempotent write without a receipt; report it.

### [B2.28] Deadline input on the server

- **Scope (do exactly this):** Add a resolver built on `Intl` that turns a local date-time in the workspace timezone, with an optional offset choice, into a UTC instant. A nonexistent local time is rejected with the nearest valid times; an ambiguous one without a choice is rejected with both offsets offered (§6.2, D2). Add the optional deadline to card creation and to the metadata edit (`DUE_AT`, before and after as ISO-8601 UTC). Reads return the UTC instant with the workspace timezone. Add a pure function in `packages/contracts` for deadline status (due soon within 24 hours, overdue, late completion when `effectiveCompletedAt` is after `dueAt`).
- **Depends on:** B2.27.
- **Do NOT touch:** stored instants on a timezone change (they never change), deadline extension by disputes (never automatic, FR-38).
- **Acceptance criteria:** tests in a zone with daylight saving and one without cover a gap, an overlap with and without a choice, and normal times; changing the workspace timezone keeps every stored instant (V-12 part, AC-33); submission before the deadline with approval after it is late; the status function's boundaries are tested.
- **Notes:** **Approval gate:** a timezone library only if the `Intl` resolver cannot pass these tests; say why if it is requested.

### [B2.29] Phase evidence

- **Scope (do exactly this):** Collect the phase proofs. The V-12 API part (shared order unchanged by personal sort, filtered moves keep hidden order, timezone changes keep instants). Path-table completeness: every B1 and B2 command and job path has a row, a lock-order assertion and a `boardRevision` assertion. The 50-card summary query count. The V-04 duplicate-notification clause. The designed-state check: summary and detail carry hold, revision requested, outcome finality due time, due soon or overdue, and cancelled data. The list of `B4-REWRITE` tests. The traceability table for AC-05–AC-10, AC-11 (part), AC-12, AC-13 (part), AC-14, AC-27, AC-28 (part), AC-29 (part), AC-30 (part), AC-33, AC-34, AC-36 (part), AC-41 (part), AC-45 (part) and AC-48 → test names.
- **Depends on:** B2.28.
- **Do NOT touch:** product code beyond a defect the checks expose (reported, then fixed in a separate approved step).
- **Acceptance criteria:** every barrier suite of the phase passes 20 consecutive runs; the full unit and integration suite passes with no regression in B0 and B1; the traceability table has no empty cell without a reason; a missing designed-state field is added before the phase closes.
- **Notes:** AC-14 is met by drag-and-drop and controls calling the same commands; the backend proof is that each command enforces its own rules. The phase close (template C) follows.

## 4. Suggested Handoff Points

Write a task handoff entry in `docs/logs/tasks/` at these points before continuing:

- After B2.2 (schema and the path table).
- After B2.5 (**stop point**: receipts, classification and change recording, with evidence; list the temporary rejection code and the reconcile payload choice).
- After B2.8 (boards, card creation and reads; list the board-revision and receipt choices).
- After B2.12 (workflow and metadata; list the `B4-REWRITE` tests so far).
- After B2.13 (**stop point**: V-04 and V-17 results).
- After B2.16 (assignment continuity, with the blind-spot audit request).
- After B2.18 (comments).
- After B2.22 (attachments; list the transfer limits, headers and the copy safety margin chosen).
- After B2.25 (notifications and history; list the commands changed by B2.23).
- After B2.28 (ordering and deadlines).
- After B2.29 (phase evidence; then close the phase with template C and include the actual hours spent to recalibrate B3).
