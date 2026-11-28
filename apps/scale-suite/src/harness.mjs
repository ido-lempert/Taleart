// What the specs share: the built API as real child processes, a throwaway database each spec owns, the S3-compatible
// bucket, and a few HTTP helpers. Nothing here starts the API inside the test process (that is what app.spec.ts does);
// every instance is `node dist/apps/api/main.js` with only the variables the spec gives it.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DeleteObjectsCommand, HeadObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import pg from 'pg';

export const ROOT = resolve(import.meta.dirname, '../../..');
export const API_MAIN = join(ROOT, 'dist/apps/api/main.js');
export const SDK_BUNDLE = join(ROOT, 'dist/apps/api/web-sdk/index.js');

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Polls `probe` until it returns something other than undefined/null/false, or fails with `what` after `ms`. */
export async function until(what, probe, { ms = 30_000, every = 250 } = {}) {
  const deadline = Date.now() + ms;
  let last;
  for (;;) {
    try {
      last = await probe();
      if (last !== undefined && last !== null && last !== false) return last;
    } catch (err) {
      last = err;
    }
    if (Date.now() >= deadline) throw new Error(`Timed out after ${ms} ms waiting for ${what}${last instanceof Error ? ` (last error: ${last.message})` : ''}`);
    await sleep(every);
  }
}

export function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

/** The same server's maintenance database, where databases are made and dropped. */
export function adminUrl(url) {
  const parsed = new URL(url);
  parsed.pathname = '/postgres';
  return parsed.toString();
}

/** A database this spec owns, `taleart_scale_<random>`; dropped by `drop()`. Never any other name. */
export async function createDatabase(scale) {
  const name = `taleart_scale_${randomBytes(5).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl(scale.databaseUrl) });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  const url = new URL(scale.databaseUrl);
  url.pathname = `/${name}`;
  return {
    name,
    url: url.toString(),
    async drop() {
      if (!/^taleart_scale_[0-9a-f]{10}$/.test(name)) throw new Error(`refusing to drop ${name}`);
      const client = new pg.Client({ connectionString: adminUrl(scale.databaseUrl) });
      await client.connect();
      try {
        await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await client.end();
      }
    },
  };
}

/** A connection to the spec's database for direct checks; the caller ends it. */
export async function connect(db) {
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  return client;
}

/** The S3 client of the suite's bucket, with helpers for the spec's own key prefix. */
export function bucketOf(scale, prefix) {
  const { endpoint, bucket, region, accessKeyId, secretAccessKey } = scale.s3;
  const client = new S3Client({ endpoint, region, forcePathStyle: true, credentials: { accessKeyId, secretAccessKey }, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
  const keyOf = (key) => `${prefix}/${key}`;
  return {
    client,
    /** True when the object is in the bucket (asked with the suite's own credentials). */
    async has(key) {
      try {
        await client.send(new HeadObjectCommand({ Bucket: bucket, Key: keyOf(key) }));
        return true;
      } catch (err) {
        if (err?.$metadata?.httpStatusCode === 404) return false;
        throw err;
      }
    },
    /** What anyone without credentials gets for the object: the bucket's own answer, never the API's. */
    async unsignedStatus(key) {
      return (await fetch(`${endpoint}/${bucket}/${keyOf(key)}`)).status;
    },
    async clear() {
      try {
        for (;;) {
          const listed = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `${prefix}/` }));
          const objects = (listed.Contents ?? []).map((object) => ({ Key: object.Key }));
          if (objects.length === 0) break;
          await client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects } }));
        }
      } finally {
        client.destroy();
      }
    },
  };
}

/** A scratch folder for one spec; removed by `remove()`. */
export function workFolder(label) {
  const dir = mkdtempSync(join(tmpdir(), `taleart-scale-${label}-`));
  return { dir, path: (...parts) => join(dir, ...parts), remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A copy of the built Web SDK bundle with a comment of its own at the end, so its content hash differs from every other's. */
export function sdkVariant(folder, name) {
  const dir = folder.path(`sdk-${name}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'taleart.js');
  writeFileSync(file, `${readFileSync(SDK_BUNDLE, 'utf8')}\n/* scale-suite ${name} ${randomBytes(6).toString('hex')} */\n`);
  return file;
}

/**
 * The environment of one API process: the system's own variables, then what the contract names for a scale
 * deployment, then `overrides` (a value of undefined removes a variable). Never the caller's own TaleArt settings.
 */
export function apiEnv({ db, scale, prefix, port, overrides = {} }) {
  const env = {
    ...Object.fromEntries(['PATH', 'HOME', 'TMPDIR'].filter((name) => process.env[name]).map((name) => [name, process.env[name]])),
    NODE_ENV: 'production',
    DATABASE_URL: db.url,
    DATABASE_POOL_MAX: '6',
    PORT: String(port),
    PUBLIC_API_URL: `http://127.0.0.1:${port}`,
    MEDIA_STORAGE: 's3',
    S3_BUCKET: scale.s3.bucket,
    S3_REGION: scale.s3.region,
    S3_ENDPOINT: scale.s3.endpoint,
    S3_PREFIX: prefix,
    AWS_ACCESS_KEY_ID: scale.s3.accessKeyId,
    AWS_SECRET_ACCESS_KEY: scale.s3.secretAccessKey,
    LIMITER_STORE: 'postgres',
    TALEART_INSTANCES: '2',
    TALEART_SETUP_PASSWORD: 'true',
    // The limit per visitor is not under test; a few requests from one machine must never meet it.
    DELIVERY_RATE_LIMIT_BURST: '0',
  };
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return env;
}

/**
 * Starts one API process. `exited` resolves with `{ code, signal, ms }` when it ends; `stop(signal)` signals it and
 * waits for that. `lines` holds every output line (stdout and stderr), `waitForLine(test, ms)` waits for one.
 */
export function spawnApi(label, env) {
  // A scratch working folder, so no relative default of the API (.data/...) can land in the repository.
  const cwd = mkdtempSync(join(tmpdir(), 'taleart-scale-cwd-'));
  const child = spawn(process.execPath, [API_MAIN], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.once('exit', () => rmSync(cwd, { recursive: true, force: true }));
  const lines = [];
  const waiters = [];
  const onLine = (line) => {
    lines.push(line);
    for (const waiter of [...waiters]) if (waiter.test(line)) waiter.done(line);
  };
  for (const stream of [child.stdout, child.stderr]) {
    let buffer = '';
    stream.on('data', (chunk) => {
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf('\n')) >= 0) {
        onLine(buffer.slice(0, at));
        buffer = buffer.slice(at + 1);
      }
    });
  }
  const startedAt = Date.now();
  let endedAt = null;
  const exited = new Promise((done) => {
    child.once('exit', (code, signal) => {
      endedAt = Date.now();
      done({ code, signal });
    });
  });
  const instance = {
    label,
    child,
    lines,
    port: Number(env.PORT),
    base: `http://127.0.0.1:${env.PORT}`,
    exited,
    get hasExited() {
      return endedAt !== null;
    },
    /** The last lines, for a failure message. */
    tail: (count = 12) => lines.slice(-count).join('\n'),
    text: () => lines.join('\n'),
    waitForLine(test, ms = 30_000) {
      const found = lines.find((line) => test(line));
      if (found) return Promise.resolve(found);
      return new Promise((resolveLine, reject) => {
        const waiter = { test, done: (line) => (clear(), resolveLine(line)) };
        const timer = setTimeout(() => (clear(), reject(new Error(`${label}: no matching log line within ${ms} ms. Last lines:\n${instance.tail()}`))), ms);
        const clear = () => {
          clearTimeout(timer);
          waiters.splice(waiters.indexOf(waiter), 1);
        };
        waiters.push(waiter);
      });
    },
    /** Signals the process and resolves with how it ended and how long that took. */
    async stop(signal = 'SIGTERM') {
      const sentAt = Date.now();
      if (endedAt === null) child.kill(signal);
      const result = await exited;
      return { ...result, ms: (endedAt ?? Date.now()) - sentAt, uptimeMs: (endedAt ?? Date.now()) - startedAt };
    },
  };
  return instance;
}

/** Starts a web instance and waits until it answers /api/v1/health, or fails with its log if it ends first. */
export async function startInstance(label, options) {
  const port = await freePort();
  const instance = spawnApi(label, apiEnv({ ...options, port }));
  const early = instance.exited.then((end) => {
    throw new Error(`${label} ended (code ${end.code}, signal ${end.signal}) before it answered:\n${instance.tail(20)}`);
  });
  early.catch(() => undefined);
  try {
    await Promise.race([
      until(`${label} to answer /api/v1/health`, async () => (await fetch(`${instance.base}/api/v1/health`)).status === 200, { ms: 60_000 }),
      early,
    ]);
  } catch (err) {
    // Never leave a process behind that no spec has a handle on.
    instance.child.kill('SIGKILL');
    throw new Error(`${err.message}\nLast lines of ${label}:\n${instance.tail(15)}`);
  }
  return instance;
}

/** Runs a process that ends on its own (a TALEART_MIGRATE=only task, or one that refuses to start) and returns how it ended. */
export async function runToEnd(label, options, ms = 90_000) {
  const port = await freePort();
  const instance = spawnApi(label, apiEnv({ ...options, port }));
  const timer = setTimeout(() => instance.child.kill('SIGKILL'), ms);
  const end = await instance.exited;
  clearTimeout(timer);
  return { ...end, instance, output: instance.text() };
}

/** JSON over fetch against one instance, with an optional session cookie or bearer token. */
export async function call(base, method, path, { json, body, headers = {}, cookie, token } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    redirect: 'manual',
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(json !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: json !== undefined ? JSON.stringify(json) : body,
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON: `text` is what there is.
  }
  return { status: response.status, headers: response.headers, json: parsed, text };
}

/** A strong password the policy accepts. */
export const newPassword = () => `Sc-${randomBytes(18).toString('base64url')}`;

/** Sets up the first admin with a password through `base`; returns the session cookie and the credentials. */
export async function setupAdmin(base) {
  const username = `admin${randomBytes(3).toString('hex')}`;
  const password = newPassword();
  const response = await call(base, 'POST', '/api/v1/auth/setup/password', {
    json: { name: 'Scale Suite', email: `${username}@example.com`, username, password },
  });
  if (response.status !== 201) throw new Error(`Setup answered ${response.status}: ${response.text.slice(0, 300)}`);
  const cookie = response.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  return { username, password, cookie };
}

/** One failed password sign-in against `base`; resolves with the status and the Retry-After header. */
export async function failedSignIn(base, username) {
  const response = await call(base, 'POST', '/api/v1/auth/password/sign-in', { json: { username, password: newPassword() } });
  return { status: response.status, retryAfter: response.headers.get('retry-after') };
}

/** The spec's teardown: each step runs even when an earlier one throws, and the first error is rethrown. */
export async function tearDown(...steps) {
  let first;
  for (const step of steps) {
    try {
      await step();
    } catch (err) {
      first ??= err;
    }
  }
  if (first) throw first;
}

/** Ends every process, whatever state the spec is in. */
export async function cleanUp(instances) {
  await Promise.all(
    instances
      .filter((instance) => instance && !instance.hasExited)
      .map(async (instance) => {
        instance.child.kill('SIGTERM');
        const forced = setTimeout(() => instance.child.kill('SIGKILL'), 25_000);
        await instance.exited;
        clearTimeout(forced);
      }),
  );
}
