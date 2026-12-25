package scheduler

import (
	"context"
	"net"
	"sync/atomic"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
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

func checkResult(ok bool, totalMs int32) *kapb.CheckResult {
	return &kapb.CheckResult{Ok: ok, Timings: &kapb.Timings{TotalMs: &totalMs}}
}

// sumValue is the value of a counter's point with these attributes.
func sumValue(t *testing.T, rm metricdata.ResourceMetrics, name string, attrs ...attribute.KeyValue) int64 {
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

// histCount is the observation count of a histogram's point with these attributes.
func histCount(t *testing.T, rm metricdata.ResourceMetrics, name string, attrs ...attribute.KeyValue) uint64 {
	t.Helper()
	m, ok := telemetrytest.Find(rm, name)
	if !ok {
		t.Fatalf("%s missing", name)
	}
	want := attribute.NewSet(attrs...)
	for _, p := range m.Data.(metricdata.Histogram[float64]).DataPoints {
		if p.Attributes.Equals(&want) {
			return p.Count
		}
	}
	return 0
}

// attributeKeys lists every attribute key used by any data point.
func attributeKeys(rm metricdata.ResourceMetrics) map[attribute.Key]bool {
	keys := map[attribute.Key]bool{}
	add := func(s attribute.Set) {
		for _, kv := range s.ToSlice() {
			keys[kv.Key] = true
		}
	}
	for _, sm := range rm.ScopeMetrics {
		for _, m := range sm.Metrics {
			switch d := m.Data.(type) {
			case metricdata.Sum[int64]:
				for _, p := range d.DataPoints {
					add(p.Attributes)
				}
			case metricdata.Histogram[float64]:
				for _, p := range d.DataPoints {
					add(p.Attributes)
				}
			case metricdata.Gauge[int64]:
				for _, p := range d.DataPoints {
					add(p.Attributes)
				}
			case metricdata.Gauge[float64]:
				for _, p := range d.DataPoints {
					add(p.Attributes)
				}
			}
		}
	}
	return keys
}

func TestCallMetrics(t *testing.T) {
	met, collect := newTestMetrics(t)
	met.Call(CallReport{Region: "fra", ProbeID: "aws:eu-central-1", BatchID: "b1", Outcome: OutcomeOK, Checks: 3,
		Duration: 300 * time.Millisecond, Results: []*kapb.CheckResult{checkResult(true, 100), checkResult(false, 5000), checkResult(true, 120)}})
	met.Call(CallReport{Region: "fra", BatchID: "b2", Outcome: OutcomeUnavailable, Checks: 3, Duration: time.Second, Detail: "probe answered 502"})
	rm := collect()
	fra := attribute.String("region", "fra")
	if n := sumValue(t, rm, "checks_dispatched_total", fra); n != 6 {
		t.Fatalf("checks_dispatched_total = %d", n)
	}
	if ok, un := histCount(t, rm, "probe_batch_duration_ms", fra, attribute.String("outcome", "ok")),
		histCount(t, rm, "probe_batch_duration_ms", fra, attribute.String("outcome", "unavailable")); ok != 1 || un != 1 {
		t.Fatalf("probe_batch_duration_ms counts ok %d unavailable %d", ok, un)
	}
	if ok, fail := histCount(t, rm, "probe_check_duration_ms", fra, attribute.String("outcome", "ok")),
		histCount(t, rm, "probe_check_duration_ms", fra, attribute.String("outcome", "fail")); ok != 2 || fail != 1 {
		t.Fatalf("probe_check_duration_ms counts ok %d fail %d", ok, fail)
	}
	allowed := map[attribute.Key]bool{"region": true, "outcome": true, "reason": true, "verdict": true, "channel": true}
	for k := range attributeKeys(rm) {
		if !allowed[k] {
			t.Errorf("attribute %q on a data point", k)
		}
	}
}

func TestMetricsAreNilSafe(t *testing.T) {
	var m *Metrics
	m.Drift(time.Second)
	m.Call(CallReport{Checks: 1})
	m.Dropped(1)
	m.Skipped("fra", "host_rate", 1)
	if err := m.RegisterGauges(nil, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
}

func TestDriftIsTickLateness(t *testing.T) {
	met, collect := newTestMetrics(t)
	s := NewService(Config{Metrics: met}, nil, nil, nil, nil)
	r := &leaderRun{Service: s, ctx: context.Background(), schedule: NewSchedule(), disp: &Dispatcher{}}
	nominal := time.Date(2026, 12, 15, 10, 0, 20, 0, time.UTC)
	r.onTick(nominal.Add(120*time.Millisecond), nominal)
	m, ok := telemetrytest.Find(collect(), "schedule_drift_ms")
	if !ok {
		t.Fatal("schedule_drift_ms missing")
	}
	pts := m.Data.(metricdata.Histogram[float64]).DataPoints
	if len(pts) != 1 || pts[0].Count != 1 || pts[0].Sum != 120 {
		t.Fatalf("schedule_drift_ms points %+v", pts)
	}
}

// closedRedis returns a client to a port nothing listens on.
func closedRedis(t *testing.T) *redis.Client {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	rdb := redis.NewClient(&redis.Options{Addr: addr, MaxRetries: -1, DialTimeout: 200 * time.Millisecond})
	t.Cleanup(func() { _ = rdb.Close() })
	return rdb
}

func TestDroppedResultsAreCounted(t *testing.T) {
	met, collect := newTestMetrics(t)
	var total atomic.Int64
	p := startPublisher(t, closedRedis(t), PublisherConfig{BufferMax: 2, OnDrop: func(n int) {
		total.Add(int64(n))
		met.Dropped(n)
	}})
	receive(p, "r1", "r2", "r3", "r4", "r5")
	eventually(t, 5*time.Second, "3 results dropped", func() bool { return total.Load() == 3 })
	time.Sleep(100 * time.Millisecond) // nothing more may be dropped
	if total.Load() != 3 {
		t.Fatalf("OnDrop total %d", total.Load())
	}
	if n := sumValue(t, collect(), "results_dropped_total"); n != 3 {
		t.Fatalf("results_dropped_total = %d", n)
	}
}

// gaugeValue is an int64 gauge's value with these attributes; ok is false if there is no point.
func gaugeValue(t *testing.T, rm metricdata.ResourceMetrics, name string, attrs ...attribute.KeyValue) (int64, bool) {
	t.Helper()
	m, found := telemetrytest.Find(rm, name)
	if !found {
		return 0, false
	}
	want := attribute.NewSet(attrs...)
	for _, p := range m.Data.(metricdata.Gauge[int64]).DataPoints {
		if p.Attributes.Equals(&want) {
			return p.Value, true
		}
	}
	return 0, false
}

func TestFleetGauges(t *testing.T) {
	met, collect := newTestMetrics(t)
	fleet := NewFleet(&fakeFleetStore{}, nil)
	var inflight, size atomic.Int64
	if err := met.RegisterGauges([]string{"fra", "iad"}, func(r string) int {
		if r == "fra" {
			return int(inflight.Load())
		}
		return 0
	}, fleet.Health, func() int { return int(size.Load()) }); err != nil {
		t.Fatal(err)
	}
	inflight.Store(3)
	size.Store(42)
	fleet.Record(CallReport{Region: "fra", ProbeID: "aws:eu-central-1", Outcome: OutcomeOK, Health: kapb.ProbeHealth_PROBE_HEALTH_UNHEALTHY, At: time.Now()})
	rm := collect()
	fra, iad := attribute.String("region", "fra"), attribute.String("region", "iad")
	if v, ok := gaugeValue(t, rm, "probe_inflight", fra); !ok || v != 3 {
		t.Fatalf("probe_inflight{fra} = %d, %v", v, ok)
	}
	if v, ok := gaugeValue(t, rm, "probe_inflight", iad); !ok || v != 0 {
		t.Fatalf("probe_inflight{iad} = %d, %v", v, ok)
	}
	if v, ok := gaugeValue(t, rm, "schedule_size"); !ok || v != 42 {
		t.Fatalf("schedule_size = %d, %v", v, ok)
	}
	if v, ok := gaugeValue(t, rm, "probe_health", fra); !ok || v != 0 {
		t.Fatalf("probe_health{fra} = %d, %v", v, ok)
	}
	if _, ok := gaugeValue(t, rm, "probe_health", iad); ok {
		t.Fatal("probe_health{iad} reported for a region never seen")
	}
}

func TestSkippedMetric(t *testing.T) {
	met, collect := newTestMetrics(t)
	met.Skipped("fra", "host_rate", 3)
	met.Skipped("fra", "concurrency", 50)
	met.Call(CallReport{Region: "fra", Outcome: OutcomeSkipped, Checks: 50, Detail: DetailConcurrency})
	rm := collect()
	fra := attribute.String("region", "fra")
	if n := sumValue(t, rm, "politeness_skipped_total", fra, attribute.String("reason", "host_rate")); n != 3 {
		t.Fatalf("host_rate = %d", n)
	}
	if n := sumValue(t, rm, "politeness_skipped_total", fra, attribute.String("reason", "concurrency")); n != 50 {
		t.Fatalf("concurrency = %d", n)
	}
	if _, ok := telemetrytest.Find(rm, "checks_dispatched_total"); ok {
		t.Fatal("a skipped call counted as dispatched")
	}
}
