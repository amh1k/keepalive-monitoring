// Command evaluator reads ka:results, decides rounds and runs the incident state machine while
// holding the evaluator leader lock (docs/PRODUCT_SPEC.md section 6.6).
package main

import (
	"context"
	"errors"
	"os"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel"

	"github.com/amh1k/keepalive-monitoring/pkg/leader"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
	"github.com/amh1k/keepalive-monitoring/pkg/svc"
	"github.com/amh1k/keepalive-monitoring/pkg/telemetry"
	"github.com/amh1k/keepalive-monitoring/services/evaluator/internal/evaluator"
)

func main() {
	log := svc.Logger("evaluator")
	if err := svc.Required("DATABASE_URL", "REDIS_URL"); err != nil {
		log.Error("config", "err", err)
		os.Exit(1)
	}
	detection, err := evaluator.ParseDetection(os.Getenv("KA_DETECTION"))
	if err != nil {
		log.Error("KA_DETECTION", "err", err)
		os.Exit(1)
	}
	dbURL := os.Getenv("DATABASE_URL")
	ctx, stop := svc.SignalContext()
	defer stop()

	shutdown, err := telemetry.Setup(ctx, "evaluator")
	if err != nil {
		log.Error("telemetry", "err", err)
		os.Exit(1)
	}
	defer func() {
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = shutdown(sctx)
	}()
	meter := otel.Meter("evaluator")
	metrics, err := evaluator.NewMetrics(meter)
	if err != nil {
		log.Error("metrics", "err", err)
		os.Exit(1)
	}

	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		log.Error("postgres", "err", err)
		os.Exit(1)
	}
	defer pool.Close()
	opts, err := redis.ParseURL(os.Getenv("REDIS_URL"))
	if err != nil {
		log.Error("REDIS_URL", "err", err)
		os.Exit(1)
	}
	rdb := redis.NewClient(opts)
	defer rdb.Close()
	streamRDB := evaluator.StreamClient(opts)
	defer streamRDB.Close()

	stream := &evaluator.Consumer{RDB: streamRDB, Stream: pipeline.ResultsStream, Group: pipeline.EvaluatorsGroup,
		Name: evaluator.ConsumerName(), Dead: pipeline.DeadLetterStream}
	cfg := evaluator.Config{Metrics: metrics, Detection: detection, Stopping: func() bool { return ctx.Err() != nil }}
	s := evaluator.NewService(cfg, &evaluator.Store{Pool: pool, Log: log}, stream, rdb, log)
	elector := leader.New(dbURL, leader.EvaluatorLockKey, leader.Options{Logger: log})
	// Every replica reports the stream gauges, so a dead or stuck leader's lag still shows (D41).
	err = errors.Join(
		telemetry.RegisterLeader(meter, elector.IsLeader),
		evaluator.RegisterStreamGauges(meter, func(ctx context.Context) (evaluator.StreamStats, error) {
			return evaluator.ReadStreamStats(ctx, rdb, pipeline.ResultsStream, pipeline.EvaluatorsGroup, time.Now())
		}),
	)
	if err != nil {
		log.Error("metrics", "err", err)
		os.Exit(1)
	}
	_ = elector.Run(ctx, s.Lead)
}
