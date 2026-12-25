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
	Outcome                                   string // OutcomeOK | OutcomeUnavailable | OutcomeSkipped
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
	skipped    metric.Int64Counter
	fastLane   metric.Int64Counter
	pings      metric.Int64Counter
	misses     metric.Int64Counter
	meter      metric.Meter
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
	if out.skipped, err = m.Int64Counter("politeness_skipped_total",
		metric.WithDescription("checks not sent because of the per-host or per-region limits")); err != nil {
		return nil, err
	}
	if out.fastLane, err = m.Int64Counter("fast_lane_rounds_total",
		metric.WithDescription("fast-lane rounds, by kind and by whether they went out at once or with the next tick")); err != nil {
		return nil, err
	}
	if out.pings, err = m.Int64Counter("heartbeat_pings_total",
		metric.WithDescription("cron job pings published")); err != nil {
		return nil, err
	}
	if out.misses, err = m.Int64Counter("heartbeat_misses_total",
		metric.WithDescription("passed cron job deadlines, by whether an outage of ours may explain them")); err != nil {
		return nil, err
	}
	out.meter = m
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
	if m == nil || r.Outcome == OutcomeSkipped {
		return // a skipped call was never sent; Skipped counts it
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

// FastLane records fast_lane_rounds_total{kind="created"|"break_it", lane="fast"|"tick"} (D60).
func (m *Metrics) FastLane(kind, lane string) {
	if m == nil {
		return
	}
	m.fastLane.Add(context.Background(), 1,
		metric.WithAttributes(attribute.String("kind", kind), attribute.String("lane", lane)))
}

// Skipped records politeness_skipped_total.
func (m *Metrics) Skipped(region, reason string, n int) {
	if m == nil || n <= 0 {
		return
	}
	m.skipped.Add(context.Background(), int64(n),
		metric.WithAttributes(attribute.String("region", region), attribute.String("reason", reason)))
}

// HeartbeatPings records heartbeat_pings_total.
func (m *Metrics) HeartbeatPings(n int) {
	if m == nil || n <= 0 {
		return
	}
	m.pings.Add(context.Background(), int64(n))
}

// HeartbeatMiss records heartbeat_misses_total{result="missed"|"ingest_gap"}.
func (m *Metrics) HeartbeatMiss(result string) {
	if m == nil {
		return
	}
	m.misses.Add(context.Background(), 1, metric.WithAttributes(attribute.String("result", result)))
}

// RegisterIngestUp registers heartbeat_ingest_up (1 if the ping address answered the last check),
// reported only while it is known.
func (m *Metrics) RegisterIngestUp(up func() (up, known bool)) error {
	if m == nil {
		return nil
	}
	g, err := m.meter.Int64ObservableGauge("heartbeat_ingest_up",
		metric.WithDescription("1 if the public ping address answered the last check, else 0"))
	if err != nil {
		return err
	}
	_, err = m.meter.RegisterCallback(func(_ context.Context, o metric.Observer) error {
		if ok, known := up(); known {
			v := int64(0)
			if ok {
				v = 1
			}
			o.ObserveInt64(g, v)
		}
		return nil
	}, g)
	return err
}

// RegisterGauges registers probe_inflight{region}, probe_health{region} (1 healthy, 0 unhealthy;
// only for regions whose health is known) and schedule_size.
func (m *Metrics) RegisterGauges(regions []string, inflight func(string) int,
	health func(string) (healthy, known bool), scheduleSize func() int) error {
	if m == nil {
		return nil
	}
	gIn, err := m.meter.Int64ObservableGauge("probe_inflight",
		metric.WithDescription("probe calls in flight per region"))
	if err != nil {
		return err
	}
	gHealth, err := m.meter.Int64ObservableGauge("probe_health",
		metric.WithDescription("1 if the region's probe reported healthy in its last batch, else 0"))
	if err != nil {
		return err
	}
	gSize, err := m.meter.Int64ObservableGauge("schedule_size",
		metric.WithDescription("monitors in the leader's schedule"))
	if err != nil {
		return err
	}
	_, err = m.meter.RegisterCallback(func(_ context.Context, o metric.Observer) error {
		for _, r := range regions {
			attrs := metric.WithAttributes(attribute.String("region", r))
			o.ObserveInt64(gIn, int64(inflight(r)), attrs)
			if healthy, known := health(r); known {
				v := int64(0)
				if healthy {
					v = 1
				}
				o.ObserveInt64(gHealth, v, attrs)
			}
		}
		o.ObserveInt64(gSize, int64(scheduleSize()))
		return nil
	}, gIn, gHealth, gSize)
	return err
}
