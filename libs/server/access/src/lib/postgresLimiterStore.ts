import type { Db } from './db';
import type { CounterState, FailureRule, LimiterStore } from './limiterStore';

/**
 * Forward-only migration for the `limiter_counters` table (spine AD-21). It is UNLOGGED: a crash or a Multi-AZ
 * failover empties it, which resets the counters (a bounded loss, stated in the docs). It holds nothing but the
 * limiter's name, the key, a counter and the expiry (epoch ms).
 */
export async function migrateLimiterCounters(db: Db): Promise<void> {
  await db.query(`
    CREATE UNLOGGED TABLE IF NOT EXISTS limiter_counters (
      limiter text NOT NULL,
      key text NOT NULL,
      count integer NOT NULL,
      expires_at_ms bigint NOT NULL,
      PRIMARY KEY (limiter, key)
    );
  `);
  await db.query('CREATE INDEX IF NOT EXISTS limiter_counters_expires_at_ms ON limiter_counters (expires_at_ms)');
}

const MAX_COUNT = 2_147_483_647;

interface CounterRow {
  count: number;
  expiresAt: string | number;
}

function stateOf(row: CounterRow): CounterState {
  return { count: Number(row.count), expiresAt: Number(row.expiresAt) };
}

/**
 * The shared store: counters in an UNLOGGED PostgreSQL table, so every API instance on the database counts the same
 * failures (AD-21). A failure is one atomic upsert; a key at its allowance is not written. Errors are thrown, and
 * {@link FailureLimiter} turns them into a 503 (fail closed). `now` is the clock (epoch ms) every expiry is judged by.
 */
export class PostgresLimiterStore implements LimiterStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  async get(limiter: string, key: string): Promise<CounterState | null> {
    const { rows } = await this.db.query<CounterRow>(
      'SELECT count, expires_at_ms AS "expiresAt" FROM limiter_counters WHERE limiter = $1 AND key = $2 AND expires_at_ms > $3',
      [limiter, key, this.now()],
    );
    return rows.length > 0 ? stateOf(rows[0]) : null;
  }

  async recordFailure(limiter: string, key: string, rule: FailureRule, attempt = 0): Promise<CounterState> {
    const t = this.now();
    const end = t + rule.windowMs;
    // A rule may use an unbounded allowance (the username throttle counts without a ceiling); the column is an integer.
    const max = Math.min(rule.max, MAX_COUNT);
    // Insert; or on conflict: a live row below the allowance counts one more (the window kept, or moved with
    // refresh), an ended row restarts at 1, and a live row at the allowance is left as it is (no write).
    const { rows } = await this.db.query<CounterRow>(
      `INSERT INTO limiter_counters AS c (limiter, key, count, expires_at_ms) VALUES ($1, $2, 1, $3)
       ON CONFLICT (limiter, key) DO UPDATE SET
         count = CASE WHEN c.expires_at_ms <= $4 THEN 1 ELSE c.count + 1 END,
         expires_at_ms = CASE WHEN c.expires_at_ms <= $4 THEN $3 WHEN $6::boolean THEN $3 ELSE c.expires_at_ms END
       WHERE c.expires_at_ms <= $4 OR c.count < $5
       RETURNING count, expires_at_ms AS "expiresAt"`,
      [limiter, key, end, t, max, rule.refresh === true],
    );
    if (rows.length > 0) return stateOf(rows[0]);
    // The key is at its allowance: the statement wrote nothing, so read the counter as it is.
    const current = await this.get(limiter, key);
    // Gone between the two statements (cleared or ended): this failure is the first of a new window.
    if (current) return current;
    if (attempt >= 2) throw new Error('limiter counter kept changing under concurrent writes');
    return this.recordFailure(limiter, key, rule, attempt + 1);
  }

  async clear(limiter: string, key: string): Promise<void> {
    await this.db.query('DELETE FROM limiter_counters WHERE limiter = $1 AND key = $2', [limiter, key]);
  }
}

/** Deletes the counters whose window has ended (the hourly job). Returns how many. */
export async function purgeExpiredLimiterCounters(db: Db, now: number = Date.now()): Promise<number> {
  const { rowCount } = await db.query('DELETE FROM limiter_counters WHERE expires_at_ms <= $1', [now]);
  return rowCount ?? 0;
}
