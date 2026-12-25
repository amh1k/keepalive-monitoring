package scheduler

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
)

var ingestT0 = time.Date(2026, 12, 22, 3, 0, 0, 0, time.UTC)

func sec(n float64) time.Time { return ingestT0.Add(time.Duration(n * float64(time.Second))) }

func okAt(t time.Time) string { return strconv.FormatInt(t.UnixMilli(), 10) }

// testIngest is an Ingest that took over at ingestT0 with a success 5 s before. The test records
// the checks itself.
func testIngest(t *testing.T) *Ingest {
	t.Helper()
	g := NewIngest(IngestConfig{Wait: 100 * time.Millisecond}, nil)
	g.restore(ingestT0, okAt(sec(-5)), nil)
	return g
}

// checkAt records a check that took 100 ms.
func (g *Ingest) checkAt(at float64, ok bool) { g.record(sec(at), sec(at+0.1), ok) }

func (g *Ingest) blames(from, to float64) bool {
	return g.Blames(context.Background(), Span{sec(from), sec(to)})
}

func TestGapLead(t *testing.T) {
	for period, want := range map[time.Duration]time.Duration{
		time.Minute: time.Minute, time.Hour: 6 * time.Minute, 24 * time.Hour: time.Hour, 30 * 24 * time.Hour: time.Hour,
	} {
		if got := GapLead(period); got != want {
			t.Errorf("GapLead(%s) = %s, want %s", period, got, want)
		}
	}
}

func TestIngestGaps(t *testing.T) {
	g := testIngest(t)
	g.checkAt(0, true)
	g.checkAt(10, false)
	if !g.blames(5, 9) {
		t.Fatal("an open gap starts at the last success, not at the failed check")
	}
	g.checkAt(20, true) // the gap is 0 .. 20.1
	g.checkAt(30, true)
	for _, c := range []struct {
		from, to float64
		want     bool
	}{{-60, -1, false}, {-60, 0, true}, {5, 15, true}, {20, 25, true}, {20.2, 29, false}} {
		if got := g.blames(c.from, c.to); got != c.want {
			t.Errorf("window %v..%v: blamed %v, want %v", c.from, c.to, got, c.want)
		}
	}
	// A suspended machine sees no failed check, only a long time between two good ones.
	g.checkAt(300, true)
	if !g.blames(100, 110) {
		t.Fatal("270 s without a check is not a gap")
	}
}

func TestMissWaitsForAFreshHealthCheck(t *testing.T) {
	g := testIngest(t)
	g.cfg.Wait = 5 * time.Second
	g.checkAt(0, true) // the outage begins at 3, the deadline is 8
	got := make(chan bool, 1)
	go func() { got <- g.blames(-60, 8) }()
	select {
	case <-got:
		t.Fatal("judged by a check from before the deadline")
	case <-time.After(50 * time.Millisecond):
	}
	g.record(sec(7.9), sec(8.5), true) // finished after the deadline, but started before it
	select {
	case <-got:
		t.Fatal("judged by a check that started before the deadline")
	case <-time.After(50 * time.Millisecond):
	}
	g.checkAt(17.9, false)
	if !<-got {
		t.Fatal("an outage around the deadline was not blamed")
	}

	g = testIngest(t)
	g.checkAt(0, true)
	g.checkAt(10, true)
	if g.blames(-4, 8) {
		t.Fatal("blamed although every check was good")
	}
}

func TestBlamesGivesUp(t *testing.T) {
	g := testIngest(t)
	if !g.blames(-60, 8) { // no check ever finishes
		t.Fatal("no fresh check must count as a gap")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	g.cfg.Wait = time.Minute
	if !g.Blames(ctx, Span{sec(-60), sec(8)}) {
		t.Fatal("a cancelled wait must count as a gap")
	}
}

func TestGapSurvivesTakeover(t *testing.T) {
	for _, c := range []struct {
		name     string
		okAt     string
		gaps     []string // newest first
		from, to float64
		want     bool
	}{
		{"last success 10 minutes ago", okAt(sec(-600)), nil, -300, -200, true},
		{"before that success", okAt(sec(-600)), nil, -700, -601, false},
		{"last success 5 seconds ago", okAt(sec(-5)), nil, -300, -1, false},
		{"missing: the last hour", "", nil, -3500, -3400, true},
		{"missing: before the last hour", "", nil, -3800, -3700, false},
		{"not a number", "x", nil, -300, -200, true},
		{"in the future", okAt(sec(3600)), nil, -300, -200, true},
		{"a stored gap", okAt(sec(-5)), []string{"bad", Span{sec(-300), sec(-200)}.String()}, -250, -240, true},
		{"next to a stored gap", okAt(sec(-5)), []string{Span{sec(-300), sec(-200)}.String()}, -190, -180, false},
		{"a gap still open 5 seconds ago", okAt(sec(-20)), []string{Span{sec(-20), sec(-5)}.String()}, -4, -1, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			g := NewIngest(IngestConfig{Wait: time.Second}, nil)
			g.restore(ingestT0, c.okAt, c.gaps)
			g.checkAt(0.1, true)
			if got := g.blames(c.from, c.to); got != c.want {
				t.Fatalf("blamed %v, want %v", got, c.want)
			}
		})
	}
}

func TestGapsAreBounded(t *testing.T) {
	g := testIngest(t)
	n := ingestMaxGaps + 50
	for i := range n {
		g.checkAt(float64(20*i), true)
		g.checkAt(float64(20*i+10), false)
	}
	g.checkAt(float64(20*n), true)
	if len(g.gaps) != ingestMaxGaps {
		t.Fatalf("%d gaps kept", len(g.gaps))
	}
	if !g.blames(5, 6) || !g.blames(float64(20*n-5), float64(20*n-4)) {
		t.Fatal("a gap was forgotten")
	}
	g.record(sec(41*86400), sec(41*86400), true)
	if len(g.gaps) != 1 {
		t.Fatalf("%d gaps after 41 days, want only the newest", len(g.gaps))
	}
}

func TestIngestRedisErrorHoldsBack(t *testing.T) {
	g := NewIngest(IngestConfig{Wait: 10 * time.Second}, closedRedis(t))
	to := time.Now()
	time.Sleep(2 * time.Millisecond)
	g.check(context.Background()) // no URL: the check itself succeeds
	if up, known := g.Up(); !up || !known {
		t.Fatalf("up %v known %v", up, known)
	}
	if !g.Blames(context.Background(), Span{to.Add(-time.Minute), to}) {
		t.Fatal("a miss was reported without knowing the earlier outages")
	}
}

func TestIngestRequest(t *testing.T) {
	var status atomic.Int32
	var redirected atomic.Bool
	var agent atomic.Value
	var buf syncBuffer
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/elsewhere" {
			redirected.Store(true)
			return
		}
		agent.Store(r.Header.Get("User-Agent"))
		w.Header().Set("Location", "/elsewhere")
		w.WriteHeader(int(status.Load()))
		_, _ = w.Write(bytes.Repeat([]byte("body"), 10_000))
	}))
	defer srv.Close()
	g := NewIngest(IngestConfig{URL: srv.URL + "/healthz?key=hidden", Log: slog.New(slog.NewTextHandler(&buf, nil))}, nil)
	if g.client.Timeout != 5*time.Second {
		t.Fatalf("timeout %s", g.client.Timeout)
	}
	for code, want := range map[int]bool{200: true, 204: false, 302: false, 403: false, 503: false} {
		status.Store(int32(code))
		if got := g.request(context.Background()); got != want {
			t.Errorf("%d: ok %v", code, got)
		}
	}
	if redirected.Load() {
		t.Error("followed a redirect")
	}
	if agent.Load() != "KeepaliveHealth/2" {
		t.Errorf("User-Agent %v", agent.Load())
	}
	srv.Close()
	if g.request(context.Background()) {
		t.Error("ok without a server")
	}
	if out := buf.String(); strings.Contains(out, "hidden") || strings.Contains(out, "healthz") || strings.Contains(out, "body") || !strings.Contains(out, "status=503") {
		t.Errorf("log: %s", out)
	}
}

type countingBody struct{ read int }

func (b *countingBody) Read(p []byte) (int, error) { b.read += len(p); return len(p), nil }
func (b *countingBody) Close() error               { return nil }

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestIngestReadsAtMostOneKilobyte(t *testing.T) {
	body := &countingBody{}
	g := NewIngest(IngestConfig{URL: "https://api.example.org/healthz", Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Body: body, Request: r}, nil
	})}, nil)
	if !g.request(context.Background()) || body.read > 1024 {
		t.Fatalf("read %d bytes", body.read)
	}
}

func TestValidIngestURL(t *testing.T) {
	for u, want := range map[string]bool{"": true, "https://api.example.org/healthz": true, "http://api:3000/healthz": true,
		"api:3000/healthz": false, "/healthz": false, "https://": false} {
		if got := ValidIngestURL(u); got != want {
			t.Errorf("%q: %v", u, got)
		}
	}
}

// Real Redis: what one leader saves, the next one reads.
func TestIngestIsSavedForTheNextLeader(t *testing.T) {
	rdb := dbtest.Redis(t)
	ctx := context.Background()
	cfg := IngestConfig{OKKey: dbtest.Key(t, "ok"), GapsKey: dbtest.Key(t, "gaps"), Wait: time.Second}
	step := func(g *Ingest, at float64, ok bool) {
		t.Helper()
		g.checkAt(at, ok)
		if err := g.save(ctx); err != nil {
			t.Fatal(err)
		}
	}
	takeOver := func(at float64) *Ingest {
		t.Helper()
		c := cfg
		c.Now = func() time.Time { return sec(at) }
		g := NewIngest(c, rdb)
		if err := g.load(ctx); err != nil {
			t.Fatal(err)
		}
		return g
	}
	members := func() []string {
		t.Helper()
		m, err := rdb.ZRange(ctx, cfg.GapsKey, 0, -1).Result()
		if err != nil {
			t.Fatal(err)
		}
		return m
	}

	if err := rdb.Set(ctx, cfg.OKKey, okAt(sec(-5)), 0).Err(); err != nil {
		t.Fatal(err)
	}
	g := takeOver(0)
	step(g, 0, true)
	if v, _ := rdb.Get(ctx, cfg.OKKey).Result(); v != okAt(sec(0)) || len(members()) != 0 {
		t.Fatalf("ok_at %s, gaps %v", v, members())
	}
	if ttl := rdb.TTL(ctx, cfg.OKKey).Val(); ttl != -1 {
		t.Fatalf("ingest_ok_at expires in %s", ttl)
	}
	step(g, 10, false)
	step(g, 20, false)
	if v, _ := rdb.Get(ctx, cfg.OKKey).Result(); v != okAt(sec(0)) || len(members()) != 1 {
		t.Fatalf("during the outage: ok_at %s, gaps %v", v, members())
	}

	// The leader dies during the outage; 5 s later the next one finds the address well again.
	g = takeOver(25)
	step(g, 25, true)
	want := Span{sec(0), sec(25.1)}
	if m := members(); len(m) != 1 || m[0] != want.String() {
		t.Fatalf("gaps %v, want %s", m, want)
	}
	if z, _ := rdb.ZRangeWithScores(ctx, cfg.GapsKey, 0, -1).Result(); z[0].Score != float64(want.To.UnixMilli()) {
		t.Fatalf("score %f", z[0].Score)
	}
	if !g.blames(21, 24) {
		t.Fatal("the outage across the takeover was forgotten")
	}

	// Redis loses the gaps: the leader still knows them and writes them again.
	if err := rdb.Del(ctx, cfg.GapsKey).Err(); err != nil {
		t.Fatal(err)
	}
	step(g, 35, true)
	step(g, 45, true)
	if m := members(); len(m) != 1 || m[0] != want.String() {
		t.Fatalf("gaps after the loss %v", m)
	}
	if g = takeOver(50); g.lastOK.UnixMilli() != sec(45).UnixMilli() {
		t.Fatalf("last success %v", g.lastOK)
	}
}

func TestIngestNeverOverwritesWhatItCouldNotRead(t *testing.T) {
	rdb := dbtest.Redis(t)
	ctx := context.Background()
	cfg := IngestConfig{OKKey: dbtest.Key(t, "ok"), GapsKey: dbtest.Key(t, "gaps")}
	if err := rdb.Set(ctx, cfg.OKKey, okAt(sec(-600)), 0).Err(); err != nil {
		t.Fatal(err)
	}
	g := NewIngest(cfg, rdb)
	g.checkAt(0, true) // not loaded
	if err := g.save(ctx); err != nil {
		t.Fatal(err)
	}
	if v, err := rdb.Get(ctx, cfg.OKKey).Result(); err != nil && err != redis.Nil || v != okAt(sec(-600)) {
		t.Fatalf("ok_at %q, %v", v, err)
	}
}
