package probe

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/amh1k/keepalive-monitoring/pkg/checks"
	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
	"github.com/amh1k/keepalive-monitoring/pkg/probeauth"
)

var testSecret = []byte("0123456789abcdef0123456789abcdef")

func testConfig() Config {
	return Config{
		Region: "fra", ProbeID: "local:fra", Version: "test", BotURL: "https://test",
		Secret: testSecret,
		Allow:  []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")},
	}
}

func makeBatch(region string, sentAtMs int64, urls ...string) *kapb.CheckBatch {
	b := &kapb.CheckBatch{BatchId: "b1", Region: region, SentAtMs: sentAtMs}
	for i, u := range urls {
		b.Checks = append(b.Checks, &kapb.CheckRequest{
			RoundId: fmt.Sprintf("m%d:%d", i, sentAtMs), MonitorId: fmt.Sprintf("m%d", i),
			ScheduledAtMs: sentAtMs - 1000, Region: region,
			Spec: &kapb.CheckSpec{Type: kapb.CheckSpec_TYPE_HTTP, Target: u, Method: "GET", TimeoutMs: 5000},
		})
	}
	return b
}

// call signs batch (sent at its SentAtMs) and runs it through h.
func call(t *testing.T, h *Handler, b *kapb.CheckBatch) (int, *kapb.CheckBatchResult) {
	t.Helper()
	body, err := proto.Marshal(b)
	if err != nil {
		t.Fatal(err)
	}
	status, out := h.Handle(context.Background(), strconv.FormatInt(b.SentAtMs, 10), probeauth.Sign(testSecret, b.SentAtMs, body), body)
	res := &kapb.CheckBatchResult{}
	if status == http.StatusOK {
		if err := proto.Unmarshal(out, res); err != nil {
			t.Fatal(err)
		}
	} else if len(out) != 0 {
		t.Fatalf("status %d with a body", status)
	}
	return status, res
}

func countingServer(t *testing.T, delay time.Duration, status int) (*httptest.Server, *atomic.Int32) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		time.Sleep(delay)
		w.WriteHeader(status)
	}))
	t.Cleanup(srv.Close)
	return srv, &hits
}

func TestRejectsUnsignedOrStaleBatches(t *testing.T) {
	srv, hits := countingServer(t, 0, 200)
	h := NewHandler(testConfig())
	now := time.Now().UnixMilli()

	b := makeBatch("fra", now, srv.URL)
	body, _ := proto.Marshal(b)
	ts := strconv.FormatInt(now, 10)
	if s, _ := h.Handle(context.Background(), ts, "v1=00", body); s != http.StatusUnauthorized {
		t.Fatalf("bad signature: %d", s)
	}
	if s, _ := h.Handle(context.Background(), "", "", body); s != http.StatusUnauthorized {
		t.Fatalf("unsigned: %d", s)
	}
	stale := makeBatch("fra", now-31_000, srv.URL)
	if s, _ := call(t, h, stale); s != http.StatusUnauthorized {
		t.Fatalf("stale: %d", s)
	}
	if hits.Load() != 0 {
		t.Fatalf("%d checks ran", hits.Load())
	}
}

func TestRejectsInconsistentBatches(t *testing.T) {
	srv, hits := countingServer(t, 0, 200)
	h := NewHandler(testConfig())
	now := time.Now().UnixMilli()

	// Header timestamp differs from the body's sent_at_ms.
	b := makeBatch("fra", now-1000, srv.URL)
	body, _ := proto.Marshal(b)
	if s, _ := h.Handle(context.Background(), strconv.FormatInt(now, 10), probeauth.Sign(testSecret, now, body), body); s != http.StatusBadRequest {
		t.Fatalf("timestamp mismatch: %d", s)
	}
	if s, _ := call(t, h, makeBatch("iad", now, srv.URL)); s != http.StatusBadRequest {
		t.Fatalf("region mismatch: %d", s)
	}
	urls := make([]string, 51)
	for i := range urls {
		urls[i] = srv.URL
	}
	if s, _ := call(t, h, makeBatch("fra", now, urls...)); s != http.StatusBadRequest {
		t.Fatalf("51 checks: %d", s)
	}
	junk := []byte{0xff, 0xff, 0xff}
	if s, _ := h.Handle(context.Background(), strconv.FormatInt(now, 10), probeauth.Sign(testSecret, now, junk), junk); s != http.StatusBadRequest {
		t.Fatalf("undecodable: %d", s)
	}
	if hits.Load() != 0 {
		t.Fatalf("%d checks ran", hits.Load())
	}
}

func TestRunsTheBatchInParallel(t *testing.T) {
	srv, _ := countingServer(t, 300*time.Millisecond, 200)
	h := NewHandler(testConfig())
	urls := make([]string, 50)
	for i := range urls {
		urls[i] = fmt.Sprintf("%s/?i=%d", srv.URL, i)
	}
	start := time.Now()
	s, res := call(t, h, makeBatch("fra", time.Now().UnixMilli(), urls...))
	if s != http.StatusOK {
		t.Fatalf("status %d", s)
	}
	if el := time.Since(start); el >= 1500*time.Millisecond {
		t.Fatalf("took %v", el)
	}
	if len(res.Results) != 50 {
		t.Fatalf("%d results", len(res.Results))
	}
	for i, r := range res.Results {
		if r.MonitorId != fmt.Sprintf("m%d", i) || !r.Ok {
			t.Fatalf("result %d: %v", i, r)
		}
	}
}

func TestHandlerRunsEveryType(t *testing.T) {
	web, _ := countingServer(t, 0, 200)
	secure := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))
	t.Cleanup(secure.Close)
	cfg := testConfig()
	cfg.Checks.RootCAs = x509.NewCertPool()
	cfg.Checks.RootCAs.AddCert(secure.Certificate())

	b := makeBatch("fra", time.Now().UnixMilli(), web.URL, web.Listener.Addr().String(), secure.Listener.Addr().String(), "", "", "x")
	for i, typ := range []kapb.CheckSpec_Type{
		kapb.CheckSpec_TYPE_HTTP, kapb.CheckSpec_TYPE_TCP, kapb.CheckSpec_TYPE_TLS,
		kapb.CheckSpec_TYPE_TCP, kapb.CheckSpec_TYPE_TLS, kapb.CheckSpec_TYPE_UNSPECIFIED,
	} {
		b.Checks[i].Spec.Type = typ
	}
	b.Checks = append(b.Checks, &kapb.CheckRequest{MonitorId: "m6"}) // no spec
	s, res := call(t, NewHandler(cfg), b)
	if s != http.StatusOK || len(res.Results) != 7 {
		t.Fatalf("status %d, %d results", s, len(res.Results))
	}
	for i, r := range res.Results {
		if r.MonitorId != fmt.Sprintf("m%d", i) {
			t.Errorf("result %d belongs to %q", i, r.MonitorId)
		}
		if i < 3 && !r.Ok {
			t.Errorf("result %d: class=%q detail=%q", i, r.ErrorClass, r.ErrorDetail)
		}
		if i >= 3 && (r.Ok || r.ErrorClass != checks.UnknownError || r.ErrorDetail == "") {
			t.Errorf("result %d: ok=%v class=%q detail=%q", i, r.Ok, r.ErrorClass, r.ErrorDetail)
		}
	}
	web1, tcp, tls := res.Results[0], res.Results[1], res.Results[2]
	if web1.StatusCode != 200 || web1.Timings.TtfbMs == nil {
		t.Errorf("HTTP result %v", web1)
	}
	if tcp.StatusCode != 0 || tcp.Timings.TlsMs != nil || tcp.Timings.TtfbMs != nil {
		t.Errorf("TCP result %v", tcp)
	}
	if tls.TlsNotAfterMs == nil || tls.TlsNotBeforeMs == nil || tls.Timings.TlsMs == nil {
		t.Errorf("TLS result %v", tls)
	}
}

func TestFillsResultIdentity(t *testing.T) {
	srv, _ := countingServer(t, 0, 200)
	h := NewHandler(testConfig())
	before := time.Now().UnixMilli()
	b := makeBatch("fra", before, srv.URL)
	s, res := call(t, h, b)
	after := time.Now().UnixMilli()
	if s != http.StatusOK || len(res.Results) != 1 {
		t.Fatalf("status %d, %d results", s, len(res.Results))
	}
	r, req := res.Results[0], b.Checks[0]
	if r.RoundId != req.RoundId || r.MonitorId != req.MonitorId || r.Region != "fra" || r.ScheduledAtMs != req.ScheduledAtMs {
		t.Fatalf("identity: %v", r)
	}
	if r.ProbeId != "local:fra" || r.ProbeVersion != "test" || res.ProbeVersion != "test" || res.BatchId != "b1" {
		t.Fatalf("probe identity: %v", res)
	}
	if r.StartedAtMs < before || r.StartedAtMs > after {
		t.Fatalf("started_at_ms %d not in [%d, %d]", r.StartedAtMs, before, after)
	}
}

func TestCanaryHealth(t *testing.T) {
	target, _ := countingServer(t, 0, 200)
	good, goodHits := countingServer(t, 0, 204)
	bad, badHits := countingServer(t, 0, 503)

	for _, tc := range []struct {
		name     string
		canaries []string
		want     kapb.ProbeHealth
	}{
		{"none", nil, kapb.ProbeHealth_PROBE_HEALTH_HEALTHY},
		{"all fail", []string{bad.URL, bad.URL}, kapb.ProbeHealth_PROBE_HEALTH_UNHEALTHY},
		{"one ok", []string{bad.URL, good.URL}, kapb.ProbeHealth_PROBE_HEALTH_HEALTHY},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := testConfig()
			cfg.Canaries = tc.canaries
			s, res := call(t, NewHandler(cfg), makeBatch("fra", time.Now().UnixMilli(), target.URL))
			if s != http.StatusOK || res.Health != tc.want {
				t.Fatalf("status %d health %v, want %v", s, res.Health, tc.want)
			}
			if len(res.Results) != 1 || res.Results[0].MonitorId != "m0" {
				t.Fatalf("canary leaked into results: %v", res.Results)
			}
		})
	}
	if goodHits.Load() == 0 || badHits.Load() == 0 {
		t.Fatal("canaries were not called")
	}
}

func TestColdStartOnlyOnFirstBatch(t *testing.T) {
	srv, _ := countingServer(t, 0, 200)
	h := NewHandler(testConfig())
	_, first := call(t, h, makeBatch("fra", time.Now().UnixMilli(), srv.URL))
	_, second := call(t, h, makeBatch("fra", time.Now().UnixMilli(), srv.URL))
	if !first.ProbeColdStart || second.ProbeColdStart {
		t.Fatalf("cold start: first %v, second %v", first.ProbeColdStart, second.ProbeColdStart)
	}
}

func TestBatchLogLine(t *testing.T) {
	srv, _ := countingServer(t, 0, 200)
	var buf bytes.Buffer
	cfg := testConfig()
	cfg.Log = slog.New(slog.NewJSONHandler(&buf, nil))
	h := NewHandler(cfg)
	now := time.Now().UnixMilli()
	b := makeBatch("fra", now, srv.URL, srv.URL)
	body, _ := proto.Marshal(b)
	tp := pipeline.NewTraceparent()
	req := httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(body))
	req.Header.Set(probeauth.HeaderTimestamp, strconv.FormatInt(now, 10))
	req.Header.Set(probeauth.HeaderSignature, probeauth.Sign(testSecret, now, body))
	req.Header.Set("traceparent", tp)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d", rec.Code)
	}
	var lines []map[string]any
	for _, raw := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		var m map[string]any
		if err := json.Unmarshal([]byte(raw), &m); err != nil {
			t.Fatal(err)
		}
		if m["msg"] == "batch" {
			lines = append(lines, m)
		}
	}
	if len(lines) != 1 {
		t.Fatalf("%d batch lines: %s", len(lines), buf.String())
	}
	l := lines[0]
	if l["batch_id"] != "b1" || l["region"] != "fra" || l["checks"] != float64(2) || l["health"] != "PROBE_HEALTH_HEALTHY" ||
		l["cold_start"] != true || l["trace_id"] != pipeline.TraceID(tp) {
		t.Fatalf("batch line %v", l)
	}
	if _, ok := l["ms"].(float64); !ok {
		t.Fatalf("no ms in %v", l)
	}
}
