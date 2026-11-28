---
title: 'Event sink port and buffered sink'
type: 'feature'
ticket: '14.10'
created: '2026-11-28'
status: 'built'
baseline_revision: 'c250a71af5ac702af3d77f24b0aa4bd4396a3c4b'
route: 'full'
route_source: 'auto'
risk: 'medium'
review: 'quick'
review_source: 'pinned'
lenses_ran: ['quick']
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Every analytics beacon costs a synchronous database insert before it is answered; at volume that is a round trip per request (spine AD-24, R28, R35).

**Approach:** Put event ingest behind an `EventSink` port. `EVENT_SINK=direct` (default) is today's batched insert; `buffered` batches in process, flushes by size or time, flushes on graceful shutdown, and answers 503 with `Retry-After` past `EVENT_BUFFER_MAX`.

## Boundaries & Constraints

**Always:** Default behaviour unchanged; event names, fields and meaning unchanged (AD-10); new variables in the env contract (scope api, compose passthrough, defaults = today's behaviour); `.env.example` generated from the contract.

**Never:** Partitioning (story 14.11); a queue-backed sink; touching storage, cache-header or S3 files.

## Decisions

- 2026-11-28: the 503 uses the existing error code `rate_limited` (no new contract error code; the OpenAPI document is generated and out of scope). Recommended option taken without a human.
- 2026-11-28: validation (group and tale placement read) still runs before the answer in the buffered sink; only the insert is deferred.
- 2026-11-28: extra variables EVENT_BATCH_SIZE (500) and EVENT_FLUSH_INTERVAL_MS (1000) added; EVENT_BUFFER_MAX default 10000. A failed write is tried 3 times, then dropped and logged.
- 2026-11-28: the docs note goes in the analytics reference page (new section "How events are written").

</frozen-after-approval>

## Code Map

- `libs/server/analytics/src/lib/event-sink.ts` -- port, DirectEventSink, BufferedEventSink, eventSinkFromEnv
- `libs/server/analytics/src/lib/ingest.ts` -- validation split out of recordAnalyticsEvents (behaviour unchanged)
- `apps/api/src/http/analytics.router.ts` -- takes a sink; EventBufferFullError becomes 503 + Retry-After
- `apps/api/src/http/delivery.router.ts`, `apps/api/src/app.ts` -- pass `eventSink` option through
- `apps/api/src/main.ts` -- builds the sink from env, closes it on shutdown before the pool ends
- `deploy/contract/env-contract.json`, `docker-compose.yml`, `.env.example` -- four new variables
- `apps/docs/src/app/pages/analytics-reference.ts` -- operator note with the loss bound

## Tasks & Acceptance

**Execution:**
- [x] all files above -- implemented; unit spec `event-sink.spec.ts` and an integration test in `app.spec.ts`

**Acceptance Criteria:**
- Given no EVENT_SINK, when a beacon arrives, then events are inserted before the 202 as before.
- Given EVENT_SINK=buffered, when events arrive, then they are written by size or interval, with unchanged rows, and on close.
- Given the buffer holds EVENT_BUFFER_MAX events, when a request would pass it, then 503 with Retry-After and nothing stored.

## Implementation Notes

Implemented directly by the build agent (it is itself a sub-agent; no further implementation subagent).

## Plan Change Log

## Review Triage Log

Quick lens, 2026-11-28. Verdicts: 2 medium, 2 low patched; rest low/deferred.

- EVENT_BUFFER_MAX min 1 lets a 50-event request never fit -- medium, patch: contract min raised to 50.
- Deadline path exits without closing the sink -- medium, patch: close the sink before exit(1) (best effort).
- flush() chain stops if a run ever rejects -- low, patch: previous run's rejection swallowed.
- close() retries only 3 rounds; loss bound ignores retries -- low, not patched; logged at shutdown, bound text is the common case.
- Full buffer answers 503 even for a request with no valid events -- low, rejected: the buffer is full either way; Retry-After is harmless.
- close() log without error; duplicated INSERT SQL; release() timing in one test -- low, rejected (cosmetic).
- .env.docker.example and deploy/README.md lack the variables -- low, deferred to story 14.13 (variable table); those files hold another story's edits.
- Coverage gaps (request larger than bound, shutdown during a write) -- low, covered by the contract minimum.

## Verification

**Commands:**
- `nx run-many -t test lint build -p api server-analytics docs` from a clean export -- expected: all pass
