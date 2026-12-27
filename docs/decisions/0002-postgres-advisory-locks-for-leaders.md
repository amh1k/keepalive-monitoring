# 2. Postgres advisory locks choose the leaders

- **Status:** Decided (product spec, section 6.5)
- **Date:** 2026-12-08, first version of the spec

## Context

The scheduler and the evaluator each run twice, so that one can take over from the other. Only one of each may work at a time. Two schedulers would send every check twice. A round's votes must all reach the same evaluator to be counted together. The spec considered a Redis lock with an expiry time.

## Decision

Each replica opens its own Postgres connection and calls `pg_try_advisory_lock`. One gets the lock and leads. The other asks again every second. When the leader's connection ends, Postgres releases the lock and the next question gets it.

The leader checks its connection every second and stops work if the check fails.

## Consequences

**Good**

- No extra service is needed.
- There is no lease to renew. A crashed leader's lock is released when its connection closes.

**Bad**

- A frozen leader keeps its connection open. Postgres therefore ends a lock connection that is silent for 5 seconds. A leader that is cut off stops after at most 3 seconds.
- Two leaders can still overlap briefly. Writes must be safe to repeat, which unique keys and conditional updates provide.
- Without Postgres there is no leader, so no checks are sent. The rounds have a gap (D20).
- Both replicas run on one server. This protects against a crashed process, not a lost server.

## Changed in December 2026

The standby first waited inside Postgres with `pg_advisory_lock`, which needs no repeated question. The load test showed the price. A waiting statement keeps its snapshot open, so vacuum can't remove any row that died after the wait began, in any table. A standby waits until the next deploy or takeover. `monitor_state` grew to 343 MB for 4,000 monitors, and closing rounds became slower by the hour. Asking once a second makes a takeover up to a second slower. A first version asked four times a second, which used about 0.006 CPU per standby. The numbers are in the [report](../reports/2026-12-chaos-and-load.md#a-bug-that-made-the-database-slower-by-the-hour).

## Sources

- [Product spec](../PRODUCT_SPEC.md), sections 6.5 and 6.6; [database schema](../DATABASE.md), section 7
- [M2 plan](../../M2-PIPELINE-PLAN.md), D8 and D20
- `pkg/leader/leader.go`, `services/evaluator/internal/evaluator/store.go`, `infra/compose/docker-compose.prod.yml`
