// Package telemetry sets up OpenTelemetry metrics for the Go services: OTLP/HTTP export every
// 60 s (OTEL_METRIC_EXPORT_INTERVAL overrides) to OTEL_EXPORTER_OTLP_ENDPOINT, or no-ops when it is unset (spec 10.1, D40).
package telemetry

import (
	"context"
	"fmt"
	"os"
	"strconv"
	"time"

	"github.com/google/uuid"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp"
	"go.opentelemetry.io/otel/metric"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/resource"
)

// EndpointEnv names the variable holding the OTLP/HTTP endpoint.
const EndpointEnv = "OTEL_EXPORTER_OTLP_ENDPOINT"

// ExportInterval is how often metrics are exported by default (D40).
const ExportInterval = 60 * time.Second

// IntervalEnv overrides ExportInterval in milliseconds (the OTel standard name); dev telemetry sets 10000.
const IntervalEnv = "OTEL_METRIC_EXPORT_INTERVAL"

// Interval is IntervalEnv when it holds a positive integer, else ExportInterval.
func Interval() time.Duration {
	if ms, err := strconv.Atoi(os.Getenv(IntervalEnv)); err == nil && ms > 0 {
		return time.Duration(ms) * time.Millisecond
	}
	return ExportInterval
}

// MsBuckets are the bucket boundaries of every millisecond histogram.
var MsBuckets = []float64{5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000}

// Setup installs the global meter provider for service ("scheduler", "evaluator", …). Without
// OTEL_EXPORTER_OTLP_ENDPOINT it installs nothing, so every instrument is a no-op. shutdown
// flushes the last metrics and stops the exporter.
func Setup(ctx context.Context, service string) (shutdown func(context.Context) error, err error) {
	if os.Getenv(EndpointEnv) == "" {
		return func(context.Context) error { return nil }, nil
	}
	exp, err := otlpmetrichttp.New(ctx) // reads the OTEL_EXPORTER_OTLP_* variables
	if err != nil {
		return nil, fmt.Errorf("otlp metric exporter: %w", err)
	}
	res, err := Resource(ctx, service)
	if err != nil {
		return nil, err
	}
	mp := sdkmetric.NewMeterProvider(
		sdkmetric.WithResource(res),
		sdkmetric.WithReader(sdkmetric.NewPeriodicReader(exp, sdkmetric.WithInterval(Interval()))),
	)
	otel.SetMeterProvider(mp)
	return mp.Shutdown, nil
}

// Resource describes this process: service.name = service and service.instance.id = the
// hostname (a random UUID if that fails), so the replicas' series stay apart (job and instance
// labels in Mimir). OTEL_RESOURCE_ATTRIBUTES and OTEL_SERVICE_NAME override both.
func Resource(ctx context.Context, service string) (*resource.Resource, error) {
	instance, err := os.Hostname()
	if err != nil || instance == "" {
		instance = uuid.NewString()
	}
	res, err := resource.New(ctx,
		resource.WithAttributes(attribute.String("service.name", service), attribute.String("service.instance.id", instance)),
		resource.WithFromEnv(), // after WithAttributes, so the environment wins
	)
	if err != nil {
		return nil, fmt.Errorf("otel resource: %w", err)
	}
	return res, nil
}

// RegisterLeader registers the leader_status gauge: 1 while isLeader reports true, else 0.
func RegisterLeader(m metric.Meter, isLeader func() bool) error {
	_, err := m.Int64ObservableGauge("leader_status",
		metric.WithDescription("1 while this replica holds the leader lock, else 0"),
		metric.WithInt64Callback(func(_ context.Context, o metric.Int64Observer) error {
			var v int64
			if isLeader() {
				v = 1
			}
			o.Observe(v)
			return nil
		}))
	return err
}
