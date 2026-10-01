# Phase B1: Identity, Governance and Jobs

**Estimate:** 90–130 focused hours (about 5–7 weeks)
**Depends on:** B0 closed
**Verification:** V-01; V-09 token/email portion (restore portion closes in B5)

## 1. Task summary

Build who a user is and what they may do: accounts and sessions, organizations and workspaces, membership episodes, invitations, last-owner protection, cross-scope cascades and reviewer eligibility. Because invitations and verification emails are the first external effect, this phase also builds the durable PostgreSQL job runner used by every later phase.

Covers FR-01–FR-12 (except card-level parts of FR-12), FR-41 metadata for organizations and workspaces, D-15, D-19, D-20, D-21, D-24, AC-01–AC-04, AC-25, AC-26, AC-30 (part: eligibility grant and revoke, membership kept), AC-31, AC-32, AC-36 (part: organization and workspace metadata), AC-41 (part: departure, cascades and last-owner protection), AC-49, AC-50, AC-53. The card effects of AC-30 and AC-41 are verified in B2.

## 2. Scope

In scope:

- ERD §2.1 (User, PasswordCredential, GoogleIdentity, AuthToken, Session) and §2.2 (Organization, OrganizationMembership, Workspace, WorkspaceStatusLabel, WorkspaceMembership, MembershipEvent, Invitation), Job from §2.7, with the raw SQL constraints and triggers from ERD §5.2. Enums are created with all their ERD values, including `CardStatus` for the status labels and `JobType` for jobs ([README §7](README.md)).
- Registration, email verification, login, logout, password reset, password change (revokes other sessions), adding a password to a Google-first account, explicit Google linking.
- Server-side sessions (verifier stored, rotation, idle 7 days / absolute 30 days), CSRF protection, origin allow-list.
- Organization creation, metadata edits, workspace creation (pending until the first owner accepts), workspace metadata, timezone (D-18), review policy toggle before first use, status labels.
- Invitations: create (duplicate returns existing, D-19), resend, cancel, accept, lazy expiry (a pending row past its expiry is marked `EXPIRED` under the organization lock when touched; the ERD has no expiry job type); promotion in place (D-20); readmission rule (D-24); organization membership created by workspace invitation (D-15).
- Membership removal, deactivation, reactivation, voluntary departure, organization cascade, last-active-owner guard across every affected scope.
- Reviewer eligibility grant and revoke.
- Central authorization policy module (D-01) evaluated on fresh database context.
- Job runner: typed jobs, `FOR UPDATE SKIP LOCKED` claims, lease generation fencing, bounded backoff, `DEAD` state; `SEND_EMAIL` handler with token re-derivation (D-21).
- `SecurityEventPublisher` port called after commit for every access-reducing event, with a local adapter. The S3 security journal adapter is added in B5.
- Rate limits (System Design §7.1): per account and route for authenticated requests, and IP-based for unauthenticated auth routes behind the configured trusted proxy. Initial values are chosen and reported as security settings (AGENTS.md); V-13 confirms they do not throttle the 15-user workload. In-memory counters are acceptable for one process; B3 handles the two-process profile.

Out of scope: boards and cards (B2), handler release on membership change (B4 adds it to the cascade), realtime revocation events (B3 adds them), S3 journals (B5).

## 3. Affected areas

New modules: Identity, Organization and membership, Workspace (governance part), Jobs, Authorization policy. The organization-row lock taken here is the top of the lock hierarchy for every later write path, so its helper must be correct before B2.

## 4. Approach and decisions

- **Password hashing:** Argon2id (System Design §8.1). Benchmark parameters on an ARM container matching t4g.small memory before fixing them. New dependency: needs approval.
- **Email provider:** SMTP transport to Mailpit locally. The production provider (for example Amazon SES or another transactional service) is chosen in FV with its cost; the job handler depends on a transport interface, not a vendor SDK.
- **Google sign-in:** server-side ID token verification with the official library. Requires a Google Cloud OAuth client ID (manual setup by the user).
- **Cascades:** one transaction per governance command, locks per System Design §4.8.3: organization row FOR UPDATE, then affected workspace rows FOR UPDATE sorted by ID, then membership rows.

## 5. Risks and unknowns

- **Last-owner races (V-01).** Two owners removing each other simultaneously must leave exactly one owner. Covered only by barrier tests.
- **Invitation acceptance versus cancellation.** Same coordination; must be tested with a barrier in both orders.
- **Token leakage.** Tokens must never enter job payloads or logs. Add a log-redaction test.
- **Hook points for later phases.** Membership end must later release dispute handlers (B4) and publish realtime revocations (B3). Leave explicit, tested extension points in the cascade instead of retrofitting.
- **Approval gates:** Argon2 library, Google auth library, SMTP library, and a rate-limiting library if one is used.

## 6. Implementation steps

1. Schema and migrations for identity entities; seed-free test factories.
2. Job runner and `SEND_EMAIL` with token derivation (needed before any emailing flow).
3. Registration, verification, login/logout, sessions, CSRF, origin checks.
4. Password reset and change; add password for Google-first accounts; Google login and explicit linking.
5. Governance schema and constraints (partial uniques, composite FKs, promotion-only trigger).
6. Authorization policy module and the organization-access guard helper.
7. Organization create and metadata; workspace create (pending), metadata, timezone, review policy, labels.
8. Invitations: create, duplicate, resend, cancel, accept (including D-15, D-20, D-24), lazy expiry marking (no expiry job: the ERD `JobType` has no such value).
9. Membership removal, deactivation, reactivation, departure, organization cascade, last-owner guard.
10. Reviewer eligibility.
11. `SecurityEventPublisher` calls at every access-reducing event.
12. V-01 barrier suite and phase regression.

## 7. Testing strategy

- Unit: authorization policy tables, token derivation, invitation state transitions.
- Integration (real PostgreSQL): every command's constraints and cascades; partial unique indexes; triggers reject demotion and review-policy changes after first use (the first-use marker itself is set in B2, so B1 tests set it directly).
- Concurrency (barriers): two last-owner removals; acceptance versus cancellation; promotion versus removal; job claim by two workers; stale worker cannot record completion after lease reclaim.
- Security: session rotation, other sessions revoked on password change, tokens absent from logs and job payloads, resend invalidates the old link, retried email carries the same link, rate limits per account and route and per IP.

## 8. Definition of done

- V-01 passes (all entries except those that need cards, which are re-run in B2).
- AC-01–AC-04, AC-25, AC-26, AC-30 (part), AC-31, AC-32, AC-36 (part), AC-41 (part), AC-49, AC-50 and AC-53 have API-level tests for the parts §1 names.
- Job runner recovers work after a killed worker.
- No regression in B0 tests; context log written.
