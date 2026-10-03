# Error Log: ERR-018 — Nest's not-found catch-all appears as a route in the Express router

**Date:** 2026-10-03
**Context:** Phase B1, task B1.8, `apps/api/src/auth/authentication.guard.int-spec.ts`
**Severity:** Minor

## 1. Symptom

The default-deny test lists every route from the Express router (`app.getHttpAdapter().getInstance().router.stack`) and calls each one without a session. The first run failed before any assertion:

```
TypeError: Failed to parse URL from http://127.0.0.1:56689{/*splat}
```

Printing the list showed the expected seven application routes plus `{/*splat}` once for every HTTP method Express knows: `ACL`, `BIND`, `CHECKOUT`, …, `GET`, `POST`, …, `UNSUBSCRIBE`.

## 2. Root Cause

Nest's Express adapter (NestJS 12 on Express 5) registers its 404 handler as an ordinary route: the path `{/*splat}` (the path-to-regexp 8 wildcard syntax) on every method, added after the controllers. The test assumed that every layer with a `route` in the router stack is an application route, and that "no route matched" is handled by middleware outside the router.

## 3. How It Was Found

The URL error pointed at a path that no controller declares. Logging the enumerated list once showed the wildcard on every method, which matches Nest's not-found handler: a request to an unknown path still returns the envelope's `NOT_FOUND`.

## 4. Fix Applied

`registeredRoutes()` in `authentication.guard.int-spec.ts` skips layers whose path is `{/*splat}` (`NOT_FOUND_HANDLER_PATH`, commented). A separate test in the same file asserts that an unknown path still answers 404 `NOT_FOUND`, so the skipped handler stays covered.

## 5. Lesson Learned

The Express router stack is not a list of application routes: the framework adds its own. A test that enumerates routes must say which framework entries it excludes, and why, instead of trusting every `route` layer.

## 6. Prevention

- The exclusion is named and commented in the test, which also asserts the application routes it expects to find, so a change in how Nest registers the handler fails loudly.
- The same test rejects a parameterized path (`:`) with an explicit assertion. The first task that adds one (B1.17 onward) must extend the test to fill in parameters, not skip the route.
