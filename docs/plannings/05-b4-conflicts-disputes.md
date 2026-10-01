# Phase B4: Conflicts, Disputes, Deletion Request and Board Archive

**Estimate:** 110–160 focused hours (about 6–8 weeks). The hardest phase in the project.
**Depends on:** B3 closed
**Verification:** V-03, V-05, V-06, V-16 (live part; restore part closes in B5)

## 1. Task summary

Implement the seven-day dispute model end to end: window finality, conflict classification steps 4–5, manual objections, single active case with one handler, evidence, preview and confirmation with impact, final decisions, the freeze during a case, handler-only assignment repair, the permanent-deletion request with its pending state, and board archive.

Covers FR-29–FR-37, FR-33 (request and pending state), FR-34; D-09, D-17 (non-disputable reorder), D-22, D-23 (server part); AC-17–AC-24, AC-37–AC-40, AC-42–AC-44, AC-46 (request side), AC-52 (server part), and the B4 parts of AC-11 (attachment locks during a dispute and on archived boards), AC-28 (comment actions blocked on archived boards), AC-29 (a timely dispute holds a deleted file; restoration respects the cap), AC-36 (archived-board metadata) and AC-45 (a cited comment version stays the same evidence).

## 2. Scope

In scope:

- ERD §2.5 (DisputeCase, DisputeHandlerEvent, DisputeObjection, DisputeEvidence, DisputeDecision, DisputeObjectionOutcome) and CardDeletionRequest from §2.6, plus the columns staged from B2 ([README §7](README.md)): `CardChange.decisionId` with its CHECK, `CardAssignmentChange.duringCaseId` and `Notification.disputeCaseId`.
- **Window finality:** `FINALIZE_CHANGE_WINDOW` job; the V-16 barrier suite against the B2 anchor job (a COMMIT delayed past the grace only extends the deadline); refusal of "too late" rejections and finalization on unverified anchors (ADR-0005).
- **Classification steps 4–5:** replace B2's temporary rejection branch; `CONFLICT_PROPOSAL` objections targeting the earliest overlapping change; `STALE_FINAL`/`STALE_REFRESH`; comment-change conflicts (D-22).
- **Manual objections:** submitter must be the active assignee or reviewer; timeliness at registration using `clock_timestamp()` after the coordination gate (D-09); reason and expected outcome required; evidence pins retained versions of the same card.
- **Case lifecycle:** one open case per card, joining objections, claim, voluntary transfer, release on handler departure/removal/deactivation inside the membership transaction through the B1 cascade extension point (System Design §4.8.3; `RELEASE_HANDLER` is not used here), case revision.
- **Decisions:** preview with dependency revisions and consequences; confirmation rechecks everything in a short transaction; outcomes PRESERVE_SAVED, SELECT_PROPOSAL, GRANT_CORRECTION; `RESOLUTION_APPLIED` changes without a window; completion instant rules (AC-44); every objection addressed before closure.
- **Freeze:** ordinary card mutations rejected during an open case; comments allowed; only the handler may repair an invalid assignment. The freeze applies to every card command in the path table, including reorder (System Design §4.6) and upload finalization (§5.2), with one test per path.
- **Permanent deletion request:** eligibility (never-started To Do, active board, no open case), pending state and holds, rejection by decision. The hold applies to every status, metadata, assignment, attachment and reorder path in the path table, with one test per path; comments and manual disputes stay available (FR-33). Purge itself is B5.
- **Board archive and restore:** eligibility query Q-07 under the board lock.
- **Board summary and revision:** the summary gains the open case with its origin, and the pending deletion with its earliest deletion time (Q-04, batched). Objection registration, case closure, the finalizer and the deletion request advance `boardRevision` under the board lock and publish invalidations (System Design §4.8.3).
- **Lock order:** every B4 path (objection registration, case closure, claim, transfer and release, finalizer, deletion request, archive and restore) is added to the path table and the lock-order assertion helper.
- Notifications for conflict and dispute events (FR-25) and case-revision invalidations.

Out of scope: purge execution, retained-file cleanup (B5); dispute UI (F3).

## 3. Affected areas

New Disputes module; changes to B2's classification function (one branch), every card command in the path table (freeze and pending-deletion checks, including reorder and upload finalization), the board summary, B1's membership cascade (handler release), finalizer jobs, board module (archive). Every B2 test that asserted the temporary overlap rejection is rewritten here.

## 4. Approach and decisions

- **Build order is by dependency:** finality first (everything else asks "is this change final?"), then intake (automatic and manual), then case ownership, then decisions, then deletion request and archive.
- **Impact computation** for previews is the least specified part. Start with a written list of which later changes each outcome invalidates per change type, reviewed against FR-30 and AC-43, before coding it.

## 5. Risks and unknowns

- **Timeliness at the boundary (V-05).** Only a barrier holding the coordination gate across `closesAt` proves the rule. Tests must cover before, equal and after the boundary, commit after the boundary for a timely registration, and rollback.
- **Anchor delay (V-16).** Needs a barrier that delays COMMIT beyond the 60-second grace; use a configurable grace in tests rather than waiting a minute.
- **Decision consistency with multiple objections** that have different deadlines and dependencies (AC-37, AC-43).
- **Reopening a final matter** through a different claimant or wording must be impossible (V-06).
- **Scope pressure.** If this phase overruns badly, record it as a schedule decision; do not drop rules silently.

## 6. Implementation steps

1. Schema and raw constraints for dispute and deletion-request entities, and the columns staged from B2.
2. Finalizer, and the V-16 barrier suite for the B2 anchor job.
3. Classification steps 4–5 (automatic conflicts), including comment conflicts; rewrite B2 overlap tests.
4. Manual objection intake with timeliness and evidence.
5. Case creation/joining, claim, transfer, release (with cascade hook).
6. Freeze on every path in the path table, and handler-only assignment repair.
7. Preview with impact, confirmation, outcomes, closure, finality of resolved matters.
8. Deletion request, pending-deletion hold on every path in the path table, decision effects.
9. Board archive and restore.
10. Board summary extension (Q-04), board revision and lock-order assertions for the B4 paths, dispute notifications and invalidations.
11. V-03, V-05, V-06, V-16 suites and full regression.

## 7. Testing strategy

- Unit: classification table (every step with examples from System Design §4.8.2), outcome and impact rules, completion-instant rules.
- Integration: each AC listed in §1 as an API scenario.
- Concurrency (barriers): intake across the deadline, closure waiting for pending intake, two claims, preview made stale by a new objection, anchor delayed past grace, archive racing an objection.
- Path table: for every card command, one test during an open case and one during a pending deletion, each rejected or allowed as the PRD states; lock-order assertions for every B4 path; an invalidation test for every new summary-visible path; the B2 query-count assertion re-run on the extended summary.

## 8. Definition of done

- V-03, V-05, V-06 pass; V-16 live part passes.
- Every listed AC has an API-level test for the parts §1 names.
- The path table covers the freeze and the pending-deletion hold for every card command, board revision and invalidation for every new summary-visible path, and lock order for every B4 path.
- The extended board summary for 50 cards passes the B2 query-count assertion.
- No test from B1–B3 regresses except the B2 overlap tests intentionally rewritten, and each rewrite is noted in the context log.
