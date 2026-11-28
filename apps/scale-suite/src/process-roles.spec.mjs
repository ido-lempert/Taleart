import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { tearDown, bucketOf, call, cleanUp, connect, createDatabase, runToEnd, startInstance, until, workFolder } from './harness.mjs';

// Checks 1 and 2 (spine AD-20, AD-25): the migrate task writes the schema version and ends; a web task started with
// TALEART_MIGRATE=off on a database nobody migrated is alive but not ready, and opens by itself once a migrate task ran.
const scale = inject('scale');
const suite = scale.skip ? describe.skip : describe;

suite(scale.skip ?? 'process roles', () => {
  const prefix = `scale-roles-${Date.now()}`;
  const started = [];
  let db;
  let bucket;
  let work;

  beforeAll(async () => {
    db = await createDatabase(scale);
    bucket = bucketOf(scale, prefix);
    work = workFolder('roles');
  });
  afterAll(() => tearDown(() => cleanUp(started), () => bucket?.clear(), () => db?.drop(), () => work?.remove()));

  const options = (overrides) => ({ db, scale, prefix, overrides: { SDK_BUILDS_DIR: work.path('sdk-builds'), ...overrides } });

  it('a web task with TALEART_MIGRATE=off on an empty database is alive but not ready, and serves 503 elsewhere (check 2)', async () => {
    const waiting = await startInstance('empty-off', options({ TALEART_MIGRATE: 'off', TALEART_JOBS: 'off' }));
    started.push(waiting);

    const health = await call(waiting.base, 'GET', '/api/v1/health');
    expect(health.status, 'liveness must stay 200 while the schema is missing').toBe(200);

    const ready = await call(waiting.base, 'GET', '/api/v1/ready');
    expect(ready.status, 'readiness must be 503 on an unmigrated database').toBe(503);
    expect(ready.json?.checks?.schema, `readiness must name the failed schema check, got ${ready.text}`).toBe('failed');
    expect(ready.json?.checks?.storage, 'the bucket is reachable, only the schema is missing').toBe('ok');

    for (const path of ['/api/v1/projects', '/api/v1/auth/state', '/delivery/v1/zone', '/media/covers/none.jpg', '/sdk/v1/taleart.js']) {
      const answer = await call(waiting.base, 'GET', path);
      expect(answer.status, `GET ${path} must answer 503 while the schema is missing, got ${answer.status} ${answer.text.slice(0, 120)}`).toBe(503);
    }
  });

  it('migrate-only exits 0 and writes the schema version (check 1)', async () => {
    const migrate = await runToEnd('migrate-only', options({ TALEART_MIGRATE: 'only', TALEART_JOBS: 'off' }));
    expect(migrate.code, `TALEART_MIGRATE=only must exit 0, got ${migrate.code}:\n${migrate.instance.tail(15)}`).toBe(0);
    const logged = /Migrations done, schema version (\d+) \(TALEART_MIGRATE=only\): exiting/.exec(migrate.output);
    expect(logged, `the migrate task must say which schema version it wrote:\n${migrate.instance.tail(15)}`).not.toBeNull();
    expect(migrate.output, 'a migrate-only task must not listen').not.toMatch(/Listening at/);

    const client = await connect(db);
    try {
      const { rows } = await client.query('SELECT version FROM taleart_schema_version');
      expect(rows.length, 'taleart_schema_version must hold exactly one row').toBe(1);
      expect(Number(rows[0].version), 'the stored version must be the one the task logged').toBe(Number(logged[1]));
    } finally {
      await client.end();
    }
  });

  it('the waiting task opens by itself once the migrate task has run (check 2, second half)', async () => {
    const waiting = started[0];
    expect(waiting, 'the first test starts the waiting task').toBeTruthy();
    await until('the waiting task to turn ready after the migrate run', async () => (await call(waiting.base, 'GET', '/api/v1/ready')).status === 200, { ms: 60_000 });
    const state = await call(waiting.base, 'GET', '/api/v1/auth/state');
    expect(state.status, 'once ready, the routes answer for real').toBe(200);
  });
});
