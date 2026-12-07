---
type: epic
title: "AWS blueprint: a trial profile and a scale profile from one contract"
parent: initiative-taleart
covers: []
sources: [_bmad-output/initiative-taleart/architecture-scale-deployment/architecture-scale-deployment.md]
companions: [_bmad-output/initiative-taleart/architecture-scale-deployment/architecture-scale-deployment.md]
after: []
refined: true
risk: high
---

# AWS blueprint: a trial profile and a scale profile from one contract

## Description

A separate repository, `taleart-aws-blueprint` (name to confirm), holds plain Terraform or OpenTofu that deploys the TaleArt image on AWS in two profiles, and a Torque blueprint that governs it. `trial` is one EC2 instance running the Compose file with media on S3, cheap enough to try inside the account's credits. `scale` is Fargate, RDS, S3 and CloudFront. Both consume the same image and only the variables named in the app repository's env contract. Decisions are AD-26 and AD-27 of the scale-deployment spine.

## Outcome

A prospective client can deploy TaleArt in their own AWS account in about half an hour, try it for the cost the docs state, tear it down in one command, and later re-apply the `scale` profile and move their data.

## Requirements

R37 (spine AD-26): the `trial` profile deploys one instance running the TaleArt image with media on S3, no load balancer and no NAT gateway, and tears down completely in one command.
Shows it was met: from a fresh account, apply ends with a working dashboard URL and an upload stored in S3; destroy leaves no billable resource.

R38 (spine AD-26, AD-19): both profiles set only variables named in the app repository's contract, at a pinned contract version, and run the same image tag.
Shows it was met: a CI check fails the blueprint when it sets an unknown variable or targets a contract version the image does not meet.

R39 (spine AD-27): each profile publishes `profile-facts.json` with region, date, per-line prices from the AWS Price List API, the Free Tier page link and date, and the latest benchmark run, valid against the schema owned by the app repository.
Shows it was met: the docs build in the app repository accepts the file; a missing region, date or link makes it fail; the public IPv4 charge is in the trial estimate.

R40 (spine AD-26): the `scale` profile runs at least two API tasks, a dashboard task, one-off migrate and jobs tasks, RDS PostgreSQL, S3 and CloudFront, and is documented as needing a Paid plan until the Free Tier page says otherwise.
Shows it was met: after apply, a rolling deploy keeps `/api/v1/ready` green, and the two-instance checks from epic 14 pass against it.

R41 (spine AD-26): an operator moves from `trial` to `scale` without losing data.
Shows it was met: a documented dump-and-restore plus re-apply keeps every tale, and media is already in S3.

## Constraints

- Plain Terraform or OpenTofu is the logic; Torque governs it as a blueprint and holds none of the logic (owner, 2026-11-28).
- The blueprint never patches the app and never sets a variable the contract does not list (AD-19, AD-26).
- RDS Proxy is not used while the migration and media locks are session advisory locks (AD-26).
- Free Tier facts come from the AWS Free Tier page, prices from the Price List API; docs figures show region, date and an Amazon link (owner, 2026-11-28; AD-27).
- The trial instance type is read from the AWS CLI at apply time, never hard-coded.

## Done when

- A fresh AWS account applies `trial`, shows the dashboard, stores media in S3, and destroys cleanly.
- `scale` applies, serves from two API tasks, survives a rolling deploy, and passes the epic 14 two-instance checks.
- `profile-facts.json` for each profile passes the app repository's docs build and its figures carry region, date, Amazon link and benchmark run id.
- Torque deploys either profile from the blueprint.

## Boundaries

- Touch point: the env contract, the image, the bench harness and the schemas — owner: epic-scale-ready-app.
- Out: other clouds, multi-region and disaster recovery, a read replica, RDS Proxy, a hosted TaleArt offer.
- Must not change: the app repository's code, except through epic 14.

## References

- parent — `_bmad-output/initiative-taleart/initiative-taleart.md`
- architecture — `_bmad-output/initiative-taleart/architecture-scale-deployment/architecture-scale-deployment.md`, AD-19, AD-26, AD-27
- epic — `_bmad-output/initiative-taleart/tickets/epic-scale-ready-app/epic-scale-ready-app.md`

## Notes

- Decision (2026-11-28): the tracer bullet is story 1, the `trial` profile applied in a fresh account (hitl: the owner creates the repository and supplies the AWS account).
- Decision (2026-11-28): the breakdown has a refactor sweep (5); no closing end-to-end suite, because epic 14's suite and story 3 run against the deployed profile.
- Decision (2026-11-28): R37 to R41 extend the numbering after R36.
- Open question: the repository's name; the owner's pick is `taleart-aws-blueprint` under their GitHub account.
- Open question: which instance type the trial uses and whether it meets the 2 vCPU, 4 GB floor; measured by story 2, never assumed.
- Open question: whether the free plan covers ALB, Fargate, CloudFront and RDS; confirmed against the AWS Free Tier page in story 3.
- Decision (2026-12-07, owner): "Don't measure it, make an assumption based on AWS docs. I don't have a trial now; we will test it later or if someone has an issue." The docs publish estimated AWS prices and assumed capacity, labelled as estimates (spine AD-27 as amended), instead of "Not measured yet". Epic 15's verification in a real account (story 15.1's apply, story 15.2's bench run and measured facts) is postponed by the owner; nothing is marked verified or measured. The open questions above about the instance type and capacity are answered only by assumption until then.
- Waits on epic 14 because: the blueprint consumes its contract, S3 adapter and bench.
