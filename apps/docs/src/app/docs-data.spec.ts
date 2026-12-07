import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import {
  assumedViewers,
  buildDocsData,
  CONTRACT_JSON,
  ENV_TABLE_FILE,
  envTableRows,
  FACTS_FILE,
  isAmazonUrl,
  loadFacts,
  renderFactsTs,
  SCHEMA_DIR,
} from '../../scripts/docs-data.mjs';
import { DOCS_PAGES, appRoutes } from './app.routes';
import { PROFILE_FACTS } from './pages/profile-facts.generated';

// Spine AD-19 and AD-27: the docs variable table comes from the environment contract and every price or capacity
// figure from a validated facts file. The committed generated files must equal a fresh run of the generator.

function workspaceRoot(): string {
  let dir = process.cwd();
  while (!existsSync(join(dir, 'nx.json'))) {
    const up = dirname(dir);
    if (up === dir) throw new Error('nx.json not found above ' + process.cwd());
    dir = up;
  }
  return dir;
}

const HINT = 'run `nx run docs:generate-docs-data` and commit the result';

describe('the generated docs data', () => {
  it('equals what the generator writes now (env-table.generated.ts)', () => {
    const fresh = buildDocsData().envTableTs;
    expect(readFileSync(ENV_TABLE_FILE, 'utf8'), HINT).toBe(fresh);
  });

  it('equals what the generator writes now (profile-facts.generated.ts)', () => {
    const fresh = buildDocsData().factsTs;
    expect(readFileSync(FACTS_FILE, 'utf8'), HINT).toBe(fresh);
  });

  it('has no problem in the committed facts folder', () => {
    expect(buildDocsData().errors).toEqual([]);
  });

  it('fails the table check when the contract changes and the file is not regenerated', () => {
    const contract = JSON.parse(readFileSync(CONTRACT_JSON, 'utf8'));
    contract.variables.push({ name: 'DOCS_TEST_ONLY', type: 'string', scope: ['compose'], secret: false, description: 'A probe.' });
    const dir = mkdtempSync(join(tmpdir(), 'docs-contract-'));
    try {
      const changed = join(dir, 'env-contract.json');
      writeFileSync(changed, JSON.stringify(contract));
      expect(buildDocsData({ contractPath: changed }).envTableTs).not.toBe(readFileSync(ENV_TABLE_FILE, 'utf8'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the variable table rows', () => {
  const contract = JSON.parse(readFileSync(CONTRACT_JSON, 'utf8'));

  it('are the contract variables set through .env (scope compose or composePass), in contract order', () => {
    const expected = contract.variables.filter((v: { scope: string[]; composePass?: boolean }) => v.scope.includes('compose') || v.composePass === true).map((v: { name: string }) => v.name);
    expect(envTableRows(contract).map((row) => row.name)).toEqual(expected);
  });

  it('flag secrets, list allowed values and print no newline or backtick', () => {
    const rows = envTableRows(contract);
    expect(rows.find((row) => row.name === 'POSTGRES_PASSWORD')?.secret).toBe(true);
    expect(rows.find((row) => row.name === 'TALEART_SETUP_PASSWORD')?.allowed).toBe('true, false');
    for (const row of rows) expect(row.meaning).not.toMatch(/[`\n]/);
  });
});

describe('the Docker page table', () => {
  it('has one row per compose variable of the contract', async () => {
    TestBed.configureTestingModule({ providers: [provideRouter(appRoutes)] });
    const page = (await RouterTestingHarness.create('/docker')).routeNativeElement as HTMLElement;
    const contract = JSON.parse(readFileSync(CONTRACT_JSON, 'utf8'));
    const expected = envTableRows(contract).map((row) => row.name);
    const shown = [...page.querySelectorAll('#env-table tr[data-env]')].map((row) => row.getAttribute('data-env'));
    expect(shown).toEqual(expected);
    expect(page.querySelector('#env-table')?.closest('.table-wrap')).not.toBeNull();
  });
});

describe('the facts gate', () => {
  let dir: string;
  const bench = {
    schemaVersion: '1.0.0',
    runId: 'run-2026-11-28-a',
    startedAt: '2026-11-28T10:00:00Z',
    finishedAt: '2026-11-28T10:10:00Z',
    appVersion: '0.1.0',
    contractVersion: '1.1.0',
    profile: 'trial',
    region: 'eu-west-1',
    instances: { api: { name: 'sizeA', vcpus: 2, memoryGiB: 4 }, database: { name: 'sizeA', vcpus: 2, memoryGiB: 4 } },
    database: { name: 'taleart_bench', postgresVersion: '16' },
    scenario: { id: 's', version: 1, zones: 10, readShare: 0.95, beaconShare: 0.05, connections: 8, stepSeconds: 5, tool: { name: 'autocannon', version: '9' } },
    target: { p95Ms: 300, floorRequestsPerSecond: 1 },
    steps: [{ targetRequestsPerSecond: 1, requestsPerSecond: 1, requests: 5, failures: 0, p50Ms: 1, p95Ms: 2, p99Ms: 3, passed: true }],
    result: { requestsPerSecondAtP95: 1, p95Ms: 2, meetsFloor: true, stoppedBy: 'ceiling' },
    headroom: { cpu: { scope: 'host', idlePercent: 50 }, database: { maxConnections: 100, peakConnections: 5, headroomPercent: 95 } },
  };
  const facts = () => ({
    schemaVersion: '1.0.0',
    profile: 'trial',
    region: 'eu-west-1',
    dateVerified: '2026-11-28',
    latestBenchmarkRunId: 'run-2026-11-28-a',
    prices: [
      {
        line: 'A billed line',
        unit: 'hour',
        usdPerUnit: 0.5,
        region: 'eu-west-1',
        dateVerified: '2026-11-28',
        reference: { kind: 'price-list-api', url: 'https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/index.json' },
        freeTier: { url: 'https://aws.amazon.com/free/faqs/', date: '2026-11-28' },
      },
    ],
    capacity: [{ requestsPerSecondAtP95: 7, region: 'eu-west-1', dateVerified: '2026-11-28', benchmarkRunId: 'run-2026-11-28-a' }],
  });

  const put = (folder: string, name: string, value: unknown) =>
    writeFileSync(join(dir, folder, name), typeof value === 'string' ? value : JSON.stringify(value));
  const load = () => loadFacts(join(dir, 'facts'), join(dir, 'bench'), SCHEMA_DIR);
  const mutated = (change: (f: ReturnType<typeof facts>) => void) => {
    const f = facts();
    change(f);
    put('facts', 'trial.json', f);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'docs-facts-'));
    mkdirSync(join(dir, 'facts'));
    mkdirSync(join(dir, 'bench'));
    put('bench', 'run-a.json', bench);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('passes with no facts files and renders an empty list', () => {
    rmSync(join(dir, 'bench'), { recursive: true });
    expect(load()).toEqual({ profiles: [], errors: [] });
    expect(renderFactsTs([])).toContain('PROFILE_FACTS: readonly ProfileFacts[] = [];');
  });

  it('passes a complete facts file whose run id is in a bench result', () => {
    put('facts', 'trial.json', facts());
    const { profiles, errors } = load();
    expect(errors).toEqual([]);
    expect(profiles.map((p) => p.profile)).toEqual(['trial']);
    expect(renderFactsTs(profiles)).toContain('"usdPerUnit": 0.5');
  });

  it('rejects a price line without region, date, reference or Free Tier, naming file and path', () => {
    for (const field of ['region', 'dateVerified', 'reference', 'freeTier']) {
      mutated((f) => delete (f.prices[0] as Record<string, unknown>)[field]);
      const { profiles, errors } = load();
      expect(profiles, field).toEqual([]);
      expect(errors.join('\n'), field).toContain('profile-facts/trial.json');
      expect(errors.join('\n'), field).toContain(field);
    }
  });

  it('rejects a capacity entry without a benchmark run id', () => {
    mutated((f) => delete (f.capacity[0] as Record<string, unknown>)['benchmarkRunId']);
    expect(load().errors.join('\n')).toContain('benchmarkRunId');
  });

  it('rejects a run id that no bench result has, naming the id', () => {
    mutated((f) => (f.capacity[0].benchmarkRunId = 'run-unknown-b'));
    const { profiles, errors } = load();
    expect(profiles).toEqual([]);
    expect(errors.join('\n')).toContain('run-unknown-b');
  });

  it('rejects links that are not Amazon pages', () => {
    for (const url of ['https://example.com/', 'https://amazon.com.evil.com/', 'https://evil.com/amazon.com/', 'http://aws.amazon.com/x']) {
      mutated((f) => (f.prices[0].reference.url = url));
      expect(load().errors.length, url).toBeGreaterThan(0);
      mutated((f) => ((f.prices[0].freeTier.url = url)));
      expect(load().errors.length, url).toBeGreaterThan(0);
    }
  });

  it('rejects bad JSON and an invalid bench result, naming the file', () => {
    put('facts', 'broken.json', '{ nope');
    put('bench', 'bad.json', { runId: 'run-bad-0001' });
    const text = load().errors.join('\n');
    expect(text).toContain('profile-facts/broken.json');
    expect(text).toContain('bench-results/bad.json');
  });

  it('does not accept a run id from an invalid bench result', () => {
    const invalid = { ...bench, runId: 'run-2026-11-28-z', target: { p95Ms: 1, floorRequestsPerSecond: 1 } };
    put('bench', 'bad.json', invalid);
    mutated((f) => (f.capacity[0].benchmarkRunId = 'run-2026-11-28-z'));
    expect(load().errors.join('\n')).toContain('run-2026-11-28-z');
  });

  // Spine AD-27: a figure is measured (a benchmark run) or an estimate (region, date, Amazon link, assumptions).
  const estimate = () => ({
    schemaVersion: '1.1.0',
    profile: 'scale',
    region: 'us-east-1',
    dateVerified: '2026-12-07',
    assumptions: ['One assumed thing.'],
    prices: [
      {
        kind: 'estimate',
        line: 'A billed line',
        unit: 'hour',
        usdPerUnit: 0.5,
        monthlyQuantity: 730,
        region: 'us-east-1',
        dateVerified: '2026-12-07',
        reference: { kind: 'price-list-api', url: 'https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/index.json', publicationDate: '2026-12-01' },
        freeTier: { url: 'https://aws.amazon.com/free/faqs/', date: '2026-12-07' },
      },
    ],
    capacity: [
      {
        kind: 'estimate',
        requestsPerSecondAtP95: 50,
        region: 'us-east-1',
        dateVerified: '2026-12-07',
        basis: 'A design target.',
        viewers: { requestsPerPageView: 5, pageViewsPerViewerPerMonth: 20, peakToAverageFactor: 10, monthlyActiveViewers: 131400 },
      },
    ],
  });
  type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const rejected = (change: (f: Loose) => void) => {
    const f: Loose = estimate();
    change(f);
    put('facts', 'scale.json', f);
    const { profiles, errors } = load();
    expect(profiles).toEqual([]);
    return errors.join('\n');
  };

  it('passes an estimate with assumptions and no benchmark run at all', () => {
    rmSync(join(dir, 'bench'), { recursive: true });
    put('facts', 'scale.json', estimate());
    const { profiles, errors } = load();
    expect(errors).toEqual([]);
    expect(profiles.map((p) => p.profile)).toEqual(['scale']);
  });

  it('rejects an estimate without assumptions', () => {
    expect(rejected((f) => delete f['assumptions'])).toContain('assumptions');
    expect(rejected((f) => (f['assumptions'] = []))).toContain('/assumptions');
    expect(rejected((f) => (f['assumptions'] = ['']))).toContain('/assumptions/0');
    // Either kind of estimate figure alone needs them.
    expect(rejected((f) => (delete f['assumptions'], (f['prices'] = [])))).toContain('assumptions');
    expect(rejected((f) => (delete f['assumptions'], (f['capacity'] = [])))).toContain('assumptions');
  });

  it('rejects an estimate without region, date, Amazon link, publication date or quantity', () => {
    for (const field of ['region', 'dateVerified']) {
      expect(rejected((f) => delete f[field]), field).toContain(field);
      expect(rejected((f) => delete f['capacity'][0][field]), field).toContain(field);
    }
    for (const field of ['region', 'dateVerified', 'reference', 'monthlyQuantity']) {
      expect(rejected((f) => delete f['prices'][0][field]), field).toContain(field);
    }
    expect(rejected((f) => delete f['prices'][0].reference.url)).toContain('url');
    expect(rejected((f) => delete f['prices'][0].reference.publicationDate)).toContain('publicationDate');
    expect(rejected((f) => (f['prices'][0].reference.url = 'https://example.com/prices'))).toContain('/prices/0/reference/url');
    for (const field of ['basis', 'viewers']) expect(rejected((f) => delete f['capacity'][0][field]), field).toContain(field);
  });

  it('rejects an estimate that names a benchmark run', () => {
    expect(rejected((f) => (f['latestBenchmarkRunId'] = 'run-2026-11-28-a'))).toContain('latestBenchmarkRunId');
    expect(rejected((f) => (f['capacity'][0].benchmarkRunId = 'run-2026-11-28-a'))).toContain('benchmarkRunId');
  });

  it('rejects a measured capacity without a benchmark run id, whether it says measured or says nothing', () => {
    for (const kind of ['measured', undefined]) {
      const text = rejected((f) => {
        const entry = f['capacity'][0];
        delete entry.basis;
        delete entry.viewers;
        entry.kind = kind;
        f['latestBenchmarkRunId'] = 'run-2026-11-28-a';
      });
      expect(text, String(kind)).toContain("/capacity/0 must have required property 'benchmarkRunId'");
    }
    // A measured price in an estimate file still needs the file's run id.
    expect(rejected((f) => delete f['prices'][0].kind)).toContain('latestBenchmarkRunId');
  });

  it('rejects a viewer figure its inputs do not give', () => {
    expect(rejected((f) => (f['capacity'][0].viewers.monthlyActiveViewers = 500000))).toContain('inputs give 131400');
    expect(assumedViewers(50, { requestsPerPageView: 5, pageViewsPerViewerPerMonth: 20, peakToAverageFactor: 10 })).toBe(131400);
  });

  it('rejects "capacity not assumed" next to a capacity', () => {
    expect(rejected((f) => (f['capacityNotAssumed'] = 'Too small.'))).toContain('capacityNotAssumed');
  });

  it('keeps estimates out of a 1.0.0 file', () => {
    expect(rejected((f) => ((f['schemaVersion'] = '1.0.0'), (f['latestBenchmarkRunId'] = 'run-2026-11-28-a')))).toContain('boolean schema is false');
  });

  it('checks an Amazon link by parsing it', () => {
    expect(isAmazonUrl('https://aws.amazon.com/free/faqs/')).toBe(true);
    expect(isAmazonUrl('https://pricing.us-east-1.amazonaws.com/x')).toBe(true);
    expect(isAmazonUrl('https://amazon.com.evil.com/')).toBe(false);
    expect(isAmazonUrl('https://notamazon.com/')).toBe(false);
    expect(isAmazonUrl('https://user@aws.amazon.com/')).toBe(false);
    expect(isAmazonUrl('not a url')).toBe(false);
  });
});

describe('the scale pages', () => {
  const PATHS = ['scale-guide', 'profile-comparison', 'operator-release-notes'];

  beforeEach(() => TestBed.configureTestingModule({ providers: [provideRouter(appRoutes)] }));

  it('are registered in DOCS_PAGES', () => {
    for (const path of PATHS) expect(DOCS_PAGES.map((p) => p.path), path).toContain(path);
  });

  for (const path of PATHS) {
    it(`/${path} is plain: ids on h2s, reference tables in a labelled region`, async () => {
      const page = (await RouterTestingHarness.create('/' + path)).routeNativeElement as HTMLElement;
      expect(page.querySelector('h1')).not.toBeNull();
      const h2s = [...page.querySelectorAll('h2')];
      expect(h2s.length).toBeGreaterThan(1);
      for (const h2 of h2s) expect(h2.id, h2.textContent ?? '').toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      for (const table of page.querySelectorAll('table')) {
        const wrap = table.closest('.table-wrap');
        expect(wrap?.getAttribute('role')).toBe('region');
        expect(wrap?.getAttribute('aria-label')).toBeTruthy();
      }
    });

  }

  for (const path of ['scale-guide', 'operator-release-notes']) {
    it(`/${path} holds no price and no capacity number`, async () => {
      const text = ((await RouterTestingHarness.create('/' + path)).routeNativeElement as HTMLElement).textContent ?? '';
      expect(text).not.toMatch(/\$\s?\d/);
      expect(text).not.toMatch(/\bUSD\s?\d/i);
      expect(text).not.toMatch(/\d\s*(req\/s|requests?\s*(\/|per|a)\s*(s\b|sec))/i);
      expect(text).not.toContain('Not measured yet');
    });
  }

  it('publishes only estimates today, one option per facts file', () => {
    expect(PROFILE_FACTS.map((f) => f.profile)).toEqual(['on-prem', 'scale', 'trial']);
    for (const facts of PROFILE_FACTS) {
      for (const figure of [...facts.prices, ...facts.capacity]) expect(figure.kind, facts.profile).toBe('estimate');
      expect(facts.assumptions?.length, facts.profile).toBeGreaterThan(0);
    }
  });

  const comparison = async () => (await RouterTestingHarness.create('/profile-comparison')).routeNativeElement as HTMLElement;
  const cells = (page: HTMLElement, row: string) => [...page.querySelectorAll(`#comparison-table tr[data-row="${row}"] td`)].map((td) => td.textContent?.trim());

  it('compares trial, scale and on-prem, every figure marked as an estimate', async () => {
    const page = await comparison();
    expect([...page.querySelectorAll('#comparison-table thead th[data-option]')].map((th) => th.textContent?.trim())).toEqual(['trial', 'scale', 'on-prem']);
    expect(page.querySelector('#estimates-banner')?.textContent).toContain('Estimates, not measured on a deployment');
    const total = (name: string) => {
      const facts = PROFILE_FACTS.find((f) => f.profile === name);
      const sum = facts?.prices.reduce((cents, p) => cents + Math.round(p.usdPerUnit * (p.monthlyQuantity ?? 0) * 100), 0) ?? 0;
      return `Estimate: USD ${(sum / 100).toFixed(2)}`;
    };
    expect(cells(page, 'price')).toEqual([total('trial'), total('scale'), 'No AWS price']);
    expect(cells(page, 'capacity')).toEqual(['Not assumed', 'Estimate: 50', 'Estimate: 50']);
    expect(cells(page, 'viewers')).toEqual(['Not assumed', 'Estimate: 131,400', 'Estimate: 131,400']);
    expect(page.textContent).not.toMatch(/Measured:/);
  });

  it('shows each price line with its Amazon price list, and each option with its assumptions', async () => {
    const page = await comparison();
    for (const facts of PROFILE_FACTS) {
      const heading = page.querySelector(`#figures-${facts.profile}`);
      expect(heading?.textContent?.trim()).toBe(`Estimate for ${facts.profile}`);
      expect(page.querySelector(`#assumptions-${facts.profile}`)?.nextElementSibling?.querySelectorAll('li').length).toBe(facts.assumptions?.length);
      if (facts.prices.length === 0) continue;
      const table = page.querySelector(`[aria-label="Prices of ${facts.profile}"] table`) as HTMLElement;
      const rows = [...table.querySelectorAll('tbody tr')];
      expect(rows.length).toBe(facts.prices.length);
      rows.forEach((row, i) => {
        expect(row.querySelector('td')?.textContent?.trim()).toBe('Estimate');
        expect(row.querySelector('a')?.getAttribute('href')).toBe(facts.prices[i].reference.url);
        expect(row.textContent).toContain(facts.prices[i].reference.publicationDate);
      });
      expect(table.querySelector('tfoot')?.textContent).toContain('Estimate: total a month');
    }
  });

  it('marks the limiter store and the process roles as available', async () => {
    const page = (await RouterTestingHarness.create('/scale-guide')).routeNativeElement as HTMLElement;
    const row = page.querySelector('tr[data-switch="LIMITER_STORE"]');
    expect(row?.textContent).toContain('Available');
    expect(row?.textContent).not.toContain('Planned');
    for (const name of ['LIMITER_STORE', 'TALEART_MIGRATE', 'TALEART_JOBS', 'TALEART_SWEEP']) {
      expect(page.querySelector(`tr[data-switch="${name}"]`)?.textContent, name).toContain('Available');
    }
    expect(page.querySelector('#process-roles')?.nextElementSibling?.textContent).not.toContain('Planned');
  });

  it('names the contract version in the release notes', async () => {
    const page = (await RouterTestingHarness.create('/operator-release-notes')).routeNativeElement as HTMLElement;
    const version = JSON.parse(readFileSync(join(workspaceRoot(), 'deploy/contract/env-contract.json'), 'utf8')).contractVersion;
    expect(page.textContent).toContain(version);
  });
});
