// The one fixed scenario (spine AD-27): the demo seed's zones, 95% delivery reads on GET /delivery/v1/zone
// and 5% beacons on POST /delivery/v1/events. Change anything here and `SCENARIO_VERSION` goes up, because
// results of different versions are not comparable.
export const SCENARIO_ID = 'delivery-read-95-beacon-5';
export const SCENARIO_VERSION = 1;
/** Zones the demo seed makes (libs/seed-demo DEMO_ZONES); a seed with another count stops the run. */
export const ZONE_COUNT = 3;
/** Of every 20 requests of a connection, 19 are reads and 1 is a beacon: exactly 95% and 5%. */
export const CYCLE = { reads: 19, beacons: 1 };
export const READ_SHARE = CYCLE.reads / (CYCLE.reads + CYCLE.beacons);
export const BEACON_SHARE = CYCLE.beacons / (CYCLE.reads + CYCLE.beacons);
/** NFR-006. */
export const TARGET_P95_MS = 300;
export const FLOOR_REQUESTS_PER_SECOND = 50;

const VISITOR_HEADER = 'x-taleart-visitor';

/**
 * The 20 requests one connection cycles through. `zones` is a list of `{ key, groupId }`: the zone key and a
 * tale group of that zone (a beacon names one). Reads rotate over the zones; the beacon uses the body form
 * (`key` and `visitor` fields) that a page unload sends. `beacons: false` leaves the beacon out (reads only);
 * `zoneCount` is the number of zones expected, 3 for the seeded demo and the number of keys against a target.
 */
export function buildRequests(zones, visitor, now = new Date(), { beacons = true, zoneCount = ZONE_COUNT } = {}) {
  if (zones.length !== zoneCount || zones.length === 0) throw new Error(`The scenario has ${zoneCount} zones, the seed made ${zones.length}`);
  const requests = [];
  for (let i = 0; i < CYCLE.reads; i++) {
    const zone = zones[i % zones.length];
    requests.push({ method: 'GET', path: '/delivery/v1/zone', headers: { authorization: `Bearer ${zone.key}`, [VISITOR_HEADER]: visitor } });
  }
  if (!beacons) return requests;
  const beaconZone = zones[0];
  requests.push({
    method: 'POST',
    path: '/delivery/v1/events',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: beaconZone.key, visitor, events: [{ type: 'impression', groupId: beaconZone.groupId, at: now.toISOString() }] }),
  });
  return requests;
}
