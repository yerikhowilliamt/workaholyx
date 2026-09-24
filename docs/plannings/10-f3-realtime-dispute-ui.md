# Phase F3: Realtime and Dispute UI

**Estimate:** 80–120 focused hours (about 4–6 weeks)
**Depends on:** F2 closed
**Verification:** V-11 (component level; full evidence in FV)

## 1. Task summary

Make the client live and recoverable, and build every dispute-related screen: connection state, resynchronization, outdated drafts with explicit rebase, conflict and dispute handling, pending deletion, board archive and finality indicators.

Covers the UI side of FR-27–FR-37; NFR-04, NFR-05; D-23; AC-15–AC-24, AC-37–AC-40, AC-42–AC-44, AC-46, AC-47, AC-52.

## 2. Scope

In scope:

- Socket client: subscribe with acknowledgement, coalesce invalidations, never let an older response replace a newer revision, revision probes on reconnect, focus and a bounded interval.
- Connection states from `design.md` §5.2: visible stale indicator, mutations disabled while disconnected, reconnect sequence (authenticate, resubscribe, reconcile unknown operations, refetch snapshots, then enable actions).
- Drafts: kept across invalidations and reconnects, marked outdated with the change shown, submission disabled until explicit rebase (D-23).
- Conflict warning and dispute state on cards; manual dispute form with change selection, reason, expected outcome and evidence from history.
- Case screen: objections, claim, transfer, preview with consequences, confirmation with reason, outcome display.
- Pending deletion indicator with earliest deletion time, cleanup-in-progress and completed states; deletion records for owners.
- Board archive and restore with eligibility explanation; recorded versus final outcome indicators with finality due time.

Out of scope: real-device testing and deployment (FV).

## 3. Risks

- Reconnect and draft logic is where client bugs hide; test with controlled socket and HTTP delays, not manual clicking.
- The dispute screens are dense; phone layouts need the most design attention here.

## 4. Definition of done

- V-11 scenarios pass at component and Playwright level against the real backend.
- Every listed AC can be performed through the UI on desktop and phone viewport.
- No backend test regresses; context log written.
