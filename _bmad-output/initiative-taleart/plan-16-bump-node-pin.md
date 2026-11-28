---
title: 'Bump the Node pin to the current 24.x'
type: 'chore'
ticket: '16'
created: '2026-11-28'
status: 'built'
baseline_revision: '353cfe8543a7f9bb5133de867927cd76cb0fe266'
route: 'oneshot'
route_source: 'auto'
risk: 'low'
review: 'none'
review_source: 'pinned'
lenses_ran: []
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** The Dockerfile and four workflow steps pin Node 24.10.0; the current 24.x LTS (Krypton) is 24.22.3.

**Approach:** Move every pin and doc naming it to 24.22.3 in one change.

</frozen-after-approval>

## Implementation Notes

Mechanical, under 100 lines, so oneshot. Version from https://nodejs.org/dist/index.json (v24.22.3, lts Krypton, 2026-11-10). Changed Dockerfile, release.yml (x2), docs-pages.yml, release-npm.yml, RELEASING.md, apps/cli/webpack.config.js comment, apps/docs guides-install.ts. Left alone: deploy/ docs (owned by story 14.1 work), README and engines floors ("24.10.0 or later" is a minimum, not a pin). Local pnpm-lock.yaml (gitignored) breaks Nx and the Docker build in the working tree; verified from a clean git archive export instead.
