import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { CapacityFact, PriceFact, PROFILE_FACTS, ProfileFacts } from './profile-facts.generated';

/** The ways to run TaleArt, and what each one is made of (not a figure). */
const OPTIONS = [
  { name: 'trial', parts: 'One virtual machine running the Compose install, media in S3, no load balancer, no NAT gateway.', instances: 'One API' },
  { name: 'scale', parts: 'API tasks, a dashboard task, managed PostgreSQL, S3 and a CDN.', instances: 'At least two API' },
  { name: 'on-prem', parts: 'The Docker install on a host you run.', instances: 'One API' },
] as const;

const NONE = 'Not measured yet';

const number = (value: number, digits = 0) => value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: Math.max(digits, 7) });
const cents = (price: PriceFact) => Math.round(price.usdPerUnit * (price.monthlyQuantity ?? 0) * 100);
const usd = (inCents: number) => 'USD ' + (inCents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const isEstimate = (figure: PriceFact | CapacityFact) => figure.kind === 'estimate';

/**
 * Profile comparison. Every price and capacity figure comes from PROFILE_FACTS (profile-facts.generated.ts), which is
 * built only from validated facts files: monthly totals are summed here from the lines, nothing is typed. An estimate
 * is always shown with the word "Estimate" (spine AD-27). An option with no facts says "Not measured yet".
 */
@Component({
  selector: 'docs-profile-comparison',
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <h1 tabindex="-1">Profile comparison</h1>
    <p class="lede">
      The ways to run TaleArt side by side: the two AWS deployment profiles and your own host. How to choose, and what each
      switch does, is in the <a routerLink="/scale-guide">scale guide</a>.
    </p>

    @if (hasEstimates) {
      <aside class="callout callout--warning" id="estimates-banner">
        <p>
          <strong>Estimates, not measured on a deployment.</strong> The prices are AWS list prices multiplied by assumed
          quantities. The capacity is an assumption taken from a design target. Nothing here was verified by deploying or
          benchmarking in an AWS account. Your bill and your capacity can differ.
        </p>
      </aside>
    }

    <h2 id="side-by-side">Side by side</h2>
    <div class="table-wrap" tabindex="0" role="region" aria-label="The options compared">
      <table id="comparison-table">
        <thead>
          <tr>
            <th></th>
            @for (option of options; track option.name) {
              <th scope="col" [attr.data-option]="option.name"><code>{{ option.name }}</code></th>
            }
          </tr>
        </thead>
        <tbody>
          <tr data-row="parts">
            <th scope="row">Made of</th>
            @for (option of options; track option.name) {
              <td>{{ option.parts }}</td>
            }
          </tr>
          <tr data-row="instances">
            <th scope="row">API instances</th>
            @for (option of options; track option.name) {
              <td>{{ option.instances }}</td>
            }
          </tr>
          <tr data-row="price">
            <th scope="row">Minimum monthly price</th>
            @for (option of options; track option.name) {
              <td>{{ priceSummary(option.name) }}</td>
            }
          </tr>
          <tr data-row="capacity">
            <th scope="row">Capacity, delivery requests per second within the p95 target</th>
            @for (option of options; track option.name) {
              <td>{{ capacitySummary(option.name) }}</td>
            }
          </tr>
          <tr data-row="viewers">
            <th scope="row">Monthly active viewers</th>
            @for (option of options; track option.name) {
              <td>{{ viewersSummary(option.name) }}</td>
            }
          </tr>
          <tr data-row="region">
            <th scope="row">Region</th>
            @for (option of options; track option.name) {
              <td>{{ factsOf(option.name)?.region ?? none }}</td>
            }
          </tr>
          <tr data-row="date">
            <th scope="row">Date of the figures</th>
            @for (option of options; track option.name) {
              <td>{{ factsOf(option.name)?.dateVerified ?? none }}</td>
            }
          </tr>
        </tbody>
      </table>
    </div>
    <p>
      A minimum price is the smallest assumed setup with light traffic. It is not the price of running at the capacity shown:
      each option's assumptions say how much traffic is priced and what more traffic costs.
    </p>

    <h2 id="what-the-figures-mean">What the figures mean</h2>
    <ul>
      <li><strong>Estimate</strong> means no deployment backs the figure. It carries its region, date and assumptions, and each price line links the Amazon price list it was read from.</li>
      <li><strong>Measured</strong> means a benchmark run backs it, named by its run id. A measured figure replaces the estimate once someone measures it.</li>
      <li><strong>Capacity</strong> is requests per second served while the 95th percentile of the response time stays within the delivery target. TaleArt's design target is 300 ms. AWS documentation cannot say how much TaleArt handles.</li>
      <li><strong>Users</strong> in capacity statements means monthly active viewers. Editors are counted separately.</li>
      <li><strong>Prices</strong> are AWS On-Demand list prices from the AWS Price List API for one region, 730 hours a month.</li>
    </ul>

    @for (facts of published; track facts.profile) {
      <h2 [id]="'figures-' + facts.profile">{{ heading(facts) }}</h2>
      <p>Region {{ facts.region }}, figures dated {{ facts.dateVerified }}.</p>

      <h3 [id]="'prices-' + facts.profile">Price lines</h3>
      @if (facts.prices.length > 0) {
        <div class="table-wrap" tabindex="0" role="region" [attr.aria-label]="'Prices of ' + facts.profile">
          <table data-table="prices">
            <thead>
              <tr><th>Billed line</th><th>Kind</th><th>Unit</th><th>USD per unit</th><th>Units a month</th><th>USD a month</th><th>Source</th></tr>
            </thead>
            <tbody>
              @for (price of facts.prices; track price.line) {
                <tr>
                  <th scope="row">{{ price.line }}</th>
                  <td>{{ kindOf(price) }}</td>
                  <td>{{ price.unit }}</td>
                  <td>{{ plain(price.usdPerUnit) }}</td>
                  <td>{{ price.monthlyQuantity === undefined ? '' : plain(price.monthlyQuantity) }}</td>
                  <td>{{ price.monthlyQuantity === undefined ? '' : monthly(price) }}</td>
                  <td><a [href]="price.reference.url" rel="noopener">{{ sourceKind(price.reference.kind) }}</a>{{ sourceDates(price) }}</td>
                </tr>
              }
            </tbody>
            @if (total(facts); as sum) {
              <tfoot>
                <tr data-total><th scope="row" colspan="5">Estimate: total a month</th><td colspan="2">{{ sum }}</td></tr>
              </tfoot>
            }
          </table>
        </div>
        @if (total(facts); as sum) {
          <p><strong>Estimate for {{ facts.profile }}: {{ sum }} a month</strong>, the sum of the lines above.</p>
        }
        <p>
          Free Tier terms are not in the price list:
          <a [href]="facts.prices[0].freeTier.url" rel="noopener">AWS Free Tier FAQ</a>, read {{ facts.prices[0].freeTier.date }}.
        </p>
      } @else {
        <p>{{ facts.region === 'on-premises' ? 'No AWS price: you run it on your own host.' : none }}</p>
      }

      <h3 [id]="'capacity-' + facts.profile">Capacity</h3>
      @for (entry of facts.capacity; track $index) {
        <div class="table-wrap" tabindex="0" role="region" [attr.aria-label]="'Capacity of ' + facts.profile">
          <table data-table="capacity">
            <tbody>
              <tr><th scope="row">Kind</th><td>{{ kindOf(entry) }}</td></tr>
              <tr><th scope="row">Delivery requests per second within the p95 target</th><td>{{ plain(entry.requestsPerSecondAtP95) }}</td></tr>
              @if (entry.viewers; as v) {
                <tr><th scope="row">Requests per page view</th><td>{{ v.requestsPerPageView }}</td></tr>
                <tr><th scope="row">Page views per viewer per month</th><td>{{ v.pageViewsPerViewerPerMonth }}</td></tr>
                <tr><th scope="row">Peak to average factor</th><td>{{ v.peakToAverageFactor }}</td></tr>
                <tr><th scope="row">Estimate: monthly active viewers</th><td>{{ plain(v.monthlyActiveViewers) }}</td></tr>
              }
              @if (entry.basis) {
                <tr><th scope="row">Based on</th><td>{{ entry.basis }}</td></tr>
              }
              @if (entry.benchmarkRunId) {
                <tr><th scope="row">Benchmark run</th><td><code>{{ entry.benchmarkRunId }}</code></td></tr>
              }
              <tr><th scope="row">Region and date</th><td>{{ entry.region }}, {{ entry.dateVerified }}</td></tr>
            </tbody>
          </table>
        </div>
        @if (entry.viewers; as v) {
          <p>
            Monthly active viewers = requests per second ÷ peak factor × 2,628,000 seconds in a month ÷ requests per page view ÷
            page views per viewer, rounded down: {{ plain(entry.requestsPerSecondAtP95) }} ÷ {{ v.peakToAverageFactor }} × 2,628,000 ÷
            {{ v.requestsPerPageView }} ÷ {{ v.pageViewsPerViewerPerMonth }} = {{ plain(v.monthlyActiveViewers) }}.
          </p>
        }
      } @empty {
        <p>{{ facts.capacityNotAssumed ? 'Not assumed. ' + facts.capacityNotAssumed : none }}</p>
      }

      @if (facts.assumptions; as assumptions) {
        <h3 [id]="'assumptions-' + facts.profile">Assumptions</h3>
        <ul data-list="assumptions">
          @for (assumption of assumptions; track $index) {
            <li>{{ assumption }}</li>
          }
        </ul>
      }
    }

    <h2 id="free-tier">The Free Tier</h2>
    <p>
      What the <a href="https://aws.amazon.com/free/faqs/" rel="noopener">AWS Free Tier FAQ</a> said when it was read on 2026-12-07.
      Check it again on the day you apply: the estimates above subtract none of it.
    </p>
    <div class="table-wrap" tabindex="0" role="region" aria-label="What the AWS Free Tier FAQ says">
      <table>
        <thead>
          <tr><th>Topic</th><th>The FAQ says</th></tr>
        </thead>
        <tbody>
          <tr><th scope="row">Credits</th><td>New customers receive up to $200 in AWS credits: $100 upon sign-up and up to $100 more for exploring foundational services.</td></tr>
          <tr><th scope="row">Who is eligible</th><td>New AWS customers only. An existing or earlier AWS account makes you ineligible for the Free plan and the credits.</td></tr>
          <tr><th scope="row">How long the Free plan lasts</th><td>Up to 6 months from opening the account, or until the credits are used up, whichever comes first.</td></tr>
          <tr><th scope="row">When the credits expire</th><td>One answer says 6 months from creating the account. The answer about upgrading to the Paid plan says 12 months.</td></tr>
          <tr><th scope="row">Limits of the Free plan</th><td>It is limited from a subset of services and offerings that would immediately consume the whole credit or need hardware purchases. The FAQ points elsewhere for the list.</td></tr>
          <tr><th scope="row">When the Free plan expires</th><td>AWS suspends the account and you lose access to resources and data. AWS keeps the data for 90 days, during which you can upgrade to the Paid plan.</td></tr>
        </tbody>
      </table>
    </div>
  `,
})
export class ProfileComparisonPage {
  protected readonly options = OPTIONS;
  protected readonly none = NONE;
  protected readonly published: readonly ProfileFacts[] = OPTIONS.flatMap((option) => PROFILE_FACTS.filter((facts) => facts.profile === option.name));
  protected readonly hasEstimates = PROFILE_FACTS.some((facts) => [...facts.prices, ...facts.capacity].some(isEstimate));

  protected factsOf(name: string): ProfileFacts | undefined {
    return PROFILE_FACTS.find((facts) => facts.profile === name);
  }

  protected heading(facts: ProfileFacts): string {
    const estimate = [...facts.prices, ...facts.capacity].some(isEstimate);
    return `${estimate ? 'Estimate' : 'Figures'} for ${facts.profile}`;
  }

  /** The sum of the lines, when every line is an estimate with a quantity. */
  protected total(facts: ProfileFacts): string | undefined {
    if (facts.prices.length === 0 || !facts.prices.every((price) => isEstimate(price) && price.monthlyQuantity !== undefined)) return undefined;
    return usd(facts.prices.reduce((sum, price) => sum + cents(price), 0));
  }

  protected priceSummary(name: string): string {
    const facts = this.factsOf(name);
    if (!facts) return NONE;
    const total = this.total(facts);
    if (total) return `Estimate: ${total}`;
    if (facts.prices.length > 0) return `${facts.prices.length} billed lines, see the lines below`;
    return facts.region === 'on-premises' ? 'No AWS price' : NONE;
  }

  protected capacitySummary(name: string): string {
    return this.capacityCell(name, (entry) => number(entry.requestsPerSecondAtP95));
  }

  protected viewersSummary(name: string): string {
    return this.capacityCell(name, (entry) => (entry.viewers ? number(entry.viewers.monthlyActiveViewers) : undefined));
  }

  private capacityCell(name: string, value: (entry: CapacityFact) => string | undefined): string {
    const facts = this.factsOf(name);
    if (facts?.capacityNotAssumed) return 'Not assumed';
    const entry = facts?.capacity[0];
    const text = entry && value(entry);
    if (!entry || text === undefined) return NONE;
    return `${this.kindOf(entry)}: ${text}`;
  }

  protected kindOf(figure: PriceFact | CapacityFact): string {
    return isEstimate(figure) ? 'Estimate' : 'Measured';
  }

  protected plain(value: number): string {
    return number(value);
  }

  protected monthly(price: PriceFact): string {
    return usd(cents(price));
  }

  protected sourceDates(price: PriceFact): string {
    const published = price.reference.publicationDate ? `, published ${price.reference.publicationDate}` : '';
    return `${published}, read ${price.dateVerified}`;
  }

  protected sourceKind(kind: 'price-list-api' | 'pricing-page'): string {
    return kind === 'price-list-api' ? 'AWS Price List API' : 'AWS pricing page';
  }
}
