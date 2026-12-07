import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isLocalHost, readTarget } from './target.mjs';
import { runTarget } from './run.mjs';
import { appVersion, benchDatabaseName, contractVersion, parseInstance, parseRates, readConfig, ROOT } from './config.mjs';
import { BEACON_SHARE, buildRequests, CYCLE, READ_SHARE, ZONE_COUNT } from './scenario.mjs';
import { validateBenchResult, validateProfileFacts } from './schemas.mjs';
import { percentile, stepPassed, summarize } from './stats.mjs';

const URL_BASE = 'postgres://u:p@localhost:5432/';

describe('the database guard', () => {
  it('accepts a name that ends in _bench', () => {
    expect(benchDatabaseName(`${URL_BASE}taleart_bench`)).toBe('taleart_bench');
  });

  it('refuses _test, production and odd names', () => {
    for (const name of ['taleart_test', 'taleart', 'bench', 'taleart_bench_test', 'Taleart_bench', 'a-b_bench', '_bench', '']) {
      expect(() => benchDatabaseName(`${URL_BASE}${name}`), name).toThrow(/_bench/);
    }
    expect(() => benchDatabaseName('not a url')).toThrow(/connection string/);
  });

  it('refuses the database of DATABASE_URL or TEST_DATABASE_URL', () => {
    expect(() => benchDatabaseName(`${URL_BASE}x_bench`, [`${URL_BASE}x_bench`])).toThrow(/own/);
    expect(benchDatabaseName(`${URL_BASE}x_bench`, [`${URL_BASE}taleart`, undefined, ''])).toBe('x_bench');
  });

  it('reads the settings from the environment and refuses a bad one', () => {
    const config = readConfig({ BENCH_DATABASE_URL: `${URL_BASE}y_bench`, BENCH_PROFILE: 'scale', BENCH_API_INSTANCE: 't4g.medium,2,4' });
    expect(config).toMatchObject({ databaseName: 'y_bench', profile: 'scale', apiInstance: { name: 't4g.medium', vcpus: 2, memoryGiB: 4 }, region: 'local' });
    expect(() => readConfig({ BENCH_DATABASE_URL: `${URL_BASE}taleart_test` })).toThrow();
    expect(() => readConfig({ BENCH_STEP_SECONDS: '0' })).toThrow(/BENCH_STEP_SECONDS/);
    expect(() => readConfig({ DATABASE_URL: 'postgres://u:p@h/taleart_bench' })).toThrow(/own/);
  });

  it('parses instances and rates', () => {
    expect(parseInstance('db.t4g.micro,2,-', null)).toEqual({ name: 'db.t4g.micro', vcpus: 2, memoryGiB: null });
    expect(() => parseInstance('x,1.5,2', null)).toThrow(/whole/);
    expect(parseRates('25, 50,100')).toEqual([25, 50, 100]);
    expect(() => parseRates('50,25')).toThrow();
  });
});

describe('the scenario', () => {
  const zones = Array.from({ length: ZONE_COUNT }, (_, i) => ({ key: `tak_${i}`, groupId: `group-${i}` }));

  it('is 95% reads of /delivery/v1/zone and 5% beacons, over every zone', () => {
    const requests = buildRequests(zones, 'v', new Date('2026-01-01T00:00:00Z'));
    expect(requests).toHaveLength(CYCLE.reads + CYCLE.beacons);
    expect(requests.filter((r) => r.method === 'GET' && r.path === '/delivery/v1/zone')).toHaveLength(19);
    const beacons = requests.filter((r) => r.method === 'POST' && r.path === '/delivery/v1/events');
    expect(beacons).toHaveLength(1);
    expect(READ_SHARE).toBe(0.95);
    expect(BEACON_SHARE).toBe(0.05);
    expect(new Set(requests.filter((r) => r.method === 'GET').map((r) => r.headers.authorization)).size).toBe(ZONE_COUNT);
    expect(JSON.parse(beacons[0].body)).toMatchObject({ key: 'tak_0', visitor: 'v', events: [{ type: 'impression', groupId: 'group-0' }] });
  });

  it('refuses a seed with another zone count', () => {
    expect(() => buildRequests(zones.slice(1), 'v')).toThrow(/zones/);
  });
});

describe('the numbers', () => {
  it('takes nearest-rank percentiles', () => {
    const values = Array.from({ length: 100 }, (_, i) => 100 - i);
    expect(percentile(values, 95)).toBe(95);
    expect(percentile(values, 50)).toBe(50);
    expect(percentile([], 95)).toBe(0);
    expect(percentile([7], 99)).toBe(7);
  });

  it('passes a step on p95, failures and a kept rate', () => {
    const base = { p95Ms: 300, failures: 0, requestsPerSecond: 50, targetRequestsPerSecond: 50 };
    expect(stepPassed(base, 300)).toBe(true);
    expect(stepPassed({ ...base, p95Ms: 300.1 }, 300)).toBe(false);
    expect(stepPassed({ ...base, failures: 1 }, 300)).toBe(false);
    expect(stepPassed({ ...base, requestsPerSecond: 40 }, 300)).toBe(false);
  });

  it('summarizes: the best passing step, and why it stopped', () => {
    const step = (rate, passed, extra = {}) => ({ requestsPerSecond: rate, p95Ms: 10, failures: 0, passed, ...extra });
    expect(summarize([step(25, true), step(50, true)], 50)).toEqual({ requestsPerSecondAtP95: 50, p95Ms: 10, meetsFloor: true, stoppedBy: 'ceiling' });
    expect(summarize([step(25, true), step(100, false, { p95Ms: 900 })], 50)).toMatchObject({ requestsPerSecondAtP95: 25, meetsFloor: false, stoppedBy: 'p95' });
    expect(summarize([step(25, false, { failures: 3 })], 50)).toMatchObject({ requestsPerSecondAtP95: 0, meetsFloor: false, stoppedBy: 'failures' });
  });
});

const result = () => ({
  schemaVersion: '1.0.0',
  runId: 'bench-20261128T100000-abc123',
  startedAt: '2026-11-28T10:00:00.000Z',
  finishedAt: '2026-11-28T10:02:00.000Z',
  appVersion: appVersion(),
  contractVersion: contractVersion(),
  profile: 'local',
  region: 'local',
  instances: { api: { name: 'local', vcpus: 8, memoryGiB: 16 }, database: { name: 'local', vcpus: null, memoryGiB: null } },
  database: { name: 'taleart_bench', postgresVersion: '16.4' },
  scenario: { id: 'delivery-read-95-beacon-5', version: 1, zones: 3, readShare: 0.95, beaconShare: 0.05, connections: 32, stepSeconds: 10, tool: { name: 'autocannon', version: '9.0.0' } },
  target: { p95Ms: 300, floorRequestsPerSecond: 50 },
  steps: [{ targetRequestsPerSecond: 50, requestsPerSecond: 50, requests: 500, failures: 0, p50Ms: 5, p95Ms: 20, p99Ms: 40, cpuIdlePercent: 90, peakDatabaseConnections: 4, passed: true }],
  result: { requestsPerSecondAtP95: 50, p95Ms: 20, meetsFloor: true, stoppedBy: 'ceiling' },
  headroom: { cpu: { scope: 'host', idlePercent: 90 }, database: { maxConnections: 100, peakConnections: 4, headroomPercent: 96 } },
});

describe('the bench-result schema', () => {
  it('accepts a result that names app version, contract version, profile and the rate at the p95 target', () => {
    expect(validateBenchResult(result())).toEqual({ ok: true, errors: [] });
  });

  it('refuses a result without them, or with a database that is not a _bench one', () => {
    for (const field of ['appVersion', 'contractVersion', 'profile', 'region', 'instances', 'result', 'headroom', 'runId']) {
      const broken = result();
      delete broken[field];
      expect(validateBenchResult(broken).ok, field).toBe(false);
    }
    const test = result();
    test.database.name = 'taleart_test';
    expect(validateBenchResult(test).ok).toBe(false);
    const target = result();
    target.target.p95Ms = 500;
    expect(validateBenchResult(target).ok).toBe(false);
    expect(validateBenchResult({ ...result(), extra: 1 }).ok).toBe(false);
  });
});

const facts = () => ({
  schemaVersion: '1.0.0',
  profile: 'scale',
  region: 'eu-central-1',
  dateVerified: '2026-11-28',
  latestBenchmarkRunId: 'bench-20261128T100000-abc123',
  prices: [
    {
      line: 'RDS PostgreSQL db.t4g.micro',
      unit: 'hour',
      usdPerUnit: 0.018,
      region: 'eu-central-1',
      dateVerified: '2026-11-28',
      reference: { kind: 'price-list-api', url: 'https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonRDS/current/index.json' },
      freeTier: { url: 'https://aws.amazon.com/free/', date: '2026-11-28' },
    },
  ],
  capacity: [{ requestsPerSecondAtP95: 120, region: 'eu-central-1', dateVerified: '2026-11-28', benchmarkRunId: 'bench-20261128T100000-abc123' }],
});

describe('the profile-facts schema', () => {
  it('accepts facts with region, date, Amazon links, Free Tier link and date, and run ids', () => {
    expect(validateProfileFacts(facts())).toEqual({ ok: true, errors: [] });
  });

  it('refuses a price or capacity entry without its provenance', () => {
    const cut = (mutate) => {
      const value = facts();
      mutate(value);
      return validateProfileFacts(value).ok;
    };
    expect(cut((f) => delete f.region)).toBe(false);
    expect(cut((f) => delete f.dateVerified)).toBe(false);
    expect(cut((f) => delete f.latestBenchmarkRunId)).toBe(false);
    expect(cut((f) => delete f.prices[0].reference)).toBe(false);
    expect(cut((f) => delete f.prices[0].freeTier)).toBe(false);
    expect(cut((f) => delete f.prices[0].freeTier.date)).toBe(false);
    expect(cut((f) => delete f.prices[0].dateVerified)).toBe(false);
    expect(cut((f) => delete f.prices[0].region)).toBe(false);
    expect(cut((f) => delete f.capacity[0].benchmarkRunId)).toBe(false);
    expect(cut((f) => (f.prices[0].reference.url = 'https://cloudprices.example.com/rds'))).toBe(false);
    expect(cut((f) => (f.prices[0].reference.url = 'https://evil.com/amazon.com/'))).toBe(false);
    expect(cut((f) => (f.dateVerified = '28/11/2026'))).toBe(false);
  });
});

describe('the profile-facts schema and estimates (1.1.0)', () => {
  const estimate = () => {
    const value = facts();
    value.schemaVersion = '1.1.0';
    delete value.latestBenchmarkRunId;
    value.assumptions = ['One assumed thing.'];
    Object.assign(value.prices[0], { kind: 'estimate', monthlyQuantity: 730 });
    value.prices[0].reference.publicationDate = '2026-11-01';
    const [entry] = value.capacity;
    delete entry.benchmarkRunId;
    Object.assign(entry, {
      kind: 'estimate',
      basis: 'A design target.',
      viewers: { requestsPerPageView: 5, pageViewsPerViewerPerMonth: 20, peakToAverageFactor: 10, monthlyActiveViewers: 315360 },
    });
    return value;
  };
  const cut = (mutate) => {
    const value = estimate();
    mutate(value);
    return validateProfileFacts(value).ok;
  };

  it('accepts an estimate with assumptions and no run id, and a measured 1.1.0 file', () => {
    expect(validateProfileFacts(estimate())).toEqual({ ok: true, errors: [] });
    expect(validateProfileFacts({ ...facts(), schemaVersion: '1.1.0' })).toEqual({ ok: true, errors: [] });
  });

  it('refuses an estimate without its provenance, or with a run id', () => {
    expect(cut((f) => delete f.assumptions)).toBe(false);
    expect(cut((f) => delete f.region)).toBe(false);
    expect(cut((f) => delete f.prices[0].region)).toBe(false);
    expect(cut((f) => delete f.prices[0].dateVerified)).toBe(false);
    expect(cut((f) => delete f.prices[0].reference)).toBe(false);
    expect(cut((f) => delete f.prices[0].reference.publicationDate)).toBe(false);
    expect(cut((f) => delete f.capacity[0].basis)).toBe(false);
    expect(cut((f) => (f.latestBenchmarkRunId = 'bench-20261128T100000-abc123'))).toBe(false);
    expect(cut((f) => (f.capacity[0].benchmarkRunId = 'bench-20261128T100000-abc123'))).toBe(false);
    expect(cut((f) => (f.schemaVersion = '1.0.0'))).toBe(false);
  });

  it('refuses a measured capacity without a run id', () => {
    const value = { ...facts(), schemaVersion: '1.1.0' };
    value.capacity[0].kind = 'measured';
    delete value.capacity[0].benchmarkRunId;
    expect(validateProfileFacts(value).ok).toBe(false);
  });
});

describe('the files around the schemas', () => {
  it('keeps the schemas next to the contract and versions them', () => {
    for (const file of ['bench-result', 'profile-facts']) {
      const schema = JSON.parse(readFileSync(join(ROOT, `deploy/contract/schemas/${file}.schema.json`), 'utf8'));
      const versions = schema.properties.schemaVersion.enum ?? [schema.properties.schemaVersion.const];
      for (const version of versions) expect(version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(schema.$id).toContain(`deploy/contract/schemas/${file}.schema.json`);
    }
  });
});

describe('early refusals', () => {
  it('refuses a bad run id or connection count at start', () => {
    expect(() => readConfig({ BENCH_RUN_ID: 'abc' })).toThrow(/BENCH_RUN_ID/);
    expect(readConfig({ BENCH_RUN_ID: 'run-2026-1' }).runId).toBe('run-2026-1');
    expect(() => readConfig({ BENCH_CONNECTIONS: '1.5' })).toThrow(/whole/);
    expect(() => readConfig({ BENCH_CONNECTIONS: '0.4' })).toThrow(/whole/);
  });
});

describe('the target guard', () => {
  const keys = 'tak_one,tak_two';
  const env = (extra) => ({ BENCH_TARGET_URL: 'http://localhost:3000', BENCH_TARGET_KEYS: keys, ...extra });

  it('knows local hosts', () => {
    for (const host of ['localhost', 'app.localhost', 'box.local', '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.1.5', '169.254.1.1', '[::1]', '[fc00::1]', '[fd12::1]', '[fe80::1]']) {
      expect(isLocalHost(host), host).toBe(true);
    }
    for (const host of ['api.example.com', '8.8.8.8', '172.32.0.1', '172.15.0.1', '192.169.0.1', '11.0.0.1', '[2001:db8::1]', 'localhost.example.com', 'production.local.example.org']) {
      expect(isLocalHost(host), host).toBe(false);
    }
  });

  it('reads a local target with its keys, beacons on', () => {
    expect(readTarget({})).toBeNull();
    expect(readTarget(env())).toEqual({ baseUrl: 'http://localhost:3000', local: true, keys: ['tak_one', 'tak_two'], beacons: true });
    expect(readTarget(env({ BENCH_BEACONS: 'off' })).beacons).toBe(false);
    expect(() => readTarget(env({ BENCH_BEACONS: 'maybe' }))).toThrow(/BENCH_BEACONS/);
  });

  it('refuses a public host without BENCH_ALLOW_REMOTE=yes and names the flag', () => {
    expect(() => readTarget(env({ BENCH_TARGET_URL: 'https://api.example.com' }))).toThrow(/BENCH_ALLOW_REMOTE=yes/);
    expect(() => readTarget(env({ BENCH_TARGET_URL: 'https://app.production.example.com', BENCH_ALLOW_REMOTE: 'true' }))).toThrow(/BENCH_ALLOW_REMOTE=yes/);
  });

  it('needs profile, region and API instance for a confirmed remote target', () => {
    const remote = env({ BENCH_TARGET_URL: 'https://api.example.com/', BENCH_ALLOW_REMOTE: 'yes' });
    expect(() => readTarget(remote)).toThrow(/BENCH_PROFILE.*BENCH_REGION.*BENCH_API_INSTANCE/);
    const full = { ...remote, BENCH_PROFILE: 'scale', BENCH_REGION: 'eu-central-1', BENCH_API_INSTANCE: 't4g.medium,2,4' };
    expect(readTarget(full)).toMatchObject({ baseUrl: 'https://api.example.com', local: false, beacons: true });
    expect(readConfig(full)).toMatchObject({ mode: 'target', databaseName: null, profile: 'scale' });
  });

  it('does not take the .env.example defaults for a deployed profile or a second mode', () => {
    const remote = env({ BENCH_TARGET_URL: 'https://api.example.com/', BENCH_ALLOW_REMOTE: 'yes', BENCH_API_INSTANCE: 't4g.medium,2,4' });
    expect(() => readTarget({ ...remote, BENCH_PROFILE: 'local', BENCH_REGION: 'local' })).toThrow(/BENCH_PROFILE.*BENCH_REGION/);
    const copied = { BENCH_DATABASE_URL: 'postgres://taleart:taleart@localhost:5432/taleart_bench' };
    expect(readTarget(env(copied))).toMatchObject({ local: true });
    expect(() => readTarget(env({ BENCH_DATABASE_URL: `${URL_BASE}other_bench` }))).toThrow(/both set/);
  });

  it('refuses no keys, a bad key, both modes and a bad URL', () => {
    expect(() => readTarget(env({ BENCH_TARGET_KEYS: '' }))).toThrow(/BENCH_TARGET_KEYS/);
    expect(() => readTarget(env({ BENCH_TARGET_KEYS: 'tak_a,nope' }))).toThrow(/zone key/);
    expect(() => readTarget(env({ BENCH_DATABASE_URL: `${URL_BASE}x_bench` }))).toThrow(/both set/);
    expect(() => readConfig(env({ BENCH_DATABASE_URL: `${URL_BASE}x_bench` }))).toThrow(/both set/);
    expect(() => readTarget(env({ BENCH_TARGET_URL: 'ftp://localhost' }))).toThrow(/http/);
    expect(() => readTarget(env({ BENCH_TARGET_URL: 'nonsense' }))).toThrow(/not a URL/);
  });

  it('builds reads only without beacons, and as many zones as keys', () => {
    const two = [{ key: 'tak_a' }, { key: 'tak_b' }];
    const requests = buildRequests(two, 'v', new Date(), { beacons: false, zoneCount: 2 });
    expect(requests).toHaveLength(CYCLE.reads);
    expect(requests.every((r) => r.method === 'GET')).toBe(true);
    expect(() => buildRequests(two, 'v')).toThrow(/zones/);
  });
});

describe('the bench-result schema 1.1.0', () => {
  const target = () => {
    const value = result();
    return {
      ...value,
      schemaVersion: '1.1.0',
      source: { mode: 'target', baseUrl: 'https://api.example.com', beacons: false },
      database: null,
      headroom: { cpu: null, database: null },
      scenario: { ...value.scenario, readShare: 1, beaconShare: 0 },
      steps: [{ targetRequestsPerSecond: 50, requestsPerSecond: 50, requests: 500, failures: 0, p50Ms: 5, p95Ms: 20, p99Ms: 40, passed: true }],
    };
  };

  it('accepts a target result with nulls and the origin only', () => {
    expect(validateBenchResult(target())).toEqual({ ok: true, errors: [] });
    expect(validateBenchResult({ ...result(), schemaVersion: '1.1.0', source: { mode: 'local', beacons: true } }).ok).toBe(true);
  });

  it('keeps 1.0.0 strict: no nulls, no source, database required', () => {
    expect(validateBenchResult({ ...target(), schemaVersion: '1.0.0' }).ok).toBe(false);
    expect(validateBenchResult({ ...result(), source: { mode: 'local', beacons: true } }).ok).toBe(false);
    const nullHeadroom = result();
    nullHeadroom.headroom.cpu = null;
    expect(validateBenchResult(nullHeadroom).ok).toBe(false);
    const noDatabase = result();
    delete noDatabase.database;
    expect(validateBenchResult(noDatabase).ok).toBe(false);
  });

  it('ties the nulls to the source: a local run measures its database and CPU, a target run does not', () => {
    const local = () => ({ ...result(), schemaVersion: '1.1.0', source: { mode: 'local', beacons: true } });
    expect(validateBenchResult(local()).ok).toBe(true);
    const noDatabase = local();
    noDatabase.database = null;
    expect(validateBenchResult(noDatabase).ok, 'local run, null database').toBe(false);
    const noCpu = local();
    noCpu.headroom.cpu = null;
    expect(validateBenchResult(noCpu).ok, 'local run, null cpu').toBe(false);
    const noDbHeadroom = local();
    noDbHeadroom.headroom.database = null;
    expect(validateBenchResult(noDbHeadroom).ok, 'local run, null database headroom').toBe(false);
    const noSource = result();
    noSource.database = null;
    expect(validateBenchResult({ ...noSource, schemaVersion: '1.1.0' }).ok, 'no source, null database').toBe(false);
    const omitted = target();
    delete omitted.database;
    expect(validateBenchResult(omitted).ok, 'target run, database omitted').toBe(false);
    const measured = target();
    measured.database = result().database;
    expect(validateBenchResult(measured).ok, 'target run, a database').toBe(false);
    const cpu = target();
    cpu.headroom.cpu = result().headroom.cpu;
    expect(validateBenchResult(cpu).ok, 'target run, a cpu').toBe(false);
  });

  it('refuses a target source without an origin, or with a path or credentials', () => {
    for (const baseUrl of [undefined, 'https://api.example.com/x', 'https://u:k@api.example.com', 'https://api.example.com?key=tak_x']) {
      const value = target();
      value.source = { mode: 'target', beacons: false, ...(baseUrl ? { baseUrl } : {}) };
      expect(validateBenchResult(value).ok, String(baseUrl)).toBe(false);
    }
  });
});

// Each run waits on the clock by design: the fixed 3 s warm-up plus one 1 s step (BENCH_STEP_SECONDS=1), so a run
// takes about 4 s and the 5 s default timeout left a second of slack, which a loaded machine used up. The budget is
// the known 4 s of waiting times a generous factor for slow starts and load, not a guess at the machine's speed.
describe('a run against a target', { timeout: 30_000 }, () => {
  /** A tiny API: two keys, a zone read and a beacon; counts what it was asked. */
  async function fakeApi() {
    const seen = { gets: 0, posts: 0, other: [] };
    const server = createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/delivery/v1/zone') {
        seen.gets++;
        if (!['Bearer tak_good1', 'Bearer tak_good2'].includes(req.headers.authorization)) return res.writeHead(401).end();
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ taleGroups: [{ id: 'g1' }] }));
      }
      if (req.method === 'POST' && req.url === '/delivery/v1/events') {
        seen.posts++;
        return res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ accepted: 1 }));
      }
      seen.other.push(`${req.method} ${req.url}`);
      res.writeHead(404).end();
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    return { seen, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => (server.closeAllConnections(), server.close(done))) };
  }

  const file = join(tmpdir(), `taleart-bench-spec-${process.pid}.json`);
  const configFor = (api, extra = {}) => ({
    ...readConfig({ BENCH_TARGET_URL: api.url, BENCH_TARGET_KEYS: 'tak_good1,tak_good2', BENCH_RATES: '20', BENCH_STEP_SECONDS: '1', BENCH_CONNECTIONS: '2', BENCH_RESULT_FILE: file, ...extra }),
    resultFile: file,
  });

  it('writes a validated result with null headroom and sends beacons by default', async () => {
    const api = await fakeApi();
    try {
      const written = await runTarget(configFor(api), () => undefined);
      expect(written).toMatchObject({ schemaVersion: '1.1.0', source: { mode: 'target', baseUrl: api.url, beacons: true }, database: null, headroom: { cpu: null, database: null } });
      expect(JSON.stringify(written)).not.toContain('tak_good');
      expect(validateBenchResult(JSON.parse(readFileSync(file, 'utf8'))).ok).toBe(true);
      expect(api.seen.posts).toBeGreaterThan(0);
      expect(api.seen.other).toEqual([]);
    } finally {
      await api.close();
      rmSync(file, { force: true });
    }
  });

  it('sends no POST with BENCH_BEACONS=off', async () => {
    const api = await fakeApi();
    try {
      const written = await runTarget(configFor(api, { BENCH_BEACONS: 'off' }), () => undefined);
      expect(api.seen.posts).toBe(0);
      expect(written.scenario).toMatchObject({ readShare: 1, beaconShare: 0 });
    } finally {
      await api.close();
      rmSync(file, { force: true });
    }
  });

  it('stops with the status of a refused key and writes nothing', async () => {
    const api = await fakeApi();
    try {
      await expect(runTarget({ ...configFor(api), target: { ...configFor(api).target, keys: ['tak_good1', 'tak_bad'] } }, () => undefined)).rejects.toThrow(/401 for key 2 of 2/);
      expect(existsSync(file)).toBe(false);
    } finally {
      await api.close();
    }
  });
});
