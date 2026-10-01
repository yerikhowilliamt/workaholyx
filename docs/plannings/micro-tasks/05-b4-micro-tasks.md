# Micro-Task Plan: Phase B4 — Conflicts, Disputes, Deletion Request and Board Archive

## 1. Scope

This plan breaks down [Phase B4](../05-b4-conflicts-disputes.md) of the [implementation plan](../README.md) into micro-tasks. Scope is **backend-only**: window finality, classification steps 4–5, manual objections, one open case per card with one handler, the freeze, handler-only assignment repair, preview and confirmation with impact, final decisions, the permanent-deletion request with its pending hold, and board archive and restore. No purge, purge authorization or retained-file cleanup (B5), no dispute UI (F3), no frontend code.

Task IDs use the `B4.N` form. B4 starts after B3 is closed (the B3 phase-close entry in `docs/logs/tasks/`). The phase plan calls this the hardest phase; if it overruns badly, record a schedule decision instead of dropping a rule (phase plan §5).

**Rules that apply to every task below** (the rules of [02-b1-micro-tasks.md](02-b1-micro-tasks.md) §1, [03-b2-micro-tasks.md](03-b2-micro-tasks.md) §1 and [04-b3-micro-tasks.md](04-b3-micro-tasks.md) §1 still apply):

- **The coordination gate is the card row.** Objection registration, case closure and the finalizer take the board and card rows `FOR UPDATE` (System Design §4.8.3), so each waits for the others. A registration time is `clock_timestamp()` sampled **once, after** the gate is held, never `now()` (D-09, ADR-0005).
- **Path table.** Every B4 path gets its row with a lock-order test, a `boardRevision` test and an invalidation test (B3 publisher). Every card command in the table gains two tests: one during an open case and one during a pending deletion, each rejected or allowed as the PRD states (phase plan §7).
- **B2 rewrite.** Every test marked `B4-REWRITE` is rewritten in B4.4 to assert the step 4 or 5 outcome; the handoff lists each one with its old and new expectation. No other earlier test changes its expected result (AGENTS.md testing rules).
- **Boundary tests need real time to pass.** A deadline a few seconds ahead is crossed by waiting until PostgreSQL's `clock_timestamp()` has passed it (a condition polled on the database clock), never by a fixed sleep and never by the application clock. The 60-second grace is overridden through the configuration provider in tests (phase plan §5).
- **Extension points for B5.** The finalizer and case closure each expose one documented, tested, empty hook where B5 enqueues `CLEAN_RETAINED_FILE` and authorizes purges (B5 phase plan §2). B4 enqueues neither, because a job type without a handler is rejected at enqueue (B1.2).

### Decisions on the open points (settled 2026-10-01)

On 2026-10-01 the user chose the proposed default for all three. Decision 1 corrected the phase plan wording (§2, case lifecycle) the same day. The tasks below refer to them as decisions 1–3.

| # | Point | Where | Decision |
| --- | --- | --- | --- |
| 1 | System Design §4.8.3 releases affected dispute handlers inside the membership transaction ("Membership rows; release affected dispute handlers"), while the phase plan says to add `RELEASE_HANDLER` (a job type) to the B1 cascade hook. The approved document wins over the plan unless decided otherwise. | B4.7 | Release inside the membership transaction through the B1.24 in-transaction hook, as §4.8.3 says. The governance transaction already holds the organization row exclusively, so no claim or decision can interleave. `RELEASE_HANDLER` stays unused in B4; B5 may use it for restore replay. |
| 2 | `GRANT_CORRECTION` must change card state, but a manual objection stores its requested correction only as text (`expectedOutcome`), and FR-30 forbids inventing arbitrary state. | B4.9, B4.12 | Granting a correction **reverses the challenged change**: it restores what that change replaced (the previous status, field value, assignee or reviewer, or attachment state) as a `RESOLUTION_APPLIED` change, within every invariant. `expectedOutcome` is the objector's explanation; a correction the reversal cannot express is preserved with a reason instead. |
| 3 | FR-37 lists removal, deactivation and eligibility loss as the reasons for a handler's assignment repair, while FR-20 and System Design §4.5 ("the same narrow replacement reasons") also include a member who left. | B4.8 | Include `MEMBER_LEFT`, following §4.5, so a departed assignee does not leave a frozen card unrepairable until closure. |

## 2. Sequencing Overview

Sizes: S about 2–3 hours, M about 4–5, L about 6–8. The phase estimate (110–160 focused hours) stays in the phase plan. Build order follows the phase plan §4: finality first, then intake, case ownership, decisions, deletion request and archive.

1. **Schema and finality.** B4.1 → B4.2.
2. **Intake.** B4.3 (case core) → B4.4 (automatic conflicts, B2 rewrite) → B4.5 (manual objections).
3. **Ownership and freeze.** B4.6 → B4.7 → B4.8.
4. **Decisions.** B4.9 (impact rules, **stop point**) → B4.10 (preview) → B4.11 (closure, preserve) → B4.12 (select and grant).
5. **Deletion request and archive.** B4.13 → B4.14 → B4.15.
6. **Reads and evidence.** B4.16 → B4.17 (V-03, V-05, V-06, V-16, **stop point**) → B4.18 (phase evidence).

| Handoff group | Tasks | Size |
| --- | --- | --- |
| 1. Schema and finality | B4.1–B4.2 | L, M |
| 2. Intake | B4.3–B4.5 | M, L, L |
| 3. Ownership and freeze | B4.6–B4.8 | M, M, L |
| 4. Impact rules (stop point) | B4.9 | M |
| 5. Decisions | B4.10–B4.12 | L, L, L |
| 6. Deletion request and archive | B4.13–B4.15 | M, M, L |
| 7. Reads | B4.16 | M |
| 8. Verification suites (stop point) | B4.17 | L |
| 9. Phase evidence | B4.18 | M |

**No package is expected in B4.** If a task finds it needs one, it stops and asks (AGENTS.md gate 1).

## 3. Backend Micro-Tasks

### A. Schema and finality

### [B4.1] Dispute and deletion-request schema, and the staged columns

- **Scope (do exactly this):** Add one migration and the Prisma models for the enums `DisputeOrigin`, `DisputeCaseStatus`, `HandlerEventType`, `HandlerReleaseReason`, `ObjectionKind`, `ObjectionStatus`, `ObjectionOutcome` and `DeletionRequestStatus` (all ERD values), the tables `dispute_cases`, `dispute_handler_events`, `dispute_objections`, `dispute_evidence`, `dispute_decisions`, `dispute_objection_outcomes` and `card_deletion_requests` (ERD §2.5, §2.6), and the three columns staged from B2 ([README §7](../README.md)): `CardChange.decisionId` with its CHECK (set exactly for `RESOLUTION_APPLIED`), `CardAssignmentChange.duringCaseId` and `Notification.disputeCaseId`. Include the partial unique on one open case per card, the partial unique on one active deletion request per card, the unique decision per case, every per-entity CHECK (closure time with status, release reason with `RELEASED`, manual fields for manual objections, proposal and context for conflict proposals, exactly one evidence reference, a resulting change unless `PRESERVE_SAVED`, the rejecting decision with `REJECTED`), the card-subtree cascade FKs (ERD §5.1) and an index for every FK a cascade or join uses. Extend the test factories.
- **Depends on:** B3 closed.
- **Do NOT touch:** `card_deletion_records` (B5), every committed migration (the staged columns arrive in this new one, gate 2).
- **Acceptance criteria:** `pnpm migrate` applies on a database that already holds B2 data, and `migrate:diff` is clean; one integration test per constraint inserts a violating row and sees the rejection (including a second open case, a second active deletion request, a `RESOLUTION_APPLIED` change without a decision, and evidence with two references); deleting a card with a case, objections, evidence and a decision inside one transaction removes the subtree.
- **Notes:** `CardDeletionRecord` belongs to B5 with the purge (B5 phase plan §2).

### [B4.2] Window finalizer

- **Scope (do exactly this):** Make the B2.5 anchor job enqueue `FINALIZE_CHANGE_WINDOW` (`{ changeId, cardId }`, idempotency key per change) due at the verified deadline. Its handler takes the matrix chain (board and card `FOR UPDATE`), and sets `FINAL` with `finalizedAt` only when the change is still `OPEN`, its anchor is verified and `clock_timestamp()` has reached `disputeClosesAt`; any other state is a no-op, and an unverified anchor reschedules. When the change is the card's outcome change it advances `boardRevision` and publishes the invalidation. Add a worker-start backlog check using Q-11 that enqueues any missing finalize job. Add the empty B5 hook (retained-file cleanup and purge authorization).
- **Depends on:** B4.1.
- **Do NOT touch:** case closure (`RESOLVED` comes from decisions), purge authorization and `CLEAN_RETAINED_FILE` (B5), the snapshot-time rule (B5).
- **Acceptance criteria:** a change becomes `FINAL` only after its deadline with a verified anchor; an unverified anchor is never finalized (V-16 live part); a change under a case is not finalized; the job is idempotent; with a barrier, a finalizer and an objection registration on one card serialize on the card row, and whichever commits first decides (proven with `pg_locks`); the finality of an outcome change advances `boardRevision` and its invalidation is published; the backlog check enqueues exactly the missing jobs.
- **Notes:** A per-change job plus a backlog check is the scheduling chosen; report it. The board summary's "Final in …" data now has a real `FINAL` state to reach.

### B. Intake

### [B4.3] Case core: create or join, timeliness and dispute notifications

- **Scope (do exactly this):** Add the shared intake step both intake paths call under the card gate: sample `registeredAt = clock_timestamp()` once; require `registeredAt < target.disputeClosesAt` and a target that is neither `FINAL`, `RESOLVED`, `SUPERSEDED` nor a resolution change (an unverified anchor counts as open with its provisional deadline); create the card's open case with its origin or join the existing one (incrementing `caseRevision`); insert the objection as `ACCEPTED`; set the target's finality to `UNDER_CASE`; advance `boardRevision` and publish invalidations, including a case-revision signal. Add the dispute notification events (`CONFLICT_WARNING` to involved users, `CONFLICT_DETECTED` and `MANUAL_DISPUTE_SUBMITTED` to Workspace Owners) with `disputeCaseId`.
- **Depends on:** B4.2.
- **Do NOT touch:** classification (B4.4), the manual command (B4.5), claims (B4.6).
- **Acceptance criteria:** integration tests show a new case and a join, each with the target `UNDER_CASE` and the revisions advanced; a late registration, and one against a final or resolved target, is rejected with refreshed state and creates no row; joining does not change any other objection's deadline (AC-37 part); the registration time is sampled after the lock (a barrier holding the gate shows the stored time is after the release); notifications reach exactly the FR-25 recipients, never the actor.
- **Notes:** A case is never created without an objection, and an objection row exists only when accepted (ERD §2.5).

### [B4.4] Classification steps 4–5 and the B2 rewrite

- **Scope (do exactly this):** Replace the B2.4 temporary branch: a stale command that overlaps a later change `s` (same write-set element), or that was valid at its base and is invalid now only because of `s`, becomes a `CONFLICT_PROPOSAL` objection targeting the earliest such `s` through B4.3, with the typed `proposedCommand` and the `observedContextRef` stored, and returns `DISPUTE_RECORDED` (step 4). When `s` is final, resolved or not disputable, the command is rejected with `STALE_FINAL` or `STALE_REFRESH` and refreshed state (step 5). Comment conflicts (D-22) target the saved comment change. Rewrite every `B4-REWRITE` test to its step 4 or 5 expectation.
- **Depends on:** B4.3.
- **Do NOT touch:** steps 1–3 (B2.4), the 15-minute context rule (B2.4), reorder (never disputable, D-17).
- **Acceptance criteria:** unit tests cover every §4.8.2 example (approve versus request-revision from two tabs becomes a case with both proposals kept; submit versus a title edit from one base is a step-4 case; a stale reorder is still rejected); an independent comment still succeeds; a file-cap violation is still a step-1 rejection (AC-17); same-comment edits from one version become a case targeting the saved comment change; a proposal based on a context older than 15 minutes is rejected with no case (AC-52 server part); the handoff lists every rewritten test.
- **Notes:** AC-17, AC-19 and AC-52 (server part) are verified here.

### [B4.5] Manual objections with evidence

- **Scope (do exactly this):** Add the manual-dispute command (FR-36): the submitter must be the card's active assigned assignee or reviewer at registration; the target is one change of this card that is not a comment change (AC-40) and not a resolution; reason and expected outcome are nonblank (at most 5,000 each); evidence cites comment versions, attachments that are not `PURGED`, or changes, all of the same card. It registers through B4.3 and notifies the Workspace Owners.
- **Depends on:** B4.4.
- **Do NOT touch:** decisions (B4.10–B4.12), evidence retention cleanup (B5).
- **Acceptance criteria:** a missing reason or expected outcome is rejected (AC-42 part); a non-assigned member, an owner who is not assigned, and a removed assignee cannot file; a comment-change target is rejected while citing a comment version as evidence works (AC-40); evidence from another card is rejected; the card freezes and owners are notified (AC-23 part); a second objection joins the case under the same handler (AC-37); an objection against a matter already resolved is rejected whoever files it (AC-23, AC-43).
- **Notes:** A cited comment version stays the same evidence after the author edits or deletes the comment (AC-45 part), because evidence references the immutable version.

### C. Case ownership and the freeze

### [B4.6] Claim and transfer

- **Scope (do exactly this):** Add claim (an active Workspace Owner takes an unclaimed open case through a conditional update; a losing claimant gets the current handler) and transfer (only the current, active handler, to another active Workspace Owner). Record `CLAIMED` and `TRANSFERRED` events and advance `caseRevision`. Chain: organization, workspace and board `FOR SHARE`, card `FOR UPDATE`, then the case row.
- **Depends on:** B4.5.
- **Do NOT touch:** release on membership change (B4.7), decisions.
- **Acceptance criteria:** with a barrier, two simultaneous claims leave one handler and the other claimant sees who it is (AC-24); another owner cannot transfer or take over an active handler's case; a handler cannot transfer to a non-owner or inactive owner; an involved party who is a Workspace Owner may claim (FR-30); events are recorded in order.
- **Notes:** Claim order assigns responsibility only, never the outcome (FR-37).

### [B4.7] Handler release on membership change

- **Scope (do exactly this):** Following decision 1, register on the B1.24 in-transaction hook: when a handler's departure, removal or deactivation (workspace or organization level) ends their effective Workspace Owner status, release every open case they handle in the affected workspaces in the same transaction, with a `RELEASED` event, the matching release reason, no actor, and `caseRevision` advanced; publish the invalidations after commit.
- **Depends on:** B4.6.
- **Do NOT touch:** governance command logic beyond the hook, the restore replay (B5).
- **Acceptance criteria:** each of leave, removal and deactivation releases the case and another owner can then claim it (AC-24); a release rolls back with the membership change; a handler who is still an effective owner elsewhere keeps cases elsewhere; the lock-order assertion for the membership paths still passes with the case rows added.
- **Notes:** The phase plan wording (§2) was corrected to match decision 1 on 2026-10-01.

### [B4.8] Freeze on every card command, and handler-only repair

- **Scope (do exactly this):** While a card has an open case, reject every ordinary card mutation as a step-1 outcome: workflow transitions, cancellation, metadata edits, replacement, upload issue and finalization, attachment removal, the card's reorder and a deletion request; comments stay available on active boards (FR-31). Add the handler repair: during a case only the current handler may replace an invalid assignee or reviewer, for the FR-20 reasons including departure (decision 3), recording `duringCaseId`, leaving status and the case unchanged and advancing `caseRevision`.
- **Depends on:** B4.7.
- **Do NOT touch:** decisions, the B2 replacement rules outside a case.
- **Acceptance criteria:** the path table has a freeze test for every card command, each rejected except comment create, edit and delete; another owner's replacement during a case is rejected and the handler's succeeds without changing status or closing the case (AC-38); the repair is recorded with previous and new actors; a frozen `DONE` card is not reported as final (FR-31).
- **Notes:** Assignment changes advance `caseRevision` because they can make a preview stale (System Design §4.3).

### D. Decisions

### [B4.9] Impact rules specification (stop point)

- **Scope (do exactly this):** Write, before coding, the table of what each outcome does for each challenged change type (System Design §4.5, FR-30, D-25): which later changes it supersedes, the state the card returns to, the completion-instant rule (AC-44: an upheld `DONE` keeps its original instant; an overturned approval clears it), and the invariants it must still satisfy (assignment validity, review, five active files, never superseding a final change). Use decision 2 for `GRANT_CORRECTION`. Put the table in the disputes module's `README.md` and turn each row into a unit-test fixture.
- **Depends on:** B4.8.
- **Do NOT touch:** any approved document (a gap the table finds is reported for a documented revision), production code beyond the fixtures.
- **Acceptance criteria:** every change type of `CardChangeType` except `RESOLUTION_APPLIED` has a row for each outcome it allows; the D-25 example is a row (an owner edit selected over a saved submission supersedes the submission and a dependent review start and returns the card to `IN_PROGRESS`); each row names its FR or AC source; the fixtures compile and fail until B4.10 implements them.
- **Notes:** **Stop point.** The phase plan calls impact the least specified part (§4). Stop and present the table to the user before B4.10.

### [B4.10] Decision preview

- **Scope (do exactly this):** Add the preview for the current handler: for each objection, the outcomes it allows (`SELECT_PROPOSAL` only for conflict proposals, `GRANT_CORRECTION` only for manual objections, `PRESERVE_SAVED` always); for a chosen set of outcomes, the impact computed with the B4.9 rules, offering no outcome that would supersede a `FINAL` change or break an invariant; and the `caseRevision` plus the dependency revisions (card version, last change sequence) it was computed from. It runs in a short read-only transaction and holds no lock while a person reads (System Design §4.5).
- **Depends on:** B4.9.
- **Do NOT touch:** confirmation (B4.11), any write.
- **Acceptance criteria:** the B4.9 fixtures pass; a preview for a non-handler is refused; an outcome that would supersede a final change is absent (D-25); an outcome that would exceed five active files or leave an invalid assignment is absent (AC-42 part); the preview lists exactly the changes the D-25 example supersedes.
- **Notes:** Other owners may inspect the case (B4.16) but not preview a decision.

### [B4.11] Confirmation and closure: the mechanics and `PRESERVE_SAVED`

- **Scope (do exactly this):** Add the confirm command: under the card gate check that the actor is the current handler, the `caseRevision` and dependency revisions equal the preview's, every objection in the case has an outcome, the reason is nonblank, and the submitted impact equals the recomputed one. Then write the decision with `confirmedCaseRevision` and `confirmedImpact`, one outcome row per objection, mark the objections `RESOLVED`, close the case, set each preserved target `RESOLVED`, mark a deletion request `REJECTED` when the decision rejects it, notify the affected participants (`DISPUTE_RESOLVED`), advance `boardRevision` and publish invalidations. Add the empty B5 hook. This task implements `PRESERVE_SAVED` only.
- **Depends on:** B4.10.
- **Do NOT touch:** `SELECT_PROPOSAL` and `GRANT_CORRECTION` effects (B4.12), purge authorization (B5).
- **Acceptance criteria:** with a barrier, an objection registered while the handler previews makes the confirmation stale and the new objection is kept (V-06 part); closure waits for an in-flight registration on the card gate and then sees it (V-05 part); a non-handler cannot confirm; a case cannot close with an objection unaddressed (AC-37); a closed case unfreezes the card and an upheld `DONE` keeps its completion instant (AC-44 part); a later objection against the resolved matter is rejected (AC-43).
- **Notes:** The decision is final for its matter and starts no window (FR-30).

### [B4.12] `SELECT_PROPOSAL` and `GRANT_CORRECTION`

- **Scope (do exactly this):** Implement the two state-changing outcomes in confirmation: apply the selected proposal or the reversal (decision 2) as `RESOLUTION_APPLIED` changes with `decisionId`, no window and `NOT_APPLICABLE` finality; mark the target and the dependent later changes from the impact `SUPERSEDED` with `supersededByChangeId`; apply the completion-instant rules (an overturned approval clears `effectiveCompletedAt` and the outcome; a later completion sets a new one); restore a removed attachment only within the five-file cap; selecting a comment proposal creates the comment version it proposes. History keeps every superseded change.
- **Depends on:** B4.11.
- **Do NOT touch:** decisions that would supersede a `FINAL` change (never offered, B4.10).
- **Acceptance criteria:** the D-25 example applies exactly as previewed and history keeps both changes (V-06); overturning an approval returns the card for rework and the later completion uses the new time without extending the deadline (AC-44); a selected comment proposal becomes the visible version and the cited old version stays evidence; a reversal of an attachment removal is refused at the cap; every outcome in the B4.9 table has an integration test.
- **Notes:** The handler must be a valid actor for the effect (FR-30): a decision cannot bypass assignment, review or file rules.

### E. Deletion request and board archive

### [B4.13] Permanent-deletion request

- **Scope (do exactly this):** Add the request command (FR-33) for active Workspace Owners: the card is `TO_DO`, never started, on an `ACTIVE` board, with no open case and no active request. Record `DELETION_REQUESTED` (status write set, its own window) and a `PENDING` request; advance the card version and `boardRevision`; publish invalidations.
- **Depends on:** B4.12.
- **Do NOT touch:** purge authorization and the purge (B5), the deletion record (B5).
- **Acceptance criteria:** a started, disputed, archived-board or already-requested card is rejected (AC-21 part); a non-owner cannot request; the earliest deletion time is the change's deadline; a start command from an older context becomes a step-4 case against the request (AC-19).
- **Notes:** The request change can be disputed by the assignee or reviewer like any change (FR-33).

### [B4.14] Pending-deletion hold and the decision effects

- **Scope (do exactly this):** While a request is `PENDING`, reject status, metadata, assignment, attachment and reorder commands for the card as step-1 outcomes; comments and manual disputes stay available (FR-33). A decision that rejects deletion marks the request `REJECTED` (B4.11); a decision that upholds it leaves the window unchanged. Comments never change the deadline.
- **Depends on:** B4.13.
- **Do NOT touch:** purge authorization after the window (B5).
- **Acceptance criteria:** the path table has a pending-deletion test for every card command (AC-39); a decision upheld before day seven leaves the earliest deletion time unchanged, and a rejecting decision cancels the request (AC-46 B4 part); new comments leave the deadline unchanged; a timely case keeps the card in its pending state past the window.
- **Notes:** "Cleanup waits for the full window and every case" is enforced by B5's purge authorization; B4 provides the states it reads.

### [B4.15] Board archive and restore

- **Scope (do exactly this):** Add archive and restore for active Workspace Owners. Archive takes the board `FOR UPDATE` and every card `FOR SHARE` and runs Q-07: every card is `DONE` or `CANCELLED` with an outcome change that is `FINAL` (verified anchor), `RESOLVED`, or a `RESOLUTION_APPLIED` change, with no open case and no pending request. It sets `ARCHIVED` with time and actor; restore sets `ACTIVE` and clears them without reopening a card. Both advance `boardRevision` and publish. Extend the B2 board list so archived boards are listed apart from active ones.
- **Depends on:** B4.14.
- **Do NOT touch:** board deletion (out of MVP), card states.
- **Acceptance criteria:** unfinished work, an open case, or an outcome still within its window (or with an unverified anchor, V-16) blocks archive (AC-22); with a barrier, archive and an objection on one of its cards serialize on the board row; an archived board allows reads and rejects every content command, comment edits included (AC-28, AC-36 parts); restore allows new cards and leaves final cards final; the summary shows the archived state.
- **Notes:** AC-11 (attachment locks on archived boards) is covered by the B2 board-status checks and re-asserted here.

### F. Reads and evidence

### [B4.16] Case, summary and history reads

- **Scope (do exactly this):** Extend the board summary with each card's open case (origin, so the client can show "Conflict — awaiting owner" or "Under review by owner") and pending deletion with its earliest deletion time, batched through Q-04. Add `GET /cases/:id` for card readers: objections with their targets, reasons, expected outcomes, proposals and evidence references; handler and handler events; and, once closed, the decision with its outcomes and confirmed impact. Extend the card history (B2.25) with the dispute entries FR-24 lists.
- **Depends on:** B4.15.
- **Do NOT touch:** the preview (handler only, B4.10).
- **Acceptance criteria:** the B2 query-count assertion passes for 50 cards with cases and requests; a reader who loses card access cannot read the case; history shows proposals, manual reasons, requested corrections, decisions with confirmed effects, and claim and transfer events; every designed state of `docs/design.md` §5.1 that exists after B4 has its data (README §4 rule 7).
- **Notes:** Case visibility follows card visibility (FR-24 puts dispute entries in the card history); report it as the chosen reading.

### [B4.17] V-03, V-05, V-06 and V-16 suites (stop point)

- **Scope (do exactly this):** Add the verification suites. **V-05:** with a barrier holding the card gate across a deadline a few seconds ahead, registrations before, at and after the boundary; a timely registration that commits after the boundary; a rollback that grants nothing; a duplicate retry that keeps its original time; closure waiting for pending intake. **V-03:** same-context approve and revise become one owner-resolved case; independent comments succeed; same-comment conflicts preserve evidence and target the saved comment change within its window; a resolved comment matter cannot be reopened; stale-but-compatible and newly forbidden actions stay distinct. **V-06:** racing claims; stale previews rejected; new objections preserved; handler departure releases; final decisions not reopened through another claimant or wording; D-25. **V-16 live part:** a COMMIT delayed past the overridden grace only extends the deadline; finalizer, archive and every "too late" rejection refuse unverified anchors.
- **Depends on:** B4.16.
- **Do NOT touch:** product code (a failure is reported), V-16's restore part (B5).
- **Acceptance criteria:** every suite passes 20 consecutive runs; every barrier scenario has a PostgreSQL waiting proof, a committed-state check and a negative control; the handoff maps each clause of V-03, V-05, V-06 and V-16 (live) to a test.
- **Notes:** **Stop point.** If a suite fails, do not close the phase; report the output.

### [B4.18] Phase evidence

- **Scope (do exactly this):** Check path-table completeness (freeze and pending-deletion tests for every card command, lock order, `boardRevision` and invalidation for every B4 path), list every rewritten B2 test with its old and new expectation, run the full suite, and write the traceability table for AC-17–AC-24, AC-37–AC-40, AC-42–AC-44, AC-46 (request side), AC-52 (server part) and the B4 parts of AC-11, AC-28, AC-29, AC-36 and AC-45 → test names.
- **Depends on:** B4.17.
- **Do NOT touch:** product code beyond a defect the checks expose (reported, then fixed in a separate approved step).
- **Acceptance criteria:** the meta-tests pass; the full unit and integration suite passes with no regression in B0–B3 except the listed rewrites; the table has no empty cell without a reason.
- **Notes:** AC-29's timely-dispute hold on a deleted file and AC-46's cleanup side close in B5. The phase close (template C) follows.

## 4. Suggested Handoff Points

Write a task handoff entry in `docs/logs/tasks/` at these points before continuing:

- After B4.2 (schema and finality; list the finalizer scheduling).
- After B4.5 (intake; list every rewritten B2 test).
- After B4.8 (ownership and freeze; ask for a blind-spot audit of claim, release, freeze and repair authority).
- After B4.9 (**stop point**: the impact rules table for review).
- After B4.12 (decisions; ask for a blind-spot audit of preview and confirmation).
- After B4.15 (deletion request and archive).
- After B4.17 (**stop point**: V-03, V-05, V-06 and V-16 results).
- After B4.18 (phase evidence; then close the phase with template C and include the actual hours spent to recalibrate B5).
