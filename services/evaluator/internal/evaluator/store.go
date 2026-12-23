package evaluator

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"net/netip"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/amh1k/keepalive-monitoring/pkg/checks"
	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

// Store is the evaluator's Postgres access (docs/DATABASE.md sections 5.2 and 5.3).
type Store struct {
	Pool *pgxpool.Pool
	Log  *slog.Logger // nil means slog.Default()
}

// StoredResult is a result to store. Late is true when it was received after its round's deadline.
type StoredResult struct {
	Entry       Entry
	Late        bool
	IsAnomaly   bool // unusually slow; set before the insert, only when detection is on
	IsColdStart bool // set by Commit, on fresh results only
}

// Applied is a decided round taken from the Assembler. The round is always closed; for Known
// monitors State is written to monitor_state and Effect opens or resolves an incident.
type Applied struct {
	Round  *Round
	State  MonitorState
	From   Verdict // the verdict before this round; set for Known monitors
	Effect Effect
	Config MonitorConfig
	Known  bool
}

// Batch is everything one batch of stream entries writes.
type Batch struct {
	Results   []StoredResult // INSERT … ON CONFLICT DO NOTHING
	NewRounds []*Round       // INSERT open … ON CONFLICT DO NOTHING
	Applied   []Applied      // close the round; for Known monitors also upsert monitor_state, open/resolve incidents and queue certificate warnings

	Now    time.Time   // decides which certificate warnings are due
	Warned warnedCerts // warnings queued lately; read only

	Detection *detection // nil when detection is off
}

func (b *Batch) empty() bool {
	return len(b.Results) == 0 && len(b.NewRounds) == 0 && len(b.Applied) == 0
}

const monitorColumns = `id, user_id, failure_threshold, recovery_threshold, name, COALESCE(target, ''),
	tls_warn_days, is_demo, type::text, paused_at IS NOT NULL, interval_s, may_sleep, follow_redirects`

func scanConfig(row pgx.Row) (string, MonitorConfig, error) {
	var id string
	var c MonitorConfig
	var fail, rec, warn int16
	err := row.Scan(&id, &c.UserID, &fail, &rec, &c.Name, &c.Target, &warn, &c.IsDemo, &c.Type, &c.Paused, &c.IntervalS, &c.MaySleep, &c.FollowRedirects)
	c.TLSWarnDays = int(warn)
	c.FailureThreshold, c.RecoveryThreshold = int(fail), int(rec)
	return id, c, err
}

// LoadMonitors returns the config of every monitor that is not deleted (paused ones included:
// their in-flight rounds still count).
func (s *Store) LoadMonitors(ctx context.Context) (map[string]MonitorConfig, error) {
	rows, err := s.Pool.Query(ctx, `SELECT `+monitorColumns+` FROM monitors WHERE deleted_at IS NULL`)
	if err != nil {
		return nil, fmt.Errorf("load monitors: %w", err)
	}
	defer rows.Close()
	out := map[string]MonitorConfig{}
	for rows.Next() {
		id, c, err := scanConfig(rows)
		if err != nil {
			return nil, fmt.Errorf("load monitors: %w", err)
		}
		out[id] = c
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("load monitors: %w", err)
	}
	return out, nil
}

// LoadMonitor returns one monitor's config; false when the row is gone or soft-deleted.
func (s *Store) LoadMonitor(ctx context.Context, id string) (MonitorConfig, bool, error) {
	_, c, err := scanConfig(s.Pool.QueryRow(ctx,
		`SELECT `+monitorColumns+` FROM monitors WHERE id = $1::text::uuid AND deleted_at IS NULL`, id))
	if err == pgx.ErrNoRows {
		return MonitorConfig{}, false, nil
	}
	if err != nil {
		return MonitorConfig{}, false, fmt.Errorf("load monitor %s: %w", id, err)
	}
	return c, true, nil
}

type chipJSON struct {
	OK bool   `json:"ok"`
	Ms *int32 `json:"ms,omitempty"`
}

// LoadStates returns every monitor_state row, with whether the monitor has an unresolved incident.
func (s *Store) LoadStates(ctx context.Context) (map[string]MonitorState, error) {
	rows, err := s.Pool.Query(ctx, `
		SELECT s.monitor_id, s.verdict::text, s.verdict_since, s.consecutive_down, s.consecutive_up,
		       s.last_round_at, s.region_status,
		       EXISTS (SELECT 1 FROM incidents i WHERE i.monitor_id = s.monitor_id AND i.status <> 'RESOLVED')
		FROM monitor_state s`)
	if err != nil {
		return nil, fmt.Errorf("load states: %w", err)
	}
	defer rows.Close()
	out := map[string]MonitorState{}
	for rows.Next() {
		var id, verdict string
		var st MonitorState
		var down, up int32
		var last *time.Time
		var regions []byte
		if err := rows.Scan(&id, &verdict, &st.VerdictSince, &down, &up, &last, &regions, &st.OpenIncident); err != nil {
			return nil, fmt.Errorf("load states: %w", err)
		}
		st.Verdict = Verdict(verdict)
		st.ConsecutiveDown, st.ConsecutiveUp = int(down), int(up)
		if last != nil {
			st.LastRoundAt = *last
		}
		chips := map[string]chipJSON{}
		if err := json.Unmarshal(regions, &chips); err != nil {
			return nil, fmt.Errorf("load states: region_status of %s: %w", id, err)
		}
		st.Regions = make(map[string]RegionChip, len(chips))
		for r, c := range chips {
			st.Regions[r] = RegionChip{OK: c.OK, Ms: c.Ms}
		}
		out[id] = st
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("load states: %w", err)
	}
	return out, nil
}

// LoadOpenRounds returns every open round with its stored votes (DATABASE.md 5.3, plus c.source so a
// stored PROBE_UNAVAILABLE row settles its region without voting, D6).
func (s *Store) LoadOpenRounds(ctx context.Context) ([]*Round, error) {
	rows, err := s.Pool.Query(ctx, `
		SELECT r.monitor_id, r.scheduled_at, r.expected_regions, r.quorum, r.dispatched_at, r.deadline_at,
		       c.region, c.source::text, c.ok, c.late, c.probe_unhealthy, c.total_ms, c.error_class, c.started_at
		FROM rounds r
		LEFT JOIN check_results c ON c.monitor_id = r.monitor_id AND c.scheduled_at = r.scheduled_at
		WHERE r.closed_at IS NULL`)
	if err != nil {
		return nil, fmt.Errorf("load open rounds: %w", err)
	}
	defer rows.Close()
	byKey := map[RoundKey]*Round{}
	var out []*Round
	for rows.Next() {
		var (
			mon                   string
			sched, deadline       time.Time
			dispatched            *time.Time
			expected              []string
			quorum                int16
			region, source, class *string
			ok, late, unhealthy   *bool
			total                 *int32
			started               *time.Time
		)
		if err := rows.Scan(&mon, &sched, &expected, &quorum, &dispatched, &deadline,
			&region, &source, &ok, &late, &unhealthy, &total, &class, &started); err != nil {
			return nil, fmt.Errorf("load open rounds: %w", err)
		}
		k := RoundKey{mon, sched.UnixMilli()}
		r := byKey[k]
		if r == nil {
			r = &Round{Key: k, ExpectedRegions: expected, Quorum: int(quorum), DeadlineMs: deadline.UnixMilli(), Settled: map[string]Vote{}}
			if dispatched != nil {
				r.DispatchedAtMs = dispatched.UnixMilli()
			}
			byKey[k] = r
			out = append(out, r)
		}
		if region == nil {
			continue
		}
		v := Vote{Region: *region, OK: *ok, TotalMs: total}
		if class != nil {
			v.ErrorClass = *class
		}
		v.Eligible = votes(sourceFromName(*source)) && !*late && !*unhealthy
		r.Settled[*region] = v
		r.UnjudgedAtMs = unjudgedDeadline(sourceFromName(*source), started.UnixMilli(), k.ScheduledAtMs)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("load open rounds: %w", err)
	}
	return out, nil
}

// ClosedRounds returns which of keys are closed rounds in Postgres, in one query (D7).
func (s *Store) ClosedRounds(ctx context.Context, keys []RoundKey) (map[RoundKey]bool, error) {
	out := map[RoundKey]bool{}
	if len(keys) == 0 {
		return out, nil
	}
	mons := make([]string, len(keys))
	scheds := make([]time.Time, len(keys))
	for i, k := range keys {
		mons[i], scheds[i] = k.MonitorID, time.UnixMilli(k.ScheduledAtMs)
	}
	rows, err := s.Pool.Query(ctx, `
		SELECT r.monitor_id, r.scheduled_at
		FROM rounds r
		JOIN unnest($1::uuid[], $2::timestamptz[]) AS k(monitor_id, scheduled_at)
		  ON r.monitor_id = k.monitor_id AND r.scheduled_at = k.scheduled_at
		WHERE r.closed_at IS NOT NULL`, mons, scheds)
	if err != nil {
		return nil, fmt.Errorf("closed rounds: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var mon string
		var sched time.Time
		if err := rows.Scan(&mon, &sched); err != nil {
			return nil, fmt.Errorf("closed rounds: %w", err)
		}
		out[RoundKey{mon, sched.UnixMilli()}] = true
	}
	return out, rows.Err()
}

// Text limits of check_results.
const (
	maxErrorDetail = 512
	maxShortText   = 128
	unknownError   = "UNKNOWN_ERROR"
)

// normalize makes a result safe to store: text without NUL or invalid UTF-8, within the column
// limits, and an error class on every failure (check_results_error).
func normalize(r *kapb.CheckResult) {
	r.ErrorDetail = checks.Sanitize(r.GetErrorDetail(), maxErrorDetail)
	r.ErrorClass = checks.Sanitize(r.GetErrorClass(), maxShortText)
	r.ProbeId = checks.Sanitize(r.GetProbeId(), maxShortText)
	r.ProbeVersion = checks.Sanitize(r.GetProbeVersion(), maxShortText)
	r.TlsIssuer = checks.CleanIssuer(r.GetTlsIssuer())
	r.TlsHost = checks.ParseCertHost(r.GetTlsHost())
	if !r.GetOk() && r.GetErrorClass() == "" {
		r.ErrorClass = unknownError
	}
	if r.GetOk() {
		r.ErrorClass = ""
	}
}

func nullText(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func msTime(ms int64) *time.Time {
	if ms <= 0 {
		return nil
	}
	t := time.UnixMilli(ms)
	return &t
}

func firstPositive(vs ...int64) int64 {
	for _, v := range vs {
		if v > 0 {
			return v
		}
	}
	return 0
}

const backfillAge = 20 * time.Hour

// Committed is what a successful Commit wrote that the caller acts on.
type Committed struct {
	Fresh  []StoredResult
	Alerts int // outbox rows written by this commit, monitor notices included
	Warned []certWarning

	Regressions []slowdown // inserted by this commit; empty in shadow
}

// Commit writes the batch in one transaction (DATABASE.md 5.2 with D4) and returns the results that
// were new, for live updates, and the number of outbox rows queued. Text fields go through
// checks.Sanitize. Multi-row statements are built from arrays (INSERT … SELECT … FROM unnest(…)),
// never one statement per row.
//
// Every statement is safe to replay. monitor_state, incidents and outbox rows are written only for
// rounds this transaction actually closed, so a replayed batch changes nothing.
func (s *Store) Commit(ctx context.Context, b *Batch) (Committed, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return Committed{}, fmt.Errorf("commit: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	fresh, err := insertResults(ctx, tx, b.Results)
	if err != nil {
		return Committed{}, err
	}
	if err := insertRounds(ctx, tx, b.NewRounds); err != nil {
		return Committed{}, err
	}
	closed, err := closeRounds(ctx, tx, b.Applied)
	if err != nil {
		return Committed{}, err
	}
	if err := queueBackfill(ctx, tx, fresh); err != nil {
		return Committed{}, err
	}
	certs := latestCerts(b.Applied, closed)
	if err := writeStates(ctx, tx, b.Applied, closed, certs); err != nil {
		return Committed{}, err
	}
	deploys := newDeployLookup(s.Log)
	alerts, err := writeIncidents(ctx, tx, b.Applied, closed, deploys)
	if err != nil {
		return Committed{}, err
	}
	notices, warned, err := queueCertWarnings(ctx, tx, certs, b.Now, b.Warned)
	if err != nil {
		return Committed{}, err
	}
	var regressions []slowdown
	if b.Detection != nil {
		if regressions, err = b.Detection.commit(ctx, tx, fresh, deploys, s.Log); err != nil {
			return Committed{}, err
		}
		n, err := queueRegressionNotices(ctx, tx, regressions, fresh, b.Now)
		if err != nil {
			return Committed{}, err
		}
		notices += n
	}
	// Last, so that the API's next ping waits as short as possible for these rows.
	if err := confirmPings(ctx, tx, b.Results); err != nil {
		return Committed{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Committed{}, fmt.Errorf("commit: %w", err)
	}
	return Committed{Fresh: fresh, Alerts: alerts + notices, Warned: warned, Regressions: regressions}, nil
}

// confirmPings records the newest cron job ping of each monitor in the batch as processed. That
// includes pings whose result was stored before: the scheduler publishes a ping again until it is
// confirmed (D103). heartbeats.last_ping_at has whole milliseconds, so the two become equal.
func confirmPings(ctx context.Context, tx pgx.Tx, results []StoredResult) error {
	newest := map[string]int64{}
	for _, sr := range results {
		if sr.Entry.Source == kapb.ResultEntry_SOURCE_HEARTBEAT_PING {
			k := keyOf(sr.Entry)
			newest[k.MonitorID] = max(newest[k.MonitorID], k.ScheduledAtMs)
		}
	}
	if len(newest) == 0 {
		return nil
	}
	mons := slices.Sorted(maps.Keys(newest))
	ats := make([]time.Time, len(mons))
	for i, mon := range mons {
		ats[i] = time.UnixMilli(newest[mon])
	}
	_, err := tx.Exec(ctx, `
		UPDATE heartbeats h SET processed_ping_at = greatest(h.processed_ping_at, u.at) -- greatest ignores NULL
		FROM unnest($1::uuid[], $2::timestamptz[]) AS u(monitor_id, at)
		WHERE h.monitor_id = u.monitor_id`, mons, ats)
	if err != nil {
		return fmt.Errorf("commit: confirm pings: %w", err)
	}
	return nil
}

type resultKey struct {
	RoundKey
	Region string
}

func insertResults(ctx context.Context, tx pgx.Tx, results []StoredResult) ([]StoredResult, error) {
	if len(results) == 0 {
		return nil, nil
	}
	n := len(results)
	var (
		sched, started, received  = make([]time.Time, 0, n), make([]time.Time, 0, n), make([]time.Time, 0, n)
		mon, region, source       = make([]string, 0, n), make([]string, 0, n), make([]string, 0, n)
		probeID                   = make([]string, 0, n)
		probeVersion, class       = make([]*string, 0, n), make([]*string, 0, n)
		detail, ip                = make([]*string, 0, n), make([]*string, 0, n)
		ok, late, unhealthy       = make([]bool, 0, n), make([]bool, 0, n), make([]bool, 0, n)
		anomaly                   = make([]bool, 0, n)
		status                    = make([]*int16, 0, n)
		dns, conn, tls, ttfb, tot = make([]*int32, 0, n), make([]*int32, 0, n), make([]*int32, 0, n), make([]*int32, 0, n), make([]*int32, 0, n)
		tlsNotAfter               = make([]*time.Time, 0, n)
		kept                      = make([]StoredResult, 0, n)
	)
	seen := map[resultKey]bool{}
	for _, sr := range results {
		e := sr.Entry
		r := e.Result
		normalize(r)
		k := resultKey{RoundKey{r.GetMonitorId(), r.GetScheduledAtMs()}, r.GetRegion()}
		if seen[k] { // the first entry per region wins, as in the Assembler
			continue
		}
		seen[k] = true
		kept = append(kept, sr)
		sched = append(sched, time.UnixMilli(r.GetScheduledAtMs()))
		mon = append(mon, r.GetMonitorId())
		region = append(region, r.GetRegion())
		source = append(source, sourceName(e.Source))
		probeID = append(probeID, r.GetProbeId())
		probeVersion = append(probeVersion, nullText(r.GetProbeVersion()))
		started = append(started, time.UnixMilli(firstPositive(r.GetStartedAtMs(), e.DispatchedAtMs, r.GetScheduledAtMs())))
		received = append(received, time.UnixMilli(firstPositive(e.ReceivedAtMs, r.GetStartedAtMs(), r.GetScheduledAtMs())))
		ok = append(ok, r.GetOk())
		var sc *int16
		if c := r.GetStatusCode(); c > 0 && c <= 32767 {
			v := int16(c)
			sc = &v
		}
		status = append(status, sc)
		class = append(class, nullText(r.GetErrorClass()))
		detail = append(detail, nullText(r.GetErrorDetail()))
		t := r.GetTimings()
		var d, c, tl, tf, to *int32
		if t != nil {
			d, c, tl, tf, to = t.DnsMs, t.ConnectMs, t.TlsMs, t.TtfbMs, t.TotalMs
		}
		dns, conn, tls, ttfb, tot = append(dns, d), append(conn, c), append(tls, tl), append(ttfb, tf), append(tot, to)
		var addr *string
		if a, err := netip.ParseAddr(r.GetResolvedIp()); err == nil {
			s := a.String()
			addr = &s
		}
		ip = append(ip, addr)
		var na *time.Time
		if r.TlsNotAfterMs != nil {
			v := time.UnixMilli(r.GetTlsNotAfterMs())
			na = &v
		}
		tlsNotAfter = append(tlsNotAfter, na)
		late = append(late, sr.Late)
		unhealthy = append(unhealthy, e.Unhealthy)
		anomaly = append(anomaly, sr.IsAnomaly)
	}
	rows, err := tx.Query(ctx, `
		INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, probe_version, started_at,
		                           received_at, ok, status_code, error_class, error_detail, dns_ms, connect_ms, tls_ms,
		                           ttfb_ms, total_ms, resolved_ip, tls_not_after, late, probe_unhealthy, is_anomaly)
		SELECT u.scheduled_at, u.monitor_id, u.region, u.source::result_source, u.probe_id, u.probe_version, u.started_at,
		       u.received_at, u.ok, u.status_code, u.error_class, u.error_detail, u.dns_ms, u.connect_ms, u.tls_ms,
		       u.ttfb_ms, u.total_ms, u.resolved_ip::inet, u.tls_not_after, u.late, u.probe_unhealthy, u.is_anomaly
		FROM unnest($1::timestamptz[], $2::uuid[], $3::text[], $4::text[], $5::text[], $6::text[], $7::timestamptz[],
		            $8::timestamptz[], $9::bool[], $10::int2[], $11::text[], $12::text[], $13::int4[], $14::int4[],
		            $15::int4[], $16::int4[], $17::int4[], $18::text[], $19::timestamptz[], $20::bool[], $21::bool[],
		            $22::bool[])
		  AS u(scheduled_at, monitor_id, region, source, probe_id, probe_version, started_at, received_at, ok,
		       status_code, error_class, error_detail, dns_ms, connect_ms, tls_ms, ttfb_ms, total_ms, resolved_ip,
		       tls_not_after, late, probe_unhealthy, is_anomaly)
		ON CONFLICT (monitor_id, scheduled_at, region) DO NOTHING
		RETURNING monitor_id, scheduled_at, region`,
		sched, mon, region, source, probeID, probeVersion, started, received, ok, status, class, detail,
		dns, conn, tls, ttfb, tot, ip, tlsNotAfter, late, unhealthy, anomaly)
	if err != nil {
		return nil, fmt.Errorf("commit: insert results: %w", err)
	}
	defer rows.Close()
	inserted := map[resultKey]bool{}
	for rows.Next() {
		var k resultKey
		var at time.Time
		if err := rows.Scan(&k.MonitorID, &at, &k.Region); err != nil {
			return nil, fmt.Errorf("commit: insert results: %w", err)
		}
		k.ScheduledAtMs = at.UnixMilli()
		inserted[k] = true
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("commit: insert results: %w", err)
	}
	var fresh []StoredResult
	for _, sr := range kept {
		r := sr.Entry.Result
		if inserted[resultKey{RoundKey{r.GetMonitorId(), r.GetScheduledAtMs()}, r.GetRegion()}] {
			fresh = append(fresh, sr)
		}
	}
	return fresh, nil
}

func insertRounds(ctx context.Context, tx pgx.Tx, rounds []*Round) error {
	if len(rounds) == 0 {
		return nil
	}
	n := len(rounds)
	mon, sched, deadline := make([]string, n), make([]time.Time, n), make([]time.Time, n)
	expected, quorum, dispatched := make([]string, n), make([]int16, n), make([]*time.Time, n)
	for i, r := range rounds {
		mon[i], sched[i], deadline[i] = r.Key.MonitorID, time.UnixMilli(r.Key.ScheduledAtMs), time.UnixMilli(r.DeadlineMs)
		// text[] can't be a row of a 2-D array of varying length, so each set travels as a text array literal
		lit, err := pgTextArray(r.ExpectedRegions)
		if err != nil {
			return err
		}
		expected[i], quorum[i], dispatched[i] = lit, int16(r.Quorum), msTime(r.DispatchedAtMs)
	}
	_, err := tx.Exec(ctx, `
		INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, dispatched_at, deadline_at)
		SELECT u.scheduled_at, u.monitor_id, u.expected::text[], u.quorum, u.dispatched_at, u.deadline_at
		FROM unnest($1::timestamptz[], $2::uuid[], $3::text[], $4::int2[], $5::timestamptz[], $6::timestamptz[])
		  AS u(scheduled_at, monitor_id, expected, quorum, dispatched_at, deadline_at)
		ON CONFLICT (monitor_id, scheduled_at) DO NOTHING`,
		sched, mon, expected, quorum, dispatched, deadline)
	if err != nil {
		return fmt.Errorf("commit: insert rounds: %w", err)
	}
	return nil
}

// pgTextArray renders a Postgres text array literal. Region codes are validated before they get
// here; quoting keeps the literal correct whatever they contain.
func pgTextArray(vs []string) (string, error) {
	b := []byte{'{'}
	for i, v := range vs {
		if i > 0 {
			b = append(b, ',')
		}
		b = append(b, '"')
		for _, c := range []byte(v) {
			if c == 0 {
				return "", fmt.Errorf("NUL in region %q", v)
			}
			if c == '"' || c == '\\' {
				b = append(b, '\\')
			}
			b = append(b, c)
		}
		b = append(b, '"')
	}
	return string(append(b, '}')), nil
}

// closeRounds closes every applied round still open (D4) and returns the ones this call closed.
func closeRounds(ctx context.Context, tx pgx.Tx, applied []Applied) (map[RoundKey]bool, error) {
	closed := map[RoundKey]bool{}
	if len(applied) == 0 {
		return closed, nil
	}
	n := len(applied)
	mon, sched := make([]string, n), make([]time.Time, n)
	verdict, reason := make([]string, n), make([]string, n)
	reporting, failures := make([]int16, n), make([]int16, n)
	for i, a := range applied {
		r := a.Round
		mon[i], sched[i] = r.Key.MonitorID, time.UnixMilli(r.Key.ScheduledAtMs)
		verdict[i], reason[i] = string(r.Verdict), r.Reason
		reporting[i], failures[i] = int16(r.Reporting), int16(r.Failures)
	}
	rows, err := tx.Query(ctx, `
		UPDATE rounds r
		SET verdict = u.verdict::verdict, reporting = u.reporting, failures = u.failures, closed_at = now(),
		    close_reason = u.reason::round_close_reason
		FROM unnest($1::uuid[], $2::timestamptz[], $3::text[], $4::int2[], $5::int2[], $6::text[])
		  AS u(monitor_id, scheduled_at, verdict, reporting, failures, reason)
		WHERE r.monitor_id = u.monitor_id AND r.scheduled_at = u.scheduled_at AND r.closed_at IS NULL
		RETURNING r.monitor_id, r.scheduled_at`,
		mon, sched, verdict, reporting, failures, reason)
	if err != nil {
		return nil, fmt.Errorf("commit: close rounds: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var k string
		var at time.Time
		if err := rows.Scan(&k, &at); err != nil {
			return nil, fmt.Errorf("commit: close rounds: %w", err)
		}
		closed[RoundKey{k, at.UnixMilli()}] = true
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("commit: close rounds: %w", err)
	}
	return closed, nil
}

// queueBackfill records the time range of new results older than 20 hours (5.2 step 2c).
func queueBackfill(ctx context.Context, tx pgx.Tx, fresh []StoredResult) error {
	if len(fresh) == 0 {
		return nil
	}
	lo, hi := fresh[0].Entry.Result.GetScheduledAtMs(), fresh[0].Entry.Result.GetScheduledAtMs()
	for _, sr := range fresh[1:] {
		at := sr.Entry.Result.GetScheduledAtMs()
		lo, hi = min(lo, at), max(hi, at)
	}
	_, err := tx.Exec(ctx, `INSERT INTO cagg_backfill (from_at, to_at) SELECT $1, $2 WHERE $1 < now() - $3::interval`,
		time.UnixMilli(lo), time.UnixMilli(hi).Add(time.Second), backfillAge)
	if err != nil {
		return fmt.Errorf("commit: queue backfill: %w", err)
	}
	return nil
}

// writeStates upserts monitor_state with the last state of each known monitor whose round closed here,
// and its certificate when one of those rounds saw one; otherwise the stored certificate stays.
func writeStates(ctx context.Context, tx pgx.Tx, applied []Applied, closed map[RoundKey]bool, certs []roundCert) error {
	last := map[string]MonitorState{}
	var order []string
	for _, a := range applied {
		if !a.Known || !closed[a.Round.Key] {
			continue
		}
		if _, ok := last[a.Round.Key.MonitorID]; !ok {
			order = append(order, a.Round.Key.MonitorID)
		}
		last[a.Round.Key.MonitorID] = a.State
	}
	if len(order) == 0 {
		return nil
	}
	n := len(order)
	verdict, regions := make([]string, n), make([]string, n)
	since, lastRound := make([]time.Time, n), make([]*time.Time, n)
	down, up := make([]int32, n), make([]int32, n)
	notAfter, issuer := make([]*time.Time, n), make([]*string, n)
	byMonitor := make(map[string]Cert, len(certs))
	for _, c := range certs {
		byMonitor[c.Round.Key.MonitorID] = c.Cert
	}
	for i, mon := range order {
		st := last[mon]
		verdict[i] = string(st.Verdict)
		if verdict[i] == "" {
			verdict[i] = string(Unknown)
		}
		since[i] = st.VerdictSince
		if since[i].IsZero() {
			since[i] = time.Now()
		}
		down[i], up[i] = int32(st.ConsecutiveDown), int32(st.ConsecutiveUp)
		if !st.LastRoundAt.IsZero() {
			lr := st.LastRoundAt
			lastRound[i] = &lr
		}
		chips := make(map[string]chipJSON, len(st.Regions))
		for r, c := range st.Regions {
			chips[r] = chipJSON{OK: c.OK, Ms: c.Ms}
		}
		b, err := json.Marshal(chips)
		if err != nil {
			return fmt.Errorf("commit: region status: %w", err)
		}
		regions[i] = string(b)
		if c, ok := byMonitor[mon]; ok {
			notAfter[i], issuer[i] = &c.NotAfter, nullText(c.Issuer)
		}
	}
	_, err := tx.Exec(ctx, `
		INSERT INTO monitor_state (monitor_id, verdict, verdict_since, consecutive_down, consecutive_up, last_round_at,
		                           region_status, tls_not_after, tls_issuer, updated_at)
		SELECT u.monitor_id, u.verdict::verdict, u.since, u.down, u.up, u.last_round_at, u.regions::jsonb,
		       u.tls_not_after, u.tls_issuer, now()
		FROM unnest($1::uuid[], $2::text[], $3::timestamptz[], $4::int4[], $5::int4[], $6::timestamptz[], $7::text[],
		            $8::timestamptz[], $9::text[])
		  AS u(monitor_id, verdict, since, down, up, last_round_at, regions, tls_not_after, tls_issuer)
		ON CONFLICT (monitor_id) DO UPDATE SET verdict = EXCLUDED.verdict, verdict_since = EXCLUDED.verdict_since,
		  consecutive_down = EXCLUDED.consecutive_down, consecutive_up = EXCLUDED.consecutive_up,
		  last_round_at = EXCLUDED.last_round_at, region_status = EXCLUDED.region_status,
		  tls_not_after = COALESCE(EXCLUDED.tls_not_after, monitor_state.tls_not_after),
		  tls_issuer = CASE WHEN EXCLUDED.tls_not_after IS NULL THEN monitor_state.tls_issuer ELSE EXCLUDED.tls_issuer END,
		  updated_at = now()
		WHERE monitor_state.last_round_at IS NULL OR monitor_state.last_round_at <= EXCLUDED.last_round_at`,
		order, verdict, since, down, up, lastRound, regions, notAfter, issuer)
	if err != nil {
		return fmt.Errorf("commit: monitor state: %w", err)
	}
	return nil
}

// writeIncidents opens and resolves incidents for known monitors whose round closed here, in round
// order, and queues their DOWN and RECOVERED alerts (D49). It returns the outbox rows written.
// Incidents are rare, so these are single-row statements.
func writeIncidents(ctx context.Context, tx pgx.Tx, applied []Applied, closed map[RoundKey]bool, deploys *deployLookup) (int, error) {
	alerts := 0
	for _, a := range applied {
		if !a.Known || !closed[a.Round.Key] {
			continue
		}
		mon, at := a.Round.Key.MonitorID, time.UnixMilli(a.Round.Key.ScheduledAtMs)
		if a.Round.Traceparent == "" { // a round restored after a failover
			a.Round.Traceparent = pipeline.NewTraceparent()
		}
		base := AlertPayload{
			Monitor:         PayloadMonitor{ID: mon, Name: a.Config.Name, Host: hostOf(a.Config.Target)},
			ExpectedRegions: a.Round.ExpectedRegions,
		}
		if o := a.Effect.Open; o != nil {
			regions := o.FailingRegions
			if regions == nil {
				regions = []string{}
			}
			summary := Diagnose(o.ErrorClass, regions, a.Round.ExpectedRegions)
			if a.Round.heartbeat() {
				summary = DiagnoseHeartbeat(o.ErrorClass, at)
			}
			var until time.Time // for the deploy: no limit
			if d := a.Round.UnjudgedAtMs; d > 0 {
				deadline := time.UnixMilli(d)
				summary, until = DiagnoseUnjudged(deadline), deadline.Add(deployAround)
			}
			// Before the insert: the incident and its alerts need the finished summary.
			deploy, since, err := deploys.findUntil(ctx, tx, mon, o.FirstFailureAt, until)
			if err != nil {
				return 0, err
			}
			var deployID *string
			if deploy != nil {
				deployID, summary = &deploy.ID, withDeploy(summary, *deploy, since)
			}
			var id string
			var opened, first time.Time
			err = tx.QueryRow(ctx, `
				INSERT INTO incidents (monitor_id, user_id, first_failure_at, error_class, failing_regions, summary, suspected_deploy_id)
				SELECT $1::text::uuid, $2::text::uuid, least($3::timestamptz, now()), $4, $5, $6, $7::text::uuid
				-- Not for a monitor deleted while this round was in flight: its incidents are gone with it.
				WHERE EXISTS (SELECT 1 FROM monitors WHERE id = $1::text::uuid AND deleted_at IS NULL)
				ON CONFLICT (monitor_id) WHERE status <> 'RESOLVED' DO NOTHING
				RETURNING id, opened_at, first_failure_at`, mon, a.Config.UserID, o.FirstFailureAt, nullText(o.ErrorClass), regions, summary, deployID).
				Scan(&id, &opened, &first)
			if err != nil && err != pgx.ErrNoRows {
				return 0, fmt.Errorf("commit: open incident: %w", err)
			}
			if err == nil {
				data, _ := json.Marshal(map[string]any{"error_class": o.ErrorClass, "failing_regions": regions})
				if _, err := tx.Exec(ctx, `INSERT INTO incident_events (incident_id, kind, data) VALUES ($1::text::uuid, 'OPENED', $2::jsonb)`,
					id, string(data)); err != nil {
					return 0, fmt.Errorf("commit: incident event: %w", err)
				}
				if deploy != nil {
					if err := addDeployEvent(ctx, tx, id, *deploy); err != nil {
						return 0, err
					}
				}
				p := base
				p.Event, p.IncidentID, p.ErrorClass = "DOWN", id, nullText(o.ErrorClass)
				p.FailingRegions, p.Summary, p.FirstFailureAt, p.OpenedAt = regions, summary, first, opened
				n, err := queueAlerts(ctx, tx, mon, a.Config.UserID, id, "DOWN", p, a.Round.Traceparent)
				if err != nil {
					return 0, err
				}
				alerts += n
			}
		}
		if a.Effect.Resolve {
			rows, err := tx.Query(ctx, `
				WITH resolved AS (
				  UPDATE incidents SET status = 'RESOLVED', resolved_at = greatest(now(), opened_at)
				  WHERE monitor_id = $1::text::uuid AND status IN ('OPEN', 'ACKNOWLEDGED')
				  RETURNING id, opened_at, resolved_at, first_failure_at, error_class, failing_regions
				), ev AS (
				  INSERT INTO incident_events (incident_id, kind) SELECT id, 'RESOLVED' FROM resolved
				)
				SELECT id, opened_at, resolved_at, first_failure_at, error_class, failing_regions FROM resolved`, mon)
			if err != nil {
				return 0, fmt.Errorf("commit: resolve incident: %w", err)
			}
			var done []AlertPayload
			for rows.Next() {
				p := base
				var resolved time.Time
				if err := rows.Scan(&p.IncidentID, &p.OpenedAt, &resolved, &p.FirstFailureAt, &p.ErrorClass, &p.FailingRegions); err != nil {
					rows.Close()
					return 0, fmt.Errorf("commit: resolve incident: %w", err)
				}
				p.Event, p.ResolvedAt = "RECOVERED", &resolved
				class := ""
				if p.ErrorClass != nil {
					class = *p.ErrorClass
				}
				p.Summary = RecoveredSummary(p.OpenedAt, resolved, class)
				if a.Round.heartbeat() {
					p.Summary = RecoveredHeartbeat(class, p.FirstFailureAt, at)
				}
				done = append(done, p)
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return 0, fmt.Errorf("commit: resolve incident: %w", err)
			}
			for _, p := range done {
				n, err := queueAlerts(ctx, tx, mon, a.Config.UserID, p.IncidentID, "RECOVERED", p, a.Round.Traceparent)
				if err != nil {
					return 0, err
				}
				alerts += n
			}
		}
	}
	return alerts, nil
}

// LoadModels returns the saved latency models of every monitor they still apply to.
func (s *Store) LoadModels(ctx context.Context) (map[string]Models, error) {
	rows, err := s.Pool.Query(ctx, `
		SELECT s.monitor_id, s.ewma, s.cusum
		FROM monitor_state s JOIN monitors m ON m.id = s.monitor_id
		WHERE s.models_saved_at IS NOT NULL AND m.deleted_at IS NULL AND m.paused_at IS NULL AND m.type IN ('HTTP', 'KEYWORD')`)
	if err != nil {
		return nil, fmt.Errorf("load models: %w", err)
	}
	defer rows.Close()
	out := map[string]Models{}
	for rows.Next() {
		var id string
		var ewma, cusum []byte
		if err := rows.Scan(&id, &ewma, &cusum); err != nil {
			return nil, fmt.Errorf("load models: %w", err)
		}
		if ms := decodeModels(ewma, cusum); len(ms) > 0 {
			out[id] = ms
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("load models: %w", err)
	}
	return out, nil
}

// modelRows are encoded models, one per monitor.
type modelRows struct{ ids, ewma, cusum []string }

// SaveModels writes models in one statement. Each city's model carries the hash of its target, so one
// saved just after the target was edited starts again when it is loaded.
func (s *Store) SaveModels(ctx context.Context, m modelRows) error {
	_, err := s.Pool.Exec(ctx, `
		UPDATE monitor_state s SET ewma = u.ewma::jsonb, cusum = u.cusum::jsonb, models_saved_at = now()
		FROM unnest($1::uuid[], $2::text[], $3::text[]) AS u(monitor_id, ewma, cusum)
		JOIN monitors m ON m.id = u.monitor_id AND m.deleted_at IS NULL
		WHERE s.monitor_id = u.monitor_id`, m.ids, m.ewma, m.cusum)
	if err != nil {
		return fmt.Errorf("save models: %w", err)
	}
	return nil
}

// sameHourMedians returns the city's median latency in the same UTC hour on each of the 7 days before
// atMs that has data.
func sameHourMedians(ctx context.Context, tx pgx.Tx, monitorID, region string, atMs int64) ([]float64, error) {
	hour := time.UnixMilli(atMs).UTC().Truncate(time.Hour)
	buckets := make([]time.Time, 7)
	for i := range buckets {
		buckets[i] = hour.AddDate(0, 0, -(i + 1))
	}
	var out []float64
	// Not as a cached statement: one that failed stays invalid in pgx until the transaction ends.
	err := tx.QueryRow(ctx, `
		SELECT array_agg(approx_percentile(0.5, latency)) FILTER (WHERE latency IS NOT NULL)
		FROM latency_1h
		WHERE monitor_id = $1::uuid AND region = $2::text AND bucket = ANY ($3::timestamptz[])`,
		pgx.QueryExecModeExec, monitorID, region, buckets).Scan(&out)
	if err != nil {
		return nil, fmt.Errorf("same-hour medians: %w", err)
	}
	return out, nil
}

// insertRegressions stores confirmed slowdowns and returns the ones that were new, in their order. The owner is read
// here and not from the config: a guest's monitor can move to a member at any time.
func insertRegressions(ctx context.Context, tx pgx.Tx, found []slowdown) ([]slowdown, error) {
	if len(found) == 0 {
		return nil, nil
	}
	n := len(found)
	mon, region := make([]string, n), make([]string, n)
	changed, detected := make([]time.Time, n), make([]time.Time, n)
	before, after := make([]int32, n), make([]int32, n)
	deploy := make([]*string, n)
	for i, f := range found {
		mon[i], region[i] = f.MonitorID, f.Region
		changed[i], detected[i] = time.UnixMilli(f.ChangepointMs), time.UnixMilli(f.DetectedMs)
		before[i], after[i] = f.BeforeMs, f.AfterMs
		if f.Deploy != nil {
			deploy[i] = &f.Deploy.ID
		}
	}
	rows, err := tx.Query(ctx, `
		INSERT INTO regressions (monitor_id, user_id, region, changepoint_at, detected_at, before_ms, after_ms, deploy_id)
		SELECT m.id, m.user_id, u.region, u.changepoint_at, u.detected_at, u.before_ms, u.after_ms, u.deploy_id::uuid
		FROM unnest($1::uuid[], $2::text[], $3::timestamptz[], $4::timestamptz[], $5::int4[], $6::int4[], $7::text[])
		  AS u(monitor_id, region, changepoint_at, detected_at, before_ms, after_ms, deploy_id)
		JOIN monitors m ON m.id = u.monitor_id AND m.deleted_at IS NULL
		ON CONFLICT (monitor_id, region, changepoint_at) DO NOTHING
		RETURNING monitor_id, region, changepoint_at, user_id`, mon, region, changed, detected, before, after, deploy)
	if err != nil {
		return nil, fmt.Errorf("commit: insert regressions: %w", err)
	}
	defer rows.Close()
	owner := map[resultKey]string{} // of the new rows
	for rows.Next() {
		var k resultKey
		var user string
		var at time.Time
		if err := rows.Scan(&k.MonitorID, &k.Region, &at, &user); err != nil {
			return nil, fmt.Errorf("commit: insert regressions: %w", err)
		}
		k.ScheduledAtMs = at.UnixMilli()
		owner[k] = user
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("commit: insert regressions: %w", err)
	}
	var out []slowdown
	for _, f := range found {
		k := resultKey{RoundKey{f.MonitorID, f.ChangepointMs}, f.Region}
		if user, ok := owner[k]; ok {
			delete(owner, k)
			f.UserID = user
			out = append(out, f)
		}
	}
	return out, nil
}

// markColdStarts sets is_cold_start on rows of this batch or an earlier one. The time limit keeps a
// long backlog from rewriting compressed chunks.
func markColdStarts(ctx context.Context, tx pgx.Tx, keys []resultKey) error {
	if len(keys) == 0 {
		return nil
	}
	n := len(keys)
	mon, sched, region := make([]string, n), make([]time.Time, n), make([]string, n)
	for i, k := range keys {
		mon[i], sched[i], region[i] = k.MonitorID, time.UnixMilli(k.ScheduledAtMs), k.Region
	}
	_, err := tx.Exec(ctx, `
		UPDATE check_results c SET is_cold_start = true
		FROM unnest($1::uuid[], $2::timestamptz[], $3::text[]) AS u(monitor_id, scheduled_at, region)
		WHERE c.monitor_id = u.monitor_id AND c.scheduled_at = u.scheduled_at AND c.region = u.region
		  AND c.scheduled_at > now() - INTERVAL '2 days'`, mon, sched, region)
	if err != nil {
		return fmt.Errorf("commit: mark cold starts: %w", err)
	}
	return nil
}
