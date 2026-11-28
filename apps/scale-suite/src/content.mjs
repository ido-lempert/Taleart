// The content the media and event checks need, made through the Management API of one instance, as a dashboard user would.
import { randomBytes } from 'node:crypto';
import { call } from './harness.mjs';

/** A file the API accepts as a JPEG (its signature), with bytes of its own so two files never look alike. */
export const jpegBytes = (size = 4096) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(size), Buffer.from([0xff, 0xd9])]);

async function ok(label, response, status = [200, 201]) {
  if (!status.includes(response.status)) throw new Error(`${label} answered ${response.status}: ${response.text.slice(0, 300)}`);
  return response.json;
}

/** One project with one zone (a template with a display) and its key; the session in `cookie` makes everything. */
export async function createZone(base, cookie, name = 'Scale') {
  const api = (method, path, json) => call(base, method, `/api/v1${path}`, { json, cookie });
  const project = await ok('create project', await api('POST', '/projects', { name: `${name} project` }));
  const zone = await ok('create zone', await api('POST', '/zones', { name: `${name} zone`, projectId: project.id, template: 'stories-bar' }));
  const key = await ok('issue zone key', await api('POST', `/zones/${zone.id}/key`, {}));
  return { project, zone, key: key.key, api };
}

/** A tale group in the zone with a cover; with `live`, one published tale and the group live, so its media is public. */
export async function createGroup(base, cookie, scope, { name, live }) {
  const { api, zone } = scope;
  const group = await ok('create tale group', await api('POST', `/zones/${zone.id}/tale-groups`, { name }));
  const cover = jpegBytes();
  const uploaded = await ok(
    'upload cover',
    await call(base, 'PUT', `/api/v1/tale-groups/${group.id}/cover`, { body: cover, headers: { 'content-type': 'image/jpeg' }, cookie }),
  );
  if (live) {
    const tale = await ok('create tale', await api('POST', `/tale-groups/${group.id}/tales`, { title: `${name} tale` }));
    await ok('upload tale media', await call(base, 'PUT', `/api/v1/tales/${tale.id}/media`, { body: jpegBytes(), headers: { 'content-type': 'image/jpeg' }, cookie }));
    const state = await ok('read tale document', await api('GET', `/tales/${tale.id}/document`));
    await ok('publish tale', await api('POST', `/tales/${tale.id}/document/publish`, { revision: state.revision, publishedRevision: state.published.revision }));
    await ok('set group live', await api('PUT', `/tale-groups/${group.id}/status`, { status: 'live' }));
  }
  return { group, cover, uploaded };
}

/** The zone as the Delivery API of `base` serves it, with the zone key. */
export async function deliveredZone(base, key) {
  return call(base, 'GET', '/delivery/v1/zone', { token: key, headers: { 'x-taleart-visitor': '00000000-0000-4000-8000-000000000001' } });
}
