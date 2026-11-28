---
title: 'Extend the storage port'
type: 'feature'
ticket: '2'
created: '2026-11-28'
status: built
baseline_revision: 'f078b562811dfd37a930432c78e819ec02224cc9'
route: 'full'
route_source: 'auto'
risk: 'medium'
review: 'quick'
review_source: 'pinned'
lenses_ran: [quick]
review_loop_iteration: 0
context:
  - _bmad-output/initiative-taleart/architecture-scale-deployment/architecture-scale-deployment.md
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** The storage port (`MediaStorage`) can only put, get whole, and delete. The three orphan sweepers call a disk-only `listKeys`, and the SDK builds folder is read and written with `node:fs` paths, so no S3 adapter can serve them (spine AD-22 says the port is extended once, before any adapter story).

**Approach:** Add `stat`, `getStream` (whole or ranged), `listByPrefix` and `deleteByPrefix` to the port; the disk adapter implements them. The sweepers and the SDK builds store (`sdkBuilds`) use the port only. A reusable port contract suite runs against the disk adapter and is exported for later adapters.

**Decisions (owner, 2026-11-28: "continue by yourself" on the feature branch; recommended picks taken):**
1. `listByPrefix` replaces `listKeys` (a string prefix, recursive, sorted by key; temporary files never listed). `listKeys` is removed.
2. Serving routers (`public-media`, `project-media`, `covers`, `fonts`, `tales`) keep `storage.get` here: serving by stream and cache headers belong to the cache story, so response headers stay identical (R28).
3. The SDK builds store takes a port and a key prefix. On disk the default prefix is `''` with the port rooted at `SDK_BUILDS_DIR`, so the on-disk layout (`taleart.<hash>.js` in that folder) is unchanged; the S3 story passes `sdk-builds/`.
4. The current bundle and its sibling chunks are files of the image, not stored objects: they stay read from `bundleFile` with `node:fs`. Only the kept builds go through the port.
5. No new environment variable, so the env contract is untouched.

## Boundaries & Constraints

**Always:** default behaviour unchanged: same files in the same places, same response headers, same eviction (newest N, current build never evicted, chunks leave with their build). Disk writes stay temp-then-rename. Keys keep the existing segment rule and cannot leave the root. Missing keys read as null or 0, never throw.

**Never:** an S3 adapter or SDK dependency; serving media by stream in routers; changing `SDK_BUILDS_DIR`, `MEDIA_DIR` or any env variable; touching `libs/server/access`, `apps/bench`, or other agents' files.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| stat | stored key / missing key | `{ size, modifiedAt, validator }` / null; validator changes when bytes are replaced | none |
| Streaming read | stored key / missing key | `{ stream, size, start: 0, end: size-1 }` bytes equal `put` bytes / null | stream closed by caller frees the handle |
| Ranged read | `{start:2,end:4}`, `{start:3}` (to the end), end past size | bytes `[start..end]` inclusive, `end` clamped to size-1 | `start >= size` or `start > end` rejects with `InvalidStorageRangeError` |
| Empty object | zero-byte key, no range | empty stream, size 0 | any range on it rejects `InvalidStorageRangeError` |
| listByPrefix | `tales/`, `tales/ab`, `''`; nested keys | every key starting with the prefix, `{key,size,modifiedAt}`, sorted; temp files and non-key names skipped; unknown folder gives `[]` | none |
| deleteByPrefix | prefix with N keys / none | removes them, returns N / 0 | none |
| Bad key or prefix | `../x`, absolute, backslash | rejects `InvalidStorageKeyError` (prefix may end in `/` or a partial name) | per adapter |
| Sweepers | orphan older than an hour / newer / referenced | orphan deleted, others kept, through `listByPrefix` only | none |
| SDK builds | record, prune, read, chunk, tamper, symlink, stale temp | identical results to today's spec, through the port | `warn` on failure as today |

</frozen-after-approval>

## Code Map

- `libs/server/storage/src/lib/media-storage.ts` -- the port: add `StoredObjectInfo {size, modifiedAt, validator}`, `StoredEntry {key,size,modifiedAt}`, `ByteRange {start,end?}`, `StoredStream {stream: Readable, size, start, end}`, `InvalidStorageRangeError`, methods `stat`, `getStream`, `listByPrefix`, `deleteByPrefix`; optional `removeStaleTemporaryFiles?(folder, olderThanMs)` housekeeping.
- `libs/server/storage/src/lib/local-disk-storage.ts` -- `pathOf` (key check; add a prefix check allowing a trailing partial segment), `SEGMENT`, `TEMP_SUFFIX`, `listKeys` (replace), `removeStaleTemporaryFiles` (make `''` mean the root). Validator: `${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}`. Use `createReadStream(path,{start,end})`.
- `libs/server/storage/src/lib/storage-contract.ts` (new, not a spec so it is exported) -- `describeStoragePortContract(name, factory)` using vitest globals; every port method incl. put/putStream/get/delete. `libs/server/storage/src/testing.ts` (new) re-exports it; add `@taleart/server-storage/testing` to `tsconfig.base.json` paths; exclude both from `tsconfig.lib.json` so the build does not ship vitest code. `local-disk-storage.spec.ts` calls it and keeps disk-specific tests (listKeys tests become `listByPrefix`).
- `libs/server/tales/src/lib/{tales.ts:1691,document-media.ts:224,project-fonts.ts:371-390}` -- sweepers: replace `listKeys('tales')` etc. by `listByPrefix('tales/')`, `'media/'`, `'fonts/'`; type the storage as `Pick<MediaStorage,'listByPrefix'|'delete'>` (tales lib may import `@taleart/server-storage` type only; check lint tags). Specs: `document-media.spec.ts:346`, `app.spec.ts` (~7443, 10299-10327), project-fonts and tales specs that fake `listKeys`.
- `apps/api/src/http/sdk.router.ts` -- `SdkFiles.buildsDir` becomes `builds: MediaStorage | null` plus nothing else; `sdkBuilds(store, keepAsked, warn, prefix='')` rewritten on the port: `place` -> `put`, `prune` -> `listByPrefix(prefix+'taleart.')` + `delete`/`deleteByPrefix(prefix+'taleart.<hash>.')`, `readChunk` -> `listByPrefix`, `read` -> `stat` (validator cache) then `get`, verify `toServedFile(body).hash`. Keep `servedFile`, `sdkSource`, `siblingChunks` for image files. Stale temp cleanup via `store.removeStaleTemporaryFiles?.(prefix-folder, STALE_TEMP_MS)`. `sdkBuildsFromEnv`/`defaultSdkFiles` (~560-621) keep returning the dir; `defaultSdkFiles` gives `builds: null`.
- `apps/api/src/app.ts:125-130` -- uses `sdkFiles.builds`; `apps/api/src/main.ts:60-75,142-152` -- builds `new LocalDiskStorage(dir)` from `sdkBuildsConfig.buildsDir`; replace `hasKeptBuilds` (sdk.router.ts ~600, `readdirSync`) by an async `listByPrefix('taleart.')` check; log lines unchanged.
- `apps/api/src/http/sdk.router.spec.ts` (~301-590, 600-640) -- pass `builds: new LocalDiskStorage(...)`/`sdkBuilds(new LocalDiskStorage(buildsDir), ...)`; disk-level assertions (readdir, symlink, utimes) stay valid. Re-record ordering: put sets mtime to now (no `utimes`); ties break by name.

## Tasks & Acceptance

**Execution:**
- [ ] `media-storage.ts`, `local-disk-storage.ts`, `index.ts` -- extend port and disk adapter -- AD-22
- [ ] `storage-contract.ts`, `testing.ts`, `tsconfig.base.json`, `tsconfig.lib.json`, `local-disk-storage.spec.ts` -- contract suite, matrix rows for the disk adapter incl. real 5 MB streamed ranged read -- reusable by S3 (story 6)
- [ ] the three sweepers and their specs -- use `listByPrefix` -- R29
- [ ] `sdk.router.ts`, `app.ts`, `main.ts`, `sdk.router.spec.ts` -- SDK builds on the port -- R29

**Acceptance Criteria:**
- Given the disk adapter, when the contract suite runs, then every port method passes, including streamed and ranged reads and prefix list and delete.
- Given a default environment, when the sweepers and SDK builds run, then no module under `apps/api` or `libs/server/tales` imports `node:fs` for stored objects (only the image's bundle files) and `listKeys` no longer exists.
- Given no variable set, when the existing `nx test` suites for `server-storage`, `server-tales`, `api` run, then they pass and the SDK builds folder holds the same file names as before.

## Implementation Notes
Built by an implementation subagent on 2026-11-28. Extra files touched: `libs/server/storage/tsconfig.spec.json` (contract files typecheck with vitest globals), `libs/server/tales/package.json` (`@taleart/server-storage` dependency required by the dependency-checks lint rule). `apps/api/src/app.ts` is shared with story 14.8's uncommitted limiter hunks; only the `builds` hunk belongs to this story. Verified in a clean export: test, lint and typecheck for server-storage, server-tales, api; the only failures are two lint errors in `env-contract.spec.ts` that exist at HEAD (story 14.1).

## Plan Change Log

## Review Triage Log
Quick review, 2026-11-28 (iteration 0): no acceptance criterion unmet. Verdicts:
- low, rejected: tales `package.json` runtime dependency on a type-only import. Refuted: the dependency-checks lint rule fails without it.
- low, rejected: `tempFolder` derivation for a prefix with no slash. Callers pass `''` or `sdk-builds/`; fixing adds branches.
- low, rejected: warn text no longer names the folder. The store has no folder; the spec matches the build hash only.
- low, patched: no test for a non-empty `prefix`. Added a test in `sdk.router.spec.ts`.
- low, rejected: same-ms mtime ties evict by name. Accepted in the plan (Code Map); the current build is never evicted.
- low, rejected: validator `size-mtimeMs` misses a same-size same-ms replacement. Builds are content-addressed and re-checked by hash; chunks are content-hashed in their names.
- low, rejected: `deleteByPrefix` returns the listed count and leaves empty folders. Harmless to callers; no caller uses the count.
- false: out-of-story files in the tree. Belong to story 14.8; this story's diff and commit exclude them.
- low, rejected: no test for adapters lacking `removeStaleTemporaryFiles`. The method is optional by design; only disk has temp files.

## Design Notes

Prefix semantics are S3's: a plain string prefix, so `taleart.AAAA.` selects a build's chunks and `tales/` a folder. On disk the prefix splits at its last `/`: the part before is the folder to walk (recursively), the part after filters names. `getStream` computes `end` from `stat` size, so a caller can build `Content-Range` without a second call.

## Verification

**Commands:**
- `pnpm nx run-many -t test -p server-storage,server-tales,api` (from a clean export, see the task's house rules) -- expected: all pass
- `pnpm nx run-many -t lint,typecheck -p server-storage,server-tales,api` -- expected: no errors
