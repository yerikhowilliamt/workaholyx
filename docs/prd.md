# PRD: Workaholyx

**Version:** 1.2  
**Date:** 2026-09-24  
**Scope:** MVP  
**Status:** Final — approved MVP product baseline.

This document records the approved MVP product requirements. Final means the product baseline is agreed; it does not claim completed implementation or release readiness. Database schemas, API contracts, concurrency mechanisms, and delivery planning follow separately. Section 8 records the design and planning handoff within this baseline.

Draft 0.2 incorporates the subsequent decisions on seven-day disputes, manual objections, exclusive case handling, membership recovery, file retention, comment history, notification visibility, invitations, and explicitly linked sign-in methods. It supersedes Draft 0.1's immediate-finality interpretation for terminal outcomes and deletion.

Draft 0.3 adds date-and-time deadlines with workspace timezones, shared manual ordering and personal automatic sorting, full phone functionality, deferred parent-entity archive/deletion, one active case per card, handler-only assignment repair during disputes, pending-deletion controls, and comments as evidence rather than manual-dispute targets.

Draft 0.4 confirms scoped metadata permissions, temporary absence of eligible reviewers, and voluntary departure with protection for every affected scope's last active owner.

Version 1.0 closes the product decisions on permitted dispute outcomes and impact confirmation, completion time after correction, access to retained evidence, permanent deletion and its minimal audit record, reviewer continuity, and revision-indicator clearing. It explicitly defers account email changes, Google unlinking, merging separate accounts, and owner-role demotion; remaining engineering and planning work is separated from product approval.

Version 1.1 reconciles the product clarifications accepted during System Design: the exact attachment byte limit, organization membership created by workspace invitation acceptance, duplicate invitations, the default workspace timezone, dispute receipt at registration and a window that is never shorter than seven days, the eligibility of contradictions based on a refreshable view, non-disputable reordering, bounded retention of deleted data in backups, fail-closed restoration, and the hosting and budget constraints. It changes no other product rule.

Version 1.2 closes the last two open product points. First, a contradiction is eligible for owner resolution only when it is based on a view issued to that actor at most 15 minutes earlier, and a draft that has received an update must be explicitly confirmed against the current state (FR-29, AC-52). Second, readmitting a person removed from an organization requires an active Organization Owner (FR-02, AC-53). It also removes follow-up notes that System Design has already settled, namely the exact attachment byte limit and duplicate invitations. No other product rule changes.

## 1. Overview

Workaholyx is a real-time Kanban web application for teams of approximately 4–15 people, including accounting, legal, administration, analysis, and software teams. Organizations contain team workspaces; workspaces contain boards; boards contain task cards. Teams use a shared workflow with optional mandatory review, explicit task ownership, and updates visible without refreshing the page.

The project also serves a learning and portfolio objective: demonstrate concurrent collaboration, recovery after connection loss, scoped permissions, deployment, and explainable engineering trade-offs. A deployed demonstration and engineering evidence support this objective; they do not by themselves establish production readiness.

## 2. Problem Statement

The working product hypothesis is that teams coordinating work through chat, spreadsheets, and personal notes struggle to identify responsibility, current progress, and whether a task is merely completed by its assignee or actually approved. Different teams need different completion rules, but terminology customization should not undermine those rules.

Workaholyx must also handle multiple users acting on shared work. Users need to know when an action succeeded, when their connection is stale, and when contradictory changes require an owner decision. These pains are hypotheses from the product discussion, not findings from completed user research.

## 3. Goals

- **G-01 — Clear responsibility:** Every card has one assignee from creation and, when review is required, one assigned reviewer from creation.
- **G-02 — Consistent team workflow:** Every board and card in a workspace follows the same review policy, with permissions tied to workspace roles and card assignments.
- **G-03 — Shared visibility:** Authorized users see current board and card activity without refreshing, with the measurable target in Section 7.
- **G-04 — Explainable outcomes:** Submissions, revisions, reassignments, cancellations, and conflict resolutions retain the context required to understand their outcomes, except for explicitly permitted permanent card deletion.
- **G-05 — Controlled recovery:** Disconnected clients resynchronize before editing; conflicting changes and eligible manual objections are resolved by a Workspace Owner, with a defined dispute window and finality for the resolved matter.
- **G-06 — Demonstrable learning:** Deliver a running collaboration demo and evidence explaining the chosen real-time, storage, deployment, and concurrency mechanisms and their trade-offs.

## 4. Non-Goals

The following are excluded from the agreed MVP:

- Offline editing or queued offline mutations.
- Arbitrary workflow builders, adding/removing/reordering workflow stages, per-board review policies, or per-card review exceptions.
- Multiple assignees, multiple reviewers, or a shared review queue for one card.
- Editing card data or approving work merely because the actor is an Organization Owner.
- Email or push notifications for work activity. Invitation, email-verification, and password-recovery emails remain in scope.
- Ordinary reopening of final completed or cancelled cards; permanently deleting cards that have begun work; permanently deleting boards. A timely dispute can challenge a nonfinal outcome through the owner-resolution process.
- Account email changes, unlinking Google, and merging two already separate accounts. Explicitly linking Google to an accessed existing account and adding a password to a Google-first account remain in scope; matching-email automatic merging is excluded.
- Demoting an owner to an ordinary member without ending or suspending membership. Agreed invitation, departure, removal, deactivation, and reactivation flows remain in scope.
- Organization/workspace archive or deletion. Membership removal/deactivation and board archive remain in scope.
- Manual disputes against comments themselves. Comments may support a dispute about a task change; technical edit conflicts are a separate concern.
- Automatic first-writer-wins or last-writer-wins as the business resolution of genuine card conflicts.

Capabilities not discussed are not implicitly part of the MVP. This PRD does not select infrastructure providers, service topology, database technology, or dependencies.

## 5. Users & Use Cases

### 5.1 Product hierarchy

| Entity | Meaning | Example |
| --- | --- | --- |
| Organization | A company or organizational grouping | Example Company |
| Workspace | A team with shared membership and review rules | Accounting Team |
| Board | A collection of tasks for a project, period, or objective | September Closing |
| Card | One task | Reconcile the September bank statement |

A board is a task container, not an individual task. One account may join multiple organizations and multiple workspaces, with different roles in each.

### 5.2 Roles and responsibilities

| Role or assignment | Responsibility |
| --- | --- |
| Organization Owner | Manages the organization, creates workspaces, invites owners/members within the organization, and has organization-wide read visibility. |
| Workspace Owner | Manages that workspace, creates boards/cards, assigns work and reviewers, manages members, and resolves card conflicts. |
| Workspace member | Reads the workspace's boards/cards and performs actions allowed by their card assignments. |
| Reviewer designation | Workspace-level eligibility granted by a Workspace Owner; it does not grant review authority on every card. |
| Card assignee | The single person assigned to perform the task. |
| Card reviewer | The single eligible person assigned to review that card when review is required. |

Ownership and assignment are separate. A Workspace Owner may also be a card assignee or reviewer. Organization ownership alone does not imply workspace ownership or a card assignment.

### 5.3 Core user stories

- As an Organization Owner, I want to create team workspaces and invite their owners so that each team can manage its own work.
- As a Workspace Owner, I want to choose one workflow for my team and assign each task to a responsible person and, when required, a reviewer.
- As an assignee, I want to submit a work summary and supporting material so that completion can be understood and reviewed.
- As a reviewer, I want to accept work or request a documented revision so that the assignee knows what to correct.
- As a team member, I want to see shared progress without refreshing while discussion and editing remain limited to authorized participants.
- As a Workspace Owner, I want to resolve contradictory card changes and record my reasoning so that the team has one authoritative outcome.
- As an assigned assignee or reviewer, I want to challenge a specific recent card change with a reason and expected correction, even if no technical conflict occurred.
- As a returning member, I want my prior assignments to become usable again if nobody has replaced me, without overriding a replacement already appointed.

## 6. Requirements

### 6.1 Functional Requirements

#### Identity and invitations

**FR-01 — Account access.** The system must support registration and login with email/password and with Google. Email/password registration must collect a name, email, and password; require email verification before application use; and support forgotten-password recovery.

Google linking must be explicit: the user must first access the existing Workaholyx account, select the account-settings action to connect Google, and authenticate with Google. Matching email addresses must not automatically merge accounts. A user who cannot access their existing password account must recover it before linking. Once linked, both methods must open the same account, memberships, assignments, and history. Users who initially register through Google may optionally add a password from account settings without creating another account; Google registration must not require creating a password. Credential verification and concurrency mechanisms belong to the System Design handoff in OQ-05; the excluded account-management features in Section 4 must not be added implicitly.

Supporting reference: [Google's ID token verification guidance](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token) distinguishes Google-hosted email ownership from third-party email ownership. Explicit linking is Workaholyx's agreed product rule, not a claim that Google mandates the same flow for all applications.

**FR-02 — Invitations.** Invitations must target a specific email address, expire after seven days, and be accepted only by an account using the matching email. An invited person without an account must be able to register and continue acceptance without creating an organization. The invited role takes effect only on acceptance, and an accepted invitation must not grant a role again on reuse. Accepting a workspace invitation by a person who is not yet a member of that organization must also make them an ordinary organization member; acceptance must be rejected while their organization membership is deactivated. If that person's most recent membership of the organization ended by removal, a workspace invitation readmits them only when it was issued by a currently active Organization Owner. Otherwise the invitation must be rejected when issued or, at the latest, when accepted. A person who left voluntarily, or was never a member, may accept a Workspace Owner's invitation as usual.

An authorized inviter must be able to cancel or resend an invitation. Cancellation must immediately invalidate an unaccepted invitation. Resending must invalidate the old link and issue a new link with seven days of validity from resending. If the inviter loses the authority to grant the invited role, their unaccepted invitation must become invalid; another authorized owner may issue a replacement. Invitation expiry is independent of the card-dispute window. Inviting the same email to the same scope and role while an invitation is pending must return the existing invitation without extending its expiry; issuing a new link requires the explicit resend action. System Design specifies concurrent-acceptance handling under OQ-05 while preserving these acceptance and authority rules.

**FR-03 — Multiple memberships.** Every registered user must be able to create an organization and become its Organization Owner. One account may belong to multiple organizations and workspaces with independent roles. Removing or deactivating a workspace membership must not deactivate the account or unrelated memberships.

#### Organization and workspace governance

**FR-04 — Hierarchy.** An organization may have multiple workspaces; each workspace may have multiple boards; each board contains cards. The hierarchy must determine the scope of membership, ownership, visibility, and card rules.

**FR-05 — Organization ownership.** An organization may have multiple equal owners. An Organization Owner may invite additional Organization Owners without approval from the others and may remove or deactivate another owner of that organization. The organization must retain at least one active owner: its last active owner cannot leave, be removed, or be deactivated before a replacement accepts and becomes active. Workspace ownership alone grants none of these powers.

**FR-06 — Workspace creation and activation.** Only an Organization Owner may create a workspace. Creation does not automatically make the creator its Workspace Owner. The workspace must remain pending activation until its first invited owner accepts. Board/card creation becomes available after activation. A pending workspace is the explicit bootstrap exception to the active-owner requirement.

**FR-07 — Workspace ownership.** A workspace may have multiple equal owners, including its creator only if that person obtains the workspace role. A Workspace Owner may invite additional owners into the same workspace without Organization Owner approval, even when currently the only owner. Organization Owners may also send these invitations. Appointment and replacement of Workspace Owners require invitation acceptance, including for an existing member; direct promotion without the invitation flow is not part of the agreed behavior.

**FR-08 — Last Workspace Owner protection.** An active workspace must retain at least one active Workspace Owner. Its last active owner cannot leave, be removed, or be deactivated until another owner has accepted and is active. Pending invitations and inactive owners do not count. This restriction also applies to actions by Organization Owners.

**FR-09 — Membership administration.** Workspace Owners may invite members and remove or deactivate members and fellow owners in their own workspace. Organization Owners may do so within their organization. Owning another workspace grants no authority over this workspace.

Workspace membership deactivation must suspend access while retaining membership. A Workspace Owner or Organization Owner may reactivate that membership without a new invitation. Removal must end membership; returning requires accepting a new invitation through the same account. Regaining access must not reclaim assignments already given to a replacement, and restored review work must still satisfy reviewer eligibility.

Removing a person from an organization must also end all their workspace memberships within that organization. It must leave their account and other organizations unaffected. The entire removal must be rejected if it would remove the last active owner of the organization or any affected workspace; replacements must be active first.

Deactivating a person's organization membership must suspend all access inside that organization without deleting workspace memberships. Reactivation must honor each workspace's own membership state: a workspace membership separately deactivated or removed must not regain access automatically. Last-active-owner protection applies to this deactivation as well. Cross-scope membership consistency and operation ordering are System Design work under OQ-04.

Users may voluntarily leave a workspace or organization without being removed by an owner. Departure must be blocked if it would leave the organization or any affected workspace without an active owner. Leaving an organization must end all workspace memberships inside it. Departed assignments follow the same replacement rules as removal, and re-entry requires a new invitation. Leaving must not bypass dispute-handler release or last-owner protection.

**FR-10 — Read visibility.** Every active workspace member with active organization access must be able to see every board/card, read comments/history, and download attachments in that workspace. Active Organization Owners must have this read access across their organization without joining each workspace. Such visibility does not automatically grant commenting, uploading, card-editing, or workflow permissions. Organization-level suspension in FR-09 overrides access within that organization.

#### Workspace workflow and card creation

**FR-11 — Review policy and status labels.** A Workspace Owner must be able to enable or disable required review before the first card is created. That policy applies to every board/card and becomes locked after first card creation. Deleting that card does not reset the fact that the workspace has been used. Workspace Owners may customize status display names at workspace level, applying them to all boards, but not stage meanings, order, or transition permissions. Renaming a status must not bypass a review requirement.

**FR-12 — Reviewer eligibility.** Workspace Owners must be able to designate active workspace members as eligible reviewers and may select themselves as reviewers. Required review must initially have an eligible reviewer, but a workspace may later temporarily have none: its last reviewer may be deactivated or lose reviewer eligibility before a replacement is ready. Required review remains enabled. Affected status changes must wait for a valid assignment, and a new card cannot be created without a valid reviewer. A Workspace Owner must designate an eligible replacement or themselves to allow the affected work to continue.

Eligibility alone does not authorize reviewing a card: the person must be assigned to that card. A reviewer may be assigned to many cards. Revoking reviewer eligibility must immediately remove review authority without removing workspace membership, and permits replacing that person on unfinished review assignments under FR-20. Owner-role demotion is outside MVP scope. After removal and re-entry, current roles and eligibility must still satisfy FR-17 before a self-review assignment can resume; returning as an ordinary member must not restore the owner exception.

**FR-13 — Board creation.** Only a Workspace Owner may create a board in that workspace. All active members and the organization's owners receive the read visibility in FR-10.

**FR-14 — Card creation.** Only a Workspace Owner may create a card. Creation must require the following fields and rules:

| Field | Requirement |
| --- | --- |
| Title | Required. |
| Description / expected outcome | Optional. |
| Assignee | Exactly one active member of this workspace, required at creation. |
| Reviewer | Exactly one active, eligible reviewer, required at creation when review is enabled; not required in a workspace without review. |
| Due date | Optional date and time, interpreted and displayed in the workspace timezone under FR-38. |
| Priority | Low, Normal, or High; Normal by default. |
| Attachments | Optional; subject to FR-22. |

The initial status is `To Do`. A non-owner cannot be both assignee and reviewer on the same card. A Workspace Owner may hold both assignments, but must still follow the workflow.

**FR-15 — Basic information edits.** Only Workspace Owners may edit title, description, due date, and priority. These fields may be edited only in `To Do` or `In Progress`, with no unresolved conflict and on an active board. They are locked in `Awaiting Review`, `In Review`, `Done`, and `Cancelled`. Changes must preserve before/after values and notify the assigned assignee and reviewer. This permission does not grant unrestricted reassignment; FR-20 applies.

#### Task execution and review

**FR-16 — Workflow transitions.** The system must enforce the following transitions according to the workspace's fixed review policy. Labels below are canonical meanings, independent of customized display names.

| Review policy | From | To | Authorized actor | Required input |
| --- | --- | --- | --- | --- |
| Either | To Do | In Progress | Assigned assignee | None agreed. |
| Disabled | In Progress | Done | Assigned assignee | Work summary. |
| Enabled | In Progress | Awaiting Review | Assigned assignee | Work summary, including each resubmission. |
| Enabled | Awaiting Review | In Review | Assigned reviewer | None agreed. |
| Enabled | In Review | In Progress | Assigned reviewer | Revision reason. |
| Enabled | In Review | Done | Assigned reviewer | No additional mandatory approval text agreed. |

Standard workflow actions must not skip these transitions, including when performed by owners. Cancellation and dispute resolution are separate owner powers in FR-29–FR-32, not general permission to move other people's cards. `Done` records completion of the workspace workflow; the outcome remains disputable until final under FR-35–FR-36.

**FR-17 — Owner workflow limits and self-review.** Workspace Owners must follow the same assignment-based transition rules as other users. They cannot change every card's status simply because they own the workspace. A Workspace Owner assigned as both assignee and reviewer may review and approve their own work. Other reviewers must not review their own assigned work. Being an owner of another workspace or only an Organization Owner does not grant this exception.

**FR-18 — Work submission.** The assignee must provide a nonblank work summary when submitting for review, resubmitting after revision, or completing work without review. Whitespace-only summaries must be rejected. Each submission must retain its own summary in history; resubmission must not erase earlier submissions. Attachments are optional. A status change must not succeed without its required summary being recorded.

**FR-19 — Revision.** The assigned reviewer must provide a nonblank revision reason to return a card from `In Review` to `In Progress`. The reason, actor, time, and transition must be recorded together; failure to record the reason must leave the status unchanged. A visible revision-needed indicator must distinguish returned work while retaining the same workflow stage. The indicator must clear when the assignee resubmits the card to `Awaiting Review`. The revision reason and earlier review history must remain visible after clearing.

#### Assignment continuity

**FR-20 — Replacement.** Temporary absence or vacation alone must not enable reassignment. When an assignee or reviewer voluntarily leaves, is removed from the workspace, or is deactivated, any owner of that workspace may take over the affected assignment or appoint another active, eligible member. Revocation of reviewer eligibility is also an allowed reason to replace a reviewer on unfinished work. Only the affected assignment changes. A reviewer replacement must be eligible to review, and self-review restrictions still apply. Replacement must be recorded and must not automatically advance the card's status. If a reviewer is replaced during `In Review`, the card stays `In Review`, prior review notes remain, and the new assigned reviewer is responsible for the next review decision. During a dispute, FR-37 limits this permission to the current case handler.

Status changes must be held while an assignee or required reviewer is inactive, removed, or no longer eligible. The last status remains unchanged; comments remain available to authorized participants, and an owner may make the permitted replacement. Workflow resumes only when the assignment becomes valid through restoration or replacement. This is an assignment-related hold, not automatically a dispute or a freeze of all card data. During an active dispute, only its current handler may repair the invalid assignment under FR-37, and that repair does not unfreeze the card.

**FR-21 — Returning members.** Once the same person's membership is legitimately restored, their assignments that have not been replaced must resume without per-card approval or reassignment. If an owner or another member has already replaced them, the replacement keeps the assignment through completion; the returning person does not reclaim it. A different person needs a new owner-authorized assignment. Completed cards must not change because a former member leaves or returns. A returning, unreplaced reviewer continues from the existing status and retained review notes. If already replaced, the replacement continues the review under FR-20.

#### Attachments, comments, and history

**FR-22 — Attachments.** A card must support at most five active attachments, each at most 10 MB, meaning 10,000,000 bytes. Allowed formats are PDF, DOCX, TXT, XLSX, CSV, PPTX, JPG/JPEG, PNG, and WEBP; other formats must be rejected with an explanation of supported formats. Workspace Owners, the assigned assignee, and the assigned reviewer may upload; other members may not. Each attachment must show its filename, size, uploader, and upload time. Over-limit uploads must be rejected with an explanation. Failed uploads must not appear as successfully stored attachments.

Adding, deleting, or replacing files must be locked in `Awaiting Review`, `In Review`, `Done`, and `Cancelled`, during a dispute, and on archived boards, including for owners. Uploading reopens when a revision returns the card to `In Progress`. Reviewers must use comments for correction notes while attachments are locked.

A Workspace Owner may delete any attachment when edits are allowed. An assignee or reviewer may delete only their own upload and only while still assigned with upload authority. Deletion must remove the file from the active list and free its active slot, while preserving its contents for seven days to support disputes. A timely dispute must retain the relevant file until resolution. Retained evidence does not count toward the five-active-file limit. Restoring a file through dispute resolution must still respect that limit. While retained, deleted files must be accessible and downloadable through history by users currently authorized to read the card under FR-10. Losing read access must also block access to retained files. Cleanup must wait for the seven-day retention period and resolution of every timely dispute requiring that file; permanent card deletion follows FR-33. Upload coordination and cleanup mechanisms are System Design work under OQ-06.

**FR-23 — Comments.** Only Workspace Owners, the card's assigned assignee, and its assigned reviewer may add comments. Workspace Owners need not be assigned to the card to comment. Other active members and Organization Owners without a qualifying workspace role/assignment have read-only access.

Only the author may edit or delete a comment, and only while still authorized to comment on that card. Workspace ownership does not grant editing or deletion of someone else's comment. An edit must retain each earlier version and its timestamp, show an edited indicator, and expose history to users authorized to read the card. Deletion must replace the visible content with an author-deleted marker, record the deletion time, and preserve the content and edit history for authorized history readers. It is not permanent removal of the comment's contents.

Authorized comment creation, editing, and deletion remain available during a dispute and on `Done`/`Cancelled` cards while the board is active. Comments must not reopen task status, extend an earlier change's dispute deadline, or reopen a resolved matter. Archived boards are read-only. Editing a comment must not rewrite separate work-submission, transition-reason, or owner-decision records. Permanent card deletion must remove its comments and their history. Comments may be evidence and discussion in a task dispute, but cannot themselves be targeted by a manual dispute. A comment cited as dispute evidence must identify a specific retained version. Later editing or deletion must not replace or erase that cited version while the card remains retained. System Design must define the reference mechanism and detection of contradictory edits/deletion to one comment under OQ-07, preserving owner resolution for genuine conflicts under FR-29.

**FR-24 — Activity history.** Retained cards must show who performed the relevant action, when, and its outcome. History must include workflow transitions, individual work submissions, revision reasons, basic field changes with before/after values, assignment replacements, cancellations and their reasons, dispute proposals/manual reasons/requested corrections/decisions and confirmed effects on later changes, claim and handler-transfer events, and comment versions/deletion markers. Recording a historical actor does not preserve that actor's current access after membership loss. Permanent deletion under FR-33 removes the card contents and history, leaving only the minimal deletion record defined there.

#### Notifications and board interaction

**FR-25 — In-app notifications.** Work activity notifications must be in-app only, persist for users who return later, support read/unread state, and link to the affected card when access remains available. A user's own action must not generate a notification to themselves. The agreed events are:

| Event | Recipient |
| --- | --- |
| Assignment or replacement as assignee/reviewer | Newly assigned person. |
| Submission or resubmission for review | Assigned reviewer. |
| Revision request | Assigned assignee. |
| Review approval | Assigned assignee. |
| Basic card information changed | Assigned assignee and reviewer, if applicable. |
| Card cancelled | Assigned assignee and reviewer, if applicable. |
| Conflict detected | Involved users receive a warning; Workspace Owners receive a notification. |
| Manual dispute submitted | Workspace Owners. |
| Dispute resolved | Affected participants receive the outcome. |

Delivery must respect current visibility. A notification must be hidden from the recipient's list while they lack card-read access, and an old link must not bypass authorization. If access returns and the card still exists, the notification may become visible again. Permanent card deletion must remove related notifications from recipients' lists. Broader comment/mention/due-date notification rules were not agreed.

**FR-26 — Board interface.** Board columns must follow the workspace's workflow and customized labels. Card previews must show title, assignee, reviewer when applicable, priority, and due date/time. Status changes must be available through drag-and-drop and controls in card details, with identical permissions and required inputs. A transition requiring a summary or revision reason must request it before submission; the UI must not present the move as saved before success. Users must be able to search card titles and filter by assignee, reviewer, priority, and due date. Cancelled cards must remain accessible through a dedicated filter rather than fill active-work columns. Shared/manual and personal/automatic ordering follow FR-39; filter and ordering mechanics are System Design work under OQ-08.

#### Real-time behavior and connection recovery

**FR-27 — Live updates.** Authorized users viewing the relevant board/card must receive updates to status, basic information, assignments, comments, attachments, and shared manual order without refreshing. In-app notifications must also arrive without refreshing. New updates must not grant read access outside the current user's scope. A personal automatic sort must not replace the shared manual order for other viewers.

**FR-28 — Connection loss.** Previously loaded data may remain visible with a clear disconnected indication. Data-changing actions must be disabled while disconnected. After reconnection, the application must obtain current state, including changes missed while disconnected, before re-enabling actions. If a connection is lost during saving, the result must be reconciled rather than blindly reported as successful or failed. There is no offline editing queue. System Design must define connection-health detection and resynchronization completion under OQ-11.

#### Conflicts

**FR-29 — Conflict scope.** All genuinely contradictory changes within a card must use owner resolution when received within the applicable seven-day window in FR-35, including status, basic information, assignment, and attachments. Conflicts must not be silently resolved by write arrival order, including an eligible contradiction arriving after a change has been saved. Independent comments are additive and can both succeed; exceeding a file limit is a validation failure, not an owner decision. A newly attempted forbidden action based on an already-observed outcome is not automatically a valid conflict. A contradiction is eligible only when it is based on a view the server issued to that actor no more than 15 minutes before the request and before the competing change was saved. A request based on an older view is rejected with the current state. Connected clients receive updates, and disconnected clients must resynchronize before acting (FR-28). When a user's screen receives an update affecting work they are preparing, the interface must keep their draft, show the update, and require them to explicitly confirm the draft against the current state before submitting. In practice, therefore, eligible contradictions arise only from views the actor could not yet have refreshed. Shared manual ordering is not a card conflict under this requirement (FR-39). System Design must specify version/dependency detection and receipt ordering under OQ-01 to enforce these eligibility and finality rules. Manual disputes are a separate entry path under FR-36.

**FR-30 — Owner decision.** The Workspace Owner handling a dispute under FR-37 must be able to inspect the prior context, competing changes or manual objection, and their actors, select the applicable outcome, and provide a reason. Outcomes are limited to the matters under consideration: preserve the saved change, select an eligible conflicting proposal, or grant the correction requested in a manual dispute. A handler may reject a requested correction by preserving the saved result and recording why. The owner may resolve a matter in which they participated and need not be the card's assignee or reviewer. The recorded decision must include the alternatives or objection, chosen result, reason, resolving owner, and time, and notify affected participants. This is a narrow exception to assignment-based workflow authority. Resolution must preserve card invariants and valid actor/assignment rules; it is not permission to invent arbitrary state or bypass file limits.

Before confirming a decision that affects subsequent changes, the handler must see and explicitly confirm its consequences, such as an approval losing effect and the task returning for rework. The correction must be recorded without erasing history or overturning another already-final matter. Impact confirmation does not authorize violating assignment, review, attachment, or finality constraints.

The owner's decision must be final for that matter. It must not create a new seven-day appeal window. A decided change cannot be disputed again through a new claimant, new argument, or differently worded objection. Before closing a case, the handler must address every objection recorded in it with mutually consistent outcomes. A genuinely different subsequent change may be disputed independently, but cannot serve as a route to reverse a prior final decision. System Design must translate these limits into the operation/outcome mapping and concurrency contract under OQ-01–OQ-02.

**FR-31 — Freeze while disputed.** An automatic conflict or manual dispute must be represented as a condition on the card, not a new workflow column. Ordinary card data mutations must be frozen for everyone, including owners, until resolution. Authorized comments remain available under FR-23. The current handler may make the narrow invalid-assignment repair in FR-37; other data changes must go through the resolution process. A disputed outcome must not be represented as final `Done` or `Cancelled` while awaiting the owner decision. Expiry of the seven-day submission window must not clear an unresolved case or unfreeze the card. A new eligible objection joins the existing case under FR-36 rather than bypassing the freeze with another independently handled case.

#### Cancellation, deletion, and board archive

**FR-32 — Cancellation.** Any Workspace Owner may cancel an unfinished card, even when not assigned to it, with a mandatory nonblank reason and subject to applicable holds. Cancellation must record the actor, time, and reason; notify its assignee/reviewer; retain its contents/history; and place it in `Cancelled`, distinct from `Done`. Cancellation remains disputable for seven days under FR-35–FR-36. An eligible competing approval/cancellation request or manual objection must go through owner resolution, not ordinary reopening. A final completed outcome cannot be cancelled, and a final cancellation requires a new card for renewed work.

**FR-33 — Permanent card deletion.** Only a Workspace Owner may request permanent deletion of a card that is still `To Do`, has never entered `In Progress`, has no unresolved dispute, and belongs to an active board. The UI must require confirmation explaining the seven-day dispute period and eventual irreversible removal of the card, comments/history, and attachments. Started work must be cancelled instead.

The system must retain the data during the deletion's dispute period; it must not claim physical deletion has already occurred. The card must remain visible to authorized readers with a pending-deletion indicator and its earliest deletion date. Ordinary status, task-information, assignment, and attachment changes must be held; authorized comments and manual disputes remain available. An eligible contradictory old request or timely manual objection must hold deletion for owner resolution, with FR-31 and FR-37 applying while a case is active. Deletion may become permanent only after its full seven-day window has elapsed and all related disputes have been resolved, with an effective decision that still permits deletion. A decision upholding deletion must not shorten that window; a decision rejecting it must cancel the pending deletion. New comments must not extend the deletion schedule.

After permanent deletion, the card cannot be recovered or become the subject of a new dispute. Delete its contents, comments and versions, files including retained copies, and card history. Retain only a minimal deletion record containing the card ID, deleting actor, and deletion time, for the lifetime of the workspace. This record must be visible only to that workspace's owners and the organization's owners; it must not retain the title, task contents, or evidence. Deleted data may remain in inaccessible operational backups for at most seven days; it must never be browsable through the product and must never reappear after a restoration. Related notifications must no longer appear under FR-25. Cleanup sequencing and protection against simultaneous dispute receipt are System Design work under OQ-01 and OQ-06.

**FR-34 — Board archive.** Only Workspace Owners may archive or restore a board. Archive is allowed only after all remaining cards have reached final `Done` or `Cancelled` under FR-35; unresolved disputes and terminal outcomes still within their dispute window must not count as final completion. Archived boards must be separated from the active list, remain readable to authorized viewers, and disallow content changes, including comment edits/deletion. Restoration makes the board active without reopening final cards and allows new cards to be created. Permanent board deletion is outside MVP scope.

#### Dispute window and case handling

**FR-35 — Seven-day window and finality.** A saved card change must have a seven-day dispute window measured from its successful persistence by the server. The window must never be shorter than seven days; the server may extend it by a small, documented safety margin to account for the time persistence takes. A request counts as received when the server registers it in the authoritative database, not when the user clicks or the request reaches a web server. This is the deadline for receiving an eligible contradictory request or manual dispute, not a deadline for the owner to finish handling it. A timely case must remain open past the deadline until resolved. Without a dispute, the outcome becomes final when the window expires; stale contradictory requests received after finality must be rejected with an explanation and refreshed state.

The UI must distinguish a recorded `Done`/`Cancelled` outcome from a final outcome and show when finality is due. New comments must not extend the deadline for earlier changes. Evidence required for a timely case must survive until its resolution. An owner resolution is final for the resolved matter under FR-30. Windows belong to the specific change, not a generic card-last-updated time. Dependency effects must follow FR-30, including impact confirmation and protection of already-final matters. System Design must define precise boundary arithmetic and ordering of concurrent receipt, resolution, and cleanup under OQ-01 without shortening an eligible submission window or discarding a timely case.

**FR-36 — Manual disputes and a single active case.** The card's assigned assignee or reviewer may submit a manual dispute while still an active workspace member, within seven days of the specific task change being challenged. Submission must identify that change and include both a nonblank reason and the expected corrective outcome. It must freeze the card under FR-31 and notify Workspace Owners. No simultaneous technical write conflict is required. Comments may be cited as evidence; a comment itself cannot be the target of a manual dispute. An already-resolved matter cannot be disputed again, including by another participant.

A card must have at most one active dispute case. Additional eligible objections/conflicts received while the case is open must join it and remain under the same handler, with each objection tied to its own change and seven-day deadline. Adding an objection must not extend an earlier change's deadline. The handler must address all recorded objections before closure. After closure, a genuinely different eligible matter can create a new case, but cannot reopen an already-decided matter. This is an objection-handling feature in addition to technical conflict detection.

**FR-37 — Single dispute handler.** Each dispute must have at most one Workspace Owner handling it at a time. An owner must explicitly claim the case; only the current handler may decide it. If two owners claim together, only one claim succeeds and the other owner sees the current handler. Other owners may inspect the case and comment. Claim order assigns responsibility, not the winning business outcome.

While the handler remains active and authorized, only that handler may explicitly transfer the case to another active Workspace Owner; another owner cannot take it over unilaterally. If the handler leaves, is removed, or is deactivated, the case becomes available for another active Workspace Owner to claim. Claims, transfers, and releases must be recorded. An absent but active handler can therefore delay resolution; automatic timeout takeover was not agreed. Owner-role demotion is outside MVP scope. System Design must define concurrent objection/closure handling under OQ-02 so that every accepted objection is addressed before closure.

During an active case, only the current handler may replace an invalid assignee/reviewer, and only for removal, deactivation, or reviewer-eligibility loss under FR-20. The repair must be recorded, preserve prior actors' involvement and evidence, and neither change workflow status nor resolve the case. Other owners cannot make that repair independently while the case is active. All other card-data restrictions remain in force.

#### Deadlines, presentation, and parent-entity scope

**FR-38 — Date-and-time deadlines.** A card's optional deadline must include both date and time. Each workspace must use a timezone managed by its Workspace Owners, with deadlines consistently displayed in that timezone and explicitly labeled. A new workspace's timezone defaults to the timezone of the browser used to create it, or UTC when that cannot be determined. Changing the workspace timezone must preserve each existing deadline's actual instant; it may change the displayed local date/time, not accelerate or extend the task's deadline.

The deadline is the time by which the card must reach `Done`, including review where required. Submission before the deadline followed by approval after it is late for the card, without automatically assigning blame to the assignee. History must retain submission and approval times. The seven-day dispute period is not working time for deadline assessment. Deadline assessment must follow the effective completion outcome. If a dispute upholds `Done`, preserve the original completion time; the decision time does not make the card late. If the approval is overturned and the card is completed again later, use the new `Done` time. Dispute handling and rework must not automatically extend the deadline. History must retain both the superseded outcome and the correction.

**FR-39 — Card ordering.** The default board mode must be a shared manual order within each column. Only Workspace Owners may change that order, including for cards not assigned to them, subject to applicable read-only/dispute/deletion restrictions. Ordering permission must not grant status-transition or assignment permission.

Each user may instead select a personal automatic sort: High, Normal, then Low priority; within a priority, earliest deadline first; cards without deadlines follow dated cards of the same priority. Automatic sorting must not overwrite the saved shared order. Returning to manual mode must show the current shared order. Changes to priority or deadline must not silently replace the owner's manual order. A reorder based on an outdated order must be rejected with the current order rather than resolved through a dispute; reordering is not disputable. System Design must specify deterministic initial placement, ties, filtered reordering, and ordering-conflict dependencies under OQ-08 while preserving shared order, applicable holds, and owner conflict resolution.

**FR-40 — Full phone functionality.** Every MVP function must be available on desktop and phone, subject to the same permissions. This includes ownership/membership administration, creating and executing tasks, reviewing, uploading files, handling disputes, and board management. The web interface must adapt to the device. Status changes and manual ordering must have button/menu alternatives usable without drag-and-drop. Phone access must not be limited to reading or performing assigned tasks. Browser/device verification targets must be documented in the design and verification plan under OQ-08.

**FR-41 — Scoped metadata and parent lifecycle.** Only Organization Owners may update their organization's name and description. Only Workspace Owners of the relevant workspace may update that workspace's name/description or those of its boards, subject to archived-board read-only rules. An Organization Owner without workspace ownership must not receive workspace/board metadata editing rights through organization ownership alone.

Archiving or deleting organizations/workspaces is deferred beyond MVP; the agreed board archive remains available. Membership removal/deactivation must not be presented as deleting or archiving the parent organization/workspace.

### 6.2 Non-Functional Requirements

| ID | Requirement |
| --- | --- |
| NFR-01 | Under documented stable-connection test conditions, at least 95% of real-time updates must become visible to authorized recipients within two seconds after successful persistence. Test 15 simultaneously active users in one workspace. This is an initial scenario, not a membership cap or evidence of total deployment capacity. |
| NFR-02 | Authorization must apply to every relevant read, mutation, attachment access, and live delivery, not only visible UI controls. Ownership in one workspace must not grant privileges in another. Loss of workspace membership must revoke that membership's privileges; an independent active Organization Owner read grant may still apply. Organization-membership suspension/removal must block organization-scoped access. |
| NFR-03 | Concurrent actions must preserve last-active-owner protection, assignment cardinality, self-review restrictions, active-file limits, single-case-handler authority, and mandatory transition records. Eligible card conflicts must retain the owner-decision behavior rather than silently overwriting one participant. Dispute receipt, expiry, resolution, and deletion must not destroy evidence required by an accepted case. |
| NFR-04 | Missed live messages and uncertain save outcomes must be recoverable through current authoritative state. Reconnection must not duplicate user actions or leave the UI treating a stale snapshot as current. |
| NFR-05 | Errors, connection state, validation failures, assignment holds, dispute state, and nonfinal outcomes must be distinguishable to users. A drag-and-drop animation or optimistic display must not be the only indication that a change was durably accepted. Successful persistence must not be presented as immediate finality when a seven-day dispute window applies. |
| NFR-06 | After restoration from backup, the product must not restore access that had been revoked, reuse consumed or cancelled links, or reveal permanently deleted data. Restoration may require users to sign in again and owners to resend pending invitations; changes after the restored point are lost within the recovery target. Targets: a backup every eight hours, data loss of at most 12 hours, and service restoration within four hours of disruption, all unproven until drills pass. |

### 6.3 Acceptance scenarios

These scenarios define expected MVP behavior for later implementation; they are not evidence that tests have run. OQ references point to the design handoff in Section 8, where engineering contracts and reproducible test conditions must be specified within the approved product rules.

| ID | Scenario and expected outcome | Requirements |
| --- | --- | --- |
| AC-01 | A user creates an organization, joins another, and has different workspace roles. An owner privilege in one scope does not authorize actions in another. | FR-03–FR-10 |
| AC-02 | A sole Workspace Owner invites another owner without Organization Owner approval. The invitee gains ownership only after accepting the matching invitation. | FR-02, FR-07 |
| AC-03 | Removing/leaving/deactivating the last active owner of an active workspace or organization is rejected, including an Organization Owner attempting the workspace action. A pending invitation does not satisfy protection. | FR-05, FR-08 |
| AC-04 | A newly created workspace remains pending until its first owner accepts. Its Organization Owner creator does not automatically obtain workspace mutation rights. | FR-06, FR-10 |
| AC-05 | A member reads another member's card but cannot create a card, upload, or comment unless separately qualified. Workspace Owners may upload/comment without card assignment, subject to locks. | FR-10, FR-14, FR-22–FR-23 |
| AC-06 | A card without an assignee, or without a reviewer in a review-enabled workspace, cannot be created. One eligible reviewer can be assigned to multiple cards. | FR-12, FR-14 |
| AC-07 | Review policy can change before the first card but cannot change afterward. Renaming `In Review` changes labels across boards without changing permissions. | FR-11 |
| AC-08 | An ordinary reviewer cannot review their own work. An assigned owner may act as both assignee and reviewer, following every required transition. An unassigned owner cannot advance a card. | FR-16–FR-17 |
| AC-09 | Empty/whitespace submissions and revision reasons are rejected. Successful resubmission retains earlier summaries. A failed revision record does not move the card. | FR-18–FR-19 |
| AC-10 | Removal/deactivation holds card status changes while the required assignment is invalid. Comments and permitted replacement remain available. On valid return, an assignment without a replacement resumes; a replaced assignment stays with the replacement, with status unchanged. | FR-09, FR-20–FR-21; OQ-03 |
| AC-11 | A sixth active file, unsupported format, or file above 10,000,000 bytes is rejected. Attachment mutations are blocked during review, terminal states, dispute, or archive. Revision reopens permitted uploads. | FR-22; OQ-06 |
| AC-12 | Only owners edit basic information, only in the two permitted states. The previous values and notifications are preserved. Ownership does not unlock review-stage edits. | FR-15 |
| AC-13 | Notifications persist across logout/login, support read/unread, and do not notify the actor of their own action. Loss of card-read access hides them and blocks old links; restored access can show them again. Permanent card deletion removes them from recipients' lists. | FR-25 |
| AC-14 | Drag-and-drop and detail controls enforce the same assignment rules and request summaries/reasons before reporting a saved transition. | FR-16, FR-26 |
| AC-15 | Fifteen active users observe authorized live changes without refresh, with at least 95% visible within two seconds after persistence under documented test conditions. | FR-27, NFR-01; OQ-11 |
| AC-16 | A disconnected client is visibly stale and cannot mutate. On reconnection it includes missed changes before editing; a lost save response is reconciled without blind replay. | FR-28, NFR-04 |
| AC-17 | An eligible contradictory edit received within the seven-day window produces an owner-resolved case with preserved proposals, even after an earlier save. Independent comments both succeed; a file-limit violation is simply rejected. | FR-29, FR-35; OQ-01 |
| AC-18 | During a dispute, authorized comments work but ordinary card mutations do not. The current owner handler, including an involved party, may resolve with a reason; participants receive the outcome and history is retained. | FR-30–FR-31, FR-37; OQ-01–OQ-02 |
| AC-19 | Competing approval/cancellation or deletion/start requests received within the applicable window do not select a final business outcome by arrival order. Owner resolution preserves applicable invariants. | FR-29–FR-35; OQ-01 |
| AC-20 | An unassigned owner cancels eligible work with a reason. `Cancelled` remains visibly disputable for seven days. A final completed result cannot be cancelled; renewed work after a final cancellation requires a new card. | FR-32, FR-35 |
| AC-21 | An owner requests deletion of eligible never-started `To Do` work. Contents survive the seven-day window and any timely unresolved case; irreversible deletion occurs only when eligible. Started, already-disputed, or archived-board cards cannot use this request path. | FR-33, FR-35; OQ-01, OQ-06 |
| AC-22 | A board with unfinished work, an unresolved case, or a terminal outcome still within its dispute window cannot be archived. A board whose remaining cards are final can be archived read-only, then restored without reopening final cards. | FR-34–FR-35 |
| AC-23 | The active assignee/reviewer files a manual dispute identifying a specific change, reason, and expected correction within seven days. The card freezes and owners are notified. Passing the deadline does not close a timely case. An owner decision cannot be appealed again for the same matter, including by another person. | FR-30–FR-31, FR-35–FR-36; OQ-01–OQ-02 |
| AC-24 | Two owners claim one case; only one becomes handler. Another active owner cannot decide or seize it. The active handler may transfer it; removal/deactivation releases it for a new claim. History records the handoff. | FR-37 |
| AC-25 | Organization removal ends all memberships in its workspaces without affecting other organizations. If any affected scope would lose its last active owner, the removal is rejected without partial removal. | FR-05, FR-08–FR-09 |
| AC-26 | Organization suspension stops access without erasing workspace memberships. Reactivation restores only otherwise-active workspace access; independently suspended/removed memberships remain blocked. Workspace reactivation needs no new invitation; workspace re-entry after removal does. | FR-09 |
| AC-27 | An authorized comment author edits their comment; readers see an edited marker and prior versions. Another user, including an owner, cannot edit it. Separate status reasons and decisions are unchanged. | FR-23–FR-24 |
| AC-28 | An authorized author deletes their comment; its marker, time, content, and versions remain in history. Comment actions are allowed on `Done`/`Cancelled` and disputed cards, but blocked on archived boards; they do not extend earlier dispute deadlines. Permanent card deletion removes the histories. | FR-23, FR-33, FR-35 |
| AC-29 | From five active files, an authorized person deletes one and uploads a replacement. Five active files remain while retained evidence is stored separately. A timely dispute holds the deleted file, and any restoration must obey the active-file cap. | FR-22, FR-35; OQ-06 |
| AC-30 | Revoking reviewer eligibility blocks that person's review actions while retaining membership, even when they are the last reviewer. Review remains required; affected status changes and new card creation need a valid reviewer. The owner may appoint a replacement without removing the original member. | FR-12, FR-20 |
| AC-31 | A matching Google email alone does not merge accounts. Linking follows authenticated access to the existing account and Google authentication. Both methods then access the same memberships/history. A Google-first user may add a password to that account without being forced to create one at registration. | FR-01; OQ-05 |
| AC-32 | Resending invalidates the old invitation and starts a new seven-day lifetime. Cancellation and loss of inviter authority invalidate unaccepted invitations. An accepted link cannot grant the role again. | FR-02; OQ-05 |
| AC-33 | A deadline contains date/time with a labeled workspace timezone. Changing that timezone changes presentation but preserves the actual deadline. Submission before the deadline and approval afterward is late; merely waiting for dispute finality does not add working time. | FR-38; OQ-08 |
| AC-34 | An owner changes shared within-column order; members see it as the default. A personal priority/deadline sort leaves the shared order intact. Returning to manual mode restores the current shared view, and ordering authority does not allow unauthorized status changes. A reorder based on an outdated order is rejected with the current order and creates no dispute. | FR-26–FR-27, FR-39; OQ-08 |
| AC-35 | A phone user can perform the same authorized MVP tasks as a desktop user, including ownership administration and dispute handling. Status changes and manual ordering work through controls without requiring drag-and-drop. | FR-40; OQ-08 |
| AC-36 | Organization Owners edit organization metadata; Workspace Owners edit their own workspace and active-board metadata. Organization ownership alone does not allow workspace/board metadata edits. Parent archive/deletion is absent from MVP; membership deactivation preserves the parent entities. | FR-41 |
| AC-37 | A second eligible objection on a disputed card joins the same active case and handler. Its own deadline is checked without extending earlier deadlines. The case cannot close without addressing all recorded objections; an already-resolved matter cannot be reopened. | FR-30, FR-35–FR-37; OQ-01–OQ-02 |
| AC-38 | During a dispute, a required assignee/reviewer becomes invalid. Only the current handler can make the permitted replacement. The repair records previous and new actors, preserves evidence, leaves workflow status unchanged, and does not resolve or unfreeze the case. | FR-20, FR-31, FR-37 |
| AC-39 | Pending-deletion work remains visible with an indicator and earliest deletion date. Ordinary status, information, assignment, and attachment mutations are blocked, while authorized comments and disputes remain possible. A timely case holds physical deletion. | FR-33, FR-35–FR-37 |
| AC-40 | A participant may cite comment history in a manual dispute about a task change, but cannot submit a manual dispute targeting a comment itself. This exclusion does not resolve the separate technical edit-conflict rules by implication. | FR-23, FR-29, FR-36; OQ-07 |
| AC-41 | A user leaves a workspace without owner intervention; departed assignments follow removal/replacement rules and return needs an invitation. Organization departure removes all descendant workspace memberships but not other organizations. If any affected scope would lose its last active owner, departure is rejected without partial removal. | FR-05, FR-08–FR-09, FR-20 |
| AC-42 | A manual dispute omitting its reason or expected correction is rejected. The handler can preserve the saved result, select an eligible competing proposal, or grant the requested correction, with a recorded reason; an arbitrary unrelated edit or a result violating assignment, review, or file limits is rejected. | FR-17, FR-22, FR-30, FR-36 |
| AC-43 | Correcting an approval would affect later work. The handler sees and confirms those consequences before saving; history survives. The correction cannot overturn another already-final matter. A new claimant or argument about the decided change cannot reopen it, while a genuinely different subsequent change can have its own eligible case. | FR-30, FR-35–FR-37 |
| AC-44 | A dispute upholds an on-time `Done`; its original completion time remains and the later decision time does not make it late. If approval is overturned, rework and later completion use the new `Done` time without automatically extending the deadline; superseded times remain in history. | FR-24, FR-30, FR-38 |
| AC-45 | A currently authorized card reader downloads a retained deleted file through history; loss of card-read access blocks that download. A cited comment version remains the same evidence after its author edits or deletes the visible comment. Permanent card deletion removes both kinds of evidence. | FR-10, FR-22–FR-24, FR-33 |
| AC-46 | A deletion request is upheld before day seven; cleanup still waits for the full window. A timely case unresolved after day seven continues to block deletion. Once the window has elapsed and all related cases permit deletion, comments do not postpone cleanup. Rejecting deletion cancels the pending request. | FR-30, FR-33, FR-35–FR-36 |
| AC-47 | Permanent deletion removes card contents, comments/versions, files and retained copies, and card history; no recovery or new dispute is possible. Only card ID, deleting actor, and deletion time remain for the workspace lifetime, readable by its Workspace Owners and Organization Owners only; related notifications disappear from recipient lists. | FR-24–FR-25, FR-33 |
| AC-48 | An invalid reviewer is replaced on a card in `In Review`. The status and previous notes remain, and only the replacement has the next review decision. Following a revision, resubmission clears the revision indicator while retaining the revision reason and earlier submissions. | FR-18–FR-21 |
| AC-49 | The MVP supports the agreed sign-in linking, password addition, and invitation/membership flows without exposing account email changes, Google unlinking, merging two separate accounts, or owner-role demotion to ordinary member. | FR-01–FR-02, FR-07–FR-09; Section 4 |
| AC-50 | A workspace invitation accepted by a non-member of the organization also creates an ordinary organization membership; acceptance while the organization membership is deactivated is rejected. Repeating a pending invitation returns the existing one without extending it. | FR-02, FR-09 |
| AC-51 | After a restoration, a membership removed after the backup point stays removed, previously issued sessions, pending invitations, and recovery links no longer work, and a permanently deleted card does not reappear. | FR-33, NFR-06 |
| AC-52 | A user preparing an edit receives an update to the same card. The draft is kept, the update is shown, and submitting requires explicit confirmation against the current state. A contradictory request sent from a view the actor had not yet refreshed, and issued within 15 minutes, becomes an owner-resolved case. A request based on an older view is rejected with the current state and creates no case. | FR-28–FR-29; OQ-01 |
| AC-53 | An Organization Owner removes a person from the organization. A Workspace Owner who is not an active Organization Owner cannot readmit them through a workspace invitation, while an active Organization Owner can. A person who left voluntarily can accept a Workspace Owner's invitation. | FR-02, FR-09 |

## 7. Success Metrics

| Measure | Target or evidence required |
| --- | --- |
| Live update latency | At least 95% of eligible updates visible within two seconds of successful persistence with 15 active users in one workspace, under documented stable-connection conditions. Record sample size, workload, dataset, environment, and measurement method. |
| Workflow correctness | Demonstrate both review modes, revision/resubmission, mandatory summaries, and owner self-review boundaries through repeatable acceptance checks. |
| Access boundaries | Demonstrate cross-workspace isolation, independent organization roles, and read-only Organization Owner access without mutation escalation. |
| Recovery | Demonstrate missed-update recovery and an uncertain save outcome with no blind duplicate action. |
| Dispute handling | Demonstrate automatic conflicts and manual objections, seven-day submission deadlines, retained evidence, freeze, exclusive handling, and final owner decisions for the resolved matter. Include impact confirmation, preserved final decisions, and the deletion boundary; derive reproducible concurrency checks through OQ-01 and OQ-02. |
| Device coverage | Demonstrate all authorized MVP flows on the agreed desktop and phone targets, with usable alternatives to drag-and-drop. Document target browsers/devices through OQ-08. |
| Learning and portfolio | A deployed demo, a short multi-user collaboration demonstration, and documentation explaining the design trade-offs and verification limits in English. |

The 4–15-person team size is the initial product audience. No hard organization/member quotas, multi-workspace capacity target, business conversion metric, or uptime commitment has been agreed. Product usefulness should initially be assessed by whether a representative team can identify task ownership, review responsibility, and current progress; the user-study plan belongs to implementation planning under OQ-12.

## 8. Assumptions & Open Questions

### 8.1 Assumptions and implementation boundaries

- The initial pain statement is a hypothesis; no completed user research or adoption evidence is claimed.
- The latest decisions replace earlier alternatives: review is workspace-wide; a sole Workspace Owner may invite additional owners; disputes may be automatic or manual within seven days; owner decisions are final for the resolved matter; eligible never-started cards are not physically deleted during the dispute period; and five files means five active attachments.
- Reviewer eligibility and card assignment are distinct. Workspace Owner is a scoped management role, not a universal override. Organization-wide read access is a separate grant.
- The roadmap suggests NestJS, Next.js, Redis, Socket.IO, containers, and cloud deployment as learning directions. These are inputs to later System Design, not a technology mandate or deployment authorization in this PRD.
- Unspecified actions or permissions must not be silently enabled by implementation. Engineering choices may define mechanisms within this baseline; a new capability or changed business rule requires an explicit product revision.
- The planning constraints are a monthly operating budget of IDR 300,000 after credits and an always-on AWS deployment: EC2 while the account credit lasts, then Lightsail. There is no agreed delivery date or total deployment capacity. Product approval does not authorize infrastructure spending or establish implementation/release readiness.

### 8.2 Closed product decisions and design/planning handoff

There are no remaining product-decision blockers for the approved MVP baseline. The original OQ IDs are retained for traceability; they now identify closed product decisions and the follow-up work needed to implement or plan them. Engineering work below must enforce the approved rules, not substitute automatic conflict winners, expand permissions, or add deferred features. If design reveals a requirement that cannot be satisfied consistently, record it as a proposed product revision rather than silently changing this baseline.

| ID | Product decision | Follow-up and owner document |
| --- | --- | --- |
| OQ-01 | Closed: seven-day windows per persisted change; eligible contradictions from views at most 15 minutes old with explicit draft confirmation after an update; automatic and manual disputes; bounded owner outcomes with impact confirmation; no reversal of already-final matters; delayed permanent deletion. See FR-29–FR-36. | **System Design:** version/dependency representation, eligible stale-request detection, matter identity tied to the challenged change, exact time boundaries, and operation/outcome mapping. Define concurrent receipt, resolution, and cleanup so timely cases retain evidence and new arguments cannot reopen a decided change. |
| OQ-02 | Closed: one active case and one handler; independent deadlines for joined objections; every accepted objection addressed with consistent outcomes; involved owners may decide; voluntary transfer and release after departure/removal/deactivation. See FR-30, FR-36–FR-37. | **System Design:** atomic claims, transfers, assignment repair, and concurrent objection/closure handling; impact-preview confirmation must still match the case being decided. Owner-role demotion is deferred, not an unresolved MVP flow. |
| OQ-03 | Closed: invalid assignments hold status changes; only affected assignments may be replaced; reviewer replacement during review preserves status and notes; unreplaced valid returning members resume; replaced members never reclaim work. See FR-12, FR-17, FR-20–FR-21. | **System Design:** enforce current membership, reviewer eligibility, and scoped owner status at each action. A former owner returning as an ordinary member cannot resume self-review. Preserve prior actors and case evidence during handler-only repair. |
| OQ-04 | Closed: scoped reactivation/re-entry, organization removal/departure cascades, organization suspension preserves separate workspace states, and last-active-owner guards cover every affected scope. See FR-05, FR-08–FR-09. | **System Design:** coordinate cross-scope operations and re-entry ordering without partial removal or implicit restoration of independently revoked eligibility. Owner-role demotion is outside MVP. |
| OQ-05 | Closed: explicit Google linking from an accessed account; optional password for Google-first users; invitation acceptance, expiry, resend invalidation, cancellation, and inviter-authority checks; readmission after organization removal only by an active Organization Owner. See FR-01–FR-02. | **System Design:** credential verification and concurrent acceptance/cancellation. Duplicate invitations are settled in FR-02. Account email changes, Google unlinking, and merging already separate accounts are deferred; matching-email automatic merging is excluded. |
| OQ-06 | Closed: five active files, at most 10 MB each; retained deleted files accessible through history by current card readers; timely disputes hold evidence; permanent deletion leaves only card ID, deleting actor, and deletion time visible to workspace/organization owners for the workspace lifetime. See FR-22, FR-33. | **System Design:** in-flight upload coordination, retention holds, cleanup and minimal-record storage. No card contents, comment versions, or files may survive permanent deletion as a separate product audit record. |
| OQ-07 | Closed: author-only comment edits/deletion with retained versions; evidence pins a specific version; comments cannot be manual-dispute targets; notification visibility follows current card access. See FR-23–FR-25, FR-36. | **System Design:** immutable evidence references, detection and owner handling of genuinely contradictory comment edits/deletion, notification persistence and removal from visible lists. Comments remain allowed during disputes on active boards. |
| OQ-08 | Closed: date/time deadlines and workspace timezone; upheld completion retains its timestamp, completion after overturned approval gets a new timestamp; no automatic deadline extension; shared manual order, personal priority/deadline sort, and full phone functionality. See FR-26, FR-38–FR-40. | **System Design and verification plan:** deterministic placement/ties, filter semantics and filtered reordering, ordering conflict detection and holds, timezone defaults and ambiguous local times, and browser/device test targets. These details must preserve shared ordering, deadline instants, and equal phone functionality. |
| OQ-09 | Closed: revision stays in `In Progress`; its indicator clears on resubmission while history remains; required summaries/reasons cannot be blank. See FR-18–FR-19. | **System Design:** input length limits and history presentation, with clear validation and no loss of required evidence. |
| OQ-10 | Closed: organization metadata belongs to Organization Owners; workspace/board metadata belongs to the relevant Workspace Owners; board archive is supported; organization/workspace archive or deletion is deferred. See FR-41 and AC-36. | **System Design:** enforce these scope boundaries and archived-board restrictions. Membership removal/deactivation must not become parent-entity deletion. |
| OQ-11 | Closed: at least 95% of live updates visible within two seconds after persistence for 15 active users in one workspace; stale/offline clients cannot mutate and must resynchronize; seven-day finality is separate. See FR-27–FR-28 and NFR-01. | **System Design and verification plan:** connection-health criteria, reconciliation and resynchronization completion, measurement boundaries, workload, dataset, environment, and reproducible evidence. This target is not a hard membership cap or proof of total deployment capacity. |
| OQ-12 | MVP audience and product scope are approved; the IDR 300,000 monthly budget and AWS hosting direction are set in System Design. Delivery date and user-study arrangements are not yet set. | **Implementation planning:** estimate work and costs, set a schedule and demo/data-volume assumptions, and plan initial user validation. Obtain any required deployment/spending authorization separately. These are planning inputs, not unapproved additions to MVP functionality. |

## 9. Risks & Trade-offs

- **Dispute handling is substantial MVP scope.** In addition to detecting contradictory edits, the product now accepts manual objections, retains evidence, freezes work, and records exclusive owner decisions. This is more than a real-time board or ordinary stale-edit rejection; it must be planned and demonstrated explicitly.
- **Seven-day finality delays cleanup and archive.** A displayed `Done` or `Cancelled` result can remain disputable for seven days. Pending deletion retains data while restricting changes, and a timely unresolved case can extend retention beyond seven days. One case may contain several objections with different deadlines and dependent changes. Implementing the bounded outcomes, impact confirmation, and finality rules in FR-30 requires careful design and concurrency verification under OQ-01–OQ-02.
- **Owners can become operational bottlenecks.** Only owners create work and handle disputes or replacement. An active handler cannot be bypassed by another owner, so absence can stall a case. No response-time target or automatic takeover was agreed.
- **Equal owners can remove each other and resolve their own disputes.** This is intentional product governance, including self-review for assigned Workspace Owners. History provides traceability, not independent approval or separation of duties.
- **Organization-wide visibility is intentional.** Organization Owners can read all workspace content, including teams handling sensitive documents. Private boards and confidentiality from Organization Owners are not part of the agreed model.
- **Fixed workflows reduce customization cost but limit process changes.** Renamable stages help general teams, while locked review policy means an existing workspace cannot switch its review process after first use.
- **Replacement is deliberately narrow.** Vacation does not permit reassignment. Removal, deactivation, or loss of reviewer eligibility can hold status changes until a valid assignment exists. A returning member does not regain replaced work.
- **Five active files is not a storage quota.** Deleted evidence is retained outside that count, and unresolved cases extend retention. Repeated replacement uploads can therefore store more than five files per card. Cleanup and operating limits remain design inputs.
- **Deleting a comment does not erase its content.** Authorized readers can still read versions through history until the card itself is permanently deleted. The interface must make this policy clear rather than imply erasure.
- **Full phone functionality expands acceptance coverage.** Ownership administration, uploads, ordering, and dispute handling need usable phone flows, not just a readable mobile board. Both shared and personal sorting must remain understandable on small screens.
- **Real-time performance evidence has a defined scope.** A passing 15-user workspace scenario does not prove scale across many workspaces, all networks, or production operating conditions.

System Design is the natural next document, using this final MVP baseline and the engineering handoff in Section 8.
