# Backend → Frontend Integration Contract (API v1)

This is the contract a frontend is built against. It describes what the backend serves, taken from the code. Where the code and this document differ, the code wins and this document is the bug. Details that fill a page of their own are in `docs/guide.md` section 8, named where they are needed; the Zod schemas in `packages/contracts` are the exact request and response shapes.

**The freeze.** After the Backend Gate the v1 contract is frozen. `packages/contracts/src/api-v1.snapshot.json` lists the 88 routes, the 66 error codes with their HTTP status and the Socket.IO event names, and `apps/api/test/e2e/api-contract.e2e-spec.ts` fails when the running API differs from it. The snapshot holds the route method and path, each error code with its HTTP status, and the event names. It does not hold success statuses, the success codes `OK` and `DISPUTE_RECORDED`, header, cookie or query names, or the shape of a body: a change to a schema in `packages/contracts` is as much a contract change (`docs/guide.md` section 13, "The API v1 freeze"). An unknown that this document cannot settle is marked **UNKNOWN — confirmation required**.

## 1. Backend Overview

Workaholyx is a real-time Kanban application for teams. The structure is Organization, Workspace, Board, Card. People hold a role at two levels: Organization Owner or Member, and Workspace Owner or Member (a Workspace Member may also be made eligible to review).

- **Capabilities:** accounts (email and password, optional Google sign-in), organizations and workspaces with invitations and memberships, boards, a card workflow (To Do, In Progress, and Done, with an optional review step by a reviewer), comments, file attachments, disputes of card changes handled as cases by an owner, deletion of a card through a request and a later purge, notifications and a realtime channel.
- **Modules:** identity, organizations, workspaces and boards, operations (command receipts), cards, disputes, discussion (comments and files), notifications, realtime.
- **External integrations the frontend can see:** the API sends email (verification, password reset, invitations); it stores files in S3-compatible storage but never exposes a storage URL (files go through the API); Google sign-in is optional and enabled by configuration.
- **Not present:** payments, search, filtering and sorting parameters on lists, webhooks, an API version in the path.

## 2. Architecture Relevant to Frontend

- **Protocol:** JSON over HTTP, plus Socket.IO for signals. There is no path prefix and no version segment: the routes below are the whole API. "v1" names this contract.
- **Authentication:** a session cookie (section 4). **Authorization:** decided on the server per request (section 5).
- **Responses:** every JSON response uses one envelope (section 6). Files and the health routes are the exceptions.
- **Pagination:** cursor based, no page number or total (section 13).
- **Commands:** card, comment, file, dispute and case commands (the case preview excepted) carry an `operationId` so that a retry gets the same answer (section 25).
- **Files:** uploaded and downloaded through the API in separate requests; no presigned URL exists (section 16).
- **Realtime:** a signal says "something you may read changed"; the client then reads over HTTP (section 17).
- **Same origin.** The API never sends a CORS header, and it refuses a state-changing request (any method but `GET` and `HEAD`) whose `Origin` is not the configured public origin or whose `Sec-Fetch-Site` is not `same-origin` or `none` (403 `FORBIDDEN`). A browser frontend therefore has to call the API from the same origin as `PUBLIC_ORIGIN`. A browser therefore calls every route below as `/api/<route>` on the page's origin, and a reverse proxy removes `/api` (ADR-0010). Next.js does this in development. The deployed environment does not serve the web app yet; there Caddy will do it.

## 3. Base URLs & Environment Configuration

| Environment | Base URL | Prefix | Version |
| --- | --- | --- | --- |
| Local development, from a browser | `http://localhost:3001/api` (the web app; its origin is `PUBLIC_ORIGIN` of `.env.example`) | `/api`, removed by the proxy | none |
| Local development, the API itself | `http://localhost:3000` (`PORT` of `.env.example`) | none | none |
| Staging | none is documented | | |
| Production | `/api` on the web app's origin (ADR-0010). The host name is **UNKNOWN — confirmation required**: the web app is not released, and the deployed reverse proxy forwards only `/health/live` today | `/api`, removed by the proxy | none |

Frontend configuration: the API base URL (`/api` on the page's own origin), and the constants `CLIENT_VERSION` and `CLIENT_VERSION_HEADER` of `@workaholyx/contracts`. No secret is needed in a frontend.

## 4. Authentication Contract

- **Mechanism:** an opaque session cookie named `__Host-workaholyx-session`, set by the API with `Path=/; HttpOnly; Secure; SameSite=Lax`. The frontend never reads it; the browser sends it. Chromium and Firefox store and send it over plain `http://localhost` too (tested with the versions of Playwright 1.66.1); Safari is not tested. There is no token in a header, no refresh endpoint and no refresh behaviour.
- **Sign in:** `POST /auth/register` (201), `POST /auth/login` (200) and `POST /auth/google` (201 for a new account, 200 for an existing one) set the cookie and return the current user. Login and Google sign-in start a new session and revoke the one the request presented; registration starts a session and reads no cookie.
- **Sign out:** `POST /auth/logout` answers 204 and clears the cookie.
- **Current user:** `GET /me` answers `{ id, name, email, emailVerified, hasPassword, googleLinked }`; it works for an unverified email.
- **Lifetime:** 30 days absolute and 7 days idle (System Design §6.2). A session that ended is 401 `UNAUTHENTICATED` on the next request; the frontend sends the person to sign in.
- **Unverified email:** most routes answer 403 `EMAIL_NOT_VERIFIED`. The routes marked "session, email may be unverified" in the catalog still work: `GET /me`, `POST /auth/logout`, `POST /me/email-verification`. Email verification: `POST /me/email-verification` (202) sends the email, `POST /auth/email-verification/confirm` takes `{ token }` (204).
- **Password reset:** `POST /auth/password-reset` (202, the same answer for every address), `POST /auth/password-reset/confirm` with `{ token, newPassword }` (204; every session of the user is revoked and none is started). A sign-in with a correct password after a reset is required answers 403 `PASSWORD_RESET_REQUIRED`.
- **Passwords:** `POST /me/password` sets a first password (409 `PASSWORD_ALREADY_SET` if one exists); `PUT /me/password` changes it with `{ currentPassword, newPassword }` (the other sessions are revoked). A new password is 12 to 128 characters with no composition rule.
- **Google:** the Google routes answer 404 `NOT_FOUND` when the environment sets no Google client ID. Whether the deployed environment sets one: **UNKNOWN — confirmation required.** The frontend must not assume the routes exist.
- **Unauthenticated answer:** 401 `UNAUTHENTICATED` in the envelope.

## 5. Authorization Contract

The server decides on every request; the frontend shows, hides or disables an action to match, never to enforce.

- **Roles:** at organization level OWNER or MEMBER; at workspace level OWNER or MEMBER, and a member may be an eligible reviewer. A person's membership has a state: `ACTIVE`, `DEACTIVATED` or `ENDED`. An active Organization Owner can read every workspace of the organization without joining, but may write in a workspace only as an effective Workspace Owner.
- **A card's workflow steps** are taken only by the card's assignee (start, submit, complete) or reviewer (begin review, request revision, approve). Everything else on a card (create, cancel, edit, replace an assignment, move, request deletion) is for an effective Workspace Owner. Comments and files: any effective workspace member who is a Workspace Owner or holds the assignee or reviewer role of the card.
- **How a refusal shows.** A caller with no current membership in the scope gets 404 `NOT_FOUND`, so the existence of the thing is not revealed. A caller with a membership that is too weak or `DEACTIVATED` gets 403 `FORBIDDEN`. The frontend treats 404 as "not found" and 403 as "not allowed".
- **Held assignments.** A card's assignee or reviewer who is no longer an effective member, or a reviewer who is no longer eligible, puts that role "on hold": the card detail and every card of the board summary name them in `heldRoles`, the workflow steps, the edit and the file commands (upload attempt, finalization, removal) answer 409 `ASSIGNMENT_ON_HOLD`, and an owner can replace the holder (under an open case only the case's handler can: 403 `NOT_CASE_HANDLER` for any other owner, and 409 `CARD_DELETION_PENDING` while the card's request for deletion is pending). Hide or disable those actions when `heldRoles` is not empty.
- Who may do what per route is in the catalog (section 7) and in `docs/guide.md` section 8.

## 6. Global API Conventions

- **Request:** JSON (`Content-Type: application/json`), body at most 100 kb (a file upload is the exception, section 16). A body is a strict object: an unknown field is 400 `VALIDATION_ERROR`. Path IDs are UUIDs, matched case-insensitively and lower-cased; a malformed ID is 400 with the field `params.<name>`, an ID that does not exist or may not be read is 404.
- **Headers the client sends:** `X-Client-Version: <positive integer>` on every request (section 26, "Client guard"); the session cookie.
- **Headers the client reads:** `X-Request-Id` (quote it in a bug report); `Retry-After` (seconds) on 429; `Date` (clients correct their clock from it for operation IDs). Every response carries `Cache-Control: no-store` unless a route says otherwise (file downloads: `private, no-store`).
- **Success envelope:**

```json
{ "data": { }, "errors": null, "code": "OK", "status": 200 }
```

- **List envelope:** the same, with `data` an array and `"meta": { "nextCursor": "…" | null, "hasMore": true, "limit": 50 }`.
- **Recorded as a dispute:** a card, comment or file command that overlaps a change that can still be disputed is not refused: it answers 200 with `"code": "DISPUTE_RECORDED"` and the IDs of the case and the objection (section 11). `DISPUTE_RECORDED` is not an error code and `errors` is null.
- **Error envelope:**

```json
{ "data": null, "errors": [ { "code": "VALIDATION_ERROR", "field": "body.title", "message": "…" } ], "code": "VALIDATION_ERROR", "status": 400 }
```

  `code` is the error code of the response; `field` is a path with the prefix `body.`, `query.`, `params.` or `headers.`, or null; `message` is a fixed text per code and is never a value to show as is.
- **Times:** ISO-8601 UTC instants; `dueAt` is sent with an explicit offset. **IDs:** UUIDs (UUIDv7 for operation IDs).
- **Exceptions to the envelope:** `GET /health/live`, `GET /health/ready`, the file download, and the Socket.IO channel.

## 7. API Endpoint Catalog

Every route also answers 400 `VALIDATION_ERROR` for a bad request, 403 `FORBIDDEN` for a refused origin, 429 `RATE_LIMITED` where it has a limit, and, unless it is marked `public`, 401 `UNAUTHENTICATED` and 403 `EMAIL_NOT_VERIFIED`. "Access: verified session" means a signed-in user with a verified email. A state-changing route also answers 409 `CLIENT_OUTDATED` to an outdated client (section 26) unless it is marked as accepted from one. Request and response names are the schema or type names of `packages/contracts`, or the type a handler returns (a few are service types described in `docs/guide.md` section 8). "Limit" names the route's rate limit (the values of every limit are in section 26).

### Health (2)

| Route | Access | Success | Request | Response | Limit |
| --- | --- | --- | --- | --- | --- |
| `GET /health/live` | public | 200 | none | plain JSON outside the envelope (`docs/guide.md` section 10) | none |
| `GET /health/ready` | public | 200 | none | plain JSON outside the envelope (`docs/guide.md` section 10) | none |

### Accounts and sessions (13)

| Route | Access | Success | Request | Response | Limit |
| --- | --- | --- | --- | --- | --- |
| `POST /auth/email-verification/confirm` | public | 204 | body `emailVerificationConfirmRequestSchema` | none | `auth.email-verification.confirm.ip` |
| `POST /auth/google` | public | 201 | body `googleCredentialRequestSchema` | `CurrentUserModel` | `auth.google.ip` |
| `POST /auth/login` | public | 200 | body `loginRequestSchema` | `CurrentUserModel` | `auth.login.ip` |
| `POST /auth/logout` | session, email may be unverified | 204 | none | none | none |
| `POST /auth/password-reset` | public | 202 | body `passwordResetRequestSchema` | none | `auth.password-reset.ip` |
| `POST /auth/password-reset/confirm` | public | 204 | body `passwordResetConfirmRequestSchema` | none | `auth.password-reset.confirm.ip` |
| `POST /auth/register` | public | 201 | body `registerRequestSchema` | `CurrentUserModel` | `auth.register.ip` |
| `GET /me` | session, email may be unverified | 200 | none | `CurrentUserModel` | none |
| `POST /me/email-verification` | session, email may be unverified | 202 | none | none | `me.email-verification.account` |
| `POST /me/google-link` | verified session | 200 | body `googleCredentialRequestSchema` | `CurrentUserModel` | `me.google-link.account` |
| `POST /me/google-link/start` | verified session | 200 | none | `GoogleLinkStart` | `me.google-link.account` |
| `POST /me/password` | verified session | 204 | body `addPasswordRequestSchema` | none | `me.password.account` |
| `PUT /me/password` | verified session | 204 | body `changePasswordRequestSchema` | none | `me.password.account` |

### Organizations (5)

| Route | Access | Success | Request | Response | Limit |
| --- | --- | --- | --- | --- | --- |
| `GET /organizations` | verified session | 200 | query `pageQuerySchema` | cursor page or model (see `docs/guide.md` section 8) | none |
| `POST /organizations` | verified session | 201 | body `createOrganizationRequestSchema` | `Organization` | `organizations.create` |
| `GET /organizations/:organizationId` | verified session | 200 | none | `Organization` | none |
| `PATCH /organizations/:organizationId` | verified session | 200 | body `updateOrganizationRequestSchema` | `Organization` | `governance.write` |
| `GET /organizations/:organizationId/members` | verified session | 200 | query `pageQuerySchema` | cursor page or model (see `docs/guide.md` section 8) | none |

### Invitations (10)

| Route | Access | Success | Request | Response | Limit |
| --- | --- | --- | --- | --- | --- |
| `POST /invitations/accept` | verified session | 200 | body `acceptInvitationRequestSchema` | `InvitationAcceptance` | `invitations.accept` |
| `GET /me/invitations` | verified session | 200 | query `pageQuerySchema` | cursor page or model (see `docs/guide.md` section 8) | none |
| `GET /organizations/:organizationId/invitations` | verified session | 200 | query `pageQuerySchema` | cursor page or model (see `docs/guide.md` section 8) | none |
| `POST /organizations/:organizationId/invitations` | verified session | 201 | body `createInvitationRequestSchema` | `Invitation` | `invitations.send` |
| `POST /organizations/:organizationId/invitations/:invitationId/cancel` | verified session | 200 | none | `Invitation` | `governance.write` |
| `POST /organizations/:organizationId/invitations/:invitationId/resend` | verified session | 201 | none | `Invitation` | `invitations.send` |
| `GET /workspaces/:workspaceId/invitations` | verified session | 200 | query `pageQuerySchema` | cursor page or model (see `docs/guide.md` section 8) | none |
| `POST /workspaces/:workspaceId/invitations` | verified session | 201 | body `createInvitationRequestSchema` | `Invitation` | `invitations.send` |
| `POST /workspaces/:workspaceId/invitations/:invitationId/cancel` | verified session | 200 | none | `Invitation` | `governance.write` |
| `POST /workspaces/:workspaceId/invitations/:invitationId/resend` | verified session | 201 | none | `Invitation` | `invitations.send` |

### Memberships (9)

| Route | Access | Success | Request | Response | Limit |
| --- | --- | --- | --- | --- | --- |
| `POST /organizations/:organizationId/leave` | verified session | 204 | none | none | `governance.write` |
| `POST /organizations/:organizationId/members/:membershipId/deactivate` | verified session | 200 | none | `AdministeredMember` | `governance.write` |
| `POST /organizations/:organizationId/members/:membershipId/reactivate` | verified session | 200 | none | `AdministeredMember` | `governance.write` |
| `POST /organizations/:organizationId/members/:membershipId/remove` | verified session | 200 | none | `AdministeredMember` | `governance.write` |
| `POST /workspaces/:workspaceId/leave` | verified session | 204 | none | none | `governance.write` |
| `GET /workspaces/:workspaceId/members` | verified session | 200 | query `pageQuerySchema` | cursor page or model (see `docs/guide.md` section 8) | none |
| `POST /workspaces/:workspaceId/members/:membershipId/deactivate` | verified session | 200 | none | `AdministeredWorkspaceMember` | `governance.write` |
| `POST /workspaces/:workspaceId/members/:membershipId/reactivate` | verified session | 200 | none | `AdministeredWorkspaceMember` | `governance.write` |
| `POST /workspaces/:workspaceId/members/:membershipId/remove` | verified session | 200 | none | `AdministeredWorkspaceMember` | `governance.write` |

### Workspaces (8)

| Route | Access | Success | Request | Response | Limit |
| --- | --- | --- | --- | --- | --- |
| `GET /organizations/:organizationId/workspaces` | verified session | 200 | query `pageQuerySchema` | cursor page or model (see `docs/guide.md` section 8) | none |
| `POST /organizations/:organizationId/workspaces` | verified session | 201 | body `createWorkspaceRequestSchema` | `WorkspaceDetail` | `workspaces.create` |
| `GET /workspaces/:workspaceId` | verified session | 200 | none | `WorkspaceDetail` | none |
| `PATCH /workspaces/:workspaceId` | verified session | 200 | body `updateWorkspaceRequestSchema` | `WorkspaceDetail` | `workspace.write` |
| `GET /workspaces/:workspaceId/deletion-records` | verified session | 200 | query `pageQuerySchema` | cursor page of `DeletionRecord` | none |
| `POST /workspaces/:workspaceId/members/:membershipId/grant-reviewer` | verified session | 200 | none | `WorkspaceMember` | `workspace.write` |
| `POST /workspaces/:workspaceId/members/:membershipId/revoke-reviewer` | verified session | 200 | none | `WorkspaceMember` | `workspace.write` |
| `PATCH /workspaces/:workspaceId/status-labels` | verified session | 200 | body `updateStatusLabelsRequestSchema` | `StatusLabels` | `workspace.write` |

### Boards (8)

| Route | Access | Success | Request | Response | Limit |
| --- | --- | --- | --- | --- | --- |
| `GET /boards/:boardId` | verified session | 200 | none | `BoardSummary` | none |
| `PATCH /boards/:boardId` | verified session | 200 | body `updateBoardRequestSchema` | `Board` | `workspace.write` |
| `POST /boards/:boardId/archive` | verified session | 200 | none | `Board` | `workspace.write` |
| `PUT /boards/:boardId/preference` | verified session | 200 | body `updateBoardPreferenceRequestSchema` | `BoardPreference` | `workspace.write` |
| `POST /boards/:boardId/restore` | verified session | 200 | none | `Board` | `workspace.write` |
| `GET /boards/:boardId/revision` | verified session | 200 | none | `BoardRevision` | none |
| `GET /workspaces/:workspaceId/boards` | verified session | 200 | query `pageQuerySchema` | cursor page or model (see `docs/guide.md` section 8) | none |
| `POST /workspaces/:workspaceId/boards` | verified session | 201 | body `createBoardRequestSchema` | `Board` | `workspace.write` |

### Operations (1)

| Route | Access | Success | Request | Response | Limit |
| --- | --- | --- | --- | --- | --- |
| `POST /operations/:operationId/reconcile` | verified session (accepted from an outdated client) | 200 | none | `OperationReceipt` | `operations.reconcile` |

### Cards (14)

| Route | Access | Success | Request | Response | Limit |
| --- | --- | --- | --- | --- | --- |
| `POST /boards/:boardId/cards` | verified session | 200 | body `createCardRequestSchema` | `CardCommandResult` | `card.write` |
| `GET /cards/:cardId` | verified session | 200 | none | `CardDetail` | none |
| `PATCH /cards/:cardId` | verified session | 200 | body `cardMetadataEditRequestSchema` | `CardCommandAnswer` | `card.write` |
| `POST /cards/:cardId/approve` | verified session | 200 | body `cardTransitionRequestSchema` | `CardCommandAnswer` | `card.write` |
| `POST /cards/:cardId/begin-review` | verified session | 200 | body `cardTransitionRequestSchema` | `CardCommandAnswer` | `card.write` |
| `POST /cards/:cardId/cancel` | verified session | 200 | body `cardCancelRequestSchema` | `CardCommandAnswer` | `card.write` |
| `GET /cards/:cardId/changes` | verified session | 200 | query `historyPageQuerySchema` | cursor page of `CardHistoryItem` | none |
| `POST /cards/:cardId/complete` | verified session | 200 | body `cardSubmissionRequestSchema` | `CardCommandAnswer` | `card.write` |
| `POST /cards/:cardId/move` | verified session | 200 | body `cardMoveRequestSchema` | `CardMoveResult` | `card.write` |
| `POST /cards/:cardId/replace-assignment` | verified session | 200 | body `cardReplaceAssignmentRequestSchema` | `CardCommandAnswer` | `card.write` |
| `POST /cards/:cardId/request-deletion` | verified session | 200 | body `cardRequestDeletionRequestSchema` | `CardCommandAnswer` | `card.write` |
| `POST /cards/:cardId/request-revision` | verified session | 200 | body `cardRevisionRequestSchema` | `CardCommandAnswer` | `card.write` |
| `POST /cards/:cardId/start` | verified session | 200 | body `cardTransitionRequestSchema` | `CardCommandAnswer` | `card.write` |
| `POST /cards/:cardId/submit` | verified session | 200 | body `cardSubmissionRequestSchema` | `CardCommandAnswer` | `card.write` |

### Disputes and cases (6)

| Route | Access | Success | Request | Response | Limit |
| --- | --- | --- | --- | --- | --- |
| `POST /cards/:cardId/disputes` | verified session | 200 | body `manualDisputeRequestSchema` | `Recorded<DisputeRecordedResult>` | `card.write` |
| `GET /cases/:caseId` | verified session | 200 | none | `DisputeCase` | none |
| `POST /cases/:caseId/claim` | verified session | 200 | body `claimCaseRequestSchema` | `CaseHandlerResult` | `card.write` |
| `POST /cases/:caseId/preview` | verified session | 200 | body `previewCaseRequestSchema` | `CasePreview` | none |
| `POST /cases/:caseId/resolve` | verified session | 200 | body `resolveCaseRequestSchema` | `CaseResolutionResult` | `card.write` |
| `POST /cases/:caseId/transfer` | verified session | 200 | body `transferCaseRequestSchema` | `CaseHandlerResult` | `card.write` |

### Comments (5)

| Route | Access | Success | Request | Response | Limit |
| --- | --- | --- | --- | --- | --- |
| `GET /cards/:cardId/comments` | verified session | 200 | query `pageQuerySchema` | cursor page of `CommentItem` | none |
| `POST /cards/:cardId/comments` | verified session | 200 | body `createCommentRequestSchema` | `CommentCommandResult` | `card.write` |
| `PATCH /comments/:commentId` | verified session | 200 | body `editCommentRequestSchema` | `CommentCommandAnswer` | `card.write` |
| `POST /comments/:commentId/delete` | verified session | 200 | body `deleteCommentRequestSchema` | `CommentCommandAnswer` | `card.write` |
| `GET /comments/:commentId/versions` | verified session | 200 | query `pageQuerySchema` | cursor page of `CommentVersionItem` | none |

### Attachments (4)

| Route | Access | Success | Request | Response | Limit |
| --- | --- | --- | --- | --- | --- |
| `GET /attachments/:attachmentId/content` | verified session | 200 or 206 | none | none (see notes) | `attachment.download` |
| `POST /attachments/:attachmentId/remove` | verified session | 200 | body `removeAttachmentRequestSchema` | `CardCommandResult` or the `DISPUTE_RECORDED` answer | `card.write` |
| `POST /cards/:cardId/attachments` | verified session | 200 | body `finalizeAttachmentRequestSchema` | `FinalizeAttachmentResult` or the `DISPUTE_RECORDED` answer | `card.write` |
| `POST /cards/:cardId/upload-attempts` | verified session | 200 | query `uploadAttemptQuerySchema` | `UploadAttemptResult` | `attachment.upload` |

### Notifications (3)

| Route | Access | Success | Request | Response | Limit |
| --- | --- | --- | --- | --- | --- |
| `GET /notifications` | verified session | 200 | query `inboxPageQuerySchema` | cursor page of `NotificationItem` | none |
| `POST /notifications/:notificationId/read` | verified session | 200 | none | `MarkReadResult` | none |
| `GET /notifications/unread-count` | verified session | 200 | none | `UnreadCount` | none |


Notes on a few routes:

- `POST /cards/:cardId/upload-attempts` takes the file's raw bytes as the body, the file name in the query, and a `Content-Length` (section 16).
- `GET /attachments/:attachmentId/content` streams bytes outside the envelope and supports one `Range`.
- `POST /boards/:boardId/archive` and `…/restore`, `POST /notifications/:notificationId/read`, the invitation cancel and resend, and the member commands take no body.
- `POST /auth/google` answers 201 for a new account and 200 for an existing one. The Google routes answer 404 without a configured client ID (section 4).

## 8. Request & Response Schemas

The exact schemas are Zod objects exported by `@workaholyx/contracts` (`packages/contracts/src/index.ts`); a frontend imports the same package and validates with it. A strict request schema refuses an unknown field. By area:

| Area | Requests | Responses |
| --- | --- | --- |
| Identity | `dto/identity.ts` | `models/identity.ts` |
| Organizations, invitations, memberships | `dto/organizations.ts` | `models/organizations.ts` |
| Workspaces | `dto/workspaces.ts` | `models/workspaces.ts` |
| Boards | `dto/boards.ts` | `models/boards.ts` |
| Operations | `dto/operations.ts` | `models/operations.ts` |
| Cards | `dto/cards.ts` | `models/cards.ts` |
| Disputes and cases | `dto/disputes.ts` | `models/disputes.ts` |
| Comments | `dto/comments.ts` | `models/comments.ts` |
| Attachments | `dto/attachments.ts` | `models/attachments.ts` |
| Notifications | `dto/notifications.ts` | `models/notifications.ts` |
| Envelope, errors, pagination, realtime | `envelope.ts`, `errors.ts`, `pagination.ts`, `realtime.ts` | |

Field-level rules (required, nullable, length) are in the schemas; text lengths are the constants of `TEXT_LIMITS` in `text.ts` (card title 200, card description 10,000, comment 5,000, and so on). `docs/guide.md` section 8 gives the field rules of each route in words.

## 9. Data Models

| Entity | What the frontend reads | Schema |
| --- | --- | --- |
| Current user | id, name, email, `emailVerified`, `hasPassword`, `googleLinked` | `currentUserSchema` |
| Organization and membership | name, description, the caller's membership (role, status) | `models/organizations.ts` |
| Invitation | scope, role, status, expiry; never the token | `models/organizations.ts` |
| Workspace | name, description, timezone, `status`, `reviewRequired`, `reviewPolicyLocked`, six status labels | `workspaceDetailSchema` |
| Board | name, description, `status`, `boardRevision`; the summary holds the columns and their cards | `boardSchema`, `boardSummarySchema` |
| Card | status, priority, `dueAt`, assignee, reviewer, `version`, `contextRef`, `heldRoles`, `openCase`, `outcome`, `deletion`, files | `cardDetailSchema` |
| Card change | `sequence`, `changeType`, actor, field and assignment changes, `finality` | `cardHistoryItemSchema` |
| Comment | author, `versionNo`, `contextRef`, `edited`, `deletedAt`, `body` (null once deleted) | `commentItemSchema` |
| Attachment | filename, `sizeBytes`, `contentType`, uploader, state | `cardAttachmentSchema` |
| Case | origin, status, handler, `caseRevision`, objections, decision | `disputeCaseSchema` |
| Notification | event, card reference, actor, `readAt`, `disputeClosesAt` | `notificationItemSchema` |
| Operation receipt | `operationId`, status, `outcomeCode`, `resultRef`, `registeredAt` | `operationReceiptSchema` |

Timestamps are ISO-8601 UTC; nullable fields are `null`, never absent.

## 10. Enum & State Documentation

- **Card status** (`cardStatusSchema`): `TO_DO`, `IN_PROGRESS`, `AWAITING_REVIEW`, `IN_REVIEW`, `DONE`, `CANCELLED`. `DONE` and `CANCELLED` are terminal for the workflow (a dispute decision can still change a card).

| Step | By | From | To | Workspace |
| --- | --- | --- | --- | --- |
| `start` | assignee | `TO_DO` | `IN_PROGRESS` | either |
| `complete` | assignee | `IN_PROGRESS` | `DONE` | review not required |
| `submit` | assignee | `IN_PROGRESS` | `AWAITING_REVIEW` | review required |
| `begin-review` | reviewer | `AWAITING_REVIEW` | `IN_REVIEW` | review required |
| `request-revision` | reviewer | `IN_REVIEW` | `IN_PROGRESS` (sets `revisionRequested`) | review required |
| `approve` | reviewer | `IN_REVIEW` | `DONE` | review required |
| `cancel` | any Workspace Owner | `TO_DO`, `IN_PROGRESS`, `AWAITING_REVIEW`, `IN_REVIEW` | `CANCELLED` | either |

- **Card priority:** `HIGH`, `NORMAL`, `LOW`. **Board:** `ACTIVE`, `ARCHIVED` (an archived board reads but takes no write; archiving needs every card final). **Workspace:** `PENDING_ACTIVATION` (until a first owner accepts an invitation), `ACTIVE`. **Board sort mode of a person:** `MANUAL`, `AUTOMATIC` (the server returns the shared order; the client sorts for `AUTOMATIC` with `comparePersonalSort` of `@workaholyx/contracts`).
- **Roles and membership:** role `OWNER`, `MEMBER`; membership status `ACTIVE`, `DEACTIVATED`, `ENDED`; invitation status `PENDING`, `ACCEPTED`, `CANCELLED`, `SUPERSEDED`, `INVALIDATED`, `EXPIRED`; assignment role `ASSIGNEE`, `REVIEWER`.
- **Change finality** (`changeFinalitySchema`): `OPEN`, `UNDER_CASE`, `FINAL`, `RESOLVED`, `SUPERSEDED`, `NOT_APPLICABLE`. A change can be disputed only while its finality is `OPEN` or `UNDER_CASE` and its dispute window is open.
- **Case:** status `OPEN`, `CLOSED`; origin `AUTOMATIC_CONFLICT`, `MANUAL`; objection outcomes `PRESERVE_SAVED`, `SELECT_PROPOSAL`, `GRANT_CORRECTION`; handler events `CLAIMED`, `TRANSFERRED`, `RELEASED`.
- **Card deletion:** none, `PENDING` (a request exists), `PURGE_AUTHORIZED` (the card is being deleted).
- **Attachment state:** `ACTIVE`, `REMOVED`, `PURGED`. **Operation status:** `APPLIED`, `REJECTED`, `DISPUTE_RECORDED`, `NOT_APPLIED`.
- **Notification events:** `ASSIGNED`, `SUBMITTED_FOR_REVIEW`, `REVISION_REQUESTED`, `APPROVED`, `CARD_INFO_CHANGED`, `CARD_CANCELLED`, `CONFLICT_WARNING`, `CONFLICT_DETECTED`, `MANUAL_DISPUTE_SUBMITTED`, `DISPUTE_RESOLVED`.
- **Card change types:** `CREATED`, `STARTED`, `SUBMITTED`, `COMPLETED`, `REVIEW_STARTED`, `REVISION_REQUESTED`, `APPROVED`, `CANCELLED`, `METADATA_EDITED`, `ASSIGNMENT_REPLACED`, `ATTACHMENT_ADDED`, `ATTACHMENT_REMOVED`, `COMMENT_EDITED`, `COMMENT_DELETED`, `DELETION_REQUESTED`, `RESOLUTION_APPLIED`.

## 11. Business Rules Relevant to Frontend

Each rule: **Rule**, then **Frontend implication**.

- **Rule:** a card command names the card `version` it was based on (`expectedVersion`) and the `contextRef` returned by the same read. **Implication:** send both from the last read of that card; after a 409 `STALE_REFRESH` or `STALE_FINAL`, read the card again and let the person decide again; never retry the same command blindly.
- **Rule:** a command that overlaps a recent change of the same element is recorded as an objection instead of being applied (200, code `DISPUTE_RECORDED`, with `caseId` and `objectionId`). **Implication:** check `code` of every command answer, and show "your change was recorded as a dispute", not success.
- **Rule:** `contextRef` lives 15 minutes (409 `CONTEXT_EXPIRED`; 400 `CONTEXT_INVALID` if it is not the command's). **Implication:** read the card again before sending a command from a screen that has been open longer.
- **Rule:** moving a card names `boardRevision` and the neighbours shown; another revision or neighbours that do not fit is 409 `ORDER_STALE`. **Implication:** read the board again and let the person move again.
- **Rule:** a card with an open case refuses workflow steps, cancel, edit, move, file finalization and removal and the request for deletion (409 `CARD_UNDER_CASE`); the replacement of an assignment is 403 `NOT_CASE_HANDLER` for anyone but the case's handler; comments are still allowed. **Implication:** show the card as under dispute when `openCase` is not null and disable those actions.
- **Rule:** a card with a pending request for deletion refuses the same commands and the replacement of an assignment (409 `CARD_DELETION_PENDING`); the request for deletion itself, repeated, is 409 `DELETION_NOT_ALLOWED`. A card whose purge is authorized refuses every command, comment, dispute and case step, the request for deletion included, and the download of its files (409 `CARD_BEING_DELETED`). **Implication:** read `deletion` of the card.
- **Rule:** the review policy of a workspace is locked by its first card (409 `REVIEW_POLICY_LOCKED`); a reviewer is required exactly when review is required. **Implication:** disable the review switch when `reviewPolicyLocked` is true; show the reviewer field only when `reviewRequired`.
- **Rule:** a card takes at most 5 active files, only while To Do or In Progress. **Implication:** disable upload otherwise (409 `ATTACHMENTS_LOCKED`, `ATTACHMENT_LIMIT_REACHED`).
- **Rule:** the last active owner of an organization or of an active workspace cannot leave, be removed or be deactivated (409 `LAST_OWNER`); a command on an organization membership also checks every workspace of the organization. **Implication:** keep these actions enabled, because the data a page has read does not show who is the last owner; when the refusal comes, explain where the person asked that another active owner is needed first.
- **Rule:** a person cannot act on their own membership with remove, deactivate or reactivate (403); they leave instead. **Implication:** show "Leave" for oneself.
- **Rule:** the same `operationId` always gives the same answer (section 25). **Implication:** generate it once per user action, keep it for a retry.
- **Rule:** deleting a comment or a file keeps the history; a deleted comment's `body` is `null` in the page and its versions stay readable. **Implication:** show "deleted" and offer the version list.

## 12. Validation Contract

- Every request is validated against a Zod schema before the handler runs; the schemas in `packages/contracts` are the rules the frontend should mirror.
- A failure is 400 `VALIDATION_ERROR` with one item per failed field in `errors` (`field` such as `body.title`, `query.limit`, `params.cardId`, `headers.x-client-version`).
- Text is trimmed where the schema says so and counted in Unicode code points (not UTF-16 units); a required text may not be blank. Limits are in `TEXT_LIMITS`.
- Email: trimmed, at most 254 characters, lower-cased, ASCII only. New password: 12 to 128 characters after NFKC normalization, not trimmed. A presented password (sign in, current password) is 1 to 1024.
- A business refusal that names one field also uses `errors[].field` (for example `body.assigneeUserId` on `ASSIGNMENT_INVALID`); it never contains a value.
- Whether the server trims or normalizes a value the frontend sends back unchanged: the response of the write is the stored value; display it instead of the sent one.

## 13. Pagination

- Cursor based. Query: `limit` (an integer) and `cursor` (the `meta.nextCursor` of the previous page; opaque, never built or read by the client; a value that is not a cursor is 400 on `query.cursor`).
- `limit`: 1 to 100, default 50 (`PAGE_LIMIT`), on every list except the card change history, `GET /cards/:cardId/changes`, where it is 1 to 25 and defaults to 25 (`HISTORY_PAGE_LIMIT`; 26 or more is refused with 400).
- Response: `data` is an array and `meta` is `{ nextCursor, hasMore, limit }`. There is no total and no page number. The notification inbox has its own query schema (`inboxPageQuerySchema`) with the same two parameters.
- Order is fixed per list (for example boards and workspaces by ID, the inbox newest first, comments in creation order); there is no sort parameter.

## 14. Filtering & Sorting

None. No list takes a filter or a sort parameter. A person's board sort preference (`PUT /boards/:boardId/preference`, `MANUAL` or `AUTOMATIC`) changes only what the client does with the shared order the server returns.

## 15. Search

Not present.

## 16. File Upload & Download

- **Upload is two requests.** (1) `POST /cards/:cardId/upload-attempts?filename=<name>`: the body is the file's raw bytes, with a `Content-Length`. The API checks access, detects the format from the bytes, checks the extension, and stores a temporary attempt that expires after 15 minutes: it answers `{ uploadAttemptId, expiresAt, sizeBytes, contentType }`. (2) `POST /cards/:cardId/attachments` with `{ operationId, expectedVersion, contextRef, uploadAttemptId }` turns the attempt into the card's file: `{ cardId, version, attachmentId }`.
- **Limits:** at most 10,000,000 bytes (413 `FILE_TOO_LARGE`, from the declared length); formats PDF, PNG, JPEG, WEBP, DOCX, XLSX, PPTX, TXT and CSV (415 `FILE_TYPE_NOT_SUPPORTED` otherwise; the client's `Content-Type` is ignored, the stored `contentType` is the server's); at most 5 active files per card; an attempt counts against `attachment.upload` (60 per hour per account). At most four upload bodies are read at once per API process: a fifth is 503 `UPLOAD_CAPACITY_REACHED`; try again.
- **Download:** `GET /attachments/:attachmentId/content` streams the bytes (status 200, or 206 for one `Range: bytes=a-b`, `a-` or `-n`; several ranges, a malformed one or one past the end is 416 `RANGE_NOT_SATISFIABLE`). Headers include `Content-Disposition: attachment` with the file name, `X-Content-Type-Options: nosniff` and `Cache-Control: private, no-store`. Access is checked on every request. A `REMOVED` file still downloads through its ID; a `PURGED` one is 404, and the file of a card whose purge is authorized is 409 `CARD_BEING_DELETED`.
- **Download limit:** one API process streams at most 16 downloads at once; the 17th is 503 `DOWNLOAD_CAPACITY_REACHED` (retry later), and `attachment.download` allows 600 per hour per account. A storage failure before the first byte is 503 `STORAGE_UNAVAILABLE`; after it the connection is aborted, so the client must treat a short body as a failure. A download that moves no byte for 30 seconds is destroyed by the server, so the client sees a short body too: treat it the same way.
- **Remove:** `POST /attachments/:attachmentId/remove` with `{ operationId, expectedVersion, contextRef }`: a Workspace Owner removes any active file; the assignee or reviewer only a file they uploaded.

## 17. Real-Time Communication

- **Connect:** Socket.IO on the API's own host, path `/socket.io/`, default namespace, long polling and WebSocket. The browser sends the session cookie with the handshake; there is no token in the message. A refused handshake is a `connect_error` whose message is the code: `FORBIDDEN` (origin), `RATE_LIMITED`, `UNAUTHENTICATED`, `EMAIL_NOT_VERIFIED`, and `INTERNAL_ERROR` when the check itself fails. A person may hold at most 10 sockets and 20 subscriptions per socket, may send at most 60 `subscribe` or `unsubscribe` messages per 60 seconds per socket, and a message is at most 4096 bytes.
- **Rooms:** after connecting, the client sends `subscribe` with `{ scope, id }` for `organization`, `workspace`, `board` or `card`, and must pass an acknowledgement callback: a `subscribe` or `unsubscribe` without one is ignored and the room is not joined. The ack is `{ ok: true }` or `{ ok: false, code }` (the code the scope's read route would answer, or `VALIDATION_ERROR`, `RATE_LIMITED`, `INTERNAL_ERROR`). A person's own room is joined automatically.

| Event | Direction | Payload | When | Frontend reaction |
| --- | --- | --- | --- | --- |
| `subscribe` | client to server | `{ scope, id }` | a screen opens | wait for the ack; on a refusal show not found or not allowed |
| `unsubscribe` | client to server | `{ scope, id }` | a screen closes | none |
| `invalidate` | server to client | `{ scope, id, boardRevision }` (`scope` also `notifications`) | after a request's commit that changes something the person may read (never after a change a background job makes) | read the thing again over HTTP; keep the highest `boardRevision` seen (it is null for every scope but `board`) |
| `subscription.revoked` | server to client | `{ scope, id }` | the person lost access to the room | stop showing it, show access lost, subscribe again only after access returns |

- A signal holds IDs and a revision only, never data. Signals are best effort and not ordered across commits.
- **What to refetch:** a `board` signal: the board summary (and a card the screen shows). A `card` signal: the card detail and its pages. A `workspace` signal: the board summary and the open card detail too, because the status labels, the review policy and the hold of a card change without advancing the board revision. A `notifications` signal: the badge and the inbox.
- **Recovery:** the probe `GET /boards/:boardId/revision` answers the current `boardRevision`. A client with a board open compares it when the screen regains focus and at a bounded interval, and refetches the board summary when it is higher. The worker sends no signal: the finality of a change that is the card's outcome, an anchor verification that moves an outcome's final time or a deletion's earliest date, the authorization of a purge and the purge itself advance the revision and arrive only through this probe (any other finalization shows in the card's history only). When the probe shows a higher revision, refetch the board summary and, if a card is open, the card detail. **UNKNOWN — confirmation required:** the interval is not settled (System Design section 4.6 leaves it to validation); the frontend phase chooses it. The probe sees only changes that advance the revision, so a client that reconnects or regains focus refetches the board summary instead of trusting the comparison alone.
- After a person's access is removed through another path, signals with IDs only can still arrive for up to 30 seconds (System Design §4.8.3); the next read is refused.

## 18. Async Processing

The API has background jobs (emails, notifications, deletion), but no endpoint starts one and waits for it. The visible parts: an email is sent by a background job, so a 202 or 204 answer does not wait for delivery; the finality of a change and the purge of a card happen later, and show in `outcome` and `deletion` of the card; no signal announces them, so an open board finds them through the probe of section 17. There is no operation status endpoint except `POST /operations/:operationId/reconcile` (section 25).

## 19. Error Handling Contract

| HTTP status | Meaning | Frontend behaviour |
| --- | --- | --- |
| 400 | invalid request (`VALIDATION_ERROR`), bad token, bad context or operation ID | show field errors from `errors[].field`; fix the request |
| 401 | no valid session (`UNAUTHENTICATED`) or wrong credentials (`INVALID_CREDENTIALS`) | on a session route go to sign in |
| 403 | not allowed, wrong origin, unverified email, outdated rules (`FORBIDDEN`, `EMAIL_NOT_VERIFIED`, `NOT_CASE_HANDLER` and others) | show not allowed; for `EMAIL_NOT_VERIFIED` show the verification screen |
| 404 | not found, or not readable by this person | show not found |
| 409 | the state does not allow it (the largest group; codes in the table below) | read again and let the person decide; never retry unchanged |
| 413, 415, 416 | file too large, type not supported, range not satisfiable | show the message for the file |
| 429 | rate limited (`RATE_LIMITED`) | wait `Retry-After` seconds |
| 500 | `INTERNAL_ERROR` | show a generic failure; the `X-Request-Id` identifies it |
| 503 | storage or capacity is unavailable | retry later |

Error codes by HTTP status (generated from the snapshot, so it matches the frozen list):

| Status | Codes |
| --- | --- |
| 400 | `CONTEXT_INVALID`, `EVIDENCE_INVALID`, `OPERATION_EXPIRED`, `TOKEN_INVALID`, `VALIDATION_ERROR` |
| 401 | `INVALID_CREDENTIALS`, `UNAUTHENTICATED` |
| 403 | `EMAIL_NOT_VERIFIED`, `FORBIDDEN`, `INVITATION_EMAIL_MISMATCH`, `NOT_CASE_HANDLER`, `PASSWORD_RESET_REQUIRED`, `READMISSION_NOT_ALLOWED` |
| 404 | `NOT_FOUND` |
| 409 | `ALREADY_HAS_ROLE`, `ASSIGNMENT_INVALID`, `ASSIGNMENT_ON_HOLD`, `ATTACHMENTS_LOCKED`, `ATTACHMENT_LIMIT_REACHED`, `ATTACHMENT_NOT_ACTIVE`, `BOARD_ARCHIVED`, `BOARD_NOT_ARCHIVABLE`, `BOARD_NOT_ARCHIVED`, `CARD_BEING_DELETED`, `CARD_DELETION_PENDING`, `CARD_FIELDS_LOCKED`, `CARD_TRANSITION_NOT_ALLOWED`, `CARD_UNCHANGED`, `CARD_UNDER_CASE`, `CASE_ALREADY_CLAIMED`, `CASE_CLOSED`, `CLIENT_OUTDATED`, `COMMENT_UNCHANGED`, `CONTEXT_EXPIRED`, `DELETION_NOT_ALLOWED`, `DISPUTE_TARGET_INVALID`, `EMAIL_ALREADY_REGISTERED`, `EMAIL_ALREADY_VERIFIED`, `GOOGLE_ACCOUNT_IN_USE`, `GOOGLE_ALREADY_LINKED`, `LAST_OWNER`, `MEMBERSHIP_DEACTIVATED`, `MEMBERSHIP_STATE_CONFLICT`, `OPERATION_ID_REUSED`, `OPERATION_NOT_APPLIED`, `ORDER_STALE`, `PASSWORD_ALREADY_SET`, `PASSWORD_NOT_SET`, `PREVIEW_STALE`, `REPLACEMENT_NOT_ALLOWED`, `RESOLUTION_NOT_APPLICABLE`, `REVIEW_POLICY_LOCKED`, `STALE_FINAL`, `STALE_REFRESH`, `STATUS_LABEL_TAKEN`, `TRANSFER_TARGET_INVALID`, `UPLOAD_ATTEMPT_UNUSABLE`, `WORKSPACE_NOT_ACTIVE` |
| 413 | `FILE_TOO_LARGE` |
| 415 | `FILE_TYPE_NOT_SUPPORTED` |
| 416 | `RANGE_NOT_SATISFIABLE` |
| 429 | `RATE_LIMITED` |
| 500 | `INTERNAL_ERROR` |
| 503 | `DOWNLOAD_CAPACITY_REACHED`, `STORAGE_UNAVAILABLE`, `UPLOAD_CAPACITY_REACHED` |

The meaning of each code is documented where its route is, in `docs/guide.md` section 8. The envelope is in section 6.

## 20. Loading / Empty / Error / Success States

- **Lists** (organizations, workspaces, boards, members, notifications, comments, history): loading, then success with `data: []` as the empty state, or an error envelope. `hasMore` decides whether "load more" shows.
- **Board:** `GET /boards/:boardId` returns one column per status of the workspace's policy, each with its cards in the shared order; an empty column has no cards. An archived board is read only.
- **Command answers:** applied (200, code `OK`), recorded as a dispute (200, code `DISPUTE_RECORDED`), or refused (a 4xx envelope; a refusal that was stored answers the same again for a duplicate).
- **Uploads:** an attempt has `expiresAt`; a finalization of an expired attempt is 409 `UPLOAD_ATTEMPT_UNUSABLE`.
- **Realtime:** connected, disconnected (reconnect, then refetch), revoked (access lost).

## 21. API Dependency Graph

- Sign in (`POST /auth/login`) → `GET /me` → `GET /organizations` → `GET /organizations/:organizationId/workspaces` → `GET /workspaces/:workspaceId/boards` → `GET /boards/:boardId` → `GET /cards/:cardId` (with `contextRef` and `version`) → a card command.
- A new workspace is `PENDING_ACTIVATION` until a first owner accepts an invitation: `POST /organizations/:organizationId/workspaces` → `POST /workspaces/:workspaceId/invitations` (role `OWNER`) → `POST /invitations/accept`.
- Files: `POST /cards/:cardId/upload-attempts` → `POST /cards/:cardId/attachments`.
- Disputes: a command answer with `DISPUTE_RECORDED` → `GET /cases/:caseId` → claim → preview → resolve.
- Lost answer: `POST /operations/:operationId/reconcile` → read the card again → resend with a new ID if still wanted.

## 22. Frontend Integration Flows

1. **Sign up.** `POST /auth/register` (201, session) → verification email → `POST /auth/email-verification/confirm` (204). Failures: 409 `EMAIL_ALREADY_REGISTERED`, 400 `TOKEN_INVALID`. Until verified, most routes answer 403 `EMAIL_NOT_VERIFIED`.
2. **Accept an invitation.** The person signs in with the invited address, then `POST /invitations/accept` `{ token }`: `JOINED` or `PROMOTED`. Failures: 400 `TOKEN_INVALID`, 403 `INVITATION_EMAIL_MISMATCH`, 409 `MEMBERSHIP_DEACTIVATED`, 409 `ALREADY_HAS_ROLE`.
3. **Work on a board.** Open the board, subscribe to `board`, `workspace` and the open `card`; read `GET /boards/:boardId`; on `invalidate` read again. While the board stays open, also compare `GET /boards/:boardId/revision` at a bounded interval and read the summary again when it is higher (section 17).
4. **Run a card step.** `GET /cards/:cardId` → `POST /cards/:cardId/<step>` with `{ operationId, expectedVersion, contextRef }` → on 200 read `code`: `OK` shows the new version, `DISPUTE_RECORDED` shows a dispute; on 409 read again.
5. **Move a card.** `POST /cards/:cardId/move` with `{ operationId, boardRevision, previousCardId, nextCardId }`; on 409 `ORDER_STALE` read the board and move again.
6. **Comment and attach.** `POST /cards/:cardId/comments`; upload then finalize (section 16).
7. **Handle a dispute.** An owner claims (`POST /cases/:caseId/claim`), previews (`…/preview`, writes nothing) and resolves (`…/resolve` with the preview's `confirmedImpact`); another owner cannot act unless the case is transferred.
8. **Lose an answer.** On a network failure after sending a command: `POST /operations/:operationId/reconcile`, then act on the receipt.

## 23. Frontend Data Requirements

- **Board screen:** `GET /boards/:boardId` (columns, cards, `heldRoles`, `contextRef`, `openCase`, `outcome`, `deletion`, the caller's `sortMode`), the workspace for labels (the summary carries them), `GET /workspaces/:workspaceId/members` for assignee and reviewer pickers.
- **Card screen:** `GET /cards/:cardId`, `GET /cards/:cardId/changes`, `GET /cards/:cardId/comments`; the comment versions on demand.
- **Inbox:** `GET /notifications` and `GET /notifications/unread-count`; the notification item holds the card's current title, read at request time.
- **Derived on the client:** the personal sort order, the "final on" date from `disputeClosesAt`, whether each action is available (from `heldRoles`, the role, the status and `openCase`).

## 24. Caching & Data Freshness

- Every response is `no-store`: nothing is cached by the browser; keep state in memory.
- A client cache is invalidated by `invalidate` signals, by a refetch on reconnect or when the screen regains focus, and, for a board that stays open, by the periodic probe of section 17. The board summary, the card detail and the card pages are read again; comment and history pages are read again by their own routes (the probe does not cover them).
- The socket alone is not enough: changes the worker makes send no signal, so an open board runs the probe of section 17 at a bounded interval.

## 25. Idempotency & Duplicate Requests

- Every card command, comment command, file command, dispute command and case command (claim, transfer, resolve; the case preview writes nothing and has none) carries `operationId`: a UUIDv7 in lowercase canonical form, generated by the client. A duplicate with the same actor, command and payload gets the stored answer and does nothing again (a stored refusal is answered again too). The same ID with another actor, command or payload is 409 `OPERATION_ID_REUSED`.
- An ID older than 24 hours or more than 10 minutes ahead of the server clock is 400 `OPERATION_EXPIRED` and stores nothing; correct the client clock from the `Date` header.
- **Reconcile:** `POST /operations/:operationId/reconcile` (no body) answers the receipt `{ operationId, status, outcomeCode, resultRef, registeredAt }`. If the command never arrived, the server records it as `NOT_APPLIED` so it can never apply later, and a later send with that ID is 409 `OPERATION_NOT_APPLIED`; send the command again with a new ID if it is still wanted. It is open to an outdated client.
- The routes without an `operationId` (account routes, invitations, memberships, workspace and board settings, archive and restore, case preview, notification read) are not receipted: a repeat is answered by the current state (for example 409 `MEMBERSHIP_STATE_CONFLICT`).

## 26. Backend Constraints Frontend Must Respect

- **Client guard.** Send `X-Client-Version: 1` (`CLIENT_VERSION`) on every request. A state-changing request from a client below `MIN_CLIENT_VERSION` (now 1) is refused with 409 `CLIENT_OUTDATED` before any lookup; a header that is not a positive integer is 400. A missing header counts as current. On `CLIENT_OUTDATED` stop sending commands, reconcile any operation whose answer was lost, show the "Client outdated" banner, keep the draft and offer a reload; never retry the command. `GET`, `HEAD`, the socket and `POST /operations/:operationId/reconcile` ignore the header.
- **Rate limits** (fixed windows, per process; a refusal is 429 `RATE_LIMITED` with `Retry-After`). Every limit, by the name the catalog's Limit column uses:

| Limit | Counted per | Requests | Window |
| --- | --- | --- | --- |
| `attachment.download` | account | 600 | 3600 s |
| `attachment.upload` | account | 60 | 3600 s |
| `auth.email-verification.confirm.ip` | ip | 30 | 600 s |
| `auth.google.ip` | ip | 30 | 600 s |
| `auth.login.email` | email | 10 | 600 s |
| `auth.login.ip` | ip | 30 | 600 s |
| `auth.password-reset.confirm.ip` | ip | 10 | 600 s |
| `auth.password-reset.email` | email | 5 | 3600 s |
| `auth.password-reset.ip` | ip | 10 | 3600 s |
| `auth.register.ip` | ip | 10 | 3600 s |
| `card.write` | account | 600 | 3600 s |
| `governance.write` | account | 120 | 3600 s |
| `invitations.accept` | account | 20 | 600 s |
| `invitations.send` | account | 30 | 3600 s |
| `me.email-verification.account` | account | 5 | 3600 s |
| `me.google-link.account` | account | 20 | 3600 s |
| `me.password.account` | account | 10 | 3600 s |
| `operations.reconcile` | account | 120 | 3600 s |
| `organizations.create` | account | 10 | 3600 s |
| `realtime.connect` | ip | 60 | 60 s |
| `realtime.message` | socket | 60 | 60 s |
| `workspace.write` | account | 120 | 3600 s |
| `workspaces.create` | account | 10 | 3600 s |

  `by` is the counted key: the client address (`ip`), the account, or the email address (sign-in and reset requests also count per email: `auth.login.email` and `auth.password-reset.email`).
- **Sizes:** JSON body 100 kb; file 10,000,000 bytes; socket message 4096 bytes; 5 files per card; 10 sockets per person; 20 subscriptions per socket; a dispute has at most 10 evidence items.
- **State:** a pending workspace, an archived board and a card under a case, a pending deletion or being deleted refuse the commands named in section 11.
- **Origin:** same origin (section 2).
- **Ordering:** read before write (the version and the context come from the read); comments and files follow the card's state rules.

## 27. API Contract Verification

| Area | Documentation | Implementation | Status |
| --- | --- | --- | --- |
| Routes | catalog of this document | controllers (`apps/api/src/modules/**/**.controller.ts`) | Consistent: the catalog is generated from the controllers and equals the snapshot; the test compares the snapshot with the running API |
| Error codes and statuses | section 19 | `packages/contracts/src/errors.ts` | Consistent: generated from the snapshot, which the test compares with the source |
| Socket events | section 17 | `apps/api/src/modules/realtime/` | Consistent: the test compares the names with the source |
| Envelope | section 6 | `packages/contracts/src/envelope.ts` | Consistent |
| Request and response bodies | `packages/contracts` schemas | handlers | Not in the snapshot (it holds routes, error codes with status, and event names); a body change is still an approval item |
| Pagination limits | section 13 | `PAGE_LIMIT`, `HISTORY_PAGE_LIMIT` | Consistent |
| Rate limit values | section 26 | the `declareRateLimit` and `@RateLimit` declarations | Consistent: read from the code when this document was written; not in the snapshot |

## 28. Frontend Agent Instructions

- Import `@workaholyx/contracts` and validate responses with its schemas; never hand-copy a schema or an error code.
- Build one API client that: sends the cookie (same origin), sends `X-Client-Version` on every request, parses the envelope, exposes `code` and `errors`, never treats a 200 as success without reading `code`, and handles 409 `CLIENT_OUTDATED` globally.
- Generate an `operationId` per user action and keep it for the retry; reconcile after a lost answer.
- Keep `version`, `contextRef` and `boardRevision` from the last read of the thing you change; read again on every 409 about state.
- Mirror the validation of the schemas for early feedback; show the server's `errors[].field` for the rest.
- Show or hide actions from the data (`heldRoles`, `openCase`, `deletion`, roles, the status), and still handle 403 and 404.
- Map errors by status (section 19); show your own text for each code, never the `message`.
- Use the socket for freshness only; the HTTP read is the truth.
- Never assume: a route that is not in the catalog, a list filter, a total count, an API prefix, a CORS setup, or a presigned file URL.

## 29. Unknowns

- **UNKNOWN — confirmation required:** the host name of the web app in production (section 3). How it reaches the API is decided: ADR-0010.
- **UNKNOWN — confirmation required:** whether the deployed environment enables Google sign-in (section 4).
- **UNKNOWN — confirmation required:** the interval of the periodic revision probe of an open board (section 17); System Design section 4.6 leaves it to validation, and the frontend phase chooses it.
- The response shapes of a few list routes (`ReturnType<…>` entries in the catalog) are documented in `docs/guide.md` section 8, not in this document.
