# Keepalive v2: Architecture

> Companion to [`PRODUCT_SPEC.md`](PRODUCT_SPEC.md). This file covers **only the architecture**: the components, the technologies, how they connect and how data flows. Product features, the roadmap and hosting costs live in the spec.
>
> **Status:** the original design (2026-12-08), corrected where the build differs. It is built and live. How it behaves when parts fail and how much it carries is measured in the [chaos and load report](reports/2026-12-chaos-and-load.md).

## Contents
1. [System overview](#1-system-overview)
2. [Technology stack](#2-technology-stack)
3. [Services](#3-services)
4. [Where data lives](#4-where-data-lives)
5. [How the services talk](#5-how-the-services-talk)
6. [Life of one check](#6-life-of-one-check)
7. [Reliability: leaders, failover and crash safety](#7-reliability-leaders-failover-and-crash-safety)
8. [Deployment topology](#8-deployment-topology)
9. [Security boundaries](#9-security-boundaries)
10. [Observability](#10-observability)
11. [Scaling and upgrade paths](#11-scaling-and-upgrade-paths)
12. [Key design decisions](#12-key-design-decisions)

---

## 1. System overview

```
                    ┌───────────────────── Cloudflare (DNS, CDN, TLS, Pages) ─────────────────────┐
                    │  landing + SPA (Pages, static)      status pages (cached, stale-if-error)  │
                    └───────────────┬──────────────────────────────┬──────────────────────────────┘
                                    │ HTTPS /api, /sse, /hb        │
╔═══════════════════════════════════▼══════════════════════════════▼══════════════════════════════╗
║  CORE VM  (AWS Lightsail, 2 GB, Docker Compose, one container per service)                     ║
║                                                                                                ║
║  Caddy (TLS, reverse proxy)                                                                    ║
║    │                                                                                           ║
║  ┌─▼────────────────┐        ┌──────────────────────────────────────────────────────────┐      ║
║  │ api (TypeScript) │◄──────►│ Redis (internal only)                                    │      ║
║  │ REST + SSE + hb  │        │  STREAM ka:results   (durable, consumer group)           │      ║
║  └──┬───────────────┘        │  PUB/SUB ka:live:*, ka:events:*                          │      ║
║     │                        │  keys: rate limits · guest sessions · chaos modes        │      ║
║     │                        └───▲──────────────────────────▲─────────────────▲─────────┘      ║
║     │                 XADD results│        XREADGROUP results│                 │ nudge          ║
║     │       ┌─────────────────────┴──┐       ┌───────────────┴──────────┐  ┌───┴─────────────┐  ║
║     │       │ scheduler (Go)         │       │ evaluator (Go)           │  │ notifier (TS)   │  ║
║     │       │ 2 containers:          │       │ 2 containers:            │  │ polls outbox    │  ║
║     │       │ leader + standby       │       │ leader + standby         │  │ (SKIP LOCKED)   │  ║
║     │       │ heap timers + probe    │       │ quorum, incidents,       │  │ Discord, Slack, │  ║
║     │       │ dispatcher             │       │ anomaly, correlation     │  │ email, webhook  │  ║
║     │       └───────────┬────────────┘       └────────────┬─────────────┘  └───────┬─────────┘  ║
║  ┌──▼───────────────────▼─────────────────────────────────▼────────────────────────▼──┐ ┌─────┐ ║
║  │ PostgreSQL 16 + TimescaleDB                                                          │ │chaos│ ║
║  │  config tables · check_results hypertable · aggregates · outbox · leader locks      │ │targt│ ║
║  └──────────────────────────────────────────────────────────────────────────────────────┘ └─────┘ ║
║  otel-collector ──► Grafana Cloud (metrics, logs, traces)                                      ║
╚════════════════════════════════════════════════════════════════════════════════════════════════╝
          │ the scheduler's probe dispatcher calls each region over HTTPS (signed batch of due checks);
          ▼ the HTTP response carries the results, which the scheduler appends to the ka:results stream
   ┌──────────────────┐ ┌──────────────────┐ ┌────────────────────┐
   │ probe (Lambda)   │ │ probe (Lambda)   │ │ probe (Lambda)     │   AWS Lambda, always-free tier
   │ eu-central-1     │ │ us-east-1        │ │ ap-southeast-1     │   same Go binary in every region
   └──────────────────┘ └──────────────────┘ └────────────────────┘
```

Four layers:
- **Edge:** Cloudflare serves the static frontend and status pages, terminates TLS and protects the origin.
- **Core VM:** one machine running every backend service as its own Docker container.
- **Probes:** stateless AWS Lambda functions in three regions that perform the actual checks.
- **Telemetry:** an OpenTelemetry collector ships metrics, logs and traces to Grafana Cloud.

---

## 2. Technology stack

| Layer | Technology | Used for |
|---|---|---|
| Frontend | **React 19**, **TypeScript**, **Vite**, React Query, Recharts | Dashboard, landing page, status pages |
| Frontend hosting | **Cloudflare Pages** | Static hosting and CDN |
| API | **Node.js**, **TypeScript**, **Express 5**, **Zod**, **Prisma** | REST API, auth, validation, SSE live updates, heartbeat ingest |
| Data-plane services | **Go** (`net/http/httptrace`, `pgx`, `go-redis`) | Scheduler, evaluator, probes, chaos target |
| Probes | **AWS Lambda** (`provided.al2023`, arm64, function URLs) | Multi-region checks |
| Database | **PostgreSQL 16** + **TimescaleDB** | Configuration, check results (hypertables, continuous aggregates, compression), incidents, outbox |
| Messaging and cache | **Redis 7** (Streams, pub/sub, keys with TTL) | Results pipeline, live updates, events, rate limits, sessions |
| Service contracts | **Protocol Buffers** + **buf** | Typed messages shared by Go and TypeScript |
| Live updates to browsers | **Server-Sent Events (SSE)** | One-way server → browser streaming |
| Reverse proxy | **Caddy** | TLS and routing on the core VM |
| Containers | **Docker**, **Docker Compose** | Running all core services |
| Observability | **OpenTelemetry**, **Grafana Cloud** (metrics, logs, traces) | Tracing, metrics, logs, dashboards |
| Edge | **Cloudflare** (DNS, CDN, cache rules) | TLS edge, caching, stale-if-error status pages |
| CI/CD | **GitHub Actions**, **GitHub Container Registry** | Tests, multi-arch image builds, deploys |
| Infrastructure as code | **OpenTofu** | Probe Lambdas in each region |
| Backups | **Cloudflare R2** | Nightly Postgres dumps |
| Core host | **AWS Lightsail**, 2 GB of memory, Frankfurt | The core VM |
| Testing | **Vitest**, `go test`, **Testcontainers**, **Playwright**, own harnesses in `tests/chaos` and `tests/load` | Unit, integration, end-to-end, load |

---

## 3. Services

| Service | Language | Responsibility | Instances |
|---|---|---|---|
| `web` | TypeScript (React) | Dashboard, landing page, status pages | Static, on Cloudflare Pages |
| `api` | TypeScript (Express) | Accounts and auth, monitor CRUD, SSE live updates, heartbeat ingest, chaos-target control, the MCP server for AI assistants, read-only unless `KA_MCP_WRITE=on`, and the sign-in for it (`KA_MCP=on`) | 1 container |
| `scheduler` | Go | Decides when checks are due (in-memory map + min-heap), batches them per region, calls the probes, appends results to the results stream | 2 containers: leader + standby |
| `evaluator` | Go | Reads results, stores them, assembles rounds, quorum verdicts, incidents, anomaly and regression detection, correlation, writes alerts to the outbox | 2 containers: leader + standby |
| `probe` | Go | Runs HTTP/TCP/TLS checks with per-phase timings and SSRF protection | AWS Lambda in 3 regions |
| `notifier` | TypeScript | Sends alerts from the outbox (Discord, Slack, email, webhooks) with retries. A second entrypoint of the API package (`apps/api/src/notifier/main.ts`, same `keepalive-api` image, own login `ka_notifier_svc`) | 1 container (can scale; uses `SKIP LOCKED` and conditional finishing writes) |
| `chaos-target` | Go | Fake website for the demo; failure modes per session and per region | 1 container |

**Rule of thumb:** Go for the **data plane** (constant background work that must be fast, precise and lean); TypeScript for the **control plane** (what users touch).

---

## 4. Where data lives

| Data | Store | Lifetime |
|---|---|---|
| Users, monitors, channels, status pages, deploys | **Postgres** | Permanent |
| Check results | **Postgres / TimescaleDB** hypertable | 30 days raw, 1 year as hourly aggregates |
| Rounds | **Postgres / TimescaleDB** hypertable | 30 days |
| Incidents, incident timelines | **Postgres** | One year after they are resolved |
| Alerts waiting to be sent | **Postgres** `outbox` table | Until delivered (cleaned up after 7 days) |
| Results on their way to the evaluator | **Redis Stream** `ka:results` | Until the evaluator has acknowledged them; only then trimmed. The scheduler, the stream's only producer, caps it at 800k entries or 12 hours of backlog. With 128 MB of Redis memory and 280 bytes per entry, memory runs out before 800k entries ([measured](reports/2026-12-chaos-and-load.md#when-redis-is-full)); Redis runs with `noeviction`, so a backlog can never push out sessions or rate-limit counters |
| Next-run times | **scheduler memory** | Recalculated on restart |
| Open rounds | **evaluator memory**, plus an open row in `rounds` written with the round's first vote | Rebuilt from Postgres on failover |
| Latency models | **evaluator memory** (snapshotted to Postgres every minute) | Rebuilt on restart |
| Live updates, config-change events | **Redis pub/sub** | Not stored |
| Rate limits, guest sessions, chaos modes | **Redis keys** with TTLs | Minutes to hours |

**Principle:** Postgres is the source of truth. Anything in memory or in Redis can be rebuilt from it, except results still in flight in the stream.

---

## 5. How the services talk

| From → To | Protocol / mechanism | Delivery guarantee |
|---|---|---|
| Browser → Cloudflare → Caddy → api | HTTPS | Request/response |
| api → browser (live updates) | SSE over HTTPS | Best effort; client refreshes state over REST on reconnect |
| scheduler → probe Lambdas | HTTPS, HMAC-signed batch | Request/response; one retry, then the region counts as "no vote" |
| scheduler → evaluator | **Redis Stream** `ka:results`, consumer group `evaluators` | **At least once**; acknowledged only after the Postgres commit |
| api → scheduler (cron job pings) | Postgres `heartbeats` row, plus a `ka:events:heartbeat` nudge | **Durable**: the scheduler publishes every ping recorded in Postgres to the stream, retrying until it succeeds |
| evaluator → api (live) | **Redis pub/sub** `ka:live:<monitorId>` | Best effort |
| api → scheduler, evaluator (config changes) | **Redis pub/sub** `ka:events:monitor` | Best effort; repaired by a 5-minute re-sync from Postgres |
| evaluator → notifier | **Postgres outbox** table, polled with `FOR UPDATE SKIP LOCKED` | **Transactional**; written in the same transaction as the incident change |
| evaluator → notifier (wake-up) | **Redis pub/sub** `ka:events:outbox` | Best effort; 1 s polling is the fallback |
| notifier → Discord / Slack / email / webhooks | HTTPS | At least once, idempotency key per alert |
| All services → Postgres | Postgres wire protocol (TCP 5432), connection pools | — |
| All services → Redis | RESP (TCP 6379), separate subscriber, blocking and command connections | — |

**The rule:** a message that must not be lost goes through a **Redis Stream** or the **Postgres outbox**; Redis **pub/sub** carries only messages that are safe to lose.

### Redis names

| Name | Kind | Producer → consumer |
|---|---|---|
| `ka:results` | Stream (group `evaluators`) | scheduler → evaluator (the only producer) |
| `ka:live:<monitorId>` | Pub/sub | evaluator → api |
| `ka:events:monitor` | Pub/sub | api → scheduler, evaluator |
| `ka:events:outbox` | Pub/sub | evaluator → notifier |
| `ka:events:heartbeat` | Pub/sub | api → scheduler |
| `ka:rl:*`, `ka:sess:*`, `ka:connect:*`, `ka:chaos:*` | Keys with TTL | api, chaos-target |

---

## 6. Life of one check

```
scheduler (leader)      probe (fra)        Redis                 evaluator (leader)        Postgres       api / browser
    │ batch window ends; M is due │            │                        │                       │               │
    │── HTTPS signed batch ──────►│            │                        │                       │               │
    │                             │ HTTP check │                        │                       │               │
    │◄──── HTTP response: results─│            │                        │                       │               │
    │── XADD ka:results ─────────────────────►│                        │                       │               │
    │                                          │◄── XREADGROUP (blocking)│                       │               │
    │                                          │── entries ────────────►│                       │               │
    │                                          │                        │── insert check_results►│               │
    │                                          │                        │ round complete? → verdict             │
    │                                          │                        │── state + outbox (1 tx)►│               │
    │                                          │◄── XACK ───────────────│  (only after commit)  │               │
    │                                          │◄── PUBLISH ka:live:M ──│                       │               │
    │                                          │── message ─────────────────────────────────────────────────────►│ SSE push
```

1. **Schedule:** the scheduler keeps every monitor's next run time in memory (map + min-heap, with deterministic jitter). Due checks are collected and sent **once per 20 s per region**, to stay inside the Lambda free tier. A capped **fast lane** sends a monitor's first check and demo actions immediately.
2. **Check:** each regional Lambda runs its batch in parallel and returns per-phase timings (DNS, TCP, TLS, first byte) and an error class for each check.
3. **Publish:** the scheduler appends each result to `ka:results`, together with the round's expected regions, quorum and deadline (counted from when the batch was actually sent, and covering the slowest check in the batch), the batch's probe health, and the time the response arrived.
4. **Evaluate:** the evaluator stores results in TimescaleDB, waits for all regions (or the deadline, judged by a watermark instead of the wall clock: the scheduler appends a marker every second meaning "everything received before T is in the stream", and a round closes only when that marker has passed its deadline and no earlier entry is still unsaved; so a backlog or a Redis outage never makes the evaluator skip a vote), then decides UP / DEGRADED / DOWN by quorum. Unreachable or unhealthy probes count as "no vote", never as "down".
5. **Act:** state changes, incidents and outbox rows are written in **one transaction**; only then are the stream entries acknowledged.
6. **Show:** the evaluator publishes the update on Redis pub/sub; the API pushes it to open browsers over SSE.
7. **Alert:** the notifier picks up outbox rows and delivers them with retries and de-duplication.

---

## 7. Reliability: leaders, failover and crash safety

| Situation | What happens |
|---|---|
| Scheduler leader dies | Its Postgres connection closes, releasing its **advisory lock**; the standby, which asks for the lock every second with `pg_try_advisory_lock`, gets it, reloads monitors and continues. A leader that loses its lock connection stops working immediately (step-down). Re-sent rounds keep the same `roundId`, so they are de-duplicated |
| Evaluator leader dies mid-batch | Unacknowledged entries stay in the stream's pending list; the standby takes the lock, re-claims **all** of them with a paginated `XAUTOCLAIM` (minimum idle time 0) and processes them. A leader that later finds entries delivered but not processed, for example after a lost connection, processes them before new ones. Inserts are idempotent, so nothing is counted twice |
| Evaluator down for minutes (e.g. deploy) | Scheduling continues; results queue up in the stream and are processed in order when it returns |
| Notifier dies mid-send | Its 60 s lease on the outbox row expires and the row is claimed again. An alert that had arrived just before the crash is then sent a second time, with the same idempotency key: a webhook receiver can drop it, Discord and Slack show it twice |
| A probe region fails | The dispatcher retries once, then marks that region as "no vote" for the round; quorum is decided by the other regions |
| Redis restarts | The stream is restored from the AOF (at most ~1 s of entries lost; a lost entry is a missing vote, never a failure, and the round is decided from the remaining regions); the scheduler buffers results meanwhile and flushes them before its next watermark marker, so they still count in their rounds; live updates resume when browsers reconnect; alerts are unaffected because they are in Postgres |
| Postgres restarts | Services reconnect; un-acked stream entries and pending outbox rows are processed when it's back |
| A pub/sub message is missed | Config changes: the 5-minute re-sync applies them. Live updates: the next result replaces them. Outbox nudge: the 1 s poll catches up |

**Why Postgres advisory locks for leader election:** Postgres is already a dependency, and a session lock is released exactly when the holder's connection dies, with no lease timing to get wrong (unlike a Redis `SET NX PX` lock).

---

## 8. Deployment topology

```
┌──────────────────────────── Cloudflare ────────────────────────────┐
│  DNS · TLS edge · CDN · Pages (frontend) · cache rules (status)    │
└───────────────────────────────┬────────────────────────────────────┘
                                │ HTTPS (only 80/443 open on the VM)
┌───────────────────────────────▼────────────────────────────────────┐
│ AWS Lightsail server: 2 GB, Frankfurt, Docker Compose               │
│                                                                    │
│  caddy · api · scheduler ×2 · evaluator ×2 · notifier · chaos-target│
│  postgres+timescaledb · redis · otel-collector                     │
│                                                                    │
│  Private Docker network: Postgres and Redis ports not published    │
└───────┬──────────────────────────────┬─────────────────────┬───────┘
        │ HTTPS (signed batches)       │ OTLP                │ nightly backups
┌───────▼──────────────────────┐ ┌─────▼─────────────┐ ┌─────▼──────────┐
│ AWS Lambda probes            │ │ Grafana Cloud     │ │ Cloudflare R2  │
│ eu-central-1 · us-east-1 ·   │ │ metrics · logs ·  │ │ pg_dump files  │
│ ap-southeast-1               │ │ traces            │ │                │
└──────────────────────────────┘ └───────────────────┘ └────────────────┘
```

- **Images:** multi-arch (amd64 + arm64) images built natively in GitHub Actions and pushed to GitHub Container Registry, tagged `sha-<12 hex>`; production pins the sha tag (M3 D39).
- **Hostnames (D23):** the web app runs at `<domain>` and the API at `api.<domain>`. `v2.<domain>` redirects to `<domain>`. Subdomains stay one level deep, because Cloudflare's Universal SSL covers only one level (`api.v2.<domain>` would have no certificate). The API host is Cloudflare-proxied. The two hosts are same-site, so the `SameSite=Strict` session cookies flow with credentialed `fetch` and `EventSource`. `*.pages.dev` previews are cross-site, so their cookies never flow: they show the landing page only.
- **Cross-origin, everywhere (D24):** the web always calls the API cross-origin through `VITE_API_URL` (default `http://localhost:3000`), with `credentials: "include"`, in dev too. There is no Vite proxy. The dev server runs on `:5173`; browser tests serve the built app with `vite preview` on `:4173`, and the dev API's CORS allow list holds both origins. CORS and cookie bugs then show up on a laptop, not first in production.
- **Network edge (M3 D38):** Cloudflare proxies `api.<domain>` to Caddy, which runs on the host network with a Cloudflare Origin CA certificate (SSL Full (strict)). ufw admits 80/443 only from Cloudflare's IP ranges, plus SSH by key. Docker-published ports bypass ufw, so the API publishes only `127.0.0.1:3000`. Caddy takes the client IP from `CF-Connecting-IP` and forwards it as `X-Forwarded-For`; the API trusts one hop (`KA_TRUST_PROXY=1`).
- **Demo target hostnames (M4 D57):** `target.<domain>` is Cloudflare-proxied to Caddy, which proxies it to the chaos target on `127.0.0.1:3100`. `expired.target.<domain>` is **DNS-only** to the VM, port `8443`, published by the chaos target on all interfaces with a self-signed certificate that expired in 2020. It is the one port besides Caddy that faces the internet, on purpose: Cloudflare would terminate TLS with a valid certificate. The provider's firewall has to admit TCP 8443 too. The notifier publishes nothing.
- **Deploys (M3 D39):** after CI passes on a push to `v2` that changes more than documentation (spec 12.5), the release is copied to `/opt/keepalive/releases/<sha>` and `infra/bootstrap/deploy.sh` runs over SSH: `up --wait db redis`, then `migrate` and `db-roles`, then `up -d --wait` for the rest. Rollback is `deploy.sh` with an older release. Probes are deployed per region with OpenTofu; the frontend is built by Cloudflare Pages.
- **Probe infrastructure (`infra/aws`):**
  - `modules/probe`: one region's probe. A `provided.al2023` arm64 Lambda `keepalive-probe` (128 MB, 40 s, reserved concurrency 5, or `-1` for unreserved when the account quota is too low), its log group `/aws/lambda/keepalive-probe` kept 3 days, and a function URL with auth `NONE` (batches are HMAC-signed and checked in code).
  - `probes`: the root CI applies. Three provider aliases (`eu-central-1`, `us-east-1`, `ap-southeast-1`) each get the module; state is in S3. It outputs `ka_probes`, the `KA_PROBES` value for the VM.
  - `bootstrap`: applied once by hand with local state: the state bucket, GitHub OIDC, the deploy and execution roles, and the $1 budget (section 9).
  - `build-probe.sh` builds `dist/probe.zip` (an arm64 `bootstrap`); `test.sh` runs `tofu fmt`, `validate` and the mock-provider `tofu test`s.
  - **Function URL permissions:** a URL with auth `NONE` needs two `aws_lambda_permission`s: `lambda:InvokeFunctionUrl` with `function_url_auth_type = "NONE"`, and `lambda:InvokeFunction` with `invoked_via_function_url = true`. They are created one after the other, because AWS can answer parallel ones with a conflict. Since October 2025 a public URL without the second returns 403; only the console and SAM add it automatically.
- **Files:** `infra/compose/docker-compose.prod.yml`, `infra/compose/Caddyfile`, `infra/observability/otelcol.yaml` (OTLP metrics, host metrics and container logs to Grafana Cloud), `infra/bootstrap/{bootstrap,deploy}.sh`; secrets only in `/opt/keepalive/.env` (template `infra/compose/prod.env.example`).
- **Migrations:** run as a one-off container before the new API version starts.
- **Memory on the server:** 2 GB in total, with reduced settings for Postgres and Redis (`infra/compose/prod.env.example`). How much the services use at which size is in the [report](reports/2026-12-chaos-and-load.md).

---

## 9. Security boundaries

| Boundary | Protection |
|---|---|
| Internet → core VM | Cloudflare in front; VM firewall allows only 80/443 and SSH by key; TLS everywhere on the public path |
| Browser → web app and API | A strict Content-Security-Policy on both, and HSTS per host (product spec, section 12) |
| AI assistant → `/mcp` | An access token from a sign-in in the browser, or an API token with the scope `read`, sent as a bearer token; no cookies; requests with a foreign `Origin` refused; limits per user and per address. It reaches only read functions, and answers leave out secrets (product spec, section 4.13) |
| App that connects → `/app/connect`, `/oauth/token` | OAuth 2.1: PKCE, return addresses from the app's own document, a member's press on Allow, codes that work once, refresh tokens that are replaced at every use. Tokens are stored as hashes and open only `/mcp` (product spec, section 4.13) |
| API → an app's document | Loaded only for a signed-in member, under a limit; private addresses blocked at connection time; https, no redirects, 10 KB, 5 seconds |
| Services ↔ Postgres / Redis | Private Docker network on one host; no published ports; passwords set. TLS would be enabled if they ever move to other machines |
| Scheduler → probes | HMAC-signed batches with timestamps (30 s replay window); Lambda concurrency capped so a leaked URL can't run up a bill |
| Probes → monitored sites | SSRF protection enforced at connection time (private, loopback, link-local, metadata and reserved ranges blocked after DNS resolution); redirects not followed by default; per-host rate caps |
| Secrets in monitor headers | Encrypted at rest (AES-256-GCM); never returned in full or logged |
| Outgoing webhooks | HMAC-SHA256 signatures so receivers can verify them. The notifier applies the probe's SSRF rules to webhook URLs, on save and at connection time (private, loopback, link-local, metadata and reserved ranges blocked after DNS resolution); HTTPS only, no redirects; Discord and Slack only on their official webhook hosts |
| CI → AWS | GitHub OIDC, no stored AWS keys. The deploy role `keepalive-deploy` trusts only `repo:amh1k/keepalive-monitoring:environment:production` (a job that uses an environment gets that `sub`, not the ref; the environment is limited to branch `v2`). Least privilege: the `keepalive-probe` functions, their log groups, `iam:PassRole` on the execution role (to Lambda only) and the state bucket. A $1 AWS budget alerts on actual and forecasted cost |
| Probe secrets | One per region, kept as GitHub secrets. OpenTofu puts each into its Lambda's env, so it is also in the S3 state, which is private, encrypted, versioned and reachable only by the deploy role and the account owner. The VM `.env` holds the same values as `KA_PROBE_SECRETS` |
| Users | httpOnly SameSite cookies, hashed refresh tokens, sign-in limits per address and per account (product spec, section 11), guest limits. Google and GitHub sign-in use PKCE, a single-use `state` and a cookie that binds the flow to the browser that started it |

---

## 10. Observability

- **Traces:** one trace per round, spanning `scheduler.dispatch` → `probe.check` (with DNS / TCP / TLS / first-byte child spans) → `scheduler.xadd` → `evaluator.process` → `evaluator.verdict` → `notifier.send`. Trace context travels in HTTP headers, in a `tp` field of stream entries, in pub/sub payloads and in an outbox column.
- **Key metrics:** schedule drift, probe batch duration, results stream lag and pending entries, result-to-verdict latency, verdict counts, outbox backlog, alert delivery latency, SSE connections.
- **Cardinality rule:** monitor IDs are never metric labels; per-monitor data lives in TimescaleDB.
- **Public SLOs:** schedule drift, result-to-verdict latency, alert delivery time, and a ground-truth **accuracy meter** (false alerts and detection time measured against the chaos target).
- **Local telemetry (opt-in):** `npm run dev:telemetry` starts the dev stack plus a collector, Prometheus (http://localhost:9090, OTLP receiver, `alerts.yaml` loaded) and Grafana (http://localhost:3001, anonymous admin, "Keepalive (dev)" dashboard); apps export every 10 s (`OTEL_METRIC_EXPORT_INTERVAL`). `npm run dev:telemetry:down` stops only those three. Files: `infra/compose/docker-compose.telemetry.yml`, `infra/observability/{otelcol.dev.yaml,prometheus.dev.yml,grafana/}`.

---

## 11. Scaling and upgrade paths

| Trigger | Change |
|---|---|
| One evaluator can't keep up | Partition results into `ka:results:{0..N-1}` by `hash(monitorId) % N`, one active evaluator per partition |
| Batching delay too long / budget available | Always-on probes (containers) in other regions; connect them with NATS leaf nodes or an HTTPS pull API |
| The Lightsail server is too small or too expensive | Move the core VM to another server; containers move unchanged |
| Need real high availability | Second core VM: Postgres streaming replica, Redis replica with Sentinel, leaders and standbys on different machines |
| Need replayable event history | Kafka-compatible log (Redpanda), with a bigger machine |

---

## 12. Key design decisions

The most important decisions have a record with the reasons and the costs in [`docs/decisions/`](decisions/README.md).

| # | Decision | Short reason |
|---|---|---|
| 1 | Redis Streams + pub/sub and a Postgres outbox instead of Kafka, Redpanda or NATS | Covers every delivery guarantee needed with no new infrastructure |
| 2 | SSE instead of WebSockets | Updates only flow server → browser; SSE is simpler and proxy-friendly |
| 3 | Leader election with Postgres advisory locks | Already a dependency; lock released exactly when the holder dies |
| 4 | Quorum verdicts with an UNKNOWN state | Missing or unhealthy probes never cause false alerts |
| 5 | EWMA + CUSUM instead of a fixed-window z-score | Constant memory, adapts gradually, detects sustained shifts |
| 6 | Transactional outbox for alerts | State change and alert are committed together |
| 7 | TimescaleDB instead of ClickHouse | One database to run; SQL joins with configuration tables |
| 8 | Go for the data plane, TypeScript for the control plane | Precision and efficiency where it matters; reuse where it doesn't |
| 9 | No Kubernetes | Docker Compose on one VM fits the scale and the budget |
| 10 | One small paid server (AWS Lightsail) + Lambda probes + Cloudflare | About $12/month; the first plan was a free Oracle server ([record 9](decisions/0009-one-small-server-on-aws-lightsail.md)) |
| 11 | Batched Lambda probes instead of always-on probes | Free-tier cost vs up to 20 s of schedule delay |
| 12 | Separate scheduler and evaluator services joined by a Redis Stream | Independent crashes, deploys and limits; ack-after-commit keeps results safe |
