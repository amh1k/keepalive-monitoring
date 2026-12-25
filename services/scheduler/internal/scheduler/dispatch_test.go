package scheduler

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
	"github.com/amh1k/keepalive-monitoring/pkg/probeauth"
)

var testSecret = []byte("test-secret")

type sink struct {
	mu      sync.Mutex
	entries []*kapb.ResultEntry
	tps     []string
}

func (s *sink) Receive(build func(int64) []Outgoing) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, o := range build(time.Now().UnixMilli()) {
		s.entries = append(s.entries, o.Entry)
		s.tps = append(s.tps, o.Traceparent)
	}
}

func (s *sink) all() []*kapb.ResultEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]*kapb.ResultEntry(nil), s.entries...)
}

type fakeProbe struct {
	region  string
	delay   time.Duration
	fail    int32 // answer 502 to this many calls first
	maxBody int   // answer 413 to bodies larger than this, like the real probe; 0 = no limit
	calls   atomic.Int32
	// inflight and maxInflight count requests being served at once.
	inflight, maxInflight atomic.Int32
	mu                    sync.Mutex
	batches               []*kapb.CheckBatch
}

func (p *fakeProbe) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	n := p.calls.Add(1)
	cur := p.inflight.Add(1)
	defer p.inflight.Add(-1)
	for {
		m := p.maxInflight.Load()
		if cur <= m || p.maxInflight.CompareAndSwap(m, cur) {
			break
		}
	}
	body, _ := io.ReadAll(r.Body)
	if p.maxBody > 0 && len(body) > p.maxBody {
		w.WriteHeader(http.StatusRequestEntityTooLarge)
		return
	}
	sentAt, err := probeauth.Verify(testSecret, r.Header.Get(probeauth.HeaderTimestamp), r.Header.Get(probeauth.HeaderSignature), body, time.Now())
	if err != nil || r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/x-protobuf" {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	b := &kapb.CheckBatch{}
	if proto.Unmarshal(body, b) != nil || b.GetSentAtMs() != sentAt || b.GetRegion() != p.region {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	p.mu.Lock()
	p.batches = append(p.batches, b)
	p.mu.Unlock()
	if n <= p.fail {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	time.Sleep(p.delay)
	res := &kapb.CheckBatchResult{BatchId: b.GetBatchId(), Region: p.region, Health: kapb.ProbeHealth_PROBE_HEALTH_HEALTHY}
	for _, c := range b.GetChecks() {
		res.Results = append(res.Results, &kapb.CheckResult{
			RoundId: c.GetRoundId(), MonitorId: c.GetMonitorId(), Region: p.region, ProbeId: "aws:" + p.region,
			StartedAtMs: time.Now().UnixMilli(), Ok: true, StatusCode: 200, ScheduledAtMs: c.GetScheduledAtMs(),
		})
	}
	out, _ := proto.Marshal(res)
	w.Header().Set("Content-Type", "application/x-protobuf")
	_, _ = w.Write(out)
}

func setup(t *testing.T, probes ...*fakeProbe) (*Dispatcher, *sink) {
	t.Helper()
	s := &sink{}
	d := &Dispatcher{Probes: map[string]Probe{}, Client: &http.Client{}, Sink: s, Now: time.Now}
	for _, p := range probes {
		srv := httptest.NewServer(p)
		t.Cleanup(srv.Close)
		d.Probes[p.region] = Probe{Region: p.region, URL: srv.URL, Secret: testSecret}
	}
	return d, s
}

func rounds(n int, regions ...string) []Round {
	now := time.Now().Truncate(time.Second)
	out := make([]Round, n)
	for i := range out {
		// Distinct targets: identical specs would be sent once (D31).
		m := Monitor{ID: fmt.Sprintf("m%d", i), Type: "HTTP", Target: fmt.Sprintf("https://example.com/%d", i), Method: "GET", TimeoutMs: 1000, IntervalS: 60, Regions: regions}
		spec, _ := BuildSpec(m, nil)
		out[i] = Round{Monitor: m, ScheduledAt: now, Spec: spec}
	}
	return out
}

func TestSplitsCallsAt50(t *testing.T) {
	p := &fakeProbe{region: "fra"}
	d, s := setup(t, p)
	now := time.Now()
	d.Dispatch(context.Background(), rounds(120, "fra"), now, TickDeadline(now))
	var sizes []int
	for _, b := range p.batches {
		sizes = append(sizes, len(b.GetChecks()))
	}
	if len(sizes) != 3 || sizes[0]+sizes[1]+sizes[2] != 120 || max(sizes[0], sizes[1], sizes[2]) != 50 || min(sizes[0], sizes[1], sizes[2]) != 20 {
		t.Fatalf("call sizes %v", sizes)
	}
	if len(s.all()) != 120 {
		t.Fatalf("%d entries", len(s.all()))
	}
}

// The API accepts monitors with a 16 KiB body, 20 headers of 1 KiB and a 2 KiB URL. 26 of those
// already exceed the probe's 1 MiB body limit, so calls must also be cut by size, or one 413
// would make every check in the call PROBE_UNAVAILABLE.
func TestSplitsCallsBySize(t *testing.T) {
	const probeLimit = 1 << 20 // services/probe MaxBodyBytes
	p := &fakeProbe{region: "fra", maxBody: probeLimit}
	d, s := setup(t, p)
	now := time.Now()
	rs := make([]Round, 26)
	for i := range rs {
		headers := map[string]string{}
		for h := range 20 {
			headers[fmt.Sprintf("X-Header-%02d", h)] = strings.Repeat("v", 1024)
		}
		spec := &kapb.CheckSpec{
			Type: kapb.CheckSpec_TYPE_HTTP, Target: fmt.Sprintf("https://example.com/%02d", i) + strings.Repeat("p", 2000), // distinct: no dedupe
			Method: "POST", Headers: headers, Body: bytes.Repeat([]byte("b"), 16<<10), TimeoutMs: 1000,
			ExpectStatus: []*kapb.StatusRange{{From: 200, To: 399}},
		}
		m := Monitor{ID: fmt.Sprintf("big%d", i), Type: "HTTP", TimeoutMs: 1000, IntervalS: 60, Regions: []string{"fra"}}
		rs[i] = Round{Monitor: m, ScheduledAt: now, Spec: spec}
	}
	d.Dispatch(context.Background(), rs, now, TickDeadline(now))
	if len(p.batches) < 2 {
		t.Fatalf("%d calls, want the checks split over at least 2", len(p.batches))
	}
	for _, b := range p.batches {
		if n := proto.Size(b); n > probeLimit {
			t.Fatalf("a call of %d bytes exceeds the probe's limit", n)
		}
	}
	es := s.all()
	if len(es) != 26 {
		t.Fatalf("%d entries, want 26", len(es))
	}
	for _, e := range es {
		if e.GetSource() != kapb.ResultEntry_SOURCE_PROBE {
			t.Fatalf("check %s came back %v", e.GetResult().GetMonitorId(), e.GetSource())
		}
	}
}

func TestCallsAreSignedAndParallel(t *testing.T) {
	ps := []*fakeProbe{{region: "fra", delay: 300 * time.Millisecond}, {region: "iad", delay: 300 * time.Millisecond}, {region: "sin", delay: 300 * time.Millisecond}}
	d, s := setup(t, ps...)
	start := time.Now()
	d.Dispatch(context.Background(), rounds(2, "fra", "iad", "sin"), start, TickDeadline(start))
	if el := time.Since(start); el >= 600*time.Millisecond {
		t.Fatalf("took %v", el)
	}
	for _, e := range s.all() {
		if e.GetSource() != kapb.ResultEntry_SOURCE_PROBE {
			t.Fatalf("not signed correctly: %v", e)
		}
	}
	if len(s.all()) != 6 {
		t.Fatalf("%d entries", len(s.all()))
	}
}

func TestEntriesCarryRoundMetadata(t *testing.T) {
	d, s := setup(t, &fakeProbe{region: "fra"}, &fakeProbe{region: "iad"})
	rs := rounds(1, "fra", "iad", "sin")
	rs[0].Monitor.Quorum = ptr(int16(1))
	rs[0].Traceparent = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01"
	now := time.Now()
	dl := TickDeadline(now)
	d.Dispatch(context.Background(), rs, now, dl)
	es := s.all()
	if len(es) != 3 {
		t.Fatalf("%d entries", len(es))
	}
	probes := 0
	for _, e := range es {
		if len(e.GetExpectedRegions()) != 3 || e.GetQuorum() != 1 || e.GetDeadlineMs() != dl.UnixMilli() ||
			e.GetDispatchedAtMs() != now.UnixMilli() || e.GetReceivedAtMs() < now.UnixMilli() {
			t.Fatalf("metadata: %v", e)
		}
		if e.GetResult().GetRoundId() != RoundID("m0", rs[0].ScheduledAt) {
			t.Fatalf("round id %q", e.GetResult().GetRoundId())
		}
		if e.GetSource() == kapb.ResultEntry_SOURCE_PROBE {
			probes++
			if e.GetProbeHealth() != kapb.ProbeHealth_PROBE_HEALTH_HEALTHY {
				t.Fatal("health not copied")
			}
		}
	}
	if probes != 2 {
		t.Fatalf("%d PROBE entries", probes)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, tp := range s.tps {
		if tp != rs[0].Traceparent {
			t.Fatalf("traceparent %q, want the round's", tp)
		}
	}
}

func TestRetriesOnceWhenItFitsTheDeadline(t *testing.T) {
	p := &fakeProbe{region: "fra", fail: 1}
	d, s := setup(t, p)
	now := time.Now()
	d.Dispatch(context.Background(), rounds(2, "fra"), now, TickDeadline(now))
	if p.calls.Load() != 2 {
		t.Fatalf("%d calls", p.calls.Load())
	}
	for _, e := range s.all() {
		if e.GetSource() != kapb.ResultEntry_SOURCE_PROBE {
			t.Fatalf("source %v", e.GetSource())
		}
	}
	if len(s.all()) != 2 {
		t.Fatalf("%d entries", len(s.all()))
	}
}

func TestNoRetryAfterAClientTimeout(t *testing.T) {
	p := &fakeProbe{region: "fra", delay: 300 * time.Millisecond}
	d, s := setup(t, p)
	d.Client = &http.Client{Timeout: 50 * time.Millisecond}
	now := time.Now()
	d.Dispatch(context.Background(), rounds(2, "fra"), now, TickDeadline(now))
	if p.calls.Load() != 1 {
		t.Fatalf("%d calls, want no retry", p.calls.Load())
	}
	for _, e := range s.all() {
		if e.GetSource() != kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE {
			t.Fatalf("source %v", e.GetSource())
		}
	}
}

func TestUnavailableWhenTheRetryCannotFinish(t *testing.T) {
	p := &fakeProbe{region: "fra", fail: 1}
	d, s := setup(t, p)
	rs := rounds(2, "fra")
	for i := range rs {
		rs[i].Spec.TimeoutMs = 1000 // call timeout 6 s
	}
	now := time.Now()
	d.Dispatch(context.Background(), rs, now, now.Add(2*time.Second))
	if p.calls.Load() != 1 {
		t.Fatalf("%d calls", p.calls.Load())
	}
	check := func(wantProbe string) {
		es := s.all()
		if len(es) != 2 {
			t.Fatalf("%d entries", len(es))
		}
		for _, e := range es {
			r := e.GetResult()
			if e.GetSource() != kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE || r.GetOk() || r.GetErrorClass() != "PROBE_UNAVAILABLE" ||
				r.GetStartedAtMs() != now.UnixMilli() || r.GetProbeId() != wantProbe {
				t.Fatalf("entry %v", e)
			}
		}
		s.mu.Lock()
		s.entries = nil
		s.mu.Unlock()
	}
	check("unknown:fra")

	// After a successful call, the last probe id seen is used.
	p.fail = 0
	d.Dispatch(context.Background(), rs, now, TickDeadline(now))
	s.mu.Lock()
	s.entries = nil
	s.mu.Unlock()
	p.calls.Store(0)
	p.fail = 1
	d.Dispatch(context.Background(), rs, now, now.Add(2*time.Second))
	check("aws:fra")
}

func TestRegionWithoutAProbeIsUnavailable(t *testing.T) {
	d, s := setup(t, &fakeProbe{region: "fra"})
	now := time.Now()
	d.Dispatch(context.Background(), rounds(1, "fra", "xyz"), now, TickDeadline(now))
	var unavailable int
	for _, e := range s.all() {
		if e.GetSource() == kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE {
			unavailable++
			if e.GetResult().GetRegion() != "xyz" || e.GetResult().GetProbeId() != "unknown:xyz" {
				t.Fatalf("entry %v", e)
			}
		}
	}
	if unavailable != 1 || len(s.all()) != 2 {
		t.Fatalf("entries %v", s.all())
	}
}

func TestCallTimeoutIsTheSlowestCheckPlus5s(t *testing.T) {
	cs := []*kapb.CheckRequest{{Spec: &kapb.CheckSpec{TimeoutMs: 2000}}, {Spec: &kapb.CheckSpec{TimeoutMs: 9000}}}
	if got := callTimeout(cs); got != 14*time.Second {
		t.Fatalf("got %v", got)
	}
}

func TestDeadlines(t *testing.T) {
	now := time.Now()
	if TickDeadline(now).Sub(now) != 40*time.Second || FastLaneDeadline(now, 7*time.Second).Sub(now) != 17*time.Second {
		t.Fatal("deadlines")
	}
}

func TestCallLogCarriesTraceID(t *testing.T) {
	p := &fakeProbe{region: "fra"}
	d, _ := setup(t, p)
	var buf syncBuffer
	d.Log = slog.New(slog.NewJSONHandler(&buf, nil))
	var reports []CallReport
	var mu sync.Mutex
	d.Report = func(r CallReport) { mu.Lock(); reports = append(reports, r); mu.Unlock() }
	rs := rounds(2, "fra")
	rs[0].Traceparent, rs[1].Traceparent = pipeline.NewTraceparent(), pipeline.NewTraceparent()
	now := time.Now()
	d.Dispatch(context.Background(), rs, now, TickDeadline(now))

	var lines []map[string]any
	for _, l := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		var m map[string]any
		if err := json.Unmarshal([]byte(l), &m); err != nil {
			t.Fatal(err)
		}
		if m["msg"] == "probe call" {
			lines = append(lines, m)
		}
	}
	if len(lines) != 1 {
		t.Fatalf("%d probe call lines: %s", len(lines), buf.String())
	}
	l := lines[0]
	if l["region"] != "fra" || l["batch_id"] != p.batches[0].GetBatchId() || l["checks"] != float64(2) || l["outcome"] != OutcomeOK {
		t.Fatalf("probe call line %v", l)
	}
	if _, ok := l["ms"].(float64); !ok {
		t.Fatalf("no ms in %v", l)
	}
	if l["trace_id"] != pipeline.TraceID(rs[0].Traceparent) {
		t.Fatalf("trace_id %v, want %s", l["trace_id"], pipeline.TraceID(rs[0].Traceparent))
	}
	if len(reports) != 1 || reports[0].BatchID != l["batch_id"] || reports[0].Outcome != OutcomeOK || reports[0].Checks != 2 ||
		reports[0].ProbeID != "aws:fra" || len(reports[0].Results) != 2 || reports[0].Health != kapb.ProbeHealth_PROBE_HEALTH_HEALTHY {
		t.Fatalf("reports %+v", reports)
	}
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func TestConcurrencyCapQueuesAndExpires(t *testing.T) {
	// Far deadline: the two calls queue for the one slot and never overlap.
	p := &fakeProbe{region: "fra", delay: 300 * time.Millisecond}
	d, s := setup(t, p)
	d.Concurrency = 1
	now := time.Now()
	d.Dispatch(context.Background(), rounds(100, "fra"), now, TickDeadline(now))
	if p.calls.Load() != 2 || p.maxInflight.Load() != 1 {
		t.Fatalf("%d calls, max in flight %d", p.calls.Load(), p.maxInflight.Load())
	}
	if len(s.all()) != 100 {
		t.Fatalf("%d entries", len(s.all()))
	}

	// A deadline that leaves no room after the first call: the second call is never sent.
	p2 := &fakeProbe{region: "fra", delay: 300 * time.Millisecond}
	d2, s2 := setup(t, p2)
	d2.Concurrency = 1
	var mu sync.Mutex
	var reports []CallReport
	var skipped []string
	d2.Report = func(r CallReport) { mu.Lock(); reports = append(reports, r); mu.Unlock() }
	d2.Skipped = func(region, reason string, n int) {
		mu.Lock()
		skipped = append(skipped, fmt.Sprintf("%s/%s/%d", region, reason, n))
		mu.Unlock()
	}
	rs := rounds(100, "fra") // timeout 1 s: call timeout 6 s
	now = time.Now()
	d2.Dispatch(context.Background(), rs, now, now.Add(6*time.Second+100*time.Millisecond))
	if p2.calls.Load() != 1 {
		t.Fatalf("%d calls reached the probe, want 1", p2.calls.Load())
	}
	var probe, limited int
	for _, e := range s2.all() {
		switch {
		case e.GetSource() == kapb.ResultEntry_SOURCE_PROBE:
			probe++
		case e.GetSource() == kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE && e.GetResult().GetErrorDetail() == DetailConcurrency &&
			e.GetResult().GetErrorClass() == ErrorProbeUnavailable && !e.GetResult().GetOk():
			limited++
		default:
			t.Fatalf("entry %v", e)
		}
	}
	if probe != 50 || limited != 50 {
		t.Fatalf("%d probe entries, %d skipped", probe, limited)
	}
	mu.Lock()
	defer mu.Unlock()
	var outcomes []string
	for _, r := range reports {
		outcomes = append(outcomes, r.Outcome)
	}
	if len(reports) != 2 || !slices.Contains(outcomes, OutcomeSkipped) || !slices.Contains(outcomes, OutcomeOK) {
		t.Fatalf("report outcomes %v", outcomes)
	}
	if len(skipped) != 1 || skipped[0] != "fra/concurrency/50" {
		t.Fatalf("Skipped calls %v", skipped)
	}
}

func TestInFlight(t *testing.T) {
	p := &fakeProbe{region: "fra", delay: 300 * time.Millisecond}
	d, _ := setup(t, p)
	now := time.Now()
	done := make(chan struct{})
	go func() {
		defer close(done)
		d.Dispatch(context.Background(), rounds(1, "fra"), now, TickDeadline(now))
	}()
	eventually(t, 2*time.Second, "one call in flight", func() bool { return d.InFlight("fra") == 1 })
	<-done
	if n := d.InFlight("fra"); n != 0 {
		t.Fatalf("InFlight after the call = %d", n)
	}
	if n := d.InFlight("iad"); n != 0 {
		t.Fatalf("InFlight of an unused region = %d", n)
	}
}
