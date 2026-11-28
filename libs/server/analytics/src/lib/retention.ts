import { ANALYTICS_RETENTION_DAYS } from '@taleart/contract';
import { inTransaction, type Db, type TransactionalDb } from '@taleart/server-access';
import {
  DETACH_LOCK_TIMEOUT_MS,
  EVENTS_DEFAULT_PARTITION,
  EVENTS_TABLE,
  eventsLayout,
  listPartitions,
  monthEnd,
  monthOfPartition,
} from './partitioning';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes the raw analytics events older than `olderThanDays` (400 by default, the analytics spec's
 * retention), counted from their time. Returns how many it deleted. Run daily by the API process
 * (apps/api main.ts): a missed run only keeps events a little longer.
 */
export async function purgeAnalyticsEvents(
  db: Db,
  olderThanDays: number = ANALYTICS_RETENTION_DAYS,
  now: Date = new Date(),
): Promise<number> {
  if (!Number.isInteger(olderThanDays) || olderThanDays < 1) {
    throw new Error('olderThanDays must be a whole number of days, at least 1');
  }
  const cutoff = new Date(now.getTime() - olderThanDays * DAY_MS);
  const result = await db.query('DELETE FROM analytics_events WHERE at < $1', [cutoff.toISOString()]);
  return result.rowCount ?? 0;
}

export interface PartitionedRetentionResult {
  /** The month partitions dropped, whole. */
  dropped: string[];
  /** Rows deleted one by one from the DEFAULT partition. */
  defaultRowsDeleted: number;
  /** Partitions whose detach lock was not granted after the retries; the next daily run tries them again. */
  skipped: string[];
}

/**
 * Retention for the partitioned shape (story 14.11, EVENT_PARTITIONING): drops every month partition whose
 * upper bound is at or before the cutoff (`now` less `olderThanDays`, counted from `received_at`), then deletes
 * the older rows of the DEFAULT partition one by one. A partition is dropped only when its last row is old
 * enough, so a row lives at least `olderThanDays` and up to about a month longer. The detach is a plain
 * `DETACH PARTITION` under `lock_timeout` (PostgreSQL has no CONCURRENTLY detach with a DEFAULT partition),
 * tried `tries` times, then left to the next run.
 */
export async function purgePartitionedAnalyticsEvents(
  db: TransactionalDb,
  olderThanDays: number = ANALYTICS_RETENTION_DAYS,
  now: Date = new Date(),
  options: { tries?: number; lockTimeoutMs?: number; sleep?: (ms: number) => Promise<void>; log?: (message: string) => void } = {},
): Promise<PartitionedRetentionResult> {
  if (!Number.isInteger(olderThanDays) || olderThanDays < 1) {
    throw new Error('olderThanDays must be a whole number of days, at least 1');
  }
  const cutoff = new Date(now.getTime() - olderThanDays * DAY_MS);
  const tries = options.tries ?? 3;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const result: PartitionedRetentionResult = { dropped: [], defaultRowsDeleted: 0, skipped: [] };
  for (const name of await listPartitions(db, EVENTS_TABLE)) {
    const month = monthOfPartition(name);
    if (!month || monthEnd(month).getTime() > cutoff.getTime()) continue;
    let detached = false;
    for (let attempt = 1; attempt <= tries && !detached; attempt++) {
      try {
        await inTransaction(db, async (tx) => {
          await tx.query(`SET LOCAL lock_timeout = '${options.lockTimeoutMs ?? DETACH_LOCK_TIMEOUT_MS}ms'`);
          await tx.query(`ALTER TABLE ${EVENTS_TABLE} DETACH PARTITION ${name}`);
        });
        detached = true;
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code !== '55P03') throw err;
        options.log?.(`Detaching ${name} waited for a lock (try ${attempt} of ${tries})`);
        if (attempt < tries) await sleep(2_000);
      }
    }
    if (!detached) {
      result.skipped.push(name);
      continue;
    }
    await db.query(`DROP TABLE ${name}`);
    result.dropped.push(name);
  }
  const stray = await db.query(`DELETE FROM ${EVENTS_DEFAULT_PARTITION} WHERE received_at < $1`, [cutoff.toISOString()]);
  result.defaultRowsDeleted = stray.rowCount ?? 0;
  return result;
}

/** Retention for whichever shape the table has: partitions dropped when partitioned, else the plain delete by `at`. */
export async function retainAnalyticsEvents(
  db: TransactionalDb,
  olderThanDays: number = ANALYTICS_RETENTION_DAYS,
  now: Date = new Date(),
  options: Parameters<typeof purgePartitionedAnalyticsEvents>[3] = {},
): Promise<{ layout: 'plain' | 'partitioned'; deleted: number; partitions: PartitionedRetentionResult | null }> {
  if ((await eventsLayout(db)) === 'partitioned') {
    const partitions = await purgePartitionedAnalyticsEvents(db, olderThanDays, now, options);
    return { layout: 'partitioned', deleted: partitions.defaultRowsDeleted, partitions };
  }
  return { layout: 'plain', deleted: await purgeAnalyticsEvents(db, olderThanDays, now), partitions: null };
}
