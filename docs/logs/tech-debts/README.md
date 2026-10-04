# Technical Debt Register

Deliberate shortcuts, workarounds and deferred work, written with the `tech-debt-writer` skill. Each entry records why the trade-off was accepted, what it costs, and what paying it down would take, so it can be prioritized later with real information.

## What deserves an entry

Log it when the user has **accepted** a shortcut and someone should decide later whether to pay it down. The agent proposes the shortcut in its report and writes the entry only after that acceptance; it never accepts one itself. For example:

- A simplified implementation of a design mechanism, pending a later phase (for example B2's temporary rejection of overlapping stale commands until B4).
- A hardcoded value that should live in configuration.
- A missing test, a skipped edge case, or a verification entry run with weaker evidence than System Design §9.2 requires. These need approval *before* the shortcut is taken, not only before the entry is written.
- A dependency or tool chosen as a stopgap.

Not tech debt:

- A **deviation from an approved rule** in the PRD, System Design, ERD or an ADR. That is a documented design revision and needs approval, not a debt entry.
- Work that the plan already schedules for a later phase, unless the current code takes a shortcut beyond what the plan says.
- Trivial imperfections nobody needs to decide on.

## Register (newest first)

Add every new entry as the **first row** below the header. When a debt is paid, update its **Status** in place; do not move the row.

| ID | Date | Priority | Status | Task | Entry | Summary |
| --- | --- | --- | --- | --- | --- | --- |
| TD-001 | 2026-09-26 | Medium | Paid | B0.7 | [TD-001-lock-level-not-tied-to-table.md](TD-001-lock-level-not-tied-to-table.md) | `lockRows` checks the order on the caller-declared level; tie the four upper levels to their tables once B1/B2 add them |

*Priority* (impact × likelihood): `High` (risk to correctness, security or data, or blocks a phase gate), `Medium` (real cost that grows over time), `Low` (acceptable for the MVP).
*Status:* `Open`, `Scheduled` (a task ID is assigned to fix it), `Paid` (fixed; entry links the fixing task), `Won't fix` (entry explains why).

**Before a phase gate:** every `High` item that affects the phase's verification entries must be `Paid` or explicitly accepted in the phase-close handoff.

## Writing an entry

**ID:** `TD-NNN`, sequential, never reused (`TD-001`, `TD-002`, …).
**File name:** `TD-NNN-<short-slug>.md`, for example `TD-001-overlap-rejected-until-b4.md`.

**Steps:**

1. Take the next free ID from the top of the register.
2. Write the entry using the structure below.
3. Add its row at the **top** of the register with status `Open`.
4. Reference the ID in the task handoff where it was taken.
5. When paid: set status `Paid`, and add a short "Resolution" line at the end of the entry with the fixing task ID and date.

## Entry structure (mirrors `tech-debt-writer`)

```markdown
# Tech Debt: TD-NNN — <Short Descriptive Title>

**Date:** YYYY-MM-DD
**Context:** <phase, task ID, module>
**Priority:** High | Medium | Low
**Status:** Open | Scheduled | Paid | Won't fix

## 1. What Was Deferred
The concrete shortcut or simplification.

## 2. Why It Was Taken
Time, unclear requirement, external dependency, or deliberate scope call.

## 3. Current Impact
The real cost today, or "none yet" if that is true.

## 4. Risk If Left Unaddressed
What could go wrong later, and under what condition it starts to matter.

## 5. Proposed Fix
What the proper version looks like.

## 6. Estimated Effort
S / M / L or hours, if it can be estimated.

## 7. Related Task/PR
The task ID, commit or PR this debt came from.
```
