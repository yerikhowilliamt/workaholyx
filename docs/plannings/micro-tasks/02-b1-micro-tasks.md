# Micro-Task Plan: Phase B1 — Identity, Governance and Jobs

## 1. Scope

This plan breaks down [Phase B1](../02-b1-identity-governance.md) of the [implementation plan](../README.md) into micro-tasks. Scope is **backend-only**: accounts and sessions, organizations and workspaces, invitations, membership episodes and cascades, reviewer eligibility, the central authorization policy, the durable job runner, and the email effect. No boards or cards (B2), no realtime (B3), no S3 journals (B5), no frontend code.

Task IDs use the `B1.N` form so they are not confused with phase names or with the B0 tasks. B1 starts after B0 is closed (the B0 phase-close entry in `docs/logs/tasks/`). The deployment track (DT) may run alongside.

**Rules that apply to every task below:**

- Each task follows the module recipe in [`docs/guide.md`](../../guide.md) §11: a module folder, request and response schemas in `packages/contracts`, database work through `runInTransaction` and `lockRows` in the ADR-0002 order, tests next to the code, and the full check (`pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test`, `pnpm --filter @workaholyx/api test:integration`).
- Endpoint paths named below are proposals. They are fixed by the frontend integration contract at the Backend Gate; until then a task may adjust a path, and says so in its handoff.
- A task that adds an environment variable adds it to `.env.example` with an obviously fake value and to the configuration table in `docs/guide.md` §4 (both are part of its Scope). A task that adds or changes a root script or a setup step also updates the Commands section of `AGENTS.md`.
- A task that adds a package lists it under **Approval gate** in its Notes. The package needs approval before it is added (AGENTS.md gate 1); none is exempt in B1. The list for the whole phase is in §2.
- New constants that are not System Design §6.2 rows (lease length, backoff, password parameters, rate-limit values) go in the configuration module in a section marked as not §6.2, with a comment saying why. Each is reported as a chosen value. Changing a §6.2 row is gate 4 and is not part of any task here.
- Tests follow the evidence rules in AGENTS.md: real PostgreSQL for database guarantees, the B0.8 barrier with a `pg_locks` or `pg_stat_activity` proof for every interleaving claim, fault injection for the email effect. A barrier test also gets a negative control (the same test fails when the lock or guard is removed), as in B0. Tests age a session, token or invitation by writing timestamps or by an injectable clock, never by sleeping.
- Staged schema ([README §7](../README.md)): B1 creates every ERD object it uses exactly as the ERD specifies. No object in B1 references a table that a later phase creates, so no staged column is added here. Enums are created with all their ERD values in the first task that needs them. **Path table:** README §4 rule 6 starts at B2, so no task here adds a path-table entry; B1.15 declares the lock chains that the B2 path table will extend.
- Security settings that the design leaves open (cookie flags, CORS and origin values, rate-limit values, password rules, Argon2 parameters, status codes for unknown resources) are chosen in the task, listed in its handoff as a security setting, and shown to the user at the next handoff (AGENTS.md hard rule "Nothing unspecified is enabled").

### Decisions on the open points (settled 2026-10-01)

These came from reading the approved documents against the phase plan. On 2026-10-01 the user chose the proposed default for all seven. The table records each decision; the tasks apply it and report it in their handoffs. Point 1 changed the phase plan wording (§6 step 8 and the scope list), and that plan was revised the same day. Point 3 was revised the same day, after a review found that its first default conflicted with ERD §2.1; the user approved the revision.

| # | Point | Where | Decision (the former proposal) |
| --- | --- | --- | --- |
| 1 | The phase plan §6 step 8 lists an invitation "expiry job", but the ERD `JobType` enum has no such value, and adding one would be a schema change (gate 2). | B1.20–B1.23 | Expire lazily: a `PENDING` row past `expiresAt` is marked `EXPIRED` under the organization lock whenever it is touched (create, resend, accept), as ERD §5.2 already describes. No expiry job. The phase plan wording was corrected on 2026-10-01 (§2 scope list and §6 step 8). |
| 2 | PRD FR-01 requires email verification but specifies no "resend verification email" action, so a user whose 24-hour token expired is stranded. | B1.6 | Do not add it (PRD §8.1). Report the gap at the B1.6 handoff; the user decides whether to add an action through a PRD revision. |
| 3 | How a Google-first account gets `emailVerifiedAt` is not specified (System Design §8.1 only says Google-hosted email is authoritative in some cases). | B1.12 | Revised 2026-10-01. The ERD restricts only password registrations while `emailVerifiedAt` is NULL, and the first default left a Google account with a non-Google email no way to verify. Now: a Google account can use the application. `emailVerifiedAt` is set when the verified ID token says `email_verified` and the address is Google-hosted (a `gmail.com` address or a token with the `hd` claim); otherwise it stays NULL and B1.12 sends an `EMAIL_VERIFICATION` link through the B1.6 flow (an existing token purpose, no schema change). Accepting an invitation requires a verified email (FR-02). |
| 4 | The initial value of `Workspace.reviewRequired` at creation is not specified, and FR-06 does not mention it. | B1.18 | The creating request carries it explicitly as a required field; there is no server default. |
| 5 | The System Design §4.8.3 lock matrix has no row for organization creation, organization metadata edit or workspace creation. | B1.17, B1.18 | Organization creation takes no lock (the row is new). Organization metadata edit takes the organization row `FOR UPDATE` directly (an upgrade from `FOR SHARE` is forbidden by the B0.7 helper). Workspace creation takes the organization row `FOR SHARE`. Reported as a design observation. |
| 6 | Who may list the members of an organization or workspace is not specified. | B1.28 | An active member of a scope sees the members of that scope (name, role, status; reviewer eligibility in a workspace); an active Organization Owner sees every workspace of the organization. |
| 7 | "Effective active owner" (System Design §4.2) is read as: the workspace episode is `ACTIVE` with role `OWNER` **and** the organization episode is `ACTIVE`. An Organization Owner without a workspace role is not a Workspace Owner. | B1.24–B1.26 | Use this reading. It is the interpretation a blind-spot audit should attack, so the handoff after B1.26 asks for one. |

## 2. Sequencing Overview

Sizes: S about 2–3 hours, M about 4–5, L about 6–8. The phase estimate (90–130 focused hours) stays in the phase plan; re-estimate at the end of each handoff group from the hours actually spent.

1. **Jobs and email foundation.** B1.1 → B1.2 → B1.3 → B1.4. The job runner and the token and email pieces come before any flow that sends mail.
2. **Password and session foundation.** B1.5 is a spike-like task with a **stop point** (Argon2id parameters on an ARM container, and the library working in the production image). Then B1.6 → B1.7 → B1.8 → B1.9 → B1.10 → B1.11.
3. **Google.** B1.12 → B1.13. Identity is complete after B1.13.
4. **Governance foundation.** B1.14 (schema) → B1.15 (lock helpers, **stop point**). Nothing below this line is written until the organization-row lock helper is proven.
5. **Authorization policy, organization and workspace.** B1.16 → B1.17 → B1.18 → B1.19.
6. **Invitations.** B1.20 → B1.21 → B1.22 → B1.23.
7. **Membership lifecycle.** B1.24 → B1.25 → B1.26 → B1.27. The lifecycle commands come after invitations, because every episode they act on is created by an invitation.
8. **Reads and phase evidence.** B1.28 → B1.29 → B1.30. B1.29 is the V-01 barrier suite; if it fails, the phase does not close.

| Handoff group | Tasks | Size |
| --- | --- | --- |
| 1. Jobs and email | B1.1–B1.4 | S, M, M, M |
| 2. Password hashing (stop point) | B1.5 | S |
| 3. Registration, security events and sessions | B1.6–B1.8 | M, S, M |
| 4. CSRF, rate limits and password recovery | B1.9–B1.11 | S, S, M |
| 5. Google | B1.12–B1.13 | M, M |
| 6. Governance foundation (stop point) | B1.14–B1.15 | L, M |
| 7. Policy, organization and workspace | B1.16–B1.19 | M, M, M, M |
| 8. Invitations | B1.20–B1.23 | M, M, M, L |
| 9. Membership lifecycle | B1.24–B1.26 | L, M, L |
| 10. Reviewer eligibility and reads | B1.27–B1.28 | S, M |
| 11. V-01 suite (stop point) | B1.29 | L |
| 12. Phase evidence | B1.30 | M |

**Packages that will need approval in B1** (each is listed again in its task; the user may approve per task or per list): an email transport library (B1.4), an Argon2id library (B1.5), a cookie-parsing package if the platform's own helper is not enough (B1.8), and the official Google ID-token verification library (B1.12). Rate limiting and CSRF are built in-house (B1.9, B1.10), so no package is expected for them; if a task finds it needs one, it stops and asks.

**New environment variables** (each added with a fake value to `.env.example` by the task that needs it): a versioned auth-token key set (B1.4), `APP_BASE_URL` for links in emails (B1.4), SMTP host, port and sender (B1.4), `ALLOWED_ORIGINS` (B1.9), `GOOGLE_CLIENT_ID` (B1.12). The real Google OAuth client ID is a manual setup by the user and is needed only for a manual smoke check; tests use a fake verifier.

## 3. Backend Micro-Tasks

### A. Jobs and email foundation

### [B1.1] Identity schema

- **Scope (do exactly this):** Add one migration and the Prisma models for the `AuthTokenPurpose` enum (all three values) and the ERD §2.1 tables `users`, `password_credentials`, `google_identities`, `auth_tokens` and `sessions`, with the ERD constraints: `citext` columns (enable the `citext` extension in the migration; no earlier migration does it), unique `email`, unique `tokenVerifier` on both token tables, unique `GoogleIdentity.userId` and `providerSubject`, CHECKs for nonblank trimmed names with length at most 100, and every FK `ON DELETE RESTRICT` (ERD §5.1). Add seed-free test factories (`createUser`, `createPasswordCredential`, `createSession`, `createAuthToken`) beside the existing integration helpers.
- **Depends on:** B0 closed.
- **Do NOT touch:** governance tables, the `Job` table, any controller or endpoint, `packages/contracts`.
- **Acceptance criteria:** `pnpm migrate` applies on a clean database and `migrate:diff` reports no drift; integration tests show that two emails differing only by case are rejected, a blank name and a 101-character name are rejected, duplicate `tokenVerifier` and duplicate `providerSubject` are rejected, a second Google identity for one user is rejected, and deleting a referenced user is refused.
- **Notes:** Follow `apps/api/prisma/migrations/README.md` for the raw SQL parts. Email normalization (trimming) is application code in B1.6; `citext` handles case only. The `Session` and `PasswordCredential` `updatedAt` fields are "current" fields (ERD §1.1).

### [B1.2] Job table, enqueue and claim

- **Scope (do exactly this):** Add the `JobType` and `JobStatus` enums with all ERD values and the `jobs` table (ERD §2.7) in one migration, with the Q-14 partial index (`runAfter` where status is `PENDING` or `FAILED_RETRYABLE`) and the expression index on `payload->>'cardId'`. Implement `enqueueJob(tx, …)`, which runs inside the caller's transaction, validates the payload against a per-type Zod schema registered in the Jobs module (unknown type or extra fields are rejected), and returns the existing job when the `idempotencyKey` already exists. Implement `claimJobs(limit, workerId)`: one short transaction that selects due `PENDING` and `FAILED_RETRYABLE` rows `FOR UPDATE SKIP LOCKED`, sets `RUNNING`, the lease owner and expiry, increments `leaseGeneration` and `attempts`, and commits.
- **Depends on:** B1.1.
- **Do NOT touch:** the worker loop and completion or retry (B1.3), any handler (B1.4), `SEND_EMAIL` payload schema (B1.4).
- **Acceptance criteria:** integration tests prove that enqueue is atomic with the caller's transaction (a rollback leaves no job); a duplicate key returns the first job and creates no second; with a barrier, worker A holds a claim transaction open and worker B, running concurrently, receives only rows A did not lock and is shown not waiting on them (`pg_locks`); a due-time filter skips jobs whose `runAfter` is in the future; every job row written has identifiers only.
- **Notes:** Payload schemas live in the Jobs module so a handler and its enqueue site share one definition. The claim batch size and lease length are new non-§6.2 constants (see §1). The `Job` index on `payload->>'cardId'` is created here because the table is; its readers arrive in B5.

### [B1.3] Job execution: lease fencing, backoff, dead state and crash recovery

- **Scope (do exactly this):** Implement the runner loop used by `worker.ts`: claim, run the handler outside any transaction, then record the result with `UPDATE … WHERE id = $id AND leaseGeneration = $claimed`. Success sets `SUCCEEDED` and `completedAt`. A thrown error sets `FAILED_RETRYABLE` with a bounded exponential backoff (a cap) and a sanitized `lastError` (truncated, no payload, no stack text from the handler). After `maxAttempts` the job becomes `DEAD` and is logged at error level with its ID and type only. A `RUNNING` job whose lease expired is claimable again with a new generation. Add graceful shutdown: stop claiming, wait for in-flight jobs up to a timeout, release nothing silently. Register the runner in `worker.module.ts`.
- **Depends on:** B1.2.
- **Do NOT touch:** the API process, `SEND_EMAIL` (B1.4), the worker readiness-file logic from B0.11 beyond what registration needs.
- **Acceptance criteria:** integration tests with barriers prove that a stalled worker whose lease was reclaimed records nothing (its completion update affects zero rows, is logged, and the final state is the second worker's result); a handler that always throws reaches `DEAD` after `maxAttempts` with growing, capped delays; a claimed job whose handler never returns (blocked on a barrier, standing in for a crashed process) is reclaimed by a second runner once its lease has expired (set directly, not waited for) and completed; `lastError` never contains the payload; shutdown waits for an in-flight job.
- **Notes:** Override lease and backoff through the testing-module configuration provider, not the environment (B0.3 rule). No sleeping to wait for a lease: set `leaseExpiresAt` directly or use the clock the runner is given. Handlers must be idempotent by contract; say so in the module's doc comment. The SIGKILL test of a real worker process is in B1.30: process tests spawn `dist/`, and `src/testing/**` is excluded from the build (`apps/api/tsconfig.build.json`), so a test-only handler cannot run in a child process. Reclaiming an expired `RUNNING` job is not served by the Q-14 partial index; at this scale that is acceptable, and an index for it would be a schema object outside the ERD (gate 2).

### [B1.4] Token derivation, mail transport and `SEND_EMAIL` for auth tokens

- **Scope (do exactly this):** Implement `deriveToken(keyVersion, purpose, rowId)` as `base64url(HMAC-SHA256(K[v], purpose ‖ rowId))` and `verifierOf(token)` as SHA-256, with a constant-time comparison helper (System Design §6.2, D-21). Load a versioned key set from the environment at startup and fail on a missing current key. Add an `EmailTransport` port, an SMTP adapter (Mailpit locally) and a fake transport for tests. Add the `SEND_EMAIL` handler for one payload kind, `AUTH_TOKEN` (`{ kind, tokenId }`): load the row, skip the send when the token is consumed, expired or its user is missing (the job still succeeds), otherwise re-derive the token, build the link from `APP_BASE_URL`, and send a plain-text message. Define the `SEND_EMAIL` payload schema as a discriminated union so B1.20 can add `INVITATION`. Add `mailpit` to the services that `.github/workflows/ci.yml` starts (both `docker compose up -d --wait` steps), so the SMTP test runs in CI, and update the CI description in the `AGENTS.md` Commands section and `docs/guide.md` §12.
- **Depends on:** B1.1, B1.3.
- **Do NOT touch:** registration, reset and any endpoint (B1.6, B1.11), the invitation payload kind (B1.20), choosing a production email provider (decided in FV), every other CI step.
- **Acceptance criteria:** unit tests show derivation is deterministic and changes with the key version, purpose and row ID, and that the verifier matches what a stored row would hold; integration tests run enqueue → runner → fake transport and show one message with the expected link; a transport that fails once and then succeeds sends the byte-identical link on the retry; a consumed or expired token sends nothing; a scan of the job payload JSON and the captured logs finds neither a token nor the key; one test against Mailpit over real SMTP delivers a message, and the changed workflow starts Mailpit before the integration step (checked the way B0.12 checked the workflow).
- **Notes:** The key set never appears in job payloads or logs; add its name to the redaction list if it is not covered. A `GOOGLE_LINK` token is not emailed but is derived the same way in B1.13. **Approval gate:** an SMTP client library (for example `nodemailer` and its type package).

### B. Password hashing

### [B1.5] Argon2id hasher and parameter benchmark (stop point)

- **Scope (do exactly this):** Add a `PasswordHasher` port with `hash`, `verify` and `needsRehash`, backed by an Argon2id library, storing the encoded hash with its parameters. Benchmark candidate parameters inside a `linux/arm64` container limited to 2 GiB of memory (the t4g.small candidate, System Design §7.1) and record the timings. Propose parameters, with the OWASP Password Storage guidance as the floor, and put the chosen set in the configuration module as a versioned non-§6.2 constant. Confirm the library installs and runs in the production image built with `--no-optional` on both `linux/amd64` and `linux/arm64`, and, only if that needs it, adjust `apps/api/Dockerfile` and the CI image-contents check minimally.
- **Depends on:** B0 closed (it needs no schema).
- **Do NOT touch:** registration, login or any endpoint (B1.6 and later); the rest of the CI workflow.
- **Acceptance criteria:** unit tests show that a hash verifies the right password and rejects a wrong one, two hashes of one password differ, `needsRehash` is true for a hash made with weaker parameters, and a malformed hash returns false instead of throwing; the benchmark table (parameters, p50 and p95 time, peak memory, platform) is in the handoff; the image-contents check and the amd64 smoke test pass with the library; the arm64 image builds and the library loads in it.
- **Notes:** **Stop point.** Report the benchmark and the proposed parameters and wait for the user before B1.6 depends on them. Some Argon2 packages ship their native code as optional platform packages, which `--no-optional` drops; check this before choosing (B0.12 built the image to catch exactly this). Password length bounds are a security setting the PRD leaves open: propose them here and record them for B1.6. **Approval gate:** an Argon2id library (candidates: `argon2`, `@node-rs/argon2`); any build tooling it adds to the image counts as an incidental Dockerfile edit to list in the report.

### C. Authentication core

### [B1.6] Registration and email verification

- **Scope (do exactly this):** Add `POST /auth/register` (name, email, password) and `POST /auth/verify-email` (token) with their schemas in `packages/contracts`. Registration, in one transaction, creates the user (`emailVerifiedAt` NULL), the password credential, an `EMAIL_VERIFICATION` token (24 hours, from the configuration) and a `SEND_EMAIL` job. Verification looks the token up by its verifier and consumes it with a conditional update (`consumedAt IS NULL AND expiresAt > now()`) in the same transaction that sets `emailVerifiedAt`.
- **Depends on:** B1.4, B1.5.
- **Do NOT touch:** sessions, login, logout (B1.8), password reset (B1.11), Google (B1.12).
- **Acceptance criteria:** a registration creates the three rows and one job and no email is sent inline; a registration for an existing email returns the same response and creates nothing (the choice is reported); with a barrier, two concurrent verifications of one token leave exactly one success and one rejection; an expired, consumed or unknown token gets one generic error; the application is unusable for the account until verified (checked once B1.8 exists, and recorded as a deferred check here); no log line or response contains the password or a token.
- **Notes:** Open point 2 (no resend-verification action) is reported here, not worked around. Trim and bound the name and email with the §6.2 limits; apply the password bounds recorded by B1.5.

### [B1.7] `SecurityEventPublisher` port and local adapter

- **Scope (do exactly this):** Define the port and a typed event union for the events System Design §5.4.4 lists: membership end, membership deactivation, reviewer-eligibility revocation, password change, password reset, Google link, and session revocation. Each event carries identifiers and times only. Add a helper that registers the publish as a post-commit callback of the B0.7 transaction helper, and a local adapter that writes a structured log line (identifiers only) plus a capturing adapter for tests. A publish failure is logged at error level and never changes the committed outcome. Callers are added by the tasks that reduce access, starting with logout in B1.8.
- **Depends on:** B1.6 (order only; it needs nothing but the B0.7 transaction helper).
- **Do NOT touch:** the S3 journal adapter (B5), sessions and every other command (the task that owns a command adds its call).
- **Acceptance criteria:** unit and integration tests show that nothing is published when the transaction rolls back, that the event is published after commit, that an adapter that throws does not fail the command, and that the schema rejects an event carrying an extra field such as a token or hash.
- **Notes:** The port is a seam: B5 adds the S3 adapter without changing callers. It comes before sessions so that every session revocation, logout included, is journaled from the start. No access-reducing task may skip it; the handoff of each such task lists the event it publishes.

### [B1.8] Sessions, login, logout and the authentication guard

- **Scope (do exactly this):** Implement the session service: a random 256-bit secret in an HTTP-only cookie, `tokenVerifier = SHA-256(secret)`, absolute expiry 30 days, idle expiry 7 days with a throttled `lastSeenAt` update, revocation, and a `revokeAllExcept` helper. Every session revocation, logout included, publishes the session-revoked event after commit through B1.7. Add `POST /auth/login`, `POST /auth/logout` and `GET /me` (user ID, name, email). Login requires a verified email, refuses password sign-in while `requiresReset` is set (only after the password itself was checked), returns one generic error for an unknown email or a wrong password (verifying against a dummy hash so timing does not reveal which), and issues a new session identifier every time. Add a global default-deny authentication guard with a `@Public()` marker, applied to the health, registration, verification and login routes.
- **Depends on:** B1.6, B1.7.
- **Do NOT touch:** CSRF and origin checks (B1.9), rate limits (B1.10), password change and reset (B1.11), memberships.
- **Acceptance criteria:** integration tests (real HTTP, real database) cover: login and `GET /me`; an unverified account cannot log in; an expired idle session and an expired absolute session are rejected (aged by writing timestamps); a revoked session is rejected; logout is idempotent and publishes the session-revoked event only after commit; two logins make two distinct sessions; the raw cookie secret appears nowhere in the database or the logs; every route not marked public rejects an anonymous request; the dummy-hash path runs for an unknown email.
- **Notes:** Cookie `Secure`, `SameSite`, name and path are security settings to choose and report (System Design §8.1; the Google flow is an ID-token post, not a redirect). The `lastSeenAt` throttle interval is a new non-§6.2 constant. **Approval gate:** a cookie-parsing package only if Express's own facilities are not enough.

### D. Hardening and recovery flows

### [B1.9] CSRF protection and the origin allow-list

- **Scope (do exactly this):** Add a global guard for state-changing methods that rejects a request whose `Origin` (or, when absent, `Referer`) is not in the `ALLOWED_ORIGINS` allow-list, and rejects `Origin: null`. For requests that carry a session, also require a CSRF token header whose value is derived from the session ID with the server key under its own purpose label (for example `HMAC-SHA256(K[v], "CSRF" ‖ sessionId)`), so it can never equal an emailed token (no new column), returned by `GET /me` and by login. Export the origin check as a function the Socket.IO handshake can reuse in B3. Decide and report the CORS behavior (no wildcard; credentials only for allow-listed origins).
- **Depends on:** B1.8.
- **Do NOT touch:** Socket.IO (B3), rate limiting (B1.10), the session table (no CSRF column).
- **Acceptance criteria:** integration tests show that a state-changing request is rejected with the error envelope when the origin is missing, wrong or `null`; rejected when the origin is allowed but the token is missing or wrong; accepted with both right; unaffected for safe methods; the login request (no session yet) is subject to the origin check only; the token of one session does not work for another.
- **Notes:** The plan asks for CSRF protection and an origin allow-list, so both exist; the derived token avoids a schema change (gate 2). The session secret is never stored, so the derivation uses the session ID. The allow-list value for local development is an obviously local origin.

### [B1.10] Rate limiting

- **Scope (do exactly this):** Implement in-memory counters and a guard with a per-route declaration. Authenticated requests are limited per account and route; unauthenticated requests per client IP and route, where the client IP is taken from a forwarded header only when the peer address is in the configured trusted-proxy list (B0.10). Return 429 with the error envelope and a `Retry-After` header. Bound memory by evicting expired buckets. Apply it to register, verify, login (and, once they exist, reset and Google routes), plus a generous default for authenticated routes.
- **Depends on:** B1.8.
- **Do NOT touch:** Redis or any shared counter (B3 handles the two-process profile), WebSocket limits (B3), file-transfer limits (B2).
- **Acceptance criteria:** tests with an injectable clock show the boundary request, the window reset, isolation between routes and between accounts, that a forwarded header from an untrusted peer is ignored and cannot be used to evade the limit, and that a request over the limit never reaches the handler; the chosen values are in the configuration module and listed in the handoff.
- **Notes:** Rate-limit values are a reported security setting. V-13 later confirms they do not throttle the 15-user workload; here, state the arithmetic (limit versus the documented workload) in the handoff. Counters reset on restart; that limitation is documented in the module.

### [B1.11] Password reset and password change

- **Scope (do exactly this):** Add `POST /auth/password-reset/request` (always the same response; sends only when the account has a password credential), `POST /auth/password-reset/confirm` (token, new password) and `POST /account/password/change` (current and new password, authenticated). Reset creates a `PASSWORD_RESET` token (1 hour) and a `SEND_EMAIL` job; confirm consumes the token atomically, sets the new hash, clears `requiresReset`, revokes every session of the user, consumes the user's other outstanding reset tokens, and publishes the password-reset and session-revoked events. Change verifies the current password, sets the new hash, revokes the user's other sessions, rotates the current session, and publishes the password-change event and a session-revoked event for each revoked session.
- **Depends on:** B1.7, B1.10.
- **Do NOT touch:** adding a password to a Google-first account (B1.13), `requiresReset` being set (B5's restore reconciliation sets it; this task only clears it).
- **Acceptance criteria:** integration tests show that after a reset every old session is rejected and the new password logs in; a second use of the same token is rejected (barrier: two concurrent confirmations leave one success); an expired token is rejected; after a change the other sessions are revoked and the current session keeps working under a new identifier; the request endpoint answers the same for an unknown email, a Google-only account and a password account; the events are published after commit; the reset link in the email is the same on a retried job.
- **Notes:** Consuming the user's other reset tokens and not emailing a Google-only account are reported choices (the PRD is silent; both are the safer direction). Rate limits from B1.10 apply to the request route.

### E. Google

### [B1.12] Google ID-token verification, sign-in and registration

- **Scope (do exactly this):** Add a `GoogleIdTokenVerifier` port that checks signature, issuer, audience (`GOOGLE_CLIENT_ID`) and expiry and returns the subject, email, whether Google says the email is verified, name and hosted-domain claim; an adapter on the official library; and a fake for tests. Add `POST /auth/google` (the ID token): a known subject signs in; an unknown subject whose email is not used by any account creates a user (no password credential) and a `GoogleIdentity` and signs in, with `emailVerifiedAt` set by the §1 point 3 rule; when it stays NULL, the same transaction creates an `EMAIL_VERIFICATION` token and a `SEND_EMAIL` job, verified through the B1.6 route; an unknown subject whose email matches an existing account is rejected with an error that tells the user to sign in to that account and link Google (no merge, AC-31). Every sign-in issues a new session identifier.
- **Depends on:** B1.9, B1.10, B1.11.
- **Do NOT touch:** explicit linking and adding a password (B1.13), the real Google Cloud project (manual setup by the user).
- **Acceptance criteria:** integration tests with the fake verifier cover the three cases above; two concurrent first sign-ins with one subject create exactly one user (barrier on the unique constraint, and the loser signs in as the winner); an ID token with a wrong audience, wrong issuer or expired claim is rejected at the adapter level; both branches of the §1 point 3 rule are covered: a verified Google-hosted email is stored as verified and sends nothing; any other email stays unverified, receives one verification email, becomes verified through the B1.6 route, and until then the account can use the application but cannot accept an invitation (checked again in B1.22).
- **Notes:** Decision recorded in §1, point 3. If the library cannot be tested against locally generated keys, say exactly which claim checks are covered by the adapter test and which only by a manual check with a real client ID; do not report the adapter as verified for what was not exercised. If Google sends no name, fall back to the part of the email before the `@` and report it. **Approval gate:** the official Google ID-token verification library (`google-auth-library`).

### [B1.13] Add a password to a Google account and link Google explicitly

- **Scope (do exactly this):** Add `POST /account/password` (authenticated; creates a `PasswordCredential` for an account without one; rejects if one exists, pointing to the change route). Add `POST /account/google-link/start` (authenticated), which creates a `GOOGLE_LINK` token (10 minutes, derived like the others, returned to the client and not emailed), and `POST /account/google-link/complete` (state token and Google ID token), which consumes the token for the same user, verifies the ID token, inserts the `GoogleIdentity` and rotates the session. Publish the password and Google-link events, and the session-revoked event for the session replaced by the rotation.
- **Depends on:** B1.12.
- **Do NOT touch:** unlinking, email change, account merge (all excluded by AC-49), the sign-in route.
- **Acceptance criteria:** integration tests show that a Google-first user can add a password, then sign in with either method into the same account (AC-31); a matching email without authenticated access cannot link; a state token for user A is rejected for user B and after 10 minutes; linking a subject already linked to another user is rejected; with a barrier, two users completing a link with the same subject at once leave exactly one winner; a user who already has a Google identity cannot link a second; the session identifier changes on link.
- **Notes:** No re-authentication is required beyond the session; that is a reported choice, because the PRD does not ask for one. `GoogleIdentity.emailAtLink` is informational only and never used to match accounts.

### F. Governance foundation

### [B1.14] Governance schema

- **Scope (do exactly this):** Add one migration (hand-edited SQL for the raw parts) and the Prisma models for the enums `Role`, `MembershipStatus`, `MembershipEndReason`, `MembershipEventType`, `InvitationStatus`, `WorkspaceStatus` and `CardStatus` (all ERD values, `CardStatus` because of the status labels) and the tables `organizations`, `organization_memberships`, `workspaces`, `workspace_status_labels`, `workspace_memberships`, `membership_events` and `invitations` (ERD §2.2). Include every constraint of ERD §5.2 that applies: the two partial uniques on current episodes, the unique `(id, organizationId, userId)` and the composite foreign keys, the partial unique on pending invitations with `COALESCE`, the per-entity CHECKs (end reason and end time present exactly when `ENDED`, `activatedAt` present exactly when `ACTIVE`, exactly one episode key on a membership event, `invitationId` present exactly when `PROMOTED_TO_OWNER`, accepted-by and accepted-at paired, an organization episode ending only with `REMOVED` or `LEFT` because `ORGANIZATION_ENDED` is for workspace episodes, text lengths), the trigger that locks `reviewRequired` once `firstCardCreatedAt` is set, and the trigger that allows `role` to change only from `MEMBER` to `OWNER` on both membership tables. Add the indexes Q-01, Q-02, Q-16 and Q-18 and an index for every foreign key a later cascade or join uses. Extend the test factories.
- **Depends on:** B1.1.
- **Do NOT touch:** boards, cards and every table of B2 or later; any column that references them; endpoints.
- **Acceptance criteria:** `pnpm migrate` and `migrate:diff` are clean; an integration test per constraint inserts a row that violates it and sees the rejection (including a workspace episode whose organization episode belongs to another user, a second current episode, a second pending invitation for the same email, scope and role with and without a workspace, a role demotion, an organization episode ended with `ORGANIZATION_ENDED`, and a `reviewRequired` change after the marker is set); the Q-01, Q-02, Q-16 and Q-18 queries are written in the form their partial predicates need and an `EXPLAIN` in the handoff shows each index is usable (a sequential scan on an empty table is not a failure).
- **Notes:** Read ERD §2.2, §2.8 and §5.2 before starting; the organization-membership and invitation tables reference each other, so the foreign key from the membership to the invitation is added after both tables exist within the same migration. `Workspace.firstCardCreatedAt` exists here and is written by B2; B1 tests set it directly. A migration that is committed is never edited (gate 2).

### [B1.15] Governance lock helpers (stop point)

- **Scope (do exactly this):** Add helpers over `lockRows` that encode the System Design §4.8.3 chains used in B1, each named and documented with its matrix row: the membership and cascade chain (organization `FOR UPDATE`, then every affected workspace `FOR UPDATE` sorted by ID), the invitation chain (organization `FOR UPDATE`, workspace `FOR UPDATE` when scoped), the reviewer and workspace-settings chain (organization `FOR SHARE`, workspace `FOR UPDATE`), and a shared "protected write" guard (organization `FOR SHARE`) for B2 to reuse. Export the chain declarations in a form the B2 path table can extend.
- **Depends on:** B1.14.
- **Do NOT touch:** the B0.7 helper's rules (extend its use, not its behavior), board or card locks (B2), any endpoint.
- **Acceptance criteria:** barrier tests with a `pg_locks` proof show that an exclusive governance lock waits for a holder of the shared guard and is not granted until it commits; that the shared guard waits for an exclusive holder; that two governance transactions on one organization serialize; that two transactions locking workspace sets `{A, B}` and `{B, A}` do not deadlock because both sort; that a request to lock an organization after a workspace is rejected; and each of these fails when the corresponding lock is removed (negative controls).
- **Notes:** **Stop point.** The organization-row lock is the top of the hierarchy for every later write path, so the helper must be right before any governance command depends on it. Stop and report even when green, with the barrier evidence, so the user can review it before B1.16. A deadlock here is a bug, not a retry case (System Design §4.8.3).

### [B1.16] Central authorization policy module

- **Scope (do exactly this):** Add the policy module (D-01): an `AuthorizationContext` loader that reads fresh membership rows inside the caller's transaction (organization episode, workspace episode, using the Q-01 indexes) and pure policy functions that return allow or a typed denial reason. Cover: effective organization access (episode `ACTIVE`); effective workspace access (both episodes `ACTIVE`); the Organization Owner's read access to every workspace of the organization without a workspace role; who may create a workspace; who may edit organization metadata; who may edit workspace metadata (workspace owners only, never an Organization Owner by ownership alone, FR-41); who may invite which role in which scope; who may deactivate, reactivate and remove in each scope; who may leave; who may grant reviewer eligibility. Decide and report how an unknown or invisible organization or workspace ID is answered (not found versus forbidden), so a caller cannot probe other tenants.
- **Depends on:** B1.14, B1.8.
- **Do NOT touch:** card, board or comment policies (B2), any controller; existing request handling beyond the guard it exposes.
- **Acceptance criteria:** table-driven unit tests cover each policy over the combinations of organization episode (none, active, deactivated, ended) × workspace episode (none, active, deactivated, ended) × role, and show that a privilege in one scope grants nothing in another (AC-01) and that a workspace role never grants organization power; an integration test changes a membership directly in the database and shows the next evaluation sees it (no cached role); the loader runs under the locks the caller already holds and takes none itself.
- **Notes:** Role names alone are never enough (System Design §4.2): every policy reads the status of the episodes. Decide the error mapping with the user's no-probing intent: the same status for "does not exist" and "exists but you cannot see it".

### G. Organization and workspace

### [B1.17] Organization creation and metadata

- **Scope (do exactly this):** Add `POST /organizations` (name, optional description; any signed-in user): in one transaction create the organization, the creator's `OWNER` episode (`ACTIVE`, no accepted invitation, `joinedAt`) and a `JOINED` event. Add `PATCH /organizations/:id` for name and description, allowed to active Organization Owners only (FR-41, AC-36). Limits come from §6.2 (100 and 1,000 after trimming).
- **Depends on:** B1.15, B1.16.
- **Do NOT touch:** workspaces (B1.18), invitations, member lists, `GET` endpoints (B1.28).
- **Acceptance criteria:** integration tests show the three rows are created together and nothing remains after a forced failure; a member who is not an owner, a deactivated owner and a stranger cannot edit; a Workspace Owner of a workspace in the organization cannot edit the organization (AC-36 part); limits and blank values are rejected; the edit takes the organization row `FOR UPDATE` and a barrier shows it waits behind an in-flight governance transaction.
- **Notes:** Open point 5: edit takes `FOR UPDATE` directly because an upgrade from `FOR SHARE` is rejected by the helper; record this as a design observation (the §4.8.3 matrix has no row for it).

### [B1.18] Workspace creation, metadata and timezone

- **Scope (do exactly this):** Add `POST /organizations/:id/workspaces` (name, description, timezone, review requirement): allowed to active Organization Owners only; creates the workspace `PENDING_ACTIVATION` with `createdByUserId` and no role for the creator (FR-06, AC-04), and seeds the six `WorkspaceStatusLabel` rows. Add `PATCH /workspaces/:id` (name, description) and `PATCH /workspaces/:id/timezone`, allowed to active Workspace Owners of that workspace only. The timezone is the IANA name the browser sends, validated, with UTC when it is absent (D-18).
- **Depends on:** B1.17.
- **Do NOT touch:** review-policy and label commands (B1.19), invitations, boards.
- **Acceptance criteria:** integration tests show that a non-owner, and an Organization Owner without workspace ownership, cannot edit workspace metadata or timezone; the creating Organization Owner gets no workspace role and no mutation right (AC-04); an invalid timezone is rejected and an absent one stores `UTC`; the six labels exist with the default names; the settings chain (organization `FOR SHARE`, workspace `FOR UPDATE`) is used and a barrier shows an edit waits behind a membership change.
- **Notes:** Open points 4 and 5. Default label names are the status names as written in `docs/design.md` (`To Do`, `In Progress`, `Awaiting Review`, `In Review`, `Done`, `Cancelled`); report them. A consequence to put in the report: until the first owner accepts, nobody can edit a pending workspace's metadata, because no Workspace Owner exists and organization ownership alone does not grant it.

### [B1.19] Review policy and status labels

- **Scope (do exactly this):** Add `PATCH /workspaces/:id/review-policy` (toggle `reviewRequired`) and `PATCH /workspaces/:id/status-labels` (rename the display name of a status), both for active Workspace Owners. The toggle is allowed only while `firstCardCreatedAt` is NULL, checked under the workspace lock, with the database trigger as the backstop. Labels keep their six statuses; only `displayName` changes (trimmed, nonblank, at most 40).
- **Depends on:** B1.18.
- **Do NOT touch:** the first-use marker's writer (B2 sets `firstCardCreatedAt`), card creation, status semantics.
- **Acceptance criteria:** integration tests show the toggle succeeds before the marker and is refused after it with a clear error; the trigger rejects a direct SQL change after the marker (B1 tests set the marker directly); a rename changes one label and cannot add, remove or reorder a status; limits are enforced; a non-owner and an Organization Owner without workspace ownership cannot call either route.
- **Notes:** A label rename never affects a review requirement (FR-11); there is nothing to enforce in B1 beyond not exposing any such control. Duplicate display names across statuses are not forbidden by the PRD; do not add a rule, and record the observation for the `design.md` review.

### H. Invitations

### [B1.20] Invitation creation, duplicate rule and invitation email

- **Scope (do exactly this):** Add `POST /organizations/:id/invitations` and `POST /workspaces/:id/invitations` (email, role). Under the invitation chain, the command: checks inviter authority (organization scope: active Organization Owner; workspace scope: active Workspace Owner of that workspace or active Organization Owner), marks a matching `PENDING` row past its expiry `EXPIRED`, returns the existing pending row for the same email, scope and role without changing its expiry or sending again (D-19), applies the readmission rule at issue (D-24), otherwise inserts the invitation (`expiresAt` = now + 7 days, derived token verifier and key version) and a `SEND_EMAIL` job. Add the `INVITATION` payload kind (`{ kind, invitationId }`) to the email handler: skip the send unless the row is `PENDING` and not expired, re-derive the same link on a retry.
- **Depends on:** B1.4, B1.16, B1.18.
- **Do NOT touch:** resend and cancel (B1.21), accept (B1.22, B1.23), the Q-16 listing endpoint (B1.28).
- **Acceptance criteria:** integration tests show: the authority matrix; the duplicate rule (same row, same `expiresAt`, one job); a lazily expired row is marked `EXPIRED` and a fresh one is created; with a barrier, two concurrent identical creations leave one row and both callers get it; the D-24 matrix at issue (a Workspace Owner cannot invite someone whose latest organization episode ended by removal, an Organization Owner can, a person who left voluntarily or never joined can be invited by either); the email carries a link whose token verifies against the stored verifier and is identical on a retry; the job payload holds only the invitation ID.
- **Notes:** Open point 1. Inviting an existing member to the same role is accepted at issue and rejected at acceptance (D-20 says the invitation then stays pending). Inviting an `OWNER` into a pending workspace is the activation path; a `MEMBER` invitation into a pending workspace is allowed and does not activate it. D-24 is checked here against rows the test factory creates; the end-to-end removal path is proved in B1.29.

### [B1.21] Invitation resend and cancel

- **Scope (do exactly this):** Add `POST /invitations/:id/resend` and `POST /invitations/:id/cancel`. Both run under the invitation chain and re-check the actor's current authority to grant that role in that scope. Resend marks the pending invitation `SUPERSEDED` (`closedAt`) and inserts a new one with `replacesInvitationId`, a new derived token and `expiresAt` = now + 7 days, and enqueues its email. Cancel marks it `CANCELLED` with `closedAt`, immediately and without an email.
- **Depends on:** B1.20.
- **Do NOT touch:** acceptance (B1.22, B1.23), invalidation by loss of inviter authority (B1.24–B1.26 do it inside the commands that cause it).
- **Acceptance criteria:** integration tests show that after a resend the old link no longer resolves to a usable invitation and the new one has seven days from the resend; the pending-uniqueness constraint still holds; cancel is immediate; a resend or cancel of a non-pending invitation is rejected; with a barrier, a resend racing a cancel, and two resends racing each other, end in one consistent state (never two pending rows, never a superseded row that is also cancelled); the old email job, if it runs late, sends nothing.
- **Notes:** A resend of an invitation already past its expiry is rejected (a new invitation is created instead, D-19); record that reading. The resend's inviter is the acting user, because authority is re-checked against them at acceptance; report it. Any actor currently authorized to invite that role in that scope may resend or cancel.

### [B1.22] Invitation acceptance: organization scope

- **Scope (do exactly this):** Add `POST /invitations/accept` (token) for an authenticated, verified-email user. Look the invitation up by token verifier; require the account email to equal the invitation email; under the invitation chain re-check that it is `PENDING` and unexpired (marking it `EXPIRED` if not), and that the inviter still holds the authority to grant the role (otherwise mark it `INVALIDATED`). D-24 applies only to workspace invitations and is checked in B1.23. For an organization-scoped invitation: with no current episode, create the episode with the invited role, `acceptedInvitationId`, and a `JOINED` event; with an `ACTIVE` `MEMBER` episode and an `OWNER` invitation, promote it in place with a `PROMOTED_TO_OWNER` event carrying the invitation (D-20); with a `DEACTIVATED` episode, reject; any other combination is rejected and the invitation stays `PENDING`. On success the invitation becomes `ACCEPTED` with `acceptedByUserId` and `acceptedAt` in the same transaction.
- **Depends on:** B1.21.
- **Do NOT touch:** workspace-scoped invitations (B1.23; until then the route answers a workspace-scoped invitation with a clear unsupported error and changes nothing), membership removal.
- **Acceptance criteria:** integration tests cover each combination in the D-20 table (none, active member to owner, deactivated, same role, owner accepting member) and show the episode, role and invitation state after each; a mismatching email or an unverified account is rejected without revealing whether the invitation exists; an accepted invitation cannot grant the role again; barrier tests prove acceptance versus cancellation in both orders, and two concurrent acceptances, each end with one consistent result and one episode; an inviter who lost authority yields `INVALIDATED`.
- **Notes:** The organization episode is the only thing created here. A promotion never touches the person's workspace episodes (ERD §2.2).

### [B1.23] Invitation acceptance: workspace scope

- **Scope (do exactly this):** Extend acceptance to workspace-scoped invitations, taking the organization row and then the workspace row `FOR UPDATE`. With no current organization episode create an organization `MEMBER` episode referencing the same invitation (D-15), after the D-24 check; reject while the organization episode is `DEACTIVATED`. Then, for the workspace: with no current episode create one (`reviewerEligible` false, `acceptedInvitationId`, `JOINED` event); with an `ACTIVE` `MEMBER` episode and an `OWNER` invitation promote in place (D-20, keeping `reviewerEligible`); `DEACTIVATED` is rejected; other combinations are rejected and the invitation stays `PENDING`. When the accepted role is `OWNER` and the workspace is `PENDING_ACTIVATION`, set it `ACTIVE` with `activatedAt` in the same transaction (FR-06). Re-check the inviter's authority at the moment of acceptance.
- **Depends on:** B1.22.
- **Do NOT touch:** removal and deactivation commands, card or assignment effects (B2 re-runs the V-01 parts that need cards).
- **Acceptance criteria:** integration tests show: a new person accepting a workspace invitation ends with an organization `MEMBER` episode and a workspace episode, both referencing the invitation; acceptance is rejected while the organization episode is deactivated and creates nothing; the first accepted `OWNER` activates the workspace and a `MEMBER` acceptance does not; a sole Workspace Owner invites a second owner with no Organization Owner involved (AC-02); an existing `ACTIVE` member promoted to owner keeps the same episode ID, `reviewerEligible` and descendant memberships (V-01, the assignment part is re-run in B2); the D-24 check at acceptance covers a person removed after the invitation was issued and an account created after it; barrier tests repeat acceptance versus cancellation and acceptance versus a competing acceptance in workspace scope.
- **Notes:** AC-02, AC-04 and AC-50 first part are verified here. The invitation's role takes effect only on acceptance (FR-02). No workspace episode is created without an accepted invitation.

### I. Membership lifecycle

### [B1.24] Workspace membership: deactivate, reactivate, remove, leave

- **Scope (do exactly this):** Add the four commands for workspace episodes under the membership and cascade chain (organization `FOR UPDATE`, then the workspace): deactivate, reactivate, remove (`REMOVED`, `endedAt`) and leave (`LEFT`). Authority comes from the policy module (an active Workspace Owner of that workspace, or an active Organization Owner of the organization; leave is the member's own). Self-removal and self-deactivation are not enabled; leave is the self path. Apply the last-active-owner guard with the effective-owner reading (§1 point 7) and reject the whole command when an `ACTIVE` workspace would be left without one. Write the `MembershipEvent` rows. After the change, mark `INVALIDATED` every pending invitation whose inviter no longer holds the authority to grant that role (a shared helper for B1.25 and B1.26). Add explicit hook points: one that runs inside the transaction (B4 will release dispute handlers here) and one that runs after commit (B3 will publish realtime revocations); both are empty registries with tests. Publish the security events after commit.
- **Depends on:** B1.23, B1.7.
- **Do NOT touch:** organization-level commands (B1.25, B1.26), handler release (B4), realtime (B3), cards and assignments (B2).
- **Acceptance criteria:** integration tests show each command's state change, event and error cases (acting on an ended episode, reactivating an active one); the guard rejects the last effective owner (including a workspace owner whose organization episode is not active, which does not count) and a pending workspace is exempt; deactivation keeps the membership and reactivation restores access without an invitation; removal needs a new invitation to return; an Organization Owner cannot bypass the guard; invalidation of the removed inviter's pending invitations is shown; the in-transaction hook runs inside the transaction and the post-commit hook does not run on rollback; events are published after commit.
- **Notes:** AC-03 (workspace part), AC-41 (workspace part) and FR-09 are verified here; card effects of AC-41 are B2. Reactivating a workspace episode while the organization episode is deactivated changes the episode status but grants no effective access (access needs both). Hold hooks to the minimum arguments (IDs).

### [B1.25] Organization membership: deactivate and reactivate

- **Scope (do exactly this):** Add organization-level deactivate and reactivate for an organization episode, allowed to active Organization Owners acting on another member. Deactivation suspends access in the whole organization without touching the person's workspace episodes (FR-09, AC-26). It applies the last-active-owner guard for the organization and for every workspace where the person is an effective owner: the command is rejected, with nothing changed, if any affected `ACTIVE` scope would lose its last effective owner. Reactivation restores the organization episode only; each workspace episode keeps its own state, so a workspace episode that was separately deactivated or removed stays blocked. Run the shared invalidation helper from B1.24 and publish the events.
- **Depends on:** B1.24.
- **Do NOT touch:** organization removal and departure (B1.26), reviewer eligibility.
- **Acceptance criteria:** integration tests show that deactivation leaves every workspace episode row unchanged but ends effective access; reactivation restores access only for workspace episodes that are themselves `ACTIVE`; deactivating the only active organization owner is rejected; deactivating a person who is the sole effective owner of one of two workspaces is rejected as a whole and neither workspace changes; a pending invitation from the deactivated inviter becomes `INVALIDATED`; the lock chain takes the organization then all affected workspaces sorted.
- **Notes:** AC-26 is verified here.

### [B1.26] Organization membership: removal and departure cascade

- **Scope (do exactly this):** Add organization-level remove (an active Organization Owner acting on another member) and leave. In one transaction, end the organization episode (`REMOVED` or `LEFT`) and every non-ended workspace episode of that person in the organization (`ENDED` with `ORGANIZATION_ENDED`), writing a `REMOVED` or `LEFT` event for the organization episode and an `ENDED_BY_ORGANIZATION` event for each workspace episode. Apply the last-active-owner guard to the organization and every affected workspace; any violation rejects the whole operation with no partial change. Take the organization row, then all affected workspace rows sorted. Run the invalidation helper, the hooks and the events as in B1.24.
- **Depends on:** B1.25.
- **Do NOT touch:** other organizations of the same user, the user's account, card or assignment effects (B2, B4).
- **Acceptance criteria:** integration tests show a removal ending the organization episode and all workspace episodes and leaving the user's other organizations unchanged (AC-25); a removal or departure that would leave one of three affected scopes without an owner is rejected and the database is shown unchanged in all three; the only active organization owner cannot leave; a person who left may be invited again, and a person who was removed may be readmitted only through an Organization Owner's workspace invitation (the end-to-end D-24 path); every ended episode has the event and end reason the ERD requires.
- **Notes:** AC-25 and AC-41 (organization part) are verified here. **Handoff after this task asks for a blind-spot audit** (the `blind-spot-auditor` agent in a fresh context, given the repository path, task IDs and ACs but not this plan's reading) because the effective-owner rule and the cascade are exactly where implementation and tests can share a wrong assumption.

### [B1.27] Reviewer eligibility

- **Scope (do exactly this):** Add `POST /workspaces/:id/members/:membershipId/reviewer-eligibility` (eligible true or false) for active Workspace Owners, including on their own membership. Granting requires an effectively active workspace member; revoking is allowed in any non-ended state and keeps the membership (AC-30 part). Run under the settings chain (organization `FOR SHARE`, workspace `FOR UPDATE`) and lock the membership row; write `REVIEWER_GRANTED` or `REVIEWER_REVOKED`; publish the revoke event after commit. No hook is added for B2: assignment holds are derived from memberships and eligibility, not stored (ERD §2.3).
- **Depends on:** B1.24.
- **Do NOT touch:** assignments, status holds, card creation rules (B2), Organization Owner powers over eligibility.
- **Acceptance criteria:** integration tests show a grant and a revoke with their events; an owner may grant themselves; a non-owner and an Organization Owner without workspace ownership cannot; revoking the last reviewer is allowed and keeps the membership; a person removed and re-admitted starts with `reviewerEligible` false (FR-12); a grant to an inactive member is rejected.
- **Notes:** AC-30 part is verified here; the card effects (assignment hold, replacement reasons) are B2.

### J. Reads and phase evidence

### [B1.28] Governance read endpoints

- **Scope (do exactly this):** Add the minimal reads a client needs, with response schemas in `packages/contracts` and DTO mapping (never an ORM record): `GET /me/memberships` (organizations and workspaces of the user with role, status, reviewer eligibility, effective access and pending-activation flag), `GET /organizations/:id`, `GET /organizations/:id/workspaces` (all for an active Organization Owner, otherwise the workspaces where the user has effective access), `GET /workspaces/:id`, the member lists of an organization and a workspace, `GET /invitations/pending` (pending invitations for the signed-in user's verified email, the Q-16 query) and the pending invitations of a scope for the people who may manage it. No response contains a token, a verifier or a key version.
- **Depends on:** B1.27.
- **Do NOT touch:** board, card, comment or notification reads (B2), any write path.
- **Acceptance criteria:** integration tests show each read honors current membership (a removed user gets the same answer as for a missing resource), an active Organization Owner sees every workspace read-only without a workspace episode, a pending workspace appears with its pending status, and a response schema test shows no secret-bearing field exists; every state that exists so far in `docs/design.md` §5–§6 for these screens (pending workspace, deactivated or ended membership, reviewer eligibility, invitation status and expiry) has its data in a response, or the missing field is added before the phase closes (README §4 rule 7).
- **Notes:** Decision recorded in §1, point 6 (member-list visibility). Reading a member list reveals names and roles, so the rule is reported as a security setting. After the Backend Gate a field added here needs approval (AGENTS.md gate 7); add everything the designed states need now.

### [B1.29] V-01 barrier suite

- **Scope (do exactly this):** Add one suite that proves the V-01 scenarios this phase can prove, each with a barrier and a PostgreSQL waiting proof, a committed-state assertion and a negative control: two simultaneous removals of each other's owner role in a workspace and in an organization leave exactly one owner; acceptance versus cancellation in both orders; promotion versus removal of the same member; all-or-nothing organization cascades across several workspaces; independent reactivation of workspace episodes; read-only Organization Owner behavior at the policy and read-endpoint level; the D-24 matrix at issue and at acceptance, including an account created and a removal made after the invitation was issued; the D-20 promotion leaving episode, reviewer eligibility and descendant workspace episodes unchanged; and the governance chains versus the shared guard. Mark the parts that need cards (assignments unchanged by promotion, concurrent card writes on one board never deadlocking on the board row, read-only owner cannot write a card) as not applicable yet and list them as re-run in B2.
- **Depends on:** B1.28.
- **Do NOT touch:** product code (a failure here is reported, not patched around), tests of earlier tasks (never weakened).
- **Acceptance criteria:** the suite passes 20 consecutive runs; each barrier test fails when its lock is removed; the handoff maps each V-01 clause to a test name or to "re-run in B2".
- **Notes:** **Stop point.** If a V-01 scenario fails, do not start B1.30 and do not close the phase; report the output. Use the B0.8 barrier only; no sleeps, no two parallel promises.

### [B1.30] V-09 token and email proof, job recovery and acceptance traceability

- **Scope (do exactly this):** Add the end-to-end proofs for the token and email part of V-09 and the job runner's recovery, and the phase's traceability table. Proofs: register → captured email → verify; an invitation email whose first send fails then succeeds carries the byte-identical link, and the link accepts the invitation; a resent invitation's old link sends nothing and does not work; a scan of every `jobs.payload`, every `jobs.lastError` and the captured logs of all flows finds no token, no key and no password; a real worker process killed with SIGKILL while its mail transport (a local stub server that accepts the connection and stalls) is mid-send restarts, reclaims the job after the lease and delivers the same link. Write the table AC-01–AC-04, AC-25, AC-26, AC-30 (part), AC-31, AC-32, AC-36 (part), AC-41 (part), AC-49, AC-50 and AC-53 → test names, with each part that B2 re-runs marked.
- **Depends on:** B1.29.
- **Do NOT touch:** product code beyond a defect the proofs expose (reported, then fixed in a separate approved step), the S3 journal (B5), restore behavior (B5).
- **Acceptance criteria:** every proof passes in 20 consecutive runs; the traceability table in the handoff has no empty cell without a reason; the full suite (unit and integration) passes with no regression in the B0 tests.
- **Notes:** Duplicate delivery is possible by design (System Design §4.7); the assertion is the identical link and no fresh invitation or extended expiry, not exactly-once. The restore half of V-09 is B5. This is the last task; the phase close (template C) follows.

## 4. Suggested Handoff Points

Write a task handoff entry in `docs/logs/tasks/` at these points before continuing:

- After B1.4 (jobs and email foundation; list the new packages and variables, and the chosen runner constants).
- After B1.5 (**stop point**: benchmark and parameters, library approval, image check).
- After B1.8 (registration, the security-event port and sessions; list the cookie settings chosen).
- After B1.11 (CSRF, rate limits and password recovery; list the CSRF, origin, CORS and rate-limit settings and the password rules chosen).
- After B1.13 (identity complete; include the Google test coverage statement and the point 3 rule as applied).
- After B1.15 (**stop point**: governance schema and lock helpers, with the barrier evidence, before any governance command is written).
- After B1.19 (authorization policy, organization and workspace commands; list the lock observations from open point 5).
- After B1.23 (invitations complete).
- After B1.26 (the cascade, with the blind-spot audit request).
- After B1.28 (reviewer eligibility and governance reads).
- After B1.29 (**stop point**: V-01 result).
- After B1.30 (phase evidence; then close the phase with template C and include the actual hours spent to recalibrate B2).
