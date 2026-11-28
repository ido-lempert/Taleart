import { describe, expect, it } from 'vitest';
import { LimiterUnavailableError, type LimiterStore } from './limiterStore';
import { PasswordThrottle, passwordWaitMs, PASSWORD_WAIT_MAX_MS } from './throttle';

describe('password throttle', () => {
  it('lets the first five failures through and then waits 30 s, doubling, up to 15 minutes', () => {
    expect([0, 1, 2, 3, 4].map(passwordWaitMs)).toEqual([0, 0, 0, 0, 0]);
    expect(passwordWaitMs(5)).toBe(30_000);
    expect(passwordWaitMs(6)).toBe(60_000);
    expect(passwordWaitMs(7)).toBe(120_000);
    expect(passwordWaitMs(9)).toBe(480_000);
    expect(passwordWaitMs(10)).toBe(PASSWORD_WAIT_MAX_MS);
    expect(passwordWaitMs(50)).toBe(PASSWORD_WAIT_MAX_MS);
  });

  it('waits after the fifth failure and not before', async () => {
    let t = 1_000_000;
    const throttle = new PasswordThrottle(() => t);
    for (let i = 0; i < 4; i++) await throttle.failed('ada');
    expect(await throttle.waitMs('ada')).toBe(0);
    await throttle.failed('ada');
    expect(await throttle.waitMs('ada')).toBe(30_000);
    t += 29_999;
    expect(await throttle.waitMs('ada')).toBe(1);
    t += 1;
    expect(await throttle.waitMs('ada')).toBe(0);
  });

  it('counts each username on its own', async () => {
    const throttle = new PasswordThrottle(() => 0);
    for (let i = 0; i < 5; i++) await throttle.failed('ada');
    expect(await throttle.waitMs('ada')).toBeGreaterThan(0);
    expect(await throttle.waitMs('grace')).toBe(0);
  });

  it('clears a username after a success', async () => {
    const throttle = new PasswordThrottle(() => 0);
    for (let i = 0; i < 6; i++) await throttle.failed('ada');
    await throttle.succeeded('ada');
    expect(await throttle.waitMs('ada')).toBe(0);
  });

  it('writes nothing for a success on a username with no failures', async () => {
    const writes: string[] = [];
    const store: LimiterStore = {
      get: () => Promise.resolve(null),
      recordFailure: (limiter, key) => {
        writes.push(`fail:${limiter}:${key}`);
        return Promise.resolve({ count: 1, expiresAt: 1 });
      },
      clear: (limiter, key) => {
        writes.push(`clear:${limiter}:${key}`);
        return Promise.resolve();
      },
    };
    const throttle = new PasswordThrottle(() => 0, store);
    (await throttle.begin('ada'))();
    await throttle.succeeded('ada');
    expect(await throttle.waitMs('ada')).toBe(0);
    expect(writes).toEqual([]);
    await throttle.failed('ada');
    expect(writes).toEqual(['fail:password:ada']);
  });

  it('keeps a username that is waiting when other names fill the store', async () => {
    const throttle = new PasswordThrottle(() => 0);
    for (let i = 0; i < 5; i++) await throttle.failed('victim');
    for (let i = 0; i < 60_000; i++) await throttle.failed(`filler-${i}`);
    expect(await throttle.waitMs('victim')).toBeGreaterThan(0);
  });

  it('forgets failures after an hour without a new one', async () => {
    let t = 0;
    const throttle = new PasswordThrottle(() => t);
    for (let i = 0; i < 9; i++) await throttle.failed('ada');
    t += 60 * 60_000;
    expect(await throttle.waitMs('ada')).toBe(0);
    await throttle.failed('ada');
    expect(await throttle.waitMs('ada')).toBe(0);
  });

  it('fails closed when the store fails', async () => {
    const broken: LimiterStore = {
      get: () => Promise.reject(new Error('down')),
      recordFailure: () => Promise.reject(new Error('down')),
      clear: () => Promise.reject(new Error('down')),
    };
    const throttle = new PasswordThrottle(() => 0, broken);
    await expect(throttle.begin('ada')).rejects.toBeInstanceOf(LimiterUnavailableError);
    await expect(throttle.failed('ada')).rejects.toBeInstanceOf(LimiterUnavailableError);
  });
});
