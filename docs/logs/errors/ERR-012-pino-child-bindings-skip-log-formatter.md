# Error Log: ERR-012 — Child logger bindings skipped redaction because pino applies the log formatter only to the logged object

**Date:** 2026-09-28
**Context:** Phase B0, task B0.10 (structured logging), `apps/api/src/logging/root-logger.ts`
**Severity:** Critical (caught by the redaction test before it was used anywhere; it would have written redacted fields to the log)

## 1. Symptom

The first redaction design ran `redactLogValue` in pino's `formatters.log` and `formatters.bindings`. The redaction spec logged through a child logger whose binding held a cookie. The sentinel value reached the output unredacted:

```
log redaction › redacts child bindings, error properties and serialized errors
  Expected substring: not "SENTINEL"
  Received string: {"level":"error",...,"session":{"cookie":"SENTINEL-binding-cookie"},...}
```

The object passed to the log call was redacted in the same line; only the binding leaked.

## 2. Root Cause

The design assumed pino runs every field of a line through the formatters. It does not:

- `formatters.log` receives only the object passed to the log call (`logger.info(obj)`), and it runs before the serializers (`asJson` in `pino/lib/tools.js`).
- A child's bindings are serialized once, when the child is created (`asChindings`). `child()` in `pino/lib/proto.js` replaces the bindings formatter with a pass-through (`resetChildingsFormatter`) unless the child call supplies its own `formatters.bindings`. The root's `formatters.bindings` therefore reaches only the root's own `pid`/`hostname`.

Every request logger is a child: pino-http binds `requestId` and `req`, and nestjs-pino binds context. Anything later bound to a child, for example `PinoLogger.assign()` or `logger.child({ user })`, would have bypassed redaction.

## 3. How It Was Found

The B0.10 redaction spec checks a child binding on purpose, next to the logged object, error properties and serialized errors. The spec failed on its first run. Reading `child()` and `asChindings` in the pino source showed the reset formatter.

## 4. Fix Applied

`createRootLogger` wraps its destination in `redactingDestination`, which parses each finished JSON line, applies `redactLogValue` to the whole object and writes it again. That pass covers bindings, serializer output and the logged object alike. `formatters.log` stays for what only the unserialized value shows: binary data (`Buffer`, typed arrays) and non-enumerable `Error` fields. Negative controls: without the destination pass, the child-binding test fails; without both passes, three redaction tests fail.

## 5. Lesson Learned

A logger hook that looks global may apply only to part of the line. For a guarantee such as "no redacted field in any entry", apply the check where the complete line exists (the destination), and test every way a field can enter a line: logged object, child binding, serializer output and error properties.

## 6. Prevention

- The redaction spec keeps one case per entry path: logged object, child binding, error property, `err` serializer and `req` serializer.
- Later code that adds context to a logger (user ID, operation ID in B1+) relies on the destination pass. It does not need its own redaction, but it must not put content into the message string, which no pass scans.

## 7. Follow-up (2026-09-29)

A blind-spot audit found the fix incomplete for binary data. By the time a child binding or an `err` property reaches the destination pass, pino has already turned a `Buffer` into `{ "type": "Buffer", "data": [70, 73, ...] }` and a typed array into `{ "0": 70, ... }`. The destination pass only recognized `Buffer` objects, so file bytes reached the log. The spec's sentinel check missed it because bytes serialize as numbers, not as the sentinel string.

Fix: `redactLogValue` also recognizes those two JSON forms (`isSerializedBinary` in `redaction.ts`). The redaction spec now logs binary data through a child binding and an error property, and checks the raw output for the byte sequence. Negative control: without the check, that test fails.

Lesson: when a redaction pass sees data only after serialization, test for what the data turns into, not only for its original form.

