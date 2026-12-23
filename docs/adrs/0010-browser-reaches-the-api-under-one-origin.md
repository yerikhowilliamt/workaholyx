# ADR-0010: The browser reaches the API under `/api` on one origin

## Status
Accepted — 2026-12-23. Verification: the browser tests of `apps/web` (`pnpm test:browser`), locally and in CI. The deployed path is not verified: nothing serves the web app on the host yet.

## Context
The session is a `__Host-` cookie with `HttpOnly`, `Secure` and `SameSite=Lax`, so it belongs to exactly one host. The API sends no CORS header and refuses a state-changing request whose `Origin` is not `PUBLIC_ORIGIN` or whose `Sec-Fetch-Site` is neither `same-origin` nor `none` (System Design §8.1). A browser can therefore use the API only from the origin that serves the pages.

The API's routes have no common prefix, and several have the name a page would have, such as `/notifications`. The v1 routes are frozen.

## Decision
- One origin serves the pages and the API. The browser calls `/api/<route>`; a reverse proxy removes the leading `/api` and forwards the rest to the API. The API keeps its routes.
- The proxy changes nothing else that the API or the browser reads: method, query, body, `Origin`, `Sec-Fetch-Site` and cookies on the way in; status, body, `Set-Cookie`, `Retry-After` and `X-Request-Id` on the way out.
- In development and in the browser tests the proxy is a rewrite in the configuration of Next.js. On the host it will be Caddy, which already terminates TLS (ADR-0008).
- No page is ever placed under `/api`.

Sources: System Design §3, §6, §8.1; API contract §2 to §4; ADR-0001, ADR-0008.

## Alternatives Considered
- **A separate subdomain for the API:** needs CORS with credentials and a weaker origin check in the API, and the `__Host-` cookie would still belong to the API's host only.
- **A global `/api` prefix in the API:** no proxy rule, but it changes all 88 routes of the frozen contract, the health checks and the deployment scripts.
- **API routes at the root, beside the pages:** no prefix at all, but a page and a route with the same path collide, and every new page would have to be checked against the route list.

## Consequences
Positive:
- The cookie, the origin check and the absence of CORS stay as designed, and the API does not change.
- A page can have any path outside `/api`.

Negative / Risks:
- The proxy differs between development and the host. The first release of the web app must prove on the host what the browser tests prove locally.
- Next.js forwards the browser's own `X-Forwarded-For` and adds no address. Locally the API trusts no proxy, so the header has no effect there. The proxy on the host must replace it before the API trusts that proxy, or a client could choose the address the rate limits count.
- Next.js writes the API's address into the build, so a build is made for one address.
- When the API does not answer, the proxy answers 500 with plain text, not the envelope. A client must not expect an envelope on every 5xx.
