---
id: 1
type: story
title: "Tracer: the env contract, one variable end to end"
parent: epic-scale-ready-app
covers: [R27, R28]
after: []
hitl: false
risk: medium
---

# Tracer: the env contract, one variable end to end

## Description

Adds the versioned contract file, validates the environment against it at start, passes every contract variable through Compose, and generates .env.example and a docs table from it; bumps the stale Node pin.

## Requirements

Verify: Set an invalid value for one contract variable: start stops naming it; set an unknown variable: start warns; docker compose passes the variable to the api container; .env.example and the docs table list it; CI fails when code reads a variable the contract lacks.

## References

- parent — _bmad-output/initiative-taleart/tickets/epic-scale-ready-app/epic-scale-ready-app.md
- architecture — _bmad-output/initiative-taleart/architecture-scale-deployment/architecture-scale-deployment.md, AD-18 and AD-19
- architecture — _bmad-output/initiative-taleart/architecture-taleart/architecture-taleart.md, Consistency Conventions (Config)

## Notes

- Assumption: the contract file lives at `deploy/contract/env-contract.json` and starts with the variables that exist today, adding none; later stories add their own variables to it.
- Assumption: the Dockerfile Node pin (24.10.0) is bumped to the current 24.x in this story, and the build and tests pass on it.
- Risk (medium): this story is the widest in the epic (contract, start-up check, Compose, two generators, CI check); if it grows past one session, split the generators and the CI check into a second story rather than shrinking the check.
