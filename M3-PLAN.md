# M3 Live Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** put v2 on the internet. A stranger opens `https://v2.<domain>`, clicks "Try it", adds a URL and sees results from 3 AWS regions in under 10 s, on a phone and on a laptop. Behind that, the core runs on one VM with backups, metrics, logs and operator alerts.

**Architecture:**
- **Web:** a new static React app on Cloudflare Pages at `v2.<domain>`. It calls the API cross-origin at `api-v2.<domain>` with cookies, takes live updates over SSE, and falls back to REST: it reloads after every reconnect and at least every 60 s (D22).
- **Core:** the M2 services run on an Oracle A1 VM under Docker Compose, with Caddy in front (behind Cloudflare). Images are built in GitHub Actions, pushed to GHCR and deployed over SSH on every push to `v2`. Migrations run before the API starts.
- **Probes:** the M2 probe binary runs as an arm64 Lambda with a function URL in eu-central-1, us-east-1 and ap-southeast-1. One OpenTofu module deploys it, applied from Actions through GitHub OIDC. The scheduler adds per-host politeness, a per-region concurrency cap, and records probe health in `probes` and `system_events`.
- **Operations:**
  - Metrics go from the OTel SDKs (Go and Node) to an OTel Collector on the VM, then to Grafana Cloud.
  - Container JSON logs, each with a `trace_id`, go the same way.
  - Alert rules live in the repo.
  - A nightly `pg_dump` goes to R2, and the 14 newest are kept.

**Tech Stack:**
- Web: React 19.3, Vite 8.4, react-router 8.5, @tanstack/react-query 5.108, Recharts 3.11, react-hook-form 7.93 with Zod 4.6, @bufbuild/protobuf 2.17. Tests: Vitest 4, Testing Library, MSW 3, Playwright 1.66.
- Telemetry:
  - Go: go.opentelemetry.io/otel v1.48 (sdk/metric, otlpmetrichttp).
  - Node: @opentelemetry/sdk-metrics 3.1, exporter-metrics-otlp-http 0.302.
  - Collector: OTel Collector contrib 0.167.
- Infra:
  - OpenTofu 1.13 with hashicorp/aws 6.75, Docker Compose, Caddy 2.11, rclone 1.76.
  - Actions: docker/build-push-action v7, aws-actions/configure-aws-credentials v6.

**Spec:**
- `docs/PRODUCT_SPEC.md`: sections 4.1, 4.10, 4.11, 5.3, 6.5.1, 6.7, 6.10, 7.3, 8.1, 10, 11, 12.
- `docs/ARCHITECTURE.md`: sections 8 and 9.
- `docs/DATABASE.md`: sections 4.3, 4.5, 4.8 and 6.
- Roadmap: `docs/plans/2026-12-11-keepalive-v2-roadmap.md`, M3 (3.1–3.5).
- Builds on M2 (`M2-PIPELINE-PLAN.md`): D22 is built here. The "Not in M2" rows marked M3 are all covered.

## Global Constraints

**Git**
- Cut branch `feat/m3-live` from `v2` after the M2 PR has merged. Open one PR into `v2`.
- Commit messages and the PR body carry **no** `Co-Authored-By` or "Generated with" lines.
- Task 4 deletes the old `apps/web` source. Nothing may import it.

**Database**
- **No new migrations.** `probes`, `system_events` and the scheduler's grants already exist since M1: `SELECT, INSERT, UPDATE ON probes` and `INSERT ON system_events`.

**Names**
- Hostnames:
  - Web: `v2.<domain>`. API: `api-v2.<domain>`. `KA_DOMAIN` holds `<domain>`.
  - The bot page is `https://v2.<domain>/bot`.
- Regions: `fra` = eu-central-1, `iad` = us-east-1, `sin` = ap-southeast-1.
  - Each region has a Lambda `keepalive-probe` with log group `/aws/lambda/keepalive-probe`.
  - The probe id is `aws:<AWS region>`.
- Images:
  - `ghcr.io/amh1k/keepalive-api`, `ghcr.io/amh1k/keepalive-go`, `ghcr.io/amh1k/keepalive-backup`.
  - Tags: `sha-<first 12 hex of the commit>` and `v2`. Production pins `sha-…`; nothing uses `latest`.
- SSE frames, in order:
  - `retry: 3000`
  - `event: ready` with data `{}`, once SUBSCRIBE has completed (D25)
  - `event: live`, carrying LiveUpdate JSON
  - `: ping` every 15 s

**Probe Lambda**
- Runtime: `provided.al2023` on `arm64`, 128 MB, timeout 40 s.
- Reserved concurrency 5. Logs are kept 3 days.
- Function URL with auth `NONE`; the HMAC check runs in code.
- Env: `KA_REGION`, `KA_PROBE_SECRET`, `KA_PROBE_CANARIES`, `KA_BOT_URL`.

**Politeness (spec 6.7, 11)**
- Identical checks are sent once per region per dispatch.
- At most 1 request per second per (region, target host), on average. The burst is the tick in seconds (20).
- At most `KA_PROBE_CONCURRENCY` (default 5) probe calls in flight per region.

**Production**
- Redis: `--appendonly yes --appendfsync everysec --maxmemory 768mb --maxmemory-policy noeviction --requirepass ${KA_REDIS_PASSWORD}`, a named volume at `/data`, no published port.
- Postgres: `shared_buffers=2GB`, no published port.
- Only Caddy faces the internet. It uses the host network and accepts 80/443 only from Cloudflare. The API publishes only `127.0.0.1:3000`.
- Secrets live only in GitHub (environment `production`) and in `/opt/keepalive/.env` on the VM. CI never writes `.env`.
- Backups: a nightly `pg_dump -Fc` to R2 `keepalive-backups/pg/`; the 14 newest are kept.

**Telemetry**
- Metric names:
  - Exactly those of spec 10.1, plus the ones listed in D41–D42.
  - Instruments carry **no unit**.
  - No attribute is ever a monitor id, user id or URL.
- Export: OTLP/HTTP to `OTEL_EXPORTER_OTLP_ENDPOINT` (`http://otel-collector:4318` in production) every 60 s. When that variable is unset, metrics are no-ops.
- `service.name` is one of `api`, `scheduler`, `evaluator`, `backup`. The probe sends logs only.
- Every log line about a request, round or probe call carries `trace_id`: 32 lowercase hex from the W3C `traceparent`.

**Web**
- API base: `import.meta.env.VITE_API_URL`, default `http://localhost:3000`. Every request uses `credentials: "include"`.
- No axios and no UI kit: plain CSS modules and the system font stack. Light and dark follow `prefers-color-scheme`.
- Every page works at 360 px wide with no horizontal scrolling.
- TypeScript `~5.9.3`, as in the API.

**Pinned tools**
- OpenTofu 1.13.11, `hashicorp/aws ~> 6.75`.
- Images:
  - `otel/opentelemetry-collector-contrib:0.167.0`, `caddy:2.11.9-alpine`, `redis:7.4.12-alpine`
  - `rclone/rclone:1.76.1`, `postgres:16-alpine` (pg_dump)
  - `prom/prometheus:v3.17.0` (promtool), `grafana/mimirtool:3.2.7`, `rhysd/actionlint:1.7.12`
- Actions:
  - checkout, setup-node and setup-go `@v7` (as in CI today)
  - `actions/upload-artifact@v7.0.2`, `actions/download-artifact@v8.0.2`
  - `docker/setup-buildx-action@v4.4.1`, `docker/login-action@v4.8.0`, `docker/build-push-action@v7.4.0`, `docker/metadata-action@v6.2.0`
  - `aws-actions/configure-aws-credentials@v6.3.2`, `opentofu/setup-opentofu@v2.0.2`

**Tests**
- Everything from M2 keeps passing: `npm run test:go`, the API unit and integration tests, and `npm run test:e2e`.
- New commands:
  - `npm test -w @keepalive/web`: Vitest with jsdom and MSW.
  - `npm run test:browser`: Playwright. It needs `dev:stack` and a web build.
  - `npm run test:infra`: Vitest plus Docker. The backup test needs `infra:up` and `KA_TEST_DATABASE_URL`; it joins network `KA_TEST_DOCKER_NETWORK`, else `${COMPOSE_PROJECT_NAME:-keepalive-dev}_default`.
  - `infra/aws/test.sh`: OpenTofu fmt, validate and test.
- The web's Vitest stays on major 4 (`^4.1.12`), the repo's version, even though 5.1 exists.

## Review Focus

1. **The "Try it" fast-lane result lands before the new monitor page has subscribed to live updates.**
   - Expected: the page shows all three regions anyway, within 10 s.
   - Tests: Task 1 `ready is sent only after SUBSCRIBE completed`; Task 5 `monitor page reloads over REST on every ready`; Task 6 `try it: results from 3 regions in under 10 s`.
2. **A monitor page has been open for 20 minutes, so the 15-minute access token has expired, and then the network blips.**
   - Expected: the page refreshes the session once and resumes live updates without a reload. If the refresh token is gone, the user lands on sign-in.
   - Tests: Task 5 `openLive refreshes the session after the stream closes and reopens`, `openLive signs out when refresh says signed-out`; Task 4 `concurrent 401s share one refresh`.
3. **A live update arrives while the page is reloading over REST.**
   - Expected: the newest verdict and results stay on screen. The page never flips back to older data.
   - Test: Task 5 `a stale snapshot never overwrites a newer live update`.
4. **Many guests point monitors at the same popular host.**
   - Expected:
     - Identical checks go out once per region.
     - That host sees at most about 1 request/s per region.
     - Any excess shows as a missing vote, never as DOWN.
   - Tests: Task 3 `TestIdenticalSpecsAreSentOnce`, `TestHostCapMarksExcessUnavailable`.
5. **One region's Lambda is throttled, or its URL returns 403 after a bad deploy.**
   - Expected:
     - That region's votes are missing (`PROBE_UNAVAILABLE`), and the verdict comes from the other regions.
     - One `PROBE_UNAVAILABLE` system event is written, and the operator is alerted.
   - Tests: Task 3 `TestConcurrencyCapQueuesAndExpires`, `TestFleetEventsOnlyOnTransitions`; Task 10 promtool case `ProbeRegionUnavailable fires at 60 % unavailable calls`.

## Decisions this plan makes

These refine the spec where it is silent, or where its wording would cause a bug. The task that makes each decision also updates the doc named in the last column.

| # | Decision | Why | Doc |
|---|---|---|---|
| D23 | The web runs at `v2.<domain>` and the API at `api-v2.<domain>`. Both are first-level subdomains, and the API host is Cloudflare-proxied. `*.pages.dev` previews show the landing page only. | Cloudflare's Universal SSL covers only one level (`api.v2.<domain>` would have no certificate). The two hosts are same-site, so the `SameSite=Strict` cookies work with credentialed `fetch` and `EventSource`. Previews are cross-site, so their cookies never flow. | ARCHITECTURE 8 |
| D24 | The web always calls the API cross-origin through `VITE_API_URL`, in dev too. There is no Vite proxy. Browser tests serve the built app with `vite preview` on `:4173`, and the dev API allows both `:5173` and `:4173`. | CORS and cookie bugs then show up on a laptop, not first in production. | ARCHITECTURE 8 |
| D25 | The SSE route sends `retry: 3000` first. Once every channel's `SUBSCRIBE` has completed, it sends `event: ready`. The client reloads over REST on every `ready`, not on `open`. | Headers are flushed before `SUBSCRIBE` completes. A result published in that window, such as the fast-lane result of a new monitor, would otherwise be in neither the REST snapshot nor the stream. | spec 6.10 |
| D26 | D22 is built as two triggers. (1) A REST reload on every `ready`. (2) React Query's `refetchInterval: 60_000`, restarted by every load, paused while the tab is hidden, plus a refetch on focus. The dashboard gets the same safety net with `GET /monitors`. | Intervals are ≥ 30 s, so 60 s ≤ 2× interval always holds. A separate 2×-interval timer would never fire first. | spec 6.10 (and M2 D22) |
| D27 | Live data and REST data merge **monotonically**. Each monitor's data carries `asOf`, the newest result `scheduledAt` it contains. A merge keeps whichever state has the larger `asOf`, keeps each region's newer latest result, and unions check points by `(region, scheduledAt)`. The same merge is React Query's `structuralSharing` for refetches. | A REST response that started before a live update must not overwrite it. | spec 6.10 |
| D28 | **Sessions.** There is one single-flight `POST /auth/refresh`, shared by the REST client and the live client. Its outcome decides what happens next:<br>- **`REFRESH_RACE`:** success. Another tab rotated the token, and the browser already holds the new cookies.<br>- **`TOKEN_INVALID`, `TOKEN_REUSED` or any other 401:** signed out.<br>**Closed live stream.** An `EventSource` that fails with `readyState === CLOSED` (for example a 401 after the 15-min access token expires) triggers that refresh. It then reopens with backoff of 1, 2, 5, 10 and 30 s, reset by `ready`. | The browser never retries a non-200 SSE response by itself. Without this, a page open for 15 minutes silently stops updating. | spec 4.10 |
| D29 | **Landing page.** It checks `GET /api/v2/regions` (public, cheap) with a 3 s timeout. A network error, a timeout or a 5xx shows "The live demo is temporarily unavailable." and disables "Try it".<br>**"Try it".** It calls `GET /auth/me` first and reuses any session. Only then does it call `POST /auth/guest`. | Spec 5.3. Reusing the session keeps reloads from burning the 5-per-hour guest limit. | spec 5.3 |
| D30 | `KA_BOT_URL` is `https://v2.<domain>/bot`. The web app has a static `/bot` page: what the bot is, where it runs from, and how to ask for exclusion (the denylist, D34). | The User-Agent of spec 4.1 needs a real page. | spec 4.1 |
| D31 | **Politeness lives in the scheduler's dispatcher**, not in the Lambda. Within one dispatch and one region:<br>- **Identical checks:** checks whose deterministic `CheckSpec` bytes match are sent once. The result is fanned out with each round's own identity.<br>- **Host cap:** a token bucket of 1 per second (burst = tick seconds) per (region, host) caps the rest.<br>- **Excess:** checks over the cap become `PROBE_UNAVAILABLE` entries with detail `skipped: per-host rate limit`. That is a missing vote, never a failure. | Lambdas are stateless and run up to 5 at once, so only the leader sees every request a region makes. | spec 6.7, 11 |
| D32 | **At most `KA_PROBE_CONCURRENCY` calls (default 5) are in flight per region**, matching the reserved concurrency. Further calls queue. A call that cannot start by `deadline − callTimeout` becomes `PROBE_UNAVAILABLE` (`skipped: probe concurrency limit`) and is never sent. | A sixth concurrent invocation would be throttled (429) and waste the one retry.<br>A call that timed out on the scheduler's side is not retried, because the first invocation may still be running in Lambda.<br>**Known limitation:** the cap applies to each leader process. After a failover, the new leader cannot see the calls the old leader still has running, so a region can briefly go over the cap. This lasts at most one Lambda timeout, and the reserved concurrency still applies (extra calls get 429 and become `PROBE_UNAVAILABLE`). | spec 6.5.1, 6.7 |
| D33 | **`probes` rows.** The leader upserts one row per `probe_id`, coalesced and flushed every 5 s. Each row carries `version`, `health`, `last_batch_at`, and `last_cold_start_at` when the batch was a cold start.<br>**`system_events` rows.** They are written only when a region changes state. `PROBE_UNHEALTHY` means canaries are failing. `PROBE_UNAVAILABLE` means the call failed, not that it was skipped by D31 or D32. `data` holds `probe_id` and `detail`. | One write per batch would be about 10 writes/s for nothing, and an event per batch would bury the real transitions. | DATABASE 4.3, 4.5 |
| D34 | **Target denylist.** `KA_TARGET_DENYLIST` lists host suffixes. Creating or updating a monitor whose host is on it returns 400 `TARGET_DENIED`. Monitors that already exist when a host is added are paused by the operator with one SQL `UPDATE`. | Spec 11 asks for a denylist. Re-checking every existing monitor on each config change isn't worth it at this scale. | spec 11 |
| D35 | **Function URL permissions.** A function URL with auth `NONE` gets **two** `aws_lambda_permission` resources. One allows `lambda:InvokeFunctionUrl` with `function_url_auth_type = "NONE"`. The other allows `lambda:InvokeFunction` with `invoked_via_function_url = true`. | Since October 2025, a public function URL without the second permission returns 403. Only the console and SAM add it automatically; Terraform and OpenTofu don't. | ARCHITECTURE 8 |
| D36 | **AWS bootstrap.** `infra/aws/bootstrap` is applied once by the user, with admin credentials and local state. It creates:<br>- the state bucket<br>- the GitHub OIDC provider<br>- the deploy role<br>- the Lambda execution role<br>- the $1 budget<br>**Deploy role trust.** It accepts only `repo:amh1k/keepalive-monitoring:environment:production`.<br>**Deploy role permissions.** Least privilege: `keepalive-probe` functions, their log groups, `PassRole` on the execution role, and the state bucket. | A job that uses an environment gets that `sub`, not the ref. The environment `production` is limited to branch `v2`. | ARCHITECTURE 9 |
| D37 | **Probe secrets.** Each region's secret is a GitHub secret. OpenTofu passes it to the Lambda's env, so it is also in the S3 state, which is private, encrypted and versioned. The VM `.env` holds the same values as `KA_PROBE_SECRETS`. | This needs no secrets service. The state bucket is reachable only by the deploy role and the user. | ARCHITECTURE 9 |
| D38 | **Network edge.**<br>- **Caddy:** runs with `network_mode: host`. The TLS certificate is a Cloudflare Origin CA certificate, with SSL mode Full (strict).<br>- **ufw:** allows 80/443 only from Cloudflare's IP ranges, plus SSH.<br>- **Client IP:** Caddy trusts all proxies, because ufw admits only Cloudflare. It takes the client IP from `CF-Connecting-IP` and sends it as `X-Forwarded-For`, and the API sets `KA_TRUST_PROXY=1`.<br>- **Oracle firewall:** bootstrap removes Oracle's image iptables rules and uses only ufw. | Docker-published ports bypass ufw, so only Caddy may face the internet. Oracle's Ubuntu images ship REJECT rules that would block 80/443 whatever ufw says. | spec 12.4, ARCHITECTURE 8 |
| D39 | **Deploy trigger and images.** The deploy workflow is a reusable workflow that CI calls after every CI job passes for a **push** to `v2` (`workflow_run` and `schedule` run only from the default branch, `main` until cutover). Images are built natively on `ubuntu-24.04` and `ubuntu-24.04-arm`, then merged by digest.<br>**Releases on the VM.** Each lives in `/opt/keepalive/releases/<sha>`, laid out like the repo, with a `current` symlink.<br>**`deploy.sh` order:**<br>1. `up --wait db redis`<br>2. `run --rm migrate`<br>3. `run --rm db-roles`<br>4. `up -d --wait` for the rest<br>Rollback is `deploy.sh <older release>`. | bcrypt's native addon makes QEMU builds slow and fragile. A failed migration stops the deploy before the API restarts. Sha tags make rollback exact. | spec 12.5 |
| D40 | **Export.** Telemetry exports metrics only. Instruments have no unit, so Grafana's OTLP translation keeps the spec names (it appends unit suffixes otherwise). Export runs every 60 s, because the free tier counts samples per minute, so "no leader > 30 s" becomes "no leader for 1 min".<br>**Traces.** Span export stays in January, as the roadmap says. Correlation uses `trace_id` in logs along one chain: API request → `MonitorEvent.traceparent` → fast-lane round → probe call → stream entry → LiveUpdate.<br>**Probe logs** stay in CloudWatch for 3 days. | Fits the free tier. The spec 10.1 names are what the alert rules query. | spec 10.1, 10.3 |
| D41 | **Every evaluator replica, not only the leader,** exports these stream gauges:<br>- `results_stream_entries`<br>- `results_stream_oldest_age_seconds`<br>- `results_stream_pending`<br>- `results_stream_lag`: from `XINFO GROUPS`, when Redis reports it<br>- `results_stream_lag_seconds`: the newest entry's time minus the oldest pending entry's time (or minus the last delivered ID's time when nothing is pending) | A dead or stuck leader can't report its own lag. Lag in seconds survives Redis reporting a null `lag`. | spec 10.1 |
| D42 | **Metric definitions.**<br>- `schedule_drift_ms`: the dispatch start minus the tick's nominal time.<br>- `result_to_verdict_ms`: only for rounds closed `ALL_REPORTED`; the commit time minus the round's newest `received_at`.<br>- `outcome` labels: `ok` or `unavailable` for batches; `ok` or `fail` for checks.<br>**Added metrics:**<br>- `leader_status`<br>- `probe_health{region}`<br>- `politeness_skipped_total{region,reason}`<br>- `dead_letter_total`<br>- `schedule_size`<br>- `backup_last_success_timestamp_seconds` | The spec names metrics without defining them, and the alerts need these. | spec 10.1 |
| D43 | **Alert rules** are Prometheus-format files (`infra/observability/alerts.yaml`). `promtool test rules` checks them in CI, and `mimirtool rules sync` pushes them to Grafana Cloud's Mimir ruler on deploy, with the namespace `keepalive` added at sync time. The user routes them to a contact point once. | Rules are reviewed and tested like code. promtool rejects mimirtool's `namespace:` key, so it is added only at sync time. | spec 10.3 |
| D44 | **Backups.**<br>- **Schedule:** a systemd timer runs the `backup` compose service at 03:17 UTC.<br>- **Dump:** `pg_dump -Fc`, checked with `pg_restore --list`.<br>- **Upload:** rclone copies it to R2 as `pg/keepalive-<UTC>.dump`.<br>- **Retention:** the 14 newest are kept. Pruning runs only after a successful upload.<br>- **Signal:** success pushes `backup_last_success_timestamp_seconds`.<br>- **Restore check:** `restore-check.sh` restores a dump into a throwaway TimescaleDB with `timescaledb_pre_restore()`/`post_restore()` and prints row counts. It runs in CI against a local remote, and once by hand at go-live. Monthly automation stays in January. | DATABASE 6 says the restore must be tested, not assumed. Pruning by script works with a plain R2 token. | DATABASE 6, spec 12.6 |
| D45 | Bootstrap sets `vm.overcommit_memory=1` for Redis. The Redis healthcheck authenticates with `REDISCLI_AUTH`. | Without it, Redis warns and can fail its background AOF rewrite under memory pressure. | spec 7.3 |
| D46 | **Launch capacity.**<br>- **Monitor cap:** `KA_MAX_MONITORS_TOTAL=300`. At the 30 s minimum interval, that is at most about 200 checks per 20 s tick per region: 4 calls, within 5 in flight.<br>- **Fallback:** if the AWS account's concurrency quota is too low to reserve 5 (new accounts can have 10), `KA_PROBE_RESERVED_CONCURRENCY=-1` deploys unreserved functions.<br>- **Raising the cap:** raise the monitor cap only together with reserved concurrency and `KA_PROBE_CONCURRENCY`. | AWS refuses a reservation that leaves fewer than 100 unreserved. | spec 4.10, 6.7 |
| D47 | Browser tests on the local stack clear the API's rate-limit keys (`ka:rl:*`) through the compose Redis before each run. There is no switch to turn limits off. | Re-runs would hit the 5-per-hour guest limit, and a production switch to disable limits is a foot-gun. | — |

## File map

```
apps/api/src/          live/ (ready, whenSubscribed), lib/trace.ts, lib/metrics.ts, lib/denylist.ts,
                       request log in app.ts, traceparent on MonitorEvents, config                 (Task 1)
pkg/telemetry/         OTel meter provider, leader gauge; telemetrytest/ (manual reader)            (Task 2)
pkg/pipeline/          + TraceID, ValidTraceparent                                                  (Task 2)
services/*/            metrics.go, trace_id log lines; evaluator streamstats.go                      (Task 2)
services/scheduler/    politeness.go, fleet.go, dispatch.go (dedupe, host cap, concurrency), store   (Task 3)
buf.gen.yaml           + apps/web/src/gen output                                                     (Task 4)
apps/web/              new app: api/, auth/, live/, pages/, components/, public/_redirects,_headers  (Tasks 4–5)
tests/browser/         Playwright: landing without API, "Try it" on desktop and phone               (Task 6)
infra/aws/             bootstrap/ (once), modules/probe/, probes/ (CI), build-probe.sh, test.sh      (Task 7)
infra/compose/         docker-compose.prod.yml, Caddyfile, prod.env.example                         (Task 8)
infra/observability/   otelcol.yaml (Task 8); alerts.yaml, alerts.test.yaml (Task 10)
infra/bootstrap/       bootstrap.sh, deploy.sh (Task 8); systemd/keepalive-backup.{service,timer} (Task 9)
infra/backup/          backup.sh, restore-check.sh; infra/docker/backup.Dockerfile                  (Task 9)
tests/infra/           Vitest: compose policy, Caddy, collector, deploy order, backup round trip   (Tasks 8–9)
.github/workflows/     ci.yml (web, infra, browser jobs), deploy.yml, nightly.yml                   (Tasks 4, 6–10)
```

## Not in M3

| Item | Where it goes |
|---|---|
| Fast-lane caps (1 click per 5 s, 30 per hour, 100k invocations per month), the break-it panel, demo monitors, the chaos target. Until then, the public site relies on the guest limits (5 per hour per IP, 3 monitors each), the $1 budget alert and reserved concurrency. | M4 |
| Notifier, outbox, `alert_delivery_ms`, `outbox_pending`, incident grouping and escalation | M4 / January |
| Heartbeats, TCP and TLS checks, status pages, OAuth, deploy markers, EWMA, per-result `is_cold_start` | M5 |
| Sparklines and uptime % on the dashboard (spec 4.11), the world map, OpenAPI, `/api/v2/system/stats`, a Content-Security-Policy on Pages (needs the API origin baked into `_headers`) | M6 |
| Span export (full cross-service traces), PITR, automated monthly restore tests, two-VM HA, the 10k load test | January |
| Cutting the main domain over from v1 | After M6 (roadmap) |

## Accounts, settings and secret names

The roadmap asks this plan to name every secret. Task 11 uses them.

**Accounts (user, once):**
- An Oracle A1 VM: 2 OCPU, 12 GB, Ubuntu 24.04 (fallback: Hetzner CAX11).
- An AWS account.
- The domain on Cloudflare.
- An R2 bucket `keepalive-backups`, with an API token that has Object Read & Write on that bucket only.
- A Grafana Cloud stack, with an OTLP token (metrics and logs write) and a second token with rules write.
- The repo made public.

**GitHub environment `production`** (deployment branches: `v2` only)

Secrets:

| Name | Value |
|---|---|
| `KA_DEPLOY_HOST` | The VM's public IP |
| `KA_DEPLOY_SSH_KEY` | Private ed25519 key of the `deploy` user |
| `KA_DEPLOY_KNOWN_HOSTS` | The VM's host key line, checked by hand once |
| `KA_PROBE_SECRET_FRA`, `KA_PROBE_SECRET_IAD`, `KA_PROBE_SECRET_SIN` | `openssl rand -hex 32` each |
| `GRAFANA_RULES_URL`, `GRAFANA_RULES_USER`, `GRAFANA_RULES_TOKEN` | Prometheus endpoint URL, its instance id, and a token with rules write |

Variables:

| Name | Value |
|---|---|
| `KA_DOMAIN` | The domain |
| `AWS_DEPLOY_ROLE_ARN` | Output of the bootstrap config |
| `KA_TF_STATE_BUCKET` | Output of the bootstrap config |
| `KA_PROBE_RESERVED_CONCURRENCY` | `5`, or `-1` (D46) |

**VM `/opt/keepalive/.env`** (mode 600, written by hand from `infra/compose/prod.env.example`)

| Name | Value |
|---|---|
| `KA_DOMAIN` | The domain |
| `POSTGRES_PASSWORD` | `openssl rand -hex 24` |
| `KA_API_DB_PASSWORD`, `KA_SCHEDULER_DB_PASSWORD`, `KA_EVALUATOR_DB_PASSWORD`, `KA_NOTIFIER_DB_PASSWORD` | `openssl rand -hex 24` each; hex keeps them URL-safe |
| `KA_REDIS_PASSWORD` | `openssl rand -hex 24` |
| `KA_JWT_SECRET` | `openssl rand -hex 32` |
| `KA_ENC_KEYS` | `1:$(openssl rand -base64 32)` |
| `KA_PROBES` | The `ka_probes` output of `infra/aws/probes` |
| `KA_PROBE_SECRETS` | `fra=…,iad=…,sin=…`, the same values as the GitHub secrets |
| `KA_PROBE_CONCURRENCY` | `5` |
| `KA_MAX_MONITORS_TOTAL` | `300` |
| `KA_TARGET_DENYLIST` | Empty at first |
| `GRAFANA_OTLP_ENDPOINT`, `GRAFANA_OTLP_INSTANCE_ID`, `GRAFANA_OTLP_TOKEN` | From the Grafana Cloud stack |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` | `R2_BUCKET=keepalive-backups` |

`KA_IMAGE_TAG` is not in `.env`: `deploy.sh` writes it to `/opt/keepalive/release.env`.

**Other places to set things up**
- **VM files:** `/opt/keepalive/certs/origin.pem` and `origin.key`, a Cloudflare Origin CA certificate for `<domain>` and `*.<domain>`.
- **Cloudflare DNS:**
  - `api-v2` is an A record to the VM, proxied.
  - SSL/TLS mode is Full (strict).
- **Cloudflare Pages:** project `keepalive-v2`, connected to the repo.
  - Production branch: `v2`.
  - Build command: `npm ci --workspace @keepalive/web && npm run build -w @keepalive/web`.
  - Output directory: `apps/web/dist`.
  - Env: `VITE_API_URL=https://api-v2.<domain>` and `NODE_VERSION=24`.
  - Custom domain: `v2.<domain>`.
- **Oracle VCN security list:** ingress TCP 22, 80 and 443.

---

### Task 1: API changes for the web: SSE `ready`, trace ids, request log, denylist, API metrics

**Files:**
- Create:
  - `apps/api/src/lib/trace.ts`, `apps/api/src/lib/metrics.ts`, `apps/api/src/lib/denylist.ts`
  - `apps/api/tests/unit/lib/{trace,denylist,metrics}.test.ts`
- Modify:
  - `apps/api/src/live/hub.ts`, `apps/api/src/live/routes.ts`
  - `apps/api/src/lib/log.ts`, `apps/api/src/app.ts`, `apps/api/src/index.ts`, `apps/api/src/config.ts`
  - `apps/api/src/monitors/service.ts` (`assertTarget`), `apps/api/src/monitors/events.ts`
  - `apps/api/package.json`
- Test (modify):
  - `apps/api/tests/unit/live/hub.test.ts`, `apps/api/tests/unit/config.test.ts`
  - `apps/api/tests/integration/{live,monitors,app}.test.ts`

**Interfaces:**
- Consumes: `LiveHub` (`add(ids, send, close?) => remove`, `channelCount()`), `publishMonitorEvent(deps, monitorId, op)`, `createLogger`, `Config`, `Deps`.
- Produces:

```ts
// lib/trace.ts
export type TraceContext = { traceId: string; spanId: string };
export function parseTraceparent(h: string | undefined): TraceContext | null; // version 00, lowercase hex, ids not all zero
export function newTraceparent(traceId?: string): string;                    // "00-<traceId|random 32>-<random 16>-01"
export const requestContext: AsyncLocalStorage<{ traceparent: string; traceId: string }>;
export function currentTraceparent(): string | undefined;
export function traceMiddleware(): RequestHandler; // keeps a valid incoming traceparent's trace id, else a new one; runs next() inside requestContext

// lib/log.ts: createLogger adds trace_id from requestContext to every line written inside a request.
// app.ts
export function requestLog(log: Logger): RequestHandler; // one "request" line on finish: method, path (no query), status, ms, request_id, trace_id; skips /healthz

// lib/metrics.ts
export type ApiMetrics = { sseOpened(): void; sseClosed(): void; publishError(channel: string): void };
export function createApiMetrics(meter: Meter): ApiMetrics; // sse_connections (up-down counter), redis_publish_errors_total{channel}
export const apiMetrics: ApiMetrics;                         // bound to the global meter (a no-op until setupMetrics)
export function setupMetrics(env: NodeJS.ProcessEnv): { shutdown(): Promise<void> }; // no-op without OTEL_EXPORTER_OTLP_ENDPOINT; service.name "api"; 60 s

// lib/denylist.ts
export function parseDenylist(raw: string | undefined): string[];        // trimmed, lowercased, leading dots dropped, empties dropped
export function isDenied(hostname: string, denylist: string[]): boolean; // exact match or ends with "." + suffix; case and trailing dot ignored

// config.ts: Config gains targetDenylist: string[]   (KA_TARGET_DENYLIST)
// live/hub.ts
whenSubscribed(monitorIds: string[]): Promise<void>; // resolves once every channel's SUBSCRIBE has completed; rejects if one is not subscribed after its sync
// monitors/events.ts: publishMonitorEvent keeps its signature. It sets MonitorEvent.traceparent to
// newTraceparent(parseTraceparent(currentTraceparent())?.traceId) and counts failures with
// apiMetrics.publishError("ka:events:monitor").
```

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `whenSubscribed waits for SUBSCRIBE` (unit, fake subscriber with a deferred `subscribe`) | The promise is pending until `subscribe` resolves, then it resolves. Two ids → it waits for both |
| `whenSubscribed rejects when SUBSCRIBE fails` | `subscribe` rejects → `whenSubscribed` rejects, and the channel is not counted |
| `ready is sent only after SUBSCRIBE completed` (integration) | The first frame is `retry: 3000`. Then `event: ready` with `data: {}`. A LiveUpdate published right after `ready`, with no sleep, arrives as `event: live` |
| `the stream ends without ready when SUBSCRIBE fails` (integration, `vi.spyOn(LiveHub.prototype, "whenSubscribed").mockRejectedValue(…)`) | The response ends after `retry: 3000`, with no `ready`, and `sse_connections` is back to 0 |
| `parseTraceparent` | Accepts `00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01`. Rejects version `ff`, uppercase hex, an all-zero trace id, and wrong lengths |
| `newTraceparent keeps the trace id` | `newTraceparent(id)` starts with `00-<id>-` and has a new 16-hex span id |
| `logs one line per request with trace_id` (integration, capturing logger) | With a `traceparent` header the line's `trace_id` equals its trace id; without one it is 32 hex. `path` has no query string. `/healthz` writes no line |
| `monitor events carry the request's trace id` (integration) | Subscribed to `ka:events:monitor`, a `POST /monitors` with a `traceparent` header publishes a MonitorEvent with the same trace id and a different span id |
| `isDenied` | `isDenied("API.Example.com.", ["example.com"])` is true. `"notexample.com"` and `"example.com.evil.org"` are false. `parseDenylist(" .Example.com, ,foo.org")` gives `["example.com","foo.org"]` |
| `create and update refuse a denied host` (integration, `KA_TARGET_DENYLIST=denied.test`) | `POST` and `PATCH` with `https://x.denied.test/` return 400 `TARGET_DENIED`. Other targets still return 201 or 200 |
| `config reads KA_TARGET_DENYLIST` | Unset → `[]`; a list is parsed |
| `metrics count SSE connections and publish errors` (unit, `MeterProvider` with a `MetricReader` subclass) | `sseOpened` ×2 then `sseClosed` → `sse_connections` is 1. `publishError("ka:events:monitor")` → `redis_publish_errors_total{channel}` is 1 |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:unit -w @keepalive/api && npm run test:integration -w @keepalive/api`. Expected: FAIL on the new tests.

- [ ] **Step 3: Implement.**
  - **Dependencies:** add `@opentelemetry/api@1.10.0`, `@opentelemetry/sdk-metrics@3.1.2`, `@opentelemetry/exporter-metrics-otlp-http@0.302.0` and `@opentelemetry/resources@3.1.2` to the API.
  - **Middleware order in `createApp`:** request id, then `traceMiddleware`, then `requestLog`. All three come before `/healthz` and CORS, so even rejected requests are logged.
  - **SSE route:**
    1. After `flushHeaders()`, write `retry: 3000\n\n`.
    2. Call `hub.add`.
    3. `await hub.whenSubscribed(ids)`. If it throws, run the cleanup and `res.end()`.
    4. If the client is still there, write `event: ready\ndata: {}\n\n`.
    5. Call `apiMetrics.sseOpened()` when set up; call `sseClosed()` in the cleanup, exactly once.
  - **`assertTarget`:** check the denylist before the DNS lookup.
  - **`index.ts`:** call `setupMetrics(process.env)` before `listen`, and `shutdown()` on SIGTERM.

- [ ] **Step 4: Run the tests and see them pass.** Same commands. Expected: PASS. Also run `npm run dev:stack && npm run test:e2e`. Expected: PASS, because the e2e SSE helper skips non-`live` events.

- [ ] **Step 5: Update the docs.**
  - Spec 6.10: the `ready` event and `retry` (D25).
  - Spec 11: the denylist (D34).
  - Spec 10.1: API metrics and `trace_id` in logs.

- [ ] **Step 6: Commit**

```bash
git add apps/api docs/PRODUCT_SPEC.md package-lock.json
git commit -m "feat(api): ready event after SUBSCRIBE, trace ids in logs and events, target denylist, API metrics"
```

---

### Task 2: Go telemetry: metrics, stream gauges and `trace_id` in logs

**Files:**
- Create:
  - `pkg/telemetry/{telemetry.go,telemetry_test.go}`, `pkg/telemetry/telemetrytest/telemetrytest.go`
  - `services/scheduler/internal/scheduler/{metrics.go,metrics_test.go}`
  - `services/evaluator/internal/evaluator/{metrics.go,metrics_test.go,streamstats.go,streamstats_test.go}`
- Modify, together with their `_test.go` files:
  - `pkg/pipeline/pipeline.go`
  - scheduler: `dispatch.go`, `publisher.go`, `service.go`, `main.go`
  - evaluator: `rounds.go` (`LastReceivedAtMs`), `service.go`, `main.go`
  - probe: `services/probe/internal/probe/{handler.go,lambda.go}`, `services/probe/main.go`
  - `go.mod`, `go.sum`

**Interfaces:**
- Consumes: `leader.Elector.IsLeader()`, `Dispatcher`, `PublisherConfig`, `Applied`, `Round`, `kapb.MonitorEvent.GetTraceparent()`, `pipeline.NewTraceparent()`.
- Produces:

```go
// pkg/telemetry
func Setup(ctx context.Context, service string) (shutdown func(context.Context) error, err error) // OTLP/HTTP every 60 s; no-op without OTEL_EXPORTER_OTLP_ENDPOINT
var MsBuckets = []float64{5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000}
func RegisterLeader(m metric.Meter, isLeader func() bool) error // leader_status gauge: 1 while this replica leads, else 0
// pkg/telemetry/telemetrytest
func Meter(t testing.TB) (metric.Meter, func() metricdata.ResourceMetrics) // backed by sdkmetric.NewManualReader
func Find(rm metricdata.ResourceMetrics, name string) (metricdata.Metrics, bool)

// pkg/pipeline
func TraceID(tp string) string      // the 32-hex trace id of a valid traceparent, else ""
func ValidTraceparent(tp string) bool

// scheduler
const (OutcomeOK = "ok"; OutcomeUnavailable = "unavailable")
type CallReport struct {
	Region, ProbeID, Version, BatchID, Detail string
	Outcome   string // OutcomeOK | OutcomeUnavailable (Task 3 adds OutcomeSkipped)
	Health    kapb.ProbeHealth
	ColdStart bool
	Checks    int
	Duration  time.Duration
	At        time.Time
	Results   []*kapb.CheckResult // OK calls only
}
// Dispatcher gains: Report func(CallReport) // nil = ignored; once per call, after its entries reach the Sink; must not block
// PublisherConfig gains: OnDrop func(n int) // called with the number of results dropped by the buffer cap
// Config (service) gains: Metrics *Metrics
type Metrics struct{ /* instruments */ }
func NewMetrics(m metric.Meter) (*Metrics, error)
func (m *Metrics) Drift(d time.Duration) // schedule_drift_ms
func (m *Metrics) Call(r CallReport)     // checks_dispatched_total{region}, probe_batch_duration_ms{region,outcome}, probe_check_duration_ms{region,outcome=ok|fail} from total_ms
func (m *Metrics) Dropped(n int)         // results_dropped_total
// All Metrics methods are nil-receiver safe.

// evaluator
// Round gains: LastReceivedAtMs int64 // newest ReceivedAtMs of the entries that settled it; 0 for restored rounds
// Config gains: Metrics *Metrics
type Metrics struct{ /* instruments */ }
func NewMetrics(m metric.Meter) (*Metrics, error)
func (m *Metrics) Committed(now time.Time, results int, applied []Applied) // results_processed_total, round_verdicts_total{verdict}, result_to_verdict_ms (D42)
func (m *Metrics) PublishFailed()                                        // redis_publish_errors_total{channel="ka:live"}
func (m *Metrics) DeadLettered()                                         // dead_letter_total
type StreamStats struct {
	Entries, Pending int64
	Lag              int64 // valid only when LagKnown
	LagKnown         bool
	LagSeconds       float64
	OldestAgeSeconds float64
}
func ReadStreamStats(ctx context.Context, rdb redis.UniversalClient, stream, group string, now time.Time) (StreamStats, error)
func RegisterStreamGauges(m metric.Meter, read func(context.Context) (StreamStats, error)) error // D41 names; read at collection, 2 s timeout

// probe
// Config gains: Log *slog.Logger
func WithTraceparent(ctx context.Context, tp string) context.Context // ServeHTTP and LambdaHandler set it from the "traceparent" header
```

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `TestSetupIsANoopWithoutEndpoint` | With the env unset, `Setup` returns no error, and `shutdown` returns nil |
| `TestSetupExportsOverOTLP` | Against an `httptest` server set as the endpoint, a counter recorded and then `shutdown` → one `POST /v1/metrics`. Its decoded `ExportMetricsServiceRequest` has resource `service.name="scheduler"` and the counter's name with no unit suffix |
| `TestLeaderGauge` | `leader_status` is 0, and 1 after the func flips |
| `TestTraceID` | A valid traceparent → its id. Uppercase, short, all-zero, or `""` → `""` |
| `TestCallMetrics` (scheduler) | One OK call of 3 checks (one failed) plus one unavailable call for `fra`: `checks_dispatched_total{region="fra"}` is 6; `probe_batch_duration_ms` counts are 1 `ok` and 1 `unavailable`; `probe_check_duration_ms` counts are 2 `ok` and 1 `fail`. No data point anywhere has an attribute other than `region`, `outcome`, `verdict` or `channel` |
| `TestDriftIsTickLateness` | Fake clock, tick fired 120 ms after its nominal time → `schedule_drift_ms` records 120 |
| `TestDroppedResultsAreCounted` | `BufferMax` 2, Redis down, 5 results → `OnDrop` totals 3, and `results_dropped_total` is 3 |
| `TestFastLaneKeepsTheEventsTraceparent` | An `OP_CREATED` event with a valid traceparent → the fast-lane `Round.Traceparent` equals it. An invalid one → a new traceparent |
| `TestCallLogCarriesTraceID` | The captured `probe call` line has `region`, `batch_id`, `checks`, `outcome`, `ms`, and `trace_id` = `TraceID` of the first round's traceparent |
| `TestCommittedMetrics` (evaluator) | Applied: 2 rounds `ALL_REPORTED` (UP, DOWN) and 1 `DEADLINE` (UP). Then `round_verdicts_total` is UP 2, DOWN 1, and `result_to_verdict_ms` has 2 observations, each `now − LastReceivedAtMs`. A restored round (`LastReceivedAtMs` 0) records nothing |
| `TestAssemblerTracksLastReceived` | Entries received at 10, 30 and 20 → `LastReceivedAtMs` is 30 |
| `TestReadStreamStats` (Redis) | 5 entries with known IDs; a group reads 3 and acks 1. Then `Entries` 5, `Pending` 2, `LagSeconds` = (5th ID ms − 2nd ID ms)/1000, `OldestAgeSeconds` from the 1st ID. An unknown group → error |
| `TestStreamGaugesUseTheReader` | A fake `read` → all five gauges are exported with its values. `results_stream_lag` is absent when `LagKnown` is false |
| `TestPublishFailureIsCounted` (evaluator, Redis on a closed port for `PUBLISH`) | `redis_publish_errors_total{channel="ka:live"}` is 1, and the batch still counts as committed |
| `TestVerdictChangeIsLoggedWithTraceID` | After a commit that turns UP into DOWN, one `verdict changed` line has `monitor_id`, `from`, `to` and the `trace_id` of the newest entry for that monitor. A failed attempt logs nothing |
| `TestBatchLogLine` (probe) | `ServeHTTP` with a `traceparent` header → one `batch` line with `batch_id`, `region`, `checks`, `ms`, `health`, `cold_start` and `trace_id` |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:go -- -run 'Setup|Leader|TraceID|CallMetrics|Drift|Dropped|FastLaneKeeps|CallLog|Committed|LastReceived|StreamStats|StreamGauges|PublishFailure|VerdictChange|BatchLog'`. Expected: FAIL.

- [ ] **Step 3: Implement.**
  - **Modules:** add `go.opentelemetry.io/otel`, `go.opentelemetry.io/otel/sdk/metric` and `go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp`, all at v1.48.0.
  - **Histograms** use `metric.WithExplicitBucketBoundaries(MsBuckets...)`.
  - **`main.go` of the scheduler and evaluator:** call `telemetry.Setup(ctx, "<service>")` with deferred shutdown (5 s), `NewMetrics(otel.Meter("<service>"))`, and `RegisterLeader` with the elector's `IsLeader`.
  - **Evaluator main** also calls `RegisterStreamGauges` with `ReadStreamStats`, on every replica (D41).
  - **Wiring:**
    - The scheduler's `Lead` sets `Dispatcher.Report` to `Metrics.Call` and `PublisherConfig.OnDrop` to `Metrics.Dropped`.
    - The evaluator calls `Committed` after a successful commit.

- [ ] **Step 4: Run the tests and see them pass.** Run `npm run test:go -- -race`. Expected: PASS.

- [ ] **Step 5: Update the docs.** Spec 10.1: the metric table gains definitions and the extra metrics (D40–D42), and a line on log correlation.

- [ ] **Step 6: Commit**

```bash
git add pkg services go.mod go.sum docs/PRODUCT_SPEC.md
git commit -m "feat(telemetry): OTLP metrics, stream lag gauges on every evaluator, trace ids in Go logs"
```

---

### Task 3: Scheduler politeness, per-region concurrency and probe fleet records

**Files:**
- Create: `services/scheduler/internal/scheduler/{politeness.go,politeness_test.go,fleet.go,fleet_test.go,store_test.go}`.
- Modify:
  - scheduler `dispatch.go`, `dispatch_test.go`, `store.go`, `service.go`, `metrics.go`, `metrics_test.go`, `main.go`
  - `infra/compose/docker-compose.dev.yml`: scheduler env `KA_PROBE_CONCURRENCY: "5"`.

**Interfaces:**
- Consumes: `Dispatcher`, `call`, `splitCalls`, `callTimeout`, `unavailableEntries`, `CallReport`, `Metrics` (Task 2), `dbtest.PoolAs`.
- Produces:

```go
// politeness.go
func HostOf(target string) string // lowercased hostname, no port or trailing dot; "" if unparsable
type HostLimiter struct{ /* mu; buckets per [region, host] */ }
func NewHostLimiter(perSecond float64, burst int) *HostLimiter
func (l *HostLimiter) Allow(region, host string, now time.Time) bool // drops buckets idle for 10 min
// dedupe groups one region's checks by proto.MarshalOptions{Deterministic: true} bytes of the spec.
// unique[i] stands for rounds members[i]; first-occurrence order is kept.
func dedupe(checks []*kapb.CheckRequest, rounds []*Round) (unique []*kapb.CheckRequest, members [][]*Round)

// dispatch.go
const (
	DefaultConcurrency = 5
	OutcomeSkipped     = "skipped"
	DetailHostRate     = "skipped: per-host rate limit"
	DetailConcurrency  = "skipped: probe concurrency limit"
)
// Dispatcher gains:
//   Concurrency int                                // in-flight calls per region; 0 = DefaultConcurrency
//   Hosts       *HostLimiter                       // nil = no host cap
//   Skipped     func(region, reason string, n int) // reason "host_rate" | "concurrency"; nil = ignored
// call.rounds becomes [][]*Round: each check stands for one or more rounds (fan-out on deliver).
func (d *Dispatcher) InFlight(region string) int

// fleet.go
type ProbeRow struct {
	ID, Region, Version string
	Healthy             bool
	LastBatchAt         time.Time
	LastColdStartAt     *time.Time
}
type SystemEvent struct {
	Kind, Region string // Kind "PROBE_UNHEALTHY" | "PROBE_UNAVAILABLE"
	At           time.Time
	Data         map[string]any // probe_id, detail
}
type FleetStore interface {
	UpsertProbes(ctx context.Context, rows []ProbeRow) error
	InsertSystemEvents(ctx context.Context, evs []SystemEvent) error
}
func NewFleet(store FleetStore, log *slog.Logger) *Fleet
func (f *Fleet) Record(r CallReport)                          // never blocks; ignores OutcomeSkipped
func (f *Fleet) Run(ctx context.Context, every time.Duration) // flush every 5 s, and once more (2 s budget) when ctx ends
func (f *Fleet) Health(region string) (healthy, known bool)

// store.go
func (s *Store) UpsertProbes(ctx context.Context, rows []ProbeRow) error // ON CONFLICT (id) DO UPDATE; last_cold_start_at = COALESCE(EXCLUDED…, probes…)
func (s *Store) InsertSystemEvents(ctx context.Context, evs []SystemEvent) error

// metrics.go gains
func (m *Metrics) Skipped(region, reason string, n int) // politeness_skipped_total{region,reason}
func (m *Metrics) RegisterGauges(regions []string, inflight func(string) int,
	health func(string) (healthy, known bool), scheduleSize func() int) error // probe_inflight{region}, probe_health{region} (only when known), schedule_size
// Config gains: Concurrency int (KA_PROBE_CONCURRENCY)
```

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `TestHostOf` | `https://API.Example.com:8443/x` → `api.example.com`; `http://[::1]:80/` → `::1`; `nonsense` → `""` |
| `TestHostLimiterAllowsBurstThenOnePerSecond` | Burst 20: 20 allowed at t0 and the 21st refused. One more at t0 + 1 s. Another region is independent |
| `TestHostLimiterForgetsIdleHosts` | 1,000 hosts, then 10 min idle and one `Allow` → the internal map holds 1 |
| `TestIdenticalSpecsAreSentOnce` | 3 rounds (different monitors) with byte-identical specs in `fra` → the fake probe receives 1 check. The Sink gets 3 entries, each with its own `round_id`, `monitor_id`, `scheduled_at_ms`, `expected_regions`, `quorum` and traceparent, and the same timings |
| `TestDifferentHeadersAreNotDeduped` | Specs differing only in one header value → the probe receives 2 checks |
| `TestHostCapMarksExcessUnavailable` | Burst 2, and 5 distinct specs on one host → the probe receives 2. Three entries are `PROBE_UNAVAILABLE`, with ok false, `error_class` `PROBE_UNAVAILABLE` and detail `DetailHostRate`. `Skipped("fra","host_rate",3)` was called |
| `TestHostCapCountsAfterDedupe` | 10 identical specs on one host with burst 1 → 1 check sent and 10 PROBE entries, none unavailable |
| `TestConcurrencyCapQueuesAndExpires` | Concurrency 1 and 100 checks (2 calls), with the probe sleeping 300 ms. With a far deadline, the calls never overlap (the probe's own max in-flight is 1). With a deadline that leaves no room after the first call, the second call never reaches the probe, its entries carry detail `DetailConcurrency`, and `Report` gets `OutcomeSkipped` |
| `TestInFlight` | During a slow call `InFlight("fra")` is 1; afterwards 0 |
| `TestFleetUpsertsOncePerFlush` | 10 reports for `aws:eu-central-1` → one upsert row with the newest `LastBatchAt`, the version and the health. `LastColdStartAt` is set only from a report with `ColdStart` |
| `TestFleetEventsOnlyOnTransitions` | For `fra`, reports of healthy, unhealthy, unhealthy, healthy, unavailable, unavailable and skipped → events exactly `[PROBE_UNHEALTHY, PROBE_UNAVAILABLE]` |
| `TestFleetSurvivesStoreErrors` | The store fails once → the rows are kept and written on the next flush. With a store that blocks, `Record` still returns in < 10 ms |
| `TestStoreWritesProbesAndEvents` (DB, as `ka_scheduler_svc`) | Two upserts → one row, updated. A second upsert without a cold start keeps `last_cold_start_at`. The event row has the right kind, region and `data`. The grants are enough |
| `TestFleetGauges` | `probe_inflight{region}` and `schedule_size` follow their funcs. `probe_health{region="fra"}` is 0 after an unhealthy report, and absent for a region never seen |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:go -- -run 'HostOf|HostLimiter|Identical|DifferentHeaders|HostCap|Concurrency|InFlight|Fleet|StoreWrites'`. Expected: FAIL.

- [ ] **Step 3: Implement.**
  - **`Dispatch` per region:**
    1. `dedupe`.
    2. Host cap with `Hosts.Allow`, using the dispatch time.
    3. `splitCalls`.
    4. Each call acquires the region's semaphore, which is lazily created with `Concurrency` slots. It waits at most until `deadline − callTimeout(checks)`. The retry runs inside the same slot.
  - **Fan-out in `deliver`:** `proto.Clone` the result for each member round, then set `RoundId`, `MonitorId` and `ScheduledAtMs`.
  - **`Lead` creates:**
    - `NewHostLimiter(1, int(cfg.Tick/time.Second))`
    - a `Fleet` over the `Store`, started with `go fleet.Run(ctx, 5*time.Second)`
    - a `Report` that calls both `Metrics.Call` and `Fleet.Record`
  - **`main.go`:** reads `KA_PROBE_CONCURRENCY`.

- [ ] **Step 4: Run the tests and see them pass.** Run `npm run test:go -- -race`, then `npm run dev:stack && npm run test:e2e`. Expected: PASS; the failover test still shows no gaps.

- [ ] **Step 5: Update the docs.**
  - Spec 6.7 and 11: D31 and D32.
  - DATABASE 4.3 and 4.5: when `probes` and `system_events` are written (D33).

- [ ] **Step 6: Commit**

```bash
git add services/scheduler infra/compose/docker-compose.dev.yml docs
git commit -m "feat(scheduler): dedupe identical checks, cap requests per host and calls per region, record probe health"
```

---

### Task 4: Web foundation: app shell, API client, sessions, landing page and "Try it"

**Files:**
- Delete: `apps/web/src/**` and the old config files (`apps/web/eslint.config.*` and the like). The old code calls `/api/v1`, which is gone.
- Create:
  - `apps/web/{package.json,index.html,vite.config.ts,tsconfig.json}`
  - `apps/web/public/{_redirects,_headers,robots.txt}`
  - `apps/web/src/{main.tsx,app/router.tsx,app/Layout.tsx}`
  - `apps/web/src/api/{client.ts,types.ts,queries.ts}`
  - `apps/web/src/auth/{session.tsx,UpgradeForm.tsx}`
  - `apps/web/src/pages/{Landing,Bot,Login,Register,NotFound}.tsx` with CSS modules
  - `apps/web/tests/setup.ts`, `apps/web/tests/unit/{client,landing,session,pages,proto}.test.ts(x)`
  - `apps/web/src/gen/**` (generated)
- Modify:
  - `buf.gen.yaml`: a second `protoc-gen-es` output to `apps/web/src/gen` with `target=ts`, `import_extension=none`.
  - `.github/workflows/ci.yml`:
    - The `node` job's "Web build" step becomes "Web: type check, unit tests, build".
    - The `proto` job's diff also covers `apps/web/src/gen`.
  - `package-lock.json`.

**Interfaces:**
- Consumes: the REST API (Task 1 and M2): `/api/v2/auth/*`, `/api/v2/regions`, `/api/v2/monitors*`. Also `proto/testdata/live_update.json`.
- Produces:

```ts
// api/client.ts
export const API_URL: string; // (import.meta.env.VITE_API_URL ?? "http://localhost:3000") without a trailing slash
export class ApiError extends Error {
  status: number; // 0 for network errors and timeouts
  code: string;   // the API's error.code, "NETWORK" or "TIMEOUT"
  details?: { path: (string | number)[]; message: string }[];
}
export function api<T>(path: string, init?: RequestInit & { json?: unknown; timeoutMs?: number }): Promise<T>;
// credentials "include"; JSON in and out; 204 → undefined.
// A 401 UNAUTHENTICATED outside /api/v2/auth/ awaits refreshSession() once and retries once.
export function refreshSession(): Promise<"ok" | "signed-out">; // single-flight; REFRESH_RACE → "ok" (D28); network errors throw

// api/types.ts: the REST shapes of apps/api/src/monitors/views.ts and auth
export type VerdictName = "UP" | "DEGRADED" | "DOWN" | "UNKNOWN";
export type RegionStatus = Record<string, { ok: boolean; ms?: number }>;
export type MonitorState = { verdict: VerdictName; verdictSince: string; regionStatus: RegionStatus } | null;
export type MonitorSummary = { id: string; name: string; type: "HTTP" | "KEYWORD"; target: string; pausedAt: string | null; state: MonitorState };
export type LatestResult = { region: string; scheduledAt: string; ok: boolean; statusCode: number | null; errorClass: string | null;
  errorDetail: string | null; dnsMs: number | null; connectMs: number | null; tlsMs: number | null; ttfbMs: number | null;
  totalMs: number | null; late: boolean /* … the other fields of views.ts */ };
export type MonitorDetail = { /* monitorView fields */ state: MonitorState; latest: LatestResult[] };
export type CheckPoint = { scheduledAt: string; region: string; ok: boolean; dnsMs: number | null; connectMs: number | null;
  tlsMs: number | null; ttfbMs: number | null; totalMs: number | null; isAnomaly: boolean; isColdStart: boolean };
export type RoundRow = { scheduledAt: string; expectedRegions: string[]; quorum: number; verdict: VerdictName | null;
  reporting: number; failures: number; closedAt: string | null; closeReason: string | null };
export type LatencyPoint = { bucket: string; region: string; p50: number; p95: number };
export type User = { id: string; email: string | null; isGuest: boolean; guestExpiresAt: string | null };
export type Region = { code: string; displayName: string; latitude: number; longitude: number };

// api/queries.ts
export const keys: { me: readonly unknown[]; regions: readonly unknown[]; monitors: readonly unknown[];
  monitor(id: string): readonly unknown[]; checks(id: string): readonly unknown[]; rounds(id: string): readonly unknown[];
  latency(id: string): readonly unknown[] };
export function useRegions(): UseQueryResult<Region[]>;
// Task 5 adds the monitor queries and mutations.

// auth/session.tsx
export function useMe(): UseQueryResult<User | null>; // 401 → null
export function useStartGuest(): () => Promise<User>; // GET /auth/me first; reuse any session; else POST /auth/guest (D29)
export function RequireUser(props: { children: ReactNode }): ReactNode; // signed out → /login?next=<path>
export function UpgradeForm(): ReactNode;            // POST /auth/upgrade; on success me refetches (isGuest false)

// pages/Landing.tsx
export function useDemoAvailable(timeoutMs?: number): "checking" | "up" | "down"; // GET /api/v2/regions, 3 s
```

- Routes:
  - `/`, `/bot`, `/login`, `/register`, `*`
  - Lazy, behind `RequireUser`: `/app`, `/app/monitors/new`, `/app/monitors/:id`, `/app/monitors/:id/edit`. Their pages come in Task 5.
  - The `/app` chunk carries Recharts, so the landing page stays small.

- [ ] **Step 1: Scaffold the app.**
  - **Dependencies, pinned to these minors:**
    - `react@19.3.1`, `react-dom@19.3.1`, `react-router@8.5.4` (data mode: `createBrowserRouter`)
    - `@tanstack/react-query@5.108.7`, `recharts@3.11.3`
    - `react-hook-form@7.93.0`, `@hookform/resolvers@7.0.20`, `zod@4.6.7`
    - `@bufbuild/protobuf@2.17.0`
  - **Dev dependencies:** `vite@8.4.3`, `@vitejs/plugin-react@6.3.1`, `typescript@~5.9.3`, `vitest@^4.1.12`, `jsdom@31.3.0`, `@testing-library/react@16.3.3`, `@testing-library/user-event@14.6.15`, `@testing-library/jest-dom@8.0.0`, `msw@3.0.11`.
  - **Scripts:** `dev` (port 5173), `build` (`tsc -b && vite build`), `preview` (`vite preview --port 4173 --strictPort`), `test` (`vitest run`), `typecheck`.
  - **Pages files:**
    - `_redirects`: `/* /index.html 200`
    - `_headers`: for `/*`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`
  - Run `npm run proto` to generate `apps/web/src/gen`.

- [ ] **Step 2: Write the failing tests** (MSW `setupServer`; `@testing-library/jest-dom/vitest` in `tests/setup.ts`)

| Test | Asserts |
|---|---|
| `api sends cookies and JSON` | The `fetch` spy got `credentials: "include"`, `Content-Type: application/json` and the URL `API_URL + path` |
| `api maps the error body to ApiError` | 409 `{error:{code:"LIMIT_REACHED",message}}` → `ApiError` with status 409 and code `LIMIT_REACHED`. `details` are kept. A network failure → code `NETWORK`. `timeoutMs` exceeded → `TIMEOUT` |
| `api refreshes once on 401 and retries` | `GET /monitors` first answers 401 `UNAUTHENTICATED`, then 200 after a 204 refresh → resolves; refresh was called once |
| `concurrent 401s share one refresh` | 3 parallel requests that each get a 401 → exactly 1 `POST /auth/refresh`, and all 3 resolve |
| `refresh outcomes` | `REFRESH_RACE` → `"ok"`. `TOKEN_REUSED`, `TOKEN_INVALID` and a bare 401 → `"signed-out"`, and the original request rejects with 401 |
| `landing renders without the API` (`/regions` never answers, fake timers) | The heading and an enabled "Try it" show at once (state `checking`). After 3 s: the text "The live demo is temporarily unavailable." and "Try it" is disabled |
| `landing shows the notice on a 5xx` | `/regions` 502 → the notice shows |
| `try it reuses an existing session` | `/auth/me` 200 → no `POST /auth/guest`; navigates to `/app/monitors/new` |
| `try it creates a guest` | `/auth/me` 401 → one `POST /auth/guest` → navigates to `/app/monitors/new` |
| `RequireUser redirects to sign-in` | Signed out at `/app/monitors/x` → `/login?next=%2Fapp%2Fmonitors%2Fx` |
| `login shows INVALID_CREDENTIALS on the form` | 401 `INVALID_CREDENTIALS` → a form error; no navigation |
| `upgrade saves a guest's monitors` | `POST /auth/upgrade` with email and password → the guest banner is gone after `me` refetches |
| `bot page names the user agent` | Contains `KeepaliveBot/2`, the three regions, and how to ask for exclusion |
| `generated LiveUpdate parses the shared fixture` | `fromJsonString(LiveUpdateSchema, fixture, { ignoreUnknownFields: true })` gives verdict `Verdict.DEGRADED` and region `sin` not ok |

- [ ] **Step 3: Run the tests and watch them fail.** Run: `npm test -w @keepalive/web`. Expected: FAIL.

- [ ] **Step 4: Implement** the modules above, with the copy fixed by spec 5.3 and D29.

- [ ] **Step 5: Run the tests and see them pass.** Run: `npm test -w @keepalive/web && npm run build -w @keepalive/web && npm run proto && git diff --exit-code -- apps/web/src/gen`. Expected: PASS, and no diff.

- [ ] **Step 6: Update the docs.**
  - ARCHITECTURE 8: the hostnames and cross-origin setup (D23, D24).
  - Spec 5.3: the availability check (D29).
  - Spec 4.1: the bot page (D30).

- [ ] **Step 7: Commit**

```bash
git add apps/web buf.gen.yaml .github/workflows/ci.yml package-lock.json docs
git commit -m "feat(web): new v2 app shell with API client, sessions, landing page and guest Try it"
```

---

### Task 5: Web live pages: dashboard, monitor page, forms and the live client

**Files:**
- Create:
  - `apps/web/src/live/{stream.ts,merge.ts,useLive.ts}`
  - `apps/web/src/pages/{Dashboard,MonitorPage,MonitorForm}.tsx` with CSS modules
  - `apps/web/src/components/{VerdictBadge,RegionChips,PhaseWaterfall,LatencyChart,RoundsTable,GuestBanner}.tsx`
  - `apps/web/tests/unit/{stream,merge,dashboard,monitor-page,monitor-form}.test.ts(x)`
- Modify: `apps/web/src/api/queries.ts`, `apps/web/src/app/router.tsx`.

**Interfaces:**
- Consumes: `api`, `refreshSession`, `ApiError`, the types and `keys` (Task 4), `LiveUpdateSchema`, `Verdict`, `LiveResult` from `src/gen`.
- Produces:

```ts
// live/stream.ts
export interface EventSourceLike {
  readonly readyState: number; // 0 connecting, 1 open, 2 closed
  onerror: ((e: Event) => void) | null;
  addEventListener(type: "ready" | "live", fn: (e: MessageEvent<string>) => void): void;
  close(): void;
}
export type LiveOptions = {
  monitorIds: string[];
  onUpdate(u: LiveUpdate): void;
  onReady(): void;                              // after every (re)connect's ready: reload over REST (D25, D26)
  onSignedOut(): void;
  refresh?: () => Promise<"ok" | "signed-out">; // default refreshSession
  open?: (url: string) => EventSourceLike;      // default new EventSource(url, { withCredentials: true })
};
export const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];
export function openLive(opts: LiveOptions): () => void; // returns close(); URL `${API_URL}/api/v2/live?monitors=<ids joined by ,>`

// live/merge.ts
export type MonitorData = MonitorDetail & { asOf: number }; // newest result scheduledAt (ms) it contains (D27)
export function verdictName(v: Verdict): VerdictName;       // VERDICT_UNSPECIFIED → "UNKNOWN"
export function checkFromLive(r: LiveResult): CheckPoint;   // bigint ms → ISO; missing timings → null
export function latestFromLive(r: LiveResult): LatestResult;
export function withAsOf(d: MonitorDetail): MonitorData;
export function applyLive(d: MonitorData, u: LiveUpdate): MonitorData;            // state only if newer; latest per region by scheduledAt
export function mergeSnapshot(old: MonitorData | undefined, fresh: MonitorData): MonitorData; // config from fresh; state and latest monotonic
export function mergeChecks(old: CheckPoint[], add: CheckPoint[], windowMs: number, now: number): CheckPoint[];
export function applyLiveToList(list: MonitorSummary[], u: LiveUpdate): MonitorSummary[];

// live/useLive.ts
export function useLive(monitorIds: string[], handlers: { onUpdate(u: LiveUpdate): void; onReady(): void }): void;
// opens on mount and when the id set changes; closes on unmount; onSignedOut → navigate to /login

// api/queries.ts gains
export function useMonitors(): UseQueryResult<MonitorSummary[]>;      // refetchInterval 60_000 (D26)
export function useMonitor(id: string): UseQueryResult<MonitorData>;  // refetchInterval 60_000, structuralSharing = mergeSnapshot
export function useChecks(id: string, minutes?: number): UseQueryResult<CheckPoint[]>; // default 60
export function useRounds(id: string, limit?: number): UseQueryResult<RoundRow[]>;     // default 20
export function useLatency(id: string, hours?: number): UseQueryResult<LatencyPoint[]>; // default 24
export function useCreateMonitor(): UseMutationResult<MonitorDetail, ApiError, CreateMonitorInput>;
export function useUpdateMonitor(id: string): UseMutationResult<MonitorDetail, ApiError, Partial<CreateMonitorInput>>;
export function usePauseMonitor(id: string): UseMutationResult<void, ApiError, void>;  // pause; useResumeMonitor likewise
export function useDeleteMonitor(id: string): UseMutationResult<void, ApiError, void>;
// All 60 s refetches: refetchIntervalInBackground false, refetchOnWindowFocus true.

// api/types.ts gains
export type CreateMonitorInput = { /* the body of createMonitorSchema in apps/api/src/monitors/schemas.ts,
  same field names: type, name, target, method, body, headers, expectStatus, keyword, keywordMode, timeoutMs,
  intervalS, regions, quorum, failureThreshold, recoveryThreshold, followRedirects, maxLatencyMs, tags */ };
```

- **Pages:**
  - **Dashboard:**
    - Each monitor row has its name, target host, `VerdictBadge`, `RegionChips` and a paused tag.
    - "Add monitor" is disabled at the limit (3 for guests, 20 for members), with a message saying why.
    - Guests see `GuestBanner`: the expiry time and `UpgradeForm`.
  - **Monitor page:**
    - A header with the verdict and "since", plus pause/resume, edit and delete.
    - `RegionChips`.
    - `PhaseWaterfall` from `latest`: segments dns, connect, tls, ttfb and the rest of total, one row per region, scaled to the largest total. A missing phase has no segment.
    - `LatencyChart`, with two views:
      - **Last hour:** `useChecks(id, 60)` plus live points, one `totalMs` line per region.
      - **24 h:** `useLatency(id, 24)`, p50 and p95.
    - `RoundsTable` from `useRounds(id)`.
  - **Forms:**
    - **Fields:** name, URL, type and keyword (with mode), interval, and regions (checkboxes from `/regions`).
    - **Advanced section, collapsed:** method, expected status, timeout, headers, body, follow redirects, max latency, quorum.
    - **Headers:** names only. On edit, headers are sent only when changed.
    - **Interval:** guests can't pick an interval under 60 s.
    - **Errors:** a 400 `details[].path` goes onto its field. `UNSAFE_TARGET` and `TARGET_DENIED` go on the URL. `LIMIT_REACHED` goes on the form.
  - **Phone layout:** chips wrap, the waterfall stacks, the chart is full width and 220 px high, and the rounds table becomes a list.
  - **Test hooks:** chips have `data-testid="region-chip-<code>"` and `data-state` (`pending`, `up` or `down`). Waterfall rows have `data-testid="waterfall-<code>"`.

- [ ] **Step 1: Write the failing tests** (a `FakeEventSource` via `vi.stubGlobal("EventSource", …)` or the `open` option; fake timers)

| Test | Asserts |
|---|---|
| `openLive calls onReady on every ready` | `ready` → 1 call. Then an error with `readyState` 0 (the browser reconnecting by itself) and `ready` again → 2 calls |
| `openLive parses live events and ignores unknown fields` | `live` data with an extra field → `onUpdate` with a typed `LiveUpdate` (`verdictSinceMs` is a bigint) |
| `openLive refreshes the session after the stream closes and reopens` | An error with `readyState` 2 → `refresh` called once. After 1,000 ms a second EventSource opens on the same URL |
| `openLive signs out when refresh says signed-out` | `onSignedOut` is called once, and no new EventSource opens |
| `openLive backs off and resets after ready` | Five closes in a row → reopen delays of 1, 2, 5, 10 and 30 s, then 30 s again. After a `ready`, the next delay is 1 s |
| `close stops everything` | After `close()`: the EventSource is closed, no timer fires, and `refresh` is never called |
| `a stale snapshot never overwrites a newer live update` | Data `asOf` T, UP. `applyLive` with a result at T+30 s and verdict DOWN. Then `mergeSnapshot` with a fresh snapshot `asOf` T, UP, and a new name → verdict DOWN, `latest` for that region at T+30 s, and the new name |
| `a newer snapshot replaces live data` | Snapshot `asOf` T+60 s → its state and latest win |
| `mergeChecks dedupes and trims` | The same `(region, scheduledAt)` twice → once. Sorted by time. Points older than the window are dropped |
| `verdictName and checkFromLive` | `VERDICT_DEGRADED` → `"DEGRADED"`; `UNSPECIFIED` → `"UNKNOWN"`. For the fixture: `scheduledAt` is an ISO string, `dnsMs` 0, `totalMs` null |
| `monitor page shows the waterfall for each region` | 3 `latest` rows → 3 `waterfall-*` rows. A region without `tlsMs` has no tls segment |
| `monitor page applies a live update` | Emitting a LiveUpdate → the badge text changes, `region-chip-iad` gets the new ms and `data-state`, and the chart has one more point |
| `monitor page reloads over REST on every ready` | The count of `GET /monitors/:id` requests goes up by 1 on each `ready` |
| `dashboard shows chips and applies live updates` | Two monitors → two rows. A LiveUpdate for one → only that row changes |
| `create form maps API errors to fields` | 400 `VALIDATION_FAILED` with `path ["intervalS"]` → an error under interval. `UNSAFE_TARGET` → an error under the URL. `LIMIT_REACHED` → a form-level message |
| `guests cannot pick an interval under 60 s` | For a guest, the interval options start at 60 s |
| `edit sends headers only when changed` | Saving after a name change → the PATCH body has no `headers` key |
| `delete asks for confirmation and returns to the dashboard` | Cancel → no request. Confirm → `DELETE`, then `/app` |
| `pause and resume toggle the paused badge` | Pause → `POST /:id/pause` and the "Paused" badge shows. Resume → `POST /:id/resume` and the badge is gone |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm test -w @keepalive/web`. Expected: FAIL.

- [ ] **Step 3: Implement** the modules above.
  - `useLive`'s `onReady` invalidates the visible queries: `keys.monitor`, `keys.checks` and `keys.rounds`, or `keys.monitors` on the dashboard.
  - `onUpdate` merges with `queryClient.setQueryData`: `applyLive`, `mergeChecks` (window 60 min) and `applyLiveToList`.

- [ ] **Step 4: Run the tests and see them pass.**
  - Run: `npm test -w @keepalive/web && npm run build -w @keepalive/web`. Expected: PASS.
  - Then, by hand, with `npm run dev:stack` and `npm run dev -w @keepalive/web`: create a monitor for `http://target/` and watch the chips fill in.

- [ ] **Step 5: Update the docs.** Spec 6.10: D26–D28, the client half of the live contract.

- [ ] **Step 6: Commit**

```bash
git add apps/web docs/PRODUCT_SPEC.md
git commit -m "feat(web): dashboard, monitor page with waterfall and live chart, monitor forms, SSE client with REST safety net"
```

---

### Task 6: Browser tests: "Try it" on a laptop and a phone

**Files:**
- Create: `tests/browser/{playwright.config.ts,global-setup.ts,try-it.spec.ts}`.
- Modify:
  - `package.json`: devDependency `@playwright/test@1.66.0`, script `"test:browser": "playwright test -c tests/browser/playwright.config.ts"`.
  - `infra/compose/docker-compose.dev.yml`: api `KA_WEB_ORIGIN: http://localhost:5173,http://localhost:4173`.
  - `.github/workflows/ci.yml`: the e2e job.
  - `.gitignore`: `test-results/`, `playwright-report/`.

**Interfaces:**
- Consumes:
  - From `tests/e2e/stack.ts`: `deleteUser(userId)`, `compose(...args)`, `API_URL`.
  - The test hooks of Task 5: `region-chip-<code>` with `data-state`, and `waterfall-<code>`.
- Produces: env knobs for running against production (Tasks 10 and 11):
  - `KA_BROWSER_BASE_URL` (default `http://localhost:4173`, served by `webServer`: `npm run preview -w @keepalive/web`)
  - `KA_BROWSER_TARGET` (default `http://target/`)

Projects: `desktop` (`devices["Desktop Chrome"]`) and `phone` (`devices["Pixel 7"]`). Retries: 0.

- [ ] **Step 1: Write `tests/browser/try-it.spec.ts` and `global-setup.ts`**
  - **Global setup (local only, D47):** `compose("exec", "-T", "redis", "redis-cli", "EVAL", "for _,k in ipairs(redis.call('KEYS', ARGV[1])) do redis.call('DEL', k) end", "0", "ka:rl:*")`.
  - **Test `landing works without the API`:**
    - `page.route("**/api/v2/regions", r => r.abort())`, then open `/`.
    - The heading shows, then "The live demo is temporarily unavailable.", and "Try it" is disabled.
  - **Test `try it: results from 3 regions in under 10 s`:**
    1. Open `/` and click "Try it".
    2. Fill the URL with `KA_BROWSER_TARGET` and submit.
    3. Take `t0` at the click on submit.
    4. Expect `region-chip-fra`, `region-chip-iad` and `region-chip-sin` each to have `data-state` matching `/up|down/` within the remaining time to `t0 + 10_000`.
    5. Expect 3 `waterfall-*` rows.
    6. On every page visited, `document.documentElement.scrollWidth <= window.innerWidth`.
    7. Afterwards, locally only: read `GET /api/v2/auth/me` with `page.request` (it shares the cookies), then `deleteUser(id)`.

- [ ] **Step 2: Run it against the stack**

Run: `npm run dev:stack && npm run build -w @keepalive/web && npx playwright install chromium && npm run test:browser`
Expected: 4 passed (2 tests × 2 projects). If the chips stay `pending` until the 60 s refetch, look at D25 first.

- [ ] **Step 3: Extend the CI `e2e` job.** After `test:e2e`:
  1. `npx playwright install --with-deps chromium`
  2. `npm run build -w @keepalive/web`
  3. `npm run test:browser`
  4. On failure, upload `playwright-report` with `actions/upload-artifact@v7.0.2`.

- [ ] **Step 4: Commit**

```bash
git add tests/browser package.json package-lock.json infra/compose/docker-compose.dev.yml .github/workflows/ci.yml .gitignore
git commit -m "test(browser): Try it shows three regions in under 10 s on desktop and phone"
```

---

### Task 7: Probe Lambdas with OpenTofu

**Files:**
- Create:
  - `infra/aws/bootstrap/{versions.tf,main.tf,variables.tf,outputs.tf,tests/bootstrap.tftest.hcl}`
  - `infra/aws/modules/probe/{versions.tf,main.tf,variables.tf,outputs.tf,tests/probe.tftest.hcl}`
  - `infra/aws/probes/{versions.tf,main.tf,variables.tf,outputs.tf,tests/probes.tftest.hcl}`
  - `infra/aws/{build-probe.sh,test.sh}`
  - `.terraform.lock.hcl` in each root, for linux_amd64, linux_arm64 and darwin_arm64
- Modify:
  - `.gitignore`: `.terraform/`, `*.tfstate*`, `dist/`.
  - `.github/workflows/ci.yml`: new job `infra`.

**Interfaces:**
- Consumes:
  - The probe binary's Lambda mode (M2): `KA_REGION`, `KA_PROBE_SECRET` (≥ 32 bytes), `KA_PROBE_CANARIES` (CSV), `KA_BOT_URL`.
  - The probe id `aws:$AWS_REGION`.
- Produces:

```hcl
# modules/probe — inputs
region_code          string               # "fra" | "iad" | "sin"
probe_zip            string               # zip holding `bootstrap`
secret               string, sensitive    # validation: length >= 32
execution_role_arn   string
bot_url              string
canaries             list(string)  = ["https://www.google.com/generate_204", "https://www.cloudflare.com/cdn-cgi/trace"]
memory_mb            number        = 128
timeout_s            number        = 40
reserved_concurrency number        = 5    # -1 = unreserved (D46)
log_retention_days   number        = 3
# outputs: function_url, function_name
# resources: aws_cloudwatch_log_group.probe ("/aws/lambda/keepalive-probe"), aws_lambda_function.probe
#   (depends_on the log group), aws_lambda_function_url.probe (NONE, BUFFERED),
#   aws_lambda_permission.url (InvokeFunctionUrl, function_url_auth_type NONE),
#   aws_lambda_permission.invoke (InvokeFunction, invoked_via_function_url = true)   (D35)

# probes — root applied by CI
variables: probe_zip, probe_secrets (map(string), sensitive; validation: keys exactly fra, iad, sin),
           bot_url, reserved_concurrency (number, default 5)
providers: aws.fra = eu-central-1, aws.iad = us-east-1, aws.sin = ap-southeast-1; default_tags { project = "keepalive" }
data "aws_iam_role" "exec" { name = "keepalive-probe-exec" }
backend "s3" { key = "probes/terraform.tfstate", region = "eu-central-1", encrypt = true, use_lockfile = true } # bucket via -backend-config
outputs: function_urls = { fra, iad, sin }, ka_probes = "fra=<url>,iad=<url>,sin=<url>"

# bootstrap — applied once by the user (local state)
variables: github_repo = "amh1k/keepalive-monitoring", budget_email (string)
resources: state bucket "keepalive-tofu-state-<account id>" (versioning, SSE, public access block),
           aws_iam_openid_connect_provider (token.actions.githubusercontent.com, client sts.amazonaws.com),
           aws_iam_role.deploy "keepalive-deploy" (trust: aud sts.amazonaws.com,
             sub "repo:<github_repo>:environment:production"), its inline policy (D36),
           aws_iam_role.exec "keepalive-probe-exec" (logs:CreateLogStream, logs:PutLogEvents on the probe log groups),
           aws_budgets_budget (monthly COST, 1.0 USD, email at 100 % actual and forecasted)
outputs: deploy_role_arn, state_bucket, exec_role_arn
```

```bash
infra/aws/build-probe.sh <version>  # GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -tags lambda.norpc -trimpath
                                    # -ldflags "-s -w -X main.version=<version>" -o dist/probe/bootstrap ./services/probe;
                                    # zips it to dist/probe.zip
infra/aws/test.sh                   # tofu fmt -check -recursive infra/aws; then init -backend=false, validate
                                    # and test in bootstrap, modules/probe and probes
```

- [ ] **Step 1: Write the failing tests** (`tofu test` with `mock_provider "aws"`; in `probes`, one mock per alias; `mock_data "aws_caller_identity"` with account `123456789012`).
  - Runs use `command = apply`: the mocks fill computed values such as URLs and ARNs, and no real API is called. Only the `expect_failures` runs use `command = plan`.
  - `probe_zip` points at any existing file (e.g. `main.tf`), so no binary fixture is committed.
  - Policies are written with `jsonencode`, not `aws_iam_policy_document`, so the assertions can read them under mocks.

| Test (run block) | Asserts |
|---|---|
| `probe: lambda_shape` | `runtime == "provided.al2023"`, `architectures == ["arm64"]`, `handler == "bootstrap"`, `memory_size == 128`, `timeout == 40`, `reserved_concurrent_executions == 5`. Env has `KA_REGION == var.region_code` and `KA_PROBE_CANARIES` as the joined list |
| `probe: logs_kept_3_days` | `aws_cloudwatch_log_group.probe.name == "/aws/lambda/keepalive-probe"` and `retention_in_days == 3` |
| `probe: public_url_needs_both_permissions` | URL `authorization_type == "NONE"`. `permission.url`: action `lambda:InvokeFunctionUrl`, `function_url_auth_type == "NONE"`. `permission.invoke`: action `lambda:InvokeFunction`, `invoked_via_function_url == true`. Both have principal `*` |
| `probe: unreserved_fallback` | `reserved_concurrency = -1` → `reserved_concurrent_executions == -1` |
| `probe: short_secret_rejected` | `expect_failures = [var.secret]` for a 31-byte secret |
| `probes: three_regions_and_ka_probes` | `output.ka_probes` matches `^fra=.+,iad=.+,sin=.+$` |
| `probes: secrets_need_all_regions` | `expect_failures = [var.probe_secrets]` without `sin` |
| `bootstrap: trust_is_the_production_environment` | The deploy role's trust condition has `sub == "repo:amh1k/keepalive-monitoring:environment:production"` and `aud == "sts.amazonaws.com"` |
| `bootstrap: no_wildcard_resources` | Every deploy-policy statement except `logs:DescribeLogGroups` has resources other than `"*"`. `iam:PassRole` is limited to the exec role, with `iam:PassedToService = lambda.amazonaws.com` |
| `bootstrap: budget_is_one_dollar` | `limit_amount == "1.0"` and `limit_unit == "USD"`; the notifications go to `var.budget_email` |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `infra/aws/test.sh`. Expected: FAIL (no resources yet).

- [ ] **Step 3: Implement** the three configs and `build-probe.sh`.

- [ ] **Step 4: Run the tests and see them pass.**

Run: `infra/aws/test.sh && infra/aws/build-probe.sh test && unzip -l dist/probe.zip | grep -q ' bootstrap$' && file dist/probe/bootstrap | grep -q 'ARM aarch64'`
Expected: every `tofu test` passes, and the zip holds an arm64 `bootstrap`.

- [ ] **Step 5: Add the CI job `infra`.** It runs on PRs and pushes and has these steps:
  1. checkout
  2. `opentofu/setup-opentofu@v2.0.2` with `tofu_version: 1.13.11`
  3. setup-go
  4. `infra/aws/test.sh`
  5. `build-probe.sh` and the zip check above
  6. `shellcheck infra/aws/*.sh`

  Tasks 8–10 add steps to this job.

- [ ] **Step 6: Update the docs.**
  - ARCHITECTURE 8: OpenTofu, not SAM; the module layout; D35.
  - ARCHITECTURE 9: D36 and D37.
  - Spec 12.3: the probe deployment.

- [ ] **Step 7: Commit**

```bash
git add infra/aws .gitignore .github/workflows/ci.yml docs
git commit -m "feat(infra): probe Lambdas in three regions with OpenTofu, OIDC deploy role and a one-dollar budget"
```

---

### Task 8: Production stack: compose, Caddy, OTel Collector, VM bootstrap and deploy script

**Files:**
- Create:
  - `infra/compose/{docker-compose.prod.yml,Caddyfile,prod.env.example}`
  - `infra/observability/otelcol.yaml`
  - `infra/bootstrap/{bootstrap.sh,deploy.sh}`
  - `tests/infra/{vitest.config.ts,helpers.ts,compose.test.ts,caddy.test.ts,collector.test.ts,deploy.test.ts}`
- Modify:
  - `package.json`: script `"test:infra": "vitest run --config tests/infra/vitest.config.ts"`.
  - `.github/workflows/ci.yml`: the `infra` job runs `shellcheck infra/bootstrap/*.sh` and `npm run test:infra`.

**Interfaces:**
- Consumes: the images of Task 10 (names in Global Constraints), `migrations/`, `infra/db/roles.sql` and the env names in "Accounts, settings and secret names".
- Produces:
  - **The compose project `keepalive`.** Its services:
    - `db`: `timescale/timescaledb-ha:pg16`, `command: postgres -c shared_buffers=2GB -c effective_cache_size=6GB -c maintenance_work_mem=256MB -c work_mem=16MB`, `shm_size: 256m`, volume `ka_pgdata`, `pg_isready` healthcheck.
    - `redis`: `redis:7.4.12-alpine`, with the flags in Global Constraints, volume `ka_redis:/data`, and a healthcheck using `REDISCLI_AUTH`.
    - `migrate` and `db-roles`: profile `tools`, as in dev, with production passwords and the repo-relative volumes `../../migrations` and `../db/roles.sql`.
    - `api`: `127.0.0.1:3000:3000`, `NODE_ENV=production`, `KA_WEB_ORIGIN=https://v2.${KA_DOMAIN}`, `KA_TRUST_PROXY=1`.
    - `scheduler-a`, `scheduler-b`, `evaluator-a`, `evaluator-b`: `keepalive-go` with a distinct `application_name` each.
    - `otel-collector`: user `0`, mounts `/var/lib/docker/containers:ro` and `/:/hostfs:ro`.
    - `caddy`: `network_mode: host`, mounts `/opt/keepalive/certs:/certs:ro`.
    - `backup`: Task 9.
  - **Shared settings:**
    - Every service uses the `x-logging` anchor: json-file, `max-size: 10m`, `max-file: "3"`, `labels: com.docker.compose.service`.
    - Long-running services restart `unless-stopped`.
    - All services that need it get `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318`.
  - **Caddyfile:**
    - Global `servers { trusted_proxies static 0.0.0.0/0 ::/0; client_ip_headers CF-Connecting-IP }` (D38).
    - Site `api-v2.{$KA_DOMAIN}` with `tls /certs/origin.pem /certs/origin.key` and `reverse_proxy 127.0.0.1:3000 { header_up X-Forwarded-For {client_ip} }`.
  - **otelcol.yaml:**
    - Receivers:
      - `otlp` (http on 0.0.0.0:4318)
      - `hostmetrics` (60 s, `root_path: /hostfs`, scrapers cpu, memory, load and filesystem with `system.filesystem.utilization` enabled)
      - `filelog` on `/var/lib/docker/containers/*/*-json.log`. Its operators, in order:
        1. `json_parser` on the Docker line, with the timestamp from `time`.
        2. `move` `attrs["com.docker.compose.service"]` to `resource["service.name"]`.
        3. `move` `log` to the body.
        4. `json_parser` on the body when it starts with `{`.
        5. `trace_parser` from `trace_id`.
    - Processors: `memory_limiter` and `batch`.
    - Exporters: `otlphttp/grafana` to `${env:GRAFANA_OTLP_ENDPOINT}`, with `basicauth/grafana` (`${env:GRAFANA_OTLP_INSTANCE_ID}` and `${env:GRAFANA_OTLP_TOKEN}`).
    - Pipelines: metrics `[otlp, hostmetrics]` and logs `[filelog]`.
  - **`bootstrap.sh`** runs as root and is idempotent: `DEPLOY_PUBKEY="ssh-ed25519 …" bash bootstrap.sh`. Its steps:
    1. apt upgrade.
    2. Remove Oracle's iptables REJECT rules before Docker is installed: delete only `-j REJECT --reject-with icmp-host-prohibited` from INPUT and FORWARD (while `iptables -C` matches, in each of `iptables`, `iptables-legacy` and `iptables-nft` present), and drop those lines from `/etc/iptables/rules.v{4,6}`. Never flush tables or save live rules, so Docker's chains are neither deleted nor persisted. If anything changed, Docker is restarted at the end of the script.
    3. Docker Engine and the compose plugin from Docker's apt repo.
    4. User `deploy`, in the docker group, with that key.
    5. sshd drop-in: `PasswordAuthentication no`, `PermitRootLogin no`, checked with `sshd -t` before the reload.
    6. ufw: default deny incoming, allow OpenSSH, and allow 80/443 from each range in `https://www.cloudflare.com/ips-v4` and `ips-v6`.
    7. `vm.overcommit_memory=1` in `/etc/sysctl.d/90-keepalive.conf`.
    8. Enable unattended-upgrades.
    9. Create `/opt/keepalive/{releases,certs}` owned by `deploy`.
  - **`deploy.sh <release-dir> <image-tag>`**, run as `deploy`. `KA_ROOT` defaults to `/opt/keepalive`.
    1. Write `KA_IMAGE_TAG=<tag>` to `$KA_ROOT/release.env`.
    2. `ln -sfn <release-dir> $KA_ROOT/current`.
    3. Run every compose command as `docker compose -p keepalive -f $KA_ROOT/current/infra/compose/docker-compose.prod.yml --env-file $KA_ROOT/.env --env-file $KA_ROOT/release.env`.
    4. `pull`.
    5. `up -d --wait db redis`.
    6. `run --rm migrate`.
    7. `run --rm db-roles`.
    8. `up -d --wait --remove-orphans`.
    9. `docker image prune -f`.
    10. Keep the 5 newest release directories.
    11. With `KA_DEPLOY_DRY_RUN=1`, it prints each docker command instead of running it.

- [ ] **Step 1: Write the failing tests** (`helpers.ts` runs `docker compose … config --format json` with `--env-file infra/compose/prod.env.example`, `--profile tools`, and `KA_IMAGE_TAG=sha-test` in the environment; the example file has `KA_DOMAIN=example.org`)

| Test | Asserts |
|---|---|
| `redis keeps its data and never evicts` | The command has `--appendonly yes`, `--appendfsync everysec`, `--maxmemory 768mb`, `--maxmemory-policy noeviction` and `--requirepass`. There is a named volume at `/data` and no `ports` |
| `only caddy faces the internet` | `caddy.network_mode == "host"`. `api.ports` is exactly host IP `127.0.0.1`, port 3000. Every other service has no `ports` |
| `images are pinned` | The api, scheduler, evaluator and backup images end in `:sha-test`. Every image has an explicit tag, and none is `latest` |
| `each service uses its own login` | `DATABASE_URL` users are `ka_api_svc`, `ka_scheduler_svc` and `ka_evaluator_svc`. Only migrate, db-roles and backup use `postgres` |
| `the API trusts one proxy and only the v2 origin` | `KA_TRUST_PROXY == "1"` and `KA_WEB_ORIGIN == "https://v2.example.org"`. No service sets `KA_SSRF_ALLOW_CIDRS` or `KA_PROBE_ALLOW_CIDRS` |
| `two replicas of each Go service` | scheduler-a/b and evaluator-a/b exist with distinct `application_name` |
| `logs rotate and carry the service label`, `long-running services restart` | Every service has the logging options above. All but migrate, db-roles and backup have `restart: unless-stopped` |
| `caddy proxies the API host` (`caddy:2.11.9-alpine caddy adapt`) | The JSON has host `api-v2.example.org`, upstream `127.0.0.1:3000`, `X-Forwarded-For` set to `{http.vars.client_ip}`, `client_ip_headers` `["CF-Connecting-IP"]`, and the certificate files `/certs/origin.pem` and `/certs/origin.key` |
| `the collector config is valid` (`otel/opentelemetry-collector-contrib:0.167.0 validate`, dummy `GRAFANA_*`) | Exit 0. The YAML has the pipelines, receivers and exporter above, with filesystem utilization enabled and no `debug` exporter |
| `deploy runs migrations before the API starts` | `KA_DEPLOY_DRY_RUN=1 deploy.sh /tmp/rel sha-test` prints `pull`, `up -d --wait db redis`, `run --rm migrate`, `run --rm db-roles` and `up -d --wait --remove-orphans`, in that order. `release.env` holds `KA_IMAGE_TAG=sha-test` (with `KA_ROOT` pointing at a temp dir) |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:infra`. Expected: FAIL.

- [ ] **Step 3: Implement** the files above. In `prod.env.example`, every variable from the "VM `.env`" table gets a comment with how to generate it.

- [ ] **Step 4: Run the tests and see them pass.** Run: `npm run test:infra && shellcheck infra/bootstrap/*.sh`. Expected: PASS.

- [ ] **Step 5: Update the docs.**
  - Spec 7.3: D45.
  - Spec 12.2–12.5 and ARCHITECTURE 8: the topology, D38 and D39.
  - Spec 4.10 and 6.7: launch capacity (D46).

- [ ] **Step 6: Commit**

```bash
git add infra/compose infra/observability/otelcol.yaml infra/bootstrap tests/infra package.json .github/workflows/ci.yml docs
git commit -m "feat(infra): production compose with Caddy behind Cloudflare, OTel Collector, VM bootstrap and deploy script"
```

---

### Task 9: Nightly backups to R2, with a tested restore

**Files:**
- Create:
  - `infra/docker/backup.Dockerfile`: `FROM postgres:16-alpine`, plus `COPY --from=rclone/rclone:1.76.1 /usr/local/bin/rclone`, plus `curl`.
  - `infra/backup/{backup.sh,restore-check.sh}`
  - `infra/bootstrap/systemd/{keepalive-backup.service,keepalive-backup.timer}`
  - `tests/infra/backup.test.ts`
- Modify:
  - `infra/compose/docker-compose.prod.yml`: service `backup`, profile `tools`, image `ghcr.io/amh1k/keepalive-backup:${KA_IMAGE_TAG}`.
  - `infra/bootstrap/bootstrap.sh`: installs and enables the timer.
  - `tests/infra/compose.test.ts`: backup env names.
  - `.github/workflows/ci.yml`: the `infra` job runs `npm run infra:up` before `test:infra` and sets `KA_TEST_DATABASE_URL` and `KA_REQUIRE_DB=1`.

**Interfaces:**
- **`backup.sh`** (the image entrypoint):
  - Env:
    - `PGHOST`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`
    - `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`
    - `KA_BACKUP_KEEP` (14), `KA_BACKUP_REMOTE` (default `r2:${R2_BUCKET}`; tests give a local path), `KA_METRICS_URL` (optional OTLP/HTTP `/v1/metrics` URL)
  - The script sets `RCLONE_CONFIG_R2_TYPE=s3`, `…_PROVIDER=Cloudflare`, `…_ENDPOINT=https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, `…_NO_CHECK_BUCKET=true`.
  - Steps:
    1. `pg_dump -Fc` to `keepalive-<YYYYMMDDTHHMMSSZ>.dump`.
    2. `pg_restore --list` on it.
    3. `rclone copyto` to `<remote>/pg/`.
    4. Prune to the newest `KA_BACKUP_KEEP` names matching `^keepalive-[0-9]{8}T[0-9]{6}Z\.dump$`.
    5. Push the gauge `backup_last_success_timestamp_seconds` with `service.name=backup`. A failed push only warns.
    6. Print one JSON line: `msg`, `file`, `bytes`.
  - Any failure before the upload exits non-zero and prunes nothing.
- **`restore-check.sh <dump-file>`:**
  1. Start a throwaway `timescale/timescaledb-ha:pg16` container, removed by a trap.
  2. Create `keepalive`, `CREATE EXTENSION timescaledb`, then `timescaledb_pre_restore()`.
  3. `pg_restore --no-owner --no-privileges`.
  4. `timescaledb_post_restore()`.
  5. Print `<table> <count>` for `users`, `monitors`, `rounds`, `check_results` and `monitor_state`.
- **Timer:** `OnCalendar=*-*-* 03:17:00 UTC`, `Persistent=true`. The service runs `docker compose … --profile tools run --rm backup` as `deploy`.

- [ ] **Step 1: Write the failing test** `tests/infra/backup.test.ts`. It skips without `KA_TEST_DATABASE_URL` and fails instead when `KA_REQUIRE_DB=1`.
  - **`backs up, prunes to 14 and reports success`:**
    1. Build `keepalive-backup:test`.
    2. Put 15 old files `keepalive-20250101T0000<nn>Z.dump` (`nn` = 00–14) in a temp `pg/` folder.
    3. Start a local HTTP server that captures `/v1/metrics`.
    4. Run the image on network `KA_TEST_DOCKER_NETWORK`, else `${COMPOSE_PROJECT_NAME:-keepalive-dev}_default`: `PGHOST=db`, user and password `postgres`, `KA_BACKUP_REMOTE=/backups` (the temp dir mounted), `KA_METRICS_URL=http://host.docker.internal:<port>/v1/metrics` and `--add-host host.docker.internal:host-gateway`.
    5. Expect exit 0, and 14 files in `pg/`: the new one plus the 13 newest old ones.
    6. The captured OTLP JSON has `backup_last_success_timestamp_seconds` within 60 s of now.
  - **`restores what it backed up`:** `restore-check.sh` on the new dump prints counts equal to `SELECT count(*)` on the dev database for the same 5 tables.
  - **`a failed dump changes nothing`:** a wrong `PGPASSWORD` → non-zero exit, the same 15 files, and no metrics request.

- [ ] **Step 2: Run it and watch it fail.** Run: `npm run infra:up && KA_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/keepalive KA_REQUIRE_DB=1 npm run test:infra -- backup`. Expected: FAIL.

- [ ] **Step 3: Implement** the files above.

- [ ] **Step 4: Run it and see it pass.** Run the same command, then `shellcheck infra/backup/*.sh infra/bootstrap/*.sh`. Expected: PASS.

- [ ] **Step 5: Update the docs.** DATABASE 6 and spec 12.6: D44, including the restore steps from `restore-check.sh`.

- [ ] **Step 6: Commit**

```bash
git add infra/docker/backup.Dockerfile infra/backup infra/bootstrap infra/compose tests/infra .github/workflows/ci.yml docs
git commit -m "feat(backup): nightly pg_dump to R2 keeping 14, success metric, and a tested restore check"
```

---

### Task 10: Deploy workflow, nightly check and operator alerts

**Files:**
- Create: `.github/workflows/{deploy.yml,nightly.yml}`, `infra/observability/{alerts.yaml,alerts.test.yaml}`.
- Modify: `.github/workflows/ci.yml`. The `infra` job gains:
  - `promtool check rules`
  - `promtool test rules` via `prom/prometheus:v3.17.0` with `--entrypoint promtool`
  - `actionlint` via `rhysd/actionlint:1.7.12`

**Interfaces:**
- Consumes:
  - `infra/aws/build-probe.sh` and `infra/aws/probes` (Task 7)
  - `infra/bootstrap/deploy.sh` and the release layout (Task 8)
  - `infra/docker/{api,go,backup}.Dockerfile`
  - the secret names above
- Produces:
  - **`deploy.yml`:**
    - **Triggers:**
      - `workflow_call` from a `deploy` job in `ci.yml` that needs every CI job and runs only for `push` to `refs/heads/v2` (never on PRs), with `secrets: inherit` and `contents: read`, `packages: write`, `id-token: write`.
      - `workflow_dispatch`. The jobs run only when `github.ref` is `refs/heads/v2`.
    - Checkout uses `github.sha`. `concurrency: deploy-production`, never cancelled; `ci.yml` does not cancel in-progress runs for pushes to `v2`.
    - **Jobs:**
      1. **`images`:** a matrix of image {api, go, backup} × {`ubuntu-24.04` amd64, `ubuntu-24.04-arm` arm64}. Each pushes by digest (`push-by-digest=true`) and uploads the digest. `packages: write`.
      2. **`manifest`:** `docker buildx imagetools create`, tagging `sha-<12>` and `v2` for each image.
      3. **`probes`:** environment `production`, `id-token: write`.
         1. `build-probe.sh <sha>`.
         2. `configure-aws-credentials` with `role-to-assume: ${{ vars.AWS_DEPLOY_ROLE_ARN }}` and region eu-central-1.
         3. `tofu init -backend-config=bucket=${{ vars.KA_TF_STATE_BUCKET }}`.
         4. `tofu apply -auto-approve` with `TF_VAR_probe_secrets` (JSON of the three secrets), `TF_VAR_bot_url=https://v2.${KA_DOMAIN}/bot` and `TF_VAR_reserved_concurrency`.
         5. Print `ka_probes`.
      4. **`vm`:** needs `manifest` and `probes`; environment `production`.
         1. Write the SSH key and `KA_DEPLOY_KNOWN_HOSTS`.
         2. `rsync --relative` the release paths (`infra/compose/`, `infra/observability/otelcol.yaml`, `infra/bootstrap/`, `infra/db/roles.sql`, `migrations/`) to `/opt/keepalive/releases/<sha>/`.
         3. `ssh deploy@host /opt/keepalive/releases/<sha>/infra/bootstrap/deploy.sh /opt/keepalive/releases/<sha> sha-<12>`.
         4. Smoke test: `curl -fsS --retry 10 --retry-delay 3 https://api-v2.${KA_DOMAIN}/healthz`.
      5. **`alerts`:** environment `production`. Prepend `namespace: keepalive` to `alerts.yaml` (D43), then `grafana/mimirtool:3.2.7 rules sync --rule-files=… --address=$GRAFANA_RULES_URL --id=$GRAFANA_RULES_USER --key=$GRAFANA_RULES_TOKEN`.
  - **`nightly.yml`:** cron `17 4 * * *` plus `workflow_dispatch`. The cron starts only once `v2` is the default branch (Task 11, Step 9); until then run it by hand. It runs `npm ci`, `npx playwright install --with-deps chromium`, then `KA_BROWSER_BASE_URL=https://v2.${{ vars.KA_DOMAIN }} KA_BROWSER_TARGET=https://example.com/ npm run test:browser` (spec 5.3).
  - **`alerts.yaml`:** group `keepalive`, every rule labelled `severity: page`.

| Alert | Expression | For |
|---|---|---|
| `LeaderMissing` | `sum by (job) (leader_status{job=~"scheduler\|evaluator"}) < 1 or absent(leader_status{job="scheduler"}) or absent(leader_status{job="evaluator"})` | 1m |
| `ResultsStreamLag` | `max(results_stream_lag_seconds) > 60` | 5m |
| `StreamBudgetHalf` | `max(results_stream_entries) > 400000 or max(results_stream_oldest_age_seconds) > 21600` | 5m |
| `ProbeRegionUnavailable` | `sum by (region) (rate(probe_batch_duration_ms_count{outcome="unavailable"}[5m])) / sum by (region) (rate(probe_batch_duration_ms_count[5m])) > 0.5` | 5m |
| `AllProbesUnhealthy` | `max(probe_health) == 0` | 2m |
| `ResultsDropped` | `increase(results_dropped_total[10m]) > 0` | 0m |
| `DiskAlmostFull` | `max(system_filesystem_utilization_ratio{mountpoint="/"}) > 0.8` | 10m |
| `BackupFailed` | `time() - max_over_time(backup_last_success_timestamp_seconds[3d]) > 26 * 3600 or absent_over_time(backup_last_success_timestamp_seconds[3d])` | 0m |

- [ ] **Step 1: Write the failing promtool tests** (`alerts.test.yaml`, 1m evaluation interval)

| Case | Asserts |
|---|---|
| `LeaderMissing fires when no scheduler leads` | Both scheduler series are 0 for 3m → firing for `job="scheduler"` at 2m. One series at 1 → nothing |
| `LeaderMissing fires when the metric is gone` | No `leader_status{job="evaluator"}` series → firing |
| `ResultsStreamLag` | Lag 30 s → nothing. 120 s for 6m → firing |
| `StreamBudgetHalf` | 450,000 entries for 6m → firing. 300,000 entries at 1 h age → nothing |
| `ProbeRegionUnavailable fires at 60 % unavailable calls` | `fra`: 60 % unavailable for 10m → firing with `region="fra"`. `iad` at 10 % → nothing |
| `AllProbesUnhealthy` | fra, iad and sin all 0 for 3m → firing. One at 1 → nothing |
| `ResultsDropped` | The counter goes 0 → 5 → firing |
| `DiskAlmostFull` | 0.85 for 11m → firing. 0.75 → nothing |
| `BackupFailed` | The last sample 27 h ago → firing. One 2 h ago → nothing. Never any sample → firing |

- [ ] **Step 2: Run them and watch them fail.** Run: `docker run --rm -v "$PWD/infra/observability:/w" --entrypoint promtool prom/prometheus:v3.17.0 test rules /w/alerts.test.yaml`. Expected: FAIL (there are no rules yet).

- [ ] **Step 3: Implement** `alerts.yaml`, `deploy.yml` and `nightly.yml` as above.

- [ ] **Step 4: Run the checks and see them pass.**

Run: `docker run --rm -v "$PWD/infra/observability:/w" --entrypoint promtool prom/prometheus:v3.17.0 check rules /w/alerts.yaml && docker run --rm -v "$PWD/infra/observability:/w" --entrypoint promtool prom/prometheus:v3.17.0 test rules /w/alerts.test.yaml && docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:1.7.12 -color`
Expected: `SUCCESS` for every rule test, and no actionlint findings.

- [ ] **Step 5: Update the docs.**
  - Spec 10.3: the alert list and "no leader for 1 min" (D40, D43).
  - Spec 12.5: the workflow (D39).

- [ ] **Step 6: Commit**

```bash
git add .github/workflows infra/observability docs
git commit -m "feat(ops): deploy workflow with multi-arch images, OIDC probe deploy and SSH release; alert rules with tests"
```

---

### Task 11: Go live

This task is a checklist run with the user. The user does the steps that need their accounts; nothing else is needed.

- [ ] **Step 1: Set up the accounts** (user). Create everything in "Accounts, settings and secret names", except the values that come from later steps.

- [ ] **Step 2: Bootstrap AWS** (user, with admin credentials).
  1. Run `tofu -chdir=infra/aws/bootstrap init && tofu -chdir=infra/aws/bootstrap apply -var budget_email=<email>`.
  2. Put its outputs into the GitHub variables.
  3. Run `aws lambda get-account-settings --region <each>`. If `ConcurrentExecutions` is below 105, set `KA_PROBE_RESERVED_CONCURRENCY=-1` and request a quota increase (D46).
  4. Confirm the budget email subscription.

- [ ] **Step 3: Prepare the VM** (user).
  1. Add the VCN ingress rules.
  2. Copy the repo's `infra/bootstrap/bootstrap.sh` to the VM and run `sudo DEPLOY_PUBKEY="…" bash bootstrap.sh`.
  3. Put the Origin CA files in `/opt/keepalive/certs/`.
  4. Write `/opt/keepalive/.env` from `prod.env.example` (mode 600). Keep the example's placeholder `KA_PROBES` (`*.example.invalid` URLs) for now: compose and the scheduler reject an empty value, and the function URLs exist only after the first deploy's `tofu apply`. Until it is replaced, the scheduler's probe calls fail and no checks run.
  5. Set up Cloudflare DNS and Pages as listed.

- [ ] **Step 4: First deploy.**
  1. Merge the M3 PR into `v2`. CI runs, then `deploy`.
  2. Expected: images pushed, three Lambdas applied, `ka_probes` printed, and the VM healthy at `https://api-v2.<domain>/healthz`.
  3. Replace the placeholder `KA_PROBES` in `.env` with the printed `ka_probes`.
  4. Re-run `deploy` with `workflow_dispatch` so the scheduler picks it up.

- [ ] **Step 5: Check that the probes work.**
  1. Run `SELECT id, region, version, health, last_batch_at FROM probes` through `docker compose exec db psql`.
  2. Expected: 3 rows, `aws:eu-central-1`, `aws:us-east-1` and `aws:ap-southeast-1`, all `HEALTHY`, each with `last_batch_at` within a minute.
  3. CloudWatch shows `batch` lines with `trace_id`.

- [ ] **Step 6: Check backups.**
  1. Run `sudo systemctl start keepalive-backup.service`.
  2. Expected: a dump in R2 `pg/`.
  3. Download it and run `infra/backup/restore-check.sh <file>` on a laptop. The counts must match production.

- [ ] **Step 7: Check telemetry.**
  - In Grafana Explore, every alert expression returns data (or, for `BackupFailed`, returns nothing). If the hostmetrics name differs, fix `DiskAlmostFull` to match.
  - Logs from `api`, `scheduler` and `evaluator` show up with `service.name`, and one `trace_id` can be followed from a `POST /monitors` request line to the scheduler's `probe call` line.
  - Route the Mimir alertmanager's default policy to the user's contact point, then send a test notification.

- [ ] **Step 8: Check the "done when" (roadmap M3).**
  - On a phone (mobile data) and on a laptop, open `https://v2.<domain>`, click "Try it", add a real URL, and see three regions in under 10 s.
  - Then run: `KA_BROWSER_BASE_URL=https://v2.<domain> KA_BROWSER_TARGET=https://example.com/ npm run test:browser -- --grep "try it"`
  - Expected: 2 passed.

- [ ] **Step 9: At cutover** (user). Make `v2` the default branch. Only then does GitHub run `nightly.yml`'s schedule; until then run Nightly by hand with `workflow_dispatch` on `v2`.

---

## Milestone check (M3 "done when")

Run from a fresh clone of the M3 branch:

```bash
npm ci && npm run infra:reset; npm run infra:up \
  && npm run test:go -- -race \
  && npm run test:unit -w @keepalive/api && npm run test:integration -w @keepalive/api \
  && npm test -w @keepalive/web && npm run build -w @keepalive/web \
  && npm run proto && git diff --exit-code -- pkg/kapb apps/api/src/gen apps/web/src/gen \
  && infra/aws/test.sh \
  && docker run --rm -v "$PWD/infra/observability:/w" --entrypoint promtool prom/prometheus:v3.17.0 test rules /w/alerts.test.yaml \
  && KA_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/keepalive KA_REQUIRE_DB=1 npm run test:infra \
  && npm run dev:stack && npm run test:e2e && npm run test:browser
```

Expected:
- Every Go, API, web, OpenTofu, infra and promtool test passes, and generated code is unchanged.
- The M2 end-to-end test still passes: no gaps after failovers, with politeness on.
- Locally, "Try it" shows three regions in under 10 s on the desktop and phone projects.
- CI is green on the PR: `node` (with the web), `go`, `proto`, `infra` and `e2e` (with the browser tests).
- After merge, Task 11 is complete:
  - production answers on `v2.<domain>` and `api-v2.<domain>`
  - three Lambdas report healthy
  - a backup was restored
  - every alert expression returns data
  - the "Try it" check passed on a real phone and a laptop, and in Playwright against production

Then:
- Open the PR into `v2`, with a body that has no attribution lines.
- Give the plain-language walkthrough of what was built.
