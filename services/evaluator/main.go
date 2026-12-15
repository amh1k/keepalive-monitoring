// Command evaluator reads ka:results, decides rounds and runs the incident state machine while
// holding the evaluator leader lock (docs/PRODUCT_SPEC.md section 6.6).
package main

import (
	"os"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"github.com/amh1k/keepalive-monitoring/pkg/leader"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
	"github.com/amh1k/keepalive-monitoring/pkg/svc"
	"github.com/amh1k/keepalive-monitoring/services/evaluator/internal/evaluator"
)

func main() {
	log := svc.Logger("evaluator")
	if err := svc.Required("DATABASE_URL", "REDIS_URL"); err != nil {
		log.Error("config", "err", err)
		os.Exit(1)
	}
	dbURL := os.Getenv("DATABASE_URL")
	ctx, stop := svc.SignalContext()
	defer stop()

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

	stream := &evaluator.Consumer{RDB: rdb, Stream: pipeline.ResultsStream, Group: pipeline.EvaluatorsGroup,
		Name: evaluator.ConsumerName(), Dead: pipeline.DeadLetterStream}
	s := evaluator.NewService(evaluator.Config{}, &evaluator.Store{Pool: pool}, stream, rdb, log)
	_ = leader.New(dbURL, leader.EvaluatorLockKey, leader.Options{Logger: log}).Run(ctx, s.Lead)
}
