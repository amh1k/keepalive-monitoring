package scheduler

import (
	"context"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/telemetry"
)

// Call outcomes.
const (
	OutcomeOK          = "ok"
	OutcomeUnavailable = "unavailable"
)

// CallReport describes one finished probe call.
type CallReport struct {
	Region, ProbeID, Version, BatchID, Detail string
	Outcome                                   string // OutcomeOK | OutcomeUnavailable
	Health                                    kapb.ProbeHealth
	ColdStart                                 bool
	Checks                                    int
	Duration                                  time.Duration
	At                                        time.Time
	Results                                   []*kapb.CheckResult // OK calls only
}

// Metrics holds the scheduler's instruments (spec 10.1, D42). All methods are nil-receiver safe.
type Metrics struct {
	drift      metric.Float64Histogram
	dispatched metric.Int64Counter
	batch      metric.Float64Histogram
	check      metric.Float64Histogram
	dropped    metric.Int64Counter
}

// NewMetrics creates the scheduler's instruments on m.
func NewMetrics(m metric.Meter) (*Metrics, error) {
	var out Metrics
	var err error
	buckets := metric.WithExplicitBucketBoundaries(telemetry.MsBuckets...)
	if out.drift, err = m.Float64Histogram("schedule_drift_ms", buckets,
		metric.WithDescription("dispatch start minus the tick's nominal time")); err != nil {
		return nil, err
	}
	if out.dispatched, err = m.Int64Counter("checks_dispatched_total",
		metric.WithDescription("checks sent to the probes")); err != nil {
		return nil, err
	}
	if out.batch, err = m.Float64Histogram("probe_batch_duration_ms", buckets,
		metric.WithDescription("duration of one probe call, retry included")); err != nil {
		return nil, err
	}
	if out.check, err = m.Float64Histogram("probe_check_duration_ms", buckets,
		metric.WithDescription("total_ms of the checks a probe ran")); err != nil {
		return nil, err
	}
	if out.dropped, err = m.Int64Counter("results_dropped_total",
		metric.WithDescription("results dropped because the publisher's buffer was full")); err != nil {
		return nil, err
	}
	return &out, nil
}

func ms(d time.Duration) float64 { return float64(d) / float64(time.Millisecond) }

// Drift records schedule_drift_ms.
func (m *Metrics) Drift(d time.Duration) {
	if m == nil {
		return
	}
	m.drift.Record(context.Background(), ms(d))
}

// Call records checks_dispatched_total, probe_batch_duration_ms and probe_check_duration_ms.
func (m *Metrics) Call(r CallReport) {
	if m == nil {
		return
	}
	ctx := context.Background()
	region := attribute.String("region", r.Region)
	m.dispatched.Add(ctx, int64(r.Checks), metric.WithAttributes(region))
	m.batch.Record(ctx, ms(r.Duration), metric.WithAttributes(region, attribute.String("outcome", r.Outcome)))
	for _, res := range r.Results {
		t := res.GetTimings()
		if t == nil || t.TotalMs == nil {
			continue
		}
		outcome := "ok"
		if !res.GetOk() {
			outcome = "fail"
		}
		m.check.Record(ctx, float64(t.GetTotalMs()), metric.WithAttributes(region, attribute.String("outcome", outcome)))
	}
}

// Dropped records results_dropped_total.
func (m *Metrics) Dropped(n int) {
	if m == nil || n <= 0 {
		return
	}
	m.dropped.Add(context.Background(), int64(n))
}
