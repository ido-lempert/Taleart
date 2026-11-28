import { SignInThrottledError } from './errors';
import { FailureLimiter, MemoryLimiterStore, type LimiterStore } from './limiterStore';

/** Failed password attempts a username may make before it waits (spec: 5). */
export const PASSWORD_FAILURES_BEFORE_WAIT = 5;

/** The wait after the first refused attempt: 30 s, doubling per further failure. */
export const PASSWORD_WAIT_BASE_MS = 30_000;

/** The longest wait for one username (spec: 15 minutes). */
export const PASSWORD_WAIT_MAX_MS = 15 * 60_000;

/** Failures older than this no longer count, so a username that was guessed at last week starts fresh. */
export const PASSWORD_FAILURES_FORGET_MS = 60 * 60_000;

/**
 * How long a username waits after `failures` failed attempts in a row: nothing under
 * {@link PASSWORD_FAILURES_BEFORE_WAIT}, then 30 s, 60 s, 120 s and so on, up to 15 minutes.
 */
export function passwordWaitMs(failures: number): number {
  if (failures < PASSWORD_FAILURES_BEFORE_WAIT) return 0;
  return Math.min(PASSWORD_WAIT_MAX_MS, PASSWORD_WAIT_BASE_MS * 2 ** (failures - PASSWORD_FAILURES_BEFORE_WAIT));
}

/** The limiter's name in the {@link LimiterStore}. */
const PASSWORD_LIMITER = 'password';

/**
 * Per-username failure throttling of password sign-in (spec: exponential delay up to 15 minutes).
 * Every username counts, known or not, so the answer does not show whether a username exists.
 *
 * The counts live in a {@link LimiterStore} (AD-21): the in-memory one by default, where several API processes would
 * each keep their own. Only a failed attempt adds to a count. A success clears the username's failures, but only when
 * it has some (one read), so the common success writes nothing. The attempts still running in this process count as failures until they
 * finish, so overlapping guesses cannot all pass the check.
 */
export class PasswordThrottle {
  private readonly limiter: FailureLimiter;

  constructor(
    private readonly now: () => number = Date.now,
    store: LimiterStore = new MemoryLimiterStore(now),
  ) {
    this.limiter = new FailureLimiter(
      store,
      PASSWORD_LIMITER,
      // The wait is exponential in the count and never skips a write, so the rule has no ceiling of its own.
      { max: Number.MAX_SAFE_INTEGER, windowMs: PASSWORD_FAILURES_FORGET_MS, refresh: true },
      now,
    );
  }

  // Milliseconds still to wait for `failures` counted failures, the last of them at `lastAt`.
  private remaining(failures: number, lastAt: number): number {
    return Math.max(0, lastAt + passwordWaitMs(failures) - this.now());
  }

  /** Milliseconds the username must still wait before its next attempt; 0 when it may try now. */
  async waitMs(key: string): Promise<number> {
    const state = await this.limiter.read(key);
    const pending = this.limiter.pending(key);
    const lastAt = pending > 0 ? this.now() : state ? state.expiresAt - PASSWORD_FAILURES_FORGET_MS : 0;
    return this.remaining((state?.count ?? 0) + pending, lastAt);
  }

  /**
   * Starts a password attempt of the username, or throws {@link SignInThrottledError} while it waits. The attempts
   * of this process still running count as failures. Returns the function that ends the attempt (always call it).
   */
  async begin(key: string): Promise<() => void> {
    // Before the first await, so overlapping attempts see each other.
    const others = this.limiter.pending(key);
    const release = this.limiter.hold(key);
    try {
      const state = await this.limiter.read(key);
      const lastAt = others > 0 ? this.now() : state ? state.expiresAt - PASSWORD_FAILURES_FORGET_MS : 0;
      const wait = this.remaining((state?.count ?? 0) + others, lastAt);
      if (wait > 0) throw new SignInThrottledError(Math.ceil(wait / 1000));
      return release;
    } catch (err) {
      release();
      throw err;
    }
  }

  /** Counts a failed attempt. */
  async failed(key: string): Promise<void> {
    await this.limiter.fail(key);
  }

  /** Clears the username's failures after a successful sign-in; writes only when it has some. */
  async succeeded(key: string): Promise<void> {
    await this.limiter.succeeded(key);
  }
}
