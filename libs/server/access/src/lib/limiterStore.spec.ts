import { describe, expect, it } from 'vitest';
import { FailureLimiter, MemoryLimiterStore } from './limiterStore';
import { limiterStoreContract } from './limiterStore.contract';

limiterStoreContract('memory', (now) => new MemoryLimiterStore(now));

describe('memory limiter store', () => {
  it('opens a fixed window at the first failure and forgets the counter when it ends', async () => {
    let t = 1_000;
    const store = new MemoryLimiterStore(() => t);
    const rule = { max: 3, windowMs: 10_000 };
    expect(await store.get('l', 'k')).toBeNull();
    await store.recordFailure('l', 'k', rule);
    t += 4_000;
    // A second failure does not move the end of the window.
    expect(await store.recordFailure('l', 'k', rule)).toEqual({ count: 2, expiresAt: 11_000 });
    t = 11_000;
    expect(await store.get('l', 'k')).toBeNull();
    expect((await store.recordFailure('l', 'k', rule)).count).toBe(1);
  });

  it('moves the end of the window with every failure when asked to refresh', async () => {
    let t = 0;
    const store = new MemoryLimiterStore(() => t);
    const rule = { max: 99, windowMs: 100, refresh: true };
    await store.recordFailure('l', 'k', rule);
    t = 90;
    expect(await store.recordFailure('l', 'k', rule)).toEqual({ count: 2, expiresAt: 190 });
  });

  it('skips the write once a key holds its allowance', async () => {
    const store = new MemoryLimiterStore(() => 0);
    const rule = { max: 2, windowMs: 1_000 };
    await store.recordFailure('l', 'k', rule);
    await store.recordFailure('l', 'k', rule);
    expect((await store.recordFailure('l', 'k', rule)).count).toBe(2);
    expect((await store.get('l', 'k'))?.count).toBe(2);
  });

  it('forgets a key on clear', async () => {
    const store = new MemoryLimiterStore(() => 0);
    await store.recordFailure('l', 'k', { max: 5, windowMs: 1_000 });
    await store.clear('l', 'k');
    expect(await store.get('l', 'k')).toBeNull();
  });

  it('keeps limiters and keys apart', async () => {
    const store = new MemoryLimiterStore(() => 0);
    const rule = { max: 5, windowMs: 1_000 };
    await store.recordFailure('a', 'k', rule);
    expect(await store.get('b', 'k')).toBeNull();
    expect(await store.get('a', 'other')).toBeNull();
  });

  it('forgets single-failure keys before a key with more failures when it is full', async () => {
    const store = new MemoryLimiterStore(() => 0, 100);
    const rule = { max: 50, windowMs: 1_000 };
    for (let i = 0; i < 3; i++) await store.recordFailure('l', 'victim', rule);
    for (let i = 0; i < 1_000; i++) await store.recordFailure('l', `filler-${i}`, rule);
    expect((await store.get('l', 'victim'))?.count).toBe(3);
  });
});

describe('failure limiter', () => {
  it('counts overlapping attempts as failures until they finish, without writing', async () => {
    const limiter = new FailureLimiter(new MemoryLimiterStore(() => 0), 'l', { max: 2, windowMs: 1_000 }, () => 0);
    const first = limiter.begin('k');
    const second = limiter.begin('k');
    const third = limiter.begin('k');
    const [a, b, c] = await Promise.all([first, second, third]);
    expect([a.over, b.over, c.over]).toEqual([false, false, true]);
    a.release();
    b.release();
    c.release();
    expect((await limiter.begin('k')).over).toBe(false);
  });

  it('refuses once the stored failures reach the rule, with the seconds until the window ends', async () => {
    let t = 0;
    const limiter = new FailureLimiter(new MemoryLimiterStore(() => t), 'l', { max: 2, windowMs: 60_000 }, () => t);
    for (let i = 0; i < 2; i++) {
      const attempt = await limiter.begin('k');
      expect(attempt.over).toBe(false);
      await attempt.fail();
      attempt.release();
    }
    t = 10_000;
    const refused = await limiter.begin('k');
    expect(refused.over).toBe(true);
    expect(refused.retryAfterSeconds).toBe(50);
  });
});
