import type { TransactionalDb } from '@taleart/server-access';
import {
  backfillStep,
  copyBatch,
  ensureMonthPartitions,
  eventsLayout,
  maintainEventPartitions,
  monthBound,
  monthEnd,
  monthOfPartition,
  monthsAhead,
  monthsBetween,
  monthTotals,
  partitionName,
} from './partitioning';

type Handler = (sql: string, params?: unknown[]) => { rows?: Record<string, unknown>[]; rowCount?: number } | undefined;

/** A fake database: every query is recorded; `handler` answers the ones a test cares about. */
function fakeDb(handler: Handler = () => undefined) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
    return handler(sql, params) ?? { rows: [], rowCount: 0 };
  });
  const client = { query, release: vi.fn(), on: vi.fn(), off: vi.fn() };
  const db = { query, connect: vi.fn(async () => client) } as unknown as TransactionalDb;
  return { db, calls, texts: () => calls.map((c) => c.sql) };
}

describe('month arithmetic (UTC)', () => {
  it('names partitions and writes bounds with +00', () => {
    expect(partitionName({ year: 2026, month: 3 })).toBe('analytics_events_p202603');
    expect(monthBound({ year: 2026, month: 3 })).toBe('2026-03-01 00:00:00+00');
    expect(monthBound({ year: 2026, month: 13 - 1 })).toBe('2026-12-01 00:00:00+00');
    expect(monthEnd({ year: 2026, month: 12 }).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(monthEnd({ year: 2026, month: 2 }).toISOString()).toBe('2026-03-01T00:00:00.000Z');
  });

  it('reads a partition name back, and refuses other names', () => {
    expect(monthOfPartition('analytics_events_p202611')).toEqual({ year: 2026, month: 11 });
    for (const name of ['analytics_events_default', 'analytics_events_p202613', 'analytics_events_p20261', 'events_p202611']) {
      expect(monthOfPartition(name)).toBeNull();
    }
  });

  it('lists months across a year end, and the current month plus three ahead', () => {
    expect(monthsBetween({ year: 2026, month: 11 }, { year: 2027, month: 2 }).map(partitionName)).toEqual([
      'analytics_events_p202611',
      'analytics_events_p202612',
      'analytics_events_p202701',
      'analytics_events_p202702',
    ]);
    expect(monthsAhead(new Date('2026-11-28T10:00:00Z')).map(partitionName)).toEqual([
      'analytics_events_p202611',
      'analytics_events_p202612',
      'analytics_events_p202701',
      'analytics_events_p202702',
    ]);
  });
});

describe('eventsLayout', () => {
  it.each([
    [{ present: false, partitioned: false }, 'missing'],
    [{ present: true, partitioned: false }, 'plain'],
    [{ present: true, partitioned: true }, 'partitioned'],
  ])('reads the catalog: %j is %s', async (row, layout) => {
    const { db, texts } = fakeDb(() => ({ rows: [row] }));
    expect(await eventsLayout(db)).toBe(layout);
    expect(texts()[0]).toContain('pg_partitioned_table');
    expect(texts()[0]).not.toMatch(/FROM analytics_events\b/);
  });
});

describe('ensureMonthPartitions', () => {
  it('builds a missing month standalone, moves its DEFAULT rows and attaches it, under lock_timeout', async () => {
    const { db, texts } = fakeDb((sql) => {
      if (sql.includes('pg_inherits')) return { rows: [{ relname: 'analytics_events_p202611' }] };
      if (sql.includes('to_regclass')) return { rows: [{ present: true }] };
      if (sql.includes('WITH moved')) return { rowCount: 4 };
      return undefined;
    });
    const created = await ensureMonthPartitions(db, monthsBetween({ year: 2026, month: 11 }, { year: 2026, month: 12 }), {});
    expect(created).toEqual(['analytics_events_p202612']);
    const sql = texts();
    const at = (needle: string) => sql.findIndex((s) => s.includes(needle));
    expect(sql[at('SET LOCAL lock_timeout')]).toBe("SET LOCAL lock_timeout = '3000ms'");
    expect(at('CREATE TABLE analytics_events_p202612 (LIKE analytics_events')).toBeGreaterThan(at('BEGIN'));
    expect(at('LOCK TABLE analytics_events_default IN ACCESS EXCLUSIVE')).toBeGreaterThan(at('CREATE TABLE'));
    expect(at('WITH moved AS (DELETE FROM analytics_events_default')).toBeGreaterThan(at('LOCK TABLE'));
    expect(sql[at('ATTACH PARTITION')]).toBe("ALTER TABLE analytics_events ATTACH PARTITION analytics_events_p202612 FOR VALUES FROM ('2026-12-01 00:00:00+00') TO ('2027-01-01 00:00:00+00')");
    expect(sql.at(-1)).toBe('COMMIT');
  });

  it('rolls back and creates nothing when a statement fails', async () => {
    const { db, texts } = fakeDb((sql) => {
      if (sql.includes('ATTACH')) throw Object.assign(new Error('lock timeout'), { code: '55P03' });
      return undefined;
    });
    await expect(ensureMonthPartitions(db, [{ year: 2026, month: 12 }], {})).rejects.toThrow('lock timeout');
    expect(texts().at(-1)).toBe('ROLLBACK');
  });
});

describe('maintainEventPartitions', () => {
  it('does nothing and reads only the catalog on a plain table', async () => {
    const { db, texts } = fakeDb(() => ({ rows: [{ present: true, partitioned: false }] }));
    expect(await maintainEventPartitions(db)).toEqual({ created: [], defaultRows: 0 });
    expect(texts()).toHaveLength(1);
  });
});

describe('copyBatch', () => {
  it('walks (received_at, id) after the cursor up to the watermark, with ON CONFLICT DO NOTHING', async () => {
    const { db, calls } = fakeDb(() => ({ rows: [{ selected: '10', inserted: '7' }] }));
    const result = await copyBatch(db, { at: '2026-11-01 10:00:00.123456+00', id: '42' }, '2026-11-28 10:00:00+00', 500);
    expect(result).toEqual({ selected: 10, inserted: 7 });
    expect(calls[0]?.sql).toContain('(received_at, id) > ($1::timestamptz, $2::bigint) AND received_at <= $3::timestamptz');
    expect(calls[0]?.sql).toContain('ORDER BY received_at, id LIMIT $4');
    expect(calls[0]?.sql).toContain('ON CONFLICT (id, received_at) DO NOTHING');
    // the cursor goes as text, so the microseconds of a timestamp are not cut to milliseconds
    expect(calls[0]?.params).toEqual(['2026-11-01 10:00:00.123456+00', '42', '2026-11-28 10:00:00+00', 500]);
  });
});

describe('backfillStep', () => {
  it('does nothing when the table is already partitioned or missing', async () => {
    for (const [row, text] of [
      [{ present: true, partitioned: true }, /already partitioned/],
      [{ present: false, partitioned: false }, /does not exist/],
    ] as const) {
      const { db, texts } = fakeDb(() => ({ rows: [row] }));
      const result = await backfillStep(db);
      expect(result.state).toBe('not-needed');
      expect(result.message).toMatch(text);
      expect(texts()).toHaveLength(1);
    }
  });

  it('refuses a table named analytics_events_next that it did not make', async () => {
    const { db } = fakeDb((sql) => {
      if (sql.includes('pg_partitioned_table')) return { rows: [{ present: true, partitioned: false }] };
      if (sql.includes('indisvalid')) return { rows: [] };
      if (sql.includes('obj_description')) return { rows: [{ comment: 'someone else' }] };
      return { rows: [{ present: true }] };
    });
    await expect(backfillStep(db)).rejects.toThrow(/not made by this module/);
  });
});

describe('monthTotals', () => {
  it('reads only the module tables', async () => {
    const { db } = fakeDb(() => ({ rows: [{ month: '2026-11', n: '3', s: '12' }] }));
    expect(await monthTotals(db, 'analytics_events')).toEqual([{ month: '2026-11', rows: 3, idSum: '12' }]);
    await expect(monthTotals(db, 'users')).rejects.toThrow(/not an analytics events table/);
  });
});
