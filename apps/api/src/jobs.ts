import { ANALYTICS_RETENTION_DAYS } from '@taleart/contract';
import { purgeExpiredLimiterCounters, withClient } from '@taleart/server-access';
import { backfillStep, eventsLayout, maintainEventPartitions, retainAnalyticsEvents } from '@taleart/server-analytics';
import type { MediaStorage } from '@taleart/server-storage';
import { sweepUnusedFontFiles, sweepUnusedProjectMediaFiles, sweepUnusedTaleMediaFiles } from '@taleart/server-tales';
import type { Pool } from 'pg';
import type { ProcessRoles } from './process-roles';
import { logLine } from './http/request-context';

type Log = (level: 'info' | 'warn' | 'error', message: string, err?: unknown) => void;

/** One background job (spine AD-20): its name is also its advisory lock's key. */
export interface Job {
  name: string;
  /** How often it runs after its first run. */
  intervalMs: number;
  /** True: the first run is at start, with no delay (still under the lock). Otherwise it waits a random delay. */
  atStart?: boolean;
  /** The work; the string it returns is logged. */
  run: () => Promise<string | void>;
}

/** The latest the first run of a job comes after start: a fleet starting at once does not all fire together. */
export const FIRST_RUN_MAX_DELAY_MS = 5 * 60_000;

const TRY_LOCK_SQL = "SELECT pg_try_advisory_lock(hashtextextended('taleart:job:' || $1, 0)) AS locked";
const UNLOCK_SQL = "SELECT pg_advisory_unlock(hashtextextended('taleart:job:' || $1, 0))";

/**
 * Runs `body` only when this call takes the job's PostgreSQL advisory lock (a try-lock on its own connection,
 * held for the body's duration). A holder elsewhere, in another process or this one, means `skipped`: the
 * body does not run. The lock goes with the session if the connection dies.
 */
export async function runLocked(pool: Pool, name: string, body: () => Promise<string | void>): Promise<{ ran: boolean; result?: string | void }> {
  return withClient(
    pool,
    async (client) => {
      const { rows } = await client.query<{ locked: boolean }>(TRY_LOCK_SQL, [name]);
      if (!rows[0]?.locked) return { ran: false };
      try {
        return { ran: true, result: await body() };
      } finally {
        if (!client.lost()) await client.query(UNLOCK_SQL, [name]);
      }
    },
    { discardOnError: true },
  );
}

/** Runs a job once under its lock and logs the outcome; never throws. */
export async function runJob(pool: Pool, job: Job, log: Log = logLine): Promise<void> {
  try {
    const outcome = await runLocked(pool, job.name, job.run);
    if (!outcome.ran) log('info', `Job ${job.name} skipped: another instance is running it`);
    else if (typeof outcome.result === 'string' && outcome.result !== '') log('info', outcome.result);
  } catch (err) {
    log('error', `Job ${job.name} failed`, err);
  }
}

/**
 * Schedules each job: its first run after a random delay of at most `firstRunMaxDelayMs`, then every
 * `intervalMs`. Returns a function that stops them. A run still going when the next is due is skipped by
 * the lock (a try-lock from another connection), so runs never overlap.
 */
export function scheduleJobs(
  pool: Pool,
  jobs: Job[],
  options: { log?: Log; firstRunMaxDelayMs?: number } = {},
): () => void {
  const log = options.log ?? logLine;
  const maxDelay = options.firstRunMaxDelayMs ?? FIRST_RUN_MAX_DELAY_MS;
  const timers: NodeJS.Timeout[] = [];
  for (const job of jobs) {
    const first = setTimeout(() => {
      void runJob(pool, job, log);
      const every = setInterval(() => void runJob(pool, job, log), job.intervalMs);
      every.unref();
      timers.push(every);
    }, job.atStart ? 0 : Math.floor(Math.random() * maxDelay));
    first.unref();
    timers.push(first);
  }
  return () => {
    for (const timer of timers) {
      clearTimeout(timer);
      clearInterval(timer);
    }
  };
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** The advisory lock the partition maintenance, the table move and the retention share: they never run together. */
export const LAYOUT_LOCK = 'analytics-layout';

/**
 * Runs `body` under the layout lock. With `waitMs` it tries again every 2 s until then (the retention waits for the
 * gaps between the move's time-boxed steps); without, a busy lock means `undefined` and nothing is logged.
 */
async function withLayoutLock(pool: Pool, body: () => Promise<string | void>, waitMs = 0): Promise<string | void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const outcome = await runLocked(pool, LAYOUT_LOCK, body);
    if (outcome.ran) return outcome.result;
    if (Date.now() >= deadline) return waitMs > 0 ? 'Skipped: the analytics table layout is being changed by another run; retried at the next run' : undefined;
    await new Promise((done) => setTimeout(done, 2_000));
  }
}

/**
 * Job `analytics-partitions` (story 14.11). On a partitioned table it keeps the months ahead and brings
 * strays out of the DEFAULT partition, once a day. With EVENT_PARTITIONING=on and a plain table it runs one
 * time-boxed step of the move at each run (every minute while `on`, so a long copy goes on across runs; a run
 * with nothing to do reads only the catalog). With `off` and a plain table it touches nothing.
 */
export function partitionsJob(pool: Pool, roles: Pick<ProcessRoles, 'eventPartitioning'>, log: Log = logLine): Job {
  const on = roles.eventPartitioning === 'on';
  let lastMaintenance = 0;
  return {
    name: 'analytics-partitions',
    atStart: true,
    intervalMs: on ? 60_000 : DAY_MS,
    run: () =>
      withLayoutLock(pool, async () => {
        const layout = await eventsLayout(pool);
        if (layout === 'plain') {
          if (!on) return undefined;
          const result = await backfillStep(pool, { log });
          return result.message;
        }
        if (layout !== 'partitioned' || Date.now() - lastMaintenance < DAY_MS - 60_000) return undefined;
        const { created, defaultRows } = await maintainEventPartitions(pool, { log });
        lastMaintenance = Date.now();
        return created.length > 0 || defaultRows > 0 ? `Analytics partitions: created ${created.length}, default partition holds ${defaultRows} row(s)` : undefined;
      }),
  };
}

/**
 * The background jobs of a process (AD-20): analytics retention daily, and the three orphan-file sweepers
 * every TALEART_SWEEP_INTERVAL_HOURS unless TALEART_SWEEP is `off`, and with LIMITER_STORE=postgres the hourly delete of ended limiter counters. In `dry-run` (the default) a sweeper only
 * logs how many files it would remove; in `on` it removes them. Empty when jobs are off.
 */
export function backgroundJobs(
  pool: Pool,
  storage: MediaStorage,
  roles: ProcessRoles,
  options: { limiterStore?: 'memory' | 'postgres' } = {},
): Job[] {
  if (!roles.jobs) return [];
  const jobs: Job[] = [
    {
      name: 'analytics-retention',
      atStart: true,
      intervalMs: DAY_MS,
      run: () =>
        withLayoutLock(pool, async () => {
          const outcome = await retainAnalyticsEvents(pool, ANALYTICS_RETENTION_DAYS);
          if (outcome.partitions) {
            const { dropped, skipped, defaultRowsDeleted } = outcome.partitions;
            const parts = [
              dropped.length > 0 ? `dropped ${dropped.length} partition(s) (${dropped.join(', ')})` : '',
              defaultRowsDeleted > 0 ? `deleted ${defaultRowsDeleted} default-partition row(s)` : '',
              skipped.length > 0 ? `could not detach ${skipped.join(', ')} (lock), retried tomorrow` : '',
            ].filter(Boolean);
            return parts.length > 0 ? `Analytics retention (partitioned, ${ANALYTICS_RETENTION_DAYS} days): ${parts.join('; ')}` : undefined;
          }
          return outcome.deleted > 0 ? `Deleted ${outcome.deleted} analytics event(s) older than ${ANALYTICS_RETENTION_DAYS} days` : undefined;
        }, 3 * 60_000),
    },
    partitionsJob(pool, roles),
  ];
  // With LIMITER_STORE=postgres, counters whose window has ended are deleted hourly (AD-21).
  if (options.limiterStore === 'postgres') {
    jobs.push({
      name: 'limiter-counters-expiry',
      intervalMs: HOUR_MS,
      run: async () => {
        const deleted = await purgeExpiredLimiterCounters(pool);
        return deleted > 0 ? `Deleted ${deleted} expired limiter counter(s)` : undefined;
      },
    });
  }
  if (roles.sweep === 'off') return jobs;
  const dryRun = roles.sweep === 'dry-run';
  const sweepers: Array<{ name: string; what: string; sweep: (options: { dryRun: boolean }) => Promise<number> }> = [
    { name: 'sweep-tale-media', what: 'tale media file(s)', sweep: (o) => sweepUnusedTaleMediaFiles(pool, storage, Date.now(), o) },
    { name: 'sweep-project-media', what: 'project media file(s)', sweep: (o) => sweepUnusedProjectMediaFiles(pool, storage, Date.now(), o) },
    { name: 'sweep-fonts', what: 'font file(s)', sweep: (o) => sweepUnusedFontFiles(pool, storage, Date.now(), o) },
  ];
  for (const { name, what, sweep } of sweepers) {
    jobs.push({
      name,
      intervalMs: roles.sweepIntervalHours * HOUR_MS,
      run: async () => {
        const count = await sweep({ dryRun });
        return dryRun ?
            `Sweep dry run: ${count} orphan ${what} would be removed (TALEART_SWEEP=on removes them)`
          : `Swept ${count} orphan ${what}`;
      },
    });
  }
  return jobs;
}
