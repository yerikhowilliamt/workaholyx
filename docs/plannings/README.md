# Implementation Plan: Workaholyx

**Date:** 2026-09-24
**Baseline:** [PRD v1.2](../prd.md), [System Design v1.2](../system-design.md), [ERD v1.1](../erd.md), [ADRs](../adrs/README.md), [Design System](../design.md)
**Status:** Draft. The phase breakdown is agreed; each phase plan is refined into micro-tasks before that phase starts.
**Revised:** 2026-09-24, after the planning review: deployment track added (§1, §3); per-path coverage and designed-state checks added to the gate rules (§4, rules 6–7); phase-staged schema (§7); requirement entries that span phases split into parts (§2).

## 1. Delivery rule: backend first

The entire backend is built and passes its tests before any frontend work starts. The order is:

1. Backend phases B0–B5, each closed by its own test gate.
2. **Backend Gate (BG):** full backend regression, API-level load and shutdown tests, and a frozen frontend integration contract.
3. Frontend phases F1–F3, built against that contract.
4. **Final verification and deployment (FV):** browser and phone end-to-end tests, release of the full product on the deployment-track host, and the recovery drill.

The **deployment track (DT)** runs alongside the backend phases ([12-dt-deployment-track.md](12-dt-deployment-track.md)). After B0, the backend is deployed to a restricted EC2 environment while the account credit lasts, and the environment moves to Lightsail at the D-14 trigger (ADR-0008). Backend first restricts frontend code only; it does not delay deploying the backend.

A consequence: V-11 (client cache and drafts), V-12 (phone parity), the browser-visible part of V-13 and V-14 (restore on the real host) need a frontend or a deployed host. The backend gate covers only what an API or socket client can prove; those items close in FV.

## 2. Phases

| # | Phase | Plan | Main verification (System Design §9.2) | Estimate (focused hours) |
| --- | --- | --- | --- | ---: |
| B0 | Backend foundation | [01-b0-backend-foundation.md](01-b0-backend-foundation.md) · [micro-tasks](micro-tasks/01-b0-micro-tasks.md) | CI green; concurrency harness proven | 25–40 |
| DT | Deployment track (after B0, alongside B1–BG) | [12-dt-deployment-track.md](12-dt-deployment-track.md) | ARM image and memory on the real host; external alarm delivery; rollback rehearsal | 35–50 |
| B1 | Identity, governance and jobs | [02-b1-identity-governance.md](02-b1-identity-governance.md) · [micro-tasks](micro-tasks/02-b1-micro-tasks.md) | V-01, V-09 (token/email part) | 90–130 |
| B2 | Kanban core | [03-b2-kanban-core.md](03-b2-kanban-core.md) · [micro-tasks](micro-tasks/03-b2-micro-tasks.md) | V-02, V-04, V-17, V-07 (upload part), V-12 (API part) | 130–180 |
| B3 | Realtime | [04-b3-realtime.md](04-b3-realtime.md) · [micro-tasks](micro-tasks/04-b3-micro-tasks.md) | V-10 | 50–70 |
| B4 | Conflicts, disputes, deletion request, archive | [05-b4-conflicts-disputes.md](05-b4-conflicts-disputes.md) · [micro-tasks](micro-tasks/05-b4-micro-tasks.md) | V-03, V-05, V-06, V-16 | 110–160 |
| B5 | Retention, purge, backup and restore | [06-b5-retention-backup-restore.md](06-b5-retention-backup-restore.md) · [micro-tasks](micro-tasks/06-b5-micro-tasks.md) | V-07, V-08, V-09, V-16 (restore part) | 60–90 |
| BG | Backend gate | [07-bg-backend-gate.md](07-bg-backend-gate.md) · [micro-tasks](micro-tasks/07-bg-micro-tasks.md) | Full regression, V-13 (API), V-15 | 30–50 |
| F1 | Frontend foundation | [08-f1-frontend-foundation.md](08-f1-frontend-foundation.md) | Auth flows, operation-state client | 50–70 |
| F2 | Governance and board UI | [09-f2-governance-board-ui.md](09-f2-governance-board-ui.md) | Component and flow tests | 100–140 |
| F3 | Realtime and dispute UI | [10-f3-realtime-dispute-ui.md](10-f3-realtime-dispute-ui.md) | V-11 (component level) | 80–120 |
| FV | Final verification and deployment | [11-fv-final-verification-deploy.md](11-fv-final-verification-deploy.md) | V-11, V-12, V-13, V-14 | 60–90 |
| | **Total** | | | **820–1,190** |

An FR, AC or V-xx entry marked *(part)* in a phase plan is verified there only for the clauses that plan names; the phases that own the other clauses list them too. The Backend Gate's traceability table must show every clause covered.

## 3. What the estimates mean

- Hours are focused engineering time, AI-assisted, including tests and review of generated code. They exclude learning detours, DSA practice and rework after a failed gate.
- At the roadmap rhythm of about 20 hours per week (3–4 hours on weekdays, 4–6 on weekends), the total is **about 41–60 weeks**. The backend with the deployment track (B0–BG and DT, 530–770 hours) is about 27–39 weeks.
- **Calendar check against ADR-0008.** Starting on 2026-09-25 at that rhythm, the Backend Gate closes between late March and late June 2027, and FV ends between July and November 2027. ADR-0008 runs EC2 only while the account credit lasts: the Lightsail migration starts when less than USD 20 remains or on 2027-02-10, and free access ends on 2027-03-10. If deployment waited for FV, only two paths would remain: paid EC2, which exceeds the D-06 budget, or Lightsail from day one, which ADR-0008 rejected. The deployment track therefore starts right after B0.
- **Hosting cost before the product is complete.** EC2 runs on the credit. From the Lightsail migration until the project ends, the Lightsail bundle costs about IDR 216,000 per month, which leaves about IDR 84,000 of the D-06 budget for S3, email, DNS and monitoring (System Design §7.2). Every resource and spend still needs approval when it comes up (AGENTS.md gate 3).
- The roadmap allots months 4–6 to this project. The approved MVP scope does not fit that window. This plan does not cut scope (that would be a PRD revision); it makes the gap visible so the schedule can be decided explicitly.
- Re-estimate at the end of every phase from the hours actually spent. B0 and B1 are the calibration points.

## 4. Gate rules (every phase)

A phase is closed only when all of the following hold:

1. Every micro-task in the phase is merged and its tests pass in CI.
2. The phase's verification entries pass with the evidence type System Design §9.2 requires: real PostgreSQL for database guarantees, explicit barriers for interleavings, fault injection for external effects. Two parallel promises, sleeps, or mocked transactions do not count.
3. Regression: all tests from earlier phases still pass.
4. A context log is written in `docs/logs/tasks/`, errors worth keeping in `docs/logs/errors/`, and accepted debt in `docs/logs/tech-debts/`.
5. Any change to an approved document (PRD, System Design, ERD, ADR) is recorded as a documented revision, never silently absorbed in code.
6. **Per-path coverage.** From B2 on, a path table in the test suite lists every command and job path with its lock chain (System Design §4.8.3), whether it advances `boardRevision`, what it invalidates, and which holds and admission checks apply to it. A phase that adds a path, or a rule that applies to existing paths, extends the table with one test per new entry, and the lock-order assertion helper covers every path in the table.
7. **Data for the designed states (backend phases).** Read responses added or changed in the phase carry the data that `design.md` §5–§6 needs for every state that exists so far, for example the finality due time, case origin, hold and earliest deletion time on a card preview. A missing field is added before the phase closes, because after the Backend Gate a contract change outside a task's Scope needs approval (AGENTS.md gate 7).

## 5. Cross-phase approval gates

The canonical list of approval gates, and what counts as approval, is in [AGENTS.md](../../AGENTS.md) (section *Approval gates*). It is kept in one place so this plan, the prompt templates and the agent rules cannot drift apart. Phase plans name the gate items they expect, such as new dependencies; those items still need approval when they come up. Product approval is not spending authorization (PRD §8.1).

## 6. Out of scope for the whole plan

Everything in PRD §4 Non-Goals, plus: user research sessions (OQ-12, planned separately), multi-host deployment, managed databases, backend caching, and cross-account backup protection.

## 7. Phase-staged schema

Each phase creates the ERD objects it uses, exactly as the ERD specifies them. Two rules keep this consistent with AGENTS.md approval gate 2:

- A column, foreign key or CHECK that references a table built in a later phase is added by that later phase's migration, exactly as the ERD specifies it. Phase plans name these staged objects and micro-task Scopes repeat them, so staging is not a deviation from the ERD. Known cases: `CardChange.decisionId` with its CHECK, `CardAssignmentChange.duringCaseId` and `Notification.disputeCaseId` belong to B2 tables but are added in B4, because they reference `DisputeDecision` and `DisputeCase`.
- An enum is created with all of its ERD values in the first phase that uses it (for example `CardStatus` and `JobType` in B1), so no value is added piecemeal.

Committed migrations are never edited: a staged object always arrives in a new migration. The Backend Gate checks that the final schema matches the ERD.
