import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
// A plain .mjs module without types (the workspace is not strict, so no declaration is needed).
// eslint-disable-next-line @nx/enforce-module-boundaries -- deploy/ is outside the api project, as in the docs and dashboard specs
import { envExample } from '../../../deploy/contract/generate-env-example.mjs';
import { CUSTOM_VARIABLES, type EnvContract, validateEnv } from './env-contract';

const ROOT = resolve(__dirname, '../../..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');
const contract = JSON.parse(read('deploy/contract/env-contract.json')) as EnvContract;
const names = new Set(contract.variables.map((v) => v.name));

/** The variables of a .env file's lines (`NAME=value`), comments skipped. */
function dotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

describe('validateEnv', () => {
  it('accepts no variables and the previous release defaults, naming nothing', () => {
    expect(validateEnv({}, contract)).toEqual({ errors: [], warnings: [] });
    const previous = { DATABASE_POOL_MAX: '20', SDK_BUILDS_KEPT: '5', TRUST_PROXY: '1', TALEART_SETUP_PASSWORD: 'false', DELIVERY_RATE_LIMIT_BURST: '' };
    expect(validateEnv(previous, contract)).toEqual({ errors: [], warnings: [] });
  });

  it('names the variable of an invalid known value', () => {
    const report = validateEnv({ DATABASE_POOL_MAX: 'abc', TALEART_MCP: 'maybe' }, contract);
    expect(report.errors).toHaveLength(2);
    expect(report.errors.join('\n')).toContain('DATABASE_POOL_MAX');
    expect(report.errors.join('\n')).toContain('TALEART_MCP');
  });

  it('checks ranges and the complex variables with the code own parsers', () => {
    expect(validateEnv({ PORT: '70000' }, contract).errors[0]).toContain('PORT');
    expect(validateEnv({ TRUST_PROXY: '99' }, contract).errors[0]).toContain('TRUST_PROXY');
    expect(validateEnv({ TRUST_PROXY: '10.0.0.0/8,loopback' }, contract).errors).toEqual([]);
    expect(validateEnv({ DELIVERY_RATE_LIMIT_BURST: '5', DELIVERY_RATE_LIMIT_PER_SECOND: '0' }, contract).errors).toHaveLength(1);
    expect(validateEnv({ SDK_BUILDS_KEPT: '1' }, contract).errors[0]).toContain('SDK_BUILDS_KEPT');
    expect(validateEnv({ WEB_SDK_FILE: 'sdk.txt' }, contract).errors[0]).toContain('WEB_SDK_FILE');
    for (const name of ['MEDIA_CACHE_SECONDS', 'DELIVERY_CACHE_SECONDS']) {
      expect(validateEnv({ [name]: '-1' }, contract).errors[0]).toContain(name);
      expect(validateEnv({ [name]: 'abc' }, contract).errors[0]).toContain(name);
      expect(validateEnv({ [name]: '0' }, contract).errors).toEqual([]);
    }
    expect(validateEnv({ TALE_TEST_ELEMENT_TYPES: 'on', NODE_ENV: 'production' }, contract).errors[0]).toContain('TALE_TEST_ELEMENT_TYPES');
    expect(validateEnv({ TALE_TEST_ELEMENT_TYPES: 'on', NODE_ENV: 'test' }, contract).errors).toEqual([]);
    expect(validateEnv({ PROJECT_MEDIA_MAX_FILES: '0' }, contract).errors[0]).toContain('PROJECT_MEDIA_MAX_FILES');
  });

  it('accepts every whole-number form the code reads with Number(), and PORT 0', () => {
    for (const value of ['20.0', '1e1', '0x14', '+5', ' 7 ']) expect(validateEnv({ DATABASE_POOL_MAX: value }, contract).errors, value).toEqual([]);
    expect(validateEnv({ PORT: '0' }, contract).errors).toEqual([]);
    expect(validateEnv({ DATABASE_POOL_MAX: '1.5' }, contract).errors).toHaveLength(1);
    expect(validateEnv({ DATABASE_POOL_MAX: '0' }, contract).errors).toHaveLength(1);
  });

  it('treats a whitespace-only value as unset', () => {
    expect(validateEnv({ DATABASE_POOL_MAX: '  ', PORT: '\t', TALEART_MCP: ' ', TRUST_PROXY: ' ' }, contract)).toEqual({ errors: [], warnings: [] });
  });

  it('warns once about an unknown name with a declared prefix, and ignores other names', () => {
    const report = validateEnv({ TALEART_TYPO: '1', PATH: '/bin', HOME: '/root', TALEART_TOKEN: 'x' }, contract);
    expect(report.errors).toEqual([]);
    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]).toContain('TALEART_TYPO');
  });

  it('treats an empty value as unset', () => {
    const empty = { PORT: '', TALEART_SECRET_KEY: '', DATABASE_POOL_MAX: '', TALEART_MCP: '', TRUST_PROXY: '', SDK_BUILDS_KEPT: '', TALE_TEST_ELEMENT_TYPES: '' };
    expect(validateEnv(empty, contract)).toEqual({ errors: [], warnings: [] });
  });

  it('never prints a secret value', () => {
    const secretContract: EnvContract = {
      contractVersion: '9.9.9',
      prefixes: [],
      variables: [{ name: 'SECRET_PORT', type: 'int', scope: ['api'], secret: true, derived: false, description: '' }],
    };
    const report = validateEnv({ SECRET_PORT: 'hunter2-not-a-number' }, secretContract);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toContain('SECRET_PORT');
    expect(report.errors[0]).not.toContain('hunter2');
  });
});

describe('the contract file', () => {
  it('has a version, unique names and a checker for every custom variable', () => {
    expect(contract.contractVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(names.size).toBe(contract.variables.length);
    const custom = contract.variables.filter((v) => v.type === 'custom').map((v) => v.name).sort();
    expect(custom).toEqual([...CUSTOM_VARIABLES].sort());
  });

  it('pins the probe and scrape paths and the operability variables (spine AD-25)', () => {
    expect(contract.contractVersion).toMatch(/^1\.\d+\.\d+$/); // the contract is at major 1; a minor or patch bump must not need a test edit
    expect(contract.endpoints).toMatchObject({
      health: { path: '/api/v1/health' },
      ready: { path: '/api/v1/ready' },
      metrics: { path: '/metrics', enabledBy: 'TALEART_METRICS' },
    });
    for (const endpoint of Object.values(contract.endpoints ?? {})) {
      expect(endpoint.path).toMatch(/^\//);
      expect(endpoint.description).not.toBe('');
      if (endpoint.enabledBy) expect(names.has(endpoint.enabledBy), endpoint.enabledBy).toBe(true);
    }
    const byName = new Map(contract.variables.map((v) => [v.name, v]));
    expect(byName.get('TALEART_METRICS_TOKEN')).toMatchObject({ secret: true, scope: ['api'], composePass: true });
    expect(byName.get('TALEART_METRICS')).toMatchObject({ type: 'enum', values: ['on', 'off'], composePass: true });
    expect(byName.get('DATABASE_SSL_CA')).toMatchObject({ scope: ['api'], composePass: true });
    expect(byName.get('TALEART_MIGRATE')).toMatchObject({ type: 'enum', values: ['auto', 'only', 'off'], composePass: true });
    expect(byName.get('TALEART_JOBS')).toMatchObject({ type: 'enum', values: ['on', 'off'], composePass: true });
    expect(byName.get('TALEART_SWEEP')).toMatchObject({ type: 'enum', values: ['dry-run', 'on', 'off'], composePass: true });
    expect(byName.get('TALEART_SWEEP_INTERVAL_HOURS')).toMatchObject({ type: 'int', min: 1, composePass: true });
    expect(validateEnv({ TALEART_MIGRATE: 'sometimes' }, contract).errors[0]).toContain('TALEART_MIGRATE');
    expect(validateEnv({ TALEART_MIGRATE: 'only', TALEART_JOBS: 'off', TALEART_SWEEP: 'dry-run', TALEART_SWEEP_INTERVAL_HOURS: '12' }, contract)).toEqual({ errors: [], warnings: [] });
    expect(byName.get('DATABASE_POOL_MAX')?.description).toContain('max_connections');
    expect(validateEnv({ TALEART_METRICS: 'maybe' }, contract).errors[0]).toContain('TALEART_METRICS');
    expect(validateEnv({ TALEART_METRICS: 'on', TALEART_METRICS_TOKEN: 'secret-value' }, contract)).toEqual({ errors: [], warnings: [] });
  });

  it('lists the client-only variables with scope client, so they are known and silent', () => {
    const client = contract.variables.filter((v) => v.scope.includes('client')).map((v) => v.name);
    expect(client.sort()).toEqual(['TALEART_API_URL', 'TALEART_CONFIG_DIR', 'TALEART_NO_INPUT', 'TALEART_PROJECT', 'TALEART_TOKEN']);
  });
});

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|mjs)$/.test(entry) && !/\.(spec|test)\.(ts|mjs)$/.test(entry)) out.push(path);
  }
  return out;
}

describe('the code reads exactly the contract', () => {
  const files = [
    ...sourceFiles(join(ROOT, 'apps/api/src')),
    ...sourceFiles(join(ROOT, 'libs/server')),
    ...sourceFiles(join(ROOT, 'apps/dashboard/src')),
    ...sourceFiles(join(ROOT, 'apps/api/scripts')),
    ...sourceFiles(join(ROOT, 'apps/bench/src')),
  ];
  const NAME = '([A-Za-z_][A-Za-z0-9_]*)';
  const patterns = [
    new RegExp(`\\benv\\[\\s*['"\`]${NAME}['"\`]\\s*\\]`, 'g'),
    new RegExp(`\\bprocess\\.env\\.${NAME}`, 'g'),
    /\benv\.([A-Z][A-Z0-9_]*)\b/g,
    /_ENV\s*=\s*'([A-Z][A-Z0-9_]*)'/g,
    /\bread\('([A-Z][A-Z0-9_]*)'/g,
    /\bpositive\('([A-Z][A-Z0-9_]*)'/g,
  ];
  const DESTRUCTURED = /\{([^}]*)\}\s*=\s*(?:process\.)?env\b/g;
  const destructured = (text: string): string[] =>
    [...text.matchAll(DESTRUCTURED)].flatMap((m) => m[1].split(',').map((part) => /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part)?.[1] ?? ''));
  const found = new Map<string, string>();
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const rel = file.replace(ROOT + '/', '');
    for (const pattern of patterns) for (const m of text.matchAll(pattern)) if (!found.has(m[1])) found.set(m[1], rel);
    for (const name of destructured(text)) if (name && !found.has(name)) found.set(name, rel);
  }

  it('finds the variables it should, in every shape the code reads them', () => {
    for (const name of ['DATABASE_URL', 'TALEART_SECRET_KEY', 'DELIVERY_RATE_LIMIT_BURST', 'pm_id']) expect(found.has(name), name).toBe(true);
  });

  it('sees env["X"], env[`X`], env.X and destructuring', () => {
    const sample = 'env["A_B"]; env[`C_D`]; env.E_F; const { G_H, I_J: x, K_L = 1 } = process.env;';
    const hits = new Set<string>(destructured(sample));
    for (const pattern of patterns) for (const m of sample.matchAll(pattern)) hits.add(m[1]);
    expect([...hits].sort()).toEqual(['A_B', 'C_D', 'E_F', 'G_H', 'I_J', 'K_L']);
  });

  it('has a contract entry for every name the source reads', () => {
    const missing = [...found].filter(([name]) => !names.has(name)).map(([name, file]) => `${name} (read in ${file})`);
    expect(missing, `Add these to deploy/contract/env-contract.json: ${missing.join(', ')}`).toEqual([]);
  });

  it('has no api or dashboard entry the source no longer reads', () => {
    const stale = contract.variables.filter((v) => v.scope.some((s) => s === 'api' || s === 'dashboard') && !found.has(v.name)).map((v) => v.name);
    expect(stale, `Remove or rescope these in deploy/contract/env-contract.json: ${stale.join(', ')}`).toEqual([]);
  });

  it('has no BENCH_ entry the bench no longer reads', () => {
    const stale = contract.variables.filter((v) => v.name.startsWith('BENCH_') && !found.has(v.name)).map((v) => v.name);
    expect(stale, `Remove these from deploy/contract/env-contract.json: ${stale.join(', ')}`).toEqual([]);
  });
});

describe('Compose and the contract', () => {
  type Service = { environment?: Record<string, unknown> };
  const files = ['docker-compose.yml', 'deploy/docker-compose.external-proxy.yml'];
  const compose = parse(read('docker-compose.yml')) as { services: Record<string, Service> };

  it('passes exactly the pass-through api variables to the api service', () => {
    const passed = Object.keys(compose.services['api'].environment ?? {}).sort();
    // composePass false: set by the image or its entrypoint, so a host shell must not reach it.
    const wanted = contract.variables
      .filter((v) => (v.scope.includes('api') && v.composePass !== false) || v.composePass === true)
      .map((v) => v.name)
      .sort();
    expect(passed).toEqual(wanted);
  });

  it('knows every other variable the compose files name', () => {
    for (const service of ['dashboard', 'proxy']) {
      for (const name of Object.keys(compose.services[service].environment ?? {})) expect(names.has(name), `${service}: ${name}`).toBe(true);
    }
    for (const file of files) {
      for (const m of read(file).matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)) expect(names.has(m[1]), `${file}: ${m[1]}`).toBe(true);
    }
  });

  it('keeps the contract compose default as the empty-safe default', () => {
    const text = read('docker-compose.yml');
    for (const v of contract.variables) {
      if (v.defaults?.compose === undefined || !v.scope.includes('api') || v.composePass === false) continue;
      expect(text, `${v.name} compose default`).toContain('${' + v.name + ':-' + v.defaults.compose + '}');
    }
  });
});

describe('the example files', () => {
  it('.env.example is what the generator writes', () => {
    expect(read('.env.example')).toBe(envExample(contract));
  });

  it('.env.docker.example uses contract names and valid values, and validates clean', () => {
    const env = dotenv(read('.env.docker.example'));
    const unknown = Object.keys(env).filter((n) => !names.has(n));
    expect(unknown, 'in .env.docker.example, not in the contract').toEqual([]);
    expect(validateEnv(env, contract)).toEqual({ errors: [], warnings: [] });
  });
});
