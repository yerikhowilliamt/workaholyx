# Deployment Track (DT): EC2 While Credits Last, Then Lightsail

**Estimate:** 35–50 focused hours: DT1 20–30, DT2 8–12, and about 1 hour per release after a later phase closes
**Depends on:** B0 closed (multi-arch images from B0.12, health and readiness endpoints from B0.11)
**Timing:** DT1 right after B0 and before B1; DT2 at the D-14 trigger; a release after each later phase closes
**Verification:** ARM image and memory on the real host, external alarm delivery, rollback rehearsal. No V-xx entry closes here; V-13 and V-14 evidence stays in BG and FV.

## 1. Task summary

ADR-0008 runs the always-on host on EC2 + EBS while the account credit lasts, then moves it to Lightsail when less than USD 20 of credit remains or on 2027-02-10, whichever is earlier. At this plan's pace FV comes after that window ([README §3](README.md)). This track deploys the backend early, so the EC2 period, with its IAM role, VPC and EBS learning path, happens while the credit lasts. The host then remains the project's environment until FV releases the product on it.

The environment is not a product release. Access is restricted, it holds test data only, and it sends no real email.

## 2. Scope

In scope:

- **Before any resource exists:** check the AWS account plan, remaining credit, eligible services and credit terms (System Design §7.2 notes that none of these were inspected); refresh the cost estimate for the resources below; get explicit approval (AGENTS.md gate 3).
- **DT1, the EC2 environment:**
  - EC2 t4g.small (ARM) with PostgreSQL data on EBS, in a VPC with security groups. The reverse proxy is the only entry point (ADR-0008).
  - The proxy exposes only the health endpoint publicly, for external monitoring. Every other route is limited to the operator, by IP allow-list or proxy authentication.
  - An IAM instance-profile role with prefix-scoped S3 policies for the prefixes the backend uses so far, on a private attachments bucket with versioning disabled (System Design §5.4.1, §8.2).
  - A deployment secret source, chosen and documented (System Design §8.2). No secret goes into an image or the repository.
  - Registry push of the immutable images built in CI, a single migration executor, graceful shutdown within the Docker stop timeout, and one rehearsed rollback to the previous image.
  - Outbound email goes to a capture sink on the host. The production provider is chosen in FV.
  - Time sync with chrony (System Design §4.8.1), and external monitoring of health and host availability, with alarm delivery tested.
  - Memory and CPU of the API, worker and PostgreSQL, at idle and under a short smoke load, recorded for BG and FV.
- **DT2, the Lightsail migration at the D-14 trigger:**
  - A 2 GB Lightsail instance running the same images. S3 access goes through a dedicated IAM user whose keys live in the secret source, with prefix policies and a rotation note (System Design §7.2).
  - Data moved by a documented dump and restore that follows System Design §5.3 by hand. The B5 recovery tooling does not exist yet, so this is a rehearsal, not V-14 evidence.
  - Monitoring moved to the new host. The EC2 instance, EBS volume, role and other EC2-only resources are removed after verification; each removal needs approval (AGENTS.md gate 6).
- **Releases:** after each later phase closes, deploy that release to the current host and note the result in the phase-close log. After B5, create the backups prefix, the deletion-journal bucket with Object Lock and the security-journal prefix, with their policies.

Out of scope: Next.js and every frontend phase, public product access, the production email provider, real user data, the product's domain and TLS (FV), and V-13 or V-14 evidence (BG and FV).

## 3. Affected areas

Deployment files only: a production Compose file, the reverse proxy configuration and the registry push in the CI workflow. No application behavior changes. The track depends on B0.12's images and B0.11's health endpoints.

## 4. Approach and decisions

- **Timing:** DT1 starts right after B0, so the EC2 period covers as much of the credit as possible. DT2 follows the D-14 trigger exactly.
- **Cost:** EC2 runs on the credit. From DT2 until the project ends, the Lightsail bundle costs about IDR 216,000 per month, which leaves about IDR 84,000 of the D-06 budget for S3, email, DNS and monitoring (System Design §7.2). Review actual consumption weekly; notifications are not a spending cap.
- **Registry and secret source:** chosen in DT1, each with its cost. Both are external resources (gate 3).

## 5. Risks and unknowns

- **Credit terms may differ from the design's assumption.** If the check before DT1 shows different terms, stop and decide the schedule with the user before creating any resource.
- **An incomplete backend exposed publicly.** Keep every route except health restricted until FV.
- **ARM and memory surprises,** such as native dependencies like Argon2 in B1. The track finds them on the real host months before FV.
- **Approval gates:** every cloud resource, registry and spend (gate 3), every command against the deployed environment (gate 5), and every removal of a resource (gate 6).

## 6. Implementation steps

1. Account, credit and cost check, then approval.
2. DT1: network, instance and EBS, IAM role and S3 policies, secret source, registry, Compose on the host, monitoring and alarms, first deploy, rollback rehearsal, measurements.
3. A release after each later phase closes.
4. DT2 at the trigger: Lightsail instance, IAM user, data move, verification, monitoring moved, EC2 resources removed.

## 7. Testing strategy

- Deploy checks: readiness passes on the host; a restricted route is refused from outside the allow-list; a failed deploy rolls back to the previous image.
- Alarm check: stop the service and confirm the alarm arrives.
- Migration check: after DT2 the same checks pass on Lightsail, and the host's S3 access is limited to its prefixes.

## 8. Definition of done

- DT1: the backend runs on EC2 (ARM) with restricted access, monitoring and a tested alarm; memory and CPU are recorded; one rollback is rehearsed; costs are recorded.
- DT2: the environment runs on Lightsail with least-privilege S3 access; EC2 resources are removed; the migration timing is recorded as a rehearsal.
- A context log is written in `docs/logs/tasks/` for each stage.
