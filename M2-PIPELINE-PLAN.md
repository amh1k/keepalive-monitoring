# M2 Pipeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** build the new check pipeline and prove it on a laptop. That means a Go probe, scheduler and evaluator, the v2 API with live updates, and a local stack with three probe regions. An end-to-end test that kills each leader checks the whole thing.

**Architecture:**
- **Scheduler:** the leader sends signed batches of due checks to the regional probes over HTTPS. It appends every result to the Redis Stream `ka:results`, plus a watermark every second.
- **Evaluator:** the leader reads that stream strictly in order. For each batch, one Postgres transaction stores the results, assembles rounds, decides quorum verdicts and runs the incident state machine. Only then does it acknowledge the entries and publish live updates.
- **API:** the TypeScript API replaces v1 and BullMQ. It covers accounts, guests, monitor CRUD and an SSE stream fed by Redis pub/sub.

**Tech Stack:**
- Go 1.26: pgx v5.13, go-redis v9.24, aws-lambda-go v1.55, rapid v1.3 (property tests).
- Node 24: Express 5.3, Zod 4.6, Prisma 7.10 (generated client only), ioredis 5.11, bcrypt, jsonwebtoken.
- TimescaleDB pg16, Redis 7.4, Docker Compose, distroless images.

**Spec:**
- `docs/PRODUCT_SPEC.md`: sections 4.1, 4.3, 4.10, 6.5–6.7, 6.10, 7.3, 8.1, 11, 16.2.
- `docs/DATABASE.md`: sections 3, 4, 5, 7.
- `docs/ARCHITECTURE.md`: sections 5–7.
- Roadmap: `docs/plans/2026-12-11-keepalive-v2-roadmap.md`, M2.
- Builds on M1: `pkg/leader`, `pkg/kapb`, `pkg/dbtest`, `migrations/`, `infra/compose/docker-compose.dev.yml`.

## Global Constraints

**Git**
- Work on branch `feat/m2-pipeline`, created from `v2` at `debfd28`. Open one PR into `v2`.
- Commit messages carry **no** `Co-Authored-By` or "Generated with" lines.
- `apps/web` is not touched; M3 replaces it.

**Database**
- **No new migrations:** the M1 schema already covers M2. If a change turns out to be needed, add a new file in `migrations/` and make the matching edit in DATABASE.md.
- Each service connects as its own login: `ka_api_svc`, `ka_scheduler_svc` or `ka_evaluator_svc`.
- Services run the DATABASE.md section 5 statements as written, unless a task changes one and updates the doc.

**Redis names**
- Stream `ka:results`, consumer group `evaluators`, dead letter `ka:results:dead`.
- Channels `ka:live:<monitorId>` and `ka:events:monitor`; rate-limit keys `ka:rl:*`.
- Stream entry fields: `d` (`ResultEntry` protobuf) and `tp` (W3C traceparent).
- `XADD` never uses `MAXLEN`; only the evaluator trims.

**Scheduler timings**
- Tick: 20 s by default (`KA_TICK`), 5 s in the dev stack. Every region runs on the same epoch-aligned tick.
- Tick deadline = dispatch + 30 s + 5 s transit + 5 s grace.
- Fast-lane deadline = dispatch + the monitor's timeout + 10 s.
- Probe call timeout = the largest check timeout in the call + 5 s. Retry once, and only if the retry can finish before the deadline.
- At most 50 checks and 768 KiB of encoded checks per call. The size cap keeps every call under the probe's 1 MiB body limit.
- Watermark every 1 s.
- Stream budget: 800,000 entries or 12 h for the oldest entry, whichever comes first. Buffer: 10,000 results. That is about 3 min of Redis outage at 50 results/s; beyond it the oldest results are dropped and counted (`Dropped()`), and the scheduler logs a warning.
- Re-sync every 5 min. Takeover catch-up window = tick + 5 s.

**Probe**
- Signature: HMAC-SHA256 over `<sentAtMs>.<body>`. Headers `X-Keepalive-Timestamp` and `X-Keepalive-Signature: v1=<hex>`. The timestamp may be at most 30 s off, in either direction.
- 50 workers.
- Connections: keep-alives off, no proxy.
- Redirects: off unless `follow_redirects`; then at most 3, and every hop is checked again.
- Body: read up to 1 MiB; the keyword is searched in the first 64 KiB.
- `error_detail`: at most 512 bytes, valid UTF-8, no NUL.
- Request headers: `User-Agent: KeepaliveBot/2 (+<KA_BOT_URL>)` and `X-Keepalive-Region: <code>`.

**Evaluator**
- Reads with `XREADGROUP COUNT 500 BLOCK 1000`.
- The group is created from ID `0` with `MKSTREAM`.
- An entry goes to the dead letter after 5 deliveries.
- Monitor config is refreshed every 5 min and on `ka:events:monitor`.

**Verdicts and error classes**
- The quorum verdict follows spec 8.1 exactly.
- Error classes are exactly those of spec 4.3, plus `UNKNOWN_ERROR`.

**Secrets**
- AES-256-GCM, stored as `nonce(12) ‖ ciphertext ‖ tag(16)`.
- Key ring `KA_ENC_KEYS="1:<base64 32 bytes>,2:…"`. The newest id encrypts; `enc_key_id` picks the key that decrypts.
- AAD `ka:monitors.headers_enc`.

**API**
- Everything lives under `/api/v2`.
- Error body: `{ "error": { "code", "message", "details"? } }`, never a raw error message.
- Cookies:
  - `ka_at`: JWT HS256, 15 min, path `/api`.
  - `ka_rt`: 32 random bytes, 30 days, path `/api/v2/auth`.
  - Both are httpOnly and `SameSite=Strict`, and `Secure` unless `KA_COOKIE_SECURE=false`.
- Limits:
  - Members: 20 monitors, interval ≥ 30 s.
  - Guests: 3 monitors, interval ≥ 60 s; their data is kept 24 h after their last activity.
- Rate limits: auth 20 per 15 min per IP; guest creation 5 per hour per IP; everything else 300 per 15 min.
- TypeScript compiles with `"module": "NodeNext"`, so a relative import without `.js` fails the build. This fixes the old "extensionless ESM imports" bug.

**Tests**
- Go integration tests read `KA_TEST_DATABASE_URL` and `KA_TEST_REDIS_URL`.
- TS integration tests read three URLs:
  - `KA_TEST_DATABASE_URL`: owner, for fixtures.
  - `KA_TEST_API_DATABASE_URL`: `ka_api_svc`, used by the app under test.
  - `KA_TEST_REDIS_URL`.
- All of them skip when the URL is unset; `KA_REQUIRE_DB=1` makes them fail instead.
- Redis keys in Go tests are unique per test (`dbtest.Key`).

## Review Focus

1. **Two browser tabs refresh the session at the same moment.**
   - Expected: the user stays signed in.
   - Test: Task 8, `concurrent refresh keeps the session`.
2. **A target answers with binary junk, such as NUL bytes or invalid UTF-8 in its error body.**
   - Expected: a normal failed check; the stream never stalls.
   - Tests: Task 1 `TestErrorDetailIsSanitized`; Task 7 `TestNulBytesNeverReachPostgres`.
3. **A monitor, or a whole guest account, is deleted while its results are still in the stream.**
   - Expected: results and rounds are stored, the state machine skips the monitor, and later entries keep flowing.
   - Test: Task 7, `TestResultsForADeletedMonitorStillCommit`.
4. **Redis is unreachable for a minute.**
   - Expected: checks keep running. Results are buffered and appended in order before the next watermark. Sign-in and monitor CRUD keep working.
   - Tests: Task 5 `TestBuffersWhileRedisIsDownAndFlushesInOrder`; Task 8 `login works while Redis is down`; Task 9 `create works while Redis is down`.
5. **The same email typed with different capitals.**
   - Expected: one account, and sign-in works with either spelling.
   - Test: Task 8, `email is case-insensitive`.

## Decisions this plan makes

These refine the spec where it is silent or where its wording would cause a bug. The task that makes each decision also updates the doc named in the last column.

| # | Decision | Why | Doc |
|---|---|---|---|
| D1 | The evaluator processes entries **strictly in stream order**. A failed batch is retried in place: state is rebuilt from Postgres first, and the evaluator never reads further before the batch commits. | The watermark rule ("everything before marker T is committed") then holds by construction. | spec 6.6 |
| D2 | Before each batch, the leader checks the group's pending list (`XPENDING` summary). Any entries pending for **another** consumer are claimed and processed first. This **replaces the 30 s / 60 s-idle sweep**. | A leader that just stepped down can still receive entries from its last blocking read. A timed sweep would process them late and out of order, so rounds would close without their votes. | spec 6.6, roadmap 2.5 |
| D3 | The group is created with `XGROUP CREATE ka:results evaluators 0 MKSTREAM`, not `$`. | With `$`, results appended before the evaluator's very first start would be skipped. | spec 6.6 |
| D4 | `UPDATE rounds SET verdict…, closed_at` runs in the transaction that **applies** the round to `monitor_state`. | A decided round that waits for an earlier open round stays open in the DB, so the failover rebuild (5.3) needs no extra query. | DATABASE 4.4, 5.2 |
| D5 | A `PROBE_UNAVAILABLE` entry **settles** its region without voting. | The round closes as soon as every region is settled, instead of waiting 40 s for the deadline. | spec 8.1 |
| D6 | The rebuild query 5.3 also selects `c.source`. | Without it, a stored `PROBE_UNAVAILABLE` row would come back as a failing vote. | DATABASE 5.3 |
| D7 | One query per batch finds the rounds that are already closed. Entries for those rounds are stored (a no-op) but never assembled. | A re-delivered vote would otherwise create a phantom open round, which holds back that monitor's later rounds for up to 40 s. | spec 6.6 |
| D8 | After taking over, the scheduler's first tick also sends the slots in `(now − (tick + 5 s), now]`. | Rounds the old leader may not have sent go out again with the same `roundId`, and the evaluator removes duplicates. This makes "no gap in rounds" testable. | spec 6.5.1 |
| D9 | The re-sync is a full reload of the 5.1 query, diffed by `(id, config_version)`. | At most 10,000 rows, and deletes are caught without an extra query. | spec 6.5.1 |
| D10 | Query 5.1 also selects `max_latency_ms`. | The probe decides `LATENCY_EXCEEDED` from `CheckSpec.max_latency_ms`. | DATABASE 5.1 |
| D11 | `DEGRADED` resets `consecutive_down` and counts toward recovery. `UNKNOWN` changes nothing, not even the displayed verdict. | Matches DATABASE Q3's default: degraded means up for most users. | spec 8.1 |
| D12 | A result's `received_at` is stamped, and the result queued, while holding the same lock the publisher holds when it reads the watermark time. | Guarantees that every result received before T is appended before marker T, however many dispatch goroutines run. | spec 6.5.2 |
| D13 | Adds `UNKNOWN_ERROR`. With redirects, the phase timings are those of the final hop. | Every failed result needs an `error_class` (DB `CHECK`). | spec 4.3 |
| D14 | Test-only allow lists: the probe's `KA_PROBE_ALLOW_CIDRS` and the API's `KA_SSRF_ALLOW_CIDRS` open only the subnets listed (in the dev stack, the test target's network). The probe refuses to start with an allow list in Lambda mode; the API refuses when `NODE_ENV=production`. | The local end-to-end test needs a target on a private Docker network, without weakening production. | — |
| D15 | Emails are stored trimmed and lowercased, and looked up by exact match. Never use Prisma's `mode: "insensitive"`. | That mode becomes `ILIKE`, where `_` and `%` are wildcards. | DATABASE 4.2 |
| D16 | A refresh token reused **within 10 s** of its rotation counts as two tabs racing: 401 `REFRESH_RACE`, with no revocation. | Otherwise two tabs refreshing together log the user out. | DATABASE 4.2 |
| D17 | The AES-GCM AAD is a purpose label, e.g. `ka:monitors.headers_enc`. | A ciphertext copied into another column (e.g. channel config) won't decrypt. | DATABASE 3 |
| D18 | Dead-letter rules: decode or validation failure → dead letter at once. Any other DB error → retry 3 times, then one transaction per entry, and entries that still fail → dead letter. Connection errors retry forever. Any entry delivered more than 5 times → dead letter. | A bad entry can't block the stream, and a crash loop ends. | spec 6.6 |
| D19 | The probe's region code comes from `--region` / `KA_REGION` in both modes. `AWS_REGION` only names the probe id (`aws:<AWS_REGION>`). | Avoids keeping a second copy of the `regions` table in code. | — |
| D20 | While Postgres is unreachable the scheduler **stops sending checks**: it loses the advisory lock, and no replica leads. When the DB returns, a leader takes over and catches up only slots in the D8 window. Rounds have a gap for the outage, and that is expected. | Dispatching without the lock could mean two leaders. Safety beats a few minutes of checks, and the gap is recorded honestly. | spec 6.5.1 |
| D21 | Evaluator Redis failures (`XREADGROUP`, `XAUTOCLAIM`, `XACK`, `XTRIM`, `PUBLISH`) never crash the leader. They retry with backoff from 100 ms to 5 s. If the commit succeeded but `XACK` failed, the entries are delivered again and replayed as no-ops (idempotent commit, D7). | A Redis blip must not lose results or kill the loop. | spec 6.6 |
| D22 | **(Built in M3, web app.)** Live updates are a fast path, never the only one. Each monitor page also refreshes over REST (`GET /api/v2/monitors/:id`) when no `live` event has arrived for 2× the monitor's interval, and at least every 60 s. It also reloads over REST after every SSE reconnect. | A `PUBLISH` lost while the subscriber stays connected would otherwise leave the page stale until the next update, or indefinitely if updates keep failing. This bounds staleness at a cost of at most one small request per page per minute. | spec 7.3 |

## File map

```
pkg/checks/            HTTP and keyword checks, SSRF guard, error classes, Sanitize   (Task 1)
pkg/probeauth/         HMAC sign and verify, shared by scheduler and probe             (Task 2)
pkg/svc/               env parsing, JSON logger, signal context for the Go services    (Task 2)
pkg/secrets/           AES-256-GCM key ring + golden vector                            (Task 3)
pkg/pipeline/          Redis names, stream entry encode/decode, traceparent            (Task 5)
pkg/dbtest/            + Redis, Key, PoolAs, Proxy test helpers                        (Task 5)
services/probe/        main.go + internal/probe (handler, Lambda adapter)              (Task 2)
services/scheduler/    main.go + internal/scheduler (schedule, dispatch, publisher,
                       store, service)                                                 (Tasks 4–5)
services/evaluator/    main.go + internal/evaluator (entry, verdict, rounds, state,
                       store, consumer, service)                                       (Tasks 6–7)
apps/api/src/          config, app, lib/, auth/, monitors/, regions/, live/            (Tasks 8–10)
infra/docker/          go.Dockerfile (all three Go binaries), api.Dockerfile           (Task 11)
infra/compose/         docker-compose.dev.yml gains the `stack` profile                (Task 11)
tests/e2e/             pipeline.test.ts against the running stack                      (Task 12)
.github/               actions/setup-db (shared), ci.yml jobs go, node, proto, e2e     (Tasks 5, 8, 12)
```

## Not in M2

| Item | Where it goes |
|---|---|
| TCP, TLS and heartbeat monitors. Until then the evaluator dead-letters `HEARTBEAT_*` entries and the API accepts only `HTTP` and `KEYWORD`. | M5 |
| Outbox rows, notifier, plain-English incident summaries, acknowledging incidents | M4 |
| Demo monitors for guests, the chaos target, the break-it fast lane and its caps | M4 |
| Per-host politeness caps (spec 6.7, 11), Lambda deployment, `probes` table updates, metrics, OTel export (the `tp` field is generated and forwarded, but not exported), operator alerts such as "all probes unhealthy" | M3 |
| EWMA and CUSUM, `is_anomaly`, cold starts | M5 |
| OpenAPI docs at `/api/docs` | M6 |
| New web app. The old `apps/web` still builds, but it calls `/api/v1`, which is removed here. | M3 |
| The web app's REST safety-net refresh for live pages (D22) | M3 |
| Data migration from the old `Check` table | January, only if wanted |

---

### Task 1: `pkg/checks`: HTTP and keyword checks with the dial-time SSRF guard

**Files:**
- Create:
  - `pkg/checks/guard.go`, `pkg/checks/http.go`, `pkg/checks/classify.go`, `pkg/checks/text.go`
  - `pkg/checks/{guard,http,text}_test.go`
  - `pkg/checks/testdata/addresses.json`, a fixture shared with TypeScript
- Modify:
  - `apps/api/src/lib/ssrf.ts`: the same ranges as Go, plus an optional allow list.
  - `apps/api/tests/unit/lib/ssrf.test.ts`: reads the shared fixture.
  - `docs/PRODUCT_SPEC.md` 4.3: decision D13.

**Interfaces:**
- Produces:

```go
package checks

// Error classes (spec 4.3) used by HTTP checks, plus UnknownError = "UNKNOWN_ERROR".
const (DNSNXDomain = "DNS_NXDOMAIN"; DNSServFail = "DNS_SERVFAIL"; DNSTimeout = "DNS_TIMEOUT"; TCPRefused = "TCP_REFUSED"
       TCPTimeout = "TCP_TIMEOUT"; TCPReset = "TCP_RESET"; TLSHandshake = "TLS_HANDSHAKE"; TLSExpired = "TLS_EXPIRED"
       TLSUntrusted = "TLS_UNTRUSTED"; TLSHostname = "TLS_HOSTNAME"; HTTP5xx = "HTTP_5XX"; HTTP4xx = "HTTP_4XX"
       HTTPUnexpectedStatus = "HTTP_UNEXPECTED_STATUS"; TooManyRedirects = "TOO_MANY_REDIRECTS"; TimeoutTTFB = "TIMEOUT_TTFB"
       TimeoutBody = "TIMEOUT_BODY"; LatencyExceeded = "LATENCY_EXCEEDED"; KeywordMissing = "KEYWORD_MISSING"
       KeywordPresent = "KEYWORD_PRESENT"; BlockedUnsafeTarget = "BLOCKED_UNSAFE_TARGET"; UnknownError = "UNKNOWN_ERROR")
const (MaxBodyBytes = 1 << 20; KeywordWindow = 64 << 10; MaxErrorDetail = 512; MaxRedirects = 3)

var ErrBlocked = errors.New("checks: target address is not public")
func IsBlocked(ip netip.Addr) bool
func ParsePrefixes(csv string) ([]netip.Prefix, error) // "" → nil
type Guard struct{ /* allow list */ }
func NewGuard(allow []netip.Prefix) *Guard
func (g *Guard) Check(ip netip.Addr) error // nil if public or inside an allow prefix, else ErrBlocked

type Options struct {
	Guard     *Guard                                                            // nil = NewGuard(nil)
	Lookup    func(ctx context.Context, host string) ([]netip.Addr, error)      // nil = net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	Dial      func(ctx context.Context, network, addr string) (net.Conn, error) // tests only; nil = net.Dialer
	RootCAs   *x509.CertPool                                                    // tests only; nil = system roots
	UserAgent string
	Region    string
}
// HTTP runs one HTTP or KEYWORD check. It fills ok, status_code, error_class, error_detail, timings,
// resolved_ip, tls_not_after_ms and tls_issuer; the caller fills the identity fields.
func HTTP(ctx context.Context, spec *kapb.CheckSpec, opts Options) *kapb.CheckResult
func Sanitize(s string, maxBytes int) string // valid UTF-8, NUL removed, cut on a rune boundary
```

- [ ] **Step 1: Write the shared fixture `pkg/checks/testdata/addresses.json`.** It has the form `{"blocked": [...], "public": [...]}`.
  - **`blocked`:** at least one address from each range below, plus the first and last address of each IPv4 range.
    - IPv4: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/3`.
    - IPv6: `::/96` (unspecified, loopback, IPv4-compatible), `::ffff:0:0/96` (judged by the embedded IPv4), `64:ff9b::/96`, `64:ff9b:1::/48`, `100::/64`, `2001::/32`, `2001:db8::/32`, `2002::/16`, `fc00::/7`, `fe80::/10`, `ff00::/8`.
  - **`public`:** `1.1.1.1`, `8.8.8.8`, `100.63.255.255`, `100.128.0.0`, `172.32.0.1`, `198.20.0.1`, `2606:4700:4700::1111`, `::ffff:8.8.8.8`.

- [ ] **Step 2: Write the failing Go tests.** All of them use httptest servers on 127.0.0.1 with `NewGuard([127.0.0.0/8, ::1/128])`, unless the row says otherwise.

| Test | Asserts |
|---|---|
| `TestBlockedAddressesMatchTheFixture` | `IsBlocked` is true for every `blocked` entry and false for every `public` one |
| `TestAllowListOpensOnlyItsPrefixes` | `NewGuard([127.0.0.0/8])` allows 127.0.0.1, but still blocks 10.0.0.1 and 169.254.169.254 |
| `TestUpWithPhaseTimings` | Plain HTTP: ok, status 200, `dns_ms`, `connect_ms`, `ttfb_ms` and `total_ms` set, total ≥ ttfb, `tls_ms` unset, `resolved_ip` "127.0.0.1" |
| `TestHTTPSRecordsTLSAndCertificate` | TLS server signed by a test CA passed in `RootCAs`: `tls_ms` set, `tls_not_after_ms` = the leaf's NotAfter, `tls_issuer` = the CA's CN |
| `TestErrorClasses` | The table below. Every case has ok false and a non-empty `error_detail`; timings are set only for the phases reached |
| `TestRedirectsAreNotFollowedByDefault` | A 302 is ok under the default 200–399, with status 302 |
| `TestEveryRedirectHopIsChecked` | With `follow_redirects`, a hop whose host resolves (fake `Lookup`) to 10.0.0.7 gives `BLOCKED_UNSAFE_TARGET`; 4 hops give `TOO_MANY_REDIRECTS` |
| `TestKeywordOnlySearchesTheFirst64KiB` | Keyword at offset 70,000 → `KEYWORD_MISSING` |
| `TestBodyReadStopsAt1MiB` | The server streams 20 MiB; the check returns ok within 2 s |
| `TestErrorDetailIsSanitized` (Review Focus 2) | 500 with body `"\x00\xffboom"` + 2,000 bytes → `utf8.ValidString`, no `\x00`, length ≤ 512, begins with "boom" |
| `TestBotHeadersCannotBeOverridden` | Spec headers `User-Agent: x` and `X-Keepalive-Region: x` → the server sees ours |
| `TestEnvironmentProxyIsIgnored` | `t.Setenv("HTTP_PROXY", <a recording proxy>)` → the proxy receives nothing |
| `TestEveryCheckOpensAFreshConnection` | Two checks → the server's `ConnState` sees 2 new connections |

| Case | How | Class |
|---|---|---|
| Unknown host | `Lookup` returns `&net.DNSError{IsNotFound: true}` | `DNS_NXDOMAIN` |
| Resolver failure | `&net.DNSError{IsTemporary: true}` | `DNS_SERVFAIL` |
| DNS hangs | `Lookup` blocks until ctx is done | `DNS_TIMEOUT` |
| Nothing listening | A closed port on 127.0.0.1 | `TCP_REFUSED` |
| Connect hangs | `Dial` blocks until ctx is done | `TCP_TIMEOUT` |
| Reset | The handler hijacks, sets `SetLinger(0)`, closes | `TCP_RESET` |
| Self-signed | TLS server, no `RootCAs` | `TLS_UNTRUSTED` |
| Wrong name | Certificate for `other.test` from the test CA | `TLS_HOSTNAME` |
| Expired | Certificate whose NotAfter was yesterday | `TLS_EXPIRED` |
| Not TLS | `https://` to a TCP server that writes garbage | `TLS_HANDSHAKE` |
| 503 / 404 | | `HTTP_5XX` / `HTTP_4XX` |
| 302 with expect `[[200,299]]` | | `HTTP_UNEXPECTED_STATUS` |
| Headers come after the timeout | The handler sleeps | `TIMEOUT_TTFB` |
| Body stalls | Flush headers, then sleep | `TIMEOUT_BODY` |
| Correct but slow | `max_latency_ms` 50, handler 150 ms | `LATENCY_EXCEEDED` |
| Keyword absent / forbidden keyword present | | `KEYWORD_MISSING` / `KEYWORD_PRESENT` |
| Private target | `Lookup` returns 10.0.0.1, with no allow list | `BLOCKED_UNSAFE_TARGET` |

- [ ] **Step 3: Run the tests and watch them fail**

Run: `npm run test:go -- -run 'Blocked|AllowList|Up|HTTPS|ErrorClasses|Redirect|Keyword|Body|Sanitized|Bot|Proxy|Fresh'`
Expected: FAIL (package `checks` doesn't exist).

- [ ] **Step 4: Implement `pkg/checks`**
  - **Dialing:** the custom `DialContext` resolves with `Lookup` and runs every address through the guard before dialing, timing DNS and connect itself. A DNS answer that changes to a private address is therefore caught at connection time.
  - **Transport:** a new `http.Transport` per check, with `Proxy: nil`, `DisableKeepAlives: true`, `ForceAttemptHTTP2: true`, `TLSClientConfig.RootCAs` and that `DialContext`. `httptrace` gives the TLS and first-byte times.
  - **Timeout:** one deadline of `timeout_ms` covers the whole check. On a timeout, the class is the phase that was in progress.
  - **Order of rules:** status, then keyword, then max latency.
  - **`error_detail`:** for HTTP errors, the first 512 bytes of the body; otherwise `err.Error()`. Both go through `Sanitize`.

- [ ] **Step 5: Align the TypeScript guard**
  - In `ssrf.ts`, block the same ranges and add:
    - `isBlockedAddress(address, allow?: net.BlockList)`
    - `assertPublicMonitorUrl(rawUrl, allow?)`
    - `parseAllowList(cidrs: string[]): net.BlockList`
  - `ssrf.test.ts` reads `../../../../../pkg/checks/testdata/addresses.json`. Every `blocked` entry must give true and every `public` one false, and an allow list must open only its own prefix.

- [ ] **Step 6: Run the tests and see them pass**

Run: `npm run test:go -- -race -run 'Blocked|AllowList|Up|HTTPS|ErrorClasses|Redirect|Keyword|Body|Sanitized|Bot|Proxy|Fresh' && npm exec -w @keepalive/api -- vitest run tests/unit/lib/ssrf.test.ts`
Expected: PASS.

- [ ] **Step 7: Update spec 4.3 (D13) and commit**

```bash
git add pkg/checks apps/api/src/lib/ssrf.ts apps/api/tests/unit/lib/ssrf.test.ts docs/PRODUCT_SPEC.md
git commit -m "feat(checks): add HTTP and keyword checks with a dial-time SSRF guard"
```

---

### Task 2: The probe (`pkg/probeauth`, `pkg/svc`, `services/probe`)

**Files:**
- Create:
  - `pkg/probeauth/{probeauth.go,probeauth_test.go}`
  - `pkg/svc/{svc.go,svc_test.go}`
  - `services/probe/main.go`, `services/probe/main_test.go`
  - `services/probe/internal/probe/{handler.go,lambda.go,handler_test.go,lambda_test.go}`
- Modify: `go.mod` (add `github.com/aws/aws-lambda-go`).

**Interfaces:**
- Consumes: `checks.HTTP`, `checks.Options`, `checks.NewGuard`, `checks.ParsePrefixes` (Task 1).
- Produces:

```go
package probeauth
const (HeaderTimestamp = "X-Keepalive-Timestamp"; HeaderSignature = "X-Keepalive-Signature"; Window = 30 * time.Second)
var ErrBadSignature, ErrStale error
func Sign(secret []byte, sentAtMs int64, body []byte) string // "v1=" + hex(HMAC-SHA256(secret, "<sentAtMs>." + body))
// Verify compares in constant time and accepts |now − sentAt| ≤ Window.
func Verify(secret []byte, timestamp, signature string, body []byte, now time.Time) (sentAtMs int64, err error)

package svc
func Env(name, def string) string
func Required(names ...string) error // one error naming every missing variable
func Duration(name string, def time.Duration) (time.Duration, error)
func Logger(service string) *slog.Logger // JSON on stdout; level from KA_LOG_LEVEL; attrs service, replica (hostname)
func SignalContext() (context.Context, context.CancelFunc) // cancelled on SIGINT or SIGTERM

package probe
type Config struct {
	Region, ProbeID, Version, BotURL string
	Secret   []byte
	Allow    []netip.Prefix
	Canaries []string       // URLs; none = always HEALTHY
	Workers  int            // default 50
	Now      func() time.Time
	Checks   checks.Options // tests set Lookup and RootCAs; Guard, UserAgent and Region come from the fields above
}
func NewHandler(cfg Config) *Handler
// Handle verifies the batch, runs it and returns an HTTP status plus a CheckBatchResult body (empty on errors).
func (h *Handler) Handle(ctx context.Context, timestamp, signature string, body []byte) (int, []byte)
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) // POST /, body ≤ 1 MiB
func LambdaHandler(h *Handler) func(context.Context, events.LambdaFunctionURLRequest) (events.LambdaFunctionURLResponse, error)
```

- `main.go` reads its configuration from:
  - `--http <addr>`: the local server. Lambda mode is used when this is empty and `AWS_LAMBDA_RUNTIME_API` is set.
  - `--region` or `KA_REGION` (D19).
  - `KA_PROBE_SECRET`: at least 32 bytes.
  - `KA_PROBE_ALLOW_CIDRS` and `KA_PROBE_CANARIES`.
  - `KA_BOT_URL`: default `https://github.com/amh1k/keepalive-monitoring`.
- `ProbeID` is `aws:<AWS_REGION>` in Lambda and `local:<region>` otherwise.
- `version` comes from `-ldflags "-X main.version=…"`, default `dev`.

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `TestSignAndVerify` | Round trip works; one flipped body byte → `ErrBadSignature`; 31 s old or 31 s ahead → `ErrStale` |
| `TestRequiredNamesEveryMissingVariable` | `svc.Required("A","B")` with both unset → one error naming both |
| `TestRejectsUnsignedOrStaleBatches` | 401 for a bad signature or a stale timestamp; no check runs |
| `TestRejectsInconsistentBatches` | 400 when the header timestamp ≠ body `sent_at_ms`, the batch region ≠ the probe's region, the batch has 51 checks, or the body doesn't decode |
| `TestRunsTheBatchInParallel` | 50 checks against a handler that sleeps 300 ms finish in < 1.5 s, and the 50 results are in request order |
| `TestFillsResultIdentity` | `round_id`, `monitor_id`, `region` and `scheduled_at_ms` come from the request; `probe_id` and `probe_version` from the config; `started_at_ms` falls within the call |
| `TestCanaryHealth` | No canaries → HEALTHY; every canary fails → UNHEALTHY; one ok → HEALTHY; canary results are never in `results` |
| `TestColdStartOnlyOnFirstBatch` | `probe_cold_start` is true in the first response and false in the second |
| `TestLambdaAdapter` | A base64 request body is decoded, headers are found case-insensitively, and the response is base64 with `Content-Type: application/x-protobuf` |
| `TestLambdaModeRefusesAnAllowList` (subprocess, in `main_test.go`) | `AWS_LAMBDA_RUNTIME_API` + `KA_PROBE_ALLOW_CIDRS` → exit 1, and the message names the variable |

- [ ] **Step 2: Run the tests and watch them fail**

Run: `npm run test:go -- -run 'Sign|Required|Rejects|Parallel|Identity|Canary|ColdStart|Lambda'`
Expected: FAIL (undefined packages).

- [ ] **Step 3: Implement**
  - **Order in `Handle`:** verify, then parse, then validate, then run.
  - **Workers:** a semaphore of `Workers` slots. Canaries run alongside the batch (5 s timeout, ok = status 200–399) and don't take a worker slot.
  - **Cold start:** an `atomic.Bool` that is set after the first batch.

- [ ] **Step 4: Run the tests and see them pass**

Run: `npm run test:go -- -race -run 'Sign|Required|Rejects|Parallel|Identity|Canary|ColdStart|Lambda'`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add pkg/probeauth pkg/svc services/probe go.mod go.sum
git commit -m "feat(probe): add the signed batch probe for Lambda and local runs"
```

---

### Task 3: Secrets encryption in Go and TypeScript

**Files:**
- Create:
  - `pkg/secrets/{secrets.go,secrets_test.go,testdata/golden.json}`
  - `apps/api/src/lib/secrets.ts`
  - `apps/api/tests/unit/lib/secrets.test.ts`
- Modify: `docs/DATABASE.md` section 3, the "Secrets" row (D17).

**Interfaces:**
- Produces:

```go
package secrets
const AADMonitorHeaders = "ka:monitors.headers_enc"
// ParseKeyRing reads "1:<base64>,2:<base64>": ids 1–32767 and unique, keys exactly 32 bytes.
func ParseKeyRing(spec string) (*KeyRing, error)
func (k *KeyRing) Encrypt(plaintext []byte, aad string) (keyID int16, data []byte, err error) // the newest (highest) id
func (k *KeyRing) Decrypt(keyID int16, data []byte, aad string) ([]byte, error)               // unknown id or bad tag → error
```

```ts
export const AAD_MONITOR_HEADERS = "ka:monitors.headers_enc";
export type KeyRing = { current: number; keys: Map<number, Buffer> };
export function parseKeyRing(spec: string): KeyRing;
export function encrypt(ring: KeyRing, plaintext: Uint8Array, aad: string): { keyId: number; data: Buffer };
export function decrypt(ring: KeyRing, keyId: number, data: Uint8Array, aad: string): Buffer;
export function sealWithNonce(key: Buffer, nonce: Buffer, plaintext: Uint8Array, aad: string): Buffer; // golden vector only
```

- [ ] **Step 1: Write the golden vector and the failing tests**
  - **Golden vector** (`pkg/secrets/testdata/golden.json`):
    - key ring `1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=` (bytes 0x00–0x1f)
    - nonce = bytes 0x00–0x0b
    - plaintext `{"Authorization":"Bearer test-token"}`
    - AAD `ka:monitors.headers_enc`
    - `data`: hex, written by the Go test when run with `-update`.
  - **Go tests:**
    - `TestGolden`: decrypting `data` gives the plaintext, and sealing with the fixed nonce gives `data`.
    - `TestNewestKeyEncryptsAndOldKeysStillDecrypt`
    - `TestTamperingIsDetected`: a flipped byte, a wrong AAD, or a wrong key id each fail.
    - `TestParseKeyRingRejects`: a 16-byte key, a duplicate id, id 0, or garbage.
    - `TestNoncesAreRandom`: two encryptions of the same plaintext differ.
  - **TS tests:** the same five, reading the same JSON file.

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:go -- -run 'Golden|NewestKey|Tampering|ParseKeyRing|Nonces' && npm exec -w @keepalive/api -- vitest run tests/unit/lib/secrets.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement both.** Go uses `crypto/cipher` `gcm.Seal(nonce, nonce, plaintext, aad)`. Node uses `createCipheriv("aes-256-gcm", key, nonce)` and `setAAD`, then concatenates nonce, ciphertext and `getAuthTag()`. Write the golden data with `go test ./pkg/secrets -run Golden -update`.

- [ ] **Step 4: Run the tests and see them pass.** Same command. Expected: PASS in both languages.

- [ ] **Step 5: Commit**

```bash
git add pkg/secrets apps/api/src/lib/secrets.ts apps/api/tests/unit/lib/secrets.test.ts docs/DATABASE.md
git commit -m "feat(secrets): add AES-256-GCM secrets with a key ring for Go and TypeScript"
```

---

### Task 4: Scheduler core: the schedule and the probe dispatcher

**Files:**
- Create: `services/scheduler/internal/scheduler/{monitor.go,schedule.go,dispatch.go,monitor_test.go,schedule_test.go,dispatch_test.go}`
- Modify: `go.mod` (add `pgregory.net/rapid`).

**Interfaces:**
- Consumes: `probeauth.Sign` (Task 2), `secrets.KeyRing`, `secrets.AADMonitorHeaders` (Task 3), `kapb`.
- Produces:

```go
type Monitor struct {
	ID, Type, Target, Method string // Type "HTTP" | "KEYWORD"
	HeadersEnc   []byte
	EncKeyID     *int16
	Body         *string
	ExpectStatus [][2]int32
	Keyword, KeywordMode *string
	FollowRedirects bool
	MaxLatencyMs    *int32
	TimeoutMs, IntervalS int32
	Regions       []string
	Quorum        *int16
	ConfigVersion int32
}
func Jitter(monitorID string, interval time.Duration) time.Duration        // FNV-1a 64 of the id, mod interval, whole ms
func SlotAtOrBefore(t time.Time, interval, jitter time.Duration) time.Time // largest k·interval + jitter ≤ t, from the Unix epoch, ms
func FirstRun(now time.Time, m Monitor, catchUp time.Duration) time.Time   // that slot if now − slot < catchUp, else the next one (D8)
func Quorum(m Monitor) int32                                               // m.Quorum, else len(Regions)/2 + 1
func BuildSpec(m Monitor, ring *secrets.KeyRing) (*kapb.CheckSpec, error)

type Due struct { Monitor Monitor; ScheduledAt time.Time }
func NewSchedule() *Schedule // map + container/heap by next run
func (s *Schedule) Upsert(m Monitor, next time.Time)
func (s *Schedule) Remove(id string)
func (s *Schedule) Get(id string) (Monitor, bool)
func (s *Schedule) Len() int
// PopDue returns each monitor due at t once, with its latest slot ≤ t, and moves it to its next slot
// after t. Slots missed during a stall are skipped, not sent in a burst.
func (s *Schedule) PopDue(t time.Time) []Due

const (MaxChecksPerCall = 50; MaxTimeout = 30 * time.Second; Transit = 5 * time.Second; Grace = 5 * time.Second)
func TickDeadline(dispatchedAt time.Time) time.Time                            // + MaxTimeout + Transit + Grace
func FastLaneDeadline(dispatchedAt time.Time, timeout time.Duration) time.Time // + timeout + Transit + Grace

type Probe struct { Region, URL string; Secret []byte }
type Round struct { Monitor Monitor; ScheduledAt time.Time; Spec *kapb.CheckSpec; Traceparent string }
// Sink receives results. Receive must stamp received_at_ms and queue the entries atomically (D12, Task 5).
type Sink interface { Receive(build func(receivedAtMs int64) []*kapb.ResultEntry) }
type Dispatcher struct {
	Probes map[string]Probe
	Client *http.Client
	Sink   Sink
	Now    func() time.Time
	Log    *slog.Logger
}
// Dispatch sends one tick's (or one fast-lane) rounds to every region in parallel and returns when
// every call has finished or ctx is done.
func (d *Dispatcher) Dispatch(ctx context.Context, rounds []Round, dispatchedAt, deadline time.Time)
```

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `TestJitterIsStableAndSpread` | The same id gives the same value. For 10,000 random UUIDs at 60 s, every 1 s bucket holds 100–233 of them |
| `TestSlotsAreOnTheGrid` | (slot − jitter) is a multiple of the interval, and `SlotAtOrBefore(slot) == slot` |
| `TestEachSlotIsSentExactlyOnce` (rapid) | For random interval (30–3600 s), tick (1–20 s) and span, `PopDue` on every tick returns every slot in the span exactly once, in order |
| `TestFirstRunCatchesUpOnlyRecentSlots` | With catch-up 25 s, a slot 3 s ago is used; a slot 30 s ago is not, so the next one is |
| `TestPopDueSkipsSlotsMissedDuringAStall` | After a stall of 3 intervals, there is one `Due` with the latest slot, and the next run is after t |
| `TestBuildSpec` | KEYWORD + NOT_CONTAINS → `TYPE_HTTP` with keyword and `keyword_must_be_absent`. Also: the expect ranges, headers decrypted from `HeadersEnc`, the POST body as bytes, `max_latency_ms`, `timeout_ms` |
| `TestQuorumDefaultsToMajority` | Regions 1→1, 2→2, 3→2, 4→3; an explicit 3 stays 3 |
| `TestSplitsCallsAt50` | 120 checks for one region → calls of 50, 50 and 20 |
| `TestCallsAreSignedAndParallel` | Fake probes check `probeauth.Verify`; 3 regions that each sleep 300 ms finish in < 600 ms |
| `TestEntriesCarryRoundMetadata` | Each entry has source PROBE; `expected_regions`, `quorum`, `deadline_ms` and `dispatched_at_ms`; `received_at_ms` ≥ dispatched; `probe_health` copied from the response |
| `TestRetriesOnceWhenItFitsTheDeadline` | First call 502, second ok → PROBE entries after 2 calls |
| `TestUnavailableWhenTheRetryCannotFinish` | Deadline 2 s ahead, call timeout 6 s → no retry. The entries are `PROBE_UNAVAILABLE` with ok false, `error_class` `PROBE_UNAVAILABLE` and `started_at_ms` = dispatch. Their `probe_id` is the last id seen from that region, else `unknown:<region>` |
| `TestRegionWithoutAProbeIsUnavailable` | A region missing from `Probes` → `PROBE_UNAVAILABLE` entries |
| `TestCallTimeoutIsTheSlowestCheckPlus5s` | The internal `callTimeout`: checks of 2 s and 9 s → 14 s |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:go -- -run 'Jitter|Slot|ExactlyOnce|FirstRun|PopDue|BuildSpec|Quorum|Splits|Signed|Metadata|Retries|Unavailable|CallTimeout'`. Expected: FAIL.

- [ ] **Step 3: Implement**
  - **Dispatch:** group the rounds' checks by region, then cut each region into calls of up to 50. Run each call in its own goroutine.
  - **Calls:** `POST` the `CheckBatch` with `Content-Type: application/x-protobuf` and both `probeauth` headers.
  - **Results:** hand them to `Sink.Receive` in a closure that sets `received_at_ms` on every entry.

- [ ] **Step 4: Run the tests and see them pass.** Same command with `-race`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add services/scheduler go.mod go.sum
git commit -m "feat(scheduler): add the schedule and the signed probe dispatcher"
```

---

### Task 5: Scheduler service: publisher, monitor loading and leadership

**Files:**
- Create:
  - `pkg/pipeline/{pipeline.go,pipeline_test.go}`
  - `pkg/dbtest/{redis.go,proxy.go,role.go,helpers_test.go}`
  - `services/scheduler/internal/scheduler/{publisher.go,store.go,service.go,publisher_test.go,service_test.go}`
  - `services/scheduler/main.go`
- Modify:
  - `go.mod`: add `github.com/redis/go-redis/v9`.
  - Root `package.json`: `test:go` also defaults `KA_TEST_REDIS_URL=redis://localhost:6379/0`.
  - `.github/workflows/ci.yml`: the `go` job gets a `redis:7.4-alpine` service on 6379 and sets `KA_TEST_REDIS_URL`. Service containers can't take command arguments, which is fine because the tests don't need AOF.
  - `docs/DATABASE.md` 5.1: D10.
  - `docs/PRODUCT_SPEC.md` 6.5.1 and 6.5.2: D8, D9, D12, D20.

**Interfaces:**
- Consumes: Task 4 (`Monitor`, `Schedule`, `Dispatcher`, `Sink`, `Probe`, `FirstRun`, `TickDeadline`, `FastLaneDeadline`), `leader.New`, `leader.SchedulerLockKey` (M1).
- Produces:

```go
package pipeline
const (ResultsStream = "ka:results"; EvaluatorsGroup = "evaluators"; DeadLetterStream = "ka:results:dead"; MonitorEvents = "ka:events:monitor")
func LiveChannel(monitorID string) string                                  // "ka:live:" + id
func Encode(e *kapb.ResultEntry, traceparent string) (map[string]any, error) // {"d": <bytes>, "tp": traceparent}
func Decode(values map[string]any) (*kapb.ResultEntry, string, error)
func NewTraceparent() string                                               // "00-<32 hex>-<16 hex>-01", random

package dbtest // additions
func Redis(t *testing.T) *redis.Client               // KA_TEST_REDIS_URL; same skip/fail rule as Pool
func Key(t *testing.T, name string) string           // "ka:test:<random>:<name>"; deleted on cleanup
func PoolAs(t *testing.T, role string) *pgxpool.Pool // owner pool that runs SET ROLE <role> on every connection
func NewProxy(t *testing.T, target string) *Proxy    // TCP proxy for outage tests
func (p *Proxy) Addr() string
func (p *Proxy) Cut()     // closes open connections and refuses new ones
func (p *Proxy) Restore()

package scheduler // additions
type PublisherConfig struct { Stream string; MaxEntries int64; MaxAge time.Duration; BufferMax int; WatermarkEvery time.Duration } // 800_000, 12h, 10_000, 1s
func NewPublisher(rdb redis.UniversalClient, cfg PublisherConfig, log *slog.Logger) *Publisher
func (p *Publisher) Receive(build func(receivedAtMs int64) []*kapb.ResultEntry) // implements Sink
func (p *Publisher) Run(ctx context.Context)                                  // until ctx is done; the buffer is dropped then
func (p *Publisher) Dropped() int64

type Store struct{ Pool *pgxpool.Pool }
func (s *Store) LoadMonitors(ctx context.Context) ([]Monitor, error)                // 5.1 + max_latency_ms; types HTTP, KEYWORD
func (s *Store) LoadMonitor(ctx context.Context, id string) (Monitor, bool, error) // same filter, one id

type Config struct { Tick, Resync, CatchUp time.Duration; Probes map[string]Probe; Stream, Events string; Keys *secrets.KeyRing }
func NewService(cfg Config, store *Store, rdb redis.UniversalClient, client *http.Client, log *slog.Logger) *Service
// Lead runs while this replica holds the lock: load monitors, subscribe to events, dispatch on every
// tick, publish. When ctx is done it returns and drops in-flight work; the next leader re-sends it (D8).
func (s *Service) Lead(ctx context.Context)
```

- **`main.go` environment:**
  - `DATABASE_URL`, `REDIS_URL`, `KA_ENC_KEYS`.
  - `KA_PROBES`: `fra=http://probe-fra:8081,iad=…`.
  - `KA_PROBE_SECRETS`: `fra=<secret>,…`.
  - `KA_TICK`: default `20s`.
- **`main.go` startup:** `leader.New(DATABASE_URL, leader.SchedulerLockKey, …).Run(ctx, svc.Lead)`.
- **The publisher (D12).** The tests below can't pin this algorithm down by themselves, so it is spelled out here:

```
Receive: lock; now := Now(); queue = append(queue, build(now)...); unlock; wake Run
Run, on wake-up or every WatermarkEvery:
  lock; T := Now(); taken := queue; queue = nil; unlock
  buffer = append(buffer, taken...); drop the oldest beyond BufferMax and count them
  if over budget (XLEN ≥ MaxEntries, or the first entry's ID time older than MaxAge; both cached for 1 s): stop here
  pipeline-XADD the buffer in order; remove the appended prefix; stop at the first failure
  if the buffer is now empty and a watermark is due: XADD {source: WATERMARK, watermark_ms: T}
```

- **The `Lead` loop.** It is one goroutine that owns the `Schedule`, and it waits on whichever of these comes first:
  - **Tick timer** (`time.Now().Truncate(Tick) + Tick`): `PopDue`, build the specs, give each round a new traceparent, then `go Dispatch(…, TickDeadline(now))`.
  - **`MonitorEvent`:** reload that one monitor. `OP_CREATED` for a monitor the schedule doesn't know yet → dispatch at once with `ScheduledAt = now` (ms) and `FastLaneDeadline`, then upsert at its next slot.
  - **Re-sync ticker:** `LoadMonitors`, then diff by `(id, config_version)` (D9).
  - **ctx done:** return.

- [ ] **Step 1: Write the failing tests.** They use Postgres and Redis through `dbtest`. The services run as `ka_scheduler_svc` via `PoolAs`, and fake probes are httptest servers.

| Test | Asserts |
|---|---|
| `TestPipelineRoundTrip` | `Encode`/`Decode` round trip; `Decode` refuses a missing `d` |
| `TestProxyCutAndRestore` | Through `dbtest.Proxy`, Redis fails after `Cut` and works after `Restore` |
| `TestAppendsResultsAndWatermarks` | Results appear, followed by a `WATERMARK` with T ≥ their received times |
| `TestWatermarkCoversEveryEarlierReceive` | 20 goroutines × 50 `Receive` calls with random sleeps over 3 s. Reading the stream in order, every result with `received_at_ms` < T comes before the `WATERMARK` T |
| `TestBuffersWhileRedisIsDownAndFlushesInOrder` (Review Focus 4) | Through the proxy: `Cut`, then 3 `Receive` batches → nothing appended, no watermark. `Restore` → the 3 batches appear in order, before the next watermark |
| `TestDropsTheOldestWhenTheBufferIsFull` | `BufferMax` 5, outage, 8 results → `Dropped()` = 3; after `Restore`, the newest 5 are appended |
| `TestStopsAppendingOverTheEntryBudget` | `MaxEntries` 10 with 10 entries already in the stream → buffered; once the test trims the stream to 0 → flushed |
| `TestStopsAppendingWhenTheOldestEntryIsTooOld` | The test adds `XADD <stream> 1000-0 …` → results are buffered |
| `TestLeaderDispatchesLoadedMonitors` | A monitor row and tick 1 s → PROBE entries for its 3 regions, with `scheduled_at` on its grid |
| `TestFastLaneOnCreate` | `OP_CREATED` for a new row → a round within 1 s, before the next tick, with deadline = `FastLaneDeadline` |
| `TestEventsUpdateTheSchedule` | `OP_PAUSED` stops the rounds; resuming and `OP_UPDATED` start them again |
| `TestResyncRepairsAMissedEvent` | `interval_s` changed in SQL with no event, re-sync 2 s → the new grid is used |
| `TestTakeoverResendsRecentSlots` | A slot 3 s before `Lead` starts is dispatched on the first tick (D8) |
| `TestStopsWhenLeadershipEnds` | Cancel the ctx → no entries afterwards |
| `TestOnlyLiveHTTPMonitorsAreLoaded` | Paused, deleted and TCP monitors are not loaded |
| `TestDatabaseOutageStopsAndResumesDispatch` (D20) | Postgres through `dbtest.Proxy` for both the lock and the pool. `Cut` → within 2 s no new PROBE entries. `Restore` → dispatch resumes within tick + 5 s |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:go -- -run 'Pipeline|Proxy|Appends|Watermark|Buffers|Drops|Budget|TooOld|Leader|FastLane|Events|Resync|Takeover|Leadership|OnlyLive'`. Expected: FAIL.

- [ ] **Step 3: Implement** `pkg/pipeline`, the `dbtest` helpers, `Publisher`, `Store`, `Service` and `main.go`.

- [ ] **Step 4: Run the tests and see them pass.** Run: `npm run infra:up && npm run test:go -- -race`. Expected: PASS for the whole module.

- [ ] **Step 5: Update the docs (D8, D9, D10, D12) and the CI `go` job, then commit**

```bash
git add pkg/pipeline pkg/dbtest services/scheduler go.mod go.sum package.json .github/workflows/ci.yml docs
git commit -m "feat(scheduler): publish results with watermarks and run under leader election"
```

---

### Task 6: Evaluator core: verdicts, round assembly, state machine

**Files:**
- Create: `services/evaluator/internal/evaluator/{entry.go,verdict.go,rounds.go,state.go,entry_test.go,verdict_test.go,rounds_test.go,state_test.go}`
- Modify: `docs/PRODUCT_SPEC.md` 8.1 (D5, D11).

**Interfaces:**
- Produces (pure: no I/O):

```go
type Verdict string
const (Up Verdict = "UP"; Degraded Verdict = "DEGRADED"; Down Verdict = "DOWN"; Unknown Verdict = "UNKNOWN")

type Entry struct {
	ID              string // stream ID
	Source          kapb.ResultEntry_Source
	Result          *kapb.CheckResult
	ExpectedRegions []string
	Quorum          int
	DeadlineMs, DispatchedAtMs, ReceivedAtMs, WatermarkMs int64
	Unhealthy       bool
	Traceparent     string
}
// FromStream validates an entry.
//   - PROBE and PROBE_UNAVAILABLE need a result with monitor_id, region and scheduled_at_ms; 1–8
//     expected_regions that include the region; 1 ≤ quorum ≤ len(expected_regions); deadline_ms > 0.
//   - WATERMARK needs watermark_ms > 0.
//   - Anything else, including HEARTBEAT_* in M2, is an error.
func FromStream(id string, e *kapb.ResultEntry, tp string) (Entry, error)

type Vote struct { Region string; OK, Eligible bool; TotalMs *int32; ErrorClass string }
func Decide(expected, quorum int, votes []Vote) (v Verdict, reporting, failures int) // spec 8.1

type RoundKey struct { MonitorID string; ScheduledAtMs int64 }
type Round struct {
	Key                        RoundKey
	ExpectedRegions            []string
	Quorum                     int
	DispatchedAtMs, DeadlineMs int64
	Settled                    map[string]Vote // first entry per region; PROBE_UNAVAILABLE settles with Eligible false (D5)
	Verdict                    Verdict
	Reporting, Failures        int
	Reason                     string // "ALL_REPORTED" | "DEADLINE"; empty while undecided
}
type Added struct { New, Late bool; Round *Round }
func NewAssembler() *Assembler
func (a *Assembler) Restore(r *Round)         // from Postgres after a failover
func (a *Assembler) Add(e Entry) Added        // PROBE and PROBE_UNAVAILABLE; metadata comes from a round's first entry
func (a *Assembler) Advance(watermarkMs int64) // decides open rounds with deadline < watermark (DEADLINE)
func (a *Assembler) Watermark() int64
func (a *Assembler) Open(k RoundKey) bool
// TakeReady removes and returns decided rounds, oldest first, but never one whose monitor still has
// an earlier undecided round (spec 6.6, step 4).
func (a *Assembler) TakeReady() []*Round

type MonitorConfig struct { UserID string; FailureThreshold, RecoveryThreshold int }
type RegionChip struct { OK bool; Ms *int32 }
type MonitorState struct {
	Verdict                         Verdict
	VerdictSince                    time.Time
	ConsecutiveDown, ConsecutiveUp  int
	LastRoundAt                     time.Time
	Regions                         map[string]RegionChip
	OpenIncident                    bool
}
type IncidentOpen struct { FirstFailureAt time.Time; ErrorClass string; FailingRegions []string }
type Effect struct { Open *IncidentOpen; Resolve bool }
// Apply folds one decided round into a monitor's state. applied is false, and nothing changes, when
// the round is not newer than LastRoundAt.
func Apply(s MonitorState, cfg MonitorConfig, r *Round) (next MonitorState, eff Effect, applied bool)
```

**Rules for `Apply`** (spec 8.1 with D11):
- **Counters:**
  - UP or DEGRADED → `ConsecutiveUp + 1`, `ConsecutiveDown = 0`.
  - DOWN → `ConsecutiveDown + 1`, `ConsecutiveUp = 0`.
  - UNKNOWN → counters and the displayed verdict stay as they are.
- **`VerdictSince`:** set to the round's scheduled time when the displayed verdict changes.
- **Open an incident:** when the verdict is DOWN, `ConsecutiveDown ≥ FailureThreshold` and no incident is open.
  - `FirstFailureAt` = `VerdictSince`.
  - `ErrorClass` = the most common class among the round's failing eligible votes; ties go alphabetically.
  - `FailingRegions` are sorted.
- **Resolve:** when `ConsecutiveUp ≥ RecoveryThreshold` and an incident is open.
- **Region chips:**
  - Every eligible vote sets its region's chip.
  - Other regions keep theirs.
  - Regions missing from the round's `ExpectedRegions` are dropped.
- **`LastRoundAt`:** set to the round's scheduled time.

- [ ] **Step 1: Write the failing tests**
  - `TestDecide`: the table below, from spec 8.1. ✓ = ok, ✗ = fail, ~ = ineligible (late or unhealthy probe), – = no entry.

| expected | quorum | votes | verdict | reporting | failures |
|---|---|---|---|---|---|
| 3 | 2 | ✓ ✓ ✓ | UP | 3 | 0 |
| 3 | 2 | ✓ ✓ ✗ | DEGRADED | 3 | 1 |
| 3 | 2 | ✓ ✗ ✗ | DOWN | 3 | 2 |
| 3 | 2 | ✗ ✗ ✗ | DOWN | 3 | 3 |
| 3 | 2 | ✗ ✗ – | DOWN | 2 | 2 |
| 3 | 2 | ✓ ✗ – | DEGRADED | 2 | 1 |
| 3 | 2 | ✗ ~✗ ~✗ | UNKNOWN | 1 | 1 |
| 3 | 2 | – – – | UNKNOWN | 0 | 0 |
| 3 | 3 | ✓ ✗ ✗ | DEGRADED | 3 | 2 |
| 2 | 2 | ✓ ✗ | DEGRADED | 2 | 1 |
| 1 | 1 | ✗ | DOWN | 1 | 1 |
| 1 | 1 | ~✗ | UNKNOWN | 0 | 0 |

  - **Property tests (rapid):**
    - `TestOneFailingRegionIsNeverDown`: 3–8 regions, default quorum, exactly one eligible failure → never DOWN.
    - `TestUnknownExactlyWhenTooFewReport`: UNKNOWN exactly when reporting < min(2, expected).
  - **`entry_test.go`:** `TestFromStreamValidates`, a table of valid and invalid entries per source, with HEARTBEAT_* refused.
  - **`rounds_test.go`:**
    - `TestClosesWhenEveryRegionHasSettled`
    - `TestUnavailableRegionSettlesWithoutAVote`: 2 PROBE entries + 1 PROBE_UNAVAILABLE → ALL_REPORTED, reporting 2.
    - `TestLateVoteIsKeptButNotCounted`: `Added.Late` is true and the vote is ineligible.
    - `TestUnhealthyProbeVoteIsNotCounted`
    - `TestFirstEntryPerRegionWins`: a second entry for the region is ignored even if it differs.
    - `TestMetadataComesFromTheFirstEntry`
    - `TestWatermarkClosesOnlyAfterTheDeadline`: T = deadline keeps the round open; T = deadline + 1 closes it with DEADLINE.
    - `TestLaterRoundWaitsForAnEarlierOpenRound`: round 2 is held until round 1 is decided, then both come back in order.
    - `TestBacklogGivesTheSameVerdictsAsLiveProcessing`: a fixed sequence of 200 entries for 5 monitors, with late and missing votes and markers. Processing it all at once and processing it marker by marker give identical decided rounds.
  - **`state_test.go`:**
    - `TestOpensAtTheFailureThresholdOnce`
    - `TestResolvesAtTheRecoveryThreshold`
    - `TestUnknownHoldsEverything`
    - `TestDegradedCountsTowardRecovery`
    - `TestStaleRoundIsIgnored`
    - `TestSlowFailedRoundCannotReopenAfterRecovery`: a DOWN round applied after two later UP rounds is ignored (spec 8.1 edge case).
    - `TestVerdictSinceChangesOnlyWithTheVerdict`
    - `TestRegionChips`

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:go -- -run 'Decide|NeverDown|TooFew|FromStream|Closes|Settles|Late|Unhealthy|FirstEntry|Metadata|Watermark|Waits|Backlog|Opens|Resolves|Holds|Degraded|Stale|Reopen|VerdictSince|RegionChips' ./services/evaluator/...`. Expected: FAIL.

- [ ] **Step 3: Implement.** Pure Go: maps keyed by `RoundKey`, plus a per-monitor ordered set of undecided rounds for `TakeReady`.

- [ ] **Step 4: Run the tests and see them pass.** Same command. Expected: PASS.

- [ ] **Step 5: Update spec 8.1 and commit**

```bash
git add services/evaluator docs/PRODUCT_SPEC.md go.mod go.sum
git commit -m "feat(evaluator): add quorum verdicts, round assembly and the incident state machine"
```

---

### Task 7: Evaluator service: store, stream consumer, leadership

**Files:**
- Create:
  - `services/evaluator/internal/evaluator/{store.go,consumer.go,service.go,store_test.go,consumer_test.go,service_test.go}`
  - `services/evaluator/main.go`
- Modify:
  - `docs/DATABASE.md` 4.4 notes and 5.2 (D4), 5.3 (D6).
  - `docs/PRODUCT_SPEC.md` 6.6 (D1, D2, D3, D7, D18, D21).

**Interfaces:**
- Consumes:
  - Task 6: every type.
  - `pipeline.Decode`, `pipeline.LiveChannel` and the stream names (Task 5).
  - `checks.Sanitize` (Task 1), `leader.EvaluatorLockKey`.
- Produces:

```go
type Store struct{ Pool *pgxpool.Pool }
func (s *Store) LoadMonitors(ctx context.Context) (map[string]MonitorConfig, error)            // not deleted
func (s *Store) LoadMonitor(ctx context.Context, id string) (MonitorConfig, bool, error)        // false: row gone or deleted
func (s *Store) LoadStates(ctx context.Context) (map[string]MonitorState, error)                // monitor_state + unresolved incidents
func (s *Store) LoadOpenRounds(ctx context.Context) ([]*Round, error)                           // DATABASE.md 5.3 + c.source (D6)
func (s *Store) ClosedRounds(ctx context.Context, keys []RoundKey) (map[RoundKey]bool, error)   // one query with unnest (D7)
type StoredResult struct { Entry Entry; Late bool }
type Applied struct { Round *Round; State MonitorState; Effect Effect; Config MonitorConfig; Known bool }
type Batch struct {
	Results   []StoredResult // INSERT … ON CONFLICT DO NOTHING
	NewRounds []*Round       // INSERT open … ON CONFLICT DO NOTHING
	Applied   []Applied      // close the round; for Known monitors also upsert monitor_state and open/resolve incidents
}
// Commit writes the batch in one transaction (DATABASE.md 5.2 with D4) and returns the results that
// were new, for live updates. Text fields go through checks.Sanitize. Multi-row statements are built
// from arrays (INSERT … SELECT … FROM unnest(…)), never one statement per row.
func (s *Store) Commit(ctx context.Context, b *Batch) ([]StoredResult, error)

// Stream is what Service needs from Redis; *Consumer implements it, and tests can fake it.
type Stream interface {
	EnsureGroup(ctx context.Context) error                                       // XGROUP CREATE <stream> <group> 0 MKSTREAM; BUSYGROUP is fine (D3)
	ClaimAll(ctx context.Context) ([]redis.XMessage, error)                      // XAUTOCLAIM min-idle 0 from 0-0 until the cursor is 0-0; sorted by ID
	OthersPending(ctx context.Context) (bool, error)                             // XPENDING summary: another consumer holds entries (D2)
	Read(ctx context.Context, count int64, block time.Duration) ([]redis.XMessage, error) // XREADGROUP … >
	DeliveryCounts(ctx context.Context, ids []string) (map[string]int64, error)
	Ack(ctx context.Context, ids []string) error
	Trim(ctx context.Context) error                                              // XTRIM MINID ~ (smallest pending ID, else last acked + 1)
	DeadLetter(ctx context.Context, m redis.XMessage, reason string) error       // XADD <dead> * d tp id err, then XACK
	ForgetIdleConsumers(ctx context.Context) error                               // XGROUP DELCONSUMER for others with no pending entries
}
type Consumer struct { RDB redis.UniversalClient; Stream, Group, Name, Dead string } // Name = "<hostname>-<8 hex>"

type Config struct { BatchSize int64; Block, Refresh time.Duration; MaxDeliveries int64 } // 500, 1s, 5m, 5
func NewService(cfg Config, store *Store, stream Stream, rdb redis.UniversalClient, log *slog.Logger) *Service
func (s *Service) Lead(ctx context.Context)
```

**The `Lead` loop.** This is the core of the milestone, so it is spelled out:

```
EnsureGroup; rebuild()   // monitors, states, open rounds (Restore); watermark 0
process(ClaimAll()), dead-lettering any entry with DeliveryCounts > MaxDeliveries; ForgetIdleConsumers
subscribe ka:events:monitor → reload that monitor's config; every Refresh → LoadMonitors
loop until ctx is done:
  msgs := Read(BatchSize, Block)
  if OthersPending(): msgs = ClaimAll() + msgs        // claimed entries are older; process them first (D2)
  process(msgs)

process(msgs):
  decode each with pipeline.Decode + FromStream; failures → DeadLetter (D18)
  closed := ClosedRounds(rounds of these entries that are not Open in memory)          // D7
  saved := Watermark()
  in stream order:  WATERMARK → Advance(T)
                    PROBE* of a closed round → StoredResult only (late = received > entry deadline)
                    PROBE* otherwise → Add; the first entry of a round also goes in NewRounds
  for each round in TakeReady(): Apply (Known = the monitor's config was found; unknown → round closed, no state)
  backfill row in the same transaction when the oldest result is more than 20 h old (5.2 step 2c)
  Commit; on error: rebuild(), Advance(saved), retry by the D18 policy, never Read first
  on success: Ack, Trim, PUBLISH ka:live:<id> (LiveUpdate JSON) for every monitor with new results; errors only logged
```

- **`main.go` environment:** `DATABASE_URL`, `REDIS_URL`.
- **`main.go` startup:** `leader.New(DATABASE_URL, leader.EvaluatorLockKey, …).Run(ctx, svc.Lead)`.

- [ ] **Step 1: Write the failing tests.** They use Postgres and Redis through `dbtest`, with the service running as `ka_evaluator_svc` via `PoolAs`.

| Test | Asserts |
|---|---|
| `TestCommitIsSafeToReplay` | The same `Batch` twice gives 3 results, 1 closed round, the state row, and 1 incident with an OPENED event. The second commit returns no new results and changes nothing |
| `TestResultsForADeletedMonitorStillCommit` (Review Focus 3) | The monitor is hard-deleted (as owner) after its entries are in the stream. Results and the closed round are stored, there's no `monitor_state` row, and later entries are still processed |
| `TestNulBytesNeverReachPostgres` (Review Focus 2) | An entry whose `error_detail` contains `\x00` is stored without the NUL |
| `TestTakeoverFinishesThePreviousLeadersWork` | Consumer "old" reads a round's 3 entries and never acks. `Lead` as "new" → the round is closed ALL_REPORTED, the entries are acked and "old" is gone from the group |
| `TestStrayDeliveryIsProcessedBeforeLaterEntries` | Fake `Stream`: `Read` returns a WATERMARK past the deadline while another consumer holds the round's last vote. The vote is claimed and applied first, so the round closes ALL_REPORTED with 3 votes, not by DEADLINE with 2 |
| `TestRebuildFinishesOpenRounds` | Postgres holds an open round with 2 stored rows (one of them PROBE_UNAVAILABLE), and the third region's entry is in the stream → the round closes ALL_REPORTED with reporting 2 |
| `TestDuplicateOfAClosedRoundIsIgnored` | A re-delivered vote for a closed round creates no open round, and the monitor's next round is applied without waiting |
| `TestUndecodableEntryIsDeadLettered` | Garbage in `d` → the entry is in `ka:results:dead` with `err` and acked; the next entries are processed |
| `TestHeartbeatEntriesAreDeadLetteredInM2` | |
| `TestCrashLoopingEntryIsDeadLetteredAfter5Deliveries` | An entry claimed 6 times (XCLAIM loop) is dead-lettered at takeover |
| `TestDatabaseOutageRetriesInPlace` | Postgres through `dbtest.Proxy`, `Cut` while entries wait → no ack and no further `Read`. After `Restore` → committed once, acked |
| `TestPublishesALiveUpdateAfterCommit` | A subscriber on `ka:live:<id>` gets a `LiveUpdate` with verdict, `verdict_since_ms`, regions, and results oldest first |
| `TestTrimsOnlyAcknowledgedEntries` | Processed entries are trimmed; newer unread entries remain |
| `TestOpensAndResolvesIncidents` | 2 DOWN rounds → incident OPEN with an OPENED event; 2 UP rounds → RESOLVED with a RESOLVED event |
| `TestConfigChangesReachTheStateMachine` | `failure_threshold` set to 1 plus a `MonitorEvent` → one DOWN round opens an incident |
| `TestGroupStartsAtTheBeginning` | Entries appended before the group exists are processed (D3) |
| `TestQueuesBackfillForOldResults` | A result 21 h old → one `cagg_backfill` row |
| `TestRedisOutagePausesAndResumes` (D21) | Redis through `dbtest.Proxy`, `Cut` for 3 s while entries wait → `Lead` keeps running. After `Restore` → all entries committed once and acked |
| `TestAckFailureAfterCommitIsHarmless` (D21) | Fake `Stream` whose first `Ack` fails → the batch is delivered again. Row counts are unchanged, there is no second incident event, and the second `Ack` succeeds |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:go -- -run 'Commit|Deleted|Nul|Takeover|Stray|Rebuild|Duplicate|DeadLettered|Outage|LiveUpdate|Trims|Incidents|ConfigChanges|GroupStarts|Backfill'`. Expected: FAIL.

- [ ] **Step 3: Implement** `Store`, `Consumer`, `Service` and `main.go`.

- [ ] **Step 4: Run the tests and see them pass.** Run: `npm run test:go -- -race`. Expected: PASS for the whole module.

- [ ] **Step 5: Update the docs (D1–D4, D6, D7, D18) and commit**

```bash
git add services/evaluator docs
git commit -m "feat(evaluator): store results, decide rounds and run under leader election"
```

---

### Task 8: API v2 foundation, accounts and guests (v1 and BullMQ removed)

**Files:**
- Delete:
  - Under `apps/api/src/`: `controllers/`, `routes/`, `queues/`, `workers/`, `services/`, `validations/`, `middleware/`, `lib/{http.ts,ssl.ts,ssl.test.ts,prisma.ts,redis.ts}`, `types/express.d.ts`.
  - Under `apps/api/`: `prisma/migrations/`, `script.ts`, `.env.test`, `tests/singleton.ts`, `tests/e2e/`, `tests/integration/`, `tests/unit/{controllers,services,workers}/`.
- Create:
  - In `apps/api/src/`: `index.ts`, `app.ts`, `config.ts`, `lib/{db.ts,redis.ts,errors.ts,tokens.ts,log.ts}`, `auth/{routes.ts,service.ts,middleware.ts,cookies.ts,schemas.ts}`, `types/express.d.ts`.
  - In `apps/api/tests/`: `integration/{setup.ts,helpers.ts,auth.test.ts,app.test.ts}`, `unit/config.test.ts`.
  - `.github/actions/setup-db/action.yml`.
- Replace: `apps/api/prisma/schema.prisma`, with the output of `prisma db pull`, unedited.
- Modify:
  - `apps/api/package.json`: scripts `dev`, `build`, `start`, `test:unit`, `test:integration`. Remove `bullmq`, `axios`, `body-parser`, `dotenv-cli`, `ioredis-mock`, `vitest-mock-extended`.
  - `apps/api/prisma.config.ts`: drop the `migrations` block, because the SQL files in `migrations/` own the schema now. Prisma never runs `migrate`.
  - `apps/api/tsconfig.json`: `"module": "NodeNext", "moduleResolution": "NodeNext"`.
  - `apps/api/tsconfig.build.json`.
  - `apps/api/vitest.config.ts`: no global setup file; integration files use `tests/integration/setup.ts`.
  - `.github/workflows/ci.yml`:
    - The `node` job gets `db` and `redis` services, runs `setup-db`, checks for schema drift (`prisma db pull --print` must equal `schema.prisma`), then runs unit and integration tests with `KA_REQUIRE_DB=1`.
    - The `go` job uses `setup-db` too.
  - `docs/DATABASE.md` 4.2 notes: D15, D16.

**Interfaces:**
- Consumes: `parseKeyRing` (Task 3), `parseAllowList` (Task 1).
- Produces:

```ts
// config.ts. Variables: NODE_ENV, PORT (3000), DATABASE_URL, REDIS_URL, KA_JWT_SECRET (≥ 32 chars), KA_ENC_KEYS,
// KA_WEB_ORIGIN (comma list), KA_TRUST_PROXY (hops, default off), KA_COOKIE_SECURE (default true),
// KA_SSRF_ALLOW_CIDRS (refused when NODE_ENV=production, D14), KA_MAX_MONITORS_TOTAL (1000)
export type Config = {
  nodeEnv: string; port: number; databaseUrl: string; redisUrl: string; jwtSecret: string;
  encKeys: KeyRing; webOrigins: string[]; trustProxy: number | false; cookieSecure: boolean;
  ssrfAllow: BlockList | undefined; maxMonitorsTotal: number;
};
export function loadConfig(env: NodeJS.ProcessEnv): Config; // throws one Error naming every missing or invalid variable
// app.ts
export type Deps = { config: Config; prisma: PrismaClient; redis: Redis; subscriber: Redis; log: Logger };
export function createApp(deps: Deps, opts?: { heartbeatMs?: number }): express.Express;
// lib/log.ts: JSON lines on stdout, no dependency
export type Logger = { info(msg: string, f?: object): void; warn(msg: string, f?: object): void; error(msg: string, f?: object): void };
// lib/errors.ts
export class HttpError extends Error { constructor(status: number, code: string, message: string, details?: unknown) }
export const errorHandler: ErrorRequestHandler; // ZodError → 400 VALIDATION_FAILED + issues; HttpError → its own shape; DB connection errors → 503 DB_UNAVAILABLE; else 500 INTERNAL, logged with the request id
// lib/tokens.ts
export function randomToken(bytes?: number): string; // base64url, default 32 bytes
export function sha256(token: string): Buffer;
// auth/middleware.ts: req.user = { id: string; isGuest: boolean }
// For guests with less than 23 h left, it also pushes guest_expires_at to now() + 24 h.
export function requireUser(deps: Deps): RequestHandler;
```

| Endpoint | Behaviour |
|---|---|
| `POST /api/v2/auth/register` `{email, password}` | Email trimmed and lowercased (D15); password 8–72 UTF-8 bytes; bcrypt cost 12. 201 with session cookies; an existing email → 409 `EMAIL_TAKEN` |
| `POST /api/v2/auth/login` | Unknown email and wrong password give the same 401 `INVALID_CREDENTIALS`. An unknown email is still compared against a dummy hash, so the timing matches |
| `POST /api/v2/auth/guest` | Creates a guest with `guest_expires_at = now() + 24 h`; 201 with cookies; 5 per hour per IP |
| `POST /api/v2/auth/upgrade` (guests only) | Sets email and password, `is_guest = false`, `guest_expires_at = NULL`, in one `UPDATE`; the user id stays the same |
| `POST /api/v2/auth/refresh` | Rotation, as below; 204 with new cookies |
| `POST /api/v2/auth/logout` | Revokes the presented token's family and clears the cookies; 204 |
| `GET /api/v2/auth/me` | `{ user: { id, email, isGuest, guestExpiresAt } }` |
| `GET /healthz` | `SELECT 1` and Redis `PING` → 200 `{ db: "ok", redis: "ok" }`; any failure → 503 |

**Refresh, step by step:**
1. Run:

```sql
UPDATE refresh_tokens SET used_at = now()
WHERE token_hash = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()
RETURNING user_id, family_id;
```

2. **One row:** issue a new token in the same family.
3. **No row:** look up the token by its hash.
   - `used_at` within the last 10 s → 401 `REFRESH_RACE`, and revoke nothing (D16).
   - `used_at` older than that → revoke the whole family; 401 `TOKEN_REUSED`.
   - Unknown, expired or revoked → 401 `TOKEN_INVALID`.

**Request rules**
- **Origin:** a POST, PATCH or DELETE whose `Origin` header isn't in `KA_WEB_ORIGIN` → 403 `BAD_ORIGIN`.
- **Rate limits:** `rate-limit-redis` with prefix `ka:rl:` and `passOnStoreError: true`, so limits fail open while Redis is down (Review Focus 4).
- **Integration tests** run with `KA_TRUST_PROXY=1` and send a random `X-Forwarded-For` per test, so tests never share rate-limit counters.

- [ ] **Step 1: Replace the Prisma schema**
  - Generator block:

```prisma
generator client {
  provider            = "prisma-client"
  output              = "../generated/prisma"
  moduleFormat        = "esm"
  importFileExtension = "js"
}
```

  - Run: `npm run infra:up && DATABASE_URL=postgres://postgres:postgres@localhost:5433/keepalive?sslmode=disable npx -w @keepalive/api prisma db pull && npx -w @keepalive/api prisma generate`.
  - Expected: one model per table, including `users` and `monitors`. Commit the file unedited, so that the CI drift check stays meaningful.

- [ ] **Step 2: Delete v1, BullMQ and their tests.** Remove the dependencies listed above, then run `npm install`.

- [ ] **Step 3: Write the failing tests**

| Test | Asserts |
|---|---|
| `config: names every missing variable`, `config: refuses KA_SSRF_ALLOW_CIDRS in production` | Unit tests |
| `register sets a session` | 201, then `me` works with the cookies |
| `email is case-insensitive` (Review Focus 5) | Register `Bob@Example.io`; logging in as `bob@example.io` → 200; registering `BOB@example.io` → 409 |
| `password limits` | 7 characters → 400; `"é".repeat(37)` (74 bytes) → 400 |
| `login does not reveal accounts` | An unknown email and a wrong password give identical status and body |
| `refresh rotates` | 204; after `used_at` is moved back 1 min, the old token gets 401 `TOKEN_REUSED` |
| `concurrent refresh keeps the session` (Review Focus 1) | Two parallel refreshes with one token → one 204, one 401 `REFRESH_RACE`; the new token then refreshes fine |
| `reuse revokes the family` | After `TOKEN_REUSED`, the family's newer token also gets 401 |
| `guest lifecycle` | `me` shows `isGuest`; the 6th guest from one IP within the hour → 429; upgrading keeps the id; upgrading to a taken email → 409 |
| `logout revokes` | The refresh token no longer works |
| `bad origin is refused` | 403 `BAD_ORIGIN` |
| `error shapes` | Malformed JSON → 400 `VALIDATION_FAILED`; an unknown route → 404 `NOT_FOUND`; a route that throws `new Error("secret")` → 500 `INTERNAL` with "secret" nowhere in the body |
| `login works while Redis is down` (Review Focus 4) | An app whose Redis points at a closed port → login 200 |
| `healthz` | 200; 503 when Redis is down |
| `database down → 503 DB_UNAVAILABLE` | An app whose `DATABASE_URL` points at a closed port → `me` returns 503 with code `DB_UNAVAILABLE`, never 500. The error handler maps Prisma connection errors (`P1001`, `P1002`, `P1017`, driver `ECONNREFUSED`) |

- [ ] **Step 4: Run the tests and watch them fail.** Run: `npm run test:unit -w @keepalive/api && npm run test:integration -w @keepalive/api`. Expected: FAIL.

- [ ] **Step 5: Implement.**
  - `index.ts` loads the config, creates the Prisma client (`PrismaPg` adapter with `config.databaseUrl`) and two ioredis connections: commands use `commandTimeout: 500` and `enableOfflineQueue: false`; the other is the subscriber.
  - It then calls `createApp(...).listen(port)` and closes everything on SIGTERM.
  - `import "dotenv/config"` appears only in `index.ts`.

- [ ] **Step 6: Run the tests and see them pass.** Same command, plus `npm exec -w @keepalive/api -- tsc --noEmit -p tsconfig.build.json`. Expected: PASS, with no type errors.

- [ ] **Step 7: Add the `setup-db` action and the CI changes, update DATABASE 4.2, and commit**

```bash
git add -A apps/api .github docs package-lock.json
git commit -m "feat(api): replace v1 with the v2 app, accounts and guests"
```

---

### Task 9: Monitors API

**Files:**
- Create:
  - `apps/api/src/monitors/{schemas.ts,service.ts,routes.ts,events.ts,views.ts}`
  - `apps/api/src/regions/routes.ts`
  - `apps/api/tests/unit/monitors/schemas.test.ts`
  - `apps/api/tests/integration/monitors.test.ts`

**Interfaces:**
- Consumes:
  - `Deps`, `HttpError`, `requireUser` (Task 8).
  - `encrypt`, `AAD_MONITOR_HEADERS` (Task 3).
  - `validateMonitorUrl`, `assertPublicMonitorUrl` (Task 1).
  - `MonitorEventSchema`, `MonitorEvent_Op` (M1 generated code).
- Produces:

```ts
export const createMonitorSchema: z.ZodType<CreateMonitor>;
export const updateMonitorSchema: z.ZodType<UpdateMonitor>; // partial; `type` can't change
export async function publishMonitorEvent(deps: Deps, monitorId: string, op: MonitorEvent_Op): Promise<void>; // never throws; logs failures
export function monitorsRouter(deps: Deps): Router;
export function regionsRouter(deps: Deps): Router;
```

**Validation rules**

| Field | Rule |
|---|---|
| `type` | `HTTP` or `KEYWORD` |
| `name` | 1–100 characters |
| `target` | ≤ 2048; must pass `validateMonitorUrl`, then `assertPublicMonitorUrl(url, config.ssrfAllow)` |
| `method`, `body` | GET, HEAD or POST; `body` only with POST, ≤ 16 KiB |
| `headers` | At most 20. Names match `^[A-Za-z0-9!#$%&'*+.^_\`\|~-]{1,64}$` and are not `host`, `content-length`, `transfer-encoding`, `connection`, `user-agent` or `x-keepalive-*`. Values ≤ 1024 characters with no CR or LF. Stored encrypted |
| `expectStatus` | 1–10 ranges `[from, to]`, with 100 ≤ from ≤ to ≤ 599; default `[[200, 399]]` |
| `keyword`, `keywordMode` | Required for KEYWORD and refused for HTTP; ≤ 256; mode `CONTAINS` or `NOT_CONTAINS` |
| `timeoutMs` | 1000–30000, default 10000 |
| `intervalS` | 30–3600, default 60; guests ≥ 60 |
| `regions` | A non-empty subset of the enabled `regions` codes; default: all enabled |
| `quorum` | `null`, or 1 to the number of regions |
| `failureThreshold`, `recoveryThreshold` | 1–10, default 2 |
| `followRedirects`, `maxLatencyMs` (> 0), `tags` (≤ 20, each 1–32 characters) | |

**Endpoints**

| Endpoint | Behaviour |
|---|---|
| `GET /api/v2/regions` | Enabled regions as `{ code, displayName, latitude, longitude }` |
| `GET /api/v2/monitors` | The DATABASE 5.6 dashboard query: the user's non-deleted monitors, each with `state` |
| `POST /api/v2/monitors` | One transaction: `SELECT … FROM users WHERE id = $1 FOR UPDATE`, then count the user's monitors (limit 20 or 3) and everyone's (`KA_MAX_MONITORS_TOTAL`), then insert. Over a limit → 409 `LIMIT_REACHED`. After commit, publish `OP_CREATED`; respond 201 |
| `GET /api/v2/monitors/:id` | The config (header **names** only) + `state` + `latest`: the newest result per region from the last 24 h (`DISTINCT ON (region)`), with every phase. This is the phase waterfall |
| `PATCH /api/v2/monitors/:id` | Partial update. Leaving out `headers` keeps them; sending `headers` replaces them. Publishes `OP_UPDATED` |
| `POST /…/:id/pause`, `POST /…/:id/resume` | Sets or clears `paused_at`; publishes `OP_PAUSED` or `OP_UPDATED` |
| `DELETE /api/v2/monitors/:id` | Sets `deleted_at = now()`; publishes `OP_DELETED`; 204 |
| `GET /…/:id/rounds?limit=60` | Closed rounds, newest first; limit 1–500 |
| `GET /…/:id/latency?hours=24` | The 5.6 latency query; hours 1–48 |
| `GET /…/:id/checks?minutes=60` | The 5.6 raw-results query; minutes 1–180 |

**Rules for every endpoint**
- Every query filters by `user_id` and `deleted_at IS NULL`, so another user's monitor is a 404.
- Raw SQL casts counts to `int`, because JSON can't hold a BigInt.
- Responses use camelCase.

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `schemas` (unit) | Each rule above, accepted and refused |
| `create and read back` | 201; the row's `headers_enc` decrypts to the headers that were sent; no response ever contains a header value |
| `unsafe targets are refused` | `http://localhost`, `http://10.0.0.1`, `http://[::1]`, `file:///etc/passwd`, `https://u:p@example.com`, and a hostname that resolves to 127.0.0.1 → each 400 |
| `limits` | The 21st member monitor and the 4th guest monitor → 409; a guest with interval 30 → 400; 5 parallel creates at 18 monitors → exactly 2 succeed |
| `tenant isolation` | User B gets 404 for A's monitor on every route |
| `events` | A subscriber decodes `OP_CREATED`, `OP_UPDATED`, `OP_PAUSED`, `OP_UPDATED` (resume) and `OP_DELETED`, in that order, with the monitor id |
| `create works while Redis is down` (Review Focus 4) | 201; the lost event is repaired by the scheduler's re-sync |
| `headers survive a PATCH without headers` | |
| `detail, rounds, latency and checks` | Fixture rows inserted as owner: 3 results with phases and closed rounds, then `CALL refresh_continuous_aggregate('latency_1m', …)`. The response shapes and numbers match |

- [ ] **Step 2: Run the tests and watch them fail.** Run: `npm run test:unit -w @keepalive/api && npm run test:integration -w @keepalive/api`. Expected: FAIL.

- [ ] **Step 3: Implement the routes**, mounting them in `createApp`.

- [ ] **Step 4: Run the tests and see them pass.** Same command, plus `tsc --noEmit`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api
git commit -m "feat(api): add monitor CRUD with encrypted headers and config events"
```

---

### Task 10: Live updates over SSE

**Files:**
- Create:
  - `apps/api/src/live/{hub.ts,routes.ts}`
  - `apps/api/tests/unit/live/hub.test.ts`
  - `apps/api/tests/integration/live.test.ts`

**Interfaces:**
- Consumes: `Deps`, `requireUser` (Task 8), `LiveUpdateSchema` (M1 generated code).
- Produces:

```ts
export class LiveHub {
  constructor(subscriber: Redis, log: Logger);
  // Subscribes ka:live:<id> on the first listener and unsubscribes after the last; returns a remove function.
  add(monitorIds: string[], send: (json: string) => void): () => void;
  channelCount(): number;
}
export function liveRouter(deps: Deps, hub: LiveHub, heartbeatMs?: number): Router; // createApp builds the hub
```

**Route rules for `GET /api/v2/live?monitors=a,b`**
- **Monitors:** 1–50 ids, all of them the user's non-deleted monitors; otherwise 400 (count) or 404 (ownership).
- **Headers:** `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`.
- **Messages:** each one is `event: live\ndata: <the LiveUpdate JSON as published>\n\n`.
- **Keep-alive:** a `: ping` comment every 15 s.
- **Slow clients:** a client with more than 256 KiB of unsent data is disconnected, and reloads over REST when it reconnects.
- **Cleanup:** happens on `close`.
- **Redis loss:** when the subscriber connection drops, the hub ends every open stream (D21's API side).

- [ ] **Step 1: Write the failing tests**
  - **Unit (`hub.test.ts`, with a fake subscriber):**
    - Two listeners on one channel → one SUBSCRIBE; removing both → one UNSUBSCRIBE.
    - A listener removed before SUBSCRIBE resolves → the channel ends up unsubscribed.
    - Messages reach only that monitor's listeners.
    - The slow-client guard closes a response whose `writableLength` is over the limit.
  - **Integration (`live.test.ts`):**
    - A published `LiveUpdate` arrives and decodes with `LiveUpdateSchema`.
    - Another monitor's update doesn't arrive.
    - 51 ids → 400; another user's monitor → 404.
    - `: ping` arrives with `heartbeatMs` 100.
    - After the client disconnects, `PUBSUB NUMSUB ka:live:<id>` is 0.
    - `SSE streams close when Redis drops`: when the subscriber connection emits `end` or `error`, every open stream is ended, so browsers reconnect and reload over REST.

- [ ] **Step 2: Run the tests and watch them fail; implement; run them and see them pass.** Run: `npm run test:unit -w @keepalive/api && npm run test:integration -w @keepalive/api`.

- [ ] **Step 3: Commit**

```bash
git add apps/api
git commit -m "feat(api): stream live updates over SSE"
```

---

### Task 11: The whole pipeline on a laptop

**Files:**
- Create: `infra/docker/go.Dockerfile`, `infra/docker/api.Dockerfile`, `.dockerignore`.
- Modify:
  - `infra/compose/docker-compose.dev.yml`: services in a new profile `stack`.
  - Root `package.json`: scripts `dev:stack`, `dev:stack:down`.
  - `README.md`: a short "run the pipeline locally" section.

**Interfaces:**
- Consumes: every service and the API (Tasks 2–10).
- Produces:
  - `npm run dev:stack`, which runs `npm run infra:up`, then `docker compose -f infra/compose/docker-compose.dev.yml --profile stack up -d --build --wait <the stack services>`.
  - The API on `http://localhost:3000`.
  - Each Go service's `DATABASE_URL` ends in `application_name=<compose service name>`. Task 12 identifies the leaders by it.

**Dockerfiles**
- **`go.Dockerfile`:**
  - Build stage: `golang:1.26`, running `CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=${VERSION:-dev}" -o /out/ ./services/scheduler ./services/evaluator ./services/probe`.
  - Final stage: `gcr.io/distroless/static-debian12:nonroot`, with the three binaries in `/usr/local/bin`.
  - One image, `keepalive-go:dev`; every Go service sets its own `entrypoint`.
- **`api.Dockerfile`:**
  - `node:24-slim`, with build context = repo root.
  - Runs `npm ci --workspace @keepalive/api --include-workspace-root`, then `prisma generate`, then `tsc -p tsconfig.build.json`, then `npm prune --omit=dev`.
  - Runs as user `node`: `node apps/api/dist/src/index.js`.

**Compose services**

| Service | Settings |
|---|---|
| `api` | `DATABASE_URL=postgres://ka_api_svc:dev_api@db:5432/keepalive?sslmode=disable`, `REDIS_URL=redis://redis:6379`, `KA_JWT_SECRET` (a dev value), `KA_ENC_KEYS` (a dev key), `KA_WEB_ORIGIN=http://localhost:5173`, `KA_COOKIE_SECURE=false`, `KA_SSRF_ALLOW_CIDRS=172.30.99.0/24`. Networks `default` and `targets`; port `3000:3000` |
| `scheduler-a`, `scheduler-b` | `DATABASE_URL` as `ka_scheduler_svc` (password `dev_scheduler`) `…&application_name=scheduler-a`, `REDIS_URL`, the same `KA_ENC_KEYS`, `KA_PROBES=fra=http://probe-fra:8081,iad=http://probe-iad:8081,sin=http://probe-sin:8081`, `KA_PROBE_SECRETS` (dev values), `KA_TICK=5s` |
| `evaluator-a`, `evaluator-b` | `DATABASE_URL` as `ka_evaluator_svc` (password `dev_evaluator`) `…&application_name=evaluator-a`, `REDIS_URL` |
| `probe-fra`, `probe-iad`, `probe-sin` | `--http :8081 --region <code>`, `KA_PROBE_SECRET` (the matching dev value), `KA_PROBE_ALLOW_CIDRS=172.30.99.0/24`. Networks `default` and `targets` |
| `target` | `nginx:alpine`, on network `targets` only (subnet `172.30.99.0/24`). The allow list opens only this subnet, so the probes still can't reach `db` or `redis` |

- [ ] **Step 1: Write the Dockerfiles, `.dockerignore` and the compose services**

- [ ] **Step 2: Start the stack**

Run: `npm run dev:stack && docker compose -f infra/compose/docker-compose.dev.yml ps --format '{{.Service}} {{.State}}'`
Expected: 9 stack services `running`, plus `db` and `redis`.

- [ ] **Step 3: Do one round trip by hand**
  - With curl: register, create a monitor for `http://target/` (interval 30 s), wait 10 s, then `GET /api/v2/monitors/:id`.
  - Expected: `latest` has `fra`, `iad` and `sin`, each with `dnsMs`, `connectMs`, `ttfbMs` and `totalMs`. `curl localhost:3000/healthz` returns 200.
  - Also check `docker inspect --format '{{.Config.User}}'` on a Go container: it shows `nonroot`.

- [ ] **Step 4: Commit**

```bash
git add infra .dockerignore package.json README.md
git commit -m "feat(infra): run the whole pipeline locally with three probe regions"
```

---

### Task 12: End-to-end test, CI job, milestone check

**Files:**
- Create: `tests/e2e/{pipeline.test.ts,stack.ts,vitest.config.ts}` (test timeout 10 min).
- Modify:
  - Root `package.json`: script `test:e2e` (`vitest run --config tests/e2e/vitest.config.ts`); devDependencies `vitest`, `pg`, `@types/pg`.
  - `.github/workflows/ci.yml`: new job `e2e`.

**Interfaces:**
- Consumes: the running stack (Task 11) and the API (Tasks 8–10).
- Produces the helpers in `stack.ts`:
  - `api(path, init)`: fetch with a cookie jar.
  - `leader("scheduler" | "evaluator")`: runs `SELECT a.application_name FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE l.locktype = 'advisory' AND l.objid = $1 AND l.granted`, with key 7201001 or 7201002.
  - `compose(...args)`: runs `docker compose -f infra/compose/docker-compose.dev.yml …`.
  - `liveEvents(monitorId)`: fetch plus an SSE parser.
  - `closedRounds(monitorId)`.

- [ ] **Step 1: Write `tests/e2e/pipeline.test.ts`.** It is one `describe` whose steps run in order:
  1. Register, then create a monitor for `http://target/` with interval 30 s and regions `fra`, `iad`, `sin`.
  2. **Fast lane:** within 15 s there is a closed round, UP, with reporting 3. `GET /:id` returns `latest` for 3 regions, each with dns, connect, ttfb and total, and no tls. That's the phase waterfall.
  3. **Live updates:** with SSE open, a `live` event for the monitor arrives within 45 s, with verdict UP and 3 region chips.
  4. **Failover:** for `scheduler`, then for `evaluator`:
     - `L = leader()`, then `compose("kill", L)`.
     - Poll `leader()` every 100 ms. The other replica must hold the lock **within 5 s**.
     - `compose("start", L)`, then wait until two more rounds have closed.
  5. **No lost results:** take the closed rounds from the second round onwards (the first was the fast lane, off the grid), sorted. Consecutive `scheduledAt` values must differ by exactly 30 s, and every round must be UP with reporting 3.

- [ ] **Step 2: Run it against the stack**

Run: `npm run dev:stack && npm run test:e2e`
Expected: PASS in about 4 minutes. If step 5 finds a gap, look at D8 (scheduler) or D2 (evaluator) first.

- [ ] **Step 3: Add the CI job `e2e`**
  - Runs on pull requests only, with a 30-minute timeout.
  - Steps: checkout, setup-node, `npm ci`, `npm run dev:stack`, `npm run test:e2e`.
  - On failure, it prints `docker compose … logs`.

- [ ] **Step 4: Commit**

```bash
git add tests/e2e package.json package-lock.json .github/workflows/ci.yml
git commit -m "test(e2e): prove the pipeline end to end, including leader failover"
```

---

## Milestone check (M2 "done when")

Run from a fresh clone:

```bash
npm ci && npm run infra:reset; npm run infra:up \
  && npm run test:go -- -race \
  && npm run test:unit -w @keepalive/api && npm run test:integration -w @keepalive/api \
  && npm run proto && git diff --exit-code -- pkg/kapb apps/api/src/gen \
  && npm run dev:stack && npm run test:e2e
```

Expected:
- Every Go and TypeScript test passes, and generated code is unchanged.
- The end-to-end test shows checks flowing scheduler → probe → stream → evaluator → TimescaleDB → SSE.
- Each leader is replaced in under 5 s, with no gap in the rounds.
- The API returns the phase waterfall.
- CI is green on the PR (`node`, `go`, `proto`, `e2e`).

Then:
- Open the PR into `v2`, with a body that has no attribution lines.
- Give the plain-language walkthrough of what was built.
