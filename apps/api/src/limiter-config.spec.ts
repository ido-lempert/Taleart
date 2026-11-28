import { MemoryLimiterStore, PostgresLimiterStore } from '@taleart/server-access';
import type { Pool } from 'pg';
import { instancesFromEnv, limiterJobsNote, limiterSettingsFromEnv, limiterStoreFor, limiterStoreKindFromEnv } from './limiter-config';

describe('limiter settings from the environment (spine AD-21)', () => {
  it('defaults to the memory store and one instance', () => {
    expect(limiterSettingsFromEnv({})).toEqual({ kind: 'memory', instances: 1 });
    expect(limiterSettingsFromEnv({ LIMITER_STORE: ' ', TALEART_INSTANCES: '' })).toEqual({ kind: 'memory', instances: 1 });
  });

  it('reads postgres and a declared fleet', () => {
    expect(limiterSettingsFromEnv({ LIMITER_STORE: 'Postgres', TALEART_INSTANCES: '3' })).toEqual({ kind: 'postgres', instances: 3 });
  });

  it('refuses a declared fleet on the memory store, naming both variables', () => {
    for (const env of [{ TALEART_INSTANCES: '2' }, { TALEART_INSTANCES: '2', LIMITER_STORE: 'memory' }]) {
      expect(() => limiterSettingsFromEnv(env)).toThrow(/TALEART_INSTANCES.*LIMITER_STORE|LIMITER_STORE.*TALEART_INSTANCES/s);
    }
  });

  it.each(['0', '-1', '1.5', 'two', '1e2'])('refuses TALEART_INSTANCES=%s', (value) => {
    expect(() => instancesFromEnv({ TALEART_INSTANCES: value })).toThrow('TALEART_INSTANCES');
  });

  it('refuses an unknown LIMITER_STORE', () => {
    expect(() => limiterStoreKindFromEnv({ LIMITER_STORE: 'redis' })).toThrow('LIMITER_STORE');
  });

  it('builds the store for the kind', () => {
    expect(limiterStoreFor('memory', {} as Pool)).toBeInstanceOf(MemoryLimiterStore);
    expect(limiterStoreFor('postgres', {} as Pool)).toBeInstanceOf(PostgresLimiterStore);
  });
});

describe('limiterJobsNote', () => {
  it('reminds a process with jobs off that keeps the limiter in PostgreSQL', () => {
    const note = limiterJobsNote('postgres', false);
    expect(note).toContain('LIMITER_STORE=postgres');
    expect(note).toContain('TALEART_JOBS=on');
  });

  it('says nothing for the memory store, or when this process runs the jobs', () => {
    expect(limiterJobsNote('memory', false)).toBeNull();
    expect(limiterJobsNote('postgres', true)).toBeNull();
    expect(limiterJobsNote('memory', true)).toBeNull();
  });
});
