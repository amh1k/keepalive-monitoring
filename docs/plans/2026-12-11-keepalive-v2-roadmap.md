# Keepalive v2: Implementation Roadmap (Dec 11 – Dec 31, 2026)

> **For agentic workers:** this is the index. Each milestone gets its own step-by-step plan in `docs/plans/`, written at the start of that milestone (M1's is already written: `2026-12-11-m1-foundations.md`). Execute a milestone plan with superpowers:subagent-driven-development or superpowers:executing-plans.

**Goal:** a public, multi-region uptime monitor with correct alerts and the recruiter demo, live on the internet by **December 31, 2026**.

**Spec:** `docs/PRODUCT_SPEC.md`, `docs/ARCHITECTURE.md`, `docs/DATABASE.md`. When this roadmap and the spec disagree on *what* to build, the spec wins; this roadmap only decides *order* and *what is cut*.

**Who does what:** Claude writes all code, tests, migrations, CI and infrastructure. You (1) create the cloud accounts and secrets listed below, (2) review and merge one PR per milestone, (3) try the live product on your phone and laptop, (4) make the open product decisions. After each milestone Claude gives you a plain-language walkthrough of what was built, so you can explain every part (anti-goal A6).

---

## 1. Why this is faster than the spec's roadmap

The spec estimates 15–19 weeks part-time. Three changes make three weeks plausible:

1. **No work on code that will be deleted.** The spec's Phase 0–1 fixes bugs and adds SSE to the old BullMQ pipeline. We skip that and build the new pipeline directly; the old workers, queues and their tests are deleted in M2.
2. **The full target schema goes in at once.** `docs/DATABASE.md` is already validated on TimescaleDB, so it becomes the baseline migration in M1 instead of being added phase by phase.
3. **Multi-region from day one, locally.** The probe is one Go binary that runs as an AWS Lambda *or* as a local container. Three local probe containers labelled `fra`, `iad`, `sin` exercise quorum in M2, before any AWS account exists.

## 2. Calendar and cut line

| Milestone | Dates | Ships | Priority |
|---|---|---|---|
| **M1 Foundations** | Dec 11–12 | Monorepo, dev stack, SQL migrations, protobuf contracts, leader election, CI | Must |
| **M2 Pipeline** | Dec 13–17 | Go probe, scheduler, evaluator; API v2 + SSE; full local stack, 3 local regions | Must |
| **M3 Live** | Dec 18–21 | New web app, Lambdas in 3 AWS regions, Oracle VM deploy, backups, telemetry | Must |
| **M4 Alerts and demo** | Dec 22–26 | Outbox + notifier (Discord, Slack, email, webhook), incidents, chaos target, break-it panel | Must |
| **M5 Breadth** | Dec 27–29 | Cron job checks, TCP/TLS checks, status pages, Google/GitHub sign-in, deploys, EWMA/CUSUM | Stretch |
| **M6 Proof** | Dec 30–31 | README, ADRs, "under the hood" page, smoke load test, chaos report | Stretch |

**Cut line:** M1–M4 are the commitment for Dec 31. M5–M6 are done in order as far as time allows; whatever is left moves to January with no redesign needed (the schema already contains it). Dec 24–25 are treated as half days; M4 has that slack built in.

**Deferred to January regardless:** incident grouping (spec 8.4), escalation steps, quiet hours, re-notify sweep, full cross-service traces, the 10,000-monitor load test, point-in-time backups and automated restore tests, Telegram, Playwright checks, two-VM HA (Option C), custom status-page domains, and migrating data from the old GCP deployment (only if it holds data you want to keep).

## 3. What you need to set up, and by when

These cannot be done by Claude. Start the first three **today**: Oracle and AWS sign-ups can take days to clear.

| By | Task | Used in |
|---|---|---|
| **Dec 12** | **Oracle Cloud** account; create one Ampere A1 VM, 2 OCPU / 12 GB, Ubuntu 24.04, your SSH key. If no region has capacity by Dec 17, fall back to a Hetzner CAX11 (~€6/month) so launch isn't blocked | M3 |
| **Dec 12** | **AWS** account; AWS Budgets alert at $1; note the account ID | M3 |
| **Dec 12** | **Domain** (decision D5) bought and its DNS moved to a **Cloudflare** account | M3 |
| Dec 12 | Merge PR #10 (the spec) into `v2`, so milestone branches start from it | M1 |
| Dec 17 | **Cloudflare R2** bucket `keepalive-backups` and an API token for it | M3 |
| Dec 17 | **Grafana Cloud** free account; OTLP endpoint and token | M3 |
| Dec 17 | Make the GitHub repo public (decision D6), so GHCR and Actions are free | M3 |
| Dec 21 | **Resend** account with your domain verified (DNS records in Cloudflare) | M4 |
| Dec 21 | A **Discord** server with a webhook for the public demo feed; a **Slack** workspace webhook for testing | M4 |
| Dec 26 | **Google** OAuth client and **GitHub** OAuth app, callback URLs on your domain | M5 |

Secrets go into GitHub Actions secrets and the VM's `.env` file; never into the repo. Claude will list the exact secret names in M3's plan.

**Open decisions (defaults are used unless you say otherwise):** D1 niche = indie devs and small SaaS teams; D7 guest alerts = demo feed only.

## 4. How work flows

- **Branches:** `main` keeps the **old app**, untouched and still running where it runs today. `v2` is the long-lived branch for the new system, created from `main` on Dec 11. Each milestone gets one branch cut from `v2` (`feat/m1-foundations`, `feat/m2-pipeline`, …) and one PR **into `v2`**, never into `main`. Each PR must have green CI before you review it.
- **Cutover (after v2 is ready, not part of this roadmap's dates):** merge `v2` into `main`, point the old app's domain at the new system, then shut the old GCP deployment down. Until then, v2 runs on its own hostname (e.g. `v2.<your-domain>`) so both apps are live side by side.
- Commits: small and frequent, **no Co-Authored-By or "Generated with" lines** (repo rule).
- Every milestone ends with its "done when" check run for real (commands and output shown to you), then the walkthrough.
- The milestone plan for M(n+1) is written while you review M(n), so there is no idle time.

---

## 5. Milestones

Each milestone lists its tasks with the decisions that its detailed plan will expand into steps. Section numbers refer to `docs/PRODUCT_SPEC.md` (spec) and `docs/DATABASE.md` (db).

### M1 Foundations (Dec 11–12): detailed plan `2026-12-11-m1-foundations.md`

Monorepo (`apps/api`, `apps/web`, one Go module at the root), dev compose (TimescaleDB, Redis with the spec's settings, dbmate), the whole schema as SQL migrations with Go schema tests, protobuf contracts with Go and TypeScript code generation, the `pkg/leader` advisory-lock election, and CI.

**Done when:** `npm run infra:up` from a clean clone migrates an empty database; `go test ./...` passes against it; CI is green on the PR.

### M2 Pipeline (Dec 13–17)

| # | Task | Key decisions |
|---|---|---|
| 2.1 | `pkg/checks`: HTTP and keyword checks | `httptrace` phase timings (dns, connect, tls, ttfb, total); dial-time SSRF guard (private, loopback, link-local, CGNAT, metadata, reserved, IPv6 equivalents), with an allowlist only for tests; keep-alives off; redirects off by default; error classes from spec 4.3; body read capped at 1 MB |
| 2.2 | `services/probe` | One binary: Lambda function-URL handler, or `--http :8081` locally. HMAC-SHA256 over `sentAtMs + "." + body`, 30 s replay window; pool of 50; calls of at most 50 checks; canaries (off locally); region from `AWS_REGION` or `--region` |
| 2.3 | Secrets encryption, Go and TS | AES-256-GCM `nonce(12) ‖ ciphertext ‖ tag(16)`, key ring `KA_ENC_KEYS="1:<base64>,2:<base64>"`, `enc_key_id` column; one golden test vector shared by both languages |
| 2.4 | `services/scheduler` | `pkg/leader` key 7201001; load query db 5.1; min-heap + map; deterministic jitter (FNV-1a of monitor ID mod interval); aligned 20 s ticks for all regions; one deadline per round = tick + 30 s + 5 s transit + 5 s grace; retry once if it still fits the deadline, else `PROBE_UNAVAILABLE`; XADD `ResultEntry` to `ka:results` (fields `d`, `tp`); `WATERMARK` entry every 1 s; budget 800k entries or 12 h; 10k in-memory buffer on Redis failure; `ka:events:monitor` + 5-minute re-sync; fast lane for a monitor's first check |
| 2.5 | `services/evaluator` | `pkg/leader` key 7201002; group `evaluators` (created with `MKSTREAM`); one transaction per batch (db 5.2); open round row at first vote; watermark rule spec 8.1; quorum verdict as a pure function with the spec's table of cases; verdicts applied in `scheduled_at` order; `monitor_state`; incident open/resolve by failure threshold (outbox rows come in M4); XACK after commit; XAUTOCLAIM min-idle 0 on takeover + 30 s sweep; dead letter `ka:results:dead` after 5 deliveries; XTRIM MINID; rebuild open rounds (db 5.3); PUBLISH `ka:live:<id>` |
| 2.6 | API v2 | `prisma db pull` from the migrated DB replaces the old Prisma schema and migrations; connects as `ka_api_svc`; email/password auth with hashed per-device refresh tokens; guests; `/api/v2/monitors` CRUD with Zod, encrypted headers, `ka:events:monitor`; monitor detail (latest result per region with phases, rounds, `latency_1m`); SSE `/api/v2/live` with one ref-counted Redis subscriber and 15 s heartbeats; spec 6.10 fixes (trust proxy, error shapes, no enumeration). BullMQ workers, queues and their tests deleted |
| 2.7 | Full local stack | Dockerfiles (Go: multi-stage to distroless static; Node: `node:24-slim`); compose adds api, scheduler ×2, evaluator ×2, probe ×3 (`fra`, `iad`, `sin`); `npm run dev:stack` |
| 2.8 | End-to-end test | `tests/e2e/pipeline.test.ts` against the running stack: register, create a monitor pointing at a local test server, get an UP round from 3 regions within 30 s; `docker kill` each leader in turn and confirm no round is lost and the gap is < 5 s |

**Done when (spec Phase 2):** checks flow scheduler → probe → stream → evaluator → TimescaleDB → SSE; killing either leader causes < 5 s of disruption with no lost results; the API returns the phase waterfall.

### M3 Live (Dec 18–21)

| # | Task | Key decisions |
|---|---|---|
| 3.1 | Web app v2 (`apps/web`) | Landing page that still renders when the core is down; guest "Try it"; dashboard with verdict and region chips; monitor page with phase waterfall, latency chart, live updates via `EventSource`; add/edit/pause/delete forms; phone layout. Hosted on Cloudflare Pages |
| 3.2 | Probe Lambdas (`infra/aws`) | OpenTofu, one module applied to `eu-central-1`, `us-east-1`, `ap-southeast-1`; arm64 `provided.al2023`, 128 MB, function URL (auth in code via HMAC), reserved concurrency 5, log retention 3 days; deployed from Actions with GitHub OIDC (no long-lived AWS keys) |
| 3.3 | Production deploy (`infra/compose`, `infra/bootstrap`) | `docker-compose.prod.yml` + Caddy; `bootstrap.sh` (Docker, firewall 80/443/SSH, compose up); multi-arch images (amd64 + arm64) to GHCR; deploy over SSH on every push to `v2`; migrations run before the API starts |
| 3.4 | Backups | Nightly `pg_dump` to R2, 14 kept |
| 3.5 | Telemetry | JSON logs with `trace_id` everywhere; the spec 10.1 metrics via an OTel Collector to Grafana Cloud; operator alerts for stream lag, missing leader, disk > 80 %, failed backup |

**Done when (spec Phase 1):** a stranger opens the link, clicks "Try it", adds a URL and sees results from 3 AWS regions in < 10 s, on a phone and a laptop.

### M4 Alerts and demo (Dec 22–26)

| # | Task | Key decisions |
|---|---|---|
| 4.1 | Channels and policies | API + UI; config encrypted; webhook URLs SSRF-checked on save; Discord/Slack only on their official hosts; "send test" button |
| 4.2 | Outbox writes | Evaluator writes `outbox` rows in the incident transaction (db 5.2), keys `incidentId:eventType:occurrence:channelId` |
| 4.3 | `apps/notifier` | Claim loop db 5.5 with lease; Discord, Slack, email (Resend), signed webhooks with dial-time SSRF checks and no redirects; backoff; `FAILED` + retry button; `alert_deliveries`; `ka:events:outbox` nudge; public demo Discord feed |
| 4.4 | Incidents | List, timeline (`incident_events`), acknowledge in the app and from a signed link in alert messages, plain-English diagnosis from `error_class` |
| 4.5 | `services/chaos-target` | Modes `healthy`, `down_all`, `down_region`, `slow`, `flaky`, `sleepy`, expired TLS; per-session isolation via `ka:chaos:<session>`; `chaos_truth` written by the API |
| 4.6 | Break-it panel | "Expected / what happened" cards; limits: 1 click per 5 s and 30 per hour per session, 100k fast-lane invocations per month globally |

**Done when (spec Phases 3–4):** `down_region` gives DEGRADED and **no** alert; `down_all` gives exactly one alert per channel; the 2-minute recruiter path (spec 5.1) works end to end on the live site.

### M5 Breadth (Dec 27–29, stretch)

In this order, each shippable on its own: (1) cron job checks: `/hb/:token` ingest, scheduler deadlines and ping publication with the `run_id` rewind, evaluator `processed_ping_at`; (2) TCP and TLS-expiry checks in `pkg/checks`; (3) public status pages with Cloudflare caching (30 s, stale-if-error); (4) Google (OIDC, PKCE, nonce) and GitHub sign-in with browser-bound `state`, `user_identities`, linking from settings; (5) deploy webhook, deploy markers and correlation; (6) EWMA anomalies, CUSUM regressions, cold-start detection; (7) accuracy meter.

### M6 Proof (Dec 30–31, stretch)

README with a GIF, the architecture diagram and a one-command local run; ADRs 001–010 (spec 16.4), one page each; "under the hood" page backed by `/api/v2/system/stats`; k6 smoke test with 1,000 fake monitors and a short report; chaos script (leader kills, Redis restart) and report; delete the remaining legacy file `script.ts` (the old `deployment_guide.md` and `next_level_roadmap.md` were removed on Dec 11 and stay on `main`).

---

## 6. Risks

| Risk | Mitigation |
|---|---|
| Oracle has no free Arm capacity | Sign up today; Hetzner fallback by Dec 17 so M3 isn't blocked |
| AWS account verification is slow | Local probes keep M2 unblocked; Lambdas are only needed on Dec 19 |
| Stream and round logic has subtle bugs | The verdict and watermark logic are pure functions with table tests; the M2 end-to-end test kills leaders for real |
| Review becomes the bottleneck | One PR per milestone with green CI and the milestone check already run, so your review is reading, not debugging |
| Too much to explain at once | A plain-language walkthrough at the end of each milestone, not one at the end |
