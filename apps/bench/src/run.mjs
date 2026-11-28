// One bench run: a fresh `_bench` database, the built API on it, the demo seed, then the fixed scenario at rising
// rates until the p95 target or a failure stops it. Everything it makes lives in dist/bench and the bench database.
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { cpus, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import autocannon from 'autocannon';
import pg from 'pg';
import { appVersion, contractVersion, maintenanceUrl, ROOT } from './config.mjs';
import { validateBenchResult } from './schemas.mjs';
import { BEACON_SHARE, buildRequests, FLOOR_REQUESTS_PER_SECOND, READ_SHARE, SCENARIO_ID, SCENARIO_VERSION, TARGET_P95_MS, ZONE_COUNT } from './scenario.mjs';
import { percentile, round1, stepPassed, summarize } from './stats.mjs';

const API_MAIN = join(ROOT, 'dist/apps/api/main.js');

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Drops and makes the bench database. The caller has checked its name ends in _bench. */
export async function resetDatabase(config) {
  const admin = new pg.Client({ connectionString: maintenanceUrl(config.databaseUrl) });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${config.databaseName}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${config.databaseName}"`);
  } finally {
    await admin.end();
  }
}

/** Starts the built API on the bench database; resolves with the child and a function that waits for a log message. */
function startApi(config, port, workDir) {
  if (!existsSync(API_MAIN)) throw new Error(`${API_MAIN} is missing: build the API first (nx run api:build)`);
  const env = {
    // The system's own variables only (never TaleArt configuration), so the API finds node's tools.
    ...Object.fromEntries(['PATH', 'HOME', 'TMPDIR'].filter((name) => process.env[name]).map((name) => [name, process.env[name]])),
    NODE_ENV: 'production',
    DATABASE_URL: config.databaseUrl,
    PORT: String(port),
    PUBLIC_API_URL: `http://127.0.0.1:${port}`,
    MEDIA_DIR: join(workDir, 'media'),
    SDK_BUILDS_DIR: 'off',
    TALEART_MCP: 'off',
    // The limit is per visitor; the scenario's load is one machine, so it would measure the limit, not the app.
    DELIVERY_RATE_LIMIT_BURST: '0',
    TALEART_SETUP_PASSWORD: 'true',
    TALEART_SEED_DEMO: 'true',
  };
  const child = spawn(process.execPath, [API_MAIN], { cwd: workDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = [];
  const waiters = [];
  const onLine = (line) => {
    lines.push(line);
    for (const waiter of [...waiters]) if (waiter.test(line)) waiter.done(line);
  };
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      onLine(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
    }
  });
  child.stderr.on('data', (chunk) => onLine(`stderr: ${chunk}`));
  const exited = new Promise((_, reject) => child.once('exit', (code) => reject(new Error(`The API exited with ${code} before it was ready:\n${lines.slice(-15).join('\n')}`))));
  let died = null;
  child.once('exit', (code) => (died = new Error(`The API exited with ${code} during the run:\n${lines.slice(-15).join('\n')}`)));
  exited.catch(() => undefined);
  const waitFor = (test, ms, what) =>
    Promise.race([
      new Promise((resolve) => {
        const found = lines.find((line) => test(line));
        if (found) return resolve(found);
        const waiter = { test, done: (line) => (waiters.splice(waiters.indexOf(waiter), 1), resolve(line)) };
        waiters.push(waiter);
      }),
      exited,
      sleep(ms).then(() => {
        throw new Error(`Timed out waiting for ${what}:\n${lines.slice(-15).join('\n')}`);
      }),
    ]);
  return { child, waitFor, assertAlive: () => { if (died) throw died; } };
}

async function managementApi(base, cookie, method, path, body) {
  const response = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { cookie, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/** Sets up the first admin (password), waits for the demo seed, and gives each zone a fresh key. */
async function prepareZones(base, waitFor) {
  const setup = await fetch(`${base}/api/v1/auth/setup/password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Bench', email: 'bench@example.com', username: 'bench', password: `Bn-${randomBytes(18).toString('base64url')}` }),
  });
  if (setup.status !== 201) throw new Error(`Setup answered ${setup.status}: ${(await setup.text()).slice(0, 300)}`);
  const cookie = setup.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const seeded = await waitFor((line) => /Demo seed: (created|skipped|.*failed)|Demo seed failed/.test(line), 180_000, 'the demo seed');
  if (!seeded.includes('Demo seed: created')) throw new Error(`The demo seed did not finish: ${seeded}`);
  const zones = await managementApi(base, cookie, 'GET', '/zones');
  if (zones.length !== ZONE_COUNT) throw new Error(`The scenario has ${ZONE_COUNT} zones, the seed made ${zones.length}`);
  const prepared = [];
  for (const zone of zones) {
    const issued = await managementApi(base, cookie, 'POST', `/zones/${zone.id}/key`, {});
    const delivered = await fetch(`${base}/delivery/v1/zone`, { headers: { authorization: `Bearer ${issued.key}`, 'x-taleart-visitor': randomUUID() } });
    if (!delivered.ok) throw new Error(`GET /delivery/v1/zone answered ${delivered.status} for ${zone.slug}`);
    const body = await delivered.json();
    const groupId = body.taleGroups?.[0]?.id;
    if (!groupId) throw new Error(`Zone ${zone.slug} delivers no tale group: the seed is not what the scenario needs`);
    prepared.push({ key: issued.key, groupId });
  }
  return prepared;
}

function cpuTimes() {
  return cpus().reduce((sum, cpu) => ({ idle: sum.idle + cpu.times.idle, total: sum.total + Object.values(cpu.times).reduce((a, b) => a + b, 0) }), { idle: 0, total: 0 });
}

/** The share of CPU time this host spent idle between two readings, 0 to 100. */
function idlePercent(before, after) {
  const idle = ((after.idle - before.idle) / Math.max(1, after.total - before.total)) * 100;
  return round1(Math.min(100, Math.max(0, idle)));
}

/** One step at one rate: the scenario's requests, percentiles of every response time, and (with a sampler) the host's CPU and the database's connections. */
async function runStep({ base, requests, rate, config, sampler }) {
  const times = [];
  // Against a target this machine's CPU is the load tool's, so it is not read at all.
  const cpuBefore = sampler ? cpuTimes() : null;
  sampler?.reset();
  const instance = autocannon({
    url: base,
    connections: config.connections,
    duration: config.stepSeconds,
    overallRate: rate,
    requests,
    timeout: 10,
  });
  instance.on('response', (_client, _status, _bytes, responseTime) => times.push(responseTime));
  const result = await instance;
  const cpuAfter = sampler ? cpuTimes() : null;
  const failures = result.errors + result.timeouts + result.non2xx;
  const step = {
    targetRequestsPerSecond: rate,
    requestsPerSecond: round1(result.requests.total / config.stepSeconds),
    requests: result.requests.total,
    failures,
    p50Ms: round1(percentile(times, 50)),
    p95Ms: round1(percentile(times, 95)),
    p99Ms: round1(percentile(times, 99)),
    // Against a target, this machine's CPU is the load tool's, not the API's, and the database is not ours to look at.
    ...(sampler && cpuBefore && cpuAfter ? { cpuIdlePercent: idlePercent(cpuBefore, cpuAfter), peakDatabaseConnections: sampler.peak() } : {}),
  };
  return { ...step, passed: stepPassed(step, TARGET_P95_MS) };
}

/** Counts the bench database's connections twice a second. */
async function connectionSampler(config) {
  const client = new pg.Client({ connectionString: config.databaseUrl });
  await client.connect();
  const max = Number((await client.query('SHOW max_connections')).rows[0].max_connections);
  const version = (await client.query('SHOW server_version')).rows[0].server_version;
  let peak = 0;
  const timer = setInterval(async () => {
    try {
      const { rows } = await client.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [config.databaseName]);
      peak = Math.max(peak, rows[0].n);
    } catch {
      // A sample that fails is a sample missed.
    }
  }, 500);
  return { max, version, reset: () => (peak = 0), peak: () => peak, stop: async () => (clearInterval(timer), client.end()) };
}

/** Warm-up, then the rates in turn until one fails the target. Returns the steps. */
async function measure({ base, requests, config, sampler, log, assertAlive }) {
  log('Warming up');
  await runStep({ base, requests, rate: config.rates[0], config: { ...config, stepSeconds: 3 }, sampler });
  const steps = [];
  for (const rate of config.rates) {
    const step = await runStep({ base, requests, rate, config, sampler });
    assertAlive?.();
    steps.push(step);
    log(`${rate}/s asked: ${step.requestsPerSecond}/s served, p95 ${step.p95Ms} ms, ${step.failures} failures${step.passed ? '' : ' (stop)'}`);
    if (!step.passed) break;
  }
  return steps;
}

/** The scenario block of a result, shared by both modes. */
function scenarioBlock(config, zones, beacons) {
  return {
    id: SCENARIO_ID,
    version: SCENARIO_VERSION,
    zones,
    readShare: beacons ? READ_SHARE : 1,
    beaconShare: beacons ? BEACON_SHARE : 0,
    connections: config.connections,
    stepSeconds: config.stepSeconds,
    tool: { name: 'autocannon', version: JSON.parse(readFileSync(join(ROOT, 'node_modules/autocannon/package.json'), 'utf8')).version },
  };
}

/** Validates a result against the schema and writes it; nothing is written when it does not match. */
function writeResult(result, config) {
  const checked = validateBenchResult(result);
  if (!checked.ok) throw new Error(`The result does not match its schema:\n${checked.errors.join('\n')}`);
  mkdirSync(dirname(config.resultFile), { recursive: true });
  writeFileSync(config.resultFile, JSON.stringify(result, null, 2) + '\n');
  return result;
}

/**
 * Target mode: the scenario against a running API at config.target.baseUrl with the keys it is given. Makes only
 * GET /delivery/v1/zone and POST /delivery/v1/events calls. Nothing is written when a key is refused.
 */
export async function runTarget(config, log = (message) => console.error(message)) {
  const { baseUrl, keys, beacons } = config.target;
  const startedAt = new Date();
  log(`Target ${baseUrl}: ${keys.length} key(s), beacons ${beacons ? 'on (events are written into the target)' : 'off (reads only)'}`);
  const visitor = randomUUID();
  const zones = [];
  for (const [index, key] of keys.entries()) {
    const delivered = await fetch(`${baseUrl}/delivery/v1/zone`, { headers: { authorization: `Bearer ${key}`, 'x-taleart-visitor': visitor }, signal: AbortSignal.timeout(15_000) }).catch((err) => {
      throw new Error(`BENCH_TARGET_URL ${baseUrl} did not answer GET /delivery/v1/zone for key ${index + 1} of ${keys.length}: ${err.cause?.code ?? err.message}`);
    });
    if (!delivered.ok) throw new Error(`GET /delivery/v1/zone answered ${delivered.status} for key ${index + 1} of ${keys.length}`);
    const body = await delivered.json().catch(() => ({}));
    const groupId = body.taleGroups?.[0]?.id;
    if (beacons && !groupId) throw new Error(`The zone of key ${index + 1} of ${keys.length} delivers no tale group: a beacon needs one (BENCH_BEACONS=off runs reads only)`);
    zones.push({ key, groupId });
  }
  const requests = buildRequests(zones, visitor, new Date(), { beacons, zoneCount: zones.length });
  if (beacons) {
    const beacon = requests.at(-1);
    const sent = await fetch(`${baseUrl}${beacon.path}`, { method: 'POST', headers: beacon.headers, body: beacon.body, signal: AbortSignal.timeout(15_000) }).catch((err) => {
      throw new Error(`BENCH_TARGET_URL ${baseUrl} did not answer POST ${beacon.path}: ${err.cause?.code ?? err.message}`);
    });
    const accepted = await sent.json().catch(() => ({}));
    if (sent.status !== 202 || !(accepted.accepted > 0)) throw new Error(`The scenario's beacon was not kept: ${sent.status} ${JSON.stringify(accepted)}`);
  }
  const steps = await measure({ base: baseUrl, requests, config, sampler: null, log });
  const result = {
    schemaVersion: '1.1.0',
    source: { mode: 'target', baseUrl, beacons },
    runId: config.runId,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    appVersion: appVersion(),
    contractVersion: contractVersion(),
    profile: config.profile,
    region: config.region,
    instances: { api: config.apiInstance, database: config.databaseInstance },
    database: null,
    scenario: scenarioBlock(config, zones.length, beacons),
    target: { p95Ms: TARGET_P95_MS, floorRequestsPerSecond: FLOOR_REQUESTS_PER_SECOND },
    steps,
    result: summarize(steps, FLOOR_REQUESTS_PER_SECOND),
    headroom: { cpu: null, database: null },
  };
  return writeResult(result, config);
}

/** Runs the whole benchmark and returns the result object (validated against the schema). */
export async function runBench(config, log = (message) => console.error(message)) {
  // Before any connection: a missing build must not cost the bench database.
  if (!existsSync(API_MAIN)) throw new Error(`${API_MAIN} is missing: build the API first (nx run api:build)`);
  const startedAt = new Date();
  const workDir = mkdtempSync(join(tmpdir(), 'taleart-bench-'));
  let api;
  let sampler;
  try {
    log(`Resetting database ${config.databaseName}`);
    await resetDatabase(config);
    const port = await freePort();
    api = startApi(config, port, workDir);
    await api.waitFor((line) => line.includes('Delivery API at'), 120_000, 'the API to listen');
    const base = `http://127.0.0.1:${port}`;
    log('Setting up and seeding the demo project');
    const zones = await prepareZones(base, api.waitFor);
    const requests = buildRequests(zones, randomUUID());
    const beacon = await fetch(`${base}/delivery/v1/events`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: requests.at(-1).body });
    const accepted = await beacon.json().catch(() => ({}));
    if (beacon.status !== 202 || !(accepted.accepted > 0)) {
      throw new Error(`The scenario's beacon was not kept: ${beacon.status} ${JSON.stringify(accepted)}`);
    }
    sampler = await connectionSampler(config);
    const steps = await measure({ base, requests, config, sampler, log, assertAlive: api.assertAlive });
    const summary = summarize(steps, FLOOR_REQUESTS_PER_SECOND);
    const shown = steps.filter((s) => s.passed).at(-1) ?? steps.at(-1);
    const result = {
      schemaVersion: '1.1.0',
      source: { mode: 'local', beacons: true },
      runId: config.runId,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      appVersion: appVersion(),
      contractVersion: contractVersion(),
      profile: config.profile,
      region: config.region,
      instances: { api: config.apiInstance, database: config.databaseInstance },
      database: { name: config.databaseName, postgresVersion: sampler.version },
      scenario: scenarioBlock(config, zones.length, true),
      target: { p95Ms: TARGET_P95_MS, floorRequestsPerSecond: FLOOR_REQUESTS_PER_SECOND },
      steps,
      result: summary,
      headroom: {
        cpu: { scope: 'host', idlePercent: shown.cpuIdlePercent },
        database: {
          maxConnections: sampler.max,
          peakConnections: Math.min(sampler.max, Math.max(...steps.map((s) => s.peakDatabaseConnections))),
          headroomPercent: round1(100 * (1 - Math.min(1, Math.max(...steps.map((s) => s.peakDatabaseConnections)) / sampler.max))),
        },
      },
    };
    return writeResult(result, config);
  } finally {
    if (sampler) await sampler.stop().catch(() => undefined);
    if (api) {
      const stopped = new Promise((done) => (api.child.exitCode !== null ? done() : api.child.once('exit', done)));
      api.child.kill('SIGTERM');
      await Promise.race([stopped, sleep(10_000)]);
      if (api.child.exitCode === null) api.child.kill('SIGKILL');
    }
    rmSync(workDir, { recursive: true, force: true });
  }
}
