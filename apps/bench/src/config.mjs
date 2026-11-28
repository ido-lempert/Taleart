// What one bench run is told: the environment read once, with the guard that keeps it off every database
// but its own. The variables are in deploy/contract/env-contract.json with scope `test`.
import { readFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { readTarget } from './target.mjs';

export const ROOT = resolve(import.meta.dirname, '../../..');
export const DEFAULT_BENCH_DATABASE_URL = 'postgres://taleart:taleart@localhost:5432/taleart_bench';

/**
 * The database name of a connection string, or an Error when the bench may not use it: it must end in
 * `_bench`, so never a `_test` database (the tests clear those) or a production one, and must be made of
 * lower-case letters, digits and underscores only, because it is dropped and made again at every run.
 */
export function benchDatabaseName(url, otherUrls = []) {
  let name;
  try {
    name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
  } catch {
    throw new Error('BENCH_DATABASE_URL is not a connection string');
  }
  if (!/^[a-z][a-z0-9_]*_bench$/.test(name)) {
    throw new Error(`BENCH_DATABASE_URL must name a database that ends in _bench (lower-case letters, digits and underscores), not "${name}"`);
  }
  for (const other of otherUrls) {
    if (!other) continue;
    try {
      if (decodeURIComponent(new URL(other).pathname.replace(/^\//, '')) === name) {
        throw new Error(`BENCH_DATABASE_URL names the same database as DATABASE_URL or TEST_DATABASE_URL ("${name}"); the bench needs its own`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('BENCH_DATABASE_URL names')) throw err;
    }
  }
  return name;
}

/** The same server, with another database name: where the bench database is dropped and made. */
export function maintenanceUrl(url) {
  const parsed = new URL(url);
  parsed.pathname = '/postgres';
  return parsed.toString();
}

/** `name,vcpus,memoryGiB` (vcpus and memory may be left out or `-`), as an instance object. */
export function parseInstance(text, fallback) {
  if (!text || !text.trim()) return fallback;
  const [name, vcpus, memory] = text.split(',').map((part) => part.trim());
  const number = (value, label) => {
    if (value === undefined || value === '' || value === '-') return null;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`Instance "${text}": ${label} must be a number above 0`);
    return parsed;
  };
  if (!name) throw new Error(`Instance "${text}" needs a name`);
  const cpu = number(vcpus, 'vcpus');
  if (cpu !== null && !Number.isInteger(cpu)) throw new Error(`Instance "${text}": vcpus must be a whole number`);
  return { name, vcpus: cpu, memoryGiB: number(memory, 'memoryGiB') };
}

/** The rates to try, requests a second, rising: a list of numbers above 0. */
export function parseRates(text) {
  const rates = text.split(',').map((part) => Number(part.trim()));
  if (rates.length === 0 || rates.some((rate) => !Number.isFinite(rate) || rate <= 0) || rates.some((rate, i) => i > 0 && rate <= rates[i - 1])) {
    throw new Error(`BENCH_RATES must be rising numbers above 0 separated by commas, not "${text}"`);
  }
  return rates;
}

/** A BENCH_RUN_ID the result schema accepts, or undefined when left out. */
function runIdFrom(value) {
  if (!value) return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{5,79}$/.test(value)) throw new Error('BENCH_RUN_ID must be 6 to 80 letters, digits, dots, underscores or hyphens');
  return value;
}

/** The run's settings from the environment. */
export function readConfig(env = process.env) {
  const target = readTarget(env);
  const databaseUrl = env['BENCH_DATABASE_URL'] || DEFAULT_BENCH_DATABASE_URL;
  const databaseName = target ? null : benchDatabaseName(databaseUrl, [env['DATABASE_URL'], env['TEST_DATABASE_URL']]);
  const number = (name, raw, fallback) => {
    const value = raw ? Number(raw) : fallback;
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a number above 0`);
    return value;
  };
  const wholeNumber = (name, value) => {
    if (!Number.isInteger(value)) throw new Error(`${name} must be a whole number above 0`);
    return value;
  };
  const here = { name: 'local', vcpus: cpus().length, memoryGiB: Math.round((totalmem() / 2 ** 30) * 10) / 10 };
  return {
    mode: target ? 'target' : 'local',
    target,
    databaseUrl: target ? null : databaseUrl,
    databaseName,
    profile: env['BENCH_PROFILE'] || 'local',
    region: env['BENCH_REGION'] || 'local',
    runId: runIdFrom(env['BENCH_RUN_ID']) ?? `bench-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')}-${Math.random().toString(36).slice(2, 8)}`,
    apiInstance: parseInstance(env['BENCH_API_INSTANCE'], here),
    databaseInstance: parseInstance(env['BENCH_DB_INSTANCE'], { name: 'local', vcpus: null, memoryGiB: null }),
    rates: parseRates(env['BENCH_RATES'] || '25,50,100,200,400,800'),
    stepSeconds: number('BENCH_STEP_SECONDS', env['BENCH_STEP_SECONDS'], 10),
    connections: wholeNumber('BENCH_CONNECTIONS', number('BENCH_CONNECTIONS', env['BENCH_CONNECTIONS'], 32)),
    resultFile: resolve(ROOT, env['BENCH_RESULT_FILE'] || 'dist/bench/result.json'),
  };
}

/** The release the run measures: `taleartVersion` of gradle.properties, the version every artifact shares. */
export function appVersion(root = ROOT) {
  const text = readFileSync(join(root, 'gradle.properties'), 'utf8');
  const match = /^taleartVersion=(\S+)$/m.exec(text);
  if (!match) throw new Error('gradle.properties has no taleartVersion');
  return match[1];
}

/** `contractVersion` of deploy/contract/env-contract.json. */
export function contractVersion(root = ROOT) {
  return JSON.parse(readFileSync(join(root, 'deploy/contract/env-contract.json'), 'utf8')).contractVersion;
}
