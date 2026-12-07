# Self-hosting TaleArt with Docker

One `docker compose up` runs the whole install: PostgreSQL, the API, the dashboard and a small Caddy proxy
that gives them a single address (passkeys and the session cookie need the dashboard and the API on the same
origin).

```
browser ──► proxy (Caddy, :80/:443) ──┬─ /api/*  /delivery/*  /media/*  /sdk/*  ──► api (:3333) ──► db (postgres:16)
                                      └─ everything else ───────────────────────► dashboard (:4000, Angular SSR)
```

Only the proxy publishes ports. The database, the API and the dashboard are reachable only inside the compose
network.

## Requirements

Docker Engine 24+ with the Compose plugin (v2.24+), 2 GB of RAM for running it and about 6 GB free during the
first build (the images are built from this repository: Node 24.22.3, Nx, Angular). Works on amd64 and arm64.

## Quick try (about five minutes, nothing to configure)

```sh
git clone <this repository> taleart && cd taleart
docker compose --env-file .env.docker.example up -d --build
```

Open <http://localhost:8080>. The values in `.env.docker.example` are public placeholders (database password,
secret key, setup password turned on): use them only on your own machine.

## A real install

```sh
git clone <this repository> taleart && cd taleart
cp .env.docker.example .env
```

Edit `.env`:

1. `TALEART_URL=https://taleart.example.com`: the address people open. Point that name's DNS at the server and
   open ports 80 and 443; the proxy gets and renews the certificate by itself.
2. `TALEART_HTTP_PORT=80` and `TALEART_HTTPS_PORT=443`.
3. `POSTGRES_PASSWORD`: `openssl rand -hex 24`. Compose refuses to start while it is empty.
4. `TALEART_SECRET_KEY`: `openssl rand -base64 32`. Keep a copy: it encrypts the sign-in provider secrets
   stored in the database.
5. `TALEART_SETUP_PASSWORD=false` (the default) so the first admin must use a passkey.
6. `TALEART_SEED_DEMO=false` (the default when the variable is missing), so no demo project is made. The quick
   try file turns it on.

Then:

```sh
docker compose up -d --build
docker compose ps          # db, api, dashboard and proxy should be "healthy"
```

Open `https://taleart.example.com`.

## First run

The first visit shows the setup screen. Create the administrator there (a passkey, or a username and password
when `TALEART_SETUP_PASSWORD=true`); setup is available only until the first admin exists. Then create a
project, copy its key and add the Web SDK to your site:
`<script src="https://taleart.example.com/sdk/v1/taleart.js"></script>`.

## Demo data

A new install is empty, which makes for dull screens and screenshots. The demo seed fills it with a made-up
furniture store's campaign, "Spring Campaign" (brand "Nordic Home", fictional products, pictures drawn for this
repository): a theme, three zones (a ring bar, a rotating banner and a poster bar), five tale groups with
covers and tags, thirteen tales (pictures, text, buttons, a countdown, a promo code, a poll, a quiz, a rating
and a reaction; one scheduled, one hidden), a user list and a small team.

In the Docker quick try it is on (`TALEART_SEED_DEMO=true` in `.env.docker.example`): when the first admin
finishes setup, the API makes the project for them within a few seconds, through its own Management API. It
runs once, only for the first admin of an install that has no other user, and its short-lived token is revoked
at the end. Leave it `false` on a real install. Turning it on later does nothing: setup has happened already.

On any other install, an admin runs one command with an API token (Settings > API tokens in the dashboard):

```sh
export TALEART_API_URL=http://localhost:8080 TALEART_TOKEN=tat_...
taleart seed-demo --dry-run     # checks the install and says what it would make
taleart seed-demo
```

Each zone gets a zone key (so the zones read as installed); `taleart seed-demo` prints them once, and the dashboard's
rotate button shows a fresh one. A second run does nothing: a project called "Spring Campaign" is the marker. The command refuses an install
whose admin already has other projects; `--force` adds the demo anyway (as "Spring Campaign 2" when the first
one exists). The command makes everything but the team: no API token may create a user or an invitation, so
the team comes only with `TALEART_SEED_DEMO`: Pia (publisher), Elin (editor), Viktor (viewer, access ends in
14 days) and Olle (editor, access already ended) with `example.com` emails and no way to sign in (no passkey,
password or provider), and two pending invitations (publisher, viewer). A project cannot be deleted through
the API, so remove the demo by starting from a fresh database (`docker compose down -v`).

## Passkeys need https

Browsers register passkeys only on `https://` addresses and on `http://localhost`. `http://192.168.x.x` or an
`http://` name does not work: use a real domain with https, or `localhost`. The passkey is bound to the domain in
`TALEART_URL`; changing the domain later makes existing passkeys unusable.

## Environment variables

The docs site lists the same variables in a table generated from `deploy/contract/env-contract.json` (run `nx run docs:generate-docs-data` after changing the contract; a docs test fails when the committed table is stale). The table below is the short operator view.

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `TALEART_URL` | yes | none | The public address (`https://taleart.example.com` or `http://localhost:8080`). Sets the passkey domain and origin, the public media/SDK URL and the dashboard's allowed host. `https://` turns on automatic certificates. |
| `POSTGRES_PASSWORD` | yes | none | Password of the `taleart` database user. |
| `TALEART_SECRET_KEY` | recommended | empty | 32 random bytes, base64. Without it the API refuses to save sign-in provider secrets. |
| `TALEART_SETUP_PASSWORD` | no | `false` | `true`: the first admin may use a username and password instead of a passkey. |
| `TALEART_SEED_DEMO` | no | `false` | `true`: right after the first admin finishes setup, make the demo project (see Demo data). Quick try only. |
| `TALEART_HTTP_PORT`, `TALEART_HTTPS_PORT` | no | `80`, `443` | Host ports of the proxy. |
| `TALEART_VERSION` | no | `local` | Tag of the images. `local` builds them here; `latest` or a version (`0.1.0`) pulls `lempert/taleart-api` and `lempert/taleart-dashboard` from Docker Hub (run `docker compose pull` first). |
| `TRUST_PROXY` | no | `1` | Proxies in front of the API (hop count or addresses); used for per-address rate limits. |
| `DELIVERY_RATE_LIMIT_BURST`, `DELIVERY_RATE_LIMIT_PER_SECOND` | no | built-in | Delivery API limit per visitor; burst `0` turns it off. |
| `DATABASE_POOL_MAX` | no | `20` | Database connections the API holds. Instances x this value must stay at or under the database's `max_connections`, less the connections kept for admin tools and monitoring (the start-up migration uses a connection of the same pool). |
| `DATABASE_SSL_CA` | no | empty | A custom root certificate for the database's TLS: a PEM file path in the container, or the PEM text. With it the server's certificate and host name are checked against it, with or without `sslmode` in `DATABASE_URL`; `sslmode=no-verify` checks nothing and `sslmode=disable` stays unencrypted. A bad value stops the API at start. |
| `TALEART_METRICS` | no | `off` | `on` serves Prometheus metrics at `/metrics` for the bearer token in `TALEART_METRICS_TOKEN`; `off` leaves it a 404. `on` without a token stops the API at start. |
| `TALEART_METRICS_TOKEN` | with metrics on | empty | The bearer token a scrape of `/metrics` sends. Use a long random value. |
| `SDK_BUILDS_KEPT` | no | `5` | Web SDK builds kept at their pinned URLs. With `MEDIA_STORAGE=s3` they are kept in the bucket under `sdk-builds/` (inside `S3_PREFIX`) instead of the `sdk-builds` volume, so any instance serves any pinned build. |
| `MEDIA_STORAGE` | no | `disk` | `disk` keeps media in the `media` volume. `s3` keeps it in an S3 bucket: set `S3_BUCKET` and `S3_REGION`, optionally `S3_ENDPOINT` (an S3-compatible store; path-style addressing) and `S3_PREFIX` (a folder in the bucket). Keep Block Public Access on: the API decides what is public and streams the file, so TaleArt never needs the bucket to be public. AWS credentials come from the standard AWS chain (`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` set on the `api` service, or an instance, task or pod role); TaleArt has no variable for them. |
| `MEDIA_CACHE_SECONDS` | no | `0` | Seconds a CDN or browser may reuse public media without asking (`Cache-Control: public, max-age=N, stale-while-revalidate=N`). `0` revalidates on every use. Unpublished media can stay visible for up to N plus N seconds in a cache, plus the API's 30 s publication cache. |
| `DELIVERY_CACHE_SECONDS` | no | `0` | Seconds a CDN or browser may reuse a Delivery zone answer that has no external user ID (`public, max-age=N` with an ETag). `0` keeps `private, no-cache`. A schedule start or end, a pause, an unpublish or a revoked key can show up to N seconds late. Answers for an external user ID stay `private, no-store`. |
| `EVENT_SINK` | no | `direct` | `direct` inserts each request's analytics events before it answers. `buffered` batches them in process (`EVENT_BUFFER_MAX` default `10000`, `EVENT_BATCH_SIZE` `500`, `EVENT_FLUSH_INTERVAL_MS` `1000`), answers 202 before they are stored and 503 with `Retry-After` past the bound; a hard kill loses the events not yet written, a normal stop writes them first. |
| `EVENT_PARTITIONING` | no | `off` | `on` lets the jobs task move the analytics events to a table partitioned by month of receive time, while events keep arriving; retention then drops whole months. See the analytics reference. |
| `TALEART_MIGRATE` | no | `auto` | `auto` migrates at start; `only` migrates and exits 0 (a migrate task); `off` never migrates and serves only once the schema version row is current (`/api/v1/ready` answers 503 naming `schema` until then). |
| `TALEART_JOBS` | no | `on` | `off` declares a web-only task that runs none of the background jobs (retention, tale media continuation, orphan-file sweepers, the limiter delete). Each job runs under its own PostgreSQL advisory lock, so any number of tasks may have them on. |
| `TALEART_SWEEP`, `TALEART_SWEEP_INTERVAL_HOURS` | no | `dry-run`, `24` | What the orphan-file sweepers do (`dry-run` only logs, `on` removes, `off` never schedules) and the hours between runs. |
| `LIMITER_STORE` | no | `memory` | `postgres` keeps the sign-in and token failure counters in a shared UNLOGGED table, so several instances count together; a store error refuses the attempt with a 503. Needs one task with `TALEART_JOBS=on` for the hourly delete of ended counters. |
| `TALEART_INSTANCES` | no | `1` | How many API instances the deployment runs. Above 1 with `LIMITER_STORE=memory` stops the API at start. |

The API also reads `PROJECT_MEDIA_MAX_FILES`, `PROJECT_MEDIA_MAX_BYTES`, `RP_ID`, `RP_ORIGIN` and
`PUBLIC_API_URL` (the last three are derived from `TALEART_URL`; set them in `docker-compose.yml` under `api`
only to override).

## Facts for the docs

The docs show a price or a capacity number only from a validated facts file. Put a profile's `profile-facts.json` in `apps/docs/src/content/profile-facts/` (one file per option) and the bench result files it cites in `apps/docs/src/content/bench-results/`. A figure is `measured` (the default) or `estimate` (spine AD-27; schema 1.1.0). The docs build (`nx run docs:generate-docs-data`) fails when:

| Figure | Needs |
| --- | --- |
| Any | A region and the date it was verified; a price also needs an Amazon (amazon.com or amazonaws.com) link and the Free Tier page with the date it was read. |
| `measured` capacity or price | A benchmark run id (`latestBenchmarkRunId`, and per capacity entry) found in one of those bench results. |
| `estimate` price | The file's written `assumptions`, a `monthlyQuantity`, and the price list's `publicationDate`. No run id. |
| `estimate` capacity | The file's `assumptions`, a `basis`, and the viewer inputs, whose arithmetic the build checks. No run id. |

The committed files are estimates, which the docs label as such. An option with no file shows "Not measured yet".

## Data and volumes

| Volume | Holds |
| --- | --- |
| `taleart_db-data` | the PostgreSQL data |
| `taleart_media` | uploaded media files (`/data/media` in the api) |
| `taleart_sdk-builds` | earlier Web SDK builds, so pages that pin them keep working |
| `taleart_caddy-data` | certificates (keep it, or Let's Encrypt limits may bite on re-issue) |

## Backups

```sh
# database
docker compose exec -T db pg_dump -U taleart -Fc taleart > taleart-$(date +%F).dump
# media files
docker run --rm -v taleart_media:/data -v "$PWD":/backup alpine tar czf /backup/media-$(date +%F).tgz -C /data .
# restore the database into an empty install
docker compose exec -T db pg_restore -U taleart -d taleart --clean --if-exists < taleart-2026-01-01.dump
```

Back up `.env` (the secret key in particular) with them.

## Upgrades

```sh
git pull
docker compose up -d --build
```

The API applies database migrations itself when it starts. They only go forward: take a database backup
before an upgrade, because there is no automatic way back to an older version.

## Logs, status, stopping

```sh
docker compose logs -f api            # structured JSON, one line per entry
docker compose logs -f proxy dashboard
docker compose ps
docker compose down                   # stops; data stays in the volumes
docker compose down -v                # stops AND DELETES the database, media and certificates
```

## Behind a reverse proxy you already run

Do not publish the bundled proxy; publish the api and the dashboard on loopback instead:

```sh
docker compose -f docker-compose.yml -f deploy/docker-compose.external-proxy.yml up -d --build
```

Set `TALEART_URL` to the address your proxy serves. Route `/api/`, `/delivery/`, `/media/` and `/sdk/` to
`127.0.0.1:3333` and everything else to `127.0.0.1:4000`, keep the original `Host` header, send
`X-Forwarded-For`, and allow bodies of at least 100 MB and requests of 300 s. nginx:

```nginx
server {
  server_name taleart.example.com;                # listen 443 ssl; certificates as usual
  client_max_body_size 110m;
  proxy_read_timeout 300s;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $remote_addr;  # one trusted hop: TRUST_PROXY=1
  proxy_set_header X-Forwarded-Proto $scheme;
  location ~ ^/(api|delivery|media|sdk)/ { proxy_pass http://127.0.0.1:3333; }
  location / { proxy_pass http://127.0.0.1:4000; }
}
```

If another proxy (a CDN, a load balancer) sits in front of yours, use `$proxy_add_x_forwarded_for` and set
`TRUST_PROXY=2`.

## Starting over

`docker compose down -v` deletes everything, including the administrator. To reset only the setup, restore a
database backup. Changing `POSTGRES_PASSWORD` in `.env` after the first start does not change the existing
database user: change it with `ALTER USER taleart PASSWORD '...'` in `docker compose exec db psql -U taleart`.

## Limits

Uploads: media 100 MB, user-list CSV 50 MB, fonts 500 KB, covers 10 MB; the proxy adds no limit of its own and
no read timeout (the API allows a request 300 s). Images are built on the machine that runs compose; to build
for another architecture use `docker buildx build --platform linux/amd64 --target api -t taleart/api .`.
