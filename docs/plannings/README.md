# Implementation Plan: Workaholyx

**Date:** 2026-09-24
**Baseline:** [PRD v1.2](../prd.md), [System Design v1.1](../system-design.md), [ERD v1.1](../erd.md), [ADRs](../adrs/README.md), [Design System](../design.md)
**Status:** Draft. The phase breakdown is agreed; each phase plan is refined into micro-tasks before that phase starts.

## 1. Delivery rule: backend first

The entire backend is built and passes its tests before any frontend work starts. The order is:

1. Backend phases B0–B5, each closed by its own test gate.
2. **Backend Gate (BG):** full backend regression, API-level load and shutdown tests, and a frozen frontend integration contract.
3. Frontend phases F1–F3, built against that contract.
4. **Final verification and deployment (FV):** browser and phone end-to-end tests, AWS deployment, and the recovery drill.

A consequence: V-11 (client cache and drafts), V-12 (phone parity), the browser-visible part of V-13 and V-14 (restore on the real host) need a frontend or a deployed host. The backend gate covers only what an API or socket client can prove; those items close in FV.

## 2. Phases

| # | Phase | Plan | Main verification (System Design §9.2) | Estimate (focused hours) |
| --- | --- | --- | --- | ---: |
| B0 | Backend foundation | [01-b0-backend-foundation.md](01-b0-backend-foundation.md) · [micro-tasks](01-b0-micro-tasks.md) | CI green; concurrency harness proven | 25–40 |
| B1 | Identity, governance and jobs | [02-b1-identity-governance.md](02-b1-identity-governance.md) | V-01, V-09 (token/email part) | 90–130 |
| B2 | Kanban core | [03-b2-kanban-core.md](03-b2-kanban-core.md) | V-02, V-04, V-17, V-07 (upload part), V-12 (API part) | 130–180 |
| B3 | Realtime | [04-b3-realtime.md](04-b3-realtime.md) | V-10 | 50–70 |
| B4 | Conflicts, disputes, deletion request, archive | [05-b4-conflicts-disputes.md](05-b4-conflicts-disputes.md) | V-03, V-05, V-06, V-16 | 110–160 |
| B5 | Retention, purge, backup and restore | [06-b5-retention-backup-restore.md](06-b5-retention-backup-restore.md) | V-07, V-08, V-09 | 60–90 |
| BG | Backend gate | [07-bg-backend-gate.md](07-bg-backend-gate.md) | Full regression, V-13 (API), V-15 | 30–50 |
| F1 | Frontend foundation | [08-f1-frontend-foundation.md](08-f1-frontend-foundation.md) | Auth flows, operation-state client | 50–70 |
| F2 | Governance and board UI | [09-f2-governance-board-ui.md](09-f2-governance-board-ui.md) | Component and flow tests | 100–140 |
| F3 | Realtime and dispute UI | [10-f3-realtime-dispute-ui.md](10-f3-realtime-dispute-ui.md) | V-11 (component level) | 80–120 |
| FV | Final verification and deployment | [11-fv-final-verification-deploy.md](11-fv-final-verification-deploy.md) | V-11, V-12, V-13, V-14 | 60–90 |
| | **Total** | | | **785–1,140** |

## 3. What the estimates mean

- Hours are focused engineering time, AI-assisted, including tests and review of generated code. They exclude learning detours, DSA practice and rework after a failed gate.
- At the roadmap rhythm of about 20 hours per week (3–4 hours on weekdays, 4–6 on weekends), the total is **about 39–57 weeks**. The backend alone (B0–BG, 495–720 hours) is about 25–36 weeks.
- The roadmap allots months 4–6 to this project. The approved MVP scope does not fit that window. This plan does not cut scope (that would be a PRD revision); it makes the gap visible so the schedule can be decided explicitly.
- Re-estimate at the end of every phase from the hours actually spent. B0 and B1 are the calibration points.

## 4. Gate rules (every phase)

A phase is closed only when all of the following hold:

1. Every micro-task in the phase is merged and its tests pass in CI.
2. The phase's verification entries pass with the evidence type System Design §9.2 requires: real PostgreSQL for database guarantees, explicit barriers for interleavings, fault injection for external effects. Two parallel promises, sleeps, or mocked transactions do not count.
3. Regression: all tests from earlier phases still pass.
4. A context log is written in `docs/logs/tasks/`, errors worth keeping in `docs/logs/errors/`, and accepted debt in `docs/logs/tech-debts/`.
5. Any change to an approved document (PRD, System Design, ERD, ADR) is recorded as a documented revision, never silently absorbed in code.

## 5. Cross-phase approval gates

The canonical list of approval gates, and what counts as approval, is in [AGENTS.md](../../AGENTS.md) (section *Approval gates*). It is kept in one place so this plan, the prompt templates and the agent rules cannot drift apart. Phase plans name the gate items they expect, such as new dependencies; those items still need approval when they come up. Product approval is not spending authorization (PRD §8.1).

## 6. Out of scope for the whole plan

Everything in PRD §4 Non-Goals, plus: user research sessions (OQ-12, planned separately), multi-host deployment, managed databases, backend caching, and cross-account backup protection.
