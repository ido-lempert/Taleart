---
title: 'SDK builds on the storage port'
type: 'feature'
ticket: '7'
created: '2026-11-28'
status: 'built'
baseline_revision: 'b94c86567e32425702b1d27fea0eb8609d532f3c'
route: 'full'
route_source: 'pinned'
risk: 'medium'
review: 'quick'
review_source: 'pinned'
lenses_ran: [quick]
review_loop_iteration: 0
context:
  - '{project-root}/_bmad-output/initiative-taleart/architecture-scale-deployment/architecture-scale-deployment.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** `main.ts` always builds the pinned SDK builds store as `new LocalDiskStorage(SDK_BUILDS_DIR)`, so with `MEDIA_STORAGE=s3` each instance still keeps builds on its own disk: an instance restarted with an empty folder (or a new one) answers 404 for a pinned `/sdk/v1/taleart.<hash>.js` that another instance still serves (R31, AD-22).

**Approach:** With `MEDIA_STORAGE=s3` the builds go through the same S3 store as media under the key prefix `sdk-builds/` (inside the bucket and `S3_PREFIX`), using the existing `sdkBuilds(store, keep, warn, prefix)`; the instance's in-memory read cache is the only local copy. With `MEDIA_STORAGE` unset or `disk`, nothing changes (R28).

**Always:** Disk mode keeps `SDK_BUILDS_DIR`, `SDK_BUILDS_KEPT`, the on-disk layout and every `off` form exactly. `SDK_BUILDS_DIR=off` also turns kept builds off under S3. Pruning keeps `SDK_BUILDS_KEPT` newest (min 2) and never evicts the build just recorded; puts are content-addressed and idempotent. The start warning for production "holds no build" works for the S3 store and names it.

**Never:** No new environment variable (decision 2026-11-28: the prefix `sdk-builds/` is fixed by AD-22; `SDK_BUILDS_DIR` is ignored for storage under S3 and its docs say so). No change to the storage port, the S3 adapter or the media routes. No public bucket.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Shared store | two `sdkBuilds` over one store, A records X, B records Y | each reads both | none |
| Restart, empty local | A restarts (new instance, new readers) | A serves X and Y from the store | none |
| Same hash twice | A and B record X at once | one whole X, no warn | none |
| Prune | more than `keep` builds | newest `keep` stay, current stays, chunks of dropped builds go | store failure warns, current build still served |
| S3 selected, `off` | SDK_BUILDS_DIR=off | no store | as today |

</frozen-after-approval>

## Code Map

- `apps/api/src/http/sdk.router.ts` -- `sdkBuilds(store, keep, warn, prefix)` already works on any `MediaStorage` with a prefix; `hasKeptBuilds(store, prefix)` already takes a prefix. Add exported `SDK_BUILDS_S3_PREFIX = 'sdk-builds/'` and a pure helper `sdkBuildsStoreFromEnv(env, media, config)` returning `{ store, prefix, where }` (S3: media store + prefix; disk: `new LocalDiskStorage(buildsDir)`, prefix ''; off: store null).
- `apps/api/src/main.ts` -- lines ~140-165: use the helper, pass `prefix` to the `sdk` files object, log where builds are kept, call `hasKeptBuilds(store, prefix)`, reword the warning for S3. `SdkFiles` needs a `buildsPrefix?: string`; check where `sdkBuilds(...)` is created from `SdkFiles` (app creation) and pass it.
- `apps/api/src/http/sdk.router.spec.ts` -- existing builds tests (line ~540-606) show the disk pattern.
- `libs/server/storage/src/lib/s3-storage.spec.ts`, `test-backend/start.sh` -- S3 spec pattern (only with `S3_TEST_ENDPOINT`).
- `deploy/contract/env-contract.json` (SDK_BUILDS_DIR description), `deploy/README.md`, `apps/docs/src/app/pages/docker.ts`, `install.ts` -- docs of SDK_BUILDS_DIR.

## Tasks & Acceptance

**Execution:**
- [ ] `apps/api/src/http/sdk.router.ts` + `apps/api/src/main.ts` -- helper and wiring above
- [ ] `apps/api/src/http/sdk.router.spec.ts` -- shared-store tests over in-memory/disk port with prefix `sdk-builds/`: two instances, restart with empty cache, prune keeps current and the newest, concurrent same-hash put, chunks; helper unit tests (disk, s3, off)
- [ ] `apps/api/src/http/sdk-builds.s3.spec.ts` -- same scenarios against real S3 when `S3_TEST_ENDPOINT` is set (skipped otherwise), each test in its own `S3_PREFIX`
- [ ] docs, last: note on S3-backed builds where SDK_BUILDS_DIR is documented

**Acceptance Criteria:**
- Given `MEDIA_STORAGE=s3`, when two instances share the bucket and one restarts with an empty local folder, then both serve the same pinned build with the same SRI.
- Given no `MEDIA_STORAGE`, when the API starts, then builds are in SDK_BUILDS_DIR as before.

## Implementation Notes

Decisions (2026-11-28, no human available): no new env variable; under S3 the builds share the media store (same bucket and S3_PREFIX) at `sdk-builds/`; SDK_BUILDS_DIR is ignored for storage under S3 but `off` still disables kept builds; SDK_BUILDS_KEPT applies; env contract and generated tables unchanged (the SDK_BUILDS_DIR description there is left as is to avoid touching files under concurrent edit). Files: sdk.router.ts (helper, `buildsPrefix`), app.ts, main.ts, sdk.router.spec.ts, sdk-builds.s3.spec.ts, docs (install.ts, docker.ts, deploy/README.md). Verified against Garage (S3_TEST_ENDPOINT).

## Plan Change Log

## Review Triage Log

Quick review, 6 findings:
- medium, patched: the app-level pinned test served from the current bundle on both instances and never read the store; second instance now has a different bundle and compares SRI.
- low, rejected: warning text names the key prefix only, not the bucket (operator knows the configured bucket).
- low, rejected: no test for main.ts wiring (main.ts is not unit-tested; the app-level test covers buildsPrefix through createApp).
- medium, patched earlier by docs commit: docs said nothing on SDK_BUILDS_DIR under S3.
- low, rejected: no failing-store test under the prefix; the warn path is covered by existing disk tests and is prefix-independent.
- low, rejected: S3 mtimes have 1 s resolution; the S3 spec sleeps 1.1 s; a same-second tie in production falls back to name order and could evict another instance's build only with more than `keep` builds recorded within one second.
