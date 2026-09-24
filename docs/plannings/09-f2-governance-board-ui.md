# Phase F2: Governance and Board UI

**Estimate:** 100–140 focused hours (about 5–7 weeks)
**Depends on:** F1 closed

## 1. Task summary

Build every non-dispute screen: organization and workspace administration, invitations and memberships, boards, card detail, workflow actions, comments, attachments, history, notifications, ordering and deadlines, all usable on phone and desktop without relying on drag.

Covers the UI side of FR-02–FR-26, FR-32, FR-38–FR-41; AC-01–AC-14, AC-20, AC-27–AC-36, AC-41, AC-45, AC-48.

## 2. Scope

In scope:

- Organization and workspace settings, metadata, timezone, review policy and labels, reviewer eligibility.
- Invitations (create, resend, cancel, accept), membership removal, deactivation, reactivation, departure, with last-owner errors explained.
- Board list, board view with columns and custom labels, card previews per FR-26 and `design.md` §6.2, assignment-hold indicators.
- Card creation and metadata edit; workflow actions requesting summaries and reasons; cancellation.
- Comments with edit markers and version history; attachments with upload progress, format and size errors, retained files through history.
- Activity history.
- Notification inbox with read/unread.
- Shared reorder by drag and by non-drag controls (move up/down, move to position); personal sort toggle.
- Deadline input in the workspace timezone with DST gap and overlap handling.

Out of scope: live updates and reconnect behavior, dispute screens, pending deletion and archive screens (F3).

## 3. Risks

- **Phone parity (FR-40)** is the biggest cost driver: every admin and card action needs a phone flow. Design each screen phone-first.
- Drag-and-drop and buttons must call the same commands (AC-14).

## 4. Definition of done

- Every listed AC can be performed through the UI on desktop and phone viewport, covered by component or Playwright tests.
- Every error code from the integration contract that these screens can receive has a user-facing message.
- No backend test regresses; context log written.
