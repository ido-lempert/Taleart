import {
  decodeExternalUserIdHeader,
  DEFAULT_TAG_MATCH,
  EXTERNAL_USER_ID_HEADER,
  isZoneSlug,
  ZONE_KEY_PREFIX,
  mediaKind,
  publicMediaUrl,
  resolveDocumentMedia,
  type DeliveryTaleDocument,
  type DeliveryZone,
} from '@taleart/contract';
import { projectForSiteKey, zoneForKey } from '@taleart/server-access';
import type { EventSink } from '@taleart/server-analytics';
import { listDeliveryTaleGroups } from '@taleart/server-tales';
import { audienceRulesForTaleGroups, passesUserLists, tagRulesForTaleGroups, userListAudiences } from '@taleart/server-targeting';
import { findZone, getProjectTheme, zoneIdBySlug, type FrameTypeRegistry } from '@taleart/server-zones';
import express, { Router, type RequestHandler, type Response } from 'express';
import type { Pool } from 'pg';
import { refuseInvalidSiteKey } from './errors';
import { DEFAULT_DELIVERY_RATE_LIMIT, rateLimit, VISITOR_HEADER, type RateLimitOptions } from './rate-limit';
import { DEFAULT_EVENT_RATE_LIMIT, deliveryEventsRouter, eventRateLimit } from './analytics.router';
import {
  DEFAULT_RESPONSE_RATE_LIMIT,
  DELIVERY_BODY_LIMIT_BYTES,
  deliveryResponsesRouter,
  responseRateLimit,
} from './responses.router';

/** The zone the request reads, set by the key middleware. */
function requestZoneId(res: Response): string {
  return res.locals['requestZoneId'] as string;
}

// The key from `Authorization: Bearer <key>`; undefined for any other header.
function bearerKey(header: string | undefined): string | undefined {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  return match?.[1];
}

// The `zone` query parameter: the slug. A missing, repeated or non-text value, or text no slug can
// be (a NUL byte, which PostgreSQL refuses with an error, or a megabyte of text), reads as the
// empty slug, which no zone has: still looked up, so it is refused like any other.
function slugParam(value: unknown): string {
  return isZoneSlug(value) ? value : '';
}

/**
 * Accepts a zone key (`tak_...`), which names its zone alone (the `zone` parameter is ignored), or
 * the project's site key with `?zone=<slug>` (AD-2, epic UX rework R3), never a session cookie. A
 * refusal (a missing, unknown or revoked key, a missing or unknown slug) answers the same 401
 * `invalid_site_key`: no slug can be told from a refused key.
 */
function requireDeliveryKey(pool: Pool): RequestHandler {
  return async (req, res, next) => {
    try {
      const key = bearerKey(req.headers.authorization);
      if (key?.startsWith(ZONE_KEY_PREFIX)) {
        const zone = await zoneForKey(pool, key);
        if (zone === null) {
          refuseInvalidSiteKey(res);
          return;
        }
        res.locals['requestZoneId'] = zone.zoneId;
        next();
        return;
      }
      const slug = slugParam(req.query['zone']);
      const projectId = await projectForSiteKey(pool, key);
      const zoneId = await zoneIdBySlug(pool, projectId, slug);
      if (projectId === null || zoneId === null) {
        refuseInvalidSiteKey(res);
        return;
      }
      res.locals['requestZoneId'] = zoneId;
      next();
    } catch (err) {
      next(err);
    }
  };
}

/** How the Delivery API builds its responses. */
export interface DeliveryOptions {
  /**
   * DELIVERY_CACHE_SECONDS: how long a CDN or browser may reuse a zone answer without asking, for a
   * request with no external user id; 0 or left out keeps `private, no-cache` (AD-23).
   */
  cacheSeconds?: number;
  /** The API's public origin (PUBLIC_API_URL), which media URLs start with. */
  publicApiUrl: string;
  /** The frame types, whose schema defaults fill each frame's missing settings (AD-5). */
  frameTypes: FrameTypeRegistry;
  /**
   * The per-visitor limit of the Delivery API, also the per-address limit of requests without a
   * visitor id, with a per-address backstop above it ({@link rateLimit});
   * {@link DEFAULT_DELIVERY_RATE_LIMIT} when left out, and null turns it off.
   */
  rateLimit?: RateLimitOptions | null;
  /**
   * The stricter per-visitor limit of `POST /responses` (epic interactive components R9), on top of
   * the one above: {@link DEFAULT_RESPONSE_RATE_LIMIT} when left out (off while the Delivery limit is
   * off), and null turns it off.
   */
  responseRateLimit?: RateLimitOptions | null;
  /**
   * The stricter per-visitor limit of `POST /events` (analytics), on top of the one above: the
   * default when left out (off while the Delivery limit is off), and null turns it off.
   */
  eventRateLimit?: RateLimitOptions | null;
  /** Where `POST /events` writes its events; inserted at once when left out. */
  eventSink?: EventSink;
}

/**
 * The Delivery API (AD-2), mounted at `/delivery/v1`: serves SDKs on any
 * origin, without credentials, and reads only the zone the caller names: the zone of a zone key, or
 * a zone of the site key's project by its slug.
 */
export function deliveryRouter(pool: Pool, options: DeliveryOptions): Router {
  const router = Router();

  router.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    // The SDKs send the device's visitor id (epic UX rework 8.23) and, when the page set one, the
    // viewer's external user ID (epic targeting R4), so a preflight must allow both.
    res.setHeader(
      'Access-Control-Allow-Headers',
      `Authorization, Content-Type, ${VISITOR_HEADER}, ${EXTERNAL_USER_ID_HEADER}`,
    );
    // GET reads a zone; POST records a visitor's response (epic interactive components R9).
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    // A client script may read when to try again after a 429.
    res.setHeader('Access-Control-Expose-Headers', 'Retry-After');
    res.removeHeader('Access-Control-Allow-Credentials');
    if (req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }
    next();
  });
  const limit = options.rateLimit === undefined ? DEFAULT_DELIVERY_RATE_LIMIT : options.rateLimit;
  // Before the key lookups, so a flood of guesses costs no queries.
  if (limit) router.use(rateLimit(limit));
  const responseLimit =
    options.responseRateLimit === undefined ? (limit ? DEFAULT_RESPONSE_RATE_LIMIT : null) : options.responseRateLimit;
  router.use('/responses', responseRateLimit(responseLimit));
  const eventLimit = options.eventRateLimit === undefined ? (limit ? DEFAULT_EVENT_RATE_LIMIT : null) : options.eventRateLimit;
  router.use('/events', eventRateLimit(eventLimit));
  // Before the small-body parser and the key middleware below: the events route reads its own
  // larger body and takes only zone keys, a beacon's key included (analytics).
  router.use(deliveryEventsRouter(pool, options.eventSink));
  // A small JSON body, parsed here (not by the app's parser) so its refusals carry the CORS headers above.
  router.use(express.json({ limit: DELIVERY_BODY_LIMIT_BYTES }));
  router.use(requireDeliveryKey(pool));
  router.use(deliveryResponsesRouter(pool));

  router.get('/zone', async (req, res, next) => {
    try {
      // Whether the viewer's external user ID header was sent at all: then the answer is per viewer.
      const idHeader = req.headers[EXTERNAL_USER_ID_HEADER.toLowerCase()];
      const perViewer = idHeader !== undefined;
      const zoneId = requestZoneId(res);
      const zone = await findZone(pool, zoneId);
      if (!zone) {
        // The slug named an existing zone; treat one that vanished since like a bad key.
        refuseInvalidSiteKey(res);
        return;
      }
      // A zone without a display delivers no tale group (epic UX rework R7): its setup is part of
      // the Delivery filter (`deliveredPlacement`), the rule the Management API's indicator reads.
      const [taleGroups, theme] = await Promise.all([
        listDeliveryTaleGroups(pool, zoneId),
        getProjectTheme(pool, zone.projectId),
      ]);
      const groupIds = taleGroups.map((group) => group.id);
      // Each group's tag rule, the same for every viewer: the SDK matches the viewer's tags (AD-13).
      // Each group's user lists, matched here (epic targeting R4, R5): the header is decoded and
      // passed straight to the lookup, which hashes it; the ID is never logged, stored, kept in a
      // variable past this call, or put with the visitor id. A header that carries no valid ID
      // matches no list.
      // Each group's audience rule (epic viewer properties): the same for every viewer; the SDK checks
      // the properties its page passed, on the client. They are never sent here.
      const [tagRules, audiences, audienceRules] = await Promise.all([
        tagRulesForTaleGroups(pool, groupIds),
        userListAudiences(pool, zone.projectId, groupIds, perViewer ? decodeExternalUserIdHeader(idHeader) : null),
        audienceRulesForTaleGroups(pool, groupIds),
      ]);
      // No project id, user data or storage key leaves here except inside a public media URL (AD-11, AD-13).
      const body: DeliveryZone = {
        id: zone.id,
        name: zone.name,
        slug: zone.slug,
        // The project's theme (R9), complete: TaleArt's default fills every field it leaves out.
        theme: theme.resolved,
        // The zone's one display (AD-17), every setting filled with its default.
        frame: zone.frame && {
          id: zone.frame.id,
          type: zone.frame.type,
          settings: options.frameTypes.withDefaults(zone.frame.type, zone.frame.settings),
        },
        // A group targeted to user lists is shown only when the viewer is listed for it (fail
        // closed): any other is left out altogether, so the response never says which lists exist.
        // One the viewer is listed for is marked (R4).
        taleGroups: taleGroups.filter((group) => passesUserLists(audiences, group.id)).map((group) => ({
          id: group.id,
          name: group.name,
          tags: tagRules.get(group.id)?.tags ?? [],
          tagMatch: tagRules.get(group.id)?.tagMatch ?? DEFAULT_TAG_MATCH,
          audience: audienceRules.get(group.id) ?? null,
          ...(audiences.matched.has(group.id.toLowerCase()) && { userListMatched: true }),
          cover: group.cover && {
            kind: mediaKind(group.cover.contentType),
            contentType: group.cover.contentType,
            animated: group.cover.animated,
            url: publicMediaUrl(options.publicApiUrl, group.cover.key),
          },
          tales: group.tales.map((tale) => ({
            id: tale.id,
            title: tale.title,
            media: tale.media && {
              kind: mediaKind(tale.media.contentType),
              contentType: tale.media.contentType,
              url: publicMediaUrl(options.publicApiUrl, tale.media.key),
            },
            // Without hidden elements and editor-only fields (AD-15); every tale has one, its media
            // composed in while it is out of step (R16). Its media keys become public URLs; a key the
            // public route would not serve is left out (AD-11). `media` above stays for older SDKs.
            document:
              tale.document &&
              (resolveDocumentMedia(tale.document, (key) =>
                tale.mediaKeys.has(key) ? publicMediaUrl(options.publicApiUrl, key) : null,
              ) as DeliveryTaleDocument),
            // The project fonts its text uses (R18), as public URLs the SDK fetches when the tale opens.
            ...(tale.fonts.length > 0 && {
              fonts: tale.fonts.map((font) => ({
                id: font.id,
                // Native SDKs draw the text in a host font of this family name (story 9.8).
                family: font.family,
                url: publicMediaUrl(options.publicApiUrl, font.key),
                weight: font.weight,
                style: font.style,
              })),
            }),
          })),
        })),
      };
      // The answer varies by key (and by slug, which is in the URL) and by the external user ID header;
      // below it stays `private` unless DELIVERY_CACHE_SECONDS allows a viewer-less answer to be shared.
      res.setHeader('Vary', `Authorization, ${EXTERNAL_USER_ID_HEADER}`);
      if (perViewer) {
        // An answer for one viewer (epic targeting R5) is never kept by any cache, carries no ETag
        // and is never a 304, so no cached copy or validator can hand one viewer's groups to another.
        res.setHeader('Cache-Control', 'private, no-store');
        const json = Buffer.from(JSON.stringify(body));
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Length', json.length);
        res.status(200).end(json);
        return;
      }
      // Browsers keep the zone and revalidate it on every load (NFR-006): Express's ETag answers 304
      // while nothing changed, so a pause or unpublish still shows at once.
      // With a window (DELIVERY_CACHE_SECONDS) a viewer-less answer may sit in a shared cache that long:
      // the key is in Vary, and the ETag is Express's hash of the body, so it changes with any tale,
      // placement, theme or schedule state in the answer.
      const seconds = options.cacheSeconds ?? 0;
      res.setHeader('Cache-Control', seconds > 0 ? `public, max-age=${seconds}` : 'private, no-cache');
      res.json(body);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
