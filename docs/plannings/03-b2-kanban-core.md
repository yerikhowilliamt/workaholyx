# Phase B2: Kanban Core

**Estimate:** 130–180 focused hours (about 7–9 weeks). The largest backend phase; it is delivered in four milestones.
**Depends on:** B1 closed
**Verification:** V-02, V-04, V-17, V-07 (upload-slot part), V-12 (API part: ordering and time)

## 1. Task summary

Build boards and cards with their full command model: operation receipts, the lock chain, change history with dispute-window metadata, workflow transitions for both review modes, assignments with holds and replacement, comments with versions, attachments on S3, in-app notifications, shared ordering, personal sorting and deadlines.

Covers FR-13–FR-26 (excluding dispute-specific parts), FR-32 cancellation, FR-38, FR-39, FR-41 board metadata; D-03, D-04, D-13, D-16, D-17, D-22 (recording); AC-05–AC-10, AC-11 (part: review, terminal-state, format, size and cap rules), AC-12, AC-13 (part: everything except removal by permanent deletion), AC-14, AC-27, AC-28 (part: comment actions on active boards; no deadline extension), AC-29 (part: replacement within the cap; retained file outside it), AC-30 (part: card effects of eligibility revocation), AC-33, AC-34, AC-36 (part: board metadata), AC-41 (part: assignment effects of departure), AC-45 (part: retained-file download; immutable comment versions), AC-48. The dispute, archive and deletion clauses of these entries are verified in B4 and B5.

## 2. Scope

In scope:

- ERD §2.3 (Board, Card, CardChange, CardFieldChange, CardAssignmentChange, UserBoardPreference), §2.4 (Comment, CommentVersion, UploadAttempt, Attachment), Notification and OperationReceipt from §2.7. Three columns that reference B4 tables are staged to B4 ([README §7](README.md)): `CardChange.decisionId` with its CHECK, `CardAssignmentChange.duringCaseId` and `Notification.disputeCaseId`.
- **Command envelope:** operationId (UUIDv7, 24-hour/10-minute horizon), target, `expectedVersion`, typed payload, `contextRef`.
- **Operation receipts:** single-transaction execution, duplicate returns stored outcome, payload mismatch rejected, `reconcile(operationId)` with `NOT_APPLIED` tombstone (ADR-0004).
- **Observed context:** HMAC-signed `contextRef` issued on every board-summary and card-detail read; 15-minute lifetime check.
- **Classification steps 1–3 only** (ADR-0003). An overlapping stale command is rejected with refreshed state until B4 replaces that branch with step 4/5. The tests that assert this rejection are marked to be rewritten in B4.
- **Change recording:** every change gets a sequence, provisional window anchor (`clock_timestamp()` as last statement, 168 h + 60 s), and a `VERIFY_CHANGE_ANCHOR` job with its handler (commit timestamp, extends only; System Design §4.8.1). The finalizer that sets `FINAL` and the V-16 barrier suite are B4.
- Boards: create, metadata, board revision; board summary snapshot in a short REPEATABLE READ READ ONLY transaction, batched without N+1. The summary carries the data `design.md` §5.1 and §6.2 need for the states that exist in B2 (assignment hold, revision indicator, recorded outcome with its finality due time); open case and pending deletion are added in B4.
- Cards: create (first-card marker, placement), metadata edits in allowed stages, workflow commands for both review modes, cancellation with reason, self-review rules, completion instant.
- Assignment validity: holds derived from memberships, replacement for the permitted reasons only, returning members resume unreplaced work.
- Comments: create, author-only edit/delete as `COMMENT_EDITED`/`COMMENT_DELETED` changes that do not advance the core version; version history; cursor pagination.
- Attachments: upload attempt (15 min), backend stream or presigned PUT to `uploads/cards/{cardId}/{attemptId}`, size and content-sniffing validation, finalization under the card lock with the five-slot check, removal (retained, not purged), authorized streaming download with range support (D-13), `CLEAN_UPLOAD_ATTEMPT` job. Active-transfer limits bound concurrent uploads and downloads per account and in total (System Design §7.1).
- Notifications for FR-25 workflow events, created in the same transaction (D-02), deduplicated, read/unread, visibility-filtered.
- History read endpoint.
- Ordering: dense positions, reorder by neighbor IDs plus board revision (D-17), placement on status change with source compaction; personal sort preference.
- Deadlines: UTC instants, workspace timezone, rejection of nonexistent local times and choice for ambiguous ones, at the layer decided in §4.
- **Path table** ([README §4](README.md), rule 6): introduced in M1 and kept in the test suite. It lists every B1 governance path and every B2 command and job path with its lock chain, whether it advances `boardRevision`, and the holds that apply. B3–B5 extend it.

Out of scope: dispute cases and objections, finalizer, deletion request, board archive (B4); retained-file purge (B5); live delivery (B3).

## 3. Affected areas

New modules: Workspace and board (board part), Card workflow, Discussion and attachments, Operations, Notifications. Touches B1's authorization policy (card-level rules) and job runner (new job types). The lock matrix rows for card paths (System Design §4.8.3) are implemented here and reused by B4.

## 4. Approach and decisions

- **Milestones inside the phase:**
  - **M1:** receipts, contextRef, change recording with the anchor job, boards, card create, workflow, metadata, cancellation, board summary, path table.
  - **M2:** assignment holds, replacement, returning members, reviewer eligibility effects.
  - **M3:** comments and attachments, with transfer limits.
  - **M4:** notifications, history, ordering, personal sort, deadlines.
- **Upload transfer path:** presigned PUT with a 15-minute expiry keeps large bodies off the API process on a 2 GB host; backend streaming is simpler to secure. Recommendation: presigned PUT, because §5.4.2 step 3 is already designed around that expiry. Decide at the start of M3.
- **Content sniffing:** validate magic bytes plus container structure for DOCX/XLSX/PPTX; a small file-type library is a new dependency (approval).
- **Deadline input (decide at the start of M4):** the API either takes a UTC instant and leaves DST gap and overlap handling to the client, or takes a local date-time in the workspace timezone plus an explicit offset choice when ambiguous, and rejects nonexistent and unresolved times itself. Recommendation: resolve on the server, so the System Design §6.2 rule holds for every client and V-12 can prove it at API level. That needs a timezone library (approval gate) or a small tested resolver built on `Intl`.
- **Second API process for V-04 and V-17:** the two-process profile arrives in B3, so these tests start a second API process against the same test database, and the barrier holds the original transaction in the test process. Redis is not needed.

## 5. Risks and unknowns

- **Lock chain mistakes cause deadlocks.** Every command must take the chain top-down and never upgrade a board lock from SHARE to UPDATE. Add a test helper that records lock order per path and asserts it against the matrix.
- **Board revision coverage.** Every summary-visible change must advance it; a missed path silently breaks realtime in B3. Keep one table of paths and a test per row.
- **Classification rewrite in B4.** Keep steps 1–3 in one classification function with an explicit extension point so B4 changes one branch, not every command.
- **MinIO versus S3 differences** (content-length enforcement on presigned PUT, listing behavior). Re-run the attachment suite against real S3 in FV.
- **Approval gates:** file-type detection library, the S3 presigned-URL package (the S3 client itself was approved in B0.11), a timezone library if M4 resolves deadlines on the server, and a limiter library if one is used.

## 6. Implementation steps

Follow the milestones in §4. Within each milestone: schema and raw constraints first, then shared infrastructure (receipts, contextRef, lock helpers), then one command per task, each with its own integration test, then the milestone's concurrency tests.

## 7. Testing strategy

- Unit: workflow transition table for both review modes, classification steps 1–3, sort comparator, DST handling.
- Integration: each command's authorization, validation and history; notifications per FR-25 row; board revision advances on each summary-visible path; transfer limits refuse a request over the limit with a stable error.
- Concurrency (barriers): same operation ID twice (one outcome); a dropped response reconciled from a second API process (V-04); reconcile from a second API process racing an in-flight commit (V-17); two uploads for the fifth slot (V-07 part); two reorders on one board; card writes during a governance change (V-01 re-run with cards).
- Contract: stale compatible command applies (step 3); overlapping stale command rejected (temporary, rewritten in B4).

## 8. Definition of done

- V-02, V-04, V-17 pass; V-07 upload-slot and revoke-before-finalize cases pass; V-12 ordering and timezone cases pass at API level.
- All listed ACs have API-level tests for the parts §1 names.
- The path table covers every B1 and B2 path, and the lock-order assertion helper covers every path in it.
- Board summary for 50 cards is served without N+1 queries (checked with a query-count assertion).
- No regression; context log written.
