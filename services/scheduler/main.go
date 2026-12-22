// Command scheduler sends due checks to the regional probes and appends their results to the
// results stream, while it holds the scheduler's advisory lock.
package main

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel"

	"github.com/amh1k/keepalive-monitoring/pkg/leader"
	"github.com/amh1k/keepalive-monitoring/pkg/secrets"
	"github.com/amh1k/keepalive-monitoring/pkg/svc"
	"github.com/amh1k/keepalive-monitoring/pkg/telemetry"
	"github.com/amh1k/keepalive-monitoring/services/scheduler/internal/scheduler"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "scheduler:", err)
		os.Exit(1)
	}
}

// parsePairs reads "a=x,b=y" into a map.
func parsePairs(name, spec string) (map[string]string, error) {
	out := map[string]string{}
	for _, part := range strings.Split(spec, ",") {
		if part = strings.TrimSpace(part); part == "" {
			continue
		}
		k, v, ok := strings.Cut(part, "=")
		if !ok || k == "" || v == "" {
			return nil, fmt.Errorf("%s: %q is not region=value", name, part)
		}
		out[strings.TrimSpace(k)] = strings.TrimSpace(v)
	}
	return out, nil
}

func probes(urlSpec, secretSpec string) (map[string]scheduler.Probe, error) {
	urls, err := parsePairs("KA_PROBES", urlSpec)
	if err != nil {
		return nil, err
	}
	secretsByRegion, err := parsePairs("KA_PROBE_SECRETS", secretSpec)
	if err != nil {
		return nil, err
	}
	out := map[string]scheduler.Probe{}
	for region, u := range urls {
		s, ok := secretsByRegion[region]
		if !ok {
			return nil, fmt.Errorf("KA_PROBE_SECRETS has no secret for region %s", region)
		}
		out[region] = scheduler.Probe{Region: region, URL: u, Secret: []byte(s)}
	}
	if len(out) == 0 {
		return nil, errors.New("KA_PROBES names no probe")
	}
	return out, nil
}

// fastLaneEnv reads KA_FAST_LANE_MONTHLY_CAP (D60) and KA_POLITENESS_EXEMPT_HOSTS (D61).
func fastLaneEnv() (limit int64, exempt []string, err error) {
	if v := os.Getenv("KA_FAST_LANE_MONTHLY_CAP"); v != "" {
		if limit, err = strconv.ParseInt(strings.TrimSpace(v), 10, 64); err != nil || limit < 1 {
			return 0, nil, fmt.Errorf("KA_FAST_LANE_MONTHLY_CAP: %q is not a positive integer", v)
		}
	}
	for _, h := range strings.Split(os.Getenv("KA_POLITENESS_EXEMPT_HOSTS"), ",") {
		if h = strings.ToLower(strings.TrimSpace(h)); h != "" {
			exempt = append(exempt, h)
		}
	}
	return limit, exempt, nil
}

func run() error {
	if err := svc.Required("DATABASE_URL", "REDIS_URL", "KA_ENC_KEYS", "KA_PROBES", "KA_PROBE_SECRETS"); err != nil {
		return err
	}
	tick, err := svc.Duration("KA_TICK", scheduler.DefaultTick)
	if err != nil {
		return err
	}
	concurrency := scheduler.DefaultConcurrency
	if v := os.Getenv("KA_PROBE_CONCURRENCY"); v != "" {
		if concurrency, err = strconv.Atoi(v); err != nil || concurrency < 1 {
			return fmt.Errorf("KA_PROBE_CONCURRENCY: %q is not a positive integer", v)
		}
	}
	fastLaneCap, exempt, err := fastLaneEnv()
	if err != nil {
		return err
	}
	ingestURL := os.Getenv("KA_INGEST_HEALTH_URL")
	if !scheduler.ValidIngestURL(ingestURL) {
		return errors.New("KA_INGEST_HEALTH_URL is not an http or https URL")
	}
	keys, err := secrets.ParseKeyRing(os.Getenv("KA_ENC_KEYS"))
	if err != nil {
		return fmt.Errorf("KA_ENC_KEYS: %w", err)
	}
	ps, err := probes(os.Getenv("KA_PROBES"), os.Getenv("KA_PROBE_SECRETS"))
	if err != nil {
		return err
	}
	ropts, err := redis.ParseURL(os.Getenv("REDIS_URL"))
	if err != nil {
		return fmt.Errorf("REDIS_URL: %w", err)
	}

	log := svc.Logger("scheduler")
	ctx, cancel := svc.SignalContext()
	defer cancel()

	shutdown, err := telemetry.Setup(ctx, "scheduler")
	if err != nil {
		return err
	}
	defer func() {
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = shutdown(sctx)
	}()
	meter := otel.Meter("scheduler")
	metrics, err := scheduler.NewMetrics(meter)
	if err != nil {
		return fmt.Errorf("metrics: %w", err)
	}

	dbURL := os.Getenv("DATABASE_URL")
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		return fmt.Errorf("DATABASE_URL: %w", err)
	}
	defer pool.Close()
	rdb := redis.NewClient(ropts)
	defer rdb.Close()

	s := scheduler.NewService(scheduler.Config{Tick: tick, Probes: ps, Keys: keys, Metrics: metrics,
		Concurrency: concurrency, FastLaneCap: fastLaneCap, ExemptHosts: exempt, IngestHealthURL: ingestURL},
		&scheduler.Store{Pool: pool}, rdb, &http.Client{}, log)
	elector := leader.New(dbURL, leader.SchedulerLockKey, leader.Options{Logger: log})
	if err := telemetry.RegisterLeader(meter, elector.IsLeader); err != nil {
		return fmt.Errorf("metrics: %w", err)
	}
	regions := slices.Sorted(maps.Keys(ps))
	if err := metrics.RegisterGauges(regions, s.InFlight, s.Health, s.ScheduleSize); err != nil {
		return fmt.Errorf("metrics: %w", err)
	}
	if err := metrics.RegisterIngestUp(s.IngestUp); err != nil {
		return fmt.Errorf("metrics: %w", err)
	}
	err = elector.Run(ctx, s.Lead)
	if errors.Is(err, context.Canceled) {
		return nil
	}
	return err
}
