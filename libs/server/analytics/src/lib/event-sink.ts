import type { Db } from '@taleart/server-access';
import {
  recordAnalyticsEvents,
  validateAnalyticsEvents,
  type AcceptedEvent,
  type AnalyticsIngest,
  type AnalyticsIngestResult,
} from './ingest';
import { visitorHash } from './visitor';

/**
 * Where an ingest request's events are written (spine AD-24). The module asks this port; the Delivery
 * API never knows which adapter it got. An event's names and meaning are the same on every adapter (AD-10).
 */
export interface EventSink {
  /** Checks and takes one request's events. Resolves with the kept and dropped counts; may throw {@link EventBufferFullError}. */
  record(input: AnalyticsIngest): Promise<AnalyticsIngestResult>;
  /** Writes every event taken so far. A direct sink has none pending. */
  flush(): Promise<void>;
  /** Stops any timer and flushes what is pending: for graceful shutdown (SIGTERM). */
  close(): Promise<void>;
}

/** The buffered sink holds `EVENT_BUFFER_MAX` events and refuses more: the API answers 503 with `Retry-After`. */
export class EventBufferFullError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('The event buffer is full');
    this.name = 'EventBufferFullError';
  }
}

/** Today's behaviour: each request's kept events are inserted at once, in one statement, before the answer. */
export class DirectEventSink implements EventSink {
  constructor(private readonly db: Db) {}

  record(input: AnalyticsIngest): Promise<AnalyticsIngestResult> {
    return recordAnalyticsEvents(this.db, input);
  }

  async flush(): Promise<void> {
    // Nothing is held back.
  }

  async close(): Promise<void> {
    // Nothing is held back.
  }
}

export interface BufferedEventSinkOptions {
  /** The most events held at once (waiting or being written); a request that would pass it is refused. */
  maxPending: number;
  /** The most events one INSERT writes; reaching it starts a flush at once. */
  batchSize: number;
  /** A flush at least this often (ms) while events wait. */
  flushIntervalMs: number;
  /** Told of a write that failed (it is tried again) or gave up (its events are lost). */
  log?: (level: 'warn' | 'error', message: string, err?: unknown) => void;
}

/** How many times a batch is written before its events are given up. */
const MAX_WRITE_ATTEMPTS = 3;

interface PendingEvent {
  projectId: string;
  zoneId: string;
  visitor: string;
  event: AcceptedEvent;
  attempts: number;
}

/**
 * Batches events in process and writes them by size or time (spine AD-24). A request is still checked
 * against the database before it is answered (group and tale placement), but its events are written
 * later, many requests per INSERT.
 *
 * Loss bound: an event is answered 202 before it is stored. A hard kill (SIGKILL, power loss, an
 * out-of-memory kill) loses the events not yet written: at most `maxPending`, and those no older than
 * `flushIntervalMs` plus the time of one write while the database answers. A write that keeps failing keeps
 * its events for {@link MAX_WRITE_ATTEMPTS} tries, then drops them. SIGTERM and a normal stop lose none
 * ({@link BufferedEventSink.close}).
 */
export class BufferedEventSink implements EventSink {
  private queue: PendingEvent[] = [];
  /** Events taken out of the queue by a write in progress; they still count against the bound. */
  private writing = 0;
  private running: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null;
  private closed = false;

  constructor(
    private readonly db: Db,
    private readonly options: BufferedEventSinkOptions,
  ) {
    this.timer = setInterval(() => void this.flush(), options.flushIntervalMs);
    this.timer.unref();
  }

  /** The events held now, waiting or being written. */
  get pending(): number {
    return this.queue.length + this.writing;
  }

  private get retryAfterSeconds(): number {
    return Math.max(1, Math.ceil(this.options.flushIntervalMs / 1000));
  }

  async record(input: AnalyticsIngest): Promise<AnalyticsIngestResult> {
    if (this.closed || this.pending >= this.options.maxPending) throw new EventBufferFullError(this.retryAfterSeconds);
    const kept = await validateAnalyticsEvents(this.db, input);
    // Checked again after the read: other requests may have filled the buffer meanwhile.
    if (this.closed || this.pending + kept.length > this.options.maxPending) {
      throw new EventBufferFullError(this.retryAfterSeconds);
    }
    const visitor = visitorHash(input.projectId, input.visitorId);
    for (const event of kept) {
      this.queue.push({ projectId: input.projectId, zoneId: input.zoneId, visitor, event, attempts: 0 });
    }
    if (this.queue.length >= this.options.batchSize) void this.flush();
    return { accepted: kept.length, dropped: input.events.length - kept.length };
  }

  /** Writes the queue in batches; calls while a flush runs wait for it and then write what arrived since. */
  flush(): Promise<void> {
    const next = (this.running ?? Promise.resolve()).catch(() => undefined).then(() => this.drain());
    const tracked = next.finally(() => {
      if (this.running === tracked) this.running = null;
    });
    this.running = tracked;
    return tracked;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    // A batch that fails is tried again here, up to its attempts.
    for (let round = 0; round < MAX_WRITE_ATTEMPTS && this.queue.length > 0; round += 1) await this.flush();
    if (this.queue.length > 0) {
      this.options.log?.('error', `Shutting down with ${this.queue.length} analytics event(s) not written`);
    }
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.options.batchSize);
      this.writing = batch.length;
      try {
        await this.write(batch);
      } catch (err) {
        const retry = batch.filter((item) => item.attempts + 1 < MAX_WRITE_ATTEMPTS).map((item) => ({ ...item, attempts: item.attempts + 1 }));
        const lost = batch.length - retry.length;
        this.queue.unshift(...retry);
        if (lost > 0) this.options.log?.('error', `Dropped ${lost} analytics event(s) after ${MAX_WRITE_ATTEMPTS} failed writes`, err);
        else this.options.log?.('warn', `Writing ${batch.length} analytics event(s) failed; trying again`, err);
        return;
      } finally {
        this.writing = 0;
      }
    }
  }

  private async write(batch: PendingEvent[]): Promise<void> {
    await this.db.query(
      `INSERT INTO analytics_events (project_id, zone_id, group_id, tale_id, type, visitor_hash, at)
       SELECT e.project_id, e.zone_id, e.group_id, e.tale_id, e.type, e.visitor_hash, e.at
       FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::text[], $6::text[], $7::timestamptz[])
         AS e(project_id, zone_id, group_id, tale_id, type, visitor_hash, at)`,
      [
        batch.map((item) => item.projectId),
        batch.map((item) => item.zoneId),
        batch.map((item) => item.event.groupId),
        batch.map((item) => item.event.taleId),
        batch.map((item) => item.event.type),
        batch.map((item) => item.visitor),
        batch.map((item) => item.event.at.toISOString()),
      ],
    );
  }
}

/** The adapter names of `EVENT_SINK`. */
export const EVENT_SINK_KINDS = ['direct', 'buffered'] as const;

export const DEFAULT_EVENT_BUFFER_MAX = 10_000;
export const DEFAULT_EVENT_BATCH_SIZE = 500;
export const DEFAULT_EVENT_FLUSH_INTERVAL_MS = 1000;

/** The sink the environment names (`EVENT_SINK`, `EVENT_BUFFER_MAX`, `EVENT_BATCH_SIZE`, `EVENT_FLUSH_INTERVAL_MS`); direct when unset. */
export function eventSinkFromEnv(
  db: Db,
  env: Record<string, string | undefined>,
  log?: BufferedEventSinkOptions['log'],
): EventSink {
  const kind = env['EVENT_SINK'] || 'direct';
  if (kind === 'direct') return new DirectEventSink(db);
  if (kind !== 'buffered') throw new Error(`EVENT_SINK must be one of ${EVENT_SINK_KINDS.join(', ')}, not ${JSON.stringify(kind)}`);
  const whole = (value: string | undefined, fallback: number) => (value ? Number(value) : fallback);
  const maxPending = whole(env['EVENT_BUFFER_MAX'], DEFAULT_EVENT_BUFFER_MAX);
  return new BufferedEventSink(db, {
    maxPending,
    batchSize: Math.min(whole(env['EVENT_BATCH_SIZE'], DEFAULT_EVENT_BATCH_SIZE), maxPending),
    flushIntervalMs: whole(env['EVENT_FLUSH_INTERVAL_MS'], DEFAULT_EVENT_FLUSH_INTERVAL_MS),
    log,
  });
}
