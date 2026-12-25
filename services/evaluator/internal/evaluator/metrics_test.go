package evaluator

import (
	"context"
	"io"
	"log/slog"
	"net"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
	"github.com/amh1k/keepalive-monitoring/pkg/telemetry/telemetrytest"
)

func newTestMetrics(t *testing.T) (*Metrics, func() metricdata.ResourceMetrics) {
	t.Helper()
	m, collect := telemetrytest.Meter(t)
	met, err := NewMetrics(m)
	if err != nil {
		t.Fatal(err)
	}
	return met, collect
}

func counter(t *testing.T, rm metricdata.ResourceMetrics, name string, attrs ...attribute.KeyValue) int64 {
	t.Helper()
	m, ok := telemetrytest.Find(rm, name)
	if !ok {
		t.Fatalf("%s missing", name)
	}
	want := attribute.NewSet(attrs...)
	for _, p := range m.Data.(metricdata.Sum[int64]).DataPoints {
		if p.Attributes.Equals(&want) {
			return p.Value
		}
	}
	return 0
}

func decidedRound(v Verdict, reason string, lastReceived int64) *Round {
	return &Round{Verdict: v, Reason: reason, LastReceivedAtMs: lastReceived}
}

func TestCommittedMetrics(t *testing.T) {
	met, collect := newTestMetrics(t)
	now := time.UnixMilli(100_000)
	met.Committed(now, 7, []Applied{
		{Round: decidedRound(Up, ReasonAllReported, 99_000)},
		{Round: decidedRound(Down, ReasonAllReported, 97_500)},
		{Round: decidedRound(Up, ReasonDeadline, 50_000)},
		{Round: decidedRound(Up, ReasonAllReported, 0)}, // restored: no latency
	})
	rm := collect()
	if up, down := counter(t, rm, "round_verdicts_total", attribute.String("verdict", "UP")),
		counter(t, rm, "round_verdicts_total", attribute.String("verdict", "DOWN")); up != 3 || down != 1 {
		t.Fatalf("round_verdicts_total UP %d DOWN %d", up, down)
	}
	if n := counter(t, rm, "results_processed_total"); n != 7 {
		t.Fatalf("results_processed_total = %d", n)
	}
	m, ok := telemetrytest.Find(rm, "result_to_verdict_ms")
	if !ok {
		t.Fatal("result_to_verdict_ms missing")
	}
	pts := m.Data.(metricdata.Histogram[float64]).DataPoints
	if len(pts) != 1 || pts[0].Count != 2 || pts[0].Sum != 1000+2500 {
		t.Fatalf("result_to_verdict_ms %+v", pts)
	}
	if mn, _ := pts[0].Min.Value(); mn != 1000 {
		t.Fatalf("min %v", mn)
	}
}

func TestEvaluatorMetricsAreNilSafe(t *testing.T) {
	var m *Metrics
	m.Committed(time.Now(), 1, []Applied{{Round: &Round{}}})
	m.PublishFailed("ka:live")
	m.DeadLettered()
	m.AccuracyMeasured(kindDetection, 1)
	m.AccuracyExcluded(1)
}

func TestAccuracyMetrics(t *testing.T) {
	met, collect := newTestMetrics(t)
	met.AccuracyMeasured(kindDetection, 2)
	met.AccuracyMeasured(kindRecovery, 0)
	met.AccuracyExcluded(3)
	rm := collect()
	if n := counter(t, rm, "accuracy_measurements_total", attribute.String("kind", kindDetection)); n != 2 {
		t.Fatalf("accuracy_measurements_total DETECTION = %d", n)
	}
	if n := counter(t, rm, "accuracy_excluded_total"); n != 3 {
		t.Fatalf("accuracy_excluded_total = %d", n)
	}
}

// ackStream accepts Ack and Trim and nothing else.
type ackStream struct{ Stream }

func (ackStream) Ack(context.Context, []string) error { return nil }
func (ackStream) Trim(context.Context) error          { return nil }

func TestPublishFailureIsCounted(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	rdb := redis.NewClient(&redis.Options{Addr: addr, MaxRetries: -1, DialTimeout: 200 * time.Millisecond})
	t.Cleanup(func() { _ = rdb.Close() })
	met, collect := newTestMetrics(t)
	s := NewService(Config{Metrics: met}, nil, ackStream{}, rdb, slog.New(slog.NewTextHandler(io.Discard, nil)))

	mon := "6f1c1d1e-0000-4000-8000-000000000001"
	e := Entry{ID: "1-0", Source: kapb.ResultEntry_SOURCE_PROBE, Traceparent: pipeline.NewTraceparent(),
		Result: &kapb.CheckResult{MonitorId: mon, Region: "fra", ScheduledAtMs: 1000, Ok: true}}
	sr := StoredResult{Entry: e}
	s.afterCommit(context.Background(), []item{{msg: redis.XMessage{ID: e.ID}, entry: e}}, &Batch{Results: []StoredResult{sr}}, Committed{Fresh: []StoredResult{sr}})

	rm := collect()
	if n := counter(t, rm, "redis_publish_errors_total", attribute.String("channel", "ka:live")); n != 1 {
		t.Fatalf("redis_publish_errors_total = %d", n)
	}
	if n := counter(t, rm, "results_processed_total"); n != 1 {
		t.Fatalf("results_processed_total = %d", n)
	}
}

func TestStreamGaugesUseTheReader(t *testing.T) {
	m, collect := telemetrytest.Meter(t)
	st := StreamStats{Entries: 42, Pending: 3, Lag: 7, LagKnown: true, LagSeconds: 1.5, OldestAgeSeconds: 600}
	if err := RegisterStreamGauges(m, func(ctx context.Context) (StreamStats, error) {
		if _, ok := ctx.Deadline(); !ok {
			t.Error("read without a deadline")
		}
		return st, nil
	}); err != nil {
		t.Fatal(err)
	}
	gauge := func(rm metricdata.ResourceMetrics, name string) (float64, bool) {
		met, ok := telemetrytest.Find(rm, name)
		if !ok {
			return 0, false
		}
		switch d := met.Data.(type) {
		case metricdata.Gauge[int64]:
			if len(d.DataPoints) == 1 {
				return float64(d.DataPoints[0].Value), true
			}
		case metricdata.Gauge[float64]:
			if len(d.DataPoints) == 1 {
				return d.DataPoints[0].Value, true
			}
		}
		return 0, false
	}
	rm := collect()
	for name, want := range map[string]float64{
		"results_stream_entries": 42, "results_stream_pending": 3, "results_stream_lag": 7,
		"results_stream_lag_seconds": 1.5, "results_stream_oldest_age_seconds": 600,
	} {
		if got, ok := gauge(rm, name); !ok || got != want {
			t.Errorf("%s = %v (present %v), want %v", name, got, ok, want)
		}
	}
	st.LagKnown = false
	if _, ok := gauge(collect(), "results_stream_lag"); ok {
		t.Fatal("results_stream_lag exported while the lag is unknown")
	}
}
