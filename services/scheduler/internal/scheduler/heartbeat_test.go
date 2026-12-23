package scheduler

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"google.golang.org/protobuf/proto"
	"pgregory.net/rapid"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

var hbT0 = time.Date(2026, 12, 22, 3, 0, 0, 0, time.UTC)

// minuteJob runs every minute with 30 s grace and pinged at hbT0: its deadlines are hbT0 + 90 s,
// 150 s, 210 s ...
func minuteJob(id string) Heartbeat {
	return Heartbeat{MonitorID: id, PeriodS: 60, GraceS: 30, ArmedAt: hbT0.Add(-time.Hour), LastPingAt: ptr(hbT0),
		LastPingOK: true, PublishedAt: ptr(hbT0), ProcessedAt: ptr(hbT0)}
}

func after(s float64) time.Time { return hbT0.Add(time.Duration(s * float64(time.Second))) }

func TestNextMiss(t *testing.T) {
	armedLater := minuteJob("a")
	armedLater.ArmedAt = after(10)
	waiting := minuteJob("a")
	waiting.LastPingAt = nil
	cronOnly := minuteJob("a")
	cronOnly.PeriodS = 0
	for _, c := range []struct {
		name  string
		h     Heartbeat
		after time.Time
		want  float64 // 0 = none
	}{
		{"long before", minuteJob("a"), after(-5000), 90},
		{"before", minuteJob("a"), after(89.999), 90},
		{"at", minuteJob("a"), after(90), 150},
		{"after", minuteJob("a"), after(90.001), 150},
		{"the third", minuteJob("a"), after(151), 210},
		{"armed after the ping", armedLater, after(0), 100},
		{"no ping yet", waiting, after(0), 0},
		{"no period", cronOnly, after(0), 0},
	} {
		deadline, expected, ok := c.h.NextMiss(c.after)
		if ok != (c.want != 0) {
			t.Errorf("%s: ok %v", c.name, ok)
		}
		if ok && (!deadline.Equal(after(c.want)) || !expected.Equal(after(c.want-30))) {
			t.Errorf("%s: deadline %v expected %v", c.name, deadline, expected)
		}
	}
}

func TestNextMissProperty(t *testing.T) {
	rapid.Check(t, func(rt *rapid.T) {
		us := rapid.Int64Range(1.7e15, 1.8e15)
		ping := time.UnixMicro(us.Draw(rt, "ping"))
		h := Heartbeat{MonitorID: "a", PeriodS: rapid.IntRange(60, 2_592_000).Draw(rt, "period"),
			GraceS: rapid.IntRange(0, 86_400).Draw(rt, "grace"), ArmedAt: time.UnixMicro(us.Draw(rt, "armed")), LastPingAt: &ping}
		at := time.UnixMicro(us.Draw(rt, "after"))
		d, expected, ok := h.NextMiss(at)
		if !ok || !d.After(at) || !expected.Equal(d.Add(-time.Duration(h.GraceS)*time.Second)) {
			rt.Fatalf("after %v: %v %v %v", at, d, expected, ok)
		}
		if d.Nanosecond()%int(time.Millisecond) != 0 {
			rt.Fatalf("%v is not in whole ms: its entry would name another time", d)
		}
		base := max(ping.UnixMilli(), h.ArmedAt.UnixMilli())
		rest := d.UnixMilli() - base - int64(h.GraceS)*1000
		p := int64(h.PeriodS) * 1000
		if rest < p || rest%p != 0 {
			rt.Fatalf("%d ms is not n periods", rest)
		}
		if d.UnixMilli() == ping.UnixMilli() {
			rt.Fatal("a miss has its ping's key")
		}
		if prev := d.Add(-h.Period()); rest > p && prev.After(at) {
			rt.Fatalf("%v is earlier and also after %v", prev, at)
		}
		last, passed := h.lastMiss(at)
		if passed != (rest > p) || passed && !last.Equal(d.Add(-h.Period())) {
			rt.Fatalf("lastMiss %v %v, next %v", last, passed, d)
		}
	})
}

func TestPingEntryShape(t *testing.T) {
	h := minuteJob("m1")
	h.LastRunMs = ptr(int32(4200))
	ms := hbT0.UnixMilli()
	want := &kapb.ResultEntry{
		Result: &kapb.CheckResult{RoundId: fmt.Sprintf("m1:%d", ms), MonitorId: "m1", Region: "hb", ProbeId: "api",
			ScheduledAtMs: ms, StartedAtMs: ms, Ok: true, Timings: &kapb.Timings{TotalMs: ptr(int32(4200))}},
		ExpectedRegions: []string{"hb"}, Quorum: 1, DeadlineMs: ms, ReceivedAtMs: ms,
		Source: kapb.ResultEntry_SOURCE_HEARTBEAT_PING,
	}
	if got := PingEntry(h); !proto.Equal(got, want) {
		t.Fatalf("got %v\nwant %v", got, want)
	}
	h.LastPingOK, h.LastRunMs = false, nil
	want.Result.Ok, want.Result.ErrorClass, want.Result.Timings = false, "HEARTBEAT_FAILED", nil
	if got := PingEntry(h); !proto.Equal(got, want) {
		t.Fatalf("failed run: got %v\nwant %v", got, want)
	}
}

func TestMissEntryShape(t *testing.T) {
	at := after(90)
	ms := at.UnixMilli()
	want := &kapb.ResultEntry{
		Result: &kapb.CheckResult{RoundId: fmt.Sprintf("m1:%d", ms), MonitorId: "m1", Region: "hb", ProbeId: "scheduler",
			ScheduledAtMs: ms, StartedAtMs: ms, ErrorClass: "HEARTBEAT_MISSED"},
		// Received at the deadline: later would be late, and a late vote doesn't count.
		ExpectedRegions: []string{"hb"}, Quorum: 1, DeadlineMs: ms, ReceivedAtMs: ms,
		Source: kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED,
	}
	if got := MissEntry("m1", at, false); !proto.Equal(got, want) {
		t.Fatalf("got %v\nwant %v", got, want)
	}
	want.Source = kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE
	want.Result.ErrorClass, want.Result.ErrorDetail = "PROBE_UNAVAILABLE", "INGEST_GAP"
	if got := MissEntry("m1", at, true); !proto.Equal(got, want) {
		t.Fatalf("gap: got %v\nwant %v", got, want)
	}
}

// fakeHBStore is the heartbeats table in memory.
type fakeHBStore struct {
	rows    map[string]Heartbeat
	down    bool
	markErr bool
	due     map[string]NextDue
	// dueWrites counts how often each row was sent to SetNextDue.
	dueWrites map[string]int
	rewinds   int
	onMark    func() // runs before a mark is stored
	// unjudged counts MarkUnjudged calls; unjudgedErr fails them.
	unjudged    int
	unjudgedErr bool
}

var errDown = errors.New("database down")

func (s *fakeHBStore) LoadHeartbeats(context.Context) ([]Heartbeat, error) {
	if s.down {
		return nil, errDown
	}
	var out []Heartbeat
	for _, h := range s.rows {
		out = append(out, h)
	}
	return out, nil
}

func (s *fakeHBStore) LoadHeartbeat(_ context.Context, id string) (Heartbeat, bool, error) {
	if s.down {
		return Heartbeat{}, false, errDown
	}
	h, ok := s.rows[id]
	return h, ok, nil
}

func (s *fakeHBStore) UnpublishedPings(context.Context) ([]Heartbeat, error) {
	if s.down {
		return nil, errDown
	}
	var out []Heartbeat
	for _, h := range s.rows {
		if h.unpublished() {
			out = append(out, h)
		}
	}
	return out, nil
}

func (s *fakeHBStore) MarkPublished(_ context.Context, pings map[string]time.Time) error {
	if s.onMark != nil {
		s.onMark()
	}
	if s.down || s.markErr {
		return errDown
	}
	for id, at := range pings {
		h := s.rows[id]
		h.PublishedAt = &at
		s.rows[id] = h
	}
	return nil
}

func (s *fakeHBStore) RewindPublished(context.Context) (int64, error) {
	if s.down {
		return 0, errDown
	}
	s.rewinds++
	return 0, nil
}

func (s *fakeHBStore) SetNextDue(_ context.Context, due map[string]NextDue) error {
	if s.down {
		return errDown
	}
	for id, d := range due {
		s.due[id] = d
		s.dueWrites[id]++
	}
	return nil
}

func (s *fakeHBStore) MarkUnjudged(_ context.Context, h Heartbeat, deadline time.Time) (bool, error) {
	if s.down || s.unjudgedErr {
		return false, errDown
	}
	s.unjudged++
	row, ok := s.rows[h.MonitorID]
	if !ok || !row.ArmedAt.Equal(h.ArmedAt) || !row.LastPingAt.Equal(*h.LastPingAt) {
		return false, nil
	}
	row.UnjudgedAt = &deadline
	s.rows[h.MonitorID] = row
	return true, nil
}

// ping does what the API's statement does.
func (s *fakeHBStore) ping(id string, at time.Time, ok bool) {
	h := s.rows[id]
	if h.LastPingAt != nil && !h.LastPingOK && (h.ProcessedAt == nil || h.LastPingAt.After(*h.ProcessedAt)) {
		h.FailedAt, h.FailedRunMs = h.LastPingAt, h.LastRunMs
	}
	h.LastPingAt, h.LastPingOK = &at, ok
	s.rows[id] = h
}

// hbRun drives a leader's heartbeats by hand, with a clock the test sets.
type hbRun struct {
	t      *testing.T
	b      *heartbeats
	store  *fakeHBStore
	sink   *sink
	clock  time.Time
	blames func(Span) bool
}

func newHBRun(t *testing.T, store *fakeHBStore, at float64) *hbRun {
	r := &hbRun{t: t, store: store, sink: &sink{}, clock: after(at), blames: func(Span) bool { return false }}
	r.b = newHeartbeats(context.Background(), store, r.sink, 2*time.Second, nil, slog.New(slog.DiscardHandler))
	r.b.now = func() time.Time { return r.clock }
	return r
}

func hbStore(hs ...Heartbeat) *fakeHBStore {
	s := &fakeHBStore{rows: map[string]Heartbeat{}, due: map[string]NextDue{}, dueWrites: map[string]int{}}
	for _, h := range hs {
		s.rows[h.MonitorID] = h
	}
	return s
}

// at moves the clock, polls and answers every job the poll queued.
func (r *hbRun) at(s float64) {
	r.clock = after(s)
	r.b.poll()
	for _, j := range r.queued() {
		r.b.onVerdict(j.answer(r.blames))
	}
}

// queued takes what waits for the judge.
func (r *hbRun) queued() []missJob {
	var out []missJob
	for len(r.b.jobs) > 0 {
		out = append(out, <-r.b.jobs)
	}
	return out
}

// want checks everything published so far, as "source@seconds after hbT0".
func (r *hbRun) want(want ...string) {
	r.t.Helper()
	var got []string
	for _, e := range r.sink.all() {
		name := map[kapb.ResultEntry_Source]string{kapb.ResultEntry_SOURCE_HEARTBEAT_PING: "ping",
			kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED: "miss", kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE: "gap"}[e.GetSource()]
		got = append(got, fmt.Sprintf("%s@%g", name, float64(e.GetResult().GetScheduledAtMs()-hbT0.UnixMilli())/1000))
	}
	if !slices.Equal(got, want) {
		r.t.Fatalf("published %v, want %v", got, want)
	}
}

func TestMissesRepeatOncePerPeriod(t *testing.T) {
	r := newHBRun(t, hbStore(minuteJob("a")), 1)
	r.at(1)
	if !r.store.due["a"].At.Equal(after(60)) {
		t.Fatalf("next due %v", r.store.due["a"])
	}
	r.at(91.9) // still settling
	r.want()
	r.at(92)
	r.want("miss@90")
	r.at(94)
	r.at(140)
	r.want("miss@90")
	if !r.store.due["a"].At.Equal(after(120)) {
		t.Fatalf("next due %v", r.store.due["a"])
	}
	r.at(152)
	r.want("miss@90", "miss@150")
	r.store.ping("a", after(160), true)
	r.at(161)
	r.at(230) // the next deadline counts from the ping: 250
	r.want("miss@90", "miss@150", "ping@160")
}

func TestNoDeadlineBeforeTheFirstPing(t *testing.T) {
	h := minuteJob("a")
	h.LastPingAt, h.PublishedAt, h.ProcessedAt = nil, nil, nil
	r := newHBRun(t, hbStore(h), 0)
	r.at(5000)
	r.want()
	if due, ok := r.store.due["a"]; !ok || !due.At.IsZero() {
		t.Fatalf("next due %v %v", due, ok)
	}
	r.store.ping("a", after(5001), true)
	r.at(5002)
	r.at(5093)
	r.want("ping@5001", "miss@5091")
}

func TestLatePingBeatsMiss(t *testing.T) {
	// Stored before the poll that would have judged the deadline.
	r := newHBRun(t, hbStore(minuteJob("a")), 1)
	r.at(1)
	r.store.ping("a", after(91), true)
	r.at(92)
	r.want("ping@91")

	// Stored while the health check was awaited.
	r = newHBRun(t, hbStore(minuteJob("a")), 1)
	r.at(1)
	r.blames = func(Span) bool { r.store.ping("a", after(93), true); return false }
	r.at(92)
	r.want()
	r.at(94)
	r.want("ping@93")
}

func TestPingBetweenReReadAndAppendComesAfterTheMiss(t *testing.T) {
	r := newHBRun(t, hbStore(minuteJob("a")), 1)
	r.at(1)
	r.at(92) // the row was read, the miss appended
	r.store.ping("a", after(92.5), true)
	if !r.b.nudge(`{"monitorId":"a"}`) {
		t.Fatal("nudge ignored")
	}
	r.at(92.6)
	r.want("miss@90", "ping@92.5")
}

func TestChangedWhileAMissWaits(t *testing.T) {
	for name, change := range map[string]func(s *fakeHBStore){
		"paused or deleted":  func(s *fakeHBStore) { delete(s.rows, "a") },
		"paused and resumed": func(s *fakeHBStore) { h := s.rows["a"]; h.ArmedAt = after(91); s.rows["a"] = h },
		"longer period":      func(s *fakeHBStore) { h := s.rows["a"]; h.PeriodS = 3600; s.rows["a"] = h },
		"longer grace":       func(s *fakeHBStore) { h := s.rows["a"]; h.GraceS = 3600; s.rows["a"] = h },
	} {
		t.Run(name, func(t *testing.T) {
			r := newHBRun(t, hbStore(minuteJob("a")), 1)
			r.at(1)
			r.blames = func(Span) bool { change(r.store); return false }
			r.at(92)
			r.at(94)
			r.want()
		})
		t.Run(name+", with its event", func(t *testing.T) {
			r := newHBRun(t, hbStore(minuteJob("a")), 1)
			r.at(1)
			r.blames = func(Span) bool { change(r.store); r.b.reloadOne("a"); return false }
			r.at(92)
			r.at(94)
			r.want()
		})
	}
}

func TestMissIsDeterministicAfterTakeover(t *testing.T) {
	h := minuteJob("a")
	h.LastPingAt = ptr(hbT0.Add(123_456 * time.Microsecond))
	h.PublishedAt = h.LastPingAt
	h.ArmedAt = hbT0.Add(123_999 * time.Microsecond) // later, within the same ms
	one, two := newHBRun(t, hbStore(h), 0), newHBRun(t, hbStore(h), 1000)
	one.at(1)
	for s := 2.0; s < 1002; s += 2 {
		one.at(s)
	}
	two.at(1003.7)
	last := one.sink.all()[len(one.sink.all())-1]
	got := two.sink.all()
	if len(got) != 1 || !proto.Equal(got[0], last) {
		t.Fatalf("second leader %v\nfirst leader %v", got, last)
	}
	if ms := got[0].GetResult().GetScheduledAtMs() - hbT0.UnixMilli(); ms != 990_123 {
		t.Fatalf("scheduled at %d ms", ms)
	}
}

func TestTakeoverPublishesOnlyLatestMiss(t *testing.T) {
	r := newHBRun(t, hbStore(minuteJob("a")), 0)
	r.at(90 + 39*60 + 5) // 40 deadlines passed
	r.want("miss@2430")
	r.at(90 + 39*60 + 7)
	r.want("miss@2430")
	r.at(90 + 45*60 + 5) // a stall of the same leader
	r.want("miss@2430", "miss@2790")
}

func TestUnpublishedPingGoesOutBeforeItsMiss(t *testing.T) {
	h := minuteJob("a")
	h.PublishedAt = nil
	r := newHBRun(t, hbStore(h), 0)
	r.at(95)
	r.want("ping@0", "miss@90")

	// Rewound by another leader while this one judges.
	r = newHBRun(t, hbStore(minuteJob("a")), 1)
	r.at(1)
	r.blames = func(Span) bool { h := r.store.rows["a"]; h.PublishedAt = nil; r.store.rows["a"] = h; return false }
	r.at(92)
	r.want("ping@0", "miss@90")
}

func TestDatabaseDownReportsNoMiss(t *testing.T) {
	r := newHBRun(t, hbStore(minuteJob("a")), 1)
	r.at(1)
	r.blames = func(Span) bool { r.store.down = true; return false } // down at the re-read
	r.at(92)
	r.at(94)
	r.want()
	r.store.down = false
	r.blames = func(Span) bool { return true } // by now the outage is known
	r.at(96)
	r.want("gap@90")

	// Down since before the leader started: it loads, rewinds and publishes when it can.
	r = newHBRun(t, hbStore(minuteJob("a")), 1)
	r.store.down = true
	r.at(100)
	r.store.down = false
	r.at(102)
	r.want("miss@90")
	if r.store.rewinds != 1 {
		t.Fatalf("%d rewinds", r.store.rewinds)
	}
	r.b.resync()
	r.at(104)
	if r.store.rewinds != 2 {
		t.Fatalf("%d rewinds after a resync", r.store.rewinds)
	}
}

func TestMarkedOnlyAfterReceive(t *testing.T) {
	h := minuteJob("a")
	h.PublishedAt = nil
	r := newHBRun(t, hbStore(h), 0)
	r.store.onMark = func() { r.want("ping@0") }
	r.store.markErr = true
	r.at(1)
	r.store.onMark, r.store.markErr = nil, false
	r.at(3)
	r.want("ping@0", "ping@0") // twice is harmless, never is not
	r.at(5)
	r.want("ping@0", "ping@0")
}

func TestNudgeKeepsTheTraceparent(t *testing.T) {
	h := minuteJob("a")
	h.PublishedAt = nil
	r := newHBRun(t, hbStore(h), 0)
	tp := pipeline.NewTraceparent()
	msg, _ := kapb.MarshalJSON(&kapb.HeartbeatEvent{MonitorId: "a", Traceparent: tp})
	if !r.b.nudge(string(msg)) || r.b.nudge("{") || r.b.nudge("{}") {
		t.Fatal("nudge")
	}
	r.at(1)
	if r.sink.tps[0] != tp || len(r.b.nudges) != 0 {
		t.Fatalf("traceparent %q, %d nudges left", r.sink.tps[0], len(r.b.nudges))
	}
	r.at(92)
	if !pipeline.ValidTraceparent(r.sink.tps[1]) || r.sink.tps[1] == tp {
		t.Fatalf("traceparent of the miss %q", r.sink.tps[1])
	}
}

func TestFullQueueKeepsTheMiss(t *testing.T) {
	r := newHBRun(t, hbStore(minuteJob("a"), minuteJob("b"), minuteJob("c")), 1)
	r.b.jobs = make(chan missJob, 1)
	r.at(1)
	for i, s := range []float64{92, 94, 96} {
		r.at(s)
		if n := len(r.sink.all()); n != i+1 {
			t.Fatalf("poll %d: %d misses", i, n)
		}
	}
	r.at(98)
	r.want("miss@90", "miss@90", "miss@90")
	seen := map[string]bool{}
	for _, e := range r.sink.all() {
		seen[e.GetResult().GetMonitorId()] = true
	}
	if len(seen) != 3 {
		t.Fatalf("misses of %v", seen)
	}
}

func TestIngestGapIsUnknown(t *testing.T) {
	for _, c := range []struct {
		name   string
		checks map[float64]bool
		want   string
	}{
		// The window of the deadline at 90 is 0 .. 90 (a minute before the expected time, 60).
		{"a gap in the window", map[float64]bool{50: false}, "gap@90"},
		{"a gap before the window", map[float64]bool{-40: false}, "miss@90"},
		{"an open gap", map[float64]bool{90: false, 100: false}, "gap@90"},
		{"no gap", nil, "miss@90"},
	} {
		t.Run(c.name, func(t *testing.T) {
			g := NewIngest(IngestConfig{Wait: 50 * time.Millisecond}, nil)
			g.restore(after(-60), okAt(after(-60)), nil)
			for s := -50.0; s <= 100; s += 10 {
				ok, set := c.checks[s]
				g.record(after(s), after(s+0.1), ok || !set)
			}
			r := newHBRun(t, hbStore(minuteJob("a")), 1)
			r.at(1)
			r.blames = func(w Span) bool {
				if !w.From.Equal(after(0)) || !w.To.Equal(after(90)) {
					t.Fatalf("window %v", w)
				}
				return g.Blames(context.Background(), w)
			}
			r.at(100)
			r.want(c.want)
		})
	}
}

func TestJudgeStopsWithLeadership(t *testing.T) {
	r := newHBRun(t, hbStore(minuteJob("a")), 1)
	r.at(1)
	ctx, cancel := context.WithCancel(context.Background())
	r.b.ctx = ctx
	waiting, done := make(chan struct{}), make(chan struct{})
	go func() {
		r.b.judge(ctx, func(ctx context.Context, _ Span) bool { close(waiting); <-ctx.Done(); return true })
		close(done)
	}()
	r.clock = after(92)
	start := time.Now()
	r.b.poll()
	<-waiting
	r.b.poll() // a waiting judge doesn't hold the loop
	if d := time.Since(start); d > time.Second {
		t.Fatalf("polling took %s", d)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the judge outlived its leadership")
	}
	r.b.onVerdict(missVerdict{id: "a", due: after(90), at: after(90)}) // a verdict in flight
	r.store.ping("a", after(93), true)
	r.b.poll()
	r.want()
}

func TestHeartbeatMetrics(t *testing.T) {
	met, collect := newTestMetrics(t)
	h := minuteJob("a")
	h.PublishedAt = nil
	r := newHBRun(t, hbStore(h), 0)
	r.b.metrics = met
	known := false
	if err := met.RegisterIngestUp(func() (bool, bool) { return false, known }); err != nil {
		t.Fatal(err)
	}
	r.at(92)
	r.blames = func(Span) bool { return true }
	r.at(152)
	rm := collect()
	if n := sumValue(t, rm, "heartbeat_pings_total"); n != 1 {
		t.Errorf("pings %d", n)
	}
	for _, result := range []string{"missed", "ingest_gap"} {
		if n := sumValue(t, rm, "heartbeat_misses_total", attribute.String("result", result)); n != 1 {
			t.Errorf("%s %d", result, n)
		}
	}
	if _, ok := gaugeValue(t, rm, "heartbeat_ingest_up"); ok {
		t.Error("heartbeat_ingest_up reported before the first check")
	}
	known = true
	if v, ok := gaugeValue(t, collect(), "heartbeat_ingest_up"); !ok || v != 0 {
		t.Errorf("heartbeat_ingest_up %d %v", v, ok)
	}
	var none *Metrics
	none.HeartbeatPings(1)
	none.HeartbeatMiss(MissMissed)
	if err := none.RegisterIngestUp(nil); err != nil {
		t.Fatal(err)
	}
}

// The tests below need Postgres and Redis.

// insertHeartbeat adds a cron job monitor whose last ping was ago before now.
func (f *fixture) insertHeartbeat(periodS, graceS int, ago time.Duration) (id string, pingAt time.Time) {
	f.t.Helper()
	id = newUUID()
	pingAt = time.UnixMilli(time.Now().Add(-ago).UnixMilli())
	f.exec(`INSERT INTO monitors (id, user_id, type, name, regions, failure_threshold, recovery_threshold)
	        VALUES ($1, $2, 'HEARTBEAT', 'nightly', '{}', 1, 1)`, id, f.userID)
	f.exec(`INSERT INTO heartbeats (monitor_id, token_hash, token_prefix, period_s, grace_s, armed_at, last_ping_at,
	                                last_ping_ok, published_ping_at, processed_ping_at)
	        VALUES ($1, sha256($5), 'abcd', $2, $3, $4::timestamptz - INTERVAL '1 hour', $4, true, $4, $4)`,
		id, periodS, graceS, pingAt, []byte(id))
	return id, pingAt
}

// hbConfig is config with Redis names of its own and a ping address that answered just now.
func (f *fixture) hbConfig() Config {
	f.t.Helper()
	cfg := f.config()
	cfg.HeartbeatEvents = dbtest.Key(f.t, "hb-events")
	cfg.IngestOKKey, cfg.IngestGapsKey = dbtest.Key(f.t, "ok"), dbtest.Key(f.t, "gaps")
	if err := f.rdb.Set(context.Background(), cfg.IngestOKKey, time.Now().UnixMilli(), 0).Err(); err != nil {
		f.t.Fatal(err)
	}
	return cfg
}

// hbEntries returns the hb entries of one monitor, in stream order.
func (f *fixture) hbEntries(id string) []streamEntry {
	f.t.Helper()
	var out []streamEntry
	for _, s := range readStream(f.t, f.rdb, f.stream) {
		if r := s.e.GetResult(); r.GetRegion() == HeartbeatRegion && r.GetMonitorId() == id {
			out = append(out, s)
		}
	}
	return out
}

func TestHeartbeatStore(t *testing.T) {
	f := newFixture(t)
	st := &Store{Pool: f.pool}
	ctx := context.Background()
	id, pingAt := f.insertHeartbeat(3600, 300, time.Minute)
	paused, _ := f.insertHeartbeat(3600, 300, time.Minute)
	deleted, _ := f.insertHeartbeat(3600, 300, time.Minute)
	f.exec(`UPDATE heartbeats SET published_ping_at = NULL, processed_ping_at = NULL, last_run_ms = 1500, last_ping_ok = false
	        WHERE monitor_id = ANY($1::uuid[])`, []string{id, paused, deleted})
	f.exec(`UPDATE monitors SET paused_at = now() WHERE id = $1`, paused)
	f.exec(`UPDATE monitors SET deleted_at = now() WHERE id = $1`, deleted)

	h, found, err := st.LoadHeartbeat(ctx, id)
	if err != nil || !found {
		t.Fatalf("found %v: %v", found, err)
	}
	if h.MonitorID != id || h.PeriodS != 3600 || h.GraceS != 300 || !h.ArmedAt.Equal(pingAt.Add(-time.Hour)) ||
		h.LastPingAt == nil || !h.LastPingAt.Equal(pingAt) || h.LastPingOK || h.LastRunMs == nil || *h.LastRunMs != 1500 ||
		h.PublishedAt != nil || h.ProcessedAt != nil || h.FailedAt != nil || h.FailedRunMs != nil || h.UnjudgedAt != nil {
		t.Fatalf("heartbeat %+v", h)
	}
	for _, other := range []string{paused, deleted, newUUID()} {
		if _, found, err := st.LoadHeartbeat(ctx, other); err != nil || found {
			t.Fatalf("LoadHeartbeat(%s) = %v, %v", other, found, err)
		}
	}
	has := func(load func(context.Context) ([]Heartbeat, error), id string) bool {
		t.Helper()
		hs, err := load(ctx)
		if err != nil {
			t.Fatal(err)
		}
		return slices.ContainsFunc(hs, func(h Heartbeat) bool { return h.MonitorID == id })
	}
	if !has(st.LoadHeartbeats, id) || has(st.LoadHeartbeats, paused) || has(st.LoadHeartbeats, deleted) {
		t.Fatal("LoadHeartbeats must return live monitors only")
	}
	if !has(st.UnpublishedPings, id) || has(st.UnpublishedPings, paused) || has(st.UnpublishedPings, deleted) {
		t.Fatal("UnpublishedPings must return live monitors only")
	}

	published := func() (at *time.Time) {
		t.Helper()
		if err := f.owner.QueryRow(ctx, `SELECT published_ping_at FROM heartbeats WHERE monitor_id = $1`, id).Scan(&at); err != nil {
			t.Fatal(err)
		}
		return at
	}
	for _, at := range []time.Time{pingAt, pingAt.Add(-time.Second)} { // the second must not move it back
		if err := st.MarkPublished(ctx, map[string]time.Time{id: at}); err != nil {
			t.Fatal(err)
		}
		if got := published(); got == nil || !got.Equal(pingAt) {
			t.Fatalf("published_ping_at %v, want %v", got, pingAt)
		}
	}
	if has(st.UnpublishedPings, id) {
		t.Fatal("still unpublished")
	}

	row := func() (due *time.Time, problem *string, xmin string) {
		t.Helper()
		if err := f.owner.QueryRow(ctx, `SELECT next_due_at, schedule_error, xmin::text FROM heartbeats WHERE monitor_id = $1`, id).
			Scan(&due, &problem, &xmin); err != nil {
			t.Fatal(err)
		}
		return due, problem, xmin
	}
	set := func(d NextDue) {
		t.Helper()
		if err := st.SetNextDue(ctx, map[string]NextDue{id: d}); err != nil {
			t.Fatal(err)
		}
	}
	want := pingAt.Add(time.Hour)
	set(NextDue{At: want, ArmedAt: h.ArmedAt})
	due, problem, xmin := row()
	if due == nil || !due.Equal(want) || problem != nil {
		t.Fatalf("next_due_at %v, schedule_error %v", due, problem)
	}
	set(NextDue{At: want, ArmedAt: h.ArmedAt})
	if _, _, again := row(); again != xmin {
		t.Fatal("an unchanged row was written")
	}
	// An answer to an older schedule: the API re-armed the row meanwhile.
	set(NextDue{Error: "old", ArmedAt: h.ArmedAt.Add(-time.Second)})
	if _, _, again := row(); again != xmin {
		t.Fatal("an answer to an older schedule was stored")
	}
	set(NextDue{Error: "bad", ArmedAt: h.ArmedAt})
	due, problem, xmin = row()
	if due != nil || problem == nil || *problem != "bad" {
		t.Fatalf("next_due_at %v, schedule_error %v", due, problem)
	}
	set(NextDue{Error: "bad", ArmedAt: h.ArmedAt})
	if _, _, again := row(); again != xmin {
		t.Fatal("an unchanged error was written")
	}
	set(NextDue{ArmedAt: h.ArmedAt})
	if due, problem, _ := row(); due != nil || problem != nil {
		t.Fatalf("next_due_at %v, schedule_error %v, want NULL", due, problem)
	}
}

func TestLeaderAnswersAChangedSchedule(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	id, _ := f.insertHeartbeat(86400, 300, time.Hour)
	broken, _ := f.insertHeartbeat(86400, 300, time.Hour)
	f.exec(`UPDATE heartbeats SET period_s = NULL, cron_expr = '0 3 * * 7', last_ping_at = NULL WHERE monitor_id = $1`, broken)
	cfg := f.hbConfig()
	f.lead(cfg)
	answer := func(id string) (due *time.Time, problem *string) {
		t.Helper()
		if err := f.owner.QueryRow(ctx, `SELECT next_due_at, schedule_error FROM heartbeats WHERE monitor_id = $1`, id).Scan(&due, &problem); err != nil {
			t.Fatal(err)
		}
		return due, problem
	}
	eventually(t, 5*time.Second, "the first answers", func() bool {
		due, _ := answer(id)
		_, problem := answer(broken)
		return due != nil && problem != nil
	})
	// change does what the API does: the new schedule, a cleared answer and an event.
	change := func(id, expr, zone string) {
		t.Helper()
		f.exec(`UPDATE heartbeats SET period_s = NULL, cron_expr = $2, timezone = $3, armed_at = now(), next_due_at = NULL, schedule_error = NULL
		        WHERE monitor_id = $1`, id, expr, zone)
		msg, _ := kapb.MarshalJSON(&kapb.MonitorEvent{MonitorId: id, Op: kapb.MonitorEvent_OP_UPDATED})
		if err := f.rdb.Publish(ctx, cfg.Events, msg).Err(); err != nil {
			t.Fatal(err)
		}
	}
	change(id, "0 0 30 2 *", "UTC")
	change(broken, "30 3 * * *", "Asia/Kolkata") // 22:00 UTC, answered before any ping
	eventually(t, 5*time.Second, "the answers to the change", func() bool {
		due, problem := answer(id)
		fixed, none := answer(broken)
		return due == nil && problem != nil && none == nil && fixed != nil && fixed.UTC().Format("15:04:05") == "22:00:00"
	})
}

func TestUnconfirmedPingIsPublishedAgain(t *testing.T) {
	f := newFixture(t)
	// Both were marked as published and never confirmed: their leader died before the append.
	lost, lostAt := f.insertHeartbeat(86400, 300, 10*time.Minute)
	recent, _ := f.insertHeartbeat(86400, 300, 10*time.Second)
	f.exec(`UPDATE heartbeats SET processed_ping_at = NULL WHERE monitor_id = ANY($1::uuid[])`, []string{lost, recent})
	f.lead(f.hbConfig())
	eventually(t, 10*time.Second, "the lost ping", func() bool { return len(f.hbEntries(lost)) > 0 })
	e := f.hbEntries(lost)[0].e
	if e.GetSource() != kapb.ResultEntry_SOURCE_HEARTBEAT_PING || e.GetResult().GetScheduledAtMs() != lostAt.UnixMilli() ||
		e.GetReceivedAtMs() > e.GetDeadlineMs() {
		t.Fatalf("entry %v", e)
	}
	time.Sleep(2500 * time.Millisecond) // one more poll
	if n := len(f.hbEntries(lost)); n != 1 {
		t.Fatalf("published %d times", n)
	}
	if n := len(f.hbEntries(recent)); n != 0 {
		t.Fatalf("a ping published 10 s ago went out again %d times", n)
	}
}

func TestLeaderPublishesPingsAndMisses(t *testing.T) {
	f := newFixture(t)
	// 40 deadlines have passed, the last one 30 s ago.
	id, pingAt := f.insertHeartbeat(60, 0, 40*time.Minute+30*time.Second)
	f.lead(f.hbConfig())
	eventually(t, 10*time.Second, "the miss", func() bool { return len(f.hbEntries(id)) > 0 })
	e := f.hbEntries(id)[0].e
	if e.GetSource() != kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED || e.GetResult().GetScheduledAtMs() != pingAt.Add(40*time.Minute).UnixMilli() {
		t.Fatalf("entry %v", e)
	}
	now := time.UnixMilli(time.Now().UnixMilli())
	f.exec(`UPDATE heartbeats SET last_ping_at = $2, last_ping_ok = true WHERE monitor_id = $1`, id, now)
	eventually(t, 5*time.Second, "the ping", func() bool { return len(f.hbEntries(id)) > 1 })
	es := f.hbEntries(id)
	if len(es) != 2 || es[1].e.GetSource() != kapb.ResultEntry_SOURCE_HEARTBEAT_PING || es[1].e.GetResult().GetScheduledAtMs() != now.UnixMilli() {
		t.Fatalf("entries %v", es)
	}
	eventually(t, 5*time.Second, "next_due_at", func() bool {
		var due *time.Time
		if err := f.owner.QueryRow(context.Background(), `SELECT next_due_at FROM heartbeats WHERE monitor_id = $1`, id).Scan(&due); err != nil {
			t.Fatal(err)
		}
		return due != nil && due.Equal(now.Add(time.Minute))
	})
}

func TestNudgePublishesAtOnce(t *testing.T) {
	f := newFixture(t)
	id, _ := f.insertHeartbeat(86400, 300, time.Hour)
	cfg := f.hbConfig()
	cfg.HeartbeatPoll = time.Minute
	f.lead(cfg)
	eventually(t, 5*time.Second, "the first poll", func() bool {
		var set bool
		if err := f.owner.QueryRow(context.Background(), `SELECT next_due_at IS NOT NULL FROM heartbeats WHERE monitor_id = $1`, id).Scan(&set); err != nil {
			t.Fatal(err)
		}
		return set
	})
	f.exec(`UPDATE heartbeats SET last_ping_at = date_trunc('milliseconds', now()), last_ping_ok = false WHERE monitor_id = $1`, id)
	tp := pipeline.NewTraceparent()
	msg, _ := kapb.MarshalJSON(&kapb.HeartbeatEvent{MonitorId: id, Traceparent: tp})
	if err := f.rdb.Publish(context.Background(), cfg.HeartbeatEvents, msg).Err(); err != nil {
		t.Fatal(err)
	}
	eventually(t, 3*time.Second, "the ping", func() bool { return len(f.hbEntries(id)) > 0 })
	if s := f.hbEntries(id)[0]; s.tp != tp || s.e.GetResult().GetErrorClass() != ErrorHeartbeatFailed {
		t.Fatalf("entry %v, traceparent %q", s.e, s.tp)
	}
}

func TestSlowHealthCheckDoesNotDelayChecks(t *testing.T) {
	f := newFixture(t)
	hang := make(chan struct{})
	health := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-hang:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(health.Close)
	t.Cleanup(func() { close(hang) })
	hb, _ := f.insertHeartbeat(60, 0, 40*time.Minute+30*time.Second)
	id := idWithSlot(time.Now(), 30, 2*time.Second, 3*time.Second)
	f.insertMonitor(id, 30)
	cfg := f.hbConfig()
	cfg.IngestHealthURL = health.URL + "/healthz"
	// The address last answered before the deadline (30 s ago), so the outage may explain the miss.
	if err := f.rdb.Set(context.Background(), cfg.IngestOKKey, time.Now().Add(-45*time.Second).UnixMilli(), 0).Err(); err != nil {
		t.Fatal(err)
	}
	f.lead(cfg)

	var es []*kapb.ResultEntry
	eventually(t, 6*time.Second, "the check", func() bool { es = f.entries(id); return len(es) >= 3 })
	if n := len(f.hbEntries(hb)); n != 0 {
		t.Fatal("the deadline was judged before the health check answered")
	}
	for _, e := range es {
		// The tick is 1 s: a slot waits less than that for it.
		if late := e.GetDispatchedAtMs() - e.GetResult().GetScheduledAtMs(); late > 1500 {
			t.Fatalf("dispatched %d ms after its slot", late)
		}
	}
	eventually(t, 15*time.Second, "the unjudged round", func() bool { return len(f.hbEntries(hb)) > 0 })
	if e := f.hbEntries(hb)[0].e; e.GetSource() != kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE || e.GetResult().GetErrorDetail() != DetailIngestGap {
		t.Fatalf("entry %v", e)
	}
}
