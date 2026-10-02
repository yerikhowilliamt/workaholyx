# Task Handoff: B0 — Phase close

**Date:** 2026-10-02
**Phase:** B0 — Backend Foundation ([phase plan](../../plannings/01-b0-backend-foundation.md)) · **Micro-task plan:** [01-b0-micro-tasks.md](../../plannings/micro-tasks/01-b0-micro-tasks.md)
**Status:** Phase closed
**Actual hours:** not measured for B0.1–B0.13 (the user has no figures); this close took about 1 h

## 1. Task Summary

Close phase B0 with [template C](../../plannings/agent-prompt-template.md): confirm every micro-task with evidence, run the full suite three times from clean databases, check the gate rules ([plannings README §4](../../plannings/README.md#4-gate-rules-every-phase)) and the phase plan's testing strategy and definition of done, and re-estimate the next phase. The close had been waiting on the first GitHub run of B0.12; that run happened on 2026-09-29, but nobody had recorded it, so the status block still said "blocked" when B1 was about to start. No production code was changed.

## 2. Current State

**Gate result: passed.** One testing-strategy item has no regression test (section 4); it is not a gate rule or a definition-of-done item.

Micro-tasks (all merged to `dev`; `dev` at `3a589e1` merges B0.13, `8c30f82`):

| Task | Entry status | Evidence for the close |
| --- | --- | --- |
| B0.1–B0.11 | Done | Each entry's section 7; all their tests are in today's three runs. |
| B0.12 | Partial in its entry, **done at this close** | GitHub Actions, run [36603523334](https://github.com/yerikhowilliamt/workaholyx/actions/runs/36603523334) (`9d6007b`, branch `feature/ci-pipeline`) and run [36743485512](https://github.com/yerikhowilliamt/workaholyx/actions/runs/36743485512) (`dev`, `3a589e1`): every step succeeded, including the smoke test (amd64, `--network host` on Linux, unverified until then) and the `linux/amd64` + `linux/arm64` build under QEMU. The run log shows 149/149 unit, 49/49 integration, `track_commit_timestamp = on`, `TimeZone = UTC`, drift "No difference detected." 9 runs between 2026-09-29 and 2026-09-30, none failed. The criterion "a deliberately failing test makes it fail" was never shown on GitHub; the user accepted the local evidence of the B0.12 entry instead (section 3). |
| B0.13 | Done | Its entry; fresh-clone check repeated today (below). |

Verified in this session on the repository at `ca514cb` (local Compose: PostgreSQL 18.6 on port 5433, MinIO, Mailpit, all healthy):

- `pnpm lint`, `pnpm format:check`, `pnpm typecheck`: exit 0.
- Full suite three times in a row, each integration run on newly created databases (template migrated by `pnpm migrate`, cloned per worker): run 1, 2, 3 each `pnpm test` 149/149 (14 suites) exit 0 and `test:integration` 49/49 (8 suites) exit 0. No flaky test. Afterwards no `workaholyx_it_*` database remained.
- Fresh clone: `git clone` of the repository (not a copy, unlike B0.13), then `pnpm install --frozen-lockfile`, `prisma:generate`, `pnpm test` (149/149), `pnpm lint` and `pnpm typecheck`: all exit 0.

## 3. Decisions Made This Session

- **Decision (user, 2026-10-02, answer "B"):** B0.12's criterion "a deliberately failing test makes it fail" is accepted on the local evidence in the [B0.12 entry](2026-09-29-B0.12-ci-pipeline.md) (a failing spec stopped the replayed chain at `verify: Unit tests`; a schema change without a migration failed the integration project and `migrate:diff`), not on a GitHub run.
  - **Why:** a GitHub proof needs a throwaway branch and commit (git write operations). The workflow file has no condition that would treat a failing step differently on GitHub, and the other two criteria are now proven there.
  - **Alternative considered:** (a) push a throwaway branch with a failing test, then delete it.
- **Decision (user, 2026-10-02):** actual hours are recorded as not measured. No figure was estimated after the fact.
- **Judgment call:** the gate is passed although the testing-strategy item "`pg_xact_commit_timestamp` returns a value for a committed row" has no test in the repository (section 4). The gate rules (README §4) and the definition of done are all met, and the setting it depends on is asserted in CI. The gap is reported to the user to decide, not closed silently.
- **Decision (user, 2026-10-02, option a):** the `pg_xact_commit_timestamp` gap is closed by a test at the start of the B1 session, not deferred as tech debt (section 4).
- **Approvals (AGENTS.md section 3 record):** no gate item came up in this close. The B1 approvals given on 2026-10-02 (`nodemailer`) are recorded in the B1.1–B1.4 handoff.
- **Security settings the design leaves open:** none chosen.

## 4. Not Done Yet

- **Gap, decided (user, 2026-10-02, option a):** the B0 testing strategy lists an integration test that `pg_xact_commit_timestamp` returns a value for a committed row. The [B0.4 spike](2026-09-25-B0.4-persistence-spike.md) proved it (capability 4), but `spikes/prisma` was deleted at the end of B0.5, so no test in the suite exercises it now; CI asserts only `track_commit_timestamp = on`. The user chose to add a small `*.int-spec.ts` (test code only) at the start of the B1.1–B1.4 session; the alternative, deferring it to B4 (where V-16 depends on commit timestamps) as tech debt, was not taken.
- Intentionally deferred to B1 (from the B0 entries): the interactive transaction timeout (Prisma default 5 s; B0.7, B0.8), a statement or query timeout (B0.11), disabling the urlencoded parser (B0.9; B1.9), error codes for 401 and 403 (B0.9), the `--no-optional` decision when Argon2 arrives ([ERR-015](../errors/ERR-015-prod-install-still-pulls-prisma-cli.md); B1.5), and paying [TD-001](../tech-debts/TD-001-lock-level-not-tied-to-table.md) with the first business lock path (B1.15).
- Intentionally deferred to DT: registry push, the migration executor, the image tag SHA on pull requests (B0.12 section 4).
- Stale text: `docs/guide.md` §12 still says "CI has not yet run on GitHub". B1.4 rewrites §12 (it is in that task's Scope), so it is corrected there rather than in this close.

## 5. Blockers / Open Questions

- None blocking.
- For the user, carried over: review `minimumReleaseAgeExclude: ['@aws-sdk/client-s3@3.1142.0']` in `pnpm-workspace.yaml` (B0.11); the leftover Docker volumes `guidecheck_postgres-18-data` and `guidecheck_minio-data` (B0.13; removing them is gate 6).
- Observations: `origin/main` holds no B0 code (all B0 work is on `dev`); the local commit `ca514cb` (B1–BG micro-task plans) is not pushed. `CONFIGURED_VALUES_V1.version` reads `system-design-1.1` while System Design is v1.2; v1.2 changed no §6.2 row (it adds D-25 only), so the values are correct and nothing was changed.

## 6. Next Steps

1. **Re-estimate.** B0 was estimated at 25–40 focused hours. Actual hours were not measured, so B0 cannot calibrate the plan: the B1 estimate stays at 90–130 hours ([phase plan](../../plannings/02-b1-identity-governance.md)). Calendar evidence only: B0.1–B0.13 and their audit revisions ran from 2026-09-25 to 2026-09-30. Recommendation: record start and end times per session from B1 on, so the B1 close can re-estimate (plannings README §3 names B0 and B1 as the calibration points).
2. Then B1 handoff group 1, B1.1–B1.4, with the plan the user approved on 2026-10-02. The B0 micro-task plan names DT1 next; the deployment track may run alongside B1 ([B1 micro-tasks §1](../../plannings/micro-tasks/02-b1-micro-tasks.md)), and the user chose to start B1.
3. At the start of the B1.1–B1.4 session, add the `pg_xact_commit_timestamp` integration test (section 4, user decision). The user commits and pushes this close first; B1 starts after that, on the user's instruction.

## 7. Acceptance Criteria

Gate rules ([plannings README §4](../../plannings/README.md#4-gate-rules-every-phase)):

| Rule | Result | Evidence |
| --- | --- | --- |
| 1. Every micro-task merged, tests pass in CI | Pass | B0.1–B0.13 on `dev` (`3a589e1`); run 36743485512 green on that commit. B0.12's failing-test criterion: user decision (section 3). |
| 2. Verification entries with the required evidence | Pass | B0 has no System Design §9.2 V-xx entry. Its main verification ("CI green; concurrency harness proven"): CI green above; the B0.8 barrier self-test (`barrier.int-spec.ts`, proof from `pg_stat_activity`/`pg_blocking_pids`/`pg_locks`) passes in all three runs and in CI. |
| 3. Regression | Pass | Three consecutive runs: 149/149 unit and 49/49 integration each. |
| 4. Logs | Pass | Handoffs for B0.1–B0.13 and this entry; ERR-001–ERR-015; TD-001. |
| 5. Approved-document changes as documented revisions | Pass | System Design v1.2 and design system v1.1 carry version, date and change note (commit `31b7f54`); no code absorbed a design change. |
| 6. Per-path coverage | N/A | Starts at B2. |
| 7. Data for the designed states | N/A | B0 has no read responses for designed states. |
| Open High tech debt | None | Only TD-001 (Medium) is open. |

Definition of done ([phase plan §8](../../plannings/01-b0-backend-foundation.md#8-definition-of-done)):

| Item | Result | Evidence |
| --- | --- | --- |
| Fresh clone: `pnpm install`, `docker compose up`, `pnpm test` pass locally and in CI | Pass | Fresh `git clone` today: install, generate, `pnpm test` 149/149; Compose services healthy; CI run 36743485512. |
| Persistence spike recorded (ADR if the ORM changes) | Pass | [B0.4 entry](2026-09-25-B0.4-persistence-spike.md): 10/10 capabilities; Prisma kept, so no ADR. |
| `docs/guide.md` explains setup, layout, commands, test types, barrier helper | Pass | `docs/guide.md` §1, §2, §3, §6, §7 (one stale sentence in §12, section 4). |
| `AGENTS.md` has the approval gates and the backend-first rule | Pass | Gates 1–7 and "Backend first" under Hard rules. |
| Context log written | Pass | This entry. |

Testing strategy ([phase plan §7](../../plannings/01-b0-backend-foundation.md#7-testing-strategy)):

| Item | Result | Test |
| --- | --- | --- |
| Unit: configuration validation, test-only §6.2 overrides, redaction, UUIDv7 time extraction | Pass | `environment.spec.ts`, `config.module.spec.ts`, `configured-values.spec.ts`, `redaction.spec.ts`, `uuidv7.spec.ts` |
| Integration: transaction helper (READ COMMITTED, lock order, deadlock retry logged) | Pass | `transaction.int-spec.ts` |
| Integration: migration applies raw SQL objects | Pass | `migrations.int-spec.ts` |
| Integration: `pg_xact_commit_timestamp` returns a value for a committed row | **Gap** | Proven only in the deleted B0.4 spike; no test in the suite. The test is added at the start of B1 (section 4, user decision) |
| Harness self-test: barrier-forced interleaving, committed state inspected | Pass | `barrier.int-spec.ts` |

## 8. Relevant Files & References

- Written: this entry and `docs/logs/tasks/README.md` (index row, Current status). No other file changed.
- Errors created: none. Tech debt created: none.
- References: [B0.12](2026-09-29-B0.12-ci-pipeline.md), [B0.13](2026-09-30-B0.13-developer-guide.md), [B0.4](2026-09-25-B0.4-persistence-spike.md), [plannings README](../../plannings/README.md), [template C](../../plannings/agent-prompt-template.md).
