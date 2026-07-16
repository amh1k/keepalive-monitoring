# Keepalive: Production and Product Roadmap

Keepalive already has a strong core: recurring HTTP checks, incident tracking,
TLS inspection, latency anomaly detection, Redis-backed queues, PostgreSQL,
and a responsive React dashboard. This roadmap turns it into a reliable,
production-grade monitoring platform.

## Current Architecture

```text
React + Vite dashboard
        |
        v
Express API ---- PostgreSQL
        |
        v
Redis / BullMQ
        |
        +-- monitor worker: HTTP, TLS, anomaly checks
        `-- notification worker: alert delivery
```

The API and both workers currently start in the same Node.js process. BullMQ
supports distributed workers, but the deployed architecture is not distributed
until API and worker processes are separated and independently scaled.

## Phase 0: Fix Before Public Production

### 1. Prevent server-side request forgery (SSRF)

User-provided monitor URLs currently accept any syntactically valid URL. An
attacker could use a monitor to access private services, localhost, or cloud
metadata endpoints from the VM.

Implement all of the following:

- Allow only `http:` and `https:` URLs.
- Resolve hostnames before making requests and reject loopback, private,
  link-local, multicast, and reserved IP ranges.
- Re-check every redirect destination; disable redirects by default or validate
  each hop.
- Block GCP metadata addresses, especially `169.254.169.254`.
- Add egress firewall rules so the monitor worker cannot reach private network
  ranges.
- Record rejected targets in an audit log without exposing sensitive details.

### 2. Fix authentication and session behavior

- Fix logout cookie options so their `secure` and `sameSite` settings exactly
  match the login cookies.
- Do not return the access token in the login JSON body when HTTP-only cookies
  are used.
- Require passwords of at least 8-12 characters; add common-password checks.
- Add email verification, password-reset tokens, account lockout/backoff, and
  session/device management.
- Replace the single `refreshToken` field with a refresh-session table so users
  can have multiple sessions and revoke a single device.
- Add CSRF protection if the application is ever served in a cross-site cookie
  configuration.

### 3. Make notifications truthful and complete

The dashboard advertises Discord, Slack, email, and custom webhooks, while the
current worker only sends Discord notifications. Until other channels are
implemented, show Discord only.

Then implement a provider interface:

```text
NotificationProvider
  |- DiscordProvider
  |- SlackProvider
  |- EmailProvider
  `- WebhookProvider
```

Each provider should support validation, a test-send action, retries, delivery
status, rate-limit handling, and a clear error message in the dashboard.

### 4. Repair the test baseline

The unit test command currently has failing tests and worker imports attempt a
real Redis connection. Before expanding features:

- Make `npm run test:unit` pass consistently with no network services.
- Inject queue, HTTP, Prisma, and clock dependencies into worker processors.
- Start workers only from explicit worker entry points, never as an import side
  effect during tests.
- Add test coverage reporting and a minimum coverage threshold.
- Run unit, integration, frontend, and end-to-end tests in CI for every pull
  request.

## Phase 1: Production-Ready Operations

### Split API and workers

Create three separate runtime entry points and systemd services:

```text
keepalive-api.service
keepalive-monitor-worker.service
keepalive-notification-worker.service
```

This makes it possible to restart or scale workers without interrupting the
dashboard API. Run multiple monitor-worker instances only after idempotency and
concurrent state handling are complete.

### Queue reliability

Add default job options for both queues:

- Exponential retry/backoff for temporary network and provider failures.
- A limited number of attempts; do not retry invalid monitor configuration.
- Failed-job retention for debugging and completed-job cleanup for Redis health.
- Dead-letter handling and an admin view for failed jobs.
- Idempotent job IDs so duplicate schedules do not create duplicate work.
- Queue-depth, delayed-job, retry, and failed-job alerts.

### Safe concurrent monitor state transitions

Multiple worker processes can read an old monitor state at the same time. That
can produce duplicate incidents or duplicate down/recovery notifications.

- Use transactions with conditional updates or optimistic locking.
- Enforce one open incident per monitor at the database level.
- Make incident creation and notification enqueueing idempotent.
- Add tests that process the same monitor concurrently from multiple workers.

### Observability

- Structured JSON logs with timestamps, monitor IDs, job IDs, and request IDs.
- Centralized error tracking such as Sentry.
- Prometheus metrics for API latency, checks, check duration, monitor states,
  queue depth, job failures, notification failures, and database timings.
- Grafana dashboards for operational health and user-facing uptime.
- Liveness/readiness endpoints that check PostgreSQL, Redis, and worker health.
- Alerts when a queue has stopped consuming or the oldest queued job is too old.

### Deployment and security

- Use Nginx with HTTPS, HSTS, security headers, and a strict CSP.
- Add Helmet, body-size limits, global error handling, and sanitized logs.
- Configure Express `trust proxy` correctly for the Nginx hop so rate limiting
  uses the real client IP.
- Store secrets in GCP Secret Manager instead of long-lived files where
  practical.
- Add automated dependency updates and security scanning.
- Run daily encrypted database backups to GCS and practice restoration.
- Define database retention, backup retention, and incident-response policies.

## Phase 2: Performance and Data Lifecycle

### Database scaling

At a 60-second interval, one monitor creates approximately 43,200 check rows
per month. One hundred monitors create about 4.32 million rows per month.

- Add composite indexes for dashboard and retention queries.
- Replace per-monitor uptime count queries with grouped SQL aggregations.
- Aggregate latency in SQL instead of loading every 24-hour check into Node.js.
- Use cursor pagination for monitor history and incident history.
- Partition large check tables by time once retention volumes justify it.
- Downsample old raw checks into hourly/daily aggregates.
- Delete raw history according to each plan's retention period.

### Worker throughput

- Configure worker concurrency based on measured CPU, network, database, and
  target-server limits.
- Benchmark with a controlled synthetic target before claiming throughput.
- Apply per-user and global monitor limits to protect the service.
- Use connection pooling and bounded outbound HTTP agents.
- Track check latency separately from queue wait time.
- Make TLS-check timeout use the monitor's configured timeout policy.

## Phase 3: Essential Product Features

### Monitor lifecycle

- Edit monitor name, URL, interval, timeout, headers, and failure threshold.
- Pause/resume and delete monitors, removing their repeat schedules safely.
- Monitor detail page with check history, incidents, SSL history, and response
  diagnostics.
- Manual "check now" action with rate limiting.
- Tags, folders, search, filters, bulk actions, and ownership/team sharing.
- Import/export monitors as CSV or JSON.

### Better checks

- HTTP methods, request body, custom headers, and authentication secrets.
- Expected status code ranges and response-time thresholds.
- Keyword, JSONPath, and JSON-schema assertions.
- TCP port, DNS, ICMP, WebSocket, and cron-job heartbeat monitors.
- Domain expiration checks and DNS record change detection.
- Certificate chain, hostname, cipher, and TLS-version policy checks.
- Content-change detection for important pages.

### Better incidents and alerts

- Incident timeline with every failed and recovered check.
- Alert grouping, deduplication, cooldowns, and escalation policies.
- Maintenance windows and scheduled mute periods.
- Alert routing by monitor tag, severity, time, or team.
- On-call schedules and integrations with PagerDuty, Opsgenie, and Microsoft
  Teams.
- Slack, email, generic webhooks, and SMS providers.
- Test notification and per-channel delivery history.

### User experience

- Public status pages with custom domains, branding, and component history.
- Private team dashboards with roles: owner, admin, editor, and viewer.
- Dark/light theme, accessibility audit, keyboard navigation, and better mobile
  behavior.
- Browser push notifications for active incidents.
- Real-time dashboard updates with Server-Sent Events or WebSockets instead of
  frequent polling.

## Phase 4: Features That Make It Exceptional

### Multi-region monitoring

Run worker fleets in separate regions and store the probe location with every
check. This distinguishes a target outage from a single-region network issue.

- Regional probe selection and per-region latency charts.
- Quorum-based incidents: alert only when failures occur from multiple regions.
- Region-specific notifications and public status maps.
- Cloud-run or VM worker pools with autoscaling based on queue depth.

### Intelligent incident analysis

- Baseline each monitor by time of day and day of week, not only a ten-check
  z-score.
- Detect correlated failures across monitors to identify shared dependencies.
- Generate a concise incident summary: affected services, start time, failed
  regions, error pattern, and recovery time.
- Offer likely causes using recent deploy markers, DNS changes, certificate
  expiry, and dependency incidents.
- Add anomaly confidence and explain why an alert was triggered.

### Reliability engineering features

- Define SLOs, error budgets, and burn-rate alerts for every monitor group.
- Generate weekly reliability reports with uptime, MTTA, MTTR, and top causes.
- Track deploy annotations from GitHub Actions, GitLab CI, or webhooks and
  overlay them on latency/incident charts.
- Synthetic multi-step journeys: login, create resource, checkout, and API
  workflows.
- Record response headers and safe, redacted response snippets for diagnosis.

### Enterprise readiness

- Multi-tenant data model with organization isolation.
- Role-based access control, audit logs, SSO/SAML/OIDC, and SCIM provisioning.
- Per-plan quotas for monitors, check frequency, data retention, and team seats.
- Usage metering and billing integration.
- API keys, a documented public API, Terraform provider, and CLI.
- Data export, deletion workflows, and regional data residency options.

## Suggested Delivery Order

1. SSRF protection, logout-cookie correction, test stability, and Discord-only
   UI until other providers work.
2. Separate API/workers, retries/backoff, job cleanup, idempotency, and
   observability.
3. Monitor edit/pause/delete/history, notification management, and data
   retention.
4. Multi-region probes, status pages, alert routing, and team accounts.
5. SLOs, synthetic journeys, deploy correlation, and intelligent incident
   analysis.

## Definition of Production Ready

Keepalive is ready for real users when it can meet these conditions:

- It cannot be used to reach internal/cloud metadata endpoints.
- API and worker failures are isolated and restart safely.
- Queue jobs retry safely, duplicate work is harmless, and failures are visible.
- Tests pass in CI without external side effects.
- Backups are encrypted, automated, and restoration has been tested.
- Monitoring history is retained and aggregated without unbounded database
  growth.
- Alerts are delivered reliably and users can manage their monitors and
  notification channels end to end.
