package evaluator

import (
	"context"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"

	"github.com/amh1k/keepalive-monitoring/pkg/telemetry"
)

// Metrics holds the evaluator's instruments (spec 10.1, D42). All methods are nil-receiver safe.
type Metrics struct {
	processed     metric.Int64Counter
	verdicts      metric.Int64Counter
	toVerdict     metric.Float64Histogram
	publishErrors metric.Int64Counter
	deadLetters   metric.Int64Counter
	measured      metric.Int64Counter
	excluded      metric.Int64Counter
	candidates    metric.Int64Counter
	confirmed     metric.Int64Counter
	models        metric.Int64Gauge
}

// NewMetrics creates the evaluator's instruments on m.
func NewMetrics(m metric.Meter) (*Metrics, error) {
	var out Metrics
	var err error
	if out.processed, err = m.Int64Counter("results_processed_total",
		metric.WithDescription("results committed to Postgres")); err != nil {
		return nil, err
	}
	if out.verdicts, err = m.Int64Counter("round_verdicts_total",
		metric.WithDescription("rounds closed, by verdict")); err != nil {
		return nil, err
	}
	if out.toVerdict, err = m.Float64Histogram("result_to_verdict_ms",
		metric.WithExplicitBucketBoundaries(telemetry.MsBuckets...),
		metric.WithDescription("commit time minus the newest received_at of a round closed ALL_REPORTED")); err != nil {
		return nil, err
	}
	if out.publishErrors, err = m.Int64Counter("redis_publish_errors_total",
		metric.WithDescription("failed PUBLISH calls")); err != nil {
		return nil, err
	}
	if out.deadLetters, err = m.Int64Counter("dead_letter_total",
		metric.WithDescription("stream entries moved to the dead letter stream")); err != nil {
		return nil, err
	}
	if out.measured, err = m.Int64Counter("accuracy_measurements_total",
		metric.WithDescription("accuracy measurements stored, by kind")); err != nil {
		return nil, err
	}
	if out.excluded, err = m.Int64Counter("accuracy_excluded_total",
		metric.WithDescription("demo outages that could not be judged")); err != nil {
		return nil, err
	}
	if out.candidates, err = m.Int64Counter("detection_candidates_total",
		metric.WithDescription("lasting slowdowns seen by one city, before other days and cities were compared")); err != nil {
		return nil, err
	}
	if out.confirmed, err = m.Int64Counter("detection_confirmed_total",
		metric.WithDescription("confirmed slowdowns, one per city")); err != nil {
		return nil, err
	}
	if out.models, err = m.Int64Gauge("detection_models",
		metric.WithDescription("latency models in memory, one per monitor and city; 0 when not leading")); err != nil {
		return nil, err
	}
	return &out, nil
}

// Committed records a committed batch: results_processed_total, round_verdicts_total{verdict}
// and, for rounds closed ALL_REPORTED that were assembled live, result_to_verdict_ms (D42).
func (m *Metrics) Committed(now time.Time, results int, applied []Applied) {
	if m == nil {
		return
	}
	ctx := context.Background()
	if results > 0 {
		m.processed.Add(ctx, int64(results))
	}
	for _, a := range applied {
		r := a.Round
		m.verdicts.Add(ctx, 1, metric.WithAttributes(attribute.String("verdict", string(r.Verdict))))
		if r.Reason == ReasonAllReported && r.LastReceivedAtMs > 0 {
			m.toVerdict.Record(ctx, float64(now.UnixMilli()-r.LastReceivedAtMs))
		}
	}
}

// liveChannelName is the channel label of failed live-update publishes.
const liveChannelName = "ka:live"

// PublishFailed records redis_publish_errors_total{channel}: "ka:live" or "ka:events:outbox".
func (m *Metrics) PublishFailed(channel string) {
	if m == nil {
		return
	}
	m.publishErrors.Add(context.Background(), 1, metric.WithAttributes(attribute.String("channel", channel)))
}

// DeadLettered records dead_letter_total.
func (m *Metrics) DeadLettered() {
	if m == nil {
		return
	}
	m.deadLetters.Add(context.Background(), 1)
}

// AccuracyMeasured records accuracy_measurements_total{kind}: n new rows.
func (m *Metrics) AccuracyMeasured(kind string, n int64) {
	if m == nil || n <= 0 {
		return
	}
	m.measured.Add(context.Background(), n, metric.WithAttributes(attribute.String("kind", kind)))
}

// AccuracyExcluded records accuracy_excluded_total.
func (m *Metrics) AccuracyExcluded(n int) {
	if m == nil || n <= 0 {
		return
	}
	m.excluded.Add(context.Background(), int64(n))
}

// Detected records a committed batch's detection_candidates_total{region} and
// detection_confirmed_total. d is nil when detection is off.
func (m *Metrics) Detected(d *detection) {
	if m == nil || d == nil {
		return
	}
	ctx := context.Background()
	for _, c := range d.found {
		m.candidates.Add(ctx, 1, metric.WithAttributes(attribute.String("region", c.Region)))
	}
	if len(d.confirmed) > 0 {
		m.confirmed.Add(ctx, int64(len(d.confirmed)))
	}
}

// DetectionModels records detection_models.
func (m *Metrics) DetectionModels(n int) {
	if m == nil {
		return
	}
	m.models.Record(context.Background(), int64(n))
}
