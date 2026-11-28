// Target mode (spine AD-26, AD-27): the same scenario against an API that is already running somewhere, such as
// a deployed profile. It starts nothing, seeds nothing and sets nothing up; the site keys are given to it.
// BENCH_TARGET_URL switches it on; the variables are in deploy/contract/env-contract.json with scope `test`.

const DEFAULT_BENCH_DATABASE_URL = 'postgres://taleart:taleart@localhost:5432/taleart_bench';

/** True for a host that is on this machine or a private network, where a run needs no confirmation. */
export function isLocalHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (host.includes(':')) {
    if (host === '::1') return true;
    const first = parseInt(host.split(':')[0] || '0', 16);
    if (!Number.isFinite(first) || host.startsWith(':')) return false;
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  return false;
}

/** Whether the run sends beacons: on unless BENCH_BEACONS is `off`. */
function beaconsFrom(value) {
  if (value === undefined || value === '' || value === 'on') return true;
  if (value === 'off') return false;
  throw new Error(`BENCH_BEACONS must be "on" or "off", not "${value}"`);
}

/**
 * The target settings from the environment, or null when BENCH_TARGET_URL is not set. Refuses, before any request,
 * a database URL beside it, a public host without BENCH_ALLOW_REMOTE=yes, and a missing or malformed key.
 * The result carries the keys; callers must never print or write them.
 */
export function readTarget(env = process.env) {
  const raw = env['BENCH_TARGET_URL'];
  if (!raw) return null;
  // The default of .env.example is what a copied .env carries; only a database the user chose counts as the other mode.
  if (env['BENCH_DATABASE_URL'] && env['BENCH_DATABASE_URL'] !== DEFAULT_BENCH_DATABASE_URL) throw new Error('BENCH_TARGET_URL and BENCH_DATABASE_URL are both set: the bench runs in one mode, against a target or against its own database');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('BENCH_TARGET_URL is not a URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('BENCH_TARGET_URL must start with http:// or https://');
  if (url.username || url.password) throw new Error('BENCH_TARGET_URL must not carry credentials');
  const local = isLocalHost(url.hostname);
  if (!local && env['BENCH_ALLOW_REMOTE'] !== 'yes') {
    throw new Error(
      `BENCH_TARGET_URL points at ${url.hostname}, which is not localhost, a loopback address or a private network address. ` +
        'The bench writes beacons into its target; set BENCH_ALLOW_REMOTE=yes to run against it.',
    );
  }
  if (!local) {
    // `local` is the default of .env.example, so it does not count as naming a deployed profile or region.
    const missing = ['BENCH_PROFILE', 'BENCH_REGION', 'BENCH_API_INSTANCE'].filter((name) => !env[name] || (name !== 'BENCH_API_INSTANCE' && env[name] === 'local'));
    if (missing.length > 0) throw new Error(`A remote target needs ${missing.join(', ')} (this machine's size is not the target's)`);
  }
  const keys = [...new Set((env['BENCH_TARGET_KEYS'] ?? '').split(',').map((key) => key.trim()).filter(Boolean))];
  if (keys.length === 0) throw new Error('BENCH_TARGET_KEYS is empty: give the target one or more zone keys (tak_...) separated by commas');
  if (keys.some((key) => !/^tak_\S+$/.test(key))) throw new Error('BENCH_TARGET_KEYS holds a value that is not a zone key (tak_...)');
  return { baseUrl: url.origin, local, keys, beacons: beaconsFrom(env['BENCH_BEACONS']) };
}
