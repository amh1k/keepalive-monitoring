# 2. Postgres advisory locks choose the leaders

- **Status:** Decided (product spec, section 6.5)
- **Date:** 2026-12-08, first version of the spec

## Context

The scheduler and the evaluator each run twice, so that one can take over from the other. Only one of each may work at a time. Two schedulers would send every check twice. A round's votes must all reach the same evaluator to be counted together. The spec considered a Redis lock with an expiry time.

## Decision

Each replica opens its own Postgres connection and calls `pg_advisory_lock`. One gets the lock and leads. The other waits inside Postgres. When the leader's connection ends, Postgres releases the lock and the waiting replica continues.

The leader checks its connection every second and stops work if the check fails.

## Consequences

**Good**

- No extra service is needed, and the standby doesn't poll.
- There is no lease to renew. A crashed leader's lock is released when its connection closes.

**Bad**

- A frozen leader keeps its connection open. Postgres therefore ends a lock connection that is silent for 5 seconds. A leader that is cut off stops after at most 3 seconds.
- Two leaders can still overlap briefly. Writes must be safe to repeat, which unique keys and conditional updates provide.
- Without Postgres there is no leader, so no checks are sent. The rounds have a gap (D20).
- Both replicas run on one server. This protects against a crashed process, not a lost server.

## Sources

- [Product spec](../PRODUCT_SPEC.md), sections 6.5 and 6.6; [database schema](../DATABASE.md), section 7
- [M2 plan](../../M2-PIPELINE-PLAN.md), D8 and D20
- `pkg/leader/leader.go`, `services/evaluator/internal/evaluator/store.go`, `infra/compose/docker-compose.prod.yml`
