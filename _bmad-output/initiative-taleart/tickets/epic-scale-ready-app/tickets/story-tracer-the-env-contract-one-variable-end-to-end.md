---
id: 1
type: story
title: "Tracer: the env contract, one variable end to end"
parent: epic-scale-ready-app
covers: [R27, R28]
after: []
hitl: false
risk: medium
refined: true
---

# Tracer: the env contract, one variable end to end

## Description

Adds the versioned env contract file, validates the environment against it at start, passes every contract variable through Compose, guards new variables with a test, and generates .env.example from it. Two parts moved out on 2026-11-28: the docs variable table to 14.13 and the Node bump to its own story.

## Requirements

Verify: Set an invalid value for one contract variable: start stops naming it; set an unknown variable: start warns; docker compose passes the variable to the api container; .env.example lists it; `nx test` fails when code reads a variable the contract lacks.

1. **Contract content** (R27)
   **Given** the contract file
   **Then** it lists every variable the API, the dashboard server and Compose read, each with type, default, allowed values, which process reads it, whether it is secret, and a one-line description
   **And** variables the entrypoint derives are marked derived, the CLI's own variables are not listed, and the file carries its own semantic version.

2. **Invalid value stops start** (R27)
   **Given** an invalid value for a known variable (`DATABASE_POOL_MAX=abc`, `TALEART_MCP=maybe`)
   **When** the API starts
   **Then** it exits non-zero before listening, with a message that names the variable and the rule
   **And** a secret variable's value is never printed.

3. **Unknown variable only warns** (R27)
   **Given** an unknown variable with a prefix the contract declares (`TALEART_TYPO=1`)
   **When** the API starts
   **Then** it starts and logs one warning naming the variable
   **And** variables with other names (`PATH`, `HOME`) are ignored silently.

4. **Empty means unset** (R27, R28)
   **Given** Compose passes an empty value for a variable the operator did not set
   **When** the API starts
   **Then** it uses the default and reports no error.

5. **Defaults unchanged** (R28)
   **Given** an environment with only the variables the previous release required
   **When** the new image starts
   **Then** it starts and behaves as before
   **And** the existing unit and end-to-end suites pass unchanged, and an `.env` from the previous release starts the new image.

6. **Compose passthrough** (R27)
   **Given** a contract variable marked for the API
   **When** it is set in `.env`
   **Then** `docker compose config` shows it on the api container
   **And** a test fails when a contract variable for the API is missing from the service, or when Compose passes one the contract lacks.

7. **Guard** (R27)
   **Given** a change that reads a new variable in the API or the dashboard server
   **When** `nx test` runs
   **Then** it fails and names the variable until the contract lists it
   **And** it catches variables read through the existing helpers (`sdkBuildsFromEnv`, `deliveryRateLimitFromEnv` and similar), not only direct `process.env` reads.

8. **Generated `.env.example`** (R27)
   **Given** the contract
   **Then** `.env.example` is generated from it and keeps today's explanations
   **And** a test fails when the committed file differs from the generated one.

9. **`.env.docker.example` stays hand-written but checked** (R27)
   **Then** every variable it documents exists in the contract and every value it sets is valid for that variable (quick-try overrides such as `TALEART_SETUP_PASSWORD=true` stay), and a test fails otherwise.

10. **Start-up line** (R27)
    **When** the API starts
    **Then** it logs the contract version it validated against.

## Boundaries

- Must not change: existing variable names and defaults, the quick-try `.env.docker.example`, and Compose's behaviour with a previous `.env`.
- Out: new variables for S3, the limiter, jobs and cache windows (their own stories add them); the docs variable table (14.13); the Node bump (14.16); a CI workflow that runs tests.

## References

- parent — _bmad-output/initiative-taleart/tickets/epic-scale-ready-app/epic-scale-ready-app.md
- architecture — _bmad-output/initiative-taleart/architecture-scale-deployment/architecture-scale-deployment.md, AD-18 and AD-19
- architecture — _bmad-output/initiative-taleart/architecture-taleart/architecture-taleart.md, Consistency Conventions (Config)

## Notes

- Assumption: the contract file lives at `deploy/contract/env-contract.json` and starts with the variables that exist today, adding none; later stories add their own variables to it.
- Decision (2026-11-28): criterion 9 checks names and valid values, not equal defaults, because the quick-try file differs on purpose (owner picked the recommended option).
- Decision (2026-11-28): the Node bump moved to story 14.16 and the docs variable table to 14.13 (owner approved the refine).
- Note: no workflow runs tests today (story 1.2 was dropped); the guard in criterion 7 is a test under `nx test`.
- Risk (medium): this story is the widest in the epic (contract, start-up check, Compose, two generators, CI check); if it grows past one session, split the generators and the CI check into a second story rather than shrinking the check.
