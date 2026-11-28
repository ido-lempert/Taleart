// Runs once before the specs: finds the PostgreSQL server and the S3-compatible store the suite needs, and removes
// what it started afterwards. When either is missing the suite is skipped with the reason, locally; in CI (CI=true)
// that is a failure, so a green check always means the suite ran.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import pg from 'pg';
import { adminUrl, API_MAIN, ROOT } from './harness.mjs';

const DEFAULT_DATABASE_URL = 'postgres://taleart:taleart@localhost:5432/taleart_test';
const START_SCRIPT = join(ROOT, 'libs/server/storage/test-backend/start.sh');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function postgresProblem(url) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const { rows } = await client.query('SELECT rolcreatedb OR rolsuper AS ok FROM pg_roles WHERE rolname = current_user');
    return rows[0]?.ok ? null : 'the PostgreSQL role of TEST_DATABASE_URL may not create databases';
  } catch (err) {
    return `PostgreSQL does not answer at TEST_DATABASE_URL (${err.message})`;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Parses the `export NAME=value` lines start.sh prints (its Garage log lines go to stderr). */
function parseExports(text) {
  const values = {};
  for (const line of text.split('\n')) {
    const match = /^export ([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) values[match[1]] = match[2];
  }
  return values;
}

export default async function setup({ provide }) {
  // The bundle is a build step the target runs first, never a reason to skip.
  if (!existsSync(API_MAIN)) throw new Error(`${API_MAIN} is missing: build the API first (nx run api:build)`);
  const problems = [];
  const databaseUrl = process.env.TEST_DATABASE_URL || DEFAULT_DATABASE_URL;
  const databaseProblem = await postgresProblem(adminUrl(databaseUrl));
  if (databaseProblem) problems.push(databaseProblem);

  let container = null;
  const removeContainer = () => {
    if (container) spawnSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
    container = null;
  };
  let s3 = null;
  if (process.env.S3_TEST_ENDPOINT) {
    s3 = {
      endpoint: process.env.S3_TEST_ENDPOINT,
      bucket: process.env.S3_TEST_BUCKET || 'taleart-test',
      region: process.env.S3_TEST_REGION || 'garage',
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    };
    if (!s3.accessKeyId || !s3.secretAccessKey) problems.push('S3_TEST_ENDPOINT is set but AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY are not');
  } else if (problems.length > 0) {
    // No point starting a store for a suite that cannot run.
  } else if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) {
    problems.push('S3_TEST_ENDPOINT is not set and Docker is not available to start the pinned S3-compatible store (libs/server/storage/test-backend/start.sh)');
  } else {
    container = `taleart-scale-garage-${process.pid}`;
    try {
      const out = execFileSync('bash', [START_SCRIPT], {
        env: { ...process.env, S3_TEST_CONTAINER: container, S3_TEST_PORT: String(await freePort()) },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 180_000,
      });
      const vars = parseExports(out);
      s3 = {
        endpoint: vars.S3_TEST_ENDPOINT,
        bucket: vars.S3_TEST_BUCKET,
        region: vars.S3_TEST_REGION,
        accessKeyId: vars.AWS_ACCESS_KEY_ID,
        secretAccessKey: vars.AWS_SECRET_ACCESS_KEY,
      };
    } catch (err) {
      problems.push(`the S3-compatible store did not start: ${err.message} ${String(err.stderr ?? '').slice(-400)}`);
      removeContainer();
    }
  }

  const reason = problems.length === 0 ? null : `scale-suite cannot run: ${problems.join('; ')}.`;
  if (reason && process.env.CI === 'true') {
    removeContainer();
    throw new Error(`${reason} CI must run this suite, so this is a failure, not a skip.`);
  }
  if (reason) console.warn(`\n${reason} The suite is skipped.\n`);
  provide('scale', { skip: reason, databaseUrl, s3 });

  return removeContainer;
}
