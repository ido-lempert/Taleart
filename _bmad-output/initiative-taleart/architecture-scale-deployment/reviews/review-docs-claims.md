# Docs claims fact check (branch feat/scale-deployment, working tree as of review)

Scope: operator-release-notes.ts, scale-guide.ts, profile-comparison.ts, and the env, limiter, cache, event sink and S3 passages of docker.ts, analytics-reference.ts, security.ts, sign-in-methods-reference.ts (all under apps/docs/src/app/pages/). Code read, nothing run, nothing modified. Env contract version in the tree: 1.2.0.

Totals: 41 claims checked. 29 accurate, 9 inaccurate or misleading, 3 unverifiable. Plus 5 AWS statements worded as known fact.

## A. Inaccurate or misleading (fix these)

1. operator-release-notes, "Strict environment checks": "Every value the API accepted before still works" and summary "Yes, if a variable holds a value the API did not accept before."
   Verdict: inaccurate. Values the API silently replaced with a default now stop the start.
   Evidence: apps/api/src/db.ts:19-22 (DATABASE_POOL_MAX 0, abc, 2.5 fell back to 20); apps/api/src/main.ts:112-115 (PROJECT_MEDIA_MAX_FILES/BYTES <= 0 or non-numeric fell back); apps/api/src/http/media.ts:129-131 (invalid MEDIA_CACHE_SECONDS read as 0); contract types in deploy/contract/env-contract.json (DATABASE_POOL_MAX int min 1, PORT int 0..65535, PROJECT_MEDIA_MAX_* number > 0) checked by apps/api/src/env-contract.ts:73-95.
   Fix: "A value the API used to ignore without a word (for example DATABASE_POOL_MAX=0 or abc, PROJECT_MEDIA_MAX_FILES=0, a non-numeric cache window) now stops the start. A value that was valid before still works."

2. operator-release-notes: "A variable the contract does not know is only a warning in the log."
   Verdict: inaccurate. Only unknown names starting with TALEART_ or TALE_ warn; every other unknown name is ignored with no log line.
   Evidence: apps/api/src/env-contract.ts:117-121; prefixes ["TALEART_","TALE_"] in deploy/contract/env-contract.json.
   Fix: "An unknown name that starts with TALEART_ or TALE_ is logged as a warning (a likely typo) and ignored; other names are ignored silently."

3. operator-release-notes, "Sign-in limits count failures": "A success clears that key's earlier failures; it never adds to the counter."
   Verdict: inaccurate for the address limiters. A success clears only the username key of the password throttle (and the same username key after a second-step or recovery code).
   Evidence: libs/server/access/src/lib/throttle.ts:93, passwordSignIn.ts:185 and :225, twoFactor.ts:252,294,427 are the only callers of succeeded(). The api-token limiter (apps/api/src/http/credentials.ts:137-160), the password per-address limiter (sign-in-methods.router.ts:215-240, "a successful one writes nothing") and the provider-flow limiter (provider-login.router.ts:28-31) never clear on success; their failures stay until the one-minute window ends.
   Fix: "A successful password sign-in clears that username's failures. Per-address counters are not cleared by a success; they end when their one-minute window ends."

4. operator-release-notes, "Cache windows": "Media answers a conditional request with 304 only after the publication check, so an unpublished file never gets a 304."
   Verdict: misleading. The check is made, but for media a published tale's document shows, a "yes" is kept in each process for 30 s and is not cleared by a schedule end or by a change made in another instance. During that time an already-unpublished file can still answer 200 or 304.
   Evidence: libs/server/tales/src/lib/document-media.ts:310-355 (PUBLIC_MEDIA_CACHE_TTL_MS = 30_000; clearPublicMediaCache only on in-process changes); apps/api/src/http/public-media.router.ts:55-75.
   Fix: "...so, apart from the API's own 30 s publication cache, an unpublished file never gets a 304." (The 30 s is already counted in the unpublished-media bound, so the bound itself is correct.)

5. security.ts, "Rate limits and guessing": "The API does not limit the volume of public media and SDK requests."
   Verdict: inaccurate. Both routes have a per-client-address token bucket, per API process.
   Evidence: apps/api/src/app.ts:312 and :316 mount rateLimit(PUBLIC_READ_RATE_LIMIT); apps/api/src/http/rate-limit.ts:40 (burst 300, 20 per second).
   Fix: "Public media and the SDK bundle allow each client address a burst of 300 requests, refilled at 20 per second, per API process; a CDN or proxy limit is still advisable for a public install." (Not configurable by variable.)

6. analytics-reference "How events are written" (Back-pressure), operator-release-notes "Buffered events", scale-guide "Buffered events": "the Web SDK sends the batch again".
   Verdict: overstated. The Web SDK puts a failed normal send back once, at its next flush, and ignores Retry-After; a second failure drops the events silently. A page-hidden send (sendBeacon) is never retried.
   Evidence: libs/web-sdk/src/lib/analytics.ts:36,106,119-126,162-166; analytics-reference.ts:164 itself says "retried once, then dropped".
   Fix: "the Web SDK tries once more at its next send, then drops the events; it does not wait for Retry-After. Other clients should honour Retry-After." Operators should treat 503s as lost analytics, not as delayed.

7. security.ts and sign-in-methods-reference.ts (SECURITY_PROPERTIES line 94): "Password sign-in allows 10 failed attempts per client address" / "Per address: 10 failed password sign-ins per one-minute window" / "Only failures are counted".
   Verdict: imprecise. The same per-address allowance is shared by password sign-in, the second-step code, enrol start and confirm, and turning off two-factor; any error from the attempt counts as a failure except a limiter-store outage, including a username wait (429/throttle) and a missing or expired challenge. For provider sign-in, every flow start counts (not only failures); only callbacks count solely when refused.
   Evidence: apps/api/src/http/sign-in-methods.router.ts:215-240, 244-325, 455-465; apps/api/src/http/provider-login.router.ts:28-31, 115-125.
   Fix: say "failed or refused attempts of password sign-in and the code steps share 10 per address per minute", and "provider flow starts and refused callbacks share 20 per address per minute". The window is fixed: it opens at the first counted event, and is 60 s (failureRuleOf, rate-limit.ts:71-77, ceil(burst/perSecond) s).

8. analytics-reference and operator-release-notes and scale-guide, loss bound: "at most EVENT_BUFFER_MAX, each no older than EVENT_FLUSH_INTERVAL_MS plus one write".
   Verdict: accurate only while the database answers. A failing write keeps its events for 3 attempts (one per flush tick) before dropping; a kill during a database outage can lose events older than that. The shutdown flush also tries only 3 rounds, then logs and loses the rest.
   Evidence: libs/server/analytics/src/lib/event-sink.ts:60-75 (code comment says "while the database answers"), :119-127 (close), :134-149 (drain).
   Fix: add "while the database is answering" to the bound, and "if the database is down at shutdown, the events not written after three tries are lost and the API logs how many".

9. docker.ts, "Database TLS and the connection pool": "less the connections kept for admin tools and for the migration run (about 5 to 10)".
   Verdict: partly inaccurate. The start-up migration runs on a connection taken from the same pool (db.ts:135-153), so it adds no connection beyond DATABASE_POOL_MAX. "About 5 to 10" is a rule of thumb with no source in the repo (unverifiable).
   Fix: "less the connections kept for admin tools and monitoring" and drop the migration clause; or label the number as a suggestion.

## B. Unverifiable or needs a qualifier

10. operator-release-notes "Media in S3": "keeps media in a private bucket"; scale-guide: "the bucket is never public". The code never sets an ACL, policy or public-access setting (libs/server/storage/src/lib/s3-storage.ts) and does not create or inspect the bucket. True that TaleArt never needs it public and always streams through the API; it does not enforce privacy. Fix: "TaleArt never needs the bucket to be public: keep Block Public Access on."
11. operator-release-notes "empty value counts as not set": true for whitespace-only values in the validator (env-contract.ts:100-101), but DATABASE_URL, PORT and similar are read raw by the code (db.ts:68 `||`, main.ts `process.env['PORT'] ||`), so a value of only spaces passes the check yet is used as given. Edge case; say "an empty value".
12. sign-in-methods-reference SIGN_IN_ENV (TALEART_SETUP_PASSWORD): "Only the literal true enables it" is true but incomplete; any value other than true or false now stops the start (enum, env-contract.ts:89-90). Same for TALEART_SEED_DEMO. Add "false or true; anything else stops the start".

## C. Accurate (verified)

- TALEART_SETUP_PASSWORD / TALEART_SEED_DEMO accept only true|false; TRUE or 1 used to mean false (main.ts: `=== 'true'`; contract enum). Error names the variable, secret values hidden (env-contract.ts:55-57).
- DATABASE_POOL_MAX int >= 1; PORT int 0..65535; PROJECT_MEDIA_MAX_FILES/BYTES must be above 0 (minExclusive); TALEART_MCP on|off, empty is on, any other value stops the start (mcp.router.ts:43-47); invalid values stop the start with the variable named.
- Empty DATABASE_URL uses the default (db.ts:68); empty PORT uses 3333.
- "A successful check logs env contract validated with the contract version" (main.ts:51).
- Password throttle: 5 failures, then 30 s doubling to 15 min, forgotten after 1 h without a new failure (throttle.ts:4-16, refresh window). Every username counts, known or not.
- Address limits: 10 per minute for password and API-token failures, 20 per minute for provider flows, fixed window, token path: a valid token still works and a failed attempt answers 429 once the allowance is spent (credentials.ts:30-37, 137-160).
- Limiter store errors answer 503 and refuse the attempt (limiterStore.ts:100-104, fail closed), including a valid API token.
- Counters are per-process memory; with several instances the allowance multiplies (security.ts, scale-guide, release notes). In-memory store caps at 50,000 keys (not documented, fine).
- Invitation links and password reset tokens have no rate limit (sign-in-methods.router.ts:347-390, auth.router.ts:146-175, no limiter) and none is added.
- LIMITER_STORE, TALEART_MIGRATE, TALEART_JOBS do not exist in code or contract (grep: only docs and docs spec).
- "Every API instance migrates at start, one at a time under a database lock, and runs the daily jobs" (db.ts:120, main.ts purge interval).
- MEDIA_CACHE_SECONDS: header `public, max-age=S, stale-while-revalidate=S`, so a cache can serve up to 2S after its last fetch; plus 30 s API publication cache gives "twice the window plus 30 s" (public-media.router.ts:34, document-media.ts:310). Default 0 is `public, no-cache` (unchanged).
- DELIVERY_CACHE_SECONDS: `public, max-age=S` only, no stale-while-revalidate, so "up to the window" for schedule, pause, unpublish and a revoked key is right; default 0 is `private, no-cache` (delivery.router.ts:266-267). Both windows are values >= 0 whole numbers; invalid reads as 0 only after the contract check would have refused it.
- A Delivery request with the external user ID header (even empty) is `private, no-store`, no ETag, never a 304 (delivery.router.ts:162,251-258). Vary is Authorization and the user id header.
- Only the zone GET and the public media GET carry a cache window; events, responses and errors do not (a refused site key is `no-store`, errors.ts:98).
- Buffered sink: defaults 10000 / 500 / 1000 (event-sink.ts:196-198); flush when BATCH_SIZE are waiting or every interval; 503 `rate_limited` with Retry-After = flush interval in whole seconds, minimum 1, when a request would pass the bound; write retried twice and dropped after the third failure with a log line; flush on SIGTERM (main.ts shutdown, shutdown.ts:56-66); default direct stores before answering.
- Shutdown: 20 s deadline, exit 0 after a clean stop, exit 1 after the deadline (and it still tries a flush), MCP streams ended first (shutdown.ts).
- S3: credentials come from the SDK default chain; no TaleArt variable for them (s3-storage.ts:35 builds the client without credentials); path-style and relaxed checksums only when S3_ENDPOINT is set (:36-41); S3_PREFIX is a folder inside the bucket; S3_BUCKET and S3_REGION required (media-storage-config.ts:38-41). Media routes stream on both stores (sendMediaStream used by public, covers, project and tale media routes).
- Public media URLs stay /media/<key> and the API checks publication first.

## D. AWS statements worded as known fact (must be unverified or planned)

1. scale-guide "About the AWS Free Tier": "The AWS Free Tier is a credit-based plan, so whether a profile is covered depends on your account's age, its credits and their end date." States AWS plan terms as fact; it is true only for newer accounts and differs for older ones. Reword: "AWS has described its Free Tier as credit-based for newer accounts; terms depend on when the account was opened. Check the current terms."
2. profile-comparison "The Free Tier": "The AWS Free Tier is a credit-based plan with an end date and an account-age condition". Same fix.
3. profile-comparison "What the figures mean": "The Free Tier allowance is not in that API" (the AWS Price List API). A claim about an AWS API's contents, unverified here. Reword as "was not found in" with the date, or drop.
4. scale-guide "Treat the scale profile as needing a paid plan unless that page says it is covered": advice, acceptable. The AWS Free Tier FAQ URL (https://aws.amazon.com/free/faqs/) was not fetched; unverified.
5. scale-guide profiles table and profile-comparison PROFILES: "One virtual machine ... no load balancer, no NAT gateway" and "At least two API tasks, a dashboard task, managed PostgreSQL, S3 and a CDN" are written in the present tense as what each profile runs, while the lede says the infrastructure repository "is not published yet" and the design is planned. Reword the column header to "Planned to run" or "Designed to run". No price or limit figure is stated anywhere (every price and capacity cell reads from PROFILE_FACTS, currently an empty array), which is correct.

Also confirmed: no price, free allowance number, instance size, or service limit is typed in the three pages. "Moving from trial to scale will be a new apply plus pg_dump", the one-command teardown and the monthly estimate are worded as planned.
