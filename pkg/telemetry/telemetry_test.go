package telemetry_test

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
	colmetrics "go.opentelemetry.io/proto/slim/otlp/collector/metrics/v1"
	"google.golang.org/protobuf/proto"

	"github.com/amh1k/keepalive-monitoring/pkg/telemetry"
	"github.com/amh1k/keepalive-monitoring/pkg/telemetry/telemetrytest"
)

func TestSetupIsANoopWithoutEndpoint(t *testing.T) {
	t.Setenv(telemetry.EndpointEnv, "")
	shutdown, err := telemetry.Setup(context.Background(), "scheduler")
	if err != nil {
		t.Fatal(err)
	}
	if err := shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestSetupExportsOverOTLP(t *testing.T) {
	var mu sync.Mutex
	var reqs []*colmetrics.ExportMetricsServiceRequest
	var paths []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		req := &colmetrics.ExportMetricsServiceRequest{}
		if err := proto.Unmarshal(body, req); err != nil {
			t.Errorf("decode export: %v", err)
		}
		mu.Lock()
		reqs = append(reqs, req)
		paths = append(paths, r.Method+" "+r.URL.Path)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/x-protobuf")
		out, _ := proto.Marshal(&colmetrics.ExportMetricsServiceResponse{})
		_, _ = w.Write(out)
	}))
	defer srv.Close()
	t.Setenv(telemetry.EndpointEnv, srv.URL)
	prev := otel.GetMeterProvider()
	t.Cleanup(func() { otel.SetMeterProvider(prev) })

	shutdown, err := telemetry.Setup(context.Background(), "scheduler")
	if err != nil {
		t.Fatal(err)
	}
	c, err := otel.Meter("scheduler").Int64Counter("checks_dispatched_total")
	if err != nil {
		t.Fatal(err)
	}
	c.Add(context.Background(), 3)
	if err := shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(reqs) != 1 || paths[0] != "POST /v1/metrics" {
		t.Fatalf("exports: %v", paths)
	}
	var service string
	var names []string
	for _, rm := range reqs[0].GetResourceMetrics() {
		for _, a := range rm.GetResource().GetAttributes() {
			if a.GetKey() == "service.name" {
				service = a.GetValue().GetStringValue()
			}
		}
		for _, sm := range rm.GetScopeMetrics() {
			for _, m := range sm.GetMetrics() {
				names = append(names, m.GetName())
				if m.GetUnit() != "" {
					t.Errorf("%s has unit %q", m.GetName(), m.GetUnit())
				}
			}
		}
	}
	if service != "scheduler" {
		t.Fatalf("service.name = %q", service)
	}
	if len(names) != 1 || names[0] != "checks_dispatched_total" {
		t.Fatalf("metric names %v", names)
	}
}

func TestLeaderGauge(t *testing.T) {
	m, collect := telemetrytest.Meter(t)
	var leading atomic.Bool
	if err := telemetry.RegisterLeader(m, leading.Load); err != nil {
		t.Fatal(err)
	}
	value := func() int64 {
		met, ok := telemetrytest.Find(collect(), "leader_status")
		if !ok {
			t.Fatal("leader_status missing")
		}
		pts := met.Data.(metricdata.Gauge[int64]).DataPoints
		if len(pts) != 1 {
			t.Fatalf("%d points", len(pts))
		}
		return pts[0].Value
	}
	if v := value(); v != 0 {
		t.Fatalf("leader_status = %d before leading", v)
	}
	leading.Store(true)
	if v := value(); v != 1 {
		t.Fatalf("leader_status = %d while leading", v)
	}
}

func TestResourceHasServiceAndInstance(t *testing.T) {
	t.Setenv("OTEL_RESOURCE_ATTRIBUTES", "")
	t.Setenv("OTEL_SERVICE_NAME", "")
	res, err := telemetry.Resource(context.Background(), "scheduler")
	if err != nil {
		t.Fatal(err)
	}
	if v, ok := res.Set().Value("service.name"); !ok || v.AsString() != "scheduler" {
		t.Fatalf("service.name = %q", v.AsString())
	}
	if v, ok := res.Set().Value("service.instance.id"); !ok || v.AsString() == "" {
		t.Fatal("service.instance.id missing")
	}
}

func TestResourceEnvOverridesInstance(t *testing.T) {
	t.Setenv("OTEL_RESOURCE_ATTRIBUTES", "service.instance.id=scheduler-b")
	res, err := telemetry.Resource(context.Background(), "scheduler")
	if err != nil {
		t.Fatal(err)
	}
	if v, _ := res.Set().Value("service.instance.id"); v.AsString() != "scheduler-b" {
		t.Fatalf("service.instance.id = %q, want scheduler-b", v.AsString())
	}
	if v, _ := res.Set().Value("service.name"); v.AsString() != "scheduler" {
		t.Fatalf("service.name = %q", v.AsString())
	}
}

func TestInterval(t *testing.T) {
	for env, want := range map[string]time.Duration{
		"": telemetry.ExportInterval, "10000": 10 * time.Second, "0": telemetry.ExportInterval,
		"-5": telemetry.ExportInterval, "abc": telemetry.ExportInterval,
	} {
		t.Setenv(telemetry.IntervalEnv, env)
		if got := telemetry.Interval(); got != want {
			t.Errorf("%q: got %v, want %v", env, got, want)
		}
	}
}
