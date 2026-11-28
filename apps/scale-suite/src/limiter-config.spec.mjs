import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { tearDown, bucketOf, cleanUp, createDatabase, runToEnd, setupAdmin, startInstance, workFolder } from './harness.mjs';
import { throttleSharedAcrossInstances } from './throttle.mjs';

// Check 6 (spine AD-21): a declared fleet on the memory limiter is refused at start, and the suite itself can tell a
// memory limiter from a shared one, which is what makes the shared-throttle check in shared-state.spec.mjs worth anything.
const scale = inject('scale');
const suite = scale.skip ? describe.skip : describe;

suite(scale.skip ?? 'limiter configuration', () => {
  const prefix = `scale-limiter-${Date.now()}`;
  const started = [];
  let db;
  let bucket;
  let work;

  beforeAll(async () => {
    db = await createDatabase(scale);
    bucket = bucketOf(scale, prefix);
    work = workFolder('limiter');
  });
  afterAll(() => tearDown(() => cleanUp(started), () => bucket?.clear(), () => db?.drop(), () => work?.remove()));

  const options = (overrides) => ({ db, scale, prefix, overrides: { SDK_BUILDS_DIR: work.path('sdk-builds'), ...overrides } });

  it('refuses two instances declared with LIMITER_STORE=memory, naming both variables (check 6)', async () => {
    for (const name of ['A', 'B']) {
      const refused = await runToEnd(`memory-${name}`, options({ LIMITER_STORE: 'memory', TALEART_INSTANCES: '2' }), 60_000);
      expect(refused.code, `instance ${name} must refuse to start (a non-zero exit), got ${refused.code}`).not.toBe(0);
      expect(refused.code, `instance ${name} must stop by itself, not be killed`).not.toBeNull();
      expect(refused.output, 'the refusal must name LIMITER_STORE').toContain('LIMITER_STORE');
      expect(refused.output, 'the refusal must name TALEART_INSTANCES').toContain('TALEART_INSTANCES');
      expect(refused.output, 'the refusal must not be a started server').not.toMatch(/Listening at/);
    }
  });

  it('negative control: with LIMITER_STORE=memory and one instance each, the lockout is not shared and the probe says so (check 6)', async () => {
    const migrate = await runToEnd('migrate', options({ TALEART_MIGRATE: 'only', LIMITER_STORE: 'memory', TALEART_INSTANCES: '1' }));
    expect(migrate.code, `the migrate task must exit 0:\n${migrate.instance.tail()}`).toBe(0);
    const a = await startInstance('memory-1-A', options({ LIMITER_STORE: 'memory', TALEART_INSTANCES: '1', TALEART_MIGRATE: 'off', TALEART_JOBS: 'off' }));
    started.push(a);
    const b = await startInstance('memory-1-B', options({ LIMITER_STORE: 'memory', TALEART_INSTANCES: '1', TALEART_MIGRATE: 'off', TALEART_JOBS: 'off' }));
    started.push(b);
    const admin = await setupAdmin(a.base);

    const probe = await throttleSharedAcrossInstances(a.base, b.base, admin);
    expect(probe.shared, `the probe must detect that two memory limiters do not share (it saw ${JSON.stringify(probe.after)})`).toBe(false);
    expect(probe.after, 'neither instance has seen five failures, so neither may answer 429').toEqual({ a: 401, b: 401 });
  });
});
