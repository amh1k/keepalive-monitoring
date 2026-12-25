package scheduler

import (
	"context"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

func TestHostOf(t *testing.T) {
	for in, want := range map[string]string{
		"https://API.Example.com:8443/x": "api.example.com",
		"http://[::1]:80/":               "::1",
		"https://example.com./":          "example.com",
		"nonsense":                       "",
		"":                               "",
		"DB.example.com.:5432":           "db.example.com",
		"example.com:443":                "example.com",
		"8.8.8.8:53":                     "8.8.8.8",
		"[2001:db8::1]:443":              "2001:db8::1",
		"http:443":                       "http", // a host may be called http
		"example.com":                    "",
		"example.com:":                   "",
		"example.com:https":              "",
		"https:example.com":              "", // no "//": the probe can't request it
		"//example.com/x":                "example.com",
		// One address has one bucket, however it is written.
		"http://[2001:DB8:0::0001]/": "2001:db8::1",
		"http://[::ffff:8.8.8.8]/":   "8.8.8.8",
	} {
		if got := HostOf(in); got != want {
			t.Errorf("HostOf(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestHostLimiterAllowsBurstThenOnePerSecond(t *testing.T) {
	l := NewHostLimiter(1, 20)
	t0 := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	for i := range 20 {
		if !l.Allow("fra", "example.com", t0) {
			t.Fatalf("request %d of the burst refused", i+1)
		}
	}
	if l.Allow("fra", "example.com", t0) {
		t.Fatal("the 21st request was allowed")
	}
	if !l.Allow("fra", "example.com", t0.Add(time.Second)) {
		t.Fatal("no new token after 1 s")
	}
	if l.Allow("fra", "example.com", t0.Add(time.Second)) {
		t.Fatal("two tokens after 1 s")
	}
	if !l.Allow("iad", "example.com", t0) {
		t.Fatal("another region shares the bucket")
	}
}

func TestHostLimiterForgetsIdleHosts(t *testing.T) {
	l := NewHostLimiter(1, 20)
	t0 := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	for i := range 1000 {
		l.Allow("fra", fmt.Sprintf("h%d.example.com", i), t0)
	}
	l.Allow("fra", "new.example.com", t0.Add(10*time.Minute))
	l.mu.Lock()
	defer l.mu.Unlock()
	if n := len(l.buckets); n != 1 {
		t.Fatalf("%d buckets kept", n)
	}
}

// sameSpecRounds are n rounds of different monitors with byte-identical specs.
func sameSpecRounds(n int, regions ...string) []Round {
	at := time.Now().Truncate(time.Second)
	out := make([]Round, n)
	for i := range out {
		m := Monitor{ID: fmt.Sprintf("same%d", i), Type: "HTTP", Target: "https://example.com/", Method: "GET",
			TimeoutMs: 1000, IntervalS: 60, Regions: regions}
		if i == 1 {
			m.Quorum = ptr(int16(1))
		}
		spec, _ := BuildSpec(m, nil)
		out[i] = Round{Monitor: m, ScheduledAt: at.Add(time.Duration(i) * time.Second), Spec: spec, Traceparent: pipeline.NewTraceparent()}
	}
	return out
}

func TestIdenticalSpecsAreSentOnce(t *testing.T) {
	p := &fakeProbe{region: "fra"}
	d, s := setup(t, p)
	rs := sameSpecRounds(3, "fra")
	rs[2].Monitor.Regions = []string{"fra", "iad"} // a different region list, same spec
	now := time.Now()
	d.Dispatch(context.Background(), rs, now, TickDeadline(now))
	if len(p.batches) != 1 || len(p.batches[0].GetChecks()) != 1 {
		t.Fatalf("the probe received %d calls, first with %d checks", len(p.batches), len(p.batches[0].GetChecks()))
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	byMonitor := map[string]int{}
	for i, e := range s.entries {
		if e.GetSource() == kapb.ResultEntry_SOURCE_PROBE {
			byMonitor[e.GetResult().GetMonitorId()] = i
		}
	}
	if len(byMonitor) != 3 {
		t.Fatalf("PROBE entries per monitor %v", byMonitor)
	}
	var started int64
	for k, r := range rs {
		i, ok := byMonitor[r.Monitor.ID]
		if !ok {
			t.Fatalf("no entry for %s", r.Monitor.ID)
		}
		e := s.entries[i]
		res := e.GetResult()
		if res.GetRoundId() != RoundID(r.Monitor.ID, r.ScheduledAt) || res.GetScheduledAtMs() != r.ScheduledAt.UnixMilli() ||
			!slices.Equal(e.GetExpectedRegions(), r.Monitor.Regions) || e.GetQuorum() != Quorum(r.Monitor) || s.tps[i] != r.Traceparent {
			t.Fatalf("round %d: entry %v, traceparent %s", k, e, s.tps[i])
		}
		if k == 0 {
			started = res.GetStartedAtMs()
		} else if res.GetStartedAtMs() != started {
			t.Fatal("fanned-out results differ in their timings")
		}
	}
	// The copies are independent messages.
	if s.entries[byMonitor["same0"]].GetResult() == s.entries[byMonitor["same1"]].GetResult() {
		t.Fatal("fanned-out results share one message")
	}
}

func TestDifferentHeadersAreNotDeduped(t *testing.T) {
	p := &fakeProbe{region: "fra"}
	d, _ := setup(t, p)
	rs := sameSpecRounds(2, "fra")
	for i := range rs {
		rs[i].Spec = proto.Clone(rs[i].Spec).(*kapb.CheckSpec)
		rs[i].Spec.Headers = map[string]string{"X-A": "1", "X-B": fmt.Sprint(i)}
	}
	now := time.Now()
	d.Dispatch(context.Background(), rs, now, TickDeadline(now))
	if n := len(p.batches[0].GetChecks()); n != 2 {
		t.Fatalf("the probe received %d checks", n)
	}
}

// skips records the Skipped callback.
type skips struct {
	mu  sync.Mutex
	got []string
}

func (k *skips) add(region, reason string, n int) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.got = append(k.got, fmt.Sprintf("%s/%s/%d", region, reason, n))
}

func TestHostCapMarksExcessUnavailable(t *testing.T) {
	p := &fakeProbe{region: "fra"}
	d, s := setup(t, p)
	d.Hosts = NewHostLimiter(1, 2)
	var k skips
	d.Skipped = k.add
	rs := rounds(5, "fra") // distinct paths on example.com
	now := time.Now()
	d.Dispatch(context.Background(), rs, now, TickDeadline(now))
	if n := len(p.batches[0].GetChecks()); len(p.batches) != 1 || n != 2 {
		t.Fatalf("the probe received %d checks", n)
	}
	var probe, limited int
	for _, e := range s.all() {
		r := e.GetResult()
		switch {
		case e.GetSource() == kapb.ResultEntry_SOURCE_PROBE:
			probe++
		case e.GetSource() == kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE && !r.GetOk() &&
			r.GetErrorClass() == ErrorProbeUnavailable && r.GetErrorDetail() == DetailHostRate:
			limited++
		default:
			t.Fatalf("entry %v", e)
		}
	}
	if probe != 2 || limited != 3 {
		t.Fatalf("%d probe entries, %d limited", probe, limited)
	}
	if len(k.got) != 1 || k.got[0] != "fra/host_rate/3" {
		t.Fatalf("Skipped calls %v", k.got)
	}
}

// An HTTP monitor and TCP monitors on different ports of one host share its bucket.
func TestHostLimitCoversTCP(t *testing.T) {
	p := &fakeProbe{region: "fra"}
	d, s := setup(t, p)
	d.Hosts = NewHostLimiter(1, 3)
	var k skips
	d.Skipped = k.add
	rs := rounds(1, "fra") // https://example.com/0
	for i := range 10 {
		m := Monitor{ID: fmt.Sprintf("tcp%d", i), Type: "TCP", Target: fmt.Sprintf("example.com:%d", 5000+i),
			TimeoutMs: 1000, IntervalS: 60, Regions: []string{"fra"}}
		spec, err := BuildSpec(m, nil)
		if err != nil {
			t.Fatal(err)
		}
		rs = append(rs, Round{Monitor: m, ScheduledAt: rs[0].ScheduledAt, Spec: spec})
	}
	now := time.Now()
	d.Dispatch(context.Background(), rs, now, TickDeadline(now))
	if len(p.batches) != 1 || len(p.batches[0].GetChecks()) != 3 {
		t.Fatalf("the probe received %d calls", len(p.batches))
	}
	if n := len(s.all()); n != 11 {
		t.Fatalf("%d entries", n)
	}
	if len(k.got) != 1 || k.got[0] != "fra/host_rate/8" {
		t.Fatalf("Skipped calls %v", k.got)
	}
}

func TestHostCapCountsAfterDedupe(t *testing.T) {
	p := &fakeProbe{region: "fra"}
	d, s := setup(t, p)
	d.Hosts = NewHostLimiter(1, 1)
	now := time.Now()
	d.Dispatch(context.Background(), sameSpecRounds(10, "fra"), now, TickDeadline(now))
	if n := len(p.batches[0].GetChecks()); len(p.batches) != 1 || n != 1 {
		t.Fatalf("the probe received %d checks", n)
	}
	es := s.all()
	if len(es) != 10 {
		t.Fatalf("%d entries", len(es))
	}
	for _, e := range es {
		if e.GetSource() != kapb.ResultEntry_SOURCE_PROBE {
			t.Fatalf("entry %v", e)
		}
	}
}
