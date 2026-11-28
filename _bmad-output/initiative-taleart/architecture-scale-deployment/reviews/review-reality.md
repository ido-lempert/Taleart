# Reality review: architecture-scale-deployment (2026-11-28)

Verdict: sound direction, but 4 commitments are wrong or unconfirmed and must change before stories are cut: AD-24 (partitioning "without a long lock", PK shape, retention semantics), AD-26/27 (trial sizing vs NFR-006 and Free Tier wording), Stack (MinIO is archived; Node pin stale; two assumptions unverified), AD-21 (UNLOGGED failover consequence not stated).

## 1. RDS PostgreSQL 16 (confirmed)
Source: AWS RDS PostgreSQL release calendar. PG 16: RDS release 20 Nov 2023, community EOL Nov 2028, RDS end of standard support 28 Feb 2029, Extended Support to 29 Feb 2032. Current minor 16.16 (26 Nov 2026). Newer majors exist (17 until 2030, 18 until 2031).
- Holds: "RDS must offer 16" is true and 16 is supported ~2 years.
- Finding (low): choosing 16 means a major upgrade falls inside the product's life; consider stating "16 minimum, 17/18 allowed" and testing the contract suite on 17 or 18. Compose image `postgres:16-alpine` is confirmed in `/docker-compose.yml`.

## 2. Free Tier (AD-26 / AD-27) (partly wrong)
Sources: AWS EC2 Free Tier usage doc, aws.amazon.com/free, Free Tier FAQ, VPC pricing.
- Confirmed: accounts created from 15 Jul 2025 get a credits plan: $100 at sign-up + up to $100 more, ends at 6 months or when credits run out, cannot be extended. Accounts before that date are on the legacy 12-month tier. AD-27's "credit allowance with end date and account-age caveat" is correct in shape.
- Finding (high, AD-26): the EC2 doc's eligible types now are t3.micro/small, t4g.micro/small, t8i.micro/small, t9g.micro/small, c7i-flex.large, m7i-flex.large. None is a 2 vCPU / 4 GB host except c7i-flex.large (2 vCPU / 4 GB, but x86 Intel flex; verify memory) and m7i-flex.large (2 vCPU / 8 GB). t3/t4g.small are 2 GB. AD-26's trial runs Caddy, API, dashboard and Postgres on one box, and NFR-006 (AD-27) says 2 vCPU, 4 GB is the floor "every profile must meet". Fix: either name the trial instance explicitly (c7i-flex.large or m7i-flex.large, not t-class) and benchmark it, or state that trial is exempt from NFR-006 and publishes its own measured figure. Do not hard-code type names in the spine; AWS changed the list in 2026 (t8i/t9g added), so read it from `describe-instance-types --filters free-tier-eligible`.
- Finding (high, AD-27): public IPv4 is $0.005 per hour per address, in use or idle (VPC pricing), about $3.65/month. No page I could reach states a free 750 h allowance for the new credits plan; the 750 h figure appears only as legacy 12-month text. Claims must not say "free IPv4"; credits cover it only while they last. UNCONFIRMED: whether credits are drawn by IPv4.
- Finding (medium): S3 "5 GB free" is documented only as legacy 12-month. For new accounts S3 is drawn from credits. UNCONFIRMED current S3 free allowance. The FAQ also contradicts itself on credit expiry (6 vs 12 months). AD-27 should link the live page and say "credits, expiry per the account's Billing console", not state a date.
- Finding (medium): the free plan is limited to "select services"; the ALB, Fargate, CloudFront, RDS availability for the `scale` profile on the free plan is UNCONFIRMED. The `scale` profile must say it needs a Paid plan.
- Price List API: a Cloudian source says time-limited Free Tier offers are not fully represented in it, so "prices generated from the Price List API" cannot cover Free Tier facts; those need the linked page by hand. Adjust AD-27.

## 3. S3 adapter (fit confirmed, gaps)
- `@aws-sdk/client-s3` and `@aws-sdk/lib-storage` 3.1179.0 are current on npm (modified 2026-11-27), engines node >=20: fits Node 24. The version pin is verified.
- Streaming: GetObject Body is a Node Readable (pipe to response; no buffer) and lib-storage `Upload` takes a stream with multipart. Standard, fits AD-22. Note: a HEAD/ETag-before-DB path (AD-23) needs HeadObject or a key-derived ETag; content-addressed keys make the latter free.
- Finding (high, AD-22/AD-18): since v3.729.0 (Jan 2025) the SDK sends a default CRC32 checksum on uploads, which broke several S3-compatible stores. The documented fix is `requestChecksumCalculation: 'WHEN_REQUIRED'` (and `responseChecksumValidation`). An issue reports DeleteObjects still sending a CRC header under WHEN_REQUIRED. The spine says nothing; add both settings to the S3 adapter when `S3_ENDPOINT` is set and cover DeleteObjects in the contract suite. UNCONFIRMED against MinIO releases; the contract suite is the only proof.
- `forcePathStyle: true` is needed for MinIO/custom endpoints (standard SDK option, not verified here against a live MinIO). Make it automatic when `S3_ENDPOINT` is set, or add `S3_FORCE_PATH_STYLE` to the contract.
- Finding (high, Stack/AD-18): MinIO community edition is in maintenance mode (Dec 2025) and its repo is archived (Feb/Apr 2026; sources disagree on the date); official community Docker images are no longer published; unpatched CVEs are reported. "MinIO latest stable at the first story" is therefore not a pin. Fix: choose the contract-test backend explicitly (a pinned image digest, or SeaweedFS / Garage / S3Proxy-style alternative, or LocalStack) and record why; keep the suite backend-agnostic so the backend can change. This is from third-party blogs; verify on github.com/minio/minio.

## 4. autocannon and prom-client (current; "[ASSUMPTION]" can be partly closed)
- autocannon 9.0.0 published 2026-11-06 (previous 8.0.0 Oct 2024): maintained. Node engines not listed in metadata; run it on Node 24 once.
- prom-client 15.1.3 is the latest, published 2024-06-27; npm metadata touched 2026-08-25. No release in 29 months. Not abandoned evidence by itself, but "maintained" is unconfirmed; GitHub commit activity could not be fetched (zsh glob error on my side, not checked). Fit check still needed. Alternative to note: `prom-client` is the de-facto client; if it goes stale the `/metrics` text format is simple enough to hand-roll for the few counters AD-25 needs.
- Both remain correctly marked `[ASSUMPTION]`; only the "current" part is now verified.

## 5. UNLOGGED limiter (AD-21) (behaviour confirmed, consequence missing)
- PostgreSQL 16 docs: unlogged tables are truncated after a crash or unclean shutdown, are not replicated to standbys, and their indexes are unlogged too.
- AWS RDS docs: the truncation happens in any crash recovery, including Multi-AZ failover, point-in-time restore and major-version upgrade. On Aurora docs, readers cannot read unlogged tables ("cannot access temporary or unlogged relations during recovery"); not confirmed for RDS read replicas, but the same PostgreSQL rule applies to any standby.
- Finding (medium, AD-21): the spine never states that every RDS failover or maintenance restart wipes all limiter counters, so an attacker gets a fresh allowance after each failover. That is acceptable for a rate limiter but must be stated as the loss bound, with these implications: (a) the limiter is writer-only, never routed to a read replica or RDS Proxy read endpoint; (b) the expiry sweep is part of the table design (no WAL, so no replication lag problem, but also no recovery); (c) add a `LIMITER_STORE` failure mode: on query error, fail closed for sign-in (or fail open with a log) is a decision the spine must make. Also an UNLOGGED table needs `CREATE UNLOGGED TABLE IF NOT EXISTS` in the idempotent migration and the contract suite should test truncation as "reset", not "corrupt".

## 6. Partitioning (AD-24) (the claim is wrong as written)
Verified in PostgreSQL 16 docs and the repo (`libs/server/analytics/src/lib/migration.ts`).
- "It is not possible to turn a regular table into a partitioned table." So "a forward migration that moves existing rows without a long lock" has to be one of: (A) create a new partitioned table, copy in batches, then swap names in a short transaction (needs a write pause or dual write for the tail); or (B) `ATTACH PARTITION` the existing table as one partition, which takes only SHARE UPDATE EXCLUSIVE on the parent, but needs a matching CHECK constraint added first (`ADD CONSTRAINT ... NOT VALID` then `VALIDATE` to avoid an ACCESS EXCLUSIVE scan).
- Finding (high, AD-24): the existing table is `id bigserial PRIMARY KEY` and the partition key is `at`. A primary key or unique constraint on a partitioned table must include all partition-key columns, so the key must become `(id, at)` (or be dropped). Nothing in the repo references events by id alone (checked: only ingest, metrics, retention, migration and specs mention `analytics_events`), but the spine must state the key change. Attaching the old table as one partition also leaves one huge partition with up to 400 days of data that retention cannot drop until the whole range is old; option A (copy by month) or splitting by `INSERT ... SELECT` per month is the real approach, run as a job, not inside the start-up migration. A "forward-only" migration that copies hundreds of millions of rows at API start contradicts AD-20 (migrate task before rollout); it needs a batched, resumable job.
- Finding (medium): the migration style is `CREATE TABLE IF NOT EXISTS` run at every start; there is no migration ledger. A conversion that is not idempotent (rename, swap) needs a ledger or state check; the spine should say so.
- Finding (medium): partitions must be created ahead of time (a job in AD-20's runner creating next month's), with a DEFAULT partition as safety net; otherwise inserts fail at month turn. Not mentioned.
- Finding (medium): retention semantics change. Today `purgeAnalyticsEvents` deletes rows older than 400 days exactly (`retention.ts`); dropping whole monthly partitions keeps up to ~30 extra days. If the 400 days is a privacy promise, drop-only is a regression; say "at least 400 days, at most 431" or keep a row delete for the boundary partition. `DROP`/`DETACH` takes ACCESS EXCLUSIVE on the parent; use `DETACH PARTITION ... CONCURRENTLY` then drop (PG 14+, so fine on 16).
- The foreign key `project_id REFERENCES projects(id)` is allowed on a partitioned child side; no issue found. The three secondary indexes become per-partition indexes (`CREATE INDEX` on the parent), fine; queries filtering on `zone_id, at` benefit from pruning.

## 7. Node and Dockerfile (AD stack) (stale pin)
- `Dockerfile` has `ARG NODE_VERSION=24.10.0` (verified), matching the spine's text.
- nodejs.org previous-releases: Node 24 is LTS, latest 24.22.3 (the local machine runs 24.22.3). Node 22 is LTS, Node 20 is EOL.
- Finding (medium): 24.10.0 is about 12 patch releases behind and has missed security fixes. A spine that targets a public blueprint should not pin a stale patch. Fix: bump the Dockerfile arg to the current 24.x at the first story, and write the spine as "Node 24 LTS (Dockerfile NODE_VERSION, kept on the latest 24.x)". The AWS SDK needs >=20, so no conflict. I did not check the image tag exists for `node:24.22.3-alpine`.

## Other repo checks
- AD-20 says "advisory lock exists": confirmed for migrations (`apps/api/src/db.ts`: `pg_advisory_lock(hashtextextended('taleart:migrations',0))`) and tale media continuation. Orphan sweepers "have no caller today": not verified in code (grep found orphan/sweep terms only in tales lib files); treat as asserted.
- Retention today runs "daily by the API process" (`retention.ts` comment), so AD-20's jobs flag is a real change, not a rename.
- AD-23 "30 s public-answer caches" in Deferred: not verified in code.

## Unconfirmed list (needs an owner)
1. Current S3 allowance and IPv4 treatment for new-plan accounts.
2. Which services the free plan excludes (ALB, Fargate, CloudFront, RDS).
3. MinIO checksum behaviour with SDK 3.1179.0 (contract suite must prove it).
4. prom-client maintenance status.
5. RDS read replica behaviour for unlogged tables (PostgreSQL rule applies; AWS RDS text not found).
6. Orphan sweepers and 30 s cache claims in the repo.
