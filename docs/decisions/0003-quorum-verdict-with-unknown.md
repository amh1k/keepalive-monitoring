# 3. Regions vote, and too few votes mean UNKNOWN

- **Date:** 2026-12-08, first version of the spec

## Context

One failed check can come from the network between a probe and the site, or from the probe itself. An alert for that would be false. A probe that doesn't answer says nothing about the site.

## Decision

All regions of a monitor check it in the same round, and each has one vote. By default a majority must fail.

| Votes in the round | Verdict |
|---|---|
| Fewer than two (or none, for a one-region monitor) | UNKNOWN |
| Enough failures for the quorum | DOWN |
| Some failures, but fewer | DEGRADED |
| No failures | UP |

Late results, unreachable probes and unhealthy probes don't vote. A probe is unhealthy when it can't reach either of two large public sites.

By default, two DOWN rounds in a row open an incident. UNKNOWN keeps the last verdict. DEGRADED never sends an alert.

## Consequences

**Good**

- With three regions and the default quorum, one failing region can't open an incident.
- A probe that is unreachable or fails its own health check can't cause an alert.

**Bad**

- A real outage in one region sends no alert.
- While too few probes vote, a real outage isn't reported.
- Waiting for a second round delays every alert by about one check interval.
- Each round costs one request per region.
- A user can choose one region or a quorum of 1, and then has no such protection.

## Sources

- [Product spec](../PRODUCT_SPEC.md), sections 4.2 and 8.1; [M2 plan](../../M2-PIPELINE-PLAN.md), D5 and D11
- `services/evaluator/internal/evaluator/verdict.go`, `rounds.go` and `state.go` in the same folder
- `services/probe/internal/probe/handler.go`, `apps/api/src/monitors/schemas.ts`

The spec also describes an optional DEGRADED notice. It isn't built.
