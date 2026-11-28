import { ErrorCodes } from '@taleart/contract';
import { SignInRefusal } from './errors';

/**
 * How one limiter counts failures (spine AD-21): `max` failures per window of `windowMs`. A window opens at the
 * first failure and ends `windowMs` later (a fixed window); with `refresh` every failure moves the end to
 * `windowMs` after itself, so the counter is forgotten only after that long without a new failure.
 */
export interface FailureRule {
  /** Failures a key may make in a window; once reached, the store skips further writes for the key. */
  max: number;
  /** The window, in milliseconds. */
  windowMs: number;
  /** True when every failure restarts the window. */
  refresh?: boolean;
}

/** A key's counter: the failures counted in its current window, and when the window ends (epoch ms). */
export interface CounterState {
  count: number;
  expiresAt: number;
}

/**
 * Where the credential limiters keep their failure counters (AD-21). A store holds nothing but the limiter name and
 * key (an address or a username key), a counter and an expiry. Only failures add to a counter; a read never writes,
 * and a successful attempt clears its key only when the key has failures (one read, a delete only when a counter
 * exists), so the common success writes nothing. The calls may fail (a shared store can be down); {@link FailureLimiter} turns that into
 * {@link LimiterUnavailableError}, so credential limits fail closed.
 */
export interface LimiterStore {
  /** The key's counter, or null when it has none or its window has ended. Never writes. */
  get(limiter: string, key: string): Promise<CounterState | null>;
  /**
   * Counts one failure atomically and answers the counter after it. A key that already holds `rule.max` failures in
   * its open window is not written again; its counter is answered as it is.
   */
  recordFailure(limiter: string, key: string, rule: FailureRule): Promise<CounterState>;
  /** Forgets the key's counter. Callers read first and call it only when a counter exists. */
  clear(limiter: string, key: string): Promise<void>;
}

/** The most counters the in-memory store keeps; beyond it the least valuable one is forgotten. */
export const MEMORY_LIMITER_MAX_KEYS = 50_000;

interface Entry extends CounterState {
  // The entry's key, kept for eviction.
  id: string;
}

/**
 * The default store: counters in this process's memory. With several processes each keeps its own, so a guesser gets
 * that many times the allowance; the app refuses to start that way once a deployment declares more than one instance
 * (AD-21, story 14.9). A restart forgets every counter.
 */
export class MemoryLimiterStore implements LimiterStore {
  private readonly map = new Map<string, Entry>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxKeys: number = MEMORY_LIMITER_MAX_KEYS,
  ) {}

  // The key's entry while its window is open; an ended one is dropped.
  private live(id: string): Entry | undefined {
    const entry = this.map.get(id);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.map.delete(id);
      return undefined;
    }
    return entry;
  }

  get(limiter: string, key: string): Promise<CounterState | null> {
    const entry = this.live(`${limiter}\u0000${key}`);
    return Promise.resolve(entry ? { count: entry.count, expiresAt: entry.expiresAt } : null);
  }

  recordFailure(limiter: string, key: string, rule: FailureRule): Promise<CounterState> {
    const id = `${limiter}\u0000${key}`;
    const t = this.now();
    let entry = this.live(id);
    if (entry && entry.count >= rule.max) return Promise.resolve({ count: entry.count, expiresAt: entry.expiresAt });
    entry ??= { id, count: 0, expiresAt: t + rule.windowMs };
    entry.count += 1;
    if (rule.refresh) entry.expiresAt = t + rule.windowMs;
    // Re-inserted, so the Map's first key is the least recently failed.
    this.map.delete(id);
    this.map.set(id, entry);
    if (this.map.size > this.maxKeys) this.evictOne(t);
    return Promise.resolve({ count: entry.count, expiresAt: entry.expiresAt });
  }

  clear(limiter: string, key: string): Promise<void> {
    this.map.delete(`${limiter}\u0000${key}`);
    return Promise.resolve();
  }

  /**
   * Forgets one counter to make room: the oldest one whose window has ended or that holds a single failure, so filling
   * the store with new names cannot clear a lockout (a key with more failures is kept); when every counter holds more,
   * the one with the fewest, oldest first.
   */
  private evictOne(t: number): void {
    let fewest: Entry | undefined;
    for (const entry of this.map.values()) {
      if (entry.expiresAt <= t || entry.count <= 1) {
        this.map.delete(entry.id);
        return;
      }
      if (!fewest || entry.count < fewest.count) fewest = entry;
    }
    if (fewest) this.map.delete(fewest.id);
  }
}

/** The limiter store failed, so a credential attempt is refused rather than let through: 503 (AD-21, fail closed). */
export class LimiterUnavailableError extends SignInRefusal {
  constructor(readonly reason?: unknown) {
    super(503, ErrorCodes.internalError, 'Sign-in checks are unavailable right now. Try again shortly.');
  }
}

/** One attempt under a {@link FailureLimiter}: whether the key had already spent its failures, and how to finish. */
export interface LimiterAttempt {
  /** True when the key already holds its allowance of failures (counting attempts in flight in this process). */
  over: boolean;
  /** Whole seconds until the key's window ends; at least 1. */
  retryAfterSeconds: number;
  /** Counts this attempt as a failed one. A successful attempt never calls it, so a success never writes. */
  fail(): Promise<void>;
  /** Ends the attempt; always called, and safe to call twice. */
  release(): void;
}

/**
 * A named failure limiter over a {@link LimiterStore}. It reads before an attempt, writes only for a failed one, and
 * counts the attempts still running in this process as if they will fail, so a burst of overlapping guesses cannot
 * all pass the check before any of them has failed. Store errors become {@link LimiterUnavailableError}.
 */
export class FailureLimiter {
  private readonly holds = new Map<string, number>();

  constructor(
    private readonly store: LimiterStore,
    readonly name: string,
    readonly rule: FailureRule,
    private readonly now: () => number = Date.now,
  ) {}

  /** Attempts of the key in flight in this process. */
  pending(key: string): number {
    return this.holds.get(key) ?? 0;
  }

  /** Registers an attempt in flight, right now (nothing awaits first); the returned function ends it. */
  hold(key: string): () => void {
    this.holds.set(key, this.pending(key) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = this.pending(key) - 1;
      if (left > 0) this.holds.set(key, left);
      else this.holds.delete(key);
    };
  }

  /** The key's stored counter; null when it has none. Never writes. */
  async read(key: string): Promise<CounterState | null> {
    try {
      return await this.store.get(this.name, key);
    } catch (err) {
      throw new LimiterUnavailableError(err);
    }
  }

  /** Counts a failed attempt of the key. */
  async fail(key: string): Promise<CounterState> {
    try {
      return await this.store.recordFailure(this.name, key, this.rule);
    } catch (err) {
      throw new LimiterUnavailableError(err);
    }
  }

  /** Ends a key's failures after a success: reads first and deletes only when a counter exists. */
  async succeeded(key: string): Promise<void> {
    if (!(await this.read(key))) return;
    try {
      await this.store.clear(this.name, key);
    } catch (err) {
      throw new LimiterUnavailableError(err);
    }
  }

  /** Starts an attempt of the key: reads its counter, and holds the attempt until it is released. */
  async begin(key: string): Promise<LimiterAttempt> {
    // Taken before the first await, so overlapping attempts see each other.
    const others = this.pending(key);
    const release = this.hold(key);
    try {
      const state = await this.read(key);
      const over = (state?.count ?? 0) + others >= this.rule.max;
      const waitMs = state ? state.expiresAt - this.now() : 0;
      return {
        over,
        retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
        fail: async () => {
          await this.fail(key);
        },
        release,
      };
    } catch (err) {
      release();
      throw err;
    }
  }
}
