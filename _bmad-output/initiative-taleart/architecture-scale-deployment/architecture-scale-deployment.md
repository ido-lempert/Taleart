---
name: 'TaleArt scale-ready deployment'
type: architecture-spine
purpose: build-substrate
altitude: feature
paradigm: 'ports and adapters selected by configuration, one image with process roles'
scope: 'How one TaleArt codebase and image runs both as the simple on-prem Compose install and as a horizontally scaled AWS deployment, and what the separate IaC repository may rely on'
status: final
created: '2026-11-28'
updated: '2026-12-07'
binds: [AD-1, AD-2, AD-9, AD-10, AD-11, NFR-006]
sources:
  - _bmad-output/initiative-taleart/architecture-taleart/architecture-taleart.md
---

# Architecture Spine — TaleArt scale-ready deployment

## Design Paradigm

**Ports and adapters selected by configuration.** Every concern that blocks a second API instance (storage, shared limiter state, background jobs, event ingest) sits behind a port with a **zero-dependency default adapter**, which is today's behaviour. A scale adapter is chosen only by an environment variable. One image runs everywhere; what a container does is set by **process roles** (migrate, serve, jobs), not by a different build.

| Layer | Lives in |
| --- | --- |
| Ports and default adapters | `libs/server/<module>` (storage, access limiter, analytics sink, jobs) |
| Scale adapters (S3, buffered sink) | the same module, next to the default, behind the same port |
| Environment contract | `deploy/contract/env-contract.json` in this repository |
| Benchmark harness and fixtures | `apps/bench` in this repository |
| Infrastructure as code (profiles `trial`, `scale`) | **a separate repository**, published as a blueprint |

## Inherited Invariants

| Inherited | From parent | Binds here |
| --- | --- | --- |
| AD-1 | architecture-taleart | One API codebase and one PostgreSQL database. Scaling adds instances of the same modular monolith, never services. |
| AD-2 | architecture-taleart | Both API surfaces and their credential rules do not change per environment. |
| AD-9 | architecture-taleart | `TALEART_SECRET_KEY` stays the one key for provider secrets; the deployment supplies it, the app never reads a secret store directly. |
| AD-10 | architecture-taleart | Events stay append-only rows in the analytics module; only the write path and the table layout change (AD-24). |
| AD-11 | architecture-taleart | The storage port and the "unpublished media answers 404" rule hold; AD-22 adds an adapter and fixes who stays the authority. |
| Config convention | architecture-taleart | "Environment variables only" holds; AD-19 adds a machine-readable contract of them. |
| Migration convention | architecture-taleart | "One runner at API start" is **amended** by AD-20 (a role switch; default unchanged). |
| NFR-006 | architecture-taleart | Delivery p95 ≤ 300 ms at 50 requests/s on a 2 vCPU, 4 GB host is the floor every profile must meet (AD-27). |

## Invariants & Rules

```mermaid
flowchart TD
  domain[libs/server modules] --> port[port: storage, limiter store, event sink, job runner]
  port --> def[default adapter: disk, in-process, direct insert]
  port --> scale[scale adapter: S3, Postgres limiter, buffered sink]
  env[env-contract.json] -. selects .-> port
  app[this repo: image + contract + bench] --> iac[IaC repo: profiles]
  iac -. only env vars named in the contract .-> app
```

A module never imports an adapter; it asks the port. The IaC repository depends on the image and the contract, and the app repository never depends on the IaC repository.

### AD-18 — Adapters are chosen by configuration, and the default is today's behaviour

- **Binds:** storage, access, analytics, jobs
- **Prevents:** a scale feature forcing a new mandatory dependency on the on-prem install, and two adapters behaving differently to a client.
- **Rule:** Every scale concern is a port with a default adapter that needs nothing beyond PostgreSQL and the local disk. A scale adapter is selected by one explicit variable (`MEDIA_STORAGE=s3`, `LIMITER_STORE=postgres`, `EVENT_SINK=buffered`). With no variable set, an install behaves as before this spine. PostgreSQL is the only mandatory dependency; no AD here may require Redis, a queue or an object store to start. Each port has one **contract test suite** that every adapter must pass, run in CI against a real backing service (an S3-compatible store for S3).

### AD-19 — The environment contract is a versioned file

- **Binds:** all configuration, the IaC repository, the docs
- **Prevents:** the app repository and the IaC repository drifting apart, and an env var existing only in code.
- **Rule:** `deploy/contract/env-contract.json` lists every environment variable: name, type, default, allowed values, the adapter it selects, and whether it is secret. It carries its own semantic version, independent of the app version, and the app release notes state it. The API validates its environment against the contract at start: an invalid value of a known variable stops start with a message naming the variable; an unknown variable only logs a warning. `.env.example`, the docs variable table and the IaC repository's variable list are generated from or checked against this file. The IaC repository pins a contract version and may set only variables the contract names.

### AD-20 — Process roles: migrate, serve, jobs

- **Binds:** startup, deploy, jobs
- **Prevents:** every task running every migration and every daily job, and a rolling deploy racing a schema change.
- **Rule:** The same image takes `TALEART_MIGRATE` = `auto` (default: migrate at start, serialized by the existing advisory lock), `only` (migrate, write the schema version, then exit 0 without listening or running jobs; a failure exits non-zero), or `off` (never migrate), and `TALEART_JOBS` = `on` (default) or `off`. Environment-derived runtime flags (such as `TALE_MEDIA_MIGRATION`) are applied at start in **every** role, before any migration, never only inside the migration step. Background work (analytics retention, orphan media sweepers, tale media migration continuation; partition creation joins with AD-24) runs only when jobs are `on`, each job under its own PostgreSQL advisory lock (a try-lock: a holder elsewhere means skip), so `on` is safe with any number of instances and `off` is how a web-only task is declared. The three orphan sweepers are scheduled by this job runner (they had no caller before), selected by `TALEART_SWEEP` = `dry-run` (default: log how many files would be removed, so an install with no variable set deletes nothing new), `on` (delete; a scale deployment sets it) or `off` (never scheduled), every `TALEART_SWEEP_INTERVAL_HOURS` (24); retention runs at start, and the first run of each sweeper comes within five minutes of the start. A scale deployment runs one `only` task before the rollout and starts web tasks with `off`. The database holds a **schema version** row (table `taleart_schema_version`, one row) written by the migrate role at the end of its run: an integer constant of the release, raised by hand with any change to a module's migration steps (a spec fails when a step is added, removed or renamed), and never lowered by an older release. A task started with `off` compares the row with the version it needs and runs with a newer one. When the row is older or missing it does not crash: it listens, `/api/v1/ready` answers 503 naming `schema` (AD-25), every other route answers 503 with `Retry-After`, and no job starts, until the migrate task finishes; a rolling deploy therefore never routes to it and the old tasks keep serving. Migrations stay forward-only and each release must run against the previous release's code (expand, then contract); the existing `TALE_MEDIA_MIGRATION` off-then-on ordering is part of the runbook (scale guide, rolling deploy). A long data move (AD-24's backfill) is a resumable job under the job runner, never a start-up migration. **Amends** the parent convention "one runner at API start".

### AD-21 — Limiter state: security limits are shared, rate limits are per instance

- **Binds:** access, delivery, public reads
- **Prevents:** N instances multiplying a sign-in guess allowance by N, and a hot-path limiter turning into a database write per request.
- **Rule:** Limits that guard a credential (password sign-in, API-token failures, the sign-in address limits, provider login; no invitation or reset-token limiter exists today) go through an **async** `LimiterStore` port. `LIMITER_STORE=memory` is the default; `postgres` uses an `UNLOGGED` table with an atomic upsert of a **fixed-window failure counter** keyed by limiter name and address, with expiry (the in-memory token bucket is replaced by the same counter semantics behind the port so both adapters answer alike). Only **failed** attempts add to a counter. A successful attempt clears its key's failures only when the key has some (one read, a delete only when a counter exists), so today's "a success clears the failures" behaviour holds and the common success path never writes; a read never writes, and a write is skipped once a key is already over its limit. The store is read and written on the primary only. `UNLOGGED` data is lost on a crash and on a Multi-AZ failover, so counters reset then; the docs state that loss bound. On a store error the credential limiters **fail closed** (the attempt is refused with 503), because sign-in already depends on the same database. When more than one instance can run (`TALEART_INSTANCES` > 1, declared by the deployment (honour system, no instance registry)) the app **refuses to start with `memory`** for these limiters. Delivery and public-read rate limits stay in process by default and are documented as per-instance; the `scale` profile enforces the shared ceiling at the edge. No limiter stores more than the address key, a counter and an expiry.

### AD-22 — Object storage keeps the API as the authority on publication

- **Binds:** media, SDK builds, CDN
- **Prevents:** unpublished media becoming public through a bucket or CDN rule, media and SDK builds that differ between instances, and the whole file buffered in memory per request.
- **Rule:** `MEDIA_STORAGE=s3` adds an S3 adapter for the storage port (AD-11), with `S3_BUCKET`, `S3_REGION`, optional `S3_ENDPOINT` (S3-compatible stores) and `S3_PREFIX`. The port is **extended once, in one change, before any adapter story**: streaming read, ranged read, `stat` (size and validator), delete, delete-by-prefix and list-by-prefix; the sweepers and the SDK builds use the port instead of disk paths. When `S3_ENDPOINT` is set the adapter uses path-style addressing and sets the SDK's request checksum and response validation to `WHEN_REQUIRED`, so compatible stores work. The bucket is **never public**. Public media URLs stay `…/media/<key>` on the API; the API decides publication, then **streams** the object (no full-file buffer, for the disk adapter too). A CDN may cache these responses; the real revocation window is `MEDIA_CACHE_SECONDS` + its stale-while-revalidate + the existing 30 s in-process publication cache, and the docs state that sum. Pinned SDK builds and the SDK bundle use the same port under a `sdk-builds/` key prefix; an instance's local copy is a cache only and any instance can rebuild it from the store. The disk adapter stays the default and keeps its temp-then-rename writes.

### AD-23 — HTTP validators and cache headers are the same on every deployment

- **Binds:** delivery, media, SDK bundle
- **Prevents:** a CDN-only caching story that on-prem users never get, and a 304 that still costs a database query.
- **Rule:** Every cache window defaults to **today's behaviour (0)**; a deployment raises it with a variable, so an install with no variable set does not change. The SDK bundle (content-addressed) sends a strong `ETag` and answers `If-None-Match` without a database lookup. **Public media answers `If-None-Match` only after the publication check** (the existing 30 s in-process cache keeps that check cheap), so an unpublished file never gets a 304. Media responses carry `Cache-Control: public, max-age=<MEDIA_CACHE_SECONDS>, stale-while-revalidate=<same>` when the window is above 0. `GET /zone` for a request with no viewer identity may carry `Cache-Control: public, max-age=<DELIVERY_CACHE_SECONDS>` with a revision-based `ETag`; a request that carries an external user id stays `private, no-store`. The site key in `Authorization` is the project's, not a viewer's, and is in `Vary`, so a keyed request with no external user id may be cached `public`; a revoked key can then be served from a shared cache for up to `DELIVERY_CACHE_SECONDS`, and the variable's description says so. A scheduled start or end is computed at read time, so `DELIVERY_CACHE_SECONDS` is documented as the longest a visitor can see a stale placement. Compression is the proxy's job on every profile.

### AD-24 — Event ingest has a sink port and the table is partitioned by time

- **Binds:** analytics (AD-10), retention
- **Prevents:** three database round trips per beacon at volume, and retention that deletes row by row from a large table.
- **Rule:** Ingest writes through an `EventSink` port. `EVENT_SINK=direct` (default) is today's synchronous batched insert. `buffered` batches in process and flushes by size or time, with a documented loss bound on a hard kill, and never accepts more than `EVENT_BUFFER_MAX` before answering 503 with `Retry-After`. The events table is **range-partitioned by month on the server's receive time** (`received_at`, never the client's `at`), with primary key `(id, received_at)` and a **default partition** as the safety net. A table cannot be converted in place: a new partitioned table is created, existing rows are copied by a **batched, resumable job** (AD-20) and a short rename swap finishes it; on-prem installs may keep the plain table (`EVENT_PARTITIONING=off`, default) until they opt in. The jobs role keeps the current month and the next three partitions, and web tasks with jobs off never need to. Retention detaches (plain `DETACH PARTITION` under a short `lock_timeout` with retries, because PostgreSQL does not allow `DETACH CONCURRENTLY` on a table with a DEFAULT partition) and drops whole partitions, so a row lives at least 400 and at most about 431 days; the docs state that bound for installs that turn partitioning on, and the boundary partition is not trimmed by row delete. The partitioned table is opt-in (`EVENT_PARTITIONING=on`); after the swap the old table is kept until the operator drops it. A queue-backed sink is deferred. The event's names and meaning do not change (AD-10); the parent AD-10 wording is corrected to the code's field names in story 14.11 (`received_at` already existed since the analytics epic; no column is added). "The row shape does not change" is true for the columns and false for the key, which becomes `(id, received_at)`. Built 2026-11-28: partition maintenance runs in the job `analytics-partitions`, the move is `backfillStep` in `libs/server/analytics` under the shared advisory lock `analytics-layout`.

### AD-25 — Operability baseline every instance carries

- **Binds:** api, dashboard server, deploy
- **Prevents:** a load balancer sending traffic to an instance without a database, an incident without a request trail, and a deploy killed by open streams.
- **Rule:** The API exposes `/api/v1/health` (liveness, no dependencies; exists today) and `/api/v1/ready` (database `SELECT 1`, the schema version of AD-20 and a storage probe; 503 when any fails); both paths are pinned in the env contract. Every request gets an id (`X-Request-Id`, accepted from the proxy or generated) that appears in every log line and in the response. One JSON access-log line per request, with route, status and duration. `/metrics` (Prometheus text) is off by default, enabled by `TALEART_METRICS=on` and protected by a token. On SIGTERM the process stops accepting, closes open MCP SSE streams, drains, and exits 0 inside `SHUTDOWN_DEADLINE_MS`. `DATABASE_POOL_MAX` stays the pool bound and the contract documents the sum rule (instances × pool ≤ database connections). Database TLS is set through `DATABASE_URL` (`sslmode`), and `DATABASE_SSL_CA` adds a custom root. `TRUST_PROXY` is documented as the hop count per profile.

### AD-26 — Profiles and the boundary with the IaC repository

- **Binds:** IaC repository, docs
- **Prevents:** the blueprint patching the app, a trial that bills like production, and two profiles that need different images.
- **Rule:** The blueprint ships two profiles from one contract. **`trial`**: one EC2 instance running the Compose file (which passes through **every variable in the contract**, checked by the AD-19 generator), media on S3, no load balancer and no NAT gateway. The instance type is chosen at apply time from what the account's plan allows (read from the AWS CLI, never hard-coded) and recorded in `profile-facts.json` with its **measured** capacity (until then the docs publish estimates under AD-27); NFR-006's 2 vCPU, 4 GB floor is claimed for `scale` and for the trial only when its benchmark run shows it. **`scale`**: Fargate API tasks (at least two), a dashboard task, RDS PostgreSQL, S3, CloudFront, with sizing as variables; it is documented as needing a **Paid plan** until the Free Tier page confirms coverage. **RDS Proxy is not used** while the migration and media locks are session advisory locks. Both profiles run **the same image tag** and set only variables named in the contract. Moving from `trial` to `scale` is a re-apply plus `pg_dump`/restore; media is already in S3. Every profile ships a one-command teardown and states its monthly estimate (including the public IPv4 charge) before apply. The IaC repository is plain Terraform/OpenTofu; Torque governs it as a blueprint. The app repository contains no cloud SDK code outside the S3 adapter and no IaC.

### AD-27 — Every published figure has provenance, and says whether it is measured or an estimate

- **Binds:** docs, bench, IaC repository
- **Prevents:** a capacity or price claim nobody can reproduce, an estimate read as a measurement, and a price that is a typo.
- **Rule:** `apps/bench` holds one fixed scenario (seeded data, a fixed zone count, 95% delivery reads, 5% beacons) and writes a result file with app version, contract version, profile, region, instance sizes, requests/s at p95 ≤ 300 ms (NFR-006), and CPU and database headroom. It runs against its **own database** whose name ends in `_bench`, never a `_test` or production one. The result file and `profile-facts.json` have **versioned JSON Schemas owned by this repository** (`deploy/contract/schemas/`). The IaC repository runs the bench after apply and publishes `profile-facts.json`. Free Tier facts are linked to the AWS Free Tier page and its date (they are not in the Price List API); prices come from the Price List API. The docs build reads that file and **refuses to build** a price or capacity figure that lacks: the **region**, the **date verified**, a **link to the Amazon reference page** (pricing, Price List API or Free Tier page, never an aggregator) and, for a measured capacity, the **benchmark run id**. Prices are generated from the AWS Price List API, never typed. **Amended 2026-12-07 (owner):** every figure is either `measured` or `estimate`. A `measured` figure is as above and needs a benchmark run id (a figure that names no kind is `measured`). An `estimate` needs the **region**, the **date**, an **Amazon reference link per price line** (with the price list's publication date) and a **written list of assumptions**; it has **no run id**, and the docs show it with the word **Estimate** everywhere it appears, under a banner saying it was not measured on a deployment. Estimates are never described as measured or verified. A capacity estimate is an assumption derived from a design target, never a benchmark: it states its basis and every input of its viewer formula (the docs build checks the arithmetic), and where no figure can be justified in one sentence it says "not assumed". The schema is `profile-facts.schema.json` 1.1.0; 1.0.0 files stay valid. Until the profiles are verified in a real account, the app repository holds the estimate files itself; a measured file from the IaC repository replaces them. "User" in capacity tables means a monthly active viewer; editors are counted separately. The Free Tier is described as a credit allowance with its end date and the account-age caveat, linked to the AWS Free Tier page.

## Consistency Conventions

| Concern | Convention |
| --- | --- |
| Adapter selection variables | `UPPER_SNAKE`, one per port (`MEDIA_STORAGE`, `LIMITER_STORE`, `EVENT_SINK`); values lower-case words |
| New env vars | Added to `env-contract.json` in the same change; no variable without a contract entry |
| Role variables | `TALEART_MIGRATE`, `TALEART_JOBS`, `TALEART_METRICS`, `TALEART_INSTANCES` |
| Cache windows | Seconds, named `<THING>_CACHE_SECONDS` |
| Logging | JSON to stdout, one line per event, always with `requestId` |
| Docs figures | Measured: region, date, source link, run id. Estimate: region, date, source link, assumptions, labelled Estimate. Generated, not typed |
| Tests | Port contract suites run per adapter; the bench runs against its own database ending in `_bench` |

## Stack

| Name | Version |
| --- | --- |
| Node.js | latest 24.x LTS (parent: 24 LTS adopted); Dockerfile pin 24.10.0 is stale and is bumped in the first story |
| PostgreSQL | 18 adopted by the parent; the compose image runs 16 today and RDS supports 16 (standard support to 2029-02); RDS support for 18 is `[ASSUMPTION]` until checked at the first story, and the app must run on both |
| Caddy | 2 (on-prem proxy; not part of the `scale` profile) |
| `@aws-sdk/client-s3`, `@aws-sdk/lib-storage` | 3.1179.0 (npm, 2026-11-28) |
| autocannon (bench) | 9.0.0 (npm, 2026-11-28) `[ASSUMPTION]` pending a fit check against the seeded scenario |
| prom-client (metrics) | 15.1.3 (npm, 2026-11-28); npm marks it deprecated in favour of `@prometheus-io/client` (0.16.1, pre-1.0): kept until the successor reaches 1.0 |
| S3-compatible contract-test backend | pinned by digest at the first S3 story; MinIO community edition is reported archived, so Garage or LocalStack are the candidates `[ASSUMPTION]` |
| AWS target services | ECS Fargate, RDS PostgreSQL, S3, CloudFront, EC2 (trial only) |

## Structural Seed

```mermaid
flowchart LR
  subgraph trial[Profile: trial]
    ec2[EC2 + unchanged Compose: caddy, api, dashboard, postgres] --> s3a[(S3)]
  end
  subgraph scale[Profile: scale]
    cf[CloudFront] --> alb[ALB]
    alb --> api[API tasks x2+]
    alb --> dash[Dashboard task]
    api --> rds[(RDS PostgreSQL)]
    api --> s3b[(S3)]
    mig[one-off migrate task] --> rds
    jobs[jobs task] --> rds
  end
  onprem[On-prem Compose, defaults only]
```

```text
deploy/contract/env-contract.json   # AD-19
apps/bench/                         # AD-27
libs/server/storage/                # + s3 adapter, contract suite
libs/server/access/                 # + LimiterStore port, postgres adapter
libs/server/analytics/              # + EventSink port, partitions
apps/api/src/http/                  # ready, request id, access log, metrics
```

## Capability → Architecture Map

| Area | Lives in | Governed by |
| --- | --- | --- |
| Media and SDK builds off local disk | `libs/server/storage`, `apps/api` sdk and media routers | AD-18, AD-22 |
| Cache headers and validators | public media router, delivery router | AD-23 |
| Shared sign-in limits | `libs/server/access` | AD-21 |
| Migration and job roles, sweepers | `apps/api` main, db startup, jobs | AD-20 |
| Analytics write path and retention | `libs/server/analytics` | AD-24 |
| Readiness, request ids, metrics, shutdown | `apps/api` | AD-25 |
| Env contract | `deploy/contract` | AD-19 |
| Profiles and blueprint | IaC repository | AD-26 |
| Capacity and price tables in docs | `apps/docs`, `apps/bench`, IaC `profile-facts.json` | AD-27 |

## Deferred

- **Redis limiter and cache:** only if a measurement shows the PostgreSQL limiter or per-instance delivery limits fail a target.
- **Queue-backed event sink (SQS/Kinesis):** after the buffered sink's loss bound is judged too weak.
- **Read replica:** the app needs a read/write split first; delivery reads are the candidate.
- **RDS Proxy:** needs the migration and media locks moved off session advisory locks (or a direct connection for them) first.
- **MCP session sharing:** MCP over SSE keeps in-memory sessions; a scale deployment runs sticky sessions or turns MCP off. Revisit when MCP is a production feature.
- **Multi-region and disaster recovery:** a single region; backups follow the self-hosting guide.
- **Other clouds:** the contract and ports are cloud-neutral; no other blueprint is planned.
- **Cross-instance cache staleness:** the 30 s public-answer caches (media, fonts) are accepted and documented; revisit if revocation needs to be immediate.
