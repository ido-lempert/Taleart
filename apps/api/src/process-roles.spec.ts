import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PasskeyVerifier } from '@taleart/server-access';
import type { MediaStorage } from '@taleart/server-storage';
import { setTaleMediaDocumentsEnabled, taleMediaDocumentsEnabled } from '@taleart/server-tales';
import { Client, type Pool } from 'pg';
import { parse as parseConnectionString } from 'pg-connection-string';
import { createApp } from './app';
import { createPool, migrate, migrations, readSchemaVersion, SCHEMA_VERSION, writeSchemaVersion } from './db';
import { backgroundJobs, runJob, runLocked, scheduleJobs, type Job } from './jobs';
import {
  applyRuntimeFlags,
  createSchemaWatch,
  processRolesFromEnv,
  runMigrateRole,
  schemaIsCurrent,
  schemaWatchFor,
  type ProcessRoles,
} from './process-roles';

describe('process roles from the environment (spine AD-20)', () => {
  it('with nothing set behaves as before: migrate, jobs on, sweepers only log (R28)', () => {
    expect(processRolesFromEnv({})).toEqual({ migrate: 'auto', jobs: true, sweep: 'dry-run', sweepIntervalHours: 24, eventPartitioning: 'off' });
    expect(processRolesFromEnv({ TALEART_MIGRATE: '', TALEART_JOBS: ' ', TALEART_SWEEP: '', TALEART_SWEEP_INTERVAL_HOURS: '', EVENT_PARTITIONING: '' })).toEqual(
      processRolesFromEnv({}),
    );
  });

  it.each([
    [{ TALEART_MIGRATE: 'only' }, { migrate: 'only' }],
    [{ TALEART_MIGRATE: 'off', TALEART_JOBS: 'off' }, { migrate: 'off', jobs: false }],
    [{ TALEART_MIGRATE: 'AUTO', TALEART_JOBS: 'ON' }, { migrate: 'auto', jobs: true }],
    [{ TALEART_SWEEP: 'on', TALEART_SWEEP_INTERVAL_HOURS: '6' }, { sweep: 'on', sweepIntervalHours: 6 }],
    [{ TALEART_SWEEP: 'off' }, { sweep: 'off' }],
    [{ EVENT_PARTITIONING: 'on' }, { eventPartitioning: 'on' }],
    [{ EVENT_PARTITIONING: ' OFF ' }, { eventPartitioning: 'off' }],
  ])('reads %j', (env, expected) => {
    expect(processRolesFromEnv(env)).toMatchObject(expected);
  });

  it.each([
    [{ TALEART_MIGRATE: 'sometimes' }, 'TALEART_MIGRATE'],
    [{ TALEART_JOBS: 'maybe' }, 'TALEART_JOBS'],
    [{ TALEART_SWEEP: 'yes' }, 'TALEART_SWEEP'],
    [{ EVENT_PARTITIONING: 'maybe' }, 'EVENT_PARTITIONING'],
    [{ TALEART_SWEEP_INTERVAL_HOURS: '0' }, 'TALEART_SWEEP_INTERVAL_HOURS'],
    [{ TALEART_SWEEP_INTERVAL_HOURS: '1.5' }, 'TALEART_SWEEP_INTERVAL_HOURS'],
  ])('throws for %j, naming the variable', (env, name) => {
    expect(() => processRolesFromEnv(env)).toThrow(name);
  });
});

describe('runtime flags are applied in every role, apart from migrate', () => {
  afterEach(() => setTaleMediaDocumentsEnabled(true));

  it.each(['auto', 'only', 'off'])('TALE_MEDIA_MIGRATION=off holds with TALEART_MIGRATE=%s before anything migrates', (migrateRole) => {
    const env = { TALEART_MIGRATE: migrateRole, TALE_MEDIA_MIGRATION: 'off' };
    expect(processRolesFromEnv(env).migrate).toBe(migrateRole);
    setTaleMediaDocumentsEnabled(true);
    applyRuntimeFlags(env);
    expect(taleMediaDocumentsEnabled()).toBe(false);
    applyRuntimeFlags({ TALEART_MIGRATE: migrateRole });
    expect(taleMediaDocumentsEnabled()).toBe(true);
  });

  it('migrate() itself no longer touches the flag', async () => {
    setTaleMediaDocumentsEnabled(false);
    const calls: string[] = [];
    const pool = { connect: async () => Promise.reject(new Error('no database')) } as unknown as Pool;
    await expect(migrate(pool)).rejects.toThrow('no database');
    expect(taleMediaDocumentsEnabled()).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe('schema version comparison', () => {
  it('accepts equal and newer, refuses older and none', () => {
    expect(schemaIsCurrent(SCHEMA_VERSION)).toBe(true);
    expect(schemaIsCurrent(SCHEMA_VERSION + 1)).toBe(true);
    expect(schemaIsCurrent(SCHEMA_VERSION - 1)).toBe(false);
    expect(schemaIsCurrent(null)).toBe(false);
  });

  it('a watch reports current after a good read and names what a bad read holds', async () => {
    let row: number | null = null;
    const watch = createSchemaWatch(async () => row, 3);
    expect(watch.isCurrent()).toBe(false);
    await expect(watch.check()).rejects.toThrow('no schema version row');
    row = 2;
    await expect(watch.check()).rejects.toThrow('version 2; this release needs 3');
    expect(watch.isCurrent()).toBe(false);
    row = 3;
    await watch.check();
    expect(watch.isCurrent()).toBe(true);
    row = 4;
    await watch.check();
    expect(watch.isCurrent()).toBe(true);
  });

  it('untilCurrent waits for a migrate task to finish, and stops on abort', async () => {
    let row: number | null = 1;
    const warnings: string[] = [];
    const watch = createSchemaWatch(async () => row, 2, (_level, message) => warnings.push(message));
    const waiting = watch.untilCurrent(new AbortController().signal, 5);
    setTimeout(() => (row = 2), 30);
    await expect(waiting).resolves.toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Not ready');

    const stopped = new AbortController();
    const never = createSchemaWatch(async () => null, 2).untilCurrent(stopped.signal, 5);
    stopped.abort();
    await expect(never).resolves.toBe(false);
  });
});

describe('the migrate role', () => {
  const fakePool = () => {
    const pool = { ended: false, end: async () => void (pool.ended = true) };
    return pool;
  };

  it('auto migrates and carries on', async () => {
    const pool = fakePool();
    const migrateFn = vi.fn(async () => undefined);
    await expect(runMigrateRole(pool as never, { migrate: 'auto' }, undefined, migrateFn)).resolves.toBe('continue');
    expect(migrateFn).toHaveBeenCalledTimes(1);
    expect(pool.ended).toBe(false);
  });

  it('only migrates, closes the pool and is done (the process then exits 0)', async () => {
    const pool = fakePool();
    const migrateFn = vi.fn(async () => undefined);
    await expect(runMigrateRole(pool as never, { migrate: 'only' }, undefined, migrateFn)).resolves.toBe('done');
    expect(migrateFn).toHaveBeenCalledTimes(1);
    expect(pool.ended).toBe(true);
  });

  it('off never migrates', async () => {
    const pool = fakePool();
    const migrateFn = vi.fn(async () => undefined);
    await expect(runMigrateRole(pool as never, { migrate: 'off' }, undefined, migrateFn)).resolves.toBe('continue');
    expect(migrateFn).not.toHaveBeenCalled();
  });

  it('a failing migration rejects, so the process exits non-zero', async () => {
    const pool = fakePool();
    const migrateFn = vi.fn(async () => Promise.reject(new Error('step failed')));
    await expect(runMigrateRole(pool as never, { migrate: 'only' }, undefined, migrateFn)).rejects.toThrow('step failed');
    expect(pool.ended).toBe(false);
  });
});

describe('the schema version is raised with the migration steps', () => {
  it('pins the step list: change a step, then raise SCHEMA_VERSION and this list together', () => {
    expect(migrations.map((m) => m.module)).toEqual([
      'access',
      'zones',
      'access (zone keys)',
      'access (limiter counters)',
      'tales',
      'zones (stages and frames into zones)',
      'targeting',
      'interactive',
      'analytics',
      'retire import tables',
    ]);
    expect(SCHEMA_VERSION).toBe(2);
  });
});

// Needs PostgreSQL: its own database next to TEST_DATABASE_URL's, dropped and created again on each run.
const baseDatabaseUrl = process.env['TEST_DATABASE_URL'] ?? 'postgres://taleart:taleart@localhost:5432/taleart_test';
const baseDatabase = parseConnectionString(baseDatabaseUrl).database;
if (!baseDatabase?.endsWith('_test')) throw new Error('TEST_DATABASE_URL must point at a database whose name ends in _test');
const databaseName = baseDatabase.replace(/_test$/, '_process_roles_test');
const testDatabaseUrl = (() => {
  const url = new URL(baseDatabaseUrl);
  url.pathname = `/${databaseName}`;
  return url.toString();
})();
const maintenanceUrl = baseDatabaseUrl.replace(/\/[^/?]+(\?|$)/, '/postgres$1');

async function withMaintenance(sql: string): Promise<void> {
  const client = new Client({ connectionString: maintenanceUrl });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

const quiet = () => undefined;

describe('with a database', () => {
  let pool: Pool;
  let second: Pool;

  beforeAll(async () => {
    await withMaintenance(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await withMaintenance(`CREATE DATABASE "${databaseName}"`);
    pool = createPool(testDatabaseUrl, 8);
    second = createPool(testDatabaseUrl, 8);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await second?.end();
    await withMaintenance(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  }, 60_000);

  it('has no schema version before any migrate run, and a web task would report not current', async () => {
    expect(await readSchemaVersion(pool)).toBeNull();
    const watch = schemaWatchFor(pool);
    await expect(watch.check()).rejects.toThrow('no schema version row');
  });

  it('the migrate role writes the version, and a second run leaves it', async () => {
    await expect(runMigrateRole(second, { migrate: 'only' }, quiet)).resolves.toBe('done');
    // the pool of the only role is closed; a new one stands in for the next task
    second = createPool(testDatabaseUrl, 8);
    expect(await readSchemaVersion(pool)).toBe(SCHEMA_VERSION);
    await migrate(pool);
    expect(await readSchemaVersion(pool)).toBe(SCHEMA_VERSION);
  }, 120_000);

  it('never lowers a newer row: an older release migrating leaves it', async () => {
    await writeSchemaVersion(pool, SCHEMA_VERSION + 5);
    await writeSchemaVersion(pool, SCHEMA_VERSION);
    expect(await readSchemaVersion(pool)).toBe(SCHEMA_VERSION + 5);
    await schemaWatchFor(pool).check();
    await pool.query('UPDATE taleart_schema_version SET version = $1', [SCHEMA_VERSION]);
  });

  describe('a web task (TALEART_MIGRATE=off)', () => {
    let server: Server;
    let base = '';
    const storage = { stat: async () => null } as unknown as MediaStorage;
    const watch = () => schemaWatchFor(pool);
    let schema: ReturnType<typeof watch>;

    beforeAll(async () => {
      schema = watch();
      const app = createApp(
        pool,
        { has: () => false } as never,
        storage,
        { verifier: {} as PasskeyVerifier },
        {},
        {},
        {},
        { warn: () => undefined },
        {},
        { enabled: false },
        { schema },
      );
      server = createServer(app);
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(async () => {
      await new Promise((done) => server.close(done));
    });

    it('serves when the row equals what it needs, or is newer', async () => {
      await schema.check();
      expect((await fetch(`${base}/api/v1/ready`)).status).toBe(200);
      expect((await fetch(`${base}/api/v1/projects`)).status).not.toBe(503);
      await pool.query('UPDATE taleart_schema_version SET version = $1', [SCHEMA_VERSION + 1]);
      await schema.check();
      expect((await fetch(`${base}/api/v1/ready`)).status).toBe(200);
      await pool.query('UPDATE taleart_schema_version SET version = $1', [SCHEMA_VERSION]);
    });

    it('listens but answers 503 naming schema when the row is older, then recovers when it is current', async () => {
      await pool.query('UPDATE taleart_schema_version SET version = $1', [SCHEMA_VERSION - 1]);
      await schema.check().catch(() => undefined);
      const ready = await fetch(`${base}/api/v1/ready`);
      expect(ready.status).toBe(503);
      expect(await ready.json()).toEqual({ status: 'unavailable', checks: { database: 'ok', storage: 'ok', schema: 'failed' } });
      expect((await fetch(`${base}/api/v1/health`)).status).toBe(200);
      for (const path of ['/api/v1/projects', '/delivery/v1/zone', '/api/v1/auth/me']) {
        const response = await fetch(`${base}${path}`);
        expect(response.status, path).toBe(503);
        expect(response.headers.get('retry-after')).toBe('10');
      }
      await pool.query('UPDATE taleart_schema_version SET version = $1', [SCHEMA_VERSION]);
      await schema.check();
      expect((await fetch(`${base}/api/v1/ready`)).status).toBe(200);
      expect((await fetch(`${base}/api/v1/projects`)).status).not.toBe(503);
    });

    it('answers 503 for a database with no row at all', async () => {
      await pool.query('DELETE FROM taleart_schema_version');
      await schema.check().catch(() => undefined);
      expect((await fetch(`${base}/api/v1/ready`)).status).toBe(503);
      expect((await fetch(`${base}/api/v1/projects`)).status).toBe(503);
      await writeSchemaVersion(pool);
      await schema.check();
    });
  });

  describe('jobs under advisory locks', () => {
    it('runs the body of one job once at a time across two pools, the other skipping', async () => {
      let running = 0;
      let peak = 0;
      let bodies = 0;
      let release!: () => void;
      const gate = new Promise<void>((done) => (release = done));
      const body = async () => {
        bodies++;
        running++;
        peak = Math.max(peak, running);
        await gate;
        running--;
        return 'done';
      };
      const first = runLocked(pool, 'exclusive-job', body);
      // The first holds the lock once its body started.
      while (bodies === 0) await new Promise((r) => setTimeout(r, 5));
      const other = await runLocked(second, 'exclusive-job', body);
      expect(other).toEqual({ ran: false });
      // A different job is not blocked by it.
      expect((await runLocked(second, 'another-job', async () => 'x')).ran).toBe(true);
      release();
      expect(await first).toEqual({ ran: true, result: 'done' });
      expect(bodies).toBe(1);
      expect(peak).toBe(1);
      // Released: now another pool may take it.
      expect((await runLocked(second, 'exclusive-job', async () => 'again')).ran).toBe(true);
    });

    it('releases the lock when the body throws, and runJob logs a failure instead of throwing', async () => {
      const lines: string[] = [];
      const log = (level: string, message: string) => lines.push(`${level}: ${message}`);
      const job: Job = { name: 'failing-job', intervalMs: 1000, run: async () => Promise.reject(new Error('boom')) };
      await runJob(pool, job, log);
      expect(lines).toEqual(['error: Job failing-job failed']);
      expect((await runLocked(second, 'failing-job', async () => undefined)).ran).toBe(true);
    });

    it('logs a skip when another instance holds the job', async () => {
      const lines: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((done) => (release = done));
      let started = false;
      const holding = runLocked(pool, 'held-job', async () => {
        started = true;
        await gate;
      });
      while (!started) await new Promise((r) => setTimeout(r, 5));
      await runJob(second, { name: 'held-job', intervalMs: 1, run: async () => 'never' }, (_l, m) => lines.push(m));
      release();
      await holding;
      expect(lines).toEqual(['Job held-job skipped: another instance is running it']);
    });

    it('scheduleJobs runs a job after its first delay, then on its interval, and stops', async () => {
      let runs = 0;
      const stop = scheduleJobs(pool, [{ name: 'scheduled-job', intervalMs: 20, run: async () => void runs++ }], {
        log: quiet,
        firstRunMaxDelayMs: 1,
      });
      await new Promise((r) => setTimeout(r, 250));
      stop();
      // A run already started finishes; none starts after that.
      await new Promise((r) => setTimeout(r, 100));
      const after = runs;
      expect(after).toBeGreaterThanOrEqual(2);
      await new Promise((r) => setTimeout(r, 100));
      expect(runs).toBe(after);
    });
  });

  describe('the orphan-file sweepers', () => {
    const OLD = new Date(Date.now() - 3 * 60 * 60_000);
    const roles = (overrides: Partial<ProcessRoles>): ProcessRoles => ({
      migrate: 'auto',
      jobs: true,
      sweep: 'dry-run',
      sweepIntervalHours: 24,
      eventPartitioning: 'off',
      ...overrides,
    });
    const orphans = [`tales/${randomUUID()}.png`, `media/${randomUUID()}.png`, `fonts/${randomUUID()}.woff2`];
    const makeStorage = () => {
      const deleted: string[] = [];
      const storage = {
        listByPrefix: async (prefix: string) => orphans.filter((key) => key.startsWith(prefix)).map((key) => ({ key, size: 1, modifiedAt: OLD })),
        delete: async (key: string) => void deleted.push(key),
      } as unknown as MediaStorage;
      return { storage, deleted };
    };
    const sweepJobs = (jobs: Job[]) => jobs.filter((job) => job.name.startsWith('sweep-'));

    it('dry-run logs the count and deletes nothing', async () => {
      const { storage, deleted } = makeStorage();
      const jobs = sweepJobs(backgroundJobs(pool, storage, roles({})));
      expect(jobs.map((j) => j.name)).toEqual(['sweep-tale-media', 'sweep-project-media', 'sweep-fonts']);
      const messages = await Promise.all(jobs.map((job) => job.run()));
      expect(messages).toEqual([
        'Sweep dry run: 1 orphan tale media file(s) would be removed (TALEART_SWEEP=on removes them)',
        'Sweep dry run: 1 orphan project media file(s) would be removed (TALEART_SWEEP=on removes them)',
        'Sweep dry run: 1 orphan font file(s) would be removed (TALEART_SWEEP=on removes them)',
      ]);
      expect(deleted).toEqual([]);
    });

    it('on deletes the orphans', async () => {
      const { storage, deleted } = makeStorage();
      for (const job of sweepJobs(backgroundJobs(pool, storage, roles({ sweep: 'on' })))) await job.run();
      expect([...deleted].sort()).toEqual([...orphans].sort());
    });

    it('off schedules no sweeper, and jobs off schedules nothing', () => {
      const { storage } = makeStorage();
      expect(backgroundJobs(pool, storage, roles({ sweep: 'off' })).map((j) => j.name)).toEqual(['analytics-retention', 'analytics-partitions']);
      expect(backgroundJobs(pool, storage, roles({ jobs: false }))).toEqual([]);
    });

    it('retention and the partition job run at start, the sweepers wait a delay', () => {
      const { storage } = makeStorage();
      const jobs = backgroundJobs(pool, storage, roles({}));
      expect(jobs.filter((j) => j.atStart).map((j) => j.name)).toEqual(['analytics-retention', 'analytics-partitions']);
      // daily with EVENT_PARTITIONING=off; every minute with on, so a long copy goes on across runs
      expect(jobs.find((j) => j.name === 'analytics-partitions')?.intervalMs).toBe(24 * 60 * 60_000);
      expect(backgroundJobs(pool, storage, roles({ eventPartitioning: 'on' })).find((j) => j.name === 'analytics-partitions')?.intervalMs).toBe(60_000);
    });

    it('schedules the limiter counter expiry hourly, only with the postgres limiter store', () => {
      const { storage } = makeStorage();
      expect(backgroundJobs(pool, storage, roles({})).map((j) => j.name)).not.toContain('limiter-counters-expiry');
      expect(backgroundJobs(pool, storage, roles({}), { limiterStore: 'memory' }).map((j) => j.name)).not.toContain('limiter-counters-expiry');
      const jobs = backgroundJobs(pool, storage, roles({ sweep: 'off' }), { limiterStore: 'postgres' });
      expect(jobs.find((j) => j.name === 'limiter-counters-expiry')?.intervalMs).toBe(60 * 60_000);
      expect(backgroundJobs(pool, storage, roles({ jobs: false }), { limiterStore: 'postgres' })).toEqual([]);
    });

    it('uses the interval in hours', () => {
      const { storage } = makeStorage();
      const jobs = backgroundJobs(pool, storage, roles({ sweepIntervalHours: 6 }));
      expect(jobs.find((j) => j.name === 'sweep-fonts')?.intervalMs).toBe(6 * 60 * 60_000);
      expect(jobs.find((j) => j.name === 'analytics-retention')?.intervalMs).toBe(24 * 60 * 60_000);
    });
  });
});
