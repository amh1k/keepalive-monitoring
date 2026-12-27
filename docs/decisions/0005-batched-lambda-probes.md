# 5. Probes run on AWS Lambda, in batches every 20 seconds

- **Date:** 2026-12-08, first version of the spec

## Context

Checks must run from several regions. Always-on probes could start each check exactly on time, but each region would need a paid server or container. The spec set a budget of about $1 to $2 a month. AWS Lambda has a free allowance, which the spec gives as about one million calls a month.

## Decision

One Go probe runs as a Lambda function in Frankfurt, Virginia and Singapore. Every 20 seconds the scheduler collects the checks that are due and sends them to each region in signed calls of at most 50 checks.

The first check of a new monitor and the demo's buttons skip the wait. After 100,000 such calls in a month they wait like the others.

## Consequences

**Good**

- No probe servers have to be run or patched.
- One call per region every 20 seconds is about 390,000 calls a month, below the allowance.

**Bad**

- A check can start up to 20 seconds after its scheduled time.
- More than 50 due checks need more calls. At the limit of 300 monitors, all checked every 30 seconds, a tick needs up to 4 calls per region. That is up to about 1.6 million calls a month, above the allowance the spec assumes.
- A Lambda keeps no shared state, so the limit of about one request per second per site and region is enforced in the scheduler (D31).
- All three regions belong to one provider.

## Sources

- [Product spec](../PRODUCT_SPEC.md), sections 6.5.1, 6.7 and 12.4
- [M3 plan](../../M3-PLAN.md), D31, D32 and D46; [M4 plan](../../M4-PLAN.md), D60
- `services/scheduler/internal/scheduler/service.go`, `dispatch.go`, `fastlane.go` and `politeness.go`
- `infra/aws/probes/main.tf`, `infra/aws/modules/probe/main.tf`

The number for 300 monitors is calculated from these limits, not measured.
