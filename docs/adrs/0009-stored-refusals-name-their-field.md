# ADR-0009: Stored refusals name their field

## Status
Accepted — 2026-12-04. Amends the receipt redaction rule of ADR-0004; the rest of ADR-0004 stands. Verification: V-04.

## Context
ADR-0004 stores every outcome decided inside a command's transaction, refusals included, and answers a duplicate with the stored outcome. It also said that receipts store only IDs, versions and outcome codes.

Card creation (FR-14) refuses an invalid assignment with `ASSIGNMENT_INVALID`, and the same code covers the assignee and the reviewer. A client corrects its request only if the answer says which field failed. The answer to the first request can name the field. The answer to a duplicate comes from the receipt, so with IDs, versions and codes alone it cannot name it, and a lost response would leave the client unable to tell which field to correct. The rule ADR-0004 protects is that a receipt never holds card text or other input values.

## Decision
- A `REJECTED` receipt whose refusal is about one request field stores that field's path in `resultRef` as `{"field": "body.<name>"}`. It never stores the field's value.
- The path is checked when it is written: `body.` followed by 1 to 40 ASCII letters. Anything else is refused, so no input text can enter the receipt.
- A duplicate answers the stored code with the stored path in `errors[].field`.
- An `APPLIED` receipt still stores IDs and versions only. Reconciliation answers `resultRef` only for an `APPLIED` outcome, so a field path is never presented as a result reference.

Sources: System Design §4.3, §4.8.4 (v1.5); ERD §2.7 `OperationReceipt.resultRef` (v1.4); ADR-0004.

## Alternatives Considered
- **Answer a duplicate refusal without a field:** keeps the receipt to IDs, versions and codes, but the duplicate answer differs from the first answer and the client cannot see which field to correct.
- **One error code per field (`ASSIGNEE_INVALID`, `REVIEWER_INVALID`):** the code alone would carry the field, but the error catalogue would grow with every multi-field rule, and later commands with several assignment fields would need more codes.

## Consequences
Positive:
- A duplicate answers exactly what the first request answered, field included.
- The receipt still holds no card text and no input value.

Negative / Risks:
- A reader of `result_ref` must check the receipt's status: for `REJECTED` it holds a field path, not IDs.
- A refusal stores at most one field path; a command whose refusal must name several fields needs a further decision.
