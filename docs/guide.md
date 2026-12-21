# Developer Guide

How to set up, run, test and extend Workaholyx. Each section ends with a **Source** line naming the files that are the truth for it. When a section and its source disagree, the source wins and this guide is the bug.

Workaholyx is a real-time Kanban app. The backend is a NestJS API and worker on PostgreSQL, built first. The Next.js frontend (`apps/web`) is built only after the backend is finished and its API is frozen, so it does not exist yet.

## Contents

1. [Setup](#1-setup)
2. [Repository layout](#2-repository-layout)
3. [Commands](#3-commands)
4. [Configuration](#4-configuration)
5. [Migrations](#5-migrations)
6. [Tests](#6-tests)
7. [The barrier helper](#7-the-barrier-helper)
8. [Response envelope and validation](#8-response-envelope-and-validation)
9. [Logging rules](#9-logging-rules)
10. [Health, readiness and jobs](#10-health-readiness-and-jobs)
11. [CI and the image](#11-ci-and-the-image)
12. [Adding a module](#12-adding-a-module)
13. [Changes that need the project owner's approval](#13-changes-that-need-the-project-owners-approval)
14. [Troubleshooting](#14-troubleshooting)
15. [Comments](#15-comments)

## 1. Setup

You need Node.js, Docker (with Compose) and network access to the npm registry. Node and pnpm versions are pinned in files, so do not install other versions.

1. **Node.** Use the version in `.nvmrc` (24.22.1). `package.json` `engines` accepts `>=24.21.0 <25`.
2. **pnpm.** The version is pinned by `packageManager` in the root `package.json` (11.21.0). Enable it with `corepack enable`; do not install pnpm globally and do not use npm or yarn.
3. **Install.** From the repository root:

   ```sh
   pnpm install
   ```

   This also runs two scripts you should know about. `prepare` installs the husky pre-commit hook, which sets `core.hooksPath` to `.husky/_` and runs `lint-staged` (Prettier check and ESLint on staged files). The `apps/api` `postinstall` runs `prisma generate`, which writes the Prisma client to `apps/api/src/generated/prisma` (ignored by git, Prettier and ESLint; never edit it). pnpm fails the install for any build script that `pnpm-workspace.yaml` (`allowBuilds`) has not reviewed.

4. **Environment file.**

   ```sh
   cp .env.example .env
   ```

   `.env` is ignored by git. Every value in `.env.example` is a fake development placeholder. Never put a real secret in `.env.example` or in any other committed file. The API, the worker and the tests need `.env`; Compose only needs it to override its defaults. An older `.env` lacks the required `PUBLIC_ORIGIN` and `EMAILED_TOKEN_KEYS`: compare it with `.env.example`, then copy again.

5. **Local services.**

   ```sh
   docker compose up -d
   docker compose ps -a
   ```

   `up -d` returns before the services are healthy. Repeat `ps -a` until you see `postgres`, `minio`, `mailpit` and `redis` as `healthy` and `minio-init` as `Exited (0)` (about 10 to 20 seconds). Do not use `docker compose up -d --wait` for the whole stack: `minio-init` is a one-shot service that exits on purpose, so `--wait` reports failure (exit code 1) even though everything is up. To wait for the four services the tests need, use `docker compose up -d --wait postgres minio mailpit redis`, then `docker compose run --rm --no-deps minio-init`. The services are bound to `127.0.0.1`:

   | Service | Address | Notes |
   | --- | --- | --- |
   | PostgreSQL 18 | `127.0.0.1:55432` | `track_commit_timestamp=on`, `timezone=UTC`. Port 55432, not 5432, so a PostgreSQL on the host does not collide. |
   | MinIO (S3) | `127.0.0.1:9000`, console `9001` | `minio-init` creates the private `workaholyx-attachments` bucket and exits. |
   | Mailpit | SMTP `127.0.0.1:1025`, UI `http://127.0.0.1:8025` | Catches outgoing mail. The integration tests read it through its HTTP API on `MAILPIT_UI_PORT` (8025). |
   | Redis | `127.0.0.1:56379` (`REDIS_PORT`) | For local development and tests only: no password, no volume (realtime state is not durable). The API does not use it unless `REDIS_URL` is set (section 4); the cross-process realtime specs set it themselves. |

   `docker compose down` stops the stack and keeps the named volumes. Do not add `-v` unless you mean to delete the local database and bucket.

6. **Check.**

   ```sh
   pnpm test
   ```

   A green run means the toolchain, the services and the migrations all work. See [Tests](#6-tests) for what runs.

**Source:** `.nvmrc`, root `package.json`, `pnpm-workspace.yaml`, `.env.example`, `docker-compose.yml`, `.husky/pre-commit`, `.lintstagedrc.json`, `apps/api/package.json`.

## 2. Repository layout

```text
apps/api/                 NestJS 12: one codebase, two entrypoints
  src/main.ts             HTTP entrypoint (the API)
  src/worker.ts           worker entrypoint (jobs); no HTTP layer
  src/app.module.ts       root module of the API
  src/worker.module.ts    root module of the worker
  src/common/             what every module uses (see below)
  src/modules/            business modules: identity, jobs, organizations, workspaces, operations, cards, discussion, disputes, notifications, realtime
  src/generated/          Prisma client, generated, ignored by git
  prisma/                 schema.prisma and migrations
  test/                   integration and e2e tests, and test support code
  Dockerfile              API and worker image
packages/contracts/       Zod schemas and inferred types shared with the future frontend
deploy/                   production stack, its local smoke test and the host scripts (section 11)
docs/                     approved design documents, the deployment runbook and this guide
.github/workflows/        CI
```

The API and the worker share domain code (`system-design.md` §3, ADR-0001), so there is one package and two entrypoints rather than two applications.

### The `common` rule

`apps/api/src/common/` holds only what every module needs. Business rules never live there.

| Folder | Holds |
| --- | --- |
| `config` | Environment validation (`config.module.ts`) and the System Design §6.2 constants (`configured-values.ts`) |
| `database` | `PrismaService`, the transaction helper (`transaction.ts`) and the lock-order rules (`lock-order.ts`) |
| `http` | The response envelope interceptor, the exception filter and `ApiException`, the route marks (`@Public()`, `@AllowUnverified()`), the origin guard, rate limits and the shared HTTP setup (`configureApp`) (section 8) |
| `validation` | The global Zod validation pipe |
| `logging` | The JSON logger, the redaction policy and `StartupError` (section 9) |
| `middleware` | The request ID middleware |
| `health` | The health routes and the worker readiness file |
| `storage` | `StorageModule` and `StorageService`: the one `S3Client` of the process (the readiness check uses it too) and `put` (with an optional Object Lock retention), `copy`, `get` (with one range), `head`, `exists`, `list`, `listVersions` and `delete` on the attachments bucket, each with its own time limit (`STORAGE_TIME_LIMITS`: put and copy 10 s, first byte of a get 5 s, delete 5 s; `head`, `exists`, `list` and `listVersions` use the first-byte limit of a get). `OperationsStorage` is the same adapter on the operations bucket, a class of its own so a consumer cannot be handed the wrong one, and its `exists` reads a 403 as a missing key (the role cannot list that bucket); `SecurityJournal` (`security-journal.ts`) writes the security journal through it. Every failure, a time limit included, is one `StorageUnavailable` (503 `STORAGE_UNAVAILABLE`) and one `storage.failed` line. It chooses no key and holds no business rule |
| `ids` | UUIDv7 generation (`uuidv7()`) and timestamp extraction |
| `tokens` | The emailed-token derivation (`deriveEmailedToken`, `tokenVerifier`): HMAC-SHA256 of the purpose and the row ID with a key of `EMAILED_TOKEN_KEYS`. The encoding is permanent: the worker derives links again from stored rows, so changing it breaks every token already issued |

Business modules go in `apps/api/src/modules/<module>/` (service, controller, gateway); see [Adding a module](#12-adding-a-module).

| Module | Holds |
| --- | --- |
| `identity` | Passwords (`passwords.ts`), sessions (`sessions.ts`), emailed and Google-link tokens (`auth-tokens.ts`), the global `SessionGuard` and `@CurrentUser()`, Google ID token verification (`google-id-token.ts`), `AccountsService`, `GoogleService` and the one `AccountsController` (section 8) |
| `jobs` | The durable job queue (`enqueueJob`; `job-queue.ts` also builds each job type: `finalizeChangeWindowJob`, `finalizeAfterCaseJob`, `cleanUploadAttemptJob`, `cleanRetainedFileJob`, `purgeCardJob`, `checkDeletionJournalJob`), the worker's `JobRunner` and the handlers of `SEND_EMAIL`, `VERIFY_CHANGE_ANCHOR`, `FINALIZE_CHANGE_WINDOW`, `CLEAN_UPLOAD_ATTEMPT`, `CLEAN_RETAINED_FILE`, `PURGE_CARD` (with `deletion-journal.ts`, the writer of its journal entries) and `CHECK_DELETION_JOURNAL` (section 10) |
| `retention` | The worker's maintenance tick (`MaintenanceTick`, `maintenance-tick.ts`) and the retention deletes it runs (`retention-sweeps.ts`, `sweepRetention`) (section 10, "Retention and the maintenance tick") |
| `restore` | The restore reconciliation tool (`RestoreSteps`, `restore-steps.ts`, with `journal-reader.ts`, `security-replay.ts`, `card-deletions.ts`, `attachment-verification.ts` and `snapshot-anchors.ts`), started by `apps/api/src/restore.ts` and wired by `RestoreModule` (section 10, "The restore tool") |
| `organizations` | Organizations, invitations and memberships at organization and workspace scope: the access policy (`access.ts`), `OrganizationsService`, `InvitationsService` and `MembershipsService`, and six controllers: `OrganizationsController`, `InvitationsController`, `WorkspaceInvitationsController`, `InvitationAcceptanceController`, `MembershipsController` and `WorkspaceMembershipsController` (section 8). A workspace is created in `workspaces`; here are its members and invitations |
| `operations` | Operation receipts (`receipts.ts`: `assertWithinHorizon`, `payloadHash`, `executeOnce`, `answerOutcome`, `reconcileReceipt`) and the one route `OperationsController` (`POST /operations/:operationId/reconcile`), wired by `OperationsModule` (section 8; how a command uses `executeOnce` is in section 12) |
| `cards` | Cards: `CardsController` and eight services: `CardCommandsService` (creation, and the `run` every card command goes through: horizon, transaction, `card.command` log line), `CardWorkflowService` (the six transitions and the cancel), `CardMetadataService`, `CardAssignmentsService` (replacement), `CardDeletionService` (the request for permanent deletion), `CardReorderService`, `CardReadsService` (detail) and `CardHistoryService`. `context-ref.ts` signs and checks the observed context a command carries (`signContext`, `checkContext`, `verifyCardContext`, `verifyCommentContext`). `card-policy.ts` has the lock chain shared by the transitions, the cancel, the edit and the replacement (`lockCard`; a creation locks in `card-commands.service.ts` and a move in `card-reorder.service.ts`), the assignment rules and the hold, `card-changes.ts` the change rows of the card commands, the anchor job and the anchor (the comment and file changes are written by `recordCommentChange` and `recordAttachmentChange` in `modules/discussion`, which call the same `anchorChanges` and `enqueueAnchorJob`), `card-staleness.ts` the classification of a command against the changes recorded after its context (`classifyStale`, `settleConflict`) and `card-placement.ts` the column positions. `CARD_WRITE_LIMIT` is the one rate limit of every card command (section 8, "Card routes") |
| `discussion` | Comments and files of a card: `CommentsController` and `CommentsService` (create, edit, delete, the comment page and the version page), `AttachmentsController` with `UploadAttemptsService` (the upload attempt), `AttachmentsService` (finalization and removal) and `AttachmentDownloadService` (the download). `discussion-policy.ts` has who may comment, add or remove a file, the rules a file command meets and the lock chain of a comment or file command; `file-format.ts` detects the format of a file from its bytes (`detectFormat`). The card commands' machinery (`CardCommandsService.run`, the classification in `modules/cards/card-staleness.ts`) is reused, not copied (section 8, "Comment and attachment routes") |
| `disputes` | Conflicts, manual disputes, cases and decisions (section 8, "Dispute and case routes"): `case-intake.ts` (`registerConflict` and `registerManualDispute`, which open or join the card's one case inside the command's own transaction; `withObjectionChain`, the second attempt of a command that held the board `FOR SHARE`; and the admission checks `requireAdmitted`, `requireAdmittedOrHandlerRepair` and `requireNotBeingDeleted`), `ManualDisputesService`, `CasesService` (the case read, the claim and the transfer), `ResolutionService` (the preview and the decision) with `resolution-impact.ts` (what each outcome offers, and its impact), `resolution-effects.ts` (the revert a granted correction makes) and `resolution-proposals.ts` (a selected proposal, run again as the caller's own command), `handler-release.ts` (`releaseHandlers`, called by the governance commands that end a person's access) and the two controllers `DisputesController` and `CasesController`. The worker's two window handlers are in `jobs` |
| `notifications` | The in-app notifications of a card command (FR-25): `recordNotifications` (`notification-writer.ts`), the function a card command calls inside its transaction to write them, and the caller's inbox: `NotificationsController` and `NotificationsService` (the page, the unread count and the mark-read; section 8, "Notification routes"). The visibility rule of the inbox is `workspaceReadableBy` in `modules/organizations/access.ts` |
| `realtime` | Socket.IO on the API's HTTP server (ADR-0006), not a Nest gateway: `RealtimeGateway` (the server, `subscribe` and `unsubscribe`), `createHandshake` in `socket-handshake.ts` (who is admitted), `subscription-access.ts` (`requireSubscribable`, the read rule of each scope, and `RevocationCounter`), `RealtimePublisher` (the `invalidate` signals, with `boardSignals`, `cardSignal`, `scopeSignal` and `notificationSignals`), `RealtimeRevocation` (rechecks an account's sockets after a membership change), `RealtimeReauthorization` (the periodic check) and `RedisLink` (the optional Redis adapter and its link state). The socket contract is in `packages/contracts/src/realtime.ts`; the revision probe route is in `workspaces` (section 8, "Realtime") |
| `workspaces` | Workspaces and boards: `WorkspacesService` (create, list, read, settings, status labels, reviewer eligibility), `BoardsService` (create, list, metadata, the sort preference, archive and restore), `BoardSummaryService` (the board snapshot, `board-summary.service.ts`) and the controllers `OrganizationWorkspacesController`, `WorkspacesController`, `WorkspaceBoardsController` and `BoardsController` (section 8). `WORKSPACE_WRITE_LIMIT` is the shared rate limit of every write except the creation of a workspace, which has its own counter, `workspaces.create` (section 8) |

### `packages/contracts`

Zod schemas and their inferred types: the envelope, the cursor pagination meta, the error codes and items, and reusable rules such as `limitedText(max)`, which counts Unicode code points after trimming. Request and response schemas of each module go here too, so the frontend can import the same package later. Its `exports` give TypeScript the source (`src/index.ts`) and Node the build (`dist/index.js`, which the API's `build` script makes first); the API and the worker load that build at runtime, and the image copies it.

The organization request schemas are in `src/dto/organizations.ts` (`idParamSchema`, a path UUID lower-cased, so a malformed ID is a 400 and not a 404; `pageQuerySchema`, `limit` 1 to 100, default 50, and an opaque `cursor` (the card history has its own `historyPageQuerySchema`, 1 to 25, in `src/dto/cards.ts`); `createOrganizationRequestSchema`, `updateOrganizationRequestSchema`, `createInvitationRequestSchema`, `acceptInvitationRequestSchema`) and the models in `src/models/organizations.ts`.

The workspace and board schemas are in `src/dto/workspaces.ts` (`timezoneSchema`, an IANA name returned in its canonical form; `createWorkspaceRequestSchema`, `updateWorkspaceRequestSchema`, `updateStatusLabelsRequestSchema`), `src/dto/boards.ts` (`createBoardRequestSchema`, `updateBoardRequestSchema`, `updateBoardPreferenceRequestSchema`), `src/models/workspaces.ts` (`workspaceSchema`, `workspaceDetailSchema` with the six labels, `statusLabelsSchema`) and `src/models/boards.ts` (`boardSchema`, `boardSummarySchema` with its columns and cards, `boardPreferenceSchema`). `src/sort.ts` holds `comparePersonalSort`, the personal sort order the client applies to the shared order the server returns (section 8).

The card schemas are in `src/dto/cards.ts` (`createCardRequestSchema`, `cardTransitionRequestSchema`, `cardSubmissionRequestSchema`, `cardRevisionRequestSchema`, `cardCancelRequestSchema`, `cardMetadataEditRequestSchema`, `cardReplaceAssignmentRequestSchema`, `cardMoveRequestSchema`; strict objects, and every command carries an `operationId`) and `src/models/cards.ts` (`cardCommandResultSchema`, `cardMoveResultSchema`, `cardDetailSchema`, `cardHistoryItemSchema`).

The comment and file schemas are in `src/dto/comments.ts` (`createCommentRequestSchema`, `editCommentRequestSchema`, `deleteCommentRequestSchema`), `src/dto/attachments.ts` (`uploadAttemptQuerySchema`, `finalizeAttachmentRequestSchema`, `removeAttachmentRequestSchema`), `src/models/comments.ts` (`commentCommandResultSchema`, `commentItemSchema`, `commentVersionItemSchema`) and `src/models/attachments.ts` (`ATTACHMENT_CONTENT_TYPES`, `uploadAttemptResultSchema`, `finalizeAttachmentResultSchema`); the card detail and history models carry the active files and the comment and file references (`cardAttachmentSchema`, `cardHistoryItemSchema`).

The notification schemas are in `src/models/notifications.ts` (`notificationEventSchema`, `notificationItemSchema`, `unreadCountSchema`, `markReadResultSchema`); the inbox page takes `inboxPageQuerySchema` (`src/dto/notifications.ts`: the page query with an opaque cursor instead of an ID), and the mark-read reuses `idParamSchema`.

The dispute schemas are in `src/dto/disputes.ts` (`manualDisputeRequestSchema` with `MAX_DISPUTE_EVIDENCE` and `disputeEvidenceItemSchema`, `claimCaseRequestSchema`, `transferCaseRequestSchema`, `previewCaseRequestSchema`, `resolveCaseRequestSchema`, `objectionOutcomeSchema` and `resolutionImpactSchema`) and `src/models/disputes.ts` (`disputeCaseSchema`, `caseDecisionSchema`, `caseHandlerResultSchema`, `casePreviewSchema` and `caseResolutionResultSchema`). The `contextRef` field is `contextRefSchema` in `src/dto/operations.ts`; the answer of a recorded conflict is `disputeRecordedResultSchema` (`src/models/cards.ts`) for a card command and `commentDisputeRecordedResultSchema` (`src/models/comments.ts`) for a comment command, read through `recordedEnvelopeSchema`; the request for permanent deletion is `cardRequestDeletionRequestSchema` in `src/dto/cards.ts`. What the reads show of a card in a dispute is in `src/models/boards.ts`: `openCaseSchema`, `cardOutcomeSchema`, `cardDeletionSchema` and `changeFinalitySchema`.

The operation schemas are `operationIdSchema` in `src/dto/operations.ts` (a UUIDv7 in lowercase canonical form, deliberately not lower-cased, so the stored receipt's ID is exactly what the client sends again) and the strict receipt model in `src/models/operations.ts` (`operationReceiptSchema`, `operationStatusSchema`).

The identity request schemas are in `src/dto/identity.ts` (`registerRequestSchema`, `loginRequestSchema`, `googleCredentialRequestSchema`, `emailVerificationConfirmRequestSchema`, `passwordResetRequestSchema`, `passwordResetConfirmRequestSchema`, `addPasswordRequestSchema`, `changePasswordRequestSchema`; strict objects, so an unknown field is a 400) and the models in `src/models/identity.ts` (`currentUserSchema`, `googleLinkStartSchema`). Their rules:

- **Email** (`emailSchema`): trimmed, at most 254 characters, Zod's email pattern (ASCII only, so an international domain or a punycode top-level domain is refused), then lower-cased.
- **New password** (`passwordSchema`): a well-formed string of 12 to 128 code points after NFKC, not trimmed, no composition rule, no breached-password list (`PASSWORD_LENGTH`). A presented password (sign-in, current password) is 1 to 1024 code points.
- **Tokens**: an emailed token is 43 base64url characters; a Google ID token is 1 to 4096 characters.
- `limitedText(max)` also refuses U+0000, which PostgreSQL `text` cannot store. Zod counts a string's `min`, `max` and `length` in code points.

**Source:** the folder tree itself, `apps/api/src/app.module.ts`, `apps/api/src/worker.module.ts`, `apps/api/src/modules/notifications/`, `packages/contracts/package.json`, `packages/contracts/src/models/notifications.ts`, `system-design.md` §3 and §4.1.

## 3. Commands

Run everything from the repository root. The scripts in `package.json` are the truth; check them before relying on this table.

| Command | What it does | Needs the services? |
| --- | --- | --- |
| `pnpm install` | Installs dependencies, the git hook and the Prisma client | No |
| `pnpm lint` | ESLint over the repository with type-aware rules; fails on any warning | No |
| `pnpm format` | Prettier, write | No |
| `pnpm format:check` | Prettier, check only. Markdown and `docs/` are not formatted. | No |
| `pnpm typecheck` | `tsc --noEmit` in every package | No (the Prisma client must exist: run `pnpm install` first) |
| `pnpm test` | Every package's `test` script: `contracts` and all three `apps/api` Jest projects | Yes |
| `pnpm --filter @workaholyx/api test --selectProjects unit` | Unit tests only | No |
| `pnpm --filter @workaholyx/api test --selectProjects integration` | Integration tests only (also `e2e`) | Yes |
| `pnpm --filter @workaholyx/api test --selectProjects integration --testPathPatterns job-runner` | The specs whose path matches the pattern | Yes |
| `pnpm --filter @workaholyx/contracts test` | Contracts tests | No |
| `pnpm --filter @workaholyx/api build` | Builds `packages/contracts` (its own `build` script) to `packages/contracts/dist`, then compiles the API and the worker to `apps/api/dist` | No |
| `pnpm --filter @workaholyx/api start` | Runs the built API on `PORT` (default 3000) | Yes |
| `pnpm --filter @workaholyx/api start:worker` | Runs the built worker | Yes |
| `pnpm --filter @workaholyx/api migrate` | Applies every pending migration (`prisma migrate deploy`) to `DATABASE_URL` | Yes |
| `pnpm --filter @workaholyx/api run postinstall` | Regenerates the Prisma client after editing `schema.prisma` | No |
| `docker compose up -d` / `down` | Starts / stops the local services | n/a |

Notes:

- `start` and `start:worker` need a prior `build`, and read the root `.env` if it exists. A SIGTERM closes either process with exit code 0.
- Pass Jest arguments **without** `--`: `pnpm --filter @workaholyx/api test --selectProjects unit` works, while `... test -- --selectProjects unit` hands Jest a literal `--`.
- The API `test` script starts Jest with `--experimental-vm-modules`, because NestJS 12 is ESM-only and Jest needs the flag to `require()` it. The `ExperimentalWarning` it prints is expected. It also starts Node with `--no-compilation-cache`, because V8's compilation cache otherwise keeps every test file's modules in memory and the single-worker CI run runs out of heap, and `jest.config.ts` caps Jest at half the CPUs.
- `pnpm --filter @workaholyx/api spike:prisma` runs the Prisma spike that justified the migration approach; it is not part of normal work.
- A fresh checkout needs the Prisma client before `typecheck` or `build`. `pnpm install` generates it; if you edit the schema or install produced nothing new, run the `postinstall` command above.
- The commit hook runs `lint-staged`. CI sets `HUSKY=0` so installing there does not touch git configuration.

**Source:** root `package.json`, `apps/api/package.json`, `packages/contracts/package.json`, `apps/api/jest.config.ts`.

## 4. Configuration

There are two kinds of configuration, and they are never mixed.

### Environment variables (per deployment)

The API and the worker validate the environment at startup with the same schema. A missing or invalid variable exits with code 1 and writes one `startup.failed` line whose `problem` names the variable and never its value, for example `Invalid environment: EMAILED_TOKEN_KEYS (invalid: entry 1 key is shorter than 32 bytes)`. For `GOOGLE_CLIENT_ID`, `SMTP_URL`, `MAIL_FROM` and `REDIS_URL`, an empty value (`NAME=`) counts as absent.

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `DATABASE_URL` | Yes | | PostgreSQL URL (`postgres://` or `postgresql://`) |
| `S3_REGION` | Yes | | S3 region |
| `S3_BUCKET_ATTACHMENTS` | Yes | | Name of the private attachments bucket |
| `S3_BUCKET_OPERATIONS` | Yes | | Name of the operations bucket (versioned, Object Lock): deletion journal, security journal, backups. On the host `deploy.sh` renders it into `app.env` from the parameter `/workaholyx/ec2/operations-bucket`, and `backup.sh` reads it from there |
| `S3_ENDPOINT` | No | provider default | Set locally to MinIO; absent in deployed environments |
| `S3_FORCE_PATH_STYLE` | No | `false` | `true` for MinIO |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | No | | Local MinIO credentials. Set both or neither. Deployed environments use role credentials and set neither. |
| `PORT` | No | `3000` | API listen port (1 to 65535) |
| `TRUSTED_PROXY_ADDRESSES` | No | empty | Comma-separated exact IP addresses (IPv4 or IPv6; no CIDR range, hostname or zone ID) of the reverse proxies the API trusts. They decide two things: the client address `req.ip`, which the rate limits key on (with a listed peer, the nearest address in `X-Forwarded-For` that is not listed; otherwise the TCP peer), and whose `X-Request-Id` is adopted ([section 9](#request-id)). Spaces around entries are ignored. IPv6 is stored in the form Node reports a peer in (`0:0:0:0:0:0:0:1` becomes `::1`), and `::ffff:10.0.0.1` as `10.0.0.1`. An empty entry, a repeated address or an IPv4-compatible IPv6 address (`::1.2.3.4`, the deprecated `::/96` range) is invalid. Empty trusts no proxy. The worker validates it but does not use it. |
| `PUBLIC_ORIGIN` | Yes | | Origin of the web app, used for email links and the origin check. An origin only, written exactly as the browser sends it: scheme, lower-case host and an optional non-default port, with no path, trailing slash, user info, query or fragment. `https`, or `http` only for `localhost`, `127.0.0.1` or `[::1]`. |
| `EMAILED_TOKEN_KEYS` | Yes | | Keys for emailed tokens: comma-separated `<version>:<key>`. A version is 1 to 32767, written without a sign or leading zero, and unique; a key is unpadded base64url of 32 to 64 bytes (make one with `printf '1:%s\n' "$(openssl rand -base64 32 \| tr '+/' '-_' \| tr -d '=')"`; `openssl rand -base64` alone is padded and refused). The highest version is current. Keep an older version for 7 days after a newer one became current (the longest token lifetime that uses the keys, an invitation), because the worker derives a link again from the row's version whenever it sends or resends an email. Spaces around entries are ignored. A secret: an error names the entry's position only. |
| `GOOGLE_CLIENT_ID` | No | | Google web client ID (`<digits>-<lower-case letters and digits>.apps.googleusercontent.com`). Absent: the three Google routes answer 404 `NOT_FOUND` (section 8). Set: the API fetches Google's signing keys from `https://www.googleapis.com/oauth2/v3/certs` when it verifies the first Google token, so it needs outbound HTTPS to that host; without a client ID it never calls Google. |
| `REDIS_URL` | No | | Redis for the realtime adapter (`redis://` or `rediss://`, with a host; may hold credentials, a secret). It must hold a password unless its host is `localhost`, an address in `127.0.0.0/8` or `[::1]`; its credentials must be percent-encoded and its path empty or a database number. A password in the URL does not prove that the Redis requires one: a Redis without `requirepass` or an ACL accepts any password, so the Redis must be set to require it (section 8, "Where it runs"). Absent or written empty: the in-memory adapter, one API process (section 8, "Realtime"). Set: signals and revocations cross API processes. The API starts while Redis is down and reports the link in readiness (section 10). Only the API uses it; the worker validates it with the same schema and ignores it. |
| `SMTP_URL`, `MAIL_FROM` | No | | SMTP server (`smtp://` or `smtps://`, with a host; may hold credentials, a secret) and the sender address (an address only, no display name). Set both or neither. User name and password in the URL are percent-decoded, so both must decode. `smtps://` is TLS from the start; `smtp://` requires STARTTLS except to a host on this machine (Mailpit); certificates are always verified; the URL's query string is ignored. Absent: the worker sends no email and email jobs wait (section 10). Locally Mailpit. |

`.env.example` also lists the variables read only by `docker-compose.yml` (`POSTGRES_*`, `MINIO_*`, `MAILPIT_*`, `REDIS_PORT`) and `NODE_ENV`. Compose has defaults for its own variables, equal to `.env.example`.

The API and worker connect to PostgreSQL at startup. If it is unreachable they exit with code 1 and write `Cannot connect to the database: <reason>` on a `startup.failed` line, never the URL or the password. The reason is the driver's one-line message, for example `Can't reach database server at 127.0.0.1:55432`, which names host, port and user; any other text is written as `unknown reason`. One connection attempt is abandoned after 5 s (`DATABASE_CONNECTION_TIMEOUT_MS`), also against a server that accepts and never answers. Start the services first.

The validator is `apps/api/src/common/config/config.module.ts`. Adding a variable means adding it there, to `.env.example`, to the CI workflow's `integration` job if tests need it, and to this table.

### Configured values (per release)

The values in System Design §6.2 (text limits, attachment limits, session and token lifetimes, operation ID windows, retention, and so on) are constants in `apps/api/src/common/config/configured-values.ts`, except the text limits: they are defined once, as `TEXT_LIMITS` in `packages/contracts/src/text.ts`, so the request schemas and the frontend share them, and `configured-values.ts` takes that same frozen object as `textLimits`. The values are versioned with the code and are **never** environment variables. Code reads them through the injectable `AppConfig` (`config.values`). A test that needs other values replaces the `AppConfig` provider; it never sets an environment variable for them. The request schemas read `TEXT_LIMITS` directly, so that replacement does not change the text limits validation enforces: a test of a text limit uses the §6.2 value. Changing one is a design revision (see [section 13](#13-changes-that-need-the-project-owners-approval)).

**Source:** `apps/api/src/common/config/config.module.ts`, `configured-values.ts`, `packages/contracts/src/text.ts`, `apps/api/src/common/database/prisma.service.ts`, `apps/api/src/modules/jobs/send-email.handler.ts`, `.env.example`, `system-design.md` §6.2.

## 5. Migrations

Every schema change is a Prisma migration in `apps/api/prisma/migrations/`, applied with `pnpm --filter @workaholyx/api migrate`. The schema is `apps/api/prisma/schema.prisma`, and it must match [`erd.md`](erd.md).

Prisma's schema language cannot express everything the ERD requires, so a migration has two parts: the SQL Prisma generates, followed by hand-written raw SQL. Raw SQL covers `CHECK` constraints, partial and expression unique indexes, `DEFERRABLE INITIALLY DEFERRED` constraints and foreign keys, triggers and their functions, and extensions such as `citext`.

The rules (full text, with the reason for each, in [the migrations README](../apps/api/prisma/migrations/README.md)):

1. Declare in `schema.prisma` everything Prisma can express. Raw SQL only adds. Otherwise the next generated migration drops or changes the object.
2. Prisma cannot see deferrability. A migration that creates or recreates a foreign key into the card subtree must end with `ALTER CONSTRAINT ... DEFERRABLE INITIALLY DEFERRED` for it.
3. One migration file, two parts: Prisma's output verbatim, then the raw SQL with a comment naming its ERD section. An extension goes in a Part 0 at the top. Never edit Prisma's part by hand.
4. Never edit a committed migration. Add a new one.
5. Name every raw object explicitly; never rely on PostgreSQL's generated names.

To write one, run these from `apps/api` against your local database:

1. `pnpm migrate`, so the database holds every existing migration.
2. Change `schema.prisma`, then regenerate the client with `pnpm run postinstall`.
3. `pnpm exec prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script` prints Part 1. A `DROP` or `ALTER` of a raw object means rule 1 or 2 was broken.
4. Create `migrations/<YYYYMMDDHHMMSS>_<name>/migration.sql` (UTC timestamp) with Part 1 and Part 2.
5. `pnpm migrate`, then `pnpm exec prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` must print `No difference detected.` Prisma ignores checks, triggers, partial and expression indexes and deferrability, so that output does not prove they exist: the schema tests in section 6 do.

### The schema must match the ERD

`apps/api/test/integration/schema/erd-manifest.ts` lists every table, column (type, nullability, default), enum (values in order), primary key, unique, foreign key (columns, delete action, deferrability), check, index, trigger, function and extension that the ERD asks for, each with the ERD section it comes from. It is written from the ERD, never from the database or from `prisma migrate diff`. `erd-schema.int-spec.ts` compares the migrated catalog with it in both directions and names every object that is missing, extra or different. The only tables allowed beyond the ERD are `harness_counters` (the test harness table, kept by decision of the project owner and revisited at the Backend Gate) and `_prisma_migrations`.

When a migration adds or changes an object, update the manifest from the ERD in the same change. If the ERD does not specify the object, it needs the project owner's approval and a documented ERD revision first (section 13). Never edit the manifest to make a failing test pass; a difference between the database and the ERD is fixed by a new migration. The same test checks that every raw object of the manifest is named in the "Current raw objects" table of the migrations README.

**The link from a change to its file** (`20261213123800_card_change_attachment`). `card_changes.attachment_id` names the file an `ATTACHMENT_ADDED` or `ATTACHMENT_REMOVED` change is about, so a file that a decision restores still shows on its removal change (ERD §2.3). The migration is the expand step of System Design §6.1: it adds the column, its index and its foreign key (`ON DELETE CASCADE`, made `DEFERRABLE INITIALLY DEFERRED` in Part 2, rule 2) and backfills both kinds of change. It does not add the `CHECK` that makes the column mandatory, because the deploy applies a migration before it replaces the running API and the previous release inserts attachment changes without the column; that `CHECK` is the migration `20261215082300_card_change_attachment_check`, in the release after the one that writes the column: it backfills the rows still empty, then adds `card_changes_attachment_id_iff_attachment_change` validated, so every attachment change names its file and no other change does. It fails, and rolls its backfill back, on a removal that has no file link and that no file names any more. The history and the stale rule read the column.

Prisma 7 does not load `.env` itself. `apps/api/prisma.config.ts` loads the root `.env` (variables already in the environment win), and `DATABASE_URL` is read there so that `prisma generate` works without a database.

The runtime image carries no Prisma schema engine and cannot run `migrate`. A deployed environment applies migrations with the migrate image (section 11), its one migration executor; locally, `pnpm --filter @workaholyx/api migrate` runs from a checkout. Integration tests need no separate migrate step: the Jest global setup migrates a template database once per run.

**Source:** `apps/api/prisma/migrations/README.md`, `apps/api/prisma.config.ts`, `apps/api/prisma/schema.prisma`, `apps/api/test/integration/schema/erd-manifest.ts`, `erd.md` §1.1, §5.1, §5.2, §5.4.

## 6. Tests

`pnpm test` runs the `contracts` tests and the three Jest projects of `apps/api`:

| Project | Files | Uses services? | Purpose |
| --- | --- | --- | --- |
| `unit` | `apps/api/src/**/*.spec.ts` | No | Pure logic: validation pipe, lock-order rules, redaction, UUIDv7, config |
| `integration` | `apps/api/test/integration/**/*.int-spec.ts`, `apps/api/src/**/*.int-spec.ts` | PostgreSQL, MinIO, Mailpit, and Redis for the realtime part of `health.int-spec` | Database guarantees, transactions, health, worker readiness, tokens and sessions, the job runner, email delivery |
| `e2e` | `apps/api/test/e2e/**/*.e2e-spec.ts` | PostgreSQL, MinIO, and Redis for `realtime-cross-process` | The real `AppModule` over HTTP: envelope, request ID, HTTP setup, origin check and rate limits, the account and Google routes, the organization, invitation and membership routes, the workspace and board routes, operation receipts and reconciliation, the card routes, the comments and files, the disputes and cases, the board archive, the notifications, the path table and the realtime sockets. `operations-cross-process.e2e-spec.ts` and `realtime-cross-process.e2e-spec.ts` also build the API and start it as other processes (below) |
| `contracts` | `packages/contracts/src/**/*.spec.ts` | No | Zod schemas and rules |

The integration and e2e projects read the root `.env` (the database, S3, `PUBLIC_ORIGIN`, `EMAILED_TOKEN_KEYS` and `SMTP_URL`), so `cp .env.example .env` and `docker compose up -d` (wait until the services are healthy, Redis included) come first. The tests never read `REDIS_URL` from `.env`: the harness clears it, and a spec that needs Redis sets its own from `REDIS_PORT`.

### Test helpers for identity, jobs and email

- **Accounts.** `test/support/accounts-app.ts`: `setupAccountsApp({ google })` starts the real `AppModule` with a fixed `PUBLIC_ORIGIN`, captured log lines, the barrier and fake passwords; it clears `GOOGLE_CLIENT_ID` unless `google: true` sets a fake one, so a developer's `.env` cannot change a test. Accounts and sessions: `account()` registers through the API (email not verified), `verifiedAccount()`, `markVerified(userId)`, `googleOnlyUser()`, `signIn(email, password)`, `newSession(email)` (signs in and returns the token) and `extraSession(userId)` (one more session made directly). Tokens and state: `latestToken`, `expireToken`, `unknownToken`, `accountState`, `liveSessions`, `isRevoked`. Logs: `logged(event)`, `outcomes(event, from)` and `expectNoSecretLogged()`. Anything else a test needs is made with the B2 functions (`createSession`, `issueAuthToken`) or one raw `INSERT`: `test/support/fixtures.ts` has no fixture for credentials, Google identities, tokens or sessions.
- **Governance.** `test/support/governance-app.ts` builds on the accounts helpers (it re-exports them); a spec calls `setupGovernanceApp()` once at its top, and the comment at the top of the file has an example. Organizations and workspaces are created through the API: `ownedOrganization()`, `createdWorkspace(token, organizationId)` for a `PENDING_ACTIVATION` workspace and `activeWorkspace()` for an `ACTIVE` one bootstrapped as the product does it (the owner invites a first Workspace Owner, who accepts). Every other actor, and the quick `ACTIVE` workspace, is a row fixture written through `fixtureClient()`: `actorIn(organizationId, state)` for the organization states `ACTOR_STATES` (none, ended, deactivated, member, owner), `workspaceIn(...)` for a workspace with the six status labels the API seeds, and `ownedWorkspace()` for an `ACTIVE` one with an effective Workspace Owner (a spec whose subject is not the bootstrap; a test in `workspaces.e2e-spec.ts` pins that an API-created workspace and an `insertWorkspace` one differ only in the review policy, the timestamps and the labels), `workspaceActorIn(...)` for the workspace states `WORKSPACE_ACTOR_STATES` (a DEACTIVATED episode in those states is an OWNER one, so the role cannot make up for the status). Requests: `as(token).get/post/patch`. Invitations: `invitationsOf`, `invitationJobsOf`, `invitationToken`, `tokenOfInvitation`, `giveDerivedToken` (for an invitation inserted as a fixture) and `accept(sessionToken, invitationToken)`. State: `episodesOf`, `workspaceEpisodesOf`, `eventsOf`, `workspaceEventsOf`, and `organizationSnapshot(organizationId)`, the organization's governance rows (the organization, its workspaces, both kinds of episode, their events and its invitations), so a refused command can be shown to have changed none of them. It does not hold `jobs`: prove that a refused issue or resend created no email job with `invitationJobsOf`. Responses are parsed against the contracts with `expectOrganization`, `expectInvitation`, `expectAcceptance`, `expectMember`, `expectWorkspaceMember`, `expectWorkspace` and `expectBoard`. `uniqueName()`, `uniqueDescription()`, `uniqueWorkspaceName()` and `uniqueBoardName()` are recorded as secrets, so `expectNoSecretLogged()` fails if one reaches a log line. `openClient()` gives a raw connection for a transaction a test holds open.
- **Google.** `test/support/google-id-tokens.ts` signs ID tokens with an RSA key made at load (`signGoogleIdToken`, `localGoogleKeySet`) and serves a key set that fails on purpose (`serveGoogleKeySet`: 500, an invalid key set, no answer). The `GOOGLE_KEY_SET` provider is always replaced by a local key set: no test calls Google.
- **Mailpit.** `test/support/mailpit.ts` reads what Mailpit received through its HTTP API: `messagesTo(recipient)` returns each message with `raw`, the message as received (every header, then the body). Jest workers share one Mailpit, so a test reads only its own unique recipient and never deletes a message.
- **SMTP faults.** The email tests inject faults instead of stopping a service: a closed port, a server that accepts and never answers, scripted SMTP answers (a 4xx, a 5xx to `RCPT TO`, `530`), and a worker that loses its lease after the server accepted a message.

### Test helpers for operations

- **The test command.** `test/support/operations-app.ts` defines `OperationsTestModule`, a module that exists only in the test application and is never imported by `AppModule`: `POST /test-operations/cards/:cardId/advance` (`testCommandPath(cardId)`). It takes the lock chain of System Design §4.8.3 "Workflow, metadata, …" on a fixture card, runs through `executeOnce` as every card command will, advances the card's `version` and stores `{ cardId, version }` as the result. Body flags: `refuse` stores a `REJECTED` outcome with `FORBIDDEN` and changes nothing, `fail` throws after the receipt is registered so the transaction rolls back, `note` is a payload value only. It checks no authority and has no rate limit. A spec mounts it with `setupAccountsApp({ imports: [OperationsTestModule] })`; `imports` adds modules beside `AppModule`. `linesSince(from)` returns the log lines captured since an earlier index, so a test can check what one request logged.
- **A second API process.** `test/support/api-process.ts` is for the clauses of System Design §9.2 that name "another API process" (V-04, V-17). `buildApi()` runs the API's own `build` script (the contracts package first), so the process never starts from a stale build; the spec calls it in its `beforeAll`, so `pnpm test` and the CI `integration` job need no extra step. `startApiProcess(databaseUrl)` starts `node dist/main.js` (no test module, no test logger, a rate limiter on the real clock) on the worker's test database and a free loopback port, waits up to 30 s for `/health/ready`, and `stop()` sends SIGTERM and resolves with the exit code. Its connections carry `API_PROCESS_APPLICATION_NAME` as `application_name`, so a test tells them apart in `pg_stat_activity`. The hook that builds and starts it has `BUILD_AND_START_TIMEOUT_MS` (180 s): the build took 77 s under a load average of 19 and about 3 s when idle. A build or start that fails throws with the output of `tsc`, pnpm or the process, so the cause is in the test failure.
- **Run them:** `pnpm --filter @workaholyx/api test --selectProjects e2e --testPathPatterns operation` (the three specs: receipts, reconciliation, cross-process).

### Test helpers for cards

- **Setup.** A card spec calls `setupGovernanceApp()` once and builds its people with `ownedWorkspace()` (an `ACTIVE` workspace with an effective Workspace Owner), `workspaceActorIn(workspaceId, organizationId, state)` (`WORKSPACE_ACTOR_STATES` lists the states a caller can be in) and `insertBoard`. Cards are created through `POST /boards/:boardId/cards`; `insertCard` (a fixture row) is for a state no command reaches. Every card text goes through `recordSecret`, so `expectNoSecretLogged()` fails if a title, a summary or a reason reaches a log line. `logMark()` and `logged('card.command', from)` read the `card.command` lines (section 9).
- **Specs.** One per command family: `cards-create`, `card-detail`, `card-workflow` (the six transitions), `card-cancel`, `card-metadata`, `card-assignments`, `card-reorder`, `card-history`, and `card-concurrency` (V-01 and V-04 with the barrier). `card-placement.spec.ts` and `card-staleness.spec.ts` are unit specs of the pure rules. Each command spec has the actor-by-state matrix of its route (a refusal decided under the locks is stored and answered again for a duplicate; a caller who cannot read the card gets 404 or 403 and nothing is stored), the stale rule where the command takes `expectedVersion`, and a check that the log line holds no card text.
- **The rate limit.** `rateLimiter()` (`test/support/accounts-app.ts`) is the running application's limiter, so a test fills `card.write` (`CARD_WRITE_LIMIT`, exported by the controller) without sending 600 requests, then sends one and expects 429 with `expectLimited`.
- **The path table.** `test/support/card-paths.ts` has one row per command and job path, keyed by its transaction label: `locks` (the lock requests in order, as `beforeLock` reports them), `advancesBoardRevision`, `invalidates` (the scopes whose clients must refetch: `organization`, `workspace`, `board`, `card`, `notifications`; an applied run must send exactly these), `revokes` (present and true when the path re-authorizes the sockets of the person whose access changed), `checks` (the holds and admissions, by error code), and `label` when the transaction label is not the key (one label can name several paths). The comment at the top has an example.
- **`lock-paths.e2e-spec.ts` runs every row.** `RUNNERS` has one function per row: it prepares the path without the hooks and returns `act`, which runs the path alone with `beforeLock` captured; the spec then compares the captured locks, the label and the board revision with the row. `ROUTES` names the route or the job of each row, and the spec fails when an application route that writes, or a job type the worker handles, has no row. To add a path: add its row to `card-paths.ts`, its runner to `RUNNERS` and its route to `ROUTES`, in the same change. `setupGovernanceApp(options)` passes its options to `setupAccountsApp`, so a spec that needs `google: true` gets it.

### Test helpers for comments and files

- **Setup.** As the card specs: `setupGovernanceApp()`, people from `ownedWorkspace()` and `workspaceActorIn`, cards through `POST /boards/:boardId/cards`. Test files are built in the test (the first bytes of each signature, a minimal ZIP), never copied from outside the repository. A comment body and a filename go through `recordSecret`, so `expectNoSecretLogged()` fails if one reaches a log line.
- **Specs.** `comments`, `upload-attempts`, `attachments-finalize`, `attachment-concurrency` (the fifth slot and the removal against the finalization, with the barrier), `attachments-remove` and `attachments-download` in `test/e2e`; `storage` and `storage-faults` in `test/integration`; `file-format.spec.ts` (every format and every refusal) in `src/modules/discussion`. They run against the real MinIO of the Compose stack. The download helper of the e2e specs parses the body as a Buffer whatever the content type, so an error answer is parsed from that Buffer.
- **Storage fault injection.** `storage-faults.int-spec.ts` starts a local stub HTTP server and points the application's S3 client at it; its modes answer every request with a 500, never answer, send a body that breaks after the first byte, or send no length. The storage time limits are shortened for the run by overriding the `STORAGE_TIME_LIMITS` provider, each to its own value, so a call that used another call's limit ends outside its window. The stub's `closed` promise settles when the last request's connection closes, which is how a test proves that a stream was closed.
- **The path table** has the rows `comment.create`, `comment.edit`, `comment.delete`, `attachment.upload`, `attachment.finalize` and `attachment.remove`, each with a runner and a route in `lock-paths.e2e-spec.ts` (the upload attempt locks nothing: it reads in a read-only snapshot).

### Test helpers for disputes

- **Setup.** As the card specs: `setupGovernanceApp()` and cards through the real commands. `test/support/deletion-scene.ts` builds an active workspace with two owners, an assignee and a reviewer (`deletionScene`), a card that was never started with a comment, a file and an unused upload attempt (`preparedCard`), and runs the request for deletion (`requestDeletion`), the finalizer (`runFinalizer`) and the purge authorization (`authorizePurge`). `test/support/case-scene.ts` opens a case through the API (`conflictCase`, `manualDispute`), claims it (`claimCase`) and builds the preview and the decision a handler sends (`previewCase`, `readyToResolve`, `resolveCase`). The comment at the top of each file has an example. The people, the workspace and the board of `deletionScene` are fixtures, as in the card specs; the card, its comment, file and upload attempt, the request and the case are made by the commands, and a window is moved with `setChangeWindow`.
- **The observed context.** `cardContextRef` and `commentContextRef` (`test/support/fixtures.ts`) sign a token as the card detail or the comment page would issue it, with the environment's key ring, so a spec can issue a token for an earlier version or sequence, an expired one (the issue time is an option), or one for another actor.
- **A window is set in the database, never by a faked clock.** `setChangeWindow` moves a change's `dispute_closes_at` or settles its finality and sets its anchor as verified, so a spec reaches the edge of a window or a final change with the real commands on both sides of it. `insertFinishedCard` writes a `DONE` or `CANCELLED` card with its outcome change in one transaction (`OutcomeKind` names the outcome), because the check that ties the outcome pointer to a finished card needs both rows at once; it is for a spec of the board archive and of the path table, whose subject is the eligibility and not how a card got there. `objectionOf` reads an objection row. `expectRecorded` and `expectCommentRecorded` (`test/support/accounts-app.ts`) check a recorded conflict: 200, code `DISPUTE_RECORDED` and the IDs it answers.
- **Jobs run in the spec.** The two window handlers (`createVerifyChangeAnchorHandler`, `createFinalizeChangeWindowHandler`) are called directly against the harness database, so a spec decides when the worker would run, and holds a handler before COMMIT with the barrier. `createVerifyChangeAnchorHandler` takes an optional `commitTime` SQL fragment that only a test replaces, to meet a database that holds no commit time for the row.
- **Specs.** In `test/e2e`: `context-ref` (and the unit spec `context-ref.spec.ts` in `src/modules/cards`), `conflict-cases`, `comment-conflicts`, `attachment-conflicts`, `manual-disputes`, `dispute-boundary`, `dispute-cases` (the case read, the claim and the transfer), `handler-release`, `finality`, `resolution-classification` (steps 3 and 5 after a real decision, and a correction after an earlier decision) and `finality-reads` (with `outcome.spec.ts` in `src/modules/workspaces`), `card-deletion`, `deletion-authorization`, `case-resolution`, `case-closure-race`, `resolution-effects`, `resolution-consequences`, `resolution-proposals`, `resolution-proposals-tables` and `board-archive`; in `test/integration/schema`, `card-change-attachment-migration.int-spec.ts`. Every race (a registration against a closure, a finalizer against a registration, an archive against a finalizer) is held with the barrier and shown waiting in `pg_locks`, never with a sleep.
- **The path table** has the rows `card.conflict.open`, `card.conflict.join` and `card.conflict.join (outcome)`, `comment.conflict.open` and `comment.conflict.join`, `attachment.conflict.open`, `attachment.conflict.join` and `attachment.conflict.join (outcome)` (a command that conflicts and is recorded as an objection takes the chain of the path that records it, not its own; a join advances the board revision only when the change it puts under the case is the card's outcome, the `(outcome)` rows), `card.dispute`, `card.dispute (join)` and `card.dispute (join, outcome)`, `card.request-deletion`, `case.claim`, `case.transfer`, `case.resolve`, `membership.remove (organization, handler)` and `membership.remove (workspace, handler)` (a removal that releases a case's handler adds the case row `FOR UPDATE` to the governance chain), `card.replace-assignment (repair)` (the handler's repair of an invalid assignment during a case), `board.archive`, `board.restore`, `job.VERIFY_CHANGE_ANCHOR` and `job.VERIFY_CHANGE_ANCHOR (summary-visible extension)` (an extension of the outcome's or an active deletion request's deadline advances the board revision), `job.FINALIZE_CHANGE_WINDOW` and `job.FINALIZE_CHANGE_WINDOW (purge authorization)`. Its `checks` column lists the admission checks by the code each answers: `CARD_BEING_DELETED`, `CARD_UNDER_CASE` and `CARD_DELETION_PENDING` for a path that changes the card (the replacement of an assignment lists `NOT_CASE_HANDLER` where the others list `CARD_UNDER_CASE`, and the request for deletion lists `DELETION_NOT_ALLOWED` where the others list `CARD_DELETION_PENDING`), `CARD_BEING_DELETED` alone for a path that stays open while a request only waits (a comment, a manual dispute, a claim, a transfer). A new path that changes a card adds its admission code there in the same change as its row.

### Test helpers for notifications

- **Setup.** As the card specs: `setupGovernanceApp()`, people from `ownedWorkspace()` and `workspaceActorIn`, cards through `POST /boards/:boardId/cards` and moved through the card commands: `notifications-written` does this, because its subject is what a command writes. `notifications` (the inbox) writes its cards and notification rows with `insertCard` and `insertNotification` (`test/support/fixtures.ts`), because its subject is how a row is read, and a fixture can make a shape no command writes yet (no actor, no change); one test there uses real commands. A notification row is read with raw SQL; the inbox is read through its routes.
- **Specs.** `notifications-written` (every event and recipient, the refusals and the commands that notify no one, the dedupe key, the reference-only row) and `notifications` (the three inbox routes, the matrix of workspace callers with the parity check against `GET /cards/:cardId`, access lost and restored) in `test/e2e`. The one notification of a duplicate `card.submit` is proven in `card-concurrency` (the barrier) and in `operations-cross-process` (the second API process).
- **The matrix test is the guard of the visibility predicate.** For every state of `WORKSPACE_ACTOR_STATES`, and for an owner of another organization, a removed owner and an owner whose workspace episode is deactivated, it asserts that a notification is listed exactly when `GET /cards/:cardId` answers 200 to its recipient. It fails when a change to the card read rule alters the answer for one of those callers and `workspaceReadableBy` does not follow. It cannot see a caller state it does not build: a change that adds a caller state, or a read condition on the card itself, adds its case to this matrix in the same change. The same spec proves, against PostgreSQL, that the three routes answer while the organization, workspace, board, card and card change rows, the recipient's organization and workspace episodes and the user row are held `FOR UPDATE` by another transaction (PostgreSQL, through `pg_blocking_pids`, says whether a route waited): the lock helper's hook cannot see a lock taken by raw SQL.
- **The path table** has a `notifies` column in every row of `test/support/card-paths.ts`: the events an applied run writes with the role of each recipient (`[]` for a path that tells no one). `lock-paths.e2e-spec.ts` compares each row with the notifications that run wrote (`expectNotified`; the actor is never told, so a role the actor holds writes none) and fails when a path that notifies writes none. The row `notification.read` locks nothing and notifies no one. To make a command notify: call `recordNotifications` in its `executeOnce` (section 12) and fill the row's `notifies`, in the same change.

### Test helpers for realtime

- **Setup.** A realtime spec calls `setupGovernanceApp()` as the card specs do, and builds its people and cards the same way. `test/support/sockets.ts` has the helpers; the comment at its top has an example.
- **Clients.** `connectSocket({ token })` connects a Socket.IO client with the session cookie and the `Origin` of the application and resolves when it is connected; `refusedWith(options)` resolves with the code of a refused handshake; `openSocket` returns the socket at once; `ask(socket, 'subscribe', { scope, id })` emits and waits for the ack; `closeSockets()` goes in `afterEach`. `ClientOptions.url` points a client at another API process.
- **"Nothing arrived" is proven by a marker, never by a sleep.** `deliveredTo(socket, userId, rooms)` sends a probe to each room and then a marker to the socket's own room, and returns the rooms whose probe came before the marker: Socket.IO delivers to one connection in the order sent. `holdJoin(socket, room)` holds the server's join of a subscribe until `release()`, to commit a change between the access check and the join. `realtime()` is the running `RealtimeGateway`.
- **Two processes with Redis.** `startApiProcess(databaseUrl, env)` (above) takes the child's variables, so a spec gives it `REDIS_URL`; `kill()` sends SIGKILL and `output()` returns what the child wrote, which is how a spec reads its log lines. `test/support/redis-proxy.ts`: `startRedisProxy()` is a TCP proxy in front of the Compose Redis whose `url` goes to a child as `REDIS_URL`; `cut()` and `restore()` destroy and allow connections, `freeze()` and `thaw()` keep them open and drop what crosses, `refused()` and `accepted()` count connections. It injures one process's link without a Docker command.
- **Specs.** `realtime-subscriptions` (handshake, subscribe rules, limits, shutdown), `realtime-signals` (every signal and the probe), `realtime-revocation`, `realtime-reauthorization` (the periodic check with the interval overridden through the `AppConfig` provider), `realtime-proxy` and `realtime-cross-process` (V-10) in `test/e2e`. The path table check is in `lock-paths.e2e-spec.ts`: it compares the scopes an applied run signals with the row's `invalidates`, and whether it re-authorizes someone with `revokes`.

### How the test databases work

- **Global setup** creates a template database named `workaholyx_test_<8 hex>_template`, applies every migration to it once, and forbids connections to it.
- **Each Jest worker** clones its own database (`..._w<JEST_WORKER_ID>`) from the template on first use. `connectTestDatabase()` in `test/integration/database.ts` returns a Prisma client, a `reset()` that empties every table except Prisma's migration history, and `disconnect()`. Connecting resets the database, so no test file sees rows left by an earlier one; a database cloned just now is already empty and is not reset (no migration inserts rows, so the template holds none).
- **Time limit.** The `integration` and `e2e` projects give every test and hook 30 s (`jest.setTimeout` in `apps/api/test/integration/test-timeout.ts`, which both load through `setupFilesAfterEnv`; Jest 30 ignores `testTimeout` inside a project); `unit` keeps Jest's 5 s default. During full parallel runs one clone took up to 3.4 s and one `TRUNCATE` of every table up to 4.9 s, so a setup that does both could pass the 5 s default. A migration that inserts rows into the template would make a fresh clone non-empty: reset fresh clones again if one ever does.
- **Global teardown** drops every database of the run and fails if any remain. Every name the harness creates or drops must match `workaholyx_test_<8 hex>_...`, so it cannot touch another database.

### Schema tests and fixtures

The database schema has its own integration specs in `apps/api/test/integration/schema/`, one per domain (identity, workspaces, memberships, invitations, cards, card changes, card history, comments, attachments, disputes, deletion and notifications, receipts and jobs), plus `card-subtree.int-spec.ts` (the purge of a card and its subtree), `indexes.int-spec.ts` (every index by name) and `erd-schema.int-spec.ts` (the schema against the ERD manifest, section 5). They run in the `integration` project:

```sh
pnpm --filter @workaholyx/api test --selectProjects integration --testPathPatterns schema
```

- **Raw SQL, not Prisma.** A schema test inserts rows with SQL through a raw `pg` connection, because with Prisma's driver adapter the SQLSTATE is nested and the constraint name is not reliable. `test/support/schema.ts` gives `openSchemaSession(db)`: `expectViolation(sql, params, { code, constraint })` (or `message` for a trigger) fails unless PostgreSQL rejects the statement with exactly that SQLSTATE and constraint or message, and catalog readers (`columns`, `constraints`, `indexes`, `triggers`, `enumValues`) return plain objects. Each constraint has one write PostgreSQL rejects and one it accepts; a deferrable object is also checked in the catalog.
- **Fixtures.** `test/support/fixtures.ts` has one `insert<Entity>` function per ERD entity (`insertUser`, `insertOrganization`, `insertWorkspace`, `insertCard`, `insertCardChange`, `insertAttachment`, `insertDisputeCase`, `insertNotification`, `insertJob`, and so on). Each fills only what the schema needs, generates its UUIDv7 key with the application's generator, accepts overrides, takes any `pg` client (`schema.client`, or a client inside a transaction) and returns the ID. `insertCardSubtree` builds a whole card with one row in every table of its subtree.
- **Services.** The schema specs need the Compose stack like every integration spec. Each Jest worker has its own database, and `db.reset()` empties it between tests.

### Evidence rules

What a test may claim depends on what it ran against:

- A claim about a **database guarantee** (a constraint, a lock, isolation, a trigger) needs a **real PostgreSQL** test. No SQLite, and no mocked ORM or transaction.
- A claim about **concurrency or interleaving** needs explicit barriers (next section) and proof from PostgreSQL that one transaction waits for another, using `pg_locks` or `pg_stat_activity`, plus an inspection of the committed state. Two parallel promises, arbitrary sleeps, mocked transactions, or a 2xx response do not count.
- A claim about an **external effect** (S3, email) needs fault injection: a closed port, a server that accepts and never answers, a stopped dependency. A claim about user-visible recovery needs a real browser test.
- Never weaken, skip or retry a failing test to get green. A flaky test is a defect. Change an existing test's expected result only when a design document says it is wrong.

Test files that exercise a failing dependency do it without stopping a Compose service: PostgreSQL loss is simulated with `ALTER DATABASE ... ALLOW_CONNECTIONS false` plus `pg_terminate_backend`, then restored.

**Source:** `apps/api/jest.config.ts`, `apps/api/test/integration/global-setup.ts`, `global-teardown.ts`, `database.ts`, `apps/api/test/support/` (`schema.ts`, `fixtures.ts`, `accounts-app.ts`, `governance-app.ts`, `operations-app.ts`, `card-paths.ts`, `api-process.ts`, `google-id-tokens.ts`, `mailpit.ts`), `apps/api/test/integration/schema/`, `apps/api/test/e2e/lock-paths.e2e-spec.ts`, `apps/api/test/e2e/notifications.e2e-spec.ts`, `apps/api/test/e2e/notifications-written.e2e-spec.ts`, `system-design.md` §4.8.3 and §9.2.

### Load test (V-13)

`apps/api/load/` holds the tools of the V-13 load verification (System Design §9.2): `dataset.ts` builds a reproducible dataset through the API, `driver.ts` runs 15 simulated users against it and prints the report, `measure.ts` holds the latency and sample arithmetic. They run with Node's type stripping (`pnpm --filter @workaholyx/api run load ...`), need no build and add no package. They refuse any target that is not on this machine: V-13 never runs against a deployed host.

**The stack** is `deploy/compose.yml` with `compose.local.yml` and `compose.load.yml`: locally built images, MinIO, Mailpit (the build reads the verification and invitation emails from it), Caddy, the API, the worker and PostgreSQL each limited to `cpus: 2` (the two vCPUs of the t4g.small; their sum can pass two, and the report flags it; MinIO and Mailpit stand in for services outside the host, have no CPU limit and are not counted against two cores), the memory limits of `compose.yml`, and Caddy on `127.0.0.1:8080` with `Caddyfile.load` (plain HTTP, every route forwarded, a per-user client address). CPU burst credits are not modelled.

```bash
cd deploy
LOAD_ENV=$(mktemp)    # fake values only; compose.yml needs them to interpolate
cat >"$LOAD_ENV" <<'EOF'
RELEASE_SHA=0000000000000000000000000000000000000000
API_DIGEST=sha256:0000000000000000000000000000000000000000000000000000000000000000
MIGRATE_DIGEST=sha256:0000000000000000000000000000000000000000000000000000000000000000
POSTGRES_PASSWORD=loadDbPasswordNotSecret0001
SITE_ADDRESS=localhost
S3_REGION=us-east-1
S3_BUCKET_ATTACHMENTS=workaholyx-attachments-load
S3_BUCKET_OPERATIONS=workaholyx-operations-load
EMAILED_TOKEN_KEYS=1:d29ya2Fob2x5eC1sb2FkLXRva2VuLWtleS0xLW5vdC1hLXNlY3JldA
EOF
load() { docker compose -p workaholyx-load -f compose.yml -f compose.local.yml -f compose.load.yml --env-file "$LOAD_ENV" "$@"; }
(cd .. && docker buildx build --load -f apps/api/Dockerfile -t workaholyx-api:load . \
  && docker buildx build --load -f apps/api/Dockerfile --target migrate -t workaholyx-migrate:load .)
load up -d --wait postgres
load --profile migrate run --rm -T --no-deps migrate
load up -d minio && load up -d --wait caddy api worker mailpit
```

The load stack shares no volume with the development stack, and its Mailpit (`127.0.0.1:18025`) has its own port. Mailpit runs in the worker's network namespace and the worker reaches it as `localhost`, because the worker requires STARTTLS for any other SMTP host; recreating the worker therefore recreates Mailpit. `docker compose -p workaholyx-load ps` must show every service `healthy` before the build. Stop the load stack before the smoke test or any other stack built on `compose.yml` starts: each project creates its own `edge` network with the same subnet, so the second one to start cannot create it. Run nothing else on the machine during a V-13 run (the report prints the load average at the start and the end); a busy machine makes the figures meaningless.

**Build and drive:**

```bash
pnpm --filter @workaholyx/api run load dataset --label a      # prints the plan hash and the read-back shape hash
pnpm --filter @workaholyx/api run load run --label a --users 3 --duration 120 --warmup 0     # the dry run
pnpm --filter @workaholyx/api run load run --label a --duration 900 --warmup 120             # the V-13 run
```

`dataset` writes its state (IDs, fake addresses) to `$LOAD_STATE_DIR`, default `<tmpdir>/workaholyx-load/<label>.json`. The label makes the accounts unique, so the same seed can be built twice in one database: the plan hash and the shape hash must then be equal, and `shapeMatchesPlan` must be `true`. A dry run with fewer than 15 users stalls its workflow steps after a few minutes: the cards wait in review for reviewers who are not running. `--drop-observer <n>` closes the socket of user `n` a quarter of the way into the measured time (at most 30 seconds in), to show that a change an observer never sees is counted as never observed: the other users' changes are then never observed by that user, and the report marks it as dropped on purpose.

**The dataset.** One organization, one workspace that requires review, one board, 15 users, 50 cards, a fixed seed. Users 0 to 4 are Workspace Owners (only owners create, edit and move cards), users 5 to 9 are members with reviewer eligibility, users 10 to 14 are members. Each user is the assignee of 3 or 4 cards and each card has one of the five reviewers. The cards are built to To Do (40%), In Progress (30%), Awaiting Review (15%) and In Review (15%); they carry 1 to 3 comments each, and 12 cards carry one text file of 16 KB to 256 KB. Every text is generated from a word list.

**The method of the V-13 run, fixed before it starts.**

- **Users and time.** 15 users, each with its own session, client address and one Socket.IO connection subscribed to the board. 2 minutes of warm-up (not counted), 15 minutes measured, then the writes stop and the run waits 10 seconds for the last observations.
- **Rates per user** (open loop, jittered 20% from the seed): 1 workflow step and 1 comment per minute, 2 reads of a card and its comment page per minute, 1 file upload every 5 minutes (16 KiB to 511 KiB), 1 file download every 2 minutes; each owner also makes 3 metadata edits and 2 moves per minute. The workflow steps cycle without ever finishing a card: start, submit, begin review, request revision, submit again. Every command is preceded by a read of its card; each board signal makes each user refetch the board summary once (signals that arrive during a refetch are merged into one more refetch). The board read an owner makes before a move only refreshes its snapshot: it is not an observation, so it cannot hide a signal that never arrived.
- **What the rates add up to.** About 40 summary-visible changes a minute (15 workflow steps, 15 edits and 10 moves), each with 14 eligible deliveries, so about 8,400 eligible deliveries in the measured time. Comments and files are background load: they do not change the board summary, so they are not measured as deliveries. The mix stays inside the rate limits (`card.write` 432 of 600 an hour for an owner, uploads 12 of 60, downloads 30 of 600), which a test checks.
- **The measure** (NFR-01, AC-15). A change starts when its command's answer is read, which is after COMMIT. It ends when a refetch of an observer completes and shows it: a card at or above the answered version, or a board revision at or above the answered one for a move. One clock on one machine, so there is no clock alignment error; the figures include the driver's own scheduling. The clock starts when the answer is read, so the time the answer took to travel back is not in the figure: the latency is a lower bound of the time from COMMIT to visible. A change an observer never sees is a failure, not a late delivery; the writer is not an observer of its change. Pass: at least 95% of the eligible deliveries within 2 seconds and none never observed.
- **Recorded beside it:** every 5 seconds the connections of `pg_stat_activity` by application, state and wait event, without the sampler's own connection (the API and the worker carry their own `application_name`), and `docker stats` of every service of the stack (CPU and memory). Pool wait is not measured as a time: the report gives the API's connections against its pool size (10, the pg driver's default) and the number of samples in which every one of them was in use, a saturation proxy (a request that arrives then waits for a connection); the time it waits would need instrumentation inside the API. Lock waits show by wait event. The most uploads and downloads in flight at once (`transfers`), and per observer (`observers`) the never-observed count, the socket disconnects with their reason, the revoked subscriptions and the board-read errors, so that a never-observed change can be told apart: an observer that lost its socket (the driver's fault), a board read that was still running when the wait ended (`refetchRunningAtEnd`; under overload that is a slow read, not a lost signal, so check `boardReadMs` and the API's CPU before blaming the signal path), or, when none of them applies, a signal the server never sent; the driver's own refusals by code (an `ORDER_STALE` of a move that raced another change is expected under contention and is reported, not hidden); the host, the Docker VM and the load average at the start and the end.

**Limits of the method.** It runs on a workstation with a Docker VM, not on the t4g.small: the numbers approximate the deployment topology and do not prove its capacity. TLS is not terminated, the browser is not measured (V-13 browser parts are not covered), and no result is claimed for more than one workspace or an unstable network (System Design §9.2).

**After the run: the query plans, two probes and a backup.** `docs/verification/v-13-load.md` is built from these. Run them from `apps/api` on the same stack and label, after the load (they write to the dataset and would disturb the measurement), one after the other:

```bash
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON load/explain.ts --label a [--runs 5]   # JSON: the 26 shapes of ERD Q-01 to Q-18
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON load/probes.ts history --label a        # page size of the card history, and one, 3 and 5 readers
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON load/probes.ts uploads --label <fresh>  # memory with four upload bodies held, and the fifth refused
```

`explain.ts` runs each query inside `BEGIN ... ROLLBACK` (ANALYZE executes the statement), prints the plans with text literals masked, and counts the rows of `jobs`, `operation_receipts` and `invitations` before and after to show nothing was left (the Q-16 shape inserts pending invitations in its transaction, so its index is not empty). Each shape uses the code's own batch sizes and horizons, which `explain.spec.ts` ties to the code. `probes.ts history` edits only cards that still accept an edit, reads the card's largest page of 25 changes (the route's largest `limit`) one reader at a time, then with 3 and 5 readers reading back to back for 10 seconds each while the container's memory is sampled; `probes.ts uploads` needs cards in To Do or In Progress with room for a file (a card that the run filled or moved on refuses), so give it a label built after the run. A refused upload attempt counts against the account's hourly limit; the probe uses five accounts for that reason. All three refuse an API address that is not on this machine; they work on the Compose project `workaholyx-load` only (there is no `--project` flag) and refuse a Docker client that does not point at a local socket, because their statements and container reads go through it.

For the backup during the load, run `deploy/backup.sh --project workaholyx-load --env-file "$LOAD_ENV"` about halfway through the measured time with an `aws` shim first on `PATH`: take the shim from section K16 of `deploy/smoke-test.sh` (it uploads to the MinIO container, which is `$(load ps -q minio)`, as `AWS_SHIM_MINIO`; give it `AWS_SHIM_LOG` and its own `TMPDIR`). Note the exit code, the seconds and the dump's size.

**Two API processes** (System Design §3.1; the deployed environment stays one process without Redis). `deploy/compose.scaling.yml`, added after `compose.load.yml` in the same project, scales `api` to two containers, adds Redis with a password on the database network (no published port) and gives both APIs a `REDIS_URL` with it; `Caddyfile.scaling` sends each request to either API and keeps a long-polling session on the API that opened it (`lb_policy cookie`). Add `REDIS_PASSWORD=<a fake value of letters and digits>` to the env file (it goes into the URL as written) and `-f compose.scaling.yml` to `load()`, then start Redis with the rest (`load up -d --wait redis caddy api worker mailpit`). The same dataset and driver run on it; `--transport polling` keeps every observer on long-polling, the transport whose sessions live in one process (the default, `websocket`, is the V-13 run's). Caddy appends each Socket.IO request with the upstream that served it to `/data/socket-access.log` in its container (cookies redacted); the file outlives a recreate of Caddy, so empty it just before the measured run (`docker exec workaholyx-load-caddy-1 sh -c ': > /data/socket-access.log'`). After the run, this shows the status of the polls, that no session reached two processes and that both held sessions. The handshake carries no `sid`, so a session misrouted on its first poll shows on one process only: a `400` among the `sid` requests is the misrouting signal, and a clean run has none (a `499` is a poll the client closed when the run ended):

```bash
docker exec workaholyx-load-caddy-1 cat /data/socket-access.log | jq -s -c '[.[] | select(.request.uri | test("sid=")) | {sid: (.request.uri | capture("sid=(?<s>[^&]+)").s), up: .upstream, status}] | {statuses: (group_by(.status) | map({(.[0].status | tostring): length}) | add), sessions: (group_by(.sid) | map(map(.up) | unique) | {count: length, onTwoProcesses: map(select(length > 1)) | length, perProcess: (map(.[0]) | group_by(.) | map({(.[0]): length}) | add)})}'
```

`LB_POLICY=round_robin load up -d caddy` is the negative control: the polls of a session then alternate between the processes, the one that did not open it answers 400, and the driver cannot connect. Recreate Caddy without the variable afterwards. The API figures of the report's `database` part cover both processes together: they share one `application_name`. Every in-memory limit (rate windows, sockets per account, upload and download slots) is counted by each process on its own (System Design §7.1), so a client whose requests reach both APIs gets up to twice each limit; a deployment with more than one API process must share these counters or accept that multiple.

**Stop the stack** when done: `load down --remove-orphans` removes the containers and the networks of this project (`-p workaholyx-load`) and keeps its volumes; a new dataset label then builds on the old data without a clash. Removing the volumes (`down -v`) deletes data and needs the project owner's approval each time: ask for it, never run it on your own. Never run these commands with another project name, and do not run any of them on the host.

## 7. The barrier helper

`apps/api/test/support/barrier.ts` forces an exact interleaving of two transactions. The transaction helper exposes three named hook points inside every transaction: `beforeLock` (after the lock-order check, before the lock statement), `afterLock` (rows are locked) and `beforeCommit` (work done, before COMMIT). The barrier pauses a transaction at one of them until the test releases it. There are no hooks outside tests.

Pattern, which every concurrency test uses:

1. `installBarrier()` and create checkpoints, each matched by the `label` passed to `runInTransaction` (and optionally attempt, lock level and table).
2. Start transaction A and `await` its checkpoint's `reached`: A now holds its lock and is paused before COMMIT.
3. Start transaction B, let it reach its own checkpoint, release it so it sends its lock statement.
4. `waitUntilBlocked(prisma, pid)` reads PostgreSQL until B's backend is waiting, and returns `blockingPids`. Assert that they name A's backend. This is the proof that B waits; timing is not.
5. Release A. Await both, then assert the committed state with a fresh query.
6. `afterEach(() => barrier.restore())`.

Limits: Prisma rolls back an interactive transaction after 5 s, so do not hold one longer. Only one barrier can be installed at a time. A full usage example is in the comment at the top of `barrier.ts`; the self-test is `test/integration/interleaving.int-spec.ts`.

**Source:** `apps/api/test/support/barrier.ts`, `apps/api/src/common/database/transaction.ts`, ADR-0002, `system-design.md` §4.8.3.

## 8. Response envelope and validation

### Transactions and locks

Business writes run in `runInTransaction(prisma, async ({ tx, lockRows, afterCommit }) => { ... }, { label })` (`common/database/transaction.ts`): READ COMMITTED, with row locks taken only through `lockRows(level, table, ids, mode)`. IDs are sorted before locking. The lock order is organization, workspace, board, card, entity, top-down. A request that goes back up, or upgrades `SHARE` to `UPDATE` at a level, throws `LockOrderError` before any SQL is sent. A deadlock is logged as an error (event `transaction.deadlock`, section 9) and the transaction is retried once. `afterCommit` callbacks run only after COMMIT succeeds. Never write ad hoc `FOR UPDATE` or `FOR SHARE`.

### The envelope

Every JSON response from the API has the same shape (defined in `packages/contracts/src/envelope.ts`):

```text
{ data, meta, errors, code, status }
```

- `status` repeats the HTTP status.
- `code` is `OK` on success (a command recorded as an objection, a conflict or a manual dispute, answers 200 with `DISPUTE_RECORDED`, the `RECORDED_CODE` of `packages/contracts/src/envelope.ts`: not an error code, `errors` null), otherwise a stable error code from `ERROR_HTTP_STATUS` in `packages/contracts/src/errors.ts`. Generic: `VALIDATION_ERROR` (400), `UNAUTHENTICATED` (401), `FORBIDDEN` (403), `NOT_FOUND` (404), `INTERNAL_ERROR` (500). Identity: `INVALID_CREDENTIALS` (401), `EMAIL_NOT_VERIFIED` and `PASSWORD_RESET_REQUIRED` (403), `TOKEN_INVALID` (400), `EMAIL_ALREADY_REGISTERED`, `EMAIL_ALREADY_VERIFIED`, `PASSWORD_ALREADY_SET`, `PASSWORD_NOT_SET`, `GOOGLE_ALREADY_LINKED` and `GOOGLE_ACCOUNT_IN_USE` (409), `RATE_LIMITED` (429). Governance: `INVITATION_EMAIL_MISMATCH` and `READMISSION_NOT_ALLOWED` (403), `LAST_OWNER`, `ALREADY_HAS_ROLE`, `MEMBERSHIP_DEACTIVATED`, `MEMBERSHIP_STATE_CONFLICT` and `WORKSPACE_NOT_ACTIVE` (409). Workspaces and boards: `REVIEW_POLICY_LOCKED`, `STATUS_LABEL_TAKEN`, `BOARD_ARCHIVED`, `BOARD_NOT_ARCHIVABLE` and `BOARD_NOT_ARCHIVED` (409). Operations: `OPERATION_EXPIRED` (400), `OPERATION_ID_REUSED` and `OPERATION_NOT_APPLIED` (409). Cards: `ASSIGNMENT_INVALID`, `CARD_TRANSITION_NOT_ALLOWED`, `STALE_REFRESH`, `CARD_FIELDS_LOCKED`, `CARD_UNCHANGED`, `ASSIGNMENT_ON_HOLD`, `REPLACEMENT_NOT_ALLOWED` and `ORDER_STALE` (409; section "Card routes"). Disputes: `CONTEXT_INVALID` and `EVIDENCE_INVALID` (400), `NOT_CASE_HANDLER` (403), `STALE_FINAL`, `CONTEXT_EXPIRED`, `CARD_UNDER_CASE`, `CARD_DELETION_PENDING`, `CARD_BEING_DELETED`, `DELETION_NOT_ALLOWED`, `DISPUTE_TARGET_INVALID`, `CASE_ALREADY_CLAIMED`, `CASE_CLOSED`, `TRANSFER_TARGET_INVALID`, `PREVIEW_STALE` and `RESOLUTION_NOT_APPLICABLE` (409; section "Dispute and case routes"). Clients: `CLIENT_OUTDATED` (409; section "Requests: HTTP setup, origin check and rate limits").
- `errors` is `null` on success, or an array of `{ code, field, message }`. `data` is `null` on failure.
- `meta` appears only on paginated lists: `{ nextCursor, hasMore, limit }`. Pagination is cursor-based, with no page number or total.
- The request ID is the `X-Request-Id` response header, never an envelope field. Socket events and file downloads do not use the envelope.

Handlers return plain data; the global `EnvelopeInterceptor` wraps it. A handler that returns something already shaped like an envelope fails. List handlers return `cursorPage(items, meta)`. A handler that recorded a command as an objection returns `recorded(data)`, which the interceptor answers with `DISPUTE_RECORDED` (`commandEnvelopeSchema` in the contracts). Return application DTOs, never ORM records.

Errors become envelopes in the global `HttpExceptionFilter`. It never forwards an exception's message, stack, cause or body: it uses fixed messages per code, and an unsupported status becomes a generic 500. A domain error is `throw new ApiException('<CODE>')`: the filter answers with that code, its status from `ERROR_HTTP_STATUS` and a fixed message. A second argument, `new ApiException('<CODE>', 'body.field')`, names the one request field the refusal is about; it becomes `errors[].field` (never a value), and a stored refusal keeps it. A plain Nest `HttpException` maps only 400, 401, 403 and 404 to the generic codes, and every other status (429 included) to a 500. The health routes are the exception to the envelope (see [section 10](#10-health-readiness-and-jobs)).

### Validation

A global `ZodValidationPipe` validates body, query and params against the Zod schema the route declares, and passes the **parsed output** to the handler:

```ts
@Post()
create(@Body({ schema: createCardSchema }) body: CreateCardDto) { ... }

@Get(':id')
get(@Param('id', { schema: idSchema }) id: string) { ... }
```

A body, query or param without a schema is a programming error and throws, so no route receives unvalidated input. A failure returns 400 `VALIDATION_ERROR` with one item per failed field. `field` is the path with a prefix, `body.`, `query.` or `params.`, for example `body.title`. Schemas live in `packages/contracts`, and text limits use `limitedText(max)` with the constants from §6.2, never a copied number.

### Requests: HTTP setup, origin check and rate limits

- **HTTP setup** (`configureApp`, shared by `main.ts` and the e2e tests): `trust proxy` from `TRUSTED_PROXY_ADDRESSES` (section 4), no `X-Powered-By` header, and `Cache-Control: no-store` on every response unless a route sets its own. A body is limited to 100 kb and parsed before any guard, so a body that is not JSON gets 400 `VALIDATION_ERROR` on every route.
- **Origin check** (`OriginGuard`, global, before authentication, `@Public()` routes included): every method except `GET` and `HEAD` is refused with 403 `FORBIDDEN` when it sends an `Origin` other than `PUBLIC_ORIGIN` (compared exactly) or a `Sec-Fetch-Site` other than `same-origin` or `none`. A request with neither header passes. No CORS header is ever sent.
- **Client version** (`ClientVersionGuard`, global, after the per-IP limits and before the session guard, `@Public()` routes included; System Design §6.1, D-10): a client sends `X-Client-Version: <integer>` (`CLIENT_VERSION_HEADER` and `CLIENT_VERSION` in `packages/contracts/src/client-version.ts`) on every request. On every method except `GET` and `HEAD`, a version below `MIN_CLIENT_VERSION` is refused with 409 `CLIENT_OUTDATED`, signed in or not and before any lookup, and a value that is not a positive integer (a sign, a point, a leading zero, a repeated header) with 400 `VALIDATION_ERROR` on `headers.x-client-version`. A missing header counts as current, so a script or a test without it is never refused. `GET`, `HEAD`, the socket (its handshake and its long-polling requests, which never pass through the guards) and `POST /operations/:operationId/reconcile` ignore the header, so an outdated tab still reads, keeps its draft and reconciles its unknown operations before it reloads (System Design §6.1); a command opened to outdated clients carries `@AllowOutdatedClient()`, and only reconciliation does. On `CLIENT_OUTDATED` the client stops sending commands, reconciles any operation whose answer it lost, shows the "Client outdated" banner (design.md §5.2), keeps the draft and offers a reload; it never retries the command. Raise `CLIENT_VERSION` with a change a running client cannot follow, and `MIN_CLIENT_VERSION` when the API stops accepting older clients' commands. The refusal counts against a route's per-IP limit. If CORS is ever enabled, the header must be in its allow-list.
- **Rate limits** (`common/http/rate-limit.ts`; System Design §7.1): fixed windows in memory, per process, reset on restart, at most 100 000 windows (a new key on a full map evicts the oldest). `@RateLimit({ name, by, limit, windowSeconds })` on a route or a controller; marks add up, a controller's marks apply with its methods'. `by: 'ip'` is counted in a global guard after the origin check and before the session guard, so a 401 counts; `by: 'account'` (the user ID, shared by every session of the user) after every guard and before body validation, so an invalid body counts. A service limits by another key: it injects `RateLimiter` (one per process, provided by the global `RateLimitModule`) and calls `consume(name, key, limit, windowSeconds)` with a limit declared once at module load with `declareRateLimit`; an email is passed as its SHA-256 in base64url, so a key is at most 64 characters (see `LOGIN_EMAIL_LIMIT` in `accounts.service.ts`). A name declared twice with different values stops the start. A refusal is 429 `RATE_LIMITED` with `Retry-After` in seconds and one `rate_limit.refused` line naming the limit, never the key. The IP key: an IPv4 address as it is, an IPv4-mapped IPv6 address as its IPv4 form, any other IPv6 address as its /64, and anything else as one shared key `invalid-ip`.

### Accounts and sessions

- **Route marks** (`common/http/route-access.ts`): the global `SessionGuard` fails closed. A route needs a session whose email is verified unless it is marked `@Public()` (no session; the cookie is not read at all) or `@AllowUnverified()` (a session, verified or not). A mark on the controller or the method applies; test-only controllers need marks too. Handlers read the signed-in user with `@CurrentUser()`, which throws on a route without a session.
- **Session guard:** no valid session is 401 `UNAUTHENTICATED`; an unverified email on an unmarked route is 403 `EMAIL_NOT_VERIFIED`, after the 401 check. A session cookie sent twice (also across two `Cookie` headers) counts as none. The lookup and the touch are single statements of their own, before the handler's work.
- **Cookie:** `__Host-workaholyx-session`, an opaque 32-byte token in base64url, with `Path=/; HttpOnly; Secure; SameSite=Lax` and `Max-Age` up to the session's absolute expiry. The server stores only its SHA-256. Sign-in sets it; only logout clears it.
- **Sessions** (`sessions.ts`, System Design §6.2): absolute expiry 30 days, idle expiry 7 days, both in database time (`now()`), never the process clock. `lastSeenAt` moves at most once per hour. Every sign-in creates a session and revokes the valid one the request presented, whoever owns it; a Google link replaces the presented session; a password change revokes the user's other sessions; a reset revokes all of them and starts none; logout revokes the current one.
- **Passwords** (`passwords.ts`): Argon2id from `node:crypto` (m = 19456 KiB, t = 2, p = 1, 16-byte salt, 32-byte hash), stored as a PHC string; the password is NFKC-normalized, then UTF-8 encoded, an encoding that is permanent. An unknown email is checked against a dummy hash, so it costs the same work. Sign-in verifies the password before its transaction, then holds the user row `FOR SHARE` until COMMIT and verifies again if the hash changed meanwhile, so a concurrent credential change either waits or is seen.
- **Emailed and link tokens** (`auth-tokens.ts`): purpose-bound (`EMAIL_VERIFICATION` 24 hours, `PASSWORD_RESET` 1 hour, `GOOGLE_LINK` 10 minutes), single use through one conditional `UPDATE`, stored only as a verifier. Earlier tokens stay valid until they expire, except that a successful reset or a password change consumes the user's other reset tokens.

### Account routes

Every route below also gives 400 `VALIDATION_ERROR` (with field paths), 403 `FORBIDDEN` (origin) and 429 `RATE_LIMITED`.

| Route | Access | Success | Errors | Limit (requests per window) |
| --- | --- | --- | --- | --- |
| `POST /auth/register` | `@Public()` | 201, the current user; a session | 409 `EMAIL_ALREADY_REGISTERED` | `auth.register.ip` 10 per 3600 s |
| `POST /auth/login` | `@Public()` | 200, the current user; a session | 401 `INVALID_CREDENTIALS` (wrong password, unknown email, no password); 403 `PASSWORD_RESET_REQUIRED` (only after a correct password) | `auth.login.ip` 30 per 600 s; `auth.login.email` 10 per 600 s per address |
| `POST /auth/logout` | `@AllowUnverified()` | 204; the cookie cleared | 401 | none |
| `GET /me` | `@AllowUnverified()` | 200 `{ id, name, email, emailVerified, hasPassword, googleLinked }` | 401 | none |
| `POST /auth/email-verification/confirm` | `@Public()` | 204 | 400 `TOKEN_INVALID` | `auth.email-verification.confirm.ip` 30 per 600 s |
| `POST /me/email-verification` | `@AllowUnverified()` | 202 | 401; 409 `EMAIL_ALREADY_VERIFIED` | `me.email-verification.account` 5 per 3600 s |
| `POST /auth/password-reset` | `@Public()` | 202, the same for every address; an email only for an account with a password | none | `auth.password-reset.ip` 10 per 3600 s; `auth.password-reset.email` 5 per 3600 s per address |
| `POST /auth/password-reset/confirm` | `@Public()` | 204; every session revoked, none started | 400 `TOKEN_INVALID` | `auth.password-reset.confirm.ip` 10 per 600 s |
| `PUT /me/password` | verified | 204; the other sessions revoked | 401 `INVALID_CREDENTIALS` (current password); 403 `PASSWORD_RESET_REQUIRED`; 409 `PASSWORD_NOT_SET` | `me.password.account` 10 per 3600 s, shared with `POST /me/password` |
| `POST /me/password` | verified | 204 | 409 `PASSWORD_ALREADY_SET` | `me.password.account` |
| `POST /auth/google` | `@Public()` | 201 for a new account, 200 for an existing one; a session | 401 `INVALID_CREDENTIALS` (invalid ID token, or no usable email at sign-up); 409 `EMAIL_ALREADY_REGISTERED` | `auth.google.ip` 30 per 600 s |
| `POST /me/google-link/start` | verified | 200 `{ nonce, expiresAt }` | 409 `GOOGLE_ALREADY_LINKED` | `me.google-link.account` 20 per 3600 s, one counter with `POST /me/google-link` |
| `POST /me/google-link` | verified | 200, the current user; the presented session replaced | 401 `INVALID_CREDENTIALS` (ID token); 401 `UNAUTHENTICATED` (session revoked meanwhile); 400 `TOKEN_INVALID` (nonce); 409 `GOOGLE_ALREADY_LINKED`; 409 `GOOGLE_ACCOUNT_IN_USE` | `me.google-link.account` |

"Verified" means a session whose email is verified: 401 without a session, 403 `EMAIL_NOT_VERIFIED` with an unverified one.

**Request bodies** (strict objects from `packages/contracts/src/dto/identity.ts`: an unknown field is a 400; the field rules are in section 2):

| Route | Body |
| --- | --- |
| `POST /auth/register` | `{ name, email, password }`: `name` 1 to 100 code points (`TEXT_LIMITS.userName`), `email` the email rule, `password` the new-password rule |
| `POST /auth/login` | `{ email, password }`: `password` a presented password |
| `POST /auth/email-verification/confirm` | `{ token }`: an emailed token |
| `POST /auth/password-reset` | `{ email }` |
| `POST /auth/password-reset/confirm` | `{ token, newPassword }` |
| `PUT /me/password` | `{ currentPassword, newPassword }`: `currentPassword` a presented password |
| `POST /me/password` | `{ newPassword }` |
| `POST /auth/google`, `POST /me/google-link` | `{ idToken }`: a Google ID token |
| `POST /auth/logout`, `GET /me`, `POST /me/email-verification`, `POST /me/google-link/start` | none; a body is not read |

**Google.** The API verifies a Google ID token itself (`jose`, RS256 only, Google's published keys, both issuer forms, the audience equal to `GOOGLE_CLIENT_ID`, expiry with no clock tolerance); a key endpoint failure is a 500, not a 401. A link binds the token's `nonce` to a `GOOGLE_LINK` token of the signed-in user. Without `GOOGLE_CLIENT_ID` the three Google routes answer 404 `NOT_FOUND` after the global checks (origin, per-IP limit, session) and before the body is validated; a body that is not JSON still gets 400. Sign-up sets the email as verified only when Google is authoritative for it (`email_verified` true and a `@gmail.com` address or an `hd` claim); otherwise it sends a verification email. Known limits, open design questions: a stolen session can link the thief's Google account, and the link survives a password reset (there is no unlinking); an account made by Google sign-up has no password, so a password reset cannot recover it.

### Organization, invitation and membership routes

Every route needs a verified session (401, then 403 `EMAIL_NOT_VERIFIED`) and also gives 400 `VALIDATION_ERROR`, 403 `FORBIDDEN` (origin) and 429 `RATE_LIMITED` where it has a limit. The organization or workspace comes from the path, never from a body; a path ID that is not a UUID is a 400 with the field `params.<name>`, and an ID of another organization or workspace is a 404. Lists are cursor pages (`?limit=` 1 to 100, default 50, `?cursor=`).

| Route | Who | Success |
| --- | --- | --- |
| `POST /organizations` | any verified user | 201, the organization; the caller is its `OWNER` |
| `GET /organizations` | any verified user | 200, a page of the organizations where the caller has a current (`ACTIVE` or `DEACTIVATED`) episode, each with the caller's membership |
| `GET /organizations/:organizationId` | organization member | 200, the organization and the caller's membership |
| `PATCH /organizations/:organizationId` | Organization Owner | 200, the organization (name, description; `description: null` clears it) |
| `GET /organizations/:organizationId/members` | Organization Owner | 200, a page of current episodes with name and email |
| `POST /organizations/:organizationId/invitations` | Organization Owner | 201, a new invitation, or 200 with the pending one for the same address and role |
| `GET /organizations/:organizationId/invitations` | Organization Owner | 200, a page of the pending invitations of the organization and its workspaces |
| `POST /organizations/:organizationId/invitations/:invitationId/cancel` | Organization Owner | 200, the invitation `CANCELLED` |
| `POST /organizations/:organizationId/invitations/:invitationId/resend` | Organization Owner | 201, the replacement; the old one `SUPERSEDED` |
| `POST /workspaces/:workspaceId/invitations` (and `GET`, `…/cancel`, `…/resend`) | Workspace administrator | As the organization routes, for this workspace's invitations only |
| `POST /invitations/accept` | the invited address, verified | 200 `{ organizationId, workspaceId, role, outcome }`, `outcome` `JOINED` (a new episode) or `PROMOTED` (`MEMBER` to `OWNER` in the current episode) |
| `GET /me/invitations` | any verified user | 200, a page of pending invitations to the caller's own address, without token or inviter |
| `POST /organizations/:organizationId/members/:membershipId/remove` (`deactivate`, `reactivate`) | Organization Owner | 200, the member in its new state (`ENDED`, `DEACTIVATED`, `ACTIVE`) |
| `POST /organizations/:organizationId/leave` | organization member | 204 |
| `GET /workspaces/:workspaceId/members` | workspace reader | 200, a page of current workspace episodes, with name and no email |
| `POST /workspaces/:workspaceId/members/:membershipId/remove` (`deactivate`, `reactivate`) | Workspace administrator | 200, the workspace member in its new state |
| `POST /workspaces/:workspaceId/leave` | workspace member | 204 |

**Who may act, and the wrong-actor answers** (`access.ts`):

- **Organization member** or **Organization Owner:** an `ACTIVE` episode, with the `OWNER` role for an owner. No current episode (never a member, or ended): 404 `NOT_FOUND`, so the organization's existence is not revealed. A `DEACTIVATED` episode, or a `MEMBER` where an owner is needed: 403 `FORBIDDEN`.
- **Workspace administrator:** an active Organization Owner, or an effective Workspace Owner (an `OWNER` workspace episode that is `ACTIVE`, with an `ACTIVE` organization episode). **Workspace reader:** an effective workspace member of any role, or an active Organization Owner without joining. No current organization episode, or no workspace episode and no Organization Owner grant: 404. A `DEACTIVATED` episode at either level, or a `MEMBER` where an administrator is needed: 403. An active Organization Owner passes whatever their own workspace episode is (`MEMBER` or `DEACTIVATED` included); only leave, which acts on that episode, answers 403 when it is `DEACTIVATED`. Being Workspace Owner of another workspace of the same organization grants nothing.
- **Commands on a member:** the target episode must be current in the path's scope (404 otherwise); acting on one's own episode is 403 (leave instead); a target already in the asked state is 409 `MEMBERSHIP_STATE_CONFLICT`. Leave with no current episode is 404, with a `DEACTIVATED` one 403.
- **Last owner:** a command or leave that would leave the organization, or an `ACTIVE` workspace, without another effective active owner is 409 `LAST_OWNER`. Pending invitations and `DEACTIVATED` owners do not count; a workspace that is still `PENDING_ACTIVATION` has no owner to keep.
- **Cascade:** removing or leaving an organization episode ends every current workspace episode of that user in the organization (end reason `ORGANIZATION_ENDED`, event `ENDED_BY_ORGANIZATION`); deactivating it leaves the workspace episodes as they are, but none is effective while the organization episode is `DEACTIVATED`. A workspace command never changes the organization episode.
- **Invitations of an inviter who lost authority** become `INVALIDATED` in the same transaction, which is final: a reactivation restores none. Remove, deactivate or leave at organization scope: every pending invitation the user issued in the organization, workspace invitations included. At workspace scope: the user's pending invitations of that workspace only, and none if the user is an active Organization Owner.

**Invitations.** Issue refuses 409 `ALREADY_HAS_ROLE` when the address already holds an `ACTIVE` episode of the scope with that role or `OWNER`, and 409 `WORKSPACE_NOT_ACTIVE` for a `MEMBER` invitation to a workspace that is still `PENDING_ACTIVATION` (only an `OWNER` invitation can be issued before its first owner joins). A workspace invitation is 403 `READMISSION_NOT_ALLOWED` when the recipient's latest organization episode ended as `REMOVED` and the inviter is not an active Organization Owner; this is checked again at resend and at acceptance. The duplicate rule returns a pending invitation whoever issued it: an Organization Owner who issues to a removed person who still holds a Workspace Owner's pending invitation gets that one back (200, its `inviterUserId` the Workspace Owner's, no new email), and it still answers 403 at acceptance. To readmit the person, the Organization Owner resends it: the replacement is theirs and can be accepted. Cancel and resend answer 404 for an invitation that is not `PENDING` or has expired, and for a workspace invitation sent to the organization route. A token is valid for 7 days.

**Acceptance** (`POST /invitations/accept`, body `{ token }`). The token decides the scope. 400 `TOKEN_INVALID` for an unknown token or an invitation that is not `PENDING` (accepted, cancelled, superseded, invalidated) or has expired, and when the inviter no longer has authority (the invitation then becomes `INVALIDATED`); 403 `INVITATION_EMAIL_MISMATCH` when the caller's verified email is not the invited address; 409 `MEMBERSHIP_DEACTIVATED` when the caller's episode of the scope, or for a workspace invitation their organization episode, is `DEACTIVATED`; 409 `ALREADY_HAS_ROLE` when there is nothing to grant. A workspace invitation creates a `MEMBER` organization episode first when the caller has none, and accepting an `OWNER` invitation activates a `PENDING_ACTIVATION` workspace.

**Limits** (per account): `organizations.create` 10 per 3600 s; `invitations.send` 30 per 3600 s, one counter for issue and resend at both scopes; `invitations.accept` 20 per 600 s; `governance.write` 120 per 3600 s, shared by `PATCH /organizations/:organizationId`, cancel, and every member command and leave at both scopes. Reads are not limited.

### Workspace and board routes

The same rules as above (verified session, validation, path IDs, tenant boundary, cursor pages). A workspace or board ID of another organization is a 404, and so is a pending workspace for anyone but an Organization Owner. **Workspace reader** is as in the list above. **Workspace Owner** below means an effective Workspace Owner only: an active Organization Owner without that role reads but gets 403 on every write (FR-06, FR-41), and a `MEMBER` gets 403.

| Route | Who | Success |
| --- | --- | --- |
| `POST /organizations/:organizationId/workspaces` | Organization Owner | 201, the workspace: `PENDING_ACTIVATION`, review off, the six status labels, `timezone` default `UTC`. The creator gets no workspace episode; the workspace becomes `ACTIVE` when a first `OWNER` invitation is accepted |
| `GET /organizations/:organizationId/workspaces` | organization member | 200, a page in workspace ID order: an Organization Owner sees every workspace, pending ones included; any other member only the workspaces where they hold a current episode (`DEACTIVATED` ones show their status) |
| `GET /workspaces/:workspaceId` | Workspace reader | 200, the workspace with its six labels, `reviewPolicyLocked` and the caller's workspace membership or null |
| `PATCH /workspaces/:workspaceId` | Workspace Owner | 200, the workspace: `name`, `description`, `timezone` (an IANA name, returned canonical: `US/Pacific` is `America/Los_Angeles`) and `reviewRequired`, at least one. After the first card a `reviewRequired` that differs from the stored value is 409 `REVIEW_POLICY_LOCKED` and nothing is written. A timezone change moves no deadline (FR-38) |
| `PATCH /workspaces/:workspaceId/status-labels` | Workspace Owner | 200, the six labels; body `{ labels: { <status>: name } }`, at least one. 409 `STATUS_LABEL_TAKEN` when two of the six would be equal after trimming and lower-casing |
| `POST /workspaces/:workspaceId/members/:membershipId/grant-reviewer` (and `revoke-reviewer`) | Workspace Owner | 200, the workspace member with `reviewerEligible` changed. 409 `MEMBERSHIP_STATE_CONFLICT` when nothing would change; grant to a `DEACTIVATED` episode is 409 `MEMBERSHIP_DEACTIVATED`; an ended episode or one of another workspace is 404 |
| `POST /workspaces/:workspaceId/boards` | Workspace Owner | 201, the board (`ACTIVE`, revision 0) |
| `GET /workspaces/:workspaceId/boards` | Workspace reader | 200, a page in board ID order, `ACTIVE` and `ARCHIVED` boards with their status |
| `GET /workspaces/:workspaceId/deletion-records` | Workspace Owner or Organization Owner | 200, a page of the cards purged from the workspace, newest first (`deletedAt`, then `cardId`, both descending): `cardId`, `deletedBy` (`userId` and the current display name) and `deletedAt`. IDs and times only: nothing of the card survives its purge. The cursor is the `cardId` of a record of this workspace, which is never deleted; any other cursor is 400 `VALIDATION_ERROR`. A caller outside the workspace is 404, a member who is not an owner 403 (`requireWorkspaceAdministrator`). Reads are not limited |
| `PATCH /boards/:boardId` | Workspace Owner | 200, the board: `name`, `description`, at least one. 409 `BOARD_ARCHIVED` on an archived board. The workspace and the organization come from the stored board, never from the request |
| `POST /boards/:boardId/archive` | Workspace Owner | 200, the board with `status` `ARCHIVED`, `archivedAt`. No body, no operation ID. See "Archive and restore" below |
| `POST /boards/:boardId/restore` | Workspace Owner | 200, the board with `status` `ACTIVE`. No body, no operation ID |
| `GET /boards/:boardId` | Workspace reader | 200, the snapshot: the board, the workspace's review policy and timezone, the caller's `sortMode` (`MANUAL` without a stored preference) and one column per status of the policy (the two review statuses only when review is required), each with its label and its cards in the shared order. A card of the snapshot carries `contextRef`, `openCase`, `outcome` and `deletion` as the card detail does (section 8, "Card routes"). The server never sorts by the personal mode: `comparePersonalSort` in `packages/contracts` does, in the client |
| `PUT /boards/:boardId/preference` | Workspace reader | 200, the caller's `sortMode`; it writes the caller's own row only and works on an archived board |
| `GET /boards/:boardId/revision` | Workspace reader | 200, `{ boardId, boardRevision }`: the revision probe of the realtime layer (section 8, "Realtime"). One row, no lock, no rate limit |

**Limits** (per account): `workspaces.create` 10 per 3600 s; `workspace.write` 120 per 3600 s, one counter for every other write above, apart from `governance.write`. Reads are not limited.

**Archive and restore** (FR-34, AC-22; System Design §4.2 "Archive", §4.8.3). Only an effective Workspace Owner archives or restores; authority is judged before the state of the board, so another caller gets the 404 or 403 of a workspace owner write whatever the board's state, and nothing is written. Neither route is a receipted command: a repeat is answered by the board's state, not by a stored outcome. The lock chain is organization and workspace `FOR SHARE`, the authority under them, then the board `FOR UPDATE`; an archive then reads the board's card IDs under that lock and locks every card `FOR SHARE`, so a finalizer or a card creation on the board is waited for or seen, and runs one eligibility query. A board can be archived when every card on it is final and nothing is in flight: a card blocks when it is not `DONE` or `CANCELLED`, when its outcome is not settled (the outcome change is `FINAL` or `RESOLVED`, or is a resolution; one that is `OPEN` or `UNDER_CASE` is not, and neither is one whose window closed but whose finalizer has not run, or whose anchor is not verified), when it has an open case, or when its request for deletion is `PENDING` or `PURGE_AUTHORIZED`; a closed case and a rejected request do not block, and an empty board can be archived. 409 `BOARD_NOT_ARCHIVABLE` when a card blocks, 409 `BOARD_ARCHIVED` for an archived board, 409 `BOARD_NOT_ARCHIVED` for a restore of an active one. Both set or clear `status`, `archivedAt` and the archiver, advance `boardRevision` by one and send the board and the workspace; a restore reopens no card and takes no card lock. While a board is archived every read works and every write on it (a card, a comment, a file, the board's metadata) is 409 `BOARD_ARCHIVED`. The worker sends no signal when a finalization makes a board archivable (section 8, "Dispute and case routes"). Each writes one `board.archive` or `board.restore` line (section 9).

### Operations: IDs, receipts and reconciliation

Every card command (from B6 on) carries an `operationId` in its body, validated by `operationIdSchema` (a missing or malformed one is 400 `VALIDATION_ERROR` with the field path). One ID gives exactly one outcome (System Design §4.3, §4.8.4). No route of B2 to B4 takes one.

- **Horizon.** The ID is a UUIDv7, so it carries its issue time. `assertWithinHorizon` rejects an ID more than 24 hours old or more than 10 minutes ahead of the API process clock (`operationIds` in `configured-values.ts`; the bounds themselves are accepted) with 400 `OPERATION_EXPIRED`. A command checks it before its transaction, so a refusal takes no lock and stores nothing. Clients correct their clock from the `Date` header.
- **Payload identity.** `payloadHash` is SHA-256 over the canonical JSON (keys sorted) of the command type, the target IDs of the path and the parsed body without `operationId`. Key order and spacing never change it; a value that JSON cannot represent exactly (a `Date`, a `bigint`, a hole in an array) throws instead of hashing.
- **Stored outcome.** The receipt is written inside the command's transaction with the outcome, and committed with it. `APPLIED` answers its `resultRef` (IDs and versions only, never card text); `DISPUTE_RECORDED` is a command that became an objection (a conflict or a manual dispute), stored with the case and the objection and, for a card or file command or a manual dispute, the card and its unchanged version, or for a comment command the comment and its version number, and answered 200 with that code (section 8, "Card routes"); `REJECTED` answers the error envelope of its `outcomeCode`, the first time and for every duplicate. A failure before the transaction (400, 401, 429, `OPERATION_EXPIRED`) and a rollback store nothing, so the same ID can be sent again.
- **A duplicate** with the same actor, command type and payload gets the stored outcome and its work does not run again; a concurrent one waits for the first transaction, then gets the same outcome. Another actor, command type or payload with the same ID is 409 `OPERATION_ID_REUSED`.
- **`POST /operations/:operationId/reconcile`** (no body, a verified session: 401 `UNAUTHENTICATED` without one, 403 `EMAIL_NOT_VERIFIED` for an unverified email): 200, the receipt model `{ operationId, status, outcomeCode, resultRef, registeredAt }`. After a lost response the client asks what became of an ID. A stored receipt of the caller is answered, whatever its age. With none, a `NOT_APPLIED` tombstone is inserted and answered: its insert waits for an in-flight transaction that holds the same ID, so the answer is either that transaction's committed outcome or a fence. A command that meets the tombstone does no work and answers 409 `OPERATION_NOT_APPLIED` (another actor's command meets it as `OPERATION_ID_REUSED`); the client refreshes and, if still wanted, sends the command with a new ID. Reconciliation has no horizon: an answer that wrote nothing would not fence the ID. It takes no row lock and runs outside `runInTransaction`: one autocommit insert, then a read, with no lock chain.
- **Who reads, and redaction.** Only the actor: another actor's receipt is 404 `NOT_FOUND` and nothing is written or changed. `resultRef` is returned only while the receipt's card exists and the actor may still read its workspace (`requireWorkspaceMember`); otherwise it is `null` and `status` and `outcomeCode` stay.
- **Limit** (per account): `operations.reconcile` 120 per 3600 s, since a reconnect reconciles each pending operation.

### Card routes

`modules/cards`. Every route needs a verified session. **Card reader** is a workspace reader (the list above) of the card's workspace; an unknown card is 404. A **command** carries `operationId` (section "Operations", above), answers its stored outcome, so a first request and its duplicate get the same answer (200 for an applied outcome, the refusal's own status for a stored refusal), and shares one limit per account, `card.write` 600 per 3600 s (`CARD_WRITE_LIMIT`). Reads have none. Every text field is limited by `TEXT_LIMITS` in `packages/contracts` (`cardTitle`, `cardDescription`, `workSummary`, `revisionReason`, `cancellationReason`).

| Route | Who | Success |
| --- | --- | --- |
| `POST /boards/:boardId/cards` | Workspace Owner | 200, `{ cardId, version: 0 }`. Body: `title`, `assigneeUserId`, and optional `description` (blank is stored null), `reviewerUserId`, `dueAt`, `priority`. The card goes to the end of To Do; the first card of a workspace locks its review policy (FR-11). A reviewer is present exactly when the workspace requires review: one sent to a workspace without review, or none sent to a workspace with it, is `ASSIGNMENT_INVALID` |
| `POST /cards/:cardId/start` | the card's assignee | 200, `{ cardId, version }`. Body: `expectedVersion` and `contextRef`; every command below that names `expectedVersion` carries `contextRef` too |
| `POST /cards/:cardId/submit` | the card's assignee | as above, body also `workSummary`. Review-required workspaces only |
| `POST /cards/:cardId/complete` | the card's assignee | as `submit`. Workspaces without review only |
| `POST /cards/:cardId/begin-review` | the card's reviewer | as `start`. Review-required workspaces only |
| `POST /cards/:cardId/request-revision` | the card's reviewer | body also `reason`; the card goes back to In Progress with `revisionRequested` set |
| `POST /cards/:cardId/approve` | the card's reviewer | as `start`; the card is Done |
| `POST /cards/:cardId/cancel` | any Workspace Owner | body also `reason`; a card in To Do, In Progress, Awaiting Review or In Review; the card is Cancelled |
| `PATCH /cards/:cardId` | Workspace Owner | 200, `{ cardId, version }`. Body: `expectedVersion` and at least one of `title`, `description`, `dueAt` (`description` and `dueAt` take null to clear them) and `priority`; only while the card is To Do or In Progress |
| `POST /cards/:cardId/replace-assignment` | Workspace Owner | 200, `{ cardId, version }`. Body: `expectedVersion`, `role` (`ASSIGNEE` or `REVIEWER`) and `newUserId`, who may be the owner sending it |
| `POST /cards/:cardId/move` | Workspace Owner | 200, `{ cardId, boardRevision }`. Body: `boardRevision`, `previousCardId` and `nextCardId` (the neighbors the client shows, null at an end; see "The reorder") |
| `POST /cards/:cardId/request-deletion` | Workspace Owner | 200, `{ cardId, version }`. Body: `expectedVersion` and `contextRef`. See "Dispute and case routes" |
| `GET /cards/:cardId` | card reader | 200, the card: `id`, `boardId`, `workspaceId`, text, `status`, `priority`, `dueAt`, `assignee`, `reviewer`, `revisionRequested`, `columnPosition`, `version`, `contextRef`, `firstStartedAt`, `effectiveCompletedAt`, `createdAt`, `heldRoles`, `openCase` (`caseId` and `origin`, or null), `outcome` (of a `DONE` or `CANCELLED` card: `changeId`, `finality` and `finalAt`, the end of its window, null for a resolution), `deletion` (`state` `PENDING` or `PURGE_AUTHORIZED` and `earliestDeletionAt`, or null), `boardStatus` and `attachments` (the active files, oldest first: `id`, `filename`, `sizeBytes`, `contentType`, `uploader`, `uploadedAt`) |
| `GET /cards/:cardId/changes` | card reader | 200, a page of the card's changes in `sequence` order: `id` (the cursor of the next page), `sequence`, `changeType`, `actor`, `fromStatus`, `toStatus`, `workSummary`, `reason`, `fields` (`field`, `before`, `after`, strings or null; `DUE_AT` is an ISO-8601 UTC instant), `assignments` (`role`, `previous`, `next`, `reason`), `comment` (`id` and `versionNo` of a `COMMENT_EDITED` or `COMMENT_DELETED` change, never the text: read it through the version page; a `RESOLUTION_APPLIED` change that edits or deletes a comment names it too, `versionNo` null for a delete), `attachment` (`id`, `filename`, `sizeBytes`, `contentType` and `state` of the file an `ATTACHMENT_ADDED` or `ATTACHMENT_REMOVED` change names, the way to a removed file's download; a change written by the previous release in the deploy window shows `null`), `persistedAt`, `disputeClosesAt` and `finality` (`OPEN`, `UNDER_CASE`, `FINAL`, `RESOLVED`, `SUPERSEDED` or `NOT_APPLICABLE`). Query `limit` (1 to 25, default 25, `historyPageQuerySchema`: each change carries the text before and after an edit, and a page of 100 measured 6 to 12 MB) and `cursor`; a cursor that is not a change of this card is 400 `VALIDATION_ERROR` on `query.cursor`, an unknown card is 404, and a caller who cannot read its workspace gets the 404 or 403 of a workspace reader |

**The order of every command** (`card-commands.service.ts` has it at the top):

1. The schema (the pipe) and the operation ID's horizon, before the transaction: a 400 takes no lock and stores nothing.
2. The lock chain of System Design §4.8.3, top down: organization `FOR SHARE`, workspace `FOR SHARE` (`FOR UPDATE` for a creation, which sets the first-card marker), board `FOR UPDATE` (positions and revision), card `FOR UPDATE` (a creation locks no card, and a move locks every card of the moved card's column instead of the one card).
3. The card found and readable by the caller, under those locks: 404 or 403, nothing stored. A duplicate therefore reaches only a caller who may still read the card.
4. `executeOnce`, with every refusal stored as a `REJECTED` outcome and answered again for a duplicate, in this order: the caller's authority (403 `FORBIDDEN`), `WORKSPACE_NOT_ACTIVE`, `BOARD_ARCHIVED`, the purge gate (`CARD_BEING_DELETED`, `requireNotBeingDeleted` in `modules/disputes/case-intake.ts`: before the hold, the context and the classification, so a card whose purge is authorized gives this one answer whatever view the caller holds; comments and the request for deletion check it at the same point, and the finalization and the removal of a file right after the writer's authority, before the workspace and the board, an order no client can tell apart because a workspace never leaves `ACTIVE` and a board with an active request for deletion cannot be archived), the hold, the review policy, the observed context and the classification of the command (below), the admission check (`CARD_UNDER_CASE`, then `CARD_DELETION_PENDING`; `requireAdmitted`, the one function that the commands which change a card call, which checks the purge gate again first; the replacement of an assignment calls `requireAdmittedOrHandlerRepair` instead, and the request for deletion has its own check), the rule of the command itself (the status the step needs, the field lock, `CARD_UNCHANGED`, the replacement rules). A move checks the authority, the workspace, the board and the admission, then the order.
5. The writes: the card row, its change with its field or assignment rows, the anchor job, and `boardRevision`. A move writes no change and no job: only the positions and `boardRevision`.
6. The anchor of every change, as the last statement (System Design §4.8.1; a move records no change, so it has none): `persistedAt` is `clock_timestamp()` and `disputeClosesAt` is 168 hours and the configured grace after it. The same statement stamps `firstStartedAt` on the first start and `effectiveCompletedAt` on a completion or an approval.

**Authority.** The assignee and the reviewer of a card are the only ones who take its workflow steps, owners included (FR-17), and they must be effective members of the workspace. Everything else on a card (creation, cancel, edit, replace, move) is for an effective Workspace Owner; an Organization Owner without that role is 403.

**`expectedVersion`, `contextRef` and the classification of a command** (System Design §4.8.2, ADR-0003). A command that changes a card names the card `version` it was based on and carries the `contextRef` that the same read returned: the card detail, every card of the board summary and every comment of the comment page carry one. The token is signed (HMAC-SHA256 with the emailed-token key ring and its own purpose label, so a token of either kind cannot stand for the other), lives 15 minutes (`observedContextSeconds`, System Design §6.2), says which actor read which card at which version and after which change, and is not stored by a read (a command recorded as a conflict keeps it on its objection as the evidence of what the actor saw, and nothing checks it again); a comment token also names the comment and its version number. It is checked after the caller's authority, under the locks, against the database clock: 400 `CONTEXT_INVALID` on `body.contextRef` when it is malformed, forged, signed by a key the ring does not hold, or of another kind, actor, card, comment or version than the command's, then 409 `CONTEXT_EXPIRED` on the same field. A command then runs through five steps:

1. At the version it names, it runs (step 2).
2. Behind it, the changes recorded after the token's last change sequence are read; when none of them wrote an element the command writes, it runs on the current state (step 3). A change wrote the elements its type and rows name; a resolution wrote the elements of the effects its decision confirmed (the status, a field, a holder, one file, one comment), so a command that writes another element is not stale because of it, and a resolution that no outcome names counts as writing every element.
3. An overlap with a change that can still be disputed (not a resolution, finality `OPEN` or `UNDER_CASE`, its window open when the command registered; an anchor not yet verified counts as open) is a conflict (step 4). The command is not refused: it becomes an objection of the card's case and writes nothing to the card. The answer is 200 with code `DISPUTE_RECORDED` and `{ cardId, version, caseId, objectionId }`, the version unchanged, and a duplicate gets the stored answer again. A comment command answers `{ commentId, versionNo, caseId, objectionId }`.
4. An overlap with a change that is settled or whose window has closed with a verified anchor is 409 `STALE_FINAL` (step 5). An overlap with a resolution only, and a version above the card's, is 409 `STALE_REFRESH`. Nothing is written but the stored refusal, and the client reads the card again and decides again.

The elements are the status, the four metadata fields, the two assignments and each attachment by its ID (a comment change writes none). A submission and a completion also write the metadata fields (a summary is about the fields the owner set), a cancellation writes the status only, an edit writes the fields its body names and a replacement the role it names. A rule that depends on the status or the assignments is judged on the current state and, when it fails there, on the state at the base: valid at the base and invalid now is judged as an overlap with the change that made it invalid (a conflict, `STALE_FINAL` or `STALE_REFRESH` by the steps above); invalid at the base already answers its own code. The conflict is recorded in the command's own transaction and receipt (`registerConflict`), so a failure leaves no case, no objection and no receipt; the case, the objection and what happens to them are in "Dispute and case routes" below.

**The hold** (FR-12, FR-20, FR-21). An assignment is on hold when its holder is not an effective member, when the reviewer is not an eligible reviewer in a review-required workspace, or when one person holds both roles without the current role `OWNER`. It is derived from the memberships on every read, never stored, so a returning member resumes without a command. `heldRoles` in the detail and in every card of `GET /boards/:boardId` names the roles on hold (the board summary runs a fixed number of statements whatever the card count). A card with a role on hold refuses the workflow steps and the edit with 409 `ASSIGNMENT_ON_HOLD`; a cancel, a replacement and a move do not check it. A Done or Cancelled card holds nothing. `replace-assignment` ends a hold: 409 `REPLACEMENT_NOT_ALLOWED` when the role is not on hold, 409 `ASSIGNMENT_INVALID` with field `body.newUserId` when the new holder breaks the creation rules; the reason stored in the change (`MEMBER_LEFT`, `MEMBER_REMOVED`, `MEMBER_DEACTIVATED`, `REVIEWER_ELIGIBILITY_REVOKED`) is the server's, from the old holder's memberships.

**The reorder** (FR-39, D-17). A move gives the card no version and writes no change. The column order is shared, so a move based on another `boardRevision`, or whose neighbors do not fit the column as it is now, is 409 `ORDER_STALE` (stored, never merged); the client reads the board again. The neighbors may be those of a filtered view, so they need not be adjacent in the full column: the card is placed directly after `previousCardId`, or directly before `nextCardId` when `previousCardId` is null, and the cards a filter hid between the two stay together after it, in their order. Neighbors do not fit when one is not in the column (the moved card excluded), when `nextCardId` is not after `previousCardId`, or when both are null in a column that holds other cards. An applied move rewrites the column's positions densely and advances `boardRevision` by one, which the answer carries. The hold does not stop it, because it never changes a status.

**What a command writes.** A workflow step moves the card to the end of its new column, closes the gap in the old one, and advances `version` and `boardRevision`; a request for revision sets `revisionRequested` and every other step clears it (FR-19). An edit advances `boardRevision` unless only the description changed, because the board summary does not show it; a field sent with its current value is not a change, and an edit that changes nothing is 409 `CARD_UNCHANGED`. A lone UTF-16 surrogate in an edited text is stored as U+FFFD, and the comparison with the stored value uses that form. `dueAt` is an instant with an explicit offset: no year 0000, a UTC year from 0001 to 9999, an offset within plus or minus 15:59 and at most three fraction digits, so that PostgreSQL stores and returns what was sent (400 `VALIDATION_ERROR` otherwise).

**Error codes of the card commands** (all 409 except where stated, from `packages/contracts/src/errors.ts`):

| Code | When |
| --- | --- |
| `ASSIGNMENT_INVALID` | creation or replacement names a holder who breaks FR-12, FR-14 or FR-17, or a creation sends a reviewer the review policy does not allow or omits the one it requires. The field is `body.assigneeUserId`, `body.reviewerUserId` or `body.newUserId`, the only field path a stored refusal holds, never a value |
| `ASSIGNMENT_ON_HOLD` | a workflow step or an edit on a card with a role on hold |
| `REPLACEMENT_NOT_ALLOWED` | `replace-assignment` for a role that is not on hold |
| `CARD_TRANSITION_NOT_ALLOWED` | the step does not exist from the card's status, or not in this review policy; a cancel of a finished card |
| `STALE_REFRESH` | the classification above: a resolution is the only overlap, or the version is above the card's |
| `STALE_FINAL` | the classification above: the overlap is with a settled change, or one whose window has closed |
| `CONTEXT_INVALID` (400), `CONTEXT_EXPIRED` | the `contextRef` is not the command's, or is older than 15 minutes (field `body.contextRef`) |
| `CARD_UNDER_CASE` | the card has an open case: the workflow steps, the cancel, the edit, the move, the finalization and the removal of a file and the request for deletion are refused; the replacement of an assignment is 403 `NOT_CASE_HANDLER` for anyone but the case's handler, whose repair of an invalid assignment is the one exception |
| `CARD_DELETION_PENDING` | the card's request for deletion is `PENDING`: the same commands as `CARD_UNDER_CASE` and the replacement of an assignment are refused, the request itself excepted (it answers `DELETION_NOT_ALLOWED`) |
| `CARD_BEING_DELETED` | the request is `PURGE_AUTHORIZED`: every command, comment, dispute, claim, transfer and decision of the card is refused, the request for deletion included, before the observed context and the classification are read |
| `DELETION_NOT_ALLOWED` | `request-deletion` for a card that is not in To Do, was ever started, or already has a pending request (an authorized one answers `CARD_BEING_DELETED`) |
| `CARD_FIELDS_LOCKED` | an edit of a card past In Progress |
| `CARD_UNCHANGED` | an edit that changes no field |
| `ORDER_STALE` | a move against another board revision or neighbors that do not fit |
| `WORKSPACE_NOT_ACTIVE`, `BOARD_ARCHIVED` | the workspace is pending or the board archived |
| `OPERATION_EXPIRED` (400), `OPERATION_ID_REUSED`, `OPERATION_NOT_APPLIED` | the operation ID rules above |

A receipt, a job payload, a log line and a test name hold IDs, versions and codes only, never a title, description, summary or reason (System Design §4.8.4); a `REJECTED` receipt may also hold the path of the one request field it is about.

**Source:** `apps/api/src/common/http/`, `apps/api/src/common/validation/zod-validation.pipe.ts`, `apps/api/src/common/database/transaction.ts`, `apps/api/src/modules/identity/`, `apps/api/src/modules/organizations/`, `apps/api/src/modules/workspaces/`, `apps/api/src/modules/operations/`, `apps/api/src/modules/cards/`, `packages/contracts/src/`, `system-design.md` §4.2, §4.3, §4.6, §4.8.1 to §4.8.4, §5.1, §6.2, §7.1 and §8.1, PRD FR-02 to FR-24, FR-32, FR-38, FR-39 and FR-41.

### Dispute and case routes

`modules/disputes` (the request for deletion is in `modules/cards`). Every route needs a verified session. A **command** carries `operationId`, answers its stored outcome as a card command does, and shares `card.write` (`CARD_WRITE_LIMIT`) with the card commands; the case read and the preview write nothing and have no limit. **Card reader** is as in the card routes. An **owner** is an effective Workspace Owner: an Organization Owner without that role is 403, as everywhere in the workspace.

| Route | Who | Success |
| --- | --- | --- |
| `POST /cards/:cardId/disputes` | the card's assignee or reviewer | 200, code `DISPUTE_RECORDED`, `{ cardId, version, caseId, objectionId }`. Body: `operationId`, `targetChangeId`, `reason`, `expectedOutcome` (both nonblank, at most 5,000 code points each: `TEXT_LIMITS.disputeReason`, `TEXT_LIMITS.expectedOutcome`) and `evidence` (at most `MAX_DISPUTE_EVIDENCE`, 10, items, default none: each exactly one of `commentVersionId`, `attachmentId` or `cardChangeId`, none repeated) |
| `GET /cases/:caseId` | card reader | 200, the case: `id`, `cardId`, `origin` (`AUTOMATIC_CONFLICT` or `MANUAL`), `status` (`OPEN` or `CLOSED`), `handler` (null until an owner claims it, and after a release), `caseRevision`, `closedAt`, `createdAt`, `objections` in registration order, `handlerEvents` and `decision` (null while open) |
| `POST /cases/:caseId/claim` | an owner | 200, `{ caseId, cardId, handlerUserId, caseRevision }`. Body: `operationId` |
| `POST /cases/:caseId/transfer` | the case's handler | as `claim`. Body: `operationId` and `toUserId`, another owner |
| `POST /cases/:caseId/preview` | the case's handler | 200, `{ caseId, cardId, caseRevision, cardVersion, objections, impact }`: per objection the `allowedOutcomes`, and the `impact` of the outcomes sent. Body: `outcomes`, `{ objectionId, outcome }` items, at most one per objection, possibly none. Writes nothing |
| `POST /cases/:caseId/resolve` | the case's handler | 200, `{ caseId, decisionId, cardId, version }`. Body: `operationId`, `caseRevision` and `confirmedImpact` (what the preview answered, unchanged), `outcomes` (exactly one per objection) and `reason` (nonblank, at most 5,000 code points: `TEXT_LIMITS.decisionReason`) |
| `POST /cards/:cardId/request-deletion` | an owner | in "The request for deletion" below |

**The case** (System Design §4.4, §4.5; ERD §2.5). A card has at most one open case (a partial unique index backs it). A command that conflicts with a change that can still be disputed (step 4 of the classification) and a manual dispute both go through the same intake, in the command's own transaction and receipt: the card is locked `FOR UPDATE` after the board, so two registrations queue behind one another, the case is opened (`AUTOMATIC_CONFLICT` for a conflict, `MANUAL` for a dispute) or the open one is joined whatever its origin, the objection is written at the time the window was judged, and the challenged change becomes `UNDER_CASE` (its own window is never extended and no other change's is touched). A new case advances `boardRevision`, because an open case shows in the board summary (`openCase`); joining one advances its `caseRevision`, which makes a preview made earlier stale, and also `boardRevision` when the challenged change is the card's outcome, whose `finality` the summary shows (the revision advances once either way). A command that holds the board only `FOR SHARE` (a comment edit or delete, a file finalization or removal) cannot take it `FOR UPDATE` later in the same transaction, so a conflict it finds rolls the attempt back and `withObjectionChain` runs it again with the board `FOR UPDATE`, classifying it again from the start. A conflict on a card whose purge is authorized is refused (`CARD_BEING_DELETED`).

**Who is told** (FR-25). A conflict writes `CONFLICT_WARNING` to the actor of the challenged change and `CONFLICT_DETECTED` to every active owner, never to the person whose command conflicted; a manual dispute writes `MANUAL_DISPUTE_SUBMITTED` to every active owner, never to its submitter; a decision writes `DISPUTE_RESOLVED` (below). Section 8, "Notification routes", has the recipients and the dedupe keys.

**A manual dispute** (FR-36) is for the card's current assignee or reviewer, who must be an effective member of the workspace; an owner who holds neither assignment is 403, and so is any other caller (a caller who cannot read the card gets 404 or 403 and nothing is stored). It is allowed while the card is under a case, and a pending request for deletion does not stop it. Refusals, stored: `WORKSPACE_NOT_ACTIVE`, `BOARD_ARCHIVED`, `CARD_BEING_DELETED`, 404 `NOT_FOUND` on `body.targetChangeId` for a change of another card or none, 409 `DISPUTE_TARGET_INVALID` for a change that cannot be challenged (a comment edit or deletion, which have no effect on the card, and a resolution, which is already a decision), 409 `STALE_FINAL` for a change that is settled or whose window has closed, and 400 `EVIDENCE_INVALID` on `body.evidence` when an item is not the card's (a retained comment version of one of its comments, a file of it that is not purged, a removed one included, or one of its changes; an unknown and a foreign ID are not told apart). **The boundary:** the registration time is `clock_timestamp()` read once after the card lock, inside the receipt, so a duplicate keeps its first time and a registration that waited for the lock is judged when it runs. A change can be challenged until its `disputeClosesAt` (168 hours after the commit plus the configured grace, System Design §4.8.1) and only while its anchor is unverified or the registration is before that instant; a registration at the instant is late. The answer is `DISPUTE_RECORDED` for the first request and its duplicate alike.

**The handler** (FR-37). Any reader of the card's workspace may read a case, other owners included. An owner claims an open case that nobody handles; two claims at once queue on the card lock, and the second is 409 `CASE_ALREADY_CLAIMED` (the handler's own repeat included); a closed case is 409 `CASE_CLOSED`. Only the handler transfers it, and only to another effective owner of the workspace: 403 `NOT_CASE_HANDLER` for any other owner and while nobody handles the case; 409 `TRANSFER_TARGET_INVALID` on `body.toUserId` for a target who is the caller or no effective owner. A claim and a transfer advance `caseRevision`, write a `CLAIMED` or `TRANSFERRED` event and leave the board revision alone. The lock chain is organization, workspace and board `FOR SHARE`, the card `FOR UPDATE`, then the case row `FOR UPDATE`: a handler change is not shown in the board summary, so it never waits for the board's writers. **A release.** The commands that end or suspend a person's access (leaving, removal and deactivation, at organization and at workspace scope) call `releaseHandlers` (`handler-release.ts`) in their own transaction: the handler is cleared, `caseRevision` advances and a `RELEASED` event with no actor and the reason `HANDLER_LEFT`, `HANDLER_REMOVED` or `HANDLER_DEACTIVATED` is written, with the case row locked `FOR UPDATE` after the person's episode is written, so no moment exists in which a person who left still holds a case; a reactivated person is not restored. **The repair.** While a case is open the only command that changes the card is the handler's replacement of an invalid assignment (FR-37, AC-38), which advances the case's `caseRevision` (a preview taken before it is then `PREVIEW_STALE`); another owner is 403 `NOT_CASE_HANDLER`, also while nobody handles the case.

**The freeze and the admission check** (FR-37, AC-39). While a card has an open case, the workflow steps, the cancel, the edit, the move, the finalization and the removal of a file and the request for deletion are refused with 409 `CARD_UNDER_CASE`, and the replacement of an assignment with 403 `NOT_CASE_HANDLER` unless the caller is the handler; comments never are. While its request for deletion is `PENDING` the same commands (the request itself excepted) are refused with 409 `CARD_DELETION_PENDING`, and comments, manual disputes, conflicts that are recorded, claims and transfers stay open. Once the purge is authorized every one of them, a comment, a decision and the request for deletion included, is 409 `CARD_BEING_DELETED`; a card, comment or file command checks it before its hold, its observed context and its classification, so an expired token or a view from before the request gets the same answer. The three checks are one function, `requireAdmitted`, which the commands that change a card call after the classification, but for the request for deletion (its own check) and the replacement (`requireAdmittedOrHandlerRepair`) (`requireNotBeingDeleted` is the check of the paths that stay open while a request only waits; `requireAdmittedOrHandlerRepair` the one of the replacement). The path table's `checks` column lists them per path (section 6, "Test helpers for disputes"); a new command that changes a card calls `requireAdmitted` and adds its code to its row in the same change.

**The decision** (FR-30, System Design §4.5). The handler previews, then confirms; neither takes a role other than owner and handler (404 or 403 by the read rule first, 403 `FORBIDDEN` for a member who is no owner, 409 `CASE_CLOSED`, 403 `NOT_CASE_HANDLER`). The preview is one read-only snapshot with no lock and no receipt, so a handler who reads the impact and writes a reason holds nothing. The confirmation takes the chain of a card write plus the case row, so it waits for a registration in flight and judges the case as that registration left it: 409 `PREVIEW_STALE` when `caseRevision` is no longer the one confirmed, or when the impact recomputed now differs from `confirmedImpact`; a decision is made on what was seen. Its order is the authority, `WORKSPACE_NOT_ACTIVE`, `BOARD_ARCHIVED`, `CARD_BEING_DELETED`, `CASE_CLOSED`, `NOT_CASE_HANDLER`, `PREVIEW_STALE`, then the outcomes. Every objection gets exactly one outcome (a name that is not in the case, or repeated, is 400 `VALIDATION_ERROR` on `body.outcomes`; an outcome that the objection does not offer or that can no longer be applied is 409 `RESOLUTION_NOT_APPLICABLE` on the same field, never an index or an ID, because a stored refusal holds no input):

- `PRESERVE_SAVED`, offered for every objection: the challenged change stands, becomes `RESOLVED` and gets no new window; the card does not change.
- `GRANT_CORRECTION`, offered for a manual objection against a change that can be reverted (a status change, a metadata edit, an assignment replacement, a file added or removed, a request for deletion; not the creation of the card, a comment change or a resolution): the change is reverted to the values the history holds from before it, as one `RESOLUTION_APPLIED` change with no window (finality `NOT_APPLICABLE`, the card's version + 1). The challenged change and the later changes the correction replaces become `SUPERSEDED`, and the preview lists them (`supersedes`); a later change that is already `FINAL` or `RESOLVED` is 409 `RESOLUTION_NOT_APPLICABLE`, and so is a later resolution that wrote the same element as the correction (a resolution that wrote another element does not block it: the plan reads the same write sets as the classification), and so is a correction that would clash with the card as it stands (an assignment whose holder is no longer valid, a file that can no longer be restored).
- `SELECT_PROPOSAL`, offered for a conflict proposal whose command a decision can run against a change it can replace: the six workflow steps, the cancel, the metadata edit, the assignment replacement, a file removal, and the author's edit or deletion of a comment (which replaces the challenged comment change with no revert). The stored proposal is the caller's input again, days later, so it is parsed with the command's own request schema and judged with the command's own rules, on the card as the revert leaves it and by the people as they stand now; one that no longer passes is 409 `RESOLUTION_NOT_APPLICABLE`, never skipped and never a 500. It runs as one resolution change that names the comment and, for an edit, its new version; a selection that only edits or deletes a comment leaves the card's `version` as it is, as a comment command does (ERD §2.3 `cards.version`), and any other advances it by one. It never names a file, and a file it removes points back to that change as its removal. The request for deletion and the finalization of an upload are not offered: nothing in the design says how a resolution, which has no window, would create the request or name the file's uploader.

A confirmed decision writes the decision with one outcome per objection, closes the objections and the case, settles each challenged change that stands as `RESOLVED`, applies the corrections and proposals, advances the board revision once, queues `CLEAN_RETAINED_FILE` for every removed file whose removal is now settled, queues the finalizer of a pending request for deletion whose change is settled (the open case had held it back, `finalizeAfterCaseJob`), and writes `DISPUTE_RESOLVED` to each objection's submitter, the actor of each challenged change and the card's assignee and reviewer after the decision, never to the person who decided. Text an objection carries (the reason, the expected outcome, a proposed command) is returned as stored, shown as text and never executed as it stands; it is never logged and never in a signal, a receipt or a notification.

**What the reads show.** The card detail and every card of the board summary carry `outcome`, and every change of the history `finality`: where a challenged change stands, from `OPEN` (inside its window, or past it with the finalizer not yet run) through `UNDER_CASE`, to `FINAL` (the window closed with a verified anchor and nothing disputed it), `RESOLVED` (a decision let it stand), `SUPERSEDED` (a correction replaced it) and `NOT_APPLICABLE` (a resolution has no window). A card is final for the board archive when it is `DONE` or `CANCELLED` with a `FINAL` or `RESOLVED` outcome or one that a resolution made. **The worker sends no realtime signal:** the finality of a change that is the card's outcome, and the authorization of a purge, advance `boardRevision`, which the revision probe sees (section 8, "Realtime"); the finalization of any other change shows in the history only. A change becomes final seven days after it was made, when no screen is likely to wait for it. An anchor verification whose commit time puts the end of the window later than it was set (V-16) lengthens the window; when the window is that of the card's outcome or of its `PENDING` or `PURGE_AUTHORIZED` request for deletion, the `finalAt` of `outcome` or the `earliestDeletionAt` of `deletion` moves later and `boardRevision` advances once, with no signal, so the revision probe sees it.

**The request for deletion** (FR-33, System Design §5.2, §5.4.2 step 1). An owner requests the permanent deletion of a card that was never started: 409 `DELETION_NOT_ALLOWED` for a card that is not in To Do, was ever started, or has a request that is `PENDING`, 409 `CARD_BEING_DELETED` for one whose purge is authorized, and 409 `CARD_UNDER_CASE` while a case is open. It shares the status element with the workflow commands, so a start that committed after the caller's context is a conflict, not a refusal. Applied, it writes one `DELETION_REQUESTED` change with its own seven-day window and a `PENDING` request that holds the card (the freeze above), and advances the card's `version` and `boardRevision`; nobody is notified, because FR-25 names no such event. When the change becomes final the finalizer authorizes the purge once, under the whole chain (organization and workspace `FOR SHARE`, board and card `FOR UPDATE`, so it waits for a governance change): the request is `PURGE_AUTHORIZED`, one `PURGE_CARD` job is queued and the board revision advances. From that commit every admitting path answers `CARD_BEING_DELETED`; it cannot be undone. With a case open at that moment the authorization waits and is run again when the case closes. A decision may reject a pending request (a correction of the request reverts it), which releases the hold. The worker's `PURGE_CARD` job then destroys the card (section 10, "The purge of a card"); until it finishes the card still answers its reads and `CARD_BEING_DELETED` to every command, and a download of its files is refused with `CARD_BEING_DELETED` too. When it finishes the card is gone: its routes answer 404, and the workspace's deletion records list it.

**Error codes** (from `packages/contracts/src/errors.ts`; the codes shared with the card commands are in the table above):

| Code | Status | When |
| --- | --- | --- |
| `DISPUTE_TARGET_INVALID` | 409 | a manual dispute against a comment change or a resolution |
| `EVIDENCE_INVALID` | 400 | an evidence item that is not the card's |
| `CASE_ALREADY_CLAIMED` | 409 | a claim of a case that has a handler |
| `CASE_CLOSED` | 409 | a claim, transfer, preview or decision of a closed case |
| `NOT_CASE_HANDLER` | 403 | a transfer, preview or decision by an owner who is not the handler, and the repair of an assignment during a case |
| `TRANSFER_TARGET_INVALID` | 409 | a transfer to the caller or to someone who is no effective owner |
| `PREVIEW_STALE` | 409 | a decision whose `caseRevision` or `confirmedImpact` is not what the case now gives |
| `RESOLUTION_NOT_APPLICABLE` | 409 | an outcome that is not offered, or cannot be applied (field `body.outcomes`) |

**Receipts, jobs, logs and signals** hold IDs, versions and codes only, never an objection's text, a proposed command or a decision's reason (System Design §4.8.4). A command writes `card.command` with `command` `card.dispute`, `card.request-deletion`, `case.claim`, `case.transfer` or `case.resolve` (section 9); a recorded conflict is `card.command` with `status` and `code` `DISPUTE_RECORDED`. A command that opens or joins a case, and a decision, send the board, the card and the notified people's badges; a claim and a transfer send the card only (the `invalidates` of their rows in the path table).

**Source:** `apps/api/src/modules/disputes/`, `apps/api/src/modules/cards/` (`context-ref.ts`, `card-staleness.ts`, `card-deletion.service.ts`), `apps/api/src/modules/jobs/`, `packages/contracts/src/dto/disputes.ts`, `packages/contracts/src/models/disputes.ts`, `system-design.md` §4.4, §4.5, §4.8.1 to §4.8.4, §5.2 and §5.4, ADR-0003, ADR-0005, ADR-0007, PRD FR-25, FR-30, FR-33, FR-36, FR-37 and AC-17 to AC-24, AC-37 to AC-44.

### Comment and attachment routes

`modules/discussion`. Every route needs a verified session. **Card reader** is as in the card routes. A **writer** (of a comment or a file) is an effective member of the card's workspace (both episodes `ACTIVE`) who is a Workspace Owner, assigned to the card or not, or holds its assignee or reviewer assignment (FR-22, FR-23); an Organization Owner without one of those is 403. A **command** carries `operationId` and answers its stored outcome exactly as a card command does, and shares `card.write` 600 per 3600 s with the card commands. The two pages, the download and the upload attempt are not commands (no receipt).

| Route | Who | Success |
| --- | --- | --- |
| `POST /cards/:cardId/comments` | writer | 200, `{ commentId, versionNo: 1 }`. Body: `operationId`, `body` |
| `PATCH /comments/:commentId` | the comment's author | 200, `{ commentId, versionNo }`. Body: `operationId`, `expectedVersionNo`, `contextRef` (the comment's, from the comment page), `body`. 200 with code `DISPUTE_RECORDED` and `{ commentId, versionNo, caseId, objectionId }` when the edit conflicts with a later change of the same comment that can still be disputed |
| `POST /comments/:commentId/delete` | the comment's author | 200, `{ commentId, versionNo }` (the version stays as it was). Body: `operationId`, `expectedVersionNo`, `contextRef`; recorded as an objection under the same rule as the edit |
| `GET /cards/:cardId/comments` | card reader | 200, a page in creation order: `id`, `author`, `createdAt`, `versionNo`, `contextRef`, `edited`, `editedAt`, `deletedAt`, `body` (null once deleted). Query `limit` and `cursor` as the change page |
| `GET /comments/:commentId/versions` | card reader | 200, a page of every version, a deleted comment's too, by `versionNo`: `versionNo`, `body`, `createdAt` |
| `POST /cards/:cardId/upload-attempts` | writer | 200, `{ uploadAttemptId, expiresAt, sizeBytes, contentType }`. The body is the file's raw bytes with a `Content-Length`; the name is the query `filename` |
| `POST /cards/:cardId/attachments` | writer, the attempt's own | 200, `{ cardId, version, attachmentId }`. Body: `operationId`, `expectedVersion`, `contextRef`, `uploadAttemptId` |
| `POST /attachments/:attachmentId/remove` | see "Removal" | 200, `{ cardId, version }`. Body: `operationId`, `expectedVersion`, `contextRef` |
| `GET /attachments/:attachmentId/content` | card reader | 200, or 206 for one range: the bytes, outside the envelope (see "Download") |

**Comments** (FR-23, D-22). `body` is trimmed, not blank and at most 5,000 code points (`TEXT_LIMITS.comment`). A comment is allowed in any card status, on an active board of an active workspace, and a hold does not stop it. Creation records no change and takes every level, the card included, `FOR SHARE`, so comments on one card do not wait for each other. An edit and a delete take the card and the comment row `FOR UPDATE`, record one `COMMENT_EDITED` or `COMMENT_DELETED` change with its anchor and job, and advance neither the card `version` nor `boardRevision`. Only the author edits or deletes, and only while still allowed to comment; an owner has no right to another author's comment. The comment's own version and the changes of that one comment decide the classification (the steps of the card routes, over a write set that is the comment alone; two comments of a card never conflict, and a card command never conflicts with a comment): an edit or a delete based on a version that a later edit or deletion of the same comment has overtaken conflicts with that change, so it is recorded as an objection of the card's case (200, `DISPUTE_RECORDED`, `{ commentId, versionNo, caseId, objectionId }`) while that change can still be disputed, and is 409 `STALE_FINAL` once it is settled; with no such change, an `expectedVersionNo` other than the current one, or a deleted comment, is 409 `STALE_REFRESH` (stored). A command that its own rule refuses both now and on the comment as the sender saw it is that refusal, never a conflict. The `contextRef` of a comment command is the one the comment page returned for that comment, at that version. A text equal to the current version's is 409 `COMMENT_UNCHANGED`. A comment is refused only when the card's purge is authorized (409 `CARD_BEING_DELETED`): an open case and a pending request for deletion never stop a comment. A delete keeps every version, so the version page still shows what was written. A comment change writes no element of the card write set, so it never makes a card command stale.

**The upload flow** (FR-22, System Design §5.2). The bytes go through the API in two requests; there is no presigned URL, so every request is checked against the caller's access at that moment.

1. `POST /cards/:cardId/upload-attempts` checks, without a lock and before reading the body: the headers, then the card and the caller's authority, the workspace and board state, the hold, the status, that the card's purge is not authorized (409 `CARD_BEING_DELETED`) and a free slot. Then it reads the body into memory, detects the format and, for a supported one, stores the temporary object `uploads/cards/{cardId}/{attemptId}` and an `UploadAttempt` row `STORED` that expires after 15 minutes (`uploadAttemptSeconds`). A format that is refused leaves a `REJECTED` row and no object. A retry is a new attempt. `Content-Length` is required, 1 to 10,000,000 bytes: a missing or zero length, or a body shorter than declared, is 400 `headers.content-length`, and a declared length above the maximum is 413 `FILE_TOO_LARGE`. A length that Node's HTTP parser cannot read (for example one that is not a decimal number) is answered by Node itself with a plain 400 that has no envelope. A content coding other than `identity` is 400 `headers.content-encoding`. The request's `Content-Type` is not read and never decides the format. Send `application/octet-stream`: a JSON or form type makes the global parsers read the body first, and the answer is then a 400 about the body or `headers.content-type`, never a 413 and never a stored attempt.
2. `POST /cards/:cardId/attachments` copies the caller's own stored, unexpired attempt to `attachments/cards/{cardId}/{attachmentId}` before its transaction (no lock is held while S3 answers; the file's ID is the attempt's ID), then runs under the board `FOR SHARE` and the card `FOR UPDATE` (a conflict that is to be recorded runs it again with the board `FOR UPDATE`, section 8, "Dispute and case routes"), in this order: the read check, the writer's authority, the purge gate (`CARD_BEING_DELETED`), the workspace, the board, the hold, the observed context, the classification (a version above the card's is `STALE_REFRESH`; a change of this same file, or the status change that locked the files since the command's base, is a conflict: `DISPUTE_RECORDED` or `STALE_FINAL`), the admission check (`CARD_UNDER_CASE`, `CARD_DELETION_PENDING`), the status, the attempt again (`UPLOAD_ATTEMPT_UNUSABLE`, also for an attempt of another card) and the free slot. It then writes the file, one `ATTACHMENT_ADDED` change and `version` + 1; `boardRevision` stays. The temporary object is deleted after COMMIT, best effort; a refusal deletes nothing. An attempt that is not the caller's, or does not exist, is 404 and stores nothing.
3. A card takes files only in To Do and In Progress, and holds at most 5 active files (`attachments.maxActiveFilesPerCard`). The status judged is the card's status now. Only when it does not take files does the command's base decide the answer: a base that took files is `STALE_REFRESH`, and a base already locked is `ATTACHMENTS_LOCKED`, even when the same file changed since. A base that was locked on a card that is open again runs, as long as the file did not change since the base. The slot is the card's state now and is never stale. The write set of a file command is that file's ID, so an upload and a removal of other files from one base both apply, and only a second command about the same file conflicts or is stale.

**File rules** (FR-22, System Design §5.2). The format is detected from the bytes, then the extension must match; the client's `Content-Type` is never read, and the stored `contentType` is the server's. Formats: PDF, PNG, JPEG (`.jpg` and `.jpeg`), WEBP, DOCX, XLSX and PPTX (a ZIP whose entries hold `[Content_Types].xml` and `word/document.xml`, `xl/workbook.xml` or `ppt/presentation.xml`), and TXT and CSV (valid UTF-8, an optional BOM, no NUL and no control character but tab, LF and CR; told apart by the extension). Anything else is 415 `FILE_TYPE_NOT_SUPPORTED`; a file over 10,000,000 bytes is 413 `FILE_TOO_LARGE`. The filename is trimmed, 1 to 255 code points, with no `/`, `\` or control character; it is kept for display and is never in an object key, a log line or a receipt.

**Removal** (FR-22). An effective Workspace Owner removes any active file; the assignee or reviewer only a file they uploaded (the actor of the change that added it), and only while they hold that assignment now. The lock chain, the hold, the status lock and the stale rule are the finalization's; a file that is not `ACTIVE` is 409 `ATTACHMENT_NOT_ACTIVE`. The file becomes `REMOVED` with one `ATTACHMENT_REMOVED` change and `version` + 1. The object stays in the bucket: a removed file is kept for disputes (System Design §5.4.3). When the removal becomes final on a card with no open case, or a decision settles it, the finalizer or the decision queues `CLEAN_RETAINED_FILE` for the file, whose handler deletes the object (see "Jobs" in section 10). A temporary object is removed by `CLEAN_UPLOAD_ATTEMPT` once its attempt has expired, or by the finalization that copies it.

**Download** (System Design §5.2, §8.2). The API streams the object and checks the caller's read access to the card on every request, a range request included, so a presigned URL never outlives a revocation. `ACTIVE` and `REMOVED` files download (a removed one through the attachment ID its history item names); a `PURGED` one is 404. Headers: `Content-Type` the stored type, `Content-Length`, `Content-Disposition: attachment` with the RFC 6266 `filename*`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox` and `Cache-Control: private, no-store`. One `Range: bytes=a-b` (also `a-` and `-n`) is answered 206 with `Content-Range`; several ranges, a malformed one or one past the end are 416 `RANGE_NOT_SATISFIABLE` with `Content-Range: bytes */size`; another unit than `bytes` is ignored. A storage failure before the first byte is the error envelope `STORAGE_UNAVAILABLE`; after it the connection is aborted and `storage.failed` is logged with the reason `BODY_FAILED`. A client that leaves closes the storage stream and is not logged.

**Limits** (security settings; none is a System Design §6.2 value). `attachment.upload` 60 attempts per 3600 s per account, counted before the card is read; `attachment.download` 600 per 3600 s per account; the comment and file commands share `card.write`; the two comment pages have no limit. The S3 time limits are those of `storage` (section 2). **Download limit** (security setting, not a System Design §6.2 value): one API process streams at most `DEFAULT_DOWNLOAD_LIMITS.slots` (16) downloads at once, a third of the 50 S3 sockets the SDK gives it by default, which upload, finalization and readiness share; a seventeenth is 503 `DOWNLOAD_CAPACITY_REACHED`, answered only after the route's read rule, so a caller who may not read the file never learns the server is busy. A slot is held from the storage read to the end of the response and freed when the file is sent, the client leaves, the storage body fails, or the response goes `idleTimeoutMs` (30 s) without a byte moving (the response is then destroyed and its storage body closed). There is no per-account limit of simultaneous downloads. **Shortcut:** an upload body is held whole in memory, at most `UPLOAD_BODY_SLOTS` (4) at a time per API process; a fifth is 503 `UPLOAD_CAPACITY_REACHED`. It is marked `shortcut:` in `upload-attempts.service.ts` with its upgrade condition.

**Error codes** (from `packages/contracts/src/errors.ts`; the card commands' `STALE_REFRESH`, `ASSIGNMENT_ON_HOLD`, `WORKSPACE_NOT_ACTIVE` and `BOARD_ARCHIVED` apply to the file commands and the comment commands as listed above):

| Code | Status | When |
| --- | --- | --- |
| `COMMENT_UNCHANGED` | 409 | an edit with the current text |
| `FILE_TOO_LARGE` | 413 | a declared length above 10,000,000 bytes |
| `FILE_TYPE_NOT_SUPPORTED` | 415 | a format, or an extension that does not match it, outside the nine |
| `ATTACHMENTS_LOCKED` | 409 | a file command on a card outside To Do and In Progress |
| `ATTACHMENT_LIMIT_REACHED` | 409 | a new file on a card with 5 active files |
| `ATTACHMENT_NOT_ACTIVE` | 409 | a removal of a file that is not active |
| `UPLOAD_ATTEMPT_UNUSABLE` | 409 | a finalization of an attempt that is expired, rejected, already finalized, or another card's |
| `UPLOAD_CAPACITY_REACHED` | 503 | a fifth upload body at once in one process |
| `DOWNLOAD_CAPACITY_REACHED` | 503 | a seventeenth download at once in one process, after the read rule passed |
| `STORAGE_UNAVAILABLE` | 503 | any S3 failure or time limit before the first byte |
| `RANGE_NOT_SATISFIABLE` | 416 | several ranges, a malformed range or one past the end |

**Receipts, jobs and logs** hold IDs, versions and codes only, never a comment body, a filename or file contents (System Design §4.8.4, §7.4); a test captures the log lines and checks it.

**Source:** `apps/api/src/modules/discussion/`, `apps/api/src/common/storage/`, `apps/api/src/modules/cards/card-staleness.ts`, `packages/contracts/src/dto/comments.ts`, `packages/contracts/src/dto/attachments.ts`, `system-design.md` §4.8.2 to §4.8.4, §5.2, §5.4 and §8.2, PRD FR-10, FR-22 and FR-23.

### Notification routes

`modules/notifications`. Every route needs a verified session and reaches only the caller's own notifications. A notification holds references only (the event, the card, the change, the actor, the times); its card's title is read when the inbox is read, so it is the current one.

| Route | Who | Success |
| --- | --- | --- |
| `GET /notifications` | the recipient | 200, a page of the caller's visible notifications, newest first (`createdAt`, then `id`, both descending). Query `limit` (1 to 100, default 50) and `cursor`. Each item: `id`, `eventType`, `createdAt`, `readAt` (null while unread), `actor` (`id` and `name`; null for a system event), `card` (`id`, `title`, `boardId`, `workspaceId`) `cardChangeId` (null for a case event) and `disputeClosesAt` (the end of the dispute window of that change as the server stamped it, for the "final on" wording of the client; null without a change) |
| `GET /notifications/unread-count` | the recipient | 200, `{ unreadCount }`: the exact number of the caller's visible unread notifications, with no cap |
| `POST /notifications/:notificationId/read` | the recipient | 200, `{ notificationId, readAt }`. No body and no operation ID |

**Who sees a notification.** Exactly the recipient, and only while they may read the card's workspace now (FR-10, FR-25): an active Organization Owner of the card's organization, or a member whose workspace episode and organization episode are both `ACTIVE`. Without a current organization episode, as an organization member with no workspace episode, with a deactivated workspace or organization episode (an active Organization Owner excepted: an owner needs no workspace episode), or as the owner of another organization only, the notification is hidden. It is hidden, not deleted: when access returns, by a reactivation or by a readmission through a new invitation after a removal from the workspace or from the organization (a new workspace episode), the notification is back with its old `readAt` (AC-13). An archived board keeps its notifications visible. The page, the count and the mark-read all apply the condition in SQL, so a page is full whatever is hidden and the count is exact.

**Two codings of one rule.** `workspaceReadableBy` in `modules/organizations/access.ts` is the SQL form of the read rule of `requireWorkspaceRole`. A change to that rule must change both; the matrix test in `notifications.e2e-spec.ts` compares them for the caller states it builds and is the guard; section 6 says what a change must add to it.

**The page.** A `cursor` is the `meta.nextCursor` of the previous page, an opaque value a client never builds or reads. It carries the position of the last item, so the next page answers the same whether that notification is still there, hidden now or gone with its card's purge, and a cursor tells nothing about whose notification it was; a value that is not such a cursor, a notification ID included, is 400 `VALIDATION_ERROR` on `query.cursor`. A malformed `limit` or an unknown query field is 400 too.

**Mark read.** `readAt` is set once, by the first request; a repeat answers the first value and changes nothing. Another person's notification, a hidden one and an unknown ID all answer 404 `NOT_FOUND`, which tells nothing about a card the caller may not read; a malformed ID is 400 `VALIDATION_ERROR` on `params.notificationId`. It takes no lock of the hierarchy (its `UPDATE` locks only the notification row it changes), stores no receipt and writes no card change.

**Limits** (security setting; none is a System Design §6.2 value). No route has a rate limit: the page and the count are reads and the mark-read is idempotent, touches one row of the caller and fans out nothing. Without a session every route answers 401 `UNAUTHENTICATED`, and 403 `EMAIL_NOT_VERIFIED` for an unverified email.

**What writes a notification** (FR-25, System Design §4.7). A card command calls `recordNotifications` (`notification-writer.ts`) inside its `executeOnce`, after its change row is written and with the change's own `at`, so the rows commit or roll back with the change and a refused or duplicate command writes none. The recipients are the card's assignments after the change, and the actor is never told. A recipient who cannot read the card now (a held assignment, a deactivated or removed membership) still gets the row, and the inbox hides it until access returns.

| Command | Event | Recipients |
| --- | --- | --- |
| `card.create` | `ASSIGNED` | the assignee and the reviewer, if any |
| `card.replace-assignment` | `ASSIGNED` | the new holder only, not the replaced one |
| `card.submit` | `SUBMITTED_FOR_REVIEW` | the reviewer |
| `card.request-revision` | `REVISION_REQUESTED` | the assignee |
| `card.approve` | `APPROVED` | the assignee |
| `card.edit-metadata` | `CARD_INFO_CHANGED` | the assignee and the reviewer, if any |
| `card.cancel` | `CARD_CANCELLED` | the assignee and the reviewer, if any |

`card.start`, `card.complete`, `card.begin-review` and `card.move` notify no one, and neither do the comment and file commands, the request for deletion, a claim or a transfer (FR-25 names no such event). The four case events are written by the dispute paths, inside the command's own transaction, with the case they are about and no change (`cardChangeId` null, so the inbox item has no "final on" date):

| Command | Event | Recipients |
| --- | --- | --- |
| a card or comment command recorded as a conflict | `CONFLICT_WARNING` | the actor of the challenged change |
| a card or comment command recorded as a conflict | `CONFLICT_DETECTED` | every active Workspace Owner |
| `card.dispute` | `MANUAL_DISPUTE_SUBMITTED` | every active Workspace Owner |
| `case.resolve` | `DISPUTE_RESOLVED` | each objection's submitter, the actor of each challenged change, and the card's assignee and reviewer after the decision |

The person whose command or dispute it was, or who decided, is never told. A case event is written for a card that is on hold or that the recipient cannot read, as the others are, and the inbox hides it until access returns.

**The dedupe key** is `<eventType>:<cardChangeId>`: one change tells a person once; a case event has no change, so its key is `<eventType>:<objectionId>` (one objection tells a person once) and `DISPUTE_RESOLVED:<caseId>`. The receipt of `executeOnce` is what prevents a second write; the unique key on `(recipientUserId, dedupeKey)` is a backstop. The insert is a plain `INSERT` without `ON CONFLICT`, so a change written twice fails the transaction loudly instead of being skipped. The writer takes no lock through the lock helper. Its foreign keys take `FOR KEY SHARE`: on the card row, which the command already holds `FOR UPDATE`; on the change row, which the same transaction has just inserted; and on the user rows, which only the `auth.*` paths lock `FOR UPDATE` and those hold no card or board lock. So a card command can wait but not deadlock. It follows that only a path that already holds the card may call the writer. `createdAt` is the command's write time after its last lock, so the order of a page follows the commit order of writers on one card. No notification row, receipt or log line holds a title, a reason or a name.

**Source:** `apps/api/src/modules/notifications/`, `apps/api/src/modules/organizations/access.ts`, `apps/api/src/modules/cards/` (the call sites of `recordNotifications`), `packages/contracts/src/models/notifications.ts`, `system-design.md` §4.6 and §4.7, `erd.md` §2.7, PRD FR-10 and FR-25.

### Realtime (Socket.IO)

`modules/realtime`, ADR-0006. A socket tells a client that something it may read changed; the client then reads the current state through the HTTP routes above. A signal holds scope IDs and a board revision, never a title, a status, a name or any card data, so a signal cannot leak what the reader may not see. Signals are sent after COMMIT and are best effort: a lost one costs freshness: a reconnect fetches current snapshots, and the revision probe catches a missed change that advances the board revision. The contract is in `packages/contracts/src/realtime.ts`.

**Endpoint.** Socket.IO on the API's own HTTP server, path `/socket.io/`, the default namespace only, transports long polling and WebSocket, no bundled client, no CORS header, messages of at most 4096 bytes (`MAX_MESSAGE_BYTES`). It is attached by the module itself and not through a Nest gateway, so no socket message passes the global guards, the validation pipe or the exception filter (they stay HTTP only); the handshake below is the one place a socket is admitted.

**Handshake**, in this order. Every refusal is a `connect_error` whose `message` and `data.code` are the code, and one `realtime.handshake_refused` line (section 9).

1. The origin rule of `OriginGuard`: an `Origin` other than `PUBLIC_ORIGIN`, or a `Sec-Fetch-Site` other than `same-origin` or `none`, is `FORBIDDEN`; a request with neither header passes (a browser always sends `Origin` on a WebSocket, so a page of another site is refused).
2. At most 60 connection attempts per 60 s per client address (`realtime.connect`; the address is decided as `req.ip` is, with `TRUSTED_PROXY_ADDRESSES`), counted before the session lookup: `RATE_LIMITED`.
3. The session cookie: none, an unknown, expired or revoked session is `UNAUTHENTICATED`. The session is touched once, as the HTTP guard does.
4. A verified email: otherwise `EMAIL_NOT_VERIFIED`.
5. At most 10 open sockets per account in this process (`MAX_SOCKETS_PER_ACCOUNT`): the 11th is `RATE_LIMITED`.

An admitted socket joins its own room `user:<userId>`, which no message can name or leave. The cookie is removed from `socket.handshake.headers`, because the Redis adapter hands that object to any process that asks for the sockets of the others; `socket.request.headers` keeps it for the periodic check. A caveat of long polling: Socket.IO opens its transport session before the connect step, so `GET /socket.io/?EIO=4&transport=polling` without a session answers 200 with the engine's open packet; the refusal (`UNAUTHENTICATED`), like the origin rule and the attempt limit, is seen with a Socket.IO client, at the connect step.

**Messages.**

| Direction | Message | Payload | Answer |
| --- | --- | --- | --- |
| client to server | `subscribe` | `{ scope, id }` | ack `{ ok: true }`, or `{ ok: false, code }` |
| client to server | `unsubscribe` | `{ scope, id }` | ack `{ ok: true }`, or `{ ok: false, code }` for a malformed message or an excess one |
| server to client | `invalidate` | `{ scope, id, boardRevision }` | none |
| server to client | `subscription.revoked` | `{ scope, id }` | none |

A scope is `organization`, `workspace`, `board` or `card`; `invalidate` also has `notifications`, whose `id` is the recipient's user ID and which goes to that user's own room. The payload is strict: an unknown key, an unknown scope or a malformed ID acks `VALIDATION_ERROR`. A message without an ack callback is ignored. A repeated `subscribe` acks `ok` again; an `unsubscribe` that passes the message limit and the validation always acks `ok`, because leaving a room needs no access check (so it can still answer `VALIDATION_ERROR` or `RATE_LIMITED`). The room of a subscription is `<scope>:<id>`. The ack codes are the ones above plus `NOT_FOUND`, `FORBIDDEN`, `RATE_LIMITED` (at most 20 subscriptions per socket, `MAX_SUBSCRIPTIONS_PER_SOCKET`; at most 60 `subscribe` and `unsubscribe` messages per 60 s per socket, `realtime.message`) and `INTERNAL_ERROR` (one `realtime.subscribe_failed` line).

```text
emit "subscribe" { "scope": "board", "id": "01a24520-0d1c-7e2f-9a3b-4c5d6e7f8091" }
  -> ack { "ok": true }
emit "subscribe" { "scope": "board", "id": "<a board of another organization>" }
  -> ack { "ok": false, "code": "NOT_FOUND" }

after card.submit commits on that board:
  "invalidate" { "scope": "board", "id": "01a24520-...", "boardRevision": 42 }
  "invalidate" { "scope": "card", "id": "01a2462f-...", "boardRevision": null }
  to the reviewer's own room:
  "invalidate" { "scope": "notifications", "id": "<the reviewer's userId>", "boardRevision": null }

after the caller's workspace membership is removed:
  "subscription.revoked" { "scope": "board", "id": "01a24520-..." }
```

**Who may subscribe.** Exactly the callers whom the scope's read route answers 200: `organization` as `GET /organizations/:organizationId`, `workspace` as `GET /workspaces/:workspaceId`, `board` as `GET /boards/:boardId`, `card` as `GET /cards/:cardId`. Each scope calls the lookup and the rule function of its route (`requireSubscribable`), the check runs against the database at the time of the message, and the ack's code is the code that route answers the same caller; a parity test compares the two for every caller state. An unknown or purged ID is `NOT_FOUND`, as an ID the caller may not read. An archived board keeps its subscriptions (reads stay allowed). Access that returns (a reactivation, a readmission) needs a new `subscribe`; nothing is joined again by itself. A refused `subscribe` also leaves the room if the socket still held it, so a refusal with the code of the read route never leaves the socket in that room.

| The caller, for the scope's workspace | `subscribe` board, card, workspace | `subscribe` organization |
| --- | --- | --- |
| no current organization episode | `NOT_FOUND` | `NOT_FOUND` |
| organization member, no workspace episode | `NOT_FOUND` | ok |
| a `DEACTIVATED` workspace episode, or a `DEACTIVATED` organization episode together with a workspace episode, not an active Organization Owner | `FORBIDDEN` | `FORBIDDEN` when the organization episode is `DEACTIVATED`; ok when only the workspace episode is |
| a `DEACTIVATED` organization episode and no workspace episode | `NOT_FOUND` | `FORBIDDEN` |
| workspace member, Workspace Owner, or active Organization Owner | ok | ok |
| owner of another workspace only | `NOT_FOUND` | ok |

**Signals.** A command registers its signals with `afterCommit`, in the branch that applied it, after its last write, so a duplicate operation, a stored `REJECTED` receipt, a refusal and a rollback send nothing. `RealtimePublisher.publish` is best effort: a failure to send is caught, written as one `realtime.publish_failed` line and never changes the answer, and the send does not wait on the network. Signals are not ordered across commits: a client keeps the highest `boardRevision` it has seen. What a path sends is the `invalidates` of its row in the path table (section 6, "Test helpers for cards"); `lock-paths.e2e-spec.ts` runs every row and fails when an applied run sends other scopes. A card command, for example, sends the board (with its revision after the change) and the card; a comment or file command sends the card only, because it does not change what the board summary shows and so does not advance the revision; a command recorded as an objection, and a decision, send the board and the card, because an open case and an outcome show in the board summary; a board or workspace settings command sends what its row names; a governance command sends the organization and the workspaces whose members changed; every row whose `notifies` is not empty also sends `notifications` to each recipient who may still read the card's workspace (the notification row is written either way; the inbox hides it, section 8, "Notification routes"), and `notification.read` sends it to the caller, for the badge of their other tabs. To add signals to a path: inside its transaction, after its last write, build them with `boardSignals`, `cardSignal`, `scopeSignal` or `notifiedSignals` (the revision is read under the board lock the command holds, so it is the one that commits), then `afterCommit(() => publisher.publish(signals))`, and fill the row's `invalidates` in `card-paths.ts` in the same change.

**The probe.** `GET /boards/:boardId/revision` answers `{ boardId, boardRevision }` with the read rule and the errors of `GET /boards/:boardId`, takes no lock and has no rate limit. A client that doubts it has every signal (when its screen regains focus, or periodically) compares it with the revision it holds and fetches the board when it is higher; a client that reconnects fetches current snapshots instead (System Design §4.6). The probe sees only a change that advances the revision. Card detail, comments, history and the inbox are not probed: they are read again by their own routes. The revision advances only for a change the board summary shows (section 8, "Card routes"). The worker sends no signal: a finalization that is a card's outcome advances the revision, so the probe sees it; the finalization of any other change, but for the one that authorizes a purge, shows only in the card history (`finality`), which is read again by its own route, and an anchor verification that lengthens the window of the outcome or of an active request for deletion advances the revision too, so the probe sees the later `finalAt` or `earliestDeletionAt`.

**What a client refetches.** A board or card screen subscribes to its board, its card and its workspace. A `workspace` signal also invalidates the board summary and the card detail of that workspace: a hold (`heldRoles`) is derived from the memberships on every read (a membership change at organization scope sends `organization` as well, for the organization's own pages), and the status labels, the review policy and the board name are in the summary, and none of these changes advances the board revision (a board rename sends the `board` signal with the revision unchanged). So the client refetches the summary and the open card detail on a `workspace` signal, and on a `board` signal even when its revision is not higher than the one it holds. The probe cannot repair a lost signal of this kind, because the revision it compares has not moved: a client that reconnects or regains focus refetches the board summary instead of trusting the comparison alone.

**Revocation.** A membership change (removal, deactivation, reactivation or leave at either scope; accepting an invitation; granting or revoking the reviewer role) has `revokes` in its path row. In its `afterCommit`, before it publishes its own signals, it calls `RealtimeRevocation.revoke` for the person whose access changed: every socket of that person in this process checks each subscribed room again with the rule above, leaves each room it may no longer read, and gets one `subscription.revoked { scope, id }` per room. In the process that ran the command a removed person is thus not told of their own removal; with Redis, another process can deliver the removal's own `workspace` signal to that person's socket before it has rechecked the rooms, within the residual risk below. A revocation and a periodic pass that overlap send one message per room. A per-account counter (`RevocationCounter`) closes the race of a subscribe against a revocation: a subscribe reads it before its check and again after it joined the room, and checks again when it moved. Revocation is per process; with `REDIS_URL` the change is sent to the other processes (`serverSideEmit`, message `revoke`), each of which rechecks its own sockets.

**The periodic check.** Every `realtimeReauthorizationIntervalSeconds` (System Design §6.2, 30) each socket of the process is checked: the session still exists and is in time (the check touches nothing, an open socket is not activity), the email is still verified, and every room still passes the rule. A failed session or email disconnects the socket (the client reconnects and the handshake answers `UNAUTHENTICATED`, or `EMAIL_NOT_VERIFIED` when the email is the cause); a failed room is left with `subscription.revoked`. A pass starts one interval after the last one began and never overlaps another; a failed pass writes one `realtime.reauthorization_failed` line. This is what ends the sockets of a session closed by logout, a password change, a reset or expiry (those paths send no event), and what repairs a revocation lost to a failure or to Redis. **Residual risk, accepted by the design (System Design §4.8.3):** a person whose access was just removed through another path may still receive ID-and-revision signals for up to 30 seconds; a signal holds nothing readable, and the next read is refused by its route.

**Limits** (security settings; none is a §6.2 value, they are constants in the module, in memory per process like every rate limit, and V-13 measures them): 60 connection attempts per 60 s per address, 10 sockets per account, 20 subscriptions per socket, 60 messages per 60 s per socket, 4096 bytes per message.

**Redis and several processes.** Without `REDIS_URL` Socket.IO uses its in-memory adapter: one API process. With it, `@socket.io/redis-adapter` with two `@redis/client` connections carries signals and revocations between API processes (`RedisLink`). The publishing client has no offline queue, so a send while the link is down fails at once and is logged (`realtime.publish_failed`, or `realtime.reauthorization_failed` with `source: revocation_send` for a revocation message) instead of arriving late; the subscribing client keeps its queue, so the API starts while Redis is down and joins its channels when Redis answers. Both clients ping every 2 s and close a connection that answers nothing for 5 s, which rejects the pending sends and starts a reconnect. `realtime.redis` is written once per change of the link's state. Losing Redis costs delivery across processes only: a committed write is never refused or undone, the sockets of the process that handled the change are served first, and a reconnect repairs what another process missed (the probe too, for a change that advances a board revision). The cross-process behaviour is proven by `realtime-cross-process.e2e-spec.ts` with real child processes and a real Redis: delivery to another process and nothing to a refused user, dropped messages repaired by the probe, a killed process, and a revocation against a send and against a subscribe.

**Where it runs.** The deployed environment (EC2) is one API process without Redis: it sets no `REDIS_URL`, uses the in-memory adapter and does not change with this module; its reverse proxy forwards only `/health/live`, so `/socket.io/` answers 404 from outside and the sockets are reachable only on the host itself. Two API processes behind a proxy with sticky routing run only as the local experiment of section 6 ("Two API processes"). The Compose Redis (`127.0.0.1`, no password) is for local development and tests only. Before any environment sets `REDIS_URL`, its Redis must be reachable only by the API processes: a private network, an ACL user with a password, and `rediss://` when the link leaves the host. The configuration requires a password to be written: a `REDIS_URL` without one stops the API and the worker at startup (one `startup.failed` line naming `REDIS_URL`) unless its host is `localhost`, an address in `127.0.0.0/8` or `[::1]`. It cannot tell whether the Redis requires that password: a Redis without `requirepass` or an ACL keeps its `default` user without a password and accepts any password the client sends (`HELLO 3 AUTH`), so an open Redis with a written password still starts. Requiring the password on the Redis itself stays the operator's step. The URL parser keeps a `redis:` host as written, so a short form such as `127.1` or an IPv4-mapped IPv6 address does not count as loopback. Any client of that Redis can read the handshake headers of every socket through the adapter, join sockets to rooms and forge signals. CI starts the Compose Redis but sets no `REDIS_URL` for the application under test (section 11).

**Shutdown.** Closing the application closes the Socket.IO server first, which disconnects every socket and unsubscribes the adapter, then the Redis clients, then the database pool (System Design §6.1). A SIGTERM with a connected client exits with code 0.

**Source:** `apps/api/src/modules/realtime/`, `apps/api/src/modules/workspaces/boards.service.ts` (`revision`), `packages/contracts/src/realtime.ts`, `apps/api/test/support/card-paths.ts`, `system-design.md` §4.1, §4.8.3, §6.1, §7.1 and §8.2, ADR-0006.

## 9. Logging rules

The API and the worker write newline-delimited JSON to stdout through one logger (`common/logging`). Level is `info`; the service label is `workaholyx-api` or `workaholyx-worker`. Under `NODE_ENV=test` the default logger discards output, so tests that check logs construct their own logger with a capture destination.

### Redaction

The final serialized record is scrubbed recursively. A field whose normalized name (case, underscores and hyphens ignored) is on the protected list (`REDACTED_FIELDS` in `redaction.ts`) keeps its name and has its whole value replaced by:

```text
[REDACTED]
```

The list covers credentials and password aliases, token aliases, cookies and authorization headers, whole `headers`, `body`, `title`, comment, card and file content names, URL, query and parameter fields, and error `message`, `stack` and `cause`.

### What a message must never contain

Redaction works on **field names**. It cannot remove a protected value that is concatenated into `msg`, or stored under a field name that is not on the list. So:

- The message and the `event` of every log call are **fixed operational text**. Never interpolate user input, a URL or query string, a credential, an error's text, or the content of a comment, card, title, description or file.
- To log a failure, use `write(level, fields, event)` with fixed fields (an `event` name, a status, a code), not `logger.error(error)` or a template string containing the error. Raw error message, stack and cause are deliberately unavailable in logs; fixed class labels and outcome codes remain.
- The one exception is a `StartupError` (`common/logging`), thrown when the environment is invalid or the database is unreachable at startup. Its message is built only from fixed text, variable names and the driver's one-line reason, and the logger writes it as `problem` on a `startup.failed` line, without the stack or the cause.
- Never put a secret, token, cookie, connection string or content in a log, a test name or a committed file. Redact test output you paste anywhere. For identity this also means no email address, password, emailed token, link, ID token, Google subject or nonce, in a log, a job payload or a test name; the identity tests capture the log lines and check it.

### Event lines

- **Identity actions** write one line each with fixed fields `event`, `outcome` and `userId` (the ID only): `auth.register`, `auth.login`, `auth.logout`, `auth.email-verification.confirm`, `auth.email-verification.resend`, `auth.password-reset.request`, `auth.password-reset.confirm`, `auth.password.change`, `auth.password.add`, `auth.google`, `auth.google.link-start`, `auth.google.link`. A success is `info` and written after COMMIT; a refusal is `warn` and names its outcome code (for example `INVALID_CREDENTIALS`). A 404 and a 429 write no action line; a 429 writes `rate_limit.refused` with the limit's name.
- **Governance writes** write one line each, after the transaction, with `event`, `outcome`, `userId` and only the IDs of the scope and the row: `organizationId`, `workspaceId`, `invitationId`, `membershipId`, and for a resend `replacementId`. Events: `organization.create`, `organization.update`, `invitation.create`, `invitation.cancel`, `invitation.resend`, `invitation.accept`, `membership.remove`, `membership.deactivate`, `membership.reactivate`, `membership.leave` (one name per command at both scopes; `workspaceId` tells them apart). A success is `info` with outcome `OK`; `invitation.create` writes `EXISTING` when it returned the pending invitation, and `invitation.accept` writes `JOINED` or `PROMOTED`. A refusal is `warn` with its error code as the outcome; an acceptance whose inviter lost authority writes `INVALIDATED`. A path workspace that does not exist is logged without `organizationId`. Never an email address, a name, a description, a token or a link.
- **Workspace and board writes** write one line each, after the transaction, with `event`, `outcome`, `userId` and only the IDs of the scope and the row (`organizationId`, `workspaceId`, `membershipId` or `boardId`). Events: `workspace.create`, `workspace.update`, `workspace.labels`, `workspace.reviewer_grant`, `workspace.reviewer_revoke`, `board.create`, `board.update`, `board.preference`, `board.archive`, `board.restore`. A success is `info` with outcome `OK`; a refusal is `warn` with its error code as the outcome. Never a name, a description, a label or a timezone.
- **Reconciliation** writes one line per answered call, after `reconcileReceipt` returns (it runs no transaction): `operation.reconcile` with `operationId`, `userId` and, on an answer, `status` (`info`); a refusal (404) writes `warn` with `outcome` set to the code instead of `status`. A 400, 401, 403 or 429 happens before the handler and writes no such line (a 429 writes `rate_limit.refused`). Never a card, a `resultRef` or a payload.
- **Card commands** write one line each, after the transaction: `card.command` with `command` (`card.create`, `card.start`, `card.submit`, `card.complete`, `card.begin-review`, `card.request-revision`, `card.approve`, `card.cancel`, `card.edit-metadata`, `card.replace-assignment`, `card.move`, `card.request-deletion`, `card.dispute`, `case.claim`, `case.transfer`, `case.resolve`), `status` (`APPLIED`, `DISPUTE_RECORDED` for a command recorded as an objection, `REJECTED` or `NOT_APPLIED`; null for a refusal that is not stored: the horizon, the 404 or 403 of the read check under the locks, and `OPERATION_ID_REUSED`), `code` (`OK`, `DISPUTE_RECORDED` or the error code), `userId`, `operationId` and the IDs of the target (`boardId`, `cardId`). Applied and recorded are `info`, anything else `warn`. Never a title, a description, a summary or a reason.
- **Comments and files.** The comment and file commands write `card.command` as the card commands do, with `command` `comment.create`, `comment.edit`, `comment.delete`, `attachment.finalize` or `attachment.remove`. The upload attempt writes `attachment.upload` after its row, with `cardId`, `uploadAttemptId`, `userId`, `status` (`STORED` is `info`, `REJECTED` is `warn`), `contentType` (null when refused) and `sizeBytes`. The download writes nothing beyond the HTTP line. A failed storage call writes `storage.failed` (`error`) with `operation` (`put`, `copy`, `get`, `head` or `delete`), `reason` (`TIMEOUT`, `FAILED`, or `BODY_FAILED` for a body that broke after the first byte), `providerStatus`, `providerCode` and `durationMs`, never the provider's message, a key or a filename.
- **Realtime** writes no line per message, subscription or signal. `realtime.handshake_refused` (`warn`) with `code`, never the request, the cookie or the address. `realtime.publish_failed` (`error`) with `scopes` (the distinct scopes of the failed send) and `error` (its type; the text, stack and cause are redacted, and an internal error has no API code): the change is committed and the answer is unchanged. `realtime.subscribe_failed` (`error`) with `scope` and `error`, for a subscribe whose check failed for a reason that is not a refusal. `realtime.reauthorization_failed` (`error`) with `source` (`sweep` for the periodic check, with `sockets`, the number of sockets that failed; `revocation` for the recheck after a membership change; `revocation_send` for the message to the other processes) and `error`; the periodic check writes one line per pass. `realtime.redis` with `state` (`up` is `info`, `down` is `warn`), once per change of the Redis link and never per reconnect attempt. Never a title, a name, a cookie, a payload or Redis's own text.
- **Notifications** have no event of their own: the writer runs inside a card command, so its rows are part of `card.command`, and the three inbox routes write no line of their own: the HTTP completion line, and `http.exception` for a refusal. Never a title, a name or a reason.
- **Transactions** (`runInTransaction`, which writes them as `LogEvent`s, `common/logging`): `transaction.deadlock` (`error`) with `label`, `sqlstate`, `attempt`, `maxAttempts` and `next` (`retrying` or `giving up`): a deadlock means a path broke the lock order, so it is a bug to fix, not noise. `transaction.after_commit_failed` (`error`) with `label` and `errorType`, the class of the error only: the transaction is committed and its answer is unchanged.
- **Jobs** (section 10): `job.succeeded`, `job.retry` and `job.dead` (`error`) with `jobId`, `type`, `attempts` and a fixed `code`, never the payload; a caught error adds only `errorName` and `errorCode` when they are fixed text, and for a database error `dbKind` (the driver adapter's error kind) and `dbCode` (the SQLSTATE). `email.skipped` (with `reason`) for a consumed or expired token or an invitation that is no longer pending or has expired, `email.disabled` once at worker start without `SMTP_URL`.
- **Retention, journals and restore** (section 10): the worker writes `retention.swept` (the four counts), `upload_attempts.enqueued`, `retained_files.enqueued`, `card_purges.enqueued` and `deletion_journal.enqueued` (each with `jobs`) and `retention.failed` (`error`, the error's class only) for each round of the maintenance tick, and `deletion_journal.missing` (`error`, a card ID). The API and the worker write `security_journal.write_failed` (`error`, the event `type` only). The restore tool writes `restore.started`, `restore.journals_read`, `restore.invalidated`, `restore.replayed`, `restore.cards_purged`, `restore.attachments_verified`, `restore.anchors_verified` and `restore.finished` (`info`), and `restore.refused` and `restore.stopped` (`error`, with a `code`). None carries a title, a name, a body or a file name.

### Request ID

Every request gets an ID (UUIDv7), returned in `X-Request-Id` and added as `requestId` to every log line written during that request, including lines from code that never sees the request object. An incoming `X-Request-Id` is adopted only when the TCP peer's address is listed in `TRUSTED_PROXY_ADDRESSES` ([section 4](#environment-variables-per-deployment)) and the value is 8 to 64 characters of `A-Z`, `a-z`, `0-9`, `.`, `_` or `-`; otherwise a fresh ID is generated. The list is empty by default and in local development, so there every request gets a fresh ID. Each request also writes one completion line: `event: http.request`, with method, matched route template, status, outcome, duration and request ID, and never the URL, query, headers or body.

The completion line is written at `info`, except for a health probe that answered below 500. A probe is `GET` or `HEAD` whose route template is `/health/live` or `/health/ready`: a query string does not change the template, and another method is not a probe. Its line is written at `debug`, so polling healthchecks do not fill the log at the `info` level. A probe answering 5xx, or one the client aborted before it was answered (`outcome: ABORTED`), stays at `info`. Probes still get an ID and the `X-Request-Id` header.

**Source:** `apps/api/src/common/logging/redaction.ts`, `logger.module.ts`, `apps/api/src/common/middleware/request-id.middleware.ts`, `apps/api/src/common/database/transaction.ts`, `apps/api/src/modules/identity/`, `apps/api/src/modules/jobs/`, `apps/api/src/modules/organizations/`, `apps/api/src/modules/cards/card-commands.service.ts`, `apps/api/src/modules/notifications/notification-writer.ts`, `system-design.md` §7.1 and §7.4.

## 10. Health, readiness and jobs

### API routes

Both are unauthenticated infrastructure probes, outside the envelope, with `Cache-Control: no-store`.

| Route | Answer |
| --- | --- |
| `GET /health/live` | Always 200 `{"status":"up"}`. Calls no dependency. |
| `GET /health/ready` | 200 `ready`, 200 `degraded` or 503 `unavailable`, with a per-dependency body |

```text
{ "status": "ready" | "degraded" | "unavailable",
  "checks": { "database": C, "storage": C, "realtime": R } }     C = { "status": "up" } or
                                                      { "status": "down", "reason": "TIMEOUT" | "UNAVAILABLE" }
                                                  R = C or { "status": "not_configured" }
```

- PostgreSQL down gives `unavailable` and HTTP **503**, whatever S3 says (`SELECT 1`).
- Only S3 down gives `degraded` and HTTP **200**: boards still work and only uploads, finalizations, downloads and purges are affected (`HeadBucket` on the attachments bucket); a failure of an upload or a download is not shown here, it is `STORAGE_UNAVAILABLE` on that request.
- `realtime` is `not_configured` without `REDIS_URL` (and always in the worker, which has no sockets): it never lowers the status. With `REDIS_URL`, a ping of the Redis link answers `up` or `down`; Redis down with the database up gives `degraded` and HTTP **200**: boards and every committed write still work, and live signals stop crossing API processes until the link returns (and a reconnect repairs what was missed, and the probe a missed change that advances a board revision). With the database down the status is `unavailable` whatever Redis says.
- Each check has a 2000 ms deadline. `TIMEOUT` means the deadline passed; every other failure is `UNAVAILABLE`. No host, port, bucket, credential or error text appears in a response.
- The S3 check needs `s3:ListBucket` on the attachments bucket for the role in a deployed environment. The attachment routes need `s3:PutObject`, `s3:GetObject` and `s3:DeleteObject` on the prefixes `uploads/cards/*` and `attachments/cards/*` too, and the purge of a card needs `s3:ListBucketVersions` on the bucket, which readiness does not prove: without them every upload and download is 503 `STORAGE_UNAVAILABLE` while readiness stays `ready`, and a purge retries until it is `DEAD`. The journals and the backups need their own statements on the operations bucket, which readiness does not check either (`docs/deployment.md` §3.1 step 9).
- `/health/*` is reachable by anyone who can reach the API. Restrict it at the proxy in deployment.

### Shutdown and a killed process

System Design §9.2 V-15; proven with the built API and worker as child processes in `test/e2e/shutdown.e2e-spec.ts`.

- **API, SIGTERM, SIGINT or another signal Nest shuts down on:** from the signal on, no connection takes a new request. A request that arrives on an open keep-alive connection is dropped unprocessed, with one `http.request_dropped` line (the client reconciles it by its `operationId`); one pipelined behind a running request waits for that answer and is dropped with it. The answer of a request already running carries `Connection: close` when its headers have not left yet, and its connection closes after it in either case; the `http.shutdown_started` line counts those requests. Closing the Socket.IO server disconnects every socket and also closes the HTTP listener, so a new connection is refused at once while the requests already running finish, their transactions and downloads included. Only then are the storage client and the database pool closed, and the process exits 0. The API sets no time limit of its own: a request still running when the 30 s stop grace period ends is killed. Known limits: a running command whose client disconnects during shutdown is rolled back, as under SIGKILL; an upload answer does not carry `Connection: close`, though its connection still closes after it; Socket.IO polling requests do not pass this check (a client sends only `subscribe` and `unsubscribe` on them).
- **API, SIGKILL:** PostgreSQL rolls back the open transaction, so nothing of a command that had not committed stays (no receipt, no change, no version). The client's retry with the same `operationId` runs the command once, and a further retry gets the stored answer. A single statement that had already reached PostgreSQL still finishes without its client.
- **Worker:** see "The runner" and "Shutdown" under "Jobs" below.

### Worker readiness file

The worker has no HTTP layer, so it reports readiness through a file that a Docker healthcheck reads. The check passes while the file exists and was modified less than 30 s ago:

```text
test -n "$(find /tmp/workaholyx-worker-ready -mmin -0.5)"
```

- It needs a shell (Docker `CMD-SHELL`) and GNU `find`, which the image has. `find` alone is not enough: for a stale file it prints nothing but still exits 0.
- The file exists while the worker is `ready` or `degraded` and is removed when PostgreSQL is down, at startup (so a stale file from a crash never counts) and at shutdown.
- The worker checks at startup and then 5000 ms after the previous check finished; a check takes at most about 2 s. Every check that finds the worker `ready` or `degraded` refreshes the file's modification time, so a worker whose event loop is stuck fails the healthcheck although the file is still there. 30 s allows about four missed refreshes. It is a deployment value, not a configured value of `system-design.md` §6.2.
- When the file is missing, the worker writes it atomically (temporary file, then rename); otherwise it only moves the modification time forward. If the refresh fails, for example because the file was deleted, the same check writes the file again. A failed write logs one `worker.readiness_error` line per check and is retried on the next one.
- The worker writes one `worker.readiness_changed` log line whenever the status changes.
- The container's `/tmp` must be writable; with a read-only root filesystem, mount a tmpfs there. Two workers on one host share the path, so run one per container.

### Jobs

Durable work the worker does after a request committed (System Design §4.7, ERD `Job`). Seven types are enqueued and have a handler: `SEND_EMAIL`, `VERIFY_CHANGE_ANCHOR`, `FINALIZE_CHANGE_WINDOW`, `CLEAN_UPLOAD_ATTEMPT`, `CLEAN_RETAINED_FILE`, `PURGE_CARD` and `CHECK_DELETION_JOURNAL` (`RELEASE_HANDLER`, a value of the enum, has neither; the `SEND_EMAIL` handler is registered only with `SMTP_URL`).

- **Enqueue** with `enqueueJob(tx, { type, payload, idempotencyKey, maxAttempts, runAfter? })` inside the transaction of the change it belongs to, so the job exists exactly when that change commits. It is `PENDING` and due at `runAfter` or, without one, at once (database time). The payload is a plain, flat object whose keys are short names (a letter, then letters and digits, at most 40 characters) and whose values are UUIDs only, so no address, link or token can reach it. The idempotency key (1 to 200 characters, built from IDs) names one logical effect: a repeated key keeps the existing job and returns `{ id, created: false }`. `maxAttempts` (1 to 2 147 483 647) counts attempts that started. Invalid input throws before any SQL.
- **The runner** (`JobRunner`, worker only) claims due jobs in batches of 5 in one short transaction with `FOR UPDATE SKIP LOCKED` (expired leases first), raising `attempts` and `lease_generation`. A lease lasts 60 s; with nothing due it polls every 1 s. Handlers run outside any transaction with a 45 s limit, and each result is recorded only `WHERE lease_generation = <claimed>` (lease fencing), so a job whose lease expired cannot overwrite a newer run. A job runs at least once, never exactly once.
- **Results:** a handler returns `succeeded`, `retry` or `dead` with a fixed code; a thrown error counts as `retry` with `HANDLER_ERROR`, a time-out as `HANDLER_TIMEOUT`. A retry waits 30 s, doubling up to 1 h; after `maxAttempts` the job is `DEAD` (logged at `error`). A lease that expires on the job's last attempt ends it as `DEAD` without running it again.
- **Shutdown:** on SIGTERM or SIGINT the runner stops claiming (one `job.shutdown_started` line with the number of jobs `running`) and waits up to 20 s for running handlers, within the 30 s stop grace period; the results are recorded before the database connection closes, and the process exits 0. A job not recorded by then, or one whose worker was killed, keeps its lease and runs again once the lease expires. A `SEND_EMAIL` whose worker died after the server accepted the message and before the result was recorded is sent again as the same email: the same Message-ID and the same link, never a new token.
- **`VERIFY_CHANGE_ANCHOR`** is enqueued by every card command that records a change (a move records none), once per change, in the command's transaction (`enqueueAnchorJob`, called by each `record*Change` function: those of `modules/cards/card-changes.ts`, `recordCommentChange` in `comments.service.ts` and `recordAttachmentChange` in `attachments.service.ts`): payload `{ changeId, cardId }`, idempotency key `VERIFY_CHANGE_ANCHOR:<changeId>`, `maxAttempts` 8 (`VERIFY_CHANGE_ANCHOR_MAX_ATTEMPTS`). A change is written with a provisional deadline sampled before its COMMIT; the handler (`verify-change-anchor.handler.ts`) reads the commit time PostgreSQL recorded (`track_commit_timestamp`, `pg_xact_commit_timestamp(xmin)`) and sets `dispute_closes_at = max(dispute_closes_at, commit + 168 hours)`, so the window is never shorter than seven days after the commit (System Design §4.8.1, V-16), marks the anchor verified and enqueues the finalizer for the verified deadline. It takes the board and then the card `FOR UPDATE`, as a command does, so it cannot interleave with a registration against the same change. A change or card that is gone, a change with no window and one already verified are successes with no effect, so a repeat never moves a deadline. A payload that is not exactly `{ changeId, cardId }` is `DEAD` (`ANCHOR_PAYLOAD_INVALID`); a database that holds no commit time for the row is a `retry` (`ANCHOR_COMMIT_TIME_MISSING`). **Shortcut:** the commit time is the last writer's, so a row updated again before the job ran (a case opened on it) gets a window up to that update longer, never shorter; keep the original commit time in a column if that ever matters.
- **`FINALIZE_CHANGE_WINDOW`** closes the window of one change: payload `{ changeId, cardId }`, idempotency key `FINALIZE_CHANGE_WINDOW:<changeId>:<deadline in ms>` (`finalizeChangeWindowJob`, due one millisecond after the deadline), `maxAttempts` 8 (`CHANGE_JOB_MAX_ATTEMPTS`). The handler (`finalize-change-window.handler.ts`) takes the board and the card `FOR UPDATE` (and the organization and workspace `FOR SHARE` first for a deletion request, which authorizes a purge) and reads the clock after the locks, so it waits for a registration in flight and judges the change as that registration left it: an objection that committed first made the change `UNDER_CASE`, and it is not closed behind it. Only an `OPEN` change with a verified anchor and a window that has closed becomes `FINAL`; anything else is a success with no effect (a case or a decision settles it elsewhere, and an unverified anchor is finalized by the job its verification enqueues); a change not yet due is scheduled again for its deadline. The board revision advances only when the change is the card's outcome or when the finalization authorizes a purge (a pending deletion shows in the summary); no other finalization advances it. A removed file whose removal becomes final on a card with no open case gets a `CLEAN_RETAINED_FILE` job; a deletion request that becomes final, or that is final already when the job runs again (after a case closed, `finalizeAfterCaseJob`, key `FINALIZE_CHANGE_WINDOW:<changeId>:case:<caseId>`), is authorized for purging (section 8, "Dispute and case routes"). A payload that is not exactly `{ changeId, cardId }` is `DEAD` (`FINALIZE_PAYLOAD_INVALID`); a change not due whose next run could not be scheduled is a `retry` (`FINALIZE_NOT_DUE`).
- **`CLEAN_UPLOAD_ATTEMPT`** (`cleanUploadAttemptJob`, payload `{ uploadAttemptId, cardId }`, key `CLEAN_UPLOAD_ATTEMPT:<uploadAttemptId>`, `maxAttempts` 8) is enqueued by the maintenance tick for every `ISSUED` or `STORED` upload attempt whose `expiresAt` passed by 360 s (`UPLOAD_DRAIN_MARGIN_SECONDS`: the time a request that was already running can still store its object). The handler takes the attempt's row lock, makes the attempt `EXPIRED` and commits, then deletes its temporary object; a finalization takes the same lock, so of the two only the first to commit changes the row. Codes: `UPLOAD_PAYLOAD_INVALID` (dead), `ATTEMPT_NOT_DRAINED` and `STORAGE_UNAVAILABLE` (retry).
- **`CLEAN_RETAINED_FILE`** (`cleanRetainedFileJob`, payload `{ attachmentId, cardId }`, key `CLEAN_RETAINED_FILE:<attachmentId>:<sourceId>`, `maxAttempts` 8) purges a removed file once it is settled (System Design §5.4.3): the removal change is `FINAL` or `RESOLVED`, or is a `RESOLUTION_APPLIED` change, and the card has no open case. The source is the final removal change, the case whose closure may have released the file, or the dead job a purge left unfinished, so each trigger has a job of its own and a run that found the file still held, which succeeds with no effect, is never a no-op for a later closure. The handler locks the card `FOR SHARE` (which an objection registration holds `FOR UPDATE`) and the file row, decides under them and commits (`PURGED`, so the history stops offering the file), then deletes the object and records `purgedAt`; a run that finds `PURGED` without `purgedAt` finishes it. Codes: `RETAINED_FILE_PAYLOAD_INVALID` (dead), `STORAGE_UNAVAILABLE` (retry).
- **`PURGE_CARD`** (`purgeCardJob`, payload `{ cardId }`, key `PURGE_CARD:<cardId>`, or `PURGE_CARD:<cardId>:after:<dead job ID>` for a replacement, `maxAttempts` 8) is enqueued once by the finalizer's authorization; see "The purge of a card" below.
- **`CHECK_DELETION_JOURNAL`** (`checkDeletionJournalJob`, empty payload, key `CHECK_DELETION_JOURNAL:<UTC day>`, `maxAttempts` 8) is enqueued by every maintenance round, one job a day; see "The journals" below.
- A job never carries the card's contents. A worker whose S3 check says `degraded` does not claim the four storage types (`CLEAN_UPLOAD_ATTEMPT`, `CLEAN_RETAINED_FILE`, `PURGE_CARD`, `CHECK_DELETION_JOURNAL`: `NEEDS_STORAGE` in `job-runner.ts`) and goes on with the rest.
- **The worker sends no realtime signal.** The finality of a change that is the card's outcome, and a purge authorization, advance `boardRevision`, which the revision probe sees (section 8, "Realtime"); any other finalization shows in the history only, and an anchor verification changes nothing a client shows unless it lengthens the window of the outcome or of an active request for deletion (then it advances `boardRevision`, and the next read shows the later `finalAt` or `earliestDeletionAt`).
- **Handlers** are registered in the `JOB_HANDLERS` map of `WorkerModule`; the runner claims only types that have one. The two window handlers need no outside service, so they are registered with or without `SMTP_URL`. The constants are not System Design §6.2 values and not environment variables; only tests replace them (`JOB_RUNNER_OPTIONS`).

### Retention and the maintenance tick

`MaintenanceTick` (`apps/api/src/modules/retention/maintenance-tick.ts`) runs in the worker, one round every 5 minutes (`MAINTENANCE_TICK_DEFAULTS`: a deployment value, not a System Design §6.2 value; only tests replace it, through `MAINTENANCE_TICK_OPTIONS`) and a first one 5 minutes after start. A round takes the transaction-level advisory lock `MAINTENANCE_LOCK_KEY` in a transaction that stays open for the round and locks no row; a worker that does not get it skips the round, so one worker at a time runs it. The work runs in other transactions, and every step is safe to run twice. A round does, in this order:

- **The retention deletes** (ERD §5.5; `retention-sweeps.ts`, 1,000 rows a batch, one transaction a batch): operation receipts older than 7 days (`receiptRetentionSeconds`) whose ID is also older than the 24-hour horizon plus an hour, sessions and auth tokens 30 days after they stopped being valid, and `SUCCEEDED` jobs after 7 days. Dead jobs are kept until handled. One line: `retention.swept` with the counts `receipts`, `sessions`, `authTokens` and `jobs`.
- **Cleanup jobs.** `upload_attempts.enqueued` (the `CLEAN_UPLOAD_ATTEMPT` jobs created, above), `retained_files.enqueued` (a `CLEAN_RETAINED_FILE` job again for a file whose purge was decided and whose job then ended `DEAD`), `card_purges.enqueued` (a `PURGE_CARD` job again for a card whose purge is authorized, or whose deletion record exists, and whose job ended `DEAD`) and `deletion_journal.enqueued` (today's `CHECK_DELETION_JOURNAL`, 0 or 1). Each line has `jobs`. A dead job is never claimed again, so the replacement has a key of its own, with the dead job's ID.
- A round that fails writes `retention.failed` with the error's class only, and the next round runs again.

### The purge of a card

`PURGE_CARD` (`purge-card.handler.ts`) destroys a card for good (FR-33, System Design §5.4.2). Step 1, the authorization, is the finalizer's; every run of the job goes through steps 2 to 6 and reads where it stands from durable state (the intent entry, the upload attempts, the listings, the card or its deletion record, the completion entry), never from a counter, so a crash resumes at the first unfinished step:

2. **The intent entry** is put into the operations bucket before anything is destroyed (`deletion-journal/<cardId>/intent`, below). The job does not go on until the put is confirmed.
3. **The drain:** the job waits until 360 s after the later of the authorization and the latest `expiresAt` of the card's upload attempts (`PURGE_NOT_DRAINED`, retried at `runAfter`), so no upload can still store an object.
4. **The objects:** everything under `attachments/cards/<cardId>/` and `uploads/cards/<cardId>/` is deleted, then both prefixes are listed again, versions and delete markers included, and must be empty (`PURGE_OBJECTS_REMAIN` retries). `deleteCardObjects` is also what the restore tool calls.
5. **The rows, in one transaction** (`purgeCardRows`): the lock chain of System Design §4.8.3 (organization and workspace `FOR SHARE`, board and card `FOR UPDATE`) and the job's own row, committed only while that row is still `RUNNING` at the lease generation this run claimed: a run whose lease was claimed again commits nothing (`PURGE_LEASE_LOST`, dropped by the runner). Receipts, other jobs and notifications that reference the card go, the card row goes with everything it owns, the gap in its column closes, `boardRevision` advances, and a `card_deletion_records` row records the card, its workspace, the requester and the completion time.
6. **The completion entry** is put (`deletion-journal/<cardId>/complete`). A card that is already gone with its deletion record only has this step left.

Codes of the job's `last_error`: `PURGE_PAYLOAD_INVALID`, `PURGE_NOT_AUTHORIZED` and `PURGE_CARD_NOT_FOUND` (dead, nothing touched), and `PURGE_NOT_DRAINED`, `PURGE_OBJECTS_REMAIN`, `PURGE_LEASE_LOST` and `STORAGE_UNAVAILABLE` (retry). A purge that ends `DEAD` is enqueued again by the tick (above). The worker sends no signal; the revision probe sees the card's removal.

**Reads during and after the purge.** From the authorization on, a card answers every admitting command with `CARD_BEING_DELETED` and a download of its files with the same code; when the purge commits, the card and its files answer 404. The inbox page (`GET /notifications`) carries its position in the cursor and looks no row up, so a cursor that names a notification of a purged card answers as one of an existing card. The workspace's owners read the record in `GET /workspaces/:workspaceId/deletion-records` (section 8, "Workspace and board routes").

### The journals

The operations bucket (`S3_BUCKET_OPERATIONS`; versioned, with Object Lock) holds three prefixes, all written with `OperationsStorage` (System Design §5.4.1):

- **`deletion-journal/<cardId>/intent` and `…/complete`** (`deletion-journal.ts`): the intent holds the card ID, the workspace ID, the requester's ID, the authorization time and the job ID, the completion entry the card ID and the completion time; never a title or any text. Each is put with an Object Lock retention of 30 days in governance mode (`deletionJournal` in `configured-values.ts`). The worker may write them and read an entry's head, and may not list or delete. `CHECK_DELETION_JOURNAL` (`check-deletion-journal.handler.ts`) heads the intent of every card purged within those 30 days; a missing one is logged once as `deletion_journal.missing` with the card ID (`error`) and the job succeeds, because nothing can write the entry again. A head the worker cannot answer retries the job with `STORAGE_UNAVAILABLE`.
- **`security-journal/<UTC day>/<event ID>`** (`SecurityJournal` in `security-journal.ts`): one small entry for each event that removes or changes access: `MEMBERSHIP_ENDED`, `MEMBERSHIP_DEACTIVATED`, `REVIEWER_REVOKED`, `PASSWORD_CHANGED`, `PASSWORD_RESET`, `GOOGLE_LINKED` and `SESSION_REVOKED`, with the type, the time, the person whose access changed and the scope IDs that apply, never a secret, a hash or text. A command calls `journal.record` after its COMMIT, outside the transaction, so a rollback writes nothing; it waits at most 2 s (`SECURITY_JOURNAL_PUT_MS`, a security setting, not a System Design §6.2 value) for all of its entries together, and answers as it would without them. A write that fails or is late is not retried: it writes `security_journal.write_failed` with the event type only (`error`), and the restore's unconditional invalidation covers a missing entry. No Object Lock, so the lifecycle rule can expire it.
- **`backups/`**: the dumps of `backup.sh` (below).

### Backup

`deploy/backup.sh` is run by `workaholyx-backup.timer` through `workaholyx-backup.service` every 8 hours on the host (`OnCalendar` 00:00, 08:00 and 16:00 UTC, `Persistent=true`, `TimeoutStartSec=1h`): `pg_dump -Fc` inside the PostgreSQL container, into a temporary file of mode 600, uploaded with `aws s3api put-object ... --if-none-match '*'` to `backups/<startedAt>--<finishedAt>.dump` (UTC, `YYYYMMDDTHHMMSS.ffffffZ`) and removed on every exit. The condition makes S3 refuse a write to a key that exists, which the instance role's policy requires for `backups/` (a second put would otherwise turn the real backup into a version that the lifecycle rule deletes a day later); one request holds at most 5 GiB, so a dump near that size needs a multipart upload first. Both times come from `clock_timestamp()` in PostgreSQL, before and after the dump: the age of a backup counts from `startedAt`, which is no later than the snapshot, and the restore tool takes `finishedAt`, which is no earlier than any commit in it. Options: `--project` (default `workaholyx-ec2`), `--env-file` (default `/srv/workaholyx/app.env`, which it reads with `sed` and never sources) and `--wait` (seconds to wait for a healthy PostgreSQL, default 120). It needs `S3_BUCKET_OPERATIONS` and `S3_REGION` in that file and exits non-zero with its reason on stderr for any failure; the smoke test (`deploy/smoke-test.sh`) runs it against MinIO with an `aws` shim on `PATH` that refuses a put to an existing key as S3 does. The runbook (`docs/deployment.md` §3.9) installs the units.

### The restore tool

`node dist/restore.js --snapshot-finished-at <UTC time>` (`pnpm --filter @workaholyx/api restore` in a checkout) reconciles a database that was restored from a backup (System Design §5.3, §5.4.4). It runs once, with the API and the worker stopped and with credentials that may list and read both journals; the runbook's procedure is `docs/deployment.md` §3.10. On a host it runs only inside the block of §3.10 step 7, which first checks every deletion intent against the pre-restore copy and does not start the tool when an intent names a card whose deletion the copy never authorized (the block's exit 5) or when the check fails (exit 6). The one exception is a lost host, which has no copy of the old data: there the project owner confirms the list of intents that step gives before the tool's line runs alone. The time is the second one in the backup's key, in that basic form or as extended ISO 8601 in UTC, with at most microseconds (a fraction below a millisecond rounds up). It never reads `backups/`: the operator chooses the backup. Every step can be run again.

| Step | What it does | Log line |
| --- | --- | --- |
| 0 | Lists both journals, by object and by version, and reads the security events from one hour before the snapshot's finish time | `restore.started`, `restore.journals_read` (`securityEntries`, `deletionEntries`, `hiddenEntries`) |
| 1 | One transaction: every session revoked, every pending invitation `INVALIDATED`, every unconsumed auth token expired, every `SEND_EMAIL` job that could still send `DEAD` (`RESTORE_CANCELLED`) | `restore.invalidated` |
| 2, 3 | One transaction: the revocations of the journal replayed (never a grant), and the password of each person with a password event in the window set to require a reset | `restore.replayed` |
| 4 | Every journaled card the database still holds is purged again, with the requester of its intent, and its completion entry put | `restore.cards_purged` |
| 5 | The file rows are compared with the bucket: a removed file without an object becomes `PURGED`, an orphan object older than 24 hours is deleted | `restore.attachments_verified` |
| 7 | Every unverified dispute anchor gets the snapshot-time rule (System Design §4.8.1) | `restore.anchors_verified`, `restore.finished` |

Exit codes (`EXIT` in `restore-steps.ts`): 0 done; 1 refused or failed (`restore.refused` with `INVALID_ARGUMENTS` or `SNAPSHOT_IN_FUTURE`, or `restore.stopped` with `OBJECTS_REMAIN` or `STORAGE_UNAVAILABLE`, or an error the logger writes); 2 a journal cannot be read (`restore.stopped` with `JOURNAL_UNREADABLE` and a `reason`: `LIST_FAILED`, `READ_FAILED`, `INVALID_ENTRY` or `DELETED_ENTRY`, an entry hidden behind a delete marker); 3 an organization or workspace would lose its last owner (`OWNER_STOP`, with the IDs, nothing replayed; the journal holds no membership grant, so the successor comes back from the pre-restore copy as the runbook's "Exit 3" says); 4 an active file has no object (`ATTACHMENT_MISSING`, with the file IDs). A line holds counts, codes and IDs only.

**Source:** `apps/api/src/modules/retention/`, `apps/api/src/modules/jobs/`, `apps/api/src/common/storage/`, `apps/api/src/modules/restore/`, `apps/api/src/restore.ts`, `deploy/backup.sh`, `system-design.md` §4.8.1, §5.2 to §5.4.

### Email (`SEND_EMAIL`)

- **Enqueue** in the transaction that issues the token or the invitation, with one of two payloads (`job-queue.ts`, 8 attempts each); any other payload is `DEAD` at once:

  | Payload | Built by | Idempotency key | Email |
  | --- | --- | --- | --- |
  | exactly `{ authTokenId }` | `authEmailJob(authTokenId)` | `send-email:<authTokenId>` | Email verification or password reset |
  | exactly `{ invitationId }` | `invitationEmailJob(invitationId)` | `send-email:invitation:<invitationId>` | An organization or a workspace invitation (issue and resend; a resend is a new invitation with its own job) |

- **Send:** the worker reads the row (the token and its user, or the invitation with its organization and workspace names), derives the token again with the row's key version, and sends a plain-text English email with `PUBLIC_ORIGIN/verify-email#token=…`, `PUBLIC_ORIGIN/reset-password#token=…` or `PUBLIC_ORIGIN/accept-invitation#token=…` (the fragment keeps the token out of server logs) and the `Message-ID` `<send-email.<job ID>@<MAIL_FROM domain>>`, so a retry sends the same link with the same ID. An invitation email names the organization, the workspace for a workspace invitation, the role and the 7-day lifetime. A consumed or expired token, or an invitation that is no longer `PENDING` or has expired, sends nothing and succeeds (`email.skipped`).
- **Codes:** a refused connection, a time-out, a TLS failure, a failed login (`530` included), a 4xx answer and anything unexpected retry; a 5xx answer to `MAIL FROM`, `RCPT TO` or `DATA`, an invalid payload, a missing row, a non-emailed purpose and a missing key version are `DEAD` at once. Each is a fixed `EMAIL_*` code; no transport text is stored or logged.
- **Time-outs:** connection 10 s, greeting 10 s, idle socket 10 s, DNS 5 s, one whole send 30 s. One transport per process, no pool.
- **Without `SMTP_URL`** the worker registers no `SEND_EMAIL` handler and writes one `email.disabled` line (`warn`); email jobs stay `PENDING` until a worker with email settings runs. A job that waits longer than the retention of its token (30 days after the token expires, `retention-sweeps.ts`) ends `DEAD` with `EMAIL_TOKEN_NOT_FOUND` when email is switched on, because the handler cannot send a mail for a token that is gone; before retention existed the same job ended as a success that sent nothing. A deployment that has run without `SMTP_URL` for more than a month therefore finds old `DEAD` email jobs after it turns email on: they are not a fault of the worker, and the person who needs the mail makes a new request, which creates a new token and a new job. Such a job stays `DEAD` until it is handled (ERD §5.5), so tell it from a real failure by its code before treating a `DEAD` job as an alarm.

**Source:** `apps/api/src/common/health/`, `apps/api/src/modules/jobs/`, `apps/api/src/modules/cards/card-changes.ts`, `apps/api/src/worker.module.ts`, `system-design.md` §4.7, §4.8.3 and §8.2.

## 11. CI and the image

### CI

`.github/workflows/ci.yml` runs on every push and pull request, and when started by hand (`workflow_dispatch`). It uses no stored secret: credentials in it are the same fake development values as `.env.example`, and the run's automatic `GITHUB_TOKEN` has `contents: read` in every job except `publish`, which also gets `packages: write`. Actions are pinned by commit SHA. Jobs, in order:

| Job | Runs |
| --- | --- |
| `checks` | `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, then unit tests: `pnpm --filter @workaholyx/contracts test` and `pnpm --filter @workaholyx/api test --selectProjects unit` |
| `integration` | `docker compose up -d --wait postgres minio mailpit redis`, `docker compose run --rm --no-deps minio-init`, then `pnpm --filter @workaholyx/api test --selectProjects integration e2e` with `DATABASE_URL`, the `S3_*` variables, `PUBLIC_ORIGIN`, `EMAILED_TOKEN_KEYS`, `SMTP_URL` and `MAIL_FROM` (fake values) set at job level |
| `image` | For `linux/amd64` and `linux/arm64` (one build per platform): builds the runtime image, runs a smoke test and fails if it contains a `schema-engine*` file, then builds the migrate image. On arm64 it also starts PostgreSQL with `docker compose up -d --wait postgres`, runs the migrate image on the empty database, and checks `prisma migrate status` and the `_prisma_migrations` row count against the migration folders |
| `publish` | Only for a push to `main` or a manual run started on `main`; skipped for every other branch, pull request and manual run. After `image` passed on both architectures: logs in to `ghcr.io` with `GITHUB_TOKEN`, rebuilds the runtime and migrate images for `linux/arm64`, pushes them under the full commit SHA, reads both back and prints their digests and compressed sizes, then logs out (see "Published images") |

CI starts PostgreSQL, MinIO, Mailpit and Redis from `docker-compose.yml`, so images and settings are defined once. The `integration` job sets no `REDIS_URL`: the application under test uses the in-memory realtime adapter, as on a laptop, and only the cross-process realtime specs reach the Compose Redis, through the address they build from `REDIS_PORT`. A change that passes locally with `pnpm lint`, `pnpm format:check`, `pnpm typecheck` and `pnpm test` should pass CI.

### The image

`apps/api/Dockerfile` builds one image with two entrypoints. Build it from the repository root:

```sh
docker buildx build --platform linux/arm64 -f apps/api/Dockerfile -t workaholyx-api:<tag> .
```

| Process | Command | Healthcheck |
| --- | --- | --- |
| API (default) | `node dist/main.js` | `GET /health/ready` |
| Worker | `node dist/worker.js` | `test -n "$(find /tmp/workaholyx-worker-ready -mmin -0.5)"` (shell form; file modified less than 30 s ago, §10) |

- A build without `--target` builds the last stage, `runtime`, which must stay last in the Dockerfile.
- The `image` job tags its images `workaholyx-api:<40-character commit SHA>-<amd64|arm64>` and `workaholyx-migrate:<40-character commit SHA>-<amd64|arm64>` and pushes nothing. Only the `publish` job pushes (see "Published images"). There is no mutable `latest`.
- The image has no `HEALTHCHECK`, because one image serves two processes; the run definition supplies it. It has no `curl`; the API check can use `node -e` with `fetch`.
- The base is the official Node image matching `.nvmrc`, pinned by digest. The process runs as the non-root user `node`.
- The runtime stage skips install scripts, so it holds no Prisma schema engine and cannot run `migrate`. The query compiler is WASM inside `@prisma/client`, so the app needs no engine at runtime.
- The runtime stage also copies the contracts build (`packages/contracts/dist`) with the package's own production dependencies (`zod`), because the API loads it at runtime. `jose` is an ES module that the compiled CommonJS loads with `require()`, as it loads NestJS; the smoke test checks it in the image.
- `.dockerignore` keeps environment files, repository metadata, documentation, tests and generated output out of the build context. No secret or `.env` belongs in an image; the container reads its configuration from the environment.

### The migrate image

The `migrate` target is the one migration executor of a deployed environment (`system-design.md` §6.1). Build it from the repository root:

```sh
docker buildx build --target migrate --platform linux/arm64 -f apps/api/Dockerfile -t workaholyx-migrate:<tag> .
```

- It holds the same production dependencies as the runtime image, the Prisma CLI they resolve, the schema engine for its target platform, `prisma.config.ts`, `prisma/schema.prisma` and `prisma/migrations`. It has no `dist`, no `.env` and no tests.
- It runs as `node` in `apps/api`. The default command is `prisma migrate deploy` (`node node_modules/prisma/build/index.js migrate deploy`), against `DATABASE_URL` from the environment. It is a one-shot container: it applies the pending migrations and exits.
- The engine is downloaded at build time by the `@prisma/engines` install script for the target platform, with checksum verification. That script does not fail on a failed download, so the build checks the engine itself: exactly one engine, every shared library found, and the engine and the CLI report their versions. The build therefore needs the network to Prisma's binary host; the container does not.
- `CHECKPOINT_DISABLE=1` turns off Prisma's update check, which would otherwise send the CLI version, OS and command to Prisma.

```sh
docker run --rm -e DATABASE_URL workaholyx-migrate:<tag>
docker run --rm -e DATABASE_URL workaholyx-migrate:<tag> node node_modules/prisma/build/index.js migrate status
```

`-e DATABASE_URL` without a value passes the variable from your shell, so the connection string does not appear in the command line. The container must reach PostgreSQL by name: attach it to the database's Docker network, for example `--network workaholyx_default` and the host `postgres:5432` for the local Compose stack.

### Published images

The `publish` job is the only way an image reaches the registry. A release is a `main` commit whose CI run is green, so the job runs only for a push to `main` and for a manual run started on `main` (Actions tab, workflow `CI`, "Run workflow"); everywhere else it is skipped.

| Target | Published as |
| --- | --- |
| `runtime` (API and worker) | `ghcr.io/yerikhowilliamt/workaholyx-api:<40-character commit SHA>` |
| `migrate` (migration executor) | `ghcr.io/yerikhowilliamt/workaholyx-migrate:<40-character commit SHA>` |

- Only `linux/arm64` is published, the architecture of the EC2 host. The tag is the full commit SHA and nothing else: no `latest`, no branch or version tag.
- Provenance and SBOM attestations are off, so each tag points at one image manifest, not an index. Its digest, which the job prints, is the one a deployment pins. The compressed size the job prints is the config plus the layers: what the registry stores and what a first pull downloads.
- The job rebuilds the images from the same commit, base image digest and lockfile as the images the `image` job tested. They are not byte-identical, because build timestamps differ. Re-running the job for the same commit pushes a new digest under the same tag, so a deployment records the digest it pulled.
- The labels `org.opencontainers.image.source` (this repository's URL) and `org.opencontainers.image.revision` (the commit SHA) are set at build time, so `docker inspect` shows the commit an image was built from.
- A package first pushed by a workflow with `GITHUB_TOKEN` is linked to this repository and private like it. Never push these names from a workstation: a package created outside the workflow is not linked, and the workflow's `GITHUB_TOKEN` can then no longer push to it.
- Pulling needs `docker login ghcr.io` with a token that has the `read:packages` scope.
- Creating a package, changing a package's settings (visibility, access) and deleting a package or a version need the project owner's approval.

### Deploying a release

The first deployed environment is one EC2 host. Its runbook is [`deployment.md`](deployment.md) §3: provisioning, host preparation, deploy, rollback, secret rotation and the verification checklist. A release is a `main` commit whose CI run is green, `publish` included; the operator copies that commit's `deploy/` files to the host and runs `deploy.sh` with its SHA.

| File in `deploy/` | Purpose |
| --- | --- |
| `compose.yml` | The production stack (project `workaholyx-ec2`): Caddy, API, worker, PostgreSQL and the one-shot `migrate`. The app images are pinned by commit SHA and digest |
| `Caddyfile` | The public surface: only `GET` and `HEAD /health/live` reach the API, everything else gets 404 |
| `app.env.example` | The variables `compose.yml` reads, with fake values (its `EMAILED_TOKEN_KEYS` placeholder is invalid on purpose). On the host `deploy.sh` renders `app.env`; it is ignored by git and never committed. `compose.yml` gives the API and the worker `S3_BUCKET_OPERATIONS`, `PUBLIC_ORIGIN` (`https://` and the site address) and `EMAILED_TOKEN_KEYS`, and no `SMTP_URL`, `MAIL_FROM` or `GOOGLE_CLIENT_ID` |
| `backup.sh`, `workaholyx-backup.service`, `workaholyx-backup.timer` | The database backup every 8 hours to the operations bucket (section 10, "Backup"). The operator installs the units and copies `backup.sh` next to `compose.yml` |
| `bootstrap-host.sh` | Prepares a new Amazon Linux 2023 arm64 host: Docker, the Compose plugin checked against its SHA-256, log rotation, the root-only `/srv/workaholyx` |
| `deploy.sh <full SHA>` | Deploys a published release: reads Parameter Store (both bucket names checked for their form, the emailed-token keys checked for their form without being printed), pulls both images and pins their digests in `app.env`, starts PostgreSQL, runs `migrate` and stops if it fails, then starts Caddy, API and worker and appends the release to `releases.log`. `--dry-run` prints the steps without running them and works anywhere |
| `compose.local.yml`, `smoke-test.sh` | The local smoke test of the production stack: `deploy/smoke-test.sh` builds both images, checks the static settings of `compose.yml` (`config --format json` with `jq`), starts the stack as project `workaholyx-ec2-smoke` and checks routing (Caddy answers 404 for every path but `/health/live`), published ports, health, the API's own routes on `127.0.0.1:3000`, the origin it received, the Google routes off, `jose` in the image, no email, an invalid key ring and an unreachable database each stopping the API and the worker with exit code 1 and a JSON log line only (nothing on stderr), the worker's memory against its 256 MiB, request IDs, a graceful stop and database durability. It binds ports 80, 443 and `127.0.0.1:3000` while it runs and removes its project, volumes included, when it exits |

Only the operator runs `bootstrap-host.sh` and `deploy.sh`, on the host, and each run against the environment needs the project owner's approval.

**Source:** `.github/workflows/ci.yml`, `apps/api/Dockerfile`, `.dockerignore`, `deploy/`, `deployment.md`, `system-design.md` §6.1.

## 12. Adding a module

The shape below is the convention for every business module; `modules/identity`, `modules/jobs`, `modules/organizations`, `modules/workspaces`, `modules/cards`, `modules/discussion` and `modules/notifications` follow it (`modules/operations` has no schema of its own; it owns every read and write of `operation_receipts` and holds the receipt mechanism every command uses).

1. **Contracts first.** Add the request schemas (DTOs) and the response models in `packages/contracts`, using the shared envelope, pagination meta, error codes and `limitedText` with a limit from `TEXT_LIMITS`. Add their unit tests there.
2. **Schema.** If the module needs tables, the ERD defines them and a migration adds them (see [section 5](#5-migrations)). A table or column the ERD does not specify needs approval.
3. **Service.** In `apps/api/src/modules/<module>/`, put policy and persistence in a service. Writes use `runInTransaction` with `lockRows` in the documented lock order. Take IDs from `uuidv7()`. Read limits from `AppConfig`, never from literals. Text limits are the exception in tests: replacing `AppConfig` does not change what the request schemas enforce (see [section 4](#4-configuration)).
4. **Controller.** Declare a Zod schema on every body, query and param. Return plain DTOs; use `cursorPage` for lists. Every route needs a verified session unless it is marked `@Public()` or `@AllowUnverified()` (section 8); read the user with `@CurrentUser()`. A domain error is `throw new ApiException('<CODE>')` (or `('<CODE>', 'body.field')` to name the request field it is about) with a code from the contracts; a plain Nest exception maps only to the generic codes. Give each route that can be abused a `@RateLimit` with its own name, or `consume()` a declared limit in the service.
5. **Signals.** A command that changes what a client shows sends its signals from `afterCommit`, in the branch that applied it, and fills the `invalidates` of its row in the path table; a membership change also revokes (section 8, "Realtime"). A module has no socket gateway of its own.
6. **Jobs.** Work that must happen after the commit, such as an email, is `enqueueJob` in the same transaction, with a payload of IDs only, and a handler in `JOB_HANDLERS` (section 10).
7. **Wire it.** Add the module to `AppModule` (and to `WorkerModule` if jobs use it). `ConfigModule`, `DatabaseModule` and `LoggerModule` are global: inject `AppConfig`, `PrismaService` and `ApiLogger` without importing them.
8. **Tests.** Unit tests for pure logic. Integration tests on real PostgreSQL for every database guarantee. Barrier tests for every concurrency claim. E2E tests for each endpoint against the contracts, including authorization failures and the error envelope.
9. **Regression.** Run `pnpm lint`, `pnpm format:check`, `pnpm typecheck` and `pnpm test`. Every earlier module's tests must still pass.

Code that every module needs goes to `common`; business rules stay in the owning module.

### Access checks for a module inside an organization

A module whose rows belong to an organization or a workspace (boards, cards and the rest) decides who may act with the policy functions of `modules/organizations/access.ts`, never with its own membership query. Each reads fresh rows through the client it is given and throws the wrong-actor answer of section 8:

| Function | Passes for | Otherwise |
| --- | --- | --- |
| `requireOrganizationMember(db, organizationId, userId)` | an `ACTIVE` organization episode | 404 without a current episode, 403 when `DEACTIVATED` |
| `requireOrganizationOwner(db, organizationId, userId)` | an `ACTIVE` `OWNER` episode | as above, and 403 for a `MEMBER` |
| `requireWorkspaceMember(db, workspace, userId)` | an effective workspace member, or an active Organization Owner | 404 or 403 (section 8) |
| `requireWorkspaceAdministrator(db, workspace, userId)` | an effective Workspace Owner, or an active Organization Owner | 404 or 403 |
| `requireWorkspaceOwner(db, workspace, userId)` | an effective Workspace Owner only, for a write on the workspace itself, its boards or its cards (FR-11, FR-13, FR-14, FR-15, FR-20, FR-32, FR-39, FR-41): an active Organization Owner without a workspace `OWNER` episode is 403, and a pending workspace answers 403 to its Organization Owner and 404 to anyone else | 404 or 403 |
| `workspaceReadableBy(workspaceId, organizationId, userId)` | the read rule of `requireWorkspaceMember` as one SQL condition, for a query that filters rows instead of refusing the caller (the inbox) | not a policy call: it returns a `Prisma.Sql` fragment. It is a second coding of the rule, so a change to `requireWorkspaceRole` must change it too (section 8, "Notification routes") |
| `refuseLastOwner(tx, organizationId, userId, workspaceId?)` | another effective active owner remains in every scope the change affects; with `workspaceId`, only that workspace is checked | 409 `LAST_OWNER` |

`isActiveOrganizationOwner` and `canAdministerWorkspace` answer the same questions as booleans, `currentOrganizationEpisode` and `currentWorkspaceEpisode` return the current episode or null, and `findWorkspace` returns a workspace with its organization ID (unlocked: only to learn which rows to lock).

**Lock, then check.** A write that depends on membership checks it under its locks, so a governance change committed while it waited is seen:

1. Find the scope without a lock (`findWorkspace`); a missing one is 404.
2. Lock top-down in the order organization, workspace, board, card, entity (section 8, "Transactions and locks"), each level in the mode its path has in the lock matrix of `system-design.md` §4.8.3. Only governance writes (memberships, invitations, organization metadata) take the organization row `FOR UPDATE`, which serializes them with every other change of that organization's memberships. Every other path takes it `FOR SHARE`: board, card and comment writes, workspace settings. Never lock the organization row `FOR UPDATE` for a write that is not governance; the lock-order check does not refuse it, only a lock test written from §4.8.3 does.
3. Read the workspace again under its lock, then call the policy function with `tx`, then read and check the target row.
4. A governance write takes its time once with `clockAfterLocks(tx)` after the last lock, and writes every timestamp of the write with it, `created_at` included; never `now()`, which is the transaction start, earlier than a lock wait. Then write and return. A read takes no lock and calls the same policy functions with the plain client.

**Workspace and board paths** (`modules/workspaces`) all take the organization row `FOR SHARE` first, then the rows below, and check authority under those locks with `requireWorkspaceOwner` (an effective Workspace Owner; an Organization Owner without that role is 403) or `requireWorkspaceMember`:

- workspace creation: the organization row only, and the creator's authority under it;
- settings, status labels and reviewer eligibility: the workspace row `FOR UPDATE`, and for reviewer eligibility the membership row `FOR UPDATE` after it;
- board create and update: the workspace row `FOR SHARE`, so owners write several boards at once while a settings change waits for them; update then takes the board row `FOR UPDATE`;
- the sort preference: the organization row `FOR SHARE` only, because it writes the caller's own row;
- reads take no lock. The board snapshot runs in one `REPEATABLE READ` `READ ONLY` transaction (`inReadOnlySnapshot`) with a fixed number of queries, so its columns and cards come from one view of the data.

**A command with an operation ID** (`modules/operations/receipts.ts`; the comment at its top has the full shape, and `test/support/operations-app.ts` is a working example) registers its receipt after its whole lock chain, never before: registered first, two duplicates deadlock, one holding the card row and the other the ID.

1. Before the transaction: `assertWithinHorizon(input.operationId, Date.now(), config.values.operationIds)`, and build the intent with `payloadHash(commandType, targets, input)`.
2. Inside `runInTransaction`: take the lock chain of the lock matrix, then `executeOnce(tx, intent, work)`. It registers the receipt (`INSERT ... ON CONFLICT (id) DO NOTHING`, which waits on the primary key for an in-flight transaction with that ID) and either returns the stored outcome without running `work`, or runs `work` and stores the outcome it returns before COMMIT.
3. `work` decides a refusal **before its first write** and returns `{ status: 'REJECTED', code }`; the transaction then commits the receipt and no change. Any throw rolls back the receipt with the work.
4. After COMMIT, return `answerOutcome(outcome)`: the `resultRef` of an applied outcome, the error envelope of a rejected one, and `OPERATION_NOT_APPLIED` for an ID that reconciliation fenced. Throwing inside the transaction instead would roll back the stored refusal.
5. A duplicate gets its stored outcome without any authority check in `executeOnce`: System Design §4.3 answers it subject to the actor's current read authorization and deletion redaction, so each command applies that itself.
6. A command that tells someone (FR-25) calls `recordNotifications` inside `work`, after its change row is written and with the change's `at`, then fills the `notifies` of its row in the path table (section 6). It never writes a notification after COMMIT or outside `executeOnce`: the receipt is what keeps a duplicate from writing a second one.
7. A command that changes a card also carries `expectedVersion` and `contextRef` (section 8, "Card routes"). Inside `work`, after its authority checks, it verifies the context (`verifyCardContext`), classifies itself against the later changes (`classifyStale`), then calls `requireAdmitted`. A conflict that `classifyStale` finds (`ConflictFound`) is recorded by `registerConflict` in the same transaction; a command that holds the board only `FOR SHARE` runs through `withObjectionChain`. It fills the `checks` of its row in the path table with the admission codes it answers.

Prove it with the barrier: the first request held before COMMIT, the second shown waiting with `waitUntilBlocked`, then the same outcome and one run of the work (section 7).

Examples of governance writes: `openScope` in `invitations.service.ts` and `lockWorkspace` in `memberships.service.ts`. Tests prove the order with the barrier (section 7): hold a governance change before COMMIT, show with `waitUntilBlocked` that the command waits on the organization row, then check the answer it gives after the change committed.

**Source:** `system-design.md` §4.1, §4.2, §4.6 and §4.8.3, `apps/api/src/common/`, `apps/api/src/modules/organizations/access.ts`, `apps/api/src/modules/workspaces/`, `apps/api/src/modules/operations/`, `apps/api/src/modules/notifications/`, `packages/contracts/src/`.

## 13. Changes that need the project owner's approval

Do not make these changes on your own judgment. Propose them, and wait for the project owner's explicit approval:

- Adding, removing or upgrading any package in any `package.json`, including through a generator such as `pnpm dlx` or `npx`.
- Any schema object (table, column, type, constraint, index, trigger, function) that the ERD does not specify or that differs from it, and any edit to a migration that has already been committed (add a new migration instead).
- Creating, changing or deleting any cloud or external resource (hosting, GitHub repository settings or secrets, DNS, email provider), or spending credit.
- Changing a configured value in System Design §6.2.
- Running any command against a deployed environment: its data, journals, backups or restores.
- Any destructive or irreversible operation: deleting files you did not create, `git reset --hard`, `git clean`, a force push, removing Docker volumes, dropping a database other than a test harness's own, `prisma migrate reset`.
- After the backend is finished and its API is frozen: any change to the v1 API contract (endpoints, `packages/contracts` schemas, error codes, socket events).

Two more rules apply to all changes:

- The product requirements, System Design, ERD and ADRs are approved documents. Never bend a business rule, schema element or configured value to make code easier. If the design looks contradictory, stop and raise it. A change is a documented revision: proposed, approved, versioned and noted in the document. An ADR is never edited except to mark it superseded by a new one.
- Nothing unspecified is enabled. Do not add a user-facing action or permission that the requirements do not specify, and report any security setting the design leaves open (for example CORS, cookie flags, rate limits) together with the value you chose.

## 14. Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `Invalid environment: DATABASE_URL (missing)` or another variable named (the `problem` of a `startup.failed` line) | `.env` is missing or incomplete, for example `PUBLIC_ORIGIN (missing)` or `EMAILED_TOKEN_KEYS (missing)` in an `.env` older than the identity work. Compare it with `.env.example`, then `cp .env.example .env`. |
| `Cannot connect to the database: ...` | The services are not up. `docker compose up -d`, then `docker compose ps -a` until they are healthy. |
| `Integration tests need the Compose PostgreSQL (docker compose up -d): ...` | Same: start the services and check `DATABASE_URL`. |
| Email tests fail with a refused connection to `127.0.0.1:1025` or `8025` | Mailpit is not running. `docker compose up -d mailpit`, then `docker compose ps -a` until it is `healthy`. |
| Realtime or readiness tests fail with a refused connection to `127.0.0.1:56379` | Redis is not running. `docker compose up -d redis`, then `docker compose ps -a` until it is `healthy`. |
| `typecheck` or `build` cannot find `src/generated/prisma` | The client was not generated. `pnpm install`, or `pnpm --filter @workaholyx/api run postinstall`. |
| `pnpm install` fails on an unreviewed build script | A new dependency ships an install script. It must be reviewed in `pnpm-workspace.yaml` (`allowBuilds`); adding a dependency needs approval. |
| `pnpm install` times out on the registry | A slow link to the npm registry. Retry; the cache makes later runs fast. |
| Port already in use on `docker compose up` | Something else holds 55432, 9000, 9001, 1025, 8025 or 56379. Stop it, or override the port in `.env`. |
| Jest `ExperimentalWarning` about VM Modules | Expected (see [section 3](#3-commands)). |
| Test databases left behind after an interrupted run | Ctrl-C skips the global teardown. With no test run active, list them with `SELECT datname FROM pg_database WHERE datname LIKE 'workaholyx\_test\_%';` and drop each one with `DROP DATABASE "<name>" WITH (FORCE);`. |
| `Exceeded timeout of 30000 ms` in an integration or e2e test | More than 30 s is not a slow setup (clone up to 3.4 s, `TRUNCATE` up to 4.9 s as measured): look for a hang, such as a lock never released or a promise never settled. Do not raise the limit to get green. |
| `operations-cross-process` fails in `beforeAll` with `The API build failed:` or `The API process exited with ...` | The spec builds and starts the API itself, and the error carries the output of `tsc` or of the process: fix what it names (a type error, a missing `.env` variable). `Exceeded timeout` there on a busy machine: the hook has 180 s and the build alone took 77 s under a load average of 19; wait for the load to drop, do not raise the limit. |
| Two stacks, one host | Compose names the project `workaholyx`, so a second checkout reuses the first one's containers and volumes. Stop the first with `docker compose down`, or set `COMPOSE_PROJECT_NAME` and different ports. |

**Source:** the error messages in `apps/api/src/common/config`, `apps/api/src/common/database/prisma.service.ts` and `apps/api/test/integration/global-setup.ts`; `apps/api/test/support/mailpit.ts`, `apps/api/test/support/api-process.ts`; `docker-compose.yml`.

## 15. Comments

A comment says what the code cannot say for itself.

- **Explain why, not what.** A reason, a constraint, a trap, or where the rule comes from (`system-design.md` §4.8.3, `erd.md` §5.2, an ADR, an RFC). A comment that repeats the line below it is deleted.
- **Document a contract where the signature does not state it.** An exported function, class or type gets a `/** ... */` comment when its name and types do not already tell what it guarantees, what it returns and when it fails. A file that sets a pattern, such as a helper or a test harness, starts with a header comment, with a usage example where one helps.
- **No history and no dead code.** How the code came to be belongs in the commit message. Commented-out code is removed.
- **A reference must open for a reader of this repository.** Sections of the PRD, System Design, ERD and ADRs, and their IDs (`FR-11`, `D-21`, `Q-18`, `V-09`), are fine. A private note, a ticket or a review ID is not: state the fact itself.
- **A phase or task ID** such as `B1.5` may mark where something was introduced. It is the ID at the end of that commit's subject, so `git log --grep "(B1.5)"` finds it.
- **A deliberate shortcut** is marked `shortcut: <the limit>, <when to upgrade>`, so `grep` finds every one.

**Source:** the header comments of `apps/api/src/common/database/transaction.ts` and `apps/api/test/support/barrier.ts` (a file header with a usage example); `apps/api/src/modules/jobs/job-runner.ts` (a marked shortcut).
