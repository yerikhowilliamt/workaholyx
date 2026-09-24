# ADR-0003: Conflict classification from a signed observed context — no first/last-writer-wins

## Status
Accepted (resolves design gate R-02; includes D-17, D-22, D-23) — 2026-09-24. Verification: V-03, V-11.

## Context
The PRD requires that genuinely contradictory changes are resolved by a Workspace Owner, even if one of them has already committed. Storage order must not choose the business winner (FR-29, NFR-03). But stale is not the same as contradictory. An edit to an unrelated field should just apply, and an action that is now forbidden should just be rejected. A bare `expectedVersion` cannot tell these cases apart, and client-supplied "before" values cannot be trusted.

## Decision
- Every card-detail and board-summary read returns a **`contextRef`**: an HMAC-signed token with actor ID, card ID, core card version, last change sequence, comment versions shown, and issue time. Card commands carry `expectedVersion` and `contextRef`. The server rejects forged tokens, tokens for another actor or card, and tokens **older than 15 minutes**.
- Under the card lock, a command is classified in order:
  1. No authority, or invalid regardless of intervening changes → `REJECTED` (never a conflict).
  2. Base equals current → normal execution.
  3. Base is stale, but the command's write set is disjoint from every later change and it is valid now → revalidate and `APPLIED`.
  4. It overlaps a later disputable change whose window is open and not settled → record a `CONFLICT_PROPOSAL` objection and create or join the case → `DISPUTE_RECORDED`.
  5. As in step 4, but the change is final, resolved or not disputable → `REJECTED` with refreshed state.
- **Write sets:** status (all transitions, cancel and deletion request share one element), each metadata field, assignee, reviewer, and each attachment ID. Comments are not in the card write set.
- **Comment edits and deletions** are recorded as their own card changes with their own window, and do not advance the core card version (D-22). Conflicts on the same comment go through step 4. Manual disputes can never target a comment.
- **Shared reordering is not disputable** (D-17). A reorder against an outdated board revision is rejected with refreshed state.
- **Matter identity** is the challenged change ID. Once resolved, any later objection against it is rejected, whatever its wording or author.
- **Client obligation (D-23):** when an invalidation reaches a card with an open draft, the client keeps the draft, shows what changed, and disables submission until the user explicitly rebases. Rebasing replaces `expectedVersion` and `contextRef`.

Sources: System Design §4.3, §4.6, §4.8.2; PRD FR-29, AC-52; ERD `CardChange`.

## Alternatives Considered
- **First-writer-wins / last-writer-wins, or generic automatic merge:** rejected by the PRD (§4 non-goals). Silently overwriting a participant violates NFR-03.
- **Bare `expectedVersion` rejection:** rejected. It turns every stale-but-compatible edit into an error and cannot separate a genuine contradiction from a newly forbidden action.
- **Trusting client-supplied before-values:** rejected. Unverifiable; the server-issued signed context is the proof of what the actor saw.

## Consequences
Positive:
- Independent edits succeed, real contradictions reach an owner with both proposals preserved, and forbidden actions fail clearly.
- The 15-minute lifetime plus the rebase rule means conflicts arise only from views the actor genuinely could not yet refresh.

Negative / Risks:
- Classification logic is subtle and is the core correctness risk. It needs exhaustive tests per write-set element (V-03).
- A user idle more than 15 minutes must refresh before acting, which is visible friction.
- The HMAC key must be managed and rotated as a deployment secret.
