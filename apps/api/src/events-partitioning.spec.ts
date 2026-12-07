import { randomUUID } from 'node:crypto';
import {
  backfillStep,
  ensureMonthPartitions,
  eventsLayout,
  maintainEventPartitions,
  migrateAnalytics,
  monthOf,
  monthTotals,
  purgeAnalyticsEvents,
  purgePartitionedAnalyticsEvents,
  retainAnalyticsEvents,
  zoneAnalytics,
  type BackfillOptions,
  type BackfillPoint,
} from '@taleart/server-analytics';
import { Client, type Pool } from 'pg';
import { parse as parseConnectionString } from 'pg-connection-string';
import { createPool, migrate } from './db';
import { backgroundJobs, partitionsJob, runLocked } from './jobs';

// Needs PostgreSQL (16 or 18): its own database next to TEST_DATABASE_URL's, dropped and created again on each run.
// Story 14.11: the move of analytics_events to a month-partitioned table, its data integrity, and retention.
const baseDatabaseUrl = process.env['TEST_DATABASE_URL'] ?? 'postgres://taleart:taleart@localhost:5432/taleart_test';
const baseDatabase = parseConnectionString(baseDatabaseUrl).database;
if (!baseDatabase?.endsWith('_test')) throw new Error('TEST_DATABASE_URL must point at a database whose name ends in _test');
const databaseName = baseDatabase.replace(/_test$/, '_events_partitioning_test');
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

/** The rollback SQL of the docs (analytics reference, "Move back to a plain table"); `$SWAP_TIME` is the time in the old table's comment. */
const ROLLBACK_SQL = (swapTime: string) => `
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE analytics_events IN ACCESS EXCLUSIVE MODE;
INSERT INTO analytics_events_old (id, project_id, zone_id, group_id, tale_id, type, visitor_hash, at, received_at)
  SELECT id, project_id, zone_id, group_id, tale_id, type, visitor_hash, at, received_at
  FROM analytics_events WHERE received_at >= timestamptz '${swapTime}' - interval '15 minutes'
  ON CONFLICT (id) DO NOTHING;
ALTER TABLE analytics_events RENAME TO analytics_events_partitioned;
ALTER TABLE analytics_events_partitioned RENAME CONSTRAINT analytics_events_pkey TO analytics_events_partitioned_pkey;
ALTER INDEX analytics_events_zone_at_idx RENAME TO analytics_events_zone_at_idx_partitioned;
ALTER INDEX analytics_events_at_idx RENAME TO analytics_events_at_idx_partitioned;
ALTER INDEX analytics_events_zone_type_visitor_idx RENAME TO analytics_events_zone_type_visitor_idx_partitioned;
ALTER INDEX analytics_events_received_at_idx RENAME TO analytics_events_received_at_idx_partitioned;
ALTER TABLE analytics_events_old RENAME TO analytics_events;
ALTER TABLE analytics_events RENAME CONSTRAINT analytics_events_pkey_old TO analytics_events_pkey;
ALTER INDEX analytics_events_zone_at_idx_old RENAME TO analytics_events_zone_at_idx;
ALTER INDEX analytics_events_at_idx_old RENAME TO analytics_events_at_idx;
ALTER INDEX analytics_events_zone_type_visitor_idx_old RENAME TO analytics_events_zone_type_visitor_idx;
ALTER SEQUENCE analytics_events_id_seq OWNED BY analytics_events.id;
COMMIT;`;

const DAY = 24 * 60 * 60_000;
const quiet = () => undefined;
/** The id of the first row of a RETURNING id; a missing row fails the test with a message. */
function firstId(rows: { id: string }[]): string {
  const row = rows[0];
  if (!row) throw new Error('the statement returned no row');
  return row.id;
}
const SCALE_ROWS = Number(process.env['EVENTS_BACKFILL_ROWS'] ?? 0);

describe('analytics_events partitioning (story 14.11)', () => {
  let pool: Pool;
  let second: Pool;
  let ingest: Pool;
  let projectId: string;
  const zoneId = randomUUID();
  const groupId = randomUUID();

  beforeAll(async () => {
    await withMaintenance(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await withMaintenance(`CREATE DATABASE "${databaseName}"`);
    pool = createPool(testDatabaseUrl, 10);
    second = createPool(testDatabaseUrl, 4);
    ingest = createPool(testDatabaseUrl, 4);
    await migrate(pool);
    projectId = firstId((await pool.query<{ id: string }>("INSERT INTO projects (name) VALUES ('p') RETURNING id")).rows);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await second?.end();
    await ingest?.end();
    await withMaintenance(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  }, 60_000);

  /** A plain table with `rows` events whose receive time is spread over the last `days` days. */
  async function reset(rows = 0, days = 100): Promise<void> {
    await pool.query(
      `DROP TABLE IF EXISTS analytics_events, analytics_events_next, analytics_events_old, analytics_events_partitioned CASCADE`,
    );
    await pool.query('DROP SEQUENCE IF EXISTS analytics_events_id_seq CASCADE');
    await migrateAnalytics(pool);
    if (rows > 0) {
      await pool.query(
        `INSERT INTO analytics_events (project_id, zone_id, group_id, type, visitor_hash, at, received_at)
         SELECT $1, $2, $3, 'impression', repeat('a', 64), t, t
           FROM (SELECT now() - random() * ($5::int * interval '1 day') - interval '10 minutes' AS t FROM generate_series(1, $4::int)) s`,
        [projectId, zoneId, groupId, rows, days],
      );
      await pool.query('ANALYZE analytics_events');
    }
  }

  /** Inserts events as the ingest does (the default `received_at`) until stopped; remembers the ids it was given. */
  function startIngest(everyMs = 3) {
    const ids: string[] = [];
    let stopped = false;
    let worst = 0;
    const done = (async () => {
      while (!stopped) {
        const started = Date.now();
        const { rows } = await ingest.query<{ id: string }>(
          `INSERT INTO analytics_events (project_id, zone_id, group_id, type, visitor_hash, at)
           VALUES ($1, $2, $3, 'open', repeat('b', 64), now()) RETURNING id`,
          [projectId, zoneId, groupId],
        );
        worst = Math.max(worst, Date.now() - started);
        ids.push(firstId(rows));
        await new Promise((r) => setTimeout(r, everyMs));
      }
    })();
    return {
      ids,
      stop: async () => {
        stopped = true;
        await done;
      },
      worstMs: () => worst,
    };
  }

  async function runToSwap(options: BackfillOptions = {}, maxSteps = 400) {
    let last = await backfillStep(pool, { log: quiet, ...options });
    for (let i = 0; i < maxSteps && last.state !== 'swapped'; i++) last = await backfillStep(pool, { log: quiet, ...options });
    return last;
  }

  async function one<T = string>(sql: string, params: unknown[] = []): Promise<T> {
    const { rows } = await pool.query(sql, params);
    return Object.values(rows[0] as Record<string, unknown>)[0] as T;
  }

  /** Every integrity check of the plan: nothing lost, nothing twice, same totals per month, sequence and indexes intact. */
  async function expectMovedIntact(extraIds: string[] = []): Promise<{ oldRows: number; newRows: number }> {
    expect(await eventsLayout(pool)).toBe('partitioned');
    const oldRows = Number(await one('SELECT count(*) FROM analytics_events_old'));
    const newRows = Number(await one('SELECT count(*) FROM analytics_events'));
    // no id of the old table is missing in the new one
    expect(Number(await one(`SELECT count(*) FROM analytics_events_old o WHERE NOT EXISTS (SELECT 1 FROM analytics_events n WHERE n.id = o.id AND n.received_at = o.received_at)`))).toBe(0);
    // no duplicate id (the key is (id, received_at); an id twice with two times would be a copy of a copy)
    expect(Number(await one('SELECT count(*) - count(DISTINCT id) FROM analytics_events'))).toBe(0);
    // rows written during and after the move: present exactly once
    if (extraIds.length > 0) {
      const found = await pool.query<{ id: string; n: string }>('SELECT id::text, count(*) AS n FROM analytics_events WHERE id = ANY($1::bigint[]) GROUP BY id', [extraIds]);
      expect(found.rows.length).toBe(extraIds.length);
      expect(found.rows.every((r) => r.n === '1')).toBe(true);
    }
    // the new table holds the old rows plus only the extra ones
    const extraInOld = extraIds.length === 0 ? 0 : Number(await one('SELECT count(*) FROM analytics_events_old WHERE id = ANY($1::bigint[])', [extraIds]));
    expect(newRows).toBe(oldRows + (extraIds.length - extraInOld));
    // per-month count and sum(id), old against new, for the months that ingest did not touch
    const oldTotals = await monthTotals(pool, 'analytics_events_old', undefined);
    const newTotals = await monthTotals(pool, 'analytics_events');
    const currentMonth = new Date().toISOString().slice(0, 7);
    for (const total of oldTotals.filter((t) => t.month < currentMonth)) expect(newTotals.find((t) => t.month === total.month)).toEqual(total);
    // ids keep coming from the same sequence, and it is owned by the new table
    expect(await one("SELECT pg_get_serial_sequence('analytics_events', 'id')")).toBe('public.analytics_events_id_seq');
    expect(Number(await one('SELECT last_value FROM analytics_events_id_seq'))).toBeGreaterThanOrEqual(Number(await one('SELECT max(id) FROM analytics_events')));
    // the default partition holds nothing after maintenance
    await maintainEventPartitions(pool, { log: quiet });
    expect(Number(await one('SELECT count(*) FROM analytics_events_default'))).toBe(0);
    return { oldRows, newRows };
  }

  it('moves a table with live ingest: every row once, the shape of a plain table kept', async () => {
    await reset(30_000);
    const live = startIngest();
    const result = await runToSwap({ batchSize: 2_000, watermarkMs: 500, tailOverlapMs: 5_000 });
    expect(result.state).toBe('swapped');
    // writes after the swap go to the new table through the same name
    await new Promise((r) => setTimeout(r, 150));
    await live.stop();
    expect(live.ids.length).toBeGreaterThan(5);
    const { oldRows } = await expectMovedIntact(live.ids);
    expect(oldRows).toBeGreaterThanOrEqual(30_000);
    // an id taken after the swap is above every id
    const { rows } = await pool.query<{ id: string }>("INSERT INTO analytics_events (project_id, zone_id, group_id, type, visitor_hash, at) VALUES ($1, $2, $3, 'open', repeat('c', 64), now()) RETURNING id", [projectId, zoneId, groupId]);
    expect(Number(firstId(rows))).toBeGreaterThan(Math.max(...live.ids.map(Number)));
    // the columns are the plain table's, the three index names and the start-up migration stay put
    const columns = await pool.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_name = 'analytics_events' ORDER BY column_name");
    expect(columns.rows.map((r) => r.column_name)).toEqual(['at', 'group_id', 'id', 'project_id', 'received_at', 'tale_id', 'type', 'visitor_hash', 'zone_id']);
    const indexes = async () => (await pool.query<{ indexname: string }>("SELECT indexname FROM pg_indexes WHERE tablename = 'analytics_events' ORDER BY indexname")).rows.map((r) => r.indexname);
    const before = await indexes();
    expect(before).toEqual(['analytics_events_at_idx', 'analytics_events_pkey', 'analytics_events_received_at_idx', 'analytics_events_zone_at_idx', 'analytics_events_zone_type_visitor_idx']);
    await migrateAnalytics(pool);
    expect(await indexes()).toEqual(before);
    expect(await eventsLayout(pool)).toBe('partitioned');
    // repeating the job does nothing
    expect((await backfillStep(pool, { log: quiet })).state).toBe('not-needed');
  }, 180_000);

  it.each<BackfillPoint>(['index', 'created', 'batch', 'caught-up', 'swap-copied'])('a run killed at "%s" resumes to the same totals, nothing twice or missing', async (killAt) => {
    await reset(6_000);
    let seen = 0;
    const kill = async (point: BackfillPoint) => {
      if (point === killAt && (point !== 'batch' || ++seen === 2)) throw new Error(`killed at ${point}`);
    };
    await expect(backfillStep(pool, { log: quiet, batchSize: 1_000, watermarkMs: 0, onPoint: kill })).rejects.toThrow(`killed at ${killAt}`);
    if (killAt === 'swap-copied') {
      // the swap's transaction rolled back: the old table is live, with all its rows
      expect(await eventsLayout(pool)).toBe('plain');
      expect(Number(await one('SELECT count(*) FROM analytics_events'))).toBe(6_000);
    }
    expect((await runToSwap({ batchSize: 1_000, watermarkMs: 0 })).state).toBe('swapped');
    const { oldRows, newRows } = await expectMovedIntact();
    expect(oldRows).toBe(6_000);
    expect(newRows).toBe(6_000);
  }, 120_000);

  it('runs twice at once under the layout lock: the second holder skips', async () => {
    await reset(2_000);
    const job = partitionsJob(pool, { eventPartitioning: 'on' }, quiet);
    // while a body holds the lock from another session, the job skips
    let skipped: string | void = undefined;
    await runLocked(second, 'analytics-layout', async () => {
      skipped = await job.run();
    });
    expect(skipped).toBeUndefined();
  }, 60_000);

  it('a swap whose lock is not granted leaves the old table live, then goes through', async () => {
    await reset(3_000);
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT count(*) FROM analytics_events');
      const result = await runToSwap({ batchSize: 1_000, watermarkMs: 0, swapLockTimeoutMs: 300, budgetMs: 4_000 }, 0);
      expect(result.state).toBe('swap-lock-timeout');
      expect(await eventsLayout(pool)).toBe('plain');
      expect(Number(await one('SELECT count(*) FROM analytics_events'))).toBe(3_000);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect((await runToSwap({ batchSize: 1_000, watermarkMs: 0 })).state).toBe('swapped');
    await expectMovedIntact();
  }, 120_000);

  it('a tail over the cap rolls the swap back and another round follows', async () => {
    await reset(0);
    await pool.query(
      `INSERT INTO analytics_events (project_id, zone_id, group_id, type, visitor_hash, at) SELECT $1, $2, $3, 'view', repeat('d', 64), now() FROM generate_series(1, 50)`,
      [projectId, zoneId, groupId],
    );
    const capped = await backfillStep(pool, { log: quiet, watermarkMs: 0, tailMaxRows: 5, budgetMs: 1_500 });
    expect(capped.state).toBe('swap-tail-too-big');
    expect(await eventsLayout(pool)).toBe('plain');
    expect((await runToSwap({ watermarkMs: 0 })).state).toBe('swapped');
    await expectMovedIntact();
  }, 60_000);

  it('refuses a table named analytics_events_next that is not its own', async () => {
    await reset(10);
    await pool.query('CREATE TABLE analytics_events_next (x int)');
    await expect(backfillStep(pool, { log: quiet })).rejects.toThrow(/not made by this module/);
    await pool.query('DROP TABLE analytics_events_next');
  });

  it('keeps wrong client times in the partition of the receive time, and metrics read them by `at`', async () => {
    await reset(100);
    await runToSwap({ watermarkMs: 0 });
    await pool.query(
      `INSERT INTO analytics_events (project_id, zone_id, group_id, type, visitor_hash, at) VALUES
         ($1, $2, $3, 'impression', repeat('e', 64), now() - interval '6 days'),
         ($1, $2, $3, 'impression', repeat('f', 64), timestamptz '2000-01-01')`,
      [projectId, zoneId, groupId],
    );
    const month = new Date().toISOString().slice(0, 7).replace('-', '');
    const where = await pool.query<{ part: string }>("SELECT tableoid::regclass::text AS part FROM analytics_events WHERE visitor_hash IN (repeat('e', 64), repeat('f', 64))");
    expect(where.rows.map((r) => r.part)).toEqual([`analytics_events_p${month}`, `analytics_events_p${month}`]);
    const metrics = await zoneAnalytics(pool, { projectId, zoneId, period: '7d' });
    expect(metrics.totals.impressions).toBeGreaterThanOrEqual(1);
    // an older release's insert and `DELETE ... at` run against the partitioned table
    await pool.query('INSERT INTO analytics_events (project_id, zone_id, group_id, type, visitor_hash, at) VALUES ($1, $2, $3, $4, repeat($5, 64), now())', [projectId, zoneId, groupId, 'click', 'g']);
    expect(await purgeAnalyticsEvents(pool, 400)).toBe(1);
  }, 60_000);

  it('keeps months ahead, catches a missing month in DEFAULT, and warns about rows it keeps there', async () => {
    await reset(50);
    await runToSwap({ watermarkMs: 0 });
    const now = new Date();
    const far = new Date(now.getTime() + 200 * DAY);
    await pool.query(
      `INSERT INTO analytics_events (project_id, zone_id, group_id, type, visitor_hash, at, received_at) VALUES ($1, $2, $3, 'open', repeat('h', 64), now(), $4), ($1, $2, $3, 'open', repeat('i', 64), now(), timestamptz '2015-03-01')`,
      [projectId, zoneId, groupId, far.toISOString()],
    );
    expect(Number(await one('SELECT count(*) FROM analytics_events_default'))).toBe(2);
    const warnings: string[] = [];
    const first = await maintainEventPartitions(pool, { now: far, log: (level, message) => level === 'warn' && warnings.push(message) });
    expect(first.created.length).toBeGreaterThanOrEqual(4);
    // the far row moved into its month; the 2015 row stays in DEFAULT, with a warning
    expect(Number(await one("SELECT count(*) FROM analytics_events_default WHERE visitor_hash = repeat('h', 64)"))).toBe(0);
    expect(Number(await one("SELECT count(*) FROM analytics_events WHERE visitor_hash = repeat('h', 64)"))).toBe(1);
    expect(first.defaultRows).toBe(1);
    expect(warnings).toHaveLength(1);
    // run again: nothing to create
    expect((await maintainEventPartitions(pool, { now: far, log: quiet })).created).toEqual([]);
    // retention takes the 2015 row out of DEFAULT
    const purged = await purgePartitionedAnalyticsEvents(pool, 400);
    expect(purged.defaultRowsDeleted).toBe(1);
  }, 60_000);

  it('retention drops whole partitions past the cutoff, keeps the boundary month, retries a busy detach', async () => {
    await reset(20);
    await runToSwap({ watermarkMs: 0 });
    // The 20th of this month, not today: the row 405 days old must share the cutoff's month for the
    // "boundary month is kept" assertion, and with today's date that held only on some days of the month.
    const today = new Date();
    const now = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 20, 12));
    const stamps = [520, 460, 405, 30].map((d) => new Date(now.getTime() - d * DAY));
    await ensureMonthPartitions(pool, stamps.map(monthOf), { log: quiet });
    for (const at of stamps) {
      await pool.query(
        `INSERT INTO analytics_events (project_id, zone_id, group_id, type, visitor_hash, at, received_at) VALUES ($1, $2, $3, 'open', repeat('j', 64), $4, $4)`,
        [projectId, zoneId, groupId, at.toISOString()],
      );
    }
    const cutoff = new Date(now.getTime() - 400 * DAY);
    // a busy table: a reader holds the table, the detach waits for its lock, 2 tries, skipped
    const holder = await pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT count(*) FROM analytics_events');
    const busy = await purgePartitionedAnalyticsEvents(pool, 400, now, { tries: 2, lockTimeoutMs: 200, sleep: async () => undefined });
    await holder.query('ROLLBACK');
    holder.release();
    expect(busy.dropped).toEqual([]);
    expect(busy.skipped.length).toBeGreaterThan(0);
    const result = await retainAnalyticsEvents(pool, 400, now);
    expect(result.layout).toBe('partitioned');
    const rest = await pool.query<{ received_at: Date }>("SELECT received_at FROM analytics_events WHERE visitor_hash = repeat('j', 64) ORDER BY received_at");
    // every row kept is within its month's overshoot: at most a month older than the cutoff; rows 520 and 460 days old are gone
    expect(rest.rows.every((r) => r.received_at.getTime() > cutoff.getTime() - 32 * DAY)).toBe(true);
    expect(rest.rows.length).toBeGreaterThanOrEqual(2);
    expect(rest.rows.length).toBeLessThanOrEqual(2 + 1);
    expect(result.partitions?.dropped.length).toBeGreaterThanOrEqual(2);
  }, 60_000);

  it('the documented rollback SQL turns the partitioned table back into a plain one without losing a row', async () => {
    await reset(5_000);
    const live = startIngest();
    await runToSwap({ batchSize: 1_000, watermarkMs: 300 });
    await new Promise((r) => setTimeout(r, 100));
    await live.stop();
    const swapTime = String(await one("SELECT substring(obj_description('analytics_events_old'::regclass, 'pg_class') from 'at (.*)$')"));
    expect(swapTime).toMatch(/^\d{4}-/);
    const newIds = (await pool.query<{ id: string }>('INSERT INTO analytics_events (project_id, zone_id, group_id, type, visitor_hash, at) SELECT $1, $2, $3, \'open\', repeat(\'k\', 64), now() FROM generate_series(1, 20) RETURNING id', [projectId, zoneId, groupId])).rows.map((r) => r.id);
    const before = Number(await one('SELECT count(*) FROM analytics_events'));
    const client = await pool.connect();
    try {
      await client.query(ROLLBACK_SQL(swapTime));
    } finally {
      client.release();
    }
    expect(await eventsLayout(pool)).toBe('plain');
    expect(Number(await one('SELECT count(*) FROM analytics_events'))).toBe(before);
    expect(Number(await one('SELECT count(*) FROM analytics_events WHERE id = ANY($1::bigint[])', [[...live.ids, ...newIds]]))).toBe(live.ids.length + newIds.length);
    expect(await one("SELECT pg_get_serial_sequence('analytics_events', 'id')")).toBe('public.analytics_events_id_seq');
    await migrateAnalytics(pool);
    // and the move can run again from the plain table once the leftovers are dropped
    await pool.query('DROP TABLE analytics_events_partitioned CASCADE');
    expect((await runToSwap({ watermarkMs: 0 })).state).toBe('swapped');
    expect(Number(await one('SELECT count(*) FROM analytics_events'))).toBe(before);
  }, 120_000);

  describe('the analytics-partitions job', () => {
    it('with partitioning off leaves a plain table and the catalog alone', async () => {
      await reset(100);
      const job = partitionsJob(pool, { eventPartitioning: 'off' }, quiet);
      expect(job.intervalMs).toBe(DAY);
      expect(await job.run()).toBeUndefined();
      expect(await eventsLayout(pool)).toBe('plain');
      expect(await one("SELECT to_regclass('analytics_events_next') IS NULL")).toBe(true);
      expect(Number(await one("SELECT count(*) FROM pg_indexes WHERE indexname = 'analytics_events_old_received_at_idx'"))).toBe(0);
    });

    it('the retention job deletes by `at` on a plain table and drops whole months on a partitioned one', async () => {
      await reset(0);
      const job = () => backgroundJobs(pool, {} as never, { migrate: 'auto', jobs: true, sweep: 'off', sweepIntervalHours: 24, eventPartitioning: 'off' }).find((j) => j.name === 'analytics-retention') ?? (() => { throw new Error('the analytics-retention job is missing'); })();
      await pool.query(
        `INSERT INTO analytics_events (project_id, zone_id, group_id, type, visitor_hash, at) VALUES ($1, $2, $3, 'open', repeat('l', 64), now() - interval '500 days'), ($1, $2, $3, 'open', repeat('m', 64), now())`,
        [projectId, zoneId, groupId],
      );
      expect(await job().run()).toMatch(/Deleted 1 analytics event/);
      expect(Number(await one('SELECT count(*) FROM analytics_events'))).toBe(1);
      await runToSwap({ watermarkMs: 0 });
      const old = new Date(Date.now() - 500 * DAY);
      await ensureMonthPartitions(pool, [monthOf(old)], { log: quiet });
      await pool.query(
        `INSERT INTO analytics_events (project_id, zone_id, group_id, type, visitor_hash, at, received_at) VALUES ($1, $2, $3, 'open', repeat('n', 64), $4, $4)`,
        [projectId, zoneId, groupId, old.toISOString()],
      );
      expect(await job().run()).toMatch(/dropped 1 partition/);
      expect(Number(await one("SELECT count(*) FROM analytics_events WHERE visitor_hash = repeat('n', 64)"))).toBe(0);
      expect(Number(await one('SELECT count(*) FROM analytics_events'))).toBe(1);
    }, 60_000);

    it('with partitioning on moves the table in a run or two, then keeps its months', async () => {
      await reset(100);
      const job = partitionsJob(pool, { eventPartitioning: 'on' }, quiet);
      expect(job.intervalMs).toBe(60_000);
      let message: string | void = undefined;
      for (let i = 0; i < 20 && (await eventsLayout(pool)) === 'plain'; i++) message = await job.run();
      expect(await eventsLayout(pool)).toBe('partitioned');
      expect(String(message)).toMatch(/Backfill done/);
      expect(Number(await one('SELECT count(*) FROM analytics_events'))).toBe(100);
      await job.run();
    }, 60_000);
  });

  it.skipIf(SCALE_ROWS === 0)('scale: moves EVENTS_BACKFILL_ROWS rows with live ingest, and measures it', async () => {
    const started = Date.now();
    await reset(SCALE_ROWS, 150);
    const seeded = Date.now();
    const live = startIngest(2);
    const steps: string[] = [];
    let swapMs = 0;
    const copyStart = Date.now();
    let result = await backfillStep(pool, { log: (_l, m) => steps.push(m), watermarkMs: 60_000 });
    while (result.state !== 'swapped') result = await backfillStep(pool, { log: (_l, m) => steps.push(m), watermarkMs: 60_000 });
    swapMs = Date.now() - copyStart;
    const ingestedDuring = live.ids.length;
    await new Promise((r) => setTimeout(r, 2_000));
    await live.stop();
    const verifyStart = Date.now();
    const { oldRows, newRows } = await expectMovedIntact(live.ids);
    const oldSum = await one('SELECT sum(id)::text FROM analytics_events_old');
    const newSumUpToOld = await one('SELECT sum(n.id)::text FROM analytics_events n WHERE EXISTS (SELECT 1 FROM analytics_events_old o WHERE o.id = n.id)');
    expect(newSumUpToOld).toBe(oldSum);
    const lockLine = steps.find((s) => s.startsWith('Swapped')) ?? '';
    console.info(
      JSON.stringify({
        scale: { seededRows: SCALE_ROWS, seedSeconds: (seeded - started) / 1000, moveSeconds: swapMs / 1000, oldRows, newRows, ingestedDuringAndAfter: live.ids.length, ingestedBeforeSwapDone: ingestedDuring, worstIngestInsertMs: live.worstMs(), verifySeconds: (Date.now() - verifyStart) / 1000, swapLine: lockLine },
      }),
    );
  }, 3 * 60 * 60_000);
});
