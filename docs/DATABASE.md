# Keepalive v2: Database schema

> **Status:** draft for review. This is the full schema behind the Keepalive v2 design: every table, key, constraint, index, TimescaleDB setting and database role. It expands section 9 of [`PRODUCT_SPEC.md`](PRODUCT_SPEC.md); the services and data flow are in [`ARCHITECTURE.md`](ARCHITECTURE.md). Section 10 lists where this document refines the spec.

## Contents

1. [Overview](#1-overview)
2. [Diagrams](#2-diagrams)
3. [Conventions](#3-conventions)
4. [Schema (DDL)](#4-schema-ddl)
5. [How the services use it](#5-how-the-services-use-it)
6. [Retention and housekeeping](#6-retention-and-housekeeping)
7. [Leader-election locks](#7-leader-election-locks)
8. [Sizing](#8-sizing)
9. [Migrations](#9-migrations)
10. [Differences from PRODUCT_SPEC.md section 9](#10-differences-from-product_specmd-section-9)
11. [Open questions](#11-open-questions)

---

## 1. Overview

**Engine:** PostgreSQL 16 with the TimescaleDB and TimescaleDB Toolkit extensions, run from the `timescale/timescaledb-ha:pg16` image. That image ships the toolkit (needed for `percentile_agg`) and is published for both amd64 and arm64, so it runs on the Oracle Arm VM.

**Postgres is the source of truth.** Redis holds only data that is safe to lose or rebuild: results in transit (`ka:results`, acknowledged only after they are committed here), pub/sub messages, guest sessions, rate-limit counters and chaos-target modes.

### Design principles

| Principle | What it means here |
|---|---|
| **One writer per fact** | Each table has one main writing service (section 1.2). Where two services write the same table, they write different columns, enforced with column-level grants. |
| **Idempotent writes** | Every write that can be retried has a natural unique key and uses `ON CONFLICT DO NOTHING`: results, rounds, incidents, outbox rows, regressions, deliveries. A crash and replay never doubles anything. |
| **Integrity in the database, not only in code** | Foreign keys, `CHECK` constraints, partial unique indexes (at most one open incident per monitor) and **composite foreign keys** that stop a policy, status page or incident from linking objects of two different users. |
| **Time-series stays lean** | Hypertables carry **no foreign keys**. That keeps inserts cheap and lets old chunks be dropped whole. Rows of a deleted monitor simply age out. |
| **Secrets are encrypted before they reach the database** | Monitor headers and channel configuration (webhook URLs, addresses) are AES-256-GCM ciphertext (`bytea`) with a key id for rotation. Tokens are stored only as SHA-256 hashes. |
| **Few indexes, each with a named query** | Every index below is there for a query in section 5. Tables with a few thousand rows are scanned. |

### 1.1 Domain map

```text
┌──────────────────────────── PostgreSQL 16 + TimescaleDB ─────────────────────────────┐
│                                                                                      │
│  ① ACCOUNTS & ACCESS           ② MONITOR CONFIGURATION       ③ EVALUATION (time series)│
│  users                         monitors ──── heartbeats       check_results     ◆      │
│  user_identities               regions  ──── probes           rounds            ◆      │
│  refresh_tokens                                                                       │
│  api_tokens                    deploys  ──── monitor_deploy_links                      │
│  oauth_grants ── oauth_codes                                                           │
│       └── oauth_tokens                                                                 │
│                                status_pages ── status_page_monitors                    │
│                                                               monitor_state            │
│                                                               latency_1m / latency_1h ▲│
│                                                               uptime_1h               ▲│
│                                                                                      │
│  ④ INCIDENTS & ALERTS                                   ⑤ DEMO & ACCURACY             │
│  incidents ──── incident_events                         chaos_sessions ── chaos_truth │
│  incident_groups     regressions     system_events      accuracy_measurements         │
│  notification_channels ── notification_policies                                       │
│  outbox ──── alert_deliveries                                                          │
│                                                                                      │
└──────────────────────────────────────────────────────────────────────────────────────┘
   ◆ hypertable (partitioned by time, compressed, retention-managed)
   ▲ continuous aggregate (materialized roll-up kept up to date by TimescaleDB)
```

### 1.2 Who writes what

```text
 browser ─► ┌───────────┐  users, tokens, monitors, heartbeats, channels, policies,
 CI      ─► │    api    │─► status pages, deploys, chaos_sessions/chaos_truth,
 cron jobs─►└───────────┘  heartbeat pings, incident acks + notes, "test channel" and "retry" outbox rows

            ┌───────────┐
            │ scheduler │─► probes (fleet health), system_events, heartbeats.published_ping_at
            └───────────┘  reads monitors, heartbeats, regions; the only writer to the ka:results stream

            ┌───────────┐  check_results, rounds, monitor_state, incidents, incident_events,
            │ evaluator │─► incident_groups, regressions, outbox, system_events,
            └───────────┘  accuracy_measurements

            ┌───────────┐
            │ notifier  │─► outbox (status), alert_deliveries, incident_events (alert sent/failed)
            └───────────┘

            ┌───────────┐  compression, retention, continuous-aggregate refresh,
            │ Postgres  │─► housekeeping deletes (TimescaleDB job scheduler, section 6)
            └───────────┘
```

The full per-table permission matrix is in section 4.8.

---

## 2. Diagrams

The diagrams are Mermaid; GitHub renders them in place. In VS Code, use a Mermaid preview extension.

### 2.1 Big picture

Solid lines are foreign keys. Dotted lines are logical links without a foreign key (hypertables and logs that outlive their parents).

```mermaid
erDiagram
    users ||--o{ user_identities : "Google / GitHub logins"
    users ||--o{ refresh_tokens : "sessions"
    users ||--o{ api_tokens : "deploys with"
    users ||--o{ oauth_grants : "connected apps"
    oauth_grants ||--o{ oauth_tokens : "access and refresh"
    monitors ||--o{ monitor_changes : "changed by apps"
    users ||--o{ app_writes : "limit for apps"
    users ||--o{ oauth_codes : "pressed Allow"
    users ||--o{ monitors : owns
    users ||--o{ notification_channels : owns
    users ||--o{ status_pages : owns
    users ||--o{ deploys : reports
    users |o--o{ chaos_sessions : "demo session"

    monitors ||--o| heartbeats : "if type = HEARTBEAT"
    monitors ||--o| monitor_state : "live state"
    monitors ||--o{ notification_policies : "alerts via"
    notification_channels ||--o{ notification_policies : "used by"
    monitors ||--o{ status_page_monitors : "shown on"
    status_pages ||--o{ status_page_monitors : lists
    monitors ||--o{ monitor_deploy_links : "linked to service"
    monitors ||--o{ incidents : has
    monitors ||--o{ regressions : has
    monitors |o..o| chaos_sessions : "demo target"

    regions ||--o{ probes : runs
    monitors ||..o{ check_results : "one row per region per round"
    monitors ||..o{ rounds : "one row per round"

    incidents ||--o{ incident_events : timeline
    incident_groups |o--o{ incidents : groups
    deploys |o--o{ incidents : "suspected cause"
    deploys |o--o{ regressions : "suspected cause"
    incidents |o--o{ outbox : "alerts to send"
    notification_channels ||--o{ outbox : "sent to"
    notification_channels ||--o{ alert_deliveries : "attempt log"
    outbox ||..o{ alert_deliveries : "attempts"

    chaos_sessions ||--o{ chaos_truth : "mode changes"
    chaos_sessions ||..o{ accuracy_measurements : measured
```

### 2.2 Accounts and monitor configuration

```mermaid
erDiagram
    users {
        uuid id PK
        text email UK "unique on lower(email); NULL for guests"
        timestamptz email_verified_at
        text password_hash "NULL for guests and Google/GitHub-only"
        boolean is_guest
        timestamptz guest_expires_at "pushed forward on activity"
    }
    user_identities {
        text provider PK "google or github"
        text provider_subject PK "Google sub, GitHub user id"
        uuid user_id FK
        text email "as reported by the provider"
    }
    refresh_tokens {
        uuid id PK
        uuid user_id FK
        uuid family_id "rotation chain"
        bytea token_hash UK "sha256"
        timestamptz expires_at
        timestamptz used_at "reuse = theft: revoke family"
        timestamptz revoked_at
    }
    api_tokens {
        uuid id PK
        uuid user_id FK
        bytea token_hash UK
        text[] scopes
    }
    oauth_grants {
        uuid id PK
        uuid user_id FK
        text client_id "address of the app's document"
        text client_name "what the app calls itself"
        text access "read or write"
        uuid[] monitor_ids "NULL = all"
        timestamptz expires_at "30 days after the last renewal"
        timestamptz revoked_at
    }
    oauth_codes {
        bytea code_hash PK "sha256"
        uuid user_id FK
        uuid grant_id FK "made with it"
        text code_challenge "PKCE"
        timestamptz used_at
    }
    oauth_tokens {
        bytea token_hash PK "sha256"
        uuid grant_id FK
        text kind "access or refresh"
        timestamptz used_at "reuse after 30 s = theft: end the grant"
    }
    monitors {
        uuid id PK
        uuid user_id FK
        monitor_type type "HTTP KEYWORD TCP HEARTBEAT TLS"
        text target "NULL for HEARTBEAT"
        bytea headers_enc "AES-256-GCM"
        jsonb expect_status "[[200,399]]"
        integer interval_s "30..3600"
        integer timeout_ms "1000..30000"
        text[] regions "fra iad sin"
        smallint quorum "NULL = majority"
        smallint failure_threshold
        integer config_version "bumped on every update"
        timestamptz paused_at
        timestamptz deleted_at "soft delete, purged after 30 d"
    }
    heartbeats {
        uuid monitor_id PK, FK
        bytea token_hash UK
        integer period_s "or cron_expr"
        text cron_expr
        integer grace_s
        timestamptz last_ping_at
    }
    regions {
        text code PK "fra iad sin"
        text cloud_region UK "eu-central-1"
        boolean enabled
    }
    probes {
        text id PK "aws:eu-central-1"
        text region FK
        probe_health health
        timestamptz last_batch_at
    }
    status_pages {
        uuid id PK
        uuid user_id FK
        text slug UK
        text custom_domain UK
    }
    status_page_monitors {
        uuid status_page_id PK, FK
        uuid monitor_id PK, FK
        text display_name
        smallint position
    }
    deploys {
        uuid id PK
        uuid user_id FK
        text service
        text version
        timestamptz deployed_at
    }
    monitor_deploy_links {
        uuid monitor_id PK, FK
        text service PK
    }

    users ||--o{ user_identities : ""
    users ||--o{ refresh_tokens : ""
    users ||--o{ api_tokens : ""
    users ||--o{ oauth_grants : ""
    users ||--o{ oauth_codes : ""
    oauth_grants ||--o{ oauth_tokens : ""
    users ||--o{ monitors : ""
    users ||--o{ status_pages : ""
    users ||--o{ deploys : ""
    monitors ||--o| heartbeats : ""
    regions ||--o{ probes : ""
    status_pages ||--o{ status_page_monitors : ""
    monitors ||--o{ status_page_monitors : ""
    monitors ||--o{ monitor_deploy_links : ""
```

### 2.3 Evaluation and time series

```mermaid
erDiagram
    check_results {
        timestamptz scheduled_at PK "partition column; same for retries"
        uuid monitor_id PK
        text region PK "fra iad sin, or hb for heartbeats"
        result_source source
        timestamptz started_at
        timestamptz received_at "decides late"
        boolean ok
        smallint status_code
        text error_class
        integer total_ms "plus dns, connect, tls, ttfb"
        inet resolved_ip
        boolean late
        boolean probe_unhealthy
        boolean is_anomaly
        boolean is_cold_start
    }
    rounds {
        timestamptz scheduled_at PK "partition column"
        uuid monitor_id PK
        verdict verdict "NULL while the round is open"
        text[] expected_regions
        smallint reporting
        smallint failures
        smallint quorum
        timestamptz deadline_at
        timestamptz closed_at "NULL while open"
        round_close_reason close_reason
    }
    monitor_state {
        uuid monitor_id PK, FK
        verdict verdict
        integer consecutive_down
        integer consecutive_up
        jsonb region_status "the region chips"
        jsonb ewma "per region, snapshot every minute"
        jsonb cusum "per region, snapshot every minute"
        timestamptz tls_not_after
    }
    latency_1m {
        timestamptz bucket
        uuid monitor_id
        text region
        bigint checks
        bigint ok_checks
        uddsketch latency "p50 / p95 / p99"
    }
    latency_1h {
        timestamptz bucket
        uuid monitor_id
        text region
        uddsketch latency "rolled up from latency_1m"
    }
    uptime_1h {
        timestamptz bucket
        uuid monitor_id
        bigint up
        bigint degraded
        bigint down
        bigint unknown
    }
    monitors {
        uuid id PK
    }

    monitors ||--o| monitor_state : "FK"
    monitors ||..o{ check_results : "no FK"
    monitors ||..o{ rounds : "no FK"
    rounds ||..|{ check_results : "1 round = 1 row per region"
    check_results ||..o{ latency_1m : "continuous aggregate"
    latency_1m ||..o{ latency_1h : "hierarchical aggregate"
    rounds ||..o{ uptime_1h : "continuous aggregate"
```

### 2.4 Incidents, notifications and the demo

```mermaid
erDiagram
    incidents {
        uuid id PK
        uuid monitor_id FK "composite FK with user_id"
        uuid user_id FK
        uuid group_id FK
        incident_status status "OPEN ACKNOWLEDGED RESOLVED"
        timestamptz first_failure_at
        timestamptz opened_at
        timestamptz acknowledged_at
        timestamptz resolved_at
        text[] failing_regions
        text summary "plain-English diagnosis"
        uuid suspected_deploy_id FK
        integer notify_count "occurrence counter for re-notifications"
    }
    incident_events {
        bigint id PK
        uuid incident_id FK
        timestamptz at
        incident_event_kind kind
        boolean is_public "shown on status pages"
        jsonb data
    }
    incident_groups {
        uuid id PK
        uuid user_id FK
        text cause_summary
        jsonb features
    }
    regressions {
        uuid id PK
        uuid monitor_id FK
        text region
        timestamptz changepoint_at
        integer before_ms
        integer after_ms
        uuid deploy_id FK
    }
    notification_channels {
        uuid id PK
        uuid user_id FK
        channel_type type
        bytea config_enc "webhook URL or address, encrypted"
        boolean is_demo_feed
        boolean enabled
    }
    notification_policies {
        uuid monitor_id PK, FK
        uuid channel_id PK, FK
        uuid user_id "both FKs include it"
        notify_event[] events
        integer renotify_minutes
        integer escalate_after_minutes "0 = immediately"
    }
    outbox {
        uuid id PK
        text idempotency_key UK
        uuid channel_id FK
        uuid incident_id FK
        notify_event event_type
        outbox_status status
        smallint attempts
        timestamptz next_attempt_at "due time, or lease expiry"
    }
    alert_deliveries {
        bigint id PK
        text idempotency_key "unique where delivered"
        uuid user_id FK
        uuid channel_id FK "composite FK with user_id"
        smallint attempt
        boolean delivered
        smallint http_status
        integer latency_ms
    }
    system_events {
        bigint id PK
        text kind
        text region FK
    }
    chaos_sessions {
        uuid id PK "also the /t/id path"
        uuid user_id FK "SET NULL when the guest expires"
    }
    chaos_truth {
        uuid session_id PK, FK
        timestamptz at PK
        text mode
    }
    accuracy_measurements {
        bigint id PK
        accuracy_kind kind
        uuid session_id
        timestamptz truth_at
        timestamptz observed_at
        integer delay_ms "generated"
    }

    incidents ||--o{ incident_events : ""
    incident_groups |o--o{ incidents : ""
    incidents |o--o{ outbox : ""
    notification_channels ||--o{ notification_policies : ""
    notification_channels ||--o{ outbox : ""
    notification_channels ||--o{ alert_deliveries : ""
    outbox ||..o{ alert_deliveries : "no FK"
    chaos_sessions ||--o{ chaos_truth : ""
    chaos_sessions ||..o{ accuracy_measurements : "no FK"
```

### 2.5 Incident lifecycle

```mermaid
stateDiagram-v2
    [*] --> OPEN: failure threshold of DOWN rounds reached
    OPEN --> ACKNOWLEDGED: acknowledged in the UI or from a signed Slack or Discord link
    OPEN --> RESOLVED: recovery threshold of UP rounds reached
    ACKNOWLEDGED --> RESOLVED: recovery threshold of UP rounds reached
    RESOLVED --> [*]
```

Acknowledging from a signed link goes through the web page `/ack/<token>` (a GET there changes nothing) and then `POST /api/v2/ack/<token>`, which runs the same conditional update as the app with `acknowledged_by = NULL` and writes an `ACKNOWLEDGED` event with `actor_user_id = NULL` and `data = {"via": "link"}`.

`incidents_one_open_per_monitor` (a partial unique index) guarantees that a monitor never has two incidents that aren't `RESOLVED`, even if two evaluators briefly overlap during a failover.

### 2.6 Outbox row lifecycle

```mermaid
stateDiagram-v2
    [*] --> PENDING: evaluator inserts it in the same transaction as the incident change
    PENDING --> SENDING: notifier claims it with SKIP LOCKED, attempts plus 1, 60 s lease
    SENDING --> DELIVERED: receiver accepted it, or skipped without a send
    SENDING --> PENDING: send failed, retry after backoff
    SENDING --> SENDING: lease expired because the notifier died, claimed again
    SENDING --> FAILED: 8 attempts used up
    FAILED --> PENDING: user clicks Retry
    DELIVERED --> [*]: deleted after 7 days
```

### 2.7 Data lifecycle of the time series

```text
                0 ─────────── 3 days ─────────────────────── 30 days ──────────── 1 year
check_results   [ row store, ][ compressed (columnar), ~10× smaller ][ chunk dropped ]
rounds          [ row store, ][ compressed                          ][ chunk dropped ]
     │ refreshed every minute
     ▼
latency_1m      [ per minute, per monitor, per region               ][ dropped ]
     │ refreshed every 15 min (hierarchical: built from latency_1m)
     ▼
latency_1h      [ per hour, per monitor, per region ──────────────────────────────────][ dropped ]
uptime_1h       [ per hour, per monitor (from rounds) ────────────────────────────────][ dropped ]
                  └─ status page 90-day bars, uptime %, SLA numbers
```

Recent data is written and read in row form. After 3 days a chunk is compressed into columnar segments grouped by `monitor_id`. After 30 days the whole chunk (a day of data) is dropped in one cheap operation, with no row-by-row `DELETE`. Charts beyond 30 days read the hourly roll-ups.

---

## 3. Conventions

| Topic | Rule |
|---|---|
| Names | `snake_case`, plural table names, constraints named `<table>_<purpose>`. |
| Primary keys | `uuid DEFAULT gen_random_uuid()` for entities (safe to expose in URLs, generated anywhere). `bigint GENERATED ALWAYS AS IDENTITY` for append-only logs, where order matters and ids are never exposed. Hypertables use a natural composite key. |
| Time | Always `timestamptz`, stored in UTC; conversion to the user's time zone happens in the UI. |
| Closed value sets | Postgres `ENUM` types where the code switches over every value (`verdict`, `incident_status`, `outbox_status`). Adding a value is a one-line migration (`ALTER TYPE ... ADD VALUE`). |
| Open value sets | `text`: error classes (the probe adds new ones), region codes (data in `regions`), chaos modes. |
| Secrets | `*_enc bytea` = `nonce ‖ ciphertext ‖ tag` (AES-256-GCM), plus an `enc_key_id` so keys can be rotated. The AAD is a purpose label naming the column, e.g. `ka:monitors.headers_enc`, so a ciphertext copied into another column won't decrypt. Never returned in full by the API, never logged. |
| Tokens | Random 128-bit values, given to the user once and stored as `sha256` in `*_hash bytea` (with a short `token_prefix` for display). |
| Deletion | Monitors are soft-deleted (`deleted_at`) and purged after 30 days; everything a user owns cascades from `users`. Time-series rows have no foreign keys and expire through retention. |
| Free-text limits | Every user-controlled text column has a length `CHECK`. The database, not only the API, refuses a 10 MB "name". |

---

## 4. Schema (DDL)

The blocks below run in order on an empty database. They have been applied to `timescale/timescaledb-ha:pg16`.

### 4.1 Extensions, helpers and types

```sql
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE EXTENSION IF NOT EXISTS timescaledb_toolkit;   -- percentile_agg, rollup, approx_percentile

-- Keeps updated_at honest without relying on every code path to set it.
CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE TYPE monitor_type        AS ENUM ('HTTP', 'KEYWORD', 'TCP', 'HEARTBEAT', 'TLS');
CREATE TYPE keyword_mode        AS ENUM ('CONTAINS', 'NOT_CONTAINS');
CREATE TYPE verdict             AS ENUM ('UP', 'DEGRADED', 'DOWN', 'UNKNOWN');
CREATE TYPE round_close_reason  AS ENUM ('ALL_REPORTED', 'DEADLINE');
CREATE TYPE result_source       AS ENUM ('PROBE', 'HEARTBEAT_PING', 'HEARTBEAT_MISSED', 'PROBE_UNAVAILABLE');
CREATE TYPE probe_health        AS ENUM ('HEALTHY', 'UNHEALTHY');
CREATE TYPE incident_status     AS ENUM ('OPEN', 'ACKNOWLEDGED', 'RESOLVED');
CREATE TYPE incident_event_kind AS ENUM ('OPENED', 'REGIONS_CHANGED', 'ALERT_QUEUED', 'ALERT_DELIVERED',
                                         'ALERT_FAILED', 'ACKNOWLEDGED', 'NOTE', 'STATUS_UPDATE',
                                         'DEPLOY_DETECTED', 'GROUPED', 'RESOLVED');
CREATE TYPE channel_type        AS ENUM ('DISCORD', 'SLACK', 'EMAIL', 'WEBHOOK', 'TELEGRAM');
CREATE TYPE notify_event        AS ENUM ('DOWN', 'RECOVERED', 'DEGRADED', 'ANOMALY', 'REGRESSION',
                                         'CERT_EXPIRY', 'TEST');
CREATE TYPE outbox_status       AS ENUM ('PENDING', 'SENDING', 'DELIVERED', 'FAILED');
CREATE TYPE deploy_source       AS ENUM ('WEBHOOK', 'GITHUB', 'DEMO');
CREATE TYPE accuracy_kind       AS ENUM ('DETECTION', 'FALSE_ALERT', 'MISSED_OUTAGE', 'RECOVERY', 'HELD_BACK');
```

### 4.2 Accounts and access

```sql
CREATE TABLE users (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  email            text,                                  -- NULL for guests
  email_verified_at timestamptz,                          -- set by the email link, or by a provider's verified email
  password_hash    text,                                  -- NULL for guests and Google/GitHub-only accounts
  pending_email    text,                                  -- address waiting for its confirmation link (see below)
  is_guest         boolean     NOT NULL DEFAULT false,
  guest_expires_at timestamptz,                           -- pushed forward on activity (24 h)
  app_changes_seen_at timestamptz,                        -- up to when the member saw the changes of connected apps
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_guest_expiry    CHECK (is_guest = (guest_expires_at IS NOT NULL)),
  CONSTRAINT users_member_email    CHECK (is_guest OR email IS NOT NULL OR pending_email IS NOT NULL),
  CONSTRAINT users_email_shape     CHECK (email IS NULL OR (length(email) <= 254 AND position('@' IN email) > 1))
);
CREATE UNIQUE INDEX users_email_key       ON users (lower(email)) WHERE email IS NOT NULL;
CREATE INDEX        users_guest_expiry_idx ON users (guest_expires_at) WHERE is_guest;
CREATE TRIGGER users_updated_at BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE INDEX        users_pending_email_idx ON users (lower(pending_email)) WHERE pending_email IS NOT NULL;

-- External logins. One account can have a password, a Google login and a GitHub login at once.
CREATE TABLE user_identities (
  provider         text        NOT NULL CHECK (provider IN ('google', 'github')),
  provider_subject text        NOT NULL CHECK (length(provider_subject) BETWEEN 1 AND 255),
                                                          -- Google: the ID token's "sub"; GitHub: numeric user id
  user_id          uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  email            text        CHECK (length(email) <= 254),   -- provider's verified email at link time
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_used_at     timestamptz,
  PRIMARY KEY (provider, provider_subject),               -- the sign-in lookup
  CONSTRAINT user_identities_one_per_provider UNIQUE (user_id, provider)
);

-- Replaces users.refreshToken: one row per device, hashed, with rotation and reuse detection.
CREATE TABLE refresh_tokens (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  family_id   uuid        NOT NULL,                       -- every rotation of one sign-in shares it
  token_hash  bytea       NOT NULL UNIQUE,                -- sha256(token)
  user_agent  text        CHECK (length(user_agent) <= 512),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,                                -- set when rotated; a second use revokes the family
  revoked_at  timestamptz
);
CREATE INDEX refresh_tokens_user_idx   ON refresh_tokens (user_id);
CREATE INDEX refresh_tokens_family_idx ON refresh_tokens (family_id);
CREATE INDEX refresh_tokens_expiry_idx ON refresh_tokens (expires_at);

-- Tokens for the deploy webhook (POST /api/v2/deploys) and the MCP server (POST /mcp).
CREATE TABLE api_tokens (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name         text        NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  token_prefix text        NOT NULL,                      -- e.g. "ka_8f3a", shown in the UI
  token_hash   bytea       NOT NULL UNIQUE,
  scopes       text[]      NOT NULL DEFAULT '{deploys:write}',
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
CREATE INDEX api_tokens_user_idx ON api_tokens (user_id);

-- An app that a member let read the account through the MCP server, by pressing Allow. Ending the row ends its tokens.
CREATE TABLE oauth_grants (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  client_id    text        NOT NULL CHECK (length(client_id) <= 500),            -- the https address of the app's document
  client_name  text        NOT NULL CHECK (length(client_name) BETWEEN 1 AND 60), -- what the app calls itself
  scopes       text[]      NOT NULL,                      -- '{read}', or '{limited}' for anything less or more than reading all
  access       text        NOT NULL DEFAULT 'read' CHECK (access IN ('read', 'write')),
  monitor_ids  uuid[]      CHECK (cardinality(monitor_ids) BETWEEN 1 AND 50 AND array_position(monitor_ids, NULL) IS NULL), -- NULL: all, later ones too
  app_host     text        CHECK (length(app_host) <= 300), -- a registered app: where its answer goes
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  expires_at   timestamptz NOT NULL,                      -- pushed forward by every renewal
  revoked_at   timestamptz,
  UNIQUE (id, user_id),
  CONSTRAINT oauth_grants_limits CHECK (
    CASE WHEN access = 'read' AND monitor_ids IS NULL THEN scopes = '{read}' ELSE scopes = '{limited}' END)
);
CREATE INDEX oauth_grants_user_idx ON oauth_grants (user_id);

-- The code that goes back to the app through the browser. It works once, for a minute, and makes the grant.
CREATE TABLE oauth_codes (
  code_hash      bytea       PRIMARY KEY,                 -- sha256(code)
  user_id        uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  client_id      text        NOT NULL,
  client_name    text        NOT NULL,
  redirect_uri   text        NOT NULL,
  code_challenge text        NOT NULL,                    -- PKCE, S256
  scopes         text[]      NOT NULL,
  access         text        NOT NULL DEFAULT 'read' CHECK (access IN ('read', 'write')), -- these three as in oauth_grants
  monitor_ids    uuid[]      CHECK (cardinality(monitor_ids) BETWEEN 1 AND 50 AND array_position(monitor_ids, NULL) IS NULL),
  app_host       text        CHECK (length(app_host) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz,
  grant_id       uuid,                                    -- made with it; a second use ends it
  FOREIGN KEY (grant_id, user_id) REFERENCES oauth_grants (id, user_id) ON DELETE CASCADE,
  CONSTRAINT oauth_codes_limits CHECK (
    CASE WHEN access = 'read' AND monitor_ids IS NULL THEN scopes = '{read}' ELSE scopes = '{limited}' END)
);
CREATE INDEX oauth_codes_user_idx  ON oauth_codes (user_id);
CREATE INDEX oauth_codes_grant_idx ON oauth_codes (grant_id);

CREATE TABLE oauth_tokens (
  token_hash bytea       PRIMARY KEY,                     -- sha256(token)
  grant_id   uuid        NOT NULL REFERENCES oauth_grants (id) ON DELETE CASCADE,
  kind       text        NOT NULL CHECK (kind IN ('access', 'refresh')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz                                  -- refresh tokens: when it was replaced
);
CREATE INDEX oauth_tokens_grant_idx  ON oauth_tokens (grant_id);
CREATE INDEX oauth_tokens_expiry_idx ON oauth_tokens (expires_at);

-- What apps changed. Written in the transaction of the change.
CREATE TABLE monitor_changes (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  monitor_id  uuid        NOT NULL,
  grant_id    uuid        NOT NULL,                       -- no foreign key: the list outlives the connection
  app_name    text        NOT NULL,                       -- what the app calls itself
  app_host    text,                                       -- of its document; NULL: it only registered
  kind        text        NOT NULL CHECK (kind IN ('CREATED', 'UPDATED', 'PAUSED', 'RESUMED', 'ACKNOWLEDGED')),
  incident_id uuid,
  changes     jsonb       NOT NULL,                       -- {"intervalS": {"from": 60, "to": 300, "by": earlier change or null}}
  sealed      bytea,                                      -- AES-256-GCM: the full old address, when the list shows it cut
  sealed_key  smallint,
  risky       boolean     NOT NULL,                       -- can hide an outage: mailed
  at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  undone_at   timestamptz,
  FOREIGN KEY (monitor_id, user_id) REFERENCES monitors (id, user_id) ON DELETE CASCADE,
  CONSTRAINT monitor_changes_sealed CHECK ((sealed IS NULL) = (sealed_key IS NULL))
);
CREATE INDEX monitor_changes_user_idx    ON monitor_changes (user_id, at DESC, id DESC);
CREATE INDEX monitor_changes_monitor_idx ON monitor_changes (monitor_id);
CREATE INDEX monitor_changes_at_idx      ON monitor_changes (at);

-- Every try of an app to change something, for the limit. Kept a day.
CREATE TABLE app_writes (
  id       bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id  uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  grant_id uuid        NOT NULL,
  at       timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX app_writes_user_idx ON app_writes (user_id, at);
CREATE INDEX app_writes_at_idx   ON app_writes (at);

-- Counts one try. One call, so that parallel requests queue at the user's row and each statement below sees what the one
-- before committed. result: ok, gone (no write access any more), grant_limit or user_limit, with the time a place is free
-- (of the later one when both are full).
CREATE FUNCTION reserve_app_write(p_user uuid, p_grant uuid, per_grant integer, per_user integer)
RETURNS TABLE (result text, free_at timestamptz) LANGUAGE plpgsql SET lock_timeout = '5s' AS $$
DECLARE
  since timestamptz;
BEGIN
  PERFORM 1 FROM users WHERE id = p_user FOR NO KEY UPDATE;
  PERFORM 1 FROM oauth_grants g
    WHERE g.id = p_grant AND g.user_id = p_user AND g.access = 'write' AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp();
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'gone'::text, NULL::timestamptz;
    RETURN;
  END IF;
  since := clock_timestamp() - INTERVAL '1 hour';
  RETURN QUERY
    SELECT f.limited_by, f.at + INTERVAL '1 hour' FROM (
      (SELECT 'grant_limit'::text AS limited_by, w.at FROM app_writes w
       WHERE w.user_id = p_user AND w.grant_id = p_grant AND w.at > since ORDER BY w.at DESC OFFSET per_grant - 1 LIMIT 1)
      UNION ALL
      (SELECT 'user_limit'::text, w.at FROM app_writes w
       WHERE w.user_id = p_user AND w.at > since ORDER BY w.at DESC OFFSET per_user - 1 LIMIT 1)
    ) f ORDER BY f.at DESC LIMIT 1;
  IF FOUND THEN RETURN; END IF;
  INSERT INTO app_writes (user_id, grant_id) VALUES (p_user, p_grant);
  RETURN QUERY SELECT 'ok'::text, NULL::timestamptz;
END $$;
```

**Notes**
- Email uniqueness is on `lower(email)`, so `Bob@x.io` and `bob@x.io` are the same account.
- **Emails are stored trimmed and lowercased** by the API and looked up by exact match (`lower(email) = $1`, which the unique index serves). Never use Prisma's `mode: "insensitive"`: it becomes `ILIKE`, where `_` and `%` are wildcards.
- **Sign-in lookup:** password sign-in finds the user by `lower(email)`; Google and GitHub sign-in find them by `(provider, provider_subject)`, never by email, because a provider email can change or be reused.
- **Every member can still sign in:** a member needs a password **or** at least one `user_identities` row. A `CHECK` can't look at another table, so the API enforces this: unlinking the last identity of an account without a password is refused.
- **Linking** happens only for an already signed-in user (from settings). An unknown `(provider, subject)` whose email matches an existing account is **not** merged into it, because matching emails is a known account-takeover path. The user signs in to that account first and links from there.
- Google and GitHub access tokens are used once during sign-in and never stored; the OAuth `state`, PKCE verifier and OIDC nonce live in Redis for 10 minutes (`ka:oauth:<state>`).
- A guest becomes a member with one `UPDATE` (set the email, plus a password or a new `user_identities` row in the same transaction; `is_guest = false`, `guest_expires_at = NULL`); the constraints check that the result is a valid member, and the guest's monitors stay attached.
- **Who writes `user_identities` (M4 Task 16):** only the API's provider callback, in one transaction with the user it belongs to: a new account (user and identity together), a link to the signed-in member, or a guest's conversion. `last_used_at` is set on each sign-in through it. Unlinking deletes the row after checking, under `FOR UPDATE` on the user, that a password or another identity remains.
- Refresh-token **reuse detection**: rotating a token sets `used_at` and issues a new one in the same family. If a token with `used_at` set is presented again, it was stolen, so every token in its family is revoked.
- **Two tabs racing:** a token presented again **within 10 s** of its rotation is treated as two tabs refreshing at once, not theft: the API answers 401 `REFRESH_RACE` and revokes nothing (the other request already set the new cookie). Only reuse after that window revokes the family (`TOKEN_REUSED`).

### 4.3 Monitor configuration

```sql

**Email confirmation (migration `20261221000200`).** A password sign-up, and a guest's "Save my monitors" with a
password, set `pending_email` and `password_hash` on a guest; the guest becomes a member (`email`, `email_verified_at`,
`is_guest = false`) only when the confirmation link is clicked. A pending address reserves nothing: several guests may
hold it, and the first click clears the others. A member whose address was never confirmed loses it to a provider
sign-in for the same address: its `email` moves to `pending_email` (the `users_member_email` check allows that).
CREATE TABLE regions (
  code         text             PRIMARY KEY CHECK (code ~ '^[a-z]{3}$'),
  provider     text             NOT NULL DEFAULT 'aws',
  cloud_region text             NOT NULL UNIQUE,
  display_name text             NOT NULL,
  latitude     double precision NOT NULL,
  longitude    double precision NOT NULL,
  enabled      boolean          NOT NULL DEFAULT true    -- regions are disabled, never deleted
);
INSERT INTO regions (code, cloud_region, display_name, latitude, longitude) VALUES
  ('fra', 'eu-central-1',   'Frankfurt',     50.11,   8.68),
  ('iad', 'us-east-1',      'N. Virginia',   38.95, -77.45),
  ('sin', 'ap-southeast-1', 'Singapore',      1.35, 103.82);

-- The probe fleet, for the under-the-hood page. The scheduler updates a row after each batch.
CREATE TABLE probes (
  id                 text         PRIMARY KEY,            -- 'aws:eu-central-1'
  region             text         NOT NULL REFERENCES regions (code),
  version            text         NOT NULL,
  health             probe_health NOT NULL DEFAULT 'HEALTHY',
  last_batch_at      timestamptz,
  last_cold_start_at timestamptz,
  updated_at         timestamptz  NOT NULL DEFAULT now()
);

CREATE TABLE monitors (
  id                 uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid         NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type               monitor_type NOT NULL,
  name               text         NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  target             text         CHECK (length(target) <= 2048),  -- URL, host:port or host; NULL for HEARTBEAT
  method             text         NOT NULL DEFAULT 'GET' CHECK (method IN ('GET', 'HEAD', 'POST')),
  headers_enc        bytea,                                          -- AES-256-GCM
  enc_key_id         smallint,
  body               text         CHECK (octet_length(body) <= 16384),
  expect_status      jsonb        NOT NULL DEFAULT '[[200, 399]]',  -- list of inclusive [from, to] ranges
  keyword            text         CHECK (length(keyword) <= 256),
  keyword_mode       keyword_mode,
  follow_redirects   boolean      NOT NULL DEFAULT false,            -- each hop re-checked against SSRF rules
  max_latency_ms     integer      CHECK (max_latency_ms > 0),
  tls_warn_days      smallint     NOT NULL DEFAULT 14 CHECK (tls_warn_days BETWEEN 1 AND 90),
  timeout_ms         integer      NOT NULL DEFAULT 10000 CHECK (timeout_ms BETWEEN 1000 AND 30000),
  interval_s         integer      NOT NULL DEFAULT 60 CHECK (interval_s BETWEEN 30 AND 3600),
  regions            text[]       NOT NULL DEFAULT '{fra,iad,sin}',
  quorum             smallint,                                       -- NULL = majority of regions
  failure_threshold  smallint     NOT NULL DEFAULT 2 CHECK (failure_threshold BETWEEN 1 AND 10),
  recovery_threshold smallint     NOT NULL DEFAULT 2 CHECK (recovery_threshold BETWEEN 1 AND 10),
  may_sleep          boolean      NOT NULL DEFAULT false,
  is_demo            boolean      NOT NULL DEFAULT false,
  chaos_session_id   uuid,                                           -- FK added in 4.7
  tags               text[]       NOT NULL DEFAULT '{}',
  config_version     integer      NOT NULL DEFAULT 1,
  paused_at          timestamptz,
  deleted_at         timestamptz,
  created_at         timestamptz  NOT NULL DEFAULT now(),
  set_by_app         jsonb        NOT NULL DEFAULT '{}',  -- settings an app wrote last: {"<column>": "<monitor_changes.id>"}
  updated_at         timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT monitors_id_user_key   UNIQUE (id, user_id),            -- target of composite FKs
  CONSTRAINT monitors_id_type_key   UNIQUE (id, type),               -- lets heartbeats require type = HEARTBEAT
  CONSTRAINT monitors_target        CHECK ((type = 'HEARTBEAT') = (target IS NULL)),
  CONSTRAINT monitors_keyword       CHECK ((keyword IS NULL) = (keyword_mode IS NULL)
                                           AND (type <> 'KEYWORD' OR keyword IS NOT NULL)),
  CONSTRAINT monitors_regions       CHECK (CASE WHEN type = 'HEARTBEAT' THEN cardinality(regions) = 0
                                                ELSE cardinality(regions) BETWEEN 1 AND 8 END),
  CONSTRAINT monitors_quorum        CHECK (quorum IS NULL OR quorum BETWEEN 1 AND cardinality(regions)),
  CONSTRAINT monitors_expect_status CHECK (jsonb_typeof(expect_status) = 'array'),
  CONSTRAINT monitors_tags          CHECK (cardinality(tags) <= 20)
);
CREATE INDEX monitors_user_idx ON monitors (user_id, created_at) WHERE deleted_at IS NULL;

-- updated_at plus config_version: every change gets a new version, so the scheduler and evaluator
-- can ignore a ka:events:monitor message older than the config they already hold.
CREATE FUNCTION monitors_touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at     := now();
  NEW.config_version := OLD.config_version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER monitors_touch BEFORE UPDATE ON monitors FOR EACH ROW EXECUTE FUNCTION monitors_touch();

CREATE TABLE heartbeats (
  monitor_id    uuid         PRIMARY KEY,
  monitor_type  monitor_type NOT NULL DEFAULT 'HEARTBEAT' CHECK (monitor_type = 'HEARTBEAT'),
  token_hash    bytea        NOT NULL UNIQUE,             -- sha256 of the token in /hb/<token>
  token_prefix  text         NOT NULL,
  period_s      integer      CHECK (period_s BETWEEN 60 AND 2592000),
  cron_expr     text         CHECK (length(cron_expr) <= 100),
  timezone      text         NOT NULL DEFAULT 'UTC',
  grace_s       integer      NOT NULL DEFAULT 300 CHECK (grace_s BETWEEN 0 AND 86400),
  last_ping_at  timestamptz,
  last_start_at timestamptz,                              -- /start ping, for run duration
  last_ping_ok  boolean,                                  -- false for a /fail ping
  last_run_ms   integer,                                  -- /start → ping, when both arrived
  published_ping_at timestamptz,                          -- the last ping the scheduler put on the stream
  processed_ping_at timestamptz,                          -- the last ping the evaluator committed
  failed_ping_at    timestamptz,                          -- a /fail ping replaced before the evaluator confirmed it
  failed_run_ms     integer,
  unjudged_at       timestamptz,                          -- the last deadline an outage of ours left unjudged, looked at again
  armed_at          timestamptz  NOT NULL DEFAULT now(),  -- misses count from the later of the last ping and this
  next_due_at       timestamptz,                          -- written by the scheduler, for display
  schedule_error    text         CHECK (length(schedule_error) <= 200),  -- written by the scheduler
  set_by_app    jsonb        NOT NULL DEFAULT '{}',       -- as in monitors
  FOREIGN KEY (monitor_id, monitor_type) REFERENCES monitors (id, type) ON DELETE CASCADE,
  CONSTRAINT heartbeats_schedule CHECK ((period_s IS NULL) <> (cron_expr IS NULL))
);
-- Pings recorded by the API but not yet published to the stream by the scheduler (usually empty).
CREATE INDEX heartbeats_unpublished_idx ON heartbeats (monitor_id)
  WHERE last_ping_at > coalesce(published_ping_at, '-infinity');

CREATE TABLE deploys (
  id          uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid          NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  service     text          NOT NULL CHECK (service ~ '^[A-Za-z0-9._-]{1,64}$'),
  version     text          NOT NULL CHECK (length(version) BETWEEN 1 AND 128),
  commit_sha  text          CHECK (commit_sha ~ '^[0-9a-f]{7,40}$'),
  url         text          CHECK (length(url) <= 2048),
  source      deploy_source NOT NULL DEFAULT 'WEBHOOK',
  deployed_at timestamptz   NOT NULL DEFAULT now()
);
CREATE INDEX deploys_user_service_time_idx ON deploys (user_id, service, deployed_at DESC);
ALTER TABLE deploys ADD CONSTRAINT deploys_id_user_key UNIQUE (id, user_id);   -- for same-owner links

CREATE TABLE monitor_deploy_links (
  monitor_id uuid NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  service    text NOT NULL CHECK (service ~ '^[A-Za-z0-9._-]{1,64}$'),
  PRIMARY KEY (monitor_id, service)
);

CREATE TABLE status_pages (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  slug          text        NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  title         text        NOT NULL CHECK (length(title) BETWEEN 1 AND 100),
  custom_domain text        UNIQUE CHECK (length(custom_domain) <= 253),
  show_urls     boolean     NOT NULL DEFAULT false,
  published     boolean     NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT status_pages_id_user_key UNIQUE (id, user_id)
);
CREATE INDEX status_pages_user_idx ON status_pages (user_id);
CREATE TRIGGER status_pages_updated_at BEFORE UPDATE ON status_pages FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE status_page_monitors (
  status_page_id uuid     NOT NULL,
  monitor_id     uuid     NOT NULL,
  user_id        uuid     NOT NULL,
  display_name   text     NOT NULL CHECK (length(display_name) BETWEEN 1 AND 100),
  position       smallint NOT NULL CHECK (position >= 0),
  PRIMARY KEY (status_page_id, monitor_id),
  CONSTRAINT status_page_monitors_position UNIQUE (status_page_id, position) DEFERRABLE INITIALLY IMMEDIATE,
  FOREIGN KEY (status_page_id, user_id) REFERENCES status_pages (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (monitor_id, user_id)     REFERENCES monitors (id, user_id)     ON DELETE CASCADE
);
CREATE INDEX status_page_monitors_monitor_idx ON status_page_monitors (monitor_id);

-- Whoever changes such a column otherwise removes its mark.
CREATE FUNCTION drop_app_marks() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  k   text;
  old_row jsonb := to_jsonb(OLD);
  new_row jsonb := to_jsonb(NEW);
BEGIN
  FOR k IN SELECT jsonb_object_keys(OLD.set_by_app) LOOP
    IF new_row -> k IS DISTINCT FROM old_row -> k AND NEW.set_by_app -> k IS NOT DISTINCT FROM OLD.set_by_app -> k THEN
      NEW.set_by_app := NEW.set_by_app - k;
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER monitors_app_marks BEFORE UPDATE ON monitors
  FOR EACH ROW WHEN (OLD.set_by_app <> '{}') EXECUTE FUNCTION drop_app_marks();
CREATE TRIGGER heartbeats_app_marks BEFORE UPDATE ON heartbeats
  FOR EACH ROW WHEN (OLD.set_by_app <> '{}') EXECUTE FUNCTION drop_app_marks();
```

**Notes**
- **Composite foreign keys keep tenants apart.** `status_page_monitors` carries `user_id`, and both of its foreign keys include it. A status page can therefore only list monitors of the **same** user, even if an API bug passed someone else's monitor id. The same pattern protects `notification_policies`, `incidents` and `outbox`.
- `heartbeats.monitor_type` is a constant column used only by the foreign key `(monitor_id, monitor_type) → monitors (id, type)`: a heartbeat row can exist only for a monitor of type `HEARTBEAT`, and that monitor's type can't change afterwards.
- `expect_status` is `jsonb` (`[[200, 399]]`) rather than Postgres' `int4multirange` because Prisma can read and write `jsonb` but not multiranges.
- `regions` is an array instead of a join table: the scheduler loads each monitor in one row, and there are only a handful of regions. Arrays can't have foreign keys, so the API validates codes against `regions`, and a region is disabled rather than deleted.
- The **position** constraint is `DEFERRABLE`, so reordering a status page (swapping two positions) works in one transaction.
- No index on `tags`: users have at most 20 monitors, so tag filtering happens in memory.
- **When `probes` is written (M3 D33):** only the scheduler leader writes it. Successful calls are coalesced per `probe_id` (`aws:<AWS region>`) and upserted every 5 s, plus once more when leadership ends: `version`, `health` and `last_batch_at` come from the newest batch, and `last_cold_start_at` is set only by a batch that was a cold start (otherwise the old value is kept). Failed or skipped calls don't touch the row: the probe didn't answer, so there is no version or health to record. A failed flush keeps its rows for the next one.
- **Deploys (M5):** only the API writes `deploys`. The same version and commit as the service's newest deploy, within 10 minutes, is one row; an advisory lock per user and service makes parallel repeats wait. `url` is stored encoded, `http` or `https` only, without credentials. `monitor_deploy_links` holds at most 5 services per monitor (the API checks this). Changing them doesn't write `monitors`, so `config_version` stays.
- **`api_tokens`:** `token_hash` is the SHA-256 of `ka_` plus 43 base64url characters. `scopes` holds one value, which the API checks: `deploys:write` for the deploy webhook or `read` for the MCP server. Rows from before `read` existed have `deploys:write`, so they can't read. At most 5 unrevoked per member, none for guests. `last_used_at` is written at most once a minute. Revoking sets `revoked_at`.
- **`oauth_grants`, `oauth_codes`, `oauth_tokens`:** apps that signed in through the browser (spec section 4.13). One grant per Allow, so the same app can have several. A grant is live while `revoked_at` is null and `expires_at` is ahead; ending the row ends all of its tokens, which are looked up together with it. A renewal locks the grant's row, so two at once come one after the other. A code is used up by `UPDATE … WHERE used_at IS NULL`; its `grant_id` finds what to end when it comes back. Trading a code, allowing an app and a password reset each lock the user's row first, so a reset misses nothing. Allowing an app also needs an unrevoked row in `refresh_tokens` that is as old as the session's access token: after a reset there is none, whatever Redis says. At most 20 live grants per member.
- **What a grant allows:** `access` and `monitor_ids`, copied from the code by `INSERT … SELECT`. The version before write access looks for `'read'` in `scopes`; a limited grant holds `'{limited}'`, so during a deploy that version finds no such connection instead of treating it as one that reads everything. The CHECK keeps the three together. A registered app's `client_id` is `urn:keepalive:app:<sha256>`.
- **`monitor_changes`, `app_writes`:** what connected apps changed, and their tries. The lock order is user, grant, monitor, heartbeat, incident, outbox; the change holds the grant `FOR SHARE` to its end, so ending a grant waits for it. `changes` holds for each setting `from`, `to` and `by`, the app's change that wrote `from`, so that Undo can restore the mark too. An address longer than 300 characters or with a query string is shown cut, and kept whole in `sealed`. `reserve_app_write()` locks the user's row, so parallel requests can't pass the limit.

### 4.4 Evaluation and time series

```sql
-- Live state per monitor. Verdict, counters and region chips are written on every closed round
-- (in the same transaction as the round); the latency models are snapshotted every minute.
CREATE TABLE monitor_state (
  monitor_id       uuid        PRIMARY KEY REFERENCES monitors (id) ON DELETE CASCADE,
  verdict          verdict     NOT NULL DEFAULT 'UNKNOWN',
  verdict_since    timestamptz NOT NULL DEFAULT now(),
  consecutive_down integer     NOT NULL DEFAULT 0 CHECK (consecutive_down >= 0),
  consecutive_up   integer     NOT NULL DEFAULT 0 CHECK (consecutive_up >= 0),
  last_round_at    timestamptz,                          -- scheduled_at of the last closed round
  region_status    jsonb       NOT NULL DEFAULT '{}',    -- {"fra": {"ok": true, "ms": 182}, ...}; {} for cron jobs
  tls_not_after    timestamptz,
  tls_issuer       text,
  ewma             jsonb       NOT NULL DEFAULT '{}',    -- per region: mean, variance and count of ln(total_ms)
  cusum            jsonb       NOT NULL DEFAULT '{}',    -- per region: baseline, sum, last values, hash of the target
  models_saved_at  timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT monitor_state_counters CHECK (consecutive_down = 0 OR consecutive_up = 0)
) WITH (fillfactor = 70);   -- leave room on each page so the frequent updates stay HOT (no index churn)

-- One row per round. Inserted as OPEN with the round's first vote (so a failover can always rebuild
-- and close it), then completed when the round closes.
CREATE TABLE rounds (
  scheduled_at     timestamptz        NOT NULL,
  monitor_id       uuid               NOT NULL,
  expected_regions text[]             NOT NULL,           -- regions asked
  quorum           smallint           NOT NULL,
  dispatched_at    timestamptz,                           -- NULL for heartbeat rounds
  deadline_at      timestamptz        NOT NULL,           -- the same in every region
  verdict          verdict,                               -- NULL while open
  reporting        smallint,                              -- eligible votes (on time, healthy probe)
  failures         smallint,
  closed_at        timestamptz,                           -- NULL while open
  close_reason     round_close_reason,
  CONSTRAINT rounds_key    UNIQUE (monitor_id, scheduled_at),
  CONSTRAINT rounds_closed CHECK ((closed_at IS NULL) = (verdict IS NULL)
                                  AND (closed_at IS NULL) = (close_reason IS NULL)
                                  AND (closed_at IS NULL) = (reporting IS NULL)
                                  AND (closed_at IS NULL) = (failures IS NULL)),
  CONSTRAINT rounds_counts CHECK (failures <= reporting AND reporting <= cardinality(expected_regions))
);
SELECT create_hypertable('rounds', by_range('scheduled_at', INTERVAL '1 day'));
-- Open rounds: the failover rebuild reads exactly these (normally a few hundred rows at most).
CREATE INDEX rounds_open_idx ON rounds (monitor_id, scheduled_at) WHERE closed_at IS NULL;

-- One row per region per round (and one per heartbeat ping or missed deadline, region 'hb').
CREATE TABLE check_results (
  scheduled_at    timestamptz   NOT NULL,                 -- the round's scheduled time: identical for retries
  monitor_id      uuid          NOT NULL,
  region          text          NOT NULL,                 -- 'fra' | 'iad' | 'sin' | 'hb'
  source          result_source NOT NULL,
  probe_id        text          NOT NULL,                 -- 'aws:eu-central-1', 'api', 'scheduler'
  probe_version   text,
  started_at      timestamptz   NOT NULL,                 -- when the probe started the check
  received_at     timestamptz   NOT NULL,                 -- when the scheduler got the response
  ok              boolean       NOT NULL,
  status_code     smallint,
  error_class     text,
  error_detail    text          CHECK (length(error_detail) <= 512),
  dns_ms          integer,
  connect_ms      integer,
  tls_ms          integer,
  ttfb_ms         integer,
  total_ms        integer,                                -- heartbeats: run duration (/start → ping)
  resolved_ip     inet,
  tls_not_after   timestamptz,
  late            boolean       NOT NULL DEFAULT false,   -- received after the round's deadline
  probe_unhealthy boolean       NOT NULL DEFAULT false,   -- batch failed its canary checks
  is_anomaly      boolean       NOT NULL DEFAULT false,
  is_cold_start   boolean       NOT NULL DEFAULT false,
  -- Timescale requires the partitioning column in every unique index. scheduled_at is fixed per
  -- round, so this is effectively unique per (monitor, round, region): a retried batch maps to the same row.
  CONSTRAINT check_results_key   UNIQUE (monitor_id, scheduled_at, region),
  CONSTRAINT check_results_error CHECK (ok OR error_class IS NOT NULL)
);
SELECT create_hypertable('check_results', by_range('scheduled_at', INTERVAL '1 day'));

-- Columnar compression after 3 days, grouped by monitor. The unique key's columns are all in
-- segmentby/orderby, which keeps the key enforceable on compressed chunks.
ALTER TABLE check_results SET (
  timescaledb.compress,
  timescaledb.compress_segmentby = 'monitor_id',
  timescaledb.compress_orderby   = 'scheduled_at DESC, region'
);
ALTER TABLE rounds SET (
  timescaledb.compress,
  timescaledb.compress_segmentby = 'monitor_id',
  timescaledb.compress_orderby   = 'scheduled_at DESC'
);
SELECT add_compression_policy('check_results', compress_after => INTERVAL '3 days');
SELECT add_compression_policy('rounds',        compress_after => INTERVAL '3 days');
SELECT add_retention_policy('check_results', drop_after => INTERVAL '30 days');
SELECT add_retention_policy('rounds',        drop_after => INTERVAL '30 days');

-- Latency per minute, per monitor and region. Only real probe checks that succeeded.
CREATE MATERIALIZED VIEW latency_1m WITH (timescaledb.continuous) AS
SELECT time_bucket(INTERVAL '1 minute', scheduled_at) AS bucket,
       monitor_id,
       region,
       count(*)                       AS checks,
       count(*) FILTER (WHERE ok)     AS ok_checks,
       percentile_agg(total_ms)       AS latency           -- UddSketch: p50/p95/p99, mergeable
FROM check_results
WHERE source = 'PROBE' AND ok AND total_ms IS NOT NULL
GROUP BY time_bucket(INTERVAL '1 minute', scheduled_at), monitor_id, region
WITH NO DATA;

-- Hourly roll-up built from the per-minute one (a hierarchical continuous aggregate).
CREATE MATERIALIZED VIEW latency_1h WITH (timescaledb.continuous) AS
SELECT time_bucket(INTERVAL '1 hour', bucket) AS bucket,
       monitor_id,
       region,
       sum(checks)     AS checks,
       sum(ok_checks)  AS ok_checks,
       rollup(latency) AS latency
FROM latency_1m
GROUP BY time_bucket(INTERVAL '1 hour', bucket), monitor_id, region
WITH NO DATA;

-- Uptime comes from round verdicts, not from individual checks: under quorum, one failing
-- region does not make the monitor down.
CREATE MATERIALIZED VIEW uptime_1h WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
SELECT time_bucket(INTERVAL '1 hour', scheduled_at) AS bucket,
       monitor_id,
       count(*) FILTER (WHERE verdict = 'UP')       AS up,
       count(*) FILTER (WHERE verdict = 'DEGRADED') AS degraded,
       count(*) FILTER (WHERE verdict = 'DOWN')     AS down,
       count(*) FILTER (WHERE verdict = 'UNKNOWN')  AS unknown
FROM rounds
GROUP BY time_bucket(INTERVAL '1 hour', scheduled_at), monitor_id
WITH NO DATA;

-- Refresh windows reach back a day, which covers normal backlogs (the scheduler stops appending after 12 hours,
-- spec section 7.3). Only invalidated buckets are recomputed, so a wide window stays cheap. Rows older than the
-- window (an evaluator that was down for days) are handled by the backfill below.
SELECT add_continuous_aggregate_policy('latency_1m', start_offset => INTERVAL '1 day',
       end_offset => INTERVAL '1 minute', schedule_interval => INTERVAL '1 minute');
SELECT add_continuous_aggregate_policy('latency_1h', start_offset => INTERVAL '3 days',
       end_offset => INTERVAL '1 hour', schedule_interval => INTERVAL '15 minutes');
SELECT add_continuous_aggregate_policy('uptime_1h', start_offset => INTERVAL '3 days',
       end_offset => INTERVAL '1 hour', schedule_interval => INTERVAL '5 minutes');
-- Backfill for results older than the refresh windows. The evaluator records the time range of any batch
-- whose rows are more than 20 hours old; a job refreshes those ranges in every roll-up, oldest level first.
CREATE TABLE cagg_backfill (
  id        bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  from_at   timestamptz NOT NULL,
  to_at     timestamptz NOT NULL,
  CONSTRAINT cagg_backfill_range CHECK (from_at < to_at)
);

CREATE PROCEDURE ka_cagg_backfill(job_id integer, config jsonb)
LANGUAGE plpgsql AS $$
DECLARE f timestamptz; t timestamptz; ids bigint[];
BEGIN
  -- the ids read, not max(id): ids are handed out at insert, so a lower id can commit after this
  SELECT date_trunc('hour', min(from_at)), date_trunc('hour', max(to_at)) + INTERVAL '1 hour', array_agg(id)
  INTO f, t, ids FROM cagg_backfill;
  IF ids IS NULL THEN RETURN; END IF;
  -- whole hours, so the hourly roll-ups see complete buckets; finest level first
  CALL refresh_continuous_aggregate('latency_1m', f, t);
  CALL refresh_continuous_aggregate('latency_1h', f, t);
  CALL refresh_continuous_aggregate('uptime_1h',  f, t);
  DELETE FROM cagg_backfill WHERE id = ANY (ids);   -- ranges queued meanwhile wait for the next run
END $$;
SELECT add_job('ka_cagg_backfill', INTERVAL '5 minutes');

SELECT add_retention_policy('latency_1m', drop_after => INTERVAL '30 days');
SELECT add_retention_policy('latency_1h', drop_after => INTERVAL '1 year');
SELECT add_retention_policy('uptime_1h',  drop_after => INTERVAL '1 year');
```

**Notes**
- **A decided round stays open until it is applied (D4).** `rounds` is closed (`verdict`, `closed_at`) in the same transaction that applies it to `monitor_state`. A round decided while an earlier round of the same monitor is still open therefore stays open in the table, and the failover rebuild (5.3) finds it without an extra query.
- **No `round_id` column.** A round *is* `(monitor_id, scheduled_at)`, so storing `monitorId:scheduledAtMs` as text (~50 bytes) on every row would only repeat the key. Stream entries can still carry it as a string.
- **Heartbeats use the same tables.** A ping becomes a `check_results` row with `region = 'hb'` and `source = 'HEARTBEAT_PING'` (or `HEARTBEAT_MISSED` with `ok = false`), plus a one-vote round. Uptime bars, incidents and charts then work for heartbeats with no special cases.
- `PROBE_UNAVAILABLE` results are stored (`ok = false`, `error_class = 'PROBE_UNAVAILABLE'`) for the under-the-hood page, but they never count as votes, and the latency roll-ups only read `source = 'PROBE'`.
- **When flags are set:** `late` and `probe_unhealthy` come from the stream entry. `is_anomaly` is set at insert time: the evaluator scores the latency in memory before inserting. A check that waited to be a possible cold start is judged one check later, so it is never marked slow. `is_cold_start` is set by an `UPDATE` when another city or the next check was normal, only on rows of the last 2 days. Both are written only with `KA_DETECTION=on`.
- **Latency models:** the evaluator's leader keeps them in memory and saves the changed ones once a minute and when it stops (`shadow` and `on`). They learn only from results that their own commit inserted: `PROBE`, ok, on time, from a healthy probe, for HTTP and keyword monitors that aren't paused. After a failover, the checks since the last save are missing from them.
- **Uptime % = (up + degraded) / (up + degraded + down).** `UNKNOWN` rounds (not enough votes) are left out instead of counted as downtime. Whether `DEGRADED` counts as up is open question Q3.
- `uptime_1h` has real-time aggregation on (`materialized_only = false`), so status pages include the current hour. The latency roll-ups don't need it: the live chart reads raw rows for the last few minutes.
- The TimescaleDB 2.18+ names for these functions are `add_columnstore_policy` and `timescaledb.enable_columnstore` / `segmentby` / `orderby`. The classic `compress` names above still work and are what the image currently accepts without warnings about removed features. Switch when the deprecation becomes a removal.

### 4.5 Incidents and latency events

```sql
CREATE TABLE incident_groups (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  opened_at     timestamptz NOT NULL DEFAULT now(),
  closed_at     timestamptz,
  cause_summary text,                                     -- "All resolve to ASN 13335 (Cloudflare) ..."
  features      jsonb       NOT NULL DEFAULT '{}'         -- shared IP, /24, ASN, NS, error class, deploy
);
CREATE INDEX incident_groups_open_idx ON incident_groups (user_id, opened_at DESC) WHERE closed_at IS NULL;
ALTER TABLE incident_groups ADD CONSTRAINT incident_groups_id_user_key UNIQUE (id, user_id);

CREATE TABLE incidents (
  id                  uuid            PRIMARY KEY DEFAULT gen_random_uuid(),
  monitor_id          uuid            NOT NULL,
  user_id             uuid            NOT NULL,
  group_id            uuid,
  status              incident_status NOT NULL DEFAULT 'OPEN',
  first_failure_at    timestamptz     NOT NULL,           -- time to detect = opened_at - first_failure_at
  opened_at           timestamptz     NOT NULL DEFAULT now(),
  acknowledged_at     timestamptz,
  acknowledged_by     uuid            REFERENCES users (id) ON DELETE SET NULL,
  resolved_at         timestamptz,
  error_class         text,
  failing_regions     text[]          NOT NULL DEFAULT '{}',
  summary             text            CHECK (length(summary) <= 2000),   -- plain-English diagnosis
  suspected_deploy_id uuid,
  notify_count        integer         NOT NULL DEFAULT 0, -- occurrence counter in outbox keys
  last_notified_at    timestamptz,
  FOREIGN KEY (monitor_id, user_id) REFERENCES monitors (id, user_id) ON DELETE CASCADE,
  -- Same-owner links: the group and the suspected deploy must belong to the incident's user.
  -- A NULL link isn't checked; deleting the target clears only the link column (PostgreSQL 15+).
  FOREIGN KEY (group_id, user_id)            REFERENCES incident_groups (id, user_id) ON DELETE SET NULL (group_id),
  FOREIGN KEY (suspected_deploy_id, user_id) REFERENCES deploys (id, user_id)         ON DELETE SET NULL (suspected_deploy_id),
  CONSTRAINT incidents_id_user_key  UNIQUE (id, user_id),
  CONSTRAINT incidents_resolved     CHECK ((status = 'RESOLVED') = (resolved_at IS NOT NULL)),
  CONSTRAINT incidents_acknowledged CHECK (status <> 'ACKNOWLEDGED' OR acknowledged_at IS NOT NULL),
  CONSTRAINT incidents_time_order   CHECK (first_failure_at <= opened_at
                                           AND (resolved_at IS NULL OR resolved_at >= opened_at))
);
-- The guarantee that matters most: never two unresolved incidents for one monitor.
CREATE UNIQUE INDEX incidents_one_open_per_monitor ON incidents (monitor_id) WHERE status <> 'RESOLVED';
CREATE INDEX incidents_monitor_time_idx ON incidents (monitor_id, opened_at DESC);
CREATE INDEX incidents_user_open_idx    ON incidents (user_id, opened_at DESC) WHERE status <> 'RESOLVED';

-- Append-only timeline. No service role has UPDATE or DELETE on it (section 4.8).
CREATE TABLE incident_events (
  id            bigint              GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  incident_id   uuid                NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
  at            timestamptz         NOT NULL DEFAULT now(),
  kind          incident_event_kind NOT NULL,
  actor_user_id uuid                REFERENCES users (id) ON DELETE SET NULL,   -- NULL = the system
  is_public     boolean             NOT NULL DEFAULT false,                     -- shown on status pages
  data          jsonb               NOT NULL DEFAULT '{}'
);
CREATE INDEX incident_events_incident_idx ON incident_events (incident_id, at);

-- Sustained latency shifts found by CUSUM (the bands on the chart).
CREATE TABLE regressions (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  monitor_id     uuid        NOT NULL,
  user_id        uuid        NOT NULL,
  region         text        NOT NULL,
  changepoint_at timestamptz NOT NULL,                    -- where the CUSUM sum was last 0
  detected_at    timestamptz NOT NULL DEFAULT now(),
  before_ms      integer     NOT NULL,
  after_ms       integer     NOT NULL,
  deploy_id      uuid,
  FOREIGN KEY (monitor_id, user_id) REFERENCES monitors (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (deploy_id, user_id)  REFERENCES deploys (id, user_id)  ON DELETE SET NULL (deploy_id),
  CONSTRAINT regressions_key UNIQUE (monitor_id, region, changepoint_at)  -- a failover can't record it twice
);
CREATE INDEX regressions_detected_idx ON regressions (detected_at);

-- Problems with our own fleet, not with user targets (spec 8.4: region-wide network issues).
CREATE TABLE system_events (
  id     bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at     timestamptz NOT NULL DEFAULT now(),
  kind   text        NOT NULL CHECK (kind IN ('REGION_NETWORK_ISSUE', 'PROBE_UNHEALTHY', 'PROBE_UNAVAILABLE')),
  region text        REFERENCES regions (code),
  data   jsonb       NOT NULL DEFAULT '{}'
);
CREATE INDEX system_events_at_idx ON system_events (at DESC);
```

**Notes**
- **Two writers, separate columns:** the evaluator opens and resolves incidents; the API only acknowledges them. Column grants (section 4.8) enforce that, and both writes are conditional: acknowledging uses `WHERE status = 'OPEN'`, resolving uses `WHERE status IN ('OPEN', 'ACKNOWLEDGED')`. An acknowledgement racing a resolution therefore can't corrupt the state, and an acknowledged incident still resolves.
- **`regressions`** has one row per city of a confirmed slowdown, written in the batch's transaction and only with `KA_DETECTION=on`. `changepoint_at` and `detected_at` are scheduled times of checks. The owner is read from `monitors` at insert. `deploy_id` is looked up before the insert, from 15 minutes before the changepoint to the first slow check.
- **Same-owner links everywhere:** the monitor, the group and the suspected deploy of an incident must all belong to the incident's `user_id`, enforced by composite foreign keys, as for regressions and outbox rows.
- `incidents.user_id` duplicates `monitors.user_id` on purpose. The composite foreign key keeps it correct, and it makes "my open incidents" a single index lookup.
- `incident_events.data` holds kind-specific details: the region set for `REGIONS_CHANGED`, the channel and HTTP status for `ALERT_DELIVERED`, `{body}` for a public `STATUS_UPDATE` shown on status pages.
- Incident groups are per user. Cross-user patterns (a whole region failing) are fleet problems and go to `system_events` instead, so no user ever sees another user's data.
- **Scheduler `system_events` (M3 D33):** the scheduler leader writes a row only when a region **changes** state, never once per batch. `PROBE_UNHEALTHY`: a batch came back with failing canaries. `PROBE_UNAVAILABLE`: the call failed (error, timeout, non-200), **not** a check skipped by the per-host or per-region limits (spec 6.7). Returning to healthy writes nothing. `data` is `{"probe_id": ..., "detail": ...}`; `probe_id` is the region's last known probe and is left out if none was ever seen. Rows are written with the 5 s `probes` flush. State is held in memory, so a new leader may write one repeat event for a region that is still bad.

### 4.6 Notifications and the outbox

```sql
CREATE TABLE notification_channels (
  id                 uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid         NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type               channel_type NOT NULL,
  name               text         NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  config_enc         bytea        NOT NULL,               -- encrypted JSON: webhook URL, email, chat id
  enc_key_id         smallint     NOT NULL,
  signing_secret_enc bytea,                               -- WEBHOOK only: HMAC-SHA256 key
  is_demo_feed       boolean      NOT NULL DEFAULT false, -- guest's copy of the public demo Discord feed
  enabled            boolean      NOT NULL DEFAULT true,
  verified_at        timestamptz,
  created_at         timestamptz  NOT NULL DEFAULT now(),
  updated_at         timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT notification_channels_id_user_key UNIQUE (id, user_id),
  CONSTRAINT notification_channels_secret CHECK (type = 'WEBHOOK' OR signing_secret_enc IS NULL)
);
CREATE INDEX notification_channels_user_idx ON notification_channels (user_id);
CREATE TRIGGER notification_channels_updated_at BEFORE UPDATE ON notification_channels
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE notification_policies (
  monitor_id             uuid           NOT NULL,
  channel_id             uuid           NOT NULL,
  user_id                uuid           NOT NULL,
  events                 notify_event[] NOT NULL DEFAULT '{DOWN,RECOVERED}',
  quiet_from             time,                            -- daily quiet window, in quiet_tz
  quiet_to               time,
  quiet_tz               text,
  renotify_minutes       integer        CHECK (renotify_minutes BETWEEN 5 AND 1440),
  escalate_after_minutes integer        NOT NULL DEFAULT 0 CHECK (escalate_after_minutes BETWEEN 0 AND 1440),
  created_at             timestamptz    NOT NULL DEFAULT now(),
  PRIMARY KEY (monitor_id, channel_id),
  FOREIGN KEY (monitor_id, user_id) REFERENCES monitors (id, user_id)              ON DELETE CASCADE,
  FOREIGN KEY (channel_id, user_id) REFERENCES notification_channels (id, user_id) ON DELETE CASCADE,
  CONSTRAINT notification_policies_quiet  CHECK ((quiet_from IS NULL) = (quiet_to IS NULL)
                                                 AND (quiet_from IS NULL) = (quiet_tz IS NULL)),
  CONSTRAINT notification_policies_events CHECK (cardinality(events) >= 1)
);
CREATE INDEX notification_policies_channel_idx ON notification_policies (channel_id);

CREATE TABLE outbox (
  id              uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text          NOT NULL UNIQUE,
  user_id         uuid          NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  channel_id      uuid,                                   -- NULL only for account mail
  incident_id     uuid,                                   -- NULL for regressions, tests ...
  event_type      notify_event  NOT NULL,
  payload         jsonb         NOT NULL,                 -- everything needed to render the message
  traceparent     text,
  status          outbox_status NOT NULL DEFAULT 'PENDING',
  attempts        smallint      NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz   NOT NULL DEFAULT now(),   -- PENDING: due time. SENDING: lease expiry.
  claimed_by      text,                                   -- notifier instance, for debugging
  last_error      text          CHECK (length(last_error) <= 1024),
  created_at      timestamptz   NOT NULL DEFAULT now(),
  delivered_at    timestamptz,
  FOREIGN KEY (channel_id, user_id)  REFERENCES notification_channels (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (incident_id, user_id) REFERENCES incidents (id, user_id)             ON DELETE CASCADE,
  CONSTRAINT outbox_delivered CHECK ((status = 'DELIVERED') = (delivered_at IS NOT NULL)),
  CONSTRAINT outbox_channel_or_account CHECK (channel_id IS NOT NULL OR coalesce(payload->>'kind', '') IN
    ('confirm_account', 'reset_password', 'reset_provider_only', 'password_changed', 'app_changes'))
);
-- The notifier's only hot query. The partial index holds just the rows still in flight, so it stays
-- tiny while DELIVERED rows accumulate.
CREATE INDEX outbox_due_idx             ON outbox (next_attempt_at) WHERE status IN ('PENDING', 'SENDING');
CREATE INDEX outbox_incident_channel_idx ON outbox (incident_id, channel_id, created_at DESC)
  WHERE incident_id IS NOT NULL;
CREATE INDEX outbox_failed_idx          ON outbox (user_id, created_at DESC) WHERE status = 'FAILED';
CREATE INDEX outbox_delivered_idx       ON outbox (delivered_at) WHERE status = 'DELIVERED';

CREATE TABLE alert_deliveries (
  id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  outbox_id       uuid,                                   -- no FK: outbox rows go after 7 days, this log stays 90
  idempotency_key text        NOT NULL,
  user_id         uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  channel_id      uuid,                                   -- NULL for account confirmation mail
  attempt         smallint    NOT NULL CHECK (attempt >= 1),
  delivered       boolean     NOT NULL,
  http_status     smallint,
  latency_ms      integer,
  error           text        CHECK (length(error) <= 1024),
  at              timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (channel_id, user_id) REFERENCES notification_channels (id, user_id) ON DELETE CASCADE  -- same owner
);
-- At most one recorded success per alert: the notifier's "already delivered?" check is a unique lookup.
CREATE UNIQUE INDEX alert_deliveries_one_success ON alert_deliveries (idempotency_key) WHERE delivered;
CREATE INDEX alert_deliveries_channel_idx ON alert_deliveries (channel_id, at DESC);
CREATE INDEX alert_deliveries_at_idx      ON alert_deliveries (at);
```

**Account confirmation mail** (migrations `20261221000200`, `20261221000300`) is an outbox row with no channel:
`event_type = 'TEST'`, payload `{kind: "confirm_account", link, toEnc, keyId}`, key `acct:<uuid>`. The address is
sealed with the channel key ring (AAD `ka:outbox.payload.toEnc`) and only the notifier opens it; it goes out through
the email sender under the same daily caps as alert-address confirmations. Since such a row has no channel to
cascade from, every outbox row now also cascades from its user. The claim query spreads rows by
`coalesce(channel_id, id)`, so account mail is never throttled as one "channel".

**Password reset mail** uses the same kind of row. `reset_password` has `linkEnc`, the link sealed with the same key ring
(AAD `ka:outbox.payload.linkEnc`); `reset_provider_only` has `providers`; `password_changed` has the address and, when something still gives access, `providers`, `apiTokens` (a number), `readTokens` (how many of them can read) and `link` (Settings).

**Idempotency keys** (the `outbox.idempotency_key` and the `X-Keepalive-Idempotency-Key` header on webhooks):

| Event | Key | Distinct per |
|---|---|---|
| Incident alerts (DOWN, RECOVERED, escalation) | `inc:<incidentId>:<event>:<occurrence>:<channelId>` | incident, event, reminder, channel |
| Regression | `reg:<regressionId>:<channelId>` | regression, channel |
| Certificate warning | `cert:<monitorId>:<notAfterUnix>:<days>:<channelId>` | certificate, step, channel |
| Certificate expiry | `cert:<monitorId>:<notAfterDate>:<daysLeft>:<channelId>` | certificate, warning step, channel |
| DEGRADED notice | `deg:<monitorId>:<scheduledAtMs>:<channelId>` | first degraded round, channel |
| Test send | `test:<uuid>` | click |

`occurrence` is `incidents.notify_count` at the moment the row is written: 0 for the first alert, then 1, 2, … for each reminder (see spec section 8.6). Retries of one alert reuse its row, so they reuse its key.

**Notes**
- **Lease without an extra column:** when the notifier claims a row, it sets `status = 'SENDING'` and `next_attempt_at = now() + 60 s`. If the notifier dies, the row becomes due again when that time passes, and the same query and index pick it up. This replaces the spec's separate `locked_until` column.
- **Poison-row protection:** `attempts` is incremented when a row is *claimed*, not when a send fails. A message that crashes the notifier every time therefore still uses up its 8 attempts and ends in `FAILED`, instead of being retried forever.
- **Quiet hours** don't drop alerts: the evaluator writes the row with `next_attempt_at` set to the end of the quiet window.
- **The demo Discord feed:** each guest gets an ordinary channel row (`is_demo_feed = true`) pointing at the shared demo webhook, so ownership rules (composite keys) stay the same for guests and members.

### 4.7 Demo and accuracy

```sql
-- One chaos-target instance per guest session. The current mode lives in Redis (ka:chaos:<id>);
-- Postgres keeps the history of modes, which is the ground truth for the accuracy meter.
CREATE TABLE chaos_sessions (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),   -- also the /t/<id> path on the target
  user_id    uuid        REFERENCES users (id) ON DELETE SET NULL, -- outlives the guest: needed for measurements
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

ALTER TABLE monitors ADD CONSTRAINT monitors_chaos_session_fk
  FOREIGN KEY (chaos_session_id) REFERENCES chaos_sessions (id) ON DELETE SET NULL;

CREATE TABLE chaos_truth (
  session_id uuid        NOT NULL REFERENCES chaos_sessions (id) ON DELETE CASCADE,
  at         timestamptz NOT NULL DEFAULT now(),
  mode       text        NOT NULL CHECK (mode ~ '^(healthy|down_all|down_region:[a-z]{3}|slow:[0-9]{1,5}|flaky:[0-9]{1,3}|sleepy|tls_expired)$'),
  PRIMARY KEY (session_id, at)
);

-- Written by the accuracy job (evaluator leader, every minute). No foreign keys: the numbers on the
-- public page cover 90 days, much longer than a guest and its incidents live.
CREATE TABLE accuracy_measurements (
  id          bigint        GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind        accuracy_kind NOT NULL,
  session_id  uuid          NOT NULL,
  monitor_id  uuid          NOT NULL,
  truth_at    timestamptz   NOT NULL,                     -- when the mode changed
  observed_at timestamptz,                                -- when Keepalive reacted; the period's end for HELD_BACK; NULL for MISSED_OUTAGE
  delay_ms    integer       GENERATED ALWAYS AS
                ((extract(epoch FROM (observed_at - truth_at)) * 1000)::integer) STORED,
  incident_id uuid,
  measured_at timestamptz   NOT NULL DEFAULT now(),
  CONSTRAINT accuracy_measurements_key UNIQUE NULLS NOT DISTINCT (kind, monitor_id, truth_at, incident_id)
);
CREATE INDEX accuracy_measurements_measured_idx ON accuracy_measurements (measured_at);
```

Writers (M4): the API inserts a `chaos_sessions` row (expiring in 24 h) and a `healthy` `chaos_truth` row when it creates a guest's demo set, under `pg_advisory_xact_lock(7201010)` so the active-session cap holds. Each break-it click inserts a `chaos_truth` row and pushes `expires_at` to at least now + 24 h in one transaction; upgrading the guest sets `expires_at = now()`. Nothing else writes these tables; housekeeping deletes sessions 30 days after they expire.

**Notes**
- The API writes `chaos_truth` in the same request that sets the mode in Redis, so the chaos target itself never needs database access.
- `UNIQUE NULLS NOT DISTINCT` (PostgreSQL 15+) makes the accuracy job idempotent even for rows without an incident (`MISSED_OUTAGE`): re-running it can't double-count.
- The evaluator leader writes `accuracy_measurements` once a minute from the last 48 hours of clicks. Demos whose monitor is deleted or paused are skipped.

### 4.8 Roles and permissions

Each service connects as its own login role, a member of one of these group roles. Migrations run as the database owner, which owns every object.

| Table | api | scheduler | evaluator | notifier |
|---|---|---|---|---|
| `users`, `user_identities`, `refresh_tokens`, `api_tokens` | read/write | – | – | – |
| `oauth_grants`, `oauth_codes`, `oauth_tokens` | read, insert, update | – | – | – |
| `monitor_changes` | read, insert, update `undone_at` | – | – | – |
| `app_writes` | read, insert | – | – | – |
| `monitors` | read/write | read | read | – |
| `heartbeats` | read/write | read, update `published_ping_at`, `next_due_at`, `schedule_error`, `unjudged_at` | read, update `processed_ping_at` | – |
| `regions` | read | read | read | – |
| `probes` | read | read/write | – | – |
| `notification_channels` | read/write | – | read | read |
| `notification_policies` | read/write | – | read | – |
| `status_pages`, `status_page_monitors` | read/write | – | – | – |
| `deploys`, `monitor_deploy_links` | read/write | – | read | – |
| `monitor_state`, `incident_groups` | read | – | read/write | – |
| `rounds` | read | – | read, insert, update | – |
| `regressions`, `accuracy_measurements` | read | – | read, insert | – |
| `check_results` | read | – | read, insert, update `is_cold_start` | – |
| roll-ups (`latency_1m`, `latency_1h`, `uptime_1h`) | read | – | read `latency_1h` | – |
| `incidents` | read, update **ack columns only**, delete (with their monitor) | – | read/write | read `id`, `status` (escalation check) |
| `incident_events` (append-only; rows go only when their incident is deleted with its monitor) | read, insert | – | read, insert | insert |
| `outbox` | read, insert (tests), update **retry columns only** | – | read, insert | read, update, delete |
| `alert_deliveries` | read | – | – | read, insert |
| `system_events` | read | insert | read, insert | – |
| `cagg_backfill` | – | – | read, insert | – |
| `chaos_sessions` | read/write | – | read | – |
| `chaos_truth` (append-only) | read, insert | – | read | – |

Besides the table grants, `ka_api` may execute one owner's-rights function, `move_guest_monitors(guest, member, keep)`
(migration `20261221000200`): it moves a guest's chosen monitors, with their incidents and regressions, into a
member's account when the guest signs in to it. That needs writes to `incidents.user_id` and `regressions`, which
the API's own grants don't allow; the function does only that one move.

```sql
CREATE ROLE ka_api       NOLOGIN;
CREATE ROLE ka_scheduler NOLOGIN;
CREATE ROLE ka_evaluator NOLOGIN;
CREATE ROLE ka_notifier  NOLOGIN;
CREATE ROLE ka_readonly  NOLOGIN;   -- Grafana and debugging

GRANT USAGE ON SCHEMA public TO ka_api, ka_scheduler, ka_evaluator, ka_notifier, ka_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO ka_readonly;

-- api
GRANT SELECT, INSERT, UPDATE, DELETE ON users, user_identities, refresh_tokens, api_tokens, monitors, heartbeats,
  notification_channels, notification_policies, status_pages, status_page_monitors, deploys,
  monitor_deploy_links, chaos_sessions TO ka_api;
-- Connected apps: rows go with their user or through housekeeping.
GRANT SELECT, INSERT, UPDATE ON oauth_grants, oauth_codes, oauth_tokens TO ka_api;
GRANT SELECT, INSERT, UPDATE (undone_at) ON monitor_changes TO ka_api;
GRANT SELECT, INSERT ON app_writes TO ka_api;
GRANT EXECUTE ON FUNCTION reserve_app_write(uuid, uuid, integer, integer) TO ka_api;
GRANT SELECT ON regions, probes, monitor_state, rounds, check_results, latency_1m, latency_1h, uptime_1h,
  incident_groups, regressions, system_events, alert_deliveries, accuracy_measurements TO ka_api;
GRANT SELECT, INSERT ON incident_events, chaos_truth, outbox TO ka_api;
GRANT SELECT, UPDATE (status, acknowledged_at, acknowledged_by) ON incidents TO ka_api;
-- Deleting a monitor deletes its incidents (2026-12-21); their events, outbox rows and deliveries cascade.
GRANT DELETE ON incidents TO ka_api;
GRANT UPDATE (status, attempts, next_attempt_at, last_error, payload) ON outbox TO ka_api; -- payload: one mail collects several changes

-- scheduler
GRANT SELECT ON monitors, heartbeats, regions TO ka_scheduler;
GRANT UPDATE (published_ping_at, next_due_at, schedule_error, unjudged_at) ON heartbeats TO ka_scheduler;
GRANT UPDATE (processed_ping_at) ON heartbeats TO ka_evaluator;
GRANT SELECT, INSERT, UPDATE ON probes TO ka_scheduler;
GRANT INSERT ON system_events TO ka_scheduler;

-- evaluator
GRANT SELECT ON monitors, heartbeats, regions, notification_channels, notification_policies, deploys,
  monitor_deploy_links, chaos_sessions, chaos_truth TO ka_evaluator;
GRANT SELECT, INSERT, UPDATE ON monitor_state, incidents, incident_groups TO ka_evaluator;
GRANT SELECT, INSERT, UPDATE ON rounds TO ka_evaluator;
GRANT SELECT, INSERT ON regressions, system_events, incident_events, outbox,
  accuracy_measurements, cagg_backfill TO ka_evaluator;
GRANT SELECT, INSERT, UPDATE (is_cold_start) ON check_results TO ka_evaluator;
GRANT SELECT ON latency_1h TO ka_evaluator;

-- notifier
GRANT SELECT ON notification_channels TO ka_notifier;
GRANT SELECT (id, status) ON incidents TO ka_notifier;   -- only to skip escalations after an acknowledgement
GRANT SELECT, UPDATE, DELETE ON outbox TO ka_notifier;
GRANT SELECT, INSERT ON alert_deliveries TO ka_notifier;
GRANT INSERT ON incident_events TO ka_notifier;
```

**Notes**
- **Append-only is enforced by permissions:** no service role can `UPDATE` or `DELETE` `incident_events`, `alert_deliveries` or `check_results` (apart from the one flag). Cascading deletes still work, because Postgres runs foreign-key actions with the table owner's rights.
- **Least privilege limits the damage of a bug or a leaked password:** the notifier can't read monitors or users; the scheduler can't write results; a compromised API can't forge check results or open incidents.
- **Row-level security is deliberately not used.** All tenant scoping goes through the API's data layer (every query filters by `user_id`), backed by the composite foreign keys. RLS would need a per-request `SET` inside a transaction, which fits Prisma badly. It's a possible later hardening step.

---

## 5. How the services use it

The queries that matter, and the index or key each one relies on.

### 5.1 Scheduler: load monitors on becoming leader

```sql
SELECT id, type, target, method, headers_enc, enc_key_id, body, expect_status, keyword, keyword_mode,
       follow_redirects, max_latency_ms, timeout_ms, interval_s, regions, quorum, config_version
FROM monitors
WHERE paused_at IS NULL AND deleted_at IS NULL AND type IN ('HTTP', 'KEYWORD');
```
A sequential scan of at most ~10,000 rows, once per leader election and once per 5-minute re-sync. `max_latency_ms` is selected because the probe decides `LATENCY_EXCEEDED` from `CheckSpec.max_latency_ms`. The `type` filter keeps the types the scheduler can check (TCP, TLS and heartbeats come later). Between re-syncs the scheduler reloads single monitors named in `ka:events:monitor` with the same query plus `AND id = $1`, by primary key.

### 5.2 Evaluator: one batch of stream entries, one transaction

```sql
BEGIN;
-- 1. results (idempotent: a re-delivered entry hits the unique key)
INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok, ...)
VALUES (...), (...), ...
ON CONFLICT (monitor_id, scheduled_at, region) DO NOTHING;

-- 2a. the first vote of a round saves it as open, with what's needed to close it after a failover
INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, dispatched_at, deadline_at)
VALUES (...) ON CONFLICT (monitor_id, scheduled_at) DO NOTHING;

-- 2b. rounds applied to monitor_state in this batch (scheduled_at order per monitor). A decided round
--     that waits for an earlier open round is not closed until the batch that applies it (D4).
--     Steps 3 and 4 run only for rounds this UPDATE actually closed, so a replay changes nothing.
UPDATE rounds SET verdict = $3, reporting = $4, failures = $5, closed_at = now(), close_reason = $6
WHERE monitor_id = $1 AND scheduled_at = $2 AND closed_at IS NULL;

-- 2c. results more than 20 hours old (a long evaluator outage): queue their range for the roll-up backfill
INSERT INTO cagg_backfill (from_at, to_at) SELECT $1, $2 WHERE $1 < now() - INTERVAL '20 hours';

-- 3. live state per affected monitor
INSERT INTO monitor_state (monitor_id, verdict, verdict_since, consecutive_down, consecutive_up, last_round_at, region_status)
VALUES (...)
ON CONFLICT (monitor_id) DO UPDATE SET verdict = EXCLUDED.verdict, ... ;
-- tls_not_after and tls_issuer change together, and only when the round saw a certificate.

-- 4. only when the failure threshold is crossed
INSERT INTO incidents (monitor_id, user_id, first_failure_at, error_class, failing_regions, summary, suspected_deploy_id)
VALUES (...)
ON CONFLICT (monitor_id) WHERE status <> 'RESOLVED' DO NOTHING      -- the partial unique index
RETURNING id;

INSERT INTO incident_events (incident_id, kind, data) VALUES ($1, 'OPENED', ...);
-- With a suspected deploy: also one DEPLOY_DETECTED event. The lookup runs before the insert, in a
-- savepoint with a 250 ms statement_timeout: if it fails, the incident opens without a deploy.

-- 5. outbox (D49), only when the INSERT above returned a row (DOWN), and for each incident the
--    resolve CTE returned (RECOVERED). summary = Diagnose(...) or RecoveredSummary(...);
--    payload is payload v1 (D50). next_attempt_at keeps its default (escalations come later).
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
FROM q;
-- DEGRADED never queues anything (M4).

-- 6. monitor notices (D79), e.g. a certificate warning: no incident, no incident_events row
INSERT INTO outbox (idempotency_key, user_id, channel_id, incident_id, event_type, payload, traceparent)
SELECT $3::text || ':' || c.id, $2::uuid, c.id, NULL, $4::notify_event, $5::jsonb, $6
FROM notification_policies p
JOIN notification_channels c ON c.id = p.channel_id AND c.enabled
                            AND (c.type <> 'EMAIL' OR c.verified_at IS NOT NULL)
WHERE p.monitor_id = $1::uuid AND $4::notify_event = ANY (p.events)
  AND EXISTS (SELECT 1 FROM monitors m WHERE m.id = $1::uuid AND m.deleted_at IS NULL AND m.paused_at IS NULL)
ON CONFLICT (idempotency_key) DO NOTHING;
COMMIT;
-- then: XACK the entries, PUBLISH ka:live:<monitorId>, and ka:events:outbox (an OutboxEvent) when rows were written
```

Every statement is safe to replay, which is what makes "acknowledge only after commit" (spec section 6.6) correct: a crash anywhere means the entries are processed again with the same outcome.

An escalation step is just a policy whose `escalate_after_minutes` is greater than 0: its row is written with a later `next_attempt_at`. When an incident is acknowledged, the API deletes nothing; the notifier checks the incident's status before sending an escalation and marks it `DELIVERED` with `payload.skipped = 'acknowledged'`.

### 5.3 Evaluator: rebuild open rounds after a failover

```sql
SELECT r.monitor_id, r.scheduled_at, r.expected_regions, r.quorum, r.deadline_at,
       r.dispatched_at, c.region, c.source, c.ok, c.received_at, c.late, c.probe_unhealthy, c.total_ms, c.error_class
FROM rounds r
LEFT JOIN check_results c ON c.monitor_id = r.monitor_id AND c.scheduled_at = r.scheduled_at
WHERE r.closed_at IS NULL;                                           -- rounds_open_idx
```
`c.source` is needed (D6): a stored `PROBE_UNAVAILABLE` row settles its region without voting, and would otherwise come back as a failing vote. `total_ms` and `error_class` rebuild the region chips and the incident's error class.
Every open round comes back with its metadata and its stored votes, **whatever its deadline** and however old it is, so an acknowledged vote whose stream entry was already trimmed is never lost. The watermark entries the scheduler appends to the stream are not stored in Postgres; the evaluator keeps its watermark in memory and recomputes it from the stream after a failover.

### 5.4 Evaluator: re-notification sweep (every minute)

```sql
SELECT i.id, p.channel_id, p.renotify_minutes
FROM incidents i
JOIN notification_policies p ON p.monitor_id = i.monitor_id AND p.renotify_minutes IS NOT NULL
                            AND 'DOWN' = ANY (p.events)                -- same filters as the first alert
JOIN notification_channels c ON c.id = p.channel_id AND c.enabled
JOIN LATERAL (SELECT o.status, o.delivered_at, o.next_attempt_at
              FROM outbox o
              WHERE o.incident_id = i.id AND o.channel_id = p.channel_id
              ORDER BY o.created_at DESC LIMIT 1) last ON true       -- outbox_incident_channel_idx
WHERE i.status = 'OPEN'
  AND last.status IN ('DELIVERED', 'FAILED')                            -- previous message finished
  AND coalesce(last.delivered_at, last.next_attempt_at)
      <= now() - make_interval(mins => p.renotify_minutes);
```
A reminder needs a previous message on that channel that has **finished**. So reminders start only after the first alert (or the escalation, which isn't due until its delay has passed) went out, and a channel that never received the first alert gets no reminders. For each hit, the evaluator increments `incidents.notify_count` and writes the reminder with the new occurrence number, in one transaction.

### 5.5 Notifier: claim due rows

```sql
WITH due AS (
  SELECT id FROM outbox
  WHERE status IN ('PENDING', 'SENDING') AND next_attempt_at <= now()
  ORDER BY next_attempt_at
  LIMIT 20
  FOR UPDATE SKIP LOCKED
)
UPDATE outbox o
SET status = 'SENDING', attempts = o.attempts + 1,
    next_attempt_at = now() + INTERVAL '60 seconds', claimed_by = $1
FROM due WHERE o.id = due.id
RETURNING o.*;
```
Uses `outbox_due_idx`. `SKIP LOCKED` lets several notifier instances run without blocking each other or taking the same row. Rows with `attempts > 8` after the claim are set to `FAILED` without sending.

Finishing a claim is one transaction: insert the attempt into `alert_deliveries` (`ON CONFLICT (idempotency_key) WHERE delivered DO NOTHING`), then update the row only if this claim still holds it:
```sql
UPDATE outbox SET status = 'DELIVERED', delivered_at = now()      -- or PENDING + backoff, or FAILED
WHERE id = $1 AND claimed_by = $2 AND attempts = $3 AND status = 'SENDING';
```
Zero rows means the lease ran out and another notifier owns the row: the stale worker changes nothing but its own `alert_deliveries` entry. `ALERT_DELIVERED` / `ALERT_FAILED` events are written only when the update applied. Skipped rows (disabled channel, unverified email, already delivered, already recovered, demo feed off) become `DELIVERED` with `last_error = 'skipped: …'` and no delivery row. So `status = 'DELIVERED'` alone does not mean that an alert was sent: `apps/api/src/alerts/status.ts` turns such a row into `SKIPPED` for API answers, except `already delivered`. A **deferred** row (the demo webhook's rate limit, D62) is released without using an attempt: `status = 'PENDING', attempts = attempts - 1, next_attempt_at = now() + <wait>`.

### 5.6 API: dashboard and status pages

```sql
-- Current state on page load and on every SSE reconnect
SELECT m.id, m.name, m.type, m.target, m.paused_at, s.verdict, s.verdict_since, s.region_status
FROM monitors m
LEFT JOIN monitor_state s ON s.monitor_id = m.id
WHERE m.user_id = $1 AND m.deleted_at IS NULL                       -- monitors_user_idx
ORDER BY m.created_at, m.id;

-- 24-hour latency chart, per region
SELECT bucket, region, approx_percentile(0.5, latency) AS p50, approx_percentile(0.95, latency) AS p95
FROM latency_1m
WHERE monitor_id = $1 AND bucket > now() - INTERVAL '24 hours'
ORDER BY bucket;

-- Last hour of raw checks (phase waterfall, anomaly dots)
SELECT scheduled_at, region, ok, dns_ms, connect_ms, tls_ms, ttfb_ms, total_ms, is_anomaly, is_cold_start
FROM check_results
WHERE monitor_id = $1 AND scheduled_at > now() - INTERVAL '1 hour'   -- check_results_key
ORDER BY scheduled_at;

-- One round ($2, whole milliseconds as in every answer, hence the range), and its results in the same way
SELECT * FROM rounds
WHERE monitor_id = $1 AND scheduled_at >= $2 AND scheduled_at < $2 + INTERVAL '1 millisecond';   -- rounds_key
-- the incident that was open once it had closed ($3 = its closed_at, as text: a JS date loses the microseconds)
SELECT *, opened_at = $3 AS opened_now, resolved_at IS NOT DISTINCT FROM $3 AS resolved_now
FROM incidents
WHERE monitor_id = $1 AND user_id = $4 AND opened_at <= $3 AND (resolved_at IS NULL OR resolved_at >= $3);

-- Status page: 90 daily uptime bars
SELECT time_bucket(INTERVAL '1 day', bucket) AS day,
       sum(up + degraded)::float8 / NULLIF(sum(up + degraded + down), 0) AS uptime
FROM uptime_1h
WHERE monitor_id = $1 AND bucket > now() - INTERVAL '90 days'
GROUP BY day ORDER BY day;
```

No column joins an incident to its rounds. The evaluator's transaction (5.2) closes a round and opens or resolves the incident with the same `now()`, so `rounds.closed_at` equals `incidents.opened_at` or `resolved_at` exactly; a Go test keeps that true. When one transaction closed several rounds of a monitor, after a backlog, the API repeats the evaluator's count over them to choose one.

### 5.7 API: heartbeat ping

```sql
-- a success or /fail ($2 = false); heartbeats_token_hash_key. A deleted monitor's token is unknown.
UPDATE heartbeats h SET
  -- a failure the evaluator hasn't confirmed is kept beside the ping that replaces it (failed_run_ms likewise)
  failed_ping_at = CASE WHEN NOT h.last_ping_ok AND h.last_ping_at > coalesce(h.processed_ping_at, '-infinity')
                        THEN h.last_ping_at ELSE h.failed_ping_at END,
  -- always later than the one before: two pings with one time would share a round
  last_ping_at  = greatest(date_trunc('milliseconds', now()), h.last_ping_at + INTERVAL '1 millisecond'), last_ping_ok = $2,
  last_run_ms   = CASE WHEN h.last_start_at > now() - INTERVAL '24 days'        -- fits an integer
                       THEN (extract(epoch FROM now() - h.last_start_at) * 1000)::int END,
  last_start_at = NULL
FROM monitors m
WHERE h.token_hash = $1 AND m.id = h.monitor_id AND m.deleted_at IS NULL
RETURNING h.monitor_id;
-- /start
UPDATE heartbeats h SET last_start_at = now() FROM monitors m
WHERE h.token_hash = $1 AND m.id = h.monitor_id AND m.deleted_at IS NULL
RETURNING h.monitor_id;
```
One indexed write, then a `ka:events:heartbeat` nudge (`/start` sends none). The ping time is stored at **millisecond** precision because stream entries carry milliseconds: the evaluator's `processed_ping_at` then equals `last_ping_at` exactly, and a Redis restart republishes only pings that weren't processed. The API never writes to the stream. The **scheduler** publishes recorded pings:

```sql
-- the scheduler, every 2 s and after a nudge; live monitors only
SELECT h.monitor_id, h.last_ping_at, h.last_ping_ok, h.last_run_ms, h.failed_ping_at, h.failed_run_ms
FROM heartbeats h JOIN monitors m ON m.id = h.monitor_id
WHERE m.paused_at IS NULL AND m.deleted_at IS NULL
  AND h.last_ping_at > coalesce(h.published_ping_at, '-infinity')   -- heartbeats_unpublished_idx
ORDER BY h.last_ping_at, h.monitor_id LIMIT 1000;
-- after handing the entries to the publisher (one statement for all of them; never moves a row back):
UPDATE heartbeats SET published_ping_at = $2
WHERE monitor_id = $1 AND $2 > coalesce(published_ping_at, '-infinity');

-- the evaluator, in the transaction that stores the ping's result:
UPDATE heartbeats SET processed_ping_at = greatest(processed_ping_at, $2)   -- greatest() ignores NULL
WHERE monitor_id = $1;

-- the scheduler, on taking the lead and on every 5-minute re-sync (D103):
UPDATE heartbeats SET published_ping_at = processed_ping_at
WHERE published_ping_at > coalesce(processed_ping_at, '-infinity') AND published_ping_at < now() - INTERVAL '2 minutes';
```
`published_ping_at` only means that the leader handed the ping to its publisher. If the leader dies first, or Redis loses the entry, the ping stays unconfirmed and the rewind publishes it again. A duplicate hits the `check_results` unique key. When `failed_ping_at > processed_ping_at`, the failure is published first and the last ping after it, so a `/fail` followed by a success before the poll is not lost.

`unjudged_at` is written by the scheduler before it publishes a run as UNKNOWN because of its own outage (PRODUCT_SPEC.md 6.5.1). It equals a deadline only until the next ping, edit or deadline, so nothing clears it.

Resuming a paused monitor or changing its schedule sets `armed_at = now()` and both `published_ping_at` and `processed_ping_at` to `last_ping_at`, so a ping that came during the pause isn't published later.

---

## 6. Retention and housekeeping

| Data | Kept for | Removed by |
|---|---|---|
| `check_results`, `rounds` | 30 days (compressed after 3) | TimescaleDB retention policy (drops whole chunks) |
| `latency_1m` | 30 days | retention policy |
| `latency_1h`, `uptime_1h` | 1 year | retention policy |
| Guests and everything they own | 24 h after last activity | housekeeping job (cascades from `users`) |
| Soft-deleted monitors | 30 days after deletion | housekeeping job |
| Expired refresh tokens | 1 day after expiry | housekeeping job |
| `oauth_codes`, `oauth_tokens` | 1 day after expiry | housekeeping job |
| `oauth_grants` | 1 day after they expired or were removed, with their codes and tokens | housekeeping job |
| `app_writes` | 1 day | housekeeping job |
| `monitor_changes` | 90 days | housekeeping job |
| `outbox` rows that were delivered | 7 days | housekeeping job |
| `alert_deliveries` | 90 days | housekeeping job |
| Resolved incidents and their timelines | 1 year | housekeeping job |
| `regressions` | 1 year | housekeeping job |
| `chaos_sessions`, `chaos_truth` | 30 days after the session expires | housekeeping job |
| `system_events`, `accuracy_measurements` | 90 days | housekeeping job |
| `deploys` | 180 days | housekeeping job |
| `api_tokens`, also revoked ones | as long as the user | cascades from `users` |

The housekeeping deletes run **inside Postgres** on TimescaleDB's built-in job scheduler, so no service needs delete rights for cleanup, and nothing can run twice in parallel:

```sql
CREATE OR REPLACE PROCEDURE ka_housekeeping(job_id integer, config jsonb)
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM users                 WHERE is_guest AND guest_expires_at < now();
  DELETE FROM monitors              WHERE deleted_at < now() - INTERVAL '30 days';
  DELETE FROM refresh_tokens        WHERE expires_at < now() - INTERVAL '1 day';
  DELETE FROM oauth_codes           WHERE expires_at < now() - INTERVAL '1 day';
  DELETE FROM oauth_tokens          WHERE expires_at < now() - INTERVAL '1 day';
  DELETE FROM oauth_grants          WHERE least(expires_at, revoked_at) < now() - INTERVAL '1 day';
  DELETE FROM app_writes            WHERE at < now() - INTERVAL '1 day';
  DELETE FROM monitor_changes       WHERE at < now() - INTERVAL '90 days';
  DELETE FROM outbox                WHERE status = 'DELIVERED' AND delivered_at < now() - INTERVAL '7 days';
  DELETE FROM alert_deliveries      WHERE at < now() - INTERVAL '90 days';
  DELETE FROM incidents             WHERE status = 'RESOLVED' AND resolved_at < now() - INTERVAL '1 year';
  DELETE FROM regressions           WHERE detected_at < now() - INTERVAL '1 year';
  DELETE FROM chaos_sessions        WHERE expires_at < now() - INTERVAL '30 days';
  DELETE FROM system_events         WHERE at < now() - INTERVAL '90 days';
  DELETE FROM accuracy_measurements WHERE measured_at < now() - INTERVAL '90 days';
  DELETE FROM deploys               WHERE deployed_at < now() - INTERVAL '180 days';
END $$;

SELECT add_job('ka_housekeeping', INTERVAL '10 minutes');
```

Because time-series rows have no foreign keys, deleting a guest or a monitor never touches millions of `check_results` rows. Those rows are invisible (every read goes through `monitors` and filters by `user_id`) and leave with their chunk.

Backups (spec section 12): nightly `pg_dump` to Cloudflare R2. TimescaleDB needs `timescaledb_pre_restore()` / `timescaledb_post_restore()` around a restore, and the restore must be tested, not assumed.

**As built (M3, D44):**

- **Schedule:** the systemd timer `keepalive-backup.timer` (installed by `bootstrap.sh`) runs the one-shot compose service `backup` at 03:17 UTC (`Persistent=true`, so a run missed while the VM was off happens at boot).
- **Dump:** `infra/backup/backup.sh` runs `pg_dump -Fc` as `postgres` and checks the file with `pg_restore --list`.
- **Upload:** rclone copies it to R2 as `pg/keepalive-<YYYYMMDDTHHMMSSZ>.dump`.
- **Retention:** the 14 newest `keepalive-*.dump` files are kept. Pruning runs only after a successful upload; a failed dump or upload exits non-zero and deletes nothing.
- **Signal:** success pushes the gauge `backup_last_success_timestamp_seconds` to the collector; the `BackupFailed` alert watches it.
- **Restore check:** `infra/backup/restore-check.sh <dump>` restores into a throwaway `timescale/timescaledb-ha:pg16` container and prints row counts for `users`, `monitors`, `rounds`, `check_results` and `monitor_state`. CI runs it on every push against the dev database (`tests/infra/backup.test.ts`); run it once by hand at go-live. Monthly automation against R2 waits for January.

**Restoring for real** follows the same steps as `restore-check.sh`, against the new database:

1. Download the dump: `rclone copyto r2:keepalive-backups/pg/<file> ./<file>` (or from the R2 dashboard).
2. `CREATE DATABASE keepalive;` then, in it, `CREATE EXTENSION IF NOT EXISTS timescaledb; SELECT timescaledb_pre_restore();`
3. `pg_restore --no-owner --no-privileges -U postgres -d keepalive <file>`
4. `SELECT timescaledb_post_restore();`
5. Compare the row counts with what you expect, then run `deploy.sh` (it re-creates the per-service logins with `db-roles`).

---

## 7. Leader-election locks

Session advisory locks (spec sections 6.5 and 6.6) use fixed keys so every replica asks for the same lock:

| Key | Holder | Call |
|---|---|---|
| `7201001` | scheduler leader | `SELECT pg_try_advisory_lock(7201001)` on a dedicated connection, every second until it is granted |
| `7201002` | evaluator leader | `SELECT pg_try_advisory_lock(7201002)`, same pattern |

The lock lives as long as that one connection. The leader runs `SELECT 1` on it every second and stops all work if that fails (step-down). The locks never touch tables, so they can't block normal queries.

Don't wait for them with the blocking `pg_advisory_lock`: a statement that waits keeps its snapshot open, and vacuum can't remove rows, in any table, that died after the wait began. A standby waits for days.

---

## 8. Sizing

Estimated bytes per row, including the unique index and Timescale's default time index:

| Table | Row (heap) | Indexes | Per row total |
|---|---|---|---|
| `check_results` | ~150 B | ~70 B | ~220 B |
| `rounds` | ~90 B | ~60 B | ~150 B |

| Scale | `check_results` rows/day | Raw (3 days, uncompressed) | Compressed (27 days at ~10×) | Total incl. rounds and roll-ups |
|---|---|---|---|---|
| Free tier, ~500 monitors × 3 regions, 1/min | 2.2 M | ~1.4 GB | ~1.3 GB | **~3 GB** |
| Load test, 10,000 monitors × 3 regions, 1/min | 43 M | ~28 GB | ~26 GB | ~60 GB (raise disk, or shorten raw retention for the test) |

These are the estimates from before the first test. They leave out `latency_1m`, which becomes the largest table. The [load test](reports/2026-12-chaos-and-load.md#disk) measured about 250 bytes for a row of either table and calculated that about 1,500 monitors fill the server's 60 GB. Compression was 17 times on made-up data; real data will compress less. `SELECT * FROM hypertable_compression_stats('check_results')` reports it directly.

Config tables stay tiny by comparison: a few thousand monitors and users, under 100 MB in total.

---

## 9. Migrations

### 9.1 Tooling

**Source of truth:** the SQL files in `migrations/` (created on 2026-12-11 from section 4 and section 6 of this document). Section 4 documents the schema; a schema change is a new migration file, and this document is updated to match.

- **Plain SQL migration files in `migrations/`**, applied by **dbmate** (a single binary, independent of language) from a one-shot `migrate` container. Compose starts the services only after it succeeds (`depends_on: condition: service_completed_successfully`).
- **Prisma stays as the API's typed client**, generated with `prisma db pull` from the migrated database, instead of owning migrations.
- **Why not Prisma Migrate:** it can't express hypertables, compression, retention policies, continuous aggregates, column-level grants or the jobs above. It also treats anything it doesn't model as drift and proposes dropping it. With two languages using one database, a neutral SQL migration history is the simpler single source of truth.
- Every migration is tested in CI: apply all migrations to an empty `timescaledb-ha` container, then run the integration tests against it.

### 9.2 From the current schema

| Current (Prisma) | v2 |
|---|---|
| `User.id`, `email`, `password` | `users.id`, `email`, `password_hash` |
| `User.refreshToken` | `refresh_tokens` (hashed, per device). Existing tokens are not migrated; users sign in again once. |
| `Monitor.url`, `method`, `interval`, `timeout`, `failureThreshold` | `monitors.target` (`type = 'HTTP'`), `method`, `interval_s`, `timeout_ms`, `failure_threshold` |
| `Monitor.headers` (JSON, plain text) | `monitors.headers_enc`, encrypted by a one-off script (SQL can't do the app-level encryption) |
| `Monitor.isActive = false` | `monitors.paused_at = now()` |
| `Monitor.status`, `currentFails`, `lastCheck` | `monitor_state.verdict`, `consecutive_down`, `last_round_at` |
| `Monitor.ssl*` | `monitor_state.tls_not_after`, `tls_issuer`; TLS expiry becomes its own monitor type |
| `Check` | `check_results` with `region = 'legacy'`, `source = 'PROBE'`, `scheduled_at = started_at = received_at = timestamp`, `ok = isUp`, `status_code = statusCode`, `total_ms = latency`, `is_anomaly = isAnomaly`. Failed checks get `error_class = 'LEGACY_FAILURE'` (the old schema has no error classes) and `error_detail = left(errorMessage, 512)`, which may be empty. Plus one closed `rounds` row per check: `expected_regions = '{legacy}'`, `quorum = 1`, verdict UP or DOWN |
| `Incident` (`startedAt`, `endedAt`, `cause`) | `incidents` (`first_failure_at = opened_at = startedAt`; `RESOLVED` when `endedAt` is set; `summary = cause`) |
| `NotificationChannel` (`type`, `value`, `isEnabled`) | `notification_channels` (`config_enc` = encrypted `value`), plus one `notification_policies` row per (monitor, channel) of the same user, which keeps today's behaviour of alerting every channel |

### 9.3 By roadmap phase

| Phase | Schema work |
|---|---|
| 0–1 | Still on Prisma Migrate: hashed `refresh_tokens`, guest columns on `users`. |
| 2 | Switch to SQL migrations: baseline of the current schema, then `monitors` v2, `monitor_state`, `rounds`, `check_results` + compression/retention + roll-ups, data migration from `Check`, roles and grants. |
| 3 | `regions`, `probes`, `notification_channels` v2, `notification_policies`, `outbox`, `alert_deliveries`, `chaos_sessions`, `chaos_truth` (minimal chaos target). |
| 4 | `incidents` v2, `incident_events`, `accuracy_measurements`. |
| 5 | `regressions`, `deploys`, `monitor_deploy_links`, `api_tokens`, `incident_groups`, `system_events`. |
| 6 | `heartbeats`, `status_pages`, `status_page_monitors`, `user_identities` (Google and GitHub sign-in), `users.email_verified_at`, escalation and quiet-hours columns. |

The full schema above is the target; each phase adds its tables in a forward-only migration.

---

## 10. Differences from PRODUCT_SPEC.md section 9

Refinements made while writing the full schema. If they are accepted, section 9 of the spec should be updated to match.

| # | Spec says | This schema | Why |
|---|---|---|---|
| 1 | `check_results` has a `round_id` text column; unique key `(monitor_id, round_id, region, scheduled_at)` | No `round_id`; key `(monitor_id, scheduled_at, region)` | A round *is* `(monitor_id, scheduled_at)`. Saves ~50 B per row (~200 MB/day at 1,000 monitors before compression). |
| 2 | Continuous aggregates `check_results_1m/1h` with ok counts | `latency_1m/1h` from `check_results`, `uptime_1h` from `rounds` | With quorum, uptime is a per-round verdict; counting individual checks would report one failing region as downtime. |
| 3 | `monitor_state` snapshotted every minute | Verdict, counters and region chips written every round; only EWMA/CUSUM snapshotted every minute | Losing a minute of counters on failover could delay or duplicate an incident; losing a minute of model updates is harmless. |
| 4 | Outbox has `locked_until`; `attempts` incremented on failure | Lease stored in `next_attempt_at`; `attempts` incremented on claim | One predicate and one index; a row that crashes the notifier can't loop forever. |
| 5 | Heartbeats only in `heartbeats` | Pings and misses also stored as `check_results` (`region = 'hb'`) and rounds | Uptime bars, incidents and charts work for heartbeats with no special case. |
| 6 | Not specified | New tables: `regions`, `api_tokens`, `chaos_sessions`, `regressions`, `system_events`, `accuracy_measurements` | Features in the spec needed a home: region metadata, deploy tokens, per-session demo targets, regression bands, fleet events, the accuracy meter. |
| 7 | `incident_groups.user_id` optional (cross-user groups) | Always per user; cross-user signals go to `system_events` | No user can see another user's monitors through a shared group. |
| 8 | "Prisma stays for the configuration tables" | SQL migrations (dbmate), Prisma as a client only | Section 9.1. |
| 9 | Cleanup jobs unspecified | One `ka_housekeeping` procedure on TimescaleDB's job scheduler | Runs once, inside the database, with no extra service rights. |
| 10 | `users.github_id` column | `user_identities` table (Google and GitHub) | Several sign-in methods per account; the spec now has the same change |

---

## 11. Open questions

| # | Question | Default if nobody decides |
|---|---|---|
| Q1 | Keep resolved incidents for 1 year, or forever (they are small)? | 1 year |
| Q2 | Soft-delete monitors for 30 days (allows "undo" and keeps history visible), or delete immediately? | 30-day soft delete |
| Q3 | Does `DEGRADED` count as up in uptime % and on status pages? | Yes: quorum says the service works for most users |
| Q4 | Store `PROBE_UNAVAILABLE` results, or only count them? | Store (fleet visibility), excluded from votes and latency |
| Q5 | Use row-level security as a second line of defence for tenant isolation? | Not now; composite keys plus API scoping |
| Q6 | Is dbmate acceptable, or prefer Atlas (schema diffing) or goose (Go-native)? | dbmate |
