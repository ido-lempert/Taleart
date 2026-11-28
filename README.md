<p align="center"><img src="branding/taleart-logo.svg" width="160" alt="TaleArt logo"></p>

# TaleArt

Stories and promo banners for your own site or app. Self-hosted dashboard, API and Web SDK.

## What it does

You create a zone (a spot on your site), add a tale group with images, video or text, turn it on, and paste a snippet. The zone shows a stories bar or a promo banner.

## Quickstart

1. Set up TaleArt and name your project.
2. Create a zone: Stories bar, Promo banner or Blank.
3. Add a tale group with images or video.
4. Turn the group On.
5. Copy the snippet from the Install tab. Full steps: https://taleart.lempert.site/

## Requirements

Want it running in minutes? `docker compose --env-file .env.docker.example up -d --build` starts everything on http://localhost:8080. Guide: https://taleart.lempert.site/docker


Node.js 24.10.0 or later. A PostgreSQL database.

## Run the checks

CI (`.github/workflows/ci.yml`) runs the tests, lint and build on every push and pull request. Locally, with Docker:

```sh
docker run -d --name taleart-test-db -e POSTGRES_USER=taleart -e POSTGRES_PASSWORD=taleart -e POSTGRES_DB=taleart_test -p 5432:5432 postgres:16-alpine
eval "$(libs/server/storage/test-backend/start.sh)"   # the pinned S3-compatible store; sets the S3_TEST_* variables
export TEST_DATABASE_URL=postgres://taleart:taleart@localhost:5432/taleart_test   # a database whose name ends in _test
npx nx run-many -t test,lint,build --exclude='*-e2e,android-sdk,ios-sdk,mobile-sdk,taller,taller-android,sdk-sample'
```

`scale-suite` (`apps/scale-suite`, the two-instance end-to-end suite) is part of that run. It starts the built API (`dist/apps/api/main.js`) as real processes, two web instances and a migrate task on one throwaway `taleart_scale_*` database made on the `TEST_DATABASE_URL` server, with `LIMITER_STORE=postgres` and one S3-compatible bucket, and checks the scale claims together: a shared sign-in throttle, media and SDK builds identical from either instance, a stale-schema task not ready, SIGTERM with an open MCP stream, jobs run once, buffered events flushed on stop. It uses `S3_TEST_ENDPOINT` when set, else starts and removes its own Garage container (`taleart-scale-garage-<pid>`); without Docker it skips locally with the reason and fails when `CI=true`. Run it alone with `npx nx test scale-suite` (about 25 s).

Without `S3_TEST_ENDPOINT` the S3 specs skip locally; CI has a guard step that fails the job if they did. CI also drops the Gradle plugin from `nx.json` (no Java needed); locally, the native SDK projects need Java or the same edit. `api:test` includes the environment contract guard. Remove the containers with `docker rm -f taleart-test-db taleart-s3-test`.

## Status

Web SDK is the main path. The Android and iOS SDKs have been tested on the Android emulator and the iOS simulator, but not yet on physical devices.

## Legal

[Terms of service](https://taleart.lempert.site/legal/terms) · [Privacy policy](https://taleart.lempert.site/legal/privacy) · [Accessibility statement](https://taleart.lempert.site/legal/accessibility)

## Built with AI help

Docs and the demo were prepared with an AI assistant. The creator reviews all changes.
