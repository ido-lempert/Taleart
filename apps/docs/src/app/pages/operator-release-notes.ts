import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ENV_CONTRACT_VERSION } from './env-table.generated';

/**
 * Operator release notes: what changed for whoever runs TaleArt (settings, start-up checks, caches, limits), with the
 * version of the environment contract. Each note is about behaviour only; see the Docker page for the variable table.
 */
@Component({
  selector: 'docs-operator-release-notes',
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <h1 tabindex="-1">Operator release notes</h1>
    <p class="lede">
      What changed for the person who runs TaleArt, not for the people who use it. This release's environment contract is
      version <code>{{ contractVersion }}</code>: the variable table on the <a routerLink="/docker" fragment="environment-variables">Docker page</a> is
      generated from it, and an infrastructure repository pins a contract version.
    </p>

    <h2 id="summary">Summary</h2>
    <div class="table-wrap" tabindex="0" role="region" aria-label="Changes for operators">
      <table>
        <thead>
          <tr><th>Change</th><th>Do you need to act?</th></tr>
        </thead>
        <tbody>
          <tr><th scope="row">Strict environment checks at start</th><td>Yes, if a variable holds a value the API used to ignore or replace. Check the log of the first start.</td></tr>
          <tr><th scope="row">Sign-in limits count failures</th><td>No for one instance. Read it if you run more than one.</td></tr>
          <tr><th scope="row">Cache windows</th><td>No. Both default to 0, which is the old behaviour.</td></tr>
          <tr><th scope="row">Buffered events</th><td>No. The default is the old, direct write.</td></tr>
          <tr><th scope="row">Partitioned events table</th><td>No. It is off by default; read it before you turn on <code>EVENT_PARTITIONING</code>.</td></tr>
          <tr><th scope="row">Media in S3</th><td>No. The default is the disk.</td></tr>
          <tr><th scope="row">Process roles, schema version and sweepers</th><td>No. With nothing set the behaviour is the old one, plus a log line of what the sweepers would remove.</td></tr>
          <tr><th scope="row">Database CA certificate with <code>sslmode</code></th><td>Only if you set <code>DATABASE_SSL_CA</code>. Read it if your URL uses <code>sslrootcert</code> or <code>uselibpqcompat</code>.</td></tr>
          <tr><th scope="row">Idle connections kept longer</th><td>Only if a proxy in front keeps idle connections for 130 seconds or more.</td></tr>
          <tr><th scope="row">Database CA certificate with <code>sslmode</code></th><td>Only if you set <code>DATABASE_SSL_CA</code>. Read it if your URL uses <code>sslrootcert</code> or <code>uselibpqcompat</code>.</td></tr>
          <tr><th scope="row">Idle connections kept longer</th><td>Only if a proxy in front keeps idle connections for 130 seconds or more.</td></tr>
        </tbody>
      </table>
    </div>

    <h2 id="strict-environment">Strict environment checks at start</h2>
    <p>
      The API checks its environment against the environment contract before it does anything else. A wrong value of a
      variable the contract names stops the start, and the message names the variable; the value of a secret is never
      printed. A name that starts with <code>TALEART_</code> or <code>TALE_</code> and is not in the contract is logged as a warning (a likely typo) and ignored; other unknown names are ignored without a log line. An empty value counts as not set, but a value of only spaces in <code>DATABASE_URL</code> or <code>PORT</code> is used as given.
    </p>
    <ul>
      <li>A value the API used to ignore without a word (for example <code>DATABASE_POOL_MAX=0</code> or <code>abc</code>, <code>PROJECT_MEDIA_MAX_FILES</code> or <code>PROJECT_MEDIA_MAX_BYTES</code> at 0 or not a number, a cache window that is not a whole number) now stops the start. A value that was valid before still works.</li>
      <li><code>TALEART_SETUP_PASSWORD</code> and <code>TALEART_SEED_DEMO</code> accept exactly <code>true</code> and <code>false</code>. A value such as <code>TRUE</code> or <code>1</code> used to mean false without a word; now it stops the start. Correct it in <code>.env</code>.</li>
      <li>A successful check logs <em>env contract validated</em> with the contract version.</li>
    </ul>

    <h2 id="sign-in-limits">Sign-in limits count failures</h2>
    <p>
      The limits that guard a credential (password sign-in, API-token failures, the per-address sign-in limit and the
      provider-login limit) now go through one counter store and count <strong>failed attempts</strong> in a fixed window.
    </p>
    <ul>
      <li>By default (<code>LIMITER_STORE=memory</code>) the counters stay in the memory of the API process, as before. Each API instance keeps its own, so with more than one instance an attacker's allowance is multiplied by the number of instances.</li>
      <li><code>LIMITER_STORE=postgres</code> keeps them in an UNLOGGED PostgreSQL table that all instances share. A database crash or a Multi-AZ failover empties that table, so the counters reset then. Counters whose window has ended are deleted hourly by a job.</li>
      <li><code>TALEART_INSTANCES</code> (default 1) is how many API instances you declare. It is an honour system: nothing counts the instances. A value above 1 with <code>LIMITER_STORE=memory</code> stops the API at start, naming both variables.</li>
      <li>This release raises the schema version to 2 (the <code>limiter_counters</code> table), so run the migrate task before the web tasks of a rolling deploy.</li>
      <li>A successful password sign-in clears that username's earlier failures. The per-address counters (API token, password, provider flows) are not cleared by a success: their failures stay until their one-minute window ends.</li>
      <li>The per-address limits keep their option names. They now allow a burst of failures per window, instead of refilling a token bucket.</li>
      <li>If the counter store cannot be read, the attempt is refused with a 503 rather than allowed.</li>
      <li>Invitation links and password reset tokens have no rate limit today, and this release adds none.</li>
    </ul>

    <h2 id="cache-windows">Cache windows</h2>
    <p>
      <code>MEDIA_CACHE_SECONDS</code> and <code>DELIVERY_CACHE_SECONDS</code> default to <code>0</code>: the same headers as
      before. When you raise one, a cache may keep serving an old state for a known time.
    </p>
    <ul>
      <li>Unpublished media can stay visible for up to the media window twice, plus the API's 30 s publication cache.</li>
      <li>A scheduled start or end, a pause, an unpublish or a revoked site key can show up to the delivery window late.</li>
      <li>A Delivery request with an external user ID is never cached.</li>
      <li>Media answers a conditional request with 304 only after the publication check, so, apart from the API's own 30 s publication cache, an unpublished file never gets a 304.</li>
    </ul>

    <h2 id="buffered-events">Buffered events</h2>
    <p>
      <code>EVENT_SINK=buffered</code> writes analytics events in batches. The answer is sent before the events are stored.
    </p>
    <ul>
      <li>A normal stop (SIGTERM) writes the waiting events first.</li>
      <li>A hard kill loses the events not yet written: at most <code>EVENT_BUFFER_MAX</code>, each no older than <code>EVENT_FLUSH_INTERVAL_MS</code> plus one write, while the database is answering. A write that fails is kept for three tries and then dropped; if the database is down at shutdown, the events not written after three tries are lost and the API logs how many.</li>
      <li>A request that would pass <code>EVENT_BUFFER_MAX</code> is answered with 503 and <code>Retry-After</code>, and the Web SDK tries once more at its next send, then drops the events silently; it does not wait for <code>Retry-After</code>, and a send made as the page closes is never retried. Other clients should honour <code>Retry-After</code>.</li>
      <li>The default, <code>direct</code>, is the old behaviour: events are stored before the answer.</li>
    </ul>

    <h2 id="partitioned-events">Partitioned events table</h2>
    <p>
      <code>EVENT_PARTITIONING=on</code> (environment contract 1.5.0) lets the jobs task move the analytics events to a table partitioned by month, while events keep arriving.
      The default, <code>off</code>, changes nothing. The steps, the rollback SQL and the way to drop the old table are in the <a routerLink="/reference/analytics" fragment="partitioning">analytics reference</a>.
    </p>
    <ul>
      <li>The move copies the events in batches and then swaps the table names in one short transaction (a lock of well under a second, given up after 5 seconds and retried). It needs about as much free disk as the events table uses. No event is deleted: the old table stays as <code>analytics_events_old</code> until you drop it.</li>
      <li>With partitioning, retention drops whole months, so an event is kept at least 400 and at most about 431 days instead of exactly 400.</li>
      <li>Once a day the detach of an expired month waits at most 3 seconds for a table lock, three tries; ingest can stall for that long, and never fails.</li>
      <li>Only the jobs task needs the variable. A previous release still reads and writes the partitioned table.</li>
    </ul>

    <h2 id="object-storage">Media in S3</h2>
    <p>
      <code>MEDIA_STORAGE=s3</code> keeps media in an S3 bucket. TaleArt never needs the bucket to be public: keep Block Public Access on. Public addresses do not change: the API checks
      publication and streams the file. The default, <code>disk</code>, keeps today's folder. Media routes now stream
      files instead of reading each whole file into memory, on both stores.
    </p>

    <h2 id="process-roles">Process roles, schema version and sweepers</h2>
    <p>
      <code>TALEART_MIGRATE</code> (<code>auto</code>, <code>only</code>, <code>off</code>) and <code>TALEART_JOBS</code> (<code>on</code>, <code>off</code>) choose whether a process migrates and whether it runs the background jobs.
      See the <a routerLink="/scale-guide" fragment="process-roles">scale guide</a> for a rolling deploy.
    </p>
    <ul>
      <li>With none set an instance migrates at start, serves and runs the jobs, as before.</li>
      <li>The migrate role writes a schema version. A task started with <code>TALEART_MIGRATE=off</code> and an older (or no) version listens but answers 503, naming <code>schema</code> on <code>/api/v1/ready</code>, until the migrate task finishes.</li>
      <li>Each background job runs under its own database lock, so with several instances it runs once at a time.</li>
      <li>The analytics retention job still runs at start, then daily; it now takes a database lock first, so with several instances one runs it.</li>
      <li>The orphan-file sweepers run now: <code>TALEART_SWEEP</code> defaults to <code>dry-run</code>, which only logs how many files would be removed. Set <code>on</code> to remove them, <code>off</code> to stop them. <code>TALEART_SWEEP_INTERVAL_HOURS</code> sets the interval (24).</li>
      <li><code>TALE_MEDIA_MIGRATION</code> is now applied at start in every role, before any migration.</li>
    </ul>

    <h2 id="database-ca">Database CA certificate with sslmode</h2>
    <p>
      Fixed: <code>DATABASE_SSL_CA</code> was ignored when <code>DATABASE_URL</code> had <code>sslmode</code>, <code>ssl=true</code> or
      <code>sslrootcert</code>, so a private root such as the RDS one failed with <em>unable to verify the first certificate</em>. The root is now used
      with and without <code>sslmode</code>, and the server's certificate and host name are both checked against it.
    </p>
    <ul>
      <li>Without <code>DATABASE_SSL_CA</code> nothing changes.</li>
      <li><code>sslmode=no-verify</code> still checks nothing. <code>sslmode=disable</code> stays unencrypted; the API now logs that the root is not used.</li>
      <li>With <code>DATABASE_SSL_CA</code> set, <code>uselibpqcompat=true&amp;sslmode=require</code> connected without checking anything; it now checks. An <code>sslrootcert</code> in the URL is replaced by <code>DATABASE_SSL_CA</code>.</li>
      <li>The tale media rollback script reads <code>DATABASE_SSL_CA</code> too.</li>
    </ul>

    <h2 id="keep-alive">Idle connections kept longer</h2>
    <p>
      Fixed: occasional <code>502</code> answers behind a load balancer or reverse proxy. The API and the dashboard server closed an idle connection
      after 5 seconds while the proxy still meant to reuse it. Both now keep it for 130 seconds and give request headers 135 seconds. There is no
      setting for this.
    </p>
    <ul>
      <li>That is above Caddy's 120 seconds in the Compose install, the AWS Application Load Balancer's default of 60 seconds and the 125 seconds of the AWS scale blueprint.</li>
      <li>If your own proxy keeps idle connections to TaleArt for 130 seconds or more, lower that below 130.</li>
      <li>A stop (<code>SIGTERM</code>) closes idle connections at once, as before.</li>
    </ul>

  `,
})
export class OperatorReleaseNotesPage {
  protected readonly contractVersion = ENV_CONTRACT_VERSION;
}
