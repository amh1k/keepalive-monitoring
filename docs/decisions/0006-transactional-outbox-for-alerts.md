# 6. Alerts are saved with the incident and may arrive twice

- **Date:** 2026-12-08, first version of the spec

## Context

Opening an incident and sending its alert are two steps in two systems. A crash between them could leave an incident without an alert, or send an alert for an incident that was never saved. Discord, Slack and email can't take part in a database transaction.

## Decision

The evaluator writes the incident and one `outbox` row per alert channel in the same Postgres transaction. Each row has a unique key. The notifier takes due rows, sends them and records the result.

A taken row is reserved for 60 seconds. If the notifier crashes, the row becomes due again. Temporary errors are retried, with at most 8 attempts.

## Consequences

**Good**

- An incident can't be saved without its alert rows.
- Replaying a batch creates no second alert, because the key is unique.

**Bad**

- An alert can arrive twice. This happens when the notifier crashes after sending but before recording it, or when a receiver accepts the message but answers too late. Email and webhook messages carry the key, so the receiver can drop a repeat. Discord and Slack messages don't.
- Measured: when the notifier was killed while sending, 1 or 2 of 20 alerts arrived twice, about 60 seconds apart. No alert was lost in 42 runs ([report](../reports/2026-12-chaos-and-load.md#alerts)).
- An alert can still fail. After 8 attempts, or a permanent error such as a deleted webhook, the row is marked `FAILED`. The user can retry it.
- The notifier asks Postgres for work every second. A Redis message wakes it earlier.

## Sources

- [Product spec](../PRODUCT_SPEC.md), sections 6.8 and 8.6; [M4 plan](../../M4-PLAN.md), D49, D52 and D64
- `services/evaluator/internal/evaluator/store.go` and `outbox.go`
- `apps/api/src/notifier/store.ts`, `loop.ts`, `classify.ts` and `senders/`
- `migrations/20261211000600_notifications.sql`

The spec speaks of "exactly-once alert effects" and "never a lost alert". The code can send an alert twice, and it gives up after 8 attempts.
