# Deployment

**Status:** the EC2 environment of section 1 was provisioned on 2026-11-04 and its first release was deployed and verified on 2026-11-05. Section 2 is the cost estimate, approved by the project owner on 2026-10-19. Section 3 is the runbook that creates, deploys and verifies it. Neither the estimate nor the runbook approves creating any AWS resource, buying the domain, changing the account or running a command on the host: each of those is approved by name before it is done.

**Design baseline:** [System Design](system-design.md) §3, §6.1, §7 and §8.2; [ADR-0008](adrs/0008-single-host-docker-compose-ec2-then-lightsail.md).

## 1. Environment overview

The first deployed environment is a single AWS EC2 host. It runs the backend as built so far, while the account credit lasts. When the remaining credit falls below USD 20, or on 2027-02-10 if that comes first, the environment moves to Lightsail with the same images and a restore, and the EC2 resources are removed (System Design §7.2, ADR-0008).

### 1.1 What runs where

| Item | Choice |
| --- | --- |
| Region | `ap-southeast-1` (Singapore) |
| Instance | EC2 `t4g.small` (2 vCPU, 2 GiB, ARM), Amazon Linux 2023 arm64, CPU credits `standard` (no surplus-credit charges) |
| Storage | One encrypted gp3 root volume of 20 GiB holds the OS and the Docker volumes, PostgreSQL data included. An EBS volume can be enlarged later but not shrunk |
| Network | Dedicated VPC with one public subnet and an internet gateway, no NAT. Security group inbound: 80 and 443 only. One Elastic IP |
| Containers | Docker Compose: Caddy (reverse proxy, HTTPS), API, worker, a one-shot `migrate` service, PostgreSQL. No container except Caddy publishes a port to the internet |
| Images | Built and validated by CI, published to GitHub Container Registry (`ghcr.io/yerikhowilliamt/workaholyx-api`, `.../workaholyx-migrate`) for `linux/arm64`, tagged with the full commit SHA, never `latest` |
| Migrations | Run only by the `migrate` service before the API and worker are replaced: one migration executor (System Design §6.1) |
| Attachments | Private S3 bucket in the same region: Block Public Access on, bucket-owner-enforced ownership, SSE-S3, no versioning. The instance role gets `s3:ListBucket` and `s3:ListBucketVersions` on the bucket, and `s3:PutObject`, `s3:GetObject` and `s3:DeleteObject` on the prefixes `uploads/cards/*` and `attachments/cards/*` only |
| Operations bucket | Private S3 bucket in the same region (Block Public Access on, bucket-owner-enforced ownership, SSE-S3) with versioning and Object Lock, which hold the deletion journal (`deletion-journal/`, locked in governance mode for 30 days), the security journal (`security-journal/`) and the database backups (`backups/`). The instance role can only write to these prefixes, and read the deletion journal's entries one by one: it cannot list the bucket or delete anything in it |
| Backups | `workaholyx-backup.timer` runs `backup.sh` every eight hours on the host: a `pg_dump` of the database, uploaded to `backups/`. Lifecycle rules remove a backup after seven days |
| Secrets | SSM Parameter Store `SecureString` under `/workaholyx/ec2/` (database password, registry read token, emailed-token keys; the bucket names and the site address are plain `String` parameters), rendered on the host into a root-only (`0600`) env file. No secret in the repository |
| Instance metadata | IMDSv2 required, hop limit 2, so the API and the worker use the instance role instead of static keys. A firewall rule that `bootstrap-host.sh` installs drops Caddy's traffic to the metadata address, and `compose.yml` drops Caddy's `NET_RAW` capability, so it cannot send from another address: together they keep Caddy without AWS access |

### 1.2 Access

| Who | What they can reach | How |
| --- | --- | --- |
| Anyone | `GET /health/live` (and `HEAD`) over HTTPS. Every other path, `/health/ready` included, gets 404 from Caddy. HTTP on port 80 only redirects to HTTPS and serves the certificate challenge | A subdomain of a newly registered `.com` domain (registrar Porkbun, DNS hosted at the registrar), `A` record to the Elastic IP; Caddy obtains and renews the certificate |
| Operator | The API on `127.0.0.1:3000` of the host, PostgreSQL through `docker compose exec`, logs | AWS Systems Manager Session Manager. No inbound port 22, no key pair |

### 1.3 Monitoring

| Signal | Mechanism |
| --- | --- |
| Spend | AWS Budgets alert on actual and forecast spend, plus a monthly credit check recorded with each release. A budget alert notifies; it does not cap spending. Once the credit is used up, the alert threshold is IDR 500,000 per month (about USD 27.78 at the planning rate). That is an alert threshold only: the monthly budget after credits stays IDR 300,000 (System Design D-06), which the move to Lightsail keeps |
| Host health | CloudWatch alarm on the EC2 status checks, with the recover action, notifying by SNS email |
| External availability | UptimeRobot Free: an HTTP(S) keyword monitor on `https://<host>/health/live` every 5 minutes, alerting by email. It runs outside AWS, so it can report the host down when AWS-side alarms cannot (System Design §7.4) |
| Logs | Kept on the host in Docker's `json-file` driver with rotation. No CloudWatch Logs |

### 1.4 Environment rules

- Test data only: the database holds the migrations and nothing a person entered.
- No email provider and no Mailpit: the worker sends no email, and email jobs stay pending.
- No Google OAuth client: the three Google sign-in and linking routes answer 404.
- From the B2 release on, the API has accounts, sessions (a cookie) and in-memory rate limits. They are reachable only on `127.0.0.1:3000` of the host: Caddy passes only `GET` and `HEAD /health/live`.
- Every AWS resource is tagged `project=workaholyx` and `environment=ec2`.
- Every resource created, every spend and every command run against the environment needs the project owner's approval first. Approving this estimate does not approve them.
- Not part of this environment yet: the frontend, Redis, a restore on the host, an alert on a missing or old backup, an email provider, a Google client, CloudWatch Logs.

## 2. Cost estimate

**Result.** The chosen configuration costs **USD 21.081 per month before tax** (about IDR 379,459), all of it AWS charges that the account credit can cover. On top of that come VAT of about 11 % (USD 2.32 per month, §2.5) and the domain, USD 11.08 per year (§2.3), which credit does not cover.

### 2.1 Basis

- Prices are public on-demand list prices for `ap-southeast-1`, in USD, **excluding tax**, looked up on **2026-10-11**, two AWS Billing guide pages on 2026-10-13 and the domain price on 2026-10-19 (sources in §2.7).
- A month is 730 hours. The planning exchange rate is IDR 18,000 per USD, the same rounded rate System Design §7.2 uses; it is a planning assumption, not a market rate.
- Usage is the DT1 environment of section 1 with test data and no users. Later phases add usage (attachments, backups, email); §2.6 says which.
- A free allowance is counted only when an AWS price list or pricing page states it. An allowance that applies only to some accounts is listed in §2.5 and **not** counted.
- The account's credit balance, plan terms and the month-by-month credit projection depend on the account, so they are not recorded in this repository.

### 2.2 Monthly components (System Design §7.2)

| # | Component | DT1 usage assumption | Unit price | USD / month |
| --- | --- | --- | --- | ---: |
| 1 | EC2 `t4g.small` Linux | 730 h | USD 0.0212 / h | 15.476 |
| 2 | Public IPv4 (the Elastic IP, in use) | 1 address, 730 h | USD 0.005 / h | 3.650 |
| 3 | EBS gp3 root volume | 20 GiB (30 GiB adds USD 0.960, §2.4); baseline 3,000 IOPS and 125 MiB/s are included in the GB price, nothing extra provisioned | USD 0.096 / GB-month | 1.920 |
| 4 | EBS snapshots | None: backups are database dumps in S3 (row 7) | USD 0.05 / GB-month | 0 |
| 5 | Surplus burstable CPU | Credits set to `standard`: the instance is throttled to baseline instead of buying surplus credits | (USD 0.04 / vCPU-h in `unlimited`) | 0 |
| 6 | S3 attachment and retained-file storage | Test files only, and none while no account on this environment can verify its email (no SMTP, no Google sign-in); 1 GB of files would cost USD 0.025. Removed files and abandoned upload objects are deleted by the worker's cleanup jobs | USD 0.025 / GB-month | 0 |
| 7 | S3 backup, journal and Object Lock storage | A dump of the test data is well under 1 MB, three a day, removed by lifecycle after seven days plus the days a noncurrent version stays: at most about 30 dumps, and a few journal entries of a few hundred bytes. Under USD 0.001 a month, shown as 0; the requests (about 90 puts a month) are priced as row 8 | USD 0.025 / GB-month | 0 |
| 8 | S3 requests | Readiness healthcheck every 30 s calls `HeadBucket` (assumed interval; set by the Compose healthcheck): 87,600 per month, priced as "GET and all other requests" | USD 0.004 / 10,000 | 0.035 |
| 9 | S3 transfer to EC2 | Same region | Not charged | 0 |
| 10 | Data transfer out to the internet | Health-check responses and operator traffic, well under 1 GB; image pulls and OS updates are inbound | First 100 GB / month free (global), then USD 0.12 / GB | 0 |
| 11 | Parameter Store | Standard parameters, standard throughput | No additional charge | 0 |
| 12 | KMS for `SecureString` | AWS managed key `aws/ssm`; a few decrypts per deploy | AWS managed key free; first 20,000 requests / month free | 0 |
| 13 | CloudWatch alarms | EC2 status-check alarm (plus one alarm on the Route 53 health check if chosen) | First 10 standard alarms free, then USD 0.10 / alarm-month | 0 |
| 14 | SNS email | A few notifications per month | First 1,000 email notifications / month free | 0 |
| 15 | Log retention | Logs stay on the host (`json-file` with rotation, inside the root volume); no CloudWatch Logs | n/a | 0 |
| 16 | AWS Budgets | Cost budgets with alerts, no budget actions | Budgets without actions: no charge | 0 |
| 17 | Image storage | GHCR: container image storage and bandwidth are currently free (GitHub states it gives at least one month's notice before changing this). The host keeps pulled images on the root volume (row 3) | Free | 0 |
| 18 | Email | No email provider in DT1 | n/a | 0 |
| 19 | DNS hosting | The registrar's DNS, included with the domain (alternative: a Route 53 public hosted zone, §2.4) | Registrar DNS: included; Route 53: USD 0.50 / zone-month | 0 |
| 20 | External HTTPS check | UptimeRobot Free (alternative: a Route 53 health check of the instance's Elastic IP with the HTTPS option, §2.4; without that option the check would pass on the port-80 redirect and prove nothing about HTTPS) | UptimeRobot Free: no charge; Route 53: basic check of an AWS endpoint free for the first 50 (Always Free), HTTPS option USD 1.00 per month | 0 |
| 21 | VPC, subnet, internet gateway, route table, security group, IAM role, Session Manager | | No charge | 0 |
| | **Total for the chosen configuration (option B, 20 GiB), before tax** | | | **21.081** |

### 2.3 One-time and yearly costs

| Item | Cost | Notes |
| --- | --- | --- |
| Domain registration, `.com` at Porkbun (first year) | USD 11.08 (about IDR 199,440) | Includes the registry and ICANN fees; WHOIS privacy and DNS included. AWS promotional credit does not cover domain registration anywhere, so it is paid out of pocket. Whether tax is added at checkout is not shown on the price page |
| Domain renewal | USD 11.08 per year | Same price page. Falls after the EC2 period; listed so the post-credit budget includes it |
| TLS certificate | 0 | Issued by Caddy through ACME |

### 2.4 Choices that change the monthly total

The four combinations of external check and DNS hosting, with the 20 GiB root volume. **Chosen on 2026-10-19: option B** (UptimeRobot Free, Porkbun DNS) with 20 GiB:

| Option | External check | DNS zone | USD / month | IDR / month (at 18,000) |
| --- | --- | --- | ---: | ---: |
| A | Route 53 health check, HTTPS | Route 53 | 22.581 | 406,459 |
| **B (chosen)** | Free external monitor | Registrar DNS | 21.081 | 379,459 |
| C | Route 53 health check, HTTPS | Registrar DNS | 22.081 | 397,459 |
| D | Free external monitor | Route 53 | 21.581 | 388,459 |

- A 30 GiB root volume adds USD 0.960 per month to every option.
- Free external monitors checked on 2026-10-11: UptimeRobot Free (50 monitors, 5-minute interval, HTTP(S) and keyword checks, described as "for hobby and non-profit projects"); Better Stack Free (10 monitors, e-mail alerts, "for personal projects"; interval not stated for the free plan). Either sits outside AWS, so it still reports the host down when AWS-side alarms cannot (System Design §7.4).
- Every option is above the IDR 300,000 monthly target after credits, as System Design §7.2 already found for EC2 alone; that is why EC2 runs only while the credit lasts.

### 2.5 Tax and allowances

**Tax.** Accounts located in Indonesia are billed by PT Amazon Web Services Indonesia, which charges VAT (PPN) at 12 % on a tax base of 11/12 of the price, an effective **11 %** on top of the prices above. AWS promotional credit is not applied against taxes. Whether VAT is charged on the amount before or after credits is not stated in the public terms, so this estimate assumes the worst case: 11 % of the gross monthly total is paid out of pocket every month, USD 2.32 for option B (USD 2.32–2.48 across options B to A). The domain's tax follows the registrar's own terms.

**Allowances counted:** data transfer out 100 GB per month, CloudWatch 10 alarms, SNS 1,000 email notifications, KMS 20,000 requests, Parameter Store standard tier, Budgets without actions, Route 53 basic health checks of AWS endpoints (first 50). Each is stated in the AWS price list (§2.7); the Billing guide lists the data transfer, KMS, Budgets, CloudWatch, SNS and Route 53 health-check allowances as Always Free, which applies on both account plans. The Route 53 pricing page itself lists USD 0.50 per basic check without mentioning the allowance; if that price applied, options A and C would rise by USD 0.50.

**Allowances not counted:**

| Allowance | Why it is not counted | Effect if it applies |
| --- | --- | --- |
| EC2 T4g free trial: `t4g.small` free for up to 750 hours per month until 2026-12-31, Singapore included, "in addition to the existing AWS Free Tier" (EC2 FAQ) | Whether it applies to a given account shows only on the bill, and accounts on AWS's Free account plan are "not eligible for other promotional credits and discounts" | Row 1 is USD 0 until 2026-12-31. Covers only the instance hours, not EBS or IPv4 |
| Free Tier credits (USD 100 at sign-up, up to USD 100 more through activities) | Account-specific; tracked outside this repository | Covers eligible charges, not tax or domain registration |

### 2.6 Costs that start in later phases

These are zero in DT1 and are re-estimated when their phase deploys: attachment storage and requests (attachments phase; deployed with test files only, so storage stays at a fraction of a cent, §2.2 row 6, and each upload, finalization and download adds a few S3 requests, priced as row 8), backup storage and the journals (retention and backup phase; deployed with test data only, §2.2 row 7, so they stay at a fraction of a cent too, and real data makes the dump grow), the email provider (identity phase), and Redis (realtime phase, on the same host). With test data only, attachment and backup storage stay at cents per month.

The Lightsail target after the EC2 period is USD 12 per month for the Small-2GB Linux bundle with public IPv4 (2 vCPU, 2 GB, 60 GB disk, 3 TB transfer); S3, backups, email and DNS remain separate (System Design §7.2). Lightsail's documentation does not state the processor architecture of its bundles. Third-party measurements report only Intel Xeon models (x86_64), most recently in February 2026, so the images for Lightsail are assumed to need `linux/amd64`. This is to be confirmed with `uname -m` on the first Lightsail instance; CI already builds and tests both architectures.

### 2.7 Sources (looked up 2026-10-11; the Billing guide pages on 2026-10-13; the domain and EBS resizing on 2026-10-19)

| Item | Source | Publication date shown |
| --- | --- | --- |
| EC2 `t4g.small` USD 0.0212 / h | [AWS EC2 regional price feed, Singapore Linux](https://b0.p.awsstatic.com/pricing/2.0/meteredUnitMaps/ec2/USD/current/ec2-ondemand-without-sec-sel/Asia%20Pacific%20%28Singapore%29/Linux/index.json) | 2026-10-09 |
| gp3 USD 0.096 / GB-month, snapshots USD 0.05 / GB-month | [AWS EBS price feed](https://b0.p.awsstatic.com/pricing/2.0/meteredUnitMaps/ec2/USD/current/ebs.json) | 2026-10-09 |
| EBS volume can grow, not shrink | [EBS User Guide: Elastic Volumes](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-modify-volume.html), looked up 2026-10-19 | undated |
| Public IPv4 USD 0.005 / h (in use and idle) | [Price list: Amazon VPC, ap-southeast-1](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonVPC/current/ap-southeast-1/index.json); [VPC pricing](https://aws.amazon.com/vpc/pricing/) | 2026-09-17 |
| S3 storage and requests | [Price list: Amazon S3, ap-southeast-1](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/ap-southeast-1/index.json); same-region transfer: [S3 pricing](https://aws.amazon.com/s3/pricing/) | 2026-09-28 |
| Data transfer out, 100 GB free | [Price list: AWS Data Transfer, ap-southeast-1](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSDataTransfer/current/ap-southeast-1/index.json) | 2026-09-16 |
| Parameter Store | [Systems Manager pricing](https://aws.amazon.com/systems-manager/pricing/); [price list](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSSystemsManager/current/ap-southeast-1/index.json) | 2026-10-08 |
| KMS | [Price list: AWS KMS, ap-southeast-1](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/awskms/current/ap-southeast-1/index.json) | 2026-09-11 |
| CloudWatch alarms | [Price list: CloudWatch, ap-southeast-1](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonCloudWatch/current/ap-southeast-1/index.json) | 2026-10-07 |
| SNS email | [Price list: SNS, ap-southeast-1](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonSNS/current/ap-southeast-1/index.json) | 2026-09-15 |
| Route 53 hosted zone and health checks | [Route 53 pricing](https://aws.amazon.com/route53/pricing/); [price list](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonRoute53/current/aws-other/index.json) | page undated; list 2026-09-11 |
| AWS Budgets | [Price list: AWS Budgets](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSBudgets/current/aws-other/index.json) | 2026-09-11 |
| Burstable `standard` mode | [EC2 User Guide: standard mode](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/burstable-performance-instances-standard-mode.html); `unlimited` surplus price: [T4g page](https://aws.amazon.com/ec2/instance-types/t4/) | undated |
| T4g free trial | [EC2 FAQ](https://aws.amazon.com/ec2/faqs/); [T4g page](https://aws.amazon.com/ec2/instance-types/t4/) | undated |
| Free account plan, credits, Always Free | [AWS Billing User Guide: choosing a plan](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html); [tracking Free Tier usage](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/tracking-free-tier-usage.html); [earning additional credits](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans-activities.html); [EC2 Free Tier usage](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-free-tier-usage.html); [Promotional credit terms](https://aws.amazon.com/awscredits/) | undated |
| GHCR storage and transfer | [GitHub Docs: GitHub Packages billing](https://docs.github.com/en/billing/concepts/product-billing/github-packages) | undated |
| Indonesia VAT | [AWS Tax Help: Indonesia](https://aws.amazon.com/tax-help/indonesia/) (last updated August 2025); [APAC VAT rates](https://aws.amazon.com/tax-help/apac-vat-rates/) (12 %, tax base 11/12 since 2025-01-01) | August 2025 |
| Lightsail bundles | [Lightsail bundles](https://docs.aws.amazon.com/lightsail/latest/userguide/amazon-lightsail-bundles.html); [Lightsail instance FAQ](https://docs.aws.amazon.com/lightsail/latest/userguide/amazon-lightsail-faq-instances.html) (no architecture stated); third-party: [VPSBenchmarks, Lightsail CPUs](https://www.vpsbenchmarks.com/hosters/amazon_lightsail/cpus) | undated |
| External monitors | [UptimeRobot pricing](https://uptimerobot.com/pricing/); [Better Stack pricing](https://betterstack.com/pricing) | undated |
| Domain `.com` at Porkbun, USD 11.08 registration and renewal | [Porkbun domain pricing](https://porkbun.com/products/domains), looked up 2026-10-19 | undated |

## 3. Runbook

The operator runs every step: in the AWS Console, on the Porkbun, GitHub and UptimeRobot pages, on their own machine, and on the host through Session Manager. Each step is marked:

- **[read-only]** opens a page or runs a command that changes nothing.
- **[state-changing]** creates, changes or deletes something, or spends money. Each one needs the project owner's approval of that resource or command by name before it is done.

Click only the controls a step names. A console link can change the account at once: an "Upgrade" link once moved this account to the paid plan with no confirmation step.

Conventions:

- Region `ap-southeast-1` for every regional resource. Check the region selector before each step.
- Tags `project=workaholyx` and `environment=ec2` on every resource that takes tags (§1.4). Names start with `workaholyx-ec2-`.
- `<account-id>`, `<instance-id>`, `<domain>`, `<site address>`, `<bucket>` and `<sha>` are placeholders. `<sha>` is always the full 40-character commit SHA.
- A secret value goes only into its Parameter Store value field. Never paste one into a document, ticket, chat or log, and never paste the output of `docker inspect` without `--format` or of `docker compose config` without `--quiet`: both print the database password.

### 3.1 Provision the resources

Do the steps in this order. Record each resource ID and setting as it is created.

1. **[read-only] Credit.** Billing and Cost Management, Credits: note the remaining credit and its expiry with the release notes, never in this repository.
2. **[state-changing] Domain.** Porkbun: register `<domain>` (`.com`, one year, §2.3), WHOIS privacy on, DNS at Porkbun. Auto-renew is the project owner's choice.
3. **[state-changing] VPC.** VPC console, Your VPCs, Create VPC:
   - Resources to create: VPC only. Name `workaholyx-ec2-vpc`.
   - IPv4 CIDR `10.0.0.0/16`. It must not overlap `10.250.0.0/24`, the `edge` network of `deploy/compose.yml`.
   - No IPv6 CIDR block. Tenancy: Default. VPC encryption control: None (Monitor and Enforce mode are charged and not part of this environment). DNS resolution: enabled (the default).
   - Creating the VPC also creates its main route table, its network ACL and its default security group, untagged. Add the two tags to each of them (Tags, Manage tags); they need no `Name`.
4. **[state-changing] Subnet.** Subnets, Create subnet: VPC `workaholyx-ec2-vpc`, name `workaholyx-ec2-public-a`, Availability Zone `ap-southeast-1a`, IPv4 CIDR `10.0.1.0/24`. In its subnet settings, "Auto-assign public IPv4 address" stays off: the Elastic IP is the host's only public address.
5. **[state-changing] Internet gateway.** Internet gateways, Create: name `workaholyx-ec2-igw`. Then Attach to VPC: `workaholyx-ec2-vpc`.
6. **[state-changing] Route table.** Route tables, Create: name `workaholyx-ec2-public`, VPC `workaholyx-ec2-vpc`. Routes: add `0.0.0.0/0` to the internet gateway `workaholyx-ec2-igw`. Subnet associations: `workaholyx-ec2-public-a`. No NAT gateway.
7. **[state-changing] Security group.** Security groups, Create: name `workaholyx-ec2-web`, description `HTTP and HTTPS from anywhere`, VPC `workaholyx-ec2-vpc`.
   - Inbound: HTTP, TCP 80, `0.0.0.0/0`; HTTPS, TCP 443, `0.0.0.0/0`. No other inbound rule: no 22, 3000, 5432 or 9000.
   - Outbound: the default rule, all traffic to `0.0.0.0/0` (image pulls, Parameter Store, S3, Session Manager, certificate issuance, package installs).
8. **[state-changing] Buckets.** Two buckets. First the attachments bucket, S3, Create bucket:
   - General purpose, bucket namespace Global (the default; the policy and `deploy.sh` expect a global bucket name), region `ap-southeast-1`, name `<bucket>`, for example `workaholyx-ec2-attachments-<account-id>`.
   - Object Ownership: ACLs disabled (Bucket owner enforced). Block all public access: on, all four settings.
   - Bucket Versioning: Disable. Default encryption: SSE-S3.
   - No bucket policy, no lifecycle rule, no Object Lock.

   Then the operations bucket (`<operations-bucket>`, for example `workaholyx-ec2-operations-<account-id>`), S3, Create bucket:

   - General purpose, bucket namespace Global, region `ap-southeast-1`. Object Ownership: ACLs disabled (Bucket owner enforced). Block all public access: on, all four settings. Default encryption: SSE-S3.
   - Bucket Versioning: Enable. Object Lock: Enable, at creation, with no default retention: each deletion journal entry carries its own governance retention of 30 days, and the security journal and the backups are written without a lock, so a lifecycle rule can remove them. No bucket policy.
   - Then, in the bucket's Management tab, four lifecycle rules, two per prefix, because the console refuses "Expire current versions of objects" and "Delete expired object delete markers" in one rule. They are the only way an object leaves this bucket:
     - `backups`: prefix `backups/`; expire current versions 7 days after creation; permanently delete noncurrent versions 1 day after they become noncurrent; delete incomplete multipart uploads after 1 day.
     - `backups-markers`: prefix `backups/`; delete expired object delete markers, and no other action.
     - `security-journal`: prefix `security-journal/`; expire current versions 30 days after creation; permanently delete noncurrent versions 1 day after they become noncurrent.
     - `security-journal-markers`: prefix `security-journal/`; delete expired object delete markers, and no other action.
   - No rule for `deletion-journal/`: an entry cannot be deleted before its lock ends and stays after it, because a missing entry would stop a restore (§3.10, exit 2).
   - S3 rounds a lifecycle expiration up to the next midnight UTC and runs it within a day, so a backup can stay about nine days; the deletion journal's 30 days stay longer than any backup (System Design §5.4.2).
9. **[state-changing] Instance role.** IAM, Roles, Create role:
   - Trusted entity type: AWS service, use case EC2. The console writes the trust policy below and creates an instance profile with the role's name.
   - Permissions: the AWS managed policy `AmazonSSMManagedInstanceCore`, and no other managed policy. Name `workaholyx-ec2-host`.
   - Then on the role: Add permissions, Create inline policy, JSON. Paste the policy below with `<account-id>`, `<bucket>` and `<operations-bucket>` filled in, and name it `workaholyx-ec2-host`.

   Trust policy:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Principal": { "Service": "ec2.amazonaws.com" },
         "Action": "sts:AssumeRole"
       }
     ]
   }
   ```

   Inline policy:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Sid": "ReadDeployParameters",
         "Effect": "Allow",
         "Action": ["ssm:GetParameter", "ssm:GetParameters"],
         "Resource": "arn:aws:ssm:ap-southeast-1:<account-id>:parameter/workaholyx/ec2/*"
       },
       {
         "Sid": "DecryptParametersThroughSsm",
         "Effect": "Allow",
         "Action": "kms:Decrypt",
         "Resource": "arn:aws:kms:ap-southeast-1:<account-id>:key/*",
         "Condition": {
           "StringEquals": { "kms:ViaService": "ssm.ap-southeast-1.amazonaws.com" }
         }
       },
       {
         "Sid": "CheckAttachmentsBucket",
         "Effect": "Allow",
         "Action": ["s3:ListBucket", "s3:ListBucketVersions"],
         "Resource": "arn:aws:s3:::<bucket>"
       },
       {
         "Sid": "ReadWriteAttachmentObjects",
         "Effect": "Allow",
         "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
         "Resource": [
           "arn:aws:s3:::<bucket>/uploads/cards/*",
           "arn:aws:s3:::<bucket>/attachments/cards/*"
         ]
       },
       {
         "Sid": "WriteJournals",
         "Effect": "Allow",
         "Action": "s3:PutObject",
         "Resource": [
           "arn:aws:s3:::<operations-bucket>/deletion-journal/*",
           "arn:aws:s3:::<operations-bucket>/security-journal/*"
         ]
       },
       {
         "Sid": "WriteBackupsOnce",
         "Effect": "Allow",
         "Action": "s3:PutObject",
         "Resource": "arn:aws:s3:::<operations-bucket>/backups/*",
         "Condition": { "StringEquals": { "s3:if-none-match": "*" } }
       },
       {
         "Sid": "LockDeletionJournalEntries",
         "Effect": "Allow",
         "Action": "s3:PutObjectRetention",
         "Resource": "arn:aws:s3:::<operations-bucket>/deletion-journal/*",
         "Condition": {
           "StringEquals": { "s3:object-lock-mode": "GOVERNANCE" },
           "NumericLessThanEquals": { "s3:object-lock-remaining-retention-days": "31" }
         }
       },
       {
         "Sid": "ReadDeletionJournalEntries",
         "Effect": "Allow",
         "Action": "s3:GetObject",
         "Resource": "arn:aws:s3:::<operations-bucket>/deletion-journal/*"
       },
       {
         "Sid": "DenyComplianceLocks",
         "Effect": "Deny",
         "Action": ["s3:PutObject", "s3:PutObjectRetention"],
         "Resource": "arn:aws:s3:::<operations-bucket>/*",
         "Condition": { "StringEquals": { "s3:object-lock-mode": "COMPLIANCE" } }
       },
       {
         "Sid": "DenyLongLocks",
         "Effect": "Deny",
         "Action": ["s3:PutObject", "s3:PutObjectRetention"],
         "Resource": "arn:aws:s3:::<operations-bucket>/*",
         "Condition": { "NumericGreaterThan": { "s3:object-lock-remaining-retention-days": "31" } }
       }
     ]
   }
   ```

   - `AmazonSSMManagedInstanceCore` already allows `ssm:GetParameter` and `ssm:GetParameters` on every parameter in the account. The scoped statement records the intent; the real limit is that the account holds no parameter outside `/workaholyx/ec2/`, so check the Parameter Store list before adding one.
   - The key policy of the AWS managed key `aws/ssm` already lets the account's principals decrypt through Parameter Store. The statement keeps that grant explicit and limited to Parameter Store.
   - `s3:ListBucket` is what the readiness check's `HeadBucket` needs. It also makes S3 answer 404, not 403, for a key that does not exist. `s3:ListBucketVersions` is what the purge of a card needs after it deletes the card's objects: it lists the prefix's versions and delete markers again, and a purge whose listing is refused never finishes (System Design §5.4.2 step 4). It lists object names only and no content.
   - The last six statements are the operations bucket, and they are the whole of what the host may do there (System Design §5.4.1): the journals and the backups are write-only, because a role that could delete or overwrite them would defeat them.
     - `s3:PutObject` writes a deletion journal entry (before and after a purge), a security journal entry (after each command that ends or changes access) and a backup (`backup.sh`). A second put to the key of a deletion journal entry makes a newer version, and the first version stays with its lock. The restore tool reads the newest version, so the intent check of §3.10 step 7 compares only the card ID with the pre-restore copy. A security journal key holds a UUIDv7 that is never logged and the role cannot list the bucket, so no container can name an existing one.
     - A backup key is `<startedAt>--<finishedAt>.dump`, and a root session on the host knows every key (the unit's journal prints it). `WriteBackupsOnce` therefore allows a put under `backups/` only when it names `If-None-Match: *` (`backup.sh` does), which makes S3 refuse a write to a key that exists. Without it a second put to a backup's key would turn the real backup into a noncurrent version, which the lifecycle rule of step 8 deletes a day later. Whether the condition key `s3:if-none-match` is evaluated this way is checked in the simulator at the release (§3.8 step 4) and by the first backup (§3.9).
     - `DenyComplianceLocks` and `DenyLongLocks` keep the role from writing a lock that nobody in the account could remove: compliance mode, or more than 31 days, on any key of the bucket. The code asks for governance mode and 30 days (the 31 allows for the rounding of the remaining days), so these two only matter to someone who uses the role outside the code. A Deny wins over every Allow of the same role. The recovery role (§3.10) is another role, so its own policy carries a copy of both Deny statements and the same lock conditions.
     - `s3:PutObjectRetention` is for the deletion journal's governance lock: a put that names a retention date, and only in governance mode with at most 31 days left (the condition of `LockDeletionJournalEntries`). Whether S3 needs it besides `s3:PutObject` for that put is not stated in the AWS pages read for this runbook: the operator confirms it at the release by the first purge (the deletion journal intent entry exists) or by the IAM policy simulator. If it is needed and missing, every purge stops at its second step and retries until it is `DEAD`. It cannot shorten or remove a lock: that needs `s3:BypassGovernanceRetention`, which no statement grants.
     - `s3:GetObject` on `deletion-journal/*` is only for the daily check (`CHECK_DELETION_JOURNAL`): the worker reads an entry's head, and S3 answers 403, not 404, for a missing key because the role cannot list the bucket, which the code reads as missing. The role has no `s3:ListBucket` and no `s3:ListBucketVersions` on this bucket, and no delete on any prefix of it.
   - The restore tool needs more than this role has: list, read and versions of both journals, a put of a deletion journal completion entry, and list and delete on the attachments bucket's two prefixes (§3.10). Those permissions belong to a recovery role that does not exist yet and are never added to this one.
   - The second statement is what the attachment routes need: `s3:PutObject` for the upload attempt and the copy to the final key, `s3:GetObject` for the download and as the source of that copy (and for `HeadObject`), `s3:DeleteObject` for the temporary object after a finalization. On `attachments/cards/*` it is also the application role's delete access of System Design §5.4.1: the purge of a card (§5.4.2 step 4) and the clean-up of removed files (§5.4.3) use it, and so does the restore tool's clean-up of orphaned objects (§5.4.4 step 5) with the recovery role. Because the API and the worker share the role (step 12), it lets either of them delete any object under that prefix, active or retained. It names the two key prefixes of the application and nothing else in the bucket. Readiness does not prove it: without it every upload and download answers `STORAGE_UNAVAILABLE` while `/health/ready` stays `ready`. A role created before the attachments release gets the statement added (§3.8 step 3).
   - The API and the worker use this role through the metadata address (hop limit 2, step 12). Caddy, the only container that takes requests from the internet, needs no AWS access: the firewall rule that `bootstrap-host.sh` installs (§3.2 step 3) drops traffic from Caddy's address to the metadata address, and `compose.yml` drops Caddy's `NET_RAW` capability, without which no process in its container can send from another address. The rule alone is not enough: with raw sockets a process in Caddy's container passes it from any free address of the `edge` network. §3.7 checks both. Any other container started on the host could use the role, so start none outside `compose.yml`. That the API and the worker share the role is accepted only while the role holds these permissions: the conditions above, and not the container, limit what either can write. One effect of it is not limited by those conditions: a compromised API or worker can put a deletion journal intent for a live card, whose ID it can learn from the attachments bucket's listing, and the next restore would purge that card. The intent check of §3.10 step 7 stops a restore on such an intent.
10. **[state-changing] Registry token.** GitHub, Settings, Developer settings, Personal access tokens, Tokens (classic), Generate new token (classic): note `workaholyx-ec2 image pull`, expiration Custom `2027-03-31`, scope `read:packages` only. GitHub Packages accepts only classic tokens. It is shown once: paste it straight into the parameter of step 11 and keep no other copy.
11. **[state-changing] Parameters.** Systems Manager, Parameter Store, Create parameter, one per row. Tier Standard. For a SecureString: KMS key source "My current account", key `alias/aws/ssm`.

    | Name | Type | Value |
    | --- | --- | --- |
    | `/workaholyx/ec2/database-password` | SecureString | The output of `openssl rand -hex 32` on the operator's machine: 64 letters and digits. `deploy.sh` refuses anything but letters and digits (at least 32), because the password goes into `DATABASE_URL` unencoded. Change it only with §3.6 |
    | `/workaholyx/ec2/ghcr-token` | SecureString | The token of step 10 |
    | `/workaholyx/ec2/site-address` | String | The public host name, lowercase, for example `api.<domain>` |
    | `/workaholyx/ec2/attachments-bucket` | String | `<bucket>` from step 8 |
    | `/workaholyx/ec2/operations-bucket` | String | `<operations-bucket>` from step 8. `deploy.sh` refuses anything that is not an S3 bucket name |
    | `/workaholyx/ec2/emailed-token-keys` | SecureString | The output of the command below on the operator's machine: `1:` and 32 random bytes as unpadded base64url, 45 characters. `deploy.sh` refuses any other form without printing it: comma-separated `<version>:<key>`, a version 1 to 32767 with no sign or leading zero and never repeated, a key of 32 to 64 bytes as unpadded base64url, no spaces. `openssl rand -base64 32` alone gives padded standard base64 and is refused. Change it only with §3.6 |

    ```sh
    printf '1:%s\n' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
    ```

12. **[state-changing] Instance.** EC2, Instances, Launch instances:
    - Name `workaholyx-ec2-host`. Tags on Instances, Volumes and Network interfaces.
    - AMI: Amazon Linux 2023 AMI, architecture 64-bit (Arm). Instance type `t4g.small`.
    - Key pair: Proceed without a key pair.
    - Network settings: VPC `workaholyx-ec2-vpc`, subnet `workaholyx-ec2-public-a`, Auto-assign public IP: Disable. Firewall: select the existing security group `workaholyx-ec2-web`.
    - Storage: one volume, 20 GiB, gp3, 3000 IOPS and 125 MiB/s (the baseline included in the price). Encrypted: Yes, KMS key `aws/ebs`. Delete on termination: Yes.
    - Advanced details: IAM instance profile `workaholyx-ec2-host`. Credit specification: Standard. Metadata accessible: Enabled. Metadata version: V2 only (token required). Metadata response hop limit: 2, so the API and worker containers reach the role's credentials. Allow tags in metadata: Disable. User data: empty.
13. **[state-changing] Elastic IP.** EC2, Elastic IPs, Allocate: Amazon's pool of IPv4 addresses, network border group `ap-southeast-1`. Then Associate with the instance `workaholyx-ec2-host`. The address costs the same whether or not it is associated (§2.2 row 2).
14. **[state-changing] DNS record.** Porkbun, `<domain>`, DNS: type `A`, host the first label of `<site address>` (for example `api`), answer the Elastic IP, TTL 600. Then **[read-only]** on the operator's machine, repeat until it prints only the Elastic IP: `dig +short <site address>`. `deploy.sh` makes the same check before Caddy requests its certificate.
15. **[state-changing] Alert topic.** SNS, Topics, Create topic: Standard, name `workaholyx-ec2-alerts`. Create subscription: protocol Email, endpoint the operator's address. Open the confirmation email and confirm; the subscription shows Confirmed.
16. **[state-changing] Status-check alarm.** CloudWatch, Alarms, Create alarm, metric EC2, Per-Instance Metrics, `<instance-id>`, `StatusCheckFailed_System`:
    - Statistic Maximum, period 1 minute, Greater/Equal `1`, 2 out of 2 datapoints, missing data treated as missing.
    - In alarm: notify `workaholyx-ec2-alerts`, and the EC2 action "Recover this instance".
    - Name `workaholyx-ec2-system-status`.
17. **[state-changing] Budget.** Billing and Cost Management, Budgets, Create budget, Customize (advanced), Cost budget:
    - Name `workaholyx-ec2-monthly`. Period Monthly, recurring, budgeting method Fixed. Amount USD 27.78 (IDR 500,000 at the planning rate, §1.3). Scope: all AWS services.
    - Scope options: Filter specific AWS cost dimensions, Dimension Charge type, Exclude Credit and Refund, so the budget counts cost before credit. While credit lasts, a budget after credit stays near zero and never alerts. Advanced options: aggregate by unblended costs.
    - Alerts: actual cost above 100 % and forecasted cost above 100 %, both by email to the operator. No budget action: an alert notifies, it does not stop spending.

Then run the checks of §3.7 "After provisioning".

### 3.2 Prepare the host

1. **[read-only]** Open a session: Systems Manager, Session Manager, Start session, `workaholyx-ec2-host`. If the instance is not listed, its role or its outbound route is wrong; never open port 22 instead. Run `sudo -i`: every host command in this runbook runs as root.
2. **[state-changing]** Copy and extract the deploy files of the first release (§3.3, up to the extraction).
3. **[state-changing]** `bash /tmp/workaholyx-release/deploy/bootstrap-host.sh`. It installs Docker from the Amazon Linux repository and Docker Compose v5.6.1 (checked against its SHA-256), makes `json-file` rotation (10 MB, 3 files) the daemon default, creates `/srv/workaholyx` (root only), and installs and starts the systemd unit `workaholyx-metadata-block.service`, which adds the firewall rule that drops traffic from Caddy's address `10.250.0.10` to the metadata address `169.254.169.254` before every Docker start, a reboot included, so no container runs before the rule exists (it prints `rule in place: ...`). It ends with the Engine version (25 or later), the Compose version and `Host ready for deploy.sh.` Running it again changes nothing.
4. **[state-changing]** Finish §3.3 (install the files into `/srv/workaholyx`).

### 3.3 Copy the deploy files of a release

The host has no checkout of this repository (public since 2026-12-12), and its token can only pull images. The operator copies the `deploy/` files of the release through the session.

**[read-only]** On the operator's machine, in a checkout that has the commit:

```sh
git archive --format=tar <sha> deploy/compose.yml deploy/Caddyfile deploy/deploy.sh deploy/bootstrap-host.sh deploy/backup.sh deploy/workaholyx-backup.service deploy/workaholyx-backup.timer | gzip -n >workaholyx-deploy.tgz
shasum -a 256 workaholyx-deploy.tgz
openssl base64 <workaholyx-deploy.tgz
```

`openssl base64` wraps its output at 64 characters, short enough for the terminal.

**[state-changing]** In the session, as root:

```sh
base64 -d >/tmp/workaholyx-deploy.tgz <<'END'
<paste the base64 text>
END
sha256sum /tmp/workaholyx-deploy.tgz
```

The two checksums must be equal; otherwise paste again. Then:

```sh
dnf install -y -q tar gzip
rm -rf /tmp/workaholyx-release && mkdir /tmp/workaholyx-release
tar -xzf /tmp/workaholyx-deploy.tgz -C /tmp/workaholyx-release
install -m 0600 /tmp/workaholyx-release/deploy/compose.yml /tmp/workaholyx-release/deploy/Caddyfile /tmp/workaholyx-release/deploy/workaholyx-backup.service /tmp/workaholyx-release/deploy/workaholyx-backup.timer /srv/workaholyx/
install -m 0700 /tmp/workaholyx-release/deploy/deploy.sh /tmp/workaholyx-release/deploy/backup.sh /srv/workaholyx/
rm -rf /tmp/workaholyx-release /tmp/workaholyx-deploy.tgz
```

The two `workaholyx-backup` unit files stay in `/srv/workaholyx`; §3.9 installs them into systemd.

### 3.4 Deploy a release

**[read-only] Before:** the release is a `main` commit whose CI run is green, and its `publish` job printed both digests. Note them. The files of §3.3 are those of the same commit.

1. **[read-only]** `/srv/workaholyx/deploy.sh --dry-run <sha>` prints every step without running it.
2. **[state-changing]** `/srv/workaholyx/deploy.sh <sha>`. It reads the parameters with the instance role, checks that `<site address>` resolves only to this host, logs in to the registry with the token on stdin, pulls both images by their SHA tag and logs out. It renders `/srv/workaholyx/app.env` (mode `0600`, never printed) with the digests it pulled, starts PostgreSQL and runs `migrate`. If `migrate` fails it stops, and Caddy, the API and the worker keep running the previous release. Otherwise it starts `caddy`, `api` and `worker`, waits until they are healthy, prints the services and appends `<UTC time> <sha> <api digest> <migrate digest>` to `/srv/workaholyx/releases.log`.
3. **[read-only]** Compare the two digests it printed with the `publish` job's. If they differ, that job ran again for the commit and pushed new images under the same tag: stop and find out which run built them.
4. **[read-only]** Run §3.7 "After every release".
5. **First release only, [state-changing]:**
   - UptimeRobot, Add New Monitor: type Keyword, URL `https://<site address>/health/live`, keyword `"status":"up"`, alert when the keyword does not exist, interval 5 minutes, alert contact the operator's email.
   - SNS, Topics, `workaholyx-ec2-alerts`, Publish message, subject `test`: the email arrives.

If `deploy.sh` stops, it prints the reason and records nothing in `releases.log`. The step it stopped in decides what comes next:

- Before step 8 ("Start caddy, api and worker"): Caddy, the API and the worker still run the previous release, but `app.env` may already hold the new one. Fix the cause and run it again, or run it with the previous release's SHA to put `app.env` back.
- In step 8 or later: the new release runs, and its migrations are applied. An earlier release's `migrate` accepts the newer schema without an error, so never run an earlier SHA from here without §3.5: roll back only if its step 1 prints nothing, otherwise fix forward.

### 3.5 Roll back

Migrations only move forward. A rollback deploys an earlier release with the same migrations; it never restores the database. Restoring a backup is §3.10 and is not a way to roll back, because it discards every change made after the backup.

1. **[read-only]** On the operator's machine: `git diff --name-only <earlier-sha> <running-sha> -- apps/api/prisma/migrations`.
2. Empty output: **[state-changing]** copy the files of `<earlier-sha>` (§3.3) and run `deploy.sh <earlier-sha>`. `releases.log` lists the digests each release ran with; if the digests pulled now differ, the tag was republished: stop. Then run the three Caddy lines of §3.7 "After every release". A release before the Backend Gate release brings its own `compose.yml`, which does not drop Caddy's `NET_RAW`: after a rollback to it the `CapEff` line prints `00000000a80425fb`, and Caddy can reach the instance role from another address until a later release is deployed. Tell the project owner before such a rollback.
3. Any output: no rollback. Fix forward with a new release.

The first release has nothing to roll back to.

### 3.6 Secrets: rotation and recovery

The parameters live outside the host, so a new host deploys with them unchanged. Migrate, the API and the worker share one database role, `workaholyx`, the superuser the PostgreSQL image creates. That is accepted while the database holds test data only; a separate role for the app is required before real data.

**Database password, [state-changing]:**

1. In the session, as root: run `/srv/workaholyx/deploy.sh <running-sha>` and see it finish. Its DNS check, registry login and pull come before it renders `app.env`; this run proves they work now, so that step 3 does not stop after PostgreSQL already has the new password.
2. Parameter Store, `/workaholyx/ec2/database-password`, Edit: a new value from `openssl rand -hex 32`.
3. In the session, as root. The new value goes from the parameter to PostgreSQL through stdin and is never typed or printed:

   ```sh
   cd /srv/workaholyx
   new=$(aws ssm get-parameter --region ap-southeast-1 --with-decryption --name /workaholyx/ec2/database-password --query Parameter.Value --output text)
   printf "ALTER ROLE workaholyx PASSWORD '%s';\n" "$new" | docker compose --env-file app.env exec -T postgres psql -v ON_ERROR_STOP=1 -U workaholyx -d workaholyx
   unset new
   ./deploy.sh <running-sha>
   ```

   `deploy.sh` renders `app.env` with the new value and recreates the containers whose settings changed. The data volume is kept. If it still stops before it renders `app.env`, the API and the worker keep the old password and their new database connections fail: fix the cause and run it again.

**Registry token, [state-changing]:** generate a new classic token with the settings of §3.1 step 10, edit `/workaholyx/ec2/ghcr-token`, run `deploy.sh <running-sha>` to prove that it pulls, then delete the old token on GitHub. Do this before the token expires on 2027-03-31; GitHub emails a reminder.

**Emailed-token keys, [state-changing]:** the API signs the tokens it emails (email verification, password reset) with the highest version in `/workaholyx/ec2/emailed-token-keys`, and the worker derives a link again from the stored row with that row's version whenever it sends or resends an email. An older version therefore stays in the value until every token made with it has expired.

1. On the operator's machine, make the next entry. `<n>` is the highest version in the value plus one:

   ```sh
   printf '<n>:%s\n' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
   ```

2. Parameter Store, `/workaholyx/ec2/emailed-token-keys`, Edit: append a comma and the new entry to the value, keeping the existing entries.
3. In the session, as root, deploy the running release again. From then on new tokens use the new version; tokens already sent stay valid:

   ```sh
   /srv/workaholyx/deploy.sh <running-sha>
   ```

4. Seven days later (the longest token lifetime that uses these keys, an invitation), edit the value again to remove the old entry and run the same command again. An email job that is still pending for a token of a removed version ends as `DEAD`, because its link cannot be derived again.

This order assumes one host: `deploy.sh` restarts every API and worker process with the new value at once. The highest version becomes current as soon as a process starts, so with more than one host the new version must reach every process before any of them uses it (distribute, then promote); this runbook has no such step.

A leaked key: remove its entry at once (steps 2 and 3, without waiting), and also end the tokens made with it. A token is checked against its stored hash, not against the key, so removing the key alone does not end it. In the session, as root, with `<version>` the leaked version:

```sh
cd /srv/workaholyx
docker compose --env-file app.env exec -T postgres psql -v ON_ERROR_STOP=1 -U workaholyx -d workaholyx -c "UPDATE auth_tokens SET consumed_at = now() WHERE token_key_version = <version> AND consumed_at IS NULL"
```

**Recovery:**

- Lost host: launch a new instance (§3.1 step 12), move the Elastic IP to it (step 13), then §3.2 and §3.4. The database starts empty. The backups and the journals are in the operations bucket, outside the host, so the newest backup can be restored on the new host (§3.9 and §3.10).
- Lost or wrong parameter: create it again. For the database password, also set it in PostgreSQL (step 3 above). For the emailed-token keys, the new entry's version must be higher than any version used before, so it never reuses a lost key's number: with a reused number the worker would derive a different link for a pending email, send a link that never works and record the job as succeeded. With a higher version, links already emailed keep working (a token is checked against its stored hash) and email jobs still pending for older tokens end as `DEAD`.

### 3.7 Verification checklist

Show each item with the console field or the command output, redacted.

**After provisioning:**

| Check | Where |
| --- | --- |
| Instance: IMDSv2 required, hop limit 2, IPv6 metadata endpoint not enabled, credit specification `standard`, root volume gp3 and encrypted, no key pair | EC2, the instance: Details and Storage; hop limit, IPv6 endpoint (no `httpProtocolIpv6` set to `enabled` in `metadataOptions`) and credit specification from CloudTrail Event history, the instance's `RunInstances` event. The Caddy rule covers IPv4 only: the VPC has no IPv6 block |
| Security group: inbound 80 and 443 only | The security group's inbound rules |
| Role: `AmazonSSMManagedInstanceCore` and the inline policy, nothing else | IAM, the role's Permissions |
| The inline policy names `s3:PutObject`, `s3:GetObject` and `s3:DeleteObject` only on `uploads/cards/*` and `attachments/cards/*` of the bucket, `s3:ListBucket` and `s3:ListBucketVersions` on the bucket, and on the operations bucket only `s3:PutObject` on `deletion-journal/*` and `security-journal/*`, `s3:PutObject` on `backups/*` with the condition `s3:if-none-match` `*`, `s3:PutObjectRetention` on `deletion-journal/*` with the conditions governance mode and at most 31 days, `s3:GetObject` on `deletion-journal/*`, and the two Deny statements for compliance mode and for more than 31 days; no statement grants a list or a delete on the operations bucket | IAM, the role's Permissions, the inline policy, the JSON tab |
| Both buckets: Block Public Access on, all four settings. Operations bucket: versioning enabled, Object Lock enabled with no default retention, the four lifecycle rules of §3.1 step 8 and none for `deletion-journal/` | S3, each bucket's Permissions, Properties and Management |
| The six parameters exist (names only) | Parameter Store list |
| Budget and alarm exist; the SNS subscription is Confirmed; the budget excludes credits: its details show Excluded filters `Charge type: Credit, Refund`, and one day after usage starts its actual cost is above USD 0.00 while the Credits page shows credit used | Budgets, the budget's details and the list; Billing and Cost Management, Credits; CloudWatch alarms; SNS subscriptions |
| `<site address>` resolves to the Elastic IP | `dig +short <site address>` |
| A session opens; Docker and Compose run | `docker version`, `docker compose version` in the session |

**After every release.** From the operator's machine:

```sh
curl -sS https://<site address>/health/live                                        # 200 {"status":"up"}; the certificate is verified (no -k)
curl -sS -o /dev/null -w '%{http_code}\n' https://<site address>/health/ready       # 404
curl -sS -o /dev/null -w '%{http_code}\n' https://<site address>/                   # 404
curl -sS -o /dev/null -w '%{http_code}\n' https://<site address>/unknown            # 404
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' http://<site address>/health/live   # 308 to https://
curl -sS -D - -o /dev/null -H 'X-Request-Id: client-supplied-id-0001' https://<site address>/health/live | grep -i '^x-request-id'
                                                                                    # a UUIDv4 from Caddy, not the client's value
curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://<site address>/auth/login   # 404: the account routes stay private
curl -sS -o /dev/null -w '%{http_code}\n' https://<site address>/me                   # 404
nc -vz -w 5 192.0.2.1 22                                                            # control first: refused or timed out
for port in 22 3000 5432 9000; do nc -vz -w 5 <site address> $port; done            # each one refused or timed out
```

The control target `192.0.2.1` (TEST-NET-1) has no host. If it connects, the network in use answers every connection itself, and the port loop proves nothing: run the probes again from another network, for example a phone hotspot. On macOS `-w` does not bound the connect time, so each attempt there takes about 75 s; add `-G 5` to both lines to bound it at 5 s.

A request with the site's certificate but another `Host` header gets an empty 200 from Caddy, because no site matches; it never reaches the API. That is Caddy's default and is accepted.

In the session, as root, in `/srv/workaholyx`:

```sh
docker compose --env-file app.env ps                                                # caddy, api, worker, postgres healthy
docker compose --env-file app.env --profile migrate run --rm -T --no-deps migrate node node_modules/prisma/build/index.js migrate status
                                                                                    # Database schema is up to date
curl -sS http://127.0.0.1:3000/health/ready                                         # 200 {"status":"ready","checks":{"database":{"status":"up"},"storage":{"status":"up"},"realtime":{"status":"not_configured"}}}: the role and s3:ListBucket work; no REDIS_URL on this host
iptables -S DOCKER-USER | grep -c -- '-s 10.250.0.10/32 -d 169.254.169.254/32 -j DROP'   # 1: the Caddy rule is in place
docker compose --env-file app.env exec -T caddy wget -q -T 3 -O /dev/null http://169.254.169.254/latest/meta-data/
                                                                                    # wget: download timed out. "401 Unauthorized" means Caddy reaches the instance role: stop and tell the project owner
docker compose --env-file app.env exec -T caddy grep CapEff /proc/1/status          # CapEff: 00000000a80405fb (bit 0x2000, NET_RAW, clear). 00000000a80425fb means Caddy can send from another address: stop and tell the project owner
curl -sS -D - -o /dev/null http://127.0.0.1:3000/health/live | grep -i '^x-request-id'   # a UUIDv7: the API's own ID without Caddy
docker compose --env-file app.env logs --since 15m api | grep -c '"route":"/health/'     # 0: successful probes write no info line
curl -sS -o /dev/null -w '%{http_code}\n' -X POST -H 'Content-Type: application/json' --data '{}' http://127.0.0.1:3000/auth/login
                                                                                    # 400: the API's own routes answer (validation error)
curl -sS -o /dev/null -w '%{http_code}\n' -X POST -H 'Content-Type: application/json' --data '{}' http://127.0.0.1:3000/auth/google
                                                                                    # 404: no Google client in this environment
curl -sS -o /dev/null -w '%{http_code}\n' -X POST -H 'Content-Type: application/octet-stream' --data-binary 'x' 'http://127.0.0.1:3000/cards/00000000-0000-7000-8000-000000000000/upload-attempts?filename=a.txt'
                                                                                    # 401 UNAUTHENTICATED: the upload route is wired and needs a session
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/attachments/00000000-0000-7000-8000-000000000000/content
                                                                                    # 401 UNAUTHENTICATED: the download route likewise
docker compose --env-file app.env logs worker | grep -c '"event":"email.disabled"'    # 1 or more (one per worker start): no email provider
stat -c '%a %U' app.env                                                             # 600 root
tail -n 1 releases.log
```

The `/health/ready` check can also run from the operator's machine through a port forward: `aws ssm start-session --target <instance-id> --document-name AWS-StartPortForwardingSession --parameters portNumber=3000,localPortNumber=3000`, then `curl -sS http://127.0.0.1:3000/health/ready`.

**After the retention and backup release.** In the session, as root, in `/srv/workaholyx`, once the worker has run for 15 minutes (the maintenance round runs every 5):

```sh
docker compose --env-file app.env logs --since 15m worker | grep -c '"event":"retention.swept"'      # 1 or more
docker compose --env-file app.env logs --since 15m worker | grep -c '"event":"retention.failed"'     # 0
docker compose --env-file app.env logs --since 1h api worker | grep -c '"event":"security_journal.write_failed"'   # 0 means only that no failed write was logged; the simulator (§3.8 step 4) and the first backup prove the permissions
docker compose --env-file app.env exec -T postgres psql -U workaholyx -d workaholyx -tAc "SELECT type, status, count(*) FROM jobs WHERE type IN ('PURGE_CARD', 'CLEAN_RETAINED_FILE', 'CLEAN_UPLOAD_ATTEMPT', 'CHECK_DELETION_JOURNAL') GROUP BY 1, 2 ORDER BY 1, 2"
                                                                                    # no PENDING and no DEAD row left once the jobs ran (none expected on test data)
systemctl list-timers workaholyx-backup.timer                                       # NEXT is at 00:00, 08:00 or 16:00 UTC
```

A `DEAD` row of `PURGE_CARD` or `CLEAN_RETAINED_FILE` is not noise to clean up: the maintenance tick starts from it to queue the replacement job, so deleting it by hand ends the purge of that card, or the removal of that file's bytes, for good (System Design §5.4.2, §5.4.3). Leave it. Several `DEAD` rows for the same card or file mean the delete fails again and again, so read `last_error` of the newest one and check the instance role's permissions (§3.1): the delete on the attachments bucket, and for a `PURGE_CARD` row also the put to the deletion journal; once the cause is fixed the next replacement succeeds and the chain ends by itself.

Before email is switched on in a deployment (`SMTP_URL` set on the worker), count the email jobs that wait: `SELECT count(*) FROM jobs WHERE type = 'SEND_EMAIL' AND status = 'PENDING' AND created_at < now() - interval '30 days'`, through the `psql` of the line above. Each of them ends `DEAD` with `EMAIL_TOKEN_NOT_FOUND`, because the retention has deleted its token 30 days after it expired; the person asks again (guide section 10, "Without `SMTP_URL`"). Expect the old `DEAD` jobs and do not read them as a fault.

Then, in the S3 console, the first object under `backups/` of the operations bucket (§3.9 step 5). The `deletion_journal.missing` line (card ID only) means a purged card has no intent entry in the journal: it is an error to investigate, and it never appears in a healthy run.

**Durability and shutdown, [state-changing]:**

```sh
docker compose --env-file app.env exec -T postgres psql -U workaholyx -d workaholyx -tAc 'SELECT count(*) FROM _prisma_migrations'
reboot
# in a new session after a few minutes: every service healthy again, the same count, and the three Caddy lines of "After every release" give the same results
time docker compose --env-file app.env stop api worker                              # well under the 30 s grace period
docker inspect --format '{{.Name}} {{.State.ExitCode}} {{.State.OOMKilled}}' $(docker compose --env-file app.env ps -aq api worker)   # exit 0, not OOM-killed
docker compose --env-file app.env up -d --wait api worker
```

**Measured, [read-only]:** `free -m`, `docker stats --no-stream` against the memory limits in `compose.yml` (record the worker's value against its 256 MiB), `df -h /`, `docker image ls`, and the remaining credit one day after the release.

### 3.8 Release after a phase close

1. **[read-only]** The phase is closed and its commits are on `main` (merging is the project owner's decision). The release commit's CI run is green and `publish` passed. Note the SHA, both digests and their sizes.
2. **[read-only]** List the migrations the release applies: `git diff --name-only <running-sha> <sha> -- apps/api/prisma/migrations`. Once applied, §3.5 cannot go back past them. Also compare the parameters `deploy.sh` reads (its step 2 in `deploy.sh --dry-run <sha>`) with the Parameter Store list.
   - **[state-changing]** Create a parameter the release reads for the first time before step 4 (§3.1 step 11). The B2 release is the first to read `/workaholyx/ec2/emailed-token-keys`; without it `deploy.sh` stops before it changes anything.
3. **[state-changing]** For the release that first serves attachments: before §3.4, extend the inline policy `workaholyx-ec2-host` of the instance role with the statement `ReadWriteAttachmentObjects` of §3.1 step 9 (IAM, Roles, `workaholyx-ec2-host`, the inline policy, Edit, JSON; paste the whole policy of step 9 with `<account-id>` and `<bucket>` filled in), and save. The release applies no migration and reads no new parameter. Then check, read-only, in the IAM policy simulator (IAM, Roles, the role, Simulate, or the IAM policy simulator page): `s3:PutObject`, `s3:GetObject` and `s3:DeleteObject` on `arn:aws:s3:::<bucket>/uploads/cards/x` and on `arn:aws:s3:::<bucket>/attachments/cards/x` are allowed, and `s3:GetObject` on `arn:aws:s3:::<bucket>/other/x` is denied. Without a verified test account on this host, no request through the API can prove the policy, so the simulator is the check.
4. **[state-changing]** For the release that first reads `/workaholyx/ec2/operations-bucket` (the retention, backup and restore phase):
   - Before §3.4, create the operations bucket with its lifecycle rules (§3.1 step 8), extend the inline policy `workaholyx-ec2-host` with the statements of §3.1 step 9 (the whole policy, as in step 3 above, with `<operations-bucket>` filled in) and create the parameter (§3.1 step 11). Without the parameter `deploy.sh` stops before it changes anything. With the parameter but without the bucket (or with a wrong name) the API and the worker still start and report ready: the first backup (§3.9 step 4) fails with `upload failed`, each `PURGE_CARD` job stops at its second step and retries until it is `DEAD`, and the security journal writes log `security_journal.write_failed`.
   - Check, read-only, in the IAM policy simulator, setting the context keys in its settings where a line names them: `s3:PutObject` and `s3:GetObject` on `arn:aws:s3:::<operations-bucket>/deletion-journal/x` are allowed, and `s3:PutObject` on `.../security-journal/x` is allowed.
   - `s3:PutObject` on `.../backups/x` is allowed with `s3:if-none-match` set to `*` and denied without it.
   - `s3:PutObjectRetention` on `.../deletion-journal/x` is allowed with `s3:object-lock-mode` `GOVERNANCE` and `s3:object-lock-remaining-retention-days` `30`, and denied with `COMPLIANCE` (any days) and with `GOVERNANCE` and `3650`; `s3:PutObject` on the same key is denied with `COMPLIANCE` and with `3650` days too.
   - `s3:ListBucket` and `s3:ListBucketVersions` on `arn:aws:s3:::<operations-bucket>` (the bucket's own ARN: an object ARN is denied for a list action whatever the policy says) and `s3:DeleteObject`, `s3:DeleteObjectVersion` and `s3:GetObject` on `.../backups/x` are denied. `s3:ListBucketVersions` on `arn:aws:s3:::<bucket>` is allowed.
5. **[state-changing]** §3.3, then §3.4 with the release SHA. On a host prepared before the Backend Gate release, in §3.3 after the extraction and before the `install` lines, run `bash /tmp/workaholyx-release/deploy/bootstrap-host.sh` (§3.2 step 3): it installs the Caddy rule's unit and leaves the rest as it is; it stops if `daemon.json` differs from its settings. After §3.4, for that first release: `systemctl is-enabled workaholyx-metadata-block.service` prints `enabled`; the three Caddy lines of §3.7 "After every release"; the instance row of §3.7 "After provisioning" for the IPv6 metadata endpoint; and the reboot of §3.7 "Durability and shutdown", a state-changing step the project owner approves by name, which proves the rule is back after a boot. Without that reboot, the release notes say that the boot path is unproven on the host.
6. **[state-changing]** Install the backup timer and take the first backup (§3.9).
7. **[read-only]** §3.7 "After every release" and "After the retention and backup release". Record the SHA, the digests, the results and the remaining credit with the phase's release notes.
8. **[read-only]** Every month, check the remaining credit. Below USD 20, or on 2027-02-10 if that comes first, the environment moves to Lightsail (§3.11).

### 3.9 Backups

`backup.sh` dumps the database (`pg_dump` in custom format, run inside the PostgreSQL container) every eight hours and uploads it to `backups/<startedAt>--<finishedAt>.dump` of the operations bucket, both times in UTC from the database clock (System Design §5.3). `startedAt` is no later than the dump's snapshot and `finishedAt` is no earlier than any commit in it: the age of a backup is measured from the first, and the restore tool takes the second.

1. **[state-changing]** In the session, as root, once the release is running (§3.8 step 6), install the units and start the timer. The unit files were copied with the release (§3.3):

   ```sh
   install -m 0644 /srv/workaholyx/workaholyx-backup.service /srv/workaholyx/workaholyx-backup.timer /etc/systemd/system/
   systemctl daemon-reload
   systemctl enable --now workaholyx-backup.timer
   ```

   Run the same lines again after a release that changes a unit file.
2. **[read-only]** `systemctl list-timers workaholyx-backup.timer` lists the next run at 00:00, 08:00 or 16:00 UTC. A run missed while the host was off starts when it is back (`Persistent=true`); `backup.sh` waits up to 120 s for PostgreSQL to be healthy first.
3. **[read-only]** `backup.sh` uploads with `aws s3api put-object ... --if-none-match '*'`, which needs an AWS CLI that knows the option: `aws s3api put-object help | grep -c -- '--if-none-match'` prints 1 or more. If it prints 0 the CLI is too old, and every backup fails with `upload failed`: update the CLI first (a change on the host, approved by name).
4. **[state-changing]** The first backup, without waiting for the timer: `systemctl start workaholyx-backup.service`. It returns when the run ends. Then `systemctl show -p Result workaholyx-backup.service` prints `Result=success` and `journalctl -u workaholyx-backup.service -n 20 --no-pager` ends with `backup.uploaded key=backups/<startedAt>--<finishedAt>.dump`. If the run fails with `upload failed` although the CLI knows the option, the policy's condition (§3.1 step 9) or the bucket is wrong.
5. **[read-only]** In the S3 console, the operations bucket, prefix `backups/`: the object exists, its size is not 0, and its key holds two UTC times with `startedAt` before `finishedAt`. The host cannot list the bucket, so this check is made with the operator's own access. Under "Show versions" the key has one version.

What to know:

- A failure ends with a message on `journalctl -u workaholyx-backup.service` and a failed unit (`systemctl status workaholyx-backup.service`); there is no retry, the next run is the retry. Nothing alerts on a failed or an old backup yet. Until the alert is built, check the newest key's `startedAt` in the console after every release and once a week: it should be less than 12 hours old (System Design §5.3; the warning level is ten hours).
- The unit ends a run after one hour (`TimeoutStartSec=1h`), so a hung `pg_dump` cannot stop every later run. systemd stops the `docker exec` client of that run; the `pg_dump` process itself runs inside the PostgreSQL container and may keep running (not verified). After a run ended by the timeout, look for it: `docker compose --env-file app.env exec -T postgres psql -U workaholyx -d workaholyx -tAc "SELECT pid, state, now() - query_start FROM pg_stat_activity WHERE application_name = 'pg_dump'"`, and end it with `SELECT pg_terminate_backend(<pid>)` if it still runs.
- The temporary dump file is mode 0600, private to the run (`PrivateTmp`) and removed when the script exits. The dump holds every row of the database, so no copy of it goes anywhere else.
- The restore tool replays revocations from one hour before `finishedAt`. That margin covers the time between a command's commit and the moment the API stamps its journal entry, and it holds only while a run stays under one hour, which the timeout guarantees, and while the API and the database share a clock, which they do on one host. A second host or a database on another machine needs the margin reviewed first.

### 3.10 Restore a backup

This procedure has not been run on a host. A restore on the host waits for the recovery drill of System Design §9.2 (V-14) or the move to Lightsail (§3.11), and for a recovery role; each step below is **[state-changing]** and needs the project owner's approval of that restore by name. It is also not a rollback (§3.5): it discards every change made after the backup, and users sign in again. System Design §5.3 and §5.4.4 are its design; the tool is `node dist/restore.js` of the API image.

**The credentials.** The tool lists and reads both journals, writes the completion entry of a purge and deletes objects of the attachments bucket, which the instance role must never be able to do (§3.1 step 9). It runs with the temporary credentials of a recovery role, which is created when this restore is first approved (an IAM resource, approved by name) and holds:

- operations bucket: `s3:ListBucket`, `s3:ListBucketVersions` and `s3:GetObject` on `security-journal/*`, `deletion-journal/*` and `backups/*`; `s3:GetObjectVersion` on `backups/*` (steps 3 and 5 read a chosen version); `s3:PutObject` and `s3:PutObjectRetention` on `deletion-journal/*`;
- attachments bucket: `s3:ListBucket`, `s3:ListBucketVersions`, and `s3:DeleteObject` on `uploads/cards/*` and `attachments/cards/*`.

The role carries the same two lock conditions as the instance role's statements (governance mode, at most 31 days) on its `s3:PutObject` and `s3:PutObjectRetention` of the deletion journal, and its own copy of the two Deny statements of §3.1 step 9: a statement in the instance role's policy does not apply to another role.

The operator assumes the role on their own machine and puts the three values in environment variables of the session (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`) for this procedure only, typing them without echoing them or putting them on a command line. "Not on the host" means the operator stores them nowhere: not in a file, Parameter Store, `app.env` or the instance role, and the last step unsets them. One exception is accepted: `docker compose run -e` (step 7) records the three values in the configuration of the tool's container, on the host's disk and readable by root only, until `--rm` removes the container at the end of the run. After a run that was cut short, remove that container (`docker compose --env-file app.env ps -a` lists it, `docker rm -f <container>` removes it) and treat the values as spent. Root on the host can read the session's memory while the procedure runs, so assume the shortest session duration that fits, and treat the values as spent afterwards. The AWS SDK of the API image reads them before the instance role's credentials. Removing a delete marker (exit 2) needs `s3:DeleteObjectVersion`, which the operator's own access has and the recovery role does not.

1. **Choose the backup.** List the versions with the recovery credentials: `aws s3api list-object-versions --bucket <operations-bucket> --prefix backups/ --region ap-southeast-1`. `<key>` below is the whole key it prints, `backups/<startedAt>--<finishedAt>.dump`, and the steps after this one use it unchanged. Take the newest key that is not affected by the disruption and that passes all three rules:
   - it has exactly one version and no delete marker;
   - its `LastModified` is not earlier than `finishedAt` rounded down to the second (S3 records the time to the second) and is less than one hour after `finishedAt`, the limit of the unit's `TimeoutStartSec`. S3 sets `LastModified` itself when it stores the object, so whoever wrote the object cannot choose it;
   - the key is in the journal of the backup unit on the host. In the session, as root: `journalctl -u workaholyx-backup.service -o cat --no-pager | grep -Fxc 'backup.uploaded key=<key>'` prints `1`. The unit's run writes that line and systemd stores it as root, so a dump that anything other than the unit put under a new key has no line (the API and the worker are not held back, see below). Any other number fails the rule: `0` unless the exception below applies, and `2` or more is a second writer. Stop.

   The first two rules refuse a write over a real backup and a key dated more than one hour before its upload; the third refuses a dump put under a new key by a container that holds no database credential. None of them holds against root on the host, and not against the API or the worker either: they hold the database superuser, and the error output of `psql` and `pg_dump` reaches the unit's journal through `backup.sh`, so they could make any line appear there (no boundary is crossed, because they already hold the role that the restore runs as).

   **When rule 3 cannot be checked.** Only when the host is lost, or when the oldest upload line the journal still holds is later than the key's `finishedAt`: `journalctl -u workaholyx-backup.service -o short-iso --no-pager | grep -m 1 'backup.uploaded key='` prints that line. If that command prints no line at all, the journal holds no upload line, the exception does not apply and a missing line fails the rule. In every other case a missing line fails the rule too. Then accept a key only if its `startedAt` lies within a few minutes after one of the timer slots (00:00, 08:00 or 16:00 UTC), or at the time of a run the operator started and recorded, if the objects of that slot are exactly one key (two keys in one slot: stop), and judge "newest" and "not affected by the disruption" by `LastModified`, not by the times in the key. Tell the project owner that rule 3 was not checked.

   A key that fails a rule was not made by the unit's run of `backup.sh`: do not use it, leave the object where it is, and tell the project owner, who treats it as a possible misuse of the host's role. Note `<key>`, its `VersionId` (`<version-id>` below) and `finishedAt`, the second time: the tool gets that one.
2. **Maintenance.** In the session, as root, in `/srv/workaholyx`: `systemctl stop workaholyx-backup.timer` (a backup of a half-restored database must never be taken) and `docker compose --env-file app.env stop caddy api worker` (Caddy too, so that nothing reaches the API before the checks of step 9 are done). The external monitor reports the site down until the end: that is expected.
3. **Check the key names this file.** With the recovery credentials in the session, reading the version of step 1 (the body goes through file descriptor 3, because `aws s3api get-object` prints its own JSON on standard output):

   ```sh
   { aws s3api get-object --bucket <operations-bucket> --key <key> --version-id <version-id> --region ap-southeast-1 /dev/fd/3 >/dev/null; } 3>&1 | docker compose --env-file app.env exec -T postgres pg_restore --list | grep 'Archive created at'
   ```

   The time must be within a few seconds of `startedAt` in the key. If it is not, stop: the key does not name this file. This check catches a wrong key. It does not prove the file is genuine, because the time sits inside the dump and whoever made the dump wrote it: the rules of step 1 do.
4. **Keep the old database and make an empty one:**

   ```sh
   docker compose --env-file app.env exec -T postgres psql -v ON_ERROR_STOP=1 -U workaholyx -d postgres -c 'ALTER DATABASE workaholyx RENAME TO workaholyx_before_restore' -c 'CREATE DATABASE workaholyx'
   ```

   A rename fails while another session is connected: find it in `pg_stat_activity` and end it, then run the command again. `workaholyx_before_restore` stays until the project owner decides to drop it (a destructive step, approved by name).
5. **Restore the dump,** streamed, so no copy is written to the host's disk:

   ```sh
   { aws s3api get-object --bucket <operations-bucket> --key <key> --version-id <version-id> --region ap-southeast-1 /dev/fd/3 >/dev/null; } 3>&1 | docker compose --env-file app.env exec -T postgres pg_restore --no-owner --exit-on-error -U workaholyx -d workaholyx
   ```

   The same version as in step 3, so the file cannot change between the check and the restore. The restore runs as the database's only role, a superuser, which is why step 1 matters.
6. **Apply the migrations of the running release:** `docker compose --env-file app.env --profile migrate run --rm -T --no-deps migrate`. If it refuses because the dump holds a migration this release does not know, stop and start again from an empty database with the release the backup came from:
   - first replace the restored copy with an empty one, so that nothing starts on it: `docker compose --env-file app.env exec -T postgres psql -v ON_ERROR_STOP=1 -U workaholyx -d postgres -c 'DROP DATABASE workaholyx WITH (FORCE)' -c 'CREATE DATABASE workaholyx'` (the restored copy only; `workaholyx_before_restore` is not touched);
   - deploy that release (§3.4): its migrations run on the empty database and Caddy, the API and the worker start on it;
   - stop `caddy`, `api` and `worker` again, empty the database with the same command, and go on from step 5.
7. **Check the deletion intents and run the tool, as one block.** Step 4 of the tool purges, for good, every card whose deletion journal holds an intent and that the restored database still holds, and the tool reads the journal again on every run. The API and the worker can write that journal (§3.1 step 9), so an intent is trusted only when the pre-restore copy shows that the card's deletion was authorized: a deletion request with `purge_authorized_at` set, or the card's deletion record. The block below lists the intents, checks them against the copy and starts the tool only when the check printed nothing. Run the whole block every time the tool is to run, a run after a stop included, never the tool's line alone; the API and the worker stay stopped (the tool never waits for an upload to drain, because no request can be running). With the recovery credentials in the session:

   ```sh
   ( set -o pipefail
   bucket=$(sed -n 's/^S3_BUCKET_OPERATIONS=//p' app.env | tail -n 1) && [ -n "$bucket" ] || exit 6
   ids=$(aws s3api list-objects-v2 --bucket "$bucket" --prefix deletion-journal/ --region ap-southeast-1 --query 'Contents[].Key' --output text | tr '\t' '\n' | sed -n 's#^deletion-journal/\([0-9a-f]\{8\}-[0-9a-f]\{4\}-[0-9a-f]\{4\}-[0-9a-f]\{4\}-[0-9a-f]\{12\}\)/intent$#\1#p' | paste -sd, -) || exit 6
   unbacked=$(docker compose --env-file app.env exec -T postgres psql -q -A -t -v ON_ERROR_STOP=1 -U workaholyx -d workaholyx -v source=workaholyx_before_restore -v ids="$ids" <<'CHECK'
   BEGIN;
   CREATE EXTENSION dblink;
   SELECT c.id FROM cards c
    WHERE c.id = ANY (string_to_array(:'ids', ',')::uuid[])
      AND c.id NOT IN (
        SELECT a.card_id FROM dblink('dbname=' || :'source' || ' user=' || current_user, $q$
          SELECT card_id FROM card_deletion_requests WHERE purge_authorized_at IS NOT NULL
          UNION SELECT card_id FROM card_deletion_records$q$) AS a(card_id uuid))
    ORDER BY c.id;
   ROLLBACK;
   CHECK
   ) || exit 6
   if [ -n "$unbacked" ]; then printf 'restore.intent_check unbacked:\n%s\n' "$unbacked"; exit 5; fi
   docker compose --env-file app.env run --rm -T --no-deps -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_SESSION_TOKEN api node dist/restore.js --snapshot-finished-at <finishedAt>
   )
   ```

   The check writes nothing: its transaction, the `dblink` extension with it, is rolled back. `set -o pipefail` makes a failed listing fail the block instead of passing an empty list, and the bucket is read from `app.env`, the one the tool reads, so a mistyped bucket cannot hand the check an empty journal. A card ID that the block prints (exit 5) has an intent that the copy never authorized, and the tool did not run. The check trusts the card ID of an intent, not its body: a second put to a genuine intent can still change the requester that the tool writes into the deletion record; only the API and the worker can make one (§3.1 step 9).

   On a lost host (rebuilt, §3.2 and §3.4) there is no copy of the old data: step 4 made the new host's empty database `workaholyx_before_restore`, so the block stops at exit 5 and prints the card of every intent that the restored database holds. The copy being empty does not make an intent planted: do not remove them on that ground. Instead run this list, which reads the journal itself, and the project owner confirms each card it prints from the incident record:

   ```sh
   ( set -o pipefail
   bucket=$(sed -n 's/^S3_BUCKET_OPERATIONS=//p' app.env | tail -n 1) && [ -n "$bucket" ] || exit 6
   ids=$(aws s3api list-objects-v2 --bucket "$bucket" --prefix deletion-journal/ --region ap-southeast-1 --query 'Contents[].Key' --output text | tr '\t' '\n' | sed -n 's#^deletion-journal/\([0-9a-f]\{8\}-[0-9a-f]\{4\}-[0-9a-f]\{4\}-[0-9a-f]\{4\}-[0-9a-f]\{12\}\)/intent$#\1#p' | paste -sd, -) || exit 6
   docker compose --env-file app.env exec -T postgres psql -q -A -t -v ON_ERROR_STOP=1 -U workaholyx -d workaholyx -v ids="$ids" <<'CHECK'
   SELECT id FROM cards WHERE id = ANY (string_to_array(:'ids', ',')::uuid[]) ORDER BY id;
   CHECK
   ) || echo 'restore.intent_list failed'
   ```

   A list that prints `restore.intent_list failed` has listed nothing: fix the cause and run it again, never read it as an empty list. A card that the incident record does not back is treated as a planted intent: it is removed as "An intent the check names (exit 5)" below the table describes, before the tool runs. Only when the list ran without that line and every card it printed is confirmed is the tool's line run alone, and the list and the confirmation are repeated before every further run.

   `<finishedAt>` is written as in the key (`20261218T095712.123456Z`) or as ISO 8601 in UTC. The tool prints one JSON line per step. Every step can be run again, so after a stop the operator fixes the cause and runs the whole block again. The exit code of the block decides (5 and 6 are the block's own; the others are the tool's):

   | Exit | Meaning | What the operator does |
   | --- | --- | --- |
   | 0 | Done: the last line is `restore.finished` | Go on to step 8 |
   | 1 | Refused or failed. The last error line has a code: `INVALID_ARGUMENTS` (the time is not a UTC time), `SNAPSHOT_IN_FUTURE` (the time is later than the database clock), `STORAGE_UNAVAILABLE` or `OBJECTS_REMAIN` (a bucket call failed, or a card's objects were still there after the delete), or an error class | Fix the time or the credentials and run the block again. A card whose journal intent names a person the restored database does not hold fails every run the same way, after its objects are already gone: restore a newer backup, or the project owner decides |
   | 2 | A journal cannot be read (`JOURNAL_UNREADABLE`, with a `reason`: `LIST_FAILED` needs `s3:ListBucket` and `s3:ListBucketVersions` on both journal prefixes, `READ_FAILED` a get, `INVALID_ENTRY` an entry that is not a valid entry, `DELETED_ENTRY` an entry hidden behind a delete marker) | The environment stays in maintenance (System Design §5.4.4). For `DELETED_ENTRY` the line names no key: list the markers with `aws s3api list-object-versions --bucket <operations-bucket> --prefix deletion-journal/` (and `security-journal/`), find out who deleted the entry, remove the delete marker, and run the block again. A deletion intent that the block's check named (exit 5) is never removed this way: see below the table. For a hidden deletion intent the stop comes after steps 1 to 3 of the tool committed, which is safe |
   | 3 | An organization or workspace would lose its last owner (`OWNER_STOP`, with the IDs); nothing of the replay was applied | Restore the ownership from the pre-restore copy and the incident record, as "Exit 3" below describes (System Design §5.4.4 step 2), then run the block again |
   | 4 | An active file has no object (`ATTACHMENT_MISSING`, with the file IDs); the card re-purge before it has committed | A file a person can still open is gone. Look the ID up in `workaholyx_before_restore`: if the file was removed and cleaned after the backup, the project owner decides what the restored database shows; otherwise an object was lost. Do not reopen before that is decided |
   | 5 | The intent check printed card IDs (`restore.intent_check unbacked`); the tool did not run | An intent names a live card whose deletion the pre-restore copy never authorized. Keep the environment in maintenance and decide with the project owner; how such an intent is removed is below the table. On a lost host, follow the lost-host list above instead |
   | 6 | The listing or the check failed: `S3_BUCKET_OPERATIONS` missing from `app.env`, the credentials, no pre-restore copy, a database error, or more intents than one command line holds (about 3,500); the tool did not run | Fix the cause and run the block again |

   **An intent the check names (exit 5).** Do not delete it in the console or with a plain `aws s3api delete-object`: that only adds a delete marker, the tool then stops at exit 2 (`DELETED_ENTRY`), and removing the marker brings the intent back. Removing it for good means deleting every version of `deletion-journal/<cardId>/intent`, and its delete markers, one by one with `--version-id`, with the operator's own access and not the recovery role; a version under a governance lock also needs `--bypass-governance-retention`, which needs `s3:BypassGovernanceRetention`. Each such delete changes the deployed environment's evidence: the project owner approves it key by key, and the key, its versions and the reason go into the incident record. Without that approval the restore waits until the lock ends (at most 31 days), with the environment in maintenance. Then run the block again.

   **Exit 3, a scope without an owner.** A handover after the backup (the owner invites a successor, the successor accepts, the owner leaves) ends the old owner's episode in the journal, and the successor's acceptance is a membership grant, which the journal never holds (System Design §5.4.4 step 2). The only record of the successor is `workaholyx_before_restore`, so the ownership comes back from there, and nowhere else: never write membership rows from memory or from an email. The environment stays in maintenance until it is done.

   1. Read the scope from the last `restore.stopped` line (`workspaceIds` or `organizationIds`). In the pre-restore copy and in the restored database, list the active owners of that scope, as the project owner watches; use `-d workaholyx_before_restore` for the first and `-d workaholyx` for the second (for an organization, read `organization_memberships` and its `organization_id`):

      ```sh
      docker compose --env-file app.env exec -T postgres psql -U workaholyx -d workaholyx_before_restore -c "SELECT id, user_id, role, status FROM workspace_memberships WHERE workspace_id = '<scope ID>' AND role = 'OWNER' AND status = 'ACTIVE'"
      ```

   2. A row that the copy has and the restored database lacks (or holds with another role) is the successor's episode. The project owner confirms from the incident record that this person is meant to own the scope, and names the episode ID.
   3. Copy that episode, with what it stands on, from the copy into the restored database in one transaction: `wm` is the workspace episode ID, `om` the organization episode ID, and the one that does not apply is the nil UUID. Give only what the project owner confirmed: a workspace stop takes `wm` alone, an organization stop `om` alone, and a person who must own both takes two runs. With `wm`, the organization episode that the workspace episode stands on comes along only as a `MEMBER` that is not changed when it exists, whatever role the copy holds, so a workspace stop never restores an Organization Owner. It takes the episode's row (or only its `role`, when the restored database already holds the episode and the successor was promoted in place), the invitations that the episode or its `PROMOTED_TO_OWNER` event names, and the `JOINED` and `PROMOTED_TO_OWNER` events, so the membership history shows how the successor became owner. It creates the `dblink` extension for the transaction and drops it before the commit. Any error, such as an account that the backup does not hold, rolls everything back and nothing has changed:

      ```sh
      docker compose --env-file app.env exec -T postgres psql -v ON_ERROR_STOP=1 -U workaholyx -d workaholyx -v source=workaholyx_before_restore -v wm=<workspace episode ID or 00000000-0000-0000-0000-000000000000> -v om=<organization episode ID or 00000000-0000-0000-0000-000000000000> <<'SQL'
      BEGIN;
      CREATE EXTENSION dblink;
      SET LOCAL ownerless.source = :'source';
      SET LOCAL ownerless.wm = :'wm';
      SET LOCAL ownerless.om = :'om';
      CREATE FUNCTION pg_temp.pull(tbl text, sel text, upd text) RETURNS bigint LANGUAGE plpgsql AS $f$
      DECLARE n bigint;
      BEGIN
        EXECUTE format(
          'INSERT INTO %1$I SELECT (json_populate_record(NULL::%1$I, j)).* FROM dblink(%2$L, %3$L) AS s(j json) ON CONFLICT (id) %4$s',
          tbl, 'dbname=' || current_setting('ownerless.source') || ' user=' || current_user,
          replace(replace(sel, '$wm', current_setting('ownerless.wm')), '$om', current_setting('ownerless.om')), upd);
        GET DIAGNOSTICS n = ROW_COUNT;
        RETURN n;
      END $f$;
      SELECT 'invitations' AS copied, pg_temp.pull('invitations', $q$
        SELECT to_json(i) FROM invitations i WHERE i.id IN (
          SELECT accepted_invitation_id FROM workspace_memberships WHERE id = '$wm'
          UNION SELECT accepted_invitation_id FROM organization_memberships WHERE id = '$om' OR id = (SELECT organization_membership_id FROM workspace_memberships WHERE id = '$wm')
          UNION SELECT invitation_id FROM membership_events WHERE event_type = 'PROMOTED_TO_OWNER' AND (workspace_membership_id = '$wm' OR organization_membership_id = '$om'))$q$,
        'DO UPDATE SET status = EXCLUDED.status, accepted_by_user_id = EXCLUDED.accepted_by_user_id, accepted_at = EXCLUDED.accepted_at, closed_at = EXCLUDED.closed_at');
      SELECT 'organization_memberships (om)' AS copied, pg_temp.pull('organization_memberships', $q$
        SELECT to_json(o) FROM organization_memberships o WHERE o.id = '$om'$q$,
        'DO UPDATE SET role = EXCLUDED.role');
      SELECT 'organization_memberships (as MEMBER)' AS copied, pg_temp.pull('organization_memberships', $q$
        SELECT to_json(jsonb_set(to_jsonb(o), '{role}', '"MEMBER"')) FROM organization_memberships o
         WHERE o.id = (SELECT organization_membership_id FROM workspace_memberships WHERE id = '$wm') AND o.id <> '$om'$q$,
        'DO NOTHING');
      SELECT 'workspace_memberships' AS copied, pg_temp.pull('workspace_memberships', $q$
        SELECT to_json(w) FROM workspace_memberships w WHERE w.id = '$wm'$q$,
        'DO UPDATE SET role = EXCLUDED.role');
      SELECT 'membership_events' AS copied, pg_temp.pull('membership_events', $q$
        SELECT to_json(e) FROM membership_events e WHERE
          (e.event_type IN ('JOINED', 'PROMOTED_TO_OWNER') AND (e.workspace_membership_id = '$wm' OR e.organization_membership_id = '$om'))
          OR (e.event_type = 'JOINED' AND e.organization_membership_id = (SELECT organization_membership_id FROM workspace_memberships WHERE id = '$wm'))$q$,
        'DO NOTHING');
      DROP EXTENSION dblink;
      COMMIT;
      SQL
      ```

      The counts it prints are the rows copied or changed. A connection error from `dblink` means the copy does not accept a connection from the server on its own socket: stop, and decide with the project owner, instead of working around it with a password on the command line.
   4. Run the block of this step again. The replay ends the old owner's episode, and exit 0 means that every scope has an active owner. A second stop names another scope: repeat from 1 for it.
   5. Two outcomes that are not a success, whatever the output says. The tool stops again at exit 3 for the same scope after a copy that printed counts: the successor's episode is not `ACTIVE` in the restored database, because it was deactivated in the lost window (the copy holds it so, or the journal deactivates it). The copy leaves the episode as it is; do not reactivate it by hand, and decide with the project owner. The copy stops with an error (a foreign key or a unique violation) and prints nothing: it changed nothing. This happens for an invitation that was sent again in the lost window (`invitations_replaces_invitation_id_fkey`), an organization promotion in the same window, a successor who left and joined again, and an account that the backup does not hold. In both cases leave the environment in maintenance and decide with the project owner.
   6. No copy (the host was lost and rebuilt) or any other error: leave the environment in maintenance and decide with the project owner. Giving a person ownership without a record of how they came to it is a grant outside the application, and is not done here.

8. **Check the result.** The lines show what happened: `restore.journals_read` (a `hiddenEntries` above 0 counts entries a delete marker hides; those older than the replay window are expected from the lifecycle rules), `restore.invalidated` (sessions, invitations, tokens and email jobs ended), `restore.replayed`, `restore.cards_purged`, `restore.attachments_verified` and `restore.anchors_verified`. Then, with the API, the worker and Caddy stopped, a read of the restored data as the project owner approved. Two things the lines do not show, both to tell the project owner before step 10:
   - A card the tool purged again (`restore.cards_purged`) gets the restore's time as its `deleted_at`, not the completion time that its entry in the deletion journal holds. The two differ by the time between that completion and the moment the tool runs, which is longer than the lost window when the outage was long.
   - An objection or a decision made in the lost window is lost with it, and a window that was already verified keeps its deadline. A finalizer that fell due while the system was down runs as soon as the worker starts in step 10, so a change or a purge that was disputed in the live system during the lost window can be finalised or authorised by it (the loss that PRD NFR-06 and ADR-0007 accept).
9. **Start the API alone and validate** (System Design §5.3 step 7): `docker compose --env-file app.env up -d --wait api`. The worker, which would run the replayed deletions, and Caddy stay stopped. The API listens on port 3000 of the host only, so the project owner reaches it through the port forward of §3.7 and checks permitted sign-in, board reads, file access, a workflow command, notifications and that a deleted card stays deleted. If a check fails, stop the API again and decide with the project owner before anything else starts.
10. **End the credentials and reopen.** `unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN`; `docker compose --env-file app.env up -d --wait worker caddy`; `systemctl start workaholyx-backup.timer`. Then §3.7 "After every release". Every person signs in again, and what was written after the backup is repeated by them (the receipts after the snapshot are lost, System Design §5.4.4 step 6).

### 3.11 Removal

The EC2 resources are removed after the environment has moved to Lightsail and the restore there is verified (§1, System Design §7.2, ADR-0008). That move has its own runbook, and each deletion is approved by name. Until then nothing in this section's scope is deleted. A stopped instance still pays for its volume and its Elastic IP.
