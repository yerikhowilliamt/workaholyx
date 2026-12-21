# V-13 load verification (Backend Gate, BG.8)

Evidence for System Design §9.2 V-13, PRD NFR-01 and AC-15, and for the index review of ERD §5.4 (every query Q-01 to Q-18 planned with `EXPLAIN (ANALYZE, BUFFERS)` on the V-13 dataset). It holds counts, times, sizes, IDs of the generated dataset and codes only: no title, comment, description, file name or email of the dataset. The tools that produced it are in `apps/api/load/`; how to run them is in `docs/guide.md`, section "Load test (V-13)".

**Result in one paragraph.** One 15-minute run with 15 simulated users on one board of 50 cards: 489 summary-visible changes, 6,846 eligible deliveries, **0 never observed, all 6,846 visible within 2 seconds** (p50 58 ms, p95 177 ms, maximum 1,226 ms). No refusal other than two expected `ORDER_STALE` answers of moves that raced another change. All 26 query shapes of Q-01 to Q-18 run in 0.03 to 2.1 ms median (largest single run 7.9 ms); no index change is proposed. A page of card history is 6.0 MB (3-byte text) to 12.0 MB (JSON-escaped control characters) at the largest; the API container held 294 MB before and 323 MB at the peak with four 10 MB upload bodies in flight, and refused the fifth. The measurement is a workstation approximation of the t4g.small, not a proof of its capacity (see "Limits").

## 1. Method (fixed before the run)

- **The method** is the one written in the guide before the run and not changed by this slice: the driver, the dataset builder and the measurement code are byte-for-byte those of the commit the run started from (`git diff` of the three files against it is empty). 15 users, each with its own session, client address and one Socket.IO connection on the board; 2 minutes of warm-up (not counted), 15 minutes measured, then a 10-second wait for the last observations.
- **Mix and rates per user** (open loop, jittered 20% from the seed): 1 workflow step and 1 comment a minute, 2 card reads a minute, 1 upload every 5 minutes (16 KiB to 511 KiB), 1 download every 2 minutes; each of the 5 owners also makes 3 metadata edits and 2 moves a minute. Only owners create, edit and move cards.
- **Dataset.** One organization, one workspace that requires review, one board, 15 users, 50 cards from the fixed seed. Built through the API on a fresh label; the plan hash `9452e8fb1ab463fd3b98b8025a50508c812db65d9d5b39b67a1355201f8f217b` and the read-back shape hash `da508e99626ea2553293d421b427b46ae52e216295978e315c525e87a33b6a97` are those of every earlier build of the same seed, and the read-back shape matched the plan.
- **The measure.** A change starts when its command's answer is read (after COMMIT) and ends when a board read of an observer completes and shows it (a card at or above the answered version, or a board revision at or above the answered one for a move). The writer is not an observer of its change. A change an observer never sees is a failure, not a late delivery. Pass rule: at least 95% of eligible deliveries within 2 seconds and none never observed.
- **Samplers.** Every 5 seconds: the connections of `pg_stat_activity` by application, state and wait event, and `docker stats` of every container of the stack.

## 2. Environment

| Item | Value |
| --- | --- |
| Host | macOS on arm64, 8 CPUs, 8 GiB; the machine was in ordinary use (a browser and other tools open) |
| Docker VM | 8 CPUs, 4.1 GB |
| Load average at the start | 3.13, 4.04, 4.55 (1, 5, 15 minutes) |
| Load average at the end | 3.45, 3.60, 3.97 |
| Stack | `deploy/compose.yml` with the local and load overrides; Caddy, API, worker and PostgreSQL each `cpus: 2`, the memory limits of `compose.yml` (API 384 MiB, worker 256 MiB, PostgreSQL 512 MiB, Caddy 128 MiB) |
| PostgreSQL | 18.6, `max_connections` 100; the API's pool has 10 connections |
| Images | built locally from the head commit of the branch |
| Date | 2026-12-21, run 13:49 to 14:07 local time (1,030 s from start to report) |
| Not modelled | CPU burst credits of the t4g.small; TLS; a browser; an unstable network |

The development stack (PostgreSQL, Redis, MinIO, Mailpit, all idle) was running next to the load stack, and the machine's load average was about 3 before the run started: figures are for a busy workstation, not a quiet one.

## 3. Result of the run

| Field | Value |
| --- | --- |
| Changes made and answered | 489 |
| Eligible deliveries | 6,846 |
| Never observed | **0** (every one of the 15 observers: 0, no socket disconnect, no revoked subscription, no board-read error, no read still running at the end) |
| Within 2 seconds | **6,846 of 6,846 (ratio 1)** |
| Latency from answer to the observer's board read that shows the change | p50 57.7 ms, p95 176.8 ms, maximum 1,225.8 ms |
| Board read (every refetch) | p50 59.0 ms, p95 176.3 ms |
| Command request | p50 38.8 ms, p95 129.0 ms |

Requests: 131 downloads, 509 reads, 170 moves (2 refused `ORDER_STALE`, the expected race of two owners moving the same card), 255 edits, 144 workflow steps (109 skipped because no card was in a status that user could advance at that moment), 255 comments, 35 uploads (16 skipped, the card was not in To Do or In Progress). No request failed. The method's estimate of about 8,400 eligible deliveries assumed every scheduled workflow step ran; the 109 skipped steps are why the run has 6,846.

**NFR-01 and AC-15.** The criterion is at least 95% within 2 seconds for 15 simultaneously active users: the run measured 100% with a p95 of 177 ms, more than ten times inside the bound. **Uncertainty.** One clock on one machine, so there is no clock alignment error. The clock starts when the driver reads the command's answer, so the time from COMMIT to that reading is not in the figure: the figure is a lower bound of the time from persistence to visibility. That unmeasured part is inside the command's own duration (p95 129 ms), so even the sum of the two p95 values (about 0.31 s) is far from 2 s. The figures include the driver's own scheduling. It is one run: there is no spread between runs, and the load average shows the machine was not idle. The pass does not depend on the second decimal.

## 4. Resources during the run

| Measure | Value |
| --- | --- |
| API connections | at most 10 of the pool's 10 in use; all 10 in use in 5 of 206 samples (2.4%). This is a saturation proxy, not a wait time: a request that arrived in such a sample waited for a connection; how long it waited is not measured (it needs instrumentation inside the API) |
| Worker connections | at most 3, 1 in use |
| Lock waits | 0 of 206 samples had a lock wait; no wait event |
| CPU, API | at most 118% of its 200% limit |
| CPU, total of caddy, api, worker and postgres | at most 148% of 200%; 0 samples above two cores |
| Memory, API | at most 340 MB of 402.7 MB (384 MiB), 84%; no out-of-memory kill, no restart |
| Memory, worker | at most 148 MB of 268 MB |
| Memory, PostgreSQL | at most 122 MB of 537 MB |
| Memory, Caddy | at most 41 MB of 134 MB |
| Transfers in flight | at most 2 downloads and 1 upload at once; at most 2 in total; any in flight in 5 of 206 samples |
| Backup | one `deploy/backup.sh` run during the measured time, at 13:59:02 (about 8 minutes into it), with the AWS CLI replaced by the smoke test's shim that uploads to MinIO: exit 0 in 2 seconds, one dump of 342,334 bytes (mode 600) under `backups/`, the key in the form `<startedAt>--<finishedAt>.dump` |

The backup interference is **not separated**: the driver reports one latency for the whole run, so there is no figure for the 2 seconds around the backup, and a dump of 0.3 MB says little about a dump of a real database. It shows that the script runs and finishes during the load; the whole run, backup included, stayed at 0 never observed and p95 177 ms.

## 5. Query plans, Q-01 to Q-18

How: `apps/api/load/explain.ts` holds each query as the SQL of the code that runs it (its source is in the file), with the dataset's IDs written in as literals, because the pg adapter sends an unnamed statement and PostgreSQL plans it for the values it holds. Every statement ran 5 times, each inside `BEGIN ... ROLLBACK` in its own psql session (ANALYZE executes the statement; the two deletes and the job claim left nothing: `jobs` had 1,138 rows and `operation_receipts` 1,088 before and after). Run after the load, on the dataset the load had changed: `cards` 50 rows, `card_changes` 553, `comment_versions` 363, `card_assignment_changes` 100, `attachments` 47, `users` 16, `jobs` 1,138, `operation_receipts` 1,088. Q-10 and Q-11 have no caller on the request path; Q-10 is the restore step's scan and Q-11 is written from the ERD row. Times in the table are execution time in ms (median of 5; largest of 5).

| Query | Shape | Median | Max | Access paths in the plan |
| --- | --- | --- | --- | --- |
| Q-01 | organization episode | 0.06 | 0.12 | index organization_memberships_current_episode_key |
| Q-01 | workspace episode | 0.11 | 0.32 | index workspace_memberships_current_episode_key; index organization_memberships_id_organization_id_user_id_key |
| Q-02 | last owner | 0.10 | 0.15 | index organization_memberships_active_owner_organization_idx; index workspace_memberships_active_owner_workspace_idx; index organization_memberships_active_user_organization_idx; index workspaces_id_organization_id_key |
| Q-03 | board summary cards | 0.86 | 4.87 | index users_pkey; index dispute_cases_card_id_open_key; seq card_changes; seq cards |
| Q-04 | pending deletions of a board | 0.13 | 0.34 | index card_deletion_requests_card_id_active_key; seq card_changes; seq cards |
| Q-04 | open case of a batch of cards (ERD form) | 0.04 | 0.05 | index dispute_cases_card_id_open_key |
| Q-05 | effective members of the workspace | 0.12 | 0.21 | index workspace_memberships_active_user_workspace_idx; index organization_memberships_active_user_organization_idx |
| Q-05 | cards held by a user | 0.07 | 0.21 | seq cards |
| Q-06 | card history page of 100 | 0.79 | 1.39 | index card_changes_card_id_sequence_key; index card_field_changes_pkey; index users_pkey; seq comment_versions; seq users; seq attachments; seq card_assignment_changes |
| Q-07 | cards blocking an archive | 0.25 | 0.32 | index dispute_cases_card_id_open_key; index card_deletion_requests_card_id_active_key; seq card_changes; seq cards |
| Q-08 | comment page of 100 | 0.24 | 0.41 | index comments_card_id_created_at_id_idx; seq users; seq comment_versions |
| Q-09 | inbox page of 50 | 0.55 | 0.83 | index notifications_recipient_user_id_created_at_id_idx; index workspaces_id_organization_id_key; index organization_memberships_active_owner_organization_idx; index workspace_memberships_active_user_workspace_idx; index organization_memberships_active_user_organization_idx; index users_pkey; seq card_changes; seq cards |
| Q-09 | unread badge | 0.38 | 0.67 | index notifications_recipient_unread_idx; index workspaces_id_organization_id_key; index organization_memberships_active_owner_organization_idx; index workspace_memberships_active_user_workspace_idx; index organization_memberships_active_user_organization_idx; seq cards |
| Q-10 | unverified anchors | 0.13 | 0.29 | index card_changes_anchor_backlog_idx; seq cards |
| Q-11 | elapsed windows of open changes | 0.04 | 0.13 | index card_changes_open_dispute_closes_at_idx |
| Q-12 | removed file of a change | 0.03 | 0.04 | index attachments_removed_change_id_removed_idx; index dispute_cases_card_id_open_key |
| Q-12 | removed files of a card | 0.04 | 0.06 | index attachments_card_id_removed_idx; index card_changes_pkey |
| Q-13 | active files of a card | 0.16 | 0.25 | index attachments_card_id_active_idx; index card_changes_pkey; index users_pkey |
| Q-14 | job claim (write, rolled back) | 0.72 | 7.92 | index jobs_run_after_claimable_idx; seq jobs |
| Q-15 | receipts past retention | 0.04 | 0.07 | index operation_receipts_created_at_idx |
| Q-15 | receipts of a purged card (write, rolled back) | 0.29 | 0.62 | seq operation_receipts |
| Q-15 | jobs of a purged card (write, rolled back) | 0.70 | 2.20 | index jobs_payload_card_id_idx |
| Q-16 | pending invitations of an email | 2.13 | 6.81 | index invitations_pending_scope_email_role_key |
| Q-17 | deletion records page of 50 | 0.11 | 0.53 | index card_deletion_records_workspace_id_deleted_at_idx; seq users |
| Q-18 | latest ended organization episode | 0.05 | 3.72 | index organization_memberships_ended_latest_idx |

**Sequential scans, and why none is proposed as an index change.** Every sequential scan is on a table of at most 1,138 rows: `cards` (50), `users` (16), `attachments` (47), `card_assignment_changes` (100), `comment_versions` (363), `card_changes` (553), `jobs` (1,138), `operation_receipts` (1,088). At that size PostgreSQL reads the table in a few buffers and an index lookup costs more; the ERD says the same of tens of cards per board (§5.4). `users` and `attachments` had never been analyzed when the plans were taken (no statistics, default row estimates); every other table had. The two that matter for growth:

- **Q-14, the job claim.** Its `expired` arm (leases that ran out) scans `jobs` in full (1,138 rows, about 0.34 ms of the 0.72 ms median); its `due` arm uses `jobs_run_after_claimable_idx`. The claim runs on every worker poll, and `jobs` keeps succeeded rows 7 days (ERD §5.5), so the scan grows with the job rate. At this size it is cheap. An index on the lease expiry is not justified by this measurement and is not proposed; it becomes a question when `jobs` holds tens of thousands of rows.
- **Q-15, receipts of a purged card.** The `OR` between `card_id` and the unindexed `(target_type, target_id)` makes the delete scan `operation_receipts` (1,088 rows, 0.17 ms). It runs once per card purge, and receipts live 7 days, so the table is bounded.

Q-16 uses `invitations_pending_scope_email_role_key`; its 2.1 ms median and 6.8 ms maximum come from planning time (10 ms for the first statement of each new session), not from the scan. Q-03, the board summary, is 0.86 ms median for 50 cards, 4.9 ms at the largest. Q-17, Q-18 and the other queries on tables the dataset leaves empty (no pending deletion, no deletion record, no ended episode, no removed file, no unverified anchor) plan correctly but say nothing about size: their plan on an empty table does not represent a populated one.

**Proposed index changes: none.** No migration is needed.

## 6. Card history read

The route `GET /cards/:cardId/changes` has no rate limit and a page holds up to 100 changes; one description edit stores the text before and after, each up to 10,000 code points. The probe (`apps/api/load/probes.ts history`, run after the load on the same stack) made 100 description edits of exactly 10,000 code points on one card per kind, then read the card's largest page 20 times while a second loop timed `GET /health/live` every 25 ms.

| Kind of text | One description as JSON | Largest page | Read time min / median / max | Slowest health check meanwhile | API memory before / after |
| --- | --- | --- | --- | --- | --- |
| 3 bytes a character (U+20AC), 100 edits | 29,994 bytes | 100 changes, 6,043,237 bytes (6.0 MB) | 84 / 109 / 167 ms | 47 ms | 342 MB / 350 MB |
| a control character (U+0001, 6 bytes as a JSON escape), 100 edits | 59,982 bytes | 100 changes, 12,040,837 bytes (12.0 MB) | 285 / 312 / 429 ms | 62 ms | 353 MB / 291 MB |

The earlier estimate of about 6 MB, up to about 12 MB, holds: a page is that size. The read itself is not slow and did not stall the event loop for long (the slowest light request during the reads took 47 and 62 ms); the cost is the 6 to 12 MB the process builds and sends per read, with the API already at 292 to 353 MB of its 384 MiB limit. The contract does not reject the control character; it is the worst case the schema allows.

**Options for the user** (a limit is a decision, not made here): (a) keep the route as it is, since the latency is acceptable and one reader costs one page; (b) lower the route's largest `limit` (for example to 25, at most about 3 MB a page), which changes the v1 contract and is cheapest to do before the contract is frozen; (c) rate-limit the route per account like the card commands, which does not shrink a page. The measurement does not show a failure at this size; it shows the largest single page.

## 7. Upload body slots

The API reads an upload whole into memory and holds at most four bodies per process; a fifth is refused with 503 `UPLOAD_CAPACITY_REACHED`. The probe (`probes.ts uploads`, on a fresh dataset label, run after the load) opened four uploads of 10,000,000 bytes from four accounts and sent 9,999,999 bytes of each, so each body was held in memory, and sampled the API container's memory about every 2 seconds. A fifth upload during the hold answered `503 UPLOAD_CAPACITY_REACHED`. The four were then cancelled by closing their connections.

| API container memory | Value |
| --- | --- |
| Before the four bodies | 294.4 MB |
| Peak while four were held | 323.4 MB (+29 MB for 40 MB of bodies) |
| After they were cancelled | 322.1 MB (not yet released by the garbage collector in the last sample) |
| Limit | 402.7 MB (384 MiB) |

Four held bodies fit. Together with the highest memory the run itself reached (340 MB), they would reach about 369 MB, 92% of the limit; that sum is an addition of two separate measurements, not one measured state. The cap of four did its job in the probe. **Option for the user:** keep the cap and the in-memory read at this memory limit; revisit streaming into S3 only if the two-process experiment or a larger body limit moves the ceiling. No body-read deadline was measured (a slow body is bounded by Node's default of 300 seconds).

## 8. Limits of this evidence

- A workstation with a Docker VM, ordinary use of the machine (load average about 3 of 8) and no CPU burst credit model: the numbers approximate the deployment topology and do not prove the capacity of a t4g.small.
- One run of 15 minutes, one workspace of 50 cards, 15 users: no claim for more workspaces, more users, a different mix or an unstable network (System Design §9.2). The browser is not measured.
- The latency is a lower bound of the time from COMMIT to visible (section 3).
- The pool figure is a saturation proxy, not a wait time (section 4).
- The backup's effect on latency is not separated (section 4).
- Query plans were taken on a small dataset: they show the planner's choices and the cost at this size, and say nothing about the sizes at which an index starts to pay.
- The probes ran after the load on the same stack, so their memory baselines include what the run left in the process.
