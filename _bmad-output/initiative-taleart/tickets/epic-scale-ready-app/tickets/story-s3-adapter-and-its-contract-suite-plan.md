---
title: 'S3 adapter and its contract suite'
type: 'feature'
ticket: '6'
created: '2026-11-28'
status: 'built'
baseline_revision: 'c250a71af5ac702af3d77f24b0aa4bd4396a3c4b'
route: 'full'
route_source: 'auto'
risk: 'high'
review: 'quick'
review_source: 'auto'
lenses_ran: ['general-purpose adversarial read']
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Media can live only on the local disk, so several API instances cannot share it (R29, R31).

**Approach:** `MEDIA_STORAGE=s3` selects an S3 adapter for the MediaStorage port (AD-22) built on `@aws-sdk/client-s3` and `@aws-sdk/lib-storage`; disk stays the default; the disk and S3 adapters pass one contract suite against a pinned S3-compatible store run in Docker.

## Boundaries & Constraints

**Always:** the bucket is never public and the API decides publication then streams; with `S3_ENDPOINT` set use path-style addressing and WHEN_REQUIRED request checksum and response validation; `MEDIA_STORAGE` unset behaves as before; every new variable is in `deploy/contract/env-contract.json`; the S3 specs skip cleanly without a backend.

**Never:** cloud SDK code outside the adapter; the SDK-builds store (story 14.7); touching 14.3 or 14.10 files; a TaleArt variable for AWS credentials.

## Decisions (autonomous run, 2026-11-28)

- Test backend: Garage v2.6.0 pinned by index digest `sha256:4b5a318f...`. MinIO community is archived and unpatched; LocalStack now needs an account token (free image gone, community repo archived). Garage is maintained, small, and has no auth wall.
- AWS credentials: no TaleArt variable; the standard AWS chain (env, profile, instance/task/pod role). Documented in the contract description and deploy README.
- The cloud SDK loads by dynamic import only when `MEDIA_STORAGE=s3`; the factory `mediaStorageFromEnv` lives in the storage lib so `main.ts` changes by two lines.
- The S3 spec runs only when `S3_TEST_ENDPOINT` is set (unset: skipped with a message naming the start command); set but unreachable fails, so CI cannot hide a dead backend.
- The 404 rule is proven by an API spec that mounts the public media router over the S3 adapter (publication mocked at the database lookup) and an unsigned bucket request.

</frozen-after-approval>

## Code Map

- `libs/server/storage/src/lib/s3-storage.ts` -- the adapter and `s3ClientConfig`
- `libs/server/storage/src/lib/storage-keys.ts` -- key and prefix checks equal to the disk rules
- `libs/server/storage/src/lib/media-storage-config.ts` -- `mediaStorageFromEnv`, exported from `index.ts`
- `libs/server/storage/src/lib/s3-storage.spec.ts`, `s3-storage.unit.spec.ts` -- contract suite on S3 plus 1,001-object delete, 12 MB multipart, prefix isolation; unit checks without a store
- `libs/server/storage/test-backend/{start.sh,garage.toml}` -- one-command pinned backend
- `apps/api/src/http/public-media-s3.spec.ts` -- unpublished media 404 and private bucket on S3
- `apps/api/src/main.ts`, `deploy/contract/env-contract.json`, `docker-compose.yml`, `deploy/README.md`, `.env.example` -- wiring and contract

## Tasks & Acceptance

**Execution:**
- [x] adapter, key checks, factory, wiring, contract entries, compose passthrough, docs row, test backend, specs

**Acceptance Criteria:**
- Given a running Garage, when the storage specs run, then disk and S3 pass the same port contract suite.
- Given no backend, when `nx test server-storage` runs, then the S3 specs are skipped with a message and the run is green.
- Given S3 selected and media unpublished, when it is requested publicly, then the answer is 404 although the object is in the bucket.

## Implementation Notes

Implemented directly by the main agent rather than a coding subagent (the spec of the port and the adapter were small and tightly coupled). Streaming GetObject and multipart Upload verified on Node 24.22.3 against Garage. SDK version 3.1179.0 is current on npm. No CI workflow in the repo runs tests, so the Docker backend step is not wired into CI here.

## Plan Change Log

## Review Triage Log

Quick review (one independent reader, 2026-11-28): 10 findings.
- Patched: NoSuchBucket read as a missing key (now surfaces); ranged read without a parseable Content-Range now destroys the body and throws (InvalidStorageRangeError for an empty object); safe-integer range check; folder markers and unusable keys no longer listed; S3_PREFIX validated; endpoint credentials stripped from the log line.
- Deferred, low: 1024-byte key cap error is the raw SDK error; deleteByPrefix gives no partial count when a later batch fails; get() buffers the whole object (same as disk).
- Open to confirm on the target store: ranged read of an empty object (Garage answers 416, matching disk).
