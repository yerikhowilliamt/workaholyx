# Deployment

**Status:** the environment described here does not exist yet. Section 1 is the target. Section 2 is the cost estimate, approved by the project owner on 2026-10-19. That approval does not approve creating any AWS resource, buying the domain or changing the account: each of those is approved by name before it is done. The runbook (console steps, host bootstrap, deploy, rollback, verification) is added before provisioning.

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
| Attachments | Private S3 bucket in the same region: Block Public Access on, bucket-owner-enforced ownership, SSE-S3, no versioning. The instance role gets only `s3:ListBucket` on it until attachments are built |
| Secrets | SSM Parameter Store `SecureString` under `/workaholyx/ec2/` (database password, registry read token), rendered on the host into a root-only (`0600`) env file. No secret in the repository |
| Instance metadata | IMDSv2 required, hop limit 2, so containers use the instance role instead of static keys |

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
- No email provider and no Mailpit.
- Every AWS resource is tagged `project=workaholyx` and `environment=ec2`.
- Every resource created, every spend and every command run against the environment needs the project owner's approval first. Approving this estimate does not approve them.
- Not part of this environment yet: the frontend, Redis, backups and the deletion journal, an email provider, cookies and rate limits, CloudWatch Logs.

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
| 4 | EBS snapshots | None in DT1 (backups start with the backup phase) | USD 0.05 / GB-month | 0 |
| 5 | Surplus burstable CPU | Credits set to `standard`: the instance is throttled to baseline instead of buying surplus credits | (USD 0.04 / vCPU-h in `unlimited`) | 0 |
| 6 | S3 attachment and retained-file storage | No object is stored before attachments are built | USD 0.025 / GB-month | 0 |
| 7 | S3 backup storage | No backups in DT1 | USD 0.025 / GB-month | 0 |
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

These are zero in DT1 and are re-estimated when their phase deploys: attachment storage and requests (attachments phase), backup storage, snapshots and the deletion journal (retention and backup phase), the email provider (identity phase), and Redis (realtime phase, on the same host). With test data only, attachment and backup storage stay at cents per month.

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
