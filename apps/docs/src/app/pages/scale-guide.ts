import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';

/**
 * Scale guide: when one install is enough, the two deployment profiles, the switches that let a second API
 * instance run, and what is still planned. It states no price and no capacity figure: those live on the
 * profile comparison page and come only from validated facts files (apps/docs/scripts/docs-data.mjs), where
 * today every one of them is an estimate.
 */
@Component({
  selector: 'docs-scale-guide',
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <h1 tabindex="-1">Scale guide</h1>
    <p class="lede">
      One <a routerLink="/docker">Docker install</a> is the right size for most teams and needs nothing beyond PostgreSQL
      and a disk. This guide is for when it is not: more than one API instance, media in object storage, a CDN in front.
      Every scale choice is an environment variable with a default that keeps today's behaviour, so nothing changes until
      you set it.
    </p>

    <h2 id="when-to-scale">When to scale</h2>
    <p>Stay on the single install until one of these is true, and measure before you move.</p>
    <div class="table-wrap" tabindex="0" role="region" aria-label="Signs you need more than one install">
      <table>
        <thead>
          <tr><th>Sign</th><th>What to do first</th></tr>
        </thead>
        <tbody>
          <tr><th scope="row">The delivery answers get slow under load</th><td>Raise <code>MEDIA_CACHE_SECONDS</code> and <code>DELIVERY_CACHE_SECONDS</code> and put a CDN in front, before adding instances.</td></tr>
          <tr><th scope="row">The disk holding media is filling or must survive the server</th><td>Switch media to an S3 bucket with <code>MEDIA_STORAGE=s3</code>.</td></tr>
          <tr><th scope="row">Analytics beacons dominate database writes</th><td>Switch to buffered events with <code>EVENT_SINK=buffered</code> and read the loss bound below.</td></tr>
          <tr><th scope="row">One API process cannot be the only one (a rolling deploy, no downtime)</th><td>Run the scale profile, which keeps at least two API instances behind a load balancer.</td></tr>
        </tbody>
      </table>
    </div>

    <h2 id="two-profiles">Two profiles</h2>
    <p>
      The infrastructure code will live in a separate repository, which is <strong>not published yet</strong>. It is designed to offer two profiles from one environment contract. Both run
      the same image tag and set only variables the contract names. The <a routerLink="/profile-comparison">profile comparison</a>
      shows an estimated monthly price and an assumed capacity for each, next to your own host. They are estimates from AWS
      price lists and TaleArt's design target, not measured on a deployment.
    </p>
    <div class="table-wrap" tabindex="0" role="region" aria-label="The two profiles">
      <table>
        <thead>
          <tr><th>Profile</th><th>Designed to run</th><th>Use it for</th></tr>
        </thead>
        <tbody>
          <tr><th scope="row"><code>trial</code></th><td>One virtual machine running the unchanged Compose file, with media in S3. No load balancer, no NAT gateway.</td><td>Trying the AWS setup, a small team, a proof of concept.</td></tr>
          <tr><th scope="row"><code>scale</code></th><td>At least two API tasks, a dashboard task, a managed PostgreSQL database, S3 and a CDN, with the sizes set by variables.</td><td>Traffic that needs more than one API instance.</td></tr>
        </tbody>
      </table>
    </div>
    <p>
      Moving from <code>trial</code> to <code>scale</code> will be a new apply plus a <code>pg_dump</code> and restore of the
      database. Media is already in S3, so it does not move. The design calls for a one-command teardown and a monthly
      estimate before each apply; both are planned with that repository.
    </p>

    <h2 id="adapter-switches">The switches</h2>
    <p>
      Each concern a second instance would break sits behind a switch. With no variable set, an install behaves as before.
      The full list of variables, with types and defaults, is the table on the <a routerLink="/docker" fragment="environment-variables">Docker page</a>.
    </p>
    <div class="table-wrap" tabindex="0" role="region" aria-label="The adapter switches">
      <table id="switches-table">
        <thead>
          <tr><th>Variable</th><th>Values</th><th>Default</th><th>What it changes</th><th>Status</th></tr>
        </thead>
        <tbody>
          <tr data-switch="MEDIA_STORAGE"><th scope="row"><code>MEDIA_STORAGE</code></th><td><code>disk</code>, <code>s3</code></td><td><code>disk</code></td><td>Where uploaded media lives. With <code>s3</code> set <code>S3_BUCKET</code> and <code>S3_REGION</code>, and optionally <code>S3_ENDPOINT</code> (an S3-compatible store) and <code>S3_PREFIX</code>. The bucket stays private: the API decides what is public and streams the file.</td><td>Available</td></tr>
          <tr data-switch="EVENT_SINK"><th scope="row"><code>EVENT_SINK</code></th><td><code>direct</code>, <code>buffered</code></td><td><code>direct</code></td><td>How analytics events are written. <code>buffered</code> keeps them in the process and writes them in batches. Tuned by <code>EVENT_BUFFER_MAX</code>, <code>EVENT_BATCH_SIZE</code> and <code>EVENT_FLUSH_INTERVAL_MS</code>.</td><td>Available</td></tr>
          <tr data-switch="EVENT_PARTITIONING"><th scope="row"><code>EVENT_PARTITIONING</code></th><td><code>off</code>, <code>on</code></td><td><code>off</code></td><td>With <code>on</code> the jobs task moves the analytics events to a table partitioned by month while events keep arriving, and retention then drops whole months (an event is kept at least 400 and at most about 431 days). The old table stays until you drop it. See <a routerLink="/reference/analytics" fragment="partitioning">the analytics reference</a>.</td><td>Available</td></tr>
          <tr data-switch="MEDIA_CACHE_SECONDS"><th scope="row"><code>MEDIA_CACHE_SECONDS</code></th><td>Seconds</td><td><code>0</code></td><td>How long a CDN or browser may reuse public media without asking.</td><td>Available</td></tr>
          <tr data-switch="DELIVERY_CACHE_SECONDS"><th scope="row"><code>DELIVERY_CACHE_SECONDS</code></th><td>Seconds</td><td><code>0</code></td><td>How long a CDN or browser may reuse a Delivery zone answer that has no external user ID.</td><td>Available</td></tr>
          <tr data-switch="TALEART_MIGRATE"><th scope="row"><code>TALEART_MIGRATE</code></th><td><code>auto</code>, <code>only</code>, <code>off</code></td><td><code>auto</code></td><td>Whether this process migrates the database: at start, then exit (a migrate-only task), or never (a web task).</td><td>Available</td></tr>
          <tr data-switch="TALEART_JOBS"><th scope="row"><code>TALEART_JOBS</code></th><td><code>on</code>, <code>off</code></td><td><code>on</code></td><td>Whether this process runs the background jobs. <code>off</code> declares a web-only task.</td><td>Available</td></tr>
          <tr data-switch="TALEART_SWEEP"><th scope="row"><code>TALEART_SWEEP</code></th><td><code>dry-run</code>, <code>on</code>, <code>off</code></td><td><code>dry-run</code></td><td>What the orphan-file sweepers do: log what they would remove, remove it, or not run. <code>TALEART_SWEEP_INTERVAL_HOURS</code> (24) sets how often.</td><td>Available</td></tr>
          <tr data-switch="LIMITER_STORE"><th scope="row"><code>LIMITER_STORE</code></th><td><code>memory</code>, <code>postgres</code></td><td><code>memory</code></td><td>Where the sign-in limits keep their counters. <code>postgres</code> shares them between instances in an UNLOGGED table. <code>TALEART_INSTANCES</code> (default 1) is how many API instances you run: you declare it, nothing counts them, and a value above 1 with <code>memory</code> stops the API at start.</td><td>Available</td></tr>
        </tbody>
      </table>
    </div>

    <h2 id="media-in-s3">Media in object storage</h2>
    <p>
      Public media addresses stay <code>/media/&lt;key&gt;</code> on your API, whichever store holds the file. The API checks
      that the media is published, then streams it, so an unpublished file is never served. TaleArt never needs the bucket to be public: keep Block Public Access on.
      The sign-in credentials for S3 come from the standard AWS chain (environment variables, a profile, or the role of the
      instance or task); TaleArt has no variable for them.
    </p>

    <h2 id="cache-windows">Cache windows and how stale they can be</h2>
    <p>
      Both windows default to <code>0</code>, which is today's behaviour. When you raise one, a cache may show an old answer
      for a known time, so choose the number as the longest delay you accept.
    </p>
    <div class="table-wrap" tabindex="0" role="region" aria-label="How long a change can stay hidden">
      <table>
        <thead>
          <tr><th>Change</th><th>Longest a visitor can still see the old state</th></tr>
        </thead>
        <tbody>
          <tr><th scope="row">Media unpublished</th><td>The media window twice (the cache lifetime plus its revalidation time), plus the API's own 30 s publication cache.</td></tr>
          <tr><th scope="row">Schedule start or end, pause or unpublish of a placement</th><td>The delivery window.</td></tr>
          <tr><th scope="row">A site key revoked</th><td>The delivery window, for requests a shared cache can answer.</td></tr>
          <tr><th scope="row">An answer for an external user ID</th><td>Never cached: it stays private and uncacheable.</td></tr>
        </tbody>
      </table>
    </div>

    <h2 id="buffered-events">Buffered events and what a crash loses</h2>
    <p>
      With <code>EVENT_SINK=buffered</code> the API answers before the events are stored. A normal stop writes them first. A
      hard kill (a crash, power loss) loses the events not yet written: at most <code>EVENT_BUFFER_MAX</code>, each no older than
      <code>EVENT_FLUSH_INTERVAL_MS</code> plus one write, while the database is answering (a failing write is kept for three tries; at shutdown the rest is lost after three tries). When the buffer is full the API answers 503 with a
      <code>Retry-After</code> header and stores nothing, and the Web SDK tries once more at its next send, then drops the events silently; it does not wait for <code>Retry-After</code>, and a send made as the page closes is never retried. Other clients should honour <code>Retry-After</code>.
    </p>

    <h2 id="process-roles">Process roles</h2>
    <p>
      One image can be a migrate-only task, a web-only task or both, chosen by environment variables. With none set an
      instance does what it always did: it migrates at start (one at a time, under a database lock), serves, and runs the
      background jobs.
    </p>
    <ul>
      <li><code>TALEART_MIGRATE</code>: <code>auto</code> (default), <code>only</code> (migrate, write the schema version and exit 0 without listening or running jobs; a failure exits non-zero) or <code>off</code> (never migrate).</li>
      <li><code>TALEART_JOBS</code>: <code>on</code> (default) or <code>off</code>, which declares a web-only task. Analytics retention, the tale media migration's continuation and the orphan-file sweepers run only when jobs are on, each under its own PostgreSQL advisory lock, so any number of instances may have jobs on: a job already running elsewhere is skipped.</li>
      <li><code>TALEART_SWEEP</code>: <code>dry-run</code> (default: the sweepers only log how many orphan files they would remove), <code>on</code> (remove them) or <code>off</code> (never run them). <code>TALEART_SWEEP_INTERVAL_HOURS</code> (default 24) sets how often; the first sweep comes within five minutes of the start. Only files over an hour old that nothing references are swept. A scale deployment sets <code>TALEART_SWEEP=on</code>.</li>
    </ul>
    <p>
      The migrate task writes a <strong>schema version</strong> (a whole number the release raises with any migration change). A task
      started with <code>TALEART_MIGRATE=off</code> compares it with the version it needs. A newer version is accepted. When it is older, or
      there is none, the process keeps running and listens, but <code>/api/v1/ready</code> answers 503 naming <code>schema</code>, every other route answers 503
      and no job starts, until the migrate task has finished. A load balancer therefore never sends it traffic, and the tasks of the previous release keep serving.
    </p>
    <h3 id="rolling-deploy">A rolling deploy</h3>
    <ol>
      <li>Run one task of the new image with <code>TALEART_MIGRATE=only</code> and wait for it to exit 0. Migrations only go forward and each release must work against the previous release's code.</li>
      <li>If the new release writes tale media into documents and the previous release still runs, start the web tasks with <code>TALE_MEDIA_MIGRATION=off</code>.</li>
      <li>Start the new web tasks with <code>TALEART_MIGRATE=off</code> (and <code>TALEART_JOBS=off</code> on all but the tasks that should run the jobs). They report ready once their schema version is current.</li>
      <li>Stop the tasks of the previous release. Then restart the web tasks with <code>TALE_MEDIA_MIGRATION</code> unset (<code>on</code>).</li>
    </ol>
    <p>
      <code>TALE_MEDIA_MIGRATION</code> is applied at start in every role, before any migration.
    </p>

    <h2 id="sign-in-limits">Sign-in limits across instances</h2>
    <p>
      The limits that guard sign-in (password attempts, API-token failures, the per-address limits) count failed attempts in
      the memory of each API process. With one instance that is exact. With several, each instance keeps its own counters,
      so an attacker's allowance is multiplied by the number of instances. With
      <code>LIMITER_STORE=postgres</code> the counters live in an UNLOGGED PostgreSQL table that every instance reads and writes, so the allowance
      is the same whatever the number of instances. Only failed attempts write to it. Declare your fleet with
      <code>TALEART_INSTANCES</code> (honour system: you set it, nothing counts the instances); with a value above 1 and the
      default <code>memory</code> store the API refuses to start, and the message names both variables.
    </p>
    <p>
      An UNLOGGED table is lost on a database crash and on a Multi-AZ failover, so the counters reset then: a guesser gets a fresh
      allowance once. If the store cannot be reached, the attempt is refused with a 503 rather than allowed (fail closed), which
      is the same database sign-in itself needs. Counters whose window has ended are deleted hourly by a background job (it runs
      only where <code>TALEART_JOBS</code> is on). The per-address limits of the Delivery API and of public media stay in each process.
    </p>

    <h2 id="on-prem-unchanged">On-prem stays as it is</h2>
    <p>
      None of this changes the Docker install. It needs no object store, no queue and no cache server: PostgreSQL and the
      local disk are all it needs. The scale choices are opt-in and each one can be turned back to its default.
    </p>

    <h2 id="free-tier">About the AWS Free Tier</h2>
    <p>
      Newer AWS accounts may be on a credit-based Free Tier plan, so whether a profile is covered depends on your account's age, its credits
      and their end date. Check the current terms on the
      <a href="https://aws.amazon.com/free/faqs/" rel="noopener">AWS Free Tier FAQ</a> on the day you apply. Treat the
      <code>scale</code> profile as needing a paid plan unless that page says it is covered. Every price on the comparison
      page is an estimate with the date it was read and a link to its Amazon price list, and subtracts no Free Tier allowance.
    </p>
  `,
})
export class ScaleGuidePage {}
