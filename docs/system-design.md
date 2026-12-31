# System Design: Workaholyx

**Version:** 1.14  
**Date:** 2026-12-27  
**Status:** Final — approved design baseline. Final means the design decisions are agreed; it does not claim implementation, passed verification, load testing, a recovery drill, or deployment.  
**Product baseline:** [PRD v1.2](prd.md), dated 2026-09-24.

Version 1.1 applies the PRD/System Design/ERD consistency review of 2026-09-24. It adds D-20–D-24, corrects the board lock for paths that advance the board revision, defines when retained files may be purged, admits resolution changes as final for board archive, restricts reordering of held cards, and removes stale wording.

Version 1.2 adds the organization metadata path (name and description, FR-41) to the lock matrix of Section 4.8.3: it takes the organization row FOR UPDATE and reads the caller's authority under that lock, because the write is on the guard row itself.

Version 1.3 adds two paths that had no row in the lock matrix of Section 4.8.3, so that every path follows a documented lock order (Section 4.2). Workspace creation (FR-06) takes the organization row FOR SHARE and reads the creator's authority under it; the new workspace and its status labels are new rows and need no lock. The personal board preference (FR-39) takes the organization row FOR SHARE, then writes the caller's preference row. Both are protected writes, not governance changes, so a governance change in the organization waits for them or runs before them.

Version 1.4 adds the operation reconciliation path (Section 4.8.4) to the lock matrix of Section 4.8.3, so that it too follows a documented lock order (Section 4.2). It takes no row lock: it inserts a `NOT_APPLIED` tombstone on the receipt's primary key, or reads the receipt that is already stored. The insert waits only for an in-flight transaction that holds the same operation ID, and a path that holds no other lock cannot join a lock cycle.

Version 1.5 lets a stored refusal name the request field it is about (Section 4.8.4). A refusal decided under the locks, such as an invalid assignment, is stored as the operation's outcome, and a duplicate answers the stored outcome; without the field's path a duplicate could not say which field to correct. The receipt stores the path (`body.reviewerUserId`), never the field's value, so it still holds no card text.

Version 1.6 lets a file removed by a resolution be purged (Section 5.4.3). A decision that corrects a change can remove a file through a `RESOLUTION_APPLIED` change, which has no dispute window and is never `FINAL` or `RESOLVED` (FR-30), so under the old rule such a file was kept until its card was deleted. A resolution cannot be disputed, so nothing waits on the file once the card has no open case. The retention row of the configured values in Section 6.2 states the same rule.

Version 1.7 adds the requesting user's ID to the content of the deletion journal's intent entry (Section 5.4.1). A restore that has lost the deletion request, because the backup was taken before it, can then still write the card's deletion record with its requester (Section 5.4.4 step 4). The entry stays IDs and times only: no title, no content.

Version 1.8 states in Section 5.4.2 how the purge works once built. Progress is not stored on the `PURGE_CARD` job: every run of the job executes steps 2 to 6 and reads where it stands from durable state (the intent entry, the upload attempts, the listings, the card or its deletion record, the completion entry). The drain of step 3 waits for the later of the purge authorization and the latest upload-attempt expiry, plus a margin of 360 seconds, because upload bytes pass through the API and a request in flight can store its temporary object after the attempt expired. Step 5 fences the job's own row, so a run whose lease was claimed again commits nothing, and the runner, not the purge, marks the job done. Section 5.4.1 now says that the purge deletes the keys that a listing finds, so enabling versioning on the attachments bucket first requires changing step 4. A purge job that ends dead is enqueued again by the maintenance tick.

Version 1.9 lets the worker read the head of a deletion-journal intent entry (Section 5.4.1). The periodic reconciliation of Section 5.4.2 checks once a day that every card purged within the journal's retention still has its intent entry, which a write-only worker cannot do. The worker gets no list and no delete permission, so for a missing entry S3 answers 403 instead of 404, and the check treats both as missing; a permission mistake therefore reports every entry as missing.

Version 1.10 states in Section 5.4.2 what the periodic reconciliation checks, as Version 1.9 already describes it: once a day, every card purged within the journal's retention must still have its intent entry. A completion entry does not stand in for the intent, because a restore reads the intent; a record older than the journal's retention is not checked, because its entries may be gone by design.

Version 1.11 corrects where recovery gets an ownership back in Section 5.4.4 step 2. The journal holds revocations and never a membership grant, so after a handover that the backup does not hold (an owner invited a successor, who accepted, and the first owner left) it names the owner who left and nobody who replaced them. The operator therefore restores that ownership from the database as it stood before the restore, which the runbook keeps for that purpose, together with the incident record, and not from the journal. If that copy is gone, recovery stays stopped and the project owner decides; no ownership is granted without a record of how the person came to it.

Version 1.12 revises three statements before API v1 is frozen. Section 4.8.3 and Section 4.6 state what a `workspace` invalidation means for a client: the board summary shows the status labels, the review policy, the board name and, derived from memberships, each card's hold, and none of these changes advances the board revision, so a board or card client also subscribes to its workspace and refetches the board summary and the card detail on that invalidation. The revision probe guards only the changes that advance the revision, so a client that reconnects or regains focus fetches the board summary instead of trusting the comparison alone. Section 4.8.3 also records that anchor verification which moves an outcome's final time or a pending deletion's earliest deletion time, and a registration that joins a case and moves an outcome under case, advance the revision, as every summary-visible change does. Section 4.5 states that a competing proposal to request the card's deletion or to finalize an upload is not eligible, so only the saved result can be preserved. The pointer to the ERD in Section 9.3 names the current version.

Version 1.13 states in Section 4.6 that the outcome of a password save can outlive a logout. When the outcome of a password save is not known, the page keeps the user ID of that save in memory, so that the same person, back on the same page, is told that the password may have changed. The ID is never stored, sent or shown to another account.

Version 1.14 extends the exception of Section 4.6 to the creation of an organization or a workspace. Creation has no operation ID, so a repeated request makes a second organization or workspace. When its outcome is not known, the page keeps the user ID of that request in memory, so that the same person, back on the same page, is told that it may exist already. The limits stay the same: the ID is never stored, sent or shown to another account, and it ends with the page.

## 1. Overview

Workaholyx is a collaborative Kanban application for teams of approximately 4–15 people. Its hierarchy is Organization → Workspace → Board → Card. The difficult part is preserving scoped authority, review rules, and owner resolution of genuine contradictions while users act concurrently and connections fail.

The proposed implementation is a modular monolith: Next.js presents the interface, NestJS owns application commands and authorization, and PostgreSQL stores authoritative state. HTTP carries business commands and reads. Socket.IO tells authorized clients that state changed; clients reconcile against backend reads. A worker executes durable asynchronous jobs. S3 stores private attachments and recovery artifacts.

The initial deployment candidate is one always-on AWS EC2 instance running containers through Docker Compose, with PostgreSQL data on persistent EBS storage. A separate, bounded two-API-process experiment demonstrates Redis Pub/Sub and load balancing. Neither the topology nor the account credit proves affordability or capacity.

### 1.1 Scope boundaries

The design covers the entire approved MVP, including both review modes, invitations, membership changes, scoped ownership, immutable evidence versions, disputes, delayed deletion, shared ordering, personal sorting, and full phone functionality.

The exclusions in PRD Section 4 remain in force: no offline mutation queue, arbitrary workflows, ordinary reopening of final outcomes, account merging, automatic matching-email linking, owner demotion, organization/workspace deletion or archive, or work-activity email/push notifications. An Organization Owner's read access never implies workspace mutation authority.

This document defines mechanisms and verification obligations. It is not an ERD, complete endpoint specification, implementation plan, or authorization to purchase or deploy infrastructure.

### 1.2 Decision status and PRD reconciliation

**Accepted** means explicitly confirmed in the discussion or already specified in the PRD. **Validation required** means a target or candidate without operational proof. With the approval of v1.0, every mechanism or value this document describes as *proposed* is part of the accepted design baseline; changing one later is a documented design revision, and none of them is proven until its verification entry in Section 9.2 passes.

| ID | Decision | Status and consequence |
| --- | --- | --- |
| D-01 | Centralize backend authorization and reuse its policies across action paths. | Accepted; evaluate current context, not only token claims or UI controls. |
| D-02 | Persist required in-app notifications in the same transaction as the related mutation. | Accepted; live delivery follows commit. |
| D-03 | Separate business commands from limited metadata edits. | Accepted; no generic status-setting endpoint. |
| D-04 | Use full board-summary snapshots for boards with tens of cards. | Accepted direction; payload size and latency remain unmeasured. |
| D-05 | Use AWS for the learning/demo direction and keep the server running 24 hours. | Accepted operating direction; exact instance and region are candidates. |
| D-06 | Budget IDR 300,000 per month. | User constraint; no increase was approved. Post-credit EC2 spending is avoided by D-14 (Lightsail after credits). |
| D-07 | Back up every eight hours; target RPO 12 hours and RTO four hours from disruption. | Accepted targets; require measured recovery evidence. |
| D-08 | Permanently deleted data may remain in inaccessible backups for a bounded retention period, but must never reappear after restore. | Accepted product clarification; D-12 bounds the retention to seven days. |
| D-09 | Timely dispute receipt is measured at database registration after acquiring the coordination lock, conditional on eventual successful commit. | Accepted; arrival at the HTTP server or a browser timestamp does not reserve a place before the deadline. |
| D-10 | Preserve frontend/API compatibility during deployments; protect drafts and reconcile unknown saves before refresh. | Accepted. |
| D-11 | Prisma is an ORM candidate. | Accepted as a candidate, not a pinned dependency/version. |
| D-12 | Seven-day backup retention (formerly P-01). | Accepted; independent of the seven-day dispute window. Also bounds D-08: permanently deleted data may remain in inaccessible backups for at most seven days. |
| D-13 | An already-authorized download may finish after access revocation; every new request, including range/retry requests, reauthorizes (formerly P-02). | Accepted. Bytes already delivered cannot be recalled in any design. |
| D-14 | Run on EC2 + EBS while the account credit lasts, then migrate to Lightsail before the credit is exhausted or by 2027-03-10, whichever is earlier. | Accepted; keeps the IDR 300,000/month budget after credits. Migration trigger and consequences are in Section 7.2. |
| D-15 | Accepting a workspace invitation creates an organization MEMBER membership when the user has none; acceptance is rejected if the organization membership is deactivated. | Accepted; closes a gap in FR-02/FR-09. |
| D-16 | The 10 MB attachment limit is 10,000,000 bytes. | Accepted. |
| D-17 | Shared manual reordering is not disputable. A reorder based on an outdated board revision is rejected with refreshed state. | Accepted; requires the FR-29/FR-39 clarification below. |
| D-18 | A new workspace's timezone defaults to the creating browser's IANA timezone, falling back to UTC; Workspace Owners may change it. | Accepted. |
| D-19 | Repeating an invitation for the same email, scope, and role while one is pending returns the existing invitation without extending its expiry; resend is an explicit action. | Accepted. |
| D-20 | An active MEMBER who accepts an OWNER invitation for the same scope is promoted within the current membership episode. Reviewer eligibility, assignments, and descendant workspace memberships are unaffected. | Accepted (v1.1). Implements FR-07's "including for an existing member" without ending the episode. Promotion is the only permitted role change; demotion stays out of scope. |
| D-21 | Emailed tokens (invitation, email verification, password reset) are derived from a server secret and the token row ID. Only their verifier is stored. | Accepted (v1.1). A mail retry re-derives the same link without storing the raw token (Section 8.1). |
| D-22 | Comment edits and deletions are recorded as card changes with their own seven-day window. These changes do not advance the core card version. | Accepted (v1.1). Comment conflicts therefore use the same matter identity, timeliness and finality as other changes (Section 4.8.2). Manual disputes still cannot target them. |
| D-23 | A contradiction is eligible only when its `contextRef` is at most 15 minutes old and predates the competing change. When an invalidation reaches a card with an open draft, the client keeps the draft, shows the change, and requires an explicit rebase before submission. | Accepted (v1.1); PRD FR-29 and AC-52. The server enforces the 15-minute rule; the rebase rule makes conflicts arise in practice only from unrefreshed views. |
| D-24 | If a user's latest organization episode ended with `REMOVED`, a workspace invitation readmits them only when its inviter is an active Organization Owner, checked at issue and at acceptance. | Accepted (v1.1); PRD FR-02 and AC-53. `LEFT` or never-a-member recipients are unaffected. |

PRD v1.1 incorporated the following reconciliation, which [PRD v1.2](prd.md) carries forward:

- FR-33 and AC-51: the D-08 backup exception with the D-12 seven-day bound and restore suppression. This does not permit live history, logs, or product audit archives to retain deleted card contents.
- FR-35: the D-09 registration boundary and the conservative window anchor in Section 4.8.1 (a window may be marginally longer than seven days, never shorter).
- FR-29 and FR-39, AC-34: D-17, ordering conflicts are rejected with refreshed state rather than resolved by an owner.
- FR-29: the observed-context rule in Section 4.8.2, a contradiction is eligible only when it is based on a view the actor could not yet have refreshed.
- FR-02, AC-50: D-15 and D-19. FR-22, AC-11: D-16. FR-38: D-18.
- Section 8.1 and OQ-12: D-05–D-07 and D-14 as planning constraints, not spending authorization.
- NFR-06 and AC-51: the fail-closed restore behavior in Section 5.4.4.

Unrelated product requirements remain unchanged. PRD v1.2 incorporates D-23 (FR-29, AC-52) and D-24 (FR-02, AC-53), and drops follow-up notes already settled by D-16 and D-19. D-20–D-22 are design mechanisms within existing product rules (FR-07, FR-02, FR-23/FR-29) and need no PRD change.

## 2. Goals & Constraints

| Area | Constraint or target |
| --- | --- |
| Audience | Approximately 4–15 people per team; no hard membership quota was agreed. |
| Board size | Tens of cards per board as the initial working assumption; not a product cap. |
| Realtime | At least 95% of eligible updates visible within two seconds after persistence, with 15 active users in one workspace under documented stable connections. |
| Conflict correctness | Eligible contradictory changes require owner resolution even if one proposal has already committed. Storage ordering must not decide the business winner. |
| Authorization | Apply current scoped authority to reads, mutations, file access, and live delivery. |
| Failure recovery | Reconcile uncertain saves and missed updates; never blindly replay an offline queue. |
| Evidence | Retain change context and immutable comment/file evidence for timely unresolved cases. Permanent deletion and its backup exception bound retention. |
| Devices | Every authorized MVP action works on desktop and phone, including owner administration and dispute handling. |
| Operation | Always-on demo; this is not a zero-downtime or high-availability guarantee. |
| Recovery | Eight-hour backup schedule, RPO ≤12 hours, RTO ≤4 hours; all remain unproven until drills pass. |
| Cost | IDR 300,000/month target after credits; the EC2 candidate exceeds this, so it runs only while credits last and then moves to Lightsail (D-14). |
| Delivery | No delivery date, total concurrent-workspace capacity, or user-research outcome has been agreed. |

Maintainability and a small operational footprint guide the topology. Complexity is justified where the PRD requires it, particularly receipt ordering, conflicts, evidence retention, and deletion. Additional servers, managed databases, backend caching, and specialized brokers require evidence or a bounded learning objective.

## 3. High-Level Architecture

```mermaid
flowchart TD
    Browser["Browser: Next.js UI and query cache"] -->|HTTPS| Proxy
    subgraph Host["AWS EC2 candidate: Docker Compose"]
        Proxy["Reverse proxy"] --> Web["Next.js server"]
        Proxy --> API["NestJS HTTP and Socket.IO"]
        API --> DB[("PostgreSQL on EBS")]
        Worker["Worker process"] --> DB
        Backup["Backup process"] --> DB
    end
    API --> Files["Private S3 attachment storage"]
    Worker --> Files
    Worker --> Mail["Transactional email provider"]
    Worker --> Journal["Independent deletion journal"]
    Backup --> Backups["Private S3 backups"]
    Monitor["Monitoring outside the EC2 process"] --> Proxy
```

The deletion journal is independent of restoring the application database, not necessarily a separate AWS account. Backups and journal data need separate storage paths and permission policies from active attachments. Sharing one account does not protect against an account-wide loss; cross-account recovery is outside the current baseline.

The reverse proxy exposes HTTPS and routes presentation, API, and Socket.IO traffic. HTTP port 80 is optional for HTTPS redirection/certificate issuance. API, database, and worker ports are not public Docker port mappings. Administrative access is restricted separately.

All business writes go through NestJS. Next.js may render pages or proxy requests but does not implement a second authorization or database-write path. API and worker share domain code and database contracts; separate processes allow controlled work scheduling, not independent microservices.

### 3.1 Bounded scaling experiment

Run two API processes behind a reverse proxy, sharing PostgreSQL and using the Socket.IO Redis adapter for cross-process invalidations. This can initially run locally. Preserve HTTP long-polling fallback and configure sticky routing for its connection sessions as a proposed experiment default; WebSocket-only operation is an alternative with different compatibility trade-offs.

Redis forwards messages; it does not make Socket.IO transport sessions portable or replace durable application sessions. A failed API process requires a new connection, authentication, subscription authorization, and resynchronization. Socket.IO documents the separate requirements for [load balancing and forwarding messages](https://socket.io/docs/v4/using-multiple-nodes/).

Two processes on one machine demonstrate process independence, not host-failure tolerance. Redis Pub/Sub can lose messages during disconnection, so revision reconciliation remains mandatory ([Redis delivery semantics](https://redis.io/docs/latest/develop/pubsub/)).

## 4. Component Breakdown

### 4.1 Modules and durable responsibilities

These are logical boundaries, not final table names or service deployments.

| Module | Responsibility and reason for the boundary |
| --- | --- |
| Identity | Accounts, verified credentials, explicit Google linking, sessions, recovery tokens; separate identity from workspace authority. |
| Organization and membership | Role grants, invitations, independent membership states, last-owner checks, cascades; coordinate authority changes across scopes. |
| Workspace and board | Activation, locked review policy, labels, timezone, archive, shared ordering and board revision. |
| Card workflow | Assignments, metadata, allowed commands, versions, submissions, revision indicators, completion times. |
| Discussion and attachments | Author-owned comments, retained versions, upload finalization, file lifecycle and authorized downloads. |
| Disputes | Durable intake, change-specific eligibility, single active case, handler ownership, evidence, previews and final decisions. |
| Operations | Actor-bound operation IDs and durable processing/outcome records; resolve ambiguous responses and duplicate requests. |
| Notifications and jobs | Transactional notification creation and typed durable jobs; avoid coupling database commit to external delivery. |
| Realtime | Authorized subscriptions, invalidations, revision probes and resynchronization; never decide business outcomes. |
| Recovery and deletion | Backups, independent deletion records, resumable purge work and restore reconciliation. |

Relevant durable concepts include User/Credential/Session, OrganizationMembership, WorkspaceMembership, Invitation, Workspace, Board, Card, CardChange, CommentVersion, Attachment, DisputeCase/Objection/Decision, OperationReceipt, Notification, Job, and a minimal DeletionRecord. An ERD must refine keys, indexes, dependencies, and retention; this list does not prescribe separate tables for every concept.

### 4.2 Authorization and lifecycle rules

Use reusable backend policy functions over fresh database context. Role names alone are insufficient.

| Context | Required behavior |
| --- | --- |
| Organization Owner | Read all organization workspaces; manage organization/member actions allowed by the PRD. No automatic workspace mutation, upload, comment, or approval grant. |
| Workspace Owner | Create/manage work in that workspace. Follow assignment-based workflow transitions; only an assigned Workspace Owner may use the self-review exception. |
| Assignee/reviewer | Exactly one assignee and, when required, one eligible assigned reviewer. Review eligibility is not assignment. |
| Membership changes | Organization suspension preserves independent workspace states; removal/departure ends descendant memberships atomically. Re-entry requires invitation acceptance. |
| Last owner | Count effective active owners, including organization access. Pending invitations do not count. Reject the whole cascade if any affected active scope loses its last owner. |
| Assignment hold | Removal, suspension, or lost eligibility holds status transitions without automatically freezing every card field. Replacement is limited to the affected invalid assignment. Vacation is not a replacement reason. |
| Return | Valid unreplaced assignments resume; replacements remain assigned. Recheck self-review eligibility for a former owner returning as an ordinary member. |
| Workspace bootstrap | Creation remains pending until the first owner accepts. The creator receives no implicit Workspace Owner role. |
| Review policy | Policy changes race with first-card creation under shared coordination. Preserve a durable first-use marker even after deletion of the first card. |
| Archive | Only when every retained card has a final Done/Cancelled outcome and no unresolved case. An outcome change is final when its window closed with a verified anchor, when it was resolved, or when it is itself a resolution change, which has no window. Archived boards permit reads, not content mutation. |

Authorization checks that determine a write must coordinate with membership changes until the write commits. A proposed simple baseline uses an organization access guard: ordinary protected writes take a shared guard, governance changes take an exclusive guard, then affected scopes are locked in deterministic order. This trades some concurrency for auditable cascades on small teams.

Every path must follow a documented lock order, including intake, case closure, archive, upload finalization, and worker cleanup. A candidate hierarchy is organization access → workspace lifecycle → board lifecycle → card admission gate → card/entity rows, sorting IDs within each level. Section 4.8.3 enumerates every path against this hierarchy.

Public payloads cannot choose a different tenant by supplying unrelated organization, workspace, board, or object IDs. Derive hierarchy from stored relationships and apply effective grants. A former workspace member may still have an independent active Organization Owner read grant; evaluate the complete policy.

### 4.3 Commands, operation receipts, and versions

Expose business commands such as start, submit, begin-review, request-revision, approve, cancel, claim-case, preview-resolution, confirm-resolution, request-deletion, finalize-upload, and move-within-column. A limited metadata edit operation handles title, description, due date, and priority under FR-15. Drag-and-drop and buttons invoke the same commands.

Proposed command envelope: operationId, target identity, expected entity version, typed payload, and the relevant observed context/change reference. Validate input at runtime and return stable application DTOs rather than exposing ORM records.

| Record | Purpose |
| --- | --- |
| Core card version | Detect changes affecting workflow, metadata, assignments, and attachment dependencies. It is not incremented merely because another comment was added. |
| Comment version | Detect incompatible edits/deletion of that particular author's comment, including two tabs of the same account. |
| Board revision | Detect changes to the board summary/shared ordering. It is not a replacement for entity versions and need not advance for detail-only changes. Every path that advances it holds the board row FOR UPDATE (Section 4.8.3). |
| Case revision | Invalidate previews when objections, handler authority, assignments, or relevant effects change. |
| Change ID | Identify the specific historical change, its evidence, deadline, dependencies and finality. A generic updatedAt is insufficient. |
| Operation receipt | Deduplicate a specific intent and report its durable processing/result state. |

Uniquely bind an operation ID to its actor and canonical command/payload identity. Reuse with a different payload is an error. A duplicate with the same payload returns the stored outcome, subject to current read authorization and deletion redaction; it does not re-run version checks as a new action.

Receipt lookup and unique registration must handle simultaneous duplicates. Durable intake may exist before business execution, but the final receipt outcome, accepted mutation, history, required notifications and required jobs commit together. Multiple processors cannot execute the same receipt concurrently; Section 4.8.4 achieves this by executing card commands in the transaction that registers the receipt.

Outcomes are APPLIED, REJECTED, DISPUTE_RECORDED, and NOT_APPLIED (a reconciliation tombstone). UNKNOWN is the client's lack of knowledge, not a proven database failure. A plain lookup that finds nothing is not proof that an in-flight operation cannot still commit; only the reconciliation fence in Section 4.8.4 is. Retrying the same intent preserves its operation ID. Section 4.8.4 defines a definitive not-applied fence for reconciliation and the receipt retention horizon.

Stale is not synonymous with contradictory:

- Revalidate independent changes against current invariants and dependency versions.
- Preserve an eligible genuinely contradictory proposal and create/join a case, even after the competing change committed.
- Reject a newly attempted forbidden action based on an already-observed outcome.
- Reject missing authority and file-cap violations as validation/authorization outcomes, not owner choices.

Implementing that distinction requires reconstructible read/change context, not trusting client-supplied before-values. A server-issued context reference bound to actor, target, and observed revision provides that proof; Section 4.8.2 defines it and the classification rules. No generic automatic merge or first-writer winner is authorized by this design.

### 4.4 Dispute intake, clocks, and finality

**Accepted receipt boundary:** first acquire the relevant coordination gate, then sample PostgreSQL clock_timestamp() once. Store that value as registeredAt and compare the same value with the target change's closesAt. Registration is timely only when registeredAt < closesAt, and is valid only if its transaction ultimately commits.

Arrival at a proxy/API, starting a database transaction, or clicking before the deadline does not count as registration. A transaction may sample a timely registration and commit after the boundary; the gate prevents closure/purge from overtaking that still-running transaction. A failed registration transaction grants no reserved time. A duplicate of a committed registration retains its original time.

Do not use now()/CURRENT_TIMESTAMP after a lock wait for this check: those represent transaction-start time. PostgreSQL distinguishes them from [clock_timestamp()](https://www.postgresql.org/docs/current/functions-datetime.html).

Before registration, validate the authenticated identity, required payload shape, scope, and relevant intake authority under the authorization contract. Registration acknowledges receipt for examination, not acceptance of the objection's substance. Subsequent processing must recheck the required current authority, as defined in Section 4.8.2.

Registration, case closure, and deletion authorization share coordination. A finalizer checks the boundary, effective outcome and unresolved cases while holding the gate, which also waits for any in-flight registration transaction, then records an irreversible cleanup authorization before releasing it. New intake cannot be inserted behind an already-committed closure/purge decision for the same final matter. Because an objection is registered, validated and joined to its case in one transaction (Section 4.8.4), there is no pending-validation state: the freeze starts when that transaction commits.

Owner closure similarly waits for in-flight registrations on the card gate, handles every accepted objection, and validates the preview dependencies. If closure commits first, a later objection cannot reopen the same final matter. A genuinely different eligible change has its own lifecycle.

**Window anchor:** the PRD starts seven-day windows at successful persistence. A timestamp sampled before COMMIT is not the commit instant. Section 4.8.1 defines a conservative anchor that is verified against PostgreSQL's recorded commit timestamp, so a window is never shorter than seven days after commit. Transaction-start time and the registration timestamp are never used as the anchor.

Use UTC instants internally. Seven days means exactly 168 elapsed hours, independent of workspace display timezone and daylight-saving transitions. Workspace-local deadline input must handle ambiguous/nonexistent local times explicitly; changing the timezone preserves existing instants.

### 4.5 Cases, evidence, and owner decisions

Enforce at most one active case per card with a database constraint. Claiming the handler slot is atomic; claim order assigns responsibility only. There is no timeout takeover of an active authorized handler. Voluntary transfer and departure/removal/deactivation release follow FR-37.

Ordinary card mutations are frozen during a case. Authorized comments remain available on active boards. Only the handler can repair an invalid assignment, under the same narrow replacement reasons; repair changes neither workflow stage nor case resolution.

An objection references its own challenged change, registration time, reason, requested outcome and immutable evidence references. New objections do not extend other deadlines. A preview includes the case revision and dependency revisions, permitted alternatives, and consequences for subsequent changes. Confirmation rechecks all of them in a short transaction; no database lock is held while a human reads or writes a reason.

Preserve the saved result, select an eligible competing proposal, or grant the requested correction. A competing proposal to request the card's deletion or to finalize an upload is not eligible, so only the saved result can be preserved: a resolution has no dispute window, so it cannot open a deletion request, whose window is the deletion window, and it cannot name the uploader of a new file. Require a nonblank decision reason and explicit confirmation of downstream effects. Address all objections consistently before closing; do not overturn another already-final matter. A decision is final for its resolved matter and starts no new appeal window.

Comments retain author-owned immutable versions and deletion markers. Independent additions both succeed without core-card conflicts. Contradictory edit/delete proposals on the same comment follow the genuine-conflict rules; owners have no general right to edit other authors' comments outside the bounded resolution mechanism. Manual disputes cannot target a comment. Evidence pins a retained version, not the latest rendered text.

### 4.6 Reads, ordering, and client state

Return a full authorized board-summary snapshot plus a revision captured from the same consistent database view. A proposed PostgreSQL read-only repeatable-read transaction provides coherence for multiple summary queries; keep it short. Load card detail separately and paginate comments, history and notifications. Avoid per-card N+1 queries; fetch related summaries in bounded batches.

Cursor pagination uses a stable pair such as createdAt and id, scoped to its card/recipient and filters. Validate every page's authorization. It avoids offset shifts when new items arrive but does not freeze the dataset. Comment edits preserve creation ordering. Proposed indexes follow real query shapes: card(boardId), comment(cardId, createdAt, id), notification(recipientId, createdAt, id). Validate plans and write/storage cost before adding further indexes.

Keep shared manual order distinct from personal sorting. A proposed dense order per column is adequate for tens of cards, with owner moves expressed using stable neighboring card IDs and an order revision. Resolve anchors in the complete authorized column, preserving hidden cards' relative order; reject or re-preview ambiguous filtered moves rather than guessing. Moving between stages is a workflow command, not a reorder permission. Under FR-39, a reorder is rejected if the moved card has an open case or a pending deletion, or if the board is archived. Compaction or shifting of other cards' positions keeps their relative order, so it is not a reorder of those cards and is allowed even when they are held. Placement, ties and outdated reorders follow Section 6.2 and D-17.

Personal sorting is High → Normal → Low, then deadline ascending with null deadlines last, and a stable ID tie-breaker proposed. It never writes shared order. Stage labels map to stable canonical meanings.

Separate authoritative fetched data, local drafts, and pending/unknown operation state. A refetch must not overwrite a draft or silently replace its expected version. Under D-23, when an invalidation affects a card with an open draft, the client marks the draft outdated and shows what changed. It disables submission until the user explicitly rebases the draft onto the refreshed state, which replaces the draft's `expectedVersion` and `contextRef`. After a rebase, the command is judged against the new context like any fresh action. Cache keys include user and scope; logout/account switches clear old state, cancel reads, close sockets and advance a frontend generation so late responses cannot populate the new account's UI. One exception outlives a logout or an account switch: when the outcome of a password save, or of the creation of an organization or a workspace, is not known, the user ID of that request stays in the memory of the page, so that the same person can still be told about it. It is never stored, sent or shown to another account, and it ends with the page. Cancellation of a browser request does not undo a committed mutation.

On lost/stale connectivity, retain previously loaded data only with a visible stale indicator and disable mutations. Reconnect authenticates, reauthorizes subscriptions, reconciles unknown operations, obtains current snapshots, and only then enables actions. Revision probes on reconnect/focus and bounded periodic checks repair missing invalidations of the changes that advance the board revision (Section 4.8.3); a lost `workspace` invalidation does not move the revision, so reconnect and focus fetch the board summary instead of trusting the comparison alone. The interval and timeout are validation items, not established performance settings.

Coalesce repeated invalidations and prevent an older HTTP response from replacing a newer revision. Acknowledge subscription establishment and reconcile a snapshot/revision afterwards so subscribe/snapshot races cannot leave the client permanently behind. Cache invalidation alone does not prove resynchronization complete.

### 4.7 Durable notifications and worker jobs

Create notifications for exactly the PRD FR-25 events and recipients, excluding the actor. Deduplicate by event and recipient. Persist read/unread state. Filter notification reads and old links through current card visibility; restored access may reveal a still-existing notification again. Permanent deletion removes related notifications.

Store typed jobs in PostgreSQL for transactional email, file cleanup and other required external effects. Claim bounded batches in short transactions, perform network calls outside transactions, and record completion afterward. A job must remain recoverable after a process crash. Retry transient failures with bounded backoff; surface exhausted attempts instead of silently dropping work.

Database commit plus job creation does not guarantee exactly-once external execution. Use stable job/provider keys where supported. A provider accepting email before the worker records success can cause a duplicate delivery; a retry must not issue a fresh invitation or extend its expiry. The worker re-derives the same link from the token row (D-21), so a retry sends an identical link. Check invitation/token validity before sending, and enforce it again when the link is used. Cancellation can race with delivery, so a delivered stale link must remain unusable.

Realtime notifications are signals after commit. A failure to publish does not change the durable command outcome. Redis is not the job store or durable notification store in this baseline.

### 4.8 Concurrency contracts

This section resolves design gates R-01, R-02, R-03 and R-07. Each contract has a verification entry in Section 9.2.

#### 4.8.1 Dispute window anchor (R-01)

The window must not be shorter than 168 hours after the change's commit. A value sampled inside the transaction always precedes COMMIT, so the anchor is established in two steps.

1. **Provisional anchor.** As the last statement before COMMIT, the change transaction samples `t_s = clock_timestamp()` and stores `persisted_at = t_s` and `dispute_closes_at = t_s + 168 hours + G`, where the commit grace `G` is 60 seconds (proposed). The row is marked `anchor_verified = false`.
2. **Verification.** PostgreSQL runs with `track_commit_timestamp = on`. A post-commit job, created in the same transaction, reads `pg_xact_commit_timestamp(xmin)` for the change row and sets `dispute_closes_at = max(dispute_closes_at, commit_ts + 168 hours)` and `anchor_verified = true`. The update can only extend the window.

Rules that make this safe:

- An objection registered while the anchor is unverified is compared with the provisional deadline, which is at least seven days away; it cannot be wrongly rejected as late.
- For a change that has a window, the finalizer, archive eligibility, deletion authorization and any "too late" rejection require `anchor_verified = true`. An unverified anchor is treated as still open. A resolution change has no window (FR-30) and needs no anchor.
- If the commit timestamp is unavailable (for example after a logical restore, where `xmin` values change), verification uses the backup's snapshot time as a safe upper bound on the commit instant: `dispute_closes_at = max(dispute_closes_at, snapshot_time + 168 hours)`.
- The only clock authority is the PostgreSQL host clock, synchronized by NTP (chrony). Application-server and browser clocks never decide timeliness. A backward clock step larger than `G` is an operational incident: monitoring alerts on clock offset above 1 second.

Consequence: windows can be up to `G` longer than seven days, never shorter. This is recorded as a PRD v1.1 clarification.

#### 4.8.2 Conflict classification (R-02)

**Observed context.** Every card-detail and board-summary read returns a `contextRef`: an HMAC-signed token containing actor ID, card ID, core card version, last change sequence, comment versions shown, and issue time. Commands that change a card carry `expectedVersion` and `contextRef`. The server rejects a token that is forged, belongs to another actor or card, or is older than the context lifetime of 15 minutes (proposed). Clients refresh context through invalidation and resynchronization, and a draft that received an update must be explicitly rebased (Section 4.6, D-23). A context older than this lifetime therefore cannot represent a view the actor had no chance to refresh, and a younger stale context arises only when the update had not yet reached the actor. The server enforces the lifetime; the rebase rule is a client obligation verified by V-11 (PRD FR-29, AC-52).

**Classification.** A command `C` based on version `b`, arriving when the card is at version `v`, is classified under the card gate in this order:

| Step | Condition | Outcome |
| --- | --- | --- |
| 1 | Actor lacks current authority for `C`, or `C` fails validation independent of intervening changes (blank summary, unsupported file, file cap, archived board). | `REJECTED` with reason. Never a conflict (FR-29). |
| 2 | `b = v`. | Normal execution: `APPLIED` or `REJECTED`. |
| 3 | `b < v`. Let `S` be the changes recorded after the context's last change sequence. `C` is valid on the current state and its write set is disjoint from every change in `S`. | Revalidate and `APPLIED` on the current state. |
| 4 | `C` overlaps a change `s` in `S` (same write-set element), or `C` was valid at `b` and is invalid now only because of `s`. `s` is disputable, its window is open at `registered_at`, and it is not final or resolved. | Register a `CONFLICT_PROPOSAL` objection targeting the earliest such `s`, create or join the card's case: `DISPUTE_RECORDED`. |
| 5 | As step 4, but `s` is final or already resolved, or not disputable (for example a reorder, D-17). | `REJECTED` (`STALE_FINAL` or `STALE_REFRESH`) with refreshed state. |

**Write sets.** Status (every workflow transition, cancellation and deletion request share this element), each metadata field (title, description, due time, priority), assignee, reviewer, each attachment ID, and the active-attachment set only through the cap check in step 1. Comments are not part of the card write set. Two different comments never conflict. Under D-22, each comment edit or deletion is recorded as a `COMMENT_EDITED` or `COMMENT_DELETED` card change with its own window. These changes do not advance the core card version. For a comment edit or delete, `b` and `v` are that comment's version, and `S` is limited to changes of that comment. Two edits, or an edit and a delete, of the same comment based on the same comment version conflict. The later one goes through step 4 against the saved comment change. It is always a `CONFLICT_PROPOSAL`, because a manual dispute can never target a comment change.

Examples: approve versus request-revision from two tabs of the reviewer is step 4 on status. Assignee submit versus owner title edit from the same base is step 4, because the submission locks metadata. Owner title edit versus an assignee attachment upload is step 3. A former reviewer's approval after being replaced is step 1.

**Matter identity.** The challenged change ID is the matter, including comment changes. A resolved matter is recorded as `RESOLVED` on that change, and any later objection targeting it is rejected in step 5, regardless of who submits it or how it is worded.

**Authority at intake and execution.** Card commands register and execute in one transaction (Section 4.8.4), so there is no gap. A manual objection requires the submitter to be the active assigned assignee or reviewer at registration. Once accepted, it stays in the case even if the submitter later loses access; the handler must still address it.

#### 4.8.3 Lock matrix (R-03)

All business transactions run at READ COMMITTED with explicit row locks taken top-down in the hierarchy of Section 4.2, sorted by ID within a level. Board-summary reads use a short REPEATABLE READ, READ ONLY transaction and take no locks.

| Path | Organization row | Workspace row | Board row | Card row | Then |
| --- | --- | --- | --- | --- | --- |
| Membership removal, deactivation, departure, reactivation, organization cascade | FOR UPDATE | FOR UPDATE, all affected | — | — | Membership rows; release affected dispute handlers |
| Invitation create, cancel, resend, accept | FOR UPDATE | FOR UPDATE if workspace-scoped | — | — | Invitation row |
| Organization metadata | FOR UPDATE | — | — | — | — |
| Workspace create | FOR SHARE | — (new row) | — | — | Workspace and status label rows (new) |
| Reviewer eligibility change | FOR SHARE | FOR UPDATE | — | — | Membership row |
| Review policy, timezone, labels, workspace metadata | FOR SHARE | FOR UPDATE | — | — | — |
| Board create, metadata, archive, restore | FOR SHARE | FOR SHARE | FOR UPDATE | Archive: all board cards FOR SHARE | — |
| Personal board preference | FOR SHARE | — | — | — | Preference row (the caller's own) |
| Card create | FOR SHARE | FOR UPDATE (first-card marker) | FOR UPDATE (position) | — | — |
| Workflow, metadata, assignment, cancel, deletion request | FOR SHARE | FOR SHARE | FOR UPDATE | FOR UPDATE | Receipt, change, notifications, jobs |
| Operation reconciliation | — | — | — | — | Receipt row: a `NOT_APPLIED` tombstone inserted, or the stored receipt read |
| Reorder | FOR SHARE | FOR SHARE | FOR UPDATE | FOR UPDATE, affected cards | — |
| Comment create | FOR SHARE | FOR SHARE | FOR SHARE | FOR SHARE | Comment row |
| Comment edit, delete | FOR SHARE | FOR SHARE | FOR SHARE | FOR UPDATE (assigns the change sequence) | Comment row FOR UPDATE |
| Upload finalization, attachment removal | FOR SHARE | FOR SHARE | FOR SHARE | FOR UPDATE | Attachment count |
| Objection registration, case closure | FOR SHARE | FOR SHARE | FOR UPDATE | FOR UPDATE | Case row |
| Claim, transfer, handler release | FOR SHARE | FOR SHARE | FOR SHARE | FOR UPDATE | Case row |
| Finalizer, anchor verification | — | — | FOR UPDATE | FOR UPDATE | Change rows |
| Retained-file cleanup | — | — | — | FOR SHARE | Attachment row FOR UPDATE |
| Purge authorization and final purge | FOR SHARE | FOR SHARE | FOR UPDATE | FOR UPDATE | Cascade delete |

**Board revision.** `Board.boardRevision` advances on every summary-visible change: card creation and purge, status and position, title, assignee, reviewer, priority, due time, revision indicator, open case, pending deletion, and outcome finality. Any transaction that advances it holds the board row FOR UPDATE in its lock chain, as in the table. Upgrading a FOR SHARE board lock later in the same transaction is forbidden, because two concurrent upgrades deadlock. Summary-visible card writes on one board are therefore serialized; at tens of cards and 15 users this is expected to be negligible, and V-13 measures it. Comments, attachments, and handler claims are not summary-visible and keep the board in shared mode. Governance and workspace settings do not advance board revisions: an assignment hold is derived from memberships, and the status labels, the review policy and the board name are read with the summary. Their post-commit `workspace` invalidation (and, for a board rename, a `board` invalidation with the revision unchanged) therefore invalidates the board summary and the card detail of that workspace, so a board or card client also subscribes to its workspace and refetches on it. The revision guards only the card-level changes listed above; anchor verification that moves an outcome's final time or a pending deletion's earliest deletion time, and a registration that joins a case and moves an outcome under case, are such changes.

Governance changes take the organization row exclusively, so they wait for in-flight protected writes in that organization to commit and block new ones briefly. This serializes membership changes against every card write in the organization; for teams of 4–15 people the contention is expected to be negligible, and V-01 measures it.

Only comment creation and retained-file cleanup take the card row in shared mode. New comments on one card therefore do not serialize each other, but they still wait for a purge authorization or a case closure. Comment edits and deletions lock the card row exclusively, because they record a card change with a sequence number (D-22). Workers take the same chain as commands; no path acquires a higher level after a lower one. A deadlock abort therefore indicates a bug, and it is logged as an error before the bounded retry.

**Jobs.** Workers claim with `FOR UPDATE SKIP LOCKED`, increment `lease_generation`, and commit. Completion and every effect-recording update include `WHERE lease_generation = <claimed>`, so a stalled worker whose lease was reclaimed cannot record results.

**Realtime revocation.** Invalidations contain only opaque scope IDs and revision numbers, never card data. A governance transaction publishes a revocation event after commit; every API process removes the affected sockets from their rooms. In addition, each process reauthorizes every socket's subscriptions every 30 seconds (proposed). The accepted residual risk is that a revoked user may receive ID-and-revision invalidations for up to 30 seconds; any fetch they trigger is rejected by current authorization.

#### 4.8.4 Operation receipts (R-07)

**Single-transaction execution.** A card command inserts its receipt and executes the business logic in one transaction. A concurrent duplicate blocks on the receipt's unique index until the first transaction ends, then returns the stored outcome. There is no separate processing state for commands and therefore no executor lease; leases apply only to jobs.

**Definitive reconciliation.** After a lost response, the client calls `reconcile(operationId)`. If no receipt exists, the server inserts a `NOT_APPLIED` tombstone for that ID. The insert waits for any in-flight transaction holding the same ID: if that transaction commits, reconciliation returns its outcome; if it aborted or never arrived, the tombstone commits and the original operation can never commit later. The client then refreshes state and, if the user still wants the action, submits it with a new operation ID.

**Horizon.** Operation IDs are UUIDv7. The server rejects an operation whose embedded time is more than 24 hours in the past or 10 minutes in the future relative to server time (`OPERATION_EXPIRED`); clients correct their clock offset from the server's `Date` header. Receipts are deleted after seven days, well beyond the 24-hour horizon, so an expired ID can never execute again.

**Redaction.** Receipts store only IDs, versions and outcome codes, and for a refusal about one request field that field's path (`body.<name>`), never its value. Permanent card deletion deletes receipts whose target is the card or one of its children.

## 5. Data Flow

### 5.1 Workflow command and review outcome

Example: an assignee submits work in a review-enabled workspace.

```mermaid
sequenceDiagram
    participant U as Browser
    participant A as NestJS
    participant D as PostgreSQL
    participant R as Authorized peer
    U->>A: Submit work with operationId and observed version
    A->>D: Begin transaction, take lock chain, insert receipt
    alt Receipt already exists
        D-->>A: Stored outcome
    else New operation
        A->>D: Check authority, workflow and classify against context
        A->>D: Save outcome with changes, history, notifications and jobs
        D-->>A: Commit
    end
    A-->>U: Stored operation outcome
    A-->>R: Best-effort authorized invalidation after commit
    R->>A: Fetch current authorized state
```

Receipt insertion and business execution share one transaction (Section 4.8.4), so a receipt can never be executed twice in parallel. A stored receipt lookup does not bypass current authorization or expose purged data.

Require a nonblank work summary for initial submission, resubmission, and direct completion when review is disabled. Record summary and transition together. A revision requires a nonblank reason, returns to In Progress, and sets a revision-needed indicator. Resubmission clears the indicator without removing earlier summaries or reasons.

| Command | Required transition |
| --- | --- |
| Assignee starts | To Do → In Progress |
| Assignee completes, review disabled | In Progress → Done |
| Assignee submits, review enabled | In Progress → Awaiting Review |
| Assigned reviewer begins | Awaiting Review → In Review |
| Assigned reviewer requests revision | In Review → In Progress |
| Assigned reviewer approves | In Review → Done |

Ordinary owner actions do not skip this graph. Reviewer replacement during In Review preserves stage and prior notes. Cancellation is a separate owner command requiring a reason.

On approval, record the effective completion instant and change-specific finality metadata. Done is initially a recorded outcome, not immediately final. An upheld approval keeps its original completion instant; overturned approval followed by later completion uses the later instant. Compare that effective completion instant with the task deadline, including the review period, without automatically extending the deadline.

Two valid proposals from the same earlier context, such as approve versus request-revision from two reviewer tabs, may establish a genuine conflict. Register the eligible contradiction, preserve both proposals, freeze ordinary card changes and route to the handler flow in Section 4.5. An obsolete or unauthorized request is not automatically a conflict.

If the response is lost after commit, the browser reconciles the same operation ID. If the transaction is known to have rolled back due to a deadlock, a bounded retry rechecks all business conditions. Do not retry an uncertain COMMIT as a new operation. PostgreSQL's [deadlock handling](https://www.postgresql.org/docs/current/explicit-locking.html) aborts a transaction; it does not resolve business contradictions.

### 5.2 Attachment lifecycle and permanent card deletion

**Upload proposal:** issue an actor/card-scoped upload attempt, stream to a unique temporary object, validate size and supported format, then finalize in a database transaction. Whether byte transfer uses the backend or a narrowly scoped temporary upload URL remains an implementation choice; neither path directly activates an attachment.

At finalization, recheck current upload authority, card stage, board lifecycle, pending deletion/dispute holds and available active slots under card coordination. Register attachment metadata and the relevant change only after storage success is verified. Two simultaneous attempts cannot both occupy the fifth slot. Failed finalization leaves an invisible temporary object for retry or orphan cleanup.

FR-22 permits PDF, DOCX, TXT, XLSX, CSV, PPTX, JPG/JPEG, PNG and WEBP. The exact limit is 10,000,000 bytes per file (D-16). Validate actual size and format consistency rather than trusting the filename or browser MIME header. Keep object keys immutable and unrelated to untrusted filenames; protect downloads from execution as application content. The active limit is five, not five across all retained versions.

Removing an attachment releases its active slot but retains content for the required window and any timely dispute hold, under the rule in Section 5.4.3. Current card readers can obtain retained files through history. Metadata retention alone is not sufficient evidence retention.

**Download proposal:** browser → authorized API endpoint → streamed private S3 object. Each request, including range/retry requests, checks current read access. Do not redirect to an ordinary reusable presigned download URL when that would bypass subsequent membership revocation. Such URLs grant time-limited access to their holders ([S3 presigned URL behavior](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html)). Under D-13, an already-authorized stream may finish; previously delivered bytes cannot be recalled.

Permanent deletion begins only for an active-board card still in To Do that has never entered In Progress and has no unresolved case. Require owner confirmation describing the waiting period and loss of contents. Persist the pending request and earliest eligible deletion boundary; show it to authorized readers.

While pending, hold status, metadata, assignment and attachment changes. Authorized comments and eligible objections remain available. New comments do not reset the deadline. An early owner decision upholding deletion cannot shorten the full window.

```mermaid
flowchart TD
    Pending["Pending deletion: data remains readable"] --> Check["Check deadline, decisions and timely intake under coordination"]
    Check -->|Unresolved or pending intake| Hold["Wait; preserve evidence"]
    Hold --> Check
    Check -->|Deletion rejected| Retain["Cancel pending deletion"]
    Check -->|Eligible| Job["Persist irreversible cleanup authorization and job"]
    Job --> Journal["Persist independent deletion intent"]
    Journal --> Files["Purge relevant live file copies"]
    Files --> Data["Purge card contents and finalize minimal deletion record"]
    Data --> Complete["Report permanent deletion complete"]
```

Once irreversible cleanup is authorized, a durable gate prevents new card mutations, comments, upload finalizations or objections from being admitted behind the purge. Do not report permanent completion at that transition. The UI must distinguish pending, cleanup in progress and completed states without exposing partially deleted content.

The proposed deletion journal carries only the identifiers and operational information needed to enforce deletion during recovery, never titles, comment bodies or evidence contents. Write an independently durable deletion intent before destructive effects. Intent time and actual completion time are different; do not label an uncompleted intent as a completed deletion. The final product record contains only card ID, deleting actor and deletion time, scoped for owner visibility.

A timed-out storage operation has an uncertain outcome: verify/retry using stable keys. Purge every required object copy, including old versions if storage versioning is enabled. Do not mark success after only placing an object delete marker. Remove content-bearing operation payloads, notification payloads and completed cleanup manifests as part of the purge; operational records must not become a second card archive.

Preserve work items until deletion is confirmed. A crash between object removal and database cleanup must resume from durable progress. A crash after journal intent but before cleanup must cause recovery to finish the authorized deletion before public access. Section 5.4 defines the journal, fencing and minimal-record protocol.

### 5.3 Backup and restoration

Accepted targets are one backup every eight hours, RPO at most 12 hours, and RTO at most four hours from disruption. A backup counts as available only after its database snapshot is created and successfully stored; its age is measured from the snapshot's data time, not upload completion.

The proposed baseline is a compressed PostgreSQL logical dump stored under a unique private S3 key. Keep required role/provisioning information, compatible application image identifiers and restoration instructions separately controlled. PostgreSQL documents that [pg_dump creates an internally consistent snapshot](https://www.postgresql.org/docs/current/backup-dump.html); it does not automatically back up S3 files or cluster-wide roles.

Retention is seven days (D-12), with lifecycle treatment for every retained copy/version. It is not the dispute period and does not cap unresolved evidence retention in live storage. Enforce the accepted backup exception: no product browsing of backups and no revival of deleted data.

Recovery procedure:

1. Detect and timestamp disruption. Diagnose whether data remains intact; a failed application process does not automatically justify restoring an older database.
2. Enter maintenance, isolate the failed environment and stop external-effect workers. Restore into a separate controlled database where possible.
3. Recover the matching application/configuration and a verified database backup.
4. Verify attachment availability against the restored references. A database dump plus today's S3 bucket is not automatically a consistent recovery point.
5. Reconcile every relevant independent deletion intent and completion record, completing deletion before exposing restored data.
6. Reconcile security-sensitive changes and pending external effects. Old membership grants, credentials, invitations and email jobs can otherwise reappear after restore; a new session cookie alone does not solve that problem.
7. Validate permitted login, board reads, file access, workflow commands, notifications and deletion suppression. Only then reopen access and resume workers.

If the independent deletion journal is unavailable or incomplete, remain in maintenance. Section 5.4 defines backup/S3 consistency checks and post-restore security and external-effect reconciliation.

Monitor backup failures immediately and retry. A proposed warning at snapshot age ten hours leaves time before the 12-hour target; missing monitoring reports must also alert. Scheduling and alerts do not themselves guarantee RPO. Repeat restoration drills before public demo and after material recovery/deployment changes.

### 5.4 Deletion journal and restore reconciliation (R-04, R-05)

This section resolves design gates R-04 and R-05.

#### 5.4.1 Storage layout

| Prefix / store | Content | Access |
| --- | --- | --- |
| `attachments/cards/{cardId}/…` | Active and retained attachment objects. | Application role: read, write, delete. |
| `uploads/cards/{cardId}/{attemptId}` | Temporary upload objects. | Application role: write via bounded presigned PUT or backend stream; delete by cleanup. |
| `deletion-journal/{cardId}/intent`, `…/complete` | Deletion journal entries: card ID, workspace ID, requesting user ID, authorization time, job ID; completion time. No titles or contents. | Worker: write, and read of an intent entry's head for the daily check; no list, no delete. Recovery role: read. S3 Object Lock in governance mode for 30 days (proposed). |
| `security-journal/{yyyy-mm-dd}/{eventId}` | Security events (Section 5.4.4). No secrets or hashes. | API and worker: write-only. Recovery role: read. |
| `backups/…` | Database dumps (D-12). | Backup role: write-only. Recovery role: read. |

Grouping every object of a card under a card prefix lets the purge verify emptiness by listing one prefix. Bucket versioning stays disabled for attachments (proposed), so a delete removes the only copy. The purge deletes the keys that a listing of the prefix returns and verifies by listing both objects and versions; if versioning is ever enabled, step 4 must first be changed to delete every version and delete marker, because until then a purge on a versioned bucket never reports completion (the verification stays non-empty).

#### 5.4.2 Purge protocol

Each step is idempotent, and every run of the `PURGE_CARD` job executes steps 2 to 6 and reads where it stands from durable state (the intent entry, the upload attempts, the listings, the card or its deletion record, the completion entry), so a crash resumes at the first unfinished step. No progress is stored on the job. A job that ends dead is enqueued again by the maintenance tick for a card whose purge is authorized, or whose deletion record exists, so a purge that failed for a long time still finishes.

1. **Authorize (database).** Under the card gate, verify eligibility (FR-33, Section 4.4) and set `purge_authorized_at`. From this commit onward, every admitting command for the card is rejected: workflow, metadata, comments, objections and upload finalization.
2. **Journal intent (S3).** Write `deletion-journal/{cardId}/intent`. The job does not continue until the write is confirmed; an uncertain write is retried with the same key. *No data is destroyed before this entry exists.*
3. **Drain uploads.** Wait until the later of the purge authorization and the latest `expires_at` of any upload attempt of the card (at most 15 minutes, Section 6.2) has passed by a margin of 360 seconds. Upload bytes pass through the API, so a request that was in flight when its attempt expired, or when the purge was authorized, can still store its temporary object for as long as a request may run (about 5 minutes). After the margin no temporary object can be created.
4. **Delete objects.** Delete everything under `attachments/cards/{cardId}/` and `uploads/cards/{cardId}/`, then list both prefixes and require them to be empty. A non-empty listing repeats the step.
5. **Purge database (one transaction).** Delete receipts, jobs (except this one) and notifications that reference the card, delete the card row (cascading to all card-owned tables), and insert the `card_deletion_records` row with the actual completion time. The transaction first locks the job's own row and commits only if the job is still running under the lease generation this run claimed, so a run whose lease was claimed again commits nothing. The runner marks the job done after step 6.
6. **Journal completion (S3).** Write `deletion-journal/{cardId}/complete`.

Only after step 5 commits does the UI report permanent deletion as complete. Before that it shows "cleanup in progress" without exposing partially deleted content.

**Completeness guarantee.** Every destroyed card has an intent entry, because step 2 precedes steps 4–5. A restored database is therefore safe once every journaled card is purged again. A daily reconciliation job checks that every `card_deletion_records` row within the journal's retention still has its intent entry, and alerts otherwise.

**Loss within RPO.** If a restore uses a backup taken before step 1 committed, and no intent exists, nothing was destroyed; the card reappears in its pre-authorization state, like any other write lost within the RPO. Its data was never deleted, so D-08 is not violated. The owner must request deletion again.

**Journal retention.** Journal entries are kept for 30 days, longer than the seven-day backup retention (D-12). No backup older than an entry's expiry can contain the card.

#### 5.4.3 Retained-file cleanup

A removed attachment (FR-22) may be purged only when both of the following hold:

1. Its removal change is `FINAL` (window elapsed with a verified anchor, Section 4.8.1) or `RESOLVED`, or is a `RESOLUTION_APPLIED` change, which has no window and cannot be disputed (FR-30). Retention is therefore never shorter than the removal change's own dispute window, grace included. A fixed "removal time + 7 days" would be shorter.
2. The card has no open case. This is deliberately conservative: an open case may target the removal change, cite the file, or carry a proposal involving it, and any of these must retain the file until resolution. Unresolved cases extend retention, as the PRD accepts.

When a removal change becomes `FINAL` or `RESOLVED`, the finalizer enqueues `CLEAN_RETAINED_FILE`. Case closure does the same for every removed file on its card. The job rechecks both conditions under the card lock in shared mode, which excludes concurrent objection registration. It sets `state = 'PURGED'` in that transaction, so history stops offering the file, then deletes the object idempotently and records `purgedAt`. If a decision restores the file, it becomes `ACTIVE` again and is not purged.

This cleanup is not journaled, because the card still exists and the database records the purge. After a restore, a `REMOVED` attachment whose object is missing is marked `PURGED` during verification; an active attachment can never be missing, because only the journaled card purge deletes active objects.

#### 5.4.4 Security reconciliation after restore

A database backup can revive revoked access. Recovery reconciles security state in the fail-closed direction: revocations are reapplied, grants made after the snapshot are lost.

The security journal records, after commit and outside the transaction, each event that removes or changes access: membership end or deactivation, reviewer eligibility revocation, password change or reset, Google link, and session revocation. Each entry holds IDs and times only. Because it is written after commit, an entry can be missing if the process crashes in between; the unconditional steps below cover that gap.

Recovery steps, extending Section 5.3 steps 5–6:

1. **Unconditional invalidation.** Revoke every session, invalidate every pending invitation and every unconsumed auth token, and cancel every pending `SEND_EMAIL` job. Users sign in again; owners resend invitations. This removes the risk of revived tokens and duplicate emails without needing a complete journal.
2. **Replay revocations.** For each security-journal entry after the backup snapshot time minus one hour, reapply the revocation to the restored state: end or deactivate the membership, revoke eligibility, release affected dispute handlers. Grants in the journal are never replayed. If a replay would leave an organization or workspace without an active owner, because the replacement owner's acceptance was lost, recovery stops and the operator restores that ownership before reopening, from the database as it stood before the restore and the incident record (the journal holds no membership grant, so it cannot name the replacement owner).
3. **Password changes.** For each user with a password change after the snapshot, mark the password credential as requiring reset, so the old password cannot be used.
4. **Card deletions.** Rerun steps 4–6 of Section 5.4.2 for every journaled card that still exists.
5. **Attachment verification.** Compare attachment rows with object listings: mark missing retained objects `PURGED` (Section 5.4.3); delete orphan objects without a row after 24 hours.
6. **Operation receipts.** Receipts after the snapshot are lost. Clients reconnect after the forced sign-in and discard pending operations; there is no automatic replay (Section 4.8.4).
7. **Windows.** Verify every unverified dispute anchor with the snapshot-time rule in Section 4.8.1.

If the deletion or security journal cannot be listed, the environment stays in maintenance. The accepted consequence of the fail-closed approach is that users must sign in again, and changes and invitations made after the snapshot must be repeated.

## 6. Technology Choices & Trade-offs

These selections are part of the accepted baseline (Section 1.2); Prisma remains a candidate under D-11. Pin compatible versions during implementation planning; a documentation version is not a dependency pin.

| Choice | Reason | Cost or limitation |
| --- | --- | --- |
| NestJS modular monolith | Shared domain rules and transaction boundaries fit the coupled membership/card/dispute invariants. | Requires enforced module ownership; a monolith can still become tightly coupled. |
| Next.js presentation + TanStack Query | Supports the planned web UI and managed read caching/refetching. | Draft preservation, operation reconciliation and account isolation remain application responsibilities. |
| PostgreSQL | Transactions, conditional updates, relational constraints and shared coordination match the invariants. | The single database is a bottleneck and failure domain; tuning must follow measurements. |
| Prisma candidate | Typed access and migrations can reduce routine persistence work. | ORM convenience does not prove concurrency. Required partial indexes, locks and SQL may need explicit migrations/raw SQL. |
| Socket.IO | Reconnection and browser transport support fit the collaboration interface. | Reconnection is not resynchronization; fallback transports add routing considerations. |
| Redis Pub/Sub in the two-process experiment | Demonstrates cross-process invalidation required by the learning objective. | Adds a dependency and lossy delivery; no durable job or authoritative permission cache is implied. |
| PostgreSQL-backed typed jobs | Keep required work atomic with changes without adding a broker initially. | Requires sound claiming, fencing, retry and monitoring; external exactly-once delivery is not guaranteed. |
| EC2 + EBS + Docker Compose | Direct learning of host operation, IAM and VPC with a small topology. | One host fails as a unit; PostgreSQL operation and restoration are our responsibility; affordability remains open. |
| Private S3 | Separates file/backup persistence from the EC2 lifecycle. | External I/O is not part of a database transaction; retention, permissions and deletion require coordination. |
| No backend board cache initially | Current assumed board size supports measuring direct database reads first. | Database receives reads; introduce caching only with a measured need and invalidation contract. |
| Limited maintenance during risky deployment | Keeps initial deployment understandable on one small host. | Always-on operation still includes planned interruptions; zero downtime is not promised. |

Use database constraints for identity uniqueness, one membership identity per scope, single active case, operation identity and structural relationships. Last-owner preservation, five active attachments and cross-scope authority require coordinated transactions in addition to constraints. A foreign key alone does not prove tenant authorization.

### 6.1 Deployment and compatibility

Build and validate images before deploying them; identify releases immutably rather than relying on a mutable latest tag. Use one controlled migration executor. Test migrations on representative data and preserve a compatible previous application release.

For changes that would break old code, use expand → migrate → contract: retain old structures while compatible application versions and backfills coexist, then remove them only after the rollback window. Synchronize writes during the transition; a copied old value can become stale if old code still writes it. Prisma describes the [expand-and-contract approach](https://www.prisma.io/docs/guides/database/data-migration).

Frontend tabs may outlive backend deployments. Prefer additive contracts. If a client is no longer supported, explain the required update, stop incompatible new commands, preserve drafts long enough for the user to save/copy them, and reconcile unknown operations before refresh. Entity versions and client/API compatibility versions are separate concepts.

On shutdown, stop admitting new work and claiming jobs, drain in-flight work within a configured limit, close realtime connections and then close database pools. Forced termination still needs safe recovery. NestJS [shutdown hooks](https://docs.nestjs.com/fundamentals/lifecycle-events) must be enabled and implemented; Docker's [stop timeout](https://docs.docker.com/reference/cli/docker/container/stop/) bounds the grace period. Persistent database volumes must survive routine application redeployment.

Rollback means restoring a compatible application release, not routinely restoring yesterday's database and discarding user changes. API, worker, job payload formats and frontend compatibility all belong in the deployment check.

### 6.2 Configured values (R-08)

Values marked **Accepted** come from Section 1.2; values marked **Proposed** were engineering defaults and are accepted with v1.0. They live in versioned configuration, not scattered constants, and changing one later is a documented design change.

| Area | Value | Status |
| --- | --- | --- |
| Attachment size | 1–10,000,000 bytes per file; five active files per card. | Accepted (D-16) |
| Text limits (Unicode code points) | Card title 200; description 10,000; work summary, revision reason, cancellation reason, dispute reason, expected outcome and decision reason 5,000 each; comment 5,000; organization/workspace/board name 100; their descriptions 1,000; user name 100; status display label 40. Limits apply after trimming; nonblank checks use trimmed text. | Proposed |
| Sessions | Idle expiry 7 days; absolute expiry 30 days; identifier rotated on sign-in and on linking Google. Password change or reset revokes all of the user's other sessions. | Proposed |
| Tokens | Email verification 24 hours; password reset 1 hour; Google-link flow state 10 minutes; invitation 7 days (FR-02). All single-use and stored as verifiers. | Proposed (invitation: PRD) |
| Emailed token derivation | `token = base64url(HMAC-SHA256(K[v], purpose ‖ rowId))`; verifier `SHA-256(token)`. The key version `v` is stored on the row. `K` lives in the deployment secret source, is available only to API and worker, and never appears in job payloads or logs. Rotation adds a new version; old versions are kept until their tokens expire. | Accepted (D-21) |
| Upload attempt | 15 minutes, including presigned PUT URL expiry. | Proposed |
| Observed context (`contextRef`) | 15 minutes. | Proposed |
| Operation IDs | Accepted up to 24 hours old or 10 minutes in the future; receipts kept 7 days. | Proposed |
| Window anchor grace `G` | 60 seconds. | Proposed |
| Realtime reauthorization | Every 30 seconds per socket. | Proposed |
| Workspace timezone | Default from the creating browser's IANA timezone, UTC fallback. | Accepted (D-18) |
| Deadline input in local time | A nonexistent local time (DST gap) is rejected with the nearest valid times offered. An ambiguous local time (DST overlap) requires the user to choose between the two offsets. Stored as a UTC instant. | Proposed |
| Duplicate invitation | Return the existing pending invitation; resend is explicit. | Accepted (D-19) |
| New card placement | End of the `To Do` column (`max(position) + 1`). | Proposed |
| Status transition placement | End of the target column; the source column is compacted in the same transaction. | Proposed |
| Reorder | Payload: card ID, target neighbor IDs from the complete column, and `board_revision`. Neighbors are resolved in the full authorized column, so cards hidden by filters keep their relative order. A revision mismatch or missing neighbor is rejected with refreshed state; never disputable. A moved card with an open case or pending deletion, or on an archived board, is rejected (FR-39). | Accepted (D-17) + proposed payload |
| Retained attachment | Until its removal change is `FINAL`, `RESOLVED` or a `RESOLUTION_APPLIED` change (FR-30), and the card has no open case (Section 5.4.3). | Accepted (v1.1) |
| Personal sort | Priority High → Normal → Low, due time ascending with no due time last, then card creation time, then card ID. | Proposed tie-breakers |
| Deletion journal retention | 30 days; Object Lock governance mode. | Proposed |
| Backup retention | 7 days. | Accepted (D-12) |

## 7. Scaling & Cost Considerations

### 7.1 Capacity and measurements

An EC2 t4g.small in Singapore was discussed as an initial candidate, not selected capacity. Verify image/native dependency compatibility with its ARM architecture. Do not assume 2 GiB is sufficient for Next.js, API, PostgreSQL, worker and operational processes together.

Limit database pools per process and count all consumers, including worker, backup, migrations and administrative access. For illustration only, two API pools of five and one worker pool of three consume up to 13 application connections before maintenance consumers. Reserve operational headroom. More processes do not automatically improve throughput when database queries, locks or host memory are the bottleneck.

Measure pool wait, query duration, lock waits, HTTP latency, live-render latency, CPU, memory, disk usage and worker backlog. PostgreSQL notes that increasing [max_connections increases resource allocation](https://www.postgresql.org/docs/current/runtime-config-connection.html). Inspect representative SELECT plans with EXPLAIN ANALYZE; an intentional sequential scan on a small table is not inherently a failure.

Apply rate limits per account and route where authenticated, with suitable IP-based controls for unauthenticated traffic. Configure only trusted proxy paths for client-IP forwarding. Add separate active-transfer and global-work limits: requests per minute do not bound simultaneous downloads. WebSocket connections/messages require their own limits. Values are to be measured, not invented capacity guarantees.

For a single API process, in-memory rate counters may be an initial approximation; they reset on restart and are not shared across replicas. The multi-process experiment must explicitly handle or document that limitation. Overload must not convert an uncertain operation into a new untracked retry.

### 7.2 Cost and credit boundary

The user reports USD 100 credit and a console free-access end date of **2027-03-10**. Account plan, remaining balance and service eligibility have not been inspected. The credit is a total allowance, not a monthly grant. AWS states that its Free Plan ends when credits are exhausted or after its duration, whichever is earlier; do not assume other promotional trials stack with this plan ([AWS plan terms](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html)).

The discussion's 2026-09-22 price lookup produced the following **partial normal-price estimate**, using 730 hours/month and a deliberately rounded planning exchange rate of IDR 18,000/USD:

| Component | Assumption | Monthly USD |
| --- | --- | ---: |
| EC2 Linux t4g.small, Singapore | USD 0.0212/hour | 15.476 |
| One public IPv4 | USD 0.005/hour | 3.650 |
| Partial subtotal | Excludes the components below | 19.126 |

The subtotal is approximately **IDR 344,268**, already above the IDR 300,000 constraint. Sources: [AWS EC2 regional price feed](https://b0.p.awsstatic.com/pricing/2.0/meteredUnitMaps/ec2/USD/current/ec2-ondemand-without-sec-sel/Asia%20Pacific%20%28Singapore%29/Linux/index.json), [AWS IPv4 pricing](https://aws.amazon.com/vpc/pricing/). Refresh prices and currency assumptions before selecting a deployment.

The complete estimate must additionally include EBS, attachment/retained-file volume, backup volume, S3 requests and transfer, any surplus burstable CPU charges, monitoring/log retention, image storage, email, DNS/domain, taxes and applicable free allowances. These are not all assumed to have nonzero cost; they must be accounted for explicitly.

Lightsail Linux with public IPv4 offers a USD 12/month 2 GB bundle including disk and transfer allowances, approximately IDR 216,000 at the same assumed exchange rate ([Lightsail pricing](https://aws.amazon.com/lightsail/pricing/)). It is an alternative for evaluation, not an approved switch or a complete cost estimate. Revisit networking, runtime credentials, service availability and capacity before adopting it.

Keep the current budget constraint and always-on choice. Under D-14, EC2 + EBS runs only while credits last; this keeps the IAM role, VPC and EBS learning path without committing to post-credit EC2 spending.

**Migration trigger:** begin the Lightsail migration when the remaining credit falls below USD 20 or on 2027-02-10, whichever is earlier, so the move completes before 2027-03-10. The migration reuses the same container images and the Section 5.3 restore procedure, which doubles as a recovery drill (V-14). Known consequences:

- Lightsail instances do not use EC2 instance profiles. S3 access then needs a dedicated IAM user whose access keys live in the deployment secret source, with rotation, least-privilege prefix policies (Section 8.2), and removal of the EC2 role.
- Lightsail's bundle includes disk and a transfer allowance; S3, backups, email and DNS remain separate costs.
- Capacity is unchanged at 2 GB RAM; V-13 results from EC2 apply only if the measured bottleneck is not CPU burst behavior, which differs between the two.

Set spending/credit notifications and review actual consumption; notifications are not a hard spending cap. No infrastructure has been created by this design work.

### 7.3 When to change the topology

First optimize observed query shapes and bounded work, then reconsider host size or component placement. Add multiple hosts only for measured throughput or a separately agreed availability objective. A managed database is a possible response to operational/recovery needs, with a new cost estimate.

Backend caching requires a measured read bottleneck and a correct freshness/authorization strategy. Redis Pub/Sub use alone does not justify caching snapshots or permissions. Queues, microservices and orchestration platforms are not default additions to the MVP.

### 7.4 Operational detection

Monitoring must remain able to report when the application host is down. Cover EC2/EBS health, external HTTPS availability, database readiness, memory/disk pressure, backup age, missing backup reports and oldest pending jobs. A healthy process alone does not prove the application can serve a board.

CloudWatch alarms and an appropriate notification channel are candidates; their costs belong in the full estimate required by Section 7.2. Validate actual alarm delivery and response, not just dashboard state. The four-hour recovery target includes detection and human availability; a solo operator without demonstrated coverage cannot claim a 24-hour operational guarantee.

Structured logs contain request/operation IDs, outcome codes and timing sufficient to investigate failures. Avoid credentials, tokens, raw file contents, comment bodies and card contents. Control retention of logs and job errors so permanent deletion is not undermined by a separate content archive.

## 8. Security Considerations

### 8.1 Identity, sessions, and invitations

Use opaque server-side sessions backed by PostgreSQL so either API process can validate the same session. Store a verifier rather than the raw session secret. Use Secure, HttpOnly cookies with a SameSite policy appropriate to the chosen same-origin deployment and Google callback flow. Rotate session identifiers after authentication and apply explicit expiry/revocation rules. Protect state-changing requests against CSRF and restrict accepted origins, including Socket.IO handshakes. These controls follow the relevant principles in [OWASP session guidance](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html); exact lifetimes are in Section 6.2.

Membership remains database state separate from the session. A still-valid login does not preserve removed workspace authority. Account switching must also invalidate old frontend responses and sockets as described in Section 4.6. Authenticated server-rendered pages and API responses must not enter shared public caches.

Use a reviewed password-hashing implementation; Argon2id is a candidate, with parameters benchmarked against host capacity and current [OWASP password guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html). Verification/recovery tokens are purpose-bound, expiring, single-use and stored as verifiers. Password change or reset revokes all of the user's other sessions (Section 6.2).

Verify Google tokens server-side, including signature, issuer, audience and expiry, using the selected provider library. Map the verified provider subject to a stable internal user ID. Unique provider/subject binding prevents concurrent linking to two accounts. Follow [Google token verification guidance](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token), including its distinction between authoritative Google-hosted email and third-party email ownership; invitation acceptance still requires proof of the matching email.

Explicit linking requires access to the existing account and a verified Google authentication attempt bound to that linking flow. Matching email never automatically merges identities. Google-first users may add a password without creating another account. Account email changes, unlinking, merging separate accounts and owner demotion remain excluded.

Invitation acceptance locks and validates the invitation plus affected membership/ownership scopes, verifies the current inviter authority and matching recipient email, then grants the role and consumes the invitation atomically. Cancellation/resend and acceptance use the same coordination. A used invitation never restores a subsequently removed membership. Resend creates a new token and seven-day expiry and invalidates the previous one.

Under D-20, when the recipient already holds a current episode in the target scope, acceptance works as follows:

- An `ACTIVE` MEMBER accepting an OWNER invitation is promoted in place, and a promotion event records the invitation.
- A `DEACTIVATED` recipient is rejected until reactivated.
- Any other combination is rejected as already holding the role, and the invitation stays pending until cancelled or expired.

Promoting an organization membership never touches its workspace memberships.

Under D-24, issuing or accepting a workspace invitation checks the recipient's latest organization episode under the organization lock. If the recipient has no current organization episode and that latest episode ended with `REMOVED`, the inviter must be an active Organization Owner at that moment; otherwise the request is rejected. The check is repeated at acceptance because the account may be created, or the removal may happen, after the invitation was issued.

Under D-19 there is one pending invitation per normalized email, target scope and requested role. Repeating creation returns the existing pending invitation without extending expiry; explicit resend performs replacement. This is not a direct-promotion path. Mail jobs carry only the token row ID. The worker re-derives the link token with the key in Section 6.2 (D-21), so the raw token is never stored and a retry sends the same link. Tokens must not leak through logs.

### 8.2 Files, infrastructure, and live authorization

Keep S3 buckets private and use EC2 IAM role credentials with resource-scoped permissions. The application may access only the required attachment and operational prefixes. Backup writing does not require general backup read/delete access; reserve restoration permissions for the controlled recovery path. Scope cleanup deletion permissions away from backups and the deletion journal. Separate container names do not create separate AWS identities when they can reach the same instance credentials.

Do not put cloud credentials, session secrets or provider tokens in frontend bundles, repository files or container images. Define the deployment secret source, rotation and recovery mechanism before release. Restrict instance metadata access appropriately for the container configuration, and keep the database reachable only through intended internal paths.

Enforce tenant relationships on file metadata lookup and upload finalization. Coordinate outstanding upload attempts with irreversible deletion: close admission, prevent late activation, and account for uploads that can still complete or recreate temporary objects. A live presigned upload capability can outlast the card unless explicitly bounded and cleaned up. Section 5.4 bounds upload capabilities and orders the purge so no file can reappear after it; V-07 proves it.

For realtime, authorize subscription and delivery, not only the first handshake. Room membership or a cached role is not a durable grant. Cross-process revocation and send admission must coordinate so stale processes cannot keep exposing protected payloads; a best-effort room-removal event alone is insufficient. Prefer minimal invalidations over card contents, and reauthorize the subsequent fetch. Even scope identifiers require the visibility policy. Section 4.8.3 defines revocation ordering and the bounded residual exposure.

Readiness is dependency-aware. Database unavailability blocks authoritative commands. Redis loss degrades cross-process live delivery and invokes reconciliation; it does not retrospectively reject committed writes. Email provider outages leave durable jobs pending. S3 failure prevents successful upload finalization or confirmed purge. Expose user-relevant states without leaking internal credentials or raw provider responses.

## 9. Open Questions / Risks

### 9.1 Design gate status

Every gate is resolved in the v1.0 baseline. Resolution means the design is agreed; it does not claim that the verification in Section 9.2 has passed. A mechanism may be called ready only after its verification entries pass.

| ID | Original risk | Resolution | Status |
| --- | --- | --- | --- |
| R-01 | Pre-COMMIT timestamps can shorten the seven-day window. | Conservative provisional anchor verified against the PostgreSQL commit timestamp; only extensions; snapshot-time rule after restore (Section 4.8.1). | Resolved; V-05, V-16 |
| R-02 | A bare expected version cannot separate a genuine conflict from a newly forbidden action. | Signed observed context, ordered classification rules, write sets, matter identity, intake versus execution authority (Section 4.8.2). | Resolved; V-03 |
| R-03 | Guards and leases may deadlock, over-serialize, or allow stale executors and deliveries. | Lock matrix for every path, lease-generation fencing for jobs, realtime revocation with a bounded 30-second residual (Section 4.8.3). | Resolved; V-01, V-10 |
| R-04 | Journal gaps, incomplete S3 purge, or late uploads can resurrect deleted data. | Card-prefixed storage, journal intent before any destruction, upload drain, verified empty prefixes, single-transaction database purge (Sections 5.4.1–5.4.3). | Resolved; V-07, V-08 |
| R-05 | Restores can revive revoked access, consumed tokens, or sent jobs. | Fail-closed recovery: unconditional session/invitation/token/email invalidation, revocation replay, forced password reset, attachment verification (Section 5.4.4). | Resolved; V-09, V-14 |
| R-06 | EC2 exceeds the budget after credits. | EC2 while credits last, Lightsail migration by trigger (D-14, Section 7.2). A full estimate and capacity measurement are still required before deployment. | Resolved; V-13 |
| R-07 | Receipt pruning can permit replays; retained receipts can keep deleted content. | Single-transaction execution, reconciliation tombstone, 24-hour operation horizon, seven-day receipt retention, contents limited to IDs, versions, outcome codes and a refused field's path (Section 4.8.4). | Resolved; V-04, V-17 |
| R-08 | Configurable boundaries were not confirmed. | Accepted values D-12, D-13, D-16–D-19 and proposed defaults (Section 6.2). | Resolved |
| R-09 | RPO/RTO and latency lack evidence. | Not a design decision: remains a verification obligation (V-13, V-14) before any operational claim. | Moved to verification |
| R-10 | The PRD does not reflect accepted clarifications. | PRD v1.1 incorporates the reconciliation list in Section 1.2. | Resolved |

### 9.2 Verification plan

All entries below are planned tests, not executed results. Use unit tests for policy/outcome logic, real PostgreSQL integration tests for database guarantees, storage/provider fault injection for external effects, and browser tests for user-visible recovery.

Use explicit barriers or controlled dependencies to force an interleaving and inspect committed state. Two simultaneous promises, arbitrary sleeps, successful HTTP responses, and mocked transaction calls do not by themselves prove concurrency behavior.

| ID | Scenario | Required evidence |
| --- | --- | --- |
| V-01 | Governance and cross-scope access | Race two last-owner removals and invitation acceptance with cancellation; prove all-or-nothing organization cascades, independent reactivation, and read-only Organization Owner behavior. Reject a Workspace Owner's readmission of an organization-removed user while an Organization Owner's succeeds (D-24). Promote an existing member by OWNER invitation (D-20) and prove episode, reviewer eligibility, assignments and descendant workspace memberships are unchanged; concurrent card writes on one board never deadlock on the board row. |
| V-02 | Both review modes and replacement | Required summaries/reasons are atomic with transitions; review policy stays locked after first use; replacement and returning-member behavior preserve assignments, stage and notes. |
| V-03 | Contradictory and independent commands | Same-context approve/revise creates owner resolution; independent comments succeed; same-comment conflicts preserve evidence and target the saved comment change within its window; a resolved comment matter cannot be reopened; stale-but-compatible and newly forbidden actions are distinguished. |
| V-04 | Duplicate/uncertain operations | Concurrent same-ID requests produce one outcome; payload mismatch is rejected; drop a response after confirmed commit and reconcile from another API process without duplicate history/notifications. |
| V-05 | Deadline intake and closure | Hold the coordination gate across the deadline: transaction-start time must not confer timeliness. Test before/equal/after boundary, post-boundary commit of timely registration, rollback, duplicate retry and closure waiting for pending intake. |
| V-06 | Handler and preview | Race claims; reject stale previews; preserve newly accepted objections; handler departure releases responsibility; final decisions cannot be reopened through another claimant or wording. |
| V-07 | Uploads and retention | Compete for the fifth slot; revoke access before finalization; retain required evidence beyond normal cleanup, including an objection registered in the last minute of the removal change's window and a case opened while cleanup is pending; prevent late-upload and old-object-version resurrection during purge. |
| V-08 | Deletion and crash recovery | Interrupt after authorization, journal write, object deletion and database purge. Resume safely, retain minimal records only and never report completion early. Restore a backup containing a subsequently deleted card. |
| V-09 | Security after restore | Old grants, password state, consumed invitations and operation/job records cannot silently revive access or replay harmful effects. Missing journal evidence keeps maintenance closed. A retried invitation email carries the same link; the job payload and logs contain no token. |
| V-10 | Realtime and permissions | Separate users across API processes; drop Redis messages, stop a process and race revocation with subscription/send. Reconcile missed state and prevent unauthorized payload delivery. |
| V-11 | Client cache and draft recovery | Late snapshot cannot replace newer state; account A's late response never populates account B; reconnect preserves drafts without silently rebasing them; an invalidation marks an open draft outdated and blocks submission until explicit rebase (D-23); a context older than 15 minutes is rejected without a case; old frontend tabs survive compatible deployment. |
| V-12 | Ordering, time and phone parity | Shared order is unchanged by personal sorting; filtered moves preserve hidden-card order; timezone changes preserve instants; test desktop and phone owner/reviewer/assignee flows without relying on drag. |
| V-13 | Load and resource boundaries | Test 15 active users, tens of cards and representative comments/files; measure p95 visible-update latency, missing updates, pool waits, transfer concurrency, RAM/CPU and backup interference. |
| V-14 | Operational recovery | Detect simulated disruption externally, provision a replacement, restore and reconcile, then verify functional availability within the RTO and data age within the RPO. Include actual operator response time. |
| V-15 | Migration and shutdown | Test compatible rollback, live old clients, graceful shutdown and forced kill during a transaction/job; prove no lost durable work or blind duplicate external effects. |
| V-16 | Window anchor | Delay COMMIT beyond the grace period with a barrier; verify the anchor job only extends the deadline; confirm finalizer, archive and deletion refuse unverified anchors; restore a dump and apply the snapshot-time rule. |
| V-17 | Reconciliation fence | Hold an operation's transaction open, reconcile the same ID from another API process, then let the original commit or abort; exactly one of outcome or NOT_APPLIED is ever visible. Reject IDs outside the 24-hour horizon. |

For V-13, propose a reproducible 50-card dataset in one workspace, 15 concurrent users and a documented mix of reads, workflow actions, comments and file transfers. Fix test duration/rates before the run. Record expected eligible deliveries, count never-observed updates as failures, and measure from persistence rather than from WebSocket publication. Document clock alignment/measurement uncertainty or use a conservative latency bound. No result is claimed for untested total workspace count or unstable networks.

Proposed browser coverage is desktop Chromium and Firefox, Android Chrome, and iOS Safari. Pin actual browser/device versions in the evidence. Emulation alone does not prove phone upload, touch, keyboard and reconnect behavior. V-14 must verify restored attachment availability, not only database row counts.

### 9.3 PRD handoff traceability

This mapping identifies coverage and remaining gates; it is not an acceptance sign-off.

| PRD handoff | Design location | Principal verification / open items |
| --- | --- | --- |
| OQ-01: concurrency, receipt, finality | 4.3–4.4, 4.8, 5.1–5.2, 5.4 | V-03–V-05, V-08; R-01–R-04, R-07 |
| OQ-02: case ownership and closure | 4.4–4.5, 4.8.2–4.8.3 | V-05–V-06; R-02–R-03 |
| OQ-03: assignment validity and recovery | 4.2, 5.1 | V-01–V-02; R-03 |
| OQ-04: memberships and owner protection | 4.2, 8.1 | V-01, V-09; R-03, R-05 |
| OQ-05: identity and invitations | 6.2, 8.1 | V-01, V-09; R-05, R-08 |
| OQ-06: attachments and deletion | 5.2–5.4, 6.2, 8.2 | V-07–V-09, V-14; R-04–R-05, R-08 |
| OQ-07: comments, evidence and notification visibility | 4.5–4.7, 4.8.2, 8.2 | V-03, V-08, V-10; R-02–R-04 |
| OQ-08: order, deadlines and phone parity | 4.4, 4.6, 5.1, 6.2, 9.2 | V-12–V-13; R-08–R-09 |
| OQ-09: submission and revision evidence | 5.1, 6.2 | V-02; R-08 |
| OQ-10: scoped metadata and parent lifecycle | 1.1, 4.2–4.3 | V-01–V-02; R-03 |
| OQ-11: realtime and recovery | 3.1, 4.6, 7.1, 8.2 | V-10–V-11, V-13; R-03, R-09 |
| OQ-12: delivery, cost and learning evidence | 2, 3.1, 7, 9.2 | V-13–V-15; R-06, R-09–R-10; schedule/user research remain planning work |

The [ERD v1.8](erd.md) refines the durable concepts in Section 4.1 and matches this revision, including D-20–D-24 and the retained-file rule. Significant trade-offs recorded here, such as READ COMMITTED with explicit locks, single-transaction command execution, and fail-closed restore, are candidates for formal ADRs.
