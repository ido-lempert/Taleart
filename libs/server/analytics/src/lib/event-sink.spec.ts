import type { Db } from '@taleart/server-access';
import { BufferedEventSink, DirectEventSink, EventBufferFullError, eventSinkFromEnv } from './event-sink';

const zoneTaleTargets = vi.hoisted(() => vi.fn());
vi.mock('@taleart/server-tales', () => ({ zoneTaleTargets }));

const projectId = '00000000-0000-4000-8000-000000000001';
const zoneId = '00000000-0000-4000-8000-000000000002';
const groupId = '00000000-0000-4000-8000-0000000000a1';
const taleId = '00000000-0000-4000-8000-0000000000b1';
const visitorId = '0f0e0d0c-0b0a-4908-8706-050403020100';
const now = new Date('2026-10-29T12:00:00.000Z');
const at = '2026-10-29T11:00:00.000Z';
const impression = { type: 'impression', groupId, at };
const view = { type: 'view', groupId, taleId, at };

function request(events: unknown[]) {
  return { projectId, zoneId, visitorId, events, now };
}

function fakeDb(fail = false) {
  const query = vi.fn(async () => {
    if (fail) throw new Error('database down');
    return { rows: [], rowCount: 0 };
  });
  return { db: { query } as unknown as Db, query };
}

beforeEach(() => {
  zoneTaleTargets.mockReset();
  zoneTaleTargets.mockResolvedValue({ placedGroupIds: new Set([groupId]), taleGroupIds: new Map([[taleId, groupId]]) });
});

describe('DirectEventSink', () => {
  it('inserts the kept events before it answers, as before', async () => {
    const { db, query } = fakeDb();
    const sink = new DirectEventSink(db);
    expect(await sink.record(request([impression, view, { ...impression, type: 'nope' }]))).toEqual({ accepted: 2, dropped: 1 });
    expect(query).toHaveBeenCalledTimes(1);
    await sink.close();
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('BufferedEventSink', () => {
  const options = { maxPending: 5, batchSize: 3, flushIntervalMs: 1000 };

  afterEach(() => {
    vi.useRealTimers();
  });

  it('answers with the same counts but writes nothing until a flush', async () => {
    const { db, query } = fakeDb();
    const sink = new BufferedEventSink(db, options);
    expect(await sink.record(request([impression, view, { ...impression, type: 'nope' }]))).toEqual({ accepted: 2, dropped: 1 });
    expect(query).not.toHaveBeenCalled();
    expect(sink.pending).toBe(2);
    await sink.flush();
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toMatch(/INSERT INTO analytics_events/);
    expect(params[0]).toEqual([projectId, projectId]);
    expect(params[1]).toEqual([zoneId, zoneId]);
    expect(params[2]).toEqual([groupId, groupId]);
    expect(params[3]).toEqual([null, taleId]);
    expect(params[4]).toEqual(['impression', 'view']);
    expect((params[5] as string[])[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(params)).not.toContain(visitorId);
    expect(sink.pending).toBe(0);
    await sink.close();
  });

  it('flushes at once when a batch is full, in batches of at most the batch size', async () => {
    const { db, query } = fakeDb();
    const sink = new BufferedEventSink(db, options);
    await sink.record(request([impression, impression]));
    expect(query).not.toHaveBeenCalled();
    await sink.record(request([impression, impression]));
    await sink.flush();
    expect(query.mock.calls.map((call) => ((call as unknown[])[1] as unknown[][])[0]?.length)).toEqual([3, 1]);
    await sink.close();
  });

  it('flushes by time', async () => {
    vi.useFakeTimers();
    const { db, query } = fakeDb();
    const sink = new BufferedEventSink(db, options);
    await sink.record(request([impression]));
    expect(query).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(query).toHaveBeenCalledTimes(1);
    await sink.close();
  });

  it('refuses a request that would pass the bound, stores nothing of it, and takes events again after a flush', async () => {
    const { db, query } = fakeDb();
    const sink = new BufferedEventSink(db, { ...options, batchSize: 100 });
    await sink.record(request([impression, impression, impression, impression]));
    await expect(sink.record(request([impression, impression]))).rejects.toMatchObject({
      name: 'EventBufferFullError',
      retryAfterSeconds: 1,
    });
    expect(sink.pending).toBe(4);
    await sink.record(request([impression]));
    await expect(sink.record(request([impression]))).rejects.toBeInstanceOf(EventBufferFullError);
    await sink.flush();
    expect(await sink.record(request([impression]))).toEqual({ accepted: 1, dropped: 0 });
    expect(query).toHaveBeenCalledTimes(1);
    await sink.close();
  });

  it('keeps events being written inside the bound', async () => {
    let release: () => void = () => undefined;
    const query = vi.fn(() => new Promise((resolve) => (release = () => resolve({ rows: [], rowCount: 0 }))));
    const sink = new BufferedEventSink({ query } as unknown as Db, { ...options, maxPending: 3, batchSize: 3 });
    await sink.record(request([impression, impression, impression]));
    expect(sink.pending).toBe(3);
    await expect(sink.record(request([impression]))).rejects.toBeInstanceOf(EventBufferFullError);
    release();
    await sink.flush();
    expect(sink.pending).toBe(0);
    await sink.close();
  });

  it('tries a failed write again, then gives the events up and says so', async () => {
    const { db, query } = fakeDb(true);
    const log = vi.fn();
    const sink = new BufferedEventSink(db, { ...options, log });
    await sink.record(request([impression]));
    await sink.flush();
    expect(sink.pending).toBe(1);
    await sink.flush();
    await sink.flush();
    expect(query).toHaveBeenCalledTimes(3);
    expect(sink.pending).toBe(0);
    expect(log).toHaveBeenCalledWith('error', expect.stringContaining('Dropped 1 analytics event'), expect.any(Error));
    await sink.close();
  });

  it('writes what is pending on close, then refuses new events', async () => {
    const { db, query } = fakeDb();
    const sink = new BufferedEventSink(db, options);
    await sink.record(request([impression, view]));
    await sink.close();
    expect(query).toHaveBeenCalledTimes(1);
    expect(sink.pending).toBe(0);
    await expect(sink.record(request([impression]))).rejects.toBeInstanceOf(EventBufferFullError);
  });

  it('does not write for a request with no valid event', async () => {
    const { db, query } = fakeDb();
    const sink = new BufferedEventSink(db, options);
    expect(await sink.record(request([{ type: 'nope' }]))).toEqual({ accepted: 0, dropped: 1 });
    await sink.close();
    expect(query).not.toHaveBeenCalled();
  });
});

describe('eventSinkFromEnv', () => {
  const { db } = fakeDb();

  it('is direct when unset or empty, and buffered when named', async () => {
    expect(eventSinkFromEnv(db, {})).toBeInstanceOf(DirectEventSink);
    expect(eventSinkFromEnv(db, { EVENT_SINK: '' })).toBeInstanceOf(DirectEventSink);
    const sink = eventSinkFromEnv(db, { EVENT_SINK: 'buffered', EVENT_BUFFER_MAX: '20', EVENT_BATCH_SIZE: '50' });
    expect(sink).toBeInstanceOf(BufferedEventSink);
    await sink.close();
  });

  it('refuses an unknown adapter', () => {
    expect(() => eventSinkFromEnv(db, { EVENT_SINK: 'queue' })).toThrow(/EVENT_SINK must be one of direct, buffered/);
  });
});
