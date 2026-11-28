import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createGroup, createZone, deliveredZone } from './content.mjs';
import { tearDown, bucketOf, call, cleanUp, connect, createDatabase, runToEnd, sdkVariant, setupAdmin, startInstance, until, workFolder } from './harness.mjs';
import { throttleSharedAcrossInstances } from './throttle.mjs';

// Checks 3, 4 and 5: two real API processes on one database and one bucket, as a scale deployment runs them
// (LIMITER_STORE=postgres, MEDIA_STORAGE=s3, one migrate task first, web tasks with TALEART_MIGRATE=off).
// Instance A runs no jobs, instance B does.
const scale = inject('scale');
const suite = scale.skip ? describe.skip : describe;

/** The hash in a pinned SDK URL: the first 16 base64url characters of the bundle's SHA-256. */
const pinnedHash = (file) => createHash('sha256').update(readFileSync(file)).digest('base64url').slice(0, 16);

suite(scale.skip ?? 'two instances, one database, one bucket', () => {
  const prefix = `scale-shared-${Date.now()}`;
  const started = [];
  let db;
  let bucket;
  let work;
  let a;
  let b;
  let admin;
  let sdkFiles;
  let options;

  beforeAll(async () => {
    db = await createDatabase(scale);
    bucket = bucketOf(scale, prefix);
    work = workFolder('shared');
    sdkFiles = { a: sdkVariant(work, 'a'), b: sdkVariant(work, 'b'), c: sdkVariant(work, 'c') };
    options = (name, overrides = {}) => ({
      db,
      scale,
      prefix,
      overrides: { WEB_SDK_FILE: sdkFiles[name], SDK_BUILDS_DIR: work.path(`builds-${name}`), ...overrides },
    });
    // Each instance's own SDK folder starts empty; with the media store on S3 it must stay empty.
    for (const name of ['a', 'b', 'c']) mkdirSync(work.path(`builds-${name}`));
    const migrate = await runToEnd('migrate', options('a', { TALEART_MIGRATE: 'only', TALEART_JOBS: 'off' }));
    if (migrate.code !== 0) throw new Error(`The migrate task exited ${migrate.code}:\n${migrate.instance.tail(15)}`);
    a = await startInstance('A', options('a', { TALEART_MIGRATE: 'off', TALEART_JOBS: 'off' }));
    started.push(a);
    b = await startInstance('B', options('b', { TALEART_MIGRATE: 'off', TALEART_JOBS: 'on' }));
    started.push(b);
    admin = await setupAdmin(a.base);
  });
  afterAll(() => tearDown(() => cleanUp(started), () => bucket?.clear(), () => db?.drop(), () => work?.remove()));

  it('both instances are ready on the shared schema, A without jobs and B with them', async () => {
    for (const instance of [a, b]) {
      const ready = await call(instance.base, 'GET', '/api/v1/ready');
      expect(ready.status, `${instance.label} must be ready: ${ready.text}`).toBe(200);
    }
    expect(a.text(), 'A declares itself a web-only task').toContain('Background jobs off (TALEART_JOBS=off)');
    expect(b.text(), 'B runs the jobs').toContain('jobs on,');
    expect(a.text(), 'A keeps its sign-in counters in the database').toContain('Sign-in limits shared through the database (LIMITER_STORE=postgres)');
  });

  it('the sign-in throttle is shared: five failures split across A and B lock the username on both (check 3)', async () => {
    const probe = await throttleSharedAcrossInstances(a.base, b.base, admin);
    expect(probe.failures, `the first five failures, alternating A and B, are plain 401s: ${JSON.stringify(probe)}`).toEqual([401, 401, 401, 401, 401]);
    expect(probe.shared, `after five failures spread over both instances, both must answer 429 with Retry-After: ${JSON.stringify(probe)}`).toBe(true);
    expect(probe.rightPassword, 'the wait holds for the right password too, on both instances, with Retry-After').toEqual({ a: { status: 429, retryAfter: expect.any(String) }, b: { status: 429, retryAfter: expect.any(String) } });
  });

  describe('media through the bucket (check 4)', () => {
    let scope;
    let live;
    let draft;
    let mediaPath;

    beforeAll(async () => {
      // The throttle check locked the username, not the session: the cookie from setup still works.
      scope = await createZone(a.base, admin.cookie);
      live = await createGroup(a.base, admin.cookie, scope, { name: 'Live', live: true });
      draft = await createGroup(a.base, admin.cookie, scope, { name: 'Draft', live: false });
      const delivered = await deliveredZone(a.base, scope.key);
      expect(delivered.status, `the zone must deliver through A: ${delivered.text.slice(0, 300)}`).toBe(200);
      mediaPath = /\/media\/covers\/[0-9a-f-]+\.jpg/.exec(delivered.text)?.[0];
      expect(mediaPath, `the delivered zone must carry the live group's cover URL: ${delivered.text.slice(0, 500)}`).toBeTruthy();
    });

    it('media published through A is served by B with identical bytes and ETag', async () => {
      const fromA = await call(a.base, 'GET', mediaPath);
      const fromB = await until('B to serve the published cover', async () => {
        const answer = await fetch(`${b.base}${mediaPath}`);
        return answer.status === 200 ? answer : null;
      });
      expect(fromA.status, 'A serves its own published media').toBe(200);
      const bodyA = Buffer.from(await (await fetch(`${a.base}${mediaPath}`)).arrayBuffer());
      const bodyB = Buffer.from(await fromB.arrayBuffer());
      expect(bodyA.equals(live.cover), 'A serves the bytes that were uploaded').toBe(true);
      expect(bodyB.equals(bodyA), 'B serves the same bytes as A').toBe(true);
      const etagA = fromA.headers.get('etag');
      expect(etagA, 'A sends an ETag').toBeTruthy();
      expect(fromB.headers.get('etag'), 'B sends the same ETag as A').toBe(etagA);
      const revalidated = await fetch(`${b.base}${mediaPath}`, { headers: { 'if-none-match': etagA } });
      expect(revalidated.status, "B answers A's ETag with 304").toBe(304);
    });

    it('unpublished media answers 404 on both instances although its object is in the bucket, and the bucket does not serve it unsigned', async () => {
      const draftKey = await coverKeyOf(draft.group.id);
      expect(draftKey, 'the draft group has a cover key').toMatch(/^covers\/[0-9a-f-]+\.jpg$/);
      expect(await bucket.has(draftKey), 'the unpublished cover object is in the bucket').toBe(true);
      for (const instance of [a, b]) {
        const answer = await fetch(`${instance.base}/media/${draftKey}`);
        expect(answer.status, `${instance.label} must answer 404 for unpublished media that is in the bucket`).toBe(404);
      }
      const liveKey = mediaPath.replace('/media/', '');
      expect(await bucket.has(liveKey), 'the published cover object is in the bucket too').toBe(true);
      for (const key of [draftKey, liveKey]) {
        const status = await bucket.unsignedStatus(key);
        expect([401, 403], `an unsigned request to the bucket for ${key} must be refused, got ${status}`).toContain(status);
      }
    });

    it('a group paused through B stops serving its media on A as well', async () => {
      const paused = await call(b.base, 'PUT', `/api/v1/tale-groups/${live.group.id}/status`, { json: { status: 'paused' }, cookie: admin.cookie });
      expect(paused.status, `pausing through B: ${paused.text.slice(0, 200)}`).toBe(200);
      for (const instance of [a, b]) {
        await until(`${instance.label} to stop serving the paused group's cover`, async () => (await fetch(`${instance.base}${mediaPath}`)).status === 404, { ms: 30_000 });
      }
      expect(await bucket.has(mediaPath.replace('/media/', '')), 'the object stays in the bucket').toBe(true);
    });

    /** The storage key of a group's cover, read from the database the instances share. */
    async function coverKeyOf(groupId) {
      const client = await connect(db);
      try {
        return (await client.query('SELECT cover_key FROM tale_groups WHERE id = $1', [groupId])).rows[0]?.cover_key;
      } finally {
        await client.end();
      }
    }
  });

  describe('pinned SDK builds through the bucket (check 5)', () => {
    const pinnedUrl = (file) => `/sdk/v1/taleart.${pinnedHash(file)}.js`;

    it('a build recorded by A is served by B, with the same bytes and ETag', async () => {
      const path = pinnedUrl(sdkFiles.a);
      const fromA = await fetch(`${a.base}${path}`);
      expect(fromA.status, 'A serves the build it started with at its pinned URL').toBe(200);
      const fromB = await until("B to serve A's pinned build", async () => {
        const answer = await fetch(`${b.base}${path}`);
        return answer.status === 200 ? answer : null;
      });
      expect(await fromB.text(), "B serves A's bundle byte for byte").toBe(readFileSync(sdkFiles.a, 'utf8'));
      expect(fromB.headers.get('etag'), 'the ETag is the same on both').toBe(fromA.headers.get('etag'));
      expect(fromB.headers.get('cache-control'), 'a pinned build is immutable').toContain('immutable');
      expect(await (await fetch(`${a.base}${pinnedUrl(sdkFiles.b)}`)).status, "and B's build is served by A").toBe(200);
    });

    it('a newly started instance C with an empty local SDK folder serves the builds recorded by A and B', async () => {
      const c = await startInstance('C', options('c', { TALEART_MIGRATE: 'off', TALEART_JOBS: 'off' }));
      started.push(c);
      expect(readdirSync(work.path('builds-c')), 'C has nothing in its own SDK folder').toEqual([]);
      for (const name of ['a', 'b', 'c']) {
        const answer = await until(`C to serve build ${name}`, async () => {
          const got = await fetch(`${c.base}${pinnedUrl(sdkFiles[name])}`);
          return got.status === 200 ? got : null;
        });
        expect(await answer.text(), `C serves build ${name} byte for byte`).toBe(readFileSync(sdkFiles[name], 'utf8'));
      }
      for (const name of ['a', 'b']) expect(readdirSync(work.path(`builds-${name}`)), `no build is kept on disk when the media store is S3 (${name})`).toEqual([]);
      expect(await (await fetch(`${c.base}/sdk/v1/taleart.AAAAAAAAAAAAAAAA.js`)).status, 'a hash nobody recorded is 404').toBe(404);
    });
  });
});
