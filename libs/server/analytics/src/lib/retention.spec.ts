import type { Db, TransactionalDb } from '@taleart/server-access';
import { purgeAnalyticsEvents, purgePartitionedAnalyticsEvents, retainAnalyticsEvents } from './retention';

const DAY = 24 * 60 * 60 * 1000;

describe('purgeAnalyticsEvents', () => {
  it('deletes events older than 400 days by default, counted from now', async () => {
    const query = vi.fn(async () => ({ rowCount: 3 }));
    const now = new Date('2026-10-29T12:00:00.000Z');
    const deleted = await purgeAnalyticsEvents({ query } as unknown as Db, undefined, now);
    expect(deleted).toBe(3);
    expect(query).toHaveBeenCalledWith('DELETE FROM analytics_events WHERE at < $1', [
      new Date(now.getTime() - 400 * DAY).toISOString(),
    ]);
  });

  it('takes the number of days it is given', async () => {
    const query = vi.fn(async () => ({ rowCount: null }));
    const now = new Date('2026-10-29T12:00:00.000Z');
    expect(await purgeAnalyticsEvents({ query } as unknown as Db, 30, now)).toBe(0);
    expect(query.mock.calls[0]?.[1]).toEqual([new Date(now.getTime() - 30 * DAY).toISOString()]);
  });

  it('refuses a number of days that is not a whole number of at least 1', async () => {
    const query = vi.fn();
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      await expect(purgeAnalyticsEvents({ query } as unknown as Db, bad)).rejects.toThrow(/olderThanDays/);
    }
    expect(query).not.toHaveBeenCalled();
  });
});

function fakeDb(rowsFor: (sql: string) => Record<string, unknown>[] | undefined, failDetach = 0) {
  const calls: string[] = [];
  let detachFailures = failDetach;
  const query = vi.fn(async (sql: string) => {
    calls.push(sql.replace(/\s+/g, ' ').trim());
    if (sql.includes('DETACH') && detachFailures-- > 0) throw Object.assign(new Error('lock timeout'), { code: '55P03' });
    return { rows: rowsFor(sql) ?? [], rowCount: sql.startsWith('DELETE') ? 2 : 0 };
  });
  const client = { query, release: vi.fn(), on: vi.fn(), off: vi.fn() };
  return { db: { query, connect: async () => client } as unknown as TransactionalDb, calls };
}
const partitions = (...names: string[]) => (sql: string) => (sql.includes('pg_inherits') ? names.map((relname) => ({ relname })) : undefined);

describe('purgePartitionedAnalyticsEvents', () => {
  const now = new Date('2026-11-28T12:00:00.000Z');

  it('drops only the partitions whose upper bound is at or before now less 400 days, then deletes old DEFAULT rows', async () => {
    // the cutoff is 2025-10-24: October 2025 ends after it, September 2025 ends before it
    const { db, calls } = fakeDb(partitions('analytics_events_p202508', 'analytics_events_p202509', 'analytics_events_p202510', 'analytics_events_p202611', 'analytics_events_default'));
    const result = await purgePartitionedAnalyticsEvents(db, undefined, now);
    expect(result.dropped).toEqual(['analytics_events_p202508', 'analytics_events_p202509']);
    expect(calls.filter((c) => c.startsWith('ALTER TABLE'))).toEqual([
      'ALTER TABLE analytics_events DETACH PARTITION analytics_events_p202508',
      'ALTER TABLE analytics_events DETACH PARTITION analytics_events_p202509',
    ]);
    expect(calls).toContain("SET LOCAL lock_timeout = '3000ms'");
    expect(calls).toContain('DROP TABLE analytics_events_p202509');
    expect(calls.at(-1)).toBe('DELETE FROM analytics_events_default WHERE received_at < $1');
    expect(result.defaultRowsDeleted).toBe(2);
  });

  it('retries a detach that waits for a lock, then skips the partition to the next run', async () => {
    const sleep = vi.fn(async () => undefined);
    const retried = fakeDb(partitions('analytics_events_p202508'), 2);
    expect((await purgePartitionedAnalyticsEvents(retried.db, 400, now, { sleep })).dropped).toEqual(['analytics_events_p202508']);
    const stuck = fakeDb(partitions('analytics_events_p202508'), 99);
    const skipped = await purgePartitionedAnalyticsEvents(stuck.db, 400, now, { sleep });
    expect(skipped).toMatchObject({ dropped: [], skipped: ['analytics_events_p202508'] });
    expect(stuck.calls.filter((c) => c.includes('DETACH'))).toHaveLength(3);
    expect(stuck.calls).not.toContain('DROP TABLE analytics_events_p202508');
  });

  it('refuses a number of days under 1', async () => {
    const { db, calls } = fakeDb(() => undefined);
    await expect(purgePartitionedAnalyticsEvents(db, 0)).rejects.toThrow(/olderThanDays/);
    expect(calls).toEqual([]);
  });
});

describe('retainAnalyticsEvents', () => {
  it('runs the plain delete by `at` on a plain table', async () => {
    const { db, calls } = fakeDb((sql) => (sql.includes('pg_partitioned_table') ? [{ present: true, partitioned: false }] : undefined));
    const out = await retainAnalyticsEvents(db, 400, new Date('2026-10-29T12:00:00.000Z'));
    expect(out).toMatchObject({ layout: 'plain', deleted: 2, partitions: null });
    expect(calls.at(-1)).toBe('DELETE FROM analytics_events WHERE at < $1');
  });

  it('drops partitions on a partitioned table and never deletes by `at`', async () => {
    const { db, calls } = fakeDb((sql) =>
      sql.includes('pg_partitioned_table') ? [{ present: true, partitioned: true }] : sql.includes('pg_inherits') ? [] : undefined,
    );
    const out = await retainAnalyticsEvents(db);
    expect(out.layout).toBe('partitioned');
    expect(calls.some((c) => c.includes('WHERE at <'))).toBe(false);
  });
});
