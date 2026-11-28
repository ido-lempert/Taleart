import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import {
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

    it(`/${path} holds no price and no capacity number while there are no facts`, async () => {
      expect(PROFILE_FACTS).toEqual([]);
      const text = ((await RouterTestingHarness.create('/' + path)).routeNativeElement as HTMLElement).textContent ?? '';
      expect(text).not.toMatch(/\$\s?\d/);
      expect(text).not.toMatch(/\bUSD\s?\d/i);
      expect(text).not.toMatch(/\d\s*(req\/s|requests?\s*(\/|per|a)\s*(s\b|sec))/i);
    });
  }

  it('shows "Not measured yet" for every price and capacity cell of the comparison', async () => {
    const page = (await RouterTestingHarness.create('/profile-comparison')).routeNativeElement as HTMLElement;
    const rows = [...page.querySelectorAll('#comparison-table tbody tr')];
    expect(rows.map((r) => r.getAttribute('data-profile'))).toEqual(['trial', 'scale']);
    for (const row of rows) {
      const cells = [...row.querySelectorAll('td')].slice(-2).map((td) => td.textContent?.trim());
      expect(cells).toEqual(['Not measured yet', 'Not measured yet']);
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
