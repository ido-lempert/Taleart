---
title: 'Async limiter port with the in-memory adapter'
type: 'feature'
ticket: '8'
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

**Problem:** Every credential limiter keeps its counters in process memory behind a synchronous class, so a second API instance could not share them and a Postgres adapter (story 14.9) has nothing to plug into (spine AD-21).

**Approach:** An async `LimiterStore` port with fixed-window failure counters and an in-memory adapter as the only, default adapter. The password throttle, the API-token failure limit, the sign-in address limit and the provider-flow address limit all go through it; every call site becomes async.

**Decisions (owner, 2026-11-28: "continue by yourself" on the feature branch; my recommended picks taken):**
1. A success clears its key's failures only when the key has some (one read, a delete only when a counter exists), so the common success writes nothing (owner rule in AD-21; supersedes my first pick of never clearing, 2026-11-28). Port gains `clear`; `throttle.succeeded` is kept, async. The spec "clears a username after a success" is kept, plus one pinning no write on a success with no failures.
2. The in-process password check keeps its overlap guarantee without a write: attempts in flight in this process count as failures until they finish (`FailureLimiter.hold`); across instances overlap is bounded by in-flight attempts per instance.
3. Address limits keep their option names (`RateLimitOptions`, burst and perSecond) and become `burst` failures per fixed window of `burst / perSecond` seconds.
4. Provider-flow limit: a start always counts (it creates a flow); a callback counts only when refused. Sign-in address limit: a refused attempt (any thrown error) counts, a success writes nothing.
5. No limiter exists today for invitation or reset-token guesses (the tokens are not rate limited); none is added (R28: nothing changes by default). Noted for the owner.
6. A store error is `LimiterUnavailableError`, a 503 `internal_error` (no new error code, so no contract change), and the credential attempt is refused (fail closed).
7. No new environment variable: `LIMITER_STORE` and the multi-instance startup refusal belong to 14.9.

## Boundaries & Constraints

**Always:** the in-memory store is the default and answers like the Postgres adapter will: only failures write, a write is skipped once a key holds its allowance, a store keeps only limiter name, key, counter and expiry. Existing limiter tests keep their behaviour (calls only gain `await`). Delivery and public-read token buckets stay as they are.

**Never:** the PostgreSQL adapter (14.9); `LIMITER_STORE`, `TALEART_INSTANCES` or any env variable; changing delivery limits; new error codes.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Five wrong passwords | one username, then a sixth | sixth is 429 with a wait of about 30 s, as before | none |
| Overlapping guesses | 8 at once for one username | 5 fail, 3 throttled, as before | none |
| Right password | username with no failures | signs in; nothing written to the store | none |
| Bad API tokens | 3 failures per address with burst 3 | 4th bad token 429, valid token still 200 | none |
| Store down | any credential attempt | refused with 503 | `LimiterUnavailableError` |

</frozen-after-approval>

## Code Map

- `libs/server/access/src/lib/limiterStore.ts` -- NEW: `LimiterStore` port, `MemoryLimiterStore`, `FailureLimiter` (hold, read, fail, begin), `LimiterUnavailableError`.
- `libs/server/access/src/lib/throttle.ts` -- `PasswordThrottle` over the port; async `waitMs`, `begin`, `failed`, `succeeded`.
- `libs/server/access/src/lib/passwordSignIn.ts`, `twoFactor.ts` -- async call sites; failures counted after refusal only.
- `apps/api/src/http/credentials.ts` -- API-token failures through `FailureLimiter`.
- `apps/api/src/http/sign-in-methods.router.ts` -- `underAddressLimit` replaces `takeAddressAttempt`; shared store.
- `apps/api/src/http/provider-login.router.ts` -- async `admit` returning an attempt.
- `apps/api/src/http/rate-limit.ts` -- `failureRuleOf`; `Buckets` stays for delivery.
- `apps/api/src/app.ts` -- `AppAuth.limiterStore`, one store per app. File is shared with story 14.2: only the limiter hunks are mine.
- Specs: `throttle.spec.ts` (async, success-writes-nothing, fail closed), `limiterStore.spec.ts` (new); `app.spec.ts` and `passwordSignIn.spec.ts` unchanged.

## Tasks & Acceptance

**Execution:**
- [x] `libs/server/access/src/lib/limiterStore.ts` -- port, memory adapter, limiter helper -- AD-21
- [x] `libs/server/access/src/lib/throttle.ts`, `passwordSignIn.ts`, `twoFactor.ts` -- async over the port -- every call site async
- [x] `apps/api/src/http/{credentials,sign-in-methods.router,provider-login.router,rate-limit}.ts`, `app.ts` -- credential limiters through the port
- [x] `libs/server/access/src/lib/{throttle,limiterStore}.spec.ts` -- new and updated unit tests

**Acceptance Criteria:**
- Given the default app, when the existing sign-in, token and provider limiter tests run, then they pass unchanged.
- Given a successful sign-in, when it completes, then the store received no write.
- Given a store that throws, when a credential attempt starts, then it is refused with 503.

## Implementation Notes

Implemented directly by the main agent (no implementation subagent: the change was small enough to hold in one head and the shared working tree made a second writer risky). Docs pages `security.ts` and `sign-in-methods-reference.ts` updated to the new wording. Verified in a clean `git archive HEAD` export with only these files copied in, against its own database `taleart_test_148`.

## Plan Change Log

## Review Triage Log

Quick lens, 5 findings: 1 medium, 4 low/false.

| Verdict | Route | Finding and evidence |
|---|---|---|
| medium | patch | Stale API text (openapi.yaml, generated openapi.json and api.ts) said burst of 10 then 10 a minute and that a success clears failures. Real. Wording fixed in all three; contract and docs tests pass. |
| false | none | `failureRuleOf` float: `Math.ceil(10/(10/60)*1000)` and the 20 case both evaluate to 60000. |
| false | none | Only `SignInFailedError` counting: every refusal path in `attemptPasswordSignIn` throws it; other errors (database) were never refusals. |
| low | patch | Comment in credentials.ts said held to the end of the request; reworded to the lookup. |
| low | none | Injected `now` vs shared store clock: tests pass no store with `now`; no reachable harm. |

## Verification

**Commands:**
- `npx nx test server-access` and `npx nx test api` in the clean export -- expected: all pass
