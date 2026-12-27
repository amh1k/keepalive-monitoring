# Decision records

Ten design decisions in Keepalive: why each was made and what it costs. They describe the code as it is today. Where the code differs from the original plan, the record says so.

| # | Decision | Main cost |
|---|---|---|
| [1](0001-redis-streams-and-postgres-outbox.md) | Redis Streams and a Postgres outbox, not Kafka or NATS | The backlog is limited by Redis memory |
| [2](0002-postgres-advisory-locks-for-leaders.md) | Postgres advisory locks choose the leaders | No checks are sent while Postgres is down |
| [3](0003-quorum-verdict-with-unknown.md) | Regions vote, and too few votes mean UNKNOWN | An outage in one region sends no alert |
| [4](0004-close-rounds-by-stream-watermark.md) | A marker in the stream closes rounds, not the clock | Results must be processed strictly in order |
| [5](0005-batched-lambda-probes.md) | Probes run on AWS Lambda, in batches every 20 seconds | A check can start up to 20 seconds late |
| [6](0006-transactional-outbox-for-alerts.md) | Alerts are saved with the incident and may arrive twice | Discord and Slack can show a duplicate |
| [7](0007-timescaledb-in-the-main-database.md) | Check results live in Postgres with TimescaleDB | Results share memory, disk and failures with all other data |
| [8](0008-go-and-typescript.md) | Go runs the checks, TypeScript runs what users touch | Two toolchains, and some rules exist twice |
| [9](0009-one-small-server-on-aws-lightsail.md) | Everything except the probes runs on one small paid server | One server is a single point of failure |
| [10](0010-slowdown-detection-in-shadow-mode.md) | Slowdown detection runs hidden until it is checked on real traffic | Built, but users can't see it yet |

Numbers such as D12 refer to the decision tables in the [M2](../../M2-PIPELINE-PLAN.md), [M3](../../M3-PLAN.md) and [M4](../../M4-PLAN.md) plans. D2, D3 and D4 "in section 15" refer to the [product spec](../PRODUCT_SPEC.md).
