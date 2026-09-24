# ADR-0008: Single always-on host with Docker Compose — EC2 while credits last, then Lightsail

## Status
Accepted (D-05, D-06, D-14) — 2026-09-24. Instance and region are candidates; no infrastructure has been created.

## Context
The deployment must be always-on for the demo, on AWS for the learning objective (IAM, VPC, EBS), and within **IDR 300,000/month after credits** (D-06). The account reports USD 100 credit and a free-access end date of 2027-03-10. The partial normal-price estimate for EC2 t4g.small plus a public IPv4 in Singapore is already about IDR 344,000/month, over budget. Lightsail's 2 GB bundle is about IDR 216,000/month.

## Decision
- Run **one host** with **Docker Compose**: reverse proxy (HTTPS), Next.js, NestJS (HTTP + Socket.IO), worker, backup process, and PostgreSQL with data on persistent storage. Only the proxy is public; database, API and worker ports are not mapped publicly.
- **Phase 1:** EC2 (t4g.small candidate, ARM) + EBS, using an instance-profile IAM role, while credits last.
- **Phase 2:** migrate to **Lightsail** when remaining credit drops below USD 20 or on 2027-02-10, whichever is earlier, so the move completes before 2027-03-10. The migration reuses the same images and the restore procedure, which doubles as a recovery drill.
- Monitoring runs outside the host and must be able to report the host down.
- Deployments use immutable image tags, a single migration executor, and expand → migrate → contract for breaking schema changes. Rollback means restoring a compatible application release, not an older database. Graceful shutdown drains work within a bounded grace period.
- Planned maintenance interruptions are allowed. Zero downtime and high availability are **not** promised.

Sources: System Design D-05, D-06, D-10, D-14, §3, §6.1, §7.

## Alternatives Considered
- **Staying on EC2 after credits:** rejected. It exceeds the budget.
- **Lightsail from day one:** not chosen. It skips the IAM-role/VPC/EBS learning path while credits make EC2 free.
- **Multiple hosts, managed database, orchestration platform:** rejected for the MVP. Add them only for a measured need or a separately agreed availability objective.

## Consequences
Positive:
- Small, understandable topology. Identical images move between providers.

Negative / Risks:
- One host fails as a unit, and 2 GB RAM for all processes is unverified (V-13).
- Lightsail has no EC2 instance profiles. S3 access then needs an IAM user with access keys in the secret source, rotation and prefix policies.
- CPU burst behavior differs between EC2 and Lightsail, so EC2 load results may not carry over.
- The full cost estimate (EBS, S3, transfer, monitoring, email, DNS, taxes) is still open.
