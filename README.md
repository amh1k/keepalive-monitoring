<p align="center">
  <a href="https://kalive.dev">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./docs/readme/logo-dark.svg">
      <img src="./docs/readme/logo-light.svg" alt="Keepalive" width="340">
    </picture>
  </a>
</p>

<h3 align="center">Uptime monitoring from three cities</h3>

<p align="center">
  Keepalive checks your site from Frankfurt, Virginia and Singapore at the same time.<br>
  When at least two of them agree it's down, you get an alert.
</p>

<p align="center">
  <a href="https://kalive.dev"><b>Try the live demo</b></a> &nbsp;·&nbsp;
  <a href="#how-it-works">How it works</a> &nbsp;·&nbsp;
  <a href="#run-it-locally">Run it locally</a> &nbsp;·&nbsp;
  <a href="./docs/ARCHITECTURE.md">Design</a>
</p>

<p align="center">
  <a href="https://kalive.dev"><img src="./docs/readme/demo.gif" alt="A site breaks, the cities vote, the verdict turns to Down and an incident opens" width="800"></a>
</p>

The demo needs no account. Break a real test site and watch the outage get detected, reported and resolved.

**The whole story in one minute** (no sound):

https://github.com/user-attachments/assets/93e2efbd-552c-48aa-9505-5f6635b9f138

## When a site counts as down

One failed check can be a problem on the way, not on your site. So the three cities vote.

<img src="./docs/readme/verdicts.svg" alt="Up: all three cities pass, no alert. Degraded: one city fails, no alert. Down: two or three cities fail, and twice in a row sends an alert." width="100%">

## See where a request failed

Every check times DNS, connect, TLS and the first byte, in each city.

<img src="./docs/readme/round.png" alt="A live round: all three cities reach the server, then fail with HTTP 503" width="100%">

<img src="./docs/readme/history.png" alt="Recent rounds by city: Virginia fails alone and the verdict is Degraded, then all three fail and it is Down" width="100%">

## How it works

<img src="./docs/readme/architecture.svg" alt="The path of a check from the scheduler to an alert" width="100%">

1. The **scheduler** sends each round to three **probes** on AWS Lambda.
2. The probes request your site and time every step.
3. The results go into a **Redis** stream, so a restart doesn't lose them.
4. The **evaluator** counts the votes. It saves the incident and its alerts in one database transaction.
5. The **notifier** delivers each alert, with up to 8 attempts.

The scheduler and the evaluator each run twice. If the leader stops, the standby takes over.

| | Built with |
| --- | --- |
| **Checks** | Go, AWS Lambda, Protocol Buffers |
| **API and alerts** | TypeScript, Express 5, Prisma, Server-Sent Events |
| **Website** | React 19, Vite, Cloudflare Pages |
| **Data** | PostgreSQL 16 with TimescaleDB, Redis 7 |
| **Operations** | Docker Compose, Caddy, OpenTofu, GitHub Actions, OpenTelemetry, Grafana Cloud |

## Run it locally

You need Docker and Node.js 24.

```bash
git clone https://github.com/amh1k/keepalive-monitoring.git
cd keepalive-monitoring
npm ci
npm run dev:stack                 # database, API, services, local probes
npm run dev -w @keepalive/web     # http://localhost:5173
```

Stop the services with `npm run dev:stack:down`. Your data stays in a Docker volume.

<details>
<summary><b>Tests</b></summary>

<br>

```bash
npm run test:unit -w @keepalive/api   # API and notifier
npm run test:go                       # Go services; uses the local database and Redis
npm run test:e2e                      # the whole pipeline, including leader failover
npm run test:browser                  # Playwright
```

The integration and end-to-end tests delete their test records. Never point them at a database you need.

</details>

<details>
<summary><b>Project layout</b></summary>

<br>

```text
apps/api        REST API, live updates and the notifier
apps/web        website and dashboard
services/       scheduler, evaluator, probe and the demo target (Go)
pkg/            shared Go packages
proto/          message formats shared by Go and TypeScript
migrations/     database schema
infra/          Docker Compose, AWS, backups and monitoring
```

</details>

## Status

Live since December 2026. HTTP checks, incidents, and alerts by email, Discord, Slack and webhook are on.
Port checks, certificate checks, cron-job monitoring, status pages and deploy tracking are built, but still switched off on the site.

The first version is in the [`v1`](https://github.com/amh1k/keepalive-monitoring/tree/v1) branch.
