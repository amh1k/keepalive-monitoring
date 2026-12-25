package scheduler

import (
	"context"
	"net"
	"slices"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel/attribute"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

// fastRoundSeen is one dispatched round as seen in the results stream.
type fastRoundSeen struct {
	scheduled, dispatched, deadline int64
}

// roundsOf returns the rounds dispatched for id, by scheduled time.
func (f *fixture) roundsOf(id string) []fastRoundSeen {
	f.t.Helper()
	by := map[int64]fastRoundSeen{}
	for _, e := range f.entries(id) {
		r := e.GetResult()
		by[r.GetScheduledAtMs()] = fastRoundSeen{r.GetScheduledAtMs(), e.GetDispatchedAtMs(), e.GetDeadlineMs()}
	}
	out := make([]fastRoundSeen, 0, len(by))
	for _, v := range by {
		out = append(out, v)
	}
	slices.SortFunc(out, func(a, b fastRoundSeen) int { return int(a.scheduled - b.scheduled) })
	return out
}

func (f *fixture) publishFast(id string, followUps uint32) {
	f.t.Helper()
	b, _ := kapb.MarshalJSON(&kapb.MonitorEvent{MonitorId: id, Op: kapb.MonitorEvent_OP_FAST_LANE, FollowUps: followUps})
	if err := f.rdb.Publish(context.Background(), f.events, b).Err(); err != nil {
		f.t.Fatal(err)
	}
}

// quietMonitor inserts a monitor whose previous slot is over a minute old (no takeover catch-up,
// D8) and whose next one is at least 2 minutes away.
func (f *fixture) quietMonitor() string {
	id := idWithSlot(time.Now(), 600, 2*time.Minute, 9*time.Minute)
	f.insertMonitor(id, 600)
	return id
}

func (f *fixture) fastConfig(every time.Duration) Config {
	cfg := f.config()
	cfg.Tick = 30 * time.Second
	cfg.FollowUpEvery = every
	return cfg
}

var fastDeadline = FastLaneDeadline(time.UnixMilli(0), 2000*time.Millisecond).UnixMilli()
var tickDeadline = TickDeadline(time.UnixMilli(0)).UnixMilli()

func waitRounds(t *testing.T, f *fixture, id string, n int, within time.Duration) []fastRoundSeen {
	t.Helper()
	var rs []fastRoundSeen
	eventually(t, within, "rounds", func() bool { rs = f.roundsOf(id); return len(rs) >= n })
	return rs
}

func checkGaps(t *testing.T, rs []fastRoundSeen, want []time.Duration) {
	t.Helper()
	if len(rs) != len(want) {
		t.Fatalf("%d rounds, want %d", len(rs), len(want))
	}
	for i, r := range rs {
		if r.scheduled != r.dispatched || r.deadline-r.dispatched != fastDeadline {
			t.Fatalf("round %d: scheduled %d dispatched %d deadline +%d", i, r.scheduled, r.dispatched, r.deadline-r.dispatched)
		}
		got := time.Duration(r.scheduled-rs[0].scheduled) * time.Millisecond
		if d := got - want[i]; d < -50*time.Millisecond || d > 250*time.Millisecond {
			t.Fatalf("round %d at +%s, want +%s", i, got, want[i])
		}
	}
}

func clearBudget(t *testing.T, rdb *redis.Client) {
	key := pipeline.FastLaneKey(time.Now())
	_ = rdb.Del(context.Background(), key).Err()
	t.Cleanup(func() { _ = rdb.Del(context.Background(), key).Err() })
}

func TestFastLaneSendsNowAndFollowUps(t *testing.T) {
	f := newFixture(t)
	clearBudget(t, f.rdb)
	id := f.quietMonitor()
	every := 400 * time.Millisecond
	f.lead(f.fastConfig(every))
	f.publishFast(id, 3)
	waitRounds(t, f, id, 4, 5*time.Second)
	time.Sleep(3 * every)
	checkGaps(t, f.roundsOf(id), []time.Duration{0, every, 2 * every, 3 * every})
}

func TestFollowUpsCappedAtSix(t *testing.T) {
	f := newFixture(t)
	clearBudget(t, f.rdb)
	id := f.quietMonitor()
	every := 150 * time.Millisecond
	f.lead(f.fastConfig(every))
	f.publishFast(id, 10)
	waitRounds(t, f, id, 7, 5*time.Second)
	time.Sleep(5 * every)
	if n := len(f.roundsOf(id)); n != 7 {
		t.Fatalf("%d rounds, want 7: %+v", n, f.roundsOf(id))
	}
}

func TestNewClickReplacesFollowUps(t *testing.T) {
	f := newFixture(t)
	clearBudget(t, f.rdb)
	id := f.quietMonitor()
	every := 400 * time.Millisecond
	f.lead(f.fastConfig(every))
	f.publishFast(id, 3)
	waitRounds(t, f, id, 1, 2*time.Second)
	start := time.UnixMilli(f.roundsOf(id)[0].scheduled)
	time.Sleep(time.Until(start.Add(600 * time.Millisecond)))
	f.publishFast(id, 1)
	waitRounds(t, f, id, 4, 5*time.Second)
	time.Sleep(4 * every)
	checkGaps(t, f.roundsOf(id), []time.Duration{0, every, 600 * time.Millisecond, 600*time.Millisecond + every})
}

func TestFastLaneReloadsTheMonitorFirst(t *testing.T) {
	f := newFixture(t)
	clearBudget(t, f.rdb)
	id := f.quietMonitor()
	f.lead(f.fastConfig(time.Second))
	time.Sleep(200 * time.Millisecond)
	f.exec(`UPDATE monitors SET target = 'https://expired.target.example:8443/t/x' WHERE id = $1`, id)
	f.publishFast(id, 0)
	waitRounds(t, f, id, 1, 3*time.Second)
	p := f.fakes["fra"]
	p.mu.Lock()
	defer p.mu.Unlock()
	var targets []string
	for _, b := range p.batches {
		for _, c := range b.GetChecks() {
			if c.GetMonitorId() == id {
				targets = append(targets, c.GetSpec().GetTarget())
			}
		}
	}
	if !slices.Equal(targets, []string{"https://expired.target.example:8443/t/x"}) {
		t.Fatalf("targets %v", targets)
	}
}

func TestFastLaneIgnoresUnknownAndPaused(t *testing.T) {
	f := newFixture(t)
	clearBudget(t, f.rdb)
	paused := f.quietMonitor()
	f.lead(f.fastConfig(100 * time.Millisecond))
	f.exec(`UPDATE monitors SET paused_at = now() WHERE id = $1`, paused)
	unknown := newUUID()
	f.publishFast(paused, 3)
	f.publishFast(unknown, 3)
	time.Sleep(time.Second)
	if n := len(f.entries(paused, unknown)); n != 0 {
		t.Fatalf("%d entries", n)
	}
}

func TestBudgetFallsBackToTheTick(t *testing.T) {
	f := newFixture(t)
	clearBudget(t, f.rdb)
	id := f.quietMonitor()
	met, collect := newTestMetrics(t)
	cfg := f.fastConfig(150 * time.Millisecond)
	cfg.Tick = 3 * time.Second
	cfg.FastLaneCap = 6
	cfg.Metrics = met
	f.lead(cfg)
	// Start just after a tick, so the two fast rounds and the deferred one fall before the next.
	time.Sleep(time.Until(nextTick(time.Now(), cfg.Tick).Add(200 * time.Millisecond)))
	f.publishFast(id, 2)
	rs := waitRounds(t, f, id, 2, 2*time.Second)
	time.Sleep(400 * time.Millisecond)
	if rs = f.roundsOf(id); len(rs) != 2 {
		t.Fatalf("%d rounds before the tick, want 2", len(rs))
	}
	rs = waitRounds(t, f, id, 3, 5*time.Second)
	last := rs[2]
	if last.deadline-last.dispatched != tickDeadline {
		t.Fatalf("the deferred round's deadline is +%d, want the tick's +%d", last.deadline-last.dispatched, tickDeadline)
	}
	if last.dispatched%cfg.Tick.Milliseconds() > 500 {
		t.Fatalf("the deferred round went out at %d, not with a tick", last.dispatched)
	}
	rm := collect()
	if n := sumValue(t, rm, "fast_lane_rounds_total", attribute.String("kind", "break_it"), attribute.String("lane", "tick")); n != 1 {
		t.Fatalf("fast_lane_rounds_total{break_it,tick} = %d", n)
	}
	if n := sumValue(t, rm, "fast_lane_rounds_total", attribute.String("kind", "break_it"), attribute.String("lane", "fast")); n != 2 {
		t.Fatalf("fast_lane_rounds_total{break_it,fast} = %d", n)
	}
}

func TestCreatedFastLaneUsesTheBudget(t *testing.T) {
	f := newFixture(t)
	clearBudget(t, f.rdb)
	if err := f.rdb.Set(context.Background(), pipeline.FastLaneKey(time.Now()), DefaultFastLaneCap, time.Hour).Err(); err != nil {
		t.Fatal(err)
	}
	cfg := f.fastConfig(time.Second)
	cfg.Tick = 3 * time.Second
	f.lead(cfg)
	id := f.quietMonitor()
	f.publish(id, kapb.MonitorEvent_OP_CREATED)
	rs := waitRounds(t, f, id, 1, 5*time.Second)
	if r := rs[0]; r.deadline-r.dispatched != tickDeadline || r.dispatched%cfg.Tick.Milliseconds() > 500 {
		t.Fatalf("first round dispatched %d deadline +%d: not with the tick", r.dispatched, r.deadline-r.dispatched)
	}
}

func TestBudgetKeyIsMonthly(t *testing.T) {
	f := newFixture(t)
	clearBudget(t, f.rdb)
	b := &FastLaneBudget{RDB: f.rdb, Cap: 100}
	if !b.Take(context.Background(), 3) || !b.Take(context.Background(), 3) {
		t.Fatal("Take refused under the cap")
	}
	key := pipeline.FastLaneKey(time.Now())
	if n, err := f.rdb.Get(context.Background(), key).Int64(); err != nil || n != 6 {
		t.Fatalf("%s = %d, %v", key, n, err)
	}
	ttl, err := f.rdb.TTL(context.Background(), key).Result()
	if err != nil || ttl < 39*24*time.Hour || ttl > 41*24*time.Hour {
		t.Fatalf("TTL %s, %v", ttl, err)
	}
	small := &FastLaneBudget{RDB: f.rdb, Cap: 8}
	if small.Take(context.Background(), 3) {
		t.Fatal("Take allowed 9 > 8")
	}
}

func TestBudgetFailsOpen(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	rdb := redis.NewClient(&redis.Options{Addr: addr, MaxRetries: -1, DialTimeout: 200 * time.Millisecond})
	t.Cleanup(func() { _ = rdb.Close() })
	if !(&FastLaneBudget{RDB: rdb, Cap: 1}).Take(context.Background(), 3) {
		t.Fatal("Take refused while Redis is down")
	}
}

func TestExemptHostsSkipTheHostCap(t *testing.T) {
	p := &fakeProbe{region: "fra"}
	d, _ := setup(t, p)
	d.Hosts = NewHostLimiter(1, 2, " Example.COM ")
	now := time.Now()
	d.Dispatch(context.Background(), rounds(5, "fra"), now, TickDeadline(now))
	if n := len(p.batches[0].GetChecks()); n != 5 {
		t.Fatalf("exempt host: %d checks sent", n)
	}

	p2 := &fakeProbe{region: "fra"}
	d2, s2 := setup(t, p2)
	d2.Hosts = NewHostLimiter(1, 2, "target.example.org")
	d2.Dispatch(context.Background(), rounds(5, "fra"), now, TickDeadline(now))
	if n := len(p2.batches[0].GetChecks()); n != 2 {
		t.Fatalf("other host: %d checks sent", n)
	}
	limited := 0
	for _, e := range s2.all() {
		if e.GetSource() == kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE && e.GetResult().GetErrorDetail() == DetailHostRate {
			limited++
		}
	}
	if limited != 3 {
		t.Fatalf("%d PROBE_UNAVAILABLE, want 3", limited)
	}
}

func TestFollowUpsStopWhenLeadershipEnds(t *testing.T) {
	f := newFixture(t)
	clearBudget(t, f.rdb)
	id := f.quietMonitor()
	stop := f.lead(f.fastConfig(400 * time.Millisecond))
	f.publishFast(id, 3)
	waitRounds(t, f, id, 1, 2*time.Second)
	stop()
	time.Sleep(time.Second)
	if n := len(f.roundsOf(id)); n != 1 {
		t.Fatalf("%d rounds after leadership ended", n)
	}
}
