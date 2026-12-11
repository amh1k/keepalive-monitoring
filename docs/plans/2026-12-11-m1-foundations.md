# M1 Foundations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** turn the repo into the v2 monorepo with a reproducible dev stack, the full v2 schema as SQL migrations, protobuf contracts for Go and TypeScript, Postgres leader election, and CI, so M2 can build services on top.

**Architecture:** TypeScript apps live in npm workspaces under `apps/`; all Go code is one module at the repo root (`pkg/` for shared code, `services/` from M2). The database schema is owned by plain SQL migrations applied by dbmate; Prisma becomes a generated client in M2. Contracts between services are protobuf, generated with buf for both languages.

**Tech Stack:** Node 24 + npm workspaces, Go 1.26, TimescaleDB (`timescale/timescaledb-ha:pg16`), Redis 7.4, dbmate 2, buf (v2 config), protoc-gen-go, `@bufbuild/protobuf` + `@bufbuild/protoc-gen-es` v2, pgx v5, GitHub Actions.

**Spec:** `docs/PRODUCT_SPEC.md` (6.5 leader election, 7.3 Redis settings, 16.2 protobuf, 16.3 layout), `docs/DATABASE.md` (sections 4, 6, 7, 9). Roadmap: `docs/plans/2026-12-11-keepalive-v2-roadmap.md`.

## Global Constraints

- Branch `feat/m1-foundations`, created from `v2` after PR #10 is merged into it (from `docs/keepalive-v2-spec` if it isn't yet). The PR targets **`v2`**; `main` keeps the old app and is never touched in M1.
- Commit messages carry **no** `Co-Authored-By` or "Generated with" lines.
- Go: one module `github.com/amh1k/keepalive-monitoring` at the repo root, `go 1.26`; Go tools pinned in `go.mod` with `go get -tool`.
- npm workspaces `apps/*`; package names `@keepalive/api` and `@keepalive/web`.
- Postgres image `timescale/timescaledb-ha:pg16`, database `keepalive`, dev port **5433**.
- Redis: `appendonly yes`, `appendfsync everysec`, `maxmemory 768mb`, `maxmemory-policy noeviction`; dev port 6379. Every key, stream and channel starts with `ka:`.
- Migrations: plain SQL in `migrations/`, applied by dbmate. Nothing in this milestone runs Prisma Migrate.
- Advisory-lock keys: **7201001** scheduler, **7201002** evaluator. Step-down check every **1 s**.
- Protobuf package `keepalive.v1` as spec 16.2: buf STANDARD lint with no exceptions, `*_UNSPECIFIED = 0` enums, `optional` where 0 is a real value.
- DB integration tests read `KA_TEST_DATABASE_URL`; they skip when it is unset, unless `KA_REQUIRE_DB=1`, in which case they fail.
- Local test URL: `postgres://postgres:postgres@localhost:5433/keepalive?sslmode=disable`.

## Review Focus

1. **First boot of an empty database volume:** the TimescaleDB image runs a temporary socket-only server during init, then restarts. Migrations must wait for the real server, never hit the temporary one (seen during schema validation: "the database system is shutting down"). Test: Task 2 Step 5 (`infra:reset` then `infra:up` from nothing).
2. **The old dev stack still around:** the old `postgres:15` container and its `postgres_data` volume use port 5433. The new stack uses compose project `keepalive-dev` and volume `ka_pgdata_v2`, so it never opens the old schema, and `infra:up` fails loudly on a port clash. Test: Task 2 Step 4.
3. **CRLF line endings from Windows editors** break shell scripts and SQL inside Linux containers. Test: Task 1 Step 6 (`git ls-files --eol` shows no `crlf`).
4. **A leader whose lock connection dies silently** (Postgres restart, killed backend) must stop working within the check interval, and the standby must take over. Test: Task 5 `TestFailoverWhenLeaderConnectionIsKilled`.
5. **DB tests silently skipped in CI** because an env var is missing, giving a false green. Test: CI sets `KA_REQUIRE_DB=1` (Task 6), and Task 3 Step 2 checks that the helper fails without a URL.

---

### Task 1: Monorepo layout for the TypeScript apps

**Files:**
- Move: `src/` → `apps/api/src/`, `tests/` → `apps/api/tests/`, `prisma/` → `apps/api/prisma/`, `prisma.config.ts`, `script.ts`, `tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts`, `package.json` → `apps/api/`
- Move: `monitoring-frontend/` → `apps/web/`
- Create: root `package.json`, `.gitattributes`
- Delete: root `package-lock.json`, `apps/web/package-lock.json` (replaced by one root lockfile)
- Modify: `apps/api/package.json` (`"name": "@keepalive/api"`), `apps/web/package.json` (`"name": "@keepalive/web"`), `.gitignore`, `README.md` (paths)

**Interfaces:**
- Produces: `npm run <script> -w @keepalive/api` and `-w @keepalive/web`; root scripts are added by later tasks.

- [ ] **Step 1: Record the baseline before moving anything**

Run: `export DATABASE_URL=postgres://x@localhost/x; npm ci && npx prisma generate && npx vitest run tests/unit` then `cd monitoring-frontend && npm ci && npm run build && npm run lint; cd ..`
Expected: note the unit test pass/fail counts and whether web `build` and `lint` pass. These numbers are the bar for Step 5; failures that already exist are not fixed in M1 (the code is replaced in M2), only recorded.

- [ ] **Step 2: Move the files with `git mv`** so history follows them. Remove both lockfiles and every `node_modules`.

- [ ] **Step 3: Create the root `package.json`**

```json
{
  "name": "keepalive",
  "private": true,
  "workspaces": ["apps/*"],
  "engines": { "node": ">=24" }
}
```

- [ ] **Step 4: Fix paths that assumed the repo root.** `apps/api/vitest.config.ts` `setupFiles` stays `./tests/singleton.ts` (relative to the package); `prisma.config.ts` paths stay relative; check `README.md` for `src/` and `monitoring-frontend/` paths.

- [ ] **Step 5: Install once at the root and verify**

Run: `export DATABASE_URL=postgres://x@localhost/x; npm install && npx -w @keepalive/api prisma generate && npm exec -w @keepalive/api -- vitest run tests/unit && npm run build -w @keepalive/web`
Expected: the same counts as Step 1, and the web build passes if it passed in Step 1. One `package-lock.json` exists, at the root.

- [ ] **Step 6: Line endings.** Create `.gitattributes` with `* text=auto eol=lf` and `*.png binary`, then run `git add --renormalize .`.
Run: `git ls-files --eol | grep -c 'i/crlf'`
Expected: `0`.

- [ ] **Step 7: Commit**

```bash
git add -A && git commit -m "chore: move the api and web apps into npm workspaces"
```

---

### Task 2: Dev infrastructure (TimescaleDB, Redis, dbmate)

**Files:**
- Create: `infra/compose/docker-compose.dev.yml`, `infra/db/roles.sql`, `migrations/.gitkeep`
- Delete: root `docker-compose.yaml` (old `postgres:15` stack)
- Modify: root `package.json` (scripts)

**Interfaces:**
- Produces: `npm run infra:up | infra:down | infra:reset`; Postgres on `localhost:5433` (owner `postgres`/`postgres`, db `keepalive`); Redis on `localhost:6379`; login roles `ka_api_svc`, `ka_scheduler_svc`, `ka_evaluator_svc`, `ka_notifier_svc` that are members of `ka_api`, `ka_scheduler`, `ka_evaluator`, `ka_notifier` (group roles come from Task 3's migrations).

- [ ] **Step 1: Write `infra/compose/docker-compose.dev.yml`**

```yaml
name: keepalive-dev
services:
  db:
    image: timescale/timescaledb-ha:pg16
    environment: { POSTGRES_PASSWORD: postgres, POSTGRES_DB: keepalive }
    ports: ["5433:5432"]
    volumes: [ka_pgdata_v2:/home/postgres/pgdata]
    healthcheck:
      # TCP on 127.0.0.1: the init-time temporary server listens on the socket only (Review Focus 1)
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", "keepalive"]
      interval: 2s
      timeout: 3s
      retries: 60
      start_period: 20s
  redis:
    image: redis:7.4-alpine
    command: ["redis-server", "--appendonly", "yes", "--appendfsync", "everysec",
              "--maxmemory", "768mb", "--maxmemory-policy", "noeviction"]
    ports: ["6379:6379"]
    volumes: [ka_redis_v2:/data]
    healthcheck: { test: ["CMD", "redis-cli", "ping"], interval: 2s, retries: 30 }
  migrate:
    image: ghcr.io/amacneil/dbmate:2
    profiles: [tools]
    environment:
      DATABASE_URL: postgres://postgres:postgres@db:5432/keepalive?sslmode=disable
      DBMATE_MIGRATIONS_DIR: /migrations
      DBMATE_NO_DUMP_SCHEMA: "true"
    command: ["--wait", "up"]
    volumes: ["../../migrations:/migrations:ro"]
    depends_on: { db: { condition: service_healthy } }
  db-roles:
    image: timescale/timescaledb-ha:pg16
    profiles: [tools]
    entrypoint: ["psql", "-v", "ON_ERROR_STOP=1",
                 "-v", "api_pw=${KA_API_DB_PASSWORD:-dev_api}",
                 "-v", "scheduler_pw=${KA_SCHEDULER_DB_PASSWORD:-dev_scheduler}",
                 "-v", "evaluator_pw=${KA_EVALUATOR_DB_PASSWORD:-dev_evaluator}",
                 "-v", "notifier_pw=${KA_NOTIFIER_DB_PASSWORD:-dev_notifier}",
                 "-f", "/infra/roles.sql"]
    environment: { PGHOST: db, PGUSER: postgres, PGPASSWORD: postgres, PGDATABASE: keepalive }
    volumes: ["../db/roles.sql:/infra/roles.sql:ro"]
    depends_on: { db: { condition: service_healthy } }
volumes:
  ka_pgdata_v2: {}
  ka_redis_v2: {}
```

- [ ] **Step 2: Write `infra/db/roles.sql`.** It is idempotent and runs after every migration run. The `\gexec` form is needed because psql variables don't expand inside `DO` blocks.

```sql
SELECT format('CREATE ROLE %I LOGIN IN ROLE %I', r.login, r.grp)
FROM (VALUES ('ka_api_svc', 'ka_api'), ('ka_scheduler_svc', 'ka_scheduler'),
             ('ka_evaluator_svc', 'ka_evaluator'), ('ka_notifier_svc', 'ka_notifier')) AS r(login, grp)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.login) \gexec
ALTER ROLE ka_api_svc       PASSWORD :'api_pw';
ALTER ROLE ka_scheduler_svc PASSWORD :'scheduler_pw';
ALTER ROLE ka_evaluator_svc PASSWORD :'evaluator_pw';
ALTER ROLE ka_notifier_svc  PASSWORD :'notifier_pw';
```

- [ ] **Step 3: Root scripts** (`C=docker compose -f infra/compose/docker-compose.dev.yml` written out in full in each):
  - `infra:up`: `$C up -d --wait db redis && $C run --rm migrate && $C run --rm db-roles`
  - `infra:down`: `$C down`
  - `infra:reset`: `$C down -v`
  - `test:go`: `KA_TEST_DATABASE_URL=${KA_TEST_DATABASE_URL:-postgres://postgres:postgres@localhost:5433/keepalive?sslmode=disable} go test ./...`

  `db-roles` fails until Task 3 adds the group roles. Until then, Step 5 runs only `db`, `redis` and `migrate`.

- [ ] **Step 4: Old stack check (Review Focus 2).** Delete the root `docker-compose.yaml`. Stop any old container holding port 5433 (`docker ps --filter publish=5433`).
Run: `docker compose -f infra/compose/docker-compose.dev.yml config | grep -c ka_pgdata_v2`
Expected: `2` or more (the volume definition and the mount).

- [ ] **Step 5: From-nothing start (Review Focus 1)**

Run: `npm run infra:reset; docker compose -f infra/compose/docker-compose.dev.yml up -d --wait db redis && docker compose -f infra/compose/docker-compose.dev.yml run --rm migrate && docker exec keepalive-dev-redis-1 redis-cli CONFIG GET maxmemory-policy`
Expected: dbmate exits 0 with nothing to apply (the directory is still empty); Redis prints `noeviction`.

- [ ] **Step 6: Commit**

```bash
git add -A && git commit -m "chore: add the v2 dev stack with TimescaleDB, Redis and dbmate"
```

---

### Task 3: The v2 schema as SQL migrations, with schema tests

**Files:**
- Create: `migrations/20261211000100_extensions_types.sql` (DATABASE.md 4.1), `…0200_accounts.sql` (4.2), `…0300_monitor_config.sql` (4.3), `…0400_timeseries.sql` (4.4), `…0500_incidents.sql` (4.5), `…0600_notifications.sql` (4.6), `…0700_demo.sql` (4.7), `…0800_roles.sql` (4.8), `…0900_housekeeping.sql` (6)
- Create: `go.mod` (with `ignore node_modules`), `pkg/dbtest/dbtest.go`, `pkg/dbtest/dbtest_test.go`, `pkg/dbschema/{helpers,tenancy,integrity,permissions,queries,timeseries,housekeeping}_test.go`
- Modify: `docs/DATABASE.md` 9.1 (one line: `migrations/` is now the source of truth; section 4 documents it)

**Interfaces:**
- Produces: `dbtest.Pool(t *testing.T) *pgxpool.Pool` (owner connection from `KA_TEST_DATABASE_URL`; skips if unset, `t.Fatal` if unset and `KA_REQUIRE_DB=1`; closes on cleanup). `dbtest.InTx(t *testing.T, pool *pgxpool.Pool, fn func(tx pgx.Tx) error) error` runs `fn` in a transaction that is always rolled back and returns `fn`'s error. `dbtest.PgCode(err error) string` returns the SQLSTATE, or `""`; `dbtest.PgConstraint(err error) string` returns the violated constraint's name, or `""`.

- [ ] **Step 1: Create the Go module.** Run `go mod init github.com/amh1k/keepalive-monitoring`, set `go 1.26`, `go get github.com/jackc/pgx/v5`.

- [ ] **Step 2: Write `pkg/dbtest` and its test**

```go
func TestURLFailsWhenRequiredButMissing(t *testing.T) // runs dbtest.URL in a subprocess with KA_REQUIRE_DB=1 and no URL; asserts a non-zero exit and "KA_TEST_DATABASE_URL" in the output
func TestURLSkipsWhenNotRequired(t *testing.T)        // same without KA_REQUIRE_DB: the subprocess skips and exits 0
func TestPgCode(t *testing.T)                         // PgCode(&pgconn.PgError{Code: "23505"}) == "23505"; PgCode(errors.New("x")) == ""
func TestPgConstraint(t *testing.T)                   // reads ConstraintName through a wrapped error; "" for other errors
```

Run: `go test ./pkg/dbtest/`, then implement until it passes.

- [ ] **Step 3: Write the failing schema tests in `pkg/dbschema/`.** Fixtures come from `helpers_test.go`: `inWorld` builds two complete accounts A and B (user, monitor, deploy, incident group, channel, open incident, status page) in a rolled-back transaction. Violations are asserted by SQLSTATE **and constraint name** (`expectViolation`), so a row refused by a different rule can't pass. Each file guards one kind of rule:

| File | Tests | What they prove |
|---|---|---|
| `tenancy_test.go` | `TestLinksBetweenUsersDataIncludeUserID`, `TestLinksToAnotherUsersDataAreRefused`, `TestDeletingALinkedRowKeepsTheIncident`, `TestDeletingAUserRemovesOnlyTheirData` | a catalog scan: every FK between user-owned tables includes `user_id` (one listed exception, `monitors_chaos_session_fk`), and `SET NULL` FKs name only the link column; each of the 12 cross-user links is allowed for own data and refused (`23503`, named FK) for another user's; deleting a user removes all their rows and none of B's |
| `integrity_test.go` | `TestInvalidRowsAreRefused`, `TestValidRowsAreAccepted`, `TestOneUnresolvedIncidentPerMonitor`, `TestReplayedWritesCountOnce` | every CHECK and unique rule, each by name; the valid counterpart is accepted; OPEN and ACKNOWLEDGED block a second incident, RESOLVED doesn't, and the evaluator's `ON CONFLICT … WHERE status <> 'RESOLVED'` returns no row; replays of results, rounds, outbox rows, regressions and successful deliveries count once |
| `permissions_test.go` | `TestServiceRolesHaveExactlyTheDocumentedPermissions`, `TestHistoryTablesAreAppendOnly`, `TestReadonlyRoleReadsEverythingAndWritesNothing`, `TestServiceLoginsAreOnlyMembersOfTheirGroup`, `TestForbiddenStatementsAreRefusedForServiceLogins` | the grants (table and column level) equal the DATABASE.md 4.8 matrix exactly; no service can update, delete or truncate history tables (except the evaluator's `is_cold_start`); `ka_readonly` reads every table; each `*_svc` login is a plain member of exactly its group; forbidden statements fail with `42501` under the real logins |
| `queries_test.go` | `TestEvaluatorBatchIsSafeToReplay`, `TestEvaluatorQueuesBackfillOnlyForOldResults`, `TestEvaluatorRebuildsOpenRounds`, `TestReminderSweep`, `TestNotifiersNeverClaimTheSameAlert`, `TestCronJobPingIsNeverLost`, `TestIncidentLifecycleAcrossServices`, `TestStatementsRunUnderTheirServiceLogins` | the DATABASE.md section 5 statements, run under each service's own login: the 5.2 batch twice gives 3 results, 1 closed round, 1 incident and alerts only for enabled channels whose rule includes DOWN; two concurrent notifier claims never share a row; a ping survives a Redis restart |
| `timeseries_test.go` | `TestTimeSeriesSettingsMatchTheDocs`, `TestLateResultsReachTheChartsThroughTheBackfill` | every chunk interval, compression, retention and refresh setting and job equals sections 4.4 and 6, with nothing extra; a 2-day-late result reaches `latency_1m`, `latency_1h` and `uptime_1h` only after `CALL ka_cagg_backfill(0, NULL)` (commits, cleans up) |
| `housekeeping_test.go` | `TestHousekeepingDeletesOnlyExpiredData` | for each section 6 rule, a row just past the limit is deleted (with its children) and one just inside is kept; members, live monitors, open incidents, pending and failed alerts are never deleted |

Run: `npm run test:go`
Expected: FAIL (relations don't exist yet).

- [ ] **Step 4: Write the migrations.** Each file is `-- migrate:up` followed by the SQL blocks of its DATABASE.md section **copied verbatim, in order**, then an empty `-- migrate:down` (forward-only). If dbmate reports "cannot run inside a transaction block" for a file, change its first line to `-- migrate:up transaction:false`.

- [ ] **Step 5: Apply and test**

Run: `npm run infra:reset; npm run infra:up && npm run test:go`
Expected: dbmate applies 9 migrations; `db-roles` exits 0; all `pkg/...` tests PASS.

- [ ] **Step 6: Re-running is harmless.** Run `npm run infra:up` again.
Expected: dbmate applies nothing, `db-roles` exits 0.

- [ ] **Step 7: Commit**

```bash
git add -A && git commit -m "feat(db): add the v2 schema as SQL migrations with schema tests"
```

---

### Task 4: Protobuf contracts with Go and TypeScript code generation

**Files:**
- Create: `proto/keepalive/v1/checks.proto` (`CheckRequest`, `CheckSpec`, `StatusRange`, `CheckResult`, `Timings`, `CheckBatch`, `ProbeHealth`, `CheckBatchResult`), `proto/keepalive/v1/stream.proto` (`ResultEntry`), `proto/keepalive/v1/events.proto` (`Verdict`, `LiveUpdate`, `RegionStatus`, `LiveResult`, `MonitorEvent`, `HeartbeatEvent`, `OutboxEvent`); all have `option go_package = "github.com/amh1k/keepalive-monitoring/pkg/kapb;kapb";`
- Create: `buf.yaml`, `buf.gen.yaml`, `pkg/kapb/json.go` (hand-written `UnmarshalJSON`/`MarshalJSON`), `pkg/kapb/golden_test.go`, `proto/testdata/result_entry.binpb` (written by Go), `proto/testdata/{monitor_event,live_update}.json` (hand-written), `apps/api/tests/unit/proto/contracts.test.ts`
- Modify: `docs/PRODUCT_SPEC.md` 16.2 (summary of the files instead of the sketch), 4.3 (error classes `TLS_EXPIRING_SOON`, `TOO_MANY_REDIRECTS`, `LATENCY_EXCEEDED`, `PROBE_UNAVAILABLE`, `HEARTBEAT_MISSED`, `HEARTBEAT_FAILED`), 6.7, 6.10, 6.11, 7.3; `docs/DATABASE.md` 5.7 (ping time at millisecond precision)
- Generated (committed): `pkg/kapb/*.pb.go`, `apps/api/src/gen/keepalive/v1/*_pb.ts`
- Modify: `go.mod` (tool `protoc-gen-go`), `apps/api/package.json` (deps), root `package.json` (devDependency `@bufbuild/buf`; `"proto": "buf lint && buf generate"`)

**Interfaces:**
- Produces: Go package `kapb` (`kapb.ResultEntry`, `kapb.ResultEntry_SOURCE_WATERMARK`, `kapb.CheckBatch`, `kapb.LiveUpdate`, `kapb.UnmarshalJSON(b []byte, m proto.Message) error`, …). TS modules `apps/api/src/gen/keepalive/v1/{checks,stream,events}_pb.js` exporting `ResultEntrySchema`, `ResultEntry_Source`, `LiveUpdateSchema`, `MonitorEventSchema`, … (enum prefixes stripped: `ResultEntry_Source.PROBE`), used with `fromBinary`/`toBinary` and, for pub/sub, `fromJsonString(schema, text, { ignoreUnknownFields: true })`/`toJsonString` from `@bufbuild/protobuf`.

- [ ] **Step 1: Tools.** `go get -tool google.golang.org/protobuf/cmd/protoc-gen-go` (stable `google.golang.org/protobuf`); `npm i -D @bufbuild/buf` at the root; `npm i -w @keepalive/api @bufbuild/protobuf` and `npm i -D -w @keepalive/api @bufbuild/protoc-gen-es` (v2 of both). buf comes from npm, not `go get -tool`: Go tools share the module's dependency graph, and buf would pull a pre-release `google.golang.org/protobuf` and ~90 modules into the services' `go.mod`.

- [ ] **Step 2: Write the `.proto` files** from spec 16.2, keeping its field numbers, plus what a review against the database and spec found missing: `CheckSpec.follow_redirects`/`max_latency_ms`/`tls_warn_days` (the probe decides `ok` from every rule), `CheckResult.scheduled_at_ms`/`tls_not_after_ms`/`tls_issuer`, `optional` timings, `*_UNSPECIFIED = 0` enums with prefixed values, and `events.proto` for the pub/sub payloads (spec 6.11). Comments say which fields each `ResultEntry.Source` sets.

- [ ] **Step 3: buf config.** `buf.yaml`: `version: v2`, module path `proto`, lint `use: [STANDARD]` (no exceptions), breaking `use: [WIRE_JSON]` for CI. `buf.gen.yaml`, `version: v2`:

```yaml
plugins:
  - local: ["go", "tool", "protoc-gen-go"]
    out: .
    opt: module=github.com/amh1k/keepalive-monitoring
  - local: node_modules/.bin/protoc-gen-es
    out: apps/api/src/gen
    opt: [target=ts, import_extension=js]
```

Run: `npm run proto`
Expected: lint passes; the generated files appear at the paths above.

- [ ] **Step 4: Write the Go tests** in `pkg/kapb/golden_test.go`:
  - `TestResultEntryGolden`: a fixture entry (result `{round_id "m-1:1765454400000", monitor_id "m-1", region "fra", probe_id "aws:eu-central-1", started_at_ms 1765454400100, scheduled_at_ms 1765454400000, ok true, status_code 200, timings {0, 12, 30, 80, 95}, resolved_ip "203.0.113.10", probe_version "0.1.0", tls_not_after_ms 1773230400000, tls_issuer "R11"}`, `expected_regions ["fra","iad","sin"]`, `quorum 2`, `deadline_ms 1765454440000`, `SOURCE_PROBE`, `PROBE_HEALTH_HEALTHY`, `dispatched_at_ms 1765454400000`, `received_at_ms 1765454400300`). With `-update` it writes `proto/testdata/result_entry.binpb`; otherwise it reads the file and asserts `proto.Equal` (compare messages, not bytes: Go's encoding order isn't guaranteed).
  - `TestResultEntryToleratesUnknownFields`, `TestUnreachedPhasesStayUnset` (a measured 0 stays 0, an unreached phase stays nil), `TestMonitorEventJSON` and `TestLiveUpdateJSON` (decode the hand-written fixtures), `TestUnmarshalJSONIgnoresUnknownFields`.

Run: `go test ./pkg/kapb/ -run Golden -update && go test ./pkg/kapb/`
Expected: PASS.

- [ ] **Step 5: Write the TS contract tests** in `apps/api/tests/unit/proto/contracts.test.ts`: decode `result_entry.binpb` with `fromBinary(ResultEntrySchema, bytes)` and assert every fixture value (`deadlineMs === 1765454440000n`, `source === ResultEntry_Source.PROBE`, `timings.dnsMs === 0`, …); decode both JSON fixtures with `fromJsonString(…, { ignoreUnknownFields: true })` and assert their values, including `regions.sin.ms` and an unreached `connectMs` being `undefined`; an unknown JSON field is ignored.

Run: `npm exec -w @keepalive/api -- vitest run tests/unit/proto`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add -A && git commit -m "feat(proto): add the v1 contracts with Go and TypeScript code generation"
```

---

### Task 5: Leader election with Postgres advisory locks (`pkg/leader`)

**Files:**
- Create: `pkg/leader/leader.go`, `pkg/leader/leader_test.go`

**Interfaces:**
- Consumes: `dbtest.Pool`, `KA_TEST_DATABASE_URL` (Task 3).
- Produces (used by the scheduler and evaluator in M2):

```go
const (
    SchedulerLockKey int64 = 7201001
    EvaluatorLockKey int64 = 7201002
)
type Options struct {
    CheckInterval time.Duration // default 1 s: health check of the lock connection (step-down)
    RetryDelay    time.Duration // default 1 s: wait before campaigning again
    Logger        *slog.Logger  // default slog.Default()
}
func New(connString string, key int64, opts Options) *Elector
// Run campaigns until ctx is done and returns ctx.Err(). Each time this replica wins, it calls lead
// with a context that is cancelled when the lock connection fails its check or ctx is done; Run
// waits for lead to return before campaigning again, so one replica never runs lead twice at once.
func (e *Elector) Run(ctx context.Context, lead func(ctx context.Context)) error
func (e *Elector) IsLeader() bool
```

- [ ] **Step 1: Write the failing tests.** Each test uses its own random key in `[9_000_000, 9_999_999]`, so parallel runs don't collide, and `CheckInterval: 200 * time.Millisecond`.
  - `TestSingleLeader`: two electors on one key; after 1.5 s exactly one `lead` has started, and the maximum number running at the same time is 1.
  - `TestFailoverWhenLeaderConnectionIsKilled`: find the holder with `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND objid = $1 AND granted`, then `pg_terminate_backend(pid)` from the owner pool. The first leader's context is cancelled within 2 s, and the second elector leads within 2 s.
  - `TestLockReleasedOnCancel`: cancel `Run`'s context; within 1 s no granted advisory lock row exists for the key, and `Run` returns `context.Canceled`.
  - `TestCancelWhileWaitingLeavesNoWaiter`: a standby stopped while waiting leaves no `granted = false` row (pgx sends Postgres a cancel request).
  - `TestCrashedWaiterLeavesTheQueue`: a waiting standby in a child process is killed with SIGKILL; its wait disappears within 3 s. Postgres doesn't notice a dead client during a lock wait, so the lock connection sets `client_connection_check_interval = 1000`; without it this test fails.
  - `TestRetriesWhilePostgresIsUnreachable`: `Run` keeps retrying, never leads, and still returns `context.Canceled`.
  - `TestFrozenLeaderLosesTheLock`: a leader in a child process is frozen with SIGSTOP (its connection stays open but silent); the standby leads within 3 s. Needs `idle_session_timeout` = 5 × `CheckInterval` on the lock connection; without it Postgres keeps the lock until TCP keepalive gives up (~2 h).
  - `TestInheritedTimeoutsDontEndTheWait`: a standby whose connection string sets `statement_timeout` and `lock_timeout` to 300 ms keeps its place in the queue for 1.5 s; the lock connection runs `SET statement_timeout = 0; SET lock_timeout = 0`.
  - Health checks time out after 2 × `CheckInterval`, not 1 ×: pgx closes the connection on a timeout, which releases the lock, so a 1.5 s database stall would otherwise hand leadership over (verified by hand by pausing the backend; not automatable in CI).

Run: `npm run test:go`
Expected: FAIL (`leader.New` undefined).

- [ ] **Step 2: Implement `Elector`.** Use a dedicated `pgx.Connect` (not the pool) per campaign. Block in `SELECT pg_advisory_lock($1)` under `ctx`; pgx cancels the query when `ctx` is cancelled. While leading, run `SELECT 1` every `CheckInterval` with a timeout of `CheckInterval`, and cancel the leader context on the first failure. Always close the connection when leadership ends, because that is what releases the lock.

- [ ] **Step 3: Run the tests**

Run: `npm run test:go -- -race` (the script passes extra args to `go test`; if not, run `go test -race ./pkg/leader/` with the env var set)
Expected: PASS, no race reports.

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "feat(leader): add advisory-lock leader election with step-down"
```

---

### Task 6: Continuous integration

**Files:**
- Create: `.github/workflows/ci.yml`

**Interfaces:**
- Produces: checks `node`, `go`, `proto` on every PR into `v2` or `main`, and on pushes to `v2` and `main` (`main` included so CI keeps working after the cutover).

- [x] **Step 1: Write the workflow.** Triggers: `pull_request` with `branches: [v2, main]`, and `push` with `branches: [v2, main]`. Concurrency group per ref, cancelling in-progress runs. `permissions: contents: read`; runners `ubuntu-24.04`; actions `checkout@v7`, `setup-node@v7`, `setup-go@v7`; a timeout per job.
  - **`node`**: `setup-node` 24 with npm cache; `npm ci`; `npm exec -w @keepalive/api -- prisma generate` with a dummy `DATABASE_URL=postgres://ci@localhost/ci`; api unit tests (`npm exec -w @keepalive/api -- vitest run tests/unit`); api type check (`tsc --noEmit -p tsconfig.build.json`, which covers the generated contract types; vitest strips types); `npm run build -w @keepalive/web`. No web lint: it fails at the Task 1 baseline (16 errors in the existing frontend).
  - **`go`**: service `timescale/timescaledb-ha:pg16` (env `POSTGRES_PASSWORD: postgres`, `POSTGRES_DB: keepalive`, port `5433:5432`, health check `pg_isready -h 127.0.0.1`); `setup-go` with `go-version-file: go.mod`; migrations with `docker run --rm --network host -v $PWD/migrations:/migrations ghcr.io/amacneil/dbmate:2 --url "postgres://postgres:postgres@localhost:5433/keepalive?sslmode=disable" --migrations-dir /migrations --no-dump-schema --wait up`; roles with `psql` from the database image (`--entrypoint psql`, as in the dev stack) and the four `-v` passwords (`ci_*`) on `infra/db/roles.sql`; `gofmt -l .` must be empty; `go vet ./...`; `go test -race ./...` with `KA_TEST_DATABASE_URL` set and `KA_REQUIRE_DB=1`.
  - **`proto`**: checkout with `fetch-depth: 0`, setup-go + setup-node, `npm ci`, `npm run proto`, then `git status --porcelain` must be empty (generated code must match the `.proto` files; unlike `git diff`, this also catches new untracked files). On PRs: `buf breaking --against ".git#ref=refs/remotes/origin/$BASE"` (rules `WIRE_JSON`), skipped while the base branch has no `buf.yaml` (the first PR into `v2`).
  - Verified locally with `act` (all three jobs) and by mutation: a `.proto` edited without regenerating fails the porcelain check; a renumbered field fails `buf breaking`; an added field passes.

- [ ] **Step 2: Push and watch**

Run: `git push -u origin feat/m1-foundations && gh run watch --exit-status`
Expected: all three jobs green. If `go` shows any `SKIP` lines in `go test -v` output for DB tests, `KA_REQUIRE_DB` isn't wired (Review Focus 5).

- [ ] **Step 3: Commit (if the workflow needed fixes) and open the PR**

```bash
git add -A && git commit -m "ci: add node, go and proto checks"
gh pr create --base v2 --title "M1: foundations for v2" --body-file <prepared body without attribution lines>
```

---

## Milestone check (M1 "done when")

Run from a fresh clone: `npm ci && npm run infra:reset; npm run infra:up && npm run test:go && npm run proto && git status --porcelain`
Expected: migrations apply from nothing, all Go tests pass, the proto step changes nothing, the tree is clean; CI is green on the PR.
