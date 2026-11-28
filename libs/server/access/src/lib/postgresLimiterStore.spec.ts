import { Pool } from 'pg';
import { parse as parseConnectionString } from 'pg-connection-string';
import { migrateLimiterCounters, PostgresLimiterStore, purgeExpiredLimiterCounters } from './postgresLimiterStore';
import { FailureLimiter, LimiterUnavailableError } from './limiterStore';
import { limiterStoreContract } from './limiterStore.contract';

// Needs PostgreSQL: TEST_DATABASE_URL, a database whose name ends in _test (the tests clear limiter_counters).
const url = process.env['TEST_DATABASE_URL'] ?? 'postgres://taleart:taleart@localhost:5432/taleart_test';
if (!parseConnectionString(url).database?.endsWith('_test')) throw new Error('TEST_DATABASE_URL must point at a database whose name ends in _test');

const pool = new Pool({ connectionString: url, max: 4 });

beforeAll(async () => {
  await migrateLimiterCounters(pool);
});
beforeEach(async () => {
  await pool.query('TRUNCATE limiter_counters');
});
afterAll(async () => {
  await pool.end();
});

limiterStoreContract('postgres', (now) => new PostgresLimiterStore(pool, now));

describe('postgres limiter store', () => {
  it('is an UNLOGGED table, and the migration may run twice', async () => {
    await migrateLimiterCounters(pool);
    const { rows } = await pool.query("SELECT relpersistence FROM pg_class WHERE relname = 'limiter_counters'");
    expect(rows[0].relpersistence).toBe('u');
  });

  it('is shared by two stores over two pools', async () => {
    const other = new Pool({ connectionString: url, max: 2 });
    try {
      const a = new PostgresLimiterStore(pool, () => 0);
      const b = new PostgresLimiterStore(other, () => 0);
      const rule = { max: 2, windowMs: 1_000 };
      await a.recordFailure('l', 'k', rule);
      await b.recordFailure('l', 'k', rule);
      expect((await a.get('l', 'k'))?.count).toBe(2);
    } finally {
      await other.end();
    }
  });

  it('counts under an allowance beyond the integer column (the username throttle has none)', async () => {
    const store = new PostgresLimiterStore(pool, () => 0);
    const rule = { max: Number.MAX_SAFE_INTEGER, windowMs: 1_000 };
    await store.recordFailure('l', 'k', rule);
    expect((await store.recordFailure('l', 'k', rule)).count).toBe(2);
  });

  it('purges only the counters whose window has ended', async () => {
    const store = new PostgresLimiterStore(pool, () => 0);
    await store.recordFailure('l', 'old', { max: 3, windowMs: 100 });
    await store.recordFailure('l', 'live', { max: 3, windowMs: 10_000 });
    expect(await purgeExpiredLimiterCounters(pool, 500)).toBe(1);
    expect(await store.get('l', 'live')).not.toBeNull();
  });

  it('throws when the database fails, which the limiter turns into LimiterUnavailableError', async () => {
    const broken = { query: async () => Promise.reject(new Error('down')) } as unknown as Pool;
    const limiter = new FailureLimiter(new PostgresLimiterStore(broken), 'l', { max: 1, windowMs: 1_000 });
    await expect(limiter.read('k')).rejects.toBeInstanceOf(LimiterUnavailableError);
    await expect(limiter.fail('k')).rejects.toBeInstanceOf(LimiterUnavailableError);
  });
});
