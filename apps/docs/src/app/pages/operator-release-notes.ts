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
          <tr><th scope="row">Strict environment checks at start</th><td>Yes, if a variable holds a value the API did not accept before. Check the log of the first start.</td></tr>
          <tr><th scope="row">Sign-in limits count failures</th><td>No for one instance. Read it if you run more than one.</td></tr>
          <tr><th scope="row">Cache windows</th><td>No. Both default to 0, which is the old behaviour.</td></tr>
          <tr><th scope="row">Buffered events</th><td>No. The default is the old, direct write.</td></tr>
          <tr><th scope="row">Media in S3</th><td>No. The default is the disk.</td></tr>
        </tbody>
      </table>
    </div>

    <h2 id="strict-environment">Strict environment checks at start</h2>
    <p>
      The API checks its environment against the environment contract before it does anything else. A wrong value of a
      variable the contract names stops the start, and the message names the variable; the value of a secret is never
      printed. A variable the contract does not know is only a warning in the log. An empty value counts as not set.
    </p>
    <ul>
      <li>Every value the API accepted before still works.</li>
      <li><code>TALEART_SETUP_PASSWORD</code> and <code>TALEART_SEED_DEMO</code> accept exactly <code>true</code> and <code>false</code>. A value such as <code>TRUE</code> or <code>1</code> used to mean false without a word; now it stops the start. Correct it in <code>.env</code>.</li>
      <li>A successful check logs <em>env contract validated</em> with the contract version.</li>
    </ul>

    <h2 id="sign-in-limits">Sign-in limits count failures</h2>
    <p>
      The limits that guard a credential (password sign-in, API-token failures, the per-address sign-in limit and the
      provider-login limit) now go through one counter store and count <strong>failed attempts</strong> in a fixed window.
    </p>
    <ul>
      <li>The counters stay in the memory of the API process, as before. Each API instance keeps its own, so with more than one instance an attacker's allowance is multiplied by the number of instances. A shared store (<code>LIMITER_STORE</code>) is planned and not available yet.</li>
      <li>A success clears that key's earlier failures; it never adds to the counter.</li>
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
      <li>Media answers a conditional request with 304 only after the publication check, so an unpublished file never gets a 304.</li>
    </ul>

    <h2 id="buffered-events">Buffered events</h2>
    <p>
      <code>EVENT_SINK=buffered</code> writes analytics events in batches. The answer is sent before the events are stored.
    </p>
    <ul>
      <li>A normal stop (SIGTERM) writes the waiting events first.</li>
      <li>A hard kill loses the events not yet written: at most <code>EVENT_BUFFER_MAX</code>, each no older than <code>EVENT_FLUSH_INTERVAL_MS</code> plus one write.</li>
      <li>A request that would pass <code>EVENT_BUFFER_MAX</code> is answered with 503 and <code>Retry-After</code>, and the Web SDK sends it again.</li>
      <li>The default, <code>direct</code>, is the old behaviour: events are stored before the answer.</li>
    </ul>

    <h2 id="object-storage">Media in S3</h2>
    <p>
      <code>MEDIA_STORAGE=s3</code> keeps media in a private bucket. Public addresses do not change: the API checks
      publication and streams the file. The default, <code>disk</code>, keeps today's folder. Media routes now stream
      files instead of reading each whole file into memory, on both stores.
    </p>

    <h2 id="planned">Planned, not in this release</h2>
    <p>These are described in the <a routerLink="/scale-guide">scale guide</a> and do not exist yet: a shared sign-in limit store (<code>LIMITER_STORE</code>) and the process roles <code>TALEART_MIGRATE</code> and <code>TALEART_JOBS</code>.</p>
  `,
})
export class OperatorReleaseNotesPage {
  protected readonly contractVersion = ENV_CONTRACT_VERSION;
}
