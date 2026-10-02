# Error Log: ERR-016 — A diagnostic log field named `reason` was silently redacted

**Date:** 2026-10-02
**Context:** Phase B1, task B1.4 (`SEND_EMAIL` handler), `apps/api/src/email/send-email.handler.ts`
**Severity:** Minor

## 1. Symptom

The `SEND_EMAIL` handler logs why it sends nothing for a consumed or expired token. The integration test that reads the log line failed:

```
expect(received).toMatchObject(expected)

  Object {
    "jobId": "01a0fd5d-0b56-771b-93ce-93e14cf30f13",
-   "reason": "consumed",
+   "reason": "[Redacted]",
  }
```

The handler wrote `{ jobId, reason: 'consumed' }`. The line reached the log, but the field held `[Redacted]`, so an operator would have seen that an email was skipped without knowing why.

## 2. Root Cause

The B0.10 redaction list (`apps/api/src/logging/redaction.ts`) redacts every key whose normalized name **ends with** `reason`, because `reason` is the ERD column that holds card-change and dispute text (B0.10 audit fix D-2). It also redacts suffixes `title`, `description`, `body`, `content`, `contents`, and every key that **contains** `token`, `password`, `secret`, `cookie`, `authorization`, `apikey` or `credential`. A diagnostic code chosen by the application (`consumed`, `expired`) under a key with one of those shapes is redacted like user content. Redaction fails closed and says nothing, which is the intended behavior for content but hides a naming mistake.

## 3. How It Was Found

The B1.4 test asserted the skip reason in the captured log line, not only that the email was not sent. Comparing the key against `isRedactedKey` showed the suffix rule.

## 4. Fix Applied

The field is named `skip` (`{ jobId, skip: 'consumed' }`), with a comment in the handler saying why it is not `reason`. No change to the redaction list: weakening it would expose card and dispute text.

## 5. Lesson Learned

The redaction list is a set of name patterns, not a list of exact field names. Any new log field must be checked against it, both ways: a secret must match, and a diagnostic code must not. Names that read naturally for diagnostics (`reason`, `failureReason`, `tokenId`, `description`) are exactly the ones the patterns catch. `tokenId` is also redacted (it contains `token`), which is harmless but makes a row ID invisible in logs; this handler logs `jobId` instead.

## 6. Prevention

- Tests that read a log line assert the field's value, not only its presence (this caught it).
- When adding a log field, run `isRedactedKey('<name>')` in the field's unit test or pick a name outside the patterns. Guide §8 (logging) and the redaction file's header describe the patterns; a new module checks its field names there (guide §11 step 6).
