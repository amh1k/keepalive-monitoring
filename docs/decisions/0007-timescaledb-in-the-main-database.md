# 7. Check results live in Postgres with TimescaleDB

- **Date:** 2026-12-08, first version of the spec

## Context

Every check writes one row per region. The spec estimates 4.3 million rows a day for 1,000 monitors in three regions, once a minute. Old rows must be summarised and deleted cheaply. The alternative named in the spec was ClickHouse, a separate database for this kind of data.

## Decision

Results and rounds are stored in the same Postgres 16 database as users, monitors and incidents, with the TimescaleDB extension:

- `check_results` and `rounds` are split by day, compressed after 3 days and dropped after 30.
- The database refreshes summaries per minute and per hour on a schedule. Hourly ones are kept for a year.

## Consequences

**Good**

- There is one database to run and back up.
- Results, incidents and alerts are saved in one transaction ([record 6](0006-transactional-outbox-for-alerts.md)).
- One SQL query can combine results with monitors and status pages.

**Bad**

- Results share memory, disk and failures with everything else.
- The partition column must be part of every unique key.
- Results that arrive very late need a separate job to update the summaries.
- A restore needs extra TimescaleDB steps.
- Prisma can't describe these features, so the schema is plain SQL.
- Compression made one day of made-up results about 17 times smaller. Real results vary more and haven't been measured.
- The summary per minute, `latency_1m`, isn't compressed and is kept for 30 days. It becomes the largest table ([report](../reports/2026-12-chaos-and-load.md#disk)).

## Sources

- [Product spec](../PRODUCT_SPEC.md), sections 9 and 16.4; [architecture](../ARCHITECTURE.md), section 12; [database schema](../DATABASE.md), sections 4.4, 6 and 8
- `migrations/20261211000400_timeseries.sql`, `infra/backup/restore-check.sh`
- `services/evaluator/internal/evaluator/store.go`, `apps/api/src/status/public.ts`
