# M4 Alerts and Demo Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Tasks list their dependencies; tasks whose dependencies are met can run in parallel worktrees.

**Goal:** alerts a user can trust, and a demo a recruiter can break. On the live site:
- the chaos target in `down_region` gives DEGRADED and **no** alert;
- `down_all` gives **exactly one** alert per channel;
- the 2-minute recruiter path works: "Try it" → a populated guest dashboard → add a URL → break the demo target and watch quorum, an incident, an alert in the demo feed, and the recovery.

**Architecture:**
- **Outbox:** the evaluator writes `outbox` rows in the same transaction that opens or resolves an incident (DATABASE 5.2), one per subscribed channel, then publishes `ka:events:outbox`.
- **Notifier:** a second entrypoint of the API package (D48), run as its own container and database login. It claims due rows with `SKIP LOCKED` and a 60 s lease (DATABASE 5.5), sends to Discord, Slack, email (Resend) and signed webhooks over an SSRF-guarded transport with no redirects, records `alert_deliveries`, and backs off, then gives up as `FAILED` (retry button in the app).
- **Incidents:** list, timeline from `incident_events`, acknowledge in the app or from a signed link, and a plain-English diagnosis the evaluator writes from the error class.
- **Chaos target:** a small Go service. Each guest gets a session `/t/<id>` whose mode the API keeps in Redis (`ka:chaos:<id>`) and logs in `chaos_truth`. Expired TLS is served on its own DNS-only hostname.
- **Break-it panel:** an animated exhibit on the guest dashboard. Each click sets a mode and asks the scheduler for an immediate round plus follow-ups every 10 s, inside per-session and monthly limits. Alerts for the demo go to one public Discord channel and to an in-app feed.

**Tech Stack:** no new runtime dependencies.
- Notifier: Node 24 `node:https` (no `fetch`, so no redirect following exists), `pg`, `ioredis`, `zod` (all already in `@keepalive/api`). Resend, Slack and Discord through their HTTP APIs; no SDKs.
- Chaos target: Go 1.26 standard library plus `github.com/redis/go-redis/v9` (already in `go.mod`).
- Web: the M3 stack (React 19.3, react-router 8.5, React Query 5.108), the Sodium tokens and the exhibit hook from `apps/web/src/landing/`.

**Spec:**
- `docs/PRODUCT_SPEC.md`: sections 4.3, 4.4, 4.8, 5.1, 5.2, 5.3, 6.5.1, 6.8, 6.9, 7.3, 8.6, 10.1, 10.3, 11.
- `docs/DATABASE.md`: sections 1.2, 2.5, 2.6, 4.5, 4.6, 4.7, 4.8, 5.2, 5.5, 6.
- `docs/ARCHITECTURE.md`: sections 3, 5, 8, 9.
- Roadmap: `docs/plans/2026-12-11-keepalive-v2-roadmap.md`, M4 (4.1–4.6), Dec 22–26 (Dec 24–25 half days).
- Builds on M3 (`M3-PLAN.md`). M3's "Not in M3" rows marked M4 are covered here, except those listed in "Not in M4".

## Global Constraints

**Git**
- `feat/m4` was cut from `feat/m3`, because the M3 PR (#15) has not merged. After it merges, merge `v2` into `feat/m4` (no force-push), then open one PR into `v2`.
- Commit messages and the PR body carry **no** `Co-Authored-By` or "Generated with" lines.

**Database**
- **No new migrations.** Every table, enum and grant M4 needs exists since M1:
  - `notification_channels`, `notification_policies`, `outbox`, `alert_deliveries`, `chaos_sessions`, `chaos_truth`, `incident_events` (DATABASE 4.5–4.7).
  - The notifier role: `SELECT` on `notification_channels`, `SELECT (id, status)` on `incidents`, `SELECT, UPDATE, DELETE` on `outbox`, `SELECT, INSERT` on `alert_deliveries`, `INSERT` on `incident_events` (DATABASE 4.8). It cannot read `monitors` or `users`, so the outbox `payload` carries everything a message needs.
  - The API: `INSERT` on `outbox` (test sends) and `UPDATE (status, attempts, next_attempt_at, last_error)` (retry); `UPDATE (status, acknowledged_at, acknowledged_by)` on `incidents`; `INSERT` on `incident_events` and `chaos_truth`; full access to `notification_channels`, `notification_policies`, `chaos_sessions`.
  - The evaluator: `SELECT` on channels and policies, `INSERT` on `outbox` and `incident_events`.
- `ka_notifier_svc` already exists (`infra/db/roles.sql`; dev password `dev_notifier`, CI `ci_notifier`, production `KA_NOTIFIER_DB_PASSWORD`).

**Names**
- Hosts:
  - Demo target: `target.<domain>`, Cloudflare-proxied, served by Caddy to the chaos target.
  - Expired TLS: `expired.target.<domain>:8443`, **DNS-only**, straight to the chaos target (D57).
- Compose services: `notifier` (image `keepalive-api`, command `node apps/api/dist/src/notifier/main.js`), `chaos-target` (image `keepalive-go`, entrypoint `/usr/local/bin/chaos-target`). No new images.
- Redis:

| Key or channel | Kind | Writer → reader | Value |
|---|---|---|---|
| `ka:events:outbox` | pub/sub | evaluator, API → notifier | `OutboxEvent` JSON (a nudge) |
| `ka:chaos:<sessionId>` | key, TTL 48 h | API → chaos target | the mode, e.g. `down_region:sin` |
| `ka:fastlane:<YYYYMM>` | counter, TTL 40 d | scheduler → API | fast-lane Lambda invocations this UTC month |
| `ka:rl:chaos:<sessionId>:gap` | key, PX 5000 | API | one click per 5 s |
| `ka:rl:chaos:<sessionId>:h:<unix hour>` | counter, TTL 3700 s | API | clicks this hour |
| `ka:email:<YYYYMMDD>` | counter, TTL 2 d | notifier | emails sent today (UTC) |

- Outbox idempotency keys (DATABASE 4.6; the roadmap's `incidentId:eventType:occurrence:channelId` with the `inc:` prefix):
  - `inc:<incidentId>:DOWN:0:<channelId>` and `inc:<incidentId>:RECOVERED:0:<channelId>`. `occurrence` is `incidents.notify_count`, which stays 0 until re-notification lands (January).
  - `test:<uuid>` for test sends and email verification.
- Webhook headers: `X-Keepalive-Event`, `X-Keepalive-Idempotency-Key`, `X-Keepalive-Timestamp` (Unix seconds), `X-Keepalive-Signature: sha256=<hex HMAC-SHA256(secret, timestamp + "." + body)>`.
- Signed links: `https://v2.<domain>/ack/<token>` and `https://v2.<domain>/verify-email/<token>` (D54).

**Limits**

| Limit | Value | Where |
|---|---|---|
| Break-it clicks | 1 per 5 s and 30 per hour, per chaos session | API (D58) |
| Fast-lane invocations | 100,000 per UTC month, globally (`KA_FAST_LANE_MONTHLY_CAP`) | scheduler (D60) |
| Follow-up rounds per click | 2–6 by mode, every 10 s (D59) | scheduler |
| Active demo sessions | 50 (`KA_MAX_DEMO_SESSIONS`) | API (D55) |
| Channels | 10 per member; guests 0 | API (D67) |
| Test sends | 5 per 10 min per user | API |
| Ack links | 20 requests per 15 min per IP | API |
| Emails | 90 per UTC day (`KA_EMAIL_DAILY_CAP`; Resend's free tier is 100/day, verify) | notifier |
| Demo Discord webhook | 25 messages per minute, in process | notifier (D62) |

**Notifier constants**
- Lease 60 s. Send timeout 10 s per request. Claim batch 20. At most 5 sends in flight.
- Backoff after attempt n: 5 s, 30 s, 2 min, 10 min, 30 min, 1 h, 2 h, 4 h. After attempt 8: `FAILED`.

**Web**
- Every new screen follows the M4 design draft the user approved in Task 10. Sodium palette (`apps/web/src/styles/tokens.css`), Chakra Petch 600 headings, Funnel Sans body, IBM Plex Mono for data. Hard corners, hairline frames with corner ticks, square cells (`exhibit.module.css`: `cell`, `ok`, `deg`, `fail`). No green/red pills, no rounded SaaS cards, no plain vertical timelines.
- Animated exhibits use `useExhibitMotion` (runs only on screen, honours "Pause motion" and `prefers-reduced-motion`, shows a telling still frame).
- Every page works at 360 px with no horizontal scrolling. API calls go through `api()` with `credentials: "include"`.

**Tests**
- Everything from M2 and M3 keeps passing.
- Local env for database tests (after `npm run infra:up`):
  - `KA_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/keepalive?sslmode=disable`
  - `KA_TEST_API_DATABASE_URL=postgres://ka_api_svc:dev_api@localhost:5433/keepalive?sslmode=disable`
  - `KA_TEST_NOTIFIER_DATABASE_URL=postgres://ka_notifier_svc:dev_notifier@localhost:5433/keepalive?sslmode=disable` (**new**; CI sets the `ci_notifier` form)
  - `KA_TEST_REDIS_URL=redis://localhost:6379/0`
- New commands: `npm run test:e2e -- alerts` and `npm run test:browser -- break-it` (both need `dev:stack`).

## Task graph

| Task | Title | Depends on |
|---|---|---|
| 1 | Contracts and shared pieces | — |
| 2 | Evaluator: outbox rows, diagnosis, nudge | 1 |
| 3 | Chaos target service | 1 |
| 4 | Scheduler: break-it fast lane, monthly budget, politeness exemption | 1 |
| 5 | API: channels, policies, test send, retry, email verification | 1 |
| 6 | Notifier engine: claim, lease, idempotency, backoff, metrics | 1 |
| 7 | Notifier senders: Discord, Slack, email, webhook, safe transport | 1 |
| 8 | API: incidents, timeline, acknowledge (app and link) | 1 |
| 9 | API: demo sessions, break-it endpoint and limits | 1 |
| 10 | Design draft for the M4 screens (user review gate) | — |
| 11 | Web: Sodium app shell, incidents, channels, policies, link pages | 1, 10 approved |
| 12 | Web: guest dashboard, break-it exhibit, demo feed | 1, 10 approved |
| 13 | Local stack and end-to-end tests | 2–9, 11, 12 |
| 14 | Production: compose, Caddy, deploy, nightly, operator alerts | 3, 6 |
| 15 | Go live | 13, 14, PR merged |

Waves: {1, 10} → {2, 3, 4, 5, 6, 7, 8, 9} → {11, 12, 14} → {13} → {15}. Tasks 11 and 12 code against the API shapes written here, with MSW, so they need not wait for 5, 8 and 9.
Shared files several tasks touch (merge, don't overwrite): `apps/api/src/app.ts` (one `app.use` line per router), `docs/PRODUCT_SPEC.md`, `apps/web/src/app/router.tsx`, `apps/web/src/api/{types,queries}.ts`.

## Review Focus

1. **The notifier crashes after the receiver accepted a message but before it recorded the delivery, or a send outlives its lease.**
   - Expected: at most one duplicate, never a lost alert. A worker whose lease expired can't overwrite the row another worker now holds. Email and webhooks carry the idempotency key, so the receiver can drop the duplicate.
   - Tests: Task 6 `a crash after sending sends at most twice`, `a stale worker cannot overwrite a newer claim`, `a delivered key is skipped`, `the send timeout is well inside the lease`; Task 7 `email sends the outbox key as Idempotency-Key`, `webhook carries the idempotency key and a valid signature`.
2. **The evaluator replays a batch, or two evaluators briefly overlap during a failover.**
   - Expected: one incident, one outbox row per channel and event.
   - Tests: Task 2 `TestReplayedBatchQueuesNothingNew`, `TestOverlappingLeadersQueueOneAlert`.
3. **Noise and flapping: one region down, a flaky region, a monitor that bounces.**
   - Expected: DEGRADED never alerts; `down_region` and `flaky` never open an incident; each real incident sends one DOWN and one RECOVERED per channel; a DOWN retried after its RECOVERED went out is dropped.
   - Tests: Task 2 `TestDegradedNeverQueues`, `TestFlappingQueuesOnePairPerIncident`; Task 3 `TestFlakyFailsOneRegionPerSlot`; Task 6 `a DOWN that would land after its RECOVERED is skipped`; Task 13 `down_region: DEGRADED and no alert`, `down_all: exactly one alert per channel`.
4. **SSRF through a notification channel: a webhook that redirects, a hostname that later resolves to a private address, an IP literal, plain HTTP, a fake Discord host.**
   - Expected: refused on save, and again at connection time; redirects are never followed.
   - Tests: Task 5 `webhook URLs are checked on save`, `Discord and Slack only on their official hosts`; Task 7 `a hostname that resolves to 127.0.0.1 is blocked at dial time`, `a private IP literal is refused`, `redirects are not followed`, `rules are checked again at send time`.
5. **Someone abuses the break-it panel or the fast lane.**
   - Expected: 1 click per 5 s and 30 per hour per session; a session can only change its own target; past the monthly budget the rounds wait for the normal tick; the shared Discord webhook is never flooded; the politeness exemption covers only our own target hosts.
   - Tests: Task 9 `clicks are limited to one per 5 s`, `the 31st click in an hour is refused`, `a guest only ever changes their own session`; Task 4 `TestBudgetFallsBackToTheTick`, `TestExemptHostsSkipTheHostCap`, `TestFollowUpsCappedAtSix`; Task 7 `the demo webhook defers the 26th message in a minute`.
6. **Guest and member permissions.**
   - Expected: guests can't create channels or policies, their own monitors never alert (D7), demo monitors are read-only, and the public demo feed shows no text a guest typed and no ack link. Incidents, alerts and channels are only visible to their owner. A link token works only for its purpose and incident, and opening a link never changes anything.
   - Tests: Task 5 `guests cannot create channels or policies`, `another user's channel is a 404`; Task 8 `incidents are scoped to their owner`, `GET on an ack link changes nothing`, `an ack token cannot verify an email`; Task 9 `demo monitors are read-only`, `guest monitors get no policy`; Task 7 `the demo feed ignores the monitor name and has no ack link`.
7. **Message injection: a monitor named `@everyone` or `<https://evil|click>`.**
   - Expected: no mentions, no injected links, escaped HTML in email.
   - Tests: Task 7 `discord escapes markdown and allows no mentions`, `slack escapes control characters`, `email escapes HTML`.

## Decisions this plan makes

M2 used D1–D22 and M3 D23–D47, so M4 starts at D48. The task that makes each decision also updates the doc named in the last column.

| # | Decision | Why | Doc |
|---|---|---|---|
| D48 | **The notifier is a second entrypoint of the API package**: `apps/api/src/notifier/`, built into `keepalive-api`, run as compose service `notifier` with its own login `ka_notifier_svc`, using `pg` directly (no Prisma). | It shares the AES key ring, the SSRF guard, the logger, trace ids, metrics setup, channel rules and link signing with the API. A separate `apps/notifier` workspace would need a shared package plus build ordering in Docker, CI and Vitest for about 300 lines of shared code. Same pattern as `keepalive-go` (one image, one entrypoint per service). | spec 6.2, 16.3; ARCHITECTURE 3 |
| D49 | **Outbox writes.** In the batch transaction, for rounds that transaction closed: an incident it opened gets one `DOWN` row per channel, and an incident it resolved gets one `RECOVERED` row per channel. A channel qualifies when a policy for the monitor lists the event, the channel is enabled, and (for EMAIL) it is verified. Key `inc:<incidentId>:<EVENT>:0:<channelId>`, `ON CONFLICT DO NOTHING`. Each row also writes an `ALERT_QUEUED` timeline event. After the commit, `ka:events:outbox` is published when rows were written. DEGRADED never queues anything in M4. | DATABASE 5.2. Writing only for rounds this transaction closed, and opening the incident with `ON CONFLICT … DO NOTHING RETURNING id`, makes replays and overlapping leaders queue nothing twice. | DATABASE 5.2; spec 6.6, 8.6 |
| D50 | **Payload v1** (JSON in `outbox.payload`): `{v, event, incidentId, monitor: {id, name, host}, errorClass, failingRegions, expectedRegions, summary, firstFailureAt, openedAt, resolvedAt}`. `host` is the target's host only, never the full URL. Fixtures `proto/testdata/alert_payload_{down,recovered}.json` are read by the Go writer's and the TypeScript reader's tests. | The notifier can't read `monitors`. A path or query string can hold secrets. A shared fixture keeps Go and TypeScript in step, like the other contracts. | spec 16.2; DATABASE 4.6 |
| D51 | **Plain-English diagnosis** is written by the evaluator (`Diagnose`) into `incidents.summary` and the payload, from the error class and the failing and expected regions: a fixed sentence per error-class family, no LLM. | Spec 4.3. One implementation, stored once; the web and every channel show the same text. | spec 4.3 |
| D52 | **Claiming and finishing a row.** Claim as DATABASE 5.5 (`attempts + 1`, `next_attempt_at = now() + 60 s` as the lease, `claimed_by`). Before sending: already delivered (`alert_deliveries_one_success`) → `DELIVERED` without a send; attempts > 8 → `FAILED`; channel disabled, or EMAIL not verified → `DELIVERED` (with `delivered_at`, as the `outbox_delivered` CHECK requires) and `last_error = 'skipped: …'`; a `DOWN` whose `RECOVERED` for the same incident and channel is already delivered → skipped. Every finishing write is conditional on `(id, claimed_by, attempts)` of its claim, so a worker whose lease expired can't overwrite a newer claim. Outcomes: 2xx → `DELIVERED`; 408, 429, 5xx and network errors → `PENDING` with the backoff (429 waits at least its `Retry-After`); 3xx, other 4xx, an invalid config or a blocked address → `FAILED` at once. `ALERT_DELIVERED` is written on success and `ALERT_FAILED` only when the row becomes `FAILED`. "Retry" sets `PENDING`, `attempts = 0`, `next_attempt_at = now()`. | DATABASE 2.6, 5.5; spec 8.6. A 10 s send timeout keeps every attempt well inside the 60 s lease. Retrying a 404 webhook 8 times helps nobody. Resetting `attempts` is needed: with 8 kept, the next claim would fail the row at once. | spec 8.6; DATABASE 5.5 |
| D53 | **Outbound HTTP** uses `node:https.request` with `lookup` set to the SSRF-checking resolver, after refusing private IP literals (Node skips `lookup` for literals). Redirects are never followed (Node has no redirect logic). Webhooks need `https:`. Discord: `https://discord.com` or `https://discordapp.com`, path `/api/webhooks/<digits>/<token>`. Slack: `https://hooks.slack.com/services/…`. These rules are checked on save and again at send time. | Spec 11. Checking at dial time closes DNS rebinding; checking at send time covers rows written before a rule changed. | spec 11 |
| D54 | **Signed links.** `KA_LINK_SECRET` (≥ 32 chars). Token = `base64url(JSON {p, s, e})` + `.` + `base64url(HMAC-SHA256(secret, "<p>." + payload))`, with purpose `p` (`ack` or `verify-email`), subject `s` and expiry `e` (Unix s). Ack links last 7 days and are signed by the notifier; email-verification links last 24 h and are signed by the API. Links open a web page (`/ack/<token>`, `/verify-email/<token>`) whose button POSTs to the API. A GET never changes anything. Acknowledging by link records `actor_user_id = NULL` and `data.via = "link"`. | Slack and Discord unfurl and prefetch links, so a GET that acknowledged would acknowledge every incident as it was posted. The web origin passes the API's `Origin` check. | spec 4.4, 4.8, 11 |
| D55 | **Demo sessions.** `POST /auth/guest` also creates, when `KA_DEMO_TARGET_URL` is set and fewer than `KA_MAX_DEMO_SESSIONS` (50) sessions are active: a `chaos_sessions` row; three `is_demo` monitors ("Demo target" on `<target>/t/<id>`, 60 s; "Demo target, sleeps when idle" on `<target>/sleepy/<id>`, 120 s; "Public site" on `KA_DEMO_PUBLIC_URL`, 60 s); one DISCORD channel with `is_demo_feed = true`; and one policy (DOWN, RECOVERED) from the demo target to that channel. Demo monitors don't count toward the guest's 3 or `KA_MAX_MONITORS_TOTAL`. They are read-only through the monitors API. Upgrading to a member deletes the demo set and ends the session. A guest's own monitors get no policies (D7). | Spec 5.1: the dashboard is populated on arrival. Read-only names keep guest-typed text out of the public Discord channel. 50 sessions at 60 s add about 34 checks per 20 s tick per region, inside the M3 capacity (D46). | spec 4.10, 5.1; DATABASE 4.7 |
| D56 | **Chaos target.** `services/chaos-target`, in the `keepalive-go` image. Routes: `/t/<uuid>` (mode from Redis, read on **every** request, no cache; missing key or Redis error → `healthy`), `/sleepy/<uuid>` (always sleepy), `/healthz`. Modes: `healthy` 200; `down_all` 503; `down_region:<r>` 503 when `X-Keepalive-Region` is `r`; `slow:<ms>` waits, then 200; `flaky:<pct>` (below); `sleepy` waits 2–4 s on the first request after 60 s idle. `flaky:<pct>`: time is cut into 10 s slots; in a slot, with probability pct %, exactly **one** region (picked by an FNV hash of session and slot) gets 503. A self-signed certificate that expired on 2020-01-02 is made at start and served on `:8443`. Every response is `Cache-Control: no-store`. The target never touches Postgres. | A cached mode would let the first fast-lane round see the old mode. Failing healthy on a Redis error never makes a false alarm. Spec 5.2 asks "random 30 % failures" to open **no** incident, but with three independent regions, 2 of 3 fail in 21.6 % of rounds, so two DOWN rounds in a row (an incident) come up in about 1 in 4 bursts of 7 rounds. One failing region per slot is what the button claims to show. Go reports an expired leaf before an unknown issuer, so a self-signed expired certificate is classed `TLS_EXPIRED` (pinned by a test). | spec 5.2, 6.9 |
| D57 | **Target hostnames.** `target.<domain>` is proxied by Cloudflare to Caddy, then to the chaos target on `127.0.0.1:3100`. `expired.target.<domain>` is a DNS-only record to the VM, port `8443` published on all interfaces: the one port besides Caddy that faces the internet, on purpose. "TLS breaks" swaps the demo monitor's target to `https://expired.target.<domain>:8443/t/<id>`; any other mode swaps it back. | Cloudflare would terminate TLS with a valid certificate, and ufw admits 443 only from Cloudflare (M3 D38). Docker-published ports bypass ufw, which here is what we want. | spec 6.9, 12.5; ARCHITECTURE 8 |
| D58 | **Break-it endpoint.** `POST /api/v2/demo/chaos {mode}` with modes `healthy`, `down_all`, `down_region:fra\|iad\|sin`, `slow:1500`, `flaky:30`, `tls_expired`. Order: (1) `SET ka:rl:chaos:<sid>:gap NX PX 5000`, else 429 `CHAOS_TOO_FAST` with `retryAfterMs`; (2) `INCR` the hour counter, over 30 → 429 `CHAOS_HOURLY_LIMIT`; (3) `SET ka:chaos:<sid> <mode> EX 172800`; (4) one transaction: insert `chaos_truth`, swap the target when entering or leaving `tls_expired`, extend `chaos_sessions.expires_at`; on failure, put the previous mode back in Redis and answer 503; (5) publish `MonitorEvent{OP_FAST_LANE, follow_ups}` for the demo target. The session is always the caller's; no id is accepted. | Spec 5.2, 6.5.1. Keys under `ka:rl:` are cleared by the browser tests' global setup (M3 D47). | spec 5.2 |
| D59 | **Break-it rounds.** New `MonitorEvent.Op OP_FAST_LANE = 5` and `uint32 follow_ups = 4`. The scheduler reloads the monitor, sends one round now, then `follow_ups` more every 10 s (capped at 6). A new `OP_FAST_LANE` for the same monitor replaces the pending follow-ups. Follow-ups by mode: `down_all` 3, `healthy` 3, `down_region` 3, `tls_expired` 3, `slow` 2, `flaky` 6. Follow-ups live in the leader's memory; after a failover the normal schedule carries on. | Spec 5.2 says "until the verdict settles (at most 6)", but the scheduler can't see verdicts. With thresholds of 2, four rounds settle every scenario. | spec 5.2, 6.5.1 |
| D60 | **Monthly fast-lane budget.** Before each fast round (a new monitor's first check or a break-it round), the scheduler runs `INCRBY ka:fastlane:<YYYYMM> <regions>` (expire 40 days). If the total passes `KA_FAST_LANE_MONTHLY_CAP` (100,000), the round goes out with the next normal tick instead. A Redis error lets the round through. The API reads the key and reports `fastLane: false`; the panel then says "Demo is busy: results in up to 20 s". | Spec 6.5.1. Only the scheduler knows what it sent. Reserved concurrency and the $1 budget still bound a Redis outage. | spec 6.5.1, 6.7 |
| D61 | **Politeness exemption.** `KA_POLITENESS_EXEMPT_HOSTS` (scheduler) lists hosts that skip the per-host token bucket: `target.<domain>` and `expired.target.<domain>`. Deduplication still applies. | Every demo monitor shares one host. At 1 request/s per region, past about 20 sessions the demo would turn into `PROBE_UNAVAILABLE` votes and UNKNOWN verdicts. The cap protects third parties, and these hosts are ours. | spec 6.7, 11 |
| D62 | **Demo feed.** Every `is_demo_feed` channel sends to the one webhook in `KA_DEMO_DISCORD_WEBHOOK_URL` (notifier env; its `config_enc` holds `{"demo":true}`). The trusted env URL skips the official-host rule but not the dial-time guard. Demo messages use fixed text ("Demo target", the target host, the event, the diagnosis), never the payload's monitor name, and have no ack link. The notifier keeps that webhook under 25 messages per minute; a row over the limit is released (`attempts − 1`, `next_attempt_at` = when a token frees up), not counted as an attempt. The in-app feed reads the guest's own demo-feed outbox rows, so it works without Discord. | Spec 5.1 and D7: alerts for demo monitors go only to the panel and the public channel. Rotating the webhook is one env change. Discord limits a webhook to about 30 per minute (verify). | spec 5.1, 4.8 |
| D63 | **Acknowledging.** `UPDATE incidents SET status = 'ACKNOWLEDGED', acknowledged_at = now(), acknowledged_by = $user WHERE id = $1 AND user_id = $2 AND status = 'OPEN'`, plus an `ACKNOWLEDGED` event, in one transaction. Acknowledging an incident that is already acknowledged or resolved answers 200 with its current state and writes nothing. | DATABASE 4.5: conditional writes keep an ack racing a resolution safe. Double clicks and stale tabs are not errors. | DATABASE 4.5 |
| D64 | **Email.** Resend `POST /emails` with `Idempotency-Key` = the outbox key. An EMAIL channel alerts only once its address is verified: creating it (or changing its address) queues a `TEST` row with `payload.kind = "verify_email"` and a 24 h link; opening the link and confirming sets `verified_at`. The notifier counts emails per UTC day in Redis; past `KA_EMAIL_DAILY_CAP` (90) a row fails with `EMAIL_DAILY_CAP`. | Sign-up has no email verification, so without this anyone could point alerts at someone else's inbox from our domain, and Resend can suspend a domain over complaints. Resend drops duplicate keys within 24 h. | spec 4.8, 11 |
| D65 | **Notifier metrics.** `alert_delivery_ms{channel_type, outcome}`: the row's finish time minus `outbox.created_at`, for `delivered` and final `failed`. `outbox_pending{status}`: rows that are `PENDING`, `SENDING` or `FAILED`, counted at collection with a 2 s timeout. `service.name = notifier`. New operator alerts `OutboxBacklog` and `NotifierMissing`. | Spec 10.1 names both metrics without defining them; the 30 s delivery SLO (spec 10.3) is measured from `created_at`. | spec 10.1, 10.3 |
| D66 | **Web.** The `/app` shell adopts the Sodium shell (`.sodium`, `MotionProvider`); the tokens already map the names the M3 screens use. "Try it" with a typed URL still opens the new-monitor form; without one it opens `/app`, the populated guest dashboard. Incident data is fetched over REST with the M3 60 s safety net and refetched when a live update changes a verdict. While a break-it scenario is under 90 s old, the dashboard polls `GET /api/v2/demo` every 2 s. | Spec 5.1. The panel needs incident and alert state, which live updates don't carry; a 2 s poll for 90 s costs at most 45 requests per click. | spec 5.1, 6.10 |
| D67 | **Channels.** Members get at most 10; guests none (403 `GUEST_NOT_ALLOWED`; their demo-feed channel is listed read-only). The config is never returned: lists show a masked target (`discord.com/api/webhooks/1234…/••••`, `hooks.slack.com/services/T…/••••`, `a•••@example.com`, `https://hooks.example.com/…`). A webhook's signing secret (32 random bytes, base64url) is shown once, when the channel is created. | Spec 11: secrets encrypted at rest and never returned in full. | spec 4.8, 11 |
| D68 | **End-to-end receiver.** A dev-only Go program `tests/hooksink` stands in for Discord and Resend in the local stack. It records every request in memory, answers `GET /_requests?path=` and `DELETE /_requests`, and runs on the `targets` network, where the dev SSRF allow list already applies. | Discord and Slack only accept their official hosts, so the done-when is checked locally through the demo feed, a WEBHOOK channel and an EMAIL channel. | — |

## File map

```
proto/keepalive/v1/events.proto  + OP_FAST_LANE, follow_ups; regenerated pkg/kapb, apps/{api,web}/src/gen   (Task 1)
proto/testdata/                  alert_payload_down.json, alert_payload_recovered.json                      (Task 1)
pkg/pipeline/                    OutboxEvents, ChaosKey, FastLaneKey, MaxFollowUps, FollowUpEvery          (Task 1)
apps/api/src/lib/                links.ts, channels.ts, rediskeys.ts; secrets.ts AADs; metrics.ts name; config (Task 1)
apps/api/src/notifier/           types.ts, payload.ts (Task 1); config, store, loop, backoff, metrics, main (Task 6);
                                 http.ts, classify.ts, links.ts, senders/{discord,slack,email,webhook}.ts       (Task 7)
services/evaluator/              diagnosis.go, outbox.go; store.go, service.go, state.go, rounds.go, metrics.go (Task 2)
services/chaos-target/           main.go, internal/chaos/{mode,server,flaky,sleepy,cert}.go                   (Task 3)
pkg/checks/http_test.go          expired self-signed → TLS_EXPIRED                                            (Task 3)
services/scheduler/              fastlane.go; service.go, politeness.go, metrics.go, main.go                  (Task 4)
apps/api/src/channels/, alerts/  routes, schemas, service; monitors/routes.ts policies                         (Task 5)
apps/api/src/incidents/, ack/    routes, service, views                                                       (Task 8)
apps/api/src/demo/               routes, service, modes; auth/service.ts guest + upgrade; monitors read-only   (Task 9)
M4-DESIGN.html (untracked)       the design draft                                                             (Task 10)
apps/web/src/                    app shell, pages/{Incidents,IncidentPage,Channels,AckPage,VerifyEmail}       (Task 11)
apps/web/src/demo/               BreakIt, DemoFeed, scenarios.ts, useDemo.ts; Dashboard, Landing             (Task 12)
tests/hooksink/                  main.go, Dockerfile                                                          (Task 13)
tests/e2e/alerts.test.ts, tests/browser/break-it.spec.ts; infra/compose/docker-compose.dev.yml              (Task 13)
infra/compose/                   docker-compose.prod.yml, Caddyfile, prod.env.example                         (Task 14)
infra/observability/             alerts.yaml, alerts.test.yaml                                                (Task 14)
.github/workflows/               deploy.yml (smoke), nightly.yml (break-it)                                   (Task 14)
```

## Not in M4

| Item | Where it goes |
|---|---|
| Re-notify sweep (DATABASE 5.4), escalation steps, quiet hours, incident grouping (spec 8.4), Telegram | January (roadmap "deferred") |
| DEGRADED notices, ANOMALY, REGRESSION and CERT_EXPIRY alerts | DEGRADED: January. The others come with the M5 features that produce them |
| `REGIONS_CHANGED`, `NOTE` and `STATUS_UPDATE` timeline events | M5 (status pages) / January |
| Accuracy meter (`accuracy_measurements`, spec 8.7) | M5, item 7. `chaos_truth` is written from M4 on, so it has history to measure |
| "Simulate deploy + regression" button; anomaly dots and regression bands for "Slow down" | M5 (deploys, EWMA, CUSUM). In M4, "Slow down" shows the latency rise and a verdict that stays UP |
| Guided tour, "Under the hood" page | M6 (the recruiter path's third branch) |
| Per-session cap on new monitors' first checks (1 per 10 s) | January. The monthly budget and the guest limits (5 per hour per IP, 3 monitors) bound it |
| A read-only Redis ACL user for the chaos target | January |
| More than one notifier replica | Works by design (`SKIP LOCKED`, conditional finishing writes); one runs |

## Accounts, settings and secret names

Task 15 uses these. The roadmap's section 3 asked for them by Dec 21.

**Accounts (user, once):**
- **Resend**, with `<domain>` verified: add Resend's SPF (`send` MX and TXT) and DKIM (`resend._domainkey` TXT) records in Cloudflare, plus a DMARC TXT (`_dmarc`, `v=DMARC1; p=none;`). Create an API key with "Sending access" for that domain only. Check the current free limits (spec 12.1 says verify).
- **Discord:** a server with a channel `#demo-alerts` that everyone can read and nobody can post in; a webhook on it named "Keepalive demo"; a non-expiring invite link to the server.
- **Slack:** a workspace with an incoming webhook, for testing a Slack channel in the app (it is entered in the app, not in env).

**VM `/opt/keepalive/.env`** (new rows; add them to `infra/compose/prod.env.example`)

| Name | Value |
|---|---|
| `KA_LINK_SECRET` | `openssl rand -hex 32` |
| `KA_RESEND_API_KEY` | The Resend API key |
| `KA_DEMO_DISCORD_WEBHOOK_URL` | The `#demo-alerts` webhook URL |
| `KA_MAX_DEMO_SESSIONS` | `50` |
| `KA_FAST_LANE_MONTHLY_CAP` | `100000` |
| `KA_EMAIL_DAILY_CAP` | `90` |

Derived in `docker-compose.prod.yml` from `KA_DOMAIN`, so not in `.env`: `KA_WEB_URL=https://v2.${KA_DOMAIN}`, `KA_EMAIL_FROM=Keepalive <alerts@${KA_DOMAIN}>`, `KA_DEMO_TARGET_URL=https://target.${KA_DOMAIN}`, `KA_DEMO_EXPIRED_URL=https://expired.target.${KA_DOMAIN}:8443`, `KA_POLITENESS_EXEMPT_HOSTS=target.${KA_DOMAIN},expired.target.${KA_DOMAIN}`, `KA_CHAOS_TLS_HOSTS=expired.target.${KA_DOMAIN}`. `KA_DEMO_PUBLIC_URL` defaults to `https://www.cloudflare.com/`.

**GitHub:** no new secrets or variables.

**Cloudflare Pages** (project `keepalive-v2`): add env `VITE_DEMO_DISCORD_INVITE=<invite URL>`.

**Other places**
- **Cloudflare DNS:** `target` A record to the VM, **proxied**; `expired.target` A record to the VM, **DNS only**.
- **Cloudflare security:** Bot Fight Mode off for the zone (or a WAF skip rule for `target.<domain>`), so the probes' requests aren't challenged.
- **Oracle VCN security list:** ingress TCP 8443.
- The Origin CA certificate from M3 covers `target.<domain>` (`*.<domain>`). `expired.target.<domain>` needs no certificate: the chaos target makes its own expired one.

---

### Task 1: Contracts and shared pieces

**Depends on:** none.

**Files:**
- Modify:
  - `proto/keepalive/v1/events.proto`; regenerate `pkg/kapb`, `apps/api/src/gen`, `apps/web/src/gen` with `npm run proto`
  - `pkg/pipeline/pipeline.go`, `pkg/pipeline/pipeline_test.go`
  - `apps/api/src/lib/secrets.ts`, `apps/api/src/lib/metrics.ts`, `apps/api/src/config.ts`
  - `apps/api/tests/unit/config.test.ts`, `apps/api/tests/integration/helpers.ts` (`testConfig` gains `KA_LINK_SECRET`, `KA_WEB_URL`)
- Create:
  - `proto/testdata/alert_payload_down.json`, `proto/testdata/alert_payload_recovered.json`
  - `apps/api/src/lib/{links.ts,channels.ts,rediskeys.ts}`, `apps/api/src/alerts/nudge.ts`
  - `apps/api/src/notifier/{types.ts,payload.ts}`
  - `apps/api/tests/unit/lib/{links,channels,rediskeys}.test.ts`, `apps/api/tests/unit/notifier/payload.test.ts`

**Interfaces:**

```proto
// events.proto, MonitorEvent
enum Op { … OP_DELETED = 4; OP_FAST_LANE = 5; } // break-it: send a round now, then follow_ups more (D59)
uint32 follow_ups = 4; // OP_FAST_LANE only; the scheduler caps it at 6
```

```go
// pkg/pipeline
const OutboxEvents = "ka:events:outbox"
const MaxFollowUps = 6
const FollowUpEvery = 10 * time.Second
func ChaosKey(sessionID string) string // "ka:chaos:" + id
func FastLaneKey(t time.Time) string   // "ka:fastlane:" + t.UTC().Format("200601")
```

```ts
// lib/links.ts (D54)
export type LinkPurpose = "ack" | "verify-email";
export function signLink(secret: string, purpose: LinkPurpose, subject: string, ttlS: number, now?: Date): string;
export type LinkCheck = { ok: true; subject: string } | { ok: false; reason: "invalid" | "expired" };
export function verifyLink(secret: string, purpose: LinkPurpose, token: string, now?: Date): LinkCheck; // timingSafeEqual

// lib/channels.ts (D53, D67)
export const CHANNEL_TYPES = ["DISCORD", "SLACK", "EMAIL", "WEBHOOK"] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];
export const channelConfigSchemas: {
  DISCORD: z.ZodType<{ url: string }>; SLACK: z.ZodType<{ url: string }>;
  EMAIL: z.ZodType<{ to: string }>;   WEBHOOK: z.ZodType<{ url: string }>;
};
export function isOfficialDiscordUrl(url: string): boolean; // https, host discord.com|discordapp.com, /api/webhooks/<digits>/<[\w-]+>, no query
export function isOfficialSlackUrl(url: string): boolean;   // https, host hooks.slack.com, /services/<T…>/<B…>/<[A-Za-z0-9]+>
export function maskTarget(type: ChannelType, config: { url?: string; to?: string }): string;

// lib/secrets.ts gains
export const AAD_CHANNEL_CONFIG = "ka:notification_channels.config_enc";
export const AAD_CHANNEL_SECRET = "ka:notification_channels.signing_secret_enc";

// lib/rediskeys.ts: the TypeScript side of the Redis table in Global Constraints
export const OUTBOX_EVENTS = "ka:events:outbox";
export const chaosKey: (sid: string) => string;
export const fastLaneKey: (d: Date) => string;                       // UTC YYYYMM
export const chaosGapKey: (sid: string) => string;                   // ka:rl:chaos:<sid>:gap
export const chaosHourKey: (sid: string, d: Date) => string;         // ka:rl:chaos:<sid>:h:<floor(unix/3600)>
export const emailDayKey: (d: Date) => string;                       // ka:email:<YYYYMMDD>

// alerts/nudge.ts
export async function publishOutboxNudge(redis: Redis, log: Logger): Promise<void>; // OutboxEvent JSON with currentTraceparent() ?? newTraceparent(); errors only logged and counted

// lib/metrics.ts: setupMetrics(env, serviceName = "api")

// config.ts: Config gains
linkSecret: string;          // KA_LINK_SECRET, required, ≥ 32 chars
webUrl: string;              // KA_WEB_URL, required, http(s), trailing slash dropped
demo: { targetUrl: string | null; expiredUrl: string | null; publicUrl: string; maxSessions: number };
                             // KA_DEMO_TARGET_URL, KA_DEMO_EXPIRED_URL, KA_DEMO_PUBLIC_URL (default https://www.cloudflare.com/),
                             // KA_MAX_DEMO_SESSIONS (50). No targetUrl = no demo sessions.
fastLaneMonthlyCap: number;  // KA_FAST_LANE_MONTHLY_CAP (100000)

// notifier/payload.ts (D50)
export const alertPayloadSchema: z.ZodType<AlertPayload>;
export type AlertPayload = {
  v: 1; event: "DOWN" | "RECOVERED"; incidentId: string;
  monitor: { id: string; name: string; host: string };
  errorClass: string | null; failingRegions: string[]; expectedRegions: string[]; summary: string;
  firstFailureAt: string; openedAt: string; resolvedAt: string | null;
};
export const testPayloadSchema: z.ZodType<TestPayload>;
export type TestPayload = { v: 1; event: "TEST"; kind: "test" | "verify_email"; channelName: string; link?: string };

// notifier/types.ts
export type OutboxRow = { id: string; idempotencyKey: string; userId: string; channelId: string; incidentId: string | null;
  eventType: "DOWN" | "RECOVERED" | "TEST"; payload: unknown; traceparent: string | null; status: string;
  attempts: number; claimedBy: string; createdAt: Date };
export type ChannelRow = { id: string; userId: string; type: ChannelType; name: string; enabled: boolean;
  isDemoFeed: boolean; verifiedAt: Date | null; configEnc: Buffer; encKeyId: number; signingSecretEnc: Buffer | null };
export type ResolvedChannel = Omit<ChannelRow, "configEnc" | "signingSecretEnc"> &
  { config: { url?: string; to?: string; demo?: true }; signingSecret?: Buffer };
export type Outcome =
  | { kind: "delivered"; httpStatus?: number; latencyMs: number }
  | { kind: "retry"; httpStatus?: number; latencyMs?: number; error: string; retryAfterMs?: number }
  | { kind: "failed"; httpStatus?: number; latencyMs?: number; error: string }
  | { kind: "skipped"; reason: string }
  | { kind: "deferred"; delayMs: number }; // not an attempt (D62)
export interface Sender { send(row: OutboxRow, channel: ResolvedChannel, signal: AbortSignal): Promise<Outcome> }
export type SenderRegistry = Record<ChannelType, Sender>;
```

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `TestChaosAndFastLaneKeys` (Go) | `ChaosKey("abc")` is `ka:chaos:abc`. `FastLaneKey` of 2026-12-31T23:59Z in UTC+2 is `ka:fastlane:202612` |
| `MonitorEvent round-trips OP_FAST_LANE` (TS contracts test) | `toJsonString` gives `"op":"OP_FAST_LANE","followUps":3`; parsing it back with `ignoreUnknownFields` gives the same message |
| `signLink and verifyLink` | A token verifies for its purpose and gives its subject. The other purpose → `invalid`. One changed character → `invalid`. Past `e` → `expired`. Another secret → `invalid`. No `=` padding, URL-safe characters only |
| `official hosts` | `https://discord.com/api/webhooks/123/abc-_` and `https://discordapp.com/…` pass. `http://discord.com/…`, `https://discord.com.evil.org/…`, `https://evil.org/api/webhooks/1/a`, `…/api/webhooks/1/a?x=1` and `https://discord.com/api/webhooks/x/a` fail. Slack likewise with `https://hooks.slack.com/services/T0001/B0001/XXXX` |
| `channel config schemas` | `EMAIL {to:"a@b.co"}` passes, `{to:"nope"}` fails. URLs over 2048 characters fail. Unknown keys fail (`strict`) |
| `maskTarget` | The four masks in D67; nothing after the webhook id or the Slack team id is visible |
| `rediskeys` | Each key equals the Go form for the same inputs (`ka:chaos:<id>`, `ka:fastlane:202612`, `ka:rl:chaos:<id>:h:<n>`, `ka:email:20261231`) |
| `payload fixtures parse` | Both `proto/testdata/alert_payload_*.json` parse with `alertPayloadSchema`. A copy with `v: 2` or without `summary` fails |
| `config reads the M4 variables` | Without `KA_LINK_SECRET` or `KA_WEB_URL` → one error naming both. A 31-character secret is refused. Defaults: `publicUrl` `https://www.cloudflare.com/`, `maxSessions` 50, `fastLaneMonthlyCap` 100000, `targetUrl` null |
| `publishOutboxNudge` (integration) | A subscriber on `ka:events:outbox` gets one `OutboxEvent` with a valid traceparent. With Redis on a closed port it resolves and counts `redis_publish_errors_total{channel="ka:events:outbox"}` |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run proto && npm run test:go -- -run 'ChaosAndFastLane' ./pkg/pipeline/ && npm run test:unit -w @keepalive/api`. Expected: FAIL on the new tests.

- [ ] **Step 3: Implement** the modules above. The fixtures carry the values the Go test in Task 2 builds: incident `3f6c…`, monitor "Shop API" on `api.shop.example`, `HTTP_5XX` in `fra, iad, sin` of `fra, iad, sin`, fixed timestamps.

- [ ] **Step 4: Run the tests and see them pass.** Same commands, plus `npm run test:integration -w @keepalive/api` and `git diff --exit-code -- pkg/kapb apps/api/src/gen apps/web/src/gen` after `npm run proto`. Expected: PASS, no diff.

- [ ] **Step 5: Update the docs.** Spec 7.3: the new keys and channel (Global Constraints table). Spec 16.2: `OP_FAST_LANE`, and the payload fixtures (D50).

- [ ] **Step 6: Commit**

```bash
git add proto pkg/kapb pkg/pipeline apps/api apps/web/src/gen docs/PRODUCT_SPEC.md
git commit -m "feat(contracts): OP_FAST_LANE, alert payload fixtures, signed links, channel rules and M4 config"
```

---

### Task 2: Evaluator: outbox rows in the incident transaction, diagnosis, nudge

**Depends on:** Task 1.

**Files:**
- Create: `services/evaluator/internal/evaluator/{diagnosis.go,diagnosis_test.go,outbox.go,outbox_test.go}`.
- Modify, with their tests: `store.go` (`Commit`, `writeIncidents`, `monitorColumns`), `service.go` (`afterCommit`, `finish`), `state.go` (`MonitorConfig`), `rounds.go` (`Round.Traceparent`), `metrics.go` (`PublishFailed(channel)`).

**Interfaces:**
- Consumes: `Applied`, `Effect`, `IncidentOpen`, `Store.Commit`, `pipeline.OutboxEvents`, `kapb.OutboxEvent`, `dbtest.PoolAs`, the Task 1 fixtures.
- Produces:

```go
// diagnosis.go (D51)
func Diagnose(errorClass string, failing, expected []string) string
// Prefix: "Down in all <M> regions with <CLASS>." when every expected region failed, else
// "Failing from <N> of <M> regions (<fra, iad>) with <CLASS>." Then one sentence per family:
//   DNS_*            "DNS lookups fail, so clients can't find the server."
//   TCP_REFUSED      "The server refuses connections: nothing is listening on that port."
//   TCP_TIMEOUT      "DNS works, but connections time out before the server answers."
//   TCP_RESET        "The connection is reset by the server or a device on the way."
//   TLS_HANDSHAKE    "DNS and TCP connect work, so the server is reachable, but the TLS handshake fails."
//   TLS_EXPIRED      "The TLS certificate has expired, so browsers refuse the site."
//   TLS_UNTRUSTED    "The TLS certificate isn't trusted by browsers."
//   TLS_HOSTNAME     "The TLS certificate doesn't match the host name."
//   HTTP_5XX         "The server answers, but with 5xx errors: the application is failing."
//   HTTP_4XX, HTTP_UNEXPECTED_STATUS  "The server answers with a status the monitor doesn't expect."
//   TIMEOUT_TTFB     "The server accepts the connection but doesn't answer in time."
//   TIMEOUT_BODY     "The server starts answering but the body doesn't finish in time."
//   LATENCY_EXCEEDED "It answers correctly, but slower than the monitor's limit."
//   KEYWORD_MISSING  "The page loads, but the expected text is missing."
//   KEYWORD_PRESENT  "The page loads, but it contains text it shouldn't."
//   anything else    no second sentence. An empty class gives "… regions." with no "with".
func RecoveredSummary(openedAt, resolvedAt time.Time, errorClass string) string // "Recovered after 3 min 10 s. It was failing with HTTP_5XX."

// outbox.go (D49, D50)
type PayloadMonitor struct{ ID, Name, Host string }
type AlertPayload struct {
	V               int            `json:"v"`
	Event           string         `json:"event"`
	IncidentID      string         `json:"incidentId"`
	Monitor         PayloadMonitor `json:"monitor"`
	ErrorClass      *string        `json:"errorClass"`
	FailingRegions  []string       `json:"failingRegions"`
	ExpectedRegions []string       `json:"expectedRegions"`
	Summary         string         `json:"summary"`
	FirstFailureAt  time.Time      `json:"firstFailureAt"`
	OpenedAt        time.Time      `json:"openedAt"`
	ResolvedAt      *time.Time     `json:"resolvedAt"`
}
func hostOf(target string) string
// queueAlerts inserts one outbox row per qualifying channel and one ALERT_QUEUED event per row; returns the rows written.
func queueAlerts(ctx context.Context, tx pgx.Tx, monitorID, userID, incidentID, event string, p AlertPayload, traceparent string) (int, error)

// store.go
type Committed struct {
	Fresh  []StoredResult
	Alerts int // outbox rows written by this commit
}
func (s *Store) Commit(ctx context.Context, b *Batch) (Committed, error)
// MonitorConfig gains Name, Target string (monitorColumns adds name, COALESCE(target, ''): HEARTBEAT has no target).
// rounds.go: Round gains Traceparent string: the newest settling entry's; restored rounds get pipeline.NewTraceparent() when they close.
// metrics.go: PublishFailed(channel string) // "ka:live" | "ka:events:outbox"
```

- The SQL of `queueAlerts`:

```sql
WITH q AS (
  INSERT INTO outbox (idempotency_key, user_id, channel_id, incident_id, event_type, payload, traceparent)
  SELECT 'inc:' || $3::text || ':' || $4 || ':0:' || c.id, $2::uuid, c.id, $3::uuid, $4::notify_event, $5::jsonb, $6
  FROM notification_policies p
  JOIN notification_channels c ON c.id = p.channel_id AND c.enabled
                              AND (c.type <> 'EMAIL' OR c.verified_at IS NOT NULL)
  WHERE p.monitor_id = $1::uuid AND $4::notify_event = ANY (p.events)
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id, channel_id
)
INSERT INTO incident_events (incident_id, kind, data)
SELECT $3::uuid, 'ALERT_QUEUED', jsonb_build_object('outbox_id', q.id, 'channel_id', q.channel_id, 'event', $4)
FROM q
```

  (`next_attempt_at` keeps its default: escalation delays come in January.)
- `writeIncidents`: the open path uses `Diagnose` for `summary` and calls `queueAlerts(..., "DOWN", ...)` only when the `INSERT … RETURNING id` returned a row. The resolve CTE returns `id, opened_at, first_failure_at, error_class, failing_regions` and calls `queueAlerts(..., "RECOVERED", ...)` for each row it resolved.
- After the commit, when `Alerts > 0`, `finish` publishes one `OutboxEvent{traceparent}` on `pipeline.OutboxEvents` after the live updates. A failure only logs and counts.

- [ ] **Step 1: Write the failing tests** (DB tests as `ka_evaluator_svc` through `dbtest.PoolAs`; fixtures from `dbtest`)

| Test | Asserts |
|---|---|
| `TestDiagnose` (table) | One row per family above. `("TLS_HANDSHAKE", [fra iad], [fra iad sin])` → `Failing from 2 of 3 regions (fra, iad) with TLS_HANDSHAKE. DNS and TCP connect work, so the server is reachable, but the TLS handshake fails.` `("HTTP_5XX", all 3, all 3)` → starts `Down in all 3 regions with HTTP_5XX.` An unknown class has one sentence. Every output ≤ 2000 bytes |
| `TestRecoveredSummary` | 190 s apart → `Recovered after 3 min 10 s. It was failing with HTTP_5XX.` Under a minute → `… after 45 s …` |
| `TestPayloadMatchesSharedFixture` | Marshalling the fixture's values gives JSON equal to `proto/testdata/alert_payload_down.json` (and `…_recovered.json`), compared as decoded maps |
| `TestHostOf` | `https://API.shop.example:8443/x?token=s` → `api.shop.example`. No path, query or port ever appears |
| `TestOpenIncidentQueuesOneRowPerSubscribedChannel` | A monitor with policies to: ch1 (DOWN, RECOVERED), ch2 (RECOVERED), ch3 (DOWN, disabled), ch4 (EMAIL, DOWN, not verified), ch5 (EMAIL, DOWN, verified). A commit that opens the incident → outbox rows exactly for ch1 and ch5, keys `inc:<id>:DOWN:0:<ch>`, `event_type` DOWN, `status` PENDING, `payload` passing the fixture's shape with `summary` = `Diagnose(...)`, a valid `traceparent`. `incident_events`: `OPENED`, then two `ALERT_QUEUED` naming those rows. `Committed.Alerts` is 2 |
| `TestResolveQueuesRecovered` | Resolving it → RECOVERED rows for ch1 and ch2, `resolvedAt` set, summary from `RecoveredSummary`. `RESOLVED` event written |
| `TestReplayedBatchQueuesNothingNew` | The same batch committed twice → the outbox count is unchanged, and the second `Committed.Alerts` is 0 |
| `TestOverlappingLeadersQueueOneAlert` | Two `Store`s on separate pools commit, concurrently, two batches whose rounds each cross the threshold for the same monitor → one incident, one DOWN row per channel |
| `TestDegradedNeverQueues` | Six DEGRADED rounds → no incident and no outbox row |
| `TestFlappingQueuesOnePairPerIncident` | Thresholds 2/2. Verdicts D, U, D, U, D, U → no incident. D, D, U, U, D, D → two incidents; ch1 has DOWN, RECOVERED, DOWN with three distinct keys |
| `TestOutboxNudgeAfterCommit` (Redis) | A subscriber on `ka:events:outbox` gets exactly one message, with a valid traceparent, after a batch that queued rows, and none after a batch that didn't |
| `TestNudgeFailureIsCounted` | `PUBLISH` to a closed port → `redis_publish_errors_total{channel="ka:events:outbox"}` is 1, and the batch is still acknowledged |
| `TestRestoredRoundGetsATraceparent` | A round rebuilt by `LoadOpenRounds` that then opens an incident → its outbox row has a valid traceparent |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:go -- -run 'Diagnose|RecoveredSummary|PayloadMatches|HostOf|OpenIncidentQueues|ResolveQueues|Replayed|Overlapping|DegradedNever|Flapping|OutboxNudge|NudgeFailure|RestoredRoundGets' ./services/evaluator/...`. Expected: FAIL.

- [ ] **Step 3: Implement** the code above. Update both call sites of `Commit` in `service.go`.

- [ ] **Step 4: Run the tests and see them pass.** Run `npm run test:go -- -race ./services/evaluator/... ./pkg/...`. Expected: PASS.

- [ ] **Step 5: Update the docs.**
  - DATABASE 5.2: the outbox statement as built (D49), including the EMAIL-verified condition and `ALERT_QUEUED`.
  - Spec 4.3: the diagnosis sentences (D51). Spec 6.6 step 7 and 9, spec 8.6: payload v1 (D50).

- [ ] **Step 6: Commit**

```bash
git add services/evaluator docs
git commit -m "feat(evaluator): queue outbox alerts in the incident transaction with a plain-English diagnosis"
```

---

### Task 3: Chaos target service

**Depends on:** Task 1.

**Files:**
- Create:
  - `services/chaos-target/main.go`, `services/chaos-target/main_test.go`
  - `services/chaos-target/internal/chaos/{mode.go,server.go,flaky.go,sleepy.go,cert.go}` with `_test.go` files
- Modify:
  - `infra/docker/go.Dockerfile`: build `./services/chaos-target` too.
  - `pkg/checks/http_test.go`: one new case.

**Interfaces:**

```go
package chaos

type Kind string
const (Healthy Kind = "healthy"; DownAll = "down_all"; DownRegion = "down_region"; Slow = "slow";
	Flaky = "flaky"; Sleepy = "sleepy"; TLSExpired = "tls_expired")
type Mode struct {
	Kind    Kind
	Region  string // down_region
	DelayMs int    // slow, 1–10000
	Pct     int    // flaky, 0–100
}
func ParseMode(s string) (Mode, error) // the chaos_truth CHECK grammar, with the bounds above; "" → Healthy
func (m Mode) String() string

type ModeSource interface{ Mode(ctx context.Context, sessionID string) (Mode, error) }
func RedisModes(rdb redis.UniversalClient, timeout time.Duration) ModeSource // GET pipeline.ChaosKey(id) per request, 200 ms; no cache

type Config struct {
	Modes     ModeSource
	Now       func() time.Time                               // default time.Now
	Sleep     func(ctx context.Context, d time.Duration) error // default: timer or ctx
	Rand      func() float64                                 // default math/rand/v2
	IdleAfter time.Duration                                  // 60 s
	ColdMin   time.Duration                                  // 2 s
	ColdMax   time.Duration                                  // 4 s
	Log       *slog.Logger
}
func NewHandler(cfg Config) http.Handler
// GET|HEAD|POST /t/{uuid}, /sleepy/{uuid}, GET /healthz; other paths 404; a non-UUID id 404.
// 200 body "ok <mode>\n"; 503 body "simulated outage\n"; text/plain; Cache-Control: no-store; X-Robots-Tag: noindex.
// A ModeSource error → healthy plus one warn line per 10 s at most.

var Regions = []string{"fra", "iad", "sin"}
func FlakyFails(sessionID, region string, pct int, now time.Time) bool
// slot = now.UnixMilli()/10000; h = fnv64a(sessionID + ":" + slot);
// true iff h%100 < pct and Regions[(h/100)%3] == region   (D56)

type idleTracker struct{ /* LRU of last-seen times, at most 10,000 ids */ }

func ExpiredCertificate(hosts []string) (tls.Certificate, error) // ECDSA P-256, self-signed, NotBefore 2020-01-01, NotAfter 2020-01-02, SANs = hosts
```

- `main.go`:
  - Env: `REDIS_URL` (required), `KA_CHAOS_ADDR` (`:8080`), `KA_CHAOS_TLS_ADDR` (`:8443`), `KA_CHAOS_TLS_HOSTS` (comma-separated, required).
  - Serves the handler on both listeners; the TLS one uses `ExpiredCertificate`.
  - `chaos-target --healthcheck` GETs `http://127.0.0.1:8080/healthz` and exits 0 or 1, for the compose healthcheck in the distroless image.
  - JSON logs through `svc.Logger("chaos-target")`; graceful shutdown on SIGTERM.

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `TestParseMode` | Every mode of the `chaos_truth` CHECK parses and prints back the same. `down_region:xx`, `down_region:FRA`, `slow:0`, `slow:10001`, `flaky:101`, `sleepy:1` and `nope` fail |
| `TestHealthyByDefault` | A session with no mode → 200 `ok healthy` |
| `TestDownAll` | 503 with every `X-Keepalive-Region` value and with none |
| `TestDownRegion` | `down_region:sin` → 503 only for `sin`; 200 for `fra`, `iad` and no header |
| `TestSlowWaits` | `slow:1500` → the fake `Sleep` got 1.5 s, then 200. A cancelled request returns without the full wait |
| `TestFlakyFailsOneRegionPerSlot` | Over 20,000 slots at 30 %, the share of slots with a failure is 0.30 ± 0.02. No slot ever fails two regions. Same session and slot → same answer. `pct` 0 never fails |
| `TestSleepyColdStartAfterIdle` | The first request to `/sleepy/<id>` waits within [2 s, 4 s]. Another within 60 s doesn't wait. After 61 s idle it waits again. Ids are independent. After 10,001 ids the oldest is forgotten |
| `TestModeFromRedis` (Redis) | `SET ka:chaos:<id> down_all` → the next request gets 503 at once (no cache). `DEL` → 200. Redis on a closed port → 200 and one warn line |
| `TestEveryResponseIsUncacheable` | `Cache-Control: no-store` and `X-Robots-Tag: noindex` on 200, 503 and 404 |
| `TestRejectsBadPaths` | `/t/not-a-uuid`, `/`, `/t/` → 404 |
| `TestExpiredCertificate` | `NotAfter` is 2020-01-02, SANs equal the hosts, and the key pair loads with `tls.X509KeyPair` |
| `TestExpiredSelfSignedIsTLSExpired` (`pkg/checks/http_test.go`) | A TLS server with `chaos.ExpiredCertificate([]string{"app.test"})`, checked with `checks.HTTP` (system roots, loopback allowed by the guard) → `error_class` `TLS_EXPIRED`, not `TLS_UNTRUSTED` (D56) |
| `TestHealthcheckFlag` (`main_test.go`) | With a handler on a test port, `--healthcheck` exits 0; with nothing listening, 1 |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:go -- -run 'ParseMode|HealthyByDefault|DownAll|DownRegion|SlowWaits|Flaky|Sleepy|ModeFromRedis|Uncacheable|BadPaths|ExpiredCert|ExpiredSelfSigned|HealthcheckFlag' ./services/chaos-target/... ./pkg/checks/...`. Expected: FAIL.

- [ ] **Step 3: Implement** the package, `main.go` and the Dockerfile change.

- [ ] **Step 4: Run the tests and see them pass.** Run `npm run test:go -- -race ./services/chaos-target/... ./pkg/checks/... && docker build -f infra/docker/go.Dockerfile -t keepalive-go:test . && docker run --rm --entrypoint /usr/local/bin/chaos-target keepalive-go:test --healthcheck; test $? -eq 1`. Expected: PASS, and the binary is in the image (the healthcheck fails only because nothing listens).

- [ ] **Step 5: Update the docs.** Spec 6.9: routes, modes, the flaky rule and why (D56), hostnames (D57). Spec 5.2: the Flaky row now says "one region at a time".

- [ ] **Step 6: Commit**

```bash
git add services/chaos-target pkg/checks infra/docker/go.Dockerfile docs/PRODUCT_SPEC.md
git commit -m "feat(chaos-target): per-session demo target with outage, slow, flaky, sleepy and expired-TLS modes"
```

---

### Task 4: Scheduler: break-it fast lane, monthly budget, politeness exemption

**Depends on:** Task 1.

**Files:**
- Create: `services/scheduler/internal/scheduler/{fastlane.go,fastlane_test.go}`.
- Modify, with their tests: `service.go` (`onEvent`, `dispatchDue`, `Config`), `politeness.go` (`NewHostLimiter`), `metrics.go`, `services/scheduler/main.go`; `infra/compose/docker-compose.dev.yml` (scheduler env, Task 13 adds the rest).

**Interfaces:**
- Consumes: `kapb.MonitorEvent_OP_FAST_LANE`, `GetFollowUps()`, `pipeline.FastLaneKey`, `MaxFollowUps`, `FollowUpEvery`, `FastLaneDeadline`, `TickDeadline`, `Store.LoadMonitor`.
- Produces:

```go
// Config gains
FastLaneCap   int64         // KA_FAST_LANE_MONTHLY_CAP; 0 = 100000
ExemptHosts   []string      // KA_POLITENESS_EXEMPT_HOSTS (D61), lowercased, no port
FollowUpEvery time.Duration // 0 = pipeline.FollowUpEvery (tests shorten it)

// politeness.go
func NewHostLimiter(perSecond float64, burst int, exempt ...string) *HostLimiter // Allow is always true for an exempt host

// fastlane.go (D59, D60)
type FastLaneBudget struct {
	RDB redis.UniversalClient
	Cap int64
	Now func() time.Time
	Log *slog.Logger
}
// Take adds invocations to this month's counter (EXPIRE 40 days when the key is new) and reports
// whether the total is within Cap. Redis errors return true and log once per minute.
func (b *FastLaneBudget) Take(ctx context.Context, invocations int) bool

type followUps struct{ /* per monitor: remaining count and the next due time; read by the loop's timer */ }
func (r *leaderRun) onFastLane(m Monitor, ev *kapb.MonitorEvent, now time.Time)
// sends a round now (or queues it for the next tick when Take is false), then sets
// min(follow_ups, MaxFollowUps) follow-ups every FollowUpEvery, replacing any pending ones.
// Each round's ScheduledAt is its dispatch time in ms; its deadline FastLaneDeadline.

// metrics.go gains
func (m *Metrics) FastLane(kind, lane string) // fast_lane_rounds_total{kind="created"|"break_it", lane="fast"|"tick"}
```

- `onEvent`: `OP_FAST_LANE` reloads the monitor like any event. Unknown, paused or deleted → nothing. Otherwise `upsertChanged`, then `onFastLane`. The existing `OP_CREATED` fast lane also calls `Take`.
- Rounds that lost the budget, and follow-ups due while over budget, wait in a `deferred []Round` that the next `dispatchDue` sends with `TickDeadline`.
- The follow-up timer is a field of the leader loop's `select`; `Lead` returning drops every pending follow-up.
- `main.go` reads `KA_FAST_LANE_MONTHLY_CAP` and `KA_POLITENESS_EXEMPT_HOSTS`.

- [ ] **Step 1: Write the failing tests** (fake clock and a capturing dispatcher, as the M2/M3 service tests)

| Test | Asserts |
|---|---|
| `TestFastLaneSendsNowAndFollowUps` | `OP_FAST_LANE` with `follow_ups` 3 for a known monitor at t0 → rounds dispatched at t0, t0+10 s, t0+20 s and t0+30 s, each with `ScheduledAt` = its dispatch time and `FastLaneDeadline`; then none |
| `TestFollowUpsCappedAtSix` | `follow_ups` 10 → 7 rounds in all |
| `TestNewClickReplacesFollowUps` | A second event at t0+15 s with `follow_ups` 1 → rounds at t0, t0+10 s, t0+15 s and t0+25 s only |
| `TestFastLaneReloadsTheMonitorFirst` | The stored target changes before the event (the TLS swap, D57) → the round's spec carries the new target |
| `TestFastLaneIgnoresUnknownAndPaused` | Unknown id or a paused monitor → nothing dispatched |
| `TestBudgetFallsBackToTheTick` | Cap 6 and a 3-region monitor: two fast rounds go out at once; the third waits for the next tick and goes out with `TickDeadline`. `fast_lane_rounds_total{kind="break_it",lane="tick"}` is 1 |
| `TestCreatedFastLaneUsesTheBudget` | With the cap spent, `OP_CREATED`'s first round goes out with the next tick |
| `TestBudgetKeyIsMonthly` (Redis) | `Take(3)` twice → `ka:fastlane:<this month>` is 6, with a TTL between 39 and 41 days |
| `TestBudgetFailsOpen` | Redis on a closed port → `Take` is true |
| `TestExemptHostsSkipTheHostCap` | Burst 2 and 5 distinct specs on an exempt host → 5 checks sent; on another host 2 are sent and 3 are `PROBE_UNAVAILABLE` (D31 unchanged) |
| `TestFollowUpsStopWhenLeadershipEnds` | Cancelling `Lead` after the first round → no more dispatches |
| `TestMainReadsTheNewVariables` | `KA_FAST_LANE_MONTHLY_CAP=abc` is refused; `KA_POLITENESS_EXEMPT_HOSTS=" Target.Example.org ,x"` gives `[target.example.org x]` |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:go -- -run 'FastLane|FollowUps|NewClick|Budget|ExemptHosts|MainReadsTheNew' ./services/scheduler/...`. Expected: FAIL.

- [ ] **Step 3: Implement** the code above.

- [ ] **Step 4: Run the tests and see them pass.** Run `npm run test:go -- -race ./services/scheduler/...`, then `npm run dev:stack && npm run test:e2e`. Expected: PASS; the M2 failover test still shows no gaps.

- [ ] **Step 5: Update the docs.** Spec 6.5.1: follow-ups (D59), the budget (D60). Spec 6.7 and 11: the exemption (D61). Spec 10.1: `fast_lane_rounds_total`.

- [ ] **Step 6: Commit**

```bash
git add services/scheduler infra/compose/docker-compose.dev.yml docs/PRODUCT_SPEC.md
git commit -m "feat(scheduler): break-it fast lane with follow-ups, monthly invocation budget, exempt demo hosts"
```

---

### Task 5: API: channels, policies, test send, retry, email verification

**Depends on:** Task 1.

**Files:**
- Create:
  - `apps/api/src/channels/{routes.ts,schemas.ts,service.ts,views.ts}`
  - `apps/api/src/alerts/{routes.ts,service.ts}`
  - `apps/api/tests/unit/channels/schemas.test.ts`, `apps/api/tests/integration/{channels,policies,alerts}.test.ts`
- Modify: `apps/api/src/app.ts` (mount), `apps/api/src/monitors/routes.ts` (policies).

**Interfaces:**
- Consumes: `channelConfigSchemas`, `isOfficialDiscordUrl`, `isOfficialSlackUrl`, `maskTarget`, `encrypt`/`decrypt` with the Task 1 AADs, `assertPublicMonitorUrl`, `signLink`, `publishOutboxNudge`, `requireUser`, the `limiter` helper in `app.ts`.
- Produces:

```ts
// channels/schemas.ts
export const createChannelSchema: z.ZodDiscriminatedUnion<…>; // { type, name (1–100), config } per type
export const updateChannelSchema: z.ZodType<{ name?: string; enabled?: boolean; config?: { url?: string; to?: string } }>;
export const putPoliciesSchema: z.ZodType<{ policies: { channelId: string; events: ("DOWN" | "RECOVERED")[] }[] }>; // ≤ 10, events ≥ 1, unique channelIds

// channels/views.ts
export type ChannelView = { id: string; type: ChannelType; name: string; enabled: boolean; verified: boolean;
  isDemoFeed: boolean; target: string; createdAt: string };
export type DeliveryView = { id: string; outboxId: string | null; attempt: number; delivered: boolean;
  httpStatus: number | null; latencyMs: number | null; error: string | null; at: string };

// channels/service.ts
export const CHANNEL_LIMIT = 10;
export async function listChannels(deps: Deps, userId: string): Promise<ChannelView[]>;
export async function createChannel(deps: Deps, user: User, input: CreateChannel): Promise<{ channel: ChannelView; signingSecret?: string }>;
export async function updateChannel(deps: Deps, user: User, id: string, patch: UpdateChannel): Promise<ChannelView>;
export async function deleteChannel(deps: Deps, user: User, id: string): Promise<void>;
export async function sendTest(deps: Deps, user: User, id: string): Promise<{ alertId: string }>;
export async function listDeliveries(deps: Deps, userId: string, id: string, limit: number): Promise<DeliveryView[]>;
export async function verifyEmail(deps: Deps, token: string): Promise<ChannelView>;
export async function getPolicies(deps: Deps, userId: string, monitorId: string): Promise<{ channelId: string; events: string[] }[]>;
export async function putPolicies(deps: Deps, user: User, monitorId: string, input: PutPolicies): Promise<{ channelId: string; events: string[] }[]>;

// alerts/service.ts
export type AlertView = { id: string; channelId: string; event: "DOWN" | "RECOVERED" | "TEST"; status: "PENDING" | "SENDING" | "DELIVERED" | "FAILED";
  attempts: number; lastError: string | null; createdAt: string; deliveredAt: string | null };
export async function getAlert(deps: Deps, userId: string, id: string): Promise<AlertView>;
export async function retryAlert(deps: Deps, userId: string, id: string): Promise<AlertView>; // FAILED → PENDING, attempts 0, next_attempt_at now(), last_error NULL; else 409 NOT_FAILED
```

- Routes (all under `requireUser` except `verify`):

| Route | Notes |
|---|---|
| `GET /api/v2/channels` | Own channels, demo feed included (read-only) |
| `POST /api/v2/channels` | 201 `{channel, signingSecret?}`. Guests 403 `GUEST_NOT_ALLOWED`. At 10 → 409 `CHANNEL_LIMIT`. Discord/Slack off their hosts → 400 `UNOFFICIAL_HOST`. WEBHOOK: `https:` only, then `assertPublicMonitorUrl` → 400 `UNSAFE_TARGET`. EMAIL: `verified_at` NULL and a verification `TEST` row (D64) |
| `PATCH /api/v2/channels/:id` | Same checks for a new config. A new EMAIL address clears `verified_at` and queues a new verification. The demo feed → 403 `DEMO_CHANNEL_READONLY` |
| `DELETE /api/v2/channels/:id` | 204; policies and outbox rows cascade |
| `POST /api/v2/channels/:id/test` | 202 `{alertId}`: an outbox row `test:<uuid>`, event `TEST`, `payload` `{v:1,event:"TEST",kind:"test",channelName}`, then the nudge. Limiter `test` 5 per 10 min per user (`ka:rl:test:`). Unverified EMAIL → 409 `EMAIL_NOT_VERIFIED` |
| `GET /api/v2/channels/:id/deliveries?limit=50` | Newest first, from `alert_deliveries` |
| `POST /api/v2/channels/verify` `{token}` | No session needed; `verify-email` token; sets `verified_at`. 400 `LINK_INVALID`, 410 `LINK_EXPIRED` |
| `GET /api/v2/monitors/:id/policies` | Own monitor |
| `PUT /api/v2/monitors/:id/policies` | Replaces the set in one transaction. Guests 403. A demo monitor 403 `DEMO_MONITOR_READONLY`. A channel that isn't the user's, or is the demo feed → 400 `VALIDATION_FAILED` on `policies[i].channelId` |
| `GET /api/v2/alerts/:id` | Own row (`outbox.user_id`) |
| `POST /api/v2/alerts/:id/retry` | Then the nudge |

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `create a channel of each type` | DISCORD, SLACK, WEBHOOK and EMAIL → 201. The row's `config_enc` decrypts with `AAD_CHANNEL_CONFIG` to the input and not with the monitor-headers AAD. WEBHOOK returns a 43-character `signingSecret` once; its `signing_secret_enc` decrypts to the same bytes. No response ever contains the full URL or address |
| `Discord and Slack only on their official hosts` | `https://evil.example/api/webhooks/1/a` as DISCORD → 400 `UNOFFICIAL_HOST`. A Slack URL as DISCORD → 400 |
| `webhook URLs are checked on save` | `http://hooks.example.com` → 400 `VALIDATION_FAILED`. `https://127.0.0.1/`, `https://10.0.0.1/` and a name resolving to `127.0.0.1` (`localhost.` is refused by name) → 400 `UNSAFE_TARGET`. `https://user:pw@host/` → 400 |
| `guests cannot create channels or policies` | A guest's POST channel and PUT policies → 403 `GUEST_NOT_ALLOWED`. Their GET lists the demo feed with `isDemoFeed: true` |
| `the channel limit is 10` | The 11th → 409 `CHANNEL_LIMIT` |
| `another user's channel is a 404` | PATCH, DELETE, test, deliveries and policies naming it → 404 or 400; nothing changes |
| `email channels need verification` | Creating one writes a `TEST` row with `kind: "verify_email"` and a `link` starting `KA_WEB_URL + "/verify-email/"`. `/test` → 409 `EMAIL_NOT_VERIFIED`. `POST /channels/verify` with the link's token → `verified: true`. A tampered token → 400 `LINK_INVALID`. An `ack` token → 400 `LINK_INVALID` |
| `policies replace the set` | PUT two policies, then PUT one → one row. Events must be non-empty. Duplicate channel ids → 400. A demo monitor → 403 |
| `send test queues and nudges` | `/test` → 202; the row is `PENDING`, key `test:<uuid>`; a subscriber on `ka:events:outbox` gets one message. The 6th test in 10 minutes → 429 `RATE_LIMITED` |
| `retry resets a failed alert` | A `FAILED` row with attempts 8 → `PENDING`, attempts 0, `last_error` null, `next_attempt_at` ≤ now. A `DELIVERED` row → 409 `NOT_FAILED`. Another user's → 404 |
| `deliveries are newest first and scoped` | Three rows for my channel and one for another user's → three, newest first |
| `updating a webhook URL re-checks it` | PATCH to a private address → 400 `UNSAFE_TARGET`; the old config stays |
| `schemas` (unit) | `createChannelSchema` refuses unknown types, extra config keys and names over 100 characters |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:unit -w @keepalive/api && npm run test:integration -w @keepalive/api -- channels policies alerts`. Expected: FAIL.

- [ ] **Step 3: Implement** the modules and routes above.

- [ ] **Step 4: Run the tests and see them pass.** Same commands, then the whole API suite. Expected: PASS.

- [ ] **Step 5: Update the docs.** Spec 4.8: channel rules, verification, test sends, retry (D52, D64, D67). Spec 11: save-time checks (D53).

- [ ] **Step 6: Commit**

```bash
git add apps/api docs/PRODUCT_SPEC.md
git commit -m "feat(api): notification channels and policies with save-time SSRF checks, test sends, retry and email verification"
```

---

### Task 6: Notifier engine: claim, lease, idempotency, backoff, metrics

**Depends on:** Task 1. (Task 7 supplies the real senders; this task tests with fakes.)

**Files:**
- Create:
  - `apps/api/src/notifier/{config.ts,store.ts,backoff.ts,loop.ts,metrics.ts,main.ts}`
  - `apps/api/tests/unit/notifier/{backoff,loop,config}.test.ts`, `apps/api/tests/integration/notifier.test.ts`, `apps/api/tests/integration/notifier-helpers.ts`
- Modify: `apps/api/package.json` (scripts `notifier`, `dev:notifier`), `apps/api/tests/integration/setup.ts` (`env.notifierUrl` from `KA_TEST_NOTIFIER_DATABASE_URL`; part of `haveDb`), `.github/workflows/ci.yml` (`KA_TEST_NOTIFIER_DATABASE_URL` in the `node` job).

**Interfaces:**
- Consumes: the Task 1 types, `decrypt`, `createLogger`, `setupMetrics(env, "notifier")`, `parseKeyRing`, `createRedis`, `createSubscriber`.
- Produces:

```ts
// config.ts
export type NotifierConfig = { nodeEnv: string; databaseUrl: string; redisUrl: string; encKeys: KeyRing; linkSecret: string;
  webUrl: string; notifierId: string; resendApiKey: string | null; resendApiUrl: string; emailFrom: string;
  emailDailyCap: number; demoWebhookUrl: string | null; ssrfAllow: BlockList | undefined };
export function loadNotifierConfig(env: NodeJS.ProcessEnv): NotifierConfig;
// DATABASE_URL, REDIS_URL, KA_ENC_KEYS, KA_LINK_SECRET, KA_WEB_URL required; KA_NOTIFIER_ID default os.hostname();
// KA_RESEND_API_URL default https://api.resend.com; KA_EMAIL_FROM default "Keepalive <alerts@localhost>";
// KA_EMAIL_DAILY_CAP default 90; KA_SSRF_ALLOW_CIDRS refused when NODE_ENV=production (as the API).

// backoff.ts
export const BACKOFF_MS = [5_000, 30_000, 120_000, 600_000, 1_800_000, 3_600_000, 7_200_000, 14_400_000];
export const MAX_ATTEMPTS = 8, LEASE_MS = 60_000, SEND_TIMEOUT_MS = 10_000, CLAIM_LIMIT = 20, MAX_IN_FLIGHT = 5;
export function retryDelay(attempts: number, retryAfterMs?: number): number; // max(BACKOFF_MS[attempts-1], retryAfterMs ?? 0)

// store.ts
export class OutboxStore {
  constructor(pool: pg.Pool, notifierId: string, now?: () => Date);
  claim(limit?: number): Promise<OutboxRow[]>;                     // DATABASE 5.5, ORDER BY next_attempt_at
  alreadyDelivered(key: string): Promise<boolean>;                 // alert_deliveries_one_success
  recoveredDelivered(incidentId: string, channelId: string): Promise<boolean>;
  channel(id: string): Promise<ChannelRow | null>;                 // cached 30 s
  finish(row: OutboxRow, outcome: Outcome, channelType: string): Promise<"applied" | "stale">;
  // One transaction. Attempted outcomes insert alert_deliveries (ON CONFLICT DO NOTHING on the success index).
  // The outbox UPDATE has WHERE id = $1 AND claimed_by = $2 AND attempts = $3 AND status = 'SENDING'; 0 rows → "stale".
  // delivered → DELIVERED, delivered_at now(), ALERT_DELIVERED (incident rows only);
  // retry → PENDING, next_attempt_at now() + retryDelay, last_error; on attempt 8 → FAILED + ALERT_FAILED;
  // failed → FAILED + ALERT_FAILED; skipped → DELIVERED, delivered_at now() (the outbox_delivered CHECK), last_error 'skipped: <reason>';
  // deferred → PENDING, attempts - 1, next_attempt_at now() + delayMs, no delivery row.
  counts(): Promise<{ PENDING: number; SENDING: number; FAILED: number }>;
}

// loop.ts
export class Notifier {
  constructor(deps: { store: OutboxStore; senders: SenderRegistry; resolve(ch: ChannelRow): ResolvedChannel;
    metrics: NotifierMetrics; log: Logger });
  runOnce(): Promise<number>; // claim once, process the batch, return rows processed
  // Rows of one channel are sent one after another in claim order; different channels in parallel, at most 5.
  // Before a send: attempts > 8 → failed; alreadyDelivered → skipped; disabled channel or unverified EMAIL
  // (except kind "verify_email") → skipped; DOWN with its RECOVERED delivered → skipped.
  // A sender that throws counts as { kind: "retry", error }. Each send gets AbortSignal.timeout(SEND_TIMEOUT_MS).
  run(signal: AbortSignal, opts?: { pollMs?: number; nudges?: AsyncIterable<void> }): Promise<void>;
  // Polls every 1 s and at once on a nudge (coalesced). On abort: claims nothing more, waits ≤ 15 s for in-flight sends.
}

// metrics.ts (D65)
export type NotifierMetrics = { finished(channelType: string, outcome: "delivered" | "failed", sinceCreatedMs: number): void };
export function createNotifierMetrics(meter: Meter, counts: () => Promise<Record<string, number>>): NotifierMetrics;
// alert_delivery_ms{channel_type,outcome} (MsBuckets as in Go), outbox_pending{status} (observable, 2 s timeout)

// main.ts: loadNotifierConfig → pg.Pool (max 4) → OutboxStore → senders from Task 7 → Notifier.run; subscriber on
// ka:events:outbox feeds nudges; SIGTERM aborts; setupMetrics(process.env, "notifier").
```

- [ ] **Step 1: Write the failing tests** (integration as `ka_notifier_svc`; fixtures written by the owner pool; fake senders)

| Test | Asserts |
|---|---|
| `retryDelay` (unit) | attempts 1..8 → 5 s, 30 s, 2 min, 10 min, 30 min, 1 h, 2 h, 4 h. A `Retry-After` of 90 s at attempt 1 → 90 s |
| `the send timeout is well inside the lease` (unit) | `SEND_TIMEOUT_MS * 1.5 < LEASE_MS` |
| `config` (unit) | Missing required names are listed together. `KA_SSRF_ALLOW_CIDRS` with `NODE_ENV=production` is refused |
| `two notifiers never claim the same row` | 30 due rows; two stores claim in parallel → disjoint sets of 20 and 10; every row `SENDING`, attempts 1, `next_attempt_at` ≈ now + 60 s, `claimed_by` set |
| `an expired lease is claimed again` | A `SENDING` row whose `next_attempt_at` has passed → claimed with attempts + 1 |
| `success records the delivery and the timeline` | A DOWN row → `alert_deliveries` (attempt 1, delivered, http 204, latency); outbox `DELIVERED` with `delivered_at`; `ALERT_DELIVERED` event with `channel_id`, `channel_type`, `http_status` |
| `a delivered key is skipped` | A delivered `alert_deliveries` row for the key → the row becomes `DELIVERED` and the sender is never called |
| `a stale worker cannot overwrite a newer claim` | A claims; the lease expires; B claims and delivers. A then finishes with `retry` → `"stale"`, the row stays B's `DELIVERED`, and A's attempt is still in `alert_deliveries` |
| `a crash after sending sends at most twice` | The fake sender counts calls. The first `finish` throws (process "dies"). The lease expires, another notifier claims, sees no delivery and sends again → 2 calls, one `DELIVERED` row, one success in `alert_deliveries`, and the same idempotency key both times |
| `failures back off, then fail` | A sender that always retries → after each claim `next_attempt_at` − now matches `BACKOFF_MS`. Attempt 8 → `FAILED`, `last_error` set, exactly one `ALERT_FAILED` event |
| `permanent failures fail at once` | `{kind: "failed"}` → `FAILED` after attempt 1 |
| `a poison row ends FAILED` | A row with attempts 8 is claimed (9) → `FAILED` without a send |
| `deferral does not use an attempt` | `{kind: "deferred", delayMs: 3000}` → attempts back to the value before the claim, `PENDING`, due in 3 s, no delivery row |
| `disabled channels and unverified emails are skipped` | → `DELIVERED`, `last_error` `skipped: channel disabled` / `skipped: email not verified`; no send. A `verify_email` TEST row to an unverified channel is sent |
| `a DOWN that would land after its RECOVERED is skipped` | RECOVERED delivered for (incident, channel), DOWN still pending → DOWN `DELIVERED` with `skipped: already recovered` |
| `one channel's rows go out in order` | DOWN then RECOVERED for one channel in one batch, the DOWN sender slow → RECOVERED starts only after DOWN finished |
| `a nudge wakes the loop at once` (Redis) | With `pollMs` 60 s, a row inserted then `ka:events:outbox` published → sent within 200 ms |
| `the poll finds rows without a nudge` | `pollMs` 1000 → a row is sent within 1.5 s |
| `shutdown waits for in-flight sends` | Abort during a 300 ms send → the send finishes and is recorded; no further claim happens |
| `metrics` | One delivered and one final failure → `alert_delivery_ms` counts per `{channel_type, outcome}`, each value = finish − `created_at`. `outbox_pending` reports the three statuses |
| `the notifier role has exactly these rights` | As `ka_notifier_svc`: `SELECT 1 FROM monitors` and `SELECT summary FROM incidents` → permission denied; claim and finish work |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:unit -w @keepalive/api -- notifier && npm run test:integration -w @keepalive/api -- notifier`. Expected: FAIL.

- [ ] **Step 3: Implement** the modules above, with `main.ts` taking the Task 7 senders through a `createSenders(config, redis)` import; until Task 7 merges, a stub that returns `{kind: "retry", error: "no sender"}` keeps the build green.

- [ ] **Step 4: Run the tests and see them pass.** Same commands, then `npm run build -w @keepalive/api && test -f apps/api/dist/src/notifier/main.js`. Expected: PASS.

- [ ] **Step 5: Update the docs.**
  - Spec 6.8: the loop as built, D48 and D52. Spec 8.6 steps 2–5 and the honest note (at most one duplicate; ordering per channel).
  - DATABASE 5.5: the conditional finishing write and the deferral. Spec 10.1: D65.
  - Spec 16.3 and ARCHITECTURE 3: the notifier's location (D48).

- [ ] **Step 6: Commit**

```bash
git add apps/api .github/workflows/ci.yml docs
git commit -m "feat(notifier): outbox claim loop with lease, idempotent delivery, backoff, failed state and metrics"
```

---

### Task 7: Notifier senders: Discord, Slack, email, webhook, safe transport

**Depends on:** Task 1.

**Files:**
- Create:
  - `apps/api/src/notifier/{http.ts,classify.ts,links.ts,senders/index.ts,senders/discord.ts,senders/slack.ts,senders/email.ts,senders/webhook.ts,limiter.ts}`
  - `apps/api/tests/unit/notifier/{http,classify,discord,slack,email,webhook,limiter}.test.ts`
- Modify: `apps/api/src/lib/ssrf.ts` (`createSafeLookup`).

**Interfaces:**
- Consumes: `OutboxRow`, `ResolvedChannel`, `Outcome`, `Sender`, `alertPayloadSchema`, `testPayloadSchema`, `signLink`, `isOfficialDiscordUrl`, `isOfficialSlackUrl`, `isBlockedAddress`, `emailDayKey`.
- Produces:

```ts
// lib/ssrf.ts gains
export function createSafeLookup(allow?: BlockList, resolve?: typeof dns.lookup): LookupFunction; // safeLookup = createSafeLookup()

// http.ts (D53)
export type HttpResult = { status: number; headers: Record<string, string | string[] | undefined>; body: string; latencyMs: number };
export class BlockedTargetError extends Error {}
export function postJson(url: string, body: unknown, opts: { headers?: Record<string, string>; signal: AbortSignal;
  lookup: LookupFunction; allow?: BlockList }): Promise<HttpResult>;
// node:https.request (node:http only for http: URLs, which only tests and the dev stack use); refuses blocked IP
// literals before connecting; never follows redirects; reads at most 4 KB of the response; rejects on abort.

// classify.ts (D52)
export function classifyHttp(r: HttpResult): Outcome;   // 2xx delivered; 408/429/5xx retry (Retry-After seconds or Discord retry_after); 3xx/other 4xx failed
export function classifyError(e: unknown): Outcome;     // BlockedTargetError and EUNSAFEURL → failed; abort/timeout/ECONN* → retry

// links.ts
export function alertLinks(p: AlertPayload, cfg: { webUrl: string; linkSecret: string }, now?: Date):
  { monitorUrl: string; incidentUrl: string; ackUrl: string | null }; // ackUrl null for RECOVERED; 7-day ack token (D54)

// limiter.ts
export class TokenBucket { constructor(capacity: number, perMs: number, now?: () => number); take(): { ok: true } | { ok: false; waitMs: number } }

// senders
export function renderDiscord(p: AlertPayload | TestPayload, links: ReturnType<typeof alertLinks> | null, opts: { demo: boolean; demoHost?: string }): DiscordMessage;
export function renderSlack(p: AlertPayload | TestPayload, links: ReturnType<typeof alertLinks> | null): SlackMessage;
export function renderEmail(p: AlertPayload | TestPayload, links: ReturnType<typeof alertLinks> | null): { subject: string; text: string; html: string };
export function signWebhook(secret: Buffer, timestamp: number, body: string): string; // "sha256=<hex>"
export function createSenders(cfg: NotifierConfig, redis: Redis): SenderRegistry;
```

- Message content:
  - **DOWN:** title `DOWN · <name>`; the summary; regions failing `fra, iad` of `fra, iad, sin`; since `<openedAt>` UTC; host. Links: "Open incident", "Acknowledge" (members only).
  - **RECOVERED:** title `RECOVERED · <name>`; the recovered summary; link "Open incident".
  - **TEST:** "Test from Keepalive: this channel works." / the verification email with its link.
  - **Discord:** one embed (colour `0xFF5D4D` DOWN, `0xF3DDAF` RECOVERED), `allowed_mentions: {parse: []}`, URL `<webhook>?wait=true`. Markdown characters `\ * _ ~ \` | > [ ] ( ) #` and `@` in user text are escaped (a zero-width space after `@`).
  - **Demo feed (D62):** URL from `demoWebhookUrl`, title `DOWN · Demo target`, the host from `KA_DEMO_TARGET_URL`'s host, the summary, no links. The payload's `monitor.name` is never used.
  - **Slack:** `text` (fallback) plus Block Kit: a header, a section with the summary, a context block with regions and time, and an actions block with URL buttons "Open incident" and "Acknowledge". `&`, `<` and `>` in user text become `&amp;`, `&lt;`, `&gt;`.
  - **Email:** `POST <resendApiUrl>/emails`, `Authorization: Bearer <key>`, `Idempotency-Key: <outbox key>`, `{from, to: [to], subject: "[DOWN] <name>", text, html}`. HTML-escaped user text. Before sending, `INCR emailDayKey` (expire 2 days); over the cap → `failed` `EMAIL_DAILY_CAP`. No API key → `failed` `email not configured`.
  - **Webhook:** body `{id, idempotencyKey, event, occurredAt, payload}`; headers as in Global Constraints; the signature with the channel's secret.
  - Every sender re-checks its URL rule before sending; a URL that no longer passes → `failed`.

- [ ] **Step 1: Write the failing tests** (local `http.createServer` receivers on 127.0.0.1 with `allow` set to `127.0.0.1/32`, unless a test says otherwise)

| Test | Asserts |
|---|---|
| `a hostname that resolves to 127.0.0.1 is blocked at dial time` | `postJson("http://rebind.test:<port>/", …)` with a stub resolver answering `127.0.0.1` and **no** allow list → rejects with `EUNSAFEURL`; the receiver saw nothing |
| `a private IP literal is refused` | `http://10.0.0.1/` and `http://[::ffff:127.0.0.1]/` without an allow list → `BlockedTargetError` before any connection |
| `redirects are not followed` | Receiver A answers 302 to receiver B → status 302; B saw nothing; `classifyHttp` → `failed` |
| `slow receivers time out` | A receiver that never answers and a 200 ms signal → rejects; `classifyError` → `retry` |
| `response bodies are capped` | A 1 MB answer → `body` is 4,096 bytes |
| `classifyHttp` | 200, 204 → delivered. 408, 429, 500, 503 → retry. 429 with `Retry-After: 7` → `retryAfterMs` 7000; Discord 429 body `{"retry_after": 2.5}` → 2500. 301, 400, 401, 404 → failed |
| `rules are checked again at send time` | A WEBHOOK row whose stored URL is `http://…` → failed without connecting. A DISCORD row whose URL isn't official → failed |
| `discord escapes markdown and allows no mentions` | Name `@everyone [x](https://evil)` → the embed text has `@​everyone` and escaped brackets; `allowed_mentions.parse` is `[]`; URL ends `?wait=true` |
| `discord DOWN and RECOVERED embeds` | Title, colour, summary, regions and both links for a member channel; RECOVERED has no "Acknowledge" |
| `the demo feed ignores the monitor name and has no ack link` | `isDemoFeed` and a payload named `buy-pills.example` → posted to the demo URL; the text says `Demo target`, never the name; no `/ack/` anywhere |
| `the demo webhook defers the 26th message in a minute` | 25 sends → `delivered`; the 26th → `{kind: "deferred"}` with `delayMs` > 0; after the fake clock moves 60 s it sends |
| `slack escapes control characters` | Name `<https://evil|click> & <!channel>` → `&lt;https://evil|click&gt; &amp; &lt;!channel&gt;`; the "Acknowledge" button URL starts with `KA_WEB_URL/ack/` and its token verifies for the incident |
| `email sends the outbox key as Idempotency-Key` | The fake Resend got `Authorization: Bearer k`, `Idempotency-Key` = the key, `to` = the address, subject `[DOWN] Shop API` |
| `email escapes HTML` | Name `<script>` → `&lt;script&gt;` in `html` |
| `email stops at the daily cap` (Redis) | Cap 2 → third send `failed` `EMAIL_DAILY_CAP`; the fake got 2 requests |
| `webhook carries the idempotency key and a valid signature` | The receiver recomputes `sha256=` HMAC over `timestamp + "." + rawBody` with the channel secret → equal; headers `X-Keepalive-Event: DOWN`, `X-Keepalive-Idempotency-Key`, `X-Keepalive-Timestamp` within 5 s of now |
| `TEST and verify_email payloads render` | Each channel type renders a test; the email verification contains its link |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:unit -w @keepalive/api -- notifier`. Expected: FAIL.

- [ ] **Step 3: Implement** the modules above. `createSenders` builds one `TokenBucket(25, 60_000)` for the demo webhook.

- [ ] **Step 4: Run the tests and see them pass.** Same command, then `npm run test:unit -w @keepalive/api` and the type check `npm exec -w @keepalive/api -- tsc --noEmit -p tsconfig.build.json`. Expected: PASS.

- [ ] **Step 5: Update the docs.** Spec 4.8: message content per channel, the webhook signature and headers. Spec 11: dial-time checks, no redirects, message escaping (D53). Spec 5.1: the demo feed content (D62).

- [ ] **Step 6: Commit**

```bash
git add apps/api docs/PRODUCT_SPEC.md
git commit -m "feat(notifier): Discord, Slack, Resend email and signed webhooks over an SSRF-guarded transport"
```

---

### Task 8: API: incidents, timeline, acknowledge (app and signed link)

**Depends on:** Task 1.

**Files:**
- Create: `apps/api/src/incidents/{routes.ts,service.ts,views.ts}`, `apps/api/src/ack/routes.ts`, `apps/api/tests/integration/{incidents,ack}.test.ts`.
- Modify: `apps/api/src/app.ts` (mount; limiter `ack` 20 per 15 min per IP).

**Interfaces:**
- Consumes: `verifyLink`, `requireUser`, `HttpError`, the incident tables.
- Produces:

```ts
// incidents/views.ts
export type IncidentView = { id: string; monitorId: string; monitorName: string; status: "OPEN" | "ACKNOWLEDGED" | "RESOLVED";
  firstFailureAt: string; openedAt: string; acknowledgedAt: string | null; resolvedAt: string | null;
  errorClass: string | null; failingRegions: string[]; summary: string | null;
  timeToDetectMs: number; durationMs: number | null };            // opened − first failure; resolved − opened
export type TimelineEvent = { id: string; at: string; kind: string; actor: "system" | "user" | "link"; data: Record<string, unknown> };
export type IncidentAlert = { id: string; channelId: string; channelName: string; channelType: string;
  event: "DOWN" | "RECOVERED"; status: string; attempts: number; lastError: string | null; deliveredAt: string | null };
export type IncidentDetail = IncidentView & { timeline: TimelineEvent[]; alerts: IncidentAlert[] };

// incidents/service.ts
export async function listIncidents(deps: Deps, userId: string, q: { status: "open" | "all"; monitorId?: string; limit: number }): Promise<IncidentView[]>;
export async function getIncident(deps: Deps, userId: string, id: string): Promise<IncidentDetail>;
export async function acknowledge(deps: Deps, user: User, id: string): Promise<IncidentView>;          // D63
export async function incidentForLink(deps: Deps, token: string): Promise<Pick<IncidentView, "id" | "monitorName" | "status" | "openedAt" | "summary">>;
export async function acknowledgeByLink(deps: Deps, token: string): Promise<Pick<IncidentView, "id" | "status" | "acknowledgedAt">>;
```

- Routes:

| Route | Notes |
|---|---|
| `GET /api/v2/incidents?status=open\|all&monitorId=&limit=` | Own incidents, newest first; `limit` 1–100, default 50 (`incidents_user_open_idx`, `incidents_monitor_time_idx`) |
| `GET /api/v2/incidents/:id` | With timeline (`incident_events_incident_idx`, oldest first) and the incident's outbox rows with channel names |
| `POST /api/v2/incidents/:id/ack` | D63; guests may acknowledge their own |
| `GET /api/v2/ack/:token` | No session. Shows the monitor name, status, opened time and summary. Changes nothing |
| `POST /api/v2/ack/:token` | No session; the `Origin` check still applies. Acknowledges with `actor_user_id` NULL and `data.via = "link"` |

- Errors: a bad token → 400 `LINK_INVALID`; expired → 410 `LINK_EXPIRED`; an incident since deleted → 404.

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `incidents are scoped to their owner` | User B's GET list, GET detail and ack of A's incident → empty list, 404, 404; nothing changes |
| `list filters by status and monitor` | Open, acknowledged and resolved fixtures: `status=open` → open and acknowledged; `monitorId` narrows; newest first |
| `detail has the timeline and the alerts` | `OPENED`, `ALERT_QUEUED`, `ALERT_DELIVERED`, `RESOLVED` events in time order, `actor` `system`; two outbox rows with channel names and statuses; `timeToDetectMs` = opened − first failure |
| `acknowledge sets the columns and the event` | OPEN → `ACKNOWLEDGED`, `acknowledged_at`, `acknowledged_by` = me, one `ACKNOWLEDGED` event with `actor_user_id` me |
| `acknowledge is idempotent` | A second ack → 200, same `acknowledgedAt`, still one event. Ack of a RESOLVED incident → 200 `RESOLVED`, no event |
| `an acknowledged incident still resolves` | After ack, the evaluator's resolve statement (DATABASE 4.5) → `RESOLVED` |
| `GET on an ack link changes nothing` | `GET /ack/<token>` → 200 with the monitor name; the incident stays OPEN; no event |
| `POST on an ack link acknowledges` | → `ACKNOWLEDGED`, `acknowledged_by` NULL, event `data.via` = `link`. Without an `Origin` header → 403 `BAD_ORIGIN` |
| `ack tokens are checked` | Tampered → 400 `LINK_INVALID`. Expired → 410 `LINK_EXPIRED`. A `verify-email` token → 400 `LINK_INVALID` |
| `an ack token cannot verify an email` | `POST /channels/verify` with an ack token → 400 `LINK_INVALID` |
| `the ack routes are rate limited` | The 21st request in 15 min from one IP → 429 |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:integration -w @keepalive/api -- incidents ack`. Expected: FAIL.

- [ ] **Step 3: Implement** the modules and routes above.

- [ ] **Step 4: Run the tests and see them pass.** Same command, then the whole API suite. Expected: PASS.

- [ ] **Step 5: Update the docs.** Spec 4.4: list, timeline, acknowledge in the app and by link (D54, D63). DATABASE 2.5: the link path.

- [ ] **Step 6: Commit**

```bash
git add apps/api docs
git commit -m "feat(api): incidents with timelines and alerts, acknowledge in the app and from signed links"
```

---

### Task 9: API: demo sessions, break-it endpoint and limits

**Depends on:** Task 1.

**Files:**
- Create: `apps/api/src/demo/{routes.ts,service.ts,modes.ts,views.ts}`, `apps/api/tests/unit/demo/modes.test.ts`, `apps/api/tests/integration/demo.test.ts`.
- Modify:
  - `apps/api/src/auth/service.ts`: `createGuest` creates the demo set; `upgrade` ends it.
  - `apps/api/src/monitors/service.ts`: demo monitors are read-only; the per-user limit counts only `NOT is_demo`; the global cap counts only `NOT is_demo`.
  - `apps/api/src/app.ts` (mount).

**Interfaces:**
- Consumes: `chaosKey`, `chaosGapKey`, `chaosHourKey`, `fastLaneKey`, `publishMonitorEvent` (extended below), `encrypt` with `AAD_CHANNEL_CONFIG`, `config.demo`, `config.fastLaneMonthlyCap`.
- Produces:

```ts
// demo/modes.ts (D58, D59)
export const PANEL_MODES = ["healthy", "down_all", "down_region:fra", "down_region:iad", "down_region:sin",
  "slow:1500", "flaky:30", "tls_expired"] as const;
export type PanelMode = (typeof PANEL_MODES)[number];
export function followUpsFor(mode: PanelMode): number; // down_all 3, healthy 3, down_region 3, tls_expired 3, slow 2, flaky 6
export const CLICK_GAP_MS = 5_000, CLICKS_PER_HOUR = 30, CHAOS_TTL_S = 172_800, SESSION_TTL_H = 24;

// demo/views.ts
export type DemoState = {
  sessionId: string; expiresAt: string;
  mode: string; modeSince: string;
  monitors: { chaos: string; sleepy: string; public: string };
  rounds: { scheduledAt: string; verdict: "UP" | "DEGRADED" | "DOWN" | "UNKNOWN" | null;
    regions: Record<string, { ok: boolean; errorClass: string | null; totalMs: number | null }> }[]; // the chaos monitor, newest first, ≤ 8, from modeSince − 60 s
  incident: { id: string; status: string; openedAt: string; resolvedAt: string | null; summary: string | null } | null;
                                   // the chaos monitor's newest incident that is unresolved or resolved after modeSince
  feed: { id: string; event: "DOWN" | "RECOVERED"; status: string; createdAt: string; deliveredAt: string | null; summary: string }[]; // demo-feed rows, newest first, ≤ 20
  limits: { nextClickAt: string | null; clicksLeftThisHour: number };
  fastLane: boolean;               // GET fastLaneKey(now) < fastLaneMonthlyCap
};

// demo/service.ts
export async function createDemoForGuest(deps: Deps, userId: string): Promise<{ monitorIds: string[] } | null>; // D55; null when off or full
export async function getDemo(deps: Deps, userId: string): Promise<DemoState>;                                  // 404 NO_DEMO_SESSION
export async function setChaosMode(deps: Deps, user: User, mode: PanelMode): Promise<DemoState>;              // D58
export async function endDemo(deps: Deps, userId: string): Promise<void>;                                       // on upgrade

// monitors/events.ts: publishMonitorEvent(deps, monitorId, op, opts?: { followUps?: number })
```

- `createDemoForGuest`, in one transaction under `pg_advisory_xact_lock(7201010)`:
  1. Count sessions with `expires_at > now() AND user_id IS NOT NULL`; at `maxSessions` return null (the guest still works, without a demo).
  2. Insert `chaos_sessions` (`expires_at` now + 24 h) and `chaos_truth` (`healthy`).
  3. Insert the three monitors of D55 with `is_demo = true`, `chaos_session_id`, all enabled regions, thresholds 2/2, timeout 10 s.
  4. Insert the demo-feed channel (`type` DISCORD, name `Demo feed`, `config_enc` = encrypted `{"demo":true}`, `is_demo_feed`, `verified_at` now) and the one policy.
  - After the commit: `OP_CREATED` for each monitor; failures are logged, never fail the guest.
- `createGuest` calls it after inserting the user. `upgrade` calls `endDemo`: soft-deletes the demo monitors (`OP_DELETED` each), deletes the demo-feed channel, sets the session's `expires_at` to now, `DEL ka:chaos:<sid>`.
- Monitors service: PATCH, pause, resume and DELETE of an `is_demo` monitor → 403 `DEMO_MONITOR_READONLY`. Listing and reading are unchanged.
- `setChaosMode` follows D58 exactly. Entering `tls_expired` sets the chaos monitor's target to `${demo.expiredUrl}/t/<sid>`; any other mode from `tls_expired` sets it back to `${demo.targetUrl}/t/<sid>`. The answer is `getDemo` after the change.
- Routes: `GET /api/v2/demo`, `POST /api/v2/demo/chaos {mode}` (Zod enum of `PANEL_MODES`), both `requireUser`.

- [ ] **Step 1: Write the failing tests** (integration with `KA_DEMO_TARGET_URL=http://chaos.test`, `KA_DEMO_EXPIRED_URL=https://chaos.test:8443`)

| Test | Asserts |
|---|---|
| `a guest gets a demo set` | `POST /auth/guest` → one session, three `is_demo` monitors with targets `http://chaos.test/t/<sid>`, `http://chaos.test/sleepy/<sid>` and the public URL, intervals 60/120/60; one `is_demo_feed` channel; exactly one policy (chaos monitor → feed, DOWN and RECOVERED); `chaos_truth` `healthy`; three `OP_CREATED` events published |
| `guest monitors get no policy` | The guest creates their own monitor → no `notification_policies` row for it |
| `demo monitors don't use the guest's quota` | With the demo set, the guest still creates 3 monitors; the 4th → 409 `LIMIT_REACHED` |
| `demo sessions are capped` | `KA_MAX_DEMO_SESSIONS=1`: the second guest gets no demo set and `GET /demo` → 404 `NO_DEMO_SESSION`; both guests sign in fine |
| `demo monitors are read-only` | PATCH, pause, resume and DELETE on a demo monitor → 403 `DEMO_MONITOR_READONLY` |
| `members have no demo` | A member's `GET /demo` → 404 `NO_DEMO_SESSION` |
| `setting a mode` | `down_all` → `GET ka:chaos:<sid>` is `down_all` with TTL ≈ 172,800 s; a `chaos_truth` row; a `MonitorEvent` with `op: "OP_FAST_LANE"`, `followUps: 3` for the chaos monitor; the answer's `mode` and `modeSince` match |
| `clicks are limited to one per 5 s` | A second click within 5 s → 429 `CHAOS_TOO_FAST` with `details.retryAfterMs` in (0, 5000]; Redis and the truth table unchanged |
| `the 31st click in an hour is refused` | With the gap key cleared between clicks, 30 succeed and the 31st → 429 `CHAOS_HOURLY_LIMIT` |
| `a guest only ever changes their own session` | Guest B's click changes only `ka:chaos:<B's sid>`; the route accepts no id. `sleepy` or `slow:99` → 400 |
| `tls_expired swaps the target and back` | `tls_expired` → the chaos monitor's target is `https://chaos.test:8443/t/<sid>` and its `config_version` went up; `healthy` → back to `http://chaos.test/t/<sid>` |
| `fastLane reflects the monthly budget` | `SET ka:fastlane:<month> 100000` → `fastLane: false`; 99,997 → true |
| `Redis down means no change` | Redis on a closed port → 503; no `chaos_truth` row |
| `a failed database write restores the mode` | A forced failure in the truth insert → 503; `ka:chaos:<sid>` holds the previous mode |
| `the demo state` | Fixture check results and rounds for the chaos monitor, an open incident and two demo-feed rows → `rounds` newest first with per-region cells, `incident` set, `feed` newest first, `limits.clicksLeftThisHour` 29 after one click |
| `upgrade ends the demo` | After `/auth/upgrade`: the demo monitors are deleted (and `OP_DELETED` published), the feed channel is gone, the session expired, the Redis key gone; the user's own monitors remain |
| `followUpsFor` (unit) | The table in D59; never above 6 |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:unit -w @keepalive/api -- demo && npm run test:integration -w @keepalive/api -- demo auth monitors`. Expected: FAIL.

- [ ] **Step 3: Implement** the modules above.

- [ ] **Step 4: Run the tests and see them pass.** Same commands, then the whole API suite. Expected: PASS.

- [ ] **Step 5: Update the docs.**
  - Spec 4.10 and 5.1: the demo set, its limits and the upgrade rule (D55). Spec 5.2: the panel's modes, limits and follow-ups (D58, D59).
  - DATABASE 4.7: who writes `chaos_sessions` and `chaos_truth`, and when.

- [ ] **Step 6: Commit**

```bash
git add apps/api docs
git commit -m "feat(api): guest demo sessions, the break-it endpoint with per-session limits and the demo state"
```

---

### Task 10: Design draft for the M4 screens (user review gate)

**Depends on:** none. **Blocks:** Tasks 11 and 12 until the user approves.

Use the `frontend-design` skill. The output is a reviewable HTML draft in the style of the approved `KEEPALIVE-DESIGN.html`, not code in `apps/web`.

**Files:**
- Create: `M4-DESIGN.html` in the worktree root (untracked, like `KEEPALIVE-DESIGN.html`), self-contained: the Sodium tokens and fonts inlined or linked from Fontsource's CDN for the draft only.

**What the draft shows** (desktop 1280 px and phone 360 px, each with its still frame for reduced motion):
1. **Break-it exhibit** on the guest dashboard. One framed exhibit, not a card grid:
   - A "switchboard" of the six modes along one edge (Fail in one region with a region picker, Fail everywhere, Slow down, Flaky, Break TLS, Restore), each showing its "expected" line before a click.
   - A tape of square cells, one column per round: rows Frankfurt, Virginia, Singapore, Verdict, Incident, Alert, with a playhead. New rounds slide in as they arrive.
   - An "Expected / What happened" ledger in mono: each expected step gets a time stamp when it is observed, or stays open.
   - States: idle; `down_region` in progress (one red row, DEGRADED verdict cells, "no alert" counted down); `down_all` with the incident and the alert landing; Restore with RECOVERED; the rate-limit countdown on the switchboard; "Demo is busy: results in up to 20 s".
2. **Demo feed:** the guest's own alerts, styled as a terminal log, not chat bubbles, with "Open the public Discord channel".
3. **Incidents list:** one row per incident with a square-cell duration strip, the status as a word plus a cell (no pills), time to detect.
4. **Incident page:** the diagnosis as the headline; a horizontal time strip (cells per round from open to resolve) with markers for queued, delivered, acknowledged, resolved; a mono event ledger below; the Acknowledge action.
5. **Channels (Alerts) page:** list with masked targets and status; the create form per type; the one-time webhook secret; "Send test" with its live result; the delivery log; a FAILED row with Retry.
6. **Alerts on the monitor page:** the channel picker with DOWN/RECOVERED toggles.
7. **Link pages:** `/ack/<token>` (incident summary, "Acknowledge incident") and `/verify-email/<token>`.

- [ ] **Step 1: Build the draft.** Re-use the exhibit vocabulary from `apps/web/src/landing/` (frame with corner ticks, `cell`, `ok`, `deg`, `fail`, the motion rules).
- [ ] **Step 2: Serve and screenshot it.** Run `python3 -m http.server 8765` in the worktree root (stop it afterwards), then `npx playwright screenshot --viewport-size=1280,900 --full-page http://localhost:8765/M4-DESIGN.html /tmp/m4-desk.png` and the same at `360,800`. Check: no horizontal scroll at 360 px, nothing rounded, no green/red pills.
- [ ] **Step 3: Review with the user.** Send the URL and the screenshots. Apply the feedback until the user approves; record the approval (date and any choices) at the top of the draft. Nothing is committed.

---

### Task 11: Web: Sodium app shell, incidents, channels, policies, link pages

**Depends on:** Task 1, Task 10 approved.

**Files:**
- Create:
  - `apps/web/src/pages/{Incidents,IncidentPage,Channels,AckPage,VerifyEmail}.tsx` with CSS modules
  - `apps/web/src/components/{IncidentStrip,EventLedger,ChannelForm,DeliveryLog,PolicyPicker,StatusCell}.tsx` with CSS modules
  - `apps/web/tests/unit/{incidents,incident-page,channels,policies,link-pages,shell}.test.tsx`
- Modify: `apps/web/src/app/{Layout.tsx,router.tsx}`, `apps/web/src/api/{types.ts,queries.ts}`, `apps/web/src/pages/MonitorPage.tsx` (alerts section, incident row), `apps/web/src/live/useLive.ts` (invalidate incidents on a verdict change), `apps/web/tests/fixtures.ts`, `apps/web/tests/server.ts`.

**Interfaces:**
- Consumes: the Task 5 and Task 8 routes and shapes, `api`, `ApiError`, `keys`, `SAFETY_NET`, `useExhibitMotion`, `cx`, `exhibit.module.css`.
- Produces:

```ts
// api/types.ts gains
export type IncidentStatus = "OPEN" | "ACKNOWLEDGED" | "RESOLVED";
export type Incident = { id: string; monitorId: string; monitorName: string; status: IncidentStatus; firstFailureAt: string;
  openedAt: string; acknowledgedAt: string | null; resolvedAt: string | null; errorClass: string | null;
  failingRegions: string[]; summary: string | null; timeToDetectMs: number; durationMs: number | null };
export type TimelineEvent = { id: string; at: string; kind: string; actor: "system" | "user" | "link"; data: Record<string, unknown> };
export type IncidentAlert = { id: string; channelId: string; channelName: string; channelType: string; event: "DOWN" | "RECOVERED";
  status: AlertStatus; attempts: number; lastError: string | null; deliveredAt: string | null };
export type IncidentDetail = Incident & { timeline: TimelineEvent[]; alerts: IncidentAlert[] };
export type ChannelType = "DISCORD" | "SLACK" | "EMAIL" | "WEBHOOK";
export type Channel = { id: string; type: ChannelType; name: string; enabled: boolean; verified: boolean; isDemoFeed: boolean; target: string; createdAt: string };
export type AlertStatus = "PENDING" | "SENDING" | "DELIVERED" | "FAILED";
export type Alert = { id: string; channelId: string; event: "DOWN" | "RECOVERED" | "TEST"; status: AlertStatus; attempts: number;
  lastError: string | null; createdAt: string; deliveredAt: string | null };
export type Delivery = { id: string; outboxId: string | null; attempt: number; delivered: boolean; httpStatus: number | null;
  latencyMs: number | null; error: string | null; at: string };
export type Policy = { channelId: string; events: ("DOWN" | "RECOVERED")[] };

// api/queries.ts gains
keys.incidents(filter), keys.incident(id), keys.channels, keys.deliveries(channelId), keys.policies(monitorId), keys.alert(id)
export function useIncidents(f: { status: "open" | "all"; monitorId?: string }): UseQueryResult<Incident[]>; // SAFETY_NET
export function useIncident(id: string): UseQueryResult<IncidentDetail>;                                     // SAFETY_NET
export function useAcknowledge(id: string): UseMutationResult<Incident, ApiError, void>;
export function useChannels(): UseQueryResult<Channel[]>;
export function useCreateChannel(): UseMutationResult<{ channel: Channel; signingSecret?: string }, ApiError, CreateChannelInput>;
export function useUpdateChannel(id: string), useDeleteChannel(id: string);
export function useSendTest(id: string): UseMutationResult<{ alertId: string }, ApiError, void>;
export function useAlert(id: string | null): UseQueryResult<Alert>; // refetch every 1 s until DELIVERED or FAILED, then stop
export function useRetryAlert(): UseMutationResult<Alert, ApiError, string>;
export function useDeliveries(channelId: string): UseQueryResult<Delivery[]>;
export function usePolicies(monitorId: string), useSavePolicies(monitorId: string);
export function useAckLink(token: string), useAckByLink(token: string), useVerifyEmail(token: string);
```

- Routes: `/app/incidents`, `/app/incidents/:id`, `/app/channels` (lazy, behind `RequireUser`); `/ack/:token`, `/verify-email/:token` (public, Sodium public layout).
- `AppLayout`: `.sodium` and `MotionProvider` (D66); nav: Dashboard, Incidents (with the count of open incidents), Alerts (members only), Sign out.
- Guests: the Alerts nav item and the monitor page's alerts section are hidden; their demo-feed channel shows only on the dashboard (Task 12).
- Copy follows the approved draft. Statuses are a word plus a cell (`StatusCell`), never a coloured pill.

- [ ] **Step 1: Write the failing tests** (MSW handlers from the shapes above; fake timers)

| Test | Asserts |
|---|---|
| `the app shell uses Sodium` | `/app` renders inside `.sodium`; "Pause motion" toggles `data-paused` |
| `incidents list` | Open first, then the rest; status text and `data-status` per row; time to detect formatted (`1 min 40 s`); an empty list says "No incidents" |
| `incident page shows the diagnosis, strip and ledger` | The summary is the heading text; the strip has one cell per round between open and resolve; the ledger lists events in order with actor labels ("system", "you", "from a link") |
| `acknowledge from the incident page` | Click → `POST /incidents/:id/ack`; status becomes `ACKNOWLEDGED`; the button disappears. On a resolved incident there is no button |
| `a verdict change refetches incidents` | A LiveUpdate whose verdict differs → one more `GET /incidents` request |
| `create each channel type` | Choosing a type shows its field (URL or email). A Discord URL on another host shows the API's `UNOFFICIAL_HOST` under the URL. Creating a webhook shows the secret once, with copy, and never again after a reload |
| `send test shows the result` | Click → `POST /test`, then `GET /alerts/:id` polls until `DELIVERED` and shows "Delivered in 0.4 s"; a `FAILED` result shows `lastError` and Retry |
| `delivery log and retry` | Three deliveries newest first with status and latency; Retry on a failed alert → `POST /alerts/:id/retry`, then the row shows `PENDING` |
| `email channels show their verification state` | An unverified EMAIL channel shows "Check your inbox" and no Send test |
| `policy picker saves the set` | Ticking DOWN and RECOVERED for one channel → `PUT /monitors/:id/policies` with that set; unticking both removes it. Hidden for guests and on demo monitors |
| `ack link page` | `GET /ack/:token` → shows the monitor and status; "Acknowledge incident" POSTs once and shows "Acknowledged"; `LINK_EXPIRED` shows "This link has expired" with a sign-in link; nothing is POSTed on load |
| `verify-email page` | "Confirm address" POSTs `/channels/verify`; success and `LINK_INVALID` each show their message |
| `phone layout` | At 360 px (`window.innerWidth`), no element of these pages is wider than the viewport (`scrollWidth`) |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm test -w @keepalive/web`. Expected: FAIL.

- [ ] **Step 3: Implement** the screens from the approved draft.

- [ ] **Step 4: Run the tests and see them pass.** Run: `npm test -w @keepalive/web && npm run build -w @keepalive/web`. Then by hand with `npm run dev:stack`, `npm run dev -w @keepalive/web`: Playwright screenshots of each page at 1280 and 360 px compared against the draft.

- [ ] **Step 5: Commit**

```bash
git add apps/web
git commit -m "feat(web): incidents, alert channels and policies, ack and verify pages on the Sodium app shell"
```

---

### Task 12: Web: guest dashboard, break-it exhibit, demo feed

**Depends on:** Task 1, Task 10 approved.

**Files:**
- Create:
  - `apps/web/src/demo/{BreakIt.tsx,BreakIt.module.css,DemoFeed.tsx,DemoFeed.module.css,scenarios.ts,useDemo.ts}`
  - `apps/web/tests/unit/{scenarios,break-it,demo-feed}.test.ts(x)`
- Modify:
  - `apps/web/src/pages/Dashboard.tsx`: guests with a demo see BreakIt and DemoFeed above their monitors.
  - `apps/web/src/pages/Landing.tsx`: "Try it" without a typed URL goes to `/app` (D66).
  - `apps/web/src/api/types.ts` (`DemoState`, as Task 9), `apps/web/src/vite-env.d.ts` (`VITE_DEMO_DISCORD_INVITE`).
  - `tests/browser/try-it.spec.ts`: after "Try it" the test lands on `/app` and clicks "Add monitor".

**Interfaces:**

```ts
// demo/scenarios.ts (pure)
export type PanelMode = "healthy" | "down_all" | "down_region:fra" | "down_region:iad" | "down_region:sin" | "slow:1500" | "flaky:30" | "tls_expired";
export type StepId = "regions" | "verdict" | "incident" | "alert" | "no_incident" | "no_alert" | "resolved" | "recovered" | "latency" | "tls";
export type Step = { id: StepId; label: string; done: boolean; at: string | null; note?: string };
export function expectedSteps(mode: PanelMode): Pick<Step, "id" | "label">[];
export function observe(mode: PanelMode, s: DemoState, now: number): Step[];
// Rounds count only if scheduledAt ≥ modeSince. "No incident" / "no alert" are done after 3 rounds with none
// (note "this is the false alarm other tools would have sent" for down_region).
export const SCENARIO_WINDOW_MS = 90_000;

// demo/useDemo.ts
export function useDemo(): UseQueryResult<DemoState>; // refetchInterval 2000 while now − modeSince < 90 s, else 60_000
export function useSetMode(): UseMutationResult<DemoState, ApiError, PanelMode>;
// 429 CHAOS_TOO_FAST/CHAOS_HOURLY_LIMIT disable the switchboard until nextClickAt / show the hourly message
```

- The scenarios (labels as the approved draft words them):

| Mode | Expected steps | Done when |
|---|---|---|
| `down_region:<r>` | `<City>` fails; verdict DEGRADED; no incident; no alert | `r` fails in a round; a DEGRADED round; 3 rounds with no incident; 3 rounds with no feed row |
| `down_all` | all three fail; verdict DOWN; incident opens; one alert in the feed | a round with 3 failures; a DOWN round; `incident.status` not RESOLVED (an incident already open before the click is noted "already open since hh:mm"); a feed DOWN row `DELIVERED` |
| `healthy` | all three pass; incident resolves; RECOVERED in the feed | a round with 0 failures; `incident.resolvedAt` ≥ modeSince; a feed RECOVERED row `DELIVERED`. With no incident open: "nothing to recover" |
| `slow:1500` | every region about 1.5 s slower; verdict stays UP | `totalMs` ≥ 1,500 in all three regions of a round; an UP round |
| `flaky:30` | now and then one city fails; no incident | after 6 rounds: the count of single-region failures; no incident |
| `tls_expired` | `TLS_EXPIRED` everywhere; incident with the diagnosis; alert | all three regions `errorClass` `TLS_EXPIRED`; incident; summary shown; feed DOWN `DELIVERED` |

- The exhibit's live cells come from `useLive([chaosMonitorId])` updates plus `DemoState.rounds`; the ledger from `observe`.

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `expectedSteps covers every mode` | Each `PanelMode` has at least two steps; no mode has both `incident` and `no_incident` |
| `down_region observed` | Rounds after `modeSince`: sin fails ×3, DEGRADED ×3, no incident, empty feed → all four steps done, with the round times; the "false alarm" note is present |
| `down_all observed` | Round 1 all fail DOWN, round 2 DOWN, incident OPEN, feed DOWN `PENDING` → the alert step is not done; with `DELIVERED` it is, at `deliveredAt` |
| `rounds before the click don't count` | A DOWN round 1 s before `modeSince` leaves "verdict DOWN" open |
| `restore with nothing open` | `healthy`, no incident → the resolve step reads "nothing to recover" and counts as done |
| `the switchboard respects the limits` | After a click, every mode button is disabled until `limits.nextClickAt` (fake timers), with a countdown; 429 `CHAOS_HOURLY_LIMIT` shows "30 clicks an hour; try again at hh:mm" |
| `busy fast lane` | `fastLane: false` → "Demo is busy: results in up to 20 s" |
| `the exhibit draws rounds as cells` | 4 rounds → 4 columns; a failed region's cell has the `fail` class, a DEGRADED verdict `deg`; the newest column is marked by the playhead |
| `reduced motion shows a still frame` | With `prefers-reduced-motion`, no animation runs and the latest state is drawn |
| `polling stops after the scenario` | At `modeSince` + 91 s, the refetch interval is back to 60 s |
| `demo feed` | Rows newest first with event, status and time; a link to `VITE_DEMO_DISCORD_INVITE` when set; no monitor name a guest typed (the API never sends one) |
| `try it goes to the dashboard` | Without a typed URL → navigates to `/app`; with one → `/app/monitors/new` with the URL filled in (M3 behaviour) |
| `members see no break-it` | A member's dashboard (`GET /demo` 404) has no BreakIt or DemoFeed |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm test -w @keepalive/web`. Expected: FAIL.

- [ ] **Step 3: Implement** the exhibit and feed from the approved draft, with `useExhibitMotion`.

- [ ] **Step 4: Run the tests and see them pass.** Run: `npm test -w @keepalive/web && npm run build -w @keepalive/web`. Then by hand on the local stack (after Task 13's compose changes, or against MSW in `npm run dev`): screenshots at 1280 and 360 px against the draft.

- [ ] **Step 5: Update the docs.** Spec 5.1 and 5.2: the panel as built, the scenarios table, and that "Try it" lands on the dashboard (D66).

- [ ] **Step 6: Commit**

```bash
git add apps/web tests/browser/try-it.spec.ts docs/PRODUCT_SPEC.md
git commit -m "feat(web): guest dashboard with the break-it exhibit, expected and observed ledger, and the demo feed"
```

---

### Task 13: Local stack and end-to-end tests

**Depends on:** Tasks 2–9, 11, 12.

**Files:**
- Create:
  - `tests/hooksink/{main.go,main_test.go,Dockerfile}` (D68)
  - `tests/e2e/alerts.test.ts`, `tests/e2e/hooks.ts`
  - `tests/browser/break-it.spec.ts`
- Modify:
  - `infra/compose/docker-compose.dev.yml` (below)
  - `package.json`: `dev:stack` and `dev:stack:down` list `notifier chaos-target hooksink`.
  - `.github/workflows/ci.yml`: the `e2e` job's stack logs include the new services.

**Compose (dev, profile `stack`):**
- `notifier`: image `keepalive-api:dev`, `command: ["node", "apps/api/dist/src/notifier/main.js"]`, networks `default` and `targets`. Env: `DATABASE_URL` as `ka_notifier_svc:dev_notifier`, `REDIS_URL`, `KA_ENC_KEYS`, `KA_LINK_SECRET`, `KA_WEB_URL=http://localhost:5173`, `KA_DEMO_DISCORD_WEBHOOK_URL=http://hooksink:8090/discord`, `KA_RESEND_API_URL=http://hooksink:8090/resend`, `KA_RESEND_API_KEY=dev`, `KA_EMAIL_FROM=Keepalive <alerts@localhost>`, `KA_SSRF_ALLOW_CIDRS=10.213.99.0/24`.
- `chaos-target`: image `keepalive-go:dev`, entrypoint `/usr/local/bin/chaos-target`, networks `default` (Redis) and `targets`, `KA_CHAOS_TLS_HOSTS=chaos-target`, healthcheck `["CMD", "/usr/local/bin/chaos-target", "--healthcheck"]`.
- `hooksink`: built from `tests/hooksink/Dockerfile`, network `targets`, ports `4599:8090`.
- `api` gains `KA_LINK_SECRET`, `KA_WEB_URL`, `KA_DEMO_TARGET_URL=http://chaos-target:8080`, `KA_DEMO_EXPIRED_URL=https://chaos-target:8443`, `KA_DEMO_PUBLIC_URL=http://target/`.
- `scheduler-a/b` gain `KA_POLITENESS_EXEMPT_HOSTS=chaos-target`.

**hooksink:** `POST|PUT /<any path>` → records `{path, headers, body, at}` and answers 200 `{"id":"<n>"}` (Discord with `wait=true` and Resend both accept that); a path starting `/fail/` answers 500. `GET /_requests?path=/discord` → JSON array; `DELETE /_requests` clears.

- [ ] **Step 1: Write the failing tests**

`tests/e2e/alerts.test.ts` (against `dev:stack`; `hooks.ts` wraps the sink at `http://localhost:4599`):

| Test | Asserts |
|---|---|
| `down_region: DEGRADED and no alert` | Guest → `GET /demo` → `POST /demo/chaos down_region:sin`. Within 30 s, 3 rounds of the chaos monitor with `sin` failing and verdict DEGRADED. 30 s more: no incident for it, no outbox row, the sink's `/discord` got nothing |
| `down_all: exactly one alert per channel` | Wait 5 s, `down_all`. Within 45 s an OPEN incident with summary starting `Down in all 3 regions with HTTP_5XX`. The sink got **one** DOWN on `/discord`. 30 s later still one; `outbox` has one DOWN row for the feed channel, `alert_deliveries` one success |
| `restore: exactly one RECOVERED` | `healthy` → within 45 s the incident is RESOLVED, and `/discord` got one RECOVERED; 30 s later still one |
| `member channels each get one alert` | A member with a WEBHOOK channel (`http://hooksink:8090/webhook`) and an EMAIL channel (verified through its link from the sink's `/resend/emails` body), both with policies on a monitor at `http://chaos-target:8080/t/<uuid>`. `SET ka:chaos:<uuid> down_all` through `compose exec redis`. Within 60 s: exactly one request on `/webhook` (signature verifies with the secret from create) and one DOWN email on `/resend/emails` with `Idempotency-Key`. `DEL` the key → one RECOVERED each |
| `tls_expired gives TLS_EXPIRED and a diagnosis` | Guest `tls_expired` → within 45 s all regions' latest `errorClass` is `TLS_EXPIRED` and the incident summary mentions "certificate has expired"; `healthy` restores the target |
| `the notifier recovers from a crash` | Pause `/discord` answers with `/fail/` semantics (route the demo URL to `/fail/discord` via a `hooksink` toggle), trigger `down_all`, see a retry scheduled, restore the sink, `docker compose restart notifier` → the alert is delivered once |

`tests/browser/break-it.spec.ts` (desktop and phone):
1. Open `/`, click "Try it" → `/app` shows the break-it exhibit and the demo feed.
2. Click "Fail everywhere". Expect the ledger's steps "all three fail", "verdict DOWN", "incident opens" and "one alert in the feed" each marked done within 60 s, and a DOWN line in the demo feed.
3. Wait for the switchboard to re-enable, click "Restore". Expect "incident resolves" and "RECOVERED" within 60 s.
4. On every page, `scrollWidth <= innerWidth`. Locally, delete the guest afterwards (`deleteUser`).

- [ ] **Step 2: Run them and watch them fail** (before the compose changes). Run: `npm run dev:stack && npm run test:e2e -- alerts`. Expected: FAIL.

- [ ] **Step 3: Implement** the compose changes, `hooksink` and the helpers.

- [ ] **Step 4: Run them and see them pass.** Run: `npm run dev:stack && npm run test:e2e && npm run build -w @keepalive/web && npm run test:browser`. Expected: every e2e test passes, including M2's; 8 browser tests pass (M3's 2 tests plus `break-it`, each on desktop and phone).

- [ ] **Step 5: Commit**

```bash
git add tests infra/compose/docker-compose.dev.yml package.json .github/workflows/ci.yml
git commit -m "test(e2e): down_region never alerts, down_all alerts once per channel, and the break-it path in a browser"
```

---

### Task 14: Production: compose, Caddy, deploy, nightly, operator alerts

**Depends on:** Tasks 3 and 6 (the entrypoints exist).

**Files:**
- Modify:
  - `infra/compose/{docker-compose.prod.yml,Caddyfile,prod.env.example}`
  - `tests/infra/{compose.test.ts,caddy.test.ts}`
  - `infra/observability/{alerts.yaml,alerts.test.yaml}`
  - `.github/workflows/deploy.yml` (smoke test), `.github/workflows/nightly.yml` (break-it)

**Interfaces:**
- **Compose** (shared settings as M3: `x-logging`, `restart: unless-stopped`, `OTEL_EXPORTER_OTLP_ENDPOINT`):
  - `notifier`: `ghcr.io/amh1k/keepalive-api:${KA_IMAGE_TAG}`, `command: ["node", "apps/api/dist/src/notifier/main.js"]`, `NODE_ENV=production`, `DATABASE_URL` as `ka_notifier_svc` with `application_name=notifier`, `REDIS_URL`, `KA_ENC_KEYS`, `KA_LINK_SECRET`, `KA_WEB_URL`, `KA_RESEND_API_KEY`, `KA_EMAIL_FROM`, `KA_EMAIL_DAILY_CAP`, `KA_DEMO_DISCORD_WEBHOOK_URL`. Depends on db and redis healthy. No ports.
  - `chaos-target`: `ghcr.io/amh1k/keepalive-go:${KA_IMAGE_TAG}`, entrypoint `/usr/local/bin/chaos-target`, `REDIS_URL`, `KA_CHAOS_TLS_HOSTS=expired.target.${KA_DOMAIN}`, ports `["127.0.0.1:3100:8080", "8443:8443"]` (D57), healthcheck with `--healthcheck`.
  - `api` gains `KA_LINK_SECRET`, `KA_WEB_URL`, `KA_DEMO_TARGET_URL`, `KA_DEMO_EXPIRED_URL`, `KA_MAX_DEMO_SESSIONS`, `KA_FAST_LANE_MONTHLY_CAP`.
  - `scheduler-a/b` gain `KA_POLITENESS_EXEMPT_HOSTS`, `KA_FAST_LANE_MONTHLY_CAP`.
- **Caddyfile:** a site `target.{$KA_DOMAIN}` with the same Origin CA `tls` line and `reverse_proxy 127.0.0.1:3100 { header_up X-Forwarded-For {client_ip} }`.
- **deploy.yml, `vm` job:** after the API smoke test, `curl -fsS --retry 10 --retry-delay 3 https://target.${KA_DOMAIN}/healthz` and `curl -fsSk https://expired.target.${KA_DOMAIN}:8443/healthz`.
- **nightly.yml:** the run covers `break-it.spec.ts` as well (it already runs every browser test). Add `KA_BROWSER_SKIP_CLEANUP=1` (no database access in production; the guest expires on its own).
- **Alerts** (`severity: page`):

| Alert | Expression | For |
|---|---|---|
| `OutboxBacklog` | `sum(outbox_pending{status=~"PENDING\|SENDING"}) > 50` | 10m |
| `NotifierMissing` | `absent(outbox_pending)` | 5m |

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `only caddy and the expired-TLS port face the internet` (replaces M3's `only caddy faces the internet`) | Caddy is host network; `api` publishes only `127.0.0.1:3000`; `chaos-target` publishes exactly `127.0.0.1:3100→8080` and `0.0.0.0:8443→8443`; no other service has `ports` |
| `each service uses its own login` (extended) | `notifier`'s `DATABASE_URL` user is `ka_notifier_svc` |
| `images are pinned` (extended) | `notifier` and `chaos-target` images end in `:sha-test` |
| `the notifier and the API get the M4 settings` | `KA_LINK_SECRET` set on both; `KA_WEB_URL` = `https://v2.example.org`; `KA_DEMO_TARGET_URL` = `https://target.example.org`; `KA_DEMO_EXPIRED_URL` = `https://expired.target.example.org:8443`; no service sets `KA_SSRF_ALLOW_CIDRS` |
| `schedulers exempt only the demo hosts` | `KA_POLITENESS_EXEMPT_HOSTS` = `target.example.org,expired.target.example.org` on both |
| `long-running services restart` (extended) | `notifier` and `chaos-target` have `restart: unless-stopped` and the logging options |
| `caddy proxies the target host` (`caddy adapt`) | A route for host `target.example.org` to `127.0.0.1:3100`, with the Origin CA files |
| promtool `OutboxBacklog` | 60 PENDING for 11m → firing; 40 → nothing |
| promtool `NotifierMissing` | No `outbox_pending` series for 6m → firing; present → nothing |

- [ ] **Step 2: Run them and watch them fail.** Run: `npm run test:infra -- compose caddy && docker run --rm -v "$PWD/infra/observability:/w" --entrypoint promtool prom/prometheus:v3.17.0 test rules /w/alerts.test.yaml`. Expected: FAIL.

- [ ] **Step 3: Implement** the changes above. `prod.env.example` documents each new variable with how to make it.

- [ ] **Step 4: Run them and see them pass.** The same commands plus `promtool check rules` and `docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:1.7.12 -color`. Expected: PASS, no actionlint findings.

- [ ] **Step 5: Update the docs.**
  - Spec 12.2 "As built" and ARCHITECTURE 8: `notifier`, `chaos-target`, the target hostnames and the 8443 exception (D57).
  - Spec 10.3: the two new alerts.

- [ ] **Step 6: Commit**

```bash
git add infra tests/infra .github/workflows docs
git commit -m "feat(infra): notifier and chaos target in production, target host on Caddy, outbox alerts"
```

---

### Task 15: Go live

A checklist run with the user. The user does the steps that need their accounts.

- [ ] **Step 1: Accounts** (user). Create everything in "Accounts, settings and secret names": Resend with the DNS records (wait until Resend shows the domain verified), the Discord server, channel, webhook and invite, the Slack webhook.

- [ ] **Step 2: Settings** (user).
  1. Add the new rows to `/opt/keepalive/.env` (mode 600).
  2. Cloudflare DNS: `target` proxied, `expired.target` DNS-only. Bot Fight Mode off (or the WAF skip rule).
  3. Oracle VCN: ingress TCP 8443.
  4. Pages env `VITE_DEMO_DISCORD_INVITE`; trigger a Pages rebuild.

- [ ] **Step 3: Deploy.** Merge the M4 PR into `v2`. CI runs, then `deploy`. Expected: the smoke tests reach `api-v2`, `target` and `expired.target:8443`; `docker compose -p keepalive ps` shows `notifier` and `chaos-target` running.

- [ ] **Step 4: Channels work.** In the app, as a member: create a Slack channel (the test webhook), a Discord channel (a second webhook on the test server), an email channel (confirm the link that arrives), and a webhook channel (a `webhook.site` URL). "Send test" on each → each shows "Delivered"; the webhook's signature verifies with the shown secret.

- [ ] **Step 5: Done when, guest path** (laptop, then phone on mobile data).
  1. Open `https://v2.<domain>`, click "Try it" → the dashboard shows three demo monitors, the break-it exhibit and the demo feed, within 10 s of the click.
  2. Add a real URL → results from three regions in under 10 s (M3 still holds).
  3. "Fail in one region" (Singapore) → Singapore red, verdict DEGRADED, the ledger marks "no incident" and "no alert" after 3 rounds, and `#demo-alerts` gets nothing.
  4. "Fail everywhere" → DOWN, incident opens with "Down in all 3 regions with HTTP_5XX…", one DOWN in the demo feed and **one** message in `#demo-alerts`.
  5. "Restore" → RECOVERED, incident resolved, one RECOVERED in each.
  6. "Break TLS" → `TLS_EXPIRED` and the diagnosis "The TLS certificate has expired…"; then "Restore".
  7. The whole path takes under 2 minutes.

- [ ] **Step 6: Done when, member channels.**
  1. As the member of Step 4, create a monitor on `https://target.<domain>/t/<a new uuid>` with policies to all four channels.
  2. On the VM: `docker compose -p keepalive exec redis redis-cli SET ka:chaos:<uuid> down_all EX 900` (with `REDISCLI_AUTH`).
  3. Expected: one incident, and exactly one DOWN on Slack, Discord, email and the webhook. Check in SQL: `SELECT channel_id, event_type, count(*) FROM outbox WHERE incident_id = '<id>' GROUP BY 1, 2` gives 1 per row, and `alert_deliveries` has one success per key.
  4. Click "Acknowledge" in the Slack message → the web page, then "Acknowledge incident" → the incident page shows `ACKNOWLEDGED` "from a link".
  5. `DEL ka:chaos:<uuid>` → exactly one RECOVERED per channel. Delete the monitor.

- [ ] **Step 7: Telemetry.** In Grafana Explore, `alert_delivery_ms` and `outbox_pending` return data with `service_name="notifier"`; the `OutboxBacklog` and `NotifierMissing` expressions evaluate; `fast_lane_rounds_total{kind="break_it"}` moved during Step 5. Notifier logs show `trace_id`s matching the evaluator's `verdict changed` lines.

- [ ] **Step 8: Nightly.** Run Nightly with `workflow_dispatch` on `v2` → the M3 tests and `break-it` pass against production.

---

## Milestone check (M4 "done when")

Run from a fresh clone of `feat/m4`:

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

(with the four `KA_TEST_*` variables of Global Constraints exported.)

Expected:
- Every Go, API, notifier, web, OpenTofu, infra and promtool test passes; generated code is unchanged.
- Locally: `down_region` gives DEGRADED and no alert; `down_all` gives exactly one alert per channel (demo feed, webhook, email); restore gives one RECOVERED each; the break-it path passes on desktop and phone.
- The M2 failover test and the M3 "Try it" tests still pass.
- CI is green on the PR: `node`, `go`, `proto`, `infra` and `e2e`.
- After merge, Task 15 is complete: the guest path and the member-channel check passed on the live site, and Nightly passed against production.

Then:
- Open the PR into `v2`, with a body that has no attribution lines.
- Give the plain-language walkthrough of what was built: the outbox and why alerts survive crashes, the lease and why a duplicate is possible but rare, the chaos target and the honest flaky mode, and the break-it limits.
