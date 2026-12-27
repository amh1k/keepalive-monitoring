# 1. Redis Streams and a Postgres outbox, not Kafka or NATS

- **Status:** Decided (product spec, section 15, D2)
- **Date:** 2026-12-08, first version of the spec

## Context

Check results go from the scheduler to the evaluator, and alerts go from the evaluator to the notifier. Both must survive the restart of a service. Live updates may be lost, because the browser reloads. The spec compared Kafka, Redpanda, NATS JetStream and Redis. Redis was already in use.

## Decision

- Results go through one Redis Stream, `ka:results`. The evaluator acknowledges an entry only after its Postgres transaction commits.
- Alerts go through a Postgres table ([record 6](0006-transactional-outbox-for-alerts.md)).
- Redis pub/sub carries only messages that are safe to lose.

## Consequences

**Good**

- There is no extra broker to run, secure and back up.
- Results wait in the stream while the evaluator restarts.

**Bad**

- Redis syncs its log to disk once a second. A crash can lose about one second of results. A lost result is a missing vote, not a failure.
- The backlog is limited by memory. The scheduler stops appending at 800,000 entries or 12 hours, buffers 10,000 results, then drops the oldest.
- The entry limit was sized for 768 MB of Redis memory. The settings for a 2 GB server allow 128 MB, so memory runs out first. Measured: 280 bytes per entry, so 128 MB last about 2.8 hours with 1,000 monitors while no evaluator works. Redis then refuses writes. Results are lost, live updates don't open, and the limit for wrong passwords stops working ([report](../reports/2026-12-chaos-and-load.md#when-redis-is-full)).
- One stream has one active evaluator. More throughput would need several streams, which isn't built.

## Sources

- [Product spec](../PRODUCT_SPEC.md), sections 6.6, 7.1 to 7.4 and 15 (D2)
- `services/scheduler/internal/scheduler/publisher.go`, `services/evaluator/internal/evaluator/consumer.go`
- `infra/compose/docker-compose.prod.yml`, `infra/compose/prod.env.example`
