import { inTransaction, type Db, type TransactionalDb } from '@taleart/server-access';

/**
 * Optional range partitioning of `analytics_events` by month of `received_at` (server time), story 14.11
 * and spine AD-24. A plain table cannot become partitioned in place, so a jobs task (EVENT_PARTITIONING=on)
 * builds `analytics_events_next`, copies the rows in resumable batches while ingest keeps writing the old
 * table, then swaps the names in one short transaction. The old table stays as `analytics_events_old` until
 * the operator drops it. Nothing here runs in a start-up migration.
 */

export const EVENTS_TABLE = 'analytics_events';
export const EVENTS_NEXT_TABLE = 'analytics_events_next';
export const EVENTS_OLD_TABLE = 'analytics_events_old';
export const EVENTS_DEFAULT_PARTITION = 'analytics_events_default';
/** The temporary index of the old table the copy walks (`received_at`, `id`); it stays with the old table. */
export const COPY_INDEX = 'analytics_events_old_received_at_idx';
/** Marks `analytics_events_next` as this module's own (a table someone else made under that name is refused). */
export const NEXT_MARKER = 'taleart:events-partitioned-next';

/** Months created ahead of the current one. */
export const MONTHS_AHEAD = 3;
/** The watermark of a copy round: rows newer than this are left for a later round or the swap's tail. */
export const WATERMARK_MS = 5 * 60_000;
/** The swap's tail copy starts this much before the watermark (an overlap for late committers). */
export const TAIL_OVERLAP_MS = 10 * 60_000;
/** More rows than this in the swap's tail window abort the swap (another catch-up round follows). */
export const TAIL_MAX_ROWS = 200_000;
export const SWAP_LOCK_TIMEOUT_MS = 5_000;
export const DETACH_LOCK_TIMEOUT_MS = 3_000;
export const BATCH_SIZE = 10_000;
export const STEP_BUDGET_MS = 50_000;
const DAY_MS = 24 * 60 * 60_000;

type Log = (level: 'info' | 'warn' | 'error', message: string) => void;
const noLog: Log = () => undefined;

const COLUMNS = 'id, project_id, zone_id, group_id, tale_id, type, visitor_hash, at, received_at';
const INDEX_BASES = ['analytics_events_zone_at_idx', 'analytics_events_at_idx', 'analytics_events_zone_type_visitor_idx'] as const;

export type EventsLayout = 'missing' | 'plain' | 'partitioned';

/** A calendar month in UTC; `month` is 1 to 12. */
export interface Month {
  year: number;
  month: number;
}

export function monthOf(date: Date): Month {
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1 };
}

export function nextMonth(m: Month): Month {
  return m.month === 12 ? { year: m.year + 1, month: 1 } : { year: m.year, month: m.month + 1 };
}

export function monthsBetween(from: Month, to: Month): Month[] {
  const months: Month[] = [];
  for (let m = from; m.year < to.year || (m.year === to.year && m.month <= to.month); m = nextMonth(m)) months.push(m);
  return months;
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

export function partitionName(m: Month): string {
  return `analytics_events_p${pad(m.year, 4)}${pad(m.month)}`;
}

/** The partition bound literal of a month's first instant, in UTC (written with `+00`, not the session's zone). */
export function monthBound(m: Month): string {
  return `${pad(m.year, 4)}-${pad(m.month)}-01 00:00:00+00`;
}

/** The month a partition name stands for, or null when the name is not one of ours. */
export function monthOfPartition(name: string): Month | null {
  const match = /^analytics_events_p(\d{4})(\d{2})$/.exec(name);
  if (!match) return null;
  const month = Number(match[2]);
  return month >= 1 && month <= 12 ? { year: Number(match[1]), month } : null;
}

/** The first instant after the month, the partition's exclusive upper bound. */
export function monthEnd(m: Month): Date {
  return new Date(`${monthBound(nextMonth(m)).replace(' ', 'T').replace('+00', 'Z')}`);
}

/** The months to keep ahead of `now`: the current month and `ahead` more. */
export function monthsAhead(now: Date, ahead: number = MONTHS_AHEAD): Month[] {
  let last = monthOf(now);
  for (let i = 0; i < ahead; i++) last = nextMonth(last);
  return monthsBetween(monthOf(now), last);
}

function isLockTimeout(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === '55P03';
}

type Row = Record<string, unknown>;

async function rows(db: Db, sql: string, params: unknown[] = []): Promise<Row[]> {
  const result = await db.query(sql, params);
  return (result.rows ?? []) as Row[];
}

/** The shape of the `analytics_events` table, from the catalog (the table itself is not read). */
export async function eventsLayout(db: Db): Promise<EventsLayout> {
  const [row] = await rows(
    db,
    `SELECT to_regclass('${EVENTS_TABLE}') IS NOT NULL AS present,
            EXISTS (SELECT 1 FROM pg_partitioned_table WHERE partrelid = to_regclass('${EVENTS_TABLE}')) AS partitioned`,
  );
  if (!row?.['present']) return 'missing';
  return row['partitioned'] ? 'partitioned' : 'plain';
}

async function tableExists(db: Db, name: string): Promise<boolean> {
  const [row] = await rows(db, 'SELECT to_regclass($1) IS NOT NULL AS present', [name]);
  return row?.['present'] === true;
}

/** The names of the partitions that hang under `parent`. */
export async function listPartitions(db: Db, parent: string): Promise<string[]> {
  const found = await rows(
    db,
    `SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent = to_regclass($1) ORDER BY c.relname`,
    [parent],
  );
  return found.map((r) => String(r['relname']));
}

/**
 * Creates the month partitions of `parent` that do not exist yet. Each one is built as a standalone table and
 * attached (SHARE UPDATE EXCLUSIVE on the parent); rows of that month that landed in the DEFAULT partition are
 * moved in the same transaction. Under `lock_timeout`: a lock that cannot be taken within it fails the call, and
 * the next run tries again. Returns the names it created.
 */
export async function ensureMonthPartitions(
  db: TransactionalDb,
  months: Month[],
  options: { parent?: string; lockTimeoutMs?: number; log?: Log } = {},
): Promise<string[]> {
  const parent = options.parent ?? EVENTS_TABLE;
  const lockTimeoutMs = options.lockTimeoutMs ?? DETACH_LOCK_TIMEOUT_MS;
  const log = options.log ?? noLog;
  const existing = new Set(await listPartitions(db, parent));
  const created: string[] = [];
  for (const m of months) {
    const name = partitionName(m);
    if (existing.has(name)) continue;
    const lo = monthBound(m);
    const hi = monthBound(nextMonth(m));
    let moved = 0;
    await inTransaction(db, async (tx) => {
      await tx.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
      await tx.query(`CREATE TABLE ${name} (LIKE ${parent} INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`);
      if (await tableExists(tx, EVENTS_DEFAULT_PARTITION)) {
        await tx.query(`LOCK TABLE ${EVENTS_DEFAULT_PARTITION} IN ACCESS EXCLUSIVE MODE`);
        const result = await tx.query(
          `WITH moved AS (DELETE FROM ${EVENTS_DEFAULT_PARTITION} WHERE received_at >= $1 AND received_at < $2 RETURNING ${COLUMNS})
           INSERT INTO ${name} (${COLUMNS}) SELECT ${COLUMNS} FROM moved`,
          [lo, hi],
        );
        moved = result.rowCount ?? 0;
      }
      await tx.query(`ALTER TABLE ${parent} ATTACH PARTITION ${name} FOR VALUES FROM ('${lo}') TO ('${hi}')`);
    });
    created.push(name);
    log('info', `Created analytics partition ${name}${moved > 0 ? ` (moved ${moved} row(s) from the default partition)` : ''}`);
  }
  return created;
}

/**
 * Keeps the partitioned table's months ahead and brings the rows of the DEFAULT partition into month partitions
 * (a month's partition missing when they arrived). Rows older than `keepFrom` stay in DEFAULT: the retention
 * deletes them by row. Logs a warning while DEFAULT is not empty. No-op unless the table is partitioned.
 */
export async function maintainEventPartitions(
  db: TransactionalDb,
  options: { now?: Date; ahead?: number; keepDays?: number; log?: Log } = {},
): Promise<{ created: string[]; defaultRows: number }> {
  const now = options.now ?? new Date();
  const log = options.log ?? noLog;
  if ((await eventsLayout(db)) !== 'partitioned') return { created: [], defaultRows: 0 };
  const keepFrom = monthOf(new Date(now.getTime() - (options.keepDays ?? 400) * DAY_MS));
  const wanted = monthsAhead(now, options.ahead);
  const created = await ensureMonthPartitions(db, wanted, { log });
  const [stray] = await rows(
    db,
    `SELECT count(*) AS n, to_char(min(received_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS lo, to_char(max(received_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS hi FROM ${EVENTS_DEFAULT_PARTITION}`,
  );
  let defaultRows = Number(stray?.['n'] ?? 0);
  if (defaultRows > 0) {
    const lo = monthOf(new Date(String(stray?.['lo'])));
    const strayHi = monthOf(new Date(String(stray?.['hi'])));
    // a stray far in the future does not make a run of empty months: at most a year ahead
    const cap = monthsAhead(now, 12).at(-1) ?? monthOf(now);
    const hi = strayHi.year * 12 + strayHi.month > cap.year * 12 + cap.month ? cap : strayHi;
    const from = lo.year * 12 + lo.month < keepFrom.year * 12 + keepFrom.month ? keepFrom : lo;
    created.push(...(await ensureMonthPartitions(db, monthsBetween(from, hi), { log })));
    const [after] = await rows(db, `SELECT count(*) AS n FROM ${EVENTS_DEFAULT_PARTITION}`);
    defaultRows = Number(after?.['n'] ?? 0);
    if (defaultRows > 0) log('warn', `The default analytics partition holds ${defaultRows} row(s) (older than the kept months, or outside the partitions); retention removes the old ones`);
  }
  return { created, defaultRows };
}

// ---------------------------------------------------------------------------------------------------------
// The move

/** Where a backfill step is, for tests to stop it ("kill") at each point, and for the log. */
export type BackfillPoint = 'index' | 'created' | 'batch' | 'caught-up' | 'swap-copied';

export interface BackfillOptions {
  /** Stops starting new batches after this long (the swap is only tried after a finished round). Default 50 s. */
  budgetMs?: number;
  batchSize?: number;
  watermarkMs?: number;
  tailOverlapMs?: number;
  tailMaxRows?: number;
  swapLockTimeoutMs?: number;
  now?: () => Date;
  log?: Log;
  /** Called at each point; a throw there ends the step as a killed process would. */
  onPoint?: (point: BackfillPoint) => void | Promise<void>;
}

export type BackfillState = 'not-needed' | 'copying' | 'swapped' | 'swap-lock-timeout' | 'swap-tail-too-big';

export interface BackfillResult {
  state: BackfillState;
  copied: number;
  message: string;
}

class SwapAbort extends Error {
  constructor(readonly reason: 'tail-too-big') {
    super(`swap aborted: ${reason}`);
  }
}

async function ensureCopyIndex(db: Db, log: Log): Promise<void> {
  const [state] = await rows(db, 'SELECT i.indisvalid FROM pg_index i WHERE i.indexrelid = to_regclass($1)', [COPY_INDEX]);
  if (state && state['indisvalid'] === false) {
    log('warn', `Dropping the invalid index ${COPY_INDEX} left by an interrupted build`);
    await db.query(`DROP INDEX IF EXISTS ${COPY_INDEX}`);
  }
  await db.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${COPY_INDEX} ON ${EVENTS_TABLE} (received_at, id)`);
}

/** The months the new table needs: from the oldest row's month (not older than the retention window) to three ahead. */
async function wantedMonths(db: Db, now: Date): Promise<Month[]> {
  const [oldest] = await rows(db, `SELECT to_char(min(received_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS lo FROM ${EVENTS_TABLE}`);
  const keepFrom = monthOf(new Date(now.getTime() - 431 * DAY_MS));
  const oldestMonth = oldest?.['lo'] ? monthOf(new Date(String(oldest['lo']))) : monthOf(now);
  const firstMonth = oldestMonth.year * 12 + oldestMonth.month < keepFrom.year * 12 + keepFrom.month ? keepFrom : oldestMonth;
  return [...monthsBetween(firstMonth, monthOf(now)), ...monthsAhead(now).slice(1)];
}

/** The DDL of the new parent: the plain table's columns, the key `(id, received_at)`, and the same indexes. */
async function createNextTable(db: TransactionalDb, now: Date, log: Log): Promise<void> {
  const [seq] = await rows(db, `SELECT pg_get_serial_sequence('${EVENTS_TABLE}', 'id') AS name`);
  const sequence = String(seq?.['name'] ?? '');
  if (!/^[\w.]+$/.test(sequence)) throw new Error(`analytics_events.id has no owned sequence (${sequence})`);
  await inTransaction(db, async (tx) => {
    await tx.query(`
      CREATE TABLE ${EVENTS_NEXT_TABLE} (
        id bigint NOT NULL DEFAULT nextval('${sequence}'),
        project_id uuid NOT NULL REFERENCES projects(id),
        zone_id uuid NOT NULL,
        group_id uuid NOT NULL,
        tale_id uuid,
        type text NOT NULL CHECK (type IN ('impression', 'open', 'view', 'click')),
        visitor_hash text NOT NULL CHECK (char_length(visitor_hash) = 64),
        at timestamptz NOT NULL,
        received_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (id, received_at)
      ) PARTITION BY RANGE (received_at)`);
    await tx.query(`COMMENT ON TABLE ${EVENTS_NEXT_TABLE} IS '${NEXT_MARKER}'`);
    await tx.query(`CREATE INDEX analytics_events_zone_at_idx_next ON ${EVENTS_NEXT_TABLE} (zone_id, at)`);
    await tx.query(`CREATE INDEX analytics_events_at_idx_next ON ${EVENTS_NEXT_TABLE} (at)`);
    await tx.query(`CREATE INDEX analytics_events_zone_type_visitor_idx_next ON ${EVENTS_NEXT_TABLE} (zone_id, type, visitor_hash)`);
    await tx.query(`CREATE INDEX analytics_events_received_at_idx_next ON ${EVENTS_NEXT_TABLE} (received_at, id)`);
    await tx.query(`CREATE TABLE ${EVENTS_DEFAULT_PARTITION} PARTITION OF ${EVENTS_NEXT_TABLE} DEFAULT`);
  });
  const created = await ensureMonthPartitions(db, await wantedMonths(db, now), { parent: EVENTS_NEXT_TABLE, log });
  log('info', `Created ${EVENTS_NEXT_TABLE} with ${created.length} month partition(s)`);
}

async function nextIsOurs(db: Db): Promise<boolean> {
  const [row] = await rows(db, 'SELECT obj_description(to_regclass($1), \'pg_class\') AS comment', [EVENTS_NEXT_TABLE]);
  return row?.['comment'] === NEXT_MARKER;
}

/** The copy's resume point: the greatest `(received_at, id)` of the new table, as text (microseconds kept). */
async function copyCursor(db: Db): Promise<{ at: string; id: string }> {
  const [row] = await rows(
    db,
    `SELECT received_at::text AS at, id::text AS id FROM ${EVENTS_NEXT_TABLE} ORDER BY received_at DESC, id DESC LIMIT 1`,
  );
  return row ? { at: String(row['at']), id: String(row['id']) } : { at: '-infinity', id: '0' };
}

/** Copies one batch after `cursor` up to `watermark`; returns how many rows it selected and inserted. */
export async function copyBatch(
  db: Db,
  cursor: { at: string; id: string },
  watermark: string,
  batchSize: number,
): Promise<{ selected: number; inserted: number }> {
  const [row] = await rows(
    db,
    `WITH batch AS (
       SELECT ${COLUMNS} FROM ${EVENTS_TABLE}
        WHERE (received_at, id) > ($1::timestamptz, $2::bigint) AND received_at <= $3::timestamptz
        ORDER BY received_at, id LIMIT $4),
     ins AS (
       INSERT INTO ${EVENTS_NEXT_TABLE} (${COLUMNS}) SELECT ${COLUMNS} FROM batch
       ON CONFLICT (id, received_at) DO NOTHING RETURNING 1)
     SELECT (SELECT count(*) FROM batch) AS selected, (SELECT count(*) FROM ins) AS inserted`,
    [cursor.at, cursor.id, watermark, batchSize],
  );
  return { selected: Number(row?.['selected'] ?? 0), inserted: Number(row?.['inserted'] ?? 0) };
}

type SwapOutcome = { state: 'swapped'; tailRows: number; lockMs: number } | { state: 'swap-lock-timeout' | 'swap-tail-too-big' };

/**
 * The swap, one transaction: lock the old table, copy the tail (rows since the watermark less an overlap),
 * check that every old row of that window is in the new table, rename old to `_old` and new to the final names
 * (tables, key constraint and indexes), and move the sequence's owner. A lock that is not granted within
 * `lock_timeout`, a tail over the cap, or any other failure rolls everything back: the old table stays live.
 */
export async function swapEventTables(
  db: TransactionalDb,
  watermark: string,
  options: Pick<BackfillOptions, 'tailOverlapMs' | 'tailMaxRows' | 'swapLockTimeoutMs' | 'log' | 'onPoint'> = {},
): Promise<SwapOutcome> {
  const overlapMs = options.tailOverlapMs ?? TAIL_OVERLAP_MS;
  const maxRows = options.tailMaxRows ?? TAIL_MAX_ROWS;
  const log = options.log ?? noLog;
  try {
    let tailRows = 0;
    let lockMs = 0;
    await inTransaction(db, async (tx) => {
      await tx.query(`SET LOCAL lock_timeout = '${options.swapLockTimeoutMs ?? SWAP_LOCK_TIMEOUT_MS}ms'`);
      const started = Date.now();
      await tx.query(`LOCK TABLE ${EVENTS_TABLE} IN ACCESS EXCLUSIVE MODE`);
      const [from] = await rows(tx, `SELECT ($1::timestamptz - make_interval(secs => $2))::text AS lo`, [watermark, overlapMs / 1000]);
      const lo = String(from?.['lo']);
      const [window] = await rows(tx, `SELECT count(*) AS n FROM ${EVENTS_TABLE} WHERE received_at >= $1::timestamptz`, [lo]);
      if (Number(window?.['n'] ?? 0) > maxRows) throw new SwapAbort('tail-too-big');
      const inserted = await tx.query(
        `INSERT INTO ${EVENTS_NEXT_TABLE} (${COLUMNS}) SELECT ${COLUMNS} FROM ${EVENTS_TABLE} WHERE received_at >= $1::timestamptz
         ON CONFLICT (id, received_at) DO NOTHING`,
        [lo],
      );
      tailRows = inserted.rowCount ?? 0;
      const [missing] = await rows(
        tx,
        `SELECT count(*) AS n FROM ${EVENTS_TABLE} o WHERE o.received_at >= $1::timestamptz
            AND NOT EXISTS (SELECT 1 FROM ${EVENTS_NEXT_TABLE} n WHERE n.id = o.id AND n.received_at = o.received_at)`,
        [lo],
      );
      if (Number(missing?.['n'] ?? 0) !== 0) throw new Error(`swap check failed: ${String(missing?.['n'])} row(s) of the tail window are not in ${EVENTS_NEXT_TABLE}`);
      await options.onPoint?.('swap-copied');
      await tx.query(`ALTER TABLE ${EVENTS_TABLE} RENAME TO ${EVENTS_OLD_TABLE}`);
      await tx.query(`ALTER TABLE ${EVENTS_OLD_TABLE} RENAME CONSTRAINT analytics_events_pkey TO analytics_events_pkey_old`);
      for (const base of INDEX_BASES) await tx.query(`ALTER INDEX ${base} RENAME TO ${base}_old`);
      await tx.query(`ALTER TABLE ${EVENTS_NEXT_TABLE} RENAME TO ${EVENTS_TABLE}`);
      await tx.query(`ALTER TABLE ${EVENTS_TABLE} RENAME CONSTRAINT analytics_events_next_pkey TO analytics_events_pkey`);
      for (const base of INDEX_BASES) await tx.query(`ALTER INDEX ${base}_next RENAME TO ${base}`);
      await tx.query('ALTER INDEX analytics_events_received_at_idx_next RENAME TO analytics_events_received_at_idx');
      await tx.query(`ALTER SEQUENCE analytics_events_id_seq OWNED BY ${EVENTS_TABLE}.id`);
      await tx.query(`COMMENT ON TABLE ${EVENTS_TABLE} IS NULL`);
      const [stamp] = await rows(tx, 'SELECT now()::text AS at');
      await tx.query(`COMMENT ON TABLE ${EVENTS_OLD_TABLE} IS 'taleart: replaced by the partitioned analytics_events at ${String(stamp?.['at'])}'`);
      lockMs = Date.now() - started;
    });
    log('info', `Swapped analytics_events: tail ${tailRows} row(s), lock held ${lockMs} ms; the old table is ${EVENTS_OLD_TABLE} (drop it when you no longer need it)`);
    return { state: 'swapped', tailRows, lockMs };
  } catch (err) {
    if (err instanceof SwapAbort) {
      log('info', 'Swap not done: more rows than the tail cap since the watermark; another catch-up round follows');
      return { state: 'swap-tail-too-big' };
    }
    if (isLockTimeout(err)) {
      log('info', 'Swap not done: the table lock was not granted in time; retried at the next run');
      return { state: 'swap-lock-timeout' };
    }
    throw err;
  }
}

/**
 * One time-boxed step of the move (the jobs task's `analytics-partitions` job calls it): builds `_next` when it
 * is missing, copies batches until the budget ends or the round is caught up, then tries the swap. Resumes from
 * the new table's greatest key, so a killed or repeated run adds nothing twice. Caller holds the layout lock.
 */
export async function backfillStep(db: TransactionalDb, options: BackfillOptions = {}): Promise<BackfillResult> {
  const log = options.log ?? noLog;
  const clock = options.now ?? (() => new Date());
  const budgetMs = options.budgetMs ?? STEP_BUDGET_MS;
  const batchSize = options.batchSize ?? BATCH_SIZE;
  const point = async (p: BackfillPoint) => options.onPoint?.(p);
  const layout = await eventsLayout(db);
  if (layout !== 'plain') return { state: 'not-needed', copied: 0, message: layout === 'missing' ? 'analytics_events does not exist' : 'analytics_events is already partitioned' };
  const startedAt = Date.now();
  await ensureCopyIndex(db, log);
  await point('index');
  if (!(await tableExists(db, EVENTS_NEXT_TABLE))) {
    await createNextTable(db, clock(), log);
    await point('created');
  } else if (!(await nextIsOurs(db))) {
    throw new Error(`${EVENTS_NEXT_TABLE} exists but was not made by this module; refusing to use it`);
  } else {
    await ensureMonthPartitions(db, await wantedMonths(db, clock()), { parent: EVENTS_NEXT_TABLE, log });
  }
  let copied = 0;
  let lastSwap: BackfillState = 'copying';
  for (;;) {
    const [w] = await rows(db, `SELECT (now() - make_interval(secs => $1))::text AS w`, [(options.watermarkMs ?? WATERMARK_MS) / 1000]);
    const watermark = String(w?.['w']);
    let caughtUp = false;
    let cursor = await copyCursor(db);
    while (Date.now() - startedAt < budgetMs) {
      const result = await copyBatch(db, cursor, watermark, batchSize);
      copied += result.inserted;
      await point('batch');
      if (result.selected < batchSize) {
        caughtUp = true;
        break;
      }
      cursor = await copyCursor(db);
    }
    if (!caughtUp) return { state: lastSwap, copied, message: `Backfill copied ${copied} row(s) so far; it continues at the next run` };
    await point('caught-up');
    const outcome = await swapEventTables(db, watermark, options);
    lastSwap = outcome.state === 'swapped' ? 'copying' : outcome.state;
    if (outcome.state === 'swapped') {
      return { state: 'swapped', copied: copied + outcome.tailRows, message: `Backfill done: ${copied} row(s) copied, ${outcome.tailRows} in the swap's tail, lock held ${outcome.lockMs} ms` };
    }
    if (outcome.state === 'swap-lock-timeout') return { state: outcome.state, copied, message: `Backfill caught up (${copied} row(s)); the swap lock was not granted, retrying at the next run` };
    if (Date.now() - startedAt >= budgetMs) return { state: outcome.state, copied, message: `Backfill copied ${copied} row(s); the tail was too big for the swap, another round follows` };
  }
}

// ---------------------------------------------------------------------------------------------------------
// Checks for tests and operators

export interface MonthTotals {
  month: string;
  rows: number;
  idSum: string;
}

/** Row count and `sum(id)` per month of `received_at` of a table, up to `upTo` (inclusive), for comparing old and new. */
export async function monthTotals(db: Db, table: string, upTo?: string): Promise<MonthTotals[]> {
  if (!/^analytics_events(_old|_next)?$/.test(table)) throw new Error(`not an analytics events table: ${table}`);
  const found = await rows(
    db,
    `SELECT to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM') AS month, count(*) AS n, sum(id)::text AS s
       FROM ${table} WHERE ($1::timestamptz IS NULL OR received_at <= $1::timestamptz) GROUP BY 1 ORDER BY 1`,
    [upTo ?? null],
  );
  return found.map((r) => ({ month: String(r['month']), rows: Number(r['n']), idSum: String(r['s']) }));
}
