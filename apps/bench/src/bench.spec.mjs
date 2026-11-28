import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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

describe('the files around the schemas', () => {
  it('keeps the schemas next to the contract and versions them', () => {
    for (const file of ['bench-result', 'profile-facts']) {
      const schema = JSON.parse(readFileSync(join(ROOT, `deploy/contract/schemas/${file}.schema.json`), 'utf8'));
      expect(schema.properties.schemaVersion.const).toMatch(/^\d+\.\d+\.\d+$/);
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
