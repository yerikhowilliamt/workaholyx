# Phase F1: Frontend Foundation

**Estimate:** 50–70 focused hours (about 3–4 weeks)
**Depends on:** Backend Gate passed; integration contract frozen

## 1. Task summary

Create the Next.js application and the client infrastructure every screen depends on: the design system from `design.md`, a typed API client, account-isolated caching, operation state handling, authentication screens and the responsive application shell.

Covers FR-01 (UI), FR-40 foundations, NFR-05 foundations, D-10; AC-31, and AC-49 (part: account settings offer no email change, Google unlinking or account merging).

## 2. Scope

In scope:

- `apps/web` with Next.js, Tailwind and shadcn/ui mapped to the tokens in `design.md` §8.
- API client using `packages/contracts` for request and response validation; no business writes from Next.js server code (System Design §3).
- TanStack Query with cache keys that include user and scope; logout and account switch clear state, cancel requests, close sockets and advance a frontend generation.
- Operation client: UUIDv7 operation IDs, clock offset from the server `Date` header, pending/unknown state, reconcile on uncertain outcome, never replay with a new ID automatically.
- Client compatibility (D-10): send the API compatibility version from the v1 contract; on the outdated-client error, show the `design.md` §5.2 "Client outdated" banner, keep drafts, and reconcile unknown operations before reloading.
- Authentication screens: register, verify email, login, Google login, password reset, add password, link Google.
- App shell: navigation, organization and workspace switcher, phone and desktop layouts per `design.md` §4.4.
- Error, toast and banner patterns from `design.md` §5–§6.
- Test setup: component tests and one Playwright smoke test.

Out of scope: board, governance and dispute screens (F2, F3); realtime client (F3).

## 3. Risks

- Draft preservation and account isolation are application responsibilities (System Design §6). Build them into the client layer now rather than per screen.
- Next.js server rendering must not put authenticated responses into shared caches.

## 4. Definition of done

- All authentication flows work against the real backend on desktop and phone viewport.
- Account switch leaves no data from the previous account visible (component test with a delayed response).
- Operation client handles a dropped response by reconciling the same operation ID.
- AC-31 and the account-settings part of AC-49 are covered by component or Playwright tests.
- No backend test regresses; context log written.
