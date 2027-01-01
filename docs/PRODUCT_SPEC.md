# Keepalive v2: Product and Technical Specification

> **Status:** Draft for review (2026-12-08; revised for a ~$1–2/month budget, then for Redis messaging with separate scheduler and evaluator services). Nothing here is built yet.
> **Author:** drafted with Claude from the current codebase (commit `4d5d642`) and the direction agreed in conversation.
> **How to read this:** Sections 1–3 say *what* and *why*. Sections 4–11 say *how*. Section 12 covers hosting and cost. Sections 13–14 give the build order. Section 15 lists the decisions still open for you. Items marked **[Proposal]** are my calls that you have not confirmed yet. Correct anything that's wrong.

---

## Table of contents

1. [Intent](#1-intent)
2. [Product: niche, users and positioning](#2-product-niche-users-and-positioning)
3. [Goals, non-goals and anti-goals](#3-goals-non-goals-and-anti-goals)
4. [Feature specification](#4-feature-specification)
5. [The recruiter demo experience](#5-the-recruiter-demo-experience)
6. [System architecture](#6-system-architecture)
7. [Messaging: Redis Streams, Redis pub/sub and a Postgres outbox](#7-messaging-redis-streams-redis-pubsub-and-a-postgres-outbox)
8. [Core algorithms](#8-core-algorithms)
9. [Data model](#9-data-model)
10. [Observability](#10-observability)
11. [Security and abuse prevention](#11-security-and-abuse-prevention)
12. [Hosting and cost](#12-hosting-and-cost)
13. [Testing, load testing and chaos testing](#13-testing-load-testing-and-chaos-testing)
14. [Phased roadmap with acceptance criteria](#14-phased-roadmap-with-acceptance-criteria)
15. [Open decisions for you](#15-open-decisions-for-you)
16. [Appendix: glossary, message schemas, repo layout](#16-appendix)

---

## 1. Intent

### Why this project exists

1. **To show technical depth.** It should exercise distributed systems, streaming, time-series storage, statistics and observability, with each piece earning its place.
2. **To be a real product.** It should have a specific niche and a real use case, not be a technical demo whose only output is load-test charts.
3. **To be usable by a recruiter in 2 minutes**, with no signup and no setup. They should see the hard engineering *working*, not read about it.

### The one-sentence pitch

> **Keepalive is uptime monitoring for small teams that never cries wolf: every alert is confirmed from several regions, and every alert says *why* it fired.**

### What makes it technically impressive (and why each part is needed)

| Product promise | The hard engineering behind it |
|---|---|
| "Never cries wolf" | Multi-region probes plus **quorum agreement** under late, missing and conflicting reports |
| "Tells you why" | Per-phase timing (DNS / TCP / TLS / first byte), **error classification**, **cross-monitor incident correlation** |
| "Live" | Results flowing through a **Redis Stream** (acked, crash-safe) to the evaluator, then pushed via **Redis pub/sub** to the browser over **Server-Sent Events** |
| "Checks on time, always" | **Leader-elected scheduler and evaluator** (Postgres advisory locks), each with a hot standby; measured schedule drift |
| "Months of history, fast charts" | **TimescaleDB** hypertables, continuous aggregates, compression and retention |
| "Spots slowdowns" | Online **EWMA** anomaly detection plus **CUSUM** changepoint detection, correlated with deploys |
| "Alerts are never lost or doubled" | **Transactional outbox** in Postgres, `SKIP LOCKED` workers, idempotent delivery, retries with backoff, dead-letter state |
| "Prove it" | **OpenTelemetry** traces across every service, public live SLOs, and a **ground-truth accuracy meter** (section 8.7) |

---

## 2. Product: niche, users and positioning

### 2.1 Niche **[Proposal: confirm in section 15, D1]**

**Indie developers and small SaaS teams (1–10 engineers)** who:

- run production apps on cheap or free hosting (Render, Fly.io, Railway, a single VPS, serverless),
- can't justify Datadog or a paid PagerDuty tier,
- have been burned by **false alarms** from single-location uptime checkers,
- want a **public status page** for their users without paying for one,
- run **cron jobs and background workers** that fail silently.

**Why this niche works for you:**
- It's real. These people exist in large numbers and talk about this pain openly.
- The features they need (false-alarm-free alerts, "why is it down", cold-start detection, heartbeats) **are** the hard technical problems. The product and the engineering pull in the same direction.
- You are one of these users, which makes it easy to talk about authentically in interviews.

### 2.2 Personas

| Persona | Situation | What they need from Keepalive |
|---|---|---|
| **Sam, solo indie hacker** | One SaaS on Render plus a Postgres; 300 paying users | Alerts only when it's *really* down; a status page; knowing whether a slow response was a cold start |
| **Priya, CTO of a 6-person startup** | API, web app, 4 cron jobs, deploys 10×/day | Heartbeat monitoring for crons; "did my deploy cause this slowdown?"; Slack alerts with escalation |
| **Recruiter or hiring engineer** | 2 minutes, curious | See it work live; break something and watch it react; see the architecture with real numbers |

### 2.3 Differentiators vs existing tools

Prior art: UptimeRobot, Better Stack, Uptime Kuma (self-hosted), Checkly, Pingdom.

| Feature | Typical free uptime tool | Keepalive |
|---|---|---|
| Check locations | 1, or several without agreement logic | 3 regions with **quorum verdicts** |
| Alert content | "Your site is down" | "TLS handshake timeout from eu-central and us-east since 14:02; DNS and TCP healthy; started 3 min after deploy `a1b2c3`" |
| Timing breakdown | Total latency | DNS / connect / TLS / TTFB / total, per region |
| Cold starts | Shown as random latency spikes | **Detected and labelled** as cold starts |
| Deploy awareness | None | Deploy markers on charts; regressions linked to deploys |
| Grouping | 1 alert per monitor | Related failures **grouped into one incident** |
| Transparency | Opaque | Public live page showing the monitor's *own* SLOs and accuracy |

### 2.4 Product name
Keep **Keepalive**. The existing README branding (KA) stays.

---

## 3. Goals, non-goals and anti-goals

### Goals
- **G1.** A recruiter can open one link and, within 2 minutes and with no signup, see multi-region checks, a live chart, a quorum decision, an incident, an alert and the architecture page.
- **G2.** A real user can sign up and monitor their production app, cron jobs and status page for free, reliably, for months.
- **G3.** **No false alerts from a single-region failure.** Measured continuously by the accuracy meter (section 8.7).
- **G4.** Every service is traced end to end. Public SLOs are shown live.
- **G5.** Runs on **≤ ~$2/month** total (in practice only the domain name costs money; everything else uses free tiers; section 12).
- **G6.** Every major design choice has a short written rationale in `docs/adr/` (Architecture Decision Records). These are interview material.

### Non-goals (deliberately out of scope)
- Writing our own queue or message broker. **We use Redis Streams and a Postgres outbox for messages that must not be lost, and Redis pub/sub for those that may** (section 7). No Kafka, Redpanda or NATS in v2.
- Writing our own time-series database engine. **We use TimescaleDB.**
- Full APM / log aggregation for customers (Datadog territory).
- Browser-based multi-step checks (Playwright) in v2. Listed as a stretch goal (section 14, phase 7).
- Kubernetes. Docker Compose plus small VMs is enough and cheaper; k8s would add cost and operations work without adding product value. *(Possible later ADR: "Why not Kubernetes".)*
- Billing and paid plans. The product is free; the limits (section 4.10) protect the infrastructure.
- Mobile apps.

### Anti-goals (would count as failure even if everything "works")
- **A1.** The demo needs a signup, a video or a README to understand.
- **A2.** Complexity that doesn't serve a visible product behaviour. Every component must map to a row in the table in section 1.
- **A3.** The demo can be abused to attack third-party sites (DDoS amplification), or to reach internal networks (SSRF).
- **A4.** The public demo is down when a recruiter clicks it. A monitoring product that is down is worse than no project.
- **A5.** The bill grows without control. Hard caps and alerts on spend are required.
- **A6.** Code the author can't explain. The ADRs and the architecture page must be understood, not only generated.

---

## 4. Feature specification

Each feature lists: **what the user sees**, **behaviour rules**, and **the engineering behind it**.

### 4.1 Monitor types

| Type | What it checks | Up when |
|---|---|---|
| **HTTP(S)** | Request to a URL | Expected status (default 200–399), optional keyword present or absent, optional max latency |
| **Keyword** | HTTP plus body text | Body contains (or does not contain) a string. Only the first 64 KB is read |
| **TCP port** | TCP connect to `host:port` (IPv6: `[address]:port`). Nothing is sent or read | Connect succeeds within the timeout |
| **Heartbeat (cron)** | *Your* job calls *us* | A ping arrives at least every `period + grace` |
| **TLS certificate** | TLS handshake with `host:port` (443 if left out). No STARTTLS | Handshake succeeds, certificate valid and trusted for the host. A certificate that expires soon sends a warning and stays up |

**Configurable per monitor:** name, target, method (GET/HEAD/POST), headers (encrypted at rest), body (POST), expected status ranges, keyword, timeout (1–30 s), interval (30 s–1 h; guests ≥ 60 s), regions (subset of available ones), quorum (default: majority), failure threshold (consecutive failed **rounds**, default 2), tags, paused flag.

**Behaviour rules**
- Redirects are **not** followed by default (keeps the SSRF guarantee). An option "follow up to 3 redirects" re-validates each hop against the SSRF rules and refuses a hop to port 25.
- Each probe request sends `User-Agent: KeepaliveBot/2 (+https://<domain>/bot)` and `X-Keepalive-Region: <region>`, so users can recognise or allowlist our traffic.
- **Bot page (D30):** `KA_BOT_URL` is `https://<domain>/bot`, a static page of the web app. It says what the bot is, that it runs from `fra`, `iad` and `sin`, how often it calls, and how a site owner asks for exclusion: the host is added to the target denylist (D34), so new monitors for it are refused and existing ones are paused.
- Response bodies are never stored, only the keyword verdict and the first 512 bytes of error bodies (truncated, for diagnosis).
- TCP and TLS monitors need an account and `KA_PORT_CHECKS=on` (403 `GUEST_NOT_ALLOWED`, `TYPE_NOT_AVAILABLE`). They have no HTTP fields and no max latency. The target is stored in lower case with its port. A monitor's type can't be changed. With the switch off, existing ones keep running but can't get a new target.

### 4.2 Multi-region checks with quorum
**What the user sees:** a row of region chips per monitor (🟢 fra 🟢 iad 🔴 sin), with a monitor-level verdict: **UP / DEGRADED / DOWN**.

- **DEGRADED** means some regions fail but not enough for quorum. Shown, but *no page is sent* (configurable).
- Alerts fire only on DOWN (after the failure threshold of consecutive rounds is reached).
- Each check run across all regions is one **round**. Section 8.1 has the full algorithm.

### 4.3 "Why is it down?": diagnostics
Every check result records **phase timings** (DNS, TCP connect, TLS handshake, time to first byte, total) and an **error class**:

| Error class | Detected by |
|---|---|
| `DNS_NXDOMAIN`, `DNS_SERVFAIL`, `DNS_TIMEOUT` | Resolver error |
| `TCP_REFUSED`, `TCP_TIMEOUT`, `TCP_RESET` | Dial errors |
| `TLS_HANDSHAKE`, `TLS_EXPIRED`, `TLS_UNTRUSTED`, `TLS_HOSTNAME` | TLS errors and certificate validation |
| `HTTP_5XX`, `HTTP_4XX`, `HTTP_UNEXPECTED_STATUS` | Status rules |
| `TOO_MANY_REDIRECTS` | More than 3 redirects (only when following redirects is on) |
| `TIMEOUT_TTFB`, `TIMEOUT_BODY` | Timeout, with the phase it happened in |
| `LATENCY_EXCEEDED` | Answered correctly, but slower than the monitor's max latency |
| `KEYWORD_MISSING`, `KEYWORD_PRESENT` | Body rules |
| `BLOCKED_UNSAFE_TARGET` | SSRF guard |
| `PROBE_UNAVAILABLE`, `HEARTBEAT_MISSED`, `HEARTBEAT_FAILED` | Set by the scheduler, not a probe: the probe call failed (never a vote), no cron job ping before the deadline, or a `/fail` ping |
| `UNKNOWN_ERROR` | Any other failure the probe cannot place in a class above. Every failed result carries a class |

When redirects are followed, the phase timings and the resolved IP are those of the final hop.

The probe decides whether a check is up from every rule of its monitor (status ranges, keyword, max latency), so the evaluator only counts votes.

**Incident page shows:**
- a **phase waterfall per region** (horizontal bars: DNS | TCP | TLS | TTFB),
- a **plain-English summary** generated from rules (not an LLM, D51), written once by the evaluator into `incidents.summary` and every alert: *"Failing from 2 of 3 regions (fra, iad) with TLS_HANDSHAKE. DNS and TCP connect work, so the server is reachable, but the TLS handshake fails."* The first sentence is "Down in all M regions with CLASS." or "Failing from N of M regions (list) with CLASS."; the second is fixed per error-class family (DNS_*, TCP_REFUSED, TCP_TIMEOUT, TCP_RESET, TLS_HANDSHAKE, TLS_EXPIRED, TLS_UNTRUSTED, TLS_HOSTNAME, HTTP_5XX, HTTP_4XX/HTTP_UNEXPECTED_STATUS, TIMEOUT_TTFB, TIMEOUT_BODY, LATENCY_EXCEEDED, KEYWORD_MISSING, KEYWORD_PRESENT; other classes get none). A recovery reads *"Recovered after 3 min 10 s. It was failing with HTTP_5XX."* A cron job's incident reads *"No ping by 03:05 UTC. The job may not have run, or it stopped before the ping."* or *"The job reported a failure at 03:01 UTC."* Its recovery reads *"Pinged again at 03:41 UTC, after 36 minutes."* or *"The job succeeded at 04:01 UTC."*, by the class that opened the incident.
- the resolved IP addresses per region (useful for spotting a CDN or anycast problem),
- correlated events (section 4.6): deploys, other monitors failing at the same time, a cert change.

### 4.4 Incidents
- **Lifecycle:** `OPEN → (ACKNOWLEDGED) → RESOLVED`. Opened by the evaluator when the threshold is crossed; resolved automatically after `recoveryThreshold` (default 2) consecutive UP rounds; can be acknowledged from the UI or straight from Slack/Discord via a signed link.
- **Timeline:** an append-only list of events: opened, region verdicts changed, alert sent (per channel, with delivery status), acknowledged, note added, deploy detected, resolved. Shown as a vertical timeline.
- **Grouping:** related monitor failures attach to one *incident group* (section 8.4), so the user sees "3 monitors affected, likely common cause: same IP / ASN 13335 (Cloudflare)".
- **Metrics per incident:** time to detect (first failed check → opened; the site may have broken any time after the last good check, so the page shows that one too), time to acknowledge, duration.
- **API (M4):** `GET /api/v2/incidents?status=open|all&monitorId=&limit=` (own incidents, newest first; `open` includes acknowledged), `GET /api/v2/incidents/:id` (the timeline from `incident_events`, oldest first, with `actor` `system`, `user` or `link`, plus the incident's alerts with channel names and delivery status, and `suspectedDeploy`, or null), `POST /api/v2/incidents/:id/ack`.
- **Acknowledging (D63):** a conditional update (`WHERE status = 'OPEN'`) plus an `ACKNOWLEDGED` event in one transaction. Acknowledging an incident that is already acknowledged or resolved answers 200 with its current state and writes nothing; an acknowledged incident still resolves on its own.
- **Ack links (D54):** alerts carry `https://<domain>/ack/<token>`, a 7-day HMAC-signed link for that incident only. The link opens a web page; `GET /api/v2/ack/:token` only shows the monitor name, status, opened time and summary (chat apps prefetch links), and the page's button sends `POST /api/v2/ack/:token`, which acknowledges with no user (`data.via = "link"`). Bad tokens are 400 `LINK_INVALID`, expired ones 410 `LINK_EXPIRED`; the routes allow 20 requests per 15 minutes per IP.

### 4.5 Latency intelligence
- **Anomaly:** a check much slower than the recent pattern for *that region* (EWMA, section 8.2). Shown as a dot on the chart; optional notification (off by default, so we don't cry wolf).
- **Regression:** a *sustained* shift in latency (CUSUM, section 8.3). Shown as a band on the chart: *"p50 latency rose 180 ms → 420 ms at 14:05, 2 minutes after deploy `a1b2c3`."*
- **Cold-start detection:** for monitors flagged "may sleep" (or detected automatically), a slow first request after an idle gap is labelled **cold start** instead of anomaly (section 8.5). This matters to the niche: people on free hosting tiers see these constantly.

### 4.6 Deploy awareness
- **Generic deploy webhook:** `POST /api/v2/deploys` with `Authorization: Bearer ka_…` and `{ service, version, commit?, url? }`. A one-line `curl` goes in any CI pipeline. It answers 201, or 200 when the service's newest deploy is the same version and commit and at most 10 minutes old, with `linkedMonitors`. 60 requests an hour per token.
- **API tokens:** a member can have 5. A token is shown once and can be revoked at any time. It has one scope, chosen when it is made: `deploys:write` (the default) reports deploys, `read` reads through the MCP server (section 4.13). Neither can do the other. A password reset doesn't revoke tokens; the page and the mail afterwards say how many still work and how many can read. While `KA_MCP` is off, tokens with `read` open nothing and aren't counted there; they work again when it is switched on. Apps connected through the browser (section 4.13) are not tokens of this kind: a reset ends them.
- **Linking:** a monitor of any type, cron jobs included, names up to 5 services whose deploys belong to it.
- **GitHub integration [Proposal, phase 6]:** a GitHub webhook on `deployment_status` or `push` to the default branch.
- Deploys show as vertical markers on every chart of the linked monitors. Regressions and incidents within a configurable window (default 15 min) after a deploy are tagged "possibly caused by deploy X".

### 4.7 Heartbeat (cron) monitoring
- Each heartbeat monitor gets a secret URL: `https://<domain>/hb/<token>` (GET, HEAD or POST; also `/hb/<token>/start` and `/hb/<token>/fail` to track run duration and explicit failures). The URL is shown once and can be replaced; the old one stops at once. 60 pings per 5 minutes per URL.
- Settings: a period (1 minute to 30 days), or a cron expression with a time zone, plus a grace period. An expression has five fields; Sunday is 0, not 7; `L`, `@daily` and `TZ=` are not accepted, and it must run at least once every 366 days. The scheduler reads it and stores the next expected run or an error. With an error there is no deadline and no missed-run alert, but pings are still recorded.
- With a cron expression, the grace must be longer than the job runs: the job pings at its end, and a schedule only knows its start. A ping up to one minute early counts as that run. An hourly job isn't checked during the repeated hour in autumn, and a job in the skipped hour in spring isn't checked that day.
- The scheduler keeps a **deadline** per heartbeat. A missed deadline is a failed round (no multi-region quorum: heartbeats are single-source by nature).
- **When our own service was down around a deadline** the run is "Not judged" at first. If the next deadline is an hour or more away, the run is judged again: after half the time to the next deadline, at most 1 hour, in which our ping address worked without a break. If there is still no ping, the run is reported as missed: "No ping by 03:05 UTC. We couldn't receive pings around that time, so one may have been lost. None has come since." A ping ends this. If no such stretch comes before the next deadline, the run stays "Not judged". Jobs that run more often than hourly are judged at their next deadline only. The cost: a job that did run, but whose only ping was lost in our outage, gets one wrong alert.
- A reported failure is sent even when a success follows before the scheduler reads it: both are reported, in order.
- Shows: last ping, run durations (start→success), missed runs.

### 4.8 Notifications
| Channel | Phase | Notes |
|---|---|---|
| Discord webhook | 1 (fix the existing one) | Correct DOWN / RECOVERED / DEGRADED / ANOMALY layouts |
| Slack incoming webhook | 3 | Block Kit message with an "Acknowledge" button (signed link) |
| Email | 3 | Through a transactional email API with a free tier (e.g. Resend or Postmark; **verify current free limits**) |
| Generic webhook | 3 | JSON body, **HMAC-SHA256 signature header**, retries; the delivery log is visible to the user |
| Telegram | stretch | Easy, popular with indie devs |

**Rules:**
- **Notification policy per monitor:** which channels, which events (DOWN, RECOVERED, DEGRADED, regression, cert expiry), quiet hours, and a **re-notify interval** while still down (default: none).
- **Escalation [phase 6]:** if not acknowledged within N minutes, notify the next channel or person.
- **Delivery log** per alert: attempts, HTTP status from the receiver, latency, final state. "Test this channel" button.
- **Exactly-once *effect*:** every alert carries an idempotency key `incidentId:eventType:occurrence:channelId`, where `occurrence` counts re-notifications, so each reminder gets its own key while retries reuse it. The notifier records successful deliveries and skips duplicates (section 8.6).
- **Channels (M4, D67):** at most 10 per member; guests can't create channels or policies (403 `GUEST_NOT_ALLOWED`), and their demo-feed channel is listed read-only. The config is encrypted at rest and never returned: lists show a masked target (`discord.com/api/webhooks/1234…/••••`, `a•••@example.com`, `https://hooks.example.com/…`). A webhook's signing secret (32 random bytes, base64url) is shown once, at creation.
- **Email verification (D64):** an EMAIL channel alerts only once its address is confirmed. Creating it, or changing its address, queues a verification email with a 24 h signed link (`/verify-email/<token>`, bound to the channel and the address); the page's button POSTs `/api/v2/channels/verify`. Test sends to an unverified address answer 409 `EMAIL_NOT_VERIFIED`.
- **Test sends:** `POST /api/v2/channels/:id/test` queues a `TEST` outbox row (`test:<uuid>`), at most 5 per 10 minutes per user.
- **Retry (D52):** a `FAILED` alert can be retried from the app: it goes back to `PENDING` with `attempts = 0`, due at once. Retrying anything else is 409 `NOT_FAILED`.

**Message content (M4, D53, D62):**
- **DOWN:** title `DOWN · <name>`; the plain-English summary; regions failing (`fra, iad of fra, iad, sin`); since `<openedAt>` UTC; the host. Links "Open incident" and "Acknowledge" (a 7-day signed link to `/ack/<token>`; the page's button acknowledges, a GET never does).
- **RECOVERED:** title `RECOVERED · <name>`; the recovered summary; "Open incident".
- **CERT_EXPIRY:** title `Certificate expires in 14 days · <name>`; the summary; expiry and issuer; "Open monitor". No acknowledge link.
- **REGRESSION:** title `Slower than usual · <name>`; the summary; usual, now, cities, since and deploy; "Open monitor". At most one per monitor in 6 hours, and never for one city.
- **TEST:** "Test from Keepalive: this channel works."; for an email channel, the verification email with its 24 h link.
- **Discord:** one embed (colour `0xFF5D4D` DOWN, `0xF3DDAF` RECOVERED), `allowed_mentions: {parse: []}`, posted to `<webhook>?wait=true`. Markdown characters and `@` in user text are escaped (a zero-width space after `@`).
- **Slack:** `text` fallback plus Block Kit (header, summary, context with regions and time, URL buttons "Open incident" and "Acknowledge"); `&`, `<`, `>` in user text become entities.
- **Email (Resend):** `POST /emails` with `Idempotency-Key` = the outbox key, subject `[DOWN] <name>`, text and HTML-escaped HTML. At most `KA_EMAIL_DAILY_CAP` (90) per UTC day, counted in Redis (`ka:email:<YYYYMMDD>`); past it the row fails with `EMAIL_DAILY_CAP`. An email channel alerts only once verified. Mail is sent from `alerts@mail.<domain>`. `reset_password` and `reset_provider_only` mails share 20 a day (`ka:email:reset:<YYYYMMDD>`, error `EMAIL_RESET_DAILY_CAP`); `password_changed` counts only toward the total.
- **Generic webhook:** body `{id, idempotencyKey, event, occurredAt, payload}` with headers `X-Keepalive-Event`, `X-Keepalive-Idempotency-Key`, `X-Keepalive-Timestamp` (Unix seconds) and `X-Keepalive-Signature: sha256=<hex HMAC-SHA256(secret, timestamp + "." + body)>`, using the channel's own secret.

### 4.9 Public status pages
- `https://status.<domain>/<slug>`: complete HTML from the API, readable without JavaScript. Custom domains **[stretch]**.
- Shows the chosen monitors under their public names (never the private name, URL, error, city or diagnosis), 90 UTC days each, the current state, and the incidents of the last 30 days with the owner's updates. "Unavailable" means an open incident. Without a recent result the state is "No recent data".
- Unknown, unpublished and malformed addresses get the same 404. In production, pages are served only on the host of `KA_STATUS_URL`.
- **Readable while our core is down, as a best effort:** Cloudflare may serve the last page for up to a day (section 12.5). A location without a copy can't. The page shows its render time. Not yet verified on the live zone.
- Members have up to 2 pages with 20 monitors each; guests have none. A monitor's public name starts as "Service N". A deleted or renamed address stays reserved for its former owner for 30 days. An incident takes up to 20 public updates, which can't be edited.
- Optional: email subscription to incident updates **[stretch]**.

### 4.10 Accounts, guests and limits
- **Guest mode:** "Try it" creates an anonymous session (signed cookie), with demo monitors pre-created (section 5). Guest data expires 24 h after last activity. "Save my monitors" converts the guest to a full account (email and password, Google or GitHub); the data is kept.
- **Email confirmation (decided 2026-12-21):** an email and password account becomes a member only when its email is confirmed. `POST /auth/register` and `POST /auth/upgrade` leave a guest holding a pending email and password (register makes a new guest, with the demo, unless the browser already has one) and mail a link to `/confirm-account/<token>` (24 h, fixed text). The page confirms on a button press (`POST /auth/confirm-email {token}`): the guest becomes a member, keeps everything, and is signed in. Only the click that confirms signs in; a later click with the same link answers 409 `ALREADY_CONFIRMED` and changes nothing. Until then it works as a guest; password sign-in answers 403 `EMAIL_NOT_CONFIRMED` and the sign-in page offers "Send the link again" (`POST /auth/confirm-email/resend`, with the email and password, or with a session). Sends are limited to 2 an hour per account (429 `RESEND_LIMIT`) and share the per-account daily limit (3) and the daily cap with alert-address confirmations. A pending address reserves nothing: the first click wins and other guests' links for it stop working (`LINK_INVALID`). Members made before this keep working with a "Confirm your email" banner; until they confirm, a GitHub or Google sign-in for their address is not refused: it takes the address, and the old account keeps its data with the address as pending.
- **Password reset mails (M5):** the link works for 30 minutes, once. An account without a password gets a mail naming its provider, with no link. Every reset sends "Your Keepalive password was changed". The link is sealed in the outbox row; only the notifier opens it. `POST /auth/forgot-password {email}` always answers 202, before any lookup; 3 mails per address per hour, silently. `POST /auth/reset-password {token, password}` answers 200 `{linked, apiTokens}`, 400 `LINK_INVALID` or 410 `LINK_EXPIRED`. A reset signs out every device, stops a provider link that was already started, and doesn't sign in. It also ends every connected app (section 4.13). Providers linked before it stay linked and API tokens keep working; the final page and the mail list the providers and the number of tokens, with a link to Settings (decided by the user after the M5 review).
- **A guest signing into an account (decided 2026-12-21):** "Continue with GitHub/Google" with a new identity turns the guest itself into the account. Signing into an account that already exists (password, provider, or a confirmation link opened in a guest's browser) moves the guest's own monitors, with their history and incidents, into the account and deletes the guest; demo monitors aren't moved. If they don't all fit under the 20-monitor limit, sign-in completes and `/app/keep-monitors` asks once: "Your account has room for N more. Pick the guest monitors to keep; the rest will be deleted." (`POST /auth/merge {keep}`; `GET /auth/me` returns `pendingMerge` until it is answered). The choice waits 24 h in Redis while the guest is kept; closing the tab brings the screen back on the next visit, and an unanswered choice lapses with the guest.
- **Full account [decided]:** three ways to sign in, usable together on one account:
  - **email and password** (existing),
  - **Sign in with Google** (OpenID Connect: authorization code flow with PKCE; the ID token's signature, issuer, audience, expiry and nonce are verified),
  - **Sign in with GitHub** (OAuth 2.0 authorization code flow; GitHub has no OpenID Connect for user sign-in, so the user id and verified primary email come from its API). The niche lives on GitHub, so this is the one most users will pick.
- **Identities, not columns:** each external login is a row in `user_identities`, keyed by `(provider, provider subject)` (section 9.1). An account can have a password, a Google login and a GitHub login at the same time, and can unlink any of them except the last one.
- **Account linking rules:** a provider login whose `(provider, subject)` is unknown creates a new account, unless the user is already signed in, in which case it is linked to that account. Accounts are **never** merged automatically because two emails match: that is a known account-takeover path. If the email already belongs to another account, the user is told to sign in to it first and link from settings.
- **Sessions are ours:** whichever way the user signs in, Keepalive then issues its own access token (JWT cookie) and refresh token (hashed, per device, rotated). Google and GitHub tokens are used once to read the identity and are never stored.
- **As built (M4 Task 16, D69–D73):**
  - Routes under `/api/v2/auth`: `GET /providers` (the providers with keys), `POST /oauth/:provider/start {returnTo?, link?}` → `{url}`, `GET /oauth/:provider/callback` (always a 302 to the web: `returnTo`, default `/app`; a link lands on `/app/settings?linked=<p>`; a refusal on `/login` or `/app/settings` with `?oauth_error=<CODE>&provider=<p>`), `GET /identities` and `DELETE /identities/:provider` (members only).
  - The browser-binding cookie `ka_oauth` is `SameSite=Lax` on path `/api/v2/auth/oauth`, the only cookie the provider's redirect back carries; the session cookies stay `Strict` (D69).
  - **Linking is asked for, not inferred:** Settings sends `link: true` with the member's session (D70). A guest's browser is different since 2026-12-21: whether or not it asks to link, a new identity converts the guest, and a known one signs in and brings the guest's monitors (see "A guest signing into an account").
  - A verified email is required. Codes: `CANCELLED`, `STATE_INVALID`, `ACCOUNT_EXISTS`, `NO_VERIFIED_EMAIL`, `IDENTITY_IN_USE`, `PROVIDER_ALREADY_LINKED`, `OAUTH_FAILED`; the web shows each as a sentence.
  - Settings → "Sign-in methods" lists the password and the linked providers, links and unlinks; the last method can't be unlinked (409 `LAST_SIGN_IN_METHOD`). Adding or changing a password there comes later (January).
  - A provider is on only when its client id and secret are both set (`KA_GITHUB_*`, `KA_GOOGLE_*`, with `KA_API_URL` for the callback URL); off, its button isn't shown.
- **Limits** (configurable; values are initial proposals):

| Limit | Guest | Free account |
|---|---|---|
| Monitors | 3 (+ demo monitors) | 20 |
| Min interval | 60 s | 30 s |
| Regions per monitor | all | all |
| Heartbeats | 1 | 10 |
| Status pages | 0 | 2 |
| History retention (raw) | 24 h | 30 days raw, 1 year of hourly roll-ups |

- **Demo set (M4, D55):** when the demo is on (`KA_DEMO_TARGET_URL`) and fewer than `KA_MAX_DEMO_SESSIONS` (50) sessions are active, a new guest gets a chaos session (24 h, extended by each click), three read-only demo monitors (the chaos target `/t/<id>` at 60 s, the sleepy target `/sleepy/<id>` at 120 s, the public site at 60 s), a read-only demo-feed channel and one policy (demo target → feed, DOWN and RECOVERED). Demo monitors don't count toward the guest's 3 or the global cap, and can't be edited, paused or deleted (403 `DEMO_MONITOR_READONLY`). A guest's own monitors get no policies. Upgrading to a member deletes the demo set and ends the session.
- **Launch capacity (M3 D46):** a global cap of `KA_MAX_MONITORS_TOTAL=300` monitors. At the 30 s minimum interval that is at most ~200 checks per 20 s tick per region: 4 probe calls, within the 5 in flight (section 6.7). The cap is raised only together with the Lambdas' reserved concurrency and `KA_PROBE_CONCURRENCY`.

### 4.11 Live dashboard
- Monitor list with live status, region chips, sparkline of the last 60 checks, availability over 30 days.
- Monitor detail: live latency chart per region (updates as results arrive, no refresh), phase breakdown, anomaly dots, regression bands, deploy markers, incident list, a region map, availability over 24 hours, 7, 30 and 90 days.
- **Availability** is (UP + DEGRADED) / (UP + DEGRADED + DOWN) rounds, in percent with two decimals, rounded down, so 100% means that no round failed. The status page, the app and the MCP tools share the code (`apps/api/src/monitors/uptime.ts`). UNKNOWN rounds are left out and their number is shown.
  - **Periods:** 7, 30 and 90 days are UTC days with today as the last one, from `uptime_1h`, as on the status page. 24 hours end now and are counted from `rounds`, because the roll-up only knows whole hours.
  - **Less data than the period** is named: "3 days of data" counts the UTC dates with an answer, "5 hours of data" the hours when there are fewer than 48. No data is "No data", never a number.
  - **Time** is given only for incidents: from the first failed round to the resolution (or the current pause, or now), cut to the period, without the hours in which no round had an answer, which leaves out an earlier pause to the hour. Failed rounds aren't turned into minutes: the interval may have changed, and the roll-up doesn't store it. A failed round without an incident is shown as such.
  - **Cron jobs** show "Successful runs", a count of runs and no time. Every ping is one run, and so is every missed one.
  - `GET /api/v2/monitors/uptime` (30 days, every monitor, one query) and `GET /api/v2/monitors/:id/uptime`. The web app reads them every 5 minutes and never for a live update.
- Global view: a **world map** with probe regions; each check animates as a pulse from the probe to the target's approximate location (geo-IP of the resolved target). This is the "wow" screen.
- **Transport: Server-Sent Events (SSE)** **[Proposal]**. Traffic is one-way (server → browser), SSE goes through proxies and CDNs more easily, reconnects automatically and uses a plain HTTP request. WebSockets add nothing we need. *(Write this up as an ADR.)*

### 4.12 "Under the hood" page (public)
For recruiters and engineers. Live numbers, refreshed every few seconds:
- an architecture diagram (SVG) with **live message rates on the arrows** (checks/s, results/s, alerts/min),
- probe fleet: region, last heartbeat, checks/s, error rate, version,
- scheduler and evaluator: current leaders, standby status, **schedule drift p50/p99**, monitors scheduled,
- pipeline: `ka:results` stream lag and pending entries, outbox backlog, result-to-verdict latency p99, live SSE connections,
- SLO tiles with 30-day status (section 10.3),
- **accuracy meter** (section 8.7): detection time and false-alert count, measured against ground truth,
- links: public Grafana dashboard (read-only snapshot), the ADRs, the GitHub repo, the load and chaos test reports.

### 4.13 AI assistants (MCP)
`POST https://api.<domain>/mcp` is a server for the Model Context Protocol. An assistant such as Claude Code uses it to answer "which of my monitors are down, and why?" A connection reads, and changes monitors only when the member allowed that ("Write access" below). It is off (404) unless the API has `KA_MCP=on`. It then also needs `KA_API_URL`, the API's public origin. The web app shows the setup prompt, the connected apps, the page `/app/connect` and the token choice with `VITE_MCP=on`.

- **Connecting:** the landing page and Settings have one setup prompt for whichever assistant reads it, from one source (`components/assistants.ts`). It holds the exact commands of each known assistant: add the server, start the sign-in. The browser opens `/app/connect`, the member presses Allow, and the assistant is connected. Settings also shows the steps by hand, per assistant. `claude mcp login` needs a terminal and a running session doesn't load a new server, so for Claude Code the prompt runs it through `script` and ends with a restart. Any other assistant that signs in through the browser and has a Client ID Metadata Document can connect with the address alone. For others there are tokens: a member makes one for reading in Settings and the program sends it as `Authorization: Bearer <token>`.
- **Protocol:** Streamable HTTP without sessions and without event streams: one message per POST, one JSON answer. It serves revision 2026-07-28 and the ones before it that start with `initialize`. GET and DELETE are 405. An `Origin` header other than the web app's is 403.
- **Tools:** the five below are marked read-only, with a schema for input and output. Times are ISO 8601 in UTC.

| Tool | Returns |
|---|---|
| `list_monitors` (`status`) | Status, last check (null: none in the last 2 days), each region's newest answer, availability over 30 days, the open incident. At most 50 |
| `get_monitor` (`monitorId`, `rounds` up to 30) | Settings and thresholds, each region's newest result of the last 24 hours with its phases, the last rounds with each region's answer, and the availability over 24 hours, 7, 30 and 90 days with failed rounds and incidents. For a round older than 2 days the answers aren't looked up: `regions` is null |
| `list_incidents` (`status`, `monitorId`, `limit` up to 50) | Start, end, error class, regions, diagnosis |
| `get_incident` (`incidentId`) | The same, with the timeline and alerts (the last 50 of each; one that was never sent is `SKIPPED`, with the reason) and the suspected deploy |
| `list_deploys` (`hours` up to 48, `monitorId`, `limit` up to 50) | Deploys of linked services |

- **Never in an answer:** request header names and values, the request body, channel names, addresses and URLs, tokens, ping URLs and their prefix, resolved addresses, the account's email. An alert's error is only a status or a code: the full text can name the receiving host.
- **Query strings** can hold keys, so they are cut and replaced by `?…`:
  - A monitor's address and a deploy's link end at the first `?` or `#`. This always holds. The path before it is shown, so a key in the path is shown too.
  - From a check's error, the values of the monitor's own query string (and fragment) are removed wherever they appear: as typed, percent-encoded, as HTML entities or escaped as in JSON, in upper or lower case. Values of 1 to 3 characters are removed only as `name=value` or as part of a query string. A site that changes a value in another way (Base64, a part of it, other spacing) can still show it.
  - In all other free text (names, versions, public updates, the diagnosis, and other addresses in an error) whatever looks like a query string is cut: from a `?` up to the next space, quote or angle bracket, from a `#` after a slash, and later `&name=value` pairs. A key written in another form stays.
- **Text from outside** (names, error details, versions) can hold instructions meant for the assistant. It stays in its own fields, on one line, cut to a fixed length and without invisible characters. The server's instructions say that it is data. This lowers the risk and doesn't remove it. An error detail can hold the start of the monitored site's answer, and a site that repeats request headers in it would show them there, as in the web app.
- **Limits:** 300 requests per 15 minutes per user, for all their tokens and apps together; 60 per 15 minutes per address for unknown tokens. Not counted are requests without a token, with which every sign-in starts, and old access tokens, whose app must get the 401 to renew: the users of claude.ai share its addresses. `/oauth/token` and `/oauth/revoke` count failures, 300 per 15 minutes per address, but a refresh token that is over always gets `invalid_grant`. Without Redis all pass, as with the other limits.

**Signing in through the browser** (OAuth 2.1 with PKCE, as in the MCP specification). The API is the authorization server, and the MCP server is the only thing it gives access to.

1. `/mcp` without a token answers 401 with the address of `/.well-known/oauth-protected-resource/mcp`. That document names the API as the server to sign in at, and `/.well-known/oauth-authorization-server` lists its endpoints.
2. The app opens `/app/connect?client_id=…` in the browser. `client_id` is the https address of the app's document (a Client ID Metadata Document), which holds its name and return addresses. An app without a document can register first, while `KA_MCP_REGISTRATION` is on (below).
3. The page sends its query to `POST /api/v2/connect` (members only, 30 per 15 minutes). The API loads the document, checks the request and keeps it in Redis for 10 minutes under the member's id.
4. The page shows the host of the document first, because the name is the app's own claim; the member's account; what can be read; and where the answer goes. It always asks, also for an app that was allowed before. Allow can be pressed a second after the page appears or comes to the front, so that a double click started on another site can't hit it.
5. `POST /api/v2/connect/:id {allow, access?, monitors?}` answers it, once. Without `access` it is reading, without `monitors` all of them. While `KA_MCP_WRITE` is off, naming either is a 400. After Allow the browser returns to the app with a code, and with `iss`, the API's address (RFC 9207).
6. The app trades the code at `POST /oauth/token` for an access token (1 hour) and a refresh token (30 days from its last use). `POST /oauth/revoke` ends the grant.

- **Which assistants:** tested on 27 December 2026 through the whole sign-in and one tool call: Claude Code 2.1.358 and Codex CLI 0.167.2 and 0.180.0, which show a published document, and OpenCode 1.19.6 and Gemini CLI 0.74.1, which register and so can sign in only while `KA_MCP_REGISTRATION` is on. The published documents of claude.ai, ChatGPT, VS Code and Cursor were loaded and accepted, but those apps weren't tried. The landing page names only tested ones. An assistant that can't sign in needs a token.
- **The document:** https on the standard port, no IP address, public addresses only (checked when connecting), no redirects, JSON, at most 10 KB, 5 seconds. It must name its own address as `client_id` and allow apps without a secret. It is kept for 5 minutes to a day, as its `Cache-Control` says; a failure isn't kept.
- **Return addresses:** exactly as listed in the document, `https` or this computer (`http` to `localhost`, `127.0.0.1` or `[::1]`, with any port). Custom schemes such as `cursor://` are refused.
- **When something is wrong** with the app or its return address, the page explains it and offers no way back. For any other error it shows a link back to the app. It goes back by itself only after a press on Allow, or on Deny when the app runs on this computer.
- **A code** works once, for 60 seconds, for the same app, return address and PKCE secret. The first try uses it up. If the app itself sends it a second time, the grant ends.
- **A refresh token** is replaced at every use. The old one works for 30 more seconds, because windows of one app can renew together. Used later than that it ends the grant: somebody has a copy. Someone who uses a stolen token within those 30 seconds isn't noticed. At most 60 renewals per grant in 15 minutes.
- **Tokens** are random and stored as SHA-256. Each kind has a prefix (`kac_` code, `kao_` access, `kar_` refresh, `ka_` made by hand) and opens one door: an access token does nothing at the deploy webhook or the web app's API.
- **Ending it:** Settings lists the connected apps by host (at most 20) and removes them. A password reset ends all of them and every open code, and a session from before it can't connect a new one, also when Redis is down; tokens made by hand stay. Each of these counts from the next request.
- **Guests** can't connect an app: the page asks them to create an account first. The page's query is kept in the tab (`sessionStorage`, 30 minutes) through sign-in, sign-up and the choice about guest monitors. A copy in `localStorage` lets the tab that a confirmation mail opens go on with it. Someone who confirms on another device goes on in the first browser with a button. The assistant itself may have stopped waiting (Codex CLI and Gemini CLI wait 5 minutes), which the page can't see: from 4 minutes on it says so.
- **Logs** hold the path of these requests only: no query, code, token or `state`.

**Write access** (`KA_MCP_WRITE=on`, and `VITE_MCP_WRITE=on` in the web app). Off by default. The Allow page then has two choices:

- **Read only** (always selected at first, whatever the app asked for) or **Read and write**. Writing needs a confirmed email address, for the mails about changes.
- **All monitors**, later ones too, or **only the chosen ones** (1 to 50). The list limits reading as well, also by id. A monitor outside it gets the answer of one that doesn't exist. Monitors made later don't join, and such a connection can't create any.

What was allowed is stored with the grant and checked for every call. Renewing never widens it. More access means connecting again. Settings shows what each app may do and with which monitors, and Remove. A read-only connection sees the write tools too; calling one answers how the user gives write access.

| Tool | Does |
|---|---|
| `create_monitor` | HTTP, KEYWORD, TCP or TLS. The answer says that no alert channel is attached |
| `update_monitor` | Name, address, keyword, interval, timeout, regions, quorum, thresholds, status codes, latency limit, certificate warning; for a cron job name, schedule and grace time |
| `pause_monitor`, `resume_monitor` | As on the website |
| `acknowledge_incident` | As on the website. Can't be undone |

- **Not available:** deleting monitors, creating cron job monitors, tags and linked services, request method, headers and bodies, redirects, alert channels and their rules, status pages, public updates, passwords, tokens, ping URLs.
- **Rules on top of the website's:** an address without query string, fragment or user name, at most 300 characters; names of at most 60 ordinary characters; cron expressions without other words. The address and the keyword of a monitor that sends headers or a body, or whose address has a query string, can only be changed on the website: otherwise an app could send them to a server of its choice. The other way round, headers or a body that the user adds to an address set by an app are saved only together with the address (409 `TARGET_SET_BY_APP`); the form always sends the one it shows.
- **What it reads** is reduced (`mcp/plain.ts`): numbers, times, ids, our own codes, and text that the member typed on the website. Nothing that a monitored site, a CI job or an app wrote: no error details, diagnosis, deploy versions, links, or public updates. A name, address or keyword that an app wrote last is null and marked; `find` in `list_monitors` looks for it. This makes it harder to steer an assistant through Keepalive. It doesn't solve prompt injection: the assistant reads other things too, and may be steered by those.
- **Limits:** 20 changes an hour per connection and 40 per member, failed tries included, counted in the database.
- **Changes by apps:** every change is stored in its own transaction for 90 days. Settings lists them with old and new values and **Undo** (`GET /api/v2/app-changes`, `POST /api/v2/app-changes/:id/undo`, for the website's session only). Undo refuses (409 `CHANGED_SINCE`) when any of the settings was changed since, by anyone, also to the same value, or when it would bring back an address that an app set to a monitor that sends headers or a body. A created monitor is undone by pausing it.
- **Mail:** a change that can hide an outage (paused, another address or keyword, other status codes, regions, timeout or latency limit, a longer interval and so on) is mailed, and so is a new name: collected for a minute, at most one mail an hour and four in 24 hours. A mail about a pause or another address skips the limit of four, takes the waiting changes with it, and waits an hour at most, unless the day's emails are used up. Another change right after the fourth mail can wait almost a day. The notice on the dashboard shows changes that can hide an outage at once; a new name is only in the list and the mail, which doesn't quote it. A mail has one line per app and monitor with everything it changed there, at most 20, and says how many changes had no place. It holds no text that an app wrote. What decides whether a check passes counts in both directions, because a rule that can't be met keeps an incident open, and an open incident sends no new alert. The dashboard shows a notice until the changes were on the screen in Settings, whatever happens to the mail.
- **Ending it** also stops writing: Remove and a password reset wait for a change that is running, and none starts after them.

**Registration** (`KA_MCP_REGISTRATION=on`, `VITE_MCP_REGISTRATION=on`), for assistants without a document (RFC 7591): `POST /oauth/register`, 60 an hour per address. Nothing is stored: the `client_id` holds the name and the 1 to 5 return addresses, signed with a key made from `KA_LINK_SECRET`. The same rules hold for return addresses. Anyone can register under any name, so the Allow page says that the app didn't prove who it is and puts the return address first. The sign-in address is then `/oauth/authorize` on the API, which redirects to `/app/connect` with the query unchanged, because Gemini CLI wants it on the issuer's host.

---

## 5. The recruiter demo experience

### 5.1 The 2-minute path

```
Landing page  ──"Try it live (no signup)"──►  Guest dashboard (already populated)
                                                  │
     ┌────────────────────────────────────────────┼────────────────────────────────┐
     ▼                                            ▼                                ▼
 1. Add your own URL                    2. "Break something" panel        3. "Under the hood"
    results from 3 regions               on the demo target                 live architecture
    within ~5 s, phase waterfall           → watch quorum, incident,          + SLOs + accuracy
                                             alert, recovery
```

**Landing page** (one screen): the pitch from section 1, a 10-second looping GIF of the break-it flow, **one** big button "Try it live, no signup", and small links to GitHub, Architecture and Sign in.

**Guest dashboard on arrival:**
- 3 demo monitors already running:
  1. `demo-target / healthy`: our chaos target in normal mode,
  2. a well-known public site (e.g. a big CDN-backed homepage),
  3. `demo-target / sleepy`: a target that simulates cold starts.
- A dismissible **guided tour** (4 tooltips): region chips → live chart → break-it panel → under the hood.
- A visible **demo Discord feed** panel showing the alerts that land in a public demo Discord channel, so the recruiter sees the alert arrive without needing Discord. Alerts for guest monitors go *only* to this panel and the guest's own channels; never to anyone else.


**As built (M4, D66):** "Try it" without a typed URL starts a guest session and lands on the guest dashboard (`/app`), where the break-it exhibit and the demo feed sit above the guest's monitors; with a typed URL it opens the new-monitor form with the URL filled in, as in M3. The demo feed is a terminal-style log of the guest's demo alerts (time, event, fixed text, delivery time or status; "Not sent" for an alert that was skipped), newest first, with a link to the public Discord channel when `VITE_DEMO_DISCORD_INVITE` is set. Members never see either.

**Demo feed (D62):** alerts for the demo target go to one public Discord channel (`KA_DEMO_DISCORD_WEBHOOK_URL`) and to the in-app feed, never to a guest's own channels. The messages use fixed text: `DOWN · Demo target` / `RECOVERED · Demo target`, the target host from `KA_DEMO_TARGET_URL`, the diagnosis; never the payload's monitor name, and no ack link. The trusted env URL skips the official-host rule but not the dial-time guard. The notifier keeps that webhook under 25 messages per minute; a row over the limit is deferred without using an attempt. With the URL unset, nothing is sent: the row is skipped with the reason `demo feed off`, and the feed lists it as "Not sent".

### 5.2 "Break something" panel
Controls a **per-session instance** of the chaos target (section 6.9), so two recruiters never interfere with each other.

| Button | What the target does | What the recruiter should see |
|---|---|---|
| **Fail in one region** | 503 only for requests with `X-Keepalive-Region = <one region>` | That region turns red, the verdict becomes **DEGRADED**, **no alert**. A tooltip: "this is the false alarm other tools would have sent" |
| **Fail everywhere** | 503 for all regions | DOWN after the threshold → incident opens → alert appears in the Discord feed → timeline fills in |
| **Slow down** | Adds 1.5 s delay before responding | Anomaly dots, then a regression band |
| **TLS breaks** | Serves an expired cert (separate hostname) | Error class `TLS_EXPIRED`, plain-English diagnosis |
| **Flaky 30%** | One region at a time fails, in 30 % of 10 s slots (never two at once, D56) | Occasional single-region failures, **no** incident; shows quorum plus threshold smoothing out noise |
| **Simulate deploy + regression** | Posts a deploy event, then slows down | Deploy marker, regression tagged "possibly caused by deploy" |
| **Restore** | Healthy | Recovery, incident resolved, RECOVERED alert |

Each button triggers an **immediate round** on the session's demo monitor through the scheduler's fast lane (section 6.5.1), followed by fast rounds every 10 s until the verdict settles (at most 6), so the reaction shows up in seconds instead of waiting for the next scheduled check. Clicks are limited to one per 5 s per session (the buttons are disabled in between); only if the global monthly fast-lane budget is used up do rounds fall back to the 20 s batch window, and the panel says so. Each button shows a small **"expected result"** caption before clicking, and a **"what just happened"** card after the system reacts, linking to the relevant trace in the under-the-hood view. Explaining as it goes is what turns the demo into a portfolio piece.

**API (M4, D58, D59):** `GET /api/v2/demo` (mode, recent rounds of the demo target with per-region cells, the current incident, the demo feed, click limits and `fastLane`) and `POST /api/v2/demo/chaos {mode}` with modes `healthy`, `down_all`, `down_region:fra|iad|sin`, `slow:1500`, `flaky:30`, `tls_expired`; the session is always the caller's. Limits: 1 click per 5 s (429 `CHAOS_TOO_FAST` with `retryAfterMs`) and 30 per hour (429 `CHAOS_HOURLY_LIMIT`). Each click sets `ka:chaos:<id>` (48 h), records `chaos_truth`, swaps the target to the expired-TLS host for `tls_expired` (and back), then asks the scheduler for a fast-lane round plus follow-ups every 10 s: 3 for most modes, 6 for `slow` and `flaky`. `deploy: true`, only with `slow:1500`, also records a `DEMO` deploy of `demo-shop` in the same transaction. It counts as one click. `GET /api/v2/demo` returns it as `deploy` while that mode is current. Ending the demo deletes these deploys. `detection` in the same answer gives `normalChecks` (0 to 5), `slowSeen`, `foundBefore` and the `slowdown` found since the last change. Redis or database failures answer 503 and leave the mode unchanged.

**The panel as built (M4):** one framed exhibit with three parts. The **switchboard** lists the modes (Fail in one region with a FRA/IAD/SIN picker, Fail everywhere, Slow down, Flaky, Break TLS, Restore), each with its expected result; after a click every switch is disabled until `limits.nextClickAt`, with a countdown and the clicks left this hour, and a 429 `CHAOS_HOURLY_LIMIT` says "30 clicks an hour; try again at hh:mm UTC". The **tape** draws the demo target's rounds as columns of square cells (Frankfurt, Virginia, Singapore, verdict, incident, alert), newest on the right under the playhead; new columns drop in, and with reduced motion or "Pause motion" the latest rounds show as a still frame. The **ledger** pairs "Expected" with "What happened": each expected step gets the time it was observed, counting only rounds at or after the click. While a scenario settles (90 s after a click) the panel polls `GET /demo` every 2 s, then every 60 s; a live result for the demo target also refetches it. When `fastLane` is false the footer says "Demo is busy: results in up to 20 s".

| Mode | Expected steps | Observed when |
|---|---|---|
| `down_region:<r>` | `<City>` fails; verdict DEGRADED; no incident; no alert | `r` fails in a round; a DEGRADED round; 3 rounds with no incident; 3 rounds with no feed row (then: "this is the false alarm other tools would have sent") |
| `down_all` | all three fail; verdict DOWN; incident opens; one alert in the feed | a round with 3 failures; a DOWN round; an unresolved incident ("already open since hh:mm" if it predates the click); a feed DOWN row DELIVERED, or SKIPPED with the note "not sent" and the reason |
| `healthy` | all three pass; incident resolves; RECOVERED in the feed | a round with no failures; `resolvedAt` after the click; a feed RECOVERED row DELIVERED, or SKIPPED with the note "not sent" and the reason. With no incident: "nothing to recover" |
| `slow:1500` | every region about 1.5 s slower; verdict stays UP | `totalMs` ≥ 1,500 in all three regions of a round; an UP round |
| `flaky:30` | now and then one city fails; no incident | after 6 rounds, the count of single-region failures; no incident in 6 rounds |
| `tls_expired` | TLS_EXPIRED everywhere; incident with the diagnosis; alert in the feed | all three regions `TLS_EXPIRED`; an incident, its summary shown; a feed DOWN row DELIVERED, or SKIPPED with the note "not sent" and the reason |

"Simulate deploy + regression" is not in M4's panel (deploy markers are M5).

### 5.3 Demo reliability requirements
- Demo target and core infra are monitored by **an external free uptime service** as well. (Dogfooding alone isn't enough: if we're down we can't tell ourselves.)
- **MCP section** (`VITE_MCP=on`): "Copy prompt" copies the setup prompt of section 4.13, with the server address as the second way. It names only assistants that can sign in with what is switched on. Their logos aren't used: the owners don't allow it on such a page, or not clearly.
- The landing page is static (Cloudflare Pages), so it loads even if the backend is down. In that case it shows "the live demo is temporarily unavailable" plus the GIF and the architecture write-up, never a blank error (anti-goal A4).
- **Availability check (D29):** the landing page renders at once, then calls `GET /api/v2/regions` (public, cheap) with a 3 s timeout. A network error, a timeout or a 5xx shows "The live demo is temporarily unavailable." and disables "Try it". "Try it" calls `GET /auth/me` first (refreshing an expired access token once) and reuses any session, guest or full; only without one does it call `POST /auth/guest`. Reloads then never burn the 5-per-hour guest limit.
- A nightly synthetic test runs the 2-minute path end to end (Playwright in GitHub Actions) and alerts you if it breaks.

---

## 6. System architecture

### 6.1 Overview

```
                    ┌───────────────────── Cloudflare (DNS, CDN, TLS, Pages) ─────────────────────┐
                    │  landing + SPA (Pages, static)      status pages (cached, stale-if-error)  │
                    └───────────────┬──────────────────────────────┬──────────────────────────────┘
                                    │ HTTPS /api, /sse, /hb        │
╔═══════════════════════════════════▼══════════════════════════════▼══════════════════════════════╗
║  CORE VM  (Oracle Always Free, Docker Compose, one container per service)                      ║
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

**Where each kind of data lives**

| Data | Lives in | Lifetime |
|---|---|---|
| Monitors, users, channels, incidents, check results, outbox | **Postgres** (+ TimescaleDB) | Permanent (results: 30 days raw, 1 year hourly) |
| Results on their way from scheduler to evaluator | **Redis Stream** `ka:results` | Until the evaluator has acknowledged them; then trimmed by the evaluator |
| Next-run times | **scheduler memory** | Recalculated on restart |
| Open rounds, latency models | **evaluator memory** (models snapshotted to Postgres every minute) | Rebuilt on restart |
| Live updates, "monitor changed" events | **Redis pub/sub** | Not stored; delivered to whoever is listening right now |
| Rate-limit counters, guest sessions, chaos-target modes | **Redis keys** with TTLs | Minutes to hours |

### 6.2 Services and languages

| Service | Language | Why this language | Runs where |
|---|---|---|---|
| `api` | **TypeScript** (existing Express code, evolved) | Reuse auth, validation and your existing code | Core VM |
| `web` | **TypeScript / React** (existing) | Existing | Cloudflare Pages |
| `scheduler` | **Go** | Precise timers, low memory, one static binary. Also contains the probe dispatcher | Core VM (2 containers: leader + standby) |
| `evaluator` | **Go** | Stateful stream processing (rounds, quorum, latency models), low memory | Core VM (2 containers: leader + standby) |
| `probe` | **Go** | `net/http/httptrace` gives phase timings directly; Go Lambdas start fast and run in 128 MB | AWS Lambda in each region (free tier) |
| `notifier` | **TypeScript** | Reuses the existing Discord code; rich SDKs for email and Slack | Core VM |
| `chaos-target` | **Go** | Small HTTP server with a control API | Core VM (separate hostname) |

**Go for the data plane, TypeScript for the control plane** (decision D4): Go runs the constant background work (checking, timing, deciding); TypeScript runs what users touch (screens, API, messages).

**Why the scheduler and evaluator are separate containers [decided]:** each can crash, restart, be deployed and be resource-limited on its own. A bug in the evaluator never stops checks from being scheduled, and scheduling keeps running during an evaluator deploy (results wait in the stream). It also keeps each service small enough to explain on its own.

### 6.3 What happens to the current code
| Current | v2 |
|---|---|
| Express API, auth, Zod validation | Kept, extended (`/api/v2`), refactored into modules |
| BullMQ monitor queue + repeat jobs | **Removed.** Replaced by the scheduler's in-memory timers → HTTPS → probe Lambdas |
| BullMQ notification queue | **Removed.** Replaced by the Postgres outbox table, read directly by the notifier |
| `monitor.worker.ts` logic | Split: the HTTP check moves into the Go probe; the state machine moves into the evaluator |
| SSRF guard (`src/lib/ssrf.ts`) | **Kept in the API** (validation on create) **and ported to Go** in the probe (enforced at dial time) |
| Anomaly z-score service | Replaced by per-region EWMA + CUSUM in the evaluator |
| Redis | **Kept and given a bigger role:** the `ka:results` stream between scheduler and evaluator, pub/sub for live updates and events, plus rate limiting, guest sessions and chaos-target modes. No more BullMQ |
| `Check` table | Migrated into the `check_results` hypertable |
| Single process | Separate containers: api, scheduler (×2), evaluator (×2), notifier, chaos-target |

### 6.4 Flow of one check (happy path)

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

### 6.5 Scheduler (Go service, includes the probe dispatcher)

**Leader election [decided]:** two `scheduler` containers run. Each takes a Postgres **session advisory lock** on a dedicated connection with `pg_try_advisory_lock(<scheduler key>)`. The holder is the leader; the standby asks again every second. If the leader dies, its DB connection closes, Postgres releases the lock and the standby gets it with its next question; it then rebuilds its state from Postgres, usually within a few seconds. **Step-down:** the leader checks its lock connection every second and stops all work immediately if the check fails, so it never keeps working after losing the lock; idempotent writes make any brief overlap harmless. Chosen over a Redis lock (`SET NX PX`) because a Postgres session lock is released exactly when the holder's connection dies, with no lease-expiry timing to get wrong. *(ADR.)* Changed in M6: the standby waited inside Postgres with the blocking `pg_advisory_lock`. That statement kept its snapshot open, so vacuum couldn't remove dead rows in any table while the standby waited.

#### 6.5.1 Timing
- An in-memory **map** (`monitorId → entry`) for lookups plus a **min-heap** ordered by `nextRun` for "what's due next". Not a queue engine.
- On becoming leader it loads all active monitors from Postgres and computes `nextRun = aligned(now) + jitter(monitorId)`. Jitter is a deterministic hash of the monitor ID across the interval, so 10,000 monitors with a 60 s interval don't all fire at :00.
- Loop: take the top of the heap; if due, add it to the current batch for each of its regions and set `nextRun += interval`; otherwise sleep until it is due.
- **Batching:** to stay within the Lambda free tier, batches go out at most **once per 20 s per region** (configurable, see 6.7). A check due at 12:00:03 runs by 12:00:20 at the latest. The real start time is recorded, so drift stays measurable. *(Trade-off for the ADR: cost vs schedule precision. With a paid always-on probe the window drops to 0.)*
- **Aligned ticks, bounded calls:** every region is dispatched on the **same** 20 s tick, so a round's checks leave for all of its regions together and share one deadline (section 8.1). A single Lambda call carries **at most 50 checks**, the size of the probe's worker pool (section 6.7), so no check waits for a free worker and a call never takes longer than its slowest check. A region with more due checks gets several calls in parallel.
- **Fast lane:** two cases skip the batch window and are sent immediately as a small batch of their own: a monitor's **first** check after it is created (so a new URL shows results from all regions in ~5 s), and rounds triggered by the demo's **Break something** panel (section 5.2). Each fast round costs 3 Lambda invocations, so it is capped. **Button clicks always get an immediate round:** the cap applies to the clicks themselves (the API accepts at most 1 click per 5 s and 30 per hour per session; the UI disables the buttons in between), not to the rounds they trigger. The follow-up rounds after a click run every 10 s, at most 6 per click. First checks of new monitors are capped per session (1 per 10 s). A global cap of 100k fast-lane invocations per month protects the free tier; only past that cap do fast rounds fall back to the normal batch window, and the panel then says so ("demo is busy: results in up to 20 s").
  - **Break-it rounds (D59):** the API publishes `MonitorEvent{op: OP_FAST_LANE, follow_ups}`. The scheduler reloads the monitor (so a TLS swap's new target is used; unknown, paused or deleted → nothing), sends one round now, then `min(follow_ups, 6)` follow-ups every 10 s. A new click for the same monitor replaces the pending follow-ups. Follow-ups by mode: `down_all`, `healthy`, `down_region`, `tls_expired` 3; `slow` 2; `flaky` 6. Each fast round's scheduled time is its dispatch time, its deadline the fast-lane deadline. Follow-ups live in the leader's memory; after a failover the normal schedule carries on.
  - **Monthly budget (D60):** before each fast round (a new monitor's first check or a break-it round) the scheduler runs `INCRBY ka:fastlane:<YYYYMM> <regions>` (expiry 40 days). Past `KA_FAST_LANE_MONTHLY_CAP` (100,000) the round goes out with the next normal tick instead (tick deadline). A Redis error lets the round through. The API reads the key to report `fastLane: false`.
- Each item carries `roundId = monitorId:scheduledAtUnixMs` (deterministic), so a round re-sent after a failover has the same ID and the evaluator ignores the duplicate.
- **Config changes:** the API publishes a `MonitorEvent {monitorId, op}` on `ka:events:monitor` after every create, update, pause or delete; the scheduler reloads that monitor from Postgres and updates the map and heap. Redis pub/sub is fire-and-forget (a missed message is gone), so the scheduler also runs a **re-sync every 5 minutes**: a full reload of the load query (DATABASE.md 5.1, at most ~10,000 rows), diffed against the map by `(id, config_version)`. New or changed monitors are updated, and monitors missing from the result (paused, deleted) are removed, with no separate deleted-ID query. A missed event therefore delays a change by at most 5 minutes, never loses it.
- **Takeover catch-up:** a new leader's first tick also sends every monitor's slot in `(now − (tick + 5 s), now]`. Rounds the old leader may not have sent go out again with the same `roundId`, and the evaluator drops duplicates, so a failover leaves no gap in rounds.
- **Database outage:** while Postgres is unreachable the scheduler **stops sending checks**: the leader loses its advisory lock connection and steps down, and no replica can lead. When the database returns, a replica takes the lock and catches up only the slots in the takeover window above. Rounds therefore have a gap for the outage, and that is expected: dispatching without the lock could mean two leaders.
- **Heartbeat deadlines** have their own heap. Deadline *n* is `max(last_ping_at, armed_at) + n × period + grace`, in whole milliseconds. Two seconds after it, the scheduler waits for a check of the public ping address that started after the deadline, reads the row again and appends `HEARTBEAT_MISSED`. If the address was down at any time between the expected time minus a tenth of the period (60 s to 1 h) and the deadline, it appends `PROBE_UNAVAILABLE` with detail `INGEST_GAP` instead, and the round is UNKNOWN (D84, D104). After an absence only the latest passed deadline is published.
- **A deadline that wasn't judged is looked at again.** Let *D* be the deadline and *N* the time to the next one (the real next one of a cron expression). For N ≥ 1 h: `wait = min(N/2, 1 h)`, attempts at `D + wait + j × wait/4` while that is before `D + N`. An attempt at *R* succeeds when no gap touches `[R − wait, R]` and a health check that started after R was good; the row is read again and `HEARTBEAT_MISSED` goes out with `scheduled_at_ms = R` and `started_at_ms = D`. A failed attempt publishes nothing. `heartbeats.unjudged_at = D` is stored before the UNKNOWN round, so a new leader walks the same attempts in the same order over the stored gaps and finds the same R; the unique key drops the repeat. A ping, pause, resume, edit or deletion changes the schedule and ends it.
- **The heartbeats run in their own goroutine:** a slow Postgres can delay pings and misses, never the dispatch of checks.
- **Heartbeat pings are published by the scheduler too,** so the scheduler is the stream's **only producer**. The API only records a ping in Postgres (section 6.10). The scheduler polls every 2 s, and at once when the API's `ka:events:heartbeat` nudge arrives, for pings not yet published (`last_ping_at > published_ping_at`, a small partial index). For each one it appends a `HEARTBEAT_PING` result, then sets `published_ping_at`. Setting `published_ping_at` only means the entry was handed to the publisher. The evaluator records the last ping it processed (`processed_ping_at`, in the same transaction as the result). On taking the lead and on every re-sync, the scheduler rewinds `published_ping_at` to `processed_ping_at` for pings not confirmed after 2 minutes, and the next poll publishes them again (D103). Duplicates are harmless (the result row's unique key absorbs them), so a ping recorded in Postgres can never be lost. Several pings between two polls collapse into the latest, which is all the state machine needs.
- **Metrics:** `schedule_drift_ms` (actual dispatch time − scheduled time), heap size, batch sizes, leader status, `fast_lane_rounds_total{kind, lane}`.

#### 6.5.2 Probe dispatcher
- Calls each regional Lambda **function URL** over HTTPS with the batch, signed with HMAC (shared secret per region, timestamp included to block replays). Calls to different regions run in parallel.
- Timeout = max check timeout in the call + 5 s. On a failed call (Lambda error, network): retry once **if the retry can still finish before the round deadline** (e.g. a connection error that failed fast). Otherwise, or if the retry also fails, every check in that call is recorded as `PROBE_UNAVAILABLE` for that region: a **missing vote, never a failure**. The round is then decided by the other regions (section 8.1).
- **Publishing results:** each result is appended to the stream with `XADD ka:results * d <protobuf bytes> tp <traceparent>`. There is deliberately **no `MAXLEN`**: count-based trimming would delete entries the evaluator hasn't processed yet, so only the evaluator trims (section 6.6). Every entry carries the round's metadata (`expectedRegions`, `quorum`, `deadlineMs`), the batch's **probe health** (from the canary checks), and two timestamps: `dispatchedAt` (when the batch was sent) and `receivedAt` (when the probe's response arrived). The evaluator therefore knows how many votes to wait for, which votes to exclude and whether each vote was on time, without asking the scheduler.
- If Redis is unreachable, the dispatcher keeps results in a bounded in-memory buffer (e.g. 10,000 entries) and retries; beyond that it drops the oldest and counts them in `results_dropped_total`. A dropped result is a missing vote, never a failure: its round is decided from the votes that did arrive (section 8.1).
- **Producer watermark:** every second the scheduler appends a `WATERMARK` entry to `ka:results` carrying a time `T`, meaning "every probe result I received before `T` has been appended before this entry". Buffered results are always flushed, in order, **before** the next watermark, so a Redis outage delays watermarks instead of skipping results. A result's `receivedAt` is stamped, and the result queued, while holding the same lock the publisher holds when it reads `T`; so however many dispatch calls run in parallel, every result received before `T` is queued before `T` is read, and appended before the marker. The evaluator uses these entries to decide when a round can close (section 8.1).

### 6.6 Evaluator (Go service)

**Leader election [decided]:** two `evaluator` containers, the same advisory-lock pattern as the scheduler with a different lock key. Only one evaluator may be active, because a round's votes must all reach the same process to be counted together.

**Reading the stream:** the evaluator is a member of the consumer group `evaluators` on `ka:results`:
```
XGROUP CREATE ka:results evaluators 0 MKSTREAM          -- on becoming leader; BUSYGROUP is fine
XREADGROUP GROUP evaluators <consumer> COUNT 500 BLOCK 1000 STREAMS ka:results >
```
- **Acknowledge only after the database commit.** Entries are `XACK`ed after the Postgres transaction that stores them and their consequences has committed. If the evaluator crashes before that, the entries stay in the group's **pending list**.
- **On becoming leader:** claim everything the previous leader left unacknowledged, **however recently it was read**: `XAUTOCLAIM ka:results evaluators <me> 0 0-0 COUNT 500`, repeated with the returned cursor until it returns `0-0`. A minimum idle time of 0 is safe here because the advisory lock means the previous leader is gone or has stepped down, and inserts are idempotent if it hasn't. Process the claimed entries, then continue with new entries (`>`).
- The group starts at ID `0`, not `$`, so results appended before the evaluator's very first start are not skipped (D3).
- **Strictly in stream order (D1):** a failed batch is retried in place. In-memory state is rebuilt from Postgres first, and the evaluator never reads further before the batch commits, so the watermark rule (section 8.1) holds by construction.
- **Stray deliveries (D2), instead of a timed sweep:** after each read the leader checks the `XPENDING` summary. Entries pending for **another** consumer (a leader that just stepped down can still receive entries from its last blocking read) are claimed and processed first, merged in stream order. Consumers with nothing pending are removed from the group at takeover.
- **Rounds already closed (D7):** one query per batch finds which of the batch's rounds (not held in memory) are closed in Postgres. Their entries are stored (a no-op on replay) but never assembled, so a re-delivered vote can't create a phantom open round that holds back the monitor's later rounds.
- **Dead letter (D18):** an entry that can't be decoded or validated (including `HEARTBEAT_*` in M2) goes to `ka:results:dead` at once (fields `d`, `tp`, `id`, `err`) and is acknowledged. Any other database error is retried 3 times, then each entry gets its own transaction, and entries that still fail are dead-lettered. Connection errors retry forever. An entry claimed with a delivery count above 5 is dead-lettered at takeover, which ends crash loops.
- **Redis failures (D21)** (`XREADGROUP`, `XAUTOCLAIM`, `XACK`, `XTRIM`, `PUBLISH`) never end the leader: they retry with backoff from 100 ms to 5 s (`PUBLISH` and `XTRIM` errors are only logged). If the commit succeeded but `XACK` failed, the entries come back and replay as no-ops.
- **Trimming:** only the evaluator trims the stream, and only entries it has finished with. After acknowledging, it runs `XTRIM ka:results MINID <oldest entry not yet acknowledged>` (the smallest ID in the group's pending list, or the first entry after the group's last-delivered ID if nothing is pending). Unprocessed entries are never deleted; the backlog is bounded by Redis memory instead (section 7.3).
- **Idempotency:** a re-delivered entry is harmless: `check_results` has a unique key on `(monitor_id, round_id, region, scheduled_at)`. `scheduled_at` is part of `round_id`, so this is effectively unique per (monitor, round, region), and a retried batch (which starts at a different time) still maps to the same row. A round also counts each region's vote once.
- **Open rounds are saved, not only kept in memory:** the transaction that stores a round's **first** result also inserts the round's row in `rounds` as **open**, with everything needed to close it later: expected regions, quorum and deadline (copied from the entry). Only then are the entries acknowledged. Closing the round later fills in the verdict.
- **Rebuilding round state after a failover:** the new leader loads every open round (`rounds WHERE closed_at IS NULL`) with its votes from `check_results`, whatever its deadline, then processes the re-claimed entries. Acknowledged votes and the round's metadata are both in Postgres, so nothing needed to close a round can be lost when its stream entries are trimmed. Latency models come from the last `monitor_state` snapshot.
- **Monitor config** (thresholds, quorum overrides) is cached in memory, invalidated by `ka:events:monitor`, and refreshed every 5 minutes.

Responsibilities, in order, per batch of entries:
1. **Persist:** multi-row `INSERT ... ON CONFLICT (monitor_id, round_id, region, scheduled_at) DO NOTHING` into `check_results` (for very large batches, `COPY` into a temporary table, then insert-select with the same `ON CONFLICT`).
2. **Round assembly:** add each result to its round's state (in memory; the first result also inserts the open round row). Rounds close when every expected region has reported or when the stream watermark passes their deadline (section 8.1), so a backlog after an outage is judged exactly as if it had been processed live.
3. **Verdicts:** when a round is complete or its deadline passes, compute UP/DEGRADED/DOWN (section 8.1).
4. **State machine:** apply closed rounds to the consecutive counters **in `scheduled_at` order per monitor**: a closed round waits until every earlier round of the same monitor has closed, and a verdict not newer than `monitor_state.last_round_at` is ignored. A slow failed round therefore can't count towards an incident after later rounds have shown recovery (fast-lane rounds can overlap). Then open or resolve incidents.
5. **Latency models:** update EWMA and CUSUM per (monitor, region) (sections 8.2, 8.3, 8.5).
6. **Correlation:** check whether a new incident joins an existing group (section 8.4). Deploys are read from the `deploys` table.
7. **Outbox:** in the **same Postgres transaction** as steps 4–6, insert rows into `outbox` describing the alerts to send (section 8.6): one `DOWN` row per qualifying channel for an incident this transaction opened, one `RECOVERED` row for one it resolved (D49), each with payload v1 (D50) and an `ALERT_QUEUED` timeline event. DEGRADED never alerts.
8. **Acknowledge:** `XACK` the processed entries.
9. **Live:** `PUBLISH ka:live:<monitorId>` for the SSE gateway in the API, and `PUBLISH ka:events:outbox` (an `OutboxEvent` with a traceparent) if outbox rows were written. A failed nudge is logged and counted in `redis_publish_errors_total{channel="ka:events:outbox"}`; the notifier also polls.

Evaluator state (`monitor_state`: verdict, counters, EWMA and CUSUM values) is snapshotted to Postgres every minute (at most 1 s, 200 monitors per statement; the rest goes first the next time) and on shutdown, so a new leader resumes with warm models.

**Scaling path (not built, documented in the ADR):** if one evaluator can't keep up, split by monitor ID: N streams (`ka:results:{0..N-1}`, chosen by `hash(monitorId) % N`), one active evaluator per stream, each with its own advisory-lock key.

### 6.7 Probe (AWS Lambda)
- **Deployment:** one Go binary (`provided.al2023` runtime, arm64, 128 MB memory), deployed as a Lambda function in **3 AWS regions**: `eu-central-1` (Frankfurt), `us-east-1` (Virginia), `ap-southeast-1` (Singapore). Each has a **function URL** (HTTPS endpoint, no API Gateway needed, so no extra cost). The region name comes from the `AWS_REGION` environment variable Lambda sets automatically.
- **Request:** a signed batch `{ batchId, region, sentAt, checks: [CheckRequest...] }` (section 16.2). The probe verifies the HMAC signature and rejects requests older than 30 s.
- **Execution:** runs the checks **in parallel** inside the invocation (bounded pool, default 50), each with its own timeout, then returns all `CheckResult`s in the response. Total runtime ≈ the slowest check, so a batch of 30 URLs usually finishes in 1–3 s.
- **Check details:** Go `net/http` with `httptrace.ClientTrace` for DNS/connect/TLS/first-byte timings; a custom `net.Dialer.Control` that rejects non-public IPs **after** DNS resolution (the Go port of `safeLookup`, preventing DNS rebinding); keep-alives **disabled** (each check measures a fresh connection, what users see on a first visit).
- **Cold starts of the probe itself:** a Go Lambda cold start is typically well under a second, but it would inflate the first check's timings. The probe measures each check from its own start time (cold start time is excluded) and reports `probeColdStart=true` in the batch response so it shows up in metrics.
- **Self-health:** the probe adds 2 "canary" targets (large stable sites, from its own configuration) to every batch it runs; the scheduler doesn't send them. If all canaries fail, the probe's results for that batch are marked `probeHealth=UNHEALTHY` and the evaluator excludes them from the vote (section 8.1). This stops a broken AWS region network from looking like a target outage.
- **Politeness (M3 D31, D32):** enforced by the scheduler's dispatcher, not the Lambda: Lambdas are stateless and run up to 5 at once, so only the leader sees every request a region makes. Within one dispatch and one region:
  - **Identical checks** (byte-identical deterministic `CheckSpec`) are sent once; the result is fanned out to every round with its own round id, monitor id, slot, expected regions, quorum and traceparent.
  - **Host cap:** a token bucket per (region, target host) of 1 request/s with a burst of the tick in seconds (20). Checks over it become `PROBE_UNAVAILABLE` entries with detail `skipped: per-host rate limit`: a missing vote, never a failure.
  - **Concurrency cap:** at most `KA_PROBE_CONCURRENCY` (default 5) calls in flight per region, matching the reserved concurrency; a sixth would be throttled (429) and waste the one retry. Further calls queue; a call that can't start by `deadline − call timeout` is never sent and its checks become `PROBE_UNAVAILABLE` with detail `skipped: probe concurrency limit`. A retry reuses the call's slot.
  - **Exempt hosts (D61):** hosts listed in `KA_POLITENESS_EXEMPT_HOSTS` (our own demo targets, `target.<domain>` and `expired.target.<domain>`) skip the host cap; deduplication still applies. Every demo monitor shares one host, so past about 20 demo sessions the cap would turn the demo into missing votes; the cap protects third parties, and these hosts are ours.
  - Skips are counted in `politeness_skipped_total{region,reason}`.
- **Launch capacity (M3 D46):** reserved concurrency 5 per region, and the scheduler keeps at most `KA_PROBE_CONCURRENCY` (5) calls in flight per region. If the AWS account's concurrency quota is too low to reserve 5 (new accounts can have 10; AWS refuses a reservation that leaves fewer than 100 unreserved), `KA_PROBE_RESERVED_CONCURRENCY=-1` deploys unreserved functions. With the 300-monitor cap (section 4.10) a tick needs at most 4 calls per region.
- **Why Lambda (cost):** AWS's always-free Lambda allowance is reportedly **1M requests and 400,000 GB-seconds per month**, not tied to the 12-month trial (verify on the AWS free tier page). One batch per region every 10 s = 3 × 259,200 ≈ **780k invocations/month**: within 1M, but close. **[Proposal]** default to **one batch per region every 20 s** (≈ 390k/month) and a 60 s minimum monitor interval; with the fast lane's 100k/month cap (section 6.5.1) the total stays under ~490k, leaving plenty of headroom. Compute: 128 MB × ~3 s × 390k ≈ 150k GB-s (under 400k).
- **Upgrade path:** keep the check logic in a shared Go package (`pkg/checks`) with a small Lambda `main()`. If budget appears later, a second `main()` can run it as an always-on container in other regions, removing the batching delay (section 7.4 covers how it would connect).

### 6.8 Notifier
- A second entrypoint of the API package (D48): `apps/api/src/notifier/main.ts`, built into the `keepalive-api` image and run as compose service `notifier` (`node apps/api/dist/src/notifier/main.js`) with its own database login `ka_notifier_svc`, using `pg` directly (no Prisma). It shares the key ring, SSRF guard, logger, metrics setup, channel rules and link signing with the API. It reads the **outbox table directly**; there is no message broker between the evaluator and the notifier.
- Loop: every 1 s (or immediately when woken, see below), claim up to 20 due rows with the query in DATABASE 5.5: `PENDING` rows that are due and `SENDING` rows whose 60 s lease (`next_attempt_at`) has run out, `FOR UPDATE SKIP LOCKED`, `attempts + 1`, `claimed_by` = the instance. `SKIP LOCKED` lets several notifier copies share the table without taking the same row twice.
- Rows of one channel are sent one after another in claim order; different channels in parallel, at most 5 sends in flight. Each send has a 10 s timeout, well inside the lease.
- Before sending (D52): already delivered (a success in `alert_deliveries` for the key) → `DELIVERED` without a send; `attempts > 8` → `FAILED`; channel disabled, or an EMAIL channel not verified (except its own verification email) → `DELIVERED` with `last_error = 'skipped: …'`; a `DOWN` whose `RECOVERED` for the same incident and channel is already delivered or skipped → skipped. In API answers such a row has the status `SKIPPED`, a `skipReason` and no `deliveredAt`, except `skipped: already delivered`, which stays `DELIVERED`.
- Outcomes: 2xx → `DELIVERED` and an `ALERT_DELIVERED` timeline event; 408, 429, 5xx and network errors → `PENDING` with the backoff (429 waits at least its `Retry-After`); 3xx, other 4xx, an invalid config or a blocked address → `FAILED` at once with `ALERT_FAILED`. A rate-limited demo-feed row is *deferred*: released without using an attempt.
- Every finishing write is conditional on the claim (`id`, `claimed_by`, `attempts`, `SENDING`), so a worker whose lease expired cannot overwrite a newer claim; its attempt is still logged in `alert_deliveries`.
- On SIGTERM it claims nothing more and waits at most 15 s for sends in flight.
- **Wake-up nudge:** after committing outbox rows, the evaluator publishes `ka:events:outbox` on Redis; the notifier wakes immediately instead of waiting up to 1 s. If the nudge is lost, the 1 s poll catches the row anyway.
- Sending, retries, de-duplication and the dead-letter state are described in section 8.6.

### 6.9 Chaos target
- **As built (M4, D56):** `services/chaos-target`, a small Go service in the `keepalive-go` image (entrypoint `/usr/local/bin/chaos-target`). It reads Redis only and never touches Postgres.
- **Hostnames (D57):** `target.<domain>` is Cloudflare-proxied to Caddy, then to the chaos target on `127.0.0.1:3100` (container `:8080`). `expired.target.<domain>:8443` is DNS-only, straight to the chaos target, which serves the same routes over TLS with a self-signed certificate that expired on 2020-01-02, made at start (no files). Go reports an expired leaf before an unknown issuer, so the probes class it `TLS_EXPIRED`, not `TLS_UNTRUSTED` (pinned by a test). "Break TLS" swaps the demo monitor's target to `https://expired.target.<domain>:8443/t/<id>`; any other mode swaps it back.
- **Routes:** `GET|HEAD|POST /t/<uuid>` (the session's mode), `/sleepy/<uuid>` (always sleepy), `GET /healthz`; anything else, or a non-UUID id, is 404. A 200 answers `ok <mode>`, a failure 503 `simulated outage`. Every response is `text/plain`, `Cache-Control: no-store` and `X-Robots-Tag: noindex`.
- **Mode:** `ka:chaos:<sessionId>` (TTL 48 h), read on **every** request with a 200 ms timeout and no cache, so the first fast-lane round after a click sees the new mode. A missing key or a Redis error means `healthy` (a Redis problem must never look like an outage), with at most one warning per 10 s.
- **Modes:** `healthy` 200; `down_all` 503; `down_region:<r>` 503 when `X-Keepalive-Region` is `r`; `slow:<ms>` (1–10000) waits, then 200; `flaky:<pct>`; `sleepy`: the first request after 60 s idle waits 2–4 s (last-seen times for at most 10,000 ids); `tls_expired` answers 200 (the failure is the certificate on 8443).
- **Flaky, honestly (D56):** time is cut into 10 s slots; in a slot, with probability `pct` %, exactly **one** region (picked by an FNV hash of the session and the slot) gets 503. Independent random failures would contradict the panel's promise: with three regions each failing 30 %, two of three fail in 21.6 % of rounds, and two DOWN rounds in a row (an incident) come up in about 1 in 4 bursts of 7 rounds.
- **Control:** only the `api` changes a mode, for the caller's own session, rate limited (section 5.2, D58).
- **Ground truth log:** every mode change is recorded in Postgres (`chaos_truth`) with a timestamp, so the accuracy meter (section 8.7) knows what the right verdict was at every moment.
- `chaos-target --healthcheck` GETs `http://127.0.0.1:8080/healthz` and exits 0 or 1, for the compose healthcheck in the distroless image.

### 6.10 API service
- REST under `/api/v2/...`. The OpenAPI spec is generated from the Zod schemas (e.g. `zod-to-openapi`) and published at `/api/docs`.
- **SSE endpoint:** `GET /api/v2/live?monitors=a,b,c` checks the monitors belong to the user, then streams their events. The API holds **one** Redis subscriber connection, subscribes to `ka:live:<id>` for every monitor that has at least one open SSE client (reference-counted; unsubscribes when the last client leaves), and fans each message out to the matching clients. Heartbeat comments every 15 s keep proxies from closing the connection. The stream starts with `retry: 3000`; once every channel's `SUBSCRIBE` has completed, the API sends `event: ready` (`data: {}`). If a `SUBSCRIBE` fails, the stream ends without `ready` and the client reconnects. The client reloads the current state over REST on every `ready`, not on `open`: headers are flushed before `SUBSCRIBE` completes, so a result published in between would otherwise be in neither the REST snapshot nor the stream, and a message missed while disconnected never leaves a stale screen (D25).
- **The web client's half of the live contract:**
  - **REST safety net (D22, D26).** Two triggers keep the screen right even when live messages are lost. (1) A REST reload on every `ready`: the monitor page reloads the monitor, its checks and its rounds; the dashboard reloads `GET /monitors`. (2) React Query refetches the same queries every 60 s while the tab is visible (`refetchInterval: 60_000`, restarted by every load, paused while hidden) and on focus. Intervals are at least 30 s, so 60 s is always within 2× the interval; a separate 2×-interval timer would never fire first.
  - **Monotonic merge (D27).** Each monitor's cached data carries `asOf`, the newest result `scheduledAt` it contains. A live update or a REST snapshot replaces the state only when it is at least as new; each region keeps its newer latest result; chart points are unioned by `(region, scheduledAt)` and trimmed to the window. Config fields (name, target, …) always come from the newest REST response. The same merge runs as React Query's `structuralSharing`, so a REST response that started before a live update never overwrites it.
  - **Sessions (D28).** The REST client and the live client share one single-flight `POST /auth/refresh`. `REFRESH_RACE` counts as success (another tab rotated the token and the browser already holds the new cookies); `TOKEN_INVALID`, `TOKEN_REUSED` or any other 401 means signed out, and the app goes to the sign-in page. Network errors and 5xx say nothing about the session.
  - **Closed streams (D28).** An `EventSource` error with `readyState` `CONNECTING` is the browser reconnecting by itself (after `retry: 3000`): the client waits for the next `ready`. An error with `readyState` `CLOSED` (the browser never retries a non-200 response, such as a 401 once the 15-minute access token expires) triggers the shared refresh, then a reopen after 1, 2, 5, 10, then 30 s; a `ready` resets the backoff. Without this, a page left open for 15 minutes would silently stop updating.
- **Heartbeat ingest:** `GET|POST /hb/:token[/start|/fail]` → one indexed write (`UPDATE heartbeats SET last_ping_at = date_trunc('milliseconds', now()), last_ping_ok = ..., last_run_ms = ...`; an unconfirmed failure moves to `failed_ping_at`), then `PUBLISH ka:events:heartbeat` as a nudge. The API **doesn't** write to `ka:results`: the scheduler publishes recorded pings from Postgres (section 6.5.1). A Redis failure therefore can't lose a ping, and with a single producer the stream budget and the producer watermark cover everything in the stream.
- **MCP:** `/mcp` (section 4.13) uses the official TypeScript SDK (`@modelcontextprotocol/server`). Each request gets its own server object, made for the token's user. The tools call the same service functions as the REST routes, so account scoping stays in one place, and `mcp/views.ts` picks every field by name. `connect/` holds the sign-in for it: `metadata.ts` (the public documents), `clients.ts` (who the app is), `requests.ts` (the question and its answer), `tokens.ts` (codes, grants, tokens), `registration.ts` (apps without a document). `changes/` holds the list, the marks, the limit, the mail and Undo; a change passes it into the service function's transaction.
- **Config events:** after every monitor create, update, pause or delete, `PUBLISH ka:events:monitor` with a `MonitorEvent {monitorId, op, traceparent}` (sections 6.5.1 and 6.6). The `traceparent` is a new span in the request's trace.
- **Target denylist:** creating or updating a monitor whose host is on `KA_TARGET_DENYLIST` returns 400 `TARGET_DENIED` (section 11).
- **Fixes carried over from the current code:** `trust proxy`, consistent error shapes, no raw error messages to clients, no user enumeration on login, refresh tokens stored hashed, startup checks for required env vars.

### 6.11 Contracts between services
- **Protobuf** definitions in `/proto`, managed with **buf**: the scheduler ↔ probe batch messages, the `ka:results` stream entries and the pub/sub payloads (section 16.2). Generated code for Go (scheduler, probe, evaluator) and TypeScript (the API reads the result types for live updates; it never writes to the stream).
- **Redis pub/sub payloads** are small JSON documents. Their schemas also live in `/proto` (`events.proto`, encoded with the protobuf JSON mapping) so Go and TypeScript agree on field names. Consumers ignore unknown fields, so a producer can add one without breaking consumers that haven't been redeployed.
- **Naming:** every Redis key, stream and channel starts with `ka:`. The full list is in section 7.3.
- **Tracing:** Redis has no message headers, so stream entries carry a `tp` field and pub/sub payloads a `traceparent` field (W3C Trace Context); outbox rows store it in a column. Traces therefore continue across the API, scheduler, probes, evaluator and notifier.

---

## 7. Messaging: Redis Streams, Redis pub/sub and a Postgres outbox

### 7.1 What the system needs to send between services

| Message | From → To | Must it survive a crash? | Mechanism |
|---|---|---|---|
| Check batches and results | scheduler ↔ probes | Yes, but the HTTP request/response is the delivery | **HTTPS** |
| Results to the evaluator | scheduler → evaluator (the only producer; cron job pings reach it through Postgres) | **Yes**: the evaluator may be restarting or being deployed | **Redis Stream** `ka:results` with a consumer group and acks |
| Alerts to send | evaluator → notifier | **Yes, every one** | **Postgres outbox table** (written in the same transaction as the incident change) |
| Live results and verdicts | evaluator → api → browsers | No: the next result arrives seconds later, and clients refresh state on reconnect | **Redis pub/sub** |
| "Monitor changed" | api → scheduler, evaluator | Mostly: a missed one is repaired by the 5-minute re-sync | **Redis pub/sub** + re-sync |
| "New outbox rows" nudge | evaluator → notifier | No: the 1 s poll is the fallback | **Redis pub/sub** |

**The rule:** messages that must not be lost go through a **Redis Stream** (acknowledged, kept until processed) or the **Postgres outbox** (transactional); Redis **pub/sub** carries only messages that are safe to lose. That rule is the core of ADR-001.

### 7.2 Options considered

| | **Apache Kafka** | **Redpanda** | **NATS + JetStream** | **Redis (Streams + pub/sub)** |
|---|---|---|---|---|
| Footprint | JVM; realistically 1–2 GB+ even for one broker | Official guidance: ≥2 cores and 2 GB per core for production | Single Go binary; tens of MB | **Already running** (rate limits, sessions) |
| Durable messaging | Excellent (replayable log) | Excellent | Very good (streams, acks, de-dup) | **Streams:** consumer groups, acks, pending lists, claiming from dead consumers; persistence via AOF |
| Fire-and-forget fan-out | Possible, heavyweight | Same | Excellent | **Excellent (pub/sub)** |
| Remote always-on probes | Public broker + careful auth | Same | **Leaf nodes**: best in class | Would need Redis exposed over TLS; workable but not ideal |
| Clients | Go, TS | Go, TS (Kafka API) | Go, TS | **go-redis, ioredis** (ioredis already used) |
| New thing to learn and operate | Yes | Yes | Yes | **No** |
| What this design actually needs | Far more than needed | Far more than needed | More than needed | **Enough** |

Footprint figures come from vendor docs and community reports; measure them yourself before quoting them.

### 7.3 Decision: **Redis** [decided, D2]
- **Fewest moving parts:** Redis is already in the stack; any other broker would be one more server to run, secure, monitor and back up.
- **Streams give the guarantees the results path needs:** consumer groups, explicit acks, a pending list for unacknowledged entries, and `XAUTOCLAIM` to take over a dead consumer's work.
- **The strongest guarantee lives in Postgres:** alerts go through the transactional outbox, so they survive even a Redis data loss.
- **Memory:** nothing extra on the free VM.
- **Honest limit (for the ADR):** Redis persists with AOF `everysec`, so a Redis crash can lose up to ~1 s of stream entries. For results, a lost entry is a missing vote, never a failure: the round is decided from the remaining votes by the normal rule (section 8.1), and is UNKNOWN only if fewer than 2 remain. Alerts are not affected, because they live in Postgres.
- **Interview story (ADR-001):** *"I compared Kafka, Redpanda, NATS and Redis. Results flow through a Redis Stream with consumer groups and ack-after-commit; alerts go through a Postgres outbox; live updates are fire-and-forget pub/sub. That covers every delivery guarantee the system needs with zero new infrastructure. The trigger for switching: always-on probes in remote regions (NATS leaf nodes)."*

**Redis configuration**
- `appendonly yes`, `appendfsync everysec`: the results stream, guest sessions and rate-limit counters survive a Redis restart.
- `maxmemory 768mb`, `maxmemory-policy noeviction`: Redis never evicts anything silently. With an LRU policy, a growing stream would push out rate-limit counters and guest sessions first, quietly resetting abuse limits and logging guests out.
- **Stream budget enforced by the scheduler:** the scheduler is the stream's only producer (cron job pings included, section 6.10), so one check bounds the whole stream. Before appending, the scheduler checks the stream length (cached `XLEN`, refreshed every second) and stops appending at **800k entries (~400 MB)**, buffering and then dropping as when Redis is unreachable. The stream can therefore never use more than ~400 MB, which leaves ~350 MB of headroom for sessions, rate-limit counters and chaos modes (a few MB in practice).
- **Backlog capacity:** the stream is bounded by memory, not by entry count (section 6.6). At ~500 bytes per entry, ~400 MB of the budget holds ~800k entries: about **9 hours** of backlog at the free-tier scale (~500 monitors × 3 regions = ~1,500 entries per minute), or about **27 minutes** at the 10,000-monitor load-test scale (~30,000 entries per minute; raise `maxmemory` for that test). **Two limits, whichever comes first:** 800k entries, or **12 hours** since the oldest entry still in the stream (entry IDs are timestamps, and only acknowledged entries are trimmed, so the first entry is the oldest unprocessed one). The time limit makes the supported backlog 12 hours at any scale; the database's refresh windows and failover recovery are sized for it (docs/DATABASE.md). An operator alert fires at 50% of either limit. Once a limit is reached the scheduler stops appending, buffers results, then drops the oldest and counts them; a dropped result is a missing vote, never a failure. If Redis memory is exhausted anyway, writes fail with an error (visible, alerting) instead of evicting other keys.
- Bound to the Docker network only; password set (`--requirepass`); port not published.
- **Host and healthcheck (M3 D45):** the VM bootstrap sets `vm.overcommit_memory=1` (`/etc/sysctl.d/90-keepalive.conf`); without it Redis warns and can fail its background AOF rewrite under memory pressure. The compose healthcheck authenticates through `REDISCLI_AUTH`.
- Separate connections per role: a subscriber connection (subscribe mode can't run other commands), a blocking connection for `XREADGROUP ... BLOCK`, and a normal connection for everything else.

**Streams, channels and keys**

| Name | Kind | Producer → consumer | Payload |
|---|---|---|---|
| `ka:results` | **stream**, group `evaluators` | scheduler → evaluator (the only producer) | `d`: `ResultEntry` protobuf (result + round metadata); `tp`: traceparent |
| `ka:live:<monitorId>` | pub/sub | evaluator → api | `LiveUpdate` JSON: latest result(s) + verdict + region chips |
| `ka:events:monitor` | pub/sub | api → scheduler, evaluator | `MonitorEvent` JSON `{monitorId, op: OP_CREATED\|OP_UPDATED\|OP_PAUSED\|OP_DELETED\|OP_FAST_LANE, followUps}` (`followUps` only with `OP_FAST_LANE`, D59) |
| `ka:events:outbox` | pub/sub | evaluator, api → notifier | `OutboxEvent` JSON (a wake-up nudge, only a traceparent) |
| `ka:events:heartbeat` | pub/sub | api → scheduler | `HeartbeatEvent` JSON `{monitorId}` (a cron job ping was recorded; publish it now) |
| `ka:rl:*` | keys with TTL | api | rate-limit counters (rate-limit-redis) |
| `ka:sess:*` | keys with TTL | api | guest sessions |
| `ka:connect:ask:<userId>:<id>` | keys with TTL (10 min) | api | an app's request that waits for Allow or Deny; deleted by the answer |
| `ka:connect:app:<hash>` | keys with TTL (5 min to 1 day) | api | an app's name and return addresses, from its document |
| `ka:oauth:<state>` | keys with TTL (10 min) | api | sign-in in progress: PKCE verifier, OIDC nonce, return URL, and the hash of the browser-binding cookie; deleted on first use |
| `ka:chaos:<sessionId>` | key, TTL 48 h | api → chaos-target | demo target mode per session, e.g. `down_region:sin` (read on every request, no cache) |
| `ka:fastlane:<YYYYMM>` | counter, TTL 40 d | scheduler → api | fast-lane Lambda invocations this UTC month (D60) |
| `ka:rl:login:<account>[:<browser>]` | set, TTL 15 min | api | failed sign-ins of one account, or of one browser it knows; `<account>` is an HMAC of the address (section 11) |
| `ka:rl:chaos:<sessionId>:gap` | key, PX 5000 | api | one break-it click per 5 s (D58) |
| `ka:rl:chaos:<sessionId>:h:<unix hour>` | counter, TTL 3700 s | api | break-it clicks this hour (30 max) |
| `ka:email:<YYYYMMDD>` | counter, TTL 2 d | notifier | emails sent this UTC day (`KA_EMAIL_DAILY_CAP`, D64) |

### 7.4 When to revisit
| Trigger | Change |
|---|---|
| One evaluator can't keep up | Partition: `ka:results:{0..N-1}` by `hash(monitorId) % N`, one active evaluator per partition (section 6.6) |
| Always-on probes in other regions (paid upgrade, section 12.6) | Probes need a durable, reconnect-friendly link to the core: add **NATS with leaf nodes** at that point, or give probes an HTTPS pull API. Write a new ADR then |
| Needing replayable event history (event sourcing, analytics pipelines) | Kafka-compatible log (Redpanda), with a bigger box |

---

## 8. Core algorithms

### 8.1 Quorum verdict per round

**Definitions**
- `R` = regions selected for the monitor (e.g. 3).
- A **round** is identified by `(monitorId, scheduledAt)`.
- `dispatchedAt` = the dispatch tick that sent the round's checks. All regions are dispatched on the same tick (section 6.5.1), so a round has one `dispatchedAt` in every region. It can be up to one batch window (20 s) after `scheduledAt`, or almost immediately for fast-lane rounds.
- Round deadline = `dispatchedAt + maxTimeout + transit + grace`: **one value per round, the same in every region**. For rounds sent on a normal tick, `maxTimeout` is the largest timeout any monitor may have (30 s), so the deadline covers every call of that tick in every region, however the checks were grouped into calls; a fast check never becomes late because a slow neighbour shares its call. A fast-lane round is sent in calls of its own, so there `maxTimeout` is that monitor's own timeout. transit = 5 s (the dispatcher's allowance for the Lambda call), grace defaults to 5 s. Each check still has its own timeout inside the probe. The scheduler writes the deadline into every entry as `deadlineMs`; because all regions carry the same value, the evaluator can't close a round early on a shorter regional deadline.
- A result's arrival time is `receivedAt`: when the scheduler got the probe's response. It is written into the entry, so a backlog in the stream never makes a result late either.
- A region's result is **eligible** if `receivedAt <= deadline` **and** its entry's probe health is not `UNHEALTHY` (canary check, section 6.7).
- A region is **settled** by its first entry in the round; later entries for that region are stored but ignored. A `PROBE_UNAVAILABLE` entry (the probe call failed) settles its region **without voting**, so the round closes as soon as every region is settled instead of waiting for the deadline.
- **Closing rounds without the wall clock:** a round whose results haven't all arrived closes once `watermark > deadline`. The evaluator's watermark is `T` from the **latest `WATERMARK` entry (section 6.5.2) such that every entry before it in the stream has been committed and acknowledged, or moved to the dead-letter stream**. The scheduler appends every result it received before `T`, including results buffered during a Redis outage, before that marker; so once everything before the marker is processed, no on-time vote can still be missing. A pending entry (read but not yet committed, e.g. its transaction failed and is being retried in place, D1) holds the watermark at the last marker **before** it, whatever its own timestamp, even if it was appended late after an outage. Because the rule uses the stream's markers rather than the wall clock, a backlog is judged exactly as live processing would have judged it.

**When the round closes** (all eligible results in, or the deadline passed):
```
eligible   = results from healthy probes, received before deadline
failures   = count(eligible where ok == false)
reporting  = count(eligible)
quorum     = monitor.quorum ?? floor(len(R)/2) + 1      # majority of configured regions

if reporting < min(2, len(R)):            verdict = UNKNOWN    # not enough data → hold state
elif failures >= quorum:                  verdict = DOWN
elif failures > 0:                        verdict = DEGRADED
else:                                     verdict = UP
```

**State machine on top of verdicts**
- `consecutiveDown` / `consecutiveUp` counters per monitor.
- UP and DEGRADED add one to `consecutiveUp` and reset `consecutiveDown`: DEGRADED means up for most users, so it counts toward recovery.
- DOWN adds one to `consecutiveDown` and resets `consecutiveUp`.
- UNKNOWN changes neither counter, nor the displayed verdict (no flapping when our own probes are sick).
- Open an incident when `consecutiveDown >= failureThreshold` (default 2 rounds).
- Resolve when `consecutiveUp >= recoveryThreshold` (default 2 rounds).
- DEGRADED is shown on the UI and, if the user enables it, sent as a low-priority notification after N consecutive DEGRADED rounds.

**Edge cases the tests must cover**
- One region's result is received after the deadline → ignored for the verdict (still stored, flagged `late=true`).
- The evaluator catches up on a 10-minute backlog → rounds are judged by `receivedAt` and the watermark, not by when entries are read, so the verdicts match what live processing would have produced.
- A check waits the full 20 s batch window before dispatch → its deadline counts from `dispatchedAt`, so the wait doesn't make it late.
- A result buffered by the scheduler during a Redis outage is appended later with its original `receivedAt`, before the next producer watermark, so its round is still open and the result counts. Results the scheduler had to **drop** (buffer full) never arrive; their rounds are decided from the votes that arrived (UNKNOWN only if fewer than 2 remain). Covered by the Redis-restart chaos test.
- One result's transaction fails and the entry stays pending → the watermark stays at the last marker before it, so no round whose deadline is after that marker closes without it; it is retried in place, or under the D18 rules it goes to the dead-letter stream and the watermark moves on.
- The dispatcher retries a batch after a timeout, but the first call actually succeeded → duplicate result for the same (round, region): idempotent upsert, counted once.
- Scheduler failover re-sends a round → same `roundId`, so the evaluator treats it as a duplicate. A round that was in flight when the old scheduler died is either completed (if re-sent) or decided from the votes that arrived; a missing vote never counts as a failure.
- A slow failed round closes after later rounds of the same monitor (e.g. overlapping fast-lane rounds) → verdicts are applied in `scheduled_at` order and stale ones ignored (section 6.6), so it can't open an incident after recovery.
- Evaluator crash after reading entries but before `XACK` → the new leader re-claims them (`XAUTOCLAIM`) → idempotent insert, each vote counted once.
- All probes unhealthy (our network is down) → UNKNOWN; *system* alert to the operator (you), not to users.
- Monitor config changes mid-round (regions removed) → close the round using the config snapshot taken when the round started.

### 8.2 Latency anomaly: EWMA per (monitor, region)
Separate per region, because Singapore → a US server is legitimately slower than Virginia → the same server.

```
α = 0.1                                   # smoothing; ≈ last ~20 samples matter most
on each successful check with latency x (use log(x): latency is skewed):
    y       = ln(x)
    diff    = y - mean                    # deviation from the baseline BEFORE this sample
    z       = diff / sqrt(var + ε)        # 1. score against the previous variance
    anomaly = (warmedUp and z > 4)        #    warm-up: at least 30 samples
    w       = anomaly ? α/4 : α           # 2. anomalies update the model with a quarter weight
    mean    = mean + w·diff               # 3. then update the model
    var     = (1-w)·(var + w·diff²)       #    exponentially weighted variance
```
- **Score first, update second.** If the variance were updated before scoring, it would already contain the current deviation: with α = 0.1 the new variance is at least 0.09·diff², which caps z at about 3.3, so `z > 4` could never fire. A unit test must cover this.
- The quarter weight for anomalies means one spike doesn't shift the baseline.
- State is a few floats per (monitor, region), kept in memory and snapshotted to Postgres every minute.
- Why EWMA over the current 10-sample z-score: constant memory, adapts gradually, needs no DB query per check, and the log transform handles skewed latency. *(ADR.)*

### 8.3 Regression: CUSUM changepoint detection
Detects a **sustained** shift, which EWMA anomalies flag only as a series of spikes.

```
on each check (log-latency y, baseline mean μ and σ from a slow EWMA, α=0.01):
    k = 0.5σ      # allowance: ignore shifts smaller than half a sigma
    h = 8σ        # decision threshold
    S = max(0, S + (y - μ - k))
    if S > h:  regression detected at the point where S last was 0
               → emit regression event {before: exp(μ), after: recent median}, reset S, re-baseline
```
- The emitted event goes through correlation (section 8.4) to attach any deploy in the previous 15 min.
- Tuning `k` and `h` is done against recorded data from the chaos target (known shift times), and the chosen values are written in the ADR with the measured detection delay and false-positive rate.

### 8.4 Incident correlation (grouping)
When an incident opens, look for other incidents opened in the last **5 minutes** for the same user (or, for system-level insight, across all users anonymously) and score shared features:

| Shared feature | Weight |
|---|---|
| Same resolved IP | 3 |
| Same /24 (IPv4) or /48 (IPv6) | 2 |
| Same ASN (from a local GeoLite2-ASN database) | 2 |
| Same authoritative DNS provider (NS records) | 2 |
| Same error class | 1 |
| Same failing region set | 1 |
| A deploy event for a linked service in the last 15 min | 3 |

If score ≥ 4, join the existing group; the group page names the likely common cause: *"4 monitors failing since 14:02. All resolve to ASN 13335 (Cloudflare) and fail with TLS_HANDSHAKE. Likely a provider-side problem."*

For **regional network issues**: if more than 30% of *all* monitors on a probe fail in one round while other probes see them UP, flag the probe/region as having a network problem (a system event) instead of opening user incidents.

### 8.5 Cold-start detection
For a monitor, a slow check is labelled **COLD_START** instead of an anomaly when:
- the time since the previous request from *any* region to that host was > the idle threshold (default 5 min, or learned), **and**
- the TTFB is > 3× the region's EWMA baseline, **and**
- the next check (within the same round from another region, or the next round) is back to normal.

Over time, if > 50% of post-idle checks are cold starts, show a suggestion: *"This service appears to sleep when idle (cold starts ≈ 2.8 s). Typical of free hosting tiers."*

### 8.6 Exactly-once alert *effects* (outbox pattern)
Goal: an alert is sent **once** even if processes crash at any point.

1. The evaluator writes the incident change **and** one `outbox` row per channel to notify (`id`, `idempotency_key = incidentId:eventType:occurrence:channelId`, `payload`, `status = PENDING`, `attempts = 0`, `next_attempt_at = now()`) in **one Postgres transaction**. Both happen or neither.
   - `payload` is **payload v1** (D50): `{v: 1, event, incidentId, monitor: {id, name, host}, errorClass, failingRegions, expectedRegions, summary, firstFailureAt, openedAt, resolvedAt}`. `host` is the target's host only, never the full URL (a path or query can hold secrets). The notifier can't read `monitors`, so the payload carries everything a message needs. Fixtures: `proto/testdata/alert_payload_{down,recovered,missed}.json`. A cron job has `host` `""` and the region `hb`.
   - A **monitor notice** (D79) has `incident_id` NULL and payload `{v: 1, event, monitor: {id, name, host}, summary, at, facts: [{label, value}], data}`. For `CERT_EXPIRY`, `data` is `{notAfter, daysLeft, warningStepDays, issuer, certificateHost?}`; `certificateHost` is set when a followed redirect led to another host, whose certificate this is. For `REGRESSION`, `data` is `{changepointAt, cities: [{region, city, beforeMs, afterMs}], deploy: {service, version, deployedAt} | null}`. Fields may be added, never renamed or removed: users' webhooks get this JSON. Fixture: `proto/testdata/notice_payload_cert.json`.
   - A channel qualifies when a policy for the monitor lists the event, the channel is enabled and, for EMAIL, verified. Key `inc:<incidentId>:<EVENT>:<occurrence>:<channelId>`.
   - `occurrence` is 0 for the first notification of an event and increases by 1 for each **re-notification** (section 4.8). The evaluator stores it on the incident (`notify_count`, `last_notified_at`) and increments it in the same transaction that writes the new outbox rows, so every reminder gets a new key while retries of one notification keep the same key.
2. The notifier claims rows with `FOR UPDATE SKIP LOCKED` (section 6.8), setting `status = SENDING`, `attempts + 1` and a 60 s lease in `next_attempt_at`. A notifier that crashes mid-send loses its lease, and the row is reclaimed after it expires.
3. Before sending, it checks `alert_deliveries` for a success with that `idempotency_key` (the unique index `alert_deliveries_one_success`); if found, it marks the row `DELIVERED` and skips it. Disabled channels, unverified email channels and a `DOWN` whose `RECOVERED` is already done are skipped the same way.
4. It sends, then in one transaction records the attempt in `alert_deliveries` (HTTP status, latency, error) and sets the outbox row to `DELIVERED`, conditional on still holding the claim (`id`, `claimed_by`, `attempts`).
5. On a retryable failure (408, 429, 5xx, network): `next_attempt_at = now() + backoff(attempts)` with backoff `5s, 30s, 2m, 10m, 30m, 1h, 2h, 4h` (a 429's `Retry-After` wins when longer), `status = PENDING`. A permanent failure (3xx, other 4xx, invalid config, blocked address) fails at once. After 8 attempts: `status = FAILED` (the dead-letter state) and an `ALERT_FAILED` event, visible in the UI with a **"retry"** button that resets it to `PENDING` with `attempts = 0`.
6. A cleanup job deletes `DELIVERED` outbox rows older than 7 days (the `alert_deliveries` log is kept for 90 days).

*Honest note for the ADR:* the receiver (Discord, Slack) is not transactional, so a crash **after** a successful send but **before** step 4 is recorded can still double-send. This is "at least once delivery, effectively once in practice": at most one duplicate, never a lost alert. Email (Resend `Idempotency-Key`) and the generic webhook (`X-Keepalive-Idempotency-Key`) carry the outbox key so receivers can de-dup. Ordering is kept per channel only: one channel's rows are sent one after another in claim order.

### 8.7 Accuracy meter (ground truth)
The chaos target knows the true state at every moment (from its mode change log). A background job compares it with what Keepalive concluded for the demo monitors:
- **Detection time:** mode → `down_all` at T0; incident opened at T1; record T1 − T0. Show the median and the slowest over 90 days.
- **False alerts:** incidents opened while the truth was `healthy`, `flaky` or `down_region` (single region). **Target: 0.**
- **Missed outages:** outages (`down_all`, `tls_expired`) of at least 5 minutes with no incident by 60 s after their end. Shorter ones without an incident, and ones that began while an earlier incident was open, are excluded and counted.
- **Held back:** `down_region` or `flaky` periods with a failing city and no incident.
- **Recovery time:** restore → resolved.

`GET /api/v2/accuracy` (public, cached for 60 s) returns the totals of the last 90 days. The landing page shows them from 20 judged outages in 5 sessions on, with missed outages and false alerts in the same size. Outages without a result are counted for the last 30 days, because older clicks are deleted.

This turns "never cries wolf" from a slogan into a **measured number on a public page**.

---

## 9. Data model

PostgreSQL 16 + TimescaleDB. Prisma stays for the API's configuration tables; the Go services use `pgx`. The hypertable and continuous aggregates are created by **raw SQL migrations** (Prisma doesn't model Timescale features).

### 9.1 Configuration tables (summary)

```text
users(id, email, email_verified_at?, password_hash?, is_guest, guest_expires_at?, created_at)
user_identities(provider, provider_subject, user_id, email?, created_at)  -- Google / GitHub logins; PK (provider, provider_subject)
refresh_tokens(id, user_id, token_hash, expires_at, revoked_at?)      -- replaces users.refreshToken; multi-device
oauth_grants(id, user_id, client_id, client_name, app_host?, scopes[], access, monitor_ids[]?, created_at, last_used_at?, expires_at, revoked_at?)  -- connected apps
oauth_codes(code_hash, user_id, client_id, client_name, app_host?, redirect_uri, code_challenge, scopes[], access, monitor_ids[]?, expires_at, used_at?, grant_id?)
oauth_tokens(token_hash, grant_id, kind, expires_at, used_at?)
monitor_changes(id, user_id, monitor_id, grant_id, app_name, app_host?, kind, incident_id?, changes, sealed?, risky, at, undone_at?)  -- by apps
app_writes(id, user_id, grant_id, at)                                 -- for the limit
monitors(id, user_id, type, name, target, method, headers_enc?, body?, expect_status, keyword?,
         keyword_mode?, timeout_ms, interval_s, regions[], quorum?, failure_threshold,
         recovery_threshold, may_sleep, paused, tags[], created_at, updated_at)
heartbeats(monitor_id PK→monitors, token_hash, period_s | cron, grace_s, last_ping_at?)
notification_channels(id, user_id, type, config_enc, name, verified_at?, enabled)
notification_policies(monitor_id, channel_id, events[], quiet_hours?, renotify_minutes?)
status_pages(id, user_id, slug, title, custom_domain?, show_urls, created_at)
status_page_monitors(status_page_id, monitor_id, display_name, position)
deploys(id, user_id, service, version, commit?, url?, created_at)
monitor_deploy_links(monitor_id, service)
probes(id, region, provider, version, last_heartbeat_at, health)
```

### 9.2 Time-series

```sql
CREATE TABLE check_results (
  scheduled_at  timestamptz NOT NULL,        -- the round's scheduled time: identical for retries
  started_at    timestamptz NOT NULL,        -- when the probe actually started the check
  received_at   timestamptz NOT NULL,        -- when the scheduler received the probe's response
  monitor_id    uuid        NOT NULL,
  round_id      text        NOT NULL,        -- monitorId:scheduledAtMs
  region        text        NOT NULL,
  probe_id      text        NOT NULL,
  ok            boolean     NOT NULL,
  status_code   smallint,
  error_class   text,
  error_detail  text,                        -- truncated
  dns_ms        integer, connect_ms integer, tls_ms integer, ttfb_ms integer, total_ms integer,
  resolved_ip   inet,
  is_anomaly    boolean NOT NULL DEFAULT false,
  is_cold_start boolean NOT NULL DEFAULT false,
  late          boolean NOT NULL DEFAULT false,
  -- Timescale requires the partitioning column in every unique index. Partitioning by
  -- scheduled_at (deterministic per round) instead of the probe's start time keeps the
  -- key effectively (monitor_id, round_id, region): a retried batch maps to the same row.
  UNIQUE (monitor_id, round_id, region, scheduled_at)
);
SELECT create_hypertable('check_results', 'scheduled_at', chunk_time_interval => interval '1 day');
-- compress chunks older than 3 days, segmented by monitor_id; drop raw data after 30 days
-- continuous aggregates: check_results_1m, check_results_1h (count, ok count, p50/p95 via percentile_agg)
-- the 1h aggregate keeps 1 year; status page uptime bars come from the 1h aggregate
```

```text
rounds(monitor_id, round_id, scheduled_at, verdict, failures, reporting, closed_at)   -- hypertable too
incidents(id, monitor_id, group_id?, status, opened_at, acknowledged_at?, resolved_at?,
          error_class, summary, notify_count, last_notified_at?)   -- notify_count feeds the outbox key
incident_events(id, incident_id, at, kind, data jsonb)            -- the timeline
incident_groups(id, user_id?, opened_at, cause_summary, features jsonb)
monitor_state(monitor_id PK, verdict, consecutive_down, consecutive_up, ewma jsonb, cusum jsonb,
              updated_at)                                         -- evaluator snapshot (every minute)
outbox(id, idempotency_key UNIQUE, channel_id, event_type, payload jsonb, traceparent,
       status, attempts, next_attempt_at, locked_until?, created_at, delivered_at?)
       -- index on (status, next_attempt_at)
alert_deliveries(id, idempotency_key, channel_id, attempt, status, http_status?, latency_ms?,
                 error?, at)
chaos_truth(session_id, at, mode)                                  -- accuracy meter input
```

### 9.3 Data volume estimate
- 1,000 monitors × 3 regions × 1 check/min = **4.3 M rows/day**. Raw, about 150 bytes/row → ~650 MB/day uncompressed; Timescale compression typically reduces time-series data like this by 10×+ (measure it and put the real number in the ADR). With 3-day uncompressed and 30-day retention, a few GB of disk. That fits on a small VM.
- Realistic early usage (a few hundred monitors) is a fraction of that.

---

## 10. Observability

### 10.1 Instrumentation
- **OpenTelemetry SDKs** in every service (Go: `go.opentelemetry.io/otel`; Node: `@opentelemetry/sdk-node`).
- **Traces:** one trace per round: `scheduler.dispatch` → `probe.check` (with child spans per phase: dns, connect, tls, ttfb) → `scheduler.xadd` → `evaluator.process` → `evaluator.verdict` → `notifier.send`. Trace context travels in the HTTPS request headers to the probes, in the `tp` field of stream entries, in a `traceparent` field of pub/sub payloads, and in a column of each outbox row.
- **Metrics** (via the OTel Collector, exported as Prometheus-compatible):

| Metric | Type | Labels | Definition |
|---|---|---|---|
| `schedule_drift_ms` | histogram | | Scheduler: the dispatch start minus the tick's nominal time |
| `checks_dispatched_total` | counter | region | Scheduler: checks sent to a region's probe |
| `probe_check_duration_ms` | histogram | region, outcome | Scheduler: each check's `total_ms` as the probe reported it; `outcome` is `ok` or `fail` |
| `probe_inflight` | gauge | region | Probe calls in flight |
| `results_processed_total` | counter | | Evaluator: results committed to Postgres |
| `result_to_verdict_ms` | histogram | | Evaluator: only rounds closed `ALL_REPORTED`; the commit time minus the round's newest `received_at` |
| `round_verdicts_total` | counter | verdict | Evaluator: rounds closed, by verdict |
| `results_stream_entries` | gauge | | Every evaluator replica: entries in `ka:results` |
| `results_stream_oldest_age_seconds` | gauge | | Every evaluator replica: age of the oldest entry |
| `results_stream_lag` | gauge | | Every evaluator replica: entries not yet read by the group, from `XINFO GROUPS`; absent while Redis reports no lag |
| `results_stream_lag_seconds` | gauge | | Every evaluator replica: the newest entry's time minus the oldest pending entry's time (or the last delivered ID's time when nothing is pending) |
| `results_stream_pending` | gauge | | Every evaluator replica: entries read but not yet acknowledged |
| `results_dropped_total` | counter | | Scheduler: results dropped because the publisher's buffer was full |
| `probe_batch_duration_ms` | histogram | region, outcome | Scheduler: one probe call, retry included; `outcome` is `ok` or `unavailable` |
| `redis_publish_errors_total` | counter | channel | Failed `PUBLISH` calls (`ka:live` for the evaluator) |
| `dead_letter_total` | counter | | Evaluator: entries moved to `ka:results:dead` |
| `alert_delivery_ms` | histogram | channel_type, outcome | Notifier (`service.name = notifier`, D65): the row's finish time minus `outbox.created_at`, for `delivered` and final `failed` |
| `outbox_pending` | gauge | status | Notifier: outbox rows that are `PENDING`, `SENDING` or `FAILED`, counted at collection (2 s timeout) |
| `leader_status` | gauge | | Scheduler and evaluator: 1 while this replica holds its leader lock, else 0 |
| `probe_health` | gauge | region | Scheduler: the region's last reported probe health |
| `politeness_skipped_total` | counter | region, reason | Scheduler: checks not sent because of the per-host or concurrency limits |
| `fast_lane_rounds_total` | counter | kind (`created`, `break_it`), lane (`fast`, `tick`) | Scheduler: fast-lane rounds, and whether they went out at once or waited for the tick because the monthly budget was spent (D60) |
| `schedule_size` | gauge | | Scheduler: monitors in the schedule |
| `backup_last_success_timestamp_seconds` | gauge | | Backup job: Unix time of the last successful backup |
| `alert_delivery_ms` | histogram | channel_type, outcome | |
| `outbox_pending` | gauge | status | |
| `sse_connections` | gauge | | |

- **API metrics:** the API exports `sse_connections` (an up-down counter of open live streams) and `redis_publish_errors_total{channel}` over OTLP/HTTP every 60 s with `service.name=api`, when `OTEL_EXPORTER_OTLP_ENDPOINT` is set; otherwise metrics are off.
- **Export:** metrics only, OTLP/HTTP to `OTEL_EXPORTER_OTLP_ENDPOINT` every 60 s; when it is unset, metrics are no-ops. `service.name` is `api`, `scheduler`, `evaluator` or `backup`. Instruments carry no unit, so the names above survive the OTLP-to-Prometheus translation unchanged. Millisecond histograms use the buckets 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000 and 30000. Span export comes later; until then, logs carry the correlation.
- **Log correlation:** every log line about a request, round or probe call carries `trace_id`, the 32 lowercase hex of the W3C `traceparent`. One id follows API request → `MonitorEvent.traceparent` → fast-lane round → probe call (`probe call` in the scheduler, `batch` in the probe) → stream entry → `verdict changed` in the evaluator → LiveUpdate.
- **Logs:** structured JSON with `trace_id`, shipped by the collector. In the API, every line written while handling a request carries that request's `trace_id`: the trace id of a valid incoming `traceparent` header, else a new one. The API writes one `request` line per request (`method`, `path` without the query string, `status`, `ms`, `request_id`, `trace_id`); `/healthz` is not logged.
- **Cardinality rule:** never use `monitor_id`, a user id or a URL as a metric label (it would blow the free tier's series limit). Per-monitor data lives in Timescale, not in metrics.

### 10.2 Backend for telemetry **[Proposal]**
**Grafana Cloud free tier** at the start: reportedly 10k active metric series, 50 GB of logs/traces ingest, 14-day retention. That's ample if the cardinality rule above is followed (**verify current limits on grafana.com**). It costs nothing in RAM on the VM. Fallback if limits change: self-hosted Prometheus + Loki + Tempo + Grafana on a second small VM (about €6/month).

Public dashboard: a Grafana **public dashboard / snapshot** link, plus the custom "Under the hood" page (section 4.12) which reads from our own API (backed by a small `/api/v2/system/stats` endpoint), so it works without exposing Grafana.

### 10.3 SLOs (shown publicly)

| SLO | Target | Measured from |
|---|---|---|
| Schedule drift p99 | < batch window (20 s) + 1 s; < 1 s with always-on probes (upgrade path) | `schedule_drift_ms` |
| Result → verdict p99 | < 5 s | `result_to_verdict_ms` |
| Verdict → alert delivered p95 | < 30 s | outbox `created_at` → delivery |
| False alerts on ground-truth targets | 0 per 30 days | accuracy meter |
| Detection time on ground-truth outages p95 | < interval × threshold + 30 s | accuracy meter |
| API availability (external checker) | 99.5% | external uptime service |

Plus operator alerts (to you). They live in `infra/observability/alerts.yaml` as Prometheus rules, are tested with `promtool test rules` in CI, and are synced to Grafana Cloud's Mimir ruler on deploy with the namespace `keepalive` (D43). All are labelled `severity: page`. Metrics are exported every 60 s (D40), so "no leader" means no leader for 1 min.

| Alert | Fires when |
|---|---|
| `LeaderMissing` | No scheduler or evaluator leader (or no `leader_status` series) for 1 min |
| `ResultsStreamLag` | Results stream lag > 60 s for 5 min |
| `StreamBudgetHalf` | The results stream holds > 400,000 entries or its oldest entry is > 6 h old, for 5 min |
| `ProbeRegionUnavailable` | More than half of a region's probe calls are unavailable, for 5 min |
| `AllProbesUnhealthy` | Every probe region is unhealthy for 2 min |
| `ResultsDropped` | Any result was dropped in the last 10 min |
| `DiskAlmostFull` | The VM's root filesystem is > 80 % full for 10 min |
| `BackupFailed` | No successful backup for 26 h, or none recorded in 3 days |
| `OutboxBacklog` (M4, D65) | `sum(outbox_pending{status=~"PENDING\|SENDING"}) > 50` for 10 min |
| `NotifierMissing` (M4, D65) | `absent(outbox_pending)` for 5 min: the notifier is down or not exporting |
| `PingAddressDown` (M5) | `max(heartbeat_ingest_up) < 1`, or absent, for 5 min: missed cron job runs aren't reported meanwhile |
| `CronRunsUnjudged` (M5) | `heartbeat_misses_total{result="ingest_gap"}` rises in every 65 min window for 90 min: a steady rise, not the one batch of a deployment |

`FAILED` rows are not alerted (the user sees them and can retry); a growing backlog is.

---

## 11. Security and abuse prevention

A public demo that makes requests to user-supplied URLs is an attractive tool for attackers. Treat this section as non-negotiable (anti-goal A3).

| Threat | Control |
|---|---|
| **SSRF** (reach internal networks / cloud metadata) | Validate in the API (existing `ssrf.ts`); **enforce at dial time in the probe** (Go `Dialer.Control` blocks private, loopback, link-local, CGNAT, metadata, reserved, IPv4-mapped IPv6). No redirects by default; when enabled, each hop re-validated. Probes run in VMs with no access to anything internal anyway |
| **DDoS amplification** via many monitors on one victim | Identical checks sent once per region per dispatch, and a per-(region, target host) cap of 1 req/s on average (burst = tick seconds), both enforced by the scheduler leader (only our own demo target hosts in `KA_POLITENESS_EXEMPT_HOSTS` skip the host cap, D61); excess checks become missing votes, never DOWN (section 6.7, M3 D31); at most `KA_PROBE_CONCURRENCY` calls in flight per region (D32); per-account monitor caps; minimum intervals; a target-host denylist (`KA_TARGET_DENYLIST`: comma-separated host suffixes; a monitor whose host is a listed suffix or one of its subdomains is refused with 400 `TARGET_DENIED` on create and update, checked before DNS resolution; monitors that already exist when a host is added are paused by the operator with one SQL `UPDATE`, D34); guests limited further |
| **Port scanning and spam** through monitors | At most 50 new `host:port` pairs per user per UTC day, all types, on create and edit (`ka:rl:target:<userId>:<YYYYMMDD>`, 429 `TARGET_DAILY_LIMIT`); a pair one of the user's monitors already uses is free. Without Redis, new TCP and TLS pairs are refused (503 `TRY_LATER`) and HTTP passes. Port 25 is refused for every type (400 `PORT_NOT_ALLOWED`). The denylist, SSRF rules and per-host cap apply to every type |
| **Guest abuse** | Guest creation rate limited per IP (e.g. 5 per hour) through Redis; Cloudflare Turnstile (free) on "Try it" if abuse appears; guest data expires after 24 h |
| **Request floods** | The API's general limit per 15 minutes: 1,200 per user with a verified access token (guests together also 3,000 per address), and 300 per address for everything else, also a forged or expired token. An unknown ping token gets no Redis key of its own: it counts toward its address (60 per 15 minutes, then 429). A valid ping is never limited by its address, so jobs behind a shared address can't block each other |
| **Probe impersonation / misuse** | Probe function URLs accept only HMAC-signed batches (per-region secret, timestamp, 30 s replay window). Lambda reserved concurrency capped (e.g. 5) so a leaked URL can't run up a bill. Results only enter the system through the dispatcher's response, never by direct publishing |
| **Secrets in monitor headers** (e.g. API keys) | Encrypted at rest (AES-256-GCM, key from env / a secrets file); never returned in full by the API; never logged |
| **Webhook receivers spoofing** | Outgoing webhooks signed with HMAC-SHA256 per channel secret |
| **Message injection** (a monitor named `@everyone` or `<https://evil\|click>`) | User text is escaped per channel: Discord markdown and mentions (`allowed_mentions` empty), Slack `&`, `<`, `>`, HTML in email |
| **SSRF through notification webhooks** (a webhook URL pointing at an internal service) | Generic webhook URLs are checked when saved **and** at connection time by the notifier, with the same rules as the probe: private, loopback, link-local, CGNAT, metadata and reserved ranges are blocked after DNS resolution (D53: `node:https` with a checking `lookup`, private IP literals refused before connecting, since Node skips `lookup` for literals). HTTPS only; redirects are never followed (Node has no redirect logic, so a 3xx fails the row). Discord (`discord.com`/`discordapp.com` `/api/webhooks/<id>/<token>`) and Slack (`hooks.slack.com/services/…`) channels only accept their official webhook hosts. On save a webhook URL must also resolve only to public addresses (400 `UNSAFE_TARGET`), and Discord/Slack off their hosts give 400 `UNOFFICIAL_HOST`. Every rule is checked again at send time, so rows written before a rule changed are refused too. Responses are read up to 4 KB |
| **Heartbeat token leakage** | Tokens are random 128-bit values, stored hashed; the URL is the only secret; can be rotated |
| **AI assistants** (a leaked read token, or a monitored site that writes instructions to the assistant) | A token of its own scope that only reads, can be revoked, and is stored as a hash; no cookies on the route; no tool that writes; no secrets in any answer; outside text cut and kept in its own fields (section 4.13) |
| **Apps that sign in through the browser** (section 4.13) | A stolen code needs the PKCE secret and is used once. Return addresses are compared as text, so a code can't be sent elsewhere. A look-alike app is shown by the host of its document. A request belongs to the member who opened the page and needs a press on Allow; the page can't be framed (`frame-ancestors 'none'`). An app's document is loaded for signed-in members only, under a limit and with the SSRF rules above. Any program on the member's own computer can ask in the name of an app like Claude Code; the page says so and asks to continue only if the member started it |
| **Auth** | Existing JWT cookies, plus: refresh tokens hashed and stored per device; login doesn't reveal whether an email exists; `trust proxy` set correctly; CSRF protection is covered by SameSite=strict cookies plus checking the `Origin` header on state-changing requests; a password reset revokes all refresh tokens and marks older access tokens as revoked in Redis (`ka:sess:revoked:<userId>`, 15 min), checked on every request, by open live streams and before a provider is linked. If Redis is down, an old access token lives at most 15 minutes |
| **Password guessing** | Two limits: 20 requests per 15 minutes per address on `/auth`, and 10 failed passwords per 15 minutes per account, counted from the first failure. Over the second one, every attempt gets 429 `ACCOUNT_LIMITED` with `Retry-After`, before any password check or database query. The answer is the same for a right password and for an address without an account, and refused attempts don't make the wait longer. `POST /login` and `POST /confirm-email/resend` share the count; a sign-in clears it, and an error other than a wrong password doesn't count. Someone else's guesses can't keep the owner out: a browser that signed in with a password before, or that completed a password reset, holds a signed cookie (`ka_kb`, 180 days, valid for that account only) and has its own count, and GitHub and Google sign-in have no such limit. When Redis is down both limits let requests through, like the other limits, and the API logs a warning |
| **Social sign-in (Google, GitHub)** | Authorization code flow with PKCE and a single-use `state` (stored in Redis, 10 min TTL) against login CSRF. The flow is **bound to the browser that started it**: a random value in a short-lived, HttpOnly, `SameSite=Lax` cookie is set when sign-in starts, its hash is stored with the `state`, and the callback is rejected unless they match, so an attacker can't hand a victim the callback of a flow the attacker started; Google ID tokens verified (signature from Google's published keys, `iss`, `aud`, `exp`, `nonce`); GitHub email used only if verified; exact redirect URIs registered; accounts linked only by an already signed-in user, never by matching email; provider tokens discarded after sign-in |
| **Supply chain / CI** | Dependabot or Renovate; `npm audit` and `govulncheck` in CI; images signed (cosign) **[stretch]** |
| **Cost blow-up** | AWS budget alert at **$1**; Lambda reserved concurrency cap; global monitor cap enforced in the API; Cloudflare in front of everything |

---

## 12. Hosting and cost

> **Budget: about $1–2 per month in total.** The design below costs **~$1/month**: only the domain name is paid; everything else uses free tiers.
> Prices and free-tier limits come from web research on **2026-12-08**. Several providers changed them during 2026, and sources didn't all agree, so **check each on the provider's own page before relying on it.** Links are in 12.7.

### 12.1 The $1/month setup

| Part | Where | Cost |
|---|---|---|
| Core VM (API, scheduler ×2, evaluator ×2, notifier, chaos target, Postgres + Timescale, Redis, OTel collector) | **Oracle Cloud Always Free**, Ampere A1 Arm VM: up to **2 OCPU / 12 GB RAM** (after the 2026 cut), 200 GB block storage total | $0 |
| Probes in 3 regions | **AWS Lambda** always-free tier: Frankfurt, Virginia, Singapore (section 6.7) | $0 |
| Landing page + React app, DNS, TLS edge, CDN, status page caching | **Cloudflare** free plan + **Cloudflare Pages** | $0 |
| Telemetry (metrics, logs, traces) | **Grafana Cloud** free tier (reportedly 10k series, 50 GB logs/traces, 14-day retention) | $0 |
| Backups | **Cloudflare R2** free allowance (or Backblaze B2) | $0 |
| Email alerts | a transactional email API with a free tier (Resend / Postmark: verify limits) | $0 |
| Container images | GitHub Container Registry (free for public repos) | $0 |
| CI/CD | GitHub Actions (free for public repos) | $0 |
| External check of our own stack | a free tier of a third-party uptime checker | $0 |
| **Domain** | any registrar, `.com` / `.dev` ≈ $10–15/year | **~$1/month** |
| **Total** | | **~$1/month** |

*Even cheaper:* skip the domain and use the free `*.pages.dev` hostname for the frontend plus a free subdomain for the API. Possible, but a real domain looks much better to recruiters, and Cloudflare's features (status-page caching rules, origin protection) work best on your own domain.

### 12.2 Sizing the core on 2 OCPU / 12 GB (Arm)

| Service | Expected RAM |
|---|---|
| Postgres + TimescaleDB (shared_buffers ~2 GB) | 3–4 GB |
| api (Node) | ~300 MB |
| notifier (Node) | ~200 MB |
| scheduler ×2, evaluator ×2 (leader + standby each), chaos-target (Go) | ~30–150 MB each |
| Redis (maxmemory 768 MB) | ~100–500 MB |
| OTel collector | ~150 MB |
| Caddy | ~50 MB |
| **Total** | **~5–6 GB**, leaving headroom |

All images must be built for **arm64** (multi-arch builds in CI).

**As built (M3):** `infra/compose/docker-compose.prod.yml`, compose project `keepalive`: `db` (`shared_buffers=2GB`, `effective_cache_size=6GB`), `redis`, `api`, `scheduler-a/b`, `evaluator-a/b`, `otel-collector` and `caddy`, plus the one-shot `migrate` and `db-roles` (profile `tools`). Every container logs to json-file (10 MB × 3), which the collector tails and ships to Grafana Cloud.

**As built (M4):** two more services. `notifier` runs the API image with `node apps/api/dist/src/notifier/main.js` and its own login `ka_notifier_svc` (D48); no ports. `chaos-target` runs the Go image with `/usr/local/bin/chaos-target` (D56) and publishes `127.0.0.1:3100` (Caddy's `target.<domain>` site proxies to it) and `8443` on all interfaces: `expired.target.<domain>` is a DNS-only record, so the probes reach the chaos target's own expired certificate directly. 8443 is the one port besides Caddy that faces the internet, on purpose; Docker-published ports bypass ufw, which here is what we want (D57). The Oracle security list needs ingress TCP 8443.

### 12.3 Making a free core reliable enough for a public demo

The Oracle free tier is the biggest risk in this plan. Known issues from the research: Oracle **halved** the Always Free Arm allowance in mid-2026 (instances over the new limit were reportedly disabled, then deleted); long-standing reports of **idle free instances being reclaimed**; and free Arm capacity **sometimes unavailable** in some regions. Mitigations:

1. **Stay inside the limits:** one VM at exactly 2 OCPU / 12 GB or less. Never exceed the documented allowance.
2. **Idle reclamation:** a monitoring system is busy around the clock, which helps. Many users also **upgrade the account to Pay-As-You-Go**, which reportedly keeps Always Free resources free and exempts them from idle reclamation. **Verify on Oracle's docs before relying on it**, and set an Oracle budget alert at $1 if you do.
3. **Rebuild in 30 minutes:** everything lives in code (Docker Compose, Caddyfile, `infra/bootstrap/bootstrap.sh`, and the probe Lambdas in OpenTofu under `infra/aws`, section 12.5). Rebuilding is: new VM → `DEPLOY_PUBKEY=… bash bootstrap.sh` as root (Docker, user `deploy`, key-only sshd, ufw, `/opt/keepalive`) → copy `.env` and the Origin CA certificate → deploy → restore backup.
4. **Nightly backups** of Postgres to R2 (`pg_dump`, compressed), keeping 14 days; a **monthly restore test** (automated in CI against a throwaway container). **As built (M3, D44):** a systemd timer runs the `backup` compose service at 03:17 UTC: `pg_dump -Fc`, checked with `pg_restore --list`, uploaded with rclone to R2 as `pg/keepalive-<UTC>.dump`, keeping the 14 newest (pruning only after a successful upload). Success pushes `backup_last_success_timestamp_seconds` for the `BackupFailed` alert. `infra/backup/restore-check.sh` restores a dump into a throwaway TimescaleDB (`timescaledb_pre_restore()`, `pg_restore --no-owner --no-privileges`, `timescaledb_post_restore()`) and prints row counts; CI runs it against a local remote, and it runs once by hand at go-live. Monthly automation against R2 waits for January. Restore steps: DATABASE.md section 6.
5. **Static landing page on Cloudflare Pages:** if the core is down, the landing page still loads and shows "live demo temporarily unavailable" with the GIF and the architecture write-up, never a blank error (anti-goal A4).
6. **External uptime check** of the core, so you hear about an outage before a recruiter does.
7. **Fallback host if Oracle fails you:** any $4–6/month VPS (DigitalOcean, Vultr, Hetzner, Linode). That would break the budget, so treat it as a temporary emergency move only.

### 12.4 Staying inside the AWS free tier

- **Account plan:** AWS changed its free tier in July 2025. On the newer "Free plan", reportedly only always-free offers are active, and accounts must move to the **Paid plan** to keep running long-term; always-free allowances (like Lambda's) still apply there and you pay only above them. **Verify the current rules when you create the account.**
- **Budget alert at $1** (AWS Budgets) on day one.
- **Limits built into the design:** batches at most every 20 s per region; Lambda memory 128 MB; reserved concurrency cap (e.g. 5 per region); a global cap on monitors and a 60 s minimum interval enforced in the API.
- **Data transfer:** responses are small JSON; outbound data stays far below AWS's free data-transfer allowance (verify).
- **Capacity at this setup:** with 20 s batches, each region can comfortably run several hundred checks per minute. That's enough for the demo plus a few dozen real users; the global monitor cap protects the free tier.

### 12.5 Deployment mechanics
- **Core:** Docker Compose with **Caddy**, behind Cloudflare. Postgres and Redis are internal (no published ports). **Network edge (M3 D38):**
  - Caddy runs with `network_mode: host` and serves `api.<domain>` with a Cloudflare **Origin CA** certificate (`/opt/keepalive/certs`), SSL mode Full (strict).
  - ufw allows 80/443 only from Cloudflare's published IP ranges, plus SSH (key only, no root). Docker-published ports bypass ufw, so only Caddy faces the internet; the API publishes only `127.0.0.1:3000`.
  - Caddy trusts every peer as a proxy (ufw admits only Cloudflare), takes the client IP from `CF-Connecting-IP` and sends it as `X-Forwarded-For`; the API sets `KA_TRUST_PROXY=1`.
  - Oracle's Ubuntu images ship iptables REJECT rules that would block 80/443 whatever ufw says; bootstrap removes them and only ufw is used. The Oracle VCN security list allows 22, 80 and 443.
- **Probes:** OpenTofu in `infra/aws`. One module (`modules/probe`) applied to three regions by the `probes` root: an arm64 `provided.al2023` Lambda (128 MB, 40 s timeout, reserved concurrency 5, or unreserved if the account quota is too low), a function URL with auth `NONE` (HMAC is checked in code) and both public-invoke permissions, logs kept 3 days (CloudWatch Logs free allowance is small). CI deploys through a GitHub OIDC role that only the `production` environment can assume; state is in a private, encrypted, versioned S3 bucket. A one-time `bootstrap` root creates that bucket, the roles and a $1 budget.
- **CI/CD (GitHub Actions, D39):** CI (lint, tests, `promtool` and `actionlint`) runs on every PR and push. After CI succeeds for a **push** to `v2` that changes more than documentation, `.github/workflows/deploy.yml` runs (also by hand via `workflow_dispatch`), one deploy at a time and never cancelled:
  1. **Images:** `keepalive-{api,go,backup}` are built natively on amd64 and arm64 runners, pushed to GHCR by digest, then merged into one manifest tagged `sha-<12>` and `v2` (never `latest`).
  2. **Probes:** `build-probe.sh`, then `tofu apply` of `infra/aws/probes` with an OIDC-assumed AWS role (no stored AWS keys); it prints `ka_probes`.
  3. **VM:** the release files are rsynced to `/opt/keepalive/releases/<sha>/` and `deploy.sh` runs over SSH (pull, start db and redis, migrate, apply roles, then the rest); a `curl` of `https://api.<domain>/healthz` is the smoke test. Rollback is `deploy.sh` with an older release.
  4. **Alerts:** `mimirtool rules sync` pushes the alert rules to Grafana Cloud.
  5. **Record:** when the probes, VM and alerts jobs all succeeded in the same attempt, a last job stores the commit as a deployment to the GitHub environment `released`.
  - **Documentation only:** `.github/scripts/needs-deploy.sh` skips the images and the deploy when only `docs/` and top-level `.md` files changed since the last recorded commit, and no production job started after that record. Anything unknown, any error included, deploys. A rollback by hand on the server isn't seen, so a documentation push leaves it in place. A run by hand always deploys; use one to apply a changed GitHub variable or secret.
  - A nightly workflow runs the Playwright browser tests against production (section 5.3). Cloudflare Pages builds the frontend from the repo automatically.
- **Deploy trigger and releases (M3 D39):** the deploy runs after CI succeeds for a push to `v2` that changes more than documentation; images are built natively on amd64 and arm64 runners and tagged `sha-<12 hex>` (production never uses `latest`). Each release lives in `/opt/keepalive/releases/<sha>`, laid out like the repo, with a `current` symlink; the 5 newest are kept.
- **`deploy.sh <release-dir> <image-tag>`** writes `KA_IMAGE_TAG` to `/opt/keepalive/release.env`, then: `pull` → `up -d --wait db redis` → `run --rm migrate` → `run --rm db-roles` → `up -d --wait --remove-orphans` → `image prune`. A failed migration stops the deploy before the API restarts. Rollback is `deploy.sh` with an older release and its tag.
- **Migrations:** a one-off container run before the new API version starts.
- **Response headers:** the web build writes Cloudflare Pages' `_headers` file (`apps/web/headers.ts`), and `vite preview` sends the same, so the browser tests run under it.
  - Content-Security-Policy: everything from the app's own host only, no inline scripts or styles, and connections only to the origin of `VITE_API_URL`. A script that Cloudflare adds to pages, such as Web Analytics, is refused.
  - The API answers with `default-src 'none'; frame-ancestors 'none'` and `nosniff`; public status pages have their own policy.
  - HSTS is `max-age=2592000` (30 days) on the web app and, through Caddy, on `api`, `status` and `target`. Never `includeSubDomains`: `expired.target.<domain>` needs its expired certificate, and other hosts share the domain.
- **Caddy's log** leaves out request addresses and headers. Its error log would otherwise hold ping and acknowledge tokens whenever the API doesn't answer, and the collector ships it.
- **Status pages:** Caddy serves `status.<domain>` and rewrites every path to `/s/...`, so the rest of the API can't be reached there. Pages send `Cache-Control: public, max-age=30, stale-while-revalidate=30, stale-if-error=86400` (no `s-maxage`: it would switch off both stale rules), a 404 sends `max-age=10`, and a database failure is 503 with `no-store`. The API keeps a rendered page for 30 seconds and clears it when the owner changes something. Cloudflare needs a Cache Rule for this host (eligible for cache, use the origin's header, bypass without one), and Always Online must be off.

### 12.6 Upgrade path (only if budget appears later)

| Budget | Change | What it improves |
|---|---|---|
| ~$5–10/mo | Move the core to a paid VPS (Hetzner CAX11 reported ~€5.99/mo after 2026 rises; DigitalOcean/Vultr ~$4–6) | Removes the Oracle risk |
| ~$7–10/mo more | Always-on probes on Fly.io (`shared-cpu-1x` 256 MB reported ~$2.19/mo each); add NATS leaf nodes or an HTTPS pull API for them (section 7.4) | No batching delay; probes on a second provider |
| ~$40–60/mo | Two core VMs (Postgres streaming replica, Redis replica with Sentinel, each leader and its standby on different machines) | Real high availability, stronger chaos-testing story |

### 12.7 Sources (research on 2026-12-08)
- Oracle Always Free: [Oracle docs](https://docs.oracle.com/iaas/Content/FreeTier/resourceref.htm), [InfoQ](https://infoq.com/news/2026/07/oracle-cloud-free-tier-limits/), [Linuxiac](https://linuxiac.com/?p=214114)
- AWS free tier and Lambda: [AWS Free Tier FAQs](https://aws.amazon.com/de/free/faqs/), [AWS serverless free tier](https://aws.amazon.com/free/serverless), [AWS docs (pre July 2025 accounts)](https://docs.aws.amazon.com/en_us/awsaccountbilling/latest/aboutv2/billing-free-tier.html), [Rackspace: what's free in AWS in 2026](https://spot.rackspace.com/blog/aws-free-tier)
- Grafana Cloud free tier: [grafana.com](https://grafana.com/products/cloud/free-tier/)
- Cloudflare Pages limits: [Cloudflare docs](https://developers.cloudflare.com/pages/platform/limits)
- Upgrade-path pricing: [Hetzner 2026 prices (devshot)](https://devshot.co/blog/hetzner-cloud-pricing), [Northflank on Hetzner](https://northflank.com/blog/hetzner-cloud-server-price-increases), [Fly.io pricing](https://fly.io/docs/about/pricing/), [Fly.io 2026 update](https://fly.io/pricing-update/), [DigitalOcean/Vultr comparison](https://dev.to/kimcomplete/cheap-vps-in-2026-digitalocean-and-vultr-compared-with-our-value-picks-340j)
- Redpanda hardware requirements: [Redpanda docs](https://docs.redpanda.com/current/deploy/redpanda/manual/production/requirements/)

---

## 13. Testing, load testing and chaos testing

Load and chaos testing are **proof that the product works**, not the product (as agreed).

### 13.1 Automated tests
| Level | Tooling | Covers |
|---|---|---|
| Unit (Go) | `go test`, table tests | Quorum verdict edge cases (section 8.1 list), EWMA/CUSUM maths, SSRF dialer, error classification, jitter distribution |
| Unit (TS) | Vitest (existing) | API validation, auth, notifier formatting |
| Property-based | `rapid` (Go) / `fast-check` (TS) | Quorum: "a single region failing never produces DOWN when ≥3 regions"; scheduler: "every monitor is scheduled exactly once per interval"; outbox: "concurrent notifiers never deliver the same idempotency key twice" |
| Integration | **Testcontainers** (Postgres+Timescale, Redis) | Full round: scheduler → fake probe (local HTTP server) → `ka:results` stream → evaluator → outbox → notifier with a fake Discord server; SSE client receives the live update |
| Contract | buf breaking-change checks on `/proto` | Go and TS stay compatible |
| End-to-end | Playwright (nightly, against production) | The 2-minute recruiter path (section 5.3) |

The existing test suite is migrated where the logic survives, and deleted where the code it tests is removed (BullMQ workers).

### 13.2 Load testing (k6 + a fake fleet)
- **Fake endpoint fleet:** a Go server that pretends to be N thousand distinct hosts (`h1234.fleet.test` via wildcard DNS inside the test network) with configurable latency distributions and failure rates.
- **Scenarios:** 1k / 5k / 10k monitors at 60 s × 3 regions; API load (k6) at the same time; SSE with 500 concurrent clients.
- **Report** (committed in `docs/reports/`): schedule drift p99, result→verdict p99, results stream lag, outbox throughput, CPU and memory per service, the size of the box needed. Graphs exported from Grafana. The headline number goes on the "Under the hood" page.

### 13.3 Chaos testing
Scripted scenarios with expected outcomes, run in a staging environment (Option A's free VM is ideal for staging):

| Scenario | Tool | Expected |
|---|---|---|
| Kill the scheduler leader | `docker kill` | Standby takes the advisory lock and resumes in < 5 s; no duplicate alerts; at most one round per monitor is UNKNOWN; drift spike recorded |
| Kill the evaluator leader mid-batch | `docker kill` | Standby takes over in < 5 s, re-claims pending entries with `XAUTOCLAIM`; no lost or double-counted results; checks keep being scheduled throughout |
| Stop the evaluator for 10 minutes (simulated long deploy) | `docker stop` both evaluators | Scheduling continues; results queue in the stream; on restart the backlog is processed in order and verdicts catch up |
| Kill the evaluator mid-transaction | `docker kill` during the verdict transaction | Transaction rolled back as a whole; entries not acked, so they are re-processed; no incident without its outbox row or vice versa |
| Kill the notifier after send, before recording it | fault injection flag | Lease expires → row reclaimed → idempotency check; at most one duplicate in the worst case (documented) |
| One probe region unreachable | block the function URL / return errors | That region's votes are missing, never failures; verdicts come from the other regions (UNKNOWN only if fewer than 2 report); no false incident; system event raised |
| 2 s latency between probes and core | toxiproxy | Results late → `late=true`; verdicts still correct within the grace period |
| Clock skew on one probe (±30 s) | `faketime` | Evaluator uses `scheduledAt` from the scheduler, not the probe clock; verify |
| Postgres restart | `docker restart` | Services reconnect; outbox catches up; no lost alerts |
| Redis restart | `docker restart` | Live updates pause, SSE clients reconnect and refresh state; the results stream is restored from AOF (at most ~1 s of entries lost → missing votes, decided from the remaining regions); the scheduler buffers results during the outage; config changes made during the gap applied by the 5-minute re-sync; alerts unaffected (they are in Postgres) |

A **chaos report** with timelines and screenshots goes in `docs/reports/chaos.md`; a 30-second screen recording of "kill the leader" goes on the "Under the hood" page.

---

## 14. Phased roadmap with acceptance criteria

Each phase ends with something **publicly usable** (the agreed principle). Durations assume AI-assisted coding and part-time work, and are rough.

### Phase 0: Foundations and fixes (≈ 1 week)
- Monorepo layout (section 16.3), Docker Compose for local dev, GitHub Actions CI.
- Fix the known bugs from the code review: alert layouts, extensionless ESM imports (build/start), hanging `/stats/counts`, `trust proxy`, user enumeration, error leaks, hashed refresh tokens.
- Monitor update / pause / delete endpoints and UI.
- OpenTelemetry in the existing API; Grafana Cloud connected.
- ADR template plus ADR-001 (event backbone choice).
- **Done when:** `npm run build && npm start` works from a clean checkout; CI is green; traces from the API appear in Grafana.

### Phase 1: Public MVP with live updates (≈ 2 weeks)
- Deploy the core to the Oracle Always Free VM behind Cloudflare; domain; HTTPS; nightly backups to R2.
- Guest mode, landing page, guided tour.
- SSE live updates (still single-region, still the old worker internally if needed).
- Discord alerts fixed and the demo Discord feed panel.
- **Done when:** a stranger can open the link, click "Try it", add a URL and see live results in < 10 s, on a phone and a laptop.

### Phase 2: The new pipeline: Go scheduler, evaluator and probe (≈ 3 weeks)
- Redis stream, channels and keys from section 7.3.
- Go probe with httptrace phases, SSRF dialer, error classes; Go scheduler with leader election and the probe dispatcher; Go evaluator with leader election, the `ka:results` consumer group, persistence and the single-region state machine.
- TimescaleDB migration; `check_results` hypertable; data migrated from `Check`.
- BullMQ removed.
- **Done when:** checks flow scheduler → probe → stream → evaluator → Timescale → SSE; killing either leader causes < 5 s of disruption with no lost results; phase waterfall visible in the UI.

### Phase 3: Multi-region and quorum, plus notifications done right (≈ 2–3 weeks)
- Probe Lambdas in 3 AWS regions; signed batch dispatch; canary self-health; AWS budget alert.
- A minimal chaos target with the `healthy`, `down_all` and `down_region` modes, needed for this phase's acceptance test.
- Round assembly and quorum verdicts (section 8.1); region chips; world map.
- Outbox + notifier (`SKIP LOCKED` polling) with Discord, Slack, email, generic webhook; delivery log; `FAILED` state with a retry button.
- **Done when:** the chaos target in `down_region` mode produces DEGRADED and **no** alert; `down_all` produces exactly one alert per channel.

### Phase 4: Chaos target, break-it panel, incidents (≈ 2 weeks)
- Chaos target completed: the remaining modes (`slow`, `flaky`, `sleepy`, expired TLS) and per-session isolation.
- Break-it panel with "expected / what happened" cards.
- Incident lifecycle, timeline, acknowledge-from-Slack/Discord link, plain-English diagnosis.
- Accuracy meter (section 8.7).
- **Done when:** the full 2-minute recruiter path works end to end; the nightly Playwright test passes.

### Phase 5: Latency intelligence and deploys (≈ 2 weeks)
- EWMA anomalies, CUSUM regressions, cold-start detection.
- Deploy webhook, deploy markers, deploy correlation.
- Incident grouping (section 8.4).
- **Done when:** "Simulate deploy + regression" in the break-it panel produces a regression tagged with the deploy, with measured detection delay recorded in the ADR.

### Phase 6: Product completeness for real users (≈ 2 weeks)
- Heartbeat monitors; TCP and TLS-expiry monitors.
- Status pages with stale-if-error caching.
- Sign in with Google and GitHub (`user_identities`, account linking from settings); escalation; quiet hours; re-notify.
- Point-in-time backups; restore test.
- **Done when:** you (as Sam the indie dev) monitor your own real projects with it, including a cron job and a public status page, for 2 weeks with zero false alerts.

### Phase 7: Proof and polish (≈ 1–2 weeks)
- "Under the hood" page complete with live numbers.
- Load test and chaos test reports.
- README with GIF, architecture diagram, ADR index, "how to run locally in one command".
- **Optional:** Option C (two VMs, real HA); Playwright browser checks; Telegram; custom status page domains.
- **Done when:** someone who has never seen the project understands what it does and why it's impressive in 2 minutes (test this on 2–3 friends).

**Total: roughly 15–19 weeks part-time.** Phase 1 gives you a shareable link early; everything after it upgrades a live product.

---

## 15. Open decisions for you

Most important first. Each has my recommendation; please confirm or change it.

| # | Decision | Options | My recommendation |
|---|---|---|---|
| **D1** | **Niche** | (a) indie devs and small SaaS teams, as written; (b) something else you care about more (e.g. API-first companies, agencies managing client sites, open-source maintainers) | (a). It matches the hard features and is authentic to you |
| **D2** | **Messaging** | Redis / NATS JetStream / Redpanda / Kafka | **Decided: Redis** (Streams for results, pub/sub for live updates and events) plus a Postgres outbox for alerts (section 7.3); the comparison is written up as ADR-001 |
| **D3** | **Hosting** | ~$1/month free-tier setup (section 12.1) / paid upgrade path (12.6) | **Decided: ~$1–2/month.** Oracle core + Lambda probes + Cloudflare. Revisit only if Oracle proves unreliable |
| **D4** | **Add Go** for the probe, scheduler, evaluator and chaos target | Go + TS / TS only | **Decided: Go + TS.** Go for the data plane, TypeScript for the control plane (6.2). AI writes most of it, but you must be able to explain it (anti-goal A6) |
| **D5** | **Domain name** | your choice | Something short; `.dev` works well |
| **D6** | **Open source?** | public repo / private | **Public**: recruiters can browse it, and GHCR + Actions are free for public repos |
| **D7** | **Guest alerts** | demo feed only / also allow guests' own Discord | Demo feed only; own channels after "Save my monitors" |

---

## 16. Appendix

### 16.1 Glossary
- **Round:** one scheduled check of one monitor across all its regions.
- **Verdict:** the outcome of a round: UP, DEGRADED, DOWN, UNKNOWN.
- **Quorum:** the number of failing regions needed for DOWN.
- **Redis Stream:** an append-only log inside Redis. Entries stay until trimmed, so a consumer that was down can catch up.
- **Consumer group:** a named reader of a stream that tracks which entries were delivered and which were acknowledged (`XACK`); unacknowledged entries sit in a pending list and can be re-claimed (`XAUTOCLAIM`).
- **Pub/sub:** publish/subscribe messaging. Redis delivers each message to whoever is subscribed at that moment and does not store it.
- **Outbox:** a table written in the same transaction as a state change, then processed by a worker; prevents "state changed but message lost" and the reverse.
- **`SKIP LOCKED`:** a Postgres option that lets several workers take different rows from the same table without blocking each other or taking the same row twice.
- **Advisory lock:** a named lock in Postgres that the application defines; used here to pick the scheduler leader and the evaluator leader.
- **EWMA:** exponentially weighted moving average: recent values count more, old ones fade.
- **CUSUM:** cumulative sum control chart: accumulates small deviations to detect a sustained shift.
- **Hypertable:** a TimescaleDB table partitioned automatically by time into chunks.
- **SSE:** Server-Sent Events: a one-way server → browser stream over a normal HTTP response.
- **ADR:** Architecture Decision Record: a one-page note of a decision, the options and the reason.

### 16.2 Message schemas (protobuf)

The definitions live in `proto/keepalive/v1/` (package `keepalive.v1`); the files are the source of truth and their comments say how each field is used. `npm run proto` lints them (buf STANDARD rules) and regenerates the Go (`pkg/kapb`) and TypeScript (`apps/api/src/gen`) code, which is committed.

| File | Messages | Travels |
|---|---|---|
| `checks.proto` | `CheckBatch` (≤ 50 `CheckRequest`s, each with a `CheckSpec`), `CheckBatchResult` (`ProbeHealth`, one `CheckResult` with `Timings` per check) | scheduler ↔ probe: binary body of the HMAC-signed HTTPS call |
| `stream.proto` | `ResultEntry`: a `CheckResult` plus round metadata (expected regions, quorum, deadline), `Source`, probe health, `dispatched_at_ms`, `received_at_ms`, `watermark_ms` | `ka:results` stream, field `d`, binary |
| `events.proto` | `LiveUpdate` (`Verdict`, region chips, latest results), `MonitorEvent`, `HeartbeatEvent`, `OutboxEvent` | Redis pub/sub, protobuf JSON mapping (section 7.3) |

Conventions:
- **Field numbers never change and are never reused**; a retired field becomes `reserved`. New fields get new numbers, so old and new versions of a service can run side by side during a deploy. CI runs `buf breaking` against the previous version.
- **Every enum starts with `*_UNSPECIFIED = 0`**, so a value someone forgot to set is detected instead of silently meaning `HTTP`, `PROBE` or `HEALTHY`.
- **`optional` where 0 is a real value**: a timing phase that was never reached (TLS after a refused connection) stays unset and is stored as `NULL`, while a measured 0 ms stays 0. Likewise `tls_not_after_ms` and a region chip's `ms`.
- **`CheckResult.scheduled_at_ms`** carries the round's key explicitly; `round_id` (`<monitorId>:<scheduledAtMs>`) is only for logs and traces.
- **The probe decides `ok`**: `CheckSpec` carries every rule (status ranges, keyword, `follow_redirects`, `max_latency_ms`), and the result carries what the evaluator stores (timings, `resolved_ip`, `tls_not_before_ms`, `tls_not_after_ms`, `tls_issuer`, and `tls_host`, the host that showed the certificate after redirects). The evaluator applies `tls_warn_days`.
- **Pub/sub consumers ignore unknown JSON fields** (`kapb.UnmarshalJSON` in Go, `ignoreUnknownFields: true` in TypeScript).
- **Fixtures** in `proto/testdata/` are read by both the Go and the TypeScript tests, so the two languages can't silently disagree.
- **`MonitorEvent.OP_FAST_LANE = 5`** with **`follow_ups = 4`** (M4, D59): the break-it panel asks the scheduler for one round now and `follow_ups` more every 10 s (capped at 6).
- **Alert payload v1** (D50) is JSON, not protobuf: `outbox.payload` = `{v, event, incidentId, monitor: {id, name, host}, errorClass, failingRegions, expectedRegions, summary, firstFailureAt, openedAt, resolvedAt}`. `host` is the target's host only, never the full URL (a path or query can hold secrets). The notifier can't read `monitors`, so the payload carries everything a message needs. The Go writer (evaluator) and the TypeScript reader (notifier) both test against `proto/testdata/alert_payload_{down,recovered,missed}.json`. A cron job has `host` `""` and the region `hb`.

Note: decrypted monitor headers are sent to the probes inside the batch. They travel over HTTPS to the function URL, and the batch is HMAC-signed. The ADR should note this trade-off. The alternative (encrypt per probe with the probe's public key) is a stretch goal.

### 16.3 Repository layout

```
/
├── apps/
│   ├── api/            # TypeScript Express API (from current src/)
│   ├── web/            # React frontend (from monitoring-frontend/)
│   └── notifier/       # (none: the notifier is apps/api/src/notifier, a second entrypoint of the API package, D48)
├── services/
│   ├── scheduler/      # Go: timers + probe dispatcher
│   ├── evaluator/      # Go: rounds, quorum, incidents, outbox writes
│   ├── probe/          # Go: Lambda entry point
│   └── chaos-target/   # Go
├── pkg/                # shared Go code (checks, proto, telemetry)
├── proto/              # protobuf + buf config
├── infra/
│   ├── compose/        # docker-compose.dev.yml, docker-compose.prod.yml, Caddyfile
│   ├── aws/            # SAM/OpenTofu template for the probe Lambdas
│   └── bootstrap/      # bootstrap.sh for the core VM
├── migrations/         # plain SQL migrations, applied by dbmate (docs/DATABASE.md)
├── tests/
│   ├── load/           # k6 scripts + fake fleet
│   └── chaos/          # scenario scripts
└── docs/
    ├── adr/            # 001-messaging.md, 002-sse-vs-websockets.md, ...
    ├── reports/        # load and chaos test results
    ├── PRODUCT_SPEC.md # this document
    ├── ARCHITECTURE.md # architecture overview
    └── DATABASE.md     # database schema
```

### 16.4 Planned ADRs
1. Messaging: Redis Streams + pub/sub and a Postgres outbox over Kafka, Redpanda and NATS
2. SSE over WebSockets for live updates
3. Leader election via Postgres advisory locks (over a Redis lock)
4. Quorum verdict and UNKNOWN semantics
5. EWMA + CUSUM over a fixed-window z-score
6. Transactional outbox and "effectively once" alerts
7. TimescaleDB over ClickHouse (one database to operate; SQL joins with config tables)
8. Go for the data plane, TypeScript for the control plane
12. Separate scheduler and evaluator services, joined by a Redis Stream with ack-after-commit
9. Why not Kubernetes
10. Hosting: Oracle Always Free + AWS Lambda probes + Cloudflare on a ~$1/month budget
11. Lambda batch probes vs always-on probes (cost vs schedule precision)
