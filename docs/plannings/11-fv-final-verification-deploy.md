# Phase FV: Final Verification and Deployment

**Estimate:** 60–90 focused hours (about 3–5 weeks)
**Depends on:** F3 closed
**Verification:** V-11, V-12, V-13 (full), V-14; re-run of V-07 and V-08 against real S3

## 1. Task summary

Prove the whole product in real browsers and on real phones, release it on the Lightsail host that the [deployment track](12-dt-deployment-track.md) prepared, run the recovery drill on that host, and package the project as portfolio evidence.

## 2. Scope

In scope:

- **End-to-end tests:** Playwright on desktop Chromium and Firefox; manual or device-farm runs on real Android Chrome and iOS Safari with pinned versions (System Design §9.2). Cover owner, reviewer and assignee flows on phone without drag.
- **V-13 full:** 15 users in browsers or browser-equivalent clients, measured from persistence to visible render, at least 95% within two seconds, with the documented method and uncertainty.
- **Cost and spending approval:** refresh the full monthly estimate (System Design §7.2) for the Lightsail host with S3, backups, email, DNS and monitoring; get explicit approval before creating resources.
- **Release setup on the DT host:** add Next.js to the Compose stack; open public access through the reverse proxy; domain and TLS; the production email provider, including any sending-approval lead time; the deletion-journal bucket with Object Lock and the security-journal prefix, if the deployment track has not created them yet; prefix-scoped policies for the Lightsail IAM user (System Design §7.2, §8.2).
- **Monitoring outside the host:** extend the deployment-track monitoring to HTTPS availability of the public product, backup age, pending job age, disk and memory, and clock offset; alarm delivery tested.
- **Deployment:** immutable image tags, single migration executor, rollback to the previous release rehearsed.
- **V-14:** detect a simulated disruption externally, provision a replacement, restore, reconcile and reopen within RTO 4 hours and RPO 12 hours, including actual operator response time and restored attachment availability.
- **Hosting record:** document the EC2 period and the Lightsail migration from the deployment track (D-14), including what differed between the two hosts (CPU burst, memory) and how that affects V-13.
- **Portfolio package:** README with architecture and trade-offs, demo video, ADR status updates, verification evidence summary.

Out of scope: multi-host availability, managed database, anything in PRD §4.

## 3. Risks

- Real devices find upload, touch and keyboard issues emulation misses; leave time for fixes.
- 2 GB RAM may not fit Next.js, API, worker, PostgreSQL and backups together. The deployment track measured the backend processes; V-13 on the real host decides once Next.js is added.
- Credit and budget: notifications are not a spending cap; review actual consumption weekly.

## 4. Definition of done

- V-11, V-12, V-13 and V-14 pass with recorded evidence.
- The application is live on HTTPS with monitoring and backups running.
- The final project review and final consistency check are done and their findings fixed or recorded.
- README, demo video and evidence summary published.
