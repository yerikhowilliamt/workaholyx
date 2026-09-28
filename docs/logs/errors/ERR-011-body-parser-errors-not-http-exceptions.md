# Error Log: ERR-011 — A body over the size limit became a 500 because body-parser errors are not `HttpException`s

**Date:** 2026-09-27
**Context:** Phase B0, task B0.9 (error envelope), `apps/api/src/http/error-envelope.filter.ts`; found by the B0.9 blind-spot audit
**Severity:** Major

## 1. Symptom

A POST with a JSON body over the 100 kB default limit returned 500 `INTERNAL_ERROR` instead of a 4xx, on any path, including unknown routes, before authentication. The filter also logged it at ERROR level with a `PayloadTooLargeError` stack. Audit test output:

```
oversized body -> 413 envelope
  Expected: 413
  Received: 500
```

## 2. Root Cause

The filter assumed every client error Nest raises before routing is an `HttpException`, because malformed JSON arrives as a 400 `BadRequestException`. That holds only for two error types: Nest's Express adapter (`mapException` in `@nestjs/platform-express/adapters/express-adapter.js`) converts `SyntaxError` and `URIError` to `BadRequestException` and passes every other error through unchanged. body-parser raises `http-errors` objects (`PayloadTooLargeError` 413, `UnsupportedMediaTypeError` 415, ...) that carry `status` and `expose` but do not extend `HttpException`, so the filter's final branch treated them as unhandled.

## 3. How It Was Found

The blind-spot audit wrote tests from the B0.9 acceptance criteria ("one stable error envelope") before reading the original suite, which had no oversized-body case. The audit reproduced it again on an unknown route to rule out the test route, then traced the mapping to the adapter source.

## 4. Fix Applied

`map()` in `error-envelope.filter.ts` now also reads an `http-errors`-shaped status: a numeric `status` from 400 to 499 with `expose === true` maps to `MALFORMED_REQUEST` with that status, and nothing is logged at ERROR. Tests in `error-envelope.spec.ts`: 413 on the example route and on an unknown route with no `Logger.error` call, and 415 for an unknown `content-encoding`. Negative control: with the `expose` check disabled, both tests fail.

## 5. Lesson Learned

A framework's error translation covers only the cases it lists. For an exception filter that catches everything, check which error types the framework's HTTP adapter actually converts, and test each class of input the middleware can reject (size, encoding, charset, parse), not just the one the framework documents.

## 6. Prevention

- Each new body-parser or middleware option (for example a larger body limit in a later task) adds an envelope test for its rejection path.
- The filter's 4xx tests assert that no ERROR is logged, so a client-caused 5xx is caught before it reaches the §7.4 alerting.
