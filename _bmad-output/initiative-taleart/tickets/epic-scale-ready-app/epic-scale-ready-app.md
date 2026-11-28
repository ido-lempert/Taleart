---
type: epic
title: "Scale-ready app: one image, simple on-prem by default, many instances when needed"
parent: initiative-taleart
covers: []
sources: [_bmad-output/initiative-taleart/architecture-scale-deployment/architecture-scale-deployment.md]
companions: [_bmad-output/initiative-taleart/architecture-scale-deployment/architecture-scale-deployment.md]
after: []
refined: true
risk: high
---

# Scale-ready app: one image, simple on-prem by default, many instances when needed

## Description

TaleArt runs today as one API instance with media on its local disk. This epic makes the same image safe to run as several instances behind a load balancer, by putting each blocking concern (storage, credential limits, background jobs, event ingest) behind a port with a default that needs only PostgreSQL, and by adding the operability, cache headers and measurement that a scaled deployment needs. The on-prem Compose install stays as simple as it is now. The decisions are AD-18 to AD-27 in the scale-deployment spine. The AWS blueprint that deploys this image is the sibling epic `epic-aws-blueprint`, in a separate repository.

## Outcome

An operator can run two or more API instances of the same image against one PostgreSQL and one S3 bucket and get the same answers and the same protections as one instance, while an operator who sets no new variable sees no change; the figures the docs publish are backed by a benchmark run.

## Requirements

R27 (spine AD-19): every environment variable the API reads is listed in a versioned contract file with name, type, default, allowed values and the adapter it selects.
Shows it was met: an invalid value of a known variable stops start with a message naming it; an unknown variable only logs a warning; `.env.example`, the docs variable table and the Compose pass-through are generated from or checked against the contract; CI fails when code reads a variable the contract does not list.

R28 (spine AD-18): with none of the new variables set, an install behaves as before this epic: same storage, headers, migrations, jobs and limits.
Shows it was met: the existing unit and end-to-end suites pass unchanged on a default environment, and an `.env` from the previous release starts the new image.

R29 (spine AD-22): media and the SDK bundle go through an extended storage port (streaming and ranged read, `stat`, delete and list by prefix), served by streaming, with the API remaining the authority on publication.
Shows it was met: a large file is served without being held in memory; unpublished media answers 404 on every path; the sweepers and SDK builds use the port.

R30 (spine AD-23): validators and cache headers are correct on every deployment, and every cache window defaults to today's behaviour.
Shows it was met: a conditional request for unpublished media never gets a 304; the SDK bundle answers `If-None-Match` without a database lookup; with no variable set the response headers equal the previous release's; setting a window changes the headers and the docs name the longest stale time.

R31 (spine AD-22): an S3 adapter, selected by `MEDIA_STORAGE=s3`, stores media and SDK builds, and the bucket is never public.
Shows it was met: disk and S3 pass the same port contract suite against a real S3-compatible store; two instances serve the same pinned SDK build.

R32 (spine AD-25): every instance reports readiness, carries a request id through its logs, writes one access-log line per request, and stops cleanly.
Shows it was met: `/api/v1/ready` returns 503 when the database, the schema version or storage fails; every log line of a request carries its id; SIGTERM closes open MCP streams and exits 0 inside the deadline; pool size and database TLS are set by variables.

R33 (spine AD-20): the same image runs as migrate-only, web, or jobs by variable, and background work is safe with many instances.
Shows it was met: a task started with migrations off refuses to serve (not ready) on an older schema; jobs run once under their locks however many tasks have them on; the three orphan sweepers run on a schedule; environment flags apply in every role.

R34 (spine AD-21): sign-in and token guess limits hold across instances.
Shows it was met: with two instances and the PostgreSQL limiter, failed attempts counted on one are counted on the other; a store error refuses the attempt; the app refuses to start with the in-memory limiter when more than one instance is declared.

R35 (spine AD-24): event ingest goes through a sink port, and the events table can be partitioned by receive time with retention that drops whole partitions.
Shows it was met: the default sink and table behave as before; the buffered sink answers 503 with `Retry-After` at its bound; the backfill is a resumable job and the table is never unavailable; retention drops a partition and the docs state the one-month overshoot.

R36 (spine AD-27): a benchmark harness measures each deployment, and the docs build refuses any published price or capacity figure that lacks region, date, an Amazon reference link or a benchmark run id.
Shows it was met: the harness writes a result that validates against a versioned schema; the docs build fails on a figure with one of those missing.

## Constraints

- On-prem simple install: Docker Compose stays the documented default and PostgreSQL stays the only mandatory dependency (spine AD-18).
- The IaC is not in this repository and this epic adds no cloud code outside the S3 adapter (AD-26).
- Every change is on branch `feat/scale-deployment`; main is untouched until the epic is finished (owner, 2026-11-28).
- Parent decisions AD-1, AD-2, AD-9, AD-10 and AD-11 bind; AD-10's wording is corrected to the code in the partitioning story.
- Commits are under the owner's name only, with no attribution trailers (owner).
- A change that alters what an operator sees ships its docs, with real screenshots and reference tables (owner).

## Done when

- Two instances of one image, with the PostgreSQL limiter and an S3 bucket, pass a two-instance end-to-end suite: shared throttle, shared media and SDK builds, and a stale-schema task that is not admitted.
- An install with no new variable set passes the existing suites and starts from the previous release's `.env`.
- The benchmark writes a validated result, and the docs build refuses an unsourced figure.
- The scale guide, the variable table and the profile-comparison skeleton are in the docs with screenshots.

## Boundaries

- Touch point: AWS infrastructure and pricing facts — owner: epic-aws-blueprint.
- Out: Redis, a queue-backed event sink, a read replica, RDS Proxy, sharing MCP sessions, multi-region (spine Deferred).
- Must not change: the Delivery API response shapes, credential rules (AD-9), and the default on-prem Compose file's behaviour.

## References

- parent — `_bmad-output/initiative-taleart/initiative-taleart.md`
- architecture — `_bmad-output/initiative-taleart/architecture-scale-deployment/architecture-scale-deployment.md`, AD-18 to AD-27 and Deferred
- architecture — `_bmad-output/initiative-taleart/architecture-taleart/architecture-taleart.md`, AD-10, AD-11 and the Quality Targets
- audit — `_bmad-output/initiative-taleart/architecture-scale-deployment/reviews/review-adversarial.md` and `review-reality.md`

## Notes

- Decision (2026-11-28): two epics, because the infrastructure code lives in a separate repository, which is a deployment boundary (owner).
- Decision (2026-11-28): the tracer bullet is story 1, the env contract with one variable end to end; every later story adds its variables to it.
- Decision (2026-11-28): the storage port is extended in story 2, before the cache, S3 and sweeper stories, so none of them extends it differently.
- Decision (2026-11-28): the partitioning story (11) carries a plan checkpoint; the owner reviews the plan before the data move is written.
- Decision (2026-11-28): the breakdown has a refactor sweep (15) and, after it, a closing two-instance end-to-end suite (14), the owner agreeing to the suite.
- Decision (2026-11-28): R27 to R36 extend the numbering after R26.
- Open question: which S3-compatible store backs the contract suite (MinIO community edition is reported archived); settled in story 6.
- Open question: whether RDS offers PostgreSQL 18, which the parent adopted; the app must run on 16 and 18 meanwhile; settled in epic-aws-blueprint story 3.
- Decision (2026-11-28): the Dockerfile and workflow Node pin (24.10.0) is bumped to the current 24.x in story 16, ahead of the rest.
