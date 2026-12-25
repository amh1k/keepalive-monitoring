package evaluator

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
	"github.com/amh1k/keepalive-monitoring/pkg/telemetry/telemetrytest"
)

const detMon = "6f1c1d1e-0000-4000-8000-000000000001"

var demoConfig = MonitorConfig{UserID: "u", FailureThreshold: 2, RecoveryThreshold: 2, Type: "HTTP",
	Target: "https://example.com", IntervalS: 60, IsDemo: true}

func TestParseDetection(t *testing.T) {
	for in, want := range map[string]DetectionMode{"": DetectionOff, "off": DetectionOff, "shadow": DetectionShadow, "on": DetectionOn} {
		if got, err := ParseDetection(in); err != nil || got != want {
			t.Errorf("%q: %q, %v", in, got, err)
		}
	}
	for _, in := range []string{"true", "ON", "shadow "} {
		if _, err := ParseDetection(in); err == nil {
			t.Errorf("%q was accepted", in)
		}
	}
	if s := NewService(Config{}, nil, nil, nil, nil); s.cfg.Detection != DetectionOff {
		t.Errorf("default %q", s.cfg.Detection)
	}
}

// probeVote is a good check from one city. Its first byte takes 80 % of the time.
func probeVote(mon, region string, at int64, ms int32) *kapb.ResultEntry {
	e := streamVote(mon, at, region, true)
	e.Result.Timings = &kapb.Timings{TotalMs: ptr(ms), TtfbMs: ptr(ms * 4 / 5)}
	return e
}

func probeRound(mon string, at int64, ms int32) []*kapb.ResultEntry {
	return []*kapb.ResultEntry{probeVote(mon, "fra", at, ms), probeVote(mon, "iad", at, ms), probeVote(mon, "sin", at, ms)}
}

// detTx answers a detection's statements without a database.
type detTx struct {
	pgx.Tx
	sql     []string
	medians []float64
	findErr error
	execErr map[string]error // by the first word
	lookup  error            // of the deploy lookup
}

type noRows struct{ pgx.Rows }

func (noRows) Next() bool { return false }
func (noRows) Close()     {}
func (noRows) Err() error { return nil }

func (f *detTx) Exec(_ context.Context, sql string, _ ...any) (pgconn.CommandTag, error) {
	f.sql = append(f.sql, strings.Join(strings.Fields(sql), " "))
	return pgconn.CommandTag{}, f.execErr[strings.Fields(sql)[0]]
}

func (f *detTx) Query(_ context.Context, sql string, _ ...any) (pgx.Rows, error) {
	f.sql = append(f.sql, strings.Join(strings.Fields(sql), " "))
	return noRows{}, nil
}

func (f *detTx) QueryRow(_ context.Context, sql string, _ ...any) pgx.Row {
	if strings.Contains(sql, "min(c.started_at)") || strings.Contains(sql, "JOIN deploys") {
		f.sql = append(f.sql, "deploy lookup")
		return fakeRow(func(...any) error {
			if f.lookup == nil && strings.Contains(sql, "JOIN deploys") {
				return pgx.ErrNoRows
			}
			return f.lookup
		})
	}
	f.sql = append(f.sql, "medians")
	return fakeRow(func(dest ...any) error {
		if f.findErr != nil {
			return f.findErr
		}
		*dest[0].(*[]float64) = f.medians
		return nil
	})
}

func (f *detTx) writes(prefix string) (n int) {
	for _, s := range f.sql {
		if strings.HasPrefix(s, prefix) {
			n++
		}
	}
	return n
}

// detSim runs batches of one monitor through a detection as attempt and Commit do.
type detSim struct {
	t    *testing.T
	mode DetectionMode
	cfg  MonitorConfig
	live map[string]*latencyState
	tx   *detTx
	log  lockedBuffer
}

func newDetSim(t *testing.T, mode DetectionMode, cfg MonitorConfig) *detSim {
	return &detSim{t: t, mode: mode, cfg: cfg, live: map[string]*latencyState{}, tx: &detTx{}}
}

func (s *detSim) results(entries ...*kapb.ResultEntry) (out []StoredResult) {
	for _, pb := range entries {
		e := fromStream(s.t, pb)
		out = append(out, StoredResult{Entry: e, Late: e.ReceivedAtMs > e.DeadlineMs})
	}
	return out
}

// try scores and learns; the rows named in stored ("fra@<ms>") were in the table before.
func (s *detSim) try(stored []string, entries ...*kapb.ResultEntry) (*detection, []StoredResult) {
	s.t.Helper()
	rs := s.results(entries...)
	d := newDetection(s.mode, rs, s.live, func(id string) (MonitorConfig, bool) { return s.cfg, id == detMon })
	var fresh []StoredResult
	seen := map[resultKey]bool{}
	for _, sr := range rs {
		k := resultKey{keyOf(sr.Entry), sr.Entry.Result.GetRegion()}
		if !seen[k] && !slices.Contains(stored, fmt.Sprintf("%s@%d", k.Region, k.ScheduledAtMs)) {
			fresh = append(fresh, sr)
		}
		seen[k] = true
	}
	log := slog.New(slog.NewJSONHandler(&s.log, nil))
	if _, err := d.commit(context.Background(), s.tx, fresh, newDeployLookup(log), log); err != nil {
		s.t.Fatal(err)
	}
	return d, fresh
}

func (s *detSim) batch(entries ...*kapb.ResultEntry) (*detection, []StoredResult) {
	s.t.Helper()
	d, fresh := s.try(nil, entries...)
	d.keep(s.live)
	return d, fresh
}

func (s *detSim) rounds(from, n int, ms int32) (confirmed []slowdown) {
	s.t.Helper()
	for i := range n {
		d, _ := s.batch(probeRound(detMon, simAt(from+i), ms)...)
		confirmed = append(confirmed, d.confirmed...)
	}
	return confirmed
}

func (s *detSim) models() Models {
	if st := s.live[detMon]; st != nil {
		return st.models
	}
	return nil
}

func TestDetectionFindsADemoSlowdown(t *testing.T) {
	s := newDetSim(t, DetectionOn, demoConfig)
	if got := s.rounds(0, 5, 120); len(got) != 0 {
		t.Fatalf("confirmed %v while everything is normal", got)
	}
	got := s.rounds(5, 7, 1620)
	if len(got) != 3 {
		t.Fatalf("%d confirmed, want one for each city", len(got))
	}
	for _, c := range got {
		if c.MonitorID != detMon || c.Cities != 3 || c.ChangepointMs != simAt(4) || c.BeforeMs < 115 || c.BeforeMs > 130 || c.AfterMs != 1620 {
			t.Errorf("%+v", c)
		}
	}
	if n := s.tx.writes("INSERT INTO regressions"); n != 1 {
		t.Errorf("%d inserts, want one for the batch that confirmed them", n)
	}
	if n := s.tx.writes("medians"); n != 0 {
		t.Errorf("%d same-hour queries for a demo monitor", n)
	}
	if n := s.tx.writes("deploy lookup"); n != 2 { // the first slow check, then the deploy
		t.Errorf("%d deploy queries, want 2: only the batch that confirmed asks", n)
	}
}

func TestFailedDeployLookupKeepsTheSlowdown(t *testing.T) {
	s := newDetSim(t, DetectionOn, demoConfig)
	s.tx.lookup = &pgconn.PgError{Code: "57014", Message: "secret"}
	s.rounds(0, 5, 120)
	if got := s.rounds(5, 7, 1620); len(got) != 3 || got[0].Deploy != nil {
		t.Fatalf("confirmed %+v", got)
	}
	if n := s.tx.writes("INSERT INTO regressions"); n != 1 {
		t.Errorf("%d inserts, want 1", n)
	}
	if s.tx.writes("SAVEPOINT find_deploy") != 1 || s.tx.writes("ROLLBACK TO SAVEPOINT find_deploy") != 1 {
		t.Errorf("statements %q", s.tx.sql)
	}
	logged := s.log.lines(t, "deploy lookup failed, slowdown is stored without it")
	if len(logged) != 1 || logged[0]["reason"] != "SQLSTATE 57014" || strings.Contains(string(s.log.b), "secret") {
		t.Errorf("log %s", s.log.b)
	}
}

func TestShadowDetectionOnlyReads(t *testing.T) {
	s := newDetSim(t, DetectionShadow, demoConfig)
	s.rounds(0, 5, 120)
	var confirmed int
	for i := range 7 {
		d, fresh := s.batch(probeRound(detMon, simAt(5+i), 1620)...)
		confirmed += len(d.confirmed)
		for _, sr := range fresh {
			if sr.IsAnomaly || sr.IsColdStart {
				t.Fatal("a flag was set")
			}
		}
	}
	if confirmed != 3 {
		t.Fatalf("%d confirmed, want 3: shadow finds the same", confirmed)
	}
	if len(s.tx.sql) != 0 {
		t.Fatalf("statements %q", s.tx.sql)
	}
	// The same-hour query runs, since without it shadow would count what "on" wouldn't.
	cfg := demoConfig
	cfg.IsDemo = false
	s = newDetSim(t, DetectionShadow, cfg)
	s.tx.medians = []float64{120, 125}
	s.rounds(0, 60, 120)
	if n := len(s.rounds(60, 20, 1620)); n != 3 || s.tx.writes("medians") != 3 || s.tx.writes("INSERT")+s.tx.writes("UPDATE") != 0 {
		t.Fatalf("%d confirmed, statements %q", n, s.tx.sql)
	}
}

func TestLateAndUnhealthyIgnored(t *testing.T) {
	with := func(f func(*kapb.ResultEntry)) *kapb.ResultEntry {
		e := probeVote(detMon, "fra", simAt(1), 150)
		f(e)
		return e
	}
	change := func(f func(*MonitorConfig)) MonitorConfig { c := demoConfig; f(&c); return c }
	for name, c := range map[string]struct {
		cfg   MonitorConfig
		entry *kapb.ResultEntry
		want  bool
	}{
		"good":              {demoConfig, with(func(*kapb.ResultEntry) {}), true},
		"keyword":           {change(func(c *MonitorConfig) { c.Type = "KEYWORD" }), with(func(*kapb.ResultEntry) {}), true},
		"late":              {demoConfig, with(func(e *kapb.ResultEntry) { e.ReceivedAtMs = e.DeadlineMs + 1 }), false},
		"unhealthy probe":   {demoConfig, with(func(e *kapb.ResultEntry) { e.ProbeHealth = kapb.ProbeHealth_PROBE_HEALTH_UNHEALTHY }), false},
		"failed":            {demoConfig, with(func(e *kapb.ResultEntry) { e.Result.Ok = false }), false},
		"no time":           {demoConfig, with(func(e *kapb.ResultEntry) { e.Result.Timings = nil }), false},
		"probe unavailable": {demoConfig, with(func(e *kapb.ResultEntry) { e.Source = kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE }), false},
		"cron job":          {change(func(c *MonitorConfig) { c.Type = "HEARTBEAT" }), hbPing(detMon, simAt(1)), false},
		"port":              {change(func(c *MonitorConfig) { c.Type = "TCP" }), with(func(*kapb.ResultEntry) {}), false},
		"certificate":       {change(func(c *MonitorConfig) { c.Type = "TLS" }), with(func(*kapb.ResultEntry) {}), false},
		"paused":            {change(func(c *MonitorConfig) { c.Paused = true }), with(func(*kapb.ResultEntry) {}), false},
		"unknown monitor": {demoConfig, with(func(e *kapb.ResultEntry) {
			e.Result.MonitorId = "6f1c1d1e-0000-4000-8000-000000000002"
		}), false},
	} {
		s := newDetSim(t, DetectionOn, c.cfg)
		s.batch(c.entry)
		if got := len(s.live) == 1 && s.models()["fra"] != nil && s.models()["fra"].N == 1; got != c.want || (!c.want && len(s.live) != 0) {
			t.Errorf("%s: counted %v, want %v (%d monitors kept)", name, got, c.want, len(s.live))
		}
	}
}

// The rule for repeated results: every check is scored before the insert, but the models that are
// kept learned only from rows this commit inserted.
func TestStoredResultsAreNotLearned(t *testing.T) {
	build := func() *detSim {
		s := newDetSim(t, DetectionOn, demoConfig)
		s.rounds(0, 30, 120)
		return s
	}
	key := func(region string, i int) string { return fmt.Sprintf("%s@%d", region, simAt(i)) }
	next := append(probeRound(detMon, simAt(30), 130), probeRound(detMon, simAt(31), 140)...)

	// The whole batch was stored before, for example by the previous leader.
	s := build()
	before := s.live[detMon].clone()
	d, _ := s.try([]string{key("fra", 30), key("iad", 30), key("sin", 30), key("fra", 31), key("iad", 31), key("sin", 31)}, next...)
	d.keep(s.live)
	if !reflect.DeepEqual(s.models(), before.models) || !reflect.DeepEqual(s.live[detMon].cold, before.cold) {
		t.Fatal("stored rows moved the models")
	}

	// A part of it was: the result is the same as if those had never come.
	d, _ = s.try([]string{key("fra", 30), key("iad", 31)}, next...)
	d.keep(s.live)
	want := build()
	want.batch(next[1], next[2], next[3], next[5])
	if !reflect.DeepEqual(s.models(), want.models()) {
		t.Fatal("the models differ from ones that saw only the new rows")
	}

	// And a batch that was learned changes nothing the second time.
	s = build()
	s.batch(next...)
	again := s.live[detMon].clone()
	s.batch(next...)
	if !reflect.DeepEqual(s.models(), again.models) {
		t.Fatal("a replayed batch moved the models")
	}
}

func TestOnlyTheFirstOfTwoEqualKeysCounts(t *testing.T) {
	s := newDetSim(t, DetectionOn, demoConfig)
	bad := probeVote(detMon, "fra", simAt(1), 150)
	bad.ProbeHealth = kapb.ProbeHealth_PROBE_HEALTH_UNHEALTHY
	// The first one is the row that is stored, so the second isn't a stored check.
	if s.batch(bad, probeVote(detMon, "fra", simAt(1), 150)); len(s.live) != 0 {
		t.Fatal("learned from a result that isn't stored")
	}
}

func TestDiscardedAttemptChangesNothing(t *testing.T) {
	s := newDetSim(t, DetectionOn, demoConfig)
	s.rounds(0, 5, 120)
	s.rounds(5, 3, 1620)
	before := s.live[detMon].clone()
	for range 3 { // three failed commits: keep isn't called
		for i := range 4 {
			s.try(nil, probeRound(detMon, simAt(8+i), 1620)...)
		}
	}
	if !reflect.DeepEqual(s.live[detMon], before) {
		t.Fatal("an attempt that wasn't committed changed the live state")
	}
}

func TestBatchOutOfOrderIsReadByTime(t *testing.T) {
	a, b := newDetSim(t, DetectionOn, demoConfig), newDetSim(t, DetectionOn, demoConfig)
	r1, r2 := probeRound(detMon, simAt(1), 120), probeRound(detMon, simAt(2), 140)
	a.batch(append(slices.Clone(r2), r1...)...)
	b.batch(append(slices.Clone(r1), r2...)...)
	if a.models()["fra"].N != 2 || !reflect.DeepEqual(a.models(), b.models()) {
		t.Fatal("the order inside a batch matters")
	}
}

func TestTargetChangeResets(t *testing.T) {
	s := newDetSim(t, DetectionOn, demoConfig)
	s.rounds(0, 30, 120)
	s.live[detMon].waiting = []Candidate{{Region: "fra", DetectedMs: simAt(29)}}
	s.cfg.Target = "https://other.example.com"
	s.rounds(30, 1, 900)
	st := s.live[detMon]
	for region, m := range st.models {
		if m.N != 1 || m.SlowN != 1 || m.Target != targetHash(s.cfg.Target) || m.LastAtMs != simAt(30) {
			t.Errorf("%s: %+v", region, m)
		}
	}
	if len(st.waiting) != 0 {
		t.Error("a slowdown of the old target still waits for a second city")
	}
}

func TestSameHourFailureDropsTheCandidate(t *testing.T) {
	cfg := demoConfig
	cfg.IsDemo = false
	for name, c := range map[string]struct {
		medians []float64
		err     error
		want    int
	}{
		"two normal days":   {[]float64{120, 125}, nil, 3},
		"one day":           {[]float64{120}, nil, 0},
		"slow at this hour": {[]float64{120, 1500}, nil, 0},
		"query failed":      {nil, &pgconn.PgError{Code: "57014", Message: "secret"}, 0},
	} {
		s := newDetSim(t, DetectionOn, cfg)
		s.tx.medians, s.tx.findErr = c.medians, c.err
		s.rounds(0, 60, 120)
		if got := s.rounds(60, 20, 1620); len(got) != c.want {
			t.Errorf("%s: %d confirmed, want %d", name, len(got), c.want)
		}
		if n := s.tx.writes("medians"); n != 3 {
			t.Errorf("%s: %d queries, want one for each city", name, n)
		}
		if open, end := s.tx.writes("SAVEPOINT same_hour; SET LOCAL statement_timeout = "),
			s.tx.writes("ROLLBACK TO SAVEPOINT same_hour; RELEASE SAVEPOINT same_hour"); open != 3 || end != 3 {
			t.Errorf("%s: %d savepoints, %d ended", name, open, end)
		}
		if n := len(s.log.lines(t, "same-hour lookup failed, slowdown dropped")); (n == 3) != (c.err != nil) {
			t.Errorf("%s: %d warnings", name, n)
		}
		if strings.Contains(string(s.log.b), "secret") {
			t.Errorf("%s: the log has the error's text", name)
		}
	}
	// A transaction that can't go back is unusable: the batch must fail.
	broken := errors.New("conn closed")
	for _, word := range []string{"SAVEPOINT", "ROLLBACK"} {
		l := newHourLookup(slog.New(slog.DiscardHandler))
		if _, err := l.ok(context.Background(), &detTx{execErr: map[string]error{word: broken}}, detMon, Candidate{}); !errors.Is(err, broken) {
			t.Errorf("%s failed: %v", word, err)
		}
	}
	// Without budget nothing is asked, and nothing passes.
	l, tx := newHourLookup(slog.New(slog.DiscardHandler)), &detTx{medians: []float64{1, 1}}
	l.left = 0
	if ok, err := l.ok(context.Background(), tx, detMon, Candidate{AfterMs: 100}); ok || err != nil || len(tx.sql) != 0 {
		t.Errorf("no budget: %v, %v, %q", ok, err, tx.sql)
	}
}

// Two cities find the slowdown in different batches; the waiting list doesn't grow or go stale.
func TestWaitingCandidates(t *testing.T) {
	s := newDetSim(t, DetectionOn, demoConfig)
	s.rounds(0, 5, 120)
	var got []string
	for i := range 20 {
		es := probeRound(detMon, simAt(5+i), 120)
		es[0] = probeVote(detMon, "fra", simAt(5+i), 1620)
		if i >= 6 {
			es[1] = probeVote(detMon, "iad", simAt(5+i), 1620)
		}
		d, _ := s.batch(es...)
		for _, c := range d.confirmed {
			got = append(got, c.Region)
		}
	}
	if !slices.Equal(got, []string{"fra", "iad"}) {
		t.Fatalf("confirmed %q", got)
	}
	if n := len(s.live[detMon].waiting); n != 2 {
		t.Fatalf("%d waiting, want both inside the window", n)
	}
	s.rounds(25, 60, 1620)
	if n := len(s.live[detMon].waiting); n > waitingMax {
		t.Fatalf("%d waiting", n)
	}
	s.rounds(85, 60, 1620)
	if n := len(s.live[detMon].waiting); n != 0 {
		t.Fatalf("%d candidates still wait after an hour of the same speed", n)
	}
}

// A cold start is known one check later, when its row belongs to an earlier batch.
func TestColdStartOfAnEarlierBatch(t *testing.T) {
	cfg := demoConfig
	cfg.MaySleep = true
	for _, mode := range []DetectionMode{DetectionOn, DetectionShadow} {
		s := newDetSim(t, mode, cfg)
		one := func(i int, ms int32) (*detection, []StoredResult) {
			return s.batch(probeVote(detMon, "fra", simAt(i), ms))
		}
		for i := range 10 {
			one(i, 200)
		}
		if d, fresh := one(10, 5000); len(d.cold) != 0 || fresh[0].IsAnomaly {
			t.Fatalf("%s: decided before the next check", mode)
		}
		d, fresh := one(11, 200)
		if len(d.cold) != 1 || d.cold[0].ScheduledAtMs != simAt(10) || fresh[0].IsColdStart {
			t.Fatalf("%s: %+v", mode, d.cold)
		}
		if n := s.tx.writes("UPDATE check_results"); (n == 1) != (mode == DetectionOn) {
			t.Fatalf("%s: %d updates", mode, n)
		}

		// In one batch the live update knows it too.
		_, fresh = s.batch(probeVote(detMon, "fra", simAt(12), 5000), probeVote(detMon, "fra", simAt(13), 200))
		if fresh[0].IsColdStart != (mode == DetectionOn) || fresh[1].IsColdStart {
			t.Fatalf("%s: live flags %v %v", mode, fresh[0].IsColdStart, fresh[1].IsColdStart)
		}

		// It stays slow: the waiting check is judged late. Its row can't be changed any more.
		one(14, 5000)
		if _, fresh = one(15, 5000); len(fresh) != 1 || fresh[0].IsAnomaly != (mode == DetectionOn) {
			t.Fatalf("%s: the second slow check isn't flagged by itself: %+v", mode, fresh)
		}
	}
}

func TestDropModels(t *testing.T) {
	s := NewService(Config{Detection: DetectionShadow}, nil, nil, nil, slog.New(slog.DiscardHandler))
	paused, port := demoConfig, demoConfig
	paused.Paused, port.Type = true, "TCP"
	s.configs = map[string]MonitorConfig{"kept": demoConfig, "paused": paused, "port": port}
	s.latency = map[string]*latencyState{"kept": {}, "paused": {}, "port": {}, "deleted": {}}
	s.dropModels()
	if len(s.latency) != 1 || s.latency["kept"] == nil {
		t.Fatalf("%v", s.latency)
	}
}

func TestDetectionMetrics(t *testing.T) {
	met, collect := newTestMetrics(t)
	s := newDetSim(t, DetectionShadow, demoConfig)
	s.rounds(0, 5, 120)
	for i := range 7 {
		d, _ := s.batch(probeRound(detMon, simAt(5+i), 1620)...)
		met.Detected(d)
	}
	met.Detected(nil)
	met.DetectionModels(12)
	rm := collect()
	for _, region := range regions3 {
		if n := counter(t, rm, "detection_candidates_total", attribute.String("region", region)); n != 1 {
			t.Errorf("%s: %d candidates", region, n)
		}
	}
	if n := counter(t, rm, "detection_confirmed_total"); n != 3 {
		t.Errorf("%d confirmed", n)
	}
	m, ok := telemetrytest.Find(rm, "detection_models")
	if !ok || m.Data.(metricdata.Gauge[int64]).DataPoints[0].Value != 12 {
		t.Errorf("detection_models: %v", m)
	}
	var none *Metrics
	none.Detected(&detection{})
	none.DetectionModels(1)
}

// fullStates returns n monitors with three warm cities, all changed since the last save.
func fullStates(ids []string) map[string]*latencyState {
	r := rand.New(rand.NewPCG(1, 9))
	ms := Models{}
	for _, region := range regions3 {
		m, _ := ms.forTarget(region, targetHash("https://example.com"))
		for i := range 100 {
			m.feed(latencyCheck{AtMs: simAt(i), TotalMs: noisy(r, 200, 0.1), TTFBMs: ptr(noisy(r, 150, 0.1))},
				detectParams{WarmFast: warmFast, WarmSlow: warmSlow, Cities: 3})
		}
	}
	out := make(map[string]*latencyState, len(ids))
	for _, id := range ids {
		out[id] = &latencyState{models: ms.Clone(), cold: coldWatch{}, changed: true}
	}
	return out
}

func benchIDs(n int) []string {
	ids := make([]string, n)
	for i := range ids {
		ids[i] = fmt.Sprintf("6f1c1d1e-0000-4000-8000-%012d", i)
	}
	return ids
}

// What saving costs the leader before Postgres is asked: 1,000 monitors, 3 cities.
func BenchmarkEncodeModels1000(b *testing.B) {
	states := fullStates(benchIDs(1000))
	for b.Loop() {
		if rows, _ := encodeChanged(states); len(rows.ids) != 1000 {
			b.Fatal(len(rows.ids))
		}
	}
}

// What detection adds to a full batch of 500 results.
func BenchmarkDetectionBatch500(b *testing.B) {
	ids := benchIDs(167)
	live := fullStates(ids)
	var rs []StoredResult
	for _, id := range ids {
		for _, pb := range probeRound(id, simAt(100), 200) {
			e, err := FromStream("1-1", pb, "")
			if err != nil {
				b.Fatal(err)
			}
			rs = append(rs, StoredResult{Entry: e})
		}
	}
	cfg := func(string) (MonitorConfig, bool) { return demoConfig, true }
	log := slog.New(slog.DiscardHandler)
	for b.Loop() {
		d := newDetection(DetectionOn, rs, live, cfg)
		if _, err := d.commit(context.Background(), &detTx{}, rs, newDeployLookup(log), log); err != nil {
			b.Fatal(err)
		}
	}
}

// --- database tests ---

// detEnv drives a Service synchronously: no Lead, so nothing else touches its models.
type detEnv struct {
	*testEnv
	s    *Service
	mon  string
	user string
	n    int // stream ID of the next message
}

// newDet returns a service with detection and one demo monitor, which needs only 5 normal checks.
func newDet(t *testing.T, mode DetectionMode) *detEnv {
	t.Helper()
	e := newEnv(t)
	mon, user := e.newMonitor(t, 2)
	e.exec(t, `UPDATE monitors SET is_demo = true WHERE id = $1`, mon)
	d := &detEnv{testEnv: e, mon: mon, user: user}
	d.restart(t, mode)
	return d
}

// restart replaces the service as a failover does.
func (d *detEnv) restart(t *testing.T, mode DetectionMode) {
	t.Helper()
	ctx := context.Background()
	d.s = d.service(ackStream{})
	d.s.cfg.Detection = mode
	if err := d.s.load(ctx, 0); err != nil {
		t.Fatal(err)
	}
	if mode != DetectionOff {
		d.s.loadModels(ctx)
		if d.s.latency == nil {
			t.Fatal("the models weren't loaded")
		}
	}
}

func (d *detEnv) messages(t *testing.T, entries ...*kapb.ResultEntry) (out []redis.XMessage) {
	t.Helper()
	for _, en := range entries {
		fields, err := pipeline.Encode(en, pipeline.NewTraceparent())
		if err != nil {
			t.Fatal(err)
		}
		values := map[string]any{}
		for k, v := range fields {
			if b, ok := v.([]byte); ok {
				v = string(b) // as Redis returns it
			}
			values[k] = v
		}
		d.n++
		out = append(out, redis.XMessage{ID: fmt.Sprintf("%d-0", d.n), Values: values})
	}
	return out
}

func (d *detEnv) process(t *testing.T, entries ...*kapb.ResultEntry) {
	t.Helper()
	d.s.process(context.Background(), d.messages(t, entries...))
}

var detBase = time.Now().Add(-50 * time.Minute).Truncate(time.Second).UnixMilli()

func detAt(i int) int64 { return detBase + int64(i)*60_000 }

func (d *detEnv) rounds(t *testing.T, from, n int, ms int32) {
	t.Helper()
	for i := range n {
		d.process(t, probeRound(d.mon, detAt(from+i), ms)...)
	}
}

func (d *detEnv) models(t *testing.T) Models {
	t.Helper()
	st := d.s.latency[d.mon]
	if st == nil {
		t.Fatal("no models")
	}
	return st.models.Clone()
}

func (d *detEnv) regressions(t *testing.T) int {
	return d.count(t, `SELECT count(*) FROM regressions WHERE monitor_id = $1`, d.mon)
}

func (d *detEnv) flagged(t *testing.T) int {
	return d.count(t, `SELECT count(*) FROM check_results WHERE monitor_id = $1 AND (is_anomaly OR is_cold_start)`, d.mon)
}

func TestShadowWritesNothing(t *testing.T) {
	d := newDet(t, DetectionShadow)
	d.rounds(t, 0, 5, 120)
	d.rounds(t, 5, 7, 1620)
	if r, f := d.regressions(t), d.flagged(t); r != 0 || f != 0 {
		t.Fatalf("shadow wrote %d regressions and %d flags", r, f)
	}
	if n := d.count(t, `SELECT count(*) FROM check_results WHERE monitor_id = $1`, d.mon); n != 36 {
		t.Fatalf("%d results", n)
	}
	if n := len(d.s.latency[d.mon].waiting); n != 3 {
		t.Fatalf("%d candidates found, want 3: this test proves nothing", n)
	}
	// Its models are saved, so a deployment doesn't start the 14 days again.
	d.s.saveModels(context.Background(), saveTimeout)
	if n := d.count(t, `SELECT count(*) FROM monitor_state WHERE monitor_id = $1 AND models_saved_at IS NOT NULL AND ewma ? 'fra'`, d.mon); n != 1 {
		t.Fatal("shadow didn't save the models")
	}
}

func TestDetectionOffDoesNothing(t *testing.T) {
	d := newDet(t, DetectionOff)
	d.rounds(t, 0, 5, 120)
	d.rounds(t, 5, 7, 1620)
	d.s.tickModels(context.Background())
	if d.s.latency != nil || d.regressions(t) != 0 || d.flagged(t) != 0 {
		t.Fatal("detection ran")
	}
	if n := d.count(t, `SELECT count(*) FROM monitor_state WHERE monitor_id = $1 AND models_saved_at IS NULL AND ewma = '{}'`, d.mon); n != 1 {
		t.Fatal("models were saved")
	}
}

func TestAnomalyStoredAtInsert(t *testing.T) {
	d := newDet(t, DetectionOn)
	ctx := context.Background()
	d.rounds(t, 0, 6, 120)
	sub := d.rdb.Subscribe(ctx, pipeline.LiveChannel(d.mon))
	defer sub.Close()
	if _, err := sub.Receive(ctx); err != nil {
		t.Fatal(err)
	}
	es := probeRound(d.mon, detAt(6), 120)
	es[1] = probeVote(d.mon, "iad", detAt(6), 1620)
	es[1].Result.Timings.TtfbMs = ptr(int32(100)) // slow to download: not a cold start
	d.process(t, es...)
	if n := d.count(t, `SELECT count(*) FROM check_results WHERE monitor_id = $1 AND is_anomaly`, d.mon); n != 1 {
		t.Fatalf("%d slow checks", n)
	}
	if n := d.count(t, `SELECT count(*) FROM check_results WHERE monitor_id = $1 AND is_anomaly AND region = 'iad'
		AND total_ms = 1620 AND NOT late AND NOT probe_unhealthy AND scheduled_at = $2`, d.mon, time.UnixMilli(detAt(6))); n != 1 {
		t.Fatal("the flag is on the wrong row, or the columns moved")
	}
	select {
	case m := <-sub.Channel():
		var lu kapb.LiveUpdate
		if err := kapb.UnmarshalJSON([]byte(m.Payload), &lu); err != nil {
			t.Fatal(err)
		}
		for _, r := range lu.GetResults() {
			if r.GetIsAnomaly() != (r.GetResult().GetRegion() == "iad") {
				t.Fatalf("live result %v", r)
			}
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no live update")
	}
}

func TestColdStartMarksTheEarlierRow(t *testing.T) {
	d := newDet(t, DetectionOn)
	d.exec(t, `UPDATE monitors SET may_sleep = true WHERE id = $1`, d.mon)
	d.restart(t, DetectionOn)
	d.rounds(t, 0, 6, 200)
	d.rounds(t, 6, 1, 5000) // every city slow: nobody can say yet
	if n := d.flagged(t); n != 0 {
		t.Fatalf("%d flags before the next check", n)
	}
	d.rounds(t, 7, 1, 200)
	if n := d.count(t, `SELECT count(*) FROM check_results WHERE monitor_id = $1 AND is_cold_start AND scheduled_at = $2`,
		d.mon, time.UnixMilli(detAt(6))); n != 3 || d.flagged(t) != 3 {
		t.Fatalf("%d cold starts on the slow round, %d flags in all; want 3 and 3", n, d.flagged(t))
	}
}

func TestRegressionInsertedOnce(t *testing.T) {
	d := newDet(t, DetectionOn)
	d.rounds(t, 0, 5, 120)
	d.s.saveModels(context.Background(), saveTimeout)
	d.rounds(t, 5, 7, 1620)
	if n := d.count(t, `SELECT count(*) FROM regressions r JOIN monitors m ON m.id = r.monitor_id AND m.user_id = r.user_id
		WHERE r.monitor_id = $1 AND r.changepoint_at = $2 AND r.after_ms = 1620 AND r.before_ms BETWEEN 115 AND 130
		  AND r.detected_at > r.changepoint_at AND r.deploy_id IS NULL`, d.mon, time.UnixMilli(detAt(4))); n != 3 {
		t.Fatalf("%d matching regressions, want one for each city", n)
	}
	// A new leader with the last saved models gets the same entries again.
	d.restart(t, DetectionOn)
	d.rounds(t, 5, 7, 1620)
	if n := d.regressions(t); n != 3 {
		t.Fatalf("%d regressions after a replay", n)
	}
	// The rows are unique even when the detection finds the slowdown again.
	found := []slowdown{{MonitorID: d.mon, Cities: 3, Candidate: Candidate{Region: "fra", ChangepointMs: detAt(4), DetectedMs: detAt(9), BeforeMs: 120, AfterMs: 1620}},
		{MonitorID: d.mon, Cities: 3, Candidate: Candidate{Region: "fra", ChangepointMs: detAt(20), DetectedMs: detAt(25), BeforeMs: 120, AfterMs: 1620}}}
	if err := dbtest.InTx(t, d.pool, func(tx pgx.Tx) error {
		got, err := insertRegressions(context.Background(), tx, found)
		if err == nil && (len(got) != 1 || got[0].ChangepointMs != detAt(20)) {
			t.Errorf("inserted %+v, want only the new one", got)
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

func TestFailedCommitKeepsModels(t *testing.T) {
	d := newDet(t, DetectionOn)
	d.rounds(t, 0, 6, 120)
	other, _ := d.newMonitor(t, 2)
	if err := d.s.load(context.Background(), 0); err != nil { // the service knows the other monitor
		t.Fatal(err)
	}
	d.exec(t, `DELETE FROM monitors WHERE id = $1`, other) // now its state can't be written
	before := d.models(t)

	entries := append(probeRound(d.mon, detAt(6), 150), probeRound(other, detAt(6), 150)...)
	var items []item
	for _, m := range d.messages(t, entries...) {
		e, err := decode(m)
		if err != nil {
			t.Fatal(err)
		}
		items = append(items, item{m, e})
	}
	if _, _, err := d.s.attempt(context.Background(), items); err == nil {
		t.Fatal("the commit was expected to fail")
	}
	if !reflect.DeepEqual(d.models(t), before) {
		t.Fatal("a failed commit changed the models")
	}
	if n := d.count(t, `SELECT count(*) FROM check_results WHERE monitor_id = $1`, d.mon); n != 18 {
		t.Fatalf("%d results, want 18", n)
	}
}

func TestFailedBatchKeepsLiveModels(t *testing.T) {
	d := newDet(t, DetectionOn)
	d.rounds(t, 0, 3, 120)
	d.s.saveModels(context.Background(), saveTimeout)
	d.rounds(t, 3, 3, 120) // newer than the saved ones
	other, _ := d.newMonitor(t, 2)
	if err := d.s.load(context.Background(), 0); err != nil {
		t.Fatal(err)
	}
	d.exec(t, `DELETE FROM monitors WHERE id = $1`, other)
	// The first attempt fails, the rebuild forgets the deleted monitor, the second one works.
	d.process(t, append(probeRound(d.mon, detAt(6), 150), probeRound(other, detAt(6), 150)...)...)
	for region, m := range d.models(t) {
		if m.N != 7 || m.LastAtMs != detAt(6) {
			t.Fatalf("%s: %d checks up to %d, want each of the 7 once", region, m.N, m.LastAtMs)
		}
	}
	if d.s.latency[other] != nil {
		t.Fatal("models for a deleted monitor")
	}
}

func TestModelsSurviveRestart(t *testing.T) {
	d := newDet(t, DetectionOn)
	ctx := context.Background()
	d.rounds(t, 0, 20, 120)
	want := d.models(t)
	d.s.saveModels(ctx, saveTimeout)
	if d.s.latency[d.mon].changed {
		t.Fatal("still marked as changed after the save")
	}
	d.restart(t, DetectionOn)
	if got := d.models(t); !reflect.DeepEqual(got, want) {
		t.Fatalf("loaded %+v, want %+v", got["fra"], want["fra"])
	}

	// Nothing changed, so nothing is written.
	d.exec(t, `UPDATE monitor_state SET models_saved_at = '2020-01-01' WHERE monitor_id = $1`, d.mon)
	d.s.saveModels(ctx, saveTimeout)
	if n := d.count(t, `SELECT count(*) FROM monitor_state WHERE monitor_id = $1 AND models_saved_at = '2020-01-01'`, d.mon); n != 1 {
		t.Fatal("unchanged models were written")
	}

	// A target that changed while nobody led: the models start again.
	d.exec(t, `UPDATE monitors SET target = 'https://other.example.com' WHERE id = $1`, d.mon)
	d.restart(t, DetectionOn)
	d.rounds(t, 20, 1, 900)
	if m := d.models(t)["fra"]; m.N != 1 || m.Target != targetHash("https://other.example.com") {
		t.Fatalf("%+v", m)
	}

	// Deleted between the check and the save.
	d.exec(t, `UPDATE monitors SET deleted_at = now() WHERE id = $1`, d.mon)
	d.s.saveModels(ctx, saveTimeout)
	if n := d.count(t, `SELECT count(*) FROM monitor_state WHERE monitor_id = $1 AND models_saved_at = '2020-01-01'`, d.mon); n != 1 {
		t.Fatal("the models of a deleted monitor were written")
	}
	d.restart(t, DetectionOn)
	if d.s.latency[d.mon] != nil {
		t.Fatal("the models of a deleted monitor were loaded")
	}
}

// The whole path with the real leader loop: saved every so often, and once more when it stops.
func TestLeadSavesModels(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	saved := func(checks int) bool {
		return e.count(t, `SELECT count(*) FROM monitor_state WHERE monitor_id = $1 AND (ewma->'fra'->>'n')::int = $2`, mon, checks) == 1
	}
	start := func(every time.Duration, stopping bool) (stop func()) {
		s := e.service(e.consumer("new"))
		s.cfg.Detection, s.cfg.ModelsEvery = DetectionShadow, every
		s.cfg.Stopping = func() bool { return stopping }
		stop, _ = lead(t, s)
		return stop
	}
	stop := start(100*time.Millisecond, false)
	e.add(t, probeRound(mon, detAt(0), 150)...)
	e.add(t, probeRound(mon, detAt(1), 150)...)
	waitFor(t, "the models saved", func() bool { return saved(2) })
	stop()

	stop = start(time.Hour, true)
	e.add(t, probeRound(mon, detAt(2), 150)...)
	e.waitClosed(t, mon, detAt(2))
	e.waitAcked(t)
	stop()
	if !saved(3) {
		t.Fatal("not saved when the process stopped")
	}

	stop = start(time.Hour, false) // the lock was lost: the next leader owns the row
	e.add(t, probeRound(mon, detAt(3), 150)...)
	e.waitClosed(t, mon, detAt(3))
	e.waitAcked(t)
	stop()
	if !saved(3) {
		t.Fatal("saved after losing the lead")
	}
}

func TestSameHourMedians(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	ctx := context.Background()
	hour := time.Now().UTC().Truncate(time.Hour)
	add := func(at time.Time, region string, ms int) {
		e.exec(t, `INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok, total_ms)
			VALUES ($1::timestamptz, $2::text::uuid, $3, 'PROBE', 'aws:test', $1::timestamptz, $1::timestamptz, true, $4)`, at, mon, region, ms)
	}
	add(hour.Add(-24*time.Hour+10*time.Minute), "fra", 200)
	add(hour.Add(-48*time.Hour+10*time.Minute), "fra", 400)
	add(hour.Add(-24*time.Hour+10*time.Minute), "iad", 9000) // another city
	add(hour.Add(-23*time.Hour+10*time.Minute), "fra", 9000) // another hour
	from, to := hour.Add(-48*time.Hour), hour.Add(-22*time.Hour)
	for _, view := range []string{"latency_1m", "latency_1h"} {
		e.exec(t, `CALL refresh_continuous_aggregate('`+view+`', $1::timestamptz, $2::timestamptz)`, from, to)
	}
	if err := dbtest.InTx(t, e.pool, func(tx pgx.Tx) error {
		got, err := sameHourMedians(ctx, tx, mon, "fra", hour.Add(25*time.Minute).UnixMilli())
		slices.Sort(got)
		if err == nil && (len(got) != 2 || got[0] < 190 || got[0] > 210 || got[1] < 380 || got[1] > 420) {
			t.Errorf("medians %v, want about 200 and 400", got)
		}
		none, err2 := sameHourMedians(ctx, tx, mon, "sin", hour.UnixMilli())
		if len(none) != 0 {
			t.Errorf("medians %v for a city without checks", none)
		}
		return errors.Join(err, err2)
	}); err != nil {
		t.Fatal(err)
	}
}

func TestSameHourQueryFailureDropsCandidate(t *testing.T) {
	d := newDet(t, DetectionOn)
	d.exec(t, `UPDATE monitors SET is_demo = false WHERE id = $1`, d.mon)
	d.restart(t, DetectionOn)
	var buf lockedBuffer
	log := slog.New(slog.NewJSONHandler(&buf, nil))
	c := Candidate{Region: "fra", ChangepointMs: detAt(4), DetectedMs: detAt(9), BeforeMs: 120, AfterMs: 1620}
	// One transaction that is rolled back, so no other test sees the missing grant.
	err := dbtest.InTx(t, d.owner, func(tx pgx.Tx) error {
		ctx := context.Background()
		for _, sql := range []string{`REVOKE SELECT ON latency_1h FROM ka_evaluator`, `SET LOCAL ROLE ka_evaluator`} {
			if _, err := tx.Exec(ctx, sql); err != nil {
				return err
			}
		}
		var before, after string
		if err := tx.QueryRow(ctx, `SHOW statement_timeout`).Scan(&before); err != nil {
			return err
		}
		l := newHourLookup(log)
		for range 2 {
			if ok, err := l.ok(ctx, tx, d.mon, c); ok || err != nil {
				t.Errorf("a failed query passed: %v, %v", ok, err)
			}
		}
		if err := tx.QueryRow(ctx, `SHOW statement_timeout`).Scan(&after); err != nil { // fails if the transaction is broken
			return err
		}
		if before != after {
			t.Errorf("statement_timeout %s, was %s", after, before)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	logged := buf.lines(t, "same-hour lookup failed, slowdown dropped")
	if len(logged) != 2 || logged[0]["reason"] != "SQLSTATE 42501" {
		t.Fatalf("log %v", logged)
	}
	// Through the service, a monitor without two earlier days finds nothing and stores its results.
	d.rounds(t, 0, 5, 120)
	d.s.latency[d.mon].models = Models{}
	for _, region := range regions3 {
		m, _ := d.s.latency[d.mon].models.forTarget(region, targetHash("https://example.com"))
		feedAll(m, 0, warmFast, warmSlow, 3, slices.Repeat([]int32{120}, 70)...)
		m.LastAtMs = detAt(4)
	}
	d.rounds(t, 5, 12, 1620)
	if n := d.count(t, `SELECT count(*) FROM check_results WHERE monitor_id = $1`, d.mon); n != 51 || d.regressions(t) != 0 {
		t.Fatalf("%d results and %d regressions, want 51 and 0", n, d.regressions(t))
	}
	if d.s.latency[d.mon].models["fra"].SlowMean < 7 {
		t.Fatal("no slowdown was found, so this proves nothing")
	}
}

// Saving happens between two batches, so it adds to the time to a verdict once a minute.
func TestSavingAThousandMonitorsIsQuick(t *testing.T) {
	e := newEnv(t)
	_, user := e.newMonitor(t, 2)
	e.exec(t, `INSERT INTO monitors (user_id, type, name, target)
		SELECT $1::text::uuid, 'HTTP', 'site ' || i, 'https://example.com' FROM generate_series(1, 1000) i`, user)
	e.exec(t, `INSERT INTO monitor_state (monitor_id) SELECT id FROM monitors WHERE user_id = $1::text::uuid AND name <> 'site'`, user)
	rows, err := e.owner.Query(context.Background(), `SELECT monitor_id::text FROM monitor_state s JOIN monitors m ON m.id = s.monitor_id
		WHERE m.user_id = $1::text::uuid`, user)
	if err != nil {
		t.Fatal(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil || len(ids) != 1000 {
		t.Fatalf("%d monitors, %v", len(ids), err)
	}
	s := e.service(ackStream{})
	s.cfg.Detection = DetectionShadow
	for i := range 3 {
		s.latency = fullStates(ids)
		start := time.Now()
		s.saveModels(context.Background(), saveTimeout)
		took := time.Since(start)
		t.Logf("save %d: 1,000 monitors with 3 cities in %s", i+1, took)
		if took > time.Second {
			t.Errorf("save %d took %s", i+1, took)
		}
	}
	if n := e.count(t, `SELECT count(*) FROM monitor_state s JOIN monitors m ON m.id = s.monitor_id
		WHERE m.user_id = $1::text::uuid AND s.models_saved_at IS NOT NULL`, user); n != 1000 {
		t.Fatalf("%d saved", n)
	}
	start := time.Now()
	s.loadModels(context.Background())
	t.Logf("loaded %d monitors in %s", len(s.latency), time.Since(start))
	if len(s.latency) < 1000 || len(s.latency[ids[0]].models) != 3 {
		t.Fatal("not all loaded")
	}
}
