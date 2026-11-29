---
title: 'Tracer: the trial profile in a fresh account (offline part)'
type: 'feature'
ticket: 1
created: '2026-11-29'
status: 'built'
baseline_revision: 'e122117c071a438105aa2293641a7a4759abf2ca'
route: 'full'
route_source: 'auto'
risk: 'high'
review: 'quick'
review_source: 'auto'
lenses_ran: []
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** There is no blueprint repository. R37 and R38 need a `trial` profile that deploys one EC2 instance running the TaleArt Compose file with media on S3, tears down in one command, and sets only variables the app's env contract names.

**Approach:** Build, in the new repository `/Users/idolempert/WebstormProjects/taleart-aws-blueprint` (remote `ido-lempert/taleart-aws-blueprint`, never pushed from here), the OpenTofu module `modules/trial`, an example root module, a vendored contract with a pin, a contract check script, `tofu test` plan assertions, CI and a README with the owner's verification steps. Everything that needs a real AWS account is left to the owner.

## Boundaries & Constraints

**Always:** Pinned OpenTofu and AWS provider, run from a pinned Docker image. `taleart_ref` and `taleart_version` are required with no default. No load balancer, NAT gateway or RDS. S3 Block Public Access fully on, encrypted bucket and EBS, IMDSv2 required with hop limit 2, ingress only 80 and 443, no SSH (SSM Session Manager). Instance type is never hard-coded: chosen from free-tier-eligible types with at least 2 vCPU and 2 GiB, overridable. Tags `Project=taleart`, `Profile=trial` through provider `default_tags`. The `.env` sets only contract variables. No prices are invented.

**Never:** `tofu apply`, any `aws` CLI call or credential use, reading `~/.aws`, `git push`, attribution trailers, skipping hooks. No changes to the app repository, and no taleart files other than this plan.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Default apply | `taleart_ref`, `taleart_version` set | EC2 + EIP + S3, URL `https://<ip-dashes>.sslip.io` | none |
| Own name | `domain` set | `TALEART_URL=https://<domain>` | none |
| No TLS | `enable_tls=false` | `http://<ip>`, passkeys unavailable | documented |
| No fitting free type | filter yields no type with 2 vCPU, 2 GiB | plan stops with a message naming `instance_type` | precondition |
| Unknown variable | template sets a name the contract lacks, or one with `composePass: false` | check script exits 1 naming it | script |

</frozen-after-approval>

## Code Map

- `deploy/contract/env-contract.json` (app repo, contract 1.5.0, last changed in `ac0f4601`) -- vendored copy; variables MEDIA_STORAGE, S3_BUCKET, S3_REGION, S3_PREFIX, TALEART_URL, TALEART_SETUP_PASSWORD, TALEART_SECRET_KEY, POSTGRES_PASSWORD, TALEART_VERSION are the ones the module sets.
- `docker-compose.yml`, `deploy/Caddyfile`, `deploy/caddy-entrypoint.sh` (app repo) -- fetched at apply time at `taleart_ref`; compose images are `lempert/taleart-{api,dashboard}:${TALEART_VERSION}`; proxy publishes 80/443.
- `libs/server/storage/src/lib/s3-storage.ts` -- the API calls Put/Get/Head/Delete/DeleteObjects, multipart Upload and ListObjectsV2 with `Prefix = S3_PREFIX/...`: the instance policy is limited to those on the bucket under the prefix.
- New repo: `modules/trial/`, `examples/trial/`, `contract/`, `scripts/`, `.github/workflows/ci.yml`, `README.md`, `LICENSE`.

## Tasks & Acceptance

**Execution:**
- [x] scaffold: LICENSE, `.gitignore`, `.opentofu-version`, `.tflint.hcl`
- [x] `modules/trial` -- network, SG, IAM, S3, EC2, EIP, cloud-init, outputs
- [x] `examples/trial` -- root module, provider with default_tags, tfvars example
- [x] `contract/` and `scripts/check-contract.mjs` with a node test
- [x] `modules/trial/tests/*.tftest.hcl` -- mock-provider assertions
- [x] `.github/workflows/ci.yml`; README

**Acceptance Criteria:**
- Given the repo, when fmt -check, init -backend=false, validate, test, tflint, the contract check and actionlint run, then all pass offline.
- Given a template that sets an unknown contract variable, when the check runs, then it fails naming the variable.
- Given the README, when the owner follows the verification steps in a fresh account, then story 15.1's verify line can be judged (not run here).

## Implementation Notes

Built 2026-11-29 in `/Users/idolempert/WebstormProjects/taleart-aws-blueprint` (7 local commits on `main`, never pushed). Status is `built`, not `done`: the story's Done needs the owner's real apply.

**Pinned versions** (checked 2026-11-29): OpenTofu 1.13.10 (github.com/opentofu/opentofu releases/latest, image `ghcr.io/opentofu/opentofu:1.13.10`); AWS provider 6.74.0, constraint `~> 6.0` (registry.opentofu.org); random provider 3.9.1, `~> 3.7`; tflint v0.66.0 with the aws ruleset 0.50.0; actionlint 1.7.12; Docker Compose plugin v5.8.1 with the SHA-256 files of its release.

**Decisions (2026-11-29)**
- Amazon Linux 2023's repositories carry `docker` but no Compose plugin (checked with `dnf` in the public AL2023 image), so cloud-init installs the pinned upstream Compose release and verifies its SHA-256. Deviates from "from the AL2023 repos".
- Instance type: `free-tier-eligible` is the only server-side filter; vCPU and memory are compared in HCL on `aws_ec2_instance_type` (EC2 filters match exactly, not at-least). Smallest by memory, then vCPUs, then name; x86_64 preferred when a type supports both. Floor 2 vCPU and 2048 MiB as variables (the spine's NFR-006 floor is 4 GB; the trial claims no capacity until story 2).
- `ignore_changes = [ami, user_data]` and no `user_data_replace_on_change`: the database sits on the instance, so a later apply must never replace it. Changing `taleart_ref` or `taleart_version` needs destroy and apply (documented).
- S3 policy: object actions only on `taleart/*` (S3_PREFIX=taleart); `ListBucket` on the bucket with NO `s3:prefix` condition (amended after the coordinator's finding: with the condition a missing key answers 403 instead of 404 and `/api/v1/ready` would stay 503); tests pin it. Bucket policy holds only a deny for non-TLS requests; ACLs disabled.
- Secrets: `random_password` (no specials) and `random_bytes` 32 base64. The `.env` is passed as base64 in user_data.
- `default_tags` live in the example root module (a module cannot set provider tags); CI greps for them.
- The contract check reads `modules/*/templates/env*.tftpl`, the file the instance's `.env` is rendered from, plus `contract/PIN` (version and SHA-256).
- "No NAT/LB/RDS" and "no default" tests read the module's `.tf` files with `file()` and a regex inside `tofu test`.
- Repository files: the app repo is `https://github.com/ido-lempert/Taleart` (from `git remote -v`); the blueprint clone was empty.

**Offline checks run, all passing:** `tofu fmt -check -recursive`; `init -backend=false` and `validate` for `modules/trial` and `examples/trial`; `tofu test` (13 runs, mock providers; two mutations confirmed they fail); tflint (terraform recommended plus aws ruleset, no deep check); actionlint on the workflow; `node --test scripts/*.test.mjs` (10) and `node scripts/check-contract.mjs`; user data rendered with `tofu console`.

**Not run offline (need a real account):** `tofu plan` against AWS (live `free-tier-eligible` result, the SSM AMI parameter, the default subnet), `tofu apply`, cloud-init success on the instance, Compose pulling the images (Docker Hub has only `edge`), the Let's Encrypt certificate through sslip.io, the container reaching role credentials with hop limit 2, the setup flow, an image upload landing in S3, the IAM policy being enough for the app's S3 calls, `tofu destroy` leaving nothing billable, GitHub Actions itself. Also not built: the R38 half "targets a contract version the image does not meet" (the image publishes no contract version yet).

## Plan Change Log

## Review Triage Log

Quick review 2026-11-29 (self-review of the diff, no separate reviewers). Verdicts: 1 high (fixed), 1 medium (recorded), 0 low.
- high, patched: `user_data_replace_on_change = true` would have destroyed the unbacked-up database on any ref or version change; replaced by `ignore_changes = [ami, user_data]`, documented in the README.
- medium, open for the owner's apply: `ListBucket` is restricted to the `taleart/*` prefix; if the app's readiness check lists elsewhere, `/api/v1/ready` fails.

## Design Notes

- Env file lives in `modules/trial/templates/env.tftpl`; the contract script reads it, so the check covers what is really rendered.
- The spine's NFR-006 floor is 2 vCPU, 4 GB; the owner's brief for this story sets 2 vCPU, 2 GiB for the trial's instance filter, and the trial claims no capacity until story 2 measures it.

## Verification

**Commands:**
- `docker run ... ghcr.io/opentofu/opentofu:1.13.10 fmt -check -recursive`, `init -backend=false`, `validate`, `test` -- expected: success
- `node --test scripts/` and `node scripts/check-contract.mjs` -- expected: success

**Manual checks (if no CLI):**
- The owner's real apply (see README, Owner verification).
