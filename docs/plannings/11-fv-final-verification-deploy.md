# Phase FV: Final Verification and Deployment

**Estimate:** 60–90 focused hours (about 3–5 weeks)
**Depends on:** F3 closed
**Verification:** V-11, V-12, V-13 (full), V-14; re-run of V-07 and V-08 against real S3

## 1. Task summary

Prove the whole product in real browsers and on real phones, deploy it to AWS within the agreed constraints, run the recovery drill on the real host, and package the project as portfolio evidence.

## 2. Scope

In scope:

- **End-to-end tests:** Playwright on desktop Chromium and Firefox; manual or device-farm runs on real Android Chrome and iOS Safari with pinned versions (System Design §9.2). Cover owner, reviewer and assignee flows on phone without drag.
- **V-13 full:** 15 users in browsers or browser-equivalent clients, measured from persistence to visible render, at least 95% within two seconds, with the documented method and uncertainty.
- **Cost and spending approval:** refresh the full monthly estimate (System Design §7.2) including EBS, S3, backups, email, DNS and monitoring; get explicit approval before creating resources.
- **AWS setup:** IAM role with prefix-scoped policies, VPC and security groups, EC2 t4g.small (or the measured alternative), EBS, private S3 buckets with Object Lock for the deletion journal, email provider, domain and TLS, reverse proxy, secret source.
- **Monitoring outside the host:** HTTPS availability, backup age, pending job age, disk and memory, clock offset; alarm delivery tested.
- **Deployment:** immutable image tags, single migration executor, rollback to the previous release rehearsed.
- **V-14:** detect a simulated disruption externally, provision a replacement, restore, reconcile and reopen within RTO 4 hours and RPO 12 hours, including actual operator response time and restored attachment availability.
- **Lightsail migration plan** with its trigger (D-14): remaining credit below USD 20 or 2027-02-10.
- **Portfolio package:** README with architecture and trade-offs, demo video, ADR status updates, verification evidence summary.

Out of scope: multi-host availability, managed database, anything in PRD §4.

## 3. Risks

- Real devices find upload, touch and keyboard issues emulation misses; leave time for fixes.
- 2 GB RAM may not fit Next.js, API, worker, PostgreSQL and backups together; V-13 on the real host decides.
- Credit and budget: notifications are not a spending cap; review actual consumption weekly.

## 4. Definition of done

- V-11, V-12, V-13 and V-14 pass with recorded evidence.
- The application is live on HTTPS with monitoring and backups running.
- The final project review and final consistency check are done and their findings fixed or recorded.
- README, demo video and evidence summary published.
