import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { PROFILE_FACTS, ProfileFacts } from './profile-facts.generated';

/** The profiles the infrastructure repository is designed to offer, and what each one is made of (not a figure). */
const PROFILES = [
  { name: 'trial', parts: 'One virtual machine running the Compose install, media in S3, no load balancer, no NAT gateway.', instances: 'One API' },
  { name: 'scale', parts: 'API tasks, a dashboard task, managed PostgreSQL, S3 and a CDN.', instances: 'At least two API' },
] as const;

/**
 * Profile comparison. Every price and capacity cell comes from PROFILE_FACTS (profile-facts.generated.ts), which is
 * built only from validated facts files: with none, each cell says "Not measured yet". Nothing is typed here.
 */
@Component({
  selector: 'docs-profile-comparison',
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <h1 tabindex="-1">Profile comparison</h1>
    <p class="lede">
      The two deployment profiles side by side. Every price and every capacity number on this page comes from a facts file the
      profile published after it was applied and benchmarked, and carries its region, the date it was verified, a link to its
      Amazon page and, for capacity, the benchmark run behind it. Where no facts exist yet, the cell says "Not measured yet".
      How to choose, and what each switch does, is in the <a routerLink="/scale-guide">scale guide</a>.
    </p>

    <h2 id="side-by-side">Side by side</h2>
    <div class="table-wrap" tabindex="0" role="region" aria-label="The two profiles compared">
      <table id="comparison-table">
        <thead>
          <tr><th>Profile</th><th>Made of</th><th>API instances</th><th>Capacity</th><th>Price</th></tr>
        </thead>
        <tbody>
          @for (profile of profiles; track profile.name) {
            <tr [attr.data-profile]="profile.name">
              <th scope="row"><code>{{ profile.name }}</code></th>
              <td>{{ profile.parts }}</td>
              <td>{{ profile.instances }}</td>
              <td>
                @if (factsOf(profile.name); as facts) {
                  @if (facts.capacity.length > 0) {
                    {{ facts.capacity.length }} measured, see the figures below
                  } @else {
                    Not measured yet
                  }
                } @else {
                  Not measured yet
                }
              </td>
              <td>
                @if (factsOf(profile.name); as facts) {
                  @if (facts.prices.length > 0) {
                    {{ facts.prices.length }} billed lines, see the figures below
                  } @else {
                    Not measured yet
                  }
                } @else {
                  Not measured yet
                }
              </td>
            </tr>
          }
        </tbody>
      </table>
    </div>

    <h2 id="what-the-figures-mean">What the figures mean</h2>
    <ul>
      <li><strong>Capacity</strong> is requests per second the profile served while the 95th percentile of the response time stayed within the delivery target. It comes from one fixed benchmark scenario, identified by its run id.</li>
      <li><strong>Users</strong> in capacity statements means monthly active viewers. Editors are counted separately.</li>
      <li><strong>Prices</strong> are taken from the AWS Price List API for one region and one date. For the Free Tier allowance, check the Free Tier page rather than a price API: each price links the AWS Free Tier page and the date it was read.</li>
    </ul>

    @for (facts of published; track facts.profile) {
      <h2 [id]="'figures-' + facts.profile">Figures for {{ facts.profile }}</h2>
      <p>Region {{ facts.region }}, verified {{ facts.dateVerified }}, newest benchmark run {{ facts.latestBenchmarkRunId }}.</p>

      <h3 [id]="'capacity-' + facts.profile">Capacity</h3>
      <div class="table-wrap" tabindex="0" role="region" [attr.aria-label]="'Capacity of ' + facts.profile">
        <table>
          <thead>
            <tr><th>Requests per second at the p95 target</th><th>Region</th><th>Verified</th><th>Benchmark run</th></tr>
          </thead>
          <tbody>
            @for (entry of facts.capacity; track entry.benchmarkRunId) {
              <tr>
                <td>{{ entry.requestsPerSecondAtP95 }}</td>
                <td>{{ entry.region }}</td>
                <td>{{ entry.dateVerified }}</td>
                <td><code>{{ entry.benchmarkRunId }}</code></td>
              </tr>
            } @empty {
              <tr><td colspan="4">Not measured yet</td></tr>
            }
          </tbody>
        </table>
      </div>

      <h3 [id]="'prices-' + facts.profile">Prices</h3>
      <div class="table-wrap" tabindex="0" role="region" [attr.aria-label]="'Prices of ' + facts.profile">
        <table>
          <thead>
            <tr><th>Billed line</th><th>Unit</th><th>USD per unit</th><th>Region</th><th>Verified</th><th>Source</th><th>Free Tier</th></tr>
          </thead>
          <tbody>
            @for (price of facts.prices; track price.line) {
              <tr>
                <td>{{ price.line }}</td>
                <td>{{ price.unit }}</td>
                <td>{{ price.usdPerUnit }}</td>
                <td>{{ price.region }}</td>
                <td>{{ price.dateVerified }}</td>
                <td><a [href]="price.reference.url" rel="noopener">{{ sourceKind(price.reference.kind) }}</a></td>
                <td><a [href]="price.freeTier.url" rel="noopener">Read {{ price.freeTier.date }}</a></td>
              </tr>
            } @empty {
              <tr><td colspan="7">Not measured yet</td></tr>
            }
          </tbody>
        </table>
      </div>
    }

    <h2 id="free-tier">The Free Tier</h2>
    <p>
      Newer AWS accounts may be on a credit-based Free Tier plan, so check the current terms at the link below: this
      page does not state an allowance for you. Verify it on the <a href="https://aws.amazon.com/free/faqs/" rel="noopener">AWS Free Tier FAQ</a>
      on the day you apply.
    </p>
  `,
})
export class ProfileComparisonPage {
  protected readonly profiles = PROFILES;
  protected readonly published: readonly ProfileFacts[] = PROFILE_FACTS;

  protected factsOf(name: string): ProfileFacts | undefined {
    return PROFILE_FACTS.find((facts) => facts.profile === name);
  }

  protected sourceKind(kind: 'price-list-api' | 'pricing-page'): string {
    return kind === 'price-list-api' ? 'AWS Price List API' : 'AWS pricing page';
  }
}
