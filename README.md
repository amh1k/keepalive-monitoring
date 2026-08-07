<p align="center">
  <img src="./docs/brand/ka-logo.svg" alt="KA - Keepalive" width="560">
</p>

<h1 align="center">Know when your services stop breathing.</h1>

<p align="center">
  A self-hosted uptime monitor for scheduled HTTP checks, incident tracking,<br>
  TLS visibility, latency trends, and Discord alerts.
</p>

<p align="center">
  <img alt="React 19" src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=111">
  <img alt="Express 5" src="https://img.shields.io/badge/Express-5-EEE?style=flat-square&logo=express&logoColor=111">
  <img alt="BullMQ" src="https://img.shields.io/badge/Jobs-BullMQ-EA5A0C?style=flat-square">
  <img alt="PostgreSQL 15" src="https://img.shields.io/badge/PostgreSQL-15-4169E1?style=flat-square&logo=postgresql&logoColor=white">
  <img alt="Redis 7" src="https://img.shields.io/badge/Redis-7-DC382D?style=flat-square&logo=redis&logoColor=white">
</p>

<p align="center">
  <a href="#features">Features</a> &nbsp;·&nbsp;
  <a href="#architecture">Architecture</a> &nbsp;·&nbsp;
  <a href="#quick-start">Run locally</a> &nbsp;·&nbsp;
  <a href="#testing">Testing</a> &nbsp;·&nbsp;
  <a href="./deployment_guide.md">Deploy</a> &nbsp;·&nbsp;
  <a href="./next_level_roadmap.md">Roadmap</a>
</p>

---

![Keepalive dashboard showing monitor health, latency, uptime, and alerts](./docs/images/260625_23h30m10s_screenshot.png)

## Why Keepalive?

Keepalive keeps monitoring work out of the HTTP request path. Creating a
monitor schedules a repeatable BullMQ job; workers perform checks, persist the
result, transition monitor state, manage incidents, and enqueue notifications.
The dashboard automatically refreshes status, uptime, alerts, and 24-hour
latency data.

## Features

| Capability | What is implemented |
| --- | --- |
| Scheduled checks | Repeatable HTTP `GET` checks with configurable interval and failure threshold |
| State tracking | `PENDING`, `UP`, and `DOWN` states based on consecutive check results |
| Incident lifecycle | Opens an incident when a threshold is reached and resolves it on recovery |
| Check history | Stores status code, latency, error details, timestamp, and anomaly state |
| Latency analysis | Calculates a rolling z-score from recent successful, non-anomalous checks |
| TLS visibility | Stores certificate validity, issuer, expiration date, and latest inspection time |
| Dashboard | Monitor totals, current states, recent alerts, uptime percentages, and 24-hour latency trends |
| Notifications | Discord webhook alerts for down, recovery, and latency-anomaly events |
| Authentication | JWT access and refresh tokens stored in HTTP-only cookies |
| Target safety | Monitor targets are restricted to public HTTP(S) hosts; redirects are not followed |
| API protection | Zod request validation, CORS, and Redis-backed request rate limiting |

An HTTP response from `200` through `399` is considered available. Certificates
expiring in fewer than 30 days are marked `EXPIRING_SOON`. Anomaly detection
starts after three baseline samples, uses up to ten recent checks, and marks a
result anomalous when its z-score is greater than `3`.

## Screens

<table>
  <tr>
    <td width="50%">
      <img src="./docs/images/260625_23h30m10s_screenshot.png" alt="Keepalive dashboard">
      <p align="center"><sub>Health overview, latency trends, uptime, and alerts</sub></p>
    </td>
    <td width="50%">
      <img src="./docs/images/260625_23h29m38s_screenshot.png" alt="Keepalive monitor list">
      <p align="center"><sub>Monitor state, recent latency, failures, and TLS status</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="./docs/images/260625_23h29m23s_screenshot.png" alt="Keepalive notification settings">
      <p align="center"><sub>Notification channel configuration</sub></p>
    </td>
    <td width="50%">
      <img src="./docs/images/260625_23h30m30s_screenshot.png" alt="Keepalive authentication screen">
      <p align="center"><sub>Cookie-based authentication</sub></p>
    </td>
  </tr>
</table>

## Architecture

```text
Browser
  |
  v
React 19 + Vite
  |
  | /api/v1
  v
Express 5 API ----------------------> PostgreSQL 15
  |
  | schedules jobs                       ^
  v                                      |
Redis 7 / BullMQ                         |
  |                                      |
  +-- monitor-pings worker --------------+
  |      |-- HTTP availability
  |      |-- TLS certificate inspection
  |      |-- latency anomaly detection
  |      `-- incident state transitions
  |
  `-- notification-pings worker --------> Discord webhooks
```

The project uses two queues and two worker processors. In the current runtime,
the API imports both workers and all three run in one Node.js process. The queue
boundary keeps check execution asynchronous, but this repository does not yet
deploy independently scaled or geographically distributed workers.

| Layer | Stack |
| --- | --- |
| Web | React 19, Vite 8, React Router, TanStack Query, Recharts |
| API | Node.js, Express 5, TypeScript, Zod |
| Data | PostgreSQL 15, Prisma 7 |
| Jobs | BullMQ 5, Redis 7 |
| Auth | JWT, bcrypt, HTTP-only cookies |
| Tests | Vitest, Supertest, Prisma mocks |

## Quick Start

### Requirements

- Node.js 20 or newer
- npm
- Docker Engine with Docker Compose

### 1. Install

```bash
git clone https://github.com/amh1k/keepalive-monitoring.git
cd keepalive-monitoring
npm ci
npm --prefix monitoring-frontend ci
```

### 2. Configure

Create `.env` in the repository root:

```env
DATABASE_URL="postgresql://user:password@localhost:5433/keepalive?schema=public"

REDIS_HOST="localhost"
REDIS_PORT=6379

ACCESS_TOKEN_SECRET="replace_with_a_random_secret"
REFRESH_TOKEN_SECRET="replace_with_a_different_random_secret"
ACCESS_TOKEN_EXPIRY="15m"
REFRESH_TOKEN_EXPIRY="7d"

NODE_ENV="development"
PORT=3000
FRONTEND_URL="http://localhost:5173"
```

Generate each JWT secret independently:

```bash
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
```

### 3. Start dependencies

```bash
docker compose up -d
```

The development Compose file exposes PostgreSQL on `localhost:5433` and Redis
on `localhost:6379`. PostgreSQL data is retained in a named Docker volume.

### 4. Prepare the database

```bash
npx prisma migrate dev
npx prisma generate
```

### 5. Run the application

Start the API and workers:

```bash
npm run dev
```

In a second terminal, start the dashboard:

```bash
npm --prefix monitoring-frontend run dev
```

Open [http://localhost:5173](http://localhost:5173). The API is available at
`http://localhost:3000`, with a Redis-aware health check at
`http://localhost:3000/health`. There is no seeded account; register through
the application.

## Production Build

Build the backend and generate the Prisma client:

```bash
npm run build
```

Build the frontend:

```bash
npm --prefix monitoring-frontend run build
```

Apply committed migrations in production with:

```bash
npx prisma migrate deploy
```

Start the compiled backend with:

```bash
npm start
```

For a complete Debian 13 GCP VM setup with systemd, Nginx, HTTPS, private
PostgreSQL/Redis containers, backups, and update procedures, follow the
[deployment guide](./deployment_guide.md).

> [!IMPORTANT]
> Monitor targets are checked against private, loopback, link-local, and other
> reserved network ranges before they are saved and again immediately before a
> worker connects. HTTP redirects are not followed. Production authentication
> cookies require HTTPS and use matching options for login, refresh, and logout.

## Testing

The repository contains unit, integration, and end-to-end Vitest suites.

```bash
# Unit tests
npm run test:unit

# Integration tests (requires .env.test and test infrastructure)
npm run test:integration

# Watch mode
npm test
```

Never point `.env.test` at a database containing data you need. Integration and
end-to-end setup removes test records.

## Project Layout

```text
.
├── docs/                    Brand assets and screenshots
├── monitoring-frontend/     React/Vite dashboard
├── prisma/                  Schema and migration history
├── src/
│   ├── controllers/         HTTP handlers
│   ├── lib/                 Prisma, Redis, HTTP, and TLS clients
│   ├── middleware/          Authentication and validation
│   ├── queues/              BullMQ queue definitions
│   ├── routes/              Express API routes
│   ├── services/            Monitor and anomaly logic
│   └── workers/             Monitor and notification processors
├── tests/                   Unit, integration, and end-to-end tests
├── deployment_guide.md      Debian/GCP production runbook
└── next_level_roadmap.md    Production and product roadmap
```

## Current Scope

- Discord is the only notification transport implemented by the worker. Slack,
  email, and generic webhook choices are visible in the interface but do not
  currently deliver messages.
- Monitor execution currently uses HTTP `GET`; the database method field is not
  yet wired into the worker.
- Monitor creation and listing are implemented; edit, pause, delete, and full
  history management are roadmap work.
- API and workers run in one process; independently deployed workers are
  roadmap work.
- Raw check history has no automated retention policy yet.

See [next_level_roadmap.md](./next_level_roadmap.md) for the prioritized path to
isolated workers, queue retries, observability, data retention,
multi-region probes, status pages, and SLO reporting.
