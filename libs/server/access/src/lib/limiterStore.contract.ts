import type { LimiterStore } from './limiterStore';

/** A fresh store over an empty counter set, judging time by `now`. */
export type LimiterStoreFactory = (now: () => number) => Promise<LimiterStore> | LimiterStore;

/**
 * The behaviour every {@link LimiterStore} adapter answers alike (spine AD-21): run once per adapter, so the memory
 * and the PostgreSQL stores count the same way.
 */
export function limiterStoreContract(adapter: string, make: LimiterStoreFactory): void {
  describe(`limiter store contract: ${adapter}`, () => {
    let t = 0;
    const now = (): number => t;
    beforeEach(() => {
      t = 1_000;
    });

    it('opens a fixed window at the first failure and forgets the counter when it ends', async () => {
      const store = await make(now);
      const rule = { max: 3, windowMs: 10_000 };
      expect(await store.get('l', 'k')).toBeNull();
      expect(await store.recordFailure('l', 'k', rule)).toEqual({ count: 1, expiresAt: 11_000 });
      t += 4_000;
      // A second failure does not move the end of the window.
      expect(await store.recordFailure('l', 'k', rule)).toEqual({ count: 2, expiresAt: 11_000 });
      expect(await store.get('l', 'k')).toEqual({ count: 2, expiresAt: 11_000 });
      t = 11_000;
      expect(await store.get('l', 'k')).toBeNull();
      expect(await store.recordFailure('l', 'k', rule)).toEqual({ count: 1, expiresAt: 21_000 });
    });

    it('moves the end of the window with every failure when asked to refresh', async () => {
      const store = await make(now);
      const rule = { max: 99, windowMs: 100, refresh: true };
      await store.recordFailure('l', 'k', rule);
      t += 90;
      expect(await store.recordFailure('l', 'k', rule)).toEqual({ count: 2, expiresAt: t + 100 });
      expect(await store.get('l', 'k')).toEqual({ count: 2, expiresAt: t + 100 });
    });

    it('skips the write once a key holds its allowance, even with refresh', async () => {
      const store = await make(now);
      const rule = { max: 2, windowMs: 1_000, refresh: true };
      await store.recordFailure('l', 'k', rule);
      t += 10;
      const second = await store.recordFailure('l', 'k', rule);
      t += 10;
      expect(await store.recordFailure('l', 'k', rule)).toEqual(second);
      expect(await store.get('l', 'k')).toEqual(second);
    });

    it('forgets a key on clear', async () => {
      const store = await make(now);
      await store.recordFailure('l', 'k', { max: 5, windowMs: 1_000 });
      await store.clear('l', 'k');
      expect(await store.get('l', 'k')).toBeNull();
      await expect(store.clear('l', 'never-failed')).resolves.toBeUndefined();
    });

    it('keeps limiters and keys apart', async () => {
      const store = await make(now);
      const rule = { max: 5, windowMs: 1_000 };
      await store.recordFailure('a', 'k', rule);
      expect(await store.get('b', 'k')).toBeNull();
      expect(await store.get('a', 'other')).toBeNull();
    });

    it('counts concurrent failures exactly, up to the allowance', async () => {
      const store = await make(now);
      const rule = { max: 5, windowMs: 1_000 };
      await Promise.all(Array.from({ length: 12 }, () => store.recordFailure('l', 'k', rule)));
      expect((await store.get('l', 'k'))?.count).toBe(5);
    });
  });
}
